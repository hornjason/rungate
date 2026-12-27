/**
 * The review package, built from the boundary table and run on its own
 * (#3478, ADR-039 decision 1; `SCAFFOLD-DECOMPOSITION-SPEC.md`).
 *
 * "On its own" is measured by where it runs: the built tree sits in a fresh
 * temporary directory with no `node_modules` and no other rungate package
 * above it, and each command runs from inside a git repository that holds
 * nothing of rungate's. A file the closure missed shows up as a module that
 * cannot be found.
 *
 * What was broken to make it fail: the last case deletes one file the closure
 * reaches (`lib/scaffold/ai-review-findings.ts`) from the built tree, and
 * `ai-review-findings` stops running with `Cannot find module`, so the green
 * cases are green because the file was there.
 *
 * SC-2836: The review package builds from the boundary table and runs ai-review-findings, ai-review-threads and ai-review-merge-drafts in a repository that has no other rungate package installed (behavioral)
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, relative, resolve } from "path";
import { assembledFiles, readBoundaryTable } from "../lib/package-boundaries";
import { registryCasesRun } from "../lib/live-sources";
import { buildPackageFromTable } from "../lib/package-build";
import { AI_REVIEW_FINDING_FIELDS, AI_REVIEW_FINDINGS_KEY, AI_REVIEW_REQUIRED_EXIT, AI_REVIEW_VERDICT_KEY } from "../lib/scaffold/ai-review-step";

setDefaultTimeout(60_000); // each case starts bun; a loaded machine outruns the 5s default
const ROOT = resolve(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "pkg-review-"));
const OUT = join(scratch, "pkg");
const BIN = join(OUT, "bin/review.ts");
const COMMANDS = readBoundaryTable(ROOT).packages.review;

function sh(cmd: string[], cwd: string, env: Record<string, string> = {}) {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const run = (args: string[], env: Record<string, string> = {}) => sh([process.execPath, BIN, ...args], consumer, env);

const BLOCKING = {
  [AI_REVIEW_VERDICT_KEY]: "BLOCK",
  [AI_REVIEW_FINDINGS_KEY]: [
    {
      [AI_REVIEW_FINDING_FIELDS.severity]: "critical",
      [AI_REVIEW_FINDING_FIELDS.file]: "lib/thing.ts",
      [AI_REVIEW_FINDING_FIELDS.line]: 12,
      [AI_REVIEW_FINDING_FIELDS.summary]: "a credential is logged in plain text",
      [AI_REVIEW_FINDING_FIELDS.failureScenario]: "any run with GCP_SA_KEY set writes the key to the job log",
    },
  ],
};
const CLEAN = { [AI_REVIEW_VERDICT_KEY]: "PASS", [AI_REVIEW_FINDINGS_KEY]: [] };
const put = (name: string, body: unknown): string => {
  const path = join(scratch, name);
  writeFileSync(path, JSON.stringify(body));
  return path;
};

let consumer = "";
beforeAll(() => {
  buildPackageFromTable(ROOT, "review", OUT);
  // A repository with nothing of rungate's in it, and not this one.
  consumer = join(scratch, "consumer");
  expect(sh(["git", "init", "-q", consumer], scratch).code).toBe(0);
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the review package is built from the table", () => {
  test("it holds exactly the table's closure plus its own bin and manifest", () => {
    const expected = [...assembledFiles(ROOT, readBoundaryTable(ROOT), "review")];
    expect(expected.length).toBeGreaterThan(2);
    for (const f of expected) expect(existsSync(join(OUT, f))).toBe(true);
    const onDisk = [...new Bun.Glob("**/*").scanSync({ cwd: OUT, dot: true })].sort();
    expect(onDisk).toEqual([...new Set([...expected, "bin/review.ts", "package.json"])].sort());
    // Another package's script is not in it: the table, not a copy of the repo, decides.
    expect(existsSync(join(OUT, "scripts/board-mirror.ts"))).toBe(false);
    expect(existsSync(join(OUT, "scripts/claim-files.ts"))).toBe(false);
    expect(existsSync(join(OUT, "bin/rungate.ts"))).toBe(false);
  });

  test("it is placed where no other rungate package can be resolved", () => {
    expect(relative(ROOT, OUT).startsWith("..")).toBe(true);
    for (let dir = OUT; dirname(dir) !== dir; dir = dirname(dir)) {
      expect(existsSync(join(dir, "node_modules")), `${dir}/node_modules`).toBe(false);
    }
  });
});

