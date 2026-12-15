/**
 * #3127, CRC-M3, Jason's answer on the issue (2026-12-01): a fix-forward is
 * not refused, it is MEASURED. A daily job runs `scripts/incident-candidates.ts`
 * and reports how many fix-forward candidates the case set does not hold.
 *
 * It enforces nothing, so this file does not tick CRC-M3. CRC-M3 was reworded
 * on #3354 to "every new revert adds a case; fix-forwards are counted daily",
 * and `test/incident-case-obligation.test.ts` proves the revert half. This file
 * covers the counted half: the count is the gap, not the closing of it.
 *
 * Two things are under test: the count the script prints as its last line,
 * and the workflow that runs it daily and puts that line where a person
 * reads it. The count is checked against a case set built here, because a
 * count that reads zero for every input is what a broken counter looks like.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { INCIDENT_CASES_PATH, incidentCandidates, incidentGap, type IncidentCandidate } from "../lib/incident-cases";
import { main, REFUSAL_EXIT, type CandidateSources } from "../scripts/incident-candidates";

const REPO = join(import.meta.dir, "..");

const cand = (over: Partial<IncidentCandidate>): IncidentCandidate => ({
  source: "#1",
  title: "t",
  fixKind: "fix-forward",
  fixedBy: [1001],
  cause: { from: "none" },
  inSet: false,
  ...over,
});

describe("#3127: incidentGap counts the candidates the case set does not hold, by kind", () => {
  test("three fix-forwards of which one is held, and one revert that is not", () => {
    const g = incidentGap([
      cand({ inSet: true }),
      cand({}),
      cand({}),
      cand({ fixKind: "revert", source: "abc1234" }),
    ]);
    expect(g.fixForward).toEqual({ candidates: 3, missing: 2 });
    expect(g.revert).toEqual({ candidates: 1, missing: 1 });
  });

  test("no candidates is zero of zero", () => {
    const g = incidentGap([]);
    expect(g.fixForward).toEqual({ candidates: 0, missing: 0 });
    expect(g.line).toContain("0 of 0");
  });

  test("the line carries both kinds, fix-forwards first", () => {
    const g = incidentGap([cand({}), cand({ fixKind: "revert", inSet: true })]);
    expect(g.line).toBe("incident-gap: fix-forward 1 of 1 candidates are not in the case set; revert 0 of 1.");
  });
});

// ── The script's last line ───────────────────────────────────────────────

function rootWith(rows: unknown[]): string {
  const d = mkdtempSync(join(tmpdir(), "rungate-incident-gap-"));
  mkdirSync(join(d, "evals", "incident-cases"), { recursive: true });
  writeFileSync(join(d, INCIDENT_CASES_PATH), JSON.stringify({ cases: rows }));
  return d;
}

const issue = (number: number) => ({
  number,
  title: `issue ${number}`,
  stateReason: "COMPLETED",
  closingPrs: [{ number: number + 1000, mergedAt: "2026-11-01T00:00:00Z" }],
});

const sources = (bugs: number[], over: Partial<CandidateSources> = {}): CandidateSources => ({
  closedIssues: async (_repo, label) => {
    const issues = label === "bug" ? bugs.map(issue) : [];
    return { label, totalCount: issues.length, issues };
  },
  history: async () => [{ sha: "1".repeat(40), subject: "change (#1)" }],
  pullRequestBodies: async (_repo, numbers) => new Map(numbers.map(n => [n, ""])),
  ...over,
});

async function run(root: string, s: CandidateSources) {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  try {
    const code = await main(["--repo", "o/r"], root, s);
    return { code, out, err: err.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

describe("#3127: scripts/incident-candidates.ts ends with the gap", () => {
  const held = {
    causedBy: 5,
    incident: "x",
    where: ["lib/x.ts"],
    fixedBy: 1007,
    fixKind: "fix-forward",
    issue: 7,
    confirmedBy: null,
  };

  test("two closed bugs, one with a row: the last line says 1 of 2 is missing", async () => {
    const r = await run(rootWith([held]), sources([7, 8]));
    expect(r.code).toBe(0);
    expect(r.out.at(-1)).toBe("incident-gap: fix-forward 1 of 2 candidates are not in the case set; revert 0 of 0.");
  });

  test("with no row, both are missing: the count follows the set, it is not a constant", async () => {
    const r = await run(rootWith([]), sources([7, 8]));
    expect(r.out.at(-1)).toContain("fix-forward 2 of 2");
  });

  test("an empty search keeps its EMPTY note and still prints the gap line", async () => {
    const r = await run(rootWith([]), sources([]));
    expect(r.out.join("\n")).toContain("EMPTY");
    expect(r.out.at(-1)).toContain("fix-forward 0 of 0");
  });

  test("a source that cannot be read prints NO gap line: UNMEASURED is not a count of zero", async () => {
    const r = await run(
      rootWith([]),
      sources([7], {
        closedIssues: async () => {
          throw new Error("HTTP 502");
        },
      }),
    );
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.out.join("\n")).not.toContain("incident-gap:");
  });
});

test("the library and the script agree on what is missing", () => {
  const r = incidentCandidates({
    ref: "origin/main",
    repo: "o/r",
    commits: Array.from({ length: 5 }, (_, i) => ({ sha: `${i}`.repeat(40), subject: `c ${i}` })),
    labels: [
      { label: "bug", totalCount: 1, issues: [issue(7)] },
      { label: "from-consumer", totalCount: 0, issues: [] },
    ],
    set: [],
    revertBodies: new Map(),
  });
  if (r.reading === "UNMEASURED") throw new Error(r.why);
  expect(incidentGap(r.candidates).fixForward.missing).toBe(1);
});

// ── The daily job ────────────────────────────────────────────────────────

describe("#3127: .github/workflows/incident-gap.yml runs the reading daily and shows it", () => {
  const text = readFileSync(join(REPO, ".github/workflows/incident-gap.yml"), "utf-8");
  const doc = Bun.YAML.parse(text) as any;
  const steps: any[] = Object.values<any>(doc.jobs).flatMap(j => j.steps);

  test("it is scheduled, and can be run by hand", () => {
    expect(doc.on.schedule?.[0]?.cron).toMatch(/^\d+ \d+ \* \* \*$/);
    expect(doc.on).toHaveProperty("workflow_dispatch");
  });

  test("it reads, and cannot write: contents read and nothing else", () => {
    expect(doc.permissions).toEqual({ contents: "read" });
  });

  test("one step runs incident-candidates against full history", () => {
    expect(steps.some(s => typeof s.run === "string" && s.run.includes("scripts/incident-candidates.ts"))).toBe(true);
    // The gap job's own checkout: #4558 added a second job, which needs no history.
    const checkout = (doc.jobs["read-the-gap"].steps as any[]).find(s => String(s.uses ?? "").startsWith("actions/checkout@"));
    expect(checkout?.with?.["fetch-depth"]).toBe(0);
  });

  test("the reading reaches the job summary", () => {
    expect(text).toContain("GITHUB_STEP_SUMMARY");
  });

  test("a run that read nothing is red, never green: no continue-on-error", () => {
    expect(text).not.toMatch(/^\s*continue-on-error:/m);
    // A pipe would hide the script's exit behind tee's. Read the step's own
    // `run:`, not the file: a comment can name pipefail with no `set` behind it.
    const read = steps.find(s => typeof s.run === "string" && s.run.includes("scripts/incident-candidates.ts"));
    expect(read.run.indexOf("set -o pipefail")).toBeGreaterThanOrEqual(0);
    expect(read.run.indexOf("set -o pipefail")).toBeLessThan(read.run.indexOf("scripts/incident-candidates.ts"));
  });

  test("every uses: is pinned to a commit SHA", () => {
    for (const s of steps) if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
  });
});
