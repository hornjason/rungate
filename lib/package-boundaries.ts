/**
 * Package boundaries (ADR-039, SC-2833) — which package owns each published
 * command, and whether each package carries everything its commands reach.
 *
 * `config/package-boundaries.json` names the commands each package owns. A
 * command is named by its script's basename (`scripts/status-view.ts` is
 * `status-view`, whichever `rungate <name>` spellings dispatch to it), so the
 * table and `package.json`'s `files[]` talk about the same thing.
 *
 * Two questions, answered by two exports:
 *
 * - `boundaryViolations` — is every published command in exactly one package,
 *   and does every row name a command that is published?
 * - `packageShipViolations` — does a package's shipped file set contain every
 *   file its scripts reach? "Reach" is read the way `lib/package-closure.ts`
 *   reads it: the same readers (`relativeImports`, `runtimeReads`,
 *   `instructionPaths`, `candidatePaths`) feed the walk below. The walk
 *   itself (`closureOf`) is this module's, and `packageClosureViolations` is
 *   run over every shipped set. The IMPORT graph is read twice by readers
 *   that share no parser: `closureOf` and Bun's own scanner
 *   (`bunImportClosure`); a file only Bun reaches is reported UNMEASURED
 *   (`secondWalkViolations`). Runtime reads are NOT read twice: both walks
 *   take them from the same readers, so a spelling those readers miss (a
 *   join through `path.join` or a named constant, an interpolated segment)
 *   is missed by both. #3539 replaces those readers with one that fails
 *   closed.
 *
 * `assembledFiles` is what the build step (SC-2835) will copy into a split-out
 * package's tarball. It is the closure itself, so on its own it can only be
 * short through a file the readers cannot see; `packageShipViolations` takes
 * the shipped set as an argument for exactly that reason, so a test can hand
 * it a set with a file missing and watch it refuse.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { dirname, join, relative, resolve } from "path";
import { CLI_COMMANDS } from "./cli-commands";
import {
  candidatePaths,
  instructionPaths,
  packageClosureViolations,
  publishedFiles,
  readPackageFiles,
  relativeImports,
  runtimeReads,
  unresolvedModuleRelativeJoins,
} from "./package-closure";

export const BOUNDARY_TABLE_PATH = "config/package-boundaries.json";

/** The package that keeps the name `rungate` and everything not given away. */
export const CORE_PACKAGE = "rungate";

export interface BoundaryTable {
  packages: Record<string, string[]>;
}

const commandOfScript = (script: string): string => script.replace(/^.*\//, "").replace(/\.ts$/, "");

/**
 * Parse the table. Throws on a missing file, bad JSON or a wrong shape: a
 * table that cannot be read is not an empty table, and an empty one would
 * report every command as unowned only by accident of the other check.
 */
export function readBoundaryTable(root: string): BoundaryTable {
  const raw = JSON.parse(readFileSync(join(root, BOUNDARY_TABLE_PATH), "utf-8"));
  const packages = raw?.packages;
  if (!packages || typeof packages !== "object" || Array.isArray(packages)) {
    throw new Error(`${BOUNDARY_TABLE_PATH} has no "packages" object`);
  }
  for (const [name, commands] of Object.entries(packages)) {
    if (!Array.isArray(commands) || commands.some(c => typeof c !== "string")) {
      throw new Error(`${BOUNDARY_TABLE_PATH}: package "${name}" must be an array of command names`);
    }
  }
  return { packages: packages as Record<string, string[]> };
}

/** Every command a consumer can run: each published script, and each `rungate <name>` target. */
export function publishedCommandScripts(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of readPackageFiles(root)) {
    if (/^scripts\/[^/]+\.ts$/.test(file)) out.set(commandOfScript(file), file);
  }
  for (const cmd of Object.values(CLI_COMMANDS)) {
    const name = commandOfScript(cmd.script);
    const prior = out.get(name);
    // Two scripts sharing a basename would overwrite each other here and one
    // would drop out of the table check unseen.
    if (prior !== undefined && prior !== cmd.script) {
      throw new Error(`commands are named by script basename, and ${prior} and ${cmd.script} share "${name}"`);
    }
    out.set(name, cmd.script);
  }
  return out;
}

