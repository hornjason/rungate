/**
 * Works toward the bunx-forwarding criterion of SCAFFOLD-DECOMPOSITION-SPEC.md, #3476.
 * It is not claimed here: the criterion ticks with its successor, once a package is published.
 *
 * `bunx rungate@<version> <command>` from an empty directory must run a
 * split-out package's command from that package at the same version, and name
 * the package when it cannot be fetched. The runner is injected for the
 * argument checks, and one case runs the real fetch against a registry that
 * refuses connections, so the failure path is a real process failing, not a
 * stub returning 1.
 *
 * What was broken to see each case fail: forward at a fixed version instead of
 * the running one; swallow the fetch exit code and run anyway; drop the
 * package name from the message; forward a package nobody has published.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { forwardCommand, forwardTarget, SPLIT_OUT_PACKAGES, spawnRunner } from "../lib/package-dispatch";
import { readBoundaryTable } from "../lib/package-boundaries";

const ROOT = join(import.meta.dir, "..");
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
const TABLE = readBoundaryTable(ROOT);
const SPLIT = { worktrees: "rungate-worktrees" };

function capture(codes: number[] = []) {
  const calls: string[][] = [];
  const cwds: (string | undefined)[] = [];
  const hadPackageJson: boolean[] = [];
  const run = (argv: string[], cwd?: string) => {
    calls.push(argv.slice(1));
    cwds.push(cwd);
    hadPackageJson.push(cwd !== undefined && existsSync(join(cwd, "package.json")));
    return codes[calls.length - 1] ?? 0;
  };
  return { calls, cwds, hadPackageJson, run };
}

describe("#3476: a split-out package's command runs from that package at the same version", () => {
  test("#3476: the fetch step's stdout goes to stderr, the command's stays stdout", () => {
    const flags: Array<boolean | undefined> = [];
    const run = (_argv: string[], _cwd?: string, toErr?: boolean) => (flags.push(toErr), 0);
    forwardCommand("claim-files", [], { version: "0.8.52", table: TABLE, splitOut: SPLIT, run });
    expect(flags).toEqual([true, undefined]);
  });

  test("#3476: an alias reaches the package under its script's name, the name the boundary table lists", () => {
    const { calls, run } = capture();
    const pkgOfBoard = Object.entries(TABLE.packages).find(([, c]) => c.includes("status-view"))![0];
    forwardCommand("board", ["--markdown"], { version: "1", table: TABLE, splitOut: { [pkgOfBoard]: "p-board" }, run });
    expect(calls[1]).toEqual(["x", "p-board@1", "status-view", "--markdown"]);
  });

  test("#3476: an .npmrc that cannot be copied exits non-zero naming the package, with no throw", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-npmrc-"));
    const prior = process.cwd();
    const errors: string[] = [];
    const orig = console.error;
    console.error = (m: string) => void errors.push(String(m));
    try {
      mkdirSync(join(dir, ".npmrc")); // copyFileSync of a directory throws for any uid, root included
      process.chdir(dir);
      const { calls, run } = capture();
      const code = forwardCommand("claim-files", [], { version: "1", table: TABLE, splitOut: SPLIT, run });
      expect(code).toBe(1);
      expect(errors.join("\n")).toContain("rungate-worktrees@1");
      expect(calls.some(c => c[0] === "x")).toBe(false);
    } finally {
      process.chdir(prior);
      console.error = orig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3476: the package is fetched, then run, at the version rungate is, args untouched", () => {
    const { calls, run } = capture();
    const code = forwardCommand("claim-files", ["--claim", "a.ts", "--owner", "o"], {
      version: "0.8.52",
      table: TABLE,
      splitOut: SPLIT,
      run,
    });
    expect(code).toBe(0);
    expect(calls).toEqual([
      ["info", "rungate-worktrees@0.8.52", "version"],
      ["x", "rungate-worktrees@0.8.52", "claim-files", "--claim", "a.ts", "--owner", "o"],
    ]);
  });

  test("#3476: the fetch runs where a package.json exists, the command runs where the consumer is", () => {
    // `bun info` in an empty directory exits 1 with "could not find a
    // package.json", which is where every generated workflow calls from.
    const { cwds, hadPackageJson, run } = capture();
    forwardCommand("claim-files", [], { version: "1", table: TABLE, splitOut: SPLIT, run });
    expect(hadPackageJson[0]).toBe(true);
    expect(cwds[1]).toBeUndefined();
  });

  test("#3476: the command's own exit code is the exit code", () => {
    const { run } = capture([0, 3]);
    expect(forwardCommand("verify-merge-ref", [], { version: "1.0.0", table: TABLE, splitOut: SPLIT, run })).toBe(3);
  });

  test("#3476: a package that cannot be fetched exits non-zero naming it, and the command never runs", () => {
    const { calls, run } = capture([1]);
    const errors: string[] = [];
    const orig = console.error;
    console.error = (m: string) => void errors.push(String(m));
    let code: number | null;
    try {
      code = forwardCommand("claim-files", [], { version: "0.8.52", table: TABLE, splitOut: SPLIT, run });
    } finally {
      console.error = orig;
    }
    expect(code).not.toBe(0);
    expect(code).not.toBeNull();
    expect(errors.join("\n")).toContain("rungate-worktrees@0.8.52");
    expect(calls.some(c => c[0] === "x")).toBe(false);
  });

  test("#3476: the real fetch, against a registry that refuses connections, fails and names the package", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-"));
    const prior = process.env.BUN_CONFIG_REGISTRY;
    process.env.BUN_CONFIG_REGISTRY = "http://127.0.0.1:9/";
    const errors: string[] = [];
    const orig = console.error;
    console.error = (m: string) => void errors.push(String(m));
    try {
      const code = forwardCommand("claim-files", [], {
        version: "0.8.52",
        table: TABLE,
        splitOut: SPLIT,
        run: spawnRunner,
      });
      expect(code).toBe(1);
      expect(errors.join("\n")).toContain("rungate-worktrees@0.8.52");
    } finally {
      console.error = orig;
      if (prior === undefined) delete process.env.BUN_CONFIG_REGISTRY;
      else process.env.BUN_CONFIG_REGISTRY = prior;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3476: a command rungate owns, or one whose package is not published, is not forwarded", () => {
    const { calls, run } = capture();
    expect(forwardCommand("create-spec", [], { version: "1", table: TABLE, splitOut: SPLIT, run })).toBeNull();
    expect(forwardCommand("claim-files", [], { version: "1", table: TABLE, splitOut: {}, run })).toBeNull();
    expect(forwardCommand("no-such-command", [], { version: "1", table: TABLE, splitOut: SPLIT, run })).toBeNull();
    expect(calls).toEqual([]);
  });

  test("#3476: every published package name is a package in the boundary table", () => {
    for (const pkg of Object.keys(SPLIT_OUT_PACKAGES)) expect(Object.keys(TABLE.packages)).toContain(pkg);
  });

  test("#3476: a table-name lookup finds the owner by script basename, as the table names commands", () => {
    // `scaffold` is the CLI name; the table row is its script's basename.
    expect(CLI_COMMANDS.scaffold.script).toContain("scaffold-project");
    expect(forwardTarget("scaffold", TABLE, SPLIT)).toBeNull();
    expect(forwardTarget("board-id", TABLE, { board: "rungate-board" })).toBe("rungate-board");
  });
});

describe("#3476: bin/rungate.ts forwards a command a split-out package owns", () => {
  // Nothing is published yet, so the shipped registry forwards nothing. This
  // runs the real bin from a copy of the package whose registry names
  // `worktrees`, from an empty directory, against a registry that refuses
  // connections: the bin must exit non-zero naming the package at the version
  // in package.json, and must not run the script it still has.
  test("#3476: from an empty directory it exits non-zero naming the package at its own version", () => {
    const pkgCopy = mkdtempSync(join(tmpdir(), "bin-forward-pkg-"));
    const empty = mkdtempSync(join(tmpdir(), "bin-forward-cwd-"));
    try {
      for (const d of ["bin", "lib", "config"]) cpSync(join(ROOT, d), join(pkgCopy, d), { recursive: true });
      // One stub dependency, installed, so the install check passes and the
      // local script WOULD run if the bin did not forward.
      writeFileSync(
        join(pkgCopy, "package.json"),
        JSON.stringify({ ...PKG, dependencies: { stub: "1.0.0", acorn: PKG.dependencies.acorn }, devDependencies: {} }),
      );
      // `lib/package-closure.ts` imports acorn, and the bin reaches it through the boundary table.
      cpSync(dirname(Bun.resolveSync("acorn/package.json", ROOT)), join(pkgCopy, "node_modules", "acorn"), { recursive: true });
      mkdirSync(join(pkgCopy, "node_modules", "stub"), { recursive: true });
      writeFileSync(join(pkgCopy, "node_modules", "stub", "package.json"), '{"name":"stub","version":"1.0.0","main":"index.js"}');
      writeFileSync(join(pkgCopy, "node_modules", "stub", "index.js"), "module.exports = {};\n");
      // A local script that says it ran, so "the bin forwarded" and "the bin
      // reported a fetch failure and then ran the local script anyway" differ.
      mkdirSync(join(pkgCopy, "scripts"));
      writeFileSync(join(pkgCopy, "scripts", "claim-files.ts"), 'console.log("LOCAL SCRIPT RAN");\n');
      const dispatch = join(pkgCopy, "lib", "package-dispatch.ts");
      const src = readFileSync(dispatch, "utf-8");
      const marker = "export const SPLIT_OUT_PACKAGES: Record<string, string> = {};";
      expect(src).toContain(marker);
      writeFileSync(dispatch, src.replace(marker, 'export const SPLIT_OUT_PACKAGES: Record<string, string> = { worktrees: "rungate-worktrees" };'));
      const r = spawnSync(process.execPath, [join(pkgCopy, "bin", "rungate.ts"), "claim-files", "--list"], {
        cwd: empty,
        encoding: "utf-8",
        env: { ...process.env, BUN_CONFIG_REGISTRY: "http://127.0.0.1:9/" },
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(`rungate-worktrees@${PKG.version}`);
      expect(r.stdout).not.toContain("LOCAL SCRIPT RAN");
    } finally {
      rmSync(pkgCopy, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
