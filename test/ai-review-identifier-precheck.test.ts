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
 * records the finding when none of them occurs there and does not demote it:
 * the head alone cannot tell removed code from invented (#3446, rounds 1-2).
 *
 * The fixture is #1614's final round, the case N6 is about: a blocking finding naming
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

describe("CRC-B4 pre-check: a finding whose cited identifier is absent at the head is recorded, not demoted", () => {
  test("witness: TRIGGER_NAME has 0 occurrences, so the finding is recorded with its evidence, and still blocks (review rounds 1-2)", () => {
    const r = readAiReviewFindings(payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]), undefined as never, null, head);
    expect(r.outcome).toBe("BLOCKED");
    expect(r.blockingReported).toHaveLength(1);
    expect(r.reported).toHaveLength(1);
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

  test("removed, renamed or omitted code cites its absent name by design: it blocks whatever the wording", () => {
    for (const summary of [
      "the export route no longer enforces the admin role check",
      "verifyToken compares nothing against the clock, so expired tokens authenticate",
      "the new route is not wrapped by requireAuth",
      "the diff removes the call to validateToken",
    ]) {
      const r = readAiReviewFindings(
        payload([finding({ [f.summary]: summary, [f.citedIdentifiers]: ["requireRole", "validateToken"] })]),
        undefined as never, null, head,
      );
      expect(r.outcome, summary).toBe("BLOCKED");
      expect(r.blockingReported, summary).toHaveLength(1);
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
    expect(r.identifierAbsentReported, "a present name means the finding is not recorded as absent").toEqual([]);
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

describe("CRC-B4 pre-check: the scope line counts the reading", () => {
  test("the line names how many findings the pre-check recorded", async () => {
    const { aiReviewScopeLine } = await import("../lib/scaffold/ai-review-findings");
    const r = readAiReviewFindings(payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]), undefined as never, null, head);
    expect(aiReviewScopeLine(r)).toContain("cited identifiers absent at the head (recorded, still blocking): 1");
  });
});
