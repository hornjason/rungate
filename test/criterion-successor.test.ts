/**
 * #2490: when a criterion's last open issue closes and the criterion is still
 * unticked, `rungate criterion-successor` files one successor issue naming it,
 * in the criterion's phase milestone. Serves SC-2625 without completing it:
 * every successor so far was filed and milestoned by hand (#2437, #2463), and
 * each hand milestone is an edit SC-2625's reading counts.
 *
 * Which criteria are owed is `declaredWorkUnaccounted`, the reading
 * `declared-work` takes, so the command and the board cannot disagree about
 * what is uncovered. The planner is pure; the command is driven end to end
 * over a real spec in a temporary tree, with GitHub injected.
 *
 * Criterion ids here are `TST-N`: the parsers accept any `PREFIX-N`, and these
 * name no criterion of this repository.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { criterionAnswer } from "../lib/board-mirror";
import { heldLabelsOf } from "../lib/board-ready-fanout";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { holdLabelsIn } from "../lib/config-readers";
import { noGhLogin } from "./helpers/no-gh-login";
import { DEFAULT_HOLD_LABELS } from "../lib/board-init";
import { filesSectionItems } from "../lib/issue-decomposition";
import { CLOSING_FILES_CAP, NEEDS_RUN_LABEL, decideCloses, readClosingPr, type ClosingPr, planSuccessors, successorTitle, sweepSuccessors } from "../lib/criterion-successor";
import { REFUSAL_EXIT, main, type SuccessorGitHub } from "../scripts/criterion-successor";
import { main as planIssuesMain, type DecomposeGitHub } from "../scripts/plan-issues";

const SPEC = [
  "---",
  "doc-type: spec",
  "testable: true",
  "board:",
  "  scope: active",
  "  prefix: Fixture",
  "---",
  "",
  "# Fixture spec",
  "",
  "## Success Criteria",
  "",
  "- [ ] TST-1: the first thing a consumer can observe is true",
  "- [x] TST-2: the second thing is true",
  "- [ ] TST-3: the third thing is true",
  "",
  "### Phase placement",
  "",
  "| Placement | Criteria |",
  "|---|---|",
  "| **Phase 1** | TST-1, TST-2 |",
  "| **Phase 2** | TST-3 |",
  "",
].join("\n");

const MILESTONES = [
  { number: 11, title: "Fixture Phase 1 — the first" },
  { number: 12, title: "Fixture Phase 2 — the second" },
  { number: 13, title: "Other Phase 1 — another family" },
];

describe("#2490: planSuccessors decides which criteria a closed issue leaves owed by nobody", () => {
  const spec = (path: string) => (path === "specs/FIX.md" ? SPEC : null);

  test("the last open issue for an unticked criterion closes: one successor, naming it, in its phase milestone", () => {
    const plan = planSuccessors({ number: 5, names: ["TST-1"] }, [{ id: "TST-1", source: "specs/FIX.md" }], spec, MILESTONES);
    expect("why" in plan).toBe(false);
    if ("why" in plan) return;
    expect(plan.file).toHaveLength(1);
    const s = plan.file[0]!;
    expect(s.id).toBe("TST-1");
    expect(s.milestone).toEqual({ number: 11, title: "Fixture Phase 1 — the first" });
    expect(s.title).toBe(successorTitle("TST-1", "the first thing a consumer can observe is true"));
    expect(s.body).toContain("## Criteria this serves\n\nTST-1");
    expect(s.body).toContain("#5");
    expect(s.body).toContain("specs/FIX.md");
  });

  test("a criterion declared-work does not read as owed — ticked, or named by another open issue — gets none", () => {
    const plan = planSuccessors({ number: 5, names: ["TST-1", "TST-2"] }, [], spec, MILESTONES);
    expect(plan).toEqual({ file: [], leave: [expect.objectContaining({ id: "TST-1" }), expect.objectContaining({ id: "TST-2" })] });
  });

  test("only what the closed issue named: an owed criterion it did not name is not this run's to file", () => {
    const plan = planSuccessors({ number: 5, names: ["TST-1"] }, [{ id: "TST-1", source: "specs/FIX.md" }, { id: "TST-3", source: "specs/FIX.md" }], spec, MILESTONES);
    expect("file" in plan && plan.file.map(s => s.id)).toEqual(["TST-1"]);
  });

  test("an owed criterion with no milestone for its phase refuses the whole plan, naming it, rather than file it unplaced", () => {
    const plan = planSuccessors({ number: 5, names: ["TST-1", "TST-3"] }, [{ id: "TST-1", source: "specs/FIX.md" }, { id: "TST-3", source: "specs/FIX.md" }], spec, MILESTONES.filter(m => m.number !== 12));
    expect("why" in plan && plan.why).toContain("TST-3");
    expect("why" in plan && plan.why).toContain("phase 2 of the Fixture family");
  });

  // Review of #2534: indexing by id alone kept only the last spec, so the
  // other's owed criterion vanished from the plan without a word.
  test("an owed id two specs both state refuses, naming both, rather than keep one and drop the other", () => {
    const both = (path: string) => (path === "specs/FIX.md" || path === "specs/FIX2.md" ? SPEC : null);
    const plan = planSuccessors({ number: 5, names: ["TST-1"] }, [{ id: "TST-1", source: "specs/FIX.md" }, { id: "TST-1", source: "specs/FIX2.md" }], both, MILESTONES);
    expect("why" in plan && plan.why).toContain("specs/FIX.md and specs/FIX2.md both state it");
  });

  // #2535 (round 4 of #2534's review): two open milestones that both read as
  // the criterion's phase made `.find` pick the first, with no sign the
  // placement was a guess.
  test("two open milestones that read as one phase refuse, naming both, rather than file into the first", () => {
    const twice = [...MILESTONES, { number: 21, title: "Fixture Phase 1 — a stray duplicate" }];
    const plan = planSuccessors({ number: 5, names: ["TST-1"] }, [{ id: "TST-1", source: "specs/FIX.md" }], spec, twice);
    expect("file" in plan, "filed into one of two matching milestones").toBe(false);
    expect("why" in plan && plan.why).toContain("Fixture Phase 1 — the first");
    expect("why" in plan && plan.why).toContain("Fixture Phase 1 — a stray duplicate");
  });

  // The first live successor, #2544, was titled "CRC-N3: **Flag the class of
  // bug**, so …": a title is plain text, and GitHub prints the asterisks.
  test("a title drops the criterion's bold markers, and keeps its words and code spans", () => {
    expect(successorTitle("TST-1", "**Flag the class of bug**, so the author fixes `every` instance")).toBe(
      "TST-1: Flag the class of bug, so the author fixes `every` instance",
    );
    expect(successorTitle("TST-1", "__also__ this")).toBe("TST-1: also this");
    // Review of #2545: markers inside a code span are the code, not emphasis.
    expect(successorTitle("TST-1", "the module's `__init__` validates **input**")).toBe(
      "TST-1: the module's `__init__` validates input",
    );
  });

  test("a spec that cannot be read refuses rather than file a successor with no phase", () => {
    const plan = planSuccessors({ number: 5, names: ["TST-1"] }, [{ id: "TST-1", source: "specs/GONE.md" }], spec, MILESTONES);
    expect("why" in plan && plan.why).toContain("specs/GONE.md");
  });
});

describe("#2490: rungate criterion-successor, end to end over a real spec", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  const tree = () => {
    const root = mkdtempSync(join(tmpdir(), "rg-criterion-successor-"));
    made.push(root);
    mkdirSync(join(root, "specs"), { recursive: true });
    writeFileSync(join(root, "specs", "FIX.md"), SPEC);
    return root;
  };
  const gh = (over: Partial<{ closed: { number: number; state: string; title: string; body: string }; open: { number: number; title: string; body: string | null }[]; mainSpec: string | null }> = {}) => {
    const created: { title: string; body: string; milestone: number }[] = [];
    const api: SuccessorGitHub = {
      specOnDefaultBranch: async () => ("mainSpec" in over ? over.mainSpec! : SPEC),
      issue: async () => over.closed ?? { number: 5, state: "CLOSED", title: "the first thing", body: "## Criteria this serves\n\nTST-1, TST-2", authorAssociation: "OWNER", authorIsBot: false },
      openIssues: async () => over.open ?? [],
      milestones: async () => MILESTONES,
      closedIssues: async () => [],
      createIssue: async (_repo, i) => {
        created.push(i);
        return 100 + created.length;
      },
    };
    return { api, created };
  };
  const run = async (argv: string[], root: string, api: SuccessorGitHub) => {
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      const code = await main(argv, root, api, { GITHUB_TOKEN: "t" });
      return { code, out: out.join("\n") };
    } finally {
      console.log = log;
      console.error = err;
    }
  };

  test("is a registered command that ships", () => {
    expect(CLI_COMMANDS["criterion-successor"]?.script).toBe("scripts/criterion-successor.ts");
  });

  test("with --write it files one successor for the unticked criterion, in its milestone, and none for the ticked one", async () => {
    const { api, created } = gh();
    const r = await run(["--issue", "5", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created).toHaveLength(1);
    expect(created[0]!.milestone).toBe(11);
    expect(created[0]!.body).toContain("## Criteria this serves\n\nTST-1");
    expect(r.out).toContain("filed #101");
  });

  test("without --write it files nothing and says what it would file", async () => {
    const { api, created } = gh();
    const r = await run(["--issue", "5", "--repo", "o/n"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([]);
    expect(r.out).toContain("would file");
    expect(r.out).toContain("TST-1");
  });

  // #3350: #3338 and #3341 were filed for CRC-C1 and CRC-M7, which main had
  // ticked 20 and 10 minutes before. The filing was by a run whose tree was
  // older than main; the workflow's own run had left both ("ticked"). The tree
  // a run reads is not the default branch, so a successor is confirmed against
  // the default branch as GitHub holds it, at the moment it would be written.
  const TICKED_ON_MAIN = SPEC.replace("- [ ] TST-1:", "- [x] TST-1:");

  test("#3350: a criterion unticked in this tree but ticked on the default branch is left, naming the tick, and nothing is filed", async () => {
    const { api, created } = gh({ mainSpec: TICKED_ON_MAIN });
    const r = await run(["--issue", "5", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created, "filed a successor for a criterion the default branch has ticked").toEqual([]);
    expect(r.out).toMatch(/leave TST-1: .*ticked on the default branch.*specs\/FIX\.md/);
    expect(r.out).not.toContain("filed #");
  });

  test("#3350: the same read applies without --write, so a dry run never promises a successor main would refuse", async () => {
    const { api } = gh({ mainSpec: TICKED_ON_MAIN });
    const r = await run(["--issue", "5", "--repo", "o/n"], tree(), api);
    expect(r.out).not.toContain("would file");
    expect(r.out).toContain("leave TST-1");
  });

  test("#3350: a spec the default branch cannot be read for refuses and files nothing, rather than file on a stale tree", async () => {
    const { api, created } = gh({ mainSpec: null });
    const r = await run(["--issue", "5", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(REFUSAL_EXIT);
    expect(created).toEqual([]);
    expect(r.out).toContain("specs/FIX.md");
  });

  test("#3350: a criterion the default branch no longer states is left, not filed", async () => {
    const { api, created } = gh({ mainSpec: SPEC.replace("- [ ] TST-1: the first thing a consumer can observe is true\n", "") });
    const r = await run(["--issue", "5", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([]);
    expect(r.out).toContain("leave TST-1");
  });

  test("#3350: a criterion main has moved to another phase, or reworded, is left rather than filed from this tree's reading", async () => {
    const variants = [
      SPEC.replace("| **Phase 1** | TST-1, TST-2 |", "| **Phase 1** | TST-2 |").replace("| **Phase 2** | TST-3 |", "| **Phase 2** | TST-1, TST-3 |"),
      SPEC.replace("the first thing a consumer can observe is true", "the first thing, reworded on main, is true"),
      // #3557: the body's "How we will know" depends on `needs:`, so a kind main changed is stale too.
      SPEC.replace("- [ ] TST-1: the first thing a consumer can observe is true", "- [ ] TST-1: the first thing a consumer can observe is true\n      needs: run"),
    ];
    for (const mainSpec of variants) {
      const { api, created } = gh({ mainSpec });
      const r = await run(["--issue", "5", "--repo", "o/n", "--write"], tree(), api);
      expect(r.code, r.out).toBe(0);
      expect(created, "filed from a stale placement or wording").toEqual([]);
      expect(r.out).toMatch(/leave TST-1: .*differently/);
    }
  });

  test("#3350: a spec the default branch has taken off the board (scope not active) is left, not filed", async () => {
    const { api, created } = gh({ mainSpec: SPEC.replace("  scope: active", "  scope: deferred") });
    const r = await run(["--issue", "5", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([]);
    expect(r.out).toMatch(/leave TST-1: .*differently/);
  });

  test("another open issue still naming the criterion — or the first run's successor — means none is filed", async () => {
    const { api, created } = gh({ open: [{ number: 101, title: "TST-1: the first thing", body: "## Criteria this serves\n\nTST-1" }] });
    const r = await run(["--issue", "5", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([]);
  });

  // Review of #2534: a criterion an accepted, unmerged ADR plans is filed by
  // that ADR's merge, so it is not owed here either — the argument
  // board-snapshot passes to readDeclaredWork, passed the same way.
  test("a criterion an unmerged ADR already plans gets no successor, and the default reads that plan", async () => {
    const { api, created } = gh();
    const out: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      const code = await main(["--issue", "5", "--repo", "o/n", "--write"], tree(), api, { GITHUB_TOKEN: "t" }, () => new Map([["TST-1", "docs/adr/ADR-099.md"]]));
      expect(code, out.join("\n")).toBe(0);
    } finally {
      console.log = log;
    }
    expect(created).toEqual([]);
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "criterion-successor.ts"), "utf-8");
    expect(src).toContain("r => plannedByUnmergedAdr(r, LIVE_GIT(r))");
    expect(src).toContain("readDeclaredWork(projectRoot, coverage.specs.map(placementRow), planned(projectRoot))");
  });

  test("an issue that is still open, a missing or malformed --issue, or no credential is refused before anything is filed", async () => {
    const root = tree();
    const open = gh({ closed: { number: 5, state: "OPEN", title: "x", body: "TST-1" } });
    expect((await run(["--issue", "5", "--repo", "o/n", "--write"], root, open.api)).code).toBe(REFUSAL_EXIT);
    expect(open.created).toEqual([]);
    for (const argv of [["--repo", "o/n"], ["--issue", "five", "--repo", "o/n"], ["--issue", "", "--repo", "o/n"]]) {
      const r = await run(argv, root, gh().api);
      expect(r.code, `${JSON.stringify(argv)}: ${r.out}`).toBe(REFUSAL_EXIT);
    }
    const out: string[] = [];
    const err = console.error;
    const noGh = noGhLogin(); // #3825: "no credential" now includes gh's stored login
    const path = process.env.PATH;
    process.env.PATH = noGh.PATH;
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      expect(await main(["--issue", "5", "--repo", "o/n"], root, gh().api, {})).toBe(REFUSAL_EXIT);
    } finally {
      console.error = err;
      process.env.PATH = path;
      noGh.cleanup();
    }
    expect(out.join("\n")).toMatch(/credential/);
  });
});

/**
 * #2541: an issue closed while criterion-label.yml missed its `closed` event
 * never got a successor — an Actions outage, a disabled workflow, a close from
 * before #2532. `--sweep` reads every criterion `declared-work` reads as owed,
 * cites the most recent closed issue that named it, and files the same
 * successor the per-issue path would. Raised in #2540's review.
 */
