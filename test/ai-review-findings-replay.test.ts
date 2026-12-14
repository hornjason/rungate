import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sameFindingQueries } from "../lib/ai-review-split";
import { ledgerBlock, ledgerRounds, parseReplayArgs, reshapeThreads, selectRound, splitIssueNumbers } from "../lib/ai-review-replay";
import { AI_REVIEW_LEDGER_COMMENT_MARKER, carryKey } from "../lib/ai-review-rounds";
import {
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_SEVERITIES,
  SPLIT_NO_VERIFIER_NOTE,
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
        return Response.json({ state: "open", user: { login: ACCOUNT }, body: `Cut-list pagination, ${FILE}:${LINE} and lib/shared.ts:${LINE}.` });
      }
      return new Response("nope", { status: 404 });
    },
  });
});

afterAll(() => {
  server.stop(true);
  rmSync(work, { recursive: true, force: true });
});

let nextCommentId = 1000;
function ledgerOnBot(body: string): unknown {
  return { id: nextCommentId++, user: { type: "Bot", login: "github-actions[bot]" }, body };
}

async function replay(extra: string[] = [], envOver: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  const proc = Bun.spawn(["bun", WRAPPER, "--replay", "--repo", "o/r", "--pr", "7", ...extra], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: work,
      GH_TOKEN: "t",
      AI_REVIEW_LEDGER_API: `http://localhost:${server.port}`,
      AI_REVIEW_GRAPHQL_URL: `http://localhost:${server.port}/graphql`,
      AI_REVIEW_CHECKOUT_ROOT: work,
      ...envOver,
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
    expect(r.out, "the reader itself refused, not a crash before it").toContain("ai-review findings outcome: UNMEASURED");
    expect(r.err).toContain("no AI review ledger");
    expect(r.out).not.toContain("CLEAN");
    expect(r.out).not.toContain(REPLAY_LINE);
    expect(r.code).not.toBe(0);
  });

  test("two ledger comments: UNMEASURED naming both, never the first one's round (ai-review round 2)", async () => {
    world = { comments: [ledgerOnBot(LEDGER), ledgerOnBot(LEDGER)], threads: [] };
    const r = await replay();
    expect(r.err).toContain("UNMEASURED");
    expect(r.err).toContain("cannot be established");
    expect(r.out).not.toContain("outcome: CLEAN");
    expect(r.out).not.toContain(REPLAY_LINE);
    expect(r.code).not.toBe(0);
  });

  test("AI_REVIEW_CHECKOUT_ROOT unset: UNMEASURED, never an outcome read from the current directory (ai-review round 3)", async () => {
    world = { comments: [ledgerOnBot(LEDGER)], threads: [] };
    const r = await replay([], { AI_REVIEW_CHECKOUT_ROOT: "" });
    expect(r.err).toContain("AI_REVIEW_CHECKOUT_ROOT is unset");
    expect(r.out).not.toContain("outcome: CLEAN");
    expect(r.out).not.toContain("outcome: BLOCKED");
    expect(r.code).not.toBe(0);
  });

  test("a GraphQL error: UNMEASURED, non-zero, never CLEAN", async () => {
    world = { comments: [ledgerOnBot(LEDGER)], threads: [], graphqlErrors: true };
    const r = await replay();
    expect(r.err).toContain("UNMEASURED");
    expect(r.out, "the reader itself refused, not a crash before it").toContain("ai-review findings outcome: UNMEASURED");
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

  test("an unknown flag (`--rond 1`) is refused: UNMEASURED, non-zero, never a silent default to the last round", async () => {
    world = { comments: [ledgerOnBot(LEDGER)], threads: [thread(LATE, "split to #99")] };
    const r = await replay(["--rond", "1"]);
    expect(r.err).toContain("UNMEASURED");
    expect(r.out).not.toContain("outcome: CLEAN");
    expect(r.code).not.toBe(0);
  });

  test("a PR number too large to hold exactly is refused, not rounded to another PR", () => {
    expect(parseReplayArgs(["--replay", "--repo", "o/r", "--pr", "99999999999999999999"]).error).toContain("--pr");
    expect(parseReplayArgs(["--replay", "--repo", "o/r", "--pr", "7"]).error).toBeNull();
  });
});

