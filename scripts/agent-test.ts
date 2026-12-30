/**
 * #3486 (Claim 6) — the one command an agent runs before it commits: the test
 * files its diff changes, plus the `bun test` lines `scripts/census-routing.ts`
 * and `scripts/text-dependents.ts` print. AGENTS.md points here through `dev.agentTestCmd`.
 *
 *   bun scripts/agent-test.ts [--root <dir>] [--base <ref>] [--print] [--log <file>] [--timeout <ms>] [--keep-going] [<test file>...]
 *
 * A positional test file (#4387) joins the run beside what the routers chose, under the same fixture HOME
 * and budget; the stderr router line names it (`given N`). An unknown flag, or a path that is not an
 * existing `*.test.ts` or `*.test.tsx` under the root, exits 2 (REFUSED) naming the word, before any router runs.
 *
 * A run (#5099) takes an exclusive per-worktree lock before it spawns `bun test`: a second run in one worktree
 * waits for it (one line names the holder's pid), or with `--no-wait` exits 2 on one line naming that pid. Two
 * suites that walk the live tree, run at once, count each other's files. `--print` takes no lock.
 *
 * `--print` prints the `bun test …` line instead of running it. `--census <path>`
 * names the census script (a mutant copy of this file runs from a temp dir).
 *
 * Three routers feed the line (#3996; a fourth, #4453, is below): the diff's own test files, the census
 * (what the diff DID) and `scripts/text-dependents.ts` (tests that read the
 * changed text by an anchor literal, #1054), the last given the census's own
 * `--root` and `--base`. `--text-dependents <path>` names that script. One stderr
 * line counts the tests each router added. A text-dependents exit of 2 prints
 * UNMEASURED by name, here and in the closing lines of a run; it does not stop the run,
 * because the other routers still measured, but it is never read as an empty selection.
 *
 * A run gives bun a per-test timeout (#3924): `--timeout <ms>`, default LOCAL_TIMEOUT_MS. Bun's
 * own 5,000 ms holds on CI's quiet runner and false-fails on a loaded laptop; CI runs
 * `bun test` and keeps it. The first line names the budget, the second (#4399) is the
 * `bun test --timeout <ms> <files>` line it spawns, and a test that failed by
 * timing out is reported as a timeout. `--print` is unchanged: the bare `bun test` line.
 * The closing line (#4503) ends ` (bun test)`, naming the runner whose results it sums: a pull request body
 * fences `bun scripts/agent-test.ts` plus that line, and `closing-references` (CRC-A1) looks in that block for
 * the project's test command, which the old closing line never held. The `agent-test: N suites` prefix is unchanged.
 * The run's last output (#3555) is that block ready to paste: a fence, `bun scripts/agent-test.ts`, the closing line, a fence.
 * It prints only when a suite was read, nothing printed UNMEASURED and the run exits 0: a failing run ends on its failing titles and the log path, which stay last.
 *
 * A run (#3663) prints the log path first, then the `bun test` line it spawns, then one `agent-test: suite …` line as
 * each test file finishes, so silence of a minute or two means a hang. The whole
 * output goes to the log (`--log` names it; default a fresh temp dir). A suite's line
 * prints when the next file's header arrives (the last, when bun exits); skipped and
 * todo tests are not counted. A failure
 * ends on the failing test titles and the log path; bun's exit code passes through.
 *
 * A fourth router (#4453) is the tests that walk the tracked tree (`treeListingTests(...).routed` in
 * lib/affected-tests.ts: a `git ls-files` or `git grep` spawn, a `sourceFiles` census, a readdir of the checkout
 * root): no edge reaches them, so whenever the diff changes any path they all join the run, counted as `sweeps N`
 * on the stderr line (a sweep another router chose is counted once). One that lists only a temp folder, a fixture
 * or one sub-folder (#4537) is left to CI, and the line counts those too. So is one whose only git listing is
 * `git ls-remote`, and one whose git listings name their folders (#4585: `-- lib scripts`), unless the diff changes a
 * path in those folders; the line's count leaves out a left-to-CI test the run executes anyway. A listing written
 * inside a string literal (#4591: a fixture's text) lists nothing; code inside a `${…}` interpolation is still code.
 *
 * A sixth router (#5401) follows import edges: every test file that imports a changed source file, directly or
 * through other source files (`affectedTests` in lib/affected-tests.ts), joins the run and is counted as `imports N`
 * on the stderr line (a test another router already chose is counted there). It adds at most `--import-budget <N>`
 * tests (default IMPORT_BUDGET, 60), the fewest import hops from the change first, then path order; a cut prints one line naming every test left out. A changed source
 * file outside the walked tree, or a graph that cannot answer, prints UNMEASURED by name and `imports UNMEASURED`,
 * and changes no exit.
 *
 * A reading of the added lines (#4360) is of the added lines, not of which tests to run: `scripts/regex-backtracking.ts`
 * reports a regular expression that can backtrack super-linearly (CodeQL's js/polynomial-redos), naming file,
 * line and pattern. A finding (#4482) ends the run with exit 1 before the typecheck and any suite, since a fix needs a
 * rerun anyway; `--keep-going` keeps the older behaviour, where the suites run and the finding changes only the exit.
 * `--regex-backtracking <path>` names the script and `--print` does not run it. Its exit 2 prints UNMEASURED by name
 * and does not stop the run.
 *
 * A fifth reading (#4417) is of the whole tree's types: CI's test job runs `bun run typecheck` after the suite, so a
 * run runs the project's own `typecheck` script from the git top (after the regex reading, before the suites) and
 * prints its output. A non-zero exit makes the run exit 1 even when every test passed. A package.json that cannot be
 * parsed is UNMEASURED by name (exit 2); no package.json, or none with a `typecheck` script, prints one line saying
 * the types were not checked and changes no exit code. `--print` does not run it.
 *
 * A run (#5386) gives bun `--bail`, so it stops at the first failing test (a timed-out test is a failure): bun reports
 * that test, and neither the rest of its file nor any later suite runs. A closing line says so, and the run ends on the
 * failing title and the log path with bun's exit 1. `--keep-going` runs every suite, as before. `--print` still prints the bare `bun test` line, since CI runs it without `--bail`.
 *
 * The suite it spawns is marked with `RUNGATE_AGENT_TEST_RUN=1` (#4497) and never carries `RUNGATE_LIVE_LOGIN` (#4919):
 * no agent-test run reads the operator's gh login, so the live plan cases skip; `bun run test:live` runs them.
 *
 * Exits non-zero in the two cases a quiet exit would read as "nothing to run":
 *   - the merge base is unreadable under `--base` (#4337), and
 *   - the census cannot read the diff (its own exit code is passed through
 *     as a refusal that names the diff), and
 *   - the diff changed no test file and neither the census nor text-dependents routed one.
 *
 * The changed paths are read with `git ... -z` (the same three sources the
 * census reads: branch diff, working-tree diff, untracked files), so a path git
 * would quote is read whole. This file's one relative import is
 * ../lib/local-test-budget; a mutant copy of it loads from a temp directory
 * only because the test rewrites that import to an absolute path (`carried()`
 * in test/agent-test.test.ts; checks-must-be-able-to-fail.md).
 */
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, isAbsolute, join, relative, resolve } from "path";

