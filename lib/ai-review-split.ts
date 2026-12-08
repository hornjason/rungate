/**
 * #3891 (CRC-N4, part 3 of #3887): a blocking finding the Decisions agent
 * split off into its own open issue stops blocking the pull request that
 * raised it, and is still re-reported.
 *
 * ## What counts as a split
 *
 * All four, read from the carry step's thread list:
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
 * another at one file:line, is not matched and keeps blocking: a split reply
 * cannot be shown to be about it (both were split out of #4062, Decisions
 * rulings). A `carries` id selects a thread only beside a
 * `SameFindingVerifier` that confirms the finding is the same (#3979): an id the
 * reviewer asserts is not a verified identity (#3971 round 3 ruling), so with no
 * verifier, or one that throws or answers anything but `true`, it selects nothing.
 *
 * Anything short of all four, and every way of failing to read one (no thread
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

import { anchorOnlyKey, carryKey } from "./ai-review-rounds";
import { threadKeysFrom } from "./ai-review-threads";
import {
  AI_REVIEW_FINDING_FIELDS,
  defectClassSlug,
  threadClassFrom,
  threadKeyFrom,
  type SplitDemotionDecision,
  type SplitDemotionGate,
} from "./scaffold/ai-review-findings";
import { AI_REVIEW_THREAD_KEY_MARKER } from "./scaffold/ai-review-step";

/** `split to #N`, as the carry step's jq reads it. */
const SPLIT_TO = /split to #(\d+)/gi;

