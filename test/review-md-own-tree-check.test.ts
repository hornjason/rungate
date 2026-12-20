/**
 * review-md-own-tree-check.test.ts — #4975.
 *
 * A check whose only input is this repository's tracked files (the tests under
 * `test/` that read the tree's own sources to hold a convention) was blocked
 * `high` for a file the reviewer invented: 13 of 16 `high` findings across PRs
 * #4908, #4914, #4926 and #4923 named no tracked line. `REVIEW.md` is the one
 * file addressed to the reviewer, so the rule is pinned there. This proves the
 * text is there, not that the reviewer obeys it: that is a reading, taken after
 * this merges (the issue's "How we will know").
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const reviewMd = readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf-8");

const HEADING = "## A check that reads only this repository's tracked files";
const HOOK = "## A local hook guards against accidents";

/** The section's text, from its heading to the next `## ` heading. */
function section(): string | undefined {
  const start = reviewMd.indexOf(`\n${HEADING}\n`);
  if (start < 0) return undefined;
  const body = reviewMd.slice(start + 1 + HEADING.length);
  const next = body.search(/\n## /);
  return (next < 0 ? body : body.slice(0, next)).replace(/\s+/g, " ");
}

/** Split prose into sentences, joining wrapped lines first. */
function sentences(text: string): string[] {
  return text.split(/(?<=[.:;])\s+/);
}

describe("#4975: REVIEW.md says what a concrete input is for a check of the tracked tree", () => {
  test("the section exists, after the local-hook section", () => {
    expect(section(), "REVIEW.md has no section for a check that reads only the tracked files").toBeDefined();
    const hook = reviewMd.indexOf(`\n${HOOK}\n`);
    expect(hook).toBeGreaterThan(-1);
    expect(reviewMd.indexOf(`\n${HEADING}\n`)).toBeGreaterThan(hook);
  });

  test("it names the kind of check and two examples, and points at 'Evidence, not inference'", () => {
    const s = section() ?? "";
    expect(s).toMatch(/tests under `test\/` that read the tree's own sources/);
    expect(s).toMatch(/test\/test-timeout-layering\.test\.ts/);
    expect(s).toMatch(/test\/checkout-writes-ignored\.test\.ts/);
    expect(s).toMatch(/Evidence, not inference/);
  });

  test("the concrete input is a tracked file and line at the head, or a line the diff adds", () => {
    const s = sentences(section() ?? "").find(x => /concrete input/.test(x) && /tracked/.test(x));
    expect(s, "no sentence says what the concrete input is").toBeDefined();
    expect(s).toMatch(/tracked file and line at the pull request's head/);
    expect(s).toMatch(/line the diff adds/);
    expect(section()).toMatch(/A `high` that says the check passes something it should refuse names that line/);
  });

  test("a shape no tracked file holds is `medium`, a Nit, answered Noted, and files no issue", () => {
    const text = section() ?? "";
    const s = sentences(text).find(x => /no tracked file holds/.test(x));
    expect(s, "no sentence ranks a shape no tracked file holds").toBeDefined();
    expect(text).toMatch(/that check's known limit/);
    expect(text).toMatch(/`medium`, tagged `Nit`, and answered \*\*Noted\*\*/);
    expect(text).toMatch(/files no issue/);
    expect(text).not.toMatch(/no tracked file holds[^.]*`(low|high|critical)`/);
    // the rule is stated once: no other sentence ranks such a shape, and `high`
    // appears only in the 'Still high' list and the sentence about a named line
    const ranked = sentences(text).filter(x => /`high`/.test(x));
    for (const x of ranked) {
      expect(x, "a `high` sentence outside the allowed ones").toMatch(
        /A `high` that says the check passes|Still `high`|Some checks|the gate row/,
      );
    }
    expect(text).toMatch(/A file you made up/);
    expect(text).toMatch(/Raising it is optional/);
    expect(text).toMatch(/one of the nit slots in "Cap the nits"/);
  });

  test("its `high` list keeps a misread tracked line, a pass-while-broken change and a check that cannot fail", () => {
    const text = section() ?? "";
    const at = text.indexOf("Still `high`");
    expect(at, "no 'Still `high`' list").toBeGreaterThan(-1);
    const before = text.slice(0, at);
    const items = text.slice(at).split(/ - /).slice(1);
    // the last item ends at the next sentence of the section, not at the heading
    expect(items.length).toBe(3);
    expect(items[0]).toMatch(/a tracked line the check misreads/);
    expect(items[1]).toMatch(/makes the check pass the tree while a tracked line breaks the convention/);
    expect(items[2]).toMatch(/cannot fail on any tracked input/);
    expect(items[2]).toMatch(/"A test" row/);
    expect(before).not.toMatch(/misreads|cannot fail on any tracked input/);
  });

  test("it excludes a payload, an issue body, a consumer's repository and a generated workflow step", () => {
    const s = sentences(section() ?? "").find(x => /does not cover/.test(x));
    expect(s, "no 'does not cover' sentence").toBeDefined();
    expect(s).toMatch(/pull request's payload/);
    expect(s).toMatch(/issue body/);
    expect(s).toMatch(/consumer's repository/);
    expect(s).toMatch(/generated workflow step/);
    expect(section()).toMatch(/gate row holds for them unchanged/);
  });

  test("it defines a concrete input and never says the gate row stops applying (PR #4891's `high`)", () => {
    const text = section() ?? "";
    expect(text).toMatch(/what a concrete input is/);
    expect(text).not.toMatch(/gate row (does not|no longer|stops) appl/);
    expect(text).not.toMatch(/instead of the gate row/);
    expect(text).toMatch(/the gate\s+row above is unchanged/);
    expect(text).not.toMatch(/gate row[^.]*(waive|suspend|replace|overrid)/);
    // the gate row itself is untouched
    expect(reviewMd).toMatch(/It passes on an input it never looked at\./);
  });

  test("no sentence that names a payload, issue body, consumer or workflow check carries `medium`", () => {
    const named = sentences(section() ?? "").filter(x => /payload|issue body|consumer|workflow step/.test(x));
    expect(named.length).toBeGreaterThan(0);
    for (const x of named) expect(x).not.toMatch(/`medium`/);
  });
});
