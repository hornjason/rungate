/**
 * #2097: the pinned "where we are" view — scripts/status-view.ts.
 *
 * Serves no criterion (the issue says so); these cases hold the properties
 * the issue's "How we will know" names: every section from a live reading,
 * UNMEASURED never rendered as empty, nothing in the renderer naming a
 * family, and the pinned issue never counting as covering a criterion.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NAMES_NONE, criteriaNamedBy, criterionMentionsOutsideForms } from "../lib/board-mirror";
import { STATUS_VIEW_LABEL } from "../lib/board-ready-rule";
import { ladderReport } from "../lib/work-status";
import {
  LIST_LIMIT,
  STATUS_MARKER,
  type StatusView,
  gather,
  gatherMeasured,
  otherFamilyLines,
  phaseBlurb,
  phaseLines,
  planFor,
  planLines,
  plain,
  publish,
  renderMarkdown,
  renderText,
  repoFromRemote,
  resolveRepo,
  trustedAuthor,
  viewTitle,
  countedHealth,
} from "../scripts/status-view";

const ROOT = join(import.meta.dir, "..");

const read = <T>(value: T) => ({ kind: "READ" as const, value });
const gone = (why: string) => ({ kind: "UNMEASURED" as const, why });

function view(over: Partial<StatusView> = {}): StatusView {
  return {
    repo: "o/r",
    generatedAt: "2026-11-13T00:00:00Z",
    commit: "0123456789abcdef",
    family: "Zqengine",
    goal: read("A spec becomes a board."),
    stages: read([
      { id: "A", name: "Write it down", meaning: "the goal exists", state: "done", open: [], total: 2 },
      { id: "B", name: "Build", meaning: "the board exists", state: "next", open: ["B2"], total: 3 },
      { id: "C", name: "Ship", meaning: "it ships", state: "later", open: ["C1", "C2"], total: 2 },
    ]),
    phases: read([
      { number: 1, title: "Zqengine Phase 1 — a", meaning: "First.", open: 0, closed: 4, url: "u1", state: "done" },
      { number: 2, title: "Zqengine Phase 2 — b", meaning: null, open: 3, closed: 1, url: "u2", state: "current" },
    ]),
    otherFamilies: read([{ family: "Payload", open: 5, closed: 1, phases: [] }]),
    phaseIssues: read([]),
    inProgress: read([{ number: 7, title: "doing it", url: "i7", note: "someone" }]),
    ready: read([{ number: 8, title: "next up", url: "i8" }]),
    decisions: read([]),
    unphased: read([]),
    unphasedScope: "queued",
    health: read([
      { name: "milestones", status: "met", measured: 3, target: 3 },
      { name: "criterion-coverage", status: "short", measured: 2, target: 3 },
    ]),
    links: [{ label: "Milestones", url: "https://github.com/o/r/milestones" }],
    ...over,
  };
}

describe("#2097: the plan section reads project-state.json through ladderReport", () => {
  test("the live plan: every stage's state agrees with its items and with ladderReport's next stage", () => {
    const text = readFileSync(join(ROOT, "project-state.json"), "utf-8");
    const doc = JSON.parse(text);
    const lines = planLines(text, "project-state.json", null);
    expect(lines.goal).toEqual(read(doc.goal.statement.trim()));
    if (lines.stages.kind !== "READ") throw new Error(lines.stages.why);
    expect(lines.stages.value.map(s => s.id)).toEqual(doc.stages.map((s: any) => s.id));
    const report = ladderReport(text, "project-state.json");
    if (report.kind !== "READ") throw new Error("the live plan is not well formed");
    for (const [i, s] of lines.stages.value.entries()) {
      const open = doc.stages[i].items.filter((it: any) => !it.done).map((it: any) => it.id);
      expect(s.open).toEqual(open);
      expect(s.state).toBe(open.length === 0 ? "done" : s.id === report.next ? "next" : "later");
    }
  });

  test("an unreadable or malformed plan is UNMEASURED in both sections, with the reason", () => {
    for (const [source, why] of [
      [null, "could not be read"],
      ["{ not json", "not valid JSON"],
    ] as const) {
      const lines = planLines(source, "project-state.json", null);
      expect(lines.goal.kind).toBe("UNMEASURED");
      expect(lines.stages.kind).toBe("UNMEASURED");
      expect(lines.stages.kind === "UNMEASURED" && lines.stages.why).toContain(why);
    }
  });
});

/**
 * SC-2822 (#2925, ADR-030 decision 6): the status view of a consumer whose
 * project-state.json is the scaffold's, with no goal and no stages.
 */
