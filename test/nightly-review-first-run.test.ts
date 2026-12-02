/**
 * #3252: CRC-N5, "Review agents run nightly over existing code", is `needs: run`.
 * test/nightly-review.test.ts proves the job is wired (#1667); this file holds the
 * other half, the run. Its promotion condition (CODE-REVIEW-CONVERGENCE-SPEC.md,
 * CRC-N5): a scheduled run, against a tree with no open pull request, whose
 * findings include at least one that no diff review could have raised, with the
 * run named.
 *
 * The run is the first scheduled one, 2026-12-02T04:42Z. Its artifact is kept in
 * evals/nightly-review/ so this test reads the run itself, not a description of it.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

import {
  NIGHTLY_REVIEW_WORKFLOW_FILE,
  explainsDiffMiss,
  readSweepFindings,
  type SweepFinding,
} from "../scripts/nightly-review";

const ROOT = join(import.meta.dir, "..");
const DIR = join(ROOT, "evals", "nightly-review");

interface RunRecord {
  workflow: string;
  runId: number;
  url: string;
  event: string;
  headBranch: string;
  headSha: string;
  reading: string;
  findingsFile: string;
}

const record = (): RunRecord => JSON.parse(readFileSync(join(DIR, "first-scheduled-run.json"), "utf-8"));

/** Findings that cite a file and say why a diff review missed them. */
const qualifying = (findings: readonly SweepFinding[]) =>
  findings.filter(f => explainsDiffMiss(f) && typeof f.file === "string" && f.file !== "");

describe("CRC-N5: a scheduled nightly review over merged code raised findings no diff review could have", () => {
  test("the run is the scheduled one, on the default branch, and is named", () => {
    const r = record();
    expect(r.workflow).toBe(NIGHTLY_REVIEW_WORKFLOW_FILE);
    expect(r.event).toBe("schedule");
    expect(r.headBranch).toBe("main");
    expect(r.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(r.url).toBe(`https://github.com/hornjason/rungate/actions/runs/${r.runId}`);
    expect(r.reading).toBe("MEASURED");
  });

  test("its findings read as MEASURED and include one that says why a diff review missed it", () => {
    const reading = readSweepFindings(join(DIR, record().findingsFile));
    expect(reading.kind).toBe("MEASURED");
    if (reading.kind !== "MEASURED") return;
    const hits = qualifying(reading.findings);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    // Every qualifying finding cites code that is still in the tree to be read.
    for (const f of hits) expect(existsSync(join(ROOT, f.file))).toBe(true);
  });

  test("control: findings that never say why a diff review missed them do not qualify", () => {
    const bare: SweepFinding = { severity: "high", file: "lib/github.ts", line: 1, summary: "x" };
    expect(qualifying([bare])).toEqual([]);
    expect(qualifying([{ ...bare, why_diff_missed: "   " }])).toEqual([]);
  });
});
