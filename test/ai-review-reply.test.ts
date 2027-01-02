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

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CLI_COMMANDS } from "../lib/cli-commands";
import { readPipelineAccount } from "../lib/config-readers";
import { LINE_CITATION } from "../lib/line-citation";
import { findingFromThreadKey, findingId, splitDemotionFromThreads, splitTargets } from "../lib/ai-review-split";
import { appendReviewNote, notesLinesRecoverable, parseArgs, REPLY_REFUSED, REVIEW_NOTES_PATH, reviewNoteLine, type ReviewCommentRow } from "../scripts/ai-review-reply";
import { replyDisposition, replyNamedFinding } from "../lib/finding-reply-disposition";
import { productionSuppression } from "../lib/ai-review-suppression";
import {
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_SEVERITY_KEY,
  AI_REVIEW_THREAD_POPULATION_MARKER,
  AI_REVIEW_THREAD_SEVERITY_MARKER,
  AI_REVIEW_VERDICT_KEY,
  answeredStatus,
  populationDeclared,
  readAiReviewFindings,
} from "../lib/scaffold/ai-review-findings";
import { AI_REVIEW_THREAD_KEY_MARKER } from "../lib/scaffold/ai-review-step";

const ROOT = join(import.meta.dir, "..");
/** The login the split gate trusts: what the script reads from the committed config. */
const PIPELINE = readPipelineAccount(ROOT) ?? "";

const SCRATCH: string[] = [];
/**
 * #4768: a throwaway checkout whose origin is `github.com/<repo>`, with a config naming `account` (none when
 * null). The script reads the account from a checkout of the repository `--repo` names, never from where it
 * happens to run, so every run below starts in one of these.
 */
