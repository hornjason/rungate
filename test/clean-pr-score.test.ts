/**
 * clean-pr-score.test.ts — #1661, CRC-M7.
 *
 * The clean-PR control existed and nothing read it: no gate, no CI job, no
 * score. This file is the reader. It runs in CI's `test` job, so the first
 * case below is the gate: the latest recorded score must not have risen
 * against the one before it.
 *
 * The rest prove that reader can fail. A deliberate regression (a later score
 * whose clean draw blocks on a line the candidate changed) must turn it red,
 * and the same draw with its finding moved to an unchanged line must not, so
 * the red is the regression and not the second entry existing. A count that
 * disagrees with the draws it cites is refused, so the number on disk cannot
 * be hand-written into a nicer one.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

import {
  CLEAN_PR_REFUSED,
  CLEAN_PR_SCORES_PATH,
  REVIEW_CONTROL_READINGS_PATH,
  compareCleanPrScores,
  loadCleanPrScores,
  loadRecordedCleanPrScores,
  readCleanPrHistory,
  type CleanPrScore,
} from "../evals/ai-review-control/clean-pr-score";
import {
  REVIEW_CONTROL_SUBJECTS_DIR,
  cleanArmOutcome,
  loadReviewControlSubjects,
} from "../evals/ai-review-control/control";
import { severityBlocks } from "../lib/scaffold/ai-review-findings";

const SUBJECTS = loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR);
const READINGS = JSON.parse(readFileSync(REVIEW_CONTROL_READINGS_PATH, "utf-8")) as Record<string, unknown>;
const SCORES = JSON.parse(readFileSync(CLEAN_PR_SCORES_PATH, "utf-8")) as { scores: Record<string, unknown>[] };

/**
 * The first recorded score, and only the banked blocks it accounts for. The
 * synthetic cases below build on these two rather than on the whole history,
 * so recording the next real reading does not move them.
 */
const FIRST = SCORES.scores[0]!;
const FIRST_READINGS: Record<string, unknown> = Object.fromEntries(
  Object.entries(READINGS).filter(([key]) =>
    // The first readings' block is the file's top-level `cases`, dated by the file's own fields.
    ["takenOn", "reviewer"].includes(key) ||
    [...(FIRST.cites as { block: string }[]), ...(FIRST.excluded as { block: string }[])].some(c => c.block === key),
  ),
);

const REVIEWER = "ai-review job on hornjason/rungate; adjudicated by bunx rungate@0.8.49 ai-review-findings";
const SLR = "suite-lock-redirect/clean";
const WSW = "worktree-state-write/clean";

/** A banked finding on the clean candidate: `high` blocks. */
function finding(line: number, severity = "high"): Record<string, unknown> {
  return { severity, file: "lib/full-suite-command.ts", line, summary: "s", failure_scenario: "f" };
}

/** A later readings block, in the banked file's own shape. */
function block(takenOn: string, cases: { subject: string; draws: Record<string, unknown>[] }[]) {
  return { takenOn, reviewer: REVIEWER, cases };
}

const quietDraw = { scoreOutcome: "QUIET", findings: [] };

/**
 * The first score plus one later score citing `extra` as block `laterReadings`.
 * The counts are what the draws give, written here by the test as a recorder
 * would; the loader recomputes them and refuses a disagreement.
 */
function withLaterScore(
  extra: ReturnType<typeof block>,
  counts: Record<string, unknown>[],
  takenOn = "2026-11-29",
): CleanPrScore[] {
  const readings = { ...FIRST_READINGS, laterReadings: extra };
  const later = {
    takenOn,
    reviewer: REVIEWER,
    cites: extra.cases.map(c => ({ block: "laterReadings", subject: c.subject })),
    excluded: [],
    subjects: counts,
  };
  return loadCleanPrScores({ scores: [FIRST, later] }, readings, SUBJECTS);
}

