/**
 * #4365: the split-gate replay, runnable from a shell.
 *
 * `.github/workflows/ai-review.yml`'s unchanged-diff step re-reads a blocked round
 * against today's review threads, for one question: has a split taken every
 * blocking finding (#4062)? It builds two files for that, `round.json` (the
 * ledger's round, as `{verdict, findings}`) and `threads.json` (the review
 * threads, with each `split to #N` issue attached), and runs `ai-review-findings`
 * with `AI_REVIEW_SPLIT_REPLAY=1`. Both builders were shell inside the workflow,
 * so a shepherd who needed the answer before spending a review round rebuilt
 * them by hand.
 *
 * This is the same two builders as a module, behind
 * `rungate ai-review-findings --replay --repo <owner/name> --pr <n> [--round <k>]`.
 *
 * ## Why the workflow still holds its own jq
 *
 * The workflow runs `bunx rungate@<pin>`, a release. A workflow that called this
 * command would break on every pin from before it, and the pin cannot move in the
 * PR that adds the command. So the two builders are two spellings of one
 * reading, and `test/ai-review-findings-replay.test.ts` runs the workflow's own jq
 * over the same fixtures and compares: a change to either that the other does not
 * follow turns it red. The pin is the reason for the test, not a loophole in it.
 *
 * ## UNMEASURED is never CLEAN
 *
 * Every way of not reading the ledger or the threads returns `{ ok: false, reason }`.
 * `prepareReplay` then hands the findings reader a path that does not exist, and the
 * reader answers UNMEASURED and exits non-zero, as it does for any unreadable payload.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AI_REVIEW_LEDGER_ABSENT, AI_REVIEW_LEDGER_COMMENT_MARKER, AI_REVIEW_LEDGER_UNREADABLE, selectLedgerComment, type LedgerCandidate } from "./ai-review-rounds";
import { ghAuthToken } from "./github";
import { nextCursor } from "./graphql-cursor";

const FENCE = "```json";
const MAX_PAGES = 20;
const MAX_SPLIT_ISSUES = 10;
const REPLAY_THREADS_VAR = "AI_REVIEW_THREADS_PATH";
const REPLAY_MODE_VAR = "AI_REVIEW_SPLIT_REPLAY";

export type ReplayInputs =
  | { ok: true; round: number; payload: string; threads: string }
  | { ok: false; reason: string };

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The fenced JSON block of the ledger comment, as the workflow's `fenced=` filter cuts it. */
export function ledgerBlock(commentBody: string): string | null {
  const afterMarker = commentBody.split(AI_REVIEW_LEDGER_COMMENT_MARKER);
  if (afterMarker.length < 2) return null;
  const fenced = afterMarker.slice(1).join(AI_REVIEW_LEDGER_COMMENT_MARKER).split(FENCE);
  if (fenced.length < 2) return null;
  const lines = fenced.slice(1).join(FENCE).split("\n");
  if (lines.length < 2) return null;
  const closed = lines.slice(1).join("\n").split("\n```");
  return closed.length < 2 ? null : closed[0];
}

/** The ledger's rounds: a bare array or `{ rounds: [...] }`, objects only. */
export function ledgerRounds(block: string): Json[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(block);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : isObject(parsed) && Array.isArray(parsed.rounds) ? parsed.rounds : null;
  return list === null ? null : list.filter(isObject);
}

function roundNumber(r: Json): number | null {
  return typeof r.round === "number" && Number.isFinite(r.round) ? Math.floor(r.round) : null;
}

/**
 * Round `at` (default: the last, by round number) as `{verdict, findings}`, the shape the
 * workflow writes. A round that is not there is a reason, where the workflow writes `{}`
 * because it only ever asks for the round it just read.
 */
export function selectRound(
  rounds: Json[],
  at: number | null,
): { ok: true; round: number; payload: { verdict: unknown; findings: unknown } } | { ok: false; reason: string } {
  const numbered = rounds.filter((r) => roundNumber(r) !== null);
  if (numbered.length === 0) return { ok: false, reason: "the ledger holds no numbered round." };
  const want = at ?? Math.max(...numbered.map((r) => roundNumber(r) as number));
  const hit = numbered.filter((r) => roundNumber(r) === want).pop();
  if (hit === undefined) {
    return { ok: false, reason: `the ledger has no round ${want} (rounds: ${numbered.map((r) => roundNumber(r)).join(", ")}).` };
  }
  return {
    ok: true,
    round: want,
    payload: { verdict: hit.verdict === undefined ? null : hit.verdict, findings: hit.findings === null || hit.findings === undefined || hit.findings === false ? [] : hit.findings }, // jq's `//`
  };
}

