/**
 * #2070 — the per-run filing cap as its own setting, apart from `ship.mode`.
 *
 * Before this, the only way to raise the cap was `ship.mode: "direct"`, which
 * also regenerates `ship-workflow.md` to tell agents NOT to use the harness.
 * A harness-mode consumer (asaCommandCenter) was therefore held at 1 filing
 * per run, and a real bug report was refused on 2026-11-13 (`OVER_CAP`).
 *
 * `board.filingsPerRun` is read by `filingsPerRunFor`, the one decider both
 * call sites already use. The direction it may be wrong in is the strict one:
 * an override that is present and unusable reads as the STRICT cap with the
 * unreadable note — never a raised cap, and never a throw that blocks every
 * filing on the machine.
 */
import { describe, expect, test } from "bun:test";

import {
  FILINGS_PER_RUN,
  FILINGS_PER_RUN_DIRECT,
  FILING_CAP_OVERRIDE_MAX,
  NET_GROWTH_CEILING,
  REPO_FILINGS_PER_DAY,
  REPO_FILINGS_PER_DAY_RELAXED,
  type NetGrowthBasis,
  type NetGrowthReading,
  filingsPerRunFor,
  netGrowthCeiling,
  netGrowthSentence,
  overCapReason,
  repoFilingsCap,
  unreadableShipPolicyNote,
} from "../lib/issue-filing-gate";
import { resolveShipPolicy, shipWorkflowRule } from "../lib/ship-mode";

const DIRECT = { mode: "direct", since: "2026-10-19", reason: "stabilising" };

