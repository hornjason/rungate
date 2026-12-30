import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AI_REVIEW_LEDGER_COMMENT_MARKER } from "../lib/ai-review-rounds";
import { replayBaseRef } from "../lib/ai-review-replay";
import { AI_REVIEW_FINDING_FIELDS } from "../lib/scaffold/ai-review-findings";

/**
 * Covers CRC-N11 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md): the #4062 replay carries the managed-file
 * demotion of ADR-055 the adjudicator carries, counts it in the verdict's scope line, and says
 * UNMEASURED for a file or line it cannot compare, so a replay never reads a finding on rungate's
 * own generated output as the branch's.
 *
 * Each case below runs the deployed command, `ai-review-findings --replay`, against a stub API and a
 * real git checkout: a base commit, a head commit, `origin/main` at the base.
 */

const ROOT = join(import.meta.dir, "..");
const WRAPPER = join(ROOT, "scripts", "ai-review-findings.ts");
const CI = ".github/workflows/ci.yml";
const BASE_WORKFLOW = [
  "# Managed by rungate — do not edit",
  "name: CI",
  "on:",
  "  pull_request:",
  "jobs:",
  "  lint:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo lint",
  "  test:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo one",
  "      - run: echo two",
  "",
].join("\n");
// `echo lint` gains a sibling step: the test job shifts down one line and no hunk touches it.
const SHIFTED = BASE_WORKFLOW.split("\n").flatMap((l, i) => (i === 8 ? [l, "      - run: echo more"] : [l])).join("\n");
// A hand edit of the cited line itself.
const EDITED = SHIFTED.replace("echo two", "echo two --hand-edited");
const TWO_SHIFTED = 15;
const BLOCKING = "high";
// Below critical: the managed-file reading never demotes a critical finding.


function finding(line: number, severity: string = BLOCKING): Record<string, unknown> {
  const f = AI_REVIEW_FINDING_FIELDS;
  return { [f.severity]: severity, [f.file]: CI, [f.line]: line, [f.summary]: "a finding on the workflow", [f.failureScenario]: "x" };
}

function checkout(head: string, opts: { baseFile?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "rungate-replay-n11-"));
  const git = (...a: string[]) => {
    const r = spawnSync("git", ["-C", dir, ...a], { encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "a-consumer" }));
  if (opts.baseFile !== false) writeFileSync(join(dir, CI), BASE_WORKFLOW);
  writeFileSync(join(dir, "README.md"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(dir, CI), head);
  git("add", "-A");
  git("commit", "-q", "-m", "head");
  return dir;
}

interface World {
  findings: unknown[];
  /** The pull request's base ref as the API names it; `null` answers 404. */
  baseRef: string | null;
}
let world: World;
let server: ReturnType<typeof Bun.serve>;
const roots: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/graphql") {
        return Response.json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
      }
      if (url.pathname === "/repos/o/r/issues/7/comments") {
        const body = `${AI_REVIEW_LEDGER_COMMENT_MARKER}\nthe ledger\n\n\`\`\`json\n${JSON.stringify({ rounds: [{ round: 1, verdict: "BLOCK", findings: world.findings, digest: "a", run: "1" }] })}\n\`\`\`\n`;
        return Response.json([{ id: 1, user: { type: "Bot", login: "github-actions[bot]" }, body }]);
      }
      if (url.pathname === "/repos/o/r/pulls/7") {
        return world.baseRef === null ? new Response("nope", { status: 404 }) : Response.json({ base: { ref: world.baseRef } });
      }
      return new Response("nope", { status: 404 });
    },
  });
});

