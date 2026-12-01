/**
 * Covers CRC-E1, CRC-E2, CRC-E3, CRC-E4 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md).
 *
 * What was broken to prove these can fail, with predicted membership, is in
 * the pull requests for #1437 (E1, E2, E4) and #1662 (E3). The decision sites
 * the batteries mutate are `alwaysHighReason` (the tier's floor) and
 * `secondOpinionReason` (the second classifier) in `lib/risk-tier.ts`; `E4-9`
 * asserts they are the only places a prefix is compared, so a later branch
 * cannot inline another comparison and go green while witnessing nothing
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as riskTier from "../lib/risk-tier";
import {
  ALWAYS_HIGH_PREFIXES,
  CLEAN_OUTCOMES_PER_STEP,
  LOW_LADDER,
  LOW_MAX_FILES,
  LOW_MAX_LINES,
  RISK_TIERS,
  SETTLE_DAYS,
  STRICT_STEP,
  alwaysHighReason,
  ceilingsFromEvidence,
  classifyChange,
  secondOpinion,
  secondOpinionReason,
  type MergeOutcome,
  type OutcomeRecord,
  type TierCeiling,
} from "../lib/risk-tier";
import { normaliseRepoPath, underPrefix } from "../lib/repo-path";
import { structuralCut } from "../lib/source-slice";

const ROOT = join(import.meta.dir, "..");
const RISK_TIER_SOURCE = join(ROOT, "lib", "risk-tier.ts");

/** A change that is LOW on every axis, so each case varies exactly one. */
const SMALL = { changedFiles: ["lib/a.ts", "test/a.test.ts"], linesChanged: 20 };

describe("CRC-E1: the tiers are written down — low none, medium one, high two", () => {
  test("E1-1: every tier names how many PEOPLE it needs", () => {
    expect(RISK_TIERS.low.humansRequired).toBe(0);
    expect(RISK_TIERS.medium.humansRequired).toBe(1);
    expect(RISK_TIERS.high.humansRequired).toBe(2);
  });

  test("E1-2: the count a reading reports is the count the table declares", () => {
    // Not a restatement of E1-1: this binds the READING to the table, so a
    // classifier that invents its own number fails here and not there.
    for (const [tier, policy] of Object.entries(RISK_TIERS)) {
      const reading =
        tier === "high"
          ? classifyChange({ ...SMALL, changedFiles: [".github/workflows/ci.yml"] })
          : tier === "medium"
            ? classifyChange({ changedFiles: ["lib/a.ts"] })
            : classifyChange(SMALL);
      expect(reading.tier, tier).toBe(tier as never);
      expect(reading.humansRequired, tier).toBe(policy.humansRequired);
    }
  });

  test("E1-3: every tier says what it means, in a sentence a person can act on", () => {
    for (const [tier, policy] of Object.entries(RISK_TIERS)) {
      expect(policy.meaning.length, tier).toBeGreaterThan(20);
    }
  });
});

