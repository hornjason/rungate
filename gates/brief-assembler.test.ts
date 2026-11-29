import { test, expect, describe, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { PACKAGED_BRIEF_POLICIES, loadBriefPolicySet } from "../lib/agent-brief-validation";
import { shipSkillPath } from "../lib/ship-skill-folder";

const TEST_BASE = `/tmp/brief-asm-test-${process.pid}`;
const TEST_SLUG = `brief-test-${process.pid}`;
const WORK_DIR = join(TEST_BASE, TEST_SLUG);
const SF = join(WORK_DIR, "workflow-state.json");
const PROJECT_ROOT = join(TEST_BASE, "project");

function minimalState(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    schemaVersion: 2,
    issue: 9999,
    repo: "test/repo",
    issueRepo: "test/repo",
    projectRoot: PROJECT_ROOT,
    slug: TEST_SLUG,
    phase: "BUILD",
    issueGoal: "Implement the brief assembler module for deterministic Marcus brief generation",
    acs: [
      {
        id: "AC-1",
        type: "CODE",
        statement: "brief-assembler.ts exports assembleBrief function with correct signature",
        threshold: { op: "contains", value: "assembleBrief", unit: "export" },
        evidenceMethod: { type: "grep", command: "grep 'export.*assembleBrief' gates/brief-assembler.ts" },
        evidence: null,
        verdict: "PENDING",
      },
      {
        id: "AC-2",
        type: "CODE",
        statement: "Generated brief includes Goal, ACs, Files, Scope, and Verify sections",
        threshold: { op: ">=", value: 5, unit: "sections" },
        evidenceMethod: { type: "grep", command: "grep -c '## ' /tmp/brief.md" },
        evidence: null,
        verdict: "PENDING",
        contextFiles: [
          { path: "gates/brief-assembler.ts", reason: "implementation" },
          { path: "gates/orchestrator.ts", reason: "state management" },
        ],
      },
    ],
    gates: {},
    changelog: [],
    governingSpec: {
      path: "/tmp/test-spec.md",
      detectedFrom: "test",
    },
    ...overrides,
  };
}

function createState(overrides: Record<string, any> = {}): void {
  mkdirSync(WORK_DIR, { recursive: true });
  writeFileSync(SF, JSON.stringify(minimalState(overrides), null, 2));
}

function setupProjectRoot(): void {
  mkdirSync(join(PROJECT_ROOT, ".claude"), { recursive: true });
  writeFileSync(
    join(PROJECT_ROOT, ".claude", "rungate.json"),
    JSON.stringify({
      project: "TestProject",
      dev: { apiBase: "http://localhost:7778", start: "make dev-all" },
      test: { apiBase: "http://localhost:7776" },
      prod: { apiBase: "http://localhost:7777" },
    }),
  );
}

import {
  assembleBrief,
  loadBriefPolicies,
  validateBriefAgainst,
  type AssembleResult,
} from "./brief-assembler";

