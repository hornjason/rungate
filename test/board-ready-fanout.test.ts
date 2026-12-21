/**
 * When a blocker closes, what the issues it was blocking should become.
 *
 * #1744. Ready is reachable today only by someone running `board-mirror
 * --ready --write` by hand, which is Claim 7's third falsification verbatim:
 * *a board state reachable only by someone running a command by hand*.
 *
 * ## The thing this must not do
 *
 * **Decide readiness.** `isReady` in `lib/board-mirror.ts` already does, and
 * it carries the phase-frontier rule that stopped the lane holding 36 of 46
 * open issues. A second decider here would agree with it on every input
 * anybody tests, so no behavioural case could tell which of the two was live,
 * and a mutation of either would leave the other holding the case up
 * (`.claude/rules/checks-must-be-able-to-fail.md`). BR-7 asserts the
 * agreement across a generated grid rather than trusting the import.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NEEDS_CRITERION_LABEL, isReady, isUnblocked } from "../lib/board-mirror";
import {
  actorMayWrite,
  WRITING_PERMISSIONS,
  fanoutDecisions,
  refusalSummary,
  heldInReadyCount,
  incumbentDecisions,
  mergeCandidateSources,
  readBoardCredential,
  truncatedReadings,
  whyNotReady,
  type Dependent,
  type Incumbent,
} from "../lib/board-ready-fanout";
import { laneFor } from "../lib/board-flow";
import { STATUS_VIEW_LABEL, activeMilestone } from "../lib/board-ready-rule";
import { readBoardInputs, readExpediteLabel } from "../lib/config-readers";
import { resolveApiBase } from "../lib/github-api-base";
import { structuralCut } from "../lib/source-slice";
import { actionRef } from "../lib/workflow-actions";
import { mergeManagedWorkflow } from "../lib/scaffold/managed-workflow";
import { resolveManagedWrite } from "../lib/scaffold/steps";
import { CLI_COMMANDS } from "../lib/cli-commands";
import {
  BOARD_READY_COMMAND,
  BOARD_READY_CONCURRENCY_GROUP,
  BOARD_READY_GATE_JOB,
  BOARD_READY_JOB,
  NO_BOARD_REFUSAL,
  buildBoardReadyGateScript,
  buildBoardReadyScript,
  buildBoardReadyWorkflow,
} from "../lib/scaffold/board-ready-workflow";
import {
  startFakeGitHub,
  type FakeComment,
  type FakeGitHub,
  type FakeItem,
  type FakePlan,
} from "./helpers/fake-github";
import { FILES_MARKER } from "../lib/issue-file-overlap";

const ROOT = join(import.meta.dir, "..");

const dep = (over: Partial<Dependent> = {}): Dependent => ({
  number: 1,
  state: "OPEN",
  milestone: "Zqengine Phase 3",
  labels: [],
  blockedByOpen: 0,
  assignees: 0,
  onBoard: true,
  boardStatus: "Backlog",
  ...over,
});

/**
 * #1929: Ready's entry condition applied to the cards already in it.
 *
 * Promotion is one-way with respect to blockers. Measured 2026-11-09 on
 * #1495: promoted into Ready at 00:41:41Z, `blocked_by_added` for the still
 * open #1571 at 02:01:08Z, and nothing re-checked it — `blocked_by_added`
 * reaches the REST timeline and emits no webhook, so no trigger can be added.
 * The route that needs no new event is this one: `whyNotReady` applied to the
 * lane's current occupants on the walk that already counts them.
 */
const inc = (over: Partial<Incumbent> = {}): Incumbent => ({
  number: 1,
  typename: "Issue",
  state: "OPEN",
  boardStatus: "Ready",
  blockedByOpen: 0,
  milestone: "Zqengine Phase 3",
  labels: [],
  ...over,
});

/** The focus every #1929 case sits inside, so those cases test blockers alone. */
const SCOPE = {
  active: activeMilestone([{ milestone: "Zqengine Phase 3" }], "Zqengine"),
  expediteLabel: "zq-expedite-fixture",
  holdLabels: [] as string[],
};

describe("#1929: a card already in Ready is held to Ready's entry condition", () => {
  // The pair, and it is a pair on purpose: one input, one field moved. A fix
  // that demoted everything would pass the first of these and fail the second.
  test("BR-61: an open issue in Ready with a live blocker is demoted", () => {
    const [d] = incumbentDecisions([inc({ number: 1495, blockedByOpen: 1 })], "Ready", SCOPE);
    expect(d.demote).toBe(true);
    if (d.demote) expect(d.why).toContain("blocker");
  });

  test("BR-62: the SAME issue with that blocker closed is left alone", () => {
    const [d] = incumbentDecisions([inc({ number: 1495, blockedByOpen: 0 })], "Ready", SCOPE);
    expect(d.demote).toBe(false);
  });

  // The negative control on the LANE. This rule is about Ready's entry
  // condition and nothing else: an issue somebody is actively working on is
  // allowed to have an open blocker, and a rule that reached In progress
  // would yank cards out from under whoever claimed them.
  test("BR-63: a blocked card in another lane is not touched", () => {
    const out = incumbentDecisions(
      [inc({ number: 7, boardStatus: "In progress", blockedByOpen: 2 })], "Ready", SCOPE);
    expect(out.filter(d => d.demote)).toEqual([]);
  });

  // UNMEASURED never moves, the same way `fanoutDecisions` refuses it on the
  // way in. `?? 0` here would read a token that cannot see dependencies as
  // "nothing is blocking it" and leave the lane exactly as wrong as it is now.
  test("BR-64: an unreadable blocker count is UNMEASURED and does not move", () => {
    const [d] = incumbentDecisions([inc({ blockedByOpen: null })], "Ready", SCOPE);
    expect(d.demote).toBe(false);
    if (!d.demote) expect(d.why).toContain("UNMEASURED");
  });

  // A pull request parked in Ready holds a slot — `holdsReadySlot` counts it —
  // and has no dependency reading at all. Demoting one would be this rule
  // acting on a `blockedByOpen` nobody computed.
  test("BR-65: a pull request in Ready is never demoted", () => {
    const out = incumbentDecisions(
      [inc({ typename: "PullRequest", state: "OPEN", blockedByOpen: null })], "Ready", SCOPE);
    expect(out.filter(d => d.demote)).toEqual([]);
  });

  // The lane a demoted card returns to is `laneFor`'s answer, not a literal
  // spelled here. Two deciders answering "where does something going backwards
  // go" would agree on every input anybody tests and a mutation of either
  // would leave the other holding the case up.
  test("BR-66: the destination lane comes from laneFor, not from a literal", () => {
    const [d] = incumbentDecisions([inc({ blockedByOpen: 1 })], "Ready", SCOPE);
    const backwards = laneFor({ kind: "issue_blocked_in_ready" });
    expect(backwards.lane, "laneFor must have a case for this event kind").not.toBeNull();
    expect(d.demote).toBe(true);
    if (d.demote) expect(d.to).toBe(backwards.lane!);
  });

  // ── #3884: a Ready card carrying a `board.holdLabels` label leaves Ready ──
  //
  // `withoutHeldLabels` keeps a held issue from being PROMOTED; this is the
  // half that removes one already in Ready. asaCommandCenter #625 and #1015
  // sat there ~36 h and the lane read STARVED.
  const HELD = { ...SCOPE, holdLabels: ["needs-info"] };

  test("#3884: a Ready card carrying a hold label is demoted, and the reason names the label", () => {
    const [d] = incumbentDecisions([inc({ number: 625, labels: ["needs-info"] })], "Ready", HELD);
    expect(d.demote).toBe(true);
    if (d.demote) {
      expect(d.why).toBe("carries hold label needs-info");
      expect(d.to).toBe(laneFor({ kind: "issue_blocked_in_ready" }).lane!);
    }
  });

  test("#3884: the label match is case-insensitive, as withoutHeldLabels is", () => {
    const [d] = incumbentDecisions([inc({ labels: ["Needs-Info"] })], "Ready", HELD);
    expect(d.demote).toBe(true);
  });

  test("#3884: the SAME card without the label stays, and with no hold labels configured nothing moves", () => {
    const [clean] = incumbentDecisions([inc({ labels: ["bug"] })], "Ready", HELD);
    expect(clean.demote).toBe(false);
    const [unconfigured] = incumbentDecisions([inc({ labels: ["needs-info"] })], "Ready", SCOPE);
    expect(unconfigured.demote).toBe(false);
  });

  test("#3884: a held card is demoted even when it is also expedited, and when it has no blockers reading", () => {
    // The expedite label exempts a card from the FOCUS, never from a hold.
    const [expedited] = incumbentDecisions(
      [inc({ labels: ["needs-info", "zq-expedite-fixture"] })], "Ready", HELD);
    expect(expedited.demote).toBe(true);
    // A hold is on the labels alone: an unreadable blocker count does not keep it.
    const [unmeasured] = incumbentDecisions(
      [inc({ labels: ["needs-info"], blockedByOpen: null })], "Ready", HELD);
    expect(unmeasured.demote).toBe(true);
  });

  test("#3884: a held card outside Ready, or a pull request, is not touched", () => {
    const out = incumbentDecisions(
      [
        inc({ number: 1, boardStatus: "In progress", labels: ["needs-info"] }),
        inc({ number: 2, typename: "PullRequest", labels: ["needs-info"] }),
        inc({ number: 3, state: "CLOSED", labels: ["needs-info"] }),
      ],
      "Ready",
      HELD,
    );
    expect(out.filter(d => d.demote)).toEqual([]);
  });

  test("#3884: main() passes the configured hold labels to incumbentDecisions and frees their slots before promoting", () => {
    const code = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8")
      .split("\n")
      .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    expect(code, "holdLabelsNow must be read from readHoldLabels(root)").toMatch(
      /const holdLabelsNow = readHoldLabels\(root\);/);
    expect(
      code,
      "the incumbent call must carry the consumer's hold labels, or a held card stays in Ready",
    ).toMatch(/incumbentDecisions\(readyIncumbents, READY_COLUMN, \{[^}]*holdLabels: holdLabelsNow[^}]*\}\)/);
    expect(
      code,
      "occupancy must be read net of the held cards this run demotes, or the next eligible card " +
        "waits a run for a slot that is already free",
    ).toMatch(/readyOccupancy\(occupied - heldInReady, dispatchable - heldInReady, cap\)/);
    expect(code).toMatch(/const heldInReady = heldInReadyCount\(readyIncumbents, READY_COLUMN, holdLabelsNow\);/);
  });

  test("#3884: a Ready card of another repository never takes the --repo issue's labels that share its number", () => {
    const code = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8")
      .split("\n")
      .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    expect(code, "the board query must select the card's repository").toMatch(
      /on Issue\{number state repository\{nameWithOwner\}/);
    expect(code).toMatch(/foreignReady\.add\(n\.content\.number\)/);
    expect(
      code,
      "a foreign card's labels must be [] rather than labelsOf's entry for the same bare number",
    ).toMatch(/labels: foreignReady\.has\(num\) \? \[\] : \(labelsOf\.get\(num\) \?\? \[\]\)/);
    expect(code, "a foreign Ready card's unread labels must be reported UNMEASURED, not read as clean").toMatch(
      /foreignReady\.size > 0 && readHoldLabels\(root\)\.length > 0/);
  });

  test("#3884: heldInReadyCount counts exactly the cards incumbentDecisions demotes for a hold label", () => {
    const cards = [
      inc({ number: 1, labels: ["needs-info"] }),
      inc({ number: 2, labels: ["NEEDS-INFO", "bug"] }),
      inc({ number: 3, labels: ["bug"] }),
      inc({ number: 4, boardStatus: "In progress", labels: ["needs-info"] }),
      inc({ number: 5, typename: "PullRequest", labels: ["needs-info"] }),
      inc({ number: 6, state: "CLOSED", labels: ["needs-info"] }),
      inc({ number: 7, labels: ["needs-info"], blockedByOpen: null }),
    ];
    const byDecision = incumbentDecisions(cards, "Ready", HELD)
      .filter(d => d.demote && d.why.startsWith("carries hold label")).length;
    expect(heldInReadyCount(cards, "Ready", HELD.holdLabels)).toBe(3);
    expect(heldInReadyCount(cards, "Ready", HELD.holdLabels)).toBe(byDecision);
    expect(heldInReadyCount(cards, "Ready", [])).toBe(0);
  });

  // The reason text is `whyNotReady`'s, for the same single-decider reason —
  // and this asserts the WORDS agree, not merely that both are non-empty.
  // ── The WIRING, because the four cases above are a pure function ────────
  //
  // ai-review round 1 was right and this is the finding that mattered:
  // deleting the `incumbentDecisions` call, the gather, or the write loop
  // from `main()` left all 150 tests green, because every case above
  // exercises the decider directly. The board would have regressed to the
  // exact one-way promotion #1929 exists to fix with CI green throughout.
  //
  // Source-census, the same instrument BR-27, BR-33 and BR-40 already use
  // on this file: `main()` needs a live endpoint, and a mock deep enough to
  // reach these call sites would assert against its own fixture.
  const readyScript = (): string => {
    const src = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8");
    // Comments stripped, or every assertion below can be satisfied by the
    // prose that explains it — the vacuous shape in
    // `.claude/rules/checks-must-be-able-to-fail.md`.
    return src
      .split("\n")
      .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
  };

  // Every region below is cut to a CONSTRUCT, never to a character count.
  // The first spelling of these four used `slice(at, at + 120)` and
  // `slice(push - 200, push)`, and `test/no-fixed-window-slices.test.ts`
  // reddened in CI naming #664: a window sized by eye reads the wrong region
  // the moment the code around it grows, and a guard reading the wrong
  // region is green for free. There is no exemption list.
  test("BR-68: main() calls incumbentDecisions, and acts on what it returns", () => {
    const code = readyScript();
    // One regex over the whole file, so there is no region to size at all.
    // Called and DISCARDED is the same as not called, which is why the
    // filter is part of the pattern rather than a second search.
    expect(
      code,
      "main() must call incumbentDecisions with the gathered incumbents AND filter the " +
        "result to the cards that demote — a call whose result is dropped leaves the " +
        "decider dead and Ready still offering blocked work",
    ).toMatch(
      /const demoting = incumbentDecisions\(readyIncumbents, READY_COLUMN, \{[^}]*active,[^}]*\}\)\s*\.filter\(\s*d\s*=>\s*d\.demote\s*\)/,
    );
  });

  test("BR-69: the gather is behind `holds`, so the in-flight card is exempt", () => {
    const code = readyScript();
    expect(code, "nothing gathers the lane's incumbents").toContain("readyIncumbents.push(");
    // **Cut the guard's own block and look inside it.** `holdsReadySlot`
    // returns false for exactly the card this run's event is moving out of
    // Ready (#1905); gathering on a bare `status === READY_COLUMN` would
    // demote it to Backlog while `board-flow` writes In progress for it in a
    // racing run. Two writers, one card, last writer wins.
    const guarded = structuralCut(code, "if (holds && n.content?.number !== undefined) {", {
      balanced: "{",
    });
    expect(
      guarded,
      "the incumbent gather must sit inside the `holds` guard, the same predicate the cap " +
        "uses, or the card mid-transition out of Ready is demoted on top of the move in flight",
    ).toContain("readyIncumbents.push(");
  });

  test("BR-70: the demotions are written, and before the promotions", () => {
    const code = readyScript();
    const loop = code.search(/for\s*\(\s*const dec of demoting\s*\)/);
    expect(
      loop,
      "the demotion decisions are computed and never written — the lane stays wrong while " +
        "the job reports success",
    ).toBeGreaterThan(-1);
    const promote = code.search(/for\s*\(\s*const dec of moving\s*\)/);
    expect(promote, "the promotion loop is gone — this census is measuring nothing").toBeGreaterThan(-1);
    // A demotion frees a slot. Writing promotions first computes them
    // against an occupancy this run is about to reduce, which under-promotes
    // — conservative. The reverse would write into a lane about to empty.
    expect(
      loop < promote,
      "demotions must be written before promotions, or a promotion lands against an " +
        "occupancy the same run is about to change",
    ).toBe(true);
    // The write itself, cut to the loop's own body: a loop that logs and
    // mutates nothing satisfies every assertion above.
    expect(
      structuralCut(code, "for (const dec of demoting) {", { balanced: "{" }),
      "the demotion loop must perform the field mutation, not only log it",
    ).toContain("updateProjectV2ItemFieldValue");
  });

  test("BR-71: no-candidates returns before the incumbent walk no longer", () => {
    const code = readyScript();
    expect(code, "the occupancy walk is gone — this census measures nothing").toContain(
      "BOARD_PAGE_QUERY, { p: project, c: null }",
    );
    // `--closed-issue N --write` where #N was blocking nothing used to exit
    // here, skipping the walk that gathers incumbents entirely. The
    // production workflow always passes `--top-up` and never reaches that
    // combination, which is why it would not have been noticed.
    const branch = structuralCut(code, "if (candidates.length === 0) {", { balanced: "{" });
    expect(
      branch,
      "the no-candidates branch must not return before the incumbent walk: nothing to " +
        "PROMOTE is not nothing to do, and a card in Ready that acquired a blocker is " +
        "still being offered as startable",
    ).not.toMatch(/\breturn 0;/);
  });

  test("BR-67: the demotion reason is whyNotReady's, not a second wording", () => {
    const [d] = incumbentDecisions([inc({ blockedByOpen: 3 })], "Ready", SCOPE);
    expect(d.demote).toBe(true);
    if (d.demote) {
      expect(d.why).toContain(
        whyNotReady(dep({ state: "OPEN", blockedByOpen: 3, assignees: 0 })),
      );
    }
  });
});

describe("BR-1..BR-6: the fan-out from one closed blocker", () => {
  // The case in the issue, exactly: two dependents, one of which has a second
  // open blocker. The first moves; the second does not.
  test("BR-1: a freed dependent moves, one still blocked does not", () => {
    const out = fanoutDecisions([dep({ number: 10 }), dep({ number: 11, blockedByOpen: 1 })], "Ready");
    expect(out.filter(d => d.move).map(d => d.number)).toEqual([10]);
    const held = out.find(d => d.number === 11)!;
    expect(held.move).toBe(false);
    if (!held.move) expect(held.why).toContain("blocker");
  });

  // Membership is board-mirror's job. An Action that ADDS items would make
  // the board's contents depend on which issues happened to close, which is
  // a different and much larger claim than the one #1744 makes.
  test("BR-2: an issue that is not on the board is left alone, not added", () => {
    const [d] = fanoutDecisions([dep({ onBoard: false, boardStatus: null })], "Ready");
    expect(d.move).toBe(false);
    if (!d.move) expect(d.why).toContain("not on the board");
  });

  // Idempotence. The trigger is `issues: [closed]`, and a close can be
  // delivered more than once; a second delivery must write nothing.
  test("BR-3: an issue already in Ready is not rewritten", () => {
    const [d] = fanoutDecisions([dep({ boardStatus: "Ready" })], "Ready");
    expect(d.move).toBe(false);
    if (!d.move) expect(d.why).toContain("already");
  });

  // **Inverted on 2026-11-05 with the phase gate.** This read "a later
  // phase is unblocked and still not Ready" and asserted false. Phase is
  // ordering now, not eligibility, so the same dependent must move — and
  // the case stays, inverted, because deleting it would let the gate come
  // back without a single test objecting.
  test("BR-4: a later phase is unblocked and therefore Ready", () => {
    const [d] = fanoutDecisions([dep({ milestone: "Zqengine Phase 7" })], "Ready");
    expect(d.move, "phase orders the lane; it does not gate entry to it").toBe(true);
  });

  test("BR-4b: a dependent in NO phase is Ready too", () => {
    const [d] = fanoutDecisions([dep({ milestone: null })], "Ready");
    expect(d.move, "an unphased issue was refused by the gate and is now merely ranked last").toBe(
      true,
    );
  });

  test("BR-5: an assigned dependent is somebody's, not Ready", () => {
    expect(fanoutDecisions([dep({ assignees: 1 })], "Ready")[0].move).toBe(false);
  });

  // The blocker that closed is itself a dependent of nothing; but a dependent
  // that closed in the same window must not be moved into Ready.
  test("BR-6: a CLOSED dependent is never moved", () => {
    expect(fanoutDecisions([dep({ state: "CLOSED" })], "Ready")[0].move).toBe(false);
  });
});

