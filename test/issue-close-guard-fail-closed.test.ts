/**
 * #140: IssueCloseGuard must not permit a close it was unable to check.
 *
 * The guard's blocking branch lived inside a `try` whose `catch {}` was empty:
 *
 *     try {
 *       const github = createGitHubClient();
 *       const issueData = await getIssue(github, repo, issueNum);
 *       if (labelNames.includes('p1-ship-next') || ...) block(...);
 *     } catch {}
 *     console.log('WARNING: ...');
 *     process.exit(0);
 *
 * So anything throwing before `block()` — a missing token (#139), a rate
 * limit, a network blip — fell through to a warning and exit 0. Measured on
 * 2026-10-06: the same close of the same p1-labelled issue blocked with
 * GITHUB_TOKEN set and was waved through without it. The environment of the
 * day was the second one.
 *
 * `.claude/rules/checks-must-be-able-to-fail.md` names this shape directly:
 * fail-open error handling in a guard, where the `catch` resolves to "no
 * problem found".
 *
 * These drive the real hook as a subprocess, the way Claude Code runs it, so
 * the thing under test is the decision that actually reaches the caller. No
 * network: every case here is one the guard cannot reach GitHub for, which is
 * exactly the condition being tested.
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { spawnSync } from "child_process";
import { createHmac } from "crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseRepoSlug, parseCloseTarget, redactSecrets } from "../hooks/lib/utils";
import { useNoGhLogin } from "./helpers/no-gh-login";

useNoGhLogin();

const REPO_ROOT = join(import.meta.dir, "..");
const HOOK = join(REPO_ROOT, "hooks", "IssueCloseGuard.hook.ts");

let workBase: string;

/**
 * RUNGATE_WORK_DIR IS the work directory. It is not a parent of one.
 *
 * This read `join(workBase, ".rungate")` until #1668, under a comment stating
 * that `hooks/lib/utils.ts` joins `.rungate` onto the override — which it did,
 * because the `join` sat outside the `||` in
 * `join(RUNGATE_WORK_DIR || HOME, '.rungate')`. So this file planted its state
 * one directory below where the live harness plants it, the guard read a
 * directory that does not exist on a real ship run, and the defect was
 * encoded here as the contract.
 */
const workDir = () => workBase;

beforeEach(() => {
  workBase = mkdtempSync(join(tmpdir(), "close-guard-"));
  mkdirSync(workDir(), { recursive: true });
});

afterEach(() => {
  if (workBase) rmSync(workBase, { recursive: true, force: true });
});

function runGuard(
  command: string,
  env: Record<string, string | undefined> = {},
): { stdout: string; decision: string | null } {
  const childEnv: Record<string, string> = { ...process.env } as any;
  // Both names, always, so the test does not inherit whichever one the
  // developer's shell happens to export.
  delete childEnv.GITHUB_TOKEN;
  delete childEnv.GH_TOKEN;
  // #143: same reasoning for GH_REPO. The guard now decides whether a repo
  // was named at all, so a developer who exports GH_REPO would otherwise
  // supply the very thing the "names no repository" cases are asserting is
  // absent, and those tests would pass on this machine and nowhere else.
  // Cases that want it set pass it explicitly via `env`.
  delete childEnv.GH_REPO;
  childEnv.RUNGATE_WORK_DIR = workBase;
  // Belt and braces: even a case that unexpectedly acquires a credential
  // cannot reach the real API from here. The spec forbids tests touching
  // GitHub, and a guard test that silently started making live calls would
  // be slow, flaky, and rate-limited long before anyone noticed why.
  childEnv.GITHUB_API_URL = "http://127.0.0.1:1";
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }

  const r = spawnSync("bun", [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    encoding: "utf-8",
    env: childEnv,
    timeout: 30000,
  });
  const stdout = r.stdout || "";
  let decision: string | null = null;
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      decision = JSON.parse(t).decision ?? null;
    } catch {}
  }
  return { stdout, decision };
}

const CLOSE = "gh issue close 23 --repo hornjason/pai-harness";