describe("brief-assembler", () => {
  beforeEach(() => {
    mkdirSync(WORK_DIR, { recursive: true });
    setupProjectRoot();
  });

  afterEach(() => {
    try { rmSync(TEST_BASE, { recursive: true, force: true }); } catch {}
  });

  describe("assembleBrief", () => {
    test("generates brief with all required sections", async () => {
      createState();

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      expect(result.validated).toBe(true);
      expect(result.acCount).toBe(2);
      expect(existsSync(result.briefPath)).toBe(true);

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).toContain("## Context");
      expect(brief).toContain("## Task");
      expect(brief).toContain("## Scope");
      expect(brief).toContain("## Verify");
    });

    test("includes issue goal in task section", async () => {
      createState({ issueGoal: "Fix the widget rendering bug in customer detail view" });

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).toContain("Fix the widget rendering bug in customer detail view");
    });

    test("includes ACs with thresholds", async () => {
      createState();

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).toContain("AC-1");
      expect(brief).toContain("AC-2");
      expect(brief).toContain("assembleBrief");
    });

    test("deduplicates context files in Files section", async () => {
      createState({
        acs: [
          {
            id: "AC-1", type: "CODE",
            statement: "First criterion with context files for testing dedup",
            threshold: { op: "contains", value: "foo" },
            evidenceMethod: { type: "grep", command: "grep foo bar" },
            evidence: null, verdict: "PENDING",
            contextFiles: [
              { path: "gates/orchestrator.ts", reason: "state" },
              { path: "gates/schema.ts", reason: "types" },
            ],
          },
          {
            id: "AC-2", type: "CODE",
            statement: "Second criterion sharing context file for dedup test",
            threshold: { op: "contains", value: "bar" },
            evidenceMethod: { type: "grep", command: "grep bar baz" },
            evidence: null, verdict: "PENDING",
            contextFiles: [
              { path: "gates/orchestrator.ts", reason: "state again" },
              { path: "gates/run-gate.ts", reason: "runner" },
            ],
          },
        ],
      });

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      expect(result.contextFileCount).toBe(3);
      const brief = readFileSync(result.briefPath, "utf-8");
      const orchestratorMatches = brief.match(/gates\/orchestrator\.ts/g);
      expect(orchestratorMatches).toHaveLength(1);
    });

    test("includes governing spec in Spec Alignment section", async () => {
      createState({
        governingSpec: {
          path: "/Users/test/specs/MY-SPEC.md",
          detectedFrom: "discovery",
        },
      });

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).toContain("Spec Alignment");
      expect(brief).toContain("MY-SPEC.md");
    });

    test("includes verify commands from AC evidence methods", async () => {
      createState({
        acs: [
          {
            id: "AC-1", type: "CODE",
            statement: "Verify command appears in brief for validation purposes",
            threshold: { op: "contains", value: "PASS" },
            evidenceMethod: { type: "command", command: "bun test --isolate gates/self-heal.test.ts" },
            evidence: null, verdict: "PENDING",
          },
        ],
      });

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).toContain("bun test --isolate gates/self-heal.test.ts");
    });

    test("writes brief to workDir/marcus-brief.md", async () => {
      createState();

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      expect(result.briefPath).toBe(join(WORK_DIR, "marcus-brief.md"));
    });

    test("handles missing governingSpec gracefully", async () => {
      createState({ governingSpec: undefined });

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      expect(result.validated).toBe(true);
      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).toContain("## Context");
    });

    test("handles empty ACs array", async () => {
      createState({ acs: [] });

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      expect(result.acCount).toBe(0);
      expect(result.validated).toBe(true);
    });

    test("handles missing workflow-state.json", async () => {
      await expect(
        assembleBrief({
          slug: TEST_SLUG,
          workDir: "/tmp/nonexistent-dir-xyz",
          projectRoot: PROJECT_ROOT,
        }),
      ).rejects.toThrow(/workflow-state\.json/i);
    });

    test("includes git protocol section with issue number", async () => {
      createState({ issue: 1372 });

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).toContain("Git protocol");
      expect(brief).toContain("1372");
    });

    test("includes scope-out boundaries when available", async () => {
      createState({
        scopeOut: ["gates/run-gate.ts", "gates/orchestrator.ts", "src/"],
      });

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).toContain("gates/run-gate.ts");
      expect(brief).toContain("do NOT touch");
    });

    test("validates brief against policy patterns", async () => {
      createState();

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      expect(result.validated).toBe(true);
    });

    test("AC-1: includes AGENTS.md from projectRoot when present", async () => {
      writeFileSync(
        join(PROJECT_ROOT, "AGENTS.md"),
        "# Agents\n\n## Marcus Webb\nSenior engineer\n\n## Quinn Torres\nQA lead\n",
      );
      createState();

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).toContain("AGENTS.md");
      expect(brief).toContain("## Context");
    });

    test("AC-1: omits AGENTS.md reference when file does not exist", async () => {
      createState();

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).not.toContain("AGENTS.md");
    });

    test("AC-2: includes contextDocs from rungate.json (array form)", async () => {
      writeFileSync(
        join(PROJECT_ROOT, ".claude", "rungate.json"),
        JSON.stringify({
          project: "TestProject",
          contextDocs: ["HARNESS.md", "DESIGN.md"],
        }),
      );
      createState();

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).toContain("HARNESS.md");
      expect(brief).toContain("DESIGN.md");
      expect(result.contextFileCount).toBeGreaterThanOrEqual(2);
    });

    test("AC-2: includes contextDocs from rungate.json (object form)", async () => {
      writeFileSync(
        join(PROJECT_ROOT, ".claude", "rungate.json"),
        JSON.stringify({
          project: "TestProject",
          contextDocs: {
            routing: "DOCS.md",
            model: "MODEL.md",
            architecture: "ARCHITECTURE.md",
          },
        }),
      );
      createState();

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).toContain("DOCS.md");
      expect(brief).toContain("MODEL.md");
      expect(brief).toContain("ARCHITECTURE.md");
    });

    test("AC-3: no hardcoded harness-owned template paths in context", async () => {
      createState();

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      expect(brief).not.toContain("MarcusContext.md");
      expect(brief).not.toContain("MarcusChecklist.md");
    });

    test("AC-4: produces >= 5 sections from structured data only", async () => {
      writeFileSync(
        join(PROJECT_ROOT, "AGENTS.md"),
        "# Agents\n## Marcus Webb\nSenior engineer\n",
      );
      writeFileSync(
        join(PROJECT_ROOT, ".claude", "rungate.json"),
        JSON.stringify({
          project: "TestProject",
          contextDocs: ["HARNESS.md"],
        }),
      );
      createState({
        governingSpec: { path: "/tmp/spec.md", detectedFrom: "test" },
        scopeOut: ["src/secret.ts"],
      });

      const result = await assembleBrief({
        slug: TEST_SLUG,
        workDir: WORK_DIR,
        projectRoot: PROJECT_ROOT,
      });

      const brief = readFileSync(result.briefPath, "utf-8");
      const sectionHeaders = brief.match(/^## /gm) || [];
      expect(sectionHeaders.length).toBeGreaterThanOrEqual(5);
      expect(result.validated).toBe(true);
    });
  });
});

