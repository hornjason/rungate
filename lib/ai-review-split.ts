/**
 * #3891 (CRC-N4, part 3 of #3887): a blocking finding the Decisions agent
 * split off into its own open issue stops blocking the pull request that
 * raised it, and is still re-reported.
 *
 * ## What counts as a split
 *
 * All four (a `carries` repeat of a finding whose own thread was split is the one bounded exception, see the #5001 paragraph below), read from the carry step's thread list:
 *
 * 1. the finding's own thread (matched by `carryKey`, the key the poster wrote
 *    into the thread) holds a reply saying `split to #N`;
 * 2. that reply's `login` is the pipeline account (`board.pipelineAccount`);
 *    anyone else's reply changes nothing, because a reply is free to write;
 * 3. #N is an issue (not a pull request), is `open`, and was opened by the
 *    pipeline account too (a pull request's author can write an issue, not
 *    be the account); and
 * 4. #N's body quotes the finding's `file:line`.
 *
 * "The finding's own thread" is the thread whose only key is this finding's
 * full `carryKey`. A reworded re-raise, or a finding sharing a thread with
 * another at one file:line, is not matched and keeps blocking unless a
 * `SameFindingVerifier` answers `true` for ANOTHER key that thread holds (never
 * the finding's own, which is trivially the same finding): a split reply cannot
 * otherwise be shown to be about it (#4062 Decisions rulings, #4089). That holds
 * for a thread SHARED by several keys too (#4356, the case #4089 left to the
 * production verifier), but only where every key on it has the finding's file
 * and line text, and then only when EVERY pair of keys on it is confirmed (the
 * finding against each other key, and those other keys against one another):
 * one denied or unanswered pair, or no verifier, and every key on it keeps
 * blocking. A reply that names a key by its digest (#4521) is read for that one key
 * the way a single-key thread's plain reply is: a finding reworded since, at the
 * same file and line text, is held when the verifier answers exactly `true` for
 * that digest-named key (#4634); the thread's other keys are not asked. A `carries` id selects a thread only beside a
 * `SameFindingVerifier` that confirms the finding is the same (#3979): an id the
 * reviewer asserts is not a verified identity (#3971 round 3 ruling), so with no
 * verifier, or one that throws or answers anything but `true`, it selects nothing, except on the bounded #5001 route in the next paragraph.
 *
 * One bounded exception (#5001, the Decisions ruling of 2026-12-20): a non-critical `carries` repeat
 * is held, whatever a `SameFindingVerifier` answers (it is not asked), when it is in the same file, within `REPEAT_NEAR_LINES` of a finding whose
 * own thread the pipeline account split to an open issue, and that issue's body quotes the EARLIER line.
 *
 * Anything short of all four (or of the #5001 exception's own bounds), and every way of failing to read one (no thread
 * list, no account configured, an issue the carry step could not fetch),
 * leaves the finding blocking, with the missing piece named in the reason.
 * That is the direction this gate is allowed to be wrong in.
 *
 * ## What it does not change
 *
 * CRC-N4 reads "a blocking finding is re-reported until it is fixed". The
 * finding stays in the report, is posted again on every round that raises it in different words (a verbatim repeat is suppressed upstream and shown as a repeat line), and reads as
 * blocking the round after #N closes. Only whether it blocks the verdict
 * moves, and only while #N is open.
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { anchorOnlyKey, carryKey, isRepeatMarkerAuthor, normaliseLineText, repeatKeysFromReplies } from "./ai-review-rounds";
import { threadKeysFrom } from "./ai-review-threads";
import {
  AI_REVIEW_FINDING_FIELDS,
  SPLIT_NO_VERIFIER_NOTE,
  type SplitDemotionDecision,
  type SplitDemotionGate,
} from "./scaffold/ai-review-findings";

/** `split to #N`, as the carry step's jq reads it. */
const SPLIT_TO = /split to #(\d+)/gi;

/**
 * #4521: the digest a split reply writes to name the one finding it splits, `(finding <12 hex>)` straight
 * after `split to #N`. The 12 hex are `findingId` of the key, so the reply is checked against the key itself.
 */
const FINDING_DIGEST = /^\s*\(finding ([0-9a-f]{12})\)/i;

/** The issues a set of replies names, and the text each owns (#4226). */
interface SplitScope {
  named: string[];
  replyTexts: Record<string, string[]>;
}

interface SplitThread {
  id: string | null;
  keys: string[];
  /** #4589: the keys the pipeline account's repeat-finding replies record, which are the round findings' own keys (a round re-raised the thread's finding in new words). */
  repeatKeys: string[];
  /** Issue numbers named by a pipeline-account reply that names no digest. */
  named: string[];
  /** #4226: the pipeline-account reply texts that name each issue, so a reply's own `file:line` can be read. */
  replyTexts: Record<string, string[]>;
  /** #4521: replies that name a digest, by lowercase digest: each is about the one key whose `findingId` it is. */
  digested: Record<string, SplitScope>;
  /** Whether any pipeline-account reply names an issue, digest or not. */
  anyNamed: boolean;
  issues: Record<string, { state?: unknown; body?: unknown; author?: unknown; pullRequest?: unknown }>;
}