describe("#140: a close the guard could not verify is not permitted", () => {
  test("no credential of any name — blocks instead of warning", () => {
    // Pre-fix this printed "WARNING: Closing #23 but no workflow-state.json
    // found" and exited 0, and the close proceeded.
    const { decision, stdout } = runGuard(CLOSE);
    expect(decision, `guard permitted an unverifiable close:\n${stdout}`).toBe("block");
  });

  test("the refusal says it could not check, not that a label was found", () => {
    // An operator has to be able to tell "this issue is protected" from "I am
    // not able to tell whether it is" — they are different problems with
    // different fixes, and conflating them trains people to ignore the guard.
    const { stdout } = runGuard(CLOSE);
    expect(stdout.toLowerCase()).toMatch(/could not|unable|cannot verify/);
    expect(
      stdout,
      "the guard claimed a specific label it never managed to read",
    ).not.toMatch(/has p1-ship-next label/);
  });

  test("a failure that is not the token blocks too", () => {
    // The missing token is only the most common way this throws, and a fix
    // that special-cased it would pass the two tests above while still
    // failing open on everything else — which is the half of #140 that
    // outlives #139.
    //
    // A credential is present, so construction succeeds; the API base points
    // at a closed port on loopback, so the request fails as a network error
    // inside the same `try`. Nothing leaves the machine, which also keeps the
    // spec constraint that tests never reach the real GitHub API.
    const { decision, stdout } = runGuard(CLOSE, {
      GITHUB_TOKEN: "syntactically-fine-but-never-used",
      GITHUB_API_URL: "http://127.0.0.1:1",
    });
    expect(decision, `guard permitted a close it could not check:\n${stdout}`).toBe("block");
  });
});

describe("#140: the repo slug is parsed precisely enough to act on", () => {
  // `--repo (\S+)` swallowed everything up to the next space, so a close
  // appearing inside a nested shell string captured `owner/name"}}'` and the
  // lookup 404'd on the mangled slug. Harmless while the catch was empty;
  // once an unreadable label set blocks, a sloppy parse refuses a legitimate
  // close. Found by running the fixed hook and having it block this very
  // test's own command line.
  test.each([
    // The case that caught this: a close nested inside another shell string.
    [`gh issue close 23 --repo hornjason/pai-harness"}}'`, "hornjason/pai-harness"],
    [`gh issue close 23 --repo owner/name`, "owner/name"],
    [`gh issue close 23 --repo "owner/name"`, "owner/name"],
    [`gh issue close 23 --repo 'owner/name'`, "owner/name"],
    [`gh issue close 23 --repo=owner/name`, "owner/name"],
    [`gh issue close 23 --repo owner/name && echo done`, "owner/name"],
    [`gh issue close 23 --repo my.org/some_repo-2`, "my.org/some_repo-2"],
  ])("%s -> %s", (command, expected) => {
    // Explicit empty env everywhere: `parseRepoSlug` now consults GH_REPO, so
    // defaulting to process.env would make these pass or fail on whether the
    // developer's shell exports it.
    expect(parseRepoSlug(command, {})).toBe(expected);
  });

  /**
   * Checked against the real binary rather than assumed. Each row is a way
   * `gh` resolves the target that the first version of this parser got wrong,
   * and every disagreement means the guard vets one repository's labels while
   * `gh` closes an issue in another.
   */
  describe("agreement with what gh actually does", () => {
    test("the LAST --repo wins, as gh does — this one was a bypass", () => {
      // Verified: `gh issue view 23 --repo hornjason/pai-config --repo
      // hornjason/pai-harness` returns the pai-harness issue. Taking the
      // first let `--repo unprotected/x --repo protected/y` be vetted
      // against unprotected/x and closed in protected/y.
      expect(
        parseRepoSlug(`gh issue close 23 --repo unprotected/x --repo protected/y`, {}),
        "the guard would check a different repo than gh closes",
      ).toBe("protected/y");
    });

    test("-R is recognised, as gh does", () => {
      // Verified: `gh issue view 23 -R hornjason/pai-harness` works. Missing
      // it sent the guard to the caller's default instead.
      expect(parseRepoSlug(`gh issue close 23 -R owner/name`, {})).toBe("owner/name");
    });

    test("GH_REPO is used when no flag is given, as gh does", () => {
      // Verified: `GH_REPO=hornjason/pai-harness gh issue view 23` works.
      expect(parseRepoSlug(`gh issue close 23`, { GH_REPO: "owner/name" })).toBe("owner/name");
    });

    test("an explicit flag beats GH_REPO, as gh does", () => {
      expect(
        parseRepoSlug(`gh issue close 23 --repo flag/wins`, { GH_REPO: "env/loses" }),
      ).toBe("flag/wins");
    });

    test("a malformed GH_REPO is refused rather than passed through", () => {
      expect(parseRepoSlug(`gh issue close 23`, { GH_REPO: "../.." })).toBeUndefined();
      expect(parseRepoSlug(`gh issue close 23`, { GH_REPO: "notaslug" })).toBeUndefined();
    });
  });

  test.each([
    ["no --repo at all", `gh issue close 23`],
    ["a bare word that is not a slug", `gh issue close 23 --repo garbage`],
    ["a flag value that is another flag", `gh issue close 23 --repo --json`],
  ])("returns undefined for %s, so the caller's default applies", (_label, command) => {
    expect(parseRepoSlug(command, {})).toBeUndefined();
  });

  test.each([
    ["../.."],
    ["../etc"],
    ["owner/.."],
    ["./x"],
    ["owner/."],
  ])("refuses the relative segment in --repo %s", slug => {
    // `[A-Za-z0-9._-]+` admits `.` and `..`, so these parsed as slugs and
    // reached Octokit, which built `/repos/../../issues/N` and sent it. Seen
    // for real: the guard reported "Not Found - https://docs.github.com/rest"
    // for a crafted `--repo`, which is a different endpoint than the one it
    // meant to ask about.
    expect(parseRepoSlug(`gh issue close 23 --repo ${slug}`, {})).toBeUndefined();
  });

  test("a legitimate name that merely contains dots still parses", () => {
    // The guard must reject `..` as a whole segment, not punish dots.
    expect(parseRepoSlug(`gh issue close 23 --repo my.org/v1.2.3-repo`, {})).toBe("my.org/v1.2.3-repo");
  });
});

