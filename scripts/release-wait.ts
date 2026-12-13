#!/usr/bin/env bun
/**
 * Wait for a tagged release to finish, and say whether it shipped (#2201).
 *
 *   bun scripts/release-wait.ts --version X.Y.Z [--repo owner/name]
 *
 * Step 6 of `docs/guides/RELEASING.md`. It used to be shell in the guide, and
 * review of #2198 spent five rounds finding the same kind of defect in it, one
 * line at a time: a wait with no exit, a run that had not registered read as a
 * failure, a broken-off watch read as a spent version. Shell in a guide has no
 * test, so nothing stopped the next edit reintroducing any of them. This file
 * is that step with a test (`test/release-wait.test.ts`).
 *
 * ## The six readings, and which of them spend the version
 *
 * | Reading         | Meaning                                              | Version |
 * |-----------------|------------------------------------------------------|---------|
 * | `PUBLISHED`     | the run succeeded and the registry serves X.Y.Z      | shipped |
 * | `SPENT`         | the run's recorded conclusion is a failure           | spent   |
 * | `NOT_PUBLISHED` | a failure whose Publish log has `TLOG_CREATE_ENTRY_ERROR` and the registry answers E404: npm writes the transparency-log entry before it uploads, so nothing arrived | not spent |
 * | `NO_RUN`     | no `release.yml` run registered for vX.Y.Z in time   | not spent |
 * | `NO_OUTCOME` | a run exists and its conclusion could not be read    | unknown |
 * | `NOT_SERVED` | the run succeeded and the registry does not serve it | unknown |
 *
 * A seventh state is not a reading of the release at all: `UNMEASURED`, when
 * `gh` or `npm` cannot be started. Nothing was read and nothing is spent, and
 * it exits through `REFUSE_EXIT` like the rest rather than as a crash.
 *
 * Only `SPENT` tells the operator to cut the next version, and only a
 * recorded conclusion produces it. The wait reads `gh run view --json
 * status,conclusion` every 60 s until the run is `completed` or 45 minutes
 * pass; a read that fails (a rate-limit 403 included) is waited past, never
 * taken as the outcome, and `gh run watch` is not used (#4428). `NO_RUN` and `NO_OUTCOME` are kept
 * apart from `SPENT` because confusing them is the expensive mistake: a
 * version number burned for a release that may have shipped.
 *
 * ## Properties `test/release-wait.test.ts` asserts
 *
 * 1. Every refusal exits through `REFUSE_EXIT`, declared exactly once; the
 *    test runs each negative case against a mutant with it set to 0.
 * 2. No relative imports, so the mutant loads from a temp directory.
 * 3. `gh` and `npm` are real subprocesses, found on PATH, so the test drives
 *    the script through the same calls it makes against GitHub and npm.
 */

import { readFileSync } from "fs";
import { join } from "path";

/** How often the wait reads the run (one REST call each), and how long it waits for the run to finish (#4428). */
const WAIT_INTERVAL_MS = 60_000;
const WAIT_DEADLINE_MS = 45 * 60_000;

/** The one exit code every refusal travels through. */
export const REFUSE_EXIT = 1;

export type Reading = "PUBLISHED" | "SPENT" | "NOT_PUBLISHED" | "NO_RUN" | "NO_OUTCOME" | "NOT_SERVED";

/** What the failed run's Publish log holds: the TLOG error, something else, or nothing readable. */
export type LogState = "tlog" | "other" | "unread";

/** What the registry said of the version after a failed run: it serves it, answered E404, or could not be read. */
export type RegistryState = "serves" | "absent" | "unread";

/** The line npm prints when Sigstore's Rekor refuses the provenance entry (#4375). */
export const TLOG_MARKER = "TLOG_CREATE_ENTRY_ERROR";

/**
 * Conclusions GitHub records for a run that FINISHED without publishing.
 * `skipped` is one: every job's `if:` was false, the run is over, and nothing
 * shipped (review of #2198, round 6). `action_required` and `neutral` are
 * not: a run waiting on approval, or one whose meaning is unclear, is
 * NO_OUTCOME.
 */
const FAILED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "startup_failure", "skipped"]);

export interface ReleaseInputs {
  /** The run's id, absent when no run registered in time. */
  runId?: string;
  /** The run's recorded conclusion, absent or empty when it could not be read. */
  conclusion?: string | null;
  /** The last run status the wait read (`in_progress`, `completed`…), or `unread` when every read failed. */
  lastStatus?: string;
  /** How many of the wait's reads failed, as prose (`1 of 4 reads failed`). */
  reads?: string;
  /** Did the registry serve the version? Only consulted after a success. */
  served?: boolean;
  /** After a failure: what the Publish log holds. Absent reads as unread. */
  logState?: LogState;
  /** After a failure with a TLOG log: whether the registry serves the version. */
  registry?: RegistryState;
}

