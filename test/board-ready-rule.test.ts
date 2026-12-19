/**
 * Covers SC-2710, SC-2711, SC-2712, SC-2715, SC-2716, SC-2719, SC-2723 (specs/BOARD-FLOW-SPEC.md).
 * Covers SC-2854 (specs/SPEC-TO-BOARD-PIPELINE-SPEC.md), ADR-048: the `#3912` describe below.
 *
 * ## The mutation battery, predicted before it was run
 *
 * Both columns matter. A mutation of the shared rule has to redden the
 * WRITER's cases and the HEALTH READING's cases, because the defect this
 * module exists to remove was exactly two files holding two definitions with
 * no single site a mutation could move
 * (`.claude/rules/checks-must-be-able-to-fail.md`, *two deciders*).
 *
 *   mutant                                   this file      lane-health
 *   READY_TOLERANCE_DAYS 0.5 -> 1            3, predicted 3  3, predicted 3
 *   readyCap drops the `days <= 0` refusal   1, predicted 1  0, predicted 0
 *   readyCap drops the floor of 1            1, predicted 1  1, predicted 1
 *   readyTarget drops the Math.min           1, predicted 1  4, predicted 4
 *
 * **Mutant 4 read 3 against a prediction of 4 on the first pass, and the
 * missing row was a forgeable assertion rather than a bad prediction.** The
 * printed-line case matched `"of 8"`, which the LABEL also contains — "a
 * depth of 8" — so the row stayed green while the denominator it was
 * checking had become 34. Tightened to `"6 of 8"`, which only the count can
 * supply, and the mutant then read 4. Predicting the membership rather than
 * the total is what surfaced it.
 *
 * Readings are in the PR body and in `specs/BOARD-FLOW-SPEC.md`.
 *
 * Mutant 2 is the one that reddens only one column, and that is the honest
 * reading rather than a gap: a refusal inside `readyCap` is invisible to a
 * census whose fixtures all carry a readable window. The three that change
 * a NUMBER move both files, which is the property this module exists for.
 *
 * **Every number below is a literal, deliberately.** Asserting the writer
 * against `readyCap(...)` and the health row against `readyCap(...)` would
 * make both sides move together under a mutation and the battery would read
 * zero — `feedback-mutating-a-constant-moves-both-sides`. So the cap of 8 is
 * typed out in both files and the mutant has to break it in both.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { sourceFiles } from "../lib/source-census";
import { structuralCut } from "../lib/source-slice";
import { join } from "path";
import {
  NO_WORK_NEXT,
  STATUS_VIEW_LABEL,
  activeMilestone,
  scopedCandidates,
  READY_TOLERANCE_DAYS,
  familyRank,
  heldReason,
  holdsReadySlot,
  placementCensus,
  placementOf,
  readyCap,
  readyDepth,
  readyFloorUnsetLine,
  readyOccupancy,
  readyOrderFor,
  readyTarget,
  selectReady,
  drawServesLine,
  dueRank,
  fileCollision,
  type ReadyFileClaims,
  undispatchableRemedy,
  needsCriterionLine,
  needsCriterionRefusal,
  rankableFromRestIssue,
  rankableReading,
  servesCriterionLine,
  withoutHeldLabels,
  heldByLabelLines,
  withoutDaOwnedFiles,
  heldByDaOwnedLines,
  workNextReading,
  WORK_NEXT_FACTS,
  WORK_NEXT_ROWS,
  workNextRows,
  type WorkNextFacts,
  type Rankable,
} from "../lib/board-ready-rule";
import { readyLaneOrder, workStatusCandidates } from "../lib/work-status";
import { NEEDS_CRITERION_LABEL } from "../lib/board-mirror";
import { issueFilesReading } from "../lib/issue-file-overlap";
// #1905's premise lives in another module, so it is imported and asserted
// rather than restated. A docblock claiming `laneFor` always returns
// `In progress` would be the reason nobody checks.
import { laneFor, type LaneEvent } from "../lib/board-flow";
// #1905's BOUND rests on this gate refusing some actors who can assign, so
// the list is imported and asserted rather than paraphrased.
import { WRITING_PERMISSIONS } from "../lib/board-ready-fanout";
import { holdLabelsIn, readyFloorIn, readExpediteLabel, readFilingOverrideLabel } from "../lib/config-readers";

/**
 * The expedite label, as the cases below spell it.
 *
 * **Deliberately NOT this repository's configured name** (SC-2735). The
 * library takes the label as an argument now; a fixture spelling the same
 * word the old constant held could not tell a library that reads its
 * argument from one that still matches a built-in string. A name nothing
 * else uses can.
 */
const WORK_NEXT_LABEL = "zq-expedite-fixture";

/**
 * The milestone families this suite ranks against.
 *
 * **Deliberately not `"Engine"` and `"Convergence"`.** This repository
 * configures `board.milestonePrefix: "Engine"` (renamed from `Pipeline` by
 * #2124), so a rule that spelled the prefix itself would pass every row here
 * if the fixture agreed with it. Two names no tree uses mean the only way
 * these rows go green is by reading the prefix they are handed.
 */
const ENGINE = "Zqengine";
const PAYLOAD = "Payload";

/** A rankable in the ENGINE family unless another family is named. */
const item = (
  number: number,
  phase: number | null,
  labels: readonly string[] = [],
  family: string = ENGINE,
): Rankable => ({
  number,
  milestone: phase === null ? null : `${family} Phase ${phase}`,
  labels,
});

/** The live reading of 2026-11-05: 237 issues delivered over 14 days. */
const LIVE = { delivered: 237, days: 14 } as const;

/**
 * The old `selectReady(eligible, cap, occupied)` spelling, re-expressed
 * through the one occupancy reading (#1852).
 *
 * Every pre-#1852 case passed a lane whose cards were all dispatchable,
 * because that is all the writer could see. Keeping the shorthand keeps
 * those cases readable AND routes them through `readyOccupancy`, so a
 * mutation of the free-slot arithmetic reddens them too.
 */
const atDepth = (occupied: number, cap: number | null) => readyOccupancy(occupied, occupied, cap);

describe("#1905: the card this event is moving does not hold its slot", () => {
  // The race: `board-ready` counted the just-assigned card, read the lane
  // as full, and promoted nothing; `board-flow` moved that card to In
  // progress one second later and the lane was empty with nothing queued.
  //
  // What every row below holds fixed, said out loud: the card is OPEN, an
  // Issue, and sitting in Ready. The only thing that varies is whether it
  // is the one the event named. That is the bound — review of #1918 found
  // the first version excluding EVERY assigned issue, which is unbounded
  // when `board-flow`'s write fails.

  test("the racing pair: one card, one cap, FULL or ROOM on whether it is the mover", () => {
    const card = { typename: "Issue", state: "OPEN", number: 1668 };
    const occ = (moving?: number) => {
      const held = [card].filter(c => holdsReadySlot(c, moving)).length;
      return readyOccupancy(held, held, 1).verdict;
    };
    expect(occ(undefined), "no mover named").toBe("FULL");
    expect(occ(999), "a DIFFERENT issue is moving").toBe("FULL");
    expect(occ(1668), "this card is the one moving").toBe("ROOM");
  });

  test("CONTROL: exactly ONE card is excluded, never every assigned issue", () => {
    // The hole review found in the first spelling, as an assertion.
    // `laneFor` returning `In progress` is a decision, not a guarantee the
    // write landed: `scripts/board-flow.ts` refuses GitHub's Triage role,
    // and an expired token or a GraphQL error fail the same way. A card
    // whose move failed is OPEN, assigned and in Ready forever — so a
    // predicate keyed on "assigned" excluded it on every later run and the
    // writer promoted on top of it with nothing bounding the pile.
    //
    // Keyed on the event's number, a lane full of stalled cards still
    // reads full, and the one being moved is the one slot that frees.
    const stalled = [1, 2, 3].map(number => ({ typename: "Issue", state: "OPEN", number }));
    expect(stalled.filter(c => holdsReadySlot(c, 2)).length, "more than one card freed").toBe(2);
    expect(stalled.filter(c => holdsReadySlot(c, 99)).length, "a stalled lane must stay full").toBe(3);
  });

  test("CONTROL: an absent mover excludes NOTHING — not knowing is not freeing", () => {
    // The direction this is allowed to be wrong in. Every other mode
    // (`--top-up`, a close fan-out, the report) passes no mover, and none
    // of them may empty the lane as a side effect.
    const card = { typename: "Issue", state: "OPEN", number: 7 };
    expect(holdsReadySlot(card), "absent mover freed a slot").toBe(true);
  });

  test("CONTROL: BOTH sides absent still holds — the case neither guard alone can see", () => {
    // The dangerous input, and the only one the absence guard protects.
    // `undefined !== undefined` is FALSE, so a card whose number was never
    // selected, in a run that named no mover, would free its slot — and
    // that is every card on the board at once.
    //
    // It is one guard rather than two because two turned zero mutations
    // red: each absence check was held up by the other through the
    // comparison, so both read as covered and neither was.
    expect(holdsReadySlot({ typename: "Issue", state: "OPEN" }), "both absent").toBe(true);
    // Either one alone is handled by the comparison itself, and both are
    // asserted because they are the documented direction — not because a
    // mutation of the guard reddens them.
    expect(holdsReadySlot({ typename: "Issue", state: "OPEN" }, 7), "no number").toBe(true);
    expect(holdsReadySlot({ typename: "Issue", state: "OPEN", number: 7 }), "no mover").toBe(true);
  });

  test("CONTROL: a pull request and a draft hold their slots", () => {
    // `board-flow` relanes no pull request on an issue assignment, and a
    // slot is a slot whatever occupies it.
    expect(holdsReadySlot({ typename: "PullRequest", state: "OPEN", number: 7 }, 7)).toBe(true);
    expect(holdsReadySlot({}, 7)).toBe(true);
  });

  test("CONTROL: a CLOSED issue holds its slot — this is not a tidier", () => {
    // It should not be in Ready, and `undispatchableRemedy` is what says
    // so. Freeing its slot would promote on top of a lane nobody cleaned.
    expect(holdsReadySlot({ typename: "Issue", state: "CLOSED", number: 7 }, 7)).toBe(true);
  });

  test("the premise, and its LIMIT: board-flow decides In progress, which is not the write", () => {
    // Asserted rather than described. The decision is unconditional —
    // which is why the event's card is the right one to exclude — and the
    // decision is all it is. The write is gated separately, and the
    // exclusion is bounded to one card precisely because that gate can
    // refuse. Both halves, because the first alone is what justified the
    // unbounded version.
    expect(laneFor({ kind: "issue_assigned" } as LaneEvent).lane).toBe("In progress");
    expect(WRITING_PERMISSIONS, "Triage can assign an issue and cannot write the board").not.toContain(
      "triage",
    );
  });
});

describe("SC-2710: the cap is derived from live throughput, not typed in", () => {
  test("the 2026-11-05 reading of 237 over 14 days gives a depth of 8", () => {
    expect(
      readyCap(LIVE),
      "237/14 is 16.9 a day; half a day of cover is 8. This is the number Jason approved",
    ).toBe(8);
  });

  // The control for the case above. A `readyCap` that ignored its argument
  // and returned 8 would pass that test and fail this one, which is the
  // whole difference between a derived depth and a literal in a function.
  test("a different throughput gives a different depth", () => {
    expect(readyCap({ delivered: 20, days: 10 }), "2/day, half a day is 1").toBe(1);
    expect(readyCap({ delivered: 400, days: 10 }), "40/day, half a day is 20").toBe(20);
    expect(readyCap({ delivered: 1000, days: 14 })).toBe(35);
  });

  test("a repository that delivered nothing still lets the first item through", () => {
    expect(
      readyCap({ delivered: 0, days: 14 }),
      "a floor of 0 would mean Ready can never start, and the lane would be permanently empty",
    ).toBe(1);
  });

  test("the tolerance is half a day", () => {
    expect(READY_TOLERANCE_DAYS).toBe(0.5);
  });
});

describe("SC-2711: a window that cannot produce a rate is UNMEASURED, never zero", () => {
  test("a zero-length or negative window refuses", () => {
    expect(readyCap({ delivered: 237, days: 0 })).toBeNull();
    expect(readyCap({ delivered: 237, days: -1 })).toBeNull();
  });

  test("a non-finite or negative reading refuses", () => {
    expect(readyCap({ delivered: Number.NaN, days: 14 })).toBeNull();
    expect(readyCap({ delivered: 237, days: Number.NaN })).toBeNull();
    expect(readyCap({ delivered: -5, days: 14 })).toBeNull();
  });

  test("an unreadable cap leaves the lane with no denominator", () => {
    expect(readyTarget(34, null)).toBeNull();
  });
});

describe("SC-2712: the lane is judged against the capped target", () => {
  test("with more eligible work than depth, the target is the depth", () => {
    expect(readyTarget(34, 8)).toBe(8);
  });

  test("with less eligible work than depth, the target is the work", () => {
    expect(
      readyTarget(3, 8),
      "a lane holding every eligible item is healthy however far below its cap it sits",
    ).toBe(3);
  });
});

describe("SC-2715: phase orders the queue, and never empties it", () => {
  test("lower phase first, then older issue first", () => {
    const got = [item(50, 1), item(10, 1), item(99, 0), item(7, 2)].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number);
    expect(got).toEqual([99, 10, 50, 7]);
  });

  // The decision of 2026-11-05, as a case. Under the rule this replaces a
  // phase-less issue was not merely last, it was INELIGIBLE — and 22 of the
  // 35 pickable issues that day had no milestone at all.
  test("a phase-less issue sorts LAST, and is still in the queue", () => {
    const got = [item(3, null), item(9, 2), item(4, null), item(1, 0)].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number);
    expect(
      got,
      "phase-less items come after every phased one and before nothing — ordering, not a gate",
    ).toEqual([1, 9, 3, 4]);
  });

  test("a queue of only phase-less issues is ordered by age, not discarded", () => {
    expect([item(8, null), item(2, null)].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number)).toEqual([2, 8]);
  });
});

/**
 * SC-2786 (specs/SPEC-TO-BOARD-PIPELINE-SPEC.md, ADR-021 row 76, #2431):
 * `board-ready` never puts an issue in Ready that names a file an
 * in-progress issue names, an open pull request changes, or an issue it
 * picked earlier in the same fill names. The skipped issue stays first in
 * line for the next fill.
 *
 * Held fixed in every row: four engine issues at phase 0, a lane with room
 * for two. What varies is which files each names and which are held.
 */
/**
 * SC-2741 (specs/SPEC-TO-BOARD-PIPELINE-SPEC.md, ADR-021 row 79, #2434):
 * after `work-this-next`, Ready ranks by the milestone's due date, earliest
 * first and undated last, then engine before payload, then lowest phase,
 * then how many open issues each unblocks, then number.
 */