import { affectedTests, SAFE_TEST_PATH, SCAN_DIRS, SELECTABLE_SOURCE, TEST_FILE, treeListingTests } from "../lib/affected-tests";
import { readScannedFilesLine, scannedFilesLine } from "../lib/generators/code-map";
import { AGENT_TEST_RUN_ENV } from "../lib/live-board-items";
import { LOCAL_TIMEOUT_MS } from "../lib/local-test-budget";
import { sourceFiles } from "../lib/route-scan";
import { relativeImports, runtimeReads } from "../lib/text-path-scan";

/** The single refusal code: one site, so a mutant of it is one edit. */
export const REFUSED = 2;

/** #3924: the per-test budget of a local run; CI's `bun test` keeps bun's own 5,000 ms. One value, shared with census-routing (#4093). */
export { LOCAL_TIMEOUT_MS };

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};
// #4387: every word is either a flag this file reads, that flag's value, or a test file to add. Nothing else
// is dropped without a word: an unknown flag or a path that is not an existing test file under the root is
// refused by name, before any router runs.
const VALUE_FLAGS = new Set(["root", "base", "timeout", "census", "text-dependents", "regex-backtracking", "log", "import-budget"]);
const BARE_FLAGS = new Set(["print", "keep-going", "no-wait"]);
const root = flag("root") ?? process.cwd();
const givenAbs: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const w = argv[i];
  if (w.startsWith("--") && VALUE_FLAGS.has(w.slice(2))) {
    if (i + 1 >= argv.length) {
      console.error(`agent-test: REFUSED — "${w}" needs a value`);
      process.exit(REFUSED);
    }
    i++; // its value
  } else if (w.startsWith("--") && BARE_FLAGS.has(w.slice(2))) {
    continue;
  } else if (w.startsWith("-")) {
    console.error(`agent-test: REFUSED — "${w}" is not a flag agent-test reads`);
    process.exit(REFUSED);
  } else {
    const abs = resolve(root, w);
    const rel = relative(root, abs);
    if (rel === ".." || rel.startsWith("../") || rel.startsWith("node_modules/") || rel.includes("/node_modules/") || isAbsolute(rel) || !/\.test\.tsx?$/.test(rel) || !existsSync(abs) || !statSync(abs).isFile()) {
      console.error(`agent-test: REFUSED — "${w}" is not an existing test file (*.test.ts or *.test.tsx) under ${root}`);
      process.exit(REFUSED);
    }
    if (!givenAbs.includes(abs)) givenAbs.push(abs);
  }
}
/** #5401: how many import-reached tests the sixth router adds to one run; a longer list is cut by name, never silently. */
export const IMPORT_BUDGET = 60;
const importBudgetArg = flag("import-budget");
const importBudget = importBudgetArg === undefined ? IMPORT_BUDGET : /^[1-9]\d*$/.test(importBudgetArg) ? Number(importBudgetArg) : NaN;
if (!Number.isSafeInteger(importBudget)) {
  console.error(`agent-test: --import-budget needs a whole number of tests (1 or more), got "${importBudgetArg}"`);
  process.exit(REFUSED);
}
const base = flag("base");
const timeoutArg = flag("timeout");
const timeoutMs = timeoutArg === undefined && !argv.includes("--timeout") ? LOCAL_TIMEOUT_MS : /^[1-9]\d*$/.test(timeoutArg ?? "") ? Number(timeoutArg) : NaN;
if (!Number.isSafeInteger(timeoutMs)) {
  console.error(`agent-test: --timeout needs a whole number of milliseconds, got "${timeoutArg}"`);
  process.exit(REFUSED);
}

