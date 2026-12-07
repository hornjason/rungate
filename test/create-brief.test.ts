import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { generateBriefTemplate, registerRole, buildAgentMeta } from "../lib/create-brief";

const ROOT = join(import.meta.dir, "..");
const TEMPLATES_DIR = join(ROOT, "templates", "agent-briefs");

describe("create-brief", () => {
  describe("AC-1: generateBriefTemplate produces lean template", () => {
    test("generated template does NOT contain ${PROJECT_IDENTITY} (moved to AGENTS.md)", () => {
      const content = generateBriefTemplate("tester", "Test engineer who verifies changes");
      expect(content).not.toContain("${PROJECT_IDENTITY}");
    });

    test("generated template has standard frontmatter", () => {
      const content = generateBriefTemplate("tester", "Test engineer");
      expect(content).toMatch(/^---\n/);
      expect(content).toMatch(/doc-type:\s*reference/);
      expect(content).toMatch(/status:\s*active/);
    });

    test("generated template has identity line with role name", () => {
      const content = generateBriefTemplate("tester", "Test engineer");
      expect(content).toMatch(/You are.*Tester/i);
    });

    test("generated template does NOT contain ${SHARED_RULES} (moved to .claude/rules/)", () => {
      const content = generateBriefTemplate("tester", "Test engineer");
      expect(content).not.toContain("${SHARED_RULES}");
    });
  });

  describe("AC-2: Generated template has >= 5 standard sections", () => {
    test("template has Context section", () => {
      const content = generateBriefTemplate("tester", "Test engineer");
      expect(content).toMatch(/^## Context/m);
    });

    test("template has Workflow section", () => {
      const content = generateBriefTemplate("tester", "Test engineer");
      expect(content).toMatch(/^## Workflow/m);
    });

    test("template has Never Do section", () => {
      const content = generateBriefTemplate("tester", "Test engineer");
      expect(content).toMatch(/^## Never Do/m);
    });

    test("template has Report section", () => {
      const content = generateBriefTemplate("tester", "Test engineer");
      expect(content).toMatch(/^## Report/m);
    });

    test("template has Rules section", () => {
      const content = generateBriefTemplate("tester", "Test engineer");
      expect(content).toMatch(/^## Rules/m);
    });

    test("template has at least 5 standard sections total", () => {
      const content = generateBriefTemplate("tester", "Test engineer");
      const sectionCount = (content.match(/^## (Context|Workflow|Never Do|Report|Rules)/gm) || []).length;
      expect(sectionCount).toBeGreaterThanOrEqual(5);
    });
  });

  describe("AC-3: registerRole puts the role in the project's config", () => {
    // #415: the role goes where the LOADER says the config is, so the test
    // hands over a project root rather than a path it picked itself.
    let projectRoot = "";
    let tmpConfig = "";

    beforeAll(() => {
      projectRoot = mkdtempSync(join(tmpdir(), "rungate-create-brief-"));
      tmpConfig = `${projectRoot}/.claude/rungate.json`;
      mkdirSync(`${projectRoot}/.claude`, { recursive: true });
    });

    afterAll(() => {
      try { rmSync(projectRoot, { recursive: true }); } catch {}
    });

    test("adds new role with brief, isolation, and standardTask", () => {
      const initialConfig = {
        project: "test",
        repo: "test/test",
        issueRepo: "test/test",
        roles: {}
      };
      writeFileSync(tmpConfig, JSON.stringify(initialConfig, null, 2));

      expect(registerRole(projectRoot, "tester3", "Test engineer who verifies changes"))
        .toBe(tmpConfig);

      const updated = JSON.parse(readFileSync(tmpConfig, "utf-8"));
      expect(updated.roles.tester3).toBeDefined();
      expect(updated.roles.tester3.brief).toBe(".claude/agents/tester3.md");
      expect(updated.roles.tester3.isolation).toBe("worktree");
      expect(updated.roles.tester3.standardTask).toBeTruthy();
    });

    test("does not overwrite existing roles", () => {
      const initialConfig = {
        project: "test",
        repo: "test/test",
        issueRepo: "test/test",
        roles: {
          marcus: {
            brief: ".claude/agents/marcus.md",
            isolation: "worktree",
            standardTask: "existing task"
          }
        }
      };
      writeFileSync(tmpConfig, JSON.stringify(initialConfig, null, 2));

      registerRole(projectRoot, "tester3", "Test engineer");

      const updated = JSON.parse(readFileSync(tmpConfig, "utf-8"));
      expect(updated.roles.marcus.standardTask).toBe("existing task");
      expect(updated.roles.tester3).toBeDefined();
    });

    test("throws if role already exists", () => {
      const initialConfig = {
        project: "test",
        repo: "test/test",
        issueRepo: "test/test",
        roles: {
          tester3: {
            brief: ".claude/agents/tester3.md",
            isolation: "worktree",
            standardTask: "existing"
          }
        }
      };
      writeFileSync(tmpConfig, JSON.stringify(initialConfig, null, 2));

      expect(() => registerRole(projectRoot, "tester3", "Test engineer")).toThrow(/already exists/);
    });

    test("throws on an unscaffolded project rather than inventing a layout", () => {
      const bare = `${projectRoot}-bare`;
      mkdirSync(bare, { recursive: true });
      try {
        expect(() => registerRole(bare, "tester3", "Test engineer"))
          .toThrow(/No rungate config found/);
      } finally {
        rmSync(bare, { recursive: true, force: true });
      }
    });
  });

  describe("AC-4: buildAgentMeta reads from harness roles config", () => {
    test("builds agentMeta record from roles config", () => {
      const harnessConfig = {
        roles: {
          marcus: {
            description: "Principal engineer",
            tools: "[Bash, Read, Write, Edit]",
            model: "sonnet",
            tiers: { reinforcement: ["Testing Rules"] },
          },
          quinn: {
            description: "QA engineer",
            tools: "[Bash, Read]",
            model: "sonnet",
          },
        },
      };
      const result = buildAgentMeta(harnessConfig);
      expect(result.marcus).toBeDefined();
      expect(result.marcus.description).toBe("Principal engineer");
      expect(result.marcus.tools).toBe("[Bash, Read, Write, Edit]");
      expect(result.marcus.model).toBe("sonnet");
      expect(result.marcus.tiers?.reinforcement).toEqual(["Testing Rules"]);
      expect(result.quinn).toBeDefined();
      expect(result.quinn.description).toBe("QA engineer");
    });

    test("returns empty record when no roles in config", () => {
      const result = buildAgentMeta({});
      expect(Object.keys(result).length).toBe(0);
    });

    test("returns empty record for null config", () => {
      const result = buildAgentMeta(null);
      expect(Object.keys(result).length).toBe(0);
    });

    test("uses sensible defaults for missing fields", () => {
      const harnessConfig = {
        roles: {
          custom: {
            description: "Custom agent",
          },
        },
      };
      const result = buildAgentMeta(harnessConfig);
      expect(result.custom.tools).toBe("[Bash, Read]");
      expect(result.custom.model).toBe("sonnet");
    });
  });
});
