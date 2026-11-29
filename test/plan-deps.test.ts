/**
 * `lib/spec-deps.ts` — the dependencies planning declared, as `blocked by`
 * edges (#1647, SC-2606, ADR-021).
 *
 * ## Every case asserts MEMBERSHIP, not a count
 *
 * `.claude/rules/checks-must-be-able-to-fail.md`, seventh shape: predict the
 * membership, not just the total. One edge is also what you get from
 * reversing blocked and blocker, or from resolving a title to the wrong one
 * of two issues, and a count cannot see either, so the cases name the pairs.
 *
 * ## And the write cases assert on the CALLS, not the exit code
 *
 * `scripts/plan-spec.ts` shipped a refusal that was computed AFTER its write
 * loop: every milestone was created and the command then exited 1. Nothing
 * reading an exit code can tell that apart from a refusal that stopped
 * something, so the negative cases here record what reached GitHub.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { declaredDependencies, dependencyPlan, groupByBlocked, readDeclaredPlans, unreadPlansThatMatter } from "../lib/spec-deps";
import type { DeclaredPlan, DepEdge, DepIssue } from "../lib/spec-deps";
import type { DecompositionRow } from "../lib/issue-decomposition";
import { familyOf, phaseInFamily } from "../lib/spec-placement";
import { phaseOf } from "../lib/board-mirror";
import { REFUSAL_EXIT, main as planDepsMain, phaseOrderLinks, phaseOrderRemoval } from "../scripts/plan-deps";
import type { PlanDepsGitHub } from "../scripts/plan-deps";

/** One issue, spelled the way the GraphQL read spells it, titled `issue <n>`. */
function iss(
  number: number,
  phase: number | null,
  opts: { state?: string; blockedBy?: number[]; title?: string } = {},
): DepIssue {
  return {
    number,
    title: opts.title ?? `issue ${number}`,
    state: opts.state ?? "OPEN",
    milestone: phase === null ? null : `Convergence Phase ${phase} — whatever it is called`,
    blockedBy: opts.blockedBy ?? [],
  };
}

/** `blocked<-blocker`, so a reversal is visible in the assertion text. */
const keys = (es: readonly { blocked: number; blocker: number }[]): string[] =>
  es.map(e => `${e.blocked}<-${e.blocker}`).sort();

/** One Decomposition row, as the parser returns it. */
const row = (outcome: string, blockedBy: string[] = [], blocks: string[] = []): DecompositionRow => ({
  criterion: "fixture",
  outcome,
  files: ["lib/fixture.ts"],
  milestone: null,
  blockedBy,
  blocks,
  line: 1,
});

const plan1 = (...rows: DecompositionRow[]): DeclaredPlan[] => [{ path: "docs/adr/ADR-900-fixture.md", rows }];

/** `blocked<-blocker` pairs as declared edges, for `dependencyPlan` cases. */
const edges = (...pairs: [number, number][]): DepEdge[] => pairs.map(([blocked, blocker]) => ({ blocked, blocker }));

/**
 * The script seam's plan reader, declaring `blocked<-blocker` pairs: one row
 * per pair, naming its own issue by title (`issue <n>`, as `iss` titles it)
 * and its blocker by `#n`.
 */
function declaring(...pairs: [number, number][]): PlanDepsGitHub["readPlans"] {
  return () => ({ plans: plan1(...pairs.map(([blocked, blocker]) => row(`issue ${blocked}`, [`#${blocker}`]))), unreadable: [] });
}

/**
 * Covers SC-2606 (SPEC-TO-BOARD-PIPELINE-SPEC.md).
 *
 * The criterion used to name `chainAdjacentPhases`, which turned the phase
 * order into links: every issue in a phase blocked by every issue in the
 * phase before. ADR-021 (Jason, 2026-11-18) made phase an order Ready sorts
 * by, and a dependency something planning DECLARES — a `Blocked by` or
 * `Blocks` cell in an accepted ADR's Decomposition table. These cases call
 * `declaredDependencies` directly, so a mutation of it that `dependencyPlan`'s
 * own cases would survive still reddens here.
 */
describe("SC-2606: declaredDependencies is where a dependency comes from", () => {
  test("a row's Blocked by outcome becomes an edge onto the row that names it, in that direction", () => {
    const got = declaredDependencies(
      plan1(row("Alpha does a thing"), row("Beta does a thing", ["Alpha does a thing"])),
      [iss(10, 0, { title: "Alpha does a thing" }), iss(20, 1, { title: "Beta does a thing" })],
    );
    expect(keys(got)).toEqual(["20<-10"]);
    expect(keys(got)).not.toContain("10<-20");
  });

  test("`#n` resolves in both cells, each in its own direction", () => {
    const got = declaredDependencies(plan1(row("Beta does a thing", ["#7"], ["#30"])), [
      iss(7, 0),
      iss(20, 1, { title: "Beta does a thing" }),
      iss(30, 2),
    ]);
    expect(keys(got)).toEqual(["20<-7", "30<-20"]);
  });

  test("phase order is never an edge: two phases with nothing declared yield nothing", () => {
    // The 182 links `chainAdjacentPhases` wrote on Convergence came from
    // exactly this input. Nothing declared is nothing written.
    const issues = [iss(10, 0), iss(11, 0), iss(20, 1), iss(30, 2)];
    expect(declaredDependencies([], issues)).toEqual([]);
    expect(declaredDependencies(plan1(row("issue 20"), row("issue 30")), issues)).toEqual([]);
  });

  test("a CLOSED issue is neither blocked nor a blocker, by title or by number", () => {
    const issues = [iss(7, 0, { state: "CLOSED" }), iss(10, 0, { state: "CLOSED" }), iss(20, 1), iss(21, 1)];
    const got = declaredDependencies(
      plan1(row("issue 20", ["issue 10", "#7"]), row("issue 10", ["#21"]), row("issue 21", [], ["#7"])),
      issues,
    );
    expect(got).toEqual([]);
    // The pair: the same plan with both open writes all four, so the case
    // above is about the state and not a malformed row.
    const open = issues.map(i => ({ ...i, state: "OPEN" }));
    expect(keys(declaredDependencies(
      plan1(row("issue 20", ["issue 10", "#7"]), row("issue 10", ["#21"]), row("issue 21", [], ["#7"])),
      open,
    ))).toEqual(["10<-21", "20<-10", "20<-7", "7<-21"]);
  });

  test("a row whose issue was never filed contributes nothing", () => {
    const got = declaredDependencies(plan1(row("nobody filed this one", ["#10"]), row("issue 20", ["nor this"])), [
      iss(10, 0),
      iss(20, 1),
    ]);
    expect(got).toEqual([]);
  });

  test("a title two open issues share resolves to neither — never the wrong one of two", () => {
    const issues = [iss(10, 0), iss(20, 1, { title: "Twin" }), iss(21, 1, { title: "Twin" })];
    expect(declaredDependencies(plan1(row("Twin", ["#10"])), issues)).toEqual([]);
    expect(declaredDependencies(plan1(row("issue 10", ["Twin"])), issues)).toEqual([]);
    // A `#n` reaches one of the twins exactly: the number is not ambiguous.
    expect(keys(declaredDependencies(plan1(row("issue 10", ["#21"])), issues))).toEqual(["10<-21"]);
  });

  test("plans combine, and one dependency declared twice is one edge", () => {
    const issues = [iss(10, 0), iss(20, 1), iss(30, 2)];
    const got = declaredDependencies(
      [
        { path: "docs/adr/ADR-901-a.md", rows: [row("issue 20", ["#10"])] },
        { path: "docs/adr/ADR-902-b.md", rows: [row("issue 30", ["#20"]), row("issue 10", [], ["#20"])] },
      ],
      issues,
    );
    expect(keys(got)).toEqual(["20<-10", "30<-20"]);
  });

  test("an issue is never its own blocker", () => {
    expect(declaredDependencies(plan1(row("issue 10", ["#10"], ["#10"])), [iss(10, 0)])).toEqual([]);
  });
});