// ADR-048, SC-2851 (#3991): the three cases that run the packaged scripts from a
// temp copy resolve their dependencies from the npm registry, so a pull
// request's, a push's and a merge group's `test` skips them and release.yml runs
// them (`registryCasesRun`, lib/live-sources.ts). The refusal and the
// removed-file cases below name no dependency and run everywhere.
const registryCase = test.skipIf(!registryCasesRun(process.env).run);

describe("it runs ai-review-findings, ai-review-threads and ai-review-merge-drafts on its own", () => {
  registryCase("ai-review-findings blocks a blocking payload and names the finding, and passes a clean one", () => {
    const blocked = run(["ai-review-findings", put("blocking.json", BLOCKING)]);
    expect(blocked.out).toContain("ai-review findings outcome: BLOCKED");
    expect(blocked.err).toContain("lib/thing.ts");
    expect(blocked.code).toBe(AI_REVIEW_REQUIRED_EXIT);
    const clean = run(["ai-review-findings", put("clean.json", CLEAN)]);
    expect(clean.out).toContain("ai-review findings outcome: CLEAN");
    expect(clean.code).toBe(0);
  });

  registryCase("ai-review-merge-drafts writes the union of two drafts, keeping the blocking finding once", () => {
    const out = join(scratch, "merged.json");
    const r = run(["ai-review-merge-drafts", "--out", out, put("d1.json", BLOCKING), put("d2.json", BLOCKING)]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("1 finding(s) kept, 1 duplicate(s) removed");
    const merged = JSON.parse(readFileSync(out, "utf-8"));
    expect(merged[AI_REVIEW_FINDINGS_KEY]).toHaveLength(1);
    expect(merged[AI_REVIEW_VERDICT_KEY]).toBe("BLOCK");
  });

  registryCase("ai-review-threads reaches its own GitHub read, which only its script makes", async () => {
    // A loopback GitHub that answers 404 and records what it was asked: the script must run, load its client and ask.
    const asked: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        asked.push(new URL(req.url).pathname);
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404, headers: { "content-type": "application/json" } });
      },
    });
    try {
      // Async spawn: a synchronous one blocks this process's event loop, and the stub in it could never answer.
      const proc = Bun.spawn([process.execPath, BIN, "ai-review-threads", put("threads.json", BLOCKING), "--repo", "o/r", "--pr", "7", "--commit", "abc123"], {
        cwd: consumer,
        env: { ...process.env, GITHUB_TOKEN: "test-token", GITHUB_API_URL: `http://127.0.0.1:${server.port}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(err + out).toContain("ai-review-threads:");
      expect(asked.some(p => p.startsWith("/repos/o/r/"))).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("a command the package does not own is refused, exit 2, naming the commands", () => {
    const r = run(["board-mirror"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(COMMANDS.join(", ").split(", ").sort().join(", "));
  });

  test("with a file its closure reaches removed, ai-review-findings cannot run — the cases above are not vacuous", () => {
    const broken = join(scratch, "broken");
    buildPackageFromTable(ROOT, "review", broken);
    rmSync(join(broken, "lib/scaffold/ai-review-findings.ts"));
    const r = sh([process.execPath, join(broken, "bin/review.ts"), "ai-review-findings", put("clean2.json", CLEAN)], consumer);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/Cannot find module.*ai-review-findings/s);
  });
});