/** One GraphQL thread node, as the workflow's jq reshapes it. */
export function reshapeThreads(nodes: unknown[]): Json[] {
  return nodes.map((n) => {
    const node = isObject(n) ? n : {};
    const comments = isObject(node.comments) && Array.isArray(node.comments.nodes) ? node.comments.nodes : [];
    const first = isObject(comments[0]) ? comments[0] : null;
    return {
      id: node.id ?? null,
      isResolved: node.isResolved ?? null,
      body: first === null ? null : (first.body ?? null),
      replies: comments.slice(1).map((c) => {
        const cm = isObject(c) ? c : {};
        const author = isObject(cm.author) ? cm.author : {};
        return { body: cm.body ?? null, bot: author.__typename === "Bot", login: author.login ?? null };
      }),
    };
  });
}

/** The issue numbers named by `split to #N` in a thread's replies. */
function splitNumbers(thread: Json): string[] {
  const replies = Array.isArray(thread.replies) ? thread.replies : [];
  const out: string[] = [];
  for (const r of replies) {
    if (!isObject(r) || typeof r.body !== "string") continue;
    for (const m of r.body.matchAll(/split to #([0-9]+)/gi)) out.push(m[1]);
  }
  return out;
}

/** The distinct issue numbers to fetch, sorted as jq's `unique` sorts strings, capped at ten. */
export function splitIssueNumbers(threads: Json[]): string[] {
  return [...new Set(threads.flatMap(splitNumbers))].sort().slice(0, MAX_SPLIT_ISSUES);
}

/** Attach each thread's fetched split issues, or leave the list alone when none was fetched. */
export function attachSplitIssues(threads: Json[], issues: Record<string, Json>): Json[] {
  if (Object.keys(issues).length === 0) return threads;
  return threads.map((t) => {
    const named = new Set(splitNumbers(t));
    return { ...t, issues: Object.fromEntries(Object.entries(issues).filter(([k]) => named.has(k))) };
  });
}

const THREADS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor}nodes{id isResolved comments(first:50){nodes{body author{__typename login}}}}}}}}";

export interface ReplayEnv {
  repo: string;
  pr: number;
  round: number | null;
  token: string;
  api: string;
  graphql: string;
  fetchImpl?: typeof fetch;
}