function git(args: string[], cwd = root): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}
const nul = (out: string) => out.split("\0").filter(Boolean);

let testFiles: string[];
let changedAny = false; // #4453: the diff changes some tracked path, test file or not
let changedPaths: string[] = []; // #4585: those paths, for the fourth router's folder-naming listers
let top = root;
try {
  // Diff paths are relative to the repository top, so read and check them there.
  top = git(["rev-parse", "--show-toplevel"]).trim();
  const ref = base ?? git(["merge-base", "HEAD", "origin/main"], top).trim();
  changedPaths = [
    ...nul(git(["diff", "--name-only", "--no-renames", "-z", `${ref}...HEAD`], top)),
    ...nul(git(["diff", "--name-only", "--no-renames", "-z", "HEAD"], top)),
    ...nul(git(["ls-files", "-z", "--others", "--exclude-standard"], top)),
  ];
  changedAny = changedPaths.length > 0;
  testFiles = changedPaths
    .filter(p => /\.test\.tsx?$/.test(p) && !p.startsWith("node_modules/") && existsSync(join(top, p)));
} catch (e) {
  console.error(`agent-test: could not read the diff — ${(e as Error).message.split("\n")[0]}`);
  process.exit(REFUSED);
}

// The census's own reading, so its stderr (UNMEASURED nodes, the reasons a row
// fired) reaches the operator unchanged.
const censusScript = flag("census") ?? join(import.meta.dir, "census-routing.ts");
function readCensus(ref?: string): string {
  const censusArgs = ["bun", censusScript, "--root", root];
  if (ref) censusArgs.push("--base", ref);
  const census = Bun.spawnSync(censusArgs, { stdout: "pipe", stderr: "pipe" });
  const censusErr = census.stderr.toString();
  process.stderr.write(censusErr);
  if (census.exitCode !== 0 || /UNMEASURED/.test(censusErr)) {
    console.error(`agent-test: could not read the diff — census-routing exited ${census.exitCode}${/UNMEASURED/.test(censusErr) ? " with UNMEASURED nodes" : ""}`);
    process.exit(REFUSED);
  }
  return census.stdout.toString();
}
// #4093: the census line carries `--timeout <ms>`; that pair is a budget, not two test paths,
// and the run passes its own once (runSuites).
const testLine = (out: string) => out.trim().replace(/^bun test\s*/, "").replace(/(^|\s)--timeout\s+\d+(?=\s|$)/g, "$1").split(/\s+/).filter(Boolean);
const baseCensusTests = testLine(readCensus(base));
let mergeCensusTests: string[] = [];
// #4337: a census sweep (a test that reads the whole tree) can be turned red by an earlier commit
// on the branch, and a later commit whose own diff fires no row for it never runs it again. So with
// `--base <ref>` the census is also read at the merge base, and the branch's own rows stay in every
// re-run. Only the census reads the merge base; text-dependents keeps reading the diff since `<ref>`.
if (base) {
  let mergeBase: string | undefined;
  try {
    mergeBase = git(["merge-base", "HEAD", "origin/main"], top).trim();
  } catch {
    // Refused, as the no-`--base` read is: a green exit over census rows that were never read is the defect.
    console.error("agent-test: could not read the diff — the merge base with origin/main is unreadable, so the branch's census rows cannot be added to this --base run");
    process.exit(REFUSED);
  }
  if (mergeBase && mergeBase !== base && git(["rev-parse", "--verify", `${base}^{commit}`], top).trim() !== mergeBase) {
    mergeCensusTests = testLine(readCensus(mergeBase));
  }
}
const censusTests = [...new Set([...baseCensusTests, ...mergeCensusTests])];

// #3996: the third router, with the census's own --root and --base. Exit 2 is
// UNMEASURED (or REFUSED on an unsafe path) and stdout is empty then, so the exit
// code, not the empty list, is what is read: it is said by name here and again
// at the end of a run, and never reads as "no text dependents".
const textArgs = ["bun", flag("text-dependents") ?? join(import.meta.dir, "text-dependents.ts"), "--root", top];
if (base) textArgs.push("--base", base);
const textRun = Bun.spawnSync(textArgs, { stdout: "pipe", stderr: "pipe" });
process.stderr.write(textRun.stderr.toString());
const textUnmeasured =
  textRun.exitCode === 0
    ? undefined
    : `text-dependents exited ${textRun.exitCode} (UNMEASURED or REFUSED) — the tests that read the changed text were NOT routed; run \`bun scripts/text-dependents.ts\` and read why`;
