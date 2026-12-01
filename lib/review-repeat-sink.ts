/**
 * Where a class the reviewer keeps raising across pull requests is written
 * (#3318, toward CRC-A8 in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`).
 *
 * #3276 (`lib/finding-recurrence.ts`) answers a class that recurs inside ONE
 * pull request with a request. Its docblock left the cross-PR half as "an
 * offline reading over a window of ledgers". This is that reading, and the
 * write it was missing: a class carried by the ledgers of `CROSS_PR_THRESHOLD`
 * DIFFERENT pull requests becomes a `review-repeat` candidate, goes through
 * `promoteCandidates` (evidence gate and budget), and the survivors are written
 * as one block into an instruction file the caller names.
 *
 * ## WHAT THIS DOES NOT DO
 *
 * - **It collects no ledgers.** The caller hands each one in; fetching them
 *   from the tracker, and running this on a schedule, are not built, which is
 *   why CRC-A8 stays unticked.
 * - **It is never told which file.** The target is an argument, so no default
 *   instruction file gains content by this module existing.
 * - **It never touches text outside its own block.** The block is delimited by
 *   two markers; a block with a begin and no end is refused rather than
 *   extended over whatever follows.
 * - **A class is only as good as the slug the reviewer chose** (as in
 *   `lib/finding-recurrence.ts`): one defect named two ways counts as two.
 * - **An unreadable ledger is UNMEASURED, never an empty one.** A window with a
 *   ledger nobody could read has not shown there is no recurrence.
 */
import { PROMOTION_BUDGET_RULES } from "./rule-promotion";
import { classHash } from "./finding-recurrence";
import type { CandidateEvidence } from "./failure-intake";
import type { PromotableCandidate } from "./rule-promotion";
import {
  AI_REVIEW_LEDGER_ABSENT,
  AI_REVIEW_TRUNCATION_STATED,
  AI_REVIEW_LEDGER_UNREADABLE,
  ledgerRawRounds,
  readLedger,
} from "./ai-review-rounds";
import { defectClassSlug } from "./scaffold/ai-review-findings";

/**
 * Distinct pull requests that must carry a class before it is promoted. Three,
 * as in `FINDING_CLASS_THRESHOLD`, but counted over pull requests and not over
 * findings, so one noisy review cannot promote a class alone. ONE declaring
 * position.
 */
export const CROSS_PR_THRESHOLD = 3;

export const REVIEW_REPEAT_BEGIN = "<!-- BEGIN REVIEW-REPEATS -->";
export const REVIEW_REPEAT_END = "<!-- END REVIEW-REPEATS -->";

export type LedgerReading =
  | {
      status: "MEASURED";
      pr: string;
      findings: Array<{ defectClass: string | null; summary: string }>;
      /** What this reading did not cover: skipped unread rounds, rounds the ledger dropped. */
      notes: string[];
    }
  | { status: "UNMEASURED"; pr: string; reason: string };

/**
 * One pull request's ledger COMMENT body (marker, fence and all), read into the
 * classes its findings carry. The comment is read by `lib/ai-review-rounds.ts`,
 * the one reader of that format: the fence, the legacy bare-array shape and
 * what counts as unreadable are decided there, not re-decided here.
 *
 * A round whose `findings` is `null` or absent is one nobody read (the writer
 * records it so, `lib/ai-review-unmeasured.ts`; about 40% of real rounds); it
 * is skipped, and the reading SAYS so in `notes`, as it does for rounds the
 * ledger itself dropped, so a count is never presented as the whole window's.
 * A `findings` that is anything else but a list, or a finding that is not an
 * object, is unreadable, and so is the whole ledger.
 */
export function readLedgerComment(pr: string, body: string): LedgerReading {
  const unmeasured = (reason: string): LedgerReading => ({ status: "UNMEASURED", pr, reason });
  const reading = readLedger(body);
  if (reading.status === AI_REVIEW_LEDGER_ABSENT) return unmeasured("no ledger comment marker in the text");
  if (reading.status === AI_REVIEW_LEDGER_UNREADABLE) return unmeasured(reading.reason);
  const rounds = ledgerRawRounds(body);
  if (rounds === null) return unmeasured("the ledger's rounds could not be handed back");
  const findings: Array<{ defectClass: string | null; summary: string }> = [];
  const notes: string[] = [];
  let skipped = 0;
  for (const round of rounds) {
    if (round === null || typeof round !== "object") return unmeasured("a round entry is not an object");
    const list = (round as { findings?: unknown }).findings;
    if (list === null || list === undefined) {
      skipped++;
      continue;
    }
    if (!Array.isArray(list)) return unmeasured("a round's findings is not a list");
    for (const f of list) {
      if (f === null || typeof f !== "object") return unmeasured("a finding entry is not an object");
      const rec = f as Record<string, unknown>;
      findings.push({ defectClass: defectClassSlug(rec.defectClass), summary: String(rec.summary ?? "") });
    }
  }
  if (skipped > 0) notes.push(`${skipped} round(s) with no readable findings were skipped`);
  if (reading.truncation.status === AI_REVIEW_TRUNCATION_STATED ? reading.truncation.dropped > 0 : true) {
    notes.push("the ledger may have dropped earlier rounds, which are not counted");
  }
  return { status: "MEASURED", pr, findings, notes };
}

