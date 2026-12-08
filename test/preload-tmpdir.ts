/**
 * Test preload (#4086): one directory owns every temp dir a test run makes.
 *
 * rungate's tests call `mkdtemp(join(tmpdir(), …))` 1,383 times in 610 files and
 * almost none removes what it made. macOS never clears `$TMPDIR`, so on a fleet
 * laptop it grew to 921,328 entries (2026-12-08), and a `bun` start under it took
 * 10-19 s against 0.5-0.7 s after a sweep: a local run's timeouts then described
 * the folder, not the tree (SUCCESS.md Claim 2).
 *
 * This file is named in `bunfig.toml`'s `[test] preload`. It makes a fresh
 * directory under the real temp root, points `process.env.TMPDIR` at it before any
 * test file loads, and removes it when the run ends. MEASURED on bun 1.3.14:
 * `os.tmpdir()` is read from `TMPDIR` at each call, not cached at startup, so a
 * test's `mkdtempSync(join(tmpdir(), …))` lands inside the run's directory, and a
 * child process the test spawns inherits the variable.
 *
 * Removal runs from a global `afterAll` and, as a backstop for a run that ends
 * without one, from the process `exit` event. A run killed by a signal still
 * leaves its one directory: one, not thousands.
 *
 * CI is unchanged in effect: a runner's temp folder is thrown away with the
 * runner, and this costs one `mkdtemp` and one `rm` per run.
 */

import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/** The prefix of the per-run directory; test/preload-tmpdir.test.ts spells the same string. */
const RUN_DIR_PREFIX = "rungate-test-run-";

const realRoot = tmpdir();
const runDir = mkdtempSync(join(realRoot, RUN_DIR_PREFIX));
process.env.TMPDIR = runDir;

let removed = false;
function removeRunDir(): void {
  if (removed) return;
  removed = true;
  try {
    rmSync(runDir, { recursive: true, force: true });
  } catch {
    // A directory that cannot be removed is left for the OS, as before.
  }
}

afterAll(removeRunDir);
process.on("exit", removeRunDir);
