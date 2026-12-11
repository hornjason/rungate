#!/usr/bin/env bun
/**
 * Step 8 of the work loop as one command: wait on a pull request over REST and
 * print exactly ONE named terminal state (#3498, Claim 5 of SUCCESS.md).
 *
 *   rungate pr-wait --pr <N> [--repo owner/name] [--max-min 60]
 *
 * The prose wait (`gh pr checks <N> --watch --fail-fast`) knew two endings,
 * green and red. Four review rounds on #3470 each named a state it lacked: a
 * pull request closed unmerged, one green but held by a thread or a review,
 * and one with 100+ check runs (the watch reads a single page). The shape is
 * `~/.claude/coordinator/pr-watch.ts`'s, reduced to the one question a work
 * loop asks.
 *
 * Output: one line, `STATE <state>: <reason>`, where the state is one of
 *
 *   merged           exit 0   the pull request merged
 *   red              exit 1   a required check failed (named; any check when none is
 *                             required): fix, push, pin again. A failed
 *                             `ai-review-answered` owes replies, not code: its line
 *                             says reply on each thread, do not push. That status
 *                             reads as still counting for 5 minutes after a
 *                             person's reply newer than it (#4172)
 *   closed           exit 2   closed without merging
 *   blocked          exit 3   cannot merge until you act (a conflict), or the wait
 *                             could not be measured (draft, behind its base, timeout,
 *                             unreadable): the reason says which
 *   held-by-review   exit 4   every check passed and the merge still waits: an
 *                             unresolved review thread, a missing approval, or a
 *                             requested change
 *
 * REST only (the GraphQL bucket is shared across sessions), paginated, so 100+
 * check runs are read in full. REST cannot list review threads, so a thread
 * hold is read as "every check passed and `mergeable_state` is `blocked` on two
 * reads in a row"; a requested change is read from the reviews list and holds only while `mergeable_state` is `blocked`.
 */
import { readWorktreeRemote, repoSlug } from "../lib/worktree-repo";

export const EXIT_MERGED = 0;
export const EXIT_RED = 1;
export const EXIT_CLOSED = 2;
export const EXIT_BLOCKED = 3;
export const EXIT_HELD = 4;

export type State = "merged" | "red" | "closed" | "blocked" | "held-by-review";
export const STATE_EXIT: Record<State, number> = {
  merged: EXIT_MERGED,
  red: EXIT_RED,
  closed: EXIT_CLOSED,
  blocked: EXIT_BLOCKED,
  "held-by-review": EXIT_HELD,
};

const BAD = ["failure", "error", "cancelled", "timed_out", "action_required", "startup_failure"];
const PASS = ["success", "neutral", "skipped"];

export interface Reading {
  pr: { state: string; merged: boolean; mergeable_state: string; head_sha: string; base_ref: string };
  /** Every check run and status on the head, one entry per name: the conclusion, or "pending". */
  checks: Record<string, string>;
  /** Required check names; empty when none are set or they were unreadable. */
  required: string[];
  /** True when both required-check reads failed: `required` then says nothing, and a hold read from `mergeable_state` cannot be trusted. */
  requiredUnreadable?: boolean;
  /** Login of every reviewer whose latest review requests changes. */
  changesRequested: string[];
  /** Each status's description and time (ms): a check run has neither. Read so a stale `ai-review-answered` failure can be told from a standing one (#4172). */
  statusInfo?: Record<string, { description: string; at: number }>;
  /** Time (ms) of the newest review-comment reply from a non-Bot account; null when none. Read only while `ai-review-answered` fails. */
  latestReply?: number | null;
  /** Why the replies could not be read; set only when the read failed. */
  repliesUnreadable?: string;
}

/** The status `ai-review-answered` re-counts on every review-comment reply (#4172). */
export const ANSWERED = "ai-review-answered";
/** How long after a person's reply an older `ai-review-answered` failure reads as the recount still running. */
export const RECOUNT_WINDOW_MS = 5 * 60_000;

/** The red reason for one failed check; `ai-review-answered` says reply, not push. */
function failedReason(r: Reading, n: string, alone = true): string {
  // `error` is the workflow's own failure to read the replies, which owes no reply: it keeps the plain line.
  if (n !== ANSWERED || r.checks[n] !== "failure") return `${n} (${r.checks[n]})`;
  const why = r.repliesUnreadable ? `the replies could not be read: ${r.repliesUnreadable}` : r.statusInfo?.[n]?.description;
  // Beside another red check (ai-review's blocking finding included) a push may be owed: only the replies are said.
  return `${n} (${r.checks[n]}${why ? `: ${why}` : ""}): reply on each thread${alone ? ", do not push" : ""}`;
}

