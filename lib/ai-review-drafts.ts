/**
 * The union of several AI review drafts — CRC-B11 (#2648, ADR-025 decision 2).
 *
 * One round of the generated review runs the reviewer three times, each a
 * separate action invocation writing its own draft payload. The round's
 * findings are the union of the drafts with duplicates and near-duplicates
 * merged, and nothing is voted away HERE: the merge records how many runs
 * raised each finding (`runs_raised`, #3586), shown on its thread, counted per
 * located cluster and not per wording (#3727). A finding only one run raised
 * blocks as it would alone in round 1; from round 2 one whose file has no
 * earlier thread and no finding from another run is posted as advisory, and
 * says so (#3727).
 *
 * ## Two rules, one function each
 *
 * Review rounds 1 to 3 of PR #2656 each found a defect in a rule that lived
 * in a different line of the loop. So each rule is now one exported function,
 * and the tests read each as a table:
 *
 * - `findingIdentity` is the only answer to "are these the same finding":
 *   file, line, and whitespace- and case-normalised summary. The line is in
 *   it because without it two defects worded alike on different lines were
 *   one finding, and the second was dropped (round 3). The cost of the line
 *   is the other direction: two runs anchoring one defect on different lines
 *   are kept apart, which costs a repeated thread and never a dropped one.
 * - `severityStrictness` is the only answer to "which of two copies is
 *   stricter": a blocking severity, then one the table does not declare,
 *   then an advisory one, and the order of `AI_REVIEW_SEVERITIES` within a
 *   tier. Whether a severity blocks is read through `severityBlocks`, so
 *   this adds no second answer to that. Undeclared sits between because the
 *   adjudicator reads it `SEVERITY_UNRECOGNISED`, UNMEASURED: weaker than a
 *   block (round 1), stronger than a pass.
 *
 * ## Near-duplicates: `nearDuplicate`, the third decider (#3586)
 *
 * PR3466's round 2 posted one defect twice because two runs anchored it on
 * lines 552 and 553, and `findingIdentity` keeps those apart on purpose.
 * `nearDuplicate` is the one answer to "the same defect, anchored a line off":
 * the same file, the same wording, both lines located and one apart. A
 * reworded finding is never merged (the Decisions ruling on #3586). It is
 * tried only after the exact identity, only ACROSS runs (a run's own list is
 * never collapsed), and each earlier finding absorbs at most one finding per
 * run. A merged finding is ONE finding on ONE thread: it keeps the best copy
 * (`outranks`) and counts the runs that raised it (`runs_raised`).
 *
 * ## The union is of occurrences, and nothing within one run is merged
 *
 * A finding is kept as many times as the most any one draft listed it. So a
 * draft's own list is never collapsed — one draft merges to itself unchanged
 * — and a finding two runs both reported is kept once. When a later draft's
 * copy is stricter it takes the earlier copy's place, so a blocking finding
 * is never lost behind an advisory one listed first.
 *
 * ## What a draft that did not parse means
 *
 * Absent and unreadable drafts are NAMED, never skipped silently. A round
 * that heard from fewer runs than it planned may establish a BLOCK, never a
 * pass (PR #2656 round 7):
 *
 * - every draft parsed: the union is the payload, whatever it holds;
 * - some did not, and a parsed draft carries a blocking finding: the union of
 *   the parsed drafts is the payload, because a finding one run raised blocks
 *   however many runs were heard;
 * - some did not, and nothing parsed blocks: NO payload, so the job's
 *   existing no-payload routes read the round UNMEASURED — exactly what one
 *   silent run reads today. Writing the union here would turn two silent
 *   runs into a measured pass, a check passing on review that never ran.
 *
 * A payload written from a partial round carries `runs_heard` and
 * `runs_planned` (CRC-B14, #3682). The block that let it be written may be
 * demoted by the adjudicator (a file outside the diff, past the end), and
 * what remains would read as a pass; `readAiReviewFindings` reads the stamp
 * and answers UNMEASURED (`ROUND_PARTIAL`) instead of CLEAN.
 *
 * No draft parsed is the last case with nothing at all. The counts are
 * always printed, so "1 of 3" is visible either way.
 */

