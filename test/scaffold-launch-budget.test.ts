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

// The unscoped rule as main renders it, byte for byte (#5349, Ops's review of #5345).
const UNSCOPED_RULE =
  "---\ndescription: The four-step process — an agreement is not real until it is an issue\n---\n\n## An agreement is not real until it is an issue\n\n1. Agree and file one issue the same turn, naming its files.\n2. Bigger than one issue, or a rule or gate change: an ADR from `docs/adr/TEMPLATE.md`, its criteria in the spec, and `/dry-run` until the repository owner agrees; the author then sets `status: accepted` in the same pull request, and the owner merges it.\n3. On merge, `.github/workflows/adr-accepted.yml` places the plan on the tracker.\n4. Each pull request says `Fixes #N`; `closing-references` refuses one that closes no issue, or whose issue names no criterion nor `serves no criterion`.\n\n**Exempt.** Step 1 skips work that decides the issues — an ADR, a retro, a review, an audit — as its pull request closes the issue it was filed under. Step 4 skips a pull request whose files are all `project-state.json`, `PROJECT-STATE.md` and `SUCCESS.md`: the diff decides, never the branch name.\n\nSteps 3 and 4 are enforced: `adr-accepted.yml` places an accepted ADR's plan,\nand `closing-references` is the check that refuses a pull request breaking\nstep 4. It also refuses one whose ADR carries a plan and still says\n`status: proposed`, because that plan would never be placed.\nSteps 1 and 2 are otherwise yours.\n";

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
      expect(rule).toBe(UNSCOPED_RULE);
    }
    // A literal, so a change to the unscoped output cannot pass by agreeing with itself.
    expect(alignmentProcessRule({ scoped: false })).toBe(UNSCOPED_RULE);
  });

  test("duplicate globs are rendered once, in first-seen order", () => {
    const rule = processRule(consumer({ alignmentProcessPaths: ["docs/**", "specs/**", "docs/**", " docs/** "] }));
    expect(rule).toContain('paths:\n  - "docs/**"\n  - "specs/**"\n---');
    expect(rule.split('  - "docs/**"').length - 1).toBe(1);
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

