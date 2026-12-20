import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { productionSuppression } from "../lib/ai-review-suppression";
import {
  SAME_FINDING_BALLOT_DIR_VAR,
  SAME_FINDING_GROUP_SIZE,
  findingFromThreadKey,
  findingId,
  listSameFindingPairs,
  quotesFileLine,
  sameFindingQueries,
  sameFindingVerifierFromBallots,
  splitDemotionFromThreads,
  splitTargets,
} from "../lib/ai-review-split";
import { VERIFIER_GROUP_SIZE } from "../lib/finding-jury";
import { carryKey } from "../lib/ai-review-rounds";
import { parseArgs, replyBody } from "../scripts/ai-review-reply";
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

function payload(f: Record<string, unknown> = finding()): string {
  return JSON.stringify({
    [AI_REVIEW_VERDICT_KEY]: "BLOCK",
    [AI_REVIEW_FINDINGS_KEY]: [f],
  });
}

const noLineText = () => undefined;

interface ThreadOpts {
  login?: string | null;
  reply?: string;
  issue?: { state?: string; body?: string; author?: string; pullRequest?: boolean } | null;
  issueNumber?: number;
  key?: string | null;
}

/** The carry step's thread list, shaped as its jq writes it. */
function threadsText(o: ThreadOpts = {}): string {
  const key = o.key === undefined ? carryKey(finding(), undefined) : o.key;
  const n = o.issueNumber ?? 3876;
  const issue = o.issue === undefined ? { state: "open", author: ACCOUNT, body: `Cut-list pagination, ${FILE}:${LINE}.` } : o.issue;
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

function read(
  text: string | null,
  account: string | null = ACCOUNT,
  lineText: (f: never) => string | undefined = noLineText,
  raised: Record<string, unknown> = finding(),
) {
  return readAiReviewFindings(
    payload(raised),
    undefined,
    null,
    null,
    undefined,
    null,
    splitDemotionFromThreads(text, account, lineText),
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

  test("#3963: a carried finding's reason names the thread whose reply holds it", () => {
    const r = read(threadsText({ issue: { state: "open", author: ACCOUNT, body: `${FILE}:${LINE}` } }));
    expect(r.detail.join("\n")).toContain("thread T1");
  });

  test("the same issue closed: the finding blocks again", () => {
    const r = read(threadsText({ issue: { state: "closed", author: ACCOUNT, body: `${FILE}:${LINE}` } }));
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
    expect(read(threadsText({ issue: { state: "open", author: ACCOUNT, body: "something else entirely" } })).outcome).toBe("BLOCKED");
    // `:12` is not `:123`.
    expect(read(threadsText({ issue: { state: "open", author: ACCOUNT, body: `${FILE}:123` } })).outcome).toBe("BLOCKED");
  });

  test("a pull request, an unfetched issue or an issue with no body does not hold the finding", () => {
    expect(read(threadsText({ issue: { state: "open", author: ACCOUNT, body: `${FILE}:${LINE}`, pullRequest: true } })).outcome).toBe("BLOCKED");
    expect(read(threadsText({ issue: null })).outcome).toBe("BLOCKED");
    expect(read(threadsText({ issue: { state: "open", author: ACCOUNT } })).outcome).toBe("BLOCKED");
  });

  test("an issue opened by anyone but the pipeline account does not hold the finding", () => {
    expect(read(threadsText({ issue: { state: "open", author: "pr-author", body: `${FILE}:${LINE}` } })).outcome).toBe("BLOCKED");
    expect(read(threadsText({ issue: { state: "open", body: `${FILE}:${LINE}` } })).outcome).toBe("BLOCKED");
  });

  test("#4062 (cross-round clause split out): a different finding at the same file and line text is NOT held by an earlier finding's split", () => {
    const text = "const page = list.slice(0, 100);";
    const lineText = () => text;
    const posted = carryKey(finding({ summary: "the cut list silently truncates at 100" }), text);
    // Same anchor, different wording: it may be another defect, so it keeps blocking.
    expect(read(threadsText({ key: posted }), ACCOUNT, lineText).outcome).toBe("BLOCKED");
    // The verbatim key holds as before.
    const own = carryKey(finding(), text);
    expect(read(threadsText({ key: own }), ACCOUNT, lineText).outcome).toBe("CLEAN");
  });

  test("a thread shared by two findings holds neither: the reply cannot be shown to name one", () => {
    const other = finding({ summary: "a second defect on the same line" });
    const parsed = JSON.parse(threadsText());
    parsed[0].body = threadBody(finding(), carryKey(finding(), undefined)) + "\n" + threadBody(other, carryKey(other, undefined));
    expect(read(JSON.stringify(parsed)).outcome).toBe("BLOCKED");
  });

  // #4340 (CRC-N4): a kept-blocking finding whose thread carries a split reply says why.
  test("#4340: a shared thread with a split reply prints the gate's reason for the finding it keeps blocking", () => {
    const other = finding({ summary: "a second defect on the same line" });
    const parsed = JSON.parse(threadsText());
    parsed[0].body = threadBody(finding(), carryKey(finding(), undefined)) + "\n" + threadBody(other, carryKey(other, undefined));
    const r = read(JSON.stringify(parsed));
    expect(r.outcome).toBe("BLOCKED");
    expect(r.detail.join("\n")).toContain("finding 0 (digest UNMEASURED) was not split: no thread carries this finding's key alone");
  });

  test("#4340: a split reply on an own thread whose issue does not quote the line prints that reason", () => {
    const r = read(threadsText({ issue: { state: "open", author: ACCOUNT, body: "no line here" } }));
    expect(r.outcome).toBe("BLOCKED");
    expect(r.detail.join("\n")).toContain(
      "finding 0 (digest UNMEASURED) was not split: no pipeline-account `split to #N` reply names an open issue that quotes this file:line",
    );
  });

  describe("#4437: the own-thread refusal also names the shared threads that kept the key blocking", () => {
    const OWN_MISS = "no pipeline-account `split to #N` reply names an open issue that quotes this file:line";
    const other = finding({ summary: "a second defect on the same line" });
    const LT = "const page = list.slice(0, 100);";
    const ownKey = carryKey(finding(), LT) as string;
    const otherKey = carryKey(other, LT) as string;
    const quoting = { state: "open", author: ACCOUNT, body: `${FILE}:${LINE}` };
    const missing = { state: "open", author: ACCOUNT, body: "no line here" };
    const T1 = {
      id: "T1",
      isResolved: false,
      body: threadBody(finding(), ownKey),
      replies: [{ body: "split to #3876", bot: false, login: ACCOUNT }],
      issues: { "3876": missing },
    };
    const T2 = {
      id: "T2",
      isResolved: false,
      body: threadBody(finding(), ownKey) + "\n" + threadBody(other, otherKey),
      replies: [{ body: "split to #3877", bot: false, login: ACCOUNT }],
      issues: { "3877": quoting },
    };
    const run = (threads: unknown[], verifier?: (f: unknown, k: string) => boolean) =>
      readAiReviewFindings(
        payload(),
        undefined,
        null,
        null,
        undefined,
        null,
        splitDemotionFromThreads(JSON.stringify(threads), ACCOUNT, () => LT, verifier),
      );

    test("T1 misses and T2 was not confirmed: the reason names T2 and 'did not confirm', and it still blocks", () => {
      const r = run([T1, T2], () => false);
      expect(r.outcome).toBe("BLOCKED");
      const text = r.detail.join("\n");
      expect(text).toContain(`${OWN_MISS}; on a shared thread this key stays blocking: thread T2: the same-finding check did not confirm`);
      expect(text).not.toContain("thread T1:");
    });

    test("with no verifier the reason names the shared thread too, and it still blocks", () => {
      const r = run([T1, T2]);
      expect(r.outcome).toBe("BLOCKED");
      { const t = r.detail.join("\n"); expect(t).toContain(`${OWN_MISS}; on a shared thread this key stays blocking: `); expect(t).toContain("thread T2 holds 2 key(s)"); expect(t).not.toContain("thread T1"); }
    });

    test("T1 alone, with a verifier or with none, prints today's reason byte for byte, with nothing appended", () => {
      const bare = run([T1]).detail.find(l => l.includes(OWN_MISS)) as string;
      expect(bare.endsWith(OWN_MISS)).toBe(true);
      expect(bare).not.toContain("shared thread");
      const r = run([T1], () => false);
      expect(r.outcome).toBe("BLOCKED");
      const line = r.detail.find(l => l.includes(OWN_MISS)) as string;
      expect(line.endsWith(OWN_MISS)).toBe(true);
      expect(line).not.toContain("shared thread");
    });

    test("a confirmed T2 still demotes: only the reason text changed, never the verdict", () => {
      expect(run([T1, T2], () => true).outcome).toBe("CLEAN");
    });
  });

  test("#4340: a blocking finding no split reply names prints no 'was not split' line", () => {
    const noReply = JSON.parse(threadsText());
    noReply[0].replies = [{ body: "a plain remark", bot: false, login: ACCOUNT }];
    expect(read(JSON.stringify(noReply)).detail.join("\n")).not.toContain("was not split");
    const sharedNoReply = JSON.parse(JSON.stringify(noReply));
    const other = finding({ summary: "a second defect on the same line" });
    sharedNoReply[0].body += "\n" + threadBody(other, carryKey(other, undefined));
    expect(read(JSON.stringify(sharedNoReply)).detail.join("\n")).not.toContain("was not split");
    // a split reply by another login is no split attempt either
    expect(read(threadsText({ login: "someone-else" })).detail.join("\n")).not.toContain("was not split");
    expect(read(null).detail.join("\n")).not.toContain("was not split");
  });

  test("#4340: a split reply on ANOTHER finding's thread prints no line for this finding", () => {
    const other = finding({ summary: "a different defect elsewhere" });
    const parsed = JSON.parse(threadsText());
    parsed[0].body = threadBody(other, carryKey(other, undefined));
    const r = read(JSON.stringify(parsed));
    expect(r.outcome).toBe("BLOCKED");
    expect(r.detail.join("\n")).not.toContain("was not split");
  });

  test("#4340: a demoted finding prints as before, with no 'was not split' line", () => {
    const d = read(threadsText()).detail.join("\n");
    expect(d).toContain("held by an open issue");
    expect(d).not.toContain("was not split");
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

describe("#3971: a `carries` id is stamped but selects no thread (critical findings; #5001 narrows this for others)", () => {
  // Round 3 ruling: an id the reviewer asserts is not a verified identity, so no
  // finding is demoted on it. Selecting by id moves to the successor issue. #5001 narrows this for a NON-critical
  // repeat within 3 lines of a split thread (see its describe below); these rows use the critical severity, which never holds that way.
  const FIRST = finding();
  const reworded = (over: Record<string, unknown> = {}) =>
    finding({ summary: "pagination is missing from the cut list", ...over });
  const idOfFirst = findingId(carryKey(FIRST, undefined) as string);

  test("the id is derived from a finding's key alone", () => {
    expect(idOfFirst).toMatch(/^[0-9a-f]{12}$/);
    expect(findingId(carryKey(reworded(), undefined) as string)).not.toBe(idOfFirst);
  });

  test("a reworded re-raise copying the first finding's id still blocks", () => {
    expect(read(threadsText(), ACCOUNT, noLineText, reworded({ carries: idOfFirst })).outcome).toBe("BLOCKED");
  });

  test("a different defect at the same place copying the id still blocks", () => {
    const other = finding({ summary: "SQL built by string concatenation", carries: idOfFirst });
    expect(read(threadsText(), ACCOUNT, noLineText, other).outcome).toBe("BLOCKED");
  });

  test("a wrong id does not cost a verbatim re-raise its exact-key match", () => {
    const wrong = findingId(carryKey(finding({ summary: "a different defect" }), undefined) as string);
    expect(read(threadsText(), ACCOUNT, noLineText, finding({ carries: wrong })).outcome).toBe("CLEAN");
  });
});

describe("#3979: a `carries` id selects a split thread only where a verifier confirms the same finding (critical findings; #5001 narrows this for others)", () => {
  const FIRST = finding();
  const idOfFirst = findingId(carryKey(FIRST, undefined) as string);
  const REWORDED = "pagination is missing from the cut list";
  const reworded = (over: Record<string, unknown> = {}) => finding({ summary: REWORDED, ...over });
  const OTHER = "SQL built by string concatenation";
  const other = (over: Record<string, unknown> = {}) => finding({ summary: OTHER, carries: idOfFirst, ...over });

  /** A verifier that knows the two wordings are one defect and the third is not. */
  const knows = (f: unknown, threadKey: string): boolean =>
    threadKey === (carryKey(FIRST, undefined) as string) && (f as { summary?: string }).summary === REWORDED;

  function readWith(
    text: string | null,
    raised: Record<string, unknown>,
    verifier: ((f: unknown, threadKey: string) => boolean) | undefined,
  ) {
    return readAiReviewFindings(
      payload(raised),
      undefined,
      null,
      null,
      undefined,
      null,
      splitDemotionFromThreads(text, ACCOUNT, noLineText, verifier),
    );
  }

  test("the verifier confirms: the reworded re-raise is held by the thread its id names", () => {
    const r = readWith(threadsText(), reworded({ carries: idOfFirst }), knows);
    expect(r.outcome).toBe("CLEAN");
    expect(r.reported, "demoted, not dropped").toHaveLength(1);
    expect(r.detail.join("\n")).toContain(idOfFirst);
  });

  test("the verifier refuses: the same id, the same place, still blocks", () => {
    expect(readWith(threadsText(), reworded({ carries: idOfFirst }), () => false).outcome).toBe("BLOCKED");
  });

  test("a different defect at the same file:line copying the id still blocks", () => {
    expect(readWith(threadsText(), other(), knows).outcome).toBe("BLOCKED");
  });

  test("no verifier supplied: the id alone selects nothing", () => {
    expect(readWith(threadsText(), reworded({ carries: idOfFirst }), undefined).outcome).toBe("BLOCKED");
  });

  test("a verifier that throws decided nothing: the finding keeps blocking", () => {
    const boom = () => {
      throw new Error("verifier unreachable");
    };
    expect(readWith(threadsText(), reworded({ carries: idOfFirst }), boom).outcome).toBe("BLOCKED");
  });

  test("a verifier that answers anything but true confirms nothing", () => {
    const loose = (() => "yes") as unknown as (f: unknown, k: string) => boolean;
    expect(readWith(threadsText(), reworded({ carries: idOfFirst }), loose).outcome).toBe("BLOCKED");
  });

  test("the verifier is asked only about the thread the id names", () => {
    const asked: string[] = [];
    const wrong = findingId(carryKey(finding({ summary: "a different defect" }), undefined) as string);
    readWith(threadsText(), reworded({ carries: wrong }), (_f, k) => (asked.push(k), true));
    expect(asked).toEqual([]);
    readWith(threadsText(), reworded({ carries: idOfFirst }), (_f, k) => (asked.push(k), true));
    expect(asked).toEqual([carryKey(FIRST, undefined) as string]);
  });

  test("an id naming a thread that holds two findings selects nothing", () => {
    const k1 = carryKey(FIRST, undefined) as string;
    const k2 = carryKey(other({ carries: undefined }), undefined) as string;
    const shared = JSON.stringify([
      {
        id: "T1",
        isResolved: false,
        body: threadBody(FIRST, k1) + "\n\n---\n\n" + threadBody(other({ carries: undefined }), k2),
        replies: [{ body: "split to #3876", bot: false, login: ACCOUNT }],
        issues: { "3876": { state: "open", author: ACCOUNT, body: `${FILE}:${LINE}` } },
      },
    ]);
    expect(readWith(shared, reworded({ carries: idOfFirst }), () => true).outcome).toBe("BLOCKED");
    // Positive control: the same fixture holding the first finding alone demotes.
    const alone = JSON.stringify([{ ...JSON.parse(shared)[0], body: threadBody(FIRST, k1) }]);
    expect(readWith(alone, reworded({ carries: idOfFirst }), () => true).outcome).toBe("CLEAN");
  });

  test("the verifier is never handed the reviewer's `carries` claim", () => {
    let seen: unknown = "unset";
    readWith(threadsText(), reworded({ carries: idOfFirst }), f => ((seen = (f as { carries?: unknown }).carries), true));
    expect(seen).toBeUndefined();
  });

  test("a confirmed id still needs every other leg of the split", () => {
    const closed = threadsText({ issue: { state: "closed", author: ACCOUNT, body: `${FILE}:${LINE}` } });
    expect(readWith(closed, reworded({ carries: idOfFirst }), () => true).outcome).toBe("BLOCKED");
    expect(readWith(threadsText({ login: "someone-else" }), reworded({ carries: idOfFirst }), () => true).outcome).toBe("BLOCKED");
    const elsewhere = threadsText({ issue: { state: "open", author: ACCOUNT, body: "nothing quoted" } });
    expect(readWith(elsewhere, reworded({ carries: idOfFirst }), () => true).outcome).toBe("BLOCKED");
  });
});

describe("#3891: helpers", () => {
  test("#4062: quotesFileLine accepts a range a-b with a <= line <= b, and a bare line still stands alone", () => {
    expect(quotesFileLine("f.ts:516-521", "f.ts", 519)).toBe(true);
    expect(quotesFileLine("f.ts:516-521", "f.ts", 516)).toBe(true);
    expect(quotesFileLine("f.ts:516-521", "f.ts", 521)).toBe(true);
    expect(quotesFileLine("f.ts:516-521", "f.ts", 515)).toBe(false);
    expect(quotesFileLine("f.ts:516-521", "f.ts", 522)).toBe(false);
    expect(quotesFileLine("f.ts:5160", "f.ts", 516)).toBe(false);
    expect(quotesFileLine("f.ts:5160-5170", "f.ts", 516)).toBe(false);
    expect(quotesFileLine("xf.ts:516-521", "f.ts", 519)).toBe(false);
    expect(quotesFileLine("f.ts:12", "f.ts", 123)).toBe(false);
    expect(quotesFileLine("f.ts:1-" + "9".repeat(400), "f.ts", 519)).toBe(false);
  });

  test("quotesFileLine reads the line standing alone", () => {
    expect(quotesFileLine("see lib/a.ts:12.", "lib/a.ts", 12)).toBe(true);
    expect(quotesFileLine("lib/a.ts:123 then lib/a.ts:12", "lib/a.ts", 12)).toBe(true);
    expect(quotesFileLine("lib/a.ts:123", "lib/a.ts", 12)).toBe(false);
    // Nor does a longer path ending in the same name.
    expect(quotesFileLine("see other/lib/a.ts:12", "lib/a.ts", 12)).toBe(false);
    expect(quotesFileLine("see `lib/a.ts:12`", "lib/a.ts", 12)).toBe(true);
  });

  test("splitTargets reads every `split to #N`", () => {
    expect(splitTargets("Split to #4 and split to #5")).toEqual(["4", "5"]);
    expect(splitTargets(undefined)).toEqual([]);
  });
});

describe("#3891: the carry step's bash, run with a fake curl", () => {
  const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ai-review.yml"), "utf8");
  const start = yml.indexOf("          threads_split_issues() {");
  const end = yml.indexOf("\n          }\n", start);
  const fn = yml.slice(start, end + "\n          }\n".length);

  function run(responses: Record<string, string | null>, acc: unknown): { code: number | null; out: string } {
    const dir = mkdtempSync(join(tmpdir(), "split-carry-"));
    try {
      const cases = Object.entries(responses)
        .map(([n, body]) =>
          body === null
            ? `  */issues/${n}) exit 22 ;;`
            : `  */issues/${n}) printf '%s' '${body}' ;;`,
        )
        .join("\n");
      const curl = join(dir, "curl");
      writeFileSync(curl, `#!/bin/bash\nfor a in "$@"; do last="$a"; done\ncase "$last" in\n${cases}\n  *) exit 22 ;;\nesac\n`);
      chmodSync(curl, 0o755);
      const script = join(dir, "run.sh");
      writeFileSync(script, `set -e\n${fn}\nthreads_split_issues "$1"\n`);
      const r = Bun.spawnSync(["bash", "-e", script, JSON.stringify(acc)], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, AI_REVIEW_LEDGER_TOKEN: "t", AI_REVIEW_LEDGER_REPO: "o/r" },
      });
      return { code: r.exitCode, out: r.stdout.toString() };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const thread = (body: string) => ({ id: "T", isResolved: false, body: "b", replies: [{ body, bot: false, login: ACCOUNT }] });

  test("the function was found in the generated workflow", () => {
    expect(fn).toContain("threads_split_issues()");
    expect(fn.trimEnd().endsWith("}")).toBe(true);
  });

  test("an issue is attached with state, body, author and pullRequest; a PR is marked", () => {
    const r = run(
      {
        "7": JSON.stringify({ state: "open", body: "lib/a.ts:1", user: { login: ACCOUNT } }),
        "8": JSON.stringify({ state: "open", body: "x", user: { login: ACCOUNT }, pull_request: {} }),
      },
      [thread("split to #7"), thread("split to #8")],
    );
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out[0].issues["7"]).toEqual({ state: "open", body: "lib/a.ts:1", author: ACCOUNT, pullRequest: false });
    expect(out[1].issues["8"].pullRequest).toBe(true);
  });

  test("a failed fetch leaves the issue out and the list as given, exit 0 under bash -e", () => {
    const acc = [thread("split to #9")];
    const r = run({ "9": null }, acc);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual(acc);
  });

  test("a thread naming no issue gets none attached", () => {
    const r = run({ "7": JSON.stringify({ state: "open", body: "", user: { login: ACCOUNT } }) }, [thread("split to #7"), thread("nothing")]);
    const out = JSON.parse(r.out);
    expect(out[1].issues).toEqual({});
  });
});

describe("#3891: the carry step in the generated workflow", () => {
  const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ai-review.yml"), "utf8");

  test("keeps each reply's login and fetches the issues a reply names", () => {
    expect(yml).toContain("login:(.author.login // null)");
    expect(yml).toContain("threads_split_issues()");
    expect(yml).toContain('threads_split=$(threads_split_issues "${threads_acc}")');
  });
});

describe("#4089: a shared thread or an earlier round's thread holds a finding only beside a same-finding check", () => {
  const CLASS = "unpaginated-list";
  const LINE_TEXT = "const page = list.slice(0, 100);";
  const lineText = () => LINE_TEXT;
  const F = AI_REVIEW_FINDING_FIELDS;
  const classed = (over: Record<string, unknown> = {}) => finding({ [F.defectClass]: CLASS, ...over });
  const EARLIER = classed({ summary: "the cut list silently truncates at 100" });
  const RERAISED = classed({ summary: "pagination is missing from the cut list" });
  const earlierKey = carryKey(EARLIER, LINE_TEXT) as string;
  const issues = { "3876": { state: "open", author: ACCOUNT, body: `${FILE}:${LINE}` } };

  function thread(bodies: Array<[Record<string, unknown>, string]>): string {
    return JSON.stringify([
      {
        id: "T1",
        isResolved: false,
        body: bodies.map(([f, k]) => threadBody(f, k)).join("\n\n---\n\n"),
        replies: [{ body: "split to #3876", bot: false, login: ACCOUNT }],
        issues,
      },
    ]);
  }
  const earlierRound = () => thread([[EARLIER, earlierKey]]);
  const sharedWithMine = () => {
    const second = classed({ summary: "a second defect on the same line", [F.defectClass]: "other-class" });
    return thread([
      [second, carryKey(second, LINE_TEXT) as string],
      [RERAISED, carryKey(RERAISED, LINE_TEXT) as string],
    ]);
  };

  function readWith(text: string, raised: Record<string, unknown>, verifier?: (f: unknown, k: string) => boolean) {
    return readAiReviewFindings(
      payload(raised),
      undefined,
      null,
      null,
      undefined,
      null,
      splitDemotionFromThreads(text, ACCOUNT, lineText, verifier),
    );
  }

  test("earlier round, verifier confirms: the reworded re-raise is demoted, still reported", () => {
    const r = readWith(earlierRound(), RERAISED, () => true);
    expect(r.outcome).toBe("CLEAN");
    expect(r.reported).toHaveLength(1);
    expect(r.detail.join("\n")).toContain("same-finding check");
  });

  test("earlier round, verifier denies / throws / answers non-true / absent: blocks", () => {
    expect(readWith(earlierRound(), RERAISED, () => false).outcome).toBe("BLOCKED");
    expect(readWith(earlierRound(), RERAISED, () => { throw new Error("down"); }).outcome).toBe("BLOCKED");
    expect(readWith(earlierRound(), RERAISED, (() => "yes") as never).outcome).toBe("BLOCKED");
    expect(readWith(earlierRound(), RERAISED, undefined).outcome).toBe("BLOCKED");
  });

  // #4356 (CRC claim 4): a shared thread whose keys all sit at one file and line text IS put to the
  // verifier, key by key; the #4089 ruling left it out and said the case would go to #4106's verifier.
  describe("#4356: a split reply on a thread shared by rewordings of one finding", () => {
    const R1 = RERAISED;
    const R2 = classed({ summary: "the cut list has no pagination at all" });
    const R3 = classed({ summary: "list is silently truncated at one hundred items" });
    const R4 = classed({ summary: "items past the first hundred are dropped" }); // raised now, on no thread key
    const keyOf = (f: Record<string, unknown>) => carryKey(f, LINE_TEXT) as string;
    const three = () =>
      thread([
        [R1, keyOf(R1)],
        [R2, keyOf(R2)],
        [R3, keyOf(R3)],
      ]);
    const summaryOf = (f: unknown) => (f as Record<string, unknown>)[F.summary];

    test("every key confirmed: each of the three rewordings is demoted and still reported", () => {
      for (const raised of [R1, R2, R3]) {
        const r = readWith(three(), raised, () => true);
        expect(r.outcome).toBe("CLEAN");
        expect(r.reported).toHaveLength(1);
        expect(r.detail.join("\n")).toContain("same-finding check");
      }
    });

    test("a wording raised now that no thread key holds is demoted when confirmed against a held key", () => {
      expect(readWith(three(), R4, () => true).outcome).toBe("CLEAN");
    });

    test("one key the verifier does not confirm keeps blocking, and its reason says it was not confirmed", () => {
      // symmetric by pair, as a ballot is: R3 is the same finding only as itself
      const verifier = (f: unknown, k: string) => (summaryOf(f) === summaryOf(R3)) === (k === keyOf(R3));
      // A reply cannot say which key it split, so a thread holding a different
      // defect (R3) beside two rewordings (R1, R2) demotes none of them: R1 is
      // not confirmed against R3 (round 1 review, #4359).
      for (const raised of [R1, R2, R3]) {
        const r = readWith(three(), raised, verifier);
        expect(r.outcome).toBe("BLOCKED");
        expect(r.detail.join("\n")).toContain("was not split");
        expect(r.detail.join("\n")).toContain("not confirmed");
      }
    });

    test("a denied pair AMONG the other keys keeps every key blocking, R1 included (#4356 round 3)", () => {
      // R1~R2 and R1~R3 confirmed, R2~R3 denied in both directions: R1 alone would clear if only its own pairs were read.
      const denied = (f: unknown, k: string) => {
        const s = summaryOf(f);
        return !((s === summaryOf(R2) && k === keyOf(R3)) || (s === summaryOf(R3) && k === keyOf(R2)));
      };
      for (const raised of [R1, R2, R3]) expect(readWith(three(), raised, denied).outcome).toBe("BLOCKED");
      // one direction only (R3 asked about R2 says false, R2 asked about R3 says true) is a denied pair too, for the keys whose pair among the others it is (R2 itself is judged on its own ballots)
      const oneWay = (f: unknown, k: string) => !(summaryOf(f) === summaryOf(R3) && k === keyOf(R2));
      for (const raised of [R1, R3]) expect(readWith(three(), raised, oneWay).outcome).toBe("BLOCKED");
      // the same verifier with the pair confirmed demotes, so the denied pair is what held it
      expect(readWith(three(), R1, () => true).outcome).toBe("CLEAN");
    });

    test("the reverse ballot for a held key: R2's finding asked about R1's key denies, and R1 stays blocking (#4356 round 4)", () => {
      // forward (R1 asked about R2's key) and every pair among R2, R3 answer true; only R2 put against R1's key says false
      const reverseDenied = (f: unknown, k: string) => !(summaryOf(f) === summaryOf(R2) && k === keyOf(R1));
      expect(readWith(three(), R1, reverseDenied).outcome).toBe("BLOCKED");
      // the same verifier with that ballot confirmed demotes, so the reverse ballot is what held it
      expect(readWith(three(), R1, () => true).outcome).toBe("CLEAN");
    });

    test("no verifier: every key blocks, and the reason says there was none", () => {
      for (const raised of [R1, R2, R3]) {
        const r = readWith(three(), raised, undefined);
        expect(r.outcome).toBe("BLOCKED");
        expect(r.detail.join("\n")).toContain("no same-finding verifier");
      }
    });

    test("a verifier that throws or answers anything but true confirms nothing", () => {
      expect(readWith(three(), R1, () => { throw new Error("down"); }).outcome).toBe("BLOCKED");
      expect(readWith(three(), R1, (() => "yes") as never).outcome).toBe("BLOCKED");
      expect(readWith(three(), R1, () => false).outcome).toBe("BLOCKED");
    });

    test("keys at two different line texts: the thread is never put to the verifier", () => {
      const asked: string[] = [];
      const split = thread([
        [R1, keyOf(R1)],
        [R2, carryKey(R2, "return other();") as string],
      ]);
      for (const raised of [R1, R2]) {
        expect(readWith(split, raised, (_f, k) => (asked.push(k), true)).outcome).toBe("BLOCKED");
      }
      expect(asked).toEqual([]);
    });

    test("the verifier is asked about the other keys on the thread, never the finding's own", () => {
      const asked: string[] = [];
      readWith(three(), R2, (_f, k) => (asked.push(k), false));
      expect(asked.sort()).toEqual([keyOf(R1), keyOf(R3)].sort());
    });

    test("sameFindingQueries asks exactly the keys the gate asks on a shared thread", () => {
      for (const raised of [R1, R2, R4]) {
        // an all-true verifier lets the gate reach its pair checks, so it asks everything it can ask
        const asked = new Set<string>();
        splitDemotionFromThreads(three(), ACCOUNT, lineText, (f, k) => (asked.add(`${summaryOf(f)}|${k}`), true))(raised);
        const queries = sameFindingQueries(three(), ACCOUNT, [raised], lineText);
        expect(new Set(queries.map(q => `${q.summary}|${q.threadKey}`))).toEqual(asked);
        expect(queries.length).toBeGreaterThan(0);
      }
    });

    test("the demotion still needs the reply to name an open issue that quotes the line", () => {
      const noQuote = JSON.parse(three());
      noQuote[0].issues = { "3876": { state: "open", author: ACCOUNT, body: "no line here" } };
      expect(readWith(JSON.stringify(noQuote), R1, () => true).outcome).toBe("BLOCKED");
    });
  });

  test("shared thread, verifier denies / throws / absent: blocks", () => {
    expect(readWith(sharedWithMine(), RERAISED, () => false).outcome).toBe("BLOCKED");
    expect(readWith(sharedWithMine(), RERAISED, () => { throw new Error("down"); }).outcome).toBe("BLOCKED");
    expect(readWith(sharedWithMine(), RERAISED, undefined).outcome).toBe("BLOCKED");
  });

  test("a thread at another line text is never put to the verifier", () => {
    const asked: string[] = [];
    const elsewhere = thread([[EARLIER, carryKey(EARLIER, "return other();") as string]]);
    expect(readWith(elsewhere, RERAISED, (_f, k) => (asked.push(k), true)).outcome).toBe("BLOCKED");
    expect(asked).toEqual([]);
  });

  test("the verifier is handed the finding without a `carries` claim", () => {
    let seen: Record<string, unknown> | undefined;
    readWith(earlierRound(), { ...RERAISED, carries: "0123456789ab" }, f => ((seen = f as Record<string, unknown>), false));
    expect(seen).toBeDefined();
    expect("carries" in (seen as object)).toBe(false);
  });
});

describe("#4106: the production same-finding verifier reads a unanimous ballot, and fails closed", () => {
  const CLASS = "unpaginated-list";
  const LINE_TEXT = "const page = list.slice(0, 100);";
  const lineText = () => LINE_TEXT;
  const F = AI_REVIEW_FINDING_FIELDS;
  const classed = (over: Record<string, unknown> = {}) => finding({ [F.defectClass]: CLASS, ...over });
  const A = classed({ summary: "the cut list silently truncates at 100" });
  const A_REWORDED = classed({ summary: "pagination is missing from the cut list" });
  const B_OTHER = classed({ summary: "the slice index is off by one at the cut" });
  const heldKey = carryKey(A, LINE_TEXT) as string;
  const issues = { "3876": { state: "open", author: ACCOUNT, body: `${FILE}:${LINE}` } };
  const threads = JSON.stringify([
    {
      id: "T1",
      isResolved: false,
      body: threadBody(A, heldKey),
      replies: [{ body: "split to #3876", bot: false, login: ACCOUNT }],
      issues,
    },
  ]);

  const dirs: string[] = [];
  function ballotDir(votes: Array<Record<string, unknown> | string | null>): string {
    const dir = mkdtempSync(join(tmpdir(), "same-finding-ballot-"));
    dirs.push(dir);
    votes.forEach((v, i) => {
      if (v === null) return;
      writeFileSync(join(dir, `verifier-${i + 1}.json`), typeof v === "string" ? v : JSON.stringify(v));
    });
    return dir;
  }
  const pair = (finding_: Record<string, unknown>, same: unknown) => ({
    file: finding_[F.file],
    summary: finding_[F.summary],
    threadKey: heldKey,
    same,
  });
  const vote = (finding_: Record<string, unknown>, same: unknown) => ({ pairs: [pair(finding_, same)] });
  const ALL_SAME = (f: Record<string, unknown>) => [vote(f, true), vote(f, true), vote(f, true)];

  function outcome(dir: string | undefined, raised: Record<string, unknown>) {
    return readAiReviewFindings(
      payload(raised),
      undefined,
      null,
      null,
      undefined,
      null,
      splitDemotionFromThreads(threads, ACCOUNT, lineText, sameFindingVerifierFromBallots(dir)),
    );
  }

  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test("the group is as large as the verifier group the jury counts", () => {
    expect(SAME_FINDING_GROUP_SIZE).toBe(VERIFIER_GROUP_SIZE);
  });

  test("A is split; a reworded A, voted the same finding by all three, is demoted and still reported", () => {
    const r = outcome(ballotDir(ALL_SAME(A_REWORDED)), A_REWORDED);
    expect(r.outcome).toBe("CLEAN");
    expect(r.reported).toHaveLength(1);
    expect(r.detail.join("\n")).toContain("same-finding check");
  });

  test("a different defect B at the same line and class, voted not the same, still blocks", () => {
    const dir = ballotDir([vote(B_OTHER, false), vote(B_OTHER, false), vote(B_OTHER, false)]);
    expect(outcome(dir, B_OTHER).outcome).toBe("BLOCKED");
  });

  test("B is not rescued by the ballot written for the reworded A (the pair is the identity)", () => {
    expect(outcome(ballotDir(ALL_SAME(A_REWORDED)), B_OTHER).outcome).toBe("BLOCKED");
  });

  test("every shape short of three agreeing ballots blocks", () => {
    const cases: Record<string, string | undefined> = {
      "no directory": undefined,
      "empty string": "",
      "a directory that does not exist": join(tmpdir(), "same-finding-ballot-absent-4106"),
      "two of three agree": ballotDir([vote(A_REWORDED, true), vote(A_REWORDED, true), vote(A_REWORDED, false)]),
      "only two ballot files": ballotDir([vote(A_REWORDED, true), vote(A_REWORDED, true)]),
      "a fourth file": ballotDir([...ALL_SAME(A_REWORDED), vote(A_REWORDED, true)]),
      "one file is not JSON": ballotDir([vote(A_REWORDED, true), vote(A_REWORDED, true), "{not json"]),
      "one ballot names no pair for this finding": ballotDir([vote(A_REWORDED, true), vote(A_REWORDED, true), vote(B_OTHER, true)]),
      "`same` is the string true": ballotDir([vote(A_REWORDED, "true"), vote(A_REWORDED, true), vote(A_REWORDED, true)]),
      "a ballot with no pairs list": ballotDir([vote(A_REWORDED, true), vote(A_REWORDED, true), { votes: [] }]),
      "a pair twice, once dissenting": ballotDir([
        vote(A_REWORDED, true),
        vote(A_REWORDED, true),
        { pairs: [pair(A_REWORDED, true), pair(A_REWORDED, false)] },
      ]),
    };
    for (const [name, dir] of Object.entries(cases)) {
      expect({ name, outcome: outcome(dir, A_REWORDED).outcome }).toEqual({ name, outcome: "BLOCKED" });
    }
  });

  test("a ballot is about one thread key: the same finding put against another key is false", () => {
    const verifier = sameFindingVerifierFromBallots(ballotDir(ALL_SAME(A_REWORDED)));
    expect(verifier?.(A_REWORDED, heldKey)).toBe(true);
    expect(verifier?.(A_REWORDED, "some other key")).toBe(false);
  });

  test("the gate puts the verifier only the held thread's key, never the finding's own", () => {
    const asked: string[] = [];
    readAiReviewFindings(
      payload(A_REWORDED),
      undefined,
      null,
      null,
      undefined,
      null,
      splitDemotionFromThreads(threads, ACCOUNT, lineText, (_f, k) => (asked.push(k), false)),
    );
    expect(asked).toEqual([heldKey]);
    expect(asked).not.toContain(carryKey(A_REWORDED, LINE_TEXT) as string);
  });

  // #4196: the reader counts every `.json` entry whatever its case.
  test("a directory holding verifier-1.json, verifier-2.json and verifier-3.JSON reads three ballots", () => {
    const dir = ballotDir(ALL_SAME(A_REWORDED));
    renameSync(join(dir, "verifier-3.json"), join(dir, "verifier-3.JSON"));
    expect(sameFindingVerifierFromBallots(dir)?.(A_REWORDED, heldKey)).toBe(true);
  });

  test("a fourth verifier-4.JSON is counted, so a group of four is not read as three", () => {
    const dir = ballotDir(ALL_SAME(A_REWORDED));
    writeFileSync(join(dir, "verifier-4.JSON"), JSON.stringify(vote(A_REWORDED, true)));
    expect(sameFindingVerifierFromBallots(dir)?.(A_REWORDED, heldKey)).toBe(false);
  });

  // #4196: the questions the verifier group is asked are the ones the gate would put to a verifier.
  test("sameFindingQueries asks exactly the thread key the gate asks, for the reworded A and for B", () => {
    for (const raised of [A_REWORDED, B_OTHER]) {
      const asked: string[] = [];
      splitDemotionFromThreads(threads, ACCOUNT, lineText, (_f, k) => (asked.push(k), false))(raised);
      const queries = sameFindingQueries(threads, ACCOUNT, [raised], lineText);
      expect(queries.map(q => q.threadKey)).toEqual(asked as string[]);
      expect(queries).toEqual([
        { file: raised[F.file] as string, summary: raised[F.summary] as string, threadKey: heldKey, heldSummary: A[F.summary] as string },
      ]);
    }
  });

  test("sameFindingQueries asks nothing without a pipeline account, an open split reply, or a readable list", () => {
    expect(sameFindingQueries(threads, null, [A_REWORDED], lineText)).toEqual([]);
    expect(sameFindingQueries(null, ACCOUNT, [A_REWORDED], lineText)).toEqual([]);
    const unsplit = threads.replace("split to #3876", "will look");
    expect(sameFindingQueries(unsplit, ACCOUNT, [A_REWORDED], lineText)).toEqual([]);
    expect(sameFindingQueries(threads, ACCOUNT, [A], lineText)).toEqual([]); // its own key is never asked
  });

  test("the pair listing prints every pair each ballot voted on, case-blind, and names an unreadable one", () => {
    const dir = ballotDir([vote(A_REWORDED, true), vote(A_REWORDED, false), "{not json"]);
    renameSync(join(dir, "verifier-2.json"), join(dir, "verifier-2.JSON"));
    const { votes, unreadable } = listSameFindingPairs(dir);
    expect(votes.map(v => [v.ballot, v.same])).toEqual([
      ["verifier-1.json", true],
      ["verifier-2.JSON", false],
    ]);
    expect(votes[0]).toMatchObject({ file: FILE, summary: A_REWORDED[F.summary], threadKey: heldKey });
    expect(unreadable).toEqual(["verifier-3.json"]);
  });
});

describe("#4106: productionSuppression passes the verifier only where a ballot directory is named", () => {
  const F = AI_REVIEW_FINDING_FIELDS;
  const LINE_TEXT = "const page = list.slice(0, 100);";
  const A = finding({ [F.defectClass]: "unpaginated-list", summary: "the cut list silently truncates at 100" });
  const REWORDED = finding({ [F.defectClass]: "unpaginated-list", summary: "pagination is missing from the cut list" });
  const root = mkdtempSync(join(tmpdir(), "same-finding-root-"));
  const ballots = mkdtempSync(join(tmpdir(), "same-finding-ballots-"));
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(ballots, { recursive: true, force: true });
  });

  test("with the variable set a unanimous ballot demotes a reworded re-raise; unset, it blocks", () => {
    mkdirSync(join(root, "lib"), { recursive: true });
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, "lib", "touched.ts"), [...Array(LINE - 1).fill("//"), LINE_TEXT, ""].join("\n"));
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ board: { pipelineAccount: ACCOUNT } }));
    const key = carryKey(A, LINE_TEXT) as string;
    const threadsPath = join(root, "threads.json");
    writeFileSync(
      threadsPath,
      JSON.stringify([
        {
          id: "T1",
          isResolved: false,
          body: threadBody(A, key),
          replies: [{ body: "split to #3876", bot: false, login: ACCOUNT }],
          issues: { "3876": { state: "open", author: ACCOUNT, body: `${FILE}:${LINE}` } },
        },
      ]),
    );
    for (let i = 1; i <= SAME_FINDING_GROUP_SIZE; i++) {
      writeFileSync(
        join(ballots, `verifier-${i}.json`),
        JSON.stringify({ pairs: [{ file: FILE, summary: REWORDED[F.summary], threadKey: key, same: true }] }),
      );
    }
    const named = productionSuppression(threadsPath, root, { [SAME_FINDING_BALLOT_DIR_VAR]: ballots }).splitDemotion;
    const unnamed = productionSuppression(threadsPath, root, {}).splitDemotion;
    expect(named?.(REWORDED).demote).toBe(true);
    expect(unnamed?.(REWORDED).demote).toBe(false);
  });
});

