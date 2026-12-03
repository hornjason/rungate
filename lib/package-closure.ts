/**
 * Package closure — does everything the tarball ships still resolve once it is
 * the only thing on disk?
 *
 * `lib/` publishes whole. `scripts/` publishes by allowlist, one path at a
 * time. An import that crosses from the first into the second is only sound
 * while the allowlist happens to name its target, and nothing checked that.
 * `lib/conformity.ts` imported `../scripts/split-spec` through two releases
 * with the file left out, so every consumer of `rungate/lib/conformity` died
 * on import while the repo stayed green — the suites resolve that path against
 * the working tree, where it exists (#446).
 *
 * The check is static and offline: expand `files[]` into the set the tarball
 * would carry, then walk the relative imports of every published source file
 * and assert each target is in that set. One `catch` here would turn a
 * malformed package.json into "no violations", so there is none.
 *
 * ## Imports were half of it (#484)
 *
 * The version of this module that shipped with #446 asked one question —
 * *does every relative IMPORT resolve to a published file?* — and `0.4.1` went
 * out with `SUCCESS.md` recording that the distribution had been verified. It
 * had been verified for imports.
 *
 * `lib/conformity.ts:495` does not import its matcher registry. It builds a
 * path and reads it:
 *
 *     join(dirname(fileURLToPath(import.meta.url)), "..", "config", "matcher-registry.json")
 *
 * `config/` was not in `files[]`, so `resolveMatcher()` threw ENOENT for every
 * consumer, and `bunx rungate create-sc --list` — a command the README
 * documents — died the same way. Same defect as #446, different syntax, and
 * the guard written for #446 was structurally incapable of seeing it: a
 * detector narrower than what it detects, which is the shape
 * `.claude/rules/checks-must-be-able-to-fail.md` names third.
 *
 * What made it latent rather than loud is worth recording. An external
 * consumer does not reach `resolveMatcher` until one of its success criteria
 * MATCHES a registry pattern. Measured on `pov-plugin`: 21 pass, 0 fail, over
 * a library that could not load its own registry, purely because all 40 of its
 * SCs were unmatched. The reward for making its spec more testable would have
 * been an ENOENT crash, and nothing connected those two events.
 *
 * So both syntaxes are asked the same question here, and `runtimeReads` is
 * deliberately NOT a second copy of the import walker — the two find different
 * things and both feed the one `packageClosureViolations` binding, so there is
 * still exactly one decider to mutate.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "fs";
import { join, dirname, relative } from "path";
import { stripStringsAndComments } from "./js-top-level-code";
import { parseJsModule, parseTsModule, walkNodes, type AstNode } from "./ts-ast";

const SOURCE_EXT = /\.(ts|tsx|mts|js|mjs)$/;

/**
 * The file a relative specifier names, as Bun resolves it, as a path relative
 * to `root` — or `null` when Bun cannot resolve it from the tree on disk.
 *
 * Bun is the resolver the published code runs under, so what it follows is
 * what the tarball must carry: `./x.js` naming `x.ts`, a directory's
 * `index.ts`, a `.json`. A hand-kept suffix list was a second opinion about
 * resolution that could only ever be narrower (#3474 was `.js` -> `.ts`).
 * `null` is a specifier that resolves to nothing here, which typecheck owns;
 * this check is about a file that exists and does not ship.
 */
export function resolveRelative(root: string, fromFile: string, specifier: string): string | null {
  let abs: string;
  try {
    abs = Bun.resolveSync(specifier, dirname(join(realpathSync(root), fromFile)));
  } catch {
    return null;
  }
  return relative(realpathSync(root), abs).replace(/\\/g, "/");
}

