/**
 * #3204: START HERE lists the Ready lane in `readyOrderFor` order — the
 * comparator `board-ready` draws with — not in the order the REST list
 * returned it (newest first). The coordinator takes the top line, so a lane
 * printed in fetch order hands it the wrong next issue.
 *
 * Serves no criterion: a report-order defect. The ranking rule
 * (`readyOrderFor`) is unchanged.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { readyLaneOrder } from "../lib/work-status";

const ROOT = join(import.meta.dir, "..");

const issue = (number: number, milestone: string | null, extra: Record<string, unknown> = {}) => ({
  number,
  milestone: milestone === null ? null : { title: milestone, due_on: null },
  labels: [],
  ...extra,
});

// Fetch order is newest first, as the REST list returns it.
const fetched = () => [
  issue(3146, "Pipeline Phase 5"),
  issue(3129, "Pipeline Phase 4"),
  issue(3113, "Pipeline Phase 5"),
  issue(1816, "Pipeline Phase 5"),
  issue(1167, "Convergence Phase 3"),
];

describe("#3204: the Ready lane prints in readyOrder", () => {
  test("engine before payload, then lowest phase, then lowest number", () => {
    const ordered = readyLaneOrder(fetched(), "Pipeline", new Set()).map(i => i.number);
    expect(ordered).toEqual([3129, 1816, 3113, 3146, 1167]);
  });

  test("an honoured work-this-next card ranks first", () => {
    const ordered = readyLaneOrder(fetched(), "Pipeline", new Set([3146])).map(i => i.number);
    expect(ordered).toEqual([3146, 3129, 1816, 3113, 1167]);
  });

  test("an earlier milestone due date outranks phase", () => {
    const rows = [
      issue(10, "Pipeline Phase 2"),
      issue(20, "Pipeline Phase 6", {
        milestone: { title: "Pipeline Phase 6", due_on: "2026-12-01T00:00:00Z" },
      }),
    ];
    expect(readyLaneOrder(rows, "Pipeline", new Set()).map(i => i.number)).toEqual([20, 10]);
  });

  test("it returns the same issue objects and does not reorder its input", () => {
    const input = fetched();
    const before = input.map(i => i.number);
    const out = readyLaneOrder(input, "Pipeline", new Set());
    expect(input.map(i => i.number)).toEqual(before);
    expect(out.every(o => input.includes(o))).toBe(true);
  });

  test("scripts/work-status.ts sorts the lane before printing it", () => {
    const src = readFileSync(join(ROOT, "scripts/work-status.ts"), "utf8");
    expect(src).toMatch(
      /readyLaneOrder\(\s*open\.filter\([\s\S]*?"Ready"\),\s*enginePrefix,\s*workNext\.honoured,(?:\s*unticked,)?\s*\)/,
    );
  });
});
