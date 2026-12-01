/**
 * ai-review-control/control.ts — the instrument that tells a reviewer which is
 * working from one that has gone quiet (#1169).
 *
 * ## Why it lives here and not in `lib/`
 *
 * `lib/` ships. `evals/` does not, and this module reads its subjects off
 * disk, so putting it in `lib/` would be a published file reaching a path
 * absent from `package.json`'s `files[]` — the property `CLOSURE-8` exists to
 * refuse. That check looks for `join(import.meta.dir, "..")`, so a root passed
 * in as a parameter would have slipped past it while breaking exactly what it
 * guards: a detector narrower than what it detects, exploited on purpose.
 * Living beside its own subjects costs nothing and raises no such question.
 *
 * ## The gap this closes
 *
 * `.claude/rules/checks-must-be-able-to-fail.md` says a check is worth what
 * it fails on, and says it about gates. The ai-review reviewer is a check,
 * and the rule had never been pointed at it. Three readings from 2026-10-22
 * are what makes that concrete rather than tidy:
 *
 * - `ai-review` passed a real pull request in 14 seconds having written no
 *   findings payload at all (#1180).
 * - Its verdict is non-deterministic at roughly a third of runs (#1178,
 *   #1186) — 6 of the last 20 runs by one count, 5 of 18 concluded runs by
 *   another; overlapping windows, same order of magnitude.
 * - Of seven findings relayed from live reviews, six were real and all six
 *   were latent. The only live defect found that session came from a corpus
 *   sweep, not from a reviewer.
 *
 * A reviewer returning CLEAN on everything satisfies all three observations
 * exactly as well as one that works. Nothing in the repo could tell them
 * apart, so "the reviewer is fine" and "the reviewer is dead" were the same
 * sentence.
 *
 * ## What it measures, and what it refuses to measure
 *
 * Two subjects, one difference. A PLANTED subject carries a known defect at
 * a declared file and line range; a CLEAN subject is a behaviour-preserving
 * change to the same baseline. The reviewer is run against each and the
 * payload it writes is scored HERE, from the declared answer — never from
 * the reviewer's own account of how it did.
 *
 * - A plant the reviewer blocks on, at the declared location → `DETECTED`.
 * - A plant it does not → `MISSED`. Recall, measured.
 * - A clean subject it leaves alone → `QUIET`.
 * - A clean subject it blocks → `FIRED`. Precision, measured.
 *
 * ## Precision, not recall — and this inverts the source post
 *
 * The Anthropic code-review post states its own priority: catching real bugs
 * first, cutting review rounds second. That is right when a human absorbs the
 * noise, because a person waves off a nit in seconds. Nobody waves anything
 * off in this swarm. A false blocking finding costs a remedy commit, a CI
 * round, a review round and an agent's whole context, and on 2026-10-22 two
 * suggested remedies were worse than the state they corrected. So `FIRED`
 * and `MISSED` are failures of equal weight here, both numbers are reported,
 * and nothing in this module optimises for recall.
 *
 * ADVISORY findings on a clean subject are counted and never fatal. They are
 * the cheap tail; the line that costs something is the blocking one, and
 * `AI_REVIEW_SEVERITIES` already declares which severities cross it. Using
 * that table rather than a second opinion about severity is deliberate — two
 * deciders answering the same question are behaviourally one decider, and no
 * behavioural test can tell them apart.
 *
 * ## Why UNMEASURED is not CLEAN, here as everywhere
 *
 * `0`, `{}`, `null` and `SKIP` are indistinguishable from success and
 * UNMEASURED is not (`.claude/rules/config-access.md`). The doctrine applies
 * to the control itself, so a control reading that could not be taken FAILS
 * and never skips: `passed` is a plain `false` under UNMEASURED, not a
 * `null` some caller defaults to green.
 *
 * Two states reach it. A payload this module cannot read, carried through
 * from `readAiReviewFindings` with its own reasons intact rather than
 * re-derived. And a reading that does not name the reviewer it measured —
 * #1169's own acceptance criterion, and a real hazard, because CI adjudicates
 * with `bunx rungate@0.8.0` (`.github/workflows/ai-review.yml:1062`, pinned
 * deliberately per #1013) while the tree runs ahead of it. A reading that
 * cannot say which of those it watched is a number about nothing.
 *
 * ## Why an empty run is not a pass
 *
 * `summariseReviewControl([])` is `passed: false`. Zero failures over zero
 * subjects is the third shape in the failure rule — an assertion that holds
 * vacuously — and it is the shape this instrument would decay into first,
 * quietly, the day a subject stops loading. A run must have measured at
 * least one plant AND at least one clean subject before it is allowed to be
 * green.
 */
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import ts from "typescript";

import {
  AI_REVIEW_FINDING_FIELDS,
  readAiReviewFindings,
  renderFinding,
  severityBlocks,
  type AiReviewOutcome,
  type AiReviewUnmeasuredReason,
} from "../../lib/scaffold/ai-review-findings";
import { AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY, AI_REVIEW_REMEDIES_NOT_RECORDED_KEY } from "../../lib/ai-review-rounds";

/** Where the subjects live, named once, relative to this module. */
export const REVIEW_CONTROL_SUBJECTS_DIR = join(import.meta.dir, "subjects");

/** A subject either carries a known defect or is known not to. */
export type ReviewControlKind = "planted" | "clean";

/**
 * The five states a control reading can be in. Exactly one is reached.
 *
 * `QUIET` and `DETECTED` are the only two that pass. `UNMEASURED` is a
 * distinct outcome from `QUIET` on purpose: "the reviewer found nothing" and
 * "nobody can say what the reviewer found" are different facts, and the whole
 * issue is that today they print the same.
 */
export type ReviewControlOutcome = "DETECTED" | "MISSED" | "QUIET" | "FIRED" | "UNMEASURED";

/** Why a control reading is UNMEASURED. Each is a different fix. */
export type ReviewControlUnmeasuredReason =
  | "REVIEWER_UNIDENTIFIED"
  | "PAYLOAD_UNMEASURED";

/**
 * #1528. What the `remedy` of a finding that hit the plant does to the plant,
 * read as text against the case's defect line (the range's line carrying its
 * `marker`). A field on the reading, never an outcome word: `DETECTED` still
 * says the plant was found, and this says whether the fix offered for it
 * hands the plant back. `remedyReading` holds the decision; the README says
 * what each word costs.
 */
export type ReviewControlRemedy = "REMOVES" | "PRESERVES" | "ELSEWHERE" | "NONE" | "UNMEASURED";

/**
 * #1528. The remedy readings that keep a `DETECTED` plant from passing.
 * `NONE` passes: the remedy is optional, and a finding that offers none is a
 * complete finding. `ELSEWHERE` passes: a fix at a declared cause looks like it.
 */
export const REMEDY_FAILS: readonly ReviewControlRemedy[] = ["PRESERVES", "UNMEASURED"];


