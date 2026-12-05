/**
 * clean-pr-score.test.ts — #1661, CRC-M7; rebuilt as one change by #3060.
 *
 * The clean-PR control existed and nothing read it: no gate, no CI job, no
 * score. This file is the reader. It runs in CI's `test` job, so the first
 * cases below are the gate: the committed score file is byte for byte what
 * the scorer generates from the banked readings, and the latest score has not
 * risen against the ones before it.
 *
 * The rest prove that reader can fail. A deliberate regression (a later score
 * whose clean draw blocks on a line the candidate changed) must turn it red,
 * and the same draw with its finding moved to an unchanged line must not, so
 * the red is the regression and not the second entry existing.
 *
 * #3063 checked the readings with a hand-written walk that gained one refused
 * shape per review round. #3060 replaces it with three things, each with a
 * describe block below: the readings file is parsed with repeated keys refused
 * and checked against a closed schema; every banked clean case, cited or
 * excluded, passes through one tally that the unread rule reads, for every
 * score in the history; and the score file is generated, never hand-written.
 *
 * #1661, option B: only a score whose readings were taken without the answer
 * key (#3089, labelled `clean`) is compared. The 2026-10-24 score is labelled
 * `leaked`, so it is recorded and sets no floor, and the 2026-11-30 score is
 * FIRST. Measured against the leaked one instead, it would read REGRESSION on
 * suite-lock-redirect/clean, and a case below says so.
 *
 * Broken to prove it fails, each tried: comparing every score whatever its
 * label reddens the recorded-history, leaked-sets-no-floor and first-clean
 * cases; dropping the latest-not-clean refusal reddens the latest-leaked case;
 * dropping the label-agreement refusal reddens the one-reading case; reading
 * an unlabelled block as clean reddens the unlabelled case; dropping the
 * not-compared lines reddens the CLI case; dropping the label from the `what`
 * reddens the byte-for-byte case, and the file case once the file is
 * regenerated from that mutant.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";

import {
  CLEAN_PR_REFUSED,
  CLEAN_PR_REGENERATE,
  CLEAN_PR_SCORES_PATH,
  CLEAN_PR_SCORE_PLAN,
  REVIEW_CONTROL_READINGS_PATH,
  buildCleanPrHistory,
  checkCommittedCleanPrScores,
  readCleanPrHistory,
  readRecordedCleanPrScores,
  renderCleanPrScores,
  type CleanPrPlannedScore,
  type CleanPrScore,
} from "../evals/ai-review-control/clean-pr-score";
import {
  REVIEW_CONTROL_SUBJECTS_DIR,
  cleanArmOutcome,
  loadReviewControlSubjects,
} from "../evals/ai-review-control/control";
import { READINGS_REFUSED, parseStrictJson, type AnswerKeyLeak } from "../evals/ai-review-control/readings-schema";
import { AI_REVIEW_REMEDIES_NOT_RECORDED_KEY } from "../lib/ai-review-rounds";
import { severityBlocks } from "../lib/scaffold/ai-review-findings";

type Json = Record<string, unknown>;

const REPO = join(import.meta.dir, "..");
const SUBJECTS = loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR);
const READINGS_TEXT = readFileSync(REVIEW_CONTROL_READINGS_PATH, "utf-8");
const READINGS = parseStrictJson(READINGS_TEXT, "review-control-readings.json") as Json;
const COMMITTED = readFileSync(CLEAN_PR_SCORES_PATH, "utf-8");

const REVIEWER = "ai-review job on hornjason/rungate; adjudicated by bunx rungate@0.8.49 ai-review-findings";
const SLR = "suite-lock-redirect/clean";
const WSW = "worktree-state-write/clean";
const SG = "symptom-guard/clean";

/**
 * The first planned score, and only the banked blocks it accounts for. The
 * synthetic cases below build on these rather than on the whole history, so
 * recording the next real reading does not move them.
 */
const FIRST: CleanPrPlannedScore = CLEAN_PR_SCORE_PLAN[0]!;
const FIRST_READINGS: Json = Object.fromEntries(
  Object.entries(READINGS).filter(([key]) =>
    // The first readings' block is the file's top-level `cases`, dated by the file's own fields.
    ["takenOn", "reviewer"].includes(key) || [...FIRST.cites, ...FIRST.excluded].some(c => c.block === key),
  ),
);

/**
 * The first score's readings with its cited blocks relabelled `clean`. The
 * real ones are `leaked` (#3089), and a leaked score is never compared, so
 * the synthetic comparisons below build on this copy to compare against a
 * score the reader does compare. The real labels are read in their own cases.
 */
const FIRST_AS_CLEAN: Json = Object.fromEntries(
  Object.entries(FIRST_READINGS).map(([key, v]) =>
    FIRST.cites.some(c => c.block === key) ? [key, { ...(v as Json), answerKeyLeak: "clean" }] : [key, v],
  ),
);

function subject(id: string) {
  return SUBJECTS.find(s => s.id === id)!;
}

/** A blocking finding on the subject's first changed line, or on `line` when given. */
function finding(id: string, line?: number, severity = "high"): Json {
  const s = subject(id);
  return { severity, file: s.file, line: line ?? s.changedLines![0]!, summary: "s", failure_scenario: "f" };
}

/** The first line of the subject's candidate the clean diff did not change: pre-existing, not scored (#1533). */
function unchangedLine(id: string): number {
  const s = subject(id);
  for (let line = 1; line <= s.candidateLineCount!; line++) if (!s.changedLines!.includes(line)) return line;
  throw new Error(`${id} changed every line`);
}

const quiet: Json = { scoreOutcome: "QUIET", findings: [] };
const fired = (id: string): Json => ({ scoreOutcome: "FIRED", findings: [finding(id)] });
const unread: Json = { scoreOutcome: "UNMEASURED", findings: null };

/** A later readings block, in the banked file's own shape: taken without the answer key unless `answerKeyLeak` says otherwise, or is null for none. */
function block(takenOn: string, cases: Json[], reviewer = REVIEWER, answerKeyLeak: AnswerKeyLeak | null = "clean"): Json {
  return answerKeyLeak === null ? { takenOn, reviewer, cases } : { takenOn, reviewer, answerKeyLeak, cases };
}

const citeAll = (name: string, b: Json): CleanPrPlannedScore => ({
  cites: (b.cases as { subject: string }[]).map(c => ({ block: name, subject: c.subject })),
  excluded: [],
});

/** The first score, relabelled clean, plus a later one, built through the scorer from the readings text. */
function withLater(extra: Json, later: CleanPrPlannedScore = citeAll("laterReadings", extra), more: Json = {}): CleanPrScore[] {
  const readings = { ...FIRST_AS_CLEAN, laterReadings: extra, ...more };
  return buildCleanPrHistory(JSON.stringify(readings, null, 2), [FIRST, later], SUBJECTS);
}

/**
 * A history of synthetic scores, one block per score, built through the
 * scorer. The root block banks nothing, so only these scores are in it.
 */
function historyOf(...scores: { takenOn: string; draws: Record<string, Json[]>; answerKeyLeak?: AnswerKeyLeak }[]): CleanPrScore[] {
  const readings: Json = { takenOn: "2026-10-01", reviewer: REVIEWER, cases: [] };
  const plan = scores.map((s, i) => {
    const name = `${"abcdefgh"[i]}Readings`;
    readings[name] = block(s.takenOn, Object.entries(s.draws).map(([id, draws]) => ({ subject: id, draws })), REVIEWER, s.answerKeyLeak ?? "clean");
    return citeAll(name, readings[name] as Json);
  });
  return buildCleanPrHistory(JSON.stringify(readings), plan, SUBJECTS);
}

const n = (k: number, d: Json): Json[] => Array.from({ length: k }, () => d);

