#!/usr/bin/env bun
/**
 * evals/incident-cases/score.ts: score a reviewer against the incident case
 * set, and keep or drop it against the committed baseline (#3208, from #1659).
 *
 *   bun evals/incident-cases/score.ts --reviewer <id> --findings <dir> \
 *       [--project <root>] [--date YYYY-MM-DD] \
 *       [--baseline-ref <git ref> --mode change|drift [--reader-change]] \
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
 * demotions, the payload carries the gate's inputs for the measurement:
 * `changedFiles` (the paths it changed) and `lineCounts` (path to line
 * count), which `drive.ts` recomputes from the measurement's two trees.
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
 * So is one whose rows list different files: `cases.json` is read from the
 * pull request's tree, and moving a row's `where` onto a file the payload
 * flags would turn MISSED into CAUGHT with the reviewer unchanged (#3220).
 * Once the set changes, the baseline is re-taken.
 *
 * ## Which reader scored it
 *
 * The score depends on the findings reader as much as on the reviewer, and
 * this script imports the reader from its own checkout, while the live gate
 * adjudicates with the release `.github/workflows/ai-review.yml` pins
 * (`bunx rungate@<version> ai-review-findings`). Every reading names the
 * reader that scored it: the files of the checkout's reader, each with its
 * git blob id, the gate's release, and whether the code the reader runs is
 * identical to that release's (SAME), is not (DIFFERENT), or could not be
 * compared (UNMEASURED). The code is the reader bundled, tree-shaken, with
 * what it uses from its imports, built from the checkout and from the
 * release's tag `v<version>`: the reader imports its constants from the file
 * that also holds the reviewer's prompt, and a prompt edit is not a reader
 * edit. In `change` mode a verdict is reached only when
 * the reader is SAME and the baseline was scored by the same release's
 * reader; otherwise it is UNMEASURED, because a score the reader moved is
 * not the reviewer's (#3220). `--reader-change` says the run is scoring a
 * reader change on purpose, and lifts both conditions. The daily `drift` run
 * records the reader and is not gated on it.
 *
 * Every refusal (bad arguments, a refused set, an unreadable baseline, DROP,
 * DRIFT) exits with `REFUSAL_EXIT`. UNMEASURED exits zero. With `--annotate`
 * it prints a warning annotation, so a run that scored nothing never looks
 * like a run that passed.
 *
 * What puts each case in front of the reviewer under test is `drive.ts`
 * beside this file (#1659): a measurement pull request per case, reviewed by
 * the deployed `ai-review` job, captured into `<findings>/<causedBy>.json`.
 */
import { spawnSync } from "child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { isBuiltin } from "module";
import { tmpdir } from "os";
import { join, relative, resolve, sep } from "path";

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

/**
 * The findings reader this script imports, relative to the checkout it runs
 * from, spelled as the import spells it: Bun resolves the extension.
 */
export const READER_ENTRY = "lib/scaffold/ai-review-findings";

/** The workflow whose adjudication step pins the release the live gate reads findings with. */
export const GATE_WORKFLOW = ".github/workflows/ai-review.yml";

/** The checkout this script, and so the reader it imports, runs from. */
const SCRIPT_ROOT = resolve(import.meta.dir, "../..");

/** A refused input, a refused set, DROP or DRIFT. The one non-zero exit. */
export const REFUSAL_EXIT = 2;

export type CaseVerdict = "CAUGHT" | "MISSED" | "UNMEASURED";

export interface CaseScore {
  causedBy: number;
  /** The row's `where`, as it wrote it: part of what was scored (#3220). */
  where: string[];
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
  /** The findings reader that scored it, and whether the live gate runs it. */
  reader: ReaderReading;
  why: string[];
}

/** Which findings reader scored a reading (#3220). */
export interface ReaderReading {
  /** The checkout's reader, which is the one that scored: each of its files with its git blob id. */
  files: Record<string, string>;
  /** The release the live gate adjudicates with, `rungate@<version>`, or `null` when it could not be read. */
  gate: string | null;
  /** SAME when every file in `files` is byte-identical at the gate's release tag. */
  match: "SAME" | "DIFFERENT" | "UNMEASURED";
  why: string;
}

export interface ScoreInput {
  set: IncidentCaseReading;
  reviewer: string;
  date: string;
  /** The raw payload for a causing pull request, or `null` when there is none. */
  payload: (causedBy: number) => string | null;
  /** The reader that scores it, as `readFindingsReader` read it. */
  reader: ReaderReading;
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
  const unmeasured = (why: string): CaseScore => ({ causedBy, where, verdict: "UNMEASURED", why });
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
      return { causedBy, where, verdict: "CAUGHT", why: `a ${String(severity)} finding in ${String(item[AI_REVIEW_FINDING_FIELDS.file])}` };
    }
  }
  return { causedBy, where, verdict: "MISSED", why: "" };
}

