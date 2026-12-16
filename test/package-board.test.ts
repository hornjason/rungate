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
 * What the package brings with it is its own manifest's dependencies, installed
 * the way `bunx rungate@<version> <command>` installs them: `@octokit/rest` is
 * one, and `audit-closing-references` cannot load without it. No other rungate
 * package is among them.
 *
 * What was broken to make it fail: before this change the build refused,
 * because `scripts/status-view.ts` read `bin/rungate.ts` (a file the board
 * package does not have) to run `board-conformance`. The last case deletes one
 * file the closure reaches (`lib/config-readers.ts`) from the built tree and
 * `board-id` stops running with `Cannot find module`, so the green cases are
 * green because the file was there.
 *
 * SC-2838: The board package builds from the boundary table and runs the board and planning commands a consumer workflow calls in a repository that has no other rungate package installed (behavioral)
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, relative, resolve } from "path";
import { assembledFiles, readBoundaryTable } from "../lib/package-boundaries";
import { buildPackageFromTable } from "../lib/package-build";
import { noGhLogin } from "./helpers/no-gh-login";
import { registryCasesRun } from "../lib/live-sources";

const READ = registryCasesRun(process.env);

setDefaultTimeout(60_000); // each case starts bun; a loaded machine outruns the 5s default
const ROOT = resolve(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "pkg-board-"));
const OUT = join(scratch, "pkg");
const BIN = join(OUT, "bin/board.ts");
const COMMANDS = readBoundaryTable(ROOT).packages.board;