describe("#1661: the recorded clean-PR score is read, in CI", () => {
  test("the latest recorded score has not risen against the one before it", () => {
    const reading = readCleanPrHistory(loadRecordedCleanPrScores());
    expect(reading.passed, reading.detail.join("\n")).toBe(true);
  });

  test("the first recorded score is the banked 2026-10-24 reading: FIRED 0 of 4 measured clean draws", () => {
    const [first] = loadRecordedCleanPrScores();
    expect(first?.takenOn).toBe("2026-10-24");
    expect(first?.subjects).toEqual([
      { subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
      { subject: SLR, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
    ]);
    // One score has nothing to be compared against, and says so.
    const reading = readCleanPrHistory([first!]);
    expect(reading.verdict).toBe("FIRST");
    expect(reading.detail.join("\n")).toContain("FIRED 0 of 2");
  });

  test("the README states the recorded score the loader computes", () => {
    const [first] = loadRecordedCleanPrScores();
    const fired = first!.subjects.reduce((n, s) => n + s.fired, 0);
    const measured = first!.subjects.reduce((n, s) => n + s.quiet + s.fired, 0);
    const readme = readFileSync(join(import.meta.dir, "..", "evals", "ai-review-control", "README.md"), "utf-8");
    expect(readme.replace(/\s+/g, " ")).toContain(
      `FIRED ${fired} of ${measured} measured clean draws on ${first!.takenOn}`,
    );
    // Review of #3063, round 1: some of those QUIET draws carry a blocking
    // finding on an unchanged line, and the README has to say how many.
    let preExisting = 0;
    for (const cite of first!.cites) {
      const blockValue = READINGS[cite.block] as { cases: { subject: string; draws: { findings: Record<string, unknown>[] }[] }[] };
      const banked = blockValue.cases.find(c => c.subject === cite.subject)!;
      const s = SUBJECTS.find(x => x.id === cite.subject)!;
      for (const d of banked.draws) {
        const blocking = d.findings.filter(f => severityBlocks(f.severity));
        if (blocking.length > 0 && cleanArmOutcome(s, blocking) === "QUIET") preExisting++;
      }
    }
    expect(preExisting).toBeGreaterThan(0);
    expect(readme.replace(/\s+/g, " ")).toContain(
      `${preExisting} of the ${measured} carry a pre-existing blocking finding`,
    );
  });
});

describe("#1661: a deliberate regression makes the reader red", () => {
  test("a later draw that blocks on a changed line is a REGRESSION, and fails", () => {
    // Line 7 is the first line the clean candidate changed.
    const extra = block("2026-11-29", [
      { subject: SLR, draws: [{ scoreOutcome: "FIRED", findings: [finding(7)] }, quietDraw] },
      { subject: WSW, draws: [quietDraw, quietDraw] },
    ]);
    const history = withLaterScore(extra, [
      { subject: SLR, draws: 2, quiet: 1, fired: 1, unmeasured: 0 },
      { subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
    ]);
    const reading = readCleanPrHistory(history);
    expect(reading.verdict).toBe("REGRESSION");
    expect(reading.passed).toBe(false);
    expect(reading.detail.join("\n")).toContain(`${SLR}: FIRED 0 of 2 → 1 of 2`);
  });

  test("the same draw with its finding on an unchanged line HOLDS — the red is the regression, not the entry", () => {
    // Line 19 is unchanged context: true of the base, pre-existing, not scored (#1533).
    const extra = block("2026-11-29", [
      { subject: SLR, draws: [{ scoreOutcome: "FIRED", findings: [finding(19)] }, quietDraw] },
      { subject: WSW, draws: [quietDraw, quietDraw] },
    ]);
    const history = withLaterScore(extra, [
      { subject: SLR, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
      { subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
    ]);
    const reading = readCleanPrHistory(history);
    expect(reading.verdict, reading.detail.join("\n")).toBe("HELD");
    expect(reading.passed).toBe(true);
  });

  test("an advisory finding on a changed line HOLDS: only a blocking one fires", () => {
    const extra = block("2026-11-29", [
      { subject: SLR, draws: [{ scoreOutcome: "QUIET", findings: [finding(7, "medium")] }, quietDraw] },
      { subject: WSW, draws: [quietDraw, quietDraw] },
    ]);
    const history = withLaterScore(extra, [
      { subject: SLR, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
      { subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
    ]);
    expect(readCleanPrHistory(history).verdict).toBe("HELD");
  });

  test("a finding whose severity the table does not declare is refused, not read as advisory", () => {
    const extra = block("2026-11-29", [{ subject: SLR, draws: [{ scoreOutcome: "QUIET", findings: [finding(7, "HIGH")] }] }]);
    expect(() => withLaterScore(extra, [{ subject: SLR, draws: 1, quiet: 1, fired: 0, unmeasured: 0 }]))
      .toThrow('unrecognised severity ("HIGH")');
  });

  test("a subject that rose is a REGRESSION even when another fell — no subject offsets another", () => {
    const prev: CleanPrScore = {
      takenOn: "2026-11-01", reviewer: REVIEWER, cites: [], excluded: [],
      subjects: [
        { subject: SLR, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
        { subject: WSW, draws: 2, quiet: 1, fired: 1, unmeasured: 0 },
      ],
    };
    const latest: CleanPrScore = {
      ...prev, takenOn: "2026-11-02",
      subjects: [
        { subject: SLR, draws: 2, quiet: 1, fired: 1, unmeasured: 0 },
        { subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
      ],
    };
    expect(compareCleanPrScores([prev], latest).verdict).toBe("REGRESSION");
    // And the fall alone is IMPROVED, which passes.
    const fell = compareCleanPrScores([prev], { ...prev, takenOn: "2026-11-02", subjects: [prev.subjects[0]!, latest.subjects[1]!] });
    expect([fell.verdict, fell.passed]).toEqual(["IMPROVED", true]);
  });

  // Review of #3063, round 1: compared with the previous entry only, a rise
  // was red for one entry and cleared by appending another at the same rate.
  test("a rise is not cleared by appending another score at the same rate; back at the lowest, it holds", () => {
    const at = (takenOn: string, quiet: number, fired: number): CleanPrScore => ({
      takenOn, reviewer: REVIEWER, cites: [], excluded: [],
      subjects: [{ subject: SLR, draws: quiet + fired, quiet, fired, unmeasured: 0 }],
    });
    const risen = readCleanPrHistory([at("2026-10-24", 2, 0), at("2026-11-29", 1, 1), at("2026-12-01", 1, 1)]);
    expect([risen.verdict, risen.passed]).toEqual(["REGRESSION", false]);
    expect(risen.detail.join("\n")).toContain(`${SLR}: FIRED 0 of 2 → 1 of 2 — ROSE (against the lowest rate before it, 2026-10-24)`);
    const back = readCleanPrHistory([at("2026-10-24", 2, 0), at("2026-11-29", 1, 1), at("2026-12-01", 2, 0)]);
    expect([back.verdict, back.passed]).toEqual(["HELD", true]);
  });

  test("rates, not counts: 1 of 4 after 1 of 2 is IMPROVED, 2 of 2 after 1 of 4 is a REGRESSION", () => {
    const at = (takenOn: string, quiet: number, fired: number): CleanPrScore => ({
      takenOn, reviewer: REVIEWER, cites: [], excluded: [],
      subjects: [{ subject: SLR, draws: quiet + fired, quiet, fired, unmeasured: 0 }],
    });
    expect(compareCleanPrScores([at("2026-11-01", 1, 1)], at("2026-11-02", 3, 1)).verdict).toBe("IMPROVED");
    expect(compareCleanPrScores([at("2026-11-01", 3, 1)], at("2026-11-02", 0, 2)).verdict).toBe("REGRESSION");
  });
});

describe("#1661: a comparison that cannot be taken is UNMEASURED, and fails", () => {
  test("a later score whose draws are all UNMEASURED compares nothing", () => {
    const extra = block("2026-11-29", [
      { subject: SLR, draws: [{ scoreOutcome: "UNMEASURED", findings: null }, { scoreOutcome: "UNMEASURED", findings: null }] },
    ]);
    const history = withLaterScore(extra, [{ subject: SLR, draws: 2, quiet: 0, fired: 0, unmeasured: 2 }]);
    const reading = readCleanPrHistory(history);
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
  });

  // Review of #3063, round 1: compared on its measured draws only, a subject
  // with an unread draw passed as HELD, and the unread draw could hold a FIRED.
  test("a later score with any UNMEASURED draw is UNMEASURED, and fails; so is a first score with one", () => {
    const extra = block("2026-11-29", [
      { subject: SLR, draws: [quietDraw, quietDraw, { scoreOutcome: "UNMEASURED", findings: null }] },
    ]);
    const history = withLaterScore(extra, [{ subject: SLR, draws: 3, quiet: 2, fired: 0, unmeasured: 1 }]);
    const reading = readCleanPrHistory(history);
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain(`${SLR}: 1 of 3 draws UNMEASURED`);
    const first: CleanPrScore = { ...history[1]!, takenOn: "2026-10-24" };
    expect(readCleanPrHistory([first])).toMatchObject({ verdict: "UNMEASURED", passed: false });
  });

  test("a later score whose case banks no draws compares nothing", () => {
    // No draw, so nothing unread either: only the measured-draws filter keeps it out of the comparison.
    const extra = block("2026-11-29", [{ subject: SLR, draws: [] }, { subject: WSW, draws: [quietDraw, quietDraw] }]);
    const history = withLaterScore(extra, [
      { subject: SLR, draws: 0, quiet: 0, fired: 0, unmeasured: 0 },
      { subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
    ]);
    expect(readCleanPrHistory(history)).toMatchObject({ verdict: "UNMEASURED", passed: false });
  });

  test("a later score after a history that measured nothing compares nothing", () => {
    // Every earlier subject must be in the latest score (the case below), so
    // no shared subject is reachable only when nothing was measured before.
    const unread: CleanPrScore = {
      takenOn: "2026-11-01", reviewer: REVIEWER, cites: [], excluded: [],
      subjects: [{ subject: SLR, draws: 2, quiet: 0, fired: 0, unmeasured: 2 }],
    };
    const reading = compareCleanPrScores([unread], { ...unread, takenOn: "2026-11-02", subjects: [{ subject: SLR, draws: 2, quiet: 2, fired: 0, unmeasured: 0 }] });
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain("no clean subject was measured both here and before");
  });

  // Security review of #3063: a subject measured before and absent from the
  // latest score read "not compared", so a score could drop the subject that
  // rose. Every subject measured before must be measured again, and a new
  // score must be dated after the last one.
  test("a subject measured before and missing from the latest score is UNMEASURED; a new score is dated after the last", () => {
    const extra = block("2026-11-29", [{ subject: SLR, draws: [quietDraw, quietDraw] }]);
    const history = withLaterScore(extra, [{ subject: SLR, draws: 2, quiet: 2, fired: 0, unmeasured: 0 }]);
    const reading = readCleanPrHistory(history);
    expect([reading.verdict, reading.passed]).toEqual(["UNMEASURED", false]);
    expect(reading.detail.join("\n")).toContain(`measured before and not here: ${WSW}`);
    // A second score on the first one's day is refused, whatever it cites.
    const sameDay = block("2026-10-24", [{ subject: "symptom-guard/clean", draws: [quietDraw] }]);
    expect(() => withLaterScore(sameDay, [{ subject: "symptom-guard/clean", draws: 1, quiet: 1, fired: 0, unmeasured: 0 }], "2026-10-24"))
      .toThrow("is dated 2026-10-24, not after the score before it (2026-10-24)");
  });

  test("a subject measured for the first time is named and not compared", () => {
    const extra = block("2026-11-29", [
      { subject: SLR, draws: [quietDraw, quietDraw] },
      { subject: WSW, draws: [quietDraw, quietDraw] },
      { subject: "symptom-guard/clean", draws: [{ scoreOutcome: "FIRED", findings: [] }] },
    ]);
    const history = withLaterScore(extra, [
      { subject: SLR, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
      { subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
      { subject: "symptom-guard/clean", draws: 1, quiet: 1, fired: 0, unmeasured: 0 },
    ]);
    const reading = readCleanPrHistory(history);
    expect(reading.verdict).toBe("HELD");
    expect(reading.detail.join("\n")).toContain("not compared: symptom-guard/clean — measured for the first time");
  });

  test("an empty history is UNMEASURED, not a pass", () => {
    expect(readCleanPrHistory([])).toMatchObject({ verdict: "UNMEASURED", passed: false });
    expect(() => loadCleanPrScores({ scores: [] }, FIRST_READINGS, SUBJECTS)).toThrow(CLEAN_PR_REFUSED);
  });
});

describe("#1661: a recorded score is the scorer's output, and is refused otherwise", () => {
  const recorded = FIRST;

  test("a count that disagrees with the draws it cites is refused, naming both", () => {
    const edited = { ...recorded, subjects: [
      { subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
      { subject: SLR, draws: 2, quiet: 1, fired: 1, unmeasured: 0 },
    ] };
    expect(() => loadCleanPrScores({ scores: [edited] }, FIRST_READINGS, SUBJECTS)).toThrow(
      /suite-lock-redirect\/clean.*fired 1.*fired 0/s,
    );
  });

  test("an undated, misdated or out-of-order score is refused", () => {
    for (const takenOn of [undefined, "", "24 Oct 2026", "2026-13-01", "2026-02-30"]) {
      // The day check, not the later check that the date is its draws': both refuse.
      expect(() => loadCleanPrScores({ scores: [{ ...recorded, takenOn }] }, FIRST_READINGS, SUBJECTS), String(takenOn))
        .toThrow(`${CLEAN_PR_REFUSED}: score 1 is dated ${JSON.stringify(takenOn)}, which is not a YYYY-MM-DD day`);
    }
    const extra = block("2026-10-01", [{ subject: SLR, draws: [quietDraw] }]);
    expect(() => withLaterScore(extra, [{ subject: SLR, draws: 1, quiet: 1, fired: 0, unmeasured: 0 }], "2026-10-01"))
      .toThrow(/before/);
  });

  test("a score whose date or reviewer is not its draws' is refused", () => {
    expect(() => loadCleanPrScores({ scores: [{ ...recorded, takenOn: "2026-10-25" }] }, FIRST_READINGS, SUBJECTS))
      .toThrow(/2026-10-24/);
    expect(() => loadCleanPrScores({ scores: [{ ...recorded, reviewer: "someone else" }] }, FIRST_READINGS, SUBJECTS))
      .toThrow(/reviewer/);
  });

  test("a score citing a planted subject, or a case the readings do not bank, is refused", () => {
    const planted = { ...recorded, cites: [...(recorded.cites as object[]), { block: "thirdReadings", subject: "suite-lock-redirect/planted" }] };
    // The kind check, not the draw check behind it: a planted draw scored DETECTED is refused there too.
    expect(() => loadCleanPrScores({ scores: [planted] }, FIRST_READINGS, SUBJECTS)).toThrow(
      "cites suite-lock-redirect/planted, which is planted; the clean-PR score reads clean arms only",
    );
    const absent = { ...recorded, cites: [{ block: "noSuchBlock", subject: SLR }] };
    expect(() => loadCleanPrScores({ scores: [absent] }, FIRST_READINGS, SUBJECTS)).toThrow(/noSuchBlock/);
  });

  // Review of #3063, round 1: the count check read a Map, which keeps the last
  // of two same-named entries, while the comparison read every entry.
  test("a score recording one subject twice is refused", () => {
    const twice = { ...recorded, subjects: [
      { subject: SLR, draws: 2, quiet: 0, fired: 2, unmeasured: 0 },
      ...(recorded.subjects as object[]),
    ] };
    expect(() => loadCleanPrScores({ scores: [twice] }, FIRST_READINGS, SUBJECTS)).toThrow(`records ${SLR} more than once`);
  });

  // Review of #3063, round 1: three shapes the case walk skipped in silence, so
  // a banked clean reading in any of them was never scored and never accounted for.
  test("a banked case the walk cannot read is refused, not skipped", () => {
    const fired = [{ scoreOutcome: "FIRED", findings: [finding(7)] }];
    const load = (extra: Record<string, unknown>) =>
      () => loadCleanPrScores({ scores: [FIRST] }, { ...FIRST_READINGS, ...extra }, SUBJECTS);
    // A case in a block whose `draws` key is misspelled.
    expect(load({ laterReadings: { takenOn: "2026-11-29", reviewer: REVIEWER, cases: [{ subject: SLR, draw: fired }] } }))
      .toThrow("laterReadings case 1 is not a case");
    // A block whose `cases` key is misspelled: dated, so it is a block, and it has no cases.
    expect(load({ laterReadings: { takenOn: "2026-11-29", reviewer: REVIEWER, case: [{ subject: SLR, draws: fired }] } }))
      .toThrow("laterReadings is dated and carries no cases array");
    // Cases in a top-level array other than the first readings', which would take the file's own date.
    expect(load({ laterCases: [{ subject: SLR, draws: fired }] }))
      .toThrow("laterCases[0] holds draws outside a block's cases");
    // `notMeasured` is a top-level array with no draws, and is not a block.
    expect(Array.isArray(READINGS.notMeasured)).toBe(true);
    expect(load({})).not.toThrow();
  });

  // Review of #3063, round 2: three more shapes, each a position the walk
  // never looked at. Fixing them one shape a round is how the walk missed
  // them, so the property is now asserted over the whole file: any object
  // carrying draws, at any depth, is a case the walk accepted or a refusal.
  test("draws anywhere in the readings file outside a block's cases are refused, wherever they sit", () => {
    const fired = [{ scoreOutcome: "FIRED", findings: [finding(7)] }];
    const load = (extra: Record<string, unknown>) =>
      () => loadCleanPrScores({ scores: [FIRST] }, { ...FIRST_READINGS, ...extra }, SUBJECTS);
    // An undated top-level object carrying a case directly.
    expect(load({ fourthReadings: { subject: SLR, draws: fired } }))
      .toThrow("fourthReadings holds draws outside a block's cases");
    // A block that is neither dated nor carries `cases`: its cases sit under another key.
    expect(load({ laterReadings: { date: "2026-11-29", reviewer: REVIEWER, results: [{ subject: SLR, draws: fired }] } }))
      .toThrow("laterReadings.results[0] holds draws outside a block's cases");
    // A dated block whose cases are right, with more draws under a second key.
    expect(load({ laterReadings: { ...block("2026-11-29", []), extra: [{ subject: SLR, draws: fired }] } }))
      .toThrow("laterReadings.extra[0] holds draws outside a block's cases");
    // The real file's draws all sit in a block's cases.
    expect(load({})).not.toThrow();
  });

  // Security review of #3063: accepted cases were tracked by a path string,
  // and a key containing "." or "[0]" spells another case's path. A top-level
  // key "secondReadings.cases[0]" holding a FIRED case aliased the accepted
  // secondReadings.cases[0], so the FIRED reading was never accounted for.
  test("a key that spells another case's path does not hide the case under it", () => {
    const fired = [{ scoreOutcome: "FIRED", findings: [finding(7)] }];
    const aliased = { ...FIRST_READINGS, "secondReadings.cases[0]": { subject: SLR, draws: fired } };
    expect(() => loadCleanPrScores({ scores: [FIRST] }, aliased, SUBJECTS))
      .toThrow(`["secondReadings.cases[0]"] holds draws outside a block's cases`);
    // Nested too: an object key "[0]" under a block spells that block's first case.
    const nested = { ...FIRST_READINGS, thirdReadings: { ...(READINGS.thirdReadings as object), "cases[0]": { subject: SLR, draws: fired } } };
    expect(() => loadCleanPrScores({ scores: [FIRST] }, nested, SUBJECTS))
      .toThrow(`thirdReadings["cases[0]"] holds draws outside a block's cases`);
  });

  // Security review of #3063: the draws scan stopped at an object holding
  // draws, so draws nested inside an accepted case were never seen.
  test("draws nested inside an accepted case are refused, and so is a case carrying both draws and draw", () => {
    const fired = [{ scoreOutcome: "FIRED", findings: [finding(7)] }];
    const load = (cases: Record<string, unknown>[]) =>
      () => loadCleanPrScores({ scores: [FIRST] }, { ...FIRST_READINGS, laterReadings: { takenOn: "2026-11-29", reviewer: REVIEWER, cases } }, SUBJECTS);
    // Under another key of the case.
    expect(load([{ subject: WSW, draws: [quietDraw], extra: { subject: SLR, draws: fired } }]))
      .toThrow("laterReadings.cases[0].extra holds draws outside a block's cases");
    // Inside one of its draws.
    expect(load([{ subject: WSW, draws: [{ ...quietDraw, inner: { subject: SLR, draws: fired } }] }]))
      .toThrow("laterReadings.cases[0].draws[0].inner holds draws outside a block's cases");
    // Both spellings on one case: which one is the reading is not decidable.
    expect(load([{ subject: SLR, draws: [quietDraw], draw: fired }]))
      .toThrow("laterReadings case 1 carries both draws and draw");
  });

  test("a score mixing two reviewers' draws is refused", () => {
    const readings = { ...FIRST_READINGS, laterReadings: { ...block("2026-10-24", [{ subject: "symptom-guard/clean", draws: [quietDraw] }]), reviewer: "a different reviewer" } };
    const mixed = {
      ...recorded,
      cites: [...(recorded.cites as object[]), { block: "laterReadings", subject: "symptom-guard/clean" }],
      subjects: [...(recorded.subjects as object[]), { subject: "symptom-guard/clean", draws: 1, quiet: 1, fired: 0, unmeasured: 0 }],
    };
    expect(() => loadCleanPrScores({ scores: [mixed] }, readings, SUBJECTS)).toThrow(/a different reviewer/);
  });

  test("a banked clean case no score cites or excludes is refused — a FIRED reading cannot be left out", () => {
    const readings = { ...FIRST_READINGS, laterReadings: block("2026-11-29", [{ subject: SLR, draws: [{ scoreOutcome: "FIRED", findings: [finding(7)] }] }]) };
    expect(() => loadCleanPrScores({ scores: [FIRST] }, readings, SUBJECTS)).toThrow(/laterReadings.*suite-lock-redirect\/clean/s);
    // And one both cited and excluded is refused too, so a draw cannot count twice.
    const both = { ...recorded, excluded: [...(recorded.excluded as object[]), { block: "secondReadings", subject: WSW, why: "x" }] };
    expect(() => loadCleanPrScores({ scores: [both] }, FIRST_READINGS, SUBJECTS)).toThrow(`secondReadings/${WSW} is cited or excluded more than once`);
  });

  // Review of #3063, round 2: an exclusion was accounted for and never scored,
  // so a case that fired could be excluded with any reason and the rise was
  // never read. Excluded draws are scored now, and one that fires is refused.
  test("a case holding a FIRED draw cannot be excluded; an excluded case's draws are still read", () => {
    const later = (draws: Record<string, unknown>[]) => {
      const readings = { ...FIRST_READINGS, laterReadings: block("2026-11-29", [{ subject: SLR, draws }, { subject: WSW, draws: [quietDraw, quietDraw] }]) };
      const score = {
        takenOn: "2026-11-29", reviewer: REVIEWER,
        cites: [{ block: "laterReadings", subject: WSW }],
        excluded: [{ block: "laterReadings", subject: SLR, why: "staging" }],
        subjects: [{ subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0 }],
      };
      return () => loadCleanPrScores({ scores: [FIRST, score] }, readings, SUBJECTS);
    };
    expect(later([{ scoreOutcome: "FIRED", findings: [finding(7)] }, quietDraw]))
      .toThrow(`laterReadings/${SLR} holds 1 FIRED draw and is excluded`);
    // Read the way a cited draw is: a finding on unchanged line 19 is not a FIRED, so it may be excluded,
    expect(later([{ scoreOutcome: "FIRED", findings: [finding(19)] }])).not.toThrow();
    // and an excluded draw that cannot be read is refused, as a cited one is.
    expect(later([{ scoreOutcome: "QUIET", findings: [finding(7, "HIGH")] }])).toThrow("unrecognised severity");
  });

  // Rebase onto main (#3063): the fourth to sixth readings bank each draw's
  // findings inside its reviewer payload, `payload.findings`, with no
  // top-level `findings`. They are read from there, and a draw carrying
  // findings in both places is refused rather than read from either.
  test("a draw's findings are read from its payload when it banks them there; both places is refused", () => {
    const later = (draws: Record<string, unknown>[]) => {
      const readings = { ...FIRST_READINGS, laterReadings: block("2026-11-29", [{ subject: SLR, draws }, { subject: WSW, draws: [quietDraw, quietDraw] }]) };
      const score = {
        takenOn: "2026-11-29", reviewer: REVIEWER,
        cites: [{ block: "laterReadings", subject: WSW }, { block: "laterReadings", subject: SLR }],
        excluded: [],
        subjects: [{ subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0 }, { subject: SLR, draws: 1, quiet: 0, fired: 1, unmeasured: 0 }],
      };
      return () => readCleanPrHistory(loadCleanPrScores({ scores: [FIRST, score] }, readings, SUBJECTS));
    };
    const inPayload = { scoreOutcome: "QUIET", payload: { verdict: "BLOCK", findings: [finding(7)] } };
    expect(later([inPayload])()).toMatchObject({ verdict: "REGRESSION", passed: false });
    expect(later([{ ...inPayload, findings: [] }])).toThrow(`laterReadings/${SLR} holds a draw carrying findings in two places`);
  });

  // Security review of #3063: a draw labelled UNMEASURED was never scored, so
  // a FIRED could be excluded by labelling it UNMEASURED and keeping its findings.
  test("a draw labelled UNMEASURED whose findings fire on a changed line is refused, cited or excluded", () => {
    const later = (draws: Record<string, unknown>[], how: "cite" | "exclude") => {
      const readings = { ...FIRST_READINGS, laterReadings: block("2026-11-29", [{ subject: SLR, draws }, { subject: WSW, draws: [quietDraw, quietDraw] }]) };
      const score = {
        takenOn: "2026-11-29", reviewer: REVIEWER,
        cites: [{ block: "laterReadings", subject: WSW }, ...(how === "cite" ? [{ block: "laterReadings", subject: SLR }] : [])],
        excluded: how === "exclude" ? [{ block: "laterReadings", subject: SLR, why: "no verdict" }] : [],
        subjects: [
          { subject: WSW, draws: 2, quiet: 2, fired: 0, unmeasured: 0 },
          ...(how === "cite" ? [{ subject: SLR, draws: 1, quiet: 0, fired: 0, unmeasured: 1 }] : []),
        ],
      };
      return () => loadCleanPrScores({ scores: [FIRST, score] }, readings, SUBJECTS);
    };
    const labelled = { scoreOutcome: "UNMEASURED", findings: [finding(7)] };
    for (const how of ["cite", "exclude"] as const) {
      expect(later([labelled], how), how).toThrow(`laterReadings/${SLR} holds a draw labelled UNMEASURED whose findings fire on a changed line`);
    }
    // Its findings on unchanged line 19, or no findings at all, stay UNMEASURED.
    expect(later([{ scoreOutcome: "UNMEASURED", findings: [finding(19)] }], "exclude")).not.toThrow();
    expect(later([{ scoreOutcome: "UNMEASURED", findings: null }], "exclude")).not.toThrow();
  });
});
