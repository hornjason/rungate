/**
 * #5030 — AGENTS.md rule 5 says what to do with a regression the pull
 * request's own diff introduced: fix it in that pull request, at any round.
 *
 * Rule 5 said what to do at the third review round ("re-scope") but not what
 * to do when the fourth round would fix the same pull request's own
 * regression. A ruling that read "re-scope at round 3" as "split anything
 * still blocking" split that regression into a successor issue, and the
 * successor's pull request regressed the same way (#4985, #4991, #4998: one
 * chain). The standing rule that covers it (Jason, 2026-12-03) lived only in
 * the coordinator lanes' approvals file, so a worker reading rule 5 alone did
 * not see it. This test reads rule 5 from the tree and checks the sentence.
 *
 * Not run here: the wording around the sentence, and the CRC-M16 step-back
 * reader (`lib/ai-review-rounds.ts`), which this does not change.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const AGENTS_MD = join(import.meta.dir, "..", "AGENTS.md");

/** The text of numbered rule `n` in `## Hard Constraints`, up to rule n+1. */
export function ruleText(md: string, n: number): string {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`${n}. `));
  if (start < 0) return "";
  const out: string[] = [lines[start]];
  for (const l of lines.slice(start + 1)) {
    if (/^\d+\. /.test(l) || /^#{1,6} /.test(l)) break;
    out.push(l);
  }
  return out.join(" ").replace(/\s+/g, " ");
}

const STANDING_RULE_URL = "https://github.com/hornjason/rungate/issues/3421#issuecomment-7380861227";

describe("AGENTS.md rule 5 and a regression the PR's own diff introduced (#5030)", () => {
  const rule5 = ruleText(readFileSync(AGENTS_MD, "utf8"), 5);

  test("rule 5 is the third-review-round rule", () => {
    expect(rule5).toContain("At the third review round, stop repairing and re-scope");
  });

  test("it says an own-diff regression is fixed in that pull request, never split", () => {
    expect(rule5).toContain("own diff");
    expect(rule5).toContain("never split");
    expect(rule5).toContain("any round");
  });

  test("it says the body carries a `Re-scoped:` line", () => {
    expect(rule5).toContain("`Re-scoped:`");
  });

  test("it cites the standing rule by its URL", () => {
    expect(rule5).toContain(STANDING_RULE_URL);
  });

  test("the sentence sits after the second-issue clause, inside rule 5", () => {
    expect(rule5.indexOf("it is a second issue")).toBeGreaterThanOrEqual(0);
    expect(rule5.indexOf("own diff")).toBeGreaterThan(rule5.indexOf("it is a second issue"));
  });

  test("rule 5 is not the last rule: the next one is still rule 6", () => {
    const md = readFileSync(AGENTS_MD, "utf8");
    expect(ruleText(md, 6)).toContain("The proof is a test, not a tick");
  });
});