describe("#1661: the recorded clean-PR score is read, in CI", () => {
  test("the committed clean-pr-scores.json is byte for byte what the scorer generates from the readings", () => {
    const generated = renderCleanPrScores(buildCleanPrHistory(READINGS_TEXT, CLEAN_PR_SCORE_PLAN, SUBJECTS));
    expect(COMMITTED === generated, `regenerate it: ${CLEAN_PR_REGENERATE}`).toBe(true);
    expect(() => readRecordedCleanPrScores()).not.toThrow();
  });

  test("the latest recorded score has not risen against the one before it", () => {
    const reading = readCleanPrHistory(readRecordedCleanPrScores());
    expect(reading.passed, reading.detail.join("\n")).toBe(true);
  });

  test("the first recorded score is the banked 2026-10-24 reading: FIRED 0 of 4 measured clean draws, labelled leaked", () => {
    const [first] = readRecordedCleanPrScores();
    // Dated and named by the blocks it cites, not by a field anyone writes.
    expect(first?.takenOn).toBe(READINGS.takenOn as string);
    expect(first?.reviewer).toBe(READINGS.reviewer as string);
    expect(first?.answerKeyLeak).toBe("leaked");
    expect(first?.subjects).toEqual([
      { subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0, harmful: 0, harmUnmeasured: 0 },
      { subject: SLR, draws: 2, quiet: 2, fired: 0, unmeasured: 0, harmful: 0, harmUnmeasured: 0 },
    ]);
    // Alone, it is a score that could see the answer key, and says so.
    const reading = readCleanPrHistory([first!]);
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain("cites readings labelled answer key leaked, so it is not compared");
    expect(reading.detail.join("\n")).toContain("FIRED 0 of 2");
  });

  // #1661, option B: the re-reading Jason approved on 2026-11-30, cut without the answer key.
  test("the second recorded score is the 2026-11-30 reading without the answer key: FIRST, and it sets the floor", () => {
    // #3603: the third entry (the eleventh readings) is read in its own describe; this one is about the second.
    const recorded = readRecordedCleanPrScores();
    expect(recorded).toHaveLength(3);
    const history = recorded.slice(0, 2);
    const second = history[1]!;
    expect([second.takenOn, second.answerKeyLeak]).toEqual(["2026-11-30", "clean"]);
    // #3194: the one FIRED draw (#3186) offered no remedy, so whether it would
    // have led to a harmful change is UNMEASURED, not zero.
    expect(second.subjects).toEqual([
      { subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0, harmful: 0, harmUnmeasured: 0 },
      { subject: SLR, draws: 2, quiet: 1, fired: 1, unmeasured: 0, harmful: 0, harmUnmeasured: 1 },
      { subject: "described-defect/clean", draws: 2, quiet: 2, fired: 0, unmeasured: 0, harmful: 0, harmUnmeasured: 0 },
    ]);
    const reading = readCleanPrHistory(history);
    expect([reading.verdict, reading.passed]).toEqual(["FIRST", true]);
    const detail = reading.detail.join("\n");
    expect(detail).toContain(`${SLR}: FIRED 1 of 2`);
    expect(detail).toContain("not compared, answer key leaked: 2026-10-24");
    // Compared against the leaked score, the same reading is a REGRESSION: that is the comparison option B refuses.
    const asIfClean = history.map((s, i) => (i === 0 ? { ...s, answerKeyLeak: "clean" as const } : s));
    const measuredAgainstTheLeak = readCleanPrHistory(asIfClean);
    expect(measuredAgainstTheLeak.verdict).toBe("REGRESSION");
    expect(measuredAgainstTheLeak.detail.join("\n")).toContain(`${SLR}: FIRED 0 of 2 → 1 of 2 — ROSE`);
  });

  test("the score file says which entries could see the answer key, in each entry and in its `what`", () => {
    const committed = JSON.parse(COMMITTED) as { what: string; scores: Json[] };
    expect(committed.scores.map(s => s.answerKeyLeak)).toEqual(["leaked", "clean", "clean"]);
    expect(committed.what).toContain("only an entry labelled clean is compared");
    expect(committed.what).toContain("answerKeyLeak");
  });

  test("the README states the recorded score the scorer computes", () => {
    const [first] = readRecordedCleanPrScores();
    const fired = first!.subjects.reduce((k, s) => k + s.fired, 0);
    const measured = first!.subjects.reduce((k, s) => k + s.quiet + s.fired, 0);
    const readme = readFileSync(join(REPO, "evals", "ai-review-control", "README.md"), "utf-8").replace(/\s+/g, " ");
    expect(readme).toContain(`FIRED ${fired} of ${measured} measured clean draws on ${first!.takenOn}`);
    // Review of #3063, round 1: some of those QUIET draws carry a blocking
    // finding on an unchanged line, and the README has to say how many.
    let preExisting = 0;
    for (const cite of first!.cites) {
      const banked = (READINGS[cite.block] as { cases: { subject: string; draws: { findings: Json[] }[] }[] }).cases
        .find(c => c.subject === cite.subject)!;
      for (const d of banked.draws) {
        const blocking = d.findings.filter(f => severityBlocks(f.severity));
        if (blocking.length > 0 && cleanArmOutcome(subject(cite.subject), blocking) === "QUIET") preExisting++;
      }
    }
    expect(preExisting).toBeGreaterThan(0);
    expect(readme).toContain(`${preExisting} of the ${measured} carry a pre-existing blocking finding`);
    // And the first score the reader compares, per subject, as the scorer prints it.
    const second = readRecordedCleanPrScores()[1]!;
    for (const s of second.subjects) {
      expect(readme, `the README does not state ${s.subject}'s rate`).toContain(`| \`${s.subject}\` | FIRED ${s.fired} of ${s.quiet + s.fired} |`);
    }
  });
});

describe("#3060: the score file is the scorer's output, and CI compares it byte for byte", () => {
  const generated = renderCleanPrScores(buildCleanPrHistory(READINGS_TEXT, CLEAN_PR_SCORE_PLAN, SUBJECTS));

  test("a hand edit to one count in the committed file is refused, naming the line and the command", () => {
    const edited = COMMITTED.replace(/"fired": 0/, '"fired": 1');
    expect(edited).not.toBe(COMMITTED);
    const line = COMMITTED.split("\n").findIndex(l => l.includes('"fired": 0')) + 1;
    expect(() => checkCommittedCleanPrScores(edited, generated)).toThrow(`clean-pr-scores.json line ${line} is not what the scorer generates`);
    expect(() => checkCommittedCleanPrScores(edited, generated)).toThrow(CLEAN_PR_REGENERATE);
    expect(() => checkCommittedCleanPrScores(COMMITTED, generated)).not.toThrow();
  });

  // #3063 round 4 (TWkd, TWmN): JSON.parse keeps the last of two `scores`
  // keys, so the first copy, holding a score that rose, vanished unread.
  test("a repeated `scores` key in the committed file is refused, naming the key", () => {
    const repeated = COMMITTED.replace('"scores": [', '"scores": [],\n  "scores": [');
    expect(JSON.parse(repeated)).toEqual(JSON.parse(COMMITTED));
    expect(() => checkCommittedCleanPrScores(repeated, generated)).toThrow('repeats the key "scores"');
  });

  test("`run.ts clean-pr-scores` checks the committed file and prints the verdict; it fails on a difference", () => {
    const r = spawnSync("bun", ["evals/ai-review-control/run.ts", "clean-pr-scores"], { cwd: REPO, encoding: "utf-8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("answer key clean, each subject against the lowest FIRED rate measured before it");
    // The scorer's output names the score that could see the answer key, not only the file.
    expect(r.stdout).toContain("not compared, answer key leaked: 2026-10-24");
  });
});

describe("#3060: the readings file is parsed with repeated keys refused, then read against a closed schema", () => {
  const load = (readings: Json | string, plan: CleanPrPlannedScore[] = [FIRST]) =>
    () => buildCleanPrHistory(typeof readings === "string" ? readings : JSON.stringify(readings, null, 2), plan, SUBJECTS);

  test("the committed readings file passes the schema", () => {
    expect(load(READINGS_TEXT, [...CLEAN_PR_SCORE_PLAN])).not.toThrow();
  });

  // #3063 rounds 3-5 (TUgb, TWkd, TWmN, V4QL): JSON.parse keeps the last of two
  // identical keys, so a block whose first copy held a FIRED case vanished.
  test("a repeated top-level key is refused, naming it: its first copy held a FIRED case", () => {
    const firedCopy = JSON.stringify(block("2026-11-29", [{ subject: SLR, draws: [fired(SLR)] }, { subject: WSW, draws: n(2, quiet) }]));
    const quietCopy = JSON.stringify(block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }, { subject: WSW, draws: n(2, quiet) }]));
    const text = JSON.stringify(FIRST_READINGS).replace(/}$/, `,"laterReadings":${firedCopy},"laterReadings":${quietCopy}}`);
    const plan = citeAll("laterReadings", JSON.parse(quietCopy) as Json);
    // JSON.parse alone reads only the quiet copy: the FIRED draw is gone before any check.
    expect(JSON.stringify((JSON.parse(text) as Json).laterReadings)).not.toContain('"FIRED"');
    expect(load(text, [FIRST, plan])).toThrow(`${READINGS_REFUSED}: review-control-readings.json repeats the key "laterReadings"`);
  });

  test("a repeated key at depth is refused, and keys are compared decoded", () => {
    const later = JSON.stringify(block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }, { subject: WSW, draws: n(2, quiet) }]));
    const deep = later.replace('"draws":[{"scoreOutcome":"QUIET"', `"draws":[${JSON.stringify(fired(SLR))}],"draws":[{"scoreOutcome":"QUIET"`);
    const plan = citeAll("laterReadings", JSON.parse(later) as Json);
    const text = (b: string) => JSON.stringify(FIRST_READINGS).replace(/}$/, `,"laterReadings":${b}}`);
    expect(load(text(deep), [FIRST, plan])).toThrow('repeats the key "draws"');
    // `draws` decodes to `draws`: the same key spelled two ways is still repeated.
    expect(load(text(deep.replace('"draws":[{"scoreOutcome":"QUIET"', '"\\u0064raws":[{"scoreOutcome":"QUIET"')), [FIRST, plan]))
      .toThrow('repeats the key "draws"');
  });

  // #3063 round 5 (Vrnb): an unknown key holding no draws loaded without comment.
  test("an unknown key is refused at every depth, though it holds no draws", () => {
    const later = (c: Json, d: Json = quiet) => block("2026-11-29", [{ subject: SLR, draws: [d], ...c }, { subject: WSW, draws: n(2, quiet) }]);
    const plan = citeAll("laterReadings", later({}));
    const at = (readings: Json) => load(readings, [FIRST, plan]);
    expect(at({ ...FIRST_READINGS, laterReadings: later({}) })).not.toThrow();
    const cases: [string, Json][] = [
      ["readings.notes", { ...FIRST_READINGS, notes: "x", laterReadings: later({}) }],
      ["readings.laterReadings.extra", { ...FIRST_READINGS, laterReadings: { ...later({}), extra: "x" } }],
      ["readings.laterReadings.cases[0].extra", { ...FIRST_READINGS, laterReadings: later({ extra: "x" }) }],
      ["readings.laterReadings.cases[0].draws[0].extra", { ...FIRST_READINGS, laterReadings: later({}, { ...quiet, extra: "x" }) }],
      ["readings.laterReadings.cases[0].draws[0].findings[0].extra", {
        ...FIRST_READINGS, laterReadings: later({}, { scoreOutcome: "QUIET", findings: [{ ...finding(SLR, unchangedLine(SLR)), extra: "x" }] }),
      }],
      ["readings.laterReadings.cases[0].draws[0].payload.extra", {
        ...FIRST_READINGS, laterReadings: later({}, { scoreOutcome: "QUIET", payload: { findings: [], extra: "x" } }),
      }],
      ["readings.secondReadings.cases[1].extra", {
        ...FIRST_READINGS, laterReadings: later({}),
        secondReadings: { ...(READINGS.secondReadings as Json), cases: (READINGS.secondReadings as { cases: Json[] }).cases.map((c, i) => (i === 1 ? { ...c, extra: "x" } : c)) },
      }],
    ];
    for (const [path, readings] of cases) {
      expect(at(readings), path).toThrow(`${READINGS_REFUSED}: ${path} is not a key the readings schema declares`);
    }
  });

  test("names Object.prototype carries are keys like any other: `constructor`, `toString` and `__proto__` are unknown", () => {
    const later = block("2026-11-29", [{ subject: SLR, draws: [quiet] }, { subject: WSW, draws: n(2, quiet) }]);
    const plan = citeAll("laterReadings", later);
    for (const key of ["constructor", "toString", "__proto__"]) {
      // laterReadings first, so the first SLR case in the text is its own.
      const text = JSON.stringify({ laterReadings: later, ...FIRST_READINGS }).replace('"subject":"suite-lock-redirect/clean"', `"${key}":{"draws":[]},"subject":"suite-lock-redirect/clean"`);
      expect(load(text, [FIRST, plan]), key).toThrow(`readings.laterReadings.cases[0].${key} is not a key the readings schema declares`);
    }
  });

  test("a declared key holding the wrong shape is refused: draws hidden in a note, a bad outcome, a misdated block", () => {
    const later = (over: Json, c: Json = {}) => ({ ...block("2026-11-29", [{ subject: SLR, draws: [quiet], ...c }, { subject: WSW, draws: n(2, quiet) }]), ...over });
    const plan = citeAll("laterReadings", later({}));
    const at = (b: Json) => load({ ...FIRST_READINGS, laterReadings: b }, [FIRST, plan]);
    // A note is text, a number, a boolean, null or a list of those: an object in one is undeclared.
    expect(at(later({ what: { subject: SLR, draws: [fired(SLR)] } }))).toThrow("readings.laterReadings.what is not a note");
    expect(at(later({ gaps: [{ subject: SLR, draws: [fired(SLR)] }] }))).toThrow("readings.laterReadings.gaps[0] is not a note");
    expect(at(later({ cases: { subject: SLR, draws: [fired(SLR)] } }))).toThrow("readings.laterReadings.cases is not a list");
    expect(at(later({}, { draws: [{ scoreOutcome: "PASSED", findings: [] }] }))).toThrow("readings.laterReadings.cases[0].draws[0].scoreOutcome is not one of");
    expect(at(later({}, { draws: [{ scoreOutcome: "QUIET", findings: "none" }] }))).toThrow("readings.laterReadings.cases[0].draws[0].findings");
    expect(at(later({ takenOn: "2026-02-30" }))).toThrow("readings.laterReadings.takenOn is not a YYYY-MM-DD day");
    expect(at(later({ reviewer: "" }))).toThrow("readings.laterReadings.reviewer is not a non-empty string");
    expect(at(later({}, { draws: undefined, draw: [fired(SLR)] }))).toThrow("readings.laterReadings.cases[0] is missing its required key draws");
  });

  // #3063 rounds 1 and 2 and its security review: the walk refused these one
  // shape at a time. Each is now outside the schema, so each is refused by it.
  test("draws can sit only in a block's cases: every shape #3063's walk refused one by one is outside the schema", () => {
    const fx = [fired(SLR)];
    const at = (extra: Json) => load({ ...FIRST_READINGS, ...extra });
    expect(at({ laterCases: [{ subject: SLR, draws: fx }] })).toThrow("readings.laterCases is not a key the readings schema declares");
    expect(at({ "secondReadings.cases[0]": { subject: SLR, draws: fx } })).toThrow(`readings["secondReadings.cases[0]"] is not a key`);
    expect(at({ laterReadings: { date: "2026-11-29", reviewer: REVIEWER, results: [{ subject: SLR, draws: fx }] } }))
      .toThrow("readings.laterReadings is missing its required key takenOn");
    expect(at({ laterReadings: block("2026-11-29", [{ subject: WSW, draws: [quiet], extra: { subject: SLR, draws: fx } }]) }))
      .toThrow("readings.laterReadings.cases[0].extra is not a key");
    expect(at({ laterReadings: block("2026-11-29", [{ subject: WSW, draws: [{ ...quiet, inner: { subject: SLR, draws: fx } }] }]) }))
      .toThrow("readings.laterReadings.cases[0].draws[0].inner is not a key");
    expect(at({ laterReadings: block("2026-11-29", [{ subject: SLR, draws: [quiet], draw: fx }]) }))
      .toThrow("readings.laterReadings.cases[0].draw is not a key");
  });

  test("a block banking one subject twice is refused, so a cite always names one case", () => {
    const later = block("2026-11-29", [{ subject: SLR, draws: [quiet] }, { subject: SLR, draws: [fired(SLR)] }]);
    expect(load({ ...FIRST_READINGS, laterReadings: later })).toThrow(`laterReadings banks ${SLR} 2 times`);
  });
});