describe("#2070: board.filingsPerRun sets the cap whatever the ship mode", () => {
  test("a harness project with an override gets the override", () => {
    const r = filingsPerRunFor(() => ({ ship: { mode: "harness" }, board: { filingsPerRun: 5 } }));
    expect(r).toEqual({ cap: 5, unreadable: false, direct: false });
  });

  test("a project with no ship block and an override gets the override", () => {
    expect(filingsPerRunFor(() => ({ board: { filingsPerRun: 4 } })).cap).toBe(4);
  });

  test("an override applies in direct mode too — it can lower the direct allowance", () => {
    expect(filingsPerRunFor(() => ({ ship: DIRECT, board: { filingsPerRun: 2 } })).cap).toBe(2);
  });

  test("CONTROL: no override is exactly the ship-mode derivation, unchanged", () => {
    expect(filingsPerRunFor(() => ({ ship: { mode: "harness" } }))).toEqual({
      cap: FILINGS_PER_RUN,
      unreadable: false,
      direct: false,
    });
    expect(filingsPerRunFor(() => ({ ship: DIRECT }))).toEqual({
      cap: FILINGS_PER_RUN_DIRECT,
      unreadable: false,
      direct: true,
    });
    expect(filingsPerRunFor(() => ({ ship: DIRECT, board: { queueLabel: "engine" } })).cap)
      .toBe(FILINGS_PER_RUN_DIRECT);
    expect(filingsPerRunFor(() => null)).toEqual({ cap: FILINGS_PER_RUN, unreadable: false, direct: false });
  });

  // Each of these could be read as SOME number by a loose parse — `Number("12")`,
  // `Math.floor(1.5)`, a truthiness check that lets `-1` through. The strict
  // cap is asserted against direct mode, where a fall-through to the
  // ship-mode derivation would answer 12 and be visibly wrong.
  for (const bad of [0, -1, 1.5, "12", null, true, {}, Number.NaN, Number.POSITIVE_INFINITY]) {
    test(`an unusable override ${JSON.stringify(bad)} is the STRICT cap, flagged — never a raise`, () => {
      const r = filingsPerRunFor(() => ({ ship: DIRECT, board: { filingsPerRun: bad } }));
      expect(r.cap, "an unusable override did not fall back to the strict cap").toBe(FILINGS_PER_RUN);
      expect(r.unreadable, "an unusable override was not reported").toBe(true);
    });
  }

  test("a valid override stands even when the ship block is corrupt — it does not depend on it", () => {
    // Review finding on #2075: the derivation was computed first, so a
    // ship block `resolveShipPolicy` refuses threw past the override and
    // the cap fell to the strict 1 with a note blaming the ship block.
    for (const ship of [{ mode: "dierct" }, { mode: "direct" }, "not an object"]) {
      const r = filingsPerRunFor(() => ({ ship, board: { filingsPerRun: 5 } }));
      expect(r, `ship ${JSON.stringify(ship)} discarded a valid override`).toEqual({ cap: 5, unreadable: false, direct: false });
    }
    // CONTROL: with no override the corrupt ship block is still the strict
    // cap and still reported, exactly as before.
    expect(filingsPerRunFor(() => ({ ship: { mode: "dierct" } }))).toEqual({
      cap: FILINGS_PER_RUN,
      unreadable: true,
      direct: false,
    });
  });

  test("the override is bounded by the relaxed default, and an over-ceiling value is refused, not clamped", () => {
    // Review finding on #2075: with no ceiling, `filingsPerRun: 999999` was a
    // valid cap and walked past the bound FG-194 holds for direct mode —
    // the #1595 swarm protection. Refused rather than clamped: a silent
    // clamp is a cap nobody chose, reported as if somebody had.
    //
    // #4001: the bound is `REPO_FILINGS_PER_DAY_RELAXED` (100, #3984), not
    // `NET_GROWTH_CEILING` (36): a consumer that commits a budget must not
    // get less than the relaxed default it would get by setting nothing.
    expect(FILING_CAP_OVERRIDE_MAX, "the override ceiling is not the relaxed default")
      .toBe(REPO_FILINGS_PER_DAY_RELAXED);
    expect(FILING_CAP_OVERRIDE_MAX, "the override ceiling is not above the old direct-ship bound")
      .toBeGreaterThan(FILINGS_PER_RUN_DIRECT);
    expect(FILING_CAP_OVERRIDE_MAX, "the ceiling fell below the net-growth ceiling it once was")
      .toBeGreaterThanOrEqual(NET_GROWTH_CEILING);
    expect(FILING_CAP_OVERRIDE_MAX).toBe(100);
    expect(filingsPerRunFor(() => ({ board: { filingsPerRun: 100 } })).cap, "a committed 100 was cut").toBe(100);
    expect(filingsPerRunFor(() => ({ board: { filingsPerRun: 36 } })).cap).toBe(36);
    expect(filingsPerRunFor(() => ({ board: { filingsPerRun: 13 } })).cap, "13 was refused as over 12").toBe(13);
    for (const over of [FILING_CAP_OVERRIDE_MAX + 1, 150, 999999]) {
      const r = filingsPerRunFor(() => ({ ship: DIRECT, board: { filingsPerRun: over } }));
      expect(r, `${over} was accepted`).toEqual({
        cap: FILINGS_PER_RUN,
        unreadable: true,
        unreadableSource: "`board.filingsPerRun`",
        direct: false,
      });
    }
  });

  test("a non-object board block is the strict cap, flagged", () => {
    const r = filingsPerRunFor(() => ({ ship: DIRECT, board: ["filingsPerRun", 9] }));
    expect(r).toEqual({ cap: FILINGS_PER_RUN, unreadable: true, unreadableSource: "`board.filingsPerRun`", direct: false });
  });

  test("the note names the setting that could not be read, not the ship block", () => {
    const r = filingsPerRunFor(() => ({ board: { filingsPerRun: "12" } }));
    expect(r.unreadableSource, "the reading does not say which setting was unusable")
      .toBe("`board.filingsPerRun`");
    const note = unreadableShipPolicyNote(r.cap, r.unreadableSource);
    expect(note).toContain("`board.filingsPerRun`");
    expect(note).not.toContain("`ship` block");
    // And the ship-block wording is unchanged when that is the cause.
    const ship = filingsPerRunFor(() => ({ ship: { mode: "dierct" } }));
    expect(unreadableShipPolicyNote(ship.cap, ship.unreadableSource)).toContain("`ship` block");
  });

  test("the override does not touch the generated ship-workflow rule", () => {
    const plain = shipWorkflowRule(resolveShipPolicy({ ship: { mode: "harness" } }));
    const raised = shipWorkflowRule(
      resolveShipPolicy({ ship: { mode: "harness" }, board: { filingsPerRun: 12 } }),
    );
    expect(raised).toBe(plain);
    expect(raised, "a harness project's rule stopped requiring the harness").toContain("Skill(\"ship-issue\")");
  });
});

/**
 * #3934 — the repository budget follows a consumer's committed override.
 *
 * `board.filingsPerRun: 36` with a repository budget still at 24 would be a
 * 36 run cap that the repository check refuses at 25. Every row holds the
 * override fixed at 36 and varies the drain reading, the one input
 * `repoFilingsCap` already decided on; the CONTROL rows hold the reading and
 * take the override away, so a fix that simply raised `REPO_FILINGS_PER_DAY`
 * goes red on them.
 */
