#!/usr/bin/env bun
/**
 * The fleet view (#3055, agent-workbench ADR-010): every live Claude session,
 * its helper agents, the issue each is on, and that issue's board lane, pull
 * request and CI state, in one read-only call of at most `FLEET_MAX_LINES`
 * lines. A coordinator reads state here instead of spending its own context
 * on it.
 *
 * It stores nothing and writes nothing. Each run joins what already exists:
 *
 *   - `claude agents --json`: the live sessions, their status and `waitingFor`
 *   - `~/.claude/teams/session-<first 8 of the id>/config.json`: each session's helpers
 *   - the session's transcript: its working directory, and the last message each helper sent it
 *   - each helper's own transcript under `<session>/subagents/`: when it last did anything
 *   - GitHub over REST, never GraphQL: open issues, open pull requests, their
 *     check runs and statuses, and the board's open items with their Status
 *
 * ## How a row names its issue
 *
 * A session names the issue its LAUNCH checkout's branch names (`rg/3055-x`,
 * read by `issueFromBranch`, the rule `work-status` already uses), and falls
 * back to its name. Not the transcript's working directory: an interactive
 * coordinator moves into whatever worktree it last touched, so that branch
 * names an issue it is not working on.
 *
 * A helper names only the issue its NAME carries. Its team-config `cwd` is
 * the lead's directory when it was spawned, not the helper's own worktree,
 * and the helper's transcript records the same directory with `gitBranch:
 * HEAD`. On one coordinator, every helper carried the lead's `rg-wt-2802`, so
 * a branch link would have put all of them on #2802. Linking a helper through
 * the tracker needs its branch or worktree recorded somewhere this can read.
 *
 * ## Read with gh's own login
 *
 * Every GitHub read goes through `gh api` with `GH_TOKEN` removed from its
 * environment, so gh uses its stored login. The board read needs the project
 * scope, which a `GH_TOKEN` exported for other tools may not carry. A read
 * that fails says so as an UNMEASURED line. It never shows up as an empty lane.
 *
 *   rungate fleet-view            the text view, at most FLEET_MAX_LINES lines
 *   rungate fleet-view --json     the joined rows as JSON
 */
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { cpus, homedir, loadavg } from "os";
import { join } from "path";

import { CLOSING_KEYWORDS } from "./closing-reference-audit";
import { issueFromBranch } from "./local-work";

/** The text view never prints more lines than this, however large the fleet. */
export const FLEET_MAX_LINES = 40;
/** Flag and UNMEASURED lines shown before the rest fold into "+N more". */
export const FLAG_LINES = 8;
/** A helper heard from, or whose transcript moved, within this window counts as live. */
export const LIVE_MS = 30 * 60_000;
/** The exit status when `claude agents --json` could not be read: nothing was joined. */
export const FLEET_UNMEASURED_EXIT = 2;

/** One entry of `claude agents --json`. Interactive sessions carry `status`, background ones `state`. */
export interface AgentSession {
  name?: string;
  id?: string;
  sessionId?: string;
  kind?: string;
  status?: string;
  state?: string;
  waitingFor?: string;
  cwd?: string;
  startedAt?: number;
}

/** An issue as the tracker reads it, joined for one repository. */
export interface TrackerIssue {
  number: number;
  title: string;
  state: "open" | "closed";
  /** Present when the number is an open pull request, not an issue: it has no lane of its own. */
  kind?: "pr";
  /** For a pull request: the issues its body closes, which a worker on it is working too. */
  closes?: number[];
  /** What could not be read for this issue, so the row says so instead of "no card" or "no PR". */
  unmeasured?: ("lane" | "pr")[];
  /** The board's Status. `""` is a card with no Status; absent is no card, or no board read. */
  lane?: string;
  pr?: { number: number; draft: boolean; ci?: string };
}

/** What the tracker said about one repository. */
export interface RepoTracker {
  issues: Map<number, TrackerIssue>;
  /** Open issues whose board card sits in In progress. */
  inProgress: number[];
  /** Why lanes could not be read, or null when the board was read. */
  laneUnmeasured: string | null;
  /** Every other read that failed, by name. */
  unmeasured: string[];
}

