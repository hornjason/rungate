/**
 * A circuit breaker on approval: when the revert rate or the incident rate
 * rose, the people a change needs go up, and never down (CRC-F5, #3142).
 *
 * ## What it reads and what it does
 *
 * It reads one `GuardrailReading` (`./guardrail-rates`, #3231), which already
 * compares each rate over a window with the window of the same length before
 * it, and one `RiskReading` (`./risk-tier`). It returns the risk reading with
 * `humansRequired` raised to the breaker's floor. It never lowers a count, so
 * a HIGH change keeps its two people whatever the rates say, and a reading
 * with no tier (`null`, UNMEASURED) stays that way.
 *
 * ## The threshold, and the reading it comes from
 *
 * The threshold is the guardrail's own: a measured rate that ROSE. One rate
 * rising opens the breaker with a floor of one person; both rising, two.
 * It is not a tuned number, because the only reading there is cannot supply
 * one: on 2026-11-30 at fa997275b, over the 30 days to that date, reverts
 * were 0/787 against 0/958 in the 30 days before (HELD), and the incident
 * half read UNMEASURED because the case set holds no confirmed row
 * (CRC-M10, `rungate guardrail-rates`). A rate of zero in both windows says
 * nothing about how large a rise is worth acting on. "Any rise" is the one
 * threshold that needs no invented magnitude. Once the case set holds
 * confirmed rows, the first reading with a rise is the data to derive a
 * margin from, and changing it is an edit to this file, not a new mechanism.
 *
 * ## UNMEASURED does not tighten
 *
 * A breaker that tightened on UNMEASURED would be open for as long as the
 * incident half reads UNMEASURED, which is today, so it would carry no
 * information. UNMEASURED is reported as its own state, never CLOSED, so a
 * reader sees that nothing was read rather than that nothing rose. A rise on
 * one rate opens the breaker even when the other is UNMEASURED, since a
 * measured rise is a rise.
 *
 * ## Not wired
 *
 * This is the decision, as a pure function. Nothing calls it from a live
 * approval path: `classifyChange` has no caller outside `lib/` and `test/`
 * either, so tightening an approval that nothing yet enforces would change no
 * merge. Wiring both into a gate is a gate change, and a gate change needs an
 * ADR (`lib/guardrail-rates.ts`).
 */
import type { GuardrailReading } from "./guardrail-rates";
import { RISK_TIERS, type RiskReading } from "./risk-tier";

/** People required while exactly one measured rate has risen. */
export const BREAKER_FLOOR_ONE_RATE_ROSE = 1;
/** People required while both measured rates have risen. */
export const BREAKER_FLOOR_BOTH_RATES_ROSE = 2;

export type BreakerState = "CLOSED" | "OPEN" | "UNMEASURED";
export type TrippedRate = "revert" | "incident";

export interface BreakerReading {
  state: BreakerState;
  /** The fewest people any change needs while the breaker reads this. 0 raises nothing. */
  humansFloor: 0 | 1 | 2;
  /** The rates whose trend was ROSE. */
  tripped: TrippedRate[];
  reasons: string[];
  /** The commit and windows the guardrail reading was taken at. */
  basis: {
    sha: string | null;
    previous: { since: string; until: string };
    current: { since: string; until: string };
  };
}

export function readBreaker(guardrail: GuardrailReading): BreakerReading {
  const tripped: TrippedRate[] = [];
  if (guardrail.revert.trend === "ROSE") tripped.push("revert");
  if (guardrail.incident.trend === "ROSE") tripped.push("incident");

  const basis = { sha: guardrail.sha, previous: guardrail.previous, current: guardrail.current };

  if (tripped.length > 0) {
    const humansFloor = tripped.length === 2 ? BREAKER_FLOOR_BOTH_RATES_ROSE : BREAKER_FLOOR_ONE_RATE_ROSE;
    return {
      state: "OPEN",
      humansFloor,
      tripped,
      reasons: [`${tripped.join(" and ")} rate rose against the window before it`],
      basis,
    };
  }

  const unread: string[] = [];
  if (guardrail.revert.trend === "UNMEASURED") unread.push("revert");
  if (guardrail.incident.trend === "UNMEASURED") unread.push("incident");
  if (unread.length > 0 || guardrail.verdict !== "HELD") {
    return {
      state: "UNMEASURED",
      humansFloor: 0,
      tripped,
      reasons: [
        `${unread.length > 0 ? unread.join(" and ") + " rate" : "guardrail"} UNMEASURED: ` +
          "nothing rose that could be read, and nothing is tightened on a rate nobody read",
        ...guardrail.unmeasuredReasons,
      ],
      basis,
    };
  }

  return { state: "CLOSED", humansFloor: 0, tripped, reasons: ["neither rate rose"], basis };
}

/** The reading with `humansRequired` raised to the breaker's floor. Never lowered. */
export function tightenApproval(reading: RiskReading, breaker: BreakerReading): RiskReading {
  if (reading.humansRequired === null || breaker.humansFloor <= reading.humansRequired) return reading;
  return {
    ...reading,
    humansRequired: breaker.humansFloor,
    // The LOW sentence says to arm auto-merge; with a person now required it
    // would contradict the count (as classifyAt leaves it out for the same case).
    detail: [
      ...reading.detail.map((line) => line.replace(` ${RISK_TIERS.low.meaning}`, "")),
      `The circuit breaker is OPEN (${breaker.tripped.join(" and ")} rate rose): ` +
        `${breaker.humansFloor} person(s) required, up from ${reading.humansRequired}.`,
    ],
  };
}
