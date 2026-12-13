/**
 * Is everything a worktree's HEAD changed already on main? (#3407)
 *
 * The census's merge reading asks GitHub whether the branch has a merged pull
 * request at the exact commit the worktree holds. That leaves rows it can
 * never read as finished: a DETACHED worktree has no branch to ask about, a
 * branch whose PR was never opened reads NO_PR, and a branch that moved after
 * its PR merged reads MERGED_BUT_MOVED. On 2026-12-01, 40 rows stood in
 * those states and none could ever be ABANDONED.
 *
 * This is the positive reading for them: every path the worktree's HEAD
 * changed since it left main holds, on `origin/main`, exactly the
 * `<mode> <type> <oid>` triple HEAD holds (`lib/tree-entries.ts`) — at the tip,
 * or at a commit on main that touched the path since the fork (a squash
 * landed it there and a later commit edited it again). If main went back to
 * the fork point's content for that path after the match, that is a revert
 * and the path is not landed. Content identity, so it is true after a squash
 * merge, where ancestry is not. A path HEAD deleted must be absent on main
 * too. Anything unreadable is a refusal (`ok: false`), never `landed: true`.
 *
 * It lives in `lib/` because `scripts/worktree-census.ts` may not ask an
 * ancestry question (`test/worktree-census.test.ts`): the three-dot diff below
 * resolves the merge base inside git, and the script never says so.
 */
import { spawnSync } from "child_process";
import { gitIsolatedArgs, gitIsolatedEnv, withoutAmbientGitOverrides } from "./git-isolation";
import { entryOf, treeEntries } from "./tree-entries";

export type LandedReading =
  | { ok: true; landed: boolean; base: string; paths: number; differing: string[] }
  | { ok: false; why: string };

