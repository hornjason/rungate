import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
  HOLD_COLUMN,
  HOLD_LABEL,
  HOLD_WINDOW_MS,
  applyHold,
  holdAuthorised,
  parseHoldComment,
  type HoldDeps,
  type HoldTarget,
} from "../lib/board-hold";
import { boardWritesOf, handEditVerdict, type BoardWrite, type HoldContext, type IssueCommentRead } from "../lib/hand-edits";
import { EXIT_REFUSED, liveDeps, report } from "../scripts/board-hold";
import { HAND_EDITS_REFUSAL_EXIT, main, type HandEditsSource } from "../scripts/hand-edits";

/**
 * #3789: a `Hold:` comment makes the pipeline label a payload issue and move
 * its card to Backlog, and the hand-edit reading does not count either write
 * as a hand edit. Written before the code; each case names what it breaks.
 */

const OWNER = "hornjason";
const BOT = "rungate-bot";
const LABELS = ["board-reading", HOLD_LABEL];
const SINCE = "2026-12-01T00:00:00Z";
const ID = { account: BOT, since: SINCE };

describe("#3789: what a comment declares", () => {
  test("`Hold:` and `Unhold:` at the start declare; anything else does not", () => {
    expect(parseHoldComment("Hold: waiting on Jason")).toEqual({ kind: "hold", reason: "waiting on Jason" });
    expect(parseHoldComment("Hold:data not landed\nsecond line")).toEqual({ kind: "hold", reason: "data not landed\nsecond line" });
    // The workflow's `startsWith` filter starts no run for a leading space or newline,
    // so the parser must not read one as a declaration either.
    expect(parseHoldComment("  Hold: indented")).toBeNull();
    expect(parseHoldComment("\nHold: after a newline")).toBeNull();
    expect(parseHoldComment("Unhold: Jason answered")).toEqual({ kind: "unhold", reason: "Jason answered" });
    expect(parseHoldComment("Unhold:")).toEqual({ kind: "unhold", reason: "" });
    expect(parseHoldComment("Hold:")).toEqual({ kind: "hold", reason: "" });
    for (const body of ["hold: lower case", "Please Hold: this", "Holding: x", "Held: x", "", "Hold this", null, 7]) {
      expect(parseHoldComment(body), String(body)).toBeNull();
    }
  });

  test("only the owner and the pipeline account may declare, compared without case", () => {
    expect(holdAuthorised("HornJason", OWNER, BOT)).toBe(true);
    expect(holdAuthorised("Rungate-Bot", OWNER, BOT)).toBe(true);
    expect(holdAuthorised("rungate-bot2", OWNER, BOT)).toBe(false);
    expect(holdAuthorised("stranger", OWNER, BOT)).toBe(false);
    expect(holdAuthorised("", OWNER, BOT)).toBe(false);
    // An unconfigured pipeline account authorises nobody by that name.
    expect(holdAuthorised("rungate-bot", OWNER, null)).toBe(false);
    expect(holdAuthorised("anyone", "", null)).toBe(false);
  });
});

function fakeDeps(target: Partial<HoldTarget> = {}, moveRefusal: string | null = null) {
  const calls: string[] = [];
  const t: HoldTarget = { issueId: "I_1", labelId: "L_1", labeled: false, itemId: "PVTI_1", closed: false, ...target };
  const deps: HoldDeps = {
    read: async n => {
      calls.push(`read #${n}`);
      return t;
    },
    setLabel: async (_t, on) => {
      calls.push(on ? "label on" : "label off");
    },
    move: async (item, column) => {
      calls.push(`move ${item} -> ${column}`);
      return moveRefusal;
    },
  };
  return { deps, calls };
}

const input = (body: string, author = OWNER, over: Record<string, unknown> = {}) => ({
  issue: 3125,
  body,
  author,
  owner: OWNER,
  pipelineAccount: BOT,
  holdLabels: LABELS,
  ...over,
});

