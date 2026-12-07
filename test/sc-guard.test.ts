/**
 * SpecSCGuard hook tests
 *
 * Tests for the PostToolUse hook that validates new SC lines
 * in specs/*.md files against the matcher registry.
 *
 * AC-1: Hook triggers on Edit/Write to specs/*.md
 * AC-2: Detects new SC lines via diff
 * AC-3: Strict mode blocks unmatchable SCs
 * AC-4: Behavioral suffix enforcement
 * AC-5: Message content includes SC id, reason, fix instructions
 */
import { describe, test, expect } from "bun:test";
import {
  detectNewSCs,
  validateNewSCs,
  type SCValidationResult,
} from "../lib/sc-guard";

// ── AC-2: Diff-based SC detection ──────────────────────────

describe("detectNewSCs", () => {
  test("detects SC lines added in new content that were not in old", () => {
    const oldContent = [
      "---",
      "compliance: strict",
      "testable: true",
      "---",
      "",
      "# My Spec",
      "",
      "- [ ] SC-100: AGENTS.md exists",
    ].join("\n");

    const newContent = [
      "---",
      "compliance: strict",
      "testable: true",
      "---",
      "",
      "# My Spec",
      "",
      "- [ ] SC-100: AGENTS.md exists",
      "- [ ] SC-101: specs/ directory exists",
    ].join("\n");

    const result = detectNewSCs(oldContent, newContent);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("SC-101");
    expect(result[0].statement).toBe("specs/ directory exists");
  });

  test("returns empty array when no new SCs are added", () => {
    const content = "- [ ] SC-100: AGENTS.md exists\n";
    const result = detectNewSCs(content, content);
    expect(result).toHaveLength(0);
  });

  test("detects multiple new SCs added at once", () => {
    const oldContent = "# Spec\n";
    const newContent = [
      "# Spec",
      "- [ ] SC-200: AGENTS.md exists",
      "- [ ] SC-201: specs/ directory exists",
      "- [ ] SC-202: bun test passes",
    ].join("\n");

    const result = detectNewSCs(oldContent, newContent);
    expect(result).toHaveLength(3);
    expect(result.map(s => s.id)).toEqual(["SC-200", "SC-201", "SC-202"]);
  });

  test("ignores already-checked SCs (- [x])", () => {
    const oldContent = "# Spec\n";
    const newContent = [
      "# Spec",
      "- [x] SC-300: AGENTS.md exists",
      "- [ ] SC-301: specs/ directory exists",
    ].join("\n");

    // Only unchecked SCs should be detected as new
    const result = detectNewSCs(oldContent, newContent);
    // SC-300 is checked so it's not a "new" SC line needing validation
    // SC-301 is unchecked and new
    expect(result.some(s => s.id === "SC-301")).toBe(true);
  });
});

// ── AC-3: Strict mode blocking ─────────────────────────────

describe("validateNewSCs — strict mode", () => {
  test("blocks unmatchable SCs in strict mode", () => {
    const newSCs = [
      { id: "SC-500", statement: "this is totally unmatchable gibberish" },
    ];

    const results = validateNewSCs(newSCs, "strict");
    expect(results).toHaveLength(1);
    expect(results[0].blocked).toBe(true);
    expect(results[0].scId).toBe("SC-500");
  });

  test("allows matchable SCs in strict mode", () => {
    const newSCs = [
      { id: "SC-501", statement: "AGENTS.md exists" },
    ];

    const results = validateNewSCs(newSCs, "strict");
    const sc501 = results.find(r => r.scId === "SC-501");
    expect(sc501).toBeUndefined(); // no validation issue = not in results
  });

  test("allows behavioral SCs with suffix in strict mode", () => {
    const newSCs = [
      { id: "SC-502", statement: "Agent reads AGENTS.md before starting work (behavioral)" },
    ];

    const results = validateNewSCs(newSCs, "strict");
    const sc502 = results.find(r => r.scId === "SC-502");
    expect(sc502).toBeUndefined(); // behavioral with suffix = allowed
  });
});

// ── AC-4: Behavioral suffix enforcement ────────────────────

describe("validateNewSCs — behavioral suffix", () => {
  test("rejects unmatchable SC without (behavioral) suffix", () => {
    const newSCs = [
      { id: "SC-9430", statement: "agent always follows the rules" },
    ];

    const results = validateNewSCs(newSCs, "strict");
    expect(results).toHaveLength(1);
    expect(results[0].blocked).toBe(true);
    expect(results[0].scId).toBe("SC-9430");
  });

  test("accepts unmatchable SC with explicit (behavioral) suffix", () => {
    const newSCs = [
      { id: "SC-9431", statement: "agent always follows the rules (behavioral)" },
    ];

    const results = validateNewSCs(newSCs, "strict");
    const sc601 = results.find(r => r.scId === "SC-9431");
    expect(sc601).toBeUndefined(); // allowed because of (behavioral) suffix
  });

  test("does not silently relabel unmatchable SCs as behavioral", () => {
    const newSCs = [
      { id: "SC-9432", statement: "some unmatchable requirement" },
    ];

    const results = validateNewSCs(newSCs, "strict");
    expect(results).toHaveLength(1);
    // The result should NOT have any behavioral relabeling — it's a rejection
    expect(results[0].reason).not.toContain("relabel");
    expect(results[0].reason).not.toContain("auto");
  });
});