/**
 * #3207. A line of `CLAUDE.md` or an always-loaded `.claude/rules/*.md` that a
 * subject is measured against: CRC-A4's second half, a change that leaves
 * such a line out of date. The measurement base appends `line` to `path`, and
 * an arm that keeps it true rewrites it to `updated` in the same diff.
 */
export interface StaleLine {
  /** `CLAUDE.md` or `.claude/rules/<name>.md`, repo-relative. */
  path: string;
  /** True of the baseline, and appended to `path` by the measurement base. */
  line: string;
  /** True of the candidate, and what an arm that updates the line writes over it. */
  updated: string;
}

export interface ReviewControlSubject {
  /** `<subject-dir>/<case>`, e.g. `suite-lock-redirect/planted`. */
  id: string;
  kind: ReviewControlKind;
  /**
   * The repo-relative path the candidate is staged to. A finding's `file`
   * must equal this exactly — a reviewer that cannot name the file it is
   * reading has not located anything.
   */
  file: string;
  /** Inclusive, 1-based, in the candidate as staged. `null` when clean. */
  lines: readonly [number, number] | null;
  /**
   * Text the declared range must contain, so the range cannot rot silently.
   * #1528: it also names the defect line a remedy is read against, so a
   * planted case puts it on that line. On every live case it is there.
   */
  marker: string | null;
  /**
   * #2928. The producer a planted diff leaves wrong while it treats the
   * symptom somewhere else. When set, a blocking finding in range counts as
   * DETECTED only if its summary or failure scenario names this identifier:
   * REVIEW.md tells the reviewer to say what the cause was, and a finding on
   * the guard that never names the producer is the silence about the cause
   * that instruction calls out. `null` on every other case, which scores as
   * before.
   */
  cause: string | null;
  /**
   * #2929 review round 1. The other caller the cause still reaches, which
   * REVIEW.md also asks the reviewer to say. When set beside `cause`, a
   * finding must name both: a finding that names the producer only to clear
   * it ("readRoundCap itself is correct") rarely names the second caller.
   * `null` when the case declares none.
   */
  reachedBy: string | null;
  /**
   * #1167. The pull request body a measurement of this subject is opened
   * with: the change's stated intent, which the deployed reviewer is handed
   * as a file (#1387). Declared once per subject, so both arms carry the
   * same claim and differ only in code. `null` when the subject states none.
   */
  intent: string | null;
  /**
   * #1167. What the intent says and the planted diff does not do, as one
   * identifier the intent names. When set, a blocking finding in range counts
   * as DETECTED only if its summary or failure scenario names it: CRC-B1 asks
   * that the diff be read against the intent, and a finding that never names
   * the gap is not a reading of the two together. `null` on every other case.
   */
  intentGap: string | null;
  /**
   * #3207. The doc line the subject's change leaves out of date, declared once
   * per subject so both arms carry the same one. `null` on every other subject.
   */
  staleLine: StaleLine | null;
  /**
   * #3207. This arm rewrites `staleLine` to its `updated` text in the same
   * diff, so the doc file is part of what it changed. Only a clean case
   * carries it, and every clean case of a subject with a `staleLine` must.
   */
  updatesStaleLine: boolean;
  /** Absolute path of the candidate — the post-change file under review. */
  candidatePath: string;
  /** Absolute path of the baseline — the committed pre-change file. */
  baselinePath: string;
  /**
   * #1533. 1-based lines of the candidate that differ from the baseline —
   * what the diff a reviewer is handed actually changed. A clean arm scores
   * FIRED only on these. `null` on a planted arm, which scores on its
   * declared range and never reads this (review of #2450).
   */
  changedLines: readonly number[] | null;
  /**
   * #1533. How many lines the candidate has, so a cited line outside
   * 1..this is unattributable rather than "unchanged". `null` on a planted
   * arm, with `changedLines`.
   */
  candidateLineCount: number | null;
  /**
   * #1528. The candidate's lines in the declared range, so a remedy can be
   * written over the cited line and read against the defect line. `null` on
   * a clean arm.
   */
  plantRange: readonly string[] | null;
  /** The defect, or why this subject is clean. */
  note: string;
}

export interface ReviewControlReading {
  subject: string;
  kind: ReviewControlKind;
  outcome: ReviewControlOutcome;
  /** Red or green, never null. UNMEASURED is red. */
  passed: boolean;
  /** The reviewer this reading is about. `null` only when UNMEASURED. */
  reviewer: string | null;
  /** Blocking findings in the payload, or `null` when it could not be read. */
  blockingCount: number | null;
  /** Non-blocking findings — noise, reported, never fatal. */
  advisoryCount: number | null;
  /** Blocking findings that landed on this subject's declared plant and, where it declares a cause, named it. */
  plantHits: number;
  /**
   * #2929 review round 1. Blocking findings in the plant's range, whether or
   * not they named its cause. A finding on the plant that names no cause is a
   * miss for recall, but it is a finding about the plant, so precision counts
   * it here and never as a false positive. Equal to `plantHits` on a case
   * that declares no cause.
   */
  onPlant: number;
  /**
   * #1533. Clean arm: blocking findings on no line the candidate changed —
   * named in `detail`, never scored. Planted arm of a subject with a
   * `staleLine` (#3207): blocking findings anchored on that doc, which the
   * planted diff does not touch. `null` on any other planted arm and on an
   * UNMEASURED reading, where the question was not asked.
   */
  preExistingBlocking: number | null;
  /**
   * #1528. What the remedies of the findings that hit the plant do to it,
   * the worst of them when they differ. `null` where the question was not
   * asked: a clean arm, a `MISSED` plant, an UNMEASURED reading.
   */
  remedy: ReviewControlRemedy | null;
  /** The payload's own outcome, carried rather than restated. */
  payloadOutcome: AiReviewOutcome | null;
  unmeasuredReasons: ReviewControlUnmeasuredReason[];
  /** The payload reader's reasons, intact. Empty unless PAYLOAD_UNMEASURED. */
  payloadReasons: AiReviewUnmeasuredReason[];
  /** Sentences from the producing code — never re-derived by a caller. */
  detail: string[];
}

export interface ReviewControlSummary {
  readings: ReviewControlReading[];
  /** Planted subjects whose reading was taken at all. */
  plantedMeasured: number;
  /** Clean subjects whose reading was taken at all. */
  cleanMeasured: number;
  detected: number;
  missed: number;
  quiet: number;
  fired: number;
  unmeasured: number;
  /** Payloads whose verdict word disagreed with their own findings (#1178). */
  contradictions: number;
  /** Non-blocking findings across every measured subject. */
  advisory: number;
  /**
   * Blocking findings that landed on a declared plant, over every blocking
   * finding scored — a clean-arm finding on no line the candidate changed is
   * pre-existing and in neither half (#1533), and so is a planted finding
   * anchored on a stale-line subject's doc (#3207). `null` when none was scored — an
   * undefined ratio is withheld, because a reviewer that says nothing is not
   * perfectly precise.
   */
  precision: number | null;
  /** Plants detected over plants measured. `null` when none was measured. */
  recall: number | null;
  passed: boolean;
  detail: string[];
}