export interface HelperRow {
  name: string;
  repo?: string;
  issue?: number;
  live: boolean;
  /** The later of its last message to the session and its own transcript's last write. */
  activeAt?: number;
  heardAt?: number;
  summary?: string;
  work?: TrackerIssue;
}

export interface SessionRow {
  name: string;
  sessionId?: string;
  kind?: string;
  status: string;
  waitingFor?: string;
  repo?: string;
  issue?: number;
  issueVia?: "branch" | "name";
  work?: TrackerIssue;
  helpers: HelperRow[];
}

export interface FleetView {
  sessions: SessionRow[];
  flags: string[];
  needsYou: string[];
  unmeasured: string[];
}

/** Everything the join reads from this machine, injected so a test can hand it fixtures. */
export interface FleetReaders {
  /** stdout of `claude agents --json`. Throws when the command fails. */
  agents(): string;
  /** The raw team config for a session, or null when the session has none. */
  teamConfig(sessionId: string): string | null;
  /** The session's working directory and each helper's last message, from its transcript. */
  transcript(sessionId: string): Promise<{ cwd?: string; heard: Map<string, { at: number; summary?: string }> }>;
  /** Each helper's own transcript's last write, by helper name. */
  helperActivity(sessionId: string): Map<string, number>;
  repoOf(dir: string): string | undefined;
  branchOf(dir: string): string | undefined;
  /** The tracker for one repository, for the issue numbers in play. `dirs` are the checkouts of it seen, in order. */
  tracker(repo: string, dirs: string[], wanted: Set<number>, live: Set<number>): Promise<RepoTracker>;
}

/** `claude agents --json`, refused unless it is the array that command prints. */
export function parseAgents(stdout: string): AgentSession[] {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) throw new Error("claude agents --json printed something other than an array");
  return parsed.filter((x): x is AgentSession => x !== null && typeof x === "object");
}

/**
 * A team config's helpers: every member but the lead. A team is written at
 * session start as `{session_id, created}` with no `members` key until a
 * helper joins, so an absent key is no helpers. A `members` that is present
 * and not an array is refused.
 */
export function helpersIn(raw: string): { name: string; cwd?: string }[] {
  const members: unknown = (JSON.parse(raw) as { members?: unknown })?.members;
  if (members === undefined) return [];
  if (!Array.isArray(members)) throw new Error("members is not an array");
  return members
    .filter((m): m is Record<string, unknown> => m !== null && typeof m === "object" && typeof m.name === "string")
    .filter(m => m.agentType !== "team-lead")
    .map(m => ({ name: m.name as string, cwd: typeof m.cwd === "string" ? m.cwd : undefined }));
}

/**
 * The last working directory and the last message from each helper, in a
 * session transcript's lines. A line that does not parse is skipped: the
 * first line of a tail read is usually cut.
 */
export function heardIn(lines: Iterable<string>): { cwd?: string; heard: Map<string, { at: number; summary?: string }> } {
  let cwd: string | undefined;
  const heard = new Map<string, { at: number; summary?: string }>();
  for (const line of lines) {
    if (!line) continue;
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof d?.cwd === "string") cwd = d.cwd;
    if (d?.type !== "user") continue;
    const c = d.message?.content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b: any) => (typeof b?.text === "string" ? b.text : "")).join("\n") : "";
    if (!text) continue;
    const at = Date.parse(d.timestamp ?? "") || 0;
    for (const m of text.matchAll(/<teammate-message teammate_id="([^"]+)"[^>]*>/g)) {
      heard.set(m[1]!, { at, summary: m[0].match(/summary="([^"]*)"/)?.[1] });
    }
  }
  return { cwd, heard };
}

/** The first run of 3 to 5 digits in a name: `w5-3055` is #3055, `projects-29` names none. */
export function issueInName(name: string): number | undefined {
  const m = name.match(/(\d{3,5})/);
  return m ? Number(m[1]) : undefined;
}

