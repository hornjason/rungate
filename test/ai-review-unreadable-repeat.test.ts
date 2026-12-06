import { describe, expect, test } from "bun:test";

import {
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_VERDICT_KEY,
} from "../lib/scaffold/ai-review-step";
import {
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_SEVERITIES,
  readAiReviewFindings,
  unreadableReviewerPath,
  type AiReviewSuppressionGate,
} from "../lib/scaffold/ai-review-findings";

/**
 * #3887 part 2 (CRC-N4 keeps the re-report, only whether it blocks changes): a
 * blocking finding that repeats an earlier round's, about a file the reviewer
 * cannot read (a workflow file), is reported as UNREADABLE with its path and
 * does not block. Every row that must still block is the control that shows the
 * demotion is not a reader that demotes everything.
 */

const BLOCKING = Object.keys(AI_REVIEW_SEVERITIES).find(s => AI_REVIEW_SEVERITIES[s])!;
const WORKFLOW = ".github/workflows/ai-review.yml";

function finding(file: string): Record<string, unknown> {
  const f = AI_REVIEW_FINDING_FIELDS;
  return {
    [f.severity]: BLOCKING,
    [f.file]: file,
    [f.line]: 12,
    [f.summary]: "the cut-list is not paginated",
    [f.failureScenario]: "a list past one page is read as the whole list",
  };
}

const payload = (file: string) =>
  JSON.stringify({ [AI_REVIEW_VERDICT_KEY]: "BLOCK", [AI_REVIEW_FINDINGS_KEY]: [finding(file)] });

const repeating: AiReviewSuppressionGate = c => ({ repeat: c.map(() => "an earlier round raised it"), unmeasured: null });
const fresh: AiReviewSuppressionGate = c => ({ repeat: c.map(() => null), unmeasured: null });

describe("#3887: a repeat blocking finding about a file the reviewer cannot read", () => {
  test("a repeat on a workflow file is reported, named UNREADABLE with its path, and does not block", () => {
    const r = readAiReviewFindings(payload(WORKFLOW), undefined, repeating);
    expect(r.blocked).toBe(false);
    expect(r.outcome).toBe("CLEAN");
    expect(r.reported).toHaveLength(1);
    expect(r.detail.join("\n")).toContain(`UNREADABLE ${WORKFLOW}`);
  });

  test("control: the same finding, when the gate says it is new, blocks", () => {
    const r = readAiReviewFindings(payload(WORKFLOW), undefined, fresh);
    expect(r.blocked).toBe(true);
    expect(r.outcome).toBe("BLOCKED");
  });

  test("control: with no gate, or an unmeasured or throwing one, it blocks", () => {
    expect(readAiReviewFindings(payload(WORKFLOW)).blocked).toBe(true);
    const unmeasured: AiReviewSuppressionGate = c => ({ repeat: c.map(() => "x"), unmeasured: "no threads" });
    expect(readAiReviewFindings(payload(WORKFLOW), undefined, unmeasured).blocked).toBe(true);
    const throws: AiReviewSuppressionGate = () => {
      throw new Error("boom");
    };
    expect(readAiReviewFindings(payload(WORKFLOW), undefined, throws).blocked).toBe(true);
    const misaligned: AiReviewSuppressionGate = () => ({ repeat: [], unmeasured: null });
    expect(readAiReviewFindings(payload(WORKFLOW), undefined, misaligned).blocked).toBe(true);
  });

  test("control: a repeat on a file the reviewer CAN read still blocks (CRC-N4: re-reported until fixed)", () => {
    const r = readAiReviewFindings(payload("lib/scaffold/ai-review-step.ts"), undefined, repeating);
    expect(r.blocked).toBe(true);
    expect(r.detail.join("\n")).not.toContain("UNREADABLE");
  });

  test("the path predicate reads the normalised path, not the spelling", () => {
    expect(unreadableReviewerPath(finding(`./${WORKFLOW}`))).toBe(WORKFLOW);
    expect(unreadableReviewerPath(finding("docs/.github/workflows/x.yml"))).toBeNull();
    expect(unreadableReviewerPath(finding(".github/CODEOWNERS"))).toBeNull();
  });
});