/** `files[]` entries are either a directory ("lib/") or one exact path. */
export function publishedFiles(root: string, patterns: string[]): Set<string> {
  const out = new Set<string>();

  function addDir(rel: string) {
    const abs = join(root, rel);
    if (!existsSync(abs)) return;
    for (const entry of readdirSync(abs)) {
      const childRel = `${rel}/${entry}`.replace(/\/+/g, "/");
      const childAbs = join(root, childRel);
      // `lstat`, not `stat`. A symlink inside a published directory points
      // wherever it likes, and `relative()` cannot see that because the path
      // STRING is still under the root — a `linked/` symlink enumerated
      // `secret.txt` from a directory outside the package entirely. npm would
      // follow it into the tarball too, so this is a packaging hazard either
      // way and the honest answer is to refuse rather than to model it.
      const st = lstatSync(childAbs);
      if (st.isSymbolicLink()) {
        throw new Error(`package.json files[] reaches a symlink at "${childRel}" — refusing to resolve it`);
      }
      if (st.isDirectory()) addDir(childRel);
      else out.add(childRel);
    }
  }

  /** npm expands these; this checker does not, and must not pretend to. */
  const GLOB_META = /[*?[\]{}!]/;

  for (const pattern of patterns) {
    // A glob is not a path, and treating it as one resolves to NOTHING:
    // `files: ["scripts/*.ts"]` produced a published set containing only
    // package.json, so the closure loop had almost nothing to walk and
    // reported zero violations over a package it had not looked at. That is
    // the same vacuous-scan failure CONFIG-1 refuses, reached through the
    // manifest instead of through the file walk.
    if (GLOB_META.test(pattern)) {
      throw new Error(
        `package.json files[] entry "${pattern}" is a glob, which this checker does not expand — ` +
          `it would report a clean closure over files it never resolved`,
      );
    }
    const clean = pattern.replace(/^\.\//, "").replace(/\/$/, "");
    const abs = join(root, clean);
    // A files[] entry that climbs out of the package is never legitimate, and
    // this function walks directories recursively — so an unchecked `../..`
    // would enumerate the filesystem above the project. Refuse rather than
    // normalise: npm would not publish it either, and silently reading it as
    // the directory it resolves to would hide a malformed manifest.
    if (relative(root, abs).startsWith("..")) {
      throw new Error(`package.json files[] entry "${pattern}" escapes the package root`);
    }
    if (!existsSync(abs)) continue;
    // The same lstat the recursion does. A first draft checked only inside
    // addDir, so `files: ["linked/"]` — the symlink named as the entry itself
    // — walked straight past it and enumerated a directory outside the
    // package. The guard has to sit on every path that becomes a published
    // name, not only on the ones reached by recursion.
    if (lstatSync(abs).isSymbolicLink()) {
      throw new Error(`package.json files[] entry "${pattern}" is a symlink — refusing to resolve it`);
    }
    if (statSync(abs).isDirectory()) addDir(clean);
    else out.add(clean);
  }

  // npm always includes these regardless of files[].
  for (const always of ["package.json", "README.md", "LICENSE"]) {
    if (existsSync(join(root, always))) out.add(always);
  }
  return out;
}

/**
 * What a module reaches, read from its syntax tree (#3517).
 *
 * The first readers here were text scanners — four regular expressions for
 * imports, a paren-matching walk for `join(...)` — and `#3507` listed what
 * they could not see: `path.join(...)` and namespace-imported joins, a join
 * anchored on a named constant or on `resolve(import.meta.dir, "..")`,
 * template-literal segments, an aliased `join`. Each was a spelling the text
 * did not match, and a spelling the reader misses is a file nobody checks
 * ships. An AST asks the question instead of describing one answer to it.
 *
 * The rule that makes it a check rather than a hope: a path argument that is
 * not a PROVEN literal is never dropped. It lands in `Reach.unproven`, and
 * every caller reports it as UNMEASURED. "I could not read this" and "this
 * reads nothing" must not return the same empty list.
 *
 * Evaluated, not guessed: string literals, template literals whose
 * expressions all evaluate, top-level `const` bindings of those, and the
 * module-directory anchors (`import.meta.dir`, `import.meta.dirname`,
 * `__dirname`, `dirname(fileURLToPath(import.meta.url))`,
 * `new URL("..", import.meta.url)`), through `join` and `resolve` however the
 * module imported them — named, aliased, or off a namespace (`path.join`).
 * Anything else that touches an anchor is unproven.
 */

/** One `join(<module dir>, ...)`-shaped read, resolved. */
export interface RuntimeRead {
  /** The expression as written, for the violation message. */
  expression: string;
  /** Directories above the source file's own directory. */
  up: number;
  /** Literal path segments below that, `..` already folded into `up`. */
  segments: string[];
}

export interface Reach {
  /** Relative specifiers imported, re-exported, `import()`ed or `require()`d. */
  imports: string[];
  /** Module-anchored paths proven literal, each naming something below the module. */
  reads: RuntimeRead[];
  /** Everything this reader could not prove: reported as UNMEASURED, never as clean. */
  unproven: string[];
}

type Value =
  | { kind: "str"; value: string }
  | { kind: "dir"; up: number; segments: string[] } // a directory or file location anchored on the module
  | { kind: "file" } // the module's own file
  | { kind: "url" } // import.meta.url
  | { kind: "unknown" };

const UNKNOWN: Value = { kind: "unknown" };
/** Helper names read as the `path`/`url` function of that name when nothing in the module binds them. */
const UNBOUND_HELPERS = new Set(["join", "resolve", "dirname", "fileURLToPath"]);
const isNode = (v: unknown): v is AstNode => typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";
const node = (v: unknown): AstNode | undefined => (isNode(v) ? v : undefined);

function parseForReach(source: string): { tree: AstNode; js: string } | null {
  return parseTsModule(source) ?? parseJsModule(source);
}

/** Fold `..` and `.` into an anchored location. */
function fold(base: { up: number; segments: string[] }, parts: string[]): { up: number; segments: string[] } {
  const segments = [...base.segments];
  let up = base.up;
  for (const part of parts.flatMap(p => p.split("/")).filter(Boolean)) {
    if (part === "..") {
      if (segments.length) segments.pop();
      else up++;
    } else if (part !== ".") segments.push(part);
  }
  return { up, segments };
}

export function reachOf(source: string): Reach {
  const parsed = parseForReach(source);
  if (!parsed) return { imports: [], reads: [], unproven: ["the source does not parse, so what it reaches is unknown"] };
  const { tree, js } = parsed;
  const out: Reach = { imports: [], reads: [], unproven: [] };
  const text = (n: AstNode) => js.slice(n.start, n.end).replace(/\s+/g, " ");

  // Names bound by imports: local -> { module, imported }.
  const bindings = new Map<string, { module: string; imported: string }>();
  for (const n of walkNodes(tree)) {
    if (n.type !== "ImportDeclaration") continue;
    const module = String(node(n.source)?.value);
    for (const s of (n.specifiers ?? []) as AstNode[]) {
      const local = node(s.local)?.name;
      if (typeof local !== "string") continue;
      const imported =
        s.type === "ImportNamespaceSpecifier" ? "*" : s.type === "ImportDefaultSpecifier" ? "default" : String(node(s.imported)?.name ?? node(s.imported)?.value ?? local);
      bindings.set(local, { module, imported });
    }
  }
  const isPathModule = (m: string) => m === "path" || m === "node:path" || m === "path/posix" || m === "node:path/posix";
  const isUrlModule = (m: string) => m === "url" || m === "node:url";

  // Every binder of every name, in every scope. The first draft read only
  // top-level `const`s, so an anchor held by a function-local or `let`
  // binding was invisible, and a parameter that shadowed a top-level constant
  // was evaluated as the constant. A name is evaluated only when exactly ONE
  // binder of it exists in the whole file and that binder is a `const` with an
  // initialiser; any other name is unknown, and it is `touchesAnchor` when ANY
  // initialiser it carries touches an anchor.
  const binderCount = new Map<string, number>();
  const constInit = new Map<string, AstNode>();
  const carried = new Map<string, AstNode[]>();
  const patternNames = (p: unknown): string[] => {
    const n = node(p);
    if (!n) return [];
    if (n.type === "Identifier") return [String(n.name)];
    if (n.type === "ObjectPattern") return ((n.properties ?? []) as AstNode[]).flatMap(q => (q.type === "RestElement" ? patternNames(q.argument) : patternNames(q.value)));
    if (n.type === "ArrayPattern") return ((n.elements ?? []) as unknown[]).flatMap(patternNames);
    if (n.type === "AssignmentPattern") return patternNames(n.left);
    if (n.type === "RestElement") return patternNames(n.argument);
    return [];
  };
  const bind = (name: string) => binderCount.set(name, (binderCount.get(name) ?? 0) + 1);
  for (const n of walkNodes(tree)) {
    if (n.type === "VariableDeclaration") {
      for (const d of (n.declarations ?? []) as AstNode[]) {
        const init = node(d.init);
        const id = node(d.id);
        // Bun's transpiler prepends `var __dirname = "";` to a module that
        // mentions it. That shim is not a binding of the author's, and reading
        // it as one would make every `__dirname` unknown.
        const shim = id?.type === "Identifier" && (id.name === "__dirname" || id.name === "__filename") && init?.type === "Literal" && init.value === "";
        const names = shim ? [] : patternNames(id);
        for (const name of names) {
          bind(name);
          if (init) carried.set(name, [...(carried.get(name) ?? []), init]);
        }
        if (id?.type === "Identifier" && n.kind === "const" && init) constInit.set(String(id.name), init);
        // `const p = require("node:path")` / `const { join: j } = require("path")`
        const callee = node(init?.callee);
        const arg = node(((init?.arguments ?? []) as AstNode[])[0]);
        if (init?.type === "CallExpression" && callee?.type === "Identifier" && callee.name === "require" && typeof arg?.value === "string") {
          const module = arg.value;
          if (id?.type === "Identifier") bindings.set(String(id.name), { module, imported: "*" });
          else if (id?.type === "ObjectPattern") {
            for (const q of (id.properties ?? []) as AstNode[]) {
              const key = node(q.key);
              const local = patternNames(q.value)[0];
              if (q.type === "Property" && key?.type === "Identifier" && local) bindings.set(local, { module, imported: String(key.name) });
            }
          }
        }
      }
    } else if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression") {
      for (const prm of (n.params ?? []) as unknown[]) {
        for (const name of patternNames(prm)) bind(name);
        // A parameter's default is a value the name can hold.
        const dflt = node(prm);
        if (dflt?.type === "AssignmentPattern" && node(dflt.right)) {
          for (const name of patternNames(dflt.left)) carried.set(name, [...(carried.get(name) ?? []), node(dflt.right) as AstNode]);
        }
      }
      for (const name of patternNames(n.id)) bind(name);
    } else if (n.type === "AssignmentExpression" && node(n.left)?.type === "Identifier" && node(n.right)) {
      // `dir = __dirname` after the declaration: the name can hold it.
      const name = String(node(n.left)?.name);
      carried.set(name, [...(carried.get(name) ?? []), node(n.right) as AstNode]);
    } else if (n.type === "ClassDeclaration" || n.type === "ClassExpression") {
      for (const name of patternNames(n.id)) bind(name);
    } else if (n.type === "CatchClause") {
      for (const name of patternNames(n.param)) bind(name);
    } else if (n.type === "ImportDeclaration") {
      for (const sp of (n.specifiers ?? []) as AstNode[]) for (const name of patternNames(sp.local)) bind(name);
    }
  }
  /** The initialiser of a name that has exactly one binder in the file, and that binder a `const`. */
  const soleConst = (name: string): AstNode | undefined => (binderCount.get(name) === 1 ? constInit.get(name) : undefined);
  const evaluating = new Set<string>();

  /** `path.join` / `join` / `resolve` / `dirname` / `fileURLToPath`, however named. */
  const nameOf = (callee: AstNode): string | null => {
    if (callee.type === "Identifier") {
      const b = bindings.get(String(callee.name));
      if (b && (isPathModule(b.module) || isUrlModule(b.module))) return b.imported;
      return b ? null : UNBOUND_HELPERS.has(String(callee.name)) ? "unbound:" + String(callee.name) : null;
    }
    if (callee.type === "MemberExpression" && !callee.computed) {
      let obj = node(callee.object);
      const prop = node(callee.property);
      // `path.posix.join` / `path.win32.join` name the same functions.
      const inner = node(obj?.property);
      if (obj?.type === "MemberExpression" && !obj.computed && inner?.type === "Identifier" && (inner.name === "posix" || inner.name === "win32")) {
        obj = node(obj.object);
      }
      if (obj?.type === "Identifier" && prop?.type === "Identifier") {
        const b = bindings.get(String(obj.name));
        if (b && isPathModule(b.module) && (b.imported === "*" || b.imported === "default")) return String(prop.name);
        if (b && isUrlModule(b.module) && (b.imported === "*" || b.imported === "default")) return String(prop.name);
        if (!b && String(obj.name) === "path") return "unbound:" + String(prop.name);
      }
    }
    return null;
  };

  function evaluate(n: AstNode): Value {
    switch (n.type) {
      case "Literal":
        return typeof n.value === "string" ? { kind: "str", value: n.value } : UNKNOWN;
      case "TemplateLiteral": {
        const quasis = (n.quasis ?? []) as AstNode[];
        const exprs = (n.expressions ?? []) as AstNode[];
        let s = "";
        for (let i = 0; i < quasis.length; i++) {
          const cooked = (quasis[i].value as { cooked?: unknown } | undefined)?.cooked;
          if (typeof cooked !== "string") return UNKNOWN;
          s += cooked;
          if (i < exprs.length) {
            const v = evaluate(exprs[i]);
            if (v.kind !== "str") return UNKNOWN;
            s += v.value;
          }
        }
        return { kind: "str", value: s };
      }
      case "Identifier": {
        const name = String(n.name);
        if ((name === "__dirname" || name === "__filename") && (binderCount.has(name) || bindings.has(name))) return UNKNOWN;
        if (name === "__dirname") return { kind: "dir", up: 0, segments: [] };
        if (name === "__filename") return { kind: "file" };
        const init = soleConst(name);
        if (!init || bindings.has(name) || evaluating.has(name)) return UNKNOWN;
        evaluating.add(name);
        try {
          return evaluate(init);
        } finally {
          evaluating.delete(name);
        }
      }
      case "MemberExpression": {
        const obj = node(n.object);
        const prop = node(n.property);
        if (obj?.type === "MetaProperty" && prop?.type === "Identifier" && !n.computed) {
          const p = String(prop.name);
          if (p === "dir" || p === "dirname") return { kind: "dir", up: 0, segments: [] };
          if (p === "path" || p === "filename" || p === "file") return { kind: "file" };
          if (p === "url") return { kind: "url" };
          return UNKNOWN;
        }
        // `.pathname` of a URL value is the same location.
        if (prop?.type === "Identifier" && prop.name === "pathname" && !n.computed && obj) {
          const v = evaluate(obj);
          return v.kind === "dir" ? v : UNKNOWN;
        }
        return UNKNOWN;
      }
      case "NewExpression": {
        const callee = node(n.callee);
        const args = (n.arguments ?? []) as AstNode[];
        if (callee?.type === "Identifier" && callee.name === "URL" && args.length === 2) {
          const base = evaluate(args[1]);
          if (base.kind !== "url") return UNKNOWN;
          const rel = evaluate(args[0]);
          if (rel.kind !== "str") return { kind: "unknown" };
          return { kind: "dir", ...fold({ up: 0, segments: [] }, [rel.value]) };
        }
        return UNKNOWN;
      }
      case "CallExpression": {
        const callee = node(n.callee);
        const args = (n.arguments ?? []) as AstNode[];
        const name = callee ? nameOf(callee) : null;
        if (!name) return UNKNOWN;
        const fn = name.replace(/^unbound:/, "");
        if (fn === "fileURLToPath") {
          const v = args[0] ? evaluate(args[0]) : UNKNOWN;
          return v.kind === "url" ? { kind: "file" } : v.kind === "dir" ? v : UNKNOWN;
        }
        if (fn === "dirname") {
          const v = args[0] ? evaluate(args[0]) : UNKNOWN;
          if (v.kind === "file") return { kind: "dir", up: 0, segments: [] };
          if (v.kind === "dir") return { kind: "dir", ...fold(v, [".."]) };
          return UNKNOWN;
        }
        if (fn === "join" || fn === "resolve") {
          const vals = args.map(evaluate);
          if (args.some(a => a.type === "SpreadElement")) return UNKNOWN;
          const first = vals[0];
          if (!first || first.kind !== "dir") return UNKNOWN;
          const parts: string[] = [];
          for (const v of vals.slice(1)) {
            if (v.kind === "str") {
              // `resolve` restarts at an absolute segment: not this module's tree any more.
              if (fn === "resolve" && v.value.startsWith("/")) return UNKNOWN;
              parts.push(v.value);
            } else if (v.kind === "dir") return UNKNOWN;
            else return UNKNOWN;
          }
          return { kind: "dir", ...fold(first, parts) };
        }
        return UNKNOWN;
      }
      default:
        return UNKNOWN;
    }
  }

  /**
   * Is this expression a LOCATION derived from the module's own — an anchor,
   * or something built from one by `join`, `resolve`, `dirname`,
   * `fileURLToPath`, `new URL`, `.pathname`, concatenation or a branch of a
   * conditional? Deliberately not "mentions an anchor anywhere": data read
   * FROM a located file is not a location, and treating it as one flagged
   * every later use of every variable downstream of a read (1,083 sites on
   * this tree). A name is location-shaped when any initialiser it carries is;
   * memoised per name, the in-progress name read as false so a cycle ends.
   */
  const nameLocation = new Map<string, boolean>();
  function locationShaped(n: AstNode | undefined): boolean {
    if (!n) return false;
    switch (n.type) {
      case "MetaProperty":
        return true;
      case "MemberExpression": {
        const o = node(n.object);
        if (o?.type === "MetaProperty") return true;
        return !n.computed && node(n.property)?.name === "pathname" && locationShaped(o);
      }
      case "Identifier": {
        const name = String(n.name);
        if ((name === "__dirname" || name === "__filename") && !binderCount.has(name) && !bindings.has(name)) return true;
        const known = nameLocation.get(name);
        if (known !== undefined) return known;
        nameLocation.set(name, false);
        const yes = (carried.get(name) ?? []).some(locationShaped);
        nameLocation.set(name, yes);
        return yes;
      }
      case "CallExpression": {
        const callee = node(n.callee);
        const fn = (callee ? nameOf(callee) : null)?.replace(/^unbound:/, "");
        if (fn === "join" || fn === "resolve" || fn === "dirname" || fn === "fileURLToPath") {
          return ((n.arguments ?? []) as AstNode[]).some(locationShaped);
        }
        return false;
      }
      case "NewExpression":
        return node(n.callee)?.name === "URL" && ((n.arguments ?? []) as AstNode[]).some(locationShaped);
      case "ConditionalExpression":
        return locationShaped(node(n.consequent)) || locationShaped(node(n.alternate));
      case "LogicalExpression":
        return locationShaped(node(n.left)) || locationShaped(node(n.right));
      case "BinaryExpression":
        return n.operator === "+" && (locationShaped(node(n.left)) || locationShaped(node(n.right)));
      case "TemplateLiteral":
        return ((n.expressions ?? []) as AstNode[]).some(locationShaped);
      case "AwaitExpression":
        return false;
      default:
        return false;
    }
  }
  const touchesAnchor = (n: AstNode): boolean => locationShaped(n);

  const addSpecifier = (arg: AstNode | undefined, form: string, at: AstNode) => {
    if (!arg) return;
    const v = evaluate(arg);
    if (v.kind === "str") {
      if (v.value.startsWith(".")) out.imports.push(v.value);
    } else if (v.kind === "dir") {
      // `import(join(PACKAGE_ROOT, "x.json"))`: a module-anchored path, so a read.
      if (v.segments.length > 0) out.reads.push({ expression: text(at), up: v.up, segments: v.segments });
    } else {
      out.unproven.push(`${form} of a specifier that is not a literal: ${text(at)}`);
    }
  };

  const parent = new Map<AstNode, AstNode>();
  const link = (n: AstNode) => {
    for (const v of Object.values(n)) {
      for (const c of Array.isArray(v) ? v : [v]) {
        if (isNode(c)) {
          parent.set(c, n);
          link(c);
        }
      }
    }
  };
  link(tree);

  for (const n of walkNodes(tree)) {
    if ((n.type === "ImportDeclaration" || n.type === "ExportAllDeclaration" || n.type === "ExportNamedDeclaration") && node(n.source)) {
      const v = String(node(n.source)?.value);
      if (v.startsWith(".")) out.imports.push(v);
    } else if (n.type === "ImportExpression") {
      addSpecifier(node(n.source), "import()", n);
    } else if (n.type === "CallExpression") {
      const callee = node(n.callee);
      const args = (n.arguments ?? []) as AstNode[];
      if (callee?.type === "Identifier" && callee.name === "require" && !bindings.has("require")) {
        addSpecifier(args[0], "require()", n);
        continue;
      }
      const name = callee ? nameOf(callee) : null;
      const fn = name?.replace(/^unbound:/, "");
      if (fn !== "join" && fn !== "resolve") continue;
      const v = evaluate(n);
      if (v.kind === "dir") {
        // `join(<module dir>, "..")` with nothing below is the find-the-root idiom, not a read of a file.
        if (v.segments.length > 0) out.reads.push({ expression: text(n), up: v.up, segments: v.segments });
      } else if (args.some(a => touchesAnchor(a))) {
        out.unproven.push(`${text(n)} has an argument anchored on this module's directory that is not a proven literal`);
      }
    } else if (n.type === "NewExpression") {
      const callee = node(n.callee);
      const args = (n.arguments ?? []) as AstNode[];
      if (callee?.type === "Identifier" && callee.name === "URL" && args.length === 2 && (evaluate(args[1]).kind === "url" || touchesAnchor(args[1]))) {
        const v = evaluate(n);
        if (v.kind !== "dir") out.unproven.push(`${text(n)} is anchored on import.meta.url and its path is not a proven literal`);
        else if (v.segments.length > 0) out.reads.push({ expression: text(n), up: v.up, segments: v.segments });
      }
    }
  }
  // An anchor used anywhere a `join`, `resolve`, `new URL` or `import()` is not
  // consuming it is a path this reader never evaluated: string concatenation,
  // an interpolated template, a call it does not model. Reaching the anchor is
  // not the same as reading what it is joined to, so each such use is unproven.
  const isAnchorRef = (n: AstNode): boolean => {
    const par = parent.get(n);
    if (n.type === "MemberExpression" && !n.computed) {
      const o = node(n.object);
      const pr = node(n.property);
      // `import.meta.path` / `.filename` / `.file` name the module itself,
      // which is in its own closure; the directory and the URL name its
      // surroundings, and a path built from them is what this must see.
      return o?.type === "MetaProperty" && pr?.type === "Identifier" && ["dir", "dirname", "url"].includes(String(pr.name));
    }
    if (n.type !== "Identifier") return false;
    const name = String(n.name);
    if (par?.type === "VariableDeclarator" && par.id === n) return false;
    // `__filename` is the module itself, which is in its own closure.
    if (name === "__dirname" && !binderCount.has(name) && !bindings.has(name)) return true;
    // A name that can hold the directory is the directory wherever it is used.
    return false;
  };
  const consumed = (start: AstNode): boolean => {
    let cur = start;
    for (;;) {
      const p = parent.get(cur);
      if (!p) return false;
      if (p.type === "CallExpression" && ((p.arguments ?? []) as AstNode[]).includes(cur)) {
        const callee = node(p.callee);
        const fn = (callee ? nameOf(callee) : null)?.replace(/^unbound:/, "");
        if (fn === "dirname" || fn === "fileURLToPath") {
          cur = p;
          continue;
        }
        return fn === "join" || fn === "resolve" || (callee?.type === "Identifier" && callee.name === "require");
      }
      if (p.type === "NewExpression" && node(p.callee)?.name === "URL") return true;
      if (p.type === "ImportExpression") return true;
      if (p.type === "MemberExpression" && p.object === cur && node(p.property)?.name === "pathname") {
        cur = p;
        continue;
      }
      // A branch of `a ?? b`, `a || b` or `c ? a : b` carries the value onward.
      if (p.type === "LogicalExpression" || (p.type === "ConditionalExpression" && p.test !== cur)) {
        cur = p;
        continue;
      }
      if (p.type === "VariableDeclarator" && p.init === cur) return node(p.id)?.type === "Identifier";
      // Comparing a location to something derives no path from it.
      if (p.type === "BinaryExpression" && ["===", "!==", "==", "!="].includes(String(p.operator))) return true;
      return false;
    }
  };
  for (const n of walkNodes(tree)) {
    if (!isAnchorRef(n) || consumed(n)) continue;
    const at = parent.get(n) ?? n;
    const t = text(at);
    out.unproven.push(`${t.length > 120 ? t.slice(0, 117) + "..." : t} uses this module's directory in an expression this reader does not model`);
  }

  // Gluing text onto a location. Any value derived from an anchor (a raw
  // anchor, a join/dirname/URL of one, or a name holding either) used as an
  // operand of `+` or inside a template builds a path no reader here evaluated,
  // wherever the value came from. One rule over the class, not its spellings.
  const visiting = new Set<string>();
  const anchorDerived = (n: AstNode | undefined): boolean => {
    if (!n) return false;
    if (n.type === "MemberExpression" && !n.computed) {
      return node(n.object)?.type === "MetaProperty" && ["dir", "dirname", "url"].includes(String(node(n.property)?.name));
    }
    if (n.type === "Identifier") {
      const name = String(n.name);
      if (name === "__dirname") return !binderCount.has(name) && !bindings.has(name);
      // Names are bound per file, not per scope: a name with several binders may be a different variable at each, so only a sole binder is read.
      if ((binderCount.get(name) ?? 0) > 1 || visiting.has(name)) return false;
      visiting.add(name);
      const yes = (carried.get(name) ?? []).some(anchorDerived);
      visiting.delete(name);
      return yes;
    }
    if (n.type === "CallExpression") {
      const callee = node(n.callee);
      const fn = (callee ? nameOf(callee) : null)?.replace(/^unbound:/, "");
      return (fn === "join" || fn === "resolve" || fn === "dirname" || fn === "fileURLToPath") && ((n.arguments ?? []) as AstNode[]).some(anchorDerived);
    }
    if (n.type === "NewExpression") return node(n.callee)?.name === "URL" && ((n.arguments ?? []) as AstNode[]).some(anchorDerived);
    if (n.type === "LogicalExpression") return anchorDerived(node(n.left)) || anchorDerived(node(n.right));
    if (n.type === "ConditionalExpression") return anchorDerived(node(n.consequent)) || anchorDerived(node(n.alternate));
    return false;
  };
  const gluedTexts = new Set<string>();
  for (const n of walkNodes(tree)) {
    const operands: AstNode[] =
      n.type === "TemplateLiteral" ? ((n.expressions ?? []) as AstNode[])
      : n.type === "BinaryExpression" && n.operator === "+" ? [node(n.left), node(n.right)].filter((x): x is AstNode => !!x)
      : [];
    // Report the outermost expression once, not each link of a `a + b + c` chain.
    const par = parent.get(n);
    if (n.type === "BinaryExpression" && par?.type === "BinaryExpression" && par.operator === "+") continue;
    const all: AstNode[] = [];
    const collect = (x: AstNode) => {
      if (x.type === "BinaryExpression" && x.operator === "+") {
        for (const side of [node(x.left), node(x.right)]) if (side) collect(side);
      } else all.push(x);
    };
    for (const o of operands) collect(o);
    // A message handed to `throw`, an Error constructor or console prints the
    // path; it does not open it.
    let top: AstNode = n;
    for (;;) {
      const up = parent.get(top);
      if (up && (up.type === "TemplateLiteral" || up.type === "ConditionalExpression" || up.type === "LogicalExpression" || (up.type === "BinaryExpression" && up.operator === "+"))) top = up;
      else break;
    }
    const sink = parent.get(top);
    const sinkCallee = node(sink?.callee);
    const sinkName = String(sinkCallee?.name ?? "");
    const isMessage =
      sink?.type === "ThrowStatement" ||
      (sink?.type === "NewExpression" && /Error$/.test(sinkName)) ||
      (sink?.type === "CallExpression" && sinkCallee?.type === "MemberExpression" && node(sinkCallee.object)?.name === "console") ||
      (sink?.type === "CallExpression" && sinkCallee?.type === "MemberExpression" && node(node(sinkCallee.object)?.object)?.name === "process" && ["stderr", "stdout"].includes(String(node(sinkCallee.object)?.property && node(node(sinkCallee.object)?.property)?.name)));
    if (!isMessage && all.some(o => !isAnchorRef(o) && anchorDerived(o))) {
      const t = text(n);
      gluedTexts.add(`${t.length > 120 ? t.slice(0, 117) + "..." : t} glues text onto a value derived from this module's directory`);
    }
  }
  // The same act by other operators: `p += "/x"` on a name holding a location,
  // or a method that returns a new string from one (`p.concat`, `p.replace`).
  // Predicates that only answer a question about it derive no path.
  const PREDICATES = new Set(["startsWith", "endsWith", "includes", "indexOf", "localeCompare", "toString"]);
  for (const n of walkNodes(tree)) {
    let hit = false;
    if (n.type === "AssignmentExpression" && n.operator === "+=") {
      hit = anchorDerived(node(n.left)) || anchorDerived(node(n.right));
    } else if (n.type === "CallExpression") {
      const callee = node(n.callee);
      const obj = node(callee?.object);
      const method = node(callee?.property);
      hit = callee?.type === "MemberExpression" && !!obj && !isAnchorRef(obj) && anchorDerived(obj) &&
        !(method?.type === "Identifier" && PREDICATES.has(String(method.name))) &&
        // `path.join(...)` itself has an Identifier object that is not a location.
        obj.type !== "CallExpression";
    }
    if (hit) {
      const t = text(n);
      gluedTexts.add(`${t.length > 120 ? t.slice(0, 117) + "..." : t} extends a value derived from this module's directory`);
    }
  }
  out.unproven.push(...gluedTexts);

  const seenReads = new Set<string>();
  out.reads = out.reads.filter(r => {
    const key = `${r.up}|${r.segments.join("/")}|${r.expression}`;
    return seenReads.has(key) ? false : (seenReads.add(key), true);
  });
  return out;
}

