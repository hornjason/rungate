/**
 * Covers SC-880 (HARNESS-STANDARD.md).
 *
 * #232 — cleanup will not remove work that exists only in a worktree. The
 * other two halves of #232 (every terminal status comes from a preserving
 * funnel; worktrees are recorded where every agent reply passes) read the ship
 * workflow's source and went with it (ADR-051); SC-878 and SC-879 are retired
 * in the harness standard.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { cleanupWorktrees, unpushedCommitCount, unpushedKeepReason } from "../lib/worktree-cleanup";

describe("#232 SC-880: cleanup will not remove work that exists only here", () => {
  function repo(): { root: string; remote: string; git: (...a: string[]) => string } {
    const base = mkdtempSync(join(tmpdir(), "rungate-232-"));
    const remote = join(base, "remote.git");
    const root = join(base, "work");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    execFileSync("git", ["clone", "-q", remote, root]);
    const git = (...a: string[]) => execFileSync("git", a, { cwd: root, encoding: "utf-8" });
    git("config", "user.email", "t@t.t");
    git("config", "user.name", "t");
    writeFileSync(join(root, "a.txt"), "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("push", "-q", "origin", "main");
    mkdirSync(join(root, ".claude", "worktrees"), { recursive: true });
    return { root, remote, git };
  }

  function worktree(r: ReturnType<typeof repo>, name: string, branch: string): string {
    const path = join(r.root, ".claude", "worktrees", name);
    r.git("worktree", "add", "-q", "-b", branch, path, "main");
    return path;
  }

  test("a branch merged into main AND on origin is removed", () => {
    // The control. Without it a guard that keeps everything passes every
    // other case in this block, and cleanup silently stops working — which
    // is how #68 accumulated 36 worktrees and 243 MB.
    const r = repo();
    const path = worktree(r, "done", "feat-done");
    writeFileSync(join(path, "b.txt"), "work\n");
    execFileSync("git", ["add", "-A"], { cwd: path });
    execFileSync("git", ["commit", "-q", "-m", "work"], { cwd: path });
    r.git("checkout", "-q", "main");
    r.git("merge", "-q", "--no-edit", "feat-done");
    r.git("push", "-q", "origin", "main");

    return cleanupWorktrees({ projectRoot: r.root }).then(out => {
      expect(out.removed).toEqual(["done"]);
    });
  });

  test("the measured case: merged locally but never pushed is KEPT", async () => {
    // The commits exist in exactly one place on earth. `git worktree remove
    // --force` is the command that ends them, and a SessionStart hook runs
    // this unattended.
    const r = repo();
    const path = worktree(r, "local", "feat-local");
    writeFileSync(join(path, "b.txt"), "work\n");
    execFileSync("git", ["add", "-A"], { cwd: path });
    execFileSync("git", ["commit", "-q", "-m", "work"], { cwd: path });
    r.git("checkout", "-q", "main");
    r.git("merge", "-q", "--no-edit", "feat-local");
    // Deliberately NOT pushed.

    const out = await cleanupWorktrees({ projectRoot: r.root });
    expect(out.removed, "work that exists only in this clone was deleted").toEqual([]);
    expect(out.kept.join(" ")).toContain("not on origin");
  });

  test("a preserved branch — the #228 output — is kept", async () => {
    // The whole point of preservation is that the branch outlives the run.
    // Cleanup removing it the next morning would close the loop the wrong
    // way round.
    const r = repo();
    const path = worktree(r, "preserved", "rungate-preserved-x");
    writeFileSync(join(path, "b.txt"), "rescued\n");
    execFileSync("git", ["add", "-A"], { cwd: path });
    execFileSync("git", ["commit", "-q", "-m", "preserved: NOT reviewed"], { cwd: path });

    const out = await cleanupWorktrees({ projectRoot: r.root });
    expect(out.removed).toEqual([]);
  });

  test("a repo with no origin at all still cleans up", async () => {
    // Otherwise the guard stops cleanup dead in any local-only checkout,
    // which is the regression that gets a safety check reverted.
    const base = mkdtempSync(join(tmpdir(), "rungate-232-noremote-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: base, encoding: "utf-8" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@t.t");
    git("config", "user.name", "t");
    writeFileSync(join(base, "a.txt"), "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    mkdirSync(join(base, ".claude", "worktrees"), { recursive: true });
    const path = join(base, ".claude", "worktrees", "done");
    git("worktree", "add", "-q", "-b", "feat", path, "main");
    writeFileSync(join(path, "b.txt"), "w\n");
    execFileSync("git", ["add", "-A"], { cwd: path });
    execFileSync("git", ["commit", "-q", "-m", "w"], { cwd: path });
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-edit", "feat");

    const out = await cleanupWorktrees({ projectRoot: base });
    expect(out.removed, "cleanup stopped working in a repo with no remote").toEqual(["done"]);
  });

  test("an unanswerable origin check KEEPS the worktree", () => {
    // The arm no fixture can reach: it needs git to fail between the branch
    // read and the rev-list — real, a branch deleted in that window, but not
    // stageable. Inline in cleanupWorktrees, removing it scored zero red.
    expect(unpushedKeepReason("wt", "b", null)).toContain("could not tell");
    expect(unpushedKeepReason("wt", "b", 3)).toContain("3 commit(s)");
    // And the control: a measured zero is the only thing that proceeds.
    expect(unpushedKeepReason("wt", "b", 0)).toBeNull();
  });

  test("a question git could not answer is null, never 'all pushed'", () => {
    // `0` is the claim "every commit here is also on origin" and the caller
    // deletes the worktree on it. A rev-list that could not run has made no
    // claim — a branch deleted between the two git calls reaches exactly
    // this. Scored zero red before it existed, because no fixture could
    // make the rev-list fail on its own.
    const r = repo();
    expect(unpushedCommitCount(r.root, "no-such-branch")).toBeNull();
    expect(unpushedCommitCount("/nonexistent/path/surely", "main")).toBeNull();
    // The control, on the same repo: a real branch does get a number.
    expect(unpushedCommitCount(r.root, "main")).toBe(0);
  });

  test("uncommitted changes are still kept — nothing regressed", async () => {
    const r = repo();
    const path = worktree(r, "dirty", "feat-dirty");
    writeFileSync(join(path, "b.txt"), "uncommitted\n");
    const out = await cleanupWorktrees({ projectRoot: r.root });
    expect(out.removed).toEqual([]);
    expect(out.kept.join(" ")).toContain("uncommitted");
  });
});
