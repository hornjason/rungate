/**
 * Tests the breaker behind the circuit-breaker criterion (specs/CODE-REVIEW-CONVERGENCE-SPEC.md; decision built in #3142, test added in #3469).
 * The criterion (F5) stays UNTICKED (needs: measurement; live reading UNMEASURED).
 * The describe at the end of this file is the test a later tick would name; its name
 * carries no criterion id on purpose, so a bare sync leaves the criterion open.
 * It covers the decision only: Jason dropped the second-reviewer half on
 * 2026-12-07 (#3986), and nothing calls the breaker from a live approval path.
 *
 * The breaker is a pure function of the guardrail reading (`lib/guardrail-rates`)
 * and the risk reading (`lib/risk-tier`). Each test builds a guardrail reading
 * by hand, so the cases cover every verdict, and F5-1 is the baseline row: it
 * shows the instrument can report CLOSED as well as OPEN.
 */
import { describe, expect, test } from "bun:test";
import type { GuardrailReading, RateTrend } from "../lib/guardrail-rates";
import { classifyChange, type RiskReading } from "../lib/risk-tier";
import {
  BREAKER_FLOOR_BOTH_RATES_ROSE,
  BREAKER_FLOOR_ONE_RATE_ROSE,
  type BreakerState,
  readBreaker,
  tightenApproval,
} from "../lib/review-circuit-breaker";

function guardrail(revert: RateTrend, incident: RateTrend): GuardrailReading {
  const verdict =
    revert === "ROSE" || incident === "ROSE"
      ? "TRIPPED"
      : revert === "UNMEASURED" || incident === "UNMEASURED"
        ? "UNMEASURED"
        : "HELD";
  return {
    verdict,
    unmeasuredReasons: [],
    commands: [],
    ref: "origin/main",
    sha: "fa997275b",
    previous: { since: "2026-10-01T00:00:00Z", until: "2026-10-31T23:59:58Z" },
    current: { since: "2026-11-01T00:00:00Z", until: "2026-11-30T23:59:59Z" },

    revert: { trend: revert } as GuardrailReading["revert"],
    incident: { trend: incident } as GuardrailReading["incident"],
  };
}

const lowChange = (): RiskReading => classifyChange({ changedFiles: ["lib/a.ts"], linesChanged: 10 });