/**
 * The workflow keeps its own jq. These tests cut each program out of `.github/workflows/ai-review.yml`
 * by regex and run it with jq over messy inputs, then compare it with the module, so the two cannot
 * drift apart without a test going red. A regex that matches nothing fails the test (the cut is asserted).
 */
const WORKFLOW = readFileSync(join(ROOT, ".github", "workflows", "ai-review.yml"), "utf8");

function program(re: RegExp, group = 1): string {
  const m = WORKFLOW.match(re);
  expect(m, `the workflow no longer holds a program matching ${re}`).not.toBeNull();
  return (m as RegExpMatchArray)[group];
}

function jq(args: string[], input: string): string {
  const r = spawnSync("jq", args, { input, encoding: "utf8" });
  expect(r.status, `jq failed: ${r.stderr}`).toBe(0);
  return r.stdout;
}

const FENCED_JQ = program(/fenced=\$\(printf '%s' "\$\{selected\}" \| jq -r --arg m '[^']*' --arg f '[^']*' '([^']*)'/);
const READING_JQ = program(/reading=\$\(printf '%s' "\$\{fenced\}" \| jq -r --arg d "\$\{digest\}" '([^']*)'/);
const ROUND_JQ = program(/--argjson at "\$\{last_round\}" '([^']*)' > "\$\{replay_payload\}"/);
const THREADS_JQ = program(/--argjson acc "\$\{threads_acc\}" \\\n\s*'([^']*)'\)/);
const NUMS_JQ = program(/nums=\$\(printf '%s' "\$\{acc\}" \| jq -r '([^']*)' 2>/);
const MARKER = "<!-- rungate:ai-review-ledger:v1 -->";

describe("#4567: a split reply on a thread two findings share is weighed by ballots, never without them", () => {
  const SIBLING = { ...finding("round two's other finding, on the same line"), [AI_REVIEW_FINDING_FIELDS.file]: "lib/shared.ts" };
  const SHARED_LATE = { ...LATE, [AI_REVIEW_FINDING_FIELDS.file]: "lib/shared.ts" };
  const SHARED_LEDGER = ledgerComment([{ round: 1, verdict: "BLOCK", findings: [SHARED_LATE, SIBLING], digest: "c", run: "3" }]);
  // a real file at the cited line: the gate keys a thread by the line text, so an absent file reads as no key
  const SHARED_FILE = "lib/shared.ts";
  const SHARED_TEXT = "const page = items.slice(0, 100);";
  beforeAll(() => {
    mkdirSync(join(work, "lib"), { recursive: true });
    const lines = Array.from({ length: LINE + 2 }, (_, i) => (i === LINE - 1 ? SHARED_TEXT : `// filler ${i + 1}`));
    writeFileSync(join(work, SHARED_FILE), lines.join("\n"));
  });
  const lineTextOf = (f: Record<string, unknown>): string | undefined => (f[AI_REVIEW_FINDING_FIELDS.file] === SHARED_FILE ? SHARED_TEXT : undefined);
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  /** One node holding both findings' keys, with the shepherd's `split to #99` beneath it. */
  function sharedThread(): Record<string, unknown> {
    const body = [SHARED_LATE, SIBLING].map((f) => threadBody(f, carryKey(f, lineTextOf(f)))).join("\n\n---\n\n");
    return {
      id: "T-shared",
      isResolved: false,
      comments: {
        nodes: [
          { body, author: { __typename: "Bot", login: "github-actions[bot]" } },
          { body: "split to #99", author: { __typename: "User", login: ACCOUNT } },
        ],
      },
    };
  }

  /** A ballot directory: `voters` files, each voting `same` on every question the gate would put for this thread. */
  function ballots(voters: number, same: (voter: number) => boolean): string {
    const keys = [SHARED_LATE, SIBLING].map((f) => carryKey(f, lineTextOf(f)) as string);
    const threadText = JSON.stringify([
      { id: "T-shared", isResolved: false, body: [SHARED_LATE, SIBLING].map((f, i) => threadBody(f, keys[i]!)).join("\n\n---\n\n"), replies: [{ body: "split to #99", bot: false, login: ACCOUNT }], issues: {} },
    ]);
    const questions = sameFindingQueries(threadText, ACCOUNT, [SHARED_LATE, SIBLING], lineTextOf as never);
    expect(questions.length).toBeGreaterThan(0); // the ballots below answer something
    const dir = mkdtempSync(join(tmpdir(), "rungate-ballots-4567-"));
    dirs.push(dir);
    for (let v = 0; v < voters; v++) {
      const pairs = questions.map((q) => ({ file: q.file, summary: q.summary, threadKey: q.threadKey, same: same(v) }));
      writeFileSync(join(dir, `verifier-${v + 1}.json`), JSON.stringify({ pairs }));
    }
    return dir;
  }

  const BALLOT_VAR = "AI_REVIEW_SAME_FINDING_BALLOT_DIR";

  test("three agreeing ballots: the replay demotes both keys and reads CLEAN", async () => {
    world = { comments: [ledgerOnBot(SHARED_LEDGER)], threads: [sharedThread()] };
    const r = await replay([], { [BALLOT_VAR]: ballots(3, () => true) });
    expect(r.out).toContain("ai-review findings outcome: CLEAN");
    expect(r.code).toBe(0);
  });

  test("no ballot directory: both keys keep blocking, and the reader says no verifier was passed", async () => {
    world = { comments: [ledgerOnBot(SHARED_LEDGER)], threads: [sharedThread()] };
    const r = await replay();
    expect(r.out).toContain("ai-review findings outcome: BLOCKED");
    expect(r.code).not.toBe(0);
    expect(`${r.out}${r.err}`).toContain(SPLIT_NO_VERIFIER_NOTE);
  });

  test("one dissenting ballot, or only two voters: BLOCKED", async () => {
    world = { comments: [ledgerOnBot(SHARED_LEDGER)], threads: [sharedThread()] };
    const dissent = await replay([], { [BALLOT_VAR]: ballots(3, (v) => v !== 2) });
    expect(dissent.out).toContain("ai-review findings outcome: BLOCKED");
    const two = await replay([], { [BALLOT_VAR]: ballots(2, () => true) });
    expect(two.out).toContain("ai-review findings outcome: BLOCKED");
  });
});

