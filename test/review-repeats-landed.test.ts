/**
 * #3400, toward CRC-A8 (CODE-REVIEW-CONVERGENCE-SPEC.md): the repair has
 * landed. #3276, #3318 and #3365 built the counting, the sink and the
 * collector; what they left owed was an instruction file that carries a block
 * a real run wrote. `.claude/rules/review-repeats.md` is that file, and these
 * tests read it as a session does: the file the launch loads, with the block
 * `bun scripts/promote-review-repeats.ts --into .claude/rules/review-repeats.md`
 * wrote over a real window of merged pull requests' ledgers.
 *
 * Covers CRC-A8 (CODE-REVIEW-CONVERGENCE-SPEC.md).
 *
 * What would turn this red: deleting the file or its block (RL-1, RL-2); a
 * `paths:` filter that no longer reaches test files, where the two test classes
 * are met (RL-3); a rule line
 * the sink did not write, or a class counted in fewer than the sink's
 * threshold of pull requests (RL-4); an end marker lost, which the writer
 * refuses to guess past (RL-5).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

import {
  CROSS_PR_THRESHOLD,
  REVIEW_REPEAT_BEGIN,
  REVIEW_REPEAT_END,
  applyReviewRepeatBlock,
} from "../lib/review-repeat-sink";

const FILE = join(import.meta.dir, "..", ".claude", "rules", "review-repeats.md");
const content = existsSync(FILE) ? readFileSync(FILE, "utf-8") : "";
const start = content.indexOf(REVIEW_REPEAT_BEGIN);
const end = content.indexOf(REVIEW_REPEAT_END);
const block = start === -1 || end === -1 ? "" : content.slice(start, end);
const rules = block.split("\n").filter(l => l.startsWith("- Fix at the source:"));

describe("#3400 / CRC-A8: a repair a real run wrote sits in a file the launch loads", () => {
  test("RL-1: the instruction file exists under .claude/rules", () => {
    expect(existsSync(FILE)).toBe(true);
  });

  test("RL-2: it carries a review-repeat block with at least one rule", () => {
    expect(start).toBeGreaterThan(-1);
    expect(rules.length).toBeGreaterThan(0);
  });

  // Unscoped it adds its bytes to every file's instruction surface and takes the
  // peak over SURFACE_BUDGET_BYTES (test/instruction-surface-budget.test.ts), so it
  // loads for tests, specs and docs only. Several classes are mostly raised in lib/
  // and scripts/, which this filter does not reach (PR #3412 Follow-ups).
  test("RL-3: its `paths:` filter reaches test, spec and doc files", () => {
    const frontMatter = content.startsWith("---\n") ? content.slice(0, content.indexOf("\n---", 4)) : "";
    expect(frontMatter).not.toBe("");
    for (const glob of ["test/**", "specs/**", "docs/**"]) expect(frontMatter).toContain(`  - "${glob}"`);
  });

  test("RL-4: every rule is the sink's own line, over at least the threshold of pull requests", () => {
    for (const rule of rules) {
      const m = rule.match(/kept recurring in review across (\d+) pull requests \(((?:#\d+(?:, )?)+)\)\. \(review:([a-z0-9-]+)\)$/);
      expect(m).not.toBeNull();
      const [, count, prs] = m!;
      const listed = new Set(prs!.split(", "));
      expect(listed.size).toBe(Number(count));
      expect(listed.size).toBeGreaterThanOrEqual(CROSS_PR_THRESHOLD);
    }
  });

  test("RL-5: the sink can re-write the block in place, so a later window replaces it", () => {
    expect(end).toBeGreaterThan(start);
    const rewritten = applyReviewRepeatBlock(content, `${REVIEW_REPEAT_BEGIN}\n- probe\n${REVIEW_REPEAT_END}\n`);
    expect(rewritten).toContain("- probe");
    expect(rewritten).not.toContain("- Fix at the source:");
    expect(rewritten.split(REVIEW_REPEAT_BEGIN)).toHaveLength(2);
    // Text outside the markers survives: a sink that returned only the block fails here.
    expect(rewritten.slice(0, rewritten.indexOf(REVIEW_REPEAT_BEGIN))).toBe(content.slice(0, start));
    expect(rewritten.slice(rewritten.indexOf(REVIEW_REPEAT_END))).toContain(content.slice(end + REVIEW_REPEAT_END.length));
  });
});