describe("SC-2741: Ready ranks the earliest-due milestone first", () => {
  const dated = (n: number, phase: number, dueOn: string | null, family = ENGINE, unblocks?: number | null): Rankable => ({
    ...item(n, phase, [], family),
    dueOn,
    ...(unblocks === undefined ? {} : { unblocks }),
  });
  const order = (xs: Rankable[], honoured: ReadonlySet<number> = NO_WORK_NEXT) =>
    [...xs].sort(readyOrderFor(ENGINE, honoured)).map(i => i.number);

  test("the earliest-due milestone ranks first, ahead of family and phase", () => {
    // A payload phase 3 due in December beats an engine phase 1 due in March.
    expect(order([dated(1, 1, "2027-03-01T00:00:00Z"), dated(2, 3, "2026-12-01T00:00:00Z", PAYLOAD)])).toEqual([2, 1]);
  });

  test("an undated milestone ranks after every dated one, and two undated fall through to family and phase", () => {
    expect(order([dated(1, 0, null), dated(2, 4, "2026-12-01T00:00:00Z", PAYLOAD)])).toEqual([2, 1]);
    expect(order([dated(5, 2, null, PAYLOAD), dated(6, 3, null), dated(7, 1, null)])).toEqual([7, 6, 5]);
  });

  test("within one milestone, more issues unblocked ranks first, and an unread count ranks after a read one", () => {
    expect(order([dated(1, 2, null, ENGINE, 0), dated(2, 2, null, ENGINE, 3), dated(3, 2, null, ENGINE, null)])).toEqual([2, 1, 3]);
  });

  test("work-this-next still ranks first, whatever the dates", () => {
    const expedite = { ...dated(9, 5, null), labels: [WORK_NEXT_LABEL] };
    const honoured = new Set([9]);
    expect(order([dated(1, 0, "2026-11-20T00:00:00Z"), expedite], honoured)).toEqual([9, 1]);
  });

  test("dueRank reads a date, and an absent or unreadable one is Infinity", () => {
    expect(dueRank(dated(1, 0, "2026-12-01T00:00:00Z"))).toBe(Date.parse("2026-12-01T00:00:00Z"));
    expect(dueRank(item(1, 0))).toBe(Number.POSITIVE_INFINITY);
    expect(dueRank(dated(1, 0, "not a date"))).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("SC-2786: Ready never holds two issues that name the same file", () => {
  const four = [item(1, 0), item(2, 0), item(3, 0), item(4, 0)];
  const claims = (filesOf: Record<number, string[]>, held: Record<string, string> = {}): ReadyFileClaims => ({
    filesOf: new Map(Object.entries(filesOf).map(([n, f]) => [Number(n), f])),
    held: new Map(Object.entries(held)),
  });
  const picked = (c: ReadyFileClaims | null, free = 2) =>
    selectReady(four, atDepth(4 - free, 4), ENGINE, NO_WORK_NEXT, c).promote.map(i => i.number);

  test("control: with nothing held and no shared file, the first two are picked as before", () => {
    expect(picked(claims({ 1: ["lib/a.ts"], 2: ["lib/b.ts"] }))).toEqual([1, 2]);
    expect(picked(null), "a fill handed no claims changed its order").toEqual([1, 2]);
  });

  test("an issue naming a file an in-progress issue names is skipped, and the next one is picked", () => {
    const r = selectReady(four, atDepth(2, 4), ENGINE, NO_WORK_NEXT, claims({ 1: ["lib/a.ts"] }, { "lib/a.ts": "#90 (in progress)" }));
    expect(r.promote.map(i => i.number)).toEqual([2, 3]);
    expect(r.skipped).toEqual([{ number: 1, file: "lib/a.ts", holder: "#90 (in progress)" }]);
  });

  test("an issue naming a file an open pull request changes is skipped", () => {
    expect(picked(claims({ 2: ["scripts/x.ts"] }, { "scripts/x.ts": "PR #77" }))).toEqual([1, 3]);
  });

  test("two candidates naming the same file: only the first is picked in one fill", () => {
    const r = selectReady(four, atDepth(2, 4), ENGINE, NO_WORK_NEXT, claims({ 1: ["lib/a.ts"], 2: ["lib/a.ts", "lib/c.ts"] }));
    expect(r.promote.map(i => i.number)).toEqual([1, 3]);
    expect(r.skipped).toEqual([{ number: 2, file: "lib/a.ts", holder: "#1 (picked this fill)" }]);
  });

  test("the skipped issue stays first in line: once its file is free, the next fill picks it first", () => {
    const busy = claims({ 1: ["lib/a.ts"] }, { "lib/a.ts": "#90 (in progress)" });
    expect(picked(busy, 1)).toEqual([2]);
    const freed = claims({ 1: ["lib/a.ts"] });
    expect(picked(freed, 1), "the skip demoted the issue instead of holding its place").toEqual([1]);
  });

  test("an issue naming no file never collides — no declaration is no evidence", () => {
    expect(picked(claims({}, { "lib/a.ts": "#90 (in progress)" }))).toEqual([1, 2]);
  });

  test("fileCollision names the first held file and its holder, or nothing", () => {
    const taken = new Map([["lib/b.ts", "PR #5"]]);
    expect(fileCollision(["lib/a.ts", "lib/b.ts"], taken)).toEqual({ file: "lib/b.ts", holder: "PR #5" });
    expect(fileCollision(["lib/a.ts"], taken)).toBeNull();
    expect(fileCollision([], taken)).toBeNull();
  });

  test("the check can fail: with the decider answering nothing, two issues on one file are both picked", async () => {
    const source = readFileSync(join(import.meta.dir, "..", "lib", "board-ready-rule.ts"), "utf-8");
    const needle = "if (holder !== undefined) return { file, holder };";
    expect(source.split(needle).length - 1, "the collision decider is not spelled once").toBe(1);
    const { mkdtempSync, writeFileSync, rmSync } = await import("fs");
    const { tmpdir } = await import("os");
    const dir = mkdtempSync(join(tmpdir(), "board-ready-2431-mutant-"));
    try {
      const lib = join(import.meta.dir, "..", "lib");
      const path = join(dir, "board-ready-rule.ts");
      writeFileSync(path, source.replace(needle, "").replace(/from "\.\//g, `from "${lib}/`));
      const mutant = (await import(path)) as typeof import("../lib/board-ready-rule");
      const got = mutant
        .selectReady(four, mutant.readyOccupancy(2, 2, 4), ENGINE, NO_WORK_NEXT, claims({ 1: ["lib/a.ts"], 2: ["lib/a.ts"] }))
        .promote.map(i => i.number);
      expect(got, "the mutant changed nothing, so the case witnesses nothing").toEqual([1, 2]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SC-2716: the cap binds, and replenishes as slots free", () => {
  const twelve = Array.from({ length: 12 }, (_, i) => item(i + 1, 0));

  test("more eligible work than depth promotes exactly the depth, in order", () => {
    expect(selectReady(twelve, atDepth(0, 4), ENGINE, NO_WORK_NEXT).promote.map(i => i.number)).toEqual([1, 2, 3, 4]);
  });

  test("a full lane promotes nothing", () => {
    const r = selectReady(twelve, atDepth(4, 4), ENGINE, NO_WORK_NEXT);
    expect(r.promote).toEqual([]);
    expect(r.why).toContain("full");
  });

  test("a pull frees a slot and the next event refills exactly that many", () => {
    expect(selectReady(twelve, atDepth(2, 4), ENGINE, NO_WORK_NEXT).promote.map(i => i.number)).toEqual([1, 2]);
    expect(selectReady(twelve, atDepth(3, 4), ENGINE, NO_WORK_NEXT).promote.map(i => i.number)).toEqual([1]);
  });

  test("a lane over its depth promotes nothing rather than a negative count", () => {
    expect(selectReady(twelve, atDepth(11, 4), ENGINE, NO_WORK_NEXT).promote).toEqual([]);
  });

  test("less eligible work than depth promotes all of it", () => {
    expect(selectReady([item(5, 1), item(2, 0), item(9, null)], atDepth(0, 4), ENGINE, NO_WORK_NEXT).promote.map(i => i.number)).toEqual([
      2, 5, 9,
    ]);
  });

  // Promoting everything eligible on an unreadable cap is the 36-of-46
  // reading performed automatically, which is the failure the cap exists
  // to prevent.
  test("an unreadable cap promotes nothing and says UNMEASURED", () => {
    const r = selectReady(twelve, atDepth(0, null), ENGINE, NO_WORK_NEXT);
    expect(r.promote).toEqual([]);
    expect(r.why).toContain("UNMEASURED");
  });

  test("selection does not mutate its input", () => {
    const given = [item(3, 1), item(1, 0)];
    selectReady(given, atDepth(0, 4), ENGINE, NO_WORK_NEXT);
    expect(given.map(i => i.number), "sorting in place reorders the caller's decision record").toEqual([3, 1]);
  });

  // The binding between the two halves, as behaviour: what the health
  // reading demands and what the writer supplies are the same number.
  test("what the writer promotes into an empty lane equals the target the reading judges against", () => {
    for (const eligible of [0, 1, 3, 4, 12, 34]) {
      const items = Array.from({ length: eligible }, (_, i) => item(i + 1, 0));
      expect(
        selectReady(items, atDepth(0, 4), ENGINE, NO_WORK_NEXT).promote.length,
        `with ${eligible} eligible the reading and the writer must not disagree`,
      // Non-null because the cap is a literal 4 here; `readyTarget` only
      // returns null for an unreadable cap, which the case above covers.
      ).toBe(readyTarget(eligible, 4)!);
    }
  });
});

describe("SC-2719: a held issue is told WHY it was held", () => {
  // ai-review on #1793: every eligible issue was told "Ready is at its
  // depth", including on a run where the depth was never read — one line
  // below the run's own UNMEASURED warning.
  test("an unmeasured depth does not claim the lane is full", () => {
    expect(heldReason(atDepth(0, null))).toContain("could not be measured");
    expect(
      heldReason(atDepth(0, null)),
      "a reading that names the wrong cause sends the next person to the wrong place",
    ).not.toContain("at its depth");
  });

  test("a measured depth does say the lane is full", () => {
    expect(heldReason(atDepth(0, 4))).toContain("at its depth");
  });

  // Zero is a real cap, not a missing one, and the two must not collapse.
  test("a depth of zero is a full lane, not an unread one", () => {
    expect(heldReason(atDepth(0, 0))).toContain("at its depth");
  });
});

describe("SC-2723: nothing spells a held reason for itself", () => {
  const ROOT = join(import.meta.dir, "..");
  const codeOf = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  /**
   * **Three sites, one defect, and the third was written AFTER the fix
   * existed.** ai-review found the hardcoded "Ready is at its depth" in
   * `scripts/board-ready.ts` on #1794 — an unmeasured depth reported as
   * a full lane. `heldReason` was created, exported and merged. One pull
   * request later I typed the literal fresh into
   * `scripts/board-mirror.ts`, the sibling script, and ai-review found
   * it again.
   *
   * A case per script would have caught only the script that had one.
   * This is the population, so the next site fails the build instead of
   * waiting for a reviewer.
   */
  test("the held-reason string appears only in its own binding", () => {
    const offenders: string[] = [];
    const population = sourceFiles(ROOT, ["lib", "scripts"]);
    // The population is the point, so its reach is asserted beside it: a
    // flat listing silently drops the eighteen files under lib/generators,
    // lib/scaffold and lib/validators. ai-review round 4 of #1795.
    expect(
      population.filter(p => p.split("/").length > 2).length,
      "no nested file is in this population, so the census has gone flat",
    ).toBeGreaterThan(10);
    for (const path of population) {
      if (path === "lib/board-ready-rule.ts") continue;
      if (codeOf(readFileSync(join(ROOT, path), "utf-8")).includes("at its depth")) offenders.push(path);
    }
    expect(
      offenders,
      "spelling the reason inline reports an UNMEASURED depth as a full lane — the exact " +
        "finding ai-review raised on #1794 and again on #1795. Call heldReason(cap) instead",
    ).toEqual([]);
  });

  /**
   * #1965 round 3: every consumer of the ordering, not two of three.
   *
   * I fixed `work-status.ts` and `board-ready.ts` to route the engine prefix
   * through `enginePrefixReading`, which tells *this tree declares no engine
   * family* apart from *I could not find a config*, and left
   * `board-mirror.ts` reading `readBoardInputs(root).milestonePrefix`
   * directly — the one script that WRITES the Ready lane. ai-review caught it
   * as a blocking finding. A `null` prefix there promotes `Convergence Phase
   * 3` ahead of `Pipeline Phase 6` onto the board, in silence.
   *
   * A case per script would have caught only the script that had one. This is
   * the population, so the FOURTH site fails the build rather than waiting
   * for a reviewer — the same answer `heldReason` got above, for the same
   * reason it needed it.
   *
   * `board-snapshot.ts` reads `board.milestonePrefix` too and is NOT in this
   * population: it has its own `--prefix`, it does not call an ordering
   * function, and it already refuses outright when neither is set. The
   * population is *whoever orders*, not *whoever reads the key*.
   *
   * Breaking it: revert any one of the three to `readBoardInputs(...)` and
   * this names that file.
   */
  test("every script that ORDERS resolves the prefix through enginePrefixReading", () => {
    const ORDERERS = ["readyOrderFor", "selectReady", "splitReadyChanges", "placementCensus"];
    const population = sourceFiles(ROOT, ["scripts"]);
    expect(
      population.length,
      "the sweep read no scripts, so an empty offender list would witness nothing",
    ).toBeGreaterThan(10);

    const orderers: string[] = [];
    const offenders: string[] = [];
    for (const path of population) {
      const code = codeOf(readFileSync(join(ROOT, path), "utf-8"));
      if (!ORDERERS.some(fn => code.includes(`${fn}(`))) continue;
      orderers.push(path);
      if (!code.includes("enginePrefixReading(")) offenders.push(path);
    }

    // The population's own reach, asserted rather than assumed: a matcher
    // that found nothing would make the offender list empty for the wrong
    // reason, and all three of these are known to order.
    expect(
      orderers.sort(),
      "the scan did not find the scripts that order Ready — it is measuring nothing",
    ).toEqual(["scripts/board-mirror.ts", "scripts/board-ready.ts", "scripts/work-status.ts"]);

    expect(
      offenders,
      "reading `readBoardInputs(...).milestonePrefix` cannot tell a tree that declares no " +
        "engine family from a config it could not find, and both are `null` — which is the " +
        "pre-#1943 ordering, applied silently. Call enginePrefixReading() and print its " +
        "`unmeasured`",
    ).toEqual([]);
  });

  /**
   * #1965 round 4: `Rankable.milestone` has ONE absent value, and it is `null`.
   *
   * `scripts/board-mirror.ts` produced `n.content.milestone?.title ?? ""`
   * while the five other producers in the tree produce `?? null`, against a
   * contract that says *"the milestone TITLE, or `null`"*. It is harmless
   * today only because `phaseOf` and `phaseInFamily` both normalise with
   * `?? ""` internally — so a later `=== null` anywhere in the ordering would
   * misbehave for exactly one call site, and only for issues with no
   * milestone, which is the population the LABEL tier exists for.
   *
   * Two sentinels for one absence is the defect `enginePrefixReading` was
   * added to this same PR to remove for the engine prefix. This is the same
   * shape one layer down, and the review was right to name it rather than
   * accept "identical results today".
   *
   * A census and not a line, for the reason the ordering-site case above is
   * one: the SIXTH producer is the one nobody will check.
   *
   * Breaking it: change any `?? null` on a `milestone?.title` back to `?? ""`
   * and this names the file and the line.
   */
  test("every milestone-title producer spells absent as null, never an empty string", () => {
    const population = sourceFiles(ROOT, ["lib", "scripts"]);
    const producers: string[] = [];
    const offenders: string[] = [];
    for (const path of population) {
      const lines = codeOf(readFileSync(join(ROOT, path), "utf-8")).split("\n");
      lines.forEach((line, i) => {
        if (!/milestone\?\.title\s*\?\?/.test(line)) return;
        producers.push(`${path}:${i + 1}`);
        if (!/milestone\?\.title\s*\?\?\s*null/.test(line)) offenders.push(`${path}:${i + 1}`);
      });
    }

    // The census's own reach. A regex that matched nothing would leave the
    // offender list empty while witnessing nothing at all.
    expect(
      producers.length,
      "no `milestone?.title ??` producer found — this case is measuring nothing",
    ).toBeGreaterThanOrEqual(5);

    expect(
      offenders,
      "`Rankable.milestone` and `Dependent.milestone` document ONE absent value and it is " +
        "`null`. `\"\"` reads identically today only because `phaseOf` and `phaseInFamily` " +
        "normalise it; a `=== null` added to the ordering later would misbehave here alone",
    ).toEqual([]);
  });

  /**
   * #1965 round 5: an import of `phaseOf` with no call to it.
   *
   * Two files imported `phaseOf` and never called it — both left by this
   * PR's own refactor, which replaced `phase: phaseOf(title)` with
   * `milestone: title` at every construction site and did not sweep the
   * imports behind it. The repo sets no `noUnusedLocals`, so nothing failed.
   *
   * Narrow on purpose. A general unused-import ratchet is a different change
   * over the whole tree, and this is the specific symbol a `phase` → `title`
   * refactor leaves behind: a reader who finds it imported reasonably
   * concludes the file still reads phase numbers, which is the belief #1943
   * exists to remove.
   *
   * Breaking it: re-add the import to either script and this names it.
   */
  test("nothing imports phaseOf without calling it", () => {
    const population = sourceFiles(ROOT, ["lib", "scripts", "gates", "bin"]);
    const importers: string[] = [];
    const offenders: string[] = [];
    for (const path of population) {
      const code = codeOf(readFileSync(join(ROOT, path), "utf-8"));
      if (path === "lib/board-mirror.ts") continue; // its home — it declares it
      if (!/\bphaseOf\b/.test(code)) continue;
      importers.push(path);
      if (!code.includes("phaseOf(")) offenders.push(path);
    }

    expect(
      importers.length,
      "no file outside its home names phaseOf — this case is measuring nothing",
    ).toBeGreaterThanOrEqual(3);

    expect(
      offenders,
      "an import with no call reads as 'this file still works in phase numbers', which " +
        "#1943 made false. Delete it — the repo sets no noUnusedLocals, so nothing else will",
    ).toEqual([]);
  });

  test("the scan can find the string it looks for, and ignores comments", () => {
    expect(codeOf('console.log("at its depth");').includes("at its depth")).toBe(true);
    expect(codeOf("// never say at its depth here\nconst x = 1;").includes("at its depth")).toBe(false);
  });
});

/**
 * #1853 / Stage H: the label is the ordering's second source.
 *
 * ## The reading that caused it, 2026-11-06
 *
 * Of 38 unblocked and unclaimed issues, **10** carried a milestone and 28 did
 * not. `readyOrder` ranked on phase alone, so those 28 all ranked
 * `POSITIVE_INFINITY` and fell through to the tiebreak — the issue number.
 * **The lane was ordered by age for 74% of what it draws from**, and nothing
 * in the report said so.
 *
 * ## SC-2741 retired the label tier (ADR-013 row 8)
 *
 * The label rank this block was written for is deleted: Ready draws from the
 * active milestone, so a label-only issue is UNPLACED and enters only through
 * the expedite lane. The cases that held the rank are gone with it; the ones
 * below still hold — a milestone beats a label, age breaks ties, UNPLACED is
 * counted apart — and #1943's family ordering is unchanged.
 */
describe("#1853: what a label no longer does, and the family order", () => {
  test("a milestone always beats a label, however high the label ranks", () => {
    const got = [item(5, null, ["engine"]), item(900, 6)].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number);
    expect(
      got,
      "phase 6 is the LAST phase and engine is the FIRST label, and the phase still wins — " +
        "the milestone is the declared plan and the label is only a category",
    ).toEqual([900, 5]);
  });

  test("age still breaks ties INSIDE a tier, and no longer decides the tier", () => {
    const got = [item(99, 6), item(1, 7), item(50, 6)]
      .sort(readyOrderFor(ENGINE, NO_WORK_NEXT))
      .map(i => i.number);
    expect(
      got,
      "#1 is the oldest and sorts last: its phase is later, and age only orders inside a phase",
    ).toEqual([50, 99, 1]);
  });

  test("an unknown label does not place an issue — it is UNPLACED, never guessed", () => {
    const p = placementOf(item(7, null, ["arbiter-override"]), ENGINE, NO_WORK_NEXT);
    expect(p.tier, "a label places nothing (SC-2741)").toBe("UNPLACED");
    expect(p.rank).toBe(Number.POSITIVE_INFINITY);
    expect(p.why, "the refusal has to name the labels it could not rank").toContain(
      "arbiter-override",
    );
  });

  test("no label at all is UNPLACED too, and says something different", () => {
    const none = placementOf(item(7, null, []), ENGINE, NO_WORK_NEXT);
    const unknown = placementOf(item(7, null, ["arbiter-override"]), ENGINE, NO_WORK_NEXT);
    expect(none.tier).toBe("UNPLACED");
    expect(
      none.why,
      "nothing-said and nothing-ranked are different facts and must not share a sentence",
    ).not.toBe(unknown.why);
  });

  test("two UNPLACED items order by age and never produce NaN", () => {
    // Infinity - Infinity is NaN, and a NaN comparator silently leaves an
    // array in input order — which would look exactly like a correct
    // age sort for an already-sorted input. So the input is NOT sorted.
    const got = [item(8, null, []), item(2, null, ["arbiter-override"])]
      .sort(readyOrderFor(ENGINE, NO_WORK_NEXT))
      .map(i => i.number);
    expect(got).toEqual([2, 8]);
    expect(readyOrderFor(ENGINE, NO_WORK_NEXT)(item(8, null, []), item(2, null, []))).toBeGreaterThan(0);
  });

  test("the census counts UNPLACED apart from the two placed tiers", () => {
    const got = placementCensus([
      item(1, 0),
      item(2, null, ["engine"]),
      item(3, null, ["follow-up"]),
      item(4, null, ["arbiter-override"]),
      item(5, null, []),
    ], ENGINE, NO_WORK_NEXT);
    expect(
      got,
      "folding UNPLACED into the label count is the defect one level up — an issue nothing " +
        "can rank would read identically to one ranked last",
    ).toEqual({ next: 0, phase: 1, unplaced: 4 });
  });

  /**
   * #1943 — a phase number is only meaningful inside its own family.
   *
   * Observed 2026-11-09 in `work-status`, after five claims were released:
   *
   * ```
   * next out of the backlog, in plan order:
   *   #1764  milestone places it in phase 3   (Convergence Phase 3)
   *   #1717  milestone places it in phase 6   (Pipeline Phase 6)
   * ```
   *
   * Both sentences are true and between them they hid the defect: the two
   * numbers are counted in different sequences and `readyOrder` compared
   * them as one. `specs/SPEC-TO-BOARD-PIPELINE-SPEC.md` says the engine
   * ships before the payload and SC-2625 makes the payload shipping
   * untouched the engine's own acceptance test, so the order was inverted
   * against the project's own declared plan.
   */
  test("#1943: a LATER engine phase outranks an EARLIER phase in another family", () => {
    const got = [item(1764, 3, [], PAYLOAD), item(1717, 6, [], ENGINE)]
      .sort(readyOrderFor(ENGINE, NO_WORK_NEXT))
      .map(i => i.number);
    expect(
      got,
      "the payload outranked the engine that ships it — phase 3 beat phase 6 across families",
    ).toEqual([1717, 1764]);
  });

  test("#1943 CONTROL: inside ONE family the phase number still decides", () => {
    // Without this, the row above passes against a rule that ordered by
    // family and stopped — which would delete the phase ordering entirely
    // and look exactly like the family rank working.
    expect(
      [item(10, 6, [], ENGINE), item(99, 3, [], ENGINE)].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number),
      "phase still orders within a family, and lower goes first",
    ).toEqual([99, 10]);
    expect(
      [item(10, 6, [], PAYLOAD), item(99, 3, [], PAYLOAD)].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number),
      "and within the OTHER family too — the rank orders families, it does not flatten one",
    ).toEqual([99, 10]);
  });

  /**
   * #1943 round 2: a prefix is a FAMILY NAME, not a string prefix.
   *
   * `familyRank` matched with a bare `milestone.startsWith(enginePrefix)`, so
   * a family whose name merely begins with the engine's was ranked as the
   * engine. Measured before the fix, with `enginePrefix = "Pipeline"`:
   *
   *   "PipelineX Phase 2"  familyRank=0   ← another family, ranked as engine
   *   "Pipeline Phase 0"   familyRank=0 with prefix "Pipe"
   *
   * `lib/live-issues.ts` records this exact pair — *"`Pipe` matching
   * `Pipeline Phase 0`, `Fix` matching `Fixture Phase 2`"* — as round 2 of
   * #1703, *"the cross-spec contamination the prefix exists to prevent,
   * arriving through the fix for it"*. The docblock over `familyRank` cited
   * that file while the code underneath it reintroduced the bug.
   *
   * **Fixed by delegating to `inMilestoneFamily`, not by writing a boundary
   * check here.** A third place that decides family membership is the fourth
   * shape in `.claude/rules/checks-must-be-able-to-fail.md`, and it is the
   * failure `lib/live-issues.ts`'s own docblock is about.
   */
  test("#1943: a family whose NAME merely begins with the engine's is not the engine", () => {
    const LOOKALIKE = `${ENGINE}X`;
    expect(
      LOOKALIKE.startsWith(ENGINE),
      "the fixture must actually be a string-prefix match, or this row cannot fire",
    ).toBe(true);

    expect(
      familyRank(`${LOOKALIKE} Phase 2`, ENGINE),
      "a string prefix is not a family — `EngineX Phase 2` was ranked as the engine",
    ).toBe(1);

    // The other direction of the same defect: a SHORT configured prefix
    // swallowing the longer family whose name it begins.
    expect(
      familyRank(`${ENGINE} Phase 0`, ENGINE.slice(0, 3)),
      "a truncated prefix must not claim the family whose name it begins",
    ).toBe(1);

    // End to end, because `familyRank` alone could be right while the order
    // read something else.
    expect(
      [item(10, 2, [], LOOKALIKE), item(99, 6, [], ENGINE)]
        .sort(readyOrderFor(ENGINE, NO_WORK_NEXT))
        .map(i => i.number),
      "the lookalike family borrowed the engine's rank and its lower phase won",
    ).toEqual([99, 10]);
  });

  test("#1943 CONTROL: the real engine family still ranks ahead after the boundary fix", () => {
    // Without this, the row above passes against a `familyRank` that returns
    // 1 for everything — which deletes the family ordering entirely and is
    // the cheapest wrong fix for a boundary bug.
    expect(familyRank(`${ENGINE} Phase 6`, ENGINE), "the engine is still the engine").toBe(0);
    expect(
      familyRank(`${PAYLOAD} Phase 3`, ENGINE),
      "and another family is still another family",
    ).toBe(1);
    expect(
      [item(1764, 3, [], PAYLOAD), item(1717, 6, [], ENGINE)]
        .sort(readyOrderFor(ENGINE, NO_WORK_NEXT))
        .map(i => i.number),
      "the ordering this issue exists for must survive the boundary fix",
    ).toEqual([1717, 1764]);
  });

  /**
   * #1965 round 3, the process finding: four keys, one exhaustive table.
   *
   * The review's point was not a remaining line — it was that three
   * structurally different wrong behaviours turned up one at a time in the
   * same thirty-line comparator, each caught by a case written after a
   * reviewer named it:
   *
   *   1. family membership was a bare `startsWith` (over-matched `EngineX`);
   *   2. an early revision hoisted family ABOVE tier (every labelled issue
   *      became honorary engine and outranked a real `Convergence Phase 3`);
   *   3. the null-prefix control first went green under a mutant that
   *      invented a family split, because it asserted one pair.
   *
   * All three are "a key compared at the wrong level", and no number of
   * narrative cases enumerates that. So the precedence is asserted as a
   * TABLE, once: four keys in order, and for each one a pair that differs in
   * THAT key alone while every key above it is held equal and every key below
   * it is set ADVERSARIALLY — the loser is given the better value on every
   * lower key. A comparator that consults the keys in any other order, or
   * skips one, loses at least one row.
   *
   * That adversarial setting is the part the earlier cases lacked. A pair
   * that differs in one key and agrees on the rest goes green under a
   * comparator that ignores the key entirely, whenever the issue numbers
   * happen to fall the right way — which is how case 3 passed.
   *
   * Breaking it: swapping any two adjacent lines of `readyOrderFor`'s
   * comparison chain reddens the row named for the key that lost its place,
   * and leaves the others green.
   */
  test("#1943: the precedence is tier, then family, then phase, then number — all four", () => {
    // `winner` must sort first. Every key ABOVE the one named is equal;
    // every key BELOW it favours the loser, so a comparator that reached
    // the wrong key would pick the other one.
    const rows: { key: string; winner: Rankable; loser: Rankable; why: string }[] = [
      {
        key: "tier",
        // PHASE tier vs LABEL tier. The loser is in the engine family and
        // carries the best label rank, so family and rank both favour it.
        winner: { number: 900, milestone: `${PAYLOAD} Phase 9`, labels: [] },
        loser: { number: 1, milestone: null, labels: ["engine"] },
        why: "a milestone places an issue and a label does not — tier is read first",
      },
      {
        key: "family",
        // Both PHASE tier. The loser has the lower phase AND the lower
        // number, so everything below family favours it.
        winner: { number: 900, milestone: `${ENGINE} Phase 9`, labels: [] },
        loser: { number: 1, milestone: `${PAYLOAD} Phase 1`, labels: [] },
        why: "inside the PHASE tier the engine family goes first, whatever its phase number",
      },
      {
        key: "phase",
        // Same tier, same family. The loser has the lower number.
        winner: { number: 900, milestone: `${ENGINE} Phase 1`, labels: [] },
        loser: { number: 1, milestone: `${ENGINE} Phase 9`, labels: [] },
        why: "inside one family the lower phase goes first, whatever the issue number",
      },
      {
        key: "number",
        // Everything above is equal, so the number is all that is left.
        winner: { number: 1, milestone: `${ENGINE} Phase 3`, labels: [] },
        loser: { number: 900, milestone: `${ENGINE} Phase 3`, labels: [] },
        why: "with every other key equal the lower issue number goes first",
      },
    ];

    const order = readyOrderFor(ENGINE, NO_WORK_NEXT);
    for (const row of rows) {
      expect([row.winner, row.loser].sort(order).map(i => i.number), `${row.key}: ${row.why}`).toEqual(
        [row.winner.number, row.loser.number],
      );
      // Sorted from the other starting arrangement too — a comparator that
      // returned 0 for a pair leaves input order untouched, which is
      // indistinguishable from deciding correctly when the input already
      // happened to be right.
      expect(
        [row.loser, row.winner].sort(order).map(i => i.number),
        `${row.key}: the comparator is indifferent here — it returned 0 and the input order stood`,
      ).toEqual([row.winner.number, row.loser.number]);
    }

    // The table's own reach. Four keys and four rows, so a row silently
    // deleted during an edit does not shrink the guarantee unnoticed.
    expect(
      rows.map(r => r.key),
      "the precedence has four keys and this table must carry one row per key, in order",
    ).toEqual(["tier", "family", "phase", "number"]);
  });

  test("#1943 CONTROL: with NO prefix configured, phase alone orders across families", () => {
    // The reading a tree that declares no engine family must get, and the
    // one every consumer had before #1943. A `null` prefix inventing a
    // family would be `.claude/rules/config-access.md`'s Silent Default
    // Substitution pointed at an ordering.
    expect(
      [item(1764, 3, [], PAYLOAD), item(1717, 6, [], ENGINE)]
        .sort(readyOrderFor(null, NO_WORK_NEXT))
        .map(i => i.number),
      "an unconfigured tree has one family, so phase 3 goes first",
    ).toEqual([1764, 1717]);
    // **Both family assignments, because one of them passes by accident.**
    // The row above was the whole control at first, and a mutant that made
    // a null prefix favour PAYLOAD left it green: the payload item already
    // had the lower phase, so the invented family agreed with the right
    // answer. `.claude/rules/checks-must-be-able-to-fail.md`, *a case that
    // goes green under the wrong fix*.
    //
    // With one family, SWAPPING which family each item is in cannot change
    // the order. Any invented split moves exactly one of these two.
    expect(
      [item(10, 6, [], ENGINE), item(99, 3, [], PAYLOAD)]
        .sort(readyOrderFor(null, NO_WORK_NEXT))
        .map(i => i.number),
      "a null prefix invented a family that favours the payload",
    ).toEqual([99, 10]);
    expect(
      [item(10, 6, [], PAYLOAD), item(99, 3, [], ENGINE)]
        .sort(readyOrderFor(null, NO_WORK_NEXT))
        .map(i => i.number),
      "a null prefix invented a family that favours the engine",
    ).toEqual([99, 10]);
    // And the prefix that IS configured is the one that wins, not a
    // built-in that happens to match: ranking against PAYLOAD inverts it.
    expect(
      [item(1764, 3, [], PAYLOAD), item(1717, 6, [], ENGINE)]
        .sort(readyOrderFor(PAYLOAD, NO_WORK_NEXT))
        .map(i => i.number),
      "the family rank reads the prefix it was handed, not a name baked into the rule",
    ).toEqual([1764, 1717]);
  });

  test("#1943: a non-engine PHASE still beats a label, and the why says why", () => {
    // The family sits above the tier, so the obvious wrong fix — demoting
    // a non-engine phase below the LABEL tier — has to be excluded. A
    // milestone is still the declared plan; the family only orders phases
    // among themselves.
    expect(
      [item(5, null, ["engine"]), item(900, 6, [], PAYLOAD)]
        .sort(readyOrderFor(ENGINE, NO_WORK_NEXT))
        .map(i => i.number),
      "a milestone still beats a label, even in the other family",
    ).toEqual([900, 5]);
    expect(
      placementOf(item(900, 6, [], PAYLOAD), ENGINE, NO_WORK_NEXT).why,
      "the sentence must say the family, or #1943 is invisible in the report again",
    ).toContain(ENGINE);
    expect(placementOf(item(900, 6, [], ENGINE), ENGINE, NO_WORK_NEXT).why).toContain(`${ENGINE} family`);
  });

});

/**
 * #1853, ai-review round 1: every label reader refuses a truncated list.
 *
 * I added the guard to `scripts/board-ready.ts` and not to
 * `scripts/board-mirror.ts`, which selects labels for the same ordering and
 * promotes with it. Both reviewers found it. That is
 * `feedback-replace-one-name-scan-sweep-for-the-others` exactly — so this is
 * a sweep over the POPULATION rather than a second per-file case, and the
 * next file that selects labels is covered before it is written.
 *
 * A truncated label list is not a short one. The ranked label can be the one
 * on page two, and an issue ranked without it is placed as though nothing
 * ranked it — indistinguishable from an issue nothing ranks.
 */
describe("#1853: a truncated label list is refused, in every file that reads one", () => {
  const root = join(import.meta.dir, "..");
  // **The population is files that RANK with labels, not files that read
  // them.** A first pass swept every `labels(first:` and caught two that are
  // not ordering readers: `lib/live-issues.ts`, which records a
  // `labelsTruncated` flag on a snapshot and is right to report rather than
  // refuse, and `scripts/audit-issue-closures.ts`, which is a closure audit.
  // Widening a new refusal onto them would be this PR's scope leaking into
  // code it has no finding about, and the check would read as crying wolf.
  // Importing the ordering module is what makes truncation a WRONG POSITION
  // rather than a short list.
  const readers = sourceFiles(root, ["lib", "scripts", "bin", "gates", "hooks"]).filter(f => {
    const src = readFileSync(join(root, f), "utf-8");
    return /labels\s*\(\s*first\s*:/.test(src) && /board-ready-rule"/.test(src);
  });

  test("the sweep found the files it polices", () => {
    expect(
      readers,
      "an empty population is not a clean one — these two select labels today",
    ).toEqual(expect.arrayContaining(["scripts/board-ready.ts", "scripts/board-mirror.ts"]));
  });

  test.each(readers)("%s asks for the label connection's pageInfo", file => {
    const src = readFileSync(join(root, file), "utf-8");
    // The selection and its truncation marker, in one expression: a
    // `pageInfo` belonging to some OTHER connection in the same file would
    // satisfy a bare `.toContain("pageInfo")`.
    expect(
      src,
      `${file} selects labels without asking whether the list was cut short, so a ranked ` +
        "label on page two is read as absent and the issue is placed as if nothing ranked it",
    ).toMatch(/labels\s*\(\s*first\s*:[^)]*\)\s*\{[^}]*pageInfo/);
  });

  test.each(readers)("%s refuses rather than ranking a cut-short list", file => {
    const src = readFileSync(join(root, file), "utf-8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
    expect(
      code,
      `${file} reads the label pageInfo and does not act on it, which is worse than not ` +
        "asking: the truncation is visible and discarded",
    ).toMatch(/labels\?\.pageInfo\?\.hasNextPage/);
    // The branch itself, bounded by its own braces — #664 forbids a
    // fixed-character window, and rightly: a 600-character slice would
    // start passing the day somebody adds a refusal 601 characters later
    // in an unrelated branch.
    const branch = structuralCut(code, "labels?.pageInfo?.hasNextPage", { balanced: "{" });
    expect(
      branch,
      `${file} must REFUSE inside the truncation branch, not warn and continue`,
    ).toMatch(/return\s+(EXIT_REFUSED|REFUSAL_EXIT)/);
  });
});

/**
 * #1852: how full Ready is, decided once.
 *
 * ## The reading that caused it, measured on main 2026-11-07
 *
 * Ready held issue #1650 and one DRAFT card at a depth of 2.
 *
 * | reader | counted | said |
 * |---|---|---|
 * | `scripts/board-ready.ts` | every card | `2 of 2, full` — refused 37 eligible issues |
 * | `scripts/work-status.ts` | open issues | `1 of 2 SHORT` — exited non-zero |
 *
 * Neither was wrong about the question it asked. **The lane was physically
 * full and functionally empty, and no single integer could say so** — the
 * writer would never refill it and the reader would never stop refusing, and
 * no event exists that clears it.
 *
 * ## The battery, membership predicted before it was run
 *
 *   mutant                                       predicted red
 *   free = cap - dispatchable, not cards         "a draft holds a slot"
 *   WEDGED folded into FULL                      "WEDGED is its own verdict", "heldReason", "the gate refuses"
 *   dispatchable > cards clamped, not thrown     "counted over different populations"
 *   an unreadable depth yields free = cap        "an unreadable depth frees nothing"
 *   a second cap - occupied in a script          "THE CONTROL: one free-slot site"
 */
describe("#1852: Ready has ONE occupancy reading", () => {
  test("a draft holds a slot: free space counts CARDS, not startable work", () => {
    const occ = readyOccupancy(2, 1, 2);
    expect(occ.free, "the draft occupies a slot a puller can see, so nothing may be promoted").toBe(0);
    expect(occ.undispatchable).toBe(1);
  });

  test("WEDGED is its own verdict — full by cards, empty by work", () => {
    const occ = readyOccupancy(2, 0, 2);
    expect(occ.verdict).toBe("WEDGED");
    expect(
      occ.why,
      "FULL sends the reader to the depth, which is not the thing to change here",
    ).toContain("Clear the lane");
  });

  test("full with SOME startable work is FULL, not WEDGED", () => {
    // The control the row above needs: without it, "returns WEDGED" is
    // satisfied by a reading that calls every full lane wedged.
    expect(readyOccupancy(2, 1, 2).verdict).toBe("FULL");
    expect(readyOccupancy(1, 1, 2).verdict).toBe("ROOM");
  });

  test("an unreadable depth frees nothing and is never a lane state", () => {
    const occ = readyOccupancy(5, 5, null);
    expect(occ.verdict).toBe("UNMEASURED");
    expect(occ.free, "a depth nobody read must not promote; that is the 36-of-46 reading").toBe(0);
    expect(selectReady([item(1, 0)], occ, ENGINE, NO_WORK_NEXT).promote).toEqual([]);
  });

  test("dispatchable above cards is REFUSED, not clamped", () => {
    // A clamp makes the wrong call site look right. The two numbers coming
    // from different populations is the entire defect #1852 closed, so it
    // throws rather than producing a plausible reading.
    expect(() => readyOccupancy(1, 2, 2)).toThrow(/counted over different populations/);
    expect(() => readyOccupancy(-1, 0, 2)).toThrow(/non-negative integers/);
    expect(() => readyOccupancy(1.5, 1, 2)).toThrow(/non-negative integers/);
  });

  test("heldReason sends a WEDGED lane to the cards, not to the depth", () => {
    const wedged = heldReason(readyOccupancy(2, 0, 2));
    expect(wedged).toContain("WEDGED");
    expect(
      wedged,
      "clearing the lane is the fix; telling the reader to raise the depth is the wrong place",
    ).toContain("clearing the lane");
    expect(heldReason(readyOccupancy(2, 2, 2)), "a FULL lane is still just at its depth").toBe(
      "Ready is at its depth",
    );
  });

  test("THE CONTROL: one site computes free slots", () => {
    // Two deciders that agree are behaviourally one, and this module's own
    // header records that happening here before, between `isReady` and
    // `target()`. `selectReady` used to spell `max(0, cap - occupied)`
    // itself, which made it the second site.
    const root = join(import.meta.dir, "..");
    const owner = "lib/board-ready-rule.ts";
    const scanned = sourceFiles(root, ["lib", "scripts", "bin", "gates", "hooks"]);
    expect(scanned, "an empty sweep is not a clean one").toContain(owner);
    const offenders = scanned.filter(f => {
      if (f === owner) return false;
      const code = readFileSync(join(root, f), "utf-8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^[ \t]*\/\/.*$/gm, "");
      return /Math\.max\(\s*0\s*,\s*cap\s*-/.test(code) || /\bcap\s*-\s*(occupied|cards)\b/.test(code);
    });
    expect(
      offenders,
      "these files compute free Ready slots themselves, so a mutation of readyOccupancy " +
        "would leave them holding the case up: " + offenders.join(", "),
    ).toEqual([]);
  });
});

/**
 * #1857 round 1: two renderings of one reading, and they must stay different.
 *
 * `heldReason` answers the PROMOTERS' question — why this eligible issue did
 * not move — and both call it while iterating items they held back. In a
 * `ROOM` reading those items are held because promoting into the free slots
 * reaches the depth, so "Ready is at its depth" is true of them.
 *
 * `scripts/work-status.ts` promotes nothing. It was reusing `heldReason` to
 * explain undispatchable cards, which printed "Ready is at its depth" over a
 * lane holding 2 of a depth of 5 — false, and the wrong instruction, because
 * that lane is fixed by promoting.
 *
 * The collapse is the mutation to watch: a later edit that points one of them
 * at the other, or gives `undispatchableRemedy` a ROOM arm copied from
 * `heldReason`, restores the bug with both functions still present. The ROOM
 * row below is the one that catches it.
 */
describe("#1857: the gate's remedy is not the promoter's", () => {
  const occAt = (cards: number, dispatchable: number, cap: number | null) =>
    readyOccupancy(cards, dispatchable, cap);

  test("ROOM: the gate is sent to promote and the promoter is not", () => {
    const room = occAt(2, 1, 5);
    expect(room.verdict).toBe("ROOM");
    expect(
      undispatchableRemedy(room),
      "two of a depth of five is not at its depth, and saying so sends the reader to the " +
        "one fix that cannot work",
    ).not.toContain("at its depth");
    expect(undispatchableRemedy(room)).toContain("PROMOTING");
    // The other half of the contrast, asserted so a mutant that "fixes"
    // heldReason instead goes red here: the promoter's sentence is CORRECT
    // as it stands and must not be changed to match.
    expect(
      heldReason(room),
      "an item a promoter held back in a ROOM reading is held because the promotion ahead " +
        "of it reaches the depth — this sentence is right for that question",
    ).toContain("at its depth");
    expect(undispatchableRemedy(room)).not.toBe(heldReason(room));
  });

  test("WEDGED: both say clear the lane, because both readers must", () => {
    const wedged = occAt(2, 0, 2);
    expect(wedged.verdict).toBe("WEDGED");
    expect(undispatchableRemedy(wedged)).toContain("clearing the lane is the fix");
    expect(heldReason(wedged)).toContain("clearing the lane is the fix");
  });

  test("FULL and UNMEASURED each get their own sentence", () => {
    const full = occAt(2, 1, 2);
    expect(full.verdict).toBe("FULL");
    expect(undispatchableRemedy(full)).toContain("at its depth of 2");
    expect(undispatchableRemedy(full)).not.toContain("WEDGED");

    const unmeasured = occAt(2, 1, null);
    expect(unmeasured.verdict).toBe("UNMEASURED");
    expect(
      undispatchableRemedy(unmeasured),
      "an unread depth is not a full lane — that is the #1794 defect in miniature",
    ).not.toContain("at its depth");
    expect(undispatchableRemedy(unmeasured)).toContain("could not be read");
  });

  test("every verdict gets a distinct remedy, so none falls through to another's", () => {
    const readings = [occAt(2, 1, 5), occAt(2, 1, 2), occAt(2, 0, 2), occAt(2, 1, null)];
    const verdicts: string[] = readings.map(r => r.verdict);
    // The population is the producer's own, so a fifth verdict cannot be
    // added without this going red.
    const src = readFileSync(join(import.meta.dir, "..", "lib/board-ready-rule.ts"), "utf-8");
    const declared = structuralCut(src, "export type OccupancyVerdict", { endAnchor: ";" })
      .match(/"([A-Z]+)"/g)!
      .map(s => s.replaceAll('"', ""));
    expect([...verdicts].sort()).toEqual([...declared].sort());
    expect(new Set(readings.map(undispatchableRemedy)).size).toBe(readings.length);
  });

  test("the gate calls the gate's renderer, and nothing calls both", () => {
    const code = readFileSync(join(import.meta.dir, "..", "lib/work-status.ts"), "utf-8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^[ \t]*\/\/.*$/gm, "");
    expect(code).toContain("undispatchableRemedy(occ)");
    expect(
      code,
      "this file promotes nothing, so the promoters' sentence is never the right one here",
    ).not.toContain("heldReason(");
  });
});

/**
 * #1962 — a bounded, auditable way to make one issue go next.
 *
 * Covers the label, the bound, and the direction the bound fails in. The
 * label is deliberately NOT in `LABEL_RANK`: top of that map still loses to
 * every milestone, and reaching the top past work that outranks you is the
 * whole request.
 */
describe("#1962: work-this-next is a bounded promotion, not a flag", () => {
  const next = (number: number, phase: number | null, extra: readonly string[] = []): Rankable =>
    item(number, phase, [WORK_NEXT_LABEL, ...extra]);

  test("an honoured card goes first, past a milestone that outranks it", () => {
    // The premise, measured first: WITHOUT the promotion the phase-0 engine
    // card wins, which is what #1853 and #1943 built. If this row were the
    // only one, a rule that promoted nothing and a rule that promoted
    // everything would be told apart by neither.
    const cards = [item(10, 0), next(99, 6)];
    expect(
      [...cards].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number),
      "the premise: unpromoted, the lower phase leads",
    ).toEqual([10, 99]);

    const r = workNextReading(cards, 8, "COMPLETE", WORK_NEXT_LABEL);
    expect(r.status).toBe("HONOURED");
    expect([...cards].sort(readyOrderFor(ENGINE, r.honoured)).map(i => i.number)).toEqual([99, 10]);
  });

  test("the promotion changes ONLY the promoted card's position", () => {
    // The control the issue asks for by name. Everything below the promoted
    // card must hold its relative order, or the lever is moving things
    // nobody labelled.
    const cards = [item(1, 0), item(2, 1), next(3, 9), item(4, null, ["engine"]), item(5, null)];
    const r = workNextReading(cards, 8, "COMPLETE", WORK_NEXT_LABEL);
    expect([...cards].sort(readyOrderFor(ENGINE, r.honoured)).map(i => i.number)).toEqual([
      3, 1, 2, 4, 5,
    ]);
    expect(
      [...cards].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number),
      "the same five, unpromoted — only #3 moves between the two readings",
    ).toEqual([1, 2, 3, 4, 5]);
  });

  test("over the bound NOTHING is promoted, and the refusal names every one", () => {
    const cards = [next(11, null), next(12, null), next(13, null), item(1, 0)];
    const r = workNextReading(cards, 2, "COMPLETE", WORK_NEXT_LABEL);
    expect(r.status).toBe("OVER_BOUND");
    expect(r.honoured.size, "a truncated promotion is a promotion nobody chose").toBe(0);
    for (const n of [11, 12, 13]) expect(r.why, `the refusal does not name #${n}`).toContain(`#${n}`);
    expect(r.why).toContain("2");
    expect(
      [...cards].sort(readyOrderFor(ENGINE, r.honoured)).map(i => i.number),
      "a refused promotion must leave the ordinary order exactly as it was",
    ).toEqual([...cards].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number));
  });

  test("exactly AT the bound is honoured — the boundary, from both sides", () => {
    // A non-carrier in the population, or the MINORITY rule refuses before
    // the depth is ever consulted and this row stops being about the bound.
    const at = [next(11, null), next(12, null), item(500, 0), item(501, 0)];
    expect(workNextReading(at, 2, "COMPLETE", WORK_NEXT_LABEL).status, "a count equal to the depth is inside it").toBe("HONOURED");
    expect(workNextReading([...at, next(13, null)], 2, "COMPLETE", WORK_NEXT_LABEL).status).toBe("OVER_BOUND");
  });

  test("an unreadable depth promotes nothing, and says so as UNMEASURED", () => {
    // `.claude/rules/config-access.md`: a depth that could not be read is not
    // a depth of zero and not a depth of infinity. Distinct from OVER_BOUND,
    // because one is somebody over-labelling and the other is a broken read.
    const r = workNextReading([next(11, null)], null, "COMPLETE", WORK_NEXT_LABEL);
    expect(r.status).toBe("UNMEASURED");
    expect(r.honoured.size).toBe(0);
    expect(r.why).toContain("#11");
    expect(r.why, "an unreadable depth was reported as an over-labelled one").not.toContain("REFUSED");
  });

  test("no label at all is NONE, and it is not the same word as the other three", () => {
    const r = workNextReading([item(1, 0), item(2, null, ["engine"])], 8, "COMPLETE", WORK_NEXT_LABEL);
    expect(r.status).toBe("NONE");
    expect(r.carrying).toEqual([]);
    const statuses = [
      r.status,
      workNextReading([next(1, null), item(9, 0)], 8, "COMPLETE", WORK_NEXT_LABEL).status,
      workNextReading([next(1, null), next(2, null), item(9, 0)], 1, "COMPLETE", WORK_NEXT_LABEL).status,
      workNextReading([next(1, null)], null, "COMPLETE", WORK_NEXT_LABEL).status,
    ];
    expect(new Set(statuses).size, "two of the four readings report the same word").toBe(4);
  });

  test("every reading names every carrier, so the lever is auditable in all four", () => {
    // `carrying` is the audit trail: whatever the verdict, the report can say
    // who asked. A reading that only populated it when it acted would make a
    // refusal invisible to anybody reading the census.
    const cards = [next(11, null), next(12, null)];
    for (const cap of [8, 1, null]) {
      expect(workNextReading(cards, cap, "COMPLETE", WORK_NEXT_LABEL).carrying, `cap ${String(cap)} dropped a carrier`).toEqual([
        11, 12,
      ]);
    }
  });

  test("a SLICE promotes nothing, however small the carrier count", () => {
    // Round 2 of #1971. `scripts/board-ready.ts --closed-issue N` walks only
    // the direct dependents of one close, so a ratio over its candidates is
    // answered about a set nobody picked: ONE carrier of three reads
    // comfortably inside a depth of eight while the repository holds thirty.
    const slice = [next(11, null), item(1, 0), item(2, 0)];
    expect(
      workNextReading(slice, 8, "COMPLETE", WORK_NEXT_LABEL).status,
      "the premise: the SAME input, declared complete, is honoured",
    ).toBe("HONOURED");

    const r = workNextReading(slice, 8, "SLICE", WORK_NEXT_LABEL);
    expect(r.status, "a slice bounded a ratio it has no denominator for").toBe("UNMEASURED");
    expect(r.honoured.size).toBe(0);
    expect(r.carrying, "a refused reading still names who asked").toEqual([11]);
    expect(r.why).toContain("#11");
    expect(r.why, "a slice was reported as an over-labelled population").not.toContain("REFUSED");
  });

  test("with NO carrier it is NONE, whatever the scope and whatever the depth", () => {
    // Round 3 of #1971. A bound exists to answer *are there too many of
    // these*; with none of them the question is unasked, not unanswerable.
    // Below the slice and cap checks this reported UNMEASURED for the
    // ordinary state of a repository where nobody has used the label — and
    // every caller gates its output on `status !== "NONE"`, so each one
    // announced a refused promotion no card had requested.
    const quiet = [item(1, 0), item(2, null, ["engine"])];
    for (const [cap, scope] of [
      [8, "COMPLETE"],
      [null, "COMPLETE"],
      [8, "SLICE"],
      [null, "SLICE"],
    ] as const) {
      const r = workNextReading(quiet, cap, scope, WORK_NEXT_LABEL);
      expect(r.status, `cap ${String(cap)} / ${scope} spoke about a promotion nobody asked for`).toBe(
        "NONE",
      );
      expect(r.honoured.size).toBe(0);
    }
    // The control, one variable apart: the SAME capless slice with a single
    // carrier in it is UNMEASURED, so the row above is about the carriers
    // and not about the scope quietly ceasing to matter.
    expect(workNextReading([...quiet, next(11, null)], null, "SLICE", WORK_NEXT_LABEL).status).toBe("UNMEASURED");
    expect(workNextReading([...quiet, next(11, null)], 8, "SLICE", WORK_NEXT_LABEL).status).toBe("UNMEASURED");
  });

  test("a slice refuses even when the depth is unreadable, naming the slice", () => {
    // Two UNMEASURED causes, and the first must not hide behind the second:
    // a run that is BOTH a slice and capless is still a slice, and telling
    // the operator only about the depth sends them to fix the wrong thing.
    const r = workNextReading([next(11, null), item(1, 0)], null, "SLICE", WORK_NEXT_LABEL);
    expect(r.status).toBe("UNMEASURED");
    expect(r.why, "a capless slice reported only the depth").toContain("slice");
  });

  test("when EVERY candidate carries it the label ranks nothing, whatever the depth", () => {
    // The issue's own sentence, which the cap test alone does not enforce:
    // three carriers against a depth of eight is inside the bound and still
    // orders nothing, because the label IS the population.
    const all = [next(11, null), next(12, null), next(13, null)];
    const r = workNextReading(all, 8, "COMPLETE", WORK_NEXT_LABEL);
    expect(r.status, "a label carried by every candidate ranks nothing and must refuse").toBe(
      "OVER_BOUND",
    );
    expect(r.honoured.size).toBe(0);
    expect(r.why).toContain("all 3");
    // The control, one variable apart: the same three carriers with a single
    // unlabelled card beside them ARE a minority, and are honoured.
    expect(workNextReading([...all, item(500, 0)], 8, "COMPLETE", WORK_NEXT_LABEL).status).toBe("HONOURED");
  });

  test("the bare label places nothing without a reading honouring it", () => {
    // The design, as an assertion rather than a comment: the label is its own
    // tier above PHASE, reached only through `workNextReading`'s bound.
    const asLabel = placementOf(item(9, null, [WORK_NEXT_LABEL]), ENGINE, NO_WORK_NEXT);
    expect(asLabel.tier, "the bare label placed an issue without a reading honouring it").toBe(
      "UNPLACED",
    );
  });

  test("the census counts promotions apart from the tier they came from", () => {
    const cards = [next(11, 6), item(1, 0), item(2, null, ["engine"]), item(3, null)];
    const r = workNextReading(cards, 8, "COMPLETE", WORK_NEXT_LABEL);
    expect(placementCensus(cards, ENGINE, r.honoured)).toEqual({
      next: 1,
      phase: 1,
      unplaced: 2,
    });
    expect(
      placementCensus(cards, ENGINE, NO_WORK_NEXT),
      "unpromoted, the same card must count in the tier it actually belongs to",
    ).toEqual({ next: 0, phase: 2, unplaced: 2 });
  });

  test("the bound is Ready's depth, read from throughput and not typed here", () => {
    // The bound must be the SAME number the lane is judged against, or the
    // lever has a second depth nobody declared. Derived from the live
    // reading, so a change to READY_TOLERANCE_DAYS moves both.
    const cap = readyCap(LIVE);
    expect(cap).not.toBeNull();
    // One unlabelled card in the population, deliberately: with every
    // candidate carrying the label the MINORITY rule refuses first and this
    // row would stop being about the depth at all.
    const cards = [
      ...Array.from({ length: cap! }, (_, i) => next(i + 1, null)),
      item(500, 0),
      item(501, 0),
    ];
    expect(workNextReading(cards, cap, "COMPLETE", WORK_NEXT_LABEL).status).toBe("HONOURED");
    expect(workNextReading([...cards, next(999, null)], cap, "COMPLETE", WORK_NEXT_LABEL).status).toBe("OVER_BOUND");
  });

  test("two honoured cards order by age, and the why says where each would have sat", () => {
    const cards = [next(50, 6), next(10, 0), item(500, 0)];
    const r = workNextReading(cards, 8, "COMPLETE", WORK_NEXT_LABEL);
    expect([...cards].sort(readyOrderFor(ENGINE, r.honoured)).map(i => i.number)).toEqual([
      10, 50, 500,
    ]);
    const why = placementOf(cards[0], ENGINE, r.honoured).why;
    expect(why, "the promotion does not name the lever that caused it").toContain("expedite label");
    expect(why, "the promotion hides where the card would otherwise have sat").toContain("phase 6");
  });
});

/**
 * Covers SC-2735 (SPEC-TO-BOARD-PIPELINE-SPEC.md): the expedite label and the
 * filing-override label are read from project config, and no label that
 * decides Ready or filing is a constant in library code.
 *
 * Breaking it: restore `.filter(i => i.labels.includes("work-this-next"))`
 * in `workNextReading` and the first case goes red — the fixture's own label
 * stops promoting anything. Restore either constant and the third names the
 * file.
 */
describe("SC-2735: the labels that decide Ready and filing come from config", () => {
  const ROOT = join(import.meta.dir, "..");
  const codeOf = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  test("the reading honours the label it is GIVEN, and only that one", () => {
    const cards = [item(10, 0), item(99, 6, [WORK_NEXT_LABEL])];
    expect(workNextReading(cards, 8, "COMPLETE", WORK_NEXT_LABEL).status).toBe("HONOURED");
    // One variable apart: the same cards, the reading handed another name.
    // A library still matching a built-in string would honour #99 here too.
    const other = workNextReading(cards, 8, "COMPLETE", "some-other-label");
    expect(other.status, "a card was promoted by a label the reading was not given").toBe("NONE");
    expect(other.honoured.size).toBe(0);
  });

  test("no configured label promotes nothing, and says what to set", () => {
    const cards = [item(10, 0), item(99, 6, [WORK_NEXT_LABEL]), item(98, 6, ["work-this-next"])];
    const r = workNextReading(cards, 8, "COMPLETE", null);
    expect(r.status, "an unconfigured tree read as one where nobody asked").toBe("UNCONFIGURED");
    expect(r.honoured.size, "an unconfigured tree promoted a card").toBe(0);
    expect(r.why).toContain("board.expediteLabel");
    expect(
      [...cards].sort(readyOrderFor(ENGINE, r.honoured)).map(i => i.number),
      "an unconfigured reading must leave the ordinary order exactly as it was",
    ).toEqual([...cards].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number));
  });

  test("neither label is spelled as a string anywhere in library code", () => {
    // The population is every library and script source, comments stripped,
    // because a comment naming the label is documentation and a string
    // literal is a decision. The control: the configured names ARE the two
    // spellings searched for, so a rename in config cannot empty this scan.
    const expedite = readExpediteLabel(ROOT);
    const override = readFilingOverrideLabel(ROOT);
    expect(expedite, "this repository configures no board.expediteLabel").not.toBeNull();
    expect(override, "this repository configures no board.filingOverrideLabel").not.toBeNull();
    const population = sourceFiles(ROOT, ["lib", "scripts", "hooks", "bin"]);
    expect(population.length, "the sweep read no sources").toBeGreaterThan(50);
    const offenders: string[] = [];
    for (const path of population) {
      const code = codeOf(readFileSync(join(ROOT, path), "utf-8"));
      for (const label of [expedite!, override!]) {
        for (const q of [`"${label}"`, `'${label}'`, `\`${label}\``]) {
          if (code.includes(q)) offenders.push(`${path}: ${q}`);
        }
      }
    }
    expect(offenders, "a label that decides Ready or filing is a constant again — read it from config").toEqual([]);
  });

  test("every script that takes a work-next reading reads the label from config", () => {
    const callers = sourceFiles(ROOT, ["scripts"]).filter(p =>
      codeOf(readFileSync(join(ROOT, p), "utf-8")).includes("workNextReading("),
    );
    expect(callers.sort(), "the scan found no callers — it is measuring nothing").toEqual([
      "scripts/board-mirror.ts",
      "scripts/board-ready.ts",
      "scripts/work-status.ts",
    ]);
    const offenders = callers.filter(
      p => !codeOf(readFileSync(join(ROOT, p), "utf-8")).includes("readExpediteLabel("),
    );
    expect(offenders, "a caller takes a reading without reading board.expediteLabel").toEqual([]);
  });
});

describe("#1962: the promotion reaches the writer, not only the report", () => {
  const ROOT = join(import.meta.dir, "..");
  const codeOf = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  test("selectReady promotes the honoured card past a higher-ranked one", () => {
    // The lever's point. `selectReady` is what WRITES the Ready lane, so a
    // promotion that only moved `work-status`'s list would be a report that
    // disagrees with the board — the exact defect #1795 closed in the other
    // direction.
    const eligible = [item(10, 0), item(99, 6, [WORK_NEXT_LABEL])];
    const occ = readyOccupancy(0, 0, 1);
    expect(occ.free, "the fixture left no slot, so neither arm below writes anything").toBe(1);

    expect(
      selectReady(eligible, occ, ENGINE, NO_WORK_NEXT).promote.map(i => i.number),
      "the premise: unpromoted, the one slot goes to the lower phase",
    ).toEqual([10]);
    expect(
      selectReady(eligible, occ, ENGINE, workNextReading(eligible, 8, "COMPLETE", WORK_NEXT_LABEL).honoured).promote.map(
        i => i.number,
      ),
      "the writer ignored an honoured promotion",
    ).toEqual([99]);
  });

  /**
   * The population guard, the same shape #1943's prefix guard uses.
   *
   * Three scripts order Ready. A fourth that ordered without taking a
   * promotion reading would compile, run, and silently turn the lever off
   * for whichever surface it owns — and a behavioural suite catches only the
   * last site to regress (`.claude/rules/checks-must-be-able-to-fail.md`,
   * *two deciders that agree*, at N sites).
   *
   * Breaking it: pass `NO_WORK_NEXT` at any one of the three call sites and
   * this names that file.
   */
  test("every script that ORDERS takes a work-next reading, and none opts out", () => {
    const ORDERERS = ["readyOrderFor", "selectReady", "splitReadyChanges", "placementCensus"];
    const population = sourceFiles(ROOT, ["scripts"]);
    expect(population.length, "the sweep read no scripts").toBeGreaterThan(10);

    const orderers: string[] = [];
    const offenders: string[] = [];
    for (const path of population) {
      const code = codeOf(readFileSync(join(ROOT, path), "utf-8"));
      if (!ORDERERS.some(fn => code.includes(`${fn}(`))) continue;
      orderers.push(path);
      if (!code.includes("workNextReading(")) offenders.push(`${path}: takes no reading`);
      // **And it must DECLARE its population** (#1971 round 2). The scope is
      // the third argument and the type has only two members, so a caller
      // that passes neither word does not compile — but a caller added later
      // could pass `"SLICE"` everywhere and turn the lever off in silence,
      // and one that passes `"COMPLETE"` from a fan-out is the bug the
      // review found. Both words must appear SOMEWHERE in the three, or the
      // population has collapsed onto one answer.
      if (!/"(COMPLETE|SLICE)"/.test(code)) offenders.push(`${path}: declares no population scope`);
      // `NO_WORK_NEXT` is the honest value for a caller that CANNOT read a
      // depth. None of these three is that caller — every one of them has
      // the cap in scope — so here it is an opt-out, not an absence.
      if (code.includes("NO_WORK_NEXT")) offenders.push(`${path}: opts out with NO_WORK_NEXT`);
    }

    expect(
      orderers.sort(),
      "the scan did not find the scripts that order Ready — it is measuring nothing",
    ).toEqual(["scripts/board-mirror.ts", "scripts/board-ready.ts", "scripts/work-status.ts"]);
    expect(
      offenders,
      `a script that orders Ready without a workNextReading leaves "${WORK_NEXT_LABEL}" ` +
        "inert on whichever surface it owns, with nothing saying so",
    ).toEqual([]);

    // Both scope words are reachable across the three. If every caller
    // settled on one of them the type would still compile and the guard
    // above would still pass, while the distinction it exists for had
    // quietly stopped being made anywhere.
    const scopes = new Set(
      orderers.flatMap(p =>
        [...codeOf(readFileSync(join(ROOT, p), "utf-8")).matchAll(/"(COMPLETE|SLICE)"/g)].map(
          m => m[1],
        ),
      ),
    );
    expect(
      [...scopes].sort(),
      "every ordering script declares the same population scope, so the distinction " +
        "#1971 round 2 added is no longer made by anything",
    ).toEqual(["COMPLETE", "SLICE"]);
  });

  /**
   * #1971 round 2: a reading printed by a run that never took the action.
   *
   * `splitReadyChanges` is called on EVERY `board-mirror` invocation,
   * including a plain `--field Criteria --write` that never passed
   * `--ready`. Logging the work-next verdict inside it announced a refused
   * Ready promotion during a Criteria sync — a true sentence about a thing
   * the run did not attempt, which is the same class as a green check for a
   * review that never ran.
   *
   * Breaking it: move the `console.log(workNext.why)` back inside
   * `splitReadyChanges` and this names the function.
   */
  test("board-mirror returns the work-next reading rather than printing it", () => {
    const code = codeOf(readFileSync(join(ROOT, "scripts/board-mirror.ts"), "utf-8"));
    const split = code.slice(code.indexOf("function splitReadyChanges"));
    const body = split.slice(0, split.indexOf("\nconst USAGE"));
    expect(
      body.length,
      "the slice found no function body, so the assertion below would hold vacuously",
    ).toBeGreaterThan(200);
    expect(body, "splitReadyChanges must not log — it runs when --ready was never passed").not.toContain(
      "workNext.why",
    );
    expect(
      body,
      "the reading has to reach the caller somehow, or gating it on --ready is impossible",
    ).toContain("workNext,");
    // And the caller prints it under the flag, not outside it.
    const readyBlock = code.slice(code.indexOf("if (values.ready) {"));
    expect(readyBlock, "nothing prints the reading under --ready").toContain("workNext.why");
  });

  /**
   * ai-review round 4 of #1971. The reading reached the TEXT branch and not
   * the JSON one, so `board-mirror --json` handed a consumer an ordering
   * without the one field that says whether anything was promoted into it.
   *
   * Asserted on both branches at once rather than on the JSON branch alone:
   * a case naming only the branch that was missing goes green the moment
   * somebody adds the field, and stays green if a later change drops it
   * from the other. The property is that the two renderings of one run
   * agree about whether the reading exists.
   */
  test("both output branches of board-mirror carry the work-next reading", () => {
    const code = codeOf(readFileSync(join(ROOT, "scripts/board-mirror.ts"), "utf-8"));
    const at = code.indexOf("if (values.json) {");
    expect(at, "the --json branch was not found, so everything below holds vacuously").toBeGreaterThan(0);
    const jsonBranch = code.slice(at, code.indexOf("\n  } else {", at));
    expect(
      jsonBranch.length,
      "the slice found no branch body, so the assertions below hold vacuously",
    ).toBeGreaterThan(200);

    const missing = (["status", "carrying", "honoured", "cap", "why"] as const).filter(
      f => !jsonBranch.includes(`workNext.${f}`),
    );
    expect(
      missing,
      "board-mirror --json omits part of the work-next reading its text output prints. A " +
        "consumer parsing the JSON cannot tell a promoted ordering from an unpromoted one, " +
        "and cannot see a REFUSED bound at all",
    ).toEqual([]);

    // `honoured` is a Set. `JSON.stringify(new Set([1]))` is `{}` — present,
    // empty, and indistinguishable from nothing having been promoted. The
    // Silent Default Substitution shape, so the spread is the assertion.
    expect(
      jsonBranch,
      "honoured must be spread into an array before serialising — a Set stringifies to {}",
    ).toContain("[...workNext.honoured]");

    /**
     * Round 5. The first cut of the fix above emitted the reading on EVERY
     * run, and `splitReadyChanges` computes it whether or not `--ready` was
     * passed. With the flag absent `cap` is forced `null`, so a plain
     * `--field Criteria --write --json` sync reported `UNMEASURED` and a
     * `why` saying nothing was promoted — about a promotion nobody asked
     * for. That is round 2's finding, recommitted on the other surface by
     * the fix for round 4.
     *
     * Both branches must gate on the same flag. Asserting presence alone is
     * the weaker check that let this through: it goes green for an
     * unconditional emit, which is the defect.
     */
    expect(
      jsonBranch,
      "the --json branch emits the work-next reading ungated. splitReadyChanges runs even " +
        "when --ready was never passed, so an ungated emit reports UNMEASURED about a Ready " +
        "promotion the run did not attempt — the round-2 finding on the other surface",
    ).toContain("workNext: values.ready");
    // ai-review round 2 of #2006: the SC-2741 fields obey the same gate. A
    // waiting list beside a null focus names issues judged against nothing.
    expect(jsonBranch, "readyOutOfScope must be gated on --ready like readyFocus").toContain(
      "readyOutOfScope: values.ready ?",
    );
  });
});

/**
 * #2037 / #2430: the focus Ready REPORTS, and the placed phases it DRAWS from.
 *
 * Until #2430 (ADR-013 row 8) Ready refilled only from the active milestone,
 * the lowest engine phase with an open issue, and the payload waited until no
 * engine phase had one. ADR-021 decision 1 (Jason, 2026-11-18): phases order
 * work; they do not gate it. Ready now draws from EVERY placed phase that
 * nothing open blocks, the engine still ranks first (`readyOrderFor`), and
 * the active milestone survives only as the focus the reports print and
 * consumer-triage files into.
 *
 * Measured before #2430, 2026-11-18: 31 of 37 open Convergence issues had no
 * blocker anyone wrote, and 0 could start. A label still never places an
 * issue: label-only work enters Ready only through the expedite label.
 */
describe("#2037 / #2430: the reported focus, and the placed phases Ready draws from", () => {
  const open = (...milestones: (string | null)[]) => milestones.map(milestone => ({ milestone }));

  test("#2037: the active milestone is the LOWEST engine phase with an open issue", () => {
    const a = activeMilestone(
      open(`${ENGINE} Phase 7`, `${ENGINE} Phase 6`, `${PAYLOAD} Phase 3`, null),
      ENGINE,
    );
    expect(a.title, "a lower PAYLOAD phase must not become the focus while engine work is open").toBe(
      `${ENGINE} Phase 6`,
    );
    expect(a.why).toContain("Phase 6");
  });

  test("#2037: the payload waits for the car, then becomes the focus", () => {
    const a = activeMilestone(open(`${PAYLOAD} Phase 4`, `${PAYLOAD} Phase 3`, null), ENGINE);
    expect(a.title, "no engine phase has an open issue, so the payload's lowest phase is next").toBe(
      `${PAYLOAD} Phase 3`,
    );
    expect(a.why, "the report must say WHY the payload is the focus").toContain(ENGINE);
  });

  test("#2037: nothing in any phase means no focus — and unplaced work still fills Ready (ADR-035)", () => {
    const a = activeMilestone(open(null, null), ENGINE);
    expect(a.title).toBeNull();
    const scoped = scopedCandidates([item(1, null, ["engine"]), item(2, null)], a, NO_WORK_NEXT);
    expect(scoped.inScope.map(i => i.number), "ADR-035: unplaced work fills an empty focus, as the unplaced tier").toEqual([1, 2]);
    expect(scoped.outOfScope).toEqual([]);
  });

  test("#2037: reopening an issue in a finished phase moves the focus back to it", () => {
    const before = activeMilestone(open(`${ENGINE} Phase 6`), ENGINE);
    const after = activeMilestone(open(`${ENGINE} Phase 6`, `${ENGINE} Phase 2`), ENGINE);
    expect(before.title).toBe(`${ENGINE} Phase 6`);
    expect(after.title, "reopened work is unfinished work in an earlier phase").toBe(`${ENGINE} Phase 2`);
  });

  test("#2430 / ADR-035: every placed phase, unplaced work and honoured expedite cards are in scope; only held-out labels wait", () => {
    const active = activeMilestone(open(`${ENGINE} Phase 6`, `${ENGINE} Phase 7`), ENGINE);
    const cards = [
      item(10, null, ["engine"]),
      item(11, 3, [], PAYLOAD),
      item(12, 6),
      item(13, 7),
      item(14, null, ["zq-expedite-fixture"]),
      item(15, null, [NEEDS_CRITERION_LABEL]),
    ];
    const plain = scopedCandidates(cards, active, NO_WORK_NEXT);
    expect(plain.inScope.map(i => i.number), "placed work and unplaced work are both in scope").toEqual([
      10, 11, 12, 13, 14,
    ]);
    expect(plain.outOfScope.map(i => i.number), "only an unplaced needs-criterion carrier waits").toEqual([15]);
    // The expedite lane, one variable apart: the same cards with #15 honoured.
    const expedited = scopedCandidates(cards, active, new Set([15]));
    expect(expedited.inScope.map(i => i.number), "an honoured expedite card enters from anywhere").toEqual([
      10, 11, 12, 13, 14, 15,
    ]);
  });

  test("#2430: payload work is in scope while engine work is open, and the engine still ranks first", () => {
    const active = activeMilestone(open(`${ENGINE} Phase 6`, `${PAYLOAD} Phase 3`), ENGINE);
    const cards = [item(21, 3, [], PAYLOAD), item(22, 6)];
    const scoped = scopedCandidates(cards, active, NO_WORK_NEXT);
    expect(scoped.inScope.map(i => i.number), "the payload no longer waits for the car").toEqual([21, 22]);
    const ranked = [...scoped.inScope].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number);
    expect(ranked, "phase orders work: engine before payload, whatever the phase numbers").toEqual([22, 21]);
  });

  test("#2430 CONTROL: with no focus at all, a placed card is still in scope", () => {
    const none = activeMilestone(open(null), ENGINE);
    expect(none.title).toBeNull();
    const scoped = scopedCandidates([item(31, 6), item(32, null)], none, NO_WORK_NEXT);
    expect(scoped.inScope.map(i => i.number), "the decision no longer reads the focus").toEqual([31, 32]);
    expect(scoped.outOfScope).toEqual([]);
  });


  test("#2037: a null engine prefix is ONE family, so the lowest phase overall leads", () => {
    const a = activeMilestone(open(`${PAYLOAD} Phase 3`, `${ENGINE} Phase 6`), null);
    expect(a.title).toBe(`${PAYLOAD} Phase 3`);
  });

  test("#2037: the frontier is openFrontier's, not a second decider", () => {
    const src = readFileSync(join(import.meta.dir, "..", "lib", "board-ready-rule.ts"), "utf-8");
    const body = structuralCut(src, "export function activeMilestone(", { endAnchor: "\n}\n" });
    expect(body, "activeMilestone must delegate to openFrontier in lib/board-mirror.ts").toContain(
      "openFrontier(",
    );
    expect(body, "a Math.min here would be a second frontier decider").not.toContain("Math.min");
  });

  test("#2037: no label ranks an issue — LABEL_RANK and the LABEL tier are gone", async () => {
    const rule = (await import("../lib/board-ready-rule")) as Record<string, unknown>;
    expect("LABEL_RANK" in rule, "LABEL_RANK is deleted by ADR-013 decision 8").toBe(false);
    const p = placementOf(item(5, null, ["engine"]), ENGINE, NO_WORK_NEXT);
    expect(p.tier, "a label-only issue is UNPLACED, never a LABEL tier").toBe("UNPLACED");
    expect(placementCensus([item(5, null, ["engine"])], ENGINE, NO_WORK_NEXT)).toEqual({
      next: 0,
      phase: 0,
      unplaced: 1,
    });
  });

  test("#2037: every Ready writer and the report apply the same scope", () => {
    const root = join(import.meta.dir, "..");
    for (const f of ["scripts/board-ready.ts", "scripts/board-mirror.ts", "scripts/work-status.ts"]) {
      const code = readFileSync(join(root, f), "utf-8");
      expect(code, `${f} must compute the focus from the rule module`).toContain("activeMilestone(");
      // work-status reaches the one scope through `readyScopeLines`, which calls `scopedCandidates`.
      const viaScope = f === "scripts/work-status.ts" ? "readyScopeLines(" : "scopedCandidates(";
      expect(code, `${f} must filter candidates through the one scope`).toContain(viaScope);
    }
  });

  test("#2037: adding or removing a milestone, or adding a label, triggers the refill", () => {
    const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "board-ready.yml"), "utf-8");
    const types = /issues:\s*\n\s*types:\s*\[([^\]]*)\]/.exec(yml)?.[1] ?? "";
    expect(types, "the trigger list must be readable, or this row witnesses nothing").not.toBe("");
    // `unlabeled` too — ai-review round 1 of #2006: taking the expedite label
    // OFF must re-check the card it was keeping in Ready.
    for (const t of ["milestoned", "demilestoned", "labeled", "unlabeled"]) {
      expect(types.split(",").map(x => x.trim()), `board-ready must run on issues: ${t}`).toContain(t);
    }
  });

  test("#2037: issues enter by filing, never by transfer — board-intake runs on opened, not transferred", () => {
    // Jason, 2026-11-12, #1752: an issue reaches the board by being filed.
    // `transferred` stays off the trigger by decision, and because GitHub does
    // not say which side receives it — on the source it would add an issue
    // that just LEFT.
    const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "board-intake.yml"), "utf-8");
    const block = /^on:\s*\n\s+issues:\s*\n(?:\s*#.*\n)*\s*types:\s*\[([^\]]*)\]/m.exec(yml)?.[1] ?? "";
    expect(block, "the issues trigger must be readable, or this row witnesses nothing").not.toBe("");
    const types = block.split(",").map(x => x.trim());
    expect(types, "an issue enters by being filed").toContain("opened");
    expect(types, "issues never enter by transfer (#1752)").not.toContain("transferred");
  });
});

