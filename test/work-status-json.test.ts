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
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  JSON_OMITTED_BARS,
  JSON_SECTION_OF_BAR,
  endedJson,
  milestoneViewLines,
  milestoneViewRows,
  newStatusView,
  planSection,
  gateExitCode,
  gateRun,
  planView,
  pullRequestViewLines,
  readySection,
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
    expect(json.plan).toEqual({ status: "READ", goal: "ship it", goalUnmeasured: null, goalSource: "project-state.json", next: "B", blocked: null, open: [], retrosOwed: [] });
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
    expect(p).toEqual({ status: "UNMEASURED", goal: null, goalUnmeasured: "absent", goalSource: null, next: null, blocked: null, open: [], retrosOwed: [] });
  });

  test("a READ plan with an unmeasured goal keeps the reason (round 1)", () => {
    const p = planView(
      { kind: "UNMEASURED", why: "goal has no statement" },
      { kind: "READ", next: "B", blocked: null, open: [], retrosOwed: [] },
    );
    expect(p).toEqual({ status: "UNMEASURED", goal: null, goalUnmeasured: "goal has no statement", goalSource: null, next: "B", blocked: null, open: [], retrosOwed: [] });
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

describe("#3464: every section carries a status, and every exit prints the object", () => {
  test("a fresh view says every section is UNMEASURED with a reason, never an empty fact", () => {
    const j = JSON.parse(statusJson(newStatusView()));
    expect(Object.keys(j.sections).sort()).toEqual(["milestones", "plan", "pullRequests", "ready"]);
    for (const s of Object.values(j.sections) as any[]) {
      expect(s.status).toBe("UNMEASURED");
      expect(s.reason).toContain("ended before");
    }
    expect(j.run).toEqual({ exit: null, reason: null });
  });

  test("planSection is UNMEASURED only when the ladder is, and keeps a partial reason", () => {
    const read = { kind: "READ", next: "B", blocked: null, open: [], retrosOwed: [] } as const;
    expect(planSection({ kind: "UNMEASURED", why: "g" }, { kind: "UNMEASURED", why: "l" })).toEqual({ status: "UNMEASURED", reason: "l" });
    expect(planSection({ kind: "UNMEASURED", why: "g" }, read)).toEqual({ status: "UNMEASURED", reason: "g" });
    expect(planSection({ kind: "READ", statement: "s", from: "SUCCESS.md" }, read)).toEqual({ status: "MEASURED", reason: null });
  });

  test("readySection: UNMEASURED gate is UNMEASURED, REFUSE keeps a whole list with its reason", () => {
    expect(readySection({ verdict: "UNMEASURED", why: "census failed" })).toEqual({ status: "UNMEASURED", reason: "census failed" });
    expect(readySection({ verdict: "REFUSE", why: "short" })).toEqual({ status: "MEASURED", reason: "short" });
    expect(readySection(null)).toEqual({ status: "MEASURED", reason: null });
  });

  test("endedJson records the exit and the reason on the same object", () => {
    const j = JSON.parse(endedJson(newStatusView(), 2, "UNMEASURED: no board"));
    expect(j.run).toEqual({ exit: 2, reason: "UNMEASURED: no board" });
  });

  test("every text section is a JSON section or a stated omission", () => {
    const src = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");
    const bars = [...src.matchAll(/^\s*bar\(["`]([^"`—]+?)\s*(?:—|"|`)/gm)].map(m => m[1].trim());
    expect(src.match(/\bbar\(["`]/g)?.length, "every bar( call is read by the pattern").toBe(bars.length);
    expect(bars.length).toBe(10);
    for (const b of bars) {
      expect(b in JSON_SECTION_OF_BAR || b in JSON_OMITTED_BARS, `section "${b}" has no JSON field and no stated omission`).toBe(true);
    }
    for (const b of Object.keys({ ...JSON_SECTION_OF_BAR, ...JSON_OMITTED_BARS })) expect(bars, b).toContain(b);
  });

  const run = (root: string, env: Record<string, string>, preload?: string) => {
    const r = Bun.spawnSync(
      ["bun", ...(preload ? ["--preload", preload] : []), join(ROOT, "scripts", "work-status.ts"), "--json", "--project-root", root],
      { env: { PATH: process.env.PATH ?? "", HOME: root, ...env }, stdout: "pipe", stderr: "pipe" },
    );
    return { code: r.exitCode, out: r.stdout.toString() };
  };

  test("an argument refusal (exit 2) prints an object saying so", () => {
    const root = mkdtempSync(join(tmpdir(), "ws-json-"));
    const r = run(root, {});
    expect(r.code).toBe(2);
    const j = JSON.parse(r.out);
    expect(j.run.exit).toBe(2);
    expect(j.run.reason).toContain("no board is configured");
    expect(j.sections.ready.status).toBe("UNMEASURED");
  });

  test("the Ready gate's exit (4, UNMEASURED) is the object's run.exit, and its message goes to stderr", () => {
    const root = mkdtempSync(join(tmpdir(), "ws-json-"));
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ board: { id: "PVT_x" } }));
    Bun.spawnSync(["git", "init", "-q", root]);
    const stub = join(root, "stub-fetch.ts");
    writeFileSync(
      stub,
      "globalThis.fetch = (async (u: any) => new Response(String(u).includes('graphql') ? JSON.stringify({ data: { node: { items: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }) : '[]', { status: 200, headers: { 'content-type': 'application/json' } })) as any;\n",
    );
    const r = Bun.spawnSync(
      ["bun", "--preload", stub, join(ROOT, "scripts", "work-status.ts"), "--json", "--project-root", root],
      { env: { PATH: process.env.PATH ?? "", HOME: root, GITHUB_TOKEN: "x", GITHUB_REPOSITORY: "o/r" }, stdout: "pipe", stderr: "pipe" },
    );
    const j = JSON.parse(r.stdout.toString());
    expect(r.exitCode).toBe(4);
    expect(j.run.exit).toBe(r.exitCode);
    expect(j.readyGate).toBe("UNMEASURED");
    expect(r.stderr.toString()).toContain("This is NOT a passing reading");
  });

  test("a thrown error (exit 1) prints an object saying so, once", () => {
    const root = mkdtempSync(join(tmpdir(), "ws-json-"));
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ board: { id: "PVT_x" } }));
    const stub = join(root, "stub-fetch.ts");
    writeFileSync(stub, 'globalThis.fetch = (async () => new Response("boom", { status: 500 })) as any;\n');
    const r = run(root, { GITHUB_TOKEN: "x", GITHUB_REPOSITORY: "o/r" }, stub);
    expect(r.code).toBe(1);
    const j = JSON.parse(r.out);
    expect(j.run.exit).toBe(1);
    expect(j.run.reason).toContain("UNMEASURED: the run threw");
    expect(j.sections.milestones.status).toBe("UNMEASURED");
  });
});

describe("#3464 round 1: plan carries the blocked reason", () => {
  test("a blocked next stage keeps its reason in the plan object", () => {
    const p = planView(
      { kind: "READ", statement: "ship it", from: "project-state.json" } as any,
      { kind: "READ", next: "B", blocked: "stage B has agreed: null", open: [], retrosOwed: ["A"] } as any,
    );
    expect(p.blocked).toBe("stage B has agreed: null");
    expect(p.retrosOwed).toEqual(["A"]);
  });
});

describe("#3464 round 4: the gate's exit and the fresh plan", () => {
  const codes = { short: 3, unmeasured: 4 };
  test("gateExitCode: OK 0, REFUSE 3, UNMEASURED 4, ", () => {
    expect(gateExitCode(null, codes)).toBe(0);
    expect(gateExitCode({ verdict: "OK" }, codes)).toBe(0);
    expect(gateExitCode({ verdict: "REFUSE" }, codes)).toBe(3);
    expect(gateExitCode({ verdict: "UNMEASURED" }, codes)).toBe(4);
  });
  test("gateRun: the object's exit and reason come from the verdict — 0, 3 and 4", () => {
    expect(gateRun(null, codes)).toEqual({ exit: 0, reason: null });
    expect(gateRun({ verdict: "REFUSE", why: "short" }, codes)).toEqual({ exit: 3, reason: "short" });
    expect(gateRun({ verdict: "UNMEASURED", why: "unread" }, codes)).toEqual({ exit: 4, reason: "unread" });
  });
  test("a fresh view's plan says why its goal is unread", () => {
    expect(newStatusView().plan.goalUnmeasured).toBe("the run ended before the plan was read");
  });
});