const CLOSING = new RegExp(String.raw`\b(?:${CLOSING_KEYWORDS.join("|")})\s*:?\s+#(\d+)\b`, "gi");

/** The issues a pull request body closes in its own repository: `Fixes #N`, never `owner/repo#N`. */
export function closesIn(body: string): number[] {
  return [...body.matchAll(CLOSING)].map(m => Number(m[1]));
}

/**
 * One rollup over a commit's check runs and its combined status, in the words
 * GraphQL's `statusCheckRollup` uses: any failure is `failure`, else anything
 * unfinished is `pending`, else `success`. Undefined when nothing ran.
 */
export function rollupOf(checkRuns: readonly any[], status?: { state?: string; total_count?: number }): string | undefined {
  const failed = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]);
  const statuses = (status?.total_count ?? 0) > 0 ? status?.state : undefined;
  if (checkRuns.length === 0 && statuses === undefined) return undefined;
  if (checkRuns.some(c => failed.has(c?.conclusion)) || statuses === "failure" || statuses === "error") return "failure";
  if (checkRuns.some(c => c?.status !== "completed") || statuses === "pending") return "pending";
  return "success";
}

/**
 * A pull request's CI from its two reads, `null` for a read that failed.
 * Either one missing is `unmeasured`: the other read alone can be green while
 * the missing one holds the failure.
 */
export function ciFrom(runs: { total_count?: number; check_runs?: any[] } | null, status: { state?: string; total_count?: number } | null): string | undefined {
  if (runs === null || status === null) return "unmeasured";
  return rollupOf(runs.check_runs ?? [], status);
}

/** The REST payloads `trackerFrom` joins. Each list is every page of its endpoint, flattened. */
export interface RestPayloads {
  /** `GET repos/{repo}/issues?state=open`, pull requests included as the endpoint returns them. */
  openIssues: readonly any[];
  /** `GET repos/{repo}/pulls?state=open`, or null when that read failed. */
  pulls: readonly any[] | null;
  /** `GET users/{owner}/projectsV2/{n}/items?q=is:open` with the Status field, or why it could not be read. */
  board: readonly any[] | { unmeasured: string };
  /** `GET repos/{repo}/issues/{n}` for numbers in play that are not open. */
  fetched: readonly any[];
  /** Each pull request's rollup, by its number. */
  ci: ReadonlyMap<number, string | undefined>;
}

/** The open pull request for an issue: the newest whose body closes it, else whose branch names it. */
export function pullFor(pulls: readonly any[], n: number): any | undefined {
  const newest = (xs: any[]) => xs.sort((a, b) => b.number - a.number)[0];
  return (
    newest(pulls.filter(p => closesIn(String(p?.body ?? "")).includes(n))) ??
    newest(pulls.filter(p => typeof p?.head?.ref === "string" && issueFromBranch(p.head.ref) === n))
  );
}

