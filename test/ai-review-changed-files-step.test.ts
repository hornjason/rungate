import { describe, expect, test, afterAll, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";

import { actionRef } from "../lib/workflow-actions";
import { declaredBunVersion, setupBunEnv, setupBunWith } from "../lib/bun-version";
import { CLAUDE_CODE_ACTION } from "../lib/claude-code-action";
import { GOOGLE_AUTH_ACTION } from "../lib/google-auth-action";
import {
  AI_REVIEW_ACTION_STEP_ID,
  AI_REVIEW_BUILT_ON_OUTPUT,
  AI_REVIEW_BUILT_ON_VAR,
  AI_REVIEW_JOB,
  AI_REVIEW_CHANGED_FILES_BASENAME,
  AI_REVIEW_CHANGED_FILES_PATH_VAR,
  AI_REVIEW_CHANGED_FILES_STEP_ID,
  AI_REVIEW_CHANGED_FILES_STEP_NAME,
  AI_REVIEW_CHANGED_FILES_TITLE,
  AI_REVIEW_FINDINGS_COMMAND,
  AI_REVIEW_FINDINGS_DIR_OUTPUT,
  AI_REVIEW_FINDINGS_PATH_VAR,
  AI_REVIEW_LINE_COUNTS_BASENAME,
  AI_REVIEW_LINE_COUNTS_PATH_VAR,
  AI_REVIEW_LINE_COUNTS_TITLE,
  AI_REVIEW_PREPARE_STEP_ID,
  AI_REVIEW_RESTORE_STEP_ID,
  AI_REVIEW_RUN_STEP_ID,
  buildChangedFilesScript,
  buildReviewRunScript,
  buildReviewRunStep,
  type VertexCiDecision,
  AI_REVIEW_RUNS,
  AI_REVIEW_RETRY_SLOT,
} from "../lib/scaffold/ai-review-step";
import { closureText } from "./helpers/ai-review-scaffold-modules";
import { gitFixtureTestTimeout } from "./helpers/git-fixture-budget";

import {
  AI_REVIEW_FINDING_FIELDS,
  readAiReviewChangedFiles,
  readAiReviewFindings,
  readAiReviewLineCounts,
} from "../lib/scaffold/ai-review-findings";

/**
 * #3494: most cases here build a git repository and run the generated step
 * under bash. CF-3, CF-10 and CF-13 passed their assertions and still died at
 * bun's 5000ms default when other suites held the machine. The budget is the
 * calibrated one every git-fixture suite uses, and this file is on
 * `GIT_FIXTURE_SUITES` (`helpers/git-fixture-budget.ts`) for that reason.
 */
setDefaultTimeout(gitFixtureTestTimeout());

/**
 * Covers #1356 — nothing supplied the changed-file list the adjudicator
 * accepts, so the scope reading was `NOT_SUPPLIED` on every run that has ever
 * executed and the demotion has never fired.
 *
 * ## What this issue is NOT, and the split is deliberate
 *
 * **Phase 1, here: the generated job writes the list and hands it over.**
 * Every property that can be witnessed from this tree is witnessed here — the
 * step's position, where it writes, what it does when `git diff` fails, and
 * that the path reaching the adjudicator is the same constant the writer
 * used.
 *
 * **Phase 2, no longer here and no longer unobservable:
 * `test/ai-review-changed-files-e2e.test.ts`.** This file used to carry a
 * paragraph explaining that the end-to-end case could not be written — the
 * generated step runs `bunx rungate@<generating version>`, the published
 * adjudicator took one positional, so a second was a no-op and a case
 * asserting it would go green having observed nothing.
 *
 * `v0.8.3` inverted that premise and the paragraph is deleted rather than
 * reworded (#1567). Rewording would have kept the claim — *unobservable
 * until a release carries the reading half* — intact while its premise had
 * flipped, and the file would have gone on reading as current. The honest
 * change is that the case exists now, so the test says it and this comment
 * does not need to.
 *
 * This file's own claim is unchanged and still narrow: the input exists, is
 * taken from the right tree, and is handed over correctly. Neither file
 * claims an observation of a production run.
 *
 * ## Why the list must come from the RESTORED tree
 *
 * The reviewer can write to the checkout — that is why the drift step exists.
 * A diff taken after the review is a diff the subject of the review had an
 * opportunity to edit. `test/ai-review-finding-scope.test.ts` AC-10 holds the
 * adjudicator to never computing it; CF-1 here holds the JOB to taking it
 * before the reviewer runs.
 */

const SCRATCH: string[] = [];
function scratchDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  SCRATCH.push(d);
  return d;
}
afterAll(() => {
  for (const d of SCRATCH) rmSync(d, { recursive: true, force: true });
});

