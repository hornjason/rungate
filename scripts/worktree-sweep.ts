#!/usr/bin/env bun
/**
 * Remove the worktrees the census reads ABANDONED, wherever they live (#2022).
 *
 * `cleanupWorktrees` in `lib/worktree-cleanup.ts` reads one directory,
 * `<repo>/.claude/worktrees/`. Session worktrees here are cut as siblings of
 * the main checkout (`~/Projects/rg-wt-*`), so none of them was ever examined
 * and 36 accumulated. And `hooks/StaleTTLCleanup.hook.ts` skipped everything
 * when the session started outside a repository, which is where sessions here
 * usually start.
 *
 * ## What this decides: nothing
 *
 * `scripts/worktree-census.ts` is the reading and `verdictFor` is its one
 * decider — merged pull request at the exact commit held, a clean status that
 * was actually read, no process holding a file, nothing modified inside the
 * declared age, and anything unreadable is UNMEASURED rather than ABANDONED.
 * This file takes that verdict and acts on the ABANDONED rows only. It asks
 * no question of its own, so there is no second decider for a mutation of the
 * first to hide behind; `test/worktree-sweep.test.ts` asserts the verdict is
 * read in exactly one place.
 *
 * ## What it must never do
 *
 * - **No `--force`.** `git worktree remove` without it refuses a tree with
 *   modified or untracked files, so a worktree that turned dirty between the
 *   census and the removal is refused by git itself, not by a check of ours.
 * - **No `prune`.** It drops the registration of every worktree whose
 *   directory is gone, not only ours (`.claude/rules/parallel-sessions.md`).
 * - **No recursive delete.** git removes the directory or nothing does.
 *
 * ## The short grace for finished work (#3407, amends #2022)
 *
 * A worktree whose PR merged, or whose every changed path is already on
 * main, is clean, unheld and not the working directory of a live
 * `claude agents` session (by its working directory, or by a session named for
 * the worktree) is removed once its files are `MERGED_GRACE` old (and, for a
 * merged PR, that long after `merged_at`), not after 7d. A worktree whose
 * content is on main with no merged PR has no landing time to read, so its
 * files' age stands in; the content is on main, so nothing is lost. Jason, 2026-12-02: "2 .. yes". Every
 * other row keeps the 7d default. When `claude agents` cannot be read the
 * short grace is off and the sweep says so.
 *
 * Usage:
 *   bun scripts/worktree-sweep.ts [--under <dir>] [--older-than 7d]
 *   bun scripts/worktree-sweep.ts --path <absolute worktree> --older-than 0m
 *
 * `--path` is the contract `dispatch.ts clean` calls from the repo's primary
 * checkout: the census is scoped to exactly that worktree (any repository),
 * a kept worktree prints `kept: <reason>` as the first stderr line, a removed
 * one prints `removed <path>`. The caller decides only by whether the
 * directory still exists, then runs `git branch -d` itself.
 *
 * `--under` is the launch directory: the repository it is inside, or, when it
 * is inside none, each primary checkout directly under it that has a linked
 * worktree. stdout carries one line per repository that had something to
 * report; the session-start hook appends it to the stale-cleanup log.
 */

import { execFileSync, spawn } from "child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, isAbsolute, join } from "path";
import { gitIsolatedArgs, gitIsolatedEnv } from "../lib/git-isolation";
import { parseAgents } from "../lib/fleet-view";
import {
  census,
  couldNotRead,
  oldestWorktreeMs,
  parseDuration,
  parseWorktreeList,
  readLsof,
  cleanReading,
  readPullRequests,
  readWorktreeList,
  took,
  type CensusResult,
  type Measured,
  type PullRequest,
} from "./worktree-census";

/** The one place this script runs `git`, isolated the way the census is. */
function sweepGit(args: readonly string[]): string {
  return execFileSync("git", gitIsolatedArgs(args), {
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
    env: gitIsolatedEnv(),
  }).trim();
}

/** A worktree the census read ABANDONED, and the commit it held when it was read. */
export interface Target {
  path: string;
  head: string | null;
}

/** The rows the census read ABANDONED. The verdict is read here and nowhere else. */
export function sweepTargets(result: CensusResult): Target[] {
  return result.rows
    .filter(row => row.verdict === "ABANDONED")
    .map(row => ({ path: row.path, head: row.head }));
}

