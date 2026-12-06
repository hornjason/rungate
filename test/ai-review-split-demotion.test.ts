import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

import { splitDemotionFromThreads, quotesFileLine, splitTargets } from "../lib/ai-review-split";
import { carryKey } from "../lib/ai-review-rounds";
import {
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_VERDICT_KEY,
  readAiReviewFindings,
  threadBody,
} from "../lib/scaffold/ai-review-findings";

/**
 * #3891 (CRC-N4, part 3 of #3887): a blocking finding whose thread holds a
 * pipeline-account `split to #N` reply, with #N open and quoting the finding's
 * file:line, is reported and does not block. Every other shape keeps blocking.
 */

const ACCOUNT = "rungate-bot";
const FILE = "lib/touched.ts";
const LINE = 12;
const BLOCKING_SEVERITY = Object.keys(AI_REVIEW_SEVERITIES).filter(s => AI_REVIEW_SEVERITIES[s])[0];

function finding(over: Record<string, unknown> = {}): Record<string, unknown> {
  const f = AI_REVIEW_FINDING_FIELDS;
  return {
    [f.severity]: BLOCKING_SEVERITY,
    [f.file]: FILE,
    [f.line]: LINE,
    [f.summary]: "the cut list is not paginated",
    [f.failureScenario]: "a repository with 200 items loses the last hundred",
    ...over,
  };
}

function payload(): string {
  return JSON.stringify({
    [AI_REVIEW_VERDICT_KEY]: "BLOCK",
    [AI_REVIEW_FINDINGS_KEY]: [finding()],
  });
}

const noLineText = () => undefined;

interface ThreadOpts {
  login?: string | null;
  reply?: string;
  issue?: { state?: string; body?: string; pullRequest?: boolean } | null;
  issueNumber?: number;
  key?: string | null;
}

/** The carry step's thread list, shaped as its jq writes it. */
function threadsText(o: ThreadOpts = {}): string {
  const key = o.key === undefined ? carryKey(finding(), undefined) : o.key;
  const n = o.issueNumber ?? 3876;
  const issue = o.issue === undefined ? { state: "open", body: `Cut-list pagination, ${FILE}:${LINE}.` } : o.issue;
  return JSON.stringify([
    {
      id: "T1",
      isResolved: false,
      body: threadBody(finding(), key),
      replies: [{ body: o.reply ?? `split to #${n}`, bot: false, login: o.login === undefined ? ACCOUNT : o.login }],
      issues: issue === null ? {} : { [String(n)]: issue },
    },
  ]);
}

function read(text: string | null, account: string | null = ACCOUNT) {
  return readAiReviewFindings(
    payload(),
    undefined,
    null,
    null,
    undefined,
    null,
    splitDemotionFromThreads(text, account, noLineText),
  );
}

describe("#3891: a finding split to an open issue stops blocking and is still reported", () => {
  test("control: with no gate plumbed the finding blocks", () => {
    const r = readAiReviewFindings(payload());
    expect(r.outcome).toBe("BLOCKED");
    expect(r.blockingReported).toHaveLength(1);
  });

  test("a pipeline reply `split to #N`, #N open and quoting file:line: CLEAN, finding still reported", () => {
    const r = read(threadsText());
    expect(r.outcome).toBe("CLEAN");
    expect(r.blocked).toBe(false);
    expect(r.blockingReported).toEqual([]);
    expect(r.reported, "the finding was dropped, not demoted (CRC-N4 needs the re-report)").toHaveLength(1);
    expect(r.detail.join("\n")).toContain("held by an open issue");
  });

  test("the same issue closed: the finding blocks again", () => {
    const r = read(threadsText({ issue: { state: "closed", body: `${FILE}:${LINE}` } }));
    expect(r.outcome).toBe("BLOCKED");
    expect(r.blockingReported).toHaveLength(1);
  });

  test("the same reply by another login changes nothing", () => {
    expect(read(threadsText({ login: "someone-else" })).outcome).toBe("BLOCKED");
    expect(read(threadsText({ login: null })).outcome).toBe("BLOCKED");
  });

  test("the login compares case-insensitively", () => {
    expect(read(threadsText({ login: "RunGate-Bot" })).outcome).toBe("CLEAN");
  });

  test("an issue that does not quote file:line does not hold the finding", () => {
    expect(read(threadsText({ issue: { state: "open", body: "something else entirely" } })).outcome).toBe("BLOCKED");
    // `:12` is not `:123`.
    expect(read(threadsText({ issue: { state: "open", body: `${FILE}:123` } })).outcome).toBe("BLOCKED");
  });

  test("a pull request, an unfetched issue or an issue with no body does not hold the finding", () => {
    expect(read(threadsText({ issue: { state: "open", body: `${FILE}:${LINE}`, pullRequest: true } })).outcome).toBe("BLOCKED");
    expect(read(threadsText({ issue: null })).outcome).toBe("BLOCKED");
    expect(read(threadsText({ issue: { state: "open" } })).outcome).toBe("BLOCKED");
  });

  test("a reply that names a different issue than the one fetched does not hold the finding", () => {
    const text = JSON.parse(threadsText());
    text[0].replies[0].body = "split to #9999";
    expect(read(JSON.stringify(text)).outcome).toBe("BLOCKED");
  });

  test("no account configured, no thread list, a corrupt one, or another finding's thread: blocks", () => {
    expect(read(threadsText(), null).outcome).toBe("BLOCKED");
    expect(read(null).outcome).toBe("BLOCKED");
    expect(read("not json").outcome).toBe("BLOCKED");
    expect(read(threadsText({ key: carryKey(finding({ summary: "a different finding" }), undefined) })).outcome).toBe("BLOCKED");
  });

  test("a gate that throws decides nothing: the finding blocks", () => {
    const r = readAiReviewFindings(payload(), undefined, null, null, undefined, null, () => {
      throw new Error("boom");
    });
    expect(r.outcome).toBe("BLOCKED");
  });

  test("proof it can fail: a gate that always demotes clears the rows above that must block", () => {
    const always = () => ({ demote: true, reason: "mutant" });
    const r = readAiReviewFindings(payload(), undefined, null, null, undefined, null, always);
    expect(r.outcome, "the harness does not honour a demotion").toBe("CLEAN");
    // ...so the BLOCKED rows above witness the gate's refusal, not the reader's.
    expect(read(threadsText({ login: "someone-else" })).outcome).toBe("BLOCKED");
  });
});

describe("#3891: helpers", () => {
  test("quotesFileLine reads the line standing alone", () => {
    expect(quotesFileLine("see lib/a.ts:12.", "lib/a.ts", 12)).toBe(true);
    expect(quotesFileLine("lib/a.ts:123 then lib/a.ts:12", "lib/a.ts", 12)).toBe(true);
    expect(quotesFileLine("lib/a.ts:123", "lib/a.ts", 12)).toBe(false);
  });

  test("splitTargets reads every `split to #N`", () => {
    expect(splitTargets("Split to #4 and split to #5")).toEqual(["4", "5"]);
    expect(splitTargets(undefined)).toEqual([]);
  });
});

describe("#3891: the carry step in the generated workflow", () => {
  const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ai-review.yml"), "utf8");

  test("keeps each reply's login and fetches the issues a reply names", () => {
    expect(yml).toContain("login:(.author.login // null)");
    expect(yml).toContain("threads_split_issues()");
    expect(yml).toContain("threads_acc=$(threads_split_issues");
  });
});