describe("#3789: applying a hold", () => {
  test("`Hold: <reason>` from the owner labels the issue and moves its card to Backlog, in that order", async () => {
    const { deps, calls } = fakeDeps();
    const out = await applyHold(input("Hold: waiting on Jason"), deps);
    expect(out.status).toBe("applied");
    expect(calls).toEqual(["read #3125", "label on", `move PVTI_1 -> ${HOLD_COLUMN}`]);
    expect(HOLD_COLUMN).toBe("Backlog");
  });

  test("a hold on an issue that already carries the label still moves the card, without a second label write", async () => {
    const { deps, calls } = fakeDeps({ labeled: true });
    expect((await applyHold(input("Hold: again", BOT), deps)).status).toBe("applied");
    expect(calls).toEqual(["read #3125", `move PVTI_1 -> Backlog`]);
  });

  test("`Unhold:` removes the label and does not move the card", async () => {
    const { deps, calls } = fakeDeps({ labeled: true });
    const out = await applyHold(input("Unhold: Jason answered"), deps);
    expect(out.status).toBe("applied");
    expect(calls).toEqual(["read #3125", "label off"]);
  });

  test("`Unhold:` on an unlabelled issue writes nothing", async () => {
    const { deps, calls } = fakeDeps({ labeled: false });
    expect((await applyHold(input("Unhold: x"), deps)).status).toBe("applied");
    expect(calls).toEqual(["read #3125"]);
  });

  test("a comment from anybody else is ignored, with nothing read or written", async () => {
    const { deps, calls } = fakeDeps();
    const out = await applyHold(input("Hold: keep it off the board", "stranger"), deps);
    expect(out.status).toBe("ignored");
    expect(out.status === "ignored" && out.why).toContain("stranger");
    expect(calls).toEqual([]);
  });

  test("a comment that declares nothing is ignored", async () => {
    const { deps, calls } = fakeDeps();
    expect((await applyHold(input("looks good"), deps)).status).toBe("ignored");
    expect(calls).toEqual([]);
  });

  test("`Hold:` with no reason is refused by name, with nothing written", async () => {
    const { deps, calls } = fakeDeps();
    const out = await applyHold(input("Hold:   "), deps);
    expect(out.status).toBe("refused");
    expect(out.status === "refused" && out.why).toContain("no reason");
    expect(calls).toEqual([]);
  });

  test("a config that does not hold the label is refused: the label would hold nothing", async () => {
    const { deps, calls } = fakeDeps();
    const out = await applyHold(input("Hold: x", OWNER, { holdLabels: ["board-reading"] }), deps);
    expect(out.status).toBe("refused");
    expect(out.status === "refused" && out.why).toContain("board.holdLabels");
    expect(calls).toEqual([]);
  });

  test("a Hold: on a closed issue is refused and writes nothing", async () => {
    const f = fakeDeps({ closed: true });
    const r = await applyHold(input("Hold: parked"), f.deps);
    expect(r.status === "refused" && r.why).toContain("is closed");
    expect(f.calls).toEqual(["read #3125"]);
  });

  test("a missing label, a missing card and a refused move are each refused, naming which", async () => {
    const noLabel = await applyHold(input("Hold: x"), fakeDeps({ labelId: null }).deps);
    expect(noLabel.status === "refused" && noLabel.why).toContain(`no "${HOLD_LABEL}" label`);
    const noCard = await applyHold(input("Hold: x"), fakeDeps({ itemId: null }).deps);
    expect(noCard.status === "refused" && noCard.why).toContain("no card");
    const stuck = await applyHold(input("Hold: x"), fakeDeps({}, "INDEX_LAGGING: the search index disagrees").deps);
    expect(stuck.status === "refused" && stuck.why).toContain("INDEX_LAGGING");
  });

  test("a read or write that throws is a refusal, never an applied hold", async () => {
    const { deps } = fakeDeps();
    const read = await applyHold(input("Hold: x"), { ...deps, read: async () => { throw new Error("502"); } });
    expect(read.status === "refused" && read.why).toContain("502");
    const write = await applyHold(input("Hold: x"), { ...deps, setLabel: async () => { throw new Error("403"); } });
    expect(write.status === "refused" && write.why).toContain("UNKNOWN");
  });

  test("a refusal exits non-zero and an applied or ignored comment exits zero", () => {
    expect(EXIT_REFUSED).not.toBe(0);
    expect(report({ status: "refused", why: "x" }).code).toBe(EXIT_REFUSED);
    expect(report({ status: "applied", message: "x" }).code).toBe(0);
    expect(report({ status: "ignored", why: "x" }).code).toBe(0);
    expect(report({ status: "refused", why: "x" }).lines[0]).toContain("::error");
  });
});

