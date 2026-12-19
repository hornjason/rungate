#!/usr/bin/env bun
/**
 * Read review rounds per merged pull request and the follow-up issues those
 * rounds leave, by kind, over a window (#4877). Serves no criterion: it is the
 * baseline for lane goal 2, "PRs merge in 1 or 2 review rounds".
 *
 * ```sh
 * bun scripts/follow-up-reading.ts                          # the 7 days to now
 * bun scripts/follow-up-reading.ts --since 2026-12-12 --until 2026-12-19 --owner Jason --list
 * ```
 *
 * It prints M1 (review follow-ups as a share of closed issues, target at most
 * 5%) and M2 (release-process fixes, target at most 5), and the distribution of
 * rounds over the pull requests merged in the window. The window is
 * (since, until]. Every reading exits 0; a part it could not read says
 * UNMEASURED and names the call, and prints no number from a partial read. A
 * bad argument exits 2 and reads nothing.
 *
 * The classifier is a port of fleetglass `open-close.ts` (`lib/follow-up-reading.ts`).
 */

import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { nextCursor } from "../lib/graphql-cursor.ts";

import {
  FLEETGLASS_SHA,
  followUpsByPr,
  HELM_FILE_MARK,
  instant,
  needsComments,
  readCloses,
  readMergedRounds,
  readOpenRounds,
  renderCloses,
  renderList,
  renderRounds,
  resolveWindow,
  rulesVersion,
  type CloseReading,
  type HelmMarks,
  type PrNode,
  type RestIssue,
  type RoundsReading,
  type Window,
} from "../lib/follow-up-reading.ts";
import { declaredRepo, REPO_FORMAT } from "./crc-reading.ts";

/**
 * THE ONE EXIT CODE a bad argument routes through. Every reading, UNMEASURED
 * ones included, exits 0.
 */
export const FOLLOW_UP_READING_REFUSED = 2;

export interface GhResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface Deps {
  gh(args: string[]): GhResult;
  out(line: string): void;
  err(line: string): void;
  defaultRepo: string | null;
  now: Date;
}

interface Args {
  since: string | null;
  until: string | null;
  repo: string;
  owners: string[];
  list: boolean;
}

const USAGE =
  "usage: bun scripts/follow-up-reading.ts [--since <YYYY-MM-DD|ISO instant>] [--until <YYYY-MM-DD|ISO instant>] " +
  "[--repo owner/name] [--owner <name>]... [--list]";

export function parseArgs(argv: readonly string[], defaultRepo: string | null): Args | { error: string } {
  const out: Args = { since: null, until: null, repo: defaultRepo ?? "", owners: [], list: false };
  let repoGiven = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = (): string | null => (i + 1 < argv.length ? argv[++i]! : null);
    if (a === "--list") out.list = true;
    else if (a === "--since" || a === "--until" || a === "--repo" || a === "--owner") {
      const v = next();
      if (v === null) return { error: `${a} needs a value` };
      if (a === "--since") out.since = v;
      else if (a === "--until") out.until = v;
      else if (a === "--owner") {
        if (v === "") return { error: '--owner "" names nobody' };
        out.owners.push(v);
      } else {
        repoGiven = true;
        out.repo = v;
      }
    } else return { error: `unknown argument ${a}` };
  }
  if (!repoGiven && out.repo === "") {
    return {
      error:
        "UNMEASURED: no repository. Pass --repo owner/name, or declare `repo` in this project's " +
        ".claude/rungate/config.json. Nothing was read.",
    };
  }
  if (!REPO_FORMAT.test(out.repo)) return { error: `--repo ${JSON.stringify(out.repo)} is not owner/name` };
  return out;
}

type Fetched<T> = { ok: T } | { unmeasured: string };

function call(deps: Deps, label: string, args: string[]): Fetched<unknown> {
  const res = deps.gh(args);
  if (res.status !== 0) {
    return { unmeasured: `${label} exited ${res.status}: ${(res.stderr || res.stdout || "").trim().slice(0, 300)}` };
  }
  try {
    return { ok: JSON.parse(res.stdout) };
  } catch (e) {
    return { unmeasured: `${label} printed no JSON (${(e as Error).message}): ${res.stdout.trim().slice(0, 200)}` };
  }
}

/** Every issue updated since the window began, closed ones only; the caller filters by `closed_at`. */
function fetchIssues(deps: Deps, repo: string, w: Window): Fetched<RestIssue[]> {
  const all: RestIssue[] = [];
  for (let page = 1; ; page++) {
    const path = `repos/${repo}/issues?state=closed&since=${instant(w.since)}&per_page=100&page=${page}`;
    const r = call(deps, `gh api ${path}`, ["api", path]);
    if ("unmeasured" in r) return r;
    if (!Array.isArray(r.ok)) return { unmeasured: `gh api ${path} returned JSON that is not a list` };
    all.push(...(r.ok as RestIssue[]));
    if (r.ok.length < 100) return { ok: all };
  }
}

/**
 * For each follow-up whose text names a merged pull request's Follow-ups, whether one of its first five comments holds
 * the filing prep's `helm-file after:` mark (runway) or none does (own). One failed or non-JSON page makes the whole
 * answer unmeasured, naming the call: a count from a partial read would read a missing mark as "own".
 */
