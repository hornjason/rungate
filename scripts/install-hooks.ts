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
 * kept). Exit 1 when `.git/hooks` does not exist, since `createGitHooks`
 * returns silently there and a silent success would repeat the defect.
 */
import { existsSync } from "fs";
import { join, resolve } from "path";

import { createGitHooks } from "../lib/scaffold/steps";

const args = process.argv.slice(2);
const at = args.indexOf("--project-root");
const root = resolve(at >= 0 && args[at + 1] ? args[at + 1] : process.cwd());

if (!existsSync(join(root, ".git", "hooks"))) {
  console.error(
    `rungate install-hooks: ${root} has no .git/hooks folder, so no hook was written. ` +
      `Run it from the root of a checkout whose .git is a folder (a linked worktree shares its main checkout's hooks: run it there).`,
  );
  process.exit(1);
}

const actions: string[] = [];
createGitHooks(root, actions);
for (const line of actions) console.log(line);
