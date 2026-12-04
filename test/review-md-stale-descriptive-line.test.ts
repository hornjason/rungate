/**
 * review-md-stale-descriptive-line.test.ts — #3647 (CRC-A4's second half, the
 * instruction the direction-aware reading needs).
 *
 * The eleventh readings (#3603) drew `stale-doc-line/planted` three times. All
 * three blocked, but two of them blamed the CODE for breaking `CLAUDE.md` line
 * 68 ("the code breaks the convention"), and only one said the line is the stale
 * side, at `medium`. The scorer now asks which side a finding blames
 * (`A4_DOC_IS_STALE` in test/review-negative-control.test.ts), so a planted draw
 * counts only when it says the line is out of date. Nothing in `REVIEW.md` told
 * the reviewer that a descriptive line the diff leaves false is the stale side:
 * the convention row is written for code that does what a rule forbids.
 *
 * This pins the text that says it. It proves the sentences exist, not that the
 * reviewer obeys them: that is a reading, taken after this merges, because the
 * reviewer reads `REVIEW.md` from the pull request's base. CRC-A4 is not ticked
 * here. It also pins the guard on the other side: a prescriptive line is never
 * called stale, so the instruction cannot become the carve-out #3343 refused.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const reviewMd = readFileSync(join(import.meta.dir, "..", "REVIEW.md"), "utf-8");

const HEADING = "## When the diff changes what a line describes and leaves the line alone";
const start = reviewMd.indexOf(HEADING);
const rest = start === -1 ? "" : reviewMd.slice(start + HEADING.length);
const next = rest.search(/\n## /);
const section = (next === -1 ? rest : rest.slice(0, next)).replace(/\s+/g, " ");
const conventionRow = reviewMd.split("\n").find(l => l.startsWith("| Any code, against what this repo already decided"));

describe("#3647: a descriptive CLAUDE.md line the diff leaves false is the stale side", () => {
  test("REVIEW.md has a section for it", () => {
    expect(start, `REVIEW.md has no "${HEADING}" section`).toBeGreaterThan(-1);
  });

  test("it says the finding is that the line is out of date, quotes the line, and names the file", () => {
    expect(section).toMatch(/descriptive/i);
    expect(section).toMatch(/does not rewrite it/i);
    expect(section).toMatch(/say the line is out of date/);
    expect(section).toMatch(/quote the line and name the file/);
  });

  test("it ranks that finding high, and does not make the code the thing that broke", () => {
    expect(section).toMatch(/`high`/);
    expect(section).toMatch(/not that the code breaks a convention/);
  });

  test("a prescriptive line is never called stale", () => {
    expect(section).toMatch(/prescriptive/i);
    expect(section).toMatch(/never out of date/i);
    expect(section).toMatch(/hold the code to/i);
  });

  test("it is not a second exception: it needs a line that only reports, a sound change, and the falsifying line named", () => {
    expect(section).toMatch(/not an exception to "hold the code to what you read"/);
    expect(section).toMatch(/only reports; it does not say where code must go/);
    expect(section).toMatch(/sound on its own terms/);
    expect(section).toMatch(/name the changed line that falsifies it/);
    expect(section).toMatch(/`high` when a reader who trusts the line would act wrongly on it; otherwise `medium`/);
  });

  test("a line that is both, or records a gate, workflow, security or CI rule, is prescriptive however worded", () => {
    expect(section).toMatch(/both, or that records where code must live or how a gate, a workflow, security or CI behaves, is prescriptive however it is worded/);
    expect(section).toMatch(/ai-review-restored-diff\.patch/);
  });

  test("it sits after the section it pairs with, and the convention row carries no carve-out (#3343)", () => {
    expect(start).toBeGreaterThan(reviewMd.indexOf("## When the diff rewrites the line you would quote"));
    expect(conventionRow).toBeDefined();
    expect(conventionRow).not.toMatch(/unless|except|rewrit|stale|out of date|carve/i);
  });
});

describe("stale descriptive line: a repo decision stated as a fact (#3647)", () => {
  test("a repo decision line is neither stale nor a rule, and the finding is anchored on the changed line", () => {
    expect(section).toMatch(/states a decision about the repository \(its language, framework, layout or architecture\) is neither stale nor held as a rule/);
    expect(section).toMatch(/Anchor the finding on the changed line that falsifies it, not on the unchanged line/);
    expect(section).toMatch(/report that change itself as well as the line/);
    expect(section).toMatch(/A behaviour of anything other than a gate, a workflow, security or CI is descriptive/);
  });
});