describe("#140: a command the parser cannot read unambiguously is refused", () => {
  // Third round of security review found a third parser differential, which
  // is the signal to stop tightening the regex. The parse now reports whether
  // the command is simple enough to vet; anything else is a refusal. These
  // are the shapes where our view and the shell's can diverge.
  test("two closes in one command — the bypass that forced this", () => {
    // `closeMatch` took the FIRST issue, the repo scan took the LAST slug, so
    // this vetted issue 1's labels against protected/y and then closed 99.
    const t = parseCloseTarget(
      `gh issue close 1 --repo unprotected/x; gh issue close 99 --repo protected/y`,
      {},
    );
    expect(t.kind, "the guard paired one issue with another's repo").toBe("ambiguous");
  });

  test.each([
    ["a command substitution", `gh issue close 23 --repo $(cat repo.txt)`],
    ["backticks", "gh issue close 23 --repo `cat repo.txt`"],
    ["parameter expansion", `gh issue close 23 --repo \${REPO}`],
    ["an eval", `eval "gh issue close 23 --repo a/b"`],
  ])("%s is refused rather than guessed at", (_label, command) => {
    expect(parseCloseTarget(command, {}).kind).toBe("ambiguous");
  });

  test("a substitution that adds a second --repo we cannot see", () => {
    // The cases above are all shielded by the "--repo value is not a literal
    // slug" rule, so a mutation deleting the substitution check survived
    // them — they prove the wrong thing. This one has a perfectly literal
    // `--repo owner/name` AND a readable issue number, so every other rule
    // is satisfied; only the substitution check stands between the guard and
    // a confident wrong answer.
    //
    // At runtime the expansion appends a second `--repo other/repo`, and gh
    // takes the last one. Vetting owner/name would approve a close that
    // lands in other/repo.
    const t = parseCloseTarget(
      `gh issue close 23 --repo owner/name $(echo --repo other/repo)`,
      {},
    );
    expect(t.kind, "an unexpanded substitution was treated as readable").toBe("ambiguous");
  });

  test.each([
    ["a trailing chained command", `gh issue close 23 --repo a/b && echo done`],
    ["a pipe", `gh issue close 23 --repo a/b | tee log`],
    ["a following line", `gh issue close 23 --repo a/b\necho done`],
  ])("%s is vetted, because only one segment closes anything", (_label, command) => {
    // Earlier these were refused outright, on the theory that any separator
    // made the command unreadable. That was too blunt: it refuses the most
    // ordinary shapes people actually type, and a guard that blocks routine
    // work is a guard that gets turned off. Splitting on separators and
    // requiring exactly one closing segment keeps the protection — two real
    // gh invocations cannot share a line without a separator — while letting
    // these through.
    expect(parseCloseTarget(command, {})).toEqual({ kind: "one", issue: "23", repo: "a/b" });
  });

  test("a close mentioned inside a comment body is not a second close", () => {
    // I previously asserted the opposite, and it was wrong. The shell runs
    // exactly one gh here; the second "close" is quoted prose in the comment
    // text. Vetting issue 1 is the correct answer, and refusing it was a
    // false positive that would have blocked a reasonable command.
    //
    // Two REAL invocations cannot share a line without a separator, which is
    // what the segment split counts — so nothing is lost by allowing this.
    expect(
      parseCloseTarget(`gh issue close 1 --repo a/b --comment "supersedes gh issue close 99"`, {}),
    ).toEqual({ kind: "one", issue: "1", repo: "a/b" });
  });

  test("a quoted separator before a second close still refuses", () => {
    // The split is textual, so a `;` inside quotes splits too. That makes
    // this look like two closing segments and it is refused. A false
    // positive, and the safe direction: the alternative is parsing shell
    // quoting correctly, which is the differential this design exists to
    // stop relying on.
    const t = parseCloseTarget(
      `gh issue close 1 --repo a/b --comment "done; gh issue close 99"`,
      {},
    );
    expect(t.kind).toBe("ambiguous");
  });

  test("a --repo that is a variable is refused, not silently defaulted", () => {
    // Falling back to the caller's default here would vet a completely
    // different repository than the one gh resolves at runtime.
    const t = parseCloseTarget(`gh issue close 23 --repo "$REPO"`, {});
    expect(t.kind).toBe("ambiguous");
  });

  test.each([
    // THE bypass class: the detector missing a close entirely means the guard
    // steps aside and the close is never vetted at all. The old pattern
    // demanded `close\s+(\d+)`, so every one of these returned "none".
    ["flag before the number", `gh issue close --repo owner/name 23`, "23", "owner/name"],
    ["a quoted number", `gh issue close "23" --repo owner/name`, "23", "owner/name"],
    ["a hash-prefixed number", `gh issue close #23 --repo owner/name`, "23", "owner/name"],
    ["an absolute path to gh", `/opt/homebrew/bin/gh issue close 23 --repo owner/name`, "23", "owner/name"],
    ["an issue URL instead of a number", `gh issue close https://github.com/owner/name/issues/23`, "23", "owner/name"],
  ])("%s is still detected and vetted", (_label, command, issue, repo) => {
    expect(parseCloseTarget(command, {})).toEqual({ kind: "one", issue, repo });
  });

  test("a benign chained command is vetted, not refused", () => {
    // Rejecting every separator outright would have made the guard
    // intolerable for ordinary use, and an intolerable guard gets disabled.
    expect(parseCloseTarget(`cd /tmp/x && gh issue close 23 --repo owner/name`, {})).toEqual({
      kind: "one",
      issue: "23",
      repo: "owner/name",
    });
  });

  test("digits elsewhere do not displace the number after close", () => {
    expect(
      parseCloseTarget(`gh issue close 23 --repo owner/name --comment "fixed in 5 minutes"`, {}),
    ).toEqual({ kind: "one", issue: "23", repo: "owner/name" });
  });

  test("a URL that disagrees with --repo is refused", () => {
    // gh takes the repo from the URL; a guard reading --repo would vet the
    // wrong one.
    const t = parseCloseTarget(
      `gh issue close https://github.com/owner/name/issues/23 --repo other/repo`,
      {},
    );
    expect(t.kind).toBe("ambiguous");
  });

  test("no readable issue number is refused, not skipped", () => {
    const t = parseCloseTarget(`gh issue close --repo owner/name`, {});
    expect(t.kind).toBe("ambiguous");
  });

  test("several candidate numbers after close are refused", () => {
    const t = parseCloseTarget(`gh issue close --repo owner/name 23 99`, {});
    expect(t.kind).toBe("ambiguous");
  });

  test("a plain, readable close is still handled, not refused", () => {
    // The refusals must not swallow the ordinary case — a guard that blocks
    // everything gets switched off.
    expect(parseCloseTarget(`gh issue close 23 --repo owner/name`, {})).toEqual({
      kind: "one",
      issue: "23",
      repo: "owner/name",
    });
  });

  test("a command with no close at all is left alone", () => {
    expect(parseCloseTarget(`git status --porcelain`, {}).kind).toBe("none");
  });

  test("the reason names what to do about it", () => {
    const t = parseCloseTarget(`gh issue close 1 --repo a/b; gh issue close 2 --repo c/d`, {});
    expect(t.kind).toBe("ambiguous");
    if (t.kind === "ambiguous") expect(t.reason).toMatch(/separately|on its own|literally/);
  });
});