/**
 * #2063 / SC-2762: an issue that has not answered the criterion question is
 * never jumped to the top of Ready, and the report counts how many such
 * issues are open and names the oldest of them.
 *
 * `needs-criterion` is put on and taken off by `criterion-label.yml`, from
 * `criterionAnswer`. The expedite label is the one lever that skips the
 * ordinary order; spending it on an issue nobody can say the purpose of
 * promotes exactly the work the board cannot account for.
 */
describe("#2063 / SC-2762: work-this-next refuses an issue labelled needs-criterion", () => {
  const next = (number: number, extra: readonly string[] = []): Rankable =>
    item(number, null, [WORK_NEXT_LABEL, ...extra]);

  test("SC-2762: a carrier labelled needs-criterion is refused by name; the others are honoured", () => {
    const cards = [next(5, [NEEDS_CRITERION_LABEL]), next(6), item(1, 0), item(2, 1)];
    const r = workNextReading(cards, 4, "COMPLETE", WORK_NEXT_LABEL);
    expect(r.status).toBe("HONOURED");
    expect([...r.honoured]).toEqual([6]);
    expect(r.why).toContain("#5");
    expect(r.why).toContain(NEEDS_CRITERION_LABEL);
    expect(needsCriterionRefusal(cards, [5, 6])).toEqual([5]);
  });

  test("SC-2762: when every carrier is refused, nothing is promoted and the status says why", () => {
    // Not NONE: somebody asked. Every caller prints any status but NONE, so a
    // refusal nobody sees would be the silent kind.
    const cards = [next(5, [NEEDS_CRITERION_LABEL]), item(1, 0), item(2, 1)];
    const r = workNextReading(cards, 4, "COMPLETE", WORK_NEXT_LABEL);
    expect(r.status).toBe("REFUSED");
    expect(r.honoured.size).toBe(0);
    expect(r.why).toContain("#5");
  });

  test("a refused carrier does not count against the bound", () => {
    // Two carriers and a depth of one: honouring #6 alone fits, because #5
    // is refused and holds no slot.
    const cards = [next(5, [NEEDS_CRITERION_LABEL]), next(6), item(1, 0), item(2, 1)];
    expect(workNextReading(cards, 1, "COMPLETE", WORK_NEXT_LABEL).status).toBe("HONOURED");
  });

  test("SC-2762: the count of open issues carrying the label, and the oldest of them", () => {
    const line = needsCriterionLine([
      { number: 30, labels: [NEEDS_CRITERION_LABEL], createdAt: "2026-11-10T00:00:00Z" },
      { number: 12, labels: [NEEDS_CRITERION_LABEL], createdAt: "2026-11-01T00:00:00Z" },
      { number: 7, labels: ["engine"], createdAt: "2026-10-01T00:00:00Z" },
    ]);
    expect(line).toContain("2 open issue(s)");
    expect(line).toContain("oldest #12");
    expect(needsCriterionLine([{ number: 7, labels: [], createdAt: "2026-10-01T00:00:00Z" }])).toContain(
      "No open issue",
    );
  });

  test("work-status prints the line", () => {
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "work-status.ts"), "utf-8");
    expect(src).toContain("needsCriterionLine(");
  });

  // ── Review of #2123 ──────────────────────────────────────────────────────

  test("a label every candidate carries ranks nothing, even when one carrier is refused", () => {
    // Both candidates carry the label and #5 is refused. Refusing #5 does not
    // make the label tell #6 apart from anyone, so nothing is promoted.
    const cards = [next(5, [NEEDS_CRITERION_LABEL]), next(6)];
    const r = workNextReading(cards, 4, "COMPLETE", WORK_NEXT_LABEL);
    expect(r.status).toBe("OVER_BOUND");
    expect(r.honoured.size).toBe(0);
  });

  test("a slice whose visible carriers are all refused is UNMEASURED, not a confident REFUSED", () => {
    const cards = [next(5, [NEEDS_CRITERION_LABEL]), item(1, 0)];
    const r = workNextReading(cards, 4, "SLICE", WORK_NEXT_LABEL);
    expect(r.status).toBe("UNMEASURED");
  });

  test("an unread depth with every carrier refused is UNMEASURED, not REFUSED", () => {
    const cards = [next(5, [NEEDS_CRITERION_LABEL]), item(1, 0)];
    expect(workNextReading(cards, null, "COMPLETE", WORK_NEXT_LABEL).status).toBe("UNMEASURED");
  });

  test("an issue with no creation date makes the oldest UNMEASURED, never the oldest", () => {
    const line = needsCriterionLine([
      { number: 12, labels: [NEEDS_CRITERION_LABEL], createdAt: "2026-11-01T00:00:00Z" },
      { number: 40, labels: [NEEDS_CRITERION_LABEL], createdAt: null },
    ]);
    expect(line).toContain("UNMEASURED");
    expect(line).toContain("#40");
    expect(line).not.toContain("oldest #40");
  });
});