// ── AC-3 + permissive mode ─────────────────────────────────

describe("validateNewSCs — permissive mode", () => {
  test("warns but does not block in permissive mode", () => {
    const newSCs = [
      { id: "SC-700", statement: "unmatchable requirement here" },
    ];

    const results = validateNewSCs(newSCs, "permissive");
    expect(results).toHaveLength(1);
    expect(results[0].blocked).toBe(false);
    expect(results[0].scId).toBe("SC-700");
  });
});

// ── AC-5: Message content ──────────────────────────────────

describe("validateNewSCs — message content", () => {
  test("block message includes SC id", () => {
    const newSCs = [
      { id: "SC-800", statement: "unmatchable stuff" },
    ];

    const results = validateNewSCs(newSCs, "strict");
    expect(results).toHaveLength(1);
    expect(results[0].message).toContain("SC-800");
  });

  test("block message includes reason for rejection", () => {
    const newSCs = [
      { id: "SC-801", statement: "unmatchable stuff" },
    ];

    const results = validateNewSCs(newSCs, "strict");
    expect(results).toHaveLength(1);
    // Must explain WHY it's rejected
    expect(results[0].message).toMatch(/no.*match|unmatchable|no.*pattern/i);
  });

  test("block message includes fix instructions", () => {
    const newSCs = [
      { id: "SC-802", statement: "unmatchable stuff" },
    ];

    const results = validateNewSCs(newSCs, "strict");
    expect(results).toHaveLength(1);
    // Must tell user HOW to fix it
    expect(results[0].message).toMatch(/\(behavioral\)|matcher-registry|create-sc|pattern/i);
  });

  test("warning message in permissive mode includes SC id and reason", () => {
    const newSCs = [
      { id: "SC-803", statement: "unmatchable stuff" },
    ];

    const results = validateNewSCs(newSCs, "permissive");
    expect(results).toHaveLength(1);
    expect(results[0].message).toContain("SC-803");
    expect(results[0].message).toMatch(/warn|permissive/i);
  });
});

// ── AC-1: Hook file structure ──────────────────────────────