/** Commands in no package, in two, or named by a row but published nowhere. */
export function boundaryViolations(published: Iterable<string>, table: BoundaryTable): string[] {
  const owners = new Map<string, string[]>();
  for (const [pkg, commands] of Object.entries(table.packages)) {
    for (const command of commands) owners.set(command, [...(owners.get(command) ?? []), pkg]);
  }
  const known = new Set(published);
  const out: string[] = [];
  for (const command of known) {
    const own = owners.get(command) ?? [];
    if (own.length === 0) out.push(`${command} is published and in no package`);
  }
  for (const [command, own] of owners) {
    // A name repeated inside one package is two rows for one owner, which is
    // as wrong as two owners: the table is meant to be one line per command.
    if (own.length > 1) out.push(`${command} is in ${own.length} packages: ${own.join(", ")}`);
    if (!known.has(command)) out.push(`${command} is in the table (${own.join(", ")}) but is not a published command`);
  }
  return out.sort();
}

function addTree(root: string, rel: string, into: Set<string>): void {
  for (const entry of readdirSync(join(root, rel))) {
    const child = `${rel}/${entry}`;
    if (statSync(join(root, child)).isDirectory()) addTree(root, child, into);
    else into.add(child);
  }
}

/**
 * The files the given scripts reach: themselves, every relative import that
 * resolves in the tree, every module-relative runtime read, every instruction
 * path. A directory read brings in the whole directory.
 */
export function closureOf(root: string, scripts: string[]): Set<string> {
  const seen = new Set<string>();
  const missing = new Set<string>();
  const queue = [...scripts];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file) || missing.has(file)) continue;
    seen.add(file);
    if (!/\.(ts|tsx|mts|js|mjs)$/.test(file)) continue;
    // A file that is not on disk has no imports to follow; `tableViolations`
    // names a published command whose script is missing (#3475).
    // It is left out of the result, so no caller reads a path that is not there.
    if (!existsSync(join(root, file))) {
      seen.delete(file);
      missing.add(file);
      continue;
    }
    const source = readFileSync(join(root, file), "utf-8");
    const enqueue = (rel: string) => {
      if (!seen.has(rel)) queue.push(rel);
    };

    for (const specifier of relativeImports(source)) {
      const target = resolve(dirname(join(root, file)), specifier);
      const hit = candidatePaths(target).find(p => existsSync(p) && statSync(p).isFile());
      if (hit) enqueue(relative(root, hit));
    }
    for (const read of runtimeReads(source)) {
      let dir = dirname(join(root, file));
      for (let n = 0; n < read.up; n++) dir = dirname(dir);
      const target = join(dir, ...read.segments);
      const rel = relative(root, target);
      if (rel.startsWith("..") || !existsSync(target)) continue;
      if (statSync(target).isDirectory()) {
        const files = new Set<string>();
        addTree(root, rel, files);
        for (const f of files) enqueue(f);
      } else enqueue(rel);
    }
    for (const { path } of instructionPaths(source)) {
      if (!existsSync(join(root, path))) continue;
      if (statSync(join(root, path)).isDirectory()) {
        const files = new Set<string>();
        addTree(root, path, files);
        for (const f of files) enqueue(f);
      } else enqueue(path);
    }
  }
  return seen;
}

/**
 * The import graph again, read by a different instrument.
 *
 * `closureOf` reads imports with this repository's own readers. This reads
 * them from Bun's scanner (`Transpiler.scanImports`), which is the parser that
 * decides what the code actually loads. The two share no parsing code, so an
 * import spelling one misses is a disagreement here rather than a shared blind
 * spot. Imports only: a runtime file read has no second reader to ask.
 */
