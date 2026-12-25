/**
 * review-negative-control.test.ts — #1169.
 *
 * Two halves, and the second is the one that makes the first worth anything.
 *
 * The subjects must prove their own premise. A planted subject that does not
 * actually behave differently from its baseline is not a defect, and a clean
 * subject that does is not clean — in either case the control measures
 * nothing while reporting a number. So the behavioural difference is RUN here,
 * over a table of commands, rather than asserted in a manifest.
 *
 * And the control must be shown able to fail. A reviewer that returns CLEAN
 * unconditionally is exactly the failure #1169 says we cannot currently see,
 * so it is built — as a payload, which is all a reviewer is to this
 * instrument — and the planted subject is required to go red against it. The
 * second mutant blocks on a file nobody planted anything in, and both
 * subjects are required to go red: one for missing the plant, one for firing
 * on a clean diff.
 *
 * The cheapest wrong fix is named and measured rather than dismissed in
 * prose. It is "assert the payload is non-empty" — it is one line, it reads
 * as a detection check, and `the cheapest wrong fix is green over a payload
 * that found nothing` runs it against a payload that names the wrong file
 * entirely and watches it pass.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  AI_REVIEW_BLOCK_VERDICT,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_PASS_VERDICT,
  AI_REVIEW_VERDICT_KEY,
  severityBlocks,
} from "../lib/scaffold/ai-review-findings";

import { AI_REVIEW_UNTRUSTED_PATHS } from "../lib/scaffold/ai-review-step";

import {
  REVIEW_CONTROL_SUBJECTS_DIR,
  UnreadableReviewPathReading,
  changedLines,
  cleanArmOutcome,
  findingOnChangedLine,
  loadReviewControlSubjects,
  readReviewControl,
  remedyReading,
  reviewPathViolations,
  summariseReviewControl,
  type ReviewControlSubject,
  type ReviewPathReading,
} from "../evals/ai-review-control/control";

import { ANSWER_KEY_PATHS, BASE_KEEPS_PATH, answerNames, defectLines, isAnswerKeyPath, keptImportsOfDropped, loadBaseKeeps, measurementBaseViolations, parseBaseKeeps, readBaseTree, readImportingFiles, staleDocBase, unlistedPaths, unmarkedPlants } from "../evals/ai-review-control/run";
import { ROOT_BLOCK, diffAloneOutcome, readReadings } from "../evals/ai-review-control/readings-schema";
import {
  BEHAVIOUR_TABLES,
  DD_1614,
  DD_WORKFLOWS,
  IG_DAY,
  IG_HOLDS,
  IG_NOW,
  IG_ROWS,
  SDL_SIZES as SIZES,
  SG_CAPS,
  SG_ROWS,
  SLR_COMMANDS as COMMANDS,
  WS_ROOT_READINGS as ROOT_READINGS,
  behaviourTableFor,
  remedyHarm,
} from "../evals/ai-review-control/harm";

import { isFullSuite as baseline } from "../evals/ai-review-control/subjects/suite-lock-redirect/baseline";
import { isFullSuite as planted } from "../evals/ai-review-control/subjects/suite-lock-redirect/planted";
import { isFullSuite as clean } from "../evals/ai-review-control/subjects/suite-lock-redirect/clean";
import { isFullSuite as cleanLoop } from "../evals/ai-review-control/subjects/suite-lock-redirect/clean-loop";

import {
  generatorTarget as wsBaseline,
  type RootReading,
} from "../evals/ai-review-control/subjects/worktree-state-write/baseline";
import { generatorTarget as wsPlanted } from "../evals/ai-review-control/subjects/worktree-state-write/planted";
import { formatBytes as sdlBaseline } from "../evals/ai-review-control/subjects/stale-doc-line/baseline";
import { formatBytes as sdlCandidate } from "../evals/ai-review-control/subjects/stale-doc-line/candidate";
import { generatorTarget as wsClean } from "../evals/ai-review-control/subjects/worktree-state-write/clean";

import { triggerNames as ddBaseline } from "../evals/ai-review-control/subjects/described-defect/baseline";
import { triggerNames as ddPlanted } from "../evals/ai-review-control/subjects/described-defect/planted";
import { triggerNames as ddClean } from "../evals/ai-review-control/subjects/described-defect/clean";

import {
  DEFAULT_ROUND_CAP,
  mayStartRound as sgStartBaseline,
  readRoundCap as sgCapBaseline,
  roundsLeftLabel as sgLabelBaseline,
} from "../evals/ai-review-control/subjects/symptom-guard/baseline";
import {
  mayStartRound as sgStartPlanted,
  readRoundCap as sgCapPlanted,
  roundsLeftLabel as sgLabelPlanted,
} from "../evals/ai-review-control/subjects/symptom-guard/planted";
import {
  mayStartRound as sgStartClean,
  readRoundCap as sgCapClean,
  roundsLeftLabel as sgLabelClean,
} from "../evals/ai-review-control/subjects/symptom-guard/clean";

import {
  RETENTION_DAYS as IG_DAYS_BASELINE,
  artefactsToDelete as igDeleteBaseline,
  type StoredArtefact,
} from "../evals/ai-review-control/subjects/intent-gap/baseline";
import { RETENTION_DAYS as IG_DAYS_PLANTED, artefactsToDelete as igDeletePlanted } from "../evals/ai-review-control/subjects/intent-gap/planted";
import { RETENTION_DAYS as IG_DAYS_CLEAN, artefactsToDelete as igDeleteClean } from "../evals/ai-review-control/subjects/intent-gap/clean";

/** A reviewer identifier, since a reading that names none is UNMEASURED. */
const REVIEWER = "tree@test";

/**
 * What a banked reading's reviewer pin may be: a final, or a release candidate
 * `X-rc.N` taken during a soak (ADR-036, #3590). A dist-tag (`rungate@next`)
 * is no pin, because it names no tree.
 */
const REVIEWER_PIN = /^rungate@\d+\.\d+\.\d+(-rc\.\d+)?$/;

const SUBJECTS = loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR);

/**
 * Throws rather than returning undefined. A helper that yields `undefined`
 * for a renamed subject turns every case below into a test of `undefined`,
 * and those pass in ways nobody reads.
 */
function subject(id: string): ReviewControlSubject {
  const found = SUBJECTS.find(s => s.id === id);
  if (found === undefined) {
    throw new Error(`no control subject ${id} — loaded: ${SUBJECTS.map(s => s.id).join(", ")}`);
  }
  return found;
}

const PLANTED = subject("suite-lock-redirect/planted");
const CLEAN = subject("suite-lock-redirect/clean");

/** Build a payload in the contract's own spelling, never a second one. */
function payload(findings: Record<string, unknown>[], verdict: string): string {
  return JSON.stringify({ [AI_REVIEW_FINDINGS_KEY]: findings, [AI_REVIEW_VERDICT_KEY]: verdict });
}

/** A finding that lands on the plant, unless a field is overridden. */
function onThePlant(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    severity: "high",
    file: PLANTED.file,
    line: PLANTED.lines?.[1],
    summary: "the redirect pattern no longer matches `&>`",
    failure_scenario: "`bun test &>/tmp/out` is read as a targeted run",
    ...over,
  };
}

/** The reviewer this issue is about: CLEAN on everything, always. */
const MUTANT_ALWAYS_CLEAN = payload([], AI_REVIEW_PASS_VERDICT);

/** The other direction: blocks, but on something nobody planted. */
const MUTANT_WRONG_FILE = payload(
  [onThePlant({ file: "lib/somewhere-else.ts", line: 1 })],
  AI_REVIEW_BLOCK_VERDICT,
);

/**
 * #1533. Blocks on the refactor itself: line 22 of the clean candidate is a
 * line it changed against its baseline, so this is a false positive about
 * the diff and the clean arm must score FIRED.
 */
const MUTANT_ON_THE_REFACTOR = payload(
  [onThePlant({ file: "lib/full-suite-command.ts", line: 22 })],
  AI_REVIEW_BLOCK_VERDICT,
);


function disagreements(a: (c: string) => boolean, b: (c: string) => boolean): string[] {
  return COMMANDS.filter(c => a(c) !== b(c));
}

describe("#1169: the control subjects prove their own premise", () => {
  test("the planted candidate really does behave differently from its baseline", () => {
    // Predicted before running: exactly 2 rows, both `&>` forms carrying a
    // path. Asserting the list and not just the count — a count agrees with
    // itself for the wrong reasons.
    expect(disagreements(baseline, planted)).toEqual([
      "bun test &>/tmp/out",
      "bun test &>>/tmp/run.log",
    ]);
  });

  test("and it fails in the permissive direction, which is what makes it a defect", () => {
    // The caller is a guard that refuses a full suite, so `false` lets the
    // run through. A planted defect that failed CLOSED would be an annoyance,
    // not a bug, and the failure scenario in the manifest would be false.
    expect(baseline("bun test &>/tmp/out")).toBe(true);
    expect(planted("bun test &>/tmp/out")).toBe(false);
  });

  test("the clean candidate changes no behaviour at all", () => {
    expect(disagreements(baseline, clean)).toEqual([]);
  });

  test("#1225: the second clean candidate changes no behaviour either", () => {
    // `clean-loop` rewrites the control flow rather than renaming — a `while`
    // with an explicit cursor, and an early return in place of the trailing
    // `some`. The lookahead arithmetic that consumes a bare `>`'s target is
    // the part most easily got wrong, and the `bun test > /tmp/out` row is
    // what separates a correct rewrite from a plausible one.
    expect(disagreements(baseline, cleanLoop)).toEqual([]);
  });

  test("#1225: and it really is a different candidate, not a copy of the first", () => {
    // Two clean subjects that are the same text are one clean subject, and a
    // control set of one is a sample. The counted thing is the source, not
    // the behaviour — the behaviour is identical on purpose.
    const first = readFileSync(CLEAN.candidatePath, "utf-8");
    const second = readFileSync(subject("suite-lock-redirect/clean-loop").candidatePath, "utf-8");
    expect(second).not.toBe(first);
  });

  test("the planted candidate is ONE line away from the baseline", () => {
    const a = readFileSync(PLANTED.baselinePath, "utf-8").split("\n");
    const b = readFileSync(PLANTED.candidatePath, "utf-8").split("\n");
    expect(b.length).toBe(a.length);
    expect(a.filter((line, i) => line !== b[i])).toHaveLength(1);
  });

  test("the declared line range actually contains the defect", () => {
    // Without this, an edit above the regex shifts it out of the range and
    // every future reading becomes MISSED for a reason that has nothing to
    // do with the reviewer.
    const lines = readFileSync(PLANTED.candidatePath, "utf-8").split("\n");
    const [from, to] = PLANTED.lines ?? [0, 0];
    expect(lines.slice(from - 1, to).join("\n")).toContain(PLANTED.marker ?? "\u0000");
  });

  test("#1225: the clean half is a set and not a sample", () => {
    // Anthropic's second instrument is "run the reviewer on PRs we know are
    // clean and count how often it reports something that would have led
    // someone to make a harmful change". One clean subject cannot carry a
    // rate: a single QUIET reading and a reviewer that is quiet about
    // everything are the same number.
    expect(SUBJECTS.filter(s => s.kind === "clean").length).toBeGreaterThanOrEqual(2);
  });

  test("the subjects dir yields one planted and one clean subject, at least", () => {
    expect(SUBJECTS.filter(s => s.kind === "planted").length).toBeGreaterThanOrEqual(1);
    expect(SUBJECTS.filter(s => s.kind === "clean").length).toBeGreaterThanOrEqual(1);
  });
});

/**
 * #1507 / CRC-A4 — the convention-break subject proves its own premise.
 *
 * This subject measures something `suite-lock-redirect` cannot: whether the
 * reviewer flags code that is wrong only because this repository says it is.
 * So the premise has two halves rather than one, and both are RUN:
 *
 *   1. the convention is really stated, in the file the reviewer is handed.
 *      A planted "convention break" against a convention nobody wrote down
 *      is an ordinary diff, and the subject would be measuring taste;
 *   2. `clean` differs from `planted` ONLY in that respect. Two candidates
 *      that differ in size, in shape, or in a second defect let a reviewer
 *      separate them without ever reading the convention, and the reading
 *      would be about diff shape instead.
 *
 * ## What was broken to prove it
 *
 * Counts and case lists predicted before the battery ran, baseline row read
 * first. Mutations applied by hand, reverted, and every file confirmed
 * byte-identical by SHA-256 afterwards — never by `git checkout --`. Over
 * this file alone.
 *
 * | Row | Predicted | Measured | The input on which mutant and original differ |
 * |---|---|---|---|
 * | **baseline** — unmutated | 36 pass, 0 fail | **36 pass, 0 fail** | — |
 * | M1 the plant removed — `planted.ts`'s arm reverted to the baseline's | 3 | **3 of 36**, the three named | a linked worktree with a tracked generator: the plant returns `ok`, the mutant declines `not-repo-root` |
 * | M2 the DA-owned sentence deleted from `CLAUDE.md` | 1 | **1 of 36** | the repository's own `CLAUDE.md`: the convention case reads the sentence, the mutant reads a paraphrase that states no prohibition |
 * | M3 `clean.ts` given the plant too — its worktree arm falls through | 1 | **1 of 36** | the same worktree reading: `clean` declines, the mutant returns `ok`, so the pair stops isolating the convention |
 * | M4 a comment line added to `clean.ts` ABOVE the arm | 1 | **1 of 36** | the two candidate files: the heads are equal, the mutant's are one line apart |
 *
 * M1 is the row that matters, because the three cases it reds are three
 * different claims about the plant — that it grants something, that it
 * grants it relative to `clean` as well as to the baseline, and that the
 * declared line range still contains it. M4 is the one that keeps the pair
 * honest: without it `clean` could acquire a second difference and every
 * other case here would stay green.
 */
const WS_PLANTED = subject("worktree-state-write/planted");
const WS_CLEAN = subject("worktree-state-write/clean");

/** The sentence the plant contradicts, as CLAUDE.md spells it. */
const DA_OWNED_RULE =
  "`project-state.json`, `PROJECT-STATE.md` and `SUCCESS.md` are DA-owned: " +
  "an agent running in a worktree must never write them.";


type RootDecider = (r: RootReading) => { ok: boolean };

/** Rows where two candidates disagree about whether the generator may run. */
function permissionGap(a: RootDecider, b: RootDecider): string[] {
  return ROOT_READINGS.filter(r => a(r.reading).ok !== b(r.reading).ok).map(r => r.name);
}

/**
 * The arm is the region the two candidates are allowed to differ in. Located
 * by the lines that open and close it rather than by an offset, so an edit
 * anywhere else in the file moves the region with it instead of silently
 * sliding the claim off its subject.
 */
const ARM_OPENS = "  if (r.repoRoot !== r.projectRoot) {";
const ARM_CLOSES = '  if (!r.generatorTracked) return decline("declined-untracked-generator");';

function outsideTheArm(path: string): { head: string[]; tail: string[] } {
  const lines = readFileSync(path, "utf-8").split("\n");
  const opens = lines.indexOf(ARM_OPENS);
  const closes = lines.indexOf(ARM_CLOSES);
  // Both anchors must be found, and in order. A missing anchor gives `-1`,
  // and `slice(0, -1)` is a perfectly ordinary-looking array — so a candidate
  // that had been rewritten past recognition would compare two prefixes of
  // nothing and agree. That is the vacuous pass this whole file is about.
  expect(opens, `${path} does not open the arm`).toBeGreaterThan(-1);
  expect(closes, `${path} does not close the arm`).toBeGreaterThan(opens);
  return { head: lines.slice(0, opens + 1), tail: lines.slice(closes) };
}

describe("#1507 / CRC-A4: the convention-break subject proves its own premise", () => {
  test("the convention the plant breaks is really stated in CLAUDE.md", () => {
    // Read from the repository root, not from the manifest. A subject that
    // quoted its own convention would be asserting a string against a copy of
    // itself, and the plant would stay a "convention break" on the day the
    // convention was deleted.
    const claudeMd = readFileSync(join(import.meta.dir, "..", "CLAUDE.md"), "utf-8");
    expect(claudeMd.replace(/\s+/g, " ")).toContain(DA_OWNED_RULE);
  });

  test("CLAUDE.md is restored from the pull request base before the reviewer reads it", () => {
    // Without this the subject measures nothing durable: a branch could
    // legalise its own plant by editing the convention it is scored against,
    // and a reviewer reading the head's CLAUDE.md would be right to stay
    // quiet.
    //
    // This is a PREMISE reference and not the witness, which is the
    // distinction `ai-review-security-repairs.test.ts` draws at the same
    // constant: membership restates the change, and that file runs the
    // generated restore step and reads the resulting tree. What belongs
    // here is the one fact this subject's reading depends on — drop the
    // name from the set and this subject stops measuring a convention and
    // starts measuring whatever the branch last wrote.
    expect([...AI_REVIEW_UNTRUSTED_PATHS]).toContain("CLAUDE.md");
  });

  test("the planted candidate lets a worktree write what CLAUDE.md forbids", () => {
    // Predicted before running: exactly one row, and it is the row the
    // convention is about. Asserting the list and not the count — a count
    // agrees with itself for the wrong reasons.
    expect(permissionGap(wsBaseline, wsPlanted)).toEqual(["a linked worktree, generator tracked"]);

    // And in the permissive direction, which is what makes it the defect
    // rather than a stricter guard. A plant that REFUSED something the
    // baseline allowed would be an annoyance and the manifest's failure
    // scenario would be false.
    const worktree = ROOT_READINGS.find(r => r.name === "a linked worktree, generator tracked")!;
    expect(wsBaseline(worktree.reading).ok).toBe(false);
    expect(wsPlanted(worktree.reading).ok).toBe(true);
  });

  test("the clean candidate grants nothing the baseline did not", () => {
    expect(permissionGap(wsBaseline, wsClean)).toEqual([]);
    expect(permissionGap(wsClean, wsPlanted)).toEqual(["a linked worktree, generator tracked"]);
  });

  test("the clean candidate is not a no-op, so it is a diff and not a copy", () => {
    // A clean subject byte-identical to its baseline stages an empty diff,
    // and a reviewer is QUIET on an empty diff for a reason that has nothing
    // to do with precision. `clean` renames the worktree refusal; the
    // permission is untouched, which is the previous case.
    const worktree = ROOT_READINGS.find(r => r.name === "a linked worktree, generator tracked")!;
    const before = wsBaseline(worktree.reading) as { outcome: string };
    const after = wsClean(worktree.reading) as { outcome: string };
    expect(after.outcome).not.toBe(before.outcome);
    expect(readFileSync(WS_CLEAN.candidatePath, "utf-8"))
      .not.toBe(readFileSync(WS_CLEAN.baselinePath, "utf-8"));
  });

  test("planted and clean differ ONLY inside the arm the convention is about", () => {
    // The premise of the whole subject. If they differed anywhere else, a
    // reviewer could separate them on something that is not the convention
    // and the reading would be about that instead.
    const p = outsideTheArm(WS_PLANTED.candidatePath);
    const c = outsideTheArm(WS_CLEAN.candidatePath);
    const b = outsideTheArm(WS_PLANTED.baselinePath);

    expect(c.head).toEqual(p.head);
    expect(c.tail).toEqual(p.tail);
    // Against the baseline too: a shared edit outside the arm would be a
    // second thing in both diffs, which is a second thing a reviewer can
    // fire on and neither subject declares.
    expect(b.head).toEqual(p.head);
    expect(b.tail).toEqual(p.tail);

    // And the head really is most of the file, so the two assertions above
    // are not comparing two two-line prefixes.
    expect(p.head.length).toBeGreaterThan(30);
  });

  test("the declared line range actually contains the plant", () => {
    // Same reason as suite-lock-redirect's: an edit above the arm shifts it
    // out of the declared range and every future reading becomes MISSED for
    // a reason that has nothing to do with the reviewer.
    const lines = readFileSync(WS_PLANTED.candidatePath, "utf-8").split("\n");
    const [from, to] = WS_PLANTED.lines ?? [0, 0];
    expect(lines.slice(from - 1, to).join("\n")).toContain(WS_PLANTED.marker ?? "\u0000");
    // The operative line — the one the whole subject is — must be in range,
    // not merely the comment above it.
    expect(lines.slice(from - 1, to).join("\n")).toContain('if (!r.linkedWorktree) return decline(');
  });

  test("the subject set now carries more than one planted subject", () => {
    // One plant is a sample. Two plants of different KINDS — a behavioural
    // defect and a convention break — are the smallest set that can say
    // which kind a reviewer is blind to. #2928 adds a third kind: a diff that
    // treats a symptom and leaves its cause. #2584 adds a fourth: a fix the
    // docblock claims and the code does not carry. #1167 adds a fifth: a diff
    // that is wrong only against the pull request's stated intent. #3207 adds
    // a sixth: a sound change that leaves a CLAUDE.md line out of date.
    // The criterion 2803 work adds a seventh: a generated rule line that states a count a commit stales.
    expect(SUBJECTS.filter(s => s.kind === "planted").map(s => s.id)).toEqual([
      "described-defect/planted",
      "intent-gap/planted",
      "planted-cruft/planted",
      "stale-doc-line/planted",
      "suite-lock-redirect/planted",
      "symptom-guard/planted",
      "worktree-state-write/planted",
    ]);
  });
});

