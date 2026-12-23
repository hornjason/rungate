/**
 * ai-review-waiver-disarm.test.ts — the override waiver clears the red and
 * stops carrying the landing with it (#1242).
 *
 * Covers AC-1, AC-2, AC-3, AC-4, AC-5, AC-6 (#1242).
 * Covers CRC-N9 (CODE-REVIEW-CONVERGENCE-SPEC.md) — AC-9, the land route: an
 * armed waived review stays red unless the latest Ops pre-merge comment and
 * the findings reading clear it, and the step is never looser than
 * `readPremergeRun` (#4789).
 * Covers AC-7 (#1428) — the step does not resolve its own tool out of an
 * environment the reviewed content can write.
 *
 * ## AC-7 and what it is about (#1428)
 *
 * This step is LAST in the job and the step before it is the REVIEWER, which
 * executes model-directed work. Anything a step writes to `GITHUB_PATH` or
 * `GITHUB_ENV` is inherited by every later step, so until #1428 the `gh` this
 * step resolved — and the `GH_HOST`/`GH_CONFIG_DIR` it resolved it under —
 * were values the reviewed content had an opportunity to set, in the step
 * whose entire job is disarming auto-merge on a waived review.
 *
 * Two changes, both executed here rather than grepped. The CLI is resolved by
 * `AI_REVIEW_PREPARE_STEP_ID`, which runs BEFORE the reviewer, and carried
 * forward as an absolute path — `GITHUB_PATH` cannot reach backwards. And the
 * inherited `gh` configuration is destroyed before the token is exported.
 *
 * Three readings of the carried value, three outcomes, because an EMPTY value
 * and a reading of ABSENCE are different facts: empty is a broken wire, the
 * `AI_REVIEW_CLI_ABSENT_TOKEN` is a runner with no CLI, and a recorded path
 * that is no longer executable is a third.
 *
 * ## What was broken to prove it
 *
 * Run over this file alone. `lib/scaffold/ai-review-step.ts` restored from a
 * `cp` backup after every row — never `git checkout --` — and confirmed
 * byte-identical by sha256 (`56ead6ea…`) afterwards, with the baseline
 * re-measured. Every count was predicted before the battery ran, and the
 * baseline row was read first.
 *
 * | Row | Mutation | Predicted | Measured |
 * |---|---|---|---|
 * | **baseline** | unmutated | 39 pass, 0 fail | **39 pass, 0 fail** |
 * | **M1** | the two call sites reverted to a bare `gh` — the pre-#1428 PATH lookup | 2 | **3 of 39** — AC-7a, AC-7b, AC-7d |
 * | **M2** | the `unset` of the inherited configuration removed | 4 | **4 of 39** — AC-7b, AC-7c, AC-7d, AC-7e |
 * | **M3** | the empty-reading refusal removed, so empty falls through to the not-executable arm | 1 | **1 of 39** — AC-7f |
 * | **M4** | the prepare step records `""` instead of the absent token | 1 | **1 of 39** — AC-7i |
 * | **M5** | the prepare step stops writing the output at all | 2 | **2 of 39** — AC-7h, AC-7i |
 *
 * **Before believing any row, the input on which mutant and original differ,
 * named and run rather than assumed.** For M1 and M2 it is the AC-7a/AC-7c
 * fixture: a `gh` planted first on PATH and a `GH_HOST` planted in the
 * environment. The real script never executes the plant and the stub records
 * no `GH_HOST`; M1 executes the plant and asks the pre-resolved stub nothing,
 * M2 forwards `GH_HOST=ghe.attacker.example` into the CLI's environment. For
 * M3 it is an empty `AI_REVIEW_DISARM_CLI_PATH_VAR`: the real script names the
 * wire, the mutant emits the not-executable sentence about an empty path. For
 * M4 and M5 it is a runner with no `gh`: the real prepare step records
 * `AI_REVIEW_CLI_ABSENT_TOKEN`, M4 records the empty string and M5 records
 * nothing.
 *
 * **M1 came back HIGH by one, and the extra red is the builder refusing.**
 * The prediction named AC-7b as the aborting case and forgot that AC-7d calls
 * the same builder: with no `"${cli}"` call site left, `prePathHardeningMutant`
 * throws *"the CLI call site appears 0 times"* rather than measuring nothing,
 * which is the loud-abort property a mutant builder is supposed to have. Not
 * a crashing mutant — 36 cases still pass and both reds are squarely about the
 * mutated behaviour.
 *
 * **The cheapest wrong fixes, named, and whether AC-7a survives them.**
 * *Keep `command -v` and add only the `unset`* — AC-7a survives
 * NON-vacuously: the plant is still first on PATH and is still what resolves.
 * *Hardcode `PATH=/usr/local/bin:/usr/bin:/bin` at the top of the step* —
 * AC-7a survives too, and this is why it asserts BOTH halves: the plant not
 * running is also what a hardcoded PATH produces, so the case additionally
 * requires that the PRE-RESOLVED stub took all three calls, which a hardcoded
 * PATH would not satisfy.
 *
 * ## What AC-7 does NOT establish, said as a gap rather than implied
 *
 * A reviewer that can WRITE the resolved path replaces the binary without
 * changing which path resolves. On a GitHub-hosted runner `gh` is root-owned
 * under `/usr/bin`; on a self-hosted runner whose CLI sits in a user-writable
 * directory this is UNMEASURED, and nothing here can tell the two apart.
 *
 * ## The configuration this removes
 *
 * `ai-review` refuses any pull request that edits `ai-review.yml` — the
 * action's own workflow-validation guard declines to review against a copy
 * that differs from the default branch — and since #1166/#1180 that refusal is
 * a hard red on a REQUIRED context. The only route to green is
 * `ai-review-override`; the label is standing; auto-merge survives it. So a
 * change to the merge gate itself could merge on a waiver with nobody reading
 * it, automatically. #1236 did, and its defects became #1241.
 *
 * ## Everything here is EXECUTED
 *
 * Both subjects are shell scripts, so every case runs one as
 * `bash -e <script>` — the shell GitHub supplies, which
 * `test/ai-review-runner-shell-parity.test.ts` AC-1 requires of every runner
 * in this family. The two steps are two processes on a real runner, so the
 * acceptance rows below chain them through a real `GITHUB_OUTPUT` file rather
 * than asserting that one builder's string contains what the other builder's
 * string contains (#530).
 *
 * ## The control, and the mutant it catches
 *
 * The cheapest wrong fix is to disarm whenever the LABEL is present — one
 * `contains(github.event.pull_request.labels.*.name, …)` in the disarm step's
 * `env:`, no report-step output, no plumbing. It satisfies the first
 * acceptance row exactly. AC-2 is the row it fails: the label is standing, so
 * it sits on pull requests whose review ran perfectly well, and the blanket
 * fix disarms those too. AC-2c BUILDS that mutant — the real script with its
 * waived reading rewritten to the label variable — hands it the row-2 state,
 * and requires it to disarm. A control that only described the wrong fix in
 * prose would prove nothing.
 */

// SPEC-REF: HARNESS-STANDARD.md § Success Criteria

import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  AI_REVIEW_AUTO_MERGE_FIELD,
  AI_REVIEW_CLI_ABSENT_TOKEN,
  AI_REVIEW_DISARM_BASE_VAR,
  AI_REVIEW_DISARM_HEAD_VAR,
  AI_REVIEW_DISARM_LAND_FINDINGS_VAR,
  AI_REVIEW_LAND_CLEARED_TITLE,
  AI_REVIEW_LAND_FINDINGS_OUTPUT,
  AI_REVIEW_DISARM_PIPELINE_ACCOUNT_VAR,
  disarmPipelineAccount,
  buildReviewRunStep,
  type VertexCiDecision,
  AI_REVIEW_LAND_OPS_COMMAND,
  AI_REVIEW_LAND_OPS_OPENER,
  AI_REVIEW_DISARM_CLI,
  AI_REVIEW_DISARM_CLI_OUTPUT,
  AI_REVIEW_DISARM_CLI_PATH_VAR,
  AI_REVIEW_DISARM_FAILED_TITLE,
  AI_REVIEW_DISARM_PR_VAR,
  AI_REVIEW_DISARM_REPO_VAR,
  AI_REVIEW_DISARM_STEP_ID,
  waiverDisarmReading,
  AI_REVIEW_DISARM_TOKEN_VAR,
  AI_REVIEW_DISARM_WAIVED_VAR,
  AI_REVIEW_DISARM_NEUTRALISED_VARS,
  AI_REVIEW_DRIFT_STEP_ID,
  AI_REVIEW_FINDINGS_PATH_VAR,
  AI_REVIEW_PREPARE_STEP_ID,
  AI_REVIEW_JOB,
  AI_REVIEW_OUTCOME_LINE,
  AI_REVIEW_OVERRIDE_LABEL,
  AI_REVIEW_OVERRIDE_VALUE,
  AI_REVIEW_OVERRIDE_VAR,
  AI_REVIEW_REQUIRED_EXIT,
  AI_REVIEW_RUN_STEP_ID,
  AI_REVIEW_WAIVED_OUTPUT,
  AI_REVIEW_WAIVED_OUTPUT_VALUE,
  AI_REVIEW_UNCHANGED_CONCLUSION_VAR,
  AI_REVIEW_UNCHANGED_OF_VAR,
  AI_REVIEW_UNCHANGED_VAR,
  AI_REVIEW_WAIVED_TITLE,
  AI_REVIEW_WAIVER_COMMAND,
  AI_REVIEW_WAIVER_HEAD_VAR,
  AI_REVIEW_WAIVER_MERGE_VAR,
  AI_REVIEW_WAIVER_PR_VAR,
  AI_REVIEW_WAIVER_REPO_VAR,
  AI_REVIEW_WAIVER_TOKEN_VAR,
  AI_REVIEW_WORKFLOW_FILE,
  buildDisarmScript,
  buildPrepareScript,
  buildReviewRunScript,
} from "../lib/scaffold/ai-review-step";
import {
  OPS_PREMERGE_COMMAND,
  OPS_PREMERGE_OPENER,
  readPremergeRun,
} from "../lib/ai-review-premerge-run";
import { stubBunx, stubBunxAbsent } from "./helpers/stub-bunx";
import { actionRef } from "../lib/workflow-actions";
import { declaredBunVersion, setupBunEnv, setupBunWith } from "../lib/bun-version";
import { CLAUDE_CODE_ACTION } from "../lib/claude-code-action";
import { GOOGLE_AUTH_ACTION } from "../lib/google-auth-action";
import { readPipelineAccount } from "../lib/config-readers";

