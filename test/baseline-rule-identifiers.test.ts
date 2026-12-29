/**
 * SC-1931 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md, #5300): baseline rule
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
 * EXAMPLE_IDS: each is a placeholder no repository owns, and the test checks
 * it never appears with a real project's number.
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
const EXAMPLE_IDS = new Set(["#81", "SC-9012", "SC-9013"]);

const FORBIDDEN: { name: string; re: RegExp }[] = [
  { name: "an issue number", re: /(?<![\w&])#\d+\b/g },
  { name: "an ADR number", re: /\bADR-\d+\b/g },
  { name: "a calendar date", re: /\b\d{4}-\d{2}-\d{2}\b/g },
  { name: "a success-criterion id", re: /\bSC-\d+\b/g },
  { name: "a path into one project's spec folder", re: /specs\/bootstrap-data-flow\b/g },
];

function body(content: string): string {
  return content.replace(/^---\n[\s\S]*?\n---\n/, "");
}

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "baseline-rule-identifiers-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "bare-project" }));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("baseline rule bodies carry no repo-specific identifier", () => {
  test("SC-1931: no baseline rule body names an issue, ADR, date, criterion or one project's spec path", () => {
    const rules = generateScopedRules(scanProject(root));
    expect(rules.length, "the baseline went empty, so nothing was read").toBeGreaterThan(8);
    const found: string[] = [];
    for (const rule of rules) {
      body(rule.content).split("\n").forEach((line, i) => {
        for (const { name, re } of FORBIDDEN) {
          for (const m of line.matchAll(re)) {
            if (EXAMPLE_IDS.has(m[0])) continue;
            found.push(`${rule.filename}:${i + 1} ${name} ${m[0]}: ${line.trim().slice(0, 90)}`);
          }
        }
      });
    }
    expect(found, `repo-specific identifiers in baseline rule bodies:\n${found.join("\n")}`).toEqual([]);
  });

  test("the scanner can fail: a planted incident in a rule body is found", () => {
    // Guards the test above against passing because the patterns stopped matching.
    const planted = "On 2026-10-06 one session described #70 as unclaimed (ADR-031, SC-640).";
    const hits = FORBIDDEN.filter(({ re }) => [...planted.matchAll(re)].length > 0).map(f => f.name);
    expect(hits).toEqual([
      "an issue number",
      "an ADR number",
      "a calendar date",
      "a success-criterion id",
    ]);
  });
});