const textTests = textUnmeasured ? [] : testLine(textRun.stdout.toString());
if (textUnmeasured) console.error(`agent-test: UNMEASURED — ${textUnmeasured}`);
// #4360: the fourth reading, of the diff's added lines rather than of which tests to run: a regular
// expression that can backtrack super-linearly is what CodeQL's js/polynomial-redos reports after the
// push. Exit 1 is a finding (printed; #4482: the run ends there, exit 1, before the suites unless `--keep-going`); exit 2
// is UNMEASURED by name. `--regex-backtracking <path>` names the script; `--print` does not run it.
let regexFound = false;
let regexUnmeasured: string | undefined;
if (!argv.includes("--print")) {
  const rx = Bun.spawnSync(["bun", flag("regex-backtracking") ?? join(import.meta.dir, "regex-backtracking.ts"), "--root", top, ...(base ? ["--base", base] : [])], { stdout: "pipe", stderr: "pipe" });
  process.stdout.write(rx.stdout.toString());
  process.stderr.write(rx.stderr.toString());
  regexFound = rx.exitCode === 1;
  if (rx.exitCode !== 0 && rx.exitCode !== 1) {
    regexUnmeasured = `regex-backtracking exited ${rx.exitCode} — the added lines were NOT read for a super-linear regular expression; run \`bun scripts/regex-backtracking.ts\` and read why`;
    console.error(`agent-test: UNMEASURED — ${regexUnmeasured}`);
  }
}
const regexExit = regexFound ? 1 : regexUnmeasured ? 2 : 0;
// #4482: a finding ends the run here, before the typecheck and any suite: a fix for it needs a rerun anyway, so the
// suites' result is spent, and a worker learns of it in a minute rather than after a full run. `--keep-going` keeps
// the older behaviour (the run goes on and the finding changes only the exit). An UNMEASURED reading (exit 2) never stops it.
const REGEX_FAILED = "agent-test: FAILED — a regular expression on an added line can backtrack super-linearly (named above); rewrite it as a character walk, or waive the line with `regex-backtracking-ok: <reason>`";
const stopOnRegex = regexFound && !argv.includes("--keep-going");
if (stopOnRegex) {
  console.log(REGEX_FAILED);
  process.exit(regexExit);
}
// #4417: the fifth reading, of the whole tree's types: CI's test job runs `bun run typecheck` after the suite,
// so a run that passed every test on a tree whose types fail is a green the next push turns red. The project's
// own `typecheck` script runs from the git top, after the regex reading and before the suites, and its output
// is printed. A non-zero exit fails the run; a package.json that cannot be read is UNMEASURED by name; no
// package.json or no script is said in a line and changes no exit (such a project's CI checks no types either).
// `--print` does not run it.
let typecheckFailed: number | undefined;
let typecheckUnmeasured: string | undefined;
if (!argv.includes("--print")) {
  let hasScript = false;
  const pkgPath = join(top, "package.json");
  if (existsSync(pkgPath)) {
    try {
      hasScript = typeof JSON.parse(readFileSync(pkgPath, "utf8"))?.scripts?.typecheck === "string";
    } catch {
      typecheckUnmeasured = "package.json could not be read — whether the project declares a typecheck script is unknown, so the types were NOT checked";
      console.error(`agent-test: UNMEASURED — ${typecheckUnmeasured}`);
    }
  }
  if (hasScript) {
    const tc = Bun.spawnSync(["bun", "run", "typecheck"], { cwd: top, stdout: "pipe", stderr: "pipe" });
    process.stdout.write(tc.stdout.toString());
    process.stderr.write(tc.stderr.toString());
    if (tc.exitCode !== 0) typecheckFailed = tc.exitCode ?? 1;
  } else if (!typecheckUnmeasured) {
    console.error("agent-test: no typecheck script in package.json — types were not checked");
  }
}
const typecheckExit = typecheckFailed !== undefined ? 1 : typecheckUnmeasured ? 2 : 0;
// #4690: the sixth reading, of CODE-MAP.md's file set. A diff that adds, deletes or renames a source file leaves the
// committed map stale, and only the full run (test/harness-fixed-point.test.ts) said so. The same two functions that
// test uses compare the map's `scanned-files:` line with the tree's; a mismatch fails this run with its repair line,
// a match prints nothing. A map that cannot be read (no CODE-MAP.md, no such line) is UNMEASURED on stderr and
// changes no exit: the full run decides those. The comparison is cheap, so it runs on any changed path, not only
// an add or delete. `--print` does not run it.
let mapStale = false;
const MAP_STALE = "agent-test: FAILED — CODE-MAP.md is stale for this file set: its committed `scanned-files:` line differs from the tree's (a diff that adds, deletes or renames source files does this). Repair: `bun bin/rungate.ts generate-code-map .`, then commit CODE-MAP.md";
if (!argv.includes("--print") && changedAny) {
  const mapPath = join(top, "CODE-MAP.md");
  const committed = existsSync(mapPath) ? readScannedFilesLine(readFileSync(mapPath, "utf8")) : null;
  if (committed === null) {
    console.error("agent-test: UNMEASURED — CODE-MAP.md is missing or has no `scanned-files:` line, so whether it is stale for this file set was NOT checked (the full run decides)");
  } else {
    // The full run scaffolds a copy of `git ls-files`, so a gitignored scratch folder is not in its file set: the walk
    // is narrowed to the tracked and the untracked-but-not-ignored paths (what a commit of this tree would hold).
    const listed = Bun.spawnSync(["git", "-C", top, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { stdout: "pipe", stderr: "pipe" });
    if (listed.exitCode !== 0) {
      console.error("agent-test: UNMEASURED — `git ls-files` failed, so whether CODE-MAP.md is stale for this file set was NOT checked (the full run decides)");
    } else {
      const inCommit = new Set(nul(listed.stdout.toString()));
      if (committed !== scannedFilesLine(sourceFiles(top).filter(f => inCommit.has(f)))) {
        mapStale = true;
        console.log(MAP_STALE);
      }
    }
  }
}
const mapExit = mapStale ? 1 : 0;
// #4453: the fourth router, which reads no edge at all: a test that walks every tracked file (a `git ls-files`,
// a readdir, a glob) can be reddened by a diff to any file, so it has no import, census row or anchor literal
// to be routed by. Whenever the diff changes a path, every such test joins the run; one another router
// already chose appears once.
// #4537: only those that list the tracked tree or the checkout root join; one that lists a temp folder, a fixture
// or one sub-folder is left to CI, and counted on the stderr line.
const sweepSplit = changedAny ? treeListingTests(top, changedPaths) : { routed: [], leftToCi: [] };
const sweepList = sweepSplit.routed;
const known = new Set([...testFiles, ...censusTests]);
// bun test runs from the git top, so a given path is handed over relative to it, whatever --root is.
const givenTests = givenAbs.map(a => relative(realpathSync(top), realpathSync(a)));
// #5401: the sixth router follows import edges, which none of the four above does: a test that reaches a changed
// source file only by an import (directly, or through other source files) is routed by `affectedTests` in
// lib/affected-tests.ts, the one import-graph implementation. Only changed source modules feed it (a spec or a rule
// file is the census's and text-dependents' question, and the graph routes a named text far too widely). A test
// another router already chose is counted there. The run adds at most `--import-budget` tests (IMPORT_BUDGET, 60),
// nearest by import hops first; a cut names every test it left out. A changed source file outside the walked tree,
// or a graph that cannot answer, is UNMEASURED by name and changes no exit, as the CODE-MAP reading does.
/** The source files the walk can see: route-scan's listing skips every `test/` folder, so the test helpers are added back. */
function walkedListing(topDir: string): string[] {
  const own = existsSync(join(topDir, "test")) ? sourceFiles(topDir, join(topDir, "test")) : [];
  return [...new Set([...sourceFiles(topDir), ...own])].filter(f => SCAN_DIRS.some(d => f.startsWith(`${d}/`)));
}
/**
 * How many import hops each file in `files` is from a changed module (1 = imports it directly). It only ORDERS the
 * tests the graph chose, so a budget cut drops the farthest first; which tests are chosen stays `affectedTests`'s
 * answer. A file reached by no relative import here (an assembled path no read names) has no entry and sorts last.
 */
function importHops(topDir: string, changed: string[], files: string[], listing: string[]): Map<string, number> {
  const nodes = [...new Set([...listing, ...files])];
  const known = new Set(nodes);
  const importers = new Map<string, string[]>();
  for (const f of nodes) {
    let src: string;
    try {
      src = readFileSync(join(topDir, f), "utf8");
    } catch {
      continue;
    }
    for (const spec of relativeImports(src)) {
      const b = join(dirname(f), spec).split("\\").join("/");
      const target = [b, `${b}.ts`, `${b}.tsx`, `${b}.js`, b.replace(/\.js$/, ".ts"), b.replace(/\.js$/, ".tsx"), `${b}/index.ts`, `${b}/index.tsx`].find(c => known.has(c));
      if (target) importers.set(target, [...(importers.get(target) ?? []), f]);
    }
    // a path the file builds from its own location and reads (a spawned hook) is an edge too, as affectedTests reads it
    for (const read of runtimeReads(src)) {
      let at = dirname(f);
      for (let i = 0; i < read.up; i++) at = dirname(at);
      const target = join(at, ...read.segments).split("\\").join("/");
      if (known.has(target)) importers.set(target, [...(importers.get(target) ?? []), f]);
    }
  }
  const hops = new Map<string, number>();
  let frontier = [...changed];
  for (let d = 1; frontier.length; d++) {
    const next: string[] = [];
    for (const f of frontier) {
      for (const up of importers.get(f) ?? []) {
        if (hops.has(up) || changed.includes(up)) continue;
        hops.set(up, d);
        next.push(up);
      }
    }
    frontier = next;
  }
  return hops;
}
let importTests: string[] = [];
let importUnmeasured = false;
if (changedAny) {
  const sourceChanges = changedPaths.filter(p => SELECTABLE_SOURCE.test(p) && !TEST_FILE.test(p) && !/\.d\.[mc]?ts$|\.(test|spec)\.[^.]+$/.test(p) && !p.startsWith("node_modules/"));
  const deleted = sourceChanges.filter(p => !existsSync(join(top, p)));
  const listing = walkedListing(top);
  const listed = new Set(listing);
  const walked = sourceChanges.filter(p => listed.has(p));
  const unwalked = sourceChanges.filter(p => !listed.has(p) && !deleted.includes(p));
  if (unwalked.length) {
    importUnmeasured = true;
    console.error(`agent-test: UNMEASURED — ${unwalked.length} changed source file(s) outside the walked tree (${SCAN_DIRS.join(", ")}) or skipped by it: ${unwalked.join(", ")}; the tests that import them were NOT routed`);
  }
  if (deleted.length) {
    importUnmeasured = true;
    console.error(`agent-test: UNMEASURED — ${deleted.length} changed source file(s) no longer exist: ${deleted.join(", ")}; the tests that import them were NOT routed`);
  }
  if (walked.length) {
    const reading = affectedTests(top, walked);
    if (reading.reading === "UNMEASURED") {
      importUnmeasured = true;
      console.error(`agent-test: UNMEASURED — the import graph cannot answer for ${walked.join(", ")}, so the tests that import them were NOT routed: ${reading.unmeasuredReasons.join("; ")}`);
    } else {
      const elsewhere = new Set([...known, ...textTests, ...sweepList, ...givenTests]);
      const hops = importHops(top, walked, reading.tests, listing);
      // `affectedTests` also returns every sweep it knows; one the tree-listing router left to CI stays left unless an import edge reaches it
      const swept = new Set(reading.sweeps);
      const reached = reading.tests.filter(t => !elsewhere.has(t) && existsSync(join(top, t)) && (!swept.has(t) || hops.has(t)));
      const picked = reached.filter(t => SAFE_TEST_PATH.test(t));
      const unsafe = reached.filter(t => !SAFE_TEST_PATH.test(t));
      if (unsafe.length) {
        importUnmeasured = true;
        console.error(`agent-test: UNMEASURED — ${unsafe.length} import-reached test path(s) hold a character the run does not hand to bun test, so they were NOT routed: ${unsafe.join(", ")}`);
      }
      const candidates = picked.sort((a, b) => (hops.get(a) ?? Infinity) - (hops.get(b) ?? Infinity) || (a < b ? -1 : a > b ? 1 : 0));
      importTests = candidates.slice(0, importBudget);
      const cut = candidates.slice(importBudget);
      if (cut.length) console.error(`agent-test: import budget ${importBudget} cut ${cut.length} test(s) (rerun with --import-budget ${candidates.length} to run them): ${cut.join(", ")}`);
    }
  }
}
// #4585: a left-to-CI test another router chose runs anyway, so it is not counted as left.
const leftToCi = sweepSplit.leftToCi.filter(t => !known.has(t) && !importTests.includes(t) && !textTests.includes(t) && !givenTests.includes(t));
console.error(
  `agent-test: routers added — diff ${new Set(testFiles).size}, census ${censusTests.filter(t => !testFiles.includes(t)).length}, text-dependents ${textUnmeasured ? "UNMEASURED" : textTests.filter(t => !known.has(t)).length} test(s), sweeps ${sweepList.filter(t => !known.has(t) && !textTests.includes(t) && !givenTests.includes(t)).length}${leftToCi.length ? ` (${leftToCi.length} that list only a temp folder, a fixture or one sub-folder left to CI)` : ""}, imports ${importUnmeasured ? "UNMEASURED" : importTests.length}${givenTests.length ? `, given ${givenTests.length}` : ""}`,
);

const tests = [...new Set([...testFiles, ...censusTests, ...sweepList, ...importTests, ...textTests, ...givenTests])];
const arg = (p: string) => (p.startsWith("-") ? `./${p}` : p); // a leading - would parse as a bun option
const quote = (p: string) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);
if (tests.length === 0) {
  console.error(`agent-test: ran nothing — the diff changes no test file and the census${textUnmeasured ? " routes none, and text-dependents was UNMEASURED" : " and text-dependents route none"}`);
  process.exit(mapExit || REFUSED);
}