/**
 * #3971: a finding's stable id, a pure function of the `carryKey` its thread
 * was posted under (first 12 hex of its sha256). The carry step prints it on
 * each carried finding and the reviewer copies it into `carries` when it
 * re-raises that finding in new words; the thread's own key hashes to the same
 * id however the summary is worded later. The jq in the carry step
 * (`carry_id`) computes the same value, bound by test/ai-review-carry-forward.test.ts.
 */
export function findingId(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

const FINDING_ID = /^[0-9a-f]{12}$/;

/** #5001: how far from an earlier, split finding a `carries` repeat of it may sit and still be held (fleetglass run 50589176380's were 1 to 2 off). */
export const REPEAT_NEAR_LINES = 3;

/** ADR-052 decision 6: a `critical` finding stays with the owner, so no repeat route holds it. */
function isCritical(finding: unknown): boolean {
  const s = (finding as Record<string, unknown> | null)?.[AI_REVIEW_FINDING_FIELDS.severity];
  return typeof s === "string" && s.trim().toLowerCase() === "critical";
}

/**
 * #5001: the line(s) the earlier finding (thread key `held`) cited, recovered when it is in `file` and within
 * REPEAT_NEAR_LINES of the re-raise's `line`. A key built on the cited line's text (`t:`) names no number, so each
 * line in range is read through `lineTextFor` and kept when its text is the key's; a key built on a number
 * (`n:`, the line was unreadable) names it. Another file, or nothing in range, returns `[]`.
 */
function earlierLines(
  held: string,
  key: string,
  file: string,
  line: number,
  lineTextFor: (finding: never) => string | undefined,
  finding: unknown,
): number[] {
  const h = held.split("\u0000");
  const k = key.split("\u0000");
  if (h.length !== 3 || k.length !== 3 || h[0] !== k[0] || h[1] === undefined) return [];
  const anchor = h[1];
  if (anchor.startsWith("n:")) {
    const n = Number(anchor.slice(2));
    return anchor.length > 2 && Number.isInteger(n) && Math.abs(n - line) <= REPEAT_NEAR_LINES ? [n] : [];
  }
  if (!anchor.startsWith("t:") || anchor === "t:") return [];
  const out: number[] = [];
  for (let l = Math.max(1, line - REPEAT_NEAR_LINES); l <= line + REPEAT_NEAR_LINES; l++) {
    try {
      if (normaliseLineText(lineTextFor({ ...(finding as object), file, line: l } as never)) === anchor.slice(2)) out.push(l);
    } catch {
      // a line that cannot be read is not the earlier one
    }
  }
  // The same text on more than one line in range cannot say which was the earlier finding: it keeps blocking.
  return out.length === 1 ? out : [];
}

/**
 * #4634: the keys a thread's digest replies name, each with its digest: a key the thread's body holds, or one a
 * repeat-finding reply recorded (#4589), whose `findingId` a reply wrote after `split to #N`.
 */
function digestNamedKeys(thread: SplitThread): Array<{ key: string; digest: string }> {
  const out: Array<{ key: string; digest: string }> = [];
  for (const key of new Set([...thread.keys, ...thread.repeatKeys])) {
    const digest = findingId(key);
    if (thread.digested[digest] !== undefined) out.push({ key, digest });
  }
  return out;
}

/**
 * #3979: whether `finding`, re-raised in new words, is the finding whose thread
 * was posted under `threadKey`. A check a reviewer cannot fake: it never reads
 * the finding's own `carries` claim as an answer, and the gate takes only the
 * exact value `true`. Wording-similarity is not a verifier (#3586 ruling, #3971
 * round 3). `sameFindingVerifierFromBallots` (#4106) is the production one, and
 * it is passed only where `AI_REVIEW_SAME_FINDING_BALLOT_DIR` names a ballot
 * directory; the generated ai-review-run and ai-review-threads steps set it
 * (#4196), and it stays inert until the ledger pin carries `same-finding-pairs`.
 */
export type SameFindingVerifier = (finding: unknown, threadKey: string) => boolean;

/** Names the ballot directory `sameFindingVerifierFromBallots` reads (#4106); unset, none is passed. */
export const SAME_FINDING_BALLOT_DIR_VAR = "AI_REVIEW_SAME_FINDING_BALLOT_DIR";

/** Equal to `VERIFIER_GROUP_SIZE` in `lib/finding-jury.ts` (a test binds them; this file imports nothing from the jury). */
export const SAME_FINDING_GROUP_SIZE = 3;

/**
 * #4106: the production `SameFindingVerifier`, read from a ballot directory the
 * review run's verifier group wrote (named by `SAME_FINDING_BALLOT_DIR_VAR`;
 * unset, no verifier is passed and nothing is demoted by it).
 *
 * One file per verifier, `{ "pairs": [{ "file", "summary", "threadKey", "same" }] }`.
 * It answers `true` only when EXACTLY `SAME_FINDING_GROUP_SIZE` files are there,
 * each parses, and each carries at least one pair for this finding's file and
 * summary against this thread key with every such pair `same === true`. The pair
 * is the identity: a ballot written for a reworded A says nothing about a
 * different defect B whose summary differs. Anything else (no directory, a
 * missing, extra or unreadable file, a dissent, no pair, `"true"` for `true`) is
 * `false`, so the finding keeps blocking: the direction this gate may be wrong in.
 *
 * Two limits, stated rather than hidden. The pair is (file, summary, thread key),
 * which is what the verifiers were shown, so a different defect raised under a
 * summary word-for-word equal to a voted-same one is not told apart. And the files
 * are counted, not authenticated: three copies of one file read as three voters,
 * so the directory must be written only by the verifier group's own invocations
 * and sit where neither the pull request's author nor the reviewer can write
 * (the step that sets the variable owes that; it is slice 2 of #4106).
 */
export function sameFindingVerifierFromBallots(dir: string | undefined): SameFindingVerifier | undefined {
  if (dir === undefined || dir === "") return undefined;
  type Pair = { file?: unknown; summary?: unknown; threadKey?: unknown; same?: unknown };
  const ballots: Pair[][] | null = (() => {
    try {
      // Every `.json` entry counts whatever its case (#4196): a `verifier-4.JSON` is a
      // fourth voter, and a filter that skipped it would read the group as three.
      const files = readdirSync(dir).filter(n => n.toLowerCase().endsWith(".json")).sort();
      if (files.length !== SAME_FINDING_GROUP_SIZE) return null;
      return files.map(n => {
        const parsed: unknown = JSON.parse(readFileSync(join(dir, n), "utf8"));
        const pairs = (parsed as { pairs?: unknown } | null)?.pairs;
        if (!Array.isArray(pairs)) throw new Error("no pairs list");
        return pairs.filter((p): p is Pair => p !== null && typeof p === "object");
      });
    } catch {
      return null; // unreadable is never a ballot that agreed
    }
  })();
  return (finding: unknown, threadKey: string): boolean => {
    if (ballots === null) return false;
    const f = finding as { file?: unknown; summary?: unknown };
    if (typeof f?.file !== "string" || typeof f?.summary !== "string") return false;
    return ballots.every(pairs => {
      const mine = pairs.filter(p => p.file === f.file && p.summary === f.summary && p.threadKey === threadKey);
      return mine.length > 0 && mine.every(p => p.same === true);
    });
  };
}

/** One question the verifier group is asked: is `file`/`summary` the finding the thread `threadKey` holds? */
export interface SameFindingQuery {
  file: string;
  summary: string;
  threadKey: string;
  /** The summary the held thread's finding was posted under: the key's third part. */
  heldSummary: string;
}

/**
 * #4196: the questions `sameFindingVerifierFromBallots` can only answer if a
 * ballot holds them. For each finding, every thread `splitDemotionFromThreads`
 * would put to its verifier: a thread (single-key, or shared where every key
 * sits at the finding's file and line text, #4356) with an open pipeline-account
 * `split to #N` reply, not the finding's own key, whose file and line text equal
 * the finding's (#4089), or whose id the finding's `carries` names (#3979). One
 * selection rule in one place is not possible (the gate selects inline), so a
 * test asks both and compares.
 *
 * A finding with no key, a list that cannot be read, or no account asks nothing.
 */
export function sameFindingQueries(
  text: string | null,
  pipelineAccount: string | null,
  findings: readonly unknown[],
  lineTextFor: (finding: never) => string | undefined,
): SameFindingQuery[] {
  if (pipelineAccount === null || pipelineAccount.trim() === "") return [];
  const threads = splitThreads(text, pipelineAccount);
  if (typeof threads === "string") return [];
  const out: SameFindingQuery[] = [];
  for (const finding of findings) {
    const f = finding as { file?: unknown; summary?: unknown; carries?: unknown };
    if (typeof f?.file !== "string" || typeof f?.summary !== "string") continue;
    const key = carryKey(finding, lineTextFor(finding as never));
    if (key === null) continue;
    const anchor = anchorOnlyKey(key);
    for (const thread of threads) {
      // #4634: a key a digest reply names is asked at this finding's file and line text, and only that key.
      if (anchor !== null && !thread.keys.includes(key)) {
        for (const { key: held } of digestNamedKeys(thread)) {
          if (held === key || anchorOnlyKey(held) !== anchor) continue;
          if (out.some(q => q.file === f.file && q.summary === f.summary && q.threadKey === held)) continue;
          out.push({ file: f.file, summary: f.summary, threadKey: held, heldSummary: held.split("\u0000")[2] ?? "" });
        }
      }
      if (thread.named.length === 0) continue;
      // #4356: a shared thread is asked about key by key, and only where every key on it sits at the finding's file and line text.
      const sameAnchor = anchor !== null && thread.keys.every(k => anchorOnlyKey(k) === anchor);
      const single = thread.keys.length === 1;
      for (const held of thread.keys) {
        if (held === key) continue;
        const byAnchor = sameAnchor;
        const byId = single && typeof f.carries === "string" && FINDING_ID.test(f.carries) && findingId(held) === f.carries;
        if (!byAnchor && !byId) continue;
        if (out.some(q => q.file === f.file && q.summary === f.summary && q.threadKey === held)) continue;
        out.push({ file: f.file, summary: f.summary, threadKey: held, heldSummary: held.split("\u0000")[2] ?? "" });
      }
      // The gate also asks, on a shared thread, every pair among the OTHER keys, in both
      // directions (#4356 round 4); without those ballots a thread of three keys never clears.
      if (sameAnchor && !single) {
        const others = thread.keys.filter(k => k !== key);
        for (const held of others) {
          const summary = held.split("\u0000")[2] ?? "";
          if (out.some(q => q.file === f.file && q.summary === summary && q.threadKey === key)) continue;
          out.push({ file: f.file, summary, threadKey: key, heldSummary: key.split("\u0000")[2] ?? "" });
        }
        for (const a of others) {
          for (const b of others) {
            if (a === b) continue;
            const summary = a.split("\u0000")[2] ?? "";
            if (out.some(q => q.file === f.file && q.summary === summary && q.threadKey === b)) continue;
            out.push({ file: f.file, summary, threadKey: b, heldSummary: b.split("\u0000")[2] ?? "" });
          }
        }
      }
    }
  }
  return out;
}

/** One line of the evidence: what one verifier voted on one (file, summary, threadKey) pair. */
export interface SameFindingPairVote {
  ballot: string;
  file: unknown;
  summary: unknown;
  threadKey: unknown;
  same: unknown;
}

/**
 * Every pair every ballot in `dir` voted on, in file order, for the pair-listing
 * script. Reads the same entries the reader counts (case-blind). An unreadable
 * file is reported, not skipped: a listing that hid it would read as a smaller group.
 */
export function listSameFindingPairs(dir: string): { votes: SameFindingPairVote[]; unreadable: string[] } {
  const votes: SameFindingPairVote[] = [];
  const unreadable: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter(x => x.toLowerCase().endsWith(".json")).sort();
  } catch {
    unreadable.push(dir);
  }
  for (const n of names) {
    try {
      const pairs = (JSON.parse(readFileSync(join(dir, n), "utf8")) as { pairs?: unknown } | null)?.pairs;
      if (!Array.isArray(pairs)) throw new Error("no pairs list");
      for (const p of pairs) {
        if (p === null || typeof p !== "object") continue;
        const q = p as Record<string, unknown>;
        votes.push({ ballot: n, file: q.file, summary: q.summary, threadKey: q.threadKey, same: q.same });
      }
    } catch {
      unreadable.push(n);
    }
  }
  return { votes, unreadable };
}