describe("#4226: the split gate also accepts the file:line the `split to #N` reply quotes", () => {
  // The successor is written against main's line numbers; the finding's line is the PR head's.
  const MAIN_BODY = `The slash test, ${FILE}:${LINE - 10}-${LINE - 1}.`;
  const staleBody = { state: "open", author: ACCOUNT, body: MAIN_BODY };

  test("body quotes another range, the pipeline reply quotes the finding's line: demotes, and the reason says the reply", () => {
    const r = read(threadsText({ issue: staleBody, reply: `split to #3876: ${FILE}:${LINE}` }));
    expect(r.outcome).toBe("CLEAN");
    expect(r.detail.join("\n")).toContain("the reply quotes");
  });

  test("the same reply from another account does not demote", () => {
    const r = read(threadsText({ issue: staleBody, reply: `split to #3876: ${FILE}:${LINE}`, login: "someone-else" }));
    expect(r.outcome).toBe("BLOCKED");
  });

  test("a reply quoting another line, another file, or no file:line does not demote", () => {
    for (const reply of [`split to #3876: ${FILE}:${LINE + 300}`, `split to #3876: lib/other.ts:${LINE}`, "split to #3876"]) {
      expect(read(threadsText({ issue: staleBody, reply })).outcome, reply).toBe("BLOCKED");
    }
  });

  test("a reply that quotes the line but names no issue, or another issue than the fetched one, does not demote", () => {
    const parsed = JSON.parse(threadsText({ issue: staleBody, reply: `split to #9999: ${FILE}:${LINE}` }));
    expect(read(JSON.stringify(parsed)).outcome).toBe("BLOCKED");
    // the quote sits in a different reply than the one naming #3876
    const two = JSON.parse(threadsText({ issue: staleBody }));
    two[0].replies.push({ body: `${FILE}:${LINE}`, bot: false, login: ACCOUNT });
    expect(read(JSON.stringify(two)).outcome).toBe("BLOCKED");
  });

  test("the reply's quote does not revive a closed issue", () => {
    const r = read(threadsText({ issue: { ...staleBody, state: "closed" }, reply: `split to #3876: ${FILE}:${LINE}` }));
    expect(r.outcome).toBe("BLOCKED");
  });

  test("the body-only case keeps demoting, and its reason names the body", () => {
    const r = read(threadsText());
    expect(r.outcome).toBe("CLEAN");
    expect(r.detail.join("\n")).toContain("its body quotes");
  });
});

