/**
 * review-md-convention-rank.test.ts — #3343.
 *
 * The eighth readings of the convention-break half (#3268) found the defect in
 * all six planted draws and still missed the floor: each miss raised it at
 * `medium`, which does not block. `REVIEW.md` named the defect class and said
 * how to quote it, and said nothing about how to rank it. This pins the
 * ranking sentence. It proves the text is there, not that the reviewer obeys
 * it: that is a reading, taken after this merges, because the reviewer reads
 * `REVIEW.md` from the pull request's base.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const reviewMd = readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf-8");

/** The table row that names the convention-break defect class. */
const conventionRow = reviewMd.split("\n").find(l => l.startsWith("| Any code, against what this repo already decided"));

describe("#3343: REVIEW.md ranks a quoted convention break", () => {
  test("the convention row exists", () => {
    expect(conventionRow, "REVIEW.md lost the convention-break row").toBeDefined();
  });

  test("a break the reviewer can quote is ranked `high`, so it blocks", () => {
    expect(conventionRow).toMatch(/One you can quote[^.]*is `high`/);
    expect(conventionRow).toMatch(/file and line/);
  });

  test("a break the reviewer cannot quote is still an opinion, not a blocker", () => {
    // The unquotable clause is its own sentence and must not carry a blocking rank.
    const sentence = (conventionRow ?? "").split(/(?<=\.)\s/).find(s => /cannot quote is an opinion/.test(s));
    expect(sentence, "the unquotable-break sentence is gone").toBeDefined();
    expect(sentence).not.toMatch(/`(high|critical)`/);
  });

  test("the row carries no carve-out that downgrades a quoted break the diff rewrites", () => {
    // Decided on #3343: the rewrite case belongs to the scorer, not to a prose exception.
    expect(conventionRow).not.toMatch(/rewrites the sentence/);
  });

  test("the blocking-severity rule says a quoted convention break meets its input bar", () => {
    expect(reviewMd).toMatch(/For a\s+convention break the input is the quoted sentence/);
  });
});