describe("BR-17..BR-20: UNMEASURED never moves, and the reads do not truncate", () => {
  // `issueDependenciesSummary` is absent on a response the token was not
  // scoped for. `?? 0` read that as "nothing is blocking it" and moved a
  // genuinely blocked issue to Ready — the fail-open shape, in the one place
  // where it writes to the board.
  test("BR-17: an unreadable blocker count does not move the issue", () => {
    const [d] = fanoutDecisions([dep({ blockedByOpen: null })], "Ready");
    expect(d.move).toBe(false);
    if (!d.move) expect(d.why).toContain("UNMEASURED");
  });

  // The positive control: the same issue with a READ count of zero does
  // move, so BR-17 is not green because nothing ever moves.
  test("BR-18: a measured zero is not the same reading, and does move", () => {
    expect(fanoutDecisions([dep({ blockedByOpen: 0 })], "Ready")[0].move).toBe(true);
  });

  /**
   * Three board states, and `boardStatus: string | null` could only spell two.
   *
   * GraphQL returns a `ProjectV2ItemFieldSingleSelectValue` node only for a
   * field that already HAS a value. An item added to the project whose Status
   * was never set returns no such node, so `statusValue?.name ?? null` gave
   * exactly the `null` that "this issue is not on the board at all" gives —
   * and the reason printed for it was "not on the board", which is false.
   *
   * The cost is not a wrong move; neither state moves. It is that the log
   * sends the reader to `board-mirror` to add an item that is already there,
   * and the real obstacle — no Status value, therefore no field id to write
   * through — is never named. `onBoard` is the axis that separates them.
   */
  test("BR-28: on the board with no Status is not the same reading as absent from it", () => {
    // #3367: the first half of this row said both refused. The on-board, no-Status
    // card now counts as Backlog (BOARD-FLOW-SPEC: a new card is Backlog) and
    // moves under the same blocker and assignee rules as any Backlog card; the
    // absent-from-board card still refuses, naming the board.
    const [absent] = fanoutDecisions([dep({ onBoard: false, boardStatus: null })], "Ready");
    const [unset] = fanoutDecisions([dep({ onBoard: true, boardStatus: null })], "Ready");
    expect(absent.move).toBe(false);
    if (absent.move) throw new Error("unreachable — absent from the board is a refusal");
    expect(absent.why).toContain("not on the board");
    expect(
      unset.move,
      "an on-board card with no Status value is Backlog, and the write resolves the Status " +
        "field id from the project (BR-34..BR-36), so nothing is left to refuse it",
    ).toBe(true);
  });

  // #3367. The on-board, no-Status card obeys every rule a Backlog card does:
  // it moves only when unblocked and unassigned, and an unreadable count is
  // still UNMEASURED. Without these rows the fix could be "move every null".
  test("BR-28b: a no-Status card is held by the same blocker and assignee rules as Backlog", () => {
    const unset = (over: Partial<Dependent>) => dep({ onBoard: true, boardStatus: null, ...over });
    for (const [label, over] of [
      ["an open blocker", { blockedByOpen: 1 }],
      ["an assignee", { assignees: 1 }],
      ["an unreadable blocker count", { blockedByOpen: null }],
      ["an unreadable assignee count", { assignees: null }],
      ["a closed issue", { state: "CLOSED" }],
    ] as const) {
      const [d] = fanoutDecisions([unset(over)], "Ready");
      expect(d.move, `a no-Status card with ${label} must not move`).toBe(false);
      const [backlog] = fanoutDecisions([dep(over)], "Ready");
      expect(d, `${label}: the no-Status reading must equal the Backlog reading`).toEqual(backlog);
    }
  });

  // #3367, requirement 2: "0 eligible" from a non-empty pool says why.
  test("BR-28c: refusalSummary counts refused candidates by reason, numbers collapsed", () => {
    const decisions = fanoutDecisions(
      [
        dep({ number: 1, blockedByOpen: 1 }),
        dep({ number: 2, blockedByOpen: 3 }),
        dep({ number: 3, onBoard: false, boardStatus: null }),
        dep({ number: 4 }),
        dep({ number: 5, boardStatus: "Ready" }),
      ],
      "Ready",
    );
    const lines = refusalSummary(decisions);
    expect(lines).toHaveLength(3);
    expect(lines[0], "most common reason first").toBe("2 refused: N open blockers remain");
    const text = lines.join("\n");
    expect(text).toContain("2 refused: N open blockers remain");
    expect(text).toContain("1 refused: not on the board");
    expect(text).toContain("1 refused: already Ready");
    expect(refusalSummary(fanoutDecisions([dep()], "Ready"))).toEqual([]);
  });

  /**
   * The same fail-open shape as `blockedByOpen`, on the field beside it.
   *
   * `b.assignees?.totalCount ?? 0` reads an unreadable assignee count as
   * "nobody has claimed it", which is the direction that MOVES — an issue
   * somebody is already working on lands in Ready. `blockedByOpen` was fixed
   * to `null` for exactly this and the sibling field was left; BR-31 is the
   * structural half, so a third field cannot arrive with `?? 0`.
   */
  test("BR-29: an unreadable assignee count does not move the issue", () => {
    const [d] = fanoutDecisions([dep({ assignees: null })], "Ready");
    expect(d.move).toBe(false);
    if (!d.move) expect(d.why).toContain("UNMEASURED");
  });

  // The positive control, so BR-29 is not green because nothing moves.
  test("BR-30: a measured zero assignees is a reading, and does move", () => {
    expect(fanoutDecisions([dep({ assignees: 0 })], "Ready")[0].move).toBe(true);
  });

  /**
   * What BR-29 is actually witnessing, measured rather than assumed.
   *
   * The battery for BR-29 removed `fanoutDecisions`' own `assignees === null`
   * refusal and every row stayed green, which is the fourth shape in
   * `.claude/rules/checks-must-be-able-to-fail.md`: two guards answering one
   * question, so no behavioural case can say which is live. `isUnblocked`
   * compares `assignees === 0`, and `null === 0` is false, so it already
   * refuses — today, by strict equality, in another module.
   *
   * The guard upstream is kept for the reason the sibling one was: it stops a
   * `null` reaching a parameter typed `number`, so the decider is never asked
   * a question it cannot answer. But its redundancy means the live refusal is
   * this equality, and nothing asserted it. `!assignees` and `assignees < 1`
   * are both ordinary simplifications and both read an unread count as
   * "nobody has claimed it" — the direction that MOVES.
   */
  test("BR-32: the readiness equality is strict, so an unread count is not a zero", () => {
    expect(isUnblocked({ blockedBy: 0 }, 0), "the measured-zero control").toBe(true);
    expect(
      isUnblocked({ blockedBy: 0 }, null as unknown as number),
      "an unread assignee count must not satisfy the readiness rule — `!assignees` and " +
        "`assignees < 1` both do, and both move an issue somebody is already working on",
    ).toBe(false);
    expect(
      isUnblocked({ blockedBy: null as unknown as number }, 0),
      "an unread blocker count must not satisfy it either",
    ).toBe(false);
  });

  /**
   * The class, not the instance. Rounds 1-7 of #1747 fixed fail-open numeric
   * defaults one field at a time — `blockedByOpen`, then `Number(null)` as a
   * valid `--closed-issue`, then `assignees` — and nothing stopped the next
   * one. This reads the object literal that builds a `Dependent` and refuses
   * any `?? <number>` in it: an absent reading is `null`, which never moves.
   */
  test("BR-31: no field of a Dependent defaults an unreadable value to a number", () => {
    const src = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8");
    // `blocking.map` until #1842, which gave the script a second candidate
    // source — every open issue, for the ones no close can reach. Both walks
    // push into ONE array and this is still the only mapping, which is the
    // property BR-48 asserts by count. The name moved; the single site did not.
    const literal = /const dependents: Dependent\[\] = candidates\.map\(\(b: any\) => \{([\s\S]*?)\n {2}\}\);/
      .exec(src)?.[1];
    // ANTI-VACUITY. A detector that found nothing and a tree with no defaults
    // produce the same empty list, and the second is the one worth believing
    // only once the first is ruled out.
    expect(
      literal,
      "the `candidates.map(...)` that builds Dependent was not found in scripts/board-ready.ts — " +
        "this row would pass vacuously. Fix the pattern, do not delete the row.",
    ).toBeTruthy();
    // A DETECTOR THAT READS A WHOLE BLOCK READS ITS COMMENTS. The first
    // spelling of this row went red on the two comments warning the next
    // person off `?? 0` — a guard that cannot tell a default from a sentence
    // about one gets relaxed rather than obeyed. Comments are stripped before
    // anything is counted, and the field census below runs on the stripped
    // text so the stripping cannot quietly take the code with it.
    const code = (literal ?? "")
      .split("\n")
      .map(l => l.trim())
      .filter(l => l !== "" && !l.startsWith("//") && !l.startsWith("*") && !l.startsWith("/*"));
    const body = code.join("\n");
    for (const field of ["number:", "state:", "milestone:", "blockedByOpen:", "assignees:", "onBoard:", "boardStatus:"]) {
      expect(body, `the matched literal does not contain ${field} — it matched the wrong block`).toContain(field);
    }
    const defaults = code.filter(l => /\?\?\s*-?\d/.test(l));
    expect(
      defaults,
      "a field of Dependent substitutes a number for a reading that could not be taken. " +
        "`?? 0` on assignees says 'nobody has claimed it' and MOVES the issue; on a blocker " +
        "count it says 'nothing is blocking it' and moves it too. Use `null` — UNMEASURED never moves " +
        "(`.claude/rules/config-access.md`, Silent Default Substitution).",
    ).toEqual([]);
  });

  // Every list read in the script pages. This is the third time this shape
  // has been found on this day's work — twice on #1740's reader and once
  // here — so it is asserted as a census over the file's GraphQL list
  // selections rather than against `blocking` alone.
  test("#1905: the mover reaches the occupancy decider, and only `assigned` names one", () => {
    // **The wiring, because the predicate's battery cannot see it.**
    // `holdsReadySlot` has seven behavioural cases and a mutation of every
    // arm reddens one. None of them reddens if this script stops selecting
    // `number`, stops passing the mover, or if the workflow stops supplying
    // it — all three mutations were run against the first version and all
    // three returned zero red. The predicate would then exclude nothing,
    // and the race #1905 records would be back with the suite green.
    const src = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8");
    // **Comments stripped first, and a mutation is why.** The first version
    // of this case passed with the selection DELETED, because the script
    // carries a comment naming it — the assertion was reading its own
    // explanation. BR-19 records that trap one screen below; this walked
    // into it anyway.
    const code = src
      .split("\n")
      .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");

    // **Scoped to BOARD_PAGE_QUERY, because the file holds three queries
    // and the other two already select `number`.** Asserting over the whole
    // file was wider than what it detects: deleting the selection from the
    // occupancy query left the case green on the other two. The mutation
    // found that; reading the file did not.
    const query = /const BOARD_PAGE_QUERY = `([\s\S]*?)`;/.exec(code)?.[1];
    expect(query, "BOARD_PAGE_QUERY is not where this test expects it").toBeDefined();
    expect(
      query,
      "the OCCUPANCY query stopped selecting `number`, so no card can be recognised as the " +
        "one being moved and the assigned-card race returns silently",
    ).toContain("Issue{number");

    // ANTI-VACUITY: a regex that found nothing and a call site that was
    // deleted are the same green.
    const call = /holdsReadySlot\(([\s\S]*?)\n {8}\);/.exec(code)?.[1];
    expect(call, "no holdsReadySlot call in board-ready.ts — the decider is not wired in").toBeDefined();
    expect(call, "the card's number is not passed").toContain("number: n.content?.number");
    expect(call, "the mover is not passed, so nothing is ever excluded").toContain("movingIssue");

    // **And the workflow supplies it on `assigned` ONLY.** The bound lives
    // half here: `board-flow` relanes nothing out of Ready on `unassigned`,
    // `opened` or `reopened`, so naming a mover there would free a slot
    // with no move behind it and promote past the cap.
    const yml = readFileSync(join(ROOT, ".github/workflows/board-ready.yml"), "utf-8")
      .split("\n")
      .filter(l => !/^\s*#/.test(l))
      .join("\n");
    const assignedArm = /\n\s*assigned\)\n([\s\S]*?);;/.exec(yml)?.[1];
    expect(assignedArm, "no `assigned)` arm in board-ready.yml").toBeDefined();
    expect(assignedArm, "the assigned arm stopped naming the moving issue").toContain(
      '--moving-issue "$ISSUE"',
    );
    // Quoted, so a free-text dispatch value stays ONE array element — the
    // injection this file's own `args` comment records.
    expect(assignedArm, "unquoted $ISSUE word-splits into flags").not.toMatch(
      /--moving-issue \$ISSUE/,
    );
    const otherArm = /\n\s*top-up \| unassigned \| opened \| reopened \| milestoned \| demilestoned \| labeled \| unlabeled \| edited\)\n([\s\S]*?);;/.exec(yml)?.[1];
    expect(otherArm, "no combined arm for the non-relaning modes").toBeDefined();
    expect(otherArm, "a mode board-flow does not relane must not name a mover").not.toContain(
      "--moving-issue",
    );
  });

  test("BR-19: every GraphQL list in the script declares its own truncation", () => {
    const src = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8");
    for (const sel of ["blocking(first:100,after:$c)", "items(first:100,after:$c)"]) {
      expect(src, `${sel} missing — a list that can grow must carry a cursor`).toContain(sel);
    }
    expect(src).not.toContain("blocking(first:50)");
    // **The census, widened.** Its first version exempted `projectItems` and
    // `fieldValues` as "per-issue sub-selections with hard upper bounds" —
    // an exemption by reasoning, which is the same mistake that put a
    // comment-shaped carve-out into #1740's token-host case. Review found
    // it, and that was the FOURTH unpaginated read on one day's work.
    //
    // So: every `first:` in the file asks for a full page, and every one is
    // accompanied by a `pageInfo` — either cursored, or checked for
    // truncation and refused. A new selection cannot be added without one.
    //
    // Comment lines are stripped first: this file's own prose says
    // `first: 50` while recounting the finding, and a census that reads its
    // own explanation is measuring the wrong text.
    const code = src
      .split("\n")
      .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    const firsts = [...code.matchAll(/\bfirst:\s*(\d+)/g)].map(m => Number(m[1]));
    expect(firsts.length).toBeGreaterThanOrEqual(5);
    // **This used to require every `first:` to be exactly 100, and that rule
    // is unsatisfiable.** GitHub multiplies the page sizes down a nesting
    // chain and rejects the query above 500,000 possible nodes, so a
    // three-deep chain of `first:100` could never be sent — run
    // `42083551881` is the record. BR-19 and BR-46 cannot both hold with the
    // equality in place, and the equality is the one that is wrong: it was a
    // PROXY for the property this case is named after, which is the pageInfo
    // pairing on the last line.
    //
    // What the proxy was really guarding is still guarded, in two pieces:
    // the cursored top-level lists are asserted at 100 by name above, and a
    // floor stops a nested page being shrunk to a token value to dodge the
    // node limit instead of restructuring the query. A page below the floor
    // means the query is wrong, not that the page should be smaller.
    const FLOOR = 20;
    const tooSmall = firsts.filter(n => n < FLOOR);
    expect(
      tooSmall,
      `a first: below ${FLOOR} is not a page, it is a guess. If the node-limit ` +
        "product (BR-46) cannot be met with real pages, split the query rather " +
        "than shrinking a selection until it fits.",
    ).toEqual([]);
    expect([...code.matchAll(/pageInfo\{hasNextPage/g)].length).toBe(firsts.length);
  });

  // The two sub-selections are bounded in practice and are read anyway as
  // readings that can fail. A Status field on page two and no Status field
  // at all are the same `undefined`, and only one of them means "leave it".
  test("BR-23: a truncated projectItems or fieldValues page is reported, not ignored", () => {
    const whole = { number: 1, projectItems: { pageInfo: { hasNextPage: false }, nodes: [] } };
    const itemsCut = { number: 2, projectItems: { pageInfo: { hasNextPage: true }, nodes: [] } };
    const fieldsCut = {
      number: 3,
      projectItems: { pageInfo: { hasNextPage: false }, nodes: [{ fieldValues: { pageInfo: { hasNextPage: true } } }] },
    };
    expect(truncatedReadings([whole, itemsCut, fieldsCut])).toEqual([2, 3]);
    // the positive control: a complete reading reports nothing, so the case
    // above is not green because every input is called truncated
    expect(truncatedReadings([whole])).toEqual([]);
  });

  // `continue-on-error: true` turns a GraphQL error, a bad argument and a
  // board with no Ready option all green. That is the silent pass the
  // credential handling exists to refuse, one level up.
  // `Number(null)` is 0 and `Number.isFinite(0)` is true, so the original
  // guard passed a MISSING `--closed-issue` through and fanned out from
  // issue 0. Run rather than read: the guard sits before any network call,
  // so the refusal is observable without a token.
  test("BR-21: a missing or non-positive --closed-issue is refused", async () => {
    const base = ["--repo", "o/n", "--project", "PVT_x"];
    for (const extra of [[], ["--closed-issue", "0"], ["--closed-issue", "-3"], ["--closed-issue", "x"]]) {
      const p = Bun.spawnSync(["bun", "scripts/board-ready.ts", ...base, ...extra], {
        cwd: ROOT,
        env: { ...process.env, BOARD_PROJECT_TOKEN: "" },
      });
      const err = new TextDecoder().decode(p.stderr);
      expect(p.exitCode, `${extra.join(" ") || "(no flag)"} was not refused`).toBe(2);
      expect(err).toContain("UNMEASURED");
    }
  }, 30_000);

  // The positive control for BR-21: a well-formed invocation gets PAST the
  // argument guard and refuses on the credential instead, so BR-21 is not
  // green because every invocation exits 2 for the same reason.
  test("BR-22: a valid issue number reaches the credential check", async () => {
    const p = Bun.spawnSync(
      ["bun", "scripts/board-ready.ts", "--repo", "o/n", "--project", "PVT_x", "--closed-issue", "7"],
      { cwd: ROOT, env: { ...process.env, BOARD_PROJECT_TOKEN: "" } },
    );
    expect(new TextDecoder().decode(p.stdout)).toContain("BOARD_PROJECT_TOKEN");
    expect(new TextDecoder().decode(p.stderr)).not.toContain("positive integer");
  }, 30_000);

  test("BR-20: the step does not swallow its own failures", () => {
    const yml = readFileSync(join(ROOT, ".github/workflows/board-ready.yml"), "utf-8");
    for (const line of yml.split("\n")) {
      if (/^\s*continue-on-error:/.test(line)) expect(line).toContain("false");
    }
  });
});

describe("BR-7: the verdict is isReady's, and the reason cannot change it", () => {
  // A grid over every axis isReady reads. If the module ever grows its own
  // opinion — a reason string that also decides, a short-circuit that looks
  // like an optimisation — one of these rows disagrees.
  //
  // **It is a consistency check and it cannot catch `isReady` being wrong.**
  // Both sides of the comparison call `isReady`, so a mutation of `isReady`
  // moves the expectation with the reading and every row stays green —
  // measured 2026-11-05, two mutants (assignees ignored, blockers ignored)
  // reddened four cases between them and not one row here. The same shape
  // as a `toBe(CONSTANT)` whose mutant edits the constant. A mutant that
  // adds a refusal to THIS module reddens it immediately, which is the
  // property it is for. Do not read a green grid as evidence about
  // `isReady`; `test/board-mirror.test.ts` owns that.
  test("BR-7: move equals isReady on every combination, for a board issue", () => {
    const states = ["OPEN", "CLOSED"];
    // **The phase axis stays, and its job reversed.** It used to prove the
    // module inherited the gate; it now proves the module did not KEEP one
    // after `isReady` dropped it. A grid that lost this axis when the gate
    // went would be green for a fanout that still refused phase 7.
    const phases: (number | null)[] = [null, 3, 7];
    let compared = 0;
    let unmeasured = 0;
    for (const state of states)
      for (const phase of phases)
        // `null` joined this axis in review: an unreadable blocker count is
        // the one input where `isReady` has no answer to agree with, so the
        // grid asserts a DIFFERENT property for those rows — never moves.
        for (const blockedByOpen of [0, 2, null])
          // `assignees: null` joined the same axis in round 8 for the same
          // reason — `isReady` takes a number, so an unread count is a
          // question it cannot be asked rather than one it answers false.
          for (const assignees of [0, 1, null]) {
            const d = dep({
              state,
              milestone: phase === null ? null : `Zqengine Phase ${phase}`,
              blockedByOpen,
              assignees,
            });
            const [got] = fanoutDecisions([d], "Ready");
            if (blockedByOpen === null || assignees === null) {
              expect(got.move).toBe(false);
              unmeasured++;
            } else {
              expect(got.move).toBe(isReady({ ...d, blockedByOpen, assignees }));
              compared++;
            }
          }
    // The grid is the instrument; one that shrank to nothing would pass
    // vacuously, and both halves have to be non-empty for the split above
    // to mean anything. 2 states x 3 phases x 3 blocker readings x 3
    // assignee readings = 54, of which the 24 fully-measured rows are the
    // ones isReady can be asked about. It was 108 and 48 with a frontier
    // axis that no longer exists; asserting the new totals is what makes
    // the shrink deliberate rather than a quiet loss of coverage.
    expect(compared).toBe(24);
    expect(unmeasured).toBe(30);
  });

  // **The exhaustiveness the removed fallback used to stand in for.**
  // `whyNotReady` ends on "somebody has claimed it" with no catch-all, so
  // if `isReady` ever grows a condition this list does not know about, some
  // input will be refused for a reason that is not its cause. Deriving the
  // expected reason from the input independently — rather than from the
  // function — is what makes this able to fail. ai-review round 1 of #1796.
  test("BR-7b: every refusal names its actual cause, over the whole grid", () => {
    let checked = 0;
    for (const state of ["OPEN", "CLOSED"])
      for (const phase of [null, 3, 7])
        for (const blockedByOpen of [0, 2, null])
          for (const assignees of [0, 1, null]) {
            const d = dep({
              state,
              milestone: phase === null ? null : `Zqengine Phase ${phase}`,
              blockedByOpen,
              assignees,
            });
            const ready =
              blockedByOpen !== null && assignees !== null && isReady({ ...d, blockedByOpen, assignees });
            if (ready) continue;
            // Derived from the input, in the order the function must use.
            const expected =
              state !== "OPEN"
                ? `the issue is ${state}`
                : blockedByOpen === null
                  ? "UNMEASURED — the dependency summary could not be read"
                  : blockedByOpen !== 0
                    ? `${blockedByOpen} open blocker${blockedByOpen === 1 ? "" : "s"} remain`
                    : assignees === null
                      ? "UNMEASURED — the assignee count could not be read"
                      : // #1941: the claim arm is `workVerdict`'s sentence, spelled
                        // out rather than recomputed. Calling the decider to build
                        // the expectation would make this arm agree with itself for
                        // any output at all — the vacuous shape in
                        // `.claude/rules/checks-must-be-able-to-fail.md`. A
                        // `Dependent` carries no evidence field, so UNMEASURED
                        // naming all three is the only reading reachable from here.
                        "somebody has claimed it, and UNMEASURED — an open pull request, a pushed " +
                        "branch and local commits were not read, so this is PARKED or INVISIBLE and " +
                        "nothing here can tell them apart. A claim is not released on a reading " +
                        "nobody took";
            expect(
              whyNotReady(d),
              `the reason for ${JSON.stringify({ state, phase, blockedByOpen, assignees })} ` +
                `does not name what actually refused it`,
            ).toBe(expected);
            // **The half that catches a NEW condition in `isReady`.** The
            // assertion above cannot: `expected` is derived from the same
            // input and ends on the same "claimed" string, so a row that
            // became un-ready for an unknown reason agrees with itself and
            // stays green. This says the refusal has a cause in the list at
            // all — if `isReady` starts refusing something none of these
            // branches describes, the row lands here with every cause
            // absent. Found by predicting the mutant before running it.
            expect(
              state !== "OPEN" || blockedByOpen !== 0 || assignees !== 0,
              `isReady refused ${JSON.stringify({ state, blockedByOpen, assignees })} and not one ` +
                `of whyNotReady's branches explains why — it has grown a condition this list ` +
                `does not know about, so every log line for it is now wrong`,
            ).toBe(true);
            checked++;
          }
    // Non-vacuous: the grid has 54 rows and the ready ones are skipped.
    expect(checked, "a grid that refused nothing would pass this vacuously").toBe(51);
  });

  // The gap that had to close before the fallback could go. `isUnblocked`
  // refuses anything that is not exactly 0, and these guards asked `> 0`,
  // so a negative count made isReady false and reached the fallback.
  test("BR-7c: a negative blocker count is refused and named, not left to a fallback", () => {
    expect(isReady({ state: "OPEN", blockedByOpen: -1, assignees: 0 })).toBe(false);
    expect(whyNotReady(dep({ blockedByOpen: -1 }))).toContain("-1 open blocker");
  });

  test("BR-8: and a row of that grid genuinely moves — the grid is not all false", () => {
    expect(fanoutDecisions([dep()], "Ready").filter(d => d.move).length).toBe(1);
  });
});

