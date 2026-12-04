/**
 * ADR-042 Decision 1, row 1 (#3666): which done items read the live board is
 * ONE decision, held here as data, and the run's event decides whether the
 * suite executes them.
 *
 * `readsLiveBoard` (a reading of the command text) is the cross-check, not the
 * decider: it over-matched a tree-only item that greps `scripts/board-conformance.ts`
 * and under-matched a chained verify that names `--list-readings` beside a live
 * reading. The set below is pinned to the 11 IDs the ADR names, so a change to
 * it needs a reviewed diff.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { LIVE_BOARD_ITEM_IDS, isLiveBoardItem, liveBoardRunMode } from "../lib/live-board-items";
import { readsLiveBoard } from "../lib/stage-ladder";

interface PlanItem {
  id: string;
  done: boolean;
  verify: string | null;
  scope?: string;
}
const plan = JSON.parse(readFileSync("project-state.json", "utf-8")) as { stages: { items: PlanItem[] }[] };
const items = plan.stages.flatMap(s => s.items);

describe("SC-2841: the classification is data, pinned to the IDs the ADR names", () => {
  test("the set equals B1, B2, B3, B4, B6, E1, E2, E3, E4, F1, F2 — adding or dropping one is a reviewed diff", () => {
    expect([...LIVE_BOARD_ITEM_IDS].sort()).toEqual(
      ["B1", "B2", "B3", "B4", "B6", "E1", "E2", "E3", "E4", "F1", "F2"].sort(),
    );
    expect(new Set(LIVE_BOARD_ITEM_IDS).size, "an id listed twice hides a dropped one").toBe(LIVE_BOARD_ITEM_IDS.length);
  });

  test("isLiveBoardItem reads the set, so an item the command text would match but the set omits is not live", () => {
    expect(isLiveBoardItem("B1")).toBe(true);
    expect(isLiveBoardItem("F2")).toBe(true);
    expect(isLiveBoardItem("B5")).toBe(false);
    expect(isLiveBoardItem("X1")).toBe(false);
  });

  test("cross-check, both ways, on the live plan: every item readsLiveBoard matches is in the set, and every item in the set is matched", () => {
    const matched = items.filter(i => i.done && i.scope !== "machine" && i.verify && readsLiveBoard(i.verify)).map(i => i.id);
    expect(matched.length, "the plan holds no live-board item, so this case witnessed nothing").toBeGreaterThan(0);
    for (const id of matched) expect(isLiveBoardItem(id), `${id} reads the board by its command and is not in LIVE_BOARD_ITEM_IDS`).toBe(true);
    for (const id of LIVE_BOARD_ITEM_IDS) {
      const item = items.find(i => i.id === id);
      expect(item, `${id} is in LIVE_BOARD_ITEM_IDS and is not in the plan`).toBeDefined();
      expect(item!.verify && readsLiveBoard(item!.verify), `${id} is in LIVE_BOARD_ITEM_IDS and its command does not read the board`).toBe(true);
    }
  });

  test("every other done, non-machine item is not live, so it still runs", () => {
    const others = items.filter(i => i.done && i.scope !== "machine" && !LIVE_BOARD_ITEM_IDS.includes(i.id as never));
    expect(others.length).toBeGreaterThan(20);
    for (const i of others) expect(isLiveBoardItem(i.id)).toBe(false);
  });
});

describe("SC-2841: readsLiveBoard reads the command position, not the text", () => {
  test("a tree-only item that greps scripts/board-conformance.ts is not live", () => {
    expect(readsLiveBoard("grep -q 'board-conformance' scripts/board-conformance.ts")).toBe(false);
    expect(readsLiveBoard("grep -q 'x' scripts/board-conformance.ts && test -f lib/board-conformance.ts")).toBe(false);
  });

  test("a chained verify that runs a live reading AND names --list-readings is live, whichever comes first", () => {
    const live = "bun bin/rungate.ts board-conformance --produce --reading milestones";
    const list = "bun bin/rungate.ts board-conformance --list-readings";
    expect(readsLiveBoard(`${live} && ${list} | grep -q milestones`)).toBe(true);
    expect(readsLiveBoard(`${list} | grep -q milestones && ${live}`)).toBe(true);
    expect(readsLiveBoard(`out=$(${list}) && for r in a b; do ${live} --reading "$r" || exit 1; done`)).toBe(true);
  });

  test("the commands that do not open a board connection are not live", () => {
    expect(readsLiveBoard("bun bin/rungate.ts board-conformance --list-readings")).toBe(false);
    expect(readsLiveBoard('bun test test/board-conformance.test.ts -t "x" 2>&1 | grep -q pass')).toBe(false);
    expect(readsLiveBoard("grep -q 'rungate board-conformance' SUCCESS.md")).toBe(false);
    expect(readsLiveBoard("out=$(bun bin/rungate.ts board-conformance --list-readings) && echo ok")).toBe(false);
    expect(readsLiveBoard("true")).toBe(false);
  });

  test("the live forms are live", () => {
    expect(readsLiveBoard("bun bin/rungate.ts board-conformance --repo hornjason/rungate")).toBe(true);
    expect(readsLiveBoard("bun scripts/board-conformance.ts --produce")).toBe(true);
  });
});

describe("SC-2841: the run's event decides whether the suite executes the live items", () => {
  test("a push (to main, or a tag push — release.yml) skips them", () => {
    expect(liveBoardRunMode({ GITHUB_EVENT_NAME: "push" }).mode).toBe("skip");
  });

  test("a merge_group run skips them: the pull request was measured against its own diff when it was queued", () => {
    expect(liveBoardRunMode({ GITHUB_EVENT_NAME: "merge_group" }).mode).toBe("skip");
  });

  test("a pull_request run leaves the decision to the diff, which is ADR-042 Decision 4 (#3664)", () => {
    expect(liveBoardRunMode({ GITHUB_EVENT_NAME: "pull_request" }).mode).toBe("diff");
  });

  test("a run outside CI, or on an event this does not name, executes them as today: a gate that cannot tell does not skip", () => {
    expect(liveBoardRunMode({}).mode).toBe("run");
    expect(liveBoardRunMode({ GITHUB_EVENT_NAME: "workflow_dispatch" }).mode).toBe("run");
    expect(liveBoardRunMode({ GITHUB_EVENT_NAME: "" }).mode).toBe("run");
  });

  test("every mode says why, so a skip is printed and never silent", () => {
    for (const e of ["push", "merge_group", "pull_request", "workflow_dispatch", ""]) {
      expect(liveBoardRunMode({ GITHUB_EVENT_NAME: e }).why.length).toBeGreaterThan(10);
    }
  });
});
