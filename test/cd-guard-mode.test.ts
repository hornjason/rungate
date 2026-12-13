/**
 * #992 — the guard can WARN, it is scoped, and the rung has now been chosen.
 *
 * ## The decision, and what moved in this file
 *
 * #1040 built the ladder and took no rung: `warn` was the default and
 * `block` was opt-in, so the choice would be configuration rather than a
 * code change made under pressure. **Jason chose `block`** and the hook is
 * registered at project scope. Three arms inverted here and they are the
 * whole diff worth reading:
 *
 * - AC-1 / AC-2: the default rung is `block`, including for an unrecognised
 *   value, which moves the "err toward refusal" direction into the mode.
 * - AC-3: the default REFUSES; `warn` became the opt-in and keeps its own
 *   case, because the rung has to stay reachable for the decision to be
 *   reversible without code.
 * - AC-10: was *registered nowhere*. It is now *registered in exactly the
 *   repo-owned positions*, asserted by name, so a later deregistration is
 *   as loud as the registration was.
 *
 * AC-11 did NOT move. `~/.claude/settings.json` is machine state no PR
 * carries, and this branch still does not touch it — which is the honest
 * limit of what "registered" means here. AC-11 is asserted only when
 * RUNGATE_ASSERT_LIVE_USER_SETTINGS=1 names the machine (#4163).
 *
 * ## What was actually missing
 *
 * #992's acceptance was met by PR #997: the parser works, every listed form
 * has a case, and it is registered nowhere. What was missing is not a fix —
 * it is that **the option endorsed on the issue was not expressible**.
 *
 * The issue measured 32.7% of 31,577 unique Bash commands refused, zero
 * false positives, and then corrected its own premise:
 *
 * > *"I wrote: 'a false refusal costs one retyped command'. At 32.7% of
 * > 31,577 commands, a false refusal costs 10,332 retyped commands. My cost
 * > model was wrong by orders of magnitude, and the recommendation that
 * > followed from it — register it as a hard refusal — would produce exactly
 * > the gets-disabled failure I warned about two paragraphs later."*
 *
 * The endorsed plan is option 2 + 3: scope to harness projects, then WARN,
 * then promote on decay evidence. **Neither rung existed in code.** The hook
 * emitted `{decision:'block'}` unconditionally and was unscoped, so "register
 * it as a warning" meant rewriting the hook on the day of the decision — the
 * worst moment to be editing a hook that fires on every Bash call.
 *
 * That argument is left standing above because it is the honest case against
 * what this now does, and the counter-argument is the scoping: the guard
 * fires only inside a harnessed project, where peer worktrees are what a
 * stray `cd` kills. AC-7 is the arm that keeps the scoping true.
 *
 * Issue: #992. Refs #997, #1040, COMP-7.
 */

import { afterAll, describe, test, expect } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  CD_GUARD_DEFAULT_MODE,
  CD_GUARD_MODE_VAR,
  CD_REWRITE_ALLOW_MODE,
  cdGuardMode,
  cdRewriteOutput,
  splitTopLevel,
  topLevelCdRefusal,
  topLevelCdRewrite,
} from "../lib/top-level-cd";
import { isHarnessProject } from "../lib/harness-project";
import { assertedUserSettingsMentions, settingsMentions } from "./helpers/user-settings";

const ROOT = join(import.meta.dir, "..");
const HOOK = join(ROOT, "hooks", "TopLevelCdGuard.hook.ts");
const scratch: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cdguard-"));
  scratch.push(d);
  return d;
}
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

/** A harnessed project directory, by whichever marker is asked for. */
function harnessed(marker: "file" | "dir"): string {
  const d = tmp();
  mkdirSync(join(d, ".claude"), { recursive: true });
  if (marker === "file") writeFileSync(join(d, ".claude", "rungate.json"), "{}");
  else mkdirSync(join(d, ".claude", "rungate"));
  return d;
}