describe("#3789: the hand-edit reading and a hold", () => {
  const pipelineWrite: BoardWrite = {
    issue: 4000,
    kind: "milestoned",
    detail: "Convergence Phase 1",
    actor: BOT,
    actorType: "User",
    at: "2026-12-05T10:00:00Z",
  };
  const person = (kind: string, detail: string, at: string, over: Partial<BoardWrite> = {}): BoardWrite => ({
    issue: 3125,
    kind,
    detail,
    actor: "hornjason",
    actorType: "User",
    at,
    ...over,
  });
  const hold: IssueCommentRead = { issue: 3125, author: OWNER, at: "2026-12-05T13:00:00Z", body: "Hold: waiting on Jason", edited: false };
  const ctx = (comments: IssueCommentRead[]): HoldContext => ({
    comments,
    owner: OWNER,
    holdLabels: LABELS,
    column: HOLD_COLUMN,
    pipelineAccount: BOT,
  });
  const writes = [
    pipelineWrite,
    person("labeled", HOLD_LABEL, "2026-12-05T13:00:20Z"),
    person("project status", "Backlog", "2026-12-05T13:00:30Z"),
  ];

  test("the label and Backlog writes after a `Hold:` comment read as zero hand edits", () => {
    const v = handEditVerdict(writes, ID, null, ctx([hold]));
    expect(v).toEqual({ status: "met", since: SINCE, read: 3 });
  });

  test("the same writes with no comment are hand edits, and both are named", () => {
    const v = handEditVerdict(writes, ID, null, ctx([]));
    expect(v.status).toBe("short");
    expect(v.status === "short" && v.edits).toHaveLength(2);
    // And with no hold context at all, as before this change.
    expect(handEditVerdict(writes, ID, null).status).toBe("short");
  });

  test("a hand move to Backlog after a `Hold:` with no helm-hold label write is still a hand edit", () => {
    const moveOnly = [pipelineWrite, person("project status", "Backlog", "2026-12-05T13:02:00Z")];
    const v = handEditVerdict(moveOnly, ID, null, ctx([hold]));
    expect(v.status === "short" && v.edits).toHaveLength(1);
    // A label write by somebody else does not vouch for the owner's move.
    const stranger = [...moveOnly, person("labeled", HOLD_LABEL, "2026-12-05T13:00:20Z", { actor: "someone-else" })];
    expect(handEditVerdict(stranger, ID, null, ctx([hold])).status).toBe("short");
  });

  test("a comment edited after posting excuses nothing", () => {
    expect(handEditVerdict(writes, ID, null, ctx([{ ...hold, edited: true }])).status).toBe("short");
  });

  test("a comment by somebody who may not hold excuses nothing", () => {
    expect(handEditVerdict(writes, ID, null, ctx([{ ...hold, author: "stranger" }])).status).toBe("short");
    expect(handEditVerdict(writes, ID, null, ctx([{ ...hold, author: null }])).status).toBe("short");
  });

  test("a different person's write within the window is a hand edit, even after the owner's Hold:", () => {
    const other = [
      pipelineWrite,
      person("labeled", HOLD_LABEL, "2026-12-05T13:00:20Z", { actor: "someone-else" }),
      person("project status", "Backlog", "2026-12-05T13:00:30Z", { actor: null, actorType: null }),
    ];
    const v = handEditVerdict(other, ID, null, ctx([hold]));
    expect(v.status === "short" && v.edits).toHaveLength(2);
    // The commenter's own write, compared without case, is excused.
    const own = [pipelineWrite, person("labeled", HOLD_LABEL, "2026-12-05T13:00:20Z", { actor: "HornJason" })];
    expect(handEditVerdict(own, ID, null, ctx([hold])).status).toBe("met");
  });

  test("only helm-hold is excused: another configured hold label stays a hand edit", () => {
    const other = [pipelineWrite, person("labeled", "board-reading", "2026-12-05T13:00:20Z")];
    const v = handEditVerdict(other, ID, null, ctx([hold]));
    expect(v.status === "short" && v.edits).toHaveLength(1);
    const unhold = { ...hold, body: "Unhold: ok" };
    const released = [pipelineWrite, person("unlabeled", "board-reading", "2026-12-05T13:00:20Z")];
    expect(handEditVerdict(released, ID, null, ctx([unhold])).status).toBe("short");
  });

  test("a comment on another issue, or after the writes, or past the window, excuses nothing", () => {
    expect(handEditVerdict(writes, ID, null, ctx([{ ...hold, issue: 3139 }])).status).toBe("short");
    expect(handEditVerdict(writes, ID, null, ctx([{ ...hold, at: "2026-12-05T13:05:00Z" }])).status).toBe("short");
    const late = new Date(Date.parse("2026-12-05T13:00:20Z") - HOLD_WINDOW_MS - 1000).toISOString();
    expect(handEditVerdict(writes, ID, null, ctx([{ ...hold, at: late }])).status).toBe("short");
  });

  test("a `Hold:` with no reason excuses nothing, and neither does it excuse an unlabel", () => {
    expect(handEditVerdict(writes, ID, null, ctx([{ ...hold, body: "Hold:" }])).status).toBe("short");
    const release = [pipelineWrite, person("unlabeled", HOLD_LABEL, "2026-12-05T13:00:20Z")];
    expect(handEditVerdict(release, ID, null, ctx([hold])).status).toBe("short");
  });

  test("an `Unhold:` comment excuses the label's removal and nothing else", () => {
    const unhold = { ...hold, body: "Unhold: answered" };
    const release = [pipelineWrite, person("unlabeled", HOLD_LABEL, "2026-12-05T13:00:20Z")];
    expect(handEditVerdict(release, ID, null, ctx([unhold])).status).toBe("met");
    expect(handEditVerdict(writes, ID, null, ctx([unhold])).status).toBe("short");
  });

  test("only the hold's own writes are excused: another label, or another column, stays a hand edit", () => {
    const other = [
      pipelineWrite,
      person("labeled", "engine", "2026-12-05T13:00:20Z"),
      person("project status", "Ready", "2026-12-05T13:00:30Z"),
      person("milestoned", "Convergence Phase 2", "2026-12-05T13:00:40Z"),
    ];
    const v = handEditVerdict(other, ID, null, ctx([hold]));
    expect(v.status === "short" && v.edits).toHaveLength(3);
  });

  test("boardWritesOf reads a Hold comment off the timeline and drops other comments", () => {
    const node = {
      number: 3125,
      createdAt: "2026-11-01T00:00:00Z",
      userContentEdits: { pageInfo: { hasNextPage: false }, nodes: [] },
      timelineItems: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { __typename: "IssueComment", createdAt: "2026-12-05T13:00:00Z", author: { login: OWNER }, body: "Hold: waiting" },
          { __typename: "IssueComment", createdAt: "2026-12-05T13:01:00Z", author: { login: OWNER }, body: "just chatting" },
          { __typename: "LabeledEvent", createdAt: "2026-12-05T13:00:20Z", actor: { __typename: "User", login: BOT }, label: { name: HOLD_LABEL } },
        ],
      },
    };
    const r = boardWritesOf(node);
    expect("writes" in r && r.writes).toHaveLength(1);
    expect("comments" in r && r.comments).toEqual([{ issue: 3125, author: OWNER, at: "2026-12-05T13:00:00Z", body: "Hold: waiting", edited: false }]);
    // A comment with no body is refused rather than read as one that declares nothing.
    const editedNode = { ...node, timelineItems: { pageInfo: { hasNextPage: false }, nodes: [{ __typename: "IssueComment", createdAt: "2026-12-05T13:00:00Z", lastEditedAt: "2026-12-05T13:01:00Z", author: { login: OWNER }, body: "Hold: x" }] } };
    const er = boardWritesOf(editedNode);
    expect("comments" in er && er.comments[0]?.edited).toBe(true);
    const bad = { ...node, timelineItems: { pageInfo: { hasNextPage: false }, nodes: [{ __typename: "IssueComment", createdAt: "2026-12-05T13:00:00Z" }] } };
    expect("why" in boardWritesOf(bad)).toBe(true);
  });
});