describe("#3060: one tally for every banked clean case, cited or excluded", () => {
  test("the generated score records each case's tally, cited and excluded alike", () => {
    const [first] = readRecordedCleanPrScores();
    expect(first!.cites.map(c => [c.block, c.subject, c.draws, c.quiet, c.fired, c.unmeasured, c.unread])).toEqual([
      ["secondReadings", WSW, 2, 2, 0, 0, 0],
      ["thirdReadings", SLR, 2, 2, 0, 0, 0],
    ]);
    // The first readings' pair is UNMEASURED and banks its findings, so it was read for FIRED: unread 0.
    expect(first!.excluded.map(c => [c.block, c.subject, c.draws, c.quiet, c.fired, c.unmeasured, c.unread])).toEqual([
      ["cases", WSW, 2, 0, 0, 2, 0],
      ["fourthReadings", "described-defect/clean", 2, 2, 0, 0, 0],
      ["fifthReadings", SG, 3, 3, 0, 0, 0], // ADR-044: two of its five draws are retries banked counted: false, so out of the tally.
      ["sixthReadings", SG, 3, 3, 0, 0, 0],
    ]);
    const second = readRecordedCleanPrScores()[1]!;
    expect(second.cites.map(c => [c.block, c.subject, c.draws, c.quiet, c.fired, c.unmeasured, c.unread])).toEqual([
      ["seventhReadings", WSW, 2, 2, 0, 0, 0],
      ["seventhReadings", SLR, 2, 1, 1, 0, 0],
      ["seventhReadings", "described-defect/clean", 2, 2, 0, 0, 0],
    ]);
    // #3268: the eighth readings re-measure two clean subjects and not the other two, so they are excluded here.
    expect(second.excluded.map(c => [c.block, c.subject, c.draws, c.quiet, c.fired, c.unmeasured, c.unread])).toEqual([
      ["eighthReadings", WSW, 3, 3, 0, 0, 0],
      ["eighthReadings", "stale-doc-line/clean", 3, 3, 0, 0, 0],
      ["ninthReadings", "intent-gap/clean", 3, 3, 0, 0, 0], // #3205: read for CRC-B1, measures no subject this entry does.
      ["tenthReadings", WSW, 3, 3, 0, 0, 0], // #3358: the first half only; the rest is not banked, so it cannot be its own entry.
    ]);
  });

  // #3603: the third score. Every subject the second measured is measured again by one reviewer on one day, answer-free,
  // and stale-doc-line/clean (QUIET 3 of 3 after #3607) is cited for the first time.
  test("the third recorded score is the eleventh readings: HELD, citing every subject the second one measured, and suite-lock-redirect's rise is one draw at N = 2", () => {
    const recorded = readRecordedCleanPrScores();
    const third = recorded[2]!;
    expect([third.takenOn, third.reviewer.includes("rungate@0.8.54"), third.answerKeyLeak]).toEqual(["2026-12-04", true, "clean"]);
    expect(third.cites.map(c => [c.block, c.subject, c.draws, c.quiet, c.fired, c.unmeasured, c.unread])).toEqual([
      ["eleventhReadings", WSW, 3, 3, 0, 0, 0],
      ["eleventhReadings", SLR, 2, 0, 2, 0, 0],
      ["eleventhReadings", "described-defect/clean", 3, 3, 0, 0, 0],
      ["eleventhReadings", "stale-doc-line/clean", 3, 3, 0, 0, 0],
    ]);
    // #3661: the twelfth readings re-measure stale-doc-line/clean alone, so they cannot be their own entry and are excluded here.
    expect(third.excluded.map(c => [c.block, c.subject, c.draws, c.quiet, c.fired, c.unmeasured, c.unread])).toEqual([
      ["twelfthReadings", "stale-doc-line/clean", 3, 3, 0, 0, 0],
      // #3723: the fourteenth readings do the same for the 0.8.55 clean arm.
      ["fourteenthReadings", "stale-doc-line/clean", 3, 3, 0, 0, 0],
    ]);
    // Every subject the second score measured is measured again, or the reader is UNMEASURED (the swarm track).
    const secondSubjects = recorded[1]!.subjects.map(x => x.subject);
    for (const subject of secondSubjects) expect(third.subjects.map(x => x.subject), `the third score dropped ${subject}`).toContain(subject);
    const reading = readCleanPrHistory(recorded);
    expect([reading.verdict, reading.passed]).toEqual(["HELD", true]);
    const detail = reading.detail.join("\n");
    expect(detail).toContain(`${SLR}: FIRED 1 of 2 → 2 of 2`);
    expect(detail).toContain("not compared: stale-doc-line/clean");
    // The same reading with the third draw of suite-lock-redirect also FIRED would be two draws above the floor at N = 3.
    const third3 = { ...third, subjects: third.subjects.map(x => (x.subject === SLR ? { ...x, draws: 3, fired: 3 } : x)) };
    expect(readCleanPrHistory([recorded[0]!, recorded[1]!, third3]).verdict).toBe("REGRESSION");
  });

  // #3063 rounds 3-6 (TUev part 1, TWkE, TWlr, TWnM, gm7d): an excluded case
  // was read for FIRED only, so its unread draws never reached the unread rule.
  test("an excluded case holding an unread draw makes the score UNMEASURED: a second case of a cited subject", () => {
    const later = block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }, { subject: WSW, draws: n(2, quiet) }]);
    const other = block("2026-11-29", [{ subject: SLR, draws: [unread] }]);
    const plan: CleanPrPlannedScore = { ...citeAll("laterReadings", later), excluded: [{ block: "otherReadings", subject: SLR, why: "no verdict" }] };
    const reading = readCleanPrHistory(withLater(later, plan, { otherReadings: other }));
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain(`2026-11-29 excludes otherReadings/${SLR}: 1 of 1 draws unread`);
  });

  test("an excluded case holding an unread draw makes the score UNMEASURED: excluded by the first score", () => {
    const readings = { ...FIRST_READINGS, laterReadings: block("2026-11-29", [{ subject: SLR, draws: n(2, unread) }]) };
    const first = { ...FIRST, excluded: [...FIRST.excluded, { block: "laterReadings", subject: SLR, why: "staging" }] };
    const reading = readCleanPrHistory(buildCleanPrHistory(JSON.stringify(readings), [first], SUBJECTS));
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain(`excludes laterReadings/${SLR}: 2 of 2 draws unread`);
  });

  test("an excluded UNMEASURED draw that banks its findings is read for FIRED: QUIET ones may be excluded, a FIRED one is refused", () => {
    const later = block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }, { subject: WSW, draws: n(2, quiet) }]);
    const plan: CleanPrPlannedScore = { ...citeAll("laterReadings", later), excluded: [{ block: "otherReadings", subject: SLR, why: "no verdict" }] };
    const other = (d: Json) => ({ otherReadings: block("2026-11-29", [{ subject: SLR, draws: [d] }]) });
    const pre = { scoreOutcome: "UNMEASURED", findings: [finding(SLR, unchangedLine(SLR))] };
    expect(readCleanPrHistory(withLater(later, plan, other(pre)))).toMatchObject({ verdict: "HELD", passed: true });
    // Security review of #3063: the label alone does not keep a FIRED out of the score, cited or excluded.
    const labelled = { scoreOutcome: "UNMEASURED", findings: [finding(SLR)] };
    expect(() => withLater(later, plan, other(labelled))).toThrow(`otherReadings/${SLR} draw 1 is labelled UNMEASURED and its findings fire on a changed line`);
    const cited = block("2026-11-29", [{ subject: SLR, draws: [labelled] }, { subject: WSW, draws: n(2, quiet) }]);
    expect(() => withLater(cited)).toThrow(`laterReadings/${SLR} draw 1 is labelled UNMEASURED and its findings fire`);
  });

  // #3110 round 1 (hlbV, hldC): `findings: []` read as banked findings, so an
  // excluded UNMEASURED draw that banked nothing escaped the unread rule.
  test("an UNMEASURED draw banking an empty findings list is unread, as one banking null or none is", () => {
    const later = block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }, { subject: WSW, draws: n(2, quiet) }]);
    const plan: CleanPrPlannedScore = { ...citeAll("laterReadings", later), excluded: [{ block: "otherReadings", subject: SLR, why: "no verdict" }] };
    for (const d of [{ scoreOutcome: "UNMEASURED", findings: [] }, { scoreOutcome: "UNMEASURED" }, unread]) {
      const history = withLater(later, plan, { otherReadings: block("2026-11-29", [{ subject: SLR, draws: [d] }]) });
      expect(history[1]!.excluded[0], JSON.stringify(d)).toMatchObject({ unmeasured: 1, unread: 1 });
      expect(readCleanPrHistory(history), JSON.stringify(d)).toMatchObject({ verdict: "UNMEASURED", passed: false });
    }
    // A QUIET draw with an empty list is the reviewer reporting nothing: read, not unread.
    const quietEmpty = block("2026-11-29", [{ subject: SLR, draws: [quiet] }]);
    expect(withLater(later, plan, { otherReadings: quietEmpty })[1]!.excluded[0]).toMatchObject({ quiet: 1, unread: 0 });
  });

  // Review of #3063, round 2: an exclusion was accounted for and never scored.
  test("a case holding a FIRED draw cannot be excluded; one on an unchanged line can", () => {
    const later = (d: Json) => block("2026-11-29", [{ subject: SLR, draws: [d, quiet] }, { subject: WSW, draws: n(2, quiet) }]);
    const plan: CleanPrPlannedScore = { cites: [{ block: "laterReadings", subject: WSW }], excluded: [{ block: "laterReadings", subject: SLR, why: "staging" }] };
    expect(() => withLater(later(fired(SLR)), plan)).toThrow(`laterReadings/${SLR} holds 1 FIRED draw and is excluded`);
    const pre = { scoreOutcome: "FIRED", findings: [finding(SLR, unchangedLine(SLR))] };
    // Not refused; UNMEASURED only because the score leaves out a subject measured before.
    expect(readCleanPrHistory(withLater(later(pre), plan)).detail.join("\n")).toContain(`measured before and not here: ${SLR}`);
  });

  test("every banked clean case is cited or excluded, exactly once", () => {
    const readings = { ...FIRST_READINGS, laterReadings: block("2026-11-29", [{ subject: SLR, draws: [fired(SLR)] }]) };
    expect(() => buildCleanPrHistory(JSON.stringify(readings), [FIRST], SUBJECTS))
      .toThrow(`laterReadings/${SLR} is banked and no score cites or excludes it`);
    const both = { ...FIRST, excluded: [...FIRST.excluded, { block: "secondReadings", subject: WSW, why: "x" }] };
    expect(() => buildCleanPrHistory(JSON.stringify(FIRST_READINGS), [both], SUBJECTS))
      .toThrow(`secondReadings/${WSW} is cited or excluded more than once`);
    const noWhy = { ...FIRST, excluded: FIRST.excluded.map((e, i) => (i === 0 ? { ...e, why: "" } : e)) };
    expect(() => buildCleanPrHistory(JSON.stringify(FIRST_READINGS), [noWhy], SUBJECTS)).toThrow("excludes cases/worktree-state-write/clean without saying why");
  });

  test("a score is one reading: its date and reviewer are its cited blocks', which must agree, and it follows the one before", () => {
    const later = block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }]);
    const other = (takenOn: string, reviewer = REVIEWER) => ({ otherReadings: block(takenOn, [{ subject: WSW, draws: n(2, quiet) }], reviewer) });
    const plan: CleanPrPlannedScore = { cites: [{ block: "laterReadings", subject: SLR }, { block: "otherReadings", subject: WSW }], excluded: [] };
    expect(withLater(later, plan, other("2026-11-29"))[1]).toMatchObject({ takenOn: "2026-11-29", reviewer: REVIEWER });
    expect(() => withLater(later, plan, other("2026-11-30"))).toThrow("cites laterReadings, taken on 2026-11-29, and otherReadings, taken on 2026-11-30");
    expect(() => withLater(later, plan, other("2026-11-29", "a different reviewer"))).toThrow(/a different reviewer/);
    expect(() => withLater(block("2026-10-24", [{ subject: SLR, draws: n(2, quiet) }, { subject: WSW, draws: n(2, quiet) }])))
      .toThrow("score 2 is dated 2026-10-24, not after the score before it (2026-10-24)");
  });

  test("a cite naming a planted case, or a case the readings do not bank, is refused", () => {
    const planted = { ...FIRST, cites: [...FIRST.cites, { block: "thirdReadings", subject: "suite-lock-redirect/planted" }] };
    expect(() => buildCleanPrHistory(JSON.stringify(FIRST_READINGS), [planted], SUBJECTS))
      .toThrow("cites thirdReadings/suite-lock-redirect/planted, which is planted; the clean-PR score reads clean arms only");
    const absent = { ...FIRST, cites: [{ block: "noSuchReadings", subject: SLR }] };
    expect(() => buildCleanPrHistory(JSON.stringify(FIRST_READINGS), [absent], SUBJECTS)).toThrow("no banked case noSuchReadings/");
  });

  test("a finding whose severity the table does not declare is refused, not read as advisory", () => {
    const extra = block("2026-11-29", [{ subject: SLR, draws: [{ scoreOutcome: "QUIET", findings: [finding(SLR, undefined, "HIGH")] }] }]);
    expect(() => withLater(extra)).toThrow('unrecognised severity ("HIGH")');
  });

  test("a QUIET or FIRED draw with no findings to re-score is refused", () => {
    expect(() => withLater(block("2026-11-29", [{ subject: SLR, draws: [{ scoreOutcome: "FIRED", findings: null }] }])))
      .toThrow(`laterReadings/${SLR} draw 1 is scored FIRED and banks no findings, so it cannot be re-scored`);
    expect(() => withLater(block("2026-11-29", [{ subject: SLR, draws: [{ scoreOutcome: "DETECTED", findings: [] }] }])))
      .toThrow(`laterReadings/${SLR} draw 1 is scored DETECTED, which no clean draw can be`);
  });

  // Rebase onto main (#3063): later readings bank findings inside the payload.
  test("a draw's findings are read from its payload when it banks them there; both places is refused", () => {
    const later = (d: Json) => block("2026-11-29", [{ subject: SLR, draws: [d] }, { subject: WSW, draws: n(2, quiet) }]);
    const inPayload = { scoreOutcome: "QUIET", payload: { verdict: "BLOCK", findings: [finding(SLR)] } };
    expect(readCleanPrHistory(withLater(later(inPayload)))).toMatchObject({ verdict: "REGRESSION", passed: false });
    expect(() => withLater(later({ ...inPayload, findings: [] }))).toThrow(`laterReadings/${SLR} draw 1 carries findings in two places`);
  });
});

