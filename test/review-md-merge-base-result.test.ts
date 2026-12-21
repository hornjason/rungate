/**
 * review-md-merge-base-result.test.ts — #5039 (carries #5029, PR #5032 closed unmerged).
 *
 * The reviewer ranked a finding `high` when the input it named got the same
 * refusal or result at the merge base as at the head (#4968, #4985, #4988,
 * #4883, #4871). Rule 5 then split each out at round 3. `REVIEW.md` is the one
 * file addressed to the reviewer, so the rule is pinned there: wrong behaviour
 * is ranked against the merge base.
 *
 * PR #5032 demoted unless a changed line was on the result's path, and seven
 * rounds each found a regression a diff-only reader cannot see being demoted.
 * The design here puts the burden on the finding: it is `medium` only when it
 * SHOWS the base result, its source and that nothing the diff changes feeds it.
 * An omission therefore never demotes, which is the diff-only reader's answer.
 *
 * This proves the text is there, not that the reviewer obeys it: that is a
 * reading, taken after this merges.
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

const section = () => sectionOf(HEADING) ?? "";
const sentenceWith = (re: RegExp) => sentences(section()).find(x => re.test(x));

describe("#5039: REVIEW.md ranks wrong behaviour against the merge base", () => {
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

  test("a finding names the base result for its input and where it read it (a `-` or context line, or the file at the merge base)", () => {
    const s = sentenceWith(/names the merge base's result/);
    expect(s, "no sentence saying a finding names the merge base's result").toBeDefined();
    expect(s).toMatch(/for the input it cites/);
    expect(s).toMatch(/where it read/);
    expect(s).toMatch(/`-` or context line of the diff/);
    expect(s).toMatch(/the file at the merge base/);
  });

  test("`medium` needs the finding to SHOW the same result, the line that gives it and that no changed line feeds it", () => {
    const s = sentenceWith(/`medium`/);
    expect(s, "no sentence ranking a finding `medium`").toBeDefined();
    expect(s).toMatch(/tagged `Nit`/);
    expect(s).toMatch(/only when it shows all/);
    expect(s).toMatch(/the same refusal, the same pass, the same value/);
    expect(s).toMatch(/the line that gives it/);
    expect(s).toMatch(/no value that line reads is changed by the diff/);
    expect(s).not.toMatch(/whatever line it cites/);
  });

  test("`medium` appears in exactly one sentence, so no other sentence can rank anything `medium`", () => {
    const withMedium = sentences(section()).filter(y => /`medium`/.test(y));
    expect(withMedium).toHaveLength(1);
    expect(withMedium[0]).not.toMatch(/data loss|security hole|gate that lets/i);
  });

  test("a finding that omits the base result, its source or the 'nothing changed feeds it' is ranked as without this section: an omission never demotes", () => {
    const s = sentenceWith(/omits|does not show all/);
    expect(s, "no sentence on what an omission ranks").toBeDefined();
    expect(s).toMatch(/ranked as it would be without this section/);
    expect(s).toMatch(/never makes a finding/);
    expect(s).toMatch(/a regression you cannot read from the diff stays `high`/);
  });

  test("a rewritten line gets its base result from the diff's `-` line, quoted with the `+` line; a base result the diff does not show is none", () => {
    const s = sentenceWith(/rewrites/);
    expect(s, "no sentence on a line the diff rewrites").toBeDefined();
    expect(s).toMatch(/`-` line/);
    expect(s).toMatch(/`\+` line/);
    expect(s).toMatch(/only when both give the same result for that input and you have also named each value either line reads and shown it unchanged/);
    expect(s).toMatch(/depends on a value the diff does not show/);
    expect(s).toMatch(/no base result/);
    expect(s).not.toMatch(/`medium`/);
  });

  test("a value is shown unchanged only by the hunks you can read: an outside value, a changed callee or constant, a changed guard is not shown", () => {
    const s = sentenceWith(/shown unchanged only by the hunks/);
    expect(s, "no sentence on what counts as shown unchanged").toBeDefined();
    expect(s).toMatch(/defined outside them/);
    expect(s).toMatch(/a callee or constant the diff changes/);
    expect(s).toMatch(/a guard the diff adds or removes before the line/);
    expect(s).toMatch(/no base result and is ranked as before/);
    expect(s).not.toMatch(/`medium`/);
  });

  test("a regression finding names the worse base result, and is `high` again when the head's result is worse or the closed issue names the input", () => {
    const s = sentenceWith(/`high` again/);
    expect(s, "no `high` again sentence").toBeDefined();
    expect(s).toMatch(/worse than the base's/);
    expect(s).toMatch(/the base gave X and the head gives Y/);
    expect(s).toMatch(/the issue the pull request closes names that input/);
    expect(s).toMatch(/a row, a reproducer or a quoted line/);
  });

  test("code with no base line has no base result and is ranked as before; the bug-fix rule is not demoted", () => {
    const text = section();
    expect(text).toMatch(/a new file, function or branch\) has no base result/);
    expect(text).toMatch(/a new caller of existing code, or a new path into it, has no base result for the input it brings/);
    const bugFix = sentenceWith(/bug-fix rule above/);
    expect(bugFix, "no sentence on the bug-fix rule").toBeDefined();
    expect(bugFix).toMatch(/stays `high`/);
  });

  test("data loss, a security hole, a gate, a check that passes on an unseen input and the local-hook 'Still `high`' list are ranked as before", () => {
    const text = section();
    expect(text).toMatch(/data loss, a security hole, a gate that lets a bad merge through, .* are ranked as before, wherever they sit/i);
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
