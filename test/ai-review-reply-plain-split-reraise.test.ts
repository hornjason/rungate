/**
 * #4656 (CRC-N4): `ai-review-reply --split <N>` with no `--key`, on a thread that holds one
 * finding key, must not report a demote the unchanged-diff replay never makes.
 *
 * The replay judges the latest round's finding by that round's key, which only a
 * repeat-finding reply records. A plain reply holds that key only through the review run's
 * verifier group, and the replay does not run it. So when the latest round re-raised the
 * thread's finding under another key (PR #4349's `workflows/prove.js:832` thread), the plain
 * path refuses, posting nothing, and names the `--key <digest>` replies that do work.
 *
 * Own small `gh` stub: the file shares no fixture with any other test (the card's decision 6).
 * The stub serves the thread list, records every post, and serves the thread again with the
 * posted body appended, so the tool's own re-read is exercised and the gate is run here too,
 * on the body the stub captured.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findingId, splitDemotionFromThreads } from "../lib/ai-review-split";
import { readPipelineAccount } from "../lib/config-readers";
import { AI_REVIEW_THREAD_KEY_MARKER } from "../lib/scaffold/ai-review-step";

setDefaultTimeout(30_000);

const ROOT = join(import.meta.dir, "..");
const PIPELINE = readPipelineAccount(ROOT) ?? "";

const PATH_ = "workflows/prove.js";
const LINE = 832;
const LINE_TEXT = "const verdict = readverdict(run);";
const keyFor = (summary: string, text = LINE_TEXT, path = PATH_) => `${path}\u0000t:${text}\u0000${summary}`;

const BODY_KEY = keyFor("the verdict is read before the run is checked");
const REWORDED = keyFor("a run that never finished still yields a verdict");
const REWORDED_2 = keyFor("verdict read with no check that the run completed");
const ELSEWHERE = keyFor("a finding at another line text", "return other();");

const OPEN_ISSUE = { state: "open", body: "Check the run before the verdict.", user: { login: PIPELINE } };

/** A repeat-finding reply, as the pipeline records one: the round and the keys the round raised. */
const marker = (keys: string[], round: number, login = "github-actions") => ({
  login,
  body: `<!-- rungate:repeat-finding:v1 head=${"a".repeat(40)} round=${round} keys=${keys.map(k => Buffer.from(k, "utf8").toString("base64")).join(",")} -->\nRaised again`,
});

type Reply = { body: string; login: string };