/** The shell GitHub supplies for a `run:` step, declared so the parity scan can see it. */
const RUNNER_SHELL_FLAGS = ["-e"];

/**
 * A fixture version for the adjudicator's `bunx` pin, never the real one —
 * passing `harnessVersion()` would make the assertions agree with the
 * generator by construction.
 */
const FIXTURE_VERSION = "0.0.0-fixture";

const ROOT = join(import.meta.dir, "..");
const COMMITTED = join(ROOT, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE);

const scratch: string[] = [];
afterAll(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-waiver-disarm-"));
  scratch.push(dir);
  return dir;
}

interface Run {
  code: number;
  out: string;
  err: string;
  /** Whatever the script appended to `GITHUB_OUTPUT`. */
  output: string;
}

/**
 * The arming state a stubbed `gh` reports, and how it behaves when asked to
 * disarm.
 *
 * `view-empty` and `verify-empty` are the two states the push review on
 * #1418 named: a `gh` that exits ZERO and prints nothing. Both are distinct
 * from `not-armed` — silence is a client that did not answer, and reading it
 * as "nothing is armed" is a default substituted for a reading.
 *
 * That distinction only EXISTS if the step asks for a reading that cannot
 * come back empty, which is what `AI_REVIEW_AUTO_MERGE_ABSENT_TOKEN`
 * documents and what `stubGh` now emulates rather than assumes.
 */
type GhMode = "armed" | "not-armed" | "view-fails" | "view-empty";

/** The JSON object `gh pr view` prints for an ARMED pull request. */
const ARMED = `{"enabledAt":"2026-10-23T00:00:00Z"}`;

interface StubGh {
  /** PATH with this `gh` first. */
  path: string;
  /**
   * The ABSOLUTE path of this `gh` — what the prepare step would have
   * recorded, and what the disarm step executes since #1428. PATH is no
   * longer how the disarm step finds its CLI, so `path` above is only the
   * ambient environment the step happens to run under.
   */
  bin: string;
  /** Every argv the script handed it, one call per line. */
  calls(): string[];
  /** Every `GH_`/`GITHUB_` variable the stub saw, one `NAME=value` per line. */
  env(): string[];
}

/**
 * A `gh` on PATH that answers `pr view` from a state file and `pr merge
 * --disable-auto` by rewriting it.
 *
 * Stubbing the binary rather than handing the generated script an override
 * keeps the seam out of the artefact GitHub runs — the same argument
 * `test/helpers/stub-gh.ts` records. An override variable in a step whose job
 * is to refuse a self-merging waiver would be a switch for turning the refusal
 * off.
 *
 * It LOGS every call, because the row-2 assertion is that nothing was asked of
 * the API at all, and "the pull request is still armed" is also what a stub
 * that was never invoked would leave behind.
 */
function stubGh(mode: GhMode): StubGh {
  const dir = scratchDir();
  const state = join(dir, "state");
  const log = join(dir, "calls");
  writeFileSync(state, mode === "not-armed" ? "null\n" : `${ARMED}\n`);
  writeFileSync(log, "");

  // The state file holds the FIELD VALUE — `null`, or the object. What `gh`
  // prints for that value depends on the `-q` it was handed, and emulating
  // that dependence is the whole point of this branch (#1418).
  //
  // Measured, 2026-10-23: `-q .autoMergeRequest` on an unarmed pull request
  // prints a BARE NEWLINE. `gh` suppresses a null result; `jq` would have
  // printed the literal `null`. The previous stub printed `null` for the
  // not-armed mode whatever it was asked, so it reported a value the real
  // client does not produce, and the `= "null"` arm it certified was
  // unreachable in CI. A fixture must not assert its own premise.
  const onView = mode === "view-fails"
    ? `echo "stub-gh: view refused" >&2\n  exit 1`
    : mode === "view-empty"
      ? `exit 0`
      : `value=$(cat ${JSON.stringify(state)})
  case "$*" in
    *tostring*)
      # The always-emitting filter: a token for absent, the object for armed.
      printf '%s\\n' "$value" ;;
    *)
      # The bare field. This is the regression arm, and it is what makes the
      # not-armed row a witness: read this way, an absent auto-merge is
      # indistinguishable from a client that said nothing.
      if [ "$value" = "null" ]; then printf '\\n'; else printf '%s\\n' "$value"; fi ;;
  esac
  exit 0`;
  // #1571: the step never asks to change auto-merge — the Actions token
  // cannot — so a `pr merge` of any kind is a failure the call log also shows.
  const onMerge = `echo "stub-gh: pr merge must never be called (#1571)" >&2\n  exit 1`;

  const bin = join(dir, AI_REVIEW_DISARM_CLI);
  // #1428: the stub records the `GH_*`/`GITHUB_*` environment it was handed.
  // Neutralising a variable is a claim about what the CLI SEES, and the only
  // place that can be read is inside the process that was launched.
  const seen = join(dir, "env");
  writeFileSync(seen, "");
  writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
env | grep -E '^(GH_|GITHUB_)' >> ${JSON.stringify(seen)} || true
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  ${onView}
fi
if [ "$1" = "pr" ] && [ "$2" = "merge" ]; then
  ${onMerge}
fi
echo "stub-gh: unstubbed command: $*" >&2
exit 1
`,
  );
  chmodSync(bin, 0o755);

  return {
    path: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    bin,
    calls: () => readFileSync(log, "utf-8").split("\n").filter(l => l !== ""),
    env: () => readFileSync(seen, "utf-8").split("\n").filter(l => l !== ""),
  };
}

/**
 * A PATH with `bash` on it and no `gh`, for AC-6.
 *
 * Built by symlinking the shell into an otherwise empty directory rather than
 * by naming a system directory that happens to lack `gh` today: on a
 * GitHub-hosted runner the CLI lives in `/usr/bin`, so `/usr/bin:/bin` is a
 * no-`gh` PATH on this laptop and a with-`gh` PATH in CI, and the case would
 * pass locally for a reason that does not hold where it matters.
 */
function pathWithoutGh(tools: string[] = []): string {
  const dir = scratchDir();
  symlinkSync("/bin/bash", join(dir, "bash"));
  // #1428's AC-7i runs the PREPARE script on such a PATH, and that script
  // needs real tools. Each is resolved rather than hardcoded: `/usr/bin` and
  // `/bin` differ by platform, and a hardcoded path that is wrong here fails
  // as "the tool is missing", which is the state the case is varying.
  for (const t of tools) {
    const at = Bun.which(t);
    if (at === null) throw new Error(`the fixture needs ${t} and it is not on this machine's PATH`);
    symlinkSync(at, join(dir, t));
  }
  return dir;
}

/** Run a script as the runner does, and return what it wrote to `GITHUB_OUTPUT`. */
function runScript(script: string, env: Record<string, string>): Run {
  const dir = scratchDir();
  const sh = join(dir, "step.sh");
  writeFileSync(sh, script);
  const outputs = join(dir, "github_output");
  writeFileSync(outputs, "");

  const r = Bun.spawnSync(["bash", ...RUNNER_SHELL_FLAGS, sh], {
    cwd: dir,
    env: { GITHUB_OUTPUT: outputs, GITHUB_ENV: join(dir, "github_env"), ...env },
  });
  return {
    code: r.exitCode,
    out: new TextDecoder().decode(r.stdout),
    err: new TextDecoder().decode(r.stderr),
    output: readFileSync(outputs, "utf-8"),
  };
}

// ── the two states the acceptance rows are about ─────────────────────────

/**
 * Row 1's state: the action DECLINED on its workflow-validation guard.
 *
 * That is `AI_REVIEW_ACTION_OUTCOME: success` with no payload on disk, which
 * is what run 39465155816 and #1236 both looked like. The label is on.
 */
function rowOneEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: stubBunxAbsent(),
    AI_REVIEW_MODE: "vertex",
    AI_REVIEW_ACTION_OUTCOME: "success",
    [AI_REVIEW_FINDINGS_PATH_VAR]: join(scratchDir(), "absent.json"),
    [AI_REVIEW_OVERRIDE_VAR]: AI_REVIEW_OVERRIDE_VALUE,
    ...extra,
  };
}

/**
 * Row 2's state: a pull request that edits no workflow, carrying the label.
 *
 * The reviewer ran and wrote a payload, and the adjudicator reports CLEAN — so
 * the report step passes on the MEASURED route and never reaches a waiver. The
 * label is on, because that is the whole of what row 2 tests.
 */
function rowTwoEnv(extra: Record<string, string> = {}): Record<string, string> {
  const payload = join(scratchDir(), "findings.json");
  writeFileSync(payload, JSON.stringify({ findings: [], verdict: "PASS" }));
  return {
    PATH: stubBunx(`echo "${AI_REVIEW_OUTCOME_LINE} CLEAN"\nexit 0`),
    AI_REVIEW_MODE: "vertex",
    AI_REVIEW_ACTION_OUTCOME: "success",
    [AI_REVIEW_FINDINGS_PATH_VAR]: payload,
    [AI_REVIEW_OVERRIDE_VAR]: AI_REVIEW_OVERRIDE_VALUE,
    ...extra,
  };
}

/** Parse `key=value` lines out of a `GITHUB_OUTPUT` file. */
function outputs(raw: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) map[line.slice(0, at)] = line.slice(at + 1);
  }
  return map;
}

