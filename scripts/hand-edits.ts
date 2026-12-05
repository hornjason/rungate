#!/usr/bin/env bun
/**
 * hand-edits — has anybody edited the payload's board by hand? (#1722, SC-2625)
 *
 *   bun scripts/hand-edits.ts --prefix Convergence --repo hornjason/rungate
 *
 * Reads every board write on the issues in the `<prefix> Phase N` milestones:
 * milestone and label changes, blocked-by and blocking links, title renames,
 * body edits, and project-board adds, removals and status moves, on every
 * issue in the family now and every issue that left it since the window
 * opened. The window opens at `board.pipelineSince`, the start of the current
 * run, which is after the pipeline began signing as `board.pipelineAccount`.
 * The first run failed on one forced edit, and the second opened when that
 * edit's cause was fixed (#2639); the record is on #1722. Any write a person
 * made after that is a hand edit, and each is named. It reads UNMEASURED until
 * the account has written at least once since then. Exit 0 only when the
 * window is open and holds no hand edit; UNMEASURED and SHORT both refuse,
 * except an events read that hit GitHub's page cap (#3598), which exits 2.
 *
 * Not part of `board-conformance`'s readings. The stage ladder runs that
 * command inside the required `test` check, so a reading there would let one
 * hand edit block every merge. Jason chose on 2026-11-22 (#1722) to run it in
 * `.github/workflows/board-conformance.yml` instead, after the board reading,
 * where a SHORT run is red and gates nothing.
 *
 * What it cannot see, because GitHub records no issue event for it: a project
 * field other than Status (the Criteria column), and an edit to a milestone
 * object itself.
 */

import { parseArgs } from "node:util";
import { readHoldLabels, readPipelineAccount, readPipelineSince } from "../lib/config-readers";
import { HOLD_COLUMN } from "../lib/board-hold";
import { createGitHubClient } from "../lib/github";
import { nextCursor } from "../lib/graphql-cursor";
import {
  BOARD_WRITE_EVENTS,
  boardWritesOf,
  handEditVerdict,
  type BoardWrite,
  type HoldContext,
  type IssueCommentRead,
  type PipelineIdentity,
} from "../lib/hand-edits";
import { inMilestoneFamily, readMilestonePrefix } from "../lib/live-issues";

/** Every refusal exits through this, once, except the page-cap UNMEASURED (HAND_EDITS_LIMIT_EXIT). */
export const HAND_EDITS_REFUSAL_EXIT = 1;

/**
 * GitHub's REST cap on how far back the events feed can be paged (#3598). A
 * read that hits it is UNMEASURED, and exits with this code so the workflow
 * can tell it from a hand edit or any other refusal.
 */
export const HAND_EDITS_LIMIT_EXIT = 2;

const COMMAND = "hand-edits";

/** The 422 GitHub answers with when a page is past its cap. */
const PAGINATION_LIMITED = /pagination is limited/i;


/** The two reads the reading needs, so a test can hand it a board. */
export interface HandEditsSource {
  graphql(query: string, vars: Record<string, unknown>): Promise<unknown>;
  /** One page of the repository's issue events, newest first, 100 to a page. */
  repoEvents(page: number): Promise<unknown[]>;
}

const MILESTONES_QUERY = `query($owner:String!,$name:String!,$after:String){
  repository(owner:$owner,name:$name){ milestones(first:100, after:$after, states:[OPEN,CLOSED]){
    pageInfo{ hasNextPage endCursor }
    nodes{ title issues(first:100, states:[OPEN,CLOSED]){ pageInfo{ hasNextPage endCursor } nodes{ number } } } } } }`;

const ACTOR = "actor{ __typename login }";