if (argv.includes("--print")) {
  console.log(`bun test ${tests.map(arg).map(quote).join(" ")}`);
  process.exit(0);
}

// #3663: stream one line per suite as it finishes, keep the whole output in a
// log whose path is printed first, and end a failure on its titles + that path.
// `bun test` hides passing tests and file headers when CLAUDECODE is set, which
// would leave nothing to read a suite from, so the child runs without it.
const logPath = flag("log") ?? join(mkdtempSync(join(tmpdir(), "rg-agent-test-")), "agent-test.log");
writeFileSync(logPath, "");
console.log(`agent-test: log ${logPath} — per-test timeout ${timeoutMs} ms (CI keeps bun's 5000 ms) — HOME is a fixture`);
// #4399: the command bun is given, so a body that fences this output holds the project's test command.
console.log(`agent-test: runs bun test --timeout ${timeoutMs} ${tests.map(arg).map(quote).join(" ")}`);

const SUITE_HEADER = /^(\S.*\.[cm]?[jt]sx?):$/; // bun prints `path:` before a file's tests
const stripTime = (t: string) => t.replace(/ \[[\d.]+m?s\]$/, "");
const failedTitles: string[] = [];
const timedOut = new Set<number>(); // indexes into failedTitles whose failure was the timeout (titles can repeat)
const TIMED_OUT = /^\s*\^ this test timed out after (\d+) ?ms/; // the line bun prints under the (fail) line
let lastFail: number | undefined;
let suite: { name: string; pass: number; fail: number } | undefined;
let totalPass = 0;
let totalFail = 0;
let suites = 0;
const t0 = Date.now();

