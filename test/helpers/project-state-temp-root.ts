/**
 * A throwaway repo root that `scripts/update-project-state.ts` can be run
 * against (#1135).
 *
 * The script resolves its own root as `join(import.meta.dir, "..")`, with no
 * root parameter and no env override, so the only seam it offers is WHERE THE
 * COPY OF THE SCRIPT SITS. Put it in `<tmp>/scripts/` and every path it
 * derives — `project-state.json`, `PROJECT-STATE.md`, `specs/` — lands under
 * `<tmp>` instead of the checkout.
 *
 * This is the seam `test/project-state-shape.test.ts` already drives; it is
 * named here so the suite that was writing the real records can use it too.
 *
 * `lib` and `node_modules` are symlinked rather than copied: the script
 * imports `../lib/project-state-shape` and `../lib/local-calendar-day`, and
 * copying either would mean the test exercised a stale duplicate.
 */

import { spawnSync } from "child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const REPO = join(import.meta.dir, "..", "..");

export interface ProjectStateTempRoot {
  /** The fake repo root. `project-state.json` and `PROJECT-STATE.md` go here. */
  root: string;
  /** Absolute path to the copied script, for `spawnSync`/`execSync`. */
  script: string;
  /** `<root>/specs` — empty, so SC promotion is whatever the test puts in it. */
  specs: string;
  /** Delete the whole tree. Safe to call twice. */
  cleanup(): void;
}

export function makeProjectStateTempRoot(prefix = "ps-root-"): ProjectStateTempRoot {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "specs"));
  symlinkSync(join(REPO, "lib"), join(root, "lib"));
  symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"));
  cpSync(join(REPO, "scripts", "update-project-state.ts"), join(root, "scripts", "update-project-state.ts"));
  return {
    root,
    script: join(root, "scripts", "update-project-state.ts"),
    specs: join(root, "specs"),
    // `rmSync` on the root removes the symlinks themselves, not their
    // targets — `recursive` does not follow a symlinked directory.
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * #2801: a temp root that is a git repository, for the writer's stamp, which
 * reads the record committed at HEAD and `origin/main`. There is no remote:
 * `origin/main` is a ref the test sets by hand, so what the stamp must equal
 * is a value the test chose, not one it read back from the script.
 */
export interface TempRootGit {
  /** Run git in the root, no shell; throws on a non-zero exit, with its output. */
  git(...args: string[]): string;
  /** Commit everything in the root and return the new HEAD. */
  commit(message: string): string;
  /** Point `refs/remotes/origin/main` at a commit. */
  setOriginMain(sha: string): void;
}

export function gitInitTempRoot(root: string): TempRootGit {
  const git = (...args: string[]): string => {
    // `core.hooksPath=/dev/null` and no signing: a user's global config must not reach a scratch repo.
    // A git hook's GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE would point `-C root` at the outer repository.
    const env = { ...process.env };
    for (const k of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[k];
    const r = spawnSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      encoding: "utf-8",
      env,
    });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} exited ${r.status}: ${r.stdout}${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  return {
    git,
    commit(message) {
      git("add", "-A");
      git("commit", "-q", "-m", message);
      return git("rev-parse", "HEAD");
    },
    setOriginMain(sha) {
      git("update-ref", "refs/remotes/origin/main", sha);
    },
  };
}
