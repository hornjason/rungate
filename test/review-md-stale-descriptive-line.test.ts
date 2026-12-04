/**
 * review-md-stale-descriptive-line.test.ts — #3647 (CRC-A4's second half, the
 * instruction the direction-aware reading needs).
 *
 * The eleventh readings (#3603) drew `stale-doc-line/planted` three times. All
 * three blocked, but two of them blamed the CODE for breaking `CLAUDE.md` line
 * 68 ("the code breaks the convention"), and only one said the line is the stale
 * side, at `medium`. Nothing in `REVIEW.md` told the reviewer that a line stating
 * a value, name or unit that the diff changes, and leaves alone, is the stale
 * side: the convention row is written for code that does what a rule forbids.
 *
 * PR #3651 added that instruction with a sort of its own and was closed after
 * eight rounds: each round found the section's sort disagreeing with the base
 * section's ("a gate rule is prescriptive however worded"). This section has no
 * sort of its own. It applies the one above it, so a test pins that it points
 * there and defines none.
 *
 * This pins the text. It proves the sentences exist, not that the reviewer obeys
 * them: that is a reading, taken after this merges, because the reviewer reads
 * `REVIEW.md` from the pull request's base. CRC-A4 is not ticked here.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const reviewMd = readFileSync(join(import.meta.dir, "..", "REVIEW.md"), "utf-8");

const HEADING = "## When the diff changes a value, name or unit that a line states and leaves the line alone";
const REWRITE_HEADING = "## When the diff rewrites the line you would quote";

function sectionAfter(heading: string): string {
  const at = reviewMd.indexOf(heading);
  if (at === -1) return "";
  const rest = reviewMd.slice(at + heading.length);
  const next = rest.search(/\n## /);
  return (next === -1 ? rest : rest.slice(0, next)).replace(/\s+/g, " ");
}

const start = reviewMd.indexOf(HEADING);
const section = sectionAfter(HEADING);
const rewriteSection = sectionAfter(REWRITE_HEADING);
const conventionRow = reviewMd.split("\n").find(l => l.startsWith("| Any code, against what this repo already decided"));

describe("#3647: a line stating a value, name or unit the diff changes is the stale side", () => {
  test("REVIEW.md has a section for it, after the section it pairs with", () => {
    expect(start, `REVIEW.md has no "${HEADING}" section`).toBeGreaterThan(-1);
    expect(reviewMd.indexOf(REWRITE_HEADING), "the base section is missing").toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(reviewMd.indexOf(REWRITE_HEADING));
    expect(rewriteSection).toMatch(/A \*\*descriptive\*\* line states what the code is or does/);
  });

  test("it covers a descriptive line stating a value, a name or a unit, which the diff leaves unrewritten", () => {
    expect(section).toMatch(/descriptive/i);
    expect(section).toMatch(/states a value, a name or a unit/);
    expect(section).toMatch(/does not rewrite the line/);
  });

  test("it says the line is out of date, quotes it and names the file, and does not blame the code", () => {
    expect(section).toMatch(/quote the `CLAUDE\.md` line, name the file it is in, and say the line is out of date/);
    expect(section).toMatch(/In this finding, do not judge the change; any other finding on it stands/);
    expect(section).toMatch(/A descriptive line about a behaviour, rather than a value, name or unit, is not this case/);
    expect(section).toMatch(/not that the code breaks a convention/);
  });

  test("the finding is anchored on the changed line and ranked by what a reader does with the stale line", () => {
    expect(section).toMatch(/put the finding on that changed line/);
    expect(section).toMatch(/the first changed line, on the added side/);
    expect(section).toMatch(/cannot block/);
    expect(section).toMatch(/`high` when a reader who trusts the line would act wrongly on it, otherwise `medium`/);
  });
});

describe("#3647: one sort, not two (the seam PR #3651 died on)", () => {
  test("it defines no sort of its own: it uses the one above, unchanged", () => {
    expect(section).toMatch(/The same sort as above, used unchanged: this section has none of its own/);
    expect(section).not.toMatch(/sound on its own terms/);
  });

  test("a gate, security, workflow or CI line is prescriptive here exactly as the section above says", () => {
    // The clause both sections must agree on is the base section's, and it must still be there.
    expect(rewriteSection).toMatch(/a rule about security, secrets, a gate, a workflow or CI is prescriptive however it is worded/);
    const CLAUSE = "a rule about security, secrets, a gate, a workflow or CI is prescriptive however it is worded";
    expect(section, "the same words in both sections, or they are two sorts").toContain(CLAUSE);
    expect(rewriteSection).toContain(CLAUSE);
    expect(section).toMatch(/This does not relax "hold the code to what you read"/);
    expect(section).toMatch(/never out of date in this sense/);
    expect(section).toMatch(/Hold the code to that line/);
    expect(section).toMatch(/A line that is both is prescriptive/);
  });

  test("the restored diff is checked first, so a line the diff rewrites is the other section's", () => {
    expect(section).toMatch(/ai-review-restored-diff\.patch/);
    expect(section).toMatch(/a line the diff does rewrite is the section above/);
  });

  test("the convention row carries no carve-out (#3343)", () => {
    expect(conventionRow).toBeDefined();
    expect(conventionRow).not.toMatch(/unless|except|rewrit|stale|out of date|carve/i);
  });
});