function endSuite() {
  if (!suite) return;
  suites++;
  totalPass += suite.pass;
  totalFail += suite.fail;
  const s = ((Date.now() - t0) / 1000).toFixed(0);
  console.log(`agent-test: suite ${suite.fail ? "FAIL" : "ok  "} ${suite.name} — ${suite.pass} pass, ${suite.fail} fail (+${s}s)`);
  suite = undefined;
}

// #4030: after the last file, a long run prints `N tests failed:` and each
// `(fail) <title> [<ms>]` again, with no `path:` header. Those lines are a
// recap of failures already counted under their own suite, so none is counted
// again; N is kept to be compared with what was counted.
const RECAP = /^(\d+) tests? failed:\s*$/;
let recapN: number | undefined;

// #4961: the live-login preload's refusal (`REFUSED_PREFIX` in test/preload-live-login.ts, which runs its install on import, so the
// string is spelled here and test/agent-test.test.ts checks the two agree). It prints one report at the end of the run: a header line,
// then one indented `<test file>: gh <args> (cwd <dir>)` line per refused call. Both are kept to be printed again at the end.
const LIVE_LOGIN_REFUSED = "REFUSED (live login)";
const refusals: string[] = [];
let inRefusalReport = false;
function noteRefusal(line: string) {
  if (line.startsWith(LIVE_LOGIN_REFUSED)) {
    inRefusalReport = /test call\(s\) ran gh/.test(line);
    if (!refusals.includes(line)) refusals.push(line);
  } else if (inRefusalReport && /^ {2}\S.*: gh /.test(line)) {
    if (!refusals.includes(line)) refusals.push(line);
  } else inRefusalReport = false;
}