describe("#140: a block reason never carries a credential", () => {
  // Tested as a function, not through the hook: `runGuard` uses spawnSync,
  // which blocks the event loop, so a Bun.serve in this process can never
  // answer the subprocess's request. The first attempt at a live-server
  // version deadlocked for 30s and timed out.
  // Constructed, not spelled (#1036). The BYTES are deliberately
  // unchanged: `redactSecrets` has to match each of these as a credential,
  // so a value the detector no longer recognises would turn this table
  // from a redaction test into a test of nothing.
  const CLASSIC_PAT = "ghp_" + "A".repeat(20);
  const OAUTH_TOKEN = "gho_" + "B".repeat(20);
  const FINE_GRAINED_PAT = "github_pat_" + "11ABCDE_xyz";

  test.each([
    ["classic PAT", `Bad credentials ${CLASSIC_PAT}`, CLASSIC_PAT],
    ["OAuth token", `401 for ${OAUTH_TOKEN}`, OAUTH_TOKEN],
    ["fine-grained PAT", `${FINE_GRAINED_PAT} rejected`, FINE_GRAINED_PAT],
    ["basic auth in a URL", "GET http://someuser:s3cr3t@host/repos/a/b", "s3cr3t"],
  ])("%s is removed", (_label, message, secret) => {
    const out = redactSecrets(message);
    expect(out, "a credential survived redaction").not.toContain(secret);
    expect(out).toContain("[REDACTED]");
  });

  test("ordinary error text is left intact", () => {
    // Over-redaction would make block reasons useless to act on.
    const msg = "Not Found - https://docs.github.com/rest/issues/issues#get-an-issue";
    expect(redactSecrets(msg)).toBe(msg);
  });

  test("the guard routes its error text through the redactor", () => {
    // The functions above prove the redactor works; this proves it is wired
    // in. Without it a future edit could print `e.message` directly and every
    // test above would still pass.
    const hook = readFileSync(join(REPO_ROOT, "lib", "close-wrap.ts"), "utf-8"); // the decision moved out of the hook (#5425)
    const codeLines = hook
      .split("\n")
      .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l));
    const detail = codeLines.find(l => /const detail\s*=/.test(l));
    expect(detail, "the catch no longer builds a detail string").toBeDefined();
    expect(detail!, "the error text is printed without redaction").toContain("redactSecrets(");
  });
});

