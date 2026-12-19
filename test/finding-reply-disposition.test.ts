/**
 * #3137 — what a person did with a review finding, read from their reply.
 *
 * The four buckets are Anthropic's: they fixed it, said it was wrong, said the
 * behaviour was intentional, or decided it didn't matter. Three of the four are
 * things a person SAYS, so the only evidence is the reply, and the reply is
 * read by its first word and nothing else. Every case below either names a
 * reply that must land in a bucket or one that must not.
 *
 * The replies are copied from real threads on this repository's merged pull
 * requests (2026-11-30), so the UNDECLARED cases are what people here really
 * write, not invented edge cases.
 */
import { describe, expect, test } from "bun:test";

import { readThreadOutcomes, type FindingThread } from "../evals/ai-review-control/outcomes";
import {
  REPLY_CONVENTION,
  findingDecisions,
  replyNamedFinding,
  replyAuthorship,
  replyDisposition,
  threadDecision,
  threadDisposition,
  type ReplyDisposition,
} from "../lib/finding-reply-disposition";

const BOT = "github-actions";
const PERSON = "hornjason";

describe("#3137: the first word of a reply names its bucket", () => {
  test.each([
    ["Fixed in 6b9e70c41. `machine` now counts a hand-rolled script only in a document.", "fixed"],
    ["Wrong: `parse()` refuses an empty body at line 40, so the null cannot arrive here.", "wrong"],
    ["Intentional. The default is documented in the README's config table.", "intentional"],
    ["Unimportant: a typo in a comment nobody reads, and the file is deleted next week.", "didnt-matter"],
    ["Noted: an empty body is an edge case no caller sends; one line on the notes list.", "didnt-matter"],
  ] as const)("%s → %s", (body, bucket) => {
    expect(replyDisposition(body)).toBe(bucket);
  });

  test("case and markdown emphasis around the word do not change it", () => {
    expect(replyDisposition("fixed in abc")).toBe("fixed");
    expect(replyDisposition("**Wrong** — the guard is three lines up")).toBe("wrong");
    expect(replyDisposition("_Intentional_: see the ADR")).toBe("intentional");
    expect(replyDisposition("  UNIMPORTANT.")).toBe("didnt-matter");
  });

  test("a reply whose first word names no bucket is UNDECLARED", () => {
    // All five open real replies on this repo's threads.
    for (const body of [
      "Declined: older behaviour, outside #3027's two items.",
      "Valid, fixed in a80ed9e19.",
      "Not reachable: the caller filters nulls first.",
      "population: 3 sites, 3 defective — search: `grep -n resolve(`",
      "Agreed on the diagnosis, and declined here (round 4, AGENTS.md rule 5).",
      "Notedly an edge case, and a word that only starts with Noted is not the word.",
      "Noting the edge case here.",
    ]) {
      expect(replyDisposition(body), body).toBe("UNDECLARED");
    }
  });

  test("only the first word counts: a bucket word later in the reply is not a declaration", () => {
    // "Valid, fixed in" says a fix happened, and still does not open with the
    // word. Reading past the first word is where a classifier starts reading
    // discussion as a disposition; "this is not wrong" would land in WRONG.
    expect(replyDisposition("Valid, fixed in a80ed9e19.")).toBe("UNDECLARED");
    expect(replyDisposition("This is not wrong.")).toBe("UNDECLARED");
  });

  test("a word that only starts with a bucket word is not that word", () => {
    expect(replyDisposition("Fixedly the same as main.")).toBe("UNDECLARED");
    expect(replyDisposition("Wrongly flagged, maybe.")).toBe("UNDECLARED");
    expect(replyDisposition("Intentionally left as is.")).toBe("UNDECLARED");
  });

  test("review of #3138: a first word that names an inherited object key is UNDECLARED, not a bucket", () => {
    // "constructor" is the one all-letter, lower-case key every plain object
    // inherits, so it is the word a prototype lookup would answer.
    expect(replyDisposition("Constructor already validates this input.")).toBe("UNDECLARED");
    expect(threadDisposition(BOT, [{ author: PERSON, body: "Constructor is never null here." }])).toBe("UNDECLARED");
  });

  test("an empty reply is UNDECLARED, not a bucket", () => {
    expect(replyDisposition("")).toBe("UNDECLARED");
    expect(replyDisposition("   \n ")).toBe("UNDECLARED");
  });
});