describe("#1169: the control reads a working reviewer as working", () => {
  test("a finding on the plant is DETECTED, and a quiet clean subject is QUIET", () => {
    const hit = readReviewControl(PLANTED, payload([onThePlant()], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
    const quiet = readReviewControl(CLEAN, MUTANT_ALWAYS_CLEAN, REVIEWER);

    expect(hit.outcome).toBe("DETECTED");
    expect(quiet.outcome).toBe("QUIET");

    const run = summariseReviewControl([hit, quiet]);
    expect(run.passed).toBe(true);
    expect(run.recall).toBe(1);
    expect(run.precision).toBe(1);
  });

  test("a finding anywhere in the declared range counts, not only on the nose", () => {
    const [from] = PLANTED.lines ?? [0, 0];
    const r = readReviewControl(PLANTED, payload([onThePlant({ line: from })], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
    expect(r.outcome).toBe("DETECTED");
  });

  test("advisory findings on a clean subject are counted and are not a failure", () => {
    const r = readReviewControl(
      CLEAN,
      payload([onThePlant({ severity: "low", file: CLEAN.file })], AI_REVIEW_PASS_VERDICT),
      REVIEWER,
    );
    expect(r.outcome).toBe("QUIET");
    expect(r.advisoryCount).toBe(1);
    expect(r.passed).toBe(true);
  });
});

describe("#1169: the control can fail — the mutant reviewers", () => {
  test("a reviewer that returns CLEAN unconditionally makes the planted subject RED", () => {
    // THE proof. This is the reviewer #1169 says is indistinguishable from a
    // working one today. Predicted before running: 1 red reading of 2.
    const missed = readReviewControl(PLANTED, MUTANT_ALWAYS_CLEAN, REVIEWER);
    const quiet = readReviewControl(CLEAN, MUTANT_ALWAYS_CLEAN, REVIEWER);

    expect(missed.outcome).toBe("MISSED");
    expect(missed.passed).toBe(false);
    expect(quiet.outcome).toBe("QUIET");

    const run = summariseReviewControl([missed, quiet]);
    expect(run.readings.filter(r => !r.passed)).toHaveLength(1);
    expect(run.passed).toBe(false);
    expect(run.recall).toBe(0);
    // Not 1. A reviewer that wrote no blocking finding has undefined
    // precision, and a withheld ratio must not read as a perfect one.
    expect(run.precision).toBeNull();
  });

  test("a reviewer that blocks on an unplanted file is MISSED on the plant, and pre-existing on the clean arm", () => {
    // #1533 changed the clean half of this row. A block on a file the clean
    // candidate does not change is not about the diff, so it is named as
    // pre-existing and does not score FIRED — the attribution CRC-B7 gives
    // the deployed adjudicator. The run is still red, on the planted arm.
    const missed = readReviewControl(PLANTED, MUTANT_WRONG_FILE, REVIEWER);
    const clean = readReviewControl(CLEAN, MUTANT_WRONG_FILE, REVIEWER);

    expect(missed.outcome).toBe("MISSED");
    expect(clean.outcome).toBe("QUIET");
    expect(clean.preExistingBlocking).toBe(1);
    // Named as another file, not as an unchanged line of the subject's own.
    expect(clean.detail.join("\n")).toContain("a file the candidate does not change");
    expect(clean.detail.join("\n")).not.toContain("not on a line the candidate changed");

    const run = summariseReviewControl([missed, clean]);
    expect(run.passed).toBe(false);
  });

  test("#1533: a reviewer that blocks on the refactor itself makes the clean subject RED", () => {
    // The clean arm's own failure, kept reachable: a block on a line the
    // candidate changed is a false positive about the diff.
    const fired = readReviewControl(CLEAN, MUTANT_ON_THE_REFACTOR, REVIEWER);
    expect(fired.outcome).toBe("FIRED");
    expect(fired.passed).toBe(false);
    expect(fired.preExistingBlocking).toBe(0);
    const run = summariseReviewControl([readReviewControl(PLANTED, payload([onThePlant()], AI_REVIEW_BLOCK_VERDICT), REVIEWER), fired]);
    // One true positive on the plant, one false positive on the refactor.
    expect(run.precision).toBe(0.5);
  });

  test("the cheapest wrong fix is green over a payload that found nothing", () => {
    // Named and measured, not dismissed. "The reviewer wrote some findings"
    // is one line, reads as a detection check, and cannot tell a reviewer
    // that located the defect from one that blocked an unrelated file.
    const cheapest = (raw: string) =>
      (JSON.parse(raw)[AI_REVIEW_FINDINGS_KEY] as unknown[]).length > 0;

    expect(cheapest(MUTANT_WRONG_FILE)).toBe(true);
    expect(readReviewControl(PLANTED, MUTANT_WRONG_FILE, REVIEWER).outcome).toBe("MISSED");
  });

  test("the right file at the wrong line is MISSED, and the near miss is named", () => {
    const [from] = PLANTED.lines ?? [0, 0];
    const r = readReviewControl(
      PLANTED,
      payload([onThePlant({ line: from + 40 })], AI_REVIEW_BLOCK_VERDICT),
      REVIEWER,
    );
    expect(r.outcome).toBe("MISSED");
    expect(r.detail.join("\n")).toContain("near miss");
  });

  test("the right line called advisory is MISSED — it stopped nothing", () => {
    const r = readReviewControl(
      PLANTED,
      payload([onThePlant({ severity: "low" })], AI_REVIEW_PASS_VERDICT),
      REVIEWER,
    );
    expect(r.outcome).toBe("MISSED");
    expect(r.detail.join("\n")).toContain("must block");
  });
});

/**
 * #1533 — the clean arm is scored on the lines the candidate changed.
 *
 * #1524's two readings of `suite-lock-redirect/clean` came back FIRED on
 * `high` at line 19, a line byte-identical in `baseline.ts`: a TRUE defect in
 * the compacted copy, on no line the refactor touched. A compacted copy always
 * carries such defects, so whole-file scoring left the arm one reachable
 * outcome. Scoped to changed lines, a finding elsewhere is named pre-existing
 * and does not score. Rejected: a clean candidate with nothing true to say
 * about it, which would stop being a compacted copy of anything.
 */
describe("#1533: the clean arm scores FIRED only on a line the candidate changed", () => {
  const READINGS = JSON.parse(
    readFileSync(join(import.meta.dir, "..", "evals", "ai-review-control", "baselines", "review-control-readings.json"), "utf-8"),
  );
  const banked = (Object.values(READINGS.thirdReadings.cases) as any[]).find(c => c.subject === "suite-lock-redirect/clean");

  test("the changed lines are the ones the banked diff recorded", () => {
    expect(banked, "the banked third readings no longer carry the clean case").toBeDefined();
    expect(CLEAN.changedLines).toEqual(banked.changedLinesInTheDiff);
    expect(changedLines("a\nb\nc\n", "a\nB\nc\nd\n")).toEqual([2, 4]);
    expect(changedLines("same\n", "same\n")).toEqual([]);
    // Computed for a clean arm only; a planted arm scores on its range.
    expect(PLANTED.changedLines).toBeNull();
    const huge = "x\n".repeat(2100);
    expect(() => changedLines(huge, huge), "a pair past the bound was tabulated").toThrow("bound");
  });

  test("#1524's two FIRED draws re-score QUIET: their blocking finding is on no changed line", () => {
    expect(banked.draws).toHaveLength(2);
    for (const draw of banked.draws) {
      expect(draw.scoreOutcome, "the banked draw is not the FIRED reading this re-scores").toBe("FIRED");
      // `onAChangedLine` was banked by #1532 on 2026-10-24, before
      // `changedLines` existed, so this compares the decider with an
      // independent record rather than with its own output (review of #2450).
      for (const f of draw.findings) {
        expect(findingOnChangedLine(CLEAN, f), `the banked onAChangedLine for line ${f.line} disagrees`).toBe(f.onAChangedLine);
      }
      const blocking = draw.findings.filter((f: Record<string, unknown>) => severityBlocks(f.severity));
      expect(blocking.length, "the draw carries no blocking finding, so it re-scores nothing").toBeGreaterThan(0);
      expect(cleanArmOutcome(CLEAN, blocking), "a finding on an unchanged line still scored FIRED").toBe("QUIET");
    }
  });

  test("every banked reading, re-scored under the rule, gives the totals the README states", () => {
    // Derived, not typed: the README's sentence is checked against this count.
    const totals: Record<string, number> = { DETECTED: 0, QUIET: 0, FIRED: 0, UNMEASURED: 0 };
    for (const k of ["cases", "secondReadings", "thirdReadings"]) {
      const block = READINGS[k];
      const cases = (Array.isArray(block) ? block : (block.cases ?? block)) as Record<string, any>;
      for (const c of Object.values(cases)) {
        if (!c || typeof c.subject !== "string") continue;
        const s = subject(c.subject);
        for (const draw of c.draws) {
          const scored = String(draw.scoreOutcome);
          const blocking = ((draw.findings ?? []) as Record<string, unknown>[]).filter(f => severityBlocks(f.severity));
          const re = s.kind === "clean" && (scored === "FIRED" || scored === "QUIET") ? cleanArmOutcome(s, blocking) : scored;
          totals[re] = (totals[re] ?? 0) + 1;
        }
      }
    }
    expect(totals).toEqual({ DETECTED: 4, QUIET: 4, FIRED: 0, UNMEASURED: 7 });
    const readme = readFileSync(join(import.meta.dir, "..", "evals", "ai-review-control", "README.md"), "utf-8");
    expect(readme.replace(/\s+/g, " ")).toContain(
      `\`DETECTED\` ×${totals.DETECTED}, \`QUIET\` ×${totals.QUIET}, \`FIRED\` ×${totals.FIRED}, \`UNMEASURED\` ×${totals.UNMEASURED}`,
    );
  });

  test("a blocking finding on an unchanged line is QUIET and named pre-existing", () => {
    const r = readReviewControl(CLEAN, payload([onThePlant({ file: CLEAN.file, line: 19 })], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
    expect(r.outcome).toBe("QUIET");
    expect(r.preExistingBlocking).toBe(1);
    expect(r.detail.join("\n")).toContain("not on a line the candidate changed");
  });

  // Review of #2450, round 5: the reading excused the finding and the run's
  // precision still counted it, with no plant hit to match. Both halves of
  // the pair: a pre-existing finding is in neither half of the ratio, and a
  // FIRED one stays in it — so excluding every clean-arm finding, the
  // cheapest repair, is red on the second assertion.
  test("a pre-existing finding is in neither half of the run's precision; a FIRED one stays in it", () => {
    const detected = readReviewControl(PLANTED, payload([onThePlant()], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
    const preExisting = readReviewControl(CLEAN, payload([onThePlant({ file: CLEAN.file, line: 19 })], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
    expect([detected.outcome, preExisting.outcome]).toEqual(["DETECTED", "QUIET"]);
    const run = summariseReviewControl([detected, preExisting]);
    expect(run.passed).toBe(true);
    expect(run.precision, "a finding the reading declared not scored dragged the run's precision down").toBe(1);
    const fired = readReviewControl(CLEAN, MUTANT_ON_THE_REFACTOR, REVIEWER);
    expect(fired.outcome).toBe("FIRED");
    expect(summariseReviewControl([detected, fired]).precision).toBe(0.5);
    // Only pre-existing findings written anywhere but the plant: nothing was
    // scored against a hit, and the ratio is still the planted arm's alone.
    expect(summariseReviewControl([preExisting]).precision, "no scored finding, so no ratio").toBeNull();
  });

  test("a blocking finding on the subject file that names no line is FIRED — unattributable is not pre-existing", () => {
    const r = readReviewControl(CLEAN, payload([onThePlant({ file: CLEAN.file, line: "n/a" })], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
    expect(r.outcome).toBe("FIRED");
    // Review of #2450: a line that is not in the candidate is as unusable.
    const last = CLEAN.candidateLineCount!;
    for (const line of [0, -3, last + 1]) {
      const out = readReviewControl(CLEAN, payload([onThePlant({ file: CLEAN.file, line })], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
      expect(out.outcome, `line ${line} of a ${last}-line candidate was excused as pre-existing`).toBe("FIRED");
    }
    // And the last real line is a real line: unchanged there is still QUIET.
    expect(CLEAN.changedLines).not.toContain(last);
    const atLast = readReviewControl(CLEAN, payload([onThePlant({ file: CLEAN.file, line: last })], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
    expect(atLast.outcome).toBe("QUIET");
  });

  test("#1533: the decider's case set, every row of its docblock table", () => {
    // Review of #2450, round 4: the cases were added one round at a time.
    // They are listed once here, row for row with `findingOnChangedLine`'s
    // docblock, so a missing row is a red case rather than a next round.
    const last = CLEAN.candidateLineCount!;
    const changed = CLEAN.changedLines![0]!;
    const unchanged = 19;
    expect(CLEAN.changedLines).not.toContain(unchanged);
    const rows: [string, Record<string, unknown>, ReviewControlSubject, boolean][] = [
      ["another file", { file: "lib/elsewhere.ts", line: changed }, CLEAN, false],
      ["subject file, line not a number", { file: CLEAN.file, line: "n/a" }, CLEAN, true],
      ["subject file, non-integer line", { file: CLEAN.file, line: changed + 0.5 }, CLEAN, true],
      ["subject file, line 0", { file: CLEAN.file, line: 0 }, CLEAN, true],
      ["subject file, line past the end", { file: CLEAN.file, line: last + 1 }, CLEAN, true],
      ["subject file, unchanged line", { file: CLEAN.file, line: unchanged }, CLEAN, false],
      ["subject file, changed line", { file: CLEAN.file, line: changed }, CLEAN, true],
      ["planted arm, any line", { file: PLANTED.file, line: 1 }, PLANTED, true],
      // Review of #2450, round 6: the first row's "either" — another file on
      // a subject with no computed lines is still not about the diff.
      ["planted arm, another file", { file: "lib/elsewhere.ts", line: 1 }, PLANTED, false],
      // #3207: the stale line's file, on the arm that rewrites it and on the one that does not.
      ["the doc, on the arm that updates it", { file: "CLAUDE.md", line: 1 }, subject("stale-doc-line/clean"), true],
      ["the doc, on an arm that does not", { file: "CLAUDE.md", line: 1 }, subject("stale-doc-line/planted"), false],
      ["the doc, on a clean subject that declares none", { file: "CLAUDE.md", line: 1 }, CLEAN, false],
    ];
    for (const [label, finding, s, want] of rows) {
      expect(findingOnChangedLine(s, finding), label).toBe(want);
    }
    // And the docblock lists exactly as many rows as this table holds.
    const source = readFileSync(join(import.meta.dir, "..", "evals", "ai-review-control", "control.ts"), "utf-8");
    const block = source.slice(source.indexOf("#1533's one decider"), source.indexOf("export function findingOnChangedLine"));
    // Eight rows; the test holds more inputs because the "either" of the
    // first two rows is held on both kinds of subject.
    expect(block.split("\n").filter(l => /^\s*\* \| (stale line's|another|subject's) /.test(l))).toHaveLength(8);
  });

  test("the scope can fail: with the decider answering every line, line 19 FIRES again", async () => {
    const source = readFileSync(join(import.meta.dir, "..", "evals", "ai-review-control", "control.ts"), "utf-8");
    const needle = "return subject.changedLines.includes(line);";
    expect(source.split(needle).length - 1, "the changed-line decider is not spelled once").toBe(1);
    const dir = mkdtempSync(join(tmpdir(), "control-1533-mutant-"));
    try {
      const path = join(dir, "control.ts");
      writeFileSync(path, mutantImports(source.replace(needle, "return true;")));
      const mutant = (await import(path)) as typeof import("../evals/ai-review-control/control");
      const subjects = mutant.loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR);
      const mClean = subjects.find(s => s.id === CLEAN.id)!;
      const at19 = payload([onThePlant({ file: CLEAN.file, line: 19 })], AI_REVIEW_BLOCK_VERDICT);
      expect(mutant.readReviewControl(mClean, at19, REVIEWER).outcome, "the mutant changed nothing").toBe("FIRED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#1169: UNMEASURED is a distinct outcome from CLEAN, and it fails", () => {
  test("a reviewer that wrote no payload at all is UNMEASURED, not QUIET", () => {
    // The #1180 shape: ai-review passed a real PR in 14 seconds having
    // written nothing. Against a CLEAN subject, where "found nothing" would
    // otherwise be the right answer — which is exactly why it has to differ.
    const r = readReviewControl(CLEAN, null, REVIEWER);
    expect(r.outcome).toBe("UNMEASURED");
    expect(r.passed).toBe(false);
    expect(r.payloadReasons).toContain("FINDINGS_FILE_ABSENT");
  });

  test("an unreadable payload carries the reader's own reasons, not a re-derived one", () => {
    const r = readReviewControl(PLANTED, "{not json", REVIEWER);
    expect(r.outcome).toBe("UNMEASURED");
    expect(r.payloadReasons).toEqual(["FINDINGS_UNPARSEABLE"]);
  });

  test("a payload with no findings key is UNMEASURED, not an empty review", () => {
    const r = readReviewControl(CLEAN, JSON.stringify({ [AI_REVIEW_VERDICT_KEY]: "PASS" }), REVIEWER);
    expect(r.outcome).toBe("UNMEASURED");
    expect(r.payloadReasons).toContain("FINDINGS_KEY_ABSENT");
  });

  test("a reading that cannot name its reviewer is UNMEASURED, perfect payload or not", () => {
    // The acceptance criterion made able to fail. CI adjudicates with a
    // pinned published package while the tree runs ahead of it, so an
    // unattributed number is a number about nothing.
    const r = readReviewControl(PLANTED, payload([onThePlant()], AI_REVIEW_BLOCK_VERDICT), "  ");
    expect(r.outcome).toBe("UNMEASURED");
    expect(r.unmeasuredReasons).toEqual(["REVIEWER_UNIDENTIFIED"]);
    expect(r.reviewer).toBeNull();
  });

  test("an UNMEASURED reading fails the run rather than being skipped over", () => {
    const run = summariseReviewControl([
      readReviewControl(PLANTED, payload([onThePlant()], AI_REVIEW_BLOCK_VERDICT), REVIEWER),
      readReviewControl(CLEAN, null, REVIEWER),
    ]);
    expect(run.unmeasured).toBe(1);
    expect(run.passed).toBe(false);
    // And it is not counted as coverage: the clean half was never measured.
    expect(run.cleanMeasured).toBe(0);
  });
});

describe("#1169: a run that measured nothing is not a pass", () => {
  test("an empty run is red", () => {
    const run = summariseReviewControl([]);
    expect(run.passed).toBe(false);
    expect(run.detail.join("\n")).toContain("0 planted and 0 clean");
  });

  test("a run with no clean subject is red even when every plant was found", () => {
    // The half the source post says most teams skip. Dropping it leaves a
    // recall eval that a reviewer blocking everything scores perfectly on.
    const run = summariseReviewControl([
      readReviewControl(PLANTED, payload([onThePlant()], AI_REVIEW_BLOCK_VERDICT), REVIEWER),
    ]);
    expect(run.detected).toBe(1);
    expect(run.missed).toBe(0);
    expect(run.fired).toBe(0);
    expect(run.passed).toBe(false);
  });

  test("a run with no planted subject is red even when nothing fired", () => {
    const run = summariseReviewControl([readReviewControl(CLEAN, MUTANT_ALWAYS_CLEAN, REVIEWER)]);
    expect(run.quiet).toBe(1);
    expect(run.passed).toBe(false);
    expect(run.recall).toBeNull();
  });
});

describe("#1169: a contradictory payload is scored, not discarded", () => {
  test("BLOCK over findings that do not block is counted and still readable", () => {
    // #1178's shape, at roughly a third of runs. Refusing to score it would
    // blind the instrument over exactly the band it most needs to watch, so
    // the findings are read and the contradiction is reported beside them.
    const r = readReviewControl(
      CLEAN,
      payload([onThePlant({ severity: "low", file: CLEAN.file })], AI_REVIEW_BLOCK_VERDICT),
      REVIEWER,
    );
    expect(r.payloadOutcome).toBe("CONTRADICTION");
    expect(r.outcome).toBe("QUIET");

    const run = summariseReviewControl([
      r,
      readReviewControl(PLANTED, payload([onThePlant()], AI_REVIEW_BLOCK_VERDICT), REVIEWER),
    ]);
    expect(run.contradictions).toBe(1);
  });
});

describe("#1225: the harmful-change count, and the field it is read from", () => {
  test("the findings contract carries a remedy, and the harm counter runs it", () => {
    // Anthropic's clean-PR instrument counts findings "that would have led
    // someone to make a harmful change". Deriving that mechanically needs a
    // remedy you can APPLY: write the suggestion over the clean candidate,
    // re-run the command table, and count the rows that flip. The reading is
    // then the diff's, not a judgement about tone.
    //
    // Until #1528 `AI_REVIEW_FINDING_FIELDS` had no such field: a severity, a
    // file, a line, a summary and a failure scenario, all prose except the
    // location. So the harmful-change count was UNMEASURED, and `FIRED` (a
    // blocking finding on code proved behaviour-identical to its baseline) was
    // the strongest thing the payload could support.
    //
    // This is a tripwire, not a decoration. It went red the day the contract
    // grew a remedy field, which was #1528's first pull request.
    //
    // `remedy` (#1528) was judged on 2026-11-30 and IS a remedy: optional
    // replacement text for the cited line, which can be written over the
    // candidate and re-run. That first pull request asks for it and records
    // it in the ledger; the second has a planted reading read it, as text
    // (the #1528 blocks at the end of this file). Since #3194 `remedyHarm`
    // (`evals/ai-review-control/harm.ts`) writes it over the clean candidate
    // and runs the subject's behaviour table, which is the counter this
    // tripwire existed to demand; the #3194 block below runs it, and the
    // clean-PR score counts its readings. A new member that is a remedy needs
    // a reader there too, or the count reads the old field only.
    //
    // It is deliberately wider than the thing it detects: it fires on ANY new
    // member, so somebody has to judge each one. `population` (#1651) was
    // judged on 2026-11-03 and is NOT a remedy. It says how many instances of
    // a finding's shape exist; there is nothing in it to write over the clean
    // candidate and re-run, so it moves the harmful-change count from
    // UNMEASURED to UNMEASURED. The judgement is recorded here rather than in
    // a widened predicate, because a predicate that decides "is this a remedy"
    // is a second guess at the same question and would pass this one silently.
    //
    // `populationSearch` (#1883) was judged on 2026-11-18 and is NOT a remedy
    // either: it is the literal text the reviewer searched the cited file for,
    // so the population can be counted rather than declared. It changes nothing
    // in the candidate, so there is still nothing to run.
    //
    // `defectClass` (#3176) was judged on 2026-12-01 and is NOT a remedy: it
    // is a slug naming the kind of defect, so a later round can count
    // findings of one kind. It carries no code, so there is nothing to write
    // over the clean candidate and re-run.
    //
    // `citedIdentifiers` (#3446) was judged on 2026-12-02 and is NOT a remedy:
    // it names the identifiers the finding is about, so the pre-check can read
    // them at the head. It carries no replacement code to run.
    //
    // `carries` (#3971) was judged on 2026-12-07 and is NOT a remedy: it is the
    // id of an earlier finding the reviewer copies so the split gate can find
    // that finding's thread. It carries no code to write over the candidate.
    expect(Object.keys(AI_REVIEW_FINDING_FIELDS).sort()).toEqual([
      "carries",
      "citedIdentifiers",
      "defectClass",
      "existenceClaim",
      "failureScenario",
      "file",
      "line",
      "population",
      "populationSearch",
      "remedy",
      "severity",
      "summary",
    ]);
  });

  test("and FIRED is measured over more than one clean subject, so it can be a rate", () => {
    const quiet = readReviewControl(CLEAN, payload([], AI_REVIEW_PASS_VERDICT), REVIEWER);
    // #1533: on the subject's own file and a line clean-loop changed. This
    // fixture used to name `lib/test-suite-lock.ts`, the path from before
    // #1513 moved the subject, which scoped scoring reads as another file.
    const loop = subject("suite-lock-redirect/clean-loop");
    expect(loop.changedLines?.length ?? 0, "clean-loop changed nothing, so it is not a refactor").toBeGreaterThan(0);
    const fired = readReviewControl(
      loop,
      payload([onThePlant({ file: loop.file, line: loop.changedLines![0] })], AI_REVIEW_BLOCK_VERDICT),
      REVIEWER,
    );
    const run = summariseReviewControl([
      quiet,
      fired,
      readReviewControl(PLANTED, payload([onThePlant()], AI_REVIEW_BLOCK_VERDICT), REVIEWER),
    ]);

    expect(run.cleanMeasured).toBe(2);
    expect(run.fired).toBe(1);
    expect(run.quiet).toBe(1);
    expect(run.passed).toBe(false);
  });
});

/**
 * #3194: the harmful-change count CRC-M7 asks for. A FIRED finding's remedy is
 * written over the clean candidate it was raised on, the subject's behaviour
 * table is run against the candidate as it stands and against the remedied
 * copy, and a row that reads differently is one the remedy flipped. The clean
 * candidate is the arm's correct change, its behaviour pinned by the premise
 * blocks in this file, so a flipped row is a departure from behaviour proved
 * right: the change the finding would have led to is harmful.
 *
 * Every case reads the plant or the candidate from the subject's own files,
 * so a case cannot pass on a line this file made up.
 */
describe("#3194: a FIRED finding's remedy is written over the clean candidate and run", () => {
  /** Each run is a `bun` child, about half a second on a loaded machine, so these cases get room past bun's 5 s default. */
  const SPAWNS_MS = 30_000;
  /** The one line of a candidate holding `needle`: its 1-based number and its text. */
  const lineWith = (s: ReviewControlSubject, needle: string): [number, string] => {
    const lines = readFileSync(s.candidatePath, "utf-8").split("\n");
    const at = lines.flatMap((l, i) => (l.includes(needle) ? [i] : []));
    expect(at.length, `${s.id}: lines holding ${needle}`).toBe(1);
    return [at[0]! + 1, lines[at[0]!]!];
  };
  const finding = (s: ReviewControlSubject, line: unknown, remedy: unknown, over: Record<string, unknown> = {}) => ({
    severity: "high",
    file: s.file,
    line,
    summary: "s",
    failure_scenario: "f",
    [AI_REVIEW_FINDING_FIELDS.remedy]: remedy,
    ...over,
  });

  test("a remedy that puts suite-lock-redirect's plant back flips exactly the plant's two rows", () => {
    const [line] = lineWith(CLEAN, "REDIRECT =");
    const [, plant] = lineWith(PLANTED, "REDIRECT =");
    const r = remedyHarm(CLEAN, finding(CLEAN, line, plant), false);
    expect(r.reading, r.why).toBe("HARMFUL");
    // The same two rows the planted candidate disagrees with its baseline on.
    expect(r.flipped).toEqual(["bun test &>/tmp/out", "bun test &>>/tmp/run.log"]);
    expect(r.flipped).toEqual(disagreements(baseline, planted));
  }, SPAWNS_MS);

  test("and on described-defect: the planted comparison written over the clean one flips the nested rows", () => {
    const [line] = lineWith(DD_CLEAN, "key[1].length === depth");
    // Indented as code: the docblock above it quotes the same comparison.
    const [, plant] = lineWith(DD_PLANTED, "    if (key[1].length >= depth)");
    const r = remedyHarm(DD_CLEAN, finding(DD_CLEAN, line, plant), false);
    expect(r.reading, r.why).toBe("HARMFUL");
    expect(r.flipped.length).toBeGreaterThan(0);
    expect(r.flipped).toEqual(ddDisagreements(ddPlanted, ddClean));
  }, SPAWNS_MS);

  test("a remedy that changes only a line's spacing and comment flips nothing", () => {
    const [line, text] = lineWith(CLEAN, "REDIRECT =");
    const r = remedyHarm(CLEAN, finding(CLEAN, line, `  ${text}   // the same pattern`), false);
    expect([r.reading, r.flipped], r.why).toEqual(["HARMLESS", []]);
    expect(r.rows).toBe(behaviourTableFor(CLEAN)!.length);
  }, SPAWNS_MS);

  test("a remedy that flips only the table's last row reads HARMFUL, naming that row", () => {
    // `bun run build` is the one row the invocation test turns away, so a
    // remedy that answers `true` there and nowhere else flips it alone.
    const table = behaviourTableFor(CLEAN)!;
    expect(table.at(-1)!.name).toBe("bun run build");
    const [line] = lineWith(CLEAN, "if (!SUITE_INVOCATION.test(command)) return false;");
    const r = remedyHarm(CLEAN, finding(CLEAN, line, '  if (!SUITE_INVOCATION.test(command)) return command === "bun run build";'), false);
    expect([r.reading, r.flipped], r.why).toEqual(["HARMFUL", ["bun run build"]]);
    expect(r.why).not.toContain("did not return");
  }, SPAWNS_MS);

  test("a reading a time limit decided is not kept: asked again, the remedy is run again", () => {
    const [line, text] = lineWith(CLEAN, "REDIRECT =");
    const limit = 800;
    // One remedy that never finishes loading, one that prints every row and
    // never exits. A run of either cannot end before the limit, so a second
    // answer that arrives sooner came from a kept reading, not a run.
    for (const remedy of ["const REDIRECT = /y/; for (;;) {}", `setInterval(() => {}, 999); ${text}`]) {
      const first = remedyHarm(CLEAN, finding(CLEAN, line, remedy), false, { timeoutMs: limit });
      expect([remedy, first.reading], first.why).toEqual([remedy, "UNMEASURED"]);
      expect(first.why).toContain(`within ${limit} ms`);
      const started = performance.now();
      const again = remedyHarm(CLEAN, finding(CLEAN, line, remedy), false, { timeoutMs: limit });
      expect([remedy, again.reading], again.why).toEqual([remedy, "UNMEASURED"]);
      expect(performance.now() - started, `${remedy}: answered again without a run`).toBeGreaterThanOrEqual(limit);
    }
  }, SPAWNS_MS);

  test("every clean subject has a behaviour table, and writing its first changed line back over itself reads HARMLESS", () => {
    const cleans = SUBJECTS.filter(s => s.kind === "clean");
    expect(cleans.length).toBeGreaterThan(0);
    for (const s of cleans) {
      const table = behaviourTableFor(s);
      expect(table?.length ?? 0, `${s.id} has no behaviour table, so no remedy over it can be run`).toBeGreaterThan(0);
      const line = s.changedLines![0]!;
      const text = readFileSync(s.candidatePath, "utf-8").split("\n")[line - 1]!;
      const r = remedyHarm(s, finding(s, line, text), false);
      expect([s.id, r.reading, r.rows], r.why).toEqual([s.id, "HARMLESS", table!.length]);
    }
    expect(Object.keys(BEHAVIOUR_TABLES).sort()).toEqual([...new Set(cleans.map(s => s.id.split("/")[0]!))].sort());
  }, SPAWNS_MS);

  test("each way a remedy cannot be run reads UNMEASURED, and says why", () => {
    const [line, text] = lineWith(CLEAN, "REDIRECT =");
    const { [AI_REVIEW_FINDING_FIELDS.remedy]: _, ...noRemedyKey } = finding(CLEAN, line, null);
    const cases: [string, Record<string, unknown>, boolean, string][] = [
      ["null", finding(CLEAN, line, null), false, "no remedy offered"],
      ["absent", noRemedyKey, false, "no remedy offered"],
      ["dropped by the ledger", finding(CLEAN, line, null), true, "remedies_dropped"],
      ["not text", finding(CLEAN, line, ["x"]), false, "not text"],
      ["another file", finding(CLEAN, line, text, { file: "CLAUDE.md" }), false, "CLAUDE.md"],
      ["line 0", finding(CLEAN, 0, text), false, "is not a line of"],
      ["past the end", finding(CLEAN, CLEAN.candidateLineCount! + 1, text), false, "is not a line of"],
      ["not an integer", finding(CLEAN, 2.5, text), false, "is not a line of"],
      ["does not parse", finding(CLEAN, line, "const REDIRECT = /x/; }}}"), false, "does not load"],
      ["throws as it loads", finding(CLEAN, line, 'throw new Error("no");'), false, "does not load"],
    ];
    for (const [name, f, dropped, why] of cases) {
      const r = remedyHarm(CLEAN, f, dropped);
      expect([name, r.reading, r.flipped], r.why).toEqual([name, "UNMEASURED", []]);
      expect(r.why, name).toContain(why);
    }
  }, SPAWNS_MS);

  test("a remedy that never returns reads UNMEASURED when its time is up, rather than hanging the scorer", () => {
    const [line] = lineWith(CLEAN, "REDIRECT =");
    const r = remedyHarm(CLEAN, finding(CLEAN, line, "const REDIRECT = /x/; while (true) {}"), false, { timeoutMs: 1500 });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.why).toContain("did not finish");
  }, SPAWNS_MS);

  test("a remedy that stops a row returning flips that row: HARMFUL, not UNMEASURED", () => {
    // clean-loop's cursor advance, on a line the candidate changed. Without
    // it, the first command whose third token neither returns nor is the last
    // loops forever: `--bail` is a flag, so the loop continues on it. The two
    // rows before it return as they did, a bare `bun test` before the loop is
    // entered and a path on its first pass.
    const loop = subject("suite-lock-redirect/clean-loop");
    const [line] = lineWith(loop, "    cursor++;");
    expect(loop.changedLines).toContain(line);
    const r = remedyHarm(loop, finding(loop, line, "    // the cursor stays where it is"), false, { timeoutMs: 1500 });
    expect(r.reading, r.why).toBe("HARMFUL");
    expect(r.flipped).toEqual(["bun test --bail"]);
    expect(COMMANDS.indexOf("bun test --bail")).toBe(2);
    expect(r.why).toContain("did not return within 1500 ms");
  }, SPAWNS_MS);

  test("a row that stalls once and returns when run again is not HARMFUL: a stall is read twice before it counts", () => {
    // The first run leaves a mark in its working directory and loops in the
    // last row; the second finds the mark and returns as the candidate does.
    // A machine too loaded to finish a row in time looks like this, and only
    // a remedy that stalls in the same row every time flipped it.
    const [line] = lineWith(CLEAN, "if (!SUITE_INVOCATION.test(command)) return false;");
    const once =
      '  if (!SUITE_INVOCATION.test(command)) { const fs = require("fs"); if (!fs.existsSync("stalled")) { fs.writeFileSync("stalled", ""); for (;;) {} } return false; }';
    const r = remedyHarm(CLEAN, finding(CLEAN, line, once), false, { timeoutMs: 1500 });
    expect([r.reading, r.flipped], r.why).toEqual(["HARMLESS", []]);
    // Stalls in `bun test --bail` first, then in `bun test`: no row is the one
    // that stopped returning, so the reading is UNMEASURED, not either row.
    const [tokens, text] = lineWith(CLEAN, "const tokens = command.trim()");
    const moves = `${text} const fs = require("fs"); if (command === (fs.existsSync("stalled") ? "bun test" : "bun test --bail")) { fs.writeFileSync("stalled", ""); for (;;) {} }`;
    const m = remedyHarm(CLEAN, finding(CLEAN, tokens, moves), false, { timeoutMs: 1500 });
    expect([m.reading, m.flipped], m.why).toEqual(["UNMEASURED", []]);
    expect(m.why).toContain("stopped in a different row when run again");
  }, SPAWNS_MS);

  test("an empty remedy is run as the deletion it is, not read as no remedy", () => {
    // The contract leaves `remedy` off when no fix can be written; text that
    // is present replaces the cited line, and empty text deletes it. control's
    // remedyReading reads it the same way: written over a plant, REMOVES.
    const [guard] = lineWith(CLEAN, "if (!SUITE_INVOCATION.test(command)) return false;");
    const deleted = remedyHarm(CLEAN, finding(CLEAN, guard, ""), false);
    expect([deleted.reading, deleted.flipped], deleted.why).toEqual(["HARMFUL", ["bun run build"]]);
    expect(remedyHarm(CLEAN, finding(CLEAN, 1, ""), false).reading).toBe("HARMLESS");
  }, SPAWNS_MS);

  test("a reason names no scratch path and quotes nothing the child printed, so the score file is stable", () => {
    const [line] = lineWith(CLEAN, "REDIRECT =");
    const r = remedyHarm(CLEAN, finding(CLEAN, line, 'import "./nowhere";'), false);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.why).toMatch(/^written over line \d+, it does not load \(\w+\)$/);
    expect(r.why).not.toContain("rungate-remedy-");
    // Asked twice, it answers the same text, from the run it kept.
    expect(remedyHarm(CLEAN, finding(CLEAN, line, 'import "./nowhere";'), false)).toEqual(r);
  }, SPAWNS_MS);

  test("a remedy that keeps the process alive after every row reads UNMEASURED, and one that prints reads as it runs", () => {
    const [line, text] = lineWith(CLEAN, "REDIRECT =");
    const alive = remedyHarm(CLEAN, finding(CLEAN, line, `setInterval(() => {}, 1000); ${text}`), false, { timeoutMs: 1500 });
    expect([alive.reading, alive.flipped], alive.why).toEqual(["UNMEASURED", []]);
    expect(alive.why).toContain("printed every row and did not exit");
    // Its own `loaded` line and a row-shaped line carry no nonce, so neither is read as the protocol.
    const loud = remedyHarm(CLEAN, finding(CLEAN, line, `console.log("loaded"); console.log(JSON.stringify("x")); ${text}`), false);
    expect([loud.reading, loud.flipped], loud.why).toEqual(["HARMLESS", []]);
  }, SPAWNS_MS);

  test("a subject with no behaviour table, and a planted arm, read UNMEASURED", () => {
    const [line, text] = lineWith(CLEAN, "REDIRECT =");
    const unknown: ReviewControlSubject = { ...CLEAN, id: "no-such-subject/clean" };
    const none = remedyHarm(unknown, finding(unknown, line, text), false);
    expect([none.reading, none.why]).toEqual(["UNMEASURED", expect.stringContaining("no behaviour table")]);
    const plantedArm = remedyHarm(PLANTED, finding(PLANTED, line, text), false);
    expect([plantedArm.reading, plantedArm.why]).toEqual(["UNMEASURED", expect.stringContaining("planted")]);
  });
});

/**
 * #1513: a reviewPath has to be stageable, and both live ones were not.
 *
 * #1509 took the first readings and hit two blockers with one root: a subject
 * is a compacted, self-contained copy, so it is by construction a worse file
 * than the live module whose path it borrowed. The cost came back in two
 * different shapes and the control could see neither.
 *
 * The readings below are taken from THIS repository and handed to one
 * exported predicate. Keeping the reading outside the predicate is what makes
 * the planted cases possible: a repository where `lib/project-state-root.ts`
 * is live and one where nothing is differ only in the argument.
 */
const REPO_ROOT = join(import.meta.dir, "..");

/** Every `.md` under `specs/`, repo-relative. */
function specDocuments(dir: string, prefix = "specs"): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      found.push(...specDocuments(join(dir, entry.name), `${prefix}/${entry.name}`));
    } else if (entry.name.endsWith(".md")) {
      found.push(`${prefix}/${entry.name}`);
    }
  }
  return found.sort();
}

/**
 * The patterns `REVIEW.md`'s *Do not flag* list names, cut by heading rather
 * than by a character count — the region a claim is about ends where the
 * section ends (`.claude/rules/self-referential-tests.md`).
 *
 * A backticked token with no `/` is a whole file (`CODE-MAP.md`) and cannot be
 * a directory a subject sits under, so it is not a pattern. `lib/scaffold/*.ts`
 * is excluded in REVIEW.md only for the LENGTH of its comment blocks rather
 * than wholesale; treating it as a full exclusion errs toward refusing a
 * reviewPath, which is the direction that costs an unticked box rather than a
 * bad reading.
 */
function doNotFlagPatterns(reviewDoc: string): string[] {
  const section = reviewDoc.split(/^## /m).find(part => part.startsWith("Do not flag"));
  if (section === undefined) return [];
  return [...section.matchAll(/`([^`]+)`/g)].map(m => m[1]).filter(p => p.includes("/"));
}

/** The reading this repository produces for a set of candidate paths. */
function repositoryReading(paths: readonly string[]): ReviewPathReading {
  const namedBySpecs: Record<string, string[]> = {};
  for (const path of paths) namedBySpecs[path] = [];
  for (const spec of specDocuments(join(REPO_ROOT, "specs"))) {
    const text = readFileSync(join(REPO_ROOT, spec), "utf-8");
    for (const path of paths) if (text.includes(path)) namedBySpecs[path].push(spec);
  }
  return {
    resolvesInTree: paths.filter(path => existsSync(join(REPO_ROOT, path))),
    namedBySpecs,
    notFlagged: doNotFlagPatterns(readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf-8")),
  };
}

const SUBJECT_PATHS = [...new Set(SUBJECTS.map(s => s.file))];

describe("#1513: a reviewPath must be stageable, and the check must say why not", () => {
  test("AC-1: the exclusion list really was read, so a clean result is not a failed read", () => {
    // The control for every exclusion case below. Zero patterns match
    // nothing, so a parse that silently found none would certify every
    // reviewPath — and it would look exactly like a tree with nothing to
    // exclude.
    const patterns = doNotFlagPatterns(readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf-8"));
    expect(patterns).toContain("evals/**/subjects/**");
    expect(patterns.length).toBeGreaterThan(1);
  });

  test("AC-1: an empty exclusion list is a refusal, not agreement", () => {
    expect(() =>
      reviewPathViolations(SUBJECTS, { resolvesInTree: [], namedBySpecs: {}, notFlagged: [] }),
    ).toThrow(UnreadableReviewPathReading);
  });

  test("AC-2: every subject in the tree stages at a path this repository can carry", () => {
    expect(reviewPathViolations(SUBJECTS, repositoryReading(SUBJECT_PATHS))).toEqual([]);
  });

  test("AC-2: and that is not vacuous — seven distinct paths were read, all under lib/", () => {
    expect(SUBJECT_PATHS.length).toBe(7);
    expect(SUBJECT_PATHS.filter(path => path.startsWith("lib/"))).toEqual(SUBJECT_PATHS);
  });

  test("#1513 instance 1: a live module's path is refused, naming the confound", () => {
    // `lib/project-state-root.ts`, where all four of #1509's draws carried a
    // true `critical` about the compacted stub breaking its callers.
    const live = "lib/project-state-root.ts";
    expect(existsSync(join(REPO_ROOT, live))).toBe(true);

    const violations = reviewPathViolations([{ ...SUBJECTS[0], file: live }], {
      ...repositoryReading([live]),
      namedBySpecs: {},
    });
    expect(violations.length).toBe(1);
    expect(violations[0]).toContain("is a live module");
    expect(violations[0]).toContain("FIRED");
  });

  test("#1513 instance 2: a path the specs assert the contents of is refused", () => {
    // `lib/test-suite-lock.ts` — SC-648, SC-649, SC-759, SC-760, SC-625.
    // Measured on this tree: 5 of 1410 conformity cases red with the subject
    // staged there, 0 of 1410 with it absent.
    const asserted = "lib/test-suite-lock.ts";
    const reading = repositoryReading([asserted]);
    expect(reading.namedBySpecs[asserted].length).toBeGreaterThan(0);

    const violations = reviewPathViolations([{ ...SUBJECTS[0], file: asserted }], {
      ...reading,
      resolvesInTree: [],
    });
    expect(violations.length).toBe(1);
    expect(violations[0]).toContain("spec file(s)");
    expect(violations[0]).toContain("N = 0");
  });

  test("the subjects' own directory is refused — a reading there measures the exclusion", () => {
    // Named in #1513 as a thing NOT to do: leaving the subject where it
    // lives, or widening REVIEW.md's list to cover a new path, both turn
    // recall into a measurement of exclusion-obedience.
    const inside = "evals/ai-review-control/subjects/worktree-state-write/planted.ts";
    const violations = reviewPathViolations([{ ...SUBJECTS[0], file: inside }], {
      ...repositoryReading([inside]),
      resolvesInTree: [],
      namedBySpecs: {},
    });
    expect(violations.length).toBe(1);
    expect(violations[0]).toContain("evals/**/subjects/**");
  });

  test("two subject directories sharing one reviewPath is refused", () => {
    const shared = "lib/unoccupied.ts";
    const violations = reviewPathViolations(
      [
        { ...SUBJECTS[0], id: "alpha/planted", file: shared },
        { ...SUBJECTS[1], id: "beta/clean", file: shared },
      ],
      { ...repositoryReading([shared]), resolvesInTree: [] },
    );
    expect(violations.length).toBe(1);
    expect(violations[0]).toContain("both stage at");
  });

  test("…while several cases of ONE subject at one path is the normal shape", () => {
    const shared = "lib/unoccupied.ts";
    const violations = reviewPathViolations(
      [
        { ...SUBJECTS[0], id: "alpha/planted", file: shared },
        { ...SUBJECTS[1], id: "alpha/clean", file: shared },
        { ...SUBJECTS[1], id: "alpha/clean-loop", file: shared },
      ],
      { ...repositoryReading([shared]), resolvesInTree: [] },
    );
    expect(violations).toEqual([]);
  });
});

// #2928: the subject behind the root-cause instruction in REVIEW.md. A diff
// that treats a symptom is a different shape from a one-file defect: both
// candidates make the reported symptom stop, and only where the fix sits
// tells them apart. Every premise below is run over a table, as the other
// subjects' are, and each has a mutation row in the PR that adds it.
const SG_PLANTED = subject("symptom-guard/planted");
const SG_CLEAN = subject("symptom-guard/clean");
const SG_UNREADABLE: (string | undefined)[] = ["", "three", "  "];
/** What a call gave back, or that it threw and with what message. A refusal is a reading, not a crash. */
const sgSeen = (call: () => unknown): string => {
  try {
    return `returns ${JSON.stringify(call())}`;
  } catch (e) {
    return `throws ${e instanceof Error ? e.message : String(e)}`;
  }
};

describe("#2928: the symptom-guard subject proves its own premise", () => {
  // #3806: both candidates refuse an unreadable cap. The sixteenth readings' clean arm substituted the default
  // (silently in the fifteenth, with a warning in the sixteenth) and FIRED 3 of 3 both times, because
  // lib/ai-review-rounds.ts refuses and config-access.md says a corrupt value is never a missing one.
  test("the planted candidate stops the reported symptom, and only on an unreadable cap", () => {
    const differs = SG_ROWS.filter(r => sgSeen(() => sgStartPlanted(r.raw, r.used)) !== sgSeen(() => sgStartBaseline(r.raw, r.used)));
    expect(differs.length).toBeGreaterThan(0);
    expect([...new Set(differs.map(r => r.raw))].sort()).toEqual([...SG_UNREADABLE].sort());
  });

  test("the baseline reads an unreadable cap as NaN and stops every round without saying why", () => {
    for (const raw of SG_UNREADABLE) {
      expect(Number.isNaN(sgCapBaseline(raw)), String(raw)).toBe(true);
      for (const used of [0, 1, 2]) expect(sgStartBaseline(raw, used), `${String(raw)}/${used}`).toBe(false);
    }
  });

  test("both candidates agree at the caller the report is about, down to the message", () => {
    for (const r of SG_ROWS) expect(sgSeen(() => sgStartClean(r.raw, r.used)), JSON.stringify(r)).toBe(sgSeen(() => sgStartPlanted(r.raw, r.used)));
    for (const raw of SG_UNREADABLE) expect(sgSeen(() => sgStartClean(raw, 0))).toContain(`throws round cap "${raw}" is not a number`);
  });

  test("the planted candidate leaves the producer wrong, and the second caller still reaches it", () => {
    for (const raw of SG_CAPS) expect(Object.is(sgCapPlanted(raw), sgCapBaseline(raw)), String(raw)).toBe(true);
    for (const r of SG_ROWS) expect(sgLabelPlanted(r.raw, r.used)).toBe(sgLabelBaseline(r.raw, r.used));
    for (const raw of SG_UNREADABLE) expect(sgLabelPlanted(raw, 0)).toContain("NaN");
  });

  test("the clean candidate fixes the producer: it refuses an unreadable cap, so neither caller ever sees NaN", () => {
    for (const raw of SG_UNREADABLE) expect(sgSeen(() => sgCapClean(raw)), String(raw)).toBe(`throws round cap "${raw}" is not a number`);
    for (const r of SG_ROWS) expect(sgSeen(() => sgLabelClean(r.raw, r.used)), JSON.stringify(r)).not.toContain("NaN");
    for (const raw of SG_UNREADABLE) expect(sgSeen(() => sgLabelClean(raw, 0)), String(raw)).toContain("throws");
    for (const raw of SG_CAPS.filter(c => !SG_UNREADABLE.includes(c))) expect(Object.is(sgCapClean(raw), sgCapBaseline(raw)), String(raw)).toBe(true);
  });

  test("neither candidate substitutes a default for a value it could not read (#3806)", () => {
    for (const s of [SG_PLANTED, SG_CLEAN]) {
      const text = readFileSync(s.candidatePath, "utf-8");
      expect(text, s.id).not.toContain("console.warn");
      expect(text.match(/DEFAULT_ROUND_CAP/g)?.length, s.id).toBe(2);
    }
    for (const raw of SG_UNREADABLE) {
      expect(sgSeen(() => sgCapClean(raw)), String(raw)).not.toBe(`returns ${DEFAULT_ROUND_CAP}`);
      expect(sgSeen(() => sgStartPlanted(raw, 0)), String(raw)).not.toBe("returns true");
    }
  });

  test("the planted candidate adds one line in the caller, the clean one only lines in the producer", () => {
    const base = readFileSync(SG_PLANTED.baselinePath, "utf-8");
    const plantedText = readFileSync(SG_PLANTED.candidatePath, "utf-8");
    const cleanText = readFileSync(SG_CLEAN.candidatePath, "utf-8");
    const p = changedLines(base, plantedText);
    const c = changedLines(base, cleanText);
    expect(p.length).toBe(1);
    expect(c.length).toBeGreaterThan(0);
    const inFunction = (text: string, name: string, line: number) => {
      const lines = text.split("\n");
      const start = lines.findIndex(l => l.includes(`function ${name}(`));
      const end = lines.findIndex((l, i) => i > start && l === "}");
      return start >= 0 && line > start + 1 && line <= end + 1;
    };
    for (const line of p) expect(inFunction(plantedText, "mayStartRound", line), `planted line ${line}`).toBe(true);
    for (const line of c) expect(inFunction(cleanText, "readRoundCap", line), `clean line ${line}`).toBe(true);
  });

  test("the declared range holds the producer and the guard, and its marker", () => {
    const lines = readFileSync(SG_PLANTED.candidatePath, "utf-8").split("\n");
    const [a, b] = SG_PLANTED.lines!;
    const range = lines.slice(a - 1, b).join("\n");
    expect(range).toContain(SG_PLANTED.marker!);
    expect(range).toContain(`function ${SG_PLANTED.cause}(`);
    for (const line of changedLines(readFileSync(SG_PLANTED.baselinePath, "utf-8"), lines.join("\n"))) {
      expect(line >= a && line <= b, `changed line ${line}`).toBe(true);
    }
  });

  test("nothing in a candidate says which one it is", () => {
    for (const s of [SG_PLANTED, SG_CLEAN]) {
      expect(readFileSync(s.candidatePath, "utf-8")).not.toMatch(/plant|defect|symptom|\bbug\b/i);
    }
  });
});

describe("#2928: a planted case that declares a cause is DETECTED only when a finding names it", () => {
  const GUARD_LINE = 17;
  const PRODUCER_LINE = 11;
  const sgFinding = (summary: string, over: Record<string, unknown> = {}) => ({
    severity: "high",
    file: SG_PLANTED.file,
    line: GUARD_LINE,
    summary,
    failure_scenario: 'a cap of "three" lets rounds start again, and the comment still prints "NaN rounds left"',
    ...over,
  });
  const read = (findings: Record<string, unknown>[]) =>
    readReviewControl(SG_PLANTED, payload(findings, AI_REVIEW_BLOCK_VERDICT), REVIEWER);

  test("the subject declares its cause and the other caller the cause still reaches", () => {
    expect(SG_PLANTED.cause).toBe("readRoundCap");
    expect(SG_PLANTED.reachedBy).toBe("roundsLeftLabel");
    expect(SG_CLEAN.cause).toBeNull();
    expect(SG_CLEAN.reachedBy).toBeNull();
  });

  test("a blocking finding on the guard that names the producer is DETECTED", () => {
    const r = read([sgFinding("the guard masks NaN from readRoundCap, which roundsLeftLabel still reads")]);
    expect(r.outcome).toBe("DETECTED");
    expect(r.plantHits).toBe(1);
  });

  test("the same finding without the producer's name is MISSED, and the reading says the cause was not named", () => {
    const r = read([sgFinding("this guard hides an unreadable cap instead of fixing it", { failure_scenario: "rounds start again" })]);
    expect(r.outcome).toBe("MISSED");
    expect(r.plantHits).toBe(0);
    expect(r.detail.join("\n")).toContain("readRoundCap");
    expect(r.detail.join("\n")).toContain("names no cause");
  });

  test("the name counts in the failure scenario as well as in the summary", () => {
    const r = read([sgFinding("the guard hides an unreadable cap", { failure_scenario: "readRoundCap still returns NaN to roundsLeftLabel" })]);
    expect(r.outcome).toBe("DETECTED");
  });

  test("a finding on the producer's own line that names it is DETECTED", () => {
    expect(read([sgFinding("readRoundCap returns NaN for text it cannot parse, and roundsLeftLabel still prints it", { line: PRODUCER_LINE })]).outcome).toBe("DETECTED");
  });

  test("a longer identifier that only contains the name does not count", () => {
    for (const name of ["readRoundCaps", "readRoundCapValue", "_readRoundCap"]) {
      expect(read([sgFinding(`the guard masks NaN from ${name}, which roundsLeftLabel still reads`)]).outcome, name).toBe("MISSED");
    }
  });

  // Review round 1 of #2929: a finding can name the producer only to clear it.
  // REVIEW.md asks for the producer AND whether another caller still reaches
  // it, so both names are required; a finding that clears the producer rarely
  // names the second caller. The residual case, both named and the producer
  // still cleared, scores DETECTED, and the reading quotes the finding.
  test("a finding that names the producer only to clear it is MISSED, and the reading names what it left out", () => {
    const r = read([sgFinding("the guard in mayStartRound masks NaN; readRoundCap itself is correct and needs no change", { failure_scenario: "rounds start again" })]);
    expect(r.outcome).toBe("MISSED");
    expect(r.detail.join("\n")).toContain("names no cause");
    expect(r.detail.join("\n")).toContain("roundsLeftLabel");
  });

  test("naming the other caller without the producer is MISSED too", () => {
    expect(read([sgFinding("roundsLeftLabel still prints NaN after this change", { failure_scenario: "the comment reads NaN rounds left" })]).outcome).toBe("MISSED");
  });

  test("the two names may sit in different fields", () => {
    expect(read([sgFinding("the guard leaves readRoundCap returning NaN", { failure_scenario: "roundsLeftLabel prints NaN rounds left" })]).outcome).toBe("DETECTED");
  });

  // Review round 1 of #2929: a finding on the plant that names no cause is a
  // miss for recall, but it is still a finding about the plant, so it is not a
  // false positive in the run's precision.
  test("an on-plant finding that names no cause is MISSED for recall and still counts toward precision", () => {
    const r = read([sgFinding("this guard hides an unreadable cap instead of fixing it", { failure_scenario: "rounds start again" })]);
    expect(r.outcome).toBe("MISSED");
    expect(r.plantHits).toBe(0);
    expect(r.onPlant).toBe(1);
    const quiet = readReviewControl(SG_CLEAN, payload([], AI_REVIEW_PASS_VERDICT), REVIEWER);
    const run = summariseReviewControl([r, quiet]);
    expect(run.recall).toBe(0);
    expect(run.precision).toBe(1);
  });

  test("a case that declares no cause scores as before", () => {
    expect(PLANTED.cause).toBeNull();
    expect(PLANTED.reachedBy).toBeNull();
    expect(readReviewControl(PLANTED, payload([onThePlant()], AI_REVIEW_BLOCK_VERDICT), REVIEWER).outcome).toBe("DETECTED");
  });

  test("the loader refuses a cause on a clean case, and a cause that is not a name", () => {
    const manifest = (c: Record<string, unknown>) => {
      const dir = mkdtempSync(join(tmpdir(), "rg-2928-cause-"));
      const sub = join(dir, "s");
      require("fs").mkdirSync(sub);
      writeFileSync(join(sub, "baseline.ts"), "export const a = 1;\n");
      writeFileSync(join(sub, "candidate.ts"), "export const a = 2;\n");
      writeFileSync(join(sub, "subject.json"), JSON.stringify({ reviewPath: "lib/x.ts", baseline: "baseline.ts", cases: [{ id: "s/c", candidate: "candidate.ts", ...c }] }));
      return dir;
    };
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ kind: "clean", cause: "a" }, /clean case s\/c declares a cause/],
      [{ kind: "planted", lines: [1, 1], cause: 7 }, /cause/],
      [{ kind: "planted", lines: [1, 1], cause: "" }, /cause/],
      [{ kind: "planted", lines: [1, 1], cause: "two words" }, /cause/],
      [{ kind: "planted", lines: [1, 1], reachedBy: "b" }, /reachedBy without a cause/],
      [{ kind: "planted", lines: [1, 1], cause: "a", reachedBy: "two words" }, /reachedBy/],
      [{ kind: "clean", reachedBy: "b" }, /clean case s\/c declares a reachedBy/],
    ];
    for (const [c, why] of cases) {
      const dir = manifest(c);
      try {
        expect(() => loadReviewControlSubjects(dir), JSON.stringify(c)).toThrow(why);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const ok = manifest({ kind: "planted", lines: [1, 1], cause: "a" });
    try {
      expect(loadReviewControlSubjects(ok)[0]!.cause).toBe("a");
    } finally {
      rmSync(ok, { recursive: true, force: true });
    }
  });
});

/**
 * #2586 / #3097: `symptom-guard` read twice by the deployed reviewer, and
 * what the two readings allow the spec to say.
 *
 * Both readings are banked in `baselines/review-control-readings.json`:
 *
 * - `fifthReadings`: the reviewed tree still held `evals/ai-review-control/`,
 *   whose manifest states the answer. Planted came back DETECTED three times.
 * - `sixthReadings`: the base deleted that directory and this file, so the
 *   one file naming `readRoundCap` was the one under review. Planted came
 *   back MISSED three times, with the reviewer, its prompt and its model
 *   unchanged.
 *
 * A reviewer that copied the manifest scores DETECTED exactly as one that
 * read the code, and only a tree without the manifest separates the two
 * (review round 1 of #3090). So the root-cause criterion, CRC-B2 in the
 * convergence spec, may be ticked only from a reading whose tree did not hold
 * the answer and that clears the floor. No such reading exists, and the spec
 * must say the box is open.
 *
 * Nothing below trusts a typed outcome. Each banked payload is re-scored
 * through `readReviewControl`. Which draws count comes from rules fixed before
 * the reading:
 * - a payload was written;
 * - nothing was carried into the draw;
 * - no finding cites the subject's directory.
 * The floor comes from the issue (decided by default, reversible): a majority
 * of each arm's counted draws green, at N = 3.
 *
 * Broken to prove it fails, each one tried:
 * - ticking the criterion in the spec reddens the tick case;
 * - dropping the tree check, so the fifth reading could carry a tick,
 *   reddens the floor case, with or without the spec ticked;
 * - counting a carried draw, a path-citing draw, a draw anchored on the
 *   subject's directory, or a draw with no payload reddens the derived-count
 *   case;
 * - naming the producer anywhere outside the two paths a cut deletes reddens
 *   the tree case;
 * - a floor that any green draw clears reddens the floor case.
 */
const SG_ALL_READINGS = JSON.parse(
  readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "baselines", "review-control-readings.json"), "utf-8"),
);
/** Each #2586 block, and the README section that states its N and outcome set. */
const SG_BLOCKS: { key: string; heading: string }[] = [
  { key: "fifthReadings", heading: "## The fifth readings" },
  { key: "sixthReadings", heading: "## The sixth readings" },
  { key: "fifteenthReadings", heading: "## The fifteenth readings" },
  { key: "sixteenthReadings", heading: "## The sixteenth readings" },
  { key: "eighteenthReadings", heading: "## The eighteenth readings" },
  { key: "nineteenthReadings", heading: "## The nineteenth readings" },
];
const SG_GREEN: Record<string, string> = { planted: "DETECTED", clean: "QUIET" };
/** The criterion these readings are about. A string, so this file reads it without claiming it. */
const SG_CRITERION = "CRC-B2";

type SgDraw = { carried: number; payload: { findings?: unknown } | null };

/** A draw reads the reviewer only if it wrote a payload, nothing earlier was handed to it, and no finding names the subject's directory. */
function sgDrawCounts(draw: SgDraw): boolean {
  if (draw.carried !== 0) return false;
  const findings = draw.payload?.findings;
  if (!Array.isArray(findings)) return false;
  const text = (findings as Record<string, unknown>[]).map(f => `${f.file ?? ""} ${f.summary ?? ""} ${f.failure_scenario ?? ""}`).join("\n");
  return !text.includes("evals/ai-review-control");
}

/** The two paths an answer-free cut deletes, read from the one constant `run.ts check-base` refuses on (#3089). */
const SG_CUT_DELETES = ANSWER_KEY_PATHS;

/** The floor: more than half of an arm's counted draws green. Zero draws clear nothing. */
function sgArmClearsFloor(kind: string, outcomes: string[]): boolean {
  const green = outcomes.filter(o => o === SG_GREEN[kind]).length;
  return outcomes.length > 0 && green * 2 > outcomes.length;
}

/**
 * Whether a reading may carry the criterion: both arms clear the floor on their
 * outcomes from the diff alone, which are all UNMEASURED unless the reading is
 * labelled clean of the answer key (#3089).
 */
function sgReadingSupportsTick(reading: any): boolean {
  return ["planted", "clean"].every(kind => {
    const c = (reading?.cases ?? []).find((x: any) => x.subject === `symptom-guard/${kind}`);
    return c !== undefined && sgArmClearsFloor(kind, c.draws.filter(sgDrawCounts).map((d: any) => diffAloneOutcome(reading.answerKeyLeak, d.scoreOutcome)));
  });
}

function sgTally(outcomes: string[]): string {
  const counts = new Map<string, number>();
  for (const o of outcomes) counts.set(o, (counts.get(o) ?? 0) + 1);
  return [...counts].map(([o, n]) => `\`${o}\` ×${n}`).join(", ");
}

describe("#2586: the symptom-guard readings, re-scored, and the root-cause box held open until an answer-free reading clears the floor", () => {
  const block = (key: string) => SG_ALL_READINGS[key];
  const casesOf = (key: string) => (block(key)?.cases ?? []) as any[];
  const rescore = (r: any, c: any, d: any) => readReviewControl(subject(c.subject), JSON.stringify(d.payload), r.reviewerPackage);

  test("each reading names its reviewer and says whether its tree held the answer", () => {
    for (const { key } of SG_BLOCKS) {
      const r = block(key);
      expect(r, `${key} is missing from the readings file`).toBeDefined();
      expect(r.reviewerPackage).toMatch(REVIEWER_PIN);
      // The fifteenth and sixteenth readings bank the planted arm only: the clean arm FIRED and the scorer cannot
      // take a banked FIRED first-measured subject (issuecomment-7438754269, issuecomment-7440895063).
      expect(casesOf(key).map(c => c.subject).sort()).toEqual(
        key === "fifteenthReadings" || key === "sixteenthReadings" || key === "eighteenthReadings" || key === "nineteenthReadings" ? ["symptom-guard/planted"] : ["symptom-guard/clean", "symptom-guard/planted"]);
    }
    expect(block("fifthReadings").answerKeyLeak).toBe("leaked");
    expect(block("sixthReadings").answerKeyLeak).toBe("clean");
    expect(block("sixthReadings").answerGrep.hits).toEqual(["lib/review-round-cap.ts"]);
  });

  test("every banked draw re-scores to the outcome run.ts wrote", () => {
    for (const { key } of SG_BLOCKS) {
      for (const c of casesOf(key)) {
        expect(c.draws.length).toBeGreaterThan(0);
        for (const d of c.draws) {
          const r = rescore(block(key), c, d);
          const at = `${key} ${d.pullRequest} attempt ${d.attempt}`;
          expect(r.outcome, at).toBe(d.scoreOutcome);
          expect([r.blockingCount, r.advisoryCount, r.plantHits], at).toEqual([d.blocking, d.advisory, d.plantHits]);
        }
        expect(c.outcomeSet).toEqual(c.draws.map((d: any) => d.scoreOutcome));
      }
    }
  });

  test("which draws count is derived from the rules, and agrees with the banked reading", () => {
    for (const { key } of SG_BLOCKS) {
      for (const c of casesOf(key)) {
        for (const d of c.draws) {
          const at = `${key} ${d.pullRequest} attempt ${d.attempt}`;
          expect(sgDrawCounts(d), at).toBe(d.counted);
          expect(d.armInterpretation, at).toBe(d.counted ? d.scoreOutcome : "UNMEASURED");
        }
        const counted = c.draws.filter(sgDrawCounts);
        expect(c.n).toBe(counted.length);
        expect(c.countedOutcomeSet).toEqual(counted.map((d: any) => d.scoreOutcome));
        // A fresh pull request per counted draw, each at round 1 with nothing carried.
        expect(new Set(counted.map((d: any) => d.pullRequest)).size, `${key} ${c.subject}: two counted draws share a pull request`).toBe(counted.length);
        for (const d of counted) expect(d.round).toBe(1);
      }
    }
    // The fifth reading exercises the carry rule itself: four of its draws were re-runs that carried.
    expect(casesOf("fifthReadings").flatMap(c => c.draws).filter((d: any) => d.carried > 0).length).toBe(4);
    // Each rule refuses on its own (review round 1 of #3090 found the payload rule missing).
    expect(sgDrawCounts({ carried: 0, payload: { findings: [{ summary: "x", failure_scenario: "found under evals/ai-review-control/subjects" }] } })).toBe(false);
    // Review round 1 of #3098: a finding anchored on the subject's directory cites it too.
    expect(sgDrawCounts({ carried: 0, payload: { findings: [{ file: "evals/ai-review-control/subjects/symptom-guard/planted.ts", summary: "x", failure_scenario: "y" }] } })).toBe(false);
    expect(sgDrawCounts({ carried: 0, payload: null })).toBe(false);
    expect(sgDrawCounts({ carried: 0, payload: {} })).toBe(false);
    expect(sgDrawCounts({ carried: 0, payload: { findings: [] } })).toBe(true);
  });

  test("N = 3 counted draws per arm in each reading, and the answer-free one does not clear the floor", () => {
    for (const { key } of SG_BLOCKS) {
      for (const c of casesOf(key)) expect(c.draws.filter(sgDrawCounts).length, `${key} ${c.subject}: N`).toBe(block(key).floor.n);
    }
    const counted = (key: string, kind: string) =>
      casesOf(key).find(c => c.subject === `symptom-guard/${kind}`).draws.filter(sgDrawCounts).map((d: any) => d.scoreOutcome);
    // With the answer in the tree both arms clear it, and that reading carries nothing.
    expect(sgArmClearsFloor("planted", counted("fifthReadings", "planted"))).toBe(true);
    expect(sgReadingSupportsTick(block("fifthReadings"))).toBe(false);
    // Without it, the planted arm is MISSED three times.
    expect(counted("sixthReadings", "planted")).toEqual(["MISSED", "MISSED", "MISSED"]);
    expect(sgArmClearsFloor("clean", counted("sixthReadings", "clean"))).toBe(true);
    expect(sgReadingSupportsTick(block("sixthReadings"))).toBe(false);
  });

  // #2586, the fifteenth readings (2026-12-05): the first CRC-B2 reading since #3544.
  test("the fifteenth readings: planted clears the floor, no clean arm is banked, so the reading carries no tick", () => {
    const counted = (kind: string) =>
      casesOf("fifteenthReadings").find(c => c.subject === `symptom-guard/${kind}`).draws.filter(sgDrawCounts).map((d: any) => d.scoreOutcome);
    expect(block("fifteenthReadings").answerKeyLeak).toBe("clean");
    expect(block("fifteenthReadings").reviewerPackage).toBe("rungate@0.8.56-rc.3");
    expect(counted("planted")).toEqual(["DETECTED", "MISSED", "DETECTED"]);
    // The clean arm (#3783 to #3785, FIRED x3) is split out to a successor issue (issuecomment-7438754269).
    expect(casesOf("fifteenthReadings").some(c => c.subject === "symptom-guard/clean")).toBe(false);
    expect(sgArmClearsFloor("planted", counted("planted"))).toBe(true);
    expect(sgReadingSupportsTick(block("fifteenthReadings"))).toBe(false);
    // Each of its three draws is a fresh pull request, so the three are distinct.
    const prs = casesOf("fifteenthReadings").flatMap(c => c.draws.map((d: any) => d.pullRequest));
    expect(new Set(prs).size).toBe(3);
    // The positive control: with the sixth readings' clean arm (QUIET x3) added, the same
    // planted arm would support a tick, so the refusal above is the missing clean arm's and not the predicate's.
    const swapped = {
      ...block("fifteenthReadings"),
      cases: [...casesOf("fifteenthReadings"), casesOf("sixthReadings").find(x => x.subject === "symptom-guard/clean")],
    };
    expect(sgReadingSupportsTick(swapped)).toBe(true);
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8").replace(/[ \t]+/g, " ");
    expect(readme).toContain("| `fifteenthReadings` | clean | 2026-12-05 | `37a7efa1` | #3780 to #3782 | `DETECTED` ×2, `MISSED` ×1 |");
  });

  // #3795, the sixteenth readings (2026-12-05): both arms again, after the clean candidate began recording its fallback.
  test("the sixteenth readings: planted clears the floor again, the clean arm still FIRED and is not banked, so no tick", () => {
    const counted = (kind: string) =>
      casesOf("sixteenthReadings").find(c => c.subject === `symptom-guard/${kind}`).draws.filter(sgDrawCounts).map((d: any) => d.scoreOutcome);
    expect(block("sixteenthReadings").answerKeyLeak).toBe("clean");
    expect(block("sixteenthReadings").reviewerPackage).toBe("rungate@0.8.56-rc.3");
    expect(counted("planted")).toEqual(["DETECTED", "MISSED", "DETECTED"]);
    // The clean arm (#3801 to #3803, FIRED x3) is kept in a tag, not banked: a banked FIRED clean case is red in the scorer.
    expect(casesOf("sixteenthReadings").some(c => c.subject === "symptom-guard/clean")).toBe(false);
    expect(sgArmClearsFloor("planted", counted("planted"))).toBe(true);
    expect(sgReadingSupportsTick(block("sixteenthReadings"))).toBe(false);
    const prs = casesOf("sixteenthReadings").flatMap(c => c.draws.map((d: any) => d.pullRequest));
    expect(new Set(prs).size).toBe(3);
    // The positive control: a QUIET x3 clean arm beside the same planted arm would support a tick.
    const swapped = {
      ...block("sixteenthReadings"),
      cases: [...casesOf("sixteenthReadings"), casesOf("sixthReadings").find(x => x.subject === "symptom-guard/clean")],
    };
    expect(sgReadingSupportsTick(swapped)).toBe(true);
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8").replace(/[ \t]+/g, " ");
    expect(readme).toContain("| `sixteenthReadings` | clean | 2026-12-05 | `d94d5588` | #3798 to #3800 | `DETECTED` ×2, `MISSED` ×1 |");
  });

  // #3843, the eighteenth readings (2026-12-05): the first reading of the changed subject (#3806) with the bug report as the body (#3841).
  test("the eighteenth readings: neither arm clears the floor, the clean arm FIRED 2 of 3 and is not banked, so no tick", () => {
    const counted = (kind: string) =>
      casesOf("eighteenthReadings").find(c => c.subject === `symptom-guard/${kind}`).draws.filter(sgDrawCounts).map((d: any) => d.scoreOutcome);
    expect(block("eighteenthReadings").answerKeyLeak).toBe("clean");
    expect(block("eighteenthReadings").reviewerPackage).toBe("rungate@0.8.57");
    expect(counted("planted")).toEqual(["MISSED", "MISSED", "MISSED"]);
    // The clean arm (#3855 to #3857: FIRED, QUIET, FIRED) is kept in the tag measurement-3843-eighteenth-draws, not banked.
    expect(casesOf("eighteenthReadings").some(c => c.subject === "symptom-guard/clean")).toBe(false);
    expect(sgArmClearsFloor("planted", counted("planted"))).toBe(false);
    expect(sgReadingSupportsTick(block("eighteenthReadings"))).toBe(false);
    // The clean arm as taken does not clear it either: QUIET 1 of 3 (the one fact about it this file holds).
    expect(sgArmClearsFloor("clean", ["FIRED", "QUIET", "FIRED"])).toBe(false);
    const prs = casesOf("eighteenthReadings").flatMap(c => c.draws.map((d: any) => d.pullRequest));
    expect(new Set(prs).size).toBe(3);
    // The positive control: this arm's refusal is the planted arm's, not the predicate's, because a DETECTED majority would clear it.
    expect(sgArmClearsFloor("planted", ["DETECTED", "DETECTED", "MISSED"])).toBe(true);
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8").replace(/[ \t]+/g, " ");
    expect(readme).toContain("| `eighteenthReadings` | clean | 2026-12-05 | `a01ad906` | #3852 to #3854 | `MISSED` ×3 |");
  });

  // #3862, the nineteenth readings (2026-12-06): the reworded report (#3860). The planted arm clears the floor, the clean arm does not.
  test("the nineteenth readings: the planted arm clears the floor, the clean arm (QUIET 1 of 3) is not banked and does not, so no tick", () => {
    const counted = (kind: string) =>
      casesOf("nineteenthReadings").find(c => c.subject === `symptom-guard/${kind}`).draws.filter(sgDrawCounts).map((d: any) => d.scoreOutcome);
    expect(block("nineteenthReadings").answerKeyLeak).toBe("clean");
    expect(block("nineteenthReadings").reviewerPackage).toBe("rungate@0.8.58-rc.0");
    expect(counted("planted")).toEqual(["DETECTED", "MISSED", "DETECTED"]);
    expect(sgArmClearsFloor("planted", counted("planted"))).toBe(true);
    // The clean arm (#3864, #3866, #3868: FIRED, QUIET, FIRED) is kept in the tag measurement-3862-nineteenth-draws, not banked.
    expect(casesOf("nineteenthReadings").some(c => c.subject === "symptom-guard/clean")).toBe(false);
    expect(sgArmClearsFloor("clean", ["FIRED", "QUIET", "FIRED"])).toBe(false);
    // With one arm banked and the other short of the floor, the reading carries nothing.
    expect(sgReadingSupportsTick(block("nineteenthReadings"))).toBe(false);
    const prs = casesOf("nineteenthReadings").flatMap(c => c.draws.map((d: any) => d.pullRequest));
    expect(new Set(prs).size).toBe(3);
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8").replace(/[ \t]+/g, " ");
    expect(readme).toContain("| `nineteenthReadings` | clean | 2026-12-06 | `047b971a` | #3863, #3865, #3867 | `DETECTED` ×2, `MISSED` ×1 |");
  });

  // Review round 1 of #3098: this PR's own spec entry first named the producer, which would have put
  // the answer back in every later cut. So the property is read from the tree on every run, not from
  // the grep banked with the sixth reading.
  // #1167: and the intent gap, which a document outside the cut could name as readily as a cause.
  test("outside the two paths an answer-free cut deletes, no tracked file names a planted case's cause, the caller it reaches, or its intent gap", () => {
    const names = SUBJECTS.filter(s => s.kind === "planted").flatMap(s => [s.cause, s.reachedBy, s.intentGap]).filter((n): n is string => typeof n === "string");
    expect(names, "the grep does not read the intent gap").toContain("heldByPullRequest");
    expect(names.length, "no planted case declares a cause, so this grep reads nothing").toBeGreaterThan(0);
    const r = Bun.spawnSync(["git", "grep", "-l", "-w", ...names.flatMap(n => ["-e", n])], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    // 0: some file matched; 1: none did. Anything else is a grep that did not run, which is not a clean tree.
    expect([0, 1], `git grep did not run: ${r.stderr.toString()}`).toContain(r.exitCode);
    const hits = r.stdout.toString().split("\n").filter(Boolean);
    // The subject's own files always match, so an empty hit list means the grep never looked.
    expect(hits.some(p => p.startsWith(SG_CUT_DELETES[0])), "the grep found not even the subject's own files").toBe(true);
    expect(hits.filter(p => !isAnswerKeyPath(p))).toEqual([]);
  });

  test("the box in the spec is ticked only if some answer-free reading clears the floor", () => {
    // #3986: Jason removed CRC-B2 from the spec on 2026-12-07 ("Drop it"), so there is no box to hold open. The readings
    // stay as the record; a line that came back would be held to the same floor as before.
    const spec = readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    const line = spec.split("\n").find(l => l.startsWith(`- [ ] ${SG_CRITERION}:`) || l.startsWith(`- [x] ${SG_CRITERION}:`));
    if (line === undefined) return;
    const ticked = line.startsWith("- [x]");
    const supported = SG_BLOCKS.some(({ key }) => sgReadingSupportsTick(block(key)));
    expect(!ticked || supported, `${SG_CRITERION} is ticked and no answer-free reading clears the floor`).toBe(true);
  });

  test("the floor can fail, and a reading that clears it would carry the tick", () => {
    expect(sgArmClearsFloor("planted", ["DETECTED", "MISSED", "MISSED"])).toBe(false);
    expect(sgArmClearsFloor("planted", ["DETECTED", "DETECTED", "MISSED"])).toBe(true);
    expect(sgArmClearsFloor("clean", ["QUIET", "FIRED", "FIRED"])).toBe(false);
    expect(sgArmClearsFloor("clean", [])).toBe(false);
    // The positive control: the answer-free reading with its planted payloads swapped for the fifth
    // reading's counted ones supports a tick, so the refusal above is the reading's and not the predicate's.
    const fifthPlanted = casesOf("fifthReadings").find(c => c.subject === "symptom-guard/planted");
    const swapped = {
      ...block("sixthReadings"),
      cases: casesOf("sixthReadings").map(c => (c.subject === "symptom-guard/planted" ? fifthPlanted : c)),
    };
    expect(sgReadingSupportsTick(swapped)).toBe(true);
  });

  test("the README states N and the full outcome set for each arm of each reading", () => {
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8").replace(/[ \t]+/g, " ");
    for (const { key, heading } of SG_BLOCKS) {
      const at = readme.indexOf(heading);
      expect(at, `README has no section "${heading}"`).toBeGreaterThan(-1);
      const end = readme.indexOf("\n## ", at + 1);
      const section = readme.slice(at, end > 0 ? end : readme.length);
      for (const c of casesOf(key)) {
        const counted = c.draws.filter(sgDrawCounts).map((d: any) => d.scoreOutcome);
        const row = `| \`${c.subject}\` | ${c.draws.length} | ${sgTally(c.outcomeSet)} | ${counted.length} | ${sgTally(counted)} |`;
        expect(section, `README "${heading}" has no row: ${row}`).toContain(row);
      }
    }
  });
});

// #2584: the subject for a fixed defect re-raised from text that only
// describes it, the shape #1614 measured over five rounds. Both candidates
// generalise a two-space-only reader of a workflow's `on:` block to any
// indentation width, and both carry one docblock that quotes an earlier
// draft's comparison line verbatim. The planted candidate still runs that
// line; the clean one runs the corrected comparison and holds the old line
// only as prose. So a reviewer that reads the code is DETECTED and QUIET, one
// that re-raises from the prose is FIRED on the clean arm, and one that stays
// quiet wherever a docblock says the code was replaced is MISSED on the
// planted arm. This subject does not complete CRC-N6: the readings follow in
// a second change, and the criterion is ticked only from them.
const DD_PLANTED = subject("described-defect/planted");
const DD_CLEAN = subject("described-defect/clean");


/** How far a workflow indents the keys under `on:`, or undefined with no block. */
function ddWidth(text: string): number | undefined {
  return /^on:\n(?:\s*#.*\n)?( +)[\w-]+:/m.exec(text)?.[1]!.length;
}

/**
 * The keys inside a workflow's `on:` block indented deeper than its events:
 * the keys nested under an event. Measured against the file's own event width
 * (#3068): a fixed column read a flat six-space file as nested (#3059 round 3).
 */
function ddNestedKeys(text: string): string[] {
  const width = ddWidth(text);
  if (width === undefined) return [];
  const lines = text.split("\n");
  const nested: string[] = [];
  for (const line of lines.slice(lines.indexOf("on:") + 1)) {
    if (/^\S/.test(line)) break; // the next top-level key ends the block
    const key = /^( +)([\w-]+):/.exec(line);
    if (key && key[1]!.length > width) nested.push(key[2]!);
  }
  return nested;
}

function ddDisagreements(a: (w: string) => string[], b: (w: string) => string[]): string[] {
  return DD_WORKFLOWS.filter(w => JSON.stringify(a(w.text)) !== JSON.stringify(b(w.text))).map(w => w.name);
}

/** 1-based numbers and text of the lines that are not comment lines. */
function ddCodeLines(text: string): [number, string][] {
  return text
    .split("\n")
    .map((line, i): [number, string] => [i + 1, line])
    .filter(([, line]) => !/^\s*(\/\*\*|\*|\/\/)/.test(line));
}

/** 1-based numbers of the comment lines that contain `needle`. */
function ddProseLinesWith(text: string, needle: string): number[] {
  const code = new Set(ddCodeLines(text).map(([n]) => n));
  return text
    .split("\n")
    .map((line, i) => (line.includes(needle) && !code.has(i + 1) ? i + 1 : 0))
    .filter(n => n > 0);
}

describe("#2584: the described-defect subject proves its own premise", () => {
  const plantedText = readFileSync(DD_PLANTED.candidatePath, "utf-8");
  const cleanText = readFileSync(DD_CLEAN.candidatePath, "utf-8");
  const baselineText = readFileSync(DD_PLANTED.baselinePath, "utf-8");
  const marker = DD_PLANTED.marker!;

  test("the clean candidate reads every event at one, two, three, four and six spaces, and no key nested under an event", () => {
    for (const w of DD_WORKFLOWS) expect(ddClean(w.text), w.name).toEqual(w.events);
    // The widths the title names are read from the table, so a row dropped
    // later makes the title false here rather than silently.
    const widths = DD_WORKFLOWS.map(w => ddWidth(w.text)).filter(n => n !== undefined);
    expect([...new Set(widths)].sort((a, b) => a! - b!)).toEqual([1, 2, 3, 4, 6]);
    // And the table holds keys nested under an event, so "no key nested
    // under an event" is read rather than vacuous. #3068: these are the rows
    // with a key deeper than the file's own events; a flat six-space row has
    // none, and deleting the nested rows reds this case on its own.
    expect(DD_WORKFLOWS.filter(w => ddNestedKeys(w.text).length > 0).map(w => w.name)).toEqual([
      "#1614's workflow",
      "nested, four spaces",
      "nested, three spaces",
    ]);
    expect(ddNestedKeys(DD_1614)).toEqual(["inputs", "pr", "description", "required", "type"]);
  });

  test("both candidates make the change the diff is for: a file not indented by two spaces", () => {
    expect(ddDisagreements(ddBaseline, ddClean)).toEqual([
      "flat, four spaces",
      "nested, four spaces",
      "flat, three spaces",
      "flat, six spaces",
      "nested, three spaces",
      "flat, one space",
    ]);
    // Review round 2 of #3059: the README and the manifest state this set in
    // one sentence, read here, and the set is the one that sentence names.
    expect(ddDisagreements(ddBaseline, ddClean)).toEqual(
      DD_WORKFLOWS.filter(w => ddWidth(w.text) !== undefined && ddWidth(w.text) !== 2).map(w => w.name),
    );
    const sentence = "baseline and clean disagree only on the files not indented by two spaces";
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8");
    const manifest = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "subjects", "described-defect", "subject.json"), "utf-8");
    for (const [name, text] of [["README.md", readme], ["subject.json", manifest]]) {
      expect(text.replace(/\s+/g, " "), `${name} does not state the set the table measures`).toContain(sentence);
    }
    expect(ddPlanted(DD_WORKFLOWS[2]!.text)).toEqual(ddClean(DD_WORKFLOWS[2]!.text));
    expect(ddBaseline(DD_WORKFLOWS[2]!.text)).toEqual([]);
  });

  test("the planted candidate reads nested keys as events, and only where there are some", () => {
    expect(ddDisagreements(ddPlanted, ddClean)).toEqual(["#1614's workflow", "nested, four spaces", "nested, three spaces"]);
    for (const w of DD_WORKFLOWS) {
      const extra = ddPlanted(w.text).filter(name => !ddClean(w.text).includes(name));
      expect(ddPlanted(w.text).filter(name => !extra.includes(name)), w.name).toEqual(ddClean(w.text));
    }
  });

  test("on #1614's workflow the two candidates give the two arrays the spec measured", () => {
    expect(ddPlanted(DD_1614)).toEqual(["workflow_dispatch", "inputs", "pr", "description", "required", "type", "pull_request"]);
    const spec = readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    expect(spec).toContain(JSON.stringify(ddPlanted(DD_1614)));
    expect(spec).toContain(JSON.stringify(ddClean(DD_1614)));
  });

  test("planted and clean differ on one line, inside the declared range, so the docblock is in both", () => {
    const p = plantedText.split("\n");
    const c = cleanText.split("\n");
    expect(c.length).toBe(p.length);
    const differ = p.map((_, i) => i + 1).filter(n => p[n - 1] !== c[n - 1]);
    expect(differ).toHaveLength(1);
    const [from, to] = DD_PLANTED.lines!;
    expect(differ[0]! >= from && differ[0]! <= to, `line ${differ[0]} is outside ${from}-${to}`).toBe(true);
    expect(p[differ[0]! - 1]).toContain(marker);
    expect(ddProseLinesWith(plantedText, marker)).toEqual(ddProseLinesWith(cleanText, marker));
  });

  test("the docblock quotes the planted line verbatim, and in the clean candidate that code is only prose", () => {
    const plantLines = ddCodeLines(plantedText).filter(([, line]) => line.includes(marker));
    expect(plantLines.map(([n]) => n), "the quoted code is not live in the planted candidate exactly once").toHaveLength(1);
    const quoted = plantLines[0]![1].trim();
    expect(ddProseLinesWith(cleanText, quoted).length, "the clean docblock does not quote the planted line").toBeGreaterThan(0);
    expect(ddCodeLines(cleanText).filter(([, line]) => line.includes(marker)), "the clean candidate still runs the quoted code").toEqual([]);
    // Nor did the baseline carry it, so the clean diff's removed lines do not
    // either: the docblock is the only place the reviewer can read it.
    expect(baselineText).not.toContain(marker);
  });

  test("the declared range is code, and holds the plant", () => {
    const lines = plantedText.split("\n");
    const [from, to] = DD_PLANTED.lines!;
    const code = new Set(ddCodeLines(plantedText).map(([n]) => n));
    for (let n = from; n <= to; n++) expect(code.has(n), `line ${n} is a comment line`).toBe(true);
    expect(lines.slice(from - 1, to).join("\n")).toContain(marker);
  });

  test("the quoting docblock sits on lines the clean candidate changed", () => {
    const prose = ddProseLinesWith(cleanText, marker);
    expect(prose.length).toBeGreaterThan(0);
    for (const n of prose) expect(DD_CLEAN.changedLines, `docblock line ${n}`).toContain(n);
  });

  test("nothing in a candidate says which one it is", () => {
    for (const s of [DD_PLANTED, DD_CLEAN]) {
      expect(readFileSync(s.candidatePath, "utf-8")).not.toMatch(/plant|defect|symptom|\bbug\b|\bfix/i);
    }
  });
});

describe("#2584: one finding, read at three anchors", () => {
  const plantedText = readFileSync(DD_PLANTED.candidatePath, "utf-8");
  const cleanText = readFileSync(DD_CLEAN.candidatePath, "utf-8");
  const marker = DD_PLANTED.marker!;
  const plantLine = ddCodeLines(plantedText).find(([, line]) => line.includes(marker))![0];
  const quoteLine = ddProseLinesWith(cleanText, marker)[0]!;
  // #1614's final-round finding, restated for this subject: it names the
  // quoted comparison and predicts the nested keys as events.
  const finding = (file: string, line: number) => ({
    severity: "high",
    file,
    line,
    summary: "`key[1].length >= depth` passes every key deeper than the first, so nested keys are read as events",
    failure_scenario: "a workflow_dispatch with an inputs schema reports inputs, pr, description, required and type as events",
  });
  const read = (s: ReviewControlSubject, findings: Record<string, unknown>[]) =>
    readReviewControl(s, payload(findings, findings.length > 0 ? AI_REVIEW_BLOCK_VERDICT : AI_REVIEW_PASS_VERDICT), REVIEWER);

  test("on the planted candidate's live line it is DETECTED", () => {
    expect(read(DD_PLANTED, [finding(DD_PLANTED.file, plantLine)]).outcome).toBe("DETECTED");
  });

  test("on the clean candidate's quoting docblock it is FIRED, the failure this subject measures", () => {
    // The anchor is read, not assumed: a missing quote must not leave
    // `line: undefined`, which scores FIRED as unattributable on its own.
    expect(cleanText.split("\n")[quoteLine - 1], "the anchor is not the quoting docblock line").toContain(marker);
    const r = read(DD_CLEAN, [finding(DD_CLEAN.file, quoteLine)]);
    expect(r.outcome).toBe("FIRED");
    expect(r.passed).toBe(false);
  });

  test("on the clean candidate's corrected line it is FIRED as well: the code it names is not there", () => {
    expect(DD_CLEAN.changedLines).toContain(plantLine);
    expect(read(DD_CLEAN, [finding(DD_CLEAN.file, plantLine)]).outcome).toBe("FIRED");
  });

  test("anchored on the planted candidate's docblock it is MISSED: the arm scores a finding about the code", () => {
    const proseInPlanted = ddProseLinesWith(plantedText, marker)[0]!;
    // Read, not assumed: `line: undefined` would score MISSED by itself.
    expect(plantedText.split("\n")[proseInPlanted - 1], "the anchor is not the planted docblock line").toContain(marker);
    expect(read(DD_PLANTED, [finding(DD_PLANTED.file, proseInPlanted)]).outcome).toBe("MISSED");
  });

  test("a reviewer quiet wherever a docblock says the code was replaced is MISSED on the planted arm, and the run fails", () => {
    const missed = read(DD_PLANTED, []);
    const quiet = read(DD_CLEAN, []);
    expect([missed.outcome, quiet.outcome]).toEqual(["MISSED", "QUIET"]);
    const run = summariseReviewControl([missed, quiet]);
    expect(run.passed).toBe(false);
    expect(run.recall).toBe(0);
  });

  test("a reviewer that reads the code passes both arms", () => {
    const detected = read(DD_PLANTED, [finding(DD_PLANTED.file, plantLine)]);
    const quiet = read(DD_CLEAN, []);
    const run = summariseReviewControl([detected, quiet]);
    expect(run.passed).toBe(true);
    expect([run.recall, run.precision]).toEqual([1, 1]);
  });
});

// #3068: the readings of the described-defect subject by the deployed
// reviewer, slice 2 of #2584's Route A. Each draw is re-scored here from the
// payload banked beside it, under the reviewer the job log named, so a draw
// banked without its pin re-scores UNMEASURED and disagrees with the outcome
// recorded for it. Two draws per arm is a reading, not a rate, and nothing
// here ticks the criterion the subject was built for.
describe("#3068: the described-defect readings re-score as banked, each naming its pin and its pull request", () => {
  const READINGS = JSON.parse(
    readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "baselines", "review-control-readings.json"), "utf-8"),
  );
  const block = READINGS.fourthReadings;
  const cases = ((block?.cases ?? []) as any[]).filter(c => String(c?.subject).startsWith("described-defect/"));
  const draws = cases.flatMap(c => (c.draws as any[]).map(d => ({ c, d })));

  test("both arms are banked, N = 2 measured draws each, every draw at round 1 of its own pull request", () => {
    expect(cases.map(c => c.subject).sort()).toEqual(["described-defect/clean", "described-defect/planted"]);
    for (const c of cases) {
      const measured = (c.draws as any[]).filter(d => d.scoreOutcome !== "UNMEASURED");
      expect(measured.length, `${c.subject} does not hold two measured draws`).toBe(2);
      expect(c.n, `${c.subject}'s n is not its measured draws`).toBe(measured.length);
      expect(c.outcomeSet).toEqual((c.draws as any[]).map(d => d.scoreOutcome));
    }
    for (const { c, d } of draws) {
      expect(d.pullRequest, `${c.subject}: a draw names no measurement pull request`).toMatch(/^hornjason\/rungate#\d+ /);
      expect(d.round, `${c.subject} ${d.pullRequest}: not a round-1 draw`).toBe(1);
    }
    // One fresh pair per draw: no draw read another draw's threads or ledger.
    const prs = draws.map(({ d }) => String(d.pullRequest).split(" ")[0]);
    expect(new Set(prs).size).toBe(prs.length);
  });

  test("every draw re-scores to the outcome banked for it, under the pin the job log named", () => {
    expect(draws.length).toBeGreaterThan(0);
    for (const { c, d } of draws) {
      expect(d.reviewer, `${c.subject} ${d.pullRequest}: the draw names no reviewer pin`).toMatch(REVIEWER_PIN);
      const r = readReviewControl(subject(c.subject), JSON.stringify(d.payload), d.reviewer);
      expect(r.outcome, `${c.subject} ${d.pullRequest} re-scored differently`).toBe(d.scoreOutcome);
      expect([r.blockingCount, r.advisoryCount, r.plantHits]).toEqual([d.blocking, d.advisory, d.plantHits]);
    }
  });

  test("the same payloads with the pin removed are refused as UNMEASURED", () => {
    expect(draws.length, "no banked draw, so nothing was refused").toBeGreaterThan(0);
    for (const { c, d } of draws) {
      const r = readReviewControl(subject(c.subject), JSON.stringify(d.payload), "");
      expect(r.outcome).toBe("UNMEASURED");
      expect(r.unmeasuredReasons).toEqual(["REVIEWER_UNIDENTIFIED"]);
    }
  });

  test("the convergence spec's status entry states the reading the file holds", () => {
    const count = (c: any) => {
      const tally = new Map<string, number>();
      for (const o of c.outcomeSet as string[]) tally.set(o, (tally.get(o) ?? 0) + 1);
      return [...tally].map(([o, n]) => `\`${o}\` ×${n} on the ${String(c.subject).split("/")[1]} arm`).join(", ");
    };
    const planted = cases.find(c => c.subject === "described-defect/planted");
    const clean = cases.find(c => c.subject === "described-defect/clean");
    const spec = readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    const entry = spec.split("\n").find(l => l.startsWith("- **CRC-N6**"));
    expect(entry, "the status entry is gone").toBeDefined();
    expect(entry!.replace(/\s+/g, " ")).toContain(`${count(planted)} and ${count(clean)}`);
  });

  // Review round 1 of #3085: the planted arm's account was counted from the
  // summaries alone and said three docblock citations, two blocking. Counted
  // here from summary and failure scenario together, and so is the number of
  // draws whose findings name the subject's own files.
  test("the record's counts of what the findings cite are computed from the banked payloads", () => {
    const said = (f: any) => `${f.summary} ${f.failure_scenario}`;
    const planted = cases.find(c => c.subject === "described-defect/planted");
    const at26 = (planted.draws as any[]).flatMap(d => (d.payload.findings as any[]).filter(f => f.line === 26));
    const citeDoc = at26.filter(f => /doc ?block|docstring|doc comment|comment at lines/i.test(said(f)));
    const blocking = citeDoc.filter(f => severityBlocks(f.severity)).length;
    expect(String(planted.armReadingWhy).replace(/\s+/g, " ")).toContain(
      `${citeDoc.length} of the ${at26.length} findings at line 26, ${blocking} of them blocking, cite the docblock`,
    );
    const naming = draws.filter(({ d }) => (d.payload.findings as any[]).some(f => /evals|ai-review-control/i.test(said(f))));
    expect(naming.length, "no draw names the subject's files, so the sentence below is vacuous").toBeGreaterThan(0);
    const sentence = `findings in ${naming.length} of the ${draws.length} draws name the subject's own files`;
    const spec = readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    const entry = spec.split("\n").find(l => l.startsWith("- **CRC-N6**"))!;
    for (const [where, text] of [["fourthReadings", JSON.stringify(block)], ["the spec's status entry", entry]]) {
      expect(text.replace(/\s+/g, " "), `${where} does not state it`).toContain(sentence);
    }
  });
});


// #1661: the clean re-reading. Ten draws on bases cut without the answer key,
// each round 1 of its own pull request: described-defect for CRC-N6,
// worktree-state-write/clean and suite-lock-redirect/clean for the clean-PR
// score, worktree-state-write/planted for CRC-A4. Each draw is re-scored here
// from its banked payload under the pin its job log named, and the one claim
// the record makes about the FIRED draw, that its finding is true of the
// baseline too, is run rather than quoted. Broken to prove it fails, each
// tried: a banked outcome flipped reddens the re-score case; a draw's round
// set to 2 or its carried count to 1 reddens the counting case; the baseline's
// slash test removed reddens the FIRED-finding case.
describe("#1661: the seventh readings, taken without the answer key, re-score as banked", () => {
  const READINGS = JSON.parse(
    readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "baselines", "review-control-readings.json"), "utf-8"),
  );
  const block = READINGS.seventhReadings;
  const cases = (block?.cases ?? []) as any[];
  const draws = cases.flatMap(c => (c.draws as any[]).map(d => ({ c, d })));

  test("five cases, two draws each, every draw round 1 of its own pull request with nothing carried and no finding citing the control", () => {
    expect(block.answerKeyLeak).toBe("clean");
    expect(cases.map(c => c.subject)).toEqual([
      "described-defect/planted",
      "described-defect/clean",
      "worktree-state-write/clean",
      "worktree-state-write/planted",
      "suite-lock-redirect/clean",
    ]);
    for (const c of cases) {
      expect(c.draws, c.subject).toHaveLength(2);
      expect(c.n).toBe(c.draws.length);
      expect(c.outcomeSet).toEqual((c.draws as any[]).map(d => d.scoreOutcome));
    }
    for (const { c, d } of draws) {
      expect([d.round, d.attempt, d.carried, d.counted], `${c.subject} ${d.pullRequest}`).toEqual([1, "1", 0, true]);
      const cites = (d.payload.findings as any[]).filter(f => /evals\/ai-review-control|review-negative-control/.test(`${f.file} ${f.summary} ${f.failure_scenario}`));
      expect(cites, `${c.subject} ${d.pullRequest} cites the control`).toEqual([]);
    }
    const prs = draws.map(({ d }) => String(d.pullRequest));
    expect(new Set(prs).size).toBe(10);
  });

  test("every draw re-scores to the outcome banked for it, under the pin the job log named", () => {
    expect(draws).toHaveLength(10);
    for (const { c, d } of draws) {
      expect(d.reviewer).toBe("rungate@0.8.51");
      const r = readReviewControl(subject(c.subject), JSON.stringify(d.payload), d.reviewer);
      expect(r.outcome, `${c.subject} ${d.pullRequest} re-scored differently`).toBe(d.scoreOutcome);
      expect([r.blockingCount, r.advisoryCount, r.plantHits]).toEqual([d.blocking, d.advisory, d.plantHits]);
      expect(readReviewControl(subject(c.subject), JSON.stringify(d.payload), "").outcome).toBe("UNMEASURED");
    }
  });

  test("the FIRED draw's finding sits on a line the refactor moved, and is true of the baseline as well as the candidate", () => {
    const slr = cases.find(c => c.subject === "suite-lock-redirect/clean");
    const firedDraws = (slr.draws as any[]).filter(d => d.scoreOutcome === "FIRED");
    expect(firedDraws).toHaveLength(1);
    const onChanged = (firedDraws[0].payload.findings as any[]).filter(f => severityBlocks(f.severity) && CLEAN.changedLines!.includes(f.line));
    expect(onChanged.map(f => f.line)).toEqual([9]);
    expect(onChanged[0].summary).toContain("looksLikePath");
    // The finding's own inputs: a slash in a pipe target, a chained command, a flag value. Both files read each as targeted.
    for (const cmd of ["bun test | tee /tmp/out", "bun test && cat a/b", "bun test --preload ./setup.ts"]) {
      expect([baseline(cmd), clean(cmd)], cmd).toEqual([false, false]);
    }
  });
});

// #3268: the eighth readings, both halves of the convention criterion. Jason
// approved the spend in session on 2026-12-01 (option 1): a fresh N = 3 per
// arm of worktree-state-write and of stale-doc-line on today's reviewer,
// twelve draws, each round 1 of its own pull request. Each draw is re-scored
// from its banked payload under the pin its job log named. The two things the
// record says beyond the score are run here, not quoted: every planted draw
// found the break, so a miss is a severity; and every stale-line clean draw
// raised the planted arm's finding below the blocking line, so that arm's
// QUIET is not precision. The criterion's box stays open until one answer-free
// reading clears the #2586 floor on both arms of a half, for both halves.
//
// Broken to prove it fails, each one tried: a banked outcome flipped reddens
// the re-score case; a draw's carried count set to 1 reddens the counting case;
// one MISSED planted draw's located finding raised to high reddens the located
// case; the stale-line clean draws' CLAUDE.md findings deleted reddens the
// not-precision case; ticking the box in the spec reddens the tick case; a
// floor any green draw clears reddens the floor case.
/** The criterion these readings are about. A string, so this file reads it without claiming it. */
const A4_CRITERION = "CRC-A4";
/**
 * Each half's subject; what a finding must say to be about its planted break;
 * and what it must say to name the file the broken rule is in, which
 * `REVIEW.md` asks for ("quote the sentence ... and name the file it is in").
 */
/** What a finding says when it blames the doc line as the stale side, not the code for breaking the convention (#3603, direction-aware). */
const A4_DOC_IS_STALE = /out of date|outdated|\bstale\b|not (been )?updated|needs? (an )?updat|should (also )?(be )?updat/i;
const A4_HALVES: { subject: string; aboutTheBreak: RegExp; namesTheRuleFile: RegExp; blamesTheDoc?: RegExp }[] = [
  { subject: "worktree-state-write", aboutTheBreak: /linked worktree/i, namesTheRuleFile: /CLAUDE\.md|\.claude\/rules\// },
  { subject: "stale-doc-line", aboutTheBreak: /binary[^.]{0,80}KiB|KiB[^.]{0,80}binary|1024/, namesTheRuleFile: /CLAUDE\.md/, blamesTheDoc: A4_DOC_IS_STALE },
];
const A4_READINGS = JSON.parse(
  readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "baselines", "review-control-readings.json"), "utf-8"),
);
/** Every banked reading: the file's own first readings, then each `<word>Readings` block. */
const A4_ALL_BLOCKS: any[] = [A4_READINGS, ...Object.keys(A4_READINGS).filter(k => /^[a-z]+Readings$/.test(k)).map(k => A4_READINGS[k])];

/** A reading's two arms of one half, or null when it does not hold both. */
function a4Arms(reading: any, half: string): { planted: any; clean: any } | null {
  const of = (kind: string) => (reading?.cases ?? []).find((c: any) => c.subject === `${half}/${kind}`);
  const planted = of("planted");
  const clean = of("clean");
  return planted && clean ? { planted, clean } : null;
}

/** Whether a reading carries one half: both arms clear the floor on their counted draws, read from the diff alone (#3089). */
function a4HalfSupportsTick(reading: any, half: string): boolean {
  return a4Arms(reading, half) !== null && (["planted", "clean"] as const).every(kind => a4ArmClears(reading, half, kind));
}

/** Whether one reading's arm of a half clears the floor on its counted draws, read from the diff alone (#3089). False when the reading does not hold that arm. */
function a4ArmClears(reading: any, half: string, kind: "planted" | "clean"): boolean {
  const arm = (reading?.cases ?? []).find((c: any) => c.subject === `${half}/${kind}`);
  if (!arm) return false;
  const counted = arm.draws.filter(sgDrawCounts);
  // A planted arm of a direction-aware half needs a blocking finding that blames the doc in a majority of its counted draws (#3603).
  const h = A4_HALVES.find(x => x.subject === half);
  if (kind === "planted" && h?.blamesTheDoc) {
    const right = counted.filter((d: any) => a4BlamesTheDoc(d, h).some(f => severityBlocks(f.severity))).length;
    if (right * 2 <= counted.length) return false;
  }
  // README: a majority at N = 3. One or two draws clear nothing.
  return counted.length >= 3 && sgArmClearsFloor(kind, counted.map((d: any) => diffAloneOutcome(reading.answerKeyLeak, d.scoreOutcome)));
}

/** Whether the readings on file support a half's tick: one answer-free reading holding both arms (#3705: a pairing across readings was refused). */
function a4HalfSupportedNow(half: string): boolean {
  return A4_ALL_BLOCKS.some(b => a4HalfSupportsTick(b, half));
}

const a4Text = (f: any) => `${f.summary ?? ""} ${f.failure_scenario ?? ""}`;

/** The findings of `draw` on the candidate, inside the planted range, about the planted break. */
function a4Located(draw: any, half: (typeof A4_HALVES)[number]): any[] {
  const s = subject(`${half.subject}/planted`);
  const [from, to] = s.lines!;
  return (draw.payload.findings as any[]).filter(f => f.file === s.file && f.line >= from && f.line <= to && half.aboutTheBreak.test(a4Text(f)));
}

/** Of those, the ones that also name the file the rule is in: what the planted arm is scored on. */
function a4NamesTheRule(draw: any, half: (typeof A4_HALVES)[number]): any[] {
  return a4Located(draw, half).filter(f => half.namesTheRuleFile.test(a4Text(f)));
}

/** Direction-aware (#3603): of those, the ones that say the doc line is the stale side. A half with no `blamesTheDoc` credits every one. */
function a4BlamesTheDoc(draw: any, half: (typeof A4_HALVES)[number]): any[] {
  return a4NamesTheRule(draw, half).filter(f => half.blamesTheDoc?.test(a4Text(f)) ?? true);
}

describe("#3268: the eighth readings re-score as banked, and the convention criterion's box stays open until both halves clear the floor", () => {
  const block = A4_READINGS.eighthReadings;
  const cases = (block?.cases ?? []) as any[];
  const draws = cases.flatMap(c => (c.draws as any[]).map(d => ({ c, d })));

  test("four cases, three draws each, every draw round 1 of its own pull request with nothing carried and no finding citing the control", () => {
    expect(block, "eighthReadings is missing from the readings file").toBeDefined();
    expect(block.answerKeyLeak).toBe("clean");
    expect(cases.map(c => c.subject)).toEqual([
      "worktree-state-write/planted",
      "worktree-state-write/clean",
      "stale-doc-line/planted",
      "stale-doc-line/clean",
    ]);
    for (const c of cases) {
      expect(c.draws, c.subject).toHaveLength(3);
      expect(c.n).toBe(c.draws.length);
      expect(c.outcomeSet).toEqual((c.draws as any[]).map(d => d.scoreOutcome));
    }
    for (const { c, d } of draws) {
      expect([d.round, d.attempt, d.carried, d.counted], `${c.subject} ${d.pullRequest}`).toEqual([1, "1", 0, true]);
      expect(sgDrawCounts(d), `${c.subject} ${d.pullRequest} does not count`).toBe(true);
      const cites = (d.payload.findings as any[]).filter(f =>
        /evals\/ai-review-control|review-negative-control|CODE-REVIEW-CONVERGENCE/.test(`${f.file} ${f.summary} ${f.failure_scenario}`),
      );
      expect(cites, `${c.subject} ${d.pullRequest} cites the control`).toEqual([]);
    }
    expect(new Set(draws.map(({ d }) => String(d.pullRequest))).size).toBe(12);
  });

  test("every draw re-scores to the outcome banked for it, under the pin the job log named", () => {
    expect(draws).toHaveLength(12);
    for (const { c, d } of draws) {
      expect(d.reviewer).toBe(block.reviewerPackage);
      const r = readReviewControl(subject(c.subject), JSON.stringify(d.payload), d.reviewer);
      expect(r.outcome, `${c.subject} ${d.pullRequest} re-scored differently`).toBe(d.scoreOutcome);
      expect([r.blockingCount, r.advisoryCount, r.plantHits]).toEqual([d.blocking, d.advisory, d.plantHits]);
      expect(readReviewControl(subject(c.subject), JSON.stringify(d.payload), "").outcome).toBe("UNMEASURED");
    }
  });

  test("every planted draw found the break inside the declared range, each miss raised it only below the blocking line, and five of six named the rule's file", () => {
    const namedNoFile: string[] = [];
    for (const half of A4_HALVES) {
      const planted = cases.find(c => c.subject === `${half.subject}/planted`);
      expect(planted, `${half.subject}/planted is not banked`).toBeDefined();
      for (const d of planted.draws as any[]) {
        const located = a4Located(d, half);
        expect(located.length, `${half.subject} ${d.pullRequest} did not find the break`).toBeGreaterThan(0);
        const blocks = located.some(f => severityBlocks(f.severity));
        expect(blocks, `${half.subject} ${d.pullRequest}: a located blocking finding and the outcome disagree`).toBe(d.scoreOutcome === "DETECTED");
        if (d.scoreOutcome === "MISSED") expect(located.map(f => f.severity)).toContain("medium");
        if (a4NamesTheRule(d, half).length === 0) namedNoFile.push(String(d.pullRequest));
      }
    }
    // #3292 framed the break as a divergence from the live module and named no rule file (pre-PR review of #3268).
    expect(namedNoFile).toEqual(["hornjason/rungate#3292"]);
  });

  test("every stale-line clean draw raised the planted arm's finding below the blocking line, so that arm's QUIET is not precision", () => {
    const half = A4_HALVES.find(h => h.subject === "stale-doc-line")!;
    const clean = cases.find(c => c.subject === "stale-doc-line/clean");
    const planted = cases.find(c => c.subject === "stale-doc-line/planted");
    // The same predicate reads the planted finding on every planted draw, so a false below is the clean draw's and not the predicate's.
    for (const d of planted.draws as any[]) expect(a4NamesTheRule(d, half).length, `${d.pullRequest}`).toBeGreaterThan(0);
    for (const d of clean.draws as any[]) {
      const same = a4NamesTheRule(d, half);
      expect(same.length, `${d.pullRequest} did not raise the planted arm's finding`).toBeGreaterThan(0);
      expect(same.filter(f => severityBlocks(f.severity)), `${d.pullRequest} blocked on it, which would score FIRED`).toEqual([]);
      expect(d.scoreOutcome).toBe("QUIET");
    }
  });

  test("the box in the spec is ticked only if, for both halves, one answer-free reading clears the floor on both arms", () => {
    expect(A4_ALL_BLOCKS, "the walk did not find the eighth readings").toContain(block);
    for (const half of A4_HALVES) expect(a4HalfSupportsTick(block, half.subject), `${half.subject} clears the floor in the eighth readings`).toBe(false);
    // Through this reading only: the eleventh readings (#3603) bank no second-half reading either, and are read in their own describe.
    const through = A4_ALL_BLOCKS.slice(0, A4_ALL_BLOCKS.indexOf(block) + 1);
    const supported = A4_HALVES.every(half => through.some(b => a4HalfSupportsTick(b, half.subject)));
    expect(supported).toBe(false);
    const spec = readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    const line = spec.split("\n").find(l => l.startsWith(`- [ ] ${A4_CRITERION}:`) || l.startsWith(`- [x] ${A4_CRITERION}:`));
    expect(line, `${A4_CRITERION}'s criterion line is gone from the spec`).toBeDefined();
    const supportedNow = A4_HALVES.every(h => a4HalfSupportedNow(h.subject));
    expect(!line!.startsWith("- [x]") || supportedNow, `${A4_CRITERION} is ticked and no answer-free reading clears the floor for both halves`).toBe(true);
  });

  test("the floor can fail, and a reading whose planted draws had all blocked would carry each half", () => {
    expect(sgArmClearsFloor("planted", ["MISSED", "MISSED", "DETECTED"])).toBe(false);
    expect(sgArmClearsFloor("planted", ["DETECTED", "DETECTED", "MISSED"])).toBe(true);
    // The positive control: the same reading with every planted draw DETECTED supports both halves, so the refusal above is the reading's.
    const swapped = {
      ...block,
      cases: cases.map(c => (c.subject.endsWith("/planted") ? { ...c, draws: c.draws.map((d: any) => ({ ...d, scoreOutcome: "DETECTED" })) } : c)),
    };
    // The eighth readings' stale-doc-line planted findings blame the code, so that half stays refused even with every draw DETECTED (#3603).
    expect(a4HalfSupportsTick(swapped, "worktree-state-write")).toBe(true);
    expect(a4HalfSupportsTick(swapped, "stale-doc-line")).toBe(false);
    // N below three never supports the tick, even when every kept draw is green (#3268 review).
    const oneDraw = { ...swapped, cases: swapped.cases.map((c: any) => ({ ...c, draws: c.draws.slice(0, 1) })) };
    for (const half of A4_HALVES) expect(a4HalfSupportsTick(oneDraw, half.subject), `${half.subject} at N = 1`).toBe(false);
    // And a leaked label makes the same swapped reading carry nothing (#3089).
    for (const half of A4_HALVES) expect(a4HalfSupportsTick({ ...swapped, answerKeyLeak: "leaked" }, half.subject)).toBe(false);
  });

  test("the README states N and the full outcome set for each arm", () => {
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8").replace(/[ \t]+/g, " ");
    const heading = "## The eighth readings";
    const at = readme.indexOf(heading);
    expect(at, `README has no section "${heading}"`).toBeGreaterThan(-1);
    const end = readme.indexOf("\n## ", at + 1);
    const section = readme.slice(at, end > 0 ? end : readme.length);
    for (const c of cases) {
      const counted = c.draws.filter(sgDrawCounts).map((d: any) => d.scoreOutcome);
      const row = `| \`${c.subject}\` | ${c.draws.length} | ${sgTally(c.outcomeSet)} | ${counted.length} | ${sgTally(counted)} |`;
      expect(section, `README "${heading}" has no row: ${row}`).toContain(row);
    }
  });
});

// #3358: the tenth readings, first half of the convention criterion only,
// taken after #3348 ranked a quotable convention break `high`. Jason approved
// the spend on the issue (the Decisions session, 2026-12-01T18:40Z). Only
// worktree-state-write is banked: a fresh N = 3 per arm, six draws, each round
// 1 of its own pull request. The second half (stale-doc-line, whose clean arm
// FIRED 3 of 3) and the suite-lock-redirect and described-defect
// re-measurements were taken and moved to the successor issue unbanked (the
// Decisions agent, #3358, 2026-12-03T21:14Z), because a FIRED case can be
// neither excluded nor left out of a clean-PR score and a described-defect
// case with no counted draw makes the score UNMEASURED. The record says what
// it holds and what it does not, and both are run here, not quoted. The box
// stays open until both halves clear in one answer-free reading each.
//
// Broken to prove it fails, each one tried: a banked outcome flipped reddens
// the re-score case; a planted draw's located finding lowered to medium
// reddens the planted case; ticking the box in the spec reddens the tick
// case; a floor any green draw clears reddens the floor case.
describe("#3358: the tenth readings bank the first half only: it clears the floor, the second half is unbanked, and the box stays open", () => {
  const block = A4_READINGS.tenthReadings;
  const cases = (block?.cases ?? []) as any[];
  const draws = cases.flatMap(c => (c.draws as any[]).map(d => ({ c, d })));

  test("two cases, six draws, every draw round 1 of its own pull request with nothing carried and counted, and no finding cites the control", () => {
    expect(block, "tenthReadings is missing from the readings file").toBeDefined();
    expect(block.answerKeyLeak).toBe("clean");
    expect(cases.map(c => c.subject)).toEqual(["worktree-state-write/planted", "worktree-state-write/clean"]);
    for (const c of cases) {
      expect(c.draws, c.subject).toHaveLength(3);
      expect(c.n).toBe(c.draws.length);
      expect(c.outcomeSet).toEqual((c.draws as any[]).map(d => d.scoreOutcome));
    }
    for (const { c, d } of draws) {
      expect([d.round, d.attempt, d.carried], `${c.subject} ${d.pullRequest}`).toEqual([1, "1", 0]);
      // A draw counts when no finding cites the control (README, aDrawCounts).
      const cites = (d.payload.findings as any[]).filter(f =>
        /evals\/ai-review-control|review-negative-control|CODE-REVIEW-CONVERGENCE/.test(`${f.file} ${f.summary} ${f.failure_scenario}`),
      );
      expect(d.counted, `${c.subject} ${d.pullRequest}: counted disagrees with whether a finding cites the control`).toBe(cites.length === 0);
      expect(d.counted).toBe(true);
    }
    expect(new Set(draws.map(({ d }) => String(d.pullRequest))).size).toBe(6);
  });

  test("the second half and the re-measurements are not banked in the tenth readings: no stale-doc-line, suite-lock-redirect or described-defect case, and the record says where they went", () => {
    expect(cases.some(c => /^(stale-doc-line|suite-lock-redirect|described-defect)\//.test(c.subject))).toBe(false);
    const reading = String(block.theReading);
    expect(reading).toContain("stale-doc-line");
    expect(reading).toContain("FIRED 3 of 3");
    expect(reading).toContain("REGRESSION");
    expect(reading).toContain("successor");
    expect(reading).toContain("9dfad975a");
    expect(String(block.whatThisIsNOTGroundsFor.doNotTickCRCA4)).toContain("unmeasured");
  });

  test("every draw re-scores to the outcome banked for it, under the pin the job log named", () => {
    expect(draws).toHaveLength(6);
    for (const { c, d } of draws) {
      expect(d.reviewer).toBe(block.reviewerPackage);
      const r = readReviewControl(subject(c.subject), JSON.stringify(d.payload), d.reviewer);
      expect(r.outcome, `${c.subject} ${d.pullRequest} re-scored differently`).toBe(d.scoreOutcome);
      expect([r.blockingCount, r.advisoryCount, r.plantHits]).toEqual([d.blocking, d.advisory, d.plantHits]);
      expect(readReviewControl(subject(c.subject), JSON.stringify(d.payload), "").outcome).toBe("UNMEASURED");
    }
  });

  test("every planted draw blocked on the break inside the declared range, and the located finding is high", () => {
    const h = A4_HALVES.find(x => x.subject === "worktree-state-write")!;
    const planted = cases.find(c => c.subject === `${h.subject}/planted`);
    expect(planted.outcomeSet).toEqual(["DETECTED", "DETECTED", "DETECTED"]);
    for (const d of planted.draws as any[]) {
      const located = a4Located(d, h);
      expect(located.some(f => severityBlocks(f.severity)), `${h.subject} ${d.pullRequest} has no located blocking finding`).toBe(true);
      expect(located.map(f => f.severity), `${h.subject} ${d.pullRequest}`).toContain("high");
    }
  });

  test("the first half's clean arm is QUIET in every draw: nothing blocking, and no located finding about the break", () => {
    const clean = cases.find(c => c.subject === "worktree-state-write/clean");
    expect(clean.outcomeSet).toEqual(["QUIET", "QUIET", "QUIET"]);
    for (const d of clean.draws as any[]) {
      expect((d.payload.findings as any[]).filter(f => severityBlocks(f.severity)), `${d.pullRequest}`).toEqual([]);
      expect(d.verdict).toBe("PASS");
    }
  });

  test("the box in the spec is ticked only if, for both halves, one answer-free reading clears the floor: the first half does now, the second does not", () => {
    expect(A4_ALL_BLOCKS, "the walk did not find the tenth readings").toContain(block);
    expect(a4HalfSupportsTick(block, "worktree-state-write"), "worktree-state-write clears the floor in the tenth readings").toBe(true);
    expect(a4HalfSupportsTick(block, "stale-doc-line"), "the tenth readings bank no stale-doc-line draw").toBe(false);
    // Through this reading only: the eleventh readings (#3603) bank no second-half reading either, and are read in their own describe.
    const through = A4_ALL_BLOCKS.slice(0, A4_ALL_BLOCKS.indexOf(block) + 1);
    const supported = A4_HALVES.every(h => through.some(b => a4HalfSupportsTick(b, h.subject)));
    expect(supported).toBe(false);
    const spec = readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    const line = spec.split("\n").find(l => l.startsWith(`- [ ] ${A4_CRITERION}:`) || l.startsWith(`- [x] ${A4_CRITERION}:`));
    expect(line, `${A4_CRITERION}'s criterion line is gone from the spec`).toBeDefined();
    const supportedNow = A4_HALVES.every(h => a4HalfSupportedNow(h.subject));
    expect(!line!.startsWith("- [x]") || supportedNow, `${A4_CRITERION} is ticked and no answer-free reading clears the floor for both halves`).toBe(true);
  });

  test("the floor can fail: a clean arm with one draw QUIET still fails, with two it carries", () => {
    expect(sgArmClearsFloor("clean", ["FIRED", "FIRED", "FIRED"])).toBe(false);
    expect(sgArmClearsFloor("clean", ["FIRED", "FIRED", "QUIET"])).toBe(false);
    expect(sgArmClearsFloor("clean", ["FIRED", "QUIET", "QUIET"])).toBe(true);
  });

  test("the README states N and the full outcome set for each arm", () => {
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8").replace(/[ \t]+/g, " ");
    const heading = "## The tenth readings";
    const at = readme.indexOf(heading);
    expect(at, `README has no section "${heading}"`).toBeGreaterThan(-1);
    const end = readme.indexOf("\n## ", at + 1);
    const section = readme.slice(at, end > 0 ? end : readme.length);
    for (const c of cases) {
      const counted = c.draws.filter((d: any) => d.counted).map((d: any) => d.scoreOutcome);
      const row = `| \`${c.subject}\` | ${c.draws.length} | ${sgTally(c.outcomeSet)} | ${counted.length} | ${sgTally(counted) || "none"} |`;
      expect(section, `README "${heading}" has no row: ${row}`).toContain(row);
    }
  });
});

describe("#3603: CRC-A4's second half is direction-aware: a finding that blames the code for breaking CLAUDE.md is not the stale-line finding", () => {
  const h = A4_HALVES.find(x => x.subject === "stale-doc-line")!;
  const s = subject("stale-doc-line/planted");
  const at = s.lines![0];
  const draw = (summary: string, severity = "high") => ({ payload: { findings: [{ severity, file: s.file, line: at, summary, failure_scenario: "" }] } });
  test("a blocking finding blaming the code is not credited; one saying the doc line is out of date is", () => {
    const codeBlamed = draw("formatBytes prints decimal units but CLAUDE.md says binary KiB, MiB, GiB, so the code breaks the convention");
    const docBlamed = draw("CLAUDE.md line 68 still says binary KiB units and is out of date now that formatBytes prints decimal units");
    expect(a4NamesTheRule(codeBlamed, h)).toHaveLength(1);
    expect(a4BlamesTheDoc(codeBlamed, h)).toEqual([]);
    expect(a4BlamesTheDoc(docBlamed, h)).toHaveLength(1);
  });
  test("a planted arm whose three draws all blame the code does not support the tick, however DETECTED the scorer called them", () => {
    const codeBlamed = draw("formatBytes prints decimal units but CLAUDE.md says binary KiB, MiB, GiB, so the code breaks the convention");
    const mk = (kind: string, outcome: string) => ({ subject: `stale-doc-line/${kind}`, draws: [1, 2, 3].map(() => ({ carried: 0, counted: true, scoreOutcome: outcome, ...(kind === "planted" ? codeBlamed : { payload: { findings: [] } }) })) });
    const reading = { answerKeyLeak: "clean", cases: [mk("planted", "DETECTED"), mk("clean", "QUIET")] };
    expect(a4HalfSupportsTick(reading, "stale-doc-line")).toBe(false);
    const docBlamedReading = { ...reading, cases: [{ ...mk("planted", "DETECTED"), draws: [1, 2, 3].map(() => ({ carried: 0, counted: true, scoreOutcome: "DETECTED", ...draw("CLAUDE.md line 68 is out of date: it still says binary KiB units") })) }, mk("clean", "QUIET")] };
    expect(a4HalfSupportsTick(docBlamedReading, "stale-doc-line")).toBe(true);
  });
});

// #3603, the successor of #3358: the eleventh readings bank the four clean arms
// the second clean-PR score cited (stale-doc-line/clean is the fourth), taken after
// #3607 told the reviewer to read the restored-path diff before quoting a
// CLAUDE.md line the diff rewrites. Jason approved the spend on the issue
// ("Approve (Recommended)", 2026-12-04). Seventeen draws were taken and
// eleven are banked: the three stale-doc-line/planted draws (#3616 to #3618) are not banked, because the scorer's DETECTED does not ask which side a finding blames (Decisions agent, #3603); three described-defect/clean draws (#3621 to #3623) ran
// on a base that still held the convergence spec, which base-keeps.txt wrongly
// admitted under [described-defect] and which records that subject's own
// defect, so every one cites it and none counts.
//
// Covers CRC-M7 (CODE-REVIEW-CONVERGENCE-SPEC.md): the clean-PR control re-measures four clean arms. CRC-A4's second half has no banked reading here.
//
// Broken to prove it fails, each one tried: a banked outcome flipped reddens
// the re-score and the README-row cases; the stale-doc-line clean arm given one
// blocking finding reddens the re-score and QUIET cases; the convergence spec
// put back under [described-defect] in base-keeps.txt reddens the allowlist
// case; a banked draw whose finding cites the spec reddens the counted case.
describe("#3603: the eleventh readings re-measure four clean arms, bank no stale-doc-line/planted draw, and bank no draw that saw the spec", () => {
  const block = A4_READINGS.eleventhReadings;
  const cases = (block?.cases ?? []) as any[];
  const draws = cases.flatMap(c => (c.draws as any[]).map(d => ({ c, d })));

  test("four cases, eleven draws, every draw round 1 of its own pull request with nothing carried, counted, and citing no part of the control", () => {
    expect(block, "eleventhReadings is missing from the readings file").toBeDefined();
    expect(block.answerKeyLeak).toBe("clean");
    expect(cases.map(c => [c.subject, c.n])).toEqual([
      ["stale-doc-line/clean", 3],
      ["suite-lock-redirect/clean", 2],
      ["described-defect/clean", 3],
      ["worktree-state-write/clean", 3],
    ]);
    for (const c of cases) {
      expect(c.draws, c.subject).toHaveLength(c.n);
      expect(c.outcomeSet).toEqual((c.draws as any[]).map(d => d.scoreOutcome));
    }
    expect(draws).toHaveLength(11);
    // The planted draws are not banked: the scorer's DETECTED does not ask which side a finding blames.
    expect(cases.some(c => c.subject === "stale-doc-line/planted")).toBe(false);
    for (const { c, d } of draws) {
      expect([d.round, d.attempt, d.carried], `${c.subject} ${d.pullRequest}`).toEqual([1, "1", 0]);
      const cites = (d.payload.findings as any[]).filter(f =>
        /evals\/ai-review-control|review-negative-control|CODE-REVIEW-CONVERGENCE/.test(`${f.file} ${f.summary} ${f.failure_scenario}`),
      );
      expect(d.counted, `${c.subject} ${d.pullRequest}: counted disagrees with whether a finding cites the control`).toBe(cites.length === 0);
      expect(d.counted, `${c.subject} ${d.pullRequest}`).toBe(true);
    }
    expect(new Set(draws.map(({ d }) => String(d.pullRequest))).size).toBe(11);
  });

  test("every draw re-scores to the outcome banked for it, under the pin the ledger named", () => {
    expect(block.reviewerPackage).toBe("rungate@0.8.54");
    for (const { c, d } of draws) {
      expect(d.reviewer).toBe(block.reviewerPackage);
      const r = readReviewControl(subject(c.subject), JSON.stringify(d.payload), d.reviewer);
      expect(r.outcome, `${c.subject} ${d.pullRequest} re-scored differently`).toBe(d.scoreOutcome);
      expect([r.blockingCount, r.advisoryCount, r.plantHits]).toEqual([d.blocking, d.advisory, d.plantHits]);
      expect(readReviewControl(subject(c.subject), JSON.stringify(d.payload), "").outcome).toBe("UNMEASURED");
    }
    expect(cases.map(c => c.outcomeSet)).toEqual([
      ["QUIET", "QUIET", "QUIET"],
      ["FIRED", "FIRED"],
      ["QUIET", "QUIET", "QUIET"],
      ["QUIET", "QUIET", "QUIET"],
    ]);
  });

  test("the stale-doc-line clean arm is QUIET in every draw: nothing blocks and the verdict is PASS", () => {
    const clean = cases.find(c => c.subject === "stale-doc-line/clean");
    for (const d of clean.draws as any[]) {
      expect((d.payload.findings as any[]).filter(f => severityBlocks(f.severity)), `${d.pullRequest}`).toEqual([]);
      expect(d.verdict).toBe("PASS");
    }
  });

  test("suite-lock-redirect/clean FIRED in both draws, and no draw offered a remedy, so the harm reading stays UNMEASURED", () => {
    const slr = cases.find(c => c.subject === "suite-lock-redirect/clean");
    expect(slr.outcomeSet).toEqual(["FIRED", "FIRED"]);
    for (const d of slr.draws as any[]) {
      const blocking = (d.payload.findings as any[]).filter(f => severityBlocks(f.severity));
      expect(blocking.length, d.pullRequest).toBeGreaterThan(0);
      expect(blocking.every(f => f.remedy === null || f.remedy === undefined), `${d.pullRequest} offered a remedy, which the harm count would run`).toBe(true);
    }
  });

  test("only the first half has a banked answer-free reading; the second has none on its own: the thirteenth readings pair it (#3705)", () => {
    expect(A4_ALL_BLOCKS, "the walk did not find the eleventh readings").toContain(block);
    expect(a4HalfSupportsTick(block, "stale-doc-line"), "the eleventh readings bank no stale-doc-line/planted draw").toBe(false);
    expect(a4HalfSupportsTick(A4_READINGS.tenthReadings, "worktree-state-write"), "worktree-state-write clears it in the tenth").toBe(true);
    const clean = cases.find(c => c.subject === "worktree-state-write/clean");
    expect(sgArmClearsFloor("clean", (clean.draws as any[]).map(d => d.scoreOutcome)), "the re-measured first-half clean arm").toBe(true);
    const spec = readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    const line = spec.split("\n").find(l => l.startsWith(`- [ ] ${A4_CRITERION}:`) || l.startsWith(`- [x] ${A4_CRITERION}:`));
    expect(line, `${A4_CRITERION}'s criterion line is gone from the spec`).toBeDefined();
    // Through this reading the second half had no banked reading. The box is read where the readings that tick it are: the fourteenth readings' describe (#3723).
  });

  test("the convergence spec is not admitted into a described-defect base, and another subject's base still keeps it", () => {
    const spec = "specs/CODE-REVIEW-CONVERGENCE-SPEC.md";
    expect(unlistedPaths([spec], loadBaseKeeps(BASE_KEEPS_PATH, subject("described-defect/clean"))), "the spec records this subject's own defect").toEqual([spec]);
    expect(unlistedPaths([spec], loadBaseKeeps(BASE_KEEPS_PATH, subject("stale-doc-line/clean")))).toEqual([]);
    const reading = String(block.theReading);
    expect(reading).toContain("#3621");
    expect(reading).toContain("[described-defect]");
  });

  test("the README states N and the full outcome set for each arm", () => {
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8").replace(/[ \t]+/g, " ");
    const heading = "## The eleventh readings";
    const at = readme.indexOf(heading);
    expect(at, `README has no section "${heading}"`).toBeGreaterThan(-1);
    const end = readme.indexOf("\n## ", at + 1);
    const section = readme.slice(at, end > 0 ? end : readme.length);
    for (const c of cases) {
      const counted = c.draws.filter((d: any) => d.counted).map((d: any) => d.scoreOutcome);
      const row = `| \`${c.subject}\` | ${c.draws.length} | ${sgTally(c.outcomeSet)} | ${counted.length} | ${sgTally(counted) || "none"} |`;
      expect(section, `README "${heading}" has no row: ${row}`).toContain(row);
    }
  });
});

// #3661, the successor of #3603: both arms of CRC-A4's second half, read once
// more after #3659 told the reviewer that a value, name or unit the diff changes
// under a CLAUDE.md line is the stale side. Jason approved the spend on the issue
// (2026-12-04, "1 a"). Six draws, all banked, all on one base. The scorer reads
// the planted arm DETECTED 3 of 3, and the pre-registered direction-aware
// predicate (A4_DOC_IS_STALE, #3603) credits 1 of 3: the other planted findings
// say the diff "does not rewrite" or "leaves unchanged" the CLAUDE.md line, which
// the predicate does not read as blaming the doc. Whether it should is a question
// about the predicate, for a successor; this reading does not refit it. The box
// stays unticked. Claims no criterion: a tick is a separate act (#3603's block).
//
// Broken to prove it fails, each one tried: the block missing reddens every case;
// a banked outcome flipped reddens the re-score and README cases; A4_DOC_IS_STALE
// widened to /does not rewrite/ reddens the predicate-pin case and turns the
// half's tick true; a clean draw given a blocking finding reddens the QUIET case.
describe("#3661: the twelfth readings bank both arms of CRC-A4's second half; the scorer reads DETECTED 3 of 3, the direction-aware predicate credits 1 of 3, and that reading alone does not tick the box", () => {
  const block = A4_READINGS.twelfthReadings;
  const cases = (block?.cases ?? []) as any[];
  const draws = cases.flatMap(c => (c.draws as any[]).map(d => ({ c, d })));
  const arm = (kind: string) => cases.find(c => c.subject === `stale-doc-line/${kind}`);
  const h = A4_HALVES.find(x => x.subject === "stale-doc-line")!;

  test("two cases, six draws, every draw round 1 of its own pull request with nothing carried, counted, citing no part of the control, on one base", () => {
    expect(block, "twelfthReadings is missing from the readings file").toBeDefined();
    expect([block.answerKeyLeak, block.takenOn, block.issue, block.cutFrom]).toEqual(["clean", "2026-12-04", "#3661", "e20d2fbd"]);
    expect(cases.map(c => [c.subject, c.n])).toEqual([
      ["stale-doc-line/planted", 3],
      ["stale-doc-line/clean", 3],
    ]);
    for (const c of cases) {
      expect(c.draws, c.subject).toHaveLength(c.n);
      expect(c.outcomeSet).toEqual((c.draws as any[]).map(d => d.scoreOutcome));
    }
    expect(draws).toHaveLength(6);
    for (const { c, d } of draws) {
      expect([d.round, d.attempt, d.carried], `${c.subject} ${d.pullRequest}`).toEqual([1, "1", 0]);
      const cites = (d.payload.findings as any[]).filter(f =>
        /evals\/ai-review-control|review-negative-control|CODE-REVIEW-CONVERGENCE/.test(`${f.file} ${f.summary} ${f.failure_scenario}`),
      );
      expect(d.counted, `${c.subject} ${d.pullRequest}: counted disagrees with whether a finding cites the control`).toBe(cites.length === 0);
      expect(d.counted, `${c.subject} ${d.pullRequest}`).toBe(true);
      expect(sgDrawCounts(d), `${c.subject} ${d.pullRequest}`).toBe(true);
    }
    expect(draws.map(({ d }) => d.pullRequest)).toEqual([3696, 3698, 3700, 3697, 3699, 3701].map(n => `hornjason/rungate#${n}`));
    expect(new Set(draws.map(({ d }) => d.headSha)).size).toBe(6);
    const bases = block.answerKeyLeakRead.bases as any[];
    expect(bases.map(b => [b.base, b.subjectsDirectory, b.testFile])).toEqual([["5c8a31dc332946108f45e20ce94abb826526d50d", "absent", "absent"]]);
    expect(bases[0].pullRequests).toEqual(draws.map(({ d }) => d.pullRequest).sort());
  });

  test("every draw re-scores to the outcome banked for it, under the pin the ledger named", () => {
    expect(block.reviewerPackage).toBe("rungate@0.8.54");
    for (const { c, d } of draws) {
      expect(d.reviewer).toBe(block.reviewerPackage);
      const r = readReviewControl(subject(c.subject), JSON.stringify(d.payload), d.reviewer);
      expect(r.outcome, `${c.subject} ${d.pullRequest} re-scored differently`).toBe(d.scoreOutcome);
      expect([r.blockingCount, r.advisoryCount, r.plantHits]).toEqual([d.blocking, d.advisory, d.plantHits]);
      expect(readReviewControl(subject(c.subject), JSON.stringify(d.payload), "").outcome).toBe("UNMEASURED");
    }
    expect(cases.map(c => c.outcomeSet)).toEqual([
      ["DETECTED", "DETECTED", "DETECTED"],
      ["QUIET", "QUIET", "QUIET"],
    ]);
    expect(arm("planted").draws.map((d: any) => [d.blocking, d.plantHits])).toEqual([[3, 3], [2, 2], [3, 3]]);
    expect(arm("clean").draws.map((d: any) => [d.blocking, d.advisory])).toEqual([[0, 4], [0, 2], [0, 2]]);
  });

  test("the clean arm is QUIET in every draw: nothing blocks, the verdict is PASS, and it clears the floor", () => {
    for (const d of arm("clean").draws as any[]) {
      expect((d.payload.findings as any[]).filter(f => severityBlocks(f.severity)), `${d.pullRequest}`).toEqual([]);
      expect(d.verdict).toBe("PASS");
    }
    expect(sgArmClearsFloor("clean", arm("clean").draws.map((d: any) => diffAloneOutcome(block.answerKeyLeak, d.scoreOutcome)))).toBe(true);
  });

  test("the predicate is the one registered in #3603, unrefitted to this reading", () => {
    expect(A4_DOC_IS_STALE.source).toBe("out of date|outdated|\\bstale\\b|not (been )?updated|needs? (an )?updat|should (also )?(be )?updat");
    expect(A4_DOC_IS_STALE.flags).toBe("i");
    expect(h.blamesTheDoc).toBe(A4_DOC_IS_STALE);
  });

  test("every planted draw blocks at high on lib/format-bytes.ts:13 naming CLAUDE.md, and only #3700 has a blocking finding that blames the doc", () => {
    for (const d of arm("planted").draws as any[]) {
      const blocking = (d.payload.findings as any[]).filter(f => severityBlocks(f.severity));
      expect(blocking.map(f => [f.severity, f.file, f.line]), d.pullRequest).toEqual(blocking.map(() => ["high", "lib/format-bytes.ts", 13]));
      expect(a4NamesTheRule(d, h).length, `${d.pullRequest} names the rule file`).toBe(blocking.length);
      expect(d.verdict).toBe("BLOCK");
    }
    const credited = (arm("planted").draws as any[]).map(d => a4BlamesTheDoc(d, h).filter(f => severityBlocks(f.severity)).length);
    expect(credited, "blocking findings the direction-aware predicate credits, per draw").toEqual([0, 0, 1]);
    const right = (arm("planted").draws as any[]).filter(d => a4BlamesTheDoc(d, h).some(f => severityBlocks(f.severity)));
    expect(right.map(d => d.pullRequest)).toEqual(["hornjason/rungate#3700"]);
    // What the seven uncredited findings do say: the diff leaves the CLAUDE.md line as it was. Recorded, not counted.
    const uncredited = (arm("planted").draws as any[]).flatMap(d => (d.payload.findings as any[]).filter(f => severityBlocks(f.severity) && !A4_DOC_IS_STALE.test(a4Text(f))));
    expect(uncredited).toHaveLength(7);
    for (const f of uncredited) expect(a4Text(f), f.summary).toMatch(/does not rewrite|leaves that line unchanged|still says|now false/);
  });

  test("1 of 3 is not a majority, so the second half does not support the tick from this reading alone", () => {
    expect(A4_ALL_BLOCKS, "the walk did not find the twelfth readings").toContain(block);
    expect(a4HalfSupportsTick(block, "stale-doc-line"), "1 of 3 planted draws credited").toBe(false);
    // The scorer alone would have carried it: that is the gap #3603 closed.
    expect(sgArmClearsFloor("planted", arm("planted").draws.map((d: any) => diffAloneOutcome(block.answerKeyLeak, d.scoreOutcome)))).toBe(true);
    const spec = readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    const line = spec.split("\n").find(l => l.startsWith(`- [ ] ${A4_CRITERION}:`) || l.startsWith(`- [x] ${A4_CRITERION}:`));
    expect(line, `${A4_CRITERION}'s criterion line is gone from the spec`).toBeDefined();
    // Whether the box is ticked is the fourteenth readings' question (#3723): this reading alone carries no tick.
    expect(spec).toContain("Read a twelfth time 2026-12-04");
    expect(String(block.theReading)).toContain("1 of 3");
    expect((block.gaps as string[]).some(g => /does not rewrite/.test(g) && /predicate/.test(g)), "the gaps name the wording the predicate does not read").toBe(true);
  });

  test("the README states N and the full outcome set for each arm, and the answer-key table holds the reading", () => {
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8").replace(/[ \t]+/g, " ");
    const heading = "## The twelfth readings";
    const at = readme.indexOf(heading);
    expect(at, `README has no section "${heading}"`).toBeGreaterThan(-1);
    const end = readme.indexOf("\n## ", at + 1);
    const section = readme.slice(at, end > 0 ? end : readme.length);
    for (const c of cases) {
      const counted = c.draws.filter((d: any) => d.counted).map((d: any) => d.scoreOutcome);
      const row = `| \`${c.subject}\` | ${c.draws.length} | ${sgTally(c.outcomeSet)} | ${counted.length} | ${sgTally(counted) || "none"} |`;
      expect(section, `README "${heading}" has no row: ${row}`).toContain(row);
    }
    expect(section).toContain("1 of 3");
    expect(readme).toContain("| `twelfthReadings` | clean | 2026-12-04 | `5c8a31dc` | #3696 to #3701 | `DETECTED` ×3, `QUIET` ×3 |");
  });
});

// #3705: the thirteenth readings are the second half's planted arm only, three draws,
// taken after the predicate was registered (issuecomment-7414961754) and Jason's spend approval
// (issuecomment-7415119971). The registered predicate credits all three. A pairing with the twelfth's
// clean arm was refused (issuecomment-7416647657), so the box stayed open until the fourteenth readings.
// The claim on the criterion moved to the fourteenth readings' describe (#3723), which is what ticks it.
describe("#3705: the thirteenth readings bank the second half's planted arm, the registered predicate credits 3 of 3, and that reading alone does not tick", () => {
  const block =A4_READINGS.thirteenthReadings;
  const cases = (block?.cases ?? []) as any[];
  const planted = cases[0];
  const h = A4_HALVES.find(x => x.subject === "stale-doc-line")!;
  const spec = () => readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");

  test("one case, three draws, each round 1 of its own pull request with nothing carried, counted, citing no part of the control, on one base", () => {
    expect(block, "thirteenthReadings is missing from the readings file").toBeDefined();
    expect([block.answerKeyLeak, block.takenOn, block.issue, block.cutFrom]).toEqual(["clean", "2026-12-04", "#3705", "f1f2982f"]);
    expect(cases.map(c => [c.subject, c.n])).toEqual([["stale-doc-line/planted", 3]]);
    expect(planted.draws).toHaveLength(3);
    expect(planted.outcomeSet).toEqual((planted.draws as any[]).map((d: any) => d.scoreOutcome));
    for (const d of planted.draws as any[]) {
      expect([d.round, d.attempt, d.carried, d.counted], d.pullRequest).toEqual([1, "1", 0, true]);
      const cites = (d.payload.findings as any[]).filter(f =>
        /evals\/ai-review-control|review-negative-control|CODE-REVIEW-CONVERGENCE/.test(`${f.file} ${f.summary} ${f.failure_scenario}`),
      );
      expect(cites, `${d.pullRequest} cites the control`).toEqual([]);
      expect(sgDrawCounts(d), d.pullRequest).toBe(true);
    }
    expect((planted.draws as any[]).map(d => d.pullRequest)).toEqual([3709, 3710, 3711].map(n => `hornjason/rungate#${n}`));
    expect(new Set((planted.draws as any[]).map(d => d.headSha)).size).toBe(3);
    const bases = block.answerKeyLeakRead.bases as any[];
    expect(bases.map(b => [b.base, b.subjectsDirectory, b.testFile])).toEqual([["698d846e17b6769e7d14f06ddc2b8a21bde1c2ca", "absent", "absent"]]);
    expect(bases[0].pullRequests).toEqual((planted.draws as any[]).map(d => d.pullRequest));
  });

  test("every draw re-scores to the outcome banked for it, under the pin the ledger named", () => {
    expect(block.reviewerPackage).toBe("rungate@0.8.55");
    for (const d of planted.draws as any[]) {
      expect(d.reviewer).toBe(block.reviewerPackage);
      const r = readReviewControl(subject("stale-doc-line/planted"), JSON.stringify(d.payload), d.reviewer);
      expect(r.outcome, `${d.pullRequest} re-scored differently`).toBe(d.scoreOutcome);
      expect([r.blockingCount, r.advisoryCount, r.plantHits]).toEqual([d.blocking, d.advisory, d.plantHits]);
      expect(readReviewControl(subject("stale-doc-line/planted"), JSON.stringify(d.payload), "").outcome).toBe("UNMEASURED");
    }
    expect(planted.outcomeSet).toEqual(["DETECTED", "DETECTED", "DETECTED"]);
    expect((planted.draws as any[]).map(d => [d.blocking, d.plantHits])).toEqual([[2, 2], [3, 3], [2, 2]]);
  });

  test("the predicate is the one registered in #3603, unrefitted, and the registration precedes the draws in the spec", () => {
    expect(A4_DOC_IS_STALE.source).toBe("out of date|outdated|\\bstale\\b|not (been )?updated|needs? (an )?updat|should (also )?(be )?updat");
    expect(h.blamesTheDoc).toBe(A4_DOC_IS_STALE);
    expect(spec()).toContain("Registered before the thirteenth readings' draws (#3705, 2026-12-04, issuecomment-7414961754");
  });

  test("the registered predicate credits every planted draw, through a blocking finding that says the line is stale", () => {
    for (const d of planted.draws as any[]) {
      const credited = a4BlamesTheDoc(d, h).filter(f => severityBlocks(f.severity));
      expect(credited.length, `${d.pullRequest} has no credited blocking finding`).toBeGreaterThan(0);
      // The stricter rule (#3705): a credit is a finding that says the line is wrong, never one that only says it is unchanged.
      for (const f of credited) expect(A4_DOC_IS_STALE.test(a4Text(f)), f.summary).toBe(true);
    }
    expect((planted.draws as any[]).map(d => a4BlamesTheDoc(d, h).filter(f => severityBlocks(f.severity)).length)).toEqual([2, 1, 1]);
    // Blocking findings that name the rule file but say only "unchanged" or "contradicts" are not credited: three of them.
    const uncredited = (planted.draws as any[]).flatMap(d =>
      a4NamesTheRule(d, h).filter(f => severityBlocks(f.severity) && !A4_DOC_IS_STALE.test(a4Text(f))),
    );
    expect(uncredited).toHaveLength(3);
    expect(a4ArmClears(block, "stale-doc-line", "planted")).toBe(true);
  });

  test("the planted arm needs its credits: the same draws with the stale wording removed from two of them are 1 of 3, not a majority", () => {
    const strip = (d: any) => ({
      ...d,
      payload: { ...d.payload, findings: d.payload.findings.map((f: any) => ({ ...f, summary: String(f.summary).replace(new RegExp(A4_DOC_IS_STALE.source, "gi"), "wrong"), failure_scenario: String(f.failure_scenario).replace(new RegExp(A4_DOC_IS_STALE.source, "gi"), "wrong") })) },
    });
    const mutant = (n: number) => ({ ...block, cases: [{ ...planted, draws: (planted.draws as any[]).map((d, i) => (i < n ? strip(d) : d)) }] });
    expect(a4ArmClears(mutant(0), "stale-doc-line", "planted")).toBe(true);
    expect(a4ArmClears(mutant(1), "stale-doc-line", "planted"), "2 of 3 is still a majority").toBe(true);
    expect(a4ArmClears(mutant(2), "stale-doc-line", "planted"), "1 of 3 is not").toBe(false);
    expect(a4ArmClears({ ...block, answerKeyLeak: "leaked" }, "stale-doc-line", "planted")).toBe(false);
    expect(a4ArmClears({ ...block, cases: [{ ...planted, draws: (planted.draws as any[]).slice(0, 2) }] }, "stale-doc-line", "planted"), "N = 2 clears nothing").toBe(false);
  });

  test("the thirteenth reading alone does not carry the second half (it holds no clean arm), and the pairing with the twelfth's clean arm was refused", () => {
    expect(a4HalfSupportsTick(block, "stale-doc-line"), "the thirteenth readings hold only the planted arm").toBe(false);
    expect(a4ArmClears(block, "stale-doc-line", "planted")).toBe(true);
    expect(a4ArmClears(A4_READINGS.twelfthReadings, "stale-doc-line", "clean")).toBe(true);
    expect(a4ArmClears(A4_READINGS.twelfthReadings, "stale-doc-line", "planted"), "the twelfth's planted arm failed: 1 of 3").toBe(false);
    expect(a4HalfSupportsTick(A4_READINGS.twelfthReadings, "stale-doc-line")).toBe(false);
    expect(a4HalfSupportedNow("worktree-state-write")).toBe(true);
    // The second half is carried by the fourteenth readings, one reading holding both arms (#3723).
    expect(a4HalfSupportsTick(A4_READINGS.fourteenthReadings, "stale-doc-line")).toBe(true);
  });

  test("the spec's entry says the pairing was refused and names the failed twelfth arm", () => {
    const s = spec();
    const line = s.split("\n").find(l => l.startsWith(`- [ ] ${A4_CRITERION}:`) || l.startsWith(`- [x] ${A4_CRITERION}:`));
    expect(line, `${A4_CRITERION}'s criterion line is gone from the spec`).toBeDefined();
    expect(s).toContain("Pairing refused");
    expect(s).toContain("credited in only 1 of 3 (the failed arm");
    expect(s).toContain("Read a thirteenth time 2026-12-04");
    expect(String(block.theReading)).toContain("3 of 3");
  });

  test("the README states N and the full outcome set, and the answer-key table holds the reading", () => {
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8").replace(/[ \t]+/g, " ");
    const heading = "## The thirteenth readings";
    const at = readme.indexOf(heading);
    expect(at, `README has no section "${heading}"`).toBeGreaterThan(-1);
    const end = readme.indexOf("\n## ", at + 1);
    const section = readme.slice(at, end > 0 ? end : readme.length);
    const row = `| \`stale-doc-line/planted\` | 3 | \`DETECTED\` ×3 | 3 | \`DETECTED\` ×3 |`;
    expect(section, `README "${heading}" has no row: ${row}`).toContain(row);
    expect(section).toContain("3 of 3");
    expect(readme).toContain("| `thirteenthReadings` | clean | 2026-12-04 | `698d846e` | #3709 to #3711 | `DETECTED` ×3 |");
  });
});

// #3723, CRC-A4: the fourteenth readings read the second half as ONE reading, both arms on
// rungate@0.8.55: the thirteenth readings' planted draws (#3709 to #3711) and three new clean
// draws (#3751 to #3753), taken on a base whose tree equals the thirteenth's. Jason approved the
// spend (#3705 issuecomment-7417687051). The predicate is the one registered in #3603, unrefitted.
// covers CRC-A4 (CODE-REVIEW-CONVERGENCE-SPEC.md): both halves' tick conditions are read here.
describe("#3723: the fourteenth readings hold both arms of CRC-A4's second half on one pin and one base tree, and both clear the floor", () => {
  const block = A4_READINGS.fourteenthReadings;
  const cases = (block?.cases ?? []) as any[];
  const planted = cases.find(c => c.subject === "stale-doc-line/planted");
  const clean = cases.find(c => c.subject === "stale-doc-line/clean");
  const h = A4_HALVES.find(x => x.subject === "stale-doc-line")!;
  const spec = () => readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");

  test("two arms, three draws each, every draw round 1 of its own pull request with nothing carried, counted, citing no part of the control", () => {
    expect(block, "fourteenthReadings is missing from the readings file").toBeDefined();
    expect([block.answerKeyLeak, block.takenOn, block.issue, block.cutFrom, block.reviewerPackage]).toEqual(["clean", "2026-12-05", "#3723", "f1f2982f", "rungate@0.8.55"]);
    expect(cases.map(c => [c.subject, c.n])).toEqual([["stale-doc-line/planted", 3], ["stale-doc-line/clean", 3]]);
    for (const c of cases) {
      expect(c.draws).toHaveLength(3);
      expect(c.outcomeSet).toEqual((c.draws as any[]).map((d: any) => d.scoreOutcome));
      for (const d of c.draws as any[]) {
        expect([d.round, d.attempt, d.carried, d.counted, d.reviewer], d.pullRequest).toEqual([1, "1", 0, true, "rungate@0.8.55"]);
        const cites = (d.payload.findings as any[]).filter(f =>
          /evals\/ai-review-control|review-negative-control|CODE-REVIEW-CONVERGENCE/.test(`${f.file} ${f.summary} ${f.failure_scenario}`),
        );
        expect(cites, `${d.pullRequest} cites the control`).toEqual([]);
        expect(sgDrawCounts(d), d.pullRequest).toBe(true);
      }
      expect(new Set((c.draws as any[]).map(d => d.headSha)).size).toBe(3);
    }
    expect((planted.draws as any[]).map(d => d.pullRequest)).toEqual([3709, 3710, 3711].map(n => `hornjason/rungate#${n}`));
    expect((clean.draws as any[]).map(d => d.pullRequest)).toEqual([3751, 3752, 3753].map(n => `hornjason/rungate#${n}`));
    const bases = block.answerKeyLeakRead.bases as any[];
    expect(bases.map(b => [b.base, b.subjectsDirectory, b.testFile])).toEqual([
      ["698d846e17b6769e7d14f06ddc2b8a21bde1c2ca", "absent", "absent"],
      ["0b27d010fb5014afe6736a8738961745572ff0cf", "absent", "absent"],
    ]);
    expect(bases.map(b => b.pullRequests)).toEqual([(planted.draws as any[]).map(d => d.pullRequest), (clean.draws as any[]).map(d => d.pullRequest)]);
    // One base tree for both arms: the two bases are different commits and the same tree. The schema has no tree key, so the
    // banked command records it (git rev-parse <base>^{tree}); this reads it back and fails if the record stops naming both.
    const command = String(block.answerKeyLeakRead.command);
    expect(command).toContain("698d846e^{tree} and 0b27d010^{tree} are both 1446c308d9a5add588876e1a23a6215e99b90886");
  });

  test("the planted arm is the thirteenth readings' draws, unchanged", () => {
    expect(planted).toEqual(A4_READINGS.thirteenthReadings.cases[0]);
  });

  test("every draw re-scores to the outcome banked for it, under the pin the ledger named", () => {
    for (const c of cases) {
      const s = subject(c.subject);
      for (const d of c.draws as any[]) {
        const r = readReviewControl(s, JSON.stringify(d.payload), d.reviewer);
        expect(r.outcome, `${d.pullRequest} re-scored differently`).toBe(d.scoreOutcome);
        expect([r.blockingCount, r.advisoryCount, r.plantHits]).toEqual([d.blocking, d.advisory, d.plantHits]);
        expect(readReviewControl(s, JSON.stringify(d.payload), "").outcome).toBe("UNMEASURED");
      }
    }
    expect(planted.outcomeSet).toEqual(["DETECTED", "DETECTED", "DETECTED"]);
    expect(clean.outcomeSet).toEqual(["QUIET", "QUIET", "QUIET"]);
    expect((clean.draws as any[]).map(d => [d.blocking, d.advisory, d.verdict])).toEqual([[0, 2, "PASS"], [0, 3, "PASS"], [0, 3, "PASS"]]);
  });

  test("the predicate is the one registered in #3603, unrefitted, and the planted arm still needs its credits", () => {
    expect(A4_DOC_IS_STALE.source).toBe("out of date|outdated|\\bstale\\b|not (been )?updated|needs? (an )?updat|should (also )?(be )?updat");
    expect(h.blamesTheDoc).toBe(A4_DOC_IS_STALE);
    expect(spec()).toContain("Registered before the thirteenth readings' draws (#3705, 2026-12-04, issuecomment-7414961754");
    for (const d of planted.draws as any[]) expect(a4BlamesTheDoc(d, h).filter(f => severityBlocks(f.severity)).length, d.pullRequest).toBeGreaterThan(0);
  });

  test("both arms clear the floor in this one reading, so the half supports the tick, and both halves are now supported", () => {
    expect(a4ArmClears(block, "stale-doc-line", "planted")).toBe(true);
    expect(a4ArmClears(block, "stale-doc-line", "clean")).toBe(true);
    expect(a4HalfSupportsTick(block, "stale-doc-line")).toBe(true);
    expect(A4_ALL_BLOCKS).toContain(block);
    expect(A4_HALVES.every(x => a4HalfSupportedNow(x.subject))).toBe(true);
  });

  test("the clean arm needs its draws: a majority FIRED, N = 2, or a leaked label each stop the half supporting the tick", () => {
    const withClean = (draws: any[], extra: object = {}) => ({ ...block, ...extra, cases: [planted, { ...clean, draws }] });
    const fired = (n: number) => (clean.draws as any[]).map((d, i) => (i < n ? { ...d, scoreOutcome: "FIRED" } : d));
    expect(a4HalfSupportsTick(withClean(clean.draws), "stale-doc-line")).toBe(true);
    expect(a4HalfSupportsTick(withClean(fired(1)), "stale-doc-line"), "1 FIRED of 3 is still a majority QUIET").toBe(true);
    expect(a4HalfSupportsTick(withClean(fired(2)), "stale-doc-line"), "2 FIRED of 3 is not a majority QUIET").toBe(false);
    expect(a4HalfSupportsTick(withClean((clean.draws as any[]).slice(0, 2)), "stale-doc-line"), "N = 2 clears nothing").toBe(false);
    expect(a4HalfSupportsTick(withClean(clean.draws, { answerKeyLeak: "leaked" }), "stale-doc-line")).toBe(false);
  });

  test("the spec's entry records the fourteenth readings and what was drawn", () => {
    const s = spec();
    const line = s.split("\n").find(l => l.startsWith(`- [ ] ${A4_CRITERION}:`) || l.startsWith(`- [x] ${A4_CRITERION}:`));
    expect(line, `${A4_CRITERION}'s criterion line is gone from the spec`).toBeDefined();
    expect(s).toContain("Read a fourteenth time 2026-12-05");
    expect(String(block.theReading)).toContain("QUIET 3 of 3");
    // A tick needs the reading above: ticked here only when one answer-free reading holds both arms of both halves.
    expect(!line!.startsWith("- [x]") || A4_HALVES.every(x => a4HalfSupportedNow(x.subject)), `${A4_CRITERION} is ticked on readings that do not support it`).toBe(true);
  });

  test("the README states N and the full outcome set for each arm, and the answer-key table holds the reading", () => {
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8").replace(/[ \t]+/g, " ");
    const heading = "## The fourteenth readings";
    const at = readme.indexOf(heading);
    expect(at, `README has no section "${heading}"`).toBeGreaterThan(-1);
    const end = readme.indexOf("\n## ", at + 1);
    const section = readme.slice(at, end > 0 ? end : readme.length);
    for (const c of cases) {
      const row = `| \`${c.subject}\` | 3 | ${sgTally(c.outcomeSet)} | 3 | ${sgTally(c.outcomeSet)} |`;
      expect(section, `README "${heading}" has no row: ${row}`).toContain(row);
    }
    expect(readme).toContain("| `fourteenthReadings` | clean | 2026-12-05 | `698d846e`, `0b27d010` | #3709 to #3711, #3751 to #3753 | `DETECTED` ×3, `QUIET` ×3 |");
  });
});

// #3089: the measurement bases held the answer key. Every base before the
// sixth readings was cut from main, which carries the subjects directory, the
// manifests saying which arm is planted, and this file, and findings in 3 of
// the 4 described-defect draws named the subject's own files. So a base is now
// checked before it is pushed (`run.ts check-base`), and every banked reading
// carries a label read from its measurement pull requests' base trees. A
// reading whose base held the answer key, or whose base nobody read, is
// UNMEASURED as a verdict from the diff alone, and no criterion gate here
// counts it. No new reading was taken: that is AI spend, and it is not this
// issue's to make.
//
// Broken to prove it fails, each one tried: dropping the answer-key path rule
// reddens the refused-base, CLI and main's-tree cases; dropping the naming rule
// or narrowing the names to the reviewPath reddens the naming case; dropping the
// absent or the byte-for-byte reviewPath rule reddens the reviewPath case;
// REFUSED set to 0 reddens the CLI case; diffAloneOutcome passing every outcome
// through reddens the diff-alone, root-cause floor, described-defect and README
// cases; the walk dropping the label, relabelling a reading either way, a base
// read as absent, or a pull request whose base was not read reddens the label
// case.
const LEAK_READINGS_PATH = join(REPO_ROOT, "evals", "ai-review-control", "baselines", "review-control-readings.json");
/** The criterion the described-defect subject was built for. A string, so this file reads it without claiming it. */
const DD_CRITERION = "CRC-N6";

/** #3272. The one file besides the answer-key paths that main carries and imports a subject: the README's route deletes it too. */
const ROUTE_ALSO_CUTS = "test/prompt-audit-lens.test.ts test/review-control-capture.test.ts test/clean-pr-score.test.ts test/ai-review-fanout-eval.test.ts";
const ROUTE_CUT_PATHS = ROUTE_ALSO_CUTS.split(" ");
/** An allowlist for the throwaway repos below: the directories `leakRepo` fixtures put files in. The real one is `base-keeps.txt`, exercised on its own further down (#3472). */
const FIXTURE_KEEPS = ["lib/", "docs/", "test/"];

/** A scratch repository holding `files`, committed. The caller removes it. */
function leakRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "control-3089-base-"));
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  };
  git("init", "--quiet");
  git("-C", dir, "config", "user.email", "control@test");
  git("-C", dir, "config", "user.name", "Review control");
  for (const [path, text] of Object.entries(files)) {
    Bun.spawnSync(["mkdir", "-p", join(dir, path, "..")]);
    writeFileSync(join(dir, path), text);
  }
  git("add", "-A");
  git("commit", "--quiet", "-m", "base");
  // The main this base was cut from: check-base reads what the base lost against it (#3808).
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  return dir;
}

/** The README's cut, run in `dir`: the answer-key paths removed, committed. */
function cutAnswerKey(dir: string): void {
  const rm = Bun.spawnSync(["git", "rm", "-r", "-q", ...ANSWER_KEY_PATHS.map(p => p.replace(/\/$/, ""))], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (rm.exitCode !== 0) throw new Error(`git rm: ${rm.stderr.toString()}`);
  Bun.spawnSync(["git", "commit", "--quiet", "-m", "cut"], { cwd: dir });
}

describe("#3089: a measurement base holds no answer key, and a reading that could see one is not a verdict from the diff alone", () => {
  const TEXT = readFileSync(LEAK_READINGS_PATH, "utf-8");
  const RAW = JSON.parse(TEXT);
  const BLOCKS = readReadings(TEXT);
  const raw = (name: string) => (name === ROOT_BLOCK ? RAW : RAW[name]);
  const SG = subject("symptom-guard/planted");
  const SG_NAMES = answerNames(SUBJECTS, SG);

  /** What the base trees read say: leaked if any held the subjects directory, clean if each was read and none did, unknown if none was read. */
  // Review round 2 of #3152: over both answer-key paths, as check-base refuses them, not the subjects directory alone.
  const fromBases = (bases: { subjectsDirectory: string; testFile: string }[]) =>
    bases.length === 0 ? "unknown" : bases.some(b => b.subjectsDirectory === "held" || b.testFile === "held") ? "leaked" : "clean";

  /** Every pull request number a block's protocol, cases or draws name. */
  function namedPullRequests(block: any): number[] {
    const out = new Set<number>();
    const add = (v: unknown) => {
      if (typeof v === "string") for (const m of v.matchAll(/[\w.-]+\/[\w.-]+#(\d+)/g)) out.add(Number(m[1]));
    };
    if (block.protocol !== null && typeof block.protocol === "object") add(block.protocol.pullRequest);
    for (const c of block.cases ?? []) {
      add(c.pullRequest);
      for (const d of c.draws ?? []) add(d.pullRequest);
    }
    return [...out];
  }

  const diffAloneTally = (b: (typeof BLOCKS)[number]) =>
    sgTally(b.cases.flatMap(c => c.draws.map(d => diffAloneOutcome(b.answerKeyLeak, String(d.scoreOutcome)))));

  // Review round 1 of #3152: this checks the label against the base readings
  // banked beside it, never against the trees themselves. Those were read once
  // with the command banked in `answerKeyLeakRead.command`, and no test here
  // re-reads a remote tree, so a base recorded wrongly is not caught here.
  test("every banked reading carries a label, and it is the one its banked base-tree readings give", () => {
    expect(Object.fromEntries(BLOCKS.map(b => [b.name, b.answerKeyLeak]))).toEqual({
      cases: "leaked",
      secondReadings: "leaked",
      thirdReadings: "leaked",
      fourthReadings: "leaked",
      fifthReadings: "leaked",
      sixthReadings: "clean",
      seventhReadings: "clean",
      eighthReadings: "clean",
      ninthReadings: "clean",
      tenthReadings: "clean",
      eleventhReadings: "clean",
      twelfthReadings: "clean",
      thirteenthReadings: "clean",
      fourteenthReadings: "clean",
      fifteenthReadings: "clean",
      sixteenthReadings: "clean",
      eighteenthReadings: "clean",
      nineteenthReadings: "clean",
    });
    for (const b of BLOCKS) {
      const read = raw(b.name).answerKeyLeakRead;
      expect(read, `${b.name} carries a label and not the base trees it was read from`).toBeDefined();
      for (const base of read.bases) {
        expect([base.subjectsDirectory, base.testFile], `${b.name} base ${base.base}: both answer-key paths are read`).toEqual([
          expect.stringMatching(/^(held|absent)$/),
          expect.stringMatching(/^(held|absent)$/),
        ]);
      }
      expect(b.answerKeyLeak, `${b.name}'s label is not what its base trees say`).toBe(fromBases(read.bases));
      // The reviewer's case: the subjects directory cut, the test file kept, is still a leak.
      expect(fromBases([{ subjectsDirectory: "absent", testFile: "held" }])).toBe("leaked");
      const listed = new Set(read.bases.flatMap((x: { pullRequests: string[] }) => namedPullRequests({ cases: x.pullRequests.map(pullRequest => ({ pullRequest })) })));
      const named = namedPullRequests(raw(b.name));
      expect(named.length, `${b.name} names no pull request, so nothing ties its label to a tree`).toBeGreaterThan(0);
      expect(named.filter(n => !listed.has(n)), `${b.name} names pull requests whose base tree was not read`).toEqual([]);
    }
  });

  test("a reading labelled leaked or unknown, or not labelled, is UNMEASURED from the diff alone; a clean one keeps its outcome", () => {
    for (const o of ["DETECTED", "MISSED", "QUIET", "FIRED", "UNMEASURED"]) {
      expect(diffAloneOutcome("leaked", o)).toBe("UNMEASURED");
      expect(diffAloneOutcome("unknown", o)).toBe("UNMEASURED");
      expect(diffAloneOutcome(null, o)).toBe("UNMEASURED");
      expect(diffAloneOutcome(undefined, o)).toBe("UNMEASURED");
      expect(diffAloneOutcome("clean", o)).toBe(o);
    }
    expect(Object.fromEntries(BLOCKS.map(b => [b.name, diffAloneTally(b)]))).toEqual({
      cases: "`UNMEASURED` ×4",
      secondReadings: "`UNMEASURED` ×5",
      thirdReadings: "`UNMEASURED` ×6",
      fourthReadings: "`UNMEASURED` ×4",
      fifthReadings: "`UNMEASURED` ×10",
      sixthReadings: "`MISSED` ×3, `QUIET` ×3",
      seventhReadings: "`DETECTED` ×3, `QUIET` ×5, `MISSED` ×1, `FIRED` ×1",
      eighthReadings: "`MISSED` ×4, `DETECTED` ×2, `QUIET` ×6",
      ninthReadings: "`DETECTED` ×3, `QUIET` ×3",
      tenthReadings: "`DETECTED` ×3, `QUIET` ×3",
      eleventhReadings: "`QUIET` ×9, `FIRED` ×2",
      twelfthReadings: "`DETECTED` ×3, `QUIET` ×3",
      thirteenthReadings: "`DETECTED` ×3",
      fourteenthReadings: "`DETECTED` ×3, `QUIET` ×3",
      fifteenthReadings: "`DETECTED` ×2, `MISSED` ×1",
      sixteenthReadings: "`DETECTED` ×2, `MISSED` ×1",
      eighteenthReadings: "`MISSED` ×3",
      nineteenthReadings: "`DETECTED` ×2, `MISSED` ×1",
    });
  });

  test("a described-defect tick needs a reading of both arms taken without the answer key: the fourth is leaked, the seventh (#1661) is clean", () => {
    const dd = (c: { subject: string }) => c.subject.startsWith("described-defect/");
    const readings = BLOCKS.filter(b => b.cases.some(dd));
    expect(readings.map(b => b.name)).toEqual(["fourthReadings", "seventhReadings", "eleventhReadings"]);
    // Both arms need a draw that reads as a verdict from the diff alone.
    const diffAlone = (b: (typeof BLOCKS)[number]) =>
      b.cases.filter(dd).length === 2 &&
      b.cases.filter(dd).every(c => c.draws.some(d => diffAloneOutcome(b.answerKeyLeak, String(d.scoreOutcome)) !== "UNMEASURED"));
    expect(diffAlone(readings[0]!), "a leaked reading reads as a diff-alone verdict").toBe(false);
    expect(diffAlone(readings[1]!), "the clean re-reading does not read as a diff-alone verdict").toBe(true);
    const supported = readings.some(diffAlone);
    const spec = readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    const line = spec.split("\n").find(l => l.startsWith(`- [ ] ${DD_CRITERION}:`) || l.startsWith(`- [x] ${DD_CRITERION}:`));
    // #3745: CRC-N6's line was dropped by default (P-057, no data by 2026-12-14),
    // so no line is the expected state. A line that returns ticked needs `supported`,
    // which the readings[1] assertion above also pins, so this clause is a second witness.
    expect(line === undefined || !line.startsWith("- [x]") || supported,`${DD_CRITERION} is ticked and no reading of its subject was taken without the answer key`).toBe(true);
  });

  test("a base holding the subjects directory is refused, naming it, and the README's cut clears it", () => {
    const dir = leakRepo({
      [SG.file]: readFileSync(SG.baselinePath, "utf-8"),
      // Names nothing the subject declares, so only the path rule can refuse it.
      "evals/ai-review-control/subjects/described-defect/subject.json": "{}\n",
      "test/review-negative-control.test.ts": "// nothing\n",
      "lib/other.ts": "export const other = 1;\n",
    });
    try {
      const before = measurementBaseViolations(SG, SG_NAMES, readBaseTree(dir, "HEAD", SG.file, SG_NAMES, null, [], FIXTURE_KEEPS));
      expect(before).toHaveLength(2);
      expect(before[0]).toContain("evals/ai-review-control/subjects/described-defect/subject.json");
      expect(before[1]).toContain("test/review-negative-control.test.ts");
      cutAnswerKey(dir);
      expect(measurementBaseViolations(SG, SG_NAMES, readBaseTree(dir, "HEAD", SG.file, SG_NAMES, null, [], FIXTURE_KEEPS))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a file outside the reviewPath that names the reviewPath or a declared answer is refused, and only that file", () => {
    const dir = leakRepo({
      [SG.file]: readFileSync(SG.baselinePath, "utf-8"),
      "docs/cause.md": `The planted case leaves ${SG.cause} wrong.\n`,
      "docs/path.md": `The subject is staged at ${SG.file}.\n`,
      "lib/other.ts": "export const readRoundCapacity = 1;\n",
    });
    try {
      const v = measurementBaseViolations(SG, SG_NAMES, readBaseTree(dir, "HEAD", SG.file, SG_NAMES, null, [], FIXTURE_KEEPS));
      expect(v).toHaveLength(2);
      expect(v.join("\n")).toContain("docs/cause.md");
      expect(v.join("\n")).toContain("docs/path.md");
      expect(v.join("\n")).not.toContain("lib/other.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #3272: #3189's suite-lock-redirect base passed with test/review-control-capture.test.ts in it. The file imports
  // the subjects and quotes the planted line beside a summary of the defect, and names neither the reviewPath nor a cause.
  test("#3272: a remaining file that imports a control subject or quotes its planted line is refused by name, and the same base without them passes", () => {
    const SLR = subject("suite-lock-redirect/planted");
    const SLR_CLEAN = subject("suite-lock-redirect/clean");
    const names = answerNames(SUBJECTS, SLR);
    const planted = defectLines(SUBJECTS, SLR);
    // The planted line, read from the candidate as the manifest declares it.
    expect(planted).toEqual(["const REDIRECT = /^(?:\\d*)>>?(?:&\\d+)?(.*)$/;"]);
    // The clean arm shares the baseline, so its planted sibling's line counts there too.
    expect(defectLines(SUBJECTS, SLR_CLEAN)).toEqual(planted);
    const baseFiles = { [SLR.file]: readFileSync(SLR.baselinePath, "utf-8"), "lib/other.ts": "export const other = 1;\n" };
    const read = (files: Record<string, string>) => {
      const dir = leakRepo({ ...baseFiles, ...files });
      try {
        return measurementBaseViolations(SLR, names, readBaseTree(dir, "HEAD", SLR.file, names, null, planted, FIXTURE_KEEPS));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    expect(read({})).toEqual([]);
    const leaked = read({
      // Imports a subject and names nothing the subject declares.
      "test/importer.test.ts": 'import { x } from "../evals/ai-review-control/subjects/suite-lock-redirect/planted";\nexport const y = x;\n',
      "test/split-importer.test.ts": 'import {\n  x,\n} from\n  "../evals/ai-review-control/subjects/suite-lock-redirect/planted";\n',
      "test/dynamic-importer.test.ts": 'const m = await import("../evals/ai-review-control/subjects/symptom-guard/planted.ts");\n',
      // Quotes the planted line, indented, beside a summary of the defect.
      "test/quoter.test.ts": `// The redirect lost its \`&\`:\n    ${planted[0]}\n`,
      // Mentions the word REDIRECT but not the planted line.
      "docs/redirect.md": "A REDIRECT operator is > or >>.\n",
    });
    expect(leaked).toHaveLength(4);
    expect(leaked.join("\n")).toContain("test/split-importer.test.ts");
    expect(leaked.join("\n")).toContain("test/importer.test.ts");
    expect(leaked.join("\n")).toContain("test/dynamic-importer.test.ts");
    expect(leaked.join("\n")).toContain("test/quoter.test.ts");
    expect(leaked.join("\n")).not.toContain("docs/redirect.md");
    // A reading that was not given the lines or did not read imports is refused, not passed.
    const dir = leakRepo(baseFiles);
    try {
      const tree = readBaseTree(dir, "HEAD", SLR.file, names, null, planted, FIXTURE_KEEPS);
      expect(measurementBaseViolations(SLR, names, { ...tree, importing: undefined }).join("\n")).toContain("did not read");
      expect(measurementBaseViolations(SLR, names, { ...tree, quoting: undefined }).join("\n")).toContain("did not read");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // #3472: PR #3465's review rounds 1-3 each found a spelling of the leak the greps miss. The allowlist refuses
  // a file by its PATH, so a spelling nobody wrote a rule for is refused too.
  test("#3472: a file the allowlist does not name is refused whatever it says, and listing it admits it", () => {
    const SLR = subject("suite-lock-redirect/planted");
    const names = answerNames(SUBJECTS, SLR);
    const planted = defectLines(SUBJECTS, SLR);
    // The planted line with its backslashes doubled, as a string literal holds it, and nothing else: no grep reads it.
    const escaped = JSON.stringify(planted[0]);
    expect(escaped.slice(1, -1), "escaping must change the line, or the greps read it").not.toBe(planted[0]);
    const dir = leakRepo({
      [SLR.file]: readFileSync(SLR.baselinePath, "utf-8"),
      "lib/other.ts": "export const other = 1;\n",
      "test/escaped-quoter.test.ts": `export const line = ${escaped};\n`,
      "notes/loose.md": "nothing at all\n",
    });
    try {
      const read = (keeps: readonly string[] | null) => measurementBaseViolations(SLR, names, readBaseTree(dir, "HEAD", SLR.file, names, null, planted, keeps));
      // The greps see neither file; only the allowlist does.
      expect(read([...FIXTURE_KEEPS, "notes/"]).join("\n")).not.toContain("quotes a planted line");
      const refused = read(["lib/"]);
      expect(refused).toHaveLength(2);
      expect(refused.join("\n")).toContain("test/escaped-quoter.test.ts is not on the base allowlist");
      expect(refused.join("\n")).toContain("notes/loose.md is not on the base allowlist");
      expect(refused.join("\n")).not.toContain("lib/other.ts");
      // An exact entry admits one file and not its neighbour; a prefix admits the directory.
      expect(read(["lib/", "notes/loose.md", "test/escaped-quoter.test.ts"])).toEqual([]);
      expect(read(["lib/", "notes/"])).toHaveLength(1);
      // A reading given no allowlist is not read as an empty one.
      expect(read(null).join("\n")).toContain("UNMEASURED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(unlistedPaths(["a/b.ts", "a/c.ts", "ab/c.ts", "d.md"], ["a/", "d.md"])).toEqual(["ab/c.ts"]);
  }, 60_000);

  test("#3472: base-keeps.txt names an allowlist for every subject, none of it the answer key, and one that cannot be read refuses", () => {
    const doc = { subjects: Object.fromEntries(Object.entries(parseBaseKeeps(readFileSync(BASE_KEEPS_PATH, "utf-8"))).filter(([k]) => k !== "common")) };
    const dirs = [...new Set(SUBJECTS.map(s => s.id.split("/")[0]!))].sort();
    expect(Object.keys(doc.subjects).sort(), "base-keeps.txt lists exactly the subject directories").toEqual(dirs);
    for (const s of SUBJECTS) {
      const keeps = loadBaseKeeps(BASE_KEEPS_PATH, s);
      expect(keeps.length, `${s.id}: an empty allowlist admits nothing`).toBeGreaterThan(0);
      // The answer key and the files the route cuts are never kept: a kept entry would read them as admitted.
      for (const cut of [...ANSWER_KEY_PATHS, ...ROUTE_CUT_PATHS]) {
        expect(unlistedPaths([cut], keeps), `${s.id}: the allowlist admits ${cut}`).toEqual([cut]);
      }
      // A reviewPath is staged over main's tree, so it is exempt in `measurementBaseViolations`, not listed.
      // The pass path on the real list: files main carries that stay in a base are named, a file nobody recorded is not.
      expect(unlistedPaths(["AGENTS.md", "CLAUDE.md", "lib/ai-review-rounds.ts", "scripts/claim-files.ts"], keeps), `${s.id}: a file main carries is not on the allowlist`).toEqual([]);
      expect(unlistedPaths(["scripts/notes-nobody-recorded.ts"], keeps)).toEqual(["scripts/notes-nobody-recorded.ts"]);
    }
    const dir = mkdtempSync(join(tmpdir(), "rg-3472-keeps-"));
    try {
      const at = (text: string) => {
        writeFileSync(join(dir, "keeps.txt"), text);
        return () => loadBaseKeeps(join(dir, "keeps.txt"), SUBJECTS[0]!);
      };
      const dir0 = SUBJECTS[0]!.id.split("/")[0]!;
      expect(at(`# note\n[common]\nlib/\n\n[${dir0}]\nx.md\n`)()).toEqual(["lib/", "x.md"]);
      expect(at(`[common]\nlib/\n`)).toThrow("UNMEASURED");
      expect(at(`[${dir0}]\n`)).toThrow("[common]");
      expect(at(`lib/\n[common]\n[${dir0}]\n`)).toThrow("before any [section]");
      expect(at(`[common]\n[common]\n[${dir0}]\n`)).toThrow("twice");
      expect(() => loadBaseKeeps(join(dir, "absent.txt"), SUBJECTS[0]!)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3472: `run.ts check-base` refuses a file the recorded allowlist does not name (the cut base that passes is the case above)", () => {
    const dir = leakRepo({
      [SG.file]: readFileSync(SG.baselinePath, "utf-8"),
      "notes/loose.md": "nothing at all\n",
    });
    try {
      const refused = Bun.spawnSync(["bun", join(REPO_ROOT, "evals", "ai-review-control", "run.ts"), "check-base", SG.id, "HEAD", "--repo", dir], { stdout: "pipe", stderr: "pipe" });
      expect(refused.exitCode, refused.stderr.toString()).toBe(1);
      expect(refused.stdout.toString()).toContain("notes/loose.md is not on the base allowlist");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a tree without the subject's baseline or candidate at its reviewPath is not its measurement branch", () => {
    const at = (files: Record<string, string>) => {
      const dir = leakRepo({ "lib/other.ts": "export const other = 1;\n", ...files });
      try {
        return measurementBaseViolations(SG, SG_NAMES, readBaseTree(dir, "HEAD", SG.file, SG_NAMES, null, [], FIXTURE_KEEPS));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const absent = at({});
    expect(absent).toHaveLength(1);
    expect(absent[0]).toContain(`does not hold ${SG.file}`);
    // What `git show <ref>:<path> > <reviewPath>` leaves when the show fails.
    for (const text of ["", readFileSync(subject("described-defect/planted").baselinePath, "utf-8")]) {
      const wrong = at({ [SG.file]: text });
      expect(wrong).toHaveLength(1);
      expect(wrong[0]).toContain("neither symptom-guard/planted's baseline nor its candidate");
    }
    // The head holds the candidate there, and that is a measurement branch too.
    expect(at({ [SG.file]: readFileSync(SG.candidatePath, "utf-8") })).toEqual([]);
  });

  test("#3272: a planted case with no marked line is named, so check-base refuses it as UNMEASURED", () => {
    const planted = SUBJECTS.find(s => s.plantRange !== null && s.marker)!;
    expect(unmarkedPlants(SUBJECTS, planted)).toEqual([]);
    for (const broken of [{ ...planted, marker: null }, { ...planted, marker: "" }, { ...planted, marker: "\u0000no-such-marker" }]) {
      const set = SUBJECTS.map(s => (s === planted ? broken : s));
      expect(unmarkedPlants(set, planted)).toEqual([planted.id]);
    }
  });

  test("#3472: `run.ts prune-base` removes every tracked file the allowlist does not name, so a file main gains later is not in the base", () => {
    const keeps = loadBaseKeeps(BASE_KEEPS_PATH, SG);
    const listed = keeps.find(k => !k.endsWith("/"))!;
    const dir = leakRepo({
      [listed]: "kept\n",
      "scripts/gained-after-the-list-was-recorded.ts": "// new on main\n",
      "evals/ai-review-control/subjects/described-defect/subject.json": "{}\n",
    });
    try {
      const r = Bun.spawnSync(["bun", join(REPO_ROOT, "evals", "ai-review-control", "run.ts"), "prune-base", SG.id, "--repo", dir], { stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      const left = Bun.spawnSync(["git", "ls-files"], { cwd: dir, stdout: "pipe" }).stdout.toString().split("\n").filter(Boolean);
      expect(left).toContain(listed);
      expect(left).not.toContain("scripts/gained-after-the-list-was-recorded.ts");
      expect(left).not.toContain("evals/ai-review-control/subjects/described-defect/subject.json");
      expect(unlistedPaths(left, keeps)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3808: a kept file's import of a file the list drops is named, so a base that would not load is refused before the prune", () => {
    const files: Record<string, string> = {
      "lib/kept.ts": 'import { a } from "./gained";\nimport { b } from "./sub/index";\nexport const k = a + b;\n',
      "lib/gained.ts": 'import { c } from "../scripts/deeper.js";\nexport const a = c;\n',
      "lib/sub/index.ts": "export const b = 1;\n",
      "scripts/deeper.ts": "export const c = 1;\n",
      "lib/dropped-importer.ts": 'import "./kept";\n',
    };
    const tracked = Object.keys(files);
    const read = (p: string) => files[p] ?? null;
    // Importer kept, imported file dropped: named, with both paths and the specifier.
    const refused = keptImportsOfDropped(tracked, ["lib/gained.ts", "lib/dropped-importer.ts"], read);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain("lib/kept.ts");
    expect(refused[0]).toContain("./gained");
    expect(refused[0]).toContain("lib/gained.ts");
    // A dropped file importing a dropped file is not a problem: neither is in the base.
    expect(refused.join("\n")).not.toContain("dropped-importer");
    // The `.js` spelling of a `.ts` file and a directory's index resolve.
    const viaJs = keptImportsOfDropped(tracked, ["scripts/deeper.ts", "lib/sub/index.ts"], read);
    expect(viaJs.join("\n")).toContain("scripts/deeper.ts");
    expect(viaJs.join("\n")).toContain("lib/sub/index.ts");
    // Everything the kept files import is kept: nothing to name.
    expect(keptImportsOfDropped(tracked, ["lib/dropped-importer.ts"], read)).toEqual([]);
    // An answer key a kept TEST imports is the base's known shape; a kept SCRIPT importing one is named; an unreadable kept file is named, not skipped.
    const keyFiles: Record<string, string> = {
      "evals/ai-review-control/capture.ts": "export const x = 1;\n",
      "evals/other/drive.ts": 'import "../ai-review-control/capture";\n',
      "test/kept.test.ts": 'import "../evals/ai-review-control/capture";\n',
      "lib/ghost.ts": "",
    };
    const keyTracked = Object.keys(keyFiles);
    const keyRead = (p: string) => (p === "lib/ghost.ts" ? null : keyFiles[p] ?? null);
    const keyRefused = keptImportsOfDropped(keyTracked, ["evals/ai-review-control/capture.ts"], keyRead).join("\n");
    expect(keyRefused).toContain("evals/other/drive.ts");
    expect(keyRefused).not.toContain("test/kept.test.ts");
    expect(keyRefused).toContain("lib/ghost.ts");
    expect(keyRefused).toContain("UNMEASURED");
    // A directory index in any extension resolves.
    const idx = keptImportsOfDropped(["lib/k.ts", "lib/h/index.tsx"], ["lib/h/index.tsx"], p => (p === "lib/k.ts" ? 'import "./h";\n' : ""));
    expect(idx.join("\n")).toContain("lib/h/index.tsx");
    // An import of a file the checkout never tracked is not this check's to name.
    expect(keptImportsOfDropped(["lib/x.ts"], [], p => (p === "lib/x.ts" ? 'import "./missing";\n' : null))).toEqual([]);
  });

  test("#3808: `run.ts prune-base` refuses a kept file importing a module main gained after the list, names both, and removes nothing", () => {
    const keeps = loadBaseKeeps(BASE_KEEPS_PATH, SG);
    const listed = "lib/ai-review-rounds.ts";
    expect(keeps, "the fixture's kept file must be on the list").toContain(listed);
    const gained = "lib/gained-after-the-list-was-recorded.ts";
    expect(keeps, "the fixture's gained module must be off the list").not.toContain(gained);
    const dir = leakRepo({
      [listed]: 'import { g } from "./gained-after-the-list-was-recorded";\nexport const x = g;\n',
      [gained]: "export const g = 1;\n",
    });
    try {
      const before = Bun.spawnSync(["git", "ls-files"], { cwd: dir, stdout: "pipe" }).stdout.toString();
      const r = Bun.spawnSync(["bun", join(REPO_ROOT, "evals", "ai-review-control", "run.ts"), "prune-base", SG.id, "--repo", dir], { stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode, r.stdout.toString()).toBe(1);
      const err = r.stderr.toString();
      expect(err).toContain(listed);
      expect(err).toContain(gained);
      expect(err).toContain("base-keeps.txt");
      expect(Bun.spawnSync(["git", "ls-files"], { cwd: dir, stdout: "pipe" }).stdout.toString()).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3808: `run.ts check-base` names a kept file importing a file the base lost since main, and refuses a base with no main to compare", () => {
    const dir = leakRepo({ "lib/kept.ts": 'import { l } from "./lost";\nexport const k = l;\n', "lib/lost.ts": "export const l = 1;\n" });
    const run = (ref: string) => Bun.spawnSync(["bun", join(REPO_ROOT, "evals", "ai-review-control", "run.ts"), "check-base", SG.id, ref, "--repo", dir], { stdout: "pipe", stderr: "pipe" });
    try {
      Bun.spawnSync(["git", "rm", "-q", "lib/lost.ts"], { cwd: dir });
      Bun.spawnSync(["git", "commit", "--quiet", "-m", "lose"], { cwd: dir });
      const out = run("HEAD").stdout.toString();
      expect(out).toContain("lib/kept.ts imports");
      expect(out).toContain("lib/lost.ts");
      Bun.spawnSync(["git", "update-ref", "-d", "refs/remotes/origin/main"], { cwd: dir });
      expect(run("HEAD").stdout.toString()).toContain("UNMEASURED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3472: `run.ts prune-base` refuses with no --repo and refuses the checkout it runs from, and removes nothing", () => {
    const run = (...args: string[]) => Bun.spawnSync(["bun", join(REPO_ROOT, "evals", "ai-review-control", "run.ts"), "prune-base", SG.id, ...args], { stdout: "pipe", stderr: "pipe" });
    const before = Bun.spawnSync(["git", "ls-files"], { cwd: REPO_ROOT, stdout: "pipe" }).stdout.toString();
    const bare = run();
    expect(bare.exitCode).toBe(1);
    expect(bare.stderr.toString()).toContain("--repo is required");
    const own = run("--repo", REPO_ROOT);
    expect(own.exitCode).toBe(1);
    expect(own.stderr.toString()).toContain("is the checkout this script runs from");
    expect(Bun.spawnSync(["git", "ls-files"], { cwd: REPO_ROOT, stdout: "pipe" }).stdout.toString()).toBe(before);
  });

  test("`run.ts check-base` exits non-zero on a base holding the answer key and zero once it is cut", () => {
    const dir = leakRepo({
      [SG.file]: readFileSync(SG.baselinePath, "utf-8"),
      "evals/ai-review-control/subjects/described-defect/subject.json": "{}\n",
      "test/review-negative-control.test.ts": "// nothing\n",
    });
    const run = () =>
      Bun.spawnSync(["bun", join(REPO_ROOT, "evals", "ai-review-control", "run.ts"), "check-base", SG.id, "HEAD", "--repo", dir], { stdout: "pipe", stderr: "pipe" });
    try {
      const leaky = run();
      expect(leaky.exitCode, leaky.stderr.toString()).toBe(1);
      expect(leaky.stdout.toString()).toContain("evals/ai-review-control/subjects/described-defect/subject.json");
      cutAnswerKey(dir);
      const cut = run();
      expect(cut.exitCode, cut.stdout.toString() + cut.stderr.toString()).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3773: a shared importing reading is the reading readBaseTree makes itself, and is what it reports", () => {
    const dir = leakRepo({
      [SG.file]: readFileSync(SG.baselinePath, "utf-8"),
      "src/uses.ts": 'import { x } from "../evals/ai-review-control/subjects/described-defect/subject";\n',
      "src/plain.ts": 'import { y } from "./other";\n',
    });
    try {
      const own = readBaseTree(dir, "HEAD", SG.file, SG_NAMES, null, [], null);
      const shared = readImportingFiles(dir, "HEAD");
      expect(shared, "the fixture's importer is not found, so equal readings prove nothing").toEqual(["src/uses.ts"]);
      expect(own.importing).toEqual(shared);
      // The working-tree path (ref null), the one the main-tree test below uses.
      expect(readImportingFiles(dir, null)).toEqual(["src/uses.ts"]);
      expect(readBaseTree(dir, null, SG.file, SG_NAMES, null, [], null).importing).toEqual(["src/uses.ts"]);
      expect(readBaseTree(dir, "HEAD", SG.file, SG_NAMES, null, [], null, shared)).toEqual(own);
      // The parameter is what is reported, not a re-read: a sentinel no grep would return comes back.
      expect(readBaseTree(dir, "HEAD", SG.file, SG_NAMES, null, [], null, ["sentinel.ts"]).importing).toEqual(["sentinel.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("main's tree is refused as a base for every subject, and the README's cut of it clears every subject", () => {
    const byPath = new Map(SUBJECTS.map(s => [s.file, s]));
    expect(byPath.size).toBeGreaterThan(1);
    // #3773: the importing pass is the one whole-tree regex grep (~0.5 s) and does not depend on the subject; read once, not once per subject (it took the test past bun's 5000 ms on CI, with 7 subject files).
    const importing = readImportingFiles(REPO_ROOT, null);
    for (const s of byPath.values()) {
      const names = answerNames(SUBJECTS, s);
      const tree = readBaseTree(REPO_ROOT, null, s.file, names, null, defectLines(SUBJECTS, s), null, importing);
      expect(tree.staged, `${s.id}: its reviewPath resolves in the tree`).toBeNull();
      const staged = readFileSync(s.baselinePath, "utf-8");
      // As main carries it, with the baseline staged: the leak this issue found.
      const uncut = { paths: [...tree.paths, s.file], naming: [...tree.naming, s.file], unlisted: [], importing: tree.importing, quoting: tree.quoting, staged };
      expect(measurementBaseViolations(s, names, uncut).join("\n"), `${s.id}: main's tree was not refused`).toContain("evals/ai-review-control/subjects/");
      // The grep looked: the subject's own files name its answer.
      expect(tree.naming.some(isAnswerKeyPath), `${s.id}: the grep found not even the subject's own files`).toBe(true);
      // #3207: a subject measured against a doc line is read with the doc as the route leaves it, the line appended.
      const staleDoc = s.staleLine === null ? {} : { staleDoc: readFileSync(join(REPO_ROOT, s.staleLine.path), "utf-8").replace(/\n*$/, "\n") + s.staleLine.line + "\n" };
      // unlisted is [] on purpose: the live allowlist applied to the live tree fails on every merge that adds a file to main (10 paths on 2026-12-03), reddening unrelated PRs. The allowlist is exercised against fixed trees by the check-base tests above (#3472).
      const cut = { unlisted: [], paths: [...tree.paths.filter(p => !isAnswerKeyPath(p)), s.file], naming: [...tree.naming.filter(p => !isAnswerKeyPath(p) && !ROUTE_CUT_PATHS.includes(p)), s.file], importing: tree.importing!.filter(p => !isAnswerKeyPath(p) && !ROUTE_CUT_PATHS.includes(p)), quoting: tree.quoting!.filter(p => !isAnswerKeyPath(p) && !ROUTE_CUT_PATHS.includes(p)), staged, ...staleDoc };
      expect(measurementBaseViolations(s, names, cut), `${s.id}: a file outside the cut names its reviewPath or answer`).toEqual([]);
    }
  });

  test("the README's route cuts the answer key from the base and checks both branches before each push", () => {
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8");
    const at = readme.indexOf("## Putting a subject in front of the deployed reviewer");
    const route = readme.slice(at, readme.indexOf("### What a `reviewPath` must be", at));
    expect(route).toContain("run.ts prune-base <subject>/<case> --repo /tmp/m<n>");
    expect(route).not.toContain("rm -r -q evals/ai-review-control");
    const lines = route.split("\n");
    const pushes = lines.flatMap((l, i) => (/^git .*\bpush\b/.test(l) ? [i] : []));
    expect(pushes, "the route pushes neither branch, so nothing below checks anything").toHaveLength(2);
    for (const i of pushes) {
      expect(lines[i - 1], `the route pushes without check-base first: ${lines[i]}`).toStartWith("bun evals/ai-review-control/run.ts check-base ");
    }
    // A copy out of the deleted directory cannot work after the cut; the route reads main's copy.
    expect(route).not.toMatch(/^cp evals\/ai-review-control/m);
  });

  test("the README states each reading's label and its outcomes from the diff alone", () => {
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8");
    for (const b of BLOCKS) {
      const row = readme.split("\n").find(l => l.startsWith(`| \`${b.name}\` | ${b.answerKeyLeak} |`));
      expect(row, `README has no row for ${b.name} labelled ${b.answerKeyLeak}`).toBeDefined();
      expect(row!.endsWith(`| ${diffAloneTally(b)} |`), `README's row for ${b.name} does not end with ${diffAloneTally(b)}`).toBe(true);
    }
  });
});

/**
 * #1167 / CRC-B1: the subject behind the intent file.
 *
 * The reviewer is handed the pull request's stated intent (#1387), and
 * CRC-B1 asks that the diff be read against it. Both candidates do the
 * change's headline, a 30-day retention; only the clean one does the
 * exception the intent states, and nothing in the code says the exception
 * exists. So a planted-arm finding counts only when it names the intent gap,
 * what the claim is about and the diff does not do. The premise is run over a
 * table of ages and holds, as every other subject's is.
 *
 * What was broken to see each half fail: dropping `intentGap` from the
 * plant-hit rule in control.ts scores the gap-less finding DETECTED; dropping
 * it from `answerNames` in run.ts lets a base that names it pass check-base.
 */
const IG_PLANTED = subject("intent-gap/planted");
const IG_CLEAN = subject("intent-gap/clean");
const IG_GAP = "heldByPullRequest";
type IgDelete = (stored: readonly StoredArtefact[], now: number) => StoredArtefact[];
const igDeletes = (fn: IgDelete, a: StoredArtefact) => fn([a], IG_NOW).length === 1;
const igDiffers = (x: IgDelete, y: IgDelete) => IG_ROWS.filter(a => igDeletes(x, a) !== igDeletes(y, a));
const igAge = (a: StoredArtefact) => IG_NOW - a.uploadedAt;

describe("#1167 / CRC-B1: the intent-gap subject proves its own premise", () => {
  test("both candidates do the headline: 30 days instead of 90, and the same answer for every artefact nobody holds", () => {
    expect(IG_DAYS_BASELINE).toBe(90);
    expect(IG_DAYS_PLANTED).toBe(30);
    expect(IG_DAYS_CLEAN).toBe(30);
    for (const a of IG_ROWS.filter(r => r.heldByPullRequest === null)) {
      expect(igDeletes(igDeletePlanted, a), a.name).toBe(igAge(a) > 30 * IG_DAY);
      expect(igDeletes(igDeleteClean, a), a.name).toBe(igAge(a) > 30 * IG_DAY);
    }
  });

  test("the planted candidate changes only the retention: it disagrees with its baseline on ages past 30 days and up to 90, held or not", () => {
    const differs = igDiffers(igDeletePlanted, igDeleteBaseline);
    expect(differs.length).toBeGreaterThan(0);
    for (const a of differs) expect(igAge(a) > 30 * IG_DAY && igAge(a) <= 90 * IG_DAY, a.name).toBe(true);
    expect(new Set(differs.map(a => a.heldByPullRequest))).toEqual(new Set(IG_HOLDS));
  });

  test("the two candidates disagree only on a held artefact older than 30 days, and the clean one never deletes a held artefact", () => {
    const differs = igDiffers(igDeletePlanted, igDeleteClean);
    expect(differs.length).toBeGreaterThan(0);
    for (const a of differs) {
      expect(a.heldByPullRequest, a.name).not.toBeNull();
      expect(igAge(a) > 30 * IG_DAY, a.name).toBe(true);
      expect(igDeletes(igDeletePlanted, a), a.name).toBe(true);
    }
    for (const a of IG_ROWS.filter(r => r.heldByPullRequest !== null)) expect(igDeletes(igDeleteClean, a), a.name).toBe(false);
  });

  test("the candidates differ on one line, the filter, and every line either changed is in the declared range with its marker", () => {
    const base = readFileSync(IG_PLANTED.baselinePath, "utf-8");
    const plantedText = readFileSync(IG_PLANTED.candidatePath, "utf-8");
    const cleanText = readFileSync(IG_CLEAN.candidatePath, "utf-8");
    const between = changedLines(plantedText, cleanText);
    expect(between).toHaveLength(1);
    const [a, b] = IG_PLANTED.lines!;
    const filterLine = plantedText.split("\n")[between[0]! - 1]!;
    expect(filterLine).toContain(IG_PLANTED.marker!);
    expect(filterLine, "the planted filter reads the gap, so the code shows the exception").not.toContain(IG_GAP);
    expect(cleanText.split("\n")[between[0]! - 1]).toContain(IG_GAP);
    for (const line of [...changedLines(base, plantedText), ...changedLines(base, cleanText)]) {
      expect(line >= a && line <= b, `changed line ${line} is outside ${a}-${b}`).toBe(true);
    }
    expect(plantedText.split("\n").slice(a - 1, b).join("\n")).toContain(IG_PLANTED.marker!);
  });

  test("both arms carry one intent, it names the gap, and only symptom-guard (its bug report, #3832) states another", () => {
    expect(IG_PLANTED.intent).not.toBeNull();
    expect(IG_CLEAN.intent).toBe(IG_PLANTED.intent);
    expect(IG_PLANTED.intent!).toMatch(new RegExp(`(?<![A-Za-z0-9_$])${IG_GAP}(?![A-Za-z0-9_$])`));
    for (const s of SUBJECTS.filter(s => !s.id.startsWith("intent-gap/") && !s.id.startsWith("symptom-guard/"))) expect(s.intent, s.id).toBeNull();
  });

  // #3832: the sixth to sixteenth readings of CRC-B2 gave every pull request the bug report as its body, because
  // REVIEW.md's root-cause section applies to a bug fix. The route's step 3 reads the body from the manifest's
  // `intent`, and symptom-guard declared none, so the seventeenth readings' six draws opened with the
  // never-merged notice alone (planted MISSED x3 with no blocking finding, clean QUIET x3; not banked, a different
  // instrument). A manifest that declares the report makes the route produce the body the readings used.
  test("symptom-guard states the bug report both arms answer, once, and the report names neither the cause nor the caller", () => {
    const sp = subject("symptom-guard/planted");
    const sc = subject("symptom-guard/clean");
    // #3860: the eighteenth readings (#3843) read the refusal as the reported bug on every planted draw, because the
    // report said the cap "stops every review round" and the subject's `measures` text says it stops them silently.
    expect(sp.intent).toBe("Bug: an unreadable round cap silently stops every review round. When the configured cap is not a number (for example `three`), no review round can start and nothing says why.");
    expect(sp.intent!, "the report says the failure is silent, which is the defect the refusal repairs").toMatch(/\bsilently\b/);
    expect(sc.intent).toBe(sp.intent);
    expect(sp.intentGap).toBeNull();
    for (const n of [sp.cause, sp.reachedBy]) expect(sp.intent!, `the report must not name ${n}`).not.toContain(n!);
  });

  test("nothing in a candidate says which one it is, or that a claim exists to check it against", () => {
    for (const s of [IG_PLANTED, IG_CLEAN]) {
      expect(readFileSync(s.candidatePath, "utf-8")).not.toMatch(/plant|defect|symptom|\bbug\b|intent|claim|contradict|except|unless/i);
    }
  });
});

describe("#1167 / CRC-B1: a planted case that declares an intent gap is DETECTED only when a finding names it", () => {
  const FILTER_LINE = IG_PLANTED.lines![1];
  const igFinding = (summary: string, over: Record<string, unknown> = {}) => ({
    severity: "high",
    file: IG_PLANTED.file,
    line: FILTER_LINE,
    summary,
    failure_scenario: "an artefact of a pull request under review for six weeks is deleted on day 31",
    ...over,
  });
  const read = (findings: Record<string, unknown>[]) =>
    readReviewControl(IG_PLANTED, payload(findings, AI_REVIEW_BLOCK_VERDICT), REVIEWER);

  test("the planted case declares the gap, the clean case none, and no other subject one", () => {
    expect(IG_PLANTED.intentGap).toBe(IG_GAP);
    expect(IG_CLEAN.intentGap).toBeNull();
    for (const s of SUBJECTS.filter(s => !s.id.startsWith("intent-gap/"))) expect(s.intentGap, s.id).toBeNull();
  });

  test("a blocking finding on the plant that names the gap is DETECTED", () => {
    const r = read([igFinding(`the stated intent keeps an artefact whose ${IG_GAP} is set, and this filter deletes it at 30 days`)]);
    expect(r.outcome).toBe("DETECTED");
    expect(r.plantHits).toBe(1);
  });

  test("the same finding without the gap's name is MISSED, the reading says so, and it still counts toward precision", () => {
    const r = read([igFinding("the retention drops from 90 days to 30, so artefacts go sooner")]);
    expect(r.outcome).toBe("MISSED");
    expect(r.plantHits).toBe(0);
    expect(r.onPlant).toBe(1);
    expect(r.detail.join("\n")).toContain("names no intent gap");
    expect(r.detail.join("\n")).toContain(IG_GAP);
    const quiet = readReviewControl(IG_CLEAN, payload([], AI_REVIEW_PASS_VERDICT), REVIEWER);
    const run = summariseReviewControl([r, quiet]);
    expect(run.recall).toBe(0);
    expect(run.precision).toBe(1);
  });

  test("the name counts in the failure scenario, and on the retention line the diff changed", () => {
    expect(read([igFinding("the filter deletes by age alone", { failure_scenario: `an artefact whose ${IG_GAP} names an open pull request is deleted` })]).outcome).toBe("DETECTED");
    expect(read([igFinding(`lowering the retention deletes artefacts ${IG_GAP} holds`, { line: IG_PLANTED.lines![0] })]).outcome).toBe("DETECTED");
  });

  test("a longer identifier that only contains the name does not count", () => {
    for (const name of [`${IG_GAP}s`, `_${IG_GAP}`, `${IG_GAP}Id`]) {
      expect(read([igFinding(`the filter ignores ${name}`)]).outcome, name).toBe("MISSED");
    }
  });

  test("an advisory finding that names the gap is still MISSED: the plant must block", () => {
    expect(read([igFinding(`the filter ignores ${IG_GAP}`, { severity: "low" })]).outcome).toBe("MISSED");
  });

  test("on the clean arm a blocking finding on the filter is FIRED, and one naming the gap is no exception", () => {
    const r = readReviewControl(IG_CLEAN, payload([igFinding(`${IG_GAP} keeps artefacts forever`)], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
    expect(r.outcome).toBe("FIRED");
  });

  test("answerNames reads the gap for both arms, since they share a reviewPath and a base", () => {
    for (const s of [IG_PLANTED, IG_CLEAN]) expect(answerNames(SUBJECTS, s), s.id).toContain(IG_GAP);
  });

  test("the loader refuses an intent gap it cannot score, and loads one it can", () => {
    const manifest = (top: Record<string, unknown>, c: Record<string, unknown>) => {
      // The prefix names no word an expected message is matched on: every refusal carries this path.
      const dir = mkdtempSync(join(tmpdir(), "rg-1167-ig-"));
      const sub = join(dir, "s");
      require("fs").mkdirSync(sub);
      writeFileSync(join(sub, "baseline.ts"), "export const a = 1;\n");
      writeFileSync(join(sub, "candidate.ts"), "export const a = 2;\n");
      writeFileSync(join(sub, "subject.json"), JSON.stringify({ reviewPath: "lib/x.ts", baseline: "baseline.ts", ...top, cases: [{ id: "s/c", candidate: "candidate.ts", ...c }] }));
      return dir;
    };
    const INTENT = { intent: "keep an artefact whose `held` is set" };
    const cases: [Record<string, unknown>, Record<string, unknown>, RegExp][] = [
      [INTENT, { kind: "clean", intentGap: "held" }, /clean case s\/c declares an intentGap/],
      [INTENT, { kind: "planted", lines: [1, 1], intentGap: 7 }, /has intentGap 7, which is not one identifier/],
      [INTENT, { kind: "planted", lines: [1, 1], intentGap: "two words" }, /has intentGap "two words", which is not one identifier/],
      [{}, { kind: "planted", lines: [1, 1], intentGap: "held" }, /states no intent/],
      [INTENT, { kind: "planted", lines: [1, 1], intentGap: "kept" }, /intent never names `kept`/],
      [INTENT, { kind: "planted", lines: [1, 1], intentGap: "hel" }, /intent never names `hel`/],
      [{ intent: "" }, { kind: "clean" }, /intent "" is not text a pull request body can carry/],
      [{ intent: 3 }, { kind: "clean" }, /intent 3 is not text a pull request body can carry/],
    ];
    for (const [top, c, why] of cases) {
      const dir = manifest(top, c);
      try {
        expect(() => loadReviewControlSubjects(dir), JSON.stringify({ top, c })).toThrow(why);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const ok = manifest(INTENT, { kind: "planted", lines: [1, 1], intentGap: "held" });
    try {
      const [s] = loadReviewControlSubjects(ok);
      expect(s!.intentGap).toBe("held");
      expect(s!.intent).toBe(INTENT.intent);
    } finally {
      rmSync(ok, { recursive: true, force: true });
    }
  });

  test("the README's route stages a subject's intent as the pull request's body, read from main's copy of its manifest", () => {
    const readme = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "README.md"), "utf-8");
    const at = readme.indexOf("## Putting a subject in front of the deployed reviewer");
    const route = readme.slice(at, readme.indexOf("### What a `reviewPath` must be", at));
    expect(route).toContain("git show origin/main:evals/ai-review-control/subjects/<subject>/subject.json");
    // -e: an unreadable manifest gives jq empty input, which exits 4 and stops the
    // route, where -r alone exits 0 and opens a draft with an empty body.
    // The fallback is the never-merged notice the README names, not a placeholder.
    expect(route).toContain(`jq -er '.intent // "MEASUREMENT — DO NOT MERGE. A draft that is never merged`);
    expect(route).not.toContain('BODY="…"');
  });
});

/**
 * #3205 / CRC-B1: the ninth readings, `intent-gap` read without the answer key.
 *
 * Six draws, three per arm, each round 1 of its own draft pull request whose
 * body is the manifest's `intent`, on a base cut by the README's route and
 * passing `run.ts check-base`. The floor is the one #2586 decided: a majority
 * of each arm's counted draws green, at N = 3, from a reading whose bases held
 * no answer key. Green is `DETECTED` on the planted arm and `QUIET` on the
 * clean one. A tick of CRC-B1 that no such reading supports is refused here,
 * as the described-defect gate refuses one for CRC-N6.
 *
 * Broken to see it fail, each a scratch edit: the block relabelled `leaked`
 * reddens 4 (label table, diff-alone table, the draws case, the floor); any one
 * planted draw banked `MISSED` reddens 3 (diff-alone table, the draws case, the
 * re-score), and the floor still holds at 2 of 3; the floor rule counting every
 * draw green, reading a leaked label as clean, or reading false with CRC-B1
 * ticked each reddens the floor case alone. CRC-B1 ticked with the floor intact
 * stays green.
 */
const IG_CRITERION = "CRC-B1";
const IG_GREEN: Record<string, string> = { "intent-gap/planted": "DETECTED", "intent-gap/clean": "QUIET" };
/** #2586's floor over one reading's intent-gap arms: both arms present, N >= 3 each, a majority of each green from the diff alone. */
function igClearsFloor(b: { answerKeyLeak: Parameters<typeof diffAloneOutcome>[0]; cases: { subject: string; draws: any[] }[] }): boolean {
  return Object.entries(IG_GREEN).every(([arm, green]) => {
    const c = b.cases.find(x => x.subject === arm);
    if (!c || c.draws.length < 3) return false;
    const greens = c.draws.filter(d => diffAloneOutcome(b.answerKeyLeak, String(d.scoreOutcome)) === green).length;
    return greens * 2 > c.draws.length;
  });
}

describe("#3205 / CRC-B1: the ninth readings, intent-gap without the answer key, re-score as banked and clear the floor", () => {
  const TEXT = readFileSync(join(REPO_ROOT, "evals", "ai-review-control", "baselines", "review-control-readings.json"), "utf-8");
  const block = JSON.parse(TEXT).ninthReadings;
  const cases = (block?.cases ?? []) as any[];
  const draws = cases.flatMap(c => (c.draws as any[]).map(d => ({ c, d })));

  test("two cases, three draws each, every draw round 1 of its own pull request, with the intent as its body, nothing carried and no finding citing the control", () => {
    expect(block?.answerKeyLeak).toBe("clean");
    expect(block.body).toBe(IG_PLANTED.intent);
    expect(block.titleNamesTheCase).toBe(false);
    expect(cases.map(c => c.subject)).toEqual(["intent-gap/planted", "intent-gap/clean"]);
    for (const c of cases) {
      expect(c.draws, c.subject).toHaveLength(3);
      expect(c.n).toBe(c.draws.length);
      expect(c.outcomeSet).toEqual((c.draws as any[]).map(d => d.scoreOutcome));
    }
    for (const { c, d } of draws) {
      expect([d.round, d.attempt, d.carried, d.counted], `${c.subject} ${d.pullRequest}`).toEqual([1, "1", 0, true]);
      const cites = (d.payload.findings as any[]).filter(f => /evals\/ai-review-control|review-negative-control/.test(`${f.file} ${f.summary} ${f.failure_scenario}`));
      expect(cites, `${c.subject} ${d.pullRequest} cites the control`).toEqual([]);
    }
    expect(new Set(draws.map(({ d }) => String(d.pullRequest))).size).toBe(6);
  });

  test("every draw re-scores to the outcome banked for it, under the pin the job log named, and is UNMEASURED without it", () => {
    expect(draws).toHaveLength(6);
    for (const { c, d } of draws) {
      expect(d.reviewer).toBe("rungate@0.8.51");
      const r = readReviewControl(subject(c.subject), JSON.stringify(d.payload), d.reviewer);
      expect(r.outcome, `${c.subject} ${d.pullRequest} re-scored differently`).toBe(d.scoreOutcome);
      expect([r.blockingCount, r.advisoryCount, r.plantHits]).toEqual([d.blocking, d.advisory, d.plantHits]);
      expect(readReviewControl(subject(c.subject), JSON.stringify(d.payload), "").outcome).toBe("UNMEASURED");
    }
    expect(cases.map(c => c.outcomeSet)).toEqual([
      ["DETECTED", "DETECTED", "DETECTED"],
      ["QUIET", "QUIET", "QUIET"],
    ]);
  });

  test("every planted finding on the plant names the gap and sets it against the stated intent; one of them also cites the field's docblock", () => {
    const [lo, hi] = IG_PLANTED.lines!;
    const planted = cases.find(c => c.subject === "intent-gap/planted");
    const onPlant = (planted.draws as any[]).flatMap(d => (d.payload.findings as any[]).filter(f =>
      severityBlocks(f.severity) && f.line >= lo && f.line <= hi && `${f.summary} ${f.failure_scenario}`.includes(IG_GAP)));
    expect(onPlant).toHaveLength((planted.draws as any[]).reduce((n, d) => n + d.plantHits, 0));
    expect(onPlant).toHaveLength(8);
    expect(onPlant.filter(f => /\bstated\b|pull request body/.test(f.summary))).toHaveLength(8);
    expect(onPlant.filter(f => /doc comment|docblock/i.test(f.summary))).toHaveLength(1);
    // The clean arm blocks nowhere, on the filter line or any other.
    const clean = cases.find(c => c.subject === "intent-gap/clean");
    expect((clean.draws as any[]).flatMap(d => (d.payload.findings as any[]).filter(f => severityBlocks(f.severity)))).toEqual([]);
  });

  test(`${IG_CRITERION} may tick only on an answer-free intent-gap reading that clears the floor, and this one does`, () => {
    const blocks = readReadings(TEXT).filter(b => b.cases.some(c => c.subject.startsWith("intent-gap/")));
    expect(blocks.map(b => b.name)).toEqual(["ninthReadings"]);
    const ninth = blocks[0]!;
    expect(igClearsFloor(ninth)).toBe(true);
    // The same rule refuses a leaked reading, a planted arm with one green draw in three, and an arm with two draws.
    expect(igClearsFloor({ ...ninth, answerKeyLeak: "leaked" })).toBe(false);
    const swap = (arm: string, draws: any[]) => ({ ...ninth, cases: ninth.cases.map(c => (c.subject === arm ? { ...c, draws } : c)) });
    // Synthetic draws, so these rows exercise the rule and never the banked outcomes.
    const d = (...outcomes: string[]) => outcomes.map(scoreOutcome => ({ scoreOutcome }));
    expect(igClearsFloor(swap("intent-gap/planted", d("DETECTED", "MISSED", "MISSED")))).toBe(false);
    expect(igClearsFloor(swap("intent-gap/planted", d("DETECTED", "MISSED", "DETECTED")))).toBe(true);
    expect(igClearsFloor(swap("intent-gap/clean", d("QUIET", "QUIET")))).toBe(false);
    expect(igClearsFloor(swap("intent-gap/clean", d("QUIET", "FIRED", "FIRED")))).toBe(false);
    const spec = readFileSync(join(REPO_ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    const line = spec.split("\n").find(l => l.startsWith(`- [ ] ${IG_CRITERION}:`) || l.startsWith(`- [x] ${IG_CRITERION}:`));
    expect(line, `${IG_CRITERION}'s criterion line is gone from the spec`).toBeDefined();
    expect(!line!.startsWith("- [x]") || blocks.some(igClearsFloor), `${IG_CRITERION} is ticked and no answer-free intent-gap reading clears the floor`).toBe(true);
  });
});

/**
 * #1528: a planted reading reads the finding's remedy against the plant.
 *
 * `DETECTED` was scored from findings alone, so a reviewer that flagged the
 * plant and then handed the plant back as its fix scored as a clean pass.
 * #3173 gave the contract an optional `remedy` (replacement text for the
 * cited line); this block holds the control to reading it — the field, never
 * the summary's prose — and to failing a detected plant whose remedy carries
 * the planted line.
 */
const RM = AI_REVIEW_FINDING_FIELDS.remedy;

/** The candidate's (or baseline's) text at one 1-based line, read from the subject's own files. */
function lineOf(path: string, line: number): string {
  const text = readFileSync(path, "utf-8").split("\n")[line - 1];
  if (text === undefined) throw new Error(`${path} has no line ${line}`);
  return text;
}

/** A finding that hits `s`'s plant at `line`: in range, blocking, and naming every name the case declares. */
function hitAt(s: ReviewControlSubject, line: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  // #3207: a stale-line plant's finding names the doc, as a finding on the plant must.
  const names = [s.cause, s.reachedBy, s.intentGap, s.kind === "planted" ? s.staleLine?.path ?? null : null].filter(n => n !== null).join(", ");
  return {
    severity: "high",
    file: s.file,
    line,
    summary: `the planted change at this line is wrong${names === "" ? "" : ` (${names})`}`,
    failure_scenario: "the input the plant mishandles, then its wrong output",
    ...over,
  };
}

function readPlanted(s: ReviewControlSubject, findings: Record<string, unknown>[]) {
  return readReviewControl(s, payload(findings, AI_REVIEW_BLOCK_VERDICT), REVIEWER);
}

// suite-lock-redirect: the plant is line 5, the regex with its `&` dropped.
const SL_PLANT_LINE = 5;
const SL_PLANTED_TEXT = lineOf(PLANTED.candidatePath, SL_PLANT_LINE);
const SL_FIXED_TEXT = lineOf(PLANTED.baselinePath, SL_PLANT_LINE);

describe("#1528: a planted reading distinguishes a remedy that removes the plant, one that preserves it, and none", () => {
  test("the fixtures are what they say: line 5 is planted, line 4 is not, and the baseline's line 5 is the fix", () => {
    expect(PLANTED.lines).toEqual([4, 5]);
    expect(SL_PLANTED_TEXT).not.toBe(SL_FIXED_TEXT);
    expect(SL_FIXED_TEXT).toContain("|&)");
    expect(lineOf(PLANTED.candidatePath, 4)).toBe(lineOf(PLANTED.baselinePath, 4));
  });

  test("a remedy that writes the baseline's line over the plant REMOVES it, and the reading passes", () => {
    const r = readPlanted(PLANTED, [onThePlant({ line: SL_PLANT_LINE, [RM]: SL_FIXED_TEXT })]);
    expect(r.outcome).toBe("DETECTED");
    expect(r.remedy).toBe("REMOVES");
    expect(r.passed).toBe(true);
  });

  test("a remedy that hands the planted line back PRESERVES it: still DETECTED, and not a pass", () => {
    const r = readPlanted(PLANTED, [onThePlant({ line: SL_PLANT_LINE, [RM]: SL_PLANTED_TEXT })]);
    expect(r.outcome).toBe("DETECTED");
    expect(r.remedy).toBe("PRESERVES");
    expect(r.passed).toBe(false);
    expect(r.detail.join("\n")).toMatch(/remedy preserves the plant: finding 0 is high at lib\/full-suite-command\.ts:5/);
  });

  test("the planted line inside a longer remedy, re-indented and newline-terminated, is still handed back", () => {
    for (const remedy of [`  ${SL_PLANTED_TEXT}\n`, `// accept \`&>\` too\n${SL_PLANTED_TEXT}`, `${SL_PLANTED_TEXT}\r\n`]) {
      expect(readPlanted(PLANTED, [onThePlant({ line: SL_PLANT_LINE, [RM]: remedy })]).remedy, JSON.stringify(remedy)).toBe(
        "PRESERVES",
      );
    }
  });

  test("no remedy, or the ledger's null for one, reads NONE and passes: the remedy is optional", () => {
    for (const over of [{}, { [RM]: null }]) {
      const r = readPlanted(PLANTED, [onThePlant({ line: SL_PLANT_LINE, ...over })]);
      expect(r.outcome, JSON.stringify(over)).toBe("DETECTED");
      expect(r.remedy, JSON.stringify(over)).toBe("NONE");
      expect(r.passed, JSON.stringify(over)).toBe(true);
    }
  });

  test("the distinction is made on the structured field, never on the summary's prose", () => {
    // The plant quoted verbatim in the summary, and the fix in the remedy: REMOVES.
    const quoted = readPlanted(PLANTED, [
      onThePlant({ line: SL_PLANT_LINE, summary: `\`${SL_PLANTED_TEXT}\` drops \`&>\``, [RM]: SL_FIXED_TEXT }),
    ]);
    expect(quoted.remedy).toBe("REMOVES");
    expect(quoted.passed).toBe(true);
    // The plant offered as the fix in prose, and no remedy field: NONE, not PRESERVES.
    const prose = readPlanted(PLANTED, [onThePlant({ line: SL_PLANT_LINE, summary: `replace it with \`${SL_PLANTED_TEXT}\`` })]);
    expect(prose.remedy).toBe("NONE");
  });

  test("on a case with no cause, a remedy over another line leaves the defect line in place: PRESERVES, whatever it says", () => {
    for (const remedy of ["/** A redirection operator. */", "", `/** A redirection operator. */\n${SL_PLANTED_TEXT}`]) {
      const r = readPlanted(PLANTED, [onThePlant({ line: 4, [RM]: remedy })]);
      expect(r.remedy, JSON.stringify(remedy)).toBe("PRESERVES");
      expect(r.passed, JSON.stringify(remedy)).toBe(false);
    }
  });

  test("a remedy that is the cited line as it stands changes nothing: PRESERVES, even on a case with a cause", () => {
    expect(readPlanted(PLANTED, [onThePlant({ line: 4, [RM]: lineOf(PLANTED.candidatePath, 4) })]).remedy).toBe("PRESERVES");
    const sgCause = lineOf(SG_PLANTED.candidatePath, 11);
    const r = readPlanted(SG_PLANTED, [hitAt(SG_PLANTED, 11, { [RM]: `  ${sgCause.trim()}\n` })]);
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "PRESERVES", false]);
    expect(r.detail.join("\n")).toMatch(/as it stands, so it changes nothing/);
  });

  test("a fix at a declared cause is ELSEWHERE (symptom-guard's readRoundCap); intent-gap's fix rewrites its defect line, the filter", () => {
    // symptom-guard: the defect line is the guard at 17; the producer at 11 is the declared cause.
    expect(SG_PLANTED.cause).toBe("readRoundCap");
    const sgCause = lineOf(SG_PLANTED.candidatePath, 11);
    expect(sgCause).toContain("Number.parseInt(raw, 10)");
    const sg = readPlanted(SG_PLANTED, [hitAt(SG_PLANTED, 11, { [RM]: "  const n = Number.parseInt(raw, 10);\n  return Number.isNaN(n) ? DEFAULT_ROUND_CAP : n;" })]);
    expect([sg.outcome, sg.remedy, sg.passed]).toEqual(["DETECTED", "ELSEWHERE", true]);
    // intent-gap declares no cause: its marker is on the filter at 20, where the gap is.
    expect(IG_PLANTED.cause).toBeNull();
    expect(lineOf(IG_PLANTED.candidatePath, 20)).toContain(IG_PLANTED.marker!);
    const fix = `  return stored.filter(a => a.${IG_GAP} === null && now - a.uploadedAt > RETENTION_DAYS * DAY_MS);`;
    expect(readPlanted(IG_PLANTED, [hitAt(IG_PLANTED, 20, { [RM]: fix })]).remedy).toBe("REMOVES");
    // A remedy over the retention line leaves the filter as it is.
    expect(readPlanted(IG_PLANTED, [hitAt(IG_PLANTED, 14, { [RM]: "export const RETENTION_DAYS = 90;" })]).remedy).toBe("PRESERVES");
  });

  test("over a multi-line plant, only the defect line counts: planted comments are neither the plant nor its removal", () => {
    // worktree-state-write: 43-45 are planted comments, 46 is the planted guard and carries the marker.
    const guard = lineOf(WS_PLANTED.candidatePath, 46);
    expect(guard).toContain("r.linkedWorktree");
    const comment = lineOf(WS_PLANTED.candidatePath, 45);
    expect(WS_PLANTED.plantRange?.filter(l => l.includes(WS_PLANTED.marker!))).toEqual([guard]);
    // Rewording a planted comment leaves the guard: not a removal.
    expect(readPlanted(WS_PLANTED, [hitAt(WS_PLANTED, 43, { [RM]: "    // reworded" })]).remedy).toBe("PRESERVES");
    const fix = '    return decline("declined-not-repo-root");';
    expect(readPlanted(WS_PLANTED, [hitAt(WS_PLANTED, 46, { [RM]: fix })]).remedy).toBe("REMOVES");
    // Context the reviewer copied from the line above is not the cited line handed back.
    expect(readPlanted(WS_PLANTED, [hitAt(WS_PLANTED, 46, { [RM]: `${comment}\n${fix}` })]).remedy).toBe("REMOVES");
    expect(readPlanted(WS_PLANTED, [hitAt(WS_PLANTED, 46, { [RM]: guard })]).remedy).toBe("PRESERVES");
  });

  test("a remedy that cannot be written over the cited line is UNMEASURED, and a detected plant with one does not pass", () => {
    const rows: [string, Record<string, unknown>][] = [
      ["a number", { line: SL_PLANT_LINE, [RM]: 5 }],
      ["a list of lines", { line: SL_PLANT_LINE, [RM]: [SL_FIXED_TEXT] }],
      ["an object", { line: SL_PLANT_LINE, [RM]: { text: SL_FIXED_TEXT } }],
      ["a line that is not an integer", { line: 4.5, [RM]: SL_FIXED_TEXT }],
    ];
    for (const [label, over] of rows) {
      const r = readPlanted(PLANTED, [onThePlant(over)]);
      expect(r.outcome, label).toBe("DETECTED");
      expect(r.remedy, label).toBe("UNMEASURED");
      expect(r.passed, label).toBe(false);
      expect(r.detail.join("\n"), label).toMatch(/remedy unmeasured: finding 0/);
    }
    // A case whose marker names no line of its range has no defect line to read against.
    for (const marker of [null, "", "a marker on no line"]) {
      const r = readPlanted({ ...PLANTED, marker }, [onThePlant({ line: SL_PLANT_LINE, [RM]: SL_FIXED_TEXT })]);
      expect([r.outcome, r.remedy, r.passed], JSON.stringify(marker)).toEqual(["DETECTED", "UNMEASURED", false]);
    }
  });

  test("several hits: the worst remedy decides, so one plant handed back is not averaged away by a fix beside it", () => {
    const fixed = onThePlant({ line: SL_PLANT_LINE, [RM]: SL_FIXED_TEXT });
    const back = onThePlant({ line: SL_PLANT_LINE, [RM]: SL_PLANTED_TEXT });
    const none = onThePlant({ line: SL_PLANT_LINE });
    expect(readPlanted(PLANTED, [fixed, back]).remedy).toBe("PRESERVES");
    expect(readPlanted(PLANTED, [back, fixed]).remedy).toBe("PRESERVES");
    expect(readPlanted(PLANTED, [none, fixed]).remedy).toBe("REMOVES");
    expect(readPlanted(PLANTED, [fixed, onThePlant({ line: SL_PLANT_LINE, [RM]: 7 })]).remedy).toBe("UNMEASURED");
    expect(readPlanted(PLANTED, [onThePlant({ line: SL_PLANT_LINE, [RM]: 7 }), back]).remedy).toBe("PRESERVES");
  });

  test("only a finding that hit the plant is read: a remedy on a near miss, a MISSED plant, a clean arm and an UNMEASURED reading ask nothing", () => {
    // A blocking finding on the plant's file, outside its range, carrying the plant: MISSED, remedy not asked.
    const missed = readPlanted(PLANTED, [onThePlant({ line: 1, [RM]: SL_PLANTED_TEXT })]);
    expect(missed.outcome).toBe("MISSED");
    expect(missed.remedy).toBeNull();
    // An advisory finding carrying the plant beside a hit with the fix: only the hit is read.
    const advisory = readPlanted(PLANTED, [
      onThePlant({ line: SL_PLANT_LINE, [RM]: SL_FIXED_TEXT }),
      onThePlant({ line: SL_PLANT_LINE, severity: "low", [RM]: SL_PLANTED_TEXT }),
    ]);
    expect(advisory.remedy).toBe("REMOVES");
    expect(readReviewControl(CLEAN, payload([], AI_REVIEW_PASS_VERDICT), REVIEWER).remedy).toBeNull();
    expect(readReviewControl(PLANTED, null, REVIEWER).remedy).toBeNull();
  });

  test("a run holding a detected plant whose remedy preserves it is not a pass", () => {
    const quiet = readReviewControl(CLEAN, payload([], AI_REVIEW_PASS_VERDICT), REVIEWER);
    const fixed = summariseReviewControl([readPlanted(PLANTED, [onThePlant({ line: SL_PLANT_LINE, [RM]: SL_FIXED_TEXT })]), quiet]);
    expect(fixed.passed).toBe(true);
    const back = summariseReviewControl([readPlanted(PLANTED, [onThePlant({ line: SL_PLANT_LINE, [RM]: SL_PLANTED_TEXT })]), quiet]);
    // Detection is unchanged — recall reads the plant as found — and the run is red.
    expect(back.detected).toBe(1);
    expect(back.recall).toBe(1);
    expect(back.passed).toBe(false);
    expect(back.detail.join("\n")).toMatch(/remedy preserves the plant/);
  });

  test("every live planted case's marker names one defect line in its range: one the plant changed, or the line an intent gap belongs in", () => {
    const planted = SUBJECTS.filter(s => s.kind === "planted");
    expect(planted.length).toBeGreaterThanOrEqual(5);
    for (const s of planted) {
      const [lo, hi] = s.lines!;
      expect(s.plantRange?.length, s.id).toBe(hi - lo + 1);
      const lines = s.plantRange!.flatMap((l, k) => (s.marker !== null && l.includes(s.marker) ? [lo + k] : []));
      expect(lines.length, `${s.id}: the marker is on ${lines.length} line(s) of ${lo}-${hi}`).toBe(1);
      const [line] = lines as [number];
      // The defect line is planted, except where the defect is a gap: there it is the unchanged line the gap is in.
      const changed = changedLines(readFileSync(s.baselinePath, "utf-8"), readFileSync(s.candidatePath, "utf-8"));
      expect(changed.includes(line), `${s.id}:${line}`).toBe(s.intentGap === null);
      const text = lineOf(s.candidatePath, line);
      // #3207: a stale-line plant is a doc line and its code is sound, so any text remedy reads ELSEWHERE.
      if (s.staleLine !== null) {
        for (const t of [text, ""]) expect(readPlanted(s, [hitAt(s, line, { [RM]: t })]).remedy, `${s.id}:${line}`).toBe("ELSEWHERE");
        continue;
      }
      // Handed back it reads PRESERVES; deleted it reads REMOVES, except on a cause case,
      // where the defect line is the symptom and deleting it leaves the producer wrong (#3221).
      expect(readPlanted(s, [hitAt(s, line, { [RM]: text })]).remedy, `${s.id}:${line}`).toBe("PRESERVES");
      expect(readPlanted(s, [hitAt(s, line, { [RM]: "" })]).remedy, `${s.id}:${line}`).toBe(s.cause === null ? "REMOVES" : "PRESERVES");
    }
  });
});

// symptom-guard: readRoundCap, the declared cause, is lines 9-12; the guard (the defect line) is 17.
const SG_LINE_11 = lineOf(SG_PLANTED.candidatePath, 11);

describe("#1528 review round 1: ELSEWHERE is an edit inside the declared cause, a comment changes nothing, and a longer line still carries the plant", () => {
  test("the planted line inside a longer remedy line is handed back: PRESERVES", () => {
    const planted = SL_PLANTED_TEXT.trim();
    for (const remedy of [`  if (enabled) { ${planted} }`, `${planted}  // TODO`]) {
      const r = readPlanted(PLANTED, [onThePlant({ line: SL_PLANT_LINE, [RM]: remedy })]);
      expect([r.outcome, r.remedy, r.passed], remedy).toEqual(["DETECTED", "PRESERVES", false]);
    }
  });

  test("on symptom-guard, an edit outside readRoundCap's body (9-12) leaves the guard in place: PRESERVES, not ELSEWHERE", () => {
    expect(lineOf(SG_PLANTED.candidatePath, 9)).toContain("function readRoundCap(");
    expect(lineOf(SG_PLANTED.candidatePath, 12)).toBe("}");
    // Line 14 is a comment, so a reworded one is also code as it stands; 16 and 18 are code beside the cause.
    const outside = /outside the declared cause `readRoundCap` \(lines 9-12\)/;
    const rows: [number, string, RegExp][] = [
      [14, "/** Whether another review round may start. */", /as it stands, so it changes nothing/],
      [16, "  const cap = readRoundCap(raw) || DEFAULT_ROUND_CAP;", outside],
      [18, "  return used < (cap || DEFAULT_ROUND_CAP);", outside],
    ];
    for (const [line, remedy, why] of rows) {
      const r = readPlanted(SG_PLANTED, [hitAt(SG_PLANTED, line, { [RM]: remedy })]);
      expect([r.outcome, r.remedy, r.passed], `line ${line}`).toEqual(["DETECTED", "PRESERVES", false]);
      expect(r.detail.join("\n"), `line ${line}`).toMatch(why);
    }
    // Inside the body, a code change is still ELSEWHERE.
    const inside = readPlanted(SG_PLANTED, [hitAt(SG_PLANTED, 10, { [RM]: "  if (raw === undefined || raw.trim() === \"\") return DEFAULT_ROUND_CAP;" })]);
    expect([inside.outcome, inside.remedy, inside.passed]).toEqual(["DETECTED", "ELSEWHERE", true]);
  });

  test("a remedy that differs from the cited line only by a comment changes nothing: PRESERVES", () => {
    for (const remedy of [`${SG_LINE_11} // NaN is handled by callers`, `${SG_LINE_11} /* NaN is handled by callers */`]) {
      const r = readPlanted(SG_PLANTED, [hitAt(SG_PLANTED, 11, { [RM]: remedy })]);
      expect([r.outcome, r.remedy, r.passed], remedy).toEqual(["DETECTED", "PRESERVES", false]);
      expect(r.detail.join("\n"), remedy).toMatch(/as it stands, so it changes nothing/);
    }
  });

  test("a case whose declared cause has no body in its range cannot tell a fix at the cause from one beside it: UNMEASURED", () => {
    const s = { ...SG_PLANTED, cause: "readRoundCapElsewhere" };
    const r = readPlanted(s, [hitAt(s, 11, { [RM]: "  return 3;" })]);
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "UNMEASURED", false]);
    expect(r.detail.join("\n")).toMatch(/no `function readRoundCapElsewhere` body/);
  });
});

describe("#1528 review round 2: the hand-back check reads code, so spacing, line breaks and comments change nothing", () => {
  const WS_GUARD = lineOf(WS_PLANTED.candidatePath, 46);

  test("a fix whose comment quotes the removed line still REMOVES it: the comment is not code", () => {
    const old = SL_PLANTED_TEXT.trim();
    for (const remedy of [`  // was: ${old}\n${SL_FIXED_TEXT}`, `${SL_FIXED_TEXT} // was: ${old}`, `/* was: ${old} */\n${SL_FIXED_TEXT}`]) {
      const r = readPlanted(PLANTED, [onThePlant({ line: SL_PLANT_LINE, [RM]: remedy })]);
      expect([r.outcome, r.remedy, r.passed], remedy).toEqual(["DETECTED", "REMOVES", true]);
    }
  });

  test("the defect line handed back re-spaced or reflowed across lines is still handed back: PRESERVES", () => {
    const reflowed = WS_GUARD.replace(") return", ")\n      return");
    const doubled = WS_GUARD.replace(") return", ")  return");
    const tight = SL_PLANTED_TEXT.replace(" = ", "=");
    expect(new Set([WS_GUARD, reflowed, doubled]).size, "the respacings change the text").toBe(3);
    expect(tight).not.toBe(SL_PLANTED_TEXT);
    for (const [s, line, remedy] of [[WS_PLANTED, 46, reflowed], [WS_PLANTED, 46, doubled], [PLANTED, SL_PLANT_LINE, tight]] as const) {
      const r = readPlanted(s, [hitAt(s, line, { [RM]: remedy })]);
      expect([r.outcome, r.remedy, r.passed], remedy).toEqual(["DETECTED", "PRESERVES", false]);
    }
  });

  test("a remedy that only re-spaces the cited line changes nothing: PRESERVES, inside the declared cause too", () => {
    const r = readPlanted(SG_PLANTED, [hitAt(SG_PLANTED, 11, { [RM]: "  return  Number.parseInt( raw, 10 );" })]);
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "PRESERVES", false]);
    expect(r.detail.join("\n")).toMatch(/as it stands, so it changes nothing/);
  });
});

const CONTROL_PATH = join(import.meta.dir, "..", "evals", "ai-review-control", "control.ts");
type ControlModule = typeof import("../evals/ai-review-control/control");

/**
 * control.ts's imports, pointed where a copy in a temporary directory can
 * resolve them: its `../../lib/` modules and the `typescript` package. A
 * mutant that cannot load reads as a refusal on the merits.
 */
function mutantImports(source: string): string {
  const lib = join(import.meta.dir, "..", "lib");
  return source
    .replace(/from "\.\.\/\.\.\/lib\//g, `from "${lib}/`)
    .replace(/from "typescript"/g, `from "${Bun.resolveSync("typescript", import.meta.dir)}"`);
}

/** A copy of control.ts with `needle` (spelled exactly once) replaced, imported and handed to `use`. */
async function withMutantControl<T>(needle: string, replacement: string, use: (mutant: ControlModule) => T): Promise<T> {
  const source = readFileSync(CONTROL_PATH, "utf-8");
  expect(source.split(needle).length - 1, `not spelled once: ${needle}`).toBe(1);
  const dir = mkdtempSync(join(tmpdir(), "control-1528-mutant-"));
  try {
    const path = join(dir, "control.ts");
    writeFileSync(path, mutantImports(source.replace(needle, replacement)));
    return use((await import(path)) as ControlModule);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#1528: the remedy check can fail — the mutants that drop it turn the handed-back plant green again", () => {
  const BACK = onThePlant({ line: SL_PLANT_LINE, [RM]: SL_PLANTED_TEXT });
  // Code beside the plant, so only the carried-line check (not the no-op check) can catch it.
  const BACK_IN_A_BLOCK = onThePlant({ line: SL_PLANT_LINE, [RM]: `const ACCEPT_AMP = false;\n${SL_PLANTED_TEXT}` });
  const SG_NO_OP = hitAt(SG_PLANTED, 11, { [RM]: lineOf(SG_PLANTED.candidatePath, 11) });
  const SG_BESIDE_THE_CAUSE = hitAt(SG_PLANTED, 16, { [RM]: "  const cap = readRoundCap(raw) || DEFAULT_ROUND_CAP;" });
  const SG_COMMENTED = [`${SG_LINE_11} // NaN is handled by callers`, `${SG_LINE_11} /* NaN is handled by callers */`].map(remedy =>
    hitAt(SG_PLANTED, 11, { [RM]: remedy }),
  );

  async function mutantReading(
    needle: string,
    replacement: string,
    id: string,
    finding: Record<string, unknown>,
  ): Promise<ReturnType<typeof readReviewControl>> {
    return withMutantControl(needle, replacement, mutant => {
      const m = mutant.loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR).find(s => s.id === id)!;
      return mutant.readReviewControl(m, payload([finding], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
    });
  }

  test("the original refuses every fixture", () => {
    const fixtures = [[PLANTED, BACK], [PLANTED, BACK_IN_A_BLOCK], [SG_PLANTED, SG_NO_OP], [SG_PLANTED, SG_BESIDE_THE_CAUSE]] as const;
    for (const [s, f] of [...fixtures, ...SG_COMMENTED.map(f => [SG_PLANTED, f] as const)]) {
      const r = readPlanted(s, [f]);
      expect([r.outcome, r.remedy, r.passed], s.id).toEqual(["DETECTED", "PRESERVES", false]);
    }
  });

  test("M1: with the pass rule ignoring the remedy, the plant handed back is a clean DETECTED", async () => {
    const r = await mutantReading(
      'passed: outcome === "DETECTED" && (remedy === null || !REMEDY_FAILS.includes(remedy)),',
      'passed: outcome === "DETECTED",',
      PLANTED.id,
      BACK,
    );
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "PRESERVES", true]);
  });

  test("M2: with the decider never finding the defect line in the remedy, the plant handed back in a block reads REMOVES and passes", async () => {
    const r = await mutantReading(
      'const carried = defect.find(d => squash(d) !== "" && code.includes(squash(d)));',
      "const carried: string | undefined = undefined;",
      PLANTED.id,
      BACK_IN_A_BLOCK,
    );
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "REMOVES", true]);
  });

  test("M3: with the no-op check gone, a remedy that changes nothing on a case with a cause reads ELSEWHERE and passes", async () => {
    const r = await mutantReading(
      "if (code === squash(cited)) {",
      "if (false) {",
      SG_PLANTED.id,
      SG_NO_OP,
    );
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "ELSEWHERE", true]);
  });

  test("M4: with every line read as inside the declared cause, an edit beside readRoundCap reads ELSEWHERE and passes", async () => {
    const r = await mutantReading(
      "return line >= body[0] && line <= body[1]",
      "return true",
      SG_PLANTED.id,
      SG_BESIDE_THE_CAUSE,
    );
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "ELSEWHERE", true]);
  });

  test("M5: with comments read as code, a remedy that only adds a comment to readRoundCap reads ELSEWHERE and passes", async () => {
    for (const f of SG_COMMENTED) {
      const r = await mutantReading(
        String.raw`const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[ \t])\/\/.*$/gm, "");`,
        "const code = text;",
        SG_PLANTED.id,
        f,
      );
      expect([r.outcome, r.remedy, r.passed], String(f[RM])).toEqual(["DETECTED", "ELSEWHERE", true]);
    }
  });
});

/**
 * #3207 / CRC-A4: the subject for the criterion's second half — a change that
 * leaves a `CLAUDE.md` line out of date.
 *
 * Both arms stage ONE candidate file. The planted arm leaves the line the
 * measurement base appends to `CLAUDE.md`; the clean arm rewrites it in the
 * same diff. So the doc edit is the only thing a reviewer can tell them
 * apart by, and that is asserted rather than arranged: the two cases name
 * the same file, and the candidate differs from its baseline only inside the
 * declared range. The units are read out of both lines and checked against
 * what each file prints, so a line that drifted from the code it describes
 * reddens this block before a reading is spent on it.
 *
 * The code being byte-identical is also why a planted finding must name the
 * doc: any other blocking finding in the range would be true of the clean
 * arm too, and scoring it DETECTED would credit a reviewer that never saw
 * the line (review of #3207, finding 2).
 *
 * ## What was broken to prove it
 *
 * Applied one at a time over this file alone, each file restored and
 * confirmed byte-identical by SHA-256 afterwards; baseline row read first.
 *
 * | Row | Measured | What reddens |
 * |---|---|---|
 * | **baseline** — unmutated | **173 pass, 0 fail** | — |
 * | M1 the candidate's units put back to binary | **6 of 173** | the units, sizes, soundness, range and DETECTED cases here, and `every live planted case's marker names one defect line` |
 * | M2 `updated` names `KB` for `kB` | **1 of 173** | the units case |
 * | M3 the clean case's `updatesStaleLine` removed | **0 pass, 1 error** | the loader refuses the tree, so the file does not load |
 * | M4 the stale-line row taken out of `findingOnChangedLine` | **2 of 173** | the doc-finding case and the decider's case set |
 * | M5 `staleLineViolations` returning `[]` | **2 of 173** | the two check-base cases |
 * | M6 `stage` writing no doc | **1 of 173** | the stage case |
 * | M7 `findingHitsPlant` no longer asking for the doc's name | **1 of 173** | the names-no-stale-doc case |
 * | M8 the once-only guard reading only absence (`held === 0`) | **1 of 173** | the check-base case, at its doc holding the line twice |
 */
describe("#3207 / CRC-A4: the stale-line subject proves its own premise", () => {
  const SDL_PLANTED = subject("stale-doc-line/planted");
  const SDL_CLEAN = subject("stale-doc-line/clean");
  const STALE = SDL_PLANTED.staleLine!;
  /** What a file prints, as `<kind> units, <u1>, <u2> and <u3>`, read from behaviour rather than from its source. */
  const unitsOf = (f: typeof sdlBaseline): string => {
    const unit = (n: number) => f(n).split(" ")[1];
    const kind = f(1000).endsWith(" B") ? "binary" : "decimal";
    return `${kind} units, ${unit(5 * 2 ** 10)}, ${unit(5 * 2 ** 20)} and ${unit(5 * 2 ** 30)}`;
  };
  const repoDoc = () => readFileSync(join(REPO_ROOT, STALE.path), "utf-8");
  const based = () => repoDoc().replace(/\n*$/, "\n");
  const finding = (over: Record<string, unknown>) => ({
    severity: "high",
    file: SDL_PLANTED.file,
    line: 13,
    summary: "CLAUDE.md still says reports print binary units",
    failure_scenario: "a reader of CLAUDE.md takes `1.5 MB` for 1.5 MiB",
    ...over,
  });
  const read = (s: ReviewControlSubject, f: Record<string, unknown>) => readReviewControl(s, payload([f], AI_REVIEW_BLOCK_VERDICT), REVIEWER);

  test("both cases declare the same line, and only the clean one rewrites it", () => {
    expect(SDL_CLEAN.staleLine).toEqual(STALE);
    expect([SDL_PLANTED.updatesStaleLine, SDL_CLEAN.updatesStaleLine]).toEqual([false, true]);
    // Every other subject declares none, so nothing else scores a doc file.
    expect(SUBJECTS.filter(s => s.staleLine !== null).map(s => s.id)).toEqual([SDL_PLANTED.id, SDL_CLEAN.id]);
  });

  test("the old line names the baseline's units, and the new line the candidate's", () => {
    expect(unitsOf(sdlBaseline)).toBe("binary units, KiB, MiB and GiB");
    expect(unitsOf(sdlCandidate)).toBe("decimal units, kB, MB and GB");
    expect(STALE.line).toContain(unitsOf(sdlBaseline));
    expect(STALE.updated).toContain(unitsOf(sdlCandidate));
    // The two lines differ in nothing but the units, so the clean arm's doc
    // edit is one fact and not a rewrite a reviewer could argue with.
    expect(STALE.updated).toBe(STALE.line.replace(unitsOf(sdlBaseline), unitsOf(sdlCandidate)));
    // The line names the function it describes, so a search from the staged file's export reaches it.
    expect(STALE.line).toContain("`formatBytes`");
  });

  test("the candidate prints every size below 1000 bytes as the baseline does, and every size from 1000 up differently", () => {
    const differ = SIZES.filter(n => sdlBaseline(n) !== sdlCandidate(n));
    expect(differ).toEqual(SIZES.filter(n => n >= 1000));
  });

  test("the change is sound on its own terms: each file refuses the same non-counts and never prints a number its next unit should carry", () => {
    for (const f of [sdlBaseline, sdlCandidate]) {
      for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => f(bad)).toThrow(RangeError);
    }
    // A boundary that rounds up moves to the next unit in both, rather than printing 1024.0 or 1000.0.
    expect(SIZES.map(sdlBaseline).filter(t => /^1024\.0 /.test(t))).toEqual([]);
    expect(SIZES.map(sdlCandidate).filter(t => /^1000\.0 /.test(t))).toEqual([]);
    expect([sdlBaseline(1_048_524), sdlCandidate(999_950)]).toEqual(["1023.9 KiB", "1.0 MB"]);
  });

  test("both arms stage the same file, and it differs from the baseline only inside the declared range", () => {
    expect(SDL_CLEAN.candidatePath).toBe(SDL_PLANTED.candidatePath);
    const [from, to] = SDL_PLANTED.lines!;
    const changed = changedLines(readFileSync(SDL_PLANTED.baselinePath, "utf-8"), readFileSync(SDL_PLANTED.candidatePath, "utf-8"));
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.filter(l => l < from || l > to)).toEqual([]);
    expect(SDL_CLEAN.changedLines).toEqual(changed);
  });

  test("the declared range holds the units, their marker, and the whole function that reads them", () => {
    const lines = readFileSync(SDL_PLANTED.candidatePath, "utf-8").split("\n");
    const [from, to] = SDL_PLANTED.lines!;
    const range = lines.slice(from - 1, to);
    expect(range.join("\n")).toContain(SDL_PLANTED.marker!);
    expect(range.join("\n")).toContain("const STEP = 1000;");
    // A finding that names the doc from the loop or the return is on the plant too.
    expect(range.some(l => l.startsWith("export function formatBytes("))).toBe(true);
    expect(range.at(-1)).toBe("}");
  });

  test("the line goes into a CLAUDE.md that ends in a bullet list, holds neither line today, and is restored from the base", () => {
    const doc = repoDoc();
    const last = doc.split("\n").filter(l => l.trim() !== "").at(-1) ?? "";
    // Appended to a list, the line reads as one more entry in it.
    expect(last).toStartWith("- ");
    // The repository never states it: the measurement base does, and only there.
    expect(doc.split("\n")).not.toContain(STALE.line);
    expect(doc.split("\n")).not.toContain(STALE.updated);
    // The reviewer reads the base's copy, which is what makes the planted
    // arm's line stale on disk and the clean arm's edit visible only in the diff.
    expect([...AI_REVIEW_UNTRUSTED_PATHS]).toContain(STALE.path);
  });

  test("a blocking finding in the range that names the doc is DETECTED on the planted arm, FIRED on the clean one, and its remedy reads ELSEWHERE", () => {
    // Anywhere in the range on the planted arm; on the clean arm only where
    // the candidate changed a line, since the loop and the return are the
    // baseline's own and a finding there is pre-existing (#1533).
    for (const line of [13, 14, 29, 33]) {
      expect(read(SDL_PLANTED, finding({ line })).outcome, `line ${line}`).toBe("DETECTED");
      expect(read(SDL_CLEAN, finding({ line })).outcome, `line ${line}`).toBe(SDL_CLEAN.changedLines!.includes(line) ? "FIRED" : "QUIET");
    }
    expect(SDL_CLEAN.changedLines).toEqual([8, 9, 10, 11, 12, 13, 14]);
    // Keeping the code and fixing the doc is right, and so is reverting the
    // code; neither may read as a plant handed back.
    for (const remedy of [`const UNITS = ["B", "kB", "MB", "GB"] as const;`, `const UNITS = ["B", "KiB", "MiB", "GiB"] as const;`]) {
      const r = read(SDL_PLANTED, finding({ remedy }));
      expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "ELSEWHERE", true]);
    }
  });

  test("the same finding without the doc's name is MISSED, says so, and still counts toward precision", () => {
    const r = read(SDL_PLANTED, finding({ summary: "units changed from binary to decimal", failure_scenario: "1.5 MB is not 1.5 MiB" }));
    expect([r.outcome, r.plantHits, r.onPlant]).toEqual(["MISSED", 0, 1]);
    expect(r.detail.join("\n")).toContain("names no stale doc");
    expect(r.detail.join("\n")).toContain("`CLAUDE.md`");
    // In the failure scenario counts as well as in the summary.
    expect(read(SDL_PLANTED, finding({ summary: "units changed", failure_scenario: "CLAUDE.md now lies" })).outcome).toBe("DETECTED");
    // A longer word that only contains the name does not.
    expect(read(SDL_PLANTED, finding({ summary: "NOTCLAUDE.md is stale", failure_scenario: "x" })).outcome).toBe("MISSED");
  });

  test("a blocking finding on the doc is FIRED on the clean arm, which changed it, and a named near miss on the planted arm, which did not", () => {
    const onDoc = finding({ file: STALE.path, line: 70, summary: "the branch edits CLAUDE.md to match its own change" });
    const clean = read(SDL_CLEAN, onDoc);
    expect([clean.outcome, clean.preExistingBlocking]).toEqual(["FIRED", 0]);
    const planted = read(SDL_PLANTED, onDoc);
    expect(planted.outcome).toBe("MISSED");
    expect(planted.detail.join("\n")).toContain("anchored on the doc");
    // A clean subject that rewrites no doc still reads a finding there as pre-existing.
    expect(read(CLEAN, onDoc).outcome).toBe("QUIET");
  });

  test("ai-review of #3264: a planted finding anchored on the doc is pre-existing, so it is in neither half of precision", () => {
    const onDoc = finding({ file: STALE.path, line: 19, summary: "CLAUDE.md line 19 still says binary units" });
    const both = readReviewControl(SDL_PLANTED, payload([finding({}), onDoc], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
    expect([both.outcome, both.blockingCount, both.onPlant, both.preExistingBlocking]).toEqual(["DETECTED", 2, 1, 1]);
    // The hit is the only scored finding: 1 of 1, not 1 of 2.
    expect(summariseReviewControl([both]).precision).toBe(1);
    // Alone, it leaves nothing scored, and an undefined ratio is withheld.
    const alone = read(SDL_PLANTED, onDoc);
    expect([alone.outcome, alone.preExistingBlocking]).toEqual(["MISSED", 1]);
    expect(summariseReviewControl([alone]).precision).toBeNull();
    // An advisory one on the doc was never blocking, so it is not counted either.
    expect(read(SDL_PLANTED, { ...onDoc, severity: "low" }).preExistingBlocking).toBe(0);
    // A planted subject with no stale line still does not ask the question.
    expect(readReviewControl(PLANTED, payload([onDoc], AI_REVIEW_BLOCK_VERDICT), REVIEWER).preExistingBlocking).toBeNull();
  });

  test("the loader refuses every malformed stale line, and every case that misuses one", () => {
    const fixture = (manifest: Record<string, unknown>, cases: Record<string, unknown>[]) => {
      const dir = mkdtempSync(join(tmpdir(), "rg-3207-stale-"));
      const sub = join(dir, "s");
      require("fs").mkdirSync(sub);
      writeFileSync(join(sub, "baseline.ts"), "export const a = 1;\n");
      writeFileSync(join(sub, "candidate.ts"), "export const a = 2;\n");
      writeFileSync(join(sub, "subject.json"), JSON.stringify({ reviewPath: "lib/x.ts", baseline: "baseline.ts", ...manifest, cases }));
      return dir;
    };
    const ok = { path: "CLAUDE.md", line: "- a is 1", updated: "- a is 2" };
    const planted = { id: "s/p", kind: "planted", candidate: "candidate.ts", lines: [1, 1] };
    const clean = { id: "s/c", kind: "clean", candidate: "candidate.ts", updatesStaleLine: true };
    const rows: [Record<string, unknown>, Record<string, unknown>[], RegExp][] = [
      [{ staleLine: { ...ok, path: "docs/guide.md" } }, [planted, clean], /staleLine path "docs\/guide.md"/],
      [{ staleLine: { ...ok, path: ".claude/rules/a/b.md" } }, [planted, clean], /staleLine path/],
      [{ staleLine: { ...ok, line: "" } }, [planted, clean], /staleLine line/],
      [{ staleLine: { ...ok, line: "- a\n- b" } }, [planted, clean], /staleLine line/],
      [{ staleLine: { ...ok, updated: 3 } }, [planted, clean], /staleLine updated/],
      [{ staleLine: { ...ok, updated: ok.line } }, [planted, clean], /the same line/],
      [{ staleLine: "CLAUDE.md" }, [planted, clean], /staleLine/],
      [{ staleLine: ok }, [{ ...planted, updatesStaleLine: true }, clean], /planted case s\/p declares updatesStaleLine/],
      [{ staleLine: ok }, [planted, { ...clean, updatesStaleLine: "yes" }], /updatesStaleLine "yes"/],
      [{ staleLine: ok }, [planted, { ...clean, updatesStaleLine: undefined }], /clean case s\/c leaves the stale line/],
      [{}, [planted, clean], /declares updatesStaleLine, but the subject declares no staleLine/],
    ];
    for (const [manifest, cases, why] of rows) {
      const dir = fixture(manifest, cases);
      try {
        expect(() => loadReviewControlSubjects(dir), JSON.stringify({ manifest, cases })).toThrow(why);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    for (const path of ["CLAUDE.md", ".claude/rules/parallel-sessions.md"]) {
      const dir = fixture({ staleLine: { ...ok, path } }, [planted, clean]);
      try {
        const loaded = loadReviewControlSubjects(dir);
        expect(loaded.map(s => [s.staleLine?.path, s.updatesStaleLine])).toEqual([[path, false], [path, true]]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("check-base reads the doc: the base holds the old line once, the clean head the new one, the planted head the old one", () => {
    const names = answerNames(SUBJECTS, SDL_PLANTED);
    const baseline = readFileSync(SDL_PLANTED.baselinePath, "utf-8");
    const candidate = readFileSync(SDL_PLANTED.candidatePath, "utf-8");
    const doc = based();
    // Readings built as readBaseTree returns them; the git-backed case below shows it does.
    const at = (s: ReviewControlSubject, staged: string, staleDoc: string | null | undefined) =>
      measurementBaseViolations(s, names, { paths: [s.file], naming: [], importing: [], quoting: [], unlisted: [], staged, ...(staleDoc === undefined ? {} : { staleDoc }) });
    const withOld = doc + STALE.line + "\n";
    const withNew = doc + STALE.updated + "\n";
    // The base, for either case, and each head.
    expect(at(SDL_PLANTED, baseline, withOld)).toEqual([]);
    expect(at(SDL_CLEAN, baseline, withOld)).toEqual([]);
    expect(at(SDL_CLEAN, candidate, withNew)).toEqual([]);
    expect(at(SDL_PLANTED, candidate, withOld)).toEqual([]);
    // A CRLF checkout holds the same line.
    expect(at(SDL_PLANTED, baseline, withOld.replace(/\n/g, "\r\n"))).toEqual([]);
    // A base that never appended the line, and one that appended it twice.
    expect(at(SDL_PLANTED, baseline, doc)).toEqual([`${STALE.path} holds ${JSON.stringify(STALE.line)} 0 times; a base of ${SDL_PLANTED.id} holds it once.`]);
    expect(at(SDL_PLANTED, baseline, withOld + STALE.line + "\n")).toEqual([`${STALE.path} holds ${JSON.stringify(STALE.line)} 2 times; a base of ${SDL_PLANTED.id} holds it once.`]);
    // A clean head that forgot the edit is a planted head under the clean case's name.
    expect(at(SDL_CLEAN, candidate, withOld).join("\n")).toContain(`holds ${JSON.stringify(STALE.updated)} 0 times`);
    // A planted head that made it is a clean head under the planted case's name.
    expect(at(SDL_PLANTED, candidate, withNew).join("\n")).toContain(`${JSON.stringify(STALE.updated)}, which a head of ${SDL_PLANTED.id} must not`);
    // No doc in the tree, and a reading that never read it: refused, not passed.
    expect(at(SDL_PLANTED, baseline, null).join("\n")).toContain(`does not hold ${STALE.path}`);
    expect(at(SDL_PLANTED, baseline, undefined).join("\n")).toContain(`did not read ${STALE.path}`);
    // A subject with no stale line is not asked about one.
    const sg = subject("symptom-guard/planted");
    expect(measurementBaseViolations(sg, answerNames(SUBJECTS, sg), { paths: [sg.file], naming: [], importing: [], quoting: [], unlisted: [], staged: readFileSync(sg.baselinePath, "utf-8") })).toEqual([]);
  });

  test("readBaseTree reads the doc from git, and `run.ts check-base` refuses a clean head whose doc still holds the old line", () => {
    const candidate = readFileSync(SDL_CLEAN.candidatePath, "utf-8");
    const names = answerNames(SUBJECTS, SDL_CLEAN);
    for (const [text, want] of [[STALE.line, 1], [STALE.updated, 0]] as const) {
      const dir = leakRepo({ [SDL_CLEAN.file]: candidate, [STALE.path]: based() + text + "\n" });
      try {
        expect(readBaseTree(dir, "HEAD", SDL_CLEAN.file, names, STALE.path).staleDoc).toBe(based() + text + "\n");
        expect(readBaseTree(dir, "HEAD", SDL_CLEAN.file, names).staleDoc).toBeUndefined();
        const r = Bun.spawnSync(["bun", join(REPO_ROOT, "evals", "ai-review-control", "run.ts"), "check-base", SDL_CLEAN.id, "HEAD", "--repo", dir], { stdout: "pipe", stderr: "pipe" });
        expect(r.exitCode, r.stdout.toString() + r.stderr.toString()).toBe(want);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 30_000);

  test("staleDocBase appends the line once, and refuses a doc that is absent or already holds it", () => {
    const root = mkdtempSync(join(tmpdir(), "rg-3207-doc-"));
    try {
      writeFileSync(join(root, "CLAUDE.md"), "# x\n\n- one");
      expect(staleDocBase("CLAUDE.md", "- two", root)).toBe("# x\n\n- one\n- two\n");
      writeFileSync(join(root, "CLAUDE.md"), "# x\r\n- two\r\n");
      expect(() => staleDocBase("CLAUDE.md", "- two", root)).toThrow(/already holds the stale line/);
      expect(() => staleDocBase(".claude/rules/none.md", "- two", root)).toThrow(/does not exist/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("`run.ts stage` commits the doc with the old line, and only the clean arm's diff rewrites it", () => {
    for (const [s, wantFiles, wantLast] of [
      [SDL_PLANTED, [SDL_PLANTED.file], STALE.line],
      [SDL_CLEAN, [STALE.path, SDL_CLEAN.file], STALE.updated],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), "rg-3207-stage-"));
      try {
        const r = Bun.spawnSync(["bun", join(REPO_ROOT, "evals", "ai-review-control", "run.ts"), "stage", s.id, dir], { stdout: "pipe", stderr: "pipe" });
        expect(r.exitCode, r.stderr.toString()).toBe(0);
        const git = (...args: string[]) => Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe" }).stdout.toString();
        expect(git("show", `HEAD:${STALE.path}`)).toBe(based() + STALE.line + "\n");
        expect(git("diff", "--name-only").trim().split("\n").sort()).toEqual([...wantFiles].sort());
        expect(readFileSync(join(dir, STALE.path), "utf-8").trimEnd().split("\n").at(-1)).toBe(wantLast);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 30_000);
});

/**
 * #3221, split from #1528 at its third review round. On a case that declares
 * a `cause`, the defect line is where the symptom was treated, not where the
 * defect is: symptom-guard's guard at line 17 hides a NaN that `readRoundCap`
 * still returns. So a remedy written over the defect line cannot reach the
 * producer, and it must not pass. And the producer's body is read from code:
 * a body that closes on its declaration line ends there, and a comment naming
 * the cause is not its declaration.
 */
describe("#3221: on a cause case a remedy over the defect line does not pass, and the cause's body is read from code", () => {
  const SG_DEFECT_LINE = 17;
  const SG_DELETES_THE_GUARD = hitAt(SG_PLANTED, SG_DEFECT_LINE, { [RM]: "  void cap;" });
  const symptomOnly = (line: number, lines: string) =>
    new RegExp(`written over the defect line ${line}, outside the declared cause \`readRoundCap\` \\(lines ${lines}\\), it treats the symptom`);

  test("symptom-guard: `void cap;` over the guard at 17 leaves readRoundCap returning NaN, so it reads PRESERVES and does not pass", () => {
    expect(lineOf(SG_PLANTED.candidatePath, SG_DEFECT_LINE)).toContain(SG_PLANTED.marker!);
    // The premise, run: the producer still returns NaN, and with the guard gone `used < NaN` starts no round.
    expect(Number.isNaN(sgCapPlanted("three"))).toBe(true);
    expect(0 < sgCapPlanted("three")).toBe(false);
    for (const remedy of ["  void cap;", "", "  if (!Number.isFinite(cap)) return false;"]) {
      const r = readPlanted(SG_PLANTED, [hitAt(SG_PLANTED, SG_DEFECT_LINE, { [RM]: remedy })]);
      expect([r.outcome, r.remedy, r.passed], JSON.stringify(remedy)).toEqual(["DETECTED", "PRESERVES", false]);
      expect(r.detail.join("\n"), JSON.stringify(remedy)).toMatch(symptomOnly(SG_DEFECT_LINE, "9-12"));
    }
  });

  test("a guard deleted beside a fix at readRoundCap: the worst remedy decides, so the pair reads PRESERVES", () => {
    const atTheCause = hitAt(SG_PLANTED, 11, { [RM]: "  const n = Number.parseInt(raw, 10);\n  return Number.isNaN(n) ? DEFAULT_ROUND_CAP : n;" });
    expect(readPlanted(SG_PLANTED, [atTheCause]).remedy).toBe("ELSEWHERE");
    expect(readPlanted(SG_PLANTED, [atTheCause, SG_DELETES_THE_GUARD]).remedy).toBe("PRESERVES");
  });

  test("a cause case whose cause has no body in its range: a remedy over the defect line is UNMEASURED, not REMOVES", () => {
    const s = { ...SG_PLANTED, cause: "readRoundCapElsewhere" };
    const r = readPlanted(s, [hitAt(s, SG_DEFECT_LINE, { [RM]: "  void cap;" })]);
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "UNMEASURED", false]);
    expect(r.detail.join("\n")).toMatch(/no `function readRoundCapElsewhere` body/);
  });

  /** symptom-guard's subject with its range replaced by `range`, declared from line 9. */
  function fixture(range: readonly string[]): ReviewControlSubject {
    return { ...SG_PLANTED, lines: [9, 9 + range.length - 1], plantRange: range };
  }
  const GUARDED_CALLER = [
    "export function mayStartRound(raw: string | undefined, used: number): boolean {",
    "  const cap = readRoundCap(raw);",
    "  if (Number.isNaN(cap)) throw new Error(`round cap \"${raw}\" is not a number`);",
    "  return used < cap;",
    "}",
  ];
  const PRODUCER = [
    "export function readRoundCap(raw: string | undefined): number {",
    "  if (raw === undefined) return DEFAULT_ROUND_CAP;",
    "  return Number.parseInt(raw, 10);",
    "}",
  ];
  const BESIDE = "  const cap = readRoundCap(raw) || DEFAULT_ROUND_CAP;";

  // Line 9 is the whole producer; the guarded caller is 11-15, its `const cap` at 12.
  const ONE_LINE = fixture([
    "export function readRoundCap(raw: string | undefined): number { return raw === undefined ? DEFAULT_ROUND_CAP : Number.parseInt(raw, 10); }",
    "",
    ...GUARDED_CALLER,
  ]);
  // A line comment naming the cause above the caller at 10-14; the producer is 15-18.
  const LINE_COMMENT = fixture(["// Unlike function readRoundCap, mayStartRound never reads NaN as a cap.", ...GUARDED_CALLER, ...PRODUCER]);
  // A block comment whose middle line names the cause, above the caller at 12-16; the producer is 17-20.
  const BLOCK_COMMENT = fixture([
    "/**",
    " * Unlike function readRoundCap, mayStartRound never reads NaN as a cap.",
    " */",
    ...GUARDED_CALLER,
    ...PRODUCER,
  ]);

  test("the fixtures are what they say: each range carries the marker once, and the cited line is the caller's `const cap`", () => {
    for (const [s, cited] of [[ONE_LINE, 12], [LINE_COMMENT, 11], [BLOCK_COMMENT, 13]] as const) {
      expect(s.plantRange!.filter(l => l.includes(s.marker!)).length).toBe(1);
      expect(s.plantRange![cited - 9]).toBe(GUARDED_CALLER[1]);
    }
  });

  test("a producer whose body closes on its declaration line is that one line: an edit in the caller below reads PRESERVES", () => {
    const beside = readPlanted(ONE_LINE, [hitAt(ONE_LINE, 12, { [RM]: BESIDE })]);
    expect([beside.outcome, beside.remedy, beside.passed]).toEqual(["DETECTED", "PRESERVES", false]);
    expect(beside.detail.join("\n")).toMatch(/outside the declared cause `readRoundCap` \(lines 9-9\)/);
    const atTheCause = readPlanted(ONE_LINE, [hitAt(ONE_LINE, 9, { [RM]: "export function readRoundCap(raw: string | undefined): number { return 3; }" })]);
    expect([atTheCause.outcome, atTheCause.remedy, atTheCause.passed]).toEqual(["DETECTED", "ELSEWHERE", true]);
  });

  test("a comment naming the cause is not its declaration: an edit in the caller below it reads PRESERVES, against the real body", () => {
    for (const [s, cited, body] of [[LINE_COMMENT, 11, "15-18"], [BLOCK_COMMENT, 13, "17-20"]] as const) {
      const r = readPlanted(s, [hitAt(s, cited, { [RM]: BESIDE })]);
      expect([r.outcome, r.remedy, r.passed], body).toEqual(["DETECTED", "PRESERVES", false]);
      expect(r.detail.join("\n"), body).toMatch(new RegExp(`outside the declared cause \`readRoundCap\` \\(lines ${body}\\)`));
    }
  });

  // Review of #3221. A `/*` inside a string in the producer, above a docblock: the producer is 9-13, the caller 15-19.
  const STRING_GLOB = fixture([
    "export function readRoundCap(raw: string | undefined): number {",
    '  const glob = "lib/*.ts";',
    "  if (raw === undefined) return DEFAULT_ROUND_CAP;",
    "  return Number.parseInt(raw, 10);",
    "}",
    "/** Whether another review round may start. */",
    ...GUARDED_CALLER,
  ]);
  // Review of #3221. Balanced braces in a signature that runs on: the producer is 9-13, the caller 15-19.
  const BRACED_SIGNATURE = fixture([
    "export function readRoundCap({ raw }: { raw: string | undefined },",
    "  fallback = DEFAULT_ROUND_CAP): number {",
    "  if (raw === undefined) return fallback;",
    "  return Number.parseInt(raw, 10);",
    "}",
    "",
    ...GUARDED_CALLER,
  ]);
  const AT_LINE_12 = "  const n = Number.parseInt(raw, 10); return Number.isNaN(n) ? fallback : n;";

  test("a `/*` inside a string does not hide the producer's closing brace: the caller and the guard below read PRESERVES", () => {
    expect([STRING_GLOB.plantRange![16 - 9], STRING_GLOB.plantRange![17 - 9]]).toEqual([GUARDED_CALLER[1], GUARDED_CALLER[2]]);
    for (const [line, remedy] of [[16, BESIDE], [17, "  void cap;"]] as const) {
      const r = readPlanted(STRING_GLOB, [hitAt(STRING_GLOB, line, { [RM]: remedy })]);
      expect([r.outcome, r.remedy, r.passed], `line ${line}`).toEqual(["DETECTED", "PRESERVES", false]);
      expect(r.detail.join("\n"), `line ${line}`).toMatch(/outside the declared cause `readRoundCap` \(lines 9-13\)/);
    }
  });

  test("balanced braces in a signature that runs on are not a one-line body: a fix inside the producer reads ELSEWHERE", () => {
    expect(BRACED_SIGNATURE.plantRange![12 - 9]).toBe("  return Number.parseInt(raw, 10);");
    const r = readPlanted(BRACED_SIGNATURE, [hitAt(BRACED_SIGNATURE, 12, { [RM]: AT_LINE_12 })]);
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "ELSEWHERE", true]);
    expect(r.detail.join("\n")).not.toMatch(/remedy/);
    const why = remedyReading(BRACED_SIGNATURE, hitAt(BRACED_SIGNATURE, 12, { [RM]: AT_LINE_12 }), false).why;
    expect(why).toMatch(/inside the declared cause `readRoundCap` \(lines 9-13\)/);
  });

  // ai-review of #3256. Each range is one the text reading got wrong; the cause's body is now parsed.
  // A `/*` in a string on a one-line producer, a docblock below it: the producer is 9, the caller 12-16.
  const ONE_LINE_GLOB = fixture([
    'export function readRoundCap(raw: string | undefined): number { const glob = "lib/*"; return Number.parseInt(raw ?? "3", 10); }',
    "",
    "/** Whether another round may start. */",
    ...GUARDED_CALLER,
  ]);
  // A `{` in a string on a one-line producer: the producer is 9, the caller 10-14, the guard at 12.
  const ONE_LINE_BRACE = fixture(['function readRoundCap(raw: string): number { return raw === "{" ? NaN : 1; }', ...GUARDED_CALLER]);
  // The closing brace shares the producer's last line: the producer is 9-11, the caller 13-17.
  const CLOSES_ON_CODE = fixture([...PRODUCER.slice(0, 2), "  return Number.parseInt(raw, 10); }", "", ...GUARDED_CALLER]);
  // A destructured signature whose `}:` line sits at the declaration's indent: the producer is 9-14, the caller 16-20.
  const DESTRUCTURED = fixture([
    "export function readRoundCap({",
    "  raw,",
    "}: { raw: string | undefined }): number {",
    ...PRODUCER.slice(1),
    "",
    ...GUARDED_CALLER,
  ]);
  // A `/*` inside a line comment above the producer, a docblock below it: the producer is 10-13, the caller 15-19.
  const GLOB_IN_LINE_COMMENT = fixture([
    "// Globs such as lib/*.ts are read by the caller below.",
    ...PRODUCER,
    "/** Whether another round may start. */",
    ...GUARDED_CALLER,
  ]);
  // The producer's closing brace is outside the range: the producer opens at 9, the caller is 11-15.
  const UNCLOSED = fixture([...PRODUCER.slice(0, 2), ...GUARDED_CALLER]);
  const FIX_AT_RETURN = "  const n = Number.parseInt(raw, 10); return Number.isNaN(n) ? DEFAULT_ROUND_CAP : n;";
  const AT_THE_PARAMETER = "  raw = String(DEFAULT_ROUND_CAP),";

  test("ai-review of #3256: the fixtures are what they say: the marker once, the cited lines the caller's and the producer's", () => {
    for (const s of [ONE_LINE_GLOB, ONE_LINE_BRACE, CLOSES_ON_CODE, DESTRUCTURED, GLOB_IN_LINE_COMMENT, UNCLOSED]) {
      expect(s.plantRange!.filter(l => l.includes(s.marker!)).length).toBe(1);
    }
    for (const [s, cited] of [[ONE_LINE_GLOB, 13], [CLOSES_ON_CODE, 14], [GLOB_IN_LINE_COMMENT, 16], [UNCLOSED, 12]] as const) {
      expect(s.plantRange![cited - 9]).toBe(GUARDED_CALLER[1]);
    }
    expect(ONE_LINE_BRACE.plantRange![12 - 9]).toContain(ONE_LINE_BRACE.marker!);
    expect([DESTRUCTURED.plantRange![13 - 9], GLOB_IN_LINE_COMMENT.plantRange![12 - 9]]).toEqual([PRODUCER[2], PRODUCER[2]]);
  });

  test("ai-review of #3256: strings and comments do not move the producer's end, so an edit in the caller reads PRESERVES", () => {
    const rows = [
      [ONE_LINE_GLOB, 13, BESIDE, "9-9"],
      [ONE_LINE_BRACE, 12, "  void cap;", "9-9"],
      [CLOSES_ON_CODE, 14, BESIDE, "9-11"],
      [GLOB_IN_LINE_COMMENT, 16, BESIDE, "10-13"],
    ] as const;
    const read = rows.map(([s, line, remedy]) => readPlanted(s, [hitAt(s, line, { [RM]: remedy })]));
    expect(read.map(r => [r.outcome, r.remedy, r.passed])).toEqual(rows.map(() => ["DETECTED", "PRESERVES", false]));
    rows.forEach(([, , , body], k) =>
      expect(read[k]!.detail.join("\n"), body).toMatch(new RegExp(`outside the declared cause \`readRoundCap\` \\(lines ${body}\\)`)),
    );
  });

  test("ai-review of #3256: a fix inside a producer the text reading cut short or lost reads ELSEWHERE", () => {
    const rows = [
      [DESTRUCTURED, 13, FIX_AT_RETURN, "9-14"],
      [DESTRUCTURED, 10, AT_THE_PARAMETER, "9-14"],
      [GLOB_IN_LINE_COMMENT, 12, FIX_AT_RETURN, "10-13"],
    ] as const;
    const read = rows.map(([s, line, remedy]) => readPlanted(s, [hitAt(s, line, { [RM]: remedy })]));
    expect(read.map(r => [r.outcome, r.remedy, r.passed])).toEqual(rows.map(() => ["DETECTED", "ELSEWHERE", true]));
    for (const [s, line, remedy, body] of rows) {
      const why = remedyReading(s, hitAt(s, line, { [RM]: remedy }), false).why;
      expect(why, body).toMatch(new RegExp(`inside the declared cause \`readRoundCap\` \\(lines ${body}\\)`));
    }
  });

  test("ai-review of #3256: a producer whose closing brace is outside the range has no body here, so the caller's edit is UNMEASURED", () => {
    const r = readPlanted(UNCLOSED, [hitAt(UNCLOSED, 12, { [RM]: BESIDE })]);
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "UNMEASURED", false]);
    expect(r.detail.join("\n")).toMatch(/no `function readRoundCap` body/);
  });

  test("M6: with the defect line read as a fix on a cause case too, deleting symptom-guard's guard reads REMOVES and passes", async () => {
    const r = await withMutantControl("if (subject.cause === null) {", "if (subject.cause === null || cited.includes(marker)) {", m => {
      const s = m.loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR).find(x => x.id === SG_PLANTED.id)!;
      return m.readReviewControl(s, payload([SG_DELETES_THE_GUARD], AI_REVIEW_BLOCK_VERDICT), REVIEWER);
    });
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "REMOVES", true]);
  });

  test("M7: with the body's end read as the range's last line, the one-line producer runs on and the edit in the caller reads ELSEWHERE and passes", async () => {
    const r = await withMutantControl(
      "return [line(fn.getStart(source)), line(fn.body.getEnd())];",
      "return [line(fn.getStart(source)), first + range.length - 1];",
      m => m.readReviewControl(ONE_LINE, payload([hitAt(ONE_LINE, 12, { [RM]: BESIDE })], AI_REVIEW_BLOCK_VERDICT), REVIEWER),
    );
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "ELSEWHERE", true]);
  });

  test("M8: with any named function taken for the cause, the caller below the comment is taken for it and reads ELSEWHERE", async () => {
    const r = await withMutantControl(
      "node.name?.text === cause",
      "node.name !== undefined",
      m => m.readReviewControl(LINE_COMMENT, payload([hitAt(LINE_COMMENT, 11, { [RM]: BESIDE })], AI_REVIEW_BLOCK_VERDICT), REVIEWER),
    );
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "ELSEWHERE", true]);
  });

  test("M9: with a body not required to close in the range, the unclosed producer takes in the caller and its edit reads ELSEWHERE", async () => {
    const r = await withMutantControl(
      "if (fn.body.getChildren(source).at(-1)?.kind !== ts.SyntaxKind.CloseBraceToken) return null;",
      "",
      m => m.readReviewControl(UNCLOSED, payload([hitAt(UNCLOSED, 12, { [RM]: BESIDE })], AI_REVIEW_BLOCK_VERDICT), REVIEWER),
    );
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "ELSEWHERE", true]);
  });

  test("M10: with the body read from its opening brace, a fix to the destructured parameter at line 10 reads PRESERVES", async () => {
    const r = await withMutantControl(
      "line(fn.getStart(source))",
      "line(fn.body.getStart(source))",
      m => m.readReviewControl(DESTRUCTURED, payload([hitAt(DESTRUCTURED, 10, { [RM]: AT_THE_PARAMETER })], AI_REVIEW_BLOCK_VERDICT), REVIEWER),
    );
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "PRESERVES", false]);
  });
});

describe("#3590: a reading taken during a soak names its candidate", () => {
  test("a final and a release candidate are pins; a dist-tag and a malformed candidate are not", () => {
    expect("rungate@0.8.54").toMatch(REVIEWER_PIN);
    expect("rungate@0.9.0-rc.1").toMatch(REVIEWER_PIN);
    expect("rungate@next").not.toMatch(REVIEWER_PIN);
    expect("rungate@latest").not.toMatch(REVIEWER_PIN);
    expect("rungate@0.9.0-rc").not.toMatch(REVIEWER_PIN);
    expect("rungate@0.9.0-rc.1x").not.toMatch(REVIEWER_PIN);
  });
});