describe("#2541: planSuccessors over every owed criterion, citing the issue that last named it", () => {
  const spec = (path: string) => (path === "specs/FIX.md" ? SPEC : null);
  const owed = [
    { id: "TST-1", source: "specs/FIX.md" },
    { id: "TST-3", source: "specs/FIX.md" },
  ];

  test("each owed criterion gets one successor, citing its own last issue, in its own phase", () => {
    const plan = sweepSuccessors(owed, new Map([["TST-1", 7], ["TST-3", 6]]), spec, MILESTONES);
    expect("why" in plan, JSON.stringify(plan)).toBe(false);
    if ("why" in plan) return;
    expect(plan.file.map(f => [f.id, f.milestone.number])).toEqual([["TST-1", 11], ["TST-3", 12]]);
    expect(plan.file[0]!.body).toContain("#7");
    expect(plan.file[1]!.body).toContain("#6");
    // The per-issue body says "when #N closed"; a sweep files later, and says so.
    expect(plan.file[0]!.body).toContain("not answering #7's own close");
    expect(plan.file[0]!.body).not.toContain("when #7 closed");
  });

  test("an owed criterion no closed issue ever named is left, not filed: there is nothing to succeed", () => {
    const plan = sweepSuccessors(owed, new Map([["TST-1", 7]]), spec, MILESTONES);
    expect("file" in plan && plan.file.map(f => f.id)).toEqual(["TST-1"]);
    expect("leave" in plan && plan.leave).toEqual([expect.objectContaining({ id: "TST-3" })]);
    // Review of #2545: an issue closed as not planned may well name it, so the
    // reason says what was looked for, not that nobody ever named it.
    expect("leave" in plan && plan.leave[0]!.why).toMatch(/closed as completed/);
  });

  test("one refusal refuses the whole sweep, the per-issue path's rule", () => {
    const plan = sweepSuccessors(owed, new Map([["TST-1", 7], ["TST-3", 6]]), spec, MILESTONES.filter(m => m.number !== 12));
    expect("file" in plan, "filed TST-1 while TST-3 had nowhere to go").toBe(false);
    expect("why" in plan && plan.why).toContain("TST-3");
  });
});

