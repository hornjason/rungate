import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ledgerBlock, ledgerRounds, reshapeThreads, selectRound } from "../lib/ai-review-replay";
import { AI_REVIEW_LEDGER_COMMENT_MARKER, carryKey } from "../lib/ai-review-rounds";
import {
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_SEVERITIES,
  threadBody,
} from "../lib/scaffold/ai-review-findings";

/**
 * #4365: `rungate ai-review-findings --replay --repo <owner/name> --pr <n> [--round <k>]` builds the
 * split-gate replay's `round.json` and `threads.json` from the PR, the way the workflow's
 * unchanged-diff step does, and runs the reader with `AI_REVIEW_SPLIT_REPLAY=1`.
 *
 * The workflow keeps its own jq (it runs a pinned release, which cannot hold a command this PR adds),
 * so the last block runs the workflow's jq over the same inputs and compares it with the module.
 */

const ROOT = join(import.meta.dir, "..");
const WRAPPER = join(ROOT, "scripts", "ai-review-findings.ts");
const ACCOUNT = "rungate-bot";
const FILE = "lib/touched.ts";
const LINE = 12;
const BLOCKING = Object.keys(AI_REVIEW_SEVERITIES).filter((s) => AI_REVIEW_SEVERITIES[s])[0];
const REPLAY_LINE = "ai-review findings replay: split gate only";

function finding(summary: string): Record<string, unknown> {
  const f = AI_REVIEW_FINDING_FIELDS;
  return {
    [f.severity]: BLOCKING,
    [f.file]: FILE,
    [f.line]: LINE,
    [f.summary]: summary,
    [f.failureScenario]: "a repository with 200 items loses the last hundred",
  };
}

const EARLY = finding("round one's finding, never split");
const LATE = finding("round two's finding, split off");

function ledgerComment(rounds: unknown[]): string {
  return `${AI_REVIEW_LEDGER_COMMENT_MARKER}\nthe ledger\n\n\`\`\`json\n${JSON.stringify({ rounds })}\n\`\`\`\n`;
}

const LEDGER = ledgerComment([
  { round: 1, verdict: "BLOCK", findings: [EARLY], digest: "a", run: "1" },
  { round: 2, verdict: "BLOCK", findings: [LATE], digest: "b", run: "2" },
]);

function thread(of: Record<string, unknown>, reply: string | null): unknown {
  const nodes: unknown[] = [{ body: threadBody(of, carryKey(of, undefined)), author: { __typename: "Bot", login: "github-actions[bot]" } }];
  if (reply !== null) nodes.push({ body: reply, author: { __typename: "User", login: ACCOUNT } });
  return { id: `T-${nodes.length}`, isResolved: false, comments: { nodes } };
}

interface World {
  comments: unknown[];
  threads: unknown[];
  graphqlErrors?: boolean;
}

let server: ReturnType<typeof Bun.serve>;
let world: World;
let work: string;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "rungate-replay-4365-"));
  mkdirSync(join(work, ".claude"), { recursive: true });
  writeFileSync(join(work, ".claude", "rungate.json"), JSON.stringify({ board: { pipelineAccount: ACCOUNT } }));
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/graphql") {
        if (world.graphqlErrors) return Response.json({ errors: [{ message: "boom" }] });
        return Response.json({
          data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: world.threads } } } },
        });
      }
      if (url.pathname === "/repos/o/r/issues/7/comments") {
        return Response.json(world.comments);
      }
      if (url.pathname === "/repos/o/r/issues/99") {
        return Response.json({ state: "open", user: { login: ACCOUNT }, body: `Cut-list pagination, ${FILE}:${LINE}.` });
      }
      return new Response("nope", { status: 404 });
    },
  });
});

afterAll(() => {
  server.stop(true);
  rmSync(work, { recursive: true, force: true });
});

function ledgerOnBot(body: string): unknown {
  return { user: { type: "Bot", login: "github-actions[bot]" }, body };
}