describe("#3137: which reply decides a thread", () => {
  const reply = (body: string, author: string | null = PERSON) => ({ author, body });

  test("a thread nobody but its opener replied to is UNANSWERED, not UNDECLARED", () => {
    expect(threadDisposition(BOT, [])).toBe("UNANSWERED");
  });

  test("the opener answering itself is not a person replying", () => {
    expect(threadDisposition(BOT, [reply("Fixed in abc.", BOT)])).toBe("UNANSWERED");
  });

  test("review of #3209: when the opener's account is deleted, a deleted account's reply still answers", () => {
    // Both authors are null. null === null must not read as "the opener
    // answering itself", or the reply is dropped and the thread reads UNANSWERED.
    expect(threadDisposition(null, [reply("Fixed in abc.", null)])).toBe("fixed");
  });

  test("a blank reply is not a reply", () => {
    expect(threadDisposition(BOT, [reply("  ")])).toBe("UNANSWERED");
  });

  test("replies that all name no bucket make the thread UNDECLARED", () => {
    expect(threadDisposition(BOT, [reply("Declined at round 3."), reply("population: 1 sites, 1 defective")])).toBe(
      "UNDECLARED",
    );
  });

  test("the latest reply that names a bucket decides, so a changed mind is read", () => {
    expect(threadDisposition(BOT, [reply("Wrong: the guard is above."), reply("Fixed in def after all.")])).toBe("fixed");
  });

  test("a later reply that names no bucket does not erase an earlier one", () => {
    // The population line lanes post after a fix is the real instance.
    expect(threadDisposition(BOT, [reply("Fixed in fb098d3."), reply("population: 1 sites, 1 defective")])).toBe(
      "fixed",
    );
  });

  test("a bucket word from the opener does not decide over a person's undeclared reply", () => {
    expect(threadDisposition(BOT, [reply("Declined."), reply("Wrong, said the bot.", BOT)])).toBe("UNDECLARED");
  });
});

describe("#3137: the convention a thread states is the one the decider reads", () => {
  test("every word the convention names decides a bucket, and every bucket has a word (#4815: Noted shares didnt-matter)", () => {
    const words = [...REPLY_CONVENTION.matchAll(/\*\*([A-Za-z]+)\*\*/g)].map(m => m[1]!);
    const buckets = words.map(w => replyDisposition(`${w}: because.`));
    expect(words.length, "the convention names no word in bold").toBeGreaterThan(0);
    const all: ReplyDisposition[] = ["fixed", "wrong", "intentional", "didnt-matter"];
    expect([...new Set(buckets)].sort()).toEqual([...all].sort());
    expect(words).toContain("Noted");
    expect(replyDisposition("Noted: edge case")).toBe("didnt-matter");
  });
});

describe("#3146: who wrote the reply that decided a thread", () => {
  const reply = (body: string, author: string | null = PERSON, authorType: string | null = "User") => ({
    author,
    authorType,
    body,
  });

  test("the decider is the latest reply that names a bucket, so its author is the one credited", () => {
    const later = reply("Fixed in def after all.", "alice");
    const decision = threadDecision(BOT, [reply("Wrong: the guard is above."), later, reply("population: 1 sites")]);
    expect(decision.disposition).toBe("fixed");
    expect(decision.decider).toBe(later);
  });

  test("an UNDECLARED or UNANSWERED thread has no deciding reply", () => {
    expect(threadDecision(BOT, [reply("Declined at round 3.")])).toEqual({ disposition: "UNDECLARED", decider: null });
    expect(threadDecision(BOT, [])).toEqual({ disposition: "UNANSWERED", decider: null });
  });

  test("CONTROL: threadDisposition and threadDecision are one decider, so they cannot disagree", () => {
    const replies = [reply("Wrong: no producer."), reply("Declined.", BOT)];
    expect(threadDisposition(BOT, replies)).toBe(threadDecision(BOT, replies).disposition);
  });

  test("a User whose login is not one agents post as is a person", () => {
    expect(replyAuthorship(reply("Wrong.", "alice"), ["rungate-bot"])).toBe("person");
  });

  test("a login agents post as is never a person, however it is cased", () => {
    expect(replyAuthorship(reply("Wrong.", "Rungate-Bot"), ["rungate-bot"])).toBe("agent");
    expect(replyAuthorship(reply("Wrong.", "hornjason"), ["hornjason", "rungate-bot"])).toBe("agent");
  });

  test("a GitHub Bot is never a person, even when no agent login is listed", () => {
    expect(replyAuthorship(reply("Wrong.", "copilot", "Bot"), [])).toBe("agent");
  });

  test("with no agent logins declared, a User's reply is unattributed, never a person's", () => {
    // Absent is not empty: `[]` says no agent posts as a user here, and null
    // says nobody wrote that down, so a person cannot be told from an agent.
    expect(replyAuthorship(reply("Wrong.", "alice"), null)).toBe("unattributed");
    expect(replyAuthorship(reply("Wrong.", "alice"), [])).toBe("person");
  });

  test("a reply with no author, or an author of a type that is not User, is unattributed", () => {
    expect(replyAuthorship(reply("Wrong.", null), [])).toBe("unattributed");
    expect(replyAuthorship(reply("Wrong.", "ghost-import", "Mannequin"), [])).toBe("unattributed");
    expect(replyAuthorship({ author: "alice", body: "Wrong." }, [])).toBe("unattributed");
  });
});

