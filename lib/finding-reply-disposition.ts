/**
 * lib/finding-reply-disposition.ts — what a person did with a review finding,
 * read from the first word of their reply (#3137).
 *
 * Anthropic measure a reviewer's noise "by watching what people do with the
 * comments", in four buckets: they fixed it, said it was wrong, said the
 * behaviour was intentional, or decided it didn't matter. Three of the four are
 * things a person says, so the reply is the only evidence there is, and this
 * module is the one place that reads it.
 *
 * ## The first word, and nothing past it
 *
 * Every AI-review thread ends by asking for one word first (`REPLY_CONVENTION`,
 * posted by `lib/ai-review-threads.ts`). The decider reads that word and stops.
 * Reading further is where a classifier starts reading discussion as a
 * disposition: "this is not wrong" contains a bucket word, and so does "valid,
 * fixed in a80ed9e19", which is a fix described without the convention. Both
 * are UNDECLARED. A reply that opens with no bucket word is counted apart, so
 * the buckets never absorb a reply nobody declared.
 *
 * The words were chosen so that no reply written before the convention lands
 * in a spoken bucket by accident. "Declined" is the obvious fourth word and was
 * refused for that reason: lanes here open replies with it both for "the
 * premise is false" and for "real, but not in this pull request", so reading it
 * as didn't-matter would fill that bucket from agent boilerplate.
 *
 * ## What it records, and what it does not
 *
 * What the person said they did, not whether the finding was right. A person
 * who replies **Wrong** to a true finding is still counted as having said it
 * was wrong.
 *
 * ## Who wrote the reply (#3146)
 *
 * The bucket is decided by the reply whatever its author, so the counts do not
 * move when a login is reclassified. `replyAuthorship` then says whether that
 * reply was a person's. GitHub returns nothing that tells a person's reply from
 * an agent's posted with the same token: a lane that replies as its operator
 * has the operator's login. So the logins agents post as are DECLARED, and a
 * reply is a person's only when its author is a `User` whose login is not one
 * of them. A `Bot`, a declared agent login, a reply with no author and a
 * reading given no declaration are never a person's. The rule may be wrong only
 * toward not crediting a person, because crediting one is what lets a noise
 * rate be printed as a human reading.
 */

/** The four buckets, in Anthropic's order. */
export type ReplyDisposition = "fixed" | "wrong" | "intentional" | "didnt-matter";

/** A reply that opens with no bucket word. */
export const UNDECLARED = "UNDECLARED";

/** A thread whose only comments are its opener's. */
export const UNANSWERED = "UNANSWERED";

/** Where one thread lands. */
export type ThreadDisposition = ReplyDisposition | typeof UNDECLARED | typeof UNANSWERED;

/** The word that opens a reply, lower-cased, and the bucket it names. */
const BUCKET_WORDS: Readonly<Record<string, ReplyDisposition>> = {
  fixed: "fixed",
  wrong: "wrong",
  intentional: "intentional",
  unimportant: "didnt-matter",
  // #4815: an edge case with no real impact, answered and put on the notes list. A person decided it
  // didn't matter, so it is the same bucket: CRC-M6's four stay four.
  noted: "didnt-matter",
};

/**
 * The line every finding thread ends with. It is the convention's only
 * statement: a test reads the bold words back out of it and asks the decider
 * which bucket each names, so the sentence and `BUCKET_WORDS` cannot drift.
 */
export const REPLY_CONVENTION =
  "_Start your reply with one word: **Fixed**, **Wrong** (the finding's premise is false), " +
  "**Intentional** (the behaviour is meant), **Unimportant** (true, and not worth acting on), " +
  "or **Noted** (a low-impact edge case: answered, put on the notes list, and nothing filed). " +
  "Then give your reason. The first word is how this review's noise is counted._";

/**
 * Leading space and markdown emphasis, then a run of letters. A word that only
 * starts with a bucket word ("Fixedly") is a different word: the letter run
 * ends where the word does.
 */
const FIRST_WORD = /^[\s*_]*([A-Za-z]+)/;

/**
 * The bucket a reply's first word names, or UNDECLARED. An own-key lookup:
 * "constructor" is a key every plain object inherits, and a reply opening with
 * it is not a bucket (review of #3138).
 */
export function replyDisposition(body: string): ReplyDisposition | typeof UNDECLARED {
  const word = FIRST_WORD.exec(body)?.[1]?.toLowerCase();
  return word !== undefined && Object.hasOwn(BUCKET_WORDS, word) ? BUCKET_WORDS[word]! : UNDECLARED;
}

/** One comment after a thread's first, as GitHub returns it. */
export interface ThreadReply {
  author: string | null;
  /**
   * GitHub's type for the author (`User`, `Bot`, `Mannequin`, ...), when the
   * source asked for it. Absent or null is not `User`.
   */
  authorType?: string | null;
  body: string;
}

/** Where a thread lands, and the reply that put it there. */
export interface ThreadDecision {
  disposition: ThreadDisposition;
  /** The reply whose first word named the bucket. Null for UNDECLARED and UNANSWERED. */
  decider: ThreadReply | null;
}