export interface CrossPrRepeat {
  defectClass: string;
  /** Pull requests carrying the class, in the order given. */
  prs: string[];
  rule: string;
  candidate: PromotableCandidate;
}

/**
 * Which classes appear in at least `threshold` distinct pull requests. Only
 * measured readings are counted; the caller is responsible for refusing to act
 * when any reading is UNMEASURED. `date` is a parameter so two runs agree.
 */
export function crossPrRepeats(
  readings: readonly LedgerReading[],
  options: { date: string; threshold?: number },
): CrossPrRepeat[] {
  const threshold = options.threshold ?? CROSS_PR_THRESHOLD;
  const byClass = new Map<string, Map<string, string>>();
  for (const r of readings) {
    if (r.status !== "MEASURED") continue;
    for (const f of r.findings) {
      if (f.defectClass === null) continue;
      const prs = byClass.get(f.defectClass) ?? new Map<string, string>();
      if (!prs.has(r.pr)) prs.set(r.pr, f.summary);
      byClass.set(f.defectClass, prs);
    }
  }
  const out: CrossPrRepeat[] = [];
  for (const [defectClass, prs] of byClass) {
    if (prs.size < threshold) continue;
    const named = [...prs.keys()].map(pr => `#${pr}`).join(", ");
    const rule = `Fix at the source: "${defectClass}" kept recurring in review across ${prs.size} pull requests (${named}).`;
    const evidence: CandidateEvidence = {
      kind: "review-repeat",
      date: options.date,
      citation: `review-ledgers:${defectClass}`,
      issues: [],
    };
    out.push({
      defectClass,
      prs: [...prs.keys()],
      rule,
      candidate: { rule, source: `review:${defectClass}`, hash: classHash(defectClass), evidence },
    });
  }
  return out;
}

/** The block a caller writes: one line per promoted candidate, between the markers. */
export function renderReviewRepeatBlock(
  promoted: readonly PromotableCandidate[],
  kept: readonly string[] = [],
  caveats: readonly string[] = [],
): string {
  // The budget bounds the rules active at once: the oldest kept lines are evicted first.
  const room = Math.max(0, PROMOTION_BUDGET_RULES - promoted.length);
  const keptWithin = kept.slice(Math.max(0, kept.length - room));
  const lines = [
    ...promoted.map(c => `- ${c.rule} (${c.source})`),
    ...keptWithin,
    ...caveats.map(c => `<!-- not counted: ${c.replace(/[<>]/g, "")} -->`),
  ];
  return [REVIEW_REPEAT_BEGIN, ...lines, REVIEW_REPEAT_END, ""].join("\n");
}

/**
 * `content` with its review-repeat block replaced by `block`, or `block`
 * appended when it has none. Text outside the markers is returned unchanged.
 */
export function applyReviewRepeatBlock(content: string, block: string): string {
  const start = content.indexOf(REVIEW_REPEAT_BEGIN);
  if (start === -1) {
    const base = content.length === 0 || content.endsWith("\n") ? content : `${content}\n`;
    return `${base}\n${block}`;
  }
  const end = content.indexOf(REVIEW_REPEAT_END, start);
  if (end === -1) throw new Error(`a ${REVIEW_REPEAT_BEGIN} block has no ${REVIEW_REPEAT_END} end marker; refusing to guess where it stops`);
  const after = content.slice(end + REVIEW_REPEAT_END.length).replace(/^\n/, "");
  return `${content.slice(0, start)}${block}${after}`;
}

/**
 * The lines of `content`'s review-repeat block whose `(review:<class>)` source
 * is not in `promoted`: what an earlier window wrote and this one did not see.
 * A write keeps them, so a narrower window never erases a wider one's rule.
 */
export function keptBlockLines(content: string, promoted: readonly PromotableCandidate[]): string[] {
  const start = content.indexOf(REVIEW_REPEAT_BEGIN);
  if (start === -1) return [];
  const end = content.indexOf(REVIEW_REPEAT_END, start);
  if (end === -1) return [];
  const sources = new Set(promoted.map(c => `(${c.source})`));
  return content
    .slice(start + REVIEW_REPEAT_BEGIN.length, end)
    .split("\n")
    .filter(l => l.startsWith("- ") && ![...sources].some(src => l.endsWith(src)));
}
