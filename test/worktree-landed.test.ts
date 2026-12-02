/**
 * #3407: `landedOnMain` — is everything a worktree's HEAD changed already on
 * origin/main, by content?
 *
 * Every case builds a real repository with a real bare origin, because the
 * reading is about what git holds: after a squash merge the branch head is on
 * no ref main reaches, so only a content comparison can say it landed.
 */
import { describe, test, expect, afterAll, setDefaultTimeout } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { landedOnMain, mainRef } from "../lib/worktree-landed";

setDefaultTimeout(60_000);
const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();

/** A clone of a bare origin, `main` pushed, with one file `a.ts` and one `b.ts`. */
function originAndClone() {
  const box = realpathSync(mkdtempSync(join(tmpdir(), "rg-3407-landed-")));
  scratch.push(box);
  const origin = join(box, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const repo = join(box, "repo");
  execFileSync("git", ["clone", "-q", origin, repo], { stdio: "pipe" });
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "b.ts"), "export const b = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "push", "-q", "-u", "origin", "main");
  return { box, repo };
}

/** Commit one change on a new branch checked out in its own worktree; return the worktree and its head. */
function branchWithChange(repo: string, box: string, name: string, edit: (dir: string) => void) {
  const dir = join(box, `wt-${name}`);
  git(repo, "worktree", "add", "-q", "-b", `feature/${name}`, dir, "main");
  edit(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", name);
  return { dir, head: git(dir, "rev-parse", "HEAD") };
}

/** Land `branch` on origin/main as a squash, which leaves its head on no ref main reaches. */
function squashOnto(repo: string, branch: string) {
  git(repo, "merge", "-q", "--squash", branch);
  git(repo, "commit", "-q", "-m", `squash ${branch}`);
  git(repo, "push", "-q", "origin", "main");
}

describe("#3407: landedOnMain reads content, not ancestry", () => {
  test("a squash-merged branch has every changed path on main: landed", () => {
    const { repo, box } = originAndClone();
    const w = branchWithChange(repo, box, "squashed", d => writeFileSync(join(d, "a.ts"), "export const a = 2;\n"));
    squashOnto(repo, "feature/squashed");
    const r = landedOnMain(w.dir, w.head);
    expect(r).toMatchObject({ ok: true, landed: true, paths: 1, differing: [] });
  });

  test("the control: that head is NOT an ancestor of main, so only content can say it landed", () => {
    const { repo, box } = originAndClone();
    const w = branchWithChange(repo, box, "ctl", d => writeFileSync(join(d, "a.ts"), "export const a = 3;\n"));
    squashOnto(repo, "feature/ctl");
    let ancestor = true;
    try {
      git(repo, "merge-base", "--is-ancestor", w.head, "origin/main");
    } catch {
      ancestor = false;
    }
    expect(ancestor).toBe(false);
  });

  test("a branch with work main does not hold is not landed, and the path is named", () => {
    const { repo, box } = originAndClone();
    const w = branchWithChange(repo, box, "unmerged", d => writeFileSync(join(d, "new.ts"), "export const n = 1;\n"));
    const r = landedOnMain(w.dir, w.head);
    expect(r).toMatchObject({ ok: true, landed: false, differing: ["new.ts"] });
  });

  test("a branch whose change main later rewrote differently is not landed", () => {
    const { repo, box } = originAndClone();
    const w = branchWithChange(repo, box, "rewritten", d => writeFileSync(join(d, "a.ts"), "export const a = 2;\n"));
    writeFileSync(join(repo, "a.ts"), "export const a = 99;\n");
    git(repo, "commit", "-q", "-am", "main went another way");
    git(repo, "push", "-q", "origin", "main");
    expect(landedOnMain(w.dir, w.head)).toMatchObject({ ok: true, landed: false, differing: ["a.ts"] });
  });

  test("a squash-landed change that main has since edited again is still landed", () => {
    const { repo, box } = originAndClone();
    const w = branchWithChange(repo, box, "edited-later", d => writeFileSync(join(d, "a.ts"), "export const a = 2;\n"));
    squashOnto(repo, "feature/edited-later");
    writeFileSync(join(repo, "a.ts"), "export const a = 3;\n");
    git(repo, "commit", "-q", "-am", "a later edit on top");
    git(repo, "push", "-q", "origin", "main");
    expect(landedOnMain(w.dir, w.head)).toMatchObject({ ok: true, landed: true, differing: [] });
  });

  test("a squash-landed change that main then REVERTED is not landed: the work is gone from main", () => {
    const { repo, box } = originAndClone();
    const w = branchWithChange(repo, box, "reverted", d => writeFileSync(join(d, "a.ts"), "export const a = 2;\n"));
    squashOnto(repo, "feature/reverted");
    git(repo, "revert", "--no-edit", "HEAD");
    git(repo, "push", "-q", "origin", "main");
    expect(landedOnMain(w.dir, w.head)).toMatchObject({ ok: true, landed: false, differing: ["a.ts"] });
  });

  test("a change main reverted and then edited again is not landed either", () => {
    const { repo, box } = originAndClone();
    const w = branchWithChange(repo, box, "reverted-edited", d => writeFileSync(join(d, "a.ts"), "export const a = 2;\n"));
    squashOnto(repo, "feature/reverted-edited");
    git(repo, "revert", "--no-edit", "HEAD");
    writeFileSync(join(repo, "a.ts"), "export const a = 7;\n");
    git(repo, "commit", "-q", "-am", "edit after the revert");
    git(repo, "push", "-q", "origin", "main");
    expect(landedOnMain(w.dir, w.head)).toMatchObject({ ok: true, landed: false, differing: ["a.ts"] });
  });

  test("a path the branch deleted must be absent on main too", () => {
    const { repo, box } = originAndClone();
    const w = branchWithChange(repo, box, "deleter", d => unlinkSync(join(d, "b.ts")));
    expect(landedOnMain(w.dir, w.head)).toMatchObject({ ok: true, landed: false, differing: ["b.ts"] });
    squashOnto(repo, "feature/deleter");
    expect(landedOnMain(w.dir, w.head)).toMatchObject({ ok: true, landed: true });
  });

  test("a rename counts its old path: it must be gone on main too", () => {
    const { repo, box } = originAndClone();
    const w = branchWithChange(repo, box, "renamer", d => git(d, "mv", "b.ts", "c.ts"));
    // main gains c.ts identically but keeps b.ts: the rename's deletion has not landed.
    writeFileSync(join(repo, "c.ts"), "export const b = 1;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "copy, not move");
    git(repo, "push", "-q", "origin", "main");
    expect(landedOnMain(w.dir, w.head)).toMatchObject({ ok: true, landed: false, differing: ["b.ts"] });
  });

  test("a head that is main itself changed nothing: landed with zero paths", () => {
    const { repo, box } = originAndClone();
    const dir = join(box, "wt-detached");
    git(repo, "worktree", "add", "-q", "--detach", dir, "main");
    expect(landedOnMain(dir, git(dir, "rev-parse", "HEAD"))).toMatchObject({ ok: true, landed: true, paths: 0 });
  });

  test("a detached head on an empty commit that is NOT on main is not landed: its commit would be lost", () => {
    const { repo, box } = originAndClone();
    const dir = join(box, "wt-empty-detached");
    git(repo, "worktree", "add", "-q", "--detach", dir, "main");
    git(dir, "commit", "-q", "--allow-empty", "-m", "off main");
    expect(landedOnMain(dir, git(dir, "rev-parse", "HEAD"))).toMatchObject({ ok: true, landed: false, paths: 0 });
  });

  test("no origin to compare against is a refusal, never landed", () => {
    const box = realpathSync(mkdtempSync(join(tmpdir(), "rg-3407-noorigin-")));
    scratch.push(box);
    git(box, "init", "-q", "-b", "main");
    writeFileSync(join(box, "a.ts"), "x\n");
    git(box, "add", "-A");
    git(box, "commit", "-q", "-m", "base");
    expect(mainRef(box)).toBeNull();
    const r = landedOnMain(box, git(box, "rev-parse", "HEAD"));
    expect(r.ok).toBe(false);
    expect((r as { why: string }).why).toContain("origin");
  });

  test("a head git cannot resolve is a refusal, never landed", () => {
    const { repo } = originAndClone();
    const r = landedOnMain(repo, "0".repeat(40));
    expect(r.ok).toBe(false);
  });
});
