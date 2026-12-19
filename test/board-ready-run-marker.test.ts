/**
 * #4867: `rungate board-ready --write` leaves the run marker `board-hold.yml` and
 * `board-flow.yml` leave, after each lane write it makes. Its writes are signed by
 * the board credential (`rungate-bot`), and the hand-edit reading
 * (`lib/hand-edits.ts`) counts such a write as a hand edit unless a marker from the
 * workflow's own `GITHUB_TOKEN` accounts for it. Serves SC-2625 (does not complete
 * it: the intake, filing, worker-label and edge routes still read SHORT).
 *
 * Each case runs `scripts/board-ready.ts` end to end against the loopback GitHub in
 * `test/helpers/fake-github.ts`, behind a small front that records each comment POST
 * and passes every other request through, so the writes and the marker posts all
 * execute and reach no network.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readBoardInputs } from "../lib/config-readers";
import { boardWritesOf, handEditVerdict, holdRunMarker } from "../lib/hand-edits";
import { buildBoardReadyWorkflow } from "../lib/scaffold/board-ready-workflow";
import { startFakeGitHub, type FakeGitHub, type FakePlan } from "./helpers/fake-github";

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "board-ready.ts");
const PROJECT = "PVT_fixture";
const FIELD = "PVTSSF_status";
const FAMILY = readBoardInputs(ROOT).milestonePrefix;
if (FAMILY === null) throw new Error("board.milestonePrefix is unset in this repository's config");
const FOCUS = `${FAMILY} Phase 6`;

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const plan = (over: Partial<FakePlan>): FakePlan => ({
  projectId: PROJECT,
  statusFieldId: FIELD,
  options: { Ready: "OPT_ready", Backlog: "OPT_backlog", "In progress": "OPT_wip" },
  items: [],
  openIssues: [],
  delivered: 20,
  ...over,
});

/** One promotable card, #101. */
const PROMOTE = plan({
  items: [{ itemId: "PVTI_a", number: 101, status: "Backlog", blockedBy: 0, assignees: 0, milestone: FOCUS }],
  openIssues: [101],
});
const PROMOTE_ARGS = ["--top-up", "--write"];
/** One blocked incumbent of Ready, #202: demoted to Backlog (BR-75's board). */
const DEMOTE = plan({
  items: [{ itemId: "PVTI_b", number: 202, status: "Ready", blockedBy: 2, assignees: 0 }],
  openIssues: [],
});
const DEMOTE_ARGS = ["--closed-issue", "9", "--write"];

interface Posted {
  path: string;
  auth: string | null;
  body: string;
}

interface Opts {
  args: string[];
  env?: Record<string, string>;
  /** Answer every comment POST with this status. */
  commentStatus?: number;
  /** A tree whose config names no `board.pipelineAccount`. */
  noPipelineAccount?: boolean;
}

async function run(board: FakePlan, o: Opts) {
  const fake: FakeGitHub = startFakeGitHub(board);
  const posted: Posted[] = [];
  const front = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname.endsWith("/comments")) {
        const b = (await req.json()) as { body: string };
        posted.push({ path: url.pathname, auth: req.headers.get("authorization"), body: b.body });
        return Response.json({}, { status: o.commentStatus ?? 201 });
      }
      return fetch(`${fake.url}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
        body: req.method === "GET" ? undefined : await req.text(),
      });
    },
  });
  const args = [...o.args];
  if (o.noPipelineAccount) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "board-ready-marker-")));
    made.push(root);
    const config = JSON.parse(readFileSync(join(ROOT, ".claude", "rungate", "config.json"), "utf-8"));
    config.board.id = PROJECT;
    delete config.board.pipelineAccount;
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify(config, null, 2));
    args.push("--project-root", root);
  }
  const env: Record<string, string | undefined> = {
    ...process.env,
    BOARD_PROJECT_TOKEN: "board-secret",
    RUNGATE_GITHUB_API_BASE: `http://127.0.0.1:${front.port}`,
    RUN_ID: undefined,
    MARKER_TOKEN: undefined,
    ...o.env,
  };
  try {
    const p = Bun.spawn(
      ["bun", SCRIPT, "--repo", "o/n", "--project", PROJECT, "--actor", "someone", ...args],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe", env: env as Record<string, string> },
    );
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    await p.exited;
    const out = stdout + stderr;
    expect(fake.unknownQueries, `the fixture did not recognise a query:\n${out}`).toEqual([]);
    return { code: p.exitCode ?? -1, out, writes: fake.writes, posted };
  } finally {
    front.stop(true);
    await fake.stop();
  }
}

const MARK = { MARKER_TOKEN: "marker-token", RUN_ID: "123" };

