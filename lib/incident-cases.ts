/**
 * The incident case set (#1658): what it may be scored as, and which past
 * incidents could become rows.
 *
 * `evals/incident-cases/cases.json` holds one row per incident: the pull
 * request that caused it, what broke, where the bug lived, the pull request
 * that fixed it forward or reverted it, and who confirmed it. Its README
 * says what counts as an incident here and how a row gets confirmed.
 *
 * ## An empty set is UNMEASURED, never a pass
 *
 * Only a row a person confirmed may be scored. A set with none is
 * `UNMEASURED` whether it holds zero rows or fifty, because scoring a
 * reviewer against cases nobody has checked measures the agent that wrote
 * them. A row with a missing or malformed field refuses the WHOLE set: a
 * reading that silently drops a row is a smaller set that looks complete.
 * So does one incident entered twice, which would be a larger set that
 * looks complete: the scorer would count the repeated case twice.
 *
 * ## The candidates are a population, not a list
 *
 * `incidentCandidates` turns what the candidate script read into rows a
 * person could confirm, and says what was searched and how many of each
 * kind were found. When nothing is found it answers `EMPTY` with the same
 * counts, so an empty search can be told from one that never looked.
 *
 * Node built-ins only, and no relative imports: `lib/` is published, and the
 * reader takes the root from its caller rather than finding one from this
 * file's location.
 */
import { readFileSync } from "fs";
import { join } from "path";

/** Where the set lives, relative to a project root. */
export const INCIDENT_CASES_PATH = "evals/incident-cases/cases.json";

/** How an incident was undone. */
export const FIX_KINDS = ["fix-forward", "revert"] as const;
export type FixKind = (typeof FIX_KINDS)[number];

export interface IncidentCase {
  /** The pull request that introduced the defect. */
  causedBy: number;
  /** What broke, in a sentence. */
  incident: string;
  /** The files the bug lived in. */
  where: string[];
  /** The pull request that fixed it forward or reverted the cause. */
  fixedBy: number;
  fixKind: FixKind;
  /** The person who confirmed the case. `null` until one has. */
  confirmedBy: string | null;
}

export type IncidentCaseReading =
  | { reading: "REFUSED"; problems: string[] }
  /** Readable, and no row is confirmed: nothing may be scored yet. */
  | { reading: "UNMEASURED"; rows: IncidentCase[]; confirmed: IncidentCase[] }
  | { reading: "MEASURED"; rows: IncidentCase[]; confirmed: IncidentCase[] };

const isPrNumber = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Every problem with one row, by field. An empty list is a valid row. */
function rowProblems(raw: unknown, at: number): string[] {
  const name = `row ${at}`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [`${name} is not an object`];
  const r = raw as Record<string, unknown>;
  const out: string[] = [];
  if (!isPrNumber(r.causedBy)) out.push(`${name}: causedBy must be the number of the pull request that caused it`);
  if (!isText(r.incident)) out.push(`${name}: incident must say what broke`);
  if (!Array.isArray(r.where) || r.where.length === 0 || !r.where.every(isText)) {
    out.push(`${name}: where must list the files the bug lived in`);
  }
  if (!isPrNumber(r.fixedBy)) out.push(`${name}: fixedBy must be the number of the fixing or reverting pull request`);
  if (!FIX_KINDS.includes(r.fixKind as FixKind)) out.push(`${name}: fixKind must be one of ${FIX_KINDS.join(", ")}`);
  // Present and null is a statement: nobody has confirmed it yet. Absent
  // (undefined) is not, and neither is a blank, which names no person.
  if (r.confirmedBy !== null && !isText(r.confirmedBy)) {
    out.push(`${name}: confirmedBy must be the confirming person, or null until one has`);
  }
  return out;
}