function git(args: readonly string[], remote = false): { out: string; err: string; status: number | null } {
  const r = spawnSync("git", gitIsolatedArgs(args), {
    encoding: "utf-8",
    // a call that reaches the remote keeps the global and system config (its credential helper) the isolated env drops, minus ambient GIT_*; never a prompt
    env: remote ? { ...withoutAmbientGitOverrides(), GIT_TERMINAL_PROMPT: "0" } : gitIsolatedEnv(),
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { out: r.stdout ?? "", err: (r.stderr ?? "").trim().split("\n")[0], status: r.error ? null : r.status };
}

/** The remote default branch as this checkout knows it: `origin/HEAD`, else `origin/main`. */
export function mainRef(dir: string): string | null {
  for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main"]) {
    const r = git(["-C", dir, "rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    if (r.status === 0 && r.out.trim()) return r.out.trim();
  }
  return null;
}

/** How many differing paths a reading names, so a report stays short. */
const NAMED = 5;

/** How many commits on main that touched one path are searched for HEAD's content. */
const HISTORY_DEPTH = 50;

/** `<mode> <type> <oid>` at one path of one commit, "ABSENT" if it holds none, null if unreadable. */
function entryAt(dir: string, commit: string, path: string): string | null {
  const r = git(["-C", dir, "ls-tree", "-z", commit, "--", path]);
  if (r.status !== 0) return null;
  const record = r.out.split("\0").find(Boolean);
  const tab = record ? record.indexOf("\t") : -1;
  return record && tab !== -1 ? record.slice(0, tab) : "ABSENT";
}

/**
 * Did main ever hold, at `path`, exactly the entry HEAD holds?
 *
 * A squash merge lands HEAD's content at one commit, and a later commit may
 * edit the same path; comparing against the tip alone then reads the row as
 * not landed for good (review rounds 2-6 of #3420). So the commits on main
 * since the fork that touched the path are searched, newest first, for one
 * whose entry matches. An absent path matches an absent entry, as at the tip.
 */
function heldOnMainSince(dir: string, fork: string, base: string, path: string, wanted: string, tip: string): boolean {
  // Main back at the content the fork point held, at the tip or at any commit
  // newer than the match, is a REVERT of the change (possibly edited again
  // after), not an edit on top of it: the work is not on main, so not landed.
  const original = entryAt(dir, fork, path);
  if (original === tip) return false;
  const log = git(["-C", dir, "log", "--format=%H", "--no-renames", `-n${HISTORY_DEPTH}`, `${fork}..${base}`, "--", path]);
  if (log.status !== 0) return false;
  for (const commit of log.out.split("\n").filter(Boolean)) {
    const here = entryAt(dir, commit, path);
    if (here === wanted) return true;
    if (here === original || here === null) return false;
  }
  return false;
}

export function landedOnMain(dir: string, head: string): LandedReading {
  const base = mainRef(dir);
  if (!base) return { ok: false, why: "no origin/HEAD or origin/main to compare against" };
  const diff = git(["-C", dir, "diff", "--name-only", "--no-renames", "-z", `${base}...${head}`]);
  if (diff.status !== 0) {
    return { ok: false, why: `git diff against main failed: ${diff.err || "no output"}` };
  }
  const paths = diff.out.split("\0").filter(Boolean);
  if (paths.length === 0) {
    // Nothing changed against the merge base: landed only if HEAD IS on main.
    // An empty (or add-then-delete) commit off main is on no ref after its
    // worktree goes, and "no paths differ" would otherwise call it landed.
    const onMain = git(["-C", dir, "merge-base", "--is-ancestor", head, base]);
    if (onMain.status !== 0 && onMain.status !== 1) {
      return { ok: false, why: `ancestry of HEAD against main could not be read: ${onMain.err || "no output"}` };
    }
    return { ok: true, landed: onMain.status === 0, base, paths: 0, differing: [] };
  }
  let mine: Map<string, string>;
  let theirs: Map<string, string>;
  try {
    mine = treeEntries(dir, head);
    theirs = treeEntries(dir, base);
  } catch (e) {
    return { ok: false, why: `tree read failed: ${String((e as Error).message).split("\n")[0]}` };
  }
  const forkPoint = git(["-C", dir, "merge-base", base, head]);
  const fork = forkPoint.status === 0 ? forkPoint.out.trim() : "";
  const differing = paths.filter(p => {
    if (entryOf(mine, p) === entryOf(theirs, p)) return false;
    return !(fork && heldOnMainSince(dir, fork, base, p, entryOf(mine, p), entryOf(theirs, p)));
  });
  return { ok: true, landed: differing.length === 0, base, paths: paths.length, differing: differing.slice(0, NAMED) };
}

/**
 * Is the first-parent chain from `top` down to `bottom` clean merges of the base only?
 *
 * True when all three hold: (1) every commit in `bottom..top` along the
 * first-parent chain is a two-parent merge and the chain runs down to
 * `bottom`; (2) the second parent of every one is on `origin/<base>`
 * (`mainRef`); (3) each merge's tree is exactly the tree
 * `git merge-tree --write-tree <first> <second>` produces, so a conflict
 * resolution, `-s ours` or `-X ours` leaves a different tree and reads false.
 * Anything else, an unreadable ref or a failed git call is false.
 */
function cleanMergeChain(dir: string, top: string, bottom: string, readRemote = false): boolean {
  const base = mainRef(dir);
  if (!base) return false;
  // The remote main's tip, read at most once and only when a merged-in side is
  // not on the local base (#4519). undefined: not read yet; null: unreadable.
  let remoteMain: string | null | undefined;
  const remoteMainOid = (): string | null => {
    if (remoteMain !== undefined) return remoteMain;
    remoteMain = null;
    const ls = git(["-C", dir, "ls-remote", "origin", "HEAD"], true);
    // the line whose ref is exactly HEAD: `ls-remote HEAD` also matches any ref ending in /HEAD
    const line = ls.status === 0 ? ls.out.split("\n").find(l => l.split(/\s+/)[1] === "HEAD") : undefined;
    const oid = line?.split(/\s+/)[0];
    if (!oid || !/^[0-9a-f]{40,64}$/.test(oid)) return remoteMain;
    if (!objectHeld(dir, oid) && !fetchObject(dir, oid)) return remoteMain;
    remoteMain = oid;
    return remoteMain;
  };
  // Is `side` on a commit the remote main reached? Objects only, no ref written.
  const onRemoteMain = (side: string): boolean => {
    if (!readRemote) return false;
    // `side` is a parent of a commit already fetched, so it is held; a miss is unreadable.
    if (!objectHeld(dir, side)) return false;
    const tip = remoteMainOid();
    if (!tip) return false;
    return git(["-C", dir, "merge-base", "--is-ancestor", side, tip]).status === 0;
  };
  const chainLog = git(["-C", dir, "log", "--first-parent", "--format=%H %P", `${bottom}..${top}`]);
  if (chainLog.status !== 0) return false;
  const chain = chainLog.out.split("\n").filter(Boolean).map(line => line.trim().split(" "));
  if (chain.length === 0) return false;
  for (let i = 0; i < chain.length; i++) {
    const [hash, first, second, ...rest] = chain[i];
    if (!first || !second || rest.length > 0) return false; // not a two-parent merge
    const below = i + 1 < chain.length ? chain[i + 1][0] : bottom;
    if (first !== below) return false; // the chain does not run down to `bottom`
    const extra = git(["-C", dir, "log", "-1", "--format=%H", `${base}..${second}`]);
    if (extra.status !== 0 || (extra.out.trim() !== "" && !onRemoteMain(second))) return false;
    const merged = git(["-C", dir, "merge-tree", "--write-tree", first, second]);
    const actual = git(["-C", dir, "rev-parse", `${hash}^{tree}`]);
    if (merged.status !== 0 || actual.status !== 0) return false;
    const expected = merged.out.split("\n")[0].trim();
    if (!expected || expected !== actual.out.trim()) return false;
  }
  return true;
}

/**
 * Did HEAD leave the merged PR head only through clean merges of the base? (#4120)
 *
 * The chain from `head` down to `mergedOid` is clean merges of the base only
 * (`cleanMergeChain`); anything else leaves the row MERGED_BUT_MOVED.
 *
 * It lives here because `scripts/worktree-census.ts` may not ask an ancestry
 * question (`test/worktree-census.test.ts`), and the chain is a range.
 */
export function movedOnlyByCleanMerges(dir: string, head: string, mergedOid: string): boolean {
  return cleanMergeChain(dir, head, mergedOid);
}

/**
 * Did the merged PR head move past HEAD only through clean merges of the base? (#4236)
 *
 * The reverse of `movedOnlyByCleanMerges`: GitHub's update-branch adds a merge
 * of main to the branch, the pull request merges at that head, and the
 * worktree never fetched it. True when the chain from `mergedOid` down to
 * `head` is clean merges of the base only, which also means every commit of
 * HEAD is on the merged head, so a local commit the merged head lacks reads
 * false. When `mergedOid` is not in the local object store that one commit is
 * fetched (`git fetch origin <oid>`); a failed fetch is false, so nothing
 * unreadable becomes removable.
 */
export function headBehindByCleanMerges(dir: string, head: string, mergedOid: string): boolean {
  if (!objectHeld(dir, mergedOid) && !fetchObject(dir, mergedOid)) return false;
  return cleanMergeChain(dir, mergedOid, head, true);
}

/** Is `oid` a commit in the local object store? */
function objectHeld(dir: string, oid: string): boolean {
  return git(["-C", dir, "cat-file", "-e", `${oid}^{commit}`]).status === 0;
}

/**
 * Fetch one commit by oid, objects only: no ref and no FETCH_HEAD is written.
 * True only when the commit is in the store afterwards.
 */
function fetchObject(dir: string, oid: string): boolean {
  if (!/^[0-9a-f]{40,64}$/.test(oid)) return false; // never an option, never a ref name
  const fetched = git(["-C", dir, "fetch", "-q", "--no-write-fetch-head", "origin", oid], true);
  return fetched.status === 0 && objectHeld(dir, oid);
}