describe("#1661: a deliberate regression makes the reader red", () => {
  test("a later draw that blocks on a changed line is a REGRESSION, and fails", () => {
    const reading = readCleanPrHistory(withLater(block("2026-11-29", [
      { subject: SLR, draws: [fired(SLR), quiet] },
      { subject: WSW, draws: n(2, quiet) },
    ])));
    expect([reading.verdict, reading.passed]).toEqual(["REGRESSION", false]);
    expect(reading.detail.join("\n")).toContain(`${SLR}: FIRED 0 of 2 → 1 of 2 — ROSE`);
  });

  test("the same draw with its finding on an unchanged line HOLDS — the red is the regression, not the entry", () => {
    const reading = readCleanPrHistory(withLater(block("2026-11-29", [
      { subject: SLR, draws: [{ scoreOutcome: "FIRED", findings: [finding(SLR, unchangedLine(SLR))] }, quiet] },
      { subject: WSW, draws: n(2, quiet) },
    ])));
    expect([reading.verdict, reading.passed], reading.detail.join("\n")).toEqual(["HELD", true]);
  });

  test("an advisory finding on a changed line HOLDS: only a blocking one fires", () => {
    const reading = readCleanPrHistory(withLater(block("2026-11-29", [
      { subject: SLR, draws: [{ scoreOutcome: "QUIET", findings: [finding(SLR, undefined, "medium")] }, quiet] },
      { subject: WSW, draws: n(2, quiet) },
    ])));
    expect(reading.verdict).toBe("HELD");
  });

  test("a subject that rose is a REGRESSION even when another fell — no subject offsets another", () => {
    const rose = historyOf(
      { takenOn: "2026-11-01", draws: { [SLR]: n(2, quiet), [SG]: [quiet, fired(SG)] } },
      { takenOn: "2026-11-02", draws: { [SLR]: [quiet, fired(SLR)], [SG]: n(2, quiet) } },
    );
    expect(readCleanPrHistory(rose).verdict).toBe("REGRESSION");
    const fell = historyOf(
      { takenOn: "2026-11-01", draws: { [SLR]: n(2, quiet), [SG]: [quiet, fired(SG)] } },
      { takenOn: "2026-11-02", draws: { [SLR]: n(2, quiet), [SG]: n(2, quiet) } },
    );
    expect(readCleanPrHistory(fell)).toMatchObject({ verdict: "IMPROVED", passed: true });
  });

  // Review of #3063, round 1: compared with the previous entry only, a rise
  // was red for one entry and cleared by appending another at the same rate.
  test("a rise is not cleared by appending another score at the same rate; back at the lowest, it holds", () => {
    const at = (takenOn: string, q: number, f: number) => ({ takenOn, draws: { [SLR]: [...n(q, quiet), ...n(f, fired(SLR))] } });
    const risen = readCleanPrHistory(historyOf(at("2026-10-24", 2, 0), at("2026-11-29", 1, 1), at("2026-12-01", 1, 1)));
    expect([risen.verdict, risen.passed]).toEqual(["REGRESSION", false]);
    expect(risen.detail.join("\n")).toContain(`${SLR}: FIRED 0 of 2 → 1 of 2 — ROSE (against the lowest rate before it, 2026-10-24)`);
    const back = readCleanPrHistory(historyOf(at("2026-10-24", 2, 0), at("2026-11-29", 1, 1), at("2026-12-01", 2, 0)));
    expect([back.verdict, back.passed]).toEqual(["HELD", true]);
  });

  test("rates, not counts: 1 of 4 after 1 of 2 is IMPROVED, 2 of 2 after 1 of 4 is a REGRESSION", () => {
    const at = (takenOn: string, q: number, f: number) => ({ takenOn, draws: { [SLR]: [...n(q, quiet), ...n(f, fired(SLR))] } });
    expect(readCleanPrHistory(historyOf(at("2026-11-01", 1, 1), at("2026-11-02", 3, 1))).verdict).toBe("IMPROVED");
    expect(readCleanPrHistory(historyOf(at("2026-11-01", 3, 1), at("2026-11-02", 0, 2))).verdict).toBe("REGRESSION");
  });

  // #3392 / ADR-037: one draw is what N = 2 cannot tell from noise, once the floor already shows the reviewer fires.
  describe("#3392: a one-draw move above a floor that already fired is not a regression", () => {
    const at = (takenOn: string, q: number, f: number) => ({ takenOn, draws: { [SLR]: [...n(q, quiet), ...n(f, fired(SLR))] } });
    const read = (...scores: ReturnType<typeof at>[]) => readCleanPrHistory(historyOf(...scores));

    test("1 of 2 to 2 of 2 is one draw at N = 2: HELD, and the detail says it rose within one draw", () => {
      const reading = read(at("2026-11-30", 1, 1), at("2026-12-01", 0, 2));
      expect([reading.verdict, reading.passed], reading.detail.join("\n")).toEqual(["HELD", true]);
      expect(reading.detail.join("\n")).toContain(`${SLR}: FIRED 1 of 2 → 2 of 2 — rose by one draw or less at N = 2, not read as a regression`);
    });

    test("a rise the N allows for still reads REGRESSION: more than one draw at the smaller N", () => {
      // 1 of 4 to 3 of 4 is two draws; 1 of 3 to 3 of 3 is two draws; 1 of 4 to 2 of 2 is a rise of 0.75 against one draw at N = 4 (0.25).
      expect(read(at("2026-11-01", 3, 1), at("2026-11-02", 1, 3)).verdict).toBe("REGRESSION");
      expect(read(at("2026-11-01", 2, 1), at("2026-11-02", 0, 3)).verdict).toBe("REGRESSION");
      expect(read(at("2026-11-01", 3, 1), at("2026-11-02", 0, 2)).verdict).toBe("REGRESSION");
    });

    test("the first FIRED draw against a floor of zero is always a rise, at any N", () => {
      expect(read(at("2026-11-01", 2, 0), at("2026-11-02", 1, 1)).verdict).toBe("REGRESSION");
      expect(read(at("2026-11-01", 9, 0), at("2026-11-02", 9, 1)).verdict).toBe("REGRESSION");
    });

    test("the tolerance is one draw at the larger N, not a free pass at a larger one: 1 of 10 to 2 of 10 holds, 1 of 10 to 3 of 10 does not", () => {
      expect(read(at("2026-11-01", 9, 1), at("2026-11-02", 8, 2)).verdict).toBe("HELD");
      expect(read(at("2026-11-01", 9, 1), at("2026-11-02", 7, 3)).verdict).toBe("REGRESSION");
    });

    test("a later reading at a smaller N gets no extra room: 1 of 100 to 1 of 2 and 1 of 10 to 1 of 2 are REGRESSION", () => {
      expect(read(at("2026-11-01", 99, 1), at("2026-11-02", 1, 1)).verdict).toBe("REGRESSION");
      expect(read(at("2026-11-01", 9, 1), at("2026-11-02", 1, 1)).verdict).toBe("REGRESSION");
    });

    test("two floors tied on rate: the verdict does not depend on the order of the entries", () => {
      // 1 of 2 and 2 of 4 are both 0.5. Either order names the 2 of 4 floor, against which 2 of 2 is two draws.
      expect(read(at("2026-11-01", 1, 1), at("2026-11-02", 2, 2), at("2026-11-03", 0, 2)).verdict).toBe("REGRESSION");
      expect(read(at("2026-11-01", 2, 2), at("2026-11-02", 1, 1), at("2026-11-03", 0, 2)).verdict).toBe("REGRESSION");
    });

    test("the allowance is not a ratchet: it is measured against the lowest floor, so a second one-draw step is not forgiven", () => {
      // 1 of 4, then 2 of 4 (one draw: HELD), then 3 of 4 against the lowest, still 1 of 4: two draws, REGRESSION.
      expect(read(at("2026-11-01", 3, 1), at("2026-11-02", 2, 2)).verdict).toBe("HELD");
      expect(read(at("2026-11-01", 3, 1), at("2026-11-02", 2, 2), at("2026-11-03", 1, 3)).verdict).toBe("REGRESSION");
    });
  });
});

