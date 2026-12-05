import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AI_REVIEW_BALLOT_BASENAME,
  AI_REVIEW_BALLOT_KEY,
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_VERDICT_KEY,
} from "../lib/scaffold/ai-review-step";
import { readAiReviewFindings, type CitedLines } from "../lib/scaffold/ai-review-findings";
import { verifierDemotionGate } from "../lib/ai-review-jury";

/**
 * Bears on the criterion "a fixed defect stays fixed" (specs/CODE-REVIEW-CONVERGENCE-SPEC.md)
 * and is deliberately NOT a claim on it: the spec's status paragraph says why.
 *
 * Modelled on #1614's FINAL round. Four rounds re-raised a removed regex from a
 * docblock that quoted it; after the quotation was deleted, the fifth re-raised it
 * from the paraphrase that replaced it, naming `TRIGGER_NAME`, which occurs in
 * neither the head nor the base. Only that shape comes from the record. #1614
 * predates #3567 and #3717, so the finding's existence-claim mark and the verifier
 * group's three "not real" votes are ASSUMED here, and so are the file and lines.
 *
 * What this binds: given those, the finding is demoted, reaches no thread and does
 * not block. What it does not: whether a real reviewer marks such a finding, or a
 * real group votes it down, and the docblock-quotation rounds, which still block
 * here. Those are readings of the sampled reviewer (`fourthReadings`, DETECTED x2
 * and QUIET x2), not something a test of the reader can show.
 */
const f = AI_REVIEW_FINDING_FIELDS;
const BLOCKING = Object.keys(AI_REVIEW_SEVERITIES).filter(s => AI_REVIEW_SEVERITIES[s])[0];
const FILE = "workflows/trigger.ts";

/** The head after the fix: the paraphrase of the removed regex, and nothing named TRIGGER_NAME. */
const HEAD_TEXT = [
  "// any indentation is any DEPTH, so every field of the inputs schema read as a trigger",
  "export const WORKFLOW_NAME = \"ai-review\";",
];
const BASE_TEXT = ["export const WORKFLOW_NAME = \"ai-review\";"];

function readerOf(head: readonly string[], base: readonly string[] | null): CitedLines {
  const r = ((file: string) => (file === FILE ? [...head] : null)) as CitedLines;
  r.atBase = file => (file === FILE && base !== null ? [...base] : null);
  r.revisions = { head: "aaaa111", base: "bbbb222" };
  return r;
}

const SUMMARY = "TRIGGER_NAME is matched with a regex that reads every inputs field as a trigger";
function finding(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    [f.severity]: BLOCKING,
    [f.file]: FILE,
    [f.line]: 1,
    [f.summary]: SUMMARY,
    [f.failureScenario]: "workflow_dispatch inputs are read as triggers",
    [f.citedIdentifiers]: ["TRIGGER_NAME"],
    [f.existenceClaim]: true,
    ...over,
  };
}
const payload = (fs: Record<string, unknown>[]) =>
  JSON.stringify({ [AI_REVIEW_VERDICT_KEY]: "BLOCK", [AI_REVIEW_FINDINGS_KEY]: fs });

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
/** One directory per verifier; `votes[i]` is verifier i's `real` on the finding. */
function ballots(c: Record<string, unknown>, votes: boolean[]): string {
  const dir = mkdtempSync(join(tmpdir(), "crc-n6-ballot-"));
  made.push(dir);
  votes.forEach((real, i) => {
    const own = join(dir, `verifier-${i}`);
    mkdirSync(own, { recursive: true });
    writeFileSync(
      join(own, AI_REVIEW_BALLOT_BASENAME),
      JSON.stringify({
        [AI_REVIEW_BALLOT_KEY]: [
          { file: c[f.file], summary: c[f.summary], votes: [{ verifier: `verifier-${i}`, real, reason: real ? "reproduced" : "the symbol was never in this file" }] },
        ],
      }),
    );
  });
  return dir;
}
const read = (c: Record<string, unknown>, reader: CitedLines, votes: boolean[] | null) =>
  readAiReviewFindings(
    payload([c]),
    undefined as never,
    null,
    reader,
    undefined,
    votes === null ? null : verifierDemotionGate(ballots(c, votes)),
  );

describe("#2584: a modelled finding about a described, already-fixed defect does not block", () => {
  test("#1614 final-round witness: #1614's final round (TRIGGER_NAME, 0 occurrences at head and base) is demoted", () => {
    const c = finding();
    const r = read(c, readerOf(HEAD_TEXT, BASE_TEXT), [false, false, false]);
    expect(r.identifierDemotions![0].headCounts).toEqual({ TRIGGER_NAME: 0 });
    expect(r.identifierDemotions![0].baseCounts).toEqual({ TRIGGER_NAME: 0 });
    expect(r.identifierDemotedReported).toHaveLength(1);
    expect(r.blockingReported).toEqual([]);
    expect(r.outcome).toBe("CLEAN");
  });

  test("control, the wrong fix: with no verifier group the same finding still blocks", () => {
    const r = read(finding(), readerOf(HEAD_TEXT, BASE_TEXT), null);
    expect(r.identifierDemotedReported).toEqual([]);
    expect(r.identifierDemotions![0].verifier).toBeUndefined();
    expect(r.outcome).toBe("BLOCKED");
  });

  test("control: one verifier voting it real keeps it blocking, by the group's own refusal", () => {
    const r = read(finding(), readerOf(HEAD_TEXT, BASE_TEXT), [false, false, true]);
    expect(r.identifierDemotedReported).toEqual([]);
    expect(r.identifierDemotions![0].verifier?.refusal).toBe("KEPT");
    expect(r.outcome).toBe("BLOCKED");
  });

  test("control: a defect this PR just removed (the name is in the base) still blocks, before any vote", () => {
    const base = ["export const TRIGGER_NAME = \"ai-review\";", ...BASE_TEXT];
    const r = read(finding(), readerOf(HEAD_TEXT, base), [false, false, false]);
    expect(r.identifierDemotedReported).toEqual([]);
    expect(r.identifierDemotions).toEqual([]);
    expect(r.outcome).toBe("BLOCKED");
  });

  test("control: a finding the reviewer did not mark an existence claim still blocks, with no vote read", () => {
    const r = read(finding({ [f.existenceClaim]: false }), readerOf(HEAD_TEXT, BASE_TEXT), [false, false, false]);
    expect(r.identifierDemotedReported).toEqual([]);
    expect(r.identifierDemotions![0].existenceClaim).toBe(false);
    expect(r.identifierDemotions![0].verifier).toBeUndefined();
    expect(r.outcome).toBe("BLOCKED");
  });

  test("limit, stated as an assertion: while the quotation is still in the head's docblock the name is present, and the finding blocks", () => {
    const quoting = ["// was: TRIGGER_NAME.match(/^\\s*on:/)", ...HEAD_TEXT];
    const r = read(finding(), readerOf(quoting, BASE_TEXT), [false, false, false]);
    expect(r.identifierDemotedReported).toEqual([]);
    expect(r.identifierAbsentReported).toEqual([]);
    expect(r.outcome).toBe("BLOCKED");
  });
});