import {
  RUNS_RAISED_KEY,
  RUNS_TOTAL_KEY,
  blocksAfterDemotion,
  findingLineCitable,
  raisedByOneRun,
  lineCountsNotSupplied,
  normaliseRepoPath,
  scopeNotSupplied,
  type AiReviewLineCountReading,
  type AiReviewScopeReading,
  severityBlocks,
  AI_REVIEW_BLOCK_VERDICT,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_PASS_VERDICT,
  AI_REVIEW_RUNS_HEARD_KEY,
  AI_REVIEW_RUNS_PLANNED_KEY,
  AI_REVIEW_VERDICT_KEY,
} from "./scaffold/ai-review-findings";
import { AI_REVIEW_FINDING_FIELDS, AI_REVIEW_SEVERITIES, AI_REVIEW_SUMMARY_KEY } from "./scaffold/ai-review-step";

export type DraftStatus = "parsed" | "absent" | "unreadable";

export interface DraftReading {
  path: string;
  status: DraftStatus;
  /** Findings the draft listed, before the union. 0 unless parsed. */
  findings: number;
  /** Why it is unreadable, for the log. Present only then. */
  why?: string;
}

export interface MergedDrafts {
  /** The union payload, or `null` when it is withheld — see `withheld`. */
  payload: Record<string, unknown> | null;
  /** Why no payload was written, for the log. Present exactly when `payload` is `null`. */
  withheld?: string;
  drafts: DraftReading[];
  /** Findings in the union. */
  kept: number;
  /** Findings dropped as an exact duplicate of one already kept. */
  duplicates: number;
  /** Of `duplicates`, how many were near-duplicates (`nearDuplicate`) rather than exact (#3586). */
  near: number;
  /**
   * Whether the union blocks AFTER the Pre-existing and past-end demotions
   * (`blocksAfterDemotion`), decided once here (#3707). The partial-round rule
   * and `roundRepresentative` both read this and nothing else.
   */
  blocks: boolean;
}

/**
 * What the merge needs to read a finding's verdict as the adjudicator will:
 * the changed-file list and the line counts. Absent, nothing is demoted, which
 * is the reading before #3707 (the readings it was handed, never a guess).
 */
export interface MergeContext {
  scope?: AiReviewScopeReading;
  lineCounts?: AiReviewLineCountReading;
  /**
   * #3727: the review round (`readReviewRound`), `null` or absent when it could
   * not be read. Under 2, or unknown, nothing is demoted for being one run's.
   */
  round?: number | null;
  /**
   * #3727: whether an earlier round has any thread in the finding's file, at
   * any line (`priorHoldsFile`). Absent means no earlier threads were plumbed, and then
   * nothing is demoted: an unmeasured prior demotes nothing.
   */
  priorMatched?: (finding: Record<string, unknown>) => boolean;
}

/**
 * One draft as the merge receives it: its path, and its text or `null` when
 * the file is absent. `readError` is set when the path exists and could not
 * be read — a directory, or no read permission — which is UNREADABLE, not
 * ABSENT: something is there, and the run that wrote it did not write a draft.
 */
export interface DraftInput {
  path: string;
  text: string | null;
  readError?: string;
}

// The two counts the merge stamps live beside the adjudicator that reads them (#3586).
export { RUNS_RAISED_KEY, RUNS_TOTAL_KEY };

function locatedLine(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v > 1 ? v : null;
}

/** The one advisory severity a round-2 one-run blocker is posted at: the first the table declares as not blocking. */
const ADVISORY_SEVERITY = Object.entries(AI_REVIEW_SEVERITIES).find(([, blocks]) => !blocks)?.[0] ?? "low";