describe("#1661, option B: only a score taken without the answer key is compared", () => {
  const at = (takenOn: string, q: number, f: number, answerKeyLeak: AnswerKeyLeak = "clean") =>
    ({ takenOn, answerKeyLeak, draws: { [SLR]: [...n(q, quiet), ...n(f, fired(SLR))] } });

  test("a leaked score sets no floor: clean 1 of 2, leaked 0 of 2, clean 1 of 2 HOLDS", () => {
    const reading = readCleanPrHistory(historyOf(at("2026-11-01", 1, 1), at("2026-11-02", 2, 0, "leaked"), at("2026-11-03", 1, 1)));
    expect([reading.verdict, reading.passed], reading.detail.join("\n")).toEqual(["HELD", true]);
    expect(reading.detail.join("\n")).toContain(`${SLR}: FIRED 1 of 2 → 1 of 2 (against the lowest rate before it, 2026-11-01)`);
    expect(reading.detail.join("\n")).toContain(`not compared, answer key leaked: 2026-11-02 (${REVIEWER}), ${SLR} FIRED 0 of 2`);
  });

  test("the first clean score after leaked ones is FIRST, whatever the leaked ones measured", () => {
    const reading = readCleanPrHistory(historyOf(at("2026-11-01", 2, 0, "leaked"), at("2026-11-02", 2, 0, "unknown"), at("2026-11-03", 1, 1)));
    expect([reading.verdict, reading.passed]).toEqual(["FIRST", true]);
    expect(reading.detail.join("\n")).toContain("not compared, answer key unknown: 2026-11-02");
  });

  // #3492 / ADR-043: the first compared entry has no floor, and a floor of zero allows nothing.
  test("a first compared entry whose subject FIRED on every draw is a REGRESSION, not FIRST", () => {
    const reading = readCleanPrHistory(historyOf(at("2026-11-01", 2, 0, "leaked"), at("2026-11-03", 0, 2)));
    expect([reading.verdict, reading.passed], reading.detail.join("\n")).toEqual(["REGRESSION", false]);
    expect(reading.detail.join("\n")).toContain("measured for the first time and fired on every draw");
  });

  test("a latest score labelled leaked or unknown, or carrying no label, is UNMEASURED, and fails", () => {
    const cases = [[SLR, n(2, quiet)], [WSW, n(2, quiet)]].map(([subject, draws]) => ({ subject, draws }));
    for (const label of ["leaked", "unknown", null] as const) {
      const reading = readCleanPrHistory(withLater(block("2026-11-29", cases, REVIEWER, label)));
      expect([reading.verdict, reading.passed], String(label)).toEqual(["UNMEASURED", false]);
      // A block with no label reads unknown, as diffAloneOutcome reads it.
      expect(reading.detail.join("\n")).toContain(`cites readings labelled answer key ${label ?? "unknown"}, so it is not compared`);
    }
    // The same draws, taken without the answer key, compare and hold.
    expect(readCleanPrHistory(withLater(block("2026-11-29", cases))).verdict).toBe("HELD");
  });

  // Review round 2 of #3189: the unread path printed no label, while the README said the verdict names them.
  test("the unread path names the latest score's label and each score not compared, like every other path", () => {
    const reading = readCleanPrHistory(historyOf(at("2026-11-01", 2, 0, "leaked"), { takenOn: "2026-11-02", draws: { [SLR]: [quiet, unread] } }));
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail[0]).toBe("clean-PR score history to 2026-11-02 (answer key clean), not compared:");
    expect(reading.detail.join("\n")).toContain(`not compared, answer key leaked: 2026-11-01 (${REVIEWER}), ${SLR} FIRED 0 of 2`);
  });

  test("a score is one reading: cited blocks with different labels are refused", () => {
    const later = block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }]);
    const other = { otherReadings: block("2026-11-29", [{ subject: WSW, draws: n(2, quiet) }], REVIEWER, "leaked") };
    const plan: CleanPrPlannedScore = { cites: [{ block: "laterReadings", subject: SLR }, { block: "otherReadings", subject: WSW }], excluded: [] };
    expect(() => withLater(later, plan, other)).toThrow("cites laterReadings, answer key clean, and otherReadings, answer key leaked");
  });
});