/**
 * One problem per incident entered more than once, naming every row that
 * holds it. An incident is one causing pull request undone by one fixing
 * one, so `causedBy` and `fixedBy` together identify it whatever the other
 * fields say. One cause fixed by two pull requests, or one fix for two
 * causes, is two incidents. The scorer counts every confirmed row and
 * compares case lists with their multiplicity, so a repeated row would
 * weight its case double (#3230). It runs only on a set whose rows all
 * passed `rowProblems`: a malformed row has no pair to compare, so a set
 * holding both names the malformed row first and the repeat once it is
 * fixed.
 */
function duplicateProblems(rows: IncidentCase[]): string[] {
  const at = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const key = `${r.causedBy}:${r.fixedBy}`;
    at.set(key, [...(at.get(key) ?? []), i + 1]);
  });
  const out: string[] = [];
  for (const [key, where] of at) {
    if (where.length < 2) continue;
    const [causedBy, fixedBy] = key.split(":");
    const named = `${where.slice(0, -1).join(", ")} and ${where[where.length - 1]}`;
    out.push(`rows ${named} are one incident, #${causedBy} fixed by #${fixedBy}: a case entered more than once is scored more than once`);
  }
  return out;
}

/** Read the set from its text. */
export function parseIncidentCases(text: string): IncidentCaseReading {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { reading: "REFUSED", problems: [`the case set is not JSON (${(e as Error).message})`] };
  }
  const cases = (parsed as { cases?: unknown } | null)?.cases;
  if (!Array.isArray(cases)) {
    return { reading: "REFUSED", problems: ["the case set has no `cases` array; an empty set is `{\"cases\": []}`"] };
  }
  const problems = cases.flatMap((c, i) => rowProblems(c, i + 1));
  if (problems.length > 0) return { reading: "REFUSED", problems };
  const rows = cases as IncidentCase[];
  const repeated = duplicateProblems(rows);
  if (repeated.length > 0) return { reading: "REFUSED", problems: repeated };
  const confirmed = rows.filter(r => r.confirmedBy !== null);
  return { reading: confirmed.length === 0 ? "UNMEASURED" : "MEASURED", rows, confirmed };
}

/** Read the set under a project root. An absent file is refused, not empty. */
export function readIncidentCases(root: string): IncidentCaseReading {
  let text: string;
  try {
    text = readFileSync(join(root, INCIDENT_CASES_PATH), "utf-8");
  } catch (e) {
    return { reading: "REFUSED", problems: [`${INCIDENT_CASES_PATH} could not be read (${(e as Error).message})`] };
  }
  return parseIncidentCases(text);
}

// ── Candidates ────────────────────────────────────────────────────────────

/** One closed issue, as the candidate script reads it. */
export interface TrackerIssue {
  number: number;
  title: string;
  /** GitHub's stateReason; null for an issue closed before GitHub recorded one. */
  stateReason: string | null;
  closingPrs: { number: number; mergedAt: string | null }[];
}

/** Every closed issue carrying one label, and the total the tracker reported. */
export interface LabelPopulation {
  label: string;
  totalCount: number;
  issues: TrackerIssue[];
}

/** One commit on the ref, as `git log` printed it. */
export interface Commit {
  sha: string;
  subject: string;
}

export interface CandidateInput {
  /** The ref whose history was read. */
  ref: string;
  /** Every commit on it. Which are reverts is decided here, by {@link revertOf}. */
  commits: Commit[];
  labels: LabelPopulation[];
  /** The rows already in the set, confirmed or not. */
  set: IncidentCase[];
}

export interface IncidentCandidate {
  /** `#<issue>` for a tracker issue, the short sha for a revert commit. */
  source: string;
  title: string;
  fixKind: FixKind;
  fixedBy: number[];
  /**
   * For a revert, the number ending its quoted title as ` (#N)`, when it does.
   * Otherwise, and for every fix-forward, null: a person names it.
   */
  causedBy: number | null;
  inSet: boolean;
}

export type CandidateReading =
  | { reading: "UNMEASURED"; why: string }
  | { reading: "EMPTY" | "FOUND"; searched: string[]; candidates: IncidentCandidate[] };

