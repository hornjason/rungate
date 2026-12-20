import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  boardWritesOf,
  excuseHoldRunWrites,
  handEditVerdict,
  holdRunMarker,
  isPersonWrite,
  fleetWriteMarker,
  parseFleetWriteMarker,
  parseHoldRunMarker,
  type BoardWrite,
} from "../lib/hand-edits";

/**
 * #1722: the hand-edit reading SC-2625 is measured by.
 *
 * Jason's decision of 2026-11-17 is that the pipeline writes as its own
 * account, `rungate-bot`, so any board write made by a person can be named
 * as a hand edit. The measure starts once a board write is seen signed by
 * that account. These cases are the failure matrix, written before the
 * reader:
 *
 *  1. no pipeline account configured → UNMEASURED, never a default
 *  2. the account has not written yet → UNMEASURED (the window is not open)
 *  3. a person's write before the window opens → not counted
 *  4. a person's write after it opens → SHORT, named
 *  5. a Bot's write (`github-actions`, the project automation) → not a person
 *  6. the pipeline account's own writes → not a person
 *  7. a write with no actor (a deleted account) → counted, as unattributed
 *  8. logins compare without case, as GitHub's do
 *  9. an account whose login merely starts with the bot's is a person
 * 10. a population that could not be read → UNMEASURED, with its reason
 * 11. the issue's original body is its creation, not an edit
 * 12. a page that was cut, or a write with no time → unreadable, not empty
 */

const BOT = "rungate-bot";

/**
 * A write signed by the pipeline account is made as a pipeline run's write
 * (`holdRun` set: a Bot's marker accounts for it) unless the case says
 * otherwise with `holdRun: undefined` (#4227). Every other actor's write
 * carries no run evidence, as GitHub records it.
 */
function write(over: Partial<BoardWrite> = {}): BoardWrite {
  const w: BoardWrite = {
    issue: 9001,
    kind: "milestoned",
    detail: "Convergence Phase 1",
    actor: BOT,
    actorType: "User",
    at: "2026-11-18T10:00:00Z",
    ...over,
  };
  if (!("holdRun" in over) && w.actor !== null && w.actor.toLowerCase() === BOT) w.holdRun = "1";
  return w;
}

describe("#1722: who counts as a person", () => {
  test("a User other than the pipeline account is a person; Bots and an accounted-for account write are not", () => {
    expect(isPersonWrite(write({ actor: "hornjason" }), BOT)).toBe(true);
    expect(isPersonWrite(write({ actor: "github-actions", actorType: "Bot" }), BOT)).toBe(false);
    expect(isPersonWrite(write({ actor: "github-project-automation", actorType: "Bot" }), BOT)).toBe(false);
    expect(isPersonWrite(write({ actor: BOT }), BOT)).toBe(false);
  });

  test("logins compare without case, and a longer login is somebody else", () => {
    expect(isPersonWrite(write({ actor: "Rungate-Bot" }), BOT)).toBe(false);
    expect(isPersonWrite(write({ actor: "rungate-bot2" }), BOT)).toBe(true);
    expect(isPersonWrite(write({ actor: "rungate-bo" }), BOT)).toBe(true);
  });

  // #4227: every agent session signs as the pipeline account, so the signer alone proves nothing.
  test("a write signed by the pipeline account that no run accounts for is a hand edit", () => {
    expect(isPersonWrite(write({ actor: BOT, holdRun: undefined }), BOT)).toBe(true);
    expect(isPersonWrite(write({ actor: "Rungate-Bot", holdRun: undefined }), BOT)).toBe(true);
  });

  test("a write with no actor is counted: nothing shows the pipeline made it", () => {
    expect(isPersonWrite(write({ actor: null, actorType: null }), BOT)).toBe(true);
  });
});