export interface RemoveOutcome {
  removed: string[];
  refused: Array<{ path: string; why: string }>;
}

/** What lsof printed, or the error `execFileSync` throws (status, stdout, signal). */
export type LsofRunner = (args: string[]) => string;

const runLsof: LsofRunner = args =>
  execFileSync("lsof", args, {
    encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
  });

export interface Holder { pid: string; command: string }

/**
 * Does any process hold a file under `path` right now? Asked of this one
 * directory with `lsof +D`, because the census-wide listing is accepted when
 * lsof exits non-zero with output, and a process lsof could not read (another
 * user's, say) is missing from it. lsof exits 1 with no output when nothing is
 * open; anything else that is not a clean listing is a refusal.
 *
 * `+D` matches open files by device and inode and prints the name it walked
 * to, so a process that opened a hard-linked copy from another worktree
 * (bun's node_modules cache) is listed as holding this one (#4462). Each
 * listed pid is therefore confirmed by its own open names, cwd included: it
 * holds the worktree only if one of them is under the worktree's path. A
 * confirmation that cannot be read keeps the answer held, so the check never
 * errs toward removal. Accepted window: a `+D` listing that lsof printed on a
 * non-zero exit (routine on Linux) is taken as complete, so a holder lsof
 * itself failed to list is missing from it, as it already was before this.
 */
export function heldNow(path: string, run: LsofRunner = runLsof): { held: boolean; why?: string; holders?: Holder[] } {
  let listing: string;
  try {
    listing = run(["-w", "-n", "-P", "-F", "pcn", "+D", path]);
  } catch (e) {
    const err = e as { status?: number | null; stdout?: string | Buffer; signal?: string | null; message?: string };
    if (err.signal) return { held: true, why: `lsof was killed by ${err.signal}` };
    if (String(err.stdout ?? "").trim() !== "") listing = String(err.stdout);
    else if (err.status === 1) return { held: false };
    else return { held: true, why: `lsof could not be run: ${String(err.message || "").split("\n")[0]}` };
  }
  if (listing.trim() === "") return { held: false };
  const listed = listedHolders(listing);
  if (listed.length === 0) return { held: true, why: "a process holds a file under it" };
  const roots = [path];
  try { roots.push(realpathSync(path)); } catch { /* the path itself is still compared */ }
  const holders = listed.filter(h => !confirmedElsewhere(h.pid, roots, run));
  if (holders.length === 0) return { held: false };
  const names = [...new Set(holders.map(h => `${h.command}[${h.pid}]`))].slice(0, 4);
  return { held: true, why: `held by ${names.join(", ")}`, holders };
}

/** The pid and command of each process in an lsof `-F pcn` listing. */
function listedHolders(listing: string): Holder[] {
  const out: Holder[] = [];
  for (const line of listing.split("\n")) {
    if (line.startsWith("p")) out.push({ pid: line.slice(1).trim(), command: "?" });
    else if (line.startsWith("c") && out.length > 0) out[out.length - 1].command = line.slice(1).trim();
  }
  return out.filter(h => /^\d+$/.test(h.pid));
}