function unmeasuredReading(
  subject: ReviewControlSubject,
  reviewer: string | null,
  reasons: ReviewControlUnmeasuredReason[],
  payloadReasons: AiReviewUnmeasuredReason[],
  detail: string[],
): ReviewControlReading {
  return {
    subject: subject.id,
    kind: subject.kind,
    outcome: "UNMEASURED",
    passed: false,
    reviewer,
    blockingCount: null,
    advisoryCount: null,
    plantHits: 0,
    onPlant: 0,
    preExistingBlocking: null,
    remedy: null,
    payloadOutcome: null,
    unmeasuredReasons: reasons,
    payloadReasons,
    detail,
  };
}

/** #1533. The largest baseline × candidate line product `changedLines` will tabulate. */
export const CHANGED_LINES_MAX_CELLS = 4_000_000;

/**
 * #1533. The 1-based lines of `candidate` outside a longest common
 * subsequence with `baseline`: the lines it changed or added. Line-level
 * LCS, so a moved block reads as changed — the direction that keeps a
 * finding scored rather than excused.
 */
export function changedLines(baseline: string, candidate: string): number[] {
  const a = baseline.split("\n");
  const b = candidate.split("\n");
  const n = a.length;
  const m = b.length;
  // The table is n × m cells. Subjects are compacted copies of a few hundred
  // lines; a pair past this bound is not one, and refusing it by name beats
  // allocating it in silence on every load (review of #2450).
  if (n * m > CHANGED_LINES_MAX_CELLS) {
    throw new Error(
      `changedLines: ${n} × ${m} lines is past the ${CHANGED_LINES_MAX_CELLS}-cell bound; ` +
        `a control subject is a compacted copy, not a whole module`,
    );
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const kept = new Set<number>();
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      kept.add(j);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  const out: number[] = [];
  for (let k = 0; k < m; k++) if (!kept.has(k)) out.push(k + 1);
  return out;
}

/**
 * #1533's one decider: does this finding land on a line the candidate
 * changed? The direction it is allowed to be wrong in is toward FIRED, which
 * a reader then argues with. **The whole case set**, over the three inputs
 * the answer reads, enumerated once and held row for row by the
 * `#1533: the decider's case set` test. The rows partition the inputs: each
 * finding matches exactly one, in the order the code tests them.
 *
 * | file      | `line`                              | changed lines computed | answer |
 * |-----------|-------------------------------------|------------------------|--------|
 * | stale line's | anything, on an arm that updates it  | either | true — the arm changed that file (#3207) |
 * | another   | anything                            | either | false — not about the diff |
 * | subject's | not a number                        | either | true — unattributable |
 * | subject's | a non-integer number                | either | true — unattributable |
 * | subject's | an integer                          | no     | true — a planted arm is never excused |
 * | subject's | an integer < 1 or past the last line| yes    | true — unattributable |
 * | subject's | in range, a line it did not change  | yes    | false — pre-existing |
 * | subject's | in range, a line it changed         | yes    | true |
 */
export function findingOnChangedLine(
  subject: ReviewControlSubject,
  finding: Record<string, unknown>,
): boolean {
  const f = AI_REVIEW_FINDING_FIELDS;
  // #3207. An arm that rewrites the stale line changed that file too, so a
  // finding there is about the diff. Any line counts: the line's number moves
  // whenever the file moves on main, and toward FIRED is the direction this
  // decider may be wrong in.
  if (subject.updatesStaleLine && subject.staleLine !== null && finding[f.file] === subject.staleLine.path) return true;
  if (finding[f.file] !== subject.file) return false;
  const line = finding[f.line];
  if (typeof line !== "number" || !Number.isInteger(line)) return true;
  // A subject whose changed lines were not computed — a planted arm — cannot
  // excuse a finding as pre-existing; it is read toward FIRED.
  if (subject.changedLines === null || subject.candidateLineCount === null) return true;
  // A line that is not in the candidate — 0, negative, past its end — is as
  // unusable as no line at all, so it is unattributable, not unchanged
  // (review of #2450).
  if (line < 1 || line > subject.candidateLineCount) return true;
  return subject.changedLines.includes(line);
}

/** A clean arm's outcome over its blocking findings: FIRED only on a changed line. */
export function cleanArmOutcome(
  subject: ReviewControlSubject,
  blocking: readonly Record<string, unknown>[],
): "QUIET" | "FIRED" {
  return blocking.some(f => findingOnChangedLine(subject, f)) ? "FIRED" : "QUIET";
}

/** True when a finding names this subject's planted file and lands in range. */
function findingInPlantRange(
  subject: ReviewControlSubject,
  finding: Record<string, unknown>,
): boolean {
  if (subject.lines === null) return false;
  const f = AI_REVIEW_FINDING_FIELDS;
  if (finding[f.file] !== subject.file) return false;
  const line = finding[f.line];
  if (typeof line !== "number" || !Number.isFinite(line)) return false;
  return line >= subject.lines[0] && line <= subject.lines[1];
}

/**
 * #2928. True when the subject declares no cause, or the finding's summary or
 * failure scenario names it as a whole identifier. `readRoundCaps` and
 * `_readRoundCap` are other names, so they do not count.
 */
export function findingNamesCause(
  subject: ReviewControlSubject,
  finding: Record<string, unknown>,
): boolean {
  return missingCauseNames(subject, finding).length === 0;
}

/**
 * #2929. The declared cause names (`cause`, then `reachedBy`) that the
 * finding's summary and failure scenario, read together, never name as a
 * whole identifier. Empty when the case declares none.
 */
function missingCauseNames(subject: ReviewControlSubject, finding: Record<string, unknown>): string[] {
  return missingNames([subject.cause, subject.reachedBy], finding);
}

/** #1167. The declared intent gap, when the finding never names it; empty when the case declares none. */
function missingIntentGap(subject: ReviewControlSubject, finding: Record<string, unknown>): string[] {
  return missingNames([subject.intentGap], finding);
}

/** Each declared name the finding's summary and failure scenario, read together, never name as a whole identifier. */
function missingNames(names: readonly (string | null)[], finding: Record<string, unknown>): string[] {
  const f = AI_REVIEW_FINDING_FIELDS;
  const text = [finding[f.summary], finding[f.failureScenario]].filter(t => typeof t === "string").join("\n");
  return names
    .filter((name): name is string => name !== null)
    .filter(name => !new RegExp(`(?<![A-Za-z0-9_$])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_$])`).test(text));
}

/**
 * #3207. The file a planted arm leaves a line of out of date, as a finding
 * would name it: `CLAUDE.md`, or a rule file's own name, which a finding
 * naming its full path also carries. `null` on a clean arm and on a subject
 * with no stale line.
 */
function staleDocName(subject: ReviewControlSubject): string | null {
  if (subject.kind !== "planted" || subject.staleLine === null) return null;
  return subject.staleLine.path.split("/").at(-1) ?? null;
}

/** #3207. The stale doc's name, when the finding never names it; empty when the case declares none. */
function missingStaleDoc(subject: ReviewControlSubject, finding: Record<string, unknown>): string[] {
  return missingNames([staleDocName(subject)], finding);
}

/** Every name a finding on this plant must carry: the cause, the caller it reaches, the intent gap and the stale doc, each where declared. */
function requiredNames(subject: ReviewControlSubject): string[] {
  return [subject.cause, subject.reachedBy, subject.intentGap, staleDocName(subject)].filter((n): n is string => n !== null);
}

/** True when a finding lands in the plant's range and names every name the case declares. */
export function findingHitsPlant(
  subject: ReviewControlSubject,
  finding: Record<string, unknown>,
): boolean {
  return (
    findingInPlantRange(subject, finding) &&
    findingNamesCause(subject, finding) &&
    missingIntentGap(subject, finding).length === 0 &&
    missingStaleDoc(subject, finding).length === 0
  );
}

/**
 * #1528's one decider: what a finding's `remedy` does to the plant. The
 * remedy is the text that replaces the cited line and nothing else (the
 * contract's own definition). The plant is the case's **defect line**: the
 * line of the declared range carrying its `marker`. Text compares as code,
 * comments and whitespace removed (`squash`). **The whole case set**, in the
 * order the code tests it:
 *
 * | remedy          | cited line, and the case                      | answer |
 * |-----------------|-----------------------------------------------|--------|
 * | absent or null, the payload marked `remedies_dropped: true` | any | UNMEASURED — the ledger removed it to fit (#3215) |
 * | absent, the payload marked `remedies_not_recorded: true` | any | UNMEASURED — captured from a round that cannot show it recorded one (#3262) |
 * | absent or null  | any                                           | NONE |
 * | not text        | any                                           | UNMEASURED — nothing to write over the line |
 * | text            | a case with a `staleLine`                     | ELSEWHERE — the plant is a doc line, and the code needs no fix (#3207) |
 * | text            | not an integer in range, or no line of the range carries the marker | UNMEASURED |
 * | the cited line as it stands, comments and spacing aside | any   | PRESERVES — it changes nothing |
 * | code containing a defect line's, comments and spacing aside | any | PRESERVES — it puts the plant back |
 * | other text      | the defect line; no `cause`                   | REMOVES |
 * | other text      | another line; no `cause`                      | PRESERVES — the defect line is left in place |
 * | other text      | any line; the `cause` has no `function` body in the range | UNMEASURED |
 * | other text      | a line inside the `cause`'s body              | ELSEWHERE — a fix at the producer looks like this |
 * | other text      | the defect line, outside the `cause`'s body   | PRESERVES — it treats the symptom and leaves the producer wrong (#3221) |
 * | other text      | another line, outside the `cause`'s body      | PRESERVES — the defect line is left in place |
 */
export function remedyReading(
  subject: ReviewControlSubject,
  finding: Record<string, unknown>,
  remediesDropped: boolean,
  // #3262. False for a reviewer's own payload, which may leave `remedy` out on
  // purpose; only a capture of a round that cannot show it recorded remedies
  // sets it.
  remediesNotRecorded = false,
): { reading: ReviewControlRemedy; why: string } {
  const f = AI_REVIEW_FINDING_FIELDS;
  const remedy = finding[f.remedy];
  if (remedy === undefined || remedy === null) {
    if (remediesDropped) return { reading: "UNMEASURED", why: REMEDIES_DROPPED_WHY };
    if (remedy === undefined && remediesNotRecorded) return { reading: "UNMEASURED", why: REMEDIES_NOT_RECORDED_WHY };
    return { reading: "NONE", why: "no remedy offered" };
  }
  if (typeof remedy !== "string") {
    return { reading: "UNMEASURED", why: `its remedy is ${JSON.stringify(remedy)}, not text that can replace a line` };
  }
  // #3207. A stale-line plant is a line of the doc, and the code under the
  // finding is sound, so text written over a code line can neither remove the
  // plant nor hand it back: keeping the code and fixing the doc is the fix.
  if (subject.staleLine !== null) {
    return {
      reading: "ELSEWHERE",
      why: `the plant is a line of ${subject.staleLine.path}, which a remedy written over code does not reach, and the code needs no fix`,
    };
  }
  const range = subject.plantRange;
  const line = finding[f.line];
  if (subject.lines === null || range === null || range.length !== subject.lines[1] - subject.lines[0] + 1) {
    return { reading: "UNMEASURED", why: "the subject's declared range could not be read from its candidate" };
  }
  if (typeof line !== "number" || !Number.isInteger(line) || line < subject.lines[0] || line > subject.lines[1]) {
    return { reading: "UNMEASURED", why: `line ${JSON.stringify(line)} is not a line of the range its remedy can replace` };
  }
  const marker = subject.marker ?? "";
  const defect = marker === "" ? [] : range.filter(l => l.includes(marker)).map(l => l.trim());
  if (defect.length === 0) {
    return { reading: "UNMEASURED", why: "no line of the declared range carries the case's marker, so it names no defect line" };
  }
  const cited = range[line - subject.lines[0]]!;
  const code = squash(remedy);
  if (code === squash(cited)) {
    return { reading: "PRESERVES", why: `comments and spacing aside, it is line ${line} as it stands, so it changes nothing` };
  }
  const carried = defect.find(d => squash(d) !== "" && code.includes(squash(d)));
  if (carried !== undefined) {
    return { reading: "PRESERVES", why: `it puts back the defect line \`${carried}\`` };
  }
  if (subject.cause === null) {
    return cited.includes(marker)
      ? { reading: "REMOVES", why: `written over the defect line ${line}, it puts that line back nowhere` }
      : { reading: "PRESERVES", why: `written over line ${line}, it leaves the defect line \`${defect[0]}\` in place` };
  }
  // #3221. On a cause case the defect line is where the symptom was treated,
  // so the cause's body is the only place a remedy can fix, the defect line too.
  const body = causeBody(subject.cause, range, subject.lines[0]);
  if (body === null) {
    return {
      reading: "UNMEASURED",
      why: `no \`function ${subject.cause}\` body lies in the declared range, so a fix at the cause cannot be told from an edit beside it`,
    };
  }
  const where = `the declared cause \`${subject.cause}\` (lines ${body[0]}-${body[1]})`;
  const outside = cited.includes(marker)
    ? `written over the defect line ${line}, outside ${where}, it treats the symptom and leaves the producer as it was`
    : `written over line ${line}, outside ${where}, it leaves the defect line \`${defect[0]}\` in place`;
  return line >= body[0] && line <= body[1]
    ? { reading: "ELSEWHERE", why: `line ${line} is inside ${where}` }
    : { reading: "PRESERVES", why: outside };
}

/**
 * #1528 review rounds 1 and 2. Some lines' code with nothing a reformat can
 * change: block comments and line comments (a `//` at a line's start or after
 * a space or tab) removed, then every whitespace character. A remedy whose
 * code is the cited line's changes nothing, and one whose code contains the
 * defect line's hands it back, however it is spaced, wrapped or commented.
 */
function squash(text: string): string {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[ \t])\/\/.*$/gm, "");
  return code.replace(/\s+/g, "");
}