describe("CRC-E2: the CHANGE sets the tier, not the author", () => {
  test("E2-1: the input type names no author, actor, login, team or branch", () => {
    const source = readFileSync(RISK_TIER_SOURCE, "utf-8");
    const block = structuralCut(source, "export interface ChangeUnderReview", {
      balanced: "{",
    });
    expect(block.length).toBeGreaterThan(0);
    // Comments inside the block are prose and may discuss authorship; the
    // assertion is about DECLARED FIELDS, so strip them first and assert the
    // strip left something, or this passes vacuously.
    const fields = block.replace(/\/\*\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(fields).toContain("changedFiles");
    expect(fields).not.toMatch(/\b(author|actor|login|team|branch|user)\b/i);
  });

  test("E2-2: two changes identical except for who wrote them cannot differ", () => {
    // The structural assertion above is the real binding. This one is the
    // behavioural restatement: the function takes one argument and there is
    // no second place to put an identity, so passing one changes nothing.
    const withIdentity = { ...SMALL, author: "jhorn", trusted: true } as never;
    expect(classifyChange(withIdentity)).toEqual(classifyChange(SMALL));
  });
});

describe("CRC-E4: any CI workflow file, and any owner path, always needs a human", () => {
  test("E4-1: a workflow file is HIGH however it is spelled", () => {
    for (const file of [
      ".github/workflows/ci.yml",
      "./.github/workflows/ci.yml",
      "/.github/workflows/ci.yml",
      ".github\\workflows\\ci.yml",
      ".GITHUB/Workflows/CI.yml",
      ".github/workflows/nested/deep.yaml",
    ]) {
      const r = classifyChange({ changedFiles: [file], linesChanged: 1 });
      expect(r.tier, file).toBe("high");
      expect(r.reasons, file).toContain("CI_WORKFLOW_FILE");
    }
  });

  test("E4-2: one workflow file among many ordinary ones still forces HIGH", () => {
    const r = classifyChange({
      changedFiles: ["lib/a.ts", ".github/workflows/ci.yml", "README.md"],
      linesChanged: 3,
    });
    expect(r.tier).toBe("high");
  });

  test("E4-3: a near-miss prefix is NOT a workflow file", () => {
    // The control. Without it, "return high always" passes E4-1 and E4-2.
    for (const file of [
      ".github/workflows-archive/old.yml",
      ".github/workflow/ci.yml",
      "docs/.github/workflows/ci.yml",
      "lib/github/workflows/ci.yml",
    ]) {
      const r = classifyChange({ changedFiles: [file], linesChanged: 1 });
      expect(r.tier, file).not.toBe("high");
    }
  });

  test("E4-4: an owner-listed sensitive path is HIGH, and says so by its own name", () => {
    const r = classifyChange({
      changedFiles: ["billing/charge.ts"],
      linesChanged: 1,
      sensitivePaths: ["billing"],
    });
    expect(r.tier).toBe("high");
    expect(r.reasons).toContain("OWNER_SENSITIVE_PATH");
    expect(r.reasons).not.toContain("CI_WORKFLOW_FILE");
  });

  test("E4-5: owner paths ADD to the floor and cannot subtract from it", () => {
    // There is no configuration shape that removes the built-in prefix: the
    // only config input is a list that is iterated for MORE escalations.
    const r = classifyChange({
      changedFiles: [".github/workflows/ci.yml"],
      linesChanged: 1,
      sensitivePaths: [],
    });
    expect(r.tier).toBe("high");
    expect(ALWAYS_HIGH_PREFIXES).toContain(".github/workflows");
  });

  test("E4-6: an unreadable entry is UNMEASURED, not LOW", () => {
    for (const file of [null, 123, {}, "", '"lib/\\303\\251.ts"', "lib/my file.ts", "$HOME/x"]) {
      const r = classifyChange({ changedFiles: [file], linesChanged: 1 });
      expect(r.tier, JSON.stringify(file)).toBeNull();
      expect(r.refusals, JSON.stringify(file)).toContain("CHANGED_FILE_UNREADABLE");
      expect(r.humansRequired, JSON.stringify(file)).toBeNull();
    }
  });

  test("E4-7: UNMEASURED wins over an escalation already found", () => {
    // "HIGH, and also I could not read part of this" is a reading the caller
    // must see. Reporting HIGH alone hides that the list was not understood.
    const r = classifyChange({
      changedFiles: [".github/workflows/ci.yml", 42],
      linesChanged: 1,
    });
    expect(r.tier).toBeNull();
    expect(r.refusals).toContain("CHANGED_FILE_UNREADABLE");
  });

  test("E4-8: an absent list and an empty list are different refusals", () => {
    expect(classifyChange({ changedFiles: null }).refusals).toEqual([
      "CHANGED_FILES_UNREADABLE",
    ]);
    expect(classifyChange({ changedFiles: [] }).refusals).toEqual([
      "CHANGED_FILES_EMPTY",
    ]);
  });

  test("E4-8b: a CONFIGURED prefix that cannot be read is UNMEASURED, not 'not sensitive'", () => {
    // The fail-open the push review found in this branch's own code: an owner
    // writes a glob, `underPrefix` cannot read it, every path reads as
    // not-sensitive, and the owner sees LOW on exactly what the setting was
    // written to catch. Silence is what makes it worse than no setting.
    for (const bad of ["billing/**", "src/auth/*", "", "a b", 42, null, "../escape"]) {
      const r = classifyChange({
        changedFiles: ["lib/a.ts"],
        linesChanged: 1,
        sensitivePaths: [bad] as never,
      });
      expect(r.tier, JSON.stringify(bad)).toBeNull();
      expect(r.refusals, JSON.stringify(bad)).toContain("SENSITIVE_PATH_UNREADABLE");
    }
  });

  test("E4-8d: a list field that is not a list is refused, never thrown", () => {
    // A JSON config can write one path where a list belongs. Both entry
    // points must hand that back as UNMEASURED, the reading the module
    // promises for anything it cannot read, and not throw a TypeError.
    for (const changedFiles of ["package.json", 42, {}, true]) {
      const change = { changedFiles, linesChanged: 1 } as never;
      const r = classifyChange(change);
      expect(r.tier, JSON.stringify(changedFiles)).toBeNull();
      expect(r.refusals, JSON.stringify(changedFiles)).toEqual(["CHANGED_FILES_UNREADABLE"]);
      expect(secondOpinion(change), JSON.stringify(changedFiles)).toBeNull();
    }
    for (const sensitivePaths of ["billing/", 42, null, {}]) {
      const change = { changedFiles: ["package.json"], linesChanged: 1, sensitivePaths } as never;
      const r = classifyChange(change);
      expect(r.tier, JSON.stringify(sensitivePaths)).toBeNull();
      expect(r.refusals, JSON.stringify(sensitivePaths)).toEqual(["SENSITIVE_PATH_UNREADABLE"]);
      expect(secondOpinion(change), JSON.stringify(sensitivePaths)).toBeNull();
    }
    // The control: an ABSENT sensitive-path list is no list, not a bad one.
    expect(classifyChange({ changedFiles: ["lib/a.ts"], linesChanged: 1 }).tier).toBe("low");
  });

  test("E4-8c: a readable prefix still works, with or without a trailing slash", () => {
    // The control. Without it, "refuse every configured prefix" passes E4-8b.
    for (const good of ["billing", "billing/", "billing//"]) {
      const r = classifyChange({
        changedFiles: ["billing/charge.ts"],
        linesChanged: 1,
        sensitivePaths: [good],
      });
      expect(r.tier, good).toBe("high");
      expect(r.reasons, good).toContain("OWNER_SENSITIVE_PATH");
    }
    // And an empty list is not a bad list.
    expect(classifyChange({ ...SMALL, sensitivePaths: [] }).tier).toBe("low");
  });

  test("E4-9: alwaysHighReason and secondOpinionReason are the ONLY places a prefix is compared", () => {
    const source = readFileSync(RISK_TIER_SOURCE, "utf-8");
    const code = source.replace(/\/\*\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).toContain("underPrefix");
    // Each decision site compares in its own block, and nowhere else does.
    // The second site cannot stand in for the first: E3-6 shows it never
    // sets a tier, so a mutant of alwaysHighReason still reds every E4 case.
    const calls = (s: string) => (s.match(/underPrefix\(/g) ?? []).length;
    const floor = calls(
      structuralCut(code, "export function alwaysHighReason", { balanced: "{" }),
    );
    const second = calls(
      structuralCut(code, "export function secondOpinionReason", { balanced: "{" }),
    );
    expect(floor).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(0);
    expect(
      calls(code),
      "a prefix comparison outside alwaysHighReason and secondOpinionReason " +
        "bypasses the mutations that prove CRC-E4 and CRC-E3 can fail — route " +
        "it through one of them instead",
    ).toBe(floor + second);
    // A count of one spelling is narrower than what it detects: a prefix
    // compared with `startsWith` passes the count above. So the other common
    // spellings of a prefix comparison are refused anywhere in the file,
    // and `underPrefix` is the only one left.
    const otherSpellings: [string, RegExp][] = [
      ["startsWith", /\.startsWith\(/],
      ["indexOf", /\.indexOf\(/],
      ["substring / substr", /\.substr(?:ing)?\(/],
      ["a slice compared", /\.slice\(0,[^)]*\)\s*[!=]==/],
      ["an anchored regex test", /\/\^[^/\n]*\/[a-z]*\.test\(/],
      ["an anchored regex match", /\.match\(\/\^/],
    ];
    for (const [name, spelling] of otherSpellings) {
      expect(
        spelling.test(code),
        `lib/risk-tier.ts compares a prefix with ${name}, outside the two ` +
          "decision sites — use underPrefix inside one of them instead",
      ).toBe(false);
    }
  });
});

describe("CRC-E3: a second classifier asks for a person even when the tier says no", () => {
  // The issue's own test of this: a second classifier that agrees with the
  // tier on every input is one classifier, and no behavioural test can tell
  // which of them is live. So E3-1 and E3-2 are cases where the tier says
  // nobody and the second classifier asks, and E3-3 is the other direction.

  test("E3-1: a one-line dependency change is LOW by tier, and the second classifier asks", () => {
    for (const file of [
      "package.json",
      "bun.lock",
      "bun.lockb",
      "package-lock.json",
      "yarn.lock",
      "pnpm-lock.yaml",
      "packages/web/package.json",
      "PACKAGE.JSON",
    ]) {
      const r = classifyChange({ changedFiles: [file], linesChanged: 1 });
      // The tier is the first classifier's verdict, and it is untouched.
      expect(r.tier, file).toBe("low");
      expect(r.reasons, file).toEqual(["NO_ESCALATION"]);
      // The second classifier disagrees, and its answer is what a caller reads.
      expect(r.secondOpinion?.asksForPerson, file).toBe(true);
      expect(r.secondOpinion?.reasons, file).toEqual(["DEPENDENCY_MANIFEST"]);
      expect(r.humansRequired, file).toBe(1);
      // The detail must not tell a reader to arm auto-merge beside a count of
      // one person: the reading would contradict itself.
      expect(r.detail.join("\n"), file).not.toContain(RISK_TIERS.low.meaning);
    }
  });

  test("E3-2: a one-line change to what agents load is LOW by tier, and the second classifier asks", () => {
    for (const file of [
      "CLAUDE.md",
      "AGENTS.md",
      "docs/CLAUDE.md",
      ".claude/settings.json",
      ".claude/rules/config-access.md",
      "./.claude/agents/x.md",
    ]) {
      const r = classifyChange({ changedFiles: [file], linesChanged: 1 });
      expect(r.tier, file).toBe("low");
      expect(r.secondOpinion?.asksForPerson, file).toBe(true);
      expect(r.secondOpinion?.reasons, file).toEqual(["AGENT_INSTRUCTIONS"]);
      expect(r.humansRequired, file).toBe(1);
    }
  });

  test("E3-3: the other direction — the tier escalates where the second classifier does not ask", () => {
    // E3-1 and E3-2 show it asks where the tier does not; this shows the tier
    // escalates where it does not ask. A second classifier computed from the
    // tier fails one direction or the other, so these are two deciders.
    const manyFiles = Array.from({ length: LOW_MAX_FILES + 1 }, (_, i) => `lib/f${i}.ts`);
    const medium = classifyChange({ changedFiles: manyFiles, linesChanged: 1 });
    expect(medium.tier).toBe("medium");
    expect(medium.secondOpinion?.asksForPerson).toBe(false);
    expect(medium.secondOpinion?.reasons).toEqual([]);
    const high = classifyChange({ changedFiles: [".github/workflows/ci.yml"], linesChanged: 1 });
    expect(high.tier).toBe("high");
    expect(high.secondOpinion?.asksForPerson).toBe(false);
    // And on an ordinary small change they agree that nobody is needed.
    const low = classifyChange(SMALL);
    expect(low.tier).toBe("low");
    expect(low.secondOpinion?.asksForPerson).toBe(false);
    expect(low.humansRequired).toBe(0);
    // The control for E3-1's detail assertion: with nobody asked for, the
    // tier's own sentence is still printed.
    expect(low.detail.join("\n")).toContain(RISK_TIERS.low.meaning);
  });

  test("E3-4: a near-miss name or directory does not ask", () => {
    // The control. Without it, "always ask" passes E3-1 and E3-2.
    for (const file of [
      "package.json.bak",
      "lib/package-json.ts",
      "docs/claude.md.txt",
      "lib/agents.ts",
      ".claude-plugin/plugin.json",
      "docs/.claude/notes.md",
      "lib/bun.lock.ts",
    ]) {
      const r = classifyChange({ changedFiles: [file], linesChanged: 1 });
      expect(r.tier, file).toBe("low");
      expect(r.secondOpinion?.asksForPerson, file).toBe(false);
      expect(r.humansRequired, file).toBe(0);
    }
  });

  test("E3-5: the second classifier only adds a person — it never lowers a tier's count", () => {
    const high = classifyChange({
      changedFiles: [".github/workflows/ci.yml", "package.json"],
      linesChanged: 1,
    });
    expect(high.tier).toBe("high");
    expect(high.secondOpinion?.asksForPerson).toBe(true);
    expect(high.humansRequired).toBe(2);
    const medium = classifyChange({ changedFiles: ["package.json"] });
    expect(medium.tier).toBe("medium");
    expect(medium.secondOpinion?.asksForPerson).toBe(true);
    expect(medium.humansRequired).toBe(1);
  });

  test("E3-6: the second classifier never sets a tier, so it cannot stand in for CRC-E4's floor", () => {
    for (const file of ["package.json", "CLAUDE.md", ".claude/settings.json"]) {
      expect(secondOpinionReason(file), file).not.toBeNull();
      expect(alwaysHighReason(file), file).toBeNull();
    }
    // And it does not read a workflow file as one of its own, so a mutant
    // of alwaysHighReason has nothing here to hold its cases up.
    expect(secondOpinionReason(".github/workflows/ci.yml")).toBeNull();
  });

  test("E3-7: it reads the change alone, and a change it cannot read gets no answer", () => {
    // CRC-E2 holds for the second classifier too: it takes the same input,
    // and an identity passed beside the change changes nothing.
    const withIdentity = {
      changedFiles: ["package.json"],
      linesChanged: 1,
      author: "jhorn",
      trusted: true,
    } as never;
    expect(secondOpinion(withIdentity)).toEqual(
      secondOpinion({ changedFiles: ["package.json"], linesChanged: 1 }),
    );
    // UNMEASURED is not "no": an unreadable list is null, never asksForPerson false.
    for (const changedFiles of [null, [], ["package.json", 42]]) {
      expect(secondOpinion({ changedFiles }), JSON.stringify(changedFiles)).toBeNull();
      expect(classifyChange({ changedFiles }).secondOpinion).toBeNull();
    }
  });

  test("E3-8: the two entry points refuse exactly the same changes", () => {
    // One change, one reading: `secondOpinion` answers where `classifyChange`
    // measures and refuses where it refuses, including a configured
    // sensitive path the classifier cannot read.
    const cases = [
      { changedFiles: null },
      { changedFiles: [] },
      { changedFiles: ["package.json", 42] },
      { changedFiles: ["package.json"], linesChanged: 1, sensitivePaths: ["billing/**"] },
      { changedFiles: ["lib/a.ts"], linesChanged: 1, sensitivePaths: ["a b"] },
      { changedFiles: ["package.json"], linesChanged: 1, sensitivePaths: ["billing"] },
      { changedFiles: ["lib/a.ts"], linesChanged: 1 },
      { changedFiles: ["package.json"] },
    ];
    let refused = 0;
    for (const change of cases) {
      const reading = classifyChange(change as never);
      const second = secondOpinion(change as never);
      if (reading.tier === null) refused++;
      expect(second === null, JSON.stringify(change)).toBe(reading.tier === null);
      expect(reading.secondOpinion, JSON.stringify(change)).toEqual(second);
    }
    // Both halves of the partition are populated, or the loop proves nothing.
    expect(refused).toBe(5);
  });
});

describe("the size axis, and that LOW is reachable at all", () => {
  test("SZ-1: a small change touching nothing sensitive is LOW", () => {
    const r = classifyChange(SMALL);
    expect(r.tier).toBe("low");
    expect(r.humansRequired).toBe(0);
    expect(r.reasons).toEqual(["NO_ESCALATION"]);
  });

  test("SZ-2: unknown size is MEDIUM, never LOW", () => {
    for (const linesChanged of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = classifyChange({ changedFiles: ["lib/a.ts"], linesChanged });
      expect(r.tier, String(linesChanged)).toBe("medium");
      expect(r.reasons, String(linesChanged)).toContain("SIZE_UNKNOWN");
    }
  });

  test("SZ-3: over either ceiling is MEDIUM, and each ceiling acts alone", () => {
    const manyFiles = Array.from({ length: LOW_MAX_FILES + 1 }, (_, i) => `lib/f${i}.ts`);
    expect(classifyChange({ changedFiles: manyFiles, linesChanged: 1 }).tier).toBe("medium");
    expect(
      classifyChange({ changedFiles: ["lib/a.ts"], linesChanged: LOW_MAX_LINES + 1 }).tier,
    ).toBe("medium");
    // And exactly at each ceiling it is still LOW, or the comparison is off by one.
    const atFiles = Array.from({ length: LOW_MAX_FILES }, (_, i) => `lib/f${i}.ts`);
    expect(classifyChange({ changedFiles: atFiles, linesChanged: LOW_MAX_LINES }).tier).toBe("low");
  });
});

describe("lib/repo-path.ts — the one spelling both callers compare in", () => {
  test("RP-1: the spellings that must collapse to one path", () => {
    for (const spelling of [
      "lib/mine.ts",
      "./lib/mine.ts",
      "/lib/mine.ts",
      "lib\\mine.ts",
      "lib/mine.ts:12",
      "lib/mine.ts:12:4",
      "  lib/mine.ts  ",
      "LIB/Mine.ts",
    ]) {
      expect(normaliseRepoPath(spelling), spelling).toBe("lib/mine.ts");
    }
  });

  test("RP-1b: dot segments COLLAPSE — one strip is a bypass, not a normalisation", () => {
    // The push review's finding on #1435. `.replace(/^\.\//, "")` removes one
    // leading `./`, so `././lib/mine.ts` survived as `./lib/mine.ts` and
    // compared unequal to the very path it names.
    for (const spelling of [
      "./lib/mine.ts",
      "././lib/mine.ts",
      "./././lib/mine.ts",
      "lib/./mine.ts",
      "lib/../lib/mine.ts",
      "./lib/../lib/./mine.ts",
      "lib//mine.ts",
    ]) {
      expect(normaliseRepoPath(spelling), spelling).toBe("lib/mine.ts");
    }
    // A `..` escaping the root is refused, never clamped into a real file.
    for (const escaping of ["../outside.ts", "lib/../../outside.ts", ".."]) {
      expect(normaliseRepoPath(escaping), escaping).toBeNull();
    }
  });

  test("RP-1c: the same bypass reaches CRC-E4, so it is bound there too", () => {
    for (const file of [
      ".github/./workflows/ci.yml",
      "././.github/workflows/ci.yml",
      ".github/../.github/workflows/ci.yml",
      ".github//workflows//ci.yml",
    ]) {
      const r = classifyChange({ changedFiles: [file], linesChanged: 1 });
      expect(r.tier, file).toBe("high");
      expect(r.reasons, file).toContain("CI_WORKFLOW_FILE");
    }
    // And the control in the other direction: a `..` that genuinely leaves
    // the workflows directory is NOT a workflow file.
    expect(
      classifyChange({
        changedFiles: [".github/workflows/../dependabot.yml"],
        linesChanged: 1,
      }).tier,
    ).not.toBe("high");
  });

  test("RP-2: what it refuses rather than guessing at", () => {
    for (const bad of [null, undefined, 123, {}, [], "", '"lib/\\303\\251.ts"', "a b/c.ts", "x|y"]) {
      expect(normaliseRepoPath(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  test("RP-3: underPrefix is segment-aware and refuses on either side", () => {
    expect(underPrefix(".github/workflows/ci.yml", ".github/workflows")).toBe(true);
    expect(underPrefix(".github/workflows", ".github/workflows")).toBe(true);
    expect(underPrefix(".github/workflows-archive/x.yml", ".github/workflows")).toBe(false);
    expect(underPrefix("lib/a.ts", ".github/workflows")).toBe(false);
    expect(underPrefix(42, ".github/workflows")).toBe(false);
    expect(underPrefix("lib/a.ts", "a b")).toBe(false);
  });

  test("RP-4: alwaysHighReason returns null for an unreadable path, not a reason", () => {
    // The distinction classifyChange depends on: unreadable is a REFUSAL one
    // layer up, never an escalation reason here.
    expect(alwaysHighReason(42)).toBeNull();
    expect(alwaysHighReason("lib/my file.ts", ["lib"])).toBeNull();
  });

  test("RP-4b: alwaysHighReason will not read a string as a list of one-letter prefixes", () => {
    // Iterating "billing" yields "b", "i", ... and "b" is a prefix of "b/x.ts",
    // so a string here would report OWNER_SENSITIVE_PATH for a path nobody
    // listed. It has no refusal to return, so it throws; classifyChange
    // refuses the same input first (E4-8d) and never reaches it.
    expect(() => alwaysHighReason("b/x.ts", "billing" as never)).toThrow(TypeError);
    // The control: the same prefix in a list is read as one prefix.
    expect(alwaysHighReason("b/x.ts", ["billing"])).toBeNull();
    expect(alwaysHighReason("billing/x.ts", ["billing"])).toBe("OWNER_SENSITIVE_PATH");
  });
});

// ── #3105: tiers start strict and loosen with evidence ───────────
//
// The mechanism the code-review convergence spec's tier-loosening criterion
// needs. That criterion is `needs: measurement`, so these cases prove the
// mechanism and claim nothing: a tick waits for a reading on a real record.
//
// Every guard below is a row of `EVIDENCE_GUARDS`, and each row runs twice:
// against the real module, and against a mutant copy with that guard's one
// line broken. The row states what each run observes, so a guard that later
// holds for some other reason reads as a different observation, not as the
// same green (`.claude/rules/checks-must-be-able-to-fail.md`).

/** Over the strict LOW ceiling (5 files) and under the first loosened rung. */
const SIX_FILES = {
  changedFiles: Array.from({ length: 6 }, (_, i) => `lib/six${i}.ts`),
  linesChanged: 20,
};

const DAY = 86_400_000;
const EPOCH = Date.parse("2026-01-01T00:00:00Z");
/** Long after every planted merge, so every one has settled by it. */
const LONG_AFTER = "2100-01-01T00:00:00Z";

let outcomeSeq = 0;
let clock = EPOCH;
/**
 * One merge. By default each lands `SETTLE_DAYS + 1` days after the last, so
 * it has settled before the next arrives; `gapMs` plants a tighter history.
 */
function merged(
  changedFiles: readonly string[],
  linesChanged: number | null = 10,
  reverts: readonly string[] | null = null,
  gapMs = (SETTLE_DAYS + 1) * DAY,
): MergeOutcome {
  clock += gapMs;
  return { sha: `m${outcomeSeq++}`, date: new Date(clock).toISOString(), changedFiles, linesChanged, reverts };
}
function recorded(outcomes: readonly MergeOutcome[], asOf = LONG_AFTER): OutcomeRecord {
  return { reading: "MEASURED", unmeasuredReasons: [], commands: [], asOf, outcomes };
}
/** `n` clean merges that are LOW at every rung. */
const cleanLow = (n: number, gapMs?: number): MergeOutcome[] =>
  Array.from({ length: n }, () => merged(["lib/a.ts"], 10, null, gapMs));

// One directory per mutant: bun's resolver caches a directory's listing on
// the first import from it, so a second file written beside the first is
// "not found" to every later import.
const evidenceScratch: string[] = [];
afterAll(() => {
  for (const dir of evidenceScratch) rmSync(dir, { recursive: true, force: true });
});

/**
 * `lib/risk-tier.ts` with one line replaced. The line must appear exactly
 * once, or the mutation lands somewhere other than the guard it names; and
 * every relative import is pointed back at `lib/`, or the copy dies on module
 * resolution and every row reads as caught.
 */
async function riskTierMutant(find: string, replace: string): Promise<typeof riskTier> {
  const src = readFileSync(RISK_TIER_SOURCE, "utf-8");
  expect(src.split(find).length - 1, `the mutated line appears exactly once: ${find}`).toBe(1);
  const relative = /from "\.\/([^"]+)"/g;
  expect(
    (src.match(/from "\.\.?\//g) ?? []).length,
    "every relative import is one the rewrite below covers",
  ).toBe([...src.matchAll(relative)].length);
  const out = src
    .replace(find, () => replace)
    .replace(relative, (_m, p: string) => `from ${JSON.stringify(join(ROOT, "lib", `${p}.ts`))}`);
  expect(out).not.toMatch(relative);
  const dir = mkdtempSync(join(tmpdir(), "rungate-risk-tier-evidence-"));
  evidenceScratch.push(dir);
  const path = join(dir, "risk-tier.mutant.ts");
  writeFileSync(path, out);
  return (await import(path)) as typeof riskTier;
}

interface EvidenceGuard {
  readonly name: string;
  /** What the case reads off a module. */
  readonly observe: (m: typeof riskTier) => unknown;
  /** What the real module must show. */
  readonly real: unknown;
  /** The one line broken, and what the broken module shows instead. */
  readonly find: string;
  readonly replace: string;
  readonly mutant: unknown;
}

const N = CLEAN_OUTCOMES_PER_STEP;
const SNAP_LINE = "function snap(s: Standing): void { s.step = STRICT_STEP; s.clean = 0; }";
const AT_LINE = "    const at = Number.isNaN(dated) || dated > asOf ? Number.NaN : Math.max(dated, clockAt);";

const EVIDENCE_GUARDS: readonly EvidenceGuard[] = [
  {
    name: "EV-1: a tier with no record stays strict",
    observe: m => [
      m.ceilingsFromEvidence().evidence,
      m.ceilingsFromEvidence().tiers.low.step,
      m.classifyChange(SIX_FILES).tier,
      m.classifyChange(SIX_FILES, recorded([])).tier,
    ],
    real: ["NONE", 0, "medium", "medium"],
    find: "export const STRICT_STEP = 0;",
    replace: "export const STRICT_STEP = 1;",
    mutant: ["NONE", 1, "low", "low"],
  },
  {
    name: "EV-2: N clean outcomes at a tier loosen it one step",
    observe: m => [
      m.ceilingsFromEvidence(recorded(cleanLow(N - 1))).tiers.low.step,
      m.ceilingsFromEvidence(recorded(cleanLow(N))).tiers.low.step,
      m.classifyChange(SIX_FILES, recorded(cleanLow(N - 1))).tier,
      m.classifyChange(SIX_FILES, recorded(cleanLow(N))).tier,
    ],
    real: [0, 1, "medium", "low"],
    find: "  s.step += 1;",
    replace: "  s.step += 0;",
    mutant: [0, 0, "medium", "medium"],
  },
  {
    name: "EV-3: classifyChange reads the ceiling ceilingsFromEvidence returns",
    observe: m => [
      m.ceilingsFromEvidence(recorded(cleanLow(N))).tiers.low.step,
      m.classifyChange(SIX_FILES, recorded(cleanLow(N))).tier,
    ],
    real: [1, "low"],
    find: "  const ceiling = evidence.low;",
    replace: "  const ceiling = LOW_LADDER[STRICT_STEP]!;",
    mutant: [1, "medium"],
  },
  {
    name: "EV-4: one revert snaps the tier back to strict, and is not itself an outcome",
    observe: m => {
      const clean = cleanLow(N);
      const rec = recorded([...clean, merged(["lib/a.ts"], 10, [clean[3]!.sha])]);
      const read = m.ceilingsFromEvidence(rec);
      return [read.tiers.low.step, read.tiers.low.reverts, read.tiers.low.outcomes, m.classifyChange(SIX_FILES, rec).tier];
    },
    real: [0, 1, N, "medium"],
    find: SNAP_LINE,
    replace: "function snap(s: Standing): void {}",
    mutant: [1, 1, N, "low"],
  },
  {
    name: "EV-5: a snap restarts the count, so outcomes before a revert do not carry over",
    observe: m => {
      const clean = cleanLow(N - 1);
      const read = m.ceilingsFromEvidence(recorded([...clean, merged(["lib/a.ts"], 10, [clean[0]!.sha]), ...cleanLow(1)]));
      return [read.tiers.low.step, read.tiers.low.clean];
    },
    real: [0, 1],
    find: SNAP_LINE,
    replace: "function snap(s: Standing): void { s.step = STRICT_STEP; }",
    mutant: [1, 0],
  },
  {
    name: "EV-6: a merge counts at the tier of the ceiling in force when it landed",
    // Six files is MEDIUM at the strict rung and LOW at the first loosened
    // one, where it merges with nobody. Counted at strict, LOW would climb on
    // evidence from smaller changes than the ones it now lets through.
    observe: m => {
      const loosener = cleanLow(N);
      const wide = Array.from({ length: N }, () => merged(SIX_FILES.changedFiles, SIX_FILES.linesChanged));
      const read = m.ceilingsFromEvidence(recorded([...loosener, ...wide]));
      return [read.tiers.low.step, read.tiers.low.outcomes, read.tiers.medium.outcomes];
    },
    real: [2, 2 * N, 0],
    find: "    const tier = tierAt(o, LOW_LADDER[state.low.step]!, sensitivePaths);",
    replace: "    const tier = tierAt(o, LOW_LADDER[STRICT_STEP]!, sensitivePaths);",
    mutant: [1, N, N],
  },
  {
    name: "EV-7: a merge is a clean outcome only once it has stood SETTLE_DAYS without a revert",
    observe: m => {
      const hourly = cleanLow(N, 3_600_000);
      const last = Date.parse(hourly.at(-1)!.date);
      const at = (ms: number) => new Date(last + ms).toISOString();
      return [
        m.ceilingsFromEvidence(recorded(hourly, at(3_600_000))).tiers.low.step,
        m.ceilingsFromEvidence(recorded(hourly, at(SETTLE_DAYS * DAY))).tiers.low.step,
      ];
    },
    real: [0, 1],
    find: "export const SETTLE_DAYS = 7;",
    replace: "export const SETTLE_DAYS = 0;",
    mutant: [1, 1],
  },
  {
    name: "EV-8: a committer date after the record's end settles nothing",
    // Review of #3105: dates are whatever the committer wrote. One dated past
    // `asOf` would otherwise settle every merge before it at once.
    observe: m => {
      const hourly = cleanLow(N, 3_600_000);
      const last = Date.parse(hourly.at(-1)!.date);
      const future = { ...merged(["lib/a.ts"], 10), date: "2099-01-01T00:00:00Z" };
      const read = m.ceilingsFromEvidence(recorded([...hourly, future], new Date(last + 3_600_000).toISOString()));
      return [read.tiers.low.step, read.tiers.low.clean];
    },
    real: [0, 0],
    find: AT_LINE,
    replace: "    const at = Number.isNaN(dated) ? Number.NaN : Math.max(dated, clockAt);",
    mutant: [1, 0],
  },
  {
    name: "EV-9: a backdated merge has stood no longer than the merge before it",
    observe: m => {
      const recent = merged(["lib/a.ts"], 10);
      const t = Date.parse(recent.date);
      const backdated = Array.from({ length: N }, () => ({
        ...merged(["lib/a.ts"], 10, null, 60_000),
        date: new Date(t - 30 * DAY).toISOString(),
      }));
      const read = m.ceilingsFromEvidence(recorded([recent, ...backdated], new Date(t + 3_600_000).toISOString()));
      return [read.tiers.low.step, read.tiers.low.clean];
    },
    real: [0, 0],
    find: AT_LINE,
    replace: "    const at = Number.isNaN(dated) || dated > asOf ? Number.NaN : dated;",
    mutant: [1, 0],
  },
  {
    name: "EV-10: a hand edit to the ceiling, with no record, changes nothing",
    observe: m => {
      let threw = false;
      try {
        (m.LOW_LADDER[0] as { maxFiles: number }).maxFiles = 50;
      } catch {
        threw = true;
      }
      return [threw, m.ceilingsFromEvidence().low.maxFiles, m.classifyChange(SIX_FILES).tier];
    },
    real: [true, LOW_MAX_FILES, "medium"],
    find: "const rung = (maxFiles: number, maxLines: number): TierCeiling => Object.freeze({ maxFiles, maxLines });",
    replace: "const rung = (maxFiles: number, maxLines: number): TierCeiling => ({ maxFiles, maxLines });",
    mutant: [false, 50, "low"],
  },
  {
    // Round 2 of the AI review of #3217: the reading dropped the evidence
    // detail, so an unreadable record and no record read the same.
    name: "EV-21: an unreadable record says so in the reading, and no record says nothing",
    observe: m => {
      const unread: OutcomeRecord = {
        reading: "UNMEASURED",
        unmeasuredReasons: ["REF_UNREAD"],
        commands: [],
        asOf: LONG_AFTER,
        outcomes: [],
      };
      const says = (r: { detail: readonly string[] }) => r.detail.some(d => d.includes("outcome record"));
      const r = m.classifyChange(SIX_FILES, unread);
      return [r.tier, says(r), r.detail.some(d => d.includes("REF_UNREAD")), says(m.classifyChange(SIX_FILES))];
    },
    real: ["medium", true, true, false],
    find: '  if (read.evidence === "UNMEASURED") return read.detail.join(" ");',
    replace: "",
    mutant: ["medium", false, false, false],
  },
];

describe("#3105: tiers start strict and loosen with evidence", () => {
  for (const g of EVIDENCE_GUARDS) {
    test(`${g.name} — and the mutant that breaks it is observed`, async () => {
      expect(g.observe(riskTier), `${g.name}: real`).toEqual(g.real);
      const broken = await riskTierMutant(g.find, g.replace);
      // The mutant loaded and still classifies: a copy that died on import
      // would throw here rather than read as a caught mutation.
      expect(broken.classifyChange({ changedFiles: [".github/workflows/x.yml"], linesChanged: 1 }).tier).toBe("high");
      expect(g.observe(broken), `${g.name}: mutant`).toEqual(g.mutant);
    });
  }

  test("EV-11: the strict rung is the LOW ceiling the size axis has always used", () => {
    expect(STRICT_STEP).toBe(0);
    expect(LOW_LADDER[STRICT_STEP]).toEqual({ maxFiles: LOW_MAX_FILES, maxLines: LOW_MAX_LINES });
    // Each rung is looser than the one below it on both axes, or a step could tighten.
    for (let i = 1; i < LOW_LADDER.length; i++) {
      expect(LOW_LADDER[i]!.maxFiles).toBeGreaterThan(LOW_LADDER[i - 1]!.maxFiles);
      expect(LOW_LADDER[i]!.maxLines).toBeGreaterThan(LOW_LADDER[i - 1]!.maxLines);
    }
    expect(() => (LOW_LADDER as TierCeiling[]).push({ maxFiles: 99, maxLines: 9999 })).toThrow(TypeError);
  });

  test("EV-12: a ceiling handed over any other way than an outcome is not read", () => {
    // There is no parameter a ceiling can be passed through. A ceiling-shaped
    // field smuggled into the record or the change changes nothing.
    const smuggled = { ...recorded([]), ceilings: { low: { maxFiles: 50, maxLines: 5000 } }, step: 2 };
    expect(ceilingsFromEvidence(smuggled as OutcomeRecord).low).toEqual(LOW_LADDER[STRICT_STEP]!);
    expect(classifyChange(SIX_FILES, smuggled as OutcomeRecord).tier).toBe("medium");
    const change = { ...SIX_FILES, ceiling: { maxFiles: 50, maxLines: 5000 }, lowMaxFiles: 50 };
    expect(classifyChange(change as typeof SIX_FILES).tier).toBe("medium");
  });

  test("EV-13: the ladder has a top, and clean outcomes past it move nothing", () => {
    const top = LOW_LADDER.length - 1;
    const read = ceilingsFromEvidence(recorded(cleanLow(N * (top + 3))));
    expect(read.evidence).toBe("MEASURED");
    expect(read.tiers.low.step).toBe(top);
    expect(read.low).toEqual(LOW_LADDER[top]!);
  });

  test("EV-14: MEDIUM and HIGH never loosen, so a workflow file still needs two people", () => {
    const n = N * 3;
    const wide = Array.from({ length: n }, () => merged(Array.from({ length: 20 }, (_, i) => `lib/w${i}.ts`), 20));
    const workflow = Array.from({ length: n }, () => merged([".github/workflows/ci.yml"], 1));
    const read = ceilingsFromEvidence(recorded([...wide, ...workflow]));
    expect([read.tiers.medium.step, read.tiers.medium.outcomes]).toEqual([0, n]);
    expect([read.tiers.high.step, read.tiers.high.outcomes]).toEqual([0, n]);
    const rec = recorded([...cleanLow(N * 3), ...workflow]);
    const r = classifyChange({ changedFiles: [".github/workflows/ci.yml"], linesChanged: 1 }, rec);
    expect([r.tier, r.humansRequired]).toEqual(["high", 2]);
  });

  test("EV-15: a revert of a MEDIUM change snaps LOW too, so the shape just reverted is not waved through", () => {
    // Review of #3105: six files merged at MEDIUM, LOW then climbed past six,
    // and the revert of the six-file change landed on a tier with nothing to
    // snap. Any revert snaps every tier.
    const wide = merged(SIX_FILES.changedFiles, SIX_FILES.linesChanged);
    const rec = recorded([wide, ...cleanLow(N), merged(["lib/a.ts"], 10, [wide.sha])]);
    const read = ceilingsFromEvidence(rec);
    expect([read.tiers.low.step, read.tiers.medium.reverts, read.tiers.low.reverts]).toEqual([0, 1, 0]);
    expect(classifyChange(SIX_FILES, rec).tier).toBe("medium");
  });

  test("EV-16: a revert whose change has no tier in the record snaps every tier, and is listed", () => {
    const clean = cleanLow(N);
    // A subject-only revert names nothing; one naming a sha outside the
    // window names a change whose tier nobody read.
    for (const reverts of [[], ["0000000000000000000000000000000000000000"]]) {
      const unknown = merged(["lib/a.ts"], 10, reverts);
      const read = ceilingsFromEvidence(recorded([...clean, unknown]));
      expect(read.tiers.low.step, JSON.stringify(reverts)).toBe(0);
      expect(read.unattributedReverts).toEqual([unknown.sha]);
      expect(read.tiers.low.reverts).toBe(0);
    }
  });

  test("EV-17: the record is read oldest first — a revert listed before its change is unattributed", () => {
    const later = merged(["lib/a.ts"], 10);
    const early = merged(["lib/b.ts"], 10, [later.sha]);
    const read = ceilingsFromEvidence(recorded([...cleanLow(N), early, later]));
    expect(read.unattributedReverts).toEqual([early.sha]);
    expect(read.tiers.low.step).toBe(0);
  });

  test("EV-18: a record that is UNMEASURED, not a record, or read as of no instant leaves every tier strict", () => {
    const unread: OutcomeRecord = { ...recorded(cleanLow(N * 2)), reading: "UNMEASURED", unmeasuredReasons: ["SHALLOW_HISTORY: a shallow clone"] };
    const read = ceilingsFromEvidence(unread);
    expect([read.evidence, read.tiers.low.step]).toEqual(["UNMEASURED", 0]);
    expect(read.detail.join("\n")).toContain("SHALLOW_HISTORY");
    const noInstant = { ...recorded(cleanLow(N * 2)), asOf: "yesterday" };
    for (const bad of [{ reading: "MEASURED", outcomes: "m1", asOf: LONG_AFTER }, "a record", 42, noInstant]) {
      const r = ceilingsFromEvidence(bad as unknown as OutcomeRecord);
      expect([r.evidence, r.tiers.low.step], JSON.stringify(bad).slice(0, 80)).toEqual(["UNMEASURED", 0]);
    }
    expect(classifyChange(SIX_FILES, unread).tier).toBe("medium");
  });

  test("EV-19: an outcome whose change or date cannot be read is never credited, and its revert snaps every tier", () => {
    const unreadable = merged(["../outside.ts"], 10);
    const undated = { ...merged(["lib/a.ts"], 10), date: "not a date" };
    const read = ceilingsFromEvidence(recorded([unreadable, undated, ...cleanLow(N - 1)]));
    expect([read.tiers.low.outcomes, read.tiers.low.clean, read.tiers.low.step]).toEqual([N, N - 1, 0]);
    const reverted = ceilingsFromEvidence(
      recorded([unreadable, ...cleanLow(N), merged(["lib/a.ts"], 10, [unreadable.sha])]),
    );
    expect(reverted.tiers.low.step).toBe(0);
    expect(reverted.unattributedReverts).toHaveLength(1);
  });

  test("EV-20: a loosened LOW reading says the ceiling moved, and by what", () => {
    const r = classifyChange(SIX_FILES, recorded(cleanLow(N)));
    expect(r.tier).toBe("low");
    const said = r.detail.join("\n");
    expect(said).toContain(`${LOW_LADDER[1]!.maxFiles} file(s)`);
    expect(said).toContain("recorded outcomes");
  });

  test("EV-22: the loosened note does not count unsettled merges as settled ones", () => {
    // Round 2 of the AI review of #3217: N settled LOW merges then five more,
    // none of them settled by `asOf`. The first lands a full settle after the
    // N-th, so the N-th has stood by then; the other four land an hour apart.
    // The note used to print N + 5 merges "each counted once it stood" the settle.
    const settled = cleanLow(N);
    const fresh = [...cleanLow(1), ...cleanLow(4, 3_600_000)];
    const asOf = new Date(Date.parse(fresh[fresh.length - 1]!.date) + 3_600_000).toISOString();
    const rec = recorded([...settled, ...fresh], asOf);
    const read = ceilingsFromEvidence(rec);
    expect([read.tiers.low.step, read.tiers.low.clean, read.tiers.low.outcomes]).toEqual([1, 0, N + 5]);
    const said = classifyChange(SIX_FILES, rec).detail.join("\n");
    expect(said).toContain(`each rung took ${N} LOW merge(s) that stood ${SETTLE_DAYS} day(s) without a revert`);
    expect(said).toContain(`${N + 5} LOW merge(s) were read in all, settled or not`);
    expect(said).not.toContain("each counted once it stood");
  });
});
