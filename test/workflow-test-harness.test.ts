/**
 * lib/workflow-test-harness.ts, run over a synthetic workflow script — not
 * workflows/ship.js (#4210).
 *
 * The harness is live: lib/discovery-stability.ts and lib/workflow-taint.ts
 * describe themselves against it, and two other suites call runWorkflow. Its
 * only tests were the ship.js readers deleted with the ship pipeline
 * (ADR-051), so these cases keep it measured without reading a script that is
 * going away.
 */
import { describe, expect, test } from "bun:test";
import {
  HarnessRefusal,
  SYNTHETIC_TEXT,
  agentPhaseViolations,
  callGraph,
  phaseOrderViolations,
  runWorkflow,
  syntheticFromSchema,
  workflowBody,
  type HarnessCall,
} from "../lib/workflow-test-harness";

const META = `export const meta = {\n  name: 'synthetic',\n  description: 'a script the harness test owns',\n}\n`;

const SCHEMA = {
  type: "object",
  properties: {
    verdict: { enum: ["PASS", "FAIL"] },
    note: { type: "string" },
    count: { type: "integer" },
    ok: { type: "boolean" },
    items: { type: "array", items: { type: "string" } },
    optionalNested: { type: "object", properties: { inner: { type: "number" } } },
  },
  required: ["verdict"],
};

describe("workflowBody", () => {
  test("returns what follows the meta literal and drops the meta export", () => {
    const body = workflowBody(`${META}return 7\n`);
    expect(body).toBe("return 7\n");
    expect(body).not.toContain("export const meta");
  });

  test("refuses a script with no meta export, and one whose meta never closes", () => {
    expect(() => workflowBody("return 7\n")).toThrow(HarnessRefusal);
    expect(() => workflowBody("export const meta = {\n  name: 'x',")).toThrow(HarnessRefusal);
  });
});

describe("syntheticFromSchema", () => {
  test("fills every property, optional ones too, with the first enum value and one array element", () => {
    const v = syntheticFromSchema(SCHEMA);
    expect(v.verdict).toBe("PASS");
    expect(v.note).toBe(SYNTHETIC_TEXT);
    expect(v.count).toBe(1);
    expect(v.ok).toBe(true);
    expect(v.items).toEqual([SYNTHETIC_TEXT]);
    expect(v.optionalNested).toEqual({ inner: 1 });
  });

  test("a seed changes numbers and nothing else; no schema reads as null", () => {
    const seeded = syntheticFromSchema(SCHEMA, 9);
    expect(seeded.count).toBe(9);
    expect(seeded.optionalNested).toEqual({ inner: 9 });
    expect({ ...seeded, count: 1, optionalNested: { inner: 1 } }).toEqual(syntheticFromSchema(SCHEMA));
    expect(syntheticFromSchema(undefined)).toBeNull();
  });
});

describe("runWorkflow", () => {
  test("records phases and agent calls in order and returns the script's result", async () => {
    const src =
      META +
      `phase('One')\n` +
      `const r = await agent('p', {label: 'a', phase: 'One', schema: ${JSON.stringify(SCHEMA)}})\n` +
      `phase('Two')\n` +
      `await agent('q', {label: 'b', phase: 'Two'})\n` +
      `return { verdict: r.verdict, passedArgs: args.x }\n`;
    const run = await runWorkflow(src, { args: { x: 5 } });
    expect(run.error).toBeNull();
    expect(run.result).toEqual({ verdict: "PASS", passedArgs: 5 });
    expect(run.calls.map((c) => (c.kind === "phase" ? `phase:${c.title}` : `agent:${c.label}`))).toEqual([
      "phase:One",
      "agent:a",
      "phase:Two",
      "agent:b",
    ]);
    // a call with no schema is reported, never defaulted to an object
    expect(run.unschemaed).toEqual(["b"]);
  });

  test("an override replaces a label's result, by value or by a function of the synthetic one", async () => {
    const src =
      META +
      `const a = await agent('p', {label: 'a', schema: ${JSON.stringify(SCHEMA)}})\n` +
      `const b = await agent('p', {label: 'b', schema: ${JSON.stringify(SCHEMA)}})\n` +
      `return [a.verdict, b.verdict, b.count]\n`;
    const run = await runWorkflow(src, {
      overrides: { a: { verdict: "FAIL" }, b: (s: any) => ({ ...s, verdict: "FAIL" }) },
    });
    expect(run.result).toEqual(["FAIL", "FAIL", 1]);
  });

  test("maxCalls turns a runaway loop into a refusal with a count, not a quiet stop", async () => {
    const src = META + `while (true) { await agent('p', {label: 'loop'}) }\n`;
    const run = await runWorkflow(src, { maxCalls: 3 });
    expect(run.error).toBeInstanceOf(HarnessRefusal);
    expect(run.error?.message).toContain("more than 3 agent calls");
    expect(run.calls.filter((c) => c.kind === "agent").length).toBe(4);
  });

  test("a throw in the script is returned verbatim, and the prelude runs in the script's scope", async () => {
    const thrown = await runWorkflow(META + `throw new Error('boom')\n`);
    expect(thrown.error?.message).toBe("boom");
    expect(thrown.result).toBeUndefined();

    const withPrelude = await runWorkflow(META + `return helper(2)\n`, { prelude: "const helper = (n) => n * 21" });
    expect(withPrelude.result).toBe(42);
  });

  test("parallel drops a failed thunk to null; pipeline feeds each stage the previous result", async () => {
    const src =
      META +
      `const p = await parallel([async () => 1, async () => { throw new Error('x') }])\n` +
      `const q = await pipeline([1, 2], async (v) => v + 1, async (v, item, i) => v * 10 + item + i)\n` +
      `return { p, q }\n`;
    const run = await runWorkflow(src);
    expect(run.result).toEqual({ p: [1, null], q: [21, 33] });
  });
});

describe("phase contracts over a recorded run", () => {
  const phase = (title: string): HarnessCall => ({ kind: "phase", title });
  const agentCall = (label: string, ph?: string): HarnessCall => ({ kind: "agent", label, phase: ph, schemaed: true });
  const ORDER = ["Goal", "Scope", "Ship"] as const;

  test("a run that stops early or skips a phase is in order; re-entering a phase is too", () => {
    expect(phaseOrderViolations([phase("Goal"), phase("Ship")], ORDER)).toEqual([]);
    expect(phaseOrderViolations([phase("Goal"), phase("Scope"), phase("Scope")], ORDER)).toEqual([]);
  });

  test("going backwards and an unknown phase are each a violation", () => {
    const back = phaseOrderViolations([phase("Scope"), phase("Goal")], ORDER);
    expect(back).toHaveLength(1);
    expect(back[0]).toContain("phase('Goal') ran after phase('Scope')");
    const unknown = phaseOrderViolations([phase("Goal"), phase("Mystery")], ORDER);
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toContain("phase('Mystery') is not in the declared phase order");
  });

  test("an agent declared for an earlier phase but run in a later one has escaped; a preload for a later one has not", () => {
    expect(agentPhaseViolations([phase("Ship"), agentCall("late", "Goal")], ORDER)).toHaveLength(1);
    expect(agentPhaseViolations([phase("Goal"), agentCall("preload", "Scope")], ORDER)).toEqual([]);
  });

  test("callGraph is the same string for the same run and differs when a call differs", () => {
    const a = [phase("Goal"), agentCall("x", "Goal")];
    expect(callGraph(a)).toBe(callGraph([phase("Goal"), agentCall("x", "Goal")]));
    expect(callGraph(a)).not.toBe(callGraph([phase("Goal"), agentCall("y", "Goal")]));
  });
});
