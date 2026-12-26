/**
 * #3585 — a push that leaves the pull request's own diff unchanged is not
 * reviewed again.
 *
 * Covers CRC-N2 (CODE-REVIEW-CONVERGENCE-SPEC.md): re-review reads only what
 * changed, and here nothing did. It does not complete CRC-N2.
 *
 * The fixture is real git: a base, a branch, and the merge ref a
 * `pull_request` checkout is, built twice — once on the base the branch was
 * reviewed against, once after the base moved. The diff the pull request
 * brings is byte-identical across the two. `curl` is a stub that answers the
 * ledger, the earlier run's conclusion and records what is written back.
 *
 *  - UD-1  base merged in, diff unchanged: unchanged=yes, the earlier round and its conclusion
 *  - UD-2  one changed line in the PR's files: unchanged=no (and the mutant without the comparison says yes)
 *  - UD-3  the push is written onto the round it repeats, by run id, once
 *  - UD-4  any other event, an unreadable conclusion, or an unmeasured round runs in full
 *  - UD-5  the round counter leaves the repeated pushes out; the real round is the Actions count less them
 *  - UD-6  no reviewer prompt on an unchanged diff, no spare run, no merge, no entry, no threads
 *  - UD-7  the check repeats the earlier conclusion under the title, red stays red
 *  - UD-8  the committed workflow carries the step before the count, and every consumer reads its output
 *  - UD-11 (#3693) a push that lands while the earlier round still runs waits for that round's ledger entry
 */

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AI_REVIEW_EARLIER_ROUND_WAITS,
  AI_REVIEW_JOB,
  AI_REVIEW_LEDGER_MARKER,
  AI_REVIEW_OVERRIDE_LABEL,
  AI_REVIEW_PROMPT_PATH_EXPRESSIONS,
  AI_REVIEW_REQUIRED_EXIT,
  AI_REVIEW_ROUNDS_STEP_ID,
  AI_REVIEW_NO_VERIFIER_NOTE,
  AI_REVIEW_OUTCOME_LINE,
  AI_REVIEW_SPLIT_REPLAY_MARKER,
  AI_REVIEW_SPLIT_REPLAY_VAR,
  AI_REVIEW_UNCHANGED_STEP_ID,
  buildMergeDraftsScript,
  buildPersistScript,
  buildPromptStepScript,
  buildRetryDecideScript,
  buildReviewRunScript,
  buildRoundsScript,
  buildThreadsScript,
  buildUnchangedScript,
  buildVerifierPrompt,
} from "../lib/scaffold/ai-review-step.ts";
import { carryKey } from "../lib/ai-review-rounds.ts";
import { AI_REVIEW_FINDING_FIELDS, AI_REVIEW_SEVERITIES, SPLIT_NO_VERIFIER_NOTE, threadBody } from "../lib/scaffold/ai-review-findings.ts";
import { commitFixture, configureFixtureIdentity, initFixtureRepo } from "./helpers/git-fixture.ts";

// Each case builds a real git repository with three merge refs.
setDefaultTimeout(60_000);

const WORKFLOW = join(import.meta.dir, "..", ".github", "workflows", "ai-review.yml");
const RUN_ID = "9001";
/** The release the generated step pins; any value does, the rig's `bunx` ignores it. */
const PINNED = "0.0.0-test";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();

interface Rig {
  dir: string;
  repo: string;
  bin: string;
  base0: string;
  base1: string;
  /** The merge ref built on the first base, with the branch's one change. */
  merge0: string;
  /** The merge ref built on the moved base, same change. */
  merge1: string;
  /** The merge ref built on the moved base, with one more changed line in the PR's file. */
  mergeChanged: string;
}

// One rig for the file: every git call here costs a second or more on a busy
// machine, and each case only checks out a different merge ref.
let cached: Rig | undefined;
afterAll(() => {
  if (cached) rmSync(cached.dir, { recursive: true, force: true });
});
function makeRig(): Rig {
  return (cached ??= buildRig());
}

function buildRig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-unchanged-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  initFixtureRepo(repo);
  configureFixtureIdentity(repo);
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(repo, "other.txt"), "x\n");
  commitFixture(repo, "base0");
  const base0 = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\n");
  commitFixture(repo, "the pull request's change");
  git(repo, "checkout", "-q", "-b", "feature-more", "feature");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\nfive\n");
  commitFixture(repo, "one more line");
  git(repo, "checkout", "-q", "main");
  const mergeOn = (base: string, head: string, name: string) => {
    git(repo, "checkout", "-q", "-B", name, base);
    git(repo, "merge", "-q", "--no-ff", "-m", name, head);
    return git(repo, "rev-parse", "HEAD");
  };
  const merge0 = mergeOn(base0, "feature", "merge0");
  git(repo, "checkout", "-q", "-B", "main", base0);
  writeFileSync(join(repo, "other.txt"), "y\n");
  commitFixture(repo, "base moves");
  const base1 = git(repo, "rev-parse", "HEAD");
  const merge1 = mergeOn(base1, "feature", "merge1");
  const mergeChanged = mergeOn(base1, "feature-more", "merge-changed");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
dir=${JSON.stringify(dir)}
printf '%s\\n' "$*" >> "$dir/curl-argv.txt"
case "$*" in
  *"-X PATCH"*) cat > "$dir/patch.json"; printf '{}' ;;
  *"/actions/workflows/"*"/runs?"*) all="$*"; st="\${all##*status=}"; st="\${st%%&*}"; [ -f "$dir/runs-$st.json" ] || exit 22; cat "$dir/runs-$st.json" ;;
  *"/actions/runs/"*"/attempts/"*) all="$*"; n="\${all##*/attempts/}"; n="\${n%% *}"; [ -f "$dir/attempt-$n-conclusion.txt" ] || exit 22; printf '{"conclusion":"%s"}' "$(cat "$dir/attempt-$n-conclusion.txt")" ;;
  *"/actions/runs/"*) [ -f "$dir/conclusion.txt" ] || exit 22; printf '{"conclusion":"%s"}' "$(cat "$dir/conclusion.txt")" ;;
  *"/issues/"*"/events"*) [ -f "$dir/events.json" ] || exit 22; cat "$dir/events.json" ;;
  *"/compare/"*) [ -f "$dir/compare.json" ] || exit 22; cat "$dir/compare.json" ;;
  *"/comments"*) [ -f "$dir/comments.json" ] || exit 22; cat "$dir/comments.json" ;;
  *"/graphql"*) [ -f "$dir/graphql.json" ] || exit 22; cat "$dir/graphql.json" ;;
  *"/issues/"[0-9]*) all="$*"; n="\${all##*/issues/}"; n="\${n%% *}"; [ -f "$dir/issue-$n.json" ] || exit 22; cat "$dir/issue-$n.json" ;;
  *) exit 22 ;;
esac
`,
  );
  chmodSync(join(bin, "curl"), 0o755);
  // #3693: the wait between looks at the runs list. The stub counts each wait and, when the
  // test left an `on-sleep.sh`, runs it: that is the earlier round finishing while this one waits.
  writeFileSync(
    join(bin, "sleep"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, "sleeps.txt"))}
[ -f ${JSON.stringify(join(dir, "on-sleep.sh"))} ] && bash ${JSON.stringify(join(dir, "on-sleep.sh"))}
exit 0
`,
  );
  chmodSync(join(bin, "sleep"), 0o755);
  // #4062: the replay runs the published reader. The rig runs this checkout's own
  // script in its place, with the arguments `bunx rungate@<v> ai-review-findings <payload>` carries.
  writeFileSync(
    join(bin, "bunx"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, "bunx-argv.txt"))}
