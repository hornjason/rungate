/**
 * #5331 — a consumer chooses, in committed config, the `paths:` of `alignment-process.md`,
 * and `scaffold --fix` keeps them (asaCommandCenter #3412 trimmed it by hand and the
 * generator put it back). `instructionSurface.alignmentProcessPaths: ["docs/adr/**"]`
 * loads the rule on those paths only. Without the choice nothing changes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { generateAgentsMd, generateScopedRules } from "../lib/generators/agents-md";
import { mockProjectScan } from "../lib/generators/types";
import { alignmentProcessRule, ALIGNMENT_PROCESS_RULE_FILE, PROCESS_STEPS } from "../lib/scaffold/process-rules";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function consumer(instructionSurface?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "launch-budget-5331-"));
  roots.push(dir);
  mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
  const config: Record<string, unknown> = { project: "consumer", repo: "acme/consumer" };
  if (instructionSurface) config.instructionSurface = instructionSurface;
  writeFileSync(join(dir, ".claude", "rungate", "config.json"), JSON.stringify(config));
  return dir;
}

const CHOSEN = { alignmentProcessPaths: ["docs/adr/**"] };
const agents = (root: string) => generateAgentsMd(mockProjectScan({ root, name: "consumer" }), "2026-01-01");
const processRule = (root: string) =>
  generateScopedRules(mockProjectScan({ root, name: "consumer" })).find(r => r.filename === ALIGNMENT_PROCESS_RULE_FILE)!
    .content;

describe("#5331: a consumer's `paths:` on alignment-process.md", () => {
  test("chosen: the rule carries the consumer's paths block, and the same steps", () => {
    const rule = processRule(consumer(CHOSEN));
    expect(rule).toContain('paths:\n  - "docs/adr/**"\n---');
    for (const s of PROCESS_STEPS) expect(rule).toContain(`${s.step}. ${s.text}`);
  });

  test("unchosen: no paths block, exactly today's unscoped rule", () => {
    for (const root of [consumer(), consumer({ alignmentProcessPaths: [] }), consumer({ budgetBytes: 20000 })]) {
      const rule = processRule(root);
      expect(rule.startsWith("---\ndescription: ")).toBe(true);
      expect(rule).not.toContain("paths:");
      expect(rule).toBe(alignmentProcessRule({ scoped: false }));
    }
  });

  test("chosen: AGENTS.md is byte-identical to the unchosen one", () => {
    expect(agents(consumer(CHOSEN))).toBe(agents(consumer()));
  });

  test("a path that is not a non-empty string is refused", () => {
    expect(() => processRule(consumer({ alignmentProcessPaths: [""] }))).toThrow(/alignmentProcessPaths/);
    expect(() => processRule(consumer({ alignmentProcessPaths: ["  "] }))).toThrow(/alignmentProcessPaths/);
    expect(processRule(consumer({ alignmentProcessPaths: [" docs/adr/** "] }))).toContain('paths:\n  - "docs/adr/**"\n---');
    expect(() => processRule(consumer({ alignmentProcessPaths: [1] }))).toThrow(/alignmentProcessPaths/);
    expect(() => processRule(consumer({ alignmentProcessPaths: "docs/**" }))).toThrow(/alignmentProcessPaths/);
  });

  test("a consumer's paths win over this repository's scoped default", () => {
    const rule = alignmentProcessRule({ scoped: true, paths: ["specs/**"] });
    expect(rule).toContain('paths:\n  - "specs/**"\n---');
    expect(rule).not.toContain('  - "docs/adr/**"');
  });

  test("alignmentProcessRule renders several paths in order", () => {
    const rule = alignmentProcessRule({ scoped: false, paths: ["docs/adr/**", "specs/**"] });
    expect(rule).toContain('paths:\n  - "docs/adr/**"\n  - "specs/**"\n---');
  });
});

