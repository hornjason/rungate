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
 * Since #4227 the account does not settle it alone: lane coordinators, workers,
 * shepherds and Ops all sign as `rungate-bot`, so a write it signed is the
 * pipeline's only when a run's marker accounts for it (below). Today `board-hold.yml`
 * (for a Hold, an edge, or a worker's Dispatch), `board-flow.yml` (for a lane),
 * `board-file.yml` (for a filing's queue label and milestone, #4852) and
 * `board-intake.yml` (for an issue's first add to the board, #4870) leave one;
 * a pipeline write from a run that leaves none
 * reads as a hand edit until that run posts its own marker.
 *
 * The network half is `scripts/hand-edits.ts`.
 */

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
  /** The `Hold:` run that made this write, when a marker that run left names it (#3794). */
  holdRun?: string;
}

/**
 * Evidence a `Hold:`/`Unhold:` run leaves (#3794). Under the owner's token the
 * run's label and Status writes carry the owner's login, so neither the actor
 * nor a time window near a `Hold:` comment can tell them from a hand edit. What
 * can: a comment `board-hold.yml` posts under `GITHUB_TOKEN`, as the Bot
 * `github-actions`, only after the script exited 0. A person cannot sign as
 * that Bot, a refused or red run posts none, and it lists the writes the run
 * made, each excusing one write.
 */
export const HOLD_RUN_MARKER = "<!-- rungate-board-hold";

/** The timeline item type that carries a marker; `scripts/hand-edits.ts` asks for it. */
export const HOLD_MARKER_ITEM = "ISSUE_COMMENT";

/** How long before its marker a run's writes may sit: the run's own length, not a hand edit's. */
export const HOLD_RUN_WINDOW_MS = 120_000;

export interface HoldRunMarker {
  issue: number;
  run: string;
  /** Each as a write reads: `labeled helm-hold`, `project status Backlog`. */
  wrote: string[];
  at: string;
}

export function holdRunMarker(run: string, wrote: readonly string[]): string {
  return `${HOLD_RUN_MARKER} run=${run} wrote=${wrote.join("|")} -->`;
}

/** The marker a comment body is, or `null`. The body's first characters must be the marker. */
export function parseHoldRunMarker(body: unknown): { run: string; wrote: string[] } | null {
  if (typeof body !== "string") return null;
  const m = /^<!-- rungate-board-hold run=(\d+) wrote=([^\n>]*) -->/.exec(body);
  if (!m) return null;
  return { run: m[1]!, wrote: m[2]!.split("|").map(s => s.trim()).filter(s => s !== "") };
}

/** The fleet tools' ledger marker (#5021): a tool names itself and the writes it made. */
export const FLEET_WRITE_MARKER = "<!-- fleet-board-write";

export function fleetWriteMarker(tool: string, wrote: readonly string[]): string {
  return `${FLEET_WRITE_MARKER} tool=${tool} wrote=${wrote.join("|")} -->`;
}

/** The ledger a comment body is, or `null`. The body's first characters must be the marker. */
export function parseFleetWriteMarker(body: unknown): { tool: string; wrote: string[] } | null {
  if (typeof body !== "string") return null;
  const m = /^<!-- fleet-board-write tool=([a-z0-9.-]+) wrote=([^\n>]*) -->/.exec(body);
  if (!m) return null;
  return { tool: m[1]!, wrote: m[2]!.split("|").map(s => s.trim()).filter(s => s !== "") };
}

function isActionsBot(actor: string | null, actorType: string | null): boolean {
  return actorType === "Bot" && actor !== null && /^github-actions(\[bot\])?$/i.test(actor);
}

/**
 * The edge writes a `Blocked-by:` / `Unblocked-by:` run makes (#4228): the
 * blocked issue's timeline records `blocked-by added|removed #N`, the
 * blocker's records the mirror `blocking added|removed #M`. `board-hold.yml`
 * posts the marker on each issue, listing the one event it caused there.
 */
export const EDGE_WRITE_KINDS: readonly string[] = ["blocked-by added", "blocked-by removed", "blocking added", "blocking removed"];

/**
 * The kinds of write a marker may excuse: a hold run's label and Status
 * writes, a dispatch run's `worker:<name>` label and In progress move
 * (#4670), a run's edge writes, a filing run's milestone (#4852), and
 * board-intake.yml's add of an issue to the board (#4870). A marker naming
 * any other kind (a title) excuses nothing.
 */
export const MARKER_EXCUSABLE_KINDS: ReadonlySet<string> = new Set([
  "added to project", // board-intake.yml adds a new issue to the board (#4870)
  "labeled",
  "unlabeled",
  "milestoned", // board-file.yml places a filing in its phase (#4852)
  "demilestoned",
  "project status",
  "body edited", // a run that rewrites a body (#4227's fixture); none does today
  ...EDGE_WRITE_KINDS,
]);

/**
 * Mark the writes a successful hold run made. A marker excuses at most the
 * writes it lists, one each, on its own issue, in the {@link HOLD_RUN_WINDOW_MS}
 * before it; a write no marker lists stays a person's.
 */
export function excuseHoldRunWrites(writes: readonly BoardWrite[], markers: readonly HoldRunMarker[]): BoardWrite[] {
  const out = writes.map(w => ({ ...w }));
  for (const m of markers) {
    const markerMs = Date.parse(m.at);
    for (const said of m.wrote) {
      const hit = out.find(
        w =>
          w.holdRun === undefined &&
          MARKER_EXCUSABLE_KINDS.has(w.kind) &&
          w.issue === m.issue &&
          `${w.kind} ${w.detail}`.trim().toLowerCase() === said.toLowerCase() &&
          Date.parse(w.at) <= markerMs &&
          Date.parse(w.at) >= markerMs - HOLD_RUN_WINDOW_MS,
      );
      if (hit) hit.holdRun = m.run;
    }
  }
  return out;
}

export interface FleetWriteLedger {
  issue: number;
  tool: string;
  /** Each as a write reads, as in {@link HoldRunMarker.wrote}. */
  wrote: string[];
  at: string;
}

/**
 * Mark the writes a fleet tool's ledger accounts for (#5021, D15 A). Like
 * {@link excuseHoldRunWrites}, an entry accounts for at most one write of its
 * own kind and detail, on its own issue, in the {@link HOLD_RUN_WINDOW_MS}
 * before the ledger comment. Unlike it, the writer must be `account`: a ledger
 * never accounts for a write by another login. The accounted write carries
 * `holdRun: "fleet:<tool>"`, so the verdict opens its window on it as on a run's.
 */
export function excuseFleetWrites(writes: readonly BoardWrite[], ledgers: readonly FleetWriteLedger[], account: string): BoardWrite[] {
  const out = writes.map(w => ({ ...w }));
  for (const l of ledgers) {
    const ledgerMs = Date.parse(l.at);
    for (const said of l.wrote) {
      const hit = out.find(
        w =>
          w.holdRun === undefined &&
          w.actor !== null &&
          sameLogin(w.actor, account) &&
          MARKER_EXCUSABLE_KINDS.has(w.kind) &&
          w.issue === l.issue &&
          `${w.kind} ${w.detail}`.trim().toLowerCase() === said.toLowerCase() &&
          Date.parse(w.at) <= ledgerMs &&
          Date.parse(w.at) >= ledgerMs - HOLD_RUN_WINDOW_MS,
      );
      if (hit) hit.holdRun = `fleet:${l.tool}`;
    }
  }
  return out;
}

export type HandEditVerdict =
  | { status: "unmeasured"; why: string }
  | { status: "met"; since: string; read: number }
  | { status: "short"; since: string; read: number; edits: string[] };

function sameLogin(a: string, b: string): boolean {
  // GitHub logins are case-insensitive: `Rungate-Bot` signs as the same
  // account as `rungate-bot`.
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * True when a person made this write.
 *
 * A Bot actor (`github-actions`, the project automation) is a workflow, not a
 * person. The pipeline account is a User on GitHub, and since #4227 its login
 * proves nothing: the lane coordinators, workers, shepherds and Ops all sign
 * as it. A write it signed is the pipeline's only when a run accounts for it
 * (`holdRun`, set from a marker only a Bot's comment can be, or from a fleet tool's
 * ledger comment, #5021); otherwise it is
 * a hand edit, named with its signer. A write with no actor is counted as a
 * person's: nothing shows the pipeline made it, and this reading is allowed to
 * be wrong only toward refusing.
 *
 * `pipelineAccount` no longer clears a write by itself; it stays in the
 * signature because {@link handEditVerdict} still opens its window on the
 * account's run-accounted writes.
 */
export function isPersonWrite(w: BoardWrite, _pipelineAccount: string): boolean {
  if (w.holdRun !== undefined) return false;
  if (w.actor === null) return true;
  return w.actorType !== "Bot";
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
  const edits = writes
    .filter(w => Date.parse(w.at) >= sinceMs && isPersonWrite(w, account))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.issue - b.issue))
    .map(w => {
      const what = w.detail === "" ? w.kind : `${w.kind} ${w.detail}`;
      const who =
        w.actor === null
          ? "an unattributed actor"
          : sameLogin(w.actor, account)
            ? `${w.actor} (the pipeline account; no pipeline run accounts for it)`
            : w.actor;
      return `#${w.issue} ${what} — by ${who} at ${w.at}`;
    });
  // A hand edit already read is named even while the window is closed (#4227): a write the
  // pipeline account signed with no run behind it is one, and it must not hide behind UNMEASURED.
  if (edits.length > 0) return { status: "short", since, read: writes.length, edits };
  // The window opens on a write the account signed AND a run accounts for. A write the account
  // signed alone could be an agent session's, so it opens nothing. (An account write with no run
  // is a hand edit and returned SHORT above, so every account write left here is run-accounted;
  // `holdRun` stays in the test so the opener does not depend on that ordering.)
  if (!writes.some(w => w.actor !== null && sameLogin(w.actor, account) && w.holdRun !== undefined && Date.parse(w.at) >= sinceMs)) {
    return {
      status: "unmeasured",
      why:
        `no board write signed by ${account} since ${since} that a pipeline run accounts for was found on these ` +
        `issues, so the window has not opened and nothing can be certified yet`,
    };
  }
  return { status: "met", since, read: writes.length };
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
export function boardWritesOf(raw: unknown, pipelineAccount: string | null = null): { writes: BoardWrite[] } | { why: string } {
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
  const markers: HoldRunMarker[] = [];
  const ledgers: FleetWriteLedger[] = [];
  for (const e of items.nodes as Node[]) {
    const type = typeof e?.__typename === "string" ? e.__typename : "an untyped event";
    if (type === "IssueComment") {
      // A comment is evidence, not a write. Only the Bot's marker counts; a person's
      // comment that reads like one (an owner forging it) is ignored.
      const by = actorOf({ actor: e.author });
      // An edited comment keeps its author, so a person with write access could rewrite the Bot's
      // marker; one with any edit time is not the run's evidence.
      const edited = e.lastEditedAt !== undefined && e.lastEditedAt !== null;
      const marker = isActionsBot(by.actor, by.actorType) && !edited ? parseHoldRunMarker(e.body) : null;
      // A fleet tool's ledger (#5021) counts only from the pipeline account, never edited.
      const ledger =
        marker === null && !edited && pipelineAccount !== null && by.actor !== null && sameLogin(by.actor, pipelineAccount)
          ? parseFleetWriteMarker(e.body)
          : null;
      if (ledger !== null) {
        if (typeof e.createdAt !== "string") return { why: `#${issue}'s fleet-board-write ledger has no time` };
        ledgers.push({ issue, ...ledger, at: e.createdAt });
        continue;
      }
      if (marker === null) continue;
      if (typeof e.createdAt !== "string") return { why: `#${issue}'s hold-run marker has no time` };
      markers.push({ issue, ...marker, at: e.createdAt });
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
  const excused = excuseHoldRunWrites(writes, markers);
  return { writes: pipelineAccount === null ? excused : excuseFleetWrites(excused, ledgers, pipelineAccount) };
}
