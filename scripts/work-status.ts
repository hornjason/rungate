/**
 * What is the state of the work we agreed on — read live, from the systems
 * that own the answer, never from a session's memory.
 *
 * ## Two sources, and they own different questions
 *
 * **GitHub owns the state of work.** Whether an issue is open, what blocks it,
 * who claimed it, which pull request touches it, what column it sits in. Every
 * one of those is asked of GitHub on every run (what blocks an issue, for open
 * issues only: a closed issue's blockers are not read), conditionally: an unchanged
 * answer (304) returns the copy kept under ~/.rungate/etag-cache/, which holds
 * issue, pull-request, comment and blocker pages, never a reading kept by hand.
 *
 * **`project-state.json` owns the plan** — AGENTS.md rule 10, the one place a
 * done-condition lives. Its `stages` are read on every run (#1984) and
 * nothing about them is restated here.
 *
 * Read-only against the repo and GitHub. Its one write is that ETag cache
 * (#3447, #3547), one file per repository; where it is unwritable every
 * read is simply unconditional.
 */
// #5059: a transient 502/503/504 is retried before the throw in `gql` (shared with board-ready, #5051).
import { retryTransient } from "../lib/retry-transient";
import { assertTokenMayReach, parseOwnerRepo, resolveGitHubToken } from "../lib/github";
import {
  NO_MILESTONE,
  conditionalList,
  coreCallsLine,
  countsAsCoreCall,
  loadEtagCache,
  saveEtagCache,
  isPickable,
  milestoneOf,
  milestoneRollup,
  goalLines,
  goalReading,
  ladderLines,
  ladderReport,
  netGrowthLine,
  readyRefusal,
  readyScopeLines,
  resolveFocus,
  milestoneViewLines,
  milestoneViewRows,
  newStatusView,
  planView,
  pullRequestViewLines,
  readyLaneOrder,
  readyViewLines,
  statusJson,
  endedJson,
  planSection,
  readySection,
  gateRun,
  workStatusCandidates,
  readyCensus,
  mergedCriterionLines,
  mergedAuthor,
  MERGED_WINDOW_HOURS,
  withReadTimeout,
  type MergedPullRequest,
} from "../lib/work-status";
import {
  NET_GROWTH_CEILING,
  QUEUE_FILINGS_PER_RUN,
  committedFilingCap,
  netGrowthCeiling,
  repoFilingsCap,
  readNetGrowth,
} from "../lib/issue-filing-gate";
import { gitCommittedFiles, readCommittedConfig } from "../lib/config-loader";
import { readSuccessDoc } from "../lib/success-doc";
import {
  boardReadInFull,
  boardStatusReading,
  emptyBoardLine,
  handPlacedInReview,
  assignedInReviewCount,
  handPlacedInReviewLine,
  laneHealth,
  laneHealthLines,
  workVerdict,
  type BoardStatusReading,
} from "../lib/board-lane-health";
import {
  declaredClosingIn,
  issuesWithUncommittedWork,
  localCommitsFor,
  openPullRequestReading,
  readLocalWork,
  readPushedBranches,
  readWorktreeStates,
  goneWorktreeLines,
} from "../lib/local-work";
import {
  activeMilestone,
  placementCensus,
  placementOf,
  readyCap,
  readyDepth,
  needsCriterionLine,
  servesCriterionLine,
  workNextReading,
  type Throughput,
} from "../lib/board-ready-rule";
import { specCriteriaIn } from "../lib/board-mirror";
import { enginePrefixReading, readPipelineAccountStrict, readBoardProjectId, readExpediteLabel, readHoldLabels, readReadyFloor } from "../lib/config-readers";
import { measureClosedIssues } from "../lib/board-throughput";
import { nextCursor } from "../lib/graphql-cursor";
import { closingCriteria } from "../lib/closing-reference-audit";
import {
  attachFileComments,
  fileOverlapGroups,
  issueFilesReading,
  markerLines,
  overlapLines,
} from "../lib/issue-file-overlap";
import { resolveRepo } from "./status-view";
import { readFileSync, writeSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";

// **`--json` (#3188)**: stdout is ONE JSON object, rendered from `view`, the
// same object the text sections below render from. The text is silenced for
// the run; the refusal messages are written to stderr (see before the gate).
const JSON_MODE = Bun.argv.includes("--json");
if (JSON_MODE) console.log = () => {};
const view = newStatusView();
// **Every exit prints the object (#3464).** A run that ends before the write
// ahead of the Ready gate — an argument or credential refusal (2), a thrown
// error (1) — prints the object with `run.exit`, `run.reason` and the sections
// it never reached UNMEASURED, so a coordinator never reads empty stdout as a
// lane. Written synchronously: the process is about to exit.
let jsonWritten = false;
function ended(exit: number, reason: string): void {
  if (JSON_MODE && !jsonWritten) {
    jsonWritten = true;
    writeSync(1, endedJson(view, exit, reason) + "\n");
  }
}
// #3464, decision on #3464 (option C): an uncaught error or unhandled rejection
// ends the run at once. The object says exit 1 and so does the process, and no
// later section or gate can write a second reading over it.
let exiting = false;
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, e => {
    if (!exiting) {
      exiting = true;
      console.error(e);
      ended(1, `UNMEASURED: the run threw: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
  });
}

// **The tree every read below names** (#1968, Claim 2), read once:
// `--project-root <dir>`, else the directory the run started in — the shape
// `board-mirror.ts` takes. Config, local branches and worktrees all come from
// it. A flag with no directory after it is refused rather than read as the
// current one, the same reasoning as `--milestone` below.
const ROOT = (() => {
  const i = Bun.argv.indexOf("--project-root");
  if (i === -1) return process.cwd();
  const dir = Bun.argv[i + 1];
  if (dir === undefined || dir.trim() === "" || dir.startsWith("--")) {
    const why = "UNMEASURED: --project-root needs a directory after it. Nothing was read.";
    console.error(why);
    ended(2, why);
    process.exit(2);
  }
  return resolve(dir);
})();
// The board from project config, never a literal (#1719, SC-2621). Read
// before the credential: a run with nowhere to look is refused on that, not
// on what it would have looked with.
const PROJECT = readBoardProjectId(ROOT);
if (PROJECT === null) {
  const why =
    "UNMEASURED: no board is configured — board.id is absent or blank in this project's " +
    "harness config, so there is no board to read the lanes from. Nothing was read.";
  console.error(why);
  ended(2, why);
  process.exit(2);
}
// **The repository every read below names** (#2482, ADR-023): `--repo`, then
// `GITHUB_REPOSITORY`, then ROOT's origin remote, through `rungate board`'s
// own resolver so the two commands cannot disagree about which repository a
// checkout is. This was a constant, so run in a consumer the report listed
// rungate's issues under the consumer's board. Read after the board and
// before the credential; a name that is not `owner/name` is refused here,
// never sent to the API to come back as an empty repository.
const repoReading = ((): { repo: string } | { why: string } => {
  const named = resolveRepo(Bun.argv.slice(2), process.env, ROOT);
  if (named === null) return { why: "no --repo, no GITHUB_REPOSITORY, and no GitHub origin remote" };
  try {
    const { owner, repo } = parseOwnerRepo(named);
    return { repo: `${owner}/${repo}` };
  } catch (e) {
    return { why: (e as Error).message };
  }
})();
if ("why" in repoReading) {
  const why =
    `UNMEASURED: no repository to read (${repoReading.why}). Name it with --repo owner/name, ` +
    "set GITHUB_REPOSITORY, or run it in a checkout whose origin remote is on GitHub. Nothing was read.";
  console.error(why);
  ended(2, why);
  process.exit(2);
}
const REPO = repoReading.repo;
console.log(`Repository: ${REPO}`);
// **Split once, so GraphQL and REST cannot disagree about the repository.**
// Two queries below spelled the owner and name as literals themselves while
// every REST path was built from `REPO` — two deciders over one fact. This
// repository was renamed on 2026-10-28, and GitHub redirects the old name, so
// after a rename the literals would have gone on WORKING against the wrong
// repository while the REST reads followed the constant: one table, two
// repositories, no error. Caught in review of #1740.
const [OWNER, NAME] = REPO.split("/");

/**
 * WHICH MILESTONE TO DETAIL — and the default is EVERY ONE.
 *
 * This was `const MILESTONE = "Issue intake"`, a hardcoded title, and on
 * 2026-11-06 that milestone held **1 open issue of the repository's 82**.
 * The other 81 — eight Convergence lanes, nine Pipeline lanes, and 26 issues
 * with no milestone at all — did not appear in the report anybody read the
 * status from. Nobody forgot them; the instrument was narrower than the
 * work, which is a quieter way to lose things than forgetting.
 *
 * Jason, 2026-11-06: *"it should read everything, not just one milestone …
 * and we should be able to pin it to, or say what milestone we want to
 * check, whichever one we're working on"*.
 *
 *   bun scripts/work-status.ts                        every milestone
 *   bun scripts/work-status.ts --milestone "Issue intake"
 *   bun scripts/work-status.ts --milestone none       the unmilestoned lane
 *
 * A name matching nothing is REFUSED, naming what exists. An empty focused
 * report and a typo are the same bytes otherwise.
 */
const askedMilestone = (() => {
  const i = Bun.argv.indexOf("--milestone");
  if (i === -1) return undefined;
  // **`--milestone` as the last argument is a MISTAKE, not a default.**
  // `Bun.argv[i + 1]` is `undefined` there, which `resolveFocus` cannot tell
  // from the flag never being passed — so a typed-and-truncated command
  // printed the whole report and looked like it had honoured the pin. The
  // empty string is the flag-present-value-absent reading, and `resolveFocus`
  // refuses it the way it refuses a name that matches nothing.
  return Bun.argv[i + 1] ?? "";
})();

// `resolveGitHubToken()`, never the raw environment variable — this file
// read it by name and printed "UNMEASURED: no credential" on a machine
// holding a perfectly good one, because `gh auth login` sets `GH_TOKEN` and
// exports nothing else. That is #139/#140 exactly, which cost
// this repository a month of silently broken Octokit calls and is the reason
// `resolveGitHubToken` exists at all. A status tool that reports no
// credential when there is one is the precise failure this whole script was
// written to stop.
//
// `test/token-host-allowlist.test.ts` now asserts it as a census: no file
// outside `lib/github.ts` may read the variable, so the next one fails the
// suite rather than the user.
const token = resolveGitHubToken();
if (!token) {
  const why =
    "UNMEASURED: no GitHub credential. GITHUB_TOKEN and GH_TOKEN are not set and `gh` holds no login — " +
    "run `gh auth login`, or set GH_TOKEN";
  console.error(why);
  ended(2, why);
  process.exit(2);
}
const H = { authorization: `bearer ${token}`, accept: "application/vnd.github+json" };

/** A redirect loop is a bug or an attack; neither deserves unbounded hops. */
const MAX_REDIRECTS = 5;
// #3547: the run's core-REST spend, and the one disk cache every conditional
// read (issues, blockers, pull requests, comments) shares. `listReads` counts
// the list pages; the blockers keep their own tally for their own line.
let coreCalls = 0;
const etagFile = join(
  process.env.RUNGATE_ETAG_CACHE_DIR || join(homedir(), ".rungate", "etag-cache"),
  `work-status-blocked-by-${REPO.replace(/[^A-Za-z0-9._-]/g, "_")}.json`,
);
const etagCache = loadEtagCache(etagFile);
const listReads = { fetched: 0, notModified: 0 };
const blockerReads = { fetched: 0, notModified: 0 };
// #4518: a save that failed once printed nothing, and every later run read in full.
function saveCache(): void {
  // A run that fetched nothing changed nothing: skip rewriting a cache that can be tens of MB.
  if (listReads.fetched + blockerReads.fetched === 0) return;
  const reason = saveEtagCache(etagFile, etagCache);
  if (reason !== null) {
    try {
      writeSync(2, `ETag cache not written, so the next run reads in full: ${reason}\n`);
    } catch {
      // A closed pipe must not turn the Ready gate's exit code into a crash.
    }
  }
}
// The cache is written and the spend printed on every exit after the credential
// check (which spent nothing), including the `process.exit` calls of the Ready
// gate, so the last line of a run that made calls is the count
// (stderr under --json, whose stdout is one object). Synchronous: the process is leaving.
process.on("exit", () => {
  saveCache();
  try {
    writeSync(JSON_MODE ? 2 : 1, coreCallsLine(coreCalls) + "\n");
  } catch {
    // A closed pipe must not turn the Ready gate's exit code into a crash.
  }
});

/**
 * **Abandon a response, and release its socket on the way out.**
 *
 * An unconsumed body holds its connection out of the pool. The redirect hop in
 * `send()` was fixed for this first, with a comment claiming it was the only
 * place a Response is discarded unparsed — which review of #1740 showed was
 * false: the four `throw` paths below abandon one too, and each leaks a
 * connection on every error response.
 *
 * Today this script exits on the first such throw, so the leak is unobservable
 * from here. That is an argument about the caller, not about the function, and
 * it stops holding the moment anything wraps these in a `try` and continues.
 * One helper, so there is a single binding to mutate rather than four sites to
 * remember — see `.claude/rules/checks-must-be-able-to-fail.md`.
 */
async function releaseAndThrow(r: Response, message: string): Promise<never> {
  await r.body?.cancel().catch(() => {});
  throw new Error(message);
}

/**
 * One request, with the token, and **every hop checked before it is taken.**
 *
 * The first version of this checked `r.url` after the fetch returned. Security
 * review called that TOCTOU and was right: by the time a landing URL can be
 * read, the request has already been made and the credential has already
 * gone. A detector that runs after the exfiltration is a log line, not a
 * control.
 *
 * So redirects are **not** followed automatically. A 3xx stops here, its
 * `Location` is validated like any other untrusted URL, and only then is the
 * request re-issued. `redirect: "manual"` also makes `r.url` equal the URL we
 * asked for, which is why no post-hoc assertion on it remains — it could no
 * longer disagree, and a check that cannot fail is worse than none
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
async function send(url: string, init: RequestInit = {}): Promise<Response> {
  let target = assertTokenMayReach(url, "request URL").toString();
  // **`hop === 0` is the ORIGINAL request, not a redirect.** Hops 1..5 are the
  // five redirects `MAX_REDIRECTS` permits, so `<=` is correct and six fetches
  // is the right number: one request plus five redirects. Review of #1740 read
  // this as an off-by-one that tolerates six redirects and proposed
  // `hop < MAX_REDIRECTS`, which would allow only four — the bound and the
  // name agree today and that change would break the agreement. The loop was
  // legible enough to be wrong about, which is this comment's reason to exist.
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const r = await fetch(target, withReadTimeout({ ...init, headers: { ...H, ...(init.headers ?? {}) }, redirect: "manual" }));
    if (countsAsCoreCall(target, r.status)) coreCalls++;
    // A 304 answers a conditional request and is not a redirect (#3447).
    if (r.status === 304 || r.status < 300 || r.status > 399) return r;
    // **Release the connection before taking the next hop.** An unconsumed
    // body holds its socket out of the pool, and this script is nothing but
    // sequential requests — a per-issue dependency call and a timeline page
    // for every open issue. Caught in review of #1740. `cancel()` on a
    // 3xx discards a body nothing reads: every branch below either throws
    // or re-fetches, so there is no path that wanted it.
    await r.body?.cancel().catch(() => {});
    const location = r.headers.get("location");
    // `return`, not a bare `await`: the helper's `Promise<never>` only narrows
    // `location` for the line below if control-flow analysis can see this
    // branch does not fall through.
    if (location === null) return releaseAndThrow(r, `${r.status} from ${target} with no Location header`);
    target = assertTokenMayReach(location, "Location header", target).toString();
  }
  throw new Error(`more than ${MAX_REDIRECTS} redirects starting at ${url}`);
}

async function rest(path: string): Promise<any> {
  const r = await send(`https://api.github.com/${path}`);
  if (!r.ok) await releaseAndThrow(r, `${r.status} on ${path}`);
  return r.json();
}

/**
 * Every LIST read goes through here, and it follows `Link: rel="next"` to the
 * end.
 *
 * Caught in review of #1740: three list reads took a single page while
 * `boardStatus()` beside them paginated correctly. At 84 open issues the next
 * sixteen would have vanished from "N unblocked across the repo" with no
 * truncation notice — the same shape as the search qualifier this file was
 * written to avoid, arriving by a different route. A silently short list is
 * not a smaller answer, it is a wrong one.
 *
 * **The next URL is a response header, so the responder chooses it.** Every
 * hop is checked against `lib/github.ts` before the token goes with it —
 * same decider `GITHUB_API_URL` has used since security review flagged that
 * variable, asked of the second input that has the same shape.
 */
async function restAll(path: string): Promise<any[]> {
  // #3547: every page is a conditional read, kept on disk. An unchanged list
  // is 304s, which GitHub does not charge; only a changed page costs a call.
  return conditionalList(
    `https://api.github.com/${path}${path.includes("?") ? "&" : "?"}per_page=100`,
    (url, headers) => send(url, { headers }),
    etagCache,
    listReads,
    (next, from) => assertTokenMayReach(next, 'Link rel="next"', from).toString(),
  );
}
/**
 * The GraphQL endpoint, through the SAME `send()` as every REST read.
 *
 * It was exempted at first on the reasoning that the URL is a literal we
 * wrote and GitHub does not redirect it. Review round 7 rejected that, and
 * was right twice over: the exemption was a sentence rather than a
 * mechanism, and a *literal request* URL says nothing about where a 30x
 * would send the token next. Exempting one member of a population by
 * argument is how the population stops being fixed — the test below now
 * asserts every credentialed fetch, with no carve-out.
 */
async function gql(query: string, variables: Record<string, unknown> = {}): Promise<any> {
  // A 502, 503 or 504 is retried three times with backoff (#5059); a 401, a 403
  // and every other non-2xx still throw on the first response.
  const r = await retryTransient(() =>
    send("https://api.github.com/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    }),
  );
  // `r.ok` first, like `rest()` and `restAll()`. GraphQL answers 200 for a
  // query error, so the `errors` check below is the usual path — but a 401,
  // a 502 or a secondary-rate-limit 403 returns a body with neither `data`
  // nor `errors`, and this returned `undefined` for all three. Every caller
  // then read a property of undefined, or worse, treated it as an empty
  // reading. Round 8 of #1740, and the same class as the rest: a site the
  // neighbouring functions guard and this one did not.
  if (!r.ok) await releaseAndThrow(r, `${r.status} from the GraphQL endpoint`);
  const j = (await r.json()) as { data?: unknown; errors?: unknown };
  if (j.errors) throw new Error(JSON.stringify(j.errors));
  return j.data;
}

/**
 * Board Status per issue number. The board is the only place this lives.
 *
 * **`fieldValues` pages too.** It was `first:20`, exempted by the reasoning
 * that a project item has a bounded number of fields — which is the fourth
 * time on this day's work that "bounded in practice" was the thing that was
 * wrong. A Status value on page two and an item with no Status at all
 * produce the same `undefined`, and telling a reading apart from an absence
 * is this script's entire subject, so a truncated page says so.
 */
/**
 * **`abandonedOnBoard` comes from the same pass as the lane counts, and
 * that is the point.** The Cancelled row's numerator is a count of board
 * items; its denominator used to be a count of repository issues, so the
 * row compared two populations and reported a gap no writer could close.
 * Taking both from one traversal makes them the same set by construction —
 * a second query would be a second population one edit away from drifting
 * apart again (SC-2730).
 */
async function boardStatus(): Promise<{
  /**
   * Each issue card's Status, and the cards whose field page was cut before a
   * Status was read: `boardStatusReading`'s, so whether the board was read in
   * full is carried from the page that was cut, never read off a status name
   * (#2965).
   */
  board: BoardStatusReading;
  abandonedOnBoard: number;
  /**
   * Per lane, the cards this reading DROPPED — #1842.
   *
   * Everything below keys on an issue number, and a draft card has none, so
   * a draft is invisible to every tool in this repository: the pickable
   * list, the blocked-by edges, the stale-claim sweep and the lane counts
   * all skip it. Ready reported `1` on 2026-11-06 while the column
   * physically held two cards, and the second was a draft.
   *
   * That is a slot the depth rule budgeted for workable items, occupied by
   * something nothing can dispatch. Counting it here does not make it
   * dispatchable — it makes the gap SAYABLE, which is the difference
   * between a lane that is short and a lane that looks full.
   */
  unseenByLane: Map<string, number>;
}> {
  const q = `query($p:ID!,$c:String){node(id:$p){... on ProjectV2{items(first:100,after:$c){
    pageInfo{hasNextPage endCursor}
    nodes{fieldValues(first:100){pageInfo{hasNextPage}
      nodes{... on ProjectV2ItemFieldSingleSelectValue{
      name field{... on ProjectV2FieldCommon{name}}}}}
      content{__typename ... on Issue{number stateReason}}}}}}}`;
  const cards: Array<{ number: number; fieldValues: any }> = [];
  const unseenByLane = new Map<string, number>();
  let abandonedOnBoard = 0;
  let c: string | null = null;
  do {
    const d = await gql(q, { p: PROJECT, c });
    for (const n of d.node.items.nodes) {
      if (n.content?.__typename !== "Issue") {
        // Counted BEFORE the skip, against the lane it sits in. A draft
        // carries no `content.number`, so this is the only point in the
        // whole report where its existence is observable at all.
        const lane = n.fieldValues.nodes.find((f: any) => f?.field?.name === "Status")?.name;
        if (lane !== undefined) unseenByLane.set(lane, (unseenByLane.get(lane) ?? 0) + 1);
        continue;
      }
      // Both reasons, matching Cancelled's entry condition in
      // specs/BOARD-FLOW-SPEC.md and ABANDONED in lib/board-flow.ts.
      if (n.content.stateReason === "NOT_PLANNED" || n.content.stateReason === "DUPLICATE") {
        abandonedOnBoard++;
      }
      cards.push({ number: n.content.number, fieldValues: n.fieldValues });
    }
    // A board read only in part makes every lane count a floor. It
    // throws rather than returning what arrived: `complete` is read from the
    // cards' truncated field pages, and a short list would hold none.
    const step = nextCursor(d.node.items.pageInfo);
    if (step.kind === "unreadable") throw new Error(`the board stopped paging — ${step.why}`);
    c = step.kind === "more" ? step.cursor : null;
  } while (c);
  return { board: boardStatusReading(cards), abandonedOnBoard, unseenByLane };
}

const bar = (s: string) => console.log(`\n${s}\n${"─".repeat(s.length)}`);

const { board, abandonedOnBoard, unseenByLane } = await boardStatus();
const status = board.statuses;

// ── the plan ────────────────────────────────────────────────────────────────
//
// Read, not transcribed (#1984). This section used to print a hand-typed
// eight-row array that called itself a known defect, while the stage ladder
// rule 10 names as the plan appeared in no report: nine open items were
// invisible to every session that read this to decide what to work on.
// `ladderReport` decides; `ladderLines` only prints. Absent, unparseable and
// malformed each print UNMEASURED with their own reason, never an empty list.
bar("THE PLAN — stages from project-state.json, read every run");
// The project's plan, under the project root (#2482). Read beside the script,
// a consumer's run would read the installed package's copy instead.
const STATE_FILE = join(ROOT, "project-state.json");
// Absent, unreadable, a directory, or gone between two calls: each is "could
// not be read", which `ladderReport` turns into UNMEASURED. One read, no
// existence pre-check, so no read can throw past it and take the report down.
let planSource: string | null = null;
try {
  planSource = readFileSync(STATE_FILE, "utf-8");
} catch {
  planSource = null;
}
// #2925, SC-2822: the goal, and where it came from. With no goal in the plan
// it is SUCCESS.md's `## The thing`, read from the same project root.
const goalRead = goalReading(planSource, "project-state.json", readSuccessDoc(ROOT));
const ladderRead = ladderReport(planSource, "project-state.json");
view.plan = planView(goalRead, ladderRead);
view.sections.plan = planSection(goalRead, ladderRead);
for (const line of goalLines(goalRead)) console.log(line);
for (const line of ladderLines(ladderRead)) console.log(line);

// ── every milestone, and the lane that is not one ───────────────────────────
//
// THE BLOCKERS ARE FETCHED ONCE AND SHARED. The rollup needs them per issue
// (how many are blocked, how many are startable) and so does the detail
// block below. Two reads of the same endpoint would be two deciders over one
// fact and twice the API budget, and the table and the detail could then
// disagree about the same issue inside one report.
//
// `/issues` returns pull requests too, which is why `pull_request` is
// filtered rather than assumed absent: a PR counted as an issue inflates
// every lane it lands in.
//
// #4518: the list is read OLDEST first and sorted back. GitHub pages it by
// cursor (`after=<last row of the previous page>`), so newest first a new
// issue moves every page boundary and every page URL, and none can answer 304
// or be found again in the cache. Oldest first, a new issue changes the last
// page only.
const allIssues = (await restAll(`repos/${REPO}/issues?state=all&sort=created&direction=asc`))
  .filter((i: any) => !i.pull_request)
  .sort((a: any, b: any) => b.number - a.number);
const blockersByIssue = new Map<number, { state: string; number: number }[]>();
// #3447: the per-issue blocker read has its own hourly bucket, and one
// unconditional read per issue per run from two lanes spent it. Each page is
// read with If-None-Match and its ETag kept on disk: an unchanged issue is a
// 304, which counts against no limit.
try {
  // #3547: only an OPEN issue's blockers are read. The rollup consults them
  // for open issues alone, and on this repository 1553 of 1597 issues are
  // closed; their blocker lists embed the (still moving) blocking issues, so
  // ~190 of them came back 200 on every run, uncacheable and unneeded.
  for (const i of allIssues.filter((x: any) => x.state === "open")) {
    blockersByIssue.set(
      i.number,
      await conditionalList(
        `https://api.github.com/repos/${REPO}/issues/${i.number}/dependencies/blocked_by?per_page=100`,
        (url, headers) => send(url, { headers }),
        etagCache,
        blockerReads,
        (next, from) => assertTokenMayReach(next, 'Link rel="next"', from).toString(),
      ),
    );
  }
} finally {
  // What was read before a failure is kept, so the next run starts further on.
  // No `catch` and no exit here: a spent bucket throws `RateLimitSpent`, whose
  // message names the bucket, the endpoint and the reset time and starts with
  // UNMEASURED. An exit written here would be a new guard before the section
  // (#1983) for no gain.
  saveCache();
}
console.log(
  `Blocker reads: ${blockerReads.notModified} unchanged (304, uncounted), ${blockerReads.fetched} fetched`,
);
const rollupInput = allIssues.map((i: any) => ({
  ...i,
  blockers: blockersByIssue.get(i.number) ?? [],
}));
const rollup = milestoneRollup(rollupInput);
const focus = resolveFocus(
  askedMilestone,
  rollup.map(r => r.milestone).filter(m => m !== NO_MILESTONE),
);

if (focus.kind === "unknown") {
  console.error(
    `\nUNMEASURED: no milestone is called "${focus.asked}", so nothing was selected and an ` +
      `empty report would look exactly like a milestone whose work is finished.\n\nThese exist:\n` +
      focus.known.map(k => `  ${k}`).join("\n") +
      `\n  none   — the ${NO_MILESTONE} lane\n  all    — every one (the default)\n`,
  );
  ended(2, `UNMEASURED: no milestone is called "${focus.asked}"; these exist: ${[...focus.known, "none", "all"].join(", ")}`);
  process.exit(2);
}

bar("EVERY MILESTONE — open, and what is actually startable in each");
view.milestones = milestoneViewRows(rollup);
view.sections.milestones = { status: "MEASURED", reason: null };
for (const line of milestoneViewLines(view)) console.log(line);
const totals = rollup.reduce(
  (a, r) => ({ open: a.open + r.open, pick: a.pick + r.pickable }),
  { open: 0, pick: 0 },
);
console.log(
  `\n  ${String(totals.open)} open across ${rollup.length} lane(s); ${totals.pick} startable today.` +
    (focus.kind === "all"
      ? `  Detail: --milestone "<name>", or --milestone none.`
      : ""),
);

// ── the focused milestone ───────────────────────────────────────────────────
const issues =
  focus.kind === "all"
    ? []
    : rollupInput
        .filter((i: any) => milestoneOf(i) === focus.title)
        .sort((a: any, b: any) => a.number - b.number);

if (focus.kind !== "all") {
  bar(`MILESTONE "${focus.title}" — every field below is a live read`);
}

for (const i of issues) {
  const blockers = blockersByIssue.get(i.number) ?? [];
  const openB = blockers.filter((b: any) => b.state === "open").map((b: any) => `#${b.number}`);
  const who = i.assignees?.length ? i.assignees.map((a: any) => a.login).join(",") : "unclaimed";
  // Paginated, like every other list in this file. `first: 20` was the last
  // unpaginated read left after round 2 fixed the REST ones, and #1592 is the
  // proof it matters: fourteen cross-references on one issue, so twenty is
  // not a comfortable ceiling, it is the next one to be hit. A silently short
  // list of linked pull requests reads as "none yet".
  const prs: string[] = [];
  let after: string | null = null;
  do {
    const linked: any = await gql(
      `query($o:String!,$n:String!,$i:Int!,$c:String){repository(owner:$o,name:$n){issue(number:$i){
         timelineItems(first:100,after:$c,itemTypes:[CROSS_REFERENCED_EVENT]){
           pageInfo{hasNextPage endCursor}
           nodes{... on CrossReferencedEvent{source{... on PullRequest{number state}}}}}}}}`,
      { o: OWNER, n: NAME, i: i.number, c: after },
    );
    const page = linked.repository.issue.timelineItems;
    for (const n of page.nodes) {
      if (n?.source?.number) prs.push(`PR#${n.source.number} ${n.source.state}`);
    }
    // A silently short list of linked pull requests reads as "none yet",
    // which is the sentence this whole report exists to stop printing
    // when it is not known to be true.
    const step = nextCursor(page.pageInfo);
    if (step.kind === "unreadable") {
      throw new Error(`#${i.number}'s linked pull requests stopped paging — ${step.why}`);
    }
    after = step.kind === "more" ? step.cursor : null;
  } while (after);
  console.log(`\n  #${i.number}  ${i.state.toUpperCase()}  board=${status.get(i.number) ?? "NOT ON BOARD"}`);
  console.log(`        ${i.title.slice(0, 72)}`);
  console.log(`        claimed by: ${who}`);
  // #3547: a closed issue's blockers are not read, so "nothing" would be a guess.
  console.log(
    `        blocked by: ${
      !blockersByIssue.has(i.number) ? "not read (closed)" : openB.length ? openB.join(", ") : "nothing — pickable"
    }`,
  );
  console.log(`        pull requests: ${prs.length ? prs.join(", ") : "none yet"}`);
}

// ── open pull requests ──────────────────────────────────────────────────────
bar("OPEN PULL REQUESTS — rollup read from GitHub, not from a previous run");
const prs = await restAll(`repos/${REPO}/pulls?state=open`);
/**
 * Issues an OPEN pull request DECLARES it closes — #1944.
 *
 * Declares, not mentions. `closingIssuesReferences` is GitHub's own
 * resolution of the closing keywords, so a status report that happens to
 * name an issue number does not count as somebody working on it. The sweep
 * learned that the expensive way (`scripts/board-status-sweep.ts`: "1 open
 * pull request" on all seven stale claims, none of them real).
 *
 * Collected inside the loop that was already running, so this costs no
 * extra request.
 */
const declaredClosing = new Set<number>();
/**
 * Pull requests whose closing list did not fit one page.
 *
 * `first:100` with a `pageInfo`, like every other list here, and no
 * exemption on the grounds that no pull request closes a hundred issues.
 * That exemption — "a sub-selection with a hard upper bound" — is the one
 * this file's own census was written to refuse after four instances in a
 * day, each repair correct and each sweep prose.
 */
const closingTruncated: number[] = [];
for (const p of prs) {
  // Variables, not interpolation — the owner and name come from `REPO` like
  // every other read, and the number stops being pasted into query text.
  const d = await gql(
    `query($o:String!,$n:String!,$i:Int!){repository(owner:$o,name:$n){pullRequest(number:$i){
       mergeStateStatus commits(last:1){nodes{commit{statusCheckRollup{state}}}}
       closingIssuesReferences(first:100){pageInfo{hasNextPage} nodes{number repository{nameWithOwner}}}}}}`,
    { o: OWNER, n: NAME, i: p.number },
  );
  const pr = d.repository.pullRequest;
  // Filtered by repository, not by number. Closing keywords resolve across
  // repositories, so `Fixes other-org/other-repo#1944` would otherwise mark
  // THIS tracker's #1944 as having an open pull request. ai-review round 5.
  for (const n of declaredClosingIn(pr.closingIssuesReferences?.nodes ?? [], REPO)) {
    declaredClosing.add(n);
  }
  if (pr.closingIssuesReferences?.pageInfo?.hasNextPage) closingTruncated.push(p.number);
  const roll = pr.commits.nodes[0]?.commit?.statusCheckRollup?.state ?? "NO CHECKS REPORTED";
  view.pullRequests.push({
    number: p.number,
    title: p.title,
    head: p.head?.ref ?? "",
    autoMerge: p.auto_merge != null,
    mergeState: pr.mergeStateStatus,
    checks: roll,
  });
}
view.sections.pullRequests = {
  status: "MEASURED",
  reason: closingTruncated.length
    ? `closing references did not fit one page on PR ${closingTruncated.map(n => `#${n}`).join(", ")}`
    : null,
};
for (const line of pullRequestViewLines(view)) console.log(line);

// ── merged pull requests and the criterion each served — #4426 ─────────────
//
// The `criteria-progress` readout row counts ticked boxes at origin/main, so a
// merge that did the work and left its box unticked moves nothing. This names,
// per merged pull request, the criterion it served and whether the box is
// ticked, so an unticked one reads as a tick task and not as done.
bar("MERGED, CRITERION TICK — pull requests by the lane's account in the last 24h");
try {
  const author = mergedAuthor(readPipelineAccountStrict(ROOT));
  const sinceMs = Date.now() - MERGED_WINDOW_HOURS * 3_600_000;
  const since = new Date(sinceMs).toISOString().replace(/\.\d+Z$/, "Z");
  const merged: MergedPullRequest[] = [];
  let mergedAfter: string | null = null;
  do {
    const page: any = await gql(
      `query($q:String!,$c:String){search(query:$q,type:ISSUE,first:100,after:$c){
         pageInfo{hasNextPage endCursor}
         nodes{... on PullRequest{number title body
           closingIssuesReferences(first:100){pageInfo{hasNextPage} nodes{number title body repository{nameWithOwner}}}}}}}`,
      { q: `repo:${REPO} is:pr is:merged author:${author} merged:>=${since}`, c: mergedAfter },
    );
    for (const n of page.search.nodes) {
      if (!n?.number) continue;
      merged.push({
        number: n.number,
        title: n.title,
        body: n.body,
        closes: (n.closingIssuesReferences?.nodes ?? []).filter((c: any) => String(c.repository?.nameWithOwner).toLowerCase() === REPO.toLowerCase()),
        closesTruncated: n.closingIssuesReferences?.pageInfo?.hasNextPage === true,
      });
    }
    const step = nextCursor(page.search.pageInfo);
    if (step.kind === "unreadable") throw new Error(`the merged list stopped paging — ${step.why}`);
    mergedAfter = step.kind === "more" ? step.cursor : null;
  } while (mergedAfter);
  // The checkout's specs, not origin/main's: run from a current checkout this is the same tree.
  for (const line of mergedCriterionLines(merged, closingCriteria(ROOT), MERGED_WINDOW_HOURS)) console.log(line);
} catch (e) {
  console.log(`  UNMEASURED: the merged pull requests could not be read — ${(e as Error).message}`);
}

// ── what is actually being worked ──────────────────────────────────────────
//
// #1944. Every other reading on this page comes from GitHub, and GitHub
// cannot see a commit in a worktree or a file nobody has committed. #1931's
// only work was commit `3bd05a14` in `rg-wt-1931`, never pushed: the board,
// the lane health, the stale sweep and this script all reported it claimed
// and idle. The work existed and nothing could see it.
//
// This is the only caller of `workVerdict` that can read all three of its
// evidence fields, which is what makes its PARKED verdict reachable at all.
// The other two run where a laptop's git is unreachable and pass `null`.
bar("WHAT IS ACTUALLY BEING WORKED — the local half no GitHub query can see");
// The tracker's own answer to "is this a real issue". `issueFromBranch`
// reads a NAME, and a name is not a fact: `rg/2620-tick` is live here and
// the highest issue is #1973. ai-review round 2 of #1974.
const knownIssueNumbers = new Set<number>(allIssues.map((i: any) => i.number as number));
const localWork = readLocalWork(ROOT, knownIssueNumbers);
if (localWork.unattributed.size > 0) {
  for (const [branch, n] of localWork.unattributed) {
    console.log(
      `  ${branch} has ${n} unpushed commit(s) and names no issue that exists — real local ` +
        `work nothing will attribute. Rename the branch or open the issue`,
    );
  }
}
const pushedIssues = readPushedBranches(ROOT, knownIssueNumbers);
const wtStates = readWorktreeStates(ROOT);
const uncommitted = wtStates === null ? null : issuesWithUncommittedWork(wtStates, knownIssueNumbers);

// Each reading says so when it could not be taken. None of them degrades to
// "nothing found" — that is the distinction the whole feature rests on.
if (localWork.unmeasured !== null) console.log(`  ${localWork.unmeasured}`);
if (pushedIssues === null) {
  console.log("  UNMEASURED — the pushed-branch refs could not be read, so no issue here can be called unpushed");
}
if (closingTruncated.length > 0) {
  console.log(
    `  UNMEASURED — the closing-issue list was truncated on PR(s) ${closingTruncated.join(", ")}, ` +
      `so an issue they close may read as having no open pull request`,
  );
}
if (uncommitted === null) {
  console.log("  UNMEASURED — the worktree list could not be read, so uncommitted work was not looked for");
} else if (uncommitted.unread.length > 0) {
  console.log(
    `  UNMEASURED — ${uncommitted.unread.length} worktree(s) would not report a status, so work in them was not seen: ` +
      uncommitted.unread.join(", "),
  );
}
// #4372: a gone directory is a reading, with the command that clears it. Printed
// only; nothing here runs `git worktree remove` (a lane or Ops does, under the census rule).
if (uncommitted !== null) {
  for (const line of goneWorktreeLines(ROOT, uncommitted.gone)) console.log(line);
}

// `allIssues` rather than `open`: this section runs before the pickable
// walk computes that, and `allIssues` is already filtered to non-PRs.
const assignedOpen = allIssues.filter(
  (i: any) => i.state === "open" && (i.assignees?.length ?? 0) > 0,
);
const workRows = assignedOpen.map((i: any) => {
  const v = workVerdict({
    // One decider, in lib/local-work.ts, for the same reason as the other
    // two: a ternary here is reachable only by reading the source.
    openPullRequest: openPullRequestReading(declaredClosing, closingTruncated, i.number),
    pushedBranch: pushedIssues === null ? null : pushedIssues.has(i.number),
    localCommits: localCommitsFor(localWork, i.number),
  });
  const alsoDirty = uncommitted !== null && uncommitted.dirty.has(i.number);
  return { number: i.number, title: i.title as string, ...v, alsoDirty };
});

// INVISIBLE first, then UNMEASURED, then PARKED. WORKING is the expected
// state and is counted rather than listed — a page that prints every healthy
// row buries the three that need somebody.
//
// **Except when it also holds uncommitted work.** ai-review round 1 of
// #1974: the skip below came before the dirty line, so an issue with an
// open pull request AND uncommitted edits in its worktree printed nothing
// at all. That is the half of this issue's own title — "unmerged and
// uncommitted" — dropped for the subset most likely to have it, and
// uncommitted work is in no ref, so deleting the directory ends it.
const ORDER_OF_ALARM: Record<string, number> = { INVISIBLE: 0, UNMEASURED: 1, PARKED: 2, WORKING: 3 };
for (const r of [...workRows].sort(
  (a, b) => (ORDER_OF_ALARM[a.verdict] ?? 9) - (ORDER_OF_ALARM[b.verdict] ?? 9) || a.number - b.number,
)) {
  if (r.verdict === "WORKING" && !r.alsoDirty) continue;
  console.log(`  #${r.number} ${r.verdict} — ${r.title.slice(0, 48)}`);
  console.log(`      ${r.why}`);
  if (r.alsoDirty) {
    console.log(
      `      AND uncommitted changes in ${uncommitted!.dirty.get(r.number)} — not in any ref, so losing the directory loses them`,
    );
  }
}
{
  const n = (v: string) => workRows.filter(r => r.verdict === v).length;
  const dirtyRows = workRows.filter(r => r.alsoDirty).length;
  console.log(
    `\n  ${workRows.length} assigned open issue(s): ` +
      `${n("WORKING")} working, ${n("INVISIBLE")} invisible, ${n("PARKED")} parked, ${n("UNMEASURED")} unmeasured` +
      // Counted across every verdict, not only the listed ones. The count
      // is where a reader notices that a WORKING row still has work in no
      // ref at all.
      `; ${dirtyRows} with uncommitted changes in a worktree`,
  );
}

// ── what anyone may pick up ─────────────────────────────────────────────────
//
// Computed from the per-issue dependencies endpoint, one call per open issue,
// and NOT from a search qualifier. Measured 2026-11-03 on this repository with
// one query string — `is:open -is:blocked no:assignee`:
//
//     gh issue list --search  →  33     correct; excludes #1743 and #1746,
//                                       whose blockers were wired by hand
//     GraphQL `search`        →  77     `-is:blocked` silently ignored
//     REST  /search/issues    →  77     `-is:blocked` silently ignored
//
// No error on either wrong path — they return a larger set and look fine. The
// qualifier appears nowhere in GitHub's documentation, which is the same fact
// seen from the other side. So this file pays for 80-odd requests rather than
// trusting a qualifier that two of its three transports drop.
// ## Which of these two lists a reader may start from — #1842
//
// This section used to be headed PICKABLE and printed the repo-wide
// unblocked-and-unclaimed set, 36 issues on the day it was measured, while
// the Ready lane held one. Nothing in the output said *take from Ready*, so
// a session that read this report and started a sensible-looking number was
// complying with the tool and bypassing the board in the same act. Observed
// 2026-11-06: three issues in a row were worked from a dependency chain held
// in a session's context, and no instrument objected — the board happened to
// agree, which is not the same as being driven by it.
//
// The set is still computed and still printed, because it is what the
// promotion step draws from and a lane nobody can see the input to is not
// reviewable. It is printed SECOND and labelled as not startable.
bar("START HERE — the Ready lane. Nothing else on this page is startable");
// THE SAME BLOCKER READINGS THE ROLLUP USED. This loop re-fetched
// `blocked_by` for every open issue, which was a second read of the one
// endpoint and — worse than the cost — a second chance for the table above
// and the list below to disagree about the same issue inside one report.
const open = rollupInput.filter((i: any) => i.state === "open");
const pickable = open.filter((i: any) =>
  isPickable({ state: i.state, assignees: i.assignees ?? [], blockers: i.blockers }),
);

// SC-2741 (#2434): the same two ranking keys the writer reads, so this list
// is the order `board-ready` would pull in. One mapping, tested against a
// recorded REST issue in test/work-status.test.ts.
// #4165: minus what board-ready itself would not move — a hold label, or a
// DA-owned file in the body's Files section — so this count and list match it.
// A DA-owned file named only in a trusted marked comment counts (#3192), so the
// comments are read first; the later attach reads only what is still unread.
await attachFileComments([pickable], n => restAll(`repos/${REPO}/issues/${n}/comments`));
// #4434: the ids whose box is not ticked, so Ready ranks an issue naming one ahead of
// one that serves none. An unreadable spec sweep is `null`: the order is unchanged.
const specSweep = specCriteriaIn(ROOT);
const unticked: ReadonlySet<string> | null =
  specSweep.reading === "MEASURED" ? new Set(specSweep.specs.flatMap(s => s.unticked).filter(id => specSweep.ids.includes(id))) : null;
const heldCandidates = workStatusCandidates(
  pickable,
  readHoldLabels(ROOT),
  (i: any) => issueFilesReading(i.body ?? "", i.fileComments).files,
  unticked,
);
const candidateRankables = heldCandidates.candidates;
// The ENGINE milestone family, from this project's own config (#1943).
// Without it `Convergence Phase 3` outranked `Pipeline Phase 6` and the
// report printed the payload above the engine that ships it.
//
// **And it SAYS when it could not read one** — round 2 of #1965's review. A
// `null` prefix is the pre-#1943 ordering, so a run from a directory with no
// config turns the fix off and prints the payload above the engine again.
// `enginePrefixReading` separates *this tree declares one family* from *I
// could not find a config here*, which are the same `null` to
// `readBoardInputs` and different facts to a reader.
const engine = enginePrefixReading(ROOT);
if (engine.unmeasured !== null) console.error(`  ${engine.unmeasured}`);
const enginePrefix = engine.prefix;

// **The `work-this-next` bound is Ready's depth, so the depth is read here**
// (#1962). It used to be read a hundred lines further down, for the lane
// health block alone. Reading it twice would be two deciders of one number
// — `.claude/rules/checks-must-be-able-to-fail.md` — so the one read moved
// up and the lane block below consumes the same value.
const [tOwner, tName] = REPO.split("/");
const closedReadings = await measureClosedIssues(gql, tOwner!, tName!);
const throughput: Throughput | null = closedReadings?.throughput ?? null;

// Whether anybody has asked for a card to go next, and whether the ask is
// inside its bound. `null` throughput makes the cap `null`, which is
// UNMEASURED rather than a bound of zero — and UNMEASURED promotes nothing,
// which is the same direction OVER_BOUND fails in.
// `COMPLETE`: `candidateRankables` is every pickable issue not held out of
// Ready by a hold label or a DA-owned file (#4165), which is the
// whole of what this report orders — a denominator somebody chose, not a
// slice handed to this invocation (#1971 round 2).
const workNext = workNextReading(
  candidateRankables,
  readyDepth(throughput === null ? null : readyCap(throughput), readReadyFloor(ROOT)),
  "COMPLETE",
  readExpediteLabel(ROOT),
);

// The lane, read from the board — not re-derived from the candidate set.
// Deriving it would make this list and the lane-health row below two
// deciders about one question, and a board whose Ready column disagreed
// with the rule would print as agreeing.
const readyNow = readyLaneOrder(
  open.filter((i: any) => status.get(i.number) === "Ready"),
  enginePrefix,
  workNext.honoured,
  unticked,
);
// #3192: an issue whose body names no files may name them in a marked comment
// from a trusted author — the only way to name a criterion-successor issue's
// files without a hand edit to its body. Read for the two lists the collision
// rows cover, and only where the body names nothing and GitHub counts a
// comment, so an issue that names its files costs no request. Attached to the
// issue objects, which are this script's own copies, so both readings below
// see the same comments.
await attachFileComments([readyNow], n => restAll(`repos/${REPO}/issues/${n}/comments`));
view.ready = readyNow.map((i: any) => ({
  number: i.number as number,
  title: i.title as string,
  files: [...issueFilesReading(i.body ?? "", i.fileComments).files],
}));
for (const line of readyViewLines(view)) console.log(line);
// #1976, SC-2761: which of these collide on a file, so two sessions do not
// start two issues that rewrite the same one.
for (const line of overlapLines(fileOverlapGroups(readyNow), readyNow.length)) console.log(line);
for (const line of markerLines(readyNow)) console.log(line);
// #1842: say what this reading could not see. A draft has no issue number,
// so it is invisible to every tool here while still occupying a slot the
// depth rule budgeted for workable items. Reporting `1` on a column holding
// two cards is how the lane ran dry without the number moving.
const readyUnseen = unseenByLane.get("Ready") ?? 0;
view.readyNotShown = readyUnseen;
if (readyUnseen > 0) {
  console.log(
    `\n  NOT SHOWN: ${readyUnseen} card(s) in Ready ${readyUnseen === 1 ? "is" : "are"} not an issue — ` +
      "a draft or a pull request.\n" +
      "  Nothing in this repository can dispatch one: it has no number, so it cannot be\n" +
      "  assigned, blocked, aged by the stale sweep, or closed by a PR. It is holding a\n" +
      "  Ready slot. Convert it to an issue, or move it out of the lane.",
  );
}

bar("PROMOTION CANDIDATES — input to the Ready lane, NOT work to start");
console.log(
  `  ${pickable.length} unblocked and unclaimed across the repo. Computed per issue from\n` +
    "  the dependencies API, not from a search. These are what Ready draws from;\n" +
    "  starting one directly is how the board stops describing the work.",
);
for (const line of overlapLines(fileOverlapGroups(pickable), pickable.length)) console.log(line);
for (const line of markerLines(pickable)) console.log(line);

if (workNext.status !== "NONE") console.log(`\n  ${workNext.why}`);
// SC-2762: open issues that have not answered the criterion question, and the
// oldest — none of them can be expedited, and the count is printed rather
// than left for somebody to look up.
console.log(
  needsCriterionLine(
    open.map((i: any) => ({
      number: i.number,
      labels: (i.labels ?? [])
        .map((l: any) => (typeof l === "string" ? l : l?.name))
        .filter((n: any) => typeof n === "string"),
      createdAt: typeof i.created_at === "string" && i.created_at !== "" ? i.created_at : null,
    })),
  ),
);

// **The focus Ready refills from** (SC-2741, ADR-013 row 8), read over every
// OPEN issue — claimed and blocked ones included — and the same scope the
// writers apply, so this list is what the writer would actually pull.
const active = activeMilestone(
  open.map((i: any) => ({ milestone: i.milestone?.title ?? null })),
  enginePrefix,
);
const scope = readyScopeLines(candidateRankables, active, enginePrefix, workNext.honoured, pickable.length);
console.log(servesCriterionLine(scope.drawn));
console.log(`\n  Focus: ${active.why}`);
for (const line of scope.lines) console.log(line);
for (const line of heldCandidates.daOwnedLines) console.log(line);

// ## What places each candidate — #1853
//
// The list below groups by milestone, and on 2026-11-06 that put 28 of 38
// candidates in one undifferentiated `(no milestone)` row. Every one of them
// ranked `POSITIVE_INFINITY` in `readyOrder` and fell through to the issue
// number, so **the lane was ordered by age** and nothing in this report said
// so. The census is printed from `placementCensus`, the same module the
// writer sorts with, so a mutation of the placement rule moves the promotion
// order AND these three numbers.
//
// UNPLACED is its own count rather than part of `(no milestone)`: an issue
// nothing can rank reads identically to one ranked last, which is the
// distinction every row in the lane-health report below exists to keep.
const census = placementCensus(candidateRankables, enginePrefix, workNext.honoured);
console.log(
  `  work-this-next ${census.next}, placed by milestone ${census.phase}, ` +
    `UNPLACED ${census.unplaced} — of ${pickable.length}`,
);
if (scope.drawn.length > 0) {
  const top = scope.drawn.slice(0, 5);
  console.log("\n  next out of the backlog, placed phases first and then unplaced work, in plan order:");
  for (const r of top) {
    const title = pickable.find((i: any) => i.number === r.number)?.title ?? "";
    console.log(
      `    #${r.number} ${String(title).slice(0, 54).padEnd(54)} ` +
        `${placementOf(r, enginePrefix, workNext.honoured).why}`,
    );
  }
}
if (focus.kind === "all") {
  // Listed per lane, because "34 startable" is a number nobody can act on
  // and "3 startable in Phase 2" is a decision.
  for (const r of rollup) {
    const here = pickable.filter((i: any) => milestoneOf(i) === r.milestone);
    if (here.length === 0) continue;
    console.log(`\n  ${r.milestone} — ${here.length}`);
    for (const i of here.slice(0, 5)) {
      console.log(`    #${i.number} ${i.title.slice(0, 62)}`);
    }
    if (here.length > 5) {
      console.log(`    … and ${here.length - 5} more — --milestone "${r.milestone}" for all of them`);
    }
  }
} else {
  console.log(`  In "${focus.title}":`);
  const here = pickable.filter((i: any) => milestoneOf(i) === focus.title);
  if (here.length === 0) console.log("    nothing — every open issue here is claimed or blocked");
  for (const i of here) console.log(`    #${i.number} ${i.title.slice(0, 62)}`);
}
// ## Board lane health — Jason asked for this, and a count alone would not
// have answered him
//
// The counts were always available; they are not the point. Ready holding 6
// is excellent if 6 is everything eligible and total failure if 34 are, and
// the bare number cannot tell those apart. Every lane with a second source
// is reported against it, and every lane without one says so rather than
// borrowing a clean bill of health from the lanes that have one.
//
// `complete` is read from the cards whose field page `boardStatus()` saw cut
// (#2965) — a partial read and an empty lane produce the same count, and that
// ambiguity is this report's whole subject.
// **Issues only, and the header says so.** `boardStatus()` keeps items whose
// content is an Issue and drops every pull request on the board, so this
// printed `Done 28` while the board's own UI showed 47. Both are correct and
// a reader comparing them concludes one is broken — which is the precise
// failure this whole report exists to remove.
// #2087 / SC-2764: the cap the filing gate enforces right now, and the
// trailing day's counts that set it (ADR-016). Decided by the gate's own
// `netGrowthCeiling`, so this line cannot report a cap the gate does not.
bar("FILING CAP — what the trailing day's issues allow (ADR-016)");
// Committed config, as the gate reads it (#1964), so the two cannot disagree.
const filingAllowance = committedFilingCap(readCommittedConfig(gitCommittedFiles(ROOT)));
const filingCap = await netGrowthCeiling(filingAllowance, () => readNetGrowth(ROOT, Date.now()));
console.log(
  `  ${netGrowthLine(filingCap, {
    shipCap: filingAllowance.cap,
    ceiling: NET_GROWTH_CEILING,
    queueCap: QUEUE_FILINGS_PER_RUN,
    unreadable: filingAllowance.unreadable ? (filingAllowance.unreadableSource ?? "the `ship` block") : null,
    committedUnmeasured: filingAllowance.committedUnmeasured ?? null,
    repository: repoFilingsCap(filingCap.basis, filingAllowance.repoBudget, filingAllowance.unreadable),
  })}`,
);

bar("BOARD LANE HEALTH — issues only, each lane against what should be in it");
const laneCounts = new Map<string, number>();
for (const s of status.values()) laneCounts.set(s, (laneCounts.get(s) ?? 0) + 1);
// #2940: an empty board is a reading. Said once, above the lanes it explains.
const emptyLine = emptyBoardLine(status);
if (emptyLine !== null) console.log(emptyLine);
// **Cancelled is `not_planned` OR `duplicate`**, and Ready's depth is the
// delivery rate — both decided in `lib/board-throughput.ts`, which is the
// one place either is spelled. The condition is the spec's own and
// `lib/work-status.ts` already maps both reasons to ABANDONED; counting
// only the first read a lane short by every duplicate as OK (ai-review
// round 1 of #1773).
//
// **One pass answers both.** The Cancelled lane's denominator and Ready's
// depth both come from the closed issues, and they fail together, so
// `lib/board-throughput.ts` reads them once. Two passes was ai-review's
// finding on #1793 and it was right — the version before that had combined
// them, and the refactor to share a single definition of "delivered" undid
// it for no reason: both properties were available from the same page.
//
// It pages rather than searching, for the reason measured with a control on
// 2026-11-05: `reason:duplicate` returns 0 and so does `reason:bogusvalue`,
// so a qualifier the index does not understand is the same bytes as a true
// zero.
//
// **The read itself moved up to the `work-this-next` block** (#1962), which
// needs Ready's depth to bound the label. It is reported here, where the
// lane health it sizes is printed, and there is still exactly one read.
if (closedReadings === null) {
  // **Ready's depth only.** This pass no longer feeds the cancelled count,
  // and saying it did would name the wrong reading as unmeasured.
  console.log(`  (the closed-issue pass failed, so Ready's depth is UNMEASURED)`);
}
// **The board's own abandoned count, and NOT gated on the pass above.**
// The repo-wide figure is still read and still sizes nothing: it counted
// 23 where the board held 0, every one closed before lib/board-flow.ts had
// a Cancelled branch or never a board item.
//
// This was `closedReadings === null ? null : abandonedOnBoard` — the guard
// left behind when the value's source moved. A throttled closed-issue pass
// would have blanked a count `boardStatus()` had already read correctly,
// reporting the lane UNMEASURED when it was measured. A reading is
// UNMEASURED only when ITS OWN source failed, and this one's source throws
// rather than returning a partial board. ai-review round 1 of #1802.
const cancelledClosed: number | null = abandonedOnBoard;

const offBoardCount = open.filter((i: any) => !i.pull_request && !status.has(i.number)).length;

const laneReadings = laneHealth({
  counts: laneCounts,
  // #4457: the on-board issues board-ready would move (drawn: in scope, so needs-criterion and status-view cards are in neither count); the held ones are named, not counted.
  ...readyCensus(pickable, candidateRankables, (n: number) => status.has(n), scope.drawn),
  // **On the board, for the same reason Cancelled is.** An assigned issue
  // that was never added to the project cannot appear in the In progress
  // lane however well the writer works, so counting it reports a gap no
  // writer could close — the sibling of the Cancelled defect, found by
  // reading the row right above it rather than by a second review round
  // (SC-2730).
  openAssigned: open.filter(
    (i: any) => !i.pull_request && (i.assignees ?? []).length > 0 && status.has(i.number),
  ).length,
  // #4475, SC-2730: of those, the ones that left In progress by its own exit (a ready pull request declares it closes them).
  assignedInReview: assignedInReviewCount(open, status, declaredClosing),
  cancelledClosed,
  throughput,
  readyFloor: readReadyFloor(ROOT),
  complete: boardReadInFull(board),
  // #2965: the Ready row reads it, so a board offering no pickable work while
  // issues sit off it prints UNMEASURED, and the gate below refuses on that
  // row. The membership line is handed the same variable.
  offBoard: offBoardCount,
});
for (const line of laneHealthLines(laneReadings, offBoardCount)) console.log(line);
// #1921, SC-2759. In review has no denominator, but an issue card there that
// no open pull request declares is one nothing here wrote and nothing will
// move. Fed by the closing list the OPEN PULL REQUESTS section already read,
// so no new query and no sub-selection on the board walk (BR-46).
const handPlaced = handPlacedInReview({
  inReview: open
    .filter((i: any) => !i.pull_request && status.get(i.number) === "In review")
    .map((i: any) => i.number as number),
  declaredClosing,
  closingTruncated,
  complete: boardReadInFull(board),
});
console.log(handPlacedInReviewLine(handPlaced));

console.log("\n  Nothing above was remembered. Re-run to re-read.");

/**
 * A Ready lane under its depth refuses — #1842.
 *
 * SHORT was a sentence in a report before this. The report is read by whoever
 * already cared, which is the wrong population: the lane runs dry for the
 * session that was not looking. An exit code is read by everybody, so the
 * only thing standing between a drained lane and somebody noticing stops
 * being somebody's memory of a conversation.
 *
 * **One site, so a mutation has one place to land.** Setting this to `0`
 * removes the refusal and nothing else; `test/work-status.test.ts` asserts
 * the constant appears exactly once, so a later branch cannot bypass the
 * mutation by inlining its own literal
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 *
 * WHICH readings refuse is `readyRefusal`'s decision and not this file's —
 * SHORT and UNWRITTEN both do, and the second of those is the empty lane,
 * which is the case the gate exists for.
 */
export const EXIT_READY_SHORT = 3;

/**
 * A Ready lane whose state could not be established — #1842.
 *
 * Its OWN code, distinct from both success and from the refusal above. A
 * census that failed is not a lane that is fine, and it is not a lane that is
 * short either; collapsing any two of the three into one number means no
 * caller can say which it witnessed. The argument refusals keep `2`, so all
 * four outcomes this script can reach are distinguishable from each other.
 */
export const EXIT_READY_UNMEASURED = 4;

// `readyNow` is the list this report printed as startable. The gate judges
// the same number, so the page cannot disagree with itself.
// `readyUnseen` is the third: the lane's drafts and pull requests, which
// `laneCounts` drops by design (the header says "issues only"). Without it the
// gate judged a population one card smaller than the writer's and the two
// disagreed again — inside the change that exists to stop them.
// #2940, #2965: a board offering no pickable work while work is off it is
// decided in the Ready row itself, so this gate and the lane table above read
// one reading (review round 1 of #3013).
// `--json` (#3188): the object goes to stdout before the gate can exit, so a
// refused or UNMEASURED lane still hands a coordinator its data; the gate's
// own message goes to stderr, and the exit code is unchanged.
const refusal = readyRefusal(laneReadings, readyNow.length, readyUnseen);
view.readyGate = refusal?.verdict ?? "OK";
view.sections.ready = readySection(refusal);
// The code the gate exits with, decided once: the object says it and the exits below use it (#3464).
const gate = gateRun(refusal, { short: EXIT_READY_SHORT, unmeasured: EXIT_READY_UNMEASURED });
view.run = gate;
const gateExit: number = gate.exit;
if (JSON_MODE) {
  // Awaited: the gate below may `process.exit`, and Bun truncates piped
  // stdout at 64 KB when it exits right after an unawaited large write.
  await Bun.write(Bun.stdout, statusJson(view) + "\n");
  // Set only once the write succeeded: a write that rejects reaches the handler,
  // whose ended() then still writes the object (exit 1) instead of finding it "written".
  jsonWritten = true;
  console.log = console.error;
}
if (refusal?.verdict === "REFUSE") {
  console.log(
    `\n  REFUSING: Ready is ${refusal.count} of ${refusal.against} — ${refusal.why}\n` +
      "  Promote from the candidate list above, or lower the depth on purpose.\n" +
      "  A lane that is allowed to run dry is a lane nothing is working from.",
  );
  process.exit(gateExit);
}
if (refusal?.verdict === "UNMEASURED") {
  console.log(
    `\n  UNMEASURED: the Ready lane's state could not be established — ${refusal.why}\n` +
      "  This is NOT a passing reading. Nothing here says the lane is full, and\n" +
      "  nothing here says it is empty. Re-run, and if it persists, fix what the\n" +
      "  reason above names — not this gate.",
  );
  process.exit(gateExit);
}