/** Relative specifiers only — bare ones are the dependency resolver's problem. */
export function relativeImports(source: string): string[] {
  return reachOf(source).imports;
}

/** Every module-anchored path read a source file proves literal. */
export function runtimeReads(source: string): RuntimeRead[] {
  return reachOf(source).reads;
}

/** Reads this reader could not prove: imports, joins and URLs alike. */
export function unresolvedModuleRelativeJoins(source: string): string[] {
  return reachOf(source).unproven;
}

/**
 * A path an instruction STRING tells the user to run, rooted at the installed
 * harness rather than at the user's own project.
 *
 * ## The third syntax (#1174)
 *
 * The two scanners above ask what published CODE reaches. Neither can see a
 * path that only ever appears in a message, and a message is how this package
 * hands a consumer the way out of a refusal.
 *
 * `REPAIR_HINT` in `lib/gate-result-protection.ts` is the documented repair
 * for a corrupt `workflow-state.json`, and it names
 * `<harness>/gates/orchestrator.ts`. `gates/` had **zero** entries in the
 * published `0.8.0` tarball, so that command could not resolve for any npm
 * consumer — and by #1137's design the guard printing it is deliberately
 * unbypassable, so there was no second route out. `packageClosureViolations`
 * reported the package closed the whole time, because every IMPORT and every
 * READ did resolve. A detector narrower than what it detects, which is the
 * shape `.claude/rules/checks-must-be-able-to-fail.md` names second and which
 * #484 records one paragraph above having already made once.
 *
 * Shipping `hooks/` for the first time in 0.8.0 took this from two
 * instructions to six. A published directory brings its instructions with it,
 * so closing one packaging gap widens this surface rather than narrowing it —
 * which is the argument for a check here instead of a one-time fix.
 *
 * ## Only harness-rooted paths count
 *
 * `lib/typescript-project.ts` emits `bun scripts/typecheck.ts`, and that
 * `scripts/` is the CONSUMER's, where the scaffold writes one. Resolving a
 * bare relative path against this package would invent a defect in the
 * commonest kind of instruction we emit. So the path has to say it means the
 * harness: an explicit `$HARNESS_ROOT`/`<harness>` anchor, or the `./` of a
 * `bun -e` one-liner, which these hints run from the harness root.
 */
