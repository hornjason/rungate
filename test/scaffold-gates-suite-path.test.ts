/**
 * #3807 / SC-83: the folder `rungate scaffold --fix` writes the conformity
 * suite to is the folder the generated `gates.yml` (and the pre-push hook)
 * run it from. On a repo with no `test/` folder the suite used to land in
 * `tests/` while `gates.yml` ran `bun test test/scaffold-conformity.test.ts`,
 * so a fresh consumer's first pull request read `gates: fail` with "The
 * following filters did not match any test files".
 *
 * The case runs the real CLI on an empty temporary repo, then reads the
 * path out of the generated workflow and asks the filesystem for it — it
 * does not assert on a constant, so it fails if either side moves alone.
 */
import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { spawnSync } from "child_process";
import { PRE_PUSH_SUITE } from "../lib/scaffold/pre-push-hook";

const ROOT = resolve(import.meta.dir, "..");
const SUITE_RUN = /bun test (\S*scaffold-conformity\.test\.ts)/;

function scaffoldFresh(): string {
  const dir = mkdtempSync(join(tmpdir(), "rungate-suite-path-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fresh-consumer", scripts: { test: "bun test" } }));
  const run = spawnSync("git", ["init", "-q"], { cwd: dir });
  expect(run.status).toBe(0);
  const res = spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "scaffold", dir, "--fix"], {
    cwd: dir,
    encoding: "utf8",
  });
  // Observed running: a scaffold that died early would also leave no suite.
  expect(existsSync(join(dir, ".github", "workflows", "gates.yml"))).toBe(true);
  expect(res.status === 0 || res.status === 1).toBe(true);
  return dir;
}

test("SC-83: the suite sits at the path gates.yml runs, on a repo with no test/ folder", () => {
  const dir = scaffoldFresh();
  try {
    const gates = readFileSync(join(dir, ".github", "workflows", "gates.yml"), "utf8");
    const named = SUITE_RUN.exec(gates);
    expect(named).not.toBeNull();
    expect(existsSync(join(dir, named![1]))).toBe(true);
    // The pre-push hook names the same file.
    expect(PRE_PUSH_SUITE).toBe(named![1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