describe("#1722: the verdict", () => {
  const SINCE = "2026-11-18T10:00:00Z";
  const ID = { account: BOT, since: SINCE };

  test("#3423: a since written with an offset compares as an instant, not as a string", () => {
    const id = { account: BOT, since: "2026-11-22T19:27:32+02:00" };
    const v = handEditVerdict(
      [
        write({ at: "2026-11-22T20:00:00Z" }),
        write({ kind: "body edited", detail: "", actor: "someone", at: "2026-11-22T18:30:00Z" }),
      ],
      id,
      null,
    );
    expect(v.status).toBe("short");
  });

  test("no pipeline account is UNMEASURED, and says which key to set", () => {
    const v = handEditVerdict([write()], { account: null, since: SINCE }, null);
    expect(v.status).toBe("unmeasured");
    expect(v.status === "unmeasured" && v.why).toContain("board.pipelineAccount");
  });

  test("no start time, or one that is not a time, is UNMEASURED, and says which key to set", () => {
    for (const since of [null, "yesterday"]) {
      const v = handEditVerdict([write()], { account: BOT, since }, null);
      expect(v.status, String(since)).toBe("unmeasured");
      expect(v.status === "unmeasured" && v.why, String(since)).toContain("board.pipelineSince");
    }
  });

  test("a population that was not read is UNMEASURED with its reason", () => {
    const v = handEditVerdict(null, ID, "the token cannot read project-board events");
    expect(v).toEqual({ status: "unmeasured", why: "the token cannot read project-board events" });
  });

  test("until the account writes since the start, the window is not open and nothing is certified", () => {
    const bot = handEditVerdict([write({ actor: "github-actions", actorType: "Bot" })], ID, null);
    expect(bot.status === "unmeasured" && bot.why).toContain("no board write signed by rungate-bot since");
    // A write by the account BEFORE the start does not open it either.
    const early = handEditVerdict([write({ at: "2026-11-17T00:00:00Z" })], ID, null);
    expect(early.status).toBe("unmeasured");
  });

  test("a person's write before the start is history, not a hand edit", () => {
    const v = handEditVerdict([write({ actor: "hornjason", at: "2026-11-17T09:00:00Z" }), write()], ID, null);
    expect(v).toEqual({ status: "met", since: SINCE, read: 2 });
  });

  test("a person's write after the start is named: issue, write, actor and time", () => {
    const v = handEditVerdict(
      [
        write(),
        write({ issue: 9002, kind: "labeled", detail: "engine", actor: "hornjason", at: "2026-11-18T11:00:00Z" }),
        write({ issue: 9003, kind: "labeled", detail: "engine", actor: "github-actions", actorType: "Bot", at: "2026-11-18T12:00:00Z" }),
      ],
      ID,
      null,
    );
    expect(v.status).toBe("short");
    expect(v.status === "short" && v.edits).toEqual(["#9002 labeled engine — by hornjason at 2026-11-18T11:00:00Z"]);
  });

  test("a write at the same instant as the start is inside the window", () => {
    const v = handEditVerdict([write(), write({ actor: "hornjason", at: SINCE })], ID, null);
    expect(v.status).toBe("short");
  });

  /**
   * Round 3 of #2388. The window used to open at the account's earliest
   * write among the issues read now. With the pipeline's first write on an
   * issue that has since left the family, the window opened at a LATER
   * pipeline write. A hand edit in between then read as history.
   */
  test("a hand edit after the start but before the account's first write that was read is still named", () => {
    const v = handEditVerdict(
      [write({ actor: "hornjason", at: "2026-11-18T11:00:00Z" }), write({ at: "2026-11-18T12:00:00Z" })],
      ID,
      null,
    );
    expect(v.status === "short" && v.edits).toEqual([
      "#9001 milestoned Convergence Phase 1 — by hornjason at 2026-11-18T11:00:00Z",
    ]);
  });

  test("an unattributed write after the start is named as such", () => {
    const v = handEditVerdict([write(), write({ actor: null, actorType: null, at: "2026-11-18T11:00:00Z" })], ID, null);
    expect(v.status === "short" && v.edits).toEqual([
      "#9001 milestoned Convergence Phase 1 — by an unattributed actor at 2026-11-18T11:00:00Z",
    ]);
  });
});

describe("#1722: reading one issue's writes", () => {
  const node = (over: Record<string, unknown> = {}) => ({
    number: 9001,
    createdAt: "2026-11-16T00:00:00Z",
    userContentEdits: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    ...over,
  });

  test("each event type becomes one write with its detail", () => {
    const r = boardWritesOf(
      node({
        timelineItems: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            { __typename: "MilestonedEvent", createdAt: "t1", actor: { __typename: "Bot", login: "github-actions" }, milestoneTitle: "Convergence Phase 1" },
            { __typename: "UnlabeledEvent", createdAt: "t2", actor: { __typename: "User", login: "hornjason" }, label: { name: "engine" } },
            { __typename: "BlockedByAddedEvent", createdAt: "t3", actor: { __typename: "Bot", login: "github-actions" }, blockingIssue: { number: 9000 } },
            { __typename: "BlockingRemovedEvent", createdAt: "t4", actor: { __typename: "User", login: "hornjason" }, blockedIssue: { number: 9005 } },
            { __typename: "RenamedTitleEvent", createdAt: "t5", actor: { __typename: "User", login: "hornjason" }, previousTitle: "a", currentTitle: "b" },
            { __typename: "ProjectV2ItemStatusChangedEvent", createdAt: "t6", actor: { __typename: "User", login: BOT }, status: "Ready" },
          ],
        },
      }),
    );
    expect("writes" in r && r.writes.map(w => `${w.kind} ${w.detail} ${w.actor}`)).toEqual([
      "milestoned Convergence Phase 1 github-actions",
      "unlabeled engine hornjason",
      "blocked-by added #9000 github-actions",
      "blocking removed #9005 hornjason",
      'renamed "a" → "b" hornjason',
      "project status Ready rungate-bot",
    ]);
  });

  test("the original body is the issue's creation; only later revisions are edits", () => {
    const r = boardWritesOf(
      node({
        userContentEdits: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            { editedAt: "2026-11-18T11:00:00Z", editor: { __typename: "User", login: "hornjason" } },
            { editedAt: "2026-11-16T00:00:00Z", editor: { __typename: "User", login: "hornjason" } },
          ],
        },
      }),
    );
    expect("writes" in r && r.writes).toEqual([
      { issue: 9001, kind: "body edited", detail: "", actor: "hornjason", actorType: "User", at: "2026-11-18T11:00:00Z" },
    ]);
  });

  test("a cut edit list, a write with no time, or an event type it does not know is unreadable, never empty", () => {
    const cut = boardWritesOf(node({ userContentEdits: { pageInfo: { hasNextPage: true, endCursor: "x" }, nodes: [] } }));
    expect("why" in cut && cut.why).toContain("#9001");
    const cutTimeline = boardWritesOf(node({ timelineItems: { pageInfo: { hasNextPage: true, endCursor: "x" }, nodes: [] } }));
    expect("why" in cutTimeline && cutTimeline.why).toContain("timeline was not read to the end");
    const untimed = boardWritesOf(
      node({ timelineItems: { pageInfo: { hasNextPage: false }, nodes: [{ __typename: "LabeledEvent", actor: null, label: { name: "x" } }] } }),
    );
    expect("why" in untimed && untimed.why).toContain("no time");
    const unknown = boardWritesOf(
      node({ timelineItems: { pageInfo: { hasNextPage: false }, nodes: [{ __typename: "SomethingNewEvent", createdAt: "t" }] } }),
    );
    expect("why" in unknown && unknown.why).toContain("SomethingNewEvent");
    expect("why" in boardWritesOf(null)).toBe(true);
    const noNumber = boardWritesOf(
      node({
        timelineItems: {
          pageInfo: { hasNextPage: false },
          nodes: [{ __typename: "BlockedByAddedEvent", createdAt: "t", actor: null, blockingIssue: null }],
        },
      }),
    );
    expect("why" in noNumber && noNumber.why).toContain("does not say what it wrote");
  });
});