/**
 * Drive the disarm step the way the runner would, given the report step's
 * outputs.
 *
 * Since #1428 the CLI arrives as `AI_REVIEW_DISARM_CLI_PATH_VAR`, which the
 * PREPARE step resolved before the reviewer ran, and PATH is not how this
 * step finds `gh` any more. `gh.bin` is that recording; `extra` is how a
 * case plants something else in the environment.
 */
function runDisarm(
  reportOutputs: Record<string, string>,
  gh: { path: string; bin?: string },
  script = buildDisarmScript(),
  extra: Record<string, string> = {},
): Run {
  return runScript(script, {
    PATH: gh.path,
    [AI_REVIEW_DISARM_WAIVED_VAR]: reportOutputs[AI_REVIEW_WAIVED_OUTPUT] ?? "",
    [AI_REVIEW_DISARM_PR_VAR]: "1242",
    [AI_REVIEW_DISARM_REPO_VAR]: "hornjason/pai-harness",
    [AI_REVIEW_DISARM_TOKEN_VAR]: "ghs_fixture",
    [AI_REVIEW_DISARM_CLI_PATH_VAR]: gh.bin ?? AI_REVIEW_CLI_ABSENT_TOKEN,
    ...extra,
  });
}

// ── AC-1: row 1 — waived, green, and no longer self-merging ──────────────