const ISSUE_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){ issue(number:$number){
    number createdAt
    userContentEdits(first:100){ pageInfo{ hasNextPage endCursor } nodes{ editedAt editor{ __typename login } } }
    timelineItems(first:100, after:$after, itemTypes:[${Object.values(BOARD_WRITE_EVENTS)
      .map(e => e.item)
      .concat("ISSUE_COMMENT")
      .join(",")}]){
      pageInfo{ hasNextPage endCursor }
      nodes{ __typename
        ... on MilestonedEvent{ createdAt ${ACTOR} milestoneTitle }
        ... on DemilestonedEvent{ createdAt ${ACTOR} milestoneTitle }
        ... on LabeledEvent{ createdAt ${ACTOR} label{ name } }
        ... on UnlabeledEvent{ createdAt ${ACTOR} label{ name } }
        ... on BlockedByAddedEvent{ createdAt ${ACTOR} blockingIssue{ number } }
        ... on BlockedByRemovedEvent{ createdAt ${ACTOR} blockingIssue{ number } }
        ... on BlockingAddedEvent{ createdAt ${ACTOR} blockedIssue{ number } }
        ... on BlockingRemovedEvent{ createdAt ${ACTOR} blockedIssue{ number } }
        ... on RenamedTitleEvent{ createdAt ${ACTOR} previousTitle currentTitle }
        ... on AddedToProjectV2Event{ createdAt ${ACTOR} }
        ... on RemovedFromProjectV2Event{ createdAt ${ACTOR} }
        ... on ProjectV2ItemStatusChangedEvent{ createdAt ${ACTOR} status }
        ... on IssueComment{ createdAt lastEditedAt author{ login } body }
      } } } } }`;

type Node = Record<string, unknown>;

/** The family's milestone titles and the issues in them, or why not. */
async function readFamily(
  src: HandEditsSource,
  owner: string,
  name: string,
  prefix: string,
): Promise<{ titles: Set<string>; issues: Set<number> } | { why: string }> {
  const titles = new Set<string>();
  const issues = new Set<number>();
  for (let after: string | null = null; ; ) {
    const page = (await src.graphql(MILESTONES_QUERY, { owner, name, after })) as {
      repository?: { milestones?: { nodes?: Node[]; pageInfo?: unknown } };
    };
    const conn = page.repository?.milestones;
    if (!Array.isArray(conn?.nodes)) return { why: "the response carried no milestone list" };
    for (const m of conn.nodes) {
      const title = typeof m.title === "string" ? m.title : null;
      if (title === null || !inMilestoneFamily(title, prefix)) continue;
      titles.add(title);
      const list = m.issues as { nodes?: Node[]; pageInfo?: unknown } | undefined;
      if (!Array.isArray(list?.nodes)) return { why: `milestone "${title}" carried no issue list` };
      // A family milestone holding more than one page is refused, not cut:
      // the issues past the page would be read as absent.
      if (nextCursor(list.pageInfo).kind !== "done") {
        return { why: `milestone "${title}" holds more issues than one page, so its list was not read to the end` };
      }
      for (const i of list.nodes) if (typeof i.number === "number") issues.add(i.number);
    }
    const next = nextCursor(conn.pageInfo);
    if (next.kind === "done") break;
    if (next.kind === "unreadable") return { why: next.why };
    after = next.cursor;
  }
  if (titles.size === 0) return { why: `no milestone belongs to the ${prefix} family` };
  return { titles, issues };
}

/** One issue's writes, every timeline page read. */
async function readIssueWrites(
  src: HandEditsSource,
  owner: string,
  name: string,
  number: number,
): Promise<{ writes: BoardWrite[]; comments: IssueCommentRead[] } | { why: string }> {
  let first: Node | null = null;
  const items: unknown[] = [];
  for (let after: string | null = null; ; ) {
    const page = (await src.graphql(ISSUE_QUERY, { owner, name, number, after })) as {
      repository?: { issue?: Node | null };
    };
    const issue = page.repository?.issue;
    if (!issue) return { why: `#${number} could not be read` };
    first ??= issue;
    const conn = issue.timelineItems as { nodes?: unknown[]; pageInfo?: unknown } | undefined;
    if (!Array.isArray(conn?.nodes)) return { why: `#${number} carried no timeline` };
    items.push(...conn.nodes);
    const next = nextCursor(conn.pageInfo);
    if (next.kind === "done") break;
    if (next.kind === "unreadable") return { why: `#${number}'s timeline: ${next.why}` };
    after = next.cursor;
  }
  return boardWritesOf({ ...first, timelineItems: { pageInfo: { hasNextPage: false }, nodes: items } });
}

/** How far GitHub's event feed may invert created_at between neighbours (#3423). */
export const ORDER_TOLERANCE_MS = 5_000;

/**
 * Issues moved into or out of a family milestone since `since` that are not
 * in it now. Without this, an issue taken out of the payload by hand would
 * leave the population, and the edit with it.
 */
