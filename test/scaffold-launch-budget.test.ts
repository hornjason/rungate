/**
 * #5331 — a consumer chooses, in committed config, short generated AGENTS.md
 * sections and a scoped `alignment-process.md`, and `scaffold --fix` keeps them.
 *
 * asaCommandCenter #3412 trimmed those two by hand and `scaffold --fix` put both
 * back, because the generator had no way to be told. The choice lives under
 * `instructionSurface` in `.claude/rungate/config.json`:
 *
 *   agentsMdSections: "short"            — shorter Commands and Install sections
 *   alignmentProcessPaths: ["docs/adr/**"] — the rule loads on these paths only
 *
 * Without the choice nothing changes for anyone (the "unchosen" cases).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { generateAgentsMd, generateScopedRules } from "../lib/generators/agents-md";
import { mockProjectScan } from "../lib/generators/types";
import { commandNamesLine } from "../lib/cli-commands";
import { alignmentProcessRule, ALIGNMENT_PROCESS_RULE_FILE } from "../lib/scaffold/process-rules";
import { PROCESS_STEPS } from "../lib/scaffold/process-rules";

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

const CHOSEN = { agentsMdSections: "short", alignmentProcessPaths: ["docs/adr/**"] };
const agents = (root: string) => generateAgentsMd(mockProjectScan({ root, name: "consumer" }), "2026-01-01");
const processRule = (root: string) =>
  generateScopedRules(mockProjectScan({ root, name: "consumer" })).find(r => r.filename === ALIGNMENT_PROCESS_RULE_FILE)!
    .content;

describe("#5331: short AGENTS.md sections", () => {
  test("chosen: the generated AGENTS.md is at least 1,000 bytes shorter than the full one", () => {
    const full = Buffer.byteLength(agents(consumer()));
    const short = Buffer.byteLength(agents(consumer(CHOSEN)));
    expect(full - short).toBeGreaterThanOrEqual(1000);
  });

  test("chosen: every load-bearing phrase the checks read survives", () => {
    const md = agents(consumer(CHOSEN));
    for (const phrase of [
      "## Rules",
      "Never fake results or hide failures",
      "Fix the source, not the output",
      "Read PROJECT-STATE.md first",
      "## Commands",
      "| Test |",
      "## Workflow",
      "**Test:**",
      "## Install / Consume",
      "bunx rungate --help",
      ".claude/rules/reporting-upstream.md",
    ]) {
      expect(md, `the short form lost "${phrase}"`).toContain(phrase);
    }
  });

  test("unchosen: byte-identical to today's full sections, whether the key is absent or says full", () => {
    const base = agents(consumer());
    expect(agents(consumer({ budgetBytes: 20000 }))).toBe(base);
    expect(agents(consumer({ agentsMdSections: "full" }))).toBe(base);
    expect(base).toContain("| Every CLI command |");
  });

  test("an unknown value is refused, never read as full", () => {
    expect(() => agents(consumer({ agentsMdSections: "tiny" }))).toThrow(/agentsMdSections/);
  });

  test("the generator is a fixed point: a second render is the same bytes", () => {
    const root = consumer(CHOSEN);
    expect(agents(root)).toBe(agents(root));
  });
});

describe("#5331: a consumer's `paths:` on alignment-process.md", () => {
  test("chosen: the rule carries the consumer's paths block, and the same steps", () => {
    const rule = processRule(consumer(CHOSEN));
    expect(rule).toContain('paths:\n  - "docs/adr/**"\n---');
    for (const s of PROCESS_STEPS) expect(rule).toContain(`${s.step}. ${s.text}`);
  });

  test("unchosen: no paths block, exactly today's unscoped rule", () => {
    expect(processRule(consumer())).toBe(alignmentProcessRule({ scoped: false }));
    expect(processRule(consumer({ alignmentProcessPaths: [] }))).toBe(alignmentProcessRule({ scoped: false }));
  });

  test("a path that is not a non-empty string is refused", () => {
    expect(() => processRule(consumer({ alignmentProcessPaths: [""] }))).toThrow(/alignmentProcessPaths/);
  });

  test("alignmentProcessRule renders several paths in order", () => {
    const rule = alignmentProcessRule({ scoped: false, paths: ["docs/adr/**", "specs/**"] });
    expect(rule).toContain('paths:\n  - "docs/adr/**"\n  - "specs/**"\n---');
  });
});

describe("#5331: the command names stay findable under short sections", () => {
  const routing = (root: string) =>
    generateScopedRules(mockProjectScan({ root, name: "consumer" })).find(r => r.filename === "commands-routing.md")!
      .content;

  test("chosen: AGENTS.md drops the names line and the path-scoped routing rule carries it, saying so", () => {
    const root = consumer(CHOSEN);
    expect(agents(root)).not.toContain(commandNamesLine());
    expect(routing(root)).toContain(commandNamesLine());
    expect(routing(root)).not.toContain("AGENTS.md names every command");
  });

  test("unchosen: AGENTS.md names every command and the rule says so", () => {
    const root = consumer();
    expect(agents(root)).toContain(commandNamesLine());
    expect(routing(root)).toContain("AGENTS.md names every command");
    expect(routing(root)).not.toContain(commandNamesLine());
  });

  test("chosen: the short Install section still carries the install and scaffold commands", () => {
    const md = agents(consumer(CHOSEN));
    expect(md).toContain("`bun add -d rungate`");
    expect(md).toContain("`bunx rungate scaffold .`");
  });
});