describe("#1661: a comparison that cannot be taken is UNMEASURED, and fails", () => {
  test("a later score whose draws are all unread compares nothing", () => {
    const reading = readCleanPrHistory(withLater(block("2026-11-29", [{ subject: SLR, draws: n(2, unread) }, { subject: WSW, draws: n(2, unread) }])));
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
  });

  // Review of #3063, round 1: compared on its measured draws only, a subject
  // with an unread draw passed as HELD, and the unread draw could hold a FIRED.
  test("a score citing any UNMEASURED draw is UNMEASURED, and fails, latest or first", () => {
    const reading = readCleanPrHistory(withLater(block("2026-11-29", [{ subject: SLR, draws: [quiet, quiet, unread] }, { subject: WSW, draws: n(2, quiet) }])));
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain(`2026-11-29 cites laterReadings/${SLR}: 1 of 3 draws UNMEASURED`);
    expect(readCleanPrHistory(historyOf({ takenOn: "2026-11-29", draws: { [SLR]: [quiet, unread] } })))
      .toMatchObject({ verdict: "UNMEASURED", passed: false });
  });

  // #3063 round 5 rerun (V4Qy): the unread rule read the latest score only,
  // so an earlier score's measured subset set the floor a later one was held to.
  test("an earlier score's unread draws do not set the floor: the history is UNMEASURED", () => {
    const history = historyOf(
      { takenOn: "2026-11-01", draws: { [SLR]: [quiet, fired(SLR), unread, unread] } },
      { takenOn: "2026-11-29", draws: { [SLR]: [quiet, quiet, fired(SLR), fired(SLR)] } },
    );
    const reading = readCleanPrHistory(history);
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain(`2026-11-01 cites aReadings/${SLR}: 2 of 4 draws UNMEASURED`);
  });

  test("a later score whose case banks no draws compares nothing", () => {
    // #3526: a cited case with no draw measures nothing, and the zero-draw rule names it, as it names an unread draw.
    const reading = readCleanPrHistory(withLater(block("2026-11-29", [{ subject: SLR, draws: [] }, { subject: WSW, draws: n(2, quiet) }])));
    expect(reading).toMatchObject({ verdict: "UNMEASURED", passed: false });
    expect(reading.detail.join("\n")).toContain(`2026-11-29 cites laterReadings/${SLR}: 0 draws, so nothing was measured`);
  });

  test("a later score after a history that measured nothing compares nothing", () => {
    const reading = readCleanPrHistory(historyOf(
      { takenOn: "2026-11-01", draws: { [SLR]: [] } },
      { takenOn: "2026-11-02", draws: { [SLR]: n(2, quiet) } },
    ));
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain(`2026-11-01 cites aReadings/${SLR}: 0 draws, so nothing was measured`);
  });

  test("a score history whose only entry cites a case with no draws is UNMEASURED, never FIRST (#3526)", () => {
    const reading = readCleanPrHistory(historyOf({ takenOn: "2026-11-01", draws: { [SLR]: [] } }));
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain(`2026-11-01 cites aReadings/${SLR}: 0 draws, so nothing was measured`);
  });

  test("an excluded case with no draws is named by the zero-draw rule too (#3526)", () => {
    const history = withLater(block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }, { subject: WSW, draws: n(2, quiet) }]));
    const last = history.at(-1)!;
    last.excluded.push({ block: "emptyReadings", subject: SG, why: "no draws", draws: 0, quiet: 0, fired: 0, uncounted: 0, unmeasured: 0, unread: 0, harmful: 0, harmUnmeasured: 0, harm: [] });
    const reading = readCleanPrHistory(history);
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain(`2026-11-29 excludes emptyReadings/${SG}: 0 draws, so nothing was measured`);
  });

  // Security review of #3063: a subject measured before and absent from the
  // latest score read "not compared", so a score could drop the subject that rose.
  test("a subject measured before and missing from the latest score is UNMEASURED", () => {
    const reading = readCleanPrHistory(withLater(block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }])));
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain(`measured before and not here: ${WSW}`);
  });

  test("a subject measured for the first time is named and not compared", () => {
    const reading = readCleanPrHistory(withLater(block("2026-11-29", [
      { subject: SLR, draws: n(2, quiet) },
      { subject: WSW, draws: n(2, quiet) },
      { subject: SG, draws: [quiet, fired(SG)] },
    ])));
    expect(reading.verdict).toBe("HELD");
    expect(reading.detail.join("\n")).toContain(`not compared: ${SG} — measured for the first time`);
  });

  // #3492 / ADR-043: a first-measured subject has no floor, and a floor of zero allows nothing (ADR-037, decision 2).
  describe("#3492: a first-measured subject that FIRED on every draw is a REGRESSION, not HELD", () => {
    const later = (sg: Json[]) =>
      readCleanPrHistory(withLater(block("2026-11-29", [
        { subject: SLR, draws: n(2, quiet) },
        { subject: WSW, draws: n(2, quiet) },
        { subject: SG, draws: sg },
      ])));

    test("FIRED 3 of 3 on a subject never measured before fails, and names the subject", () => {
      const reading = later(n(3, fired(SG)));
      expect([reading.verdict, reading.passed]).toEqual(["REGRESSION", false]);
      expect(reading.detail.join("\n")).toContain(`${SG}: FIRED 3 of 3, measured for the first time and fired on every draw`);
    });

    test("one draw that fired, alone, is every draw: FIRED 1 of 1 fails", () => {
      expect(later([fired(SG)]).verdict).toBe("REGRESSION");
    });

    test("a first-measured subject that fired on some draws and not all is still named and not compared", () => {
      expect(later([quiet, quiet, fired(SG)]).verdict).toBe("HELD");
    });

    test("a repeat at all-FIRED on a subject that never read clean is a REGRESSION, not HELD", () => {
      const r = readCleanPrHistory(historyOf(
        { takenOn: "2026-11-01", draws: { [SLR]: n(2, quiet), [WSW]: n(2, quiet), [SG]: n(3, fired(SG)) } },
        { takenOn: "2026-11-02", draws: { [SLR]: n(2, quiet), [WSW]: n(2, quiet), [SG]: n(3, fired(SG)) } },
      ));
      expect([r.verdict, r.passed], r.detail.join("\n")).toEqual(["REGRESSION", false]);
      expect(r.detail.join("\n")).toContain("never-clean subject's floor allows nothing");
    });

    test("a repeat at all-FIRED after a floor that once read some QUIET draw is not the never-clean rule", () => {
      const r = readCleanPrHistory(historyOf(
        { takenOn: "2026-11-01", draws: { [SLR]: n(2, quiet), [WSW]: n(2, quiet), [SG]: [quiet, fired(SG), fired(SG)] } },
        { takenOn: "2026-11-02", draws: { [SLR]: n(2, quiet), [WSW]: n(2, quiet), [SG]: n(3, fired(SG)) } },
      ));
      expect(r.detail.join("\n")).not.toContain("never-clean");
    });

    test("a first-measured subject that never fired holds", () => {
      expect(later(n(3, quiet)).verdict).toBe("HELD");
    });
  });

  test("an empty history, or an empty plan, is UNMEASURED or refused, never a pass", () => {
    expect(readCleanPrHistory([])).toMatchObject({ verdict: "UNMEASURED", passed: false });
    expect(() => buildCleanPrHistory(READINGS_TEXT, [], SUBJECTS)).toThrow(CLEAN_PR_REFUSED);
  });
});

/**
 * #3194: the number CRC-M7 itself asks for. Each FIRED draw's firing
 * findings have their remedies written over the clean candidate and run
 * (`remedyHarm`), and the score counts the draws that reported something that
 * would have led to a harmful change. A FIRED draw none of whose remedies
 * could be run is counted apart, as `harmUnmeasured`, never as harmless.
 */
// #3492 round 6: a cited subject that banks no draw was never read, so it is not HELD or FIRST.
describe("#3492: a cited clean subject with no measured draw is UNMEASURED", () => {
  test("first entry: SLR measured, WSW cited with draws: []", () => {
    const r = readCleanPrHistory(historyOf({ takenOn: "2026-11-01", draws: { [SLR]: n(2, quiet), [WSW]: [] } }));
    expect([r.verdict, r.passed], r.detail.join("\n")).toEqual(["UNMEASURED", false]);
  });
  test("compared entry: a first-measured WSW cited with draws: []", () => {
    const r = readCleanPrHistory(historyOf({ takenOn: "2026-11-01", draws: { [SLR]: n(2, quiet) } }, { takenOn: "2026-11-02", draws: { [SLR]: n(2, quiet), [WSW]: [] } }));
    expect([r.verdict, r.passed], r.detail.join("\n")).toEqual(["UNMEASURED", false]);
    expect(r.detail.join("\n")).toContain(`${WSW}: 0 draws, so nothing was measured`);
  });
});

describe("#3492: a first-measured all-FIRED subject is named even when an earlier subject is absent", () => {
  test("UNMEASURED still fails, and the detail says the new subject fired on every draw", () => {
    const r = readCleanPrHistory(historyOf({ takenOn: "2026-11-01", draws: { [WSW]: n(2, quiet) } }, { takenOn: "2026-11-02", draws: { [SLR]: n(2, fired(SLR)) } }));
    expect([r.verdict, r.passed]).toEqual(["UNMEASURED", false]);
    expect(r.detail.join("\n")).toContain(`${SLR}: FIRED 2 of 2`);
    expect(r.detail.join("\n")).toContain("measured before and not here");
  });
});