describe("SpecSCGuard hook file", () => {
  test("hook file exists at hooks/SpecSCGuard.hook.ts", async () => {
    const { existsSync } = await import("fs");
    const { join } = await import("path");
    const root = join(import.meta.dir, "..");
    expect(existsSync(join(root, "hooks", "SpecSCGuard.hook.ts"))).toBe(true);
  });

  test("hook file contains PostToolUse event type", async () => {
    const { readFileSync } = await import("fs");
    const { join } = await import("path");
    const root = join(import.meta.dir, "..");
    const content = readFileSync(join(root, "hooks", "SpecSCGuard.hook.ts"), "utf-8");
    expect(content).toContain("PostToolUse");
  });

  test("hook file references Edit and Write tool names", async () => {
    const { readFileSync } = await import("fs");
    const { join } = await import("path");
    const root = join(import.meta.dir, "..");
    const content = readFileSync(join(root, "hooks", "SpecSCGuard.hook.ts"), "utf-8");
    expect(content).toMatch(/Edit/);
    expect(content).toMatch(/Write/);
  });

  test("hook file references specs/*.md targeting", async () => {
    const { readFileSync } = await import("fs");
    const { join } = await import("path");
    const root = join(import.meta.dir, "..");
    const content = readFileSync(join(root, "hooks", "SpecSCGuard.hook.ts"), "utf-8");
    expect(content).toMatch(/specs.*\.md|specs\//);
  });
});

// ── #3973: every rule a new SC line must pass is listed in specs-routing.md ──

import { readFileSync as readRuleFile, existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join as joinRulePath } from "path";
import {
  NEW_SC_RULES,
  NEW_SC_RULES_HEADING,
  renderNewSCRules,
} from "../lib/new-sc-rules";

const SC_GUARD_ROOT = joinRulePath(import.meta.dir, "..");

/**
 * The `rule: "<id>"` literals in the body of validateNewSCs.
 *
 * Limit: a text reading. A refusal built outside this slice, or with a
 * non-literal `rule`, is not seen here; the `GuardRuleId` type (typecheck)
 * is what catches a literal that is not in the registry.
 */
function refusalRuleLiterals(source: string): string[] {
  const start = source.indexOf("export function validateNewSCs(");
  const end = source.indexOf("// ── Git diff helper");
  expect(start, "validateNewSCs was not found in lib/sc-guard.ts").toBeGreaterThan(-1);
  expect(end, "the anchor after validateNewSCs was not found").toBeGreaterThan(start);
  return [...source.slice(start, end).matchAll(/\brule: "([a-z-]+)"/g)].map(m => m[1]);
}

describe("specs-routing.md names every rule a new SC line must pass (#3973)", () => {
  const routing = readRuleFile(joinRulePath(SC_GUARD_ROOT, ".claude/rules/specs-routing.md"), "utf-8");
  const guardSource = readRuleFile(joinRulePath(SC_GUARD_ROOT, "lib/sc-guard.ts"), "utf-8");
  const guardIds = NEW_SC_RULES.filter(r => r.guard).map(r => r.id as string);

  test("the committed rule file carries the generated list, heading and all", () => {
    expect(routing).toContain(`## ${NEW_SC_RULES_HEADING}`);
    expect(
      routing,
      "specs-routing.md does not hold the list as the generator renders it: run `bun bin/rungate.ts scaffold .`, never hand-edit",
    ).toContain(renderNewSCRules(["CODE-REVIEW-CONVERGENCE-SPEC.md"]));
  });

  test("every rule names the check that enforces it, and each path it names exists", () => {
    for (const r of NEW_SC_RULES) {
      const paths = [...r.enforcedBy.matchAll(/`([\w./-]+\/[\w./-]+)`/g)].map(m => m[1]);
      expect(paths.length, `${r.id} names no file as its enforcing check`).toBeGreaterThan(0);
      for (const p of paths) {
        expect(existsSync(joinRulePath(SC_GUARD_ROOT, p)), `${r.id} names ${p}, which is not in the tree`).toBe(true);
      }
      expect(routing).toContain(`**${r.id}**`);
    }
  });

  test("a project without rungate's CRC spec is told none of the rules: each names a rungate-only path", () => {
    expect(renderNewSCRules([])).toBe("");
    expect(renderNewSCRules(["SOME-OTHER-SPEC.md"])).toBe("");
    const own = renderNewSCRules(["CODE-REVIEW-CONVERGENCE-SPEC.md"]);
    for (const r of NEW_SC_RULES) expect(own).toContain(`**${r.id}**`);
  });

  test("each rule validateNewSCs refuses on is in the registry, and each registry guard rule is refused on", () => {
    const literals = refusalRuleLiterals(guardSource);
    expect(literals.length, "no refusal rule literal parsed, so the comparison is over nothing").toBeGreaterThan(0);
    expect([...new Set(literals)].sort()).toEqual([...guardIds].sort());
  });

  test("CONTROL: a rule added to validateNewSCs without a registry entry is seen", () => {
    const fake = guardSource.replace(
      /rule: "matchable-or-behavioral",\n(\s*)\}\);/,
      'rule: "matchable-or-behavioral",\n$1});\n$1results.push({ rule: "brand-new-rule" });',
    );
    expect(fake).not.toBe(guardSource);
    expect([...new Set(refusalRuleLiterals(fake))].sort()).not.toEqual([...guardIds].sort());
  });

  test("a refusal carries its rule and points at the specs-routing.md list", () => {
    for (const mode of ["strict", "permissive"] as const) {
      const [r] = validateNewSCs([{ id: "SC-9101", statement: "unmatchable stuff" }], mode);
      expect(guardIds).toContain(r.rule);
      expect(r.message).toContain(r.rule);
      expect(r.message).toContain(".claude/rules/specs-routing.md");
      expect(r.message).toContain(NEW_SC_RULES_HEADING);
    }
  });

  test("a refusal in a project whose specs-routing.md has no list does not point at one", () => {
    const dir = mkdtempSync(joinRulePath(tmpdir(), "sc-guard-consumer-"));
    try {
      mkdirSync(joinRulePath(dir, ".claude/rules"), { recursive: true });
      // The file EXISTS but holds no list: only the heading check can tell it from a project that has one.
      writeFileSync(joinRulePath(dir, ".claude/rules/specs-routing.md"), "| Spec | Governs |\n");
      for (const mode of ["strict", "permissive"] as const) {
        const [r] = validateNewSCs([{ id: "SC-9101", statement: "unmatchable stuff" }], mode, dir);
        expect(r.message).toContain(r.rule);
        expect(r.message).not.toContain("specs-routing.md");
      }
      writeFileSync(joinRulePath(dir, ".claude/rules/specs-routing.md"), `## ${NEW_SC_RULES_HEADING}\n`);
      const [withList] = validateNewSCs([{ id: "SC-9101", statement: "unmatchable stuff" }], "strict", dir);
      expect(withList.message).toContain("specs-routing.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
