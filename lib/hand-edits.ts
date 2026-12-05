/**
 * The hand-edit reading SC-2625 is measured by (#1722).
 *
 * SC-2625 says the engine is finished when the payload spec reaches the board
 * through the pipeline "with no agent editing any issue, milestone, edge or
 * field by hand", and that a run with a hand edit fails and names the edit.
 * Nothing could tell a tool's write from a person's while the pipeline wrote
 * as the same account people use. Jason's decision of 2026-11-17 gave the
 * pipeline its own account, `rungate-bot`, and said the measure starts once
 * a board write is seen signed by it.
 *
 * So the reading has three parts, all here and all pure:
 *  - who counts as a person: {@link isPersonWrite};
 *  - when the window opens, and what in it is a hand edit: {@link handEditVerdict};
 *  - how one issue's GraphQL timeline becomes writes: {@link boardWritesOf}.
 *
 * The network half is `scripts/hand-edits.ts`.
 */
import { HOLD_LABEL, HOLD_WINDOW_MS, holdAuthorised, parseHoldComment } from "./board-hold";

/** One write to the board, as GitHub recorded it on an issue. */
export interface BoardWrite {
  issue: number;
  /** What was written: `milestoned`, `labeled`, `blocked-by added`, `body edited`, ... */
  kind: string;
  /** What it was written to: a milestone title, a label, `#N`, a status. */
  detail: string;
  /** The login GitHub signed it with, or `null` when it names no actor. */
  actor: string | null;
  /** GitHub's actor type: `User`, `Bot`, ... — `null` with no actor. */
  actorType: string | null;
  /** ISO time GitHub recorded. */
  at: string;
}

export type HandEditVerdict =
  | { status: "unmeasured"; why: string }
  | { status: "met"; since: string; read: number }
  | { status: "short"; since: string; read: number; edits: string[] };

/**
 * A comment on an issue, as the hold reading needs it (#3789): who wrote it,
 * when, and what it began with. Only comments that parse as `Hold:` or
 * `Unhold:` are kept, so the list stays small.
 */
export interface IssueCommentRead {
  issue: number;
  author: string | null;
  at: string;
  body: string;
  /** True when the comment was edited after posting. */
  edited: boolean;
}

/**
 * What excuses a hold's own writes (#3789). `Hold: <reason>` is the declared
 * source for labelling an issue with a hold label and moving its card to
 * Backlog, so those two writes, made within {@link HOLD_WINDOW_MS} after it,
 * are the declaration carried out, not a hand edit. `Unhold:` excuses the
 * label's removal the same way.
 *
 * Only a comment by `owner` or by the pipeline account declares anything. The
 * same writes with no such comment before them stay hand edits.
 */
export interface HoldContext {
  comments: readonly IssueCommentRead[];
  owner: string;
  holdLabels: readonly string[];
  /** The column a hold moves a card to. */
  column: string;
  /** Who else may declare: the pipeline account. */
  pipelineAccount: string | null;
}

function declaredHoldWrite(w: BoardWrite, holds: HoldContext | undefined, all: readonly BoardWrite[]): boolean {
  if (holds === undefined) return false;
  // Only the label a hold writes is excused, not every `board.holdLabels` entry.
  const label = sameLogin(HOLD_LABEL, w.detail) && holds.holdLabels.some(l => sameLogin(l, HOLD_LABEL));
  const held = w.kind === "labeled" && label;
  const moved = w.kind === "project status" && w.detail === holds.column;
  const released = w.kind === "unlabeled" && label;
  if (!held && !moved && !released) return false;
  const writeMs = Date.parse(w.at);
  return holds.comments.some(c => {
    if (c.issue !== w.issue || c.author === null || c.edited) return false;
    // The write must be the commenter's own: another person's label or move
    // within the window is a hand edit however the comment reads.
    if (w.actor === null || !sameLogin(w.actor, c.author)) return false;
    if (!holdAuthorised(c.author, holds.owner, holds.pipelineAccount)) return false;
    const parsed = parseHoldComment(c.body);
    if (parsed === null) return false;
    if (parsed.kind === "hold" && (parsed.reason === "" || released)) return false;
    if (parsed.kind === "unhold" && !released) return false;
    const gap = writeMs - Date.parse(c.at);
    if (!(gap >= 0 && gap <= HOLD_WINDOW_MS)) return false;
    if (!moved) return true;
    // A Backlog move is the hold's own only beside the hold label the same
    // commenter wrote in the same window: a hand move after a `Hold:` comment,
    // with no label write, is still a hand edit.
    return all.some(
      o =>
        o.issue === w.issue &&
        o.kind === "labeled" &&
        sameLogin(o.detail, HOLD_LABEL) &&
        o.actor !== null &&
        sameLogin(o.actor, c.author!) &&
        Date.parse(o.at) - Date.parse(c.at) >= 0 &&
        Date.parse(o.at) - Date.parse(c.at) <= HOLD_WINDOW_MS,
    );
  });
}