describe("#3934: a committed board.filingsPerRun above the repository budget raises it", () => {
  const m = (opened: number, closed: number): NetGrowthBasis => ({ reading: "MEASURED", opened, closed, ceiling: false });
  const readings: [string, NetGrowthBasis | null][] = [
    ["opened ≥ closed", m(52, 52)],
    ["opened > closed", m(60, 30)],
    ["closed > opened", m(32, 44)],
    ["UNMEASURED", { reading: "UNMEASURED", why: "gh timed out" }],
    ["never read", null],
  ];

  // #3984: the budget is relaxed (REPO_FILINGS_PER_DAY_RELAXED) unless a
  // MEASURED day opened more than it closed, or the read failed (UNMEASURED, strict 24). The override is a floor under the
  // TIGHTENED 24 only; it never lowers the relaxed guard.
  for (const [name, basis] of readings) {
    const tightened = basis !== null && (basis.reading === "UNMEASURED" || basis.opened > basis.closed);
    test(`with an override of 36 the budget is ${tightened ? "36" : "the relaxed guard"} when the trailing day is ${name}`, () => {
      const r = repoFilingsCap(basis, 36);
      if (tightened) {
        expect(r.cap).toBe(36);
        expect(r.why, "the sentence does not name the config line that set it").toContain("`board.filingsPerRun`");
      } else {
        expect(r.cap, "an override below the relaxed guard lowered it").toBe(REPO_FILINGS_PER_DAY_RELAXED);
        expect(r.why).not.toContain("board.filingsPerRun");
      }
    });
  }

  test("a smaller override than the tightened budget never lowers it", () => {
    expect(repoFilingsCap(m(60, 30), 13).cap).toBe(REPO_FILINGS_PER_DAY);
    expect(repoFilingsCap(m(60, 30), REPO_FILINGS_PER_DAY).cap).toBe(REPO_FILINGS_PER_DAY);
    expect(repoFilingsCap(m(32, 44), 30).cap, "a draining day takes the relaxed guard, not the override")
      .toBe(REPO_FILINGS_PER_DAY_RELAXED);
  });

  test("CONTROL: with no override the budget is relaxed, and 24 only while opened > closed", () => {
    expect(REPO_FILINGS_PER_DAY).toBe(24);
    expect(REPO_FILINGS_PER_DAY_RELAXED).toBe(100);
    expect(repoFilingsCap(m(60, 30)).cap).toBe(24);
    expect(repoFilingsCap(m(60, 30), null).cap).toBe(24);
    expect(repoFilingsCap(m(52, 52)).cap).toBe(REPO_FILINGS_PER_DAY_RELAXED);
    expect(repoFilingsCap(m(32, 44)).cap).toBe(REPO_FILINGS_PER_DAY_RELAXED);
    expect(repoFilingsCap(null).cap).toBe(REPO_FILINGS_PER_DAY_RELAXED);
    // An unreadable config and the Octokit door stay strict (FG-192).
    expect(repoFilingsCap(null, undefined, true).cap).toBe(REPO_FILINGS_PER_DAY);
    expect(repoFilingsCap(m(52, 52), null, true).cap).toBe(REPO_FILINGS_PER_DAY);
    expect(repoFilingsCap(m(60, 30)).why).not.toContain("board.filingsPerRun");
  });

  test("filingsPerRunFor carries the override to the repository budget only when it exceeds it", () => {
    expect(filingsPerRunFor(() => ({ board: { filingsPerRun: 36 } })).repoBudget).toBe(36);
    expect(filingsPerRunFor(() => ({ board: { filingsPerRun: 25 } })).repoBudget).toBe(25);
    expect(filingsPerRunFor(() => ({ board: { filingsPerRun: 24 } })).repoBudget).toBeUndefined();
    expect(filingsPerRunFor(() => ({ board: { filingsPerRun: 5 } })).repoBudget).toBeUndefined();
    expect(filingsPerRunFor(() => ({ ship: DIRECT })).repoBudget, "ship mode alone never raises it").toBeUndefined();
    // An unusable value is the strict cap and raises nothing.
    expect(filingsPerRunFor(() => ({ board: { filingsPerRun: FILING_CAP_OVERRIDE_MAX + 1 } })).repoBudget).toBeUndefined();
  });

  test("the repository refusal names the raised budget and the config line", () => {
    const target = { reading: "NO_PR", branch: "b" } as const;
    const text = overCapReason("run", 36, target, 36, m(60, 30), undefined, "repository", 36);
    expect(text).toContain("repository cap 36");
    expect(text).toContain("`board.filingsPerRun`");
    const plain = overCapReason("run", 24, target, 12, m(60, 30), undefined, "repository");
    expect(plain).toContain("repository cap 24");
    expect(plain).not.toContain("board.filingsPerRun");
    // A strict decision is named strict even when no unreadConfig sentence rides along.
    const strict = overCapReason("run", 24, target, 12, null, undefined, "repository", undefined, true);
    expect(strict).toContain("repository cap 24");
  });
});

