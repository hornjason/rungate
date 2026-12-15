import { describe, expect, test } from "bun:test";

import { findingId, sameFindingQueries, splitDemotionFromThreads } from "../lib/ai-review-split";
import { carryKey } from "../lib/ai-review-rounds";
import {
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_VERDICT_KEY,
  SPLIT_NO_VERIFIER_NOTE,
  readAiReviewFindings,
  threadBody,
} from "../lib/scaffold/ai-review-findings";

/**
 * #4634 (CRC-N4): rungate PR #4349 round 8 rebuilt. Two threads sit at one line. The first holds one key and plain
 * `split to #4352` replies; the second holds two wordings of one point and a digest reply for each
 * (`split to #4352 (finding <digest>)`, #4521). The reviewer words that point a third, fourth and fifth way each
 * round, so each round brings a key no reply names. The gate asks the verifier group whether such a wording is the
 * finding a digest names, and holds it only on an exact `true` for that one key.
 */

const ACCOUNT = "rungate-bot";
const FILE = "workflows/prove.js";
const LINE = 278;
const LINE_TEXT = "const criteria = await resolveCriteria(issue);";
const lineText = () => LINE_TEXT;
const F = AI_REVIEW_FINDING_FIELDS;

const mk = (summary: string): Record<string, unknown> => ({
  [F.severity]: Object.keys(AI_REVIEW_SEVERITIES).filter(s => AI_REVIEW_SEVERITIES[s])[0],
  [F.file]: FILE,
  [F.line]: LINE,
  [F.summary]: summary,
  [F.failureScenario]: "an issue that names two criteria proves one of them",
});
const keyOf = (f: Record<string, unknown>) => carryKey(f, LINE_TEXT) as string;

// Thread 1's finding and its round-8 rewording.
const multiHeld = mk("a multi-id issue is proved against its first id only");
const multi0 = multiHeld;
const multi4 = mk("proving an issue that carries several ids checks just the first");
// Thread 2's two keys, and round 8's three new wordings of that point.
const omA = mk("a criterion the issue omits is never proved");
const omB = mk("the prove step skips a criterion left out of the issue body");
const om1 = mk("an omitted criterion passes the prove step unchecked");
const om2 = mk("the issue's missing criterion is not looked up before proving");
const om3 = mk("prove reads only the criteria the issue lists, so an omitted one is lost");
const round8 = [multi0, om1, om2, multi4, om3];

const dA = findingId(keyOf(omA));
const dB = findingId(keyOf(omB));
const issues = { "4352": { state: "open", author: ACCOUNT, body: `${FILE}:${LINE}` } };

const reply = (body: string, login = ACCOUNT) => ({ bot: false, login, body });
const plain = reply(`split to #4352 (${FILE}:${LINE})`);
const digestReply = (d: string, login = ACCOUNT) => reply(`split to #4352 (finding ${d}) (${FILE}:${LINE})`, login);

function threads(over: { digestLogin?: string; issuesOver?: Record<string, unknown>; extraKey?: Record<string, unknown> } = {}): string {
  const second = [omA, omB, ...(over.extraKey === undefined ? [] : [over.extraKey])];
  return JSON.stringify([
    { id: "T1", isResolved: false, body: threadBody(multiHeld, keyOf(multiHeld)), replies: [plain], issues },
    {
      id: "T2",
      isResolved: false,
      body: second.map(f => threadBody(f, keyOf(f))).join("\n\n---\n\n"),
      replies: [digestReply(dA, over.digestLogin), digestReply(dB, over.digestLogin)],
      issues: over.issuesOver ?? issues,
    },
  ]);
}

const summaryOf = (f: unknown) => (f as Record<string, unknown>)[F.summary] as string;
const heldSummaryOf = (k: string) => k.split("\u0000")[2] ?? "";
// A verifier that confirms a finding against a thread key when `yes` says so by (finding summary, key's summary).
const confirming = (yes: (finding: string, held: string) => boolean, asked: Array<[string, string]> = []) => (f: unknown, k: string): boolean => {
  asked.push([summaryOf(f), heldSummaryOf(k)]);
  return yes(summaryOf(f), heldSummaryOf(k));
};
const multiWordings = new Set([summaryOf(multi0), summaryOf(multi4)]);
const omWordings = new Set([summaryOf(om1), summaryOf(om2), summaryOf(om3)]);
const onlyMulti = (f: string, held: string) => multiWordings.has(f) && held === summaryOf(multiHeld);
const everything = (f: string, held: string) =>
  onlyMulti(f, held) || (omWordings.has(f) && (held === summaryOf(omA) || held === summaryOf(omB)));