describe("#4867: board-ready leaves the run marker after each lane write", () => {
  test("1: a promotion to Ready posts exactly one marker, signed with MARKER_TOKEN", async () => {
    const r = await run(PROMOTE, { args: PROMOTE_ARGS, env: MARK });
    expect(r.code, r.out).toBe(0);
    expect(r.writes).toHaveLength(1);
    expect(r.posted).toEqual([
      {
        path: "/repos/o/n/issues/101/comments",
        auth: "Bearer marker-token",
        body: holdRunMarker("123", ["project status Ready"]),
      },
    ]);
  });

  test("2: a demotion out of Ready posts the lane it wrote, Backlog", async () => {
    const r = await run(DEMOTE, { args: DEMOTE_ARGS, env: MARK });
    expect(r.code, r.out).toBe(0);
    expect(r.writes).toHaveLength(1);
    expect(r.posted).toEqual([
      {
        path: "/repos/o/n/issues/202/comments",
        auth: "Bearer marker-token",
        body: holdRunMarker("123", ["project status Backlog"]),
      },
    ]);
  });

  test("12: a demoted card of another repository gets no marker on --repo's issue of the same number", async () => {
    const foreign = plan({
      items: [{ itemId: "PVTI_f", number: 202, status: "Ready", blockedBy: 2, assignees: 0, repository: "other/repo" }],
      openIssues: [],
    });
    const r = await run(foreign, { args: DEMOTE_ARGS, env: MARK });
    expect(r.writes, r.out).toHaveLength(1);
    expect(r.posted, r.out).toEqual([]);
    expect(r.out).toContain("belongs to another repository");
  });

  test("3: the marker it posted makes the reading MET; without it the same write is SHORT and named", async () => {
    const r = await run(PROMOTE, { args: PROMOTE_ARGS, env: MARK });
    expect(r.posted).toHaveLength(1);
    const pageOf = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
    const statusWrite = {
      __typename: "ProjectV2ItemStatusChangedEvent",
      createdAt: "2026-12-18T10:00:05Z",
      actor: { __typename: "User", login: "rungate-bot" },
      status: "Ready",
    };
    const comment = {
      __typename: "IssueComment",
      createdAt: "2026-12-18T10:00:09Z",
      author: { __typename: "Bot", login: "github-actions" },
      body: r.posted[0]!.body,
    };
    const verdict = (nodes: unknown[]) => {
      const w = boardWritesOf({
        number: 101,
        createdAt: "2026-12-01T00:00:00Z",
        userContentEdits: pageOf([]),
        timelineItems: pageOf(nodes),
      });
      if (!("writes" in w)) throw new Error(w.why);
      return handEditVerdict(w.writes, { account: "rungate-bot", since: "2026-12-05T00:00:00Z" }, null);
    };
    expect(verdict([statusWrite, comment]).status).toBe("met");
    const bare = verdict([statusWrite]);
    expect(bare.status).toBe("short");
    expect(bare.status === "short" && bare.edits.join("\n")).toContain("#101 project status Ready");
  });

  describe.each([
    ["4: no MARKER_TOKEN", { RUN_ID: "123" }, undefined, "MARKER_TOKEN"],
    ["5: a RUN_ID that is not a number", { MARKER_TOKEN: "t", RUN_ID: "abc" }, undefined, "RUN_ID"],
    ["6: a refused comment post", MARK, 403, "HTTP 403"],
  ] as const)("%s", (_name, env, commentStatus, why) => {
    test("exits 2, names the write the reading will count, and still writes the lane", async () => {
      const r = await run(PROMOTE, { args: PROMOTE_ARGS, env, commentStatus });
      expect(r.code, r.out).toBe(2);
      expect(r.out).toContain(why);
      expect(r.out).toContain("project status Ready on #101");
      expect(r.writes).toHaveLength(1);
    });
  });

  test("7: control: no RUN_ID writes the lane, posts nothing and says it leaves no run marker", async () => {
    const r = await run(PROMOTE, { args: PROMOTE_ARGS, env: { MARKER_TOKEN: "marker-token" } });
    expect(r.code, r.out).toBe(0);
    expect(r.writes).toHaveLength(1);
    expect(r.posted).toEqual([]);
    expect(r.out).toContain("leaves no run marker");
  });

  test("8: control: no board.pipelineAccount writes the lane and posts nothing", async () => {
    const r = await run(PROMOTE, { args: PROMOTE_ARGS, env: MARK, noPipelineAccount: true });
    expect(r.code, r.out).toBe(0);
    expect(r.writes).toHaveLength(1);
    expect(r.posted).toEqual([]);
  });

  test("9: control: without --write nothing is written and nothing is posted", async () => {
    const r = await run(PROMOTE, { args: ["--top-up"], env: MARK });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("would be promoted");
    expect(r.writes).toEqual([]);
    expect(r.posted).toEqual([]);
  });
});

describe("#4867: the generated workflow can leave the marker", () => {
  const generated = (): string =>
    buildBoardReadyWorkflow({
      runsOn: '"ubuntu-latest"',
      checkout: "actions/checkout@abc",
      setupBun: "oven-sh/setup-bun@def",
      setupBunWith: "          bun-version-file: .bun-version",
      setupBunEnv: "",
      version: "9.9.9",
    });
  const permissions = (y: string) => /^permissions:\n((?:  .*\n)+)/m.exec(y)![1]!;
  const check = (y: string) => {
    const lines = permissions(y).split("\n").filter(l => l.trim() !== "" && !l.trim().startsWith("#"));
    expect(lines.map(l => l.trim()).sort()).toEqual(["contents: read", "issues: write"]);
    expect(y).toContain("MARKER_TOKEN: ${{ github.token }}");
    expect(y).toContain("RUN_ID: ${{ github.run_id }}");
    expect(y).toContain("BOARD_PROJECT_TOKEN: ${{ secrets.RUNGATE_PROJECT_TOKEN }}");
  };

  test("10: the generator grants contents: read and issues: write and passes MARKER_TOKEN and RUN_ID", () => {
    check(generated());
  });

  test("11: this repository's copy does the same", () => {
    check(readFileSync(join(ROOT, ".github", "workflows", "board-ready.yml"), "utf-8"));
  });
});
