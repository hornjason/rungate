/**
 * `rungate ai-review-reply` (#3848): list the finding threads that owe a reply
 * and post exactly one reply to one of them.
 *
 * This is work toward the criterion CRC-B8 states, in the weak sense only: the
 * rule does not change, this lowers the price of meeting it, so the criterion
 * is not ticked from here.
 *
 * Both cases run the script end to end against a stub `gh` on PATH that serves
 * the thread list, records the one mutation that posts, and serves the list
 * again afterwards, so the "re-read and refuse unless it cleared" step is
 * exercised and not assumed.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CLI_COMMANDS } from "../lib/cli-commands";
import { replyDisposition } from "../lib/finding-reply-disposition";
import {
  AI_REVIEW_THREAD_POPULATION_MARKER,
  AI_REVIEW_THREAD_SEVERITY_MARKER,
  populationDeclared,
} from "../lib/scaffold/ai-review-findings";
import { AI_REVIEW_THREAD_KEY_MARKER } from "../lib/scaffold/ai-review-step";

const ROOT = join(import.meta.dir, "..");

interface Fixture {
  title: string;
  population?: number;
  severity?: string;
  replies?: { body: string; bot?: boolean }[];
  /** The thread is resolved on GitHub. Default: open. `null`: the query did not say. */
  resolved?: boolean | null;
  /** A raw thread key (`file\0t:<cited text>\0title`), so the cited line can be gone at the head. */
  key?: string;
}

const HEAD = "c".repeat(40);
const REMOVER = "b".repeat(40);
const RUN_FINISHED = { name: "AI Review", status: "completed", conclusion: "success", id: 1 };
const GONE_KEY = "lib/x.ts\u0000t:const oldline = 1;\u0000Cites a removed line";

/** A, B, C, D of the issue: plain; advisory class; blocking class with a plain reply; blocking class, answered. */
const THREADS: Fixture[] = [
  { title: "Plain finding" },
  { title: "Advisory class finding", population: 3, severity: "low" },
  { title: "Blocking class finding", population: 2, severity: "high", replies: [{ body: "Unimportant: x" }] },
  {
    title: "Answered class finding",
    population: 2,
    severity: "high",
    replies: [{ body: "Fixed: x. population: 2 sites, 0 defective — search: y" }],
    resolved: true,
  },
];

function graphql(threads: Fixture[]) {
  return {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: threads.map((t, i) => {
              const key = `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(t.key ?? t.title).toString("base64")} -->`;
              const pop = t.population === undefined ? "" : `\n<!-- ${AI_REVIEW_THREAD_POPULATION_MARKER} ${t.population} -->`;
              const sev = t.severity === undefined ? "" : `\n<!-- ${AI_REVIEW_THREAD_SEVERITY_MARKER} ${t.severity} -->`;
              return {
                id: `T${i}`,
                path: "lib/x.ts",
                line: 10 + i,
                isResolved: t.resolved === null ? undefined : (t.resolved ?? false),
                comments: {
                  nodes: [
                    { body: `**medium** — ${t.title}\n\n${key}${pop}${sev}`, author: { __typename: "Bot", login: "github-actions" }, originalCommit: { oid: "a".repeat(40) } },
                    ...(t.replies ?? []).map(r => ({
                      body: r.body,
                      author: { __typename: r.bot ? "Bot" : "User", login: "x" },
                      originalCommit: { oid: "a".repeat(40) },
                    })),
                  ],
                },
              };
            }),
          },
        },
      },
    },
  };
}

