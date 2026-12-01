#!/usr/bin/env bun
/**
 * evals/incident-cases/score.ts: score a reviewer against the incident case
 * set, and keep or drop it against the committed baseline (#3208, from #1659).
 *
 *   bun evals/incident-cases/score.ts --reviewer <id> --findings <dir> \
 *       [--project <root>] [--date YYYY-MM-DD] \
 *       [--baseline-ref <git ref> --mode change|drift] \
 *       [--out <file>] [--summary <file>] [--annotate]
 *
 * ## What a score is
 *
 * Only confirmed rows are scored (`lib/incident-cases.ts`). For each one,
 * `<findings>/<causedBy>.json` is the findings payload the reviewer under
 * test wrote for the pull request that caused the incident, in the contract's
 * shape, plus a `reviewer` key naming which reviewer wrote it. A case is
 * **CAUGHT** when the payload holds a finding the reviewer's own reader keeps
 * blocking (`blockingReported` from `readAiReviewFindings`) in a file the bug
 * lived in, and **MISSED** otherwise. An advisory finding in the right file is
 * a miss: the incident reached `main`, and only a blocking finding would have
 * stopped it. So is a blocking-severity finding the reader demotes, such as
 * one claiming the outcome of a test nobody ran: the real gate does not block
 * on it. Files compare through `normaliseRepoPath`, the reader's own spelling
 * of a path.
 *
 * The live gate also demotes a blocking finding that names a file outside the
 * pull request, or cites a line past the end of its file. To apply the same
 * demotions, the payload carries the inputs the causing review run had:
 * `changedFiles` (the paths it changed) and `lineCounts` (path to line count).
 * A payload without them reads UNMEASURED, because scoring without them would
 * count CAUGHT a finding the gate let through.
 *
 * ## The whole set, or UNMEASURED
 *
 * The score is CAUGHT over the confirmed rows. If any confirmed row has no
 * payload, an unreadable one, or one recorded under a different reviewer,
 * the reading is UNMEASURED and names the row. A score over "the cases we
 * had payloads for" covers a different set every run and cannot be compared
 * with the baseline. A set with no confirmed row is UNMEASURED too. A case
 * set the reader refuses is REFUSED.
 *
 * ## Keep or drop
 *
 * `--baseline-ref` reads `evals/incident-cases/baseline.json` at that ref.
 * It is a MEASURED reading this script wrote, committed as the accepted score.
 * In `change` mode, for a pull request that touches the reviewer, a score
 * above the baseline is KEEP and anything else is DROP. In `drift` mode, the
 * daily run of the reviewer on `main`, a score below the baseline is DRIFT
 * and anything else is HELD. A baseline taken over a different case list is
 * not comparable: the verdict is UNMEASURED and names the cases that differ.
 * Once the set changes, the baseline is re-taken.
 *
 * Every refusal (bad arguments, a refused set, an unreadable baseline, DROP,
 * DRIFT) exits with `REFUSAL_EXIT`. UNMEASURED exits zero. With `--annotate`
 * it prints a warning annotation, so a run that scored nothing never looks
 * like a run that passed.
 *
 * What puts each case in front of the reviewer under test is not here yet.
 * #1659 builds it: measurement pull requests the deployed `ai-review` job
 * reviews. Until it lands, every confirmed case reads UNMEASURED: no
 * findings payload.
 */
