/**
 * #4292: `rungate install-hooks` installs only the generated
 * git hooks into a checkout, without a full re-scaffold. A clone carries no
 * `.git/hooks`, so a consumer cloned after its scaffold committed with no
 * secret scan and pushed with no conformity run, and the only way to get them
 * was a scaffold run that rewrites everything else too.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { GENERATED_HOOKS } from "../lib/scaffold/steps";

setDefaultTimeout(30_000);

const RUNGATE = resolve(import.meta.dir, "..", "bin", "rungate.ts");
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "install-hooks-"));
  dirs.push(root);
  const init = spawnSync("git", ["init", "-q", root]);
  expect(init.status).toBe(0);
  // A fresh clone has an empty hooks folder at most; `git init` fills it with samples.
  rmSync(join(root, ".git", "hooks"), { recursive: true, force: true });
  mkdirSync(join(root, ".git", "hooks"));
  return root;
}

function installHooks(root: string, ...extra: string[]) {
  const run = spawnSync("bun", [RUNGATE, "install-hooks", "--project-root", root, ...extra], { encoding: "utf-8" });
  return { status: run.status, out: run.stdout, err: run.stderr };
}

describe("rungate install-hooks (#4292)", () => {
  test("a temp repo with an empty .git/hooks gets every generated hook, executable", () => {
    const root = tempRepo();
    const run = installHooks(root);
    expect(run.status, run.err).toBe(0);
    for (const hook of GENERATED_HOOKS) {
      const at = join(root, ".git", "hooks", hook.name);
      expect(existsSync(at), `${hook.name} was not written`).toBe(true);
      expect(readFileSync(at, "utf-8")).toContain(hook.marker);
      expect(statSync(at).mode & 0o111, `${hook.name} is not executable`).not.toBe(0);
      expect(run.out).toContain(`CREATED: .git/hooks/${hook.name}`);
    }
    expect(GENERATED_HOOKS.map(h => h.name)).toEqual(expect.arrayContaining(["pre-commit", "pre-push"]));
  });

  test("it writes nothing but the hooks", () => {
    const root = tempRepo();
    installHooks(root);
    const tracked = spawnSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf-8" });
    expect(tracked.stdout.trim()).toBe("");
  });

  test("a hand-written hook is left alone and reported", () => {
    const root = tempRepo();
    const mine = "#!/bin/sh\necho mine\n";
    writeFileSync(join(root, ".git", "hooks", "pre-commit"), mine);
    const run = installHooks(root);
    expect(run.status, run.err).toBe(0);
    expect(readFileSync(join(root, ".git", "hooks", "pre-commit"), "utf-8")).toBe(mine);
    expect(run.out).toContain("SKIP: .git/hooks/pre-commit (hand-written");
    expect(run.out).toContain("CREATED: .git/hooks/pre-push");
  });

  test("a second run reports UPDATED for our own hooks and changes nothing else", () => {
    const root = tempRepo();
    installHooks(root);
    const run = installHooks(root);
    expect(run.status, run.err).toBe(0);
    expect(run.out).toContain("UPDATED: .git/hooks/pre-commit");
  });

  test("a directory with no .git/hooks is refused, not reported as success", () => {
    const root = mkdtempSync(join(tmpdir(), "install-hooks-none-"));
    dirs.push(root);
    const run = installHooks(root);
    expect(run.status).toBe(1);
    expect(run.err).toContain(".git/hooks");
  });
});
