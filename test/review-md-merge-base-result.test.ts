/**
 * review-md-merge-base-result.test.ts — #5029.
 *
 * The reviewer ranked a finding `high` when the input it named got the same
 * refusal or result at the merge base as at the head (#4968, #4985, #4988,
 * #4883, #4871). Rule 5 then split each out at round 3. `REVIEW.md` is the one
 * file addressed to the reviewer, so the rule is pinned there: wrong behaviour
 * is ranked against the merge base. This proves the text is there, not that the
 * reviewer obeys it: that is a reading, taken after this merges.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const reviewMd = readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf-8");

const HEADING = "## Rank wrong behaviour against the merge base";
const BLOCKS = "## Only a high-impact finding blocks";
const HOOK = "## A local hook guards against accidents";

/** The text of the section under `heading`, whitespace joined, up to the next `## `. */
function sectionOf(heading: string): string | undefined {
  const start = reviewMd.indexOf(`\n${heading}\n`);
  if (start < 0) return undefined;
  const body = reviewMd.slice(start + 1 + heading.length);
  const next = body.search(/\n## /);
  return (next < 0 ? body : body.slice(0, next)).replace(/\s+/g, " ");
}

function sentences(text: string): string[] {
  return text.split(/(?<=[.:;])\s+/);
}

describe("#5029: REVIEW.md ranks wrong behaviour against the merge base", () => {
  test("the section exists, after 'Only a high-impact finding blocks' and before the local-hook section", () => {
    expect(sectionOf(HEADING), "REVIEW.md has no 'Rank wrong behaviour against the merge base' section").toBeDefined();
    const at = reviewMd.indexOf(`\n${HEADING}\n`);
    const blocks = reviewMd.indexOf(`\n${BLOCKS}\n`);
    const hook = reviewMd.indexOf(`\n${HOOK}\n`);
    expect(blocks).toBeGreaterThan(-1);
    expect(hook).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(blocks);
    expect(at).toBeLessThan(hook);
  });

  test("the same result at the merge base makes the finding `medium`, whatever line it cites", () => {
    const s = sentences(sectionOf(HEADING) ?? "").find(x => /same result at the merge base/.test(x));
    expect(s, "no sentence on the same result at the merge base").toBeDefined();
    expect(s).toMatch(/`medium`/);
    expect(s).toMatch(/whatever line it cites/);
    expect(s).toMatch(/the same refusal, the same pass, the same value/);
  });

  test("the finding is asked to name the merge base's result", () => {
    const s = sentences(sectionOf(HEADING) ?? "").find(x => /names? the merge base's result/.test(x));
    expect(s, "no sentence asks the finding to name the merge base's result").toBeDefined();
    expect(sectionOf(HEADING)).toMatch(/the line that gives the result is unchanged, or the diff only narrows it/);
  });

  test("it is `high` again for a head result worse than the base's, and for an input the closed issue names", () => {
    const s = sentences(sectionOf(HEADING) ?? "").find(x => /`high` again/.test(x));
    expect(s, "no `high` again sentence").toBeDefined();
    expect(s).toMatch(/worse than the base's/);
    expect(s).toMatch(/the issue the pull request closes names that input/);
    expect(s).toMatch(/a row, a reproducer or a quoted line/);
  });

  test("data loss, a security hole and a gate are ranked as before, and no sentence naming them carries `medium`", () => {
    const text = sectionOf(HEADING) ?? "";
    expect(text).toMatch(/data loss, a security hole and a gate that lets a bad merge through are ranked as before, wherever they sit/i);
    for (const x of sentences(text).filter(y => /data loss|security hole|gate that lets/i.test(y))) {
      expect(x).not.toMatch(/`medium`/);
    }
  });

  test("the local-hook section's first two 'Still `high`' bullets each carry 'merge base'", () => {
    const text = sectionOf(HOOK) ?? "";
    const at = text.indexOf("Still `high`");
    expect(at).toBeGreaterThan(-1);
    const items = text.slice(at).split(/ - /).slice(1);
    expect(items[0]).toMatch(/refuses a command a session runs in ordinary work, where the merge base ran it/);
    expect(items[1]).toMatch(/lets through a spelling a session types by accident, where the merge base refused it/);
  });
});