/** Join one repository's REST payloads into the issues in play and the In progress cards. */
export function trackerFrom(repo: string, p: RestPayloads, wanted: ReadonlySet<number>): RepoTracker {
  const lanes = new Map<number, string>();
  let laneUnmeasured: string | null = null;
  if (Array.isArray(p.board)) {
    for (const item of p.board) {
      if (item?.content_type !== "Issue") continue;
      if (!String(item?.content?.repository_url ?? "").endsWith(`/repos/${repo}`)) continue;
      const status = (item.fields ?? []).find((f: any) => f?.name === "Status")?.value?.name;
      lanes.set(item.content.number, typeof status === "string" ? status : typeof status?.raw === "string" ? status.raw : "");
    }
  } else {
    laneUnmeasured = (p.board as { unmeasured: string }).unmeasured;
  }
  const issues = new Map<number, TrackerIssue>();
  const pulls = p.pulls ?? [];
  const open = p.openIssues.filter(i => !i?.pull_request);
  for (const i of [...open, ...p.fetched]) {
    if (!wanted.has(i?.number) || i?.pull_request) continue;
    const state = i.state === "open" ? "open" : "closed";
    const pr = state === "open" ? pullFor(pulls, i.number) : undefined;
    // An open issue's lane and pull request are unmeasured when their read failed; a closed one has neither to miss.
    const unmeasured = state === "open" ? ([laneUnmeasured !== null && "lane", p.pulls === null && "pr"].filter(Boolean) as ("lane" | "pr")[]) : [];
    issues.set(i.number, {
      number: i.number,
      title: String(i.title ?? ""),
      state,
      ...(laneUnmeasured === null && state === "open" && lanes.has(i.number) ? { lane: lanes.get(i.number) } : {}),
      ...(pr ? { pr: { number: pr.number, draft: pr.draft === true, ci: p.ci.get(pr.number) } } : {}),
      ...(unmeasured.length ? { unmeasured } : {}),
    });
  }
  // A helper named after a pull request (`w5-3164fix`, on PR #3164) reads as that pull request.
  for (const pr of pulls) {
    if (!wanted.has(pr?.number) || issues.has(pr.number)) continue;
    issues.set(pr.number, {
      number: pr.number,
      title: String(pr.title ?? ""),
      state: "open",
      kind: "pr",
      closes: closesIn(String(pr.body ?? "")),
      pr: { number: pr.number, draft: pr.draft === true, ci: p.ci.get(pr.number) },
    });
  }
  // The board was read with `q=is:open`, so every card here is an open item.
  const inProgress = [...lanes].filter(([, lane]) => lane === "In progress").map(([n]) => n);
  return { issues, inProgress, laneUnmeasured, unmeasured: [] };
}

/** One session's inputs after the machine has been read, before the tracker joins in. */
interface SessionInput {
  session: AgentSession;
  repo?: string;
  dir?: string;
  issue?: number;
  issueVia?: "branch" | "name";
  helpers: { name: string; repo?: string; dir?: string; issue?: number; heardAt?: number; summary?: string; activeAt?: number }[];
  unmeasured?: string;
}

/**
 * Read every source and join it. Throws an UNMEASURED error when the session
 * list itself cannot be read: a fleet of zero is a reading only when the
 * command that lists it ran.
 */
export async function fleetView(r: FleetReaders, now: number, liveMs = LIVE_MS): Promise<FleetView> {
  let sessions: AgentSession[];
  try {
    sessions = parseAgents(r.agents());
  } catch (e) {
    throw new Error(`UNMEASURED: claude agents --json could not be read (${(e as Error).message}). Nothing was joined.`);
  }

  const inputs: SessionInput[] = [];
  for (const s of sessions) {
    const id = s.sessionId;
    const tail = id ? await r.transcript(id) : { cwd: undefined, heard: new Map() };
    const branch = s.cwd ? r.branchOf(s.cwd) : undefined;
    const fromBranch = branch ? issueFromBranch(branch) ?? undefined : undefined;
    // A branch-named issue belongs to the launch checkout's repository, wherever the transcript moved since.
    const dir = fromBranch !== undefined ? s.cwd : tail.cwd ?? s.cwd;
    const repo = dir ? r.repoOf(dir) : undefined;
    const fromName = issueInName(s.name ?? "");
    let helpers: SessionInput["helpers"] = [];
    let unmeasured: string | undefined;
    const raw = id ? r.teamConfig(id) : null;
    if (raw !== null) {
      try {
        const activity = r.helperActivity(id!);
        helpers = helpersIn(raw).map(h => {
          const heard = tail.heard.get(h.name);
          const hRepo = (h.cwd ? r.repoOf(h.cwd) : undefined) ?? repo;
          const moved = activity.get(h.name);
          const activeAt = Math.max(heard?.at ?? 0, moved ?? 0) || undefined;
          return { name: h.name, repo: hRepo, dir: hRepo === repo ? dir : h.cwd, issue: issueInName(h.name), heardAt: heard?.at, summary: heard?.summary, activeAt };
        });
      } catch (e) {
        unmeasured = `${s.name ?? id}: team config unreadable (${(e as Error).message})`;
      }
    }
    inputs.push({
      session: s,
      repo,
      dir,
      issue: fromBranch ?? fromName,
      issueVia: fromBranch !== undefined ? "branch" : fromName !== undefined ? "name" : undefined,
      helpers,
      unmeasured,
    });
  }

  const isLive = (at?: number) => at !== undefined && now - at < liveMs;
  // Every repository in play, the issue numbers wanted in each, and the checkouts to read its board config from.
  const wanted = new Map<string, { dirs: Set<string>; all: Set<number>; live: Set<number> }>();
  const want = (repo: string | undefined, dir: string | undefined, n: number | undefined, live: boolean) => {
    if (!repo || !dir) return;
    const w = wanted.get(repo) ?? wanted.set(repo, { dirs: new Set(), all: new Set(), live: new Set() }).get(repo)!;
    w.dirs.add(dir);
    if (n === undefined) return;
    w.all.add(n);
    if (live) w.live.add(n);
  };
  for (const i of inputs) {
    want(i.repo, i.dir, i.issue, true);
    for (const h of i.helpers) want(h.repo, h.dir, h.issue, isLive(h.activeAt));
  }
  const trackers = new Map<string, RepoTracker>();
  await Promise.all(
    [...wanted].map(async ([repo, w]) => {
      trackers.set(repo, await r.tracker(repo, [...w.dirs], w.all, w.live));
    }),
  );
  return joinFleet(inputs, trackers, now, liveMs);
}

