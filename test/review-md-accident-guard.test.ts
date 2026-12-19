/**
 * review-md-accident-guard.test.ts — #4889.
 *
 * The reviewer ranked a way past a local hook `high` when the way needed a
 * command built on purpose, although CLAUDE.md's Non-goals, ADR-027 decision 1
 * and IssueCloseGuard's docblock (#144) each say a local hook is an accident
 * guard and CI decides merges. Each such block came back with a new spelling,
 * rule 5 split it into a successor, and the successor drew the next one.
 * `REVIEW.md` is the one file addressed to the reviewer, so the rule is pinned
 * there. This proves the text is there, not that the reviewer obeys it: that is
 * a reading, taken after this merges (the issue's "How we will know").
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const reviewMd = readFileSync(join(REPO_ROOT, "REVIEW.md"), "utf-8");

const HEADING = "## A local hook guards against accidents";
const BLOCKS = "## Only a high-impact finding blocks";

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

describe("#4889: REVIEW.md says a local hook guards against accidents", () => {
  test("the section exists, after 'Only a high-impact finding blocks'", () => {
    expect(section(), "REVIEW.md has no 'A local hook guards against accidents' section").toBeDefined();
    const blocks = reviewMd.indexOf(`\n${BLOCKS}\n`);
    expect(blocks).toBeGreaterThan(-1);
    expect(reviewMd.indexOf(`\n${HEADING}\n`)).toBeGreaterThan(blocks);
  });

  test("it points at 'Only a high-impact finding blocks', so the two read as one rule", () => {
    expect(section()).toContain("Only a high-impact finding blocks");
  });

  test("it names CLAUDE.md's Non-goals, ADR-027 and #144, and says CI decides merges", () => {
    const s = section() ?? "";
    expect(s).toMatch(/Non-goals/);
    expect(s).toMatch(/ADR-027/);
    expect(s).toMatch(/#144/);
    expect(s).toMatch(/CI decides merges/);
  });

  test("a hook let past by a command built on purpose is `low`, a Nit, answered Noted", () => {
    const s = sentences(section() ?? "").find(x => /on purpose/.test(x) && /`low`/.test(x));
    expect(s, "the 'on purpose' sentence does not rank the finding `low`").toBeDefined();
    const text = (section() ?? "");
    expect(text).toMatch(/`low`, tagged `Nit`, and answered \*\*Noted\*\*/);
    expect(text).toMatch(/not "a security hole"/);
    expect(text).toMatch(/not "a gate that lets a bad merge through"/);
    expect(text).toMatch(/passes on an input it never looked at/);
    expect(text).not.toMatch(/on purpose[^.]*`(medium|high|critical)`/);
  });

  test("its `high` list keeps an over-refusal, an accidental spelling and a fail-open", () => {
    const text = section() ?? "";
    const at = text.indexOf("Still `high`");
    expect(at, "no 'Still `high`' list").toBeGreaterThan(-1);
    const lowPart = text.slice(0, at);
    const items = text.slice(at).split(/ - /).slice(1);
    expect(items.length).toBe(3);
    expect(items[0]).toMatch(/refuses a command a session runs in ordinary work/);
    expect(items[1]).toMatch(/lets through a spelling a session types by accident/);
    expect(items[1]).toMatch(/a finding that cannot is `low`/);
    expect(items[2]).toMatch(/fail open on an input it reads that is absent, empty or corrupt/);
    expect(items[2]).toMatch(/whatever input can be named/);
    // none of the high clauses may sit in the `low` paragraph
    expect(lowPart).not.toMatch(/fail open|ordinary work|types by accident/);
  });

  test("it says a CI check or a generated workflow step is not covered", () => {
    const text = (section() ?? "");
    expect(text).toMatch(/does not cover a CI check or a generated workflow step/);
    expect(text).toMatch(/gate row holds for them unchanged/);
  });

  test("no sentence of the section that names a CI check carries `low`", () => {
    const named = sentences(section() ?? "").filter(x => /CI check|workflow step/.test(x));
    expect(named.length).toBeGreaterThan(0);
    for (const x of named) expect(x).not.toMatch(/`low`/);
  });
});