/** Score the reviewer against every confirmed row, or say why it cannot be. */
export function scoreIncidentCases(input: ScoreInput): ScoreReading {
  const base = { date: input.date, reviewer: input.reviewer, caught: 0, scored: 0, score: null, reader: input.reader };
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
  } else if (!cases.every(c => Array.isArray(c.where) && c.where.every((w: unknown) => typeof w === "string"))) {
    problems.push("the baseline does not record each case's where, so a row whose files moved cannot be told from one that did not");
  } else {
    // The score is recomputed from the baseline's own cases, so a hand edit to
    // one number cannot hide a DRIFT or force a KEEP.
    const caught = cases.filter(c => c.verdict === "CAUGHT").length;
    if (parsed.caught !== caught || parsed.scored !== cases.length || score !== caught / cases.length) {
      problems.push(`the baseline's score, caught and scored do not match its own cases (${caught} of ${cases.length} CAUGHT)`);
    }
  }
  const reader = parsed.reader;
  if (
    !isObject(reader) ||
    !(reader.gate === null || typeof reader.gate === "string") ||
    !["SAME", "DIFFERENT", "UNMEASURED"].includes(reader.match as string)
  ) {
    problems.push("the baseline does not name the findings reader that scored it");
  }
  return problems.length > 0 ? { problems } : (parsed as unknown as ScoreReading);
}

/**
 * A row's files the way the scorer compares them: the reader's spelling, each
 * once, sorted. JSON, not a join: a path may hold any separator a join uses.
 */
const filesKey = (where: string[]) => JSON.stringify([...new Set(where.map(w => normaliseRepoPath(w) ?? w))].sort());

/**
 * Keep or drop a change, or hold or flag a daily reading, against the baseline.
 * `readerChange` is `--reader-change`: the run scores a reader change on purpose.
 */
