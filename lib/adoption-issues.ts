/**
 * `rungate adoption-issues` — the filing half of ADR-031 decision 7 (#3117, SC-2829).
 *
 * The weekly dependency read hands its candidates to this command as a file.
 * It files at most three of them a run, skips any whose title an open issue
 * already has, and writes each issue so that it names the release note, the
 * files the adoption would change (AGENTS.md rule 2) and the criterion
 * question. Reading the candidates is the reader's job; this file decides only
 * which of them become issues, and what each says.
 *
 * Candidates are JSON: an array, or `{ "candidates": [...] }`, of
 * `{ title, releaseNote, files, package? }`. A candidate missing its title,
 * release note or files is rejected by name and never filed: an issue that
 * cannot name the files it will change is "not ready" (rule 2), and filing it
 * would hand the backlog the exact defect the rule exists to keep out.
 *
 * Nothing here is a write. `run` takes `exec` (gh) as a seam so the filings
 * have a test, and a failure of the open-issue read files nothing: a duplicate
 * check made against an unread list is no check.
 */
import { TRACKED_ID_PREFIX_SOURCE } from "./sc-ids";
import { readLiveIssues, type GraphQlExec } from "./live-issues";

/**
 * Issues one run may file (ADR-031 decision 7). The cap is per run: the weekly
 * schedule is what bounds repeats, and the open-title check stops a second run
 * re-filing what the first did.
 */
export const FILING_CAP = 3;

/**
 * Asked in every filed issue. It must not contain `serves no criterion` or a
 * criterion id, or `criterionAnswer` would read the question as the answer and
 * the filing gate would pass an issue nobody had answered for.
 */
export const CRITERION_QUESTION =
  "Which success criterion, if any, does adopting this move? Name it as the spec writes it, " +
  "or say here that it is cleanup and why, before this issue is picked up.";

export interface Candidate {
  title: string;
  releaseNote: string;
  files: string[];
  package?: string;
}

export interface ParsedCandidates {
  candidates: Candidate[];
  /** One line per candidate refused, saying which field was missing. */
  rejected: string[];
  /** Set when the file could not be read as candidates at all. */
  unmeasured?: string;
}

export function parseCandidates(text: string): ParsedCandidates {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { candidates: [], rejected: [], unmeasured: "the candidates file is not JSON" };
  }
  const list = Array.isArray(raw)
    ? raw
    : raw !== null && typeof raw === "object" && Array.isArray((raw as { candidates?: unknown }).candidates)
      ? (raw as { candidates: unknown[] }).candidates
      : null;
  if (list === null) {
    return { candidates: [], rejected: [], unmeasured: "the candidates file is not an array, nor an object with a `candidates` array" };
  }
  const candidates: Candidate[] = [];
  const rejected: string[] = [];
  list.forEach((item, i) => {
    const o = (item ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const files = Array.isArray(o.files) ? o.files.map(str).filter(f => f !== "") : [];
    const missing = [
      str(o.title) === "" ? "title" : null,
      str(o.releaseNote) === "" ? "releaseNote" : null,
      files.length === 0 ? "files" : null,
    ].filter((m): m is string => m !== null);
    if (missing.length > 0) {
      rejected.push(`candidate ${i + 1}${str(o.title) ? ` (${JSON.stringify(str(o.title))})` : ""}: missing ${missing.join(", ")}`);
      return;
    }
    candidates.push({
      title: str(o.title),
      releaseNote: str(o.releaseNote),
      files,
      ...(str(o.package) !== "" ? { package: str(o.package) } : {}),
    });
  });
  return { candidates, rejected };
}

/** A title compared the way a person would: case and runs of spaces do not make it new. */
export const titleKey = (t: string): string => t.trim().replace(/\u2011/g, "-").replace(/\s+/g, " ").toLowerCase();