/**
 * How far apart two runs' lines for one defect may be and still count as one
 * place for the run count (#3727). Wider than the merge's one line: two runs
 * citing one defect at 552 and 554 must count 2, and a cluster can only
 * over-count, which lands on blocking. A fixed span is a bound, not a proof.
 */
const CLUSTER_SPAN = 5;

/**
 * The file a finding cites through `normaliseRepoPath` (as `priorHoldsFile` also
 * reads it), so `lib/a.ts` and `./lib/a.ts` are one file; a path it cannot read
 * compares as written.
 */
function fileOf(r: Record<string, unknown>): string {
  return normaliseRepoPath(r[AI_REVIEW_FINDING_FIELDS.file]) ?? String(r[AI_REVIEW_FINDING_FIELDS.file] ?? "").trim();
}

/** The file as `normaliseRepoPath` reads it, or `null` when it cannot be read (the one-run rule treats that as "might be any file"). */
function readableFile(r: Record<string, unknown>): string | null {
  return normaliseRepoPath(r[AI_REVIEW_FINDING_FIELDS.file]);
}

/**
 * Whether two findings cite one place for the run count (#3727): the same
 * file and both lines located and at most CLUSTER_SPAN apart, whatever their wording.
 * Used only to COUNT the runs that raised a defect, never to merge findings.
 */
function sameLocatedCluster(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const f = AI_REVIEW_FINDING_FIELDS;
  if (fileOf(a) !== fileOf(b)) return false;
  // Identical wording in one file is one defect however far apart the lines
  // are (round-2 finding on #3731: 100 and 106 counted one run each).
  const words = (r: Record<string, unknown>): string => findingIdentity({ ...r, [f.line]: null, [f.file]: "" });
  if (words(a) === words(b)) return true;
  // Line 1 is a line here, so a line-1 finding clusters like any other.
  const line = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null);
  const x = line(a[f.line]);
  const y = line(b[f.line]);
  return x !== null && y !== null && Math.abs(x - y) <= CLUSTER_SPAN;
}

/**
 * Whether two findings are one defect anchored a line apart. The only place
 * this is decided. The file must match exactly (as `findingIdentity` reads
 * it); the wording must be identical once the line is ignored; and both lines
 * must be located and one apart, as PR3466 round 2 had at 552 and 553.
 * Identical wording on lines further apart is two instances, and merging them
 * dropped the second (PR #2656 round 3). A reworded finding is never merged
 * here: a word-overlap rule decides identity on text similarity, and the
 * Decisions ruling on #3586 dropped it.
 */
export function nearDuplicate(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const f = AI_REVIEW_FINDING_FIELDS;
  if (String(a[f.file] ?? "").trim() !== String(b[f.file] ?? "").trim()) return false;
  if (findingIdentity({ ...a, [f.line]: null }) !== findingIdentity({ ...b, [f.line]: null })) return false;
  const x = locatedLine(a[f.line]);
  const y = locatedLine(b[f.line]);
  return x !== null && y !== null && Math.abs(x - y) <= 1;
}

/**
 * Whether two findings are one: file, line and normalised summary, compared
 * as TEXT. The only place this is decided. Not `advisoryKey`: that is a
 * 32-bit hash, so two different findings could collide and the second be
 * dropped with no line naming it (PR #2656 round 5). The SUMMARY is
 * normalised — trimmed, whitespace collapsed, lower-cased — because two runs
 * word one defect with different spacing and case. The FILE is only trimmed:
 * `lib/Parser.ts` and `lib/parser.ts` are two files on a case-sensitive
 * checkout, and folding them merged two findings into one (PR #2662).
 */
export function findingIdentity(finding: Record<string, unknown>): string {
  const text = (v: unknown): string => String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  const f = AI_REVIEW_FINDING_FIELDS;
  return JSON.stringify([String(finding[f.file] ?? "").trim(), finding[f.line] ?? null, text(finding[f.summary])]);
}

/**
 * Lower is stricter: blocking, then undeclared, then advisory; table order
 * within a tier. Every undeclared value is one rank. The only place this is decided.
 */
