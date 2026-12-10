/**
 * ai-review-waiver.ts — when `ai-review-override` may waive a BLOCKED read (#4187).
 *
 * The label has always waived an UNREAD review (no payload, or the action did
 * not complete). It has never waived a finding, and
 * `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` records that as a property. Jason's
 * rule of 2026-12-09 ("yes on the waiver rule", rungate #4121) adds one narrow
 * route: a reviewer that moves the goalposts, a different blocking finding on
 * the same function round after round, may be waived by the repository owner
 * once every remaining finding has a successor issue.
 *
 * THIS PULL REQUEST LANDS THE ROUTE FAIL-CLOSED. The generated job calls
 * `scripts/ai-review-waiver.ts`, which calls `decideWaiver` here, and
 * `decideWaiver` always refuses. The matching logic (the function a line sits
 * in, a successor for each finding, which findings may be waived, the key a
 * repeat is recognised by) was removed from this change on the Decisions
 * ruling of 2026-12-10 (rule 5 of AGENTS.md; rounds 4 and 5 each found a new
 * defect in it): it is rebuilt in one design as the successor issue listed
 * under `## Follow-ups` of pull request #4190. Until it ships the waiver rule
 * of 2026-12-09 is not live, which is what that rule's own text says ("Live
 * once the ai-review change ships").
 *
 * No I/O, no input: a refusal that reads nothing cannot misread anything.
 */

/** The visible opening text that makes a pull request comment a waiver record (not an HTML comment: search may not index one; helm note, #4187). */
export const AI_REVIEW_WAIVER_MARKER = "ai-review waiver:";

/** The condition a refusal names; `unmeasured` is a fact that could not be read. */
export type WaiverCondition = "a" | "b" | "c" | "d" | "e" | "unmeasured";

export type WaiverDecision =
  | { waive: true; summary: string }
  | { waive: false; failed: WaiverCondition; reason: string };

/** Why every read is refused today. */
export const AI_REVIEW_WAIVER_NOT_SHIPPED =
  "the waiver's decision logic is not shipped yet: it is rebuilt in one design as the successor issue listed under Follow-ups of pull request #4190, and until then no blocked read is waived";

/** The decision: always a refusal, naming condition a (nothing was matched, so nothing is established). */
export function decideWaiver(): WaiverDecision {
  return { waive: false, failed: "a", reason: AI_REVIEW_WAIVER_NOT_SHIPPED };
}