/**
 * Where a thread lands.
 *
 * A reply counts when it is not blank and its author is not the thread's
 * opener: the review answering itself is not a person answering it. With none,
 * the thread is UNANSWERED. Otherwise the LATEST reply whose first word names a
 * bucket decides, so a person who first said "Wrong" and later "Fixed" is read
 * as having fixed it, and a population line posted after "Fixed" does not
 * erase the fix. Replies that all name no bucket are UNDECLARED. The deciding
 * reply is returned beside the bucket, whoever wrote it (#3146).
 */
export function threadDecision(opener: string | null, replies: readonly ThreadReply[]): ThreadDecision {
  // A null opener is a deleted account, and null === null would drop every
  // other deleted account's reply as the opener's own (review of #3209).
  const answers = replies.filter(r => (opener === null || r.author !== opener) && r.body.trim() !== "");
  if (answers.length === 0) return { disposition: UNANSWERED, decider: null };
  for (let i = answers.length - 1; i >= 0; i--) {
    const bucket = replyDisposition(answers[i]!.body);
    if (bucket !== UNDECLARED) return { disposition: bucket, decider: answers[i]! };
  }
  return { disposition: UNDECLARED, decider: null };
}

/** Where a thread lands: `threadDecision`'s bucket, so the two can never disagree. */
export function threadDisposition(opener: string | null, replies: readonly ThreadReply[]): ThreadDisposition {
  return threadDecision(opener, replies).disposition;
}

/**
 * #4857: the digest a keyed reply names: `<Word> (finding <12 hex>)`, straight after the first word and its
 * emphasis. The split reply writes its digest after `split to #N` instead, so it never matches here: that reply
 * is the split gate's, and a thread's reading takes its word as a plain reply, as it always did.
 */
const NAMED_FINDING = /^[\s*_]*[A-Za-z]+[\s*_]*\(finding ([0-9a-f]{12})\)/i;

/** The lower-case digest of the one finding a reply answers, or null for a reply that answers the thread. */
export function replyNamedFinding(body: string): string | null {
  return NAMED_FINDING.exec(body)?.[1]?.toLowerCase() ?? null;
}

/** One finding's reading: `digest` is null for a finding no reply names. */
export interface FindingDecision extends ThreadDecision {
  digest: string | null;
}

/**
 * #4857: where each finding of a thread lands. `held` is the digests of the findings the thread's first
 * comment holds (empty when not known). A thread no reply names a finding on reads as `threadDecision`,
 * one row, whatever it holds. Otherwise there is one row per named finding the thread holds (any named
 * digest when `held` is empty), each under the LATEST reply that names it and carries a bucket word, then one
 * row per held finding no reply names, each read from the thread's plain replies alone: a keyed reply never
 * answers a finding it did not name.
 */
export function findingDecisions(opener: string | null, replies: readonly ThreadReply[], held: readonly string[] = []): FindingDecision[] {
  const heldSet = new Set(held.map(d => d.toLowerCase()));
  const counts = (d: string) => heldSet.size === 0 || heldSet.has(d);
  const answers = replies.filter(r => (opener === null || r.author !== opener) && r.body.trim() !== "");
  const named = new Map<string, ThreadDecision>();
  for (const r of answers) {
    const digest = replyNamedFinding(r.body);
    const bucket = replyDisposition(r.body);
    if (digest === null || !counts(digest) || bucket === UNDECLARED) continue;
    named.set(digest, { disposition: bucket, decider: r });
  }
  if (named.size === 0) return [{ digest: null, ...threadDecision(opener, replies) }];
  const plain = threadDecision(
    opener,
    replies.filter(r => replyNamedFinding(r.body) === null),
  );
  const unnamed = [...heldSet].filter(d => !named.has(d)).length;
  return [
    ...[...named].map(([digest, d]) => ({ digest, ...d })),
    ...Array.from({ length: unnamed }, () => ({ digest: null, ...plain })),
  ];
}

/** Who wrote a reply, as far as a reading can tell (#3146). */
export type ReplyAuthorship = "person" | "agent" | "unattributed";

/**
 * Whether a reply was a person's.
 *
 * `agentLogins` are the logins agents post as, compared case-insensitively
 * (GitHub logins are). `[]` declares that no agent posts as a user; `null`
 * means nobody declared it, so a person cannot be told from an agent and no
 * reply is a person's. Only a `User` can be a person: a `Bot` is an agent, and
 * a reply with no author or an author of any other type is unattributed.
 */
export function replyAuthorship(reply: ThreadReply, agentLogins: readonly string[] | null): ReplyAuthorship {
  const login = reply.author;
  if (login === null) return "unattributed";
  if (reply.authorType === "Bot") return "agent";
  if (agentLogins?.some(a => a.toLowerCase() === login.toLowerCase())) return "agent";
  if (agentLogins === null || reply.authorType !== "User") return "unattributed";
  return "person";
}