export interface FilingPlan {
  file: Candidate[];
  /** Skipped: an open issue, or an earlier candidate in this run, has the title. */
  duplicates: Candidate[];
  /** Not duplicates, left for a later run because the cap was spent. */
  deferred: Candidate[];
}

export function planFilings(candidates: readonly Candidate[], openTitles: readonly string[]): FilingPlan {
  const seen = new Set(openTitles.map(titleKey));
  const plan: FilingPlan = { file: [], duplicates: [], deferred: [] };
  for (const c of candidates) {
    const key = titleKey(c.title);
    if (seen.has(key)) {
      plan.duplicates.push(c);
      continue;
    }
    // Reserve the title even when deferred, so a later copy of it is a
    // duplicate rather than a second deferral.
    seen.add(key);
    if (plan.file.length < FILING_CAP) plan.file.push(c);
    else plan.deferred.push(c);
  }
  return plan;
}

/**
 * Reader text must not answer the criterion question for us (review of PR
 * #3496): the filing gate reads the whole issue, so an id or the phrase
 * "serves no criterion" in a release note or title would read as answered.
 * A non-breaking hyphen (U+2011) keeps the text legible and out of the match.
 */
export function defuseCriterion(t: string): string {
  return t
    .replace(new RegExp(`\\b(${TRACKED_ID_PREFIX_SOURCE})-(?=[A-Z]?\\d)`, "g"), "$1\u2011")
    .replace(/serves no criterion/gi, m => m.replace(/ /g, "\u00a0"));
}

export function issueBody(c: Candidate): string {
  return [
    "## What must become true",
    "",
    defuseCriterion(c.title) + ".",
    "",
    "## Release note",
    "",
    ...defuseCriterion(c.releaseNote).split("\n").map(l => `> ${l}`),
    "",
    "## Files this will change",
    "",
    ...c.files.map(f => `- \`${defuseCriterion(f)}\``),
    "",
    "## Criterion question",
    "",
    CRITERION_QUESTION,
    "",
    "---",
    "",
    "Filed by `rungate adoption-issues` from the weekly dependency read (ADR-031).",
  ].join("\n");
}

export interface RunOptions {
  repo: string;
  write: boolean;
}

export interface RunResult {
  plan: FilingPlan | null;
  lines: string[];
  exit: number;
}

export const REFUSE_EXIT = 1;

export async function run(opts: RunOptions, candidates: readonly Candidate[], exec: GraphQlExec): Promise<RunResult> {
  const lines: string[] = [];
  let openTitles: string[];
  try {
    openTitles = (await readLiveIssues(opts.repo, false, exec)).map(i => i.title);
  } catch (e) {
    lines.push(`UNMEASURED: the open issues could not be read (${(e as Error).message}), so no title can be checked against them. Nothing was filed.`);
    return { plan: null, lines, exit: REFUSE_EXIT };
  }
  const plan = planFilings(candidates, openTitles);
  lines.push(
    `adoption-issues: ${candidates.length} candidate(s); file ${plan.file.length}, ` +
      `skip ${plan.duplicates.length} already open, defer ${plan.deferred.length} (cap ${FILING_CAP})`,
  );
  for (const c of plan.file) lines.push(`  file:      ${c.title}`);
  for (const c of plan.duplicates) lines.push(`  duplicate: ${c.title}`);
  for (const c of plan.deferred) lines.push(`  deferred:  ${c.title}`);
  if (!opts.write) {
    lines.push("Dry run: nothing written. Pass --write to apply.");
    return { plan, lines, exit: 0 };
  }
  let failed = 0;
  for (const c of plan.file) {
    try {
      const url = exec(["issue", "create", "--repo", opts.repo, "--title", defuseCriterion(c.title), "--body", issueBody(c)]).trim();
      lines.push(`  filed: ${url}`);
    } catch (e) {
      failed++;
      lines.push(`FAILED ${JSON.stringify(c.title)}: ${(e as Error).message}`);
    }
  }
  return { plan, lines, exit: failed > 0 ? REFUSE_EXIT : 0 };
}