function sameLogin(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** The issue numbers a reply body names with `split to #N`. */
export function splitTargets(body: unknown): string[] {
  if (typeof body !== "string") return [];
  return [...body.matchAll(SPLIT_TO)].map(m => String(m[1]));
}

/**
 * Whether `body` quotes `file:line` with the line standing alone (`:12` is not
 * `:123`), or a range `file:a-b` with a <= line <= b (#4062: `:516-521` quotes
 * `:519`). A range's ends are read whole, so `:5-6` does not quote line 60.
 */
export function quotesFileLine(body: string, file: string, line: number): boolean {
  const needle = `${file}:`;
  for (let at = body.indexOf(needle); at !== -1; at = body.indexOf(needle, at + 1)) {
    const before = at === 0 ? "" : body.charAt(at - 1);
    // The file may not run on at the front: `lib/a.ts` is not `xlib/a.ts`.
    if (/[A-Za-z0-9_.\/-]/.test(before)) continue;
    const m = /^(\d+)(?:-(\d+))?(?!\d)/.exec(body.slice(at + needle.length));
    if (m === null) continue;
    const first = Number(m[1]);
    const last = m[2] === undefined ? first : Number(m[2]);
    // A digit run too long to be a line number is no quote (it would read as Infinity).
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) continue;
    if (first <= line && line <= last) return true;
  }
  return false;
}