/**
 * #3794: under the owner's token a Hold:/Unhold: run's writes carry the owner's
 * login. The run is told from a person by the marker it leaves (a comment
 * `github-actions` signs after a successful write), never by actor and time.
 * Rows: the three review findings of #3790, plus a forged marker.
 */
describe("#3794: a hold run's own writes under the owner's token", () => {
  const OWNER = "hornjason";
  const ID = { account: BOT, since: "2026-11-18T10:00:00Z" };
  const pageOf = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
  const label = (at: string, actor = OWNER) => ({
    __typename: "LabeledEvent",
    createdAt: at,
    actor: { __typename: "User", login: actor },
    label: { name: "helm-hold" },
  });
  const status = (at: string) => ({
    __typename: "ProjectV2ItemStatusChangedEvent",
    createdAt: at,
    actor: { __typename: "User", login: OWNER },
    status: "Backlog",
  });
  const marker = (at: string, wrote: string[], by = { __typename: "Bot", login: "github-actions" }) => ({
    __typename: "IssueComment",
    createdAt: at,
    author: by,
    body: holdRunMarker("123", wrote),
  });
  const piped = write({ kind: "milestoned", at: "2026-11-18T10:30:00Z" }); // opens the window
  const verdictOf = (nodes: unknown[]) => {
    const r = boardWritesOf({
      number: 9001,
      createdAt: "2026-11-16T00:00:00Z",
      userContentEdits: pageOf([]),
      timelineItems: pageOf(nodes),
    });
    if (!("writes" in r)) throw new Error(r.why);
    return handEditVerdict([piped, ...r.writes], ID, null);
  };
  const LISTED = ["labeled helm-hold", "project status Backlog"];

  test("a successful run's label and Status writes under the owner's login are not hand edits", () => {
    const v = verdictOf([label("2026-12-05T10:00:00Z"), status("2026-12-05T10:00:05Z"), marker("2026-12-05T10:00:09Z", LISTED)]);
    expect(v.status).toBe("met");
  });

  test("the owner's hand label near their own Hold: with no marker is a hand edit", () => {
    const v = verdictOf([label("2026-12-05T10:00:00Z")]);
    expect(v.status === "short" && v.edits).toEqual(["#9001 labeled helm-hold — by hornjason at 2026-12-05T10:00:00Z"]);
  });

  test("a refused or red run leaves no marker, so its label write is a hand edit", () => {
    // The run labelled, then the move was refused: the script exited non-zero and posted nothing.
    const v = verdictOf([label("2026-12-05T10:00:00Z"), status("2026-12-05T10:00:05Z")]);
    expect(v.status === "short" && v.edits.length).toBe(2);
  });

  test("a marker a person posts excuses nothing: only the Bot's counts", () => {
    const v = verdictOf([
      label("2026-12-05T10:00:00Z"),
      marker("2026-12-05T10:00:09Z", ["labeled helm-hold"], { __typename: "User", login: OWNER }),
    ]);
    expect(v.status).toBe("short");
  });

  test("a marker the Bot posted and a person then edited excuses nothing", () => {
    const edited = { ...marker("2026-12-05T10:00:09Z", ["labeled helm-hold"]), lastEditedAt: "2026-12-05T10:05:00Z" };
    expect(verdictOf([label("2026-12-05T10:00:00Z"), edited]).status).toBe("short");
    const untouched = { ...marker("2026-12-05T10:00:09Z", ["labeled helm-hold"]), lastEditedAt: null };
    expect(verdictOf([label("2026-12-05T10:00:00Z"), untouched]).status).toBe("met");
  });

  test("a marker excuses only what it lists, once each, and only just before it", () => {
    const hand = verdictOf([
      label("2026-12-05T10:00:00Z"),
      label("2026-12-05T10:00:03Z"), // a second hand label beside the run's one
      marker("2026-12-05T10:00:09Z", ["labeled helm-hold"]),
    ]);
    expect(hand.status === "short" && hand.edits.length).toBe(1);
    const unlisted = verdictOf([status("2026-12-05T10:00:05Z"), marker("2026-12-05T10:00:09Z", ["labeled helm-hold"])]);
    expect(unlisted.status).toBe("short");
    const stale = verdictOf([label("2026-12-05T09:00:00Z"), marker("2026-12-05T10:00:09Z", ["labeled helm-hold"])]);
    expect(stale.status).toBe("short");
  });

  test("a marker for another issue's run excuses nothing here", () => {
    const writes = [write({ issue: 9002, kind: "labeled", detail: "helm-hold", actor: OWNER, at: "2026-12-05T10:00:00Z" })];
    const out = excuseHoldRunWrites(writes, [{ issue: 9001, run: "1", wrote: ["labeled helm-hold"], at: "2026-12-05T10:00:05Z" }]);
    expect(isPersonWrite(out[0]!, BOT)).toBe(true);
  });

  test("the marker round-trips, and prose that merely mentions it is not one", () => {
    expect(parseHoldRunMarker(holdRunMarker("77", LISTED))).toEqual({ run: "77", wrote: LISTED });
    expect(parseHoldRunMarker(`see ${holdRunMarker("77", LISTED)}`)).toBeNull();
    expect(parseHoldRunMarker(undefined)).toBeNull();
  });
});