function sh(cmd: string[], cwd: string, env: Record<string, string> = {}) {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const run = (args: string[], env: Record<string, string> = {}) => sh([process.execPath, BIN, ...args], consumer, env);

/** Install a built package's own dependencies, the way `bunx rungate@<version>` does: from the manifest, through bun's cache and the registry. */
function installDependencies(dir: string): void {
  const r = sh([process.execPath, "install"], dir);
  expect(r.code, r.err).toBe(0);
}

let consumer = "";
beforeAll(() => {
  buildPackageFromTable(ROOT, "board", OUT);
  if (READ.run) installDependencies(OUT);
  // A repository with nothing of rungate's in it, and not this one.
  consumer = join(scratch, "consumer");
  expect(sh(["git", "init", "-q", consumer], scratch).code).toBe(0);
  mkdirSync(join(consumer, ".claude/rungate"), { recursive: true });
  writeFileSync(join(consumer, ".claude/rungate/config.json"), JSON.stringify({ board: { id: "PVT_consumer_board" } }));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the board package is built from the table", () => {
  test("it holds exactly the table's closure plus its own bin and manifest", () => {
    const expected = [...assembledFiles(ROOT, readBoundaryTable(ROOT), "board")];
    expect(expected.length).toBeGreaterThan(2);
    for (const f of expected) expect(existsSync(join(OUT, f))).toBe(true);
    const onDisk = [...new Bun.Glob("**/*").scanSync({ cwd: OUT, dot: true })].filter(f => !f.startsWith("node_modules") && !f.startsWith("bun.lock")).sort();
    expect(onDisk).toEqual([...expected, "bin/board.ts", "package.json"].sort());
    expect(existsSync(join(OUT, "bin/rungate.ts"))).toBe(false);
    expect(existsSync(join(OUT, "scripts/claim-files.ts"))).toBe(false);
    expect(existsSync(join(OUT, "scripts/ai-review-findings.ts"))).toBe(false);
  });

  test("it is placed where no other rungate package can be resolved", () => {
    expect(relative(ROOT, OUT).startsWith("..")).toBe(true);
    for (let dir = dirname(OUT); dirname(dir) !== dir; dir = dirname(dir)) {
      expect(existsSync(join(dir, "node_modules")), `${dir}/node_modules`).toBe(false);
    }
    // What is installed beside it is its manifest's own dependencies, and no rungate package among them.
    // Only where the install ran (`READ.run`): the install reads the npm registry.
    if (READ.run) {
      const installed = readdirSync(join(OUT, "node_modules"));
      expect(installed).toContain("@octokit");
      expect(installed.filter(n => /rungate/i.test(n))).toEqual([]);
    }
  });
});

// ADR-048, SC-2851 (#3991): `bun install` on the built package reads the npm
// registry, so a pull request's, a push's and a merge group's `test` neither
// installs nor runs what needs the install; release.yml does both
// (`registryCasesRun`, lib/live-sources.ts). The build cases above need no install.
describe.skipIf(!READ.run)("it runs the board and planning commands a consumer workflow calls, on its own", () => {
  test("board-id prints the board the consumer's config names", () => {
    const r = run(["board-id"]);
    expect(r.out.trim()).toBe("PVT_consumer_board");
    expect(r.code).toBe(0);
  });

  test("audit-closing-references refuses a pull request that closes no issue, and says so", () => {
    const payload = join(scratch, "pr.json");
    writeFileSync(
      payload,
      JSON.stringify({
        number: 7,
        headRefName: "fix/a-thing", // names no issue; without it the command refuses before the closing-reference check (#4136)
        title: "fix: a thing",
        // CRC-A2 (ADR-053) refuses a body with no review section, so carry one: the case reads the closes-no-issue refusal and nothing else (#4742)
        body: "a change with no closing reference\n\n## Pre-PR review\n\nfresh-context review found nothing\n",
        files: [{ path: "src/a.ts" }],
        closingIssuesReferences: [],
        closingIssuesTotal: 0,
        commits: [],
        commitsTotal: 0,
        author: { login: "someone", __typename: "User" },
      }),
    );
    const enforced = run(["audit-closing-references", "--fixture", payload, "--repo", "o/r"], { RUNGATE_REQUIRE_CLOSING_REF: "true" });
    expect(enforced.err).toContain("CLOSING-REFERENCE REFUSED: PR #7 closes no issue in o/r");
    expect(enforced.code).toBe(1);
    const advisory = run(["audit-closing-references", "--fixture", payload, "--repo", "o/r"], { RUNGATE_REQUIRE_CLOSING_REF: "" });
    expect(advisory.out).toContain("NOT ENFORCED");
    expect(advisory.code).toBe(0);
  });

  test("board-flow refuses an event it has no lane for, before it reads any credential", () => {
    const r = run(["board-flow", "--repo", "o/r", "--event", "issue_deleted"]);
    expect(r.err).toContain("is not one of issue_assigned, issue_closed");
    expect(r.code).toBe(2);
  });

  test("plan-issues reads a plan from the consumer's directory, and names the one it cannot find", () => {
    const r = run(["plan-issues", "--decompose", "no-such-plan.md", "--repo", "o/r"]);
    expect(r.err + r.out).toContain(`no such plan: ${join(realpathSync(consumer), "no-such-plan.md")}`);
    expect(r.code).toBe(1);
  });

  test("intake reads the sources a checkout holds and reports the ones it cannot as UNMEASURED", () => {
    const r = run(["intake"]);
    expect(r.out).toContain("model-pins: MEASURED");
    expect(r.out).toMatch(/intake: UNMEASURED/);
  });

  test("board-conformance, which status-view runs for its health reading, runs from the package and needs no bin/rungate.ts", () => {
    const out = join(scratch, "readings.json");
    // No credential: the snapshot refuses locally, so this takes no network. The reading is UNMEASURED; what matters is that the script ran.
    const noGh = noGhLogin();
    const r = run(["board-conformance", "--emit-readings", out], { GITHUB_TOKEN: "", GH_TOKEN: "", PATH: noGh.PATH });
    noGh.cleanup();
    expect(r.out + r.err).toContain("board-conformance:");
    expect(r.out + r.err).not.toContain("Cannot find module");
    expect(readFileSync(join(OUT, "scripts/status-view.ts"), "utf-8")).not.toMatch(/"bin",\s*"rungate\.ts"/);
  });

  test("a command the package does not own is refused, exit 2, naming the commands", () => {
    const r = run(["claim-files"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain([...COMMANDS].sort().join(", "));
  });

  test("with a file its closure reaches removed, board-id cannot run — the cases above are not vacuous", () => {
    const broken = join(scratch, "broken");
    buildPackageFromTable(ROOT, "board", broken);
    rmSync(join(broken, "lib/config-readers.ts"));
    const r = sh([process.execPath, join(broken, "bin/board.ts"), "board-id"], consumer);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/Cannot find module.*config-readers/s);
  });
});
