/**
 * The thread path for every-finding-answered, end to end (#3573), toward the criterion without ticking it.
 *
 * The parts are proved elsewhere, each on its own: a finding is posted as a
 * review thread (`ai-review-threads.test.ts`), the last round's threads are
 * held by the `ai-review-answered` status (`ai-review-answered.test.ts`), and a
 * tree that does not require that status is refused
 * (`branch-protection-gate.test.ts`). This file is the composition, the one
 * path a pull request takes: a finding is posted, the status refuses while no
 * person has replied, and a reply from a person clears it. A mutant that posts
 * nothing, that reads a posted thread as answered, or that ignores a person's
 * reply fails one of the three.
 *
 * What this does NOT cover, and why the criterion stays unticked: the round helper below
 * passes no conversation poster and no pending-review clear, so a finding that
 * GitHub refuses at file level on a one-file pull request (posted on the
 * conversation) and a pending-review lock the clear cannot free
 * (`BLOCKED_BY_PENDING_REVIEW`, exit 0) are not driven here. In both the finding
 * is in no thread and `ai-review-answered` does not hold it. This file proves
 * the thread path, not the criterion.
 *
 * Scope, decided by Jason on 2026-12-04 (#3573): a pull request from a fork is
 * outside the criterion. Its read-only token cannot post a thread, and neither
 * consumer of this scaffold takes fork pull requests. The last test pins that
 * the fork case still says so rather than passing silently, so the scope is
 * a stated exclusion and not a hole nobody reads.
 */
import { describe, expect, test } from "bun:test";

import {
  aiReviewThreadsExitCode,
  postReviewThreads,
  type AiReviewThreadPoster,
} from "../lib/ai-review-threads";
import { carryKey } from "../lib/ai-review-rounds";
import {
  answeredStatus,
  type AiReviewFindingsReading,
  type AiReviewThreadRequest,
  type AnsweredHeadFacts,
  type AnsweredThread,
} from "../lib/scaffold/ai-review-findings";

const HEAD = "a".repeat(40);
const COVERED: AnsweredHeadFacts = { completedConclusions: ["success"], roundMeasured: true };

const finding = { file: "src/a.ts", line: 12, summary: "off-by-one", failure_scenario: "n=0" };

function reading(reported: unknown[]): AiReviewFindingsReading {
  return { outcome: "BLOCKED", reported, unlocatableReported: null } as unknown as AiReviewFindingsReading;
}

/** What GitHub would hold after the round: each request the poster accepted, as a thread. */
async function round(reported: unknown[]) {
  const sent: AiReviewThreadRequest[] = [];
  const post: AiReviewThreadPoster = async req => {
    sent.push(req);
    return { ok: true };
  };
  const result = await postReviewThreads(reading(reported), post, f => carryKey(f));
  const threads = (replies: AnsweredThread["replies"]): AnsweredThread[] =>
    sent.map(req => ({ body: req.body, replies, commitOid: HEAD }));
  return { result, sent, threads };
}

const decide = (threads: AnsweredThread[]) =>
  answeredStatus({ trigger: "review", threads, head: COVERED, headSha: HEAD });

describe("every finding is answered", () => {
  test("the thread path: a finding is posted as a thread, held while unanswered, cleared by a person's reply", async () => {
    const { result, sent, threads } = await round([finding]);

    // 1. The finding is not dropped: it is a thread on the pull request.
    expect(result.outcome).toBe("POSTED");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("off-by-one");

    // 2. Nothing has answered it, so the head is held.
    const held = decide(threads([]));
    expect(held.write).toBe(true);
    if (!held.write) return;
    expect(held.state).toBe("failure");
    expect(held.description).toContain("off-by-one");

    // 3. A bot's reply is not an answer.
    const botOnly = decide(threads([{ body: "noted", bot: true }]));
    expect(botOnly).toMatchObject({ write: true, state: "failure" });

    // 4. A person's stated reason is, and the same thread then clears.
    const cleared = decide(threads([{ body: "fixed in 1234abc", bot: false }]));
    expect(cleared).toMatchObject({ write: true, state: "success" });
  });

  test("the thread path: two findings are two threads, and answering one leaves the head held by the other", async () => {
    const other = { file: "src/b.ts", line: 3, summary: "unchecked cast", failure_scenario: "x is null" };
    const { sent, threads } = await round([finding, other]);
    expect(sent).toHaveLength(2);

    const all = threads([]);
    const answeredFirst: AnsweredThread[] = [
      { ...all[0]!, replies: [{ body: "not fixing: unreachable, see the guard in a.ts:4", bot: false }] },
      all[1]!,
    ];
    const half = decide(answeredFirst);
    expect(half).toMatchObject({ write: true, state: "failure" });
    if (!half.write) return;
    expect(half.description).toContain("unchecked cast");
    expect(half.description).not.toContain("off-by-one");
  });

  test("fork scope: a fork's read-only token posts no thread, and says the finding is outside the answer rule", async () => {
    const post: AiReviewThreadPoster = async () => ({ ok: false, status: 403, message: "Resource not accessible" });
    const result = await postReviewThreads(reading([finding]), post, undefined, true);
    expect(result.outcome).toBe("DEGRADED_NO_WRITE");
    expect(aiReviewThreadsExitCode(result)).toBe(0);
    expect(result.detail.join("\n")).toContain("not held to an answer");
  });
});