describe("#4365: the module and the workflow's jq read the same inputs the same way", () => {
  const BODIES: Array<[string, string]> = [
    ["a plain ledger", ledgerComment([{ round: 1, verdict: "BLOCK", findings: [] }])],
    ["the marker twice", `${MARKER}\nfirst\n${MARKER}\n\n\`\`\`json\n{"rounds":[{"round":1}]}\n\`\`\`\n`],
    ["two fences, the first one read", `${MARKER}\n\`\`\`json\n[{"round":1}]\n\`\`\`\ntext\n\`\`\`json\n[{"round":2}]\n\`\`\`\n`],
    ["no marker", "```json\n[]\n```\n"],
    ["no fence", `${MARKER}\nnothing here`],
    ["a fence that never closes", `${MARKER}\n\`\`\`json\n[{"round":1}]`],
    ["a fence line with nothing after it", `${MARKER}\n\`\`\`json`],
  ];

  for (const [name, body] of BODIES) {
    test(`the fenced ledger block, ${name}`, () => {
      const r = spawnSync("jq", ["-r", "--arg", "m", MARKER, "--arg", "f", "```json", FENCED_JQ], {
        input: JSON.stringify({ body }),
        encoding: "utf8",
      });
      const mine = ledgerBlock(body);
      if (r.status === 0) expect(mine).toBe(r.stdout.slice(0, -1));
      else expect(mine, "jq errored, so the module must read no block").toBeNull();
    });
  }

  // Out of order, a fractional round, a duplicate round, null and false findings, a missing verdict, junk entries.
  const MESSY: unknown[] = [
    { round: 3, verdict: "BLOCK", findings: [{ n: 3 }] },
    "junk",
    { round: 1, verdict: "BLOCK", findings: [{ n: 1 }] },
    { round: 2.5, findings: null },
    { round: 2, verdict: "BLOCK", findings: false },
    { round: 2, verdict: "PASS", findings: [{ n: "second 2" }] },
    { verdict: "BLOCK", findings: [{ n: "no number" }] },
    { round: "4", verdict: "BLOCK", findings: [{ n: "string round" }] },
    null,
  ];

  test("the default round, and the round chosen, match the workflow's reading and round filters", () => {
    for (const shape of ["array", "object"] as const) {
      const block = JSON.stringify(shape === "array" ? MESSY : { rounds: MESSY });
      const reading = jq(["-r", "--arg", "d", "", READING_JQ], block).trim().split(" ");
      const rounds = ledgerRounds(block) as Record<string, unknown>[];
      const last = selectRound(rounds, null);
      expect(last.ok).toBe(true);
      expect(String(last.ok && last.round), `${shape}: the default last round`).toBe(reading[1]);
      for (const at of [1, 2, 3]) {
        const theirs = JSON.parse(jq(["-c", "--argjson", "at", String(at), ROUND_JQ], block));
        const mine = selectRound(rounds, at);
        expect(mine.ok, `${shape}: round ${at}`).toBe(true);
        expect(mine.ok && mine.payload, `${shape}: round ${at}`).toEqual(theirs);
      }
    }
  });

  test("a round the ledger does not hold is a reason here and `{}` there, never a payload", () => {
    const rounds = ledgerRounds(JSON.stringify(MESSY)) as Record<string, unknown>[];
    expect(selectRound(rounds, 9).ok).toBe(false);
    expect(JSON.parse(jq(["-c", "--argjson", "at", "9", ROUND_JQ], JSON.stringify(MESSY)))).toEqual({ findings: [], verdict: null });
  });

  const NODES: unknown[] = [
    { id: "A", isResolved: false, comments: { nodes: [{ body: "root", author: { __typename: "Bot", login: "b" } }, { body: "split to #5", author: { __typename: "User", login: "u" } }, { body: null, author: null }] } },
    { id: "B", isResolved: true, comments: { nodes: [] } },
    { id: "C", isResolved: false },
    { id: "D", comments: { nodes: [{ body: "only the root" }] } },
  ];

  test("the literals the module copies from the workflow are still in the workflow", () => {
    const query = (readFileSync(join(ROOT, "lib", "ai-review-replay.ts"), "utf8").match(/const THREADS_QUERY =\s*"([^"]+)"/) ?? [])[1];
    expect(query, "the module's GraphQL query").toBeTruthy();
    expect(WORKFLOW, "the workflow's GraphQL query").toContain(query);
    expect(WORKFLOW).toContain("github-actions[bot]");
    expect(WORKFLOW).toContain(MARKER);
  });

  test("the thread reshape equals the workflow's jq, node by node", () => {
    const response = JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: NODES } } } } });
    const theirs = JSON.parse(jq(["-c", "--argjson", "acc", "[]", THREADS_JQ], response));
    expect(reshapeThreads(NODES)).toEqual(theirs);
  });

  test("the split issue numbers equal the workflow's: distinct, string-sorted, capped at ten", () => {
    const body = (nums: string[]) => nums.map((n) => `split to #${n}`).join(", ");
    const replies = (b: string) => [{ body: b, bot: false, login: "u" }];
    const many = Array.from({ length: 12 }, (_, i) => String(i + 1));
    const cases: Json[][] = [
      [{ replies: replies("Split To #3, and again split to #3") }, { replies: replies("split to #10") }, { replies: replies("split to #2") }],
      [{ replies: replies(body(many)) }],
      [{ replies: [{ body: null }, "junk", { body: 4 }] }, { replies: null }, "junk" as unknown as Json, {}],
    ];
    for (const threads of cases) {
      const theirs = jq(["-r", NUMS_JQ], JSON.stringify(threads)).split("\n").filter((l) => l !== "");
      expect(splitIssueNumbers(threads)).toEqual(theirs);
    }
    expect(splitIssueNumbers([{ replies: replies("Split To #3, split to #10, split to #2") }])).toEqual(["10", "2", "3"]);
    expect(splitIssueNumbers([{ replies: replies(body(many)) }])).toHaveLength(10);
  });
});

type Json = Record<string, unknown>;

