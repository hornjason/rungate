/**
 * Tests the breaker behind the circuit-breaker criterion (specs/CODE-REVIEW-CONVERGENCE-SPEC.md; decision built in #3142, test added in #3469).
 * The criterion (CRC-F5) is TICKED (ADR-049 decision 4: a live guardrail reading,
 * TRIPPED with both windows MEASURED, 2026-12-21). The describe at the end of this
 * file is the test that proves it; its name starts `CRC-F5:` so `sync-sc-status`
 * binds it.
 * It covers the decision only: Jason dropped the second-reviewer half on
 * 2026-12-07 (#3986). `verify-merge-ref` calls the breaker (BREAKER_OPEN) on the
 * approval path.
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

/** A guardrail reading with counts: incidents and merges per window, reverts held at 0. */
function counted(prev: [number, number], cur: [number, number], side: "incident" | "revert" = "incident"): GuardrailReading {
  const mk = (n: number, merges: number, key: "incidents" | "reverts") => ({
    reading: "MEASURED",
    merges,
    rate: n / merges,
    [key]: Array.from({ length: n }, () => ({})),
  });
  const half = (k: "incidents" | "reverts", on: boolean) => {
    const p = on ? prev : [0, 809];
    const c = on ? cur : [0, 1161];
    return {
      previous: mk(p[0], p[1], k),
      current: mk(c[0], c[1], k),
      trend: c[0] / c[1] > p[0] / p[1] ? "ROSE" : "HELD",
    };
  };
  const incident = half("incidents", side === "incident");
  const revert = half("reverts", side === "revert");
  return {
    ...guardrail("HELD", "HELD"),
    verdict: incident.trend === "ROSE" || revert.trend === "ROSE" ? "TRIPPED" : "HELD",
    incident,
    revert,
  } as unknown as GuardrailReading;
}

describe("the rise margin: one event in a window of about 1,000 merges cannot trip the breaker (#5101, ADR-049 decision 6)", () => {
  test("M-1 0/809 to 1/1161 is one event: CLOSED, and the reason names the margin", () => {
    const b = readBreaker(counted([0, 809], [1, 1161]));
    expect(b.state).toBe("CLOSED");
    expect(b.humansFloor).toBe(0);
    expect(b.tripped).toEqual([]);
    expect(b.reasons.join(" ")).toContain("incident rate rose by 1 event, within the margin of 1");
    expect(tightenApproval(lowChange(), b).humansRequired).toBe(0);
  });

  test("M-2 0/809 to 2/1161 is two events: past the margin, OPEN", () => {
    const b = readBreaker(counted([0, 809], [2, 1161]));
    expect(b.state).toBe("OPEN");
    expect(b.tripped).toEqual(["incident"]);
    expect(b.humansFloor).toBe(BREAKER_FLOOR_ONE_RATE_ROSE);
  });

  test("M-3 the margin counts events past the previous rate's prediction, not past zero", () => {
    // 10/1000 then 12/1000: the expected count at the old rate is 10, so the rise is 2 events.
    expect(readBreaker(counted([10, 1000], [12, 1000])).state).toBe("OPEN");
    // 10/1000 then 11/1000: one event over the prediction, inside the margin.
    expect(readBreaker(counted([10, 1000], [11, 1000])).state).toBe("CLOSED");
  });

  test("M-4 the revert half gets the same margin", () => {
    expect(readBreaker(counted([0, 809], [1, 1161], "revert")).state).toBe("CLOSED");
    expect(readBreaker(counted([0, 809], [2, 1161], "revert")).state).toBe("OPEN");
  });

  test("M-5 a rise with no counts to justify a margin still opens it", () => {
    expect(readBreaker(guardrail("HELD", "ROSE")).state).toBe("OPEN");
  });

  test("M-6 a rise inside the margin beside an UNMEASURED rate stays UNMEASURED, never CLOSED", () => {
    const g = counted([0, 809], [1, 1161]);
    const b = readBreaker({ ...g, revert: { trend: "UNMEASURED" } as GuardrailReading["revert"] });
    expect(b.state).toBe("UNMEASURED");
    expect(b.reasons.join(" ")).toContain("within the margin of 1");
  });

  test("M-8 a one-event rise reads one event whatever float division does: 15/22 to 16/22", () => {
    // (15/22)*22 is 15.000000000000002 in floating point, so a float rise reads 1.0000000000000018.
    expect(readBreaker(counted([15, 22], [16, 22])).state).toBe("CLOSED");
    expect(readBreaker(counted([15, 22], [17, 22])).state).toBe("OPEN");
  });

  test("M-9 both rates inside the margin read CLOSED and the reason names both", () => {
    const a = counted([0, 809], [1, 1161]);
    const b = counted([0, 809], [1, 1161], "revert");
    const both = readBreaker({ ...a, verdict: "TRIPPED", revert: b.revert });
    expect(both.state).toBe("CLOSED");
    expect(both.reasons).toHaveLength(2);
  });

  test("M-7 one rate past the margin opens it while the other is inside it, and the reason keeps both", () => {
    const g = counted([0, 809], [2, 1161]);
    const inside = counted([0, 809], [1, 1161], "revert");
    const b = readBreaker({ ...g, revert: inside.revert });
    expect(b.tripped).toEqual(["incident"]);
    expect(b.reasons.join(" ")).toContain("revert rate rose by 1 event, within the margin of 1");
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

describe("CRC-F5: the breaker's decision across the whole reading", () => {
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
