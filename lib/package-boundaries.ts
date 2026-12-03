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
 *   file its scripts reach? "Reach" is read from syntax trees by
 *   `reachOf` in `lib/package-closure.ts`, and a path argument it cannot prove
 *   literal is reported UNMEASURED, never dropped (#3517). The import graph
 *   is then walked a second time by `bunImportClosure`, which reads imports
 *   with Bun's own scanner (a different parser; the resolver, `Bun.resolveSync`,
 *   is shared), and a file only the second walk finds is a reader disagreement
 *   and a violation. The test hands the first walk a reader that sees nothing
 *   to prove the second one is what catches it.
 *   `packageClosureViolations` is run over every shipped set as well. Runtime
 *   file reads have no second reader; they have the fail-closed rule instead.
 *
 * `assembledFiles` is what the build step (SC-2835) will copy into a split-out
 * package's tarball. It is the closure itself, so on its own it can only be
 * short through a file the readers cannot see; `packageShipViolations` takes
 * the shipped set as an argument for exactly that reason, so a test can hand
 * it a set with a file missing and watch it refuse.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "fs";
import { dirname, join, relative } from "path";
import { CLI_COMMANDS } from "./cli-commands";
import {
  instructionPaths,
  packageClosureViolations,
  publishedFiles,
  acknowledgements,
  reachOf,
  readPackageFiles,
  resolveRelative,
  unprovenViolation,
  withoutAcknowledged,
  type Reach,
  unpublishedReadViolation,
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
  // `publishedFiles` expands a directory entry (`scripts/`) into the files
  // npm would carry. Matching the raw `files[]` strings named a script only
  // when it was listed one by one, so a directory entry published every
  // script and registered none of them as a command (#3517).
  for (const file of publishedFiles(root, readPackageFiles(root))) {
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

/**
 * Every file under a directory. A symlink is refused, never followed: `stat`
 * follows a link, so one pointing back up the tree recursed until the stack
 * gave out, and one pointing outside enumerated files the package does not
 * hold. `publishedFiles` refuses the same way, for the same reason.
 */
function addTree(root: string, rel: string, into: Set<string>): void {
  for (const entry of readdirSync(join(root, rel))) {
    const child = `${rel}/${entry}`;
    const st = lstatSync(join(root, child));
    if (st.isSymbolicLink()) throw new Error(`${child} is a symlink under a directory a script reads — refusing to follow it`);
    if (st.isDirectory()) addTree(root, child, into);
    else into.add(child);
  }
}

/** The files a set of scripts reach, and what the reader could not prove about them. */
export interface Closure {
  files: Set<string>;
  /** Files reached ONLY by expanding a directory read, keyed to that directory. */
  viaDirectory: Map<string, string>;
  /** Every path argument that was not a proven literal — UNMEASURED, never clean. */
  unproven: { file: string; what: string }[];
}

const SOURCE = /\.(ts|tsx|mts|js|mjs)$/;

/**
 * The files the given scripts reach: themselves, every relative import Bun
 * resolves in the tree, every module-relative runtime read, every instruction
 * path. A directory read brings in the whole directory. `Closure.unproven`
 * carries what `reachOf` could not read, per file.
 */
export function closureReport(root: string, scripts: string[], read: (source: string) => Reach = reachOf): Closure {
  const seen = new Set<string>();
  const missing = new Set<string>();
  const viaDirectory = new Map<string, string>();
  const unproven: { file: string; what: string }[] = [];
  const accepted = new Set(acknowledgements(root).map(a => a.violation));
  const queue = [...scripts];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file) || missing.has(file)) continue;
    seen.add(file);
    if (!SOURCE.test(file)) continue;
    // A file that is not on disk has no imports to follow; `tableViolations`
    // names a published command whose script is missing (#3475).
    // It is left out of the result, so no caller reads a path that is not there.
    if (!existsSync(join(root, file))) {
      seen.delete(file);
      missing.add(file);
      continue;
    }
    const source = readFileSync(join(root, file), "utf-8");
    const enqueue = (rel: string, dir?: string) => {
      if (dir === undefined) viaDirectory.delete(rel);
      else if (!seen.has(rel) && !queue.includes(rel)) viaDirectory.set(rel, dir);
      if (!seen.has(rel)) queue.push(rel);
    };
    const enqueueDirOrFile = (rel: string) => {
      if (statSync(join(root, rel)).isDirectory()) {
        const files = new Set<string>();
        addTree(root, rel, files);
        for (const f of files) enqueue(f, rel);
      } else enqueue(rel);
    };

    const reach = read(source);
    for (const what of reach.unproven) unproven.push({ file, what });
    for (const specifier of reach.imports) {
      const hit = resolveRelative(root, file, specifier);
      if (hit !== null) enqueue(hit); // an escape is kept so buildPackage names it, as main did
    }
    for (const r of reach.reads) {
      let dir = dirname(join(root, file));
      for (let n = 0; n < r.up; n++) dir = dirname(dir);
      const rel = relative(root, join(dir, ...r.segments));
      if (rel.startsWith("..") || !existsSync(join(root, rel))) continue;
      // A read a person has read and accepted as absent from the tarball (the
      // acknowledgement file) is not a file the package must ship.
      if (accepted.has(unpublishedReadViolation(file, r.expression, rel))) continue;
      enqueueDirOrFile(rel);
    }
    for (const { path } of instructionPaths(source)) {
      if (existsSync(join(root, path))) enqueueDirOrFile(path);
    }
  }
  return { files: seen, viaDirectory, unproven };
}