/** One verdict for one reading, or null while the wait should go on. `heldBefore`: the previous reading was already held. `now`: ms, for the recount window. */
export function classify(r: Reading, heldBefore: boolean, now: number = Date.now()): { state: State; reason: string; held: boolean } | { state: null; held: boolean } {
  if (r.pr.merged) return { state: "merged", reason: `head ${r.pr.head_sha.slice(0, 7)}`, held: false };
  if (r.pr.state === "closed") return { state: "closed", reason: "closed without merging", held: false };
  // A partial required set must not hide a failing check the unread source requires: any failing check is red then.
  const watched = r.required.length && !r.requiredUnreadable ? r.required : Object.keys(r.checks);
  // A failure older than a person's reply is the count before that reply: it is being redone, for 5 minutes (#4172).
  const at = r.statusInfo?.[ANSWERED]?.at;
  const recounting = r.latestReply != null && at !== undefined && at < r.latestReply && now - r.latestReply < RECOUNT_WINDOW_MS;
  const failed = watched.filter(n => BAD.includes(r.checks[n] ?? "") && !(n === ANSWERED && recounting));
  if (failed.length) return { state: "red", reason: failed.map(n => failedReason(r, n, failed.length === 1)).join(", "), held: false };
  if (r.pr.mergeable_state === "dirty") return { state: "blocked", reason: `merge conflict with ${r.pr.base_ref}: rebase`, held: false };
  const green = watched.length > 0 && watched.every(n => PASS.includes(r.checks[n] ?? ""));
  // A requested change holds only a merge GitHub itself reports blocked; on a clean one it is not a hold.
  if (green && r.changesRequested.length && !r.requiredUnreadable && r.pr.mergeable_state === "blocked") {
    return { state: "held-by-review", reason: `changes requested by ${r.changesRequested.join(", ")}`, held: true };
  }
  if (r.pr.mergeable_state === "draft") return { state: "blocked", reason: "the pull request is a draft: mark it ready", held: false };
  if (green && r.pr.mergeable_state === "behind") return { state: "blocked", reason: `behind ${r.pr.base_ref} and the branch must be up to date: update it`, held: false };
  const blockedNow = green && r.pr.mergeable_state === "blocked" && !r.requiredUnreadable;
  if (blockedNow && heldBefore) {
    return { state: "held-by-review", reason: "every check passed and mergeable_state is blocked on two reads; REST cannot say why (a review thread, a missing approval, or another rule)", held: true };
  }
  return { state: null, held: blockedNow };
}

export type Gh = (args: string[]) => { status: number; out: string; err: string };

/** A `Gh` that runs `bin`. A binary that cannot be started is status 1 with a reason, which the read reports UNMEASURED: a throw would exit 1, the code for red. */
export function ghRunner(bin: string): Gh {
  return args => {
    try {
      const r = Bun.spawnSync([bin, ...args], { timeout: 120_000 }); // one hung call must not outlive --max-min
      return { status: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString() };
    } catch (e) {
      return { status: 1, out: "", err: `${bin} could not be run: ${(e as Error).message}` };
    }
  };
}