function joinFleet(inputs: SessionInput[], trackers: Map<string, RepoTracker>, now: number, liveMs: number): FleetView {
  const work = (repo?: string, n?: number) => (repo && n !== undefined ? trackers.get(repo)?.issues.get(n) : undefined);
  const short = (repo?: string) => repo?.split("/")[1] ?? "-";
  const flags: string[] = [];
  const worked = new Set<string>();
  // A worker the board does not show at work: open issue, board read, lane neither In progress nor In review.
  const misplaced = (repo: string | undefined, n: number | undefined, who: string) => {
    if (!repo || n === undefined) return;
    worked.add(`${repo}#${n}`);
    const t = trackers.get(repo);
    const w = t?.issues.get(n);
    // A worker on a pull request is working the issues it closes.
    for (const c of w?.closes ?? []) worked.add(`${repo}#${c}`);
    if (!t || t.laneUnmeasured !== null || w?.state !== "open" || w.kind === "pr") return;
    if (w.lane === "In progress" || w.lane === "In review") return;
    flags.push(`${short(repo)}#${n} ${who}, board says ${w.lane === undefined ? "not on the board" : w.lane || "no Status"}`);
  };

  const sessions: SessionRow[] = inputs.map(i => {
    const s = i.session;
    const name = s.name ?? s.id ?? s.sessionId ?? "?";
    misplaced(i.repo, i.issue, `${name} (session)`);
    const helpers: HelperRow[] = i.helpers.map(h => {
      const live = h.activeAt !== undefined && now - h.activeAt < liveMs;
      if (live) misplaced(h.repo, h.issue, `${h.name} active ${ago(now, h.activeAt)} ago`);
      return {
        name: h.name,
        repo: h.repo,
        issue: h.issue,
        live,
        activeAt: h.activeAt,
        heardAt: h.heardAt,
        summary: h.summary,
        work: work(h.repo, h.issue),
      };
    });
    return {
      name,
      sessionId: s.sessionId,
      kind: s.kind,
      status: s.status ?? s.state ?? "?",
      waitingFor: s.waitingFor,
      repo: i.repo,
      issue: i.issue,
      issueVia: i.issueVia,
      work: work(i.repo, i.issue),
      helpers,
    };
  });

  for (const [repo, t] of trackers) {
    for (const n of t.inProgress) {
      if (!worked.has(`${repo}#${n}`)) flags.push(`${short(repo)}#${n} In progress on the board, no live helper or session`);
    }
  }
  const unmeasured = [
    ...inputs.flatMap(i => (i.unmeasured ? [i.unmeasured] : [])),
    ...[...trackers].flatMap(([repo, t]) => [
      ...(t.laneUnmeasured !== null ? [`${repo} lanes: ${t.laneUnmeasured}`] : []),
      ...t.unmeasured.map(u => `${repo}: ${u}`),
    ]),
  ];
  const needsYou = inputs
    .filter(i => i.session.status === "waiting" || i.session.state === "blocked")
    .map(i => `${i.session.name ?? i.session.id}: ${i.session.waitingFor ?? i.session.state ?? i.session.status}`);
  return { sessions, flags, needsYou, unmeasured };
}