/** The pure half: what the readings taken add up to. */
export function releaseReading(input: ReleaseInputs): { reading: Reading; detail: string } {
  if (!input.runId) {
    return {
      reading: "NO_RUN",
      detail: "no release.yml run registered for the tag in time. Check the tag was pushed. Nothing is spent.",
    };
  }
  const c = (input.conclusion ?? "").trim();
  if (FAILED_CONCLUSIONS.has(c)) {
    // npm writes the transparency-log entry BEFORE it uploads, so a TLOG
    // refusal for a version the registry does not serve means the registry
    // never received the tarball: nothing is spent (#4375). Every other
    // failure, and a TLOG one the registry contradicts or that could not be
    // checked, stays SPENT.
    if (input.logState === "tlog" && input.registry === "absent") {
      return {
        reading: "NOT_PUBLISHED",
        detail:
          `run ${input.runId} failed on ${TLOG_MARKER}: Sigstore's transparency log refused the provenance entry, which npm writes before it uploads, ` +
          `and the registry does not serve the version. Nothing was uploaded and nothing is spent. ` +
          `Once status.sigstore.dev reads operational, re-run the same run in full with \`gh run rerun ${input.runId}\` (never --failed). The tag is not moved.`,
      };
    }
    const unread = input.logState === undefined || input.logState === "unread"
      ? " The run's log was unread, so no cause is known."
      : "";
    return {
      reading: "SPENT",
      detail: `run ${input.runId} concluded '${c}'. The version is spent: read the run's log, fix, and cut the next version.${unread}`,
    };
  }
  if (c !== "success") {
    return {
      reading: "NO_OUTCOME",
      detail:
        `run ${input.runId} has no readable outcome ('${c}'; last status read: ${input.lastStatus ?? "none"}${input.reads ? `; ${input.reads}` : ""}). ` +
        "Nothing is known to be spent; run this again.",
    };
  }
  if (!input.served) {
    return {
      reading: "NOT_SERVED",
      detail: `run ${input.runId} succeeded but the registry is not serving the version. Stop and look; do not record it as published.`,
    };
  }
  return { reading: "PUBLISHED", detail: "" };
}

// ── the I/O half ────────────────────────────────────────────

/**
 * A tool that could not be started at all — `gh` or `npm` not on PATH.
 * `Bun.spawnSync` throws for that rather than returning a non-zero exit, and
 * it is a different fact from the tool answering "no": nothing was read
 * (review of #2202).
 */
class SpawnFailed extends Error {}

function run(cmd: string[], timeoutMs: number): { out: string; err: string; ok: boolean } {
  let r: ReturnType<typeof Bun.spawnSync>;
  try {
    r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  } catch (e) {
    throw new SpawnFailed(`could not run \`${cmd[0]}\` (${(e as Error).message})`);
  }
  return {
    out: new TextDecoder().decode(r.stdout ?? new Uint8Array()).trim(),
    err: new TextDecoder().decode(r.stderr ?? new Uint8Array()).trim(),
    ok: r.exitCode === 0,
  };
}

/**
 * Does a failed run's log carry the transparency-log refusal, in the Publish
 * step? `gh run view --log-failed` prints `job<TAB>step<TAB>timestamp text`;
 * a line that does not have that shape, or sits in another step, does not
 * count, so a format change reads SPENT, the safe direction (#4375).
 */
export function logCarriesTlogRefusal(log: string): boolean {
  return log.split("\n").some(line => {
    const cols = line.split("\t");
    return cols.length >= 3 && /^Publish\b/.test(cols[1]) && cols.slice(2).join("\t").includes(TLOG_MARKER);
  });
}