describe("#3789: the workflow", () => {
  const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "board-hold.yml"), "utf-8");

  test("runs on a created comment, skips pull requests, and runs the script", () => {
    expect(yml).toMatch(/issue_comment:\s*\n\s*types: \[created\]/);
    expect(yml).toContain("!github.event.issue.pull_request");
    expect(yml).toContain("bun scripts/board-hold.ts");
  });

  test("the comment body reaches the script through the environment, never a run line", () => {
    expect(yml.indexOf("run: |")).toBeGreaterThan(-1);
    // Every `run:` block, not just the first: none may interpolate an expression.
    const runs = yml.split(/^\s*run: \|\n/m).slice(1).map(s => s.split(/^\s{0,6}- /m)[0]!);
    expect(runs.length).toBeGreaterThan(0);
    for (const r of runs) expect(r).not.toContain("${{");
    expect(yml).toContain("COMMENT_BODY: ${{ github.event.comment.body }}");
  });

  test("it writes with the pipeline's project token, not the built-in one", () => {
    expect(yml).toContain("GH_TOKEN: ${{ secrets.RUNGATE_PROJECT_TOKEN }}");
  });

  test("a newline in a reason cannot start a workflow command in the run log", async () => {
    const f = fakeDeps({ labelId: "L", itemId: "I" });
    const out = await applyHold(input("Hold: x\n::stop-commands::tok"), f.deps);
    expect(out.status === "applied" && out.message).not.toMatch(/[\r\n]/);
  });

  test("the concurrency group is per issue, so one issue's runs cannot drop another issue's pending run", () => {
    expect(yml).toMatch(/group: board-hold-\$\{\{ github\.event\.issue\.number \}\}/);
    expect(yml).toContain("cancel-in-progress: false");
  });

  test("the `if:` filter and the parser agree on what begins a hold comment", () => {
    const m = /startsWith\(github\.event\.comment\.body, '([^']+)'\) \|\| startsWith\(github\.event\.comment\.body, '([^']+)'\)/.exec(yml);
    expect(m?.slice(1)).toEqual(["Hold:", "Unhold:"]);
    for (const w of [" Hold: x", "\nUnhold: x"]) expect(parseHoldComment(w)).toBeNull();
  });
});

