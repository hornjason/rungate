/**
 * CRC-N2's bar: when does a reading of diff-only re-review count as a rate?
 *
 * Covers CRC-N2 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md), #4544.
 *
 * CRC-N2 asks for **diff-only re-review** after the first few passes. The
 * narrowing is live (#1600) and the reader that sorts a diff round's reads
 * into CONFINED / WIDENED / UNMEASURED is `scopeReadsReading`
 * (`lib/review-execution-reading.ts`). What was missing for a tick was a bar
 * for how many confined rounds make a reading: one fully CONFINED round on a
 * pin that carries #4406 is an instance, not a rate (#4544, 2026-12-14).
 *
 * The helm set the bar on 2026-12-21 (#4544, coord-steward-167): **at least 20
 * fully CONFINED diff rounds over at least 10 pull requests, on a pin carrying
 * #4406**, with the WIDENED and UNMEASURED counts reported beside it and never
 * left out. #4406 first shipped in 0.8.64-rc.0, so the pin floor is 0.8.64
 * (`compareVersions` ignores the prerelease suffix, which is the reading the
 * helm's table took).
 *
 * This module is the one place that bar is decided, so the test that claims
 * CRC-N2 and a person retaking the reading hold the same arithmetic.
 */

import { compareVersions } from "./published-artifact.ts";

/** The first release that carries #4406, the change that counts an errored UNKNOWN_TOOL call as refused. */
export const PIN_FLOOR = "0.8.64";
/** Fully CONFINED diff rounds the bar asks for. */
export const MIN_CONFINED_ROUNDS = 20;
/** Distinct pull requests those rounds must be spread over. */
export const MIN_CONFINED_PRS = 10;

/** The part of a ledger entry (`rungate:ai-review-ledger`) this reads. */
export type LedgerRound = {
  pr: number;
  round: number;
  version: string | null;
  review_scope: string | null;
  scope_reads: Array<{ outcome: string }> | null;
};

export type DiffRoundBarReading = {
  /** Diff rounds on a pin at or above `PIN_FLOOR`, first entry per (pr, round), with scope reads. */
  rounds: number;
  prs: number;
  scopeRuns: number;
  confined: number;
  widened: number;
  unmeasured: number;
  /** Rounds whose every scope run is CONFINED. */
  fullyConfinedRounds: number;
  /** Distinct pull requests with at least one fully CONFINED round. */
  fullyConfinedPrs: number;
  met: boolean;
};

/**
 * Read the bar over ledger entries, in the order a ledger lists them. Only the
 * first entry per `(pr, round)` that is a diff round read on a pin carrying
 * #4406 counts: a re-run of the same round is the same round. An entry with an
 * empty or absent `scope_reads` was not read and is skipped, so a later entry
 * for that round can count; a pin that cannot be ordered is not assumed to
 * carry #4406.
 */
export function diffRoundBar(entries: LedgerRound[]): DiffRoundBarReading {
  const seen = new Set<string>();
  const prs = new Set<number>();
  const confinedPrs = new Set<number>();
  let rounds = 0;
  let scopeRuns = 0;
  let confined = 0;
  let widened = 0;
  let unmeasured = 0;
  let fully = 0;
  for (const e of entries) {
    const key = `${e.pr}#${e.round}`;
    if (seen.has(key)) continue;
    if (e.review_scope !== "diff") continue;
    if (!Array.isArray(e.scope_reads) || e.scope_reads.length === 0) continue;
    if (e.version === null || (compareVersions(e.version, PIN_FLOOR) ?? -1) < 0) continue;
    seen.add(key);
    rounds++;
    prs.add(e.pr);
    let allConfined = true;
    for (const run of e.scope_reads) {
      scopeRuns++;
      if (run.outcome === "CONFINED") confined++;
      else {
        allConfined = false;
        if (run.outcome === "WIDENED") widened++;
        else unmeasured++;
      }
    }
    if (allConfined) {
      fully++;
      confinedPrs.add(e.pr);
    }
  }
  return {
    rounds,
    prs: prs.size,
    scopeRuns,
    confined,
    widened,
    unmeasured,
    fullyConfinedRounds: fully,
    fullyConfinedPrs: confinedPrs.size,
    met: fully >= MIN_CONFINED_ROUNDS && confinedPrs.size >= MIN_CONFINED_PRS,
  };
}
