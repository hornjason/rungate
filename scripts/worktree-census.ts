#!/usr/bin/env bun
/**
 * What is actually true about each registered worktree (#1021).
 *
 * `git -C . worktree list` prints 170 lines here and marks an abandoned
 * worktree exactly the same as one a session is typing into right now. That
 * is not a cosmetic problem. On 2026-10-16 the stale directories were tidied
 * by hand — an ordinary thing to do, from a list where nothing distinguished
 * them — and two sessions lost uncommitted work, one about 500 lines and one
 * holding PR #452's branch (`.claude/rules/parallel-sessions.md`).
 *
 * So this is a READING, not a reaper. It deletes nothing, removes nothing,
 * unlocks nothing and prunes nothing. It takes four readings per worktree and
 * prints them with the verdict they imply. Removal stays a human decision
 * made with the evidence in front of it.
 *
 *   1. its branch has a MERGED pull request, at the commit the worktree holds,
 *      or (#3407) every path the branch changed holds the same content on
 *      origin/main (ON_MAIN, read in lib/worktree-landed.ts)
 *   2. `git status --porcelain` was read and was empty, and no ignored file
 *      other than `node_modules`, or `.rungate/` holding only a regenerated
 *      report, is there (`git worktree remove` deletes those)
 *   3. no process holds a file under it
 *   4. nothing under it has been modified inside a declared age
 *
 * ## The distinction the whole file exists for
 *
 * A reading that could not be TAKEN is not a reading that came back negative.
 * `0`, `{}`, `null`, an empty string and a command that died are all
 * indistinguishable from "clean" if you only look at the output, and
 * collapsing them is exactly how 2026-10-16 happened: `git status` in a
 * directory that no longer exists prints nothing at all, which reads as a
 * pristine tree.
 *
 * Every reading is therefore `Measured<T>` — a value, or the reason there is
 * no value — and a worktree with any unmeasured reading is **UNMEASURED**,
 * counted apart from ABANDONED and never folded into it. `verdictFor` is the
 * only place a verdict is decided, so that property is provable in one place
 * rather than argued about in four.
 *
 * ## Why the merge reading asks the pull request and not git
 *
 * Because ancestry does not work here. A squash merge destroys it:
 * `git merge-base --is-ancestor` reports ORPHANED for all six of the commits
 * #511 and #512 recovered, whose content is fully on main
 * (`scripts/verify-merge-content.ts` carries the measurement). An ancestry
 * guard fires on the NORMAL case — every squash merge this repo makes — and
 * a worktree holding real unmerged work would be reported abandoned. There is
 * no ancestry question anywhere in this file, and a test asserts that.
 *
 * The pull request is asked instead, and it is asked for an IDENTITY, not an
 * implication: the branch counts as merged only when the worktree's `HEAD` is
 * the exact `headRefOid` GitHub merged. A branch that gained commits after
 * its PR merged reads `MERGED_BUT_MOVED` and is not abandoned-ward, because
 * those commits are on no other ref and are precisely the work that gets lost.
 *
 * ## What this must never do, and how it is kept from doing it
 *
 * - **No deletion.** There is no `rm`, no `worktree remove`, no `worktree
 *   prune` and no `--force` anywhere, asserted by the test.
 * - **No acting on the process reading.** It answers "who holds this"; it
 *   never signals anybody. `pkill` is not in this file and must not be.
 * - **No writes into the worktrees it reads.** Status is taken with
 *   `git --no-optional-locks`, which is what keeps a refresh of the index out
 *   of a directory another session is working in.
 *
 * Usage:
 *   bun scripts/worktree-census.ts [--repo <dir>] [--older-than 7d]
 *                                  [--json] [--out <file>] [--no-gh]
 *                                  [--gh-repo <owner/name>] [--max-entries <n>]
 *
 * stdout: the table, or the JSON verdict with `--json`.
 * stderr: diagnostics and refusals.
 * exit:   0 when the census was produced, however many rows are UNMEASURED —
 *         an unmeasured row is a finding, not a failure. REFUSE_EXIT when the
 *         census could not be produced at all.
 */

import { execFileSync } from "child_process";
import { lstatSync, readdirSync, realpathSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { landedOnMain, mainRef } from "../lib/worktree-landed";
import { configuredRebuiltIgnored } from "../lib/config-loader";
import { regeneratedLiteralPaths } from "../lib/scaffold/owned-files";
import { gitIsolatedArgs, gitIsolatedEnv } from "../lib/git-isolation";

/**
 * The ONE place this script runs `git` (#1048).
 *
 * ## Why a seam and not the flags at each call site
 *
 * `git -C <dir>` runs the configuration of whatever repository it is pointed
 * at, and this tool's whole purpose is to point it at directories nobody is
 * currently thinking about — 175 of them on the machine this was written on
 * (`git worktree list --porcelain | grep -c '^worktree '`, 2026-10-22 01:30;
 * the number moves every time a session starts or finishes). So the question
 * is not whether these two call sites are isolated today. It is whether the
 * THIRD one will be, and a call site is the unit that gets forgotten.
 *
 * `lib/git-isolation.ts` is the single declaring position for WHAT isolation
 * is. This function is the single declaring position for WHERE this module
 * applies it. Adding the `-c` flags inline at both sites would have been the
 * cheaper change and is the thing #1001 exists to prevent: two spellings that
 * drift, with nothing comparing them.
 *
 * ## What was measured, because "read-only subcommand" is not a safety class
 *
 * git 2.50.1, a scratch repo whose own `.git/config` carries the poison —
 * the scope `GIT_CONFIG_GLOBAL=/dev/null` cannot reach:
 *
 * | subcommand | poisoned key | unisolated | isolated |
 * |---|---|---|---|
 * | `--no-optional-locks status --porcelain` | `core.fsmonitor` | **ran it** | not run |
 * | `--no-optional-locks status --porcelain` | `core.excludesFile` | **plant INVISIBLE** | `?? plant.txt` |
 * | `--no-optional-locks status --porcelain` | `core.hooksPath` | not fired | not fired |
 * | `status --porcelain` (no lock flag) | `core.hooksPath` | **hook fired** | not fired |
 * | `worktree list --porcelain` | all three | nothing fired | nothing fired |
 *
 * Three things follow, and only the first is the security argument:
 *
 *   1. `--no-optional-locks` does NOT stop `core.fsmonitor`. It stops the
 *      index WRITE, so `post-index-change` does not fire — which means the
 *      hook exposure here was closed by a flag chosen for an unrelated
 *      reason, and would reopen the day somebody drops it.
 *   2. **`core.excludesFile` falsifies the reading itself.** An untracked
 *      file goes invisible, so a worktree holding work reports CLEAN — in
 *      the tool whose output decides what is safe to remove. That is a
 *      correctness defect, not a parity argument, and it is the one that
 *      would bite on this machine first.
 *   3. `worktree list` executed nothing under any of the three. It is
 *      genuinely `rev-parse`-class, and no behavioural case can witness its
 *      isolation — see `test/worktree-census.test.ts`, which says so rather
 *      than shipping a fixture that would pass either way.
 *
 * Isolation changes no output on this machine: no global, system or local
 * config here sets any key in `GIT_ISOLATION_CONFIG` (measured 2026-10-22).
 */
function censusGit(args: readonly string[], maxBuffer?: number): string {
  return execFileSync("git", gitIsolatedArgs(args), {
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
    env: gitIsolatedEnv(),
    ...(maxBuffer === undefined ? {} : { maxBuffer }),
  });
}

/**
 * The one exit code every refusal travels through, declared exactly once.
 *
 * `test/worktree-census.test.ts` builds a mutant copy with this set to 0 and
 * runs every negative case twice — real refuses, mutant does not. A refusal
 * exiting with a hard-coded number instead of this constant would slip past
 * that mutation, so there are none; the success path exits by returning.
 */
export const REFUSE_EXIT = 1;

export class CensusRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CensusRefused";
  }
}