/** Build both replay files' contents from the PR, the way the workflow does. Never throws. */
export async function buildReplayInputs(env: ReplayEnv): Promise<ReplayInputs> {
  // The workflow's issue fetch has `--max-time 20`; a hung API must not hang this command either.
  const doFetch = (url: string, init?: RequestInit) =>
    (env.fetchImpl ?? fetch)(url, { ...init, signal: AbortSignal.timeout(20_000) });
  const headers = { Authorization: `Bearer ${env.token}`, Accept: "application/vnd.github+json" };
  const slash = env.repo.split("/");
  if (slash.length !== 2 || slash[0] === "" || slash[1] === "") {
    return { ok: false, reason: `the repository '${env.repo}' is not owner/name.` };
  }
  try {
    const candidates: LedgerCandidate[] = [];
    let sawEnd = false;
    for (let page = 1; page <= MAX_PAGES && !sawEnd; page++) {
      const res = await doFetch(`${env.api}/repos/${env.repo}/issues/${env.pr}/comments?per_page=100&page=${page}`, { headers });
      if (!res.ok) return { ok: false, reason: `the pull request's comments could not be read (HTTP ${res.status}).` };
      const list: unknown = await res.json();
      if (!Array.isArray(list)) return { ok: false, reason: "the pull request's comments were not a list." };
      for (const c of list) {
        if (isObject(c) && isObject(c.user)) candidates.push({ id: c.id, body: c.body, login: c.user.login, type: c.user.type });
      }
      if (list.length < 100) sawEnd = true;
    }
    if (!sawEnd) return { ok: false, reason: `the comment search ran out of pages (${MAX_PAGES}) before it reached the end of pull request #${env.pr}'s comments, so whether a ledger exists is not known.` };
    // Every page is read before one is chosen: two ledger comments is a refusal, not "the first".
    const selected = selectLedgerComment(candidates);
    if (selected.status === AI_REVIEW_LEDGER_UNREADABLE) return { ok: false, reason: selected.reason + "." };
    if (selected.status === AI_REVIEW_LEDGER_ABSENT) return { ok: false, reason: `pull request #${env.pr} has no AI review ledger comment.` };
    const ledger: string = selected.comment.body;
    const block = ledgerBlock(ledger);
    if (block === null) return { ok: false, reason: "the ledger's JSON block could not be read." };
    const rounds = ledgerRounds(block);
    if (rounds === null) return { ok: false, reason: "the ledger's rounds could not be read." };
    const picked = selectRound(rounds, env.round);
    if (!picked.ok) return picked;

    let nodes: unknown[] = [];
    let cursor: string | null = null;
    let done = false;
    for (let page = 1; page <= MAX_PAGES && !done; page++) {
      const res = await doFetch(env.graphql, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ query: THREADS_QUERY, variables: { owner: slash[0], name: slash[1], number: env.pr, cursor } }),
      });
      if (!res.ok) return { ok: false, reason: `the review-thread query failed on page ${page} (HTTP ${res.status}).` };
      const body: unknown = await res.json();
      if (isObject(body) && "errors" in body) return { ok: false, reason: `GraphQL returned errors on page ${page}.` };
      const conn = isObject(body) && isObject(body.data) && isObject(body.data.repository) && isObject(body.data.repository.pullRequest)
        ? body.data.repository.pullRequest.reviewThreads
        : null;
      if (!isObject(conn) || !Array.isArray(conn.nodes)) return { ok: false, reason: `the GraphQL response held no review-thread list on page ${page}.` };
      nodes = nodes.concat(conn.nodes);
      const next = nextCursor(conn.pageInfo);
      if (next.kind === "unreadable") return { ok: false, reason: `page ${page}: ${next.why}.` };
      if (next.kind === "done") done = true;
      else cursor = next.cursor;
    }
    if (!done) return { ok: false, reason: `this pull request has more than ${MAX_PAGES} pages of review threads.` };

    const threads = reshapeThreads(nodes);
    const issues: Record<string, Json> = {};
    for (const n of splitIssueNumbers(threads)) {
      const res = await doFetch(`${env.api}/repos/${env.repo}/issues/${n}`, { headers });
      if (!res.ok) continue; // the gate names a split it could not read; the workflow skips it the same way
      const issue: unknown = await res.json();
      if (!isObject(issue)) continue;
      issues[n] = {
        state: issue.state ?? "",
        body: issue.body ?? "",
        author: isObject(issue.user) ? (issue.user.login ?? "") : "",
        pullRequest: "pull_request" in issue,
      };
    }
    return {
      ok: true,
      round: picked.round,
      payload: JSON.stringify(picked.payload),
      threads: JSON.stringify(attachSplitIssues(threads, issues)),
    };
  } catch (e) {
    return { ok: false, reason: `the read threw: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * ADR-055 (CRC-N11): the pull request's base ref for the managed-file reading. `GITHUB_BASE_REF` wins when
 * the runner set it; otherwise the pull request is read. Never throws; `ref: null` is UNMEASURED, with why.
 */
export async function replayBaseRef(
  env: Record<string, string | undefined>,
  q: { repo: string; pr: number; api: string; token: string; fetchImpl?: typeof fetch },
): Promise<{ ref: string; source: "env" | "api" } | { ref: null; reason: string }> {
  const fromEnv = (env.GITHUB_BASE_REF ?? "").trim();
  if (fromEnv !== "") return { ref: fromEnv, source: "env" };
  try {
    const res = await (q.fetchImpl ?? fetch)(`${q.api}/repos/${q.repo}/pulls/${q.pr}`, {
      headers: { Authorization: `Bearer ${q.token}`, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { ref: null, reason: `the pull request could not be read (HTTP ${res.status})` };
    const body: unknown = await res.json();
    const ref = isObject(body) && isObject(body.base) ? body.base.ref : undefined;
    if (typeof ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(ref) || ref.includes("..")) {
      return { ref: null, reason: "the pull request named no usable base ref" };
    }
    return { ref, source: "api" };
  } catch (e) {
    return { ref: null, reason: `the read threw: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export interface ReplayArgs {
  replay: boolean;
  repo: string | null;
  pr: number | null;
  round: number | null;
  error: string | null;
}

export function parseReplayArgs(argv: readonly string[]): ReplayArgs {
  const out: ReplayArgs = { replay: false, repo: null, pr: null, round: null, error: null };
  const num = (flag: string, v: string | undefined): number | null => {
    if (v === undefined || !/^[0-9]+$/.test(v)) {
      out.error = `${flag} takes a whole number, not '${v ?? ""}'.`;
      return null;
    }
    if (!Number.isSafeInteger(Number(v))) {
      out.error = `${flag} takes a whole number this command can hold, not '${v}'.`;
      return null;
    }
    return Number(v);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--replay") out.replay = true;
    else if (a === "--repo") out.repo = argv[++i] ?? null;
    else if (a === "--pr") out.pr = num("--pr", argv[++i]);
    else if (a === "--round") out.round = num("--round", argv[++i]);
    else if (out.error === null) out.error = `--replay does not take '${a}' (a mistyped --round would read the last round and say CLEAN for it).`;
  }
  if (out.replay && out.error === null && (out.repo === null || out.pr === null)) {
    out.error = "--replay needs --repo <owner/name> and --pr <n>.";
  }
  return out;
}

function tokenFrom(env: Record<string, string | undefined>): string | null {
  for (const k of ["AI_REVIEW_LEDGER_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) {
    const v = env[k];
    if (v !== undefined && v !== "") return v;
  }
  return ghAuthToken() ?? null;
}

/**
 * `--replay`: write the two files, point the environment at them, and return the argv the
 * findings reader takes. Without `--replay` the argv is returned untouched. On any failure the
 * environment is left alone and the argv names a file that does not exist, so the reader's own
 * refusal (UNMEASURED, non-zero) is the answer and the wrapper declares no exit of its own.
 */
async function replayArgv(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<string[]> {
  const args = parseReplayArgs(argv);
  if (!args.replay) return argv;
  const dir = mkdtempSync(join(tmpdir(), "rungate-replay-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const missing = [join(dir, "no-round.json")];
  const unmeasured = (reason: string): string[] => {
    console.error(`ai-review findings replay: UNMEASURED: ${reason}`);
    return missing;
  };
  if (args.error !== null) return unmeasured(args.error);
  // The split gate trusts a reply by the pipeline account and reads cited lines from the checkout root. With no
  // root it would take the current directory, which may be another repository: refuse rather than print an outcome.
  // suppressionCheckoutRoot no longer falls back to the working directory (#4368); this refusal keeps --replay
  // from printing an outcome when the variable is unset.
  if ((env.AI_REVIEW_CHECKOUT_ROOT ?? "") === "") {
    return unmeasured("AI_REVIEW_CHECKOUT_ROOT is unset, so the split gate would read the pipeline account and the cited lines from the current directory; set it to a checkout of the PR's head.");
  }
  const token = tokenFrom(env);
  if (token === null) return unmeasured("no token: set GH_TOKEN, or log in with `gh auth login`.");
  const built = await buildReplayInputs({
    repo: args.repo as string,
    pr: args.pr as number,
    round: args.round,
    token,
    api: env.AI_REVIEW_LEDGER_API ?? "https://api.github.com",
    graphql: env.AI_REVIEW_GRAPHQL_URL ?? "https://api.github.com/graphql",
  });
  if (!built.ok) return unmeasured(built.reason);
  const payloadPath = join(dir, "round.json");
  const threadsPath = join(dir, "threads.json");
  writeFileSync(payloadPath, built.payload);
  writeFileSync(threadsPath, built.threads);
  process.env[REPLAY_THREADS_VAR] = threadsPath;
  process.env[REPLAY_MODE_VAR] = "1";
  // ADR-055 (CRC-N11): the managed-file reading needs the pull request's base ref. The runner names it in
  // GITHUB_BASE_REF; a shell does not, so it is read from the pull request. A ref it cannot name leaves the
  // reading blind, and a finding on a managed file keeps blocking and says UNMEASURED (never demoted unread).
  const base = await replayBaseRef(env, {
    repo: args.repo as string,
    pr: args.pr as number,
    api: env.AI_REVIEW_LEDGER_API ?? "https://api.github.com",
    token,
  });
  if (base.ref !== null) {
    process.env.GITHUB_BASE_REF = base.ref;
    console.error(`ai-review findings replay: managed-file reading against base ref ${base.ref} (${base.source === "env" ? "GITHUB_BASE_REF" : "the pull request"}).`);
  } else {
    console.error(`ai-review findings replay: UNMEASURED: base ref not named: ${base.reason}; a finding on a managed file keeps blocking.`);
  }
  console.error(`ai-review findings replay: round ${built.round} of ${args.repo}#${args.pr} against its live threads.`);
  return [payloadPath];
}

/**
 * The entry point for `scripts/ai-review-findings.ts`: it rewrites `process.argv` in place, so the
 * wrapper's own `process.exit(main(process.argv.slice(2), …` line, which a test pins as text, reads the
 * replay's payload path and nothing else changes in it.
 */
export async function prepareReplay(argv: string[], env: Record<string, string | undefined> = process.env): Promise<void> {
  if (!parseReplayArgs(argv).replay) return;
  const next = await replayArgv(argv, env);
  process.argv.splice(2, process.argv.length - 2, ...next);
}
