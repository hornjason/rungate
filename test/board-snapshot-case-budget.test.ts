/**
 * #4701 — the board-snapshot cases outlive one slow git call.
 *
 * `test/board-snapshot.test.ts` runs the producer with no git runner, so every
 * run asks git about the real checkout (about 100 processes per run). On a
 * loaded machine one case takes more than bun's 5,000 ms default and is killed
 * while correct. The inner layer is one git call's own bound,
 * `GIT_TIMEOUT_MS` (30,000 ms); the case budget must strictly outlive it
 * (#550's rule, applied to the board-sweep suite by #4668).
 *
 * The check: put a `git` wrapper first on PATH whose first call waits 6 s
 * (past bun's default, inside `GIT_TIMEOUT_MS`), then run the CUT case in a
 * child `bun test`. The wait is one process, so the run costs about the same
 * on an idle machine and a loaded one.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, join } from "path";
import { GIT_TIMEOUT_MS } from "../scripts/board-snapshot";

const CHILD_BUDGET_MS = 120_000;
setDefaultTimeout(CHILD_BUDGET_MS + 30_000);

const ROOT = join(import.meta.dir, "..");
const BUN_DEFAULT_TIMEOUT_MS = 5_000;
const FIRST_CALL_WAIT_S = 6;
const CASE = "a CUT list refuses on EITHER paged connection";

let dir = "";
let logPath = "";
let childOut = "";
let childStatus: number | null = null;

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "rg-4701-")));
  logPath = join(dir, "git-calls.log");
  const realGit = spawnSync("which", ["git"], { encoding: "utf-8" }).stdout.trim();
  const bin = join(dir, "bin");
  spawnSync("mkdir", ["-p", bin]);
  writeFileSync(
    join(bin, "git"),
    [
      "#!/bin/sh",
      `if mkdir "${dir}/first" 2>/dev/null; then sleep ${FIRST_CALL_WAIT_S}; fi`,
      `echo call >> "${logPath}"`,
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "git"), 0o755);
  const r = spawnSync("bun", ["test", "test/board-snapshot.test.ts", "-t", CASE], {
    cwd: ROOT,
    encoding: "utf-8",
    timeout: CHILD_BUDGET_MS,
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
  });
  childStatus = r.status;
  childOut = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("#4701: board-snapshot case budget", () => {
  test("premise: the first git call outlasts bun's default and is inside GIT_TIMEOUT_MS, and the case reached git through PATH", () => {
    expect(FIRST_CALL_WAIT_S * 1000).toBeGreaterThan(BUN_DEFAULT_TIMEOUT_MS);
    expect(FIRST_CALL_WAIT_S * 1000).toBeLessThan(GIT_TIMEOUT_MS);
    expect(childStatus, `the child did not finish: ${childOut.slice(-500)}`).not.toBeNull();
    const calls = readFileSync(logPath, "utf-8").split("\n").filter(Boolean).length;
    expect(calls).toBeGreaterThan(1);
  });

  test("the CUT case passes with its first git call taking 6 s, and is never timed out", () => {
    expect(childOut).not.toContain("timed out after");
    expect(childOut).toMatch(/\b1 pass\b/);
    expect(childOut).toMatch(/\b0 fail\b/);
    expect(childStatus).toBe(0);
  });
});