const REPO_ROOT = join(import.meta.dir, "..");
const STEP = buildChangedFilesScript();

const VERTEX = {
  config: {
    project: "fixture-project",
    region: "global",
    workloadIdentityProvider: "projects/1/locations/global/workloadIdentityPools/p/providers/g",
  },
  reason: "fixture",
} as VertexCiDecision;

const JOB = buildReviewRunStep(
  VERTEX,
  {
    checkout: actionRef("actions/checkout"),
    auth: actionRef(GOOGLE_AUTH_ACTION),
    review: actionRef(CLAUDE_CODE_ACTION),
    setupBun: actionRef("oven-sh/setup-bun"),
    setupBunWith: setupBunWith(declaredBunVersion(REPO_ROOT), "    "),
    setupBunEnv: setupBunEnv("  "),
    uploadArtifact: actionRef("actions/upload-artifact"),
  },
  "0.0.0-fixture",
);

const JOB_YAML = `name: fixture\non:\n  pull_request:\njobs:\n  ${AI_REVIEW_JOB}:\n    runs-on: ubuntu-latest\n    steps:\n${JOB}`;

/**
 * The step ids of the generated job, IN FILE ORDER, read off the parsed YAML.
 *
 * Never by `indexOf` over the text. The step scripts quote each other's ids
 * in comments and error messages, so a character offset finds a MENTION and
 * reports it as a position — #297, and the comment this step's own script
 * carries about its ordering would have been the first thing to fool it.
 */
function stepIds(yaml: string): string[] {
  const doc = Bun.YAML.parse(yaml) as Record<string, any>;
  const steps = doc?.jobs?.[AI_REVIEW_JOB]?.steps;
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error(`could not read the ${AI_REVIEW_JOB} job's steps out of the workflow`);
  }
  return steps.map((s: any) => String(s?.id ?? ""));
}

const GIT_ENV = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
});

interface Fixture {
  work: string;
  dest: string;
  base: string;
}

/**
 * A checkout shaped the way `actions/checkout` leaves one on a
 * `pull_request`: HEAD is the MERGE ref, so main is already in it, and the
 * base is a ref this job fetched at `--depth=1`.
 *
 * Shallow on BOTH sides is the fixture's whole point. There is no merge base
 * to compute, so a `base...HEAD` three-dot diff would fail here exactly as it
 * fails on a runner — which is why the step uses the two-dot form, and why
 * this fixture must not be a full clone that would hide the difference.
 */
