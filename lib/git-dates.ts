/**
 * Every path's most recent commit date, from ONE git subprocess (#323).
 *
 * A LEAF module (#508). The implementation and its history live below,
 * unchanged, moved out of `lib/conformity.ts` so a CLI can use it:
 * conformity imports `bun:test` at module scope, and
 * `scripts/extract-constraints.ts` runs outside a test runner. It is
 * re-exported from `lib/conformity.ts`, which is the name every existing
 * caller and SC-842 knows — one binding, two names, the same arrangement
 * `isHarnessItself` has with `lib/harness-identity.ts` (#380).
 *
 * The second caller is why this moved. `computeStaleness` in
 * `scripts/extract-constraints.ts` was still spawning one `git log` per
 * document — the exact code #323 replaced here, in a file #323 did not
 * touch — and HYGIENE-6 was timing out at 5001ms because of it.
 */
import { spawnSync } from "child_process";
import { existsSync } from "fs";
import { join } from "path";

function hasNoCommitYet(root: string): boolean {
  const opts = { timeout: 60_000 };
  const gitDir = spawnSync("git", ["-C", root, "rev-parse", "--git-dir"], opts);
  if (gitDir.error || gitDir.status !== 0) return false;
  // `--verify --quiet` exits 1 for an unborn branch AND for a branch ref that
  // cannot be read (a corrupt `refs/heads/<b>`). `symbolic-ref -q HEAD` exits 0
  // only when HEAD names a branch and the ref store is readable; a corrupt ref
  // makes it exit 128, so that repository still throws.
  const symbolic = spawnSync("git", ["-C", root, "symbolic-ref", "-q", "HEAD"], opts);
  if (symbolic.error || symbolic.status !== 0) return false;
  const head = spawnSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", "HEAD"], opts);
  return !head.error && head.status === 1;
}

export function lastCommitDates(root: string, pathspecs: string[]): Map<string, string> {
  const lastCommit = new Map<string, string>();
  // Not a git repository: nothing is tracked, so no path has a commit date.
  // That is a real answer, not a failure, and scaffolded projects hit it.
  if (!existsSync(join(root, ".git"))) return lastCommit;
  if (pathspecs.length === 0) return lastCommit;
  {
    const log = spawnSync(
      "git",
      // `-c` (#2455), the combined-diff flag every git has carried for years
      // (`--diff-merges=c` is its newer spelling, absent from older gits): a
      // merge lists the files it changed
      // relative to EVERY parent, which is exactly when `git log -1 -- <file>`
      // shows that merge. Plain `--name-only` lists nothing for a merge, so a
      // doc both sides changed was dated from an older commit. First-parent
      // diffs would over-list: a file the merge took unchanged from one side
      // is pruned by per-file history and must not take the merge's date.
      ["-C", root, "log", "--format=%H %ci", "-c", "--name-only", "--", ...pathspecs],
      { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 },
    );
    if (log.error) {
      throw new Error(`lastCommitDates: git log could not run in ${root}: ${log.error.message}`);
    }
    if (log.status !== 0) {
      // A repository with no commit yet: `git log` exits 128 because HEAD names
      // nothing. No path has a commit date, the same answer as no `.git` above
      // (#5293). Decided from git's exit codes, never from its stderr, which git
      // localises. Both must hold: it is a repository (`--git-dir` exits 0) and
      // HEAD resolves to no commit (`--verify --quiet` exits 1; any other status,
      // 128 included, is a broken repository). These run only after a failure, so
      // the happy path keeps its one subprocess (#323).
      if (hasNoCommitYet(root)) return lastCommit;
      throw new Error(
        `lastCommitDates: git log exited ${log.status} in ${root}: ` +
          `${log.stderr?.toString().trim() || "(no stderr)"}`,
      );
    }
    let currentDate = "";
    for (const line of log.stdout.toString().split("\n")) {
      const header = /^[0-9a-f]{7,40} (\d{4}-\d{2}-\d{2})/.exec(line);
      if (header) {
        currentDate = header[1];
        continue;
      }
      const path = line.trim();
      if (!path || !currentDate) continue;
      if (!lastCommit.has(path)) lastCommit.set(path, currentDate);
    }
  }
  return lastCommit;
}