/**
 * #4227 (SC-2625): every agent session signs as `rungate-bot`, so a write by
 * the pipeline account is the pipeline's only when a run's marker accounts
 * for it. Rows: the issue's four "How we will know" lines, and a marker the
 * agent's own account posts.
 */
describe("#4227: a pipeline-account write counts as the pipeline's only when a run accounts for it", () => {
  const SINCE = "2026-12-05T05:19:29Z";
  const ID = { account: BOT, since: SINCE };
  const pageOf = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
  const OPENER = write({ at: "2026-12-06T10:00:00Z" }); // a run-accounted pipeline write: opens the window
  const AGENT_EDIT = "2026-12-09T12:00:00Z";
  const issueOf = (nodes: unknown[], edits: unknown[]) => {
    const r = boardWritesOf({
      number: 4194,
      createdAt: "2026-12-01T00:00:00Z",
      userContentEdits: pageOf(edits),
      timelineItems: pageOf(nodes),
    });
    if (!("writes" in r)) throw new Error(r.why);
    return handEditVerdict([OPENER, ...r.writes], ID, null);
  };
  const bodyEdit = (editor: { __typename: string; login: string }, at = AGENT_EDIT) => ({ editedAt: at, editor });
  const AS_BOT = { __typename: "User", login: BOT };
  const marker = (at: string, wrote: string[], by = { __typename: "Bot", login: "github-actions" }) => ({
    __typename: "IssueComment",
    createdAt: at,
    author: by,
    body: holdRunMarker("555", wrote),
  });

  test("a body edit signed rungate-bot that no run accounts for reads SHORT and names the write", () => {
    const v = issueOf([], [bodyEdit(AS_BOT)]);
    expect(v.status).toBe("short");
    expect(v.status === "short" && v.edits).toEqual([
      `#4194 body edited — by rungate-bot (the pipeline account; no pipeline run accounts for it) at ${AGENT_EDIT}`,
    ]);
  });

  test("the same write inside a run that accounts for it still reads as the pipeline's", () => {
    const v = issueOf([marker("2026-12-09T12:00:30Z", ["body edited"])], [bodyEdit(AS_BOT)]);
    expect(v.status).toBe("met");
  });

  test("a marker comment the pipeline account itself signs accounts for nothing", () => {
    const forged = marker("2026-12-09T12:00:30Z", ["body edited"], AS_BOT);
    expect(issueOf([forged], [bodyEdit(AS_BOT)]).status).toBe("short");
  });

  test("an owner-account edge still reads as a hand edit", () => {
    const edge = {
      __typename: "BlockedByAddedEvent",
      createdAt: "2026-12-09T13:00:00Z",
      actor: { __typename: "User", login: "hornjason" },
      blockingIssue: { number: 3555 },
    };
    const v = issueOf([edge], []);
    expect(v.status === "short" && v.edits).toEqual(["#4194 blocked-by added #3555 — by hornjason at 2026-12-09T13:00:00Z"]);
  });

  test("a label the pipeline account puts on in a workflow that posts no marker reads SHORT, naming the ambiguity", () => {
    // adr-accepted, board-ready, phase-order, specs-placed and criterion-label write as the account
    // and post no run marker; their writes read as unaccounted until they do.
    const label = {
      __typename: "LabeledEvent",
      createdAt: "2026-12-09T14:00:00Z",
      actor: { __typename: "User", login: BOT },
      label: { name: "engine" },
    };
    const v = issueOf([label], []);
    expect(v.status).toBe("short");
    expect(v.status === "short" && v.edits).toEqual([
      "#4194 labeled engine — by rungate-bot (the pipeline account; no pipeline run accounts for it) at 2026-12-09T14:00:00Z",
    ]);
  });

  test("with no run-accounted write, the window is not open and the reading is never MET", () => {
    const only = write({ holdRun: undefined, at: AGENT_EDIT });
    expect(handEditVerdict([only], ID, null).status).toBe("short");
    // Nothing but a bot's write that is not the account's: no pipeline run has been seen, so no certificate.
    const v = handEditVerdict([write({ actor: "github-actions", actorType: "Bot" })], ID, null);
    expect(v.status).toBe("unmeasured");
    expect(v.status === "unmeasured" && v.why).toContain("that a pipeline run accounts for");
  });
});

/**
 * #4228: a `Blocked-by:` / `Unblocked-by:` run's edge writes are excused by
 * the marker it leaves, like a hold run's. Six agent edges (#3555, #3525
 * against #4144; #3693 against #4145) read SHORT on 2026-12-09 for want of one.
 */
