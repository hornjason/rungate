/**
 * #3485: the code that files an issue puts it on the board.
 *
 * `plan-issues --decompose` and `criterion-successor` run under a token whose
 * issues fire no `board-intake.yml` run. A text census of workflow steps
 * (test/filing-workflows-board-membership.test.ts) cannot see a filer that is
 * a script, or a flag in a variable. Here each producer is run against a
 * stubbed tracker and a stubbed board, and the add call is observed.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { boardProjectFor, liveBoardMembership, putOnBoard, type BoardMembershipApi } from "../lib/board-membership";
import { successorTitle } from "../lib/criterion-successor";
import { main as successorMain, type SuccessorGitHub } from "../scripts/criterion-successor";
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
  "",
  "### Phase placement",
  "",
  "| Placement | Criteria |",
  "|---|---|",
  "| **Phase 1** | TST-1 |",
  "",
].join("\n");
const MILESTONES = [{ number: 11, title: "Fixture Phase 1 — the first" }];
const ONE = successorTitle("TST-1", "the first thing a consumer can observe is true");
const ADR = [
  "# ADR-997: a fixture decision",
  "",
  "## Decomposition",
  "",
  "| Criterion | Outcome | Files | Milestone | Blocked by |",
  "|---|---|---|---|---|",
  `| TST-1 | ${ONE} | lib/a.ts | — | — |`,
  "",
].join("\n");

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const tree = () => {
  const root = mkdtempSync(join(tmpdir(), "rg-board-membership-3485-"));
  made.push(root);
  mkdirSync(join(root, "specs"), { recursive: true });
  writeFileSync(join(root, "specs", "FIX.md"), SPEC);
  mkdirSync(join(root, "docs", "adr"), { recursive: true });
  writeFileSync(join(root, "docs", "adr", "ADR-997-fixture.md"), ADR);
  return root;
};

/** A board that records every card it was asked to make; `refuse` makes it give none. */
const board = (opts: { refuse?: boolean } = {}) => {
  const added: { project: string; content: string }[] = [];
  const api: BoardMembershipApi = {
    sleep: async () => {},
    nodeId: async (_repo, n) => `node-${n}`,
    addItem: async (project, content) => {
      if (opts.refuse) return null;
      added.push({ project, content });
      return `item-${content}`;
    },
  };
  return { api, added };
};

const quiet = async (f: () => Promise<number>) => {
  const out: string[] = [];
  const [log, err, warn] = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = (...a: unknown[]) => void out.push(a.join(" "));
  try {
    return { code: await f(), out: out.join("\n") };
  } finally {
    [console.log, console.error, console.warn] = [log, err, warn];
  }
};

const successorApi = (created: number[]): SuccessorGitHub => ({
  specOnDefaultBranch: async () => SPEC,
  issue: async (_r, n) => ({ number: n, state: "CLOSED", title: "the carrier", body: "## Criteria this serves\n\nTST-1", authorAssociation: "OWNER", authorIsBot: false }),
  openIssues: async () => [],
  milestones: async () => MILESTONES,
  closedIssues: async () => [],
  createIssue: async () => {
    created.push(200 + created.length);
    return created[created.length - 1]!;
  },
});

const decomposeApi = (created: number[]): DecomposeGitHub => ({
  openTitles: async () => new Map(),
  closedTitles: async () => new Map(),
  milestones: async () => new Set(MILESTONES.map(m => m.title)),
  issueStates: async () => new Map(),
  create: async () => {
    created.push(300 + created.length);
    return created[created.length - 1]!;
  },
  addBlockedBy: async () => {},
  blockedBy: async () => [],
});