export function compareToBaseline(
  current: ScoreReading,
  baseline: BaselineRead,
  mode: "change" | "drift",
  { readerChange = false }: { readerChange?: boolean } = {},
): Verdict {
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
  // The same causes over different files are a different set (#3220). Each
  // cause's where lists compare as a sorted multiset, so a duplicated cause
  // pairs by content rather than by position.
  const filesOf = (cases: CaseScore[], n: number) =>
    JSON.stringify(
      cases
        .filter(c => c.causedBy === n)
        .map(c => filesKey(c.where))
        .sort(),
    );
  const movedRows = [...new Set(nowList)].filter(n => filesOf(baseline.reading.cases, n) !== filesOf(current.cases, n));
  if (movedRows.length > 0) {
    const each = movedRows.map(n => `#${n} where was ${filesOf(baseline.reading.cases, n)}, now ${filesOf(current.cases, n)}`);
    return {
      verdict: "UNMEASURED",
      why: `the baseline scored the same cases over different files (${each.join("; ")}); a score a where edit moved is not the reviewer's; re-take it`,
    };
  }
  const from = baseline.reading.score as number;
  const to = current.score;
  const moved = `${from} -> ${to}`;
  if (mode === "change") {
    const was = baseline.reading.reader;
    const now = current.reader;
    const lift = "pass --reader-change to score a reader change on purpose";
    if (!readerChange && now.match !== "SAME") {
      return {
        verdict: "UNMEASURED",
        why: `the findings reader that scored this is not shown to be the one the live gate runs (${now.match}: ${now.why}); a score the reader moved is not the reviewer's; ${lift}`,
      };
    }
    if (!readerChange && (was.match !== "SAME" || was.gate !== now.gate)) {
      return {
        verdict: "UNMEASURED",
        why: `the baseline was scored by ${was.match === "SAME" ? `${was.gate}'s reader` : `a reader not shown to be the gate's (${was.match})`}, and this by ${now.gate}'s; a score the reader moved is not the reviewer's; ${lift}`,
      };
    }
    const purpose = readerChange ? `; scored by the checkout's reader on purpose (--reader-change), reader ${now.match}` : "";
    return to > from
      ? { verdict: "KEEP", why: `the change raises the score (${moved})${purpose}` }
      : { verdict: "DROP", why: `the change does not raise the score (${moved}); a change to the reviewer is kept only when it does${purpose}` };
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

// ── The reader ───────────────────────────────────────────────────────────

/**
 * The reader in `root` as one module: `READER_ENTRY`, resolved the way the
 * script's own import resolves it, bundled with everything it uses from what
 * it imports and nothing else. Tree-shaking is the point. `ai-review-step.ts`
 * holds the constants the reader reads and the reviewer's prompt, so
 * comparing its bytes would call a prompt edit a reader edit; comparing the
 * bundle compares only the code the reader runs.
 */
async function bundleReader(checkout: string): Promise<{ code: string; files: string[] } | { why: string }> {
  // The real path: Bun resolves through symlinks (macOS's /var is
  // /private/var), and a file named relative to the unresolved path is a
  // climb out of the checkout and back in.
  let root: string;
  let entry: string;
  try {
    root = realpathSync(checkout);
    entry = Bun.resolveSync(`./${READER_ENTRY}`, root);
  } catch {
    return { why: `${READER_ENTRY} resolves to no module in ${checkout}` };
  }
  let built: Awaited<ReturnType<typeof Bun.build>>;
  try {
    built = await Bun.build({
      entrypoints: [entry],
      root,
      target: "bun",
      packages: "external",
      metafile: true,
      // Not identifiers: minified names are handed out across the whole
      // bundle, so one real change renames the rest and the diff of two
      // bundles stops pointing at it.
      minify: { whitespace: true, syntax: true, identifiers: false },
    });
  } catch (e) {
    // A failed build throws an AggregateError whose message is only "Bundle failed".
    const errors = (e as AggregateError).errors;
    const detail = Array.isArray(errors) && errors.length > 0 ? errors.map(String).join("; ") : (e as Error).message;
    return { why: `the reader in ${root} does not build (${detail})` };
  }
  if (!built.success || built.outputs.length !== 1) {
    return { why: `the reader in ${root} does not build (${built.logs.map(String).join("; ")})` };
  }
  const code = await built.outputs[0]!.text();
  const packages = new Bun.Transpiler({ loader: "js" })
    .scanImports(code)
    .map(i => i.path)
    .filter(p => !isBuiltin(p));
  if (packages.length > 0) {
    return { why: `the reader imports the package ${packages.join(", ")}, whose version is the lockfile's and is not compared here` };
  }
  // The bundler names its inputs relative to the working directory.
  const files = Object.keys(built.metafile?.inputs ?? {})
    .map(f => relative(root, resolve(f)).split(sep).join("/"))
    .sort();
  if (files.length === 0) return { why: `the bundler named no file it read for the reader in ${root}` };
  const outside = files.filter(f => f.startsWith("../") || f === "..");
  if (outside.length > 0) return { why: `the reader reads ${outside.join(", ")}, outside the checkout ${root}` };
  return { code, files };
}

/**
 * Which findings reader a run in `root` scores with, and whether it is the one
 * the live gate runs (#3220): the checkout's reader bundled, against the same
 * reader bundled from the gate's release tag. A package import is UNMEASURED,
 * because its version is not compared.
 */
export async function readFindingsReader(root: string): Promise<ReaderReading> {
  const files: Record<string, string> = {};
  const unmeasured = (why: string, gate: string | null = null): ReaderReading => ({ files, gate, match: "UNMEASURED", why });
  const now = await bundleReader(root);
  if ("why" in now) return unmeasured(now.why);
  for (const file of now.files) {
    const hashed = spawnSync("git", ["-C", root, "hash-object", "--", file], { encoding: "utf-8" });
    if (hashed.status !== 0) return unmeasured(`git could not hash ${file} (${(hashed.stderr || "").trim()})`);
    files[file] = hashed.stdout.trim();
  }

  let workflow: string;
  try {
    workflow = readFileSync(join(root, GATE_WORKFLOW), "utf-8");
  } catch {
    return unmeasured(`${GATE_WORKFLOW} cannot be read, so which reader the live gate runs is unknown`);
  }
  const pins = [...new Set([...workflow.matchAll(/\bbunx rungate@(\S+) ai-review-findings\b/g)].map(m => m[1]!))];
  if (pins.length !== 1) {
    return unmeasured(
      pins.length === 0
        ? `${GATE_WORKFLOW} runs no 'bunx rungate@<version> ai-review-findings', so which reader the live gate runs is unknown`
        : `${GATE_WORKFLOW} adjudicates with ${pins.length} releases (${pins.join(", ")}), so which reader the live gate runs is not one answer`,
    );
  }
  const version = pins[0]!;
  const gate = `rungate@${version}`;
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    return unmeasured(`the gate's pin ${gate} is not an exact version, so no release tag names its reader`, gate);
  }
  // RELEASING.md tags the commit a release publishes from as v<version>.
  const tag = `refs/tags/v${version}`;
  const tagged = spawnSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", `${tag}^{commit}`], { encoding: "utf-8" });
  if (tagged.status !== 0) {
    return unmeasured(`git has no tag v${version} for ${gate} (a shallow clone, or tags not fetched), so its reader cannot be compared`, gate);
  }

  // Which files changed since the tag, said beside the verdict; never the verdict itself.
  const changed: string[] = [];
  for (const [file, blob] of Object.entries(files)) {
    // ls-tree prints nothing for a path the tag lacks, and fails only when git cannot read the tag.
    const ls = spawnSync("git", ["-C", root, "ls-tree", tag, "--", file], { encoding: "utf-8" });
    if (ls.status !== 0) return unmeasured(`git could not read ${file} at v${version} (${(ls.stderr || "").trim()})`, gate);
    const released = ls.stdout.trim().split(/\s+/)[2];
    if (released === undefined) changed.push(`${file} (absent at v${version})`);
    else if (released !== blob) changed.push(file);
  }

  // The release's tree, for the directories the checkout's reader reads from,
  // bundled the same way. A release whose reader reaches outside them does not
  // build, and reads UNMEASURED.
  const scratch = mkdtempSync(join(tmpdir(), "incident-reader-"));
  try {
    const dirs = [...new Set(now.files.map(f => f.split("/")[0]!))];
    const tar = join(scratch, "release.tar");
    const archived = spawnSync("git", ["-C", root, "archive", "--format=tar", "-o", tar, tag, "--", ...dirs], { encoding: "utf-8" });
    if (archived.status !== 0) return unmeasured(`git could not archive ${dirs.join(", ")} at v${version} (${(archived.stderr || "").trim()})`, gate);
    const tree = join(scratch, "tree");
    mkdirSync(tree);
    const unpacked = spawnSync("tar", ["-xf", tar, "-C", tree], { encoding: "utf-8" });
    if (unpacked.status !== 0) return unmeasured(`tar could not unpack v${version}'s tree (${(unpacked.stderr || "").trim()})`, gate);
    const released = await bundleReader(tree);
    if ("why" in released) return unmeasured(`${gate}'s reader cannot be bundled: ${released.why}`, gate);
    const since = changed.length === 0 ? "no file of it changed" : `changed since: ${changed.join(", ")}`;
    return released.code === now.code
      ? { files, gate, match: "SAME", why: `the code the checkout's reader runs is identical to ${gate}'s (${since})` }
      : { files, gate, match: "DIFFERENT", why: `the code the checkout's reader runs differs from ${gate}'s (${since})` };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** One line naming the reader, for the log and the job summary. */
function describeReader(r: ReaderReading): string {
  const files = Object.keys(r.files);
  const scored = files.length === 0 ? `the checkout's ${READER_ENTRY}` : `the checkout's (${files.join(", ")})`;
  return `${scored}; the live gate runs ${r.gate ?? "an unknown release"}; ${r.match}: ${r.why}`;
}

// ── The script ───────────────────────────────────────────────────────────

const USAGE =
  "usage: score.ts --reviewer <id> --findings <dir> [--project <root>] [--date YYYY-MM-DD] " +
  "[--baseline-ref <ref> --mode change|drift [--reader-change]] [--out <file>] [--summary <file>] [--annotate]";

/** Annotation text is one line, with the workflow-command escapes applied. */
const oneLine = (s: string) => escapeAnnotation(s.replace(/\s+/g, " ").trim());

/** `readReader` stands in for `readFindingsReader` in tests; the default reads this script's own checkout. */
export async function main(
  argv: string[],
  readReader: (root: string) => ReaderReading | Promise<ReaderReading> = readFindingsReader,
): Promise<number> {
  const opts: Record<string, string> = {};
  let annotate = false;
  let readerChange = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--annotate") {
      annotate = true;
      continue;
    }
    if (a === "--reader-change") {
      readerChange = true;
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
  if (readerChange && mode !== "change") return refuse("--reader-change goes with --mode change: only a change can be a reader change");

  const root = resolve(opts.project ?? ".");
  const findingsDir = resolve(opts.findings);
  const reading = scoreIncidentCases({
    set: readIncidentCases(root),
    reviewer,
    date,
    reader: await readReader(SCRIPT_ROOT),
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
  say(`  reader: ${describeReader(reading.reader)}`);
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
    verdict = compareToBaseline(reading, baseline, mode, { readerChange });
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