/**
 * #1174: the policies the package SHIPS are the ones that get read.
 *
 * `BRIEF_POLICIES_PATH` was `$HOME/.claude/skills/ship/brief-policies.json`
 * and nothing else, while `config/brief-policies.json` — which the tarball
 * does carry — was never opened. Measured on the author's own machine on
 * 2026-10-22, the `$HOME` copy does not exist either, so validation had been
 * running through a hardcoded second copy of the patterns on every machine,
 * reporting `validated: true` from a policy file it had never read.
 */
describe("#1174: brief policies resolve to the packaged config", () => {
  const PACKAGED = join(import.meta.dir, "..", "config", "brief-policies.json");

  test("the packaged policy file exists where the module resolves it", () => {
    // Also the input CLOSURE-8 reads statically: this is a module-relative
    // runtime read, so `config/` leaving `files[]` fails that check too. Since
    // #2993 the module is the one loader, `lib/agent-brief-validation.ts`.
    expect(PACKAGED_BRIEF_POLICIES).toBe(PACKAGED);
    expect(existsSync(PACKAGED)).toBe(true);
  });

  test("every agent type the package ships is present in the loaded policies", () => {
    // Asserted as containment rather than equality because the `$HOME` copy
    // is an OVERRIDE: it may add or replace an agent type, and it must never
    // be able to delete one the package ships.
    const shipped = JSON.parse(readFileSync(PACKAGED, "utf-8"));
    const loaded = loadBriefPolicies();
    for (const agentType of Object.keys(shipped.policies)) {
      expect(Object.keys(loaded.policies)).toContain(agentType);
    }
    expect(Object.keys(shipped.policies).length).toBeGreaterThan(0);
  });

  test("the loaded marcus patterns are the shipped ones, not a copy in the code", () => {
    const shipped = JSON.parse(readFileSync(PACKAGED, "utf-8"));
    const names = loadBriefPolicies().policies.marcus.requiredPatterns.map((p: any) => p.name);
    expect(names).toEqual(shipped.policies.marcus.requiredPatterns.map((p: any) => p.name));
  });

  test("an empty policy set REFUSES rather than validating every brief", () => {
    // The UNMEASURED half. An empty `requiredPatterns` passes everything and
    // cannot be told apart from no validation at all, which is the state the
    // old `catch {}` fell into on a malformed file.
    expect(() => validateBriefAgainst("anything at all", { policies: { marcus: { requiredPatterns: [] } } }))
      .toThrow(/no requiredPatterns/);
    // Review round 2 of #2960: a file with no `policies` object is refused one
    // step earlier, naming that, as the guard names it.
    expect(() => validateBriefAgainst("anything at all", {})).toThrow(/has no "policies" object/);
  });

  test("a brief missing a required section still fails, with the real patterns", () => {
    // The other direction: the refusal above must not be the only outcome
    // the loaded policies can produce, or the check would be vacuous.
    expect(validateBriefAgainst("nothing useful here", loadBriefPolicies())).toBe(false);
  });
});