import { spawnSync } from "child_process";
import { appendFileSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";

import { readIncidentCases, type IncidentCaseReading } from "../../lib/incident-cases";
import {
  AI_REVIEW_FINDING_FIELDS,
  escapeAnnotation,
  normaliseRepoPath,
  readAiReviewFindings,
  scopeMeasured,
  type AiReviewLineCountReading,
} from "../../lib/scaffold/ai-review-findings";

/** The accepted score, relative to a project root. */
export const BASELINE_PATH = "evals/incident-cases/baseline.json";

/** A refused input, a refused set, DROP or DRIFT. The one non-zero exit. */
export const REFUSAL_EXIT = 2;

export type CaseVerdict = "CAUGHT" | "MISSED" | "UNMEASURED";

export interface CaseScore {
  causedBy: number;
  verdict: CaseVerdict;
  /** Which finding caught it, or why it could not be scored. Empty for a plain miss. */
  why: string;
}

export interface ScoreReading {
  reading: "MEASURED" | "UNMEASURED" | "REFUSED";
  /** The day the reading was taken, `YYYY-MM-DD`. */
  date: string;
  /** Which reviewer the payloads had to come from. */
  reviewer: string;
  /** One per confirmed row, in the set's order. */
  cases: CaseScore[];
  caught: number;
  scored: number;
  /** `caught / scored`, and `null` unless MEASURED. */
  score: number | null;
  why: string[];
}

export interface ScoreInput {
  set: IncidentCaseReading;
  reviewer: string;
  date: string;
  /** The raw payload for a causing pull request, or `null` when there is none. */
  payload: (causedBy: number) => string | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The payload's `lineCounts` as the reader takes them, or `null` when they
 * are absent or a count is not a whole number. Keyed like
 * `readAiReviewLineCounts`: a path `normaliseRepoPath` cannot spell gets no
 * entry, and two spellings of one file keep the larger count.
 */
function lineCountsFrom(value: unknown): AiReviewLineCountReading | null {
  if (!isObject(value)) return null;
  const counts = new Map<string, number>();
  for (const [path, n] of Object.entries(value)) {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return null;
    const key = normaliseRepoPath(path);
    if (key !== null) counts.set(key, Math.max(counts.get(key) ?? 0, n));
  }
  return { status: "MEASURED", counts, reason: null, detail: `${counts.size} line count(s) carried by the payload` };
}

function scoreCase(where: string[], causedBy: number, reviewer: string, raw: string | null): CaseScore {
  const unmeasured = (why: string): CaseScore => ({ causedBy, verdict: "UNMEASURED", why });
  if (raw === null) return unmeasured(`no findings payload for #${causedBy}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return unmeasured(`the payload for #${causedBy} is not JSON (${(e as Error).message})`);
  }
  const recorded = isObject(parsed) ? parsed.reviewer : undefined;
  if (typeof recorded !== "string" || recorded.trim() === "") {
    return unmeasured(`the payload for #${causedBy} names no reviewer, so it cannot be attributed`);
  }
  if (recorded !== reviewer) {
    return unmeasured(`the payload for #${causedBy} was recorded under reviewer ${recorded}, and this reading scores ${reviewer}`);
  }
  const obj = parsed as Record<string, unknown>;
  const changed = obj.changedFiles;
  if (!Array.isArray(changed) || !changed.every(f => typeof f === "string")) {
    return unmeasured(`the payload for #${causedBy} carries no changedFiles list, so the gate's demotion of a finding outside the pull request cannot be applied`);
  }
  const counts = lineCountsFrom(obj.lineCounts);
  if (counts === null) {
    return unmeasured(`the payload for #${causedBy} carries no readable lineCounts, so the gate's demotion of a line past the end of a file cannot be applied`);
  }
  const read = readAiReviewFindings(raw, scopeMeasured(changed), null, null, counts);
  if (read.outcome === "UNMEASURED") {
    return unmeasured(`the findings reader could not read the payload for #${causedBy}: ${read.unmeasuredReasons.join(", ")}`);
  }
  const files = new Set<string>();
  for (const entry of where) {
    const spelled = normaliseRepoPath(entry);
    if (spelled === null) return unmeasured(`the row for #${causedBy} lists ${JSON.stringify(entry)}, which is not a comparable repository path`);
    files.add(spelled);
  }
  // `blockingReported`, never `reported` filtered by severity here: the reader
  // decides what blocks, and a second decider would count a finding it demoted.
  for (const item of read.blockingReported ?? []) {
    if (!isObject(item)) continue;
    const file = normaliseRepoPath(item[AI_REVIEW_FINDING_FIELDS.file]);
    if (file !== null && files.has(file)) {
      const severity = item[AI_REVIEW_FINDING_FIELDS.severity];
      return { causedBy, verdict: "CAUGHT", why: `a ${String(severity)} finding in ${String(item[AI_REVIEW_FINDING_FIELDS.file])}` };
    }
  }
  return { causedBy, verdict: "MISSED", why: "" };
}

/** Score the reviewer against every confirmed row, or say why it cannot be. */
export function scoreIncidentCases(input: ScoreInput): ScoreReading {
  const base = { date: input.date, reviewer: input.reviewer, caught: 0, scored: 0, score: null };
  if (input.set.reading === "REFUSED") {
    return { ...base, reading: "REFUSED", cases: [], why: input.set.problems };
  }
  const { rows, confirmed } = input.set;
  const counted = `the set holds ${rows.length} rows, ${confirmed.length} confirmed`;
  if (confirmed.length === 0) {
    return {
      ...base,
      reading: "UNMEASURED",
      cases: [],
      why: [`${counted}: there is no confirmed case to score. Only a person confirms a case (evals/incident-cases/README.md)`],
    };
  }
  const cases = confirmed.map(c => scoreCase(c.where, c.causedBy, input.reviewer, input.payload(c.causedBy)));
  const missing = cases.filter(c => c.verdict === "UNMEASURED");
  const caught = cases.filter(c => c.verdict === "CAUGHT").length;
  const scored = cases.length - missing.length;
  if (missing.length > 0) {
    return {
      ...base,
      reading: "UNMEASURED",
      cases,
      caught,
      scored,
      why: [
        `${counted}; ${missing.length} could not be scored (${missing.map(c => `#${c.causedBy}`).join(", ")}), ` +
          `so this is not a score over the whole set`,
      ],
    };
  }
  return { ...base, reading: "MEASURED", cases, caught, scored, score: caught / scored, why: [counted] };
}

// ── The baseline ─────────────────────────────────────────────────────────

export type BaselineRead = { state: "ABSENT"; where: string } | { state: "READ"; reading: ScoreReading };

export type Verdict = {
  verdict: "KEEP" | "DROP" | "HELD" | "DRIFT" | "UNMEASURED";
  why: string;
};

/** A committed baseline, or every reason it is not one. Never read as zero. */
export function parseBaseline(text: string): ScoreReading | { problems: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { problems: [`the baseline is not JSON (${(e as Error).message})`] };
  }
  if (!isObject(parsed)) return { problems: ["the baseline is not an object"] };
  const problems: string[] = [];
  if (parsed.reading !== "MEASURED") problems.push("the baseline is not a MEASURED reading");
  const score = parsed.score;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
    problems.push("the baseline's score is not a number from 0 to 1");
  }
  const cases = parsed.cases;
  if (!Array.isArray(cases) || cases.length === 0 || !cases.every(c => isObject(c) && Number.isInteger(c.causedBy))) {
    problems.push("the baseline does not list the cases it was scored over");
  } else {
    // The score is recomputed from the baseline's own cases, so a hand edit to
    // one number cannot hide a DRIFT or force a KEEP.
    const caught = cases.filter(c => c.verdict === "CAUGHT").length;
    if (parsed.caught !== caught || parsed.scored !== cases.length || score !== caught / cases.length) {
      problems.push(`the baseline's score, caught and scored do not match its own cases (${caught} of ${cases.length} CAUGHT)`);
    }
  }
  return problems.length > 0 ? { problems } : (parsed as unknown as ScoreReading);
}

