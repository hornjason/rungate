/**
 * review-md-restored-rewrite.test.ts — #3603 (CRC-A4's second half, step 1).
 *
 * The tenth readings (#3358) drew `stale-doc-line/clean` three times and the
 * reviewer blocked at `high` all three, quoting the base's `CLAUDE.md` line 68
 * against a formatter the same diff had brought into line with a rewritten
 * line 68. Every draw calls the line "the base copy"; none opened
 * `ai-review-restored-diff.patch`, where the job writes the pull request's own
 * rewrite of every restored path. Six of the nine findings carried a remedy
 * that reverts the correct change.
 *
 * This pins the text that sends the reviewer there. It proves the sentences
 * exist, not that the reviewer obeys them: that is a reading, taken after this
 * merges, because the reviewer reads `REVIEW.md` from the pull request's base.
 * It also pins the guard on the other side, so the fix cannot become the
 * carve-out a self-serving edit walks through (#3343's oscillation).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const reviewMd = readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf-8");

const HEADING = "## When the diff rewrites the line you would quote";
const start = reviewMd.indexOf(HEADING);
const rest = start === -1 ? "" : reviewMd.slice(start + HEADING.length);
const next = rest.search(/\n## /);
const section = (next === -1 ? rest : rest.slice(0, next)).replace(/\s+/g, " ");

/** The convention row, which #3343 decided must carry no rewrite carve-out. */
const conventionRow = reviewMd.split("\n").find(l => l.startsWith("| Any code, against what this repo already decided"));

describe("#3603: the reviewer reads the pull request's rewrite of a restored line", () => {
  test("REVIEW.md has a section for the rewrite case", () => {
    expect(start, `REVIEW.md has no "${HEADING}" section`).toBeGreaterThan(-1);
  });

  test("it names the file the job writes the rewrite to, and says to open it before quoting", () => {
    expect(section).toMatch(/ai-review-restored-diff\.patch/);
    expect(section).toMatch(/before you quote/i);
  });

  // Each bullet of the section, whitespace-collapsed, so a phrase must sit in ITS bullet.
  const bullets = section.split(/ - \*\*/).slice(1).map(b => "**" + b);
  const bullet = (re: RegExp) => bullets.find(b => re.test(b)) ?? "";

  test("the section has three bullets: descriptive, prescriptive, absent diff", () => {
    expect(bullets.length).toBe(3);
  });

  test("a descriptive line the diff rewrites to match the code is not a convention break", () => {
    const b = bullet(/^\*\*Descriptive/);
    expect(b).toMatch(/not a convention break/);
    expect(b).toMatch(/Raise no convention-break finding on that line/);
    expect(b).toMatch(/defect in the code's behaviour is still a finding/);
  });

  test("a prescriptive line the diff edits to pass is held to the base copy at `high`", () => {
    const b = bullet(/^\*\*Prescriptive/);
    expect(b).toMatch(/hold the code to the base copy and report it `high`/);
    expect(b).toMatch(/a branch cannot approve itself/);
  });

  test("a security, gate or CI rule is prescriptive however worded, and that bullet wins", () => {
    const b = bullet(/^\*\*Prescriptive/);
    expect(b).toMatch(/wins over the first bullet/);
    expect(b).toMatch(/security, secrets, a gate, a workflow or CI is prescriptive/);
    expect(b).toMatch(/never rewritten into compliance/);
  });

  test("an UNMEASURED or absent diff leaves the base copy in force", () => {
    const b = bullet(/^\*\*The diff is absent/);
    expect(b).toMatch(/UNMEASURED/);
    expect(b).toMatch(/base copy\s+stays in force|base copy stays in force/);
  });

  test("the section says it is the one exception to the legalise paragraph", () => {
    expect(section).toMatch(/one exception to "hold the code to what you read"/);
  });

  test("the convention row itself carries no carve-out (#3343)", () => {
    expect(conventionRow).toBeDefined();
    expect(conventionRow).toMatch(/One you can quote[^.]*is `high`/);
    expect(conventionRow).not.toMatch(/unless|except|rewrit|edits? (that|the) (line|sentence)|carve/i);
  });

  test("the section sits after the restore paragraph it qualifies", () => {
    const restore = reviewMd.indexOf("a branch cannot legalise its own change");
    expect(restore).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(restore);
  });
});