function checkout(repo: string, account: string | null): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ai-review-reply-checkout-")));
  SCRATCH.push(dir);
  for (const argv of [["init", "-q"], ["remote", "add", "origin", `https://github.com/${repo}.git`]]) {
    const r = spawnSync("git", ["-C", dir, ...argv], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${argv.join(" ")} failed: ${r.stderr}`);
  }
  mkdirSync(join(dir, ".claude/rungate"), { recursive: true });
  writeFileSync(join(dir, ".claude/rungate/config.json"), JSON.stringify(account === null ? {} : { board: { pipelineAccount: account } }));
  return dir;
}
/** The checkout of the fixture repository `o/r` that the runs below use unless a test says otherwise. */
const HOME = checkout("o/r", PIPELINE);
afterAll(() => {
  for (const d of SCRATCH) rmSync(d, { recursive: true, force: true });
});

interface Fixture {
  title: string;
  population?: number;
  severity?: string;
  replies?: { body: string; bot?: boolean; login?: string }[];
  /** The thread is resolved on GitHub. Default: open. `null`: the query did not say. */
  resolved?: boolean | null;
  /** A raw thread key (`file\0t:<cited text>\0title`), so the cited line can be gone at the head. */
  key?: string;
  /** Where the thread sits, when it is not `lib/x.ts:<10 + index>`. */
  path?: string;
  line?: number;
  /** Where the thread was first posted, when a push has moved `line`. */
  originalLine?: number;
  /** More raw keys on the same thread, as a thread shared by rewordings holds them (#4356). */
  extraKeys?: string[];
  /** A plain comment thread: no finding marker in its first comment (#4411). */
  plain?: boolean;
  /** GitHub says the thread has more comments than the query returned. */
  moreComments?: boolean;
}

/** The one line `--list` ends with when it lists a thread (#4305). */
const SPLIT_HINT =
  'a finding a Decisions ruling split into its own open issue: ai-review-reply --thread <id> --word Intentional --split <N> [--key <position|digest> on a thread that lists choices; the ai-review gate\x27s `finding N` number is not a position, copy its `(digest <hex>)`] --reason "<why>" (<id> is a thread node id PRRT_… or the numeric id of any comment on the thread)';

/** #5488: the line under every thread that prints choice lines. */
const PLAIN_WORD_HINT =
  "  a plain --word Fixed|Wrong|Unimportant|Noted answers the findings listed above; --key is for --split, a finding re-raised under another key, or a per-finding answer";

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

/** The numeric id (`databaseId`) of thread `i`'s comment `j` (0 is the opener): `1000 + 10i + j`. */
function commentId(i: number, j: number): number {
  return 1000 + 10 * i + j;
}

function graphql(threads: Fixture[]) {
  return {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: threads.map((t, i) => {
              const key = [t.key ?? t.title, ...(t.extraKeys ?? [])]
                .map(k => `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(k).toString("base64")} -->`)
                .join("\n");
              const pop = t.population === undefined ? "" : `\n<!-- ${AI_REVIEW_THREAD_POPULATION_MARKER} ${t.population} -->`;
              const sev = t.severity === undefined ? "" : `\n<!-- ${AI_REVIEW_THREAD_SEVERITY_MARKER} ${t.severity} -->`;
              return {
                id: `T${i}`,
                path: t.path ?? "lib/x.ts",
                line: t.line ?? 10 + i,
                originalLine: t.originalLine,
                isResolved: t.resolved === null ? undefined : (t.resolved ?? false),
                comments: {
                  pageInfo: { hasNextPage: t.moreComments === true, endCursor: null },
                  nodes: [
                    { databaseId: commentId(i, 0), body: t.plain ? t.title : `**medium** — ${t.title}\n\n${key}${pop}${sev}`, author: { __typename: "Bot", login: "github-actions" }, originalCommit: { oid: "a".repeat(40) } },
                    ...(t.replies ?? []).map((r, j) => ({
                      databaseId: commentId(i, j + 1),
                      body: r.body,
                      author: { __typename: r.bot ? "Bot" : "User", login: r.login ?? "x" },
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
    /** #5007: the `resolveReviewThread` mutation fails. */
    resolveFails?: boolean;
    /** The head's `AI Review` runs as the API lists them. Default: one finished run. */
    runs?: object[];
    /** The call that lists the runs fails. */
    runsFail?: boolean;
    /** The call that reads the review threads fails (#4347). */
    threadsFail?: boolean;
    /** Where the script runs. Default: a checkout of `o/r` whose config names the pipeline account (#4768). */
    cwd?: string;
    /** The call that reads the account the token posts as (`gh api user`) fails (#4768). */
    viewerFails?: boolean;
    /** The call that reads the replies of each thread (the split reader) fails (#4625). */
    splitReadFails?: boolean;
    /** The call that reads the head sha fails. */
    headFails?: boolean;
    /** The ledger holds no measured round for the head. */
    noRound?: boolean;
    /** The call that lists the PR comments (the ledger) fails. */
    commentsFail?: boolean;
    /** The file the contents API serves, for every path (#4739: a ledger finding is keyed by the text at its own line). */
    contents?: string;
    /** The ledger's rounds, as written, in place of the one empty round (#4739). */
    ledgerRounds?: object[];
    /** The ledger comment's body as it is, in place of one built from the rounds (#4739). */
    ledgerBody?: string;
    /** Continuation comments of a split ledger, as further bot comments (#4568, #4739). */
    ledgerParts?: string[];
    /** `repos/o/r/issues/<n>` as the API serves it, by number. A number not listed is a 404. */
    issues?: Record<string, object>;
    /** The login the token posts as (`gh api user`). Default: the pipeline account. */
    viewer?: string;
    /** After the post, serve the thread with the body that was posted, as `viewer`, not a canned "Fixed: r" (#4305). */
    echoPost?: boolean;
    /** With `echoPost`: the re-read holds the thread resolved (#5137). */
    resolvedOnReread?: boolean;
    /** Extra environment for the script (#4356: the ballot directory). */
    env?: Record<string, string>;
    /** #4832: the review comments `gh api --paginate --slurp` serves (one page), and each PR's `merged_at` (absent: not merged). */
    prComments?: object[];
    merged?: Record<string, string>;
    /** The call that lists the review comments fails. */
    prCommentsFail?: boolean;
    /** Run without `--pr 7` (a `--since` sweep). */
    noPr?: boolean;
    /** Every gh call prints a `hint:` block on stderr, as gh 2.106 does after `gh pr view` of an open PR (#4792). */
    hint?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-reply-"));
  try {
    const before = opts.threads ?? THREADS;
    const after = before.map((t, i) => {
      const given = argv[argv.indexOf("--thread") + 1] ?? "";
      // A numeric --thread is a comment id (#4449): the thread it sits on is the one that gains the reply.
      // #4607: the same id as `r<id>` or `…#discussion_r<id>`.
      const digits = /^(?:r|.*#discussion_r)?(\d+)$/.exec(given)?.[1];
      const target = digits !== undefined ? `T${Math.floor((Number(digits) - 1000) / 10)}` : given;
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
    for (const [n, issue] of Object.entries(opts.issues ?? {})) writeFileSync(join(dir, `issue-${n}.json`), JSON.stringify(issue));
    // What GitHub holds after a post: the same threads, the posted body appended to the thread it went to.
    writeFileSync(
      join(dir, "echo.ts"),
      `import { readFileSync } from "node:fs";
const d = process.argv[2];
const doc = JSON.parse(readFileSync(d + "/before.json", "utf8"));
const id = readFileSync(d + "/id.txt", "utf8");
const body = readFileSync(d + "/body.txt", "utf8");
for (const n of doc.data.repository.pullRequest.reviewThreads.nodes) {
  if (n.id === id) {
    n.comments.nodes.push({ body, author: { __typename: "User", login: process.argv[3] }, originalCommit: { oid: "a".repeat(40) } });
    if (process.argv[4] === "resolved") n.isResolved = true;
  }
}
console.log(JSON.stringify(doc));
`,
    );
    writeFileSync(join(dir, "runs.json"), JSON.stringify({ workflow_runs: opts.runs ?? [RUN_FINISHED] }));
    // The ledger comment holding a measured round for the head: what makes a success run cover it.
    writeFileSync(
      join(dir, "comments.json"),
      JSON.stringify([
        {
          id: 1,
          body:
            opts.ledgerBody ??
            "<!-- rungate:ai-review-ledger:v1 -->\n```json\n" +
              JSON.stringify({ rounds: opts.noRound ? [] : (opts.ledgerRounds ?? [{ round: 1, sha: HEAD, findings: [], verdict: "pass" }]) }) +
              "\n```",
          user: { login: "github-actions[bot]", type: "Bot" },
        },
        ...(opts.ledgerParts ?? []).map((body, i) => ({ id: 2 + i, body, user: { login: "github-actions[bot]", type: "Bot" } })),
      ]),
    );
    writeFileSync(join(dir, "contents.txt"), opts.contents ?? "const newLine = 2;\n");
    writeFileSync(join(dir, "commits.json"), JSON.stringify([{ sha: "a".repeat(40) }, { sha: REMOVER }]));
    writeFileSync(
      join(dir, "remover.json"),
      JSON.stringify({ files: [{ filename: "lib/x.ts", patch: "@@ -1,1 +1,1 @@\n-const oldLine = 1;\n+const newLine = 2;" }] }),
    );
    const stub = `#!/bin/bash
D="${dir}"
${opts.hint ? `printf 'hint: run gh event listen to follow this pull request\\nhint: 1 of 3 checks pending\\n' >&2` : ":"}
echo "\${GH_NO_UPDATE_NOTIFIER:-unset}" >> "$D/env.log"
case "$*" in
  *resolveReviewThread*)
    # #5007: the one mutation that resolves a thread; it is recorded apart from the posts.
    ${opts.resolveFails ? 'echo "resolve denied" >&2; exit 1' : ""}
    for a in "$@"; do
      case "$a" in
        id=*) echo "\${a#id=}" >> "$D/resolves.log" ;;
      esac
    done
    echo '{"data":{}}' ;;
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
    ${opts.threadsFail ? 'echo "HTTP 502" >&2; exit 1' : ":"}
    # #4625: the split reader's query (no isResolved) fails while the listing's own query is served.
    ${opts.splitReadFails ? 'case "$*" in *isResolved*) ;; *) echo "HTTP 502" >&2; exit 1 ;; esac' : ":"}
    # #4449: GitHub serves a field only when the query names it, so databaseId is stripped unless the query asked.
    case "$*" in *databaseId*) strip=cat ;; *) strip="sed s/.databaseId.:[0-9]*,//g" ;; esac
    if [ -f "$D/posts.log" ]; then { ${opts.echoPost ? `bun "$D/echo.ts" "$D" "${opts.viewer ?? PIPELINE}" ${opts.resolvedOnReread ? "resolved" : "open"}` : 'cat "$D/after.json"'}; } | $strip; else $strip < "$D/before.json"; fi ;;
  *user\\ --jq*) ${opts.viewerFails ? 'echo "HTTP 401" >&2; exit 1 ;;' : `echo ${opts.viewer ?? PIPELINE} ;;`}
  *actions/workflows*)
    ${opts.runsFail ? 'echo "HTTP 502" >&2; exit 1' : 'cat "$D/runs.json"'} ;;
  *pulls/comments*|*pulls/7/comments*)
    # The call must page and slurp, and a sweep must carry its date: a stub that served any call hid a mutant dropping either.
    case "$*" in *--paginate*--slurp*) ;; *) echo "no --paginate --slurp: $*" >&2; exit 9 ;; esac
    case "$*" in *pulls/comments*) case "$*" in *since=2026-12-16T00:00:00Z*) ;; *) echo "no since: $*" >&2; exit 9 ;; esac ;; esac
    ${opts.prCommentsFail ? 'echo "HTTP 502" >&2; exit 1 ;;' : 'cat "$D/pr-comments.json" ;;'}
  *pulls/[0-9]*\\ --jq\\ .merged_at) all="$*"; n="\${all##*pulls/}"; n="\${n%% *}"; if [ -f "$D/merged-$n.txt" ]; then cat "$D/merged-$n.txt"; else echo null; fi ;;
  *pulls/7/commits*) cat "$D/commits.json" ;;
  *repos/o/r/commits/*) cat "$D/remover.json" ;;
  *repos/o/r/contents/*) cat "$D/contents.txt" ;;
  *issues/7/comments*) ${opts.commentsFail ? "echo denied >&2; exit 1 ;;" : "cat \"$D/comments.json\" ;;"}
  *pulls/7\\ --jq\\ .head.sha) ${opts.headFails ? 'echo "HTTP 404" >&2; exit 1' : `echo ${HEAD}`} ;;
  *repos/o/r/issues/[0-9]*)
    all="$*"; n="\${all##*issues/}"; n="\${n%% *}"
    if [ -f "$D/issue-$n.json" ]; then cat "$D/issue-$n.json"; else echo "HTTP 404" >&2; exit 1; fi ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`;
    writeFileSync(join(dir, "pr-comments.json"), JSON.stringify([opts.prComments ?? []]));
    for (const [n, at] of Object.entries(opts.merged ?? {})) writeFileSync(join(dir, `merged-${n}.txt`), `${at}\n`);
    writeFileSync(join(dir, "gh"), stub);
    chmodSync(join(dir, "gh"), 0o755);
    const r = spawnSync("bun", [join(ROOT, "scripts/ai-review-reply.ts"), "--repo", "o/r", ...(opts.noPr ? [] : ["--pr", "7"]), ...argv], {
      cwd: opts.cwd ?? HOME,
      encoding: "utf8",
      env: { ...process.env, ...opts.env, PATH: `${dir}:${process.env.PATH}` },
    });
    const posts = existsSync(join(dir, "posts.log")) ? readFileSync(join(dir, "posts.log"), "utf8").trim().split("\n").length : 0;
    const body = existsSync(join(dir, "body.txt")) ? readFileSync(join(dir, "body.txt"), "utf8") : null;
    const id = existsSync(join(dir, "id.txt")) ? readFileSync(join(dir, "id.txt"), "utf8") : null;
    const envSeen = existsSync(join(dir, "env.log")) ? readFileSync(join(dir, "env.log"), "utf8").trim().split("\n") : [];
    const resolves = existsSync(join(dir, "resolves.log")) ? readFileSync(join(dir, "resolves.log"), "utf8").trim().split("\n") : [];
    return { code: r.status, out: `${r.stdout}${r.stderr}`, posts, body, id, envSeen, resolves };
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
      SPLIT_HINT,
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

  // #4347 (CRC-B8): the threads already on the PR are listed while the head's review runs, then it refuses.
  test.each([
    ["in progress", [{ name: "AI Review", status: "in_progress", conclusion: null, id: 2 }]],
    ["queued", [{ name: "AI Review", status: "queued", conclusion: null, id: 2 }]],
    ["no run at all", []],
  ])("a head whose review is %s lists its open threads, then still refuses without the all-clear (#4347)", (_why, runs) => {
    const r = run(["--list"], { threads: [{ title: "Open one" }, { title: "Open two", replies: [{ body: "Intentional: x" }] }], runs });
    expect(r.code).toBe(1);
    expect(r.out).toContain("T0 lib/x.ts:10 Open one reply");
    expect(r.out).toContain("T1 lib/x.ts:11 Open two resolve (answered)");
    expect(r.out).toContain("has not finished");
    expect(r.out).toContain(HEAD);
    expect(r.out).not.toContain("no thread owes a reply");
    expect(r.posts).toBe(0);
  });

  test("an unfinished head whose threads cannot be read refuses with the unfinished line (#4347)", () => {
    const r = run(["--list"], { threads: [{ title: "Open one" }], runs: [{ name: "AI Review", status: "in_progress", conclusion: null, id: 2 }], threadsFail: true });
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("T0");
    expect(r.out).toContain("has not finished");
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
      "  rungate ai-review-reply --repo o/r --pr 7 --resolve T0",
      `T1 lib/x.ts:11 Second removed resolve (answered by ${short})`,
      "  rungate ai-review-reply --repo o/r --pr 7 --resolve T1",
      SPLIT_HINT,
    ]);
  });

  // PR #4253 / #4270: replied to, and still open, which main's conversation-resolution rule blocks.
  test("an open thread a person already replied to prints a resolve line", () => {
    const r = run(["--list"], { threads: [{ title: "Replied but open", replies: [{ body: "Intentional: x" }] }] });
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toEqual([
      "T0 lib/x.ts:10 Replied but open resolve (answered)",
      "  rungate ai-review-reply --repo o/r --pr 7 --resolve T0",
      SPLIT_HINT,
    ]);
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
  ])("a head covered by no review (%s) is refused as NOT COVERED, not listed clear", (_why, opts) => {
    const r = run(["--list"], { threads: [], ...opts });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("ai-review-reply: NOT COVERED: ");
    expect(r.out).not.toContain("no thread owes a reply");
    expect(r.out).not.toContain("UNMEASURED");
    // #4483: the status description already carries the remedy; the reply adds none of its own.
    expect(r.out.split("unchanged-diff commit").length - 1).toBe(1);
    expect(r.out).not.toContain("not replayed");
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

  // #4411 (CRC-B8): a worker holding "finding N" can map it to a thread id.
  describe("--all (#4411)", () => {
    const resolvedThreads: Fixture[] = [
      { title: "First", replies: [{ body: "Fixed: a" }], resolved: true },
      { title: "A plain remark", plain: true, resolved: true },
      { title: "Second", replies: [{ body: "Intentional: b" }], resolved: true },
      { title: "Third", replies: [{ body: "Wrong: c" }], resolved: true },
    ];

    test("plain --list on all-resolved threads still prints only the all-clear", () => {
      const r = run(["--list"], { threads: resolvedThreads });
      expect(r.code).toBe(0);
      expect(r.out.trim()).toBe("ai-review-reply: no thread owes a reply.");
    });

    test("--list --all numbers every finding thread 1-3 with its id and `resolved`, leaving the plain comment out", () => {
      const r = run(["--list", "--all"], { threads: resolvedThreads });
      expect(r.code).toBe(0);
      expect(r.out.trim().split("\n")).toEqual([
        "1 T0 lib/x.ts:10 resolved",
        "2 T2 lib/x.ts:12 resolved",
        "3 T3 lib/x.ts:13 resolved",
      ]);
      expect(r.posts).toBe(0);
    });

    test("--all names owes, resolve and resolved in posting order", () => {
      const r = run(["--list", "--all"], {
        threads: [
          { title: "Done", replies: [{ body: "Fixed: a" }], resolved: true },
          { title: "Replied but open", replies: [{ body: "Intentional: x" }] },
          { title: "Unanswered" },
        ],
      });
      expect(r.code).toBe(0);
      expect(r.out.trim().split("\n")).toEqual([
        "1 T0 lib/x.ts:10 resolved",
        "2 T1 lib/x.ts:11 resolve",
        "3 T2 lib/x.ts:12 owes",
      ]);
    });

    test("--all with no finding thread says so rather than printing nothing", () => {
      const r = run(["--list", "--all"], { threads: [{ title: "A plain remark", plain: true }] });
      expect(r.code).toBe(0);
      expect(r.out.trim()).toBe("ai-review-reply: no finding thread on this PR.");
    });

    test("a thread whose resolution was not read refuses --all as UNMEASURED, never `resolved`", () => {
      const r = run(["--list", "--all"], { threads: [{ title: "Replied", replies: [{ body: "Intentional: x" }], resolved: null }] });
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("UNMEASURED");
      expect(r.out).not.toMatch(/^1 T0 .* resolved$/m);
    });

    test("--all without --list is refused", () => {
      const r = run(["--all"]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("--all goes with --list");
    });

    test("--all on an unfinished head lists the threads, then still refuses", () => {
      const r = run(["--list", "--all"], {
        threads: [{ title: "Open one" }],
        runs: [{ name: "AI Review", status: "in_progress", conclusion: null, id: 2 }],
      });
      expect(r.code).toBe(1);
      expect(r.out).toContain("1 T0 lib/x.ts:10 owes");
      expect(r.out).toContain("has not finished");
    });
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

  test("#4922: a Noted reply posts and writes nothing into the checkout, so a replay push finds it clean", () => {
    const cwd = checkout("o/r", PIPELINE);
    const r = run(["--thread", "T0", "--word", "noted", "--reason", "an empty body\nis an edge case no caller sends"], { cwd });
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.body).toBe("Noted: an empty body\nis an edge case no caller sends");
    expect(existsSync(join(cwd, "docs/review-notes.md"))).toBe(false);
    expect(r.out).toContain("the Noted reply is the record");
    // A checkout of another repository posts too and writes nothing: the reply no longer needs a checkout.
    const other = checkout("owner/b", PIPELINE);
    const o = run(["--thread", "T0", "--word", "Noted", "--reason", "an edge case"], { cwd: other });
    expect(o.code).toBe(0);
    expect(o.posts).toBe(1);
    expect(existsSync(join(other, "docs/review-notes.md"))).toBe(false);
  });

  test("#4815: a Fixed reply writes no note, and a refused Noted reply writes none either", () => {
    const cwd = checkout("o/r", PIPELINE);
    expect(run(["--thread", "T0", ...fixed], { cwd }).code).toBe(0);
    expect(existsSync(join(cwd, "docs/review-notes.md"))).toBe(false);
    expect(run(["--thread", "T0", "--word", "Noted", "--reason", "  "], { cwd }).code).not.toBe(0);
    expect(existsSync(join(cwd, "docs/review-notes.md"))).toBe(false);
  });

  test("#4922: a notes line never carries `path.ts:<N>`, the form the line-citation ratchet counts as a new citation", () => {
    const line = reviewNoteLine(4912, "lib/board-mirror.ts", 448, "an edge case");
    expect(line).toBe("- PR #4912 lib/board-mirror.ts (line 448) — an edge case");
    // The reading the ratchet takes of a markdown line: today's form is counted, the new one is not.
    expect([...`- PR #4912 lib/board-mirror.ts:448 — x`.matchAll(LINE_CITATION)]).toHaveLength(1);
    expect([...line.matchAll(LINE_CITATION)]).toHaveLength(0);
    // And a line the sweep writes for a path with the .json and .js endings reads the same way.
    for (const p of ["a.js", "b/c.json", "d.ts"]) expect([...reviewNoteLine(1, p, 9, "x").matchAll(LINE_CITATION)]).toHaveLength(0);
  });

  test("#4815: reviewNoteLine and appendReviewNote keep one line per note and never duplicate it", () => {
    const cwd = checkout("o/r", PIPELINE);
    const line = reviewNoteLine(7, null, null, "  a\n b ");
    expect(line).toBe("- PR #7 (no file) — a b");
    expect(reviewNoteLine(7, "a.ts", null, "x")).toBe("- PR #7 a.ts — x");
    expect(appendReviewNote(cwd, line)).toBe(true);
    expect(appendReviewNote(cwd, line)).toBe(false);
    expect(readFileSync(join(cwd, REVIEW_NOTES_PATH), "utf8")).toBe(`${line}\n`);
  });

  // #4832: a Noted reply posted after the PR's last push never rides a push, so main's list misses it.
  describe("--sync-notes (#4832)", () => {
    const MERGED = "2026-12-18T10:00:00Z";
    const reply = (pr: number, body: string, over: object = {}) => ({
      user: { login: PIPELINE, type: "User" },
      pull_request_url: `https://api.github.com/repos/o/r/pulls/${pr}`,
      in_reply_to_id: 55,
      body,
      path: "lib/x.ts",
      line: 12,
      ...over,
    });

    test("a keyed Noted reply (#4857) on a merged PR ends up on the list too", () => {
      const cwd = checkout("o/r", PIPELINE);
      const r = run(["--sync-notes"], { cwd, prComments: [reply(7, "Noted (finding d721a8cf84b1): a keyed edge case")], merged: { "7": MERGED } });
      expect(r.code).toBe(0);
      expect(readFileSync(join(cwd, REVIEW_NOTES_PATH), "utf8")).toBe("- PR #7 lib/x.ts (line 12) — a keyed edge case\n");
    });

    test("a Noted reply on a merged PR that no push carried ends up on the list", () => {
      const cwd = checkout("o/r", PIPELINE);
      // The reply tool ran in a checkout that was then thrown away: this checkout's list holds nothing.
      const r = run(["--sync-notes"], { cwd, prComments: [reply(7, "Noted: an empty body\nis an edge case")], merged: { "7": MERGED } });
      expect(r.code).toBe(0);
      expect(readFileSync(join(cwd, REVIEW_NOTES_PATH), "utf8")).toBe("- PR #7 lib/x.ts (line 12) — an empty body is an edge case\n");
      expect(r.out).toContain("1 line(s) added");
      expect(r.out).toContain("reach main in a commit");
    });

    test("a second run adds nothing, and a line already on the list in the older path:line form is not doubled", () => {
      const cwd = checkout("o/r", PIPELINE);
      appendReviewNote(cwd, "- PR #7 lib/x.ts:99 — an edge case");
      const opts = { cwd, prComments: [reply(7, "Noted: an edge case", { line: 99 })], merged: { "7": MERGED } };
      const r = run(["--sync-notes"], opts);
      expect(r.out).toContain("0 line(s) added to docs/review-notes.md, 1 already there");
      expect(run(["--sync-notes"], opts).out).toContain("0 line(s) added");
      expect(readFileSync(join(cwd, REVIEW_NOTES_PATH), "utf8").trim().split("\n")).toHaveLength(1);
    });

    test("a checkout with no readable pipeline account is UNMEASURED: exit 1, nothing written", () => {
      const cwd = checkout("o/r", null);
      const r = run(["--sync-notes"], { cwd, prComments: [reply(7, "Noted: x")], merged: { "7": MERGED } });
      expect(r.code).toBe(1);
      expect(r.out).toContain("UNMEASURED");
      expect(existsSync(join(cwd, REVIEW_NOTES_PATH))).toBe(false);
    });

    test("logins compare without case", () => {
      const cwd = checkout("o/r", PIPELINE);
      const r = run(["--sync-notes"], { cwd, prComments: [reply(7, "Noted: shouted", { user: { login: PIPELINE.toUpperCase(), type: "User" } })], merged: { "7": MERGED } });
      expect(r.out).toContain("1 line(s) added");
    });

    test("only the pipeline account or the owner counts: an outsider, a bot and a bot-typed pipeline login add nothing", () => {
      const cwd = checkout("o/r", PIPELINE);
      const r = run(["--sync-notes"], {
        cwd,
        prComments: [
          reply(7, "Noted: from a stranger", { user: { login: "stranger", type: "User" } }),
          reply(7, "Noted: from a bot", { user: { login: "github-actions[bot]", type: "Bot" } }),
          reply(7, "Noted: from a bot typed pipeline", { user: { login: PIPELINE, type: "Bot" } }),
          reply(7, "Noted: from no user", { user: null }),
          reply(7, "Noted: from the owner", { user: { login: "o", type: "User" } }),
        ],
        merged: { "7": MERGED },
      });
      expect(r.code).toBe(0);
      expect(readFileSync(join(cwd, REVIEW_NOTES_PATH), "utf8")).toBe("- PR #7 lib/x.ts (line 12) — from the owner\n");
    });

    test("a listed reason that ends in another reason does not stand for it, and a doubled reply at one place is counted", () => {
      const cwd = checkout("o/r", PIPELINE);
      appendReviewNote(cwd, "- PR #7 lib/x.ts:12 — foo — bar");
      const r = run(["--sync-notes"], { cwd, prComments: [reply(7, "Noted: bar"), reply(7, "Noted: bar")], merged: { "7": MERGED } });
      expect(r.out).toContain("1 line(s) added to docs/review-notes.md, 1 already there");
    });

    test("an unmerged PR's reply, a finding that starts Noted, and a reply of another word add nothing", () => {
      const cwd = checkout("o/r", PIPELINE);
      const r = run(["--sync-notes"], {
        cwd,
        prComments: [reply(8, "Noted: open PR"), reply(7, "Noted: opener", { in_reply_to_id: null }), reply(7, "Fixed: moved it")],
        merged: { "7": MERGED },
      });
      expect(r.code).toBe(0);
      expect(existsSync(join(cwd, REVIEW_NOTES_PATH))).toBe(false);
    });

    test("--since sweeps every merged PR, and a reply whose line is gone names its original line", () => {
      const cwd = checkout("o/r", PIPELINE);
      const r = run(["--sync-notes", "--since", "2026-12-16"], {
        cwd,
        noPr: true,
        prComments: [reply(7, "Noted: a", { line: null, original_line: 4 }), reply(9, "Noted: b", { path: null, line: null })],
        merged: { "7": MERGED, "9": MERGED },
      });
      expect(r.code).toBe(0);
      expect(readFileSync(join(cwd, REVIEW_NOTES_PATH), "utf8")).toBe("- PR #7 lib/x.ts (line 4) — a\n- PR #9 (no file) — b\n");
    });

    test("a Noted reply on a population thread is listed by its reason alone, and not again by a second run", () => {
      const cwd = checkout("o/r", PIPELINE);
      const first = run(["--thread", "T1", "--word", "Noted", "--reason", "a nit", "--population", "3,1", "--search", "grep -rn y"], { cwd });
      expect(first.code).toBe(0);
      const opts = { cwd, prComments: [reply(7, first.body!)], merged: { "7": MERGED } };
      expect(first.body).toContain("population:");
      // The reply tool wrote nothing (#4922), so the sweep is what puts the one line on the list, and a rerun adds no second.
      expect(existsSync(join(cwd, REVIEW_NOTES_PATH))).toBe(false);
      expect(run(["--sync-notes"], opts).out).toContain("1 line(s) added");
      expect(run(["--sync-notes"], opts).out).toContain("0 line(s) added");
      expect(readFileSync(join(cwd, REVIEW_NOTES_PATH), "utf8").trim().split("\n")).toEqual(["- PR #7 lib/x.ts (line 12) — a nit"]);
    });

    test("two Noted replies with one reason at two places are two lines, and a rerun adds neither", () => {
      const cwd = checkout("o/r", PIPELINE);
      const opts = {
        cwd,
        prComments: [reply(7, "Noted: no caller sends it", { path: "a.ts", line: 3 }), reply(7, "Noted: no caller sends it", { path: "b.ts", line: 9 })],
        merged: { "7": MERGED },
      };
      expect(run(["--sync-notes"], opts).out).toContain("2 line(s) added");
      expect(readFileSync(join(cwd, REVIEW_NOTES_PATH), "utf8")).toBe("- PR #7 a.ts (line 3) — no caller sends it\n- PR #7 b.ts (line 9) — no caller sends it\n");
      expect(run(["--sync-notes"], opts).out).toContain("0 line(s) added");
    });

    test("a reading that fails is UNMEASURED and writes nothing, never an empty complete list", () => {
      const cwd = checkout("o/r", PIPELINE);
      const r = run(["--sync-notes"], { cwd, prCommentsFail: true });
      expect(r.code).toBe(1);
      expect(r.out).toContain("UNMEASURED");
      expect(existsSync(join(cwd, REVIEW_NOTES_PATH))).toBe(false);
    });

    test("the flags are refused unless exactly one of --pr and --since comes with it", () => {
      expect(parseArgs(["--repo", "o/r", "--sync-notes"])).toHaveProperty("error");
      expect(parseArgs(["--repo", "o/r", "--sync-notes", "--pr", "7", "--since", "2026-12-16"])).toHaveProperty("error");
      expect(parseArgs(["--repo", "o/r", "--sync-notes", "--since", "last week"])).toHaveProperty("error");
      expect(parseArgs(["--repo", "o/r", "--since", "2026-12-16", "--pr", "7"])).toHaveProperty("error");
      expect(parseArgs(["--repo", "o/r", "--sync-notes", "--pr", "7", "--list"])).toHaveProperty("error");
      expect(parseArgs(["--repo", "o/r", "--sync-notes", "--pr", "7"])).toEqual({ mode: "sync", repo: "o/r", pr: 7, since: null });
    });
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

  // #4449: `--thread` also takes the numeric id of a review comment (`#discussion_r<id>`).
  test("a numeric id of the opener posts the same body as the node id, on the same thread", () => {
    const byNode = run(["--thread", "T0", "--word", "Intentional", "--reason", "the cap is meant"]);
    const byNumber = run(["--thread", String(commentId(0, 0)), "--word", "Intentional", "--reason", "the cap is meant"]);
    expect(byNumber.out).not.toContain("unexpected gh call");
    expect(byNumber.code).toBe(byNode.code);
    expect(byNumber.code).toBe(0);
    expect(byNumber.posts).toBe(1);
    expect(byNumber.id).toBe("T0");
    expect(byNumber.body).toBe(byNode.body);
  });

  test("a numeric id of a reply finds the thread that holds it, and the owing check still applies to that thread", () => {
    // T2 holds a reply (id 1021) and still owes a population reply: the plain reply is refused as it is by node id.
    const r = run(["--thread", String(commentId(2, 1)), "--word", "Fixed", "--reason", "r"]);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("thread T2 ");
    // T3 holds a reply (id 1031) and owes nothing.
    const owes = run(["--thread", String(commentId(3, 1)), ...fixed]);
    expect(owes.posts).toBe(0);
    expect(owes.out).toContain("thread T3 owes no reply");
  });

  test("a numeric id no comment holds is refused with the id it was given, and nothing is posted", () => {
    const r = run(["--thread", "999999", ...fixed]);
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("no thread 999999 on");
  });

  // #4607: the spellings a PR page link and a ruling write: `r<id>` and `#discussion_r<id>`, alone or ending a PR URL.
  test("r<id> of the opener posts the same body as the node id, on the same thread (#4607)", () => {
    const byNode = run(["--thread", "T0", "--word", "Intentional", "--reason", "the cap is meant"]);
    const byR = run(["--thread", `r${commentId(0, 0)}`, "--word", "Intentional", "--reason", "the cap is meant"]);
    expect(byR.out).not.toContain("unexpected gh call");
    expect(byR.code).toBe(0);
    expect(byR.posts).toBe(1);
    expect(byR.id).toBe("T0");
    expect(byR.body).toBe(byNode.body);
  });

  test("a #discussion_r<id> URL for this repo and PR posts the same body on the same thread (#4607)", () => {
    const byNode = run(["--thread", "T0", "--word", "Intentional", "--reason", "the cap is meant"]);
    const url = `https://github.com/o/r/pull/7#discussion_r${commentId(0, 0)}`;
    const byUrl = run(["--thread", url, "--word", "Intentional", "--reason", "the cap is meant"]);
    expect(byUrl.out).not.toContain("unexpected gh call");
    expect(byUrl.code).toBe(0);
    expect(byUrl.posts).toBe(1);
    expect(byUrl.id).toBe("T0");
    expect(byUrl.body).toBe(byNode.body);
    const fragment = run(["--thread", `#discussion_r${commentId(0, 0)}`, "--word", "Intentional", "--reason", "the cap is meant"]);
    expect(fragment.posts).toBe(1);
    expect(fragment.id).toBe("T0");
  });

  test("a URL for another PR or repo is refused naming both, and posts nothing (#4607)", () => {
    const otherPr = run(["--thread", `https://github.com/o/r/pull/8#discussion_r${commentId(0, 0)}`, ...fixed]);
    expect(otherPr.code).not.toBe(0);
    expect(otherPr.posts).toBe(0);
    expect(otherPr.out).toContain("o/r#8");
    expect(otherPr.out).toContain("o/r#7");
    const otherRepo = run(["--thread", `https://github.com/x/y/pull/7#discussion_r${commentId(0, 0)}`, ...fixed]);
    expect(otherRepo.code).not.toBe(0);
    expect(otherRepo.posts).toBe(0);
    expect(otherRepo.out).toContain("x/y#7");
  });

  test("an r<id> no comment holds is refused with the value as typed (#4607)", () => {
    const r = run(["--thread", "r999999", ...fixed]);
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("no thread r999999 on");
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

// #5007: main requires conversation resolution, so an answered thread that stays open holds an armed green PR.
// The call that posts the reply that ends a thread resolves it too, and `--list` names the command for the rest.
describe("ai-review-reply resolves the thread it answered (#5007)", () => {
  const reply = (word: string) => ["--thread", "T0", "--word", word, "--reason", "because"];

  test.each(["Fixed", "Noted", "Intentional", "Wrong", "Unimportant"])("a %s reply on a one-finding thread ends with one resolve call, on that thread", word => {
    const r = run(reply(word));
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.resolves).toEqual(["T0"]);
    expect(r.out).toContain("resolved T0");
  });

  test("a numeric comment id resolves the thread that holds it, by its node id", () => {
    const r = run(["--thread", String(commentId(1, 0)), "--word", "Fixed", "--reason", "x"]);
    expect(r.code).toBe(0);
    expect(r.resolves).toEqual(["T1"]);
  });

  test("a population reply resolves its thread too", () => {
    const r = run(["--thread", "T2", ...reply("Fixed").slice(2), "--population", "2,0", "--search", "grep -rn y src"]);
    expect(r.code).toBe(0);
    expect(r.resolves).toEqual(["T2"]);
  });

  test("a reply that does not clear the thread resolves nothing", () => {
    const r = run(reply("Fixed"), { afterUnchanged: true });
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(1);
    expect(r.resolves).toEqual([]);
  });

  test("--again leaves the thread open: no resolve call", () => {
    const answered: Fixture[] = [{ title: "Answered open finding", replies: [{ body: "Fixed: moved the check" }] }];
    const r = run(["--thread", "T0", "--again", "--word", "Intentional", "--reason", "pointer"], { threads: answered, echoPost: true });
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.resolves).toEqual([]);
  });

  test("a resolve that fails keeps the reply, prints RESOLVE-FAILED with the thread id and the reason, and exits REPLY_REFUSED", () => {
    const r = run(reply("Fixed"), { resolveFails: true });
    expect(r.posts).toBe(1);
    expect(r.code).toBe(REPLY_REFUSED);
    expect(r.out).toContain("RESOLVE-FAILED T0: ");
    expect(r.out).toContain("resolve denied");
    expect(r.resolves).toEqual([]);
  });

  test("a failed post resolves nothing", () => {
    const r = run(reply("Fixed"), { mutationFails: true });
    expect(r.code).not.toBe(0);
    expect(r.resolves).toEqual([]);
  });

  describe("--list and --resolve", () => {
    const answered: Fixture[] = [
      { title: "Owing finding" },
      { title: "Answered open finding", replies: [{ body: "Fixed: moved the check" }] },
      { title: "Answered resolved finding", replies: [{ body: "Fixed: x" }], resolved: true },
    ];

    test("--list names each answered-but-open thread with the exact command that resolves it, and no other", () => {
      const r = run(["--list"], { threads: answered });
      expect(r.code).toBe(0);
      const cmds = r.out.split("\n").filter(l => l.includes("--resolve"));
      expect(cmds).toEqual(["  rungate ai-review-reply --repo o/r --pr 7 --resolve T1"]);
    });

    test("the printed command, run as printed, resolves that thread and posts nothing", () => {
      const printed = run(["--list"], { threads: answered }).out.split("\n").find(l => l.includes("--resolve"))!;
      const argv = printed.trim().split(" ").slice(2);
      const r = run(argv.slice(argv.indexOf("--resolve")), { threads: answered });
      expect(r.code).toBe(0);
      expect(r.posts).toBe(0);
      expect(r.resolves).toEqual(["T1"]);
    });

    test("--resolve refuses a thread that still owes a reply, a resolved one and an unknown one, resolving nothing", () => {
      for (const t of ["T0", "T2", "T9"]) {
        const r = run(["--resolve", t], { threads: answered });
        expect(r.code).toBe(REPLY_REFUSED);
        expect(r.resolves).toEqual([]);
      }
    });

    test("--resolve that fails prints RESOLVE-FAILED and exits non-zero", () => {
      const r = run(["--resolve", "T1"], { threads: answered, resolveFails: true });
      expect(r.code).toBe(REPLY_REFUSED);
      expect(r.out).toContain("RESOLVE-FAILED T1: ");
    });

    test("--resolve takes no other argument", () => {
      expect(parseArgs(["--repo", "o/r", "--pr", "7", "--resolve", "T1", "--word", "Fixed"])).toEqual({ error: expect.stringContaining("--resolve") });
      expect(parseArgs(["--repo", "o/r", "--pr", "7", "--resolve", "T1", "--list"])).toEqual({ error: expect.stringContaining("--resolve") });
      expect(parseArgs(["--repo", "o/r", "--pr", "7", "--resolve", "T1"])).toEqual({ mode: "resolve", repo: "o/r", pr: 7, thread: "T1" });
    });
  });
});

// #4455: one more reply on a finding thread that is answered and still open, so the pointer a ruling asks for reaches it.
describe("ai-review-reply --again (#4455)", () => {
  const answered: Fixture[] = [
    { title: "Answered open finding", replies: [{ body: "Fixed: moved the check" }] },
    { title: "Owing finding" },
    { title: "Answered resolved finding", replies: [{ body: "Fixed: x" }], resolved: true },
    { title: "A plain comment", plain: true, replies: [{ body: "thanks" }] },
  ];
  const pointer = ["--word", "Intentional", "--reason", "the producers guard it on main"];

  test("an answered, open thread takes one more reply, exactly <Word>: <reason>, and the re-read shows it", () => {
    const r = run(["--thread", "T0", "--again", ...pointer], { threads: answered, echoPost: true });
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.id).toBe("T0");
    expect(r.body).toBe("Intentional: the producers guard it on main");
  });

  test("--again takes the numeric id of a comment on the thread (#4449) and posts on that thread", () => {
    const r = run(["--thread", String(commentId(0, 1)), "--again", ...pointer], { threads: answered, echoPost: true });
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.id).toBe("T0");
    expect(r.body).toBe("Intentional: the producers guard it on main");
  });

  test("without --again the same thread is refused unposted, and the refusal names --again", () => {
    const r = run(["--thread", "T0", ...pointer], { threads: answered, echoPost: true });
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("owes no reply");
    expect(r.out).toContain("--again");
  });

  test("the refusal says --again takes any open finding thread that owes none, answered or not (#4718)", () => {
    const r = run(["--thread", "T0", ...pointer], { threads: answered, echoPost: true });
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("answered or not");
  });

  test("#5292: the refusal on an open thread that owes none names --resolve <thread> first, ahead of --again", () => {
    const fixed: Fixture[] = [{ title: "Finding the author fixed", key: GONE_KEY }];
    for (const threads of [answered, fixed]) {
      const r = run(["--thread", "T0", ...pointer], { threads, echoPost: true });
      expect(r.code).not.toBe(0);
      expect(r.posts).toBe(0);
      expect(r.out).toContain("owes no reply");
      const command = "rungate ai-review-reply --repo o/r --pr 7 --resolve T0";
      expect(r.out).toContain(command);
      expect(r.out.indexOf(command)).toBeLessThan(r.out.indexOf("--again"));
    }
  });

  test("#5292: a thread whose state was not read is refused as UNMEASURED, still naming --resolve", () => {
    const r = run(["--thread", "T0", ...pointer], { threads: [{ title: "Replied", replies: [{ body: "Fixed: x" }], resolved: null }], echoPost: true });
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("UNMEASURED");
    expect(r.out).toContain("rungate ai-review-reply --repo o/r --pr 7 --resolve T0");
  });

  test("#5292: a plain comment thread is refused as not a finding thread, naming neither --resolve nor --again", () => {
    const r = run(["--thread", "T3", ...pointer], { threads: answered, echoPost: true });
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("not a finding thread");
    expect(r.out).not.toContain("--resolve");
    expect(r.out).not.toContain("--again");
  });

  test("#5292: the refusal on a resolved thread says it is already resolved and names neither --resolve nor --again", () => {
    const r = run(["--thread", "T2", ...pointer], { threads: answered, echoPost: true });
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("already resolved");
    expect(r.out).not.toContain("--resolve");
    expect(r.out).not.toContain("--again");
  });

  test("--again posts a first reply on an open, unanswered finding thread that owes none (its cited line is gone), and the re-read shows one reply and no owing thread (#4718)", () => {
    const low: Fixture[] = [{ title: "Finding the author fixed", key: GONE_KEY }];
    const fixedPointer = ["--word", "Fixed", "--reason", "each entry is now a JSON array"];
    const r = run(["--thread", "T0", "--again", ...fixedPointer], { threads: low, echoPost: true });
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.id).toBe("T0");
    expect(r.body).toBe("Fixed: each entry is now a JSON array");
    expect(r.out).toContain("the thread owes none");
  });

  test("an owing thread with --again is refused unposted: drop --again", () => {
    const r = run(["--thread", "T1", "--again", ...pointer], { threads: answered, echoPost: true });
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("drop --again");
  });

  test("a resolved thread with --again is refused unposted", () => {
    const r = run(["--thread", "T2", "--again", ...pointer], { threads: answered, echoPost: true });
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("resolved");
  });

  test("a thread that is not a finding thread, or is unknown, is refused unposted", () => {
    for (const [id, why] of [["T3", "not a finding thread"], ["NOPE", "no thread NOPE"]] as const) {
      const r = run(["--thread", id, "--again", ...pointer], { threads: answered, echoPost: true });
      expect(r.code).not.toBe(0);
      expect(r.posts).toBe(0);
      expect(r.out).toContain(why);
    }
  });

  test("when the re-read does not show the reply, it exits non-zero", () => {
    const r = run(["--thread", "T0", "--again", ...pointer], { threads: answered, afterUnchanged: true });
    expect(r.posts).toBe(1);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("re-read");
  });

  // #5137: --again never resolves, so a success that leaves the thread open names the command that closes it.
  test("#5137: --again on an answered, open thread whose re-read still shows it open names the exact --resolve command, and still resolves nothing", () => {
    const r = run(["--thread", "T0", "--again", ...pointer], { threads: answered, echoPost: true });
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.resolves).toEqual([]);
    expect(r.out).toContain("thread T0 is answered and still open; resolve it with:\n  rungate ai-review-reply --repo o/r --pr 7 --resolve T0");
  });

  test("#5137: a keyed reply on an answered thread that leaves the thread open prints the same line", () => {
    // A two-finding thread a plain reply already answered owes nothing, so the keyed reply goes through againMode.
    const keyFor = (s: string) => `scripts/install-hooks.ts\u0000t:function creategithooks() {\u0000${s}`;
    const keyed: Fixture[] = [
      { title: "x", key: keyFor("one"), extraKeys: [keyFor("two")], path: "scripts/install-hooks.ts", line: 70, replies: [{ body: "Fixed: both" }] },
    ];
    const r = run(["--thread", "T0", "--key", "2", ...pointer], { threads: keyed, echoPost: true });
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.resolves).toEqual([]);
    expect(r.out).toContain("thread T0 is answered and still open; resolve it with:\n  rungate ai-review-reply --repo o/r --pr 7 --resolve T0");
  });

  test("#5137: --again whose re-read shows the thread resolved prints no --resolve line", () => {
    const r = run(["--thread", "T0", "--again", ...pointer], { threads: answered, echoPost: true, resolvedOnReread: true });
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.out).not.toContain("--resolve");
  });

  test("a word outside the four is refused unposted, as on the plain call", () => {
    const r = run(["--thread", "T0", "--again", "--word", "Done", "--reason", "r"], { threads: answered, echoPost: true });
    expect(r.code).not.toBe(0);
    expect(r.posts).toBe(0);
  });

  test("--again with --split, or with --list, is refused unposted", () => {
    const withSplit = run(["--thread", "T0", "--again", "--word", "Intentional", "--split", "9", "--reason", "r"], { threads: answered });
    expect(withSplit.code).not.toBe(0);
    expect(withSplit.posts).toBe(0);
    expect(withSplit.out).toContain("--again");
    const withList = run(["--list", "--again"], { threads: answered });
    expect(withList.code).not.toBe(0);
    expect(withList.posts).toBe(0);
    expect(withList.out).toContain("--again");
  });
});