/**
 * #4091 (SC-2753, SC-2785) — a committed `board.filingsPerRun` keeps the
 * trailing-day reading for the repository budget.
 *
 * Before, an override made `netGrowthCeiling` return before reading, so
 * `repoFilingsCap` saw no reading and answered the relaxed 100: a 36 override
 * acted as a 100-a-day allowance. Every row holds the override at 36 and varies
 * the reading; the CONTROL rows take the override away and must read nothing.
 */
describe("#4091: an override keeps the trailing-day reading for the repository budget", () => {
  const override = filingsPerRunFor(() => ({ board: { filingsPerRun: 36 } }));
  const harness = filingsPerRunFor(() => ({ project: "x" }));
  const reader = (r: NetGrowthReading) => {
    const calls = { n: 0 };
    return { calls, read: async () => { calls.n++; return r; } };
  };
  const budget = async (r: NetGrowthReading) => {
    const { calls, read } = reader(r);
    const g = await netGrowthCeiling(override, read);
    return { g, calls, repo: repoFilingsCap(g.basis, override.repoBudget, override.unreadable) };
  };

  test("opened > closed reads a repository budget of 36, and the per-run cap stays 36", async () => {
    const { g, calls, repo } = await budget({ reading: "MEASURED", opened: 40, closed: 31 });
    expect(calls.n, "an override consumer's trailing day was never read").toBe(1);
    expect(g.cap, "the count changed the per-run cap").toBe(36);
    expect(repo.cap, "the override switched the tightening off: the budget reads the relaxed 100").toBe(36);
    expect(repo.why).toContain("`board.filingsPerRun`");
    expect(repo.why).toContain("opened 40 > closed 31");
  });

  test("closed >= opened reads 100", async () => {
    for (const [o, c] of [[31, 40], [40, 40]]) {
      const { g, repo } = await budget({ reading: "MEASURED", opened: o, closed: c });
      expect(g.cap).toBe(36);
      expect(repo.cap).toBe(REPO_FILINGS_PER_DAY_RELAXED);
    }
  });

  test("an UNMEASURED read gives 36 (the floor over the strict 24), never 100", async () => {
    const { g, repo } = await budget({ reading: "UNMEASURED", why: "gh timed out" });
    expect(g.cap).toBe(36);
    expect(repo.cap).toBe(36);
    expect(repo.why).toContain("UNMEASURED");
  });

  test("a reader that throws is UNMEASURED, so the budget is 36 and the cap unchanged", async () => {
    const g = await netGrowthCeiling(override, () => { throw new Error("no token"); });
    expect(g.cap).toBe(36);
    expect(g.basis).toMatchObject({ reading: "UNMEASURED" });
    expect(repoFilingsCap(g.basis, override.repoBudget).cap).toBe(36);
  });

  test("CONTROL: with no override the reader is never called, and the cap is the ship-mode one (SC-2785)", async () => {
    const { calls, read } = reader({ reading: "MEASURED", opened: 40, closed: 31 });
    const g = await netGrowthCeiling(harness, read);
    expect(calls.n, "a harness consumer paid for a read").toBe(0);
    expect(g).toEqual({ cap: FILINGS_PER_RUN, basis: null });
  });

  test("CONTROL: an override at or under the budget has no floor, so it reads nothing", async () => {
    const small = filingsPerRunFor(() => ({ board: { filingsPerRun: 12 } }));
    const { calls, read } = reader({ reading: "MEASURED", opened: 40, closed: 31 });
    expect(await netGrowthCeiling(small, read)).toEqual({ cap: 12, basis: null });
    expect(calls.n).toBe(0);
  });

  test("CONTROL: the direct-ship ceiling is still NET_GROWTH_CEILING whatever the count says", async () => {
    const direct = filingsPerRunFor(() => ({ ship: DIRECT }));
    for (const r of [{ reading: "MEASURED", opened: 40, closed: 31 }, { reading: "MEASURED", opened: 1, closed: 9 }] as NetGrowthReading[]) {
      expect((await netGrowthCeiling(direct, async () => r)).cap).toBe(NET_GROWTH_CEILING);
    }
  });

  test("the refusal sentence prints the counts and names the override as the floor, not the ceiling or ADR-016", async () => {
    const { g } = await budget({ reading: "MEASURED", opened: 40, closed: 31 });
    const s = netGrowthSentence(g.basis) ?? "";
    expect(s).toContain("opened 40 and closed 31");
    expect(s).toContain("`board.filingsPerRun`");
    expect(s).not.toContain("ADR-016");
    expect(s).not.toContain("ceiling of");
    const u = netGrowthSentence((await budget({ reading: "UNMEASURED", why: "gh timed out" })).g.basis) ?? "";
    expect(u).toContain("UNMEASURED (gh timed out)");
    expect(u).toContain("`board.filingsPerRun`");
    expect(u).not.toContain("direct-ship mode");
  });
});