// #5386: bun test --bail ends on this line when a failure stopped the run before the later suites.
let bailed = false;

function onLine(line: string) {
  noteRefusal(line);
  if (/^Bailed out after \d+ failures?\s*$/.test(line)) bailed = true;
  const recap = RECAP.exec(line);
  if (recap) {
    endSuite();
    recapN = Number(recap[1]);
    lastFail = undefined;
    return;
  }
  if (recapN !== undefined) return;
  const header = SUITE_HEADER.exec(line);
  if (header) {
    endSuite();
    suite = { name: header[1], pass: 0, fail: 0 };
  } else if (suite && line.startsWith("(pass) ")) suite.pass++;
  else if (suite && line.startsWith("(fail) ")) {
    suite.fail++;
    failedTitles.push(`${suite.name} > ${stripTime(line.slice(7))}`);
    lastFail = failedTitles.length - 1;
  } else if (lastFail !== undefined && TIMED_OUT.test(line)) {
    timedOut.add(lastFail);
    lastFail = undefined;
  }
}

async function pump(stream: ReadableStream<Uint8Array>) {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    const text = dec.decode(chunk, { stream: true });
    appendFileSync(logPath, text);
    buf += text;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      onLine(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
  buf += dec.decode();
  if (buf) onLine(buf);
}

/**
 * #4177: a fixture HOME, so a test that reads `~/.claude/settings.json` reads the same
 * file on every machine. On a fleet laptop that file holds the user's hooks and permissions;
 * 3 of one run's 4 failures read it, not the diff. Holds an empty settings file and the real
 * `.gitconfig` (tests that commit in a temp repo need an identity), and nothing of the gh login (#4919: no keychain
 * link, no real gh folder; the preload gives children an empty `GH_CONFIG_DIR`).
 */
export function makeFixtureHome(real: string): string {
  const home = mkdtempSync(join(tmpdir(), "rg-agent-test-home-"));
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), "{}\n");
  if (existsSync(join(real, ".gitconfig"))) copyFileSync(join(real, ".gitconfig"), join(home, ".gitconfig"));
  return home;
}

/** #5099: the lock file, under this worktree's own git dir (a linked worktree has its own, so another worktree never waits). */
export const LOCK_FILE = "rungate-agent-test.lock";
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, not ours
  }
};
const holderOf = (lock: string): number | undefined => {
  try {
    const n = Number(readFileSync(lock, "utf8").trim());
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
};
const sleepMs = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** A lock file no one can read a pid from: held for this long it is treated as dead (a writer is never this slow). */
const UNREADABLE_LOCK_MS = 10_000;
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Whose lock this is: a live pid, a dead pid, or `gone` (no file). An unreadable one is live until it has sat for UNREADABLE_LOCK_MS. */
function readHolder(lock: string): { gone: true } | { gone?: false; pid: number | undefined; dead: boolean } {
  let age: number;
  try {
    age = Date.now() - statSync(lock).mtimeMs;
  } catch {
    return { gone: true };
  }
  const pid = holderOf(lock);
  return { pid, dead: pid === undefined ? age > UNREADABLE_LOCK_MS : !alive(pid) };
}

/**
 * Take the lock (a file holding our pid) or say who holds it. The file is made whole under a private name and
 * hard-linked into place, so a reader never sees it half written; the link fails when the lock exists. A lock whose
 * pid is dead is taken over under a second lock (`<lock>.takeover`, made the same way), so two takers never both
 * remove "the dead one" and one of them a live lock the other just made. Returns the holder's pid when it cannot be taken.
 */
export function tryTakeLock(lock: string): { taken: true } | { taken: false; holder: number | undefined } {
  const mine = `${lock}.${process.pid}.tmp`;
  const mutex = `${lock}.takeover`;
  writeFileSync(mine, `${process.pid}\n`);
  const link = (to: string) => {
    try {
      linkSync(mine, to);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      return false;
    }
  };
  try {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (link(lock)) return { taken: true };
      const h = readHolder(lock);
      if (h.gone) continue; // released between the link and the read: try the link again
      if (!h.dead) return { taken: false, holder: h.pid };
      if (!link(mutex)) {
        const m = readHolder(mutex);
        if (!m.gone && m.dead) rmSync(mutex, { force: true }); // a taker that died mid-takeover
        else pause(25); // another live taker is at it
        continue;
      }
      try {
        // Under the takeover lock nobody else removes a lock: look again, and remove it only if it is still dead.
        const again = readHolder(lock);
        if (again.gone || again.dead) rmSync(lock, { force: true });
      } finally {
        rmSync(mutex, { force: true });
      }
    }
    return { taken: false, holder: holderOf(lock) };
  } finally {
    rmSync(mine, { force: true });
  }
}

/** Release only a lock this process holds. */
export function releaseLock(lock: string) {
  if (holderOf(lock) === process.pid) rmSync(lock, { force: true });
}