function sameLogin(a: string, b: string): boolean {
  // GitHub logins are case-insensitive: `Rungate-Bot` signs as the same
  // account as `rungate-bot`.
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * True when a person made this write.
 *
 * A Bot actor (`github-actions`, the project automation) is a workflow, not a
 * person. The pipeline account is a User on GitHub, so it is named rather
 * than inferred. A write with no actor is counted as a person's: nothing
 * shows the pipeline made it, and this reading is allowed to be wrong only
 * toward refusing.
 */
export function isPersonWrite(w: BoardWrite, pipelineAccount: string): boolean {
  if (w.actor === null) return true;
  if (w.actorType === "Bot") return false;
  return !sameLogin(w.actor, pipelineAccount);
}

/**
 * Who the pipeline is, and from when (#1722).
 *
 * `since` is when the pipeline started signing as `account`. It is
 * configured, not discovered, and that is the round-3 repair. Taking the start
 * from the account's earliest write on the issues read now let an issue moved
 * out of the payload before that write hide both the move and an earlier
 * pipeline write. The window would then open late, and a hand edit in the gap
 * would read as history. A configured start does not depend on which issues
 * are in the family today.
 */
export interface PipelineIdentity {
  account: string | null;
  since: string | null;
}

/**
 * The verdict over every write read for the payload's issues.
 *
 * A person's write before `since` is history, not a hand edit. Jason's
 * words were "the measure starts once a board write is seen signed by
 * rungate-bot", so nothing is certified until the account has written at or
 * after `since`.
 */
export function handEditVerdict(
  writes: readonly BoardWrite[] | null,
  identity: PipelineIdentity,
  unreadable: string | null,
  holds?: HoldContext,
): HandEditVerdict {
  const { account, since } = identity;
  if (account === null) {
    return {
      status: "unmeasured",
      why:
        "no pipeline account is configured (`board.pipelineAccount` in the rungate config), so a person's " +
        "write and the pipeline's cannot be told apart",
    };
  }
  if (since === null || Number.isNaN(Date.parse(since))) {
    return {
      status: "unmeasured",
      why:
        `\`board.pipelineSince\` is ${since === null ? "not set" : JSON.stringify(since) + ", which is not a time"}, ` +
        `so when ${account} started signing the pipeline's writes is unknown`,
    };
  }
  const sinceMs = Date.parse(since);
  if (writes === null) return { status: "unmeasured", why: unreadable ?? "the board writes were not read" };
  if (!writes.some(w => w.actor !== null && sameLogin(w.actor, account) && Date.parse(w.at) >= sinceMs)) {
    return {
      status: "unmeasured",
      why:
        `no board write signed by ${account} since ${since} was found on these issues, so the window has not ` +
        `opened and nothing can be certified yet`,
    };
  }
  const edits = writes
    .filter(w => Date.parse(w.at) >= sinceMs && isPersonWrite(w, account) && !declaredHoldWrite(w, holds, writes))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.issue - b.issue))
    .map(w => {
      const what = w.detail === "" ? w.kind : `${w.kind} ${w.detail}`;
      const who = w.actor === null ? "an unattributed actor" : w.actor;
      return `#${w.issue} ${what} — by ${who} at ${w.at}`;
    });
  return edits.length === 0
    ? { status: "met", since, read: writes.length }
    : { status: "short", since, read: writes.length, edits };
}

type Node = Record<string, unknown>;

function actorOf(n: Node): { actor: string | null; actorType: string | null } {
  const a = n.actor as { __typename?: unknown; login?: unknown } | null | undefined;
  if (!a || typeof a.login !== "string") return { actor: null, actorType: null };
  return { actor: a.login, actorType: typeof a.__typename === "string" ? a.__typename : null };
}

function numberOf(v: unknown): string | null {
  const n = (v as { number?: unknown } | null | undefined)?.number;
  return typeof n === "number" ? `#${n}` : null;
}