function arg(name: string, argv: string[]): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** A non-negative integer flag, or the default. A malformed value is null. */
function intArg(name: string, argv: string[], fallback: number): number | null {
  const raw = arg(name, argv);
  if (raw === undefined) return fallback;
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

function sleep(ms: number): void {
  if (ms > 0) Bun.sleepSync(ms);
}

const USAGE =
  "usage: release-wait.ts --version X.Y.Z [--repo owner/name] [--workflow release.yml]\n" +
  "       release-wait.ts --run <id> --wait-only [--repo owner/name]";

/** The wait step 4b's guide calls: wait for a run to finish and say how it concluded, nothing more. */
function waitOnly(argv: string[]): number {
  const runId = arg("run", argv);
  const interval = intArg("wait-interval-ms", argv, WAIT_INTERVAL_MS);
  const deadline = intArg("wait-deadline-ms", argv, WAIT_DEADLINE_MS);
  if (!runId || !/^\d+$/.test(runId) || interval === null || deadline === null) {
    console.error(USAGE);
    return REFUSE_EXIT;
  }
  const repo = arg("repo", argv);
  let waited: ReturnType<typeof waitForRun>;
  try {
    waited = waitForRun(runId, repo ? ["-R", repo] : [], interval, deadline);
  } catch (e) {
    const why = e instanceof SpawnFailed ? e.message : `the wait threw (${(e as Error).message})`;
    console.error(`UNMEASURED: run ${runId}: ${why}. Nothing was read.`);
    return REFUSE_EXIT;
  }
  if (waited.lastStatus !== "completed") {
    console.error(
      `NO_OUTCOME: run ${runId} had not finished when the wait ended (last status read: ${waited.lastStatus}; ` +
        `${waited.failedReads} of ${waited.reads} reads failed). Nothing is known: run this again.`,
    );
    return REFUSE_EXIT;
  }
  // A red run is an outcome too: step 4b's reader judges what the conclusion means.
  console.log(`COMPLETED: run ${runId} concluded '${waited.conclusion ?? ""}'`);
  return 0;
}

export function main(argv: string[]): number {
  if (argv.includes("--wait-only")) return waitOnly(argv);
  const version = arg("version", argv);
  if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
    console.error(USAGE);
    return REFUSE_EXIT;
  }
  const repo = arg("repo", argv);
  const workflow = arg("workflow", argv) ?? "release.yml";
  const runAttempts = intArg("run-attempts", argv, 12);
  const runIntervalMs = intArg("run-interval-ms", argv, 5_000);
  const registryAttempts = intArg("registry-attempts", argv, 20);
  const registryIntervalMs = intArg("registry-interval-ms", argv, 30_000);
  const waitIntervalMs = intArg("wait-interval-ms", argv, WAIT_INTERVAL_MS);
  const waitDeadlineMs = intArg("wait-deadline-ms", argv, WAIT_DEADLINE_MS);
  if ([runAttempts, runIntervalMs, registryAttempts, registryIntervalMs, waitIntervalMs, waitDeadlineMs].some(n => n === null)) {
    console.error(
      "release-wait: --run-attempts, --run-interval-ms, --registry-attempts, --registry-interval-ms, " +
        "--wait-interval-ms and --wait-deadline-ms take a whole number.",
    );
    return REFUSE_EXIT;
  }

  let pkg: string;
  let pkgVersion: string;
  try {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf-8"));
    pkg = manifest.name;
    pkgVersion = manifest.version;
  } catch (e) {
    console.error(`release-wait: could not read ./package.json (${(e as Error).message}). Run it from the release worktree.`);
    return REFUSE_EXIT;
  }
  if (!pkg) {
    console.error("release-wait: ./package.json has no name, so there is nothing to look up on the registry.");
    return REFUSE_EXIT;
  }
  // A typo naming an older published release would read PUBLISHED off that
  // release's run (review of #2202). Step 6 runs in the release worktree,
  // where package.json already carries the version just tagged.
  if (pkgVersion !== version) {
    console.error(
      `release-wait: --version ${version} is not package.json's version (${pkgVersion ?? "none"}). ` +
        "Run it from the release worktree, with the version you just tagged. Nothing was read.",
    );
    return REFUSE_EXIT;
  }

  const tag = `v${version}`;
  let inputs: ReleaseInputs;
  try {
    inputs = measure({ version, tag, pkg, repo, workflow, runAttempts: runAttempts!, runIntervalMs: runIntervalMs!, registryAttempts: registryAttempts!, registryIntervalMs: registryIntervalMs!, waitIntervalMs: waitIntervalMs!, waitDeadlineMs: waitDeadlineMs! });
  } catch (e) {
    const why = e instanceof SpawnFailed ? e.message : `the measurement threw (${(e as Error).message})`;
    console.error(`UNMEASURED: ${tag}: ${why}. Nothing was read, so nothing is known about the release, and nothing is spent.`);
    return REFUSE_EXIT;
  }

  const verdict = releaseReading(inputs);
  if (verdict.reading !== "PUBLISHED") {
    console.error(`${verdict.reading}: ${tag}: ${verdict.detail}`);
    return REFUSE_EXIT;
  }
  console.log(`PUBLISHED: ${pkg}@${version} (run ${inputs.runId})`);
  return 0;
}

