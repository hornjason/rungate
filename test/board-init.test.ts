/**
 * Covers SC-2789 (SPEC-TO-BOARD-PIPELINE-SPEC.md, ADR-023): `rungate
 * board-init` makes a consumer's project board, or adopts the one `board.id`
 * names, and writes `board.id` and `board.fields` into the config. A second
 * run changes nothing, and anything it cannot create or read is UNMEASURED
 * with no partial config written.
 *
 * Every case runs against an in-memory board that records each mutation, so
 * "a second run changes nothing" is a count of writes, not a description.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  AUTOMATIONS_OFF,
  BOARD_STATUS_OPTIONS,
  READ_BACK_WAITS_MS,
  boardInit,
  boardTitle,
  parseBoardFlags,
  type BoardApi,
  type LabelApi,
  type ProjectReading,
} from "../lib/board-init";
import { loadRungateConfig, writeBoardConfig } from "../lib/config-loader";
import { queueLabelIn } from "../lib/config-readers";
import { queueLabelFor } from "../lib/issue-filing-gate";
import { structuralCut } from "../lib/source-slice";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { REFUSAL_EXIT, liveBoardApi, main as boardInitMain } from "../scripts/board-init";
import { fanoutDecisions, whyNotReady, type Dependent } from "../lib/board-ready-fanout";

const REPO = "acme/widgets";

/** GitHub's defaults for a new project: three Status options and its built-in automations. */
function freshProject(id: string, title: string): ProjectReading {
  return {
    id,
    number: 1,
    title,
    linkedRepositories: [],
    fields: [
      { id: `${id}-title`, name: "Title", dataType: "TITLE" },
      {
        id: `${id}-status`,
        name: "Status",
        dataType: "SINGLE_SELECT",
        options: ["Todo", "In Progress", "Done"].map((name, i) => ({ id: `${id}-opt-${i}`, name, color: "GRAY", description: "" })),
      },
    ],
    views: [{ id: `${id}-view-table`, name: "View 1", layout: "TABLE_LAYOUT" }],
    workflows: [
      { id: `${id}-wf-closed`, name: "Item closed", enabled: true },
      { id: `${id}-wf-linked`, name: "Pull request linked to issue", enabled: true },
      { id: `${id}-wf-merged`, name: "Pull request merged", enabled: true },
      { id: `${id}-wf-added`, name: "Item added to project", enabled: true },
    ],
  };
}

/**
 * An in-memory board. `writes` records every mutation in order. `issues` are
 * the repository's open issues; `items` the issue ids already on each project.
 * `dropAdds` accepts an add and keeps nothing, for the read-back.
 * `lagReads` keeps every add, and the first that many reads of the board's
 * items after one still show the board as it was before it (#3202).
 * `lagProjectReads` keeps every write, and the first that many reads of a
 * project after one still show it as it was before it: a project just made
 * reads as none (review of #3255).
 */
function memoryBoard(
  seed: ProjectReading[] = [],
  faults: { autoAddOnNew?: boolean; failOn?: string; ignoreOptions?: boolean; dropAdds?: boolean; lagReads?: number; lagProjectReads?: number } = {},
  issues: Array<{ number: number; id: string; author?: { login: string; __typename: string } | null }> = [],
  items: Record<string, string[]> = {},
) {
  const projects = new Map(seed.map(p => [p.id, structuredClone(p)]));
  const onBoard = new Map<string, Set<string>>(Object.entries(items).map(([k, v]) => [k, new Set(v)]));
  const writes: string[] = [];
  let n = 0;
  /** The items each project showed before its first add, served while reads lag. */
  const beforeAdds = new Map<string, string[]>();
  let staleReads = faults.lagReads ?? 0;
  /** Each project as it read before its first write, served while project reads lag. */
  const beforeWrites = new Map<string, ProjectReading | null>();
  let staleProjectReads = faults.lagProjectReads ?? 0;
  const touch = (projectId: string | undefined) => {
    if (projectId !== undefined && !beforeWrites.has(projectId)) beforeWrites.set(projectId, structuredClone(projects.get(projectId) ?? null));
  };
  const holding = (has: (p: ProjectReading) => boolean) => [...projects.values()].find(has)?.id;
  const fault = (what: string) => {
    writes.push(what);
    if (faults.failOn && what.startsWith(faults.failOn)) throw new Error(`refused: ${what}`);
  };
  const api: BoardApi = {
    ownerId: async login => `owner:${login}`,
    repositoryId: async repo => `repo:${repo}`,
    project: async id => {
      if (beforeWrites.has(id) && staleProjectReads > 0) {
        staleProjectReads--;
        return structuredClone(beforeWrites.get(id)!);
      }
      return projects.has(id) ? structuredClone(projects.get(id)!) : null;
    },
    ownerProjects: async (_owner, title) => [...projects.values()].filter(p => p.title === title).map(p => ({ id: p.id, title: p.title })),
    createProject: async (_owner, title) => {
      fault(`create-project ${title}`);
      const id = `P${++n}`;
      touch(id);
      const fresh = freshProject(id, title);
      if (faults.autoAddOnNew) fresh.workflows.push({ id: `${id}-wf-autoadd`, name: "Auto-add to project", enabled: true });
      projects.set(id, fresh);
      return id;
    },
    linkRepository: async (projectId, repoId) => {
      touch(projectId);
      fault(`link ${repoId}`);
      projects.get(projectId)!.linkedRepositories.push(repoId.replace(/^repo:/, ""));
    },
    createField: async (projectId, name, dataType, options) => {
      touch(projectId);
      fault(`create-field ${name}`);
      projects.get(projectId)!.fields.push({
        id: `${projectId}-field-${name}`,
        name,
        dataType,
        ...(options ? { options: options.map((o, i) => ({ id: `${projectId}-${name}-${i}`, ...o })) } : {}),
      });
    },
    setOptions: async (fieldId, options) => {
      touch(holding(p => p.fields.some(f => f.id === fieldId)));
      fault(`set-options ${options.map(o => o.name).join(",")}`);
      if (faults.ignoreOptions) return;
      for (const p of projects.values()) {
        const f = p.fields.find(x => x.id === fieldId);
        if (f) f.options = options.map((o, i) => ({ id: o.id ?? `${fieldId}-new-${i}`, name: o.name, color: o.color, description: o.description }));
      }
    },
    createView: async (projectId, name) => {
      touch(projectId);
      fault(`create-view ${name}`);
      projects.get(projectId)!.views.push({ id: `${projectId}-view-${name}`, name, layout: "BOARD_LAYOUT" });
    },
    deleteWorkflow: async workflowId => {
      touch(holding(p => p.workflows.some(w => w.id === workflowId)));
      fault(`delete-workflow ${workflowId}`);
      for (const p of projects.values()) p.workflows = p.workflows.filter(w => w.id !== workflowId);
    },
    openIssues: async () => issues.map(i => ({ ...i, author: i.author ?? null })),
    issueItems: async projectId => {
      if (beforeAdds.has(projectId) && staleReads > 0) {
        staleReads--;
        return [...beforeAdds.get(projectId)!];
      }
      return [...(onBoard.get(projectId) ?? [])];
    },
    addItem: async (projectId, contentId) => {
      const n = issues.find(i => i.id === contentId)?.number;
      if (!beforeAdds.has(projectId)) beforeAdds.set(projectId, [...(onBoard.get(projectId) ?? [])]);
      fault(`add-item #${n}`);
      if (faults.dropAdds) return;
      if (!onBoard.has(projectId)) onBoard.set(projectId, new Set());
      onBoard.get(projectId)!.add(contentId);
    },
  };
  return { api, writes, projects, faults, onBoard };
}