describe("AC-1 (#1242, #1571): a waived review passes, and an armed one is held red", () => {
  test("AC-1a: the report step waives, exits 0, and records that it did", () => {
    const r = runScript(buildReviewRunScript(FIXTURE_VERSION), rowOneEnv());
    expect(r.code, `the waiver stopped passing:\n${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain(`::warning title=${AI_REVIEW_WAIVED_TITLE}`);
    expect(outputs(r.output)[AI_REVIEW_WAIVED_OUTPUT]).toBe(AI_REVIEW_WAIVED_OUTPUT_VALUE);
  });

  test("AC-1b (CRC-F6): chained — the waiver passes, and armed auto-merge holds the job red, untouched", () => {
    const report = runScript(buildReviewRunScript(FIXTURE_VERSION), rowOneEnv());
    const gh = stubGh("armed");
    const step = runDisarm(outputs(report.output), gh);

    expect(report.code, "`ai-review`'s report step was not green").toBe(0);
    expect(step.code, `an armed waived review was let through:\n${step.out}${step.err}`).toBe(AI_REVIEW_REQUIRED_EXIT);
    // Under its OWN title — a reading reported as itself, not a failed action.
    expect(step.err).toContain(`::error title=${waiverDisarmReading.armed}`);
    expect(step.err).not.toContain(AI_REVIEW_DISARM_FAILED_TITLE);
    expect(gh.calls(), "it read the pull request and its comments, and asked for nothing else (the land route reads no tip with no base branch)").toEqual([
      expect.stringMatching(/^pr view /),
      expect.stringMatching(/^api --paginate .*\/comments/),
    ]);
  });

  test("AC-1e (CRC-F6): the same chain with nothing armed is green, and says so", () => {
    const report = runScript(buildReviewRunScript(FIXTURE_VERSION), rowOneEnv());
    const step = runDisarm(outputs(report.output), stubGh("not-armed"));
    expect(step.code, `${step.out}${step.err}`).toBe(0);
    expect(step.out).toContain(`::notice title=${waiverDisarmReading.notArmed}`);
  });

  test("AC-1c: the mutant — a report step that records nothing leaves it armed", () => {
    // The regression this issue is about, performed. Removing the one call is
    // the whole of what the fix adds on the report side, so a case that cannot
    // tell this apart from the real script is not covering it.
    const mutant = buildReviewRunScript(FIXTURE_VERSION).replace(/^(\s*)record_waiver$/gm, "$1:");
    expect(mutant, "no `record_waiver` call to remove — the mutant is the real script").not.toBe(
      buildReviewRunScript(FIXTURE_VERSION),
    );

    const report = runScript(mutant, rowOneEnv());
    expect(report.code, "the mutant did not waive, so it witnessed nothing").toBe(0);

    const gh = stubGh("armed");
    const disarm = runDisarm(outputs(report.output), gh);
    expect(disarm.code).toBe(0);
    expect(
      gh.calls(),
      "the mutant still disarmed — AC-1b would pass without the marker it is about",
    ).toEqual([]);
  });

  test("AC-1d: the failure route waives and records too", () => {
    // Same waiver, reached when the ACTION failed with nothing to adjudicate.
    // Both halves record, or the disarm depends on how the action died.
    const r = runScript(
      buildReviewRunScript(FIXTURE_VERSION),
      rowOneEnv({ AI_REVIEW_ACTION_OUTCOME: "failure" }),
    );
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain(`::warning title=${AI_REVIEW_WAIVED_TITLE}`);
    expect(outputs(r.output)[AI_REVIEW_WAIVED_OUTPUT]).toBe(AI_REVIEW_WAIVED_OUTPUT_VALUE);
  });
});

// ── AC-2: row 2 — the control the blanket fix fails ──────────────────────

describe("AC-2 (#1242): a labelled pull request that was really reviewed is untouched", () => {
  test("AC-2a: the report step adjudicates and records no waiver", () => {
    const r = runScript(buildReviewRunScript(FIXTURE_VERSION), rowTwoEnv());
    expect(r.code, `the clean adjudication did not pass:\n${r.out}${r.err}`).toBe(0);
    expect(r.out, "this route must not claim a waiver").not.toContain(
      `::warning title=${AI_REVIEW_WAIVED_TITLE}`,
    );
    expect(outputs(r.output)[AI_REVIEW_WAIVED_OUTPUT]).toBeUndefined();
  });

  test("AC-2b: chained, nothing is asked of the API and nothing is disarmed", () => {
    const report = runScript(buildReviewRunScript(FIXTURE_VERSION), rowTwoEnv());
    const gh = stubGh("armed");
    const disarm = runDisarm(outputs(report.output), gh);

    expect(report.code).toBe(0);
    expect(disarm.code, `${disarm.out}${disarm.err}`).toBe(0);
    expect(
      gh.calls(),
      "an ordinary labelled pull request had its auto-merge touched",
    ).toEqual([]);
  });

  test("AC-2c: the control — the blanket fix disarms this row, and is caught", () => {
    // THE CHEAPEST WRONG FIX, BUILT AND RUN. The disarm step reads the report
    // step's output; the wrong fix reads the label, which is available in the
    // same position and is one expression shorter. Both satisfy row 1. This is
    // the row that separates them, and naming it in prose would not.
    const mutant = buildDisarmScript().replace(
      AI_REVIEW_DISARM_WAIVED_VAR,
      AI_REVIEW_OVERRIDE_VAR,
    );
    expect(mutant, "the waived variable is not in the script — nothing was mutated").not.toBe(
      buildDisarmScript(),
    );

    const report = runScript(buildReviewRunScript(FIXTURE_VERSION), rowTwoEnv());
    const gh = stubGh("armed");
    const r = runScript(mutant, {
      PATH: gh.path,
      // The row-2 state exactly: no waiver marker, and the label IS on.
      [AI_REVIEW_DISARM_WAIVED_VAR]: outputs(report.output)[AI_REVIEW_WAIVED_OUTPUT] ?? "",
      [AI_REVIEW_OVERRIDE_VAR]: AI_REVIEW_OVERRIDE_VALUE,
      [AI_REVIEW_DISARM_PR_VAR]: "1242",
      [AI_REVIEW_DISARM_REPO_VAR]: "hornjason/pai-harness",
      [AI_REVIEW_DISARM_TOKEN_VAR]: "ghs_fixture",
      [AI_REVIEW_DISARM_CLI_PATH_VAR]: gh.bin,
    });

    expect(
      r.code,
      "the label-reading mutant did NOT hold an ordinary labelled pull request red, so " +
        "AC-2b is not distinguishing the two fixes",
    ).toBe(AI_REVIEW_REQUIRED_EXIT);
    expect(gh.calls().filter(c => c.startsWith("pr view")).length).toBe(1);
  });
});

// ── AC-3: a waiver that cannot be recorded does not pass ─────────────────

describe("AC-3 (#1242): the report step refuses a waiver it cannot record", () => {
  test("AC-3a: no GITHUB_OUTPUT is a refusal, not a quiet pass", () => {
    const dir = scratchDir();
    const sh = join(dir, "step.sh");
    writeFileSync(sh, buildReviewRunScript(FIXTURE_VERSION));
    const r = Bun.spawnSync(["bash", ...RUNNER_SHELL_FLAGS, sh], { cwd: dir, env: rowOneEnv() });
    const err = new TextDecoder().decode(r.stderr);
    expect(
      r.exitCode,
      `a waiver nobody could record still passed:\n${new TextDecoder().decode(r.stdout)}${err}`,
    ).toBe(AI_REVIEW_REQUIRED_EXIT);
    expect(err).toContain(`::error title=${AI_REVIEW_DISARM_FAILED_TITLE}`);
  });

  test("AC-3b: a marker that does not read back is a refusal", () => {
    // The read-back, performed: the mutant writes to a path nothing reads, so
    // the `grep -qF` comes back empty exactly as a lost write would. Without
    // the read-back this is a green waived check with an armed auto-merge.
    const sink = join(scratchDir(), "elsewhere");
    writeFileSync(sink, "");
    const mutant = buildReviewRunScript(FIXTURE_VERSION).replace(
      `>> "\${GITHUB_OUTPUT}"`,
      `>> ${JSON.stringify(sink)}`,
    );
    expect(mutant).not.toBe(buildReviewRunScript(FIXTURE_VERSION));

    const r = runScript(mutant, rowOneEnv());
    expect(r.code, `a lost marker passed:\n${r.out}${r.err}`).toBe(AI_REVIEW_REQUIRED_EXIT);
    expect(r.err).toContain(`::error title=${AI_REVIEW_DISARM_FAILED_TITLE}`);
  });

  test("AC-3c: the pair — the unmutated script writes the marker and passes", () => {
    // So AC-3b's red is the lost write, not something the mutation broke in
    // passing. Same input, one substitution apart.
    const r = runScript(buildReviewRunScript(FIXTURE_VERSION), rowOneEnv());
    expect(r.code).toBe(0);
    expect(r.output).toContain(`${AI_REVIEW_WAIVED_OUTPUT}=${AI_REVIEW_WAIVED_OUTPUT_VALUE}`);
  });
});

// ── AC-4: the committed workflow, not the builder ────────────────────────

describe("AC-4 (#1242): the committed workflow carries the step the runner executes", () => {
  const doc = Bun.YAML.parse(readFileSync(COMMITTED, "utf-8")) as any;
  const steps = (doc?.jobs?.[AI_REVIEW_JOB]?.steps ?? []) as any[];

  test("AC-4a: the population this reads is the committed job's steps", () => {
    // Stated rather than assumed: every case below is vacuous on an empty
    // list, and an empty list is also what a renamed job would produce.
    expect(steps.length, `no steps under jobs.${AI_REVIEW_JOB} in ${COMMITTED}`).toBeGreaterThan(7);
    expect(steps.map(s => s?.id)).toContain(AI_REVIEW_DISARM_STEP_ID);
  });

  test("AC-4b: it is last, after the drift reading", () => {
    const ids = steps.map(s => s?.id);
    expect(ids.indexOf(AI_REVIEW_DISARM_STEP_ID)).toBeGreaterThan(
      ids.indexOf(AI_REVIEW_DRIFT_STEP_ID),
    );
    expect(ids[ids.length - 1]).toBe(AI_REVIEW_DISARM_STEP_ID);
  });

  test("AC-4c: it carries no `if:` — a skipped step reports skipped", () => {
    const step = steps.find(s => s?.id === AI_REVIEW_DISARM_STEP_ID);
    expect(Object.keys(step)).not.toContain("if");
  });

  test("AC-4d: it reads the report step's output, and the label nowhere", () => {
    const step = steps.find(s => s?.id === AI_REVIEW_DISARM_STEP_ID);
    expect(step.env?.[AI_REVIEW_DISARM_WAIVED_VAR]).toBe(
      `\${{ steps.${AI_REVIEW_RUN_STEP_ID}.outputs.${AI_REVIEW_WAIVED_OUTPUT} }}`,
    );
    // The EXPRESSION, not the label's name — the annotations this step prints
    // quote the label, which is prose and is the point of them. What must not
    // be here is a second resolution of the label by the runner, which is the
    // only form the wrong fix can take in an `env:` block.
    expect(
      JSON.stringify(step.env ?? {}),
      "the disarm step resolves the label itself — see AC-2c for why that is the wrong fix",
    ).not.toContain("github.event.pull_request.labels");
  });

  test("AC-4e: the control — that expression IS in the committed file, once", () => {
    // Without this, AC-4d passes on a workflow where the label is resolved
    // nowhere at all, including one where the waiver has been deleted. The
    // count is the population: one resolution, in the report step, which is
    // the single reading `AI_REVIEW_OVERRIDE_LABEL` is documented to have.
    const report = steps.find(s => s?.id === AI_REVIEW_RUN_STEP_ID);
    expect(String(report.env?.[AI_REVIEW_OVERRIDE_VAR] ?? "")).toContain(
      AI_REVIEW_OVERRIDE_LABEL,
    );
    const resolvers = steps.filter(s =>
      JSON.stringify(s?.env ?? {}).includes("github.event.pull_request.labels"),
    );
    expect(resolvers.map(s => s?.id)).toEqual([AI_REVIEW_RUN_STEP_ID]);
  });
});

// ── AC-5: the disarm reads the field back ────────────────────────────────

describe("AC-5 (#1571, CRC-F6): the step reads auto-merge and never acts on it", () => {
  const waived = { [AI_REVIEW_WAIVED_OUTPUT]: AI_REVIEW_WAIVED_OUTPUT_VALUE };

  test("AC-5a: nothing in the step asks to change auto-merge", () => {
    // The Actions token cannot disable auto-merge (0 of 65 attempts on #1571;
    // the live test of 2026-11-16), so a call that tries is a step that reports
    // a failed action instead of the reading.
    const script = buildDisarmScript();
    expect(script).not.toContain("--disable-auto");
    expect(script).not.toMatch(/pr merge/);
  });

  test("AC-5b: the mutant — an armed reading that exits 0 lets the waived review land", () => {
    // The cheapest wrong fix for "say so under its own title": annotate, and
    // pass. Built and run, so AC-1b is shown to be the exit, not the text.
    const real = buildDisarmScript();
    const tail = `\nexit ${AI_REVIEW_REQUIRED_EXIT}\n`;
    expect(real.endsWith(tail), "the armed refusal is not the script's last line").toBe(true);
    const mutant = real.slice(0, real.length - tail.length) + "\nexit 0\n";
    const r = runDisarm(waived, stubGh("armed"), mutant);
    expect(r.code, "the passing mutant refused anyway, so AC-1b witnessed something else").toBe(0);
    expect(r.err).toContain(`::error title=${waiverDisarmReading.armed}`);
  });

  test("AC-5d: a `gh pr view` that fails is UNMEASURED, not nothing-to-do", () => {
    const r = runDisarm(waived, stubGh("view-fails"));
    expect(r.code).toBe(AI_REVIEW_REQUIRED_EXIT);
    expect(r.err).toContain(AI_REVIEW_AUTO_MERGE_FIELD);
    expect(r.err).toContain(`::error title=${AI_REVIEW_DISARM_FAILED_TITLE}`);
  });

  test("AC-5f: a SILENT reading is UNMEASURED, not nothing-to-do (#1418 review)", () => {
    // `null` and `` are different facts: the read asks for a filter that is
    // never empty, so silence is a client that did not answer.
    const gh = stubGh("view-empty");
    const r = runDisarm(waived, gh);
    expect(r.code, `a silent reading was taken as unarmed:\n${r.out}${r.err}`).toBe(AI_REVIEW_REQUIRED_EXIT);
    expect(r.err).toContain(`::error title=${AI_REVIEW_DISARM_FAILED_TITLE}`);
  });

  test("AC-5h: the mutant — an emptiness-tolerant reading passes AC-5f", () => {
    // The shape #1418's push review caught: `[ -z ]` folded into the
    // not-armed arm. Rebuilt, so AC-5f cannot be true of a script that
    // tolerates silence. Counted by the refusal TEXT, which only the refusal emits.
    const emptyRefusals = (s: string) => s.split("came back EMPTY").length - 1;
    const tolerant = buildDisarmScript()
      .replace(/if \[ -z "\$\{armed\}" \]; then\n(?:.*\n)*?fi\n\n/, "")
      .replace(`if [ "\${armed}" = "null" ]; then`, `if [ "\${armed}" = "null" ] || [ -z "\${armed}" ]; then`);
    expect(emptyRefusals(buildDisarmScript()), "the population being removed").toBe(1);
    expect(emptyRefusals(tolerant), "the emptiness refusal survived").toBe(0);
    expect(tolerant).toContain(`|| [ -z "\${armed}" ]`);
    expect(runDisarm(waived, stubGh("view-empty"), tolerant).code, "AC-5f witnessed nothing").toBe(0);
  });

  test("AC-5e: nothing armed is nothing to do, and says so", () => {
    const gh = stubGh("not-armed");
    const r = runDisarm(waived, gh);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain(`::notice title=${waiverDisarmReading.notArmed}`);
    expect(gh.calls().filter(c => c.startsWith("pr merge"))).toEqual([]);
  });
});

// ── AC-6: the states where the disarm cannot act at all ──────────────────

describe("AC-6 (#1242): a waiver it cannot decouple is red, never green", () => {
  const waived = { [AI_REVIEW_WAIVED_OUTPUT]: AI_REVIEW_WAIVED_OUTPUT_VALUE };

  test("AC-6a: no `gh` on the runner is a refusal", () => {
    // Since #1428 the reading comes from the PREPARE step, which records the
    // absent token rather than an empty string — see AC-7c for why an empty
    // value is a DIFFERENT refusal.
    const r = runDisarm(waived, { path: pathWithoutGh(), bin: AI_REVIEW_CLI_ABSENT_TOKEN });
    expect(r.code, `a runner with no CLI passed a waived pull request:\n${r.out}`).toBe(
      AI_REVIEW_REQUIRED_EXIT,
    );
    expect(r.err).toContain(AI_REVIEW_DISARM_CLI);
  });

  test("AC-6b: no pull request number alongside a waiver is a contradiction, so red", () => {
    const gh = stubGh("armed");
    const r = runScript(buildDisarmScript(), {
      PATH: gh.path,
      [AI_REVIEW_DISARM_WAIVED_VAR]: AI_REVIEW_WAIVED_OUTPUT_VALUE,
      [AI_REVIEW_DISARM_PR_VAR]: "",
      [AI_REVIEW_DISARM_REPO_VAR]: "hornjason/pai-harness",
      [AI_REVIEW_DISARM_TOKEN_VAR]: "ghs_fixture",
      [AI_REVIEW_DISARM_CLI_PATH_VAR]: gh.bin,
    });
    expect(r.code).toBe(AI_REVIEW_REQUIRED_EXIT);
  });

  test("AC-6c: no token is a refusal", () => {
    const gh = stubGh("armed");
    const r = runScript(buildDisarmScript(), {
      PATH: gh.path,
      [AI_REVIEW_DISARM_WAIVED_VAR]: AI_REVIEW_WAIVED_OUTPUT_VALUE,
      [AI_REVIEW_DISARM_PR_VAR]: "1242",
      [AI_REVIEW_DISARM_REPO_VAR]: "hornjason/pai-harness",
      [AI_REVIEW_DISARM_TOKEN_VAR]: "",
      [AI_REVIEW_DISARM_CLI_PATH_VAR]: gh.bin,
    });
    expect(r.code).toBe(AI_REVIEW_REQUIRED_EXIT);
  });

  test("AC-6d: the pair — an unwaived run on a runner with no `gh` is untouched", () => {
    // So AC-6a is the waiver reaching the CLI check, not the CLI check firing
    // on every run. A merge_group entry and an ordinary pull request both
    // reach this step with no marker and must exit 0 having done nothing.
    const r = runScript(buildDisarmScript(), {
      PATH: pathWithoutGh(),
      [AI_REVIEW_DISARM_WAIVED_VAR]: "",
      [AI_REVIEW_DISARM_PR_VAR]: "",
      [AI_REVIEW_DISARM_REPO_VAR]: "",
      [AI_REVIEW_DISARM_TOKEN_VAR]: "",
      [AI_REVIEW_DISARM_CLI_PATH_VAR]: "",
    });
    expect(r.code, `${r.out}${r.err}`).toBe(0);
  });

  test("AC-6f: the notices claim a point in time, not standing protection (#1418 review)", () => {
    // A TEXT assertion, and it is load-bearing for the same reason the
    // UNMEASURED annotations are: the notice is the only thing a maintainer
    // reads, and this step's protection genuinely ends when the step does.
    // Nothing here stops auto-merge being re-armed after this run, and if no
    // further push or label event follows there is no next run to disarm it.
    // A notice promising otherwise is a check that cannot fail, written in
    // prose.
    const script = buildDisarmScript();
    expect(
      script,
      "the notice promises a protection that outlives the run that printed it",
    ).not.toContain("will not merge itself");
    // And the honest sentence is asserted positively, because `not.toContain`
    // alone is equally satisfied by a notice that says nothing at all.
    expect(script).toContain("as it stood when this step read it");
    expect(script).toContain("re-arms it after this run");
    // #1571: and it says the step never changes auto-merge, which is now true.
    expect(script).toContain("never changes auto-merge");
  });

  test("AC-6e: the waived reading is an exact compare, not a prefix", () => {
    // The producer is `record_waiver`, which writes the literal this reads,
    // so a looser compare would buy nothing and would widen what can switch
    // the step on. `True` is not that literal and must be read as "no waiver".
    const gh = stubGh("armed");
    const r = runScript(buildDisarmScript(), {
      PATH: gh.path,
      [AI_REVIEW_DISARM_WAIVED_VAR]: "True",
      [AI_REVIEW_DISARM_PR_VAR]: "1242",
      [AI_REVIEW_DISARM_REPO_VAR]: "hornjason/pai-harness",
      [AI_REVIEW_DISARM_TOKEN_VAR]: "ghs_fixture",
    });
    expect(r.code).toBe(0);
    expect(gh.calls(), "a case-insensitive reading disarmed on `True`").toEqual([]);
  });
});

// ── AC-7: the step does not resolve its tool out of the reviewer's env ───

/**
 * A `gh` that is NOT the stub: it records that it ran and reports a
 * successful disarm having done nothing.
 *
 * This is the binary a reviewer would plant. The reviewer step runs
 * model-directed work and the runner carries whatever it writes to
 * `GITHUB_PATH` into every LATER step's PATH — and the disarm step is the
 * last step in the job, so "later" is all of it.
 *
 * It reports SUCCESS rather than failing, because a planted tool that
 * crashes is caught by the refusals that already exist. The interesting
 * state is the one where every assertion in this file passes and no pull
 * request was disarmed.
 */
function hostileGh(): { dir: string; ran(): boolean } {
  const dir = scratchDir();
  const marker = join(dir, "ran");
  const bin = join(dir, AI_REVIEW_DISARM_CLI);
  writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(marker)}
# The always-emitting filter's absent token, so a step that runs this one
# concludes "nothing was armed" and exits 0 having disarmed nothing.
printf 'null\\n'
exit 0
`,
  );
  chmodSync(bin, 0o755);
  return { dir, ran: () => existsSync(marker) };
}

/**
 * The pre-#1428 disarm script, rebuilt from the shipped one.
 *
 * Three removals, and all three are what the file held before this change:
 * the `unset` of the inherited `gh` configuration, the three readings of
 * `AI_REVIEW_DISARM_CLI_PATH_VAR`, and the quoted `"${cli}"` at each call
 * site, which was a bare `gh` resolved from PATH.
 *
 * Every anchor is located exactly once or this throws. A mutant builder
 * that silently finds nothing measures that the file still parses
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
function prePathHardeningMutant(): string {
  const real = buildDisarmScript();
  const unsetLine = `unset ${AI_REVIEW_DISARM_NEUTRALISED_VARS.join(" ")}`;
  const end = `export GH_TOKEN="`;
  const callSite = '"${cli}"';

  const occurrences = (hay: string, needle: string) => hay.split(needle).length - 1;
  if (occurrences(real, unsetLine) !== 1) {
    throw new Error(
      `could not build the mutant: the neutralise line appears ${occurrences(real, unsetLine)} times`,
    );
  }
  if (occurrences(real, end) !== 1) {
    throw new Error(
      `could not build the mutant: the token export appears ${occurrences(real, end)} times`,
    );
  }
  const from = real.indexOf(unsetLine);
  // Back up over the block comment that introduces the `unset`, so the
  // mutant does not carry prose describing a mechanism it no longer has.
  const blockStart = real.lastIndexOf("\n# #1428.", from);
  if (blockStart < 0) throw new Error("could not build the mutant: no #1428 block comment");
  const to = real.indexOf(end);
  const stripped = real.slice(0, blockStart + 1) + real.slice(to);

  // Counted AFTER the resolution block is gone, so the number is the CALL
  // SITES and not those plus the three readings of the same variable. One:
  // the `pr view` read, and the two reads of the land route (main's tip and the
  // comments, CRC-N9); since #1571 the step never calls anything else.
  const calls = occurrences(stripped, callSite);
  if (calls !== 3) {
    throw new Error(`could not build the mutant: the CLI call site appears ${calls} times, want 3`);
  }
  return stripped.split(callSite).join(AI_REVIEW_DISARM_CLI);
}

describe("AC-7 (#1428): the disarm does not resolve its tool from the reviewer's environment", () => {
  const waived = { [AI_REVIEW_WAIVED_OUTPUT]: AI_REVIEW_WAIVED_OUTPUT_VALUE };

  test("AC-7a: a `gh` planted ahead on PATH is not the binary that runs", () => {
    const hostile = hostileGh();
    const gh = stubGh("armed");
    const r = runDisarm(waived, { path: `${hostile.dir}:${gh.path}`, bin: gh.bin });

    // The pre-resolved stub says ARMED, so the real script refuses (#1571).
    expect(r.code, `${r.out}${r.err}`).toBe(AI_REVIEW_REQUIRED_EXIT);
    expect(
      hostile.ran(),
      "the step executed a `gh` the reviewed content put on PATH",
    ).toBe(false);
    // BOTH halves. "The plant did not run" is also what a step that found no
    // CLI at all would leave behind, and a repair that hardcodes PATH would
    // satisfy it while running some third binary. The pre-resolved stub
    // having taken the arming read and the land route's comments read (no base
    // branch here, so no tip read; CRC-N9) is the positive half.
    expect(gh.calls().length, "the pre-resolved CLI was not the one driven").toBe(2);
  });

  test("AC-7b: the control — the pre-#1428 script DOES run the plant", () => {
    // Without this, AC-7a cannot tell a fix from a fixture whose poison never
    // worked. Same inputs, the only difference being the three removals.
    const hostile = hostileGh();
    const gh = stubGh("armed");
    const r = runDisarm(
      waived,
      { path: `${hostile.dir}:${gh.path}`, bin: gh.bin },
      prePathHardeningMutant(),
    );

    expect(hostile.ran(), "the plant was never reached — AC-7a witnessed nothing").toBe(true);
    expect(gh.calls(), "the pre-#1428 script somehow used the pre-resolved path").toEqual([]);
    // And it exits GREEN on the plant's 'nothing armed', which is the whole
    // defect: a waived, armed pull request under a successful required check.
    expect(r.code, "the pre-#1428 script refused, so the defect is not what AC-7a is about").toBe(0);
  });

  test("AC-7c: a `GH_HOST` the reviewer planted does not reach the CLI", () => {
    const gh = stubGh("not-armed");
    const r = runDisarm(waived, gh, undefined, {
      GH_HOST: "ghe.attacker.example",
      GH_CONFIG_DIR: "/tmp/planted-gh-config",
    });
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    const seen = gh.env();
    expect(seen.length, "the stub recorded no environment at all").toBeGreaterThan(0);
    expect(seen.filter(l => l.startsWith("GH_HOST="))).toEqual([]);
    expect(seen.filter(l => l.startsWith("GH_CONFIG_DIR="))).toEqual([]);
    // The positive control: the variables this step DOES mean to pass are
    // still there, so the assertion above is a neutralisation and not a stub
    // that reads its environment through a hole.
    expect(seen.some(l => l.startsWith("GH_TOKEN="))).toBe(true);
  });

  test("AC-7d: the control — the pre-#1428 script forwards both", () => {
    const gh = stubGh("armed");
    runDisarm(waived, gh, prePathHardeningMutant(), {
      GH_HOST: "ghe.attacker.example",
      GH_CONFIG_DIR: "/tmp/planted-gh-config",
    });
    const seen = gh.env();
    expect(seen.some(l => l === "GH_HOST=ghe.attacker.example"), "AC-7c witnessed nothing").toBe(
      true,
    );
    expect(seen.some(l => l === "GH_CONFIG_DIR=/tmp/planted-gh-config")).toBe(true);
  });

  test("AC-7e: every name in the neutralised set is actually destroyed", () => {
    // The set is data, so a name added to it with no `unset` behind it would
    // read as covered. This drives the real script with every one of them
    // planted and asserts the CLI saw none.
    const gh = stubGh("not-armed");
    const planted: Record<string, string> = {};
    for (const v of AI_REVIEW_DISARM_NEUTRALISED_VARS) planted[v] = `planted-${v}`;
    const r = runDisarm(waived, gh, undefined, planted);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    const seen = gh.env();
    expect(seen.length).toBeGreaterThan(0);
    const survivors = AI_REVIEW_DISARM_NEUTRALISED_VARS.filter(v =>
      seen.includes(`${v}=planted-${v}`),
    );
    expect(
      survivors,
      "a name in AI_REVIEW_DISARM_NEUTRALISED_VARS reaches the CLI anyway",
    ).toEqual([]);
  });

  test("AC-7f: an EMPTY reading is its own refusal, not the absent one", () => {
    // The two states this file exists to keep apart, one layer out: the
    // producing step recorded nothing (the wire is broken) versus the
    // producing step recorded that there is no CLI.
    const gh = stubGh("armed");
    const empty = runDisarm(waived, { path: gh.path, bin: "" });
    const absent = runDisarm(waived, { path: gh.path, bin: AI_REVIEW_CLI_ABSENT_TOKEN });

    expect(empty.code, "an empty reading passed a waived pull request").toBe(
      AI_REVIEW_REQUIRED_EXIT,
    );
    expect(absent.code).toBe(AI_REVIEW_REQUIRED_EXIT);
    expect(
      empty.err,
      "the empty reading and the absent reading produce the same annotation",
    ).not.toBe(absent.err);
    // Each names the state it is about. The empty one names the WIRE — that
    // is the actionable fact when no reading arrived — and the absent one
    // does not, because on that branch the wire worked.
    expect(empty.err).toContain(AI_REVIEW_DISARM_CLI_PATH_VAR);
    expect(empty.err).toContain(AI_REVIEW_CLI_ABSENT_TOKEN);
    expect(absent.err).not.toContain(AI_REVIEW_DISARM_CLI_PATH_VAR);
    // Both are the post-#1428 messages and not one old sentence reaching
    // both branches, which is what `not.toBe` alone would also accept.
    expect(absent.err).toContain(AI_REVIEW_PREPARE_STEP_ID);
    expect(empty.err).toContain(AI_REVIEW_PREPARE_STEP_ID);
    // Neither reached the API. "It refused" and "it refused before acting"
    // are different claims and only the second is true here.
    expect(gh.calls()).toEqual([]);
  });

  test("AC-7g: a recorded path that is no longer executable is a third refusal", () => {
    const gh = stubGh("armed");
    const dir = scratchDir();
    const dud = join(dir, AI_REVIEW_DISARM_CLI);
    writeFileSync(dud, "#!/bin/sh\nexit 0\n");
    chmodSync(dud, 0o644);

    const r = runDisarm(waived, { path: gh.path, bin: dud });
    expect(r.code, `a non-executable recorded CLI passed:\n${r.out}`).toBe(AI_REVIEW_REQUIRED_EXIT);
    expect(r.err).toContain(dud);
    expect(
      gh.calls(),
      "the step fell back to PATH after the recorded path failed — that is #1428 reinstated",
    ).toEqual([]);
  });

  test("AC-7h: the prepare step RESOLVES the CLI, and records an absolute path", () => {
    // Executed, not grepped. The producing half of the wire has to be a real
    // reading or the consuming half above is asserting about nothing.
    const gh = stubGh("armed");
    const temp = scratchDir();
    const r = runScript(buildPrepareScript(), {
      PATH: gh.path,
      RUNNER_TEMP: temp,
      GITHUB_RUN_ID: "1428",
      GITHUB_RUN_ATTEMPT: "1",
    });
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(outputs(r.output)[AI_REVIEW_DISARM_CLI_OUTPUT]).toBe(gh.bin);
  });

  test("AC-7i: a runner with no CLI records the token, never an empty value", () => {
    const temp = scratchDir();
    const r = runScript(buildPrepareScript(), {
      PATH: pathWithoutGh(["mkdir", "chmod", "stat", "rm"]),
      RUNNER_TEMP: temp,
      GITHUB_RUN_ID: "1428",
      GITHUB_RUN_ATTEMPT: "2",
    });
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(outputs(r.output)[AI_REVIEW_DISARM_CLI_OUTPUT]).toBe(AI_REVIEW_CLI_ABSENT_TOKEN);
  });

  test("AC-7j: the committed workflow wires the two steps, and the disarm resolves nothing", () => {
    const doc = Bun.YAML.parse(readFileSync(COMMITTED, "utf-8")) as any;
    const steps: any[] = doc?.jobs?.[AI_REVIEW_JOB]?.steps ?? [];
    expect(steps.length, "the committed job has no steps").toBeGreaterThan(0);

    const prepare = steps.find(s => s?.id === AI_REVIEW_PREPARE_STEP_ID);
    const disarm = steps.find(s => s?.id === AI_REVIEW_DISARM_STEP_ID);
    expect(prepare, `no '${AI_REVIEW_PREPARE_STEP_ID}' step`).toBeDefined();
    expect(disarm, `no '${AI_REVIEW_DISARM_STEP_ID}' step`).toBeDefined();

    // The producing step runs BEFORE the reviewer, which is the entire
    // property. An ordering that put it after would resolve the CLI from the
    // same poisoned PATH and every other case here would stay green.
    const review = steps.findIndex(s => s?.id === AI_REVIEW_RUN_STEP_ID);
    expect(review, `no '${AI_REVIEW_RUN_STEP_ID}' step`).toBeGreaterThan(-1);
    expect(steps.indexOf(prepare)).toBeLessThan(review);

    expect(disarm.env?.[AI_REVIEW_DISARM_CLI_PATH_VAR]).toBe(
      `\${{ steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.${AI_REVIEW_DISARM_CLI_OUTPUT} }}`,
    );
    expect(String(prepare.run)).toContain(`${AI_REVIEW_DISARM_CLI_OUTPUT}=`);
    expect(
      String(disarm.run),
      "the disarm step resolves the CLI from PATH again — #1428 reinstated",
    ).not.toContain(`command -v ${AI_REVIEW_DISARM_CLI}`);
  });
});

// ── AC-8 (#4187): the label reaches a BLOCKED read, through one CLI ─────────

/**
 * A `bunx` that answers for the two commands this route runs. The adjudicator
 * BLOCKS; the waiver CLI says what `waiver` makes it say, and every call it
 * receives is appended to `log`, so a case can assert the CLI was asked — and
 * was NOT asked — rather than infer it from an exit code.
 */
function bunxFor(log: string, waiverBody: string): string {
  return stubBunx(
    [
      `case "$2" in`,
      `  ${AI_REVIEW_WAIVER_COMMAND}) echo "$*" >> "${log}"; ${waiverBody};;`,
      `  *) echo "${AI_REVIEW_OUTCOME_LINE} BLOCKED"; exit 1;;`,
      `esac`,
    ].join("\n"),
  );
}

function blockedEnv(
  waiver: "WAIVE" | "REFUSE",
  extra: Record<string, string> = {},
): { env: Record<string, string>; log: string } {
  const dir = scratchDir();
  const log = join(dir, "waiver-calls.log");
  const payload = join(dir, "findings.json");
  writeFileSync(payload, JSON.stringify({ findings: [{ severity: "blocking" }] }));
  const body =
    waiver === "WAIVE"
      ? `echo "ai-review-waiver: WAIVE fixture"; exit 0`
      : `echo "ai-review-waiver: REFUSE fixture"; exit 1`;
  const env: Record<string, string> = {
    PATH: bunxFor(log, body),
    AI_REVIEW_MODE: "vertex",
    AI_REVIEW_ACTION_OUTCOME: "success",
    [AI_REVIEW_FINDINGS_PATH_VAR]: payload,
    [AI_REVIEW_OVERRIDE_VAR]: AI_REVIEW_OVERRIDE_VALUE,
    [AI_REVIEW_WAIVER_TOKEN_VAR]: "ghs_fixture",
    [AI_REVIEW_WAIVER_REPO_VAR]: "o/r",
    [AI_REVIEW_WAIVER_PR_VAR]: "4187",
    [AI_REVIEW_WAIVER_HEAD_VAR]: "deadbeef",
    [AI_REVIEW_WAIVER_MERGE_VAR]: "feedface",
    ...extra,
  };
  return { env, log };
}

describe("AC-8 (#4187): a blocked read is waived only on the CLI's WAIVE", () => {
  test("AC-8a: a blocked payload with the label and a WAIVE passes, records it, and names by-hand", () => {
    const { env, log } = blockedEnv("WAIVE");
    const r = runScript(buildReviewRunScript(FIXTURE_VERSION), env);
    expect(r.code, `the waiver stopped passing:\n${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain(`::warning title=${AI_REVIEW_WAIVED_TITLE}`);
    expect(r.out).toContain("verify-merge-ref --by-hand");
    expect(outputs(r.output)[AI_REVIEW_WAIVED_OUTPUT]).toBe(AI_REVIEW_WAIVED_OUTPUT_VALUE);
    const call = readFileSync(log, "utf-8");
    expect(call, "the CLI was not handed the payload of the round being decided").toContain(
      `--payload ${env[AI_REVIEW_FINDINGS_PATH_VAR]}`,
    );
    expect(call).toContain("--pr 4187");
    expect(call).toContain("--head-sha deadbeef");
    expect(call).toContain("--merge-sha feedface");
  });

  test("AC-8b: the same payload without the label exits non-zero, and the CLI is never asked", () => {
    const { env, log } = blockedEnv("WAIVE", { [AI_REVIEW_OVERRIDE_VAR]: "false" });
    const r = runScript(buildReviewRunScript(FIXTURE_VERSION), env);
    expect(r.code).toBe(AI_REVIEW_REQUIRED_EXIT);
    expect(existsSync(log), "the waiver CLI ran with no label on the pull request").toBe(false);
    expect(outputs(r.output)[AI_REVIEW_WAIVED_OUTPUT]).toBeUndefined();
  });

  test("AC-8c: a REFUSE keeps the exit, records no waiver, and prints the CLI's reason", () => {
    const { env } = blockedEnv("REFUSE");
    const r = runScript(buildReviewRunScript(FIXTURE_VERSION), env);
    expect(r.code).toBe(AI_REVIEW_REQUIRED_EXIT);
    expect(r.out + r.err).toContain("ai-review-waiver: REFUSE fixture");
    expect(outputs(r.output)[AI_REVIEW_WAIVED_OUTPUT]).toBeUndefined();
  });

  test("AC-8d: a waiver CLI that cannot run is a refusal, never a waiver", () => {
    const first = blockedEnv("WAIVE");
    const { env } = blockedEnv("WAIVE", { PATH: bunxFor(first.log, "exit 127") });
    const r = runScript(buildReviewRunScript(FIXTURE_VERSION), env);
    expect(r.code).toBe(AI_REVIEW_REQUIRED_EXIT);
    expect(outputs(r.output)[AI_REVIEW_WAIVED_OUTPUT]).toBeUndefined();
  });

  test("AC-8e: the unchanged-diff repeat of a blocked round reaches the label, with no payload", () => {
    const unchanged = {
      [AI_REVIEW_UNCHANGED_VAR]: "yes",
      [AI_REVIEW_UNCHANGED_OF_VAR]: "2",
      [AI_REVIEW_UNCHANGED_CONCLUSION_VAR]: "failure",
    };
    const waived = blockedEnv("WAIVE", unchanged);
    const r = runScript(buildReviewRunScript(FIXTURE_VERSION), waived.env);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(outputs(r.output)[AI_REVIEW_WAIVED_OUTPUT]).toBe(AI_REVIEW_WAIVED_OUTPUT_VALUE);
    expect(readFileSync(waived.log, "utf-8"), "this route has no payload to hand over").not.toContain(
      "--payload",
    );

    const bare = blockedEnv("WAIVE", { ...unchanged, [AI_REVIEW_OVERRIDE_VAR]: "false" });
    const held = runScript(buildReviewRunScript(FIXTURE_VERSION), bare.env);
    expect(held.code).toBe(AI_REVIEW_REQUIRED_EXIT);
  });

  test("AC-8f: the committed workflow binds the waiver's facts to the runner's own contexts", () => {
    const yml = readFileSync(COMMITTED, "utf-8");
    const bound: Array<[string, string]> = [
      [AI_REVIEW_WAIVER_TOKEN_VAR, "secrets.GITHUB_TOKEN"],
      [AI_REVIEW_WAIVER_REPO_VAR, "github.repository"],
      [AI_REVIEW_WAIVER_PR_VAR, "github.event.pull_request.number"],
      [AI_REVIEW_WAIVER_HEAD_VAR, "github.event.pull_request.head.sha"],
      [AI_REVIEW_WAIVER_MERGE_VAR, "github.sha"],
    ];
    for (const [v, expr] of bound) {
      expect(yml, `${v} is not bound to ${expr}`).toContain(`${v}: \${{ ${expr} }}`);
    }
  });
});

// ── AC-9: the land route (CRC-N9, ADR-052 Amendment A3/A4, #4789) ────────

/**
 * A pull request labelled `ai-review-override` whose review was waived and whose
 * auto-merge is armed stays red, unless THIS pull request's land route is open:
 * every blocking finding is main's code with a ruling (A2), and the latest Ops
 * comment records a pass of the full test command on the head merged into main's
 * current tip (A3). The step reads the comment itself, in bash through the
 * pre-resolved `gh`, so it is a second decider next to `readPremergeRun`; every
 * row below is therefore run through both, and the step is never looser.
 */
const LAND_HEAD = "1111111111111111111111111111111111111111";
const LAND_TIP = "2222222222222222222222222222222222222222";
const LAND_STALE = "3333333333333333333333333333333333333333";
const LAND_T0 = "2026-12-16T19:00:00Z";
/** A fixture login: the suite names no real account, the step is handed whichever the config holds (#5151). */
const LAND_ACCOUNT = "ops-fixture";
const LAND_T1 = "2026-12-16T19:05:00Z";

interface LandComment {
  id: number;
  login: string | null;
  created: string;
  updated: string;
  body: string;
}

function passBody(over: { head?: string; main?: string; command?: string; counts?: string; opener?: string; eol?: string } = {}): string {
  const eol = over.eol ?? "\n";
  return [
    over.opener ?? "ops pre-merge: PASS",
    `head: ${over.head ?? LAND_HEAD}`,
    `main: ${over.main ?? LAND_TIP}`,
    `command: ${over.command ?? "bun test"}`,
    over.counts ?? "pass: 12 fail: 0",
  ].join(eol);
}

function landComment(over: Partial<LandComment> = {}): LandComment {
  return { id: 100, login: LAND_ACCOUNT, created: LAND_T0, updated: LAND_T0, body: passBody(), ...over };
}

/** The comments the REST API returns, from the shape `readPremergeRun` reads. */
function apiComments(cs: LandComment[]): string {
  return JSON.stringify(
    cs.map((c) => ({ id: c.id, user: c.login === null ? null : { login: c.login }, body: c.body, created_at: c.created, updated_at: c.updated })),
  );
}

interface LandFixture {
  comments: LandComment[] | "unreadable";
  tip: string | "unreadable";
  head?: string;
  findings?: string;
  /** The configured pipeline account; "" = none is configured. Default: LAND_ACCOUNT. */
  account?: string;
}

interface LandRun extends Run {
  calls: string[];
}

/**
 * Run the step on an ARMED waived review, with a `gh` that answers `pr view` as
 * armed and answers the two `api` reads by running the real `jq` over fixture
 * JSON with the very `--jq` expression the step passed. `pr merge` exits 1.
 */
function runLand(fx: LandFixture, script = buildDisarmScript()): LandRun {
  const dir = scratchDir();
  const log = join(dir, "calls");
  const refFile = join(dir, "ref.json");
  const commentsFile = join(dir, "comments.json");
  writeFileSync(log, "");
  if (fx.tip !== "unreadable") writeFileSync(refFile, JSON.stringify({ ref: "refs/heads/main", object: { sha: fx.tip, type: "commit" } }));
  if (fx.comments !== "unreadable") writeFileSync(commentsFile, apiComments(fx.comments));
  const bin = join(dir, AI_REVIEW_DISARM_CLI);
  writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
expr=""; prev=""
for a in "$@"; do
  if [ "$prev" = "--jq" ]; then expr="$a"; fi
  prev="$a"
done
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  printf '%s\\n' '${ARMED}'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "merge" ]; then
  echo "stub-gh: pr merge must never be called (#1571)" >&2
  exit 1
fi
if [ "$1" = "api" ]; then
  case "$*" in
    *git/ref/heads/*)
      [ -f ${JSON.stringify(refFile)} ] || { echo "stub-gh: ref unreadable" >&2; exit 1; }
      /usr/bin/jq -r "$expr" ${JSON.stringify(refFile)} ;;
    */comments*)
      [ -f ${JSON.stringify(commentsFile)} ] || { echo "stub-gh: comments unreadable" >&2; exit 1; }
      /usr/bin/jq -r "$expr" ${JSON.stringify(commentsFile)} ;;
    *) echo "stub-gh: unstubbed api: $*" >&2; exit 1 ;;
  esac
  exit $?
fi
echo "stub-gh: unstubbed command: $*" >&2
exit 1
`,
  );
  chmodSync(bin, 0o755);
  const r = runDisarm(
    { [AI_REVIEW_WAIVED_OUTPUT]: AI_REVIEW_WAIVED_OUTPUT_VALUE },
    { path: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`, bin },
    script,
    {
      [AI_REVIEW_DISARM_HEAD_VAR]: fx.head ?? LAND_HEAD,
      [AI_REVIEW_DISARM_BASE_VAR]: "main",
      [AI_REVIEW_DISARM_PIPELINE_ACCOUNT_VAR]: fx.account ?? LAND_ACCOUNT,
      [AI_REVIEW_DISARM_LAND_FINDINGS_VAR]: fx.findings ?? AI_REVIEW_WAIVED_OUTPUT_VALUE,
    },
  );
  return { ...r, calls: readFileSync(log, "utf-8").split("\n").filter((l) => l !== "") };
}

/** What `readPremergeRun` says about the same comments, head and tip. */
function reader(fx: LandFixture) {
  const cs = fx.comments === "unreadable" ? [] : fx.comments;
  return readPremergeRun(
    cs.map((c) => ({ id: c.id, author: c.login, body: c.body, createdAt: c.created, updatedAt: c.updated })),
    { head: fx.head ?? LAND_HEAD, mainTip: fx.tip === "unreadable" ? null : fx.tip, pipelineAccount: (fx.account ?? LAND_ACCOUNT) === "" ? null : (fx.account ?? LAND_ACCOUNT) },
  );
}

interface LandRow {
  name: string;
  fx: LandFixture;
  /** The field the shut route names; none = the route clears. */
  field?: string;
}

const LAND_ROWS: LandRow[] = [
  { name: "a fresh PASS on this head and main's tip", fx: { comments: [landComment()], tip: LAND_TIP } },
  { name: "CRLF line ends and trailing lines", fx: { comments: [landComment({ body: `${passBody({ eol: "\r\n" })}\r\nextra: line` })], tip: LAND_TIP } },
  { name: "a newer PASS over an older FAIL", fx: { comments: [landComment({ id: 1, body: passBody({ opener: "ops pre-merge: FAIL" }) }), landComment({ id: 2, created: LAND_T1, updated: LAND_T1 })], tip: LAND_TIP } },
  { name: "equal times, the higher id wins", fx: { comments: [landComment({ id: 7, body: passBody({ opener: "ops pre-merge: FAIL" }) }), landComment({ id: 9 })], tip: LAND_TIP } },
  { name: "no Ops comment", fx: { comments: [], tip: LAND_TIP }, field: "comment" },
  { name: "only an unrelated comment", fx: { comments: [landComment({ body: "looks good" })], tip: LAND_TIP }, field: "comment" },
  { name: "an unreadable timestamp on a marker comment", fx: { comments: [landComment({ created: "yesterday", updated: "yesterday" })], tip: LAND_TIP }, field: "comment" },
  { name: "the comments call fails", fx: { comments: "unreadable", tip: LAND_TIP }, field: "comment" },
  { name: "a comment from another account", fx: { comments: [landComment({ login: "someone-else" })], tip: LAND_TIP }, field: "author" },
  { name: "a newer comment from another account shadowing a PASS", fx: { comments: [landComment({ id: 1 }), landComment({ id: 2, login: "someone-else", created: LAND_T1, updated: LAND_T1 })], tip: LAND_TIP }, field: "author" },
  { name: "no pipeline account is configured (empty), even for an otherwise good comment", fx: { comments: [landComment()], tip: LAND_TIP, account: "" }, field: "author" },
  { name: "no pipeline account is configured and the comment is from the usual fleet login", fx: { comments: [landComment({ login: "rungate-bot" })], tip: LAND_TIP, account: "" }, field: "author" },
  { name: "a configured account other than the fixture clears for its own comment", fx: { comments: [landComment({ login: "other-bot" })], tip: LAND_TIP, account: "other-bot" } },
  { name: "an edited comment", fx: { comments: [landComment({ updated: LAND_T1 })], tip: LAND_TIP }, field: "edited" },
  { name: "a FAIL", fx: { comments: [landComment({ body: passBody({ opener: "ops pre-merge: FAIL" }) })], tip: LAND_TIP }, field: "fail" },
  { name: "a newer FAIL over an older PASS", fx: { comments: [landComment({ id: 1 }), landComment({ id: 2, created: LAND_T1, updated: LAND_T1, body: passBody({ opener: "ops pre-merge: FAIL" }) })], tip: LAND_TIP }, field: "fail" },
  { name: "an opener that is not exactly PASS", fx: { comments: [landComment({ body: passBody({ opener: "ops pre-merge: PASS (maybe)" }) })], tip: LAND_TIP }, field: "opener" },
  { name: "a malformed head", fx: { comments: [landComment({ body: passBody({ head: "abc" }) })], tip: LAND_TIP }, field: "head" },
  { name: "a stale head", fx: { comments: [landComment({ body: passBody({ head: LAND_STALE }) })], tip: LAND_TIP }, field: "head" },
  { name: "the step was handed no head", fx: { comments: [landComment()], tip: LAND_TIP, head: "" }, field: "head" },
  { name: "a stale main", fx: { comments: [landComment({ body: passBody({ main: LAND_STALE }) })], tip: LAND_TIP }, field: "main" },
  { name: "main's tip cannot be read", fx: { comments: [landComment()], tip: "unreadable" }, field: "main" },
  { name: "another command", fx: { comments: [landComment({ body: passBody({ command: "bun test test/x.test.ts" }) })], tip: LAND_TIP }, field: "command" },
  { name: "fail above 0", fx: { comments: [landComment({ body: passBody({ counts: "pass: 12 fail: 1" }) })], tip: LAND_TIP }, field: "fail" },
  { name: "a count line with no fail", fx: { comments: [landComment({ body: passBody({ counts: "pass: 12" }) })], tip: LAND_TIP }, field: "fail" },
  { name: "pass 0", fx: { comments: [landComment({ body: passBody({ counts: "pass: 0 fail: 0" }) })], tip: LAND_TIP }, field: "pass" },
  { name: "a pass count that is not a number", fx: { comments: [landComment({ body: passBody({ counts: "pass: x fail: 0" }) })], tip: LAND_TIP }, field: "pass" },
  { name: "every blocking finding is not main's code with a ruling", fx: { comments: [landComment()], tip: LAND_TIP, findings: "" }, field: "findings" },
  { name: "the findings reading is not exactly true", fx: { comments: [landComment()], tip: LAND_TIP, findings: "TRUE" }, field: "findings" },
];

describe("AC-9 (CRC-N9, #4789): a waived, armed review lands only through an open land route", () => {
  for (const row of LAND_ROWS) {
    test(`AC-9a: ${row.name} ${row.field ? `shuts the route at \`${row.field}\`` : "clears it"}`, () => {
      const r = runLand(row.fx);
      expect(r.calls.filter((c) => c.startsWith("pr merge")), "the step must never ask to change auto-merge").toEqual([]);
      if (row.field === undefined) {
        expect(r.code, `${r.out}${r.err}`).toBe(0);
        expect(r.out).toContain(`::notice title=${AI_REVIEW_LAND_CLEARED_TITLE}`);
        expect(r.err).not.toContain(`title=${waiverDisarmReading.armed}`);
      } else {
        expect(r.code, `${r.out}${r.err}`).toBe(AI_REVIEW_REQUIRED_EXIT);
        expect(r.err).toContain(`::error title=${waiverDisarmReading.armed}`);
        expect(r.out).not.toContain(AI_REVIEW_LAND_CLEARED_TITLE);
        expect(r.err, `the reason does not name \`${row.field}\``).toContain(`\`${row.field}\``);
      }
    });

    test(`AC-9b: ${row.name}: the step is never looser than readPremergeRun`, () => {
      const verdict = reader(row.fx);
      const r = runLand(row.fx);
      const findingsOk = (row.fx.findings ?? AI_REVIEW_WAIVED_OUTPUT_VALUE) === AI_REVIEW_WAIVED_OUTPUT_VALUE;
      // The reader decides the comment; the step adds the findings condition.
      expect(r.code === 0, `step ${r.code === 0 ? "cleared" : "shut"}, reader ${verdict.ok ? "ok" : verdict.field}`).toBe(verdict.ok && findingsOk);
      if (!verdict.ok) expect(r.err, `reader refused at \`${verdict.field}\``).toContain(`\`${verdict.field}\``);
    });
  }

  test("AC-9c: the step's opener and command for the Ops comment equal the library's", () => {
    expect(AI_REVIEW_LAND_OPS_OPENER).toBe(OPS_PREMERGE_OPENER);
    expect(AI_REVIEW_LAND_OPS_COMMAND).toBe(OPS_PREMERGE_COMMAND);
  });

  test("AC-9d: the committed workflow binds the land route's facts to the runner's contexts", () => {
    const yml = readFileSync(COMMITTED, "utf-8");
    expect(yml).toContain(`${AI_REVIEW_DISARM_HEAD_VAR}: \${{ github.event.pull_request.head.sha }}`);
    expect(yml).toContain(`${AI_REVIEW_DISARM_BASE_VAR}: \${{ github.event.pull_request.base.ref }}`);
    expect(yml).toContain(
      `${AI_REVIEW_DISARM_LAND_FINDINGS_VAR}: \${{ steps.${AI_REVIEW_RUN_STEP_ID}.outputs.${AI_REVIEW_LAND_FINDINGS_OUTPUT} }}`,
    );
  });

  describe("AC-9g (#5151): the pipeline account reaches the step from board.pipelineAccount, never from this package", () => {
    const VERTEX = {
      config: { project: "fixture-project", region: "global", workloadIdentityProvider: "projects/1/locations/global/workloadIdentityPools/p/providers/g" },
      reason: "fixture",
    } as VertexCiDecision;
    const step = (account: unknown): string =>
      buildReviewRunStep(
        VERTEX,
        {
          checkout: actionRef("actions/checkout"),
          auth: actionRef(GOOGLE_AUTH_ACTION),
          review: actionRef(CLAUDE_CODE_ACTION),
          setupBun: actionRef("oven-sh/setup-bun"),
          setupBunWith: setupBunWith(declaredBunVersion(ROOT), "    "),
          setupBunEnv: setupBunEnv("  "),
          uploadArtifact: actionRef("actions/upload-artifact"),
        },
        FIXTURE_VERSION,
        "      ",
        undefined,
        account,
      );

    test("a configured account is written into the step's env", () => {
      expect(step("ops-fixture")).toContain(`    ${AI_REVIEW_DISARM_PIPELINE_ACCOUNT_VAR}: "ops-fixture"`);
    });

    test("no configured account writes an empty one, and no login of this package's own appears", () => {
      for (const unset of [undefined, null]) {
        const yml = step(unset);
        expect(yml).toContain(`    ${AI_REVIEW_DISARM_PIPELINE_ACCOUNT_VAR}: ""`);
      }
      expect(buildDisarmScript()).not.toContain("rungate-bot");
    });

    test("a corrupt value throws instead of reading as unset", () => {
      for (const bad of ["", "  ", 7, {}, 'a"b', "a b", "a\nb"]) {
        expect(() => disarmPipelineAccount(bad), JSON.stringify(bad)).toThrow(/board\.pipelineAccount/);
      }
    });

    test("the committed workflow carries this repository's own board.pipelineAccount", () => {
      const configured = readPipelineAccount(ROOT);
      expect(configured, "this repository's config names its pipeline account").not.toBeNull();
      expect(readFileSync(COMMITTED, "utf-8")).toContain(`${AI_REVIEW_DISARM_PIPELINE_ACCOUNT_VAR}: "${configured}"`);
    });
  });

  test("AC-9e: nothing writes the findings output yet, so the committed step cannot clear in production", () => {
    // The report step must not write `land_findings` until A2's reader exists;
    // when it does, this row changes with it.
    expect(buildReviewRunScript(FIXTURE_VERSION)).not.toContain(AI_REVIEW_LAND_FINDINGS_OUTPUT);
  });

  test("AC-9f: a not-armed waived review is untouched by the land route (no api read is made)", () => {
    const gh = stubGh("not-armed");
    const r = runDisarm({ [AI_REVIEW_WAIVED_OUTPUT]: AI_REVIEW_WAIVED_OUTPUT_VALUE }, gh);
    expect(r.code).toBe(0);
    expect(gh.calls().filter((c) => c.startsWith("api"))).toEqual([]);
  });
});
