import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { cpSync, existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { execSync } from "child_process";
import { join } from "path";
import { initFixtureRepo, commitFixture } from "./helpers/git-fixture";
import { loadRoleConfig } from "../lib/config-readers";
import { generateAgentBriefsStep } from "../lib/scaffold/steps";

const FIXTURE = join(import.meta.dir, "fixtures/golden-project");
let OUTPUT = "";
const SCAFFOLD = join(import.meta.dir, "..", "scripts", "scaffold-project.ts");
const TEMPLATES_DIR = join(import.meta.dir, "..", "templates", "agent-briefs");

afterAll(() => {
  rmSync(OUTPUT, { recursive: true, force: true });
});

beforeAll(() => {
  // Clean and setup output directory
  OUTPUT = mkdtempSync(join(tmpdir(), "rungate-agent-brief-template-"));
  mkdirSync(OUTPUT, { recursive: true });

  // Copy golden fixture
  execSync(`cp -r ${FIXTURE}/. ${OUTPUT}/`);

  // Init git (required for scaffold)
  initFixtureRepo(OUTPUT);
  commitFixture(OUTPUT, "init fixture");

  // Run scaffold
  try {
    execSync(`bun run ${SCAFFOLD} ${OUTPUT} --fix`, { timeout: 60000, encoding: "utf-8", stdio: "pipe" });
  } catch (e) {
    // Scaffold may fail — tests should still run and report what's wrong
    console.error("Scaffold failed:", e);
  }
  // Fixture copy + git init + full scaffold: measured 9.1s. See phase-0 for why
  // the 5s default went unnoticed — the hook used to die before it got here.
}, 60_000);

describe("Agent Brief Template Tests", () => {

  describe("SC-351: Each generated brief has all 8 required sections", () => {
    const briefPath = join(OUTPUT, ".claude/agents/marcus.md");

    test("generated marcus.md exists", () => {
      expect(existsSync(briefPath)).toBe(true);
    });

    test("has frontmatter section with name, description, tools, model", () => {
      const content = readFileSync(briefPath, "utf-8");
      expect(content).toMatch(/^---[\s\S]*?---/m);
      expect(content).toMatch(/name:\s*marcus/i);
    });

    test("has identity line describing role", () => {
      const content = readFileSync(briefPath, "utf-8");
      // Looking for "You are Marcus" or similar identity statement
      expect(content).toMatch(/You are.*Marcus/i);
    });

    test("project identity NOT in brief (moved to AGENTS.md + rules)", () => {
      const content = readFileSync(briefPath, "utf-8");
      expect(content).not.toContain("${PROJECT_IDENTITY}");
    });

    test("shared rules NOT in brief (moved to .claude/rules/agent-principles.md)", () => {
      const content = readFileSync(briefPath, "utf-8");
      expect(content).not.toContain("${SHARED_RULES}");
    });

    test("has agent-specific workflow or rules section", () => {
      const content = readFileSync(briefPath, "utf-8");
      expect(content).toMatch(/##?\s*(Workflow|Testing Rules|TDD)/i);
    });

    test("has Context section with AGENTS.md reference", () => {
      const content = readFileSync(briefPath, "utf-8");
      expect(content).toMatch(/##?\s*Context/i);
      expect(content).toMatch(/AGENTS\.md/i);
    });

    test("has Reference section (prompt routing or source dirs)", () => {
      const content = readFileSync(briefPath, "utf-8");
      // Reference section might be Source Dirs or routing table
      expect(content).toMatch(/##?\s*(Reference|Source|src\/|lib\/)/i);
    });
  });

  describe("SC-357: Template variables filled from project scan", () => {
    const briefPath = join(OUTPUT, ".claude/agents/marcus.md");

    test("reads project values from package.json", () => {
      const pkgPath = join(OUTPUT, "package.json");
      expect(existsSync(pkgPath)).toBe(true);
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
      expect(pkg.name).toBe("golden-fixture");
    });

    test("project description in AGENTS.md, not in brief", () => {
      const content = readFileSync(briefPath, "utf-8");
      const agentsContent = readFileSync(join(OUTPUT, "AGENTS.md"), "utf-8");
      expect(agentsContent).toContain("Test fixture for RunGate");
      expect(content).not.toContain("${PROJECT_IDENTITY}");
    });

    test("TECH_STACK variable filled (mentions bun or dependencies)", () => {
      const content = readFileSync(briefPath, "utf-8");
      // Should mention tech from package.json scripts or dependencies
      expect(content).toMatch(/bun|test|module/i);
    });

    test("no ${...} template markers remain in generated brief", () => {
      const content = readFileSync(briefPath, "utf-8");
      const unfilled = content.match(/\$\{[A-Z_]+\}/g);
      expect(unfilled).toBeNull();
    });
  });

  describe("AC-4: agentMeta read from roles config, not hardcoded", () => {
    test("scaffold pipeline reads agentMeta from roles config", () => {
      // After decomposition, this logic lives in lib/scaffold/steps.ts (the deep module)
      const stepsSrc = readFileSync(join(import.meta.dir, "..", "lib", "scaffold", "steps.ts"), "utf-8");
      // Should read from harness roles config, not just use a hardcoded literal
      expect(stepsSrc).toMatch(/harness\?\.roles|roles.*config|getAgentMeta/);
    });

    test("the roles config gives every role description, tools, and model", () => {
      // #1035: this read `.claude/rungate.json` by path. ADR-001 Step E
      // deleted that file from this repo, and D1 forbade the path read
      // before it did — `loadRoleConfig` is the one reader, and it
      // understands both layouts, so this arm keeps working on a consumer
      // that never migrated.
      const roles = loadRoleConfig(join(import.meta.dir, "..")) as Record<string, any>;
      // Positive control: with no roles the sweep below iterates nothing and
      // passes having read no config at all — which is exactly what the path
      // read would have degraded to if the loader had been given a fallback.
      expect(
        Object.keys(roles).length,
        "the roles config is empty — the sweep below would certify nothing",
      ).toBeGreaterThanOrEqual(6);
      for (const [name, role] of Object.entries(roles) as [string, any][]) {
        expect(role.description).toBeTruthy();
        expect(role.tools).toBeTruthy();
        expect(role.model).toBeTruthy();
      }
    });
  });

  describe("AC-5: Existing briefs produce identical output after agentMeta migration", () => {
    const agents = ["marcus", "quinn", "rook", "serena", "aditi", "discovery"];

    /**
     * The roles config the scaffold actually generated these briefs from.
     *
     * Both tests below used to read the HARNESS's own `.claude/rungate.json`
     * while the briefs were generated from the fixture's scaffold defaults
     * into `OUTPUT`. Those are different projects. They agreed only by
     * coincidence, and the coincidence ended the moment rungate raised Quinn
     * and Rook to opus for its own runs — two unrelated diffs in a test that
     * is supposed to be about the fixture.
     */
    function generatedRoles(): Record<string, any> {
      const path = join(OUTPUT, ".claude", "rungate", "roles.json");
      const parsed = JSON.parse(readFileSync(path, "utf-8"));
      return parsed.roles ?? parsed;
    }

    test("the scaffold wrote a roles config to compare against", () => {
      // Positive control: without it both sweeps below iterate an empty
      // object and pass having compared nothing.
      const roles = generatedRoles();
      expect(Object.keys(roles).sort()).toEqual([...agents].sort());
    });

    test("all 6 generated briefs contain correct frontmatter from config", () => {
      const config = { roles: generatedRoles() };

      for (const agent of agents) {
        const briefPath = join(OUTPUT, ".claude/agents", `${agent}.md`);
        if (!existsSync(briefPath)) continue;
        const content = readFileSync(briefPath, "utf-8");
        const roleConfig = config.roles?.[agent];
        if (roleConfig?.description) {
          expect(content).toContain(`description: ${roleConfig.description}`);
        }
      }
    });

    test("generated briefs have 0 fail diff lines against expected frontmatter", () => {
      const config = { roles: generatedRoles() };
      let failDiffs = 0;

      for (const agent of agents) {
        const briefPath = join(OUTPUT, ".claude/agents", `${agent}.md`);
        if (!existsSync(briefPath)) continue;
        const content = readFileSync(briefPath, "utf-8");
        const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
        if (!fmMatch) { failDiffs++; continue; }
        const fm = fmMatch[1];
        const roleConfig = config.roles?.[agent];
        if (!roleConfig) continue;

        // Verify key fields match
        if (roleConfig.description && !fm.includes(`description: ${roleConfig.description}`)) failDiffs++;
        if (roleConfig.tools && !fm.includes(`tools: ${roleConfig.tools}`)) failDiffs++;
        if (roleConfig.model && !fm.includes(`model: ${roleConfig.model}`)) failDiffs++;
      }
      expect(failDiffs).toBe(0);
    });
  });

  // The spec was named here because the number was ambiguous: #392 made the
  // registry read heading-form declarations, and GATE-CONTRACTS-SPEC.md
  // headed a subsection with the same one. Those headings have since been
  // renumbered, so the qualifier is no longer required to earn the credit.
  // It is kept because naming the spec a claim belongs to costs nothing and
  // is what stopped the collision being silent in the first place.
  describe("SC-386 of AGENT-BRIEF-TEMPLATE-SPEC.md: promptKeywords override in rungate.json", () => {
    let OUTPUT_KW = "";
    afterAll(() => {
      if (OUTPUT_KW) rmSync(OUTPUT_KW, { recursive: true, force: true });
    });

    test("default keywords produce routing table entries without config override", () => {
      const briefPath = join(OUTPUT, ".claude/agents/marcus.md");
      const content = readFileSync(briefPath, "utf-8");
      // Marcus should have a Reference section with prompt routing
      expect(content).toMatch(/##?\s*Reference/i);
    });

    test("promptKeywords override merges with defaults and appears in generated brief", () => {
      // Setup: copy golden fixture, add promptKeywords override to rungate.json
      OUTPUT_KW = mkdtempSync(join(tmpdir(), "rungate-agent-brief-keyword-"));
      mkdirSync(OUTPUT_KW, { recursive: true });
      execSync(`cp -r ${FIXTURE}/. ${OUTPUT_KW}/`);
      initFixtureRepo(OUTPUT_KW);

      // Create .claude/rungate.json with promptKeywords override
      mkdirSync(join(OUTPUT_KW, ".claude"), { recursive: true });
      const overrideConfig = {
        promptKeywords: {
          marcus: ["custom-keyword", "special-routing"],
        },
      };
      writeFileSync(
        join(OUTPUT_KW, ".claude", "rungate.json"),
        JSON.stringify(overrideConfig, null, 2),
      );

      // Create a prompt file matching the custom keyword
      mkdirSync(join(OUTPUT_KW, "prompts"), { recursive: true });
      writeFileSync(
        join(OUTPUT_KW, "prompts", "custom-keyword-guide.md"),
        "# Custom Keyword Guide\n\nCustom routing test content.\n",
      );

      execSync("git add -A && git commit -m 'init with keyword override'", {
        cwd: OUTPUT_KW,
        stdio: "pipe",
      });

      // Run scaffold
      execSync(`bun run ${SCAFFOLD} ${OUTPUT_KW} --fix`, {
        timeout: 60000,
        encoding: "utf-8",
        stdio: "pipe",
      });

      // Read marcus brief — should have the custom-keyword prompt routed to marcus
      const briefPath = join(OUTPUT_KW, ".claude/agents/marcus.md");
      const content = readFileSync(briefPath, "utf-8");
      expect(content).toContain("custom-keyword-guide");

      // Verify quinn still has default keywords (override didn't wipe other agents)
      const quinnPath = join(OUTPUT_KW, ".claude/agents/quinn.md");
      if (existsSync(quinnPath)) {
        const quinnContent = readFileSync(quinnPath, "utf-8");
        // Quinn should still have Reference section (default keywords still work)
        expect(quinnContent).toMatch(/##?\s*Reference/i);
      }
    });
  });

  describe("SC-354: Editing template and re-scaffolding updates brief", () => {
    // #2567: this case used to append the canary to the SHIPPED template and
    // restore it in a `finally`. A run killed between the two, or two runs
    // overlapping, left the canary in templates/agent-briefs/marcus.md, and it
    // was committed and reached every consumer. It now edits a temporary copy
    // and points the scaffold's brief step at the copy through its
    // `templatesDir` seam, so there is nothing in the shipped tree to restore.
    test("edit a copy of the templates, re-run the brief step against it, and the edit reaches the brief", () => {
      const shipped = join(TEMPLATES_DIR, "marcus.md");
      expect(existsSync(shipped)).toBe(true);
      const before = readFileSync(shipped, "utf-8");

      const copy = mkdtempSync(join(tmpdir(), "rg-sc354-templates-"));
      try {
        cpSync(TEMPLATES_DIR, copy, { recursive: true });
        const canary = "\n\n## CANARY_MARKER_FOR_SC354\n\nThis line verifies template updates propagate.\n";
        writeFileSync(join(copy, "marcus.md"), before + canary);

        generateAgentBriefsStep(OUTPUT, [], { templatesDir: copy });

        const generated = readFileSync(join(OUTPUT, ".claude/agents/marcus.md"), "utf-8");
        expect(generated, "the edited template did not reach the generated brief").toContain("CANARY_MARKER_FOR_SC354");
        expect(readFileSync(shipped, "utf-8"), "the case modified the shipped template").toBe(before);
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
    });
  });
});