describe("#3485: putOnBoard", () => {
  test("adds each issue, and a board that gives no item leaves it named as NOT on the board after three tries", async () => {
    const ok = board();
    const r = await putOnBoard({ repo: "o/n", numbers: [1, 2], projectId: "P", api: ok.api });
    expect(r.added).toEqual([1, 2]);
    expect(ok.added.map(a => a.content)).toEqual(["node-1", "node-2"]);
    const no = board({ refuse: true });
    let tries = 0;
    const counting: BoardMembershipApi = { ...no.api, addItem: async (p, c) => (tries++, no.api.addItem(p, c)) };
    const bad = await putOnBoard({ repo: "o/n", numbers: [7], projectId: "P", api: counting, sleep: async () => {} });
    expect(bad.failed.map(f => f.number)).toEqual([7]);
    expect(tries).toBe(3);
  });

  test("a board id that throws is a failure row per issue, and an earlier cause survives a later null", async () => {
    const b = board();
    const r = await putOnBoard({
      repo: "o/n",
      numbers: [4, 5],
      projectId: () => {
        throw new Error("config is malformed");
      },
      api: b.api,
    });
    expect(r.failed.map(f => f.number)).toEqual([4, 5]);
    expect(r.failed[0]!.why).toContain("config is malformed");
    let n = 0;
    const flaky: BoardMembershipApi = {
      nodeId: async () => "node",
      addItem: async () => {
        if (n++ === 0) throw new Error("missing project scope");
        return null;
      },
    };
    const f = await putOnBoard({ repo: "o/n", numbers: [9], projectId: "P", api: flaky, sleep: async () => {} });
    expect(f.failed[0]!.why).toContain("missing project scope");
  });

  test("no board is UNMEASURED and says which issues went on none; no issues is silence", async () => {
    const b = board();
    const r = await putOnBoard({ repo: "o/n", numbers: [4, 5], projectId: null, api: b.api });
    expect(r.unmeasured).toContain("#4, #5");
    expect(b.added).toEqual([]);
    expect((await putOnBoard({ repo: "o/n", numbers: [], projectId: null, api: b.api })).unmeasured).toBeNull();
  });
});

describe("#3485: criterion-successor --write adds each successor it files", () => {
  const env = { GITHUB_TOKEN: "t", RUNGATE_PROJECT_ID: "PVT_board" };
  test("the filed successor reaches the board, in the board named by RUNGATE_PROJECT_ID", async () => {
    const created: number[] = [];
    const b = board();
    const r = await quiet(() => successorMain(["--issue", "5", "--repo", "o/n", "--write"], tree(), successorApi(created), env, () => new Map(), b.api));
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([200]);
    expect(b.added).toEqual([{ project: "PVT_board", content: "node-200" }]);
  }, 30_000);

  test("a board that takes nothing makes the run exit non-zero, naming the issue", async () => {
    const r = await quiet(() => successorMain(["--issue", "5", "--repo", "o/n", "--write"], tree(), successorApi([]), env, () => new Map(), board({ refuse: true }).api));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("#200 is NOT on the board");
  }, 30_000);

  test("without --write nothing is filed and the board is not touched", async () => {
    const b = board();
    const r = await quiet(() => successorMain(["--issue", "5", "--repo", "o/n"], tree(), successorApi([]), env, () => new Map(), b.api));
    expect(r.code, r.out).toBe(0);
    expect(b.added).toEqual([]);
  }, 30_000);
});

