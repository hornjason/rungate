/**
 * Covers CRC-N2 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md), #4544.
 *
 * CRC-N2 asks for diff-only re-review after the first few passes. The helm's
 * bar for calling it ticked (#4544, 2026-12-21): at least 20 fully CONFINED
 * diff rounds over at least 10 pull requests, on a pin carrying #4406, with
 * WIDENED and UNMEASURED reported beside it. `diffRoundBar` decides it.
 */
import { describe, expect, test } from "bun:test";

import {
  diffRoundBar,
  MIN_CONFINED_PRS,
  MIN_CONFINED_ROUNDS,
  PIN_FLOOR,
  type LedgerRound,
} from "../lib/diff-round-bar.ts";

const run = (outcome: string) => ({ outcome });

function round(pr: number, n: number, over: Partial<LedgerRound> = {}): LedgerRound {
  return {
    pr,
    round: n,
    version: "0.8.64",
    review_scope: "diff",
    scope_reads: [run("CONFINED"), run("CONFINED"), run("CONFINED")],
    ...over,
  };
}

/** `rounds` fully CONFINED rounds spread over `prs` pull requests. */
function confinedRounds(rounds: number, prs: number): LedgerRound[] {
  return Array.from({ length: rounds }, (_, i) => round(1000 + (i % prs), 3 + Math.floor(i / prs)));
}

describe("CRC-N2: diff-only re-review is a rate once the bar is met, and not before", () => {
  test("the bar is the helm's: 20 rounds over 10 pull requests", () => {
    expect(MIN_CONFINED_ROUNDS).toBe(20);
    expect(MIN_CONFINED_PRS).toBe(10);
    expect(PIN_FLOOR).toBe("0.8.64");
  });

  test("20 fully CONFINED rounds over 10 pull requests meets the bar", () => {
    const r = diffRoundBar(confinedRounds(20, 10));
    expect(r).toMatchObject({ rounds: 20, prs: 10, fullyConfinedRounds: 20, fullyConfinedPrs: 10, met: true });
  });

  test("19 rounds over 10 pull requests does not meet it", () => {
    const r = diffRoundBar(confinedRounds(19, 10));
    expect(r.fullyConfinedRounds).toBe(19);
    expect(r.met).toBe(false);
  });

  test("20 rounds over 9 pull requests does not meet it: one busy pull request is not a spread", () => {
    const r = diffRoundBar(confinedRounds(20, 9));
    expect(r.fullyConfinedRounds).toBe(20);
    expect(r.fullyConfinedPrs).toBe(9);
    expect(r.met).toBe(false);
  });

  test("a round with one WIDENED or UNMEASURED run is counted beside the bar and is not fully CONFINED", () => {
    const rows = [
      round(1, 3, { scope_reads: [run("CONFINED"), run("WIDENED"), run("CONFINED")] }),
      round(2, 3, { scope_reads: [run("CONFINED"), run("UNMEASURED"), run("UNMEASURED")] }),
      round(3, 3),
    ];
    expect(diffRoundBar(rows)).toMatchObject({
      rounds: 3,
      scopeRuns: 9,
      confined: 6,
      widened: 1,
      unmeasured: 2,
      fullyConfinedRounds: 1,
      fullyConfinedPrs: 1,
    });
  });

  test("a pin below 0.8.64 is not counted, and a release candidate of 0.8.64 is", () => {
    const rows = [
      round(1, 3, { version: "0.8.63" }),
      round(2, 3, { version: "0.8.63-rc.3" }),
      round(3, 3, { version: "0.8.64-rc.1" }),
      round(4, 3, { version: "7.7.73" }),
      round(5, 3, { version: null }),
      round(6, 3, { version: "not-a-version" }),
    ];
    expect(diffRoundBar(rows)).toMatchObject({ rounds: 2, prs: 2 });
  });

  test("only the first entry per (pr, round) counts, so a re-run is not a second round", () => {
    const rows = [round(1, 3), round(1, 3, { scope_reads: [run("WIDENED")] }), round(1, 4)];
    expect(diffRoundBar(rows)).toMatchObject({ rounds: 2, widened: 0, fullyConfinedRounds: 2 });
  });

  test("a first entry that does not qualify does not hide a later one that does", () => {
    const rows = [
      round(1, 3, { version: "0.8.63" }),
      round(1, 3),
      round(2, 3, { scope_reads: null }),
      round(2, 3),
      round(3, 3, { review_scope: "full" }),
      round(3, 3),
    ];
    expect(diffRoundBar(rows)).toMatchObject({ rounds: 3, prs: 3, fullyConfinedRounds: 3 });
  });

  test("a full-scope round, and a diff round whose reads were not kept, are not diff rounds read", () => {
    const rows = [
      round(1, 3, { review_scope: "full" }),
      round(2, 3, { review_scope: null }),
      round(3, 3, { scope_reads: null }),
      round(4, 3, { scope_reads: [] }),
    ];
    expect(diffRoundBar(rows)).toMatchObject({ rounds: 0, fullyConfinedRounds: 0, met: false });
  });

  test("an empty ledger does not meet the bar", () => {
    expect(diffRoundBar([])).toMatchObject({ rounds: 0, met: false });
  });
});
