import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  appendComplianceHistory,
  loadComplianceHistory,
  generateComplianceReport,
  formatComplianceReport,
  detectHillClimbNeeds,
  applyHillClimb,
  hillClimbSkipSentence,
  setComplianceProjectRoot,
  calculatePromotionPrecision,
  getPromotionCandidates,
  type ComplianceEntry,
  type ComplianceReport,
  type HillClimbAction,
  type HillClimbSkipOutcome,
  type PromotionFinding,
} from "../lib/compliance-report.js";
import { loadRungateConfig } from "../lib/config-loader.js";

let TMP = "";

beforeEach(() => {
  TMP = mkdtempSync(join(tmpdir(), "rungate-compliance-"));
  mkdirSync(TMP, { recursive: true });
});

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

function makeEntry(overrides: Partial<ComplianceEntry> = {}): ComplianceEntry {
  return {
    timestamp: new Date().toISOString(),
    issue: "#100",
    role: "marcus",
    scores: {
      "COMP-7": "FOLLOWED",
      "COMP-12": "FOLLOWED",
      "COMP-13": "FOLLOWED",
    },
    total: 13,
    followed: 11,
    pct: 85,
    flagged: [],
    ...overrides,
  };
}

describe("compliance-report", () => {
  describe("history persistence", () => {
    test("appendComplianceHistory creates file if missing", () => {
      const historyPath = join(TMP, "history.jsonl");
      appendComplianceHistory(historyPath, makeEntry());
      expect(existsSync(historyPath)).toBe(true);
    });

    test("appendComplianceHistory appends entries", () => {
      const historyPath = join(TMP, "history.jsonl");
      appendComplianceHistory(historyPath, makeEntry({ issue: "#1" }));
      appendComplianceHistory(historyPath, makeEntry({ issue: "#2" }));
      const lines = readFileSync(historyPath, "utf-8").trim().split("\n");
      expect(lines.length).toBe(2);
      expect(JSON.parse(lines[0]).issue).toBe("#1");
      expect(JSON.parse(lines[1]).issue).toBe("#2");
    });

    test("loadComplianceHistory reads entries", () => {
      const historyPath = join(TMP, "history.jsonl");
      appendComplianceHistory(historyPath, makeEntry({ issue: "#1" }));
      appendComplianceHistory(historyPath, makeEntry({ issue: "#2" }));
      const entries = loadComplianceHistory(historyPath);
      expect(entries.length).toBe(2);
    });

    test("loadComplianceHistory returns empty for missing file", () => {
      const entries = loadComplianceHistory(join(TMP, "missing.jsonl"));
      expect(entries).toEqual([]);
    });
  });

  describe("report generation", () => {
    test("generates report with current score and threshold", () => {
      const current = makeEntry({ followed: 11, total: 13, pct: 85 });
      const report = generateComplianceReport(current, [], 70);
      expect(report.current.pct).toBe(85);
      expect(report.threshold).toBe(70);
      expect(report.belowThreshold).toBe(false);
    });

    test("belowThreshold true when score under threshold", () => {
      const current = makeEntry({ followed: 6, total: 13, pct: 46 });
      const report = generateComplianceReport(current, [], 70);
      expect(report.belowThreshold).toBe(true);
    });

    test("computes trend from history", () => {
      const history = [
        makeEntry({ pct: 50, issue: "#1" }),
        makeEntry({ pct: 60, issue: "#2" }),
        makeEntry({ pct: 70, issue: "#3" }),
        makeEntry({ pct: 80, issue: "#4" }),
      ];
      const current = makeEntry({ pct: 85, issue: "#5" });
      const report = generateComplianceReport(current, history, 70);
      expect(report.trend.pcts).toEqual([50, 60, 70, 80, 85]);
      expect(report.trend.direction).toBe("improving");
    });

    test("detects declining trend", () => {
      const history = [
        makeEntry({ pct: 90, issue: "#1" }),
        makeEntry({ pct: 85, issue: "#2" }),
        makeEntry({ pct: 75, issue: "#3" }),
        makeEntry({ pct: 65, issue: "#4" }),
      ];
      const current = makeEntry({ pct: 60, issue: "#5" });
      const report = generateComplianceReport(current, history, 70);
      expect(report.trend.direction).toBe("declining");
    });

    test("generates per-COMP trend lines", () => {
      const history = [
        makeEntry({ scores: { "COMP-7": "IGNORED", "COMP-13": "FOLLOWED" } }),
        makeEntry({ scores: { "COMP-7": "FOLLOWED", "COMP-13": "FOLLOWED" } }),
      ];
      const current = makeEntry({ scores: { "COMP-7": "FOLLOWED", "COMP-13": "FOLLOWED" } });
      const report = generateComplianceReport(current, history, 70);
      const comp7 = report.compTrends.find((t) => t.compId === "COMP-7");
      expect(comp7).toBeDefined();
      expect(comp7!.passRate).toBeGreaterThan(0.5);
    });

    test("generates alerts for consistently failing COMPs", () => {
      const history = [
        makeEntry({ scores: { "COMP-1": "IGNORED", "COMP-7": "FOLLOWED" } }),
        makeEntry({ scores: { "COMP-1": "IGNORED", "COMP-7": "FOLLOWED" } }),
        makeEntry({ scores: { "COMP-1": "IGNORED", "COMP-7": "FOLLOWED" } }),
      ];
      const current = makeEntry({ scores: { "COMP-1": "IGNORED", "COMP-7": "FOLLOWED" } });
      const report = generateComplianceReport(current, history, 70);
      expect(report.alerts.length).toBeGreaterThan(0);
      expect(report.alerts.some((a) => a.includes("COMP-1"))).toBe(true);
    });
  });

  describe("report formatting", () => {
    test("formatComplianceReport produces readable output", () => {
      const report: ComplianceReport = {
        role: "marcus",
        issue: "#547",
        current: { followed: 11, total: 13, pct: 85 },
        threshold: 70,
        belowThreshold: false,
        trend: { pcts: [62, 69, 77, 85], direction: "improving" },
        compTrends: [
          { compId: "COMP-7", rule: "No cat/head via Bash", lastN: ["FOLLOWED", "FOLLOWED"], passRate: 1.0, direction: "stable" },
          { compId: "COMP-1", rule: "AGENTS.md context", lastN: ["IGNORED", "IGNORED"], passRate: 0, direction: "stable" },
        ],
        alerts: ["COMP-1: 0% pass rate — consider adding AGENTS.md injection"],
      };
      const output = formatComplianceReport(report);
      expect(output).toContain("COMPLIANCE REPORT");
      expect(output).toContain("marcus");
      expect(output).toContain("85%");
      expect(output).toContain("COMP-7");
      expect(output).toContain("ALERT");
    });

    test("formatComplianceReport shows threshold warning when below", () => {
      const report: ComplianceReport = {
        role: "marcus",
        issue: "#100",
        current: { followed: 5, total: 13, pct: 38 },
        threshold: 70,
        belowThreshold: true,
        trend: { pcts: [38], direction: "stable" },
        compTrends: [],
        alerts: [],
      };
      const output = formatComplianceReport(report);
      expect(output).toContain("BELOW THRESHOLD");
    });
  });

  describe("auto hill-climb", () => {
    test("detectHillClimbNeeds returns actions for 3+ consecutive fails", () => {
      const report: ComplianceReport = {
        role: "marcus",
        issue: "#100",
        current: { followed: 8, total: 13, pct: 62 },
        threshold: 70,
        belowThreshold: true,
        trend: { pcts: [62], direction: "stable" },
        compTrends: [
          { compId: "COMP-6", rule: "No duplicate reads", lastN: ["IGNORED", "IGNORED", "IGNORED"], passRate: 0, direction: "stable" },
          { compId: "COMP-13", rule: "TDD ordering", lastN: ["FOLLOWED", "FOLLOWED", "FOLLOWED"], passRate: 1, direction: "stable" },
          { compId: "COMP-12", rule: "Grep before Read", lastN: ["IGNORED", "FOLLOWED", "IGNORED"], passRate: 0.33, direction: "stable" },
        ],
        alerts: [],
      };
      const actions = detectHillClimbNeeds(report);
      expect(actions.length).toBe(1);
      expect(actions[0].compId).toBe("COMP-6");
      expect(actions[0].consecutiveFails).toBe(3);
    });

    test("detectHillClimbNeeds ignores non-brief-fixable COMPs", () => {
      const report: ComplianceReport = {
        role: "marcus",
        issue: "#100",
        current: { followed: 8, total: 13, pct: 62 },
        threshold: 70,
        belowThreshold: true,
        trend: { pcts: [62], direction: "stable" },
        compTrends: [
          { compId: "COMP-1", rule: "AGENTS.md context", lastN: ["IGNORED", "IGNORED", "IGNORED"], passRate: 0, direction: "stable" },
          { compId: "COMP-5", rule: "Governing spec", lastN: ["IGNORED", "IGNORED", "IGNORED"], passRate: 0, direction: "stable" },
        ],
        alerts: [],
      };
      const actions = detectHillClimbNeeds(report);
      expect(actions.length).toBe(0);
    });

    test("applyHillClimb adds reinforcement to brief", () => {
      const briefPath = join(TMP, "marcus.md");
      writeFileSync(briefPath, `---
name: marcus
---

## Core Principles
- Verify before asserting

## Efficiency Rules
- Don't run pwd

## Workflow
1. Write test first
`);
      const actions: HillClimbAction[] = [{
        compId: "COMP-6",
        rule: "No duplicate reads",
        reinforcement: "Read each file exactly ONCE. Use offset/limit to get what you need in one pass.",
        consecutiveFails: 3,
        tier: 1,
      }];
      // #648 AC-6: the destination is NAMED, and the file read back is the
      // one the write REPORTED. Reading `briefPath` and inheriting
      // `DEFAULT_HILL_CLIMB_DESTINATION` was the same assertion only while
      // that default was `COMMIT` — this case is about the splice, so it
      // says which destination it wants rather than depending on the
      // shipped loop's choice, which #648 moved.
      const result = applyHillClimb(briefPath, actions, { destination: "COMMIT" });
      expect(result.applied.length).toBe(1);
      expect(result.applied[0]).toContain("COMP-6");

      expect(result.write).toEqual({ destination: "COMMIT", path: briefPath });
      const updated = readFileSync(result.write.path as string, "utf-8");
      expect(updated).toContain("REINFORCED (auto)");
      expect(updated).toContain("Read each file exactly ONCE");
    });

    test("applyHillClimb skips if reinforcement already present", () => {
      const briefPath = join(TMP, "marcus.md");
      writeFileSync(briefPath, `---
name: marcus
---

## Efficiency Rules
- Read each file exactly ONCE. Use offset/limit to get what you need in one pass.

## Workflow
1. Write test first
`);
      const actions: HillClimbAction[] = [{
        compId: "COMP-6",
        rule: "No duplicate reads",
        reinforcement: "Read each file exactly ONCE. Use offset/limit to get what you need in one pass.",
        consecutiveFails: 4,
        tier: 1,
      }];
      const result = applyHillClimb(briefPath, actions, { destination: "COMMIT" });
      expect(result.applied.length).toBe(0);
      expect(result.skipped.length).toBe(1);
      expect(result.skipped[0]).toContain("already present");
      // #648 AC-6: "nothing was written" asked of the binding rather than
      // left implicit. Under `COMMIT` — the destination that DOES write —
      // a skip must still report no path, which is the claim the earlier
      // version of this case made by saying nothing at all.
      expect(result.write).toEqual({ destination: "COMMIT", path: null });
    });

    test("detectHillClimbNeeds maps DIR-L29 to COMP-2 for escalation", () => {
      const report: ComplianceReport = {
        role: "marcus",
        issue: "#100",
        current: { followed: 8, total: 13, pct: 62 },
        threshold: 70,
        belowThreshold: true,
        trend: { pcts: [62], direction: "stable" },
        compTrends: [
          { compId: "DIR-L29", rule: "bun test at most TWICE", lastN: ["VIOLATED", "VIOLATED", "VIOLATED", "VIOLATED", "VIOLATED", "VIOLATED"], passRate: 0, direction: "stable" },
        ],
        alerts: [],
      };
      const actions = detectHillClimbNeeds(report);
      expect(actions.length).toBe(1);
      expect(actions[0].compId).toBe("COMP-2");
      expect(actions[0].consecutiveFails).toBe(6);
      expect(actions[0].tier).toBe(3);
      expect(actions[0].promotion).toContain("test-run limiter");
    });

    test("detectHillClimbNeeds reads from compliance.json when available", () => {
      const configDir = join(TMP, "project", ".claude", "rungate");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, "compliance.json"), JSON.stringify({
        rules: {
          "COMP-99": {
            description: "Custom test rule from config",
            directives: ["DIR-L99"],
            reinforcement: "Custom reinforcement from compliance.json",
            tiers: { "1": { "action": "reinforce-brief" }, "3": { "action": "deploy-hook", "hook": "CustomGuard" } },
            threshold: { consecutive: 2, promote: 4 }
          }
        },
        defaults: { consecutiveFailThreshold: 2, tierPromotionThreshold: 4 },
        organize: { fileTypes: [".md"], artifactClassification: {}, externalSources: [] }
      }));

      setComplianceProjectRoot(join(TMP, "project"));

      const report: ComplianceReport = {
        role: "marcus",
        issue: "#100",
        current: { followed: 8, total: 13, pct: 62 },
        threshold: 70,
        belowThreshold: true,
        trend: { pcts: [62], direction: "stable" },
        compTrends: [
          { compId: "DIR-L99", rule: "Custom rule", lastN: ["VIOLATED", "VIOLATED", "VIOLATED", "VIOLATED"], passRate: 0, direction: "stable" },
        ],
        alerts: [],
      };
      const actions = detectHillClimbNeeds(report);
      expect(actions.length).toBe(1);
      expect(actions[0].compId).toBe("COMP-99");
      expect(actions[0].reinforcement).toBe("Custom reinforcement from compliance.json");
      expect(actions[0].tier).toBe(3);
      expect(actions[0].promotion).toContain("CustomGuard");

      setComplianceProjectRoot("");
    });
  });

  /**
   * Covers SC-2092, SC-2093, SC-2094 (INSTRUCTION-COMPLIANCE-SPEC.md).
   *
   * `applyHillClimb` decided three things about an action it declined to
   * apply and reported all three as English in one `skipped: string[]`. A
   * caller that wanted the tier it was being told to promote to had to parse
   * it back out of a sentence. The decision is now a discriminated outcome
   * and the sentence is derived from it in one place.
   */
  describe("hill-climb skip outcomes (#646)", () => {
    const COMP9_REINFORCEMENT =
      "Total tool calls must stay under 40. Batch related reads, use targeted tests.";
    const COMP7_REINFORCEMENT =
      "NEVER use cat, head, or tail via Bash — including piped (grep | head). Use Read with offset/limit.";

    /** A brief with a section a tier-1 reinforcement can be spliced into. */
    function briefWithSections(): string {
      const briefPath = join(TMP, "marcus.md");
      writeFileSync(briefPath, `---
name: marcus
---

## Efficiency Rules
- Don't run pwd

## Workflow
1. Write test first
`);
      return briefPath;
    }

    test("SC-2092: a tier promotion is a typed outcome carrying tier and promotion as fields", () => {
      const briefPath = briefWithSections();
      const actions: HillClimbAction[] = [{
        compId: "COMP-7",
        rule: "No cat/head via Bash",
        reinforcement: COMP7_REINFORCEMENT,
        consecutiveFails: 5,
        tier: 3,
        promotion: "Deploy ExampleGuard hook",
      }];

      const result = applyHillClimb(briefPath, actions, { destination: "COMMIT" });

      expect(result.skipOutcomes.length).toBe(1);
      expect(result.write).toEqual({ destination: "COMMIT", path: null });
      const outcome = result.skipOutcomes[0]!;
      expect(outcome.kind).toBe("TIER_PROMOTION");
      // The fields, read without parsing them back out of a sentence.
      if (outcome.kind !== "TIER_PROMOTION") throw new Error("narrowing");
      expect(outcome.compId).toBe("COMP-7");
      expect(outcome.tier).toBe(3);
      expect(outcome.promotion).toBe("Deploy ExampleGuard hook");
      expect(result.applied.length).toBe(0);
    });

    test("SC-2092: a reinforcement already in the brief is its own outcome kind", () => {
      const briefPath = join(TMP, "marcus.md");
      writeFileSync(briefPath, `---
name: marcus
---

## Efficiency Rules
- ${COMP7_REINFORCEMENT}

## Workflow
1. Write test first
`);
      const actions: HillClimbAction[] = [{
        compId: "COMP-7",
        rule: "No cat/head via Bash",
        reinforcement: COMP7_REINFORCEMENT,
        consecutiveFails: 4,
        tier: 1,
      }];

      const result = applyHillClimb(briefPath, actions, { destination: "COMMIT" });

      expect(result.skipOutcomes.length).toBe(1);
      expect(result.write).toEqual({ destination: "COMMIT", path: null });
      const outcome = result.skipOutcomes[0]!;
      expect(outcome.kind).toBe("REINFORCEMENT_PRESENT");
      expect(outcome.compId).toBe("COMP-7");
      expect(result.applied.length).toBe(0);
    });

    test("SC-2092: a brief with no section the rule belongs in is its own outcome kind", () => {
      const briefPath = join(TMP, "marcus.md");
      const brief = `---
name: marcus
---

## Core Principles
- Verify before asserting

## Workflow
1. Write test first
`;
      writeFileSync(briefPath, brief);
      // The precondition this case is about, established rather than assumed:
      // none of the three headings the splice looks for is in the brief.
      expect(brief).not.toContain("## Efficiency Rules");
      expect(brief).not.toContain("## Testing Rules");
      expect(brief).not.toContain("## Never Do");

      const actions: HillClimbAction[] = [{
        compId: "COMP-9",
        rule: "Tool call budget",
        reinforcement: COMP9_REINFORCEMENT,
        consecutiveFails: 3,
        tier: 1,
      }];

      const result = applyHillClimb(briefPath, actions, { destination: "COMMIT" });

      expect(result.skipOutcomes.length).toBe(1);
      const outcome = result.skipOutcomes[0]!;
      expect(outcome.kind).toBe("NO_SECTION");
      expect(outcome.compId).toBe("COMP-9");
      expect(result.applied.length).toBe(0);
      // Nothing was spliced, so nothing was written — asked of the binding
      // AND of the file, because the two are different questions (#648
      // AC-6): a `write` reporting no path beside a brief that changed
      // anyway is exactly the state the destination binding exists to make
      // visible.
      expect(result.write).toEqual({ destination: "COMMIT", path: null });
      expect(readFileSync(briefPath, "utf-8")).toBe(brief);
    });

    test("SC-2094: the skip sentences are byte-identical to the three recovered from the transcripts", () => {
      // Recovered from run transcripts under ~/.claude/projects and
      // ~/.rungate, with one substitution: the retired hook name in the promotion
      // sentence is now ExampleGuard (#2942). The sentence's shape is unchanged. These are the lines `scripts/persist-compliance.ts`
      // prints as `HILL-CLIMB skipped: …`, so a reader of that stderr sees
      // exactly the same bytes after this change as before it.
      const RECOVERED = {
        promotion: "COMP-7: TIER 3 PROMOTION needed — Deploy ExampleGuard hook",
        present: "COMP-7: reinforcement already present in brief",
        noSection: "COMP-9: no suitable section found in brief",
      };

      const promotion: HillClimbSkipOutcome = {
        kind: "TIER_PROMOTION",
        compId: "COMP-7",
        tier: 3,
        promotion: "Deploy ExampleGuard hook",
      };
      const present: HillClimbSkipOutcome = { kind: "REINFORCEMENT_PRESENT", compId: "COMP-7" };
      const noSection: HillClimbSkipOutcome = { kind: "NO_SECTION", compId: "COMP-9" };

      expect(hillClimbSkipSentence(promotion)).toBe(RECOVERED.promotion);
      expect(hillClimbSkipSentence(present)).toBe(RECOVERED.present);
      expect(hillClimbSkipSentence(noSection)).toBe(RECOVERED.noSection);

      // …and the strings `applyHillClimb` actually hands its caller are those
      // same bytes, driven through the function rather than asserted of the
      // formatter alone.
      //
      // #648 AC-6: every call here names `DISCARD`. These three cases are
      // about the SENTENCES and apply nothing, so the destination they
      // inherited was invisible to them — and an invisible dependency on
      // `DEFAULT_HILL_CLIMB_DESTINATION` is what made the shipped loop's
      // own destination something nobody had chosen. Naming the
      // non-writing destination also keeps these fixtures from writing
      // into `TMP` for a reason no assertion covers.
      const promoted = applyHillClimb(briefWithSections(), [{
        compId: "COMP-7",
        rule: "No cat/head via Bash",
        reinforcement: COMP7_REINFORCEMENT,
        consecutiveFails: 5,
        tier: 3,
        promotion: "Deploy ExampleGuard hook",
      }], { destination: "DISCARD" });
      expect(promoted.skipped).toEqual([RECOVERED.promotion]);
      expect(promoted.write).toEqual({ destination: "DISCARD", path: null });

      const alreadyThere = join(TMP, "present.md");
      writeFileSync(alreadyThere, `## Efficiency Rules\n- ${COMP7_REINFORCEMENT}\n`);
      const presentRun = applyHillClimb(alreadyThere, [{
        compId: "COMP-7",
        rule: "No cat/head via Bash",
        reinforcement: COMP7_REINFORCEMENT,
        consecutiveFails: 4,
        tier: 1,
      }], { destination: "DISCARD" });
      expect(presentRun.skipped).toEqual([RECOVERED.present]);
      expect(presentRun.write).toEqual({ destination: "DISCARD", path: null });

      const sectionless = join(TMP, "sectionless.md");
      writeFileSync(sectionless, "## Core Principles\n- Verify before asserting\n");
      const noSectionRun = applyHillClimb(sectionless, [{
        compId: "COMP-9",
        rule: "Tool call budget",
        reinforcement: COMP9_REINFORCEMENT,
        consecutiveFails: 3,
        tier: 1,
      }], { destination: "DISCARD" });
      expect(noSectionRun.skipped).toEqual([RECOVERED.noSection]);
      expect(noSectionRun.write).toEqual({ destination: "DISCARD", path: null });
    });

    test("SC-2093: one exported binding produces the sentence, and it is spelled once", () => {
      const libDir = join(import.meta.dir, "..", "lib");
      const source = readFileSync(join(libDir, "compliance-report.ts"), "utf-8");

      const occurrences = (haystack: string, needle: string) =>
        haystack.split(needle).length - 1;

      // The binding itself.
      expect(occurrences(source, "export function hillClimbSkipSentence(")).toBe(1);
      // …and the one site that turns outcomes into the reported strings.
      expect(occurrences(source, ".map(hillClimbSkipSentence)")).toBe(1);

      // No second producer. A mutation of the binding above cannot be held up
      // by a copy of the sentence somewhere else in the module…
      const SENTENCES = [
        "PROMOTION needed",
        "reinforcement already present in brief",
        "no suitable section found in brief",
      ];
      for (const sentence of SENTENCES) {
        expect(occurrences(source, sentence)).toBe(1);
      }

      // …nor by a copy in another module that reports the same decisions.
      const scanned: string[] = [];
      for (const dir of [libDir, join(import.meta.dir, "..", "scripts")]) {
        for (const name of readdirSync(dir)) {
          if (!name.endsWith(".ts")) continue;
          if (dir === libDir && name === "compliance-report.ts") continue;
          scanned.push(join(dir, name));
        }
      }
      // A scan that read nothing agrees with every file in it (#492).
      expect(scanned.length).toBeGreaterThan(10);
      for (const file of scanned) {
        const text = readFileSync(file, "utf-8");
        for (const sentence of SENTENCES) {
          expect({ file, hits: occurrences(text, sentence) }).toEqual({ file, hits: 0 });
        }
      }
    });
  });

  describe("WARN-to-FAIL promotion tracking", () => {
    test("calculatePromotionPrecision returns precision above 80 percent threshold for promotion", () => {
      // 9 out of 10 WARN findings were true positives = 90% precision
      const findings: PromotionFinding[] = [
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'FALSE_POSITIVE' },
      ];

      const result = calculatePromotionPrecision('CONTENT-1', findings);
      expect(result.precision).toBe(90);
      expect(result.total).toBe(10);
      expect(result.truePositives).toBe(9);
      expect(result.eligible).toBe(true); // >= 80% precision and >= 10 samples
    });

    test("calculatePromotionPrecision blocks promotion below 80 percent threshold", () => {
      // 6 out of 10 = 60% precision — below 80% threshold
      const findings: PromotionFinding[] = [
        { checkId: 'CONTENT-2', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-2', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-2', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-2', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-2', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-2', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-2', verdict: 'FALSE_POSITIVE' },
        { checkId: 'CONTENT-2', verdict: 'FALSE_POSITIVE' },
        { checkId: 'CONTENT-2', verdict: 'FALSE_POSITIVE' },
        { checkId: 'CONTENT-2', verdict: 'FALSE_POSITIVE' },
      ];

      const result = calculatePromotionPrecision('CONTENT-2', findings);
      expect(result.precision).toBe(60);
      expect(result.eligible).toBe(false); // below 80% threshold
    });

    test("calculatePromotionPrecision requires minimum 10 cycles for promotion eligibility", () => {
      // 5 out of 5 = 100% precision but only 5 samples
      const findings: PromotionFinding[] = [
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
        { checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' },
      ];

      const result = calculatePromotionPrecision('CONTENT-1', findings);
      expect(result.precision).toBe(100);
      expect(result.eligible).toBe(false); // not enough samples despite high precision
    });

    test("getPromotionCandidates returns only checks meeting WARN-to-FAIL promotion criteria", () => {
      const allFindings = [
        // CONTENT-1: 10 samples, 90% precision — eligible
        ...Array(9).fill({ checkId: 'CONTENT-1', verdict: 'TRUE_POSITIVE' }),
        { checkId: 'CONTENT-1', verdict: 'FALSE_POSITIVE' },
        // CONTENT-2: 10 samples, 50% precision — not eligible
        ...Array(5).fill({ checkId: 'CONTENT-2', verdict: 'TRUE_POSITIVE' }),
        ...Array(5).fill({ checkId: 'CONTENT-2', verdict: 'FALSE_POSITIVE' }),
      ];

      const candidates = getPromotionCandidates(allFindings);
      expect(candidates.length).toBe(1);
      expect(candidates[0].checkId).toBe('CONTENT-1');
      expect(candidates[0].precision).toBeGreaterThanOrEqual(80);
    });
  });

  describe("config loader", () => {
    test("loadRungateConfig reads .claude/rungate/ directory", () => {
      const projectDir = join(TMP, "loader-test");
      const configDir = join(projectDir, ".claude", "rungate");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, "config.json"), JSON.stringify({
        project: "test-project", repo: "test/repo", issueRepo: "test/repo",
        contextDocs: {}, consumers: [], pages: {}, test: { command: "bun test", timeout: 30000 }
      }));
      writeFileSync(join(configDir, "roles.json"), JSON.stringify({ marcus: { brief: "m.md" } }));
      writeFileSync(join(configDir, "hooks.json"), JSON.stringify([]));
      writeFileSync(join(configDir, "compliance.json"), JSON.stringify({
        rules: { "COMP-99": { description: "test", directives: [], reinforcement: "test", tiers: {}, threshold: { consecutive: 3, promote: 5 } } },
        defaults: { consecutiveFailThreshold: 3, tierPromotionThreshold: 5 },
        organize: { fileTypes: [".md"], artifactClassification: {}, externalSources: [] }
      }));

      const config = loadRungateConfig(projectDir);
      expect(config.project).toBe("test-project");
      expect(config.roles).toHaveProperty("marcus");
      expect(config.hooks).toEqual([]);
      expect(config.compliance).toBeDefined();
      expect(config.compliance!.rules["COMP-99"].description).toBe("test");
    });

    test("loadRungateConfig falls back to rungate.json", () => {
      const projectDir = join(TMP, "fallback-test");
      mkdirSync(join(projectDir, ".claude"), { recursive: true });
      writeFileSync(join(projectDir, ".claude", "rungate.json"), JSON.stringify({
        project: "fallback-project", repo: "x/y", issueRepo: "x/y",
        contextDocs: {}, consumers: [], pages: {}, test: { command: "bun test", timeout: 30000 },
        roles: {}, hooks: []
      }));

      const config = loadRungateConfig(projectDir);
      expect(config.project).toBe("fallback-project");
    });
  });
});