describe("ai-review-reply: registration", () => {
  test("the command is registered and its usage names the list form the status points at", () => {
    const c = (CLI_COMMANDS as Record<string, { script: string; usage: string }>)["ai-review-reply"];
    expect(c?.script).toBe("scripts/ai-review-reply.ts");
    expect(c?.usage).toContain("--list");
    expect(c?.usage).toContain("--again");
  });
});

// #4305 (CRC-N4): the reply the split gate (lib/ai-review-split.ts) reads, written by the tool.
describe("ai-review-reply --split (#4305)", () => {
  // PR #4297's case: the finding sits on scripts/install-hooks.ts:70 and the successor's body quotes no line.
  const SPLIT_KEY = "scripts/install-hooks.ts\u0000t:function creategithooks() {\u0000creategithooks predates the diff";
  const SPLIT_LINE_TEXT = "function creategithooks() {";
  const thread = (replies: Fixture["replies"] = []): Fixture => ({
    title: "createGithooks predates the diff",
    key: SPLIT_KEY,
    path: "scripts/install-hooks.ts",
    line: 70,
    replies,
  });
  const openByPipeline = { state: "open", body: "Move createGithooks into its own module.", user: { login: PIPELINE } };
  const SPLIT = ["--thread", "T0", "--word", "Intentional", "--split", "4299", "--reason", "Decisions ruling on #4292"];

  /** What the gate reads: the carry step's thread list, built from one thread's replies and the successor. */
  function gateReads(replies: { body: string; login: string }[], issue: typeof openByPipeline = openByPipeline) {
    const keyMarker = `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(SPLIT_KEY).toString("base64")} -->`;
    const text = JSON.stringify([{ id: "T0", body: `**medium** — x\n\n${keyMarker}`, replies, issues: { "4299": { state: issue.state, body: issue.body, author: issue.user.login, pullRequest: false } } }]);
    const finding = { file: "scripts/install-hooks.ts", line: 70, summary: "createGithooks predates the diff" };
    return splitDemotionFromThreads(text, PIPELINE, () => SPLIT_LINE_TEXT)(finding);
  }

  test("the free-form reply PR #4297 got stays blocking: the gate reads it as no split", () => {
    const free = "Unimportant for this PR: createGithooks predates the diff. Split out by the Decisions ruling and filed as #4299";
    expect(gateReads([{ body: free, login: PIPELINE }]).demote).toBe(false);
  });

  test("--split posts one reply the gate demotes, on a fixture whose issue body quotes no line", () => {
    const r = run(SPLIT, { threads: [thread()], issues: { "4299": openByPipeline }, echoPost: true });
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.id).toBe("T0");
    expect(r.body).toContain("split to #4299");
    expect(r.body).toContain("scripts/install-hooks.ts:70");
    expect(replyDisposition(r.body ?? "")).not.toBe("UNDECLARED");
    // The gate, run here on the body the stub captured, not by the script under test.
    expect(gateReads([{ body: r.body ?? "", login: PIPELINE }]).demote).toBe(true);
    expect(r.out).toContain("demote");
  });

  test("#5007: the split reply that demotes the thread's one finding resolves the thread; a failed resolve is refused", () => {
    const ok = run(SPLIT, { threads: [thread()], issues: { "4299": openByPipeline }, echoPost: true });
    expect(ok.code).toBe(0);
    expect(ok.resolves).toEqual(["T0"]);
    const failed = run(SPLIT, { threads: [thread()], issues: { "4299": openByPipeline }, echoPost: true, resolveFails: true });
    expect(failed.posts).toBe(1);
    expect(failed.code).toBe(REPLY_REFUSED);
    expect(failed.out).toContain("RESOLVE-FAILED T0: ");
  });

  // #4739 (fleetglass PR #1531): a finding outside the diff sits on a thread at line 1, and its round recorded the real line.
  describe("a finding outside the diff: the thread sits at line 1, the ledger keeps line 404 (#4739)", () => {
    const FINDING = { severity: "high", file: "scripts/install-hooks.ts", line: 404, summary: "createGithooks predates the diff" };
    const ROUNDS = [
      { round: 1, sha: "b".repeat(40), findings: [], verdict: "pass" },
      { round: 2, sha: "a".repeat(40), findings: [FINDING], verdict: "block" },
    ];
    const offDiff = (): Fixture => ({ ...thread(), line: 1 });
    const ledgerRun = (over: Parameters<typeof run>[1] = {}) =>
      run(SPLIT, { threads: [offDiff()], issues: { "4299": openByPipeline }, echoPost: true, ledgerRounds: ROUNDS, contents: "\n".repeat(403) + SPLIT_LINE_TEXT + "\n", ...over });
    /** The replay: the same reply, judged at the line the ledger's round recorded. */
    const replayAt = (body: string, line: number) => {
      const keyMarker = `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(SPLIT_KEY).toString("base64")} -->`;
      const text = JSON.stringify([
        { id: "T0", body: `**medium** — x\n\n${keyMarker}`, replies: [{ body, login: PIPELINE }], issues: { "4299": { state: "open", body: openByPipeline.body, author: PIPELINE, pullRequest: false } } },
      ]);
      return splitDemotionFromThreads(text, PIPELINE, () => SPLIT_LINE_TEXT)({ file: FINDING.file, line, summary: FINDING.summary });
    };

    test("the reply quotes the ledger's line as well as the thread's, and the replay demotes", () => {
      const r = ledgerRun();
      expect(r.code).toBe(0);
      expect(r.posts).toBe(1);
      expect(r.body).toContain("scripts/install-hooks.ts:404");
      expect(r.body).toContain("scripts/install-hooks.ts:1");
      expect(replayAt(r.body ?? "", 404).demote).toBe(true);
    });

    test("a ledger finding whose own line now reads other text is not this thread's finding: its line is not quoted (#4739)", () => {
      const r = ledgerRun({ contents: "\n".repeat(403) + "something else entirely();\n" });
      expect(r.code).toBe(0);
      expect(r.body).not.toContain("scripts/install-hooks.ts:404");
    });

    test("the post-reply check judges the ledger's line: a reply quoting only line 1 is not reported demoted", () => {
      // What main posted: the replay at line 404 does not demote a reply that quotes line 1 alone.
      expect(replayAt("Intentional: split to #4299 (scripts/install-hooks.ts:1): r", 404).demote).toBe(false);
    });

    test("a key anchored at a line number quotes that line, not the thread's line 1", () => {
      const keyed = { ...offDiff(), key: "scripts/install-hooks.ts\u0000n:404\u0000creategithooks predates the diff" };
      const r = ledgerRun({ threads: [keyed], ledgerRounds: undefined });
      expect(r.body).toContain("scripts/install-hooks.ts:404");
    });

    test("a ledger split across comments is read whole: the first comment's JSON ends mid-string", () => {
      const json = JSON.stringify({ rounds: ROUNDS });
      const cut = json.indexOf("predates") + 3;
      const first = `<!-- rungate:ai-review-ledger:v1 -->\n<!-- rungate:ai-review-ledger-parts:v1 1/2 -->\n\`\`\`json\n${json.slice(0, cut)}\n\`\`\``;
      const second = `<!-- rungate:ai-review-ledger-part:v1 2/2 -->\n\`\`\`json\n${json.slice(cut)}\n\`\`\``;
      const r = ledgerRun({ ledgerBody: first, ledgerParts: [second] });
      expect(r.code).toBe(0);
      expect(r.body).toContain("scripts/install-hooks.ts:404");
    });

    test("a ledger that cannot be read says UNMEASURED and does not print the finding demoted", () => {
      const r = ledgerRun({ ledgerBody: "<!-- rungate:ai-review-ledger:v1 -->\n```json\n{\"rounds\": [" });
      expect(r.posts).toBe(1);
      expect(r.code).toBe(1);
      expect(r.out).toContain("UNMEASURED");
      expect(r.out).not.toMatch(/split gate demote: true|is demoted/);
    });

    test("a ledger whose comments cannot be listed says UNMEASURED too", () => {
      const r = ledgerRun({ commentsFail: true });
      expect(r.posts).toBe(1);
      expect(r.code).toBe(1);
      expect(r.out).toContain("UNMEASURED");
      expect(r.out).not.toMatch(/split gate demote: true|is demoted/);
    });
  });

  test("a thread that already holds an answer takes the split reply (fleetglass #700)", () => {
    const answered = thread([{ body: "Intentional: split to #719: the cost is in the successor", login: PIPELINE }]);
    const r = run(SPLIT, { threads: [answered], issues: { "4299": openByPipeline }, echoPost: true });
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
  });

  test("a thread that carries a free-form split reply takes the corrected one (#4301)", () => {
    const free = thread([{ body: "Unimportant: filed as #4299", login: PIPELINE }]);
    const r = run(SPLIT, { threads: [free], issues: { "4299": openByPipeline }, echoPost: true });
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.body).toContain("split to #4299");
  });

  test.each([
    ["is closed", { ...openByPipeline, state: "closed" }, "closed"],
    ["is a pull request", { ...openByPipeline, pull_request: { url: "x" } }, "pull request"],
    ["was opened by another login", { ...openByPipeline, user: { login: "someone-else" } }, "opened by"],
    ["cannot be read", undefined, "could not be read"],
  ])("a successor that %s is refused before anything is posted", (_why, issue, said) => {
    const r = run(SPLIT, { threads: [thread()], issues: issue === undefined ? {} : { "4299": issue }, echoPost: true });
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out).toContain(said);
  });

  test("a token that is not the pipeline account is refused: the gate would not trust its reply", () => {
    const r = run(SPLIT, { threads: [thread()], issues: { "4299": openByPipeline }, viewer: "a-person", echoPost: true });
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("a-person");
  });

  test("--split takes only the word Intentional, and no population", () => {
    const fixed = run(["--thread", "T0", "--word", "Fixed", "--split", "4299", "--reason", "r"], { threads: [thread()] });
    expect(fixed.code).toBe(1);
    expect(fixed.out).toContain("Intentional");
    const pop = run([...SPLIT, "--population", "2,0", "--search", "grep"], { threads: [thread()] });
    expect(pop.code).toBe(1);
    expect(pop.posts).toBe(0);
  });

  test("a reply that does not demote on the re-read exits non-zero and says so", () => {
    const r = run(SPLIT, { threads: [thread()], issues: { "4299": openByPipeline }, afterUnchanged: true });
    expect(r.posts).toBe(1);
    expect(r.code).toBe(1);
    expect(r.out).toContain("does not demote");
  });

  // A push moved the finding from :70 to :72 after it was posted: --list prints :72, the gate may judge at either.
  test("a thread a later push moved quotes both lines, so the gate reads it at either", () => {
    const moved = { ...thread(), line: 72, originalLine: 70 };
    const r = run(SPLIT, { threads: [moved], issues: { "4299": openByPipeline }, echoPost: true });
    expect(r.code).toBe(0);
    expect(r.body).toContain("scripts/install-hooks.ts:72");
    expect(r.body).toContain("scripts/install-hooks.ts:70");
  });

  test("a successor filed with no body is read as an empty one, as the carry step reads it", () => {
    const r = run(SPLIT, { threads: [thread()], issues: { "4299": { ...openByPipeline, body: null } }, echoPost: true });
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
  });

  test("a thread that is not a finding, or whose path does not reproduce its key, is refused unposted", () => {
    const plain = run(SPLIT, { threads: [{ title: "Plain finding" }], issues: { "4299": openByPipeline } });
    expect(plain.code).toBe(1);
    expect(plain.posts).toBe(0);
    expect(plain.out).toContain("key");
    // An anchor text carryKey would normalise differently reproduces from neither the path nor the key's own file.
    const neither = run(SPLIT, {
      threads: [{ ...thread(), key: "scripts/install-hooks.ts\u0000t:Function CreateGithooks() {\u0000creategithooks predates the diff", path: "scripts/other.ts" }],
      issues: { "4299": openByPipeline },
    });
    expect(neither.code).toBe(1);
    expect(neither.posts).toBe(0);
    expect(neither.out).toContain("does not reproduce");
  });

  // #4680: a finding about a file outside the diff sits on the first changed file (#2855), so the thread's path is not the key's file.
  describe("a thread on a file other than the one its key names (#4680)", () => {
    const offDiff = (): Fixture => ({
      ...thread(),
      key: "src/b.sh\u0000t:function creategithooks() {\u0000creategithooks predates the diff",
      path: "test/a.test.ts",
      line: 1,
    });

    test("findingFromThreadKey carries the key's file, and the thread's own path still wins where it reproduces", () => {
      const off = findingFromThreadKey(offDiff().key as string, "test/a.test.ts", 1);
      expect("finding" in off && off.finding.file).toBe("src/b.sh");
      const same = findingFromThreadKey(SPLIT_KEY, "scripts/install-hooks.ts", 70);
      expect("finding" in same && same.finding.file).toBe("scripts/install-hooks.ts");
      const neither = findingFromThreadKey("src/b.sh\u0000t:Mixed Case\u0000s", "test/a.test.ts", 1);
      expect("reason" in neither && neither.reason).toContain("does not reproduce");
    });

    test("a file the key lowercased is quoted in the case the placement note spells it (#4680)", () => {
      const note = "_This finding is on `src/B.sh:7`, which this pull request does not change, so it is placed here._";
      const key = offDiff().key as string;
      const spelt = findingFromThreadKey(key, "test/a.test.ts", 1, `**medium** — x\n\n${note}`);
      expect("finding" in spelt && spelt.finding.file).toBe("src/B.sh");
      const bare = findingFromThreadKey(key, "test/a.test.ts", 1, "**medium** — x");
      expect("finding" in bare && bare.finding.file).toBe("src/b.sh");
      const r = run(SPLIT, { threads: [{ ...offDiff(), title: `x\n\n${note}` }], issues: { "4299": openByPipeline }, echoPost: true });
      expect(r.body).toContain("src/B.sh:");
      expect(r.body).not.toContain("src/b.sh:");
    });

    test("--split posts a reply quoting the key's file, and the gate's replay demotes the key", () => {
      const r = run(SPLIT, { threads: [offDiff()], issues: { "4299": openByPipeline }, echoPost: true });
      expect(r.posts).toBe(1);
      expect(r.code).toBe(0);
      expect(r.body).toContain("src/b.sh:");
      expect(r.body).not.toContain("test/a.test.ts");
    });
  });

  // #4356: a thread shared by rewordings of one finding (PR #4349's :860 and :294, PR #4353's SUCCESS.md:189) takes the reply.
  describe("a thread shared by rewordings of one finding (#4356)", () => {
    const keyFor = (summary: string, text = SPLIT_LINE_TEXT) => `scripts/install-hooks.ts\u0000t:${text}\u0000${summary}`;
    const SUMMARIES = ["creategithooks predates the diff", "creategithooks was not added by this pr", "the hook installer is old code"];
    const shared = (over: Partial<Fixture> = {}): Fixture => ({
      ...thread(),
      key: keyFor(SUMMARIES[0]!),
      extraKeys: [keyFor(SUMMARIES[1]!), keyFor(SUMMARIES[2]!)],
      ...over,
    });

    /** A ballot directory of three verifiers, each voting every wording against every other key; `denied` is voted not-the-same. */
    function ballots(denied: string | null): string {
      const d = mkdtempSync(join(tmpdir(), "ai-review-reply-ballots-"));
      const pairs = SUMMARIES.flatMap(s =>
        SUMMARIES.filter(o => o !== s).map(o => ({ file: "scripts/install-hooks.ts", summary: s, threadKey: keyFor(o), same: (s === denied) === (o === denied) })),
      );
      for (const n of [1, 2, 3]) writeFileSync(join(d, `verifier-${n}.json`), JSON.stringify({ pairs }));
      return d;
    }

    test("is no longer refused: the reply is posted and each key's decision is printed (no verifier here: all block, exit non-zero)", () => {
      const r = run(SPLIT, { threads: [shared()], issues: { "4299": openByPipeline }, echoPost: true });
      expect(r.out).not.toContain("cannot tell which");
      // The header's contract: exit 0 only when the gate demotes. No key is demoted here, so the exit is REPLY_REFUSED.
      expect(r.code).toBe(1);
      expect(r.posts).toBe(1);
      expect(r.body).toContain("split to #4299");
      for (const s of SUMMARIES) expect(r.out).toContain(`blocks: ${s}`);
      expect(r.out).toContain("no same-finding verifier");
    });

    test("with the review run's ballots confirming every pair, every key is listed as demoted", () => {
      const dir = ballots(null);
      try {
        const r = run(SPLIT, { threads: [shared()], issues: { "4299": openByPipeline }, echoPost: true, env: { AI_REVIEW_SAME_FINDING_BALLOT_DIR: dir } });
        expect(r.code).toBe(0);
        expect(r.out).toContain("demote: 3 of 3");
        // #5007: the one reply split every finding of the thread, so it is resolved too.
        expect(r.resolves).toEqual(["T0"]);
        for (const s of SUMMARIES) expect(r.out).toContain(`demote: ${s}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("with one denied key beside two rewordings, none is demoted (a reply cannot say which key it split)", () => {
      const dir = ballots(SUMMARIES[2]!);
      try {
        const r = run(SPLIT, { threads: [shared()], issues: { "4299": openByPipeline }, echoPost: true, env: { AI_REVIEW_SAME_FINDING_BALLOT_DIR: dir } });
        expect(r.code).toBe(1);
        expect(r.posts).toBe(1);
        expect(r.out).toContain("demote: 0 of 3");
        for (const s of SUMMARIES) expect(r.out).toContain(`blocks: ${s}`);
        expect(r.out).toContain("not confirmed");
        expect(r.resolves).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("keys at two line texts could never be demoted: refused unposted", () => {
      const split = shared({ extraKeys: [keyFor(SUMMARIES[1]!, "return other();")] });
      const r = run(SPLIT, { threads: [split], issues: { "4299": openByPipeline }, echoPost: true });
      expect(r.code).toBe(1);
      expect(r.posts).toBe(0);
      expect(r.out).toContain("even if the verifier confirmed all");
    });

    test("a successor that quotes no line, with a reply that quotes none either, is still refused unposted", () => {
      // The reply always quotes the thread's line, so the failing leg here is the issue itself.
      const r = run(SPLIT, { threads: [shared()], issues: { "4299": { ...openByPipeline, state: "closed" } }, echoPost: true });
      expect(r.code).toBe(1);
      expect(r.posts).toBe(0);
    });
  });

  // #4521: a thread holding several DISTINCT findings at one line (fleetglass PR #1108's worker-brief.md:12) is split key by key.
  describe("--key names the one finding a shared thread's split is for (#4521)", () => {
    const keyFor = (summary: string) => `scripts/install-hooks.ts\u0000t:${SPLIT_LINE_TEXT}\u0000${summary}`;
    const SUMMARIES = ["fix at the consumer not the producer", "an approach assessment", "fix at the brief not the producer", "handoff without a push target"];
    const four = (): Fixture => ({ ...thread(), key: keyFor(SUMMARIES[0]!), extraKeys: SUMMARIES.slice(1).map(keyFor) });
    const go = (key: string[], over: { threads?: Fixture[] } = {}) =>
      run([...SPLIT, ...key], { threads: over.threads ?? [four()], issues: { "4299": openByPipeline }, echoPost: true });

    test("--key <position> posts a reply carrying the digest, the gate demotes that key, and the other three are said to keep blocking", () => {
      const r = go(["--key", "1"]);
      expect(r.out).not.toContain("holds 4 findings");
      expect(r.code).toBe(0);
      expect(r.posts).toBe(1);
      const digest = findingId(keyFor(SUMMARIES[0]!));
      expect(r.body).toContain(`split to #4299 (finding ${digest})`);
      expect(r.body).toContain("scripts/install-hooks.ts:70");
      expect(r.out).toContain("the thread's other 3 finding(s) keep blocking");
      expect(r.out).toContain(`the reply names this finding by its digest ${digest}`);
      // #5007: three findings still block, so the thread stays open: resolving it would hide them from the merge rule.
      expect(r.resolves).toEqual([]);
    });

    test("--key <digest> picks the same finding as its position; the third key's digest names the third", () => {
      const digest = findingId(keyFor(SUMMARIES[2]!));
      const r = go(["--key", digest.toUpperCase()]);
      expect(r.code).toBe(0);
      expect(r.body).toContain(`split to #4299 (finding ${digest})`);
      expect(go(["--key", "3"]).body).toContain(`(finding ${digest})`);
    });

    test("a digest that matches no key on the thread posts nothing", () => {
      const r = go(["--key", "0123456789ab"]);
      expect(r.code).toBe(1);
      expect(r.posts).toBe(0);
      expect(r.out).toContain("matches no finding on thread T0");
    });

    test("a position past the last finding, or zero, posts nothing", () => {
      for (const k of ["5", "0"]) {
        const r = go(["--key", k]);
        expect(r.code).toBe(1);
        expect(r.posts).toBe(0);
      }
    });

    // #4589: the round's finding is a reworded re-raise whose key only the repeat-finding reply records (PR #4577's two blockers).
    describe("a round re-raised the thread's finding in new words (#4589)", () => {
      const reworded = keyFor("a reworded guard point");
      const elsewhere = `scripts/install-hooks.ts\u0000t:const other = 1;\u0000a finding at another line`;
      const marker = (keys: string[], round = 2, login = "github-actions") => ({
        body: `<!-- rungate:repeat-finding:v1 head=${"a".repeat(40)} round=${round} keys=${keys.map(k => Buffer.from(k, "utf8").toString("base64")).join(",")} -->\nRaised again`,
        login,
      });
      const withMarker = (replies: Fixture["replies"]): Fixture => ({ ...four(), replies });

      test("--key <position> on the body key is refused unposted, naming the digest the round's finding needs", () => {
        const r = go(["--key", "1"], { threads: [withMarker([marker([reworded])])] });
        expect(r.code).toBe(1);
        expect(r.posts).toBe(0);
        expect(r.out).toContain(findingId(reworded));
        expect(r.out).toContain("round 2");
      });

      test("--key <digest of the repeat key> posts a reply naming that digest, and the gate demotes it", () => {
        const digest = findingId(reworded);
        const r = go(["--key", digest], { threads: [withMarker([marker([reworded])])] });
        expect(r.out).not.toContain("matches no finding");
        expect(r.code).toBe(0);
        expect(r.posts).toBe(1);
        expect(r.body).toContain(`split to #4299 (finding ${digest})`);
        expect(r.out).toContain(`the reply names this finding by its digest ${digest}`);
      });

      test("a repeat key at another line, an older round's key, or another login's marker does not refuse a body key", () => {
        const older = [marker([reworded], 2), marker([keyFor("the third round wording")], 3)];
        // round 3 is the latest and holds a key at this anchor: refused; the older round's key alone never is
        expect(go(["--key", "1"], { threads: [withMarker(older)] }).posts).toBe(0);
        expect(go(["--key", "1"], { threads: [withMarker([marker([elsewhere])])] }).code).toBe(0);
        expect(go(["--key", "1"], { threads: [withMarker([marker([reworded], 2, "someone-else")])] }).code).toBe(0);
        expect(go(["--key", "1"], { threads: [withMarker([marker([reworded], 2), marker([elsewhere], 3)])] }).code).toBe(0);
      });

      test("--key <digest of the repeat key> also works when the pipeline account or github-actions[bot] wrote the marker", () => {
        for (const login of [PIPELINE, "github-actions[bot]"]) {
          const r = go(["--key", findingId(reworded)], { threads: [withMarker([marker([reworded], 2, login)])] });
          expect([login, r.code, r.posts]).toEqual([login, 0, 1]);
        }
      });

      test("a body key that is also the latest round's own key posts as before", () => {
        expect(go(["--key", "1"], { threads: [withMarker([marker([keyFor(SUMMARIES[0]!)])])] }).code).toBe(0);
      });
    });

    test("without --key the thread is handled as at #4356: posted, and with no verifier none is demoted, exit non-zero", () => {
      const r = go([]);
      expect(r.code).toBe(1);
      expect(r.posts).toBe(1);
      expect(r.body).not.toContain("(finding ");
      expect(r.out).toContain("no same-finding verifier");
    });

    test("--key parses without --split (#4857), and is refused when it is not a position or 12 hex digits", () => {
      const base = ["--thread", "T0", "--word", "Intentional", "--reason", "x", "--repo", "o/r", "--pr", "7"];
      expect(parseArgs([...base, "--key", "1"])).toMatchObject({ mode: "reply", key: "1", split: null });
      for (const bad of ["abc", "1.5", "-1", "0123456789abc", "01"]) {
        expect(parseArgs([...base, "--split", "9", "--key", bad])).toEqual({ error: expect.stringContaining("--key is a finding's") });
      }
      expect(parseArgs([...base, "--split", "9", "--key", "2"])).toMatchObject({ mode: "reply", key: "2" });
    });

    test("the reply it posts is one the carry step's scan reads as #4299, and replyDisposition counts", () => {
      const r = go(["--key", "2"]);
      expect(splitTargets(r.body ?? "")).toEqual(["4299"]);
      expect(replyDisposition(r.body ?? "")).not.toBe("UNDECLARED");
    });
  });

  // #4625: --list names each --key choice, from the function the --key refusal reads, so the two cannot disagree.
  describe("--list names the --key choices of a shared thread (#4625)", () => {
    const keyFor = (summary: string) => `scripts/install-hooks.ts\u0000t:${SPLIT_LINE_TEXT}\u0000${summary}`;
    const SUMMARIES = ["fix at the consumer not the producer", "an approach assessment", "fix at the brief not the producer", "handoff without a push target"];
    const shared = (replies: Fixture["replies"] = []): Fixture => ({
      ...thread(replies),
      key: keyFor(SUMMARIES[0]!),
      extraKeys: SUMMARIES.slice(1).map(keyFor),
    });
    const reworded = keyFor("a reworded guard point");
    const marker = (keys: string[], login = "github-actions") => ({
      body: `<!-- rungate:repeat-finding:v1 head=${"a".repeat(40)} round=2 keys=${keys.map(k => Buffer.from(k, "utf8").toString("base64")).join(",")} -->\nRaised again`,
      login,
    });
    /** The `<position>: <digest>` pairs the --key refusal names, read by sending a --key that matches nothing. */
    const refusalChoices = (threads: Fixture[]) => {
      const r = run([...SPLIT, "--key", "99"], { threads, issues: { "4299": openByPipeline }, echoPost: true });
      expect(r.posts).toBe(0);
      const names = /which holds \d+ \(([^)]*)\)/.exec(r.out)?.[1];
      expect(names).toBeDefined();
      return names!.split(", ");
    };
    const choiceLines = (out: string) => out.split("\n").filter(l => /^ {2}\d+: [0-9a-f]{12}/.test(l));

    test("each choice of a four-key thread is one indented line: position, digest, the summary's first words", () => {
      const r = run(["--list"], { threads: [shared()] });
      expect(r.code).toBe(0);
      const lines = r.out.trim().split("\n");
      expect(lines).toEqual([
        "T0 scripts/install-hooks.ts:70 createGithooks predates the diff reply",
        ...SUMMARIES.map((s, i) => `  ${i + 1}: ${findingId(keyFor(s))} ${s}`),
        PLAIN_WORD_HINT,
        "ai-review-reply: 1 thread(s) owe a reply, 0 more open to resolve; 4 finding(s) across the listed threads.",
        SPLIT_HINT,
      ]);
    });

    test("the listed digests and positions are exactly the ones the --key refusal names, repeat-finding keys included", () => {
      for (const threads of [[shared()], [shared([marker([reworded])])]]) {
        const listed = choiceLines(run(["--list"], { threads }).out).map(l => l.trim().split(" ").slice(0, 2).join(" "));
        expect(listed.length).toBe(threads[0]!.replies?.length ? 5 : 4);
        expect(listed).toEqual(refusalChoices(threads));
      }
    });

    test("a repeat-finding key recorded by the pipeline account is listed after the thread's own, with its digest", () => {
      const r = run(["--list"], { threads: [shared([marker([reworded])])] });
      expect(choiceLines(r.out)[4]).toBe(`  5: ${findingId(reworded)} a reworded guard point`);
      expect(run(["--list"], { threads: [shared([marker([reworded], "someone-else")])] }).out).not.toContain(findingId(reworded));
    });

    test("--list --all lists them too, under the thread's index line", () => {
      const r = run(["--list", "--all"], { threads: [shared()] });
      expect(r.code).toBe(0);
      expect(choiceLines(r.out).map(l => l.trim().split(" ")[1])).toEqual(SUMMARIES.map(s => findingId(keyFor(s))));
    });

    test("a thread with one choice prints as it did before: its line, no choice lines", () => {
      const r = run(["--list"], { threads: [thread()] });
      expect(r.out.trim().split("\n")).toEqual(["T0 scripts/install-hooks.ts:70 createGithooks predates the diff reply", SPLIT_HINT]);
    });

    // #5488: workers read --list, not --help, and keyed every finding of a thread that one plain word answers.
    test("the plain-word line prints under each thread with choice lines, and under none else (#5488)", () => {
      const two = run(["--list"], { threads: [shared(), { ...thread(), key: keyFor("solo") }, shared()] });
      expect(two.out.split("\n").filter(l => l === PLAIN_WORD_HINT).length).toBe(2);
      const lines = two.out.trim().split("\n");
      // It sits right under the last choice line of each shared thread, before the next thread's line.
      expect(lines[lines.indexOf(PLAIN_WORD_HINT) - 1]).toBe(`  4: ${findingId(keyFor(SUMMARIES[3]!))} ${SUMMARIES[3]}`);
      const one = run(["--list"], { threads: [thread()] });
      expect(one.out).not.toContain(PLAIN_WORD_HINT);
      const oneAll = run(["--list", "--all"], { threads: [thread()] });
      expect(oneAll.out).not.toContain(PLAIN_WORD_HINT);
    });

    test("--list --all prints the plain-word line under a thread with choice lines too (#5488)", () => {
      const r = run(["--list", "--all"], { threads: [shared()] });
      expect(r.out.split("\n").filter(l => l === PLAIN_WORD_HINT).length).toBe(1);
    });

    // Ops CHANGES d661851a: a plain --word is refused on a resolve-state or resolved thread, so the line is false there.
    test("a resolve-state thread lists its choices and the resolve command, but no plain-word line (#5488)", () => {
      const r = run(["--list"], { threads: [shared([{ body: "Intentional: x" }])] });
      expect(r.out).toContain("--resolve T0");
      expect(choiceLines(r.out).length).toBe(4);
      expect(r.out).not.toContain(PLAIN_WORD_HINT);
    });

    test("under --all, a resolve-state and a resolved thread print no plain-word line; an owing one does (#5488)", () => {
      const r = run(["--list", "--all"], {
        threads: [{ ...shared([{ body: "Intentional: x" }]), resolved: true }, shared([{ body: "Intentional: x" }]), shared()],
      });
      expect(r.out).toMatch(/^1 T0 .* resolved$/m);
      expect(r.out).toMatch(/^2 T1 .* resolve$/m);
      expect(r.out.split("\n").filter(l => l === PLAIN_WORD_HINT).length).toBe(1);
    });

    test("a shared thread whose repeat keys are UNMEASURED prints its choices, then UNMEASURED, and no plain-word line on an answered thread (#5488)", () => {
      const empty = checkout("o/r", null);
      const r = run(["--list"], { threads: [shared([marker([reworded])])], cwd: empty });
      const lines = r.out.split("\n");
      // With no account any reply makes the thread answered (state resolve), so the plain-word line is not printed.
      expect(lines).not.toContain(PLAIN_WORD_HINT);
      const at = lines.findIndex(l => /^ {2}choices UNMEASURED: /.test(l));
      expect(lines[at - 1]).toMatch(/^ {2}4: [0-9a-f]{12}/);
      expect(lines[at]).toMatch(/^ {2}choices UNMEASURED: /);
    });

    test("a single-key thread whose choices are UNMEASURED gets no plain-word line (#5488)", () => {
      const empty = checkout("o/r", null);
      const r = run(["--list"], { threads: [{ ...thread([{ body: "Raised again", login: "github-actions" }]), key: keyFor("solo") }], cwd: empty });
      expect(r.out).toMatch(/^ {2}choices UNMEASURED: /m);
      expect(r.out).not.toContain(PLAIN_WORD_HINT);
    });

    test("--list --all with a repeat key lists five choices; a one-key thread under --all prints no choice lines", () => {
      const five = run(["--list", "--all"], { threads: [shared([marker([reworded])])] });
      expect(choiceLines(five.out).length).toBe(5);
      const one = run(["--list", "--all"], { threads: [thread()] });
      expect(one.out.trim()).toBe("1 T0 scripts/install-hooks.ts:70 owes");
    });

    test("a key with no summary is listed by position and digest alone", () => {
      const bare = `scripts/install-hooks.ts\u0000t:${SPLIT_LINE_TEXT}\u0000`;
      const r = run(["--list"], { threads: [{ ...thread(), key: keyFor("one"), extraKeys: [bare] }] });
      expect(choiceLines(r.out)).toEqual([`  1: ${findingId(keyFor("one"))} one`, `  2: ${findingId(bare)}`]);
    });

    describe("with no board.pipelineAccount configured", () => {
      const empty = checkout("o/r", null);
      const ONE_LINE = "T0 scripts/install-hooks.ts:70 createGithooks predates the diff reply";
      test("a one-key thread with no reply prints as before; no UNMEASURED line", () => {
        const r = run(["--list"], { threads: [thread()], cwd: empty });
        expect(r.out.trim().split("\n")).toEqual([ONE_LINE, SPLIT_HINT]);
      });
      test("a thread that holds replies says its choices are UNMEASURED, since a repeat-finding reply cannot be told", () => {
        const r = run(["--list"], { threads: [thread([{ body: "Raised again", login: "github-actions" }])], cwd: empty });
        expect(r.out).toMatch(/^ {2}choices UNMEASURED: board\.pipelineAccount is not configured/m);
      });
      test("a shared thread with no reply still lists its body's keys", () => {
        const r = run(["--list"], { threads: [shared()], cwd: empty });
        expect(choiceLines(r.out).length).toBe(4);
      });
    });

    test("--split <N> --key <listed digest> posts with no refusal first", () => {
      const listed = choiceLines(run(["--list"], { threads: [shared()] }).out)[2]!.trim().split(" ")[1]!;
      const r = run([...SPLIT, "--key", listed], { threads: [shared()], issues: { "4299": openByPipeline }, echoPost: true });
      expect(r.out).not.toContain("matches no finding");
      expect(r.posts).toBe(1);
      expect(r.body).toContain(`(finding ${listed})`);
    });

    test("#4689: the digest the ai-review gate prints on its `finding N (digest …)` line, pasted into --key, selects that finding, where its N would not", () => {
      const root = mkdtempSync(join(tmpdir(), "ai-review-reply-gate-"));
      try {
        mkdirSync(join(root, "scripts"));
        const lines = Array.from({ length: 69 }, () => "// filler");
        writeFileSync(join(root, "scripts/install-hooks.ts"), [...lines, SPLIT_LINE_TEXT, ""].join("\n"));
        const F = AI_REVIEW_FINDING_FIELDS;
        const f = { [AI_REVIEW_SEVERITY_KEY]: "not-a-severity", [F.file]: "scripts/install-hooks.ts", [F.line]: 70, [F.summary]: SUMMARIES[0] };
        const g = { ...f, [F.summary]: SUMMARIES[3] };
        const gate = readAiReviewFindings(JSON.stringify({ [AI_REVIEW_VERDICT_KEY]: "BLOCK", [AI_REVIEW_FINDINGS_KEY]: [f, g] }), undefined, null, productionSuppression(undefined, root).linesOf);
        const digest = /^finding 1 \(digest ([0-9a-f]{12})\)/.exec(gate.detail[1] ?? "")?.[1];
        expect(digest).toBe(findingId(keyFor(SUMMARIES[3]!)));
        const r = run([...SPLIT, "--key", digest!], { threads: [shared()], issues: { "4299": openByPipeline }, echoPost: true });
        expect(r.posts).toBe(1);
        expect(r.body).toContain(`(finding ${digest})`);
        // The gate's number for that finding, 1, read as a position, names the thread's first finding instead.
        const wrong = run([...SPLIT, "--key", "1"], { threads: [shared()], issues: { "4299": openByPipeline }, echoPost: true });
        expect(wrong.body).toContain(`(finding ${findingId(keyFor(SUMMARIES[0]!))})`);
        expect(wrong.body).not.toContain(`(finding ${digest})`);
        // The gate's own number, 0, is not a position: 0 is refused for what it is.
        const bad = parseArgs(["--thread", "T0", "--word", "Intentional", "--reason", "x", "--repo", "o/r", "--pr", "7", "--split", "9", "--key", "0"]);
        expect("error" in bad && bad.error).toContain("finding N (digest <hex>)");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("a thread with more comments than the query returned is UNMEASURED, never a shorter list", () => {
      const r = run(["--list"], { threads: [{ ...shared(), moreComments: true }] });
      expect(r.out).toMatch(/^ {2}choices UNMEASURED: .*more than/m);
      expect(choiceLines(r.out)).toEqual([]);
    });

    test("when the replies cannot be read the thread's line says its choices are UNMEASURED, never a shorter list", () => {
      const r = run(["--list"], { threads: [shared()], splitReadFails: true });
      expect(r.out).toContain("UNMEASURED");
      expect(r.out).toMatch(/^ {2}choices UNMEASURED: /m);
      expect(choiceLines(r.out)).toEqual([]);
    });

    // #4792 item 1: PR #1656's round 4 was three advisory threads, one holding two findings.
    describe("--list counts findings as well as threads (#4792)", () => {
      const round4 = (replies: Fixture["replies"] = []): Fixture[] => [
        { ...thread(replies), title: "medium one", key: keyFor("medium one"), severity: "medium" },
        { ...thread(replies), title: "info two", key: keyFor("info two"), extraKeys: [keyFor("info three")], severity: "info" },
        { ...thread(replies), title: "low four", key: keyFor("low four"), severity: "low" },
      ];

      test("one row per finding key, and a count line whose thread count is the one the status's `N thread(s) owe a reply` gives", () => {
        const r = run(["--list"], { threads: round4() });
        expect(r.code).toBe(0);
        expect(r.out.trim().split("\n")).toEqual([
          "T0 scripts/install-hooks.ts:70 medium one reply",
          "T1 scripts/install-hooks.ts:70 info two reply",
          `  1: ${findingId(keyFor("info two"))} info two`,
          `  2: ${findingId(keyFor("info three"))} info three`,
          PLAIN_WORD_HINT,
          "T2 scripts/install-hooks.ts:70 low four reply",
          "ai-review-reply: 3 thread(s) owe a reply, 0 more open to resolve; 4 finding(s) across the listed threads.",
          SPLIT_HINT,
        ]);
        const status = answeredStatus({
          trigger: "review",
          threads: round4().map((f, i) => ({ id: `T${i}`, body: `${f.title}\n<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(f.key!).toString("base64")} -->`, replies: [] })),
          head: { completedConclusions: ["success"], roundMeasured: true },
          headSha: HEAD,
        });
        expect(status.write && status.description).toContain("3 thread(s) owe a reply.");
      });

      test("a list in which every thread holds one finding prints no count line, as before", () => {
        const r = run(["--list"], { threads: [{ ...thread(), key: keyFor("only") }] });
        expect(r.out).not.toContain("finding(s) across");
      });

      test("a thread with replies and no pipeline account still lists its body's keys, then says the rest is UNMEASURED", () => {
        const empty = checkout("o/r", null);
        const r = run(["--list"], { threads: [{ ...shared([{ body: "Raised again", login: "github-actions" }]) }], cwd: empty });
        expect(choiceLines(r.out).length).toBe(4);
        expect(r.out).toMatch(/^ {2}choices UNMEASURED: board\.pipelineAccount is not configured/m);
        expect(r.out).toContain("4 finding(s) across the listed threads");
      });
    });

    // #4792 item 2: a plain reply answers the whole thread; the refusal for --key and --split names the form that works.
    describe("--key and --split with a word other than Intentional name the form that works (#4792)", () => {
      const base = ["--repo", "o/r", "--pr", "7", "--thread", "T0", "--reason", "x"];
      test("--word Fixed --key <digest> posts the keyed form (#4857), and a digest the thread lacks posts nothing, naming the form", () => {
        const digest = findingId(keyFor(SUMMARIES[0]!));
        const ok = run(["--thread", "T0", "--word", "Fixed", "--key", digest, "--reason", "fixed in abc1234"], { threads: [shared()], echoPost: true });
        expect(ok.code).toBe(0);
        expect(ok.posts).toBe(1);
        expect(ok.body).toBe(`Fixed (finding ${digest}): fixed in abc1234`);
        const bad = run(["--thread", "T0", "--word", "Fixed", "--key", findingId(keyFor("one")), "--reason", "fixed in abc1234"], { threads: [shared()] });
        expect(bad.code).toBe(1);
        expect(bad.posts).toBe(0);
        expect(bad.out).toContain("matches no finding on thread T0");
      });
      test("--split with --word Fixed is refused with the form that works", () => {
        const e = parseArgs([...base, "--word", "Fixed", "--split", "9"]);
        expect("error" in e && e.error).toContain("add --key <position|digest> to any word");
        expect("error" in e && e.error).toContain("--word Intentional");
      });
      test("control: the plain Fixed reply on the same shared thread posts", () => {
        const r = run(["--thread", "T0", "--word", "Fixed", "--reason", "fixed in abc1234"], { threads: [shared()] });
        expect(r.code).toBe(0);
        expect(r.posts).toBe(1);
      });
    });
  });

  // #4792 item 4: a gh hint on stderr is never part of what the tool parses.
  describe("a gh hint block on stderr changes no parse (#4792)", () => {
    test("--list prints what it printed with no hint, and the post reads the same", () => {
      const clean = run(["--list"]);
      const hinted = run(["--list"], { hint: true });
      expect(hinted.out).toBe(clean.out);
      expect(hinted.code).toBe(clean.code);
      const reply = run(["--thread", "T0", "--word", "Fixed", "--reason", "r"], { hint: true });
      expect(reply.code).toBe(0);
      expect(reply.posts).toBe(1);
    });
    test("every gh call runs with GH_NO_UPDATE_NOTIFIER set", () => {
      // An empty outer value reads as unset in the stub, so an exported variable in the runner cannot make this pass.
      const r = run(["--list"], { env: { GH_NO_UPDATE_NOTIFIER: "" } });
      expect(r.envSeen.length).toBeGreaterThan(0);
      expect(r.envSeen.every(v => v !== "unset")).toBe(true);
    });
  });

  test("an issue outside the ten the CI carry step reads is refused unposted (#4305 round 3)", () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ body: `Intentional: split to #${100 + i} (x.ts:1): r`, login: PIPELINE }));
    const crowded = run(SPLIT, { threads: [thread(ten)], issues: { "4299": openByPipeline } });
    expect(crowded.code).toBe(1);
    expect(crowded.posts).toBe(0);
    expect(crowded.out).toContain("ten distinct");
    const nine = run(SPLIT, { threads: [thread(ten.slice(0, 9))], issues: { "4299": openByPipeline }, echoPost: true });
    expect(nine.code).toBe(0);
    expect(nine.posts).toBe(1);
    // The gate and the carry step read the pipeline account's replies alone: ten `split to` mentions from another login do not crowd #4299 out.
    const others = ten.map(r => ({ ...r, login: "someone-else" }));
    const human = run(SPLIT, { threads: [thread(others)], issues: { "4299": openByPipeline }, echoPost: true });
    expect(human.code).toBe(0);
    expect(human.posts).toBe(1);
  });

  test("the reply's own reason counts toward the ten: a `split to #1` inside it crowds #4299 out (#4356 round 3)", () => {
    const nine = Array.from({ length: 9 }, (_, i) => ({ body: `Intentional: split to #${100 + i} (x.ts:1): r`, login: PIPELINE }));
    const args = ["--thread", "T0", "--word", "Intentional", "--split", "4299", "--reason", "see split to #1 for context"];
    const r = run(args, { threads: [thread(nine)], issues: { "4299": openByPipeline } });
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("ten distinct");
  });

  test("an unknown thread id is refused", () => {
    const r = run(["--thread", "T9", "--word", "Intentional", "--split", "4299", "--reason", "r"], { threads: [thread()], issues: { "4299": openByPipeline } });
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
  });

  // #4449: the numeric id of a review comment, the id a PR page link and a Decisions ruling show.
  test("--thread <numeric id of the opener> posts the split reply the gate demotes, as the node id does", () => {
    const byNode = run(SPLIT, { threads: [thread()], issues: { "4299": openByPipeline }, echoPost: true });
    const byNumber = run(["--thread", String(commentId(0, 0)), ...SPLIT.slice(2)], { threads: [thread()], issues: { "4299": openByPipeline }, echoPost: true });
    expect(byNumber.out).not.toContain("unexpected gh call");
    expect(byNumber.code).toBe(0);
    expect(byNumber.posts).toBe(1);
    expect(byNumber.id).toBe("T0");
    expect(byNumber.body).toBe(byNode.body);
    expect(gateReads([{ body: byNumber.body ?? "", login: PIPELINE }]).demote).toBe(true);
  });

  test("--thread <numeric id of a reply> finds the thread that holds it", () => {
    const answered = thread([{ body: "Unimportant: filed as #4299", login: PIPELINE }]);
    const r = run(["--thread", String(commentId(0, 1)), ...SPLIT.slice(2)], { threads: [answered], issues: { "4299": openByPipeline }, echoPost: true });
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.id).toBe("T0");
  });

  test("a numeric id no comment holds is refused, names the id, and posts nothing", () => {
    const r = run(["--thread", "999999", ...SPLIT.slice(2)], { threads: [thread()], issues: { "4299": openByPipeline } });
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("no thread 999999 on");
  });

  // #4607
  test("--thread r<id of the opener> posts the split reply the gate demotes, as the node id does", () => {
    const byNode = run(SPLIT, { threads: [thread()], issues: { "4299": openByPipeline }, echoPost: true });
    const byR = run(["--thread", `r${commentId(0, 0)}`, ...SPLIT.slice(2)], { threads: [thread()], issues: { "4299": openByPipeline }, echoPost: true });
    expect(byR.out).not.toContain("unexpected gh call");
    expect(byR.code).toBe(0);
    expect(byR.posts).toBe(1);
    expect(byR.id).toBe("T0");
    expect(byR.body).toBe(byNode.body);
    expect(gateReads([{ body: byR.body ?? "", login: PIPELINE }]).demote).toBe(true);
  });

  test("--split with a URL for another PR is refused naming both, and posts nothing (#4607)", () => {
    const url = `https://github.com/o/r/pull/8#discussion_r${commentId(0, 0)}`;
    const r = run(["--thread", url, ...SPLIT.slice(2)], { threads: [thread()], issues: { "4299": openByPipeline } });
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("o/r#8");
    expect(r.out).toContain("o/r#7");
  });
});

