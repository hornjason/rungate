/**
 * #4732: the daily closure audit reads an issue reopened AFTER its fixing pull
 * request merged as a decision a person made, not a close that never happened.
 * `close-merged-references` already reads it that way (`mergedReferencesToClose`,
 * ADR-022 decision 4); the audit's `openWithMergedCloser` did not, so a reopen
 * alone could turn the daily job red.
 *
 * Serves no criterion. Every case reads fixtures; nothing reaches the network.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { openCloserReport, openWithMergedCloser, toMergedCloser } from "../lib/issue-closure-audit";

setDefaultTimeout(30_000);

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "audit-issue-closures.ts");
const scratch: string[] = [];

afterEach(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

function fixtureFile(nodes: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "rungate-reopenfix-"));
  scratch.push(dir);
  const path = join(dir, "nodes.json");
  writeFileSync(path, JSON.stringify(nodes));
  return path;
}

const run = (args: string[]) => {
  const r = spawnSync("bun", [SCRIPT, ...args], { encoding: "utf-8", timeout: 120_000 });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
};

/** A linked issue as GraphQL returns it; `reopened` undefined leaves the timeline unread. */
const link = (number: number, state: string, reopened?: string | null) => ({
  number,
  state,
  ...(reopened === undefined
    ? {}
    : { timelineItems: { nodes: reopened === null ? [] : [{ createdAt: reopened }] } }),
});

const pull = (number: number, mergedAt: string | undefined, closes: unknown[]) => ({
  number,
  ...(mergedAt === undefined ? {} : { mergedAt }),
  closingIssuesReferences: { totalCount: closes.length, nodes: closes },
});

// Real input, read over REST on 2026-12-15 (#4732).
const P4131 = pull(4131, "2026-12-14T10:00:00Z", [link(4135, "OPEN", "2026-12-14T10:32:00Z")]);
const P4240 = pull(4240, "2026-12-09T16:00:00Z", [link(4191, "OPEN", "2026-12-09T16:30:00Z")]);
const P4195 = pull(4195, "2026-12-09T09:00:00Z", [link(4191, "OPEN", "2026-12-09T09:20:00Z")]);

describe("#4732: an issue reopened after the merge is a decision, not a missed close", () => {
  test("#4131 and #4135: no finding, one reopened line naming both and the time", () => {
    const reading = openWithMergedCloser([toMergedCloser(P4131)]);
    expect(reading.open).toEqual([]);
    expect(reading.unmeasured).toEqual([]);
    expect(reading.reopened).toEqual([{ pull: 4131, issue: 4135, reopenedAt: "2026-12-14T10:32:00Z" }]);
    const text = openCloserReport(reading, 1);
    expect(text).toContain("#4135");
    expect(text).toContain("#4131");
    expect(text).toContain("2026-12-14T10:32:00Z");
    expect(text).not.toContain("#4135 is OPEN, but #4131 merged closing it");
  });

  test("#4191 under both #4240 and #4195: no finding for either", () => {
    const reading = openWithMergedCloser([toMergedCloser(P4240), toMergedCloser(P4195)]);
    expect(reading.open).toEqual([]);
    expect(reading.reopened.map((r) => r.pull).sort()).toEqual([4195, 4240]);
  });

  test("controls: never reopened, reopened before the merge, no timeline read, no merge time are each still a finding", () => {
    const cases: [string, unknown][] = [
      ["never reopened", pull(1937, "2026-12-01T00:00:00Z", [link(1948, "OPEN", null)])],
      ["reopened before the merge", pull(1938, "2026-12-01T00:00:00Z", [link(1949, "OPEN", "2026-11-30T00:00:00Z")])],
      ["reopened at the merge instant", pull(1939, "2026-12-01T00:00:00Z", [link(1950, "OPEN", "2026-12-01T00:00:00Z")])],
      ["no timeline read", pull(1940, "2026-12-01T00:00:00Z", [link(1951, "OPEN")])],
      ["no merge time", pull(1941, undefined, [link(1952, "OPEN", "2026-12-02T00:00:00Z")])],
      ["a reopen with no time", pull(1942, "2026-12-01T00:00:00Z", [{ number: 1953, state: "OPEN", timelineItems: { nodes: [{}] } }])],
    ];
    for (const [name, node] of cases) {
      const reading = openWithMergedCloser([toMergedCloser(node)]);
      expect(reading.open.length, name).toBe(1);
      expect(reading.reopened, name).toEqual([]);
    }
  });

  test("a list GitHub cut short stays UNMEASURED even when the visible link was reopened", () => {
    const node = { ...P4131, closingIssuesReferences: { totalCount: 51, nodes: [link(4135, "OPEN", "2026-12-14T10:32:00Z")] } };
    expect(openWithMergedCloser([toMergedCloser(node)]).unmeasured).toEqual([4131]);
  });

  test("the live PULLS_QUERY asks for mergedAt and the reopen fragment", () => {
    const src = readFileSync(SCRIPT, "utf-8");
    const query = src.slice(src.indexOf("const PULLS_QUERY"), src.indexOf("async function main"));
    expect(query).toContain("mergedAt");
    expect(query).toContain("timelineItems(itemTypes: [REOPENED_EVENT], last: 1)");
    expect(query).toContain("... on ReopenedEvent { createdAt }");
  });

  test("the script on the #4131 reading exits 0 and prints the reopened line; a never-reopened link still refuses", () => {
    const issues = fixtureFile([]);
    const clean = run(["--fixture", issues, "--pulls-fixture", fixtureFile([P4131])]);
    expect(clean.code, clean.out).toBe(0);
    expect(clean.out).toContain("#4135");
    expect(clean.out).toContain("reopened");
    expect(clean.out).not.toContain("#4135 is OPEN");

    const mixed = run([
      "--fixture", issues,
      "--pulls-fixture", fixtureFile([P4131, pull(1937, "2026-12-01T00:00:00Z", [link(1948, "OPEN", null)])]),
    ]);
    expect(mixed.code, mixed.out).not.toBe(0);
    expect(mixed.out).toContain("#1948 is OPEN, but #1937 merged closing it");
    expect(mixed.out).not.toContain("#4135 is OPEN");
  });
});
