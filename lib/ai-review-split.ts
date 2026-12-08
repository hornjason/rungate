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
 * "The finding's own thread" is a thread holding this finding's full
 * `carryKey`, alone or beside other keys (#4062: a thread several review runs
 * worded differently at one line carries several), or holding a key with the
 * same file and line TEXT (an earlier round's thread for the same line). The
 * successor issue must quote this finding's own file:line (4), and that, not
 * the thread's wording, is what bounds a reply: a finding at another line is
 * not held by it. A `carries` id selects a thread only beside a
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
import type { SplitDemotionDecision, SplitDemotionGate } from "./scaffold/ai-review-findings";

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
    // A thread selects this finding when it holds the finding's full key,
    // alone or beside others (#4062 1b: three runs wording one finding three
    // ways share a thread; the successor issue's quote of THIS finding's
    // file:line, checked below, is what bounds the reply), or when it holds a
    // key with the same text anchor in the same file (#4062: an earlier round's
    // thread for the same line, so a shepherd need not re-reply on every round's
    // new thread). A `carries` id is added below only where a verifier confirms
    // it (#3979).
    const anchor = anchorOnlyKey(key);
    const mine: Array<{ thread: SplitThread; byId: string | null }> = threads
      .filter(t => t.keys.includes(key) || (anchor !== null && t.keys.some(k => anchorOnlyKey(k) === anchor)))
      .map(thread => ({ thread, byId: null }));
    // #3979: a `carries` id selects a thread only beside a verifier, and only
    // one that answers exactly `true` for THIS thread's key. The id alone is
    // the reviewer's assertion; no verifier supplied, or one that throws,
    // selects nothing.
    const carries = (finding as { carries?: unknown }).carries;
    if (verifier !== undefined && typeof carries === "string" && FINDING_ID.test(carries)) {
      for (const thread of threads) {
        const held = thread.keys[0];
        if (thread.keys.length !== 1 || held === undefined || held === key) continue;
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
    if (mine.length === 0) return { demote: false, reason: "no thread carries this finding's key or its file and line text" };
    for (const { thread, byId } of mine) {
      for (const n of thread.named) {
        const issue = thread.issues[n];
        if (issue === undefined) continue;
        if (issue.state !== "open" || issue.pullRequest === true || typeof issue.body !== "string") continue;
        if (typeof issue.author !== "string" || !sameLogin(issue.author, pipelineAccount)) continue;
        if (!quotesFileLine(issue.body, f.file, f.line)) continue;
        return {
          demote: true,
          reason: `${pipelineAccount} replied "split to #${n}", #${n} is open, it was opened by that account, and its body quotes ${f.file}:${f.line}; the reply is on thread ${thread.id ?? "(unnamed)"} (#3963)${byId === null ? "" : `; a verifier confirmed the finding is the one with id ${byId} (#3979)`}`,
        };
      }
    }
    return { demote: false, reason: "no pipeline-account `split to #N` reply names an open issue that quotes this file:line" };
  };
}