describe("SC-2822: the status view shows SUCCESS.md's goal and no stages written for a scaffolded plan", () => {
  const SCAFFOLDED = JSON.stringify({ updated: "2026-11-27", priorities: [], notes: [], phases: [], sessions: [] });
  const THING = "Every account brief is built from live data, and a stale one says so.";
  const SUCCESS = `# What success looks like\n\n## The thing\n\n${THING}\n\n## The claims\n`;

  /** The lines of one section of the plain-text view, up to the next heading. */
  const sectionOf = (text: string, title: string): string => {
    const lines = text.split("\n");
    const at = lines.findIndex(l => l.includes(title));
    if (at < 0) throw new Error(`no ${title} section in:\n${text}`);
    // The next heading is the line above the next underline (`renderText`'s `─` rule).
    const end = lines.findIndex((_, i) => i > at + 1 && /^─+$/.test(lines[i + 1] ?? ""));
    return lines.slice(at, end < 0 ? undefined : end).join("\n");
  };

  test("planLines: the goal is SUCCESS.md's and says so, and the finish line is read and empty", () => {
    const lines = planLines(SCAFFOLDED, "project-state.json", SUCCESS);
    expect(lines.goal.kind === "READ" && lines.goal.value).toContain(THING);
    expect(lines.goal.kind === "READ" && lines.goal.value).toContain(`SUCCESS.md's "## The thing"`);
    expect(lines.stages).toEqual(read([]));
  });

  test("the rendered view says no stages written under the finish line, and nothing in either section is UNMEASURED", () => {
    const lines = planLines(SCAFFOLDED, "project-state.json", SUCCESS);
    const text = renderText(view({ goal: lines.goal, stages: lines.stages }));
    const finish = sectionOf(text, "The finish line");
    expect(finish).toContain("no stages written");
    expect(finish).not.toContain("UNMEASURED");
    const goal = sectionOf(text, "The goal");
    expect(goal).toContain(THING);
    expect(goal).not.toContain("UNMEASURED");
  });

  test("a missing stages key and an empty stages list get the same finish line, and it is true of both", () => {
    // Review of #2948: the line once said the key was absent for `"stages": []` too.
    const empty = JSON.stringify({ goal: { statement: "s", verify: "true" }, goals: [{ id: 1, goal: "g", doneWhen: "d" }], stages: [] });
    const finish = (source: string) => {
      const lines = planLines(source, "project-state.json", SUCCESS);
      return sectionOf(renderText(view({ goal: lines.goal, stages: lines.stages })), "The finish line");
    };
    expect(finish(empty)).toBe(finish(SCAFFOLDED));
    expect(finish(empty)).toContain("no stages written — project-state.json lists no stages");
  });

  test("planFor reads SUCCESS.md from the project root it is given", () => {
    const root = mkdtempSync(join(tmpdir(), "status-view-sc2822-"));
    try {
      writeFileSync(join(root, "project-state.json"), SCAFFOLDED);
      const without = planFor(root, "o/r");
      expect(without.goal.kind === "UNMEASURED" && without.goal.why).toContain("there is no SUCCESS.md");
      writeFileSync(join(root, "SUCCESS.md"), SUCCESS);
      const withIt = planFor(root, "o/r");
      expect(withIt.goal.kind === "READ" && withIt.goal.value).toContain(THING);
      expect(withIt.stages).toEqual(read([]));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rungate's own plan renders as before: the goal is project-state.json's statement, with no SUCCESS.md note", () => {
    const text = readFileSync(join(ROOT, "project-state.json"), "utf-8");
    const lines = planLines(text, "project-state.json", readFileSync(join(ROOT, "SUCCESS.md"), "utf-8"));
    expect(lines.goal).toEqual(read(JSON.parse(text).goal.statement.trim()));
    expect(lines.stages.kind).toBe("READ");
  });
});

describe("#2097: phases come from the focus family's milestones and the spec's own words", () => {
  const SPEC = [
    "## Phases",
    "### Phase 6 — the board's state is a reading",
    "",
    "Phases 0-5 are about the machinery. This one is about its output.",
    "A third sentence that would push past a tight limit.",
    "",
    "Second paragraph, never read.",
    "### Phase 7 — nothing is hand-run",
    "### Phase 8 — empty",
    "",
  ].join("\n");

  test("phaseBlurb takes whole sentences of the first paragraph, within the limit", () => {
    expect(phaseBlurb(SPEC, 6)).toBe(
      "Phases 0-5 are about the machinery. This one is about its output. A third sentence that would push past a tight limit.",
    );
    expect(phaseBlurb(SPEC, 6, 70)).toBe("Phases 0-5 are about the machinery. This one is about its output.");
    expect(phaseBlurb(SPEC, 6, 5), "at least one sentence, however tight").toBe("Phases 0-5 are about the machinery.");
    expect(phaseBlurb(SPEC, 7), "a heading straight into another heading has no blurb").toBeNull();
    expect(phaseBlurb(SPEC, 9)).toBeNull();
  });

  test("a full stop inside a word is not a sentence end", () => {
    // Live on 2026-11-13, Phase 2 rendered as "md rule 4." — the splitter
    // dropped everything up to the dot in "AGENTS.md".
    const spec = "### Phase 2 — order\n\nPer AGENTS.md rule 4, order is data. More after.\n";
    expect(phaseBlurb(spec, 2, 40)).toBe("Per AGENTS.md rule 4, order is data.");
  });

  test("phaseLines keeps only the focus family, in phase order, and marks done / current / later", () => {
    const ms = [
      { title: "Zqengine Phase 7 — later", open: 2, closed: 0, url: "u7" },
      { title: "Payload Phase 1 — other", open: 1, closed: 0, url: "p1" },
      { title: "Zqengine Phase 6 — now", open: 3, closed: 5, url: "u6" },
      { title: "Zqengine Phase 5 — done", open: 0, closed: 2, url: "u5" },
      { title: "Zqengine Phase 4 — empty", open: 0, closed: 0, url: "u4" },
      { title: "Phase 1 — unprefixed", open: 1, closed: 0, url: "x" },
      { title: "Not a phase", open: 1, closed: 0, url: "y" },
    ];
    const lines = phaseLines(ms, "Zqengine", SPEC);
    expect(lines.map(l => [l.number, l.state])).toEqual([
      [4, "empty"],
      [5, "done"],
      [6, "current"],
      [7, "later"],
    ]);
    expect(lines[2].meaning).toContain("about its output");
    // An empty milestone is not a finished one: no tick, and no "0 of 0 done".
    const md = renderMarkdown(view({ phases: read(lines) }));
    expect(md).toContain("– [Zqengine Phase 4 — empty](u4) — no issues");
    expect(md).not.toContain("0 of 0");
    const others = otherFamilyLines(ms, "Zqengine");
    expect(others.map(o => [o.family, o.open, o.closed, o.phases.map(p => p.title)])).toEqual([["Payload", 1, 0, ["Payload Phase 1 — other"]]]);
  });
});

describe("#2147: a phase with no issues is judged by the criteria the spec places in it", () => {
  // Live on 2026-11-14: Engine Phase 1 held no issues, because its work landed
  // before criteria became issues, and all three criteria the spec places
  // there were ticked. The view printed "– … no issues" between two ✓ phases.
  const spec = (box: " " | "x") =>
    [
      "## Success Criteria",
      "- [x] SC-9901: one",
      "- [x] SC-9902: two",
      `- [${box}] SC-9903: three`,
      "- [ ] SC-9904: placed in a phase that has issues",
      "",
      "### Phase placement",
      "",
      "| Placement | Criteria |",
      "|---|---|",
      "| **Phase 1** | SC-9901, SC-9902, SC-9903 |",
      "| **Phase 2** | SC-9904 |",
      "",
    ].join("\n");
  const ms = [
    { title: "Zqengine Phase 1 — a criterion becomes issues", open: 0, closed: 0, url: "u1" },
    { title: "Zqengine Phase 2 — open work", open: 2, closed: 1, url: "u2" },
    { title: "Zqengine Phase 3 — nothing placed", open: 0, closed: 0, url: "u3" },
  ];

  test("every placed criterion ticked: done, and the line says why", () => {
    const lines = phaseLines(ms, "Zqengine", spec("x"));
    expect(lines.map(l => [l.number, l.state])).toEqual([
      [1, "done"],
      [2, "current"],
      [3, "empty"],
    ]);
    const md = renderMarkdown(view({ phases: read(lines) }));
    expect(md).toContain("✓ [Zqengine Phase 1 — a criterion becomes issues](u1) — no issues; its 3 criteria are ticked");
    expect(md, "a phase the spec places nothing in has no criteria to judge it by").toContain(
      "– [Zqengine Phase 3 — nothing placed](u3) — no issues\n",
    );
  });

  test("control: one placed criterion unticked stays 'no issues' and says how many", () => {
    const lines = phaseLines(ms, "Zqengine", spec(" "));
    expect(lines[0].state).toBe("empty");
    const md = renderMarkdown(view({ phases: read(lines) }));
    expect(md).toContain("– [Zqengine Phase 1 — a criterion becomes issues](u1) — no issues; 1 of its 3 criteria unticked");
  });

  test("a placement cell is read by the one phase grammar: 'Phase  1' (two spaces) places nothing", () => {
    // Review of #2149: a second regex for the same cell would score a row the
    // milestone planner refuses (#1705's stray space, the other way round).
    const stray = spec("x").replace("| **Phase 1** |", "| **Phase  1** |");
    const lines = phaseLines(ms, "Zqengine", stray);
    expect(lines[0].state).toBe("empty");
    expect(lines[0].criteria).toBeUndefined();
  });

  test("two placement rows for one phase are counted together, never the last one alone", () => {
    // Review of #2149: a second "Phase 1" row overwrote the first, so three
    // unticked criteria vanished behind two ticked ones and the phase read done.
    const split = spec("x")
      .replace("| **Phase 1** | SC-9901, SC-9902, SC-9903 |", "| **Phase 1** | SC-9904 |\n| **Phase 1** | SC-9901, SC-9902, SC-9903 |")
      .replace("| **Phase 2** | SC-9904 |\n", "");
    const line = phaseLines(ms, "Zqengine", split)[0];
    expect(line.criteria).toEqual({ placed: 4, unticked: 1 });
    expect(line.state).toBe("empty");
  });

  test("a placed id the spec never states is unticked, not done", () => {
    const missing = spec("x").replace("- [x] SC-9903: three\n", "");
    expect(phaseLines(ms, "Zqengine", missing)[0].state).toBe("empty");
  });

  test("a phase with issues is judged by its issues, and no spec text leaves an empty phase empty", () => {
    expect(phaseLines(ms, "Zqengine", spec("x"))[1].criteria, "criteria were read for a phase with issues").toBeUndefined();
    expect(phaseLines(ms, "Zqengine", null)[0].state).toBe("empty");
  });
});

describe("#2097: what the pinned issue says", () => {
  test("the body starts with the marker, says it serves no criterion, and every section is there", () => {
    const md = renderMarkdown(view());
    expect(md.startsWith(STATUS_MARKER)).toBe(true);
    expect(md).toContain(NAMES_NONE);
    for (const h of ["The goal", "The finish line", "Phases (Zqengine)", "Other work", "In progress", "Ready next", "Needs a decision", "Unphased", "Health", "Links"]) {
      expect(md).toContain(`### ${h}`);
    }
    expect(md).toContain("✓ **A** Write it down");
    expect(md).toContain("● **B** Build: the board exists — 1 of 3 left: B2");
    expect(md).toContain("[Zqengine Phase 2 — b](u2) — 1 of 4 done");
    expect(md).toContain("board checks: 1 of 2 met");
    expect(md).toContain("SHORT criterion-coverage: 2 of 3");
  });

  test("an UNMEASURED section says so with its reason, and never prints the empty-list sentence", () => {
    const md = renderMarkdown(view({ inProgress: gone("gh exited 1: bad credentials"), ready: gone("no board") }));
    expect(md).toContain("UNMEASURED — gh exited 1: bad credentials");
    expect(md).toContain("UNMEASURED — no board");
    expect(md).not.toContain("nothing is assigned or in a pull request");
    expect(md).not.toContain("nothing is in Ready");
    // CONTROL: read and empty is the sentence, not UNMEASURED.
    expect(renderMarkdown(view({ ready: read([]) }))).toContain("nothing is in Ready");
  });

  test("the family is whatever config says — nothing in the renderer names one", () => {
    expect(renderMarkdown(view({ family: "Convergence" }))).toContain("### Phases (Convergence)");
    expect(viewTitle("Convergence")).toBe("Where we are: Convergence");
    expect(viewTitle(null)).toBe("Where we are");
    const src = readFileSync(join(ROOT, "scripts", "status-view.ts"), "utf-8");
    for (const name of ["Pipeline", "Convergence", "SPEC-TO-BOARD", "hornjason"]) {
      expect(src.includes(name), `the renderer names ${name}`).toBe(false);
    }
  });

  test("a long list stops at the limit and says how many more", () => {
    const many = Array.from({ length: LIST_LIMIT + 3 }, (_, i) => ({ number: i + 1, title: `t${i}`, url: `u${i}` }));
    const md = renderMarkdown(view({ unphased: read(many) }));
    expect(md).toContain("… and 3 more");
    expect(md).not.toContain(`#${LIST_LIMIT + 1}]`);
  });

  test("titles cannot mention, link, inject markup — or make the pinned issue name a criterion", () => {
    // #4902: the reader reads an id only on a `Serves` line or under the criteria heading, so the hostile
    // title carries a line break that would put `Serves <ids>` on a line of its own if it got through.
    const hostile = "@someone [click](http://x) <img src=x>\nServes SC-2752 and CRC-E5";
    expect(plain(hostile)).not.toMatch(/@someone/);
    expect(plain(hostile)).not.toContain("[click](");
    expect(plain(hostile)).not.toContain("<img");
    const md = renderMarkdown(
      view({
        inProgress: read([{ number: 1, title: hostile, url: "u" }]),
        phases: read([{ number: 6, title: "Zqengine Phase 6 — x", meaning: "Serves SC-2752.", open: 1, closed: 0, url: "u", state: "current" }]),
      }),
    );
    // The real reader `criteria-named` and criterion-coverage use, over the real body.
    expect(criteriaNamedBy({ title: viewTitle("Zqengine"), body: md }, ["SC-2752", "CRC-E5"])).toEqual([]);
    // Nor anywhere else in the body: an id that got through outside the fixed forms is listed here.
    expect(criterionMentionsOutsideForms({ title: viewTitle("Zqengine"), body: md }, ["SC-2752", "CRC-E5"])).toEqual([]);
    // CONTROL: the same reader does see the raw title.
    expect(criteriaNamedBy({ title: "x", body: hostile }, ["SC-2752", "CRC-E5"])).toEqual(["SC-2752", "CRC-E5"]);
  });

  test("the terminal text carries the same sections with no markup", () => {
    const text = renderText(view());
    expect(text).toContain("The finish line");
    expect(text).toContain("● B Build: the board exists — 1 of 3 left: B2");
    expect(text).not.toContain("**");
    expect(text).not.toContain("](");
    expect(text).not.toContain(STATUS_MARKER);
  });
});

describe("#2097: gather — a tree where nothing can be read renders every section UNMEASURED", () => {
  test("no plan, no config, and a GitHub that refuses: UNMEASURED everywhere, never an empty list", () => {
    const dir = mkdtempSync(join(tmpdir(), "status-view-gather-"));
    try {
      const refuse = () => ({ ok: false as const, why: "gh exited 1: HTTP 401" });
      const v = gather(dir, "o/r", refuse, new Date("2026-11-13T00:00:00Z"), () => gone("not run in this case"));
      for (const k of ["goal", "stages", "phases", "otherFamilies", "inProgress", "ready", "decisions", "unphased", "health"] as const) {
        expect(v[k].kind, `${k} read as if it had been measured`).toBe("UNMEASURED");
      }
      const md = renderMarkdown(v);
      expect(md).not.toContain("nothing is");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#2138: an issue labelled needs-decision is listed under Needs a decision", () => {
  // A GitHub that answers the open-issues read the way the REST endpoint does:
  // it filters on the `state=` the caller asked for, so a reader that asked for
  // every issue would be handed the closed one too.
  type Issue = { number: number; title: string; labels: string[]; state: "open" | "closed" };
  const github = (issues: Issue[]) => (args: string[]) => {
    const path = args[0] === "api" ? args.find(a => a.startsWith("repos/")) ?? "" : "";
    if (!path.startsWith("repos/o/r/issues?")) return { ok: true as const, out: "" };
    const state = new URLSearchParams(path.split("?")[1]).get("state") ?? "open";
    return {
      ok: true as const,
      out: issues
        .filter(i => state === "all" || i.state === state)
        .map(i => JSON.stringify({
          number: i.number, title: i.title, url: `https://github.com/o/r/issues/${i.number}`,
          pr: false, assignees: [], labels: i.labels, milestone: null,
        }))
        .join("\n"),
    };
  };
  const decisionsOf = (issues: Issue[]) => {
    const dir = mkdtempSync(join(tmpdir(), "status-view-decision-"));
    try {
      const v = gather(dir, "o/r", github(issues), new Date("2026-11-14T00:00:00Z"), () => gone("not run in this case"));
      expect(v.decisions.kind, "the decisions section was not read, so nothing below measures it").toBe("READ");
      return v.decisions.kind === "READ" ? v.decisions.value : [];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("an open labelled issue is listed with its title and link; the same issue unlabelled is not", () => {
    const listed = decisionsOf([{ number: 2095, title: "which remote to trust", labels: ["needs-decision"], state: "open" }]);
    expect(listed.map(l => [l.number, l.title, l.url])).toEqual([
      [2095, "which remote to trust", "https://github.com/o/r/issues/2095"],
    ]);
    // The control: everything identical but the label.
    expect(decisionsOf([{ number: 2095, title: "which remote to trust", labels: ["engine"], state: "open" }])).toEqual([]);
  });

  test("a closed labelled issue is not listed", () => {
    const listed = decisionsOf([
      { number: 2040, title: "decided already", labels: ["needs-decision"], state: "closed" },
      { number: 2095, title: "still open", labels: ["needs-decision"], state: "open" },
    ]);
    // The open one is the control: without it an empty list passes this case.
    expect(listed.map(l => l.number)).toEqual([2095]);
  });

  test("an issue carrying both labels is one line, not two", () => {
    const listed = decisionsOf([{ number: 7, title: "both", labels: ["needs-criterion", "needs-decision"], state: "open" }]);
    expect(listed.map(l => l.number)).toEqual([7]);
    expect(listed[0]?.note).toContain("names no criterion");
    expect(listed[0]?.note).toContain("decision");
  });
});

describe("#2097: publish writes only the marked pinned issue", () => {
  type Call = string[];
  const fake = (
    pinned: unknown,
    fail: Partial<Record<string, string>> = {},
    open: { number: number; body: string }[] = [],
  ) => {
    const calls: Call[] = [];
    const gh = (args: string[]) => {
      calls.push(args);
      const key = args[0] === "api" ? (args[1] === "graphql" ? "graphql" : "open issues") : `${args[0]} ${args[1]}`;
      if (fail[key]) return { ok: false as const, why: fail[key]! };
      if (key === "graphql") return { ok: true as const, out: JSON.stringify(pinned) };
      if (key === "open issues") return { ok: true as const, out: open.map(o => JSON.stringify(o)).join("\n") };
      if (key === "issue create") return { ok: true as const, out: "https://github.com/o/r/issues/42\n" };
      return { ok: true as const, out: "" };
    };
    return { gh, calls };
  };
  const pinnedWith = (...issues: { number: number; body: string }[]) => ({
    data: { repository: { pinnedIssues: { nodes: issues.map(issue => ({ issue })) } } },
  });
  const body = `${STATUS_MARKER}\nhello\n`;

  test("the pinned issue carrying the marker is edited, and no other", () => {
    const { gh, calls } = fake(pinnedWith({ number: 5, body: "someone else's pin" }, { number: 9, body: `${STATUS_MARKER}\nold` }));
    expect(publish(body, "o/r", "Where we are: Zqengine", gh)).toEqual({ ok: true, message: "updated #9" });
    expect(calls.filter(c => c[0] === "issue").map(c => c.slice(0, 3))).toEqual([["issue", "edit", "9"]]);
  });

  test("no marked pin: create, then pin; a pin the token cannot make still writes, and says so", () => {
    const made = fake(pinnedWith());
    expect(publish(body, "o/r", "t", made.gh)).toEqual({ ok: true, message: "created and pinned #42" });
    const noPin = fake(pinnedWith(), { "issue pin": "gh issue exited 1: forbidden" });
    const r = publish(body, "o/r", "t", noPin.gh);
    expect(r.ok).toBe(true);
    expect(r.message).toContain("could not be pinned");
  });

  test("a body without the marker, or pins that cannot be read, refuses before any write", () => {
    const a = fake(pinnedWith());
    expect(publish("no marker", "o/r", "t", a.gh).ok).toBe(false);
    expect(a.calls).toEqual([]);
    const b = fake(null, { graphql: "gh api exited 1: HTTP 502" });
    const r = publish(body, "o/r", "t", b.gh);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("UNMEASURED");
    expect(b.calls.some(c => c[0] === "issue")).toBe(false);
  });
});

/**
 * ADR-035 row 1a (ADR-035 decision 8): the status view is not work, and a label says so.
 *
 * Mutants: labelling only a newly created issue leaves the edit fixture's
 * issue unlabelled; skipping the label's creation fails the add on a
 * repository that does not define it yet (the fake refuses `--add-label` for
 * an undefined label, as `gh` does).
 */
describe("ADR-035 row 1a: publishing puts the status-view label on its own issue", () => {
  const body = `${STATUS_MARKER}\nhello\n`;
  const fake = (pinned: unknown) => {
    const calls: string[][] = [];
    const defined = new Set<string>();
    const gh = (args: string[]) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "graphql") return { ok: true as const, out: JSON.stringify(pinned) };
      if (args[0] === "label" && args[1] === "create") {
        defined.add(args[2]);
        return { ok: true as const, out: "" };
      }
      const wanted = args.flatMap((a, i) => (a === "--add-label" || a === "--label" ? [args[i + 1]] : []));
      for (const l of wanted) {
        if (!defined.has(l)) return { ok: false as const, why: `gh issue exited 1: '${l}' not found` };
      }
      if (args[0] === "issue" && args[1] === "create") return { ok: true as const, out: "https://github.com/o/r/issues/42\n" };
      return { ok: true as const, out: "" };
    };
    return { gh, calls };
  };
  const pinnedWith = (...issues: { number: number; body: string }[]) => ({
    data: { repository: { pinnedIssues: { nodes: issues.map(issue => ({ issue })) } } },
  });

  test("an existing, unlabelled status issue gets the label, in a repository that does not define it yet", () => {
    const { gh, calls } = fake(pinnedWith({ number: 2106, body: `${STATUS_MARKER}\nold` }));
    expect(publish(body, "o/r", "t", gh)).toEqual({ ok: true, message: "updated #2106" });
    const create = calls.findIndex(c => c[0] === "label" && c[1] === "create");
    const edit = calls.findIndex(c => c[0] === "issue" && c[1] === "edit");
    expect(create, "the label is created before it is added").toBeGreaterThanOrEqual(0);
    expect(create).toBeLessThan(edit);
    expect(calls[create]).toContain(STATUS_VIEW_LABEL);
    expect(calls[create], "created with --force, so a defined label is not an error").toContain("--force");
    expect(calls[edit]).toEqual(expect.arrayContaining(["--add-label", STATUS_VIEW_LABEL]));
  });

  test("a newly created status issue carries it too", () => {
    const { gh, calls } = fake(pinnedWith());
    expect(publish(body, "o/r", "t", gh).ok).toBe(true);
    const made = calls.find(c => c[0] === "issue" && c[1] === "create")!;
    expect(made).toEqual(expect.arrayContaining(["--label", STATUS_VIEW_LABEL]));
  });

  test("a label that cannot be created refuses before any write to the issue", () => {
    const calls: string[][] = [];
    const gh = (args: string[]) => {
      calls.push(args);
      if (args[0] === "api") return { ok: true as const, out: JSON.stringify(pinnedWith({ number: 9, body })) };
      if (args[0] === "label") return { ok: false as const, why: "gh label exited 1: forbidden" };
      return { ok: true as const, out: "" };
    };
    const r = publish(body, "o/r", "t", gh);
    expect(r.ok, "an unlabelled status issue would be admitted to Ready by the wider predicate").toBe(false);
    expect(calls.some(c => c[0] === "issue")).toBe(false);
  });
});

describe("#2097 review round 2", () => {
  const body = `${STATUS_MARKER}\nhello\n`;
  const pinnedNone = { data: { repository: { pinnedIssues: { nodes: [] } } } };
  const fakeGh = (open: { number: number; body: string; login: string; association: string }[], pinFails = false) => {
    const calls: string[][] = [];
    const gh = (args: string[]) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "graphql") return { ok: true as const, out: JSON.stringify(pinnedNone) };
      if (args[0] === "api") return { ok: true as const, out: open.map(o => JSON.stringify(o)).join("\n") };
      if (args[0] === "issue" && args[1] === "pin" && pinFails) return { ok: false as const, why: "gh issue exited 1: pin limit" };
      if (args[0] === "issue" && args[1] === "create") return { ok: true as const, out: "https://github.com/o/r/issues/42\n" };
      return { ok: true as const, out: "" };
    };
    return { gh, calls };
  };

  test("an unpinned status issue is found by its marker and reused, never a second one created", () => {
    // Review: a pin that failed once made every later run create another issue.
    const { gh, calls } = fakeGh(
      [
        { number: 3, body: "someone else's", login: "x", association: "NONE" },
        { number: 77, body: `${STATUS_MARKER}\nold`, login: "github-actions[bot]", association: "NONE" },
      ],
      true,
    );
    const r = publish(body, "o/r", "t", gh);
    expect(r.ok).toBe(true);
    expect(calls.filter(c => c[0] === "issue").map(c => c.slice(0, 3))).toEqual([
      ["issue", "edit", "77"],
      ["issue", "pin", "77"],
    ]);
    expect(calls.some(c => c[0] === "issue" && c[1] === "create")).toBe(false);
    // The warning is an annotation GitHub reads: on its own line.
    expect(r.message.split("\n").some(l => l.startsWith("::warning"))).toBe(true);
  });

  test("a marker issue a stranger opened is never reused or pinned; a new one is created instead", () => {
    // Security review of #2103: the marker is text anyone can type.
    const { gh, calls } = fakeGh([{ number: 66, body: `${STATUS_MARKER}\nbait`, login: "stranger", association: "NONE" }]);
    expect(publish(body, "o/r", "t", gh).message).toContain("#42");
    expect(calls.some(c => c[0] === "issue" && c[2] === "66")).toBe(false);
    expect(calls.filter(c => c[0] === "issue").map(c => c.slice(0, 2))).toEqual([
      ["issue", "create"],
      ["issue", "pin"],
    ]);
    // A maintainer's issue is trusted; so is the workflow's own bot.
    expect(trustedAuthor("hornjason", "OWNER")).toBe(true);
    expect(trustedAuthor("github-actions[bot]", "NONE")).toBe(true);
    expect(trustedAuthor("stranger", "CONTRIBUTOR")).toBe(false);
  });

  test("a family whose milestones hold no issue at all is not started, never done (review of #2334)", () => {
    const text = renderText(view({ otherFamilies: read([{ family: "Zqnew", open: 0, closed: 0, phases: [] }]) }));
    expect(text).not.toContain("Zqnew: done");
    expect(text).toContain("Zqnew: not started — no issue in any of its phases yet");
    // The control: closed work and nothing open is still one done line.
    const done = renderText(view({ otherFamilies: read([{ family: "Zqold", open: 0, closed: 4, phases: [] }]) }));
    expect(done).toContain("✓ Zqold: done");
  });

  test("Other work, read and empty, still shows its heading and says so", () => {
    const md = renderMarkdown(view({ otherFamilies: read([]) }));
    expect(md).toContain("### Other work");
    expect(md).toContain("no other milestone family");
  });

  test("the board's link is the address the API returns, and UNMEASURED when it cannot be read", () => {
    const org = renderMarkdown(view({ links: [{ label: "The board", url: "https://github.com/orgs/acme/projects/4" }] }));
    expect(org).toContain("[The board](https://github.com/orgs/acme/projects/4)");
    const unread = renderMarkdown(view({ links: [{ label: "The board", url: null, why: "this token cannot see the project" }] }));
    expect(unread).toContain("The board — UNMEASURED: this token cannot see the project");
    const src = readFileSync(join(ROOT, "scripts", "status-view.ts"), "utf-8");
    expect(src, "the board's address is built from config, which cannot tell a user from an organisation").not.toContain(
      "github.com/users/",
    );
  });
});

describe("#2330: any repository that uses rungate can read its own board", () => {
  // The consumer as measured on 2026-11-17: no board.id, an engine family whose
  // phases are all closed, one opted-in family with open issues and blocked-by
  // links, and no goal in project-state.json.
  const MILESTONES = [
    { title: "Zqci Phase 1 — first", open: 0, closed: 3, url: "m1" },
    { title: "Zqrefresh Phase 1 — gather", open: 2, closed: 1, url: "m2" },
    { title: "Zqrefresh Phase 2 — show", open: 2, closed: 0, url: "m3" },
    { title: "Zqold Phase 1 — retired", open: 0, closed: 4, url: "m4" },
  ];
  const PHASE_ISSUES = [
    { number: 30, title: "read the source", url: "i30", milestone: "Zqrefresh Phase 1 — gather", assignees: ["alice"], blockers: [], moreBlockers: false },
    { number: 31, title: "join the rows", url: "i31", milestone: "Zqrefresh Phase 1 — gather", assignees: [], blockers: [30], moreBlockers: false },
    { number: 32, title: "draw the page", url: "i32", milestone: "Zqrefresh Phase 2 — show", assignees: [], blockers: [31], moreBlockers: true },
  ];
  const OPEN_ITEMS = [
    ...PHASE_ISSUES.map(i => ({ number: i.number, title: i.title, url: i.url, pr: false, assignees: i.assignees, labels: [], milestone: i.milestone })),
    { number: 12, title: "an old stray", url: "i12", pr: false, assignees: [], labels: [], milestone: null },
    { number: 40, title: "a newer stray", url: "i40", pr: false, assignees: [], labels: [], milestone: null },
  ];
  const consumerGh = (args: string[]) => {
    const lines = (rows: unknown[]) => ({ ok: true as const, out: rows.map(r => JSON.stringify(r)).join("\n") });
    if (args.includes("graphql") && args.some(a => a.includes("blockedBy"))) {
      // Two pages, so an issue the loop only reaches by following the cursor is in the fixture (#32).
      const second = args.includes("after=c1");
      const node = (i: (typeof PHASE_ISSUES)[number]) => ({
        number: i.number, title: i.title, url: i.url, milestone: { title: i.milestone },
        assignees: { nodes: i.assignees.map(login => ({ login })) },
        blockedBy: { pageInfo: { hasNextPage: i.moreBlockers }, nodes: [...i.blockers.map(n => ({ number: n, state: "OPEN" })), { number: 9, state: "CLOSED" }] },
      });
      const nodes = second ? PHASE_ISSUES.slice(2).map(node) : [...PHASE_ISSUES.slice(0, 2).map(node), { number: 50, title: "no phase", url: "i50", milestone: null }];
      return { ok: true as const, out: JSON.stringify({ data: { repository: { issues: { pageInfo: { hasNextPage: !second, endCursor: "c1" }, nodes } } } }) };
    }
    const path = args.find(a => a.startsWith("repos/")) ?? "";
    if (path.startsWith("repos/o/r/milestones")) return lines(MILESTONES);
    if (path.startsWith("repos/o/r/issues?")) return lines(OPEN_ITEMS);
    return { ok: true as const, out: "" };
  };
  const consumerTree = () => {
    const dir = mkdtempSync(join(tmpdir(), "status-view-consumer-"));
    mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(dir, ".claude", "rungate", "config.json"), JSON.stringify({ board: { milestonePrefix: "Zqci" } }));
    return dir;
  };

  test("every family's phases are listed, each open issue with its open blockers and assignee", () => {
    const dir = consumerTree();
    try {
      const v = gather(dir, "o/r", consumerGh, new Date("2026-11-17T00:00:00Z"), () => gone("not run in this case"));
      const text = renderText(v);
      expect(text).toContain("Zqrefresh Phase 1 — gather (m2) — 1 of 3 done");
      expect(text).toContain("#30 (i30) read the source — alice");
      expect(text).toContain("#31 (i31) join the rows — blocked by #30");
      expect(text).toContain("#32 (i32) draw the page — blocked by #31 and more");
      const md = renderMarkdown(v);
      expect(md).toContain("[#31](i31) join the rows — blocked by #30");
      // Phase 2's milestone counts two open items and the issue read returns one: the other is a pull request.
      expect(text).toContain("and 1 open pull request(s), which the milestone counts");
      expect(text.split("open pull request(s)").length - 1, "only the phase with a gap says so").toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a family with no open issue is one done line; a family with open issues is not collapsed", () => {
    const dir = consumerTree();
    try {
      const text = renderText(gather(dir, "o/r", consumerGh, new Date("2026-11-17T00:00:00Z"), () => gone("not run")));
      expect(text).toContain("✓ Zqold: done — 1 phase(s), 4 closed");
      expect(text).not.toContain("Zqold Phase 1");
      // The control: the open family is expanded, never summarised as a count.
      expect(text).not.toContain("Zqrefresh: 2 phase(s)");
      expect(text).toContain("Zqrefresh Phase 2 — show (m3)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with no queue label, issues with no milestone are a count and the oldest", () => {
    const dir = consumerTree();
    try {
      const text = renderText(gather(dir, "o/r", consumerGh, new Date("2026-11-17T00:00:00Z"), () => gone("not run")));
      expect(text).toContain("2 open issue(s) have no milestone; the oldest is #12 (i12) an old stray");
      expect(text).not.toContain("board.queueLabel is not set");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with no board, the board-only lines say UNMEASURED and nothing names rungate's own repository", () => {
    const dir = consumerTree();
    try {
      const v = gather(dir, "o/r", consumerGh, new Date("2026-11-17T00:00:00Z"), () => gone("not run"));
      expect(v.ready.kind).toBe("UNMEASURED");
      for (const out of [renderText(v), renderMarkdown(v)]) {
        expect(out).not.toContain("hornjason");
        expect(out).not.toContain("github.com/o/r/blob/");
      }
      expect(v.links.find(l => l.label === "How this view is made")?.url).toBe("https://www.npmjs.com/package/rungate");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("health runs board-conformance's own script, so a consumer without bin/rungate.ts is not a missing module", () => {
    const dir = consumerTree();
    try {
      const v = gather(dir, "o/r", consumerGh, new Date("2026-11-17T00:00:00Z"));
      expect(v.health.kind).toBe("UNMEASURED");
      expect(v.health.kind === "UNMEASURED" && v.health.why).not.toContain("Module not found");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("repoFromRemote reads owner/name from every remote spelling git writes, and nothing else", () => {
    for (const [url, want] of [
      ["https://github.com/acme/widgets.git", "acme/widgets"],
      ["https://github.com/acme/widgets", "acme/widgets"],
      ["https://github.com/acme/widgets/", "acme/widgets"],
      ["git@github.com:acme/widgets.git", "acme/widgets"],
      ["ssh://git@github.com/acme/widgets.git", "acme/widgets"],
      ["https://ghe.example.com/acme/widgets.git", "acme/widgets"],
      ["/Users/me/src/widgets", null],
      ["", null],
    ] as const) {
      expect(repoFromRemote(url), url).toBe(want);
    }
  });

  test("the repository comes from --repo, then GITHUB_REPOSITORY, then the checkout's origin remote", () => {
    const dir = mkdtempSync(join(tmpdir(), "status-view-origin-"));
    try {
      spawnSync("git", ["init", "-q", dir]);
      spawnSync("git", ["-C", dir, "remote", "add", "origin", "git@github.com:acme/widgets.git"]);
      expect(resolveRepo([], {}, dir)).toBe("acme/widgets");
      expect(resolveRepo([], { GITHUB_REPOSITORY: "ci/repo" }, dir)).toBe("ci/repo");
      expect(resolveRepo([], { GITHUB_REPOSITORY: "" }, dir), "an empty variable names nothing").toBe("acme/widgets");
      expect(resolveRepo(["--repo", ""], {}, dir), "an empty flag is refused, not guessed past").toBe("");
      expect(resolveRepo(["--repo", "flag/repo"], { GITHUB_REPOSITORY: "ci/repo" }, dir)).toBe("flag/repo");
      // No remote and no flag: null, so main refuses rather than guessing.
      spawnSync("git", ["-C", dir, "remote", "remove", "origin"]);
      expect(resolveRepo([], {}, dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#2466: --repo naming another repository does not print this checkout's plan as that repository's", () => {
  // Reported by a consumer's session on 2026-11-19: run from rungate's
  // checkout with --repo pointed at the consumer, the view printed rungate's
  // goal and stages A to H above the consumer's phases, as one view.
  const refuse = () => ({ ok: false as const, why: "gh exited 1: HTTP 401" });
  const at = new Date("2026-11-19T00:00:00Z");
  function checkout(origin: string | null): string {
    const dir = mkdtempSync(join(tmpdir(), "status-view-2466-"));
    expect(spawnSync("git", ["init", "-q", dir]).status).toBe(0);
    if (origin !== null) expect(spawnSync("git", ["-C", dir, "remote", "add", "origin", origin]).status).toBe(0);
    // This repository's real plan, so the control reads a goal and stages.
    writeFileSync(join(dir, "project-state.json"), readFileSync(join(import.meta.dir, "..", "project-state.json"), "utf-8"));
    return dir;
  }

  test("#2466: a checkout of one repository asked about another prints no goal or stages, and says why", () => {
    const dir = checkout("https://github.com/hornjason/rungate.git");
    try {
      const v = gather(dir, "someone/consumer", refuse, at, () => gone("not run in this case"));
      expect(v.goal.kind, "the goal of this checkout was printed as another repository's").toBe("UNMEASURED");
      expect(v.stages.kind).toBe("UNMEASURED");
      const why = v.goal.kind === "UNMEASURED" ? v.goal.why : "";
      expect(why).toContain("hornjason/rungate");
      expect(why).toContain("someone/consumer");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2466: the control — the same checkout asked about itself reads its plan, however the name is cased", () => {
    const dir = checkout("git@github.com:hornjason/rungate.git");
    try {
      const v = gather(dir, "HornJason/Rungate", refuse, at, () => gone("not run in this case"));
      expect(v.goal.kind, v.goal.kind === "UNMEASURED" ? v.goal.why : "").toBe("READ");
      expect(v.stages.kind).toBe("READ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2466: a remote still naming a repository's old name reads its plan once GitHub says they are one", () => {
    // Review of #2469: GitHub redirects a renamed repository, and git never
    // rewrites a remote URL, so a checkout cloned as hornjason/pai-harness
    // asked about hornjason/rungate is the same repository. The names differ,
    // so each is resolved through the API, and the canonical names decide.
    const renamedGh = (canonical: Record<string, string>) => (args: string[]) => {
      const path = args.find(a => a.startsWith("repos/")) ?? "";
      const name = path.replace(/^repos\//, "");
      return name in canonical
        ? { ok: true as const, out: JSON.stringify({ full_name: canonical[name] }) }
        : { ok: false as const, why: "gh exited 1: HTTP 404" };
    };
    const dir = checkout("https://github.com/hornjason/pai-harness.git");
    try {
      const same = renamedGh({ "hornjason/pai-harness": "hornjason/rungate", "hornjason/rungate": "hornjason/rungate" });
      const v = gather(dir, "hornjason/rungate", same, at, () => gone("not run in this case"));
      expect(v.goal.kind, v.goal.kind === "UNMEASURED" ? v.goal.why : "").toBe("READ");
      // The control: GitHub resolves them to two different repositories.
      const two = renamedGh({ "hornjason/pai-harness": "hornjason/pai-harness", "hornjason/rungate": "hornjason/rungate" });
      expect(gather(dir, "hornjason/rungate", two, at, () => gone("not run in this case")).goal.kind).toBe("UNMEASURED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2466: a checkout with no origin keeps reading its plan, as it did before", () => {
    // Nothing says which repository the plan describes, so nothing contradicts
    // --repo; the existing gather cases all run in such a directory.
    const dir = checkout(null);
    try {
      expect(gather(dir, "someone/consumer", refuse, at, () => gone("not run in this case")).goal.kind).toBe("READ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#2951: the board checks line counts no report-only reading", () => {
  test("a report-only reading is left out of the count, and every other one is kept", () => {
    const rows = [
      { name: "milestones", status: "met", measured: 3, target: 3 },
      { name: "files-drift", status: "short", measured: 0, target: 1, reportOnly: true },
    ];
    expect(countedHealth(rows).map(r => r.name)).toEqual(["milestones"]);
    expect(countedHealth(rows.map(r => ({ ...r, reportOnly: undefined }))).map(r => r.name)).toEqual(["milestones", "files-drift"]);
  });
});

describe("#5192: the status render prints the bucket line around its board reads", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "status-view-bucket-"));
  const limit = (used: number) => JSON.stringify({ resources: { graphql: { used, remaining: 5000 - used } } });

  test("a fake gh's rate_limit answers are printed as the line, and the view is still returned", () => {
    const d = dir();
    try {
      const answers = [limit(100), limit(126)];
      const gh = (args: string[]) =>
        args[0] === "api" && args[1] === "rate_limit"
          ? { ok: true as const, out: answers.shift() as string }
          : { ok: false as const, why: "gh exited 1: not in this case" };
      const lines: string[] = [];
      const v = gatherMeasured(d, "o/r", gh, l => lines.push(l));
      expect(lines).toEqual([
        "BUCKET-LINE workflow=status-issue step=render-view graphql_used_before=100 graphql_remaining_before=4900 graphql_used_after=126 graphql_remaining_after=4874 graphql_spent=26",
      ]);
      expect(v.ready.kind).toBe("UNMEASURED");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("a failed rate_limit read prints unmeasured, never a spend of 0", () => {
    const d = dir();
    try {
      const lines: string[] = [];
      gatherMeasured(d, "o/r", () => ({ ok: false as const, why: "gh exited 1: HTTP 401" }), l => lines.push(l));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("graphql_spent=unmeasured");
      expect(lines[0]).not.toContain("graphql_spent=0");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