shift 2
exec bun ${JSON.stringify(join(import.meta.dir, "..", "scripts", "ai-review-findings.ts"))} "$@"
`,
  );
  chmodSync(join(bin, "bunx"), 0o755);
  return { dir, repo, bin, base0, base1, merge0, merge1, mergeChanged };
}

/** The ledger comment: the real marker, the bot login, one fenced JSON block. */
function ledger(dir: string, rounds: unknown[], doc: "array" | "object" = "object") {
  const json = JSON.stringify(doc === "array" ? rounds : { rounds, truncated: 0 }, null, 2);
  const body = `${AI_REVIEW_LEDGER_MARKER}\n<details>\n<summary>AI review findings ledger</summary>\n\n\`\`\`json\n${json}\n\`\`\`\n</details>`;
  writeFileSync(
    join(dir, "comments.json"),
    JSON.stringify([{ id: 77, user: { type: "Bot", login: "github-actions[bot]" }, body }]),
  );
}

const run = (script: string, rig: Rig, env: Record<string, string>, cwd?: string) => {
  const out = join(rig.dir, `out-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(out, "");
  const sh = join(rig.dir, `s-${Math.random().toString(36).slice(2)}.sh`);
  writeFileSync(sh, script);
  const r = spawnSync("bash", ["-e", sh], {
    cwd: cwd ?? rig.repo,
    encoding: "utf8",
    env: { ...process.env, PATH: `${rig.bin}:${process.env.PATH}`, GITHUB_OUTPUT: out, ...env },
  });
  const outputs: Record<string, string> = {};
  for (const l of readFileSync(out, "utf8").split("\n")) {
    const i = l.indexOf("=");
    if (i > 0) outputs[l.slice(0, i)] = l.slice(i + 1);
  }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, outputs };
};

const decideEnv = (rig: Rig, builtOn: string, over: Record<string, string> = {}) => ({
  AI_REVIEW_EVENT: "pull_request",
  AI_REVIEW_EVENT_ACTION: "synchronize",
  AI_REVIEW_LEDGER_PR: "12",
  AI_REVIEW_LEDGER_TOKEN: "t",
  AI_REVIEW_LEDGER_REPO: "o/r",
  AI_REVIEW_LEDGER_API: "https://api.example.invalid",
  AI_REVIEW_BUILT_ON: builtOn,
  GITHUB_RUN_ID: RUN_ID,
  // #3693: no workflow identity unless a case gives one, so the runner this suite may itself run on cannot decide.
  GITHUB_WORKFLOW_REF: "",
  GITHUB_RUN_NUMBER: "",
  ...over,
});

/** Digest of the diff at `merge`, read the way the step reads it, with no ledger to compare to. */
function digestAt(rig: Rig, merge: string, builtOn: string): string {
  git(rig.repo, "checkout", "-q", merge);
  rmSync(join(rig.dir, "comments.json"), { force: true });
  const r = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, builtOn));
  return r.outputs.digest ?? "";
}

const entry = (digest: string | null, over: Record<string, unknown> = {}) => ({
  at: "2026-12-03T00:00:00Z",
  sha: "abc",
  run: "111",
  round: 1,
  verdict: "BLOCK",
  digest,
  findings: [],
  ...over,
});

describe("UD: the decide step", () => {
  test("UD-1/UD-2/UD-3: an unchanged diff is repeated from the ledger and recorded; a changed one is not", () => {
    const rig = makeRig();
    try {
      const d0 = digestAt(rig, rig.merge0, rig.base0);
      expect(d0).toMatch(/^[0-9a-f]{40}$/);
      ledger(rig.dir, [entry(d0)]);
      writeFileSync(join(rig.dir, "conclusion.txt"), "failure");

      // The base moved and was merged in: head B, same diff.
      git(rig.repo, "checkout", "-q", rig.merge1);
      const same = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1));
      expect(same.code).toBe(0);
      expect(same.outputs).toMatchObject({ unchanged: "yes", of_round: "1", conclusion: "failure", digest: d0, skipped: "0" });
      // UD-3: written onto round 1, as this run's id, in the same ledger comment.
      const patch = JSON.parse(readFileSync(join(rig.dir, "patch.json"), "utf8")) as { body: string };
      const doc = JSON.parse(patch.body.split("```json\n")[1]!.split("\n```")[0]!) as { rounds: any[] };
      expect(doc.rounds[0].unchanged).toEqual([RUN_ID]);
      expect(doc.rounds).toHaveLength(1);
      expect(patch.body.startsWith(AI_REVIEW_LEDGER_MARKER)).toBe(true);
      expect(readFileSync(join(rig.dir, "curl-argv.txt"), "utf8")).toContain("/issues/comments/77");

      // One changed line in the PR's own file: reviewed in full.
      rmSync(join(rig.dir, "patch.json"), { force: true });
      git(rig.repo, "checkout", "-q", rig.mergeChanged);
      const changed = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1));
      expect(changed.outputs.unchanged).toBe("no");
      expect(changed.outputs.digest).toMatch(/^[0-9a-f]{40}$/);
      expect(changed.outputs.digest).not.toBe(d0);
      expect(existsSync(join(rig.dir, "patch.json"))).toBe(false);

      // The mutant: without the digest comparison it reviews nothing at the changed head.
      const real = buildUnchangedScript(PINNED);
      const clause = "$last.digest == $d";
      expect(real.split(clause).length - 1).toBe(1);
      const mutant = real.replace(clause, "true");
      const m = run(mutant, rig, decideEnv(rig, rig.base1));
      expect(m.outputs.unchanged).toBe("yes");
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
    }
  });

  test("UD-3: a re-run of the same job is not counted twice", () => {
    const rig = makeRig();
    try {
      const d0 = digestAt(rig, rig.merge0, rig.base0);
      ledger(rig.dir, [entry(d0, { unchanged: [RUN_ID] })]);
      writeFileSync(join(rig.dir, "conclusion.txt"), "success");
      git(rig.repo, "checkout", "-q", rig.merge1);
      const r = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1));
      expect(r.outputs).toMatchObject({ unchanged: "yes", skipped: "1", conclusion: "success" });
      const patch = JSON.parse(readFileSync(join(rig.dir, "patch.json"), "utf8")) as { body: string };
      const doc = JSON.parse(patch.body.split("```json\n")[1]!.split("\n```")[0]!) as { rounds: any[] };
      expect(doc.rounds[0].unchanged).toEqual([RUN_ID]);
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
    }
  });

  test("UD-4: any other event, an unreadable conclusion or an unmeasured round runs in full", () => {
    const rig = makeRig();
    try {
      const d0 = digestAt(rig, rig.merge0, rig.base0);
      git(rig.repo, "checkout", "-q", rig.merge1);
      const readings: Array<[string, () => void, Record<string, string>]> = [
        ["opened", () => { ledger(rig.dir, [entry(d0)]); writeFileSync(join(rig.dir, "conclusion.txt"), "failure"); }, { AI_REVIEW_EVENT_ACTION: "opened" }],
        ["no conclusion readable", () => { ledger(rig.dir, [entry(d0)]); rmSync(join(rig.dir, "conclusion.txt"), { force: true }); }, {}],
        ["conclusion cancelled", () => { ledger(rig.dir, [entry(d0)]); writeFileSync(join(rig.dir, "conclusion.txt"), "cancelled"); }, {}],
        ["round recorded no verdict", () => { ledger(rig.dir, [entry(d0, { verdict: null })]); writeFileSync(join(rig.dir, "conclusion.txt"), "failure"); }, {}],
        ["red for a reason that is not a finding: the round's own verdict was PASS", () => { ledger(rig.dir, [entry(d0, { verdict: "PASS" })]); writeFileSync(join(rig.dir, "conclusion.txt"), "failure"); }, {}],
        ["round recorded no digest", () => { ledger(rig.dir, [entry(null)]); writeFileSync(join(rig.dir, "conclusion.txt"), "failure"); }, {}],
        ["ledger absent", () => { rmSync(join(rig.dir, "comments.json"), { force: true }); writeFileSync(join(rig.dir, "comments.json"), "[]"); }, {}],
        ["comments unreadable", () => { rmSync(join(rig.dir, "comments.json"), { force: true }); }, {}],
        ["not a pull request", () => { ledger(rig.dir, [entry(d0)]); writeFileSync(join(rig.dir, "conclusion.txt"), "failure"); }, { AI_REVIEW_EVENT: "merge_group", AI_REVIEW_LEDGER_PR: "" }],
        ["the last round is an older digest", () => { ledger(rig.dir, [entry(d0, { round: 1 }), entry("0".repeat(40), { round: 2, run: "222" })]); writeFileSync(join(rig.dir, "conclusion.txt"), "failure"); }, {}],
      ];
      for (const [name, plant, over] of readings) {
        rmSync(join(rig.dir, "patch.json"), { force: true });
        plant();
        const r = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, over));
        expect({ name, code: r.code, unchanged: r.outputs.unchanged }).toEqual({ name, code: 0, unchanged: "no" });
        expect({ name, patched: existsSync(join(rig.dir, "patch.json")) }).toEqual({ name, patched: false });
      }
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
    }
  });

  // #4312: a full re-run keeps its run id, so the ledger's last round names the run in
  // progress, and that run has no conclusion. The conclusion is the previous attempt's.
  test("UD-4b: a re-run of the round's own run reads the previous attempt's conclusion and replays", () => {
    const rig = makeRig();
    try {
      const d0 = digestAt(rig, rig.merge0, rig.base0);
      git(rig.repo, "checkout", "-q", rig.merge1);
      ledger(rig.dir, [entry(d0, { run: RUN_ID })]);
      // The run itself is in progress (the API answers 200 with a null conclusion); attempt 1 failed.
      writeFileSync(join(rig.dir, "conclusion.txt"), "");
      rmSync(join(rig.dir, "curl-argv.txt"), { force: true });
      writeFileSync(join(rig.dir, "attempt-1-conclusion.txt"), "failure");
      const env = decideEnv(rig, rig.base1, { GITHUB_RUN_ATTEMPT: "2" });
      const r = run(buildUnchangedScript(PINNED), rig, env);
      expect(r.stdout).not.toContain("no readable conclusion");
      expect(r.outputs).toMatchObject({ unchanged: "yes", of_round: "1", conclusion: "failure", digest: d0 });
      expect(readFileSync(join(rig.dir, "curl-argv.txt"), "utf8")).toContain(`/actions/runs/${RUN_ID}/attempts/1`);

      // The mutant: a step that reads the run itself, as main does, runs in full.
      const real = buildUnchangedScript(PINNED);
      const clause = "/attempts/@{prev_attempt}".replace("@{", "${");
      expect(real.split(clause).length - 1).toBe(1);
      const m = run(real.replace(clause, ""), rig, env);
      expect(m.outputs.unchanged).toBe("no");
      expect(m.stdout).toContain("has no readable conclusion (none), so this round runs in full");
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
      rmSync(join(rig.dir, "attempt-1-conclusion.txt"), { force: true });
    }
  });

  test("UD-4c: a re-run whose previous attempt cannot be read runs in full and names the attempt; a first attempt reads the run as before", () => {
    const rig = makeRig();
    try {
      const d0 = digestAt(rig, rig.merge0, rig.base0);
      git(rig.repo, "checkout", "-q", rig.merge1);
      ledger(rig.dir, [entry(d0, { run: RUN_ID })]);
      rmSync(join(rig.dir, "conclusion.txt"), { force: true });
      rmSync(join(rig.dir, "attempt-1-conclusion.txt"), { force: true });
      const unread = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, { GITHUB_RUN_ATTEMPT: "2" }));
      expect(unread.outputs.unchanged).toBe("no");
      expect(unread.stdout).toContain("round 1 (attempt 1)'s conclusion could not be read");

      // Attempt 1 with the run's own id: not a re-run, so today's reading of the run.
      writeFileSync(join(rig.dir, "attempt-1-conclusion.txt"), "failure");
      const first = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, { GITHUB_RUN_ATTEMPT: "1" }));
      expect(first.outputs.unchanged).toBe("no");
      expect(first.stdout).toContain("round 1's conclusion could not be read");
      // A last round that is another run's is read as before, whatever the attempt.
      ledger(rig.dir, [entry(d0)]);
      writeFileSync(join(rig.dir, "conclusion.txt"), "failure");
      const other = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, { GITHUB_RUN_ATTEMPT: "3" }));
      expect(other.outputs).toMatchObject({ unchanged: "yes", conclusion: "failure" });
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
      rmSync(join(rig.dir, "attempt-1-conclusion.txt"), { force: true });
    }
  });

  test("UD-5: a count that could not be read is empty and a ledger that is absent is zero", () => {
    const rig = makeRig();
    try {
      git(rig.repo, "checkout", "-q", rig.merge1);
      rmSync(join(rig.dir, "comments.json"), { force: true });
      expect(run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1)).outputs.skipped).toBe("");
      writeFileSync(join(rig.dir, "comments.json"), "[]");
      expect(run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1)).outputs.skipped).toBe("0");
      expect(run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, { AI_REVIEW_BUILT_ON: "" })).outputs.skipped).toBe("");
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
    }
  });

  test("UD-4: the digest is recorded even when nothing is compared, and the bare-array ledger is read", () => {
    const rig = makeRig();
    try {
      const d0 = digestAt(rig, rig.merge0, rig.base0);
      ledger(rig.dir, [entry(d0, { unchanged: ["1", "2"] })], "array");
      writeFileSync(join(rig.dir, "conclusion.txt"), "failure");
      git(rig.repo, "checkout", "-q", rig.merge1);
      const r = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, { AI_REVIEW_EVENT_ACTION: "reopened" }));
      expect(r.outputs).toMatchObject({ unchanged: "no", digest: d0, skipped: "2" });
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
    }
  });

  // #5221 (claim 5, R1): a label event on an unchanged head reuses the verdict, unless the label is the waiver.
  test("UD-10: a label event reuses the verdict for any label but the waiver, which is read in full", () => {
    const rig = makeRig();
    try {
      const d0 = digestAt(rig, rig.merge0, rig.base0);
      git(rig.repo, "checkout", "-q", rig.merge1);
      const readings: Array<[string, Record<string, string>, "yes" | "no"]> = [
        ["labeled, a triage label", { AI_REVIEW_EVENT_ACTION: "labeled", AI_REVIEW_EVENT_LABEL: "engine" }, "yes"],
        ["unlabeled, a triage label", { AI_REVIEW_EVENT_ACTION: "unlabeled", AI_REVIEW_EVENT_LABEL: "engine" }, "yes"],
        ["labeled with the waiver", { AI_REVIEW_EVENT_ACTION: "labeled", AI_REVIEW_EVENT_LABEL: AI_REVIEW_OVERRIDE_LABEL }, "no"],
        ["unlabeled with the waiver", { AI_REVIEW_EVENT_ACTION: "unlabeled", AI_REVIEW_EVENT_LABEL: AI_REVIEW_OVERRIDE_LABEL }, "no"],
        ["labeled with the waiver, upper-cased", { AI_REVIEW_EVENT_ACTION: "labeled", AI_REVIEW_EVENT_LABEL: AI_REVIEW_OVERRIDE_LABEL.toUpperCase() }, "no"],
        ["an action that is neither a push nor a label", { AI_REVIEW_EVENT_ACTION: "edited", AI_REVIEW_EVENT_LABEL: "engine" }, "no"],
      ];
      for (const [name, over, unchanged] of readings) {
        rmSync(join(rig.dir, "patch.json"), { force: true });
        ledger(rig.dir, [entry(d0)]);
        writeFileSync(join(rig.dir, "conclusion.txt"), "failure");
        const r = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, over));
        expect({ name, code: r.code, unchanged: r.outputs.unchanged }).toEqual({ name, code: 0, unchanged });
        if (unchanged === "yes") expect({ name, conclusion: r.outputs.conclusion }).toEqual({ name, conclusion: "failure" });
      }
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
    }
  });

  // #5221 review: a waived round's green is the waiver's; a label event must not carry it after the waiver left.
  test("UD-10b: a label event repeats a green only when the waiver was never applied and the history reads whole", () => {
    const rig = makeRig();
    try {
      const d0 = digestAt(rig, rig.merge0, rig.base0);
      git(rig.repo, "checkout", "-q", rig.merge1);
      const label = (name: string) => ({ event: "labeled", label: { name } });
      const readings: Array<[string, string | null, "yes" | "no"]> = [
        ["never waived", JSON.stringify([label("engine")]), "yes"],
        ["waived once, since removed", JSON.stringify([label("engine"), label(AI_REVIEW_OVERRIDE_LABEL)]), "no"],
        ["waived once under another casing, since removed", JSON.stringify([label(AI_REVIEW_OVERRIDE_LABEL.toUpperCase())]), "no"],
        ["history unreadable", null, "no"],
        ["history of 100 events is not whole", JSON.stringify(Array.from({ length: 100 }, () => label("engine"))), "no"],
      ];
      for (const [name, events, unchanged] of readings) {
        rmSync(join(rig.dir, "patch.json"), { force: true });
        rmSync(join(rig.dir, "events.json"), { force: true });
        if (events !== null) writeFileSync(join(rig.dir, "events.json"), events);
        ledger(rig.dir, [entry(d0)]);
        writeFileSync(join(rig.dir, "conclusion.txt"), "success");
        const r = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, { AI_REVIEW_EVENT_ACTION: "unlabeled", AI_REVIEW_EVENT_LABEL: "engine" }));
        expect({ name, code: r.code, unchanged: r.outputs.unchanged }).toEqual({ name, code: 0, unchanged });
      }
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
    }
  });

  // #3887: a blocked round whose finding names a file the base has since changed gets a fresh round.
  test("UD-9: a blocking finding's file changed on the base gets a fresh round; an untouched one still repeats", () => {
    const rig = makeRig();
    const finding = (file: string, severity = "high") => ({ severity, file, line: 1, summary: "s" });
    const compare = (...files: string[]) =>
      writeFileSync(join(rig.dir, "compare.json"), JSON.stringify({ files: files.map(filename => ({ filename })) }));
    const decide = (script = buildUnchangedScript(PINNED)) => {
      rmSync(join(rig.dir, "patch.json"), { force: true });
      git(rig.repo, "checkout", "-q", rig.merge1);
      return run(script, rig, decideEnv(rig, rig.base1));
    };
    try {
      const d0 = digestAt(rig, rig.merge0, rig.base0);
      writeFileSync(join(rig.dir, "conclusion.txt"), "failure");

      // The finding's file is in the base's change: not repeated, and nothing is recorded as a repeat.
      ledger(rig.dir, [entry(d0, { base: rig.base0, findings: [finding("other.txt")] })]);
      compare("other.txt");
      const moved = decide();
      expect(moved.outputs).toMatchObject({ unchanged: "no", digest: d0 });
      expect(moved.stdout).toContain("other.txt, which the base branch has changed");
      expect(existsSync(join(rig.dir, "patch.json"))).toBe(false);
      expect(readFileSync(join(rig.dir, "curl-argv.txt"), "utf8")).toContain(`/compare/${rig.base0}...${rig.base1}`);

      // The base changed some other file: the repeat stands.
      compare("elsewhere.txt");
      expect(decide().outputs.unchanged).toBe("yes");

      // The finding is advisory: the repeat stands.
      ledger(rig.dir, [entry(d0, { base: rig.base0, findings: [finding("other.txt", "low")] })]);
      compare("other.txt");
      expect(decide().outputs.unchanged).toBe("yes");

      // No base on the entry (written before #3887), or the files unreadable: the repeat stands.
      ledger(rig.dir, [entry(d0, { findings: [finding("other.txt")] })]);
      expect(decide().outputs.unchanged).toBe("yes");
      ledger(rig.dir, [entry(d0, { base: rig.base0, findings: [finding("other.txt")] })]);
      rmSync(join(rig.dir, "compare.json"), { force: true });
      expect(decide().outputs.unchanged).toBe("yes");

      // The mutant: without the early return the moved file is repeated like any other.
      const real = buildUnchangedScript(PINNED);
      const clause = 'if [ -n "${hit}" ]; then finish';
      expect(real.split(clause).length - 1).toBe(1);
      compare("other.txt");
      expect(decide(real.replace(clause, "if false; then finish")).outputs.unchanged).toBe("yes");
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
      rmSync(join(rig.dir, "compare.json"), { force: true });
    }
  });

  // #4944: the conventions a blocked verdict was read under are part of what the base can change.
  test("UD-9b (#4944): a base change to REVIEW.md gets a blocked round a fresh read, whatever files its findings name", () => {
    const rig = makeRig();
    const finding = (file: string) => ({ severity: "high", file, line: 1, summary: "s" });
    const compare = (...files: string[]) =>
      writeFileSync(join(rig.dir, "compare.json"), JSON.stringify({ files: files.map(filename => ({ filename })) }));
    const decide = (script = buildUnchangedScript(PINNED)) => {
      rmSync(join(rig.dir, "patch.json"), { force: true });
      git(rig.repo, "checkout", "-q", rig.merge1);
      return run(script, rig, decideEnv(rig, rig.base1));
    };
    try {
      const d0 = digestAt(rig, rig.merge0, rig.base0);
      writeFileSync(join(rig.dir, "conclusion.txt"), "failure");

      // REVIEW.md moved on the base and no blocked file did: a fresh round, and no repeat is recorded.
      ledger(rig.dir, [entry(d0, { base: rig.base0, findings: [finding("other.txt")] })]);
      compare("REVIEW.md", "elsewhere.txt");
      const moved = decide();
      expect(moved.outputs).toMatchObject({ unchanged: "no", digest: d0 });
      expect(moved.stdout).toContain("REVIEW.md, the conventions that verdict was read under");
      expect(existsSync(join(rig.dir, "patch.json"))).toBe(false);

      // The same compare without REVIEW.md repeats the verdict, as today.
      compare("elsewhere.txt");
      expect(decide().outputs.unchanged).toBe("yes");

      // A blocked round whose findings name no file is still read afresh when REVIEW.md moved.
      ledger(rig.dir, [entry(d0, { base: rig.base0, findings: [] })]);
      compare("REVIEW.md");
      expect(decide().outputs.unchanged).toBe("no");

      // A round that did not block is untouched: its green is repeated.
      ledger(rig.dir, [entry(d0, { base: rig.base0, verdict: "PASS" })]);
      writeFileSync(join(rig.dir, "conclusion.txt"), "success");
      expect(decide().outputs.unchanged).toBe("yes");
      writeFileSync(join(rig.dir, "conclusion.txt"), "failure");

      // Unreadable: a compare that cannot be read, or an entry with no base, leaves the repeat as it was.
      ledger(rig.dir, [entry(d0, { base: rig.base0, findings: [finding("other.txt")] })]);
      rmSync(join(rig.dir, "compare.json"), { force: true });
      expect(decide().outputs.unchanged).toBe("yes");
      ledger(rig.dir, [entry(d0, { findings: [finding("other.txt")] })]);
      compare("REVIEW.md");
      expect(decide().outputs.unchanged).toBe("yes");

      // The mutant: with the conventions clause removed the moved REVIEW.md is repeated like any other change.
      ledger(rig.dir, [entry(d0, { base: rig.base0, findings: [finding("other.txt")] })]);
      const real = buildUnchangedScript(PINNED);
      const clause = 'if [ "${f}" = "REVIEW.md" ]; then conv_hit=yes; fi';
      expect(real.split(clause).length - 1).toBe(1);
      expect(decide(real.replace(clause, ":")).outputs.unchanged).toBe("yes");
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
      rmSync(join(rig.dir, "compare.json"), { force: true });
    }
  });
});

describe("UD-11 (#3693): a push that lands while the earlier round is still running waits for its ledger entry", () => {
  const WF = { GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ai-review.yml@refs/pull/12/merge", GITHUB_RUN_NUMBER: "10" };
  const runs = (rig: Rig, status: string, list: unknown[]) =>
    writeFileSync(join(rig.dir, `runs-${status}.json`), JSON.stringify({ workflow_runs: list }));
  const earlier = { id: 8000, run_number: 9, pull_requests: [{ number: 12 }] };
  const sleeps = (rig: Rig) => (existsSync(join(rig.dir, "sleeps.txt")) ? readFileSync(join(rig.dir, "sleeps.txt"), "utf8").split("\n").filter(l => l !== "").length : 0);

  /** Round 1 is running and has written no entry; it writes one, and ends, the first time this step sleeps. */
  function rigWithRoundOneRunning() {
    const rig = makeRig();
    // The rig is shared by the file: start from none of this block's leftovers.
    for (const f of ["sleeps.txt", "on-sleep.sh", "runs-in_progress.json", "runs-queued.json", "comments-after.json", "patch.json"]) rmSync(join(rig.dir, f), { force: true });
    const d0 = digestAt(rig, rig.merge0, rig.base0);
    ledger(rig.dir, [entry(d0)]);
    // The ledger the step sees at first holds no entry; the finished round's is kept aside to appear.
    writeFileSync(join(rig.dir, "comments-after.json"), readFileSync(join(rig.dir, "comments.json"), "utf8"));
    writeFileSync(join(rig.dir, "comments.json"), "[]");
    writeFileSync(
      join(rig.dir, "on-sleep.sh"),
      `cp ${JSON.stringify(join(rig.dir, "comments-after.json"))} ${JSON.stringify(join(rig.dir, "comments.json"))}; rm -f ${JSON.stringify(join(rig.dir, "runs-in_progress.json"))}\n`,
    );
    writeFileSync(join(rig.dir, "conclusion.txt"), "success");
    runs(rig, "in_progress", [earlier]);
    runs(rig, "queued", []);
    git(rig.repo, "checkout", "-q", rig.merge1);
    return { rig, d0 };
  }

  test("an earlier run of this workflow on this pull request is waited for, and the diff it reviewed is then not reviewed again", () => {
    const { rig, d0 } = rigWithRoundOneRunning();
    const r = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, WF));
    expect(r.code).toBe(0);
    expect(sleeps(rig)).toBe(1);
    expect(r.outputs).toMatchObject({ unchanged: "yes", of_round: "1", digest: d0 });
  });

  test("proof it can fail: without the wait the ledger is read empty and the round runs in full", () => {
    const { rig } = rigWithRoundOneRunning();
    const real = buildUnchangedScript(PINNED);
    const call = "\nwait_for_earlier_rounds\n";
    expect(real.split(call).length - 1).toBe(1);
    const m = run(real.replace(call, "\n"), rig, decideEnv(rig, rig.base1, WF));
    expect(sleeps(rig)).toBe(0);
    expect(m.outputs).toMatchObject({ unchanged: "no", skipped: "0" });
  });

  test("a run of another pull request, a later run, this run itself and a missing identity are not waited for", () => {
    for (const [name, list, env] of [
      ["another pull request", [{ ...earlier, pull_requests: [{ number: 99 }] }], WF],
      ["a later run", [{ ...earlier, run_number: 11 }], WF],
      ["this run", [{ ...earlier, id: Number(RUN_ID) }], WF],
      ["a fork's run, which names no pull request", [{ ...earlier, pull_requests: [] }], WF],
      ["no run number", [earlier], { ...WF, GITHUB_RUN_NUMBER: "" }],
      ["no workflow", [earlier], { ...WF, GITHUB_WORKFLOW_REF: "" }],
    ] as const) {
      const { rig } = rigWithRoundOneRunning();
      runs(rig, "in_progress", [...list]);
      const r = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, { ...env }));
      expect({ name, sleeps: sleeps(rig), code: r.code }).toEqual({ name, sleeps: 0, code: 0 });
    }
  });

  test("a queued earlier run is waited for too", () => {
    const { rig } = rigWithRoundOneRunning();
    runs(rig, "in_progress", []);
    runs(rig, "queued", [earlier]);
    writeFileSync(
      join(rig.dir, "on-sleep.sh"),
      `cp ${JSON.stringify(join(rig.dir, "comments-after.json"))} ${JSON.stringify(join(rig.dir, "comments.json"))}; rm -f ${JSON.stringify(join(rig.dir, "runs-queued.json"))}\n`,
    );
    const r = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, WF));
    expect(sleeps(rig)).toBe(1);
    expect(r.outputs.unchanged).toBe("yes");
  });

  test("a runs list that cannot be read is no wait: the round goes on as it did", () => {
    const { rig } = rigWithRoundOneRunning();
    rmSync(join(rig.dir, "runs-in_progress.json"));
    const r = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, WF));
    expect(r.code).toBe(0);
    expect(sleeps(rig)).toBe(0);
    expect(r.outputs.unchanged).toBe("no");
  });

  test("a run that never ends is waited for the stated number of times, then named, and the round goes on", () => {
    const { rig } = rigWithRoundOneRunning();
    rmSync(join(rig.dir, "on-sleep.sh"));
    const r = run(buildUnchangedScript(PINNED), rig, decideEnv(rig, rig.base1, WF));
    expect(r.code).toBe(0);
    expect(sleeps(rig)).toBe(AI_REVIEW_EARLIER_ROUND_WAITS);
    expect(r.stdout).toContain("an earlier run on this pull request (8000) was still running");
    expect(r.outputs.unchanged).toBe("no");
  });
});

describe("UD: what the rest of the job does with the answer", () => {
  test("UD-5: the round counter leaves the repeated pushes out, and never goes below 1", () => {
    const rig = makeRig();
    try {
      const roundsEnv = (skipped: string) => ({
        AI_REVIEW_ROUNDS_BRANCH: "feature",
        AI_REVIEW_ROUNDS_SINCE: "2026-12-01T00:00:00Z",
        AI_REVIEW_ROUNDS_REPO: "o/r",
        AI_REVIEW_ROUNDS_API: "https://api.example.invalid",
        AI_REVIEW_ROUNDS_TOKEN: "t",
        AI_REVIEW_EVENT: "pull_request",
        AI_REVIEW_ROUND_PATH: join(rig.dir, "round.txt"),
        AI_REVIEW_INTENT_PATH: join(rig.dir, "intent.txt"),
        AI_REVIEW_UNCHANGED_SKIPPED: skipped,
      });
      // A curl that answers the run count only.
      const bin5 = join(rig.dir, "bin5");
      mkdirSync(bin5, { recursive: true });
      writeFileSync(join(bin5, "curl"), `#!/usr/bin/env bash\nprintf '{"total_count":5,"workflow_runs":[]}'\n`);
      chmodSync(join(bin5, "curl"), 0o755);
      const at = (skipped: string) =>
        run(buildRoundsScript(), rig, { ...roundsEnv(skipped), PATH: `${bin5}:${process.env.PATH}` }).outputs.round;
      expect(at("")).toBe("5");
      expect(at("0")).toBe("5");
      expect(at("2")).toBe("3");
      expect(at("4")).toBe("1");
      // More repeated pushes than runs is a reading that cannot be right: the count stands.
      expect(at("5")).toBe("5");
      expect(at("junk")).toBe("5");
      // An unread count is said so, and the Actions count stands.
      const unread = run(buildRoundsScript(), rig, { ...roundsEnv(""), PATH: `${bin5}:${process.env.PATH}` });
      expect(unread.outputs.round).toBe("5");
      expect(unread.stdout).toContain("could not be read");
      expect(run(buildRoundsScript(), rig, { ...roundsEnv("2"), PATH: `${bin5}:${process.env.PATH}` }).stdout).not.toContain("could not be read");
      expect(readFileSync(join(rig.dir, "round.txt"), "utf8")).toContain("review_round=3");
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
    }
  });

  test("UD-6: no prompt, no spare run, no merge, no ledger entry and no threads on an unchanged diff", () => {
    const rig = makeRig();
    try {
      const paths = Object.fromEntries(Object.keys(AI_REVIEW_PROMPT_PATH_EXPRESSIONS).map(n => [n, join(rig.dir, n)]));
      const flag = (yes: boolean) => ({ AI_REVIEW_UNCHANGED: yes ? "yes" : "no", AI_REVIEW_UNCHANGED_OF: "2" });

      const promptYes = run(buildPromptStepScript(), rig, { ...paths, ...flag(true) });
      expect(promptYes.code).toBe(0);
      expect(promptYes.outputs.prompt).toBe("");
      expect(promptYes.stdout).toContain("no reviewer run starts");
      // The multi-line output lands under a heredoc key, so read it as one.
      const heredoc = (script: string, over: Record<string, string>) => {
        const out = join(rig.dir, "heredoc.txt");
        writeFileSync(out, "");
        const sh = join(rig.dir, "h.sh");
        writeFileSync(sh, script);
        spawnSync("bash", ["-e", sh], { cwd: rig.repo, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: out, ...paths, ...over } });
        return readFileSync(out, "utf8");
      };
      expect(heredoc(buildPromptStepScript(), flag(false)).length).toBeGreaterThan(500);
      expect(heredoc(buildPromptStepScript(), flag(true))).toBe("prompt=\n");

      // A run that failed before the reviewer started would be run again: not on an unchanged diff.
      const failed = { AI_REVIEW_MODE: "vertex", AI_REVIEW_RUN_1_OUTCOME: "failure", AI_REVIEW_RUN_2_OUTCOME: "success", AI_REVIEW_RUN_3_OUTCOME: "success" };
      expect(run(buildRetryDecideScript(), rig, { ...paths, ...failed, ...flag(false) }).outputs.retry_for).toBe("1");
      const retryYes = run(buildRetryDecideScript(), rig, { ...paths, ...failed, ...flag(true) });
      expect(retryYes.outputs.retry_for).toBe("");

      // The merge removes no payload it never had and reports no failure.
      const payload = join(rig.dir, "findings", "ai-review-findings.json");
      mkdirSync(join(rig.dir, "findings"));
      const merge = run(buildMergeDraftsScript("0.0.0"), rig, { AI_REVIEW_FINDINGS_PATH: payload, ...flag(true) });
      expect(merge.code).toBe(0);
      expect(merge.stdout + merge.stderr).not.toContain("::error");
      expect(merge.stdout).toContain("nothing to merge");

      // The ledger writer records nothing and makes no request.
      rmSync(join(rig.dir, "curl-argv.txt"), { force: true });
      const persist = run(buildPersistScript(), rig, {
        AI_REVIEW_LEDGER_PR: "12", AI_REVIEW_LEDGER_TOKEN: "t", AI_REVIEW_LEDGER_REPO: "o/r", ...flag(true),
      });
      expect(persist.code).toBe(0);
      expect(persist.stdout).toContain("nothing is recorded");
      expect(existsSync(join(rig.dir, "curl-argv.txt"))).toBe(false);

      // The threads step posts none.
      const threads = run(buildThreadsScript("0.0.0"), rig, { AI_REVIEW_THREADS_PR: "12", ...flag(true) });
      expect(threads.code).toBe(0);
      expect(threads.stdout).toContain("no threads were posted");
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
    }
  });

  test("UD-7: the check repeats the earlier conclusion under the title; red stays red", () => {
    const rig = makeRig();
    try {
      const base = { AI_REVIEW_MODE: "vertex", AI_REVIEW_UNCHANGED: "yes", AI_REVIEW_UNCHANGED_OF: "2", AI_REVIEW_EVENT: "pull_request" };
      const title = "diff unchanged since round 2%3A not reviewed again";
      const green = run(buildReviewRunScript("0.0.0"), rig, { ...base, AI_REVIEW_UNCHANGED_CONCLUSION: "success" });
      expect(green.code).toBe(0);
      expect(green.stdout).toContain(`::notice title=${title}::`);
      const red = run(buildReviewRunScript("0.0.0"), rig, { ...base, AI_REVIEW_UNCHANGED_CONCLUSION: "failure" });
      expect(red.code).toBe(AI_REVIEW_REQUIRED_EXIT);
      expect(red.stderr).toContain(`::error title=${title}::`);
      expect(red.stderr).toContain("until the diff changes");
      // #5227: the run that reaches this text is a push or a label event (a
      // `labeled`/`unlabeled` run reuses the verdict too), so neither line
      // says "This push" alone: both name the label event.
      for (const text of [green.stdout, red.stderr]) {
        expect(text).not.toContain("This push left");
        expect(text).toContain("This push or label event left the pull request's diff");
      }
      // Without the answer the report step does what it did: a pull request with no payload is not green here.
      const not = run(buildReviewRunScript("0.0.0"), rig, { ...base, AI_REVIEW_UNCHANGED: "no", AI_REVIEW_UNCHANGED_CONCLUSION: "success" });
      expect(not.stdout + not.stderr).not.toContain("diff unchanged");
    } finally {
      rmSync(join(rig.dir, "patch.json"), { force: true });
    }
  });

  test("UD-8: the committed workflow has the step before the count, and every consumer reads its output", () => {
    const doc = Bun.YAML.parse(readFileSync(WORKFLOW, "utf8")) as any;
    const steps: any[] = doc?.jobs?.[AI_REVIEW_JOB]?.steps ?? [];
    const at = (id: string) => steps.findIndex(s => s?.id === id);
    expect(at(AI_REVIEW_UNCHANGED_STEP_ID)).toBeGreaterThan(at("ai-review-restore-untrusted"));
    expect(at(AI_REVIEW_UNCHANGED_STEP_ID)).toBeLessThan(at(AI_REVIEW_ROUNDS_STEP_ID));
    const reads = (id: string, name: string) => steps[at(id)]?.env?.[name];
    const out = (o: string) => `\${{ steps.${AI_REVIEW_UNCHANGED_STEP_ID}.outputs.${o} }}`;
    expect(reads(AI_REVIEW_ROUNDS_STEP_ID, "AI_REVIEW_UNCHANGED_SKIPPED")).toBe(out("skipped"));
    for (const id of ["ai-review-prompt", "ai-review-fanout", "ai-review-fanout-inputs", "ai-review-merge", "ai-review-verifier-evidence", "ai-review-threads", "ai-review-persist", "ai-review-run"]) {
      expect({ id, v: reads(id, "AI_REVIEW_UNCHANGED") }).toEqual({ id, v: out("unchanged") });
    }
    expect(reads("ai-review-persist", "AI_REVIEW_DIFF_DIGEST")).toBe(out("digest"));
    expect(reads("ai-review-run", "AI_REVIEW_UNCHANGED_CONCLUSION")).toBe(out("conclusion"));
    // The verifiers make no model call either: their prompt is empty on an unchanged diff (and, #5215,
    // when the evidence step counted 0 blocking findings) and is otherwise exactly the text the
    // generator writes, read back through format() and the quoting.
    for (let k = 1; k <= 3; k++) {
      const prompt: string = steps[at("ai-review-verifiers")]?.env?.[`AI_REVIEW_VERIFIER_PROMPT_${k}`];
      const m = /^\$\{\{ steps\.ai-review-unchanged\.outputs\.unchanged != 'yes' && steps\.ai-review-verifier-evidence\.outputs\.verifiers != 'skip' && format\('([\s\S]*)'((?:, [\w.-]+)*)\) \|\| '' \}\}\s*$/.exec(prompt ?? "");
      expect({ k, gated: m !== null }).toEqual({ k, gated: true });
      const args = (m![2] ?? "").split(", ").filter(Boolean);
      const text = m![1]!
        .replace(/\{(\d+)\}/g, "\u0000$1\u0000")
        .replaceAll("{{", "{")
        .replaceAll("}}", "}")
        .replaceAll("''", "'")
        .replace(/\u0000(\d+)\u0000/g, (_x, i: string) => `\${{ ${args[Number(i)]} }}`);
      expect(text).toBe(buildVerifierPrompt(k).trimEnd());
    }
    // No reviewer run is skipped by an `if:`: a skipped required check can read as satisfied.
    expect(steps.filter(s => s?.if !== undefined)).toEqual([]);
  });
});