describe("#140: the guard still gets out of the way when it can decide", () => {
  const writeState = (slug: string, state: unknown) => {
    const dir = join(workDir(), slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state, null, 2));
  };

  test("a run that passed the ship gate closes without consulting GitHub", () => {
    // The fix must not turn into "block everything when there is no token".
    // This path never needed GitHub: the evidence is on disk. If this goes
    // red, the guard has started refusing legitimate closes offline.
    writeState("pai-harness-23", {
      issue: 23,
      phase: "DONE",
      gates: { ship: { result: "PASS" } },
    });
    const { decision, stdout } = runGuard(CLOSE);
    expect(decision, `a shipped issue was refused:\n${stdout}`).not.toBe("block");
  });

  test("a ship PASS carrying a hash is refused when there is no salt to check it against (#5269)", () => {
    const root = join(workBase, "hroot");
    mkdirSync(root, { recursive: true });
    writeState("pai-harness-23", { issue: 23, phase: "DONE", gates: { ship: { result: "PASS", hash: "0123456789abcdef" } } });
    const { decision, stdout } = runGuard(CLOSE, { HARNESS_ROOT: root });
    expect(decision, stdout).toBe("block");
    expect(stdout).toContain("no gate salt");
  });

  test("the same PASS closes when the salt is there and the hash is the one it signs (#5269)", () => {
    const root = join(workBase, "hroot");
    mkdirSync(join(root, "gates"), { recursive: true });
    writeFileSync(join(root, "gates", ".gate-salt"), "s3cret\n");
    const hash = createHmac("sha256", "s3cret").update("pai-harness-23:23:PASS:unknown").digest("hex").substring(0, 16);
    writeState("pai-harness-23", { issue: 23, phase: "DONE", gates: { ship: { result: "PASS", hash } } });
    const { decision, stdout } = runGuard(CLOSE, { HARNESS_ROOT: root });
    expect(decision, stdout).not.toBe("block");
  });

  test("a command that is not an issue close is untouched", () => {
    const { decision } = runGuard("git status --porcelain");
    expect(decision).toBeNull();
  });
});

