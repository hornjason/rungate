/**
 * Assemble a split-out package from the boundary table (#3477, SC-2835,
 * ADR-039 decisions 1 and 2).
 *
 * `config/package-boundaries.json` names the commands a package owns; this
 * copies each owned script and every file it reaches (`assembledFiles`, the
 * same closure SC-2833 holds the package to) into an output directory, and
 * writes the two files that are not copies: a `package.json` and a `bin` that
 * runs `<command> <args>` from the package's own `scripts/`. Source files do
 * not move and no per-package `files` list is kept by hand.
 *
 * ## The package is `private` until a name is given
 *
 * The npm scope and names are Jason's to give (ADR-039 decision 7), and
 * publishing is irreversible. So without `npmName` the manifest is named
 * `rungate-<package>` and carries `"private": true`, which `npm publish`
 * refuses. Passing `npmName` is the act of naming it.
 *
 * ## Third-party imports
 *
 * Every bare specifier in the assembled files must be a Node or Bun built-in
 * or a `dependencies` entry of the root `package.json`; the manifest copies
 * exactly those, at the root's range. A bare specifier that is neither is a
 * refusal, not a package that installs and then fails to import.
 */
import { builtinModules } from "module";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from "fs";
import { homedir } from "os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { stripJsComments } from "./strip-js-comments";
import {
  assembledFiles,
  CORE_PACKAGE,
  packageShipViolations,
  publishedCommandScripts,
  readBoundaryTable,
  type BoundaryTable,
} from "./package-boundaries";

export interface BuildOptions {
  /** The name to publish under. Absent: `rungate-<package>`, and the manifest is private. */
  npmName?: string;
}

export interface BuiltPackage {
  outDir: string;
  name: string;
  version: string;
  commands: string[];
  /** Repository-relative paths copied in, sorted. */
  files: string[];
}

const SOURCE = /\.(ts|tsx|mts|js|mjs)$/;
const BUILTINS = new Set(builtinModules);

/** The package a bare specifier belongs to: `@scope/name` or `name`, subpath dropped. */
const packageOfSpecifier = (spec: string): string => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);

const TRANSPILER = new Bun.Transpiler({ loader: "ts" });

/**
 * What a source file imports, read by Bun's parser rather than a list of
 * spellings. `unread` counts import( and require( calls the parser did not
 * report: a specifier that is not a plain literal, which the build cannot
 * declare a dependency for and so refuses.
 */