/**
 * #2125: `workNextReading` decides from a table, and the table covers every
 * combination of the facts it reads.
 *
 * Re-scoped from PR #2123 at its third review round. The outcome used to be
 * chosen by the ORDER of an if-chain, and each round found one more
 * combination the order got wrong. The table says each row's conditions out
 * loud, and the first case below walks all of them, so a missing or doubled
 * row is named instead of found by the next reviewer.
 */
describe("#2125: the work-next outcome is a table every combination lands on once", () => {
  const combinations = (): WorkNextFacts[] =>
    Array.from({ length: 1 << WORK_NEXT_FACTS.length }, (_, bits) =>
      Object.fromEntries(WORK_NEXT_FACTS.map((k, i) => [k, Boolean(bits & (1 << i))])) as unknown as WorkNextFacts,
    );

  test("each of the 64 combinations of the six facts matches exactly one row", () => {
    const unclaimed: string[] = [];
    const doubled: string[] = [];
    for (const f of combinations()) {
      const rows = workNextRows(f);
      if (rows.length === 0) unclaimed.push(JSON.stringify(f));
      if (rows.length > 1) doubled.push(`${JSON.stringify(f)} -> ${rows.map(r => r.outcome).join(", ")}`);
    }
    expect(unclaimed, "no row decides these").toEqual([]);
    expect(doubled, "more than one row decides these").toEqual([]);
  });

  test("the rows read only the facts the coverage walk varies", () => {
    for (const row of WORK_NEXT_ROWS) {
      for (const k of Object.keys(row.when)) expect(WORK_NEXT_FACTS as readonly string[]).toContain(k);
    }
    expect(WORK_NEXT_FACTS.length).toBe(6);
  });

  test("round 3 of #2123: every candidate carries the label and every carrier is refused", () => {
    // The chain answered REFUSED and promised that naming the criterion would
    // lift the label. It cannot: the label is still on every candidate, so the
    // next reading is OVER_BOUND. Universality is decided first.
    const cards = [
      item(5, null, [WORK_NEXT_LABEL, NEEDS_CRITERION_LABEL]),
      item(6, null, [WORK_NEXT_LABEL, NEEDS_CRITERION_LABEL]),
    ];
    const r = workNextReading(cards, 4, "COMPLETE", WORK_NEXT_LABEL);
    expect(r.status).toBe("OVER_BOUND");
    expect(r.honoured.size).toBe(0);
    expect(r.why).not.toContain("lifts");
    expect(r.why).toContain(NEEDS_CRITERION_LABEL);
  });
});