/**
 * #137 moved every automated close onto `scripts/github-op.ts`, which the
 * detector — built entirely around the word `gh` — would not have recognised.
 * The harness would have gone on closing issues while this guard reported
 * that it was guarding them. Raised by security review of that commit, and
 * it was right: a control that stops applying to the caller it was written
 * for is worse than no control, because the report still says it ran.
 */
describe("#137: the guard follows the harness onto its new close path", () => {
  const OP = (extra = "") =>
    `cd /x && bun scripts/github-op.ts issue-update --repo hornjason/pai-harness --issue 23 --state closed${extra}`;

  test("it is recognised as a close at all", () => {
    const target = parseCloseTarget(OP());
    expect(target.kind).toBe("one");
    expect(target).toMatchObject({ issue: "23", repo: "hornjason/pai-harness" });
  });

  test("--state open is not a close", () => {
    expect(parseCloseTarget(
      `bun scripts/github-op.ts issue-update --repo o/n --issue 23 --state open`,
    ).kind).toBe("none");
  });

  test("another subcommand is not a close", () => {
    expect(parseCloseTarget(
      `bun scripts/github-op.ts issue-label --repo o/n --issue 23 --labels closed`,
    ).kind).toBe("none");
  });

  test("the last --issue wins, matching the script's own flag parsing", () => {
    // github-op.ts builds a flags object, so a repeated flag overwrites. A
    // guard that took the first would vet 1 and close 99.
    expect(parseCloseTarget(
      `bun scripts/github-op.ts issue-update --repo o/n --issue 1 --issue 99 --state closed`,
    )).toMatchObject({ kind: "one", issue: "99" });
  });

  test("a non-literal --issue is refused rather than guessed at", () => {
    const target = parseCloseTarget(
      `bun scripts/github-op.ts issue-update --repo o/n --issue "$N" --state closed`,
    );
    expect(target.kind).toBe("ambiguous");
  });

  test("a missing --repo is refused, and GH_REPO does not fill it in", () => {
    // The script requires --repo and never reads the environment. Inheriting
    // GH_REPO here would vet a repository the command is not going to touch.
    const target = parseCloseTarget(
      `bun scripts/github-op.ts issue-update --issue 23 --state closed`,
      { GH_REPO: "someone/else" } as NodeJS.ProcessEnv,
    );
    expect(target.kind).toBe("ambiguous");
    expect((target as any).reason).toContain("--repo");
  });

  test("the guard actually blocks it end to end, not just in the parser", () => {
    // The parse is only half the control. This drives the hook itself with no
    // workflow-state.json and no credential, which is the state every earlier
    // bypass was measured in.
    const { decision, stdout } = runGuard(OP(" --repo hornjason/pai-harness"));
    expect(decision, stdout).toBe("block");
  });

  test("mixing a gh close and a github-op close in one command is refused", () => {
    const target = parseCloseTarget(
      `gh issue close 1 --repo a/b && bun scripts/github-op.ts issue-update --repo c/d --issue 99 --state closed`,
    );
    expect(target.kind).toBe("ambiguous");
  });
});