interface Plan {
  version: string;
  tag: string;
  pkg: string;
  repo?: string;
  workflow: string;
  runAttempts: number;
  runIntervalMs: number;
  registryAttempts: number;
  registryIntervalMs: number;
  waitIntervalMs: number;
  waitDeadlineMs: number;
}

/** The I/O: find the run, read its conclusion, then ask the registry. */
function measure(p: Plan): ReleaseInputs {
  const { version, tag, pkg, repo, workflow, runAttempts, runIntervalMs, registryAttempts, registryIntervalMs } = p;
  const r = repo ? ["-R", repo] : [];

  let runId = "";
  for (let i = 0; i < runAttempts && !runId; i++) {
    if (i > 0) sleep(runIntervalMs);
    const list = run(["gh", "run", "list", ...r, "--workflow", workflow, "--branch", tag, "-L", "1",
      "--json", "databaseId", "-q", ".[0].databaseId // empty"], 60_000);
    if (list.ok) runId = list.out;
  }

  let conclusion: string | null = null;
  let lastStatus: string | undefined;
  let reads: string | undefined;
  let served = false;
  if (runId) {
    const waited = waitForRun(runId, r, p.waitIntervalMs, p.waitDeadlineMs);
    conclusion = waited.conclusion;
    lastStatus = waited.lastStatus;
    reads = `${waited.failedReads} of ${waited.reads} reads failed`;
    if (conclusion === "success") {
      for (let i = 0; i < registryAttempts && !served; i++) {
        if (i > 0) sleep(registryIntervalMs);
        const npm = run(["npm", "view", `${pkg}@${version}`, "version"], 60_000);
        served = npm.ok && npm.out === version;
      }
    }
  }

  // #4375: a failed run's Publish log may say the transparency log refused
  // the entry, which npm writes before it uploads. Only then is the registry
  // asked, once: E404 on stderr means it never received the tarball; any other
  // answer (a serve, a timeout, a 5xx) leaves the reading SPENT.
  let logState: LogState | undefined;
  let registry: RegistryState | undefined;
  if (runId && conclusion && FAILED_CONCLUSIONS.has(conclusion)) {
    const log = run(["gh", "run", "view", runId, ...r, "--log-failed"], 120_000);
    logState = !log.ok || !log.out ? "unread" : logCarriesTlogRefusal(log.out) ? "tlog" : "other";
    if (logState === "tlog") {
      try {
        const npm = run(["npm", "view", `${pkg}@${version}`, "version"], 60_000);
        registry = npm.ok && npm.out === version ? "serves" : !npm.ok && npm.err.includes("E404") ? "absent" : "unread";
      } catch (e) {
        // npm not starting is an unread registry, so the reading stays SPENT.
        if (!(e instanceof SpawnFailed)) throw e;
        registry = "unread";
      }
    }
  }

  return { runId, conclusion, lastStatus, reads, served, logState, registry };
}

/**
 * Wait for a run to finish by reading `gh run view <id> --json status,conclusion`
 * every `intervalMs` until `status` is `completed` or `deadlineMs` has passed.
 * `gh run watch` is not used (#4428): a rate-limit 403 killed it on a run still
 * going, and the read after it took the empty conclusion for the outcome. A read
 * that fails, or whose answer is not JSON, is waited past and counted, never
 * taken as the outcome. A bare watch also polled every 3 s; this reads once per
 * interval. `conclusion` is null unless the run completed with one recorded.
 */
export function waitForRun(
  runId: string, repoArgs: string[], intervalMs: number, deadlineMs: number,
): { conclusion: string | null; lastStatus: string; reads: number; failedReads: number } {
  const end = Date.now() + deadlineMs;
  let lastStatus = "unread";
  let reads = 0;
  let failedReads = 0;
  for (;;) {
    reads++;
    const view = run(["gh", "run", "view", runId, ...repoArgs, "--json", "status,conclusion"], 60_000);
    let parsed: { status?: unknown; conclusion?: unknown } | null = null;
    if (view.ok) {
      try { parsed = JSON.parse(view.out); } catch { parsed = null; }
    }
    if (parsed && typeof parsed.status === "string") {
      lastStatus = parsed.status;
      if (parsed.status === "completed") {
        return { conclusion: typeof parsed.conclusion === "string" ? parsed.conclusion : null, lastStatus, reads, failedReads };
      }
    } else {
      failedReads++;
    }
    if (Date.now() >= end) return { conclusion: null, lastStatus, reads, failedReads };
    sleep(intervalMs);
  }
}

if (import.meta.main) process.exit(main(Bun.argv.slice(2)));