export function bunImportClosure(root: string, scripts: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...scripts];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file) || !existsSync(join(root, file))) continue;
    seen.add(file);
    if (!/\.(ts|tsx|mts|js|mjs)$/.test(file)) continue;
    const loader = file.endsWith(".tsx") ? "tsx" : /\.(ts|mts)$/.test(file) ? "ts" : "js";
    const scanned = new Bun.Transpiler({ loader }).scanImports(readFileSync(join(root, file), "utf-8").replace(/^#!.*/, ""));
    for (const imp of scanned) {
      if (!imp.path.startsWith(".")) continue;
      const found = candidatePaths(resolve(dirname(join(root, file)), imp.path)).find(c => existsSync(c) && statSync(c).isFile());
      const hit = found ? relative(root, found) : null;
      if (hit !== null && !hit.startsWith("..") && !seen.has(hit)) queue.push(hit);
    }
  }
  return seen;
}

/** What the build step copies into a split-out package: its scripts and everything they reach. */
export function assembledFiles(root: string, table: BoundaryTable, pkg: string): Set<string> {
  const commands = table.packages[pkg];
  if (!commands) throw new Error(`no package "${pkg}" in ${BOUNDARY_TABLE_PATH}`);
  const scripts = publishedCommandScripts(root);
  const owned = commands.map(c => scripts.get(c)).filter((s): s is string => typeof s === "string");
  return closureOf(root, owned);
}

/**
 * A file Bun loads that the first reader did not see is a reader defect,
 * reported as one rather than as a clean package; one the package does not
 * ship is a missing file. A script that is not on disk reads as nothing here:
 * `tableViolations` names it.
 */
export function secondWalkViolations(
  root: string,
  pkg: string,
  command: string,
  script: string,
  first: Set<string>,
  shipped: Set<string>,
): string[] {
  const out: string[] = [];
  for (const file of bunImportClosure(root, [script])) {
    if (!first.has(file)) out.push(`${pkg}: ${command} reaches ${file} by an import the first reader did not see — UNMEASURED`);
    if (!shipped.has(file)) out.push(`${pkg}: ${command} reaches ${file}, which the package does not ship`);
  }
  return out;
}

/**
 * Files a package's commands reach that its shipped set lacks, as
 * `lib/package-closure.ts` reads reach. Unresolvable module-relative paths
 * are reported too: whether they ship is UNMEASURED, and unmeasured is not
 * clean.
 */
export function packageShipViolations(
  root: string,
  table: BoundaryTable,
  pkg: string,
  shipped: Set<string>,
  scripts: Map<string, string> = publishedCommandScripts(root),
): string[] {
  const commands = table.packages[pkg] ?? [];
  const out: string[] = [];
  for (const command of commands) {
    const script = scripts.get(command);
    if (!script) continue; // `boundaryViolations` names a row with no command
    const first = closureOf(root, [script]);
    out.push(...secondWalkViolations(root, pkg, command, script, first, shipped));
    for (const file of first) {
      if (!shipped.has(file)) out.push(`${pkg}: ${command} reaches ${file}, which the package does not ship`);
      if (/\.(ts|tsx|mts|js|mjs)$/.test(file) && existsSync(join(root, file))) {
        for (const expr of unresolvedModuleRelativeJoins(readFileSync(join(root, file), "utf-8"))) {
          out.push(`${pkg}: ${file} builds ${expr} from its own directory with a non-literal segment — UNMEASURED`);
        }
      }
    }
  }
  // The same rule `package.json` is held to, applied to this package's set.
  if (shipped.size > 0) out.push(...packageClosureViolations(root, shipped).map(v => `${pkg}: ${v}`));
  return [...new Set(out)].sort();
}

/** The set each package ships today: core by `files[]`, the others as assembled from the table. */
export function shippedSet(root: string, table: BoundaryTable, pkg: string): Set<string> {
  if (pkg === CORE_PACKAGE) return publishedFiles(root, readPackageFiles(root));
  return assembledFiles(root, table, pkg);
}