// #4305: --list on a head whose review ended failure is where a finding is split, so it must list.
describe("ai-review-reply --list on a red head (#4305)", () => {
  const FAILED = [{ name: "AI Review", status: "completed", conclusion: "failure", id: 4 }];
  test("lists the open finding threads, refuses, and names a push, not a re-run", () => {
    const r = run(["--list"], { threads: [{ title: "Open one" }, { title: "Open two", replies: [{ body: "Intentional: x" }] }], runs: FAILED });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("T0 lib/x.ts:10 Open one reply");
    expect(r.out).toContain("T1 lib/x.ts:11 Open two resolve (answered)");
    expect(r.out).toContain("ai-review-reply: NOT COVERED: ");
    expect(r.out.toLowerCase()).toContain("push");
    // #4483: the remedy says why a re-run is no remedy, so the word stays; the advice to re-run does not.
    expect(r.out.toLowerCase()).not.toContain("re-run the review");
    expect(r.out).toContain("Push an unchanged-diff commit; a re-run replays the same merge commit.");
    expect(r.out).not.toContain("no thread owes a reply");
  });

  // #4542: a failed thread read on a not-covered head names why the threads were not read, then the head line.
  test("a thread read that fails on a not-covered head names both, the thread read first", () => {
    const r = run(["--list"], { threads: [{ title: "Open one" }], runs: FAILED, threadsFail: true });
    expect(r.code).toBe(1);
    const thread = r.out.indexOf("UNMEASURED: review threads not read");
    const head = r.out.indexOf("ai-review-reply: NOT COVERED: ");
    expect(thread).toBeGreaterThanOrEqual(0);
    expect(head).toBeGreaterThan(thread);
    expect(r.out).not.toContain("no thread owes a reply");
  });

  // #4542 item 3: on a covered head the thread-read refusal is the one line it always was, no new UNMEASURED word.
  test("a thread read that fails on a covered head keeps its single line", () => {
    const r = run(["--list"], { threads: [{ title: "Open one" }], threadsFail: true });
    expect(r.code).toBe(1);
    expect(r.out).toContain("ai-review-reply: review threads not read: ");
    expect(r.out).not.toContain("NOT COVERED");
  });

  test("with no open thread it still never prints the all-clear", () => {
    const r = run(["--list"], { threads: [], runs: FAILED });
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain("no thread owes a reply");
  });

  test("a head whose ledger could not be read keeps its own advice: only the no-review case drops the re-run", () => {
    const r = run(["--list"], { threads: [], noRound: true });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("no review ran");
  });

  test("a head whose ledger comments cannot be listed is UNMEASURED, not NOT COVERED", () => {
    const r = run(["--list"], { threads: [], commentsFail: true });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("UNMEASURED: AI Review ledger not read");
    expect(r.out).not.toContain("NOT COVERED");
  });

  test("--help names --split", () => {
    const c = (CLI_COMMANDS as Record<string, { usage: string }>)["ai-review-reply"];
    expect(c?.usage).toContain("--split <N>");
  });

  test("#4792: the usage says when to use --population and --key, one clause each", () => {
    const c = (CLI_COMMANDS as Record<string, { usage: string }>)["ai-review-reply"];
    expect(c?.usage).toContain("use it when --list prints indented choice lines");
    expect(c?.usage).toContain("a defect at M of N sites");
  });

  test("a list that has threads names --split, the form a split finding takes", () => {
    const r = run(["--list"]);
    expect(r.out).toContain("--split");
  });
});