function threadsJson(replies: Reply[]) {
  const keyLine = `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(BODY_KEY).toString("base64")} -->`;
  return {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "T0",
                path: PATH_,
                line: LINE,
                originalLine: LINE,
                isResolved: false,
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    { databaseId: 1000, body: `**medium** — the verdict is read before the run is checked\n\n${keyLine}`, author: { __typename: "Bot", login: "github-actions" } },
                    ...replies.map((r, j) => ({ databaseId: 1001 + j, body: r.body, author: { __typename: "User", login: r.login } })),
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
}

function runSplit(replies: Reply[], extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-reply-plain-reraise-"));
  try {
    writeFileSync(join(dir, "before.json"), JSON.stringify(threadsJson(replies)));
    writeFileSync(join(dir, "issue-4352.json"), JSON.stringify(OPEN_ISSUE));
    // #4739: --split reads the PR's ledger whole; an unreadable one posts and exits UNMEASURED. One round, no findings.
    writeFileSync(
      join(dir, "comments.json"),
      JSON.stringify([
        {
          id: 1,
          body: "<!-- rungate:ai-review-ledger:v1 -->\n```json\n" + JSON.stringify({ rounds: [{ round: 1, sha: "a".repeat(40), findings: [], verdict: "pass" }] }) + "\n```",
          user: { login: "github-actions[bot]", type: "Bot" },
        },
      ]),
    );
    // After a post, the same thread with the posted body appended, as the pipeline account.
    writeFileSync(
      join(dir, "echo.ts"),
      `import { readFileSync } from "node:fs";
const d = process.argv[2];
const doc = JSON.parse(readFileSync(d + "/before.json", "utf8"));
const body = readFileSync(d + "/body.txt", "utf8");
doc.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes.push({ body, author: { __typename: "User", login: process.argv[3] } });
console.log(JSON.stringify(doc));
`,
    );
    const stub = `#!/bin/bash
D="${dir}"
case "$*" in
  *resolveReviewThread*)
    # #5007: resolving the answered thread is not a reply, so it is not counted as a post.
    echo '{"data":{}}' ;;
  *mutation*)
    for a in "$@"; do
      case "$a" in
        body=*) printf '%s' "\${a#body=}" > "$D/body.txt" ;;
      esac
    done
    echo posted >> "$D/posts.log"
    echo '{"data":{}}' ;;
  *graphql*)
    if [ -f "$D/posts.log" ]; then bun "$D/echo.ts" "$D" "${PIPELINE}"; else cat "$D/before.json"; fi ;;
  *user\\ --jq*) echo ${PIPELINE} ;;
  *issues/7/comments*) cat "$D/comments.json" ;;
  *repos/o/r/issues/[0-9]*)
    all="$*"; n="\${all##*issues/}"; n="\${n%% *}"
    if [ -f "$D/issue-$n.json" ]; then cat "$D/issue-$n.json"; else echo "HTTP 404" >&2; exit 1; fi ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`;
    writeFileSync(join(dir, "gh"), stub);
    chmodSync(join(dir, "gh"), 0o755);
    // #4768: the account is read from a checkout of the repository --repo names, so run from one of o/r.
    const co = join(dir, "checkout");
    mkdirSync(join(co, ".claude/rungate"), { recursive: true });
    writeFileSync(join(co, ".claude/rungate/config.json"), JSON.stringify({ board: { pipelineAccount: PIPELINE } }));
    for (const g of [["init", "-q"], ["remote", "add", "origin", "https://github.com/o/r.git"]]) {
      if (spawnSync("git", ["-C", co, ...g]).status !== 0) throw new Error(`git ${g.join(" ")} failed in ${co}`);
    }
    const r = spawnSync(
      "bun",
      [join(ROOT, "scripts/ai-review-reply.ts"), "--repo", "o/r", "--pr", "7", "--thread", "T0", "--word", "Intentional", "--split", "4352", "--reason", "Decisions ruling", ...extra],
      { cwd: co, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } },
    );
    const posts = existsSync(join(dir, "posts.log")) ? readFileSync(join(dir, "posts.log"), "utf8").trim().split("\n").length : 0;
    const body = existsSync(join(dir, "body.txt")) ? readFileSync(join(dir, "body.txt"), "utf8") : null;
    return { code: r.status, out: `${r.stdout}${r.stderr}`, posts, body };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What the replay reads: the thread with these replies, judged for `key`'s finding, with no same-finding verifier. */
function gateHolds(key: string, replies: Reply[]) {
  const keyLine = `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(BODY_KEY).toString("base64")} -->`;
  const text = JSON.stringify([
    {
      id: "T0",
      body: `**medium** — x\n\n${keyLine}`,
      replies,
      issues: { "4352": { state: OPEN_ISSUE.state, body: OPEN_ISSUE.body, author: OPEN_ISSUE.user.login, pullRequest: false } },
    },
  ]);
  const finding = { file: PATH_, line: LINE, summary: key.split("\u0000")[2]! };
  return splitDemotionFromThreads(text, PIPELINE, () => LINE_TEXT)(finding);
}

const plainReply = (digest?: string): Reply => ({
  login: PIPELINE,
  body: `Intentional: split to #4352${digest === undefined ? "" : ` (finding ${digest})`} (${PATH_}:${LINE}) Decisions ruling`,
});

describe("ai-review-reply --split with no --key, on a one-key thread the latest round re-raised in new words (#4656)", () => {
  test("PS-0 premise: with a plain reply and no verifier the gate holds the body key and not the round's reworded key", () => {
    const withMarker = [marker([REWORDED], 3), plainReply()];
    expect(gateHolds(BODY_KEY, withMarker).demote).toBe(true);
    const reworded = gateHolds(REWORDED, withMarker);
    expect(reworded.demote).toBe(false);
    expect(reworded.reason).toContain("no verifier");
  });

  test("PS-1: a plain --split is refused unposted, naming the round and --key <the reworded digest>", () => {
    const r = runSplit([marker([REWORDED], 3)]);
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("round 3");
    expect(r.out).toContain(`--key ${findingId(REWORDED)}`);
    expect(r.out).toContain(`2: ${findingId(REWORDED)}`);
    expect(r.out).toContain("Reply once per key with");
    expect(r.out).not.toContain("split gate demote: true");
  });

  test("PS-2: a round that raised two wordings names both keys", () => {
    const r = runSplit([marker([REWORDED, REWORDED_2], 3)]);
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out).toContain("round 3");
    expect(r.out).toContain(findingId(REWORDED));
    expect(r.out).toContain(findingId(REWORDED_2));
    expect(r.out).not.toContain(findingId(BODY_KEY));
  });

  test("PS-3: a round that raised the body wording beside a new one is refused, naming both", () => {
    const r = runSplit([marker([BODY_KEY, REWORDED], 3)]);
    expect(r.code).toBe(1);
    expect(r.posts).toBe(0);
    expect(r.out).toContain(`1: ${findingId(BODY_KEY)}`);
    expect(r.out).toContain(`2: ${findingId(REWORDED)}`);
    expect(r.out).toContain(`--key ${findingId(BODY_KEY)} and --key ${findingId(REWORDED)}`);
  });

  test("PS-4: the route the refusal names works: --key <reworded digest> posts, and the gate holds that key with no verifier", () => {
    const digest = findingId(REWORDED);
    const r = runSplit([marker([REWORDED], 3)], ["--key", digest]);
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.body).toContain(`split to #4352 (finding ${digest})`);
    expect(gateHolds(REWORDED, [marker([REWORDED], 3), { login: PIPELINE, body: r.body ?? "" }]).demote).toBe(true);
  });

  test("PS-5 control: no repeat-finding reply posts as today", () => {
    const r = runSplit([]);
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
  });

  test("PS-6 control: a latest round that raised only the body key posts (an older round's rewording does not count)", () => {
    const r = runSplit([marker([REWORDED], 2), marker([BODY_KEY], 3)]);
    expect(r.code).toBe(0);
    expect(r.posts).toBe(1);
  });

  test("PS-7 control: a key at another line text, or a marker by another login, posts as today", () => {
    for (const replies of [[marker([ELSEWHERE], 3)], [marker([REWORDED], 3, "someone-else")]]) {
      const r = runSplit(replies);
      expect([r.code, r.posts]).toEqual([0, 1]);
    }
  });
});