/** `thread` gains a person's reply after the mutation, unless `afterUnchanged`. */
function run(
  argv: string[],
  opts: {
    afterUnchanged?: boolean;
    threads?: Fixture[];
    mutationFails?: boolean;
    /** The head's `AI Review` runs as the API lists them. Default: one finished run. */
    runs?: object[];
    /** The call that lists the runs fails. */
    runsFail?: boolean;
    /** The call that reads the head sha fails. */
    headFails?: boolean;
    /** The ledger holds no measured round for the head. */
    noRound?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-reply-"));
  try {
    const before = opts.threads ?? THREADS;
    const after = before.map((t, i) => {
      const target = argv[argv.indexOf("--thread") + 1];
      return `T${i}` === target && !opts.afterUnchanged
        ? {
            ...t,
            // What GitHub would hold after the post: the reply the call asked for.
            replies: [
              ...(t.replies ?? []),
              { body: argv.includes("--population") ? "Fixed: r. population: 2 sites, 0 defective — search: y" : "Fixed: r" },
            ],
          }
        : t;
    });
    writeFileSync(join(dir, "before.json"), JSON.stringify(graphql(before)));
    writeFileSync(join(dir, "after.json"), JSON.stringify(graphql(after)));
    writeFileSync(join(dir, "runs.json"), JSON.stringify({ workflow_runs: opts.runs ?? [RUN_FINISHED] }));
    // The ledger comment holding a measured round for the head: what makes a success run cover it.
    writeFileSync(
      join(dir, "comments.json"),
      JSON.stringify([
        {
          id: 1,
          body:
            "<!-- rungate:ai-review-ledger:v1 -->\n```json\n" +
            JSON.stringify({ rounds: opts.noRound ? [] : [{ round: 1, sha: HEAD, findings: [], verdict: "pass" }] }) +
            "\n```",
          user: { login: "github-actions[bot]", type: "Bot" },
        },
      ]),
    );
    writeFileSync(join(dir, "commits.json"), JSON.stringify([{ sha: "a".repeat(40) }, { sha: REMOVER }]));
    writeFileSync(
      join(dir, "remover.json"),
      JSON.stringify({ files: [{ filename: "lib/x.ts", patch: "@@ -1,1 +1,1 @@\n-const oldLine = 1;\n+const newLine = 2;" }] }),
    );
    const stub = `#!/bin/bash
D="${dir}"
case "$*" in
  *mutation*)
    ${opts.mutationFails ? 'echo denied >&2; exit 1' : ""}
    for a in "$@"; do
      case "$a" in
        body=*) printf '%s' "\${a#body=}" > "$D/body.txt" ;;
        id=*) printf '%s' "\${a#id=}" > "$D/id.txt" ;;
      esac
    done
    echo posted >> "$D/posts.log"
    echo '{"data":{}}' ;;
  *graphql*)
    if [ -f "$D/posts.log" ]; then cat "$D/after.json"; else cat "$D/before.json"; fi ;;
  *actions/workflows*)
    ${opts.runsFail ? 'echo "HTTP 502" >&2; exit 1' : 'cat "$D/runs.json"'} ;;
  *pulls/7/commits*) cat "$D/commits.json" ;;
  *repos/o/r/commits/*) cat "$D/remover.json" ;;
  *repos/o/r/contents/*) echo 'const newLine = 2;' ;;
  *issues/7/comments*) cat "$D/comments.json" ;;
  *pulls/7\\ --jq\\ .head.sha) ${opts.headFails ? 'echo "HTTP 404" >&2; exit 1' : `echo ${HEAD}`} ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`;
    writeFileSync(join(dir, "gh"), stub);
    chmodSync(join(dir, "gh"), 0o755);
    const r = spawnSync("bun", ["scripts/ai-review-reply.ts", "--repo", "o/r", "--pr", "7", ...argv], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    const posts = existsSync(join(dir, "posts.log")) ? readFileSync(join(dir, "posts.log"), "utf8").trim().split("\n").length : 0;
    const body = existsSync(join(dir, "body.txt")) ? readFileSync(join(dir, "body.txt"), "utf8") : null;
    const id = existsSync(join(dir, "id.txt")) ? readFileSync(join(dir, "id.txt"), "utf8") : null;
    return { code: r.status, out: `${r.stdout}${r.stderr}`, posts, body, id };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("ai-review-reply --list (#3848)", () => {
  test("names every owing thread, one line each: id, path:line, first line, form", () => {
    const r = run(["--list"]);
    expect(r.code).toBe(0);
    const lines = r.out.trim().split("\n");
    expect(lines).toEqual([
      "T0 lib/x.ts:10 Plain finding reply",
      "T1 lib/x.ts:11 Advisory class finding reply",
      "T2 lib/x.ts:12 Blocking class finding population",
    ]);
    expect(r.posts).toBe(0);
  });

  // (c) CRC-B8 / #4289: the all-clear, and only for a finished head with every thread answered and resolved.
  test("control: a finished head with every thread replied to or resolved says so and exits zero", () => {
    const r = run(["--list"], { threads: [THREADS[3]!, { title: "Replied", replies: [{ body: "Intentional: x" }], resolved: true }] });
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("ai-review-reply: no thread owes a reply.");
  });

  // (a) PR #4277: the shepherd listed before ai-review posted its threads.
  test.each([
    ["in progress", [{ name: "AI Review", status: "in_progress", conclusion: null, id: 2 }]],
    ["queued", [{ name: "AI Review", status: "queued", conclusion: null, id: 2 }]],
    ["no run at all", []],
    ["a finished run beside a re-run in progress", [RUN_FINISHED, { name: "AI Review", status: "in_progress", conclusion: null, id: 3 }]],
  ])("a head whose review is %s names the head, exits non-zero and never prints the all-clear", (_why, runs) => {
    const r = run(["--list"], { threads: [], runs });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("has not finished");
    expect(r.out).toContain(HEAD);
    expect(r.out).not.toContain("no thread owes a reply");
  });

  // (b) fleetglass PR #665: two threads whose cited lines a later commit removed.
  test("open threads whose cited lines are gone at the head print resolve lines, not the all-clear", () => {
    const r = run(["--list"], {
      threads: [
        { title: "First removed", key: GONE_KEY },
        { title: "Second removed", key: GONE_KEY },
      ],
    });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("no thread owes a reply");
    const short = REMOVER.slice(0, 7);
    expect(r.out.trim().split("\n")).toEqual([
      `T0 lib/x.ts:10 First removed resolve (answered by ${short})`,
      `T1 lib/x.ts:11 Second removed resolve (answered by ${short})`,
    ]);
  });

  // PR #4253 / #4270: replied to, and still open, which main's conversation-resolution rule blocks.
  test("an open thread a person already replied to prints a resolve line", () => {
    const r = run(["--list"], { threads: [{ title: "Replied but open", replies: [{ body: "Intentional: x" }] }] });
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("T0 lib/x.ts:10 Replied but open resolve (answered)");
  });

  test("a run list that cannot be read refuses as UNMEASURED and never prints the all-clear", () => {
    const r = run(["--list"], { threads: [], runsFail: true });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("UNMEASURED");
    expect(r.out).not.toContain("no thread owes a reply");
  });

  // The status refuses these heads (answeredStatus); --list reads the same facts and must not print the all-clear.
  test.each([
    ["a run that ended failure", { runs: [{ name: "AI Review", status: "completed", conclusion: "failure", id: 4 }] }],
    ["a run that was cancelled", { runs: [{ name: "AI Review", status: "completed", conclusion: "cancelled", id: 4 }] }],
    ["a success run with no measured round", { noRound: true }],
  ])("a head covered by no review (%s) is refused as UNMEASURED, not listed clear", (_why, opts) => {
    const r = run(["--list"], { threads: [], ...opts });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("UNMEASURED");
    expect(r.out).not.toContain("no thread owes a reply");
  });

  test("a head sha that cannot be read refuses as UNMEASURED", () => {
    const r = run(["--list"], { threads: [], headFails: true });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("head sha was not read");
    expect(r.out).not.toContain("no thread owes a reply");
  });

  test("a thread whose resolution was not read refuses as UNMEASURED", () => {
    const r = run(["--list"], { threads: [{ title: "Replied", replies: [{ body: "Intentional: x" }], resolved: null }] });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("UNMEASURED");
    expect(r.out).not.toContain("no thread owes a reply");
  });
});

describe("ai-review-reply --thread (#3848)", () => {
  const fixed = ["--word", "Fixed", "--reason", "moved the check"];

  test("a population thread without --population and --search posts nothing and fails", () => {
    const r = run(["--thread", "T2", ...fixed]);
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("population");
  });

  test("with --population and --search it posts one body both readers accept", () => {
    const r = run(["--thread", "T2", ...fixed, "--population", "2,0", "--search", "grep -rn y src"]);
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.id).toBe("T2");
    expect(populationDeclared(r.body)).toBe(true);
    expect(replyDisposition(r.body!)).toBe("fixed");
    expect(r.body!.startsWith("Fixed: moved the check")).toBe(true);
  });

  test("a plain thread takes a word and a reason, and the body is exactly that", () => {
    const r = run(["--thread", "T0", "--word", "Intentional", "--reason", "the cap is meant"]);
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.body).toBe("Intentional: the cap is meant");
  });

  test("an advisory population thread takes a plain reply, as the status already allows", () => {
    const r = run(["--thread", "T1", "--word", "Unimportant", "--reason", "a nit"]);
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
  });

  test.each([["Done"], ["fixed up"], [""]])("a word outside the four (%p) posts nothing", word => {
    const r = run(["--thread", "T0", "--word", word, "--reason", "r"]);
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
  });

  test("an empty reason posts nothing", () => {
    const r = run(["--thread", "T0", "--word", "Fixed", "--reason", "  "]);
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
  });

  test.each([["0,0"], ["3,5"], ["two,1"], ["2"]])("a population of %p posts nothing", pop => {
    const r = run(["--thread", "T2", ...fixed, "--population", pop, "--search", "y"]);
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
  });

  test("a thread that owes nothing is refused before anything is posted", () => {
    const r = run(["--thread", "T3", ...fixed]);
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("owes no reply");
  });

  test("an unknown thread id is refused", () => {
    const r = run(["--thread", "NOPE", ...fixed]);
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
  });

  test("when the re-read still lists the thread, it exits non-zero", () => {
    const r = run(["--thread", "T0", ...fixed], { afterUnchanged: true });
    expect(r.posts).toBe(1);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("still owes");
  });

  test("a mutation that fails exits non-zero and says nothing was posted", () => {
    const r = run(["--thread", "T0", ...fixed], { mutationFails: true });
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
  });

  test("--list and --thread together are refused: one thing per call", () => {
    const r = run(["--list", "--thread", "T0", ...fixed]);
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
  });
});

describe("ai-review-reply: registration", () => {
  test("the command is registered and its usage names the list form the status points at", () => {
    const c = (CLI_COMMANDS as Record<string, { script: string; usage: string }>)["ai-review-reply"];
    expect(c?.script).toBe("scripts/ai-review-reply.ts");
    expect(c?.usage).toContain("--list");
  });
});