interface SplitThread {
  id: string | null;
  keys: string[];
  /** Issue numbers named by a pipeline-account reply. */
  named: string[];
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

/**
 * #3979: whether `finding`, re-raised in new words, is the finding whose thread
 * was posted under `threadKey`. A check a reviewer cannot fake: it never reads
 * the finding's own `carries` claim as an answer, and the gate takes only the
 * exact value `true`. Wording-similarity is not a verifier (#3586 ruling, #3971
 * round 3). None is wired into the deployed review yet, so deployed, an id
 * still selects nothing; a caller that supplies one is what turns id selection on.
 */
export type SameFindingVerifier = (finding: unknown, threadKey: string) => boolean;

/**
 * #4089: the defect class each finding key's thread section was posted under,
 * read from the same bytes the gate reads. A shared thread holds one section per
 * finding (each ends in its own key marker, its class marker just before), so a
 * key's class is read from the text between the previous marker and its own.
 * A key whose section names no class maps to `null`.
 */
function classesByKey(body: unknown): Map<string, string | null> {
  const out = new Map<string, string | null>();
  if (typeof body !== "string") return out;
  const opener = `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} `;
  let from = 0;
  for (let at = body.indexOf(opener); at !== -1; at = body.indexOf(opener, at + opener.length)) {
    const end = body.indexOf("-->", at);
    if (end === -1) break;
    const key = threadKeyFrom(body.slice(0, end + 3));
    if (key !== null && !out.has(key)) out.set(key, threadClassFrom(body.slice(from, at)));
    from = end + 3;
  }
  return out;
}

/**
 * #4089: the deterministic `SameFindingVerifier` the production caller wires.
 * It answers `true` only when ALL of: the thread held under `threadKey` names a
 * defect class; the finding names the SAME class; and the finding's file and
 * the TEXT of its cited line are the thread's (`anchorOnlyKey` equal, which
 * carries the file). Two defects at one line are told apart by their class: a
 * finding with no class, a thread with none, or two different classes confirm
 * nothing. That is a coarser identity than a verifier's ballot (#3979), and it
 * errs toward blocking: two defects of one class at one line are read as one.
 * The line RANGE is the gate's own: the issue the reply names must quote the
 * finding's file:line (`quotesFileLine`). A thread shared by several findings
 * vouches for them only when all hold one class at one anchor (a thread of
 * differing classes answers `false` for every key, its own included).
 * Total: an unreadable thread list or a finding with no key answers `false`.
 */
export function classAnchorVerifier(
  text: string | null,
  lineTextFor: (finding: never) => string | undefined,
): SameFindingVerifier {
  const classes = new Map<string, string | null>();
  try {
    const parsed: unknown = text === null || text === "" ? null : JSON.parse(text);
    if (Array.isArray(parsed)) {
      for (const t of parsed) {
        if (t === null || typeof t !== "object") continue;
        const section = classesByKey((t as { body?: unknown }).body);
        // A thread shared by several findings: one reply answers the thread, not
        // a finding, so a finding's own key being in it proves nothing (it would
        // read `true` for every finding in the thread). Such a thread vouches
        // for a key only when EVERY key it holds has one class and one anchor.
        const anchors = new Set([...section.keys()].map(k => anchorOnlyKey(k)));
        const held = new Set(section.values());
        const uniform = section.size <= 1 || (held.size === 1 && !held.has(null) && anchors.size === 1 && !anchors.has(null));
        for (const [k, c] of section) if (!classes.has(k)) classes.set(k, uniform ? c : null);
      }
    }
  } catch {
    classes.clear();
  }
  return (finding: unknown, threadKey: string): boolean => {
    const held = classes.get(threadKey);
    if (held === undefined || held === null) return false;
    const mine = defectClassSlug((finding as Record<string, unknown> | null)?.[AI_REVIEW_FINDING_FIELDS.defectClass]);
    if (mine === null || mine !== held) return false;
    const anchor = anchorOnlyKey(carryKey(finding, lineTextFor(finding as never)));
    return anchor !== null && anchor === anchorOnlyKey(threadKey);
  };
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
    if (Array.isArray(node.replies)) {
      for (const r of node.replies) {
        if (r === null || typeof r !== "object") continue;
        const reply = r as { body?: unknown; login?: unknown };
        if (typeof reply.login !== "string" || !sameLogin(reply.login, pipelineAccount)) continue;
        for (const n of splitTargets(reply.body)) if (!named.includes(n)) named.push(n);
      }
    }
    const issues =
      node.issues !== null && typeof node.issues === "object" && !Array.isArray(node.issues)
        ? (node.issues as SplitThread["issues"])
        : {};
    threads.push({ id: typeof node.id === "string" ? node.id : null, keys, named, issues });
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
    // The full key, and only on a thread that holds this finding alone: a thread
    // shared by two findings at one file:line cannot say which one the reply
    // split, so both keep blocking. A `carries` id is added below only where a
    // verifier confirms it (#3979).
    const mine: Array<{ thread: SplitThread; byId: string | null; byCheck?: true }> = threads
      .filter(t => t.keys.length === 1 && t.keys[0] === key)
      .map(thread => ({ thread, byId: null }));
    // #4089: a thread SHARED with other finding keys, or an earlier round's
    // thread at this finding's file and line text (`anchorOnlyKey` equal), is
    // selected only where the verifier answers exactly `true` for one of the
    // keys it holds there. A reply on such a thread cannot be shown to name
    // this finding without that check (#4062 rulings); with no verifier, a
    // verifier that throws, or any other answer, nothing is selected.
    const anchor = anchorOnlyKey(key);
    if (verifier !== undefined) {
      const { carries: _claim, ...unclaimed } = finding as Record<string, unknown>;
      for (const thread of threads) {
        if (mine.some(m => m.thread === thread)) continue;
        const shared = thread.keys.length > 1 && thread.keys.includes(key);
        const heldKeys = thread.keys.filter(k => shared || (anchor !== null && anchorOnlyKey(k) === anchor));
        if (heldKeys.length === 0) continue;
        let confirmed = false;
        for (const held of heldKeys) {
          try {
            if (verifier(unclaimed, held) === true) {
              confirmed = true;
              break;
            }
          } catch {
            // a check that throws confirms nothing
          }
        }
        if (confirmed) mine.push({ thread, byId: null, byCheck: true });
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
    if (mine.length === 0) return { demote: false, reason: "no thread carries this finding's key alone" };
    for (const { thread, byId, byCheck } of mine) {
      for (const n of thread.named) {
        const issue = thread.issues[n];
        if (issue === undefined) continue;
        if (issue.state !== "open" || issue.pullRequest === true || typeof issue.body !== "string") continue;
        if (typeof issue.author !== "string" || !sameLogin(issue.author, pipelineAccount)) continue;
        if (!quotesFileLine(issue.body, f.file, f.line)) continue;
        return {
          demote: true,
          reason: `${pipelineAccount} replied "split to #${n}", #${n} is open, it was opened by that account, and its body quotes ${f.file}:${f.line}; the reply is on thread ${thread.id ?? "(unnamed)"} (#3963)${byCheck === true ? "; a same-finding check confirmed the finding is the one this thread holds (#4089)" : byId === null ? "" : `; a verifier confirmed the finding is the one with id ${byId} (#3979)`}`,
        };
      }
    }
    return { demote: false, reason: "no pipeline-account `split to #N` reply names an open issue that quotes this file:line" };
  };
}
