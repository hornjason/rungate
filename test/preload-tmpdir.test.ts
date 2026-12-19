/**
 * #4086: one preload owns a per-run TMPDIR, and removes it when the run ends.
 *
 * Four tests, three readings:
 *  1. bun does not cache `os.tmpdir()`: once the preload has set TMPDIR,
 *     `tmpdir()` and `mkdtempSync(join(tmpdir(), …))` land under the run's directory.
 *  2. `bunfig.toml`'s `[test] preload` names the file. Removing that line turns
 *     reading 1 red, and the bunfig reading below.
 *  3. A child `bun test` of a fixture file that makes a temp dir and never removes
 *     it leaves nothing behind. The control run, the same fixture under a bunfig
 *     with no preload, DOES leave the directory, so the observation can see a leak.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join } from "path";

// Spelled here, never imported: importing test/preload-tmpdir.ts would run it, and
// the TMPDIR readings below would then pass with the bunfig line removed.
const RUN_DIR_PREFIX = "rungate-test-run-";

const REPO = join(import.meta.dir, "..");
const PRELOAD = join(import.meta.dir, "preload-tmpdir.ts");

describe("#4086: the per-run TMPDIR", () => {
  test("bunfig.toml names the preload under [test]", () => {
    const bunfig = readFileSync(join(REPO, "bunfig.toml"), "utf8");
    const testBlock = bunfig.slice(bunfig.indexOf("[test]"));
    // First in the list: preload-live-login.ts (#4919) puts its folders under this run's TMPDIR.
    expect(testBlock).toMatch(/^preload\s*=\s*\[\s*"\.\/test\/preload-tmpdir\.ts"\s*[,\]]/m);
  });

  test("tmpdir() and mkdtempSync(join(tmpdir(), …)) return a path under the run's directory", () => {
    const runDir = process.env.TMPDIR ?? "";
    expect(basename(runDir), "TMPDIR is not the preload's directory: is the preload line in bunfig.toml?").toStartWith(
      RUN_DIR_PREFIX,
    );
    expect(existsSync(runDir)).toBe(true);
    expect(tmpdir()).toBe(runDir);
    const made = mkdtempSync(join(tmpdir(), "rungate-4086-probe-"));
    try {
      expect(dirname(made)).toBe(runDir);
    } finally {
      rmSync(made, { recursive: true, force: true });
    }
  });

  /** Run a fixture test file that leaks a mkdtemp; return where it said it ran. */
  function runFixture(withPreload: boolean): { runDir: string; leaked: string } {
    // The fixture root is under this run's directory, so this run's preload removes
    // it; the child's TMPDIR is the root, so the control's leak lands inside it too.
    const root = mkdtempSync(join(tmpdir(), "rungate-4086-fixture-"));
    const record = join(root, "record.json");
    writeFileSync(join(root, "bunfig.toml"), withPreload ? `[test]\npreload = ["${PRELOAD}"]\n` : "[test]\ntimeout = 5000\n");
    writeFileSync(
      join(root, "leak.test.ts"),
      [
        'import { test } from "bun:test";',
        'import { mkdtempSync, writeFileSync } from "fs";',
        'import { tmpdir } from "os";',
        'import { join } from "path";',
        'test("leaks a temp dir", () => {',
        '  const leaked = mkdtempSync(join(tmpdir(), "rungate-4086-leak-"));',
        `  writeFileSync(${JSON.stringify(record)}, JSON.stringify({ runDir: tmpdir(), leaked }));`,
        "});",
        "",
      ].join("\n"),
    );
    const r = Bun.spawnSync([process.execPath, "test", "leak.test.ts"], { cwd: root, env: { ...process.env, TMPDIR: root } });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return JSON.parse(readFileSync(record, "utf8"));
  }

  test("a child run's leaked temp dir is gone when it ends", () => {
    const { runDir, leaked } = runFixture(true);
    expect(basename(runDir)).toStartWith(RUN_DIR_PREFIX);
    expect(dirname(leaked)).toBe(runDir);
    expect(existsSync(leaked), "the leaked dir survived the run").toBe(false);
    expect(existsSync(runDir), "the run's directory survived the run").toBe(false);
  }, 30_000);

  test("control: the same fixture with no preload leaves its dir behind", () => {
    const { runDir, leaked } = runFixture(false);
    try {
      expect(basename(runDir)).not.toStartWith(RUN_DIR_PREFIX);
      expect(existsSync(leaked), "the fixture no longer leaks, so the check above proves nothing").toBe(true);
    } finally {
      rmSync(dirname(leaked), { recursive: true, force: true });
    }
  }, 30_000);
});
