import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "fs";
import { tmpdir } from "os";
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
  anchorUnique?: (finding: never, anchorKey: string) => boolean,
  body: string = payload(),
) {
  return readAiReviewFindings(
    body,
    undefined,
    null,
    null,
    undefined,
    null,
    splitDemotionFromThreads(text, account, lineText, anchorUnique),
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

  test("a reworded finding at the same place: held only when the line text names one line of its file", () => {
    const text = "const page = list.slice(0, 100);";
    const lineText = () => text;
    const posted = carryKey(finding({ summary: "the cut list silently truncates at 100" }), text);
    // Same anchor, different wording, and nothing says the line text is
    // distinctive (no counter plumbed): it may be another defect, so it blocks.
    expect(read(threadsText({ key: posted }), ACCOUNT, lineText).outcome).toBe("BLOCKED");
    // A `}` that recurs in its file does not name one place.
    expect(read(threadsText({ key: posted }), ACCOUNT, lineText, () => false).outcome).toBe("BLOCKED");
    // The verbatim key is what holds without the screen.
    const own = carryKey(finding(), text);
    expect(read(threadsText({ key: own }), ACCOUNT, lineText).outcome).toBe("CLEAN");
  });

  test("#3963: a finding raised again in other words at a place an earlier thread holds a split for is carried, and names that thread", () => {
    const text = "const page = list.slice(0, 100);";
    const lineText = () => text;
    const unique = () => true;
    // Round 1's thread holds the split reply under round 1's wording.
    const round1 = finding({ summary: "the cut list silently truncates at 100" });
    const held = threadsText({ key: carryKey(round1, text) });
    // Round 2 raises it on a new thread under different words: `payload()` carries it.
    const r = read(held, ACCOUNT, lineText, unique);
    expect(r.outcome).toBe("CLEAN");
    expect(r.blockingReported).toEqual([]);
    expect(r.reported, "carried, not dropped").toHaveLength(1);
    expect(r.detail.join("\n")).toContain("T1");
    // The fresh thread itself, with no reply, is in the list too and changes nothing:
    // the reading is of the earlier thread's replies, never the new thread's.
    const both = JSON.parse(held);
    both.push({
      id: "T2",
      isResolved: false,
      body: threadBody(finding(), carryKey(finding(), text)),
      replies: [],
      issues: {},
    });
    expect(read(JSON.stringify(both), ACCOUNT, lineText, unique).outcome).toBe("CLEAN");
  });

  test("#3963: the carry ends when the issue closes, when the place differs, or when the earlier reply was not the pipeline's", () => {
    const text = "const page = list.slice(0, 100);";
    const unique = () => true;
    const round1Key = carryKey(finding({ summary: "the cut list silently truncates at 100" }), text);
    const closed = threadsText({ key: round1Key, issue: { state: "closed", author: ACCOUNT, body: `${FILE}:${LINE}` } });
    expect(read(closed, ACCOUNT, () => text, unique).outcome).toBe("BLOCKED");
    // Another line's text: a different place.
    expect(read(threadsText({ key: round1Key }), ACCOUNT, () => "const other = 1;", unique).outcome).toBe("BLOCKED");
    expect(read(threadsText({ key: round1Key, login: "someone-else" }), ACCOUNT, () => text, unique).outcome).toBe("BLOCKED");
    // A line anchor (`n:`) is not a place: nothing says the line is the same line.
    const byNumber = carryKey(finding({ summary: "the cut list silently truncates at 100" }), undefined);
    expect(read(threadsText({ key: byNumber }), ACCOUNT, noLineText, unique).outcome).toBe("BLOCKED");
    // The issue must still quote THIS finding's file:line.
    const noQuote = threadsText({ key: round1Key, issue: { state: "open", author: ACCOUNT, body: "elsewhere.ts:1" } });
    expect(read(noQuote, ACCOUNT, () => text, unique).outcome).toBe("BLOCKED");
  });

  test("#3963: a different defect at the same place is not carried: its summary shares no content words with the split one", () => {
    const text = "const page = list.slice(0, 100);";
    const round1 = finding({ summary: "the cut list silently truncates at 100" });
    const held = threadsText({ key: carryKey(round1, text) });
    const other = finding({ summary: "the slice drops the sort order" });
    const body = JSON.stringify({ [AI_REVIEW_VERDICT_KEY]: "BLOCK", [AI_REVIEW_FINDINGS_KEY]: [other] });
    const r = read(held, ACCOUNT, () => text, () => true, body);
    expect(r.outcome).toBe("BLOCKED");
    expect(r.blockingReported).toHaveLength(1);
    // Same body, but reworded to share the split finding's words: carried.
    const reworded = finding({ summary: "the cut list truncates silently" });
    const body2 = JSON.stringify({ [AI_REVIEW_VERDICT_KEY]: "BLOCK", [AI_REVIEW_FINDINGS_KEY]: [reworded] });
    expect(read(held, ACCOUNT, () => text, () => true, body2).outcome).toBe("CLEAN");
  });

  test("#3963: an earlier thread shared by two findings does not carry a reworded one", () => {
    const text = "const page = list.slice(0, 100);";
    const a = finding({ summary: "the cut list silently truncates at 100" });
    const b = finding({ summary: "a second defect on the same line" });
    const parsed = JSON.parse(threadsText({ key: carryKey(a, text) }));
    parsed[0].body = threadBody(a, carryKey(a, text)) + "\n" + threadBody(b, carryKey(b, text));
    expect(read(JSON.stringify(parsed), ACCOUNT, () => text, () => true).outcome).toBe("BLOCKED");
  });

  test("a thread shared by two findings holds neither: the reply cannot be shown to name one", () => {
    const other = finding({ summary: "a second defect on the same line" });
    const parsed = JSON.parse(threadsText());
    parsed[0].body = threadBody(finding(), carryKey(finding(), undefined)) + "\n" + threadBody(other, carryKey(other, undefined));
    expect(read(JSON.stringify(parsed)).outcome).toBe("BLOCKED");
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
