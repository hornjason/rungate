/**
 * #3660: the AI review job's finding-ledger rows land under RUNNER_TEMP, never
 * in the runner's HOME, where the outside-the-checkout guard failed the job for
 * rungate's own write.
 *
 * Two readings, both executed: the prepare step exports the ledger path to
 * GITHUB_ENV, and a process given that environment writes its row there and
 * leaves HOME/.rungate absent. The control is the same process without the
 * export, which does write into HOME — so a green here is not a test that
 * could not see HOME.
 *
 * What the break was: deleting the `GITHUB_ENV` line from `buildPrepareScript`
 * makes the first test fail (no export) and the second fail (the row lands in
 * HOME).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AI_REVIEW_LEDGER_BASENAME,
  AI_REVIEW_LEDGER_ENV,
  buildPrepareScript,
} from "../lib/scaffold/ai-review-step";

const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "rg-3660-"));
  scratch.push(root);
  const home = join(root, "home");
  const temp = join(root, "temp");
  mkdirSync(home);
  mkdirSync(temp);
  const outputFile = join(root, "github-output");
  const envFile = join(root, "github-env");
  writeFileSync(outputFile, "");
  writeFileSync(envFile, "");
  return { root, home, temp, outputFile, envFile };
}

function runPrepare(f: ReturnType<typeof fixture>) {
  const script = join(f.root, "prepare.sh");
  writeFileSync(script, buildPrepareScript());
  const r = Bun.spawnSync(["bash", "-e", script], {
    cwd: f.home,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: f.home,
      RUNNER_TEMP: f.temp,
      GITHUB_RUN_ID: "1",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_OUTPUT: f.outputFile,
      GITHUB_ENV: f.envFile,
    },
  });
  expect(r.exitCode, new TextDecoder().decode(r.stderr)).toBe(0);
  return readFileSync(f.envFile, "utf-8");
}

/** Append one ledger row the way a later step does: through `recordAdjudication`. */
function writeRow(home: string, env: Record<string, string>) {
  const probe = join(home, "row.ts");
  writeFileSync(
    probe,
    `import { recordAdjudication } from ${JSON.stringify(join(import.meta.dir, "..", "lib", "issue-filing-gate"))};
process.exit(recordAdjudication({ at: "t", run: "r", key: null, verdict: "x" } as never) ? 0 : 3);`,
  );
  return Bun.spawnSync([process.execPath, probe], {
    cwd: home,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, ...env },
  });
}

describe("#3660: the ledger lands under RUNNER_TEMP", () => {
  test("the prepare step exports the ledger path under RUNNER_TEMP to GITHUB_ENV", () => {
    const f = fixture();
    const exported = runPrepare(f);
    expect(exported).toContain(`${AI_REVIEW_LEDGER_ENV}=${f.temp}/${AI_REVIEW_LEDGER_BASENAME}\n`);
  });

  test("a row written with that environment leaves HOME/.rungate absent", () => {
    const f = fixture();
    const exported = runPrepare(f);
    const ledger = new RegExp(`^${AI_REVIEW_LEDGER_ENV}=(.*)$`, "m").exec(exported)?.[1] ?? "";
    expect(ledger).not.toBe("");

    const r = writeRow(f.home, { [AI_REVIEW_LEDGER_ENV]: ledger });
    expect(r.exitCode, new TextDecoder().decode(r.stderr)).toBe(0);
    expect(existsSync(ledger), "the row did not land at the exported path").toBe(true);
    expect(existsSync(join(f.home, ".rungate")), "HOME was written").toBe(false);
  });

  test("control: without the export the same row lands in HOME/.rungate", () => {
    const f = fixture();
    const r = writeRow(f.home, {});
    expect(r.exitCode, new TextDecoder().decode(r.stderr)).toBe(0);
    expect(existsSync(join(f.home, ".rungate", "finding-ledger.jsonl"))).toBe(true);
  });
});