/** Keep or drop a change, or hold or flag a daily reading, against the baseline. */
export function compareToBaseline(current: ScoreReading, baseline: BaselineRead, mode: "change" | "drift"): Verdict {
  if (current.reading !== "MEASURED" || current.score === null) {
    return { verdict: "UNMEASURED", why: "the reviewer under test could not be scored over the whole set" };
  }
  if (baseline.state === "ABSENT") {
    return { verdict: "UNMEASURED", why: `no baseline at ${baseline.where}: there is no accepted score to compare against` };
  }
  // Compared as sorted lists, not sets: the same cases counted a different
  // number of times are a different denominator.
  const wasList = baseline.reading.cases.map(c => c.causedBy).sort((a, b) => a - b);
  const nowList = current.cases.map(c => c.causedBy).sort((a, b) => a - b);
  if (wasList.join(",") !== nowList.join(",")) {
    const was = new Set(wasList);
    const now = new Set(nowList);
    const list = (ns: number[]) => (ns.length === 0 ? "none" : ns.map(n => `#${n}`).join(", "));
    return {
      verdict: "UNMEASURED",
      why:
        `the baseline was scored over a different set (added ${list(nowList.filter(n => !was.has(n)))}; ` +
        `removed ${list(wasList.filter(n => !now.has(n)))}; ${wasList.length} cases then, ${nowList.length} now); re-take it`,
    };
  }
  const from = baseline.reading.score as number;
  const to = current.score;
  const moved = `${from} -> ${to}`;
  if (mode === "change") {
    return to > from
      ? { verdict: "KEEP", why: `the change raises the score (${moved})` }
      : { verdict: "DROP", why: `the change does not raise the score (${moved}); a change to the reviewer is kept only when it does` };
  }
  return to < from
    ? { verdict: "DRIFT", why: `the reviewer on main scores below its baseline (${moved})` }
    : { verdict: "HELD", why: `the reviewer on main holds its baseline (${moved})` };
}

/** `git ls-tree` decides presence, so a ref git cannot read is never an absent file. */
function readBaselineAt(root: string, ref: string): BaselineRead | { problems: string[] } {
  const ls = spawnSync("git", ["-C", root, "ls-tree", ref, "--", BASELINE_PATH], { encoding: "utf-8" });
  if (ls.status !== 0) return { problems: [`git could not read ${ref} (${(ls.stderr || "").trim()})`] };
  if (ls.stdout.trim() === "") return { state: "ABSENT", where: `${ref}:${BASELINE_PATH}` };
  const show = spawnSync("git", ["-C", root, "show", `${ref}:${BASELINE_PATH}`], { encoding: "utf-8" });
  if (show.status !== 0) return { problems: [`git could not show ${ref}:${BASELINE_PATH} (${(show.stderr || "").trim()})`] };
  const parsed = parseBaseline(show.stdout);
  return "problems" in parsed ? parsed : { state: "READ", reading: parsed };
}