/** One reading of the pull request, or the reason it could not be read. */
export function read(repo: string, pr: number, gh: Gh): Reading | { unreadable: string } {
  const get = (args: string[]) => gh(["api", ...args]);
  const p = get([`repos/${repo}/pulls/${pr}`]);
  if (p.status !== 0) return { unreadable: `pull request: ${p.err.trim() || "gh api failed"}` };
  let j: { state: string; merged: boolean; mergeable_state: string; head: { sha: string }; base: { ref: string } };
  try {
    j = JSON.parse(p.out);
    if (!j?.head?.sha || !j.base?.ref) throw new Error("missing head or base");
  } catch (e) {
    return { unreadable: `pull request: malformed response (${(e as Error).message})` };
  }
  const head = j.head.sha;
  // Raw JSON, one array of pages per --slurp: every reduction below is TypeScript the tests run (#3498).
  const pages = (a: string[]): { pages: unknown[] } | { err: string } => {
    const r = get(["--paginate", "--slurp", ...a]);
    if (r.status !== 0) return { err: r.err.trim() || "gh api failed" };
    try {
      const v = JSON.parse(r.out);
      if (!Array.isArray(v)) throw new Error("not a page list");
      return { pages: v };
    } catch (e) {
      return { err: `malformed response (${(e as Error).message})` };
    }
  };
  const runs = pages([`repos/${repo}/commits/${head}/check-runs?per_page=100`]);
  if ("err" in runs) return { unreadable: `check runs: ${runs.err}` };
  const sts = pages([`repos/${repo}/commits/${head}/status?per_page=100`]);
  if ("err" in sts) return { unreadable: `statuses: ${sts.err}` };
  const rv = pages([`repos/${repo}/pulls/${pr}/reviews?per_page=100`]);
  if ("err" in rv) return { unreadable: `reviews: ${rv.err}` };
  const classic = get([`repos/${repo}/branches/${j.base.ref.split("/").map(encodeURIComponent).join("/")}`]);
  const rules = get(["--paginate", "--slurp", `repos/${repo}/rules/branches/${j.base.ref.split("/").map(encodeURIComponent).join("/")}`]);
  const req = reduceRequired(classic, rules);
  const checks = reduceChecks(runs.pages, sts.pages);
  // The replies matter only to a failing `ai-review-answered`: one more read, then, and never on a green wait (#4172).
  let latestReply: number | null | undefined;
  let repliesUnreadable: string | undefined;
  if (checks[ANSWERED] === "failure") {
    const cm = pages([`repos/${repo}/pulls/${pr}/comments?per_page=100`]);
    if ("err" in cm) repliesUnreadable = cm.err;
    else latestReply = reduceReplies(cm.pages);
  }
  return {
    pr: { state: j.state, merged: j.merged, mergeable_state: j.mergeable_state, head_sha: head, base_ref: j.base.ref },
    checks,
    required: req.required,
    requiredUnreadable: req.unreadable,
    changesRequested: reduceReviews(rv.pages),
    statusInfo: reduceStatusInfo(sts.pages),
    latestReply,
    repliesUnreadable,
  };
}

type Page = Record<string, unknown>;
const rowsOf = (pgs: unknown[], key: string): Page[] => pgs.flatMap(p => ((p as Page)?.[key] as Page[] | undefined) ?? []);

/** One entry per check name: the worst conclusion, else "pending" unless every report passed. */
export function reduceChecks(runPages: unknown[], statusPages: unknown[]): Record<string, string> {
  const per = new Map<string, string[]>();
  const add = (n: string, v: string) => per.set(n, [...(per.get(n) ?? []), v]);
  for (const r of rowsOf(runPages, "check_runs")) add(String(r.name), r.status === "completed" ? String(r.conclusion || "pending") : "pending");
  for (const s of rowsOf(statusPages, "statuses")) add(String(s.context), String(s.state));
  const checks: Record<string, string> = {};
  for (const [n, vs] of per) checks[n] = vs.find(v => BAD.includes(v)) ?? (vs.some(v => !PASS.includes(v)) ? "pending" : vs[0]);
  return checks;
}

/** Each status context's description and time (ms); the newest entry per context wins. */
export function reduceStatusInfo(statusPages: unknown[]): Record<string, { description: string; at: number }> {
  const info: Record<string, { description: string; at: number }> = {};
  for (const s of rowsOf(statusPages, "statuses")) {
    const at = Date.parse(String(s.updated_at ?? s.created_at));
    if (Number.isNaN(at)) continue;
    const n = String(s.context);
    if (!info[n] || at >= info[n].at) info[n] = { description: String(s.description ?? ""), at };
  }
  return info;
}