/* ------------------------------------------------------------------ *
 * Measured<T>: a value, or the reason there is no value
 * ------------------------------------------------------------------ */

export type Measured<T> = { measured: true; value: T } | { measured: false; why: string };

export const took = <T>(value: T): Measured<T> => ({ measured: true, value });
export const couldNotRead = <T>(why: string): Measured<T> => ({ measured: false, why });

/* ------------------------------------------------------------------ *
 * The worktree list
 * ------------------------------------------------------------------ */

export interface WorktreeRecord {
  /** Absolute, as git reports it. */
  path: string;
  head: string | null;
  /** Short branch name, or null when detached. */
  branch: string | null;
  detached: boolean;
  locked: boolean;
  lockReason: string;
  /** git itself says the directory is gone. */
  prunable: boolean;
  prunableReason: string;
  /** The first entry: the checkout everything else is linked to. */
  isMain: boolean;
}

/**
 * Parse `git worktree list --porcelain`.
 *
 * Records are blank-line separated and the first is always the main checkout.
 * `locked` and `prunable` may appear bare or with a reason, and a bare
 * `locked` is still locked — reading the reason as the fact would turn an
 * explicit do-not-touch marker into nothing.
 */
export function parseWorktreeList(porcelain: string): WorktreeRecord[] {
  const out: WorktreeRecord[] = [];
  let cur: WorktreeRecord | null = null;
  for (const raw of porcelain.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line === "") continue;
    const sp = line.indexOf(" ");
    const key = sp === -1 ? line : line.slice(0, sp);
    const rest = sp === -1 ? "" : line.slice(sp + 1);
    if (key === "worktree") {
      cur = {
        path: rest,
        head: null,
        branch: null,
        detached: false,
        locked: false,
        lockReason: "",
        prunable: false,
        prunableReason: "",
        isMain: out.length === 0,
      };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (key === "HEAD") cur.head = rest;
    else if (key === "branch") cur.branch = rest.replace(/^refs\/heads\//, "");
    else if (key === "detached") cur.detached = true;
    else if (key === "locked") {
      cur.locked = true;
      cur.lockReason = rest;
    } else if (key === "prunable") {
      cur.prunable = true;
      cur.prunableReason = rest;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Reading 1 — does the branch have a merged pull request?
 * ------------------------------------------------------------------ */

export type MergeState =
  /** A merged PR, at exactly the commit this worktree holds. */
  | "MERGED"
  /** A merged PR, but the branch has moved since: those commits are on no other ref. */
  | "MERGED_BUT_MOVED"
  /**
   * No merged PR at this commit, but every path the worktree changed holds the
   * same blob on origin/main (`lib/worktree-landed.ts`). Read for the rows the
   * PR lookup cannot: DETACHED, NO_PR, MERGED_BUT_MOVED and CLOSED (#3407).
   */
  | "ON_MAIN"
  | "OPEN"
  | "CLOSED"
  | "NO_PR"
  /** No branch to ask about. */
  | "DETACHED";

export interface PullRequest {
  number: number;
  headRefName: string;
  headRefOid: string;
  state: string;
  /** ISO time GitHub merged it; absent when unknown or not merged. */
  mergedAt?: string | null;
}

export interface BranchPulls {
  merged: PullRequest | null;
  open: PullRequest | null;
  closed: PullRequest | null;
}

/**
 * Index pull requests by head branch.
 *
 * A branch can carry several over its life, so all three states are kept
 * rather than last-one-wins: a branch with a merged PR *and* a later open one
 * is a branch somebody is still using, and a reader that kept only the merged
 * row would call it abandoned.
 */
export function indexPullRequests(prs: PullRequest[]): Map<string, BranchPulls> {
  const byBranch = new Map<string, BranchPulls>();
  for (const pr of prs) {
    if (!pr || typeof pr.headRefName !== "string") continue;
    let slot = byBranch.get(pr.headRefName);
    if (!slot) {
      slot = { merged: null, open: null, closed: null };
      byBranch.set(pr.headRefName, slot);
    }
    if (pr.state === "MERGED") slot.merged = pr;
    else if (pr.state === "OPEN") slot.open = pr;
    else slot.closed = pr;
  }
  return byBranch;
}

/**
 * Did HEAD leave the merged PR head only through clean merges of the base? (#4120)
 *
 * True when all three hold: (1) the first-parent chain from `head` down to
 * `mergedOid` is merge commits only; (2) every parent of those merges other
 * than the first is on `origin/<base>` (`mainRef`); (3) `git show --cc` of each
 * prints no hunk, so no merge carries a conflict resolution. A commit that
 * holds content of its own is the only way the tree can hold something no other
 * ref has, so any other move, an unreadable ref or a failed git call is false:
 * the row stays MERGED_BUT_MOVED. The PR head itself is still matched by
 * identity (`mergeReading`); this is only about what sits on top of it.
 */
export function movedOnlyByCleanMerges(dir: string, head: string, mergedOid: string): boolean {
  const base = mainRef(dir);
  if (!base) return false;
  try {
    const chain = censusGit(["-C", dir, "log", "--first-parent", "--format=%H %P", `${mergedOid}..${head}`])
      .split("\n")
      .filter(Boolean)
      .map(line => line.trim().split(" "));
    if (chain.length === 0) return false;
    for (let i = 0; i < chain.length; i++) {
      const [hash, first, ...others] = chain[i];
      if (!first || others.length === 0) return false; // not a merge
      const below = i + 1 < chain.length ? chain[i + 1][0] : mergedOid;
      if (first !== below) return false; // the chain does not run down to the PR head
      for (const parent of others) {
        // Nothing on that parent that origin/<base> lacks.
        if (censusGit(["-C", dir, "log", "-1", "--format=%H", `${base}..${parent}`]).trim() !== "") return false;
      }
      if (censusGit(["-C", dir, "show", "--cc", "--format=", hash]).trim() !== "") return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The merge reading for one worktree.
 *
 * `index` being null means the pull request list could not be fetched, which
 * is UNMEASURED for every row — not "no PR found".
 */
export function mergeReading(
  record: WorktreeRecord,
  index: Map<string, BranchPulls> | null,
  indexWhy: string,
): Measured<{ state: MergeState; pr: number | null }> {
  if (record.branch === null) return took({ state: "DETACHED" as MergeState, pr: null });
  if (index === null) return couldNotRead(`pull requests not read: ${indexWhy}`);
  const slot = index.get(record.branch);
  if (!slot) return took({ state: "NO_PR" as MergeState, pr: null });
  if (slot.open) return took({ state: "OPEN" as MergeState, pr: slot.open.number });
  if (slot.merged) {
    // Identity, never ancestry. A squash merge leaves the branch head on no
    // ref main can reach, so "is it an ancestor" is the wrong question; "is
    // it the commit GitHub merged" is a fact with one answer.
    if (record.head && slot.merged.headRefOid && record.head !== slot.merged.headRefOid) {
      // Moved past the merged head: finished all the same when that move is
      // nothing but clean merges of the base (#4120).
      if (movedOnlyByCleanMerges(record.path, record.head, slot.merged.headRefOid)) {
        return took({ state: "MERGED" as MergeState, pr: slot.merged.number });
      }
      return took({ state: "MERGED_BUT_MOVED" as MergeState, pr: slot.merged.number });
    }
    if (!record.head || !slot.merged.headRefOid) {
      return couldNotRead(
        `PR #${slot.merged.number} is merged but the head commit could not be compared`,
      );
    }
    return took({ state: "MERGED" as MergeState, pr: slot.merged.number });
  }
  return took({ state: "CLOSED" as MergeState, pr: slot.closed ? slot.closed.number : null });
}

/* ------------------------------------------------------------------ *
 * Reading 2 — is the working tree clean?
 * ------------------------------------------------------------------ */

/**
 * `git status --porcelain`, read or refused.
 *
 * **The trap this exists to avoid.** An empty `git status` in a worktree
 * whose directory is gone is not an empty `git status` — the command fails
 * and prints nothing, and nothing is what clean looks like. So the exit
 * status decides, never the emptiness of stdout.
 *
 * `--no-optional-locks` because this reads worktrees other sessions are
 * using: without it, status refreshes and rewrites the index, which is a
 * write into somebody else's run from a tool whose whole claim is that it
 * only reads. It buys nothing against `core.fsmonitor`, which `status` runs
 * either way — that is `censusGit`'s job, and the measurement is there.
 *
 * `--untracked-files=all` is pinned on the command line because a repository
 * config of `status.showUntrackedFiles=no` would otherwise hide untracked work
 * from this reading (and from `git worktree remove`'s own refusal).
 */
/** `entries` counts `git status` lines; `ignoredHeld` names the ignored paths that held the tree (#3761). */
export interface CleanReading {
  clean: boolean;
  entries: number;
  ignoredHeld?: string[];
}

export function cleanReading(dir: string): Measured<CleanReading> {
  let out: string;
  try {
    out = censusGit(["--no-optional-locks", "-C", dir, "status", "--porcelain", "--untracked-files=all"]);
  } catch (e) {
    const msg = String((e as Error).message || "").split("\n").slice(0, 2).join(" ").trim();
    return couldNotRead(`git status failed: ${msg}`);
  }
  const lines = out.split("\n").filter(l => l.trim() !== "");
  // An ignored file is invisible to `status` and deleted by `worktree remove`.
  // `entries` counts `status` lines only; an ignored-file hold is named in
  // `ignoredHeld`, so the reason can say which reading held the tree (#3761).
  let ignoredHeld: string[] = [];
  if (lines.length === 0) {
    try {
      ignoredHeld = holdsIgnoredWork(dir);
    } catch (e) {
      const msg = String((e as Error).message || "").split("\n")[0].trim();
      return couldNotRead(`worktrees.rebuiltIgnored unreadable: ${msg}`);
    }
  }
  return took({
    clean: lines.length === 0 && ignoredHeld.length === 0,
    entries: lines.length,
    ...(ignoredHeld.length > 0 ? { ignoredHeld } : {}),
  });
}

/** A regular file, or anything unreadable (so it holds): never a directory or a symlink. */
function isRegularFile(abs: string): boolean {
  try {
    return lstatSync(abs).isFile();
  } catch {
    return true;
  }
}

/** True when nothing but directories lies under `abs` — `git worktree remove` loses nothing there. */
function holdsNoFiles(abs: string): boolean {
  let entries;
  try {
    entries = readdirSync(abs, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.every(e => e.isDirectory() && holdsNoFiles(join(abs, e.name)));
}

/**
 * The primary checkout of the repository `dir` belongs to (its own root when `dir` is not
 * a linked worktree). The exemptions are read THERE, never from the tree being judged: a
 * branch could otherwise exempt its own ignored files by committing a config entry, and a
 * worktree cut before an entry was added would never see it (#3989). A failed lookup is
 * `null`: no exemptions at all, never the judged tree, so it can only keep more.
 */
function primaryCheckoutOf(dir: string): string | null {
  try {
    const common = censusGit(["--no-optional-locks", "-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
    return common === "" ? null : dirname(common);
  } catch {
    return null;
  }
}

/**
 * Ignored files that `git status --porcelain` never lists and `git worktree
 * remove` deletes without a word (a `.env.local`, local notes). The short
 * clean reading refuses a worktree holding any, apart from `node_modules`, which an
 * install rebuilds, and `.rungate/` while it holds nothing but the report a
 * command regenerates (`REGENERATED_RUNGATE`; any other file there holds, #3471).
 * A listing that fails reads as "holds some": the grace is for rows we are
 * sure about. (#3420 round 2)
 */
export function holdsIgnoredWork(
  dir: string,
  rebuiltIgnored: () => string[] = () => {
    const primary = primaryCheckoutOf(dir);
    return primary === null ? [] : configuredRebuiltIgnored(primary);
  },
  regenerated: ReadonlySet<string> = regeneratedLiteralPaths(),
): string[] {
  let out: string;
  try {
    out = censusGit(["--no-optional-locks", "-C", dir, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"]);
  } catch {
    return ["(the ignored-file listing failed)"];
  }
  // `node_modules` passes at ANY depth, directory or symlink (regenerable: `dashboard/node_modules/`
  // is rebuilt exactly as the top-level one is); `.rungate` only at the top, as a DIRECTORY: a
  // bare `.rungate` is a file or symlink that may hold someone's notes. An ignored directory
  // holding no files passes too. Everything else is a hold, unless the consumer names it.
  const listed = out.split("\n").map(l => l.trim()).filter(l => l !== "");
  const candidates = listed.filter(l => {
    if (l === ".rungate/") return false;
    // A literal file the registry says scaffold regenerates whole (#3892): ignored, so no
    // other checkout shares it, and the next scaffold run writes it again.
    if (regenerated.has(l)) return false;
    if (l.replace(/\/$/, "").split("/").pop() === "node_modules") {
      // A directory or a symlink an install rebuilds; a regular FILE of that name is somebody's notes.
      return isRegularFile(join(dir, l));
    }
    if (l.endsWith("/") && holdsNoFiles(join(dir, l))) return false;
    return true;
  });
  // Read the config only when something is left to excuse: a stale or broken config must not
  // turn a tree the built-in rules already pass into an unreadable one.
  const prefixes = candidates.length > 0 ? rebuiltIgnored().map(p => p.replace(/\/+$/, "")) : [];
  const held = candidates.filter(l => {
    const bare = l.replace(/\/$/, "");
    return !prefixes.some(p => bare === p || bare.startsWith(`${p}/`));
  });
  // `.rungate/` is exempt only while everything ignored inside it is a report a command
  // regenerates. An ALLOWLIST: any other file (transcripts, history, iteration logs, a
  // record nobody listed) holds the worktree, so an unlisted writer errs toward keeping.
  if (listed.includes(".rungate/")) {
    let inner: string;
    try {
      inner = censusGit(["--no-optional-locks", "-C", dir, "ls-files", "--others", "--ignored", "--exclude-standard", "--", ".rungate"]);
    } catch {
      return [...held, ".rungate/"];
    }
    const stray = inner.split("\n").map(l => l.trim()).filter(l => l !== "" && !REGENERATED_RUNGATE.has(l));
    held.push(...stray);
  }
  return held;
}

/** The only files under `.rungate/` a command rebuilds (`writeFindingsReport`, #3471 round 3). */
const REGENERATED_RUNGATE = new Set([".rungate/conformity-findings.json"]);

/* ------------------------------------------------------------------ *
 * Reading 3 — does any process hold a file under it?
 * ------------------------------------------------------------------ */

export interface Holder {
  pid: string;
  command: string;
  path: string;
}

/**
 * Parse `lsof -F pcn` and attribute every open path to the deepest root that
 * contains it.
 *
 * Output is a stream of records: a `p<pid>` line opens a process, `c<cmd>`
 * names it, and each following `n<path>` is one of its open files — cwd and
 * the executable included, which is what makes a shell sitting in a worktree
 * visible at all.
 *
 * Matching walks the path upward against a set rather than testing every
 * root against every path: with 170 roots and 50k open files the quadratic
 * form is the difference between a tool people run and one they do not.
 */
export function holdersByRoot(lsofOutput: string, roots: string[]): Map<string, Holder[]> {
  const rootSet = new Set(roots);
  const found = new Map<string, Holder[]>();
  let pid = "";
  let command = "";
  for (const line of lsofOutput.split("\n")) {
    if (line === "") continue;
    const tag = line[0];
    const body = line.slice(1);
    if (tag === "p") {
      pid = body;
      command = "";
    } else if (tag === "c") {
      command = body;
    } else if (tag === "n") {
      if (!body.startsWith("/")) continue;
      let probe = body;
      while (probe.length > 1) {
        if (rootSet.has(probe)) {
          const list = found.get(probe);
          if (list) list.push({ pid, command, path: body });
          else found.set(probe, [{ pid, command, path: body }]);
          break;
        }
        const cut = probe.lastIndexOf("/");
        if (cut <= 0) break;
        probe = probe.slice(0, cut);
      }
    }
  }
  return found;
}

/**
 * Run lsof once for the whole machine.
 *
 * Once, not per worktree: `lsof +D <dir>` descends the tree and 170 of those
 * is minutes of work, where one full enumeration is a fraction of a second.
 *
 * A failure here is UNMEASURED for every row at once, which is the honest
 * reading — "lsof is not installed" and "nothing holds any of them" are the
 * same empty output and must not be the same answer.
 */
export function readLsof(): Measured<string> {
  try {
    const out = execFileSync("lsof", ["-w", "-n", "-P", "-F", "pcn"], {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    });
    if (out.trim() === "") {
      return couldNotRead("lsof produced no output at all, which no running system does");
    }
    return took(out);
  } catch (e) {
    // lsof exits non-zero when some file systems could not be stat'd even
    // though it listed plenty. Partial output is still a real reading of the
    // processes it did see; empty output is not.
    const err = e as { stdout?: string | Buffer; message?: string };
    const partial = err.stdout ? String(err.stdout) : "";
    // A signal-killed lsof stopped mid-listing: the cut is unknown, so no reading.
    if ((e as { signal?: string | null }).signal) return couldNotRead(`lsof was killed by ${(e as { signal?: string }).signal}`);
    if (partial.trim() !== "") return took(partial);
    const msg = String(err.message || "").split("\n")[0];
    return couldNotRead(`lsof failed: ${msg}`);
  }
}

/* ------------------------------------------------------------------ *
 * Reading 4 — how recently was anything under it modified?
 * ------------------------------------------------------------------ */

export interface AgeValue {
  newestMtimeMs: number;
  scanned: number;
  stale: boolean;
}

/**
 * The newest mtime anywhere under the worktree, or the reason there isn't one.
 *
 * **A partial walk is refused, not reported.** Every way this walk can come
 * up short — an unreadable subdirectory, a tree past `maxEntries` — makes the
 * answer a LOWER bound on recency, and a lower bound can only ever make a
 * live worktree look old. That is the one direction that costs work, so a
 * walk that did not finish returns no value.
 *
 * `.git` is skipped because this script runs `git status` in every worktree
 * and that touches the git directory: including it would mean measuring our
 * own footprints. `node_modules` is skipped because in these worktrees it is
 * a symlink to the main checkout, shared by all of them, and its mtime says
 * nothing about any one. Symlinks are stat'd, never followed.
 *
 * A worktree nested inside another — `.claude/worktrees/*` under the main
 * checkout — is walked as part of its container, which makes the container
 * look as fresh as its freshest child. That is left alone deliberately: it
 * errs toward IN_USE, and the only direction worth engineering against is
 * the one that makes a live worktree look abandoned.
 */
export function ageReading(
  root: string,
  nowMs: number,
  olderThanMs: number,
  maxEntries: number,
): Measured<AgeValue> {
  const SKIP = new Set([".git", "node_modules"]);
  let newest = 0;
  let scanned = 0;
  const stack: string[] = [root];
  try {
    newest = lstatSync(root).mtimeMs;
  } catch (e) {
    return couldNotRead(`cannot stat the worktree directory: ${String((e as Error).message).split("\n")[0]}`);
  }
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return couldNotRead(
        `walk stopped at ${dir}: ${String((e as Error).message).split("\n")[0]} — ` +
          `a partial walk can only under-report recency`,
      );
    }
    for (const ent of entries) {
      if (SKIP.has(ent.name)) continue;
      scanned += 1;
      if (scanned > maxEntries) {
        return couldNotRead(
          `more than ${maxEntries} entries under this worktree — ` +
            `a truncated walk can only under-report recency`,
        );
      }
      const abs = join(dir, ent.name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        // A file that vanished between readdir and lstat is something
        // changing right now, which is the opposite of stale.
        return couldNotRead(`${abs} disappeared mid-walk`);
      }
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      if (ent.isDirectory() && !ent.isSymbolicLink()) stack.push(abs);
    }
  }
  return took({ newestMtimeMs: newest, scanned, stale: nowMs - newest >= olderThanMs });
}

/* ------------------------------------------------------------------ *
 * The verdict — one decider, and only one
 * ------------------------------------------------------------------ */

export interface Readings {
  merge: Measured<{ state: MergeState; pr: number | null }>;
  clean: Measured<CleanReading>;
  holders: Measured<Holder[]>;
  age: Measured<AgeValue>;
}

export type Verdict = "ABANDONED" | "IN_USE" | "UNMEASURED";

/**
 * Which readings could not be taken, by name.
 *
 * One binding, used by both the verdict and the report. Two copies would be
 * two deciders that agree, which no test can tell apart.
 */
export function unmeasuredReadings(r: Readings): string[] {
  const out: string[] = [];
  if (!r.merge.measured) out.push("merge");
  if (!r.clean.measured) out.push("clean");
  if (!r.holders.measured) out.push("holders");
  if (!r.age.measured) out.push("age");
  return out;
}

/**
 * Rows that are IN_USE before any reading is consulted, and why.
 *
 * The main checkout is never a candidate for removal, and a lock is somebody
 * having already said so in writing. One binding rather than two, because
 * both the verdict and the evidence column ask this and a second copy would
 * be a decider no mutation of the first can reach.
 *
 * It is also the reason the summary can carry an unmeasured READING with no
 * unmeasured VERDICT: a locked worktree whose directory is unreadable is
 * still IN_USE, and the counts would otherwise look like they disagree.
 */
export function decidedWithoutReadings(record: WorktreeRecord): string | null {
  if (record.isMain) return "main checkout";
  if (record.locked) return `locked${record.lockReason ? `: ${record.lockReason}` : ""}`;
  return null;
}

/**
 * The only place a verdict is decided.
 *
 * ABANDONED requires all four readings to have been TAKEN and all four to
 * point the same way. Anything unmeasured is UNMEASURED, never ABANDONED,
 * and that is the property the whole file is for — `git status` in a deleted
 * directory prints exactly what a pristine tree prints.
 */
export function verdictFor(record: WorktreeRecord, r: Readings): Verdict {
  if (decidedWithoutReadings(record) !== null) return "IN_USE";
  if (unmeasuredReadings(r).length > 0) return "UNMEASURED";
  // One narrowing cast of the whole object rather than four checks the
  // compiler would accept: a second `if (!r.merge.measured) ...` here would
  // be a second decider for a question `unmeasuredReadings` already answers,
  // and two deciders that agree are one that no test can mutate.
  const t = r as {
    merge: { value: { state: MergeState } };
    clean: { value: { clean: boolean } };
    holders: { value: Holder[] };
    age: { value: AgeValue };
  };
  const abandonedWard =
    (t.merge.value.state === "MERGED" || t.merge.value.state === "ON_MAIN") &&
    t.clean.value.clean === true &&
    t.holders.value.length === 0 &&
    t.age.value.stale === true;
  return abandonedWard ? "ABANDONED" : "IN_USE";
}

/**
 * Why a row is not ABANDONED, in the words of the readings themselves.
 *
 * An UNMEASURED row reports what it could not read AND what it did read, so
 * a reader can see that a worktree whose PR lookup failed is also one a
 * process is holding. A verdict is a summary; the evidence is the output.
 */
export function evidenceFor(record: WorktreeRecord, r: Readings): string[] {
  const why: string[] = [];
  const settled = decidedWithoutReadings(record);
  if (settled !== null) why.push(settled);
  if (record.prunable) why.push(`git calls it prunable: ${record.prunableReason || "no reason given"}`);
  if (!r.merge.measured) why.push(`merge UNMEASURED (${r.merge.why})`);
  else if (r.merge.value.state !== "MERGED" && r.merge.value.state !== "ON_MAIN") {
    why.push(`merge: ${r.merge.value.state}`);
  }
  if (!r.clean.measured) why.push(`clean UNMEASURED (${r.clean.why})`);
  else if (!r.clean.value.clean) {
    const { entries, ignoredHeld } = r.clean.value;
    if (entries > 0 || !ignoredHeld?.length) why.push(`${entries} uncommitted change(s)`);
    if (ignoredHeld?.length) {
      const more = ignoredHeld.length > 3 ? ` (+${ignoredHeld.length - 3} more)` : "";
      why.push(`ignored files held: ${ignoredHeld.slice(0, 3).join(", ")}${more}`);
    }
  }
  if (!r.holders.measured) why.push(`holders UNMEASURED (${r.holders.why})`);
  else if (r.holders.value.length > 0) {
    const names = [...new Set(r.holders.value.map(h => `${h.command}[${h.pid}]`))].slice(0, 4);
    why.push(`held by ${names.join(", ")}`);
  }
  if (!r.age.measured) why.push(`age UNMEASURED (${r.age.why})`);
  else if (!r.age.value.stale) why.push("modified inside the declared age");
  return why;
}

/* ------------------------------------------------------------------ *
 * Census
 * ------------------------------------------------------------------ */

export interface CensusRow {
  path: string;
  branch: string | null;
  head: string | null;
  verdict: Verdict;
  readings: {
    merge: Measured<{ state: MergeState; pr: number | null }>;
    clean: Measured<CleanReading>;
    holders: Measured<{ count: number; by: string[] }>;
    age: Measured<{ newestMtimeMs: number; ageMs: number; stale: boolean }>;
  };
  unmeasured: string[];
  evidence: string[];
}

export interface CensusResult {
  repo: string;
  takenAt: string;
  olderThanMs: number;
  /** Present always, so "nobody warned me" and "there was nothing to warn about" differ. */
  warnings: string[];
  counts: {
    total: number;
    abandoned: number;
    inUse: number;
    unmeasured: number;
    /**
     * Rows with an unmeasured reading that are IN_USE anyway because the main
     * checkout and a locked worktree are settled before readings are
     * consulted. Reported so `unmeasuredByReading` summing above
     * `counts.unmeasured` is an explained difference rather than a puzzle.
     */
    unmeasuredButSettled: number;
  };
  /** How many rows each reading could not be taken for. */
  unmeasuredByReading: Record<string, number>;
  rows: CensusRow[];
}

/**
 * `git worktree prune` is a hazard here and the census is where to say so.
 *
 * prune drops `.git/worktrees/<name>` for ANY registered worktree whose
 * directory is already gone — not only the one the person running it was
 * thinking about. It deletes no branch and no commit, so the blast radius is
 * bookkeeping, but a session whose directory was removed out from under it
 * loses the registration that makes `git worktree repair` possible.
 */
export function pruneWarnings(records: WorktreeRecord[]): string[] {
  const gone = records.filter(r => r.prunable);
  if (gone.length === 0) return [];
  return [
    `${gone.length} registered worktree(s) have no directory on disk. ` +
      `\`git worktree prune\` would drop the bookkeeping for ALL of them, not just yours: ` +
      gone.map(r => r.path).join(", "),
  ];
}

export interface CensusOptions {
  repo: string;
  olderThanMs: number;
  maxEntries: number;
  nowMs: number;
  pulls: Measured<PullRequest[]>;
  lsof: Measured<string>;
  /**
   * A shorter age for rows that are merged or on main (#3407, amends #2022 with
   * Jason's yes of 2026-12-02): such a row is ABANDONED once it is clean,
   * unheld and `ms` old, instead of `olderThanMs`, and, for a merged PR, `ms`
   * after `merged_at`. `liveDirs` are the working directories of live
   * `claude agents`; a worktree that one of them is, or is inside, keeps the long age
   * (`liveIn`: the session's directory is the worktree or below it).
   * Absent: no row gets the short age.
   */
  grace?: { ms: number; liveDirs: string[]; liveNames?: string[] };
}

const MERGED_CLASS = new Set<string>(["MERGED", "ON_MAIN"]);
const LANDING_CANDIDATES = new Set<string>(["DETACHED", "NO_PR", "MERGED_BUT_MOVED", "CLOSED"]);

/** True when a live agent's directory is this worktree or inside it. */
export function liveIn(dir: string, liveDirs: readonly string[], liveNames: readonly string[] = []): boolean {
  // `cwd` in `claude agents` is the LAUNCH directory, so a session that works in
  // a worktree through `git -C` or EnterWorktree is only found by its name: a
  // worker is named for its worktree (`rg-w103`).
  const base = dir.slice(dir.lastIndexOf("/") + 1);
  if (liveNames.includes(base)) return true;
  return liveDirs.some(d => d === dir || d.startsWith(dir.endsWith("/") ? dir : `${dir}/`));
}

/** Resolve a path through symlinks, or keep it: /tmp is /private/tmp here. */
function canonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function census(records: WorktreeRecord[], opts: CensusOptions): CensusResult {
  const index = opts.pulls.measured ? indexPullRequests(opts.pulls.value) : null;
  const indexWhy = opts.pulls.measured ? "" : opts.pulls.why;

  const canonicalOf = new Map<string, string>();
  for (const r of records) canonicalOf.set(r.path, canonical(r.path));
  const held = opts.lsof.measured
    ? holdersByRoot(opts.lsof.value, [...new Set(canonicalOf.values())])
    : new Map<string, Holder[]>();

  const rows: CensusRow[] = [];
  const counts = {
    total: records.length,
    abandoned: 0,
    inUse: 0,
    unmeasured: 0,
    unmeasuredButSettled: 0,
  };
  const unmeasuredByReading: Record<string, number> = { merge: 0, clean: 0, holders: 0, age: 0 };

  for (const record of records) {
    const dir = canonicalOf.get(record.path) as string;
    let merge = mergeReading(record, index, indexWhy);
    if (merge.measured && LANDING_CANDIDATES.has(merge.value.state) && record.head) {
      const landed = landedOnMain(record.path, record.head);
      // A branch that changed nothing is a fresh worktree, not a finished one:
      // its content "landing" is vacuous, and the branch is the only trace of
      // somebody's plan. Only a branchless (DETACHED) head may land with
      // zero changed paths.
      const changed = landed.ok && (landed.paths > 0 || record.branch === null);
      if (landed.ok && landed.landed && changed) merge = took({ state: "ON_MAIN" as MergeState, pr: merge.value.pr });
    }
    const clean = cleanReading(record.path);
    const holders: Measured<Holder[]> = opts.lsof.measured
      ? took(held.get(dir) ?? [])
      : couldNotRead(opts.lsof.why);
    let ageMs = opts.olderThanMs;
    if (opts.grace && merge.measured && MERGED_CLASS.has(merge.value.state) && !liveIn(dir, opts.grace.liveDirs, opts.grace.liveNames)) {
      const graceMs = Math.min(opts.grace.ms, opts.olderThanMs);
      const mergedAt = index?.get(record.branch ?? "")?.merged?.mergedAt;
      const mergedAtMs = mergedAt ? Date.parse(mergedAt) : NaN;
      const sinceMerge = merge.value.state === "MERGED" && !Number.isNaN(mergedAtMs)
        ? opts.nowMs - mergedAtMs
        : Infinity;
      if (sinceMerge >= graceMs) ageMs = graceMs;
    }
    const age = ageReading(record.path, opts.nowMs, ageMs, opts.maxEntries);
    const readings: Readings = { merge, clean, holders, age };

    const verdict = verdictFor(record, readings);
    const unmeasured = unmeasuredReadings(readings);
    for (const name of unmeasured) unmeasuredByReading[name] += 1;
    if (unmeasured.length > 0 && verdict !== "UNMEASURED") counts.unmeasuredButSettled += 1;
    if (verdict === "ABANDONED") counts.abandoned += 1;
    else if (verdict === "UNMEASURED") counts.unmeasured += 1;
    else counts.inUse += 1;

    rows.push({
      path: record.path,
      branch: record.branch,
      head: record.head,
      verdict,
      readings: {
        merge,
        clean,
        holders: holders.measured
          ? took({
              count: holders.value.length,
              by: [...new Set(holders.value.map(h => `${h.command}[${h.pid}]`))],
            })
          : couldNotRead(holders.why),
        age: age.measured
          ? took({
              newestMtimeMs: age.value.newestMtimeMs,
              ageMs: opts.nowMs - age.value.newestMtimeMs,
              stale: age.value.stale,
            })
          : couldNotRead(age.why),
      },
      unmeasured,
      evidence: evidenceFor(record, readings),
    });
  }

  return {
    repo: opts.repo,
    takenAt: new Date(opts.nowMs).toISOString(),
    olderThanMs: opts.olderThanMs,
    warnings: pruneWarnings(records),
    counts,
    unmeasuredByReading,
    rows,
  };
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

export function humanAge(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "?";
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

export function renderTable(result: CensusResult): string {
  const header = ["VERDICT", "MERGE", "TREE", "HELD", "AGE", "WORKTREE", "EVIDENCE"];
  const body = result.rows.map(row => [
    row.verdict,
    row.readings.merge.measured ? row.readings.merge.value.state : "UNMEASURED",
    row.readings.clean.measured ? (row.readings.clean.value.clean ? "clean" : "dirty") : "UNMEASURED",
    row.readings.holders.measured ? String(row.readings.holders.value.count) : "UNMEASURED",
    row.readings.age.measured ? humanAge(row.readings.age.value.ageMs) : "UNMEASURED",
    row.path,
    row.evidence.join("; "),
  ]);
  const widths = header.map((h, i) =>
    Math.max(h.length, ...body.map(r => r[i].length).concat(0)),
  );
  // The last column is free-form, so it is not padded.
  const line = (cells: string[]) =>
    cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]))).join("  ").trimEnd();

  const lines = [line(header), ...body.map(line), ""];
  for (const w of result.warnings) lines.push(`WARNING: ${w}`);
  if (result.warnings.length === 0) lines.push("WARNING: none — every registered worktree has a directory on disk.");
  lines.push("");
  lines.push(
    `${result.counts.total} worktrees: ${result.counts.abandoned} ABANDONED, ` +
      `${result.counts.inUse} IN_USE, ${result.counts.unmeasured} UNMEASURED ` +
      `(declared age ${humanAge(result.olderThanMs)}, taken ${result.takenAt})`,
  );
  lines.push(
    "unmeasured readings: " +
      Object.entries(result.unmeasuredByReading)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ") +
      ` (${result.counts.unmeasuredButSettled} of them on rows settled as IN_USE ` +
      `before readings — the main checkout and locked worktrees)`,
  );
  lines.push("This tool removes nothing. UNMEASURED is not ABANDONED; neither is a licence to delete.");
  return lines.join("\n");
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

export interface Args {
  repo: string;
  olderThanMs: number;
  maxEntries: number;
  json: boolean;
  out: string | null;
  gh: boolean;
  ghRepo: string | null;
}

const DURATION = /^([0-9]+)(m|h|d)$/;

export function parseDuration(text: string): number {
  const m = DURATION.exec(text);
  if (!m) {
    throw new CensusRefused(
      `--older-than ${text} is not a duration — use <n>m, <n>h or <n>d, e.g. 7d`,
    );
  }
  const n = Number(m[1]);
  const unit = { m: 60000, h: 3600000, d: 86400000 }[m[2] as "m" | "h" | "d"];
  return n * unit;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    repo: process.cwd(),
    olderThanMs: parseDuration("7d"),
    maxEntries: 20000,
    json: false,
    out: null,
    gh: true,
    ghRepo: null,
  };
  const need = (i: number, flag: string): string => {
    if (i + 1 >= argv.length) throw new CensusRefused(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") args.repo = need(i++, a);
    else if (a === "--older-than") args.olderThanMs = parseDuration(need(i++, a));
    else if (a === "--max-entries") {
      const v = Number(need(i++, a));
      if (!Number.isInteger(v) || v < 1) throw new CensusRefused(`--max-entries needs a positive integer`);
      args.maxEntries = v;
    } else if (a === "--json") args.json = true;
    else if (a === "--out") args.out = need(i++, a);
    else if (a === "--no-gh") args.gh = false;
    else if (a === "--gh-repo") args.ghRepo = need(i++, a);
    else throw new CensusRefused(`unknown argument: ${a}`);
  }
  return args;
}

/** `git worktree list --porcelain`, or a refusal naming why it could not run. */
export function readWorktreeList(repo: string): string {
  try {
    return censusGit(["-C", repo, "worktree", "list", "--porcelain"], 64 * 1024 * 1024);
  } catch (e) {
    const msg = String((e as Error).message || "").split("\n").slice(0, 2).join(" ").trim();
    throw new CensusRefused(`cannot list worktrees in ${repo}: ${msg}`);
  }
}

/**
 * What `readPullRequests` may be told, and what it reports back.
 *
 * `sinceMs` is how far back the CLOSED list must reach: the creation time of
 * the oldest linked worktree (`oldestWorktreeMs`). Absent means "to the end of
 * the list". `tally.calls` is incremented once per `gh` call, so a caller can
 * print what the read cost (#3588).
 */
export interface PullReadOptions {
  sinceMs?: number;
  tally?: { calls: number };
  /**
   * Read only this one head branch, `pulls?head=<owner>:<branch>&state=all`
   * (#4100): the pull requests of one worktree's branch, in every state, with
   * no look back through the repository's closed list. `sinceMs` is ignored.
   */
  head?: { owner: string; branch: string };
}

/** The page size of every pulls read: GitHub's maximum. */
const PULLS_PER_PAGE = 100;

/** `jq` for one page: a header `[rows on the page, last updated_at]`, then one row per same-repository PR. */
const PULLS_PAGE_JQ =
  "([length, (last | .updated_at)] | @json), (.[] | " +
  "select(.head.repo != null and .head.repo.full_name == .base.repo.full_name)" +
  " | [.number, .head.ref, .head.sha, .state, .merged_at] | @json)";

/**
 * The pull requests a verdict can use: every open one, plus those closed since
 * the oldest linked worktree was created (#3588).
 *
 * Not `state=all` (#3588): that read every pull request the repository ever
 * had, 20 pages on rungate, on every SessionStart. The open list is read to its
 * end; the closed list is asked `sort=updated&direction=desc` and stops at the
 * first page whose last row was updated before `sinceMs`. A pull request merged
 * or closed since a worktree was cut was updated at or after that time, so the
 * pull requests the stop skips were settled before the oldest worktree was
 * cut. A worktree cut later on such a PR's branch reads NO_PR, not MERGED.
 *
 * **What a miss costs.** A pull request this read does not return makes its
 * branch read NO_PR, and NO_PR is never ABANDONED through the merge reading
 * (`verdictFor`; the content check `landedOnMain` is independent of this
 * list). A miss never removes a worktree through the merge reading. It can
 * still shorten the wait: a NO_PR row whose content `landedOnMain` finds on
 * main becomes ON_MAIN, which has no merged-at, so it takes the short grace
 * (`graceMs`) from file age alone, up to the PR's own grace earlier. Every
 * other reading (clean, unheld, age, content on main) must still agree.
 *
 * Not `gh pr list --limit 2000` (#3407): that is one GraphQL query, so it is
 * rate-limited, and it silently stops at its limit while the repository passes
 * 1,800 pull requests. This is REST, one call per page, paged by hand so
 * `tally` counts exactly what was spent (`gh api --paginate` hides the count).
 *
 * Still one logical read and not one per worktree. The failure reason is the
 * first line of `gh`'s own stderr, so a log says why the read failed.
 */
export function readPullRequests(
  repoFlag: string | null,
  cwd?: string,
  opts: PullReadOptions = {},
): Measured<PullRequest[]> {
  const base = `repos/${repoFlag ?? "{owner}/{repo}"}/pulls`;
  const pulls: PullRequest[] = [];
  const lists = opts.head ? (["branch"] as const) : (["open", "closed"] as const);
  for (const list of lists) {
    const query = opts.head
      ? `state=all&head=${encodeURIComponent(`${opts.head.owner}:${opts.head.branch}`)}&sort=updated&direction=desc&per_page=${PULLS_PER_PAGE}`
      : list === "open"
        ? `state=open&per_page=${PULLS_PER_PAGE}`
        : `state=closed&sort=updated&direction=desc&per_page=${PULLS_PER_PAGE}`;
    for (let page = 1; ; page++) {
      const endpoint = `${base}?${query}&page=${page}`;
      let out: string;
      if (opts.tally) opts.tally.calls += 1;
      try {
        out = execFileSync("gh", ["api", endpoint, "--jq", PULLS_PAGE_JQ], {
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
          maxBuffer: 256 * 1024 * 1024,
          // The `{owner}/{repo}` placeholder resolves from gh's directory, so a
          // census of another checkout must read that checkout's repository.
          cwd,
        });
      } catch (e) {
        const err = e as { stderr?: string; message?: string };
        const msg = String(err.stderr || err.message || "").split("\n").find(l => l.trim() !== "") ?? "no output";
        return couldNotRead(`gh api ${endpoint} failed: ${msg.trim()}`);
      }
      const lines = out.split("\n").filter(l => l.trim() !== "");
      // The jq always prints a header, so nothing at all is gh failing quietly:
      // a measured empty list here would be a lie that the sweep then caches.
      if (lines.length === 0) return couldNotRead(`gh api ${endpoint} printed nothing`);
      let header: unknown;
      try {
        header = JSON.parse(lines[0]);
      } catch {
        return couldNotRead(`gh api returned a line that is not JSON: ${lines[0].slice(0, 60)}`);
      }
      if (!Array.isArray(header) || typeof header[0] !== "number") {
        return couldNotRead(`gh api returned a page header of an unexpected shape: ${lines[0].slice(0, 60)}`);
      }
      for (const line of lines.slice(1)) {
        let row: unknown;
        try {
          row = JSON.parse(line);
        } catch {
          return couldNotRead(`gh api returned a line that is not JSON: ${line.slice(0, 60)}`);
        }
        if (!Array.isArray(row) || typeof row[0] !== "number" || typeof row[1] !== "string") {
          return couldNotRead(`gh api returned a pull request row of an unexpected shape: ${line.slice(0, 60)}`);
        }
        const [number, headRefName, headRefOid, state, mergedAt] = row as [number, string, string, string, string | null];
        pulls.push({
          number,
          headRefName,
          headRefOid,
          state: mergedAt ? "MERGED" : state === "open" ? "OPEN" : "CLOSED",
          mergedAt: mergedAt ?? null,
        });
      }
      if (header[0] < PULLS_PER_PAGE) break; // a short page is the last one
      if (list === "closed" && opts.sinceMs !== undefined) {
        // Sorted newest-updated first: the page's last row is its oldest. An
        // unparseable time keeps reading; stopping early is the unsafe direction.
        const last = typeof header[1] === "string" ? Date.parse(header[1]) : NaN;
        if (!Number.isNaN(last) && last < opts.sinceMs) break;
      }
    }
  }
  // Same-repository branches only (the jq above). Each list is newest-updated
  // first and `indexPullRequests` keeps the last row per state, so the list is
  // reversed to make that the most recently updated.
  return took(pulls.reverse());
}

/**
 * How far back the closed read must reach: the earliest creation time of any
 * linked worktree, or `nowMs` when there is none to look back for (open pull
 * requests only), or `null` when a creation time cannot be had on this file
 * system, which means "read the closed list to its end" (#3588).
 *
 * The creation time is the birth time of the worktree's `.git` file, which
 * `git worktree add` writes. A worktree whose directory is gone is skipped:
 * its clean and age readings cannot be taken, so it is UNMEASURED whatever the
 * pull requests say. The main checkout is skipped: it is never a candidate. So
 * is a detached one: DETACHED never consults the pull request list.
 */
export function oldestWorktreeMs(records: readonly WorktreeRecord[], nowMs: number): number | null {
  let oldest = nowMs;
  for (const rec of records) {
    if (rec.isMain || rec.branch === null) continue;
    let born: number;
    try {
      born = lstatSync(join(rec.path, ".git")).birthtimeMs;
    } catch {
      continue;
    }
    if (!(born > 0)) return null;
    if (born < oldest) oldest = born;
  }
  return oldest;
}

export function main(argv: string[]): number {
  const args = parseArgs(argv);
  const records = parseWorktreeList(readWorktreeList(args.repo));
  const result = census(records, {
    repo: args.repo,
    olderThanMs: args.olderThanMs,
    maxEntries: args.maxEntries,
    nowMs: Date.now(),
    pulls: args.gh
      ? readPullRequests(args.ghRepo, args.repo, { sinceMs: oldestWorktreeMs(records, Date.now()) ?? undefined })
      : couldNotRead<PullRequest[]>("--no-gh was passed, so no pull request was consulted"),
    lsof: readLsof(),
  });
  const rendered = args.json ? JSON.stringify(result, null, 2) : renderTable(result);
  if (args.out) {
    try {
      writeFileSync(args.out, JSON.stringify(result, null, 2));
    } catch (e) {
      throw new CensusRefused(`cannot write ${args.out}: ${String((e as Error).message).split("\n")[0]}`);
    }
  }
  process.stdout.write(rendered + "\n");
  return result.counts.total;
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    if (e instanceof CensusRefused) {
      process.stderr.write(`worktree-census: ${e.message}\n`);
      process.exit(REFUSE_EXIT);
    }
    throw e;
  }
}