/** Drive the real hook in `cwd`, with the given mode env. */
function run(cwd: string, command: string, env: Record<string, string> = {}) {
  const r = spawnSync("bun", [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    cwd,
    encoding: "utf-8",
    timeout: 30000,
    env: { ...process.env, ...env },
  });
  // A hook that never ran, crashed or printed something unreadable looks
  // exactly like a silent one, and every silence arm would pass on it. The hook
  // exits 0 on every rung, so anything else is a failure to run (#2787 review).
  if (r.error) throw new Error(`the hook did not run: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`the hook exited ${r.status ?? r.signal}: ${r.stderr}`);
  const stdout = (r.stdout ?? "").trim();
  let decision: string | undefined;
  if (stdout) {
    try {
      decision = JSON.parse(stdout).decision;
    } catch {
      throw new Error(`the hook printed something that is not JSON: ${stdout}`);
    }
  }
  return { stdout, stderr: r.stderr ?? "", decision, status: r.status };
}

/**
 * AC-11's assertion, as a function its own test drives on planted files, so
 * reverting it to an assertion that prints its subject turns that test red
 * (#2792). It takes a count, never the file: `settingsMentions` counts the
 * string values and keys naming the guard over the RAW file, so a
 * registration the census cannot parse, one nested in an unexpected shape, or
 * an `env` value naming the guard all count (#2798 review). `null` is a
 * machine with no user settings (CI).
 */
function assertNoUserRegistration(count: number | null): void {
  if (count === null) return;
  expect(count, "~/.claude/settings.json registers TopLevelCdGuard — not done by this branch").toBe(0);
}

const GUARD = "TopLevelCdGuard";

// A bare `cd`: refused on the block rung. `cd <dir> && <cmd>` is no longer
// the refused example — #3039 rewrites that shape into a subshell instead.
const OFFENDING = "cd /tmp";
const ALLOWED = "git -C /tmp status";

describe("#992 — the mode is a reading, not a rewrite", () => {
  test("AC-1: absent config is BLOCK, and the three rungs resolve", () => {
    expect(cdGuardMode({}).mode, "the default rung is no longer the decision Jason took").toBe(
      CD_GUARD_DEFAULT_MODE,
    );
    expect(CD_GUARD_DEFAULT_MODE, "#992's decision was block").toBe("block");
    expect(cdGuardMode({ [CD_GUARD_MODE_VAR]: "" }).mode).toBe("block");
    // The two opt-outs, each asserted, because the decision is only
    // reversible-without-code for as long as both still resolve.
    expect(cdGuardMode({ [CD_GUARD_MODE_VAR]: "warn" }).mode).toBe("warn");
    expect(cdGuardMode({ [CD_GUARD_MODE_VAR]: " OFF " }).mode).toBe("off");
  });

  test("AC-2: an unrecognised value does NOT degrade silently", () => {
    // `.claude/rules/config-access.md`: a typo resolving quietly to the
    // default is the same observation as a deliberate choice. The value is
    // carried back so the caller can say it out loud.
    //
    // The direction moved with the default and that is deliberate: an
    // unreadable rung now REFUSES, which is where `lib/top-level-cd.ts`
    // errs everywhere else. A typo must not be the quiet way to turn a
    // guard down.
    const r = cdGuardMode({ [CD_GUARD_MODE_VAR]: "blcok" });
    expect(r.mode, "an unknown rung should take the default").toBe(CD_GUARD_DEFAULT_MODE);
    expect(r.unrecognised, "the bad value is swallowed — a typo is indistinguishable from a choice").toBe("blcok");
    expect(cdGuardMode({ [CD_GUARD_MODE_VAR]: "block" }).unrecognised).toBeUndefined();
  });
});

describe("#992 — BLOCK is the default rung; WARN and OFF are the opt-outs", () => {
  test("AC-3: the default rung REFUSES, and names the alternative", () => {
    const r = run(harnessed("dir"), OFFENDING);
    expect(r.decision, "the default rung is not refusing — #992 chose block").toBe("block");
    // #992: a refusal "that does not name `git -C` as the alternative will
    // just be worked around". The whole case for a hard rung rests on the
    // refusal being actionable in the moment it fires.
    expect(r.stdout).toContain("git -C");
    expect(r.stderr.trim(), "it refused AND warned — one event, two channels").toBe("");
  });

  test("AC-4: `warn` is still reachable and runs the command", () => {
    // The reversibility the mode was built for. If this arm goes red the
    // decision has stopped being a configuration choice, whatever the
    // docblocks say.
    const r = run(harnessed("dir"), OFFENDING, { [CD_GUARD_MODE_VAR]: "warn" });
    expect(r.decision, "opting out to warn still blocked").toBeUndefined();
    expect(r.stderr, "the warning says nothing").toContain("top-level-cd");
    expect(r.stderr).toContain("git -C");
  });

  test("AC-4b: an explicit `block` and the default are the same observation", () => {
    const explicit = run(harnessed("dir"), OFFENDING, { [CD_GUARD_MODE_VAR]: "block" });
    const defaulted = run(harnessed("dir"), OFFENDING);
    expect(explicit.decision).toBe("block");
    expect(explicit.stdout).toBe(defaulted.stdout);
  });

  test("AC-5: `off` says nothing at all", () => {
    const r = run(harnessed("dir"), OFFENDING, { [CD_GUARD_MODE_VAR]: "off" });
    expect(r.decision).toBeUndefined();
    expect(r.stderr.trim()).toBe("");
  });

  test("AC-6 CONTROL: an allowed command is silent under every rung", () => {
    // Without this, AC-3 to AC-5 are equally consistent with a hook that
    // speaks on every input. `git -C` is the form #992 recommends, so a
    // guard that warns about it would teach the wrong habit.
    for (const mode of ["warn", "block", "off"]) {
      const r = run(harnessed("dir"), ALLOWED, { [CD_GUARD_MODE_VAR]: mode });
      expect(r.decision, `${mode} blocked the recommended form`).toBeUndefined();
      expect(r.stderr.trim(), `${mode} warned about the recommended form`).toBe("");
    }
  });

  test("AC-7: OUTSIDE a harnessed project it is silent, even in block mode", () => {
    // The scope half of the endorsed plan. A top-level `cd` costs something
    // only where concurrent agents hold worktrees.
    const bare = tmp();
    for (const mode of ["warn", "block"]) {
      const r = run(bare, OFFENDING, { [CD_GUARD_MODE_VAR]: mode });
      expect(r.decision, `${mode} fired outside a harnessed project`).toBeUndefined();
      expect(r.stderr.trim(), `${mode} warned outside a harnessed project`).toBe("");
    }
  });

  test("AC-8: BOTH config markers count as harnessed", () => {
    // Checking one marker only would go quiet for every project on the
    // other layout, and a hook that stopped firing looks exactly like a
    // project that is not harnessed.
    for (const marker of ["file", "dir"] as const) {
      const r = run(harnessed(marker), OFFENDING);
      expect(r.decision, `the ${marker} marker is not recognised as a harness`).toBe("block");
    }
    expect(isHarnessProject(tmp()), "an empty directory reads as harnessed").toBe(false);
    expect(isHarnessProject(ROOT), "this repository does not read as harnessed").toBe(true);
  });
});

describe("#992 — one decider, and registered where the repo can see it", () => {
  test("AC-9: `isHarnessProject` is defined ONCE", () => {
    // The prerequisite the issue names: "a second inline copy would be two
    // deciders for one question, which is this repo's most frequent defect".
    const offenders: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) { if (e.name !== "node_modules") walk(p); continue; }
        if (!e.name.endsWith(".ts") || e.name.endsWith(".test.ts")) continue;
        const rel = p.slice(ROOT.length + 1);
        if (rel === "lib/harness-project.ts") continue;
        if (/function\s+isHarnessProject\s*\(/.test(readFileSync(p, "utf-8"))) offenders.push(rel);
      }
    };
    for (const d of ["lib", "hooks", "gates", "scripts"]) walk(join(ROOT, d));
    expect(offenders, `a second definition of isHarnessProject: ${offenders.join(", ")}`).toEqual([]);
    // And both callers use the lifted one rather than having lost it. The
    // original caller, BashToolGuard, was retired by #2939.
    for (const hook of ["TopLevelCdGuard.hook.ts", "BunTestPathGuard.hook.ts"]) {
      expect(readFileSync(join(ROOT, "hooks", hook), "utf-8"), hook)
        .toContain("from '../lib/harness-project'");
    }
  });

  test("AC-10: the hook is DECLARED in the inventory and NOT registered at project scope (#1578)", () => {
    // Inverted a second time, and the reason is a measurement rather than a
    // preference.
    //
    // This arm first asserted the hook was registered nowhere, then — when
    // #992 took the decision — that `.claude/settings.json` and
    // `.claude/rungate/hooks.json` both named it. #1578 measured what that
    // project registration actually bought: nothing. A session in a worktree
    // carrying that exact file did not load it, while a user-scoped refusal
    // fired on the same Bash matcher in the same session. The hook was green,
    // registered and inert from #1050 to #1578.
    //
    // So the two scopes now part company and the split is the claim:
    //
    //  - `.claude/rungate/hooks.json` — the INVENTORY. Still names the hook;
    //    the entry is what declares it exists and carries `scope: "user"`.
    //  - `.claude/settings.json` — the project REGISTRATION. Must NOT name
    //    it. SC-518: the two scopes are not de-duplicated, so a leftover
    //    project registration fires the hook twice the moment a human adds
    //    the real one to `~/.claude/settings.json`.
    //
    // Repo scopes only, unchanged from the #976 lesson: machine settings are
    // UNMEASURABLE on a CI runner and an arm whose input is absent there
    // passes vacuously. The honest reading of the machine scope is the
    // UNMEASURED finding in `test/hook-registration-reconciler.test.ts`.
    const inventory = readFileSync(join(ROOT, ".claude", "rungate", "hooks.json"), "utf-8");
    expect(
      inventory,
      ".claude/rungate/hooks.json no longer declares TopLevelCdGuard — the inventory entry is " +
        "what carries the scope, and deleting it hides the hook rather than reclassifying it",
    ).toContain("TopLevelCdGuard.hook.ts");
    expect(
      JSON.parse(inventory).find((e: { name?: string }) => e.name === "TopLevelCdGuard")?.scope,
      'the inventory no longer declares user scope; #1578 measured project scope dead for this hook',
    ).toBe("user");

    const settings = readFileSync(join(ROOT, ".claude", "settings.json"), "utf-8");
    expect(
      settings,
      ".claude/settings.json registers TopLevelCdGuard while the inventory declares user scope. " +
        "SC-518 says that fires the hook twice; remove the project registration.",
    ).not.toContain("TopLevelCdGuard.hook.ts");

    // The mirror of #898's AC-5: a registered hook carrying the
    // unregistered declaration is a stale waiver that would satisfy AC-4
    // again the day someone deregisters it.
    expect(readFileSync(HOOK, "utf-8")).not.toContain("NOT REGISTERED");
  });

  test("AC-11: the machine's own settings are UNCHANGED by this branch", () => {
    // Did NOT move with AC-10, and that is the honest limit of the word
    // "registered" in this PR. Project scope covers sessions started in a
    // harnessed project — including every worktree, which carries the
    // committed `.claude/settings.json`. It does NOT cover a session started
    // anywhere else on the machine. That registration is
    // `~/.claude/settings.json`, which no PR carries and which 45 other
    // hooks share, so it stays a separate, deliberate action.
    //
    // Stated as a reading rather than a promise. Asserted only when
    // RUNGATE_ASSERT_LIVE_USER_SETTINGS=1 names the machine (#4163): a
    // machine that registers the guard at user level made this red on every
    // branch. Without the opt-in the arm is absent, the same on a laptop and
    // on a runner — recorded as a limit, not hidden.
    // A count, never the file: a failing `not.toContain` prints its whole
    // subject (#2786), and the count is taken inside the helper (#2792).
    assertNoUserRegistration(assertedUserSettingsMentions(GUARD));
  });

  test("#4163: AC-11 reads the machine's user settings only on opt-in", () => {
    const home = mkdtempSync(join(tmpdir(), "rg-4163-cd-home-"));
    try {
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(
        join(home, ".claude", "settings.json"),
        JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "bun /x/TopLevelCdGuard.hook.ts" }] }] } }),
      );
      expect(assertedUserSettingsMentions(GUARD, {}, home), "no opt-in, yet the file was read").toBeNull();
      expect(assertedUserSettingsMentions(GUARD, { RUNGATE_ASSERT_LIVE_USER_SETTINGS: "1" }, home)).toBe(1);
      expect(() => assertNoUserRegistration(assertedUserSettingsMentions(GUARD, {}, home))).not.toThrow();
      expect(() =>
        assertNoUserRegistration(assertedUserSettingsMentions(GUARD, { RUNGATE_ASSERT_LIVE_USER_SETTINGS: "1" }, home)),
      ).toThrow(/registers TopLevelCdGuard/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("#2786: AC-11's reading counts where the guard is registered, and its failure prints no text from the file", () => {
    const doc = (command: string, env: Record<string, string> = {}) => ({
      env: { GH_TOKEN: "gho_planted2786", OTHER_KEY: "sk-planted2786", ...env },
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] },
    });
    const registered: unknown[] = [
      doc("bun ${PAI_HOOKS_DIR}/TopLevelCdGuard.hook.ts"),
      // #2787 review: a path quoted for spaces puts escaped quotes in the value.
      doc('bun "/Users/x/My Hooks/TopLevelCdGuard.hook.ts"'),
      // A token in the same command string as the guard.
      doc("GITHUB_TOKEN=gho_planted2786 bun ${X}/TopLevelCdGuard.hook.ts"),
      doc('echo "gho_planted2786 TopLevelCdGuard"'),
      // #2798 review: a quoted assignment the census's whitespace parse cannot read.
      doc('TOKEN="a b gho_planted2786" bun /Users/x/hooks/TopLevelCdGuard.hook.ts'),
      // #2798 review: a command on the group itself, outside its hooks list.
      { env: { GH_TOKEN: "gho_planted2786" }, hooks: { PreToolUse: [{ matcher: "Bash", command: "bun /x/TopLevelCdGuard.hook.ts" }] } },
      // #2787 review: tokens as keys, one naming the guard and one above a value
      // that does, including a key of letters alone.
      { env: { "echo gho_planted2786 TopLevelCdGuard": "1" } },
      { env: { a: "1", gho_planted2786: "bun TopLevelCdGuard.hook.ts" } },
      { env: { PLANTEDLETTERSONLY: "bun TopLevelCdGuard.hook.ts" } },
    ];
    const home = mkdtempSync(join(tmpdir(), "rg-2786-home-"));
    try {
      mkdirSync(join(home, ".claude"), { recursive: true });
      const user = join(home, ".claude", "settings.json");
      // The whole chain AC-11 takes: a file on disk, counted by the helper,
      // asserted by AC-11's own function, its failure captured.
      const asserted = (src: string): { count: number | null; printed: string } => {
        writeFileSync(user, src);
        const count = settingsMentions(user, GUARD);
        let printed = "";
        try {
          assertNoUserRegistration(count);
        } catch (e) {
          printed = String((e as Error).message);
        }
        return { count, printed };
      };
      for (const d of registered) {
        for (const src of [JSON.stringify(d, null, 2), JSON.stringify(d)]) {
          const { count, printed } = asserted(src);
          expect(count, "a planted registration was not counted").toBe(1);
          expect(printed).toContain("registers TopLevelCdGuard");
          expect(printed).not.toMatch(/planted2786|PLANTEDLETTERSONLY/i);
        }
      }
      expect(asserted(JSON.stringify({ env: { GH_TOKEN: "gho_planted2786" } })).count).toBe(0);
      // A file that is not JSON still counts as registered.
      expect(asserted('{ "env": { "GH_TOKEN": "gho_planted2786" }, "x": "TopLevelCdGuard"').count).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    // No user settings at all is CI's machine, and asserts nothing.
    expect(settingsMentions(join(home, ".claude", "settings.json"), GUARD)).toBeNull();
  });

  // #2787 review: a hook that never ran reads exactly like a silent one.
  test("#2787: a hook that did not run is an error, so no silence arm can pass on a dead hook", () => {
    expect(() => run(harnessed("dir"), ALLOWED, { PATH: "/nonexistent-path-2787" })).toThrow();
  });

});

/**
 * #3039 — `cd <dir> && <cmd>` is RUN in a subshell rather than refused.
 *
 * The guarantee is #992's, unchanged: the session's working directory never
 * moves. What changes is the round trip. The rewrite is `(<command>\n)` —
 * the newline before the paren keeps a trailing `#` comment or a heredoc
 * terminator from swallowing it.
 *
 * "allow" is returned ONLY under `bypassPermissions`, where the call would be
 * approved anyway. In every other mode the hook returns `updatedInput` with no
 * permissionDecision, so the rewritten command goes through the normal
 * permission flow (Claude Code evaluates rules against the input a hook
 * returns). An "allow" outside bypass mode would skip the prompt for any
 * `cd X && <anything>` — that is the property the mutation below guards.
 */
describe("#3039 — `cd <dir> && <cmd>` is rewritten into a subshell, not refused", () => {
  /** Drive the real hook with a full payload and return its parsed output. */
  function runPayload(payload: Record<string, unknown>, env: Record<string, string> = {}) {
    const r = spawnSync("bun", [HOOK], {
      input: JSON.stringify(payload),
      cwd: harnessed("dir"),
      encoding: "utf-8",
      timeout: 30000,
      env: { ...process.env, ...env },
    });
    if (r.error) throw new Error(`the hook did not run: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`the hook exited ${r.status ?? r.signal}: ${r.stderr}`);
    const stdout = (r.stdout ?? "").trim();
    return { out: stdout ? JSON.parse(stdout) : undefined, stderr: r.stderr ?? "" };
  }

  test("the rewrite is the whole command in a subshell", () => {
    expect(topLevelCdRewrite("cd /tmp && ls")).toBe("(cd /tmp && ls\n)");
    expect(topLevelCdRewrite('cd "/my dir" && git status | head -3')).toBe('(cd "/my dir" && git status | head -3\n)');
    expect(topLevelCdRewrite("cd /a && make && cd /b && make")).toBe("(cd /a && make && cd /b && make\n)");
  });

  test("#4536: `cd <dir>; <cmd>` is rewritten with the first `;` turned into `&&`", () => {
    expect(topLevelCdRewrite("cd /tmp; ls")).toBe("(cd /tmp && ls\n)");
    expect(topLevelCdRewrite("cd /tmp ;ls")).toBe("(cd /tmp && ls\n)");
    // only the FIRST separator changes; later ones stay as sent
    expect(topLevelCdRewrite("cd /a; make; make test")).toBe("(cd /a && make; make test\n)");
    expect(topLevelCdRewrite("cd /a; make | tee log; x && y")).toBe("(cd /a && make | tee log; x && y\n)");
    expect(topLevelCdRewrite("cd /a; cat <<< hi")).toBe("(cd /a && cat <<< hi\n)"); // a here-string is not a heredoc
    // a `&&` split by a continuation is still `&&`, so it rewrites
    expect(topLevelCdRewrite("cd /a; make &\\\n& x")).toBe("(cd /a && make &\\\n& x\n)");
  });

  test("#4536: a failed cd in the `;` form stops the command, and the outer shell does not move", () => {
    const start = tmp();
    const rewritten = topLevelCdRewrite("cd /nonexistent-4536; pwd -P");
    expect(rewritten).not.toBeNull();
    const r = spawnSync("bash", ["-c", rewritten as string], { cwd: start, encoding: "utf-8" });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
    const target = tmp();
    const ok = topLevelCdRewrite(`cd ${target}; pwd -P`);
    const r2 = spawnSync("bash", ["-c", `${ok}\npwd -P`], { cwd: start, encoding: "utf-8" });
    expect(r2.status).toBe(0);
    expect(r2.stdout.trim().split("\n")).toEqual([realpathSync(target), realpathSync(start)]);
  });

  test("the rewritten command runs, and the outer shell does not move", () => {
    // Executed, not described: bash runs the rewrite and then prints its own
    // cwd. The inner pwd is the target; the outer pwd is where it started.
    const start = tmp();
    const target = tmp();
    for (const command of [
      `cd ${target} && pwd`,
      `cd ${target} && pwd # a trailing comment`,
      `cd ${target} && cat <<'EOF'\nbody\nEOF`,
    ]) {
      const rewritten = topLevelCdRewrite(command);
      expect(rewritten, command).not.toBeNull();
      const r = spawnSync("bash", ["-c", `${rewritten}\npwd -P`], { cwd: start, encoding: "utf-8" });
      expect(r.status, `${command}: ${r.stderr}`).toBe(0);
      const lines = r.stdout.trim().split("\n");
      expect(lines[lines.length - 1], command).toBe(realpathSync(start));
    }
  });

  test("a bare cd, and anything the rewrite cannot read, is NOT rewritten", () => {
    for (const command of [
      "cd /tmp", // bare — the session would move and nothing follows
      "cd /tmp &&", // nothing to run
      "cd /tmp;", // nothing after the `;`
      "cd /tmp;  ", // only whitespace after the `;`
      "cd /tmp;;ls", // would become `&& ;ls`, a syntax error
      "cd /tmp; # c", // would become `&& # c`, a syntax error
      "cd /tmp; ls || echo fallback", // would become (cd && ls) || echo: runs when cd fails (#4536 review)
      "cd /tmp; ls && x || echo y",
      "cd /tmp; ls; x || y", // a || ANYWHERE refuses: a newline after && or | or \\ continues the command
      "cd /tmp; ls &&\nx || y",
      "cd /tmp;\\\nls || y",
      'cd "\\\nx;"; pwd', // a continuation inside the head: the first `;` is inside the quotes (#4536 review)
      "cd /tmp;\\\n# c", // a continuation hides the `#` that would swallow the `&&` target
      "cd /tmp; \\\n;ls",
      'cd /tmp; cat <<E"O"F &&\nbody\nEOF\ntrue || echo FALLBACK\nE\n', // a delimiter read short hides a `||` (#4536 review)
      "cd /tmp; cat <<EOF\nbody\nEOF",
      "cd /tmp; ls |\\\n| echo y", // a `||` split by a continuation: the splitter joins it (#4562, #4564; #4536 round 5)
      "cd /tmp; ls |\\\n|\\\n echo y",
      "cd /tmp; ls &\\\n echo y", // a lone `&` after a continuation backgrounds the cd
      "cd /tmp;\nmake clean || make all", // the && would join the next line (#4536 review, round 3)
      "cd /tmp;\nsleep 1 & ls",
      "cd /tmp\\\n; ls", // a continuation before the `;` would leave `cd /tmp\\ && ls` (#4536 review)
      "cd /tmp; sleep 1 & ls", // would background the cd
      "cd /tmp\nls", // a newline is not `;` (#4536 changes only `;`)
      "cd /tmp || ls",
      "ls && cd /tmp", // cd is not the head
      "pushd /tmp && ls",
      "cd /a /b && ls", // not one directory
      "cd /tmp && echo 'unclosed", // unbalanced quote
      "cd /tmp && (ls", // unbalanced paren
      "cd /x && cat <<EOF\nhello", // unterminated heredoc: the closing paren would land in its body (#3051 review)
      "cd /tmp && ls \\", // trailing line continuation would eat the paren
      "cd /tmp # x && ls", // the && is inside a comment
    ]) {
      expect(topLevelCdRewrite(command), command).toBeNull();
    }
    expect(topLevelCdRewrite(undefined)).toBeNull();
    expect(topLevelCdRewrite({ command: "cd /tmp && ls" })).toBeNull();
  });

  test("bypass mode: the hook returns the rewrite with an explicit allow", () => {
    const toolInput = { command: "cd /tmp && ls", description: "list tmp", timeout: 5000 };
    const { out } = runPayload({ tool_name: "Bash", tool_input: toolInput, permission_mode: "bypassPermissions" });
    expect(out.decision, "a rewritable command was refused").toBeUndefined();
    expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput.permissionDecision).toBe("allow");
    // updatedInput REPLACES the input, so every field Claude sent must survive.
    expect(out.hookSpecificOutput.updatedInput).toEqual({ ...toolInput, command: "(cd /tmp && ls\n)" });
    expect(CD_REWRITE_ALLOW_MODE).toBe("bypassPermissions");
  });

  test("every other mode: the rewrite carries NO permission decision", () => {
    for (const permission_mode of ["default", "acceptEdits", "plan", "auto", "dontAsk", undefined]) {
      const { out } = runPayload({ tool_name: "Bash", tool_input: { command: "cd /tmp && ls" }, permission_mode });
      expect(out.decision, `${permission_mode}: refused`).toBeUndefined();
      expect(out.hookSpecificOutput.updatedInput.command, `${permission_mode}`).toBe("(cd /tmp && ls\n)");
      expect("permissionDecision" in out.hookSpecificOutput, `${permission_mode}: an allow leaked`).toBe(false);
    }
  });

  test("cdRewriteOutput is the one place the decision is made", () => {
    const bypass = cdRewriteOutput({ command: "x" }, "(x\n)", "bypassPermissions").hookSpecificOutput;
    const normal = cdRewriteOutput({ command: "x" }, "(x\n)", "default").hookSpecificOutput;
    expect(bypass.permissionDecision).toBe("allow");
    expect(normal).not.toHaveProperty("permissionDecision");
    // Claude is told the cwd did not move, or its next relative command
    // runs from the wrong place.
    expect(String(normal.additionalContext)).toContain("did not move");
  });

  test("a bare cd is still refused by the real hook", () => {
    const { out } = runPayload({ tool_name: "Bash", tool_input: { command: "cd /tmp" }, permission_mode: "bypassPermissions" });
    expect(out.decision).toBe("block");
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  test("a herestring is not a heredoc: the line after it is still scanned (#3048 review)", () => {
    // `<<<` read as a heredoc opener invented a delimiter and dropped every
    // later line, so a top-level `cd` on the next line was ALLOWED. Same
    // class as #1184 in the sibling write guard. Pre-existing on main.
    for (const command of ['ls <<< "x"\ncd /tmp && make', "cat <<< x\ncd /tmp", "grep y <<<'t'\ncd /tmp"]) {
      expect(topLevelCdRefusal(command), command).not.toBeNull();
    }
    // The control: a real heredoc body is still data, not a command.
    expect(topLevelCdRefusal("cat <<EOF\ncd /tmp\nEOF")).toBeNull();
    // And the rewrite cannot be closed early by a paren the herestring hid:
    // `)` on its own line would end the subshell and run `cd /tmp` on top.
    expect(topLevelCdRewrite("cd /x && cat <<< y\n)\ncd /tmp")).toBeNull();
    const { out } = runPayload({ tool_name: "Bash", tool_input: { command: "cat <<< x\ncd /tmp" }, permission_mode: "bypassPermissions" });
    expect(out.decision).toBe("block");
  });

  test("an unrecognised RUNGATE_CD_GUARD is still named when the command is rewritten (#3048 review)", () => {
    const { out } = runPayload(
      { tool_name: "Bash", tool_input: { command: "cd /tmp && ls" }, permission_mode: "default" },
      { [CD_GUARD_MODE_VAR]: "blcok" },
    );
    expect(out.hookSpecificOutput.updatedInput.command).toBe("(cd /tmp && ls\n)");
    expect(String(out.hookSpecificOutput.additionalContext)).toContain('"blcok"');
  });

  test("the warn rung is unchanged: the command runs as sent, with a warning", () => {
    const { out, stderr } = runPayload(
      { tool_name: "Bash", tool_input: { command: "cd /tmp && ls" }, permission_mode: "bypassPermissions" },
      { [CD_GUARD_MODE_VAR]: "warn" },
    );
    expect(out).toBeUndefined();
    expect(stderr).toContain("top-level-cd");
  });
});

/**
 * #4562 — a backslash-newline continuation is joined before the scan, so an
 * operator the continuation splits reads as that operator, and no segment
 * carries the continuation text.
 */
describe("#4562 — splitTopLevel joins backslash-newline continuations", () => {
  test("`|\\<newline>|` reads as `||`, not two `|`", () => {
    const { separators, segments } = splitTopLevel("ls |\\\n| echo x");
    expect(separators).toEqual(["||"]);
    expect(segments).toEqual(["ls ", " echo x"]);
  });

  test("`&\\<newline>&` reads as `&&`, not two `&`", () => {
    expect(splitTopLevel("ls &\\\n& echo x").separators).toEqual(["&&"]);
  });

  test("more than one continuation between the two characters still joins", () => {
    expect(splitTopLevel("ls |\\\n\\\n| echo x").separators).toEqual(["||"]);
  });

  test("`;\\<newline>` is the `;` separator, and the next segment starts after the continuation", () => {
    const { separators, segments } = splitTopLevel("cd /x;\\\nls");
    expect(separators).toEqual([";"]);
    expect(segments).toEqual(["cd /x", "ls"]);
  });

  test("`cd /x; \\<newline><blank line>make || echo fb` keeps its `||` and the newline separator", () => {
    expect(splitTopLevel("cd /x; \\\n\nmake || echo fb").separators).toEqual([";", "\n", "||"]);
  });

  test("a continuation inside double quotes is dropped from the text, as bash does", () => {
    expect(splitTopLevel('echo "a\\\nb" | cat').segments).toEqual(['echo "ab" ', " cat"]);
  });

  test("a continuation inside single quotes is data and stays", () => {
    expect(splitTopLevel("echo 'a\\\nb' | cat").segments).toEqual(["echo 'a\\\nb' ", " cat"]);
  });

  test("a backslash at the end of a `#` comment does not continue the line (#4536 round 1)", () => {
    const { segments } = splitTopLevel("ls # note \\\ncd /tmp && make");
    expect(segments.map((s) => s.trim())).toContain("cd /tmp");
    expect(topLevelCdRefusal("ls # note \\\ncd /tmp && make")).not.toBeNull();
  });

  test("a `(`, `<<`, quote or `$'` inside a `#` comment changes no state (#4536 round 2)", () => {
    for (const comment of ["# (", "# <<EOF", "# it's", '# "', "# $'"]) {
      const command = `ls ${comment}\ncd /tmp && make`;
      expect(topLevelCdRefusal(command), command).not.toBeNull();
    }
  });

  test("a `#` starts a comment after `(` or `>` but not after an escaped space (#4536 round 3)", () => {
    // `(# c (`: a comment, so its `(` opens no second group and the `)` closes the first
    expect(topLevelCdRefusal("(# c (\n)\ncd /tmp && make")).not.toBeNull();
    // `a\ #b; cd /x`: the `#` is part of a word, so the `;` splits and the cd is seen
    expect(topLevelCdRefusal("echo a\\ #b; cd /x")).not.toBeNull();
    // an escaped backslash then a space: the space is real, so this `#` is a comment
    expect(topLevelCdRefusal("echo a\\\\ # b; cd /x")).toBeNull();
  });

  test("an escaped backslash before a newline is not a continuation", () => {
    // `\\` is a literal backslash; the newline after it is a separator.
    expect(splitTopLevel("echo \\\\\nls").separators).toEqual(["\n"]);
  });

  test("a lone `|` and a lone `&` with a continuation after them stay single", () => {
    expect(splitTopLevel("ls |\\\n echo x").separators).toEqual(["|"]);
    expect(splitTopLevel("ls &\\\n echo x").separators).toEqual(["&"]);
  });

  test("the refusal sees a `cd` that a continuation splits mid-word", () => {
    // Only the join makes this `cd`: without it the word is `c\<nl>d` and the refusal is null.
    expect(splitTopLevel("c\\\nd /x").segments).toEqual(["cd /x"]);
    expect(topLevelCdRefusal("c\\\nd /x")).not.toBeNull();
  });
});
