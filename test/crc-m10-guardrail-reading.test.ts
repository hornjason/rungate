/**
 * CRC-M10: Revert and incident rates are the guardrail.
 *
 * The criterion's promotion condition (specs/CODE-REVIEW-CONVERGENCE-SPEC.md,
 * the CRC-M10 remainder note) is "at least one case a person confirmed, then a
 * reading of `main` through `guardrail-rates` with both windows, both rates and
 * the commands printed". Case 2991 is confirmed (CRC-M1, #4087), and the
 * reading below was taken on 2026-12-21 with both windows and both rates
 * MEASURED. It is a FROZEN record: it pins a commit and a window, and never
 * reads `main`'s default window, so it reads the same after case 2991 leaves
 * the window on 2026-12-31.
 *
 * What this reads. Always: the record is consistent with itself (each rate has
 * merges and events on both sides, and the verdict is the one `readGuardrail`'s
 * own rule gives for the four rates), and the spec's CRC-M10 note names the
 * commit, both windows, the four counts, the verdict and the command. When
 * READING.sha is in the checkout and the clone is not shallow (otherwise those
 * cases skip, naming why): `readGuardrail` at that commit and window reproduces
 * every count and the verdict, and two mutants, each one change away from that
 * replay, read UNMEASURED.
 *
 * What it does not show: that the rates are low or high, or that anything
 * refuses a merge on a rise. The reading is not a gate here.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";
import { readGuardrail, trendOf, type GuardrailReading, type GuardrailWindow } from "../lib/guardrail-rates";

const ROOT = join(import.meta.dir, "..");
const SPEC = join(ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md");

/** One reading of `main` through `guardrail-rates`, taken 2026-12-21 at 5b613df90. */
export const READING = {
  sha: "5b613df9067502370fb8446a4c9873d5273831f5",
  previous: { since: "2026-10-22T08:35:00Z", until: "2026-11-21T08:34:59Z" },
  current: { since: "2026-11-21T08:35:00Z", until: "2026-12-21T08:35:00Z" },
  revert: { previous: { merges: 809, events: 0 }, current: { merges: 1160, events: 0 } },
  incident: { previous: { merges: 809, events: 0 }, current: { merges: 1160, events: 1 } },
  verdict: "TRIPPED",
  command:
    "bun scripts/guardrail-rates.ts --ref 5b613df9067502370fb8446a4c9873d5273831f5 --since 2026-11-21T08:35:00Z --until 2026-12-21T08:35:00Z --json",
} as const;

const git = (args: string[]) => spawnSync("git", args, { cwd: ROOT, encoding: "utf-8" });
const SHALLOW = git(["rev-parse", "--is-shallow-repository"]).stdout.trim() !== "false";
const HAS_COMMIT = git(["cat-file", "-e", `${READING.sha}^{commit}`]).status === 0;
const REPLAYABLE = HAS_COMMIT && !SHALLOW;

/** The window to read at READING.sha, from the record's own current edges. */
const windowOf = (since: string): GuardrailWindow => ({ ref: READING.sha, since, until: READING.current.until });
const replay = (since: string = READING.current.since, deps: Parameters<typeof readGuardrail>[2] = {}) =>
  readGuardrail(ROOT, windowOf(since), deps);

/** The verdict `readGuardrail`'s own rule gives for four rates. */
export function verdictOf(rates: { revert: [number | null, number | null]; incident: [number | null, number | null] }): string {
  const trends = [trendOf(...rates.revert), trendOf(...rates.incident)];
  return trends.includes("ROSE") ? "TRIPPED" : trends.every(t => t === "HELD" || t === "FELL") ? "HELD" : "UNMEASURED";
}
const rateOf = (s: { merges: number; events: number }) => s.events / s.merges;

/** The spec's remainder bullet for CRC-M10, which is where its reading is recorded. */
function specNote(): string {
  const line = readFileSync(SPEC, "utf-8")
    .split("\n")
    .find(l => /^- .*\*\*CRC-M10\*\*/.test(l));
  if (!line) throw new Error("the remainder note for CRC-M10 was not found in the spec");
  return line;
}