// #4857: a reply that names a finding by its digest answers that finding alone, and the thread reads once per finding.
describe("#4857: a thread whose replies name findings by digest reads once per named finding", () => {
  const A = "aaaaaaaaaaaa";
  const B = "bbbbbbbbbbbb";
  const C = "cccccccccccc";
  const reply = (body: string, author: string | null = PERSON) => ({ author, body });

  test("replyNamedFinding reads `<Word> (finding <digest>)` and nothing else", () => {
    expect(replyNamedFinding(`Intentional (finding ${A}): meant`)).toBe(A);
    expect(replyNamedFinding(`**Unimportant** (finding ${B.toUpperCase()}): x`)).toBe(B);
    expect(replyNamedFinding("Intentional: meant")).toBeNull();
    // The split form names its digest after `split to #N`, and that reply is the gate's, not a word's.
    expect(replyNamedFinding(`Intentional: split to #9 (finding ${A}) (lib/x.ts:1): r`)).toBeNull();
    expect(replyNamedFinding("Intentional: see (finding aaaaaaaaaaaa) later")).toBeNull();
  });

  test("two findings, two keyed replies: one intentional and one didnt-matter", () => {
    const got = findingDecisions(BOT, [reply(`Intentional (finding ${A}): meant`), reply(`Unimportant (finding ${B}): meh`)], [A, B]);
    expect(got.map(d => [d.digest, d.disposition])).toEqual([
      [A, "intentional"],
      [B, "didnt-matter"],
    ]);
  });

  test("a finding no reply names takes the plain reply's reading, and a keyed reply never leaks into it", () => {
    const got = findingDecisions(BOT, [reply("Fixed in abc."), reply(`Wrong (finding ${B}): no producer`)], [A, B, C]);
    expect(got.map(d => [d.digest, d.disposition])).toEqual([
      [B, "wrong"],
      [null, "fixed"],
      [null, "fixed"],
    ]);
  });

  test("an unnamed finding with only keyed replies on the thread is UNANSWERED, not the keyed word", () => {
    const got = findingDecisions(BOT, [reply(`Intentional (finding ${A}): meant`)], [A, B]);
    expect(got.map(d => [d.digest, d.disposition])).toEqual([
      [A, "intentional"],
      [null, "UNANSWERED"],
    ]);
  });

  test("the latest reply naming a digest decides that finding", () => {
    const got = findingDecisions(BOT, [reply(`Wrong (finding ${A}): a`), reply(`Fixed (finding ${A}): b`)], [A]);
    expect(got.map(d => [d.digest, d.disposition])).toEqual([[A, "fixed"]]);
  });

  test("a digest the thread does not hold reads nothing", () => {
    const got = findingDecisions(BOT, [reply(`Wrong (finding ${C}): a`), reply("Fixed in abc.")], [A, B]);
    expect(got.map(d => d.disposition)).toEqual(["fixed"]);
  });

  test("a thread with only plain replies reads exactly as threadDecision, one row, however many findings it holds", () => {
    const replies = [reply("Wrong: no."), reply("Fixed in abc.")];
    expect(findingDecisions(BOT, replies, [A, B])).toEqual([{ digest: null, ...threadDecision(BOT, replies) }]);
    expect(findingDecisions(BOT, [], [A, B])).toEqual([{ digest: null, ...threadDecision(BOT, []) }]);
  });

  test("the opener's own keyed reply is not an answer", () => {
    const got = findingDecisions(BOT, [reply(`Fixed (finding ${A}): self`, BOT)], [A, B]);
    expect(got.map(d => d.disposition)).toEqual(["UNANSWERED"]);
  });

  test("readThreadOutcomes counts the two-finding thread as two findings, each under its own word", () => {
    const keyed: FindingThread = {
      id: "7/T0",
      openedAt: 0,
      opener: BOT,
      replies: [reply(`Intentional (finding ${A}): meant`), reply(`Unimportant (finding ${B}): meh`)],
      findingDigests: [A, B],
    };
    const run = readThreadOutcomes([keyed], "one keyed thread", []);
    expect([run.summary.intentional, run.summary.didntMatter, run.summary.population]).toEqual([1, 1, 2]);
    const plain = readThreadOutcomes([{ ...keyed, replies: [reply("Unimportant: both.")] }], "one plain thread", []);
    expect([plain.summary.didntMatter, plain.summary.population]).toEqual([1, 1]);
  });
});
