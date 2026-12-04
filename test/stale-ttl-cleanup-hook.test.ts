/**
 * #3658: StaleTTLCleanup on a fleet's SessionStart.
 *
 * Two properties, both observed by running the hook as a child process:
 *   1. RUNGATE_SKIP_SESSION_CLEANUP=1 does only the cheap TTL file checks. The
 *      worktree sweep, scratch cleanup, branch pruning and stranded-branch
 *      push do not start, one log line says so, and the run is fast.
 *      Without the variable the sweep still spawns.
 *   2. A run past the hook's own bound stops and logs that it stopped, instead
 *      of running into the 600 s SessionStart timeout and being cancelled
 *      silently.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { execFileSync, spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import { boundMs, DEFAULT_BOUND_MS } from "../lib/session-cleanup-guard";

setDefaultTimeout(90_000);
const HOOK = join(import.meta.dir, "..", "hooks", "StaleTTLCleanup.hook.ts");
const scratch: string[] = [];
afterAll(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });

/** A HOME with a log dir, a work dir that exists, and a git repo with one commit to launch from. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "stale-ttl-hook-"));
  scratch.push(root);
  const home = join(root, "home");
  const work = join(root, "work");
  const repo = join(root, "repo");
  for (const d of [join(home, ".claude", "state"), work, repo]) mkdirSync(d, { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-C", repo, ...a], { stdio: "pipe" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "init");
  // A sweep over a repository with one worktree has nothing to say, and says nothing. A second
  // worktree gives it a row to read, so a spawned sweep leaves its `WORKTREE sweep` line in the log.
  git("worktree", "add", "-q", "-b", "side", join(root, "side"));
  return { root, home, work, repo, log: join(home, ".claude", "state", "stale-cleanup.log") };
}

function runHook(fx: ReturnType<typeof fixture>, env: Record<string, string>, path = process.env.PATH!) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [HOOK], {
    cwd: fx.repo,
    encoding: "utf-8",
    timeout: 60_000,
    env: { PATH: path, HOME: fx.home, RUNGATE_WORK_DIR: fx.work, ...env },
  });
  return { ...r, ms: Date.now() - started };
}

const readLog = (fx: ReturnType<typeof fixture>) => (existsSync(fx.log) ? readFileSync(fx.log, "utf-8") : "");

async function waitForLog(fx: ReturnType<typeof fixture>, needle: RegExp, ms: number): Promise<string> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const text = readLog(fx);
    if (needle.test(text)) return text;
    await new Promise(r => setTimeout(r, 250));
  }
  return readLog(fx);
}

describe("#3658: RUNGATE_SKIP_SESSION_CLEANUP", () => {
  test("set: no sweep is spawned, one line says what was skipped and why, and the run is fast", async () => {
    const fx = fixture();
    const r = runHook(fx, { RUNGATE_SKIP_SESSION_CLEANUP: "1" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Stale TTL cleanup");
    // Give a wrongly-spawned detached sweep time to write its line.
    await new Promise(res => setTimeout(res, 4_000));
    const log = readLog(fx);
    expect(log).not.toMatch(/WORKTREE sweep/);
    const skipLines = log.split("\n").filter(l => /SESSION cleanup skipped/.test(l));
    expect(skipLines.length).toBe(1);
    expect(skipLines[0]).toContain("RUNGATE_SKIP_SESSION_CLEANUP");
    for (const what of ["worktree sweep", "scratch cleanup", "branch pruning"]) expect(skipLines[0]).toContain(what);
    expect(r.ms).toBeLessThan(5_000);
  });

  test("unset: the sweep still spawns", async () => {
    const fx = fixture();
    const r = runHook(fx, {});
    expect(r.status).toBe(0);
    const log = await waitForLog(fx, /WORKTREE sweep/, 40_000);
    expect(log).toMatch(/WORKTREE sweep/);
    expect(log).not.toMatch(/SESSION cleanup skipped/);
  });

  test("0 and the empty string do not skip", async () => {
    for (const v of ["0", ""]) {
      const fx = fixture();
      runHook(fx, { RUNGATE_SKIP_SESSION_CLEANUP: v });
      expect(await waitForLog(fx, /WORKTREE sweep/, 40_000)).toMatch(/WORKTREE sweep/);
    }
  });
});

describe("#3658: the bound is read safely", () => {
  test("a positive override at or under the default is used; anything else is the default", () => {
    const B = "RUNGATE_SESSION_CLEANUP_BOUND_MS";
    expect(boundMs({ [B]: "1500" })).toBe(1500);
    for (const bad of [undefined, "", "0", "-5", "abc", "1.5", "3000000000"]) expect(boundMs({ [B]: bad })).toBe(DEFAULT_BOUND_MS);
    expect(DEFAULT_BOUND_MS).toBeLessThan(600_000);
  });
});

describe("#3658: the hook stops at its own bound", () => {
  test("a git that hangs is cut off at the bound, with a log line, long before 600 s", () => {
    const fx = fixture();
    const bin = join(fx.root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexec /bin/sleep 25\n");
    chmodSync(join(bin, "git"), 0o755);
    const r = runHook(fx, { RUNGATE_SESSION_CLEANUP_BOUND_MS: "1500" }, `${bin}:/usr/bin:/bin`);
    expect(r.ms).toBeLessThan(15_000);
    const stopped = readLog(fx).split("\n").filter(l => /SESSION cleanup stopped/.test(l));
    expect(stopped.length).toBe(1);
    expect(stopped[0]).toContain("1500");
  });

  test("a run inside the bound logs nothing about stopping", () => {
    const fx = fixture();
    runHook(fx, { RUNGATE_SKIP_SESSION_CLEANUP: "1", RUNGATE_SESSION_CLEANUP_BOUND_MS: "30000" });
    expect(readLog(fx)).not.toMatch(/SESSION cleanup stopped/);
  });
});