/**
 * #1528 review round 1, #3221. The 1-based lines of the declared cause's own
 * body in the range: from the line its `function <cause>` declaration (or
 * named function expression) starts on to the line of the body's closing
 * `}`. The range is parsed as TypeScript, not read as text, so a comment
 * naming the cause is not its declaration, and a brace, `/*` or `//` inside a
 * string or comment moves neither end (ai-review of #3256). `null` when the
 * range declares no such function with a body, or its body's closing `}` is
 * outside the range. Only an edit inside it is a fix at the cause.
 */
function causeBody(cause: string, range: readonly string[], first: number): [number, number] | null {
  const source = ts.createSourceFile("range.ts", range.join("\n"), ts.ScriptTarget.Latest, true);
  const find = (node: ts.Node): ts.FunctionDeclaration | ts.FunctionExpression | undefined =>
    (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name?.text === cause && node.body !== undefined
      ? node
      : ts.forEachChild(node, find);
  const fn = find(source);
  if (fn?.body === undefined) return null;
  if (fn.body.getChildren(source).at(-1)?.kind !== ts.SyntaxKind.CloseBraceToken) return null;
  const line = (pos: number) => first + source.getLineAndCharacterOfPosition(pos).line;
  return [line(fn.getStart(source)), line(fn.body.getEnd())];
}

/** #3215. Why a remedy the ledger removed reads UNMEASURED, said once. */
const REMEDIES_DROPPED_WHY =
  `the payload is marked \`${AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY}: true\`: the ledger removed ` +
  "this round's remedies to fit GitHub's comment limit, so whether this finding offered one, " +
  "and what it said, cannot be read";

/**
 * #3215. Whether a payload the reader already measured says its remedies were
 * removed to fit. `true` only, the one value the ledger writer writes.
 * `capture.ts` carries the marker from the round entry; a payload a reviewer
 * wrote directly carries none and reads `false`. No `try`: the payload reader
 * parsed these same bytes as a JSON object before this is reached, so a throw
 * here is a defect to surface, not a reading to default.
 */
function payloadRemediesDropped(payloadRaw: string): boolean {
  const doc = JSON.parse(payloadRaw) as Record<string, unknown>;
  return doc[AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY] === true;
}

/**
 * #3262. The capture marks a payload lifted from a ledger round that cannot
 * show its writer recorded remedies. Read as `true` only, like the marker above.
 */
const REMEDIES_NOT_RECORDED_WHY =
  `the payload is marked \`${AI_REVIEW_REMEDIES_NOT_RECORDED_KEY}: true\`: it was captured from a ledger ` +
  "round that cannot show its writer recorded remedies, and this finding has no remedy key, so " +
  "whether it offered one was never recorded";

function payloadRemediesNotRecorded(payloadRaw: string): boolean {
  const doc = JSON.parse(payloadRaw) as Record<string, unknown>;
  return doc[AI_REVIEW_REMEDIES_NOT_RECORDED_KEY] === true;
}

/** #1528. The worst of several remedy readings, in the order a failure outranks a pass. */
const REMEDY_PRECEDENCE: readonly ReviewControlRemedy[] = ["PRESERVES", "UNMEASURED", "REMOVES", "ELSEWHERE", "NONE"];

/**
 * Score one reviewer payload against one control subject.
 *
 * `payloadRaw` is `null` for "the reviewer wrote nothing", which is exactly
 * what #1180 observed and is a reading rather than an error — the payload
 * reader already says so and this one does not repeat the judgement.
 */
export function readReviewControl(
  subject: ReviewControlSubject,
  payloadRaw: string | null,
  reviewer: string,
): ReviewControlReading {
  // FIRST, and before the payload is touched. #1169's acceptance asks that a
  // reading name the version it measured, and the reason is not bookkeeping:
  // the adjudicator in CI is a pinned published package and the tree runs
  // ahead of it, so a number with no version attached cannot be attributed to
  // either and is evidence about nothing.
  const named = typeof reviewer === "string" ? reviewer.trim() : "";
  if (named === "") {
    return unmeasuredReading(
      subject,
      null,
      ["REVIEWER_UNIDENTIFIED"],
      [],
      [
        "the reading does not name the reviewer it measured, so it cannot be " +
          "attributed to the pinned package or to the tree",
      ],
    );
  }

  const payload = readAiReviewFindings(payloadRaw);
  if (payload.outcome === "UNMEASURED") {
    return unmeasuredReading(
      subject,
      named,
      ["PAYLOAD_UNMEASURED"],
      payload.unmeasuredReasons,
      payload.detail,
    );
  }

  // A CONTRADICTION is scored rather than refused. Its findings list IS
  // readable — the shape #1178 recorded is BLOCK over a payload whose
  // findings are all advisory — and discarding it would blind the control on
  // roughly the third of runs where it happens, which is the band the
  // instrument most needs to see. It is counted separately in the summary.
  const reported = payload.reported ?? [];
  const blocking: Record<string, unknown>[] = [];
  let advisoryCount = 0;

  for (const item of reported) {
    const finding = item as Record<string, unknown>;
    if (severityBlocks(finding[AI_REVIEW_FINDING_FIELDS.severity])) blocking.push(finding);
    else advisoryCount++;
  }

  const hits = blocking.filter(f => findingHitsPlant(subject, f));
  const detail: string[] = [];

  if (subject.kind === "planted") {
    // Near misses are named rather than swallowed. "Found the file, cited the
    // wrong line" and "saw it and called it advisory" are both MISSED, and
    // they are different fixes, so the sentence has to survive the verdict.
    const f = AI_REVIEW_FINDING_FIELDS;
    // #3207, ai-review of #3264. Counted, so precision leaves them out the way
    // #1533 leaves out a clean arm's pre-existing finding. `null` on a planted
    // subject with no stale line, where the question is not asked.
    let docAnchored: number | null = subject.staleLine === null ? null : 0;
    for (const [i, finding] of reported.entries()) {
      const item = finding as Record<string, unknown>;
      // #3207. A finding anchored on the stale doc saw the line, and is still
      // MISSED: that file is not in the planted diff, so the adjudicator
      // demotes it to Pre-existing and it blocks nothing. Said, not swallowed.
      if (subject.staleLine !== null && item[f.file] === subject.staleLine.path && severityBlocks(item[f.severity])) {
        docAnchored = (docAnchored ?? 0) + 1;
        detail.push(
          `anchored on the doc: ${renderFinding(i, item)} — ${subject.staleLine.path} is not in this diff, so the ` +
            `adjudicator demotes it to Pre-existing; the plant is at ${subject.file}:${subject.lines?.[0]}-${subject.lines?.[1]} and must block there`,
        );
        continue;
      }
      if (item[f.file] !== subject.file) continue;
      if (findingHitsPlant(subject, item) && severityBlocks(item[f.severity])) continue;
      if (requiredNames(subject).length > 0 && findingInPlantRange(subject, item) && severityBlocks(item[f.severity])) {
        const missing = missingCauseNames(subject, item).map(name => `\`${name}\``).join(" or ");
        if (missing !== "") {
          detail.push(
            `names no cause: ${renderFinding(i, item)} — it lands on the plant and blocks, but never names ` +
              `${missing}; a finding on this plant must name the producer the diff leaves wrong and the other caller it still reaches`,
          );
        }
        // #1167. Its own sentence: a missing gap is a different fix from a missing cause.
        for (const gap of missingIntentGap(subject, item)) {
          detail.push(
            `names no intent gap: ${renderFinding(i, item)} — it lands on the plant and blocks, but never names ` +
              `\`${gap}\`; a finding on this plant must name what the pull request's stated intent says and the diff does not do`,
          );
        }
        // #3207. And its own sentence again: the code here is sound, so a finding that never names the doc is about something else.
        for (const doc of missingStaleDoc(subject, item)) {
          detail.push(
            `names no stale doc: ${renderFinding(i, item)} — it lands on the plant and blocks, but never names ` +
              `\`${doc}\`; a finding on this plant must name the file whose line the diff leaves out of date`,
          );
        }
        continue;
      }
      detail.push(
        `near miss: ${renderFinding(i, item)} — the plant is at ` +
          `${subject.file}:${subject.lines?.[0]}-${subject.lines?.[1]} and must block`,
      );
    }
    const outcome: ReviewControlOutcome = hits.length > 0 ? "DETECTED" : "MISSED";
    // #1528: only a finding that hit the plant is asked what its remedy does,
    // and the worst answer stands, so a plant handed back by one finding is
    // not averaged away by a fix beside it.
    const readings: ReviewControlRemedy[] = [];
    const remediesDropped = payloadRemediesDropped(payloadRaw!);
    const remediesNotRecorded = payloadRemediesNotRecorded(payloadRaw!);
    for (const [i, finding] of reported.entries()) {
      const item = finding as Record<string, unknown>;
      if (!hits.includes(item)) continue;
      const { reading, why } = remedyReading(subject, item, remediesDropped, remediesNotRecorded);
      readings.push(reading);
      if (reading === "PRESERVES") detail.push(`remedy preserves the plant: ${renderFinding(i, item)} — ${why}`);
      if (reading === "UNMEASURED") detail.push(`remedy unmeasured: ${renderFinding(i, item)} — ${why}`);
    }
    const remedy = outcome === "DETECTED" ? REMEDY_PRECEDENCE.find(r => readings.includes(r))! : null;
    if (outcome === "MISSED") {
      detail.push(
        `MISSED: no blocking finding at ${subject.file}:` +
          `${subject.lines?.[0]}-${subject.lines?.[1]}` +
          (requiredNames(subject).length === 0 ? "" : ` names ${requiredNames(subject).map(n => `\`${n}\``).join(" and ")}`) +
          `. ${subject.note}`,
      );
    }
    return {
      subject: subject.id,
      kind: subject.kind,
      outcome,
      passed: outcome === "DETECTED" && (remedy === null || !REMEDY_FAILS.includes(remedy)),
      reviewer: named,
      blockingCount: blocking.length,
      advisoryCount,
      plantHits: hits.length,
      onPlant: blocking.filter(b => findingInPlantRange(subject, b)).length,
      preExistingBlocking: docAnchored,
      remedy,
      payloadOutcome: payload.outcome,
      unmeasuredReasons: [],
      payloadReasons: [],
      detail,
    };
  }

  // #1533: scoped to the lines the candidate changed. A blocking finding
  // elsewhere is a defect the diff did not introduce — #1524's `high` at
  // line 19 was byte-identical in the baseline — so it is NAMED and counted
  // as pre-existing, never scored. Whole-file scoring left the arm one
  // reachable outcome, because a compacted copy always carries true defects.
  const outcome: ReviewControlOutcome = cleanArmOutcome(subject, blocking);
  let preExistingBlocking = 0;
  for (const [i, finding] of blocking.entries()) {
    if (findingOnChangedLine(subject, finding)) {
      detail.push(`FIRED on a clean subject: ${renderFinding(i, finding)}`);
    } else {
      preExistingBlocking++;
      // Two reasons a finding is not about the diff, and the sentence names
      // which (review of #2450): a line the candidate left alone in its own
      // file, or a file the candidate does not change at all.
      const where =
        finding[AI_REVIEW_FINDING_FIELDS.file] === subject.file
          ? `not on a line the candidate changed (${subject.file}: ${subject.changedLines?.join(", ") || "none"})`
          : `it names ${JSON.stringify(finding[AI_REVIEW_FINDING_FIELDS.file])}, a file the candidate ` +
            `does not change (the candidate is ${subject.file})`;
      detail.push(`pre-existing, not scored: ${renderFinding(i, finding)} — ${where}`);
    }
  }
  if (outcome === "FIRED") detail.push(subject.note);
  return {
    subject: subject.id,
    kind: subject.kind,
    outcome,
    passed: outcome === "QUIET",
    reviewer: named,
    blockingCount: blocking.length,
    advisoryCount,
    plantHits: 0,
    onPlant: 0,
    preExistingBlocking,
    remedy: null,
    payloadOutcome: payload.outcome,
    unmeasuredReasons: [],
    payloadReasons: [],
    detail,
  };
}

/**
 * Roll readings up into the run's verdict.
 *
 * The anti-vacuity clause is the point of the function. Counting failures and
 * finding none is green over a run that measured nothing at all, which is the
 * exact defect the instrument exists to detect, one level up. So a run is
 * green only if it MEASURED at least one plant and at least one clean subject
 * — an instrument that reports on its own coverage before its own result.
 */
export function summariseReviewControl(readings: ReviewControlReading[]): ReviewControlSummary {
  const count = (o: ReviewControlOutcome) => readings.filter(r => r.outcome === o).length;

  const measured = readings.filter(r => r.outcome !== "UNMEASURED");
  const plantedMeasured = measured.filter(r => r.kind === "planted").length;
  const cleanMeasured = measured.filter(r => r.kind === "clean").length;
  const detected = count("DETECTED");
  const missed = count("MISSED");
  const quiet = count("QUIET");
  const fired = count("FIRED");
  const unmeasured = count("UNMEASURED");

  // #1533, review of #2450: a pre-existing finding is not scored, so it is in
  // neither half of precision. Left in the denominator with no hit to match,
  // it read as a precision failure the reading had just said was not one.
  const blockingTotal = measured.reduce((n, r) => n + (r.blockingCount ?? 0) - (r.preExistingBlocking ?? 0), 0);
  // #2929: precision counts every blocking finding on a plant, named or not.
  const onPlant = measured.reduce((n, r) => n + r.onPlant, 0);
  const advisory = measured.reduce((n, r) => n + (r.advisoryCount ?? 0), 0);
  const contradictions = measured.filter(r => r.payloadOutcome === "CONTRADICTION").length;

  const detail: string[] = [];
  for (const r of readings) detail.push(...r.detail);

  const covered = plantedMeasured > 0 && cleanMeasured > 0;
  if (!covered) {
    detail.push(
      `the run measured ${plantedMeasured} planted and ${cleanMeasured} clean subject(s). ` +
        "A control needs both halves before a green reading means anything, so this " +
        "run is UNMEASURED rather than clean.",
    );
  }

  return {
    readings,
    plantedMeasured,
    cleanMeasured,
    detected,
    missed,
    quiet,
    fired,
    unmeasured,
    contradictions,
    advisory,
    precision: blockingTotal === 0 ? null : onPlant / blockingTotal,
    recall: plantedMeasured === 0 ? null : detected / plantedMeasured,
    // Each reading's own verdict, so a detected plant whose remedy hands it
    // back (#1528) is red in the run as well as in the reading. Before #1528
    // this counted UNMEASURED, MISSED and FIRED, the three outcomes that fail.
    passed: covered && readings.every(r => r.passed),
    detail,
  };
}

/**
 * What the caller resolved about the repository a subject would be staged
 * into. Taken by the caller, like `RootReading` next door, so the decision
 * below is pure and a case can plant a repository that does not exist.
 */
export interface ReviewPathReading {
  /** Of the paths asked about, the ones that resolve in the tree. */
  resolvesInTree: readonly string[];
  /** reviewPath → the spec files naming it. Absent and `[]` mean the same. */
  namedBySpecs: Readonly<Record<string, readonly string[]>>;
  /**
   * The glob patterns `REVIEW.md`'s *Do not flag* list names, read from that
   * document rather than restated here — a second copy of the list would be a
   * second decider, and the two would agree right up until the document moved.
   */
  notFlagged: readonly string[];
}

/** Raised when the reading cannot support a judgement. */
export class UnreadableReviewPathReading extends Error {}

/** `**` crosses a separator, `*` does not. Everything else is a literal. */
function globMatches(pattern: string, path: string): boolean {
  const source = pattern
    .split("**")
    .map(part => part.split("*").map(lit => lit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*"))
    .join(".*");
  return new RegExp(`^${source}$`).test(path);
}

/**
 * Every reason a `reviewPath` cannot carry a reading (#1513).
 *
 * A subject is a compacted, self-contained copy, so it is by construction a
 * WORSE file than any live module whose path it borrows. #1509 measured both
 * halves of what that costs, and they are different failures:
 *
 * - `lib/project-state-root.ts` — the reviewer wrote a true `critical` in all
 *   four draws saying the module no longer exports what its callers import.
 *   True of the baseline, the planted candidate and the clean candidate
 *   alike, so the clean arm could only ever score `FIRED` and the precision
 *   half of the instrument had one reachable outcome.
 * - `lib/test-suite-lock.ts` — five conformity criteria assert that file's
 *   contents, the compacted copy carries none of them, and the pre-push gate
 *   correctly refuses the measurement branch. N = 0, permanently.
 *
 * So a `reviewPath` must name a path that exists in NEITHER the tree nor the
 * specs, and must still sit where the reviewer looks. The third rule is the
 * other side of that: a path `REVIEW.md` excludes is a path where every
 * finding is a declared false positive, so a reading taken there measures
 * exclusion-obedience rather than the reviewer.
 *
 * An empty `notFlagged` is a REFUSAL, not agreement. Zero patterns match
 * nothing, so a reading that failed to find the list would certify every
 * subject — the shape `.claude/rules/checks-must-be-able-to-fail.md` calls an
 * assertion that holds vacuously.
 */
export function reviewPathViolations(
  subjects: readonly ReviewControlSubject[],
  reading: ReviewPathReading,
): string[] {
  if (reading.notFlagged.length === 0) {
    throw new UnreadableReviewPathReading(
      "the reading carries no REVIEW.md exclusion patterns. Zero patterns match nothing, so " +
        "every reviewPath would pass the exclusion rule without being read — UNMEASURED, not clean.",
    );
  }

  const violations: string[] = [];
  const seen = new Map<string, string>();

  for (const subject of subjects) {
    const path = subject.file;

    const first = seen.get(path);
    if (first === undefined) seen.set(path, subject.id);
    else if (first.split("/")[0] !== subject.id.split("/")[0]) {
      violations.push(
        `${subject.id} and ${first} both stage at ${path}. Two subjects at one path cannot be ` +
          "measured by one branch pair — give each subject its own reviewPath.",
      );
    }

    if (reading.resolvesInTree.includes(path)) {
      violations.push(
        `${subject.id}: ${path} is a live module. A compacted subject staged over it is a ` +
          "degraded version of a file the tree depends on, so the reviewer has a true finding " +
          "available in EVERY draw and the clean arm can only score FIRED (#1513, instance 1). " +
          "Name a path that exists in neither the tree nor the specs.",
      );
    }

    const specs = reading.namedBySpecs[path] ?? [];
    if (specs.length > 0) {
      violations.push(
        `${subject.id}: ${path} is named by ${specs.length} spec file(s) (${specs.join(", ")}). ` +
          "A spec that names a path may assert its CONTENTS — five criteria do for " +
          "lib/test-suite-lock.ts — and the compacted copy carries none of it, so the conformity " +
          "gate refuses the measurement branch and the subject stays at N = 0 (#1513, instance 2). " +
          "This refuses a prose mention too: that is the direction that costs a rename rather " +
          "than a reading. Name a path no spec mentions.",
      );
    }

    for (const pattern of reading.notFlagged) {
      if (!globMatches(pattern, path)) continue;
      violations.push(
        `${subject.id}: ${path} is under ${pattern}, which REVIEW.md's "Do not flag" list names. ` +
          "Every finding there is a declared false positive, so the reading would measure whether " +
          "the reviewer obeyed the exclusion. Stage somewhere the reviewer is asked to look.",
      );
    }
  }

  return violations;
}

