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
 * The threshold is the guardrail's own, a measured rate that ROSE, less a
 * margin of `BREAKER_RISE_MARGIN_EVENTS` events (ADR-049 decision 6, #5101).
 * One rate rising past the margin opens the breaker with a floor of one
 * person; both, two. Until 2026-12-21 the threshold was "any rise", because
 * the only reading then (2026-11-30, reverts 0/787 against 0/958, incidents
 * UNMEASURED) could not supply a margin. The first reading with a rise did:
 * on 2026-12-21 one already-fixed incident moved the incident rate from
 * 0/809 to 1/1161 and held every merge for it. A rise is measured in events:
 * the current window's events less what the previous window's rate predicts
 * for the current window's merges. One event or fewer is inside the margin
 * and reads CLOSED, with a reason that says so; two or more opens it. A rise
 * whose counts were not read gets no margin and opens it, as before.
 *
 * ## UNMEASURED does not tighten
 *
 * A breaker that tightened on UNMEASURED would be open for as long as the
 * incident half reads UNMEASURED, which is today, so it would carry no
 * information. UNMEASURED is reported as its own state, never CLOSED, so a
 * reader sees that nothing was read rather than that nothing rose. A rise past
 * the margin on one rate opens the breaker even when the other is UNMEASURED,
 * since a measured rise is a rise; a rise inside the margin beside an
 * UNMEASURED rate reads UNMEASURED.
 *
 * ## Not wired
 *
 * This is the decision, as a pure function. It is read where a merge is pinned:
 * `lib/approval-floor.ts` calls `readBreaker`, and `scripts/verify-merge-ref.ts`
 * refuses a merge on BREAKER_OPEN (ADR-049). `classifyChange` has no caller
 * outside `lib/` and `test/`. A further gate is a gate change, and a gate
 * change needs an ADR (`lib/guardrail-rates.ts`).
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

/**
 * How many events a rise may carry before it opens the breaker (ADR-049
 * decision 6, #5101): the events in the current window beyond what the
 * previous window's rate predicts for the current window's merges. One is a
 * margin; two is a rise. 0/809 to 1/1161 is one event over an expected 0, so
 * it is inside; 0/809 to 2/1161 is two, so it is outside.
 */
export const BREAKER_RISE_MARGIN_EVENTS = 1;

type WindowCounts = { events: number | undefined; merges: number | null | undefined };

/**
 * The events a ROSE trend added beyond the previous window's rate, as an exact
 * fraction `excess / prevMerges` (integers only, so a one-event rise can never
 * read 1.0000000000000002), or `null` when the counts that would say so were
 * not read: a margin nobody can justify from numbers is not granted, so a rise
 * with no counts opens the breaker as it did before the margin.
 */
function riseInEvents(previous: WindowCounts, current: WindowCounts): { excess: number; over: number } | null {
  if (previous.events === undefined || current.events === undefined) return null;
  if (!previous.merges || current.merges == null) return null;
  return { excess: current.events * previous.merges - previous.events * current.merges, over: previous.merges };
}

export function readBreaker(guardrail: GuardrailReading): BreakerReading {
  const tripped: TrippedRate[] = [];
  const withinMargin: string[] = [];
  const counts = (w: { reverts?: unknown[]; incidents?: unknown[]; merges?: number | null } | undefined, key: "reverts" | "incidents"): WindowCounts => ({
    events: w?.[key]?.length,
    merges: w?.merges,
  });
  const halves: Array<[TrippedRate, { trend: string }, WindowCounts, WindowCounts]> = [
    ["revert", guardrail.revert, counts(guardrail.revert.previous, "reverts"), counts(guardrail.revert.current, "reverts")],
    ["incident", guardrail.incident, counts(guardrail.incident.previous, "incidents"), counts(guardrail.incident.current, "incidents")],
  ];
  for (const [name, half, previous, current] of halves) {
    if (half.trend !== "ROSE") continue;
    const rise = riseInEvents(previous, current);
    if (rise !== null && rise.excess <= BREAKER_RISE_MARGIN_EVENTS * rise.over) {
      const shown = Math.round((rise.excess / rise.over) * 100) / 100;
      const text = shown === 0 ? "under 0.01 events" : `${shown} event${shown === 1 ? "" : "s"}`;
      withinMargin.push(
        `${name} rate rose by ${text}, within the margin of ${BREAKER_RISE_MARGIN_EVENTS}`,
      );
    } else {
      tripped.push(name);
    }
  }

  const basis = { sha: guardrail.sha, previous: guardrail.previous, current: guardrail.current };

  if (tripped.length > 0) {
    const humansFloor = tripped.length === 2 ? BREAKER_FLOOR_BOTH_RATES_ROSE : BREAKER_FLOOR_ONE_RATE_ROSE;
    return {
      state: "OPEN",
      humansFloor,
      tripped,
      reasons: [`${tripped.join(" and ")} rate rose against the window before it`, ...withinMargin],
      basis,
    };
  }

  const unread: string[] = [];
  if (guardrail.revert.trend === "UNMEASURED") unread.push("revert");
  if (guardrail.incident.trend === "UNMEASURED") unread.push("incident");
  // The guardrail reads TRIPPED on any ROSE trend; a rise inside the margin is
  // the one way to reach here with that verdict, and it is not unread.
  const verdictUnread = guardrail.verdict === "TRIPPED" ? withinMargin.length === 0 : guardrail.verdict !== "HELD";
  if (unread.length > 0 || verdictUnread) {
    return {
      state: "UNMEASURED",
      humansFloor: 0,
      tripped,
      reasons: [
        `${unread.length > 0 ? unread.join(" and ") + " rate" : "guardrail"} UNMEASURED: ` +
          "no rise past the margin could be read, and nothing is tightened on a rate nobody read",
        ...withinMargin,
        ...guardrail.unmeasuredReasons,
      ],
      basis,
    };
  }

  return {
    state: "CLOSED",
    humansFloor: 0,
    tripped,
    reasons: withinMargin.length > 0 ? withinMargin : ["neither rate rose"],
    basis,
  };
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