export function severityStrictness(finding: Record<string, unknown>): number {
  const sev = finding[AI_REVIEW_FINDING_FIELDS.severity];
  const declared = Object.keys(AI_REVIEW_SEVERITIES);
  // `severityBlocks` is the one answer to "is this declared, and does it
  // block", and nothing here asks it again. Since #2657 it reads the table's
  // own keys, so `null` is every undeclared value — inherited names such as
  // `constructor` included, which round 4 found ranked above `critical`.
  const blocks = severityBlocks(sev);
  if (blocks === null) return declared.length;
  return (blocks ? 0 : declared.length + 1) + declared.indexOf(sev as string);
}

function parseDraft(d: DraftInput): { reading: DraftReading; obj: Record<string, unknown> | null } {
  if (d.readError !== undefined) {
    return { reading: { path: d.path, status: "unreadable", findings: 0, why: `could not be read (${d.readError})` }, obj: null };
  }
  if (d.text === null) return { reading: { path: d.path, status: "absent", findings: 0 }, obj: null };
  let obj: unknown;
  try {
    obj = JSON.parse(d.text);
  } catch (e) {
    return { reading: { path: d.path, status: "unreadable", findings: 0, why: `not JSON (${(e as Error).message})` }, obj: null };
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return { reading: { path: d.path, status: "unreadable", findings: 0, why: "not a JSON object" }, obj: null };
  }
  const list = (obj as Record<string, unknown>)[AI_REVIEW_FINDINGS_KEY];
  if (!Array.isArray(list)) {
    return { reading: { path: d.path, status: "unreadable", findings: 0, why: `'${AI_REVIEW_FINDINGS_KEY}' is not a list` }, obj: null };
  }
  return { reading: { path: d.path, status: "parsed", findings: list.length }, obj: obj as Record<string, unknown> };
}

/**
 * Merge the drafts into one payload. Order is kept: the first draft's
 * findings first, then each later draft's new ones, so the union of one
 * draft is that draft's list unchanged.
 */