describe("SC-2606: readDeclaredPlans reads accepted ADRs' Decomposition tables, and says which it could not", () => {
  const adr = (status: string, table: string) =>
    `---\ndoc-type: adr\nstatus: ${status}\ncreated: 2026-11-18\n---\n\n# A decision\n\n## Decomposition\n\n${table}\n`;
  const TABLE =
    "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|\n" +
    "| CRC-C2 | the first piece of planned work | lib/a.ts | Phase 3 | — |\n" +
    "| CRC-C2 | the second piece of planned work | lib/b.ts | Phase 3 | the first piece of planned work |";

  test("accepted with a table is read; proposed, or accepted with no table, is not a plan; an unparseable one is named", () => {
    const root = mkdtempSync(join(tmpdir(), "plan-deps-adrs-"));
    try {
      mkdirSync(join(root, "docs", "adr"), { recursive: true });
      writeFileSync(join(root, "docs", "adr", "ADR-001-read.md"), adr("accepted", TABLE));
      writeFileSync(join(root, "docs", "adr", "ADR-002-proposed.md"), adr("proposed", TABLE));
      writeFileSync(join(root, "docs", "adr", "ADR-003-no-table.md"), adr("accepted", "No plan here."));
      writeFileSync(
        join(root, "docs", "adr", "ADR-004-broken.md"),
        adr("accepted", "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|\n| only | three |"),
      );
      writeFileSync(join(root, "docs", "adr", "TEMPLATE.md"), adr("accepted", TABLE));
      const got = readDeclaredPlans(root);
      expect(got.plans.map(p => p.path)).toEqual(["docs/adr/ADR-001-read.md"]);
      expect(got.plans[0]!.rows.map(r => [r.outcome, r.blockedBy])).toEqual([
        ["the first piece of planned work", []],
        ["the second piece of planned work", ["the first piece of planned work"]],
      ]);
      expect(got.unreadable.map(u => u.path)).toEqual(["docs/adr/ADR-004-broken.md"]);
      expect(got.unreadable[0]!.text).toContain("| only | three |");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Review of #2439: an unparseable plan was reported by plan-deps and dropped
  // by board-snapshot, whose reading then said MET over a subset. Every edge
  // needs its row's own issue open, and that row names it by title — so the
  // plans that can still owe a link are exactly the ones naming an open title.
  test("SC-2606: an unparseable plan matters only when an open issue's row could declare a link", () => {
    const issues = [iss(10, 0, { title: "Alpha opens the door" }), iss(20, 0, { title: "Beta is long done", state: "CLOSED" })];
    const u = (path: string, text: string) => ({ path, text });
    expect(
      unreadPlansThatMatter(
        [
          u("ADR-1-open-blocked.md", "| — | Alpha opens the door | lib/a.ts | — | #7 |"),
          u("ADR-2-closed.md", "| — | Beta is long done | lib/b.ts | — | #7 |"),
          u("ADR-3-unfiled.md", "| — | something nobody filed | lib/c.ts | — | #7 |"),
          // ADR-011's row for #1885: open, and its dependency cells are empty.
          u("ADR-4-open-declares-nothing.md", "| — | Alpha opens the door | lib/a.ts | — | — |"),
          u("ADR-5-prose.md", "We may get to Alpha opens the door later."),
          // Conservative: the title in a cell other than the outcome counts.
          u("ADR-6-named-as-blocker.md", "| — | something else entirely | x | — | Alpha opens the door |"),
          u("ADR-7-too-short.md", "| — | Alpha opens the door |"),
          u("ADR-8-blocks.md", "| — | Alpha opens the door | lib/a.ts | — | — | #9 |"),
          // The title is not the outcome cell: an unescaped `|` splits an
          // outcome exactly this way, so a row that cannot be read counts.
          u("ADR-9-not-the-outcome.md", "| — | something else entirely | Alpha opens the door | — | — |"),
        ],
        issues,
      ).map(p => p.path),
    ).toEqual(["ADR-1-open-blocked.md", "ADR-6-named-as-blocker.md", "ADR-7-too-short.md", "ADR-8-blocks.md", "ADR-9-not-the-outcome.md"]);
  });

  test("SC-2606: the title is matched as plan-issues filed it — backticks dropped, an escaped pipe read as a pipe", () => {
    const issues = [iss(10, 0, { title: "fix cells() for a|b inputs" })];
    expect(unreadPlansThatMatter([{ path: "p.md", text: "| — | fix `cells()` for a\\|b inputs | x | — | #3 |" }], issues).map(p => p.path)).toEqual(["p.md"]);
  });

  test("SC-2606: an unparseable plan naming an open issue makes the reading UNMEASURED, naming it", () => {
    const plan = dependencyPlan([iss(10, 0), iss(20, 1)], edges([20, 10]), { unreadPlans: [{ path: "docs/adr/ADR-007-old.md" }] });
    expect(plan.reading).toBe("UNMEASURED");
    expect(plan.unmeasuredReasons.join(" ")).toContain("docs/adr/ADR-007-old.md");
    // The pair: none named, the same input is MEASURED.
    expect(dependencyPlan([iss(10, 0), iss(20, 1)], edges([20, 10]), { unreadPlans: [] }).reading).toBe("MEASURED");
  });

  // #3015, from the round-1 review of #3010: `unreadPlans` is required, like
  // `declared`. An omitted one read as none, so a tree holding an ADR whose
  // plan cannot be read came back MEASURED. Each directive below is a type
  // error `bun run typecheck` counts if the call ever compiles again.
  test("#3015: a caller that omits unreadPlans does not compile, and is never read as a clean plan", () => {
    // @ts-expect-error -- unreadPlans is required: an omitted one is not "none"
    expect(() => dependencyPlan([iss(10, 0), iss(20, 1)], edges([20, 10]))).toThrow();
    // @ts-expect-error -- unreadPlans is required beside the other options too
    expect(() => dependencyPlan([iss(10, 0), iss(20, 1)], edges([20, 10]), { includeClosed: true })).toThrow();
  });

  test("a tree with no docs/adr declares nothing, and that is not a failure", () => {
    const root = mkdtempSync(join(tmpdir(), "plan-deps-no-adrs-"));
    try {
      expect(readDeclaredPlans(root)).toEqual({ plans: [], unreadable: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * #2992: `readDeclaredPlans` compared an ADR's status with `"accepted"` alone,
 * so a status no reader can read meant "not accepted" and the ADR was skipped
 * with no word: whatever links its plan declares were never planned, and the
 * reading said the tracker carried every declared dependency. It is now
 * UNMEASURED by name, whichever issues its rows name, since whether it is
 * accepted at all was never read.
 */
describe("#2992: an ADR whose status no reader can read is UNMEASURED by name, never skipped", () => {
  const TABLE =
    "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|\n" + "| CRC-C2 | the work that waits on issue ten | lib/b.ts | Phase 1 | #10 |";
  // The row names its own issue by its outcome, which is the title it was filed under.
  const waits = () => iss(20, 1, { title: "the work that waits on issue ten" });
  const adr = (status: string, body = TABLE) =>
    `---\ndoc-type: adr\nstatus: ${status}\n---\n\n# A decision\n\n## Decomposition\n\n${body}\n`;
  function tree(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "plan-deps-2992-"));
    mkdirSync(join(root, "docs", "adr"), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, "docs", "adr", name), text);
    return root;
  }
  const reading = (root: string, issues: DepIssue[]) => {
    const got = readDeclaredPlans(root);
    return dependencyPlan(issues, declaredDependencies(got.plans, issues), { unreadPlans: unreadPlansThatMatter(got.unreadable, issues) });
  };

  test("`status: acepted` with a plan table is an UNMEASURED line naming the file and the value", () => {
    const root = tree({
      "ADR-005-typo.md": adr("acepted"),
      // No table: it declares no link whatever its status says, so nothing is owed.
      "ADR-006-typo-no-table.md": adr("acepted", "No plan here."),
      "ADR-007-proposed.md": adr("proposed"),
    });
    try {
      const got = readDeclaredPlans(root);
      expect(got.plans).toEqual([]);
      expect(got.unreadable.map(u => u.path)).toEqual(["docs/adr/ADR-005-typo.md"]);
      expect(got.unreadable[0]!.statusUnmeasured ?? "").toContain('"acepted"');
      const plan = reading(root, [iss(10, 0), waits()]);
      expect(plan.reading).toBe("UNMEASURED");
      const line = plan.unmeasuredReasons.find(r => r.includes("docs/adr/ADR-005-typo.md")) ?? "";
      expect(line).toContain("UNMEASURED");
      expect(line).toContain('"acepted"');
      expect(line, "named as a table that does not parse").not.toContain("do not parse");
      // Even when its rows name no open issue: whether it is accepted was never read.
      expect(reading(root, [iss(30, 0), iss(40, 1)]).reading).toBe("UNMEASURED");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the pair: the same tree with the status corrected is MEASURED, and its declared link is missing", () => {
    const root = tree({ "ADR-005-typo.md": adr("accepted"), "ADR-007-proposed.md": adr("proposed") });
    try {
      expect(readDeclaredPlans(root).unreadable).toEqual([]);
      const plan = reading(root, [iss(10, 0), waits()]);
      expect(plan.reading).toBe("MEASURED");
      expect(keys(plan.missing)).toEqual(["20<-10"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("plan-deps --write over that tree writes nothing and refuses, naming the file", async () => {
    const root = tree({ "ADR-005-typo.md": adr("acepted") });
    const calls: string[] = [];
    const gh: PlanDepsGitHub = {
      createClient: (() => ({}) as never) as PlanDepsGitHub["createClient"],
      readIssues: async () => [iss(10, 0), waits()],
      readPlans: readDeclaredPlans,
      addBlockers: async (_repo, blocked, blockers) => void calls.push(`#${blocked} +${[...blockers].join(",")}`),
    };
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (x: string) => void out.push(String(x));
    console.error = (x: string) => void out.push(String(x));
    let code;
    try {
      code = await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Convergence", "--project-root", root], gh);
    } finally {
      console.log = log;
      console.error = err;
      rmSync(root, { recursive: true, force: true });
    }
    const text = out.join("\n");
    expect(text).toContain("UNMEASURED");
    expect(text).toContain("docs/adr/ADR-005-typo.md");
    expect(text).not.toContain("already carries every declared dependency");
    expect(calls).toEqual([]);
    expect(code).toBe(REFUSAL_EXIT);
  });
});

describe("lib/spec-deps: dependencyPlan sets what was declared against what the tracker carries", () => {
  test("declared and absent is MISSING; declared and present is PRESENT, so a re-run adds nothing", () => {
    const first = dependencyPlan([iss(10, 0), iss(20, 1)], edges([20, 10]), { unreadPlans: [] });
    expect(keys(first.missing)).toEqual(["20<-10"]);
    const second = dependencyPlan([iss(10, 0), iss(20, 1, { blockedBy: [10] })], edges([20, 10]), { unreadPlans: [] });
    expect(second.missing).toEqual([]);
    expect(keys(second.present)).toEqual(["20<-10"]);
    expect(second.extra).toEqual([]);
  });

  test("a link nobody declared is EXTRA and never appears in missing — hand-written, or old phase order", () => {
    // #1481 blocked by #1591 is live, real, and WITHIN a phase. A tool that
    // reconciled by deletion would destroy it.
    const plan = dependencyPlan([iss(10, 0), iss(20, 2), iss(21, 2, { blockedBy: [20] })], edges([20, 10]), { unreadPlans: [] });
    expect(keys(plan.extra)).toEqual(["21<-20"]);
    expect(keys(plan.missing)).toEqual(["20<-10"]);
  });

  test("an issue with no Phase milestone still gets its declared link, and is reported", () => {
    const plan = dependencyPlan([iss(10, 0), iss(20, 1), iss(99, null)], edges([99, 10]), { unreadPlans: [] });
    expect(plan.unphased).toEqual([99]);
    expect(keys(plan.missing)).toEqual(["99<-10"]);
  });

  test("a declared edge whose waiting issue is not considered is not this run's to write", () => {
    // `plan-deps` narrows to one family: the issues that WAIT. The blocker may
    // sit anywhere — here #50 is not in the population at all.
    const plan = dependencyPlan([iss(10, 0), iss(20, 1)], edges([20, 50], [60, 10]), { unreadPlans: [] });
    expect(keys(plan.missing)).toEqual(["20<-50"]);
  });

  test("the same declared edge twice is one write", () => {
    expect(keys(dependencyPlan([iss(10, 0), iss(20, 1)], edges([20, 10], [20, 10]), { unreadPlans: [] }).missing)).toEqual(["20<-10"]);
  });
});

/**
 * #2024 / SC-2617: this repository carries more than one milestone family, and
 * `plan-deps` runs once per family. Until ADR-021 the plan chained phases
 * within a family; now a family's run writes the declared links of the issues
 * that sit in it, whatever family their blockers sit in, and never another
 * family's.
 */
describe("#2024 / SC-2617: a family's run writes its own issues' declared links, and no other family's", () => {
  const fam = (number: number, family: string, phase: number): DepIssue => ({
    number,
    title: `issue ${number}`,
    state: "OPEN",
    milestone: `${family} Phase ${phase} — x`,
    blockedBy: [],
  });

  test("Convergence waits on Pipeline: the Convergence run writes it; Pipeline's own link is not its to write", () => {
    const declared = edges([11, 10], [21, 20], [11, 20]);
    const convergence = [fam(10, "Convergence", 0), fam(11, "Convergence", 1)];
    const plan = dependencyPlan(convergence, declared, { unreadPlans: [] });
    expect(keys(plan.missing)).toEqual(["11<-10", "11<-20"]);
    expect(keys(plan.missing)).not.toContain("21<-20");
  });

  test("a parenthetical phase is not a phase milestone, to every reader at once (#2057)", () => {
    // With one reader of the title (lib/milestone-title.ts) the split cannot
    // occur: the title is not a phase milestone, and the plan says nothing
    // was read.
    const plan = dependencyPlan(
      [
        { number: 30, title: "issue 30", state: "OPEN", milestone: "Release (Phase 3)", blockedBy: [] },
        { number: 40, title: "issue 40", state: "OPEN", milestone: "Docs (Phase 4)", blockedBy: [] },
      ],
      [],
      { unreadPlans: [] },
    );
    expect(plan.reading).toBe("UNMEASURED");
    expect(plan.unmeasuredReasons.join(" ")).toContain("NONE carries a Phase milestone");
    expect(phaseOf("Release (Phase 3)")).toBeNull();
    expect(familyOf("Release (Phase 3)")).toBeNull();
  });

  test("familyOf reads the same grammar as phaseInFamily, so the two cannot disagree", () => {
    // The last title says "Phase" twice: the family ends at the FIRST one.
    expect(familyOf("Pipeline Phase 6 — starts after Phase 5 ships")).toBe("Pipeline");
    for (const title of [
      "Pipeline Phase 6 — the board's state is a reading",
      "Convergence Phase 0",
      "Engine X Phase 12 — y",
      "Pipeline Phase 6 — starts after Phase 5 ships",
    ]) {
      const family = familyOf(title);
      expect(family, title).not.toBeNull();
      expect(phaseInFamily(title, family!), title).toBe(phaseOf(title));
    }
    // The stated exception: the unprefixed family has no `phaseInFamily`
    // reading, because that function takes a prefix and `""` is not one.
    expect(familyOf("Phase 2 — x")).toBe("");
    expect(phaseInFamily("Phase 2 — x", "")).toBeNull();
    expect(familyOf("Convergence Machinery")).toBeNull();
    expect(familyOf(null)).toBeNull();
  });
});

/**
 * The WHOLE class of degenerate readings, as one table.
 *
 * Four review rounds each found a different input that walked between two
 * hand-written guards — the last was `phases.length === 0`, where issues
 * exist and the command printed *"the tracker already carries the phase
 * order"* about a board it could not read. So the cases below enumerate every
 * route to a reading that could not be taken, and the last is the negative
 * control: the only input that must reach none of them.
 */
describe("lib/spec-deps: every reading that could not be taken is UNMEASURED", () => {
  const cases: [string, DepIssue[], { includeClosed?: boolean }, string][] = [
    ["nothing read", [], {}, "failed fetch"],
    [
      "read, but nothing considered — every issue closed",
      [iss(10, 0, { state: "CLOSED" }), iss(20, 1, { state: "CLOSED" })],
      {},
      "none was considered",
    ],
    [
      "considered, but NOT ONE carries a Phase milestone",
      [iss(10, null), iss(20, null), iss(30, null)],
      {},
      "NONE carries a Phase milestone",
    ],
  ];
  for (const [name, issues, opts, reason] of cases) {
    test(`${name} is UNMEASURED, and says which`, () => {
      const plan = dependencyPlan(issues, edges([20, 10]), { ...opts, unreadPlans: [] });
      expect(plan.reading).toBe("UNMEASURED");
      expect(plan.unmeasuredReasons.join(" ")).toContain(reason);
    });
  }

  // #2239 gave one phase its own reading, NOTHING_TO_SEQUENCE, because one
  // phase states no PHASE order. The plan is no longer phase order, so one
  // phase is an ordinary sound read and its links are what was declared.
  test("SC-2606: one phase over a sound read is MEASURED, and its declared link is still written", () => {
    const plan = dependencyPlan([iss(10, 0), iss(11, 0)], edges([11, 10]), { unreadPlans: [] });
    expect(plan.reading).toBe("MEASURED");
    expect(plan.unmeasuredReasons).toEqual([]);
    expect(keys(plan.missing)).toEqual(["11<-10"]);
    expect(plan.phases).toEqual([0]);
  });

  test("THE NEGATIVE CONTROL: a considered, phased, fully read set reads MEASURED", () => {
    // Without this, every case above passes against a function that refuses
    // unconditionally — green rows witnessing nothing.
    const plan = dependencyPlan([iss(10, 0), iss(20, 1)], edges([20, 10]), { unreadPlans: [] });
    expect(plan.reading).toBe("MEASURED");
    expect(keys(plan.missing)).toEqual(["20<-10"]);
  });

  test("the unphased case is NOT the same as the no-issues case — the reasons differ", () => {
    const empty = dependencyPlan([], [], { unreadPlans: [] }).unmeasuredReasons.join(" ");
    const unphased = dependencyPlan([iss(10, null)], [], { unreadPlans: [] }).unmeasuredReasons.join(" ");
    expect(unphased).not.toBe(empty);
    expect(unphased).toContain("plan-spec has not run");
  });

  test("a TRUNCATED blocker list refuses even when everything else is sound", () => {
    // A live edge list the reader could not see the end of: an edge past the
    // page boundary would read as missing and be written again.
    const plan = dependencyPlan(
      [iss(10, 0), { ...iss(20, 1), blockedBy: [10], blockedByTruncated: true }],
      edges([20, 10]),
      { unreadPlans: [] },
    );
    expect(plan.reading).toBe("UNMEASURED");
    expect(plan.unmeasuredReasons.join(" ")).toContain("truncated");
    expect(plan.unmeasuredReasons.join(" ")).toContain("#20");
    // The pair: the identical input with the flag off is MEASURED.
    expect(dependencyPlan([iss(10, 0), iss(20, 1, { blockedBy: [10] })], edges([20, 10]), { unreadPlans: [] }).reading).toBe("MEASURED");
  });
});

describe("lib/spec-deps: the grouping is what reaches GitHub", () => {
  test("edges collapse to one call per BLOCKED issue, blockers sorted", () => {
    const plan = dependencyPlan(
      [iss(10, 0), iss(11, 0), iss(20, 1), iss(21, 1)],
      edges([21, 11], [20, 11], [20, 10], [21, 10]),
      { unreadPlans: [] },
    );
    expect(groupByBlocked(plan.missing)).toEqual([
      { blocked: 20, blockers: [10, 11] },
      { blocked: 21, blockers: [10, 11] },
    ]);
  });

  test("the grouping loses no edge — six edges in three calls", () => {
    const plan = dependencyPlan(
      [iss(1, 0), iss(2, 0), iss(7, 1), iss(8, 1), iss(9, 1)],
      edges([7, 1], [7, 2], [8, 1], [8, 2], [9, 1], [9, 2]),
      { unreadPlans: [] },
    );
    const groups = groupByBlocked(plan.missing);
    expect(groups).toHaveLength(3);
    expect(groups.flatMap(g => g.blockers.map(b => `${g.blocked}<-${b}`)).sort()).toEqual(keys(plan.missing));
  });
});

/**
 * `scripts/plan-deps.ts --write` — what reaches GitHub, and when it does not.
 */
describe("scripts/plan-deps --write: nothing reaches GitHub on an unmeasured reading", () => {
  function spy(issues: DepIssue[], readPlans: PlanDepsGitHub["readPlans"]) {
    const calls: string[] = [];
    let reads = 0;
    const gh: PlanDepsGitHub = {
      createClient: (() => ({}) as never) as PlanDepsGitHub["createClient"],
      readIssues: async () => {
        reads++;
        return issues;
      },
      readPlans,
      addBlockers: async (_repo, blocked, blockers) => {
        calls.push(`#${blocked} +${[...blockers].join(",")}`);
      },
    };
    return { gh, calls, reads: () => reads };
  }

  test("a sound reading writes the declared links, one call per blocked issue", async () => {
    const s = spy([iss(10, 0), iss(11, 0), iss(20, 1)], declaring([20, 10], [20, 11]));
    const code = await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Convergence"], s.gh);
    expect(s.calls).toEqual(["#20 +10,11"]);
    expect(code).toBe(0);
  });

  test("an EMPTY read writes nothing and refuses", async () => {
    const s = spy([], declaring([20, 10]));
    const code = await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Convergence"], s.gh);
    expect(s.calls, "an edge was written despite the refusal").toEqual([]);
    expect(code).toBe(REFUSAL_EXIT);
  });

  async function capture(argv: string[], gh: PlanDepsGitHub) {
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (x: string) => void out.push(String(x));
    console.error = (x: string) => void out.push(String(x));
    let code;
    try {
      code = await planDepsMain(argv, gh);
    } finally {
      console.log = log;
      console.error = err;
    }
    return { code, text: out.join("\n") };
  }

  // The ADR-021 change, at the command: the input that used to write 1 phase-
  // order link (and on Convergence, 182) writes none when nothing is declared.
  // The sentence is asserted both ways, because exit 0 alone is also what an
  // unread plan would return — the sixth shape in checks-must-be-able-to-fail.md.
  for (const write of [true, false]) {
    test(`SC-2606: two phases and nothing declared write nothing — phase order is never a link (${write ? "--write" : "dry run"})`, async () => {
      const s = spy([iss(10, 0), iss(20, 1)], declaring());
      const argv = ["--repo", "o/r", "--milestone-prefix", "Convergence", ...(write ? ["--write"] : [])];
      const got = await capture(argv, s.gh);
      expect(s.calls).toEqual([]);
      expect(got.text).toContain("already carries every declared dependency");
      expect(got.text).not.toContain("UNMEASURED");
      expect(got.code).toBe(0);
    });
  }

  test("SC-2606: one phase with a declared link writes it — one phase is no longer nothing to sequence", async () => {
    const s = spy([iss(10, 0), iss(11, 0)], declaring([11, 10]));
    const got = await capture(["--repo", "o/r", "--write", "--json", "--milestone-prefix", "Convergence"], s.gh);
    const json = JSON.parse(got.text);
    expect(json.reading).toBe("MEASURED");
    expect(json.wrote).toBe("yes");
    expect(s.calls).toEqual(["#11 +10"]);
    expect(got.code).toBe(0);
  });

  test("SC-2606: ADRs that cannot be read refuse UNMEASURED before the tracker is read", async () => {
    const s = spy([iss(10, 0), iss(20, 1)], () => {
      throw new Error("EACCES: docs/adr");
    });
    const got = await capture(["--repo", "o/r", "--write", "--milestone-prefix", "Convergence"], s.gh);
    expect(got.code).toBe(REFUSAL_EXIT);
    expect(got.text).toContain("UNMEASURED");
    expect(got.text).toContain("EACCES");
    expect(s.calls).toEqual([]);
    expect(s.reads(), "the tracker was read for a plan that could not be").toBe(0);
  });

  test("SC-2606: an unparseable plan that names an open issue refuses the write, naming the plan", async () => {
    const readPlans: PlanDepsGitHub["readPlans"] = () => ({
      plans: declaring([20, 10])(".").plans,
      unreadable: [{ path: "docs/adr/ADR-007-old-shape.md", text: "| — | issue 20 | x | — | issue 10 |" }],
    });
    const s = spy([iss(10, 0), iss(20, 1)], readPlans);
    const got = await capture(["--repo", "o/r", "--write", "--json", "--milestone-prefix", "Convergence"], s.gh);
    const json = JSON.parse(got.text);
    expect(json.reading).toBe("UNMEASURED");
    expect(json.wrote).toBe("refused");
    expect(json.unmeasuredReasons.join(" ")).toContain("docs/adr/ADR-007-old-shape.md");
    expect(s.calls).toEqual([]);
    expect(got.code).toBe(REFUSAL_EXIT);
  });

  test("an accepted plan whose table does not parse is named on both channels, and the readable ones still write", async () => {
    const readPlans: PlanDepsGitHub["readPlans"] = () => ({
      plans: declaring([20, 10])(".").plans,
      unreadable: [{ path: "docs/adr/ADR-007-old-shape.md", text: "| — | work that closed long ago | x | — | — |" }],
    });
    const text = await capture(["--repo", "o/r", "--write", "--milestone-prefix", "Convergence"], spy([iss(10, 0), iss(20, 1)], readPlans).gh);
    expect(text.code).toBe(0);
    expect(text.text).toContain("docs/adr/ADR-007-old-shape.md");
    const s = spy([iss(10, 0), iss(20, 1)], readPlans);
    const json = await capture(["--repo", "o/r", "--write", "--json", "--milestone-prefix", "Convergence"], s.gh);
    expect(JSON.parse(json.text).unreadablePlans).toEqual(["docs/adr/ADR-007-old-shape.md"]);
    expect(s.calls).toEqual(["#20 +10"]);
  });

  test("a FAILED write exits non-zero — the status is derived from what happened", async () => {
    // `applyEdges` catches each failure into a "FAILED" string and returns
    // it. Nothing read that array, so a run where every `gh issue edit` call
    // failed printed its failures among the successes and returned 0. The
    // same defect was fixed in `plan-issues` by this PR and left here.
    const gh: PlanDepsGitHub = {
      createClient: (() => ({}) as never) as PlanDepsGitHub["createClient"],
      readIssues: async () => [iss(10, 0), iss(20, 1)],
      readPlans: declaring([20, 10]),
      addBlockers: async () => {
        throw new Error("gh: HTTP 503");
      },
    };
    const code = await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Convergence"], gh);
    expect(code, "every write failed and the command reported success").toBe(REFUSAL_EXIT);
  });

  test("--json --write reports `partial` on a failed write, not `yes`", async () => {
    const out: string[] = [];
    const log = console.log;
    console.log = (x: string) => void out.push(x);
    const gh: PlanDepsGitHub = {
      createClient: (() => ({}) as never) as PlanDepsGitHub["createClient"],
      readIssues: async () => [iss(10, 0), iss(20, 1)],
      readPlans: declaring([20, 10]),
      addBlockers: async () => {
        throw new Error("gh: HTTP 503");
      },
    };
    let code;
    try {
      code = await planDepsMain(["--repo", "o/r", "--write", "--json", "--milestone-prefix", "Convergence"], gh);
    } finally {
      console.log = log;
    }
    const json = JSON.parse(out.join("\n"));
    expect(json.wrote, "a run whose every write failed printed a clean status").toBe("partial");
    expect(json.results.join(" ")).toContain("FAILED");
    expect(code).toBe(REFUSAL_EXIT);
  });

  test("--json --write on a sound plan still reports `yes` and applies", async () => {
    // The pair for both cases above: without it they pass against a command
    // that reports "partial" unconditionally.
    const out: string[] = [];
    const log = console.log;
    console.log = (x: string) => void out.push(x);
    const s = spy([iss(10, 0), iss(20, 1)], declaring([20, 10]));
    let code;
    try {
      code = await planDepsMain(["--repo", "o/r", "--write", "--json", "--milestone-prefix", "Convergence"], s.gh);
    } finally {
      console.log = log;
    }
    expect(JSON.parse(out.join("\n")).wrote).toBe("yes");
    expect(s.calls).toEqual(["#20 +10"]);
    expect(code).toBe(0);
  });

  test("a second --write run is a no-op — the command is idempotent", async () => {
    const s = spy([iss(10, 0), iss(20, 1, { blockedBy: [10] })], declaring([20, 10]));
    const code = await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Convergence"], s.gh);
    expect(s.calls, "an edge that already exists was written again").toEqual([]);
    expect(code).toBe(0);
  });

  test("--write never removes an EXTRA edge", async () => {
    const s = spy([iss(10, 0), iss(20, 1), iss(21, 1, { blockedBy: [20] })], declaring([20, 10], [21, 10]));
    await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Convergence"], s.gh);
    // Only the declared pairs are added; nothing in the call list removes
    // 21<-20 and `addBlockers` is the only mutation the seam exposes.
    expect(s.calls).toEqual(["#20 +10", "#21 +10"]);
  });

  test("--json --write writes too, and says which of the three states it was in", async () => {
    const out: string[] = [];
    const log = console.log;
    console.log = (x: string) => void out.push(x);
    const s = spy([iss(10, 0), iss(20, 1)], declaring([20, 10]));
    try {
      await planDepsMain(["--repo", "o/r", "--write", "--json", "--milestone-prefix", "Convergence"], s.gh);
    } finally {
      console.log = log;
    }
    expect(s.calls).toEqual(["#20 +10"]);
    expect(JSON.parse(out.join("\n")).wrote).toBe("yes");
  });

  test("--json --write on an unmeasured reading reports `refused`, and writes nothing", async () => {
    const out: string[] = [];
    const log = console.log;
    console.log = (x: string) => void out.push(x);
    const s = spy([], declaring([20, 10]));
    let code;
    try {
      code = await planDepsMain(["--repo", "o/r", "--write", "--json", "--milestone-prefix", "Convergence"], s.gh);
    } finally {
      console.log = log;
    }
    expect(s.calls).toEqual([]);
    expect(code).toBe(REFUSAL_EXIT);
    expect(JSON.parse(out.join("\n")).wrote).toBe("refused");
  });

  test("no --repo and no GITHUB_REPOSITORY refuses before reading anything", async () => {
    const s = spy([iss(10, 0), iss(20, 1)], declaring([20, 10]));
    const saved = process.env.GITHUB_REPOSITORY;
    delete process.env.GITHUB_REPOSITORY;
    try {
      // The prefix is supplied even though this case is about the repo.
      // Without it, #1728's new refusal fires too and the exit code is
      // overdetermined — the case would stay green with the repo guard
      // deleted. One missing thing at a time.
      expect(await planDepsMain(["--write", "--milestone-prefix", "Convergence"], s.gh)).toBe(REFUSAL_EXIT);
      expect(s.calls).toEqual([]);
    } finally {
      if (saved !== undefined) process.env.GITHUB_REPOSITORY = saved;
    }
  });
});

/**
 * `--milestone-prefix` (item **B3**).
 *
 * `phaseOf` reads `Phase <n>` out of a milestone title and nothing else, so
 * two specs that both numbered their phases put unrelated issues in the same
 * phase. Measured on hornjason/rungate 2026-11-01: an unfiltered run derived
 * 48 edges across 28 issues, and the engine issues in Pipeline Phase 5 came
 * out blocked by #1162, #1656 and #1657 — three issues from a different
 * spec's Phase 4, which block them in no sense anybody intended.
 *
 * The flag narrows the POPULATION, which is the only thing that can fix
 * this: the edge derivation is right about the order it is given, and what
 * it is given has to be one spec's issues.
 */
describe("scripts/plan-deps --milestone-prefix: one spec's issues, not every Phase N", () => {
  /** An issue in a named milestone family, so two can be mixed in one read. */
  const fam = (number: number, family: string, phase: number): DepIssue => ({
    number,
    title: `issue ${number}`,
    state: "OPEN",
    milestone: `${family} Phase ${phase} — a heading`,
    blockedBy: [],
  });

  // Each family declares one link; the narrowing decides which a run writes.
  function spy(issues: DepIssue[]) {
    const calls: string[] = [];
    const gh: PlanDepsGitHub = {
      createClient: (() => ({}) as never) as PlanDepsGitHub["createClient"],
      readIssues: async () => issues,
      readPlans: declaring([11, 10], [21, 20], [41, 40]),
      addBlockers: async (_repo, blocked, blockers) => {
        calls.push(`#${blocked} +${[...blockers].join(",")}`);
      },
    };
    return { gh, calls };
  }

  const MIXED = [fam(10, "Pipeline", 0), fam(11, "Pipeline", 1), fam(20, "Other", 0), fam(21, "Other", 1)];

  test("OMITTING it refuses — an unscoped run is the defect, not the default (#1728)", async () => {
    // This case previously asserted the opposite: that omitting the flag
    // sequenced both families together, recorded so that "adding the flag
    // cannot silently change the default for every existing caller."
    // #1728 measured what that default costs — a `--write` with no prefix
    // resolved 89 edges across 38 issues spanning `Pipeline Phase 0..9`
    // and `Convergence Phase 0..6`, and `board-conformance --prefix
    // Pipeline` scores only the first, so `blocked-by-edges` fell 12 of 12
    // to 4 of 12 on edges the reading cannot resolve.
    //
    // There is no caller to protect: no workflow, script or CI job invokes
    // `plan-deps`, and `lib/cli-commands.ts`'s usage string never listed
    // the flag. `plan-spec` and `board-snapshot` both REQUIRE `--prefix`
    // for the reason plan-spec states — deriving the family silently calls
    // the live milestones something they are not. This makes the third
    // tool agree, which is the Stage B retro improvement "two tools that
    // write the same board agree about which issues ARE the board".
    for (const argv of [
      ["--repo", "o/r", "--write"],
      ["--repo", "o/r"], // the dry run misleads too — it is what you read before writing
    ]) {
      const s = spy(MIXED);
      expect(await planDepsMain(argv, s.gh), `${argv.join(" ")} was accepted`).toBe(REFUSAL_EXIT);
      expect(s.calls, "an unscoped run wrote edges across both families").toEqual([]);
    }
  });

  test("with it, only that family is read and only its edges are written", async () => {
    const s = spy(MIXED);
    expect(await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Pipeline"], s.gh)).toBe(0);
    expect(s.calls).toEqual(["#11 +10"]);
  });

  test("every near miss is OUT — no milestone, the prefix mid-title, or a LONGER family name", async () => {
    // The last row is round 2 of #1703: a bare `startsWith` admits any
    // family whose name begins with this one, which is the contamination
    // the flag exists to prevent arriving through the fix for it.
    const s = spy([
      ...MIXED,
      { number: 30, title: "issue 30", state: "OPEN", milestone: null, blockedBy: [] },
      { number: 31, title: "issue 31", state: "OPEN", milestone: "Not Pipeline Phase 1 — mid-title", blockedBy: [] },
      { number: 32, title: "issue 32", state: "OPEN", milestone: "Pipelines Phase 1 — a longer name", blockedBy: [] },
      { number: 33, title: "issue 33", state: "OPEN", milestone: "Pipeline — no phase at all", blockedBy: [] },
    ]);
    expect(await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Pipeline"], s.gh)).toBe(0);
    expect(s.calls).toEqual(["#11 +10"]);
  });

  test("a prefix that is a PREFIX of the real family name matches nothing", async () => {
    // `--milestone-prefix Pipe` against `Pipeline Phase N` used to admit
    // the whole family and sequence it as if it were the caller's own.
    const s = spy(MIXED);
    expect(await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Pipe"], s.gh)).toBe(
      REFUSAL_EXIT,
    );
    expect(s.calls, "a truncated prefix sequenced another family's issues").toEqual([]);
  });

  test('an EMPTY prefix refuses — it is not "no filter requested"', async () => {
    // Round 1 of #1703. `"".startsWith("")` is true for every string,
    // including the `""` a null milestone normalises to, so
    // `--milestone-prefix "$X"` with $X unset quietly re-admits every
    // spec's issues and reports success — the exact contamination the
    // flag exists to prevent.
    for (const empty of ["", "   "]) {
      const s = spy(MIXED);
      expect(
        await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", empty], s.gh),
        `--milestone-prefix ${JSON.stringify(empty)} was accepted`,
      ).toBe(REFUSAL_EXIT);
      expect(s.calls, "an empty prefix wrote the unfiltered population").toEqual([]);
    }

    // The control, and it had to change shape when #1728 made an omitted
    // flag a refusal too. It used to be "omitting it still writes", which
    // can no longer distinguish anything. A VALID prefix still writing is
    // what rules out a guard that refuses every run — the property the
    // old control was actually buying.
    const valid = spy(MIXED);
    expect(await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Pipeline"], valid.gh)).toBe(0);
    expect(valid.calls.length).toBeGreaterThan(0);
  });

  test("a prefix matching nothing says THAT, not 'no issues were read'", async () => {
    // The exit code alone cannot carry this: an unknown-flag refusal, an
    // empty repository and a typo'd prefix are all 1, and only one of them
    // is about the prefix. A reader told "an empty repository and a failed
    // fetch produce the same empty edge list" goes and checks the API.
    const s = spy(MIXED);
    const said: string[] = [];
    const err = console.error;
    console.error = (...a: unknown[]) => void said.push(a.join(" "));
    try {
      expect(await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Nope"], s.gh)).toBe(
        REFUSAL_EXIT,
      );
    } finally {
      console.error = err;
    }
    expect(s.calls, "a prefix that matched nothing still wrote").toEqual([]);
    const text = said.join("\n");
    expect(text).toContain('"Nope"');
    expect(text).toContain("4 issue(s) were read");
    expect(text, "it blamed the read for what the filter did").not.toContain("no issues were read");
  });

  /**
   * Round 1 of #1705. The emptiness guard tested `prefix.trim() === ""` and
   * the filter then used the UNTRIMMED value, so the two disagreed about
   * every input with whitespace on an end: `" Pipeline"` passes the guard,
   * matches nothing, and refuses with a message naming a string that looks
   * like it should obviously match.
   *
   * The pair of cases below is the point. Trimming only the GUARD is the
   * state this is leaving; trimming only the FILTER would accept `"   "` and
   * silently sequence every family. One trimmed reading feeds both.
   */
  test("a prefix with whitespace on an end is TRIMMED, not refused for matching nothing", async () => {
    for (const padded of [" Pipeline", "Pipeline ", "  Pipeline  ", "\tPipeline\n"]) {
      const s = spy(MIXED);
      expect(
        await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", padded], s.gh),
        `--milestone-prefix ${JSON.stringify(padded)} was refused`,
      ).toBe(0);
      expect(s.calls, `${JSON.stringify(padded)} did not reach the Pipeline family`).toEqual([
        "#11 +10",
      ]);
    }
  });

  test("trimming touches the ENDS only — a family name with a space inside survives", async () => {
    // The control for the case above. `replaceAll(" ", "")` and a
    // `trim()`-shaped fix are the same on every input there; this input
    // separates them, and a prefix of two words is the ordinary case on a
    // tracker carrying more than one spec.
    const s = spy([
      { number: 40, title: "issue 40", state: "OPEN", milestone: "Spec Two Phase 0 — a", blockedBy: [] },
      { number: 41, title: "issue 41", state: "OPEN", milestone: "Spec Two Phase 1 — b", blockedBy: [] },
    ]);
    expect(await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", " Spec Two "], s.gh)).toBe(0);
    expect(s.calls).toEqual(["#41 +40"]);
  });
});

/**
 * `--json` is a CONTRACT, and a refusal has to keep it — round 1 of #1705.
 *
 * `--json` is documented as "the whole plan, for something other than a
 * person". Four refusals returned before the `--json` block, so a caller
 * doing `JSON.parse(stdout)` got an empty string and a crash where it should
 * have got a structured `wrote: "refused"` payload. The UNMEASURED-from-
 * `dependencyPlan` case already honoured both channels; these four did not,
 * which is the population.
 *
 * Each case asserts the payload PARSES and says which refusal it was. An
 * exit code cannot carry that: all four are 1.
 */
describe("scripts/plan-deps --json: every refusal reaches the channel the caller asked for", () => {
  function spy(issues: DepIssue[]) {
    const calls: string[] = [];
    const gh: PlanDepsGitHub = {
      createClient: (() => ({}) as never) as PlanDepsGitHub["createClient"],
      readIssues: async () => issues,
      readPlans: declaring([11, 10]),
      addBlockers: async (_repo, blocked, blockers) => {
        calls.push(`#${blocked} +${[...blockers].join(",")}`);
      },
    };
    return { gh, calls };
  }

  const MIXED: DepIssue[] = [
    { number: 10, title: "issue 10", state: "OPEN", milestone: "Pipeline Phase 0 — a", blockedBy: [] },
    { number: 11, title: "issue 11", state: "OPEN", milestone: "Pipeline Phase 1 — b", blockedBy: [] },
  ];

  /** Runs `main` with both channels captured, so neither can hide. */
  async function run(argv: string[], gh: PlanDepsGitHub) {
    const out: string[] = [];
    const err: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void err.push(a.join(" "));
    try {
      const code = await planDepsMain(argv, gh);
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    } finally {
      console.log = log;
      console.error = error;
    }
  }

  const REFUSALS: { why: string; argv: string[]; names: string }[] = [
    { why: "an unparseable argument", argv: ["--repo", "o/r", "--nonsense"], names: "nonsense" },
    { why: "no --repo", argv: [], names: "--repo" },
    { why: "a blank --milestone-prefix", argv: ["--repo", "o/r", "--milestone-prefix", "   "], names: "blank" },
    {
      why: "a --milestone-prefix matching nothing",
      argv: ["--repo", "o/r", "--milestone-prefix", "Nope"],
      names: "Nope",
    },
  ];

  for (const r of REFUSALS) {
    test(`${r.why} still emits a parseable payload under --json`, async () => {
      const s = spy(MIXED);
      const saved = process.env.GITHUB_REPOSITORY;
      delete process.env.GITHUB_REPOSITORY;
      let got;
      try {
        got = await run([...r.argv, "--json", "--write"], s.gh);
      } finally {
        if (saved !== undefined) process.env.GITHUB_REPOSITORY = saved;
      }
      expect(got.code, "the refusal stopped reporting a failure").toBe(REFUSAL_EXIT);
      expect(s.calls, "a refusal still wrote").toEqual([]);

      let payload: { wrote?: string; reading?: string; unmeasuredReasons?: string[] };
      try {
        payload = JSON.parse(got.stdout);
      } catch {
        throw new Error(
          `--json refusal (${r.why}) put nothing parseable on stdout. stdout was ` +
            `${JSON.stringify(got.stdout)}; stderr was ${JSON.stringify(got.stderr)}`,
        );
      }
      expect(payload.wrote, "the payload did not say the write was refused").toBe("refused");
      expect(payload.reading).toBe("UNMEASURED");
      expect(
        (payload.unmeasuredReasons ?? []).join(" "),
        "the payload refused without saying which refusal it was",
      ).toContain(r.names);
    });
  }

  test("the blank refusal's advice is one the tool accepts — no circle", async () => {
    // Found in review of #1730. The blank-prefix message was written when an
    // omitted flag meant "no filter", and said so: "omit the flag if you
    // meant no filter." This PR makes an omitted flag a refusal, so a caller
    // who followed that sentence was sent straight into the next refusal and
    // round-tripped between two error messages with no way out.
    //
    // Both halves are run rather than asserted about, because the defect is
    // precisely that the advice and the behaviour disagreed and each was
    // individually correct.
    const saved = process.env.GITHUB_REPOSITORY;
    delete process.env.GITHUB_REPOSITORY;
    try {
      const blank = await run(["--repo", "o/r", "--milestone-prefix", "   "], spy(MIXED).gh);
      const omitted = await run(["--repo", "o/r"], spy(MIXED).gh);
      expect(blank.code, "the blank refusal stopped refusing").toBe(REFUSAL_EXIT);

      // The premise. If omitting were accepted the advice would be fine and
      // this case would be asserting a style preference.
      expect(
        omitted.code,
        "omitting the flag is accepted, so the blank message's advice works and " +
          "this case is measuring nothing",
      ).toBe(REFUSAL_EXIT);

      // So the blank message may not send the caller there.
      expect(
        blank.stderr.toLowerCase(),
        "the blank refusal still tells the caller to omit a flag the very next " +
          "check refuses — following the advice reaches the absent-prefix " +
          "refusal and the caller is in a loop between two error messages",
      ).not.toContain("omit the flag");

      // And it must name the remedy that does work, or the caller is told
      // what not to do and nothing else. Deleting the advice is the cheapest
      // wrong fix for the assertion above.
      expect(
        blank.stderr,
        "the blank refusal names no working remedy — it says the prefix is blank " +
          "and leaves the caller to guess",
      ).toContain("--milestone-prefix");
      expect(blank.stderr).toMatch(/--milestone-prefix \w/);
    } finally {
      if (saved !== undefined) process.env.GITHUB_REPOSITORY = saved;
    }
  });

  /**
   * Round 2 of #1705. `readLiveIssues` throws rather than returning an empty
   * list — a caller that cannot tell "no issues" from "the call failed"
   * reports the flattering one. Nothing caught it here, so a bad token, a
   * rate limit or an outage left `main()` rejecting: a stack trace on
   * stderr and an EMPTY stdout, which under `--json` is the same crash the
   * four cases above exist to stop, on the input that needs the payload
   * most.
   */
  const THROWS: PlanDepsGitHub = {
    createClient: (() => ({}) as never) as PlanDepsGitHub["createClient"],
    readIssues: async () => {
      throw new Error("gh: HTTP 403 — Bad credentials");
    },
    readPlans: declaring(),
    addBlockers: async () => {},
  };

  // Every case below passes `--milestone-prefix`, and that is not noise: the
  // prefix is resolved BEFORE the network read (review of #1730), so a run
  // that omits it never reaches the read at all. The case that asserts that
  // ordering is at the bottom of this block.
  test("a FAILED issue read refuses on the --json channel, not as a rejection", async () => {
    const got = await run(["--repo", "o/r", "--json", "--write", "--milestone-prefix", "Pipeline"], THROWS);
    expect(got.code).toBe(REFUSAL_EXIT);
    const payload = JSON.parse(got.stdout);
    expect(payload.wrote).toBe("refused");
    expect(payload.reading).toBe("UNMEASURED");
    expect(
      payload.unmeasuredReasons.join(" "),
      "the payload refused without naming what the API said",
    ).toContain("403");
  });

  test("the same failure on the TEXT channel says so too, and is not a stack trace", async () => {
    const got = await run(["--repo", "o/r", "--write", "--milestone-prefix", "Pipeline"], THROWS);
    expect(got.code).toBe(REFUSAL_EXIT);
    expect(got.stdout.trim()).toBe("");
    expect(got.stderr).toContain("403");
    expect(got.stderr, "a failed read was reported as an empty repository").not.toContain(
      "0 issue(s) read",
    );
  });

  test("a client that cannot be built is the same refusal, not a rejection", async () => {
    // `createClient` is the other call on this path that can throw, and a
    // repair of only the one the finding named leaves it. Both go through
    // the same guard.
    const noClient: PlanDepsGitHub = {
      createClient: (() => {
        throw new Error("no GITHUB_TOKEN in the environment");
      }) as PlanDepsGitHub["createClient"],
      readIssues: async () => MIXED,
      readPlans: declaring(),
      addBlockers: async () => {},
    };
    const got = await run(["--repo", "o/r", "--json", "--milestone-prefix", "Pipeline"], noClient);
    expect(got.code).toBe(REFUSAL_EXIT);
    expect(JSON.parse(got.stdout).unmeasuredReasons.join(" ")).toContain("GITHUB_TOKEN");
  });

  test("a MISSING prefix is refused BEFORE the read, so the message is the actionable one", async () => {
    // Review of #1730. With the prefix check below the read, the one mistake
    // #1728 exists to catch reports as "the issues could not be read" on any
    // tree whose `gh` cannot authenticate — the API's problem, not the
    // caller's, and the actionable sentence never arrives.
    //
    // Both assertions are needed and neither implies the other. The message
    // alone would pass if the read ran and threw and something downstream
    // re-refused; `calls === 0` alone would pass if the refusal said the
    // wrong thing. A static argument check must not depend on the network.
    let calls = 0;
    const counted: PlanDepsGitHub = {
      createClient: (() => ({}) as never) as PlanDepsGitHub["createClient"],
      readIssues: async () => {
        calls++;
        throw new Error("gh: HTTP 403 — Bad credentials");
      },
      readPlans: declaring(),
      addBlockers: async () => {},
    };
    const got = await run(["--repo", "o/r", "--json"], counted);
    expect(got.code).toBe(REFUSAL_EXIT);
    const reasons = JSON.parse(got.stdout).unmeasuredReasons.join(" ");
    expect(reasons).toContain("--milestone-prefix is required");
    expect(reasons, "the API's failure was reported instead of the caller's").not.toContain("403");
    expect(calls, "the network was read before a static argument was checked").toBe(0);
  });

  test("the text header NAMES the scope it measured, both counts and the prefix", async () => {
    // Review of #1730, round 3. Two `prefix === undefined` branches were
    // left behind when the flag became required, and deleting both broke
    // no test — so nothing asserted this line at all, which is why a dead
    // branch could sit in it reading as a reachable unscoped path.
    //
    // Three facts, because the filtered count alone cannot show that a
    // filter ran: MIXED carries issues from two families, so `read` and
    // `issues` must differ here. A header that printed one number twice
    // would pass an assertion naming only the total.
    // A LOCAL fixture, not the `MIXED` in this describe — that one is
    // Pipeline-only, so it cannot show a filter narrowing anything.
    const families: DepIssue[] = [
      { number: 10, title: "issue 10", state: "OPEN", milestone: "Pipeline Phase 0 — a", blockedBy: [] },
      { number: 11, title: "issue 11", state: "OPEN", milestone: "Pipeline Phase 1 — b", blockedBy: [] },
      { number: 20, title: "issue 20", state: "OPEN", milestone: "Convergence Phase 0 — c", blockedBy: [] },
    ];
    const scoped = families.filter(i => (i.milestone ?? "").startsWith("Pipeline")).length;
    expect(scoped, "the fixture stopped mixing families, so this case cannot see a filter run")
      .toBeLessThan(families.length);

    const got = await run(["--repo", "o/r", "--milestone-prefix", "Pipeline"], spy(families).gh);
    expect(got.code, got.stderr).toBe(0);
    expect(got.stdout).toContain(`${scoped} issue(s) read`);
    expect(got.stdout).toContain(`of ${families.length}, narrowed to milestones starting "Pipeline"`);
  });

  test("the follow-up `plan-issues --repair` PRINTS is a command this still accepts", async () => {
    // Review of #1730, round 2. Making the flag required made somebody
    // else's advice stale: `plan-issues --write` prints a `plan-deps` line
    // as the exact next step, and that line carried no prefix, so a reader
    // who followed it got a refusal. Advice that cannot run is worse than
    // none — the reader learns it is stale only after acting on it.
    //
    // The printed string is READ OUT OF THE SOURCE and executed here
    // rather than copied into an expectation. A `toContain` would hold
    // just as well against a line that is stale in some NEW way, which is
    // the whole failure mode: this asserts the command runs, not that it
    // looks like it used to.
    const src = await Bun.file(join(import.meta.dir, "..", "scripts", "plan-issues.ts")).text();
    const printed = src.match(/rungate plan-deps ([^`\n\\]*)/);
    expect(printed, "plan-issues no longer prints a plan-deps follow-up — delete this case or follow it").not.toBeNull();

    const argv = printed![1]!
      .trim()
      .split(/\s+/)
      // The two placeholders the printed line carries. `${repo}` is a
      // template hole in the source; `<name>` is deliberate, because a
      // repair cannot know which family the issues that STAYED belong to.
      .map(a => (a === "${repo}" ? "o/r" : a === "<name>" ? "Pipeline" : a));

    const s = spy(MIXED);
    const got = await run(argv, s.gh);
    expect(
      got.code,
      `the follow-up plan-issues prints is refused by plan-deps:\n  rungate plan-deps ${argv.join(" ")}\n${got.stderr}`,
    ).toBe(0);
  });

  test("the control: a read that SUCCEEDS is not reported as a failed one", async () => {
    const got = await run(["--repo", "o/r", "--json", "--milestone-prefix", "Pipeline"], spy(MIXED).gh);
    expect(got.code).toBe(0);
    expect(JSON.parse(got.stdout).reading).toBe("MEASURED");
  });

  test("WITHOUT --json those same four stay on stderr and leave stdout empty", async () => {
    // The control. A fix that emits JSON unconditionally passes every case
    // above and breaks every human caller, and nothing above can see it.
    const saved = process.env.GITHUB_REPOSITORY;
    delete process.env.GITHUB_REPOSITORY;
    try {
      for (const r of REFUSALS) {
        const s = spy(MIXED);
        const got = await run([...r.argv, "--write"], s.gh);
        expect(got.code).toBe(REFUSAL_EXIT);
        expect(got.stdout.trim(), `${r.why} printed a payload nobody asked for`).toBe("");
        expect(got.stderr, `${r.why} said nothing on stderr`).toContain(r.names);
      }
    } finally {
      if (saved !== undefined) process.env.GITHUB_REPOSITORY = saved;
    }
  });

  test("a SOUND --json run is unchanged — same keys, and `wrote` is not `refused`", async () => {
    // Without this, a refusal payload that happens to be well-formed proves
    // nothing about the shape a consumer actually switches on.
    const s = spy(MIXED);
    const got = await run(["--repo", "o/r", "--json", "--write", "--milestone-prefix", "Pipeline"], s.gh);
    expect(got.code).toBe(0);
    const payload = JSON.parse(got.stdout);
    expect(payload.wrote).toBe("yes");
    expect(payload.reading).toBe("MEASURED");
    for (const key of ["reading", "unmeasuredReasons", "phases", "missing", "present", "extra", "results", "wrote"]) {
      expect(Object.keys(payload), `the success payload lost \`${key}\``).toContain(key);
    }
  });

  test("the refusal payload carries every key the success payload does", async () => {
    // A consumer reading `.missing.length` on a refusal must get `[]`, not a
    // TypeError. The two shapes are asserted against each other rather than
    // against a hand-copied list, so neither can drift alone.
    const sound = await run(["--repo", "o/r", "--json", "--milestone-prefix", "Pipeline"], spy(MIXED).gh);
    const refused = await run(["--repo", "o/r", "--json", "--milestone-prefix", "Nope"], spy(MIXED).gh);
    const soundKeys = Object.keys(JSON.parse(sound.stdout)).sort();
    const refusedKeys = Object.keys(JSON.parse(refused.stdout)).sort();
    expect(refusedKeys).toEqual(soundKeys);
  });
});

/**
 * The live Convergence set on 2026-11-18, as the regression control for
 * ADR-021: 39 issues over seven phases. Phase order wrote 194 links over 37
 * blocked issues here, so 31 of 37 open issues waited on nothing anyone
 * wrote. Nothing declared among them is zero links, and the two hand-written
 * within-phase links stay as EXTRA.
 */
describe("SC-2606: the live Convergence shape — phase order alone is zero links, not 194", () => {
  const phaseSizes = [2, 6, 8, 4, 3, 10, 6];
  const issues: DepIssue[] = [];
  let next = 1;
  phaseSizes.forEach((size, phase) => {
    for (let k = 0; k < size; k++) issues.push(iss(next++, phase));
  });

  test("nothing declared: no link missing, and the frontier is still reported", () => {
    const plan = dependencyPlan(issues, [], { unreadPlans: [] });
    expect(plan.reading).toBe("MEASURED");
    expect(plan.missing).toEqual([]);
    expect(plan.phases).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(plan.frontier).toBe(0);
  });

  test("hand-written links are EXTRA and nothing removes them", () => {
    const withHand = issues.map(i => (i.number === 12 ? { ...i, blockedBy: [11] } : i));
    const plan = dependencyPlan(withHand, [], { unreadPlans: [] });
    expect(keys(plan.extra)).toEqual(["12<-11"]);
    expect(plan.missing).toEqual([]);
  });
});

/**
 * `board: { phaseOrder: false }` (#2352) opted a family out of phase-order
 * links, a stopgap ahead of ADR-021. There is no phase order left to opt out
 * of, and review round 2 of #2439 found the opt-out still returning early —
 * so a family that set it lost its DECLARED links too. The setting is no
 * longer read by plan-deps at all.
 */
describe("SC-2606: board.phaseOrder no longer gates anything — declared links are written whatever it says", () => {
  const spec = (board: string) => `---\ndoc-type: spec\nboard: ${board}\n---\n\n# A spec\n\n- [ ] SC-9401: one\n`;
  const tree = (specs: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "plan-deps-phase-order-"));
    mkdirSync(join(dir, "specs"), { recursive: true });
    for (const [name, text] of Object.entries(specs)) writeFileSync(join(dir, "specs", name), text);
    return dir;
  };
  for (const value of ["false", "true", "flase"]) {
    test(`phaseOrder: ${value} — the declared link is written, and the run exits 0`, async () => {
      const dir = tree({ "C-SPEC.md": spec(`{ scope: active, prefix: Convergence, phaseOrder: ${value} }`) });
      try {
        const calls: string[] = [];
        const gh: PlanDepsGitHub = {
          createClient: (() => ({}) as never) as PlanDepsGitHub["createClient"],
          readIssues: async () => [iss(10, 0), iss(20, 1)],
          readPlans: declaring([20, 10]),
          addBlockers: async (_repo, blocked, blockers) => void calls.push(`#${blocked} +${[...blockers].join(",")}`),
        };
        const code = await planDepsMain(["--repo", "o/r", "--write", "--milestone-prefix", "Convergence", "--project-root", dir], gh);
        expect(code).toBe(0);
        expect(calls).toEqual(["#20 +10"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

/**
 * #2413 — a finished family is not a misspelled prefix.
 *
 * asaCommandCenter's specs-placed.yml run 44314945951 (rungate 0.8.31): the
 * CI family's milestones CI Phase 1-3 exist and every issue in them is
 * closed. plan-deps reads open issues only, matched none, refused UNMEASURED
 * as "a prefix matching nothing", and the workflow went red on every push to
 * specs/. The milestones are the tie-breaker: a family whose milestones exist
 * has nothing left to order; a prefix no milestone carries is still the typo
 * the refusal was written for; and a milestone list that cannot be read
 * decides nothing.
 */
describe("#2413: a family whose milestones hold no open issue reads nothing to order", () => {
  const OTHER: DepIssue[] = [
    { number: 50, title: "issue 50", state: "OPEN", milestone: "Pipeline Phase 0 — a", blockedBy: [] },
    { number: 51, title: "issue 51", state: "OPEN", milestone: "Pipeline Phase 1 — b", blockedBy: [] },
  ];
  const TITLES = ["CI Phase 1 — lint", "CI Phase 2 — test", "CI Phase 3 — deploy", "Pipeline Phase 0 — a"];

  function spy(readMilestoneTitles?: PlanDepsGitHub["readMilestoneTitles"]) {
    const calls: string[] = [];
    const gh: PlanDepsGitHub = {
      createClient: (() => ({}) as never) as PlanDepsGitHub["createClient"],
      readIssues: async () => OTHER,
      readPlans: declaring(),
      addBlockers: async (_repo, blocked, blockers) => void calls.push(`#${blocked} +${[...blockers].join(",")}`),
      ...(readMilestoneTitles ? { readMilestoneTitles } : {}),
    };
    return { gh, calls };
  }

  async function run(argv: string[], gh: PlanDepsGitHub) {
    const out: string[] = [];
    const err: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void err.push(a.join(" "));
    try {
      const code = await planDepsMain(argv, gh);
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    } finally {
      console.log = log;
      console.error = error;
    }
  }

  test("the family's milestones exist and hold no open issue: exit 0, nothing written, and it says why", async () => {
    const s = spy(async () => TITLES);
    const r = await run(["--repo", "o/r", "--write", "--milestone-prefix", "CI"], s.gh);
    expect(r.code).toBe(0);
    expect(s.calls).toEqual([]);
    expect(r.stdout).toContain("nothing to order");
    expect(r.stdout).toContain('3 milestone(s) start with "CI"');
    expect(r.stderr, "a finished family was reported as UNMEASURED").not.toContain("UNMEASURED");
  });

  test("--json carries the same reading, and it parses", async () => {
    const s = spy(async () => TITLES);
    const r = await run(["--repo", "o/r", "--write", "--json", "--milestone-prefix", "CI"], s.gh);
    expect(r.code).toBe(0);
    const payload = JSON.parse(r.stdout);
    // Its own reading: no issue was considered at all (review of #2414).
    expect(payload.reading).toBe("NOTHING_TO_ORDER");
    expect(payload.wrote).toBe("nothing-to-order");
    expect(payload.milestones).toEqual(["CI Phase 1 — lint", "CI Phase 2 — test", "CI Phase 3 — deploy"]);
    // Every key the other readings carry, so a consumer can read any unconditionally (review of #2414).
    expect(payload).toMatchObject({ unmeasuredReasons: [], phases: [], missing: [], present: [], extra: [], unphased: [], frontier: null, results: [] });
  });

  test("no milestone starts with the prefix: still the typo refusal", async () => {
    const s = spy(async () => TITLES);
    const r = await run(["--repo", "o/r", "--write", "--milestone-prefix", "Nope"], s.gh);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(s.calls).toEqual([]);
    expect(r.stderr).toContain("That is a prefix matching nothing");
  });

  test("a milestone list that cannot be read refuses, and never reads as nothing to order", async () => {
    const s = spy(async () => {
      throw new Error("HTTP 502");
    });
    const r = await run(["--repo", "o/r", "--write", "--milestone-prefix", "CI"], s.gh);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.stderr).toContain("UNMEASURED");
    expect(r.stderr).toContain("HTTP 502");
    expect(r.stdout).not.toContain("nothing to order");
  });
});

/**
 * #2433 — the planner's phase-order links come off the tracker, and
 * hand-written links stay (ADR-021 decision 2).
 *
 * Measured live on 2026-11-18: Convergence carries exactly the 182 links the
 * old adjacent-phase chain derives, 11 stale ones around #1764 from its old
 * placement, and 2 written by hand inside a phase (#1659 on #1658, #1481 on
 * #1591). `--remove-phase-order` takes off what the chain derives, plus the
 * pairs `--also-remove` names, and nothing an accepted plan declares.
 */
describe("#2433: --remove-phase-order takes off phase order and leaves every other link", () => {
  const fam = (number: number, family: string, phase: number, blockedBy: number[] = [], state = "OPEN"): DepIssue => ({
    number,
    title: `issue ${number}`,
    state,
    milestone: `${family} Phase ${phase} — x`,
    blockedBy,
  });

  test("phaseOrderLinks is the old chain: adjacent phases that exist, within one family, open issues only", () => {
    const got = phaseOrderLinks([
      fam(10, "Convergence", 1),
      fam(11, "Convergence", 1),
      fam(20, "Convergence", 2),
      fam(40, "Convergence", 4),
      fam(50, "Convergence", 5, [], "CLOSED"),
      fam(60, "Pipeline", 2),
    ]);
    expect(keys(got)).toEqual(["20<-10", "20<-11", "40<-20"]);
  });

  test("the removal is phase order that is ON the tracker and declared by nobody; a hand-written link inside a phase stays", () => {
    const issues = [
      fam(10, "Convergence", 1),
      fam(11, "Convergence", 1, [10]), // by hand, inside a phase
      fam(20, "Convergence", 2, [10, 11]),
      fam(30, "Convergence", 3, [20]),
      fam(31, "Convergence", 3), // phase order says 31<-20, and the tracker does not carry it
    ];
    const r = phaseOrderRemoval(issues, edges([30, 20]), []);
    expect(r.refusals).toEqual([]);
    expect(keys(r.remove)).toEqual(["20<-10", "20<-11"]);
  });

  test("--also-remove adds named pairs; one not on the tracker, or one a plan declares, refuses by name", () => {
    const issues = [fam(10, "Convergence", 2), fam(11, "Convergence", 2), fam(12, "Convergence", 2, [10, 11])];
    expect(keys(phaseOrderRemoval(issues, [], edges([12, 10])).remove)).toEqual(["12<-10"]);
    const absent = phaseOrderRemoval(issues, [], edges([12, 99]));
    expect(absent.refusals.join(" ")).toContain("#12 is not blocked by #99");
    const declared = phaseOrderRemoval(issues, edges([12, 11]), edges([12, 11]));
    expect(declared.refusals.join(" ")).toContain("#12 blocked by #11 is declared by an accepted plan");
    expect(keys(declared.remove)).toEqual([]);
  });

  function removing(issues: DepIssue[], readPlans: PlanDepsGitHub["readPlans"], fail = false) {
    const removed: string[] = [];
    const added: string[] = [];
    const gh: PlanDepsGitHub = {
      createClient: (() => ({}) as never) as PlanDepsGitHub["createClient"],
      readIssues: async () => issues,
      readPlans,
      addBlockers: async (_repo, blocked, blockers) => void added.push(`#${blocked} +${[...blockers].join(",")}`),
      removeBlocker: async (_repo, blocked, blocker) => {
        if (fail) throw new Error("gh: HTTP 502");
        removed.push(`${blocked}<-${blocker}`);
      },
    };
    return { gh, removed, added };
  }
  async function said(argv: string[], gh: PlanDepsGitHub) {
    const out: string[] = [];
    const [log, err] = [console.log, console.error];
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      return { code: await planDepsMain(argv, gh), text: out.join("\n") };
    } finally {
      [console.log, console.error] = [log, err];
    }
  }
  const LIVE_SHAPE = [
    fam(10, "Convergence", 1),
    fam(11, "Convergence", 1, [10]),
    fam(20, "Convergence", 2, [10, 11]),
    fam(21, "Convergence", 2, [10, 11, 20]),
  ];

  test("the dry run lists every link it would take off, and touches nothing", async () => {
    const s = removing(LIVE_SHAPE, declaring());
    const got = await said(["--repo", "o/r", "--milestone-prefix", "Convergence", "--remove-phase-order", "--also-remove", "21:20"], s.gh);
    expect(got.code, got.text).toBe(0);
    for (const line of ["#20 blocked by #10", "#20 blocked by #11", "#21 blocked by #10", "#21 blocked by #11", "#21 blocked by #20"]) {
      expect(got.text).toContain(line);
    }
    expect(got.text).not.toContain("#11 blocked by #10");
    expect(s.removed).toEqual([]);
    expect(s.added).toEqual([]);
  });

  test("--write takes each one off, adds nothing, and leaves the hand-written link", async () => {
    const s = removing(LIVE_SHAPE, declaring());
    const got = await said(["--repo", "o/r", "--milestone-prefix", "Convergence", "--remove-phase-order", "--also-remove", "21:20", "--write"], s.gh);
    expect(got.code, got.text).toBe(0);
    expect(s.removed.sort()).toEqual(["20<-10", "20<-11", "21<-10", "21<-11", "21<-20"]);
    expect(s.added).toEqual([]);
  });

  test("a declared dependency is never taken off, even when it is also phase order", async () => {
    const s = removing(LIVE_SHAPE, declaring([20, 10]));
    await said(["--repo", "o/r", "--milestone-prefix", "Convergence", "--remove-phase-order", "--write"], s.gh);
    expect(s.removed.sort()).toEqual(["20<-11", "21<-10", "21<-11"]);
  });

  test("a failed removal exits non-zero and says which", async () => {
    const s = removing(LIVE_SHAPE, declaring(), true);
    const got = await said(["--repo", "o/r", "--milestone-prefix", "Convergence", "--remove-phase-order", "--write"], s.gh);
    expect(got.code).toBe(REFUSAL_EXIT);
    expect(got.text).toContain("FAILED");
  });

  test("an --also-remove pair that is not on the tracker refuses before anything is removed", async () => {
    const s = removing(LIVE_SHAPE, declaring());
    const got = await said(["--repo", "o/r", "--milestone-prefix", "Convergence", "--remove-phase-order", "--also-remove", "21:99", "--write"], s.gh);
    expect(got.code).toBe(REFUSAL_EXIT);
    expect(got.text).toContain("#21 is not blocked by #99");
    expect(s.removed).toEqual([]);
  });

  test("argument errors refuse before the tracker is read: a bad pair, --also-remove alone, or --json", async () => {
    for (const argv of [
      ["--remove-phase-order", "--also-remove", "21-20"],
      ["--also-remove", "21:20"],
      ["--remove-phase-order", "--json"],
    ]) {
      let reads = 0;
      const gh: PlanDepsGitHub = {
        ...removing(LIVE_SHAPE, declaring()).gh,
        readIssues: async () => {
          reads++;
          return LIVE_SHAPE;
        },
      };
      const got = await said(["--repo", "o/r", "--milestone-prefix", "Convergence", ...argv], gh);
      expect(got.code, argv.join(" ")).toBe(REFUSAL_EXIT);
      expect(reads, argv.join(" ")).toBe(0);
    }
  });
});