/**
 * Whether a subject is a revert, and what it reverted. The one decider: git's
 * own form, `Revert "<title>"`, is a revert, and nothing else is. An
 * imperative subject such as `Revert the timeout to 30s` changes a setting
 * and undoes no commit (round 1 of #3120).
 *
 * `Revert "<subject> (#12)" (#15)` is a `git revert` of squash commit 12,
 * itself squash-merged as 15: 12 was reverted by 15. A local `git revert`
 * not yet merged has no trailing number. Nothing else may follow the closing
 * quote, so `Revert "flag" removal (#30)` is not a revert (round 2 of #3120).
 *
 * The cause is read from the same squash suffix inside the quotes, ` (#12)`
 * ending the title, and from nowhere else in it. `fix(#1103): …` names an
 * issue, and a revert of such a commit with no suffix names no cause (#3125).
 * GitHub's Revert button quotes the pull request's title, which carries no
 * number, and names the cause only in its body (`Reverts owner/repo#12`), so
 * its revert reads no cause here and a person names it.
 */
export function revertOf(subject: string): { reverted: number | null; revertPr: number | null } | null {
  const m = /^Revert "(.*)"(?: \(#(\d+)\))?$/.exec(subject);
  if (m === null) return null;
  return { reverted: squashSuffix(m[1]!), revertPr: m[2] === undefined ? null : Number(m[2]) };
}

/**
 * The pull request a squash commit's subject names: the ` (#N)` GitHub
 * appends, which ends the subject. A branch commit's own issue number may sit
 * before it (`… (#3222) (#3223)`), so only the last one counts, and a number
 * anywhere else, `fix(#1103): …` or a mid-title `(#12)`, is not it (#3125).
 */
export function squashSuffix(subject: string): number | null {
  const m = / \(#(\d+)\)$/.exec(subject);
  return m === null ? null : Number(m[1]);
}

// ── Every new incident adds a case: the revert half (#3127) ───────────────

/** GitHub's merge-commit subject, which names the pull request it merged. */
const GITHUB_MERGE_SUBJECT = /^Merge pull request #(\d+) from \S+$/;

/**
 * The pull request that put a commit on the base, read from its subject: a
 * GitHub merge commit's `Merge pull request #N from …`, or the squash suffix.
 * A rebase-landed commit carries neither GitHub mark, so its own trailing
 * ` (#N)`, often an issue number, reads as the pull request. This repository
 * squash-merges, and the README names that limit.
 */
export function landedBy(subject: string): number | null {
  const merge = GITHUB_MERGE_SUBJECT.exec(subject);
  return merge !== null ? Number(merge[1]) : squashSuffix(subject);
}

/** A commit that reverts commits already on the base, and those commits. */
export interface LandedRevert {
  sha: string;
  subject: string;
  reverts: {
    sha: string;
    subject: string;
    /** Whether this landed commit is itself a revert: its title is git's `Revert "…"` form, as `classifyRevert` reads it. */
    revert: boolean;
  }[];
}

/**
 * The reverts that owe a row and have none, one line each, naming the row to
 * add. An empty list means every one is recorded.
 *
 * A reverted commit owes a row when a pull request put it on the base
 * ({@link landedBy}), and the set holds no `revert` row whose `causedBy` is
 * that pull request. Two kinds owe nothing:
 *
 * - **No pull request.** Nothing names one, so no reviewer read it, and
 *   the README says a defect no pull request introduced is not a case.
 * - **A revert itself**, titled in git's `Revert "…"` form. Reverting a
 *   revert reapplies a change. The incident was the first revert's, and its
 *   row is already owed there.
 *
 * Every other revert owes a row, a deliberate rollback included, and so does
 * reverting a commit titled in prose that carries git's line: a squash body
 * pastes every branch commit's message, so the line may come from one commit
 * among several. Whether it undid a defect is for the person confirming the
 * row, who deletes it if not.
 */
export function unrecordedReverts(reverts: LandedRevert[], set: IncidentCase[]): string[] {
  const recorded = new Set(set.filter(c => c.fixKind === "revert").map(c => c.causedBy));
  const out: string[] = [];
  for (const r of reverts) {
    for (const t of r.reverts) {
      if (t.revert) continue;
      const cause = landedBy(t.subject);
      if (cause === null || recorded.has(cause)) continue;
      out.push(
        `${r.sha.slice(0, 7)} reverts #${cause} (${t.sha.slice(0, 7)} "${t.subject}"), and ` +
          `${INCIDENT_CASES_PATH} holds no revert row whose causedBy is ${cause}. Add one in this pull request: ` +
          `{"causedBy": ${cause}, "incident": "<what broke>", "where": ["<file>"], "fixedBy": <this pull request>, ` +
          `"fixKind": "revert", "confirmedBy": null}. Never fill in confirmedBy yourself ` +
          `(.claude/rules/incident-cases.md).`,
      );
    }
  }
  return out;
}

/** Closed as completed, or before GitHub recorded a reason. */
const completed = (i: TrackerIssue) => i.stateReason === null || i.stateReason === "COMPLETED";

export function incidentCandidates(input: CandidateInput): CandidateReading {
  // A read shorter than the total the tracker reported is a page that was
  // dropped, and a smaller population reads as a smaller answer.
  for (const p of input.labels) {
    if (p.issues.length !== p.totalCount) {
      return {
        reading: "UNMEASURED",
        why: `the tracker reported ${p.totalCount} closed issues labelled ${p.label} and ${p.issues.length} were read`,
      };
    }
  }
  const fixedInSet = new Set(input.set.map(c => c.fixedBy));
  // A revert with no pull request of its own has no fixing number to match,
  // so a revert row whose cause is the commit it undid holds it instead
  // (round 2 of #3120).
  const revertedInSet = new Set(input.set.filter(c => c.fixKind === "revert").map(c => c.causedBy));
  const candidates: IncidentCandidate[] = [];
  const searched: string[] = [];

  const reverts = input.commits.flatMap(c => {
    const r = revertOf(c.subject);
    return r === null ? [] : [{ c, r }];
  });
  searched.push(`${input.commits.length} commits on ${input.ref}: ${reverts.length} git revert, subject Revert "<title>"`);
  for (const { c, r } of reverts) {
    const fixedBy = r.revertPr === null ? [] : [r.revertPr];
    candidates.push({
      source: c.sha.slice(0, 7),
      title: c.subject,
      fixKind: "revert",
      fixedBy,
      causedBy: r.reverted,
      inSet: fixedBy.some(n => fixedInSet.has(n)) || (r.reverted !== null && revertedInSet.has(r.reverted)),
    });
  }

  const listed = new Set<number>();
  for (const p of input.labels) {
    let fixed = 0;
    let notDone = 0;
    let noPr = 0;
    for (const i of p.issues) {
      if (!completed(i)) {
        notDone++;
        continue;
      }
      const merged = i.closingPrs.filter(pr => pr.mergedAt !== null).map(pr => pr.number);
      if (merged.length === 0) {
        noPr++;
        continue;
      }
      fixed++;
      if (listed.has(i.number)) continue;
      listed.add(i.number);
      candidates.push({
        source: `#${i.number}`,
        title: i.title,
        fixKind: "fix-forward",
        fixedBy: merged,
        causedBy: null,
        inSet: merged.some(n => fixedInSet.has(n)),
      });
    }
    searched.push(
      `${p.totalCount} closed issues labelled ${p.label}: ${fixed} completed by a merged pull request, ` +
        `${notDone} closed as not done, ${noPr} completed with no merged closing pull request`,
    );
  }

  const inSet = candidates.filter(c => c.inSet).length;
  searched.push(`${candidates.length} candidates: ${inSet} already in the case set, ${candidates.length - inSet} not`);
  return { reading: candidates.length === 0 ? "EMPTY" : "FOUND", searched, candidates };
}
