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

  test("a rewrite that records what the changed code now does is not a convention break", () => {
    expect(section).toMatch(/not a (convention )?break/i);
    expect(section).toMatch(/no finding|do not raise/i);
  });

  test("a rewrite that only loosens a prohibition the code would break is still held to the base copy", () => {
    expect(section).toMatch(/loosens/i);
    expect(section).toMatch(/base copy/i);
    expect(section).toMatch(/`high`/);
  });

  test("a rewrite of a security, gate or CI rule never approves the change that needs it", () => {
    expect(section).toMatch(/security|secret|gate|workflow/i);
    expect(section).toMatch(/never/i);
  });

  test("an UNMEASURED or absent diff leaves the base copy in force", () => {
    expect(section).toMatch(/UNMEASURED/);
  });

  test("the convention row itself still carries no carve-out (#3343)", () => {
    expect(conventionRow).toBeDefined();
    expect(conventionRow).not.toMatch(/rewrites the sentence/);
    expect(conventionRow).toMatch(/One you can quote[^.]*is `high`/);
  });

  test("the section sits after the restore paragraph it qualifies", () => {
    const restore = reviewMd.indexOf("a branch cannot legalise its own change");
    expect(restore).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(restore);
  });
});