// The pipeline account is read from a checkout of the repository `--repo` names, never from where the script runs (#4768).
describe("ai-review-reply reads the pipeline account from the checkout --repo names", () => {
  const SPLIT_KEY = "scripts/install-hooks.ts\u0000t:function creategithooks() {\u0000creategithooks predates the diff";
  const T0: Fixture = { title: "createGithooks predates the diff", key: SPLIT_KEY, path: "scripts/install-hooks.ts", line: 70, replies: [] };
  const ISSUES = { "4299": { state: "open", body: "Move createGithooks into its own module.", user: { login: PIPELINE } } };
  const SPLIT = ["--thread", "T0", "--word", "Intentional", "--split", "4299", "--reason", "Decisions ruling on #4292"];
  const go = (opts: Parameters<typeof run>[1] = {}) => run(SPLIT, { threads: [T0], issues: ISSUES, echoPost: true, ...opts });
  const bareDir = () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "ai-review-reply-bare-")));
    SCRATCH.push(d);
    return d;
  };

  test("(a) a checkout of another repository refuses, names both repositories and the directory, and posts nothing", () => {
    // The other checkout's config names the right account, so only the origin check can refuse.
    const other = checkout("owner/b", PIPELINE);
    const r = go({ cwd: other });
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out).toContain(other);
    expect(r.out).toContain("a checkout of owner/b");
    expect(r.out).toContain("--repo is o/r");
  });

  test("(b) a directory that is no checkout refuses with `no checkout` and posts nothing", () => {
    const bare = bareDir();
    const r = go({ cwd: bare });
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out).toContain(`the directory ${bare} holds no checkout`);
    expect(r.out).toContain("--repo is o/r");
  });

  test("(c) a checkout of the repository whose config names an account posts as before", () => {
    const r = go({ cwd: checkout("o/r", PIPELINE) });
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
  });

  test("(c) the origin is matched without regard to case", () => {
    expect(go({ cwd: checkout("O/R", PIPELINE) }).posts).toBe(1);
  });

  test("(d) a checkout with no account refuses and names the config file it read", () => {
    const dir = checkout("o/r", null);
    const r = go({ cwd: dir });
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("board.pipelineAccount is not configured in");
    expect(r.out).toContain(join(dir, ".claude/rungate/config.json"));
  });

  test("(e) a token that cannot be read and a directory that is no checkout are one refusal naming both", () => {
    const r = go({ cwd: bareDir(), viewerFails: true });
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out.match(/ai-review-reply: /g)?.length).toBe(1);
    expect(r.out).toContain("holds no checkout");
    expect(r.out).toContain("the account this token posts as was not read");
  });

  test("(e) a token that posts as someone else is named beside the directory refusal", () => {
    const r = go({ cwd: bareDir(), viewer: "someone-else" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("holds no checkout");
    expect(r.out).toContain("this token posts as someone-else");
  });

  test("--list from another repository's checkout says a replied thread's choices are UNMEASURED and names the directory", () => {
    const other = checkout("owner/b", PIPELINE);
    const r = run(["--list"], { threads: [{ ...T0, replies: [{ body: "Raised again", login: "github-actions" }] }], cwd: other });
    expect(r.out).toMatch(/^ {2}choices UNMEASURED: the directory .* holds a checkout of owner\/b/m);
  });

  test("--list from a directory that is no checkout prints a one-key thread with no reply as before", () => {
    const r = run(["--list"], { threads: [T0], cwd: bareDir() });
    expect(r.out).not.toContain("UNMEASURED");
  });
});