const ISSUES = [1, 2, 3].map(number => ({ number, id: `I_${number}` }));

const statusNames = (p: ProjectReading) => p.fields.find(f => f.name === "Status")?.options?.map(o => o.name);

describe("SC-2789: board-init makes a board and wires it", () => {
  test("SC-2789: a fresh board gets the six lanes, a Criteria text field, a board view, and the two automations off", async () => {
    const { api, projects } = memoryBoard();
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api });
    expect(r.kind, "why" in r ? r.why : "").toBe("DONE");
    if (r.kind !== "DONE") return;
    const p = projects.get(r.projectId)!;
    expect(p.title).toBe(boardTitle(REPO));
    expect(p.linkedRepositories).toEqual([REPO]);
    // GitHub's defaults were rungate's to replace: it created this project.
    expect(statusNames(p)).toEqual([...BOARD_STATUS_OPTIONS]);
    expect(p.fields.find(f => f.name === "Criteria")?.dataType).toBe("TEXT");
    expect(p.views.some(v => v.layout === "BOARD_LAYOUT")).toBe(true);
    expect(p.workflows.map(w => w.name).sort()).toEqual(["Item added to project", "Pull request merged"]);
    expect(r.fields).toEqual({ Status: `${r.projectId}-status`, Criteria: `${r.projectId}-field-Criteria` });
  });

  test("SC-2789: a second run changes nothing", async () => {
    const { api, writes } = memoryBoard();
    const first = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api });
    expect(first.kind).toBe("DONE");
    if (first.kind !== "DONE") return;
    const before = writes.length;
    const second = await boardInit({ repo: REPO, owner: "acme", boardId: first.projectId, write: true, api });
    expect(second.kind).toBe("DONE");
    expect(writes.slice(before)).toEqual([]);
    if (second.kind === "DONE") expect(second.changed).toEqual([]);
  });

  test("SC-2789: an adopted board keeps every field and option it has, and gains only what is missing", async () => {
    const mine = freshProject("MINE", "Our own board");
    mine.linkedRepositories = [REPO];
    mine.fields.push({ id: "MINE-criteria", name: "Criteria", dataType: "TEXT" });
    mine.views.push({ id: "MINE-board", name: "Kanban", layout: "BOARD_LAYOUT" });
    const { api, writes, projects } = memoryBoard([mine]);
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: "MINE", write: true, api });
    expect(r.kind, "why" in r ? r.why : "").toBe("DONE");
    const p = projects.get("MINE")!;
    // Kept, with their ids; "In Progress" is not "In progress", so both stand.
    expect(statusNames(p)).toEqual(["Todo", "In Progress", "Done", "Backlog", "Ready", "In progress", "In review", "Cancelled"]);
    expect(p.fields.find(f => f.name === "Status")!.options!.slice(0, 3).map(o => o.id)).toEqual(["MINE-opt-0", "MINE-opt-1", "MINE-opt-2"]);
    expect(writes.some(w => w.startsWith("create-project") || w.startsWith("create-field") || w.startsWith("create-view") || w.startsWith("link"))).toBe(false);
    expect(r.kind === "DONE" && r.fields.Criteria).toBe("MINE-criteria");
  });

  test("SC-2789: a run that stopped part-way is resumed on the board it made, never a second one", async () => {
    const half = memoryBoard([], { failOn: "create-view" });
    const first = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api: half.api });
    expect(first.kind).toBe("UNMEASURED");
    // board.id was never written, so the next run finds the board by the title
    // rungate gives it, among the owner's projects.
    half.faults.failOn = undefined;
    const resumed = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api: half.api });
    expect(resumed.kind, "why" in resumed ? resumed.why : "").toBe("DONE");
    expect(half.writes.filter(w => w.startsWith("create-project"))).toHaveLength(1);
    expect(half.projects.size).toBe(1);
  });

  // Review of #2513: the link to the repository is the first write after the
  // project is made. A run that stopped there left a project no search of the
  // repository's linked projects could find, so every retry made another.
  test("SC-2789: a run that stopped before the repository link is resumed, never a second board", async () => {
    const half = memoryBoard([], { failOn: "link" });
    const first = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api: half.api });
    expect(first.kind).toBe("UNMEASURED");
    expect(half.projects.size).toBe(1);
    expect([...half.projects.values()][0].linkedRepositories).toEqual([]);
    half.faults.failOn = undefined;
    const resumed = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api: half.api });
    expect(resumed.kind, "why" in resumed ? resumed.why : "").toBe("DONE");
    expect(half.writes.filter(w => w.startsWith("create-project"))).toHaveLength(1);
    expect(half.projects.size).toBe(1);
    // Review of #2513, round 3: the resumed project still had GitHub's three
    // defaults, so it is rungate's own unfinished board and gets exactly the six.
    expect(statusNames([...half.projects.values()][0])).toEqual([...BOARD_STATUS_OPTIONS]);
  });

  test("SC-2789: a resumed board whose lanes somebody already changed keeps them", async () => {
    // Found by rungate's title, but its Status is not GitHub's defaults any
    // more: lanes a person added are kept, and only the missing ones are added.
    const seeded = freshProject("P9", boardTitle(REPO));
    seeded.linkedRepositories = [REPO];
    seeded.fields[1].options = ["Backlog", "Ready", "In progress", "In review", "Done", "Blocked"].map((name, i) => ({ id: `P9-opt-${i}`, name, color: "GRAY", description: "" }));
    const { api, projects } = memoryBoard([seeded]);
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api });
    expect(r.kind, "why" in r ? r.why : "").toBe("DONE");
    expect(statusNames(projects.get("P9")!)).toEqual(["Backlog", "Ready", "In progress", "In review", "Done", "Blocked", "Cancelled"]);
  });

  test("SC-2789: a dry run lists what it would do and writes nothing", async () => {
    const { api, writes } = memoryBoard();
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: false, api });
    expect(r.kind).toBe("PLANNED");
    if (r.kind === "PLANNED") expect(r.steps.join("\n")).toContain(`create a project "${boardTitle(REPO)}" owned by acme`);
    expect(writes).toEqual([]);
  });

  // Review of #2513, round 3: GitHub gives a new project a Status field, so the
  // preview's "create the Status field" was not what the write then did. The
  // preview of a board that does not exist yet is the write's own list of
  // what it changed, line for line.
  test("SC-2789: the preview of a new board lists exactly what the write then reports changing", async () => {
    const planned = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: false, api: memoryBoard().api });
    const done = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api: memoryBoard().api });
    expect(planned.kind).toBe("PLANNED");
    expect(done.kind, "why" in done ? done.why : "").toBe("DONE");
    if (planned.kind !== "PLANNED" || done.kind !== "DONE") return;
    // GitHub lists no Auto-add on this fixture's new project, so the preview's
    // conditional Auto-add line is the one step the write does not report.
    expect(planned.steps.slice(1).filter(s => !s.includes("Auto-add"))).toEqual(done.changed.slice(1));
    expect(planned.steps.join("\n")).not.toContain("create the Status field");
  });

  // Review of #3319: if GitHub does list Auto-add enabled on a new project, the
  // write deletes it, so the preview has to have named it.
  test("#3280: Auto-add stays on a board that also links another repository, and the step text says it is a deletion", async () => {
    const multi = freshProject("MULTI", "Shared board");
    multi.linkedRepositories = [REPO, "acme/other"];
    multi.workflows.push({ id: "MULTI-wf-autoadd", name: "Auto-add to project", enabled: true });
    const b = memoryBoard([multi]);
    const preview = await boardInit({ repo: REPO, owner: "acme", boardId: "MULTI", write: false, api: b.api });
    expect("steps" in preview && preview.steps.join("\n")).not.toContain("Auto-add");
    expect("steps" in preview && preview.steps.join("\n")).toContain("deleted");
    await boardInit({ repo: REPO, owner: "acme", boardId: "MULTI", write: true, api: b.api });
    expect(b.projects.get("MULTI")!.workflows.map(w => w.name)).toContain("Auto-add to project");
  });

  test("#3280: the preview of a new board names the Auto-add turn-off the write performs when GitHub enables it", async () => {
    const planned = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: false, api: memoryBoard().api });
    const done = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api: memoryBoard([], { autoAddOnNew: true }).api });
    expect(planned.kind).toBe("PLANNED");
    expect(done.kind, "why" in done ? done.why : "").toBe("DONE");
    if (planned.kind !== "PLANNED" || done.kind !== "DONE") return;
    const named = (steps: string[]) => steps.filter(s => s.includes("Auto-add")).map(s => s.split(")")[0]);
    expect(named(done.changed)).toHaveLength(1);
    expect(named(planned.steps)).toEqual(named(done.changed));
  });
});

