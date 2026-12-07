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
 * full `carryKey`. Two exceptions to "full key" (#3963): an earlier thread
 * holding one finding alone at the same unique line text also matches a
 * re-raise whose summary shares at least half its content words with the
 * earlier one's (`sameDefectWords`). A re-raise sharing none, or a finding
 * sharing a thread with another at one file:line, is not matched and keeps
 * blocking: a split reply cannot be shown to be about it.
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

function sameLogin(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** The issue numbers a reply body names with `split to #N`. */
export function splitTargets(body: unknown): string[] {
  if (typeof body !== "string") return [];
  return [...body.matchAll(SPLIT_TO)].map(m => String(m[1]));
}

/** Whether `body` quotes `file:line` with the line standing alone (`:12` is not `:123`). */
export function quotesFileLine(body: string, file: string, line: number): boolean {
  const needle = `${file}:${line}`;
  for (let at = body.indexOf(needle); at !== -1; at = body.indexOf(needle, at + 1)) {
    const next = body.charAt(at + needle.length);
    const before = at === 0 ? "" : body.charAt(at - 1);
    // Neither end may run on: `:12` is not `:123`, `lib/a.ts` is not `xlib/a.ts`.
    if (!/[0-9]/.test(next) && !/[A-Za-z0-9_.\/-]/.test(before)) return true;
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

const FILLER_WORDS = new Set(["the", "and", "not", "for", "that", "with", "this", "from", "are", "was", "but", "its", "has", "can"]);

function contentWords(key: string): Set<string> {
  const summary = key.split("\u0000")[2] ?? "";
  return new Set(summary.split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !FILLER_WORDS.has(w)));
}

/**
 * #3963: two summaries at one place read as one defect only when at least
 * half of the shorter one's content words appear in the other. A heuristic,
 * wrong toward blocking: no shared word, or an empty summary, never matches.
 */
function sameDefectWords(earlierKey: string, key: string): boolean {
  const a = contentWords(earlierKey);
  const b = contentWords(key);
  const smaller = Math.min(a.size, b.size);
  if (smaller === 0) return false;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / smaller >= 0.5;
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
  anchorUnique?: (finding: never, anchorKey: string) => boolean,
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
    // split, so both keep blocking.
    const exact = threads.filter(t => t.keys.length === 1 && t.keys[0] === key);
    // #3963: the same place raised again in other words. A later round's finding
    // is on a thread of its own and its reply list is empty, so the split reply
    // sits on the EARLIER thread, under the earlier wording. A thread that holds
    // one finding alone, at the place this finding cites (file and the TEXT of
    // the line, `anchorOnlyKey`, the reading CRC-N8 uses), carries it, provided
    // the line text names one line of its file: a `}` recurs and is not a place.
    // Every other condition below is unchanged, so the issue must still be open,
    // the pipeline account's, and quote this finding's file:line.
    // A place is not a defect: a different defect at the same line has the same
    // anchor, so the two summaries must also share most of their content words
    // (`sameDefectWords`). Wording that shares none is another finding and blocks.
    const anchor = anchorOnlyKey(key);
    const sameWords = new Set(exact);
    const samePlace =
      anchor !== null && anchorUnique !== undefined && anchorUnique(finding as never, anchor)
        ? threads.filter(
            t =>
              !sameWords.has(t) &&
              t.keys.length === 1 &&
              anchorOnlyKey(t.keys[0]!) === anchor &&
              sameDefectWords(t.keys[0]!, key),
          )
        : [];
    const mine = [...exact, ...samePlace];
    if (mine.length === 0) return { demote: false, reason: "no thread carries this finding's key alone" };
    for (const thread of mine) {
      const carried = samePlace.includes(thread);
      for (const n of thread.named) {
        const issue = thread.issues[n];
        if (issue === undefined) continue;
        if (issue.state !== "open" || issue.pullRequest === true || typeof issue.body !== "string") continue;
        if (typeof issue.author !== "string" || !sameLogin(issue.author, pipelineAccount)) continue;
        if (!quotesFileLine(issue.body, f.file, f.line)) continue;
        return {
          demote: true,
          reason:
            `${pipelineAccount} replied "split to #${n}", #${n} is open, it was opened by that account, and its body quotes ${f.file}:${f.line}` +
            (carried
              ? `; the reply is on the earlier thread ${thread.id ?? "(unnamed)"}, which holds this place under other wording (#3963)`
              : ""),
        };
      }
    }
    return { demote: false, reason: "no pipeline-account `split to #N` reply names an open issue that quotes this file:line" };
  };
}