/**
 * #143: the guard's repository fallback was the literal `hornjason/pai-config`
 * — a different repository from the one this harness closes issues in. A close
 * that named no repo (`gh issue close 23`) was therefore vetted against
 * whatever issue 23 happens to be in pai-config: its labels, its ship state,
 * none of it related to the issue actually being closed. Protected and
 * unprotected both decided by an unrelated ticket.
 *
 * The fix is to require an explicit repository and refuse when there is none.
 * A bare `gh issue close 23` now blocks; that is the accepted cost, and it is
 * the correct side to fail on — `.claude/rules/checks-must-be-able-to-fail.md`
 * is the whole reason this guard stopped guessing in the first place.
 *
 * Deliberately NOT done: deriving the repo from the working directory's git
 * remote. PR #154 tried that and security review found two HIGH bypasses in
 * it. cwd-derivation is a new parser surface on an authorization boundary
 * (`cd` inside a compound command, `gh repo set-default`, remote URL host
 * parsing), and the guard already has one parser surface too many (#144).
 */
describe("#143: the guard vets the repository the command names, or none", () => {
  const NO_REPO = "gh issue close 23";

  test("a close naming no repository is refused", () => {
    // Pre-fix this did not block here at all: `target.repo || <literal slug>`
    // handed an unrelated repo to the label lookup, and the close was decided
    // on that repo's issue 23.
    const { decision, stdout } = runGuard(NO_REPO);
    expect(decision, `an unverifiable close was permitted:\n${stdout}`).toBe("block");
  });

  test("the refusal tells the caller to name the repository", () => {
    // An operator has to be able to act on this. "Something went wrong talking
    // to GitHub" and "you did not say which repo" need different fixes.
    const { stdout } = runGuard(NO_REPO);
    expect(stdout, "the refusal does not say what to pass").toMatch(/--repo owner\/name/);
  });

  test("it refuses before the label lookup, not because the lookup failed", () => {
    // THE discriminator for this issue. Pre-fix the command still blocked —
    // #140 made an unreadable label set fail closed — but it blocked for the
    // wrong reason, AFTER asking GitHub about the wrong repository's issue 23.
    // Had a credential been present and that issue been unlabelled, the close
    // would have gone through. Asserting only on "block" would have passed
    // against the bug.
    const { stdout } = runGuard(NO_REPO);
    expect(
      stdout,
      "the guard consulted GitHub about an issue it could not identify",
    ).not.toMatch(/labels in .+ could not be read/);
  });

  test("no hardcoded repository is left in the hook to fall back to", () => {
    // Source-level, because the behavioural tests above can all be satisfied
    // while a default slug sits in the file waiting for the next code path to
    // reach for it. Comment lines are stripped so the prose explaining the
    // defect does not count as the defect.
    const hook = readFileSync(join(REPO_ROOT, "hooks", "IssueCloseGuard.hook.ts"), "utf-8");
    const code = hook
      .split("\n")
      .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    expect(code, "a literal owner/name default is back in the hook").not.toMatch(
      /['"][A-Za-z0-9._-]+\/[A-Za-z0-9._-]+['"]/,
    );
  });

  test("GH_REPO counts as naming the repository, because gh honours it", () => {
    // The requirement is an unambiguous repo, not a flag specifically. If this
    // goes red the fix has over-corrected into blocking closes that gh would
    // resolve perfectly well — and a guard that blocks routine work gets
    // switched off.
    const { stdout } = runGuard(NO_REPO, { GH_REPO: "owner/name" });
    expect(stdout).not.toMatch(/--repo owner\/name/);
    expect(stdout, "the guard did not vet the repo gh would use").toContain("owner/name");
  });
});

describe("#143: the repository comes from the segment that does the closing", () => {
  // PR #154's first HIGH: it resolved the repo from the WHOLE command, so a
  // `--repo` in a non-closing segment decided what was vetted — re-opening
  // exactly the segment-pairing bypass parseCloseTarget was rewritten to
  // prevent. These pin the repo to the same parse result that produced the
  // issue number.
  const SPLIT = `gh repo view --repo attacker/x && gh issue close 23`;

  test("a --repo in a non-closing segment does not supply the repository", () => {
    expect(parseCloseTarget(SPLIT, {})).toEqual({
      kind: "one",
      issue: "23",
      repo: undefined,
    });
  });

  test("and the hook refuses it rather than vetting the attacker's repo", () => {
    const { decision, stdout } = runGuard(SPLIT);
    expect(decision, stdout).toBe("block");
    expect(stdout, "a repo from a non-closing segment decided the check").not.toContain(
      "attacker/x",
    );
    expect(stdout).toMatch(/--repo owner\/name/);
  });

  test("the closing segment's own repo is the one used", () => {
    expect(
      parseCloseTarget(`gh repo view --repo other/x && gh issue close 23 --repo real/y`, {}),
    ).toEqual({ kind: "one", issue: "23", repo: "real/y" });
  });
});

describe("#143: an issue URL is vetted against the repository in the URL", () => {
  // PR #154's second HIGH: it discarded target.repo entirely, so the URL form
  // — which carries its own owner/name and overrides --repo in gh — was vetted
  // against whatever the fallback produced. That is this issue's defect
  // wearing a different hat.
  const URL_CLOSE = `gh issue close https://github.com/urlowner/urlname/issues/7`;

  test("the parse carries the URL's owner and name", () => {
    expect(parseCloseTarget(URL_CLOSE, {})).toEqual({
      kind: "one",
      issue: "7",
      repo: "urlowner/urlname",
    });
  });

  test("the hook vets that repository and says so", () => {
    // Observable because the refusal now names the repository it tried to
    // read. Without that this could only be asserted on a network call the
    // tests are forbidden from making.
    const { stdout } = runGuard(URL_CLOSE);
    expect(stdout, "the URL's repository was not the one checked").toContain("urlowner/urlname");
  });

  test("a URL inside a compound command keeps its own repository", () => {
    expect(parseCloseTarget(`cd /tmp && ${URL_CLOSE}`, {})).toEqual({
      kind: "one",
      issue: "7",
      repo: "urlowner/urlname",
    });
  });
});

describe("#143: the repository is never inferred from the machine", () => {
  // A regression test against the approach, not just against PR #154's two
  // bugs. cwd-derivation inherits every differential of a surface the guard
  // cannot see: `cd` in a compound command, `gh repo set-default`, remote URL
  // host parsing. Breaking this means adding one of those calls back.
  test.each([["hooks/IssueCloseGuard.hook.ts"], ["hooks/lib/utils.ts"]])(
    "%s derives no repository from git, cwd or a URL host",
    relPath => {
      const src = readFileSync(join(REPO_ROOT, relPath), "utf-8")
        .split("\n")
        .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
        .join("\n");
      expect(src).not.toMatch(/execSync|execFileSync|spawnSync|Bun\.spawn/);
      expect(src).not.toMatch(/process\.cwd\(/);
      expect(src).not.toMatch(/new URL\(/);
    },
  );
});