// #2941: a board made after the issues it should hold stayed empty, because
// board-intake adds an issue only when it is opened. DDB ran board-init with
// 248 open issues and none reached the board. Board setup now adds every open
// issue the board lacks, on every --write, so a re-run is also the remedy.
describe("#2941: board setup adds every open issue the board lacks", () => {
  const run = (api: BoardApi, write = true, boardId: string | null = null) => boardInit({ repo: REPO, owner: "acme", boardId, write, api });
  const adds = (writes: string[]) => writes.filter(w => w.startsWith("add-item"));

  test("#2941: a fresh board over a repository with open issues holds every one of them afterwards", async () => {
    const { api, onBoard } = memoryBoard([], {}, ISSUES);
    const r = await run(api);
    expect(r.kind, "why" in r ? r.why : "").toBe("DONE");
    if (r.kind !== "DONE") return;
    expect([...onBoard.get(r.projectId)!].sort()).toEqual(["I_1", "I_2", "I_3"]);
    expect(r.changed).toContain("add the 3 open issues the board lacks: #1, #2, #3");
  });

  test("#2941: a second run adds nothing", async () => {
    const { api, writes } = memoryBoard([], {}, ISSUES);
    const first = await run(api);
    if (first.kind !== "DONE") throw new Error(JSON.stringify(first));
    const before = writes.length;
    const second = await run(api, true, first.projectId);
    expect(second.kind).toBe("DONE");
    expect(writes.slice(before)).toEqual([]);
  });

  test("#2941: a board that already holds an issue gains only the ones it lacks", async () => {
    // P1 is the id the in-memory board gives the first project it creates.
    const { api, writes } = memoryBoard([], {}, ISSUES, { P1: ["I_2"] });
    const r = await run(api);
    expect(r.kind, "why" in r ? r.why : "").toBe("DONE");
    expect(adds(writes)).toEqual(["add-item #1", "add-item #3"]);
  });

  test("#2941: a dry run names the issues it would add, adds none, and matches what the write then reports", async () => {
    const { api, writes } = memoryBoard([], {}, ISSUES);
    const preview = await run(api, false);
    expect(preview.kind).toBe("PLANNED");
    if (preview.kind !== "PLANNED") return;
    expect(preview.steps).toContain("add the 3 open issues the board lacks: #1, #2, #3");
    expect(writes).toEqual([]);
    const done = await run(api);
    if (done.kind !== "DONE") throw new Error(JSON.stringify(done));
    expect(done.changed.filter(c => c.startsWith("add the"))).toEqual(preview.steps.filter(s => s.startsWith("add the")));
  });

  // Review of #3006: every dry run above previews a board that holds nothing,
  // so the existing-board preview could drop the held set and still pass. An
  // existing board holding #2 must preview only #1 and #3, as the write adds.
  test("#2998: the dry run of an existing board that holds an issue names only the ones it lacks, as the write then does", async () => {
    const mine = freshProject("MINE", "Our own board");
    mine.linkedRepositories = [REPO];
    const { api, writes } = memoryBoard([mine], {}, ISSUES, { MINE: ["I_2"] });
    const preview = await run(api, false, "MINE");
    if (preview.kind !== "PLANNED") throw new Error(JSON.stringify(preview));
    expect(preview.steps).toContain("add the 2 open issues the board lacks: #1, #3");
    expect(writes).toEqual([]);
    const done = await run(api, true, "MINE");
    if (done.kind !== "DONE") throw new Error(JSON.stringify(done));
    expect(adds(writes)).toEqual(["add-item #1", "add-item #3"]);
    expect(done.changed.filter(c => c.startsWith("add the"))).toEqual(preview.steps.filter(s => s.startsWith("add the")));
  });

  // Review of #2991: GitHub need not return issues in number order, and the
  // fixture above already is, so it could not see a preview and a write that
  // order them differently. Both name them by number.
  test("#2941: issues GitHub returns out of order are named in number order, by the preview and the write alike", async () => {
    const shuffled = [3, 1, 2].map(number => ({ number, id: `I_${number}` }));
    const { api } = memoryBoard([], {}, shuffled);
    const preview = await run(api, false);
    if (preview.kind !== "PLANNED") throw new Error(JSON.stringify(preview));
    expect(preview.steps).toContain("add the 3 open issues the board lacks: #1, #2, #3");
    const done = await run(api);
    if (done.kind !== "DONE") throw new Error(JSON.stringify(done));
    expect(done.changed).toContain("add the 3 open issues the board lacks: #1, #2, #3");
  });

  // #2998: the dry run of a board not made yet ordered its own copy of the
  // open issues. A filter added to missingIssues alone would then leave the
  // preview naming issues the write skips, and the agreement case above would
  // stay green, because its fixture holds no issue such a filter drops. So the
  // open issues are read, filtered and ordered in one place, and every path
  // names its adds from that one list.
  test("#2998: lib/board-init.ts reads and orders the open issues in one place, missingIssues", () => {
    const src = readFileSync(join(import.meta.dir, "..", "lib", "board-init.ts"), "utf8");
    const sorts = /\.(?:sort|toSorted)\(/g;
    const where = "every path names its adds through missingIssues; a second read or ordering of the open issues lets the preview and the write disagree";
    expect(src.match(sorts) ?? [], where).toHaveLength(1);
    expect(src.match(/\.openIssues\(/g) ?? [], where).toHaveLength(1);
    const own = structuralCut(src, "function missingIssues(", { endAnchor: "\n}" });
    expect(own.match(sorts) ?? [], where).toHaveLength(1);
    expect(own.match(/\.openIssues\(/g) ?? [], where).toHaveLength(1);
  });

  test("#2941: an issue GitHub refuses to add is named, the others are added, and the run is UNMEASURED", async () => {
    const { api, onBoard } = memoryBoard([], { failOn: "add-item #2" }, ISSUES);
    const r = await run(api);
    expect(r.kind).toBe("UNMEASURED");
    if (r.kind !== "UNMEASURED") return;
    expect(r.why).toContain("refused to add 1 open issue to the board: #2");
    expect([...onBoard.get("P1")!].sort()).toEqual(["I_1", "I_3"]);
    expect(r.changed).toContain("add the 2 open issues the board lacks: #1, #3");
  });

  test("#2941: an add GitHub accepts and does not keep is caught by the read-back", async () => {
    const { api } = memoryBoard([], { dropAdds: true }, ISSUES);
    const waits: number[] = [];
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api, sleep: async ms => void waits.push(ms) });
    expect(r.kind).toBe("UNMEASURED");
    if (r.kind === "UNMEASURED") expect(r.why).toContain("3 open issues are still not on the board: #1, #2, #3");
    // #3202: refused only after every wait the read-back allows, not on the first read.
    expect(waits).toEqual([...READ_BACK_WAITS_MS]);
  });

  test("#3202: adds the board shows only after a slow read-back are waited for, and the run is DONE", async () => {
    // Measured on 2026-11-30: the read straight after the adds missed 1 of 243,
    // then 2 of 4, and a dry run moments later read the board whole.
    const { api, onBoard } = memoryBoard([], { lagReads: 2 }, ISSUES);
    const waits: number[] = [];
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api, sleep: async ms => void waits.push(ms) });
    expect(r.kind, "why" in r ? r.why : "").toBe("DONE");
    if (r.kind !== "DONE") return;
    expect([...onBoard.get(r.projectId)!].sort()).toEqual(["I_1", "I_2", "I_3"]);
    expect(r.changed).toContain("add the 3 open issues the board lacks: #1, #2, #3");
    // The first read lagged, so it waited once before each of the next two reads.
    expect(waits).toEqual(READ_BACK_WAITS_MS.slice(0, 2));
  });

  test("#3202: a read-back that shows every add at once waits for nothing", async () => {
    const { api } = memoryBoard([], {}, ISSUES);
    const waits: number[] = [];
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api, sleep: async ms => void waits.push(ms) });
    expect(r.kind).toBe("DONE");
    expect(waits).toEqual([]);
  });

  test("#3202: through the command, a slow read-back still writes the board ids in one run", async () => {
    const d = mkdtempSync(join(tmpdir(), "rg-board-init-3202-"));
    try {
      mkdirSync(join(d, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(d, ".claude", "rungate", "config.json"), JSON.stringify({ project: "w" }));
      const { api } = memoryBoard([], { lagReads: 1 }, ISSUES);
      const real = { log: console.log, error: console.error };
      const out: string[] = [];
      console.log = (...a: unknown[]) => void out.push(a.join(" "));
      console.error = (...a: unknown[]) => void out.push(a.join(" "));
      let code: number;
      try {
        code = await boardInitMain(["--repo", REPO, "--project-root", d, "--write"], d, api, async () => {});
      } finally {
        console.log = real.log;
        console.error = real.error;
      }
      expect(code, out.join("\n")).toBe(0);
      const board = JSON.parse(readFileSync(join(d, ".claude", "rungate", "config.json"), "utf8")).board;
      expect(typeof board.id).toBe("string");
      expect(Object.keys(board.fields).sort()).toEqual(["Criteria", "Status"]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("#2941: through the command, a refused add exits non-zero and writes no board ids", async () => {
    const d = mkdtempSync(join(tmpdir(), "rg-board-init-2941-"));
    try {
      mkdirSync(join(d, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(d, ".claude", "rungate", "config.json"), JSON.stringify({ project: "w" }));
      const { api } = memoryBoard([], { failOn: "add-item #3" }, ISSUES);
      const real = { log: console.log, error: console.error };
      const out: string[] = [];
      console.log = (...a: unknown[]) => void out.push(a.join(" "));
      console.error = (...a: unknown[]) => void out.push(a.join(" "));
      try {
        expect(await boardInitMain(["--repo", REPO, "--project-root", d, "--write"], d, api)).toBe(REFUSAL_EXIT);
      } finally {
        console.log = real.log;
        console.error = real.error;
      }
      expect(out.join("\n")).toContain("#3");
      expect(JSON.parse(readFileSync(join(d, ".claude", "rungate", "config.json"), "utf8")).board).toBeUndefined();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("#2941: board-ready's refusal for an issue off the board names the command that owns membership", () => {
    const off = { number: 7, state: "OPEN", milestone: null, labels: [], blockedByOpen: 0, assignees: 0, onBoard: false, boardStatus: null } as unknown as Dependent;
    const [d] = fanoutDecisions([off], "Ready");
    if (d.move) throw new Error("an issue off the board was moved");
    expect(d.why).toContain("board-init --write");
  });

  // Round 2: board-init adds open issues only, so naming it for a closed
  // issue off the board sends the reader to a run that adds nothing, and the
  // same line comes back on the next close. The state is the reason.
  test("#2941: a closed issue off the board is refused for its state, not sent to board-init", () => {
    const closed = { number: 12, state: "CLOSED", milestone: null, labels: [], blockedByOpen: 0, assignees: 0, onBoard: false, boardStatus: null } as unknown as Dependent;
    const [d] = fanoutDecisions([closed], "Ready");
    if (d.move) throw new Error("a closed issue was moved");
    expect(d.why).toBe(whyNotReady(closed));
    expect(d.why).toBe("the issue is CLOSED");
    expect(d.why).not.toContain("board-init");
  });

  // The live reader must read every page: 248 open issues is three pages of
  // 100, and a reader that stopped at the first would add 100 and say done.
  test("#2941: the live readers follow every page and refuse a short read", async () => {
    const pages = [
      { nodes: Array.from({ length: 100 }, (_, i) => ({ number: i + 1, id: `I_${i + 1}` })), hasNextPage: true, endCursor: "c1" },
      { nodes: [{ number: 101, id: "I_101" }], hasNextPage: false, endCursor: "c2" },
    ];
    const client = {
      graphql: async (query: string, vars: Record<string, unknown>) => {
        const page = vars.c === "c1" ? pages[1] : pages[0];
        if (query.includes("issues(")) {
          return { repository: { issues: { totalCount: 101, pageInfo: { hasNextPage: page.hasNextPage, endCursor: page.endCursor }, nodes: page.nodes } } };
        }
        return {
          node: {
            items: {
              totalCount: 101,
              pageInfo: { hasNextPage: page.hasNextPage, endCursor: page.endCursor },
              nodes: page.nodes.map(n => ({ content: { id: n.id } })),
            },
          },
        };
      },
    };
    const live = liveBoardApi(client as never);
    expect((await live.openIssues(REPO)).length).toBe(101);
    expect((await live.issueItems("P")).length).toBe(101);
    const short = {
      graphql: async () => ({ repository: { issues: { totalCount: 248, pageInfo: { hasNextPage: false, endCursor: null }, nodes: pages[0].nodes } } }),
    };
    await expect(liveBoardApi(short as never).openIssues(REPO)).rejects.toThrow("248");
  });
});

// #3248: board-intake skips what the update bot opens (SC-2828), and the
// backfill must not put its Dependency Dashboard on the board by another
// route. GraphQL spells the bot as login `renovate`, typename `Bot`.
describe("#3248: board-init adds nothing the update bot opened", () => {
  const run = (api: BoardApi, write = true) => boardInit({ repo: REPO, owner: "acme", boardId: null, write, api });
  const adds = (writes: string[]) => writes.filter(w => w.startsWith("add-item"));
  const BOT = { login: "renovate", __typename: "Bot" };
  const WITH_DASHBOARD = [
    { number: 1, id: "I_1", author: { login: "jason", __typename: "User" } },
    { number: 2, id: "I_2", author: BOT },
    { number: 3, id: "I_3", author: null },
  ];

  test("#3248: the write adds every other open issue the board lacks, and not the one the update bot opened", async () => {
    const { api, writes, onBoard } = memoryBoard([], {}, WITH_DASHBOARD);
    const r = await run(api);
    expect(r.kind, "why" in r ? r.why : "").toBe("DONE");
    if (r.kind !== "DONE") return;
    expect(adds(writes)).toEqual(["add-item #1", "add-item #3"]);
    expect([...onBoard.get(r.projectId)!].sort()).toEqual(["I_1", "I_3"]);
    expect(r.changed).toContain("add the 2 open issues the board lacks: #1, #3");
  });

  test("#3248: the dry run and the write both name the update bot's issue as left off, never as a step", async () => {
    const { api } = memoryBoard([], {}, WITH_DASHBOARD);
    const preview = await run(api, false);
    if (preview.kind !== "PLANNED") throw new Error(JSON.stringify(preview));
    expect(preview.steps).toContain("add the 2 open issues the board lacks: #1, #3");
    expect(preview.steps.filter(s => s.includes("#2"))).toEqual([]);
    expect(preview.leftOff.map(i => i.number)).toEqual([2]);
    const done = await run(api);
    if (done.kind !== "DONE") throw new Error(JSON.stringify(done));
    expect(done.changed.filter(c => c.startsWith("add the"))).toEqual(preview.steps.filter(s => s.startsWith("add the")));
    expect(done.leftOff.map(i => i.number)).toEqual([2]);
  });

  // Review of this change: the Dashboard never closes, so a left-off line
  // counted as a step would keep a whole board reading as work owed forever.
  test("#3248: through the command, a board whose only gap is the update bot's issue reads as whole, and names it", async () => {
    const d = mkdtempSync(join(tmpdir(), "rg-board-init-3248-"));
    try {
      mkdirSync(join(d, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(d, ".claude", "rungate", "config.json"), JSON.stringify({ project: "w" }));
      const { api } = memoryBoard([], {}, WITH_DASHBOARD);
      const real = { log: console.log, error: console.error };
      const out: string[][] = [[], []];
      const codes: number[] = [];
      try {
        for (const [i, args] of [["--write"], []].entries()) {
          console.log = (...a: unknown[]) => void out[i].push(a.join(" "));
          console.error = console.log;
          codes.push(await boardInitMain(["--repo", REPO, "--project-root", d, ...args], d, api, async () => {}));
        }
      } finally {
        console.log = real.log;
        console.error = real.error;
      }
      expect(codes, out.flat().join("\n")).toEqual([0, 0]);
      const line = "board-init: the 1 open issue the update bot (renovate[bot]) opened stays off the board: #2";
      expect(out[0], "the write names what it left off").toContain(line);
      expect(out[1]).toContain(line);
      expect(out[1]).toContain("board-init: the board is whole; nothing to do.");
      expect(out[1].filter(l => l.startsWith("board-init: would "))).toEqual([]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  // The login alone, or the account type alone, is the wrong fix: a user may
  // be named `renovate`, and other bots open real work.
  test("#3248: a user named renovate, and another bot, are added like anyone else", async () => {
    const lookalikes = [
      { number: 4, id: "I_4", author: { login: "renovate", __typename: "User" } },
      { number: 5, id: "I_5", author: { login: "dependabot", __typename: "Bot" } },
    ];
    const { api, writes } = memoryBoard([], {}, lookalikes);
    const r = await run(api);
    expect(r.kind, "why" in r ? r.why : "").toBe("DONE");
    expect(adds(writes)).toEqual(["add-item #4", "add-item #5"]);
  });

  // The fake answers with an author only when the query asks for one, so a
  // live reader that stops asking reads every issue as authorless and this
  // goes red, where a fake that always answered would stay green.
  test("#3248: the live reader asks for each issue's author and hands it on", async () => {
    const client = {
      graphql: async (query: string) => {
        const asks = /author\s*\{[^}]*\blogin\b[^}]*__typename[^}]*\}|author\s*\{[^}]*__typename[^}]*\blogin\b[^}]*\}/.test(query);
        const nodes = WITH_DASHBOARD.map(({ number, id, author }) => (asks ? { number, id, author } : { number, id }));
        return { repository: { issues: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } };
      },
    };
    const read = await liveBoardApi(client as never).openIssues(REPO);
    expect(read.map(i => i.author)).toEqual([WITH_DASHBOARD[0].author, BOT, null]);
  });
});

describe("SC-2789: what cannot be created or read is UNMEASURED, and no config follows", () => {
  test("SC-2789: board.id naming no project this token can read is refused, and nothing is created", async () => {
    const { api, writes } = memoryBoard();
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: "PVT_gone", write: true, api });
    expect(r.kind).toBe("UNMEASURED");
    expect("why" in r && r.why).toContain("PVT_gone");
    expect(writes).toEqual([]);
  });

  test("SC-2789: a write GitHub refuses stops the run, naming the step", async () => {
    const { api } = memoryBoard([], { failOn: "delete-workflow" });
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api });
    expect(r.kind).toBe("UNMEASURED");
    expect("why" in r && r.why).toContain("Item closed");
  });

  test("SC-2789: a write that is accepted and does not stick is caught by the re-read", async () => {
    const { api } = memoryBoard([], { ignoreOptions: true });
    const waits: number[] = [];
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api, sleep: async ms => void waits.push(ms) });
    expect(r.kind).toBe("UNMEASURED");
    expect("why" in r && r.why).toContain("Backlog");
    // Refused only after every wait the read-back allows (review of #3255).
    expect(waits).toEqual([...READ_BACK_WAITS_MS]);
  });

  test("#3202: structural writes a project lists only after a slow read-back are waited for, and the run is DONE", async () => {
    // Review of #3255: the read after the board writes lags as the item read does.
    const mine = freshProject("MINE", "Our own board");
    const { api, writes } = memoryBoard([mine], { lagProjectReads: 2 });
    const waits: number[] = [];
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: "MINE", write: true, api, sleep: async ms => void waits.push(ms) });
    expect(r.kind, "why" in r ? r.why : "").toBe("DONE");
    expect(writes.some(w => w.startsWith("create-field Criteria"))).toBe(true);
    expect(waits).toEqual(READ_BACK_WAITS_MS.slice(0, 2));
  });

  test("#3202: a project just created that GitHub lists late is waited for, and the run is DONE", async () => {
    const { api } = memoryBoard([], { lagProjectReads: 1 });
    const waits: number[] = [];
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: null, write: true, api, sleep: async ms => void waits.push(ms) });
    expect(r.kind, "why" in r ? r.why : "").toBe("DONE");
    expect(waits).toEqual(READ_BACK_WAITS_MS.slice(0, 1));
  });

  test("SC-2789: a Criteria field that exists and is not text is refused, not replaced", async () => {
    const odd = freshProject("ODD", "x");
    odd.linkedRepositories = [REPO];
    odd.fields.push({ id: "ODD-criteria", name: "Criteria", dataType: "NUMBER" });
    const { api, writes } = memoryBoard([odd]);
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: "ODD", write: true, api });
    expect(r.kind).toBe("UNMEASURED");
    expect("why" in r && r.why).toContain("NUMBER");
    expect(writes).toEqual([]);
  });

  test("SC-2789: the automations turned off are the two that write lanes board-flow owns, and the one that adds items outside board-intake (#3280)", () => {
    expect([...AUTOMATIONS_OFF]).toEqual(["Item closed", "Pull request linked to issue", "Auto-add to project"]);
  });

  // #3280: Auto-add's filter has no `author:` qualifier, so it cannot exclude
  // the update bot and fires on every Renovate rewrite of the Dependency
  // Dashboard. Removing the name from AUTOMATIONS_OFF leaves the adopted
  // board with the automation on and this goes red.
  test("#3280: an adopted board with Auto-add enabled gets a turn-off step for it, and a disabled one is left alone", async () => {
    const enabled = freshProject("ADOPT", "Our own board");
    enabled.linkedRepositories = [REPO];
    enabled.workflows.push({ id: "ADOPT-wf-autoadd", name: "Auto-add to project", enabled: true });
    const off = freshProject("DORMANT", "Another board");
    off.linkedRepositories = [REPO];
    off.workflows.push({ id: "DORMANT-wf-autoadd", name: "Auto-add to project", enabled: false });

    const on = memoryBoard([enabled]);
    const preview = await boardInit({ repo: REPO, owner: "acme", boardId: "ADOPT", write: false, api: on.api });
    expect(preview.kind).toBe("PLANNED");
    expect("steps" in preview && preview.steps).toContainEqual(expect.stringContaining('turn off the built-in automation "Auto-add to project"'));
    const r = await boardInit({ repo: REPO, owner: "acme", boardId: "ADOPT", write: true, api: on.api });
    expect(r.kind, "why" in r ? r.why : "").toBe("DONE");
    expect(on.projects.get("ADOPT")!.workflows.map(w => w.name)).not.toContain("Auto-add to project");

    const dormant = memoryBoard([off]);
    const r2 = await boardInit({ repo: REPO, owner: "acme", boardId: "DORMANT", write: true, api: dormant.api });
    expect(r2.kind, "why" in r2 ? r2.why : "").toBe("DONE");
    expect(dormant.writes.some(w => w.startsWith("delete-workflow") && w.includes("DORMANT-wf-autoadd"))).toBe(false);
  });
});