// #4857: `--key` goes with any word. A keyed reply without --split names one finding of a shared thread.
describe("ai-review-reply --key without --split (#4857)", () => {
  const LINE_TEXT = "function creategithooks() {";
  const keyFor = (summary: string) => `scripts/install-hooks.ts\u0000t:${LINE_TEXT}\u0000${summary}`;
  const SUMMARIES = ["fix at the consumer not the producer", "an approach assessment"];
  const digestOf = (i: number) => findingId(keyFor(SUMMARIES[i]!));
  const shared = (replies: Fixture["replies"] = []): Fixture => ({
    title: "x",
    key: keyFor(SUMMARIES[0]!),
    extraKeys: [keyFor(SUMMARIES[1]!)],
    path: "scripts/install-hooks.ts",
    line: 70,
    replies,
  });
  const go = (word: string, key: string, over: { threads?: Fixture[]; viewer?: string } = {}) =>
    run(["--thread", "T0", "--word", word, "--key", key, "--reason", "r"], { threads: over.threads ?? [shared()], echoPost: true, ...over });
  const base = ["--thread", "T0", "--word", "Intentional", "--reason", "r", "--repo", "o/r", "--pr", "7"];

  test("--key parses with a plain word, and a malformed key is still refused", () => {
    expect(parseArgs([...base, "--key", "2"])).toMatchObject({ mode: "reply", key: "2", split: null, word: "Intentional" });
    expect(parseArgs([...base, "--word", "Fixed", "--key", "2"])).toMatchObject({ mode: "reply", key: "2", split: null });
    expect(parseArgs([...base, "--key", "abc"])).toEqual({ error: expect.stringContaining("--key is a finding's") });
  });

  test("--word Intentional --key 2 posts `Intentional (finding <digest>): <reason>` naming the second finding", () => {
    const r = go("Intentional", "2");
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.body).toBe(`Intentional (finding ${digestOf(1)}): r`);
    expect(replyDisposition(r.body ?? "")).toBe("intentional");
    expect(replyNamedFinding(r.body ?? "")).toBe(digestOf(1));
  });

  test("the digest spelling picks the same finding, for every word", () => {
    for (const word of ["Fixed", "Wrong", "Intentional", "Unimportant"]) {
      const r = go(word, digestOf(0).toUpperCase());
      expect(r.code).toBe(0);
      expect(r.body).toBe(`${word} (finding ${digestOf(0)}): r`);
    }
  });

  test("a key that matches nothing on the thread posts nothing", () => {
    for (const k of ["0123456789ab", "3", "0"]) {
      const r = go("Intentional", k);
      expect(r.code).toBe(1);
      expect(r.posts).toBe(0);
      if (k !== "0") expect(r.out).toContain("matches no finding on thread T0");
    }
  });

  test("a second keyed reply goes on a thread the first already answered", () => {
    const answered = shared([{ body: `Intentional (finding ${digestOf(0)}): meant`, login: "x" }]);
    const r = go("Unimportant", "2", { threads: [answered] });
    expect(r.out).not.toContain("owes no reply");
    expect(r.code).toBe(0);
    expect(r.body).toBe(`Unimportant (finding ${digestOf(1)}): r`);
  });

  test("a keyed reply demotes nothing in the split gate: both keys keep blocking", () => {
    const r = go("Intentional", "2");
    const marker = (k: string) => `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(k).toString("base64")} -->`;
    const text = JSON.stringify([
      {
        id: "T0",
        body: `**medium** — x\n\n${SUMMARIES.map(s => marker(keyFor(s))).join("\n")}`,
        replies: [{ body: r.body ?? "", login: PIPELINE }],
        issues: { "4299": { state: "open", body: "Move it.", author: PIPELINE, pullRequest: false } },
      },
    ]);
    for (const summary of SUMMARIES) {
      const finding = { file: "scripts/install-hooks.ts", line: 70, summary };
      expect(splitDemotionFromThreads(text, PIPELINE, () => LINE_TEXT)(finding).demote).toBe(false);
    }
  });

  // #4866: a keyed reply answers the finding it names; the post-check reports the findings still unnamed.
  test("a keyed reply on a two-finding thread reports the other finding as unnamed, and the second one clears it", () => {
    const r = go("Intentional", "2");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`replied on T0 for finding ${digestOf(1)}`);
    expect(r.out).toContain(`1 finding(s): ${digestOf(0)}`);
    // #5007: the thread still has a finding no reply names, so it stays open.
    expect(r.resolves).toEqual([]);
    const both = go("Unimportant", "2", { threads: [shared([{ body: `Intentional (finding ${digestOf(0)}): meant`, login: "x" }])] });
    expect(both.code).toBe(0);
    expect(both.resolves).toEqual(["T0"]);
    expect(both.out).toContain("replied on T0;");
    expect(both.out).not.toContain("finding(s)");
  });

  // The reply that read back does not count (a bot's): the half-answered thread must not read as a partial success.
  test("a keyed reply that reads back as not counting is refused, not reported as partial", () => {
    const answered = shared([{ body: `Intentional (finding ${digestOf(0)}): meant`, login: "x" }]);
    const r = run(["--thread", "T0", "--word", "Unimportant", "--key", "2", "--reason", "r"], { threads: [answered], afterUnchanged: true });
    expect(r.code).toBe(1);
    expect(r.out).toContain("A reply from a bot account does not count");
    expect(r.out).not.toContain("finding(s)");
  });

  test("a plain reply on the same thread is unchanged: no digest in its body", () => {
    const r = run(["--thread", "T0", "--word", "Fixed", "--reason", "fixed in abc1234"], { threads: [shared()] });
    expect(r.code).toBe(0);
    expect(r.body).toBe("Fixed: fixed in abc1234");
  });
});