export function readImports(source: string): { specifiers: string[]; unread: number } {
  const stripped = source.replace(/^#!.*/, "");
  const reported = TRANSPILER.scanImports(stripped);
  // Both counts are taken on the type-erased output, so a call the transpiler drops (a type query, a dead branch, an unused
  // import-equals) leaves neither count and cannot cancel a live call; `typeof import("x")` in value position survives it and is counted.
  const erased = TRANSPILER.transformSync(stripped);
  // Locate calls in the literal-blanked text (positions are preserved), then judge each one's argument in the unblanked text:
  // no subtraction between two counts, so a reported literal call cannot cancel a live non-literal one.
  const located = stripJsComments(erased, { blankLiterals: true });
  const literalArg = /^\s*(["'`])[^"'`${}\\]*\1\s*\)/;
  let unread = 0;
  for (const m of located.matchAll(/\b(?:import|require)\s*(?:\?\.\s*)?\(/g)) {
    if (!literalArg.test(erased.slice(m.index + m[0].length))) unread++;
  }
  return { specifiers: reported.map(i => i.path), unread };
}

/** Every non-relative module specifier a source file imports. */
export function bareSpecifiers(source: string): string[] {
  const out = new Set<string>();
  for (const spec of readImports(source).specifiers) {
    if (spec.startsWith(".") || spec.startsWith("/")) continue;
    if (spec.startsWith("node:") || spec.startsWith("bun:") || BUILTINS.has(spec.split("/")[0]) || spec === "bun") continue;
    out.add(packageOfSpecifier(spec));
  }
  return [...out].sort();
}

/** The `dependencies` the assembled files need, at the root's ranges; throws on an import no root dependency covers. */
export function neededDependencies(root: string, files: Iterable<string>): Record<string, string> {
  const rootDeps: Record<string, string> = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")).dependencies ?? {};
  const needed: Record<string, string> = {};
  const unknown: string[] = [];
  for (const file of files) {
    if (!SOURCE.test(file) || !existsSync(join(root, file))) continue;
    const text = readFileSync(join(root, file), "utf-8");
    // A specifier the build cannot read is a dependency it cannot declare: refuse, never ship a package that fails at run time.
    if (readImports(text).unread > 0) {
      unknown.push(`${file} has an import() or require() with a non-literal specifier, which the build cannot read`);
    }
    for (const abs of readImports(text).specifiers.filter(i => i.startsWith("/"))) {
      unknown.push(`${file} imports the absolute path "${abs}", which the published package cannot carry`);
    }
    for (const spec of bareSpecifiers(text)) {
      if (Object.hasOwn(rootDeps, spec)) needed[spec] = rootDeps[spec];
      else unknown.push(`${file} imports "${spec}", which is not in the root package.json dependencies`);
    }
  }
  if (unknown.length > 0) throw new Error(`package-build: ${unknown.sort().join("; ")}`);
  return Object.fromEntries(Object.entries(needed).sort(([a], [b]) => a.localeCompare(b)));
}

/** The bin: runs an owned command's script from this package, in the caller's directory. */
export function dispatcherSource(pkg: string, commands: string[], scriptOf: Map<string, string> = new Map()): string {
  const paths = Object.fromEntries([...commands].sort().map(c => [c, scriptOf.get(c) ?? `scripts/${c}.ts`]));
  return `#!/usr/bin/env bun
// GENERATED by scripts/build-packages.ts from config/package-boundaries.json (ADR-039). Do not edit.
import { spawnSync } from "child_process";
import { join } from "path";

const COMMANDS = ${JSON.stringify([...commands].sort())};
const SCRIPTS = ${JSON.stringify(paths)};
const [command, ...args] = process.argv.slice(2);
if (command === undefined || !COMMANDS.includes(command)) {
  console.error(\`${pkg}: \${command === undefined ? "no command given" : \`"\${command}" is not a command of this package\`}. Commands: \${COMMANDS.join(", ")}\`);
  process.exit(2);
}
const script = join(import.meta.dir, "..", SCRIPTS[command]);
const r = spawnSync(process.execPath, [script, ...args], { stdio: "inherit" });
if (r.error) {
  console.error(\`${pkg}: could not run \${command}: \${r.error.message}\`);
  process.exit(1);
}
process.exit(r.status ?? 1);
`;
}

/** The manifest: same version as the root, the bin, and exactly the dependencies the files need. */
export function manifestFor(
  root: string,
  pkg: string,
  files: Iterable<string>,
  opts: BuildOptions = {},
): Record<string, unknown> {
  const rootManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
  const name = opts.npmName ?? `rungate-${pkg}`;
  const dependencies = neededDependencies(root, files);
  return {
    name,
    version: rootManifest.version,
    type: "module",
    description: `${pkg} commands of rungate, built from config/package-boundaries.json (ADR-039)`,
    repository: rootManifest.repository,
    ...(opts.npmName === undefined ? { private: true } : {}),
    bin: { [name.replace(/^@[^/]+\//, "")]: `bin/${pkg}.ts` },
    ...(Object.keys(dependencies).length > 0 ? { dependencies } : {}),
  };
}

function listFiles(dir: string, base = dir): string[] {
  // join() normalises `./x`, so the slice below needs the same normalised base.
  base = join(base);
  return readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? listFiles(join(dir, e.name), base) : [join(dir, e.name).slice(base.length + 1)],
  );
}

/** The output directory is emptied, so it must not be the checkout, one of its ancestors, or a home or root directory. */
export function refuseUnsafeOutDir(root: string, outDir: string): void {
  const out = resolve(outDir);
  const here = resolve(root);
  const rel = relative(out, here);
  const containsRoot = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  if (containsRoot || out === resolve(homedir()) || out === resolve("/")) {
    throw new Error(`package-build: refusing to empty ${out}: it is, or contains, the checkout or a home or root directory`);
  }
  // A directory that already holds something is emptied only if an earlier build made it: anything else may be tracked source.
  if (existsSync(out) && readdirSync(out).length > 0) {
    let built = false;
    try {
      built = String(JSON.parse(readFileSync(join(out, "package.json"), "utf-8")).description ?? "").includes("built from config/package-boundaries.json");
    } catch {
      built = false;
    }
    if (!built) throw new Error(`package-build: refusing to empty ${out}: it is not empty and no earlier build made it`);
  }
}

/** An npm package name, scoped or not. */
export const NPM_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/**
 * Build `pkg` into `outDir`, which is emptied first. Refuses core (it is
 * published by `files[]`), an unknown package, a table that does not hold, and
 * an output set that fails the same ship check the table test applies.
 */
export function buildPackage(
  root: string,
  table: BoundaryTable,
  pkg: string,
  outDir: string,
  opts: BuildOptions = {},
): BuiltPackage {
  if (pkg === CORE_PACKAGE) throw new Error(`package-build: "${CORE_PACKAGE}" is published from package.json files[], not assembled`);
  const commands = Object.hasOwn(table.packages, pkg) ? table.packages[pkg] : undefined;
  if (!commands) throw new Error(`package-build: no package "${pkg}" in the boundary table`);
  if (opts.npmName !== undefined && !NPM_NAME.test(opts.npmName)) {
    throw new Error(`package-build: "${opts.npmName}" is not an npm package name`);
  }
  const scripts = publishedCommandScripts(root);
  const missing = commands.filter(c => !scripts.has(c) || !existsSync(join(root, scripts.get(c) as string)));
  if (missing.length > 0) throw new Error(`package-build: ${pkg} names ${missing.join(", ")}, which is not a script on disk`);

  const files = [...assembledFiles(root, table, pkg)].sort();
  const escaping = files.filter(f => isAbsolute(f) || f === ".." || f.startsWith(`..${sep}`));
  if (escaping.length > 0) throw new Error(`package-build: ${pkg} reaches ${escaping.join(", ")}, which is outside the checkout`);
  const manifest = manifestFor(root, pkg, files, opts);

  refuseUnsafeOutDir(root, outDir);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const file of files) {
    mkdirSync(dirname(join(outDir, file)), { recursive: true });
    copyFileSync(join(root, file), join(outDir, file));
  }
  mkdirSync(join(outDir, "bin"), { recursive: true });
  writeFileSync(join(outDir, `bin/${pkg}.ts`), dispatcherSource(pkg, commands, scripts), { mode: 0o755 });
  writeFileSync(join(outDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  // Read the output back: what is on disk is what ships, not what was meant to be copied.
  const onDisk = new Set(listFiles(outDir).filter(f => f !== "package.json" && f !== `bin/${pkg}.ts`));
  const violations = packageShipViolations(root, table, pkg, new Set([...onDisk, "package.json"]));
  if (violations.length > 0) throw new Error(`package-build: ${pkg} does not hold:\n${violations.join("\n")}`);

  return { outDir, name: manifest.name as string, version: manifest.version as string, commands, files: [...onDisk].sort() };
}

/** Build from the table on disk. */
export function buildPackageFromTable(root: string, pkg: string, outDir: string, opts: BuildOptions = {}): BuiltPackage {
  return buildPackage(root, readBoundaryTable(root), pkg, outDir, opts);
}