async function replay(extra: string[] = []): Promise<{ code: number | null; out: string; err: string }> {
  const proc = Bun.spawn(["bun", WRAPPER, "--replay", "--repo", "o/r", "--pr", "7", ...extra], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: work,
      GH_TOKEN: "t",
      AI_REVIEW_LEDGER_API: `http://localhost:${server.port}`,
      AI_REVIEW_GRAPHQL_URL: `http://localhost:${server.port}/graphql`,
      AI_REVIEW_CHECKOUT_ROOT: work,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

describe("#4365: --replay reads the ledger and the live threads, and runs the split gate", () => {
  test("the last round's blocking finding has a `split to #N` reply on an open issue: CLEAN, exit 0", async () => {
    world = { comments: [ledgerOnBot(LEDGER)], threads: [thread(LATE, "split to #99")] };
    const r = await replay();
    expect(r.out).toContain(REPLAY_LINE);
    expect(r.out).toContain("ai-review findings outcome: CLEAN");
    expect(r.code).toBe(0);
  });

  test("the same round with no reply: BLOCKED, non-zero", async () => {
    world = { comments: [ledgerOnBot(LEDGER)], threads: [thread(LATE, null)] };
    const r = await replay();
    expect(r.out).toContain(REPLAY_LINE);
    expect(r.out).toContain("ai-review findings outcome: BLOCKED");
    expect(r.code).not.toBe(0);
  });

  test("the round defaults to the last; --round 1 reads round 1, whose finding was never split", async () => {
    world = { comments: [ledgerOnBot(LEDGER)], threads: [thread(LATE, "split to #99"), thread(EARLY, null)] };
    expect((await replay()).out).toContain("ai-review findings outcome: CLEAN");
    const first = await replay(["--round", "1"]);
    expect(first.out).toContain("ai-review findings outcome: BLOCKED");
    expect(first.code).not.toBe(0);
  });

  test("no ledger comment: UNMEASURED with the reason, non-zero, never CLEAN", async () => {
    world = { comments: [], threads: [] };
    const r = await replay();
    expect(r.err).toContain("UNMEASURED");
    expect(r.err).toContain("no AI review ledger");
    expect(r.out).not.toContain("CLEAN");
    expect(r.out).not.toContain(REPLAY_LINE);
    expect(r.code).not.toBe(0);
  });

  test("a GraphQL error: UNMEASURED, non-zero, never CLEAN", async () => {
    world = { comments: [ledgerOnBot(LEDGER)], threads: [], graphqlErrors: true };
    const r = await replay();
    expect(r.err).toContain("UNMEASURED");
    expect(r.err).toContain("GraphQL returned errors");
    expect(r.out).not.toContain("outcome: CLEAN");
    expect(r.code).not.toBe(0);
  });

  test("a round the ledger does not hold: UNMEASURED naming the rounds it has", async () => {
    world = { comments: [ledgerOnBot(LEDGER)], threads: [] };
    const r = await replay(["--round", "9"]);
    expect(r.err).toContain("no round 9");
    expect(r.code).not.toBe(0);
  });
});

describe("#4365: the module and the workflow's jq read the same round and the same threads", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "ai-review.yml"), "utf-8");

  function jq(args: string[], input: string): string {
    const r = spawnSync("jq", args, { input, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  }

  function filterAfter(opener: RegExp): string {
    const m = opener.exec(workflow);
    expect(m, `the workflow no longer holds ${opener}`).not.toBeNull();
    return (m as RegExpExecArray)[1];
  }

  test("round selection", () => {
    const filter = filterAfter(/--argjson at "\$\{last_round\}" '([^']*)' > "\$\{replay_payload\}"/);
    const block = ledgerBlock(LEDGER) as string;
    expect(block).not.toBeNull();
    const rounds = ledgerRounds(block) as Record<string, unknown>[];
    for (const at of [1, 2]) {
      const picked = selectRound(rounds, at);
      expect(picked.ok).toBe(true);
      const fromJq = jq(["-c", "--argjson", "at", String(at), filter], block);
      expect(JSON.stringify((picked as { payload: unknown }).payload)).toBe(fromJq);
    }
    const last = selectRound(rounds, null);
    expect(last.ok && last.round).toBe(2);
  });

  test("thread reshaping", () => {
    const filter = filterAfter(/--argjson acc "\$\{threads_acc\}" \\\n\s*'([^']*)'\)/);
    const nodes = [thread(LATE, "split to #99"), thread(EARLY, null), { id: "T-empty", isResolved: true, comments: { nodes: [] } }];
    const response = JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } });
    const fromJq = jq(["-c", "--argjson", "acc", "[]", filter], response);
    expect(JSON.stringify(reshapeThreads(nodes))).toBe(fromJq);
  });
});
