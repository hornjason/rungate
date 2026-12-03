/**
 * #3578: a saved reading that supports the box for "A fresh-context subagent
 * reviews the diff before the PR opens" (the code-review spec's A2). That box is
 * `needs: run`, and ADR-046 reserves its tick for the run-proof recorder, so
 * this file claims nothing. ADR-033 decision 5 says an observed run ticks it,
 * never the tests of the check that annotates a missing section; and it leaves
 * open "what a run proof is, and what writes it".
 *
 * Decided by default on #3525, the way #3252 answered it for CRC-N5: the run is
 * a saved page, `evals/pre-pr-review/run.json`, that
 * `bun scripts/pre-pr-evidence-reading.ts --criterion CRC-A2 --since
 * 2026-12-03T02:00:00Z --until 2026-12-03T10:00:00Z --limit 300 --save <file>`
 * wrote, and this file reads it back through `readPrePrEvidence`, which judges
 * each body with `prePrEvidenceViolations`, the judge CI applies to one body.
 * Re-taking it needs only the command above; the page
 * is the cohort, named by both ends.
 *
 * A heading alone proves little: a body can carry "## Pre-PR review" and
 * nothing under it. So the proof is also about what sits under the heading:
 * the section says who reviewed (a fresh-context reviewer), and enough of
 * them name a finding in the code, and a fix made because of it. That is
 * still text the author wrote. It cannot show the agent was a fresh one, and
 * this file does not claim it can: it claims that over this window every
 * owing merged pull request carried the section, and that the sections read
 * as reviews of a diff.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parseGhPrList, readPrePrEvidence, type MergedPullRequest } from "../lib/pre-pr-evidence-reading";

const ROOT = join(import.meta.dir, "..");
const PAGE = join(ROOT, "evals", "pre-pr-review", "run.json");
const CMD = "bun test";
const CRITERION = "CRC-A2";

interface Page {
  limit: number;
  since: string;
  until: string | null;
  prs: unknown;
}

function load(): { page: Page; prs: MergedPullRequest[] } {
  const page = JSON.parse(readFileSync(PAGE, "utf-8")) as Page;
  const { prs, malformed } = parseGhPrList(page.prs);
  expect(malformed).toEqual([]);
  return { page, prs };
}

function readIt(prs: readonly MergedPullRequest[], page: Page) {
  return readPrePrEvidence(prs, CRITERION, CMD, {
    since: page.since,
    ...(page.until !== null ? { until: page.until } : {}),
    limit: page.limit,
    saved: true,
  });
}

const HEADING = /^#{1,6}[ \t]*(?:pre[- ]?pr|fresh[- ]context) review\b.*$/im;

/**
 * The text under a review heading, up to the next heading outside a fence, or
 * `null` when the body has none. A second, simpler reader than the one CI judges
 * a body by: it only sizes what sits under the heading the judge already found.
 */
/** The section names a fresh-context or subagent reviewer, and does not say one was not used. */
function attributesReview(s: string): boolean {
  return /fresh[- ]context|subagent/i.test(s) && !/\b(no|not|never|without)\b[^.\n]{0,40}\b(fresh[- ]context|subagent)|\b(subagent|reviewer)\b[^.\n]{0,30}\b(was|were) not\b|\bnot (run|spawned|used)/i.test(s);
}

function section(body: string): string | null {
  const m = HEADING.exec(body);
  if (m === null) return null;
  const rest = body.slice(m.index + m[0].length);
  let fenced = false;
  let at = 0;
  for (const line of rest.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && /^#{1,6}[ \t]+\S/.test(line)) return rest.slice(0, at).trim();
    at += line.length + 1;
  }
  return rest.trim();
}

describe("saved pre-PR review window: a supporting reading, not a run proof", () => {
  test("the page names its window and reads MEASURED, with every owing merged pull request showing the section", () => {
    const { page, prs } = load();
    expect(page.since).toBe("2026-12-03T02:00:00Z");
    expect(page.until).toBe("2026-12-03T10:00:00Z");
    const r = readIt(prs, page);
    expect(r.reading).toBe("MEASURED");
    // The spec's CRC-A2 entry states this count (32); no test reads that line, so moving one without the other is caught by a reader of the entry, not by a run.
    expect(r.owed).toBe(32);
    expect(r.missing).toEqual([]);
    expect(r.unmeasured).toEqual([]);
    expect(r.shown).toBe(r.owed);
    expect(r.streak).toBe(r.owed);
  });

  test("the sections attribute the review to a fresh-context reviewer, and enough name a changed file and a fix", () => {
    const { page, prs } = load();
    const owing = new Set(readIt(prs, page).rows.filter(x => x.read === "shown").map(x => x.number));
    const reviewed = prs.filter(p => owing.has(p.number)).map(p => ({ p, s: section(p.body) ?? "" }));
    expect(reviewed.length).toBe(owing.size);
    expect(reviewed.every(x => x.s.length > 0)).toBe(true);

    // Attribution, and not its negation ("no subagent was run").
    const attributed = reviewed.filter(({ s }) => attributesReview(s));
    // One section in the window describes AI-review rounds and a re-scope, not a pre-PR review: it is #3481, and no other.
    expect(reviewed.filter(({ s }) => !attributesReview(s)).map(({ p }) => p.number)).toEqual([3481]);
    expect(attributed.length).toBe(owing.size - 1);

    // A finding names something in the diff: a file this pull request changed.
    const namesFile = reviewed.filter(({ p, s }) =>
      p.changedPaths.some(f => s.includes(f) || s.includes(f.split("/").pop()!)),
    );
    expect(namesFile.length).toBeGreaterThanOrEqual(5);
    // A review the author acted on says it fixed something, and not "not fixed".
    const fixed = reviewed.filter(({ s }) => /(?<!not )(?<!nothing was )\bfixed\b/i.test(s));
    expect(fixed.length).toBeGreaterThanOrEqual(10);
  });

  test("the attribution reader can fail: a negated section is not counted", () => {
    expect(attributesReview("A fresh-context subagent reviewed the diff.")).toBe(true);
    expect(attributesReview("A fresh-context subagent was not used for this PR; the author checked the diff alone.")).toBe(false);
    expect(attributesReview("No subagent was run.")).toBe(false);
  });

  test("the reading can fail: the same page with the review sections taken out reads missing", () => {
    const { page, prs } = load();
    const stripped = prs.map(p => ({
      ...p,
      body: p.body.replace(/^#{1,6}[ \t]*(?:pre[- ]?pr|fresh[- ]context) review\b/gim, "## Notes"),
    }));
    const r = readIt(stripped, page);
    expect(r.reading).toBe("MEASURED");
    expect(r.missing.length).toBe(r.owed);
    expect(r.streak).toBe(0);
  });
});