/** Every violation in the table as it stands, for the one test that binds the SC. */
export function tableViolations(root: string): string[] {
  const table = readBoundaryTable(root);
  const scripts = publishedCommandScripts(root);
  const out = boundaryViolations(scripts.keys(), table);
  for (const [command, script] of scripts) {
    if (!existsSync(join(root, script))) out.push(`${command} names ${script}, which is not on disk`);
  }
  for (const pkg of Object.keys(table.packages)) {
    out.push(...packageShipViolations(root, table, pkg, shippedSet(root, table, pkg)));
  }
  return out;
}

/** Every hook the `rungate` package ships: `hooks/` is published whole, so every `.ts` file under it, `hooks/lib/` included, is read as an entry. */
export function coreHooks(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(child);
      else if (e.name.endsWith(".ts")) out.push(child);
    }
  };
  walk("hooks");
  return out.sort();
}

/**
 * Files the table gives to a package other than `rungate` (SC-2837): the
 * scripts of its commands. A library file is not given away: a split-out
 * package vendors the lib files its scripts reach, and `rungate` publishes
 * `lib/` whole, so a hook reaching one needs nothing the table removed
 * (measured at #3475: 16 hook-to-lib reaches of files only review commands
 * also reach, all shipped by core). That holds while `package.json` `files[]`
 * lists `lib/` and `hooks/` whole; `test/package-core-closure.test.ts` asserts it.
 */
export function givenAwayFiles(root: string, table: BoundaryTable, scripts: Map<string, string>): Map<string, string> {
  const given = new Map<string, string>();
  for (const [pkg, commands] of Object.entries(table.packages)) {
    if (pkg === CORE_PACKAGE) continue;
    for (const c of commands) {
      const script = scripts.get(c);
      if (script && existsSync(join(root, script))) given.set(script, pkg);
    }
  }
  return given;
}

/**
 * The closure rule `rungate` is held to like the others (SC-2837): no command
 * it keeps, and no hook it ships, reaches a file the table gave to another
 * package. A script that is in no row is not read here;
 * `boundaryViolations` names it. A core command whose script file is missing is
 * named here as a violation, since no other check names it. It reads imports the way
 * `closureOf` does, so a spelling those readers miss is missed here too (#3517).
 */
export function coreClosureViolations(
  root: string,
  table: BoundaryTable,
  scripts: Map<string, string> = publishedCommandScripts(root),
  hooks: string[] = coreHooks(root),
): string[] {
  const given = givenAwayFiles(root, table, scripts);
  const coreRow = table.packages[CORE_PACKAGE];
  if (!coreRow) return [`${CORE_PACKAGE}: the boundary table has no row for the core package, so no command was walked`];
  const missing: string[] = [];
  const entries: Array<[string, string]> = [
    ...coreRow.flatMap((c): Array<[string, string]> => {
      const script = scripts.get(c);
      if (!script) return [];
      if (!existsSync(join(root, script))) {
        missing.push(`${CORE_PACKAGE}: command ${c} names ${script}, which is not on disk, so its closure was not walked`);
        return [];
      }
      return [[`command ${c}`, script]];
    }),
    ...hooks.map((h): [string, string] => [`hook ${h}`, h]),
  ];
  const out: string[] = [...missing];
  for (const [label, entry] of entries) {
    for (const file of closureOf(root, [entry])) {
      const pkg = given.get(file);
      if (pkg) out.push(`${CORE_PACKAGE}: ${label} reaches ${file}, which the table gives to ${pkg}`);
      if (/\.(ts|tsx|mts|js|mjs)$/.test(file)) {
        for (const expr of unresolvedModuleRelativeJoins(readFileSync(join(root, file), "utf-8"))) {
          out.push(`${CORE_PACKAGE}: ${file} builds ${expr} from its own directory with a non-literal segment — UNMEASURED`);
        }
      }
    }
  }
  return [...new Set(out)].sort();
}
