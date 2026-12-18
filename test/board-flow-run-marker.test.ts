/**
 * #4848: `rungate board-flow --write` leaves the run marker `board-hold.yml`
 * leaves, after a lane write its read-back confirmed. Its lane writes are signed
 * by the board credential (`rungate-bot`), and the hand-edit reading
 * (`lib/hand-edits.ts`) counts such a write as a hand edit unless a marker from
 * the workflow's own `GITHUB_TOKEN` accounts for it. Serves SC-2625 (does not
 * complete it: the filing, Ready and intake routes still read SHORT).
 *
 * Each case runs `scripts/board-flow.ts` with a `--preload` stub for `fetch`, so
 * the write, the read-back and the marker post all execute and reach no network.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { boardWritesOf, handEditVerdict, holdRunMarker } from "../lib/hand-edits";
import { buildBoardFlowWorkflow } from "../lib/scaffold/board-flow-workflow";

setDefaultTimeout(30_000);

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "board-flow.ts");
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const STUB = `
import { appendFileSync } from "fs";
const log = (o: unknown) => appendFileSync(process.env.STUB_LOG!, JSON.stringify(o) + "\\n");
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (u: any, init: any = {}) => {
  const url = String(u);
  const body = init.body ? JSON.parse(init.body) : null;
  if (url.includes("/collaborators/")) return json({ permission: "admin" });
  if (url.endsWith("/comments")) {
    log({ kind: "comment", url, auth: init.headers.authorization, body: body.body });
    return json({}, Number(process.env.STUB_COMMENT_STATUS ?? 201));
  }
  const q: string = body.query;
  if (q.includes("closingIssuesReferences")) {
    const nodes = (process.env.STUB_CLOSES ?? "").split(",").filter(Boolean).map(n => ({
      number: Number(n), repository: { owner: { login: "o" }, name: "n" },
    }));
    return json({ data: { repository: { pullRequest: { closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes } } } } });
  }
  if (q.includes("updateProjectV2ItemFieldValue")) {
    log({ kind: "write", auth: init.headers.authorization, vars: body.variables });
    return json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "I" } } } });
  }
  if (q.includes("ProjectV2SingleSelectField")) {
    const options = ["Backlog", "Ready", "In progress", "In review", "Done", "Cancelled"].map(name => ({ id: "opt-" + name, name }));
    return json({ data: { node: { fields: { pageInfo: { hasNextPage: false }, nodes: [{ id: "F", name: "Status", options }] } } } });
  }
  if (q.includes("projectItems")) {
    return json({ data: { repository: { issue: { projectItems: { pageInfo: { hasNextPage: false }, nodes: [
      { id: "I", project: { id: "PVT_x" }, fieldValues: { pageInfo: { hasNextPage: false }, nodes: [{ name: process.env.STUB_BEFORE ?? "Ready", field: { name: "Status" } }] } },
    ] } } } } });
  }
  // The read-back.
  const back = process.env.STUB_READBACK ?? "";
  return json({ data: { node: { fieldValues: { pageInfo: { hasNextPage: false }, nodes: [
    { name: back === "" ? "(set per case)" : back, field: { name: "Status" } },
  ] } } } });
}) as any;
`;

interface Opts {
  pipelineAccount?: string | null;
  env?: Record<string, string>;
  args: string[];
  readback: string;
  write?: boolean;
  closes?: string;
  before?: string;
}

function run(o: Opts) {
  const d = mkdtempSync(join(tmpdir(), "board-flow-marker-"));
  made.push(d);
  mkdirSync(join(d, ".claude", "rungate"), { recursive: true });
  const board: Record<string, unknown> = { id: "PVT_x" };
  if (o.pipelineAccount !== null) board.pipelineAccount = o.pipelineAccount ?? "rungate-bot";
  writeFileSync(join(d, ".claude", "rungate", "config.json"), JSON.stringify({ project: "fixture", board }));
  const stub = join(d, "stub-fetch.ts");
  const log = join(d, "calls.jsonl");
  writeFileSync(stub, STUB);
  writeFileSync(log, "");
  const r = Bun.spawnSync(
    ["bun", "--preload", stub, SCRIPT, "--repo", "o/n", "--actor", "dev", ...o.args, ...(o.write === false ? [] : ["--write"])],
    {
      cwd: d,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: d,
        BOARD_PROJECT_TOKEN: "board-secret",
        STUB_LOG: log,
        STUB_READBACK: o.readback,
        STUB_CLOSES: o.closes ?? "",
        STUB_BEFORE: o.before ?? "Ready",
        ...o.env,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const calls = readFileSync(log, "utf-8").split("\n").filter(Boolean).map(l => JSON.parse(l));
  return {
    code: r.exitCode,
    out: `${r.stdout.toString()}${r.stderr.toString()}`,
    writes: calls.filter(c => c.kind === "write"),
    comments: calls.filter(c => c.kind === "comment"),
  };
}

const MARK = { MARKER_TOKEN: "marker-token", RUN_ID: "123" };
const ASSIGNED = ["--event", "issue_assigned", "--issue", "42"];

describe("#4848: board-flow leaves the run marker after a confirmed lane write", () => {
  test("a confirmed In progress write posts exactly one marker, signed with MARKER_TOKEN", () => {
    const r = run({ args: ASSIGNED, readback: "In progress", env: MARK });
    expect(r.code, r.out).toBe(0);
    expect(r.writes).toHaveLength(1);
    expect(r.comments).toHaveLength(1);
    expect(r.comments[0].url).toBe("https://api.github.com/repos/o/n/issues/42/comments");
    expect(r.comments[0].auth).toBe("Bearer marker-token");
    expect(r.comments[0].body).toBe(holdRunMarker("123", ["project status In progress"]));
  });

  test("a pr_ready event that closes two issues posts one In review marker on each", () => {
    const r = run({ args: ["--event", "pr_ready", "--pr", "7", "--pr-author", "dev"], readback: "In review", env: MARK, closes: "42,43" });
    expect(r.code, r.out).toBe(0);
    expect(r.comments.map(c => c.url).sort()).toEqual([
      "https://api.github.com/repos/o/n/issues/42/comments",
      "https://api.github.com/repos/o/n/issues/43/comments",
    ]);
    for (const c of r.comments) expect(c.body).toBe(holdRunMarker("123", ["project status In review"]));
  });

  test("the marker it posted makes the reading MET; without it the same write is SHORT and named", () => {
    const r = run({ args: ASSIGNED, readback: "In progress", env: MARK });
    const pageOf = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
    const statusWrite = {
      __typename: "ProjectV2ItemStatusChangedEvent",
      createdAt: "2026-12-18T10:00:05Z",
      actor: { __typename: "User", login: "rungate-bot" },
      status: "In progress",
    };
    const comment = {
      __typename: "IssueComment",
      createdAt: "2026-12-18T10:00:09Z",
      author: { __typename: "Bot", login: "github-actions" },
      body: r.comments[0].body,
    };
    const verdict = (nodes: unknown[]) => {
      const w = boardWritesOf({
        number: 42,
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
    expect(bare.status === "short" && bare.edits.join("\n")).toContain("#42 project status In progress");
  });

  describe.each([
    ["no MARKER_TOKEN", { RUN_ID: "123" }, "MARKER_TOKEN"],
    ["a RUN_ID that is not a number", { MARKER_TOKEN: "t", RUN_ID: "abc" }, "RUN_ID"],
    ["a refused comment post", { ...MARK, STUB_COMMENT_STATUS: "403" }, "HTTP 403"],
  ] as const)("%s", (_name, env, why) => {
    test("exits 2, names the write the reading will count, and still writes the lane", () => {
      const r = run({ args: ASSIGNED, readback: "In progress", env });
      expect(r.code, r.out).toBe(2);
      expect(r.out).toContain(why);
      expect(r.out).toContain("project status In progress on #42");
      expect(r.writes).toHaveLength(1);
    });
  });

  test("control: no board.pipelineAccount writes the lane and posts nothing", () => {
    const r = run({ args: ASSIGNED, readback: "In progress", env: MARK, pipelineAccount: null });
    expect(r.code, r.out).toBe(0);
    expect(r.writes).toHaveLength(1);
    expect(r.comments).toHaveLength(0);
  });

  test("control: a card already in the target lane posts no marker", () => {
    const r = run({ args: ASSIGNED, readback: "In progress", env: MARK, before: "In progress" });
    expect(r.code, r.out).toBe(0);
    expect(r.writes).toHaveLength(1);
    expect(r.comments).toHaveLength(0);
  });

  test("control: a read-back that disagrees posts nothing", () => {
    const r = run({ args: ASSIGNED, readback: "Backlog", env: MARK });
    expect(r.code, r.out).toBe(2);
    expect(r.writes).toHaveLength(1);
    expect(r.comments).toHaveLength(0);
  });

  test("control: without --write nothing is written and nothing is posted", () => {
    const r = run({ args: ASSIGNED, readback: "In progress", env: MARK, write: false });
    expect(r.code, r.out).toBe(0);
    expect(r.writes).toHaveLength(0);
    expect(r.comments).toHaveLength(0);
  });
});

describe("#4848: the generated workflow can leave the marker", () => {
  const generated = (): string =>
    buildBoardFlowWorkflow({
      runsOn: '"ubuntu-latest"',
      checkout: "actions/checkout@abc",
      setupBun: "oven-sh/setup-bun@def",
      setupBunWith: "          bun-version-file: .bun-version",
      setupBunEnv: "",
      version: "9.9.9",
    });
  const permissions = (y: string) => /^permissions:\n((?:  .*\n)+)/m.exec(y)![1]!;

  test("its permissions are contents: read and issues: write, and nothing wider", () => {
    const lines = permissions(generated()).split("\n").filter(l => l.trim() !== "" && !l.trim().startsWith("#"));
    expect(lines.map(l => l.trim()).sort()).toEqual(["contents: read", "issues: write"]);
  });

  test("the write step signs the marker with the workflow's token and names the run", () => {
    const y = generated();
    expect(y).toContain("MARKER_TOKEN: ${{ github.token }}");
    expect(y).toContain("RUN_ID: ${{ github.run_id }}");
    expect(y).toContain("BOARD_PROJECT_TOKEN: ${{ secrets.RUNGATE_PROJECT_TOKEN }}");
  });
});