describe("#4226: the reply's quote is bound to the pipeline account and to the issue it names", () => {
  const staleBody = { state: "open", author: ACCOUNT, body: `${FILE}:${LINE - 10}-${LINE - 1}` };

  test("another account's quoting reply beside the pipeline account's bare reply does not demote", () => {
    const parsed = JSON.parse(threadsText({ issue: staleBody, reply: "split to #3876" }));
    parsed[0].replies.push({ body: `split to #3876: ${FILE}:${LINE}`, bot: false, login: "someone-else" });
    expect(read(JSON.stringify(parsed)).outcome).toBe("BLOCKED");
  });

  test("one reply naming two issues: each quote belongs to its own issue", () => {
    const closed = { state: "closed", author: ACCOUNT, body: "x" };
    // #1111 is open and is named first; the quote after #3876's mark is #3876's (closed), not #1111's
    const a = JSON.parse(threadsText({ issue: closed, reply: `split to #1111: lib/other.ts:9; split to #3876: ${FILE}:${LINE}` }));
    a[0].issues["1111"] = staleBody;
    expect(read(JSON.stringify(a)).outcome).toBe("BLOCKED");
    // and the quote before #3876's mark is #1111's (closed), not #3876's
    const b = JSON.parse(threadsText({ issue: staleBody, reply: `split to #1111: ${FILE}:${LINE}; split to #3876: lib/other.ts:9` }));
    b[0].issues["1111"] = closed;
    expect(read(JSON.stringify(b)).outcome).toBe("BLOCKED");
    // control: each quote beside its own open issue demotes
    const ok = JSON.parse(threadsText({ issue: staleBody, reply: `split to #1111: lib/other.ts:9; split to #3876: ${FILE}:${LINE}` }));
    ok[0].issues["1111"] = closed;
    expect(read(JSON.stringify(ok)).outcome).toBe("CLEAN");
  });
});