function checkout(): Fixture {
  const root = scratchDir("ai-review-cf-");
  const work = join(root, "repo");
  const runnerTemp = join(root, "_temp");
  mkdirSync(work, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });

  const git = (...a: string[]) => {
    const r = Bun.spawnSync(["git", "-C", work, ...a], { env: GIT_ENV() });
    if (r.exitCode !== 0) {
      throw new Error(`git ${a.join(" ")} failed: ${new TextDecoder().decode(r.stderr)}`);
    }
  };
  const write = (rel: string, body: string) => {
    mkdirSync(dirname(join(work, rel)), { recursive: true });
    writeFileSync(join(work, rel), body);
  };

  Bun.spawnSync(["git", "init", "-q", "-b", "main", work], { env: GIT_ENV() });
  write("lib/untouched.ts", "export const a = 1;\n");
  write("README.md", "BASE\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("branch", "-f", "base-tip");

  write("lib/touched.ts", "export const b = 2;\n");
  write("README.md", "HEAD\n");
  git("add", "-A");
  git("commit", "-qm", "head");
  git("checkout", "-q", "--detach", "HEAD");

  return { work, dest: join(runnerTemp, AI_REVIEW_CHANGED_FILES_BASENAME), base: "base-tip" };
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function runStep(f: Fixture, env: Record<string, string> = {}): Run {
  const path = join(scratchDir("ai-review-cf-script-"), "step.sh");
  writeFileSync(path, STEP);
  // `bash -e`, because that is what a `run:` block is. A step that aborts
  // early under `-e` and one that finished are the same exit code.
  const r = Bun.spawnSync(["bash", "-e", path], {
    cwd: f.work,
    env: {
      ...GIT_ENV(),
      [AI_REVIEW_CHANGED_FILES_PATH_VAR]: f.dest,
      [AI_REVIEW_BUILT_ON_VAR]: f.base,
      ...env,
    },
  });
  return {
    code: r.exitCode,
    stdout: new TextDecoder().decode(r.stdout),
    stderr: new TextDecoder().decode(r.stderr),
  };
}

describe("#1356 / CF: the generated job supplies the changed-file list", () => {
  test("CF-1: the step runs AFTER the restore and BEFORE the reviewer", () => {
    // Both the generator's output and the COMMITTED workflow, because this
    // repository runs the committed one and a generator nobody re-scaffolded
    // from is a fix that has not shipped.
    for (const [label, yaml] of [
      ["the generator's own output", JOB_YAML],
      ["the committed workflow", readFileSync(join(REPO_ROOT, ".github/workflows/ai-review.yml"), "utf-8")],
    ] as const) {
      const ids = stepIds(yaml);
      const at = (id: string) => {
        const i = ids.indexOf(id);
        expect(i, `${label} has no step with id ${id}`).toBeGreaterThan(-1);
        return i;
      };
      const changed = at(AI_REVIEW_CHANGED_FILES_STEP_ID);

      expect(
        changed,
        `${label}: the list is taken before the untrusted paths are restored, so it ` +
          `describes the branch's own copy of them`,
      ).toBeGreaterThan(at(AI_REVIEW_RESTORE_STEP_ID));
      expect(
        changed,
        `${label}: the list is taken AFTER the reviewer, which holds Write on the ` +
          `checkout — so the subject of the review chooses the diff it is scoped by`,
      ).toBeLessThan(at(AI_REVIEW_ACTION_STEP_ID));
    }
  });

  test("CF-2: the step writes outside the checkout, under the prepare step's directory", () => {
    // Same argument as the findings payload: anything in the branch can plant
    // a file in `GITHUB_WORKSPACE`, and a planted changed-file list chooses
    // which findings get demoted.
    expect(JOB).toContain(
      `${AI_REVIEW_CHANGED_FILES_PATH_VAR}: ` +
        `\${{ steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.${AI_REVIEW_FINDINGS_DIR_OUTPUT} }}` +
        `/${AI_REVIEW_CHANGED_FILES_BASENAME}`,
    );
    expect(
      STEP,
      "the step names the workspace, so it can write the list into the tree under review",
    ).not.toContain("GITHUB_WORKSPACE");
  });

  test("CF-3: a real diff produces the paths the pull request changed, one per line", () => {
    const f = checkout();
    const r = runStep(f);
    expect(r.code, `the step refused: ${r.stderr}`).toBe(0);
    expect(existsSync(f.dest), "the step wrote no list on the success path").toBe(true);

    const lines = readFileSync(f.dest, "utf-8").split("\n").filter(l => l.length > 0);
    expect(lines.sort()).toEqual(["README.md", "lib/touched.ts"]);
    expect(
      lines,
      "a file neither side touched is in the list, so every finding about it would " +
        "keep blocking",
    ).not.toContain("lib/untouched.ts");
  });

  test("CF-3b (#4302): a change that is only rungate's own file claim reads MEASURED", () => {
    // rungate names a claim `.claude/file-claims/<owner with / as ~>.json`. A
    // pull request changing nothing else read UNMEASURED
    // (CHANGED_FILES_UNREADABLE) on every round, so it could never go green.
    const f = checkout();
    const claim = ".claude/file-claims/w~4211-rg-w464.json";
    mkdirSync(join(f.work, ".claude/file-claims"), { recursive: true });
    writeFileSync(join(f.work, claim), "{}\n");
    const git = (...a: string[]) => {
      const r = Bun.spawnSync(["git", "-C", f.work, ...a], { env: GIT_ENV() });
      expect(r.exitCode, `git ${a.join(" ")}`).toBe(0);
    };
    git("branch", "-f", "claim-base", "HEAD");
    git("add", "-A");
    git("commit", "-qm", "claim");
    const r = runStep({ ...f, base: "claim-base" });
    expect(r.code, `the step refused: ${r.stderr}`).toBe(0);
    expect(readFileSync(f.dest, "utf-8").split("\n").filter(l => l.length > 0)).toEqual([claim]);

    const scope = readAiReviewChangedFiles(f.dest);
    const reading = readAiReviewFindings(
      JSON.stringify({ verdict: "PASS", findings: [] }),
      scope,
    );
    expect(reading.unmeasuredReasons).toEqual([]);
    expect(reading.scopeDropped).toEqual([]);
  });

  test("CF-4: a FAILED diff writes nothing at all, not an empty file", () => {
    // The issue's own words. `CHANGED_FILES_UNREADABLE` and
    // `CHANGED_FILES_EMPTY` are different facts with different fixes, and an
    // empty file destroys which one happened — it also reads as a pull
    // request that touches nothing, which demotes every blocking finding and
    // reports a green check for a review that found something.
    const f = checkout();
    const r = runStep(f, { [AI_REVIEW_BUILT_ON_VAR]: "refs/heads/no-such-base" });

    expect(
      existsSync(f.dest),
      "a failed diff left a file behind — an empty list is read as a pull request " +
        "that changed nothing, which demotes every finding",
    ).toBe(false);
    expect(r.stderr, "the failure was silent").toContain(AI_REVIEW_CHANGED_FILES_TITLE);
  });

  test("CF-4b: an unset base is the same fact, and is not a crash", () => {
    const f = checkout();
    const r = runStep(f, { [AI_REVIEW_BUILT_ON_VAR]: "" });
    expect(existsSync(f.dest)).toBe(false);
    expect(r.stderr).toContain(AI_REVIEW_CHANGED_FILES_TITLE);
  });

  test("CF-5: the step never fails the job — the adjudicator decides", () => {
    // Deliberate, and the reason is `.claude/rules/config-access.md`: a step
    // that exits non-zero here produces a RED check whose message is about a
    // `git diff`, while the adjudicator's refusal names the reading
    // (`CHANGED_FILES_UNREADABLE`) and routes through the one exit constant a
    // mutation can zero. Two refusals for one fact would be two deciders.
    const f = checkout();
    expect(runStep(f, { [AI_REVIEW_BUILT_ON_VAR]: "refs/heads/no-such-base" }).code).toBe(0);
    expect(runStep(f, { [AI_REVIEW_CHANGED_FILES_PATH_VAR]: "" }).code).toBe(0);
  });

  test("CF-6: the adjudicator is handed the list as its SECOND positional", () => {
    const script = buildReviewRunScript("9.9.9");
    const call = script
      .split("\n")
      .find(l => l.includes(AI_REVIEW_FINDINGS_COMMAND) && l.includes("adjudication="));
    expect(call, "the adjudicator invocation moved and this row stopped reading it").toBeDefined();

    // Order, not mere presence. A list passed BEFORE the payload is read as
    // the payload, and the run would adjudicate the wrong file.
    const payloadAt = call!.indexOf(`\${${AI_REVIEW_FINDINGS_PATH_VAR}}`);
    const listAt = call!.indexOf(`\${${AI_REVIEW_CHANGED_FILES_PATH_VAR}`);
    expect(payloadAt, "the adjudicator is not handed the payload").toBeGreaterThan(-1);
    expect(listAt, "the adjudicator is not handed the changed-file list").toBeGreaterThan(-1);
    expect(listAt, "the list is passed before the payload, so it IS the payload").toBeGreaterThan(
      payloadAt,
    );

    // Quoted, and defaulted. An unquoted expansion word-splits a path with a
    // space in it into two positionals, which `argumentsBeyondTheContract`
    // then refuses — turning a runner's temp directory name into a red
    // required check. An unset variable with no `:-` would vanish entirely
    // under the same expansion, which is a DIFFERENT argv, not a shorter one.
    expect(call, "the changed-file list reaches the adjudicator unquoted").toContain(
      `"\${${AI_REVIEW_CHANGED_FILES_PATH_VAR}:-}"`,
    );
  });

  test("CF-7: the path is one constant, not a literal retyped at each end", () => {
    // The writer, the env binding and the adjudicator call must agree, and a
    // retyped basename is the way they stop agreeing silently: the step
    // writes one file and the adjudicator reads another, which reports
    // CHANGED_FILES_UNREADABLE for ever and looks like a broken runner.
    for (const s of [STEP, JOB, buildReviewRunScript("9.9.9")]) {
      expect(s).toContain(AI_REVIEW_CHANGED_FILES_PATH_VAR);
    }

    // The generated job carries the basename once per CONSUMING STEP on
    // purpose, because a step's environment does not carry to a later step
    // (#826, measured from a runner's own echo). Four as of #1600, and the
    // two new ones are the reason the number moved: `ai-review-carry` needs
    // the list to decide `review_scope` — a `diff` scope handed to a reviewer
    // with no list is worse than `full` — and `ai-review-action` needs it
    // because the prompt now tells the reviewer to read it.
    //
    // FIVE as of #1612. `ai-review-threads` is the fifth: it posts the
    // findings onto the diff as review comments, and the list is what holds
    // back a finding naming a file this pull request does not touch. Without
    // it the poster sends that comment, the API refuses it with a 422, and
    // the reading is "the producer is broken" rather than "this finding was
    // never anchorable".
    //
    // SIX as of #2924. `ai-review-plan-evidence` is the sixth: it reads the
    // list to find the changed ADRs whose plan-issues dry run the reviewer is
    // shown (CRC-B15).
    //
    // What must not happen is a second SPELLING, and that is the assertion
    // above: the census over the generator's source holds the literal at its
    // own declaration and nothing else. This count is the weaker claim and
    // moves whenever a real consumer is added or removed.
    const source = closureText();
    expect(
      source.split(`"${AI_REVIEW_CHANGED_FILES_BASENAME}"`).length - 1,
      "the basename is written as a literal somewhere other than its own constant, " +
        "so the writer and the reader can drift apart silently",
    ).toBe(1);
    // Counted as env BINDINGS, which is what the message has always said.
    // It used to count bare occurrences of the basename, and the two were
    // the same number until the prompt started carrying the resolved path
    // instead of the variable's name — at which point an occurrence appeared
    // that is not a binding and the count read six. Bumping it to six would
    // have made a missing binding invisible behind the prompt's mention, so
    // the measurement is narrowed to the thing being counted instead.
    const bindings = JOB.split(`${AI_REVIEW_CHANGED_FILES_PATH_VAR}: `).length - 1;
    expect(
      bindings,
      "the env bindings for the list no longer number six plus one per run, one for the spare (CRC-B14), one for its decide step and one for the prompt step (#3273). " +
        "The consumers are `ai-review-changed-files` (writes it), " +
        "`ai-review-carry` (decides `review_scope` from it, #1600), each " +
        "run of `ai-review-action` (the reviewer is handed the path in its " +
        "prompt, #1600; one per run, #2667), `ai-review-run` (reports on it) " +
        "`ai-review-threads` (holds back a finding it cannot anchor, " +
        "#1612), `ai-review-plan-evidence` (finds the changed ADRs, " +
        "#2924) and `ai-review-persist` (the scope reading's changed files, " +
        "#3253) and `ai-review-confine` (sorts tracked files against the scope, " +
        "CRC-N2, #3642). If you added or removed a consumer, update this number and " +
        "name it in the comment above; if you did not, a binding has gone " +
        "missing and a step is about to read a path nothing set.",
    ).toBe(6 + AI_REVIEW_RETRY_SLOT + 3);
    // And the prompt's own mention, asserted separately rather than folded
    // into the count above: the reviewer cannot read an environment variable
    // (`--allowedTools Read,Grep,Glob,Write`), so the path has to be in the
    // text. See `test/ai-review-prompt-paths.test.ts`.
    // One prompt for every run (#3273): the prompt step writes it, with the
    // path as a placeholder its `env:` fills, and the spare's decide script
    // carries its own copy of the text. Each copy names the placeholder twice:
    // once in the text and once in the line that substitutes it. Before #3273
    // each run carried the text.
    expect(
      JOB.split(`@@${AI_REVIEW_CHANGED_FILES_PATH_VAR}@@`).length - 1,
      "the reviewer's prompt no longer carries the changed-file list's path, " +
        "so a narrowed round has no list it can actually open",
    ).toBe(2 * 2);
    expect(AI_REVIEW_CHANGED_FILES_STEP_NAME.length).toBeGreaterThan(0);
  });

  test("CF-8: git runs isolated, and quoted paths are refused at the source", () => {
    // `normaliseRepoPath` refuses git's C-quoted form rather than guessing at
    // it, so the list has to be produced unquoted or every non-ASCII path
    // becomes undecidable — which keeps blocking, loudly, on a repository
    // whose filenames are not the reader's fault.
    expect(STEP).toContain("core.quotePath=false");
    expect(STEP, "the step runs git without the isolation every other step uses").toContain(
      "GIT_CONFIG_GLOBAL=/dev/null",
    );
    expect(STEP).toContain("safe.directory");
  });

  test("CF-9: a path git would C-quote reaches the list unquoted", () => {
    // The control for CF-8. Asserting the flag is in the string proves the
    // flag is in the string; this asserts what the flag is FOR, against a
    // filename git quotes by default.
    const f = checkout();
    const name = "lib/café.ts";
    const git = (...a: string[]) => Bun.spawnSync(["git", "-C", f.work, ...a], { env: GIT_ENV() });
    writeFileSync(join(f.work, name), "export const c = 3;\n");
    git("add", "-A");
    git("commit", "-qm", "accented");

    expect(runStep(f).code).toBe(0);
    const lines = readFileSync(f.dest, "utf-8").split("\n").filter(l => l.length > 0);
    expect(lines, "git C-quoted the path, which the adjudicator refuses to decode").toContain(name);
  });
});

/**
 * Covers #1357 — the changed-files step also writes each changed file's line
 * count, so the adjudicator can tell a finding citing a line past the end of
 * its file (#1298: `.claude/rules/specs-routing.md:39`). Same tree, same
 * moment, same all-or-nothing rule as the list. The adjudicator half is in
 * `test/ai-review-finding-scope.test.ts`, L-1 to L-10.
 */
/**
 * #2970: the list is diffed against the commit the checked-out merge ref was
 * built on, never against the base as fetched at run time. A re-run keeps the
 * event's merge ref and fetches the base fresh, so once the base moves, a diff
 * against it hands the reviewer the base's newer files, reversed, as the pull
 * request's own. Seen on a consumer at 0.8.48: a blocking finding on a file
 * the pull request never touched.
 */
describe("#2970 / CF: the list is the merge ref's own change set when the base has moved", () => {
  /** HEAD is a merge of the pull request into B0; the base has since moved to B1. */
  function movedBase(): { work: string; dest: string; builtOn: string; movedTip: string } {
    const root = scratchDir("ai-review-cf-moved-");
    const work = join(root, "repo");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(root, "_temp"), { recursive: true });
    const git = (...a: string[]) => {
      const r = Bun.spawnSync(["git", "-C", work, ...a], { env: GIT_ENV() });
      if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")} failed: ${new TextDecoder().decode(r.stderr)}`);
      return new TextDecoder().decode(r.stdout).trim();
    };
    const write = (rel: string, body: string) => {
      mkdirSync(dirname(join(work, rel)), { recursive: true });
      writeFileSync(join(work, rel), body);
    };
    Bun.spawnSync(["git", "init", "-q", "-b", "main", work], { env: GIT_ENV() });
    write("lib/untouched.ts", "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "B0");
    const builtOn = git("rev-parse", "HEAD");
    git("checkout", "-qb", "pr");
    write("lib/touched.ts", "export const b = 2;\n");
    git("add", "-A");
    git("commit", "-qm", "the pull request");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "pr", "-m", "the merge ref");
    const merge = git("rev-parse", "HEAD");
    // The base moves after the merge ref was built: a file the pull request never saw.
    git("reset", "-q", "--hard", builtOn);
    write("src/added-on-main.ts", "export const c = 3;\n");
    git("add", "-A");
    git("commit", "-qm", "B1");
    const movedTip = git("rev-parse", "HEAD");
    git("checkout", "-q", "--detach", merge);
    return { work, dest: join(root, "_temp", AI_REVIEW_CHANGED_FILES_BASENAME), builtOn, movedTip };
  }

  function run(f: { work: string; dest: string }, env: Record<string, string>): Run {
    const path = join(scratchDir("ai-review-cf-script-"), "step.sh");
    writeFileSync(path, STEP);
    const r = Bun.spawnSync(["bash", "-e", path], {
      cwd: f.work,
      env: { ...GIT_ENV(), [AI_REVIEW_CHANGED_FILES_PATH_VAR]: f.dest, ...env },
    });
    return { code: r.exitCode, stdout: new TextDecoder().decode(r.stdout), stderr: new TextDecoder().decode(r.stderr) };
  }

  test("CF-13: the list holds the pull request's file, not the file the base gained since", () => {
    const f = movedBase();
    // The moved tip is in the environment too, as the old input was, so a step
    // that went back to reading it would list the base's file and fail here.
    const r = run(f, { [AI_REVIEW_BUILT_ON_VAR]: f.builtOn, AI_REVIEW_BASE_REMOTE: f.movedTip });
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(f.dest, "utf-8").split("\n").filter(Boolean)).toEqual(["lib/touched.ts"]);
    // Control: the moved tip really does widen the list, so the case is not vacuous.
    const wide = Bun.spawnSync(["git", "-C", f.work, "diff", "--name-only", f.movedTip, "HEAD"], { env: GIT_ENV() });
    expect(new TextDecoder().decode(wide.stdout)).toContain("src/added-on-main.ts");
  });

  test("CF-14: with no built-on commit the step writes no list and warns; it does not fall back to the moved base", () => {
    const f = movedBase();
    const r = run(f, { [AI_REVIEW_BUILT_ON_VAR]: "", AI_REVIEW_BASE_REMOTE: f.movedTip });
    expect(r.code).toBe(0);
    expect(existsSync(f.dest), "a list was written from the moved base").toBe(false);
    expect(r.stderr).toContain(AI_REVIEW_CHANGED_FILES_TITLE);
    expect(r.stderr).toContain("UNMEASURED");
  });

  test("CF-15: the generated step reads the restore step's built-on output, and not the base it fetched", () => {
    for (const [label, yaml] of [
      ["the generator's own output", JOB_YAML],
      ["the committed workflow", readFileSync(join(REPO_ROOT, ".github/workflows/ai-review.yml"), "utf-8")],
    ] as const) {
      const steps = (Bun.YAML.parse(yaml) as any)?.jobs?.[AI_REVIEW_JOB]?.steps as any[];
      const step = steps.find(s => s?.id === AI_REVIEW_CHANGED_FILES_STEP_ID);
      expect(step, `${label} has no changed-files step`).toBeDefined();
      expect(step.env?.[AI_REVIEW_BUILT_ON_VAR], label).toBe(`\${{ steps.${AI_REVIEW_RESTORE_STEP_ID}.outputs.${AI_REVIEW_BUILT_ON_OUTPUT} }}`);
      expect(Object.keys(step.env ?? {}), `${label}: the step still reads the base the restore step fetched`).not.toContain("AI_REVIEW_BASE_REMOTE");
    }
  });
});