function ago(now: number, t?: number): string {
  if (t === undefined) return "-";
  const m = Math.max(0, Math.round((now - t) / 60_000));
  return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

function workText(w?: TrackerIssue): string {
  if (!w) return "";
  const lane =
    w.state === "closed" ? "Closed" : w.kind === "pr" ? "PR" : w.unmeasured?.includes("lane") ? "unmeasured" : w.lane === undefined ? "no card" : w.lane || "no Status";
  const pr = w.unmeasured?.includes("pr") ? "PR unmeasured" : w.pr ? `PR#${w.pr.number} ${w.pr.draft ? "draft" : "open"}${w.pr.ci ? ` CI ${w.pr.ci}` : ""}` : "no PR";
  return `${lane.padEnd(11)} ${pr}`;
}

/**
 * The text view, never longer than `FLEET_MAX_LINES`. The header, every
 * session and the flags come first; helpers fill what is left, most recently
 * active first, so a large fleet loses its quietest helpers and nothing else.
 */
export function renderFleet(view: FleetView, now: number, load?: string): string[] {
  const counts = new Map<string, number>();
  for (const s of view.sessions) counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
  const needs = view.needsYou.length === 0 ? "nothing" : view.needsYou.slice(0, 3).join("; ") + (view.needsYou.length > 3 ? `; +${view.needsYou.length - 3} more` : "");
  const head = [
    `FLEET ${new Date(now).toTimeString().slice(0, 5)}  ${view.sessions.length} sessions: ${[...counts].map(([k, n]) => `${n} ${k}`).join(", ") || "none"}${load ? `  load ${load}` : ""}`,
    `NEEDS YOU  ${needs}`,
  ];
  const problems = [...view.unmeasured.map(u => `? UNMEASURED ${u}`), ...view.flags.map(f => `! ${f}`)];
  const tail = [`FLAGS (${view.flags.length})`, ...problems.slice(0, FLAG_LINES).map(l => `  ${l}`)];
  if (problems.length > FLAG_LINES) tail.push(`  +${problems.length - FLAG_LINES} more (--json)`);

  let room = FLEET_MAX_LINES - head.length - tail.length;
  let shown = view.sessions;
  let more: string[] = [];
  if (shown.length > room) {
    shown = view.sessions.slice(0, room - 1);
    more = [`+${view.sessions.length - shown.length} more sessions (--json)`];
  }
  room -= shown.length + more.length;
  const candidates = shown.flatMap(s => s.helpers.filter(h => h.live || h.work?.state === "open"));
  candidates.sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0));
  const chosen = new Set(candidates.slice(0, Math.max(0, room)));

  const body: string[] = [];
  for (const s of shown) {
    const live = s.helpers.filter(h => h.live).length;
    const team = s.helpers.length ? `  ${s.helpers.length} helpers, ${live} live` : "";
    const own = s.issue !== undefined ? `  #${s.issue} ${workText(s.work)}` : "";
    body.push(`${s.name.padEnd(12)} ${s.status.padEnd(7)} ${(s.repo?.split("/")[1] ?? "-").padEnd(17)} ${s.kind === "background" ? "bg" : "tab"}${team}${own}`);
    const helpers = s.helpers.filter(h => chosen.has(h)).sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0));
    for (const h of helpers) {
      const said = h.summary ? `  "${h.summary.slice(0, 40)}"` : "";
      body.push(`   ${(h.issue !== undefined ? `#${h.issue}` : "").padEnd(6)} ${h.name.padEnd(13)} ${ago(now, h.activeAt).padStart(4)}  ${workText(h.work)}${said}`);
    }
  }
  return [...head, ...body, ...more, ...tail];
}