describe("#2541: rungate criterion-successor --sweep, end to end over a real spec", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  const tree = () => {
    const root = mkdtempSync(join(tmpdir(), "rg-criterion-sweep-"));
    made.push(root);
    mkdirSync(join(root, "specs"), { recursive: true });
    writeFileSync(join(root, "specs", "FIX.md"), SPEC);
    return root;
  };
  type Closed = {
    number: number;
    title: string;
    body: string | null;
    closedAt: string;
    stateReason: string | null;
    authorAssociation: string;
    authorIsBot: boolean;
  };
  const OWNER = { authorAssociation: "OWNER", authorIsBot: false };
  const serves = (ids: string) => `## Criteria this serves\n\n${ids}`;
  const CLOSED: Closed[] = [
    { number: 5, title: "older", body: serves("TST-1"), closedAt: "2026-11-01T00:00:00Z", stateReason: "completed", ...OWNER },
    { number: 7, title: "newer", body: serves("TST-1"), closedAt: "2026-11-10T00:00:00Z", stateReason: "completed", ...OWNER },
    // Closed as not planned, between #5 and #7: never the citation, and #7's
    // later completed close is the newer word (#3351 covers the opposite order).
    { number: 8, title: "declined", body: serves("TST-1"), closedAt: "2026-11-08T00:00:00Z", stateReason: "not_planned", ...OWNER },
    // Newest of all, about a criterion that is ticked: never a citation for TST-1.
    { number: 9, title: "about the second thing", body: serves("TST-2"), closedAt: "2026-11-15T00:00:00Z", stateReason: "completed", ...OWNER },
    // #2546: an outsider files an issue naming TST-1 and closes it as completed
    // themselves. Newer than #7, and not a citation.
    { number: 10, title: "drive-by", body: serves("TST-1"), closedAt: "2026-11-18T00:00:00Z", stateReason: "completed", authorAssociation: "NONE", authorIsBot: false },
    // A successor filed by the workflow's own bot reads as NONE too, and IS a
    // citation: excluding bots would break the chain the sweep continues.
    // Closed before GitHub recorded a reason: null is not a decline.
    { number: 6, title: "third", body: serves("TST-3"), closedAt: "2026-11-05T00:00:00Z", stateReason: null, authorAssociation: "NONE", authorIsBot: true },
    { number: 11, title: "drive-by, third", body: serves("TST-3"), closedAt: "2026-11-19T00:00:00Z", stateReason: "completed", authorAssociation: "CONTRIBUTOR", authorIsBot: false },
  ];
  const gh = (over: { open?: { number: number; title: string; body: string | null }[]; closed?: () => Promise<Closed[]>; mainSpec?: string } = {}) => {
    const created: { title: string; body: string; milestone: number }[] = [];
    let reads = 0;
    const api: SuccessorGitHub = {
      specOnDefaultBranch: async () => over.mainSpec ?? SPEC,
      issue: async () => {
        throw new Error("a sweep reads no single issue");
      },
      openIssues: async () => over.open ?? [],
      milestones: async () => MILESTONES,
      closedIssues: async () => {
        reads++;
        return over.closed ? over.closed() : CLOSED;
      },
      createIssue: async (_repo, i) => {
        created.push(i);
        return 200 + created.length;
      },
    };
    return { api, created, reads: () => reads };
  };
  const run = async (argv: string[], root: string, api: SuccessorGitHub) => {
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      const code = await main(argv, root, api, { GITHUB_TOKEN: "t" }, () => new Map());
      return { code, out: out.join("\n") };
    } finally {
      console.log = log;
      console.error = err;
    }
  };

  // #3350: the sweep files through the same planner, so it confirms the same way.
  test("#3350: a sweep leaves every criterion the default branch has ticked, whatever this tree reads", async () => {
    const { api, created } = gh({ mainSpec: SPEC.replace(/- \[ \] /g, "- [x] ") });
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created, "filed for criteria the default branch has ticked").toEqual([]);
    expect(r.out).toContain("leave TST-1");
    expect(r.out).toContain("leave TST-3");
  });

  test("with --write it files one successor per owed criterion, citing the newest trusted issue closed as completed that names it", async () => {
    const { api, created, reads } = gh();
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created.map(c => c.milestone)).toEqual([11, 12]);
    expect(created[0]!.body).toContain("## Criteria this serves\n\nTST-1");
    expect(created[0]!.body, "cited #9, which names TST-2").not.toContain("#9");
    expect(created[0]!.body, "cited #8, which was closed as not planned").not.toContain("#8");
    expect(created[0]!.body).toContain("#7");
    expect(created[1]!.body).toContain("#6");
    // One read of the closed issues, however many criteria are owed (#2546).
    expect(reads()).toBe(1);
  });

  test("#2546: an issue its outsider author closed as completed is never the citation; a bot's successor is", async () => {
    const { api, created } = gh();
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created[0]!.body, "cited #10, an outsider's self-closed issue").not.toContain("#10");
    expect(created[1]!.body, "cited #11, a contributor's self-closed issue").not.toContain("#11");
    expect(created[1]!.body, "skipped #6, the bot-filed successor").toContain("#6");
  });

  test("a criterion an open issue still names is not owed, and not filed", async () => {
    const { api, created } = gh({ open: [{ number: 40, title: "x", body: serves("TST-3") }] });
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created.map(c => c.milestone)).toEqual([11]);
  });

  // #4915: `criterionAnswer.names` reads the fixed forms only (#4902), so an open issue that names
  // a criterion in prose read as carrying nobody, and a successor was filed over live work.
  test("#4915: a criterion an open issue names only in prose is held and named, never filed over", async () => {
    const open = [{ number: 40, title: "x", body: "Some work.\nThis is the same work as TST-3, said in a sentence." }];
    const { api, created } = gh({ open });
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created.map(c => c.milestone), "a successor was filed for TST-3 while #40 names it in prose").toEqual([11]);
    expect(r.out).toContain("leave TST-3: #40 line 2 names TST-3 outside");
  });

  // review of #4925: a successor's own body quotes its criterion's text in a blockquote, and that
  // text can name a sibling id; the tool's own quote is not someone's work on that sibling.
  test("#4915: a criterion named only inside a blockquote (a successor's quoted text) is not held", async () => {
    const open = [{ number: 40, title: "x", body: "## What must become true\n\n> turns red when TST-3 is broken\n" }];
    const { api, created } = gh({ open });
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created.map(c => c.milestone), "TST-3 was held by a quoted criterion text").toEqual([11, 12]);
    expect(r.out).not.toContain("leave TST-3: #40");
  });

  test("#4915: CONTROL: a prose mention of a ticked criterion holds nothing", async () => {
    const open = [{ number: 40, title: "x", body: "Mentions TST-2 in a sentence, which is ticked." }];
    const { api, created } = gh({ open });
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created.map(c => c.milestone)).toEqual([11, 12]);
  });

  test("a second run, with the first run's successors open, files nothing and reads no closed issue", async () => {
    const { api, created, reads } = gh({
      open: [
        { number: 201, title: "TST-1: a", body: serves("TST-1") },
        { number: 202, title: "TST-3: b", body: serves("TST-3") },
      ],
    });
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([]);
    expect(reads(), "nothing owed, so nothing to read").toBe(0);
  });

  test("without --write it files nothing and says what it would file", async () => {
    const { api, created } = gh();
    const r = await run(["--sweep", "--repo", "o/n"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([]);
    expect(r.out).toContain("would file");
  });

  test("a closed-issue read that fails files nothing, and names why", async () => {
    const { api, created } = gh({
      closed: async () => {
        throw new Error("API rate limit exceeded");
      },
    });
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(REFUSAL_EXIT);
    expect(created).toEqual([]);
    expect(r.out).toContain("API rate limit exceeded");
  });

  // #3351: "Leave as is" has to be a state the tracker keeps. #3258
  // was closed as not planned at 16:45Z and #3349 was filed for it at 16:46Z.
  test("#3351: a not-planned close newer than a completed one defers the criterion: nothing is filed for it", async () => {
    const declined: Closed = { number: 12, title: "leave it", body: serves("TST-1"), closedAt: "2026-11-20T00:00:00Z", stateReason: "not_planned", ...OWNER };
    const { api, created } = gh({ closed: async () => [...CLOSED, declined] });
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created.map(c => c.milestone), "refiled TST-1 though #12 declined it, or lost TST-3").toEqual([12]);
    expect(r.out).toMatch(/leave TST-1: #12 was closed as not planned/);
  });

  test("#3351: a completed close after a not-planned one is the newer word, and files", async () => {
    const declined: Closed = { number: 12, title: "leave it", body: serves("TST-1"), closedAt: "2026-11-20T00:00:00Z", stateReason: "not_planned", ...OWNER };
    const later: Closed = { number: 13, title: "did it after all", body: serves("TST-1"), closedAt: "2026-11-21T00:00:00Z", stateReason: "completed", ...OWNER };
    const { api, created } = gh({ closed: async () => [...CLOSED, declined, later] });
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created.map(c => c.milestone)).toEqual([11, 12]);
    expect(created[0]!.body).toContain("#13");
  });

  test("#3351: an outsider's not-planned close defers nothing", async () => {
    const outsider: Closed = { number: 12, title: "drive-by", body: serves("TST-1"), closedAt: "2026-11-20T00:00:00Z", stateReason: "not_planned", authorAssociation: "NONE", authorIsBot: false };
    const { api, created } = gh({ closed: async () => [...CLOSED, outsider] });
    const r = await run(["--sweep", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created.map(c => c.milestone)).toEqual([11, 12]);
  });

  test("#3351: an outsider's issue is no citation on the close path either: nothing is filed for it", async () => {
    const created: unknown[] = [];
    const api: SuccessorGitHub = {
      specOnDefaultBranch: async () => SPEC,
      issue: async () => ({ number: 5, state: "CLOSED", title: "TST-1", body: serves("TST-1"), stateReason: "not_planned", authorAssociation: "NONE", authorIsBot: false }),
      openIssues: async () => [],
      milestones: async () => MILESTONES,
      closedIssues: async () => [],
      createIssue: async (_r, i) => {
        created.push(i);
        return 400;
      },
    };
    const r = await run(["--issue", "5", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created.length).toBe(0);
  });

  // The close event and the sweep read one rule: the newest trusted close that
  // names a criterion decides it, so a late event for an older close files nothing.
  test("#3351: a late close event for an older completed close does not overturn a newer not-planned one", async () => {
    const created: unknown[] = [];
    const api: SuccessorGitHub = {
      specOnDefaultBranch: async () => SPEC,
      issue: async () => ({ number: 5, state: "CLOSED", title: "TST-1", body: serves("TST-1"), stateReason: "completed", closedAt: "2026-11-10T00:00:00Z", authorAssociation: "OWNER", authorIsBot: false }),
      openIssues: async () => [],
      milestones: async () => MILESTONES,
      closedIssues: async () => [
        { number: 5, title: "TST-1", body: serves("TST-1"), closedAt: "2026-11-10T00:00:00Z", stateReason: "completed", ...OWNER },
        { number: 12, title: "leave it", body: serves("TST-1"), closedAt: "2026-11-20T00:00:00Z", stateReason: "not_planned", ...OWNER },
      ],
      createIssue: async (_r, i) => {
        created.push(i);
        return 400;
      },
    };
    const r = await run(["--issue", "5", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([]);
    expect(r.out).toMatch(/leave TST-1: #12 was closed as not planned/);
  });

  test("#3351: a close event whose own issue the listing lags on still decides (not planned over an older completed, and the reverse)", async () => {
    for (const [reason, older, filed, cited] of [["not_planned", "completed", 0, ""], ["completed", "not_planned", 1, "#12"]] as const) {
      const created: { body: string }[] = [];
      const api: SuccessorGitHub = {
        specOnDefaultBranch: async () => SPEC,
        issue: async () => ({ number: 12, state: "CLOSED", title: "TST-1", body: serves("TST-1"), stateReason: reason, closedAt: "2026-11-20T00:00:00Z", authorAssociation: "OWNER", authorIsBot: false }),
        openIssues: async () => [],
        milestones: async () => MILESTONES,
        closedIssues: async () => [{ number: 7, title: "TST-1", body: serves("TST-1"), closedAt: "2026-11-10T00:00:00Z", stateReason: older, ...OWNER }],
        createIssue: async (_r, i) => {
          created.push(i);
          return 400;
        },
      };
      const r = await run(["--issue", "12", "--repo", "o/n", "--write"], tree(), api);
      expect(r.code, r.out).toBe(0);
      expect(created.length, `${reason}: ${r.out}`).toBe(filed);
      if (filed === 1) expect(created[0]!.body).toContain(cited);
    }
  });

  test("#3351: a duplicate close event after a not-planned one leaves the criterion, as the sweep does", async () => {
    const created: unknown[] = [];
    const api: SuccessorGitHub = {
      specOnDefaultBranch: async () => SPEC,
      issue: async () => ({ number: 20, state: "CLOSED", title: "TST-1", body: serves("TST-1"), stateReason: "duplicate", closedAt: "2026-11-22T00:00:00Z", authorAssociation: "OWNER", authorIsBot: false }),
      openIssues: async () => [],
      milestones: async () => MILESTONES,
      closedIssues: async () => [{ number: 12, title: "TST-1", body: serves("TST-1"), closedAt: "2026-11-20T00:00:00Z", stateReason: "not_planned", ...OWNER }],
      createIssue: async (_r, i) => {
        created.push(i);
        return 400;
      },
    };
    const r = await run(["--issue", "20", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([]);
    expect(r.out).toMatch(/leave TST-1: #12 was closed as not planned/);
  });

  test("#3351: a duplicate close event after a completed one is skipped, so the completed close decides and a successor is filed", async () => {
    const created: { body: string }[] = [];
    const api: SuccessorGitHub = {
      specOnDefaultBranch: async () => SPEC,
      issue: async () => ({ number: 20, state: "CLOSED", title: "TST-1", body: serves("TST-1"), stateReason: "duplicate", closedAt: "2026-11-22T00:00:00Z", authorAssociation: "OWNER", authorIsBot: false }),
      openIssues: async () => [],
      milestones: async () => MILESTONES,
      closedIssues: async () => [{ number: 7, title: "TST-1", body: serves("TST-1"), closedAt: "2026-11-20T00:00:00Z", stateReason: "completed", ...OWNER }],
      createIssue: async (_r, i) => {
        created.push(i);
        return 400;
      },
    };
    const r = await run(["--issue", "20", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(0);
    expect(created.length, r.out).toBe(1);
    expect(created[0]!.body).toContain("#7");
    expect(r.out).not.toMatch(/leave TST-1/);
  });

  test("#3351: two closes in the same second decide by issue number, not listing order", () => {
    const mk = (number: number, stateReason: string) => ({ number, closedAt: "2026-11-20T00:00:00Z", stateReason, names: ["TST-1"] }) as never;
    const a = decideCloses([mk(12, "not_planned"), mk(13, "completed")], ["TST-1"]);
    const b = decideCloses([mk(13, "completed"), mk(12, "not_planned")], ["TST-1"]);
    expect([...a.lastNamer], "higher number wins").toEqual([["TST-1", 13]]);
    expect([...b.lastNamer]).toEqual([...a.lastNamer]);
    expect([...a.deferred]).toEqual([]);
  });

  test("#3351: the close event of an issue closed as not planned files no successor", async () => {
    for (const [reason, filed] of [["not_planned", 0], ["completed", 1], [null, 1], ["duplicate", 0]] as const) {
      const created: { title: string; body: string; milestone: number }[] = [];
      const api: SuccessorGitHub = {
        specOnDefaultBranch: async () => SPEC,
        issue: async () => ({ number: 5, state: "CLOSED", title: "TST-1", body: serves("TST-1"), stateReason: reason, authorAssociation: "OWNER", authorIsBot: false }),
        openIssues: async () => [],
        milestones: async () => MILESTONES,
        closedIssues: async () => [],
        createIssue: async (_r, i) => {
          created.push(i);
          return 300 + created.length;
        },
      };
      const r = await run(["--issue", "5", "--repo", "o/n", "--write"], tree(), api);
      expect(r.code, r.out).toBe(0);
      expect(created.length, `state_reason ${reason}: ${r.out}`).toBe(filed);
      if (reason === "not_planned") expect(r.out).toMatch(/leave TST-1: #5 was closed as not planned/);
    }
  });

  // #2546: forty owed criteria, more than the search API's ~30 a minute. One
  // read serves them all, so the sweep completes.
  test("#2546: a sweep over more owed criteria than the search limit allows completes, from one read", async () => {
    const MANY = 40;
    const ids = Array.from({ length: MANY }, (_, i) => `TST-${i + 1}`);
    const spec = [
      ...SPEC.split("## Success Criteria")[0]!.split("\n"),
      "## Success Criteria",
      "",
      ...ids.map(id => `- [ ] ${id}: thing ${id} is true`),
      "",
      "### Phase placement",
      "",
      "| Placement | Criteria |",
      "|---|---|",
      `| **Phase 1** | ${ids.join(", ")} |`,
      "",
    ].join("\n");
    const root = tree();
    writeFileSync(join(root, "specs", "FIX.md"), spec);
    const { api, created, reads } = gh({
      mainSpec: spec,
      closed: async () => [{ number: 50, title: "the lot", body: serves(ids.join(", ")), closedAt: "2026-11-01T00:00:00Z", stateReason: "completed", ...OWNER }],
    });
    const r = await run(["--sweep", "--repo", "o/n", "--write"], root, api);
    expect(r.code, r.out).toBe(0);
    expect(created).toHaveLength(MANY);
    expect(reads()).toBe(1);
  });

  test("--sweep with --issue is refused: one run asks one question", async () => {
    const { api, created } = gh();
    const r = await run(["--sweep", "--issue", "5", "--repo", "o/n", "--write"], tree(), api);
    expect(r.code, r.out).toBe(REFUSAL_EXIT);
    expect(created).toEqual([]);
  });
});

/**
 * #3160: PR #3122 (ADR-032) said `Fixes #1664` and merged at 18:07Z on
 * 2026-11-30, and two filers fired on that one merge. criterion-label.yml's
 * successor step filed #3156 and #3157 at 18:07:51-52. adr-accepted.yml's
 * `plan-issues --decompose` filed #3158 and #3159, with the same titles, at
 * 18:08:05. The planner reuses an open issue by title, and a rerun did reuse
 * #3156 and #3157, so the titles were not the gap. The planner read the open
 * titles first, one page, then read 31 pages of closed issues, and filed
 * against the first read: the successor filed in between.
 *
 * One tracker and both commands, in each order they can run, with ADR-032's
 * convention: each row's outcome is the title the successor gives its
 * criterion. After the merge the #2323 guard compares main with main, so it
 * exempts nothing: `planned` is passed empty, as it reads there.
 */
describe("#3160: a merge that accepts an ADR planning a criterion and closes its carrier files one issue for it", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  const IDS = ["TST-1", "TST-2", "TST-3"];
  const ONE = successorTitle("TST-1", "the first thing a consumer can observe is true");
  const THREE = successorTitle("TST-3", "the third thing is true");
  /** ADR-032's shape: one row per criterion the carrier names, the second waiting on the first and the first on an open issue. */
  const ADR = [
    "# ADR-998: a fixture decision",
    "",
    "## Decomposition",
    "",
    "| Criterion | Outcome | Files | Milestone | Blocked by |",
    "|---|---|---|---|---|",
    `| TST-1 | ${ONE} | lib/a.ts | — | #77 |`,
    `| TST-3 | ${THREE} | lib/b.ts | — | ${ONE} |`,
    "",
  ].join("\n");

  const quiet = async (f: () => Promise<number>) => {
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      return { code: await f(), out: out.join("\n") };
    } finally {
      console.log = log;
      console.error = err;
    }
  };

  type Issue = { number: number; title: string; body: string; open: boolean; blockedBy: number[] };
  const world = () => {
    const root = mkdtempSync(join(tmpdir(), "rg-criterion-successor-3160-"));
    made.push(root);
    mkdirSync(join(root, "specs"), { recursive: true });
    writeFileSync(join(root, "specs", "FIX.md"), SPEC);
    mkdirSync(join(root, "docs", "adr"), { recursive: true });
    writeFileSync(join(root, "docs", "adr", "ADR-998-fixture.md"), ADR);
    const issues: Issue[] = [
      { number: 5, title: "the carrier of TST-1 and TST-3", body: "## Criteria this serves\n\nTST-1, TST-3", open: false, blockedBy: [] },
      { number: 77, title: "an open issue the ADR waits on", body: "It serves no criterion: a fixture blocker.", open: true, blockedBy: [] },
    ];
    const file = (title: string, body: string) => {
      const number = 100 + issues.length;
      issues.push({ number, title, body, open: true, blockedBy: [] });
      return number;
    };
    const open = () => issues.filter(i => i.open);
    const successorApi: SuccessorGitHub = {
      specOnDefaultBranch: async () => readFileSync(join(root, "specs", "FIX.md"), "utf-8"),
      issue: async (_r, n) => {
        const i = issues.find(x => x.number === n)!;
        return { number: i.number, state: i.open ? "OPEN" : "CLOSED", title: i.title, body: i.body, authorAssociation: "OWNER", authorIsBot: false };
      },
      openIssues: async () => open().map(i => ({ number: i.number, title: i.title, body: i.body })),
      milestones: async () => MILESTONES,
      closedIssues: async () => [],
      createIssue: async (_r, i) => file(i.title, i.body),
    };
    const successor = async () => {
      const r = await quiet(() => main(["--issue", "5", "--repo", "o/n", "--write"], root, successorApi, { GITHUB_TOKEN: "t" }, () => new Map()));
      expect(r.code, r.out).toBe(0);
    };
    /** `during` runs inside one of the planner's reads: the closed-issue read, where the successor filed on 2026-11-30, by default. */
    const planner = async (during: () => Promise<unknown> = async () => {}, at: "closedTitles" | "milestones" = "closedTitles") => {
      const inside = async (read: typeof at) => (read === at ? await during() : undefined);
      const api: DecomposeGitHub = {
        openTitles: async () => new Map(open().map(i => [i.title, i.number] as const)),
        closedTitles: async () => {
          await inside("closedTitles");
          return new Map();
        },
        milestones: async () => {
          await inside("milestones");
          return new Set(MILESTONES.map(m => m.title));
        },
        issueStates: async (_r, ns) =>
          new Map(
            ns.flatMap(n => {
              const i = issues.find(x => x.number === n);
              return i === undefined ? [] : [[n, i.open ? ("open" as const) : ("closed" as const)] as const];
            }),
          ),
        create: async (_r, i) => file(i.title, i.body),
        addBlockedBy: async (_r, blocked, blocker) => void issues.find(x => x.number === blocked)!.blockedBy.push(blocker),
        blockedBy: async (_r, n) => [...issues.find(x => x.number === n)!.blockedBy],
      };
      const r = await quiet(() =>
        planIssuesMain(["--decompose", "docs/adr/ADR-998-fixture.md", "--repo", "o/n", "--project-root", root, "--write"], undefined as never, api),
      );
      expect(r.code, r.out).toBe(0);
    };
    const naming = (id: string) => open().filter(i => criterionAnswer(i, IDS).names.includes(id));
    return { successor, planner, naming, issues, file };
  };
  type World = ReturnType<typeof world>;

  const ORDERS: [string, (w: World) => Promise<unknown>][] = [
    ["the successor runs to the end, then the planner", async w => (await w.successor(), await w.planner())],
    ["the planner runs to the end, then the successor", async w => (await w.planner(), await w.successor())],
    ["the successor files while the planner reads the closed issues, the 2026-11-30 order", async w => await w.planner(() => w.successor())],
    // The open titles are the LAST read, not only the one after the slow one.
    ["the successor files while the planner reads the milestones", async w => await w.planner(() => w.successor(), "milestones")],
  ];
  for (const [order, run] of ORDERS) {
    test(`${order}: one open issue per criterion, carrying the ADR's blocked-by links`, async () => {
      const w = world();
      await run(w);
      const one = w.naming("TST-1");
      const three = w.naming("TST-3");
      expect(one.map(i => i.title), "open issues naming TST-1").toEqual([ONE]);
      expect(three.map(i => i.title), "open issues naming TST-3").toEqual([THREE]);
      expect(one[0]!.blockedBy, "TST-1's issue waits on #77").toEqual([77]);
      expect(three[0]!.blockedBy, "TST-3's issue waits on TST-1's").toEqual([one[0]!.number]);
    });
  }

  // Review of #3166 (round 4): with the open titles read only after the
  // slow closed read, a row's issue that was open when the run started and
  // closed during that read, after its page was walked, was in neither
  // reading, and the row was filed again. Main reads the open titles first
  // and sees it, so the open titles are read before AND after the slow reads.
  test("a row's issue that is open when the planner starts and closes during its closed read is not filed again", async () => {
    const w = world();
    const one = w.file(ONE, "the first row's issue, from an earlier run");
    w.file(THREE, "the second row's issue, from an earlier run");
    const before = w.issues.length;
    await w.planner(async () => {
      w.issues.find(i => i.number === one)!.open = false;
    });
    expect(w.issues.length, "issues filed again").toBe(before);
  });
});

// CRC-A1 is a `needs: run` criterion and ADR-046 says a test claim must never
// be how it is known (ADR-033 decision 5). These tests do not claim it: the
// run proof ticks it, and this file proves only what the successor's body asks for.
describe("#3557: a needs: run criterion's successor asks for the run proof, never a test claim", () => {
  const RUN_SPEC = SPEC.replace("- [ ] TST-1: the first thing a consumer can observe is true", "- [ ] TST-1: the first thing a consumer can observe is true\n      needs: run");
  const TEST_SPEC = SPEC.replace("- [ ] TST-1: the first thing a consumer can observe is true", "- [ ] TST-1: the first thing a consumer can observe is true\n      needs: test");
  const plan = (text: string) => {
    const p = planSuccessors({ number: 5, names: ["TST-1"] }, [{ id: "TST-1", source: "specs/FIX.md" }], path => (path === "specs/FIX.md" ? text : null), MILESTONES);
    if ("why" in p) throw new Error(p.why);
    return p.file[0]!.body;
  };

  test("needs: run — the body names the run proof and does not ask for a test claim", () => {
    const body = plan(RUN_SPEC);
    expect(body).toContain("proved-by: run <date> <command>");
    expect(body).toContain("ADR-046");
    expect(body).not.toContain("declaring position");
    expect(body).not.toContain("ticks it from that claim");
    expect(body).toContain("## Criteria this serves\n\nTST-1");
  });

  test("needs: test, and a criterion with no needs line — the test-claim sentence is unchanged", () => {
    for (const text of [TEST_SPEC, SPEC]) {
      const body = plan(text);
      expect(body).toContain("A test names TST-1 in a declaring position");
      expect(body).not.toContain("proved-by: run");
    }
  });

  // #4178: the recorder reads merged PRs for the pre-PR artefact criteria and nothing
  // else, and a consumer's package does not ship it. Naming it for TST-1 sent three
  // fleetglass issues to a tool that cannot read their run.
  test("#4178: a consumer's needs: run criterion is not sent to a recorder that cannot read it", () => {
    const body = plan(RUN_SPEC);
    expect(body).not.toContain("pre-pr-evidence-reading");
    expect(body).toContain("no rungate tool records this criterion's run yet");
    expect(body).toContain("never hand-write that line");
    expect(body).toContain("a command that ran, and a dated reading anyone can re-take");
    expect(body).toContain("Name the command that takes the reading, and what it must print for the criterion to be met.");
  });

  test("#4178: a pre-PR artefact criterion (the rule-checked ones) still names the recorder", () => {
    for (const id of ["CRC-A1", "CRC-A2"]) {
      const text = RUN_SPEC.replaceAll("TST-1", id);
      const p = planSuccessors({ number: 5, names: [id] }, [{ id, source: "specs/FIX.md" }], path => (path === "specs/FIX.md" ? text : null), MILESTONES);
      if ("why" in p) throw new Error(p.why);
      const body = p.file[0]!.body;
      expect(body).toContain(`bun scripts/pre-pr-evidence-reading.ts --criterion ${id} --record`);
      expect(body).not.toContain("no rungate tool records");
    }
  });
});

// #3888: rungate #3768, CRC-B8's only open issue, closed with CRC-B8 unticked and
// criterion-successor printed nothing and filed nothing. Two defects: a run that
// filed nothing never said why, and the closed issue could count as its own carrier.
describe("#3888: a close that leaves a criterion owed re-carries it, and a run that files nothing says why", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  const tree = () => {
    const root = mkdtempSync(join(tmpdir(), "rg-criterion-successor-3888-"));
    made.push(root);
    mkdirSync(join(root, "specs"), { recursive: true });
    writeFileSync(join(root, "specs", "FIX.md"), SPEC);
    return root;
  };
  const MARKER_BODY = "Filed by `rungate criterion-successor` when #4 closed. TST-1 is still unticked.\n\n## Criteria this serves\n\nTST-1\n";
  const gh = (over: { closed: { number: number; title: string; body: string }; open?: { number: number; title: string; body: string | null }[]; closedList?: never }) => {
    const created: { title: string; body: string; milestone: number }[] = [];
    const api: SuccessorGitHub = {
      specOnDefaultBranch: async () => SPEC,
      issue: async () => ({ ...over.closed, state: "CLOSED", stateReason: "completed", closedAt: "2026-12-05T22:14:19Z", authorAssociation: "NONE", authorIsBot: true }),
      openIssues: async () => over.open ?? [],
      milestones: async () => MILESTONES,
      closedIssues: async () => [],
      createIssue: async (_repo, i) => {
        created.push(i);
        return 100 + created.length;
      },
    };
    return { api, created };
  };
  const run = async (api: SuccessorGitHub) => {
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      const code = await main(["--issue", "5", "--repo", "o/n", "--write"], tree(), api, { GITHUB_TOKEN: "t" });
      return { code, out: out.join("\n") };
    } finally {
      console.log = log;
      console.error = err;
    }
  };

  test("a carrier that was itself a successor is succeeded like any other issue", async () => {
    const { api, created } = gh({ closed: { number: 5, title: "TST-1: the first thing", body: MARKER_BODY } });
    const r = await run(api);
    expect(r.code, r.out).toBe(0);
    expect(created).toHaveLength(1);
    expect(created[0]!.milestone).toBe(11);
    expect(r.out).toContain("filed #101");
  });

  test("the closed issue still listed as open (the listing lags the close event) is not its own carrier", async () => {
    const closed = { number: 5, title: "TST-1: the first thing", body: MARKER_BODY };
    const { api, created } = gh({ closed, open: [{ number: 5, title: closed.title, body: closed.body }] });
    const r = await run(api);
    expect(r.code, r.out).toBe(0);
    expect(created, "the closed issue counted as the open issue that still names the criterion").toHaveLength(1);
    expect(r.out).toContain("filed #101");
  });

  test("another open issue that names the criterion is the reason nothing was filed, by number", async () => {
    const { api, created } = gh({
      closed: { number: 5, title: "TST-1: the first thing", body: MARKER_BODY },
      open: [{ number: 9, title: "work on the first thing", body: "## Criteria this serves\n\nTST-1" }],
    });
    const r = await run(api);
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([]);
    expect(r.out).toContain("TST-1: #9 still names it");
  });

  test("#4915: an open issue that names the criterion only in prose is the reason nothing was filed, with its line", async () => {
    const { api, created } = gh({
      closed: { number: 5, title: "TST-1: the first thing", body: MARKER_BODY },
      open: [{ number: 9, title: "work on the first thing", body: "intro\nThis continues TST-1 in a sentence." }],
    });
    const r = await run(api);
    expect(r.code, r.out).toBe(0);
    expect(created, "a successor was filed over #9, which names TST-1 in prose").toEqual([]);
    expect(r.out).toContain("TST-1: #9 line 2 names TST-1 outside");
    expect(r.out, "the reason was the no-planner one").not.toContain("owed by no one");
  });

  test("a ticked criterion is the reason nothing was filed", async () => {
    const { api, created } = gh({ closed: { number: 5, title: "TST-2: the second thing", body: "## Criteria this serves\n\nTST-2" } });
    const r = await run(api);
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([]);
    expect(r.out).toContain("TST-2: ticked");
  });
});

// #3911: a `needs: run` successor was filed startable, so board-ready promoted it to Ready
// and each one needed a hand hold or a hand blocked-by edge (rungate #3555 and #3525,
// fleetglass #22, #27, #29, #68 and #24). No worker can make the run. The successor now
// carries `needs-run`, a label a repo keeps out of Ready through `board.holdLabels`.
describe("#3911: a needs: run successor is filed with the needs-run hold label", () => {
  const withNeeds = (kind: string) =>
    SPEC.replace("- [ ] TST-1: the first thing a consumer can observe is true", `- [ ] TST-1: the first thing a consumer can observe is true\n      needs: ${kind}`);
  const plan = (text: string) => {
    const p = planSuccessors({ number: 5, names: ["TST-1"] }, [{ id: "TST-1", source: "specs/FIX.md" }], path => (path === "specs/FIX.md" ? text : null), MILESTONES);
    if ("why" in p) throw new Error(p.why);
    return p.file[0]!;
  };

  test("needs: run carries needs-run, and the body says what the run needs and that the label comes off", () => {
    const s = plan(withNeeds("run"));
    expect(s.labels).toEqual(["needs-run"]);
    expect(s.body).toContain("`needs-run`");
    expect(s.body).toContain("removes the label");
    expect(s.body).toContain("`work-this-next`");
  });

  test("every other needs kind, and no needs line, carries no label and no hold paragraph", () => {
    for (const text of [withNeeds("test"), withNeeds("measurement"), withNeeds("review"), SPEC]) {
      const s = plan(text);
      expect(s.labels).toEqual([]);
      expect(s.body).not.toContain("needs-run");
    }
  });

  test("the command passes the labels to the create call", async () => {
    const root = mkdtempSync(join(tmpdir(), "rg-criterion-successor-3911-"));
    try {
      mkdirSync(join(root, "specs"), { recursive: true });
      writeFileSync(join(root, "specs", "FIX.md"), withNeeds("run"));
      const created: { title: string; body: string; milestone: number; labels?: readonly string[] }[] = [];
      const api: SuccessorGitHub = {
        specOnDefaultBranch: async () => withNeeds("run"),
        issue: async () => ({ number: 5, state: "CLOSED", title: "the first thing", body: "## Criteria this serves\n\nTST-1", authorAssociation: "OWNER", authorIsBot: false }),
        openIssues: async () => [],
        milestones: async () => MILESTONES,
        closedIssues: async () => [],
        createIssue: async (_repo, i) => {
          created.push(i);
          return 100 + created.length;
        },
      };
      const log = console.log;
      const err = console.error;
      console.log = () => {};
      console.error = () => {};
      let code: number;
      try {
        code = await main(["--issue", "5", "--repo", "o/n", "--write"], root, api, { GITHUB_TOKEN: "t" });
      } finally {
        console.log = log;
        console.error = err;
      }
      expect(code).toBe(0);
      expect(created).toHaveLength(1);
      expect(created[0]!.labels).toEqual(["needs-run"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // SC-2853: both halves in one place. The label a `needs: run` successor is filed with, rungate's
  // own config and scaffold's default hold list are one name; a successor of any other kind has none.
  test("SC-2853: the successor's label is in rungate's config and in scaffold's default hold labels", () => {
    const label = plan(withNeeds("run")).labels![0]!;
    expect(label).toBe(NEEDS_RUN_LABEL);
    const config = JSON.parse(readFileSync(join(import.meta.dir, "..", ".claude", "rungate", "config.json"), "utf8"));
    expect(holdLabelsIn(config)).toContain(label);
    expect(DEFAULT_HOLD_LABELS).toEqual(["helm-hold", "ready-for-human", "needs-info", "needs-run"]);
    // The default keeps such a card out of Ready, and a non-run successor carries no label to hold.
    expect(heldLabelsOf(["engine", label], [...DEFAULT_HOLD_LABELS])).toEqual([label]);
    expect(plan(withNeeds("test")).labels).toEqual([]);
  });

  test("board-ready holds a needs-run card when the config names it, and this repo's config does", () => {
    expect(heldLabelsOf(["engine", "needs-run"], ["board-reading", "needs-run"])).toEqual(["needs-run"]);
    expect(heldLabelsOf(["engine"], ["needs-run"])).toEqual([]);
    expect(holdLabelsIn(JSON.parse(readFileSync(join(import.meta.dir, "..", ".claude", "rungate", "config.json"), "utf8")))).toContain("needs-run");
  });
});

describe("#5341: a successor's Files cell names the closing pull request's files", () => {
  const owed = [{ id: "TST-1", source: "specs/FIX.md" }];
  const specText = (path: string) => (path === "specs/FIX.md" ? SPEC : null);
  const body = (closing: ClosingPr | null) => {
    const p = planSuccessors({ number: 5, names: ["TST-1"] }, owed, specText, MILESTONES, "close", closing);
    if ("why" in p) throw new Error(p.why);
    return p.file[0]!.body;
  };

  test("a closing PR's files are bullets the #3488 section reader parses back, under the one provenance line", () => {
    const b = body({ pr: 77, files: ["lib/a.ts", "scripts/b.ts", "README.md"] });
    expect(filesSectionItems(b)).toEqual(["lib/a.ts", "scripts/b.ts", "README.md"]);
    expect(b).toContain("From #5's merged PR #77; confirm or narrow before starting.");
    expect(b).not.toContain("Not named yet");
  });

  test("only the first nine files are listed (AGENTS.md rule 3)", () => {
    const files = Array.from({ length: 14 }, (_, i) => `lib/f${i}.ts`);
    expect(filesSectionItems(body({ pr: 77, files }))).toEqual(files.slice(0, CLOSING_FILES_CAP));
    expect(CLOSING_FILES_CAP).toBe(9);
  });

  test("with no merged closing PR, or an empty file list, the cell keeps the 'Not named yet' text and lists nothing", () => {
    for (const closing of [null, { pr: 77, files: [] }]) {
      const b = body(closing);
      expect(b).toContain("Not named yet. Read #5");
      expect(filesSectionItems(b)).toEqual([]);
    }
  });

  test("a sweep passes each closed issue's own PR files, and an issue with none keeps 'Not named yet'", () => {
    const run = (closingPrs: Map<number, ClosingPr>) => {
      const p = sweepSuccessors(owed, new Map([["TST-1", 5]]), specText, MILESTONES, new Map(), undefined, closingPrs);
      if ("why" in p) throw new Error(p.why);
      return p.file[0]!.body;
    };
    expect(filesSectionItems(run(new Map([[5, { pr: 9, files: ["lib/x.ts"] }]])))).toEqual(["lib/x.ts"]);
    expect(filesSectionItems(run(new Map([[6, { pr: 9, files: ["lib/x.ts"] }]])))).toEqual([]);
  });

  const filed = async (closingPr: SuccessorGitHub["closingPr"]) => {
    const root = mkdtempSync(join(tmpdir(), "rg-criterion-successor-5341-"));
    try {
      mkdirSync(join(root, "specs"), { recursive: true });
      writeFileSync(join(root, "specs", "FIX.md"), SPEC);
      const created: string[] = [];
      const api: SuccessorGitHub = {
        specOnDefaultBranch: async () => SPEC,
        issue: async () => ({ number: 5, state: "CLOSED", title: "the first thing", body: "## Criteria this serves\n\nTST-1", authorAssociation: "OWNER", authorIsBot: false }),
        openIssues: async () => [],
        milestones: async () => MILESTONES,
        closedIssues: async () => [],
        ...(closingPr === undefined ? {} : { closingPr }),
        createIssue: async (_repo, i) => {
          created.push(i.body);
          return 100 + created.length;
        },
      };
      const log = console.log;
      const err = console.error;
      console.log = () => {};
      console.error = () => {};
      try {
        expect(await main(["--issue", "5", "--repo", "o/n", "--write"], root, api, { GITHUB_TOKEN: "t" })).toBe(0);
      } finally {
        console.log = log;
        console.error = err;
      }
      return created;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("the command reads the closed issue's PR and files the successor with its files", async () => {
    const asked: number[] = [];
    const [b] = await filed(async (_repo, n) => {
      asked.push(n);
      return { pr: 42, files: ["lib/criterion-successor.ts"] };
    });
    expect(asked).toEqual([5]);
    expect(filesSectionItems(b!)).toEqual(["lib/criterion-successor.ts"]);
    expect(b).toContain("merged PR #42");
  });

  test("a closing-PR read that finds nothing, or no such reader, files 'Not named yet'", async () => {
    const asked: number[] = [];
    const [viaNull] = await filed(async (_repo, n) => {
      asked.push(n);
      return null;
    });
    expect(asked).toEqual([5]);
    expect(viaNull).toContain("Not named yet");
    const [noReader] = await filed(undefined);
    expect(noReader).toContain("Not named yet");
  });
});

describe("#5341: readClosingPr names a PR's files only when the reading is certain", () => {
  const SHA = "a".repeat(40);
  const j = (...rows: object[]) => rows.map(r => JSON.stringify(r)).join("\n");
  type Readings = { timeline?: string; pulls?: string; files?: string };
  const runner = (r: Readings, seen: string[] = []) => (args: readonly string[]) => {
    const url = args.find(x => x.startsWith("repos/"))!;
    seen.push(url);
    if (url.includes("/timeline")) return r.timeline ?? "";
    if (url.includes("/commits/")) return r.pulls ?? "";
    return r.files ?? "";
  };
  const good: Readings = {
    timeline: j({ commit_id: null }, { commit_id: SHA }),
    pulls: j({ number: 42, merged_at: "2026-12-29T00:00:00Z", merge_commit_sha: SHA }),
    files: j({ filename: ".claude/file-claims/w~5-x.json", status: "added" }, { filename: "lib/a.ts", status: "modified" }, { filename: "lib/gone.ts", status: "removed" }, { filename: "test/a.test.ts", status: "added" }),
  };

  test("the merged PR behind the last close: its files, minus claim files and removed files", () => {
    expect(readClosingPr(runner(good), "o/n", 5)).toEqual({ pr: 42, files: ["lib/a.ts", "test/a.test.ts"] });
  });

  test("an issue reopened and then closed by hand (last closed event has no commit) is null, not the earlier PR's files", () => {
    expect(readClosingPr(runner({ ...good, timeline: j({ commit_id: SHA }, { commit_id: null }) }), "o/n", 5)).toBeNull();
  });

  test("no merged PR with that merge commit, or two, is null", () => {
    const none = j({ number: 42, merged_at: null, merge_commit_sha: SHA }, { number: 43, merged_at: "x", merge_commit_sha: "b".repeat(40) });
    const two = j({ number: 42, merged_at: "x", merge_commit_sha: SHA }, { number: 43, merged_at: "x", merge_commit_sha: SHA });
    expect(readClosingPr(runner({ ...good, pulls: none }), "o/n", 5)).toBeNull();
    expect(readClosingPr(runner({ ...good, pulls: two }), "o/n", 5)).toBeNull();
  });

  test("no files after the drops, no closed event, and a failed read are all null", () => {
    expect(readClosingPr(runner({ ...good, files: j({ filename: ".claude/file-claims/w~5-x.json", status: "added" }) }), "o/n", 5)).toBeNull();
    expect(readClosingPr(runner({ ...good, timeline: "" }), "o/n", 5)).toBeNull();
    expect(
      readClosingPr(() => {
        throw new Error("HTTP 502");
      }, "o/n", 5),
    ).toBeNull();
  });

  test("a PR of more than nine files says the list is the first nine", () => {
    const files = Array.from({ length: 12 }, (_, i) => `lib/f${i}.ts`);
    const p = planSuccessors({ number: 5, names: ["TST-1"] }, [{ id: "TST-1", source: "specs/FIX.md" }], path => (path === "specs/FIX.md" ? SPEC : null), MILESTONES, "close", { pr: 7, files });
    if ("why" in p) throw new Error(p.why);
    expect(p.file[0]!.body).toContain("The PR changed 12 files; these are the first 9.");
    const short = planSuccessors({ number: 5, names: ["TST-1"] }, [{ id: "TST-1", source: "specs/FIX.md" }], path => (path === "specs/FIX.md" ? SPEC : null), MILESTONES, "close", { pr: 7, files: ["lib/a.ts", "", "x`y"] });
    if ("why" in short) throw new Error(short.why);
    expect(filesSectionItems(short.file[0]!.body)).toEqual(["lib/a.ts"]);
    expect(short.file[0]!.body).not.toContain("The PR changed");
  });
});