async function takeWorktreeLock(): Promise<string | undefined> {
  let lock: string;
  try {
    lock = join(git(["rev-parse", "--absolute-git-dir"], top).trim(), LOCK_FILE);
  } catch (e) {
    // Not a repository we can read a git dir from: nothing to lock, and the run says so rather than pass silently.
    console.log(`agent-test: UNMEASURED — no per-worktree lock was taken (${(e as Error).message})`);
    return undefined;
  }
  let said = false;
  for (;;) {
    const got = tryTakeLock(lock);
    if (got.taken) return lock;
    if (argv.includes("--no-wait")) {
      console.error(`agent-test: REFUSED — another agent-test run (pid ${got.holder ?? "unknown"}) holds ${lock}; one run per worktree at a time`);
      process.exit(REFUSED);
    }
    if (!said) console.log(`agent-test: waiting for the run holding ${lock} (pid ${got.holder ?? "unknown"}): one run per worktree at a time`);
    said = true;
    await sleepMs(250);
  }
}

async function runSuites(): Promise<{ exitCode: number }> {
  const lock = await takeWorktreeLock();
  try {
    return await runSuitesLocked();
  } finally {
    if (lock) releaseLock(lock);
  }
}

async function runSuitesLocked(): Promise<{ exitCode: number }> {
  // bun 1.3.14 switches to its quiet reporter for any of these three (checked one by one).
  const { CLAUDECODE: _a, AGENT: _b, REPL_ID: _c, ...env } = process.env;
  const realHome = env.HOME ?? homedir();
  const fixtureHome = makeFixtureHome(realHome);
  env.HOME = fixtureHome;
  // #4919: the suite never carries the opt-in, so no agent-test run reads the login; `bun run test:live` is the one route.
  delete env.RUNGATE_LIVE_LOGIN;
  // #4497: marks the suite as an agent-test run.
  env[AGENT_TEST_RUN_ENV] = "1";
  const child = Bun.spawn(["bun", "test", "--timeout", String(timeoutMs), ...(argv.includes("--keep-going") ? [] : ["--bail"]), ...tests.map(arg)], { cwd: top, stdout: "pipe", stderr: "pipe", env });
  try {
    await Promise.all([pump(child.stdout), pump(child.stderr)]);
    endSuite();
    return { exitCode: (await child.exited) ?? REFUSED };
  } finally {
    rmSync(fixtureHome, { recursive: true, force: true });
  }
}

const run = await runSuites();
// The runner suffix is what lets CRC-A1 read the closing line as a test run (#4503); a run that summed no suite measured nothing, so it stays off.
const closingLine = `agent-test: ${suites} suites, ${totalPass} pass, ${totalFail} fail${suites > 0 ? " (bun test)" : ""}`;
console.log(closingLine);
if (textUnmeasured) console.log(`agent-test: UNMEASURED — ${textUnmeasured}`);
if (regexUnmeasured) console.log(`agent-test: UNMEASURED — ${regexUnmeasured}`);
if (regexFound) console.log(REGEX_FAILED);
if (mapStale) console.log(MAP_STALE);
if (typecheckUnmeasured) console.log(`agent-test: UNMEASURED — ${typecheckUnmeasured}`);
if (typecheckFailed !== undefined) console.log(`agent-test: FAILED — \`bun run typecheck\` exited ${typecheckFailed} (output above); CI's test job runs it after the suite`);
if (suites === 0) console.log(`agent-test: UNMEASURED — no suite line was read from bun's output, so these counts say nothing; read ${logPath}`);
const recapMismatch = recapN !== undefined && recapN !== failedTitles.length;
if (recapMismatch) {
  console.log(`agent-test: UNMEASURED — bun's recap names ${recapN} failures, the suites counted ${failedTitles.length}`);
}
if (run.exitCode !== 0) {
  failedTitles.forEach((t, i) => console.log(`agent-test: failed ${t}${timedOut.has(i) ? ` — timed out after ${timeoutMs} ms` : ""}`));
  if (timedOut.size) console.log(`agent-test: ${timedOut.size} timed out of ${failedTitles.length} failed — a timeout is the budget, not an assertion; rerun with --timeout <ms> to see whether it passes`);
  if (bailed) console.log("agent-test: stopped at the first failing test (bun test --bail); nothing after it ran, so other failures may be unread; --keep-going runs them all");
  if (refusals.length) {
    refusals.forEach(l => console.log(`agent-test: ${l}`));
    if (failedTitles.length === 0) console.log(`agent-test: bun test exited ${run.exitCode} with no failing test title: the run failed on a live-login refusal, named above`);
  } else if (failedTitles.length === 0) console.log(`agent-test: bun test exited ${run.exitCode} with no failing test title (a load error or a crash)`);
  console.log(`agent-test: full output in ${logPath}`);
}
// #3555 (CRC-A1): the run ends on the block a pull request body carries as printed. `closing-references` looks for a fenced
// block holding the project's test command and its result, so copying these lines is the least-effort way to show the output.
// The command is the literal one the repo names, not this run's arguments. A run that read no suite measured nothing, a failing one is not evidence of a pass, and one that printed UNMEASURED above (a router or the recap) is partial: none of them offers the block.
if (suites > 0 && !textUnmeasured && !importUnmeasured && !recapMismatch && (run.exitCode || regexExit || typecheckExit || mapExit) === 0) console.log(["```", "bun scripts/agent-test.ts", closingLine, "```"].join("\n"));
process.exit(run.exitCode || regexExit || typecheckExit || mapExit);
