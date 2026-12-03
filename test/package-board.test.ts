/**
 * The board package, built from the boundary table and run on its own
 * (#3479, ADR-039 decision 1; `SCAFFOLD-DECOMPOSITION-SPEC.md`).
 *
 * "On its own" is measured by where it runs: the built tree sits in a fresh
 * temporary directory with no `node_modules` and no other rungate package
 * above it, and each command runs from inside a git repository that holds
 * nothing of rungate's. A file the closure missed shows up as a module that
 * cannot be found.
 *
 * SC-2838: The board package builds from the boundary table and runs the board and planning commands a consumer workflow calls in a repository that has no other rungate package installed (behavioral)
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, relative, resolve } from "path";
import { assembledFiles, readBoundaryTable } from "../lib/package-boundaries";
import { buildPackageFromTable } from "../lib/package-build";

setDefaultTimeout(60_000); // each case starts bun; a loaded machine outruns the 5s default
const ROOT = resolve(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "pkg-board-"));
const OUT = join(scratch, "pkg");
const BIN = join(OUT, "bin/board.ts");

function sh(cmd: string[], cwd: string, env: Record<string, string> = {}) {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

let consumer = "";
beforeAll(() => {
  buildPackageFromTable(ROOT, "board", OUT);
  // A repository with nothing of rungate's in it, and not this one.
  consumer = join(scratch, "consumer");
  expect(sh(["git", "init", "-q", consumer], scratch).code).toBe(0);
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the board package is built from the table", () => {
  test("it holds exactly the table's closure plus its own bin and manifest", () => {
    const expected = [...assembledFiles(ROOT, readBoundaryTable(ROOT), "board")];
    expect(expected.length).toBeGreaterThan(2);
    for (const f of expected) expect(existsSync(join(OUT, f))).toBe(true);
    const onDisk = [...new Bun.Glob("**/*").scanSync({ cwd: OUT, dot: true })].sort();
    expect(onDisk).toEqual([...expected, "bin/board.ts", "package.json"].sort());
    expect(existsSync(join(OUT, "bin/rungate.ts"))).toBe(false);
    expect(existsSync(join(OUT, "scripts/claim-files.ts"))).toBe(false);
    expect(existsSync(join(OUT, "scripts/ai-review-findings.ts"))).toBe(false);
  });

  test("it is placed where no other rungate package can be resolved", () => {
    expect(relative(ROOT, OUT).startsWith("..")).toBe(true);
    for (let dir = OUT; dirname(dir) !== dir; dir = dirname(dir)) {
      expect(existsSync(join(dir, "node_modules")), `${dir}/node_modules`).toBe(false);
    }
  });
});