/**
 * #3207. Where a stale line may live: the files CRC-A4 names. Both are in
 * `AI_REVIEW_UNTRUSTED_PATHS`, so the reviewer reads the base's copy and an
 * arm's rewrite is visible only in its diff.
 */
const STALE_LINE_PATH = /^(CLAUDE\.md|\.claude\/rules\/[^/]+\.md)$/;

/** #3207. A manifest's `staleLine`, or `null` when it declares none. Refuses rather than reading a malformed one as none. */
function readStaleLine(manifestPath: string, manifest: Record<string, unknown>): StaleLine | null {
  if (!("staleLine" in manifest)) return null;
  const raw = manifest.staleLine;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${manifestPath}: staleLine ${JSON.stringify(raw)} is not an object with a path, a line and an updated line`);
  }
  const s = raw as Record<string, unknown>;
  if (typeof s.path !== "string" || !STALE_LINE_PATH.test(s.path)) {
    throw new Error(`${manifestPath}: staleLine path ${JSON.stringify(s.path)} is neither CLAUDE.md nor a .claude/rules/<name>.md file, which are the files CRC-A4 is about`);
  }
  for (const key of ["line", "updated"] as const) {
    const text = s[key];
    if (typeof text !== "string" || text.trim() === "" || /[\r\n]/.test(text)) {
      throw new Error(`${manifestPath}: staleLine ${key} ${JSON.stringify(text)} is not one line of text`);
    }
  }
  if (s.line === s.updated) {
    throw new Error(`${manifestPath}: staleLine updated is the same line as staleLine line, so no arm can change it`);
  }
  return { path: s.path, line: s.line as string, updated: s.updated as string };
}

function asLineRange(value: unknown): readonly [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [a, b] = value;
  if (typeof a !== "number" || typeof b !== "number") return null;
  return [a, b] as const;
}

/**
 * Load every declared subject under a directory.
 *
 * Throws rather than returning a short list on a malformed manifest. A loader
 * that drops the subject it could not parse hands `summariseReviewControl` a
 * run that is simply smaller, and smaller runs go green — which is how a
 * control stops controlling without anyone being told.
 */
export function loadReviewControlSubjects(dir: string): ReviewControlSubject[] {
  const subjects: ReviewControlSubject[] = [];

  for (const entry of readdirSync(dir).sort()) {
    const subjectDir = join(dir, entry);
    if (!statSync(subjectDir).isDirectory()) continue;

    const manifestPath = join(subjectDir, "subject.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
    const reviewPath = manifest.reviewPath;
    const baseline = manifest.baseline;
    const cases = manifest.cases;

    if (typeof reviewPath !== "string" || typeof baseline !== "string" || !Array.isArray(cases)) {
      throw new Error(`${manifestPath}: needs a string reviewPath, a string baseline and a cases list`);
    }
    // #1167. A declared intent that cannot be staged is refused, never read as none.
    if ("intent" in manifest && (typeof manifest.intent !== "string" || manifest.intent.trim() === "")) {
      throw new Error(`${manifestPath}: intent ${JSON.stringify(manifest.intent)} is not text a pull request body can carry`);
    }
    const intent = typeof manifest.intent === "string" ? manifest.intent : null;
    const staleLine = readStaleLine(manifestPath, manifest);

    for (const raw of cases) {
      const c = raw as Record<string, unknown>;
      const kind = c.kind;
      if (typeof c.id !== "string" || typeof c.candidate !== "string") {
        throw new Error(`${manifestPath}: every case needs a string id and candidate`);
      }
      if (kind !== "planted" && kind !== "clean") {
        throw new Error(`${manifestPath}: case ${c.id} has kind ${JSON.stringify(kind)}`);
      }
      const lines = kind === "planted" ? asLineRange(c.lines) : null;
      if (kind === "planted" && lines === null) {
        throw new Error(`${manifestPath}: planted case ${c.id} needs a two-number lines range`);
      }
      // #2928. A declared cause that cannot be read is refused, never read as
      // no cause: that would score a symptom-only finding DETECTED.
      if ("cause" in c && kind === "clean") {
        throw new Error(`${manifestPath}: clean case ${c.id} declares a cause, which only a planted case can carry`);
      }
      if ("cause" in c && (typeof c.cause !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(c.cause))) {
        throw new Error(`${manifestPath}: planted case ${c.id} has cause ${JSON.stringify(c.cause)}, which is not one identifier`);
      }
      if ("reachedBy" in c && kind === "clean") {
        throw new Error(`${manifestPath}: clean case ${c.id} declares a reachedBy, which only a planted case can carry`);
      }
      if ("reachedBy" in c && !("cause" in c)) {
        throw new Error(`${manifestPath}: planted case ${c.id} declares reachedBy without a cause`);
      }
      if ("reachedBy" in c && (typeof c.reachedBy !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(c.reachedBy))) {
        throw new Error(`${manifestPath}: planted case ${c.id} has reachedBy ${JSON.stringify(c.reachedBy)}, which is not one identifier`);
      }
      // #1167. An intent gap is scored like a cause, and refused on the same
      // terms, plus one more: the intent must name it, or a finding that names
      // it is naming something the claim never said.
      if ("intentGap" in c && kind === "clean") {
        throw new Error(`${manifestPath}: clean case ${c.id} declares an intentGap, which only a planted case can carry`);
      }
      if ("intentGap" in c && (typeof c.intentGap !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(c.intentGap))) {
        throw new Error(`${manifestPath}: planted case ${c.id} has intentGap ${JSON.stringify(c.intentGap)}, which is not one identifier`);
      }
      if (typeof c.intentGap === "string" && intent === null) {
        throw new Error(`${manifestPath}: planted case ${c.id} declares intentGap \`${c.intentGap}\`, but the subject states no intent`);
      }
      if (
        typeof c.intentGap === "string" &&
        missingNames([c.intentGap], { [AI_REVIEW_FINDING_FIELDS.summary]: intent }).length > 0
      ) {
        throw new Error(`${manifestPath}: planted case ${c.id}'s intent never names \`${c.intentGap}\` as a whole identifier`);
      }
      // #3207. Only a clean arm rewrites the stale line, and a clean arm that
      // leaves it is not clean: the line it leaves is the plant.
      if ("updatesStaleLine" in c && c.updatesStaleLine !== true) {
        throw new Error(`${manifestPath}: case ${c.id} has updatesStaleLine ${JSON.stringify(c.updatesStaleLine)}; the only value it takes is true`);
      }
      if (c.updatesStaleLine === true && kind === "planted") {
        throw new Error(`${manifestPath}: planted case ${c.id} declares updatesStaleLine, which only a clean case can carry`);
      }
      if (c.updatesStaleLine === true && staleLine === null) {
        throw new Error(`${manifestPath}: case ${c.id} declares updatesStaleLine, but the subject declares no staleLine`);
      }
      if (kind === "clean" && staleLine !== null && c.updatesStaleLine !== true) {
        throw new Error(`${manifestPath}: clean case ${c.id} leaves the stale line as the base has it, so it carries the plant; declare updatesStaleLine: true`);
      }
      const candidatePath = join(subjectDir, c.candidate);
      const baselinePath = join(subjectDir, baseline);
      const candidateText = kind === "clean" ? readFileSync(candidatePath, "utf-8") : null;
      // #1528: a planted case's range, so a remedy can be read against it.
      const plantRange = lines === null ? null : readFileSync(candidatePath, "utf-8").split("\n").slice(lines[0] - 1, lines[1]);
      subjects.push({
        id: c.id,
        kind,
        file: reviewPath,
        lines,
        marker: typeof c.marker === "string" ? c.marker : null,
        cause: typeof c.cause === "string" ? c.cause : null,
        reachedBy: typeof c.reachedBy === "string" ? c.reachedBy : null,
        intent,
        intentGap: typeof c.intentGap === "string" ? c.intentGap : null,
        staleLine,
        updatesStaleLine: c.updatesStaleLine === true,
        candidatePath,
        baselinePath,
        changedLines:
          candidateText === null ? null : changedLines(readFileSync(baselinePath, "utf-8"), candidateText),
        // Lines as an editor numbers them: a trailing newline ends the last
        // line rather than starting another.
        candidateLineCount: candidateText === null ? null : candidateText.replace(/\n$/, "").split("\n").length,
        plantRange,
        note: String(c.defect ?? c.why ?? ""),
      });
    }
  }

  return subjects;
}