describe("#3789: the live deps, against a fake graphql", () => {
  const PROJECT = "PVT_board";
  function fake(issue: Record<string, unknown> | null, label: { id: string } | null = { id: "LA_1" }) {
    const calls: { q: string; v: Record<string, unknown> }[] = [];
    const graphql = async (q: string, v: Record<string, unknown>) => {
      calls.push({ q, v });
      return { repository: { label, issue } };
    };
    return { calls, deps: liveDeps("acme/widgets", PROJECT, graphql) };
  }
  const issueNode = (over: Record<string, unknown> = {}) => ({
    id: "I_1",
    state: "OPEN",
    labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "Engine" }] },
    projectItems: {
      pageInfo: { hasNextPage: false },
      nodes: [
        { id: "PVTI_other", project: { id: "PVT_other" } },
        { id: "PVTI_mine", project: { id: PROJECT } },
      ],
    },
    ...over,
  });

  test("read asks for the label, the issue's labels and its cards, and picks the card on the configured project", async () => {
    const f = fake(issueNode());
    const t = await f.deps.read(3125, HOLD_LABEL);
    expect(t).toEqual({ issueId: "I_1", labelId: "LA_1", labeled: false, itemId: "PVTI_mine", closed: false });
    expect(f.calls[0]!.v).toEqual({ owner: "acme", name: "widgets", number: 3125, label: HOLD_LABEL });
    for (const part of ["label(name:$label)", "labels(first:100)", "projectItems(first:50)", "project{ id }"]) {
      expect(f.calls[0]!.q).toContain(part);
    }
  });

  test("read sees an existing label without case, a missing label, and a card on no configured project", async () => {
    const labelled = fake(issueNode({ labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "Helm-Hold" }] } }));
    expect((await labelled.deps.read(1, HOLD_LABEL)).labeled).toBe(true);
    const none = fake(issueNode({ projectItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: "x", project: { id: "PVT_other" } }] } }), null);
    const t = await none.deps.read(1, HOLD_LABEL);
    expect(t.itemId).toBeNull();
    expect(t.labelId).toBeNull();
  });

  test("read refuses a missing issue and a truncated page rather than reading it as 'not labelled'", async () => {
    await expect(fake(null).deps.read(1, HOLD_LABEL)).rejects.toThrow(/was not found/);
    const long = fake(issueNode({ labels: { pageInfo: { hasNextPage: true }, nodes: [] } }));
    await expect(long.deps.read(1, HOLD_LABEL)).rejects.toThrow(/past one page/);
  });

  test("setLabel adds with addLabelsToLabelable and removes with removeLabelsFromLabelable, by node id", async () => {
    const f = fake(issueNode());
    const target: HoldTarget = { issueId: "I_1", labelId: "LA_1", labeled: false, itemId: "PVTI_mine", closed: false };
    await f.deps.setLabel(target, true);
    await f.deps.setLabel(target, false);
    expect(f.calls[0]!.q).toContain("addLabelsToLabelable");
    expect(f.calls[1]!.q).toContain("removeLabelsFromLabelable");
    for (const c of f.calls) expect(c.v).toEqual({ id: "I_1", labels: ["LA_1"] });
  });
});