describe("SC-2789: board.id and board.fields are written into the config, and nothing else moves", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  const project = (config: unknown) => {
    const d = mkdtempSync(join(tmpdir(), "board-init-config-"));
    made.push(d);
    mkdirSync(join(d, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(d, ".claude", "rungate", "config.json"), JSON.stringify(config, null, 2) + "\n");
    return d;
  };
  const read = (d: string) => JSON.parse(readFileSync(join(d, ".claude", "rungate", "config.json"), "utf8"));

  test("SC-2789: the ids land under board, beside every key already there", () => {
    const d = project({ project: "w", board: { expediteLabel: "now", fields: { Priority: "F_p" } } });
    const r = writeBoardConfig(d, { id: "PVT_1", fields: { Status: "F_s", Criteria: "F_c" } });
    expect(r.changed).toBe(true);
    expect(read(d)).toEqual({ project: "w", board: { expediteLabel: "now", id: "PVT_1", fields: { Priority: "F_p", Status: "F_s", Criteria: "F_c" } } });
  });

  test("SC-2789: writing the same ids again leaves the file byte-identical", () => {
    const d = project({ project: "w", board: { id: "PVT_1", fields: { Status: "F_s", Criteria: "F_c" } } });
    const before = readFileSync(join(d, ".claude", "rungate", "config.json"), "utf8");
    const r = writeBoardConfig(d, { id: "PVT_1", fields: { Status: "F_s", Criteria: "F_c" } });
    expect(r.changed).toBe(false);
    expect(readFileSync(join(d, ".claude", "rungate", "config.json"), "utf8")).toBe(before);
  });

  test("SC-2789: no config at all is refused; board-init writes into a scaffolded project only", () => {
    const d = mkdtempSync(join(tmpdir(), "board-init-noconfig-"));
    made.push(d);
    expect(() => writeBoardConfig(d, { id: "PVT_1", fields: { Status: "F_s", Criteria: "F_c" } })).toThrow("scaffold");
  });

  test("SC-2789: the command writes the ids only after a whole board, and a second run leaves the file alone", async () => {
    const d = project({ project: "w", board: { expediteLabel: "now" } });
    const { api, writes } = memoryBoard();
    const out: string[] = [];
    const real = { log: console.log, error: console.error };
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      // A dry run changes neither the board nor the file.
      expect(await boardInitMain(["--repo", REPO, "--project-root", d], d, api)).toBe(0);
      expect(writes).toEqual([]);
      expect(read(d).board).toEqual({ expediteLabel: "now" });

      expect(await boardInitMain(["--repo", REPO, "--project-root", d, "--write"], d, api)).toBe(0);
      const written = read(d).board;
      expect(written.expediteLabel).toBe("now");
      expect(typeof written.id).toBe("string");
      expect(Object.keys(written.fields).sort()).toEqual(["Criteria", "Status"]);

      const file = readFileSync(join(d, ".claude", "rungate", "config.json"), "utf8");
      const before = writes.length;
      expect(await boardInitMain(["--repo", REPO, "--project-root", d, "--write"], d, api)).toBe(0);
      expect(writes.length).toBe(before);
      expect(readFileSync(join(d, ".claude", "rungate", "config.json"), "utf8")).toBe(file);
      expect(out.join("\n")).toContain("already names this board");
    } finally {
      console.log = real.log;
      console.error = real.error;
    }
  });

  test("SC-2789: a refused board leaves the config untouched, and an unscaffolded project is refused first", async () => {
    const d = project({ project: "w" });
    const { api } = memoryBoard([], { failOn: "create-view" });
    const errs: string[] = [];
    const real = { log: console.log, error: console.error };
    console.log = () => {};
    console.error = (...a: unknown[]) => void errs.push(a.join(" "));
    try {
      expect(await boardInitMain(["--repo", REPO, "--project-root", d, "--write"], d, api)).toBe(REFUSAL_EXIT);
      expect(read(d)).toEqual({ project: "w" });
      const bare = mkdtempSync(join(tmpdir(), "board-init-bare-"));
      made.push(bare);
      expect(await boardInitMain(["--repo", REPO, "--project-root", bare, "--write"], bare, api)).toBe(REFUSAL_EXIT);
      expect(errs.join("\n")).toContain("rungate scaffold first");
    } finally {
      console.log = real.log;
      console.error = real.error;
    }
  });

  // #2514, from #2513's fourth review round: writeBoardConfig refuses a
  // hand-edited `board` that is not a block, and that refusal escaped main()
  // as a throw after the board was already whole on GitHub.
  test("#2514: a config board-init will not write into is refused as UNMEASURED, never thrown", async () => {
    const d = project({ project: "w", board: "hand-edited" });
    const { api } = memoryBoard();
    const errs: string[] = [];
    const real = { log: console.log, error: console.error };
    console.log = () => {};
    console.error = (...a: unknown[]) => void errs.push(a.join(" "));
    let code: number | undefined;
    try {
      code = await boardInitMain(["--repo", REPO, "--project-root", d, "--write"], d, api);
    } finally {
      console.log = real.log;
      console.error = real.error;
    }
    expect(code).toBe(REFUSAL_EXIT);
    const said = errs.join("\n");
    expect(said).toContain("board-init: UNMEASURED");
    expect(said).toContain("board is not a block");
    expect(said).toContain("Nothing was written to config.");
    expect(read(d)).toEqual({ project: "w", board: "hand-edited" });
  });

  test("SC-2845: a board.id that is not a string is refused, never overwritten by a second board", async () => {
    const d = project({ project: "w", board: { id: 42 } });
    const { api } = memoryBoard();
    const errs: string[] = [];
    const real = { log: console.log, error: console.error };
    console.log = () => {};
    console.error = (...a: unknown[]) => void errs.push(a.join(" "));
    let code: number | undefined;
    try {
      code = await boardInitMain(["--repo", REPO, "--project-root", d, "--write"], d, api);
    } finally {
      console.log = real.log;
      console.error = real.error;
    }
    expect(code).toBe(REFUSAL_EXIT);
    expect(errs.join("\n")).toContain("board.id cannot be read");
    expect(read(d)).toEqual({ project: "w", board: { id: 42 } });
  });

  test("SC-2789: it is a rungate command, and the script it runs ships", () => {
    expect(CLI_COMMANDS["board-init"]?.script).toBe("scripts/board-init.ts");
    const files = (JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { files: string[] }).files;
    expect(files).toContain("scripts/board-init.ts");
  });
});

