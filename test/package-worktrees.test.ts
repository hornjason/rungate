/**
 * The worktrees package, built from the boundary table and run on its own
 * (#3477, ADR-039 decision 1; `SCAFFOLD-DECOMPOSITION-SPEC.md`).
 *
 * "On its own" is measured by where it runs: the built tree sits in a fresh
 * temporary directory with no `node_modules` and no other rungate package
 * above it, and each command runs from inside a repository that is not this
 * one. A file the closure missed shows up as a module that cannot be found.
 *
 * What was broken to make it fail: the last case deletes one file the closure
 * reaches (`lib/file-claims.ts`) from the built tree, and `claim-files` stops
 * running with `Cannot find module`, so the green cases are green because the
 * file was there.
 *
 * SC-2835: The worktrees package builds from the boundary table and runs claim-files and verify-merge-ref in a directory where no other rungate package is installed (behavioral)
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, relative, resolve } from "path";
import { assembledFiles, readBoundaryTable } from "../lib/package-boundaries";
import { buildPackageFromTable } from "../lib/package-build";

setDefaultTimeout(60_000); // each case shells out to git several times; a loaded machine outruns the 5s default
const ROOT = resolve(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "pkg-worktrees-"));
const OUT = join(scratch, "pkg");
const BIN = join(OUT, "bin/worktrees.ts");

function sh(cmd: string[], cwd: string, env: Record<string, string> = {}) {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const git = (cwd: string, ...args: string[]) => {
  const r = sh(["git", ...args], cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
};

/** A clone of an empty bare origin with a claims registry pushed to main: nothing of rungate's in it. */
function consumerRepo(): string {
  const origin = join(scratch, "origin.git");
  git(scratch, "init", "-q", "--bare", "-b", "main", origin);
  const work = join(scratch, "consumer");
  git(scratch, "clone", "-q", origin, work);
  git(scratch, "-C", work, "config", "user.email", "t@example.com");
  git(scratch, "-C", work, "config", "user.name", "t");
  mkdirSync(join(work, "specs"));
  writeFileSync(join(work, "specs/file-claims.json"), '{"claims":[]}\n');
  git(work, "add", ".");
  git(work, "commit", "-qm", "init");
  git(work, "push", "-q", "origin", "main");
  git(work, "remote", "set-head", "origin", "-a");
  return work;
}

let consumer = "";
beforeAll(() => {
  buildPackageFromTable(ROOT, "worktrees", OUT);
  consumer = consumerRepo();
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the worktrees package is built from the table", () => {
  test("it holds exactly the table's closure plus its own bin and manifest", () => {
    const expected = [...assembledFiles(ROOT, readBoundaryTable(ROOT), "worktrees")];
    expect(expected.length).toBeGreaterThan(2);
    for (const f of expected) expect(existsSync(join(OUT, f))).toBe(true);
    const onDisk = [...new Bun.Glob("**/*").scanSync({ cwd: OUT, dot: true })].sort();
    expect(onDisk).toEqual([...expected, "bin/worktrees.ts", "package.json"].sort());
    expect(existsSync(join(OUT, "bin/worktrees.ts"))).toBe(true);
    expect(existsSync(join(OUT, "package.json"))).toBe(true);
    // Another command's script is not in it: the table, not a copy of the repo, decides.
    expect(existsSync(join(OUT, "scripts/board-mirror.ts"))).toBe(false);
    expect(existsSync(join(OUT, "bin/rungate.ts"))).toBe(false);
  });

  test("it is placed where no other rungate package can be resolved", () => {
    expect(relative(ROOT, OUT).startsWith("..")).toBe(true);
    for (let dir = OUT; dirname(dir) !== dir; dir = dirname(dir)) {
      expect(existsSync(join(dir, "node_modules")), `${dir}/node_modules`).toBe(false);
    }
  });
});

describe("it runs claim-files and verify-merge-ref on its own", () => {
  test("claim-files claims a path and reads it back from the registry", () => {
    const claim = sh([process.execPath, BIN, "claim-files", "--claim", "lib/a.ts", "--owner", "w/t", "--issue", "1"], consumer);
    expect(claim.err).toBe("");
    expect(claim.code).toBe(0);
    expect(claim.out).toContain("claimed 1 path(s) for w/t");
    git(consumer, "add", "specs/file-claims.json");
    git(consumer, "commit", "-qm", "claim");
    git(consumer, "push", "-q", "origin", "main");
    const list = sh([process.execPath, BIN, "claim-files", "--list"], consumer);
    expect(list.code).toBe(0);
    expect(list.out).toContain("w/t");
    expect(list.out).toContain("lib/a.ts");
  });

  test("verify-merge-ref reaches its own gh read, which only its script prints", () => {
    // A `gh` that answers something that is not JSON: the script must run, spawn `gh` and refuse by name.
    const bin = join(scratch, "fakebin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\necho not-json\n", { mode: 0o755 });
    const r = sh([process.execPath, BIN, "verify-merge-ref", "--pr", "1"], consumer, { PATH: `${bin}:${process.env.PATH}` });
    expect(r.code).toBe(1);
    expect(r.err).toContain("returned something that is not JSON");
  });

  test("a command the package does not own is refused, exit 2, naming the commands", () => {
    const r = sh([process.execPath, BIN, "board-mirror"], consumer);
    expect(r.code).toBe(2);
    expect(r.err).toContain("claim-files, pr-wait, verify-merge-ref");
  });

  test("with a file its closure reaches removed, claim-files cannot run — the cases above are not vacuous", () => {
    const broken = join(scratch, "broken");
    buildPackageFromTable(ROOT, "worktrees", broken);
    rmSync(join(broken, "lib/file-claims.ts"));
    const r = sh([process.execPath, join(broken, "bin/worktrees.ts"), "claim-files", "--list"], consumer);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/Cannot find module.*file-claims/s);
  });
});
