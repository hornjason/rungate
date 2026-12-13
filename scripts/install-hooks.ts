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

import { createGitHooks, HOOKS_NOT_INSTALLED } from "../lib/scaffold/steps";

/** The one refusal status; every refusal goes through `refuse`. */
const REFUSE_EXIT = 1;

function refuse(message: string): never {
  console.error(`rungate install-hooks: ${message}`);
  process.exit(REFUSE_EXIT);
}

/**
 * `--project-root <dir>` or `--project-root=<dir>`; absent means the cwd.
 * Those are the only arguments read (#4367): anything else, a positional path,
 * an unknown flag, or a second `--project-root` naming another folder, is
 * refused by name, because `bin/rungate.ts` appends `--project-root <cwd>`
 * after a bad argument and a drop would write the hooks into the wrong checkout.
 */
function projectRoot(args: string[]): string {
  let found: string | undefined;
  const take = (value: string) => {
    const dir = resolve(value);
    if (found !== undefined && found !== dir) refuse(`--project-root names two folders (${found} and ${dir}); give one`);
    found = dir;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--project-root") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) refuse("--project-root needs a directory");
      take(value);
      i++;
    } else if (a.startsWith("--project-root=")) {
      const value = a.slice("--project-root=".length);
      if (!value) refuse("--project-root needs a directory");
      take(value);
    } else {
      refuse(`unknown argument ${JSON.stringify(a)}; it reads only [--project-root <dir>]`);
    }
  }
  return found ?? process.cwd();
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

const actions: string[] = [];
createGitHooks(root, actions);
for (const line of actions) console.log(line);
// `createGitHooks` asks git for the live folder and writes nothing when git runs hooks elsewhere (core.hooksPath).
const notInstalled = actions.find((line) => line.startsWith(HOOKS_NOT_INSTALLED));
if (notInstalled) refuse(notInstalled);