describe("UD-10 (#3887): the persist step records the base the round was built on", () => {
  test("the committed persist step is handed the built-on base and writes it onto the entry", () => {
    const doc = Bun.YAML.parse(readFileSync(WORKFLOW, "utf8")) as any;
    const steps: any[] = doc?.jobs?.[AI_REVIEW_JOB]?.steps ?? [];
    const persist = steps.find(s => s?.id === "ai-review-persist");
    expect(persist, "no persist step in the committed workflow").toBeDefined();
    expect(String(persist.env?.AI_REVIEW_BUILT_ON ?? "")).toContain("steps.ai-review-restore-untrusted.outputs.built_on");
    expect(String(persist.run)).toContain('--arg base "${AI_REVIEW_BUILT_ON:-}"');
    expect(String(persist.run)).toContain("base:(if $base == \"\" then null else $base end)");
  });
});

/**
 * #4062: an unchanged-diff round that would repeat a BLOCKED conclusion is first
 * replayed against today's review threads, so a finding the shepherd has split to
 * an open issue (#3891) stops holding the required check red. Serves no
 * criterion (the issue says so); it moves SUCCESS.md claim 2, a number a run
 * reports describes the committed tree.
 */
describe("#4062: the repeated blocked round is replayed against the split replies", () => {
  const ACCOUNT = "rungate-bot";
  const FILE = "src/app.ts";
  const LINE = 2;
  const LINE_TEXT = "const cutList = items.slice(0, 100);";
  const f = AI_REVIEW_FINDING_FIELDS;
  const blocking = Object.keys(AI_REVIEW_SEVERITIES).filter(s => AI_REVIEW_SEVERITIES[s])[0]!;
  const raised = {
    [f.severity]: blocking,
    [f.file]: FILE,
    [f.line]: LINE,
    [f.summary]: "the cut list is not paginated",
    [f.failureScenario]: "a repository with 200 items loses the last hundred",
  };

  /** The checkout the replay reads cited lines and the pipeline account from. */
  function workspace(rig: Rig): string {
    const ws = join(rig.dir, "ws");
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(ws, FILE), `const a = 1;\n${LINE_TEXT}\nconst c = 3;\n`);
    writeFileSync(join(ws, ".claude", "rungate", "config.json"), JSON.stringify({ board: { pipelineAccount: ACCOUNT } }));
    return ws;
  }

  interface Plant {
    reply?: string | null;
    replyBy?: string;
    issue?: { state?: string; body?: string; user?: { login: string } } | null;
    graphql?: "ok" | "errors";
    /** A second blocking finding in the round, with no thread of its own. */
    second?: boolean;
    /** #4567: a second blocking finding at the SAME file and line text, in the SAME thread as the first. */
    shared?: boolean;
  }

  const twin = {
    [f.severity]: blocking,
    [f.file]: FILE,
    [f.line]: LINE,
    [f.summary]: "the cut list drops rows past the first page",
    [f.failureScenario]: "a repository with 200 items loses the last hundred",
  };

  const other = {
    [f.severity]: blocking,
    [f.file]: "src/other.ts",
    [f.line]: 9,
    [f.summary]: "the other path never closes its handle",
    [f.failureScenario]: "a long run exhausts descriptors",
  };

  /** A blocked round 1 at this diff, the threads and the issue a fresh round would read. */
  function plant(rig: Rig, p: Plant = {}) {
    const d0 = digestAt(rig, rig.merge0, rig.base0);
    ledger(rig.dir, [entry(d0, { findings: p.second ? [raised, other] : p.shared ? [raised, twin] : [raised] })]);
    writeFileSync(join(rig.dir, "conclusion.txt"), "failure");
    const body = threadBody(raised, carryKey(raised, LINE_TEXT)) + (p.shared ? "\n\n---\n\n" + threadBody(twin, carryKey(twin, LINE_TEXT)) : "");
    const comments = [{ body, author: { __typename: "Bot", login: "github-actions[bot]" } }];
    if (p.reply !== null) comments.push({ body: p.reply ?? "split to #99", author: { __typename: "User", login: p.replyBy ?? ACCOUNT } });
    const nodes = [{ id: "T1", isResolved: false, comments: { nodes: comments } }];
    writeFileSync(
      join(rig.dir, "graphql.json"),
      JSON.stringify(
        p.graphql === "errors"
          ? { errors: [{ message: "boom" }] }
          : { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } },
      ),
    );
    rmSync(join(rig.dir, "issue-99.json"), { force: true });
    if (p.issue !== null) {
      writeFileSync(
        join(rig.dir, "issue-99.json"),
        JSON.stringify({ state: "open", body: `Cut-list pagination, ${FILE}:${LINE}.`, user: { login: ACCOUNT }, ...p.issue }),
      );
    }
    rmSync(join(rig.dir, "patch.json"), { force: true });
    rmSync(join(rig.dir, "bunx-argv.txt"), { force: true });
    git(rig.repo, "checkout", "-q", rig.merge1);
  }

  const decide = (rig: Rig, script = buildUnchangedScript(PINNED)) =>
    run(script, rig, {
      ...decideEnv(rig, rig.base1),
      AI_REVIEW_GRAPHQL_URL: "https://api.example.invalid/graphql",
      GITHUB_WORKSPACE: workspace(rig),
      RUNNER_TEMP: rig.dir,
    });

  test("the only blocking finding has a pipeline `split to #N` reply naming an open issue that quotes its file:line: the repeat is not BLOCKED", () => {
    const rig = makeRig();
    plant(rig);
    const r = decide(rig);
    expect(r.outputs).toMatchObject({ unchanged: "yes", of_round: "1", conclusion: "success" });
    expect(r.stdout).toContain("every blocking finding is now held by a split");
    // The replay ran the published reader, pinned, on round 1's own findings; the step wrote the push onto round 1 as before.
    const argv = readFileSync(join(rig.dir, "bunx-argv.txt"), "utf8");
    expect(argv).toContain(`rungate@${PINNED} ai-review-findings `);
    expect(existsSync(join(rig.dir, "patch.json"))).toBe(true);
  });

  test("without the reply the same round stays BLOCKED", () => {
    const rig = makeRig();
    plant(rig, { reply: null });
    const r = decide(rig);
    expect(r.outputs).toMatchObject({ unchanged: "yes", conclusion: "failure" });
    expect(existsSync(join(rig.dir, "bunx-argv.txt"))).toBe(true); // it was replayed, and said BLOCKED
  });

  test("#4307: a replay that still blocks names the finding that blocks, by file:line and its first words", () => {
    const rig = makeRig();
    plant(rig, { reply: null });
    const r = decide(rig);
    expect(r.outputs.conclusion).toBe("failure");
    expect(r.stdout).toContain(`Counted: finding 0 is ${blocking} at ${FILE}:${LINE}: the cut list is not paginated`);
    expect(r.stdout).not.toContain("the reader named no finding");
  });

  test("#4307: a replay that blocks on two findings names both", () => {
    const rig = makeRig();
    plant(rig, { reply: null, second: true });
    const r = decide(rig);
    expect(r.outputs.conclusion).toBe("failure");
    expect(r.stdout).toContain(`Counted: finding 0 is ${blocking} at ${FILE}:${LINE}: the cut list is not paginated`);
    expect(r.stdout).toContain(`|finding 1 is ${blocking} at src/other.ts:9: the other path never closes its handle`);
  });

  test("#4307: a replay whose output names no finding says so, and the red is still repeated", () => {
    const rig = makeRig();
    plant(rig);
    const r = withBunx(rig, "bunx-silent", `echo "${AI_REVIEW_SPLIT_REPLAY_MARKER}"; echo "${AI_REVIEW_OUTCOME_LINE} BLOCKED"; exit 1`);
    expect(r.outputs.conclusion).toBe("failure");
    expect(r.stdout).toContain("still reads blocked (exit 1");
    expect(r.stdout).toContain("Counted: the reader named no finding");
  });

  test("#4307: a finding with no file recorded is still named", () => {
    const rig = makeRig();
    plant(rig);
    const err = `::error title=AI review findings::The AI review reported 1 blocking finding(s). finding 0 is ${blocking} at (no file recorded): the file was lost.`;
    const r = withBunx(rig, "bunx-nofile", `echo "${AI_REVIEW_SPLIT_REPLAY_MARKER}"; echo "${AI_REVIEW_OUTCOME_LINE} BLOCKED"; echo "${err}"; exit 1`);
    expect(r.stdout).toContain(`Counted: finding 0 is ${blocking} at (no file recorded): the file was lost.`);
  });

  test("#4307: the CLEAN path names no blocking finding", () => {
    const rig = makeRig();
    plant(rig);
    const r = decide(rig);
    expect(r.outputs.conclusion).toBe("success");
    expect(r.stdout).not.toContain("Counted:");
    expect(r.stdout).not.toContain("the reader named no finding");
  });

  test("every leg of the split still has to hold: a reply by another login, a closed issue, an issue that quotes another line, an unfetched issue", () => {
    const rig = makeRig();
    const cases: Array<[string, Plant]> = [
      ["another login", { replyBy: "someone-else" }],
      ["issue closed", { issue: { state: "closed" } }],
      ["issue quotes another line", { issue: { body: `Cut-list pagination, ${FILE}:3.` } }],
      ["issue unfetched", { issue: null }],
    ];
    for (const [name, p] of cases) {
      plant(rig, p);
      const r = decide(rig);
      expect({ name, conclusion: r.outputs.conclusion }).toEqual({ name, conclusion: "failure" });
    }
  });

  describe("#4567: a split reply on a shared thread is weighed by a round that has a verifier group", () => {
    test("a thread two findings share, with a split reply: the replay cannot weigh it, so the round runs in full", () => {
      const rig = makeRig();
      plant(rig, { shared: true });
      const r = decide(rig);
      expect(existsSync(join(rig.dir, "bunx-argv.txt"))).toBe(true); // it was replayed first
      expect(r.outputs.unchanged).toBe("no");
      expect(r.stdout).toContain("this round runs in full (#4567)");
      expect(existsSync(join(rig.dir, "patch.json"))).toBe(false); // nothing was written onto round 1's ledger entry
    });

    test("the same shared thread with no split reply stays a repeated BLOCKED: only a split attempt buys a fresh round", () => {
      const rig = makeRig();
      plant(rig, { shared: true, reply: null });
      const r = decide(rig);
      expect(r.outputs).toMatchObject({ unchanged: "yes", conclusion: "failure" });
      expect(r.stdout).not.toContain("(#4567)");
    });

    test("a single-finding thread with a refused reply stays a repeated BLOCKED, as before", () => {
      const rig = makeRig();
      plant(rig, { issue: { state: "closed" } });
      expect(decide(rig).outputs).toMatchObject({ unchanged: "yes", conclusion: "failure" });
    });

    test("proof it can fail: without the arm the shared thread's round is repeated as BLOCKED", () => {
      const rig = makeRig();
      const real = buildUnchangedScript(PINNED);
      const arm = `*"${AI_REVIEW_NO_VERIFIER_NOTE}"*) rm -rf`;
      expect(real.split(arm).length - 1).toBe(1);
      plant(rig, { shared: true });
      const r = decide(rig, real.replace(arm, `*"x${AI_REVIEW_NO_VERIFIER_NOTE}"*) rm -rf`));
      expect(r.outputs).toMatchObject({ unchanged: "yes", conclusion: "failure" });
    });

    test("the note the step reads is the words the gate prints", () => {
      expect(AI_REVIEW_NO_VERIFIER_NOTE).toBe(SPLIT_NO_VERIFIER_NOTE);
    });
  });

  test("a range the issue quotes holds the finding: `src/app.ts:1-3` covers line 2", () => {
    const rig = makeRig();
    plant(rig, { issue: { body: `Cut-list pagination, ${FILE}:1-3.` } });
    expect(decide(rig).outputs.conclusion).toBe("success");
  });

  test("threads that cannot be read keep the red, with a notice naming it, and never run the reader", () => {
    const rig = makeRig();
    plant(rig, { graphql: "errors" });
    const r = decide(rig);
    expect(r.outputs).toMatchObject({ unchanged: "yes", conclusion: "failure" });
    expect(r.stdout).toContain("could not be read to replay round 1");
    expect(existsSync(join(rig.dir, "bunx-argv.txt"))).toBe(false);
  });

  /** A `bunx` that stands in front of the rig's: `body` is its script. */
  function withBunx(rig: Rig, name: string, body: string) {
    const dir = join(rig.dir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bunx"), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, "bunx"), 0o755);
    return run(buildUnchangedScript(PINNED), rig, {
      ...decideEnv(rig, rig.base1),
      AI_REVIEW_GRAPHQL_URL: "https://api.example.invalid/graphql",
      GITHUB_WORKSPACE: workspace(rig),
      RUNNER_TEMP: rig.dir,
      // The rig's own bin stays behind the stub: it holds the curl the step reads threads through.
      PATH: `${dir}:${rig.bin}:${process.env.PATH}`,
    });
  }

  test("a runner whose bunx fails keeps the red", () => {
    const rig = makeRig();
    plant(rig);
    expect(withBunx(rig, "bunx-fails", "exit 127").outputs.conclusion).toBe("failure");
  });

  test("a pinned release from before the replay mode keeps the red: CLEAN with no replay marker is not read", () => {
    const rig = makeRig();
    plant(rig);
    // Ignores the variable, as 0.8.61 does, and says CLEAN about the full gates.
    const r = withBunx(rig, "bunx-old", `echo "${AI_REVIEW_OUTCOME_LINE} CLEAN"; exit 0`);
    expect(r.outputs.conclusion).toBe("failure");
    expect(r.stdout).toContain("still reads blocked");
    // The same words WITH the marker are what the step reads.
    expect(withBunx(rig, "bunx-new", `echo "${AI_REVIEW_SPLIT_REPLAY_MARKER}"; echo "${AI_REVIEW_OUTCOME_LINE} CLEAN"; exit 0`).outputs.conclusion).toBe("success");
  });

  test("a round that passed is repeated as passing, and the replay is not run for it", () => {
    const rig = makeRig();
    plant(rig);
    writeFileSync(join(rig.dir, "conclusion.txt"), "success");
    expect(decide(rig).outputs.conclusion).toBe("success");
    expect(existsSync(join(rig.dir, "bunx-argv.txt"))).toBe(false);
  });

  test("proof it can fail: the step without the replay's verdict arm, or without the replay call, repeats BLOCKED", () => {
    const rig = makeRig();
    const real = buildUnchangedScript(PINNED);
    // What was broken: the arm that turns a CLEAN replay into a passing repeat.
    const arm = "prior=success; replay_note=";
    expect(real.split(arm).length - 1).toBe(1);
    plant(rig);
    expect(decide(rig, real.replace(arm, "replay_note=")).outputs.conclusion).toBe("failure");
    // What was broken: the replay call itself (the mutant in the handoff of #4062: drop it).
    const call = `bunx rungate@${PINNED} ai-review-findings `;
    expect(real.split(call).length - 1).toBe(1);
    plant(rig);
    expect(decide(rig, real.replace(call, "false ")).outputs.conclusion).toBe("failure");
    // #4307, what was broken: the extraction of the findings' words. The red is unchanged, and the naming is gone.
    const naming = "grep -oE 'finding [0-9]+ is";
    expect(real.split(naming).length - 1).toBe(1);
    plant(rig, { reply: null });
    const mutant = decide(rig, real.replace(naming, "grep -oE 'xfinding [0-9]+ is"));
    expect(mutant.outputs.conclusion).toBe("failure");
    expect(mutant.stdout).not.toContain("Counted: finding 0");
    expect(mutant.stdout).toContain("Counted: the reader named no finding");
    // The reader runs in replay mode, set on that one command.
    expect(real).toContain(`${AI_REVIEW_SPLIT_REPLAY_VAR}=1 bunx`);
  });
});
