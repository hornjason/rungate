/**
 * Where a repeated review finding goes other than another finding (#3276,
 * toward CRC-A8 in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`).
 *
 * The reviewer names each finding's `defectClass` (#3176) and the ledger keeps
 * it. A finding's review thread now carries that class in a marker, so the next
 * round's adjudicator can count the classes the earlier threads carry without
 * reading the ledger. A class that has already drawn `FINDING_CLASS_THRESHOLD`
 * findings, and is raised again, comes back as a request to fix it at the
 * source — the skill, a lint rule or an instruction file — naming the class and
 * its instances, with a `PromotableCandidate` in the shape
 * `lib/rule-promotion.ts` promotes.
 *
 * ## WHAT THIS DOES NOT DO
 *
 * - **It never drops or softens a finding.** The request is an addition: a
 *   blocking finding of a recurring class blocks exactly as it did. Subtracting
 *   a finding because its class is familiar would be a gate change, which
 *   AGENTS.md rule 9 sends through an ADR.
 * - **It writes no rule.** The candidate reaches `promoteCandidates` in a test.
 *   The write is `lib/review-repeat-sink.ts` (#3318), which counts over a
 *   window of ledgers instead and is run by hand (CRC-A8 is ticked from the
 *   block that run wrote, `.claude/rules/review-repeats.md`, #3400).
 * - **The count is per pull request**, because the adjudicator reads only that
 *   pull request's threads. The cross-PR count is that module's.
 * - **A class is only as good as the slug the reviewer chose.** Nothing yet
 *   shows the reviewer its earlier rounds' slugs, so one kind of defect named
 *   two ways counts as two.
 */
import type { CandidateEvidence } from "./failure-intake";
import type { PromotableCandidate } from "./rule-promotion";
import {
  AI_REVIEW_FIX_AT_SOURCE_TITLE,
  AI_REVIEW_FIX_AT_SOURCE_UNMEASURED_TITLE,
  AI_REVIEW_THREAD_CLASS_MARKER,
  defectClassSlug,
  threadClassFrom,
} from "./scaffold/ai-review-findings";
import { AI_REVIEW_FINDING_FIELDS } from "./scaffold/ai-review-step";

/**
 * Findings of one class an earlier round may have raised before the next is a
 * request. Three, from #1657's default: one repeat is a coincidence, two is a
 * pattern a reviewer can still be talked out of, three is evidence. ONE
 * declaring position.
 */
export const FINDING_CLASS_THRESHOLD = 3;

// The marker, the slug rule and the thread reader are declared in
// `lib/scaffold/ai-review-findings.ts`, which writes the marker into a thread and
// may import nothing from here. Re-exported so this module is the one door.
export {
  AI_REVIEW_FIX_AT_SOURCE_TITLE,
  AI_REVIEW_FIX_AT_SOURCE_UNMEASURED_TITLE,
  AI_REVIEW_THREAD_CLASS_MARKER,
  defectClassSlug,
  threadClassFrom,
};

/** One finding as the recurrence count reads it: its class, and a line saying which. */
export interface ClassInstance {
  defectClass: string | null;
  summary: string;
}

/** A thread's finding text: its first line, without the bold severity. */
export function threadSummary(body: unknown): string {
  const first = String(body ?? "").split("\n")[0]!.replace(/^\*\*[^*]+\*\* — /, "");
  return first.length > 120 ? `${first.slice(0, 117)}...` : first;
}

export interface Recurrence {
  defectClass: string;
  /** How many earlier findings carried the class. */
  priorCount: number;
  instances: string[];
  /** The request, in one paragraph a person can act on. */
  request: string;
  candidate: PromotableCandidate;
}

/**
 * A stable 8-hex hash, so one class is one candidate however many rounds ask.
 * Exported so `lib/review-repeat-sink.ts`'s cross-PR candidate for a class has
 * the hash of this one's: two derivations would be two deciders about whether
 * a candidate is a duplicate.
 */
export function classHash(defectClass: string): string {
  return new Bun.CryptoHasher("sha1").update(`review-repeat:${defectClass}`).digest("hex").slice(0, 8);
}

/**
 * Which classes this round raised that earlier findings had already raised
 * `threshold` times.
 *
 * `prior` is what the earlier rounds' threads carry; `current` is this round's
 * findings. A class counts only if it is named — a finding with no class is
 * counted nowhere — and classes are never pooled.
 *
 * `date` stamps the candidate's evidence. It is a parameter, not a clock read,
 * so two runs over one history agree.
 */
export function findingRecurrence(
  prior: readonly ClassInstance[],
  current: readonly ClassInstance[],
  options: { date: string; threshold?: number },
): Recurrence[] {
  const threshold = options.threshold ?? FINDING_CLASS_THRESHOLD;
  const raised = new Set<string>();
  for (const c of current) if (c.defectClass !== null) raised.add(c.defectClass);

  const out: Recurrence[] = [];
  for (const defectClass of raised) {
    const earlier = prior.filter(p => p.defectClass === defectClass);
    if (earlier.length < threshold) continue;
    const instances = earlier.map(p => p.summary);
    const request =
      `The reviewer has raised "${defectClass}" ${earlier.length} times on this pull request and has raised it again. ` +
      `Fix it at the source: put the repair in the skill, a lint rule or an instruction file that would have ` +
      `stopped it, rather than in a further finding. Earlier instances: ${instances.join("; ")}.`;
    const evidence: CandidateEvidence = {
      kind: "review-repeat",
      date: options.date,
      citation: `review-threads:${defectClass}`,
      issues: [],
    };
    out.push({
      defectClass,
      priorCount: earlier.length,
      instances,
      request,
      candidate: {
        rule: `Fix at the source: "${defectClass}" kept recurring in review (${instances.join("; ")}).`,
        source: `review:${defectClass}`,
        hash: classHash(defectClass),
        evidence,
      },
    });
  }
  return out;
}

/** The annotation's one sentence, or `null` when nothing recurred. */
export function recurrenceNotice(recurrences: readonly Recurrence[]): string | null {
  if (recurrences.length === 0) return null;
  return recurrences.map(r => r.request).join(" ");
}

/** This round's reported findings as the count reads them; a non-object is skipped. */
export function classInstancesOf(reported: readonly unknown[]): ClassInstance[] {
  const out: ClassInstance[] = [];
  for (const item of reported) {
    if (item === null || typeof item !== "object") continue;
    const f = item as Record<string, unknown>;
    out.push({
      defectClass: defectClassSlug(f[AI_REVIEW_FINDING_FIELDS.defectClass]),
      summary: String(f[AI_REVIEW_FINDING_FIELDS.summary] ?? ""),
    });
  }
  return out;
}
