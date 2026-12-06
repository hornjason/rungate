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
 * The two placements that are in no thread (#3738): a finding GitHub refuses at
 * file level on a one-file pull request (posted on the conversation, which
 * `ai-review-answered` does not read) and a pending-review lock the clear cannot
 * free (`BLOCKED_BY_PENDING_REVIEW`). Both used to exit 0, so the round passed
 * with a finding held to no answer. Both now refuse the round, driven below.
 *
 * The generated gate runs the published rungate its workflow pin names. Until a release
 * carried #3738 the box stayed open (ADR-045 decision 9); 0.8.57 is on `latest` and both
 * workflows pin it, which the last describe reads, and that describe ticks CRC-B8.
 *
 * Scope, decided by Jason on 2026-12-04 (#3573): a pull request from a fork is
 * outside the criterion. Its read-only token cannot post a thread, and neither
 * consumer of this scaffold takes fork pull requests. The last test pins that
 * the fork case still says so rather than passing silently, so the scope is
 * a stated exclusion and not a hole nobody reads.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { compareVersions } from "../lib/published-artifact";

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

  const OFF_DIFF = { ok: false, status: 422, message: "Validation Failed: pull_request_review_thread.path" } as const;
  const PENDING = {
    ok: false,
    status: 422,
    message:
      'Validation Failed: {"resource":"PullRequestReview","code":"custom","field":"user_id","message":"user_id can only have one pending review per pull request"}',
  } as const;

  test("a finding only on the conversation (one-file pull request, file refused) refuses the round", async () => {
    const bodies: string[] = [];
    const comment = { existing: [] as string[], post: async (b: string) => (bodies.push(b), { ok: true as const }) };
    const r = await postReviewThreads(reading([finding]), async () => OFF_DIFF, f => carryKey(f), undefined, comment);
    expect(bodies).toHaveLength(1); // posted, so visible, but in no thread
    expect(r.outcome).toBe("FAILED");
    expect(aiReviewThreadsExitCode(r)).toBe(1);
    expect(r.detail.join("\n")).toContain("refusing the round");
  });

  test("the same finding placed in a thread on another changed file does not refuse (control)", async () => {
    const sent: AiReviewThreadRequest[] = [];
    const post: AiReviewThreadPoster = async req => {
      sent.push(req);
      return req.path === "src/a.ts" ? OFF_DIFF : { ok: true };
    };
    const withScope = { ...reading([finding]), scope: { status: "MEASURED", files: ["src/a.ts", "src/b.ts"], reason: null, detail: "" } } as unknown as AiReviewFindingsReading;
    const r = await postReviewThreads(withScope, post, f => carryKey(f));
    expect(r.outcome).toBe("POSTED");
    expect(aiReviewThreadsExitCode(r)).toBe(0);
    expect(sent.at(-1)!.path).toBe("src/b.ts");
  });

  test("a finding already on the conversation from an earlier round still refuses once a second file exists", async () => {
    const bodies: string[] = [];
    const first = { existing: [] as string[], post: async (b: string) => (bodies.push(b), { ok: true as const }) };
    await postReviewThreads(reading([finding]), async () => OFF_DIFF, f => carryKey(f), undefined, first);
    const post: AiReviewThreadPoster = async req => (req.path === "src/a.ts" ? OFF_DIFF : { ok: true });
    const scope = { status: "MEASURED", files: ["src/a.ts", "src/b.ts"], reason: null, detail: "" };
    const later = { existing: bodies, post: async () => ({ ok: true as const }) };
    // alone: every section is a repeat
    const alone = await postReviewThreads({ ...reading([finding]), scope } as unknown as AiReviewFindingsReading, post, f => carryKey(f), undefined, later);
    expect(alone.outcome).toBe("FAILED");
    // mixed: the old finding shares its anchor with a new one that b.ts takes
    const fresh = { ...finding, summary: "second problem on the same line" };
    const mixed = await postReviewThreads({ ...reading([finding, fresh]), scope } as unknown as AiReviewFindingsReading, post, f => carryKey(f), undefined, later);
    expect(mixed.outcome).toBe("FAILED");
    expect(aiReviewThreadsExitCode(mixed)).toBe(1);
  });

  test("a pending-review lock the clear cannot free refuses the round", async () => {
    const clear = async () => ({ cleared: 0, message: "nothing to delete" });
    const r = await postReviewThreads(reading([finding]), async () => PENDING, f => carryKey(f), undefined, undefined, clear);
    expect(r.outcome).toBe("BLOCKED_BY_PENDING_REVIEW");
    expect(aiReviewThreadsExitCode(r)).toBe(1);
  });

  test("a 403 beside a pending-review lock in one round still refuses (the lock outranks the fork excuse)", async () => {
    const second = { file: "src/b.ts", line: 3, summary: "null deref", failure_scenario: "x=null" };
    const post: AiReviewThreadPoster = async req =>
      req.path === "src/a.ts" ? { ok: false, status: 403, message: "Resource not accessible" } : PENDING;
    const clear = async () => ({ cleared: 0, message: "nothing to delete" });
    const r = await postReviewThreads(reading([finding, second]), post, f => carryKey(f), undefined, undefined, clear);
    expect(r.outcome).toBe("BLOCKED_BY_PENDING_REVIEW");
    expect(aiReviewThreadsExitCode(r)).toBe(1);
  });

  test("fork scope: a fork's read-only token posts no thread, and says the finding is outside the answer rule", async () => {
    const post: AiReviewThreadPoster = async () => ({ ok: false, status: 403, message: "Resource not accessible" });
    const result = await postReviewThreads(reading([finding]), post, undefined, true);
    expect(result.outcome).toBe("DEGRADED_NO_WRITE");
    expect(aiReviewThreadsExitCode(result)).toBe(0);
    expect(result.detail.join("\n")).toContain("not held to an answer");
  });
});