async function movedSince(
  src: HandEditsSource,
  titles: Set<string>,
  current: Set<number>,
  since: string,
): Promise<{ issues: Set<number>; limitedWhy?: string } | { why: string }> {
  const moved = new Set<number>();
  // The oldest time seen so far, in ms. Newest-first means no later event is
  // newer than it by more than ORDER_TOLERANCE_MS.
  let floor: number | null = null;
  const sinceMs = Date.parse(since);
  let reachedStart = false;
  for (let page = 1; ; page++) {
    let events: unknown[];
    try {
      events = await src.repoEvents(page);
    } catch (e) {
      const message = (e as Error).message;
      if (!PAGINATION_LIMITED.test(message)) throw e;
      // What was read so far is returned, so a hand edit found before the cap is still named.
      return { issues: moved, limitedWhy: `the repository's issue events could not be read past GitHub's page limit: stopped at page ${page} before reaching ${since} (${message})` };
    }
    if (!Array.isArray(events)) return { why: "the repository's issue events could not be read" };
    for (const e of events as Node[]) {
      const at = typeof e.created_at === "string" ? e.created_at : null;
      if (at === null) return { why: "a repository issue event carried no time" };
      // The window start is found by skipping events before `since`, which is
      // only sound newest-first. MEASURED on 2026-11-18:
      // GET /repos/{owner}/{repo}/issues/events returns newest first. Checked
      // on every event rather than trusted, so a feed in any other order
      // refuses. The read ends on a short page, or once a page lies past the
      // window by more than the tolerance (#3598).
      // #3423: the feed is ordered by event id, and created_at can invert by
      // a second between neighbours (2026-11-29T14:10:11Z follows
      // 2026-11-29T14:10:10Z), so only a jump past the tolerance refuses.
      const atMs = Date.parse(at);
      if (Number.isNaN(atMs)) return { why: `a repository issue event carried an unreadable time (${at})` };
      if (floor !== null && atMs > floor + ORDER_TOLERANCE_MS) {
        return { why: `the repository's issue events are not newest-first (${at} follows ${new Date(floor).toISOString().replace(".000Z", "Z")}), so where the window starts cannot be found` };
      }
      floor = floor === null ? atMs : Math.min(floor, atMs);
      // Skipped when before the window. The read does NOT end here: an event
      // on a later page may still be out of order, and only reading it can
      // refuse (#3423 round 2) while it stays within the tolerance of the window.
      if (atMs < sinceMs) {
        reachedStart = true;
        continue;
      }
      if (e.event !== "milestoned" && e.event !== "demilestoned") continue;
      const title = (e.milestone as Node | null | undefined)?.title;
      const n = (e.issue as Node | null | undefined)?.number;
      if (typeof title === "string" && titles.has(title) && typeof n === "number" && !current.has(n)) moved.add(n);
    }
    // A short page is the end of the history.
    if (events.length < 100) break;
    // #3598: the feed is newest-first and created_at inverts by at most the
    // tolerance between neighbours, so once the oldest event seen is more than
    // the tolerance before the window, nothing later can be inside it. Reading
    // on only walks toward GitHub's page cap, which the board has outgrown.
    if (floor !== null && floor + ORDER_TOLERANCE_MS < sinceMs) break;
  }
  if (!reachedStart) return { why: `the repository's issue events ended before ${since}, so the start of the window was never read` };
  return { issues: moved };
}

/** The whole reading: writes on every issue the payload holds or held. */
export async function readPayloadWrites(
  src: HandEditsSource,
  repo: string,
  prefix: string,
  since: string,
): Promise<{ writes: BoardWrite[]; comments: IssueCommentRead[]; issues: number; limitedWhy?: string } | { why: string }> {
  const [owner, name] = repo.split("/");
  if (!owner || !name) return { why: `--repo ${JSON.stringify(repo)} is not owner/name` };
  const family = await readFamily(src, owner, name, prefix);
  if ("why" in family) return family;
  const writes: BoardWrite[] = [];
  const comments: IssueCommentRead[] = [];
  const read = async (numbers: Iterable<number>): Promise<string | null> => {
    for (const n of numbers) {
      const r = await readIssueWrites(src, owner, name, n);
      if ("why" in r) return r.why;
      writes.push(...r.writes);
      comments.push(...r.comments);
    }
    return null;
  };
  const failed = await read([...family.issues].sort((a, b) => a - b));
  if (failed !== null) return { why: failed };
  const moved = await movedSince(src, family.titles, family.issues, since);
  if ("why" in moved) return moved;
  const again = await read([...moved.issues].sort((a, b) => a - b));
  if (again !== null) return { why: again };
  return { writes, comments, issues: family.issues.size + moved.issues.size, ...(moved.limitedWhy === undefined ? {} : { limitedWhy: moved.limitedWhy }) };
}

function liveSource(repo: string): HandEditsSource {
  const [owner, name] = repo.split("/");
  const client = createGitHubClient() as unknown as {
    graphql: (q: string, v: Record<string, unknown>) => Promise<unknown>;
    request: (route: string, params: Record<string, unknown>) => Promise<{ data: unknown[] }>;
  };
  return {
    graphql: (q, v) => client.graphql(q, v),
    repoEvents: async page => {
      const r = await client.request("GET /repos/{owner}/{repo}/issues/events", {
        owner,
        repo: name,
        per_page: 100,
        page,
      });
      return r.data;
    },
  };
}

