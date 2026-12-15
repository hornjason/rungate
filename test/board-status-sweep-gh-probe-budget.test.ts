/**
 * #4668 — the BS-28 credentialless case outlives the two `gh` calls it makes.
 *
 * `test/board-status-sweep.test.ts` runs `gh auth token` and then `gh auth
 * status`, each allowed 15,000 ms, inside a case that declared no timeout and so
 * got bun's 5,000 ms default: the case was killed before either call's own
 * budget could fire (CI runs 48082733005 and 49385389043). The rule is #550's,
 * in `lib/gate-timeouts.ts`: each layer must strictly outlive the one inside it.
 *
 * Case 1 is the premise: a slow `gh` that holds no login takes longer, for two
 * calls, than bun's default. Case 2 runs the real case alone, in a child
 * `bun test`, with that slow stub first on PATH, and wants it to pass.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

setDefaultTimeout(30_000);

const BUN_DEFAULT_TIMEOUT_MS = 5_000;
const STUB_SLEEP_SECONDS = 3;
const CHILD_BUDGET_MS = 60_000;
const CASE_BUDGET_MS = 70_000;

/** A `gh` that sleeps, prints nothing and exits 1: a slow machine holding no login. */
function slowGhDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "board-sweep-slow-gh-"));
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/bin/sh\nsleep ${STUB_SLEEP_SECONDS}\nexit 1\n`);
  chmodSync(gh, 0o755);
  return dir;
}

describe("#4668: the BS-28 credentialless case outlives its two gh calls", () => {
  test("premise: two slow gh calls in a row take longer than bun's default timeout", () => {
    const dir = slowGhDir();
    try {
      const env = { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` };
      const started = performance.now();
      const a = spawnSync("gh", ["auth", "token"], { encoding: "utf-8", env });
      const b = spawnSync("gh", ["auth", "status"], { encoding: "utf-8", env });
      const took = performance.now() - started;
      expect(a.status).toBe(1);
      expect(b.status).toBe(1);
      expect(a.stdout.length + b.stdout.length).toBe(0);
      expect(took, `two stub calls took ${Math.round(took)} ms`).toBeGreaterThan(BUN_DEFAULT_TIMEOUT_MS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    "the credentialless case passes under a slow gh that holds no login",
    () => {
      const dir = slowGhDir();
      try {
        const env = { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` };
        const r = spawnSync(
          process.execPath,
          ["test", "test/board-status-sweep.test.ts", "-t", "credentialless child holds no gh login"],
          { encoding: "utf-8", env, cwd: join(import.meta.dir, ".."), timeout: CHILD_BUDGET_MS },
        );
        const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
        expect(r.error, `could not run the child: ${r.error}\n${out}`).toBeUndefined();
        expect(out).not.toContain("timed out after");
        expect(out).toMatch(/\b1 pass\b/);
        expect(out).toMatch(/\b0 fail\b/);
        expect(r.status, out).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    CASE_BUDGET_MS,
  );
});