/**
 * ADR-035 row 1a (ADR-035): Ready draws unplaced work after every placed phase.
 *
 * Mutants this block is written to turn red, each predicted before it was run:
 *   - `inReadyScope` back to "placed only": the fixture's Ready is empty.
 *   - admit only `milestone === null`: #4 and #5 (milestones with no phase) vanish.
 *   - drop the due-date key from the unplaced comparison: #4 ranks by its number.
 *   - drop the status-view label check: #2 enters.
 *   - drop the needs-criterion check: #7 enters.
 */
describe("ADR-035 row 1a: Ready admits unplaced work after every placed phase through its one predicate", () => {
  const FOCUS = "Focus: hooks"; // a milestone with no `Phase N` in its title
  const ACTIVE = activeMilestone([{ milestone: `${ENGINE} Phase 7` }], ENGINE);
  const card = (
    number: number,
    milestone: string | null,
    labels: readonly string[] = [],
    extra: { dueOn?: string | null; unblocks?: number } = {},
  ): Rankable => ({ number, milestone, labels, unblocks: 0, ...extra });
  const rank = (cards: Rankable[], honoured: ReadonlySet<number> = NO_WORK_NEXT) => {
    const { inScope } = scopedCandidates(cards, ACTIVE, honoured);
    return [...inScope].sort(readyOrderFor(ENGINE, honoured)).map(i => i.number);
  };

  // Every placed phase has nothing eligible; seven unplaced cards remain, a subset of ADR-035's row 1a.
  const unplaced = (): Rankable[] => [
    card(1, null, ["p1-ship-next"]),
    card(2, null, [STATUS_VIEW_LABEL]),
    card(3, null),
    card(4, FOCUS, [], { dueOn: "2026-12-20T00:00:00Z" }),
    card(5, "Backlog bucket"),
    card(6, null, ["zq-expedite-fixture"]),
    card(7, null, [NEEDS_CRITERION_LABEL]),
  ];

  test("with every placed phase empty, Ready is drawn from the unplaced cards, not left empty", () => {
    const got = rank(unplaced(), new Set([6]));
    expect(got, "expedited first, the focus milestone next, then by number; the held-out two never enter").toEqual([
      6, 4, 1, 3, 5,
    ]);
  });

  test("a milestone with no phase in its title is unplaced and enters, dated or not", () => {
    const got = rank([card(4, FOCUS, [], { dueOn: "2026-12-20T00:00:00Z" }), card(5, "Backlog bucket")]);
    expect(got).toEqual([4, 5]);
    expect(placementOf(card(4, FOCUS), ENGINE, NO_WORK_NEXT).tier).toBe("UNPLACED");
    expect(placementOf(card(5, "Backlog bucket"), ENGINE, NO_WORK_NEXT).tier).toBe("UNPLACED");
  });

  test("the due date focuses the unplaced tier: a dated focus milestone outranks an older undated card", () => {
    expect(rank([card(1, null), card(9, FOCUS, [], { dueOn: "2026-12-20T00:00:00Z" })])).toEqual([9, 1]);
    // Earliest first among two dated.
    expect(
      rank([
        card(2, "Focus: b", [], { dueOn: "2027-01-10T00:00:00Z" }),
        card(8, "Focus: a", [], { dueOn: "2026-12-05T00:00:00Z" }),
      ]),
    ).toEqual([8, 2]);
  });

  test("an unplaced card that unblocks another ranks ahead of an older one that unblocks nothing", () => {
    expect(rank([card(3, null), card(20, null, [], { unblocks: 2 })])).toEqual([20, 3]);
  });

  test("an eligible placed issue ranks ahead of every unplaced one, however old", () => {
    const got = rank([card(1, null), card(4, FOCUS, [], { dueOn: "2020-01-01T00:00:00Z" }), card(90, `${ENGINE} Phase 7`)]);
    expect(got, "placed work is first even against an unplaced card in the earliest-dated milestone").toEqual([90, 4, 1]);
  });

  test("no other label ranks anything: p1-ship-next sorts by number like an unlabelled card", () => {
    expect(rank([card(3, null), card(5, null, ["p1-ship-next"]), card(2, null, ["p2-this-week"])])).toEqual([2, 3, 5]);
  });

  test("the status-view label and needs-criterion hold an UNPLACED card out; a PLACED carrier is untouched", () => {
    const cards = [
      card(2, null, [STATUS_VIEW_LABEL]),
      card(7, null, [NEEDS_CRITERION_LABEL]),
      card(8, `${ENGINE} Phase 7`, [NEEDS_CRITERION_LABEL]),
    ];
    const scoped = scopedCandidates(cards, ACTIVE, NO_WORK_NEXT);
    expect(scoped.inScope.map(i => i.number), "ADR-035 decision 3 limits the hold to the unplaced tier").toEqual([8]);
    expect(scoped.outOfScope.map(i => i.number)).toEqual([2, 7]);
  });

  test("the unplaced reason says unplaced, and is the census's count", () => {
    const p = placementOf(card(5, "Backlog bucket"), ENGINE, NO_WORK_NEXT);
    expect(p.why).toContain("unplaced");
    expect(p.why, "the old sentence told a reader Ready never draws it").not.toContain("enters Ready only through");
    expect(placementCensus([card(1, null), card(4, FOCUS), card(90, `${ENGINE} Phase 7`)], ENGINE, NO_WORK_NEXT)).toEqual({
      next: 0,
      phase: 1,
      unplaced: 2,
    });
  });

  test("the status-view label's name is declared in exactly one file, and the status view imports it", () => {
    const root = join(import.meta.dir, "..");
    // The literal itself, not only the declaration's spelling: a second file
    // that wrote "status-view" inline or under another name would be a second owner.
    const declaring = sourceFiles(root, ["lib", "scripts"]).filter(f =>
      readFileSync(join(root, f), "utf-8").includes('"status-view"'),
    );
    expect(declaring).toEqual(["lib/board-ready-rule.ts"]);
    const view = readFileSync(join(root, "scripts/status-view.ts"), "utf-8");
    expect(view).toMatch(/import \{[^}]*STATUS_VIEW_LABEL[^}]*\} from "\.\.\/lib\/board-ready-rule"/);
  });
});