afterAll(() => {
  server.stop(true);
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

async function replay(root: string, env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  roots.push(root);
  const proc = Bun.spawn(["bun", WRAPPER, "--replay", "--repo", "o/r", "--pr", "7"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: root,
      GH_TOKEN: "t",
      AI_REVIEW_LEDGER_API: `http://localhost:${server.port}`,
      AI_REVIEW_GRAPHQL_URL: `http://localhost:${server.port}/graphql`,
      AI_REVIEW_CHECKOUT_ROOT: root,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

describe("CRC-N11: the #4062 replay carries the managed-file demotion", () => {
  test("a managed file's line the diff only shifted is demoted in the replay and counted in the verdict", async () => {
    world = { findings: [finding(TWO_SHIFTED)], baseRef: "main" };
    const r = await replay(checkout(SHIFTED), { GITHUB_BASE_REF: "main" });
    expect(r.out).toContain("ai-review findings outcome: CLEAN");
    expect(r.out).toContain("managed-file findings on lines the diff did not touch: 1 demoted");
    expect(r.code).toBe(0);
  });

  test("a hand-edited line still blocks in the replay, and the verdict counts none demoted", async () => {
    world = { findings: [finding(TWO_SHIFTED)], baseRef: "main" };
    const r = await replay(checkout(EDITED), { GITHUB_BASE_REF: "main" });
    expect(r.out).toContain("ai-review findings outcome: BLOCKED");
    expect(r.out).toContain("managed-file findings on lines the diff did not touch: 0 demoted");
    expect(r.code).not.toBe(0);
  });

  test("a critical finding is never demoted in the replay", async () => {
    world = { findings: [finding(TWO_SHIFTED, "critical")], baseRef: "main" };
    const r = await replay(checkout(SHIFTED), { GITHUB_BASE_REF: "main" });
    expect(r.out).toContain("ai-review findings outcome: BLOCKED");
    expect(r.code).not.toBe(0);
  });

  test("a file that cannot be read at the base keeps blocking and the verdict says UNMEASURED for it", async () => {
    world = { findings: [finding(TWO_SHIFTED)], baseRef: "main" };
    const r = await replay(checkout(SHIFTED, { baseFile: false }), { GITHUB_BASE_REF: "main" });
    expect(r.out).toContain("ai-review findings outcome: BLOCKED");
    expect(r.out).toContain("UNMEASURED for 1 (kept blocking)");
    expect(r.code).not.toBe(0);
  });

  test("run from a shell, with no GITHUB_BASE_REF, the replay reads the pull request's base ref from the API", async () => {
    world = { findings: [finding(TWO_SHIFTED)], baseRef: "main" };
    const r = await replay(checkout(SHIFTED));
    expect(r.err).toContain("base ref main");
    expect(r.out).toContain("managed-file findings on lines the diff did not touch: 1 demoted");
    expect(r.code).toBe(0);
  });

  test("a base ref the API would not name leaves the finding blocking, UNMEASURED, and the replay says why", async () => {
    world = { findings: [finding(TWO_SHIFTED)], baseRef: null };
    const r = await replay(checkout(SHIFTED));
    expect(r.err).toContain("base ref");
    expect(r.err).toContain("UNMEASURED");
    expect(r.out).toContain("ai-review findings outcome: BLOCKED");
    expect(r.out).toContain("UNMEASURED for 1 (kept blocking)");
    expect(r.code).not.toBe(0);
  });

  test("the wrapper hands the replay the managed gate (and no other gate)", () => {
    const wrapper = readFileSync(WRAPPER, "utf8");
    expect(wrapper).toContain("verifier: null, managed: managedDemotion }");
    expect(wrapper).toContain("gates.verifier, splitDemotion, gates.managed)");
  });
});

describe("CRC-N11: replayBaseRef", () => {
  const ok = (ref: unknown): typeof fetch => (async () => Response.json({ base: { ref } })) as unknown as typeof fetch;
  test("a named GITHUB_BASE_REF is kept and no request is made", async () => {
    const never = (async () => { throw new Error("fetched"); }) as unknown as typeof fetch;
    expect(await replayBaseRef({ GITHUB_BASE_REF: "release" }, { repo: "o/r", pr: 7, api: "http://x", token: "t", fetchImpl: never })).toEqual({ ref: "release", source: "env" });
  });
  test("an unnamed one is read from the pull request", async () => {
    expect(await replayBaseRef({}, { repo: "o/r", pr: 7, api: "http://x", token: "t", fetchImpl: ok("main") })).toEqual({ ref: "main", source: "api" });
  });
  test("a response that holds no usable ref is UNMEASURED, never an empty ref", async () => {
    for (const bad of [undefined, "", 5, "a..b"]) {
      const r = await replayBaseRef({}, { repo: "o/r", pr: 7, api: "http://x", token: "t", fetchImpl: ok(bad) });
      expect(r.ref).toBeNull();
    }
    const threw = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    expect((await replayBaseRef({}, { repo: "o/r", pr: 7, api: "http://x", token: "t", fetchImpl: threw })).ref).toBeNull();
  });
});