describe("BR-9..BR-11: an absent credential is UNMEASURED, never a quiet zero", () => {
  // `GITHUB_TOKEN` cannot write ProjectsV2 — researched against docs.github.com
  // on 2026-11-03 — so this needs a PAT or an App. A run with neither has not
  // found nothing to move; it has not looked (`.claude/rules/config-access.md`).
  test("BR-9: no token is UNMEASURED and names the variable", () => {
    const r = readBoardCredential({});
    expect(r.kind).toBe("UNMEASURED");
    if (r.kind === "UNMEASURED") expect(r.why).toContain("BOARD_PROJECT_TOKEN");
  });

  test("BR-10: an empty or whitespace token is absent, not present", () => {
    expect(readBoardCredential({ BOARD_PROJECT_TOKEN: "" }).kind).toBe("UNMEASURED");
    expect(readBoardCredential({ BOARD_PROJECT_TOKEN: "   " }).kind).toBe("UNMEASURED");
  });

  // The positive control, so BR-9 and BR-10 are not green because the reader
  // returns UNMEASURED for everything.
  test("BR-11: a token present reads present, and is not trimmed into something else", () => {
    const r = readBoardCredential({ BOARD_PROJECT_TOKEN: " ghp_x " });
    expect(r.kind).toBe("present");
    if (r.kind === "present") expect(r.token).toBe("ghp_x");
  });
});