export function mergeDrafts(inputs: readonly DraftInput[], context: MergeContext = {}): MergedDrafts {
  const scope = context.scope ?? scopeNotSupplied();
  const lineCounts = context.lineCounts ?? lineCountsNotSupplied();
  const parsed = inputs.map(parseDraft);
  const drafts = parsed.map(p => p.reading);
  const objs = parsed.map(p => p.obj).filter((o): o is Record<string, unknown> => o !== null);
  if (objs.length === 0) {
    return { payload: null, withheld: "no draft parsed", drafts, kept: 0, duplicates: 0, near: 0, blocks: false };
  }

  // One slot per finding in the union: where it sits in `kept`, which parsed
  // drafts raised it, and every copy it has absorbed. A draft can fill a slot
  // only once, which is what keeps a run's own list uncollapsed and lets the
  // union hold as many occurrences as the most any one draft listed. A copy
  // joins a slot when it is identical to ANY copy the slot holds (exactly, or
  // one line apart). That makes the result independent of run order except for a
  // copy that BRIDGES two others (lines 10, 12, then 11 across three runs gives two
  // findings in one order, one in another). The two findings that order leaves
  // are still ONE cluster for the run count below (#3727).
  interface Slot {
    at: number;
    runs: Set<number>;
    members: Record<string, unknown>[];
  }
  const slots: Slot[] = [];
  const kept: unknown[] = [];
  let duplicates = 0;
  let near = 0;
  // The runs that listed a finding with no file to read (not an object): what such a
  // run raised in any file is unknown, so the one-run rule demotes nothing beside it.
  const unreadableRuns = new Set<number>();
  objs.forEach((obj, run) => {
    for (const finding of obj[AI_REVIEW_FINDINGS_KEY] as unknown[]) {
      // A finding that is not an object has no key; it is kept as written so
      // the adjudicator refuses it by name, as it would in a single draft.
      if (finding === null || typeof finding !== "object" || Array.isArray(finding)) {
        unreadableRuns.add(run);
        kept.push(finding);
        continue;
      }
      const record = finding as Record<string, unknown>;
      const key = findingIdentity(record);
      // The exact identity first, then the one-line rule, and only in slots
      // this draft has not filled.
      const free = slots.filter(sl => !sl.runs.has(run));
      const exact = free.find(sl => sl.members.some(m => findingIdentity(m) === key));
      const slot = exact ?? free.find(sl => sl.members.some(m => nearDuplicate(m, record)));
      if (slot === undefined) {
        slots.push({ at: kept.length, runs: new Set([run]), members: [record] });
        kept.push(finding);
        continue;
      }
      duplicates++;
      slot.runs.add(run);
      slot.members.push(record);
      if (exact === undefined) near++;
      if (outranks(record, kept[slot.at] as Record<string, unknown>, scope, lineCounts)) kept[slot.at] = finding;
    }
  });
  // The counts are the merge's to write and nobody else's: a draft that carried
  // them has them removed first, so a reviewer cannot write a count for itself.
  // Stamped only when the round planned more than one run (one draft merges to
  // itself unchanged), and the total only when every run parsed, so a partial
  // round (which may establish a block, never a pass) carries none.
  const everyRunParsed = objs.length === inputs.length;
  // #3727: runs are counted per LOCATED CLUSTER, not per wording. One defect
  // worded three ways by three runs is three slots (a reworded finding is
  // never merged) and each was raised by one run on its own, so each read as a
  // one-run finding. A union-find over the slots joins every two whose
  // members cite one file within CLUSTER_SPAN lines, transitively (so the bridging
  // case, lines 10, 12, then 11, is one cluster in any order), and a slot's
  // count is the distinct runs of its whole cluster. A cluster can only
  // over-count (two defects on adjacent lines), which lands on blocking.
  const parent = slots.map((_, i) => i);
  const root = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  for (let i = 0; i < slots.length; i++) {
    for (let j = i + 1; j < slots.length; j++) {
      if (slots[i].members.some(a => slots[j].members.some(b => sameLocatedCluster(a, b)))) {
        parent[root(i)] = root(j);
      }
    }
  }
  const clusterRuns = new Map<number, Set<number>>();
  slots.forEach((sl, i) => {
    const r = root(i);
    const set = clusterRuns.get(r) ?? new Set<number>();
    for (const run of sl.runs) set.add(run);
    clusterRuns.set(r, set);
  });
  slots.forEach((sl, i) => {
    const { [RUNS_RAISED_KEY]: _raised, [RUNS_TOTAL_KEY]: _total, ...own } = kept[sl.at] as Record<string, unknown>;
    if (inputs.length <= 1) {
      kept[sl.at] = _raised === undefined && _total === undefined ? kept[sl.at] : own;
      return;
    }
    const stamped: Record<string, unknown> = { ...own, [RUNS_RAISED_KEY]: clusterRuns.get(root(i))?.size ?? sl.runs.size };
    if (everyRunParsed) stamped[RUNS_TOTAL_KEY] = inputs.length;
    kept[sl.at] = stamped;
  });

  // #3727 (CRC-B11, ADR-025 decision 2): from round 2 a blocking finding raised
  // by only one of the round's runs, in a file no earlier thread names and no
  // other run raised anything in, is posted as advisory, and its thread says how
  // many runs raised it. Decided HERE because this is the one place that sees
  // the round's runs and, through `priorMatched`, the earlier threads; the adjudicator then reads
  // the demoted severity, so the verdict below and the round's outcome agree.
  // Nothing is demoted without a round of 2 or more, a prior reader, and every
  // planned run parsed (a partial round carries no total, so "one run raised
  // it" is not known).
  let demoted = 0;
  if (typeof context.round === "number" && context.round >= 2 && context.priorMatched !== undefined) {
    for (const sl of slots) {
      const finding = kept[sl.at] as Record<string, unknown>;
      if (raisedByOneRun(finding) === null) continue;
      if (blocksAfterDemotion(finding, scope, lineCounts) !== true) continue;
      // Fail safe by construction (ADR-025 decision 2, Jason 2026-12-05): no
      // earlier thread in the file at any line, and no OTHER run raised any
      // finding in the file at any distance. No line or wording is compared.
      if (context.priorMatched(finding)) continue;
      // Anything unreadable about a file lands on blocking: this finding's own
      // path, another run's path, or another run's non-object finding.
      const file = readableFile(finding);
      if (file === null || [...unreadableRuns].some(r => !sl.runs.has(r))) continue;
      const others = slots.filter(o => o !== sl && [...o.runs].some(r => !sl.runs.has(r)));
      if (others.some(o => o.members.some(m => readableFile(m) === null || readableFile(m) === file))) continue;
      kept[sl.at] = { ...finding, [AI_REVIEW_FINDING_FIELDS.severity]: ADVISORY_SEVERITY };
      demoted++;
    }
  }

  // A partial round establishes a block or nothing.
  const blocks = findingsBlock(kept, scope, lineCounts);
  if (objs.length < inputs.length && !blocks) {
    return {
      payload: null,
      withheld:
        `${objs.length} of ${inputs.length} drafts parsed and none of them blocks, ` +
        "and a pass is never measured from fewer runs than the round planned",
      drafts,
      kept: kept.length,
      duplicates,
      near,
      blocks,
    };
  }

  // The strictest verdict word any parsed draft carried. The adjudicator
  // derives the verdict from severities and reads this word only to report a
  // disagreement, so this keeps that report meaningful rather than deciding.
  const words = objs.map(o => o[AI_REVIEW_VERDICT_KEY]);
  // A round whose only blockers were demoted above (#3727) must not carry the
  // BLOCK word a draft wrote for them: the adjudicator reads it as a contradiction.
  const allDemoted = demoted > 0 && !blocks;
  const verdict = allDemoted
    ? AI_REVIEW_PASS_VERDICT
    : words.includes(AI_REVIEW_BLOCK_VERDICT)
      ? AI_REVIEW_BLOCK_VERDICT
      : words.includes(AI_REVIEW_PASS_VERDICT)
        ? AI_REVIEW_PASS_VERDICT
        : undefined;

  const payload: Record<string, unknown> = {
    [AI_REVIEW_FINDINGS_KEY]: kept,
    // Opens with the count the union lists, as REVIEW.md asks of every
    // summary, so the summary reading stays OPENS_WITH_COUNT after a merge.
    [AI_REVIEW_SUMMARY_KEY]:
      `${kept.length} finding(s), the union of ${objs.length} of ${inputs.length} review run(s)` +
      (duplicates > 0 ? `, ${duplicates} duplicate(s) removed${near > 0 ? ` (${near} near-duplicate)` : ""}.` : "."),
  };
  if (verdict !== undefined) payload[AI_REVIEW_VERDICT_KEY] = verdict;
  // CRC-B14 (#3682): the partial rule above reads the union BEFORE the
  // adjudicator demotes a finding outside the diff, so a blocker standing here
  // may not stand there. Say how many runs were heard, and the adjudicator
  // refuses a pass it would otherwise read from what is left.
  if (objs.length < inputs.length) {
    payload[AI_REVIEW_RUNS_HEARD_KEY] = objs.length;
    payload[AI_REVIEW_RUNS_PLANNED_KEY] = inputs.length;
  }
  return { payload, drafts, kept: kept.length, duplicates, near, blocks };
}

