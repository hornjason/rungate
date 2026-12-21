/**
 * Covers SC-2608, SC-2779 (SPEC-TO-BOARD-PIPELINE-SPEC.md).
 *
 * `lib/issue-repair.ts` and `scripts/plan-issues.ts --repair` (#1647).
 *
 * ## The write cases assert on the CALLS
 *
 * `plan-spec` shipped a refusal computed after its write loop: the mutations
 * went out and the exit code then said the run had been refused. Nothing
 * reading an exit code can tell that apart from a refusal that stopped
 * something, so every negative case below records what reached GitHub.
 *
 * ## And the demotion cases assert on the ORDER of those calls
 *
 * A demotion removes the issue's edges and then clears its milestone. If the
 * clear ran first and the removal then failed, the issue would already be out
 * of its phase and nothing could still work out which edges to remove — not a
 * re-run of this command, not `plan-deps`, which never removes an edge at all.
 * A test asserting only the SET of calls is green against that ordering bug.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  CRITERIA_HEADING,
  alreadyAnnotated,
  annotatedBody,
  headingOccurrences,
  issuePlacement,
  multiplyAnnotated,
  parseRepairPlan,
  rowPlacement,
} from "../lib/issue-repair";
import type { PlacingFamily } from "../lib/issue-repair";
import { REFUSAL_EXIT, issueTitleMap, main as planIssuesMain } from "../scripts/plan-issues";
import { PLAN_BOT_LOGIN, PLANNED_ISSUE_FOOTER, declaresADecomposition, readHeading, unreadablePlanHeader } from "../lib/issue-decomposition";
import { WORKFLOW_BOT_LOGIN } from "../lib/github";
import type { DecomposeGitHub, IssueState, PlaceGitHub, PlanIssuesGitHub } from "../scripts/plan-issues";

/** A plan document: a header, then the rows given. */
function plan(rows: string[]): string {
  return [
    "# A repair plan",
    "",
    "| Issue | Phase | Repair | Criteria | Confidence | Why |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
    "## After",
  ].join("\n");
}

const ANNOTATE = "| #10 | 1 | (a) | `CRC-N2` | HIGH | because |";
const DEMOTE = "| #20 | 5 | **(b)** | — | HIGH | machinery |";

/**
 * #2042: the family `Fam`, its spec, and the milestones the tracker carries.
 * `ZZ-<N>` ids are a namespace no spec uses. Phase 7 is placed in the spec
 * and has no milestone, which is the refusal case.
 */
const FAMILY_SPEC = [
  "# Fam",
  "",
  "### Phase 5 — earlier",
  "### Phase 6 — the one",
  "### Phase 7 — unbuilt",
  "",
  "- [ ] ZZ-1: lib/a.ts contains [a] — first",
  "- [ ] ZZ-2: lib/b.ts contains [b] — second",
  "- [ ] ZZ-3: lib/c.ts contains [c] — third",
  "- [ ] ZZ-4: lib/d.ts contains [d] — fourth, blocked",
  "",
  "### Phase placement",
  "",
  "| Placement | Criteria | What |",
  "|---|---|---|",
  "| **Phase 5** | ZZ-2 | earlier |",
  "| **Phase 6** | ZZ-1 | the one |",
  "| **Phase 7** | ZZ-3 | unbuilt |",
  "| **Blocked — needs a second person** | ZZ-4 | no phase |",
  "",
  "## After",
].join("\n");
const LIVE_MILESTONES = [
  { number: 1, title: "Fam Phase 5 — earlier", description: null },
  { number: 2, title: "Fam Phase 6 — the one", description: null },
  { number: 3, title: "Other Phase 6 — elsewhere", description: null },
];

describe("lib/issue-repair: the plan parses, and only the plan's table", () => {
  test("an (a) row is annotate with its ids, a (b) row is demote with none", () => {
    const r = parseRepairPlan(plan([ANNOTATE, DEMOTE]));
    expect(r.reading).toBe("MEASURED");
    expect(r.rows.map(x => `${x.issue}:${x.kind}:${x.criteria.join("+")}`)).toEqual([
      "10:annotate:CRC-N2",
      "20:demote:",
    ]);
  });

  test("several ids in one cell all parse, in document order", () => {
    const r = parseRepairPlan(plan(["| #11 | 2 | (a) | `CRC-B3`, `CRC-B4` | MEDIUM | x |"]));
    expect(r.rows[0].criteria).toEqual(["CRC-B3", "CRC-B4"]);
  });

  test("a table that is not THIS table is not read", () => {
    const other = "| Name | Thing |\n|---|---|\n| #10 | whatever |";
    expect(parseRepairPlan(other).reading).toBe("UNMEASURED");
    // The pair: the same document with the real header IS read.
    expect(parseRepairPlan(plan([ANNOTATE])).reading).toBe("MEASURED");
  });

  test("prose after the table ends it — a later pipe row is not a repair", () => {
    const withTrailer = plan([ANNOTATE]) + "\n| #99 | 9 | (a) | `CRC-Z9` | HIGH | elsewhere |";
    expect(parseRepairPlan(withTrailer).rows.map(r => r.issue)).toEqual([10]);
  });
});

describe("lib/issue-repair: a row it cannot read is a REJECTION, not a skip", () => {
  const cases: [string, string, string][] = [
    ["an unknown repair kind", "| #10 | 1 | (z) | `CRC-N2` | HIGH | x |", "neither (a) nor (b)"],
    ["an (a) naming no criterion", "| #10 | 1 | (a) | — | HIGH | x |", "(a) names no criterion"],
    ["a (b) naming a criterion", "| #10 | 1 | (b) | `CRC-N2` | HIGH | x |", "disagree"],
    ["no issue number", "| none | 1 | (a) | `CRC-N2` | HIGH | x |", "no #<number>"],
    ["a non-numeric phase", "| #10 | one | (a) | `CRC-N2` | HIGH | x |", "is not a number"],
  ];
  for (const [name, row, why] of cases) {
    test(`${name} is rejected by name, and the whole plan is UNMEASURED`, () => {
      const r = parseRepairPlan(plan([row]));
      expect(r.reading).toBe("UNMEASURED");
      expect(r.rejected.map(x => x.why).join(" ")).toContain(why);
      expect(r.rows).toEqual([]);
    });
  }

  test("ONE bad row refuses the whole plan, including the good rows beside it", () => {
    // A partly-unreadable plan is not a partly-done plan. Without this, a
    // typo in row 7 quietly applies rows 1-6 and nobody is told.
    const r = parseRepairPlan(plan([ANNOTATE, "| #11 | 2 | (z) | `CRC-B3` | HIGH | x |"]));
    expect(r.reading).toBe("UNMEASURED");
    expect(r.rows.map(x => x.issue)).toEqual([10]);
    expect(r.unmeasuredReasons.join(" ")).toContain("partly unreadable");
  });

  test("the same issue twice is UNMEASURED, naming both lines", () => {
    const r = parseRepairPlan(plan([ANNOTATE, ANNOTATE]));
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain("#10 appears twice");
  });
});