describe("BR-12..BR-14: the workflow is wired the way the rules require", () => {
  const yml = readFileSync(join(ROOT, ".github/workflows/board-ready.yml"), "utf-8");

  // There is no "became unblocked" event. `issue_dependencies` is a webhook
  // and not a valid Actions trigger, and `blocked_by_removed` fires when
  // somebody unlinks a dependency rather than when the blocker closes.
  test("BR-12: it triggers on a closed issue, and runs on no schedule", () => {
    expect(yml).toContain("issues:");
    expect(yml).toContain("closed");
    // A cron is the thing #1744 exists to avoid. Jason: no schedules.
    //
    // COMMENTS STRIPPED, like BR-24 four rows down and for the same reason:
    // #1842 added a comment to the workflow naming both forbidden keys while
    // explaining that neither is present, and this row went red on the record
    // of its own rule. A guard that refuses the sentence describing it gets
    // relaxed rather than obeyed. The keys cannot hide in a comment anyway —
    // Actions does not read one.
    const live = yml.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");
    expect(live).not.toContain("schedule:");
    expect(live).not.toContain("cron:");
  });

  /**
   * BR-34 / BR-35 — the gate authorises the repository owner without needing a
   * credential that can answer the permission endpoint.
   *
   * **Measured, not predicted.** Dispatch `42074926758` on 2026-11-05 is the
   * first time this workflow was ever run past the secret-name repair in
   * #1761, and it refused:
   *
   * > refusing to run: hornjason has permission "UNMEASURED" on
   * > hornjason/rungate, and this job holds a board-writing credential.
   *
   * `GET /repos/{repo}/collaborators/{actor}/permission` returned nothing the
   * gate could read, so `perm` was empty and the `case` fell to its refusing
   * arm. **The refusal is correct** — a permission nobody could read is not a
   * permission anybody was granted — and the control says the endpoint is not
   * the problem: the same call, same actor, same repository, made with an
   * ordinary credential answers `admin` immediately. What differs is the
   * capability of the token this job holds, and that is not knowable from
   * inside the repository.
   *
   * So the owner comparison is added as a FIRST arm rather than a replacement.
   * `github.repository_owner` is set by GitHub, is not forgeable by a
   * contributor, costs no API call and needs no scope — and on a user-owned
   * repository it is the exact question the endpoint was being asked.
   *
   * **This is a pair, not a duplicate decider.** Each arm answers an input the
   * other cannot: the comparison cannot authorise a collaborator who is not
   * the owner, and the endpoint cannot authorise anybody when the credential
   * cannot read it. Were either able to answer every input the other can, they
   * would be the fourth shape in
   * `.claude/rules/checks-must-be-able-to-fail.md` and one of them would be
   * dead with nothing able to say which.
   */
  test("BR-34: the owner is authorised without reading the permission endpoint", () => {
    // A DETECTOR THAT READS A WHOLE FILE READS ITS COMMENTS. The paragraph
    // above this row's own fix will quote `github.repository_owner`, so the
    // position has to be taken on code.
    const code = yml
      .split("\n")
      .filter(l => !/^\s*#/.test(l))
      .join("\n");

    expect(
      code,
      "the gate step must take the repository owner through `env:`, not interpolate it " +
        "into a `run:` line — BR-16 is the sibling of that rule",
    ).toContain("${{ github.repository_owner }}");

    // The comparison itself, in the gate's shell. Spelled against the env
    // names so a rename cannot leave this row matching a stale string.
    const gateAt = code.indexOf("id: gate");
    expect(gateAt, "no step with `id: gate` — this row would pass vacuously").toBeGreaterThan(-1);
    const ownerCheck = /\[\s*"\$ACTOR"\s*=\s*"\$OWNER"\s*\]/.test(code);
    expect(
      ownerCheck,
      'the gate does not compare "$ACTOR" against "$OWNER". Dispatch 42074926758 refused a ' +
        "run the owner triggered, because the only trust path needed a credential that could " +
        "not answer. Add the comparison; do not widen the `case` arm and do not fail open.",
    ).toBe(true);

    // The owner arm must come BEFORE the endpoint read, or the run still pays
    // for the call that cannot answer and still refuses on its empty result.
    const ownerAt = code.search(/\[\s*"\$ACTOR"\s*=\s*"\$OWNER"\s*\]/);
    const apiAt = code.indexOf("collaborators/$ACTOR/permission");
    expect(apiAt, "the permission endpoint read is gone — BR-33 measures nothing now").toBeGreaterThan(-1);
    expect(ownerAt, "the owner comparison runs after the endpoint read").toBeLessThan(apiAt);
  });

  /**
   * The anti-vacuity control for BR-34, and it is the row that matters.
   *
   * BR-34 is three `indexOf` positions over a stripped string, and every one
   * of them reads `-1` as cleanly as it reads a position. A gate step deleted
   * outright, a `run:` block emptied, or a strip that took the code with the
   * comments would each leave BR-34 asserting things about an empty document.
   * This row refuses that reading first, so BR-34 cannot be green because
   * there was nothing to look at.
   */
  test("BR-35: the gate step still has a body to take a position inside", () => {
    const code = yml
      .split("\n")
      .filter(l => !/^\s*#/.test(l))
      .join("\n");
    const gate = /id: gate\n([\s\S]*?)\n      - /.exec(code)?.[1] ?? "";
    expect(
      gate.length,
      "the gate step's body did not parse — BR-34's positions would all be -1 and read as a pass",
    ).toBeGreaterThan(200);
    expect(gate, "the gate no longer reads the credential at all").toContain("GH_TOKEN");
    expect(gate, "the gate no longer writes its verdict").toContain("trusted=");
    // Both verdicts reachable: a gate that can only say yes is not a gate.
    expect(gate).toContain("trusted=true");
    expect(gate).toContain("trusted=false");
  });

  /**
   * The gate is before the expensive steps, and it spells the same set.
   *
   * `issues: [closed]` on a PUBLIC repository is triggerable by anybody with
   * a GitHub account: open an issue, close your own issue. Until this round
   * the script's trust gate was the first refusal, and reaching it cost a
   * checkout, a bun install and a full dependency fetch — so the refusal was
   * correct and the run was already paid for. Repeat at will.
   *
   * The step added here needs only `gh`, which is preinstalled, so the setup
   * steps sit behind it.
   *
   * That makes two places that name writing permissions, which is the fourth
   * shape in `.claude/rules/checks-must-be-able-to-fail.md` — and this step
   * genuinely cannot import the decider, because the import is the checkout
   * it exists to prevent. So the sets are asserted EQUAL rather than each
   * asserted correct: they cannot drift into two guards that disagree, and a
   * permission added to one is red until it is added to the other.
   */
  test("BR-33: the trust gate runs before checkout, and names the same permissions", () => {
    // A DETECTOR THAT READS A WHOLE FILE READS ITS COMMENTS, and the
    // ordering half of this row went red on the comment above the gate
    // explaining what the gate saves — the words "bun install" in a sentence
    // about `bun install`. Comments are stripped before any position is
    // taken; the anti-vacuity assertions below are what keep the stripping
    // from quietly taking the code with it.
    const code = yml
      .split("\n")
      .filter(l => !/^\s*#/.test(l))
      .join("\n");
    // The `case` arm in the gate step, as the shell actually reads it.
    const arm = /\n\s*(admin\|maintain\|write|[a-z|]+)\)\n/.exec(code)?.[1];
    expect(
      arm,
      "no `case` arm listing permissions was found in board-ready.yml — this row would " +
        "pass vacuously. Fix the pattern, do not delete the row.",
    ).toBeTruthy();
    const spelled = (arm ?? "").split("|").filter(Boolean).sort();
    expect(spelled, "the parsed permission list is empty").not.toEqual([]);
    expect(
      spelled,
      "the workflow's trust gate and WRITING_PERMISSIONS must name the same set — two " +
        "guards answering one question are behaviourally one, and nothing can say which is live",
    ).toEqual([...WRITING_PERMISSIONS].sort());

    // Ordering: the gate step is declared before anything that costs a
    // checkout or a dependency fetch, and each of those carries its `if:`.
    const gateAt = code.indexOf("id: gate");
    expect(gateAt, "no step with `id: gate` — this row would pass vacuously").toBeGreaterThan(-1);
    // Since #2047 the step runs the published CLI through `bunx`, which
    // fetches the package itself, so there is no `bun install` to order.
    const costly = ["actions/checkout@", "oven-sh/setup-bun@", "bunx rungate@"];
    for (const needle of costly) {
      const at = code.indexOf(needle);
      expect(at, `${needle} is not in the workflow — the ordering census is measuring nothing`).toBeGreaterThan(-1);
      expect(at, `${needle} runs before the trust gate`).toBeGreaterThan(gateAt);
    }
    // Declared after is not the same as conditional on. Since #4883 the gate is
    // its own job and the fill job, which holds the checkout, setup-bun and the
    // fan-out step, is skipped as a whole unless the gate trusted the actor.
    const fillAt = code.indexOf(`  ${BOARD_READY_JOB}:\n`);
    expect(fillAt, "the fill job is not in the workflow").toBeGreaterThan(gateAt);
    const fillHead = code.slice(fillAt, code.indexOf("steps:", fillAt));
    expect(fillHead).toContain(`needs: ${BOARD_READY_GATE_JOB}`);
    expect(
      fillHead,
      "the fill job must be skipped unless the gate trusted the actor: checkout, " +
        "setup-bun and the fan-out step all live in it",
    ).toContain(`if: needs.${BOARD_READY_GATE_JOB}.outputs.trusted == 'true'`);
    for (const needle of costly) {
      expect(code.indexOf(needle), `${needle} is in the gate job, which runs for every actor`).toBeGreaterThan(fillAt);
    }
  });

  // `secrets` is not available in `if:` at all, and a step skipped by `if:`
  // reports SKIPPED — which a required check can treat as satisfied. The mode
  // is resolved inside `run:` (`.claude/rules/config-access.md`).
  test("BR-13: the credential is never read in an if: expression", () => {
    for (const line of yml.split("\n")) {
      if (/^\s*if:/.test(line)) expect(line).not.toContain("PROJECT_TOKEN");
    }
    expect(yml).toContain("BOARD_PROJECT_TOKEN: ${{ secrets.RUNGATE_PROJECT_TOKEN }}");

    // EVERY `secrets.` reference, not the one this row used to name. A
    // `secrets.<name>` for a secret that does not exist resolves to the EMPTY
    // STRING with no error and no annotation, so a name nobody minted is
    // byte-identical to a credential nobody set — the gate reports
    // `UNMEASURED` forever and the Ready lane moves nothing, while the run
    // itself reports success. `BOARD_PROJECT_TOKEN` was never a secret on
    // this repository; `RUNGATE_PROJECT_TOKEN` has been since 2026-11-02.
    //
    // The census is both sites because the fix is a rename and a rename is a
    // population: the gate step's `GH_TOKEN` and the fan-out step's
    // `BOARD_PROJECT_TOKEN` each interpolate it, and repairing one leaves the
    // workflow authorising its gate with nothing. The env var name is
    // deliberately NOT renamed — `readBoardCredential` in
    // `lib/board-ready-fanout.ts` reads `BOARD_PROJECT_TOKEN`, and only the
    // secret side was ever wrong.
    expect([...yml.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map(m => m[1]!)).toEqual([
      "RUNGATE_PROJECT_TOKEN",
      "RUNGATE_PROJECT_TOKEN",
    ]);
  });

  // Every `uses:` is the generator's own declaration (#2047): since this file
  // is generated, `lib/workflow-actions.ts` decides each pin, and the one
  // third-party action, the one that runs setup code, is a 40-character SHA.
  test("BR-14: every action is the declared pin, and setup-bun is a SHA", () => {
    // `- uses:` was the first spelling and it stopped seeing both actions
    // the moment they grew an `if:`, which moves `uses:` off the dash line.
    // A pin census that silently reads nothing is the vacuous shape, and the
    // count assertion below is the only reason it reported rather than
    // passing. The dash is optional now; the count is not.
    const uses = [...yml.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map(m => m[1]);
    expect(uses.length, "no `uses:` found in board-ready.yml — this row would pass vacuously").toBe(2);
    for (const u of uses) expect(u).toBe(actionRef(u!.split("@")[0]!).split(" ")[0]);
    const bun = uses.find(u => u!.startsWith("oven-sh/setup-bun@"));
    expect(bun, "setup-bun is not in board-ready.yml").toBeDefined();
    expect(bun).toMatch(/@[0-9a-f]{40}$/);
  });

  // The workflow and the entry point have to agree, and nothing else in the
  // tree relates them — a renamed command leaves a workflow that fails only
  // when an issue closes in production. Since #2047 the workflow calls the
  // published CLI, so the agreement is through the command registry.
  test("BR-15: the workflow invokes the registered board-ready command, whose script exists", () => {
    expect(yml).toContain("bunx rungate@");
    expect(yml).toContain(" board-ready \"${args[@]}\"");
    expect(CLI_COMMANDS["board-ready"]?.script).toBe("scripts/board-ready.ts");
    expect(readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8")).toContain("fanoutDecisions");
  });

  // **The gate that was wrong.** The first version read
  // `github.event.issue.author_association` in an `if:`, which describes
  // whoever OPENED the issue and never whoever closed it. The damaging
  // direction is the ordinary one: a maintainer closing an outside
  // contributor's issue was refused, so the feature silently did not work
  // for exactly the issues most likely to be filed from outside.
  test("BR-24: the trust gate names the acting identity, not the issue's author", () => {
    // Comment lines excluded — the file explains the mistake at length, and
    // a check that reads the explanation refuses the record of the fix.
    const live = yml.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");
    expect(live, "author_association describes the wrong person").not.toContain("author_association");
    expect(live).toContain("github.actor");
    expect(live).toContain("--actor");
  });

  // An identity that is NOT the owner, so this row measures the permission
  // and only the permission — the short-circuit must not be what carries it.
  const outsider = { actor: "outsider", owner: "hornjason" } as const;

  test("BR-25: only a writing permission may move the board", () => {
    for (const p of ["admin", "write", "maintain"]) expect(actorMayWrite(p, outsider), `${p} should write`).toBe(true);
    for (const p of ["read", "none", "triage", ""]) expect(actorMayWrite(p, outsider), `${p} must not write`).toBe(false);
  });

  // UNMEASURED, not zero, in the place it decides a write: a permission the
  // run could not read is not a permission it was granted.
  test("BR-26: an unreadable permission refuses", () => {
    expect(actorMayWrite(null, outsider)).toBe(false);
  });

  // ## The fifth fault in this one lane, and the first that failed loudly
  //
  // Run `42080290624` on 2026-11-05T18:01:51Z is the record. PR #1765 had just
  // merged, so the workflow's shell gate short-circuited on the repository
  // owner and the job reached the fan-out for the first time in this lane's
  // existence. Then `scripts/board-ready.ts` ran the SAME permission read
  // through this decider, got `null` from an endpoint `GITHUB_TOKEN` cannot
  // answer, and refused: *hornjason has permission "UNMEASURED" on
  // hornjason/rungate*.
  //
  // One guard, two halves, and #1765 repaired one of them —
  // `.claude/rules/checks-must-be-able-to-fail.md`'s fourth shape arriving
  // from the other direction. The owner short-circuit belongs in the decider
  // both halves consult, not beside it, so `actorMayWrite` now takes the
  // identity it is deciding about. The workflow still restates it in shell
  // because a gate that runs before the checkout cannot import; BR-33 and
  // BR-34 hold the two spellings together.
  test("BR-43: the repository owner is trusted when the permission endpoint cannot be read", () => {
    expect(actorMayWrite(null, { actor: "hornjason", owner: "hornjason" })).toBe(true);
  });

  // The direction that must NOT widen. An unreadable permission for anybody
  // who is not the owner is still UNMEASURED, and UNMEASURED still refuses.
  test("BR-44: a non-owner with an unreadable permission is still refused", () => {
    expect(actorMayWrite(null, { actor: "outsider", owner: "hornjason" })).toBe(false);
    expect(actorMayWrite("read", { actor: "outsider", owner: "hornjason" })).toBe(false);
    expect(actorMayWrite("write", { actor: "outsider", owner: "hornjason" })).toBe(true);
  });

  // Anti-vacuity. An absent actor and an absent owner are the same empty
  // string, and `"" === ""` would hand a write to a run that identified
  // nobody — the silent pass this whole file exists to refuse.
  test("BR-45: an empty identity does not satisfy the owner short-circuit", () => {
    expect(actorMayWrite(null, { actor: "", owner: "" })).toBe(false);
    expect(actorMayWrite(null, { actor: "hornjason", owner: "" })).toBe(false);
    expect(actorMayWrite(null, { actor: "", owner: "hornjason" })).toBe(false);
  });

  // Asserted on ORDER, because a gate placed after the thing it guards is a
  // gate that watched it happen.
  //
  // The first spelling of this case only required the gate to precede the
  // WRITE, and the script satisfied it while still reading the whole board
  // with the PAT first. Security review caught that: dropping the job-level
  // `if:` and checking late means an untrusted close starts a privileged
  // job, which is a wider exposure than the predicate bug being fixed. The
  // permission answer depends on no board data, so it is taken before the
  // first `gql()` and the case says so.
  test("BR-27: the permission check precedes the first privileged read, not just the write", () => {
    const src = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8");
    const code = src.split("\n").filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    const gate = code.indexOf("actorMayWrite(permission,");
    expect(gate, "the gate is not called at all").toBeGreaterThan(-1);
    // every call of the GraphQL helper, and the mutation, come after it
    const reads = [...code.matchAll(/await gql\(/g)].map(m => m.index!);
    expect(reads.length, "no gql call found — the census is measuring nothing").toBeGreaterThanOrEqual(3);
    for (const at of reads) expect(at, "a board read precedes the trust gate").toBeGreaterThan(gate);
    expect(code.indexOf("updateProjectV2ItemFieldValue")).toBeGreaterThan(gate);
  });

  // The untrusted-input rule, as a case. `github.event.issue.*` interpolated
  // into a `run:` line is the injection GitHub's own guidance opens with.
  test("BR-16: no github.event value is interpolated into a run: line", () => {
    for (const line of yml.split("\n")) {
      if (/^\s*(run:|\s{4,}\S.*)/.test(line) && line.includes("${{") && line.includes("github.event")) {
        expect(line).toMatch(/^\s*\w[\w-]*:\s*\$\{\{/); // an env: assignment, not a command
      }
    }
  });
});

/**
 * BR-34..BR-36: an item with no Status value is still an item this job can
 * move.
 *
 * The Status field id was read off the item's **own Status value node**:
 * `statusValue?.field?.id`. An item carrying no Status at all therefore
 * produced no entry in `itemOf`, and the write loop logged *"its Status field
 * could not be located — UNMEASURED"* and moved on — for an item whose field
 * id was perfectly resolvable, just not from there.
 *
 * That is the population this whole lane exists for in the worst case: an
 * issue freshly added to the board with no column yet is exactly the one that
 * should land in Ready, and it was the one guaranteed to be skipped. The id
 * belongs to the PROJECT, not to the value, so it is resolved once from
 * `ProjectV2.field(name: "Status")` — introspected 2026-11-04 to confirm the
 * by-name lookup exists and takes no cursor, so BR-19's `first:` census is
 * unaffected.
 */
describe("BR-34..BR-36: the Status field id comes from the project, not from the item's value", () => {
  const src = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8");
  // Comments first: this file's own prose quotes the bad expression, and so
  // does the script's new docblock (`.claude/rules/self-referential-tests.md`).
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

  test("BR-34: the detector finds the one population site", () => {
    // Anti-vacuity. Zero means `itemOf` was renamed and BR-35 is asserting
    // against nothing; more than one means a second population path appeared
    // and both need checking.
    expect(
      (code.match(/itemOf\.set\(/g) ?? []).length,
      "expected exactly one `itemOf.set(` in scripts/board-ready.ts — see the comment above.",
    ).toBe(1);
  });

  // ## The sixth fault, and the first the trust gate ever let us see
  //
  // Run `42083551881` on 2026-11-05T18:22:21Z, dispatched against main with
  // BOTH halves of the trust gate repaired. It cleared the gate, reached the
  // first board read, and GitHub refused the query itself:
  //
  //   MAX_NODE_LIMIT_EXCEEDED — "By the time this query traverses to the
  //   fieldValues connection, it is requesting up to 1,000,000 possible
  //   nodes which exceeds the maximum limit of 500,000."
  //
  // `blocking(first:100)` → `projectItems(first:100)` → `fieldValues(first:100)`
  // is 100 × 100 × 100 exactly. GitHub multiplies the `first:` values down a
  // nesting chain before it executes anything, so this query could never have
  // run — not against a big board, not against an empty one. Five previous
  // faults hid it, because none of them got this far.
  //
  // The product is computed over EVERY query in the file rather than the one
  // that failed. A repair to the single known query is the fourth shape in
  // `.claude/rules/checks-must-be-able-to-fail.md`: a wrong page size is a
  // POPULATION, and the next nested read anybody adds re-makes this defect.
  //
  // The arithmetic deliberately OVER-estimates: it multiplies every `first:`
  // in a query, where GitHub multiplies down a nesting chain and takes the
  // worst branch. Sibling connections are therefore counted as if nested.
  // That errs toward refusing a query GitHub would have accepted, which is
  // the direction this file's refusals are allowed to be wrong in.
  test("BR-46: no query can exceed GitHub's node limit before it is sent", () => {
    const MAX_NODES = 500_000;
    // Template literals in the script, which is how every query is spelled.
    const queries = [...code.matchAll(/`query\([\s\S]*?`/g)].map(m => m[0]);
    // Anti-vacuity first: an empty population multiplies to nothing and
    // every assertion below reads clean.
    expect(
      queries.length,
      "no GraphQL query was found in scripts/board-ready.ts — the census is " +
        "measuring nothing, which is not the same as measuring zero violations",
    ).toBeGreaterThanOrEqual(3);
    const over = queries
      .map(q => ({
        product: [...q.matchAll(/first:\s*(\d+)/g)].reduce((n, m) => n * Number(m[1]), 1),
        head: q.slice(0, 60).replace(/\s+/g, " "),
      }))
      .filter(q => q.product > MAX_NODES);
    expect(
      over,
      `GitHub rejects a query whose nested page sizes multiply above ${MAX_NODES} ` +
        "BEFORE executing it, so the query fails identically against an empty board " +
        "and a full one. Run 42083551881 is the record. Lower a `first:` — every " +
        "connection here reports its own truncation through `truncatedReadings`, " +
        "so a smaller page is refused loudly rather than silently cut short.",
    ).toEqual([]);
  });

  test("BR-35: membership is not gated on the item having a Status value", () => {
    // The defect, as source. `statusValue` may still be READ — `boardStatus`
    // needs it — but it must not decide whether the item is writable.
    const gate = /if\s*\([^)]*statusValue[^)]*\)\s*\{\s*\n\s*itemOf\.set\(/;
    expect(
      gate.test(code),
      "`itemOf` must not be populated only when the item already has a Status value. " +
        "An item with no column is the one this lane most needs to move, and reading " +
        "the field id off its own value node makes that item unreachable. Resolve the " +
        "field id from the project once.",
    ).toBe(false);
  });

  // Caught in review of #1744. `issue(number:)` resolves to `null` with no
  // `errors` for a number that is not an Issue — issues and pull requests
  // share one numbering space and this field resolves only Issues — so a PR
  // number typed into `workflow_dispatch`'s free-text `issue` input produced
  // `Cannot read properties of null (reading 'blocking')`, an opaque stack
  // trace where every other unreadable state in this file reports UNMEASURED
  // and refuses through `EXIT_REFUSED`.
  test("BR-37: a number that is not an issue refuses, it does not dereference null", () => {
    expect(
      code,
      "`d.repository.issue` must be checked before `.blocking` is read — " +
        "a PR number or a deleted issue returns a well-formed response with a null issue",
    ).toMatch(/if\s*\(!d\.repository\?\.issue\)/);
    // The refusal must go through the same exit as every other UNMEASURED in
    // this file, not a bare throw — otherwise it is a different failure mode
    // wearing the same words.
    expect(
      code.slice(code.indexOf("if (!d.repository?.issue)")),
      "the refusal must return EXIT_REFUSED, like every other unreadable state here",
    ).toMatch(/if\s*\(!d\.repository\?\.issue\)[\s\S]{0,400}?return EXIT_REFUSED;/);
  });

  // #3367, requirement 2, at the call site: a unit test of refusalSummary cannot
  // see the script stop printing it.
  test("BR-28d: a top-up prints refusalSummary's lines", () => {
    expect(
      code,
      "a top-up must print `refusalSummary(decisions)`, or `0 eligible` from a non-empty pool says nothing about why",
    ).toMatch(/if\s*\(topUp\)\s*for\s*\(const line of refusalSummary\(decisions\)\)\s*console\.log/);
  });

  test("BR-36: the field id is resolved from the project by name, exactly once", () => {
    // The positive half. Without it, deleting the guard BR-35 forbids goes
    // green while leaving nothing to write with.
    expect(
      code,
      'the Status field must be resolved from the project: `field(name: "Status")`',
    ).toMatch(/field\(name:\s*"Status"\)/);
    // One resolve, not one per moved item — and one site to mutate.
    expect((code.match(/field\(name:\s*"Status"\)/g) ?? []).length).toBe(1);
  });
});

/**
 * BR-38..BR-39: an HTTP-level failure refuses, it does not return `undefined`.
 *
 * `gql()` treated a response as an error only when the parsed body carried a
 * GraphQL `errors` array. GitHub answers an expired PAT, a secondary rate
 * limit and a 5xx with a plain `{"message": "..."}` body and **neither** key,
 * so `j.errors` was falsy, `j.data` was `undefined`, and the function returned
 * it. Every caller then dereferenced a property straight off that —
 * `d.repository?.issue`, `all.node.items`, `(...).node?.field` — and the run
 * died with `TypeError: Cannot read properties of undefined`: an opaque crash
 * in the one file whose whole subject is telling an unreadable state from a
 * read one. Caught in review of #1747.
 *
 * This is the same defect, in the same shape, that round 8 of #1740 fixed in
 * `scripts/work-status.ts`, which is why the population — **every** credentialed
 * fetch in this script, two then and three since #3250 — is asserted rather
 * than the one site named.
 * `actorPermission` already checked; `gql` did not.
 */
describe("BR-38..BR-39: every credentialed fetch reads its status before its body", () => {
  const src = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8");
  // A detector that reads a whole file reads its comments, and the docblock
  // above `gql` now quotes the very thing this forbids.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
  const SITES = [...code.matchAll(/await (?:fetch|retryTransient)\(/g)].map(m => m.index!);

  test("BR-38: the detector finds the whole population", () => {
    // Anti-vacuity, and the reason BR-39 is a census rather than a spot check.
    // A fifth fetch arriving here must be checked too, and a zero means the
    // helpers were renamed and BR-39 is ranging over nothing.
    expect(
      SITES.length,
      "expected exactly four `await fetch(` or `await retryTransient(` sites in scripts/board-ready.ts — " +
        "`gql`, `actorPermission`, `issueComments` (#3250) and `leaveRunMarker` (#4867). A new one must carry its own status check.",
    ).toBe(4);
  });

  test("BR-42: a --write run with nothing to move resolves no Status field", () => {
    // The Status field resolution and its two `EXIT_REFUSED` branches ran
    // whenever `--write` was passed, even with `moving.length === 0`. So a
    // correctly-idle run — every dependent already Ready, still blocked, or
    // claimed — against a board whose "Ready" column had been renamed exited
    // 2 instead of 0: a no-op success reported as a failure, red CI for a
    // scenario where nothing needed writing. The `blocking.length === 0` case
    // above already short-circuits; this one did not. Caught in review of
    // #1747.
    //
    // **Same shape as BS-38 on #1754**, found independently in the other
    // script one round earlier: a `--write` path doing setup work it does not
    // need and failing on it. Two files, one class.
    //
    // Source-ORDER, like BS-38 and for the same reason: `main()` needs a live
    // endpoint, and a mock deep enough to reach the resolution would assert
    // against its own fixture.
    // Anchored on the guard's own MESSAGE rather than on the shape of its
    // condition. The condition gained a second term in #1929 — a demotion is
    // a move, so a run whose only work is a demotion must NOT short-circuit —
    // and `/if \(moving\.length === 0\)/` stopped matching a guard that was
    // still there and still correct. A detector narrower than what it detects
    // reads as a missing guard, which is the louder half of that failure and
    // not the dangerous one; the dangerous one is the next rewording.
    const guard = code.search(/Nothing to move\. No issue changed\./);
    const resolve = code.search(/field\(name:\s*"Status"\)/);
    // Anti-vacuity, both halves — `-1 < anything` would satisfy the ordering
    // for free if either side were renamed away.
    expect(resolve, "the Status field must still be resolved somewhere").toBeGreaterThan(-1);
    expect(
      guard,
      "a `--write` run must short-circuit when nothing is moving",
    ).toBeGreaterThan(-1);
    // **And the short-circuit must count BOTH kinds of move** (#1929). With
    // only `moving.length === 0` a run that promotes nothing and demotes one
    // card returns before the Status field is resolved, so the demotion is
    // decided, logged, and never written — the lane stays wrong while the
    // job reports success, which is the exact defect this issue is about.
    const condition = code.slice(Math.max(0, guard - 400), guard);
    expect(
      condition,
      "the nothing-to-move guard must consider demotions as well as promotions, " +
        "or a demotion-only run exits before it can write anything",
    ).toMatch(/demoting\.length === 0/);
    expect(
      guard < resolve,
      "the nothing-to-move guard must come BEFORE the Status field is resolved, " +
        "or an idle run exits EXIT_REFUSED over a column it never needed to find",
    ).toBe(true);
  });

  test("BR-40: the detector finds every project-node read", () => {
    // Anti-vacuity for BR-41, and it counts CALL SITES: the definition is an
    // arrow assignment (`const itemsPage = (d: any) =>`), so it does not match
    // and must not be counted — a first version of this row expected 3 and
    // went red against a correct fix. Two reads of the frontier query exist,
    // the first page and every page after it, and both must be guarded; zero
    // means the helper was renamed and BR-41 is ranging over nothing.
    expect(
      (code.match(/itemsPage\(/g) ?? []).length,
      "expected exactly two `itemsPage(` CALL SITES — the first frontier page " +
        "and the pagination loop's next page. The arrow definition is not a call.",
    ).toBe(2);
  });

  test("BR-41: a project id that does not resolve refuses, it does not throw", () => {
    // `node(id:)` returns null for an id GitHub cannot resolve, and the
    // inline fragment resolves to an empty object for an id that exists but
    // is not a ProjectV2. Either is a SUCCESSFUL response — no `errors`, so
    // `gql()` returns normally — and `all.node.items` then threw
    // `TypeError: Cannot read properties of null`. A stale or mistyped
    // RUNGATE_PROJECT_ID crashed with a stack trace where every other
    // unreadable node in this file reports UNMEASURED and returns
    // EXIT_REFUSED. Caught in review of #1747; the same class BR-37 covers
    // on the `issue(number:)` path, at the site it did not reach.
    //
    // POPULATION: both reads of that query, not the one the finding named.
    const bare = [...code.matchAll(/\.node\.[A-Za-z_]/g)].map(m => m[0]);
    expect(
      bare,
      "an unguarded `.node.` dereference turns an unresolvable project id into " +
        "a TypeError instead of this file's own UNMEASURED refusal. Read it " +
        "through `itemsPage()` and refuse when it is null.",
    ).toEqual([]);
    // The positive half: the refusal must go through the same exit as every
    // other unreadable state here, not a bare throw.
    expect(
      code,
      "the unresolvable-project refusal must return EXIT_REFUSED",
    ).toMatch(/itemsPage\([\s\S]{0,700}?return EXIT_REFUSED;/);
  });

  test("BR-39: no response body is parsed before its status is read", () => {
    const unguarded = SITES.filter(at => {
      const after = code.slice(at);
      const parse = after.search(/await r\.json\(\)/);
      if (parse < 0) return false; // nothing parsed, nothing to guard
      // `r.ok` only: `gql`'s retry loop (#5051) reads `r.status` before the body,
      // which says nothing about whether the non-2xx refusal is still there.
      const check = after.search(/r\.ok\b/);
      return check < 0 || check > parse;
    });
    expect(
      unguarded.length,
      "a fetch whose body is parsed before `r.ok`/`r.status` is read turns an " +
        "expired PAT, a 403 rate limit and a 5xx into `data: undefined`, which " +
        "every caller dereferences as a bare TypeError instead of this file's " +
        "own UNMEASURED refusal. Read the status first.",
    ).toBe(0);
  });
});

/**
 * BR-93..BR-96 (#5051): `gql` retries a transient 502, 503 or 504 and nothing else.
 *
 * Three "Board — keep Ready full" runs died on one 502 each, leaving the cards
 * that event freed out of Ready until a later event. The script runs as a
 * subprocess against a loopback proxy in front of the fixture GitHub; the proxy
 * answers the first N `/graphql` requests with a scripted status and forwards
 * the rest, so no test reaches the network (P-055). What is observed is the
 * number of `/graphql` requests the script made, not only its exit code: a
 * 403 that is retried and then succeeds exits the same as one that is not.
 */
describe("BR-93..BR-96: gql retries a transient 5xx and nothing else", () => {
  const PROJECT = "PVT_fixture";
  const READY_OPT = "OPT_ready";
  const FIELD = "PVTSSF_status";
  const FAMILY = readBoardInputs(ROOT).milestonePrefix;
  if (FAMILY === null) throw new Error("board.milestonePrefix is unset in this repository's config");

  async function runWith(scripted: readonly number[], scriptedRest: readonly number[] = []) {
    const fake = startFakeGitHub({
      projectId: PROJECT,
      statusFieldId: FIELD,
      options: { Ready: READY_OPT, Backlog: "OPT_backlog", "In progress": "OPT_wip" },
      items: [
        { itemId: "PVTI_a", number: 101, status: "Backlog", blockedBy: 0, assignees: 0, milestone: `${FAMILY} Phase 6` },
      ],
      openIssues: [101],
      delivered: 20,
    });
    let graphql = 0;
    const queue = [...scripted];
    const restQueue = [...scriptedRest];
    let permission = 0;
    const proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/graphql") {
          graphql += 1;
          const status = queue.shift();
          // 200 scripts a GraphQL `errors` body; any other status a plain message body.
          if (status === 200) return Response.json({ errors: [{ message: "scripted-graphql-error" }] });
          if (status !== undefined) return Response.json({ message: "scripted" }, { status });
        }
        if (url.pathname.endsWith("/permission")) {
          permission += 1;
          const status = restQueue.shift();
          if (status !== undefined) return Response.json({ message: "scripted" }, { status });
        }
        return fetch(`${fake.url}${url.pathname}${url.search}`, {
          method: req.method,
          headers: req.headers,
          body: req.method === "GET" ? undefined : await req.text(),
        });
      },
    });
    try {
      const p = Bun.spawn(
        ["bun", join(ROOT, "scripts", "board-ready.ts"), "--repo", "o/n", "--project", PROJECT, "--actor", "someone", "--top-up", "--write"],
        {
          cwd: ROOT,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            BOARD_PROJECT_TOKEN: "fixture-token",
            RUNGATE_GITHUB_API_BASE: `http://127.0.0.1:${proxy.port}`,
          },
        },
      );
      const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      await p.exited;
      return { code: p.exitCode ?? -1, out: stdout + stderr, graphql, permission, writes: fake.writes };
    } finally {
      await proxy.stop(true);
      await fake.stop();
    }
  }

  test("BR-93: a 502 then a 200 returns the 200's data and the card is moved", async () => {
    const r = await runWith([502]);
    expect(r.code, r.out).toBe(0);
    expect(r.writes, r.out).toEqual([{ itemId: "PVTI_a", optionId: READY_OPT, fieldId: FIELD, projectId: PROJECT }]);
    // The retry is observed: the 502 plus every request the clean run makes.
    const clean = await runWith([]);
    expect(r.graphql, r.out).toBe(clean.graphql + 1);
  }, 60_000);

  test("BR-93: 503 and 504 are retried as well", async () => {
    for (const status of [503, 504]) {
      const r = await runWith([status]);
      expect(r.code, `${status}: ${r.out}`).toBe(0);
      expect(r.writes, r.out).toHaveLength(1);
    }
  }, 60_000);

  test("BR-94: a 5xx that outlasts every retry still throws the same error and writes nothing", async () => {
    const r = await runWith([502, 502, 502, 502, 502, 502]);
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain("502 from the GraphQL endpoint");
    expect(r.writes).toEqual([]);
    // Bounded: the first attempt plus a small fixed number of retries, never a loop.
    expect(r.graphql, r.out).toBe(4);
  }, 60_000);

  test("BR-95: a 403 and a 401 throw on the first response, with no second graphql request", async () => {
    for (const status of [403, 401]) {
      const r = await runWith([status]);
      expect(r.code, `${status}: ${r.out}`).not.toBe(0);
      expect(r.out).toContain(`${status} from the GraphQL endpoint`);
      expect(r.graphql, `${status}: ${r.out}`).toBe(1);
      expect(r.writes).toEqual([]);
    }
  }, 60_000);

  test("BR-97: the permission read retries a 502 and a 403 on it is not retried", async () => {
    // The REST read that runs before any board read (#5051 review): a transient
    // 502 there ended the run with the same symptom as one on the GraphQL call.
    const ok = await runWith([], [502]);
    expect(ok.code, ok.out).toBe(0);
    expect(ok.writes, ok.out).toHaveLength(1);
    expect(ok.permission, ok.out).toBe(2);
    const refused = await runWith([], [403]);
    expect(refused.code, refused.out).not.toBe(0);
    expect(refused.permission, refused.out).toBe(1);
    expect(refused.writes).toEqual([]);
  }, 60_000);

  test("BR-96: a GraphQL errors array on a 200 reads as today: thrown on the first response, not retried", async () => {
    const r = await runWith([200]);
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain("scripted-graphql-error");
    expect(r.graphql, r.out).toBe(1);
    expect(r.writes).toEqual([]);
  }, 60_000);
});

/**
 * BR-47..BR-52 — an issue that was **never blocked** can still reach Ready.
 *
 * #1842, G1. Everything above this line is the fan-out from a close, and the
 * fan-out answers exactly one question: what did THIS close free. An issue
 * with no dependencies appears in no `blocking` list, so no close can ever
 * mention it — and this file's own header said *"there is no 'became
 * unblocked' event"* while stopping one sentence short of the consequence.
 * For a repository whose next piece of work was never blocked there was no
 * event at all that could put it in Ready. The lane drained, and a person
 * refilled it with `board-mirror --ready --write`: Claim 7's third
 * falsification, *"a board state reachable only by someone running a command
 * by hand"*, surviving inside the mechanism written to remove it.
 *
 * ## What is NOT the gap, and the control that says so
 *
 * The decider. `isReady` has never asked whether an issue was once blocked —
 * only whether it is blocked NOW — so a never-blocked issue and a just-freed
 * one are the same input to it. BR-47 asserts that rather than assuming it,
 * because if the decider HAD been the gap then a candidate-source change
 * would move nothing and every structural row below would still be green.
 */
describe("BR-47..BR-52: an issue that was never blocked reaches Ready", () => {
  const src = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8");
  // A detector that reads a whole file reads its comments, and both the
  // script and the workflow now explain this change at length.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
  const yml = readFileSync(join(ROOT, ".github/workflows/board-ready.yml"), "utf-8");
  const ymlLive = yml.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");

  // THE CONTROL. Two inputs identical in every field the decider reads, and
  // the only difference is one the decider cannot see: whether anything ever
  // blocked them. Same verdict, so the gap is upstream of here.
  test("BR-47: the decider cannot tell a never blocked issue from a freed one", () => {
    const freed = dep({ number: 10, blockedByOpen: 0 });
    const neverBlocked = dep({ number: 11, blockedByOpen: 0 });
    const out = fanoutDecisions([freed, neverBlocked], "Ready");
    expect(out.map(d => d.move)).toEqual([true, true]);
    // The negative half, so the row above is not green because everything
    // moves: the same issue with a live blocker does not.
    const [held] = fanoutDecisions([dep({ number: 11, blockedByOpen: 1 })], "Ready");
    expect(held.move).toBe(false);
  });

  // THE GAP, as source. A second candidate source is only safe because it is
  // a SOURCE — both walks push into one array and converge on one mapping and
  // one decider, so a mutation of either reddens both modes. Two deciders
  // would agree on every input anybody tested and no behavioural case could
  // say which was live (`.claude/rules/checks-must-be-able-to-fail.md`).
  test("BR-48: the never blocked candidates come from a second source, not a second decider", () => {
    expect(
      code,
      "no repository-wide open-issue query was found — a close cannot reach an " +
        "issue nobody blocked, so without this the lane still needs a person",
    ).toContain("issues(first:100,after:$c,states:[OPEN])");
    for (const [sym, n] of [["candidates.map(", 1], ["fanoutDecisions(", 1], ["selectReady(", 1]] as const) {
      expect(
        (code.match(new RegExp(sym.replace(/[().\\]/g, "\\$&"), "g")) ?? []).length,
        `expected exactly ${n} \`${sym}\` in scripts/board-ready.ts — the two candidate ` +
          "sources must converge on one mapping and one decider, or a mutation of " +
          "either leaves the other mode holding the case up",
      ).toBe(n);
    }
  });

  // RUN, do not read. The argument guard sits before any network call, so
  // every refusal below is observable without a credential.
  test("BR-49: every source combination but NONE is accepted", () => {
    const run = (extra: string[]) =>
      Bun.spawnSync(["bun", "scripts/board-ready.ts", "--repo", "o/n", "--project", "PVT_x", ...extra], {
        cwd: ROOT,
        env: { ...process.env, BOARD_PROJECT_TOKEN: "" },
      });
    // The positive half: each accepted spelling gets PAST the source guard and
    // refuses on the credential instead — the same place BR-22 lands a valid
    // `--closed-issue`. Without this the refusal below is green for a reason
    // that has nothing to do with the flags.
    //
    // **BOTH is one of them now** (#1917). It used to be refused, on the true
    // observation that `--top-up` already contains every candidate a fan-out
    // can produce — and that refusal is what left a close unable to refill the
    // lane from the general pool. The two sets are merged rather than
    // concatenated (BR-55), so nothing is counted twice and neither source
    // loses silently.
    for (const extra of [["--top-up"], ["--closed-issue", "7"], ["--top-up", "--closed-issue", "7"]]) {
      const ok = run(extra);
      expect(new TextDecoder().decode(ok.stdout), `${extra.join(" ")} did not reach the credential`)
        .toContain("BOARD_PROJECT_TOKEN");
      expect(new TextDecoder().decode(ok.stderr)).not.toContain("at least one");
    }
    // NEITHER is still refused. An invocation with no source has nothing to
    // look at and must not quietly become either one.
    const p = run([]);
    expect(p.exitCode, "(no source) was not refused").toBe(2);
    expect(new TextDecoder().decode(p.stderr)).toContain("at least one");
  }, 30_000);

  // The trigger. A source nothing fires is a command somebody runs by hand
  // wearing a flag, which is the state this issue exists to leave.
  test("BR-50: an event that is not a close reaches the never blocked path", () => {
    const types = /types:\s*\[([^\]]*)\]/.exec(ymlLive)?.[1]?.split(",").map(s => s.trim().replace(/['"]/g, ""));
    expect(types, "no `types: [...]` found in board-ready.yml — this row would pass vacuously").toBeTruthy();
    expect(types).toContain("closed");
    expect(
      (types ?? []).filter(t => t !== "closed"),
      "every trigger is `closed`, so an issue nobody blocked still has no event " +
        "that can reach it and G1 is not done",
    ).not.toEqual([]);
    expect(ymlLive, "no trigger maps to --top-up").toContain("--top-up");
    // Jason: no schedules. Re-asserted here and not only in BR-12, because
    // the cheapest wrong fix for "nothing fires for an unblocked issue" is a
    // cron, and this is the row that would have to be deleted to add one.
    expect(ymlLive).not.toContain("schedule:");
    expect(ymlLive).not.toContain("cron:");
  });

  // SWEEP FOR THE SHAPE. A trigger type with no `case` arm exits 1 at
  // runtime, which is a red run nobody sees until that event fires in
  // production. Declared types and handled modes are compared as sets.
  test("BR-51: every declared trigger type has a mode arm", () => {
    const types = (/types:\s*\[([^\]]*)\]/.exec(ymlLive)?.[1] ?? "")
      .split(",").map(s => s.trim().replace(/['"]/g, "")).filter(s => s !== "");
    expect(types.length, "no trigger types parsed — this row would pass vacuously").toBeGreaterThan(1);
    // Every arm of the `case`, including the alternations `a|b|c)`.
    //
    // SPACES ROUND THE PIPES ARE OPTIONAL. The first spelling was
    // `[a-z|-]+`, and reformatting the arm to `a | b | c)` — which is what
    // `shfmt` does and what #1846 round 2 wrote by hand — made it match
    // nothing, so the row went red on a change that altered no behaviour.
    // A detector a reformat defeats is the second shape in
    // `.claude/rules/checks-must-be-able-to-fail.md`, and the direction it
    // failed in was loud rather than silent only by luck.
    const arms = new Set(
      [...ymlLive.matchAll(/^\s{10,}([a-z][a-z-]*(?:\s*\|\s*[a-z][a-z-]*)*)\)$/gm)]
        .flatMap(m => m[1].split("|").map(s => s.trim())),
    );
    expect(arms.size, "no `case` arms parsed — this row would pass vacuously").toBeGreaterThan(1);
    expect(
      types.filter(t => !arms.has(t)),
      "a trigger type with no arm in the mode `case` refuses at runtime — a red " +
        "run that first appears when that event fires in production. Add the arm " +
        "in the same edit as the trigger.",
    ).toEqual([]);
  });

  // #4878, as amended by the Decisions ruling (issuecomment-7860869153): a card
  // whose body edit frees it for Ready got no run, because `edited` was no
  // trigger. It is one now and EVERY edit, title or body, runs the top-up arm.
  // The only job-level `if:` is the trust gate's (#4883): it reads the gate job's
  // output and nothing about the event, so a title-only edit is a run, not a skip.
  const issuesTypes = (/types:\s*\[([^\]]*)\]/.exec(ymlLive)?.[1] ?? "")
    .split(",").map(s => s.trim().replace(/['"]/g, "")).filter(s => s !== "");
  /** One job's whole block, from its header to the next job or the end of the file. */
  const jobBlockOf = (text: string, name: string): string | undefined =>
    new RegExp(`^ {2}${name}:\\n((?:(?: {4}[^\\n]*)?\\n)*)`, "m").exec(text)?.[1];
  const liveOf = (text: string) => text.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");
  const rendered = liveOf(
    buildBoardReadyWorkflow({
      runsOn: '"ubuntu-24.04"',
      checkout: "actions/checkout@v4",
      setupBun: "oven-sh/setup-bun@0000000000000000000000000000000000000000",
      setupBunWith: '          bun-version-file: ".bun-version"',
      setupBunEnv: "",
      version: "9.9.9",
    }),
  );
  const fillBlock = jobBlockOf(ymlLive, BOARD_READY_JOB);
  const gateBlock = jobBlockOf(ymlLive, BOARD_READY_GATE_JOB);
  const renderedFill = jobBlockOf(rendered, BOARD_READY_JOB);
  const renderedGate = jobBlockOf(rendered, BOARD_READY_GATE_JOB);

  test("BR-85: the issues trigger includes `edited`", () => {
    expect(issuesTypes).toContain("edited");
  });

  test("BR-86: the only job-level `if:` is the trust gate's, so a title-only edit is a top-up run, not a skipped one", () => {
    expect(fillBlock, "the fill job was not found — this row would pass vacuously").toContain("steps:");
    expect(gateBlock, "the gate job was not found — this row would pass vacuously").toContain("steps:");
    expect(gateBlock).not.toMatch(/^ {4}if:/m);
    const conditions = [...(fillBlock ?? "").matchAll(/^ {4}if: (.*)$/gm)].map(m => m[1]);
    expect(conditions).toEqual([`needs.${BOARD_READY_GATE_JOB}.outputs.trusted == 'true'`]);
  });

  test("BR-87: edits arriving together queue and never cancel a run mid-write", () => {
    expect(fillBlock).toMatch(/^ {4}concurrency:\n {6}group: .*\n {6}cancel-in-progress: false\n/m);
  });

  test("BR-88: the `edited` mode reads the whole board, like the other issue events", () => {
    expect(ymlLive).toMatch(/^ {12}top-up \| [^\n]*\bedited\b[^\n]*\)$/m);
  });

  // #4883 claim 1: a run the gate refuses must not take the group's pending
  // place. A group on the workflow, or on a job that always starts, holds a
  // place for every run before any step can refuse it. Read off the RENDERED
  // workflow, so a change to the generator moves this row and not only the file.
  test("BR-89: the concurrency group is on the fill job, which a refused run never starts", () => {
    for (const [what, text, gate, fill] of [
      ["the committed file", ymlLive, gateBlock, fillBlock],
      ["the generator's output", rendered, renderedGate, renderedFill],
    ] as const) {
      expect(fill, `${what}: no fill job — this row would pass vacuously`).toContain("steps:");
      expect(text, `${what}: a workflow-level \`concurrency:\` takes a pending place for a refused run`).not.toMatch(/^concurrency:/m);
      expect(gate, `${what}: the gate job must start for every run, so it holds no group`).not.toContain("concurrency:");
      expect(fill, `${what}: the fill job must hold the group`).toMatch(/^ {4}concurrency:\n/m);
      expect(fill, `${what}: the fill job must wait for the gate`).toContain(`needs: ${BOARD_READY_GATE_JOB}`);
      expect(fill).toContain(`if: needs.${BOARD_READY_GATE_JOB}.outputs.trusted == 'true'`);
      expect(text.split("\n").filter(l => l.trimStart().startsWith("concurrency:")).length, `${what}: the group is in one place`).toBe(1);
    }
    expect(renderedGate).toContain("trusted: ${{ steps.gate.outputs.trusted }}");
    expect(renderedFill).toContain(`group: ${BOARD_READY_CONCURRENCY_GROUP}`);
  });

  // #4883 claim 2: a newer run replaces the pending one in a group, and the
  // replaced run's `--closed-issue` or `--moving-issue` is gone with it. A run
  // that names its event keys on that event and its issue.
  test("BR-90: one shared group; a report-only dispatch keys its own so it cannot drop a write", () => {
    for (const fill of [fillBlock, renderedFill]) {
      const group = /^ {6}group: (.*)$/m.exec(fill ?? "")?.[1] ?? "";
      expect(group, "no group expression — this row would pass vacuously").not.toBe("");
      expect(group.startsWith("${{ ") && group.endsWith(" }}"), "the group is one `${{ … }}` expression").toBe(true);
      const js = group.slice(4, -3);
      const groupOf = new Function("github", "inputs", `return ${js};`) as (...a: unknown[]) => string;
      const evalGroup = (github: object, inputs: object = {}) => groupOf(github, inputs);
      const issues = (action: string, number: number) => ({ event_name: "issues", event: { action, issue: { number } } });
      for (const action of ["closed", "assigned", "opened", "reopened", "labeled", "unassigned", "edited", "milestoned"]) {
        expect(evalGroup(issues(action, 10)), `${action} shares the one group`).toBe("board-ready");
        expect(evalGroup(issues(action, 11)), `${action} on another issue shares it too`).toBe("board-ready");
      }
      expect(evalGroup({ event_name: "milestone", event: { action: "edited" } })).toBe("board-ready");
      for (const mode of ["closed", "top-up"]) {
        expect(evalGroup({ event_name: "workflow_dispatch", event: {} }, { mode, issue: "7", write: true }), `${mode} write`).toBe("board-ready");
        expect(evalGroup({ event_name: "workflow_dispatch", event: {} }, { mode, issue: "7", write: false }), `${mode} report-only`).toBe("board-ready-report");
      }
    }
  });

  // The generator comment used to say a dropped pending run "loses nothing".
  // For a closed or assigned run that is false, and the comment says what is true.
  test("BR-91: the generator says a replaced pending run is covered by the replacing run, and a report-only dispatch has its own group", () => {
    const src = readFileSync(join(ROOT, "lib/scaffold/board-ready-workflow.ts"), "utf-8");
    // The header comment, not the constant's own doc (which also says it).
    const header = src.slice(0, src.indexOf("export const BOARD_READY_WORKFLOW_FILE"));
    expect(header).not.toMatch(/so a dropped PENDING run\s*\n \*\s+loses nothing\./);
    expect(header).toContain("--top-up` holds every candidate");
    expect(header).not.toContain("over-fill Ready by up to one cap");
    // And the comment the consumer's generated file carries.
    const ymlRaw = readFileSync(join(ROOT, ".github/workflows/board-ready.yml"), "utf-8");
    expect(ymlRaw).toContain("the replacing run's");
    expect(ymlRaw).not.toContain("over-fill Ready by up to one cap");
    expect(ymlRaw).not.toContain("# One run at a time:");
  });

  // #4883 claim 3: a consumer copy from before the move carries the group at the
  // top of the workflow; the merge must not keep it beside the job's group.
  test("BR-92: a consumer copy ends with the group in one place, at job level", () => {
    const consumerCopy = [
      "# Managed by rungate — do not edit.",
      "name: Board — keep Ready full from the events the repo already emits",
      "",
      "on:",
      "  issues:",
      "    types: [closed, assigned, unassigned, opened, reopened, milestoned, demilestoned, labeled, unlabeled, edited]",
      "",
      "permissions:",
      "  contents: read",
      "  issues: write",
      "",
      "# One run at a time: occupancy is read once and written later.",
      "concurrency:",
      "  group: board-ready",
      "  cancel-in-progress: false",
      "",
      "jobs:",
      `  ${BOARD_READY_JOB}:`,
      '    runs-on: "ubuntu-24.04"',
      "    steps:",
      "      - id: gate",
      "        run: echo old",
      "",
    ].join("\n");
    const generated = buildBoardReadyWorkflow({
      runsOn: '"ubuntu-24.04"',
      checkout: "actions/checkout@v4",
      setupBun: "oven-sh/setup-bun@0000000000000000000000000000000000000000",
      setupBunWith: '          bun-version-file: ".bun-version"',
      setupBunEnv: "",
      version: "9.9.9",
    });
    const merged = mergeManagedWorkflow(consumerCopy, generated);
    expect(merged.split("\n").filter(l => l.trimStart().startsWith("concurrency:")).length, "the group is in two places").toBe(1);
    expect(merged).not.toMatch(/^concurrency:/m);
    expect(merged).toMatch(/^ {4}concurrency:\n/m);
    // The write must not refuse over the lines the merge withdrew.
    const write = resolveManagedWrite(consumerCopy, generated);
    expect(write.refusal, "the re-scaffold refuses over the withdrawn group").toBeNull();
    expect(write.revokedGrants.map(r => r.section)).toEqual(["concurrency"]);
    // A consumer who named `concurrency` in ci.workflowOverrides keeps their block.
    const claimed = mergeManagedWorkflow(consumerCopy, generated, ["concurrency"]);
    expect(claimed).toMatch(/^concurrency:/m);
    // The consumer's intro comment goes with the block it introduced.
    expect(merged).not.toContain("# One run at a time: occupancy is read once and written later.");
    // A block the harness did not write (another group, or cancelling) is the consumer's, and stays.
    for (const own of ["  group: my-own-group\n  cancel-in-progress: false", "  group: board-ready\n  cancel-in-progress: true"]) {
      const theirs = consumerCopy.replace("  group: board-ready\n  cancel-in-progress: false", own);
      expect(theirs, "the fixture did not change").not.toBe(consumerCopy);
      expect(mergeManagedWorkflow(theirs, generated), `a consumer block ${own} was withdrawn`).toMatch(/^concurrency:/m);
    }
  });

  // ai-review round 1 of #1846, and it was right. Occupancy is read ONCE per
  // run and the write happens later, so two overlapping runs each compute
  // `slots = cap - occupied` from the same snapshot and each promote that
  // many — Ready ends up over its cap with no warning, which is the property
  // BR-52 below is there to protect. The race existed under `closed` alone
  // and needed two closes in the same few seconds; the four added types
  // cluster during any triage session, so the widening is what obliges the
  // group. Asserted rather than left to the reviewer who widens it next.
  test("BR-53: two events cannot race past the cap for a never blocked issue", () => {
    expect(
      ymlLive,
      "the workflow has no `concurrency:` group, so two issue events seconds " +
        "apart each read the same occupancy and each promote `cap - occupied` " +
        "items. The cap is what makes top-up safe on an ordinary event; without " +
        "serialisation it is advisory.",
    ).toMatch(/^ {4}concurrency:/m);
    expect(ymlLive).toMatch(/group:.*'board-ready'/);
    // `cancel-in-progress: true` would cancel the RUNNING job, which can be
    // mid-write — the one thing here that is not a pure function of live
    // state. A superseded PENDING run costs nothing and is not what this
    // forbids.
    expect(
      ymlLive,
      "cancel-in-progress must be false: the running job can be part-way " +
        "through its writes, and every run re-reads live state anyway, so " +
        "cancelling the one in flight is the only option that loses anything.",
    ).toMatch(/cancel-in-progress:\s*false/);
  });

  /**
   * BR-54 — no input can become a FLAG on the way to the script.
   *
   * ai-review round 2 of #1846. The step built `SOURCE="--closed-issue $ISSUE"`
   * and expanded it unquoted at the call site, under a comment of mine saying
   * both composed variables came from a closed set. True of `MODE` and
   * `WRITE`; false of the only one that mattered. `ISSUE` is the
   * `workflow_dispatch` free-text input — `type: string`, no validation — so a
   * dispatch with `issue: "7 --write"` and the write box UNCHECKED word-split
   * into `--closed-issue`, `7`, `--write`, and a run the operator asked to
   * report performed real board mutations.
   *
   * **The script cannot defend against this.** By the time it reads `argv` the
   * tokens are separate and `arg("closed-issue")` sees a valid `7`. The
   * workflow is the only place the property exists, so this is the only place
   * it can be asserted.
   *
   * CENSUSED OVER THE WHOLE `run:` BLOCK, not over the line that was wrong.
   * A repair to the one spelling is the fourth shape in
   * `.claude/rules/checks-must-be-able-to-fail.md`: the next composed
   * variable somebody adds re-makes this exactly.
   */
  test("BR-54: nothing a never blocked top-up run reads can word-split into a flag", () => {
    // The LAST `run:` block in the file — the step that invokes the script.
    const at = ymlLive.lastIndexOf("run: |");
    expect(at, "no `run: |` block found — this row would pass vacuously").toBeGreaterThan(-1);
    const block = ymlLive.slice(at);
    expect(block, "the censused block is not the one that invokes the command").toContain(
      "bunx rungate@",
    );
    // Strip every correctly-quoted expansion, then anything left that still
    // looks like one is unquoted. `"${args[@]}"` and `"$ISSUE"` go; a bare
    // `$SOURCE` or `$WRITE` on an argument line stays.
    //
    // **`\"` FIRST, and it is not a detail.** The warning lines here spell
    // an embedded quote as `\"$MODE\"`, and a naive `"[^"]*"` closes its
    // span on the backslash-quote — which left `$MODE` sitting OUTSIDE the
    // stripped text and reported two correctly-quoted expansions as bare.
    // Caught by this row going red against the fix it was written for, which
    // is the only reason it was not relaxed instead.
    const stripped = block
      .split("\n")
      .filter(l => !/^\s*#/.test(l))
      .join("\n")
      .replace(/\\"/g, "Q")
      .replace(/"[^"\n]*"/g, '""');
    const bare = [...stripped.matchAll(/\$\{?[A-Za-z_][A-Za-z0-9_]*/g)].map(m => m[0]);
    expect(
      bare,
      "an unquoted expansion in the invocation block. `ISSUE` is free text from " +
        "`workflow_dispatch` with no validation, so a value of `7 --write` " +
        "word-splits into its own argv token and flips the script into write " +
        "mode for an operator who asked for a report. Build the arguments in an " +
        "array and expand it as `\"${args[@]}\"`.",
    ).toEqual([]);
    // The positive half, so the row above cannot go green by matching nothing:
    // the number is validated as digits BEFORE it reaches the array.
    expect(
      block,
      "the issue number must be refused unless it is digits — quoting alone " +
        "makes `7 --write` one argument the script then rejects, which is a " +
        "worse error message for the same bug",
    ).toMatch(/\*\[!0-9\]\*/);
    expect(block, "the arguments must be expanded as a quoted array").toContain('"${args[@]}"');
  });

  // The bound, named where the source is. Top-up's eligible set is the
  // 36-of-46 population `lib/board-ready-rule.ts` was written about; without
  // the cap this mode is "move the backlog to Ready" on every issue event.
  test("BR-52: what a never blocked issue is promoted against is the cap, not the whole backlog", () => {
    const at = code.search(/const selection = selectReady\(/);
    expect(at, "`selectReady` must still bound what top-up promotes").toBeGreaterThan(-1);
    expect(
      code.slice(0, at),
      "the cap must be computed from live throughput before the selection, or " +
        "top-up promotes every eligible open issue",
    ).toMatch(/readyCap\(throughput\)/);
    // And the occupancy it is measured against is the whole board's, read
    // before this point — not the candidate list's.
    expect(code.slice(0, at)).toMatch(/occupied\+\+/);
  });
});

/**
 * BR-55..BR-58 — a close that freed nothing still refills Ready.
 *
 * `closed` is the one event that reliably FREES a slot in this lane, and it
 * was the one event that could not refill it from the general pool: the
 * workflow ran `--closed-issue` there and `--top-up` on the other four types,
 * and the script refused both together. So when the closed issue was blocking
 * nothing, the lane dropped by one and stayed there.
 *
 * Measured 2026-11-08. #1889 closed at 22:02:10Z; run `42528160275` reported
 * `#1889 was blocking nothing. No issue changed.` — correct for what it was
 * asked. The lane then read `Ready 1 of 2 SHORT` with 33 unblocked and
 * unclaimed candidates, and a hand-run `mode=top-up -f write=true` moved
 * `#1157 -> Ready` within seconds (run `42530702081`).
 *
 * THE CONTROL IS BR-58, and it is why the fix is not "always top up and drop
 * the fan-out": a close that WAS blocking something must still name every
 * issue it freed, which is the only thing the fan-out contributes that the
 * top-up cannot.
 */
describe("BR-55..BR-58: a close that freed nothing still refills Ready", () => {
  const src = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
  const yml = readFileSync(join(ROOT, ".github/workflows/board-ready.yml"), "utf-8");
  const ymlLive = yml.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");
  /**
   * The `closed)` arm alone, comments already gone.
   *
   * It counts `case`/`esac` rather than matching to the first `;;`, because
   * this arm CONTAINS a nested `case "$ISSUE" in` that validates the number
   * and the first `;;` in the text belongs to that one. The first spelling
   * here matched to it, so both rows below went red against a correct
   * workflow — the second shape in `.claude/rules/checks-must-be-able-to-fail.md`,
   * loud by luck. Indentation is not read at all, so `shfmt` cannot move it.
   */
  const armsOf = (): Map<string, string> => {
    // SCOPED TO `case "$MODE"`. The file holds a second `case` — the trust
    // gate's `case "$perm" in admin|maintain|write)` — whose arms match the
    // same label pattern, so an unscoped parse reported `admin`, `maintain`
    // and `write` as mode arms passing no candidate source. True of them, and
    // nothing to do with this lane.
    const all = ymlLive.split("\n");
    const start = all.findIndex(l => /^\s*case\s+"\$MODE"\s+in\s*$/.test(l));
    const lines: string[] = [];
    for (let d = 0, i = start < 0 ? all.length : start + 1; i < all.length; i++) {
      const l = all[i] ?? "";
      if (/^\s*case\s/.test(l)) d++;
      else if (/^\s*esac\s*$/.test(l)) {
        if (d === 0) break;
        d--;
      }
      lines.push(l);
    }
    const arms = new Map<string, string>();
    for (let i = 0; i < lines.length; i++) {
      // BR-51's own arm-label pattern, alternations and optional spaces round
      // the pipes included, so a `shfmt` reformat cannot empty this map.
      const m = /^\s{10,}([a-z][a-z-]*(?:\s*\|\s*[a-z][a-z-]*)*)\)$/.exec(lines[i] ?? "");
      if (m === null) continue;
      const body: string[] = [];
      let depth = 0;
      for (const l of lines.slice(i + 1)) {
        if (/^\s*case\s/.test(l)) depth++;
        else if (/^\s*esac\s*$/.test(l)) depth--;
        else if (/^\s*;;\s*$/.test(l) && depth === 0) break;
        body.push(l);
      }
      for (const nm of (m[1] ?? "").split("|").map(s => s.trim())) arms.set(nm, body.join("\n"));
    }
    return arms;
  };
  const closedArm = armsOf().get("closed") ?? "";

  // THE DEFECT, behaviourally. A close that freed nothing contributes no
  // candidate, and the run must still have the general pool to draw from.
  test("BR-55: a close that freed nothing still leaves the general pool to promote from", () => {
    const pool = [{ number: 10 }, { number: 11 }, { number: 12 }];
    const freedNothing = mergeCandidateSources([], pool);
    expect(
      freedNothing.candidates.map(c => c.number),
      "a close that was blocking nothing must still consider every open issue — " +
        "this is the whole of #1917, and without it the lane stays one short",
    ).toEqual([10, 11, 12]);
    expect(freedNothing.freed.size, "nothing was freed, so nothing may be named as freed").toBe(0);
    // THE NEGATIVE HALF. Without the top-up source the same close produces
    // nothing, which is exactly the behaviour measured on #1889 — so the row
    // above is not green because the merge returns its input whatever happens.
    expect(mergeCandidateSources([], []).candidates).toEqual([]);
  });

  // MERGED, NOT CONCATENATED. The two sets overlap by construction —
  // `states:[OPEN]` contains every OPEN issue a `blocking` list can produce —
  // and handing the decider the same issue twice lets one close count against
  // the cap twice.
  test("BR-56: an issue reached by both sources is one candidate, not two", () => {
    const both = mergeCandidateSources([{ number: 10 }], [{ number: 10 }, { number: 11 }]);
    expect(
      both.candidates.map(c => c.number),
      "an issue in both the blocking list and the open-issue list must appear ONCE — " +
        "twice lets a single close consume two slots of the cap",
    ).toEqual([10, 11]);
    // Close-freed first, so the log names what this event freed before the
    // pool it was topped up from.
    expect(mergeCandidateSources([{ number: 11 }], [{ number: 10 }]).candidates.map(c => c.number))
      .toEqual([11, 10]);
    // ANTI-VACUITY: distinct numbers are both kept, so the row above is not
    // green because the merge drops the second list.
    expect(mergeCandidateSources([{ number: 10 }], [{ number: 11 }]).candidates.map(c => c.number))
      .toEqual([10, 11]);
    // A node with no number is unreadable rather than duplicate, and two of
    // them must not collapse into one.
    expect(mergeCandidateSources([], [{}, {}] as { number?: unknown }[]).candidates.length).toBe(2);
  });

  // THE WIRING. A merge nothing calls with two populated lists is a function
  // with no caller, and the workflow is where the close learns to top up.
  test("BR-57: the close event passes BOTH sources, quoted", () => {
    expect(closedArm, "no `closed)` arm was parsed — this row would pass vacuously").not.toBe("");
    expect(
      closedArm,
      "the `closed` arm must pass --top-up as well as --closed-issue, or a close " +
        "that unblocked nothing leaves Ready one short until a person runs a command",
    ).toContain("--top-up");
    // BR-54's property, at the site #1917 adds. `$ISSUE` is the
    // `workflow_dispatch` free-text input; unquoted it word-splits into flags.
    expect(closedArm, "--closed-issue must take a QUOTED $ISSUE").toContain('--closed-issue "$ISSUE"');
    expect(closedArm).not.toMatch(/--closed-issue\s+\$ISSUE/);
    // And the script accepts the pair rather than refusing it.
    expect(
      code,
      "the source guard must refuse only when NEITHER source is given",
    ).toMatch(/if \(!topUp && rawClosed === null\)/);
    expect(code, "both walks must feed the one merge").toContain("mergeCandidateSources(closeNodes, openNodes)");
  });

  // THE CONTROL. The fan-out contributes no candidate the top-up lacks, so
  // "always top up and drop the fan-out" passes every row above. What it
  // loses is the reporting: a close must still name every issue it freed,
  // moved or not, where a top-up names only the movers.
  test("BR-58: a close that WAS blocking something still names every issue it freed", () => {
    const freedTwo = mergeCandidateSources([{ number: 10 }, { number: 11 }], [{ number: 12 }]);
    expect(
      [...freedTwo.freed].sort((a, b) => a - b),
      "the issues this close freed must be identified, or the log cannot name them",
    ).toEqual([10, 11]);
    expect(freedTwo.freed.has(12), "an issue the close did not free is not freed").toBe(false);
    // The log keys on that set, and on nothing else. `freed` is empty on a
    // pure top-up and holds every candidate on a pure fan-out, so this one
    // expression is what both modes always did.
    expect(
      code,
      "the log must name a non-moving candidate when this close freed it — " +
        "dropping the fan-out would silently stop reporting what a close unblocked",
    ).toMatch(/if \(!freed\.has\(dec\.number\) && !dec\.move\) continue;/);
    // And the workflow must still ask for it.
    expect(
      closedArm,
      "the `closed` arm must still pass --closed-issue — replacing it with --top-up " +
        "alone promotes the same issues and stops saying what the close freed",
    ).toContain("--closed-issue");
  });

  // ai-review round 1 of #1919, and it was right. `BLOCKING_QUERY` has no
  // `states:` filter where `TOP_UP_QUERY` asks for `[OPEN]`, so once the two
  // sources merge, a close whose `blocking` list holds an already-closed
  // dependent puts a CLOSED issue in `candidates`. Counting the merged array
  // in a line that calls every member an open issue reports a number no query
  // returned — and it only became wrong when both sources could run at once,
  // which is this change.
  //
  // Source-ORDER, like BR-42 and BR-52 and for the same reason: `main()`
  // needs a live endpoint, and a mock deep enough to reach this line would
  // assert against its own fixture.
  test("BR-60: each source's summary counts that source, not the merged set", () => {
    const line = /Top-up: \$\{([^}]*)\}\.?\s*open issue\(s\) considered/.exec(code);
    expect(line, "no top-up summary line found — this row would pass vacuously").not.toBeNull();
    expect(
      line?.[1],
      "the top-up summary must count the nodes the OPEN-issue query returned. " +
        "`candidates` is the merged set and can hold CLOSED dependents from the " +
        "blocking list, which no `states:[OPEN]` query ever returned.",
    ).toBe("openNodes.length");
    // The other half of the same line, so the fix is not one-sided: the close
    // reports what it was BLOCKING, which is true whatever state those are in.
    expect(
      code,
      "the close summary must not claim to have freed issues that were already closed",
    ).toMatch(/#\$\{closed\} closed, blocking \$\{freed\.size\} issue\(s\)/);
  });

  // SWEEP FOR THE SHAPE, and this row exists because the battery for the four
  // above found it: deleting `--top-up` from the `assigned)` arm left every
  // case green, and that arm would then pass no candidate source at all. The
  // script refuses such a run with `pass at least one of` — a red run that
  // first appears when that event fires in production, which is exactly what
  // BR-51 says about an arm that does not exist. BR-51 asks whether the arm is
  // there; this asks whether it does anything.
  //
  // It is the shape #1917 makes reachable: BOTH sources are legal now, so the
  // guard that used to refuse a second flag no longer refuses anything except
  // NONE, and NONE is per-arm rather than per-file.
  test("BR-59: every mode arm passes at least one candidate source", () => {
    const arms = armsOf();
    expect(
      arms.size,
      "no mode arms parsed — this row would pass vacuously",
    ).toBeGreaterThan(3);
    const sourceless = [...arms]
      .filter(([, body]) => !/--top-up|--closed-issue/.test(body))
      .map(([n]) => n);
    expect(
      sourceless,
      "a mode arm that passes neither --top-up nor --closed-issue refuses at runtime " +
        "with `pass at least one of`, so the lane silently stops refilling for that " +
        "event. BOTH sources are legal; NEITHER is not.",
    ).toEqual([]);
  });
});

// ── BR-72..BR-78: main() is EXECUTED, against a fixture endpoint ──────────
//
// #1935. Every case above this line either calls a library function or reads
// this script's source text. Ten `readFileSync` census assertions police
// `scripts/board-ready.ts`, and BR-21/BR-22 do spawn it — but both stop at a
// guard that sits before the first network call, so no case has ever observed
// a promotion or a demotion happening.
//
// What a source census cannot see, in the reviewer's own example: a later
// edit passes every gathered board item into `incumbentDecisions` rather than
// the ones gated by `holds`, or looks the demotion target up in `itemOf`
// rather than in `readyIncumbents`. Both leave every census assertion green,
// because both are correct functions called with the wrong argument.
//
// The endpoint is `test/helpers/fake-github.ts`, bound on loopback, and the
// script reaches it through `RUNGATE_GITHUB_API_BASE` — which refuses any
// host that is not loopback, because this run carries a board-writing
// credential (BR-78).
describe("BR-72: the script runs end to end and its writes are observed", () => {
  const PROJECT = "PVT_fixture";
  const READY_OPT = "OPT_ready";
  const BACKLOG_OPT = "OPT_backlog";
  const FIELD = "PVTSSF_status";
  // The focus every end-to-end case sits in (#2037). The script reads the
  // engine prefix from this repository's own config, so the family is READ
  // from that config here too, never typed: a literal went stale the day the
  // milestones were renamed from Pipeline to Engine (#2124).
  const FAMILY = readBoardInputs(ROOT).milestonePrefix;
  if (FAMILY === null) throw new Error("board.milestonePrefix is unset in this repository's config");
  const FOCUS = `${FAMILY} Phase 6`;

  function plan(over: Partial<FakePlan> = {}): FakePlan {
    return {
      projectId: PROJECT,
      statusFieldId: FIELD,
      options: { Ready: READY_OPT, Backlog: BACKLOG_OPT, "In progress": "OPT_wip" },
      items: [],
      openIssues: [],
      delivered: 20,
      ...over,
    };
  }

  /**
   * **`Bun.spawn`, never `Bun.spawnSync`, and this is the whole reason the
   * first cut of this block hung.** The fixture server lives in THIS process,
   * so a synchronous spawn blocks the event loop that has to answer its
   * requests: the script waits on a reply nobody can send and the suite waits
   * on the script. A deadlock, not a slow test — and it reads as the script
   * hanging rather than as the harness doing it.
   */
  async function run(
    fake: FakeGitHub,
    args: readonly string[],
    cwd: string = ROOT,
    // BR-84 runs a mutant copy of the script through the same harness.
    script: string = join(ROOT, "scripts", "board-ready.ts"),
  ): Promise<{ code: number; out: string }> {
    const p = Bun.spawn(
      ["bun", script, "--repo", "o/n", "--project", PROJECT, "--actor", "someone", ...args],
      {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          BOARD_PROJECT_TOKEN: "fixture-token",
          RUNGATE_GITHUB_API_BASE: fake.url,
        },
      },
    );
    const [stdout, stderr] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    await p.exited;
    const out = stdout + stderr;
    // **Asserted on every run, not just the ones that look wrong.** A query
    // the fixture does not recognise comes back as a GraphQL error, which the
    // script converts into a refusal — and a refusal looks exactly like a
    // board with nothing to move. Without this the whole block could be green
    // having promoted nothing, for an instrument reason.
    expect(fake.unknownQueries, `the fixture did not recognise a query:\n${out}`).toEqual([]);
    return { code: p.exitCode ?? -1, out };
  }

  test("BR-73: one promotable card produces exactly one write, to the Ready option", async () => {
    const fake = startFakeGitHub(
      plan({
        items: [{ itemId: "PVTI_a", number: 101, status: "Backlog", blockedBy: 0, assignees: 0, milestone: FOCUS }],
        openIssues: [101],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      // THE ASSERTION THIS ISSUE EXISTS FOR: which item, to which option —
      // not that a mutation happened. `toEqual` on the whole array is the
      // coverage statement too: one write observed of one write expected, so
      // `0 of 1` and `1 of 1` are different failures.
      expect(fake.writes, out).toEqual([
        { itemId: "PVTI_a", optionId: READY_OPT, fieldId: FIELD, projectId: PROJECT },
      ]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  // SC-2786 (#2431), end to end through the real script. Held fixed: two
  // backlog cards in the focus, unblocked and unclaimed, and a throughput
  // that leaves room for both (60 delivered in 14 days is a depth of 2). What varies is which files their bodies name
  // and what an open pull request changes.
  const naming = (...files: string[]) => `## Files this will change\n\n${files.map(f => `- \`${f}\``).join("\n")}\n`;
  const card = (itemId: string, number: number, body: string) =>
    ({ itemId, number, status: "Backlog", blockedBy: 0, assignees: 0, milestone: FOCUS, body }) as const;

  test("SC-2786: control — two cards naming different files are both promoted", async () => {
    const fake = startFakeGitHub(
      plan({ items: [card("PVTI_a", 101, naming("lib/a.ts")), card("PVTI_b", 102, naming("lib/b.ts"))], openIssues: [101, 102], delivered: 60 }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes.map(w => w.itemId).sort(), out).toEqual(["PVTI_a", "PVTI_b"]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("SC-2786: two cards naming the same file — one fill promotes only the first, and names why", async () => {
    const fake = startFakeGitHub(
      plan({ items: [card("PVTI_a", 101, naming("lib/a.ts")), card("PVTI_b", 102, naming("lib/a.ts"))], openIssues: [101, 102], delivered: 60 }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes.map(w => w.itemId), out).toEqual(["PVTI_a"]);
      expect(out).toContain("#102 eligible but passed over: it names lib/a.ts, which #101 (picked this fill) holds");
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("SC-2786: a card naming a file an open pull request changes is not promoted", async () => {
    const fake = startFakeGitHub(
      plan({
        items: [card("PVTI_a", 101, naming("lib/a.ts"))],
        openIssues: [101],
        openPullRequests: [{ number: 300, files: ["lib/a.ts"] }],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes, out).toEqual([]);
      expect(out).toContain("which PR #300 holds");
    } finally {
      await fake.stop();
    }
  }, 60_000);

  // #4439: a pull request of 192 files, the last of them lib/z.ts, read 100 to a page.
  const bigPrFiles = [
    ...Array.from({ length: 191 }, (_, i) => `lib/f${i}.ts`),
    "lib/z.ts",
  ];

  test("SC-2786: a card naming a PR's 192nd file is not promoted — every page is held", async () => {
    const fake = startFakeGitHub(
      plan({
        items: [card("PVTI_a", 101, naming("lib/z.ts"))],
        openIssues: [101],
        openPullRequests: [{ number: 300, files: bigPrFiles }],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes, out).toEqual([]);
      expect(out).toContain("which PR #300 holds");
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("SC-2741: a card naming none of a 192-file PR's files is promoted", async () => {
    const fake = startFakeGitHub(
      plan({
        items: [card("PVTI_a", 101, naming("lib/a.ts"))],
        openIssues: [101],
        openPullRequests: [{ number: 300, files: bigPrFiles }],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes, out).toHaveLength(1);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("SC-2786: a PR whose second page cannot be read is UNMEASURED and nothing is written", async () => {
    const fake = startFakeGitHub(
      plan({
        items: [card("PVTI_a", 101, naming("lib/a.ts"))],
        openIssues: [101],
        openPullRequests: [{ number: 300, files: bigPrFiles, unreadableLaterPage: true }],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(2);
      expect(fake.writes, out).toEqual([]);
      expect(out).toContain("UNMEASURED — PR #300");
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("SC-2786: a card naming a file a claimed issue names is not promoted", async () => {
    const fake = startFakeGitHub(
      plan({
        items: [
          { ...card("PVTI_w", 90, naming("lib/a.ts")), status: "In progress", assignees: 1 },
          card("PVTI_a", 101, naming("lib/a.ts")),
        ],
        openIssues: [90, 101],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes, out).toEqual([]);
      expect(out).toContain("which #90 (in progress) holds");
    } finally {
      await fake.stop();
    }
  }, 60_000);

  // #3250: board-ready reads an issue's files the way work-status
  // does — the body's, or else the newest trusted `rungate:files` comment's
  // (#3192). Held fixed: candidate #101 in the focus naming lib/a.ts, a depth
  // of 2, and one other issue whose body names NO file and whose only list is
  // a marked comment. What varies is where that issue sits, what its comment
  // names, and who wrote it.
  const UNNAMED = "## Files this will change\n\nNot named yet.\n";
  const markedComment = (login: string, association: string, type: "User" | "Bot", ...files: string[]): FakeComment => ({
    body: `${FILES_MARKER}\n${files.map(f => `- \`${f}\``).join("\n")}\n`,
    association,
    login,
    type,
  });
  const OWNER_A = markedComment("hornjason", "OWNER", "User", "lib/a.ts");
  const BOT_A = markedComment("github-actions[bot]", "NONE", "Bot", "lib/a.ts");
  const DRIVE_BY_A = markedComment("drive-by", "NONE", "User", "lib/a.ts");
  const readyHolder = (comments: readonly FakeComment[]): FakeItem => ({
    itemId: "PVTI_r",
    number: 95,
    status: "Ready",
    blockedBy: 0,
    assignees: 0,
    milestone: FOCUS,
    body: UNNAMED,
    comments,
  });
  const besideReady = (comments: readonly FakeComment[], extra: readonly FakeItem[] = []): FakePlan =>
    plan({
      items: [readyHolder(comments), card("PVTI_a", 101, naming("lib/a.ts")), ...extra],
      openIssues: [95, 101, ...extra.map(i => i.number)],
      delivered: 60,
    });

  test("#3250: control — a Ready card's marked comment naming another file leaves the candidate promotable", async () => {
    // The room exists: without this, the blocked case below could be a full
    // lane rather than a held file.
    const fake = startFakeGitHub(besideReady([markedComment("hornjason", "OWNER", "User", "lib/b.ts")]));
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes.map(w => w.itemId), out).toEqual(["PVTI_a"]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("#3250: a Ready card whose files are named only in a trusted marked comment blocks a candidate sharing one", async () => {
    // Both trusted authors: a maintainer, and the workflow bot whose
    // association reads NONE and is trusted by login and type together.
    for (const comment of [OWNER_A, BOT_A]) {
      const fake = startFakeGitHub(besideReady([comment]));
      try {
        const { code, out } = await run(fake, ["--top-up", "--write"]);
        expect(code, out).toBe(0);
        expect(fake.writes, `${comment.login}\n${out}`).toEqual([]);
        expect(out, comment.login).toContain(
          "#101 eligible but passed over: it names lib/a.ts, which #95 (in Ready) holds",
        );
        expect(fake.commentReads, `${comment.login}: comments read`).toEqual([95]);
      } finally {
        await fake.stop();
      }
    }
  }, 60_000);

  test("#3250: the same marker from an untrusted author does not block it, and the output says it was ignored", async () => {
    const fake = startFakeGitHub(besideReady([DRIVE_BY_A]));
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes.map(w => w.itemId), out).toEqual(["PVTI_a"]);
      expect(out).toContain(`#95: ignored a ${FILES_MARKER} comment by drive-by (NONE)`);
      // Read, then refused by author — not skipped unread, which would print
      // nothing and reach the same write.
      expect(fake.commentReads).toEqual([95]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("#3250: every list board-ready holds files for reads the marker — in progress, and the candidate itself", async () => {
    // Three lists decide a held file: Ready cards (above), claimed issues, and
    // the candidates being picked. Each is wired separately, so each is run.
    const claimedHolder: FakeItem = {
      itemId: "PVTI_w",
      number: 90,
      status: "In progress",
      blockedBy: 0,
      assignees: 1,
      milestone: FOCUS,
      body: UNNAMED,
      comments: [OWNER_A],
    };
    const inProgress = startFakeGitHub(
      plan({ items: [claimedHolder, card("PVTI_a", 101, naming("lib/a.ts"))], openIssues: [90, 101], delivered: 60 }),
    );
    try {
      const { code, out } = await run(inProgress, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(inProgress.writes, out).toEqual([]);
      expect(out).toContain("#101 eligible but passed over: it names lib/a.ts, which #90 (in progress) holds");
    } finally {
      await inProgress.stop();
    }
    const candidate = startFakeGitHub(
      plan({
        items: [
          { ...claimedHolder, body: naming("lib/a.ts"), comments: [] },
          { ...card("PVTI_c", 102, UNNAMED), comments: [OWNER_A] },
        ],
        openIssues: [90, 102],
        delivered: 60,
      }),
    );
    try {
      const { code, out } = await run(candidate, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(candidate.writes, out).toEqual([]);
      expect(out).toContain("#102 eligible but passed over: it names lib/a.ts, which #90 (in progress) holds");
    } finally {
      await candidate.stop();
    }
  }, 60_000);

  test("#3250: comments are read only for an issue whose body names no file and that has comments", async () => {
    // #95 needs a read. #101 names its files in the body and has a comment;
    // #96 names nothing and has no comment. Neither is worth a request.
    const fake = startFakeGitHub(
      besideReady(
        [OWNER_A],
        [{ itemId: "PVTI_q", number: 96, status: "Ready", blockedBy: 0, assignees: 0, milestone: FOCUS, body: UNNAMED }],
      ),
    );
    try {
      const { code, out } = await run(fake, ["--top-up"]);
      expect(code, out).toBe(0);
      expect(fake.commentReads, out).toEqual([95]);
    } finally {
      await fake.stop();
    }
    const commented = startFakeGitHub(
      plan({
        items: [readyHolder([OWNER_A]), { ...card("PVTI_a", 101, naming("lib/a.ts")), comments: [OWNER_A] }],
        openIssues: [95, 101],
        delivered: 60,
      }),
    );
    try {
      const { code, out } = await run(commented, ["--top-up"]);
      expect(code, out).toBe(0);
      expect(commented.commentReads, `a body naming files was read for comments anyway:\n${out}`).toEqual([95]);
    } finally {
      await commented.stop();
    }
  }, 60_000);

  test("#3250: a comment read that fails is UNMEASURED, and nothing is written", async () => {
    // Two issues need a read: claimed #90 first, then Ready card #95.
    const claimedUnnamed: FakeItem = {
      itemId: "PVTI_w",
      number: 90,
      status: "In progress",
      blockedBy: 0,
      assignees: 1,
      milestone: FOCUS,
      body: UNNAMED,
      comments: [OWNER_A],
    };
    const fake = startFakeGitHub({ ...besideReady([OWNER_A], [claimedUnnamed]), commentReadStatus: 502 });
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      // 2 is `EXIT_REFUSED`; the script runs `main` on import, so it is spelled here.
      expect(code, out).toBe(2);
      expect(fake.writes, out).toEqual([]);
      expect(out).toContain("UNMEASURED — the comments of #90 could not be read");
      // A 502 is retried three times (#5051), then the first failure ends the
      // reading: no request is spent on #95.
      expect(fake.commentReads, out).toEqual([90, 90, 90, 90]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  // #3250 review, round 2: a 200 whose body is not JSON — a proxy's or captive
  // portal's page — is unreadable too. It refused only for a non-2xx status;
  // a 200 reached an unguarded `r.json()`, and the SyntaxError ended the run
  // with a stack trace instead of this file's refusal. Both REST reads that
  // answer `null` for UNMEASURED are held to it.
  test("#3250: a comment read answered 200 with an HTML page is UNMEASURED, and nothing is written", async () => {
    const fake = startFakeGitHub({ ...besideReady([OWNER_A]), htmlFor: "comments" });
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(out).not.toContain("SyntaxError");
      expect(code, out).toBe(2);
      expect(fake.writes, out).toEqual([]);
      expect(out).toContain("UNMEASURED — the comments of #95 could not be read");
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("#3250: a permission read answered 200 with an HTML page refuses as UNMEASURED", async () => {
    const fake = startFakeGitHub({ ...besideReady([OWNER_A]), htmlFor: "permission" });
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(out).not.toContain("SyntaxError");
      expect(code, out).toBe(2);
      expect(fake.writes, out).toEqual([]);
      expect(out).toContain('permission "UNMEASURED"');
      expect(fake.commentReads, out).toEqual([]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("#3250: a marker past the first page of comments is read", async () => {
    // A hundred unmarked comments, then the trusted marker as the 101st, so
    // only a read that pages finds it.
    const chatter: FakeComment[] = Array.from({ length: 100 }, (_, k) => ({
      body: `note ${k}`,
      association: "OWNER",
      login: "hornjason",
      createdAt: `2026-11-30T00:${String(Math.floor(k / 60)).padStart(2, "0")}:${String(k % 60).padStart(2, "0")}Z`,
    }));
    const fake = startFakeGitHub(besideReady([...chatter, { ...OWNER_A, createdAt: "2026-12-01T00:00:00Z" }]));
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes, out).toEqual([]);
      expect(out).toContain("#101 eligible but passed over: it names lib/a.ts, which #95 (in Ready) holds");
      expect(fake.commentReads, "two pages of #95's comments").toEqual([95, 95]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("#3250: a mutant that drops the comment read lets the candidate through", async () => {
    // The script's own wiring, mutated and observed: the reader answers no
    // comments, so #95 reads as naming nothing and #101 is promoted beside it
    // on the board the real script refuses to seat it on.
    const src = readFileSync(join(ROOT, "scripts", "board-ready.ts"), "utf-8");
    const site = "issueComments(token, apiBase, repo, n)";
    expect(src.split(site).length - 1, "the comment read moved; re-point this mutation at it").toBe(1);
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "board-ready-comments-mutant-")));
    const fake = startFakeGitHub(besideReady([OWNER_A]));
    try {
      mkdirSync(join(tmp, "scripts"));
      writeFileSync(join(tmp, "scripts", "board-ready.ts"), src.replace(site, "Promise.resolve([])"));
      symlinkSync(join(ROOT, "lib"), join(tmp, "lib"));
      const { code, out } = await run(fake, ["--top-up", "--write"], ROOT, join(tmp, "scripts", "board-ready.ts"));
      expect(code, `the mutant did not run to completion:\n${out}`).toBe(0);
      // It wrote — so it loaded, read the board and selected.
      expect(fake.writes.map(w => w.itemId), out).toEqual(["PVTI_a"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      await fake.stop();
    }
  }, 60_000);

  test("BR-74: the negative control — the same board, that card blocked, writes nothing", async () => {
    // ONE VARIABLE DIFFERS from BR-73: `blockedBy`. Same fixture, same
    // invocation, same credential — so a green BR-73 cannot be a script that
    // promotes everything it is shown.
    const fake = startFakeGitHub(
      plan({
        items: [{ itemId: "PVTI_a", number: 101, status: "Backlog", blockedBy: 1, assignees: 0 }],
        openIssues: [101],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes, out).toEqual([]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("BR-80: --project-root names the tree the config is read from (#1968)", async () => {
    // Claim 2. Run from a directory with no rungate config, the same board and
    // the same invocation, differing in the flag alone: without it the engine
    // family is UNMEASURED naming the empty directory; with it the family is
    // read from the named tree and nothing is UNMEASURED.
    const fake = startFakeGitHub(
      plan({
        items: [{ itemId: "PVTI_a", number: 101, status: "Backlog", blockedBy: 1, assignees: 0 }],
        openIssues: [101],
      }),
    );
    // Real path: macOS hands back /var/… and the child's cwd reads /private/var/….
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "board-ready-elsewhere-")));
    try {
      const without = await run(fake, ["--top-up"], elsewhere);
      expect(without.out, `the control did not miss the config:\n${without.out}`).toContain(
        `no rungate config under ${elsewhere}`,
      );
      const flagged = await run(fake, ["--top-up", "--project-root", ROOT], elsewhere);
      expect(flagged.code, flagged.out).toBe(0);
      expect(flagged.out, `the flag was parsed and ignored:\n${flagged.out}`).not.toContain("no rungate config under");
      const bare = await run(fake, ["--top-up", "--project-root"], elsewhere);
      expect(bare.out, "a bare flag was read as the current directory").toContain("UNMEASURED: --project-root");
      // 2 is `EXIT_REFUSED`; the script runs `main` on import, so it is spelled here.
      expect(bare.code).toBe(2);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
      await fake.stop();
    }
  }, 60_000);

  // #2165: the generated board-ready.yml names no project id (SC-2745), so
  // the published CLI has to find the board in the project's own config.
  async function runWithout(fake: FakeGitHub, args: readonly string[]): Promise<{ code: number; out: string }> {
    const p = Bun.spawn(["bun", join(ROOT, "scripts", "board-ready.ts"), "--repo", "o/n", "--actor", "someone", ...args], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, BOARD_PROJECT_TOKEN: "fixture-token", RUNGATE_GITHUB_API_BASE: fake.url },
    });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    await p.exited;
    return { code: p.exitCode ?? -1, out: stdout + stderr };
  }

  /** A project root whose config is this repository's, with `board.id` set to `id` (or removed). */
  function treeWithBoard(id: string | null): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "board-ready-config-")));
    const config = JSON.parse(readFileSync(join(ROOT, ".claude", "rungate", "config.json"), "utf-8"));
    if (id === null) delete config.board.id;
    else config.board.id = id;
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify(config, null, 2));
    return root;
  }

  test("BR-81: without --project the board is board.id from config, and --project still wins (#2165)", async () => {
    const promotable = plan({
      items: [{ itemId: "PVTI_a", number: 101, status: "Backlog", blockedBy: 0, assignees: 0, milestone: FOCUS }],
      openIssues: [101],
    });
    const configured = treeWithBoard(PROJECT);
    const unconfigured = treeWithBoard(null);
    const elsewhere = treeWithBoard("PVT_not_the_fixture");
    let fake = startFakeGitHub(promotable);
    try {
      const read = await runWithout(fake, ["--top-up", "--write", "--project-root", configured]);
      expect(read.code, read.out).toBe(0);
      expect(fake.writes, read.out).toEqual([{ itemId: "PVTI_a", optionId: READY_OPT, fieldId: FIELD, projectId: PROJECT }]);
      await fake.stop();

      fake = startFakeGitHub(promotable);
      const missing = await runWithout(fake, ["--top-up", "--project-root", unconfigured]);
      expect(missing.code, missing.out).toBe(2);
      expect(missing.out).toMatch(/UNMEASURED: .*--project.*board\.id/);
      expect(fake.writes).toEqual([]);
      await fake.stop();

      fake = startFakeGitHub(promotable);
      const flagged = await runWithout(fake, ["--top-up", "--write", "--project", PROJECT, "--project-root", elsewhere]);
      expect(flagged.code, flagged.out).toBe(0);
      expect(fake.writes.map(w => w.projectId), "config overrode an explicit --project").toEqual([PROJECT]);
    } finally {
      for (const d of [configured, unconfigured, elsewhere]) rmSync(d, { recursive: true, force: true });
      await fake.stop();
    }
  }, 90_000);

  test("SC-2854 (#3948): board-ready prints one `UNSET: board.readyFloor` line with the key unset, and none with it set", async () => {
    // The script's own call site: `readyFloorUnsetLine` is covered as a function in
    // test/board-ready-rule.test.ts, and deleting the `console.log` of it here leaves that green.
    // ONE variable differs between the two trees: `board.readyFloor`.
    const treeWithFloor = (floor: number | null): string => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "board-ready-floor-")));
      const config = JSON.parse(readFileSync(join(ROOT, ".claude", "rungate", "config.json"), "utf-8"));
      config.board.id = PROJECT;
      if (floor === null) delete config.board.readyFloor;
      else config.board.readyFloor = floor;
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify(config, null, 2));
      return root;
    };
    const board = plan({
      items: [{ itemId: "PVTI_a", number: 101, status: "Backlog", blockedBy: 0, assignees: 0, milestone: FOCUS }],
      openIssues: [101],
    });
    const unset = treeWithFloor(null);
    const set = treeWithFloor(4);
    let fake = startFakeGitHub(board);
    try {
      const without = await runWithout(fake, ["--top-up", "--project-root", unset]);
      expect(without.code, without.out).toBe(0);
      expect(without.out.match(/UNSET: board\.readyFloor/g) ?? [], without.out).toHaveLength(1);
      await fake.stop();

      fake = startFakeGitHub(board);
      const withFloor = await runWithout(fake, ["--top-up", "--project-root", set]);
      expect(withFloor.code, withFloor.out).toBe(0);
      expect(withFloor.out).not.toMatch(/UNSET: board\.readyFloor/);
    } finally {
      for (const d of [unset, set]) rmSync(d, { recursive: true, force: true });
      await fake.stop();
    }
  }, 90_000);

  test("BR-75: a blocked incumbent of Ready is demoted, by its OWN item id", async () => {
    // The demotion path, and the one that carries both mutations #1935 names.
    // The write target comes from `readyIncumbents`, gathered on the `holds`
    // predicate during the board walk — NOT from `itemOf`, which is built
    // from the CANDIDATE walk.
    //
    // **It runs as a fan-out, and that is what makes the two maps differ.**
    // On a `--top-up` the candidate walk returns every open issue, so `itemOf`
    // happens to contain the incumbent too and a run that looked the target up
    // there would behave identically — the case would be green against the
    // wrong lookup. A `--closed-issue` run walks only that close's dependents,
    // so `itemOf` is empty here while the card still has to be demoted. One
    // fixture, two maps that disagree, which is the only arrangement in which
    // either mutation is observable.
    const fake = startFakeGitHub(
      plan({
        items: [{ itemId: "PVTI_b", number: 202, status: "Ready", blockedBy: 2, assignees: 0 }],
        openIssues: [],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--closed-issue", "9", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes, out).toEqual([
        { itemId: "PVTI_b", optionId: BACKLOG_OPT, fieldId: FIELD, projectId: PROJECT },
      ]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("BR-76: an unblocked incumbent of Ready is left alone", async () => {
    // The negative control for BR-75. One variable differs — `blockedBy` —
    // and the mode, the board and the invocation are identical.
    const fake = startFakeGitHub(
      plan({
        items: [{ itemId: "PVTI_b", number: 202, status: "Ready", blockedBy: 0, assignees: 0, milestone: FOCUS }],
        openIssues: [202],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--closed-issue", "9", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes, out).toEqual([]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("BR-77: without --write the same board is decided and nothing is written", async () => {
    // The dry run reaches every decision BR-73 does — it says it would
    // promote — and sends no mutation. So `writes: []` in BR-74 and BR-76 is
    // a decision not to write, not a run that never got that far.
    const fake = startFakeGitHub(
      plan({
        items: [{ itemId: "PVTI_a", number: 101, status: "Backlog", blockedBy: 0, assignees: 0, milestone: FOCUS }],
        openIssues: [101],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up"]);
      expect(code, out).toBe(0);
      expect(out).toContain("1 issue(s) would be promoted");
      expect(fake.writes, out).toEqual([]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("#2430 / ADR-035 row 1a: a payload-phase incumbent and an unplaced one keep their slots; a held-out unplaced one is demoted, end to end", async () => {
    // BR-76's board. Before #2430 the payload incumbent (#1764 was this card)
    // was demoted because engine work was open elsewhere; ADR-021 makes phase
    // an order, not a gate. ADR-035 makes an unplaced card stay too, unless it
    // carries needs-criterion or the status-view label.
    const fake = startFakeGitHub(
      plan({
        items: [
          { itemId: "PVTI_b", number: 202, status: "Ready", blockedBy: 0, assignees: 0, milestone: "Convergence Phase 3" },
          { itemId: "PVTI_d", number: 404, status: "Ready", blockedBy: 0, assignees: 0, milestone: null, labels: [NEEDS_CRITERION_LABEL] },
          { itemId: "PVTI_e", number: 505, status: "Ready", blockedBy: 0, assignees: 0, milestone: null },
          { itemId: "PVTI_c", number: 303, status: "In progress", blockedBy: 0, assignees: 1, milestone: FOCUS },
        ],
        openIssues: [202, 303, 404, 505],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--closed-issue", "9", "--write"]);
      expect(code, out).toBe(0);
      expect(out, "the run still says what the focus is").toContain(`Focus: ${FOCUS}`);
      expect(fake.writes, out).toEqual([
        { itemId: "PVTI_d", optionId: BACKLOG_OPT, fieldId: FIELD, projectId: PROJECT },
      ]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("#2430: an eligible card in a later phase is promoted, end to end", async () => {
    // BR-73's board with the focus held by a claimed card: #101 is eligible
    // and sits in a later phase. Before #2430 it waited; now it is placed
    // work, and the claimed card in the focus does not hold it back.
    const fake = startFakeGitHub(
      plan({
        items: [
          { itemId: "PVTI_a", number: 101, status: "Backlog", blockedBy: 0, assignees: 0, milestone: `${FAMILY} Phase 7` },
          { itemId: "PVTI_c", number: 303, status: "In progress", blockedBy: 0, assignees: 1, milestone: FOCUS },
        ],
        openIssues: [101, 303],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(out, "a later phase is not a reason to wait").not.toContain("held out of Ready");
      expect(fake.writes, out).toEqual([
        { itemId: "PVTI_a", optionId: READY_OPT, fieldId: FIELD, projectId: PROJECT },
      ]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("ADR-035 row 1a: a top-up with no placed work draws the unplaced cards, and holds the held-out ones back, end to end", async () => {
    const card = (number: number, labels: readonly string[], milestone: string | null) => ({
      itemId: `PVTI_${number}`,
      number,
      status: "Backlog",
      blockedBy: 0,
      assignees: 0,
      milestone,
      labels,
    });
    const fake = startFakeGitHub(
      plan({
        delivered: 0,
        items: [
          card(101, [STATUS_VIEW_LABEL], null),
          card(102, [NEEDS_CRITERION_LABEL], null),
          card(103, [], null),
        ],
        openIssues: [101, 102, 103],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(out, "each held-out card is named with the label that holds it (SC-2831)").toContain(
        `#101 (${STATUS_VIEW_LABEL}) #102 (${NEEDS_CRITERION_LABEL})`,
      );
      expect(out, "the unplaced card the scope lets in is named as unplaced (SC-2831)").toMatch(
        /Unplaced issues eligible for Ready[^]*\n {4}#103\n/,
      );
      expect(fake.writes, out).toEqual([{ itemId: "PVTI_103", optionId: READY_OPT, fieldId: FIELD, projectId: PROJECT }]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("SC-2831 (#3409): a top-up names an unplaced card already in Ready, the way work-status does, though it moves nothing", async () => {
    const fake = startFakeGitHub(
      plan({
        delivered: 0,
        items: [
          { itemId: "PVTI_505", number: 505, status: "Ready", blockedBy: 0, assignees: 0, milestone: null },
          { itemId: "PVTI_606", number: 606, status: "Backlog", blockedBy: 0, assignees: 0, milestone: null },
          { itemId: "PVTI_707", number: 707, status: "Ready", blockedBy: 0, assignees: 1, milestone: null },
          { itemId: "PVTI_808", number: 808, status: "Ready", blockedBy: 1, assignees: 0, milestone: null },
        ],
        openIssues: [505, 606, 707, 808],
      }),
    );
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(out, "the incumbent is named as unplaced beside the card that moves").toMatch(
        /Unplaced issues eligible for Ready[^]*\n {4}(#505 #606|#606 #505)\n/,
      );
      const named = /Unplaced issues eligible for Ready[^]*?\n {4}(#[\d #]+)\n/.exec(out)?.[1]?.split(" ").sort();
      expect(named, "a claimed Ready card (#707) and a blocked one (#808) are not pickable, so work-status does not name them").toEqual(["#505", "#606"]);
    } finally {
      await fake.stop();
    }
  }, 60_000);

  // ── BR-82..BR-84: the expedite label survives argv → selection (#1973) ──
  //
  // BR-72..BR-81 run the script, and none of them hands it a labelled issue.
  // So nothing observed `board.expediteLabel` travelling from the config the
  // script reads, through its label pass, into `selectReady` — or the scope
  // argument the script hands `workNextReading`. Those are the script's own
  // wiring; `test/board-ready-rule.test.ts` covers the functions they feed.
  //
  // Depth 1 (`delivered: 0` reads as a throughput of zero, and `readyCap`
  // floors at one), so exactly one card moves and the label decides which.
  // The labelled card is the HIGHEST number of the three, so the ordinary
  // order can never pick it: a green BR-82 is not the default order agreeing
  // by accident, and BR-83 shows what the default order does pick.
  const EXPEDITE = readExpediteLabel(ROOT);
  if (EXPEDITE === null) throw new Error("board.expediteLabel is unset in this repository's config");

  function expediteBoard(labelled: boolean): FakePlan {
    const card = (number: number, labels: readonly string[] = []) => ({
      itemId: `PVTI_${number}`,
      number,
      status: "Backlog",
      blockedBy: 0,
      assignees: 0,
      milestone: FOCUS,
      labels,
    });
    // Depth is the throughput cap raised to `board.readyFloor` (#3915 sets it
    // to 5 in this repository's config). Four cards already in Ready leave one
    // free slot at any floor up to 5, so exactly one card still moves.
    const held = [201, 202, 203, 204].map((n) => ({ ...card(n), status: "Ready" }));
    return plan({
      delivered: 0,
      items: [card(101), card(102), card(103, labelled ? [EXPEDITE!] : []), ...held],
      openIssues: [101, 102, 103],
    });
  }
  const promoted = (itemId: string) => [{ itemId, optionId: READY_OPT, fieldId: FIELD, projectId: PROJECT }];

  test("BR-82: the card carrying the expedite label is the one promoted, through the script", async () => {
    const fake = startFakeGitHub(expediteBoard(true));
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes, out).toEqual(promoted("PVTI_103"));
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("BR-83: the same board without the label promotes in the ordinary order", async () => {
    // ONE variable differs from BR-82: the label on #103. Same board, depth
    // and invocation, so BR-82's write is the label's doing.
    const fake = startFakeGitHub(expediteBoard(false));
    try {
      const { code, out } = await run(fake, ["--top-up", "--write"]);
      expect(code, out).toBe(0);
      expect(fake.writes, out).toEqual(promoted("PVTI_101"));
    } finally {
      await fake.stop();
    }
  }, 60_000);

  test("BR-84: the scope the script passes decides BR-82 — a mutant passing SLICE on a top-up honours nothing", async () => {
    // The script's own wiring, mutated and observed. `--top-up` considers
    // every open issue, so the script passes `COMPLETE`; a fan-out sees one
    // close's dependents and passes `SLICE`, under which the label has no
    // denominator and promotes nothing (round 2 of #1971). This copy passes
    // `SLICE` unconditionally and is run on BR-82's exact board.
    const src = readFileSync(join(ROOT, "scripts", "board-ready.ts"), "utf-8");
    const site = 'topUp ? "COMPLETE" : "SLICE"';
    expect(src.split(site).length - 1, "the scope argument moved; re-point this mutation at it").toBe(1);
    // The mutant sits in a scratch tree whose `lib` is this repository's, so
    // its `../lib/...` imports resolve. If they did not, it would die on module
    // resolution, and a refusal reads like a run that chose not to write —
    // which is why the assertions below need a WRITE, not an absence of one.
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "board-ready-scope-mutant-")));
    const fake = startFakeGitHub(expediteBoard(true));
    try {
      mkdirSync(join(tmp, "scripts"));
      writeFileSync(join(tmp, "scripts", "board-ready.ts"), src.replace(site, '"SLICE"'));
      symlinkSync(join(ROOT, "lib"), join(tmp, "lib"));
      const { code, out } = await run(fake, ["--top-up", "--write"], ROOT, join(tmp, "scripts", "board-ready.ts"));
      expect(code, `the mutant did not run to completion:\n${out}`).toBe(0);
      expect(out, "the mutant never reached the label reading").toContain("only a slice of the candidates");
      // It wrote — so it loaded, read the board and selected — and what it
      // wrote is BR-83's card, not BR-82's.
      expect(fake.writes, out).toEqual(promoted("PVTI_101"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      await fake.stop();
    }
  }, 60_000);

  test("BR-78: the endpoint override refuses a host that is not loopback", async () => {
    // The variable that makes this suite possible also redirects a request
    // carrying a ProjectsV2 PAT. A non-loopback value must stop the run
    // BEFORE the credential is used, and must not quietly fall back to the
    // live API — a silent fallback discards the operator's intent, and the
    // loud refusal is the only reading that distinguishes the two.
    for (const bad of ["https://evil.example.com", "http://169.254.169.254", "not a url", "file:///etc"]) {
      const p = Bun.spawnSync(
        ["bun", "scripts/board-ready.ts", "--repo", "o/n", "--project", PROJECT, "--actor", "someone", "--top-up", "--write"],
        {
          cwd: ROOT,
          env: { ...process.env, BOARD_PROJECT_TOKEN: "fixture-token", RUNGATE_GITHUB_API_BASE: bad },
        },
      );
      const out = new TextDecoder().decode(p.stdout) + new TextDecoder().decode(p.stderr);
      expect(p.exitCode, `${bad} was not refused:\n${out}`).toBe(2);
      expect(out, bad).toContain("RUNGATE_GITHUB_API_BASE");
    }
  }, 60_000);

  test("BR-79: resolveApiBase accepts loopback and the live default, and only those", () => {
    // The predicate's own population, so the spawned cases above do not have
    // to enumerate it. Exported from the script because the script itself
    // cannot be imported — it ends in `process.exit`.
    expect(resolveApiBase(undefined).base).toBe("https://api.github.com");
    expect(resolveApiBase("   ").base).toBe("https://api.github.com");
    expect(resolveApiBase("http://127.0.0.1:8080").base).toBe("http://127.0.0.1:8080");
    expect(resolveApiBase("http://localhost:3000/").base).toBe("http://localhost:3000");
    // IPv6, BOTH readings, because round 1 of this PR's review found a bare
    // `::1` sitting in the allowed list unreachable: WHATWG parsing requires
    // the brackets, so the unbracketed form throws before any comparison and
    // an entry for it is a host form a reader believes is handled.
    expect(resolveApiBase("http://[::1]:8080").base).toBe("http://[::1]:8080");
    expect(resolveApiBase("http://::1").base, "the bare form is not a URL at all").toBeNull();
    for (const bad of ["https://api.github.com.evil.test", "http://10.0.0.1", "ftp://127.0.0.1"]) {
      expect(resolveApiBase(bad).base, bad).toBeNull();
      expect(resolveApiBase(bad).why, bad).toContain("RUNGATE_GITHUB_API_BASE");
    }
  });
});

/**
 * #2430: an incumbent no phase places is demoted; a placed one keeps its slot.
 *
 * ADR-013 row 8 demoted any card outside the active milestone, so a payload
 * card (#1764 was one) lost its slot while engine work was open. ADR-021
 * decision 1 (Jason, 2026-11-18): phases order work; they do not gate it. Now
 * only a card in no phase milestone is demoted, unless it carries the
 * expedite label, and a blocked card still goes back for its blocker. Each
 * case is one variable away from a control.
 */
describe("#2430: Ready's incumbents are held to a placed phase", () => {
  const scope = (title: string | null) => ({
    active: activeMilestone(title === null ? [] : [{ milestone: title }], "Zqengine"),
    expediteLabel: "zq-expedite-fixture",
    holdLabels: [] as string[],
  });

  test("#2430: an unblocked card in a payload milestone stays while engine work is open", () => {
    const [d] = incumbentDecisions(
      [inc({ number: 1764, milestone: "Payload Phase 3" })],
      "Ready",
      scope("Zqengine Phase 6"),
    );
    expect(d.demote, "a payload phase is placed work; the phase is an order, not a gate").toBe(false);
  });

  test("#2430: an unblocked card in a later engine phase stays", () => {
    const [d] = incumbentDecisions(
      [inc({ number: 1717, milestone: "Zqengine Phase 9" })],
      "Ready",
      scope("Zqengine Phase 6"),
    );
    expect(d.demote).toBe(false);
  });

  test("ADR-035 row 1a: an unplaced card in Ready keeps its slot, and its reason names it unplaced", () => {
    const out = incumbentDecisions(
      [
        inc({ number: 9, milestone: null, labels: ["engine"] }),
        inc({ number: 10, milestone: "Focus: hooks" }),
      ],
      "Ready",
      scope("Zqengine Phase 6"),
    );
    expect(out.map(d => d.demote), "ADR-035 decision 4: no pre-emption, and no milestone is no longer a reason").toEqual([
      false,
      false,
    ]);
    for (const d of out) {
      expect(d.why).toContain("unplaced");
      expect(d.why, "never the placed-phase sentence for a card no phase places").not.toContain("in a placed phase");
    }
  });

  test("ADR-035 row 1a: an unplaced card that carries needs-criterion or the status-view label is demoted, with THAT reason", () => {
    for (const label of [NEEDS_CRITERION_LABEL, STATUS_VIEW_LABEL]) {
      const [d] = incumbentDecisions(
        [inc({ number: 9, milestone: null, labels: [label] })],
        "Ready",
        scope("Zqengine Phase 6"),
      );
      expect(d.demote, `${label} holds an unplaced card out of Ready`).toBe(true);
      if (d.demote) {
        expect(d.why).toContain(label);
        expect(d.why, "the old reason said it has no milestone").not.toContain("no milestone");
        expect(d.to, "the destination is laneFor's backwards lane").toBe(
          laneFor({ kind: "issue_blocked_in_ready" }).lane!,
        );
      }
    }
  });

  test("ADR-035 row 1a: a PLACED needs-criterion carrier in Ready is untouched (ADR-035 decision 3)", () => {
    const [d] = incumbentDecisions(
      [inc({ number: 3202, milestone: "Zqengine Phase 7", labels: [NEEDS_CRITERION_LABEL] })],
      "Ready",
      scope("Zqengine Phase 7"),
    );
    expect(d.demote).toBe(false);
  });

  test("#2430: a card carrying the expedite label stays wherever it comes from", () => {
    const [d] = incumbentDecisions(
      [inc({ number: 9, milestone: null, labels: ["zq-expedite-fixture"] })],
      "Ready",
      scope("Zqengine Phase 6"),
    );
    expect(d.demote, "the expedite lane is the one way in for unplaced work").toBe(false);
  });

  test("#2430 / ADR-035 row 1a: with no focus at all, placed, expedite and unplaced work all stay", () => {
    const out = incumbentDecisions(
      [
        inc({ number: 1, milestone: "Zqengine Phase 6" }),
        inc({ number: 2, labels: ["zq-expedite-fixture"] }),
        inc({ number: 3, milestone: null }),
      ],
      "Ready",
      scope(null),
    );
    expect(out.map(d => d.demote), "the decision no longer reads the focus, and unplaced work stays").toEqual([
      false,
      false,
      false,
    ]);
  });

  test("#2430: a blocked card is demoted ONCE, for the blocker, whatever its phase", () => {
    const [d] = incumbentDecisions(
      [inc({ number: 3, milestone: "Payload Phase 3", blockedByOpen: 1 })],
      "Ready",
      scope("Zqengine Phase 6"),
    );
    expect(d.demote).toBe(true);
    if (d.demote) expect(d.why).toContain("blocker");
  });
});

/**
 * #2047, ADR-014 row 4: the scaffold writes board-ready.yml, and this
 * repository's copy is the generated one.
 *
 * The board's identity is read from the checked-out config by the published
 * CLI (#2165), so the file carries no project id and no project URL. This is
 * half of the criterion for this area; board-intake.yml is #2166's.
 */
describe("#2047: board-ready.yml is generated and names no board", () => {
  const yml = readFileSync(join(ROOT, ".github/workflows/board-ready.yml"), "utf-8");
  const live = yml.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");
  const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")).version as string;

  test("the committed file is the generator's, and says so", () => {
    expect(yml, "board-ready.yml is not the generated copy").toMatch(/^(?:# generated-sha: [0-9a-f]+\n)?# Managed by rungate/);
    const generated = buildBoardReadyWorkflow({
      runsOn: '"ubuntu-24.04"',
      checkout: "actions/checkout@v4",
      setupBun: "oven-sh/setup-bun@0000000000000000000000000000000000000000",
      setupBunWith: '          bun-version-file: ".bun-version"',
      setupBunEnv: "",
      version: "9.9.9",
    });
    // The two run bodies are the generator's text, byte for byte, indented.
    for (const body of [buildBoardReadyGateScript(), buildBoardReadyScript(version)]) {
      const indented = body.trimEnd().split("\n").map(l => (l === "" ? "" : `          ${l}`)).join("\n");
      expect(yml, "a run: body in board-ready.yml is not the generator's").toContain(indented);
    }
    expect(generated).toContain(`bunx rungate@9.9.9 ${BOARD_READY_COMMAND} "\${args[@]}"`);
  });

  // Review of #2453: the run bodies were held and the triggers were not, so
  // the committed `on:` block drifted from the generator's with this row
  // green. The `on:` block takes no option, so it is compared whole.
  test("the committed on: block is the generator's, trigger for trigger and in order", () => {
    const onBlock = (text: string) => /^on:\n((?:[ \t].*\n|\n)*?)(?=^\S)/m.exec(text)?.[1]?.trimEnd() ?? null;
    const generated = buildBoardReadyWorkflow({
      runsOn: '"ubuntu-24.04"',
      checkout: "actions/checkout@v4",
      setupBun: "oven-sh/setup-bun@0000000000000000000000000000000000000000",
      setupBunWith: '          bun-version-file: ".bun-version"',
      setupBunEnv: "",
      version: "9.9.9",
    });
    expect(onBlock(generated), "no on: block parsed from the generator").not.toBeNull();
    expect(onBlock(yml)).toBe(onBlock(generated));
  });

  test("it calls the published CLI at the generating version, and runs no script", () => {
    expect(live).toContain(`bunx rungate@${version} board-ready "\${args[@]}"`);
    expect(live, "a consumer has no scripts/ to run").not.toMatch(/\bbun\s+scripts\//);
  });

  test("no project id, no project URL, and no --project anywhere in it", () => {
    // Read over the WHOLE file, comments included: an id in a comment is still
    // an id somebody will copy.
    expect(yml).not.toMatch(/PVT_[A-Za-z0-9_-]+/);
    expect(yml).not.toMatch(/github\.com\/(?:users|orgs)\/[^/\s]+\/projects\//);
    expect(yml).not.toContain("RUNGATE_PROJECT_ID");
    expect(live).not.toContain("--project");
    // The generator takes no board input at all, so it cannot emit one. Read
    // from the options interface itself (review round 2: an arity check counts
    // one options object however many fields it grows).
    const src = readFileSync(join(ROOT, "lib/scaffold/board-ready-workflow.ts"), "utf-8");
    const iface = /export interface BoardReadyWorkflowOptions \{([\s\S]*?)\n\}/.exec(src)?.[1];
    expect(iface, "BoardReadyWorkflowOptions not found — this row would pass vacuously").toBeDefined();
    const fields = [...iface!.matchAll(/^\s*(\w+)\??:/gm)].map(m => m[1]!);
    expect(fields.length, "no fields parsed from BoardReadyWorkflowOptions").toBeGreaterThan(0);
    expect(fields.filter(f => /project|board|url/i.test(f)), "a board input on the generator can be emitted").toEqual([]);
  });
});

/**
 * #2047, review round 1: a tree with no `board.id` gets an annotation, not a
 * red run on every issue event. Only that one refusal is softened; every
 * other exit of the command stands. The fill step's run body is EXECUTED
 * against a stub `bunx`, not read.
 */
describe("#2047: no board.id is an annotation, and nothing else is", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "board-ready-fill-")));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const stubs = join(dir, "bin");
  mkdirSync(stubs);
  // The stub stands in for the published CLI: it prints STUB_ERR to stderr
  // and exits STUB_CODE.
  writeFileSync(join(stubs, "bunx"), '#!/bin/sh\nprintf "%s\\n" "$STUB_ERR" >&2\nexit "$STUB_CODE"\n', { mode: 0o755 });
  const body = join(dir, "fill.sh");
  writeFileSync(body, buildBoardReadyScript("9.9.9"));

  function fill(code: number, err: string) {
    const r = Bun.spawnSync(["bash", "-e", "-o", "pipefail", body], {
      env: {
        PATH: `${stubs}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        GITHUB_REPOSITORY: "o/n",
        ACTOR: "someone",
        MODE: "top-up",
        ISSUE: "",
        WRITE: "",
        STUB_CODE: String(code),
        STUB_ERR: err,
      },
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  }

  test("the softened refusal is the command's own wording", () => {
    // Held to the script, so a reworded refusal reddens here rather than
    // turning every consumer's no-board run red.
    expect(readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8")).toContain(`${NO_BOARD_REFUSAL} —`);
  });

  test("no board: exit 0 with an UNMEASURED warning, and the command's own line still shown", () => {
    const r = fill(2, `${NO_BOARD_REFUSAL} — pass --project <id>, or set board.id in the rungate config under /x. Nothing was read.`);
    expect(r.code).toBe(0);
    expect(r.out).toContain("::warning::UNMEASURED — no board.id in the rungate config");
    expect(r.err).toContain(NO_BOARD_REFUSAL);
  });

  test("any other refusal, failure or success keeps its exit", () => {
    expect(fill(2, "UNMEASURED: --project-root needs a directory after it. Nothing was read.").code).toBe(2);
    expect(fill(1, "TypeError: boom").code).toBe(1);
    const ok = fill(0, "");
    expect(ok.code).toBe(0);
    expect(ok.out).not.toContain("::warning::");
  });
});

/**
 * SC-2741 (#2434, ADR-021 row 79): focus is a milestone's due date, so a
 * milestone created, edited or deleted refills Ready on that event, not on
 * the next issue event. The fill body is EXECUTED against a stub `bunx` that
 * prints the arguments it was handed, as #2047's rows are.
 */
describe("SC-2741: a milestone created, edited or deleted refills Ready", () => {
  const yml = readFileSync(join(ROOT, ".github/workflows/board-ready.yml"), "utf-8");
  const live = yml.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");
  const milestoneTypes = (/^ {2}milestone:\s*\n\s+types:\s*\[([^\]]*)\]/m.exec(live)?.[1] ?? "")
    .split(",").map(s => s.trim()).filter(s => s !== "");

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "board-ready-milestone-")));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const stubs = join(dir, "bin");
  mkdirSync(stubs);
  writeFileSync(join(stubs, "bunx"), '#!/bin/sh\nprintf "ARGV:%s\\n" "$*"\nexit 0\n', { mode: 0o755 });
  const body = join(dir, "fill.sh");
  writeFileSync(body, buildBoardReadyScript("9.9.9"));
  const fill = (mode: string) => {
    const r = Bun.spawnSync(["bash", "-e", "-o", "pipefail", body], {
      env: {
        PATH: `${stubs}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        GITHUB_REPOSITORY: "o/n",
        ACTOR: "someone",
        MODE: mode,
        // What `github.event.issue.number` is on a milestone event: nothing.
        ISSUE: "",
        WRITE: "--write",
      },
    });
    const out = r.stdout.toString();
    return { code: r.exitCode, argv: /^ARGV:(.*)$/m.exec(out)?.[1] ?? null, out };
  };

  test("the fill reads both rank keys off both candidate queries and hands them to the ranking", () => {
    const src = readFileSync(join(ROOT, "scripts/board-ready.ts"), "utf-8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
    // The blocking walk and the open-issue walk: a key read by one only
    // ranks half the candidates.
    expect(code.match(/milestone\{title dueOn\}/g)?.length, "both candidate queries must read dueOn").toBe(2);
    expect(code.match(/issueDependenciesSummary\{blockedBy blocking\}/g)?.length, "both must read blocking").toBe(2);
    expect(code).toMatch(/dueOfNumber\.set\(b\.number, typeof b\.milestone\?\.dueOn === "string"/);
    expect(code).toMatch(/typeof b\.issueDependenciesSummary\?\.blocking === "number"/);
    // And the eligible rows the selection ranks carry them; a key read and
    // dropped here leaves Ready ranked by phase alone.
    expect(code).toContain("dueOn: dueOfNumber.get(dec.number) ?? null");
    expect(code).toContain("unblocks: unblocksOfNumber.get(dec.number) ?? null");
  });

  test("the workflow fires on a milestone created, edited or deleted", () => {
    expect(milestoneTypes, "no `milestone: types: [...]` trigger in board-ready.yml").toEqual(["created", "edited", "deleted"]);
  });

  test("each milestone event tops up Ready, writes, and names no closed issue", () => {
    // The three actions by name, not the parsed list: a trigger dropped from
    // the workflow would otherwise empty this loop and leave it green.
    for (const t of ["created", "edited", "deleted"]) {
      const r = fill(`milestone-${t}`);
      expect(r.code, `milestone-${t} refused: ${r.out}`).toBe(0);
      expect(r.argv, `milestone-${t} never reached the command`).not.toBeNull();
      expect(r.argv).toContain("--top-up");
      expect(r.argv).toContain("--write");
      expect(r.argv).not.toContain("--closed-issue");
    }
  });

  test("the mode names a milestone event apart from an issue event with the same action", () => {
    // `closed`, `deleted` and `opened` are actions of both events. Unprefixed,
    // a milestone's could reach an issue arm, so the step prefixes it.
    expect(live).toContain("format('milestone-{0}', github.event.action)");
    expect(live).toMatch(/WRITE:[^\n]*github\.event_name == 'milestone'/);
    // CONTROL: the unprefixed action is not an arm, so a step that forgot the
    // prefix refuses instead of quietly topping up. `edited` is an issue arm
    // since #4878, so `deleted` carries this control; `edited` carries the
    // reason for the prefix: unprefixed, a milestone's would reach that arm.
    expect(fill("deleted").code).toBe(1);
    expect(fill("edited").code).toBe(0);
  });
});