function splitThreads(text: string | null, pipelineAccount: string): SplitThread[] | string {
  if (text === null || text === "") return "the review-thread list was not read";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "the review-thread list could not be parsed";
  }
  if (!Array.isArray(parsed)) return "the review-thread list is not a list";
  const threads: SplitThread[] = [];
  for (const t of parsed) {
    if (t === null || typeof t !== "object") continue;
    const node = t as { id?: unknown; body?: unknown; replies?: unknown; issues?: unknown };
    const keys = threadKeysFrom(node.body);
    if (keys.length === 0) continue;
    const named: string[] = [];
    const replyTexts: Record<string, string[]> = {};
    const digested: Record<string, SplitScope> = {};
    let anyNamed = false;
    const markerBodies: string[] = [];
    if (Array.isArray(node.replies)) {
      for (const r of node.replies) {
        if (r === null || typeof r !== "object") continue;
        const reply = r as { body?: unknown; login?: unknown };
        if (typeof reply.login === "string" && typeof reply.body === "string" && isRepeatMarkerAuthor(reply.login, pipelineAccount)) markerBodies.push(reply.body);
        if (typeof reply.login !== "string" || !sameLogin(reply.login, pipelineAccount)) continue;
        if (typeof reply.body !== "string") continue;
                // Each `split to #N` owns the text up to the next one, so a reply that
        // names two issues does not hand each the other's quote.
        const marks = [...reply.body.matchAll(SPLIT_TO)];
        marks.forEach((m, i) => {
          const n = String(m[1]);
          anyNamed = true;
          const text = (reply.body as string).slice(m.index ?? 0, marks[i + 1]?.index ?? undefined);
          const rest = text.slice(m[0].length);
          const digest = FINDING_DIGEST.exec(rest)?.[1]?.toLowerCase();
          // #4521: a reply naming a digest is about that one key and is read apart from the plain ones; a
          // digest no key on the thread has is never read as a plain reply, so it demotes nothing.
          const scope: SplitScope =
            digest === undefined ? { named, replyTexts } : (digested[digest] ??= { named: [], replyTexts: {} });
          if (!scope.named.includes(n)) scope.named.push(n);
          (scope.replyTexts[n] ??= []).push(text);
        });
      }
    }
    const issues =
      node.issues !== null && typeof node.issues === "object" && !Array.isArray(node.issues)
        ? (node.issues as SplitThread["issues"])
        : {};
    threads.push({ id: typeof node.id === "string" ? node.id : null, keys, repeatKeys: repeatKeysFromReplies(markerBodies).all, named, replyTexts, digested, anyNamed, issues });
  }
  return threads;
}

