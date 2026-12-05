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
import { EXIT_REFUSED, report } from "../scripts/board-hold";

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
    expect(parseHoldComment("  Hold:data not landed\nsecond line")).toEqual({ kind: "hold", reason: "data not landed\nsecond line" });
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
  const t: HoldTarget = { issueId: "I_1", labelId: "L_1", labeled: false, itemId: "PVTI_1", ...target };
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
  const hold: IssueCommentRead = { issue: 3125, author: OWNER, at: "2026-12-05T13:00:00Z", body: "Hold: waiting on Jason" };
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

  test("a comment by somebody who may not hold excuses nothing", () => {
    expect(handEditVerdict(writes, ID, null, ctx([{ ...hold, author: "stranger" }])).status).toBe("short");
    expect(handEditVerdict(writes, ID, null, ctx([{ ...hold, author: null }])).status).toBe("short");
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
    expect("comments" in r && r.comments).toEqual([{ issue: 3125, author: OWNER, at: "2026-12-05T13:00:00Z", body: "Hold: waiting" }]);
    // A comment with no body is refused rather than read as one that declares nothing.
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
    const run = yml.slice(yml.indexOf("run: |"));
    expect(run).not.toContain("${{");
    expect(yml).toContain("COMMENT_BODY: ${{ github.event.comment.body }}");
  });

  test("it writes with the pipeline's project token, not the built-in one", () => {
    expect(yml).toContain("GH_TOKEN: ${{ secrets.RUNGATE_PROJECT_TOKEN }}");
  });
});