describe("#4521: a split reply that names a finding's digest demotes that key on a shared thread", () => {
  const LINE_TEXT = "const brief = readBrief();";
  const lineText = () => LINE_TEXT;
  const F = AI_REVIEW_FINDING_FIELDS;
  const SUMMARIES = [
    "fix at the consumer not the producer",
    "the approach is to patch the brief, not the producer",
    "fix at the brief not the producer",
    "a handoff names no push target",
  ];
  const four = SUMMARIES.map(summary => finding({ summary, [F.defectClass]: `class-${summary.length}` }));
  const keyOf = (f: Record<string, unknown>) => carryKey(f, LINE_TEXT) as string;
  const issues = { "1125": { state: "open", author: ACCOUNT, body: `${FILE}:${LINE}` } };

  const thread = (replies: Array<{ body: string; login?: string }>, over: Record<string, unknown> = {}): string =>
    JSON.stringify([
      {
        id: "T1",
        isResolved: false,
        body: four.map(f => threadBody(f, keyOf(f))).join("\n\n---\n\n"),
        replies: replies.map(r => ({ bot: false, login: ACCOUNT, ...r })),
        issues,
        ...over,
      },
    ]);
  const named = (i: number, extra = "") => ({ body: `Intentional: split to #1125 (finding ${findingId(keyOf(four[i]!))}) (${FILE}:${LINE}): ruled${extra}` });
  const outcome = (text: string, raised: Record<string, unknown>, verifier?: (f: unknown, k: string) => boolean) =>
    readAiReviewFindings(payload(raised), undefined, null, null, undefined, null, splitDemotionFromThreads(text, ACCOUNT, lineText, verifier)).outcome;

  test("the key whose digest the reply names is demoted, and the other three keep blocking", () => {
    const text = thread([named(0)]);
    expect(outcome(text, four[0]!)).toBe("CLEAN");
    for (const f of four.slice(1)) expect(outcome(text, f)).toBe("BLOCKED");
  });

  test("a verifier that denies every pair changes nothing: the digest is what selects", () => {
    const text = thread([named(0)]);
    expect(outcome(text, four[0]!, () => false)).toBe("CLEAN");
    for (const f of four.slice(1)) expect(outcome(text, f, () => false)).toBe("BLOCKED");
  });

  test("a reply for each of two keys demotes exactly those two", () => {
    const text = thread([named(1), named(3)]);
    expect(four.map(f => outcome(text, f))).toEqual(["BLOCKED", "CLEAN", "BLOCKED", "CLEAN"]);
  });

  test("a digest that matches no key on the thread demotes nothing, and is not read as a plain reply", () => {
    const stray = { body: `Intentional: split to #1125 (finding ${"0".repeat(12)}) (${FILE}:${LINE}): ruled` };
    const text = thread([stray]);
    for (const f of four) expect(outcome(text, f, () => true)).toBe("BLOCKED");
  });

  test("a reply with no digest behaves as before: with no verifier every key blocks, with a confirming one all clear", () => {
    const plain = { body: `Intentional: split to #1125 (${FILE}:${LINE}): ruled` };
    const text = thread([plain]);
    for (const f of four) expect(outcome(text, f)).toBe("BLOCKED");
    for (const f of four) expect(outcome(text, f, () => true)).toBe("CLEAN");
  });

  test("the digest is read only after `split to #N`, from the pipeline account, for an open issue that quotes the line", () => {
    const d = findingId(keyOf(four[0]!));
    expect(outcome(thread([{ ...named(0), login: "someone-else" }]), four[0]!)).toBe("BLOCKED");
    expect(outcome(thread([named(0)], { issues: { "1125": { ...issues["1125"], state: "closed" } } }), four[0]!)).toBe("BLOCKED");
    // neither the issue's body nor the reply quotes the line (the reply here names the digest and no `file:line`)
    const noQuote = { body: `Intentional: split to #1125 (finding ${d}): ruled` };
    expect(outcome(thread([noQuote], { issues: { "1125": { ...issues["1125"], body: "no line" } } }), four[0]!)).toBe("BLOCKED");
    expect(outcome(thread([noQuote]), four[0]!)).toBe("CLEAN");
    // a digest written elsewhere in the reply, not straight after the number, is no digest
    expect(outcome(thread([{ body: `Intentional: split to #1125 (${FILE}:${LINE}) (finding ${d}): ruled` }]), four[0]!)).toBe("BLOCKED");
  });

  test("the digest is upper-case tolerant, and its reason says it was named", () => {
    const d = findingId(keyOf(four[2]!)).toUpperCase();
    const text = thread([{ body: `Intentional: split to #1125 (finding ${d}) (${FILE}:${LINE}): ruled` }]);
    const r = readAiReviewFindings(payload(four[2]!), undefined, null, null, undefined, null, splitDemotionFromThreads(text, ACCOUNT, lineText));
    expect(r.outcome).toBe("CLEAN");
    expect(r.detail.join("\n")).toContain("names this finding by its digest");
  });

  test("the carry step's scan still reads #N from a reply that carries a digest", () => {
    expect(splitTargets(named(0).body)).toEqual(["1125"]);
    // the jq the carry step runs, run here: it reads the number and ignores what follows
    const jq = Bun.spawnSync(["jq", "-r", 'scan("(?i)split to #([0-9]+)")[0]'], { stdin: new TextEncoder().encode(JSON.stringify(named(0).body)) });
    expect(new TextDecoder().decode(jq.stdout).trim()).toBe("1125");
  });
});

