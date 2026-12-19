#!/usr/bin/env bun
/**
 * Accept or refuse a release rehearsal run, and write the SHA step 5 tags
 * (#3542, successor to #3421). Claim 4 of SUCCESS.md, "could not measure"
 * never reads as "nothing wrong".
 *
 *   bun scripts/release-rehearsal-read.ts --run <id> --sha <40-hex> [--repo o/n] [--marker <path>]
 *
 * Step 4b of `docs/guides/RELEASING.md` used to decide this in shell inside a
 * markdown snippet, and three ai-review rounds on #3535 each found a hole one
 * level deeper. Shell in a guide has no test. This file is that decision with
 * a test (`test/release-rehearsal-read.test.ts`).
 *
 * ## Readings
 *
 * | Reading      | When                                                          |
 * |--------------|---------------------------------------------------------------|
 * | `ACCEPTED`   | completed + success, or completed + failure whose only        |
 * |              | `(fail)` lines are step 4's two distribution-standing cases   |
 * | `REFUSED`    | the run failed for any other reason, or only one of the two   |
 * | `UNMEASURED` | cancelled, timed out, no conclusion, not completed, another   |
 * |              | commit or workflow, a log or run that could not be read       |
 *
 * ## The marker
 *
 * Removed first, on every run, so a refusal can never leave the last
 * acceptance behind. Written last, only on ACCEPTED, holding exactly the SHA
 * the rehearsal ran on. Step 5 tags that SHA explicitly. The default path is
 * inside the git dir (`git rev-parse --git-path`), so it is never committed.
 */

import { readFileSync, rmSync, writeFileSync } from "fs";

/** The one exit code every refusal travels through. */
export const REFUSE_EXIT = 1;

export type Reading = "ACCEPTED" | "REFUSED" | "UNMEASURED";

/** The marker's file name inside the git dir. RELEASING.md step 5 reads it. */
export const MARKER_NAME = "release-rehearsal-accepted";

/** The workflow's `name:`, which `gh run view --json workflowName` reports. */
const WORKFLOW_NAME = "Release rehearsal";

/**
 * The two cases step 4 expects red before the tag exists ("no release run for
 * it in flight"), as bun prints them: `<describe> > <test>`. Whole names, not
 * the describe: a third case in the same describe is a real failure.
 */
export const EXPECTED_FAIL_NAMES: ReadonlySet<string> = new Set([
  "#366 SC-823: the recorded versions are checked, not just present > the live tree has no distribution violations",
  "#366 SC-823: the recorded versions are checked, not just present > the live tree's version is one a consumer can obtain, or is being published now",
]);

function isExpectedFail(name: string): boolean {
  return EXPECTED_FAIL_NAMES.has(name);
}

export interface Failures {
  names: string[];
  /** bun's ` N fail` summary, or null when the log has none. */
  failCount: number | null;
  /** bun's ` N error(s)` summary: an error outside any test. */
  errorCount: number;
}

/** What a `gh run view --log` text says failed. Strips gh's prefix and bun's timing; dedupes bun's closing repeat. */
export function readFailures(log: string): Failures {
  const names = new Set<string>();
  let failCount: number | null = null;
  let errorCount = 0;
  for (const line of log.split("\n")) {
    const body = line.replace(/^[^\t]*\t[^\t]*\t\S+Z /, "").replace(/\r$/, "");
    const f = body.match(/^\(fail\) (.*?)(?: \[[\d.]+m?s\])?\s*$/);
    if (f) {
      names.add(f[1]);
    }
    // A summary only counts when no test line follows it. A test that drives
    // `bun test` on one file prints a ` 0 fail` mid-log, and when the outer
    // run's own summary is missing that nested one would be taken for it
    // (#3672): read here as the outer count, it said "a failure with no (fail)
    // line". A test line after a summary proves the summary was nested.
    if (/^\((?:pass|fail|skip|todo)\) /.test(body)) {
      failCount = null;
      errorCount = 0;
    }
    if (f) continue;
    const c = body.match(/^\s*(\d+) fail\s*$/);
    if (c) failCount = Number(c[1]);
    const e = body.match(/^\s*(\d+) errors?\s*$/);
    if (e) errorCount = Number(e[1]);
  }
  return { names: [...names], failCount, errorCount };
}

