/**
 * #4870: board-intake.yml leaves the run marker for an issue's first add to
 * the board. The add is signed by the board credential (`rungate-bot`), and the
 * hand-edit reading (`lib/hand-edits.ts`) counts such a write as a hand edit
 * unless a marker from the workflow's own `GITHUB_TOKEN` accounts for it.
 * Serves SC-2625 (does not complete it: the worker-label and edge routes, and
 * the plan placement's adds, still read SHORT).
 *
 * The two new steps run under bash against a stub `gh` that records each call
 * and the token it ran under; the reader cases run the real `boardWritesOf` and
 * `handEditVerdict`.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardWritesOf, handEditVerdict, holdRunMarker } from "../lib/hand-edits";
import {
  buildBoardIntakeBeforeScript,
  buildBoardIntakeMarkerScript,
  buildBoardIntakeWorkflow,
} from "../lib/scaffold/board-intake-workflow";

setDefaultTimeout(30_000);

const COMMITTED = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "board-intake.yml"), "utf8");
const GENERATED = buildBoardIntakeWorkflow({
  runsOn: '"ubuntu-latest"',
  checkout: "actions/checkout@abc",
  setupBun: "oven-sh/setup-bun@def",
  setupBunWith: "          bun-version-file: .bun-version",
  setupBunEnv: "",
  version: "9.9.9",
});

const dir = realpathSync(mkdtempSync(join(tmpdir(), "board-intake-marker-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const stubs = join(dir, "bin");
mkdirSync(stubs);
// Records each call's arguments and the token it ran under; prints GH_OUT; exits GH_CODE.
writeFileSync(
  join(stubs, "gh"),
  '#!/bin/sh\nprintf "%s\\n" "gh $* token=$GH_TOKEN" >> "$CALLS"\nprintf "%s" "$GH_OUT"\nexit "${GH_CODE:-0}"\n',
  { mode: 0o755 },
);
const beforeScript = join(dir, "before.sh");
const markerScript = join(dir, "marker.sh");
writeFileSync(beforeScript, buildBoardIntakeBeforeScript());
writeFileSync(markerScript, buildBoardIntakeMarkerScript());

let n = 0;
function exec(script: string, env: Record<string, string>) {
  const id = `${n++}`;
  const calls = join(dir, `calls-${id}`);
  const output = join(dir, `out-${id}`);
  writeFileSync(calls, "");
  writeFileSync(output, "");
  const r = Bun.spawnSync(["bash", script], {
    env: { PATH: `${stubs}:${process.env.PATH}`, CALLS: calls, GITHUB_OUTPUT: output, ...env },
  });
  return {
    code: r.exitCode,
    out: `${r.stdout.toString()}${r.stderr.toString()}`,
    calls: readFileSync(calls, "utf8").split("\n").filter(Boolean),
    written: readFileSync(output, "utf8"),
  };
}

const MARK = {
  GH_TOKEN: "workflow-token",
  REPO: "o/n",
  ISSUE: "42",
  RUN_ID: "123",
  READ_BEFORE: "true",
  BOARDS_BEFORE: "",
  PROJECT_ID: "PVT_x",
};
const marker = (env: Record<string, string> = {}) => exec(markerScript, { ...MARK, ...env });
const before = (env: Record<string, string> = {}) =>
  exec(beforeScript, { GH_TOKEN: "board-secret", CONTENT_ID: "I_x", ...env });

describe("#4870: the marker step", () => {
  test("after an add onto a board the issue was not on, one marker, under the workflow's token", () => {
    const r = marker({ BOARDS_BEFORE: "PVT_other" });
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toEqual([
      `gh api repos/o/n/issues/42/comments -f body=${holdRunMarker("123", ["added to project"])} token=workflow-token`,
    ]);
  });

  test("control: the issue was already on this board — no call, and the run says why", () => {
    const r = marker({ BOARDS_BEFORE: "PVT_other,PVT_x" });
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.out).toContain("already on this board");
  });

  test("control: the boards before were not read — no call, and the run says why", () => {
    const r = marker({ READ_BEFORE: "false" });
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.out).toContain("were not read");
    const unset = marker({ READ_BEFORE: "" });
    expect(unset.code, unset.out).toBe(0);
    expect(unset.calls).toEqual([]);
  });

  test("a refused post exits 1 and names the write the reading will count", () => {
    const r = marker({ GH_CODE: "1" });
    expect(r.code, r.out).toBe(1);
    expect(r.calls).toHaveLength(1);
    expect(r.out).toContain("added to project on #42");
  });

  test.each([["RUN_ID", "12x"], ["RUN_ID", ""], ["ISSUE", "4 2"], ["ISSUE", ""]])(
    "a %s of %p exits 1 before any call",
    (key, value) => {
      const r = marker({ [key]: value });
      expect(r.code, r.out).toBe(1);
      expect(r.calls).toEqual([]);
    },
  );
});

describe("#4870: the before step", () => {
  test("on no board it reads true with an empty list", () => {
    const r = before({ GH_OUT: "ok:" });
    expect(r.code, r.out).toBe(0);
    expect(r.written).toBe("read=true\nboards=\n");
  });

  test("on two boards it lists both", () => {
    const r = before({ GH_OUT: "ok:PVT_a,PVT_b" });
    expect(r.code, r.out).toBe(0);
    expect(r.written).toBe("read=true\nboards=PVT_a,PVT_b\n");
  });

  test.each([
    ["a failed read", { GH_OUT: "", GH_CODE: "1" }],
    ["an unreadable reply", { GH_OUT: "UNREAD" }],
    ["no reply at all", { GH_OUT: "" }],
    ["no credential", { GH_TOKEN: "" }],
  ])("%s writes read=false and never an empty list", (_name, env) => {
    const r = before(env);
    expect(r.code, r.out).toBe(0);
    expect(r.written).toBe("read=false\n");
  });

  // The `--jq` filter runs inside `gh`; run the same text under jq on each shape
  // GitHub can return, so a cut list or a node that is not an issue is observed.
  const filter = /--jq '([^']*)'/.exec(buildBoardIntakeBeforeScript())![1]!;
  const jq = (reply: unknown) =>
    Bun.spawnSync(["jq", "-r", filter], { stdin: new TextEncoder().encode(JSON.stringify(reply)) }).stdout.toString().trim();
  const issue = (nodes: string[], totalCount = nodes.length) => ({
    data: { node: { __typename: "Issue", projectItems: { totalCount, nodes: nodes.map(id => ({ project: { id } })) } } },
  });

  test("the filter keeps a whole list and refuses a cut one, a non-issue and a null node", () => {
    expect(jq(issue([]))).toBe("ok:");
    expect(jq(issue(["PVT_a", "PVT_b"]))).toBe("ok:PVT_a,PVT_b");
    expect(jq(issue(["PVT_a"], 3))).toBe("UNREAD");
    expect(jq({ data: { node: { __typename: "PullRequest" } } })).toBe("UNREAD");
    expect(jq({ data: { node: null } })).toBe("UNREAD");
    expect(jq({ errors: [{ message: "x" }], data: null })).toBe("UNREAD");
  });
});

describe("#4870: the reading accepts the marker", () => {
  const ADDED = "2026-12-19T10:00:00Z";
  const node = (comments: unknown[]) => ({
    number: 42,
    createdAt: "2026-12-19T09:59:30Z",
    userContentEdits: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    timelineItems: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        { __typename: "AddedToProjectV2Event", createdAt: ADDED, actor: { __typename: "User", login: "rungate-bot" } },
        ...comments,
      ],
    },
  });
  const comment = (login: string, type: string, body = holdRunMarker("123", ["added to project"])) => ({
    __typename: "IssueComment",
    createdAt: "2026-12-19T10:00:20Z",
    author: { __typename: type, login },
    body,
  });
  const verdict = (raw: unknown) => {
    const r = boardWritesOf(raw);
    expect("writes" in r, JSON.stringify(r)).toBe(true);
    const writes = "writes" in r ? r.writes : [];
    // An earlier run-accounted write opens the window, as on a live board.
    const opener = { issue: 1, kind: "labeled", detail: "x", actor: "rungate-bot", actorType: "User", at: "2026-12-18T00:00:00Z", holdRun: "1" };
    return handEditVerdict([opener, ...writes], { account: "rungate-bot", since: "2026-12-14T00:00:00Z" }, null);
  };

  test("a rungate-bot add with the Bot github-actions' marker reads MET; without it, SHORT and named", () => {
    expect(verdict(node([comment("github-actions", "Bot")])).status).toBe("met");
    const short = verdict(node([]));
    expect(short.status).toBe("short");
    expect(short.status === "short" && short.edits.join("\n")).toContain("#42 added to project");
  });

  test("control: the same marker posted by rungate-bot excuses nothing", () => {
    expect(verdict(node([comment("rungate-bot", "User")])).status).toBe("short");
  });
});

describe("#4870: the workflow carries the steps", () => {
  const permissions = (y: string) => /^permissions:\n((?:  .*\n)+)/m.exec(y)![1]!;
  const step = (y: string, name: string) => {
    const at = y.indexOf(name);
    expect(at, `${name} is in the workflow`).toBeGreaterThan(-1);
    const rest = y.slice(at);
    const next = rest.indexOf("\n      - ", 1);
    return next === -1 ? rest : rest.slice(0, next);
  };

  test.each([["generated", GENERATED], ["committed", COMMITTED]])(
    "%s: permissions are contents: read and issues: write, and nothing wider",
    (_name, y) => {
      const lines = permissions(y).split("\n").filter(l => l.trim() !== "" && !l.trim().startsWith("#"));
      expect(lines.map(l => l.trim()).sort()).toEqual(["contents: read", "issues: write"]);
    },
  );

  test.each([["generated", GENERATED], ["committed", COMMITTED]])(
    "%s: the before step runs ahead of the add, and the marker step only on an issue after an add",
    (_name, y) => {
      const b = step(y, "name: Which boards is the issue on already?");
      const m = step(y, "name: Leave the run marker for the add");
      expect(y.indexOf("id: before")).toBeLessThan(y.indexOf("id: add"));
      expect(y.indexOf("id: add")).toBeLessThan(y.indexOf("name: Leave the run marker for the add"));
      expect(b).toContain("github.event_name == 'issues'");
      expect(b).toContain("GH_TOKEN: ${{ secrets.RUNGATE_PROJECT_TOKEN }}");
      expect(m).toContain("github.event_name == 'issues'");
      expect(m).toContain("steps.add.outputs.itemId != ''");
      expect(m).toContain("GH_TOKEN: ${{ github.token }}");
      expect(m).toContain("RUN_ID: ${{ github.run_id }}");
      expect(m).toContain("READ_BEFORE: ${{ steps.before.outputs.read }}");
      expect(m).toContain("BOARDS_BEFORE: ${{ steps.before.outputs.boards }}");
      expect(m).toContain("PROJECT_ID: ${{ steps.add.outputs.projectId }}");
      expect(m).not.toContain("secrets.");
    },
  );

  test("the committed run bodies are the generator's", () => {
    const indented = (text: string) =>
      text.trimEnd().split("\n").map(l => (l === "" ? "" : `          ${l}`)).join("\n");
    expect(COMMITTED).toContain(indented(buildBoardIntakeBeforeScript()));
    expect(COMMITTED).toContain(indented(buildBoardIntakeMarkerScript()));
  });
});