describe("#1357 / CF: the changed-files step writes each changed file's line count", () => {
  /** A shallow-shaped checkout whose base and head hold exactly these files. */
  function checkoutOf(base: Record<string, string>, head: Record<string, string | null>) {
    const root = scratchDir("ai-review-lc-");
    const work = join(root, "repo");
    mkdirSync(work, { recursive: true });
    const git = (...a: string[]) => {
      const r = Bun.spawnSync(["git", "-C", work, ...a], { env: GIT_ENV() });
      if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${new TextDecoder().decode(r.stderr)}`);
    };
    const put = (files: Record<string, string | null>) => {
      for (const [rel, body] of Object.entries(files)) {
        if (body === null) rmSync(join(work, rel));
        else {
          mkdirSync(dirname(join(work, rel)), { recursive: true });
          writeFileSync(join(work, rel), body);
        }
      }
    };
    Bun.spawnSync(["git", "init", "-q", "-b", "main", work], { env: GIT_ENV() });
    put(base);
    git("add", "-A");
    git("commit", "-qm", "base");
    git("branch", "-f", "base-tip");
    put(head);
    git("add", "-A");
    git("commit", "-qm", "head");
    git("checkout", "-q", "--detach", "HEAD");
    return {
      work,
      dest: join(root, AI_REVIEW_CHANGED_FILES_BASENAME),
      counts: join(root, AI_REVIEW_LINE_COUNTS_BASENAME),
      base: "base-tip",
    };
  }
  const run = (f: ReturnType<typeof checkoutOf>, env: Record<string, string> = {}) =>
    runStep(f, { [AI_REVIEW_LINE_COUNTS_PATH_VAR]: f.counts, ...env });

  test("CF-10: one count per changed file — the larger side, a lone CR is a break, a deleted file keeps its base count", () => {
    const thirty = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const f = checkoutOf(
      { "lib/shrunk.ts": thirty, "lib/gone.ts": "a\nb\nc\nd\ne\nf\ng\n", "README.md": "BASE\n" },
      {
        "lib/shrunk.ts": "a\nb\nc\nd\ne\n",
        "lib/gone.ts": null,
        "lib/three.ts": "a\nb\nc",
        "lib/crlf.ts": "a\r\nb\r\n",
        "lib/cr.ts": "a\rb\rc",
        "README.md": "HEAD\n",
      },
    );
    const r = run(f);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(f.counts), `no line counts on the success path: ${r.stderr}`).toBe(true);

    const reading = readAiReviewLineCounts(f.counts);
    expect(reading.status).toBe("MEASURED");
    const counts = reading.counts!;
    expect(counts.get("lib/three.ts"), "an unterminated last line was not counted").toBe(3);
    expect(counts.get("lib/crlf.ts"), "a CRLF line was counted twice").toBe(2);
    expect(counts.get("lib/cr.ts"), "lone CRs were read as one line").toBe(3);
    expect(counts.get("lib/shrunk.ts"), "a shortened file took its new length, so old line numbers read past the end").toBe(30);
    expect(counts.get("lib/gone.ts"), "a deleted file lost its base count").toBe(7);
    expect(counts.get("readme.md")).toBe(1);

    // Through the adjudicator, end to end on the files the step counted.
    const scope = readAiReviewChangedFiles(f.dest);
    const verdict = (file: string, line: number) =>
      readAiReviewFindings(
        JSON.stringify({
          verdict: "BLOCK",
          findings: [
            {
              [AI_REVIEW_FINDING_FIELDS.severity]: "high",
              [AI_REVIEW_FINDING_FIELDS.file]: file,
              [AI_REVIEW_FINDING_FIELDS.line]: line,
              [AI_REVIEW_FINDING_FIELDS.summary]: "s",
              [AI_REVIEW_FINDING_FIELDS.failureScenario]: "f",
            },
          ],
        }),
        scope,
        null,
        null,
        reading,
      ).outcome;
    expect(verdict("lib/three.ts", 3)).toBe("BLOCKED");
    expect(verdict("lib/three.ts", 4)).toBe("CLEAN");
    expect(verdict("lib/shrunk.ts", 20), "the old numbering of a shortened file was demoted").toBe("BLOCKED");
  });

  test("CF-11: counts that cannot be taken write nothing, warn by title, and do not fail the step", () => {
    const f = checkoutOf({ "a.ts": "a\n" }, { "a.ts": "b\n" });
    const r = run(f, { [AI_REVIEW_LINE_COUNTS_PATH_VAR]: join(f.counts, "no-such-dir", "x.tsv") });
    expect(r.code).toBe(0);
    expect(existsSync(join(f.counts, "no-such-dir", "x.tsv"))).toBe(false);
    expect(r.stderr, "the failure was silent").toContain(AI_REVIEW_LINE_COUNTS_TITLE);
    // The list is unaffected: the counts are a second artefact, not a gate on the first.
    expect(existsSync(f.dest)).toBe(true);
  });

  test("CF-12: a failed diff writes no counts, and a stale file from an earlier attempt is removed", () => {
    const f = checkoutOf({ "a.ts": "a\n" }, { "a.ts": "b\n" });
    writeFileSync(f.counts, "999\ta.ts\n");
    const r = run(f, { [AI_REVIEW_BUILT_ON_VAR]: "refs/heads/no-such-base" });
    expect(r.code).toBe(0);
    expect(existsSync(f.counts), "a stale count survived a failed run and would be read as this run's").toBe(false);
  });

  test("CF-13: the writer and the adjudicator name one file, by one constant", () => {
    const source = closureText();
    expect(source.split(`"${AI_REVIEW_LINE_COUNTS_BASENAME}"`).length - 1).toBe(1);
    const binding =
      `${AI_REVIEW_LINE_COUNTS_PATH_VAR}: ` +
      `\${{ steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.${AI_REVIEW_FINDINGS_DIR_OUTPUT} }}` +
      `/${AI_REVIEW_LINE_COUNTS_BASENAME}`;
    // Two consumers: the changed-files step writes it, the run step's
    // adjudicator reads it. A step's env does not carry forward (#826).
    expect(JOB.split(binding).length - 1).toBe(2);
    const doc = Bun.YAML.parse(JOB_YAML) as Record<string, any>;
    const steps = doc.jobs[AI_REVIEW_JOB].steps as any[];
    for (const id of [AI_REVIEW_CHANGED_FILES_STEP_ID, AI_REVIEW_RUN_STEP_ID]) {
      const step = steps.find(s => s.id === id);
      expect(step?.env?.[AI_REVIEW_LINE_COUNTS_PATH_VAR], `${id} is not handed the counts' path`).toContain(
        AI_REVIEW_LINE_COUNTS_BASENAME,
      );
    }
    expect(STEP, "the counts are read off the workspace, which the branch can plant").not.toContain("GITHUB_WORKSPACE");
  });
});