export interface RehearsalInput {
  status: string;
  conclusion: string | null;
  headSha: string;
  expectedSha: string;
  workflowName: string;
  failNames: string[];
  failCount: number | null;
  errorCount: number;
  /** Was the log read? Only consulted for a failed run. */
  logRead: boolean;
}

/** The pure half: what the readings taken add up to. */
export function rehearsalReading(input: RehearsalInput): { reading: Reading; detail: string } {
  if (input.headSha !== input.expectedSha) {
    return { reading: "UNMEASURED", detail: `the run read ${input.headSha}, not ${input.expectedSha}. Dispatch again on the commit you mean to tag.` };
  }
  if (input.workflowName !== WORKFLOW_NAME) {
    return { reading: "UNMEASURED", detail: `run is workflow '${input.workflowName}', not '${WORKFLOW_NAME}'.` };
  }
  if (input.status !== "completed") {
    return { reading: "UNMEASURED", detail: `run status is '${input.status}', not completed. Wait for it, then read again.` };
  }
  const conclusion = (input.conclusion ?? "").trim();
  if (conclusion === "success") return { reading: "ACCEPTED", detail: "" };
  if (conclusion !== "failure") {
    return {
      reading: "UNMEASURED",
      detail: `run concluded '${conclusion}', so what the suite did is unknown. Dispatch again.`,
    };
  }
  if (!input.logRead) {
    return { reading: "UNMEASURED", detail: "the run failed and its log could not be read, so which cases failed is unknown." };
  }
  if (input.failCount === null) {
    return { reading: "UNMEASURED", detail: "the run failed and its log has no ` N fail` summary line, so the count of failures is unknown." };
  }
  if (input.errorCount > 0) {
    return { reading: "REFUSED", detail: `the log reports ${input.errorCount} error(s) outside any test. Fix it before tagging.` };
  }
  if (input.failCount !== input.failNames.length) {
    return { reading: "REFUSED", detail: `the log summarises ${input.failCount} failure(s) but names ${input.failNames.length}: a failure with no (fail) line.` };
  }
  const unexpected = input.failNames.filter(n => !isExpectedFail(n));
  if (unexpected.length > 0) {
    return { reading: "REFUSED", detail: `failing beyond step 4's two cases:\n  ${unexpected.join("\n  ")}` };
  }
  const missing = [...EXPECTED_FAIL_NAMES].filter(n => !input.failNames.includes(n));
  if (missing.length > 0) {
    return { reading: "REFUSED", detail: `a failed run that does not fail step 4's two cases (missing: ${missing.join("; ")}) failed for some other reason.` };
  }
  return { reading: "ACCEPTED", detail: "" };
}

/**
 * What a suite-shell report file says (#4931): the one-process suite run on each
 * push to main. The rehearsal's rule, minus the run: nothing failing passes, and
 * so does a failure of only `EXPECTED_FAIL_NAMES` (on main either, both or
 * neither may fail, so unlike the rehearsal none is required). Any other name is
 * REFUSED. A report with no ` N fail` summary or no `Ran N tests` line is a
 * truncated one (oven-sh/bun#41782), so it is UNMEASURED, never a pass.
 */
export function suiteReportReading(report: string): { reading: Reading; detail: string } {
  if (report.trim() === "") return { reading: "UNMEASURED", detail: "the report is empty, so what the suite did is unknown." };
  const f = readFailures(report);
  if (f.failCount === null) {
    return { reading: "UNMEASURED", detail: "the report has no ` N fail` summary line, so the count of failures is unknown (a truncated report)." };
  }
  if (!report.split("\n").some(l => /^Ran \d+ tests? across \d+ files?\./.test(l.trim()))) {
    return { reading: "UNMEASURED", detail: "the report has no `Ran N tests across N files` line, so it may be cut short." };
  }
  if (f.errorCount > 0) return { reading: "REFUSED", detail: `the report has ${f.errorCount} error(s) outside any test.` };
  if (f.failCount !== f.names.length) {
    return { reading: "REFUSED", detail: `the report summarises ${f.failCount} failure(s) but names ${f.names.length}: a failure with no (fail) line.` };
  }
  const unexpected = f.names.filter(n => !isExpectedFail(n));
  if (unexpected.length > 0) return { reading: "REFUSED", detail: `failing in one process:\n  ${unexpected.join("\n  ")}` };
  return { reading: "ACCEPTED", detail: "" };
}

