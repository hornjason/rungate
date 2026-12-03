import { describe, expect, test } from "bun:test";

import {
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_OPTIONAL_FINDING_FIELDS,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_VERDICT_KEY,
  buildReviewPrompt,
} from "../lib/scaffold/ai-review-step";
import {
  absentCitedIdentifiers,
  readAiReviewFindings,
  type CitedLines,
} from "../lib/scaffold/ai-review-findings";

/**
 * Covers CRC-B4 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md): the mechanical
 * pre-check, the half of the deciding side that needs no vote. It reads each
 * identifier a finding cites in the cited file at the reviewed head, and
 * demotes the finding when none of them occurs there (#3446).
 *
 * The fixture is #1614's final round (CRC-N6): a blocking finding naming
 * `TRIGGER_NAME`, which has 0 occurrences at the head.
 */
const f = AI_REVIEW_FINDING_FIELDS;
const BLOCKING = Object.keys(AI_REVIEW_SEVERITIES).filter(s => AI_REVIEW_SEVERITIES[s])[0];
const FILE = "lib/trigger.ts";

const head: CitedLines = file =>
  file === FILE ? ["export const WORKFLOW_NAME = \"ai-review\";", "export function run() { return WORKFLOW_NAME; }"] : null;

function finding(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    [f.severity]: BLOCKING,
    [f.file]: FILE,
    [f.line]: 1,
    [f.summary]: "the trigger name is compared with a regex",
    [f.failureScenario]: "a name containing a dot matches another workflow",
    ...over,
  };
}
const payload = (fs: Record<string, unknown>[]) =>
  JSON.stringify({ [AI_REVIEW_VERDICT_KEY]: "BLOCK", [AI_REVIEW_FINDINGS_KEY]: fs });

describe("CRC-B4 pre-check: a finding whose cited identifier is absent at the head is demoted", () => {
  test("witness: TRIGGER_NAME has 0 occurrences, so the finding is carried, named with its evidence, and does not block", () => {
    const r = readAiReviewFindings(payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]), undefined as never, null, head);
    expect(r.outcome).toBe("CLEAN");
    expect(r.blockingReported).toHaveLength(0);
    expect(r.reported, "demoted, not dropped").toHaveLength(1);
    expect(r.identifierAbsentReported).toHaveLength(1);
    const said = r.detail.join("\n");
    expect(said).toContain("TRIGGER_NAME");
    expect(said).toContain(FILE);
    expect(said).toContain("0 occurrence");
  });

  test("control: an identifier that is present still blocks", () => {
    const r = readAiReviewFindings(payload([finding({ [f.citedIdentifiers]: ["WORKFLOW_NAME"] })]), undefined as never, null, head);
    expect(r.outcome).toBe("BLOCKED");
    expect(r.blockingReported).toHaveLength(1);
    expect(r.identifierAbsentReported).toEqual([]);
  });

  test("an omission finding cites the missing name by design, so it keeps blocking (review round 1)", () => {
    for (const [summary, scenario] of [
      ["the verdict step never calls verifyQuorum, so a BLOCK is never enforced", "a BLOCK passes"],
      ["the diff removes the call to validateToken from this file", "unsigned requests reach the handler"],
      ["no check exists for validateToken before the handler runs", "a request without a token is served"],
    ]) {
      const r = readAiReviewFindings(
        payload([finding({ [f.summary]: summary, [f.failureScenario]: scenario, [f.citedIdentifiers]: ["validateToken", "verifyQuorum"] })]),
        undefined as never, null, head,
      );
      expect(r.outcome, summary).toBe("BLOCKED");
      expect(r.identifierAbsentReported, summary).toEqual([]);
    }
  });

  test("control: a finding that cites no identifier is untouched", () => {
    const r = readAiReviewFindings(payload([finding()]), undefined as never, null, head);
    expect(r.outcome).toBe("BLOCKED");
    expect(r.identifierAbsentReported).toEqual([]);
  });

  test("one present identifier among absent ones keeps the finding blocking: the stage errs toward blocking", () => {
    const r = readAiReviewFindings(
      payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME", "WORKFLOW_NAME"] })]),
      undefined as never,
      null,
      head,
    );
    expect(r.outcome).toBe("BLOCKED");
  });

  test("a head the pre-check cannot read leaves the finding blocking and says UNMEASURED", () => {
    for (const unreadable of [null, (_: string) => null] as (CitedLines | null)[]) {
      const r = readAiReviewFindings(
        payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]),
        undefined as never,
        null,
        unreadable,
      );
      expect(r.outcome).toBe("BLOCKED");
      expect(r.identifierAbsentReported).toEqual([]);
      expect(r.detail.join("\n")).toContain("UNMEASURED");
    }
  });

  test("a non-blocking finding is not subject", () => {
    const advisory = Object.keys(AI_REVIEW_SEVERITIES).find(s => !AI_REVIEW_SEVERITIES[s])!;
    const r = readAiReviewFindings(payload([finding({ [f.severity]: advisory, [f.citedIdentifiers]: ["TRIGGER_NAME"] })]), undefined as never, null, head);
    expect(r.identifierAbsentReported).toEqual([]);
  });
});

describe("CRC-B4 pre-check: the decider reads only what it can use", () => {
  test("malformed identifier lists are UNMEASURED, never absent", () => {
    for (const bad of [[], "TRIGGER_NAME", [1], ["ab"], ["a\nb"], ["x1x", "x2x", "x3x", "x4x", "x5x", "x6x"]]) {
      const v = absentCitedIdentifiers(finding({ [f.citedIdentifiers]: bad }), head);
      expect(v.kind, JSON.stringify(bad)).toBe("unmeasured");
    }
  });
});

describe("CRC-B4 pre-check: the contract carries the field", () => {
  test("it is optional and the prompt asks for it", () => {
    expect(AI_REVIEW_OPTIONAL_FINDING_FIELDS).toContain(f.citedIdentifiers);
    expect(buildReviewPrompt()).toContain(f.citedIdentifiers);
  });
});

describe("CRC-B4 pre-check: the scope line counts the demotion", () => {
  test("the line names how many findings the pre-check demoted", async () => {
    const { aiReviewScopeLine } = await import("../lib/scaffold/ai-review-findings");
    const r = readAiReviewFindings(payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]), undefined as never, null, head);
    expect(aiReviewScopeLine(r)).toContain("cited identifiers absent at the head: 1");
  });
});