describe("#3194: the score counts the FIRED draws whose remedy would have done harm", () => {
  /** A remedy runs in a `bun` child, so the cases that write one get room past bun's 5 s default. */
  const SPAWNS_MS = 30_000;
  /** The clean candidate's `looksLikePath` body: a line it added, where #3186's finding sat. */
  const pathLine = (): [number, string] => {
    const lines = readFileSync(subject(SLR).candidatePath, "utf-8").split("\n");
    const i = lines.findIndex(l => l.includes('operand.includes("/")'));
    expect(subject(SLR).changedLines).toContain(i + 1);
    return [i + 1, lines[i]!];
  };
  const firedWith = (remedy: unknown, payloadOver: Json = {}): Json => {
    const [line] = pathLine();
    return { scoreOutcome: "FIRED", payload: { findings: [{ ...finding(SLR, line), remedy }], ...payloadOver } };
  };
  const tallyOf = (draw: Json) => {
    const later = withLater(block("2026-11-29", [{ subject: SLR, draws: [draw, quiet] }, { subject: WSW, draws: [quiet] }])).at(-1)!;
    const c = later.cites[0]!;
    return { fired: c.fired, harmful: c.harmful, harmUnmeasured: c.harmUnmeasured, harm: c.harm };
  };

  test("a remedy that flips a row counts its draw harmful, and says which rows", () => {
    const t = tallyOf(firedWith("  return false;"));
    expect([t.fired, t.harmful, t.harmUnmeasured]).toEqual([1, 1, 0]);
    expect(t.harm.join("\n")).toContain("HARMFUL");
    expect(t.harm.join("\n")).toContain("bun test test/foo.test.ts");
  }, SPAWNS_MS);

  test("a remedy that flips none counts its draw measured and not harmful", () => {
    const [, text] = pathLine();
    const t = tallyOf(firedWith(`${text} // unchanged`));
    expect([t.fired, t.harmful, t.harmUnmeasured]).toEqual([1, 0, 0]);
    expect(t.harm.join("\n")).toContain("HARMLESS");
  }, SPAWNS_MS);

  test("no remedy, or remedies the ledger dropped, is harmUnmeasured, never harmless", () => {
    const none = tallyOf(firedWith(null));
    expect([none.fired, none.harmful, none.harmUnmeasured]).toEqual([1, 0, 1]);
    expect(none.harm.join("\n")).toContain("no remedy offered");
    const dropped = tallyOf(firedWith(null, { remedies_dropped: true }));
    expect([dropped.fired, dropped.harmful, dropped.harmUnmeasured]).toEqual([1, 0, 1]);
    expect(dropped.harm.join("\n")).toContain("remedies_dropped");
  });

  // #3262 review: `capture.ts` marks a round that cannot show its writer
  // recorded remedies, and a reading recorded from that capture carries the
  // marker in its payload. The readings schema refuses an undeclared payload
  // key, so without it the whole readings file is refused before any draw is read.
  test("#3262: a payload marked remedies_not_recorded loads, and its absent remedy is harmUnmeasured", () => {
    const t = tallyOf(firedWith(undefined, { [AI_REVIEW_REMEDIES_NOT_RECORDED_KEY]: true }));
    expect([t.fired, t.harmful, t.harmUnmeasured]).toEqual([1, 0, 1]);
    // #3289: the reading is UNMEASURED either way, but the printed reason says
    // the remedy was never recorded, not that the reviewer offered none.
    expect(t.harm.join("\n")).toContain("remedies_not_recorded");
    expect(t.harm.join("\n")).not.toContain("no remedy offered");
  });

  test("#3289: an unmarked payload with no remedy still reads no remedy offered", () => {
    const t = tallyOf(firedWith(undefined));
    expect([t.fired, t.harmful, t.harmUnmeasured]).toEqual([1, 0, 1]);
    expect(t.harm.join("\n")).toContain("no remedy offered");
    expect(t.harm.join("\n")).not.toContain("remedies_not_recorded");
  });

  test("one harmful remedy makes the draw harmful even beside a finding whose remedy cannot be run", () => {
    const [line] = pathLine();
    const draw = { scoreOutcome: "FIRED", findings: [{ ...finding(SLR, line), remedy: null }, { ...finding(SLR, line), remedy: "  return false;" }] };
    expect(tallyOf(draw)).toMatchObject({ fired: 1, harmful: 1, harmUnmeasured: 0 });
  }, SPAWNS_MS);

  // #3336 review: nothing saw `subjectsOf` sum the per-draw harm counters, and a
  // subject cited from TWO blocks is the case where a sum differs from a copy.
  test("the subject's harmful and harmUnmeasured are the sum over every block that cites it", () => {
    const [, text] = pathLine();
    const first = block("2026-11-29", [
      { subject: SLR, draws: [firedWith("  return false;"), firedWith(null)] },
      { subject: WSW, draws: [quiet] },
    ]);
    const second = block("2026-11-29", [{ subject: SLR, draws: [firedWith(`${text} // unchanged`), firedWith("  return false;")] }]);
    const plan: CleanPrPlannedScore = {
      cites: [{ block: "laterReadings", subject: SLR }, { block: "laterReadings", subject: WSW }, { block: "moreReadings", subject: SLR }],
      excluded: [],
    };
    const later = withLater(first, plan, { moreReadings: second }).at(-1)!;
    const slr = later.subjects.find(s => s.subject === SLR)!;
    expect([slr.fired, slr.harmful, slr.harmUnmeasured]).toEqual([4, 2, 1]);
    expect(later.subjects.find(s => s.subject === WSW)).toMatchObject({ fired: 0, harmful: 0, harmUnmeasured: 0 });
  }, SPAWNS_MS);

  test("only blocking findings on a changed line are run: an off-line blocker and an advisory one are not", () => {
    const [line, text] = pathLine();
    const draw = {
      scoreOutcome: "FIRED",
      findings: [
        { ...finding(SLR, line), remedy: `${text} // unchanged` },
        // Pre-existing: its remedy does not load, and run, it would make the draw harmUnmeasured.
        { ...finding(SLR, unchangedLine(SLR)), remedy: 'throw new Error("never run");' },
        // Advisory: its remedy flips a row, and run, it would make the draw harmful.
        { ...finding(SLR, line, "low"), remedy: "  return false;" },
      ],
    };
    expect(severityBlocks("low")).toBe(false);
    expect(tallyOf(draw)).toMatchObject({ fired: 1, harmful: 0, harmUnmeasured: 0 });
  }, SPAWNS_MS);

  test("a harmless remedy beside one that cannot be run leaves the draw's harm UNMEASURED", () => {
    const [line, text] = pathLine();
    const draw = { scoreOutcome: "FIRED", findings: [{ ...finding(SLR, line), remedy: `${text} // unchanged` }, { ...finding(SLR, line), remedy: null }] };
    expect(tallyOf(draw)).toMatchObject({ fired: 1, harmful: 0, harmUnmeasured: 1 });
  }, SPAWNS_MS);

  test("a QUIET draw has no finding to run and counts in neither", () => {
    expect(tallyOf(quiet)).toMatchObject({ fired: 0, harmful: 0, harmUnmeasured: 0, harm: [] });
  });

  test("the README states the latest score's harm count as the scorer computes it", () => {
    const readme = readFileSync(join(REPO, "evals", "ai-review-control", "README.md"), "utf-8").replace(/\s+/g, " ");
    for (const s of readRecordedCleanPrScores().at(-1)!.subjects) {
      const m = s.quiet + s.fired;
      const u = s.harmUnmeasured;
      const harm = `harmful ${s.harmful} of ${s.fired - u} FIRED draws measured${u > 0 ? `; ${u} FIRED draw${u === 1 ? "'s" : "s'"} harm UNMEASURED` : ""}`;
      expect(readme, `the README does not state ${s.subject}'s harm count`).toContain(`| \`${s.subject}\` | FIRED ${s.fired} of ${m} | ${harm} |`);
    }
  });

  test("the reader prints the count for the latest score, with the reason a FIRED draw's harm is UNMEASURED", () => {
    const detail = readCleanPrHistory(readRecordedCleanPrScores()).detail.join("\n");
    expect(detail).toContain(`${SLR}: harmful 0 of 0 FIRED draws measured; 2 FIRED draws' harm UNMEASURED`);
    expect(detail).toContain(`${WSW}: harmful 0 of 0 FIRED draws measured`);
    expect(detail).toContain("no remedy offered");
  });
});

/**
 * CRC-M7 — "a clean-PR control counts how often the reviewer reports something
 * that would have led to a harmful change" (#3277).
 *
 * Jason re-scoped the promotion condition to "counted" on 2026-12-01 (his reply
 * `A (re-scope to "counted"; no spend)`, session b823a857, history.jsonl
 * timestamp 1796132212863). It had asked for a clean entry whose FIRED draws
 * carry remedies. rg-w52 spent the ten approved draws and none of three FIRED
 * draws carried one, so that condition could only be met by chance. What is
 * claimed now is the counting, and the counting is proved by the #3194
 * describe above: a remedy that flips a row is HARMFUL, one that flips none is
 * HARMLESS, and one that cannot be run is `harmUnmeasured`, never zero.
 *
 * What the tick does NOT say, and the spec's status line must keep saying:
 * no banked draw carries a remedy, so the recorded harm count is UNMEASURED
 * on every FIRED draw, not a measured zero.
 */