export async function main(
  argv: readonly string[],
  deps: { source: (repo: string) => HandEditsSource; identity: PipelineIdentity; holdLabels?: readonly string[] },
): Promise<{ code: number; lines: string[] }> {
  const { values } = parseArgs({
    args: [...argv],
    options: { prefix: { type: "string" }, repo: { type: "string" } },
    strict: true,
  });
  const given = readMilestonePrefix(values.prefix);
  const prefix = given.kind === "given" ? given.prefix : "";
  const repo = values.repo?.trim() ?? "";
  if (prefix === "" || repo === "") {
    return {
      code: HAND_EDITS_REFUSAL_EXIT,
      lines: [`${COMMAND}: UNMEASURED — --prefix and --repo are both required, e.g. --prefix Convergence --repo owner/name`],
    };
  }
  let read: { writes: BoardWrite[]; comments: IssueCommentRead[]; issues: number; limitedWhy?: string } | { why: string } | null =
    null;
  const { since } = deps.identity;
  if (deps.identity.account !== null && since !== null && !Number.isNaN(Date.parse(since))) {
    try {
      read = await readPayloadWrites(deps.source(repo), repo, prefix, since);
    } catch (e) {
      // A token without `read:project` is refused here by GitHub. That is
      // UNMEASURED: a status move by hand would be invisible to this read.
      read = { why: `the board could not be read: ${(e as Error).message}` };
    }
  }
  const writes = read !== null && "writes" in read ? read.writes : null;
  const limitedWhy = read !== null && "limitedWhy" in read && read.limitedWhy !== undefined ? read.limitedWhy : null;
  // #3789: a `Hold:` comment by the owner or the pipeline account declares the
  // label and Backlog writes that follow it, so they are not hand edits.
  const holds: HoldContext | undefined =
    read !== null && "comments" in read && (deps.holdLabels?.length ?? 0) > 0
      ? {
          comments: read.comments,
          owner: repo.split("/")[0] ?? "",
          holdLabels: deps.holdLabels ?? [],
          column: HOLD_COLUMN,
          pipelineAccount: deps.identity.account,
        }
      : undefined;
  const verdict = handEditVerdict(writes, deps.identity, read !== null && "why" in read ? read.why : null, holds);
  const issues = read !== null && "issues" in read ? read.issues : 0;
  // #3598: the events feed ran into GitHub's page cap. A hand edit already read
  // is still named and still fails (SHORT, below); otherwise the reading is
  // UNMEASURED by the cap alone, which has its own exit so the job can say so
  // without going red for it.
  if (limitedWhy !== null && verdict.status !== "short") {
    const also = verdict.status === "unmeasured" ? [`${COMMAND}: UNMEASURED — ${verdict.why}`] : [];
    return { code: HAND_EDITS_LIMIT_EXIT, lines: [`${COMMAND}: UNMEASURED — ${limitedWhy}`, ...also] };
  }
  if (verdict.status === "unmeasured") {
    return { code: HAND_EDITS_REFUSAL_EXIT, lines: [`${COMMAND}: UNMEASURED — ${verdict.why}`] };
  }
  if (verdict.status === "met") {
    return {
      code: 0,
      lines: [
        `${COMMAND}: MET — no board write by a person since ${verdict.since} ` +
          `(${verdict.read} writes read on ${issues} issues in the ${prefix} family)`,
      ],
    };
  }
  return {
    code: HAND_EDITS_REFUSAL_EXIT,
    lines: [
      `${COMMAND}: SHORT — ${verdict.edits.length} hand edit(s) since ${verdict.since} on the ${prefix} family:`,
      ...verdict.edits.map(e => `  ${e}`),
    ],
  };
}

if (import.meta.main) {
  const root = process.cwd();
  let holdLabels: string[];
  try {
    holdLabels = readHoldLabels(root);
  } catch (e) {
    // A corrupt `board.holdLabels` leaves the reading unable to say which
    // writes a hold declared: UNMEASURED, never a quiet "excuse nothing".
    console.log(`${COMMAND}: UNMEASURED — \`board.holdLabels\` could not be read: ${(e as Error).message}`);
    process.exit(HAND_EDITS_REFUSAL_EXIT);
  }
  const out = await main(process.argv.slice(2), {
    source: liveSource,
    identity: { account: readPipelineAccount(root), since: readPipelineSince(root) },
    holdLabels,
  });
  for (const l of out.lines) console.log(l);
  process.exit(out.code);
}