describe("#3789: scripts/hand-edits.ts end to end with a Hold comment on the timeline", () => {
  const BOT_ = "rungate-bot";
  const since = "2026-11-18T10:00:00Z";
  const REPO_ = `${OWNER}/widgets`;
  const actor = (login: string) => ({ __typename: "User", login });
  function source(events: Record<string, unknown>[]) {
    return (): HandEditsSource => ({
      graphql: async (q, v) => {
        if (q.includes("milestones(")) {
          return {
            repository: {
              milestones: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ title: "Convergence Phase 1", issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ number: 3125 }] } }],
              },
            },
          };
        }
        void v;
        return {
          repository: {
            issue: {
              number: 3125,
              createdAt: "2026-11-01T00:00:00Z",
              userContentEdits: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: events },
            },
          },
        };
      },
      repoEvents: async page => (page === 1 ? [{ event: "labeled", created_at: "2020-01-01T00:00:00Z", issue: { number: 1 } }] : []),
    });
  }
  const run = (events: Record<string, unknown>[], holdLabels: string[]) =>
    main(["--prefix", "Convergence", "--repo", REPO_], { source: source(events), identity: { account: BOT_, since }, holdLabels });
  const base = { __typename: "ProjectV2ItemStatusChangedEvent", createdAt: "2026-11-18T10:00:00Z", actor: actor(BOT_), status: "Ready" };
  const comment = { __typename: "IssueComment", createdAt: "2026-12-05T13:00:00Z", author: { login: OWNER }, body: "Hold: waiting on Jason" };
  const heldBy = (who: string) => [
    { __typename: "LabeledEvent", createdAt: "2026-12-05T13:00:20Z", actor: actor(who), label: { name: HOLD_LABEL } },
    { __typename: "ProjectV2ItemStatusChangedEvent", createdAt: "2026-12-05T13:00:30Z", actor: actor(who), status: "Backlog" },
  ];

  test("MET with the comment and the owner's own writes; SHORT without the comment, without a configured label, or by another person", async () => {
    const met = await run([base, comment, ...heldBy(OWNER)], LABELS);
    expect(met.code).toBe(0);
    expect(met.lines.join("\n")).toContain("MET");
    const bare = await run([base, ...heldBy(OWNER)], LABELS);
    expect(bare.code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(bare.lines.join("\n")).toContain("2 hand edit(s)");
    expect((await run([base, comment, ...heldBy(OWNER)], [])).code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect((await run([base, comment, ...heldBy("stranger")], LABELS)).code).toBe(HAND_EDITS_REFUSAL_EXIT);
  });
});