// ADR-047. What `rungate scaffold --board new|<id> --hold-labels` runs: the board, the config keys and the labels.
describe("SC-2845: scaffold --board and --hold-labels make the board, the keys and the labels through board-init", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  const tree = () => {
    const d = mkdtempSync(join(tmpdir(), "board-init-2845-"));
    made.push(d);
    mkdirSync(join(d, ".claude", "rungate"), { recursive: true });
    mkdirSync(join(d, "specs"), { recursive: true });
    writeFileSync(join(d, ".claude", "rungate", "config.json"), JSON.stringify({ project: "w" }, null, 2) + "\n");
    writeFileSync(join(d, "specs", "PLAN.md"), "---\ndoc-type: spec\nboard:\n  scope: active\n  prefix: Engine\n---\n# Plan\n");
    return d;
  };
  const file = (d: string) => join(d, ".claude", "rungate", "config.json");
  const boardOf = (d: string) => JSON.parse(readFileSync(file(d), "utf8")).board;
  /** A repository's labels in memory; `creates` is every label made, in order. */
  const labelApi = (existing: string[] = []): { api: LabelApi; creates: string[] } => {
    const have = new Set(existing.map(n => n.toLowerCase()));
    const creates: string[] = [];
    return {
      creates,
      api: {
        hasLabel: async (_repo, name) => have.has(name.toLowerCase()),
        createLabel: async (_repo, label) => {
          creates.push(label.name);
          have.add(label.name.toLowerCase());
        },
      },
    };
  };
  const run = async (d: string, args: string[], api: BoardApi, labels: LabelApi): Promise<{ code: number; out: string }> => {
    const out: string[] = [];
    const real = { log: console.log, error: console.error };
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = console.log;
    try {
      const code = await boardInitMain(["--repo", REPO, "--project-root", d, ...args], d, api, async () => {}, labels);
      return { code, out: out.join("\n") };
    } finally {
      console.log = real.log;
      console.error = real.error;
    }
  };

  test("#5129: under --keys-and-labels (what `scaffold --fix` runs, and grants right after) a new board prints no 'not yet a writer' line", async () => {
    const d = tree();
    const { api } = memoryBoard();
    const { api: labels } = labelApi();
    const r = await run(d, ["--write", "--keys-and-labels"], api, labels);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("created the project");
    expect(r.out).not.toContain("lane account");
  });

  test("SC-2845: --board new writes the default hold labels and the four keys, and creates every label", async () => {
    const d = tree();
    const { api } = memoryBoard();
    const { api: labels, creates } = labelApi();
    const r = await run(d, ["--write", "--keys-and-labels"], api, labels);
    expect(r.code, r.out).toBe(0);
    const b = boardOf(d);
    expect(b.holdLabels).toEqual(["helm-hold", "ready-for-human", "needs-info", "needs-run"]);
    expect(b.engineSpec).toBe("specs/PLAN.md");
    expect(b.milestonePrefix).toBe("Engine");
    expect(b.expediteLabel).toBe("work-this-next");
    expect(b.queueLabel).toBe("engine");
    expect(typeof b.id).toBe("string");
    expect([...creates].sort()).toEqual(["ai-review-override", "engine", "from-consumer", "helm-hold", "needs-criterion", "needs-info", "needs-run", "ready-for-human", "work-this-next"]);
  });

  test("SC-2845: a second run creates nothing and leaves the config byte-identical", async () => {
    const d = tree();
    const { api, writes } = memoryBoard();
    const { api: labels, creates } = labelApi();
    expect((await run(d, ["--write", "--keys-and-labels"], api, labels)).code).toBe(0);
    const before = readFileSync(file(d), "utf8");
    const made1 = creates.length;
    const w = writes.length;
    const r = await run(d, ["--write", "--keys-and-labels"], api, labels);
    expect(r.code, r.out).toBe(0);
    expect(creates.length).toBe(made1);
    expect(writes.length).toBe(w);
    expect(readFileSync(file(d), "utf8")).toBe(before);
  });

  test("SC-2845: --hold-labels replaces the list, and a key already set is kept", async () => {
    const d = tree();
    writeFileSync(file(d), JSON.stringify({ project: "w", board: { queueLabel: "queue", expediteLabel: "now" } }, null, 2) + "\n");
    const { api } = memoryBoard();
    const { api: labels, creates } = labelApi();
    const r = await run(d, ["--write", "--keys-and-labels", "--hold-labels=stop,wait"], api, labels);
    expect(r.code, r.out).toBe(0);
    const b = boardOf(d);
    expect(b.holdLabels).toEqual(["stop", "wait"]);
    expect(b.queueLabel).toBe("queue");
    expect(b.expediteLabel).toBe("now");
    expect(creates).toContain("stop");
    expect(creates).toContain("queue");
    expect(creates).not.toContain("engine");
  });

  test("SC-2845: without --write it names what it would do and changes neither config nor repository", async () => {
    const d = tree();
    const before = readFileSync(file(d), "utf8");
    const { api, writes } = memoryBoard();
    const { api: labels, creates } = labelApi();
    const r = await run(d, ["--keys-and-labels"], api, labels);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("would set board.holdLabels");
    expect(r.out).toContain("would create the label engine");
    expect(creates).toEqual([]);
    expect(writes).toEqual([]);
    expect(readFileSync(file(d), "utf8")).toBe(before);
  });

  test("SC-2845: queueLabelFor reads the queue label from the committed config this wrote", async () => {
    const d = tree();
    const { api } = memoryBoard();
    expect((await run(d, ["--write", "--keys-and-labels"], api, labelApi().api)).code).toBe(0);
    expect(queueLabelFor(() => queueLabelIn(loadRungateConfig(d)))).toBe("engine");
  });

  test("SC-2845: --board <id> naming a project other than board.id is refused, and nothing is written", async () => {
    const d = tree();
    writeBoardConfig(d, { id: "PVT_one", fields: {} } as never);
    const before = readFileSync(file(d), "utf8");
    const { api: labels, creates } = labelApi();
    const r = await run(d, ["--write", "--keys-and-labels", "--board", "PVT_two"], memoryBoard().api, labels);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.out).toContain("will not replace a board that is set");
    expect(creates).toEqual([]);
    expect(readFileSync(file(d), "utf8")).toBe(before);
  });

  test("SC-2845: parseBoardFlags reads --board and --hold-labels, and says which arguments are values", () => {
    expect(parseBoardFlags(["p", "--board", "new"], { audit: false })).toEqual({ kind: "on", board: "new", holdLabels: null, valueAts: [2] });
    expect(parseBoardFlags(["p", "--board=PVT_1", "--hold-labels=a, b"], { audit: false })).toEqual({ kind: "on", board: "PVT_1", holdLabels: ["a", "b"], valueAts: [] });
    expect(parseBoardFlags(["--hold-labels", "a,b", "p"], { audit: false }).kind).toBe("refused");
    expect(parseBoardFlags(["--hold-labels", "."], { audit: false }).kind).toBe("refused");
    // A bare word that is no existing path is a label somebody meant: refused, never dropped.
    expect(parseBoardFlags(["--hold-labels", "hold"], { audit: false }).kind).toBe("refused");
    // A bare comma is no label, as `--hold-labels=,` is none.
    expect(parseBoardFlags(["--hold-labels", ","], { audit: false }).kind).toBe("refused");
    expect(parseBoardFlags(["--hold-labels"], { audit: false }).kind).toBe("refused");
    // A bare path after --hold-labels is the project path, not a value.
    expect(parseBoardFlags(["--hold-labels", "."], { audit: false }).kind).toBe("refused");
    // A bare word that is no existing path is a label somebody meant: refused, never dropped.
    expect(parseBoardFlags(["--hold-labels", "hold"], { audit: false }).kind).toBe("refused");
    expect(parseBoardFlags(["p", "--board"], { audit: false }).kind).toBe("refused");
    expect(parseBoardFlags(["p", "--hold-labels="], { audit: false }).kind).toBe("refused");
    expect(parseBoardFlags(["p"], { audit: false })).toEqual({ kind: "off" });
    // --setup alone makes the board in a fix and only reads in an audit (#3900).
    expect(parseBoardFlags(["p", "--setup"], { audit: false }).kind).toBe("on");
    expect(parseBoardFlags(["p", "--setup"], { audit: true })).toEqual({ kind: "off" });
  });
});