export function closureOf(root: string, scripts: string[]): Set<string> {
  return closureReport(root, scripts).files;
}

/**
 * The import graph again, read by a different instrument.
 *
 * `closureOf` reads imports from an acorn tree. This reads them from Bun's own
 * scanner (`Transpiler.scanImports`), which is the parser that decides what
 * the code actually loads. The two share no parsing code, so a spelling one
 * misses is a disagreement here rather than a second shared blind spot.
 * Imports only: a runtime file read has no second reader to ask, and
 * `closureOf` says so by reporting what it could not prove.
 */
export function bunImportClosure(root: string, scripts: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...scripts];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!SOURCE.test(file)) continue;
    // A file that is not on disk has no imports to follow (#3475); it is left
    // out of the result, so no caller reads a path that is not there.
    if (!existsSync(join(root, file))) {
      seen.delete(file);
      continue;
    }
    const loader = /\.(tsx)$/.test(file) ? "tsx" : /\.(ts|mts)$/.test(file) ? "ts" : "js";
    const found = new Bun.Transpiler({ loader }).scanImports(readFileSync(join(root, file), "utf-8").replace(/^#!.*/, ""));
    for (const imp of found) {
      if (!imp.path.startsWith(".")) continue;
      const hit = resolveRelative(root, file, imp.path);
      if (hit !== null && !hit.startsWith("..") && !seen.has(hit)) queue.push(hit);
    }
  }
  return seen;
}

/**
 * The unproven readings the acknowledgement file does not excuse. A multiset,
 * not a set: an acknowledgement for fewer occurrences than appear excuses
 * exactly that many, and the rest are still reported.
 */
function unacknowledged(root: string, unproven: { file: string; what: string }[]): { file: string; what: string }[] {
  const lines = unproven.map(u => ({ u, v: unprovenViolation(u.file, u.what) }));
  const remaining = new Map<string, number>();
  for (const v of withoutAcknowledged(acknowledgements(root), lines.map(l => l.v))) remaining.set(v, (remaining.get(v) ?? 0) + 1);
  const total = new Map<string, number>();
  for (const l of lines) total.set(l.v, (total.get(l.v) ?? 0) + 1);
  const seen = new Map<string, number>();
  const out: { file: string; what: string }[] = [];
  for (const { u, v } of lines) {
    // `withoutAcknowledged` consumes the first occurrences of each text in `lines` order, so the unacknowledged ones are the last `remaining` of that text.
    const nth = (seen.get(v) ?? 0) + 1;
    seen.set(v, nth);
    if (nth > (total.get(v) ?? 0) - (remaining.get(v) ?? 0)) out.push(u);
  }
  return out;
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
  read: (source: string) => Reach = reachOf,
): string[] {
  const commands = table.packages[pkg] ?? [];
  const out: string[] = [];
  for (const command of commands) {
    const script = scripts.get(command);
    if (!script) continue; // `boundaryViolations` names a row with no command
    const { files, viaDirectory, unproven } = closureReport(root, [script], read);
    for (const file of files) {
      if (shipped.has(file)) continue;
      // `packageClosureViolations` holds a directory read to "ships something
      // under it", and so does this: a script that reads a default directory
      // is not asking for every file in it.
      const dir = viaDirectory.get(file);
      if (dir !== undefined && [...shipped].some(f => f.startsWith(`${dir}/`))) continue;
      out.push(`${pkg}: ${command} reaches ${file}, which the package does not ship`);
    }
    for (const u of unacknowledged(root, unproven)) out.push(`${pkg}: ${command}: ${u.file}: ${u.what} — UNMEASURED`);
    // The second walk: a file Bun's scanner follows that the first walk did not.
    out.push(...secondWalkViolations(root, pkg, command, script, files, shipped));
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
 * named here as a violation, since no other check names it. It reads the closure the way
 * `closureReport` does, and what the reader could not prove is UNMEASURED (#3517).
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
    const { files, unproven } = closureReport(root, [entry]);
    for (const file of files) {
      const pkg = given.get(file);
      if (pkg) out.push(`${CORE_PACKAGE}: ${label} reaches ${file}, which the table gives to ${pkg}`);
    }
    for (const u of unacknowledged(root, unproven)) out.push(`${CORE_PACKAGE}: ${u.file}: ${u.what} — UNMEASURED`);
  }
  return [...new Set(out)].sort();
}
