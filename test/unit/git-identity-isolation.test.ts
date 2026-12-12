/**
 * Tests must not write git identity into a real repository (#84).
 *
 * rungate's own .git/config carried `user.name = Test` / `user.email =
 * test@test.com`, which beats global config — so every commit on main was
 * attributed to "Test" instead of to Jason, across months of history, and
 * nothing noticed because git never complains about a working identity.
 *
 * The first version of this file checked for the literal token `cwd:` on the
 * same line and never looked at what it pointed to, and its regex only matched
 * the shell form `git config user.email X`. That missed `--global` (which
 * writes ~/.gitconfig — strictly worse than the local override this exists to
 * prevent), `--system`, and the `execFileSync("git", ["config", ...])` argv
 * form that is the dominant shape in this codebase. It could not see the very
 * helper written to fix the problem, and it marked the most likely source of
 * #84 as safe. A checker that cannot detect the bug it was written for is worse
 * than none, because it closes the question.
 */

import { describe, test, expect } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { Glob } from "bun";

const ROOT = join(import.meta.dir, "..", "..");
const SELF = "test/unit/git-identity-isolation.test.ts";

/** Shell form: `git [-C dir] config [--local|--global|--system] user.name ...` */
const SHELL_FORM = /\bgit\s+(?:-C\s+(\S+)\s+)?config\s+((?:--\S+\s+)*)user\.(?:name|email)\b/;
/** argv form: "git", ["config", ..., "user.email", ...] */
const ARGV_FORM = /["'`]config["'`]\s*,[\s\S]{0,120}?["'`](--global|--system|--local|user\.(?:name|email))["'`]/;
/** A helper wrapping git, e.g. `git("config", "user.email", ...)` in git-fixture.ts */
const HELPER_FORM = /\bgit\(\s*["'`]config["'`]\s*,\s*["'`]user\.(?:name|email)["'`]/;

interface Offender { where: string; why: string }

/**
 * Single-line verdict, shared by scan() and its own tests.
 *
 * This used to be a SECOND copy of the classification logic living inside one
 * test, so "the checker detects every form it claims to" validated the copy
 * rather than the checker. The two could drift and the tests would still pass
 * — a checker that tests a different implementation than the one that runs.
 * The agreement test below pins them together.
 */
/**
 * Does this FILE bind the repo directory once, in a local git wrapper?
 *
 * One exported binding, because this question was spelled twice — once in
 * `scan()` and once in the agreement case below — and two deciders for one
 * question are behaviourally one: a mutation of either leaves the other
 * holding the case up, and both read as covered
 * (`.claude/rules/checks-must-be-able-to-fail.md`). They disagreed the
 * moment one of them learned about `-C`.
 *
 * Both spellings count. `detect()` already accepts an explicit
 * `"-C", <dir>` on a call line and says why: `cwd` can be inherited or
 * changed by a parent, while `-C` names the repo on the command git
 * actually runs. A wrapper rule that recognised only `cwd` refused the
 * stronger form and accepted the weaker one.
 */
export function bindsDirInWrapper(src: string): boolean {
  const binds = String.raw`(?:\bcwd\b|["'\`]-C["'\`])`;
  return (
    new RegExp(String.raw`execFileSync\(\s*["'\`]git["'\`][\s\S]{0,200}?${binds}`).test(src) ||
    new RegExp(String.raw`spawnSync\(\s*["'\`]git["'\`][\s\S]{0,200}?${binds}`).test(src)
  );
}

export function detect(line: string, wrapperBindsDir = false): boolean {
  if (/^\s*(\/\/|\*|#)/.test(line)) return false;
  const shell = line.match(SHELL_FORM);
  if (shell) {
    const [, dir, flags = ""] = shell;
    return /--global|--system/.test(flags) || !dir || dir === "." || dir === "$PWD" || dir === '"$PWD"';
  }
  if (HELPER_FORM.test(line) || ARGV_FORM.test(line)) {
    if (/--global|--system/.test(line)) return true;
    // `"-C", <dir>` in the argv names the target more explicitly than cwd.
    // ...but only if <dir> is a REAL target. `-C "."`, `-C process.cwd()` and
    // `-C $PWD` all resolve to wherever the process is standing, which is the
    // exact hazard #84 exists for. The shell form already rejects `git -C .`;
    // accepting its argv twin would be the same directory, opposite verdict.
    // Found by security review on the first version of this allowance.
    const argvDir = line.match(/["']-C["']\s*,\s*([^,\]]+)/)?.[1]?.trim();
    const dirIsCurrent = !argvDir
      || /^["'`]?\.["'`]?$/.test(argvDir)
      || /process\.cwd|\$PWD|__dirname/.test(argvDir);
    const namesDirInArgv = !!argvDir && !dirIsCurrent;
    return !/\bcwd\s*:/.test(line) && !namesDirInArgv && !wrapperBindsDir;
  }
  return false;
}

/**
 * #4460: the value a line writes to `user.name` / `user.email`, in any of the
 * forms above: `config user.email X`, `"user.email", "X"` and `-c user.email=X`.
 * A value built at run time (`$X`, `${…}`, or a bare identifier after a comma
 * or colon) names nothing a scan can read, so it is dropped. Group 1 is the
 * separator, groups 2-4 a quoted value, group 5 an unquoted one.
 */
const IDENTITY_VALUE =
  /user\.(?:name|email)["'`]?(\s*[=,:]\s*|\s+)(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s"'`,)\]}]+))/g;
const CONFIG_SHELL_LINE = /\bconfig\s+(?:--\S+\s+)*user\.(?:name|email)\s/;

/** What #84 wrote, kept even if no tracked file writes it today. */
const HISTORICAL_FIXTURE_IDENTITIES = ["Test", "test@test.com"];

/**
 * Every identity value a tracked file writes, read with the same corpus and
 * the same skips `scan()` uses, so a new fixture identity is covered with no
 * list to edit. The lane identity fleetglass #724 writes is no fixture and is
 * named by no such file.
 */
export function fixtureIdentities(): Set<string> {
  const found = new Set<string>(HISTORICAL_FIXTURE_IDENTITIES);
  for (const rel of new Glob("{test,scripts,evals,lib,gates,hooks,workflows}/**/*.{ts,js,sh}").scanSync({ cwd: ROOT })) {
    if (rel.includes("worktrees/") || rel.includes("node_modules/") || rel === SELF) continue;
    for (const line of readFileSync(join(ROOT, rel), "utf-8").split("\n")) {
      if (/^\s*(\/\/|\*|#)/.test(line)) continue;
      for (const m of line.matchAll(IDENTITY_VALUE)) {
        const quoted = m[2] ?? m[3] ?? m[4];
        // An unquoted value is a literal only after `=` (`-c user.name=t`) or
        // in the shell form `config user.name t`; after `,` or `:` it is a
        // variable name, and elsewhere it is prose.
        const bareLiteral = m[1].includes("=") || (/^\s+$/.test(m[1]) && CONFIG_SHELL_LINE.test(line));
        const value = quoted ?? (bareLiteral ? m[5] : undefined) ?? "";
        if (value !== "" && !value.includes("$")) found.add(value);
      }
    }
  }
  return found;
}

/**
 * #4460: the local identity is wrong only when it is a value a tracked file
 * writes — a fixture that leaked into the clone's config (#84). A deliberate
 * lane identity (fleetglass #724) is no leak. Returns one reason per defect.
 */
export function leakedLocalIdentity(
  local: { name: string; email: string },
  fixtures: Set<string>,
): string[] {
  const out: string[] = [];
  if (local.name !== "" && fixtures.has(local.name)) out.push(`user.name = ${local.name}`);
  if (local.email !== "" && fixtures.has(local.email)) out.push(`user.email = ${local.email}`);
  return out;
}

/** The repo's own `--local` identity; an unset key (git exits 1) reads "". */
export function readLocalIdentity(cwd: string): { name: string; email: string } {
  const read = (key: string): string => {
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
      return execFileSync("git", ["config", "--local", "--get", key], { cwd, env, encoding: "utf-8" }).trim();
    } catch {
      return "";
    }
  };
  return { name: read("user.name"), email: read("user.email") };
}

function scan(): Offender[] {
  const offenders: Offender[] = [];

  for (const rel of new Glob("{test,scripts,evals,lib,gates,hooks,workflows}/**/*.{ts,js,sh}").scanSync({ cwd: ROOT })) {
    if (rel.includes("worktrees/") || rel.includes("node_modules/")) continue;
    // Exact path, not endsWith: `evals-git-identity-isolation.test.ts` would
    // otherwise be silently exempt too.
    if (rel === SELF) continue;

    const src = readFileSync(join(ROOT, rel), "utf-8");
    // A file may bind the directory once, in a local wrapper:
    //   const git = (...args) => execFileSync("git", args, { cwd, ... })
    //   const git = (...args) => execFileSync("git", ["-C", root, ...args])
    // Calls through that wrapper are safe even though no `cwd:` appears on
    // them. The binding is what matters, not where it is written — demanding it
    // at every call site would only push people to rename the wrapper.
    //
    // **Both spellings, and `-C` is here because leaving it out made this
    // check push callers toward the weaker one.** `detect()` already accepts
    // an explicit `"-C", <dir>` on a call line, and says in its own comment
    // that `-C` is STRONGER than `cwd` — cwd can be inherited or changed by a
    // parent, while `-C` names the repo on the command git actually runs. A
    // wrapper rule that recognised only `cwd` therefore refused the stronger
    // form and was satisfied by the weaker one, which is the wrong direction
    // for a safety rule and is the thing the comment below warns about.
    const wrapperBindsDir = bindsDirInWrapper(src);

    src.split("\n").forEach((line, i) => {
      // Comments never run. Flagging prose about the rule trains people to
      // ignore the check.
      if (/^\s*(\/\/|\*|#)/.test(line)) return;
      const at = `${rel}:${i + 1}`;

      const shell = line.match(SHELL_FORM);
      if (shell) {
        const [, dir, flags = ""] = shell;
        if (/--global|--system/.test(flags)) {
          offenders.push({ where: at, why: "writes --global/--system identity (the developer's machine, not a fixture)" });
        } else if (!dir) {
          offenders.push({ where: at, why: "no `git -C <dir>` — writes to whatever repo the process is standing in" });
        } else if (dir === "." || dir === '"$PWD"' || dir === "$PWD") {
          offenders.push({ where: at, why: `\`git -C ${dir}\` is the current directory — identical to no -C at all` });
        }
        return;
      }

      if (HELPER_FORM.test(line) || ARGV_FORM.test(line)) {
        if (/--global|--system/.test(line)) {
          offenders.push({ where: at, why: "writes --global/--system identity" });
          return;
        }
        // argv/helper forms pass the directory out-of-band: accept a `cwd:` on
        // the call, or a wrapper in this file that already binds one.
        //
        // Also accept an explicit `"-C", <dir>` in the argv itself. That is
        // STRONGER than cwd, not weaker: cwd can be inherited or changed by a
        // parent, while -C names the repo on the command git actually runs.
        // Rejecting it pushed callers toward the weaker form to satisfy the
        // checker, which is the wrong direction for a safety rule.
        // Delegate the verdict to detect() so there is exactly ONE rule.
        // scan() keeps the reporting; detect() owns the decision.
        if (detect(line, wrapperBindsDir)) {
          offenders.push({
            where: at,
            why: "argv-form `git config user.*` with no `cwd:` and no explicit `\"-C\", <dir>`",
          });
        }
        return;
      }
    });
  }
  return offenders;
}

describe("#84: git identity isolation", () => {
  test("this repo's local user identity, if any, is not a fixture identity", () => {
    // --local only. A global identity is correct and expected; it is the
    // repo-scoped override that silently replaces the author of every commit.
    // #4460: a lane's clone carries a deliberate identity (fleetglass #724),
    // so only a value a tracked file writes counts as the #84 leak.
    expect(leakedLocalIdentity(readLocalIdentity(ROOT), fixtureIdentities())).toEqual([]);
  });

  test("no code writes git identity without naming a target directory", () => {
    const offenders = scan();
    expect(
      offenders,
      `unsafe git identity writes:\n${offenders.map((o) => `  ${o.where} — ${o.why}`).join("\n")}`,
    ).toEqual([]);
  });

  test("the checker detects every form it claims to", () => {
    // A checker nobody has tried to evade is a checker nobody has tested. These
    // are the exact forms the first version of this file was blind to.
    // Must be caught.
    expect(detect(`git config user.email x`)).toBe(true);
    expect(detect(`git config --global user.email x`)).toBe(true);
    expect(detect(`git config --system user.name x`)).toBe(true);
    expect(detect(`git -C . config user.name x`)).toBe(true);
    expect(detect(`git -C "$PWD" config user.name x`)).toBe(true);
    expect(detect(`execFileSync("git", ["config", "user.email", v]);`)).toBe(true);
    expect(detect(`git("config", "user.email", FIXTURE.email);`)).toBe(true);

    // Must be allowed.
    expect(detect(`git -C "$WORKSPACE" config user.email x`)).toBe(false);
    expect(detect(`execFileSync("git", ["config", "user.email", v], { cwd: tempDir });`)).toBe(false);
    expect(detect(`// git config user.email x`)).toBe(false);
  });
});

describe("the -C allowance does not open a hole", () => {
  test('explicit "-C", dir in argv is accepted', () => {
    expect(detect(`sh("git", ["-C", project, "config", "user.email", v], project);`)).toBe(false);
  });

  test("a bare argv call with neither cwd nor -C is still rejected", () => {
    expect(detect(`sh("git", ["config", "user.email", v]);`)).toBe(true);
  });

  test('-C pointing at the current directory is still rejected', () => {
    expect(detect(`spawnSync("git", ["-C", ".", "config", "user.email", v]);`)).toBe(true);
  });

  test("--global is still rejected even with -C", () => {
    expect(detect(`sh("git", ["-C", dir, "config", "--global", "user.email", v]);`)).toBe(true);
  });
});

describe("scan() and detect() cannot drift apart", () => {
  test("they agree on every line in the real corpus", () => {
    // The pin. scan() keeps its own classification so it can report WHY, and
    // detect() exists so the evasion tests have something to call. Two
    // implementations of one rule is how a checker ends up testing a copy of
    // itself — so compare them over the actual repo, not over fixtures.
    const flaggedByScan = new Set(scan().map(o => o.where));
    const flaggedByDetect: string[] = [];

    for (const rel of new Glob("{test,scripts,evals,lib,gates,hooks,workflows}/**/*.{ts,js,sh}").scanSync({ cwd: ROOT })) {
      if (rel.includes("worktrees/") || rel.includes("node_modules/")) continue;
      if (rel === SELF) continue;
      const src = readFileSync(join(ROOT, rel), "utf-8");
      // Same file-level wrapper flag scan() derives, so the comparison is
      // like-for-like. Without it the two disagree on wrapper-bound helpers
      // for a reason that is about missing context, not a differing rule.
      const wrapperBindsDir = bindsDirInWrapper(src);
      src.split("\n").forEach((line, i) => {
        if (detect(line, wrapperBindsDir)) flaggedByDetect.push(`${rel}:${i + 1}`);
      });
    }

    const onlyDetect = flaggedByDetect.filter(w => !flaggedByScan.has(w));
    const onlyScan = [...flaggedByScan].filter(w => !flaggedByDetect.includes(w));
    expect(
      { onlyDetect, onlyScan },
      "scan() and detect() disagree — one of them is now the wrong rule",
    ).toEqual({ onlyDetect: [], onlyScan: [] });
  });
});

describe("the -C allowance rejects directories that are just cwd", () => {
  // The first version of this allowance accepted any token after -C, so
  // `-C process.cwd()` bought an exemption while the shell form `git -C .`
  // was correctly rejected: same directory, opposite verdict.
  for (const [line, label] of [
    ['spawnSync("git", ["-C", process.cwd(), "config", "user.email", v]);', "process.cwd()"],
    ['spawnSync("git", ["-C", ".", "config", "user.email", v]);', "literal dot"],
    ['spawnSync("git", ["-C", __dirname, "config", "user.email", v]);', "__dirname"],
  ] as Array<[string, string]>) {
    test(`rejects -C ${label}`, () => {
      expect(detect(line)).toBe(true);
    });
  }

  test("still accepts a real target directory", () => {
    expect(detect('sh("git", ["-C", project, "config", "user.email", v], project);')).toBe(false);
    expect(detect('spawnSync("git", ["-C", tempDir, "config", "user.name", n]);')).toBe(false);
  });
});

describe("#4460: the local-identity check tells a leaked fixture from a lane identity", () => {
  // Each case runs the real reader in a scratch clone under a fixed root, so
  // the verdict is read from git, not from a value the test hands over.
  const verdict = (cfg: Record<string, string>): string[] => {
    const dir = mkdtempSync("/tmp/gi-4460-");
    try {
      // No GIT_DIR / GIT_WORK_TREE: a git hook exports them, and `-C` does not
      // override them, so the writes below would land in the real clone (#84).
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
      execFileSync("git", ["init", "-q", dir], { env });
      for (const [k, v] of Object.entries(cfg)) execFileSync("git", ["-C", dir, "config", "--local", k, v], { env });
      return leakedLocalIdentity(readLocalIdentity(dir), fixtureIdentities());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("no local identity is green", () => {
    expect(verdict({})).toEqual([]);
  });

  test("the lane identity fleetglass #724 writes is green", () => {
    expect(verdict({ "user.name": "rungate-bot", "user.email": "1+rungate-bot@users.noreply.github.com" })).toEqual([]);
  });

  test("a tracked fixture email is red", () => {
    expect(verdict({ "user.email": "t@t" })).toEqual(["user.email = t@t"]);
  });

  test("#84's own test@test.com is red", () => {
    expect(verdict({ "user.name": "Test", "user.email": "test@test.com" })).toEqual([
      "user.name = Test",
      "user.email = test@test.com",
    ]);
  });

  test("the scan reads each form a tracked file writes", () => {
    const ids = fixtureIdentities();
    for (const v of ["t@t", "t@example.com", "t@example.invalid"]) expect(ids.has(v)).toBe(true);
  });

  test("a value built at run time is not a fixture identity", () => {
    // `"user.email", email]` and `"user.name", n]` name a variable, and
    // `user.email is` is prose: none of them is a value a file writes.
    expect([...fixtureIdentities()].some((v) => v.includes("$"))).toBe(false);
    expect(fixtureIdentities().has("email")).toBe(false);
    expect(fixtureIdentities().has("is")).toBe(false);
  });
});