export interface InstructionPath {
  /** How the string named the harness root, for the violation message. */
  anchor: string;
  /** Package-relative path the instruction names. */
  path: string;
}

/** Spellings of "the installed harness package root" inside a message. */
const HARNESS_ROOT_ANCHOR =
  /(\$\{HARNESS_ROOT\}|\$HARNESS_ROOT|<harness>)\/((?:[\w.-]+\/)*[\w.-]+\.\w+)/g;

/**
 * The import specifier of a `bun -e` one-liner — a `./`-rooted path after the
 * `from` keyword. Quotes are optional here because the hint is itself inside
 * a string, so they arrive backslash-escaped as often as not.
 *
 * Spelled without an example of the thing it matches on purpose:
 * `relativeImports` above scans RAW source, so a docstring quoting a real
 * specifier is read as a phantom import and the mutation battery in
 * `test/package-closure.test.ts` aborts rewriting it. Found by that battery.
 */
const BUN_EVAL_SPECIFIER = /from\s*\\?["']?\.\/((?:[\w.-]+\/)*[\w.-]+\.\w+)/g;

export function instructionPaths(raw: string): InstructionPath[] {
  // Comments out, string and template text kept. `runtimeReads` does the same
  // thing for the same reason, and here the live tree proves it is needed in
  // both directions: `lib/shell-path-interpolation.ts` explains shell quoting
  // with a `${HARNESS_ROOT}/scripts/x.ts` example in a DOCSTRING, which a
  // scanner reading raw source reports as a shipped instruction; and three of
  // the six real instructions are template literals, which `keepStringContents`
  // alone blanks. Either half alone gets the live tree wrong.
  const source = stripStringsAndComments(raw, {
    keepStringContents: true,
    keepTemplateText: true,
  });
  const found: InstructionPath[] = [];
  let m: RegExpExecArray | null;

  HARNESS_ROOT_ANCHOR.lastIndex = 0;
  while ((m = HARNESS_ROOT_ANCHOR.exec(source)) !== null) {
    found.push({ anchor: m[1], path: m[2] });
  }

  // Scoped to the line carrying the `bun -e`, not to `./` generally: a bare
  // `./` in any other message is relative to wherever the user is standing,
  // and this package cannot say where that is.
  for (const line of source.split("\n")) {
    if (!line.includes("bun -e")) continue;
    BUN_EVAL_SPECIFIER.lastIndex = 0;
    while ((m = BUN_EVAL_SPECIFIER.exec(line)) !== null) {
      found.push({ anchor: "bun -e .", path: m[1] });
    }
  }

  return found;
}

export const ACKNOWLEDGED_PATH = "config/package-closure-acknowledged.json";

/** The violation an unproven path produces, in the one wording every walk uses. */
export function unprovenViolation(file: string, what: string): string {
  return `${file}: ${what} — what it reaches is UNMEASURED, and unmeasured is not clean`;
}

/** The violation a proven read of an unpublished path produces. */
export function unpublishedReadViolation(file: string, expression: string, targetRel: string): string {
  return `${file} reads ${expression} at runtime -> ${targetRel}, which files[] does not publish`;
}

export interface Acknowledgement {
  file: string;
  /** The violation text, exactly as `packageClosureViolations` prints it. */
  violation: string;
  reason: string;
  /** How many identical sites this covers; a second copy of the line is a new violation. Default 1. */
  count?: number;
}

/** Violations left once each acknowledgement has excused at most its `count` occurrences. */
export function withoutAcknowledged(acks: Acknowledgement[], violations: string[]): string[] {
  const budget = new Map<string, number>();
  for (const a of acks) budget.set(a.violation, (budget.get(a.violation) ?? 0) + (a.count ?? 1));
  return violations.filter(v => {
    const left = budget.get(v) ?? 0;
    if (left <= 0) return true;
    budget.set(v, left - 1);
    return false;
  });
}

/**
 * Violations a person has read and accepted, each with the reason.
 *
 * Failing closed on a path nobody can prove literal leaves a dispatcher such
 * as `join(PACKAGE_ROOT, command.script)` red forever unless something can
 * say "this one is understood". This is that something, and it is built so it
 * cannot become the allowlist that rots: an entry matches one violation
 * EXACTLY, so a reformatted or changed site is a new violation; an entry that
 * matches no violation over a file in the published set is itself a
 * violation (stale); and a file that is absent acknowledges nothing, while one
 * that is present and unreadable throws.
 */
export function acknowledgements(root: string): Acknowledgement[] {
  const path = join(root, ACKNOWLEDGED_PATH);
  if (!existsSync(path)) return [];
  const raw = JSON.parse(readFileSync(path, "utf-8"));
  const list = raw?.acknowledged;
  if (!Array.isArray(list)) throw new Error(`${ACKNOWLEDGED_PATH} has no "acknowledged" array`);
  for (const e of list) {
    if (typeof e?.file !== "string" || typeof e?.violation !== "string" || typeof e?.reason !== "string" || e.reason.trim() === "") {
      throw new Error(`${ACKNOWLEDGED_PATH}: every entry needs a file, the exact violation, and a reason`);
    }
    if (e.count !== undefined && !(Number.isInteger(e.count) && e.count >= 1)) {
      throw new Error(`${ACKNOWLEDGED_PATH}: "count" must be a whole number of at least 1, got ${JSON.stringify(e.count)}`);
    }
  }
  return list;
}

/**
 * The single binding. `test/package-closure.test.ts` builds a mutant of this
 * module with the body short-circuited to `return []` and asserts the suite
 * goes quiet over a package that is genuinely broken — which is the only thing
 * separating this from a line in a report.
 */
export function packageClosureViolations(root: string, published: Set<string>): string[] {
  const violations: string[] = [];
  let scanned = 0;

  for (const file of published) {
    if (!SOURCE_EXT.test(file)) continue;
    scanned++;
    const source = readFileSync(join(root, file), "utf-8");

    // What the parser could not prove is UNMEASURED, and unmeasured is not
    // clean. One parse feeds all three questions below, so a file is read once
    // and a spelling cannot be understood by one question and missed by the
    // next. Enforced strictly because the live tree has zero.
    const reach = reachOf(source);
    for (const what of reach.unproven) {
      violations.push(unprovenViolation(file, what));
    }

    // #484. A path built from the module's own location and read at runtime
    // asks the same question an import does, so it is answered here and not
    // in a second checker that could drift from this one.
    for (const read of reach.reads) {
      let dir = dirname(join(root, file));
      for (let n = 0; n < read.up; n++) dir = dirname(dir);
      const target = join(dir, ...read.segments);
      const targetRel = relative(root, target);

      // Outside the package entirely is not this check's business.
      if (targetRel.startsWith("..")) continue;
      if (!existsSync(target)) continue;

      const isPublished = statSync(target).isDirectory()
        ? [...published].some(p => p === targetRel || p.startsWith(`${targetRel}/`))
        : published.has(targetRel);

      if (!isPublished) {
        violations.push(unpublishedReadViolation(file, read.expression, targetRel));
      }
    }

    // #1174. An instruction naming a path the tarball does not carry is the
    // same closure property again, in the one syntax neither scanner above
    // can reach — so it is answered here, against the same `published` set,
    // rather than in a fourth checker that could drift from these three.
    for (const { anchor, path } of instructionPaths(source)) {
      // Absent from the working tree too is a different bug — a stale or
      // illustrative path — and not this check's business. Same rule the
      // import walker below applies, and on the live tree it is what keeps
      // `$HARNESS_ROOT/scripts/x.ts` out of the violation list.
      if (!existsSync(join(root, path))) continue;

      const isPublished = statSync(join(root, path)).isDirectory()
        ? [...published].some(p => p.startsWith(`${path}/`))
        : published.has(path);

      if (!isPublished) {
        violations.push(
          `${file} instructs the user to run ${anchor}/${path}, which files[] does not publish`,
        );
      }
    }

    for (const specifier of reach.imports) {
      // Resolvable against the working tree but absent from the tarball is
      // the whole defect — a path that does not exist at all is a different
      // bug, and typecheck already owns it.
      const targetRel = resolveRelative(root, file, specifier);
      if (targetRel === null || targetRel.startsWith("..")) continue;
      if (!published.has(targetRel)) {
        violations.push(`${file} imports "${specifier}" -> ${targetRel}, which files[] does not publish`);
      }
    }
  }

  // A closure check that walked no source reports a closed package and cannot
  // be told from one. Every way of producing an empty set found so far — a
  // glob entry, a files[] naming only non-source, a wrong root — throws or
  // refuses somewhere above; this is the backstop for the next one, because
  // the list of ways is not knowable in advance. ADR-002 D4, same argument.
  if (scanned === 0) {
    return [
      "package closure: NO published source files were scanned. A check that reads nothing " +
        "reports nothing and cannot be told from a closed package — refusing rather than " +
        "reporting clean.",
    ];
  }
  const acknowledged = acknowledgements(root);
  const unaccepted = withoutAcknowledged(acknowledged, violations);
  const raised = new Map<string, number>();
  for (const v of violations) raised.set(v, (raised.get(v) ?? 0) + 1);
  for (const a of acknowledged) {
    // A deleted file's entry is stale whatever the published set holds; an
    // entry for a file that exists but is outside THIS set is another set's.
    const gone = !existsSync(join(root, a.file));
    const fewer = published.has(a.file) && (raised.get(a.violation) ?? 0) < (a.count ?? 1);
    if (gone || fewer) {
      unaccepted.push(`${ACKNOWLEDGED_PATH} acknowledges ${a.count ?? 1} of a violation that no longer occurs that often in ${a.file}: ${a.violation} — delete or lower the entry`);
    }
  }
  return unaccepted.sort();
}

export function readPackageFiles(root: string): string[] {
  // Deliberately unguarded: a malformed package.json must throw, not read as
  // a package with nothing in it.
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
  if (!Array.isArray(pkg.files)) {
    throw new Error("package.json has no files[] array — cannot determine what ships");
  }
  return pkg.files;
}
