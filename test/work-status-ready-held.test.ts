/**
 * #4457: Ready's lane-health denominator counts the on-board pickable
 * issues `board-ready` would move, and names the held ones instead of counting them.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { laneHealth, type LaneCensus } from "../lib/board-lane-health";
import { readyCensus, workStatusCandidates } from "../lib/work-status";

const ROOT = join(import.meta.dir, "..");

const issue = (number: number, labels: string[] = []) => ({
  number,
  title: `issue ${number}`,
  body: "",
  labels: labels.map(name => ({ name })),
  assignees: [],
  milestone: null,
  created_at: "2026-12-01T00:00:00Z",
});

const census = (over: Partial<LaneCensus> = {}): LaneCensus => ({
  counts: new Map([
    ["Backlog", 3],
    ["Ready", 0],
    ["In progress", 0],
    ["In review", 0],
    ["Done", 10],
    ["Cancelled", 0],
  ]),
  pickable: 1,
  openAssigned: 0,
  cancelledClosed: 0,
  throughput: { delivered: 28, days: 14 },
  complete: true,
  offBoard: 0,
  ...over,
});
const ready = (c: LaneCensus) => laneHealth(c).find(r => r.lane === "Ready")!;

describe("#4457 readyCensus", () => {
  const pickable = [issue(592, ["helm-hold"]), issue(24, ["helm-hold"]), issue(327, ["helm-hold"]), issue(1016)];
  const onBoard = () => true;

  test("three held and one movable: { pickable: 1, held: 3 }", () => {
    const { candidates } = workStatusCandidates(pickable, ["helm-hold"]);
    expect(readyCensus(pickable, candidates, onBoard)).toEqual({ pickable: 1, held: 3 });
  });

  test("an off-board issue counts in neither", () => {
    const { candidates } = workStatusCandidates(pickable, ["helm-hold"]);
    expect(readyCensus(pickable, candidates, n => n !== 1016 && n !== 592)).toEqual({ pickable: 0, held: 2 });
  });

  test("a candidate outside Ready's scope is neither movable nor held", () => {
    const { candidates } = workStatusCandidates(pickable, ["helm-hold"]);
    expect(readyCensus(pickable, candidates, onBoard, [])).toEqual({ pickable: 0, held: 3 });
  });

  test("with no hold label nothing is held", () => {
    const { candidates } = workStatusCandidates(pickable, []);
    expect(readyCensus(pickable, candidates, onBoard)).toEqual({ pickable: 4, held: 0 });
  });
});

describe("#4457 Ready row", () => {
  test("1 movable, 3 held, Ready empty: UNWRITTEN against 1, with the held note", () => {
    const r = ready(census({ pickable: 1, held: 3 }));
    expect(r.against).toBe(1);
    expect(r.health).toBe("UNWRITTEN");
    expect(r.why).toContain("1 unblocked and unclaimed on this board");
    expect(r.why).toContain("3 more held out");
    expect(r.why).toContain("board-ready never moves");
  });

  test("everything held: not UNWRITTEN, against 0", () => {
    const r = ready(census({ pickable: 0, held: 4 }));
    expect(r.against).toBe(0);
    expect(r.health).toBe("OK");
  });

  test("no held issue: the label is as it was", () => {
    const r = ready(census({ pickable: 1 }));
    expect(r.why).not.toContain("held out");
  });
});

describe("#4457 the script", () => {
  test("hands laneHealth readyCensus over candidateRankables and the in-scope scope.drawn; the old count is gone", () => {
    const src = readFileSync(join(ROOT, "scripts/work-status.ts"), "utf8");
    expect(src).toContain("readyCensus(");
    expect(src).toContain("...readyCensus(pickable, candidateRankables,");
    expect(src).toContain("scope.drawn)");
    expect(src).not.toContain("pickable: pickable.filter((i: any) => status.has(i.number)).length");
  });
});