/** #4862: `notesLinesRecoverable` says a worktree's added notes lines are all ones `--sync-notes --pr <n>` writes back. */
describe("#4862: notesLinesRecoverable", () => {
  const trusted = ["owner", "pipeline-bot"];
  const reply = (pr: number, body: string, login = "pipeline-bot", extra: Partial<ReviewCommentRow> = {}): ReviewCommentRow => ({
    user: { login, type: "User" },
    pull_request_url: `https://api.github.com/repos/o/r/pulls/${pr}`,
    in_reply_to_id: 1,
    body,
    path: "lib/x.ts",
    line: 3,
    ...extra,
  });
  const LINE = "- PR #12 lib/x.ts:3 — an edge case";
  const readers = (rows: ReviewCommentRow[] | null, merged: boolean | null = true) => ({
    rows: (_repo: string, _pr: number) => rows,
    merged: (_repo: string, _pr: number) => merged,
  });

  test("a line a Noted reply on the merged PR writes is recoverable", () => {
    expect(notesLinesRecoverable("o/r", trusted, [LINE], readers([reply(12, "Noted: an edge case")]))).toBe(true);
  });
  test("the place may differ: sync-notes writes the reply's place back", () => {
    expect(notesLinesRecoverable("o/r", trusted, ["- PR #12 lib/x.ts:9 — an edge case"], readers([reply(12, "Noted: an edge case")]))).toBe(true);
  });
  test("a line with no matching reply is not", () => {
    expect(notesLinesRecoverable("o/r", trusted, [LINE], readers([reply(12, "Noted: another reason")]))).toBe(false);
    expect(notesLinesRecoverable("o/r", trusted, [LINE], readers([]))).toBe(false);
  });
  test("a reply that is not Noted, not trusted, or not a reply is not a match", () => {
    expect(notesLinesRecoverable("o/r", trusted, [LINE], readers([reply(12, "Fixed: an edge case")]))).toBe(false);
    expect(notesLinesRecoverable("o/r", trusted, [LINE], readers([reply(12, "Noted: an edge case", "stranger")]))).toBe(false);
    expect(notesLinesRecoverable("o/r", trusted, [LINE], readers([reply(12, "Noted: an edge case", "pipeline-bot", { in_reply_to_id: null })]))).toBe(false);
  });
  test("a PR that is not merged, or whose state cannot be read, is not recoverable", () => {
    const rows = [reply(12, "Noted: an edge case")];
    expect(notesLinesRecoverable("o/r", trusted, [LINE], readers(rows, false))).toBe(false);
    expect(notesLinesRecoverable("o/r", trusted, [LINE], readers(rows, null))).toBe(false);
    expect(notesLinesRecoverable("o/r", trusted, [LINE], readers(null))).toBe(false);
  });
  test("a line already committed for the same PR and reason uses up a reply, so one reply cannot cover two lines", () => {
    const rows = [reply(12, "Noted: an edge case")];
    const committed = "- PR #12 lib/y.ts:9 — an edge case\n";
    expect(notesLinesRecoverable("o/r", trusted, [LINE], readers(rows), committed)).toBe(false);
    expect(notesLinesRecoverable("o/r", trusted, [LINE], readers([...rows, reply(12, "Noted: an edge case")]), committed)).toBe(true);
  });
  test("two lines with one reason need two replies", () => {
    const rows = [reply(12, "Noted: an edge case")];
    expect(notesLinesRecoverable("o/r", trusted, [LINE, "- PR #12 lib/y.ts:1 — an edge case"], readers(rows))).toBe(false);
    expect(notesLinesRecoverable("o/r", trusted, [LINE, "- PR #12 lib/y.ts:1 — an edge case"], readers([...rows, reply(12, "Noted: an edge case", "owner", { path: "lib/y.ts", line: 1 })]))).toBe(true);
  });
  test("a line that is not a notes line, and no lines at all, are not recoverable", () => {
    expect(notesLinesRecoverable("o/r", trusted, ["some prose"], readers([reply(12, "Noted: an edge case")]))).toBe(false);
    expect(notesLinesRecoverable("o/r", trusted, [], readers([]))).toBe(false);
  });
  test("lines of two PRs are each read against their own PR", () => {
    const rows = (_r: string, pr: number) => (pr === 12 ? [reply(12, "Noted: an edge case")] : [reply(13, "Noted: second")]);
    const both = { rows, merged: () => true };
    expect(notesLinesRecoverable("o/r", trusted, [LINE, "- PR #13 lib/x.ts:3 — second"], both)).toBe(true);
    expect(notesLinesRecoverable("o/r", trusted, [LINE, "- PR #13 lib/x.ts:3 — nope"], both)).toBe(false);
  });
});
