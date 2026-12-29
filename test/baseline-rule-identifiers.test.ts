/**
 * Part of SC-1931, which this does not complete (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md, #5300): baseline rule
 * bodies contain no repo-specific identifier.
 *
 * The baseline is what `scaffold` writes into every consumer, before any
 * mining. A rule that says "on 2026-10-06 one session described #70 as
 * unclaimed" tells DailyBriefDashboard about an afternoon in a repository it
 * has never seen — the defect the spec's "The baseline template carries another
 * repository's data" section names. This test renders the whole baseline for a
 * bare project and refuses, in any rule body (frontmatter is not read):
 *
 *   - an issue number (`#208`)
 *   - an ADR number (`ADR-031`)
 *   - a calendar date (`2026-10-06`)
 *   - a success-criterion id (`SC-640`) — a spec id names one project's spec
 *   - a path into one project's own spec folder (`specs/bootstrap-data-flow/`)
 *
 * The only ids allowed are the invented ones a worked example needs, listed in
 * EXAMPLE_IDS per rule file: each is a placeholder no repository owns, and it
 * is allowed in that one file only, so a real number cannot hide behind it
 * elsewhere.
 *
 * To see this fail: write `(#208)` or `2026-10-06` into any generated rule
 * body, or restore one of the removed incident sentences.
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { generateScopedRules } from "../lib/generators/agents-md";
import { scanProject } from "../lib/scanner";

/** Invented ids used only to show a form; none belongs to a real project. */
const EXAMPLE_IDS: Record<string, ReadonlySet<string>> = {
  "claiming-sc-coverage.md": new Set(["#81", "SC-9012", "SC-9013"]),
  "reporting-upstream.md": new Set(["#81"]),
};

/** Rules the bare-project baseline must contain, so an empty or shrunken render cannot pass. */
const EXPECTED_RULES = [
  "ship-workflow.md",
  "alignment-process.md",
  "feature-map.md",
  "harness-managed.md",
  "checks-must-be-able-to-fail.md",
  "parallel-sessions.md",
  "claiming-sc-coverage.md",
  "reporting-upstream.md",
];

const FORBIDDEN: { name: string; re: RegExp }[] = [
  { name: "an issue number", re: /(?<![\w&])#\d+\b/g },
  { name: "an ADR number", re: /\bADR-\d+\b/g },
  { name: "a calendar date", re: /\b\d{4}-\d{2}-\d{2}\b/g },
  { name: "a success-criterion id", re: /\bSC-\d+\b/g },
  { name: "a path into one project's spec folder", re: /specs\/bootstrap-data-flow\b/g },
];

function body(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
}

/** Every repo-specific identifier in the rule bodies given, as one line each. */
function scanRules(rules: { filename: string; content: string }[]): string[] {
  const found: string[] = [];
  for (const rule of rules) {
    body(rule.content).split("\n").forEach((line, i) => {
      for (const { name, re } of FORBIDDEN) {
        for (const m of line.matchAll(re)) {
          if (EXAMPLE_IDS[rule.filename]?.has(m[0])) continue;
          found.push(`${rule.filename}:${i + 1} ${name} ${m[0]}: ${line.trim().slice(0, 90)}`);
        }
      }
    });
  }
  return found;
}

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "baseline-rule-identifiers-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "bare-project" }));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("baseline rule bodies carry no repo-specific identifier", () => {
  test("no baseline rule body names an issue, ADR, date, criterion or one project's spec path", () => {
    const rules = generateScopedRules(scanProject(root));
    const names = rules.map(r => r.filename);
    for (const expected of EXPECTED_RULES) {
      expect(names, `the baseline render lost ${expected}, so it was not read`).toContain(expected);
    }
    const found = scanRules(rules);
    expect(found, `repo-specific identifiers in baseline rule bodies:\n${found.join("\n")}`).toEqual([]);
  });

  test("the scan can fail: a planted incident is found in every form, and a clean rule is not", () => {
    // Runs the real scan over planted rules, so a change to the loop, the
    // frontmatter strip or the allowlist turns it red, not only a pattern edit.
    const planted = [
      "---\ndescription: x\n---\n",
      "On 2026-10-06 one session described #70 as unclaimed (ADR-031, SC-640),",
      "see specs/bootstrap-data-flow/ for the promise.\n",
    ].join("\n");
    const found = scanRules([{ filename: "planted.md", content: planted }]);
    for (const hit of ["an issue number #70", "an ADR number ADR-031", "a calendar date 2026-10-06", "a success-criterion id SC-640", "a path into one project's spec folder specs/bootstrap-data-flow"]) {
      expect(found.some(f => f.includes(hit)), `the scan missed: ${hit}`).toBe(true);
    }
    expect(found.length).toBe(5);
    // The frontmatter is not read; the example allowlist is per file.
    expect(scanRules([{ filename: "planted.md", content: "---\ndescription: #70 2026-10-06\n---\nclean\n" }])).toEqual([]);
    expect(scanRules([{ filename: "claiming-sc-coverage.md", content: "an example #81 / SC-9012\n" }])).toEqual([]);
    expect(scanRules([{ filename: "planted.md", content: "an example #81\n" }]).length).toBe(1);
  });
});