/**
 * The gate. `pipelineAccount` is `board.pipelineAccount`; `null` (none named)
 * demotes nothing. `lineTextFor` is the one the suppression gate reads, so a
 * finding is keyed here exactly as it was keyed when its thread was posted.
 */
export function splitDemotionFromThreads(
  text: string | null,
  pipelineAccount: string | null,
  lineTextFor: (finding: never) => string | undefined,
  verifier?: SameFindingVerifier,
): SplitDemotionGate {
  return (finding: unknown): SplitDemotionDecision => {
    if (pipelineAccount === null || pipelineAccount.trim() === "") {
      return { demote: false, reason: "no pipeline account is configured (board.pipelineAccount), so no reply is trusted as a split" };
    }
    const f = finding as { file?: unknown; line?: unknown };
    if (typeof f?.file !== "string" || typeof f?.line !== "number" || !Number.isInteger(f.line)) {
      return { demote: false, reason: "the finding cites no file:line to look for in an issue" };
    }
    const key = carryKey(finding, lineTextFor(finding as never));
    if (key === null) return { demote: false, reason: "the finding has no key to find its thread by" };
    const threads = splitThreads(text, pipelineAccount);
    if (typeof threads === "string") return { demote: false, reason: threads };
    // The full key, and only on a thread that holds this finding alone. A thread
    // shared by several keys is put to the verifier below (#4356), never taken
    // by key alone. A `carries` id is added below only where a verifier
    // confirms it (#3979).
    const mine: Array<{ thread: SplitThread; byId: string | null; byCheck?: true; byDigest?: string; byDigestCheck?: string; quoteLines?: number[]; byRepeat?: string }> = threads
      .filter(t => t.keys.length === 1 && t.keys[0] === key)
      .map(thread => ({ thread, byId: null }));
    // #4521: a reply that writes `(finding <digest>)` names the one key whose `findingId` that is. It selects a
    // thread for THIS key only when this key is on it and the digest is its own: no verifier is needed, since the
    // reply says which finding it split, and the thread's other keys are untouched by it. The view carries only
    // that digest's replies, so a plain reply beside it neither lends nor borrows a split.
    const ownDigest = findingId(key);
    for (const thread of threads) {
      const scope = thread.digested[ownDigest];
      // #4589: or the key a repeat-finding reply recorded for a round that re-raised the thread's finding in new words.
      if (scope === undefined || !(thread.keys.includes(key) || thread.repeatKeys.includes(key))) continue;
      mine.push({ thread: { ...thread, named: scope.named, replyTexts: scope.replyTexts }, byId: null, byDigest: ownDigest });
    }
    // #4089: an earlier round's thread at this finding's file and line text
    // (`anchorOnlyKey` equal) is selected only where the verifier answers
    // exactly `true` for a key it holds. A thread SHARED with other finding
    // keys is put to it too (#4356), key by key, when all its keys sit at this
    // anchor. A reply on such a thread cannot be shown to name this finding
    // without that check (#4062 rulings); with no verifier, a
    // verifier that throws, or any other answer, nothing is selected.
    const anchor = anchorOnlyKey(key);
    // #4356: a thread SHARED by several keys is put to the verifier only where
    // EVERY key on it sits at this finding's file and line text; one key
    // elsewhere and the thread is never selected. `notSelected` collects why a
    // shared thread kept this finding blocking, for the reason line (#4340).
    const notSelected: string[] = [];
    if (verifier !== undefined) {
      const { carries: _claim, ...unclaimed } = finding as Record<string, unknown>;
      for (const thread of threads) {
        if (mine.some(m => m.thread === thread)) continue;
        // #4634: a thread with no plain reply demotes nothing here (the loop below reads `named`); the digest pass asks about it.
        if (thread.named.length === 0) continue;
        if (anchor === null || !thread.keys.every(k => anchorOnlyKey(k) === anchor)) continue;
        // Never the finding's OWN key: it is trivially the same finding, so a
        // verifier would vouch for the thread against a reply that may have
        // split a different finding in it (as the `carries` path below also
        // excludes `held === key`).
        const heldKeys = thread.keys.filter(k => k !== key);
        if (heldKeys.length === 0) continue;
        // Every other key on the thread must be confirmed as this finding: a
        // reply cannot say which key it split, so one confirmed rewording beside
        // a different defect (A1, A2, B) would otherwise demote an unsplit key.
        let confirmed = true;
        for (const held of heldKeys) {
          try {
            if (verifier(unclaimed, held) !== true) confirmed = false;
            // And the reverse ballot, as the held-pair loop asks it: the held
            // key's finding put against THIS finding's key must also answer
            // exactly `true`; a held key that does not reproduce leaves it
            // unconfirmed (#4356 round 4).
            if (confirmed && thread.keys.length > 1) {
              const h = findingFromThreadKey(held, f.file as string, f.line as number);
              if (!("finding" in h) || verifier(h.finding, key) !== true) confirmed = false;
            }
          } catch {
            confirmed = false; // a check that throws confirms nothing
          }
        }
        // And every pair AMONG the other keys, for the same reason: with R1~R2 and
        // R1~R3 confirmed but R2~R3 denied the thread is mixed, and the gate
        // demotes nothing on it (#4356 round 3). A pair is confirmed when the
        // verifier answers exactly `true` in BOTH directions; a key that does
        // not reproduce, a throw or no ballot leaves it unconfirmed.
        for (let i = 0; confirmed && i < heldKeys.length; i++) {
          for (let j = i + 1; confirmed && j < heldKeys.length; j++) {
            const a = findingFromThreadKey(heldKeys[i]!, f.file as string, f.line as number);
            const b = findingFromThreadKey(heldKeys[j]!, f.file as string, f.line as number);
            let pair = false;
            try {
              pair =
                "finding" in a && "finding" in b &&
                verifier(a.finding, heldKeys[j]!) === true &&
                verifier(b.finding, heldKeys[i]!) === true;
            } catch {
              pair = false; // a check that throws confirms nothing
            }
            if (!pair) confirmed = false;
          }
        }
        if (confirmed) mine.push({ thread, byId: null, byCheck: true });
        else if (thread.named.length > 0) {
          // #4416: a single-key thread is named too; fleetglass #783 round 12 was refused on one and the reason said nothing of it.
          // #4720: on a shared thread, name the one reply that gets past this refusal: the digest form (#4521) with THIS key's
          // digest, unless a digest reply already named it (that failure keeps its own text, below).
          const digestRoute =
            thread.keys.length > 1 && (thread.keys.includes(key) || thread.repeatKeys.includes(key)) && thread.digested[ownDigest] === undefined
              ? `; reply split to #${thread.named[0]} (finding ${ownDigest}) on that thread to split this one key`
              : "";
          notSelected.push(`thread ${thread.id ?? "(unnamed)"}: the same-finding check did not confirm this finding is ${thread.keys.length === 1 ? "the one finding the thread holds" : `the one the thread's other ${heldKeys.length} key(s) hold`} (not confirmed)${digestRoute}`);
        }
      }
    } else if (anchor !== null) {
      for (const thread of threads) {
        // #4437: a thread already selected (own key, or named by digest; the digest entry is a copy sharing `keys`) kept nothing blocking, so it earns no note.
        if (mine.some(m => m.thread.keys === thread.keys)) continue;
        if (thread.named.length > 0 && thread.keys.every(k => anchorOnlyKey(k) === anchor)) {
          notSelected.push(`thread ${thread.id ?? "(unnamed)"} holds ${thread.keys.length} key(s) at this file and line text, and ${SPLIT_NO_VERIFIER_NOTE}, so none is demoted (no verifier)`);
        }
      }
    }
    // #4634: a reworded re-raise of a finding a digest reply split. The digest says which key the reply split, so the
    // forward ballot for that one key is the whole question (#4089's single-key reading); the thread's other keys are
    // not asked. With no verifier the refusal carries the no-verifier note, so the #4567 replay runs the round in full.
    let digestWeighed = false;
    if (anchor !== null) {
      const { carries: _claim2, ...unclaimed2 } = finding as Record<string, unknown>;
      for (const thread of threads) {
        // A key the thread holds was posted as its own finding: a digest naming ANOTHER key does not split it, and
        // the reverse and pairwise ballots a shared thread needs (#4356) are not asked here. It keeps blocking.
        if (thread.keys.includes(key)) continue;
        for (const { key: held, digest } of digestNamedKeys(thread)) {
          if (held === key || anchorOnlyKey(held) !== anchor) continue;
          const scope = thread.digested[digest]!;
          digestWeighed = true;
          if (verifier === undefined) {
            notSelected.push(`thread ${thread.id ?? "(unnamed)"}: the reply's digest ${digest} names a key at this file and line text, and ${SPLIT_NO_VERIFIER_NOTE}, so none is demoted (no verifier)`);
            continue;
          }
          let confirmed = false;
          try {
            confirmed = verifier(unclaimed2, held) === true;
          } catch {
            confirmed = false; // a check that throws confirms nothing
          }
          if (confirmed) mine.push({ thread: { ...thread, named: scope.named, replyTexts: scope.replyTexts }, byId: null, byDigestCheck: digest });
          else notSelected.push(`thread ${thread.id ?? "(unnamed)"}: the same-finding check did not confirm this finding is the one the reply's digest ${digest} names (not confirmed)`);
        }
      }
    }
    // #3979: a `carries` id selects a thread only beside a verifier, and only
    // one that answers exactly `true` for THIS thread's key. The id alone is
    // the reviewer's assertion; no verifier supplied, or one that throws,
    // selects nothing.
    const carries = (finding as { carries?: unknown }).carries;
    if (verifier !== undefined && typeof carries === "string" && FINDING_ID.test(carries)) {
      for (const thread of threads) {
        const held = thread.keys[0];
        if (thread.keys.length !== 1 || held === undefined || held === key || mine.some(m => m.thread === thread)) continue;
        if (findingId(held) !== carries) continue;
        let confirmed = false;
        try {
          // The verifier is handed the finding without its `carries` claim, so
          // it cannot read the reviewer's assertion back as an answer.
          const { carries: _asserted, ...withoutClaim } = finding as Record<string, unknown>;
          confirmed = verifier(withoutClaim, held) === true;
        } catch {
          confirmed = false;
        }
        if (confirmed) mine.push({ thread, byId: carries });
      }
    }
    // #5001: a `carries` repeat of a finding whose own thread was split, re-raised within REPEAT_NEAR_LINES of it.
    // Held whatever a SameFindingVerifier answers, because it is not asked: the id alone is the reviewer's assertion (#3971), so it is bounded by file, distance, the split's
    // own reply and a non-critical severity instead. Narrows #3971 and #3979 by the Decisions ruling on #5001.
    if (typeof carries === "string" && FINDING_ID.test(carries) && !isCritical(finding)) {
      for (const thread of threads) {
        for (const held of new Set([...thread.keys, ...thread.repeatKeys])) {
          if (held === key || findingId(held) !== carries) continue;
          // The reply that split the earlier finding is its own: a digest reply naming it, or a plain one on a thread that holds it alone.
          const scope = thread.digested[carries];
          const own = scope !== undefined
            ? { named: scope.named, replyTexts: scope.replyTexts }
            : thread.keys.length === 1 && thread.keys[0] === held ? { named: thread.named, replyTexts: thread.replyTexts } : null;
          if (own === null || own.named.length === 0) continue;
          const lines = earlierLines(held, key, f.file, f.line, lineTextFor, finding);
          if (lines.length === 0) continue;
          mine.push({ thread: { ...thread, ...own }, byId: null, byRepeat: carries, quoteLines: lines });
        }
      }
    }
    // #4340: a split reply on any thread holding this key (alone or shared) or
    // on a thread selected above is a split ATTEMPT; the caller prints the
    // reason of a refused one.
    const splitReplied =
      digestWeighed ||
      threads.some(t => t.anyNamed && (t.keys.includes(key) || t.repeatKeys.includes(key))) || mine.some(m => m.thread.named.length > 0);
    // #4437: one text for both refusals, so a single-key thread that misses never hides a shared thread that kept the key blocking.
    const shared = notSelected.length === 0 ? "" : `; on a shared thread this key stays blocking: ${notSelected.join("; ")}`;
    if (mine.length === 0) {
      return { demote: false, reason: `no thread carries this finding's key alone${shared}`, splitReplied };
    }
    // #4903: a segment that names this finding's digest, on an issue that would hold it, but quotes no file:line of
    // its own (and whose body does not either) demotes nothing; say so, so the silence ends. A later segment never
    // borrows an earlier one's line ("at the same line"): prose is named, not parsed (P-072).
    const unquoted: string[] = [];
    for (const { thread, byId, byCheck, byDigest, byDigestCheck, quoteLines, byRepeat } of mine) {
      for (const n of thread.named) {
        const issue = thread.issues[n];
        if (issue === undefined) continue;
        if (issue.state !== "open" || issue.pullRequest === true || typeof issue.body !== "string") continue;
        if (typeof issue.author !== "string" || !sameLogin(issue.author, pipelineAccount)) continue;
        // #4226: the body is written against main, the reply against the PR head,
        // so either may carry the finding's file:line. Same account wrote both.
        // #5001: a repeat is held by the issue quoting the EARLIER finding's line, which the re-raise's own line is not.
        const quoted = quoteLines ?? [f.line];
        const bodyQuotes = quoted.some(l => quotesFileLine(issue.body as string, f.file as string, l));
        const replyQuotes = quoteLines === undefined && (thread.replyTexts[n] ?? []).some(t => quoted.some(l => quotesFileLine(t, f.file as string, l)));
        if (!bodyQuotes && !replyQuotes) {
          const digest = byDigest ?? byDigestCheck;
          if (digest !== undefined) {
            unquoted.push(`thread ${thread.id ?? "(unnamed)"}: the reply segment naming digest ${digest} for #${n} names no ${f.file}:${f.line} of its own, and #${n}'s body does not quote it, so this finding stays blocking (write one finding per reply, each naming its file:line)`);
          }
          continue;
        }
        const quoter = bodyQuotes ? "its body quotes" : "the reply quotes";
        const quotedLine = quoted.find(l => quotesFileLine(issue.body as string, f.file as string, l) || (quoteLines === undefined && (thread.replyTexts[n] ?? []).some(t => quotesFileLine(t, f.file as string, l)))) ?? f.line;
        return {
          demote: true,
          reason: `${pipelineAccount} replied "split to #${n}", #${n} is open, it was opened by that account, and ${quoter} ${f.file}:${quotedLine}; the reply is on thread ${thread.id ?? "(unnamed)"} (#3963)${byRepeat !== undefined ? `; the finding marks itself a repeat of the finding with id ${byRepeat}, whose own thread that reply split, within ${REPEAT_NEAR_LINES} lines of this one (#5001)` : byDigest !== undefined ? `; the reply names this finding by its digest ${byDigest} (#4521)` : byDigestCheck !== undefined ? `; a same-finding check confirmed the finding is the one the reply's digest ${byDigestCheck} names (#4634)` : byCheck === true ? "; a same-finding check confirmed the finding is the one this thread holds (#4089)" : byId === null ? "" : `; a verifier confirmed the finding is the one with id ${byId} (#3979)`}`,
        };
      }
    }
    return {
      demote: false,
      reason: `no pipeline-account \`split to #N\` reply names an open issue that quotes this file:line${unquoted.length === 0 ? "" : `; ${unquoted.join("; ")}`}${shared}`,
      splitReplied,
    };
  };
}

/**
 * #4305: the finding a thread's own key stands for, so a tool can ask the gate
 * about it. The key is read back through `carryKey` and must reproduce, or the
 * finding is not the thread's (a path the key lowercased differently). The
 * file keeps the path's own case, which a reply must quote as written.
 * The thread's path is tried first, so every thread that reproduces keeps its
 * finding; when it does not, the key's own file part is tried (#4680: an
 * off-diff finding sits on the first changed file), and that file is the one
 * the finding carries, in the case the thread body's placement note spells it
 * (`threadText`), the key's lowercase otherwise. A key that reproduces from
 * neither is refused.
 */
export function findingFromThreadKey(
  key: string,
  path: string,
  line: number | null,
  threadText?: string,
): { finding: { file: string; line: number; summary: string }; lineText: string | undefined } | { reason: string } {
  const parts = key.split("\u0000");
  if (parts.length !== 3) return { reason: "the thread's key is not file, anchor and summary" };
  const [, anchor, summary] = parts as [string, string, string];
  let lineText: string | undefined;
  let cited = line;
  if (anchor.startsWith("t:")) lineText = anchor.slice(2);
  else if (/^n:\d+$/.test(anchor)) cited = Number(anchor.slice(2));
  if (cited === null || !Number.isInteger(cited)) return { reason: "the thread cites no line to quote" };
  const byPath = { file: path, line: cited, summary };
  if (carryKey(byPath, lineText) === key) return { finding: byPath, lineText };
  // #4680: a finding about a file outside the diff is posted on the first changed file (#2855), so the
  // thread's path is not the finding's. The key's own file part is, and the gate's carry reads that.
  // The key lowercases its file and `quotesFileLine` reads case, so the file's own spelling is taken from the
  // placement note the thread body carries (`This finding is on \`<file>:<line>\``); none there, the key's.
  const keyFile = parts[0] as string;
  const spelt = threadText === undefined ? undefined : [...threadText.matchAll(/`([^`\s]+?)(?::\d+(?:-\d+)?)?`/g)].map(m => m[1] as string).find(s => s.toLowerCase() === keyFile);
  const byKey = { file: spelt ?? keyFile, line: cited, summary };
  if (keyFile !== "" && keyFile !== path && carryKey(byKey, lineText) === key) return { finding: byKey, lineText };
  return { reason: "the thread's path does not reproduce its key, so the gate would not find it" };
}
