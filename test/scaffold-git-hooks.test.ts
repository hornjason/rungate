/**
 * #4292: `rungate install-hooks` installs only the generated
 * git hooks into a checkout, without a full re-scaffold. A clone carries no
 * `.git/hooks`, so a consumer cloned after its scaffold committed with no
 * secret scan and pushed with no conformity run, and the only way to get them
 * was a scaffold run that rewrites everything else too.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join, resolve } from "path";

import { createGitHooks, GENERATED_HOOKS } from "../lib/scaffold/steps";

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
    expect(installHooks(root).status).toBe(0);
    const tracked = spawnSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf-8" });
    expect(tracked.stdout.trim()).toBe("");
    // Nothing outside .git/hooks: the only files in .git that changed are the two hooks.
    const files = readdirSync(join(root, ".git", "hooks")).sort();
    expect(files).toEqual(GENERATED_HOOKS.map(h => h.name).sort());
  });

  test("the installed hooks read as current to check-installed-hook-currency", () => {
    const root = tempRepo();
    expect(installHooks(root).status).toBe(0);
    const check = spawnSync("bun", [join(import.meta.dir, "..", "scripts", "check-installed-hook-currency.ts"), "--project", root], {
      encoding: "utf-8",
    });
    expect(check.status, check.stdout + check.stderr).toBe(0);
  });

  test("--project-root=<dir> installs into that dir, not the cwd", () => {
    const target = tempRepo();
    const elsewhere = tempRepo();
    const run = spawnSync("bun", [RUNGATE, "install-hooks", `--project-root=${target}`], { encoding: "utf-8", cwd: elsewhere });
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(target, ".git", "hooks", "pre-commit"))).toBe(true);
    expect(existsSync(join(elsewhere, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  // #4367: an argument the command does not read is refused by name, and no hook is written anywhere.
  describe("refuses an argument it does not read (#4367)", () => {
    const hookWritten = (root: string) =>
      GENERATED_HOOKS.some(h => existsSync(join(root, ".git", "hooks", h.name)));

    function runFromA(args: (a: string, b: string) => string[]) {
      const a = tempRepo();
      const b = tempRepo();
      const given = args(a, b);
      const run = spawnSync("bun", [RUNGATE, "install-hooks", ...given], { encoding: "utf-8", cwd: a });
      return { a, b, given, run };
    }

    test("a positional path is refused by name; neither checkout gets a hook", () => {
      const { a, b, run } = runFromA((_a, b) => [b]);
      expect(run.status, run.stdout).toBe(1);
      expect(run.stderr).toContain(b);
      expect(run.stdout).not.toContain("CREATED");
      expect(hookWritten(a)).toBe(false);
      expect(hookWritten(b)).toBe(false);
    });

    test("--dry-run is refused by name; nothing is written", () => {
      const { a, b, run } = runFromA(() => ["--dry-run"]);
      expect(run.status, run.stdout).toBe(1);
      expect(run.stderr).toContain("--dry-run");
      expect(run.stdout).not.toContain("CREATED");
      expect(hookWritten(a)).toBe(false);
      expect(hookWritten(b)).toBe(false);
    });

    test("a mistyped --project-roo <dir> is refused by name; neither checkout gets a hook", () => {
      const { a, b, run } = runFromA((_a, b) => ["--project-roo", b]);
      expect(run.status, run.stdout).toBe(1);
      expect(run.stderr).toContain("--project-roo");
      expect(run.stdout).not.toContain("CREATED");
      expect(hookWritten(a)).toBe(false);
      expect(hookWritten(b)).toBe(false);
    });

    test("a second --project-root naming a different folder is refused", () => {
      const { a, b, run } = runFromA((a, b) => ["--project-root", a, "--project-root", b]);
      expect(run.status, run.stdout).toBe(1);
      expect(run.stderr).toContain("names two folders");
      expect(run.stdout).not.toContain("CREATED");
      expect(hookWritten(a)).toBe(false);
      expect(hookWritten(b)).toBe(false);
    });

    test("an unknown flag after a valid --project-root is refused, nothing written", () => {
      const { a, run } = runFromA((a) => [`--project-root=${a}`, "--force"]);
      expect(run.status, run.stdout).toBe(1);
      expect(run.stderr).toContain("--force");
      expect(hookWritten(a)).toBe(false);
    });

    test("the usage line names [--project-root <dir>]", () => {
      const help = spawnSync("bun", [RUNGATE, "install-hooks", "--help"], { encoding: "utf-8" });
      expect(help.stdout + help.stderr).toContain("[--project-root <dir>]");
    });
  });

  test("a linked worktree installs into its main checkout's shared hooks folder", () => {
    const main = tempRepo();
    const git = (...a: string[]) =>
      spawnSync("git", ["-C", main, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf-8" });
    expect(git("commit", "--allow-empty", "-qm", "init").status).toBe(0);
    const linked = join(main, "..", `${basename(main)}-linked`);
    dirs.push(linked);
    expect(git("worktree", "add", "-q", linked).status).toBe(0);
    const run = installHooks(linked);
    expect(run.status, run.err).toBe(0);
    expect(existsSync(join(main, ".git", "hooks", "pre-push"))).toBe(true);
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

  test("a checkout whose core.hooksPath redirects git is refused and nothing is written", () => {
    const root = tempRepo();
    expect(spawnSync("git", ["-C", root, "config", "core.hooksPath", ".githooks"]).status).toBe(0);
    const run = installHooks(root);
    expect(run.status).toBe(1);
    expect(run.err).toContain("core.hooksPath");
    expect(run.out).not.toContain("CREATED");
    expect(readdirSync(join(root, ".git", "hooks"))).toEqual([]);
  });

  test("a git config that cannot be read is refused, not read as hooksPath unset", () => {
    const root = tempRepo();
    appendFileSync(join(root, ".git", "config"), "[core\n");
    const run = installHooks(root);
    expect(run.status).toBe(1);
    expect(run.out).not.toContain("CREATED");
    expect(readdirSync(join(root, ".git", "hooks"))).toEqual([]);
  });

  test("createGitHooks with core.hooksPath set writes no file and reports SKIP (#4299)", () => {
    const root = tempRepo();
    expect(spawnSync("git", ["-C", root, "config", "core.hooksPath", ".githooks"]).status).toBe(0);
    const actions: string[] = [];
    createGitHooks(root, actions);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toStartWith("SKIP: hooks not installed");
    expect(actions[0]).toContain(".githooks");
    expect(readdirSync(join(root, ".git", "hooks"))).toEqual([]);
  });

  test("createGitHooks with core.hooksPath pointing at .git/hooks itself still installs", () => {
    const root = tempRepo();
    expect(spawnSync("git", ["-C", root, "config", "core.hooksPath", join(root, ".git", "hooks")]).status).toBe(0);
    const actions: string[] = [];
    createGitHooks(root, actions);
    expect(actions.every((a) => a.startsWith("CREATED"))).toBe(true);
  });
});