/** Time (ms) of the newest review-comment reply from an account that is not a `Bot` (the author test ai-review-answered uses); null when there is none. */
export function reduceReplies(pages: unknown[]): number | null {
  let latest: number | null = null;
  for (const c of pages.flat() as Page[]) {
    if (c.in_reply_to_id == null || (c.user as Page | undefined)?.type === "Bot") continue;
    const at = Date.parse(String(c.created_at));
    if (!Number.isNaN(at) && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

/** Required check names from classic protection and from rulesets; either source failing leaves the set partial, so unreadable. */
export function reduceRequired(classic: { status: number; out: string }, rules: { status: number; out: string }): { required: string[]; unreadable: boolean } {
  const parse = (r: { status: number; out: string }): unknown => {
    if (r.status !== 0) return undefined;
    try {
      return JSON.parse(r.out);
    } catch {
      return undefined;
    }
  };
  const c = parse(classic) as { protection?: { required_status_checks?: { contexts?: string[] } } } | undefined;
  const ru = parse(rules);
  const names = [
    ...(c?.protection?.required_status_checks?.contexts ?? []),
    // --paginate --slurp gives one array per page of rules; flat() reads every page.
    ...(Array.isArray(ru) ? (ru.flat() as Page[]) : [])
      .filter(x => x.type === "required_status_checks")
      .flatMap(x => (((x.parameters as Page | undefined)?.required_status_checks as Page[] | undefined) ?? []).map(q => String(q.context))),
  ];
  return { required: [...new Set(names)], unreadable: c === undefined || !Array.isArray(ru) };
}

/** Login of every reviewer whose latest review requests changes; the API lists oldest first, COMMENTED and PENDING do not change a verdict. */
export function reduceReviews(pages: unknown[]): string[] {
  const latest = new Map<string, string>();
  for (const r of pages.flat() as Page[]) {
    const s = String(r.state);
    if (s !== "COMMENTED" && s !== "PENDING") latest.set(String((r.user as Page | undefined)?.login), s);
  }
  return [...latest].filter(([, s]) => s === "CHANGES_REQUESTED").map(([u]) => u);
}

export interface Io { gh: Gh; now: () => number; sleep: (ms: number) => void; print: (line: string) => void }

/** Wait until a terminal state, print its one line, return its exit code. */
export function wait(o: { repo: string; pr: number; maxMin: number }, io: Io): number {
  const deadline = io.now() + o.maxMin * 60_000;
  const say = (state: State, reason: string) => {
    io.print(`STATE ${state}: ${reason}`);
    return STATE_EXIT[state];
  };
  let held = false;
  let interval = 30_000;
  let lastErr = "";
  let last: Reading | null = null;
  for (;;) {
    const r = read(o.repo, o.pr, io.gh);
    if ("unreadable" in r) lastErr = r.unreadable;
    else {
      lastErr = "";
      last = r;
      const v = classify(r, held, io.now());
      held = v.held;
      if (v.state) return say(v.state, v.reason);
    }
    if (io.now() >= deadline) {
      return say("blocked", lastErr ? `UNMEASURED at the ${o.maxMin} min deadline, last read failed: ${lastErr}` : `timeout after ${o.maxMin} min: ${last ? `mergeable_state ${last.pr.mergeable_state}, ${Object.entries(last.checks).filter(([, v]) => !PASS.includes(v)).map(([n, v]) => `${n} ${v}`).join(", ") || (last.required.length ? "every check read passed, a required one has not reported" : "no check pending")}${last.requiredUnreadable ? ", required checks unreadable so a hold could not be read" : ""}` : "nothing read"}`);
    }
    io.sleep(Math.min(interval, deadline - io.now()));
    interval = Math.min(interval * 2, 120_000);
  }
}

export function parseArgs(argv: string[], originRepo: () => string | null): { repo: string; pr: number; maxMin: number } {
  const val = (f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
  const pr = Number(val("--pr"));
  if (!Number.isInteger(pr) || pr < 1) throw new Error("--pr <number> is required");
  const repo = val("--repo") ?? process.env.GITHUB_REPOSITORY ?? originRepo() ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("--repo owner/name is required (no --repo, no GITHUB_REPOSITORY, and origin is not a GitHub remote)");
  const maxMin = val("--max-min") === undefined ? 60 : Number(val("--max-min"));
  if (!(maxMin > 0)) throw new Error("--max-min must be a positive number of minutes");
  return { repo, pr, maxMin };
}

if (import.meta.main) {
  let o: ReturnType<typeof parseArgs>;
  try {
    o = parseArgs(process.argv.slice(2), () => repoSlug(readWorktreeRemote(process.cwd()).url));
  } catch (e) {
    console.error(`pr-wait: ${(e as Error).message}\nusage: rungate pr-wait --pr <N> [--repo owner/name] [--max-min 60]`);
    process.exit(64);
  }
  process.exit(wait(o, { gh: ghRunner("gh"), now: Date.now, sleep: ms => Bun.sleepSync(Math.max(0, ms)), print: l => console.log(l) }));
}