describe("#3759: a consumer's board.holdLabels keep a card out of Ready", () => {
  // Two candidates in rank order: #10 carries the hold label, #11 does not.
  const held = item(10, 1, ["ready-for-human"]);
  const startable = item(11, 1);
  const pool = [held, startable];

  test("a hold-labelled candidate is not promoted; the next one is", () => {
    const { kept, held: skipped } = withoutHeldLabels(pool, ["ready-for-human"]);
    expect(skipped).toEqual([{ number: 10, labels: ["ready-for-human"] }]);
    const sel = selectReady(kept, atDepth(1, 2), null, new Set());
    expect(sel.promote.map(c => c.number)).toEqual([11]);
  });

  test("with no holdLabels the same candidate is promoted first", () => {
    const { kept, held: skipped } = withoutHeldLabels(pool, []);
    expect(skipped).toEqual([]);
    const sel = selectReady(kept, atDepth(1, 2), null, new Set());
    expect(sel.promote.map(c => c.number)).toEqual([10]);
  });

  test("the summary counts skips per label and names each issue", () => {
    const pool2 = [held, item(12, 1, ["needs-info"]), item(13, 1, ["needs-info", "ready-for-human"]), startable];
    const { held: skipped } = withoutHeldLabels(pool2, ["ready-for-human", "needs-info"]);
    expect(heldByLabelLines(skipped)).toEqual([
      '  2 eligible issue(s) skipped for carrying hold label "ready-for-human" (board.holdLabels): #10, #13',
      '  2 eligible issue(s) skipped for carrying hold label "needs-info" (board.holdLabels): #12, #13',
    ]);
    expect(heldByLabelLines([])).toEqual([]);
  });

  test("the config reader: absent reads as none, a corrupt value throws", () => {
    expect(holdLabelsIn(null)).toEqual([]);
    expect(holdLabelsIn({ board: {} })).toEqual([]);
    expect(holdLabelsIn({ board: { holdLabels: [" needs-info ", "x"] } })).toEqual(["needs-info", "x"]);
    expect(() => holdLabelsIn({ board: { holdLabels: "needs-info" } })).toThrow(/board\.holdLabels/);
    expect(() => holdLabelsIn({ board: { holdLabels: [3] } })).toThrow(/board\.holdLabels/);
    expect(() => holdLabelsIn({ board: "ready-for-human" })).toThrow(/`board`/);
    expect(() => holdLabelsIn({ board: ["ready-for-human"] })).toThrow(/`board`/);
    expect(() => holdLabelsIn({ board: { holdLabels: ["a", ""] } })).toThrow(/board\.holdLabels/);
  });
});