describe("lib/issue-repair: the body edit is append-or-replace, never stack", () => {
  test("an absent section is appended and the original body survives intact", () => {
    const out = annotatedBody("## The measurement\n\nThree runs disagreed.", ["CRC-B3"]);
    expect(out).toContain("Three runs disagreed.");
    expect(out).toContain(`${CRITERIA_HEADING}\n\nCRC-B3`);
  });

  test("a present section is REPLACED, so a corrected plan converges", () => {
    const once = annotatedBody("Body.", ["CRC-B3"]);
    const twice = annotatedBody(once, ["CRC-B4"]);
    expect(twice).toContain("CRC-B4");
    expect(twice).not.toContain("CRC-B3");
    expect([...twice.matchAll(/## Criteria this serves/g)]).toHaveLength(1);
  });

  test("a section followed by another heading keeps that heading", () => {
    const body = `Intro.\n\n${CRITERIA_HEADING}\n\nCRC-B3\n\n## How we will know\n\nA test.`;
    const out = annotatedBody(body, ["CRC-B4"]);
    expect(out).toContain("## How we will know");
    expect(out).toContain("A test.");
    expect(out).not.toContain("CRC-B3");
  });

  test("applying the same row twice is a no-op, which is what makes --write re-runnable", () => {
    const once = annotatedBody("Body.", ["CRC-B3", "CRC-B4"]);
    expect(alreadyAnnotated(once, ["CRC-B3", "CRC-B4"])).toBe(true);
    expect(annotatedBody(once, ["CRC-B3", "CRC-B4"])).toBe(once);
    expect(alreadyAnnotated(once, ["CRC-B6"])).toBe(false);
  });
});

/**
 * The four findings from this PR's security review, each with the case that
 * would have caught it. All four were real; none was dismissed.
 */
describe("lib/issue-repair: the heading locator is anchored and fence-aware", () => {
  test("the phrase inside a ``` fence is NOT the section — the body survives", () => {
    // These bodies quote shell and TypeScript constantly. An unanchored
    // `indexOf` would treat this as the section and replace everything from
    // it to the next heading, destroying the measurement below it.
    const body = [
      "## The measurement",
      "",
      "```md",
      CRITERIA_HEADING,
      "```",
      "",
      "Three runs disagreed: CLEAN, BLOCKED, CLEAN.",
    ].join("\n");
    const out = annotatedBody(body, ["CRC-B3"]);
    expect(out).toContain("Three runs disagreed: CLEAN, BLOCKED, CLEAN.");
    expect(out).toContain("```md");
    // Appended at the end, not spliced over the fence.
    expect(out.trimEnd().endsWith("CRC-B3")).toBe(true);
    expect(headingOccurrences(body)).toEqual([]);
  });

  test("the phrase mid-sentence is not the section either", () => {
    const body = `Someone should add a ${CRITERIA_HEADING} section here.\n\nAnd keep this.`;
    const out = annotatedBody(body, ["CRC-B3"]);
    expect(out).toContain("And keep this.");
    expect(headingOccurrences(body)).toEqual([]);
  });

  test("a real heading at the start of a line IS found", () => {
    // The pair: without it the two cases above pass against a locator that
    // never matches anything at all.
    const body = `Intro.\n\n${CRITERIA_HEADING}\n\nCRC-B3\n`;
    expect(headingOccurrences(body)).toHaveLength(1);
    expect(multiplyAnnotated(body)).toBe(false);
  });

  test("two sections are refused, not silently half-edited", () => {
    const body = `${CRITERIA_HEADING}\n\nCRC-B3\n\n## Mid\n\n${CRITERIA_HEADING}\n\nCRC-B6\n`;
    expect(headingOccurrences(body)).toHaveLength(2);
    expect(multiplyAnnotated(body)).toBe(true);
  });
});

describe("scripts/plan-issues --repair: what reaches GitHub", () => {
  function spy(state: Record<number, Partial<IssueState>>) {
    const calls: string[] = [];
    const gh: PlanIssuesGitHub = {
      readIssue: async (_r, number) => ({
        number,
        body: "Body.",
        milestone: `Convergence Phase 5 — x`,
        blockedBy: [],
        blocking: [],
        ...state[number],
      }),
      setBody: async (_r, n, b) => void calls.push(`body#${n}:${b.includes("CRC") ? "withIds" : "noIds"}`),
      clearMilestone: async (_r, n) => void calls.push(`milestone#${n}`),
      removeBlockedBy: async (_r, blocked, blocker) => void calls.push(`edge-${blocked}<-${blocker}`),
      milestones: async () => LIVE_MILESTONES,
      setMilestone: async (_r, n, title) => void calls.push(`place#${n}:${title}`),
    };
    return { gh, calls };
  }

  async function run(rows: string[], gh: PlanIssuesGitHub, extra: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), "rg-plan-issues-"));
    try {
      writeFileSync(join(dir, "PLAN.md"), plan(rows));
      return await planIssuesMain(
        ["--repair", "PLAN.md", "--repo", "o/r", "--project-root", dir, ...extra],
        gh,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("an (a) row writes the body and touches nothing else", async () => {
    const s = spy({});
    expect(await run([ANNOTATE], s.gh, ["--write"])).toBe(0);
    expect(s.calls).toEqual(["body#10:withIds"]);
  });

  test("a (b) row removes every orphaned edge AND clears the milestone", async () => {
    const s = spy({ 20: { blockedBy: [7, 8], blocking: [30, 31] } });
    await run([DEMOTE], s.gh, ["--write"]);
    expect(s.calls).toEqual([
      "edge-20<-7",
      "edge-20<-8",
      "edge-30<-20",
      "edge-31<-20",
      "milestone#20",
    ]);
  });

  test("the edges come out BEFORE the milestone — order, not just membership", async () => {
    // If the clear ran first and a removal then failed, the issue would be
    // out of its phase with nothing able to work out what to remove.
    const s = spy({ 20: { blocking: [30] } });
    await run([DEMOTE], s.gh, ["--write"]);
    expect(s.calls.indexOf("edge-30<-20")).toBeLessThan(s.calls.indexOf("milestone#20"));
  });

  test("an issue BLOCKING others has those edges removed from the OTHER issue", async () => {
    // The live shape: #1395 blocks six Phase 6 issues, and the edge lives on
    // each of those six, not on #1395. Removing it from #1395 is a no-op that
    // leaves Phase 6 blocked forever.
    const s = spy({ 20: { blocking: [30, 31] } });
    await run([DEMOTE], s.gh, ["--write"]);
    expect(s.calls).toContain("edge-30<-20");
    expect(s.calls).not.toContain("edge-20<-30");
  });

  test("a body that already names the ids is unchanged — re-running writes nothing", async () => {
    const s = spy({ 10: { body: annotatedBody("Body.", ["CRC-N2"]) } });
    expect(await run([ANNOTATE], s.gh, ["--write"])).toBe(0);
    expect(s.calls).toEqual([]);
  });

  test("an issue already out of a milestone is unchanged — no edge is removed twice", async () => {
    const s = spy({ 20: { milestone: null, blocking: [30] } });
    await run([DEMOTE], s.gh, ["--write"]);
    expect(s.calls).toEqual([]);
  });

  test("without --write NOTHING is called, on a plan that would do both", async () => {
    const s = spy({ 20: { blocking: [30] } });
    expect(await run([ANNOTATE, DEMOTE], s.gh)).toBe(0);
    expect(s.calls).toEqual([]);
  });

  test("ONE unreadable row writes nothing at all, including the good row's body", async () => {
    const s = spy({});
    const code = await run([ANNOTATE, "| #11 | 2 | (z) | `CRC-B3` | HIGH | x |"], s.gh, ["--write"]);
    expect(s.calls, "a good row was applied from a plan that could not be fully read").toEqual([]);
    expect(code).toBe(REFUSAL_EXIT);
  });

  test("a missing plan file refuses before reading any issue", async () => {
    const s = spy({});
    expect(await planIssuesMain(["--repair", "/nope/PLAN.md", "--repo", "o/r", "--write"], s.gh)).toBe(
      REFUSAL_EXIT,
    );
    expect(s.calls).toEqual([]);
  });

  test("a FAILED action exits non-zero — status is derived from what happened", async () => {
    // The first version printed the status BEFORE calling apply(), whose
    // per-action catch swallowed every error into a string nothing read. A
    // run that failed on every row reported "yes" and exited 0.
    const calls: string[] = [];
    const gh: PlanIssuesGitHub = {
      readIssue: async (_r, number) => ({ number, body: "Body.", milestone: "Convergence Phase 5 — x", blockedBy: [], blocking: [] }),
      setBody: async () => { throw new Error("gh refused"); },
      clearMilestone: async (_r, n) => void calls.push(`milestone#${n}`),
      removeBlockedBy: async () => {},
      milestones: async () => [],
      setMilestone: async () => {},
    };
    const dir = mkdtempSync(join(tmpdir(), "rg-fail-"));
    try {
      writeFileSync(join(dir, "PLAN.md"), plan([ANNOTATE]));
      const code = await planIssuesMain(["--repair","PLAN.md","--repo","o/r","--project-root",dir,"--write"], gh);
      expect(code, "a run whose only action FAILED reported success").toBe(REFUSAL_EXIT);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("--json reports `partial` when an action FAILED — not `yes`", async () => {
    // The exit code and the printed status are two separate expressions. A
    // mutant that fixes `wrote` at "yes" while leaving the return correct was
    // green against every other case here: the refusal cases never reach
    // apply(), so they exercise the `refused` branch and not this one.
    const out: string[] = [];
    const log = console.log;
    console.log = (x: string) => void out.push(x);
    const gh: PlanIssuesGitHub = {
      readIssue: async (_r, number) => ({ number, body: "Body.", milestone: null, blockedBy: [], blocking: [] }),
      setBody: async () => { throw new Error("gh refused"); },
      clearMilestone: async () => {},
      removeBlockedBy: async () => {},
      milestones: async () => [],
      setMilestone: async () => {},
    };
    const dir = mkdtempSync(join(tmpdir(), "rg-partial-"));
    let code;
    try {
      writeFileSync(join(dir, "PLAN.md"), plan([ANNOTATE]));
      code = await planIssuesMain(
        ["--repair", "PLAN.md", "--repo", "o/r", "--project-root", dir, "--write", "--json"],
        gh,
      );
    } finally {
      console.log = log;
      rmSync(dir, { recursive: true, force: true });
    }
    const json = JSON.parse(out.join("\n"));
    expect(json.wrote, "a run whose only action FAILED printed a clean status").toBe("partial");
    expect(json.results.join(" ")).toContain("FAILED");
    expect(code).toBe(REFUSAL_EXIT);
  });

  test("a body with TWO sections is refused, and exits non-zero", async () => {
    const twice = `${CRITERIA_HEADING}\n\nCRC-B3\n\n## Mid\n\n${CRITERIA_HEADING}\n\nCRC-B6\n`;
    const s = spy({ 10: { body: twice } });
    const code = await run([ANNOTATE], s.gh, ["--write"]);
    expect(s.calls, "a body with two sections was edited anyway").toEqual([]);
    expect(code).toBe(REFUSAL_EXIT);
  });

  test("the body reaches setBody whole — no file, no truncation", async () => {
    // The first version wrote it to a predictable /tmp path with an
    // unawaited Bun.write and handed gh the path. What gh read was whatever
    // had landed. This asserts the full text crosses the seam.
    const bodies: string[] = [];
    const gh: PlanIssuesGitHub = {
      readIssue: async (_r, number) => ({ number, body: "A".repeat(5000), milestone: null, blockedBy: [], blocking: [] }),
      setBody: async (_r, _n, b) => void bodies.push(b),
      clearMilestone: async () => {},
      removeBlockedBy: async () => {},
      milestones: async () => [],
      setMilestone: async () => {},
    };
    const dir = mkdtempSync(join(tmpdir(), "rg-whole-"));
    try {
      writeFileSync(join(dir, "PLAN.md"), plan([ANNOTATE]));
      await planIssuesMain(["--repair","PLAN.md","--repo","o/r","--project-root",dir,"--write"], gh);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    expect(bodies).toHaveLength(1);
    expect(bodies[0].length).toBeGreaterThan(5000);
    expect(bodies[0]).toContain("A".repeat(5000));
    expect(bodies[0]).toContain("CRC-N2");
  });

  test("--json --write reports `yes`, and `refused` on an unreadable plan", async () => {
    const out: string[] = [];
    const log = console.log;
    console.log = (x: string) => void out.push(x);
    const good = spy({});
    const bad = spy({});
    let badCode;
    try {
      await run([ANNOTATE], good.gh, ["--write", "--json"]);
      const first = out.length;
      badCode = await run(["| #10 | 1 | (z) | `CRC-N2` | HIGH | x |"], bad.gh, ["--write", "--json"]);
      expect(JSON.parse(out.slice(0, first).join("\n")).wrote).toBe("yes");
      expect(JSON.parse(out.slice(first).join("\n")).wrote).toBe("refused");
    } finally {
      console.log = log;
    }
    expect(good.calls).toEqual(["body#10:withIds"]);
    expect(bad.calls).toEqual([]);
    expect(badCode).toBe(REFUSAL_EXIT);
  });
});

/**
 * #2042: `--repair --milestone-prefix <family> --spec <family spec>` places
 * each row's issue in the phase milestone the family's spec puts its
 * criterion in. Opt-in per family (Jason, 2026-11-13): a table mixing
 * families, like ADR-015's, moves only the named family's rows.
 */
describe("#2042: --repair places a milestone from the Phase column, per family", () => {
  function spy(state: Record<number, Partial<IssueState>> = {}) {
    const calls: string[] = [];
    const gh: PlanIssuesGitHub = {
      readIssue: async (_r, number) => ({ number, body: "Body.", milestone: null, blockedBy: [], blocking: [], ...state[number] }),
      setBody: async (_r, n) => void calls.push(`body#${n}`),
      clearMilestone: async (_r, n) => void calls.push(`clear#${n}`),
      removeBlockedBy: async () => {},
      milestones: async () => LIVE_MILESTONES,
      setMilestone: async (_r, n, title) => void calls.push(`place#${n}:${title}`),
    };
    return { gh, calls };
  }

  async function run(rows: string[], gh: PlanIssuesGitHub, extra: string[], spec = FAMILY_SPEC) {
    const dir = mkdtempSync(join(tmpdir(), "rg-plan-issues-2042-"));
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      mkdirSync(join(dir, "specs"));
      writeFileSync(join(dir, "specs", "FAM-SPEC.md"), spec);
      writeFileSync(join(dir, "PLAN.md"), plan(rows));
      const code = await planIssuesMain(["--repair", "PLAN.md", "--repo", "o/r", "--project-root", dir, ...extra], gh);
      return { code, out: out.join("\n") };
    } finally {
      console.log = log;
      console.error = err;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const FAMILY = ["--milestone-prefix", "Fam", "--spec", "specs/FAM-SPEC.md"];
  const IN_FAMILY = "| #10 | 6 | (a) | `ZZ-1` | HIGH | placed in Phase 6 |";
  const OTHER_FAMILY = "| #11 | 6 | (a) | `CRC-N2` | HIGH | another family's criterion |";

  test("a row whose criterion the family spec places in Phase 6 moves into that milestone", async () => {
    const s = spy();
    const r = await run([IN_FAMILY], s.gh, [...FAMILY, "--write"]);
    expect(r.code, r.out).toBe(0);
    expect(s.calls).toEqual(["body#10", "place#10:Fam Phase 6 — the one"]);
  });

  test("another family's row in the same table is left alone, and says why", async () => {
    // The family filter. Placing every row from its Phase column alone would
    // move #11 into `Fam Phase 6` too, which is ADR-015's #1355 case.
    const s = spy();
    const r = await run([IN_FAMILY, OTHER_FAMILY], s.gh, [...FAMILY, "--write"]);
    expect(r.code, r.out).toBe(0);
    expect(s.calls.filter(c => c.startsWith("place#"))).toEqual(["place#10:Fam Phase 6 — the one"]);
    expect(r.out).toContain("#11");
    expect(r.out).toMatch(/#11 .*not placed in a Fam phase/);
  });

  test("a phase with no milestone refuses the run before anything is written", async () => {
    const s = spy();
    const r = await run([IN_FAMILY, "| #12 | 7 | (a) | `ZZ-3` | HIGH | Phase 7 has no milestone |"], s.gh, [...FAMILY, "--write"]);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(s.calls, "a write went out from a run that refused").toEqual([]);
    expect(r.out).toContain("Fam Phase 7");
  });

  test("a Phase column that disagrees with the spec refuses the run before anything is written", async () => {
    const s = spy();
    const r = await run(["| #13 | 5 | (a) | `ZZ-1` | HIGH | the plan says 5, the spec says 6 |"], s.gh, [...FAMILY, "--write"]);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(s.calls).toEqual([]);
    expect(r.out).toContain("Phase 6");
  });

  test("a row mixing families, or splitting phases, is refused rather than half-placed", async () => {
    for (const [row, says] of [
      ["| #14 | 6 | (a) | `ZZ-1`, `CRC-N2` | HIGH | two families |", "from outside it"],
      ["| #15 | 6 | (a) | `ZZ-1`, `ZZ-2` | HIGH | two phases |", "Phase 6 and Phase 5"],
    ] as const) {
      const s = spy();
      const r = await run([row], s.gh, [...FAMILY, "--write"]);
      expect(r.code, row).toBe(REFUSAL_EXIT);
      expect(s.calls, row).toEqual([]);
      expect(r.out, row).toContain(says);
    }
  });

  test("a row whose body edit is refused is not placed either", async () => {
    // Review of #2069: the milestone moved while the criteria section stayed
    // ambiguous, so the tracker was half-applied.
    const twice = "x\n\n## Criteria this serves\n\nZZ-1\n\n## Criteria this serves\n";
    const s = spy({ 10: { body: twice } });
    const r = await run([IN_FAMILY], s.gh, [...FAMILY, "--write"]);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(s.calls.filter(c => c.startsWith("place#")), r.out).toEqual([]);
  });

  test("a criterion in the family spec with no phase is named as that, never as another family", async () => {
    // Review of #2069: `Blocked`, `Done` and the other non-phase placements
    // never reach a milestone action, so they read as "outside the family".
    const mixed = await run(["| #16 | 6 | (a) | `ZZ-1`, `ZZ-4` | HIGH | one phased, one blocked |"], spy().gh, [...FAMILY, "--write"]);
    expect(mixed.code).toBe(REFUSAL_EXIT);
    expect(mixed.out).toContain("ZZ-4");
    expect(mixed.out).toContain("no phase");
    expect(mixed.out).not.toContain("from outside it");
    const s = spy();
    const alone = await run(["| #17 | 6 | (a) | `ZZ-4` | HIGH | blocked only |"], s.gh, [...FAMILY, "--write"]);
    expect(alone.code, alone.out).toBe(0);
    expect(s.calls.filter(c => c.startsWith("place#"))).toEqual([]);
    expect(alone.out).toMatch(/#17 .*no phase/);
  });

  test("#2072: an unsound family placement table refuses the run before anything is read or written", async () => {
    // plan-spec and board-snapshot refuse all three; a doubled id otherwise
    // resolves to whichever phase row comes last.
    const row = "| #18 | 7 | (a) | `ZZ-1` | HIGH | which phase? |";
    for (const [name, spec, says] of [
      ["doubled", FAMILY_SPEC.replace("| **Phase 7** | ZZ-3 |", "| **Phase 7** | ZZ-3, ZZ-1 |"), "ZZ-1 is placed twice"],
      ["unknown", FAMILY_SPEC.replace("| **Phase 7** | ZZ-3 |", "| **Phase 7** | ZZ-3, ZZ-9 |"), "ZZ-9"],
      ["unrecognised", FAMILY_SPEC.replace("| **Blocked — needs a second person** |", "| **Someday** |"), "Someday"],
    ] as const) {
      const s = spy();
      let reads = 0;
      const counted: PlanIssuesGitHub = { ...s.gh, readIssue: async (r, n) => (reads++, s.gh.readIssue(r, n)) };
      const r = await run([row], counted, [...FAMILY, "--write"], spec);
      expect(r.code, name).toBe(REFUSAL_EXIT);
      expect(s.calls, name).toEqual([]);
      expect(reads, `${name}: an issue was read after the spec was known unsound`).toBe(0);
      expect(r.out, name).toContain(says);
    }
  });

  test("an issue already in its milestone is left as it is", async () => {
    const s = spy({ 10: { milestone: "Fam Phase 6 — the one", body: annotatedBody("Body.", ["ZZ-1"]) } });
    const r = await run([IN_FAMILY], s.gh, [...FAMILY, "--write"]);
    expect(r.code, r.out).toBe(0);
    expect(s.calls).toEqual([]);
  });

  test("without --milestone-prefix nothing moves, and the run says the Phase column was not applied", async () => {
    const s = spy();
    const r = await run([IN_FAMILY], s.gh, ["--write"]);
    expect(r.code, r.out).toBe(0);
    expect(s.calls).toEqual(["body#10"]);
    expect(r.out).toContain("Phase column was not applied");
  });

  test("--milestone-prefix without --spec is refused by name, and nothing is read or written", async () => {
    const s = spy();
    const r = await run([IN_FAMILY], s.gh, ["--milestone-prefix", "Fam", "--write"]);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(s.calls).toEqual([]);
    expect(r.out).toContain("--spec");
  });

  test("without --write the placement is reported and nothing is called", async () => {
    const s = spy();
    const r = await run([IN_FAMILY], s.gh, FAMILY);
    expect(r.code, r.out).toBe(0);
    expect(s.calls).toEqual([]);
    expect(r.out).toContain("Fam Phase 6 — the one");
  });
});

/**
 * SC-2779: an open issue moves into the phase milestone its criteria hold,
 * read from every opted-in spec (ADR-018 Decision 4, narrowed by ADR-019
 * Decision 3). `issuePlacement` in lib/issue-repair.ts is the one decider;
 * `plan-issues --place` is the run that applies it.
 */
describe("SC-2779: an issue moves into the phase milestone its criteria hold", () => {
  const FAM: PlacingFamily = {
    prefix: "Fam",
    stated: ["ZZ-1", "ZZ-2", "ZZ-3", "ZZ-4"],
    placements: new Map([
      ["ZZ-2", "Phase 5"],
      ["ZZ-1", "Phase 6"],
      ["ZZ-3", "Phase 7"],
      ["ZZ-4", "Blocked — needs a second person"],
    ]),
    milestones: new Map([
      [5, "Fam Phase 5 — earlier"],
      [6, "Fam Phase 6 — the one"],
    ]),
  };
  const OTHER: PlacingFamily = {
    prefix: "Other",
    stated: ["YY-1"],
    placements: new Map([["YY-1", "Phase 6"]]),
    milestones: new Map([[6, "Other Phase 6 — elsewhere"]]),
  };
  const at = (body: string, milestone: string | null = null) => issuePlacement({ title: "t", body, milestone }, [FAM, OTHER]);

  test("no milestone, criteria in one phase: moved into that phase's milestone", () => {
    expect(at("Serves ZZ-1.")).toEqual(expect.objectContaining({ kind: "move", milestone: "Fam Phase 6 — the one" }));
  });

  test("a different milestone of the same family: moved, the narrowing ADR-019 Decision 3 made", () => {
    expect(at("Serves ZZ-2.", "Fam Phase 6 — the one")).toEqual(
      expect.objectContaining({ kind: "move", milestone: "Fam Phase 5 — earlier" }),
    );
  });

  test("already in the phase its criteria hold: stays", () => {
    expect(at("Serves ZZ-1.", "Fam Phase 6 — the one").kind).toBe("stay");
  });

  test("no milestone, criteria in two phases of one family: the LOWEST", () => {
    expect(at("Serves ZZ-1 and ZZ-2.")).toEqual(expect.objectContaining({ kind: "move", milestone: "Fam Phase 5 — earlier" }));
  });

  test("a milestone, criteria in two phases: never moved, and said why", () => {
    const m = at("Serves ZZ-1 and ZZ-2.", "Fam Phase 6 — the one");
    expect(m.kind).toBe("left");
    expect("why" in m && m.why).toContain("Phase 5 and Phase 6");
  });

  test("criteria from two families: left where it is, with or without a milestone", () => {
    for (const milestone of [null, "Fam Phase 6 — the one"]) {
      const m = at("Serves ZZ-1 and YY-1.", milestone);
      expect(m.kind, String(milestone)).toBe("left");
      expect("why" in m && m.why, String(milestone)).toContain("do not compare across specs");
    }
  });

  test("a milestone that is not one of the family's phases: never moved", () => {
    for (const milestone of ["Other Phase 6 — elsewhere", "Machinery"]) {
      const m = at("Serves ZZ-1.", milestone);
      expect(m.kind, milestone).toBe("left");
      expect("why" in m && m.why, milestone).toContain(`"${milestone}"`);
    }
  });

  test("an issue that says it serves no criterion is not placed by the ids it mentions", () => {
    // #2307 on 2026-11-17: cited two engine criteria in passing, said it serves
    // none, and would otherwise have gone into a finished phase.
    // #4902: an id in passing is not on a fixed form, so it is not read at all and the issue names none.
    expect(at("Unlike ZZ-1, this serves no criterion.").kind).toBe("none");
    // Named on a fixed form and declaring none, the declaration still wins over the id.
    const m = at("## Criteria this serves\n\nZZ-1\n\nThis serves no criterion.");
    expect(m.kind).toBe("left");
    expect("why" in m && m.why).toContain("serves no criterion");
  });

  test("a criterion placed outside every phase stops the move, named", () => {
    for (const body of ["Serves ZZ-1 and ZZ-4.", "Serves ZZ-4."]) {
      const m = at(body);
      expect(m.kind, body).toBe("left");
      expect("why" in m && m.why, body).toContain("ZZ-4 is placed Blocked");
    }
  });

  test("an id no opted-in spec states neither places nor blocks the move", () => {
    expect(at("Serves ZZ-1, and see QQ-9.")).toEqual(expect.objectContaining({ kind: "move", milestone: "Fam Phase 6 — the one" }));
    expect(at("Only QQ-9.").kind).toBe("none");
  });

  test("the phase it belongs in has no milestone: a refusal, never a created milestone", () => {
    const m = at("Serves ZZ-3.");
    expect(m.kind).toBe("refuse");
    expect("why" in m && m.why).toContain("Fam Phase 7");
  });
});

describe("SC-2779: plan-issues --place reads every opted-in spec and writes only the moves", () => {
  const front = (board: string) => `---\ndoc-type: spec\n${board}---\n\n`;
  const OTHER_SPEC = [
    "# Other",
    "",
    "### Phase 6 — elsewhere",
    "",
    "- [ ] YY-1: lib/y.ts contains [y] — other",
    "",
    "### Phase placement",
    "",
    "| Placement | Criteria | What |",
    "|---|---|---|",
    "| **Phase 6** | YY-1 | elsewhere |",
    "",
  ].join("\n");
  /** A spec that names a prefix but is held back: not a family, so its ids place nothing. */
  const PARKED_SPEC = OTHER_SPEC.replaceAll("YY-1", "XX-1").replace("# Other", "# Parked");
  const TREE: Record<string, string> = {
    "specs/FAM.md": front("board:\n  scope: active\n  prefix: Fam\n") + FAMILY_SPEC,
    "specs/OTHER.md": front("board:\n  scope: active\n  prefix: Other\n") + OTHER_SPEC,
    "specs/PARKED.md": front("board:\n  scope: deferred\n  prefix: Parked\n") + PARKED_SPEC,
  };
  const ISSUES = [
    { number: 30, title: "moves", body: "Serves ZZ-1.", milestone: null },
    { number: 31, title: "moves within its family", body: "Serves ZZ-2.", milestone: "Fam Phase 6 — the one" },
    { number: 32, title: "two families", body: "Serves ZZ-1 and YY-1.", milestone: null },
    { number: 33, title: "held-back spec only", body: "Serves XX-1.", milestone: null },
    { number: 34, title: "in place", body: "Serves YY-1.", milestone: "Other Phase 6 — elsewhere" },
  ];

  async function run(
    extra: string[],
    opts: {
      tree?: Record<string, string>;
      issues?: typeof ISSUES;
      failing?: "milestones" | "openIssues";
      milestones?: typeof LIVE_MILESTONES;
    } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "rg-plan-issues-2779-"));
    const out: string[] = [];
    const calls: string[] = [];
    let issueReads = 0;
    const gh: PlaceGitHub = {
      milestones: async () => {
        if (opts.failing === "milestones") throw new Error("HTTP 502 from the milestones read");
        return opts.milestones ?? LIVE_MILESTONES;
      },
      openIssues: async () => {
        issueReads++;
        if (opts.failing === "openIssues") throw new Error("HTTP 502 from the issues read");
        return opts.issues ?? ISSUES;
      },
      setMilestone: async (_r, n, title) => void calls.push(`place#${n}:${title}`),
    };
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      mkdirSync(join(dir, "specs"));
      for (const [path, text] of Object.entries(opts.tree ?? TREE)) writeFileSync(join(dir, path), text);
      const code = await planIssuesMain(["--place", "--repo", "o/r", "--project-root", dir, ...extra], undefined, undefined, gh);
      return { code, out: out.join("\n"), calls, issueReads };
    } finally {
      console.log = log;
      console.error = err;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** `--families`, with stdout kept apart: it is the only thing the run reads. */
  async function runFamilies(tree: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), "rg-plan-issues-2779-fam-"));
    const stdout: string[] = [];
    const err: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...a: unknown[]) => void stdout.push(a.join(" "));
    console.error = (...a: unknown[]) => void err.push(a.join(" "));
    try {
      mkdirSync(join(dir, "specs"));
      for (const [path, text] of Object.entries(tree)) writeFileSync(join(dir, path), text);
      const code = await planIssuesMain(["--families", "--project-root", dir]);
      return { code, stdout, out: [...stdout, ...err].join("\n") };
    } finally {
      console.log = log;
      console.error = error;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("--write moves exactly the issues the rule moves, and nothing else", async () => {
    const r = await run(["--write"]);
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toStrictEqual(["place#30:Fam Phase 6 — the one", "place#31:Fam Phase 5 — earlier"]);
    expect(r.out).toMatch(/LEFT +#32 .*do not compare across specs/);
  });

  test("a held-back spec is not a family, even naming a prefix", async () => {
    // #33 names only XX-1, which PARKED states. Were PARKED a family, #33
    // would belong in Parked Phase 6, which has no milestone, and the run
    // would refuse.
    const r = await run([]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain("#33");
    expect(r.out).not.toContain("Parked");
  });

  test("without --write the moves are printed and nothing is called", async () => {
    const r = await run([]);
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toStrictEqual([]);
    expect(r.out).toMatch(/MOVE +#30 .*Fam Phase 6 — the one/);
    expect(r.out).toContain("Nothing written");
  });

  test("an issue whose phase has no milestone refuses the run before anything is written", async () => {
    const r = await run(["--write"], { issues: [...ISSUES, { number: 35, title: "unbuilt", body: "Serves ZZ-3.", milestone: null }] });
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.calls, "a write went out from a run that refused").toStrictEqual([]);
    expect(r.out).toContain("Fam Phase 7");
    // Review of #2315: the tally accounts for every open issue the header counts.
    expect(r.out).toContain("6 open issue(s)");
    expect(r.out).toMatch(/2 to move, 1 already placed, 1 left where they are, 1 name no opted-in criterion, 1 refused/);
  });

  test("a family whose table or board: block cannot be read refuses before any issue is read", async () => {
    for (const [name, tree, says] of [
      ["unsound table", { ...TREE, "specs/FAM.md": TREE["specs/FAM.md"]!.replace("| **Phase 7** | ZZ-3 |", "| **Phase 7** | ZZ-3, ZZ-1 |") }, "ZZ-1 is placed twice"],
      ["no table", { ...TREE, "specs/OTHER.md": TREE["specs/OTHER.md"]!.replace("### Phase placement", "### Elsewhere") }, "specs/OTHER.md"],
      ["unreadable board block", { ...TREE, "specs/ODD.md": front("board:\n  scope: someday\n") + OTHER_SPEC.replaceAll("YY-1", "WW-1") }, "specs/ODD.md"],
      ["one prefix twice", { ...TREE, "specs/TWIN.md": front("board:\n  scope: active\n  prefix: Fam\n") + OTHER_SPEC.replaceAll("YY-1", "VV-1") }, "both declare prefix Fam"],
    ] as const) {
      const r = await run(["--write"], { tree });
      expect(r.code, `${name}\n${r.out}`).toBe(REFUSAL_EXIT);
      expect(r.calls, name).toStrictEqual([]);
      expect(r.issueReads, `${name}: issues were read after the families were known unreadable`).toBe(0);
      expect(r.out, name).toContain(says);
    }
  });

  test("a tracker read that fails is UNMEASURED, by name, and nothing is written", async () => {
    // Review of #2315: a rate limit or network blip threw a stack out of main().
    for (const failing of ["milestones", "openIssues"] as const) {
      const r = await run(["--write"], { failing });
      expect(r.code, failing).toBe(REFUSAL_EXIT);
      expect(r.calls, failing).toStrictEqual([]);
      expect(r.out, failing).toContain("UNMEASURED — could not read the tracker");
      expect(r.out, failing).toContain("HTTP 502");
    }
  });

  test("one decider says whether a placement table is sound, for --place and --milestone-prefix alike", () => {
    // Review of #2315: two inline copies would drift, and each flag's own
    // tests would stay green. The refusal text is spelled once, and both
    // flags reach it through the one function.
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "plan-issues.ts"), "utf-8");
    expect(src.split("is placed twice").length - 1).toBe(1);
    expect(src.split("unsoundPlacement(").length - 1, "the definition and its two callers").toBe(3);
  });

  test("--families prints each opted-in family and its spec, for the run to loop over", async () => {
    // The same reading --place takes; a held-back spec is not listed.
    const listed = await runFamilies(TREE);
    expect(listed.code, listed.out).toBe(0);
    expect(listed.stdout).toStrictEqual(["Fam\tspecs/FAM.md", "Other\tspecs/OTHER.md"]);
  });

  test("--families with any other flag is refused, printing no family", async () => {
    // Review of #2315: --json was accepted and ignored, so a script asking for
    // JSON got tab-separated lines with nothing saying so.
    for (const extra of [["--json"], ["--write"], ["--place"]]) {
      const dir = mkdtempSync(join(tmpdir(), "rg-plan-issues-2779-famflags-"));
      const out: string[] = [];
      const log = console.log;
      const error = console.error;
      console.log = (...a: unknown[]) => void out.push(`OUT ${a.join(" ")}`);
      console.error = (...a: unknown[]) => void out.push(a.join(" "));
      try {
        mkdirSync(join(dir, "specs"));
        for (const [path, text] of Object.entries(TREE)) writeFileSync(join(dir, path), text);
        const code = await planIssuesMain(["--families", "--project-root", dir, ...extra]);
        expect(code, extra.join(" ")).toBe(REFUSAL_EXIT);
        expect(out.filter(l => l.startsWith("OUT ")), extra.join(" ")).toStrictEqual([]);
        expect(out.join("\n"), extra.join(" ")).toContain("pass it alone");
      } finally {
        console.log = log;
        console.error = error;
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("--families refuses, printing no family, when a spec cannot be read", async () => {
    const listed = await runFamilies({ ...TREE, "specs/ODD.md": front("board:\n  scope: someday\n") + OTHER_SPEC.replaceAll("YY-1", "WW-1") });
    expect(listed.code).toBe(REFUSAL_EXIT);
    expect(listed.stdout).toStrictEqual([]);
    expect(listed.out).toContain("specs/ODD.md");
  });

  test("--place with another plan's flags is refused by name", async () => {
    for (const extra of [["--repair", "PLAN.md"], ["--milestone-prefix", "Fam"], ["--spec", "specs/FAM.md"]]) {
      const r = await run(extra);
      expect(r.code, extra.join(" ")).toBe(REFUSAL_EXIT);
      expect(r.issueReads, extra.join(" ")).toBe(0);
      expect(r.out, extra.join(" ")).toContain("--place reads every opted-in spec itself");
    }
  });
});

/**
 * SC-2832: an issue is placed from its criterion when it is opened or edited
 * (ADR-035 row 2). `plan-issues --place --issue <N>` is the run the generated
 * `criterion-label.yml` calls on those events: the named issue alone, by the
 * same decider the push to `specs/` runs, and never into a closed milestone.
 */
describe("SC-2832: plan-issues --place --issue places one issue, and never into a closed milestone", () => {
  const FAM: PlacingFamily = {
    prefix: "Fam",
    stated: ["ZZ-1", "ZZ-2"],
    placements: new Map([
      ["ZZ-2", "Phase 5"],
      ["ZZ-1", "Phase 6"],
    ]),
    milestones: new Map([
      [5, "Fam Phase 5 — earlier"],
      [6, "Fam Phase 6 — the one"],
    ]),
    closedPhases: new Set([5]),
  };
  const at = (body: string, milestone: string | null = null) => issuePlacement({ title: "t", body, milestone }, [FAM]);

  test("SC-2832: a phase whose milestone is closed is never a target: left, and the closed milestone named", () => {
    for (const milestone of [null, "Fam Phase 6 — the one"]) {
      const m = at("Serves ZZ-2.", milestone);
      expect(m.kind, String(milestone)).toBe("left");
      expect("why" in m && m.why, String(milestone)).toContain('"Fam Phase 5 — earlier" is closed');
    }
  });

  test("SC-2832: an open phase still moves, and an issue already in a closed phase's milestone stays", () => {
    expect(at("Serves ZZ-1.").kind).toBe("move");
    expect(at("Serves ZZ-2.", "Fam Phase 5 — earlier").kind).toBe("stay");
  });

  test("SC-2832: an issue in a closed duplicate of an open phase's milestone is moved to the open one", () => {
    const m = at("Serves ZZ-1.", "Fam Phase 6 — old");
    expect(m.kind).toBe("move");
    expect("milestone" in m && m.milestone).toBe("Fam Phase 6 — the one");
  });

  test("SC-2832: a repair row is never placed into a closed milestone, as --place never is", () => {
    const plan = [
      { phase: 2, title: "Fam Phase 2 — x", criteria: ["ZZ-1"], existing: { number: 9, title: "Fam Phase 2 — x", description: null, state: "closed" } },
    ] as unknown as Parameters<typeof rowPlacement>[1];
    const row = { issue: 12, phase: 2, criteria: ["ZZ-1"] } as unknown as Parameters<typeof rowPlacement>[0];
    const p = rowPlacement(row, plan, "Fam", new Set(["ZZ-1"]));
    expect(p.kind).toBe("refuse");
    expect("why" in p && p.why).toContain("is closed");
  });

  test("SC-2832: a milestone with no phase in its title is never moved, so a focus milestone survives an edit", () => {
    const m = at("Serves ZZ-1.", "Focus: hooks");
    expect(m.kind).toBe("left");
    expect("why" in m && m.why).toContain('"Focus: hooks"');
  });

  const front = (board: string) => `---\ndoc-type: spec\n${board}---\n\n`;
  const TREE: Record<string, string> = { "specs/FAM.md": front("board:\n  scope: active\n  prefix: Fam\n") + FAMILY_SPEC };
  const ISSUES = [
    { number: 30, title: "moves", body: "Serves ZZ-1.", milestone: null },
    { number: 31, title: "also moves", body: "Serves ZZ-1.", milestone: null },
    { number: 35, title: "unbuilt phase", body: "Serves ZZ-3.", milestone: null },
  ];

  async function run(extra: string[], milestones: typeof LIVE_MILESTONES & { state?: string }[] = LIVE_MILESTONES, issues = ISSUES) {
    const dir = mkdtempSync(join(tmpdir(), "rg-plan-issues-2832-"));
    const out: string[] = [];
    const calls: string[] = [];
    const gh: PlaceGitHub = {
      milestones: async () => milestones,
      openIssues: async () => issues,
      setMilestone: async (_r, n, title) => void calls.push(`place#${n}:${title}`),
    };
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      mkdirSync(join(dir, "specs"));
      for (const [path, text] of Object.entries(TREE)) writeFileSync(join(dir, path), text);
      const code = await planIssuesMain(["--place", "--repo", "o/r", "--project-root", dir, ...extra], undefined, undefined, gh);
      return { code, out: out.join("\n"), calls };
    } finally {
      console.log = log;
      console.error = err;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("SC-2832: --issue places that issue alone, though another open issue would move too", async () => {
    const issues = ISSUES.filter(i => i.number !== 35);
    const r = await run(["--issue", "31", "--write"], LIVE_MILESTONES, issues);
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toStrictEqual(["place#31:Fam Phase 6 — the one"]);
  });

  test("SC-2832: where another issue would refuse, the named issue is still placed", async () => {
    // #35 belongs in Fam Phase 7, which has no milestone: the whole-board run refuses.
    expect((await run(["--write"])).code).toBe(REFUSAL_EXIT);
    const r = await run(["--issue", "30", "--write"]);
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toStrictEqual(["place#30:Fam Phase 6 — the one"]);
  });

  test("SC-2832: when the named issue's own phase has no milestone, the run refuses, names the phase, and writes nothing", async () => {
    const r = await run(["--issue", "35", "--write"]);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.calls).toStrictEqual([]);
    expect(r.out).toContain("Fam Phase 7");
  });

  test("SC-2832: a closed milestone, read from the tracker, is left where it is and named — never moved into, never a refusal", async () => {
    const closed = LIVE_MILESTONES.map(m => (m.number === 2 ? { ...m, state: "closed" as const } : m));
    const r = await run(["--issue", "30", "--write"], closed);
    expect(r.code, r.out).toBe(0);
    expect(r.calls, "moved an issue into a closed milestone").toStrictEqual([]);
    expect(r.out).toMatch(/LEFT +#30 .*"Fam Phase 6 — the one" is closed/);
  });

  test("SC-2832: two milestones for one phase, the closed one listed last: the open one is the target", async () => {
    // Review of #3317: the later milestone used to win the phase, so a closed duplicate hid the open one.
    const both = [
      ...LIVE_MILESTONES.filter(m => m.number !== 2),
      { number: 2, title: "Fam Phase 6 — the one", description: null, state: "open" as const },
      { number: 9, title: "Fam Phase 6 — old", description: null, state: "closed" as const },
    ];
    const r = await run(["--issue", "30", "--write"], both);
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toStrictEqual(["place#30:Fam Phase 6 — the one"]);
  });

  test("SC-2832: a number that is not an open issue places nothing and says so", async () => {
    const r = await run(["--issue", "999", "--write"]);
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toStrictEqual([]);
    expect(r.out).toContain("#999 is not an open issue");
  });

  test("SC-2832: --issue is a number, and only a --place flag", async () => {
    for (const extra of [["--issue", "abc"], ["--issue", "0"], ["--issue", "1.5"]]) {
      expect((await run(extra)).code, extra.join(" ")).toBe(REFUSAL_EXIT);
    }
    const r = await planIssuesMain(["--issue", "30", "--repo", "o/r"]);
    expect(r).toBe(REFUSAL_EXIT);
  });
});

/**
 * #2953: the closed-titles read keeps a closed issue the plan filed. Before,
 * it kept only a trusted author's, so ADR-029's #2930 to #2932 (closed,
 * completed, filed by the workflow bot) planned as `create` on any re-run.
 */
describe("#2953: the closed-titles read keeps a closed issue the plan filed", () => {
  const footer = `${PLANNED_ISSUE_FOOTER}docs/adr/ADR-029.md\` from a reviewed plan.`;
  // One line per issue, as the read's jq prints it.
  const line = (...f: unknown[]) => JSON.stringify(f);
  const out = [
    line(2930, "row one", "completed", "NONE", "github-actions[bot]", "Bot", `body\n\n---\n\n${footer}`),
    line(2931, "row two", "completed", "NONE", "github-actions[bot]", "Bot", `x\n\n---\n\n${footer}`),
    line(2932, "row three", "completed", "NONE", "github-actions[bot]", "Bot", `x\n\n---\n\n${footer}`),
    line(9001, "a stranger's copy", "completed", "NONE", "someone", "User", `x\n${footer}`),
    line(9002, "row four", "not_planned", "NONE", "github-actions[bot]", "Bot", `x\n${footer}`),
    line(9003, "the owner's", "completed", "OWNER", "hornjason", "User", null),
  ].join("\n");

  test("closed: the plan's finished issues and a trusted author's are kept; a stranger's and an unfinished one are not", () => {
    expect([...issueTitleMap(out, "closed").entries()]).toEqual([
      ["row one", 2930],
      ["row two", 2931],
      ["row three", 2932],
      ["the owner's", 9003],
    ]);
  });

  test("the plan's bot login is the one lib/github.ts names, so #2901's rule and this one cannot drift apart", () => {
    expect(PLAN_BOT_LOGIN).toBe(WORKFLOW_BOT_LOGIN);
  });

  test("open: every issue is kept, whoever wrote it, as before", () => {
    expect(issueTitleMap(out, "open").size).toBe(6);
  });

  test("the live read asks GitHub for the author's login and type and the body, in the order the parser reads them", () => {
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "plan-issues.ts"), "utf-8");
    expect(src).toContain("[.number, .title, .state_reason, .author_association, .user.login, .user.type, .body]");
  });
});

/**
 * #3014: the `--decompose` dry run's JSON carries the parse. Before, it
 * printed counts only, `edges` filled only by `--write`, and a tracker read
 * that failed dropped the parse entirely, so the review evidence for an ADR
 * pull request could not show how a Blocked by cell was split.
 */
describe("#3014: the --decompose --json dry run carries the planned rows and edges", () => {
  const FIRST = "the first planned outcome here";
  const SECOND = "the second planned outcome here";
  const THIRD = "the third planned outcome here";
  /** An ADR whose Decomposition table has a two-blocker cell and a one-blocker cell. */
  const ADR = [
    "# ADR-999: a fixture decision",
    "",
    "## Decomposition",
    "",
    "| Criterion | Outcome | Files | Milestone | Blocked by |",
    "|---|---|---|---|---|",
    `| ZZ-1 | ${FIRST} | lib/a.ts | Phase 6 | — |`,
    `| ZZ-2 | ${SECOND} | lib/b.ts, lib/c.ts | Phase 6 | ${FIRST} |`,
    `| ZZ-3 | ${THIRD} | lib/d.ts | — | #77, ${SECOND} |`,
    "",
  ].join("\n");
  const ROWS = [
    { criterion: "ZZ-1", title: FIRST, milestone: "Phase 6", files: ["lib/a.ts"] },
    { criterion: "ZZ-2", title: SECOND, milestone: "Phase 6", files: ["lib/b.ts", "lib/c.ts"] },
    { criterion: "ZZ-3", title: THIRD, milestone: null, files: ["lib/d.ts"] },
  ];
  const EDGES = [
    { blocked: SECOND, blocker: FIRST },
    { blocked: THIRD, blocker: "#77" },
    { blocked: THIRD, blocker: SECOND },
  ];
  const TRACKER_DOWN = "HTTP 403: Resource not accessible by integration";

  /** A tracker that holds Phase 6 and an open #77, and refuses every write. */
  function tracker(over: Partial<DecomposeGitHub> = {}): DecomposeGitHub {
    return {
      openTitles: async () => new Map(),
      closedTitles: async () => new Map(),
      milestones: async () => new Set(["Phase 6"]),
      issueStates: async () => new Map([[77, "open" as const]]),
      blockedBy: async () => [],
      create: async () => {
        throw new Error("a dry run must not create");
      },
      addBlockedBy: async () => {
        throw new Error("a dry run must not wire");
      },
      ...over,
    };
  }

  async function dryRun(api: DecomposeGitHub, opts: { specs?: boolean; adr?: string } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "rg-plan-json-3014-"));
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = () => {};
    try {
      if (opts.specs ?? true) {
        mkdirSync(join(dir, "specs"), { recursive: true });
        writeFileSync(
          join(dir, "specs", "FIXTURE-SPEC.md"),
          ["# Fixture", "", "- [ ] ZZ-1: one", "- [ ] ZZ-2: two", "- [ ] ZZ-3: three", ""].join("\n"),
        );
      }
      mkdirSync(join(dir, "docs", "adr"), { recursive: true });
      writeFileSync(join(dir, "docs", "adr", "ADR-999-fixture.md"), opts.adr ?? ADR);
      const code = await planIssuesMain(
        ["--decompose", "docs/adr/ADR-999-fixture.md", "--repo", "o/r", "--project-root", dir, "--json"],
        undefined as never,
        api,
      );
      return { code, payload: JSON.parse(out.join("\n")) as Record<string, any> };
    } finally {
      console.log = log;
      console.error = err;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a two-blocker Blocked by cell prints two edges in planned.edges, a one-blocker cell one", async () => {
    const { code, payload } = await dryRun(tracker());
    expect(code).toBe(0);
    expect(payload.reading).toBe("MEASURED");
    expect(payload.planned.rows).toEqual(ROWS);
    expect(payload.planned.edges).toEqual(EDGES);
    expect(payload.planned.edges.filter((e: { blocked: string }) => e.blocked === THIRD)).toHaveLength(2);
    expect(payload.planned.edges.filter((e: { blocked: string }) => e.blocked === SECOND)).toHaveLength(1);
  });

  test("the keys it printed before keep their meanings: counts, and `edges` is what --write wired", async () => {
    const { payload } = await dryRun(tracker());
    expect(payload).toMatchObject({
      wouldCreate: 3,
      alreadyOpen: 0,
      alreadyClosed: 0,
      wrote: false,
      created: [],
      edges: [],
      alreadyWired: [],
      failed: [],
    });
  });

  test("a tracker read that fails prints the planned rows and edges beside reading UNMEASURED and its reason", async () => {
    const { code, payload } = await dryRun(
      tracker({
        openTitles: async () => {
          throw new Error(TRACKER_DOWN);
        },
      }),
    );
    expect(code).toBe(REFUSAL_EXIT);
    expect(payload.reading).toBe("UNMEASURED");
    expect(payload.unmeasuredReasons.join("\n")).toContain(TRACKER_DOWN);
    expect(payload.planned.rows).toEqual(ROWS);
    expect(payload.planned.edges).toEqual(EDGES);
  });

  test("every other refusal after the table parsed keeps the parse too", async () => {
    // The criterion ids could not be read: no specs/ under the root.
    const noSpecs = await dryRun(tracker(), { specs: false });
    // The plan does not fit the tracker: Phase 6 is not a milestone there.
    const noFit = await dryRun(tracker({ milestones: async () => new Set() }));
    for (const [name, r, says] of [
      ["no specs", noSpecs, "could not read"],
      ["no milestone", noFit, "Phase 6"],
    ] as const) {
      expect(r.code, name).toBe(REFUSAL_EXIT);
      expect(r.payload.reading, name).toBe("UNMEASURED");
      expect(r.payload.unmeasuredReasons.join("\n"), name).toContain(says);
      expect(r.payload.planned, name).toEqual({ rows: ROWS, edges: EDGES });
    }
  });

  test("a table that did not parse prints no planned key: there is no parse to carry", async () => {
    const { code, payload } = await dryRun(tracker(), {
      adr: ADR.replace(`| ZZ-1 | ${FIRST} | lib/a.ts |`, `| ZZ-1 | ${FIRST} |  |`),
    });
    expect(code).toBe(REFUSAL_EXIT);
    expect(payload.reading).toBe("UNMEASURED");
    expect(payload.rejected.length).toBeGreaterThan(0);
    expect("planned" in payload).toBe(false);
  });
});

/**
 * #3908: `--dry-run` is an explicit spelling of the preview, so a permission
 * rule can allow exactly `plan-issues … --dry-run` and never `--write`. A
 * prefix rule for the bare form also matches the same line with `--write`
 * appended; a flag the line must carry is what makes the rule specific.
 */
describe("#3908: plan-issues --dry-run is the explicit read-only preview", () => {
  async function runRepair(extra: string[]) {
    const calls: string[] = [];
    const gh: PlanIssuesGitHub = {
      readIssue: async (_r, number) => ({ number, body: "Body.", milestone: null, blockedBy: [], blocking: [] }),
      setBody: async (_r, n) => void calls.push(`body#${n}`),
      clearMilestone: async (_r, n) => void calls.push(`clear#${n}`),
      removeBlockedBy: async () => void calls.push("edge"),
      milestones: async () => LIVE_MILESTONES,
      setMilestone: async (_r, n) => void calls.push(`place#${n}`),
    };
    const dir = mkdtempSync(join(tmpdir(), "rg-plan-issues-3908-"));
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      writeFileSync(join(dir, "PLAN.md"), plan([ANNOTATE, DEMOTE]));
      const code = await planIssuesMain(["--repair", "PLAN.md", "--repo", "o/r", "--project-root", dir, ...extra], gh);
      return { code, out: out.join("\n"), calls };
    } finally {
      console.log = log;
      console.error = err;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("--dry-run prints exactly what the bare preview prints and calls no write", async () => {
    const bare = await runRepair([]);
    const dry = await runRepair(["--dry-run"]);
    expect(bare.out, "the bare preview printed nothing, so the comparison below is vacuous").toContain("Nothing written");
    expect(dry.code).toBe(0);
    expect(dry.out).toBe(bare.out);
    expect(dry.calls).toStrictEqual([]);
  });

  test("--dry-run with --write refuses, names both flags, and writes nothing", async () => {
    const r = await runRepair(["--dry-run", "--write"]);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.out).toContain("--dry-run");
    expect(r.out).toContain("--write");
    // Exit 2 is also what an unknown flag returns: the refusal is this one's own.
    expect(r.out).not.toContain("Unknown option");
    expect(r.out).toContain("cannot be combined");
    expect(r.calls, "a write went out from a run that refused").toStrictEqual([]);
  });

  test("the refusal covers --decompose and --place, not only --repair", async () => {
    for (const mode of [["--decompose", "PLAN.md"], ["--place"]]) {
      const out: string[] = [];
      const err = console.error;
      console.error = (...a: unknown[]) => void out.push(a.join(" "));
      let code: number;
      try {
        code = await planIssuesMain([...mode, "--repo", "o/r", "--dry-run", "--write"]);
      } finally {
        console.error = err;
      }
      expect(code, mode.join(" ")).toBe(REFUSAL_EXIT);
      expect(out.join("\n"), mode.join(" ")).toContain("cannot be combined");
    }
  });

  test("every 'Nothing written' line and the usage text name --dry-run", () => {
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "plan-issues.ts"), "utf8");
    const lines = src.split("\n").filter(l => l.includes("Nothing written"));
    expect(lines.length, "the preview lines moved; this census read none").toBe(3);
    for (const l of lines) expect(l).toContain("--dry-run");
    expect(src.match(/const USAGE = `[\s\S]*?`;/)![0]).toContain("[--dry-run | --write]");
  });

  test("the dry-run brief tells a worker to preview with --dry-run", () => {
    for (const rel of ["templates/process/dry-run.md", ".claude/commands/dry-run.md"]) {
      const line = readFileSync(join(import.meta.dir, "..", rel), "utf8").split("\n").find(l => l.includes("plan-issues --decompose"));
      expect(line, rel).toBeDefined();
      expect(line, rel).toContain("--dry-run");
    }
  });
});

/**
 * #4981 (serves SC-2738; does not complete it): an accepted ADR with no
 * Decomposition section has nothing to decompose and exits 0, so the
 * adr-accepted loop goes on; a Decomposition heading with no table, or a
 * malformed one, still reads UNMEASURED and exits 1.
 */
describe("#4981: plan-issues --decompose on an ADR with no Decomposition section", () => {
  const FM = ["---", "status: accepted", "---", "", "# ADR-050: customer identity", "", "## Decision", "", "We decide a thing.", ""];
  const api = (): DecomposeGitHub => ({
    openTitles: async () => new Map(),
    closedTitles: async () => new Map(),
    milestones: async () => new Set<string>(),
    issueStates: async () => new Map(),
    blockedBy: async () => [],
    create: async () => {
      throw new Error("nothing may be created");
    },
    addBlockedBy: async () => {
      throw new Error("nothing may be wired");
    },
  });

  async function run(adr: string, extra: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "rg-nothing-4981-"));
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      mkdirSync(join(dir, "docs", "adr"), { recursive: true });
      writeFileSync(join(dir, "docs", "adr", "ADR-050-fixture.md"), adr);
      const code = await planIssuesMain(
        ["--decompose", "docs/adr/ADR-050-fixture.md", "--repo", "o/r", "--project-root", dir, ...extra],
        undefined as never,
        api(),
      );
      return { code, out: out.join("\n") };
    } finally {
      console.log = log;
      console.error = err;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  for (const extra of [["--dry-run"], ["--write"]]) {
    test(`no Decomposition heading: exits 0 and says nothing to decompose (${extra[0]})`, async () => {
      const r = await run(FM.join("\n"), extra);
      expect(r.out).toContain("nothing to decompose: docs/adr/ADR-050-fixture.md has no Decomposition section");
      expect(r.code).toBe(0);
    });
  }

  test("a Decomposition heading only inside a fence is no heading", async () => {
    const adr = [...FM, "```md", "## Decomposition", "```", ""].join("\n");
    const r = await run(adr, ["--dry-run"]);
    expect(r.out).toContain("nothing to decompose");
    expect(r.code).toBe(0);
  });

  test("an ADR whose H1 title ends in decomposition declares no plan (round 1)", async () => {
    const adr = ["---", "status: accepted", "---", "", "# ADR-050: Service decomposition", "", "## Decision", "", "We decide.", ""].join("\n");
    const r = await run(adr, ["--dry-run"]);
    expect(r.out).toContain("nothing to decompose");
    expect(r.code).toBe(0);
  });

  // #4985 (serves SC-2738; does not complete it): `unreadablePlanHeader` reads a level-1 heading as a title too.
  const OPTIONS = ["| Option | Cost |", "|---|---|", "| a | 1 |", ""];
  test("#4985: an H1 title naming decomposition over a non-plan table exits 0 with the line", async () => {
    const adr = ["---", "status: accepted", "---", "", "# ADR-050: Service decomposition", "", "## Options", "", ...OPTIONS].join("\n");
    const r = await run(adr, ["--dry-run"]);
    expect(r.out).toContain("nothing to decompose: docs/adr/ADR-050-fixture.md has no Decomposition section");
    expect(r.out).not.toContain("UNMEASURED");
    expect(r.code).toBe(0);
  });

  test("#4985: a setext level-1 title naming decomposition over a non-plan table exits 0", async () => {
    const adr = ["Service decomposition", "=====================", "", ...OPTIONS].join("\n");
    const r = await run(adr, ["--dry-run"]);
    expect(r.out).toContain("nothing to decompose");
    expect(r.code).toBe(0);
  });

  test("#4985: a ## Decomposition heading under an H1 title still refuses a non-plan table", async () => {
    const adr = ["# ADR-050: Service decomposition", "", "## Decomposition", "", ...OPTIONS].join("\n");
    const r = await run(adr, ["--dry-run"]);
    expect(r.out).toContain("UNMEASURED");
    expect(r.out).not.toContain("nothing to decompose");
    expect(r.code).toBe(1);
  });

  test("#4985: a bare `# Decomposition` heading (ATX or setext) over a non-plan table is still refused, not read as a title", async () => {
    const table = ["| ID | Outcome | Files |", "|---|---|---|", "| SC-1 | add the login route | lib/login.ts |", ""];
    for (const head of [["# Decomposition", ""], ["# 4. Decomposition plan", ""], ["Decomposition", "=============", ""]]) {
      const r = await run(["---", "status: accepted", "---", "", ...head, ...table].join("\n"), ["--dry-run"]);
      expect(r.out).toContain("UNMEASURED");
      expect(r.out).not.toContain("nothing to decompose");
      expect(r.code).toBe(1);
    }
  });

  test("#4985: a bare level-1 Decomposition heading with bullets and no table reads UNMEASURED, not nothing to decompose (round 2)", async () => {
    for (const head of [["# Decomposition"], ["# 4. Decomposition plan"], ["Decomposition", "============="]]) {
      const r = await run(["---", "status: accepted", "---", "", ...head, "", "- Add the login route", ""].join("\n"), ["--dry-run"]);
      expect(r.out).toContain("UNMEASURED");
      expect(r.out).not.toContain("nothing to decompose");
      expect(r.code).toBe(1);
    }
  });

  // #4991 (serves SC-2738; does not complete it): a non-bare level-1 `# Decomposition: ...` heading is a section,
  // and both heading readers read a level-1 heading and a frontmatter block alike.
  const NOT_CRITERION_FIRST = ["| ID | Outcome | Files |", "|---|---|---|", "| SC-1 | add the login route | lib/login.ts |", ""];
  test("#4991: a non-bare `# Decomposition: ...` heading over a non-Criterion-first plan table reads UNMEASURED (exit 1)", async () => {
    for (const head of [["# Decomposition: the plan", ""], ["# 4. Decomposition of the service", ""], ["Decomposition: the plan", "====================", ""]]) {
      const r = await run(["---", "status: accepted", "---", "", ...head, ...NOT_CRITERION_FIRST].join("\n"), ["--dry-run"]);
      expect(r.out).toContain("UNMEASURED");
      expect(r.out).not.toContain("nothing to decompose");
      expect(r.code).toBe(1);
    }
  });

  test("#4991: unreadablePlanHeader refuses any table under a non-bare level-1 Decomposition heading", () => {
    // Only the section reading refuses this table: it is plan-shaped for nobody (`Option | Cost`).
    for (const head of ["# Decomposition: the plan", "# 4. Decomposition of the service", "Decomposition: the plan\n====================="]) {
      const adr = ["", head, "", "| Option | Cost |", "|---|---|", "| a | 1 |", ""].join("\n");
      expect(unreadablePlanHeader(adr)).toBe("| Option | Cost |");
      expect(declaresADecomposition(adr)).toBe(true);
    }
  });

  // #4998 (serves SC-2738; does not complete it): a non-bare level-1 title's section ends at the next ATX or
  // setext heading of any level, so a non-plan table under a later `##` heading is not refused. A bold-only
  // label has no level, so it never closes the title's section (fails closed); the bare word keeps the whole document.
  test("#4998: a non-bare level-1 Decomposition title's section ends at the next heading, so a `## Options` table is no plan", () => {
    const under = (head: string) => ["", head, "", "## Options", "", "| Option | Cost |", "|---|---|", "| a | 1 |", ""].join("\n");
    for (const head of ["# Decomposition: the plan", "# Decomposition-based routing", "# 4. Decomposition of the service", "Decomposition: the plan\n====================="]) {
      expect(unreadablePlanHeader(under(head))).toBeNull();
      expect(declaresADecomposition(under(head))).toBe(false);
    }
    expect(unreadablePlanHeader(under("# ADR-050: Service decomposition"))).toBeNull();
    // The bare word is a section to the end of the document.
    expect(unreadablePlanHeader(under("# Decomposition"))).toBe("| Option | Cost |");
  });

  test("#4998: every heading style closes a title's section alike: ATX at any level, setext at either", () => {
    const table = ["", "| Option | Cost |", "|---|---|", "| a | 1 |", ""];
    for (const closer of [["## Options"], ["### Options"], ["# Options"], ["Options", "-------"], ["Options", "======="]]) {
      const adr = ["# Decomposition: the plan", "", ...closer, ...table].join("\n");
      expect(unreadablePlanHeader(adr)).toBeNull();
    }
    // And the table straight under the title, before any heading, is still refused.
    expect(unreadablePlanHeader(["# Decomposition: the plan", ...table].join("\n"))).toBe("| Option | Cost |");
  });

  test("#4998: a bold-only label below the title never closes its section, and a plan-shaped table under it is still refused", () => {
    const plan = ["", "| ID | Outcome | Files |", "|---|---|---|", "| SC-1 | add the login route | lib/login.ts |", ""];
    for (const label of ["**Steps**", "**Decomposition plan**", "__Steps__"]) {
      expect(unreadablePlanHeader(["# Decomposition: the plan", "", label, ...plan].join("\n"))).toBe("| ID | Outcome | Files |");
    }
    // A closing heading and then a bold label naming the word opens a section again.
    expect(unreadablePlanHeader(["# Decomposition: the plan", "", "## Options", "", "**Decomposition**", ...plan].join("\n"))).toBe("| ID | Outcome | Files |");
    // A closing heading and then a bold label that does not name it: the table is no plan.
    expect(unreadablePlanHeader(["# Decomposition: the plan", "", "## Options", "", "**Costs**", "", "| Option | Cost |", "|---|---|", "| a | 1 |", ""].join("\n"))).toBeNull();
  });

  test("#4998: a closed title section still refuses a Criterion-first plan-shaped table, and a Decomposition heading opens its own section", () => {
    const criterion = ["", "| Criterion | Outcome |", "|---|---|", "| SC-1 | it works |", ""];
    expect(unreadablePlanHeader(["# Decomposition: the plan", "", "## Options", ...criterion].join("\n"))).toBe("| Criterion | Outcome |");
    const plain = ["", "| Option | Cost |", "|---|---|", "| a | 1 |", ""];
    expect(unreadablePlanHeader(["# Decomposition: the plan", "", "## Options", "", "## Decomposition", ...plain].join("\n"))).toBe("| Option | Cost |");
    // A `## Decomposition` heading inside the title's section runs by its own level: a `###` beneath it stays inside.
    expect(unreadablePlanHeader(["# Decomposition: the plan", "", "## Decomposition", "", "### Details", ...plain].join("\n"))).toBe("| Option | Cost |");
    // The title's section already closed; a later `## Decomposition` section then ends at the next `##`.
    expect(unreadablePlanHeader(["# Decomposition: the plan", "", "## Decomposition", "", "## Options", ...plain].join("\n"))).toBeNull();
  });

  test("#4991: a non-bare level-1 Decomposition title with no table plans nothing: declaresADecomposition is false (ai-review round 2)", () => {
    // No table, so only the heading reader could say true, and a title that merely opens on the word is not a plan.
    for (const head of ["# Decomposition: the plan", "# 4. Decomposition of the service", "Decomposition: the plan\n====================="]) {
      const adr = ["", head, "", "some prose", ""].join("\n");
      expect(unreadablePlanHeader(adr)).toBeNull();
      expect(declaresADecomposition(adr)).toBe(false);
    }
  });

  test("#4991: a bare level-1 heading keeps its whole-document reach beside a non-bare title, in either order", () => {
    const tail = ["", "## Options", "", "| Option | Cost |", "|---|---|", "| a | 1 |", ""];
    for (const heads of [["# Decomposition", "", "# Decomposition: the plan"], ["# Decomposition: the plan", "", "# Decomposition"], ["# Decomposition", "", "# Decomposition: notes"]]) {
      expect(unreadablePlanHeader([...heads, ...tail].join("\n"))).toBe("| Option | Cost |");
    }
  });

  test("#4991: a level-1 title that merely ends in decomposition is still no section", () => {
    const adr = ["# ADR-050: Service decomposition", "", "## Options", "", "| Option | Cost |", "|---|---|", "| a | 1 |", ""].join("\n");
    expect(unreadablePlanHeader(adr)).toBeNull();
    expect(declaresADecomposition(adr)).toBe(false);
  });

  test("#4991: both readers read a level-1 heading alike", () => {
    for (const head of ["# Decomposition", "# Decomposition: the plan", "# 4. Decomposition plan", "# ADR-050: Service decomposition", "## Service decomposition"]) {
      const body = ["", head, "", "| Option | Cost |", "|---|---|", "| a | 1 |", ""].join("\n");
      // Over a non-plan table, `unreadablePlanHeader` refuses exactly when the heading is a section; so must `declaresADecomposition`.
      expect(declaresADecomposition(body)).toBe(unreadablePlanHeader(body) !== null);
    }
  });

  test("#4991: a frontmatter title naming decomposition with no later H1 reads alike in both readers", () => {
    const adr = ["---", "status: accepted", "title: Plan decomposition", "---", "", "| Option | Cost |", "|---|---|", "| a | 1 |", ""].join("\n");
    expect(unreadablePlanHeader(adr)).toBeNull();
    expect(declaresADecomposition(adr)).toBe(false);
  });

  test("a Criterion table with no Outcome or Files column is still refused, not skipped (round 1)", async () => {
    const adr = [...FM, "| Criterion | Task | Owner |", "|---|---|---|", "| SC-1 | do it | me |", ""].join("\n");
    const r = await run(adr, ["--dry-run"]);
    expect(r.out).not.toContain("nothing to decompose");
    expect(r.code).toBe(1);
  });

  test("a 'Decomposition plan' section with bullets and no table reads UNMEASURED (round 2)", async () => {
    const r = await run([...FM, "## Decomposition plan", "", "- add the login route", ""].join("\n"), ["--dry-run"]);
    expect(r.out).toContain("UNMEASURED");
    expect(r.out).not.toContain("nothing to decompose");
    expect(r.code).toBe(1);
  });

  test("a frontmatter key above the closing rule is no setext heading (round 2)", async () => {
    const adr = ["---", "status: accepted", "title: Plan decomposition", "---", "", "# ADR-050: customer identity", "", "We decide.", ""].join("\n");
    const r = await run(adr, ["--dry-run"]);
    expect(r.out).toContain("nothing to decompose");
    expect(r.code).toBe(0);
  });

  test("a Decomposition heading with no table still reads UNMEASURED and exits 1", async () => {
    const r = await run([...FM, "## Decomposition", "", "Prose, no table.", ""].join("\n"), ["--dry-run"]);
    expect(r.out).toContain("UNMEASURED");
    expect(r.out).not.toContain("nothing to decompose");
    expect(r.code).toBe(1);
  });

  test("a Decomposition heading with a malformed table still reads UNMEASURED and exits 1", async () => {
    const adr = [...FM, "## Decomposition", "", "| Criterion | Slice | Files |", "|---|---|---|", "| X-1 | do | a.ts |", ""].join("\n");
    const r = await run(adr, ["--dry-run"]);
    expect(r.out).toContain("UNMEASURED");
    expect(r.out).not.toContain("nothing to decompose");
    expect(r.code).toBe(1);
  });

  test("a table with no Decomposition heading is still handed to the parser", async () => {
    const adr = [...FM, "| Criterion | Slice | Files |", "|---|---|---|", "| X-1 | do | a.ts |", ""].join("\n");
    const r = await run(adr, ["--dry-run"]);
    expect(r.out).not.toContain("nothing to decompose");
    expect(r.out).toContain("UNMEASURED");
    expect(r.code).toBe(1);
  });

  test("a plan table quoted in a fence, with no heading, is not a plan: exits 0", async () => {
    const adr = [...FM, "```md", "| Criterion | Outcome | Files |", "|---|---|---|", "| X-1 | do | a.ts |", "```", ""].join("\n");
    const r = await run(adr, ["--dry-run"]);
    expect(r.out).toContain("nothing to decompose");
    expect(r.code).toBe(0);
  });

  // Every shape of a plan section the reader refuses elsewhere stays red here (review of #4981).
  const STILL_RED: Record<string, string[]> = {
    "bold-only heading": ["**5. Decomposition**", "", "| Slice | Files |", "|---|---|", "| a | a.ts |"],
    "an Issue decomposition heading": ["## Issue decomposition", "", "| Slice | Files |", "|---|---|", "| a | a.ts |"],
    "a plan-shaped table with no heading": ["| Criteria | Outcome | Files |", "|---|---|---|", "| X-1 | do | a.ts |"],
    "a plan table indented four spaces": ["    | Criterion | Outcome | Files |", "    |---|---|---|", "    | X-1 | do | a.ts |"],
    "a numbered 4.2 heading, no table": ["## 4.2 Decomposition", "", "Prose."],
    "a setext heading, no table": ["Decomposition", "---------------", "", "Prose."],
    "a quoted heading, no table": ["> ## Decomposition", "", "Prose."],
  };
  for (const [name, body] of Object.entries(STILL_RED)) {
    test(`${name}: still UNMEASURED, exits 1`, async () => {
      const r = await run([...FM, ...body, ""].join("\n"), ["--dry-run"]);
      expect(r.out).not.toContain("nothing to decompose");
      expect(r.out).toContain("UNMEASURED");
      expect(r.code).toBe(1);
    });
  }

  // #5064: one heading reader. An ADR whose only Decomposition heading is indented four spaces is an
  // indented code block to GFM, so it plans nothing: `declaresADecomposition` and `unreadablePlanHeader`
  // used to disagree (the first trimmed the indent, the second allowed three spaces).
  test("#5064: a Decomposition heading indented four spaces is no heading: exits 0, nothing to decompose", async () => {
    const adr = [...FM, "    ## Decomposition", "", "Prose.", ""].join("\n");
    const r = await run(adr, ["--dry-run"]);
    expect(r.out).toContain("nothing to decompose");
    expect(r.out).not.toContain("UNMEASURED");
    expect(r.code).toBe(0);
  });

  // #5064: every shape a heading takes is decided once. For each, the shape over prose declares a plan exactly
  // when the same shape over a `| Option | Cost |` table makes `unreadablePlanHeader` return that table.
  const HEADING_SHAPES: Record<string, string[]> = {};
  for (const hashes of ["##", "###", "####", "#####", "######"]) {
    HEADING_SHAPES[`ATX ${hashes}`] = [`${hashes} Decomposition`];
    HEADING_SHAPES[`ATX ${hashes} closing hashes`] = [`${hashes} Decomposition ${hashes}`];
  }
  HEADING_SHAPES["ATX numbered 4."] = ["## 4. Decomposition"];
  HEADING_SHAPES["ATX numbered 4)"] = ["## 4) Decomposition"];
  HEADING_SHAPES["quoted ATX"] = ["> ## Decomposition"];
  HEADING_SHAPES["quoted numbered ATX"] = ["> ## 4) Decomposition"];
  HEADING_SHAPES["bold **"] = ["**Decomposition**"];
  HEADING_SHAPES["bold __"] = ["__Decomposition__"];
  HEADING_SHAPES["setext ---"] = ["Decomposition", "---"];
  HEADING_SHAPES["setext ==="] = ["Decomposition", "==="];
  HEADING_SHAPES["bare level 1"] = ["# Decomposition"];
  // Not here, on purpose: `# Decomposition: the plan` over prose declares no plan, and a table under it is refused (below).
  HEADING_SHAPES["level 1 title ending on the word"] = ["# ADR-050: Service decomposition"];
  HEADING_SHAPES["ATX inside a fence"] = ["```md", "## Decomposition", "```"];
  HEADING_SHAPES["a table row over a delimiter row"] = ["| Decomposition | x |", "|---|---|"];
  const TABLE = ["", "| Option | Cost |", "|---|---|", "| a | 1 |"];
  for (const [name, shape] of Object.entries(HEADING_SHAPES)) {
    for (const indent of [0, 3, 4]) {
      test(`#5064: both readers agree on ${name}, indented ${indent}`, () => {
        const pad = " ".repeat(indent);
        const heading = shape.map(l => pad + l);
        const declares = declaresADecomposition([...FM, ...heading, "", "Prose.", ""].join("\n"));
        const refuses = unreadablePlanHeader([...FM, ...heading, ...TABLE, ""].join("\n")) !== null;
        expect(declares).toBe(refuses);
      });
    }
  }
  test("#5064: readHeading reads a heading once, the GFM way", () => {
    expect(readHeading(["    ## Decomposition"], 0)).toBeNull();
    expect(readHeading(["Decomposition", "    ---"], 0)).toBeNull();
    expect(readHeading(["> ## 4) Decomposition"], 0)).toEqual({ level: 2, text: "4) Decomposition" });
    expect(readHeading(["   ### Decomposition ###"], 0)).toEqual({ level: 3, text: "Decomposition" });
    expect(readHeading(["Decomposition", "==="], 0)).toEqual({ level: 1, text: "Decomposition" });
    expect(readHeading(["Decomposition", "---"], 0)).toEqual({ level: 2, text: "Decomposition" });
    expect(readHeading(["**5. Decomposition**"], 0)).toEqual({ level: 7, text: "5. Decomposition" });
    expect(readHeading(["**a | b**"], 0)).toBeNull();
    expect(readHeading(["| Decomposition | x |", "|---|---|"], 0)).toBeNull();
    expect(readHeading(["####### Decomposition"], 0)).toBeNull();
  });

  // Round 1: a plan-shaped header with a one-cell `---` under it is no GFM table, and readHeading reads it as a setext
  // heading; the plan-shape check runs first, so the gate refuses it instead of skipping it as a heading.
  test("#5064: a plan-shaped header line over a one-cell --- is refused, not skipped as a setext heading", () => {
    const adr = [...FM, "## Decomposition", "", "Criterion | Outcome | Files", "---", ""].join("\n");
    expect(unreadablePlanHeader(adr)).toBe("Criterion | Outcome | Files");
    expect(declaresADecomposition(adr)).toBe(true);
  });

  test("#5064: the shape table holds a shape each reader reads and one it does not (it can tell the two apart)", () => {
    const over = (heading: string[]) => ({
      declares: declaresADecomposition([...FM, ...heading, "", "Prose.", ""].join("\n")),
      refuses: unreadablePlanHeader([...FM, ...heading, ...TABLE, ""].join("\n")) !== null,
    });
    expect(over(["## Decomposition"])).toEqual({ declares: true, refuses: true });
    expect(over(["    ## Decomposition"])).toEqual({ declares: false, refuses: false });
    expect(over(["# ADR-050: Service decomposition"])).toEqual({ declares: false, refuses: false });
    // The two predicates differ here on purpose (#4991): the title that opens on the word declares nothing over prose.
    expect(over(["# Decomposition: the plan"])).toEqual({ declares: false, refuses: true });
  });
});