describe("CRC-M10: revert and incident rates are the guardrail", () => {
  test("CRC-M10: the record is consistent: merges and events on both sides, and the verdict its rates give", () => {
    for (const rate of [READING.revert, READING.incident]) {
      for (const side of [rate.previous, rate.current]) {
        expect(side.merges).toBeGreaterThan(0);
        expect(Number.isInteger(side.events) && side.events >= 0).toBe(true);
      }
    }
    // The current window is the one ending where the record says, and the previous one ends a second before it starts.
    expect(Date.parse(READING.previous.until) + 1000).toBe(Date.parse(READING.current.since));
    expect(
      verdictOf({
        revert: [rateOf(READING.revert.previous), rateOf(READING.revert.current)],
        incident: [rateOf(READING.incident.previous), rateOf(READING.incident.current)],
      }),
    ).toBe(READING.verdict);
    // Negative control for the rule: the same record with the incident half unmeasured is not TRIPPED.
    expect(verdictOf({ revert: [0, 0], incident: [null, 0.1] })).not.toBe("TRIPPED");
  });

  test("CRC-M10: the spec's CRC-M10 note records the commit, both windows, the four counts, the verdict and the command", () => {
    const note = specNote();
    const { sha, previous, current, revert, incident, verdict, command } = READING;
    for (const needle of [
      sha,
      previous.since,
      previous.until,
      current.since,
      current.until,
      `${revert.previous.events}/${revert.previous.merges}`,
      `${revert.current.events}/${revert.current.merges}`,
      `${incident.previous.events}/${incident.previous.merges}`,
      `${incident.current.events}/${incident.current.merges}`,
      verdict,
      command,
    ]) {
      expect(note, `the note must record ${needle}`).toContain(needle);
    }
  });

  test.skipIf(!REPLAYABLE)(
    "CRC-M10: guardrail-rates at the recorded commit and window reproduces every count and the verdict",
    () => {
      const r: GuardrailReading = replay();
      expect(r.sha).toBe(READING.sha);
      expect(r.previous).toEqual(READING.previous);
      expect(r.current).toEqual(READING.current);
      expect(r.unmeasuredReasons).toEqual([]);
      expect(r.verdict).toBe(READING.verdict);
      for (const [name, got, want] of [
        ["revert", r.revert, READING.revert],
        ["incident", r.incident, READING.incident],
      ] as const) {
        expect(got.previous.reading, `${name} previous`).toBe("MEASURED");
        expect(got.current.reading, `${name} current`).toBe("MEASURED");
        expect(got.previous.merges).toBe(want.previous.merges);
        expect(got.current.merges).toBe(want.current.merges);
      }
      expect(r.revert.previous.reverts.length).toBe(READING.revert.previous.events);
      expect(r.revert.current.reverts.length).toBe(READING.revert.current.events);
      expect(r.incident.previous.incidents.length).toBe(READING.incident.previous.events);
      expect(r.incident.current.incidents.length).toBe(READING.incident.current.events);
      expect(r.revert.trend).toBe("HELD");
      expect(r.incident.trend).toBe("ROSE");
    },
  );

  // Each mutant differs from the replay above by one thing, and must read UNMEASURED: if it
  // stayed MEASURED, the replay's two MEASURED rates would prove nothing about the condition.
  test.skipIf(!REPLAYABLE)("CRC-M10: mutant, the same replay with the case row unconfirmed reads UNMEASURED", () => {
    const real = replay();
    const row = real.incident.current.incidents[0];
    expect(row, "the replay must hold the confirmed row the mutant unconfirms").toBeDefined();
    const unconfirmed = { ...row, confirmedBy: null };
    const mutant = replay(READING.current.since, {
      cases: { reading: "MEASURED", rows: [unconfirmed], confirmed: [] },
    });
    expect(mutant.verdict).toBe("UNMEASURED");
    expect(mutant.incident.current.reading).toBe("UNMEASURED");
    expect(mutant.incident.current.unmeasuredReasons.join("\n")).toContain("UNCONFIRMED_IN_WINDOW");
  });

  test.skipIf(!REPLAYABLE)(
    "CRC-M10: mutant, the same replay with the previous window holding 7f5df1608 reads UNMEASURED",
    () => {
      // 7f5df1608 (2026-10-22T08:31:26Z) is a merge whose subject names no pull request. A `since`
      // ten days earlier makes the previous window (the same length, before it) hold it.
      const mutant = replay("2026-11-11T08:35:00Z");
      expect(mutant.verdict).toBe("UNMEASURED");
      expect(mutant.incident.previous.reading).toBe("UNMEASURED");
      expect(mutant.incident.previous.unnumbered).toBeGreaterThan(0);
      expect(mutant.incident.previous.unmeasuredReasons.join("\n")).toContain("UNPLACED_BESIDE_UNNUMBERED");
    },
  );
});