function fetchMarks(deps: Deps, repo: string, numbers: readonly number[]): HelmMarks {
  const marks = new Map<number, boolean>();
  for (const n of numbers) {
    const path = `repos/${repo}/issues/${n}/comments?per_page=5`;
    const r = call(deps, `gh api ${path}`, ["api", path]);
    if ("unmeasured" in r) return r;
    if (!Array.isArray(r.ok)) return { unmeasured: `gh api ${path} returned JSON that is not a list` };
    marks.set(n, (r.ok as { body?: unknown }[]).some(c => typeof c?.body === "string" && HELM_FILE_MARK.test(c.body)));
  }
  return marks;
}

const PR_QUERY = (repo: string, state: "MERGED" | "OPEN"): string => {
  const [owner, name] = repo.split("/");
  return (
    `query($after:String){repository(owner:"${owner}",name:"${name}"){pullRequests(states:${state},first:50,after:$after,` +
    `orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} ` +
    `nodes{number mergedAt updatedAt comments(first:100){totalCount nodes{author{login} body}}}}}}`
  );
};

/**
 * Pull requests of one state, newest-updated first. For MERGED it stops at the
 * first page whose last pull request was updated at or before `since`: a merge
 * is never later than the last update, so nothing further down merged in the window.
 */
function fetchPrs(deps: Deps, repo: string, state: "MERGED" | "OPEN", since: Date | null): Fetched<PrNode[]> {
  const all: PrNode[] = [];
  let after: string | null = null;
  for (;;) {
    const args = ["api", "graphql", "-f", `query=${PR_QUERY(repo, state)}`];
    if (after !== null) args.push("-f", `after=${after}`);
    const r = call(deps, `gh api graphql (${state} pull requests${after === null ? "" : ` after ${after}`})`, args);
    if ("unmeasured" in r) return r;
    const conn = (r.ok as { data?: { repository?: { pullRequests?: { pageInfo?: unknown; nodes?: unknown } } } })
      ?.data?.repository?.pullRequests;
    if (!conn || !Array.isArray(conn.nodes)) {
      return { unmeasured: `gh api graphql (${state} pull requests) carries no pullRequests.nodes list` };
    }
    const nodes = conn.nodes as PrNode[];
    all.push(...nodes);
    const last = nodes[nodes.length - 1];
    const reached = since !== null && last !== undefined && Date.parse(last.updatedAt ?? "") <= since.getTime();
    if (reached) return { ok: all };
    const next = nextCursor(conn.pageInfo);
    if (next.kind === "done") return { ok: all };
    if (next.kind === "unreadable") return { unmeasured: `gh api graphql (${state} pull requests): ${next.why}` };
    after = next.cursor;
  }
}

export function main(argv: readonly string[], deps: Deps): number {
  const args = parseArgs(argv, deps.defaultRepo);
  if ("error" in args) {
    deps.err(`follow-up-reading: ${args.error}`);
    deps.err(USAGE);
    return FOLLOW_UP_READING_REFUSED;
  }
  const window = resolveWindow(args.since, args.until, deps.now);
  if ("error" in window) {
    deps.err(`follow-up-reading: ${window.error}`);
    deps.err(USAGE);
    return FOLLOW_UP_READING_REFUSED;
  }

  deps.out(`follow-up-reading: ${args.repo}, window (${instant(window.since)}, ${instant(window.until)}]`);
  deps.out(`classifier: fleetglass ${FLEETGLASS_SHA}, rules hash ${rulesVersion()} (#4888: decisions-split, split-from-pr and ai-review-finding read the origin; #4898: followups and the origin read also read the Cannot be a comment: line; fleetglass #1945 fixes its copy of the first)`);
  deps.out(args.owners.length > 0 ? `owners: ${args.owners.join(", ")}` : "owners: none given");

  // Closes
  const issues = fetchIssues(deps, args.repo, window);
  let closes: CloseReading | null = null;
  if ("unmeasured" in issues) {
    deps.out(`CLOSES: UNMEASURED: ${issues.unmeasured}`);
    deps.out("M1 UNMEASURED (the closes were not read)");
    deps.out("M2 UNMEASURED (the closes were not read)");
  } else {
    closes = readCloses(issues.ok, window, args.owners);
    const pending = needsComments(closes);
    if (pending.length > 0) closes = readCloses(issues.ok, window, args.owners, fetchMarks(deps, args.repo, pending));
    for (const l of renderCloses(closes, args.owners.length > 0)) deps.out(l);
  }

  // Rounds
  const mergedPrs = fetchPrs(deps, args.repo, "MERGED", window.since);
  let merged: RoundsReading | null = null;
  if ("unmeasured" in mergedPrs) {
    deps.out(`ROUNDS: UNMEASURED: ${mergedPrs.unmeasured}`);
  } else {
    merged = readMergedRounds(mergedPrs.ok, window);
    const openPrs = fetchPrs(deps, args.repo, "OPEN", null);
    const open = "unmeasured" in openPrs ? { unmeasured: openPrs.unmeasured } : readOpenRounds(openPrs.ok);
    for (const l of renderRounds(merged, open, closes === null ? null : followUpsByPr(closes))) deps.out(l);
  }

  if (args.list) for (const l of renderList(closes, merged)) deps.out(l);
  return 0;
}

export const liveDeps = (): Deps => ({
  gh: a => {
    const r = spawnSync("gh", a, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  },
  out: l => process.stdout.write(`${l}\n`),
  err: l => process.stderr.write(`${l}\n`),
  defaultRepo: declaredRepo(join(import.meta.dir, "..")),
  now: new Date(),
});

if (import.meta.main) process.exitCode = main(process.argv.slice(2), liveDeps());
