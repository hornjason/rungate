/**
 * Collecting a window of AI-review ledgers (#3365, toward CRC-A8 in
 * `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`).
 *
 * `lib/review-repeat-sink.ts` (#3318) counts a class over DISTINCT pull
 * requests' ledger comments but is handed those comments. This is the fetch:
 * one ledger per pull request, written as the `pr-<N>.md` files
 * `scripts/promote-review-repeats.ts` reads.
 *
 * ## WHAT THIS DOES NOT DO
 *
 * - **It writes no instruction file and runs on no schedule.** Which file
 *   carries the rules, and when the run happens, are not decided here
 *   (`.claude/rules/review-repeats.md` is the file the by-hand run wrote, #3400).
 * - **It never reads a failed fetch as "no ledger".** A pull request with no
 *   ledger comment is NONE; a fetch that failed is UNMEASURED, and one of those
 *   makes the whole window UNMEASURED and writes nothing, because a window with
 *   an unread pull request has not shown there is no repeat.
 * - **An empty window is UNMEASURED**, as is a window where no pull request
 *   carried a ledger: "nothing recurs" needs something that was read.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

import {
  AI_REVIEW_LEDGER_ABSENT,
  AI_REVIEW_LEDGER_READ,
  selectLedgerComment,
  type LedgerCandidate,
} from "./ai-review-rounds";

export type LedgerFetchResult =
  | { status: "FOUND"; body: string }
  | { status: "NONE" }
  | { status: "UNMEASURED"; reason: string };

export type LedgerFetch = (pr: number) => Promise<LedgerFetchResult>;

export type CollectedWindow =
  | { status: "MEASURED"; ledgers: Array<{ pr: string; body: string }>; noLedger: string[] }
  | { status: "UNMEASURED"; unmeasured: Array<{ pr: string; reason: string }> };

/**
 * The ledger among a pull request's comments, chosen by the same rule the
 * reviewer uses to read its own ledger (`selectLedgerComment`): written by the
 * workflow's bot, carrying the marker. A comment from anybody else that quotes
 * or forges the marker is not a candidate, so it cannot put a class into an
 * instruction file; two bot ledgers are UNMEASURED, never "the last one".
 */
export function pickLedgerComment(comments: readonly LedgerCandidate[]): LedgerFetchResult {
  const picked = selectLedgerComment(comments);
  if (picked.status === AI_REVIEW_LEDGER_ABSENT) return { status: "NONE" };
  if (picked.status === AI_REVIEW_LEDGER_READ) return { status: "FOUND", body: picked.comment.body };
  return { status: "UNMEASURED", reason: picked.reason };
}

export async function collectLedgers(prs: readonly number[], fetch: LedgerFetch): Promise<CollectedWindow> {
  const ledgers: Array<{ pr: string; body: string }> = [];
  const noLedger: string[] = [];
  const unmeasured: Array<{ pr: string; reason: string }> = [];
  for (const pr of prs) {
    let got: LedgerFetchResult;
    try {
      got = await fetch(pr);
    } catch (err) {
      got = { status: "UNMEASURED", reason: `fetch threw: ${(err as Error).message}` };
    }
    if (got.status === "FOUND") ledgers.push({ pr: String(pr), body: got.body });
    else if (got.status === "NONE") noLedger.push(String(pr));
    else unmeasured.push({ pr: String(pr), reason: got.reason });
  }
  if (prs.length === 0) return { status: "UNMEASURED", unmeasured: [{ pr: "(window)", reason: "no pull request was named" }] };
  if (unmeasured.length > 0) return { status: "UNMEASURED", unmeasured };
  if (ledgers.length === 0) {
    return { status: "UNMEASURED", unmeasured: [{ pr: "(window)", reason: `none of ${prs.length} pull request(s) carried a ledger comment` }] };
  }
  return { status: "MEASURED", ledgers, noLedger };
}

/**
 * Write each ledger as `<dir>/pr-<N>.md`, the name the sink's script reads; returns the paths.
 * Refuses a directory that already holds a `pr-*.md`: the follow-up command globs them, so a
 * file left by an earlier window would be counted as part of this one.
 */
export function writeLedgerFiles(dir: string, ledgers: ReadonlyArray<{ pr: string; body: string }>): string[] {
  if (existsSync(dir)) {
    const stale = readdirSync(dir).filter(f => /^pr-.*\.md$/.test(f));
    if (stale.length > 0) {
      throw new Error(`${dir} already holds ${stale.length} ledger file(s) (${stale.slice(0, 3).join(", ")}${stale.length > 3 ? ", ..." : ""}); use an empty directory so one window is not mixed with another`);
    }
  }
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  try {
    for (const l of ledgers) {
      const path = join(dir, `pr-${l.pr}.md`);
      writeFileSync(path, l.body);
      written.push(path);
    }
  } catch (e) {
    // A partial window would be globbed as a whole one: take back what this call wrote.
    for (const p of written) rmSync(p, { force: true });
    throw e;
  }
  return written;
}
