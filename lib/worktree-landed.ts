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
 * `<mode> <type> <oid>` triple HEAD holds (`lib/tree-entries.ts`). Content
 * identity, so it is true after a squash merge, where ancestry is not. A path
 * HEAD deleted must be absent on main too. Anything unreadable is a refusal
 * (`ok: false`), never `landed: true`.
 *
 * It lives in `lib/` because `scripts/worktree-census.ts` may not ask an
 * ancestry question (`test/worktree-census.test.ts`): the three-dot diff below
 * resolves the merge base inside git, and the script never says so.
 */
import { spawnSync } from "child_process";
import { gitIsolatedArgs, gitIsolatedEnv } from "./git-isolation";
import { entryOf, treeEntries } from "./tree-entries";

export type LandedReading =
  | { ok: true; landed: boolean; base: string; paths: number; differing: string[] }
  | { ok: false; why: string };

function git(args: readonly string[]): { out: string; err: string; status: number | null } {
  const r = spawnSync("git", gitIsolatedArgs(args), {
    encoding: "utf-8",
    env: gitIsolatedEnv(),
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

export function landedOnMain(dir: string, head: string): LandedReading {
  const base = mainRef(dir);
  if (!base) return { ok: false, why: "no origin/HEAD or origin/main to compare against" };
  const diff = git(["-C", dir, "diff", "--name-only", "--no-renames", "-z", `${base}...${head}`]);
  if (diff.status !== 0) {
    return { ok: false, why: `git diff against main failed: ${diff.err || "no output"}` };
  }
  const paths = diff.out.split("\0").filter(Boolean);
  if (paths.length === 0) return { ok: true, landed: true, base, paths: 0, differing: [] };
  let mine: Map<string, string>;
  let theirs: Map<string, string>;
  try {
    mine = treeEntries(dir, head);
    theirs = treeEntries(dir, base);
  } catch (e) {
    return { ok: false, why: `tree read failed: ${String((e as Error).message).split("\n")[0]}` };
  }
  const differing = paths.filter(p => entryOf(mine, p) !== entryOf(theirs, p));
  return { ok: true, landed: differing.length === 0, base, paths: paths.length, differing: differing.slice(0, NAMED) };
}
