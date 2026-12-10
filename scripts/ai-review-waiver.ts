#!/usr/bin/env bun
/**
 * Decide whether `ai-review-override` may waive a BLOCKED review (#4187).
 *
 * Usage:
 *   bunx rungate ai-review-waiver --repo owner/name --pr <n> --head-sha <sha> \
 *     [--merge-sha <sha>] [--payload <findings.json>] [--actors a,b]
 *
 * FAIL-CLOSED: this lands the CLI the generated job calls, and
 * `decideWaiver` (`lib/ai-review-waiver.ts`) refuses every read until the
 * matching logic is rebuilt (the successor listed under Follow-ups of pull
 * request #4190). The arguments are accepted and not read: no network call is
 * made, so no fact can be misread into a waiver.
 *
 * Exit WAIVER_REFUSED prints one `ai-review-waiver: REFUSE <condition>` line.
 * Exit 0 prints one `ai-review-waiver: WAIVE` line, which the decision cannot
 * reach today. Every refusal routes through the one constant.
 */

import { decideWaiver } from "../lib/ai-review-waiver";

/** The one exit code for "the waiver is refused". */
export const WAIVER_REFUSED = 1;

const decision = decideWaiver();
if (!decision.waive) {
  console.log(`ai-review-waiver: REFUSE ${decision.failed}: ${decision.reason}`);
  process.exit(WAIVER_REFUSED);
}
console.log(`ai-review-waiver: WAIVE ${decision.summary}`);