/** True only when the pid's own open names were read and none is under any root. */
function confirmedElsewhere(pid: string, roots: readonly string[], run: LsofRunner): boolean {
  let out: string;
  try {
    out = run(["-a", "-w", "-n", "-P", "-F", "n", "-p", pid]);
  } catch (e) {
    const err = e as { stdout?: string | Buffer; signal?: string | null; code?: string };
    // A killed, timed-out or truncated read may have lost the very name that
    // holds the worktree, so its partial output proves nothing: stay held.
    if (err.signal || err.code === "ENOBUFS" || err.code === "ETIMEDOUT") return false;
    out = String(err.stdout ?? "");
  }
  const names = out.split("\n").filter(l => l.startsWith("n")).map(l => l.slice(1));
  if (names.length === 0) return false; // unreadable, or the process is gone: stay held
  // lsof's own placeholders for a name it could not read are not names.
  if (names.some(n => /\((?:readlink|Permission denied)/.test(n))) return false;
  return !names.some(n => roots.some(r => n === r || n.startsWith(r.endsWith("/") ? r : `${r}/`)));
}

/**
 * `git worktree remove` for each target, never forced, so git's own refusal
 * stands for a tree that turned dirty after the census.
 *
 * A tree that gained a COMMIT is clean again, so git has nothing to refuse,
 * and that commit is on no other ref (review round 1 of #2023). So the head is
 * read again first and must still be the one the census matched against the
 * merged pull request. This is not a second verdict: it asks only whether the
 * reading still describes the tree, and an unreadable head is a refusal.
 */
export function removeWorktrees(repo: string, targets: readonly Target[]): RemoveOutcome {
  const out: RemoveOutcome = { removed: [], refused: [] };
  for (const { path, head } of targets) {
    let now = "";
    try {
      now = sweepGit(["-C", path, "rev-parse", "HEAD"]);
    } catch {
      out.refused.push({ path, why: "HEAD could not be read again before removal" });
      continue;
    }
    if (!head || now !== head) {
      out.refused.push({ path, why: `HEAD moved since the census (${head ?? "none"} -> ${now})` });
      continue;
    }
    const holding = heldNow(path);
    if (holding.held) {
      out.refused.push({ path, why: `held at removal: ${holding.why}` });
      continue;
    }
    // Not a second verdict either: the tree may have gained files since the
    // census, and git's own refusal does not see ignored or config-hidden ones.
    const clean = cleanReading(path);
    if (!clean.measured || !clean.value.clean) {
      out.refused.push({ path, why: clean.measured ? "no longer clean since the census" : `clean reading failed again: ${clean.why}` });
      continue;
    }
    try {
      sweepGit(["-C", repo, "worktree", "remove", path]);
      out.removed.push(path);
    } catch (e) {
      const why = String((e as { stderr?: string }).stderr || (e as Error).message || "")
        .split("\n").filter(Boolean)[0] ?? "git refused";
      out.refused.push({ path, why });
    }
  }
  return out;
}

export interface SweepOptions {
  olderThanMs: number;
  grace?: { ms: number; liveDirs: string[]; liveNames?: string[] };
  nowMs: number;
  maxEntries: number;
  pulls: Measured<PullRequest[]>;
  lsof: Measured<string>;
}

/** How long after a merge (or after landing on main) a finished, unheld worktree stays. */
export const MERGED_GRACE = "2h";

export function sweepRepo(
  repo: string,
  opts: SweepOptions,
  only?: string,
): { census: CensusResult; outcome: RemoveOutcome } {
  let records = parseWorktreeList(readWorktreeList(repo));
  if (only !== undefined) {
    const want = canonicalPath(only);
    records = records.filter(r => canonicalPath(r.path) === want);
  }
  const result = census(records, { repo, ...opts });
  return { census: result, outcome: removeWorktrees(repo, sweepTargets(result)) };
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** The working directories of live `claude agents`, or why they could not be read. */
export function readLiveDirs(): Measured<{ dirs: string[]; names: string[] }> {
  try {
    const out = execFileSync("claude", ["agents", "--json"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const agents = parseAgents(out);
    const dirs = agents
      .map(a => a.cwd)
      .filter((d): d is string => typeof d === "string" && d !== "")
      .map(canonicalPath);
    const names = agents.map(a => a.name).filter((n): n is string => typeof n === "string" && n !== "");
    return took({ dirs, names });
  } catch (e) {
    return couldNotRead<{ dirs: string[]; names: string[] }>(
      `claude agents --json: ${String((e as Error).message).split("\n")[0]}`,
    );
  }
}

/** The main checkout of the repository `dir` is inside, or null when it is inside none. */
function mainCheckoutOf(dir: string): string | null {
  try {
    const common = sweepGit(["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    return common ? dirname(common) : null;
  } catch {
    return null;
  }
}

function hasLinkedWorktree(repo: string): boolean {
  try {
    return parseWorktreeList(readWorktreeList(repo)).length > 1;
  } catch {
    return false;
  }
}

/**
 * Which repositories a launch directory sweeps.
 *
 * Inside a repository: its main checkout, reached from a linked worktree too.
 * Outside any: each child whose `.git` is a DIRECTORY — a primary checkout,
 * not a linked worktree, whose `.git` is a file. Either way only a repository
 * with a linked worktree is returned, so one with nothing to sweep costs no
 * `gh` call at SessionStart.
 */
export function reposToSweep(launchDir: string): string[] {
  const inside = mainCheckoutOf(launchDir);
  if (inside) return hasLinkedWorktree(inside) ? [inside] : [];
  // One entry per real directory: `pai-harness` is a symlink to `rungate`, and
  // reading both censused the same worktrees twice (#3407).
  const seen = new Set<string>();
  let children: string[];
  try {
    children = readdirSync(launchDir);
  } catch {
    return [];
  }
  const repos: string[] = [];
  for (const name of children.sort()) {
    const dir = join(launchDir, name);
    const dotGit = join(dir, ".git");
    try {
      if (!existsSync(dotGit) || !lstatSync(dotGit).isDirectory()) continue;
    } catch {
      continue;
    }
    const real = canonicalPath(dir);
    if (seen.has(real)) continue;
    if (hasLinkedWorktree(dir)) {
      seen.add(real);
      repos.push(dir);
    }
  }
  return repos;
}

/** `owner/name` from a GitHub remote URL, or null for anything else. */
export function originSlug(url: string): string | null {
  // String steps, no backtracking regex: a long adversarial URL is linear (#3990, js/polynomial-redos).
  // Every failed start skips the work it did, so the whole scan stays linear.
  const t = url.trim();
  const s = t.endsWith("/") ? t.slice(0, -1) : t;
  const host = "github.com";
  let at = s.indexOf(host);
  let slash = -1; // the slash, its name and the name's verdict depend on no start before it
  let name = "";
  let badName = false;
  while (at >= 0) {
    const from = at + host.length + 1;
    const sep = s[at + host.length];
    if (sep !== ":" && sep !== "/") { at = s.indexOf(host, at + 1); continue; }
    if (slash < from) {
      slash = s.indexOf("/", from);
      if (slash < 0) return null; // no later start can find a slash either
      name = s.slice(slash + 1);
      if (name.endsWith(".git") && name.length > 4) name = name.slice(0, -4);
      badName = name === "" || /[/\s]/.test(name);
    }
    const owner = s.slice(from, slash);
    const wsAt = owner.search(/\s/);
    if (!badName && owner !== "" && wsAt < 0) return `${owner}/${name}`;
    // A bad name fails every start sharing this slash, so resume at the first
    // start whose owner begins after it; whitespace in the owner fails every
    // start up to it; an empty owner fails only this start.
    const resume = badName ? slash - host.length : owner === "" ? at + 1 : from + wsAt;
    at = s.indexOf(host, resume);
  }
  return null;
}

/** How long one read of a repository's pull requests is reused, in minutes (#3588). */
export const PULLS_CACHE_MINUTES = 10;

/** Where reads are kept, one file per repository. `RUNGATE_SWEEP_CACHE_DIR` moves it (tests). */
function pullsCacheDir(): string {
  return process.env.RUNGATE_SWEEP_CACHE_DIR || join(homedir(), ".rungate", "sweep-cache");
}

interface PullsCache {
  readAtMs: number;
  /** How far back the closed list was read; null means to its end. */
  sinceMs: number | null;
  pulls: PullRequest[];
}

const isPull = (p: unknown): p is PullRequest => {
  const r = p as PullRequest | null;
  return !!r && typeof r.number === "number" && typeof r.headRefName === "string" &&
    typeof r.headRefOid === "string" && typeof r.state === "string";
};

/**
 * A read of this repository taken less than `PULLS_CACHE_MINUTES` ago that
 * reaches back at least as far as `sinceMs` does. Anything else is no cache:
 * an unreadable, malformed or too-short file costs one more read, which is the
 * safe direction.
 */
function readPullsCache(file: string, sinceMs: number | null, nowMs: number): PullsCache | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf-8");
  } catch {
    return null;
  }
  let c: PullsCache;
  try {
    c = JSON.parse(raw) as PullsCache;
  } catch {
    return null;
  }
  if (!c || typeof c.readAtMs !== "number" || !Array.isArray(c.pulls) || !c.pulls.every(isPull)) return null;
  const age = nowMs - c.readAtMs;
  if (age < 0 || age >= PULLS_CACHE_MINUTES * 60_000) return null;
  // `null` reaches back to the beginning; a number reaches back to that time.
  const reaches = c.sinceMs === null || (sinceMs !== null && typeof c.sinceMs === "number" && c.sinceMs <= sinceMs);
  return reaches ? c : null;
}

/** Written in place: a sweep that reads half a file gets malformed JSON, which `readPullsCache` treats as no cache. A write that fails costs the next sweep a read, nothing else. */
function writePullsCache(file: string, c: PullsCache): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(c));
  } catch {
    // Not an error: see above.
  }
}

/** What the sweep's pull request read gave, and what it cost. */
export interface PullsRead {
  pulls: Measured<PullRequest[]>;
  /** `gh` calls spent; 0 when the read came from the cache. */
  calls: number;
}

/**
 * The pull requests the census needs for `repo`: the open ones plus those
 * closed since its oldest linked worktree was cut, reused for
 * `PULLS_CACHE_MINUTES` (#3588). Only a MEASURED read is kept: a rate-limited
 * read must not stay UNMEASURED for ten minutes after the limit lifts.
 *
 * With `onlyWorktree` (the `--path` contract, #4100) it reads that one
 * tree's branch, `pulls?head=<owner>:<branch>&state=all`, one call, and
 * neither reads nor writes the cache: the fleet calls it fresh on purpose. That
 * read also sees a pull request older than the oldest linked worktree on a
 * reused branch name, which the whole-repository read stops short of and calls
 * NO_PR; the scoped answer is the more exact one, and `mergeReading` still
 * requires the tree's HEAD to be the merged head.
 *
 * A cached read can be up to ten minutes behind. That cannot remove a
 * worktree early on its own: a PR opened for a merged branch in that window
 * leaves a worktree whose files changed after the merge, and the clean, held
 * and age readings still have to agree.
 */
export function pullsFor(repo: string, nowMs: number = Date.now(), onlyWorktree?: string): PullsRead {
  let url = "";
  try {
    url = sweepGit(["-C", repo, "remote", "get-url", "origin"]);
  } catch {
    return { pulls: couldNotRead<PullRequest[]>("no origin remote, so no pull request can be asked about"), calls: 0 };
  }
  const slug = originSlug(url);
  if (!slug) return { pulls: couldNotRead<PullRequest[]>(`origin ${url} is not a GitHub remote`), calls: 0 };
  const records = parseWorktreeList(readWorktreeList(repo));
  if (onlyWorktree !== undefined) {
    const mine = records.find(r => canonicalPath(r.path) === onlyWorktree);
    // A detached tree never consults the list (`mergeReading`), so it costs no call.
    if (mine && mine.branch === null) return { pulls: took<PullRequest[]>([]), calls: 0 };
    if (mine && mine.branch !== null) {
      // One tree, one branch, one call (#4100). Never cached: the fleet calls
      // this fresh after a merge on purpose, a cached OPEN once kept merged trees.
      const tally = { calls: 0 };
      const pulls = readPullRequests(slug, undefined, { head: { owner: slug.split("/")[0], branch: mine.branch }, tally });
      return { pulls, calls: tally.calls };
    }
    // Not a registered worktree: the census says so itself; read as a whole.
  }
  const since = oldestWorktreeMs(records, nowMs);
  const file = join(pullsCacheDir(), `${slug.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
  const cached = readPullsCache(file, since, nowMs);
  if (cached) return { pulls: took(cached.pulls), calls: 0 };
  const tally = { calls: 0 };
  const pulls = readPullRequests(slug, undefined, { sinceMs: since ?? undefined, tally });
  if (pulls.measured) writePullsCache(file, { readAtMs: nowMs, sinceMs: since, pulls: pulls.value });
  return { pulls, calls: tally.calls };
}

/**
 * Start a sweep in the background and return at once.
 *
 * Detached so SessionStart never waits on `gh` and `lsof`; its output is
 * appended to `logPath`, the stale-cleanup log the hook already writes.
 *
 * The launch directory is read HERE, not passed by the hook:
 * `test/unit/worktree-cleanup-merge.test.ts` holds the hook to one
 * `process.cwd()`, the one that seeds `repoRootFrom` (#68).
 */
export function spawnSweep(logPath: string, launchDir: string = process.cwd()): void {
  const fd = openSync(logPath, "a");
  try {
    spawn(process.execPath, [import.meta.path, "--under", launchDir], {
      cwd: launchDir,
      detached: true,
      stdio: ["ignore", fd, fd],
    }).unref();
  } finally {
    closeSync(fd);
  }
}

/** Why a row survived, in the census's own words, for `--path`'s `kept:` line. */
function keptReason(c: CensusResult, outcome: RemoveOutcome, path: string): string {
  const refused = outcome.refused.find(r => r.path === path);
  if (refused) return refused.why;
  const row = c.rows[0];
  if (!row) return "not a registered worktree of its repository";
  return row.evidence.length ? row.evidence.join("; ") : `census read ${row.verdict}`;
}

export function main(argv: string[]): number {
  let under = process.cwd();
  let path: string | null = null;
  // The census's own default for everything that is not finished work. An
  // unattended delete is no place for a tighter threshold than the report a
  // human reads (review round 1 of #2023); the short grace below is for rows
  // that are merged or on main, and Jason approved it (#3407).
  let olderThanMs = parseDuration("7d");
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--under" && argv[i + 1]) under = argv[++i];
    else if (argv[i] === "--path" && argv[i + 1]) path = argv[++i];
    else if (argv[i] === "--older-than" && argv[i + 1]) olderThanMs = parseDuration(argv[++i]);
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (path !== null && !isAbsolute(path)) throw new Error(`--path needs an absolute path, got ${path}`);
  const lsof = readLsof();
  const live = readLiveDirs();
  const grace = live.measured ? { ms: parseDuration(MERGED_GRACE), liveDirs: live.value.dirs, liveNames: live.value.names } : undefined;
  const stamp = new Date().toISOString();

  if (path !== null) {
    const target = canonicalPath(path);
    const repo = existsSync(target) ? mainCheckoutOf(target) : null;
    if (!repo) {
      if (existsSync(target)) process.stderr.write(`kept: ${target} is not inside a git repository\n`);
      else process.stdout.write(`${stamp} WORKTREE sweep: ${target} is already gone\n`);
      return 0;
    }
    let swept: ReturnType<typeof sweepRepo>;
    try {
      swept = sweepRepo(
        repo,
        { olderThanMs, nowMs: Date.now(), maxEntries: 20000, pulls: pullsFor(repo, Date.now(), target).pulls, lsof, grace },
        target,
      );
    } catch (e) {
      // The contract's first stderr line is always `kept: <reason>`.
      process.stderr.write(`kept: the sweep could not run: ${String((e as Error).message).split("\n")[0]}\n`);
      return 0;
    }
    const { census: c, outcome } = swept;
    if (outcome.removed.length) {
      process.stdout.write(`${stamp} WORKTREE sweep [${repo}]: removed ${outcome.removed.join(", ")}\n`);
      return 1;
    }
    process.stderr.write(`kept: ${keptReason(c, outcome, c.rows[0]?.path ?? target)}\n`);
    return 0;
  }

  let removed = 0;
  for (const repo of reposToSweep(under)) {
    try {
      const { pulls, calls } = pullsFor(repo);
      const { census: c, outcome } = sweepRepo(repo, {
        olderThanMs, nowMs: Date.now(), maxEntries: 20000, pulls, lsof, grace,
      });
      removed += outcome.removed.length;
      const unmeasured = c.counts.unmeasured;
      if (outcome.removed.length || outcome.refused.length || unmeasured || !live.measured || calls > 0) {
        const byReading = Object.entries(c.unmeasuredByReading)
          .filter(([, n]) => n > 0)
          .map(([k, n]) => `${k}=${n}`)
          .join(" ");
        process.stdout.write(
          `${stamp} WORKTREE sweep [${repo}]: removed ${outcome.removed.length}` +
            (outcome.removed.length ? ` (${outcome.removed.join(", ")})` : "") +
            `, refused ${outcome.refused.length}` +
            outcome.refused.map(r => ` [${r.path}: ${r.why}]`).join("") +
            `, ${unmeasured} UNMEASURED of ${c.counts.total}` +
            (byReading ? ` (by reading: ${byReading})` : "") +
            ` read ${calls} call(s)` +
            (pulls.measured ? "" : ` [pull requests not read: ${pulls.why}]`) +
            (live.measured ? "" : ` [short grace off, ${live.why}]`) +
            "\n",
        );
      }
    } catch (e) {
      process.stdout.write(`${stamp} WORKTREE sweep [${repo}] error: ${String((e as Error).message).split("\n")[0]}\n`);
    }
  }
  return removed;
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`worktree-sweep: ${(e as Error).message}\n`);
    process.exitCode = 2;
  }
}