describe("#4589: a digest reply selects a key the thread's repeat-finding reply records, not only the keys its body holds", () => {
  // PR #4577: the thread's body holds round 1's wording; round 2 re-raised it in new words, and the repeat-finding reply
  // the carry step posted on that thread records the round's own key. The replay builds the round finding's key from the ledger.
  const LINE_TEXT = "if (release_issue_title.test(attempt.title.trim())) {";
  const lineText = () => LINE_TEXT;
  const held = [finding({ summary: "round one wording of the guard point" }), finding({ summary: "round one wording of the waiver point" })];
  const raised = finding({ summary: "round two wording of the guard point" });
  const keyOf = (f: Record<string, unknown>) => carryKey(f, LINE_TEXT) as string;
  const issues = { "1125": { state: "open", author: ACCOUNT, body: `${FILE}:${LINE}` } };
  const repeat = (keys: string[], round = 2, login = "github-actions") => ({
    body: `<!-- rungate:repeat-finding:v1 head=${"a".repeat(40)} round=${round} keys=${keys.map(k => Buffer.from(k, "utf8").toString("base64")).join(",")} -->\nRaised again`,
    login,
  });
  const split = (digest: string | null, login = ACCOUNT) => ({
    body: `Intentional: split to #1125${digest === null ? "" : ` (finding ${digest})`} (${FILE}:${LINE}): ruled`,
    login,
  });
  const text = (replies: Array<{ body: string; login: string }>) =>
    JSON.stringify([
      {
        id: "T1",
        isResolved: false,
        body: held.map(f => threadBody(f, keyOf(f))).join("\n\n---\n\n"),
        replies: replies.map(r => ({ bot: false, ...r })),
        issues,
      },
    ]);
  const outcome = (replies: Array<{ body: string; login: string }>, f: Record<string, unknown> = raised, verifier?: (f: unknown, k: string) => boolean) =>
    readAiReviewFindings(payload(f), undefined, null, null, undefined, null, splitDemotionFromThreads(text(replies), ACCOUNT, lineText, verifier)).outcome;

  test("a reply naming the digest of the round finding's own key, recorded by the repeat reply, demotes it with no verifier", () => {
    expect(outcome([repeat([keyOf(raised)]), split(findingId(keyOf(raised)))])).toBe("CLEAN");
  });

  test("a reply naming a digest of the thread's body key demotes that key, and not the round's reworded finding (the PR #4577 reading)", () => {
    const replies = [repeat([keyOf(raised)]), split(findingId(keyOf(held[0]!)))];
    expect(outcome(replies, held[0]!)).toBe("CLEAN");
    expect(outcome(replies)).toBe("BLOCKED");
  });

  test("a repeat reply's key with no digest reply, or a digest reply with no repeat record, demotes nothing", () => {
    expect(outcome([repeat([keyOf(raised)]), split(null)])).toBe("BLOCKED");
    expect(outcome([split(findingId(keyOf(raised)))])).toBe("BLOCKED");
  });

  test("the marker is read from the ledger bot in either spelling and from the pipeline account, as PR #4577 holds it", () => {
    for (const login of ["github-actions", "github-actions[bot]", ACCOUNT]) {
      expect(outcome([repeat([keyOf(raised)], 2, login), split(findingId(keyOf(raised)))])).toBe("CLEAN");
    }
  });

  test("the marker is read from the ledger bot in either spelling and from the pipeline account, as PR #4577 holds it", () => {
    for (const login of ["github-actions", "github-actions[bot]", ACCOUNT]) {
      expect(outcome([repeat([keyOf(raised)], 2, login), split(findingId(keyOf(raised)))])).toBe("CLEAN");
    }
  });

  test("a repeat reply by another login records nothing, and a plain `split to #N` on a shared thread still demotes nothing with no verifier", () => {
    expect(outcome([repeat([keyOf(raised)], 2, "someone-else"), split(findingId(keyOf(raised)))])).toBe("BLOCKED");
    expect(outcome([repeat([keyOf(raised)]), split(null)], raised, undefined)).toBe("BLOCKED");
    expect(outcome([split(null)], held[0]!)).toBe("BLOCKED");
  });

  test("the reply still needs an open issue quoting the line: a closed one blocks again", () => {
    const closed = JSON.parse(text([repeat([keyOf(raised)]), split(findingId(keyOf(raised)))]));
    closed[0].issues["1125"].state = "closed";
    const r = readAiReviewFindings(payload(raised), undefined, null, null, undefined, null, splitDemotionFromThreads(JSON.stringify(closed), ACCOUNT, lineText));
    expect(r.outcome).toBe("BLOCKED");
  });
});

