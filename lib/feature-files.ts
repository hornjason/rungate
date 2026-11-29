/**
 * feature-files.ts — each feature's files, read from the import graph of the
 * entry files its manifest names (ADR-028, decision 2; #2973).
 *
 * A consumer's manifest names where each feature starts. What the feature is
 * made of is then derived, never declared and never guessed by name: every
 * file its entry files reach through the imports that load at run time. Each
 * file keeps the import that first reached it, so a card can say why a file
 * counts.
 *
 * ## What is followed
 *
 * - `import … from "x"`, `import "x"`, `export … from "x"`, a literal
 *   `import("x")` and a literal `require("x")`, as they stand once the file is
 *   transpiled. A file reached only through `import type` or `export type` is
 *   not loaded at run time and is not followed.
 * - A relative specifier, from the importing file's directory, with the
 *   extensions a TypeScript project leaves off, `.js` written for a `.ts`
 *   file, and a directory's `index`.
 * - A specifier matching the root `tsconfig.json`'s `paths` (through its
 *   `extends`), resolved from `baseUrl`, or from the config that declares
 *   `paths` when there is no `baseUrl`; then one resolved from `baseUrl`.
 * - A `#` specifier through the root package.json's `imports`, when its
 *   target is a path (`"#lib/*": "./src/lib/*.ts"`).
 * - A package or builtin specifier names nothing in the tree and is not
 *   followed.
 * - A file that is not JavaScript or TypeScript is listed. Data, images,
 *   fonts and media import nothing; any other file (a stylesheet, a `.svelte`
 *   or `.vue` component) is UNMEASURED for its imports.
 *
 * ## What is UNMEASURED
 *
 * Anything that could not be followed is listed with the file that imports
 * it, never dropped: a computed `import()` or `require()`, a specifier that
 * resolves to no file, one that leaves the repository or reaches a file
 * through a link out of it, a file that cannot be read or parsed, every bare
 * specifier when the tsconfig cannot be read (since any of them could be an
 * alias), a `#` specifier package.json does not map to a path, and a package
 * linked into node_modules from inside the repository (a workspace package,
 * which is the repository's own code). A reading with fewer files and nothing listed here would look
 * complete (SUCCESS.md claim 4).
 *
 * A file the tree spells differently (`./Foo` for `foo.ts`) resolves to no
 * file, through the same segment-by-segment listing the manifest validator
 * uses, so a case-insensitive file system gives the answer a case-sensitive
 * one does.
 *
 * Only the root `tsconfig.json` is read. A nested package with its own
 * tsconfig resolves its aliases through the root's.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "fs";
import { builtinModules } from "module";
import { join, posix, relative, sep } from "path";
import { parse } from "acorn";

import { spellingIn } from "./feature-manifest";
import { walkNodes, type AstNode } from "./ts-ast";

/** A file in a feature, and the import that first reached it. */
export interface FeatureFile {
  path: string;
  reachedBy: "entry" | { from: string; specifier: string };
}

/** An import that could not be followed. `specifier` is null for a whole file, or a computed import. */
export interface UnmeasuredImport {
  from: string;
  specifier: string | null;
  why: string;
}

export interface FeatureFiles {
  feature: string;
  /** Sorted by path. */
  files: FeatureFile[];
  /** In the order the walk met them. */
  unmeasured: UnmeasuredImport[];
}

/** Files read for their imports. */
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
/** Files that import nothing: data, images, fonts, media. Any other file a feature reaches is listed, and UNMEASURED for its imports. */
const LEAF = /\.(json|json5|ya?ml|csv|txt|md|svg|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|wasm|mp3|mp4|webm|wav|ogg)$/i;
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
/** A specifier written with the extension the compiled file will have, for a source file that has another. */
const WRITTEN_FOR: Array<[string, string[]]> = [
  [".js", [".ts", ".tsx"]],
  [".jsx", [".tsx"]],
  [".mjs", [".mts"]],
  [".cjs", [".cts"]],
];
const BUILTINS = new Set(builtinModules);

