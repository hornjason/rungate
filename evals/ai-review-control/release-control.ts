/**
 * release-control.ts — the verdict a release candidate's `ai-review-control`
 * check run is published from (#5264, Part B of #5258).
 *
 * The review-tooling fast path (#5256) reads a check run named
 * `ai-review-control` on the candidate sha. ADR-036's guarantee for CRC-F2 is
 * that it reads `success` only on a control that passed: the planted case read
 * `DETECTED` and the clean case read `QUIET`. Every other reading is a
 * `failure` and a non-zero exit: `MISSED`, `FIRED`, `UNMEASURED`, an absent or
 * empty payload, an outcome that is not a string. There is no third answer, so
 * a timeout or a reviewer that never ran cannot publish `success`.
 *
 * No relative imports on purpose: `test/release-control-check.test.ts` loads a
 * copy of this file from a scratch directory with the exit constant set to 0,
 * and a copy that died on module resolution would read as a refusal.
 */

/** Every refusal exits with this, and with nothing else. */
export const RELEASE_CONTROL_REFUSED = 1;

/** The fixed subject pair a candidate is measured on (the README's banked DETECTED/QUIET pair). */
export const RELEASE_CONTROL_PLANTED_ID = "stale-doc-line/planted";
export const RELEASE_CONTROL_CLEAN_ID = "stale-doc-line/clean";

/** What the verdict reads of a reading: its outcome and whether `score` would pass it. */
export interface ReleaseControlOutcomeReading {
  outcome?: unknown;
  /** `readReviewControl`'s own verdict, which also refuses a planted DETECTED whose remedy is PRESERVES or UNMEASURED. */
  passed?: unknown;
}

export type ReleaseControlConclusion = "success" | "failure";

export interface ReleaseControlVerdict {
  conclusion: ReleaseControlConclusion;
  /** `ai-review-control: <conclusion> recall=<n/m> quiet=<n/m>` */
  line: string;
  /** 0 only on `success`; otherwise RELEASE_CONTROL_REFUSED. */
  exit: number;
}

function outcomeOf(r: ReleaseControlOutcomeReading | null | undefined): string | null {
  if (r === null || r === undefined || typeof r !== "object") return null;
  // Fail closed: a reading `score` refuses (passed is not true) is no hit, so a
  // release check never publishes success on a reading the repo's own score exits 1 on.
  if (r.passed !== true) return null;
  return typeof r.outcome === "string" ? r.outcome : null;
}

/**
 * recall is the planted case's `DETECTED` over the one planted case, quiet is
 * the clean case's `QUIET` over the one clean case. A case that was not read
 * counts as not held, against a denominator of 1, so the line never says
 * `0/0`.
 */
export function releaseControlVerdict(
  planted: ReleaseControlOutcomeReading | null | undefined,
  clean: ReleaseControlOutcomeReading | null | undefined,
): ReleaseControlVerdict {
  const recall = outcomeOf(planted) === "DETECTED" ? 1 : 0;
  const quiet = outcomeOf(clean) === "QUIET" ? 1 : 0;
  const ok = recall === 1 && quiet === 1;
  const conclusion: ReleaseControlConclusion = ok ? "success" : "failure";
  return {
    conclusion,
    line: `ai-review-control: ${conclusion} recall=${recall}/1 quiet=${quiet}/1`,
    exit: ok ? 0 : RELEASE_CONTROL_REFUSED,
  };
}