describe("#4416: a reworded re-raise at a line the push moved (fleetglass #783 round 12), one condition at a time", () => {
  // The shape: the thread was posted at LINE under the old wording and split to #3876, whose body quotes LINE;
  // a later head moved the same line text to MOVED and the reviewer re-raised it in new words.
  const MOVED = LINE + 175;
  const TEXT = "const carrier = isCarrier(issue.body);";
  const held = finding({ summary: "the old wording of the carrier point" });
  const raised = finding({ summary: "the new wording of the carrier point", line: MOVED });
  // The reply as `ai-review-reply --split` writes it: the current line and the posted one (#4305).
  const splitReply = replyBody(
    { mode: "reply", repo: "o/r", pr: 1, thread: "T1", word: "Intentional", reason: "ruled out of this PR", population: null, split: 3876, key: null, again: false },
    `${FILE}:${MOVED}, ${FILE}:${LINE}`,
  );
  const open = { state: "open", author: ACCOUNT, body: `The carrier point, ${FILE}:${LINE}.` };

  function gate(o: { reply?: string; issue?: typeof open; verifier?: ((f: unknown, k: string) => boolean) | undefined }) {
    const text = JSON.stringify([
      {
        id: "T1",
        isResolved: true,
        body: threadBody(held, carryKey(held, TEXT)),
        replies: [{ body: o.reply ?? "Intentional: split to #3876", bot: false, login: ACCOUNT }],
        issues: { "3876": o.issue ?? open },
      },
    ]);
    return splitDemotionFromThreads(text, ACCOUNT, () => TEXT, o.verifier)(raised);
  }

  test("1: no ballot (the review run gathered none): the reworded point keeps blocking, and the reason says why", () => {
    const d = gate({ verifier: undefined });
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("(no verifier)");
  });

  test("2: confirmed same finding, but the reply quotes no line and the issue quotes the old one: refused on file:line", () => {
    const d = gate({ verifier: () => true });
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("quotes this file:line");
  });

  test("3: confirmed, and the reply quotes the current line and the posted one, as `ai-review-reply --split` writes it (#4305): demotes", () => {
    const d = gate({ verifier: () => true, reply: splitReply });
    expect(d.demote).toBe(true);
    expect(d.reason).toContain("the reply quotes");
  });

  test("4: the same, with #3876 closed or the verifier answering anything but true: blocks again", () => {
    const reply = splitReply;
    expect(gate({ verifier: () => true, reply, issue: { ...open, state: "closed" } }).demote).toBe(false);
    const denied = gate({ verifier: () => false, reply });
    expect(denied.demote).toBe(false);
    expect(denied.reason).toContain("(not confirmed)");
    expect(gate({ verifier: (() => "yes") as never, reply }).demote).toBe(false);
  });
});