describe("#5129: a write that created the project names the lane account's grant", () => {
  const runMain = async (config: Record<string, unknown>, projects: ProjectReading[], extra: string[] = []) => {
    const d = mkdtempSync(join(tmpdir(), "rg-board-init-5129-"));
    try {
      mkdirSync(join(d, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(d, ".claude", "rungate", "config.json"), JSON.stringify({ project: "w", ...config }));
      const { api } = memoryBoard(projects, {}, ISSUES);
      const real = { log: console.log, error: console.error };
      const out: string[] = [];
      console.log = (...a: unknown[]) => void out.push(a.join(" "));
      console.error = (...a: unknown[]) => void out.push(a.join(" "));
      let code: number;
      try {
        code = await boardInitMain(["--repo", REPO, "--project-root", d, "--write", ...extra], d, api, async () => {});
      } finally {
        console.log = real.log;
        console.error = real.error;
      }
      expect(code, out.join("\n")).toBe(0);
      return out;
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  };

  test("a new board: the output ends with the lane login, the grant command, and why board-init cannot check it", async () => {
    const out = await runMain({ board: { pipelineAccount: "lane-bot" } }, []);
    const last = out[out.length - 1]!;
    expect(last).toContain("lane-bot");
    expect(last).toContain("scaffold . --bot lane-bot --fix");
    expect(last).toContain("GitHub offers no read of a board's writers");
  });

  test("#5150: with no board.pipelineAccount no lane account is named: UNMEASURED naming the key, never a fleet login", async () => {
    const out = await runMain({}, []);
    const last = out[out.length - 1]!;
    expect(last).toContain("UNMEASURED");
    expect(last).toContain("board.pipelineAccount is not set");
    expect(last).not.toContain("rungate-bot");
    expect(last).not.toContain("is the lane account");
  });

  test("a corrupt board.pipelineAccount is not read as missing: no account is named", async () => {
    const out = await runMain({ board: { pipelineAccount: 42 } }, []);
    const last = out[out.length - 1]!;
    expect(last).toContain("UNMEASURED");
    expect(last).toContain("board.pipelineAccount");
    expect(last).not.toContain("rungate-bot");
  });

  test("a run that adopts an existing board prints no such line", async () => {
    const mine = freshProject("MINE", "Our own board");
    mine.linkedRepositories = [REPO];
    const out = await runMain({}, [mine], ["--board", "MINE"]);
    expect(out.join("\n")).not.toContain("--bot");
    expect(out.join("\n")).not.toContain("lane account");
  });
});
