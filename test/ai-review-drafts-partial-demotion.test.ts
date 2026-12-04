/**
 * CRC-B14 (#3682): a round never reads success from a blocker that a later
 * step demotes. `mergeDrafts` decides a partial round from the union BEFORE
 * `readAiReviewFindings` demotes a finding that names a file outside the diff,
 * so a round whose only blocker was demoted read CLEAN, measured from fewer
 * runs than planned. The merge now stamps how many runs it heard and the
 * adjudicator's reading refuses a CLEAN it cannot stand behind.
 *
 * What was broken to prove it: dropping the `runs_heard`/`runs_planned` stamp
 * in `mergeDrafts`, or the `ROUND_PARTIAL` branch in `readAiReviewFindings`,
 * turns the first case CLEAN. The second case is the negative control: three
 * clean runs still read CLEAN, so the refusal is not blanket.
 */

import { describe, expect, test } from "bun:test";
import { mergeDrafts } from "../lib/ai-review-drafts";
import { readAiReviewFindings, scopeMeasured } from "../lib/scaffold/ai-review-findings";

const finding = (file: string, summary: string, severity = "high", line = 1) => ({
  severity,
  file,
  line,
  summary,
  failure_scenario: "given x, y happens",
  evidence: "the code reads x",
  suggested_fix: "check x",
});
const draft = (findings: unknown[], verdict = "BLOCK") => JSON.stringify({ verdict, findings, review_summary: `${findings.length} finding(s)` });
const read = (m: ReturnType<typeof mergeDrafts>, files: string[]) =>
  readAiReviewFindings(m.payload === null ? null : JSON.stringify(m.payload), scopeMeasured(files));

describe("CRC-B14 (#3682): a demoted blocker in a partial round is not a pass", () => {
  test("run 3 wrote no draft and run 1's only blocker is outside the diff: UNMEASURED, never CLEAN", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/elsewhere.ts", "Null check is missing")]) },
      { path: "d2", text: draft([], "PASS") },
      { path: "d3", text: null },
    ]);
    const reading = read(m, ["lib/changed.ts"]);
    expect(reading.outcome).toBe("UNMEASURED");
    expect(reading.unmeasuredReasons).toEqual(["ROUND_PARTIAL"]);
    expect(reading.detail.join("\n")).toContain("2 of 3");
  });

  test("the same blocker inside the diff still BLOCKS: a partial round may establish a block", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/changed.ts", "Null check is missing")]) },
      { path: "d2", text: draft([], "PASS") },
      { path: "d3", text: null },
    ]);
    expect(read(m, ["lib/changed.ts"]).outcome).toBe("BLOCKED");
  });

  test("negative control: three clean runs and no blocker still read CLEAN", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([], "PASS") },
      { path: "d2", text: draft([], "PASS") },
      { path: "d3", text: draft([], "PASS") },
    ]);
    expect(read(m, ["lib/changed.ts"]).outcome).toBe("CLEAN");
  });

  test("a full round carries no stamp, and a draft's own stamp never reaches the merged payload", () => {
    const spoofed = JSON.stringify({ verdict: "PASS", findings: [], review_summary: "0", runs_heard: 0, runs_planned: 9 });
    const full = mergeDrafts([
      { path: "d1", text: spoofed },
      { path: "d2", text: draft([], "PASS") },
    ]);
    expect(full.payload).not.toHaveProperty("runs_heard");
    expect(full.payload).not.toHaveProperty("runs_planned");
    const partial = mergeDrafts([
      { path: "d1", text: spoofed },
      { path: "d2", text: null },
    ]);
    expect(partial.payload).toBeNull();
    const blocking = mergeDrafts([
      { path: "d1", text: JSON.stringify({ verdict: "BLOCK", findings: [finding("lib/a.ts", "x")], runs_heard: 9, runs_planned: 9 }) },
      { path: "d2", text: null },
    ]);
    expect(blocking.payload).toMatchObject({ runs_heard: 1, runs_planned: 2 });
  });

  test("an unreadable or half-present stamp fails closed; heard at or above planned does not", () => {
    const base = { verdict: "PASS", findings: [], review_summary: "0 finding(s), nothing to fix." };
    const outcome = (extra: Record<string, unknown>) => readAiReviewFindings(JSON.stringify({ ...base, ...extra }), scopeMeasured(["lib/changed.ts"])).outcome;
    expect(outcome({ runs_heard: 2 })).toBe("UNMEASURED");
    expect(outcome({ runs_heard: "2", runs_planned: 3 })).toBe("UNMEASURED");
    expect(outcome({ runs_heard: 1.5, runs_planned: 3 })).toBe("UNMEASURED");
    expect(outcome({ runs_heard: 2, runs_planned: 3 })).toBe("UNMEASURED");
    expect(outcome({ runs_heard: 3, runs_planned: 3 })).toBe("CLEAN");
  });

  test("negative control: three runs heard, the only blocker demoted, still CLEAN (every run was heard)", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/elsewhere.ts", "Null check is missing")]) },
      { path: "d2", text: draft([], "PASS") },
      { path: "d3", text: draft([], "PASS") },
    ]);
    expect(read(m, ["lib/changed.ts"]).outcome).toBe("CLEAN");
  });
});