describe("#3786: this repository's own config names the helm's hold label", () => {
  test("board.holdLabels reads board-reading, helm-hold and needs-run (#3911) from .claude/rungate/config.json", () => {
    const config = JSON.parse(
      readFileSync(join(import.meta.dir, "..", ".claude", "rungate", "config.json"), "utf-8"),
    );
    expect(holdLabelsIn(config)).toEqual(["board-reading", "helm-hold", "needs-run"]);
  });
});

describe("#3759: the writer applies the hold filter before every later step", () => {
  const script = readFileSync(join(import.meta.dir, "..", "scripts", "board-ready.ts"), "utf-8");
  test("eligible is what withoutHeldLabels kept, read from this project's config", () => {
    // #3884: read once into `holdLabelsNow`, which the incumbent demotion shares.
    expect(script).toContain("const holdLabelsNow = readHoldLabels(root);");
    expect(script).toContain("const { kept: afterLabels, held: heldByLabel } = withoutHeldLabels(movers, holdLabelsNow);");
    expect(script).toContain("heldByLabelLines(heldByLabel)");
  });
});

describe("#3759 review: label case, the expedite lane and the second promotion path", () => {
  test("label matching is case-insensitive, as GitHub's is", () => {
    const { held } = withoutHeldLabels([item(20, 1, ["needs-info"])], ["Needs-Info"]);
    expect(held).toEqual([{ number: 20, labels: ["Needs-Info"] }]);
  });

  test("a hold-labelled card that also carries the expedite label is not a candidate to honour", () => {
    const both = item(21, 1, ["work-this-next", "ready-for-human"]);
    const { kept } = withoutHeldLabels([both, item(22, 1)], ["ready-for-human"]);
    const reading = workNextReading(kept, 2, "COMPLETE", "work-this-next");
    expect(reading.honoured.has(21)).toBe(false);
  });

  test("board-mirror --ready drops held promotions on its own path", () => {
    const mirror = readFileSync(join(import.meta.dir, "..", "scripts", "board-mirror.ts"), "utf-8");
    expect(mirror).toContain("c.to !== READY || withoutHeldLabels([c.item], holdLabels).held.length === 0");
  });
});

/** #3847: the refusal names a near-miss declaration; the ranking never reads it. */
describe("#3847: a needs-criterion refusal names a near-miss declaration", () => {
  const carrier = (number: number, nearMiss: string | null): Rankable => ({
    ...item(number, null, [WORK_NEXT_LABEL, NEEDS_CRITERION_LABEL]),
    nearMiss,
  });

  test("a refused carrier with a near miss gets the added line", () => {
    const r = workNextReading([carrier(5, "Serves no criterion"), item(1, 0)], 4, "COMPLETE", WORK_NEXT_LABEL);
    expect(r.status).toBe("REFUSED");
    expect(r.why).toContain('#5: Found "Serves no criterion" — the declaration is "serves no criterion" with single spaces, in any letter case');
  });

  test("with no near miss the text carries no such line", () => {
    const r = workNextReading([carrier(5, null), item(1, 0)], 4, "COMPLETE", WORK_NEXT_LABEL);
    expect(r.why).not.toContain("Found ");
  });

  test("rankableFromRestIssue reads the near miss from the title and body", () => {
    expect(rankableFromRestIssue({ number: 1, title: "x", body: "Serves  no criterion: y", labels: [] }).nearMiss)
      .toBe("Serves  no criterion");
    expect(rankableFromRestIssue({ number: 1, title: "x", body: "Serves No Criterion", labels: [] }).nearMiss).toBeNull();
  });
});