// ── the I/O half ────────────────────────────────────────────

function run(cmd: string[]): { out: string; ok: boolean } {
  let r: ReturnType<typeof Bun.spawnSync>;
  try {
    r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  } catch (e) {
    throw new Error(`could not run \`${cmd[0]}\` (${(e as Error).message})`);
  }
  return { out: new TextDecoder().decode(r.stdout ?? new Uint8Array()), ok: r.exitCode === 0 };
}

function arg(name: string, argv: string[]): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

function removeMarker(path: string): void {
  rmSync(path, { force: true });
}

/** The marker inside the git dir, which a commit never picks up. Absent outside a git tree. */
function defaultMarker(): string | undefined {
  try {
    const g = run(["git", "rev-parse", "--path-format=absolute", "--git-path", MARKER_NAME]);
    return g.ok ? g.out.trim() : undefined;
  } catch {
    return undefined;
  }
}

const USAGE = "usage: release-rehearsal-read.ts --run <id> --sha <40-hex> [--repo owner/name] [--marker <path>] | --report <suite-report-file>";

/** `--report <file>`: read a suite-shell report. Touches no marker: it accepts nothing for a tag. */
function mainReport(path: string): number {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (e) {
    console.error(`UNMEASURED: report ${path} could not be read (${(e as Error).message}). Nothing was read.`);
    return REFUSE_EXIT;
  }
  const verdict = suiteReportReading(text);
  if (verdict.reading !== "ACCEPTED") {
    console.error(`${verdict.reading}: one-process suite: ${verdict.detail}`);
    return REFUSE_EXIT;
  }
  console.log("ACCEPTED: the one-process suite has no failure beyond step 4's two cases.");
  return 0;
}

export function main(argv: string[]): number {
  const report = arg("report", argv);
  if (report !== undefined) return mainReport(report);
  const runId = arg("run", argv);
  const sha = arg("sha", argv);
  const repo = arg("repo", argv);
  const marker = arg("marker", argv) ?? defaultMarker();
  // Cleared before anything else is read: whatever happens below, no earlier acceptance survives.
  if (marker) removeMarker(marker);

  if (!runId || !/^\d+$/.test(runId) || !sha || !/^[0-9a-f]{40}$/.test(sha)) {
    console.error(USAGE);
    return REFUSE_EXIT;
  }
  if (!marker) {
    console.error("UNMEASURED: no marker path (--marker, or run inside the release worktree). Nothing was read.");
    return REFUSE_EXIT;
  }

  const r = repo ? ["-R", repo] : [];
  let view: { status?: string; conclusion?: string | null; headSha?: string; workflowName?: string; url?: string };
  let failures: Failures = { names: [], failCount: null, errorCount: 0 };
  let logRead = false;
  try {
    const v = run(["gh", "run", "view", runId, ...r, "--json", "status,conclusion,headSha,workflowName,url"]);
    if (!v.ok) throw new Error(`gh run view ${runId} failed`);
    view = JSON.parse(v.out);
    if (view.conclusion !== "success") {
      const l = run(["gh", "run", "view", runId, ...r, "--log"]);
      if (l.ok && l.out.trim() !== "") {
        failures = readFailures(l.out);
        logRead = true;
      }
    }
  } catch (e) {
    console.error(`UNMEASURED: run ${runId}: ${(e as Error).message}. Nothing was read, so nothing is accepted: no tag.`);
    return REFUSE_EXIT;
  }

  const verdict = rehearsalReading({
    status: view.status ?? "",
    conclusion: view.conclusion ?? null,
    headSha: view.headSha ?? "",
    expectedSha: sha,
    workflowName: view.workflowName ?? "",
    failNames: failures.names,
    failCount: failures.failCount,
    errorCount: failures.errorCount,
    logRead,
  });
  if (verdict.reading !== "ACCEPTED") {
    console.error(`${verdict.reading}: run ${runId} ${view.url ?? ""}: ${verdict.detail}\nNo tag.`);
    return REFUSE_EXIT;
  }
  writeFileSync(marker, `${sha}\n`);
  console.log(`ACCEPTED: ${sha} ${view.url ?? ""}`.trimEnd());
  return 0;
}

if (import.meta.main) process.exit(main(Bun.argv.slice(2)));
