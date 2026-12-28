import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { workStoreRoot } from "../lib/paths.ts";

/**
 * #5269: where an install's gate salt lives. Every case here mints or plants a
 * salt, so the run is pinned to a scratch directory first: `RUNGATE_WORK_DIR`,
 * `HARNESS_ROOT` and `HOME` all point inside one `mkdtemp`, and the sandbox
 * assertion below runs before any case that could write.
 */

const saved: Record<string, string | undefined> = {};
const KEYS = ["RUNGATE_WORK_DIR", "HARNESS_ROOT", "HOME"] as const;
let SANDBOX = "";

beforeAll(() => {
  SANDBOX = realpathSync(mkdtempSync(join(tmpdir(), "paths-gate-salt-")));
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.HOME = join(SANDBOX, "home");
  process.env.RUNGATE_WORK_DIR = join(SANDBOX, "work");
  process.env.HARNESS_ROOT = join(SANDBOX, "harness");
});

afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  if (SANDBOX) rmSync(SANDBOX, { recursive: true, force: true });
});

describe("#5269 sandbox", () => {
  test("the work store resolves inside the scratch directory, never the real home", () => {
    expect(SANDBOX.length).toBeGreaterThan(5);
    expect(workStoreRoot().startsWith(SANDBOX + sep)).toBe(true);
    expect(process.env.HARNESS_ROOT!.startsWith(SANDBOX + sep)).toBe(true);
    expect(process.env.HOME!.startsWith(SANDBOX + sep)).toBe(true);
  });
});
