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

  test("the same result at the merge base makes the finding `medium` only where no changed line gives it or is on its path", () => {
    const s = sentences(sectionOf(HEADING) ?? "").find(x => /same result at the merge base/.test(x));
    expect(s, "no sentence on the same result at the merge base").toBeDefined();
    expect(s).toMatch(/`medium`/);
    expect(s).toMatch(/no changed line is that line or on that path/);
    expect(s).toMatch(/the same refusal, the same pass, the same value/);
    expect(s).not.toMatch(/whatever line it cites/);
    expect(sectionOf(HEADING)).toMatch(/A line the diff rewrites, a new caller, and a new path that reaches an unchanged line are not that case/);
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
    expect(text).toMatch(/data loss, a security hole, a gate that lets a bad merge through, .* are ranked as before, wherever they sit/i);
    // `medium` appears in exactly one sentence of the section (the same-result one),
    // so no other sentence, however it is worded, can rank the three kinds `medium`.
    const withMedium = sentences(text).filter(y => /`medium`/.test(y));
    expect(withMedium).toHaveLength(1);
    expect(withMedium[0]).toMatch(/same result at the merge base/);
    expect(withMedium[0]).not.toMatch(/data loss|security hole|gate that lets/i);
  });

  test("a check that passes on an input it never looked at and the local-hook 'Still `high`' list are ranked as before", () => {
    const text = sectionOf(HEADING) ?? "";
    expect(text).toMatch(/a check that passes on an input it never looked at/);
    expect(text).toMatch(/"Still `high`" list in the local-hook section/);
  });

  test("the local-hook section's first two 'Still `high`' bullets carry no merge-base condition", () => {
    const text = sectionOf(HOOK) ?? "";
    const at = text.indexOf("Still `high`");
    expect(at).toBeGreaterThan(-1);
    const items = text.slice(at).split(/ - /).slice(1);
    expect(items[0]).toMatch(/refuses a command a session runs in ordinary work \(wrong behaviour/);
    expect(items[1]).toMatch(/lets through a spelling a session types by accident \(a flag/);
    expect(items[0]).not.toMatch(/merge base/);
    expect(items[1]).not.toMatch(/merge base/);
  });
});