function textOf(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** A description, or `null` when the field that says what was written is missing. */
function described(kind: string, detail: string | null): [string, string] | null {
  return detail === null ? null : [kind, detail];
}

/**
 * Every timeline event type the reader asks for, and how each is described.
 * `scripts/hand-edits.ts` builds its `itemTypes` list from these keys, so a
 * type the query asks for and this table cannot describe is impossible.
 *
 * A description is `null` when the event does not say what it wrote — a
 * blocked-by link with no issue number, a label with no name. That is
 * refused rather than written as a placeholder, like every other missing
 * field here. Project status alone may be empty: an item moved to no status
 * is a real state, and it is written as `(none)`.
 */
export const BOARD_WRITE_EVENTS: Readonly<
  Record<string, { item: string; describe: (n: Node) => [string, string] | null }>
> = {
  MilestonedEvent: { item: "MILESTONED_EVENT", describe: n => described("milestoned", textOf(n.milestoneTitle)) },
  DemilestonedEvent: { item: "DEMILESTONED_EVENT", describe: n => described("demilestoned", textOf(n.milestoneTitle)) },
  LabeledEvent: { item: "LABELED_EVENT", describe: n => described("labeled", textOf((n.label as Node | null)?.name)) },
  UnlabeledEvent: { item: "UNLABELED_EVENT", describe: n => described("unlabeled", textOf((n.label as Node | null)?.name)) },
  BlockedByAddedEvent: { item: "BLOCKED_BY_ADDED_EVENT", describe: n => described("blocked-by added", numberOf(n.blockingIssue)) },
  BlockedByRemovedEvent: {
    item: "BLOCKED_BY_REMOVED_EVENT",
    describe: n => described("blocked-by removed", numberOf(n.blockingIssue)),
  },
  BlockingAddedEvent: { item: "BLOCKING_ADDED_EVENT", describe: n => described("blocking added", numberOf(n.blockedIssue)) },
  BlockingRemovedEvent: { item: "BLOCKING_REMOVED_EVENT", describe: n => described("blocking removed", numberOf(n.blockedIssue)) },
  RenamedTitleEvent: {
    item: "RENAMED_TITLE_EVENT",
    describe: n => {
      const from = textOf(n.previousTitle);
      const to = textOf(n.currentTitle);
      return from === null || to === null ? null : ["renamed", `${JSON.stringify(from)} → ${JSON.stringify(to)}`];
    },
  },
  AddedToProjectV2Event: { item: "ADDED_TO_PROJECT_V2_EVENT", describe: () => ["added to project", ""] },
  RemovedFromProjectV2Event: { item: "REMOVED_FROM_PROJECT_V2_EVENT", describe: () => ["removed from project", ""] },
  ProjectV2ItemStatusChangedEvent: {
    item: "PROJECT_V2_ITEM_STATUS_CHANGED_EVENT",
    describe: n => ["project status", textOf(n.status) || "(none)"],
  },
};

/**
 * One issue's writes, from a GraphQL issue node carrying `number`,
 * `createdAt`, `userContentEdits` and `timelineItems`.
 *
 * Refuses rather than returning a short list: a cut page, an event with no
 * time, or an event type this table does not describe would each make the
 * reading cleaner than the issue is.
 */
export function boardWritesOf(raw: unknown): { writes: BoardWrite[]; comments: IssueCommentRead[] } | { why: string } {
  const n = raw as Node | null | undefined;
  if (!n || typeof n.number !== "number") return { why: "an issue node carried no number" };
  const issue = n.number;
  const createdAt = n.createdAt;
  const edits = n.userContentEdits as { pageInfo?: { hasNextPage?: unknown }; nodes?: unknown } | null | undefined;
  const items = n.timelineItems as { pageInfo?: { hasNextPage?: unknown }; nodes?: unknown } | null | undefined;
  if (typeof createdAt !== "string") return { why: `#${issue} carried no creation time` };
  if (!edits || !Array.isArray(edits.nodes) || edits.pageInfo?.hasNextPage !== false) {
    return { why: `#${issue}'s body edits were not read to the end` };
  }
  if (!items || !Array.isArray(items.nodes) || items.pageInfo?.hasNextPage !== false) {
    return { why: `#${issue}'s timeline was not read to the end` };
  }
  const writes: BoardWrite[] = [];
  const comments: IssueCommentRead[] = [];
  for (const e of items.nodes as Node[]) {
    const type = typeof e?.__typename === "string" ? e.__typename : "an untyped event";
    // A comment is not a board write. It is read only for a `Hold:` or
    // `Unhold:` (#3789), the declared source that excuses a hold's own writes.
    if (type === "IssueComment") {
      if (typeof e.createdAt !== "string") return { why: `#${issue}'s ${type} has no time` };
      const body = textOf(e.body);
      if (body === null) return { why: `#${issue}'s ${type} carries no body` };
      if (parseHoldComment(body) !== null) {
        const login = (e.author as { login?: unknown } | null | undefined)?.login;
        // A comment edited after posting is not read as the hold it now says:
        // its body at `createdAt` is unknown (and the workflow ran on that one).
        comments.push({ issue, author: typeof login === "string" ? login : null, at: e.createdAt, body, edited: typeof e.lastEditedAt === "string" });
      }
      continue;
    }
    const known = BOARD_WRITE_EVENTS[type];
    if (!known) return { why: `#${issue}'s timeline holds ${type}, which this reading does not describe` };
    if (typeof e.createdAt !== "string") return { why: `#${issue}'s ${type} has no time` };
    const said = known.describe(e);
    if (said === null) return { why: `#${issue}'s ${type} does not say what it wrote` };
    const [kind, detail] = said;
    writes.push({ issue, kind, detail, ...actorOf(e), at: e.createdAt });
  }
  for (const e of edits.nodes as Node[]) {
    if (typeof e?.editedAt !== "string") return { why: `#${issue} has a body edit with no time` };
    // MEASURED on 2026-11-18 (#2318): the oldest revision is the body the
    // issue was created with, at exactly its creation time. That is the
    // issue's filing, not an edit to it.
    if (e.editedAt === createdAt) continue;
    const editor = actorOf({ actor: e.editor });
    writes.push({ issue, kind: "body edited", detail: "", ...editor, at: e.editedAt });
  }
  return { writes, comments };
}