describe("#3485: plan-issues --decompose --write adds each issue it creates", () => {
  const saved = process.env.RUNGATE_PROJECT_ID;
  afterEach(() => {
    if (saved === undefined) delete process.env.RUNGATE_PROJECT_ID;
    else process.env.RUNGATE_PROJECT_ID = saved;
  });
  const decompose = (root: string, created: number[], b: BoardMembershipApi, extra: string[] = ["--write"]) =>
    quiet(() =>
      planIssuesMain(["--decompose", "docs/adr/ADR-997-fixture.md", "--repo", "o/n", "--project-root", root, ...extra], undefined as never, decomposeApi(created), undefined as never, undefined as never, b),
    );

  test("the created issue reaches the board", async () => {
    process.env.RUNGATE_PROJECT_ID = "PVT_board";
    const created: number[] = [];
    const b = board();
    const r = await decompose(tree(), created, b.api);
    expect(r.code, r.out).toBe(0);
    expect(created).toEqual([300]);
    expect(b.added).toEqual([{ project: "PVT_board", content: "node-300" }]);
  });

  test("a board that takes nothing makes the run refuse, naming the issue", async () => {
    process.env.RUNGATE_PROJECT_ID = "PVT_board";
    const r = await decompose(tree(), [], board({ refuse: true }).api);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("#300 is NOT on the board");
  });

  test("a re-run retries the board add for an issue that already exists", async () => {
    process.env.RUNGATE_PROJECT_ID = "PVT_board";
    let title = "";
    const first = decomposeApi([]);
    const recording = { ...first, create: async (r: string, i: Parameters<DecomposeGitHub["create"]>[1]) => ((title = i.title), first.create(r, i)) };
    const refused = await quiet(() =>
      planIssuesMain(["--decompose", "docs/adr/ADR-997-fixture.md", "--repo", "o/n", "--project-root", tree(), "--write"], undefined as never, recording, undefined as never, undefined as never, board({ refuse: true }).api),
    );
    expect(refused.code).not.toBe(0);
    const again = { ...decomposeApi([]), openTitles: async () => new Map([[title, 300]]) };
    const b = board();
    const r = await quiet(() =>
      planIssuesMain(["--decompose", "docs/adr/ADR-997-fixture.md", "--repo", "o/n", "--project-root", tree(), "--write"], undefined as never, again, undefined as never, undefined as never, b.api),
    );
    expect(r.code, r.out).toBe(0);
    expect(b.added).toEqual([{ project: "PVT_board", content: "node-300" }]);
  });

  test("without --write nothing is created and the board is not touched", async () => {
    process.env.RUNGATE_PROJECT_ID = "PVT_board";
    const b = board();
    const r = await decompose(tree(), [], b.api, []);
    expect(r.code, r.out).toBe(0);
    expect(b.added).toEqual([]);
  });
});

describe("#3485: the live board API, through a stub gh on PATH", () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
  });
  /** A `gh` that prints the token it was run with, or fails when told to. */
  const stubGh = (fail: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), "rg-board-membership-gh-"));
    made.push(dir);
    const gh = join(dir, "gh");
    writeFileSync(gh, fail ? '#!/bin/sh\necho "missing project scope" >&2\nexit 1\n' : '#!/bin/sh\necho "item-with-${GH_TOKEN:-none}"\n');
    chmodSync(gh, 0o755);
    process.env.PATH = `${dir}:${savedPath}`;
  };

  test("the card is added under RUNGATE_PROJECT_TOKEN, not the job's own token", async () => {
    stubGh(false);
    const item = await liveBoardMembership({ RUNGATE_PROJECT_TOKEN: "board-pat" }).addItem("P", "C");
    expect(item).toBe("item-with-board-pat");
  });

  test("with no board token the ambient credential is left in place", async () => {
    stubGh(false);
    const saved = process.env.GH_TOKEN;
    process.env.GH_TOKEN = "ambient";
    try {
      expect(await liveBoardMembership({}).addItem("P", "C")).toBe("item-with-ambient");
    } finally {
      if (saved === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = saved;
    }
  });

  test("a refusal from GitHub reaches the report as its cause", async () => {
    stubGh(true);
    const r = await putOnBoard({ repo: "o/n", numbers: [9], projectId: "P", api: { nodeId: async () => "n", addItem: liveBoardMembership({}).addItem, sleep: async () => {} } });
    expect(r.failed[0]!.why).toContain("missing project scope");
  });

  describe("boardProjectFor reads the board id three ways (#3515)", () => {
    const withConfig = (config: unknown) => {
      const root = tree();
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(join(root, ".claude", "rungate.json"), JSON.stringify(config));
      return root;
    };
    test("present: the id; absent: null", () => {
      expect(boardProjectFor(withConfig({ board: { id: " PVT_x " } }), {})).toBe("PVT_x");
      expect(boardProjectFor(withConfig({}), {})).toBeNull();
    });
    test("a non-string, blank or non-object board.id throws instead of reading as no board", () => {
      for (const config of [{ board: { id: 12345 } }, { board: { id: "  " } }, { board: [] }]) {
        expect(() => boardProjectFor(withConfig(config), {})).toThrow();
      }
    });
    test("through putOnBoard an unreadable id is a failure row for every issue, not UNMEASURED", async () => {
      const root = withConfig({ board: { id: 12345 } });
      const r = await putOnBoard({ repo: "o/n", numbers: [1, 2], projectId: () => boardProjectFor(root, {}), api: board().api });
      expect(r.unmeasured).toBeNull();
      expect(r.failed.map(f => f.number)).toEqual([1, 2]);
    });
  });
});
