#!/usr/bin/env bun
/**
 * `rungate install-hooks` — install only the generated git hooks into a
 * checkout (#4292). A clone carries no `.git/hooks`, and the one other way to
 * get them was a full scaffold run, which rewrites every other file too.
 *
 *   rungate install-hooks [--project-root <dir>]
 *
 * Runs `createGitHooks` alone and prints each line it recorded: CREATED,
 * UPDATED (our own managed hook, rewritten), or SKIP (a hand-written hook,
 * kept). Exit 1 when there is no `.git/hooks` folder, since `createGitHooks`
 * returns silently there and a silent success would repeat the defect.
 *
 * A linked worktree has a `.git` FILE and shares its main checkout's hooks
 * folder, so the hooks are installed into that main checkout (the same
 * resolution `check-installed-hook-currency` makes).
 */
import { spawnSync } from "child_process";
import { existsSync, statSync } from "fs";
import { dirname, isAbsolute, join, resolve } from "path";

import { createGitHooks } from "../lib/scaffold/steps";

/** The one refusal status; every refusal goes through `refuse`. */
const REFUSE_EXIT = 1;

function refuse(message: string): never {
  console.error(`rungate install-hooks: ${message}`);
  process.exit(REFUSE_EXIT);
}

/** `--project-root <dir>` or `--project-root=<dir>`; absent means the cwd. */
function projectRoot(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--project-root") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) refuse("--project-root needs a directory");
      return resolve(value);
    }
    if (a.startsWith("--project-root=")) {
      const value = a.slice("--project-root=".length);
      if (!value) refuse("--project-root needs a directory");
      return resolve(value);
    }
  }
  return process.cwd();
}

/** The checkout whose `.git` folder holds the hooks this one runs. */
function hooksOwner(root: string): string {
  const dotGit = join(root, ".git");
  if (existsSync(dotGit) && statSync(dotGit).isFile()) {
    const common = spawnSync("git", ["-C", root, "rev-parse", "--git-common-dir"], { encoding: "utf-8" });
    const dir = common.status === 0 ? common.stdout.trim() : "";
    if (!dir) refuse(`${root} has a .git file but git could not name its shared folder`);
    return dirname(isAbsolute(dir) ? dir : resolve(root, dir));
  }
  return root;
}

const root = hooksOwner(projectRoot(process.argv.slice(2)));

if (!existsSync(join(root, ".git", "hooks"))) {
  refuse(`${root} has no .git/hooks folder, so no hook was written. Run it from the root of a git checkout.`);
}

// `core.hooksPath` redirects git away from `.git/hooks`: a hook written there
// never runs, and reporting CREATED would be the silent success this command exists to end.
const hooksPath = spawnSync("git", ["-C", root, "config", "--get", "core.hooksPath"], { encoding: "utf-8" });
if (hooksPath.status !== 0 && hooksPath.status !== 1) {
  // `git config --get` exits 1 only for an absent key; anything else is a read that failed.
  refuse(`git could not read core.hooksPath for ${root} (exit ${hooksPath.status ?? "none"}), so no hook was written: ${hooksPath.stderr.trim()}`);
}
if (hooksPath.status === 0 && hooksPath.stdout.trim()) {
  refuse(`core.hooksPath is set to ${hooksPath.stdout.trim()}, so git never runs hooks from ${root}/.git/hooks and no hook was written. Unset it (git config --unset core.hooksPath) or install the hooks there by hand.`);
}

const actions: string[] = [];
createGitHooks(root, actions);
for (const line of actions) console.log(line);