describe("#4228: an edge a run wrote and left a marker for", () => {
  const OWNER = "hornjason";
  const ID = { account: BOT, since: "2026-11-18T10:00:00Z" };
  const pageOf = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
  const edge = (typename: string, field: string, n: number, at: string, actor = OWNER) => ({
    __typename: typename,
    createdAt: at,
    actor: { __typename: "User", login: actor },
    [field]: { number: n },
  });
  const added = (at: string, actor = OWNER) => edge("BlockedByAddedEvent", "blockingIssue", 4144, at, actor);
  const marker = (at: string, wrote: string[], by = { __typename: "Bot", login: "github-actions" }) => ({
    __typename: "IssueComment",
    createdAt: at,
    author: by,
    body: holdRunMarker("321", wrote),
  });
  const piped = write({ kind: "milestoned", at: "2026-11-18T10:30:00Z" }); // opens the window
  const verdictOf = (nodes: unknown[]) => {
    const r = boardWritesOf({
      number: 3555,
      createdAt: "2026-11-16T00:00:00Z",
      userContentEdits: pageOf([]),
      timelineItems: pageOf(nodes),
    });
    if (!("writes" in r)) throw new Error(r.why);
    return handEditVerdict([piped, ...r.writes], ID, null);
  };

  test("an edge whose run's marker lists it is the pipeline's, not a hand edit", () => {
    const v = verdictOf([added("2026-12-09T10:00:00Z"), marker("2026-12-09T10:00:04Z", ["blocked-by added #4144"])]);
    expect(v.status).toBe("met");
  });

  test("the blocker's mirror event, `blocking added #N`, is excused by its own marker", () => {
    const mirror = edge("BlockingAddedEvent", "blockedIssue", 3555, "2026-12-09T10:00:00Z");
    expect(verdictOf([mirror, marker("2026-12-09T10:00:04Z", ["blocking added #3555"])]).status).toBe("met");
    expect(verdictOf([mirror]).status).toBe("short");
  });

  test("the same edge with no marker is a hand edit, and is named", () => {
    const v = verdictOf([added("2026-12-09T10:00:00Z")]);
    expect(v.status === "short" && v.edits).toEqual(["#3555 blocked-by added #4144 — by hornjason at 2026-12-09T10:00:00Z"]);
  });

  test("a marker listing a different edge, or a removal, excuses nothing", () => {
    expect(verdictOf([added("2026-12-09T10:00:00Z"), marker("2026-12-09T10:00:04Z", ["blocked-by added #9999"])]).status).toBe("short");
    expect(verdictOf([added("2026-12-09T10:00:00Z"), marker("2026-12-09T10:00:04Z", ["blocked-by removed #4144"])]).status).toBe("short");
  });

  test("a marker a person posts excuses no edge", () => {
    const forged = marker("2026-12-09T10:00:04Z", ["blocked-by added #4144"], { __typename: "User", login: OWNER });
    expect(verdictOf([added("2026-12-09T10:00:00Z"), forged]).status).toBe("short");
  });

  test("a marker lists only kinds a run writes: a title edit it names is still a hand edit", () => {
    // `milestoned` joined the kinds a marker may excuse in #4852; a rename never did.
    const ms = { __typename: "MilestonedEvent", createdAt: "2026-12-09T10:00:00Z", actor: { __typename: "User", login: OWNER }, milestoneTitle: "X" };
    expect(verdictOf([ms, marker("2026-12-09T10:00:04Z", ["milestoned X"])]).status).toBe("met");
    expect(verdictOf([ms, marker("2026-12-09T10:00:04Z", ["titled X"])]).status).toBe("short");
  });

  test("a mutant that drops the edge kinds from the marker excuse reads the first case SHORT", async () => {
    const src = readFileSync(join(import.meta.dir, "..", "lib", "hand-edits.ts"), "utf8");
    const needle = "  ...EDGE_WRITE_KINDS,\n";
    expect(src.split(needle).length - 1).toBe(1);
    const dir = mkdtempSync(join(tmpdir(), "hand-edits-mutant-"));
    try {
      const file = join(dir, "hand-edits.ts");
      writeFileSync(file, src.replace(needle, ""));
      const mutant = (await import(file)) as typeof import("../lib/hand-edits");
      const w = write({ kind: "blocked-by added", detail: "#4144", actor: OWNER, actorType: "User", holdRun: undefined, at: "2026-12-09T10:00:00Z", issue: 3555 });
      const m = { issue: 3555, run: "321", wrote: ["blocked-by added #4144"], at: "2026-12-09T10:00:04Z" };
      expect(isPersonWrite(excuseHoldRunWrites([w], [m])[0]!, BOT)).toBe(false);
      expect(mutant.isPersonWrite(mutant.excuseHoldRunWrites([w], [m])[0]!, BOT)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * #4670: dispatch's `worker:<name>` label and In progress move, signed by the
 * pipeline account, are the pipeline's only when a run's marker lists them.
 * Covers SC-2625 for the dispatch kinds (SPEC-TO-BOARD-PIPELINE-SPEC.md).
 */
describe("#4670: a dispatch start a run wrote and left a marker for", () => {
  const ID = { account: BOT, since: "2026-12-05T05:19:29Z" };
  const pageOf = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
  const AS_BOT = { __typename: "User", login: BOT };
  const labeled = (at: string) => ({ __typename: "LabeledEvent", createdAt: at, actor: AS_BOT, label: { name: "worker:rg-w540" } });
  const moved = (at: string) => ({ __typename: "ProjectV2ItemStatusChangedEvent", createdAt: at, actor: AS_BOT, status: "In progress" });
  const marker = (at: string, wrote: string[], by = { __typename: "Bot", login: "github-actions" }) => ({
    __typename: "IssueComment",
    createdAt: at,
    author: by,
    body: holdRunMarker("777", wrote),
  });
  const START = ["labeled worker:rg-w540", "project status In progress"];
  const piped = write({ kind: "milestoned", at: "2026-12-10T00:00:00Z" }); // opens the window
  const verdictOf = (nodes: unknown[]) => {
    const r = boardWritesOf({ number: 9001, createdAt: "2026-12-01T00:00:00Z", userContentEdits: pageOf([]), timelineItems: pageOf(nodes) });
    if (!("writes" in r)) throw new Error(r.why);
    return handEditVerdict([piped, ...r.writes], ID, null);
  };

  test("the label and the move inside a marked run are not hand edits", () => {
    const v = verdictOf([labeled("2026-12-14T10:00:00Z"), moved("2026-12-14T10:00:03Z"), marker("2026-12-14T10:00:06Z", START)]);
    expect(v.status).toBe("met");
  });

  test("the same writes with no marker are counted, each named", () => {
    const v = verdictOf([labeled("2026-12-14T10:00:00Z"), moved("2026-12-14T10:00:03Z")]);
    expect(v.status === "short" && v.edits.map(e => e.split(" — ")[0])).toEqual([
      "#9001 labeled worker:rg-w540",
      "#9001 project status In progress",
    ]);
  });

  test("a marker excuses only the kinds it names, and not a write outside its run's window", () => {
    const onlyLabel = verdictOf([labeled("2026-12-14T10:00:00Z"), moved("2026-12-14T10:00:03Z"), marker("2026-12-14T10:00:06Z", ["labeled worker:rg-w540"])]);
    expect(onlyLabel.status === "short" && onlyLabel.edits).toHaveLength(1);
    expect(onlyLabel.status === "short" && onlyLabel.edits[0]).toContain("project status In progress");
    const stale = verdictOf([labeled("2026-12-14T09:00:00Z"), moved("2026-12-14T09:00:03Z"), marker("2026-12-14T10:00:06Z", START)]);
    expect(stale.status === "short" && stale.edits).toHaveLength(2);
    // A kind outside the excusable set is a person's even when a marker names it.
    const ms = write({ issue: 9001, kind: "title edited", detail: "X", at: "2026-12-14T10:00:00Z", holdRun: undefined });
    const out = excuseHoldRunWrites([ms], [{ issue: 9001, run: "777", wrote: ["title edited X"], at: "2026-12-14T10:00:05Z" }]);
    expect(isPersonWrite(out[0]!, BOT)).toBe(true);
  });

  test("a person's marker, and another worker's label, excuse nothing", () => {
    const forged = verdictOf([labeled("2026-12-14T10:00:00Z"), marker("2026-12-14T10:00:06Z", ["labeled worker:rg-w540"], { __typename: "User", login: BOT })]);
    expect(forged.status).toBe("short");
    const other = verdictOf([labeled("2026-12-14T10:00:00Z"), marker("2026-12-14T10:00:06Z", ["labeled worker:rg-w999"])]);
    expect(other.status).toBe("short");
  });
});

/**
 * #4852: a filing's `engine` label and milestone, written by the run
 * `board-file.yml` starts, are the pipeline's only when that run's marker lists
 * them. Covers SC-2625 for the filing kinds (SPEC-TO-BOARD-PIPELINE-SPEC.md).
 */
describe("#4852: a filing's label and milestone a run wrote and left a marker for", () => {
  const ID = { account: BOT, since: "2026-12-05T05:19:29Z" };
  const pageOf = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
  const AS_BOT = { __typename: "User", login: BOT };
  const TITLE = "Convergence Phase 1 — stop the repeats";
  const labeled = (at: string, by = AS_BOT) => ({ __typename: "LabeledEvent", createdAt: at, actor: by, label: { name: "engine" } });
  const milestoned = (at: string, by = AS_BOT) => ({ __typename: "MilestonedEvent", createdAt: at, actor: by, milestoneTitle: TITLE });
  const marker = (at: string, wrote: string[], by = { __typename: "Bot", login: "github-actions" }) => ({
    __typename: "IssueComment",
    createdAt: at,
    author: by,
    body: holdRunMarker("888", wrote),
  });
  const FILING = ["labeled engine", `milestoned ${TITLE}`];
  const opener = write({ kind: "project status", detail: "Ready", at: "2026-12-10T00:00:00Z", holdRun: "1" }); // opens the window
  const verdictOf = (nodes: unknown[]) => {
    const r = boardWritesOf({ number: 9002, createdAt: "2026-12-18T10:00:00Z", userContentEdits: pageOf([]), timelineItems: pageOf(nodes) });
    if (!("writes" in r)) throw new Error(r.why);
    return handEditVerdict([opener, ...r.writes], ID, null);
  };

  test("the label and the milestone at filing, inside a marked run, read 0 hand edits", () => {
    const v = verdictOf([labeled("2026-12-18T10:00:00Z"), milestoned("2026-12-18T10:00:02Z"), marker("2026-12-18T10:00:05Z", FILING)]);
    expect(v.status).toBe("met");
  });

  test("the same timeline with the marker posted by rungate-bot, or with no marker, reads 2", () => {
    const forged = verdictOf([labeled("2026-12-18T10:00:00Z"), milestoned("2026-12-18T10:00:02Z"), marker("2026-12-18T10:00:05Z", FILING, AS_BOT)]);
    expect(forged.status === "short" && forged.edits).toHaveLength(2);
    const none = verdictOf([labeled("2026-12-18T10:00:00Z"), milestoned("2026-12-18T10:00:02Z")]);
    expect(none.status === "short" && none.edits.map(e => e.split(" — by ")[0])).toEqual([
      "#9002 labeled engine",
      `#9002 milestoned ${TITLE}`,
    ]);
  });

  test("a milestone written ten minutes after the filing, with no marker, is still a hand edit", () => {
    const v = verdictOf([labeled("2026-12-18T10:00:00Z"), marker("2026-12-18T10:00:05Z", ["labeled engine"]), milestoned("2026-12-18T10:10:00Z")]);
    expect(v.status === "short" && v.edits).toHaveLength(1);
    expect(v.status === "short" && v.edits[0]).toContain(`milestoned ${TITLE}`);
    // A marker that lists it does not reach back past the run's window either.
    const late = verdictOf([milestoned("2026-12-18T10:00:00Z"), marker("2026-12-18T10:10:00Z", [`milestoned ${TITLE}`])]);
    expect(late.status).toBe("short");
  });

  test("a mutant that drops milestoned from the excusable kinds reads the first case SHORT", async () => {
    const src = readFileSync(join(import.meta.dir, "..", "lib", "hand-edits.ts"), "utf8");
    const needle = '  "milestoned", // board-file.yml places a filing in its phase (#4852)\n';
    expect(src.split(needle).length - 1).toBe(1);
    const dir = mkdtempSync(join(tmpdir(), "hand-edits-mutant-"));
    try {
      const file = join(dir, "hand-edits.ts");
      writeFileSync(file, src.replace(needle, ""));
      const mutant = (await import(file)) as typeof import("../lib/hand-edits");
      const w = write({ kind: "milestoned", detail: TITLE, actor: BOT, actorType: "User", holdRun: undefined, at: "2026-12-18T10:00:02Z", issue: 9002 });
      const m = { issue: 9002, run: "888", wrote: [`milestoned ${TITLE}`], at: "2026-12-18T10:00:05Z" };
      expect(isPersonWrite(excuseHoldRunWrites([w], [m])[0]!, BOT)).toBe(false);
      expect(mutant.isPersonWrite(mutant.excuseHoldRunWrites([w], [m])[0]!, BOT)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * #5021 (D15 A): a fleet tool's board write counts as the pipeline's when the
 * tool's ledger accounts for it: a comment on the written issue, signed by the
 * pipeline account and never edited, whose first characters are
 * `<!-- fleet-board-write tool=<tool> wrote=<write>|<write> -->`.
 * Rows: the issue's seven "How we will know" lines, plus the shapes a marker
 * must not be read as (a title write, another tool's issue, a forged window).
 */
describe("#5021: a fleet tool's write ledger accounts for its board writes", () => {
  const OWNER = "hornjason";
  const ID = { account: BOT, since: "2026-12-05T05:19:29Z" };
  const pageOf = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
  const OPENER = write({ at: "2026-12-06T10:00:00Z" }); // a run-accounted pipeline write: opens the window
  const T0 = "2026-12-20T10:00:00Z";
  const label = (at: string, actor = BOT, name = "helm-hold") => ({
    __typename: "LabeledEvent",
    createdAt: at,
    actor: { __typename: "User", login: actor },
    label: { name },
  });
  const status = (at: string, actor = BOT) => ({
    __typename: "ProjectV2ItemStatusChangedEvent",
    createdAt: at,
    actor: { __typename: "User", login: actor },
    status: "Backlog",
  });
  const ledger = (
    at: string,
    wrote: string,
    over: { by?: { __typename: string; login: string }; lastEditedAt?: string | null; body?: string } = {},
  ) => ({
    __typename: "IssueComment",
    createdAt: at,
    author: over.by ?? { __typename: "User", login: BOT },
    lastEditedAt: over.lastEditedAt ?? null,
    body: over.body ?? `<!-- fleet-board-write tool=lane.ts wrote=${wrote} -->`,
  });
  const readOf = (nodes: unknown[], account: string | null = BOT) => {
    const r = boardWritesOf(
      { number: 5021, createdAt: "2026-12-01T00:00:00Z", userContentEdits: pageOf([]), timelineItems: pageOf(nodes) },
      account,
    );
    if (!("writes" in r)) throw new Error(r.why);
    return r.writes;
  };
  const verdictOf = (nodes: unknown[]) => handEditVerdict([OPENER, ...readOf(nodes)], ID, null);
  const editsOf = (nodes: unknown[]) => {
    const v = verdictOf(nodes);
    return v.status === "short" ? v.edits : [];
  };

  test("a rungate-bot write and a rungate-bot ledger 30 s later naming it: no hand edit", () => {
    const v = verdictOf([label(T0), ledger("2026-12-20T10:00:30Z", "labeled helm-hold")]);
    expect(v.status).toBe("met");
  });

  test("the same write with no ledger is one hand edit, named", () => {
    expect(editsOf([label(T0)])).toEqual([
      `#5021 labeled helm-hold — by ${BOT} (the pipeline account; no pipeline run accounts for it) at ${T0}`,
    ]);
  });

  test("a ledger posted by hornjason accounts for nothing", () => {
    const forged = ledger("2026-12-20T10:00:30Z", "labeled helm-hold", { by: { __typename: "User", login: OWNER } });
    expect(editsOf([label(T0), forged])).toHaveLength(1);
  });

  test("an edited ledger accounts for nothing; an unedited one that merely carries a null edit time does", () => {
    const edited = ledger("2026-12-20T10:00:30Z", "labeled helm-hold", { lastEditedAt: "2026-12-20T10:09:00Z" });
    expect(editsOf([label(T0), edited])).toHaveLength(1);
    expect(editsOf([label(T0), ledger("2026-12-20T10:00:30Z", "labeled helm-hold", { lastEditedAt: null })])).toHaveLength(0);
  });

  test("the window edge: a ledger exactly 120 s after the write counts, 121 s after does not, and one before the write does not", () => {
    expect(editsOf([label(T0), ledger("2026-12-20T10:02:00Z", "labeled helm-hold")])).toHaveLength(0);
    expect(editsOf([label(T0), ledger("2026-12-20T10:02:01Z", "labeled helm-hold")])).toHaveLength(1);
    expect(editsOf([label("2026-12-20T10:00:10Z"), ledger(T0, "labeled helm-hold")])).toHaveLength(1);
  });

  test("a ledger 3 minutes after the write accounts for nothing; one 100 s after does", () => {
    expect(editsOf([label(T0), ledger("2026-12-20T10:03:00Z", "labeled helm-hold")])).toHaveLength(1);
    expect(editsOf([label(T0), ledger("2026-12-20T10:01:40Z", "labeled helm-hold")])).toHaveLength(0);
  });

  test("a hornjason write with a rungate-bot ledger naming it is still a hand edit", () => {
    const edits = editsOf([label(T0, OWNER), ledger("2026-12-20T10:00:30Z", "labeled helm-hold")]);
    expect(edits).toEqual([`#5021 labeled helm-hold — by ${OWNER} at ${T0}`]);
  });

  test("one entry against two matching writes accounts for one: the other is a hand edit", () => {
    const edits = editsOf([label(T0), label("2026-12-20T10:00:10Z"), ledger("2026-12-20T10:00:30Z", "labeled helm-hold")]);
    expect(edits).toHaveLength(1);
    expect(editsOf([label(T0), label("2026-12-20T10:00:10Z"), ledger("2026-12-20T10:00:30Z", "labeled helm-hold|labeled helm-hold")])).toHaveLength(0);
  });

  test("a ledger lists many writes, and each entry names its own kind and detail", () => {
    const both = ledger("2026-12-20T10:00:30Z", "labeled helm-hold|project status Backlog");
    expect(verdictOf([label(T0), status("2026-12-20T10:00:05Z"), both]).status).toBe("met");
    // A different detail, or a write after the ledger, is not the one it names.
    expect(editsOf([label(T0, BOT, "engine"), ledger("2026-12-20T10:00:30Z", "labeled helm-hold")])).toHaveLength(1);
    expect(editsOf([ledger("2026-12-20T10:00:00Z", "labeled helm-hold"), label("2026-12-20T10:00:05Z")])).toHaveLength(1);
  });

  test("a ledger naming a title rename excuses nothing: only the kinds a run may write count", () => {
    const rename = {
      __typename: "RenamedTitleEvent",
      createdAt: T0,
      actor: { __typename: "User", login: BOT },
      previousTitle: "a",
      currentTitle: "b",
    };
    expect(editsOf([rename, ledger("2026-12-20T10:00:30Z", 'renamed "a" → "b"')])).toHaveLength(1);
  });

  test("the ledger is read only when the reader is told the pipeline account", () => {
    const nodes = [label(T0), ledger("2026-12-20T10:00:30Z", "labeled helm-hold")];
    expect(readOf(nodes, null)[0]!.holdRun).toBeUndefined();
    expect(readOf(nodes, BOT)[0]!.holdRun).toBe("fleet:lane.ts");
    expect(readOf(nodes, "Rungate-Bot")[0]!.holdRun).toBe("fleet:lane.ts"); // logins compare without case
  });

  test("a ledger-accounted write opens the window the way a run-accounted one does; the same write unaccounted does not", () => {
    const only = handEditVerdict(readOf([label(T0), ledger("2026-12-20T10:00:30Z", "labeled helm-hold")]), ID, null);
    expect(only.status).toBe("met");
    const bare = handEditVerdict(readOf([label(T0)]), ID, null);
    expect(bare.status === "short" && bare.edits).toHaveLength(1);
  });

  test("the marker round-trips, rejects a tool with a bad name, and prose that merely quotes it is no ledger", () => {
    expect(parseFleetWriteMarker(fleetWriteMarker("lane.ts", ["labeled x", "project status Ready"]))).toEqual({
      tool: "lane.ts",
      wrote: ["labeled x", "project status Ready"],
    });
    expect(parseFleetWriteMarker("<!-- fleet-board-write tool=Bad_Tool wrote=labeled x -->")).toBeNull();
    expect(parseFleetWriteMarker(`see ${fleetWriteMarker("lane.ts", ["labeled x"])}`)).toBeNull();
    expect(parseFleetWriteMarker(undefined)).toBeNull();
    expect(parseHoldRunMarker(fleetWriteMarker("lane.ts", ["labeled x"]))).toBeNull();
  });
});