describe("the circuit-breaker decision: circuit breakers tighten approval when revert/incident rates move", () => {
  test("F5-1 baseline: both rates held, the breaker is CLOSED and a LOW change still needs nobody", () => {
    const b = readBreaker(guardrail("HELD", "HELD"));
    expect(b.state).toBe("CLOSED");
    expect(b.humansFloor).toBe(0);
    const r = tightenApproval(lowChange(), b);
    expect(r.tier).toBe("low");
    expect(r.humansRequired).toBe(0);
  });

  test("F5-2 a revert-rate rise opens the breaker: a LOW change now needs one person", () => {
    const b = readBreaker(guardrail("ROSE", "HELD"));
    expect(b.state).toBe("OPEN");
    expect(b.tripped).toEqual(["revert"]);
    expect(b.humansFloor).toBe(BREAKER_FLOOR_ONE_RATE_ROSE);
    expect(tightenApproval(lowChange(), b).humansRequired).toBe(1);
  });

  test("F5-3 an incident-rate rise opens it too, even with the revert half UNMEASURED", () => {
    const b = readBreaker(guardrail("UNMEASURED", "ROSE"));
    expect(b.state).toBe("OPEN");
    expect(b.tripped).toEqual(["incident"]);
    expect(tightenApproval(lowChange(), b).humansRequired).toBe(1);
  });

  test("F5-4 both rates rising asks for two people", () => {
    const b = readBreaker(guardrail("ROSE", "ROSE"));
    expect(b.humansFloor).toBe(BREAKER_FLOOR_BOTH_RATES_ROSE);
    expect(tightenApproval(lowChange(), b).humansRequired).toBe(2);
  });

  test("F5-5 it only tightens: a HIGH change keeps its two people whatever the breaker reads", () => {
    const high = classifyChange({ changedFiles: [".github/workflows/x.yml"], linesChanged: 1 });
    expect(high.humansRequired).toBe(2);
    expect(tightenApproval(high, readBreaker(guardrail("ROSE", "HELD"))).humansRequired).toBe(2);
    expect(tightenApproval(high, readBreaker(guardrail("HELD", "HELD"))).humansRequired).toBe(2);
  });

  test("F5-6 UNMEASURED is neither CLOSED nor OPEN, and does not tighten", () => {
    const b = readBreaker(guardrail("HELD", "UNMEASURED"));
    expect(b.state).toBe("UNMEASURED");
    expect(b.humansFloor).toBe(0);
    expect(b.reasons.join(" ")).toContain("UNMEASURED");
    expect(tightenApproval(lowChange(), b).humansRequired).toBe(0);
  });

  test("F5-7 a FELL trend does not open it", () => {
    expect(readBreaker(guardrail("FELL", "FELL")).state).toBe("CLOSED");
  });

  test("F5-8 an unmeasured risk reading stays unmeasured under an open breaker", () => {
    const unread = classifyChange({ changedFiles: [], linesChanged: 3 });
    expect(unread.humansRequired).toBeNull();
    const r = tightenApproval(unread, readBreaker(guardrail("ROSE", "ROSE")));
    expect(r.humansRequired).toBeNull();
    expect(r.tier).toBeNull();
  });

  test("F5-9 the tightened reading says the breaker did it, and by how much", () => {
    const r = tightenApproval(lowChange(), readBreaker(guardrail("ROSE", "HELD")));
    expect(r.detail.join("\n")).toMatch(/circuit breaker.*OPEN.*revert/is);
    expect(r.tier).toBe("low");
  });

  test("F5-11 a verdict that is not HELD, beside trends that read HELD, is UNMEASURED and does not read CLOSED", () => {
    const g = { ...guardrail("HELD", "HELD"), verdict: "UNMEASURED" as const, unmeasuredReasons: ["ref did not resolve"] };
    const b = readBreaker(g);
    expect(b.state).toBe("UNMEASURED");
    expect(b.reasons.join(" ")).toContain("ref did not resolve");
  });

  test("F5-10 the basis names the commit and both windows the trip was read from", () => {
    const b = readBreaker(guardrail("ROSE", "HELD"));
    expect(b.basis.sha).toBe("fa997275b");
    expect(b.basis.current.since).toBe("2026-11-01T00:00:00Z");
    expect(b.basis.previous.until).toBe("2026-10-31T23:59:58Z");
  });
});

describe("the tightened detail does not tell a reader to arm auto-merge", () => {
  test("a LOW change raised to one person drops the LOW sentence", () => {
    const low = classifyChange({ changedFiles: ["lib/a.ts"], linesChanged: 10 });
    expect(low.detail.join(" ")).toContain("Arm auto-merge");
    const rose = {
      state: "OPEN" as const,
      humansFloor: 1 as const,
      tripped: ["revert" as const],
      reasons: [],
      basis: { sha: null, previous: { since: "a", until: "b" }, current: { since: "b", until: "c" } },
    };
    const out = tightenApproval(low, rose);
    expect(out.humansRequired).toBe(1);
    expect(out.detail.join(" ")).not.toContain("Arm auto-merge");
  });
});

describe("the breaker's decision across the whole reading", () => {
  test("circuit breakers tighten approval when revert/incident rates move (the decision, hand-built readings)", () => {
    const rows: Array<[RateTrend, RateTrend, BreakerState, 0 | 1 | 2]> = [
      ["HELD", "HELD", "CLOSED", 0],
      ["ROSE", "HELD", "OPEN", 1],
      ["HELD", "ROSE", "OPEN", 1],
      ["ROSE", "ROSE", "OPEN", 2],
      ["HELD", "UNMEASURED", "UNMEASURED", 0],
    ];
    for (const [revert, incident, state, required] of rows) {
      const breaker = readBreaker(guardrail(revert, incident));
      expect([revert, incident, breaker.state]).toEqual([revert, incident, state]);
      // A LOW change needs nobody on its own; the tightened count is the breaker's alone.
      expect(tightenApproval(lowChange(), breaker).humansRequired).toBe(required);
    }
    // Moving the rate is the only difference between the first two rows.
    expect(tightenApproval(lowChange(), readBreaker(guardrail("HELD", "HELD"))).humansRequired).not.toBe(
      tightenApproval(lowChange(), readBreaker(guardrail("ROSE", "HELD"))).humansRequired,
    );
  });
});