const decide = (text: string, f: Record<string, unknown>, verifier?: (f: unknown, k: string) => boolean) =>
  splitDemotionFromThreads(text, ACCOUNT, lineText, verifier)(f);

describe("#4634: the split gate puts a reworded re-raise to the verifier against the key a digest reply names", () => {
  test("fixture: the digests are the findingId of the keys they name, and the keys share one anchor", () => {
    expect(dA).toMatch(/^[0-9a-f]{12}$/);
    expect(dA).not.toBe(dB);
    const anchors = new Set([omA, omB, om1, om2, om3, multi0].map(f => keyOf(f).split("\u0000")[1]));
    expect(anchors.size).toBe(1);
    // the control: the first thread's plain reply holds its own key with no verifier at all
    expect(decide(threads(), multi0).demote).toBe(true);
  });

  test("ballots that confirm only the multi-id wordings leave the omitted-criterion wordings blocking, and the reason names the digest", () => {
    const v = confirming(onlyMulti);
    for (const f of [om1, om2, om3]) {
      const d = decide(threads(), f, v);
      expect(d.demote).toBe(false);
      expect(d.reason).toContain(`the same-finding check did not confirm this finding is the one the reply's digest ${dA} names (not confirmed)`);
      expect(d.reason).toContain(dB);
      expect((d as { splitReplied?: boolean }).splitReplied).toBe(true);
    }
    for (const f of [multi0, multi4]) expect(decide(threads(), f, v).demote).toBe(true);
  });

  test("ballots that also confirm the omitted-criterion wordings read CLEAN, with all five findings reported", () => {
    const text = threads();
    const payload = JSON.stringify({ [AI_REVIEW_VERDICT_KEY]: "BLOCK", [AI_REVIEW_FINDINGS_KEY]: round8 });
    const r = readAiReviewFindings(payload, undefined, null, null, undefined, null, splitDemotionFromThreads(text, ACCOUNT, lineText, confirming(everything)));
    expect(r.outcome).toBe("CLEAN");
    const shown = r.detail.join("\n");
    round8.forEach((_, i) => expect(shown).toContain(`finding ${i} (digest UNMEASURED) is held by an open issue`));
    // and the same ballots on main's reading: findings 1-3 are held only through the digest
    for (const f of [om1, om2, om3]) {
      const d = decide(text, f, confirming(everything));
      expect(d.demote).toBe(true);
      expect(d.reason).toContain("split to #4352");
    }
  });

  test("a dissent, a throw or a non-true answer on the one digest key blocks, and the reason names the digest", () => {
    const only = (key: string) => (f: string, held: string) => everything(f, held) && held === key;
    // one digest key confirmed is enough; the other's dissent is not asked about
    expect(decide(threads(), om1, confirming(only(summaryOf(omA)))).demote).toBe(true);
    const dissent = decide(threads(), om1, confirming(() => false));
    expect(dissent.demote).toBe(false);
    expect(dissent.reason).toContain(dA);
    const thrown = decide(threads(), om2, () => {
      throw new Error("no ballot");
    });
    expect(thrown.demote).toBe(false);
    expect(thrown.reason).toContain(dA);
    const yes = decide(threads(), om3, (() => "yes") as unknown as (f: unknown, k: string) => boolean);
    expect(yes.demote).toBe(false);
    expect(yes.reason).toContain(dB);
  });

  test("a key the thread holds is not split by a digest that names another key, even beside a confirming verifier", () => {
    // thread T holds omA and omB; the only reply names omA's digest; the round raises omB word for word
    const text = JSON.stringify([
      { id: "T3", isResolved: false, body: [omA, omB].map(f => threadBody(f, keyOf(f))).join("\n\n---\n\n"), replies: [digestReply(dA)], issues },
    ]);
    const asked: Array<[string, string]> = [];
    const d = decide(text, omB, confirming(() => true, asked));
    expect(d.demote).toBe(false);
    expect(asked).toEqual([]);
    expect(sameFindingQueries(text, ACCOUNT, [omB], lineText as never)).toEqual([]);
    // control: the key the digest names is held by its own digest, and a reworded finding is asked against it
    expect(decide(text, omA).demote).toBe(true);
    expect(decide(text, om1, confirming(() => true)).demote).toBe(true);
  });

  test("a digest key weighed on a thread whose own-digest reply names a closed issue still earns its no-verifier note", () => {
    // the round's key is only recorded by a repeat-finding reply; its own digest names closed #10; omB's names open #11
    const repeat = {
      bot: false,
      login: "github-actions",
      body: `<!-- rungate:repeat-finding:v1 head=${"a".repeat(40)} round=2 keys=${Buffer.from(keyOf(om1), "utf8").toString("base64")} -->\nRaised again`,
    };
    const text = JSON.stringify([
      {
        id: "T4",
        isResolved: false,
        body: [omA, omB].map(f => threadBody(f, keyOf(f))).join("\n\n---\n\n"),
        replies: [repeat, reply(`split to #10 (finding ${findingId(keyOf(om1))}) (${FILE}:${LINE})`), digestReply(dB)],
        issues: { "10": { ...issues["4352"], state: "closed" }, "4352": issues["4352"] },
      },
    ]);
    const d = decide(text, om1);
    expect(d.demote).toBe(false);
    expect(d.reason).toContain(SPLIT_NO_VERIFIER_NOTE);
    expect(d.reason).toContain(dB);
  });

  test("the verifier group is asked each omitted-criterion wording against both digest keys, and nothing else", () => {
    const asked = sameFindingQueries(threads(), ACCOUNT, round8, lineText as never);
    const allowed = new Set([omA, omB, multiHeld].map(summaryOf));
    for (const q of asked) expect(allowed.has(q.heldSummary)).toBe(true);
    for (const f of [om1, om2, om3]) {
      for (const k of [omA, omB]) {
        expect(asked.some(q => q.summary === summaryOf(f) && q.threadKey === keyOf(k) && q.heldSummary === summaryOf(k))).toBe(true);
      }
    }
  });

  test("sameFindingQueries asks exactly the pairs the gate asks, for all five findings", () => {
    const text = threads();
    const gateAsked: Array<[string, string]> = [];
    const gate = splitDemotionFromThreads(text, ACCOUNT, lineText, confirming(() => false, gateAsked));
    for (const f of round8) gate(f);
    const queried = sameFindingQueries(text, ACCOUNT, round8, lineText as never).map((q): [string, string] => [q.summary, q.heldSummary]);
    const norm = (l: Array<[string, string]>) => [...new Set(l.map(p => p.join("\u0001")))].sort();
    expect(norm(gateAsked).length).toBeGreaterThan(0);
    expect(norm(queried)).toEqual(norm(gateAsked));
  });

  test("a key on the thread that no reply names is never asked", () => {
    const extra = mk("an unrelated point at the same line that nobody split");
    const text = threads({ extraKey: extra });
    const asked: Array<[string, string]> = [];
    decide(text, om1, confirming(() => true, asked));
    expect(asked.some(([, held]) => held === summaryOf(extra))).toBe(false);
    expect(asked.some(([, held]) => held === summaryOf(omA))).toBe(true);
    const queried = sameFindingQueries(text, ACCOUNT, [om1], lineText as never);
    expect(queried.some(q => q.heldSummary === summaryOf(extra))).toBe(false);
  });

  test("with no verifier the refusal carries the no-verifier note and the digest, so the replay runs the round in full", () => {
    // only the digest thread, so the first thread's own plain-reply note cannot stand in for the digest's
    const digestOnly = JSON.stringify(JSON.parse(threads()).slice(1));
    const d = decide(digestOnly, om1);
    expect(d.demote).toBe(false);
    expect(d.reason).toContain(SPLIT_NO_VERIFIER_NOTE);
    expect(d.reason).toContain(dB);
  });

  test("the reply is still read as before: another login, a closed issue or another author's issue holds nothing", () => {
    const v = confirming(everything);
    expect(decide(threads({ digestLogin: "someone-else" }), om1, v).demote).toBe(false);
    expect(decide(threads({ issuesOver: { "4352": { ...issues["4352"], state: "closed" } } }), om1, v).demote).toBe(false);
    expect(decide(threads({ issuesOver: { "4352": { ...issues["4352"], author: "someone-else" } } }), om1, v).demote).toBe(false);
    expect(decide(threads(), om1, v).demote).toBe(true);
  });
});