describe("#4720: the refusal on a shared thread names the digest reply that splits one key", () => {
  const LINE_TEXT = "const brief = readBrief();";
  const lineText = () => LINE_TEXT;
  const F = AI_REVIEW_FINDING_FIELDS;
  const SUMMARIES = ["fix at the consumer not the producer", "the approach is to patch the brief", "a handoff names no push target"];
  const three = SUMMARIES.map(summary => finding({ summary, [F.defectClass]: `class-${summary.length}` }));
  const keyOf = (f: Record<string, unknown>) => carryKey(f, LINE_TEXT) as string;
  const issues = { "1125": { state: "open", author: ACCOUNT, body: `${FILE}:${LINE}` } };
  const thread = (keys: Array<Record<string, unknown>>, replies: string[]): string =>
    JSON.stringify([
      {
        id: "T1",
        isResolved: false,
        body: keys.map(f => threadBody(f, keyOf(f))).join("\n\n---\n\n"),
        replies: replies.map(body => ({ bot: false, login: ACCOUNT, body })),
        issues,
      },
    ]);
  const plain = `Intentional: split to #1125 (${FILE}:${LINE}): ruled`;
  const denies = () => false;
  const decide = (text: string, f: Record<string, unknown>, verifier: ((f: unknown, k: string) => boolean) | undefined = denies) =>
    splitDemotionFromThreads(text, ACCOUNT, lineText, verifier)(f) as { demote: boolean; reason: string };
  const outcome = (text: string, f: Record<string, unknown>) =>
    readAiReviewFindings(payload(f), undefined, null, null, undefined, null, splitDemotionFromThreads(text, ACCOUNT, lineText, denies)).outcome;

  test("a plain reply the check does not confirm: each key's reason holds the digest form with its own findingId and the named issue", () => {
    const text = thread(three, [plain]);
    for (const f of three) {
      const d = decide(text, f);
      expect(d.demote).toBe(false);
      expect(d.reason).toContain(`reply split to #1125 (finding ${findingId(keyOf(f))}) on that thread to split this one key`);
      for (const other of three.filter(o => o !== f)) expect(d.reason).not.toContain(findingId(keyOf(other)));
    }
  });

  test("a reply written from that text demotes that key alone", () => {
    const first = decide(thread(three, [plain]), three[1]!).reason;
    const written = /reply (split to #\d+ \(finding [0-9a-f]{12}\)) on that thread/.exec(first)?.[1];
    expect(written).toBeDefined();
    const text = thread(three, [plain, `Intentional: ${written} (${FILE}:${LINE}): ruled`]);
    expect(three.map(f => outcome(text, f))).toEqual(["BLOCKED", "CLEAN", "BLOCKED"]);
  });

  test("a single-key thread keeps its old text, with no digest suggestion, even for a key its repeat-finding reply recorded", () => {
    const only = three[0]!;
    const raised = finding({ summary: "a reworded raise of the first", [F.defectClass]: "other" });
    // the thread's carry step recorded the raised key (#4589), so the digest of that key WOULD be accepted: only the one-key rule withholds it
    const repeat = `<!-- rungate:repeat-finding:v1 head=${"a".repeat(40)} round=2 keys=${Buffer.from(keyOf(raised), "utf8").toString("base64")} -->\nRaised again`;
    const text = JSON.stringify([
      {
        id: "T1",
        isResolved: false,
        body: threadBody(only, keyOf(only)),
        replies: [
          { bot: false, login: "github-actions", body: repeat },
          { bot: false, login: ACCOUNT, body: plain },
        ],
        issues,
      },
    ]);
    const d = decide(text, raised);
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("the one finding the thread holds (not confirmed)");
    expect(d.reason).not.toContain("(finding ");
  });

  test("this key on the thread, its own digest reply already made but its issue closed: no second suggestion to post the same reply", () => {
    const own = `Intentional: split to #1125 (finding ${findingId(keyOf(three[0]!))}) (${FILE}:${LINE}): ruled`;
    const closed = JSON.parse(thread(three, [plain, own]));
    closed[0].issues["1125"].state = "closed";
    const d = decide(JSON.stringify(closed), three[0]!);
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("the same-finding check did not confirm");
    expect(d.reason).not.toContain("on that thread to split this one key");
    // control: with no digest reply made, the same thread and key do get the suggestion
    const control = JSON.parse(thread(three, [plain]));
    control[0].issues["1125"].state = "closed";
    expect(decide(JSON.stringify(control), three[0]!).reason).toContain("on that thread to split this one key");
  });

  test("a digest that already named the key and failed keeps its own text, with no second suggestion", () => {
    const named = `Intentional: split to #1125 (finding ${findingId(keyOf(three[0]!))}) (${FILE}:${LINE}): ruled`;
    const reworded = finding({ summary: "the same point in new words", [F.defectClass]: "reworded" });
    const d = decide(thread(three, [plain, named]), reworded);
    expect(d.demote).toBe(false);
    expect(d.reason).toContain(`the one the reply's digest ${findingId(keyOf(three[0]!))} names (not confirmed)`);
    expect(d.reason).not.toContain("on that thread to split this one key");
  });
});

describe("#4680: the reply for a thread posted on another file than its key's names the key's file, and the gate's replay demotes the key", () => {
  const TEXT = "set -euo pipefail";
  const offDiff = { file: "src/b.sh", line: 1, summary: "the bootstrap rule predates the diff" };
  const key = carryKey(offDiff, TEXT) as string;
  // The thread sits on test/a.test.ts:1 (#2855); the finding is about src/b.sh. The thread line is all a reply can quote, so the finding is raised at line 1.
  const fromKey = findingFromThreadKey(key, "test/a.test.ts", 1);
  const reply = (f: { file: string; line: number }) =>
    replyBody(
      { mode: "reply", repo: "o/r", pr: 1, thread: "T1", word: "Intentional", reason: "ruled out of this PR", population: null, split: 3876, key: null, again: false },
      `${f.file}:${f.line}`,
    );

  function replay(body: string) {
    const text = JSON.stringify([
      {
        id: "T1",
        isResolved: true,
        body: threadBody(offDiff, key),
        replies: [{ body, bot: false, login: ACCOUNT }],
        issues: { "3876": { state: "open", author: ACCOUNT, body: "The bootstrap rule." } },
      },
    ]);
    return splitDemotionFromThreads(text, ACCOUNT, () => TEXT)(offDiff);
  }

  test("the finding read back carries the key's file, and a reply quoting it demotes the key", () => {
    expect("finding" in fromKey).toBe(true);
    if (!("finding" in fromKey)) return;
    expect(fromKey.finding.file).toBe("src/b.sh");
    const d = replay(reply(fromKey.finding));
    expect(d.demote).toBe(true);
    expect(d.reason).toContain("the reply quotes src/b.sh:1");
  });

  test("a reply quoting the thread's path instead (the refused shape) does not demote", () => {
    expect(replay(reply({ file: "test/a.test.ts", line: 1 })).demote).toBe(false);
  });

  // The key lowercases its file; the gate's finding keeps the model's case, and `quotesFileLine` reads case.
  test("a file with capitals is quoted as the placement note spells it, so the gate demotes; the key's lowercase would not", () => {
    const mixed = { file: "SUCCESS.md", line: 1, summary: "the claim predates the diff" };
    const mixedKey = carryKey(mixed, TEXT) as string;
    const note = "_This finding is on `SUCCESS.md:1`, which this pull request does not change, so it is placed here._";
    const spelt = findingFromThreadKey(mixedKey, "test/a.test.ts", 1, `**medium** — x\n\n${note}`);
    const bare = findingFromThreadKey(mixedKey, "test/a.test.ts", 1);
    expect("finding" in spelt && "finding" in bare).toBe(true);
    if (!("finding" in spelt) || !("finding" in bare)) return;
    expect(spelt.finding.file).toBe("SUCCESS.md");
    const gateWith = (f: { file: string; line: number }) =>
      splitDemotionFromThreads(
        JSON.stringify([{ id: "T1", isResolved: true, body: threadBody(mixed, mixedKey), replies: [{ body: reply(f), bot: false, login: ACCOUNT }], issues: { "3876": { state: "open", author: ACCOUNT, body: "x" } } }]),
        ACCOUNT,
        () => TEXT,
      )(mixed);
    expect(gateWith(spelt.finding).demote).toBe(true);
    expect(gateWith(bare.finding).demote).toBe(false);
  });
});

describe("#4903: a split segment naming a digest the thread holds, with no file:line of its own, says why it demotes nothing", () => {
  // fleetglass PR #1908, review comment 4986918883: one reply split two findings of one thread, the second "at the same line".
  const LINE_TEXT = "const brief = readBrief();";
  const lineText = () => LINE_TEXT;
  const F = AI_REVIEW_FINDING_FIELDS;
  const two = ["fix at the consumer not the producer", "a handoff names no push target"].map(summary => finding({ summary, [F.defectClass]: `class-${summary.length}` }));
  const keyOf = (f: Record<string, unknown>) => carryKey(f, LINE_TEXT) as string;
  const digest = (i: number) => findingId(keyOf(two[i]!));
  const issues = { "1955": { state: "open", author: ACCOUNT, body: "the pagination split, no line quoted" } };
  const thread = (body: string): string =>
    JSON.stringify([
      {
        id: "T9",
        isResolved: false,
        body: two.map(f => threadBody(f, keyOf(f))).join("\n\n---\n\n"),
        replies: [{ bot: false, login: ACCOUNT, body }],
        issues,
      },
    ]);
  const read4903 = (text: string, raised: Record<string, unknown>) =>
    readAiReviewFindings(payload(raised), undefined, null, null, undefined, null, splitDemotionFromThreads(text, ACCOUNT, lineText));

  const bothInOne = `Intentional: split to #1955 (finding ${"{0}"}) at ${FILE}:${LINE}, and split to #1955 (finding ${"{1}"}) at the same line`;
  const body = bothInOne.replace("{0}", digest(0)).replace("{1}", digest(1));

  test("PR #1908's two-digest body: the first demotes, the second blocks and the output names its thread, digest and reason", () => {
    const text = thread(body);
    expect(read4903(text, two[0]!).outcome).toBe("CLEAN");
    const r = read4903(text, two[1]!);
    expect(r.outcome).toBe("BLOCKED");
    const out = r.detail.join("\n");
    expect(out).toContain("thread T9");
    expect(out).toContain(`digest ${digest(1)}`);
    expect(out).toContain(`names no ${FILE}:${LINE} of its own`);
    // the demoted one says nothing of the kind
    expect(read4903(text, two[0]!).detail.join("\n")).not.toContain("of its own, and");
  });

  test("the 4987097168 shape: one digest, its own file:line, still demotes", () => {
    const text = thread(`Intentional: split to #1955 (finding ${digest(1)}) at ${FILE}:${LINE}: ruled`);
    expect(read4903(text, two[1]!).outcome).toBe("CLEAN");
  });

  test("a segment that names its own file:line gives no such line, and an issue body that quotes the line holds the finding", () => {
    const own = `Intentional: split to #1955 (finding ${digest(0)}) at ${FILE}:${LINE}, split to #1955 (finding ${digest(1)}) at ${FILE}:${LINE}`;
    expect(read4903(thread(own), two[1]!).outcome).toBe("CLEAN");
    const quoted = JSON.parse(thread(body)) as Array<Record<string, unknown>>;
    quoted[0]!.issues = { "1955": { ...issues["1955"], body: `${FILE}:${LINE}` } };
    expect(read4903(JSON.stringify(quoted), two[1]!).outcome).toBe("CLEAN");
  });

  test("a digest the thread does not hold names nothing: no `names no file:line` line for a finding it is not about", () => {
    const stray = thread(`Intentional: split to #1955 (finding ${"0".repeat(12)}) at the same line`);
    expect(read4903(stray, two[1]!).detail.join("\n")).not.toContain("of its own, and");
  });

  test("the reply tool's refusal text says one finding per reply, each naming its file:line", () => {
    const r = parseArgs(["--repo", "o/r", "--pr", "7", "--thread", "PRRT_x", "--word", "Fixed", "--split", "9", "--reason", "x"]);
    expect(r).toHaveProperty("error");
    expect((r as { error: string }).error).toContain("one finding per reply, each naming its own file:line");
  });
});

describe("#5001: a `carries` repeat is held within 3 lines of a thread split to an open issue (narrows the #3971 and #3979 rulings, Decisions ruling on #5001)", () => {
  // fleetglass PR #2093 run 50589176380: round 4's finding at :434 has a thread
  // with a pipeline-account `split to #N` reply; round 5 re-raises it at :436 in new words.
  const F = AI_REVIEW_FINDING_FIELDS;
  const EARLIER = 434;
  const textAt = (f: { file?: string; line?: number }): string | undefined => `source line ${f.line}`;
  const earlier = finding({ [F.severity]: "high", line: EARLIER, summary: "the helm file write is not atomic" });
  const earlierKey = carryKey(earlier, textAt({ file: FILE, line: EARLIER })) as string;
  const id = findingId(earlierKey);
  const raised = (over: Record<string, unknown> = {}) =>
    finding({ [F.severity]: "high", line: 436, summary: "a crash mid-write leaves the helm file truncated", carries: id, ...over });
  const issue = (over: Record<string, unknown> = {}) => ({ state: "open", author: ACCOUNT, body: `Atomic write, ${FILE}:${EARLIER}.`, ...over });
  const thread = (o: { reply?: string; login?: string; issue?: Record<string, unknown> | null; keys?: Array<[Record<string, unknown>, string]> } = {}): string =>
    JSON.stringify([
      {
        id: "T1",
        isResolved: false,
        body: (o.keys ?? [[earlier, earlierKey]]).map(([f, k]) => threadBody(f, k)).join("\n\n---\n\n"),
        replies: [{ body: o.reply ?? "split to #2117", bot: false, login: o.login ?? ACCOUNT }],
        issues: o.issue === null ? {} : { "2117": o.issue ?? issue() },
      },
    ]);
  const outcome = (text: string, f: Record<string, unknown>, verifier?: (x: unknown, k: string) => boolean) =>
    readAiReviewFindings(payload(f), undefined, null, null, undefined, null, splitDemotionFromThreads(text, ACCOUNT, textAt as never, verifier));

  test("the run's shape: :436 marked as a repeat of the :434 finding reads held, reported not dropped", () => {
    const r = outcome(thread(), raised());
    expect(r.outcome).toBe("CLEAN");
    expect(r.reported).toHaveLength(1);
    expect(r.detail.join("\n")).toContain(id);
  });

  test("held with no verifier and over a verifier that says it is a different defect", () => {
    expect(outcome(thread(), raised(), undefined).outcome).toBe("CLEAN");
    expect(outcome(thread(), raised(), () => false).outcome).toBe("CLEAN");
  });

  test("the distance bound is 3 lines either way: 437 and 431 hold; 438 and 440 block", () => {
    expect(outcome(thread(), raised({ line: 437 })).outcome).toBe("CLEAN");
    expect(outcome(thread(), raised({ line: 431 })).outcome).toBe("CLEAN");
    expect(outcome(thread(), raised({ line: 438 })).outcome).toBe("BLOCKED");
    expect(outcome(thread(), raised({ line: 440 })).outcome).toBe("BLOCKED");
    expect(outcome(thread(), raised({ line: 430 })).outcome).toBe("BLOCKED");
  });

  test("a finding not marked a repeat blocks", () => {
    expect(outcome(thread(), raised({ carries: undefined })).outcome).toBe("BLOCKED");
  });

  test("a `carries` id naming no thread blocks", () => {
    expect(outcome(thread(), raised({ carries: "0123456789ab" })).outcome).toBe("BLOCKED");
  });

  test("another file blocks", () => {
    // The split issue quotes the other file too, so only the file check can keep this blocking.
    const both = thread({ issue: issue({ body: `Atomic write, ${FILE}:${EARLIER} and lib/other.ts:${EARLIER}.` }) });
    expect(outcome(both, raised({ file: "lib/other.ts" })).outcome).toBe("BLOCKED");
    expect(outcome(both, raised()).outcome).toBe("CLEAN");
  });

  test("a closed split issue blocks", () => {
    expect(outcome(thread({ issue: issue({ state: "closed" }) }), raised()).outcome).toBe("BLOCKED");
  });

  test("a split issue the pipeline account did not open blocks", () => {
    expect(outcome(thread({ issue: issue({ author: "someone-else" }) }), raised()).outcome).toBe("BLOCKED");
  });

  test("a split issue that quotes no line near the re-raise (a line far from the earlier one) blocks", () => {
    expect(outcome(thread({ issue: issue({ body: `Atomic write, ${FILE}:300.` }) }), raised()).outcome).toBe("BLOCKED");
  });

  test("a reply from an account that is not the pipeline account blocks", () => {
    expect(outcome(thread({ login: "someone-else" }), raised()).outcome).toBe("BLOCKED");
  });

  test("a thread with no split reply blocks", () => {
    expect(outcome(thread({ reply: "will look at this" }), raised()).outcome).toBe("BLOCKED");
  });

  test("a critical repeat never holds this way (ADR-052 decision 6)", () => {
    expect(outcome(thread(), raised({ [F.severity]: "critical" })).outcome).toBe("BLOCKED");
  });

  test("a shared thread holds the repeat only where a digest reply names the carried key", () => {
    const sibling = finding({ [F.severity]: "high", line: EARLIER, summary: "an unrelated defect on the same line" });
    const keys: Array<[Record<string, unknown>, string]> = [
      [earlier, earlierKey],
      [sibling, carryKey(sibling, textAt({ file: FILE, line: EARLIER })) as string],
    ];
    expect(outcome(thread({ keys }), raised()).outcome).toBe("BLOCKED");
    expect(outcome(thread({ keys, reply: `split to #2117 (finding ${id}) (${FILE}:${EARLIER}): ruled` }), raised()).outcome).toBe("CLEAN");
    const siblingId = findingId(keys[1]![1]);
    expect(outcome(thread({ keys, reply: `split to #2117 (finding ${id}) (${FILE}:${EARLIER}): ruled` }), raised({ carries: siblingId })).outcome).toBe("BLOCKED");
  });

  test("the earlier line's text on two lines in range cannot place the earlier finding, so it keeps blocking", () => {
    const twice = (f: { line?: number }): string | undefined => (f.line === 433 || f.line === 434 ? "source line 434" : `source line ${f.line}`);
    const gate = splitDemotionFromThreads(thread(), ACCOUNT, twice as never);
    const run = (f: Record<string, unknown>) => readAiReviewFindings(payload(f), undefined, null, null, undefined, null, gate);
    expect(run(raised()).outcome).toBe("BLOCKED");
    // Control: the same gate holds the repeat once the text is unique in range.
    const once = splitDemotionFromThreads(thread(), ACCOUNT, textAt as never);
    expect(readAiReviewFindings(payload(raised()), undefined, null, null, undefined, null, once).outcome).toBe("CLEAN");
  });

  test("the hold's reason names the line the issue quotes (the earlier finding's), not the re-raise's", () => {
    const d = splitDemotionFromThreads(thread(), ACCOUNT, textAt as never)(raised());
    expect(d.demote).toBe(true);
    expect(d.reason).toContain(`${FILE}:${EARLIER}`);
    expect(d.reason).not.toContain(`${FILE}:436`);
  });

  test("a reply quoting the earlier line does not stand for the issue: the issue's body must quote it", () => {
    const replyOnly = thread({ reply: `split to #2117 (${FILE}:${EARLIER})`, issue: issue({ body: "Atomic write, no line quoted." }) });
    expect(outcome(replyOnly, raised()).outcome).toBe("BLOCKED");
    expect(outcome(thread({ reply: `split to #2117 (${FILE}:${EARLIER})` }), raised()).outcome).toBe("CLEAN");
  });

  test("an earlier key built on a line number (its text was unreadable then) places the earlier line by number", () => {
    const numberKey = carryKey(earlier, undefined) as string;
    expect(numberKey.split("\u0000")[1]).toBe(`n:${EARLIER}`);
    const byNumber = thread({ keys: [[earlier, numberKey]] });
    const nid = findingId(numberKey);
    expect(outcome(byNumber, raised({ carries: nid })).outcome).toBe("CLEAN");
    expect(outcome(byNumber, raised({ carries: nid, line: 438 })).outcome).toBe("BLOCKED");
  });

  test("a repeat with no `carries` at the thread's own line keeps the exact-key route (control)", () => {
    expect(outcome(thread(), earlier).outcome).toBe("CLEAN");
  });
});
