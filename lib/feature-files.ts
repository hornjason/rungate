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
 *   `paths` when there is no `baseUrl`. Then, when no `paths` pattern
 *   matched or none of its targets exists, one resolved from `baseUrl`, and
 *   then an installed package: the order TypeScript tries them in (review
 *   round 2 of #3024).
 * - A `#` specifier through the root package.json's `imports`, when its
 *   target is a path (`"#lib/*": "./src/lib/*.ts"`); a target that is not a
 *   path is read as a bare specifier.
 * - A builtin, a `node:` or `bun:` specifier, and a package installed in the
 *   root node_modules name nothing in the tree and are not followed. A package
 *   is installed when `node_modules/<name>` is a directory there, or a link
 *   into a node_modules directory or out of the repository (#2981).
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
 * alias), a `#` specifier package.json does not map, a package linked into
 * node_modules from inside the repository (a workspace package, which is the
 * repository's own code), and any other bare specifier: one that names no
 * builtin and no installed package, or whose `node_modules/<name>` cannot be
 * followed (#2981). A reading with fewer files and nothing listed here would
 * look complete (SUCCESS.md claim 4).
 *
 * Whether tsconfig.json (and each `extends` parent), package.json,
 * `node_modules/<name>` and a path outside the repository are there is
 * decided by the one presence decider, {@link Presence.decide}, so a dangling
 * link or an unreadable directory is never read as nothing there (#2981). A
 * path in the tree is not: `look` decides it from the tree's own listing
 * (below), and a name the listing holds that cannot be followed is `unread`
 * with its error, never absent (review round 2 of #3011).
 *
 * A file the tree spells differently (`./Foo` for `foo.ts`) resolves to no
 * file, through the same segment-by-segment listing the manifest validator
 * uses, so a case-insensitive file system gives the answer a case-sensitive
 * one does.
 *
 * Only the root `tsconfig.json` and the root node_modules are read. A nested
 * package with its own tsconfig resolves its aliases through the root's, and
 * a package installed only in a nested node_modules is UNMEASURED.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "fs";
import { builtinModules } from "module";
import { join, posix, relative, sep } from "path";
import { parse } from "acorn";

import { spellingIn } from "./feature-manifest";
import { codeOf, Presence } from "./path-probe";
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
    installed: name => installedPackage(root, rootReal, name),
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

/**
 * Where a specifier leads. `notThere` marks the package readings that found
 * nothing at `node_modules/<name>` (or no package name at all), so the
 * `paths` fallback (a catch-all or an exact key that matched with no target)
 * can keep its own reason only then (#3023).
 */
type Resolution = { kind: "file"; path: string } | { kind: "outside-tree" } | { kind: "unmeasured"; why: string; notThere?: true };

/** What the walk needs to resolve a specifier that is not relative: the tsconfig's aliases, package.json's `imports`, and the tree. */
interface Resolver {
  /** The repository, to ask whether a path outside it is a file. */
  root: string;
  aliases: Aliases;
  imports: PackageImports;
  lookup: (rel: string) => Lookup;
  /** Outside the tree when `node_modules/<name>` is an installed package; UNMEASURED, with why, otherwise. */
  installed: (name: string) => Resolution;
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
  if (isBuiltin(specifier)) return { kind: "outside-tree" };
  // Review of #2975: a `#` specifier is the package's own subpath import,
  // which can name a file in the tree.
  if (specifier.startsWith("#")) return resolveImport(specifier, r);
  if (r.aliases.kind === "unread") {
    return { kind: "unmeasured", why: `tsconfig.json could not be read, so whether this is a path alias is unknown (${r.aliases.why})` };
  }
  const match = matchPaths(specifier, r.aliases.paths);
  let aliasMiss: string | null = null;
  if (match) {
    let spelled: string | null = null;
    for (const target of match.targets) {
      // Review of #2975: a target outside the repository is probed too, so one
      // that exists there is named rather than passed over for a later one.
      const base = posix.normalize(posix.join(r.aliases.baseUrl ?? r.aliases.pathsFrom, target.replaceAll("*", () => match.star)));
      const p = probe(base, r);
      if (p.kind !== "none") return p;
      spelled ??= p.spelled;
    }
    const missed = `matches the tsconfig path '${match.pattern}' and resolves to no file in the tree${spelledAs(spelled)}`;
    // A target the tree spells differently is a broken import on a
    // case-sensitive file system, so nothing is tried after it.
    if (spelled !== null) return { kind: "unmeasured", why: missed };
    aliasMiss = missed;
  }
  // Review round 2 of #3011, and round 2 of #3024: a `paths` pattern that
  // matched with no target goes on as TypeScript does, to `baseUrl` and then
  // node_modules, so a file baseUrl resolves is never hidden by an installed
  // package of the same name.
  if (r.aliases.baseUrl !== null) {
    const p = probe(posix.normalize(posix.join(r.aliases.baseUrl, specifier)), r);
    if (p.kind !== "none") return p;
    // Review of #2975: a name the tree holds under another spelling is a
    // broken import on a case-sensitive file system, never a package.
    if (p.spelled !== null) return { kind: "unmeasured", why: `resolves from baseUrl to no file in the tree${spelledAs(p.spelled)}` };
  }
  const pkg = resolvePackage(specifier, r);
  // #3023: whatever is at node_modules/<name> gives the reading the non-alias
  // path gives (a link that cannot be followed, a workspace link, something
  // that is not a directory); only nothing there keeps the alias line.
  if (aliasMiss !== null && pkg.kind === "unmeasured" && pkg.notThere === true) return { kind: "unmeasured", why: aliasMiss };
  return pkg;
}

const isBuiltin = (specifier: string) => specifier.startsWith("node:") || specifier.startsWith("bun:") || BUILTINS.has(specifier);

/**
 * A bare specifier no alias claimed (#2981): outside the tree only when it is
 * a builtin or a package installed in node_modules, and UNMEASURED otherwise,
 * so a specifier of a shape no rule knows is named rather than dropped.
 */
function resolvePackage(specifier: string, r: Resolver): Resolution {
  if (isBuiltin(specifier)) return { kind: "outside-tree" };
  const scoped = specifier.startsWith("@");
  const name = specifier.split("/").slice(0, scoped ? 2 : 1);
  if (name.length < (scoped ? 2 : 1) || name.some(part => part === "" || part === "@" || part.startsWith("."))) {
    return { kind: "unmeasured", why: "is neither a path in the tree nor a package name", notThere: true };
  }
  return r.installed(name.join("/"));
}

/**
 * What `node_modules/<name>` at the root is (#2981), decided by the one
 * presence decider. Outside the tree when its real path is in a node_modules
 * directory (a directory there, or a link into pnpm's store or Bun's isolated
 * linker, review of #2975) or out of the repository (a package whose code
 * lives elsewhere names nothing in it). A link to elsewhere in the
 * repository is a workspace package, the repository's own code, which this
 * does not follow. Nothing there, something that is not a directory, and a
 * link that cannot be followed are UNMEASURED with why: none of them has been
 * shown to be an installed package.
 */
function installedPackage(root: string, rootReal: string, name: string): Resolution {
  const rel = `node_modules/${name}`;
  const at = join(root, "node_modules", name);
  const unfollowed = (why: string): Resolution => ({ kind: "unmeasured", why: `names '${rel}', which could not be followed, so whether it is an installed package is unknown (${why})` });
  let why = "";
  return Presence.decide(at, "dir", (_, w) => (why = w)).on<Resolution>({
    absent: () =>
      why === ""
        ? { kind: "unmeasured", why: `names no builtin, and '${rel}' is not there`, notThere: true }
        : { kind: "unmeasured", why: `names '${rel}', which is not a package directory (${why})` },
    unread: () => unfollowed(why),
    present: () => {
      let real: string;
      try {
        real = realpathSync(at);
      } catch (e) {
        return unfollowed(codeOf(e));
      }
      const inside = relative(rootReal, real);
      if (inside === ".." || inside.startsWith(`..${sep}`) || inside.startsWith(sep)) return { kind: "outside-tree" };
      if (inside.split(sep).includes("node_modules")) return { kind: "outside-tree" };
      return { kind: "unmeasured", why: `names a package linked into node_modules from '${inside.split(sep).join("/")}' inside the repository, which this reader does not follow` };
    },
  });
}

/** A `#` subpath import, through the root package.json's `imports`. */
function resolveImport(specifier: string, r: Resolver): Resolution {
  if (r.imports.kind === "unread") return { kind: "unmeasured", why: `package.json could not be read, so this subpath import is unresolved (${r.imports.why})` };
  const match = matchPaths(specifier, Object.entries(r.imports.map).map(([pattern, target]) => ({ pattern, targets: [target as never] })));
  if (!match) return { kind: "unmeasured", why: "matches no entry in package.json's imports" };
  const target: unknown = match.targets[0];
  if (typeof target !== "string") return { kind: "unmeasured", why: `matches package.json's imports '${match.pattern}', whose conditions this reader does not resolve` };
  const mapped = target.replaceAll("*", () => match.star);
  // #2981: a target that is not a path is a bare specifier, held to the
  // builtins and node_modules like one written in the file.
  if (!target.startsWith("./")) {
    const p = resolvePackage(mapped, r);
    return p.kind === "unmeasured" ? { kind: "unmeasured", why: `matches package.json's imports '${match.pattern}', whose target '${mapped}' ${p.why}` } : p;
  }
  const base = posix.normalize(mapped);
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
  // #2981: one that is there and cannot be followed is named too.
  if (base === ".." || base.startsWith("../")) {
    for (const c of candidates) {
      let why = "";
      const found = Presence.decide(join(r.root, c), "either", (_, w) => (why = w)).on<Resolution | null>({
        present: kind => (kind === "file" ? { kind: "unmeasured", why: `resolves to '${c}', outside the repository` } : null),
        absent: () => null,
        unread: () => ({ kind: "unmeasured", why: `resolves to '${c}', outside the repository, which could not be read (${why})` }),
      });
      if (found !== null) return found;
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

/** The root package.json's `imports` map, for `#` specifiers. No file or no map is an empty map; a file that is there and cannot be read is `unread`. */
type PackageImports = { kind: "read"; map: Record<string, unknown> } | { kind: "unread"; why: string };

/** A file at the root: its text, nothing there, or why what is there could not be read (#2981). */
type RootFile = { kind: "text"; text: string } | { kind: "absent" } | { kind: "unread"; why: string };

/**
 * A file at the root, its presence decided by the one presence decider, so a
 * dangling link or an unreadable directory is never read as no file (#2981).
 */
function readRootFile(root: string, name: string): RootFile {
  const at = join(root, name);
  let why = "";
  return Presence.decide(at, "file", (_, w) => (why = w)).on<RootFile>({
    present: () => {
      try {
        return { kind: "text", text: readFileSync(at, "utf8") };
      } catch (e) {
        return { kind: "unread", why: codeOf(e) };
      }
    },
    // The decider names something of another kind (a directory) and calls it
    // absent; it cannot be read as the file, so it is unread here.
    absent: () => (why === "" ? { kind: "absent" } : { kind: "unread", why }),
    unread: () => ({ kind: "unread", why }),
  });
}

function readPackageImports(root: string): PackageImports {
  const file = readRootFile(root, "package.json");
  if (file.kind === "absent") return { kind: "read", map: {} };
  if (file.kind === "unread") return file;
  const text = file.text;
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
 * tsconfig means no aliases; one that is there and cannot be read (a dangling
 * link included, #2981) is `unread`, because a bare specifier could then be
 * an alias nobody can resolve.
 */
function readAliases(root: string): Aliases {
  const file = readRootFile(root, "tsconfig.json");
  if (file.kind === "absent") return { kind: "read", paths: [], pathsFrom: ".", baseUrl: null };
  if (file.kind === "unread") return file;
  const text = file.text;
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
      // Review round 1 of #3011: only a candidate with nothing there is passed
      // over. One that is there and cannot be read stops the search, so a
      // later candidate's aliases are never taken for the parent's.
      let parentRel = "";
      let parentText: string | null = null;
      for (const candidate of tried) {
        const file = readRootFile(root, candidate);
        if (file.kind === "absent") continue;
        if (file.kind === "unread") return `${rel} extends '${parent}', which could not be read at ${candidate} (${file.why})`;
        parentText = file.text;
        parentRel = candidate;
        break;
      }
      if (parentText === null) return `${rel} extends '${parent}', which is not at ${tried.join(" or ")}`;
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