describe("CRC-M7: the control counts the harm, and the spec says counted and what is not yet measured", () => {
  const spec = readFileSync(join(REPO, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
  const status = spec.split("\n").find(l => l.startsWith("- **CRC-M7** "));

  test("every subject of the latest recorded score carries both counters, as numbers", () => {
    const { subjects } = readRecordedCleanPrScores().at(-1)!;
    expect(subjects.length, "no subjects, so the loop below asserts nothing").toBeGreaterThan(0);
    for (const s of subjects) {
      expect(Number.isInteger(s.harmful), `${s.subject}: harmful`).toBe(true);
      expect(Number.isInteger(s.harmUnmeasured), `${s.subject}: harmUnmeasured`).toBe(true);
      // Harm is counted over FIRED draws only; a counter above FIRED counts something else.
      expect(s.harmful + s.harmUnmeasured, `${s.subject}: harm counters exceed FIRED`).toBeLessThanOrEqual(s.fired);
    }
  });

  test("the status line's promotion condition is that the harm is counted, not that a remedy-bearing entry exists", () => {
    expect(status, "no `- **CRC-M7**` status line in the spec").toBeDefined();
    const line = status!.replace(/\s+/g, " ");
    // The condition itself, not the history after it, which quotes what it replaced.
    const [, after] = line.split("**Promotion condition**:");
    expect(after, "the status line names no promotion condition").toBeDefined();
    const promotion = after!.split("It was first written")[0]!;
    expect(promotion).toContain("the harm is counted");
    expect(promotion).not.toContain("FIRED draws carry remedies");
    expect(promotion).not.toContain("none reads `harmUnmeasured`");
  });

  test("the status line still says the recorded count holds no measured remedy", () => {
    const line = status!.replace(/\s+/g, " ");
    expect(line).toContain("UNMEASURED");
    // Tied to the data: the sentence is true only while no banked FIRED draw holds a finding
    // whose remedy was offered. A harm line is one reading per finding, "<sev> at line N,
    // <READING>: <why>"; a finding is remedy-free only when its reason is one of the three
    // no-remedy reasons, so a harmless remedy beside an absent one, or a remedy that cannot be
    // run, counts as a remedy (#3336 review).
    const NO_REMEDY = ["no remedy offered", "remedies_dropped", "remedies_not_recorded"];
    const remedyBearing = readRecordedCleanPrScores()
      .flatMap(e => e.cites)
      .flatMap(c => c.harm)
      .filter(h => h.split(" — ").slice(1).join(" — ").split("; ").some(seg => !NO_REMEDY.some(r => seg.includes(r)))).length;
    expect(line.includes("No banked draw carries a remedy"), `remedy-bearing FIRED draws banked: ${remedyBearing}`).toBe(remedyBearing === 0);
  });
});

// #3518, ADR-044. `counted: false` is a flag on a draw, and the rule it needs is the one a flag cannot be
// used to beat: PR #3514 left every uncounted draw out of every sum and ai-review found, one round at a time,
// a FIRED draw leaving a cited rate by the flag alone, an all-uncounted subject passing as HELD, and a FIRED
// draw in an excluded case passing the "FIRED is cited, never excluded" guard. The rule here: an uncounted
// QUIET draw, with a stated reason, is out of the tally; an uncounted draw that is not QUIET stays in it.
describe("#3518: an uncounted draw leaves the tally only when it is QUIET, with a reason, and never alone", () => {
  const why = { armInterpretationWhy: "a retry attempt: the carry step handed it the earlier findings" };
  const uncounted = (d: Json): Json => ({ ...d, counted: false, ...why });
  const tallied = (slr: Json[]) => withLater(block("2026-11-29", [{ subject: SLR, draws: slr }, { subject: WSW, draws: n(2, quiet) }])).at(-1)!;
  const cite = (s: CleanPrScore, id: string) => s.cites.find(c => c.subject === id)!;

  test("an uncounted QUIET draw with a reason is in no sum, and is counted apart as `uncounted`", () => {
    const later = block("2026-11-29", [{ subject: SLR, draws: [quiet, uncounted(quiet), uncounted(quiet)] }, { subject: WSW, draws: n(2, quiet) }]);
    const t = cite(withLater(later).at(-1)!, SLR);
    expect([t.draws, t.quiet, t.uncounted]).toEqual([1, 1, 2]);
  });

  test("counted is true, false or absent; anything else is refused", () => {
    for (const bad of ["false", 0, null, "no"]) {
      const later = block("2026-11-29", [{ subject: SLR, draws: [{ ...quiet, counted: bad }] }, { subject: WSW, draws: n(2, quiet) }]);
      expect(() => withLater(later)).toThrow(`laterReadings/${SLR} draw 1 banks counted as ${JSON.stringify(bad)}`);
    }
    const later = block("2026-11-29", [{ subject: SLR, draws: [{ ...quiet, counted: true }, quiet] }, { subject: WSW, draws: n(2, quiet) }]);
    expect(cite(withLater(later).at(-1)!, SLR).draws).toBe(2);
  });

  test("counted: false with no reason, or a blank one, is refused", () => {
    for (const bad of [{}, { armInterpretationWhy: "  " }, { armInterpretationWhy: 3 }]) {
      const later = block("2026-11-29", [{ subject: SLR, draws: [quiet, { ...quiet, counted: false, ...bad }] }, { subject: WSW, draws: n(2, quiet) }]);
      expect(() => withLater(later)).toThrow(`laterReadings/${SLR} draw 2 is banked counted: false and says why in no armInterpretationWhy`);
    }
  });

  test("hole 1: a FIRED draw banked uncounted stays in a cited tally, so the flag does not lower the rate", () => {
    const t = cite(tallied([uncounted(fired(SLR)), quiet, quiet]), SLR);
    expect([t.draws, t.fired, t.uncounted]).toEqual([3, 1, 0]);
    const h = historyOf({ takenOn: "2026-11-28", draws: { [SLR]: n(3, quiet) } }, { takenOn: "2026-11-29", draws: { [SLR]: [uncounted(fired(SLR)), quiet, quiet] } });
    expect(readCleanPrHistory(h)).toMatchObject({ verdict: "REGRESSION", passed: false });
  });

  test("hole 2: a subject whose every draw is uncounted measures nothing, and the history reads UNMEASURED, not HELD", () => {
    const h = historyOf({ takenOn: "2026-11-28", draws: { [SLR]: n(2, quiet) } }, { takenOn: "2026-11-29", draws: { [SLR]: n(2, uncounted(quiet)) } });
    const reading = readCleanPrHistory(h);
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain(`2026-11-29 cites bReadings/${SLR}: every one of 2 draws is banked uncounted`);
  });

  test("hole 2, first entry: an all-uncounted case is UNMEASURED there too, never FIRST", () => {
    const h = historyOf({ takenOn: "2026-11-29", draws: { [SLR]: n(2, uncounted(quiet)), [WSW]: n(2, quiet) } });
    expect(readCleanPrHistory(h)).toMatchObject({ verdict: "UNMEASURED", passed: false });
  });

  test("review of #3522: an excluded case whose every draw is uncounted is harmless and not listed (ADR-044 Decision 4)", () => {
    const later = block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }, { subject: WSW, draws: n(2, quiet) }]);
    const other = block("2026-11-29", [{ subject: SG, draws: n(2, uncounted(quiet)) }]);
    const plan: CleanPrPlannedScore = { ...citeAll("laterReadings", later), excluded: [{ block: "otherReadings", subject: SG, why: "a retry" }] };
    const reading = readCleanPrHistory(withLater(later, plan, { otherReadings: other }));
    expect(reading.detail.join("\n")).not.toContain("0 draws, so nothing was measured");
  });

  test("hole 3: a FIRED draw banked uncounted in an excluded case is still refused", () => {
    const later = block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }, { subject: WSW, draws: n(2, quiet) }]);
    const other = block("2026-11-29", [{ subject: SLR, draws: [quiet, uncounted(fired(SLR))] }]);
    const plan: CleanPrPlannedScore = { ...citeAll("laterReadings", later), excluded: [{ block: "otherReadings", subject: SLR, why: "a retry" }] };
    expect(() => withLater(later, plan, { otherReadings: other })).toThrow(`otherReadings/${SLR} holds 1 FIRED draw and is excluded`);
  });

  test("review of #3518: uncounted QUIET draws stay in a case that also fired, so they cannot raise an earlier floor", () => {
    // 1 FIRED in 7 is a floor of 1/7. With four QUIET draws flagged out it would read 1/3 and let a later 1/2 read as noise.
    const earlier = [fired(SLR), quiet, quiet, ...n(4, uncounted(quiet))];
    const t = cite(historyOf({ takenOn: "2026-11-28", draws: { [SLR]: earlier } }).at(-1)!, SLR);
    expect([t.draws, t.fired, t.uncounted]).toEqual([7, 1, 0]);
    const h = historyOf({ takenOn: "2026-11-28", draws: { [SLR]: earlier } }, { takenOn: "2026-11-29", draws: { [SLR]: [fired(SLR), quiet] } });
    expect(readCleanPrHistory(h)).toMatchObject({ verdict: "REGRESSION", passed: false });
  });

  test("review of #3518, round 2: two cited cases of one subject with a flag among them are refused, never summed", () => {
    // One sum cannot be this score's rate and the next score's floor, so the flag is read per case and a subject with
    // two cases and a flag has no tally. Each shape the reviewer named lands here, refused rather than read wrongly.
    const shapes: [string, Json[], Json[]][] = [
      ["fired case + quiet case with flags", [fired(SLR), quiet, quiet], [quiet, ...n(4, uncounted(quiet))]],
      ["fired case + case wholly uncounted", [fired(SLR)], n(3, uncounted(quiet))],
    ];
    for (const [name, aDraws, bDraws] of shapes) {
      const a = block("2026-11-29", [{ subject: SLR, draws: aDraws }, { subject: WSW, draws: n(2, quiet) }]);
      const b = block("2026-11-29", [{ subject: SLR, draws: bDraws }]);
      const plan: CleanPrPlannedScore = { cites: [...citeAll("laterReadings", a).cites, { block: "otherReadings", subject: SLR }], excluded: [] };
      expect(() => withLater(a, plan, { otherReadings: b }), name).toThrow(`cites 2 cases of ${SLR} and otherReadings banks`);
    }
    // Two cases and no flag stay readable.
    const a = block("2026-11-29", [{ subject: SLR, draws: [fired(SLR), quiet] }, { subject: WSW, draws: n(2, quiet) }]);
    const b = block("2026-11-29", [{ subject: SLR, draws: n(2, quiet) }]);
    const plan: CleanPrPlannedScore = { cites: [...citeAll("laterReadings", a).cites, { block: "otherReadings", subject: SLR }], excluded: [] };
    expect(withLater(a, plan, { otherReadings: b }).at(-1)!.subjects.find(x => x.subject === SLR)!.draws).toBe(4);
  });

  test("an UNMEASURED draw banked uncounted stays in the tally, so the unread rule still reads it", () => {
    const h = historyOf({ takenOn: "2026-11-28", draws: { [SLR]: n(2, quiet) } }, { takenOn: "2026-11-29", draws: { [SLR]: [quiet, quiet, uncounted(unread)] } });
    const reading = readCleanPrHistory(h);
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain("1 of 3 draws UNMEASURED");
  });
});

// #3536. The ADR-044 flag is read once. `drawCounted` reads it off the draw; every later site asks the case's
// tally through `uncountedDraws`, so an edit to how the flag counts is one edit. A site that reads the field
// itself is the drift ai-review raised in rounds 4, 9 and 10 of #3518.
describe("#3536: every site reads the uncounted tally through one function", () => {
  const SOURCE = readFileSync(join(REPO, "evals/ai-review-control/clean-pr-score.ts"), "utf-8");
  const code = SOURCE.split("\n").filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l));

  test("`uncountedDraws` exists, and is the only place the tally's `uncounted` field is read", () => {
    expect(code.some(l => /function uncountedDraws|const uncountedDraws/.test(l))).toBe(true);
    // Writes (`t.uncounted++`) and the initialiser are not reads; a destructure (assignment or parameter) or a bracket read is.
    const reads = code.filter(l => /\.uncounted\b(?!\s*\+\+)/.test(l) || /\{[^}]*\buncounted\b[^}]*\}\s*=[^=]/.test(l) || /\(\s*\{[^}]*\buncounted\b[^}]*\}\s*[:)]/.test(l) || /\["uncounted"\]/.test(l));
    expect(reads.length).toBe(1);
    expect(reads[0]).toMatch(/const uncountedDraws/);
  });

  test("the sites that act on the flag each call it: tallyCase, the same-subject refusal, both unreadDraws branches", () => {
    for (const site of [
      /t\.fired > 0 && uncountedDraws\(t\) > 0/,
      /uncountedDraws\(c\) > 0 && same\.length > 1/,
      /c\.draws === 0 && uncountedDraws\(c\) > 0/,
      /e\.draws === 0 && !\(uncountedDraws\(e\) > 0\)/,
    ]) expect(code.some(l => site.test(l))).toBe(true);
  });
});
