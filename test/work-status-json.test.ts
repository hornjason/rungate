/**
 * #3188: `work-status --json` prints the Ready lane, the open pull requests,
 * the milestone table and the plan from the one object the text view renders.
 * Serves SUCCESS.md Claim 7 ("the plan is on the tracker, and no person or
 * agent placed it there"): a coordinator reads a lane, never parses prose.
 *
 * One fixture renders both views; the second test drops a Ready row from the
 * shared object and both views must lose it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
  milestoneViewLines,
  milestoneViewRows,
  newStatusView,
  planView,
  pullRequestViewLines,
  readyViewLines,
  statusJson,
  type StatusView,
} from "../lib/work-status";

const ROOT = join(import.meta.dir, "..");

function fixture(): StatusView {
  const v = newStatusView();
  v.ready = [
    { number: 3188, title: "work-status --json", files: ["scripts/work-status.ts"] },
    { number: 3190, title: "a second ready issue", files: [] },
    { number: 3200, title: "a third", files: ["lib/a.ts", "lib/b.ts"] },
  ];
  v.pullRequests = [
    { number: 9, title: "a PR", head: "w/9", autoMerge: true, mergeState: "CLEAN", checks: "SUCCESS" },
    { number: 10, title: "another", head: "w/10", autoMerge: false, mergeState: "BLOCKED", checks: "PENDING" },
  ];
  v.milestones = milestoneViewRows([
    { milestone: "Phase 1", open: 4, done: 2, dropped: 1, claimed: 1, blocked: 2, pickable: 1 },
  ]);
  v.plan = planView(
    { kind: "READ", statement: "ship it", from: "project-state.json" },
    { kind: "READ", next: "B", blocked: null, open: [], retrosOwed: [] },
  );
  return v;
}

/** Every `#N` the text view lists under Ready. */
const textReady = (v: StatusView) => [...readyViewLines(v).join("\n").matchAll(/#(\d+)/g)].map(m => Number(m[1]));

describe("#3188: --json and the text view render from one object", () => {
  test("the JSON carries ready, pullRequests, milestones and plan, with the same Ready order and counts as the text", () => {
    const v = fixture();
    const json = JSON.parse(statusJson(v));
    expect(json.ready.map((r: any) => r.number)).toEqual([3188, 3190, 3200]);
    expect(json.ready[0]).toEqual({ number: 3188, title: "work-status --json", files: ["scripts/work-status.ts"] });
    expect(json.ready.map((r: any) => r.number)).toEqual(textReady(v));
    expect(json.pullRequests[0]).toEqual({
      number: 9, title: "a PR", head: "w/9", autoMerge: true, mergeState: "CLEAN", checks: "SUCCESS",
    });
    expect(pullRequestViewLines(v).length).toBe(json.pullRequests.length);
    expect(json.milestones).toEqual([
      { name: "Phase 1", open: 4, claimed: 1, blocked: 2, startable: 1, done: 2, dropped: 1 },
    ]);
    expect(milestoneViewLines(v).length).toBe(1 + json.milestones.length);
    expect(json.plan).toEqual({ status: "READ", goal: "ship it", goalUnmeasured: null, next: "B" });
  });

  test("dropping a Ready row from the shared object changes both views", () => {
    const v = fixture();
    const beforeJson = statusJson(v);
    const beforeText = readyViewLines(v).join("\n");
    v.ready.splice(1, 1);
    expect(JSON.parse(statusJson(v)).ready.map((r: any) => r.number)).toEqual([3188, 3200]);
    expect(textReady(v)).toEqual([3188, 3200]);
    expect(statusJson(v)).not.toBe(beforeJson);
    expect(readyViewLines(v).join("\n")).not.toBe(beforeText);
  });

  test("an empty lane is an empty list in JSON and the NOTHING IS READY line in text", () => {
    const v = newStatusView();
    expect(JSON.parse(statusJson(v)).ready).toEqual([]);
    expect(readyViewLines(v)[0]).toContain("NOTHING IS READY");
  });

  test("a plan that could not be read says so, never an empty plan", () => {
    const p = planView({ kind: "UNMEASURED", why: "absent" }, { kind: "UNMEASURED", why: "absent" });
    expect(p).toEqual({ status: "UNMEASURED", goal: null, goalUnmeasured: "absent", next: null });
  });

  test("a READ plan with an unmeasured goal keeps the reason (round 1)", () => {
    const p = planView(
      { kind: "UNMEASURED", why: "goal has no statement" },
      { kind: "READ", next: "B", blocked: null, open: [], retrosOwed: [] },
    );
    expect(p).toEqual({ status: "READ", goal: null, goalUnmeasured: "goal has no statement", next: "B" });
  });

  test("the JSON carries the Ready cards it omits and the gate verdict (round 1)", () => {
    const v = newStatusView();
    v.readyNotShown = 1;
    v.readyGate = "REFUSE";
    const j = JSON.parse(statusJson(v));
    expect(j.readyNotShown).toBe(1);
    expect(j.readyGate).toBe("REFUSE");
  });
});

describe("#3188: the script renders each section from the object, and prints JSON from it", () => {
  const src = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");

  test("the sections print through the view renderers, not from their own variables", () => {
    for (const call of ["readyViewLines(view)", "pullRequestViewLines(view)", "milestoneViewLines(view)", "statusJson(view)"]) {
      expect(src.split(call).length - 1, call).toBe(1);
    }
    // The inline renderers these replaced must not come back beside the shared ones.
    expect(src).not.toContain("for (const i of readyNow) console.log(`    #");
    expect(src).not.toContain("  PR #${p.number}");
  });

  test("the JSON is written before the Ready gate can exit, and the gate's exit constants are untouched", () => {
    const json = src.indexOf("statusJson(view)");
    const gate = src.indexOf("if (refusal?.verdict === \"REFUSE\")");
    expect(json).toBeGreaterThan(0);
    expect(json).toBeLessThan(gate);
    expect(src.split("export const EXIT_READY_SHORT = 3;").length - 1).toBe(1);
  });

  test("the script fills readyNotShown and readyGate on the object it prints (round 2)", () => {
    expect(src.split("view.readyNotShown = readyUnseen;").length - 1).toBe(1);
    expect(src.split('view.readyGate = refusal?.verdict ?? "OK";').length - 1).toBe(1);
    expect(src.indexOf('view.readyGate = refusal?.verdict ?? "OK";')).toBeLessThan(src.indexOf("statusJson(view)"));
  });

  test("the script fills view.ready from the lane it prints, before the JSON is written (round 5)", () => {
    const fill = src.indexOf("view.ready = readyNow.map(");
    expect(src.split("view.ready = readyNow.map(").length - 1).toBe(1);
    expect(fill).toBeGreaterThan(0);
    expect(fill).toBeLessThan(src.indexOf("statusJson(view)"));
  });

  test("the script fills plan, milestones and pullRequests, each once, before the JSON is written (round 6)", () => {
    const out = src.indexOf("statusJson(view)");
    for (const fill of ["view.plan = planView(", "view.milestones = milestoneViewRows(", "view.pullRequests.push("]) {
      expect(src.split(fill).length - 1, fill).toBe(1);
      expect(src.indexOf(fill), fill).toBeLessThan(out);
    }
  });

  test("every fill sits at the top level of the script, never under a condition (round 7)", () => {
    for (const fill of [
      "view.readyNotShown = readyUnseen;",
      'view.readyGate = refusal?.verdict ?? "OK";',
      "view.ready = readyNow.map(",
      "view.plan = planView(",
      "view.milestones = milestoneViewRows(",
    ]) {
      const lines = src.split("\n").filter(l => l.includes(fill));
      expect(lines.length, fill).toBe(1);
      expect(lines[0].startsWith(fill), `${fill} must start its line, unindented and unguarded`).toBe(true);
    }
  });
});