// ── The script ───────────────────────────────────────────────────────────

const USAGE =
  "usage: score.ts --reviewer <id> --findings <dir> [--project <root>] [--date YYYY-MM-DD] " +
  "[--baseline-ref <ref> --mode change|drift] [--out <file>] [--summary <file>] [--annotate]";

/** Annotation text is one line, with the workflow-command escapes applied. */
const oneLine = (s: string) => escapeAnnotation(s.replace(/\s+/g, " ").trim());

export async function main(argv: string[]): Promise<number> {
  const opts: Record<string, string> = {};
  let annotate = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--annotate") {
      annotate = true;
      continue;
    }
    const known = ["--reviewer", "--findings", "--project", "--date", "--baseline-ref", "--mode", "--out", "--summary"];
    const value = argv[i + 1];
    if (!known.includes(a) || value === undefined || value.startsWith("--")) {
      console.log(`incident-eval: REFUSED: unexpected or incomplete argument ${a}\n${USAGE}`);
      return REFUSAL_EXIT;
    }
    opts[a.slice(2)] = value;
    i++;
  }
  const lines: string[] = [];
  const say = (s: string) => {
    lines.push(s);
    console.log(s);
  };
  const refuse = (why: string) => {
    say(`incident-eval: REFUSED: ${why}`);
    if (annotate) console.log(`::error title=Incident eval REFUSED::${oneLine(why)}`);
    if (opts.summary !== undefined) appendFileSync(opts.summary, lines.join("\n") + "\n");
    return REFUSAL_EXIT;
  };

  const reviewer = opts.reviewer?.trim();
  if (!reviewer) return refuse(`--reviewer is required: a reading that cannot say which reviewer it scored is a number about nothing\n${USAGE}`);
  if (opts.findings === undefined) return refuse(`--findings is required\n${USAGE}`);
  // A raw day stamp is the point here: the reading is dated by the day it was taken.
  const date = opts.date ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return refuse(`--date must be YYYY-MM-DD, not ${date}`);
  const mode = opts.mode;
  if ((opts["baseline-ref"] === undefined) !== (mode === undefined)) {
    return refuse("--baseline-ref and --mode go together");
  }
  if (mode !== undefined && mode !== "change" && mode !== "drift") return refuse(`--mode must be change or drift, not ${mode}`);

  const root = resolve(opts.project ?? ".");
  const findingsDir = resolve(opts.findings);
  const reading = scoreIncidentCases({
    set: readIncidentCases(root),
    reviewer,
    date,
    payload: n => {
      try {
        return readFileSync(join(findingsDir, `${n}.json`), "utf-8");
      } catch {
        // Absent and unreadable are one state for a case: no payload to score.
        // It is reported per case, never dropped from the set.
        return null;
      }
    },
  });
  if (reading.reading === "REFUSED") return refuse(`the case set is refused: ${reading.why.join("; ")}`);

  const scoreText = reading.score === null ? "no score" : `score ${reading.caught}/${reading.scored} = ${reading.score}`;
  say(`incident-eval: ${reading.reading}, ${date}, reviewer ${reviewer}: ${scoreText}`);
  for (const w of reading.why) say(`  ${w}`);
  for (const c of reading.cases) say(`  #${c.causedBy} ${c.verdict}${c.why ? `: ${c.why}` : ""}`);

  let verdict: Verdict | null = null;
  if (mode === "change" || mode === "drift") {
    const baseline = readBaselineAt(root, opts["baseline-ref"]!);
    if ("problems" in baseline) {
      // The reading was taken; keep it even though no verdict can be.
      if (opts.out !== undefined) writeFileSync(opts.out, JSON.stringify({ ...reading, verdict: null }, null, 2) + "\n");
      return refuse(`the baseline cannot be read: ${baseline.problems.join("; ")}`);
    }
    verdict = compareToBaseline(reading, baseline, mode);
    say(`verdict: ${verdict.verdict}: ${verdict.why}`);
  }

  if (opts.out !== undefined) writeFileSync(opts.out, JSON.stringify({ ...reading, verdict }, null, 2) + "\n");
  if (opts.summary !== undefined) appendFileSync(opts.summary, lines.join("\n") + "\n");
  if (annotate) {
    if (reading.reading === "UNMEASURED") {
      console.log(`::warning title=Incident eval UNMEASURED::${oneLine(reading.why.join("; "))}`);
    } else if (verdict?.verdict === "UNMEASURED") {
      console.log(`::warning title=Incident eval UNMEASURED::${oneLine(verdict.why)}`);
    }
  }
  if (verdict?.verdict === "DROP" || verdict?.verdict === "DRIFT") {
    if (annotate) console.log(`::error title=Incident eval ${verdict.verdict}::${oneLine(verdict.why)}`);
    return REFUSAL_EXIT;
  }
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
