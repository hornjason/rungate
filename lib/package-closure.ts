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

  // A leading `!` followed by a plain path leaves that file out (#5269). Any other glob is still refused.
  const excluded: string[] = [];

  for (const pattern of patterns) {
    if (pattern.startsWith("!") && !GLOB_META.test(pattern.slice(1))) {
      excluded.push(pattern.slice(1).replace(/^\.\//, "").replace(/\/$/, ""));
      continue;
    }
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

  // npm applies a negation after every inclusion, so a file named by `!path` is out wherever it came from.
  for (const gone of excluded) {
    out.delete(gone);
    for (const f of [...out]) if (f.startsWith(gone + "/")) out.delete(f);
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

const PLAIN_RELATIVE = /^(\.{1,2}|[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*)(\/(\.{1,2}|[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*))*$/;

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

  // Parents first: scope resolution walks up.
  const parent = new Map<AstNode, AstNode>();
  const allNodes: AstNode[] = [];
  const childrenOf = (n: AstNode): AstNode[] => {
    const kids: AstNode[] = [];
    for (const v of Object.values(n)) for (const c of Array.isArray(v) ? v : [v]) if (isNode(c)) kids.push(c);
    return kids;
  };
  const link = (n: AstNode) => {
    allNodes.push(n);
    for (const c of childrenOf(n)) {
      parent.set(c, n);
      link(c);
    }
  };
  link(tree);

  // Names are resolved to their binder by scope. The first draft keyed every
  // binder by NAME for the whole file, so `path` in one function made `path`
  // in another read as derived from the module directory, and every use of
  // either was reported (#3539: 1,596 reports over this tree, 149 once
  // resolved). A reference that no scope declares is a global, keyed by name.
  const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
  const SCOPES = new Set([...FUNCTIONS, "Program", "BlockStatement", "ForStatement", "ForInStatement", "ForOfStatement", "CatchClause", "SwitchStatement", "StaticBlock"]);
  const scopeIds = new Map<AstNode, number>();
  const declared = new Map<AstNode, Set<string>>();
  const nearestScope = (n: AstNode): AstNode => {
    for (let cur = parent.get(n); cur; cur = parent.get(cur)) if (SCOPES.has(cur.type)) return cur;
    return tree;
  };
  const functionScope = (n: AstNode): AstNode => {
    for (let cur = parent.get(n); cur; cur = parent.get(cur)) if (FUNCTIONS.has(cur.type) || cur.type === "Program") return cur;
    return tree;
  };
  const keyIn = (scope: AstNode, name: string): string => {
    if (!scopeIds.has(scope)) scopeIds.set(scope, scopeIds.size);
    return `${scopeIds.get(scope)}:${name}`;
  };
  /** The binder a reference resolves to: the key of the nearest scope declaring it, or `:name` for a global. */
  const keyOfRef = (ref: AstNode): string => {
    const name = String(ref.name);
    for (let cur: AstNode | undefined = ref; cur; cur = parent.get(cur)) {
      if (SCOPES.has(cur.type) && declared.get(cur)?.has(name)) return keyIn(cur, name);
    }
    return `:${name}`;
  };

  // Bindings: how many binders each key has, the `const` initialiser of a sole
  // one, and every value any binder of it can hold (an initialiser, a default,
  // a reassignment), in every position the name appears.
  const binderCount = new Map<string, number>();
  const constInit = new Map<string, AstNode>();
  const carried = new Map<string, AstNode[]>();
  /** Initialisers a name holds by destructuring or iteration: whatever they were, what the name holds is DERIVED from them. */
  const carriedDerived = new Map<string, AstNode[]>();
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
  const identifiersOf = (p: AstNode | undefined): AstNode[] => {
    if (!p) return [];
    if (p.type === "Identifier") return [p];
    if (p.type === "ObjectPattern") return ((p.properties ?? []) as AstNode[]).flatMap(q => identifiersOf(node(q.type === "RestElement" ? q.argument : q.value)));
    if (p.type === "ArrayPattern") return ((p.elements ?? []) as unknown[]).flatMap(e => identifiersOf(node(e)));
    if (p.type === "AssignmentPattern") return identifiersOf(node(p.left));
    if (p.type === "RestElement") return identifiersOf(node(p.argument));
    return [];
  };
  const bindName = (scope: AstNode, name: string): string => {
    if (!declared.has(scope)) declared.set(scope, new Set());
    declared.get(scope)?.add(name);
    const key = keyIn(scope, name);
    binderCount.set(key, (binderCount.get(key) ?? 0) + 1);
    return key;
  };
  const push = (m: Map<string, AstNode[]>, key: string, v: AstNode) => m.set(key, [...(m.get(key) ?? []), v]);
  // Declarations first, so every reference resolves against the complete scope table.
  type Pending = { scope: AstNode; names: string[]; init?: AstNode; pattern: boolean; constId?: string };
  const pending: Pending[] = [];
  const defaults: { scope: AstNode; name: string; value: AstNode }[] = [];
  for (const n of allNodes) {
    if (n.type === "VariableDeclaration") {
      const scope = n.kind === "var" ? functionScope(n) : nearestScope(n);
      for (const d of (n.declarations ?? []) as AstNode[]) {
        const init = node(d.init);
        const id = node(d.id);
        // Bun's transpiler prepends `var __dirname = "";` to a module that
        // mentions it. That shim is not a binding of the author's, and reading
        // it as one would make every `__dirname` unknown.
        // Bun gives `__dirname` the value "" and `__filename` the value "input.ts": any string literal, on a `var`.
        const shim = n.kind === "var" && id?.type === "Identifier" && (id.name === "__dirname" || id.name === "__filename") && init?.type === "Literal" && typeof init.value === "string";
        const names = shim ? [] : patternNames(id);
        for (const name of names) bindName(scope, name);
        pending.push({ scope, names, init, pattern: id?.type !== "Identifier", constId: id?.type === "Identifier" && n.kind === "const" && init ? String(id.name) : undefined });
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
    } else if (FUNCTIONS.has(n.type)) {
      for (const prm of (n.params ?? []) as unknown[]) {
        for (const name of patternNames(prm)) bindName(n, name);
        // A parameter's default is a value the name can hold.
        const dflt = node(prm);
        if (dflt?.type === "AssignmentPattern" && node(dflt.right)) {
          for (const name of patternNames(dflt.left)) defaults.push({ scope: n, name, value: node(dflt.right) as AstNode });
        }
      }
      for (const name of patternNames(n.id)) bindName(n.type === "FunctionDeclaration" ? nearestScope(n) : n, name);
    } else if (n.type === "ClassDeclaration" || n.type === "ClassExpression") {
      for (const name of patternNames(n.id)) bindName(n.type === "ClassDeclaration" ? nearestScope(n) : n, name);
    } else if (n.type === "CatchClause") {
      for (const name of patternNames(n.param)) bindName(n, name);
    } else if (n.type === "ImportDeclaration") {
      for (const sp of (n.specifiers ?? []) as AstNode[]) for (const name of patternNames(sp.local)) bindName(tree, name);
    }
  }
  for (const d of defaults) push(carried, keyIn(d.scope, d.name), d.value);
  // A default in ANY pattern (`{ d = import.meta.dir } = opts`, `[d = __dirname]`, a parameter) is a value the name can hold.
  for (const n of allNodes) {
    if (n.type !== "AssignmentPattern" || !node(n.right)) continue;
    for (const id of identifiersOf(node(n.left))) push(carried, keyOfRef(id), node(n.right) as AstNode);
  }
  for (const p of pending) {
    p.names.forEach(name => {
      const key = keyIn(p.scope, name);
      if (p.init) push(p.pattern ? carriedDerived : carried, key, p.init);
      if (p.init && p.constId === name) constInit.set(key, p.init);
    });
  }
  // Reassignments and iteration, resolved now that scopes are complete.
  for (const n of allNodes) {
    if (n.type === "AssignmentExpression" && node(n.right)) {
      const left = node(n.left);
      if (left?.type === "Identifier") push(carried, keyOfRef(left), n.operator === "=" ? (node(n.right) as AstNode) : n);
      else {
        // `[a, b] = x`: the pattern's names hold something derived from it.
        for (const id of identifiersOf(left)) push(carriedDerived, keyOfRef(id), node(n.right) as AstNode);
      }
    } else if ((n.type === "ForOfStatement" || n.type === "ForInStatement") && node(n.right)) {
      const left = node(n.left);
      if (left?.type === "VariableDeclaration") {
        // A `var` binds in the enclosing function, a `let`/`const` under the loop.
        const home = left.kind === "var" ? functionScope(n) : n;
        for (const name of patternNames(((left.declarations ?? []) as AstNode[])[0]?.id)) push(carriedDerived, keyIn(home, name), node(n.right) as AstNode);
      } else {
        for (const id of identifiersOf(left)) push(carriedDerived, keyOfRef(id), node(n.right) as AstNode);
      }
    }
  }
  /** The initialiser of a binder that is alone and a `const`. */
  const soleConst = (key: string): AstNode | undefined => (binderCount.get(key) === 1 ? constInit.get(key) : undefined);
  const evaluating = new Set<string>();

  /** `path.join` / `join` / `resolve` / `dirname` / `fileURLToPath`, however named. */
  const nameOf = (callee: AstNode): string | null => {
    if (callee.type === "Identifier") {
      const b = bindings.get(String(callee.name));
      if (b && (isPathModule(b.module) || isUrlModule(b.module))) return b.imported;
      // A name the module declares itself (`function join(...)`) is its own helper, not the path function.
      const own = [...declared.values()].some(names => names.has(String(callee.name)));
      return b || own ? null : UNBOUND_HELPERS.has(String(callee.name)) ? "unbound:" + String(callee.name) : null;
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
        const key = keyOfRef(n);
        if ((name === "__dirname" || name === "__filename") && (binderCount.has(key) || bindings.has(name))) return UNKNOWN;
        if (name === "__dirname") return { kind: "dir", up: 0, segments: [] };
        if (name === "__filename") return { kind: "file" };
        const init = soleConst(key);
        if (!init || bindings.has(name) || evaluating.has(key)) return UNKNOWN;
        evaluating.add(key);
        try {
          return evaluate(init);
        } finally {
          evaluating.delete(key);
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
          // Only a relative path made of plain segment characters is a location this reader evaluates; anything else
          // (root-relative, a scheme, a query, a fragment, an escape) is not modelled and so is unproven.
          if (!PLAIN_RELATIVE.test(rel.value)) return { kind: "unknown" };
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

  // ---- The rule, inverted (#3539) ----------------------------------------
  //
  // The reader before this one enumerated the SPELLINGS of "a path is built
  // from the module directory in a way I do not model", and six review rounds
  // each found another. It is inverted: a value derived from an ANCHOR is
  // unproven unless it ends in one of the few forms below, so a spelling nobody
  // thought of lands in `unproven` by default instead of passing.
  //
  // Every expression has a kind: "none" (nothing here derives from an anchor),
  // "closed" (a location this reader EVALUATED: `join(<anchor>, "a", "b")`,
  // recorded as a read, so where it goes next is the reader's business no more)
  // or "open" (derived from an anchor and not evaluated to a location).
  //
  // An open value is proven only when it
  //  - reaches `join`/`resolve`/`dirname`/`fileURLToPath`/`new URL`/`import()`/
  //    `require()` as a direct argument that evaluates, with literal segments;
  //  - is compared, or tested for truth;
  //  - is handed to a message sink: `throw`, an `Error` constructor, `console`,
  //    `process.stderr`/`stdout`;
  //  - is read through `.pathname`;
  //  - or is held by a name, whose own uses are then checked the same way.
  // Everything else is unproven: `+`, a template, `+=`, a string method, an
  // array or object holding it, a spread, a `return`, an export, a call this
  // reader does not model.

  type Kind = "none" | "closed" | "open";
  const RANK: Record<Kind, number> = { none: 0, closed: 1, open: 2 };
  const worse = (a: Kind, b: Kind): Kind => (RANK[a] >= RANK[b] ? a : b);
  const kindOfValue = (v: Value): Kind => (v.kind === "dir" ? (v.segments.length > 0 ? "closed" : "open") : v.kind === "file" ? "closed" : v.kind === "url" ? "open" : "none");


  const DIR_PROPS = new Set(["dir", "dirname", "url"]);
  const FILE_PROPS = new Set(["path", "filename", "file"]);
  /** `import.meta.<dir|dirname|url|path|filename|file>`, a bare `import.meta`, `__dirname`, `__filename`. */
  const isAnchor = (n: AstNode): boolean => {
    if (n.type === "MemberExpression" && !n.computed && node(n.object)?.type === "MetaProperty") {
      return DIR_PROPS.has(String(node(n.property)?.name));
    }
    if (n.type === "MetaProperty") {
      // `import.meta` held whole (`const m = import.meta`, `const { dir } = import.meta`) reaches every property.
      const par = parent.get(n);
      return !(par?.type === "MemberExpression" && par.object === n && !par.computed);
    }
    if (n.type === "Identifier") {
      const name = String(n.name);
      return name === "__dirname" && !binderCount.has(keyOfRef(n)) && !bindings.has(name);
    }
    return false;
  };
  /**
   * The module's own FILE (`import.meta.path`, `__filename`) is in its own
   * closure, so it is a known location, kind "closed": handing it to a call or
   * an array derives no path. A string method or `+` on it does (reads as open),
   * and `dirname`/`resolve`/`join` evaluate it like any other location.
   */
  const isFileAnchor = (n: AstNode): boolean => {
    if (n.type === "MemberExpression" && !n.computed && node(n.object)?.type === "MetaProperty") return FILE_PROPS.has(String(node(n.property)?.name));
    return n.type === "Identifier" && n.name === "__filename" && !binderCount.has(keyOfRef(n)) && !bindings.has("__filename");
  };
  const hasAnchoredArg = (_call: AstNode, args: AstNode[]): boolean => anyOpen(args);

  const PREDICATES = new Set(["startsWith", "endsWith", "includes", "indexOf", "lastIndexOf", "localeCompare"]);
  const COMPARISONS = new Set(["===", "!==", "==", "!=", "<", ">", "<=", ">=", "in", "instanceof"]);
  const calleeNameOf = (c: AstNode | undefined): string => String(c?.type === "Identifier" ? c.name : "");
  /** `throw`'s sibling forms: what is handed to these is printed, not opened. */
  const isMessageCall = (call: AstNode): boolean => {
    const callee = node(call.callee);
    if (!callee) return false;
    // A name is a sink only while nothing in the file binds it: a local `console` or `MyError` is the file's own function.
    const unboundName = (x: AstNode | undefined) => x?.type === "Identifier" && !binderCount.has(keyOfRef(x)) && !bindings.has(String(x.name));
    if (callee.type === "Identifier") return /Error$/.test(calleeNameOf(callee)) && unboundName(callee);
    if (callee.type !== "MemberExpression") return false;
    const obj = node(callee.object);
    if (obj?.type === "Identifier" && obj.name === "console") return unboundName(obj);
    const inner = node(obj?.object);
    return obj?.type === "MemberExpression" && inner?.type === "Identifier" && inner.name === "process" && unboundName(inner) && ["stderr", "stdout"].includes(String(node(obj.property)?.name)) && node(callee.property)?.name === "write";
  };
  const predicateCall = (call: AstNode): boolean => {
    const callee = node(call.callee);
    return callee?.type === "MemberExpression" && !callee.computed && PREDICATES.has(String(node(callee.property)?.name));
  };
  const recognised = (call: AstNode): string | null => {
    const callee = node(call.callee);
    const fn = (callee ? nameOf(callee) : null)?.replace(/^unbound:/, "");
    return fn === "join" || fn === "resolve" || fn === "dirname" || fn === "fileURLToPath" ? fn : null;
  };
  const isRequireCall = (call: AstNode): boolean => node(call.callee)?.type === "Identifier" && node(call.callee)?.name === "require" && !bindings.has("require");
  const isUrlNew = (n: AstNode): boolean => n.type === "NewExpression" && node(n.callee)?.type === "Identifier" && node(n.callee)?.name === "URL";

  // What each name holds is a fixed point, not a recursion: a name's kind is read from `nameTable` (a read in a cycle
  // sees the table's current value, "none" to begin with), and the passes below repeat until no entry rises. Kinds only
  // rise (none < closed < open) and every rule is monotone, so the result is the least fixed point whatever order the
  // names are visited in: no name's kind depends on a stack, a cut or an evaluation order (#3554 round 6). `evaluate()` below is a separate, unmemoised walk: it cuts a cycle with its `evaluating` set and answers UNKNOWN, which is the unproven side, and it stores nothing, so a cut cannot leak from one entry point into another.
  const kindMemo = new Map<AstNode, Kind>();
  const nameTable = new Map<string, Kind>();
  const refOfName = new Map<string, AstNode>();
  const seenThisPass = new Set<string>();
  let tableChanged = false;
  let kindDepth = 0;
  let tableVersion = 0;

  /** What a name holds: any initialiser, default or reassignment it carries, in any scope (over-approximated on purpose). */
  function nameKind(ref: AstNode): Kind {
    const name = String(ref.name);
    const key = keyOfRef(ref);
    if (seenThisPass.has(key)) return nameTable.get(key) ?? "none";
    seenThisPass.add(key);
    refOfName.set(key, ref);
    let k: Kind = "none";
    const sole = !bindings.has(name) ? soleConst(key) : undefined;
    const evaluated = sole ? evaluate(ref) : UNKNOWN;
    if (evaluated.kind === "dir" || evaluated.kind === "file" || evaluated.kind === "url") k = kindOfValue(evaluated);
    else if (evaluated.kind === "str") k = "none";
    else {
      const held = carried.get(key) ?? [];
      const compound = (x: AstNode) => x.type === "AssignmentExpression" && x.operator !== "=";
      for (const init of held.filter(x => !compound(x))) k = worse(k, kind(init));
      // `p = p + "/x"`: the right side reads the name it assigns, and the cycle cut at its own frame reads as "none".
      // Extending what the name already held is derived, exactly as `p += "/x"` is.
      const mentions = (x: unknown): boolean => isNode(x) && ((x.type === "Identifier" && keyOfRef(x) === key) || Object.values(x).some(v => (Array.isArray(v) ? v.some(mentions) : mentions(v))));
      if (k !== "none" && held.some(x => !compound(x) && x.type !== "Literal" && mentions(x) && x !== node(ref))) k = "open";
      // `p += "/x"` extends whatever p holds: derived if p held anything of ours, or the right side is.
      for (const init of held.filter(compound)) if (k !== "none" || kind(node(init.right)) !== "none") k = "open";
      // Destructured or iterated: derived from whatever it came from, never a location this reader evaluated.
      for (const init of carriedDerived.get(key) ?? []) if (kind(init) !== "none") k = "open";
    }
    const old = nameTable.get(key) ?? "none";
    const next = worse(old, k);
    if (!nameTable.has(key) || next !== old) {
      nameTable.set(key, next);
      if (next !== old) {
        tableChanged = true;
        tableVersion++;
        kindMemo.clear();
      }
    }
    return next;
  }

  function kind(n: AstNode | undefined): Kind {
    if (!n) return "none";
    const memo = kindMemo.get(n);
    if (memo !== undefined) return memo;
    const version = tableVersion;
    kindDepth++;
    let k: Kind;
    try {
      k = computeKind(n);
    } finally {
      kindDepth--;
    }
    if (kindDepth === 0) {
      // Outermost read: settle every name met so far, then read again from the fixed point.
      while (tableChanged) {
        tableChanged = false;
        seenThisPass.clear();
        for (const key of [...nameTable.keys()]) nameKind(refOfName.get(key)!);
        k = computeKind(n);
      }
    }
    if (version === tableVersion) kindMemo.set(n, k);
    return k;
  }

  const anyOpen = (xs: (AstNode | undefined)[]): boolean => xs.some(x => kind(x) !== "none");

  function computeKind(n: AstNode): Kind {
    if (isAnchor(n)) return "open";
    if (isFileAnchor(n)) return "closed";
    const args = ((n.arguments ?? []) as AstNode[]).filter(isNode);
    switch (n.type) {
      case "Identifier":
        return nameKind(n);
      case "CallExpression": {
        if (isMessageCall(n) || predicateCall(n) || isRequireCall(n)) return "none";
        if (recognised(n)) {
          if (!hasAnchoredArg(n, args)) return "none";
          const v = evaluate(n);
          // Reported at the call below; its value is not chased further, or one cause is reported at every later use.
          return v.kind === "unknown" || v.kind === "str" ? "none" : kindOfValue(v);
        }
        // A method on a derived value, or an open argument handed to code nobody modelled: reported at the call, and
        // what the call returns is not chased further.
        return "none";
      }
      case "NewExpression": {
        if (isMessageCall(n)) return "none";
        if (isUrlNew(n)) {
          if (!anyOpen(args)) return "none";
          const v = evaluate(n);
          return v.kind === "unknown" || v.kind === "str" ? "none" : kindOfValue(v);
        }
        return "none";
      }
      case "ImportExpression":
        return "none";
      case "MemberExpression": {
        const obj = node(n.object);
        if (obj && kind(obj) === "none" && !(n.computed && kind(node(n.property)) !== "none")) return "none";
        if (!n.computed && node(n.property)?.name === "pathname") {
          const v = evaluate(n);
          if (v.kind === "dir") return kindOfValue(v);
        }
        return "open";
      }
      case "ConditionalExpression":
        return worse(kind(node(n.consequent)), kind(node(n.alternate)));
      case "LogicalExpression":
        return worse(kind(node(n.left)), kind(node(n.right)));
      case "BinaryExpression":
        return COMPARISONS.has(String(n.operator)) ? "none" : anyOpen([node(n.left), node(n.right)]) ? "open" : "none";
      case "UnaryExpression":
        return ["!", "typeof", "void", "delete"].includes(String(n.operator)) ? "none" : kind(node(n.argument)) !== "none" ? "open" : "none";
      case "AwaitExpression":
      case "ChainExpression":
      case "ParenthesizedExpression":
        return kind(node(n.argument) ?? node(n.expression));
      case "SequenceExpression": {
        const xs = (n.expressions ?? []) as AstNode[];
        return kind(xs[xs.length - 1]);
      }
      case "AssignmentExpression": {
        if (n.operator === "=" && node(n.left)?.type === "Identifier") return parent.get(n)?.type === "ExpressionStatement" ? "none" : kind(node(n.right));
        return anyOpen([node(n.left), node(n.right)]) ? "open" : "none";
      }
      case "TemplateLiteral":
        return anyOpen((n.expressions ?? []) as AstNode[]) ? "open" : "none";
      case "TaggedTemplateExpression":
        return anyOpen([node(n.tag), node(n.quasi)]) ? "open" : "none";
      case "ArrayExpression": {
        // A list of known locations is a list of known locations; one derived element makes the list derived.
        const kinds = ((n.elements ?? []) as AstNode[]).filter(isNode).map(e => kind(e));
        return kinds.includes("open") ? "open" : kinds.includes("closed") ? "closed" : "none";
      }
      case "ObjectExpression":
        return anyOpen((n.properties ?? []) as AstNode[]) ? "open" : "none";
      case "Property":
        return anyOpen([node(n.value), n.computed ? node(n.key) : undefined]) ? "open" : "none";
      case "SpreadElement":
        return kind(node(n.argument)) !== "none" ? "open" : "none";
      default:
        return "none"; // statements, patterns, functions, literals: no value of their own
    }
  }

  // Binding positions are not uses: the name they bind is checked wherever it is read.
  const binding = new Set<AstNode>();
  const markPattern = (p: AstNode | undefined) => {
    if (!p) return;
    binding.add(p);
    if (p.type === "ObjectPattern") {
      for (const q of (p.properties ?? []) as AstNode[]) {
        if (q.type === "RestElement") markPattern(node(q.argument));
        else {
          binding.add(q);
          markPattern(node(q.value));
          if (!q.computed) {
            const key = node(q.key);
            if (key) binding.add(key);
          }
        }
      }
    } else if (p.type === "ArrayPattern") for (const e of (p.elements ?? []) as unknown[]) markPattern(node(e));
    else if (p.type === "AssignmentPattern") markPattern(node(p.left));
    else if (p.type === "RestElement") markPattern(node(p.argument));
  };
  for (const n of allNodes) {
    if (n.type === "VariableDeclarator") markPattern(node(n.id));
    else if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression") {
      for (const prm of (n.params ?? []) as unknown[]) markPattern(node(prm));
      markPattern(node(n.id));
    } else if (n.type === "AssignmentExpression" && node(n.left)?.type !== "MemberExpression") markPattern(node(n.left));
    else if (n.type === "ForOfStatement" || n.type === "ForInStatement") {
      const left = node(n.left);
      if (left && left.type !== "VariableDeclaration") markPattern(left);
    } else if (n.type === "CatchClause") markPattern(node(n.param));
    else if (n.type === "ClassDeclaration" || n.type === "ClassExpression") markPattern(node(n.id));
    else if (n.type === "Property" && !n.computed && parent.get(n)?.type === "ObjectExpression") {
      const key = node(n.key);
      if (key) binding.add(key);
    } else if (n.type === "MemberExpression" && !n.computed) {
      const prop = node(n.property);
      if (prop) binding.add(prop);
    } else if (n.type === "ImportDeclaration" || n.type === "ImportSpecifier" || n.type === "LabeledStatement" || n.type === "MethodDefinition" || n.type === "PropertyDefinition") {
      for (const c of childrenOf(n)) if (c.type === "Identifier") binding.add(c);
    }
  }

  const reported = new Set<AstNode>();
  const containsReported = (n: AstNode): boolean => reported.has(n) || childrenOf(n).some(containsReported);
  const ancestorReported = (n: AstNode): boolean => {
    for (let cur = parent.get(n); cur; cur = parent.get(cur)) if (reported.has(cur)) return true;
    return false;
  };
  const shorten = (n: AstNode): string => {
    const t = text(n);
    return t.length > 120 ? t.slice(0, 117) + "..." : t;
  };
  const report = (n: AstNode, why: string) => {
    reported.add(n);
    out.unproven.push(`${shorten(n)} ${why}`);
  };

  const literalSegments = (n: AstNode, at: AstNode, form: string) => {
    const v = evaluate(n);
    if (v.kind === "str") {
      if (v.value.startsWith(".")) out.imports.push(v.value);
    } else if (v.kind === "dir") {
      // `import(join(PACKAGE_ROOT, "x.json"))`: a module-anchored path, so a read.
      if (v.segments.length > 0) out.reads.push({ expression: text(at), up: v.up, segments: v.segments });
    } else out.unproven.push(`${form} of a specifier that is not a literal: ${text(at)}`);
  };

  for (const n of allNodes) {
    if ((n.type === "ImportDeclaration" || n.type === "ExportAllDeclaration" || n.type === "ExportNamedDeclaration") && node(n.source)) {
      const v = String(node(n.source)?.value);
      if (v.startsWith(".")) out.imports.push(v);
    } else if (n.type === "ImportExpression") {
      const arg = node(n.source);
      if (arg) {
        literalSegments(arg, n, "import()");
        if (evaluate(arg).kind === "unknown" && kind(arg) !== "none") reported.add(n);
      }
    } else if (n.type === "CallExpression" && isRequireCall(n)) {
      const arg = node(((n.arguments ?? []) as AstNode[])[0]);
      if (arg) {
        literalSegments(arg, n, "require()");
        if (evaluate(arg).kind === "unknown" && kind(arg) !== "none") reported.add(n);
      }
    }
  }

  // `import.meta.resolve(x)` and `require.resolve(x)` name a module-relative file the way `import` does.
  for (const n of allNodes) {
    if (n.type !== "CallExpression") continue;
    const callee = node(n.callee);
    const obj = node(callee?.object);
    const isResolve = callee?.type === "MemberExpression" && !callee.computed && node(callee.property)?.name === "resolve" &&
      (obj?.type === "MetaProperty" || (obj?.type === "Identifier" && obj.name === "require" && !bindings.has("require")));
    if (!isResolve) continue;
    const arg = node(((n.arguments ?? []) as AstNode[])[0]);
    if (arg?.type === "Literal" && typeof arg.value === "string") {
      if (arg.value.startsWith(".")) out.imports.push(arg.value);
    } else out.unproven.push(`${obj?.type === "MetaProperty" ? "import.meta.resolve()" : "require.resolve()"} of a specifier that is not a literal: ${text(n)}`);
  }

  // Consumers, children before parents, so a node whose argument is already
  // reported is not reported a second time for the same cause.
  for (const n of [...allNodes].reverse()) {
    const args = ((n.arguments ?? []) as AstNode[]).filter(isNode);
    if (n.type === "CallExpression" && recognised(n)) {
      if (!hasAnchoredArg(n, args)) continue;
      const v = evaluate(n);
      const fn = recognised(n);
      if (v.kind === "dir") {
        // `join(<module dir>, "..")` with nothing below is the find-the-root idiom, not a read of a file.
        // A `dirname` of an anchored join names the directory above it, and that directory is read from.
        if ((fn === "join" || fn === "resolve" || fn === "dirname") && v.segments.length > 0) out.reads.push({ expression: text(n), up: v.up, segments: v.segments });
      } else if (v.kind !== "file" && v.kind !== "url" && !args.some(containsReported)) {
        report(n, "has an argument derived from this module's directory that is not a proven literal");
      }
    } else if (isUrlNew(n)) {
      if (!anyOpen(args)) continue;
      const v = evaluate(n);
      if (v.kind === "dir") {
        if (v.segments.length > 0) out.reads.push({ expression: text(n), up: v.up, segments: v.segments });
      } else if (!args.some(containsReported)) report(n, "is derived from this module's directory and its path is not a proven literal");
    } else if ((n.type === "CallExpression" || n.type === "NewExpression") && !isMessageCall(n) && !predicateCall(n) && !isRequireCall(n)) {
      const callee = node(n.callee);
      const derivedCallee = callee?.type === "MemberExpression" && kind(node(callee.object)) !== "none";
      if ((derivedCallee || args.some(a => kind(a) === "open")) && !containsReported(n)) {
        report(n, "hands a value derived from this module's directory to code this reader does not model");
      }
    }
  }

  // Everything else: the outermost open value in each expression must end in one of the proven forms.
  const MESSAGE_PARENTS = new Set(["ThrowStatement"]);
  const carriedBy = (n: AstNode, p: AstNode): boolean => {
    switch (p.type) {
      case "ConditionalExpression":
        return p.test !== n;
      case "LogicalExpression":
      case "TemplateLiteral":
      case "TaggedTemplateExpression":
      case "ArrayExpression":
      case "ObjectExpression":
      case "Property":
      case "SpreadElement":
      case "AwaitExpression":
      case "ChainExpression":
      case "ParenthesizedExpression":
        return kind(p) !== "none";
      case "SequenceExpression":
        return ((p.expressions ?? []) as AstNode[]).at(-1) === n;
      case "BinaryExpression":
        return !COMPARISONS.has(String(p.operator));
      case "UnaryExpression":
        return !["!", "typeof", "void", "delete"].includes(String(p.operator));
      case "MemberExpression":
        return p.object === n || (!!p.computed && p.property === n);
      case "CallExpression":
      case "NewExpression":
        return kind(p) === "open" && !isMessageCall(p);
      case "AssignmentExpression":
        return p.operator !== "=" || node(p.left)?.type !== "Identifier" || parent.get(p)?.type !== "ExpressionStatement";
      default:
        return false;
    }
  };
  const testPosition = (n: AstNode, p: AstNode): boolean =>
    (p.type === "IfStatement" || p.type === "WhileStatement" || p.type === "DoWhileStatement" || p.type === "ForStatement" || p.type === "ConditionalExpression") && p.test === n;
  const contextOk = (n: AstNode, p: AstNode): boolean => {
    if (testPosition(n, p)) return true;
    // The direct arguments of the forms that evaluate them: a call that did not evaluate was reported at the call.
    if (p.type === "ImportExpression" || (p.type === "CallExpression" && (recognised(p) || isRequireCall(p))) || isUrlNew(p)) return true;
    if (MESSAGE_PARENTS.has(p.type)) return true;
    // Compared, or asked a yes/no question: no path is derived from it.
    if (p.type === "BinaryExpression" && COMPARISONS.has(String(p.operator))) return true;
    if (p.type === "UnaryExpression" && ["!", "typeof", "void"].includes(String(p.operator))) return true;
    if ((p.type === "CallExpression" || p.type === "NewExpression") && (isMessageCall(p) || predicateCall(p))) return true;
    if (p.type === "VariableDeclarator") {
      const declaration = parent.get(p);
      return p.init === n && parent.get(declaration as AstNode)?.type !== "ExportNamedDeclaration";
    }
    if (p.type === "AssignmentExpression") return p.right === n && p.operator === "=" && node(p.left)?.type === "Identifier";
    if (p.type === "AssignmentPattern") return p.right === n;
    return false;
  };
  for (const n of [...allNodes].reverse()) {
    if (binding.has(n)) continue;
    const p = parent.get(n);
    if (!p) continue;
    // A proven location handed OUT of the function that proved it (`return join(dir, "x")`) is read at its
    // callers, which this reader does not follow: a `+` there builds a path nobody evaluated.
    if (kind(n) === "closed" && (p.type === "ReturnStatement" || (p.type === "ArrowFunctionExpression" && p.body === n))) {
      if (!ancestorReported(n) && !containsReported(n)) report(n, "is a location this module proves, returned to callers this reader does not follow");
      continue;
    }
    // The same value handed out by `export const X = join(...)`, `export { X }` or `export default X`: the importing
    // module glues onto it, and this reader reads one module at a time (#3554 round 9).
    if (kind(n) === "closed") {
      const decl = p.type === "VariableDeclarator" && p.init === n ? parent.get(parent.get(p) as AstNode) : undefined;
      const exported = decl?.type === "ExportNamedDeclaration" || p.type === "ExportSpecifier" || p.type === "ExportDefaultDeclaration";
      if (exported && n.type !== "Literal" && !ancestorReported(n) && !containsReported(n)) {
        report(n, "is a location this module proves, exported to importers this reader does not follow");
      }
      continue;
    }
    if (kind(n) !== "open") continue;
    // A predicate's callee (`dir.startsWith(...)`) is a derived value only until the call turns it into a boolean.
    if (n.type === "MemberExpression" && p.type === "CallExpression" && p.callee === n && predicateCall(p)) continue;
    if (carriedBy(n, p) || containsReported(n) || ancestorReported(n)) continue;
    if (contextOk(n, p)) continue;
    report(n, "is derived from this module's directory and is used in a way this reader does not prove");
  }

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