/**
 * Whether any of these findings blocks. `severityBlocks` is the one answer to
 * whether a finding blocks; a finding that is not an object cannot block, and
 * the adjudicator would refuse it anyway. One binding for the merge's partial
 * rule and the round's outcome (#2678), so the two cannot disagree.
 */
export function findingsBlock(
  findings: readonly unknown[],
  scope: AiReviewScopeReading = scopeNotSupplied(),
  lineCounts: AiReviewLineCountReading = lineCountsNotSupplied(),
): boolean {
  return findings.some(
    f => blocksAfterDemotion(f, scope, lineCounts) === true,
  );
}

/**
 * Whether `candidate` takes the place of `held`, two copies of one finding
 * (#3707). Strictly better on, in order: blocking AFTER the demotions, the
 * severity, then a line that can be cited. So a copy anchored past the end of
 * its file never outlives a valid copy of equal severity, and a tie keeps the
 * first copy, as before.
 */
export function outranks(
  candidate: Record<string, unknown>,
  held: Record<string, unknown>,
  scope: AiReviewScopeReading,
  lineCounts: AiReviewLineCountReading,
): boolean {
  const rank = (f: Record<string, unknown>): number[] => [
    blocksAfterDemotion(f, scope, lineCounts) === true ? 0 : 1,
    severityStrictness(f),
    findingLineCitable(f, lineCounts) ? 0 : 1,
  ];
  const a = rank(candidate);
  const b = rank(held);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

/** One review run as the job saw it: its action step's outcome, and its copied execution file ("" when it wrote none). */
export interface RoundRun {
  outcome: string;
  execution: string;
}

/**
 * The run a round reports (#2661). The steps after the review read ONE
 * action outcome and ONE execution file, so with several runs this decides,
 * once, which run supplies them:
 *
 * - a written payload that blocks is reported by the first run whose draft
 *   parsed, as `success`: one run's block stands as it would alone, whatever
 *   another run's step said;
 * - a written payload that blocks nothing is a `success` only when every
 *   run's step succeeded. Otherwise it is reported by the first run whose
 *   step did not, with that run's own outcome and execution file (#2678).
 *   With one run a failed step reads UNMEASURED even when a findings file
 *   exists, and three runs must not loosen that: a pass is never measured
 *   from a run whose step failed, as it is never measured from fewer drafts;
 * - a withheld payload is reported by the first run whose draft did NOT
 *   parse, with that run's own outcome and execution file. So a partial round
 *   is reported by the run that made it partial, and a round where every run
 *   failed is reported by run 1, exactly as the one run is today.
 *
 * Runs are matched to drafts by position; a list of a different length is
 * refused rather than read as far as it goes.
 */
export function roundRepresentative(m: MergedDrafts, runs: readonly RoundRun[]): RoundRun & { run: number } {
  if (runs.length !== m.drafts.length) {
    throw new Error(`${m.drafts.length} drafts and ${runs.length} runs — each draft needs the run that wrote it`);
  }
  const written = m.payload !== null;
  if (written && !m.blocks) {
    const failed = runs.findIndex(r => r.outcome !== "success");
    if (failed !== -1) return { run: failed, ...runs[failed] };
  }
  const at = m.drafts.findIndex(d => (d.status === "parsed") === written);
  // Total: a written payload has a parsed draft, and a withheld one has a
  // draft that did not parse (every draft parsed always writes the union).
  const run = runs[at];
  return { run: at, outcome: written ? "success" : run.outcome, execution: run.execution };
}

/** The log lines the merge step prints: the counts first, then each draft that did not parse. */
export function mergeReport(m: MergedDrafts): string[] {
  const parsedCount = m.drafts.filter(d => d.status === "parsed").length;
  const head =
    `drafts: ${parsedCount} of ${m.drafts.length} parsed; ` +
    (m.payload === null
      ? `no payload written: ${m.withheld}, so the round is decided by the no-payload routes`
      : `${m.kept} finding(s) kept, ${m.duplicates} duplicate(s) removed` + (m.near > 0 ? ` (${m.near} near-duplicate)` : ""));
  const rest = m.drafts
    .filter(d => d.status !== "parsed")
    .map(d => (d.status === "absent" ? `draft ${d.path}: ABSENT — that run wrote no payload` : `draft ${d.path}: UNREADABLE — ${d.why}`));
  return [head, ...rest];
}
