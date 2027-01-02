/**
 * Generator unit test: agent-briefs
 * AC-4: Tests generators with mock ProjectScan data
 */
import { test, expect, describe } from "bun:test";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { generateAgentBriefs } from "../lib/generators/agent-briefs";
import { generateAgentsMd } from "../lib/generators/agents-md";
import { mockProjectScan, type ProjectScan } from "../lib/generators/types";

describe("generateAgentBriefs with mock ProjectScan", () => {
  test("returns record of agent name to content string", () => {
    const scan = mockProjectScan({
      name: "test-project",
      identity: "Test project for brief generation",
      sourceDirs: ["src", "lib"],
    });
    const result = generateAgentBriefs(scan);
    expect(typeof result).toBe("object");
    expect(result.marcus).toBeDefined();
    expect(typeof result.marcus).toBe("string");
  });

  test("generated marcus brief has frontmatter with name", () => {
    const scan = mockProjectScan({ name: "brief-test" });
    const result = generateAgentBriefs(scan);
    expect(result.marcus).toMatch(/^---\n/);
    expect(result.marcus).toContain("name: marcus");
  });

  test("no unfilled ${VAR} template variables remain", () => {
    const scan = mockProjectScan({
      name: "clean-vars",
      identity: "Clean variable test",
      sourceDirs: ["src"],
    });
    const result = generateAgentBriefs(scan);
    for (const [agent, content] of Object.entries(result)) {
      const unfilled = content.match(/\$\{[A-Z_]+\}/g);
      expect(unfilled).toBeNull();
    }
  });

  test("briefs no longer contain PROJECT_IDENTITY (moved to AGENTS.md)", () => {
    const scan = mockProjectScan({
      name: "identity-test",
      identity: "Unique identity for AC4 testing",
    });
    const result = generateAgentBriefs(scan);
    expect(result.marcus).not.toContain("${PROJECT_IDENTITY}");
  });

  test("briefs no longer contain SHARED_RULES (moved to .claude/rules/agent-principles.md)", () => {
    const scan = mockProjectScan({ name: "shared-test" });
    const result = generateAgentBriefs(scan);
    expect(result.marcus).not.toContain("${SHARED_RULES}");
  });

  test("includes source dirs when present", () => {
    const scan = mockProjectScan({
      name: "dirs-test",
      sourceDirs: ["src", "lib", "gates"],
    });
    const result = generateAgentBriefs(scan);
    expect(result.marcus).toContain("`src/`");
    expect(result.marcus).toContain("`lib/`");
  });

  test("includes prompt routing when provided", () => {
    const scan = mockProjectScan({
      name: "routing-test",
      promptRouting: {
        marcus: [
          { file: "prompts/coding.md", when: "Coding standards" },
        ],
      },
    });
    const result = generateAgentBriefs(scan);
    expect(result.marcus).toContain("prompts/coding.md");
    expect(result.marcus).toContain("Coding standards");
  });

  test("uses agentMeta from scan for frontmatter", () => {
    const scan = mockProjectScan({
      name: "meta-test",
      agentMeta: {
        marcus: {
          description: "Custom description for marcus",
          tools: "[Bash, Read, Write]",
          model: "sonnet",
        },
      },
    });
    const result = generateAgentBriefs(scan);
    expect(result.marcus).toContain("description: Custom description for marcus");
  });

  test("AC-4: DEFAULT_AGENT_META not defined in agent-briefs.ts — imported from create-brief", () => {
    const src = readFileSync(join(import.meta.dir, "..", "lib", "generators", "agent-briefs.ts"), "utf-8");
    // Must not DEFINE DEFAULT_AGENT_META (no "const DEFAULT_AGENT_META" or "Record<string, AgentMeta> =")
    expect(src).not.toContain("const DEFAULT_AGENT_META");
    // Must import it from create-brief instead
    expect(src).toContain("import { buildAgentMeta, DEFAULT_AGENT_META }");
  });
});

// #5503 — the Marcus brief names the type check AGENTS.md's row names, from the
// same decision (`typecheckDecision`), and no line at all where there is none.
describe("the Marcus brief's type-check line follows typecheckDecision (#5503)", () => {
  const BRIEF_LINE = /^- Run `([^`]+)` before reporting done$/m;
  const ROW = /^\| Type check \| `([^`]+)` \|$/m;

  function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "brief-typecheck-"));
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), body);
    }
    return root;
  }

  function read(root: string): { brief: string; briefCmd: string | null; rowCmd: string | null } {
    const scan = mockProjectScan({ root, name: "tc-project" });
    const brief = generateAgentBriefs(scan).marcus;
    const agentsMd = generateAgentsMd(scan);
    return {
      brief,
      briefCmd: brief.match(BRIEF_LINE)?.[1] ?? null,
      rowCmd: agentsMd.match(ROW)?.[1] ?? null,
    };
  }

  const cases: Array<[string, Record<string, string>, string | null]> = [
    ["no tsconfig.json: no line", { "package.json": '{"name":"p"}' }, null],
    ["tsconfig.json alone: bunx tsc --noEmit", { "package.json": '{"name":"p"}', "tsconfig.json": "{}" }, "bunx tsc --noEmit"],
    [
      "scripts.typecheck: bun run typecheck",
      { "package.json": '{"name":"p","scripts":{"typecheck":"tsc --noEmit -p ."}}', "tsconfig.json": "{}" },
      "bun run typecheck",
    ],
    [
      "scripts/typecheck.ts: bun scripts/typecheck.ts",
      { "package.json": '{"name":"p"}', "tsconfig.json": "{}", "scripts/typecheck.ts": "export {};\n" },
      "bun scripts/typecheck.ts",
    ],
  ];

  for (const [label, files, expected] of cases) {
    test(label, () => {
      const root = project(files);
      try {
        const { brief, briefCmd, rowCmd } = read(root);
        // AGENTS.md's row is asserted on its own, so a change that moved both together is still read.
        expect(rowCmd).toBe(expected);
        expect(briefCmd).toBe(rowCmd);
        expect(brief).not.toContain("${TYPE_CHECK");
        // No command, no line: the bullet is gone whole, not left empty.
        if (expected === null) {
          expect(brief).not.toContain("tsc --noEmit");
          expect(brief).not.toContain("before reporting done");
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