// The last gate on the box (ADR-045 decision 9): the code above refuses the round in every
// placement that holds a finding to nothing, but the generated workflows run the PUBLISHED
// rungate their pin names. Until a published release carried #3738 the pin ran code that still
// exited 0 on both residuals. 0.8.56-rc.1 was the first tree with #3738 (`git tag --contains
// d85348ca`); 0.8.57 is on npm `latest`, and both workflows that decide the answer read it.
describe("CRC-B8: every finding is answered", () => {
  const FIRST_RELEASE_WITH_3738 = "0.8.56";
  const pinLacksRefusal = (pin: string): boolean => {
    const cmp = compareVersions(pin, FIRST_RELEASE_WITH_3738) ?? -1;
    return pin.includes("-") ? cmp <= 0 : cmp < 0;
  };
  const pinsOf =(workflow: string): string[] => {
    const text = readFileSync(join(import.meta.dir, "..", ".github", "workflows", workflow), "utf8");
    return [...text.matchAll(/bunx rungate@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/g)].map(m => m[1]);
  };

  test("CRC-B8: the workflows that post and hold the threads pin a published release that carries the refusal", () => {
    const readings: Record<string, string[]> = {};
    for (const workflow of ["ai-review.yml", "ai-review-answered.yml"]) readings[workflow] = pinsOf(workflow);
    // Observed running: a workflow that lost its pin reads no pins, and an empty list would pass below.
    for (const pins of Object.values(readings)) expect(pins.length).toBeGreaterThan(0);
    // A pin below the first release with #3738 runs code that exits 0 on both residuals.
    const below = Object.entries(readings).flatMap(([workflow, pins]) =>
      pins.filter(pinLacksRefusal).map(pin => `${workflow} pins ${pin}`),
    );
    expect(below).toEqual([]);
  });

  // `compareVersions` reads only x.y.z, so a bare "base >= 0.8.56" would accept 0.8.56-rc.0, which
  // does not carry #3738 (`git tag --contains d85348ca` starts at v0.8.56-rc.1). A candidate must be
  // ABOVE 0.8.56; a final may equal it.
  test("CRC-B8: the pin rule holds its boundary rows", () => {
    const rows: Array<[string, boolean]> = [
      ["0.8.55", true],
      ["0.8.56-rc.0", true],
      ["0.8.56", false],
      ["0.8.57", false],
      ["0.8.58-rc.0", false],
    ];
    for (const [pin, lacks] of rows) expect([pin, pinLacksRefusal(pin)]).toEqual([pin, lacks]);
  });
});
