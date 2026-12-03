/**
 * Covers SC-2834 (SCAFFOLD-DECOMPOSITION-SPEC.md), #3476.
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
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { forwardCommand, forwardTarget, SPLIT_OUT_PACKAGES, spawnRunner } from "../lib/package-dispatch";
import { readBoundaryTable } from "../lib/package-boundaries";

const ROOT = join(import.meta.dir, "..");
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

describe("SC-2834: a split-out package's command runs from that package at the same version", () => {
  test("SC-2834: the package is fetched, then run, at the version rungate is, args untouched", () => {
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

  test("SC-2834: the fetch runs where a package.json exists, the command runs where the consumer is", () => {
    // `bun info` in an empty directory exits 1 with "could not find a
    // package.json", which is where every generated workflow calls from.
    const { cwds, hadPackageJson, run } = capture();
    forwardCommand("claim-files", [], { version: "1", table: TABLE, splitOut: SPLIT, run });
    expect(hadPackageJson[0]).toBe(true);
    expect(cwds[1]).toBeUndefined();
  });

  test("SC-2834: the command's own exit code is the exit code", () => {
    const { run } = capture([0, 3]);
    expect(forwardCommand("verify-merge-ref", [], { version: "1.0.0", table: TABLE, splitOut: SPLIT, run })).toBe(3);
  });

  test("SC-2834: a package that cannot be fetched exits non-zero naming it, and the command never runs", () => {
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

  test("SC-2834: the real fetch, against a registry that refuses connections, fails and names the package", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-"));
    const prior = process.env.BUN_CONFIG_REGISTRY;
    process.env.BUN_CONFIG_REGISTRY = "http://127.0.0.1:9/";
    const prevCwd = process.cwd();
    const errors: string[] = [];
    const orig = console.error;
    console.error = (m: string) => void errors.push(String(m));
    try {
      process.chdir(dir);
      const code = forwardCommand("claim-files", [], {
        version: "0.8.52",
        table: TABLE,
        splitOut: SPLIT,
        run: spawnRunner,
      });
      expect(code).toBe(1);
      expect(errors.join("\n")).toContain("rungate-worktrees@0.8.52");
    } finally {
      process.chdir(prevCwd);
      console.error = orig;
      if (prior === undefined) delete process.env.BUN_CONFIG_REGISTRY;
      else process.env.BUN_CONFIG_REGISTRY = prior;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-2834: a command rungate owns, or one whose package is not published, is not forwarded", () => {
    const { calls, run } = capture();
    expect(forwardCommand("create-spec", [], { version: "1", table: TABLE, splitOut: SPLIT, run })).toBeNull();
    expect(forwardCommand("claim-files", [], { version: "1", table: TABLE, splitOut: {}, run })).toBeNull();
    expect(forwardCommand("no-such-command", [], { version: "1", table: TABLE, splitOut: SPLIT, run })).toBeNull();
    expect(calls).toEqual([]);
  });

  test("SC-2834: every published package name is a package in the boundary table", () => {
    for (const pkg of Object.keys(SPLIT_OUT_PACKAGES)) expect(Object.keys(TABLE.packages)).toContain(pkg);
  });

  test("SC-2834: a table-name lookup finds the owner by script basename, as the table names commands", () => {
    // `scaffold` is the CLI name; the table row is its script's basename.
    expect(CLI_COMMANDS.scaffold.script).toContain("scaffold-project");
    expect(forwardTarget("scaffold", TABLE, SPLIT)).toBeNull();
    expect(forwardTarget("board-id", TABLE, { board: "rungate-board" })).toBe("rungate-board");
  });
});
