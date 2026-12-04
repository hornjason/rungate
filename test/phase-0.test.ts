import { test, expect, describe, beforeAll } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { execSync } from "child_process";
import { join } from "path";
import { runScaffoldConformity } from "../lib/conformity";
import { scaffoldFixture, freshFixtureRoot, seedRolesConfig, ROLES_CANARY_MODEL, checkSpecDrift, generatedProseWords } from "./helpers/scaffold-fixture";

// Scaffolded at module scope, because the conformity list is COLLECTED there.
// `test/phase-0-collection-stability.test.ts` has what a `beforeAll` cost (#799).
const OUTPUT = freshFixtureRoot("rungate-phase0-");
const ROLES_OUTPUT = freshFixtureRoot("rungate-phase0-roles-");

// --commit, because SC-99/SC-100 below are about the commit. It became
// opt-in in #216; a fixture that wants it has to ask, like a consumer does.
scaffoldFixture(OUTPUT, undefined, { commit: true });

// 60s: a scaffold is ~6.2s; the 5s default only passed because #71 died first.
beforeAll(() => { scaffoldFixture(ROLES_OUTPUT, seedRolesConfig(ROLES_OUTPUT)); }, 60_000);

describe("Phase 0: Pre-flight + static files", () => {
  test("spec-drift: governing specs haven't changed", () => { checkSpecDrift(); });

  // ── Conformity engine: auto-matched SCs from OUTPUT specs ──
  // SC-S01 through SC-S53 in scaffold-verification-spec.md
  runScaffoldConformity(OUTPUT);

  // ── Harness template verification (not in OUTPUT — cross-project) ──
  describe("SC-88/SC-89: harness prompt templates", () => {
    const harnessPrompts = join(import.meta.dir, "..", "prompts");
    const templates = [
      "discovery", "marcus", "quinn", "rook", "serena", "aditi",
      "environment", "container-rebuild", "container-verify",
      "rca", "blast-radius", "prevention", "regression", "read-before-write",
      "quinn-decision-tree", "evidence-hierarchy", "ac-format",
      "coding-principles", "testing-strategy", "escalation-decision-tree",
    ];
    for (const t of templates) {
      test(`${t}.md exists`, () => { expect(existsSync(join(harnessPrompts, `${t}.md`))).toBe(true); });
    }
  });

  // ── Config-driven output verification (relationship checks) ──
  describe("config-driven verification", () => {
    test("SC-101: rungate.json has detected port from Makefile (3000)", () => {
      const config = JSON.parse(readFileSync(join(OUTPUT, ".claude/rungate/config.json"), "utf-8"));
      // A release candidate `X-rc.N` scaffolds too (ADR-036).
      expect(config.harnessVersion).toMatch(/^\d+\.\d+\.\d+(-(rc|drill)\.\d+)?$/);
      expect(new Date(config.scaffoldedAt).getTime()).toBeGreaterThan(0);
      expect(config.dev.apiBase).toBe("http://localhost:3000");
    });

    test("SC-101: rungate.json has envVars from .env.example", () => {
      const config = JSON.parse(readFileSync(join(OUTPUT, ".claude/rungate/config.json"), "utf-8"));
      expect(config.envVars).toContain("API_PORT");
      expect(config.envVars).toContain("DATABASE_URL");
      expect(config.envVars).toContain("SECRET_KEY");
    });

    test("SC-6: no hardcoded project names", () => {
      const config = JSON.parse(readFileSync(join(OUTPUT, ".claude/rungate/config.json"), "utf-8"));
      expect(config.project).not.toContain("DailyBriefDashboard");
      expect(config.project).not.toContain("asaCommandCenter");
    });

    test("SC-15: fields without source are null, not guessed", () => {
      const config = JSON.parse(readFileSync(join(OUTPUT, ".claude/rungate/config.json"), "utf-8"));
      expect(config.dev.start).toBeDefined();
      expect(config.dev.uiBase).toBeNull();
      expect(config.dev).toHaveProperty("uiBase");
    });

    test("SC-21: no hardcoded port defaults (5173, 7778)", () => {
      const raw = readFileSync(join(OUTPUT, ".claude/rungate/config.json"), "utf-8");
      expect(raw).not.toContain("5173");
      expect(raw).not.toContain("7778");
    });

    test("SC-86: ci.yml uses runner and bunVersion from rungate.json", () => {
      const config = JSON.parse(readFileSync(join(OUTPUT, ".claude/rungate/config.json"), "utf-8"));
      const ci = readFileSync(join(OUTPUT, ".github/workflows/ci.yml"), "utf-8");
      expect(ci).toContain(config.ci.runner);
      expect(ci).toContain(config.ci.bunVersion);
    });

    test("SC-107: prod.apiBase null (not in Makefile)", () => {
      const config = JSON.parse(readFileSync(join(OUTPUT, ".claude/rungate/config.json"), "utf-8"));
      expect(config.prod.apiBase).toBeNull();
    });

    test("SC-2: rungate.json consumers from CODE-MAP scan", () => {
      const config = JSON.parse(readFileSync(join(OUTPUT, ".claude/rungate/config.json"), "utf-8"));
      expect(Array.isArray(config.consumers)).toBe(true);
      expect(config.consumers.length).toBeGreaterThan(0);
      expect(config.consumers).toContain("index");
    });

    test("SC-3: AGENTS.md environment shows config values", () => {
      const content = readFileSync(join(OUTPUT, "AGENTS.md"), "utf-8");
      const config = JSON.parse(readFileSync(join(OUTPUT, ".claude/rungate/config.json"), "utf-8"));
      if (config.dev?.apiBase) expect(content).toContain(config.dev.apiBase);
      if (config.dev?.start) expect(content).toContain(config.dev.start);
    });

    test("quinn.md shows detected port, not hardcoded default", () => {
      const content = readFileSync(join(OUTPUT, ".claude/agents/quinn.md"), "utf-8");
      expect(content).not.toContain("localhost:7778");
      expect(content).not.toContain("localhost:5173");
    });

    test("CODE-MAP detects routes from src/index.ts", () => {
      const content = readFileSync(join(OUTPUT, "CODE-MAP.md"), "utf-8");
      expect(content).toContain("/api/health");
    });
  });

  // ── Git state verification ──
  describe("post-scaffold git state", () => {
    test("SC-91: pre-commit hook with secret scan", () => {
      expect(existsSync(join(OUTPUT, ".git/hooks/pre-commit"))).toBe(true);
      const content = readFileSync(join(OUTPUT, ".git/hooks/pre-commit"), "utf-8");
      expect(content).toMatch(/secret|AKIA|sk-|ghp_|password/i);
    });

    test("SC-92: pre-push hook with conformity", () => {
      expect(existsSync(join(OUTPUT, ".git/hooks/pre-push"))).toBe(true);
      const content = readFileSync(join(OUTPUT, ".git/hooks/pre-push"), "utf-8");
      expect(content).toMatch(/bun test|conformity/i);
    });

    test("SC-99: scaffold files tracked by git", () => {
      const status = execSync("git status --porcelain", { cwd: OUTPUT, encoding: "utf-8" });
      const untrackedHarness = status.split("\n").filter(
        (l) => l.startsWith("??") && (l.includes("AGENTS.md") || l.includes("CODE-MAP.md") || l.includes(".claude/"))
      );
      expect(untrackedHarness).toEqual([]);
    });

    test("SC-100: scaffold creates a commit", () => {
      const log = execSync("git log --oneline -1", { cwd: OUTPUT, encoding: "utf-8" });
      expect(log.toLowerCase()).toContain("scaffold");
    });
  });

  // ── Brief quality verification (custom logic — not auto-matchable) ──
  describe("brief quality", () => {
    test("SC-138: Core Principles in agent-principles.md rule (not in brief)", () => {
      const rulePath = join(OUTPUT, ".claude/rules/agent-principles.md");
      if (existsSync(rulePath)) {
        const content = readFileSync(rulePath, "utf-8");
        const match = content.match(/## Core Principles\n([\s\S]*?)(?=\n## )/);
        if (match) {
          const rules = match[1].split("\n").filter(l => l.startsWith("- "));
          expect(rules.length).toBeLessThanOrEqual(10);
        }
      }
    });

    test("SC-139: AGENTS.md rules content under 200 words", () => {
      const reading = generatedProseWords(join(OUTPUT, "AGENTS.md"));
      // The fixture carries a Hard Constraints section since #568, and the
      // cap is on what the HARNESS writes — see the helper for why.
      expect(reading.preserved, "the fixture lost its constraints, so the exclusion hides nothing").not.toBeNull();
      expect(reading.words).toBeLessThanOrEqual(200);
      expect(reading.stillOnDisk, "the excluded section is not in the file either").toBe(true);
    });

    test("SC-140/SC-145: identity before methodology in brief", () => {
      const content = readFileSync(join(OUTPUT, ".claude/agents/marcus.md"), "utf-8");
      const nameIdx = content.indexOf("name: marcus");
      const workflowIdx = content.indexOf("## Workflow");
      expect(nameIdx).toBeLessThan(workflowIdx);
    });

    test("AC-4: roles.json model reaches the generated marcus brief", () => {
      const rolesPath = join(ROLES_OUTPUT, ".claude/rungate/roles.json");
      expect(existsSync(rolesPath)).toBe(true);
      expect(readFileSync(rolesPath, "utf-8")).toContain(ROLES_CANARY_MODEL);

      const brief = readFileSync(join(ROLES_OUTPUT, ".claude/agents/marcus.md"), "utf-8");
      expect(brief).toContain(`model: ${ROLES_CANARY_MODEL}`);
    });

    // #72 AC-4. SC-74 below used to be unfalsifiable: the golden fixture
    // shipped its own tsconfig.json, scaffoldFixture copies the fixture
    // wholesale, and the scaffold never wrote that file — so SC-74 asserted
    // strict mode on a file checked into this repo, not on scaffold output.
    // The fixture no longer carries one; this test fails the moment anyone
    // adds it back, which would silently restore the vacuous pass.
    test("#72 AC-4: the golden fixture ships no tsconfig.json", () => {
      expect(existsSync(join(import.meta.dir, "fixtures/golden-project/tsconfig.json"))).toBe(false);
    });

    test("SC-74: tsconfig.json strict mode", () => {
      const tsconfig = JSON.parse(readFileSync(join(OUTPUT, "tsconfig.json"), "utf-8"));
      expect(tsconfig.compilerOptions?.strict).toBe(true);
    });
  });

});