describe("SC-2854 (#3912): Ready's depth has a floor at the lanes' total workers (board.readyFloor)", () => {
  // Throughput of 1 card in 10 days gives readyCap 1: the fleetglass reading.
  const slow = { delivered: 1, days: 10 };
  // 12 cards in 1 day gives floor(12 * 0.5) = 6.
  const fast = { delivered: 12, days: 1 };

  test("throughput depth 1 with floor 4 gives depth 4", () => {
    expect(readyCap(slow)).toBe(1);
    expect(readyDepth(readyCap(slow), 4)).toBe(4);
  });

  test("throughput depth 6 with floor 4 gives 6: the derivation stays above the floor", () => {
    expect(readyCap(fast)).toBe(6);
    expect(readyDepth(readyCap(fast), 4)).toBe(6);
  });

  test("no floor gives today's number, and an unreadable throughput stays unreadable", () => {
    expect(readyDepth(readyCap(slow), null)).toBe(1);
    expect(readyDepth(null, 4)).toBeNull();
  });

  test("the config reader: absent is null, a corrupt value throws naming the key", () => {
    expect(readyFloorIn(null)).toBeNull();
    expect(readyFloorIn({ board: {} })).toBeNull();
    expect(readyFloorIn({ board: { readyFloor: 4 } })).toBe(4);
    expect(() => readyFloorIn({ board: { readyFloor: "4" } })).toThrow(/board\.readyFloor/);
    expect(() => readyFloorIn({ board: { readyFloor: 0 } })).toThrow(/board\.readyFloor/);
    expect(() => readyFloorIn({ board: { readyFloor: 2.5 } })).toThrow(/board\.readyFloor/);
    expect(() => readyFloorIn({ board: "x" })).toThrow(/`board`/);
  });

  test("the unset line names the key, and a set floor prints nothing", () => {
    expect(readyFloorUnsetLine(null)).toMatch(/UNSET: board\.readyFloor/);
    expect(readyFloorUnsetLine(4)).toBeNull();
  });

  test("with floor 4 and 7 eligible Backlog cards, Ready fills to 4", () => {
    const depth = readyDepth(readyCap(slow), 4);
    const occ = readyOccupancy(0, 0, depth);
    expect(occ.free).toBe(4);
    const cards = [1, 2, 3, 4, 5, 6, 7].map(n => item(n, 1));
    const sel = selectReady(cards, occ, null, new Set());
    expect(sel.promote).toHaveLength(4);
  });
});

describe("#3915: rungate's committed config sets the floor to its lanes' total workers", () => {
  test("board.readyFloor in .claude/rungate/config.json is 5 (laptop 2 + nuc01 3)", () => {
    const cfg = JSON.parse(readFileSync(join(import.meta.dir, "..", ".claude", "rungate", "config.json"), "utf-8"));
    expect(readyFloorIn(cfg)).toBe(5);
  });
});

describe("#3912: every Ready depth caller goes through the floor", () => {
  const read = (rel: string) => readFileSync(join(import.meta.dir, "..", rel), "utf-8");

  test("no script or lane-health call uses a bare readyCap(...) as the depth", () => {
    for (const rel of ["scripts/board-ready.ts", "scripts/board-mirror.ts", "scripts/work-status.ts", "lib/board-lane-health.ts"]) {
      const src = read(rel);
      expect(src, `${rel} must call readyDepth`).toMatch(/readyDepth\(/);
      // every `readyCap(` call sits inside a readyDepth(...) argument list (or lane-health's own
      // `byThroughput` binding, which readyDepth then receives): look back over the call's own statement
      const calls = [...src.matchAll(/readyCap\(/g)].length;
      const wrapped = [...src.matchAll(/(?:readyDepth\(|byThroughput =)[^;]*?readyCap\(/g)].length;
      expect(wrapped, `${rel}: ${calls} readyCap( call(s), ${wrapped} inside readyDepth(`).toBe(calls);
    }
  });
});

describe("#4165: a card whose Files section names a DA-owned file is not promoted", () => {
  const FILES_H = "## Files this will change";
  const bodies: Record<number, string> = {
    10: `x\n\n${FILES_H}\n\n- \`SUCCESS.md:61-62\` (Claim 5)\n`,
    11: `x\n\n${FILES_H}\n\n- \`lib/a.ts\`\n`,
    12: `SUCCESS.md is DA-owned.\n\n${FILES_H}\n\n- \`lib/b.ts\`\n`,
  };
  const bodyOf = (n: number) => bodies[n];
  const pool = [item(10, 1), item(11, 1), item(12, 1)];

  test("the first-ranked candidate names SUCCESS.md: the next is promoted and the line names both", () => {
    const { kept, held } = withoutDaOwnedFiles(pool, bodyOf);
    expect(held).toEqual([{ number: 10, files: ["SUCCESS.md"] }]);
    expect(selectReady(kept, atDepth(1, 2), null, new Set()).promote.map(c => c.number)).toEqual([11]);
    expect(heldByDaOwnedLines(held)).toEqual([
      "#10 held out of Ready: its Files this will change names SUCCESS.md, which is DA-owned (#296); the DA writes it, not a lane worker",
    ]);
    expect(heldByDaOwnedLines([])).toEqual([]);
  });

  test("without the filter the same pool promotes #10 first (the case can fail)", () => {
    expect(selectReady(pool, atDepth(1, 2), null, new Set()).promote.map(c => c.number)).toEqual([10]);
  });

  test("a name in prose outside the section, and an unreadable body, keep the card", () => {
    const { kept, held } = withoutDaOwnedFiles([item(12, 1), item(13, 1)], bodyOf);
    expect(held).toEqual([]);
    expect(kept.map(c => c.number)).toEqual([12, 13]);
  });

  test("several files are all named, in the one sentence", () => {
    const two = { 20: `${FILES_H}\n\n- PROJECT-STATE.md\n- \`project-state.json:3\`\n` };
    const { held } = withoutDaOwnedFiles([item(20, 1)], n => two[n as 20]);
    expect(heldByDaOwnedLines(held)[0]).toContain("names project-state.json, PROJECT-STATE.md, which are DA-owned (#296)");
  });

  test("a DA-owned file read from a marked comment holds the card too (filesOf)", () => {
    const filesOf = (n: number) => (n === 11 ? ["lib/a.ts", "SUCCESS.md"] : []);
    const { kept, held } = withoutDaOwnedFiles(pool, bodyOf, filesOf);
    expect(held.map(h => h.number)).toEqual([10, 11]);
    expect(kept.map(c => c.number)).toEqual([12]);
  });

  test("#4193: a card whose only DA-owned file is a bare SUCCESS.md in a trusted marked comment stays out of Ready", () => {
    const empty = `x\n\n${FILES_H}\n\nNot named yet\n`;
    const comment = (body: string) =>
      [{ body, user: { login: "rungate-bot" }, author_association: "OWNER", created_at: "2026-12-09T00:00:00Z" }] as any;
    const comments: Record<number, any> = {
      30: comment("<!-- rungate:files -->\n- SUCCESS.md\n- README.md"),
      31: comment("<!-- rungate:files -->\n- README.md"),
    };
    const filesOf = (n: number) => issueFilesReading(empty, comments[n]).files;
    const { kept, held } = withoutDaOwnedFiles([item(30, 1), item(31, 1)], () => empty, filesOf);
    expect(held).toEqual([{ number: 30, files: ["SUCCESS.md"] }]);
    expect(kept.map(c => c.number)).toEqual([31]);
  });

  test("#4193: board-mirror's naming filter reads the claimed files (marked comment) as well as the body", () => {
    const mirror = readFileSync(join(import.meta.dir, "..", "scripts", "board-mirror.ts"), "utf-8");
    expect(mirror).toContain("daOwnedAmong(fileClaims?.filesOf.get(i.number) ?? [])");
    expect(mirror.match(/daOwnedAmong\(/g)?.length).toBe(1);
  });

  test("selectReady skips a card whose claimed files are DA-owned, and promotes the next", () => {
    const r = selectReady(
      [item(1, 1), item(2, 1)],
      atDepth(1, 2),
      null,
      new Set(),
      { filesOf: new Map([[1, ["SUCCESS.md"]], [2, ["lib/a.ts"]]]), held: new Map() },
    );
    expect(r.promote.map(c => c.number)).toEqual([2]);
    expect(r.skipped).toEqual([{ number: 1, file: "SUCCESS.md", holder: "DA-owned state (#296)" }]);
  });

  test("board-ready applies it beside the hold-label filter, from the body it already read", () => {
    const script = readFileSync(join(import.meta.dir, "..", "scripts", "board-ready.ts"), "utf-8");
    // body AND marked comment, read before workNextReading sees the card
    expect(script).toMatch(/withoutDaOwnedFiles\(\s*afterLabels,\s*n => fileIssueOf\.get\(n\)\?\.body,\s*filesOf,?\s*\)/);
    expect(script.indexOf("readFilesOf(afterLabels")).toBeGreaterThan(-1);
    expect(script.indexOf("readFilesOf(afterLabels")).toBeLessThan(script.indexOf("workNextReading("));
    expect(script).toContain("heldByDaOwnedLines(heldByDaOwned)");
  });
});

describe("#4434: Ready ranks an issue that names an unticked criterion ahead of one that serves none", () => {
  const UNTICKED = new Set(["ZQ-1", "ZQ-2"]);
  const rest = (n: number, body: string, milestone = `${ENGINE} Phase 2`) =>
    rankableReading({ number: n, title: `issue ${n}`, body, milestone: { title: milestone }, labels: [] }, UNTICKED);
  const order = (xs: Rankable[]) => [...xs].sort(readyOrderFor(ENGINE, NO_WORK_NEXT)).map(i => i.number);

  test("rankableFromRestIssue reads true for a named unticked id, false for none and for a ticked one", () => {
    expect(rest(1, "Serves ZQ-1.").servesUnticked).toBe(true);
    expect(rest(2, "Criterion: serves no criterion").servesUnticked).toBe(false);
    expect(rest(3, "Serves ZQ-9, which is ticked.").servesUnticked).toBe(false);
  });

  test("with no unticked set the field is unread (null), never false", () => {
    expect(rankableFromRestIssue({ number: 1, title: "t", body: "ZQ-1" }).servesUnticked).toBeNull();
    expect(rankableReading({ number: 1, title: "t", body: "ZQ-1" }, null).servesUnticked).toBeNull();
  });

  test("in one phase, the issue naming an unticked criterion goes first, though it is newer", () => {
    expect(order([rest(5, "serves no criterion"), rest(9, "Serves ZQ-2.")])).toEqual([9, 5]);
  });

  test("it never crosses a phase: an earlier phase that serves none still goes first", () => {
    expect(order([rest(5, "serves no criterion", `${ENGINE} Phase 1`), rest(9, "Serves ZQ-2.", `${ENGINE} Phase 2`)])).toEqual([5, 9]);
  });

  test("two unread, or two of the same reading, fall through to unblocks and number", () => {
    expect(order([item(8, 2), item(3, 2)])).toEqual([3, 8]);
    expect(order([rest(8, "Serves ZQ-1"), rest(3, "Serves ZQ-2")])).toEqual([3, 8]);
  });

  test("servesCriterionLine counts the ready issues that serve one, and says UNMEASURED when none was read", () => {
    expect(servesCriterionLine([rest(1, "Serves ZQ-1"), rest(2, "serves no criterion"), rest(3, "Serves ZQ-2")])).toContain("2 of 3");
    expect(servesCriterionLine([item(1, 2), item(2, 2)])).toContain("UNMEASURED");
    expect(servesCriterionLine([])).toContain("0 of 0");
  });
});

describe("#4434: work-status hands the specs' unticked ids to the ranking", () => {
  test("workStatusCandidates carries servesUnticked through, and readyLaneOrder orders by it", () => {
    const issues = [
      { number: 5, title: "a", body: "serves no criterion", milestone: { title: `${ENGINE} Phase 2` }, labels: [] },
      { number: 9, title: "b", body: "Serves ZQ-2.", milestone: { title: `${ENGINE} Phase 2` }, labels: [] },
    ];
    const got = workStatusCandidates(issues, [], undefined, new Set(["ZQ-2"])).candidates;
    expect(got.map(r => [r.number, r.servesUnticked])).toEqual([[5, false], [9, true]]);
    expect(readyLaneOrder(issues, ENGINE, NO_WORK_NEXT, new Set(["ZQ-2"])).map(i => i.number)).toEqual([9, 5]);
    expect(readyLaneOrder(issues, ENGINE, NO_WORK_NEXT).map(i => i.number)).toEqual([5, 9]);
  });

  test("the script reads the sweep, passes it to both orderers, and prints the count", () => {
    const code = readFileSync(join(import.meta.dir, "..", "scripts/work-status.ts"), "utf-8");
    expect(code).toContain("specCriteriaIn(ROOT)");
    expect(code).toContain("servesCriterionLine(scope.drawn)");
    expect(code).toMatch(/\.files,\n\s+unticked,\n\);/);
    expect(code).toMatch(/workNext\.honoured,\n\s+unticked,\n\);/);
  });

  test("#4434: board-ready gives its movers and named incumbents servesUnticked, as work-status does", () => {
    const code = readFileSync(join(import.meta.dir, "..", "scripts/board-ready.ts"), "utf8");
    expect(code.match(/servesUnticked: servesUntickedOf\(/g)?.length).toBe(2);
  });
});

describe("#4440: the Ready draw takes issues naming an unticked criterion first and holds the rest back", () => {
  const UNTICKED = new Set(["ZQ-1", "ZQ-2"]);
  const mk = (n: number, body: string, milestone: string | null = `${ENGINE} Phase 2`): Rankable =>
    rankableReading({ number: n, title: `issue ${n}`, body, milestone: milestone === null ? null : { title: milestone }, labels: [] }, UNTICKED);
  const serving = (n: number, m?: string | null) => mk(n, "Serves ZQ-1.", m);
  const none = (n: number, m?: string | null) => mk(n, "Criterion: serves no criterion", m);
  const draw = (xs: Rankable[], free: number, honoured: ReadonlySet<number> = NO_WORK_NEXT) =>
    selectReady(xs, atDepth(0, free), ENGINE, honoured);

  test("a slot left over after the serving issues is not given to one that serves none", () => {
    const got = draw([none(1), serving(2), none(3), serving(4)], 4);
    expect(got.promote.map(i => i.number)).toEqual([2, 4]);
    expect(got.heldNoCriterion).toEqual([1, 3]);
    expect(got.serving).toBe(2);
    expect(got.others).toBe(2);
  });

  test("with no serving issue in the milestone the others are taken, as before", () => {
    const got = draw([none(1), none(3)], 4);
    expect(got.promote.map(i => i.number)).toEqual([1, 3]);
    expect(got.heldNoCriterion).toEqual([]);
  });

  test("a serving issue held back by a file claim is not 'left': the others are still taken", () => {
    const claims = { filesOf: new Map([[2, ["a.ts"]]]), held: new Map([["a.ts", "#99"]]) };
    const got = selectReady([serving(2), none(1)], atDepth(0, 3), ENGINE, NO_WORK_NEXT, claims);
    expect(got.promote.map(i => i.number)).toEqual([1]);
    expect(got.heldNoCriterion).toEqual([]);
  });

  test("the hold is per milestone: another milestone's serving issue does not hold this one's others", () => {
    const got = draw([serving(2, `${ENGINE} Phase 1`), none(1, `${ENGINE} Phase 2`)], 3);
    expect(got.promote.map(i => i.number).sort()).toEqual([1, 2]);
  });

  test("an unread issue (null) is never held, and an honoured serving card does not hold the others", () => {
    const unread = rankableReading({ number: 5, title: "t", body: "ZQ-1", milestone: { title: `${ENGINE} Phase 2` }, labels: [] }, null);
    const got = draw([serving(2), unread, none(1)], 3);
    expect(got.promote.map(i => i.number).sort()).toEqual([2, 5]);
    expect(got.unread).toBe(1);
    const exp = draw([serving(2), none(1)], 3, new Set([2]));
    expect(exp.promote.map(i => i.number).sort()).toEqual([1, 2]);
    expect(exp.heldNoCriterion).toEqual([]);
  });

  test("milestone-less issues never hold or are held: there is no milestone to share", () => {
    const got = draw([serving(2, null), none(1, null)], 3);
    expect(got.promote.map(i => i.number).sort()).toEqual([1, 2]);
    expect(got.heldNoCriterion).toEqual([]);
  });

  test("a caller that read no specs changes nothing", () => {
    const got = draw([item(1, 2), item(2, 2)], 2);
    expect(got.promote.map(i => i.number)).toEqual([1, 2]);
    expect(got.serving).toBe(0);
  });

  test("board-ready prints the split and does not call a criterion-held issue depth-held", () => {
    const br = readFileSync(join(import.meta.dir, "..", "scripts/board-ready.ts"), "utf8");
    expect(br).toContain("drawServesLine(");
    expect(br).toContain("selection.heldNoCriterion");
    expect(drawServesLine({ serving: 2, others: 1, unread: 0, heldNoCriterion: [7] })).toContain("2 name an unticked criterion");
    expect(drawServesLine({ serving: 2, others: 1, unread: 0, heldNoCriterion: [7] })).toContain("#7");
    expect(drawServesLine({ serving: 0, others: 0, unread: 3, heldNoCriterion: [] })).toContain("UNMEASURED");
  });
});