// #2993: the gates and the brief guard read brief policies through one loader,
// `loadBriefPolicySet`, so the gates hold no reading of their own: what they
// validate against is the loader's set for `$HOME/.claude`, and what they
// refuse is the loader's reason. The table of shapes both readers share is in
// `test/brief-policy-pattern.test.ts`.
describe("#2993: the gates load brief policies through the guard's loader", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  const scratch = () => {
    const d = mkdtempSync(join(tmpdir(), "rg-2993-gates-"));
    made.push(d);
    return d;
  };
  // The gates read the PAI directory, as the guard does (review of #3007).
  // Bun's homedir() is fixed at launch, so PAI_DIR is what a test can point.
  const asHome = <T>(home: string, read: () => T): T => {
    const was = { HOME: process.env.HOME, PAI_DIR: process.env.PAI_DIR };
    process.env.HOME = home;
    process.env.PAI_DIR = join(home, ".claude");
    try {
      return read();
    } finally {
      if (was.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = was.HOME;
      if (was.PAI_DIR === undefined) delete process.env.PAI_DIR;
      else process.env.PAI_DIR = was.PAI_DIR;
    }
  };

  test("#2993: what the gates load is the loader's set for $HOME/.claude, with an override and without one", () => {
    const bare = scratch();
    expect(asHome(bare, loadBriefPolicies)).toEqual(loadBriefPolicySet(join(bare, ".claude")));
    const home = scratch();
    const file = shipSkillPath(join(home, ".claude"), "brief-policies.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ policies: { marcus: { requiredPatterns: [{ name: "x", pattern: "x" }] } } }));
    const set = loadBriefPolicySet(join(home, ".claude"));
    expect(asHome(home, loadBriefPolicies)).toEqual(set);
    // The override replaced marcus and kept the shipped quinn and rook.
    expect("policies" in set && Object.keys(set.policies).sort()).toEqual(["marcus", "quinn", "rook"]);
  });

  test("#2993: a packaged file that is absent, not JSON, or has no policies object is unreadable, naming it", () => {
    const d = scratch();
    const absent = join(d, "absent.json");
    const notJson = join(d, "not-json.json");
    const noMap = join(d, "no-map.json");
    writeFileSync(notJson, "{ \"policies\": {, }");
    writeFileSync(noMap, JSON.stringify({ policies: [] }));
    for (const [packaged, says] of [
      [absent, `brief policies not found at ${absent}`],
      [notJson, `brief policies ${notJson} is not JSON`],
      [noMap, `brief policies ${noMap} has no "policies" object (it is an array)`],
    ] as const) {
      const set = loadBriefPolicySet(join(d, ".claude"), packaged);
      expect("unreadable" in set ? set.unreadable : "read as a policy set", packaged).toContain(says);
    }
  });

  test("#2993: the gates refuse with the loader's reason, word for word", () => {
    const home = scratch();
    const file = shipSkillPath(join(home, ".claude"), "brief-policies.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{ \"policies\": {, }");
    const set = loadBriefPolicySet(join(home, ".claude"));
    if (!("unreadable" in set)) throw new Error("a not-JSON override was read as a policy set");
    expect(set.unreadable).toContain(`brief policies override ${file} is not JSON`);
    expect(() => asHome(home, loadBriefPolicies)).toThrow(set.unreadable);
  });
});