// ---------------------------------------------------------------------------
// The live readers: this machine and GitHub. Everything above is pure.

const HOME = homedir();
/** Enough of a busy coordinator's transcript for its last few hours. */
const TAIL_BYTES = 6 * 1024 * 1024;

function run(cmd: string[], cwd?: string): { code: number; out: string; err: string } {
  const env = { ...process.env };
  delete env.GH_TOKEN; // gh's stored login; see "Read with gh's own login" above
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString() };
}

async function gh(path: string, paginate: boolean): Promise<any> {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  const args = paginate ? ["gh", "api", "--paginate", "--slurp", path] : ["gh", "api", path];
  const p = Bun.spawn(args, { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`gh api ${path.split("?")[0]} failed: ${err.trim().split("\n")[0] || `exit ${code}`}`);
  const parsed = JSON.parse(out);
  return paginate ? (parsed as any[]).flat() : parsed;
}

function projectDirOf(sessionId: string): string | undefined {
  const root = join(HOME, ".claude", "projects");
  if (!existsSync(root)) return undefined;
  return readdirSync(root).find(d => existsSync(join(root, d, `${sessionId}.jsonl`)));
}

const repoCache = new Map<string, string | undefined>();

/**
 * The board's open items with their Status, for the board the first checkout
 * that names one names. A worktree on an old branch can predate its board.
 */
async function boardItems(repo: string, dirs: string[]): Promise<any[] | { unmeasured: string }> {
  // Imported here so the pure half of this module, which tests load, does not read config.
  const { readBoardProjectId } = await import("./config-readers");
  const id = dirs.map(d => readBoardProjectId(d)).find(x => x !== null) ?? null;
  if (id === null) return { unmeasured: `no board.id in the harness config of ${dirs.join(", ")}` };
  const owner = repo.split("/")[0]!;
  let base: string | undefined;
  for (const kind of ["users", "orgs"]) {
    try {
      const projects: any[] = await gh(`${kind}/${owner}/projectsV2?per_page=100`, true);
      const p = projects.find(x => x?.node_id === id);
      if (p) {
        base = `${kind}/${owner}/projectsV2/${p.number}`;
        break;
      }
    } catch {
      // An owner is a user or an organisation; the other kind 404s. Neither finding it is the refusal below.
    }
  }
  if (!base) return { unmeasured: `board ${id} is not among ${owner}'s projects` };
  try {
    const fields: any[] = await gh(`${base}/fields?per_page=100`, true);
    const status = fields.find(f => f?.name === "Status");
    if (!status) return { unmeasured: `board ${id} has no Status field` };
    return await gh(`${base}/items?per_page=100&q=is:open&fields=${status.id}`, true);
  } catch (e) {
    return { unmeasured: (e as Error).message };
  }
}

async function liveTracker(repo: string, dirs: string[], wanted: Set<number>, live: Set<number>): Promise<RepoTracker> {
  const unmeasured: string[] = [];
  const read = async <T>(what: Promise<T>, fallback: T): Promise<T> => {
    try {
      return await what;
    } catch (e) {
      unmeasured.push((e as Error).message);
      return fallback;
    }
  };
  const [openIssues, pulls, board] = await Promise.all([
    read(gh(`repos/${repo}/issues?state=open&per_page=100`, true), [] as any[]),
    read<any[] | null>(gh(`repos/${repo}/pulls?state=open&per_page=100`, true), null),
    boardItems(repo, dirs),
  ]);
  const openNumbers = new Set(openIssues.map((i: any) => i.number));
  // A number in play that is not open is fetched only for a live worker; a quiet helper on a closed issue is not shown.
  const toFetch = [...live].filter(n => !openNumbers.has(n));
  const fetched = (await Promise.all(toFetch.map(n => read(gh(`repos/${repo}/issues/${n}`, false), null)))).filter(Boolean);
  const prs = [...wanted]
    .filter(n => openNumbers.has(n))
    .map(n => (pulls ?? []).find((p: any) => p?.number === n) ?? pullFor(pulls ?? [], n))
    .filter(Boolean);
  const ci = new Map<number, string | undefined>();
  await Promise.all(
    [...new Map(prs.map((p: any) => [p.number, p])).values()].map(async (p: any) => {
      const sha = p.head?.sha;
      if (!sha) return;
      const [runs, status] = await Promise.all([
        read(gh(`repos/${repo}/commits/${sha}/check-runs?per_page=100`, false), null),
        read(gh(`repos/${repo}/commits/${sha}/status`, false), null),
      ]);
      ci.set(p.number, ciFrom(runs, status));
    }),
  );
  const t = trackerFrom(repo, { openIssues, pulls, board, fetched, ci }, wanted);
  return { ...t, unmeasured };
}

/** The readers for this machine and GitHub, as `rungate fleet-view` runs them. */
export function liveReaders(): FleetReaders {
  return {
    agents() {
      const r = run(["claude", "agents", "--json"]);
      if (r.code !== 0) throw new Error(r.err.trim().split("\n")[0] || `exit ${r.code}`);
      return r.out;
    },
    teamConfig(sessionId) {
      const p = join(HOME, ".claude", "teams", `session-${sessionId.slice(0, 8)}`, "config.json");
      return existsSync(p) ? readFileSync(p, "utf-8") : null;
    },
    async transcript(sessionId) {
      const d = projectDirOf(sessionId);
      if (!d) return { heard: new Map() };
      const f = Bun.file(join(HOME, ".claude", "projects", d, `${sessionId}.jsonl`));
      const start = Math.max(0, f.size - TAIL_BYTES);
      return heardIn((await f.slice(start, f.size).text()).split("\n"));
    },
    helperActivity(sessionId) {
      const out = new Map<string, number>();
      const d = projectDirOf(sessionId);
      const sub = d ? join(HOME, ".claude", "projects", d, sessionId, "subagents") : undefined;
      if (!sub || !existsSync(sub)) return out;
      for (const f of readdirSync(sub)) {
        if (!f.endsWith(".meta.json")) continue;
        const log = join(sub, f.replace(/\.meta\.json$/, ".jsonl"));
        if (!existsSync(log)) continue;
        let name: unknown;
        try {
          name = JSON.parse(readFileSync(join(sub, f), "utf-8"))?.name;
        } catch {
          continue;
        }
        if (typeof name !== "string") continue;
        out.set(name, Math.max(out.get(name) ?? 0, Math.round(statSync(log).mtimeMs)));
      }
      return out;
    },
    repoOf(dir) {
      if (repoCache.has(dir)) return repoCache.get(dir);
      const url = existsSync(dir) ? run(["git", "-C", dir, "remote", "get-url", "origin"]).out.trim() : "";
      const repo = url.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1];
      repoCache.set(dir, repo);
      return repo;
    },
    branchOf(dir) {
      if (!existsSync(dir)) return undefined;
      const r = run(["git", "-C", dir, "branch", "--show-current"]);
      return r.code === 0 && r.out.trim() ? r.out.trim() : undefined;
    },
    tracker: liveTracker,
  };
}

async function main(argv: string[]): Promise<number> {
  const now = Date.now();
  let view: FleetView;
  try {
    view = await fleetView(liveReaders(), now);
  } catch (e) {
    console.error((e as Error).message);
    return FLEET_UNMEASURED_EXIT;
  }
  if (argv.includes("--json")) {
    const out = (_k: string, v: unknown) => (v instanceof Map ? Object.fromEntries(v) : v);
    console.log(JSON.stringify({ generatedAt: new Date(now).toISOString(), ...view }, out, 2));
    return 0;
  }
  console.log(renderFleet(view, now, `${loadavg()[0]!.toFixed(1)}/${cpus().length}`).join("\n"));
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