const PARSE_OPTIONS = {
  ecmaVersion: "latest",
  sourceType: "module",
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowHashBang: true,
} as const;

/** One import as written in a file: a specifier, or a computed one of a kind. */
type Written = { specifier: string } | { computed: "import()" | "require()" };

/** The root tsconfig's aliases: `paths` with the directory they resolve from, and `baseUrl`. */
type Aliases =
  | { kind: "read"; paths: Array<{ pattern: string; targets: string[] }>; pathsFrom: string; baseUrl: string | null }
  | { kind: "unread"; why: string };

/**
 * Every feature's files. `root` is the repository; each feature's entry
 * files are repository-relative, as the manifest writes them.
 */
export function featureFiles(root: string, features: readonly { name: string; entryFiles: readonly string[] }[]): FeatureFiles[] {
  const listings = new Map<string, string[] | Error>();
  const list = (dir: string): string[] => {
    let names = listings.get(dir);
    if (names === undefined) {
      try {
        names = readdirSync(dir);
      } catch (e) {
        names = e as Error;
      }
      listings.set(dir, names);
    }
    if (names instanceof Error) throw names;
    return names;
  };
  const rootReal = realpathSync(root);
  const lookup = (rel: string) => look(root, rootReal, rel, list);
  const parsed = new Map<string, Written[] | { unparsed: string }>();
  const resolver: Resolver = {
    root,
    aliases: readAliases(root),
    imports: readPackageImports(root),
    lookup,
    linkedPackage: name => {
      const at = join(root, "node_modules", name);
      try {
        if (!lstatSync(at).isSymbolicLink()) return null;
        const inside = relative(rootReal, realpathSync(at));
        if (inside === ".." || inside.startsWith(`..${sep}`) || inside.startsWith(sep)) return null;
        // Review of #2975: a link into a node_modules directory is an installed
        // package (pnpm's .pnpm store, Bun's isolated linker), not the
        // repository's own code.
        if (inside.split(sep).includes("node_modules")) return null;
        return inside.split(sep).join("/");
      } catch {
        return null;
      }
    },
  };

  return features.map(feature => {
    const reached = new Map<string, FeatureFile>();
    const unmeasured: UnmeasuredImport[] = [];
    const queue: string[] = [];

    for (const entry of feature.entryFiles) {
      const at = lookup(entry);
      if (at.kind !== "file") {
        unmeasured.push({ from: entry, specifier: null, why: `the entry file could not be read: ${lookupWhy(at)}` });
        continue;
      }
      if (!reached.has(entry)) {
        reached.set(entry, { path: entry, reachedBy: "entry" });
        queue.push(entry);
      }
    }

    for (let i = 0; i < queue.length; i++) {
      const from = queue[i];
      if (!SOURCE.test(from)) {
        // Review of #2975: a file that can import (a stylesheet, a .svelte or
        // .vue component) is listed, and that its imports were not read is said.
        if (!LEAF.test(from)) unmeasured.push({ from, specifier: null, why: "is not JavaScript or TypeScript, so its imports were not read" });
        continue;
      }
      let written = parsed.get(from);
      if (written === undefined) {
        written = readImports(root, from);
        parsed.set(from, written);
      }
      if (!Array.isArray(written)) {
        unmeasured.push({ from, specifier: null, why: written.unparsed });
        continue;
      }
      for (const w of written) {
        if ("computed" in w) {
          unmeasured.push({ from, specifier: null, why: `${w.computed === "import()" ? "an import()" : "a require()"} whose specifier is computed` });
          continue;
        }
        const r = resolve(from, w.specifier, resolver);
        if (r.kind === "outside-tree") continue;
        if (r.kind === "unmeasured") {
          unmeasured.push({ from, specifier: w.specifier, why: r.why });
          continue;
        }
        if (!reached.has(r.path)) {
          reached.set(r.path, { path: r.path, reachedBy: { from, specifier: w.specifier } });
          queue.push(r.path);
        }
      }
    }

    const files = [...reached.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { feature: feature.name, files, unmeasured };
  });
}

type Lookup =
  | { kind: "file" }
  | { kind: "absent" }
  | { kind: "directory" }
  | { kind: "spelled"; as: string }
  | { kind: "outside" }
  | { kind: "unread"; why: string };

/** What is at `rel`, held to the tree's own spelling of every segment and to the repository by its real path. */
function look(root: string, rootReal: string, rel: string, list: (dir: string) => string[]): Lookup {
  const spelling = spellingIn(root, rel, list);
  if (spelling.kind !== "same") return spelling;
  const abs = join(root, rel);
  try {
    const inside = relative(rootReal, realpathSync(abs));
    if (inside === ".." || inside.startsWith(`..${sep}`) || inside.startsWith(sep)) return { kind: "outside" };
    return statSync(abs).isFile() ? { kind: "file" } : { kind: "directory" };
  } catch (e) {
    return { kind: "unread", why: (e as NodeJS.ErrnoException).code ?? String(e) };
  }
}

function lookupWhy(at: Lookup): string {
  switch (at.kind) {
    case "absent":
      return "the tree does not hold it";
    case "directory":
      return "it is not a file";
    case "spelled":
      return `the tree spells it '${at.as}'`;
    case "outside":
      return "it leads outside the repository through a link";
    case "unread":
      return at.why;
    default:
      return at.kind;
  }
}

type Resolution = { kind: "file"; path: string } | { kind: "outside-tree" } | { kind: "unmeasured"; why: string };

/** What the walk needs to resolve a specifier that is not relative: the tsconfig's aliases, package.json's `imports`, and the tree. */
interface Resolver {
  /** The repository, to ask whether a path outside it is a file. */
  root: string;
  aliases: Aliases;
  imports: PackageImports;
  lookup: (rel: string) => Lookup;
  /** Where `node_modules/<name>` really is, repository-relative, when it is a link into the repository; null otherwise. */
  linkedPackage: (name: string) => string | null;
}

/** " (the tree spells it '…')", or nothing. */
const spelledAs = (spelled: string | null) => (spelled === null ? "" : ` (the tree spells it '${spelled}')`);

/** Where `specifier`, written in `from`, leads. */
function resolve(from: string, specifier: string, r: Resolver): Resolution {
  if (specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../")) {
    const base = posix.normalize(posix.join(posix.dirname(from), specifier));
    if (base === ".." || base.startsWith("../")) return { kind: "unmeasured", why: "leaves the repository" };
    const p = probe(base, r);
    return p.kind === "none" ? { kind: "unmeasured", why: `resolves to no file in the tree${spelledAs(p.spelled)}` } : p;
  }
  if (specifier.startsWith("/")) return { kind: "unmeasured", why: "is an absolute path, which names no file in the repository" };
  if (specifier.startsWith("node:") || specifier.startsWith("bun:") || BUILTINS.has(specifier)) return { kind: "outside-tree" };
  // Review of #2975: a `#` specifier is the package's own subpath import,
  // which can name a file in the tree.
  if (specifier.startsWith("#")) return resolveImport(specifier, r);
  if (r.aliases.kind === "unread") {
    return { kind: "unmeasured", why: `tsconfig.json could not be read, so whether this is a path alias is unknown (${r.aliases.why})` };
  }
  const match = matchPaths(specifier, r.aliases.paths);
  if (match) {
    let spelled: string | null = null;
    for (const target of match.targets) {
      // Review of #2975: a target outside the repository is probed too, so one
      // that exists there is named rather than passed over for a later one.
      const base = posix.normalize(posix.join(r.aliases.baseUrl ?? r.aliases.pathsFrom, target.replace("*", match.star)));
      const p = probe(base, r);
      if (p.kind !== "none") return p;
      spelled ??= p.spelled;
    }
    return { kind: "unmeasured", why: `matches the tsconfig path '${match.pattern}' and resolves to no file in the tree${spelledAs(spelled)}` };
  }
  if (r.aliases.baseUrl !== null) {
    const p = probe(posix.normalize(posix.join(r.aliases.baseUrl, specifier)), r);
    if (p.kind !== "none") return p;
    // Review of #2975: a name the tree holds under another spelling is a
    // broken import on a case-sensitive file system, never a package.
    if (p.spelled !== null) return { kind: "unmeasured", why: `resolves from baseUrl to no file in the tree${spelledAs(p.spelled)}` };
  }
  // Review of #2975: a workspace package linked into node_modules from inside
  // the repository is the repository's own code, which this does not follow.
  const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
  const linked = r.linkedPackage(name);
  if (linked !== null) {
    return { kind: "unmeasured", why: `names a package linked into node_modules from '${linked}' inside the repository, which this reader does not follow` };
  }
  return { kind: "outside-tree" };
}

/** A `#` subpath import, through the root package.json's `imports`. */
function resolveImport(specifier: string, r: Resolver): Resolution {
  if (r.imports.kind === "unread") return { kind: "unmeasured", why: `package.json could not be read, so this subpath import is unresolved (${r.imports.why})` };
  const match = matchPaths(specifier, Object.entries(r.imports.map).map(([pattern, target]) => ({ pattern, targets: [target as never] })));
  if (!match) return { kind: "unmeasured", why: "matches no entry in package.json's imports" };
  const target: unknown = match.targets[0];
  if (typeof target !== "string") return { kind: "unmeasured", why: `matches package.json's imports '${match.pattern}', whose conditions this reader does not resolve` };
  if (!target.startsWith("./")) return { kind: "outside-tree" };
  const base = posix.normalize(target.replace("*", match.star));
  if (base === ".." || base.startsWith("../")) return { kind: "unmeasured", why: "leaves the repository" };
  const p = probe(base, r);
  return p.kind === "none"
    ? { kind: "unmeasured", why: `matches package.json's imports '${match.pattern}' and resolves to no file in the tree${spelledAs(p.spelled)}` }
    : p;
}

/**
 * The first file `base` names, trying the extensions a specifier leaves off;
 * `none` when nothing is there, with the first spelling the tree holds
 * differently. A link out of the tree or an unreadable path is its own reason.
 */
function probe(base: string, r: Resolver): Resolution | { kind: "none"; spelled: string | null } {
  const candidates = [base, ...EXTENSIONS.map(e => base + e)];
  for (const [written, sources] of WRITTEN_FOR) {
    if (base.endsWith(written)) for (const s of sources) candidates.push(base.slice(0, -written.length) + s);
  }
  candidates.push(...EXTENSIONS.map(e => posix.join(base, `index${e}`)));
  // A base outside the repository is asked only whether a file is there: the
  // resolver would load it, so it is named, never read or passed over.
  if (base === ".." || base.startsWith("../")) {
    for (const c of candidates) {
      try {
        if (statSync(join(r.root, c)).isFile()) return { kind: "unmeasured", why: `resolves to '${c}', outside the repository` };
      } catch {}
    }
    return { kind: "none", spelled: null };
  }
  let spelled: string | null = null;
  for (const c of candidates) {
    if (c === ".") continue;
    const at = r.lookup(c);
    if (at.kind === "file") return { kind: "file", path: c };
    if (at.kind === "outside") return { kind: "unmeasured", why: `resolves to '${c}', which leads outside the repository through a link` };
    if (at.kind === "unread") return { kind: "unmeasured", why: `resolves to '${c}', which could not be read (${at.why})` };
    if (at.kind === "spelled" && spelled === null) spelled = at.as;
  }
  return { kind: "none", spelled };
}

/** The `paths` entry TypeScript would use: an exact key, else the wildcard key with the longest prefix. */
function matchPaths(specifier: string, paths: Array<{ pattern: string; targets: string[] }>): { pattern: string; targets: string[]; star: string } | null {
  const exact = paths.find(p => p.pattern === specifier && !p.pattern.includes("*"));
  if (exact) return { ...exact, star: "" };
  let best: { pattern: string; targets: string[]; star: string } | null = null;
  let bestPrefix = -1;
  for (const p of paths) {
    const at = p.pattern.indexOf("*");
    if (at < 0) continue;
    const prefix = p.pattern.slice(0, at);
    const suffix = p.pattern.slice(at + 1);
    if (specifier.length < prefix.length + suffix.length || !specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    if (prefix.length > bestPrefix) {
      bestPrefix = prefix.length;
      best = { ...p, star: specifier.slice(prefix.length, specifier.length - suffix.length) };
    }
  }
  return best;
}

/** The root package.json's `imports` map, for `#` specifiers. No file or no map is an empty map; a file that cannot be read is `unread`. */
type PackageImports = { kind: "read"; map: Record<string, unknown> } | { kind: "unread"; why: string };

function readPackageImports(root: string): PackageImports {
  let text: string;
  try {
    text = readFileSync(join(root, "package.json"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "read", map: {} };
    return { kind: "unread", why: (e as NodeJS.ErrnoException).code ?? String(e) };
  }
  try {
    const pkg = JSON.parse(text) as { imports?: unknown };
    if (pkg.imports === undefined) return { kind: "read", map: {} };
    if (typeof pkg.imports !== "object" || pkg.imports === null || Array.isArray(pkg.imports)) return { kind: "unread", why: "its imports is not an object" };
    return { kind: "read", map: pkg.imports as Record<string, unknown> };
  } catch (e) {
    return { kind: "unread", why: `not JSON (${(e as Error).message})` };
  }
}

/** Bun's JSONC reader: comments and trailing commas, as tsconfig allows. */
const jsonc = (Bun as unknown as { JSONC: { parse(text: string): unknown } }).JSONC;

/**
 * The root tsconfig's `paths` and `baseUrl`, through its `extends`. No
 * tsconfig means no aliases; one that cannot be read is `unread`, because a
 * bare specifier could then be an alias nobody can resolve.
 */
function readAliases(root: string): Aliases {
  let text: string;
  try {
    text = readFileSync(join(root, "tsconfig.json"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "read", paths: [], pathsFrom: ".", baseUrl: null };
    return { kind: "unread", why: (e as NodeJS.ErrnoException).code ?? String(e) };
  }
  const found: { paths?: { value: Record<string, string[]>; from: string }; baseUrl?: string } = {};
  const seen = new Set<string>();
  const read = (rel: string, body: string): string | null => {
    if (seen.has(rel)) return null;
    seen.add(rel);
    let config: { extends?: unknown; compilerOptions?: { paths?: unknown; baseUrl?: unknown } };
    try {
      config = jsonc.parse(body) as typeof config;
    } catch (e) {
      return `${rel} is not readable JSON (${(e as Error).message})`;
    }
    if (typeof config !== "object" || config === null) return `${rel} is not an object`;
    const dir = posix.dirname(rel);
    const options = config.compilerOptions ?? {};
    // This config's own values win over anything it extends, so they are taken before its parents are read.
    if (found.paths === undefined && options.paths !== undefined) {
      if (typeof options.paths !== "object" || options.paths === null) return `${rel}'s compilerOptions.paths is not an object`;
      found.paths = { value: options.paths as Record<string, string[]>, from: dir };
    }
    if (found.baseUrl === undefined && typeof options.baseUrl === "string") found.baseUrl = posix.normalize(posix.join(dir, options.baseUrl));
    const parents = config.extends === undefined ? [] : Array.isArray(config.extends) ? [...config.extends].reverse() : [config.extends];
    for (const parent of parents) {
      if (typeof parent !== "string") return `${rel}'s extends is not a path`;
      // A relative parent is a file; a package parent is `<name>.json` under
      // node_modules, or the package's own tsconfig.json when it names the
      // package itself, as `@tsconfig/node20` does (review of #2975).
      const json = (p: string) => (p.endsWith(".json") ? [p] : [`${p}.json`, `${p}/tsconfig.json`]);
      const tried = parent.startsWith(".")
        ? json(posix.join(dir, parent)).map(p => posix.normalize(p))
        : json(posix.join("node_modules", parent));
      let parentRel = "";
      let parentText: string | null = null;
      let why = "";
      for (const candidate of tried) {
        try {
          parentText = readFileSync(join(root, candidate), "utf8");
          parentRel = candidate;
          break;
        } catch (e) {
          why ||= (e as NodeJS.ErrnoException).code ?? String(e);
        }
      }
      if (parentText === null) return `${rel} extends '${parent}', which could not be read at ${tried.join(" or ")} (${why})`;
      const problem = read(parentRel, parentText);
      if (problem) return problem;
    }
    return null;
  };
  const problem = read("tsconfig.json", text);
  if (problem) return { kind: "unread", why: problem };
  const paths = Object.entries(found.paths?.value ?? {}).map(([pattern, targets]) => ({
    pattern,
    targets: Array.isArray(targets) ? targets.filter((t): t is string => typeof t === "string") : [],
  }));
  return { kind: "read", paths, pathsFrom: found.paths?.from ?? ".", baseUrl: found.baseUrl ?? null };
}

/** The loader that strips a file's types, or null when acorn reads it as it is. */
function loaderFor(path: string): "ts" | "tsx" | "jsx" | null {
  if (/\.tsx$/.test(path)) return "tsx";
  if (/\.[mc]?ts$/.test(path)) return "ts";
  if (/\.jsx$/.test(path)) return "jsx";
  return null;
}

/** The imports a source file makes, in source order, or why they could not be read. */
function readImports(root: string, rel: string): Written[] | { unparsed: string } {
  let text: string;
  try {
    text = readFileSync(join(root, rel), "utf8");
  } catch (e) {
    return { unparsed: `could not be read, so its imports were not read (${(e as NodeJS.ErrnoException).code ?? String(e)})` };
  }
  let tree: AstNode;
  try {
    tree = parseSource(rel, text);
  } catch (e) {
    return { unparsed: `could not be parsed, so its imports were not read (${(e as Error).message})` };
  }
  const out: Written[] = [];
  for (const node of walkNodes(tree)) {
    if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration") {
      const source = node.source as AstNode | null | undefined;
      if (source) out.push({ specifier: String((source as { value?: unknown }).value) });
    } else if (node.type === "ImportExpression") {
      const spec = literal(node.source as AstNode);
      out.push(spec === null ? { computed: "import()" } : { specifier: spec });
    } else if (node.type === "CallExpression") {
      const callee = node.callee as AstNode & { name?: string };
      const args = node.arguments as AstNode[];
      if (callee.type === "Identifier" && callee.name === "require" && args.length >= 1) {
        const spec = literal(args[0]);
        out.push(spec === null ? { computed: "require()" } : { specifier: spec });
      }
    }
  }
  return out;
}

/** A string literal, or a template with nothing interpolated; null for anything computed. */
function literal(node: AstNode): string | null {
  const n = node as AstNode & { value?: unknown; expressions?: unknown[]; quasis?: Array<{ value: { cooked: string | null } }> };
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  if (n.type === "TemplateLiteral" && n.expressions?.length === 0 && n.quasis?.[0]?.value.cooked != null) return n.quasis[0].value.cooked;
  return null;
}

/**
 * The file's syntax tree. TypeScript and JSX are transpiled first, which
 * removes type-only imports; plain JavaScript is read as it is, and through
 * the JSX loader when it holds JSX.
 */
function parseSource(rel: string, text: string): AstNode {
  const loader = loaderFor(rel);
  const transpile = (l: "ts" | "tsx" | "jsx") =>
    new Bun.Transpiler({ loader: l, macro: false, deadCodeElimination: false } as unknown as ConstructorParameters<typeof Bun.Transpiler>[0]).transformSync(text);
  if (loader !== null) return parse(transpile(loader), PARSE_OPTIONS) as unknown as AstNode;
  try {
    return parse(text, PARSE_OPTIONS) as unknown as AstNode;
  } catch (first) {
    try {
      return parse(transpile("jsx"), PARSE_OPTIONS) as unknown as AstNode;
    } catch {
      throw first;
    }
  }
}
