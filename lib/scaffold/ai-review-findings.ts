/**
 * scaffold/ai-review-findings.ts — the AI review's findings contract, and the
 * blocking verdict derived from it (#631).
 *
 * ## Why the agent's verdict word is not the decider
 *
 * The reviewer is an agent, and an agent grading its own gate is the shape
 * this repo distrusts most. So the contract is: the agent writes a payload of
 * findings, each carrying a severity, and the blocking decision is computed
 * HERE from those severities. The verdict word is read for exactly one
 * purpose — to notice that the agent contradicted its own payload — and never
 * to decide anything. `prevalidationViolations` in `gates/workflow.test.ts` is
 * the shape being copied: a PASS carrying broken ids is a contradiction, not a
 * pass. Without that branch a writer could record the blocking list faithfully
 * and still be waved through, which is the fail-open that survives every test
 * written only against the happy path.
 *
 * ## Why the key is a constant and not a string
 *
 * #295, in that same function: the reader asked for `reading.broken`, a key no
 * writer ever produced and the schema never declared. The list was empty on
 * every run, so every FAIL fell through to "no broken ids were recorded" — an
 * absent key reads as an empty list reads as clean. One exported constant is
 * the whole fix: the step that reads the payload and the prompt that tells the
 * agent what to write name the same binding, so they cannot drift, and
 * `test/ai-review-findings.test.ts` fails the suite if a second spelling of it
 * appears anywhere in this module.
 *
 * ## Why the payload contract is read back (#1166)
 *
 * The prompt states a contract — "every one of those member names is required
 * on every finding" — and until #1166 nothing checked it. This module
 * validated a severity and a verdict word; `AI_REVIEW_FINDING_FIELDS` was
 * consumed only by `renderFinding`, which printed `(no file recorded)` and
 * carried on. So a BLOCKING finding with a fabricated `failure_scenario`, no
 * `file` and no `line` adjudicated identically to one with real evidence
 * under it, and the module's own philosophy — do not take the agent's word
 * for it — reached one level short of the thing the agent is asked to write.
 *
 * It is read back on blocking findings and nowhere else. See
 * `blockingContractViolations` for why that line and not a stricter one.
 *
 * ## Why so many ways to be UNMEASURED
 *
 * `0`, `{}`, `null` and `SKIP` are indistinguishable from success; UNMEASURED
 * is not (`.claude/rules/config-access.md`). A payload this module cannot read
 * is a review whose result nobody knows, and the states it can be in — no
 * file, unreadable file, not JSON, no declared key, a finding with no severity
 * — are different facts with different fixes, so each is named. None of them
 * reads as clean, and the derived decision is WITHHELD rather than defaulted:
 * `blocked` is `null` under an UNMEASURED reading.
 *
 * ## Where a finding points, and why that is not a question about whether it
 * is right (#1204)
 *
 * A blocking finding may name a file the pull request never touched. #1166
 * made a finding missing `file`, `line`, `summary` or `failure_scenario` its
 * own reading; that is a check on whether the payload is SELF-consistent, and
 * the payload is all it needs. "The file is not in the diff" compares the
 * payload against the PULL REQUEST, so it needs a second input — the list of
 * paths the pull request changed — and the reading is withheld until it has
 * one.
 *
 * **This is not a correctness filter and must never become one.** Nothing
 * here asks whether a finding is RIGHT. A reviewer that is wrong about real
 * code is a review problem, and suppressing findings on suspicion of being
 * wrong is the fail-open this module exists against. The only question asked
 * is whether the finding can be LOCATED, which is decidable from the diff
 * without reading the claim at all.
 *
 * And an unlocatable finding is **demoted, never dropped**. The tempting
 * repair is to filter it out of the blocking list and let the run go green —
 * which makes a review that discarded a finding byte-indistinguishable from a
 * review that found nothing. So CRC-B7 tags it `Pre-existing`: the finding is
 * carried in `reported` and in `unlocatableReported`, named in the
 * annotation, counted on the scope line, and does not get to block on its
 * own.
 *
 * #1204 wrote that refusal as `BLOCKING_FINDING_UNLOCATABLE`, a red required
 * check. CRC-B7's demotion satisfies #1204's own stated criterion — the
 * finding is not DROPPED — and does not redden a pull request over a defect
 * that was already on main, so the refusal is gone and the demotion is what
 * ships. The two were written against the same input on different branches;
 * this is the resolution, not an accident of the merge. Since #2855 the
 * demoted finding is still a thread to answer: it is placed on the first
 * changed file, and the ai-review-answered status holds the merge until a
 * person replies (the round itself only warns, #3584). The
 * demotion stops it blocking as a defect of this diff; one reply saying it
 * predates the pull request clears it.
 *
 * The second input is NOT SUPPLIED by any generated job yet, and the absent
 * state is named rather than silently skipped — `scope.status` is
 * `NOT_SUPPLIED`, `main` prints it on every run, and the verdict is exactly
 * what it was before. That is deliberately the third option, against the two
 * #1204 tabulated: skipping silently is Silent Default Substitution, and
 * refusing an absent list would redden consumers for a reason about our
 * release rather than about their code. The generated step runs
 * `bunx rungate@<generating version>`, so a consumer's workflow and its
 * adjudicator always come from the SAME release and cannot skew apart; the
 * absent state is reachable from a hand-run CLI and from a workflow older
 * than the half that supplies the list.
 *
 * ## The exit code
 *
 * Every refusal routes through `AI_REVIEW_REQUIRED_EXIT`, imported from
 * `./ai-review-step` and never re-declared here. One site to mutate, so
 * `test/ai-review-exit-binding.test.ts` can zero it and prove each refusal is
 * what the case observed. A later branch inlining its own literal would
 * survive that mutation and the case would go green having witnessed nothing.
 */

import { createHash } from "crypto";
import { readFileSync } from "fs";

/**
 * The contract itself is declared in `./ai-review-step`, beside the prompt
 * that asks a writer to honour it, and imported here rather than restated.
 *
 * That direction is forced and it is the right one anyway: `ai-review-step.ts`
 * has no relative imports, because `test/ai-review-scaffold.test.ts` builds a
 * mutant copy of it that runs from a temp directory. So the module holding the
 * contract cannot depend on the module reading it, and every name below has
 * exactly one declaration — which is the whole of #295's lesson. A reader and
 * a writer that merely agree today are two contracts, and nothing fails to
 * compile when they stop agreeing.
 *
 * Re-exported because the reader's own callers and tests name them, and a
 * second `export const` here would be the duplicate this paragraph is about.
 */
import {
  AI_REVIEW_BLOCK_VERDICT,
  AI_REVIEW_DEFECT_CLASS_MAX_LENGTH,
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_OPTIONAL_FINDING_FIELDS,
  AI_REVIEW_OUTCOME_LINE,
  AI_REVIEW_OVERRIDE_LABEL,
  AI_REVIEW_PASS_VERDICT,
  AI_REVIEW_REQUIRED_EXIT,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_SEVERITY_KEY,
  AI_REVIEW_SUMMARY_KEY,
  AI_REVIEW_THREAD_KEY_MARKER,
  AI_REVIEW_THREAD_UNKEYED_MARKER,
  AI_REVIEW_VERDICT_KEY,
  SEVERITY_RANK,
  type Severity,
  AI_REVIEW_UNTRUSTED_PATHS,
} from "./ai-review-step";

export {
  AI_REVIEW_BLOCK_VERDICT,
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_OPTIONAL_FINDING_FIELDS,
  AI_REVIEW_OUTCOME_LINE,
  AI_REVIEW_PASS_VERDICT,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_SEVERITY_KEY,
  AI_REVIEW_VERDICT_KEY,
  SEVERITY_RANK,
};
export type { Severity };

/**
 * Percent-encode a value before it is interpolated into a workflow command.
 *
 * ONE escaper, because there is one rule and a second copy is a second rule
 * nobody updates. GitHub parses `::command::` lines one per line, so a newline
 * inside an interpolated value starts a NEW command — and the payload this
 * reads is written by an agent that has just read untrusted branch content.
 *
 * Measured on wave 2 at `22c9da89`, not reasoned about: a finding titled
 * `benign\n::stop-commands::deadbeef\n::notice::all clear` made the reader emit
 * `::stop-commands::deadbeef` as its own line. That token disables all
 * subsequent workflow-command processing, so a BLOCKED review becomes
 * indistinguishable from a clean one — the exact failure this module exists to
 * prevent, reachable by writing a string.
 */
export function escapeAnnotation(value: unknown): string {
  return String(value)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

/** Annotation detail is capped: a megabyte of agent prose is not a message. */
export const AI_REVIEW_DETAIL_MAX = 300;

/** How many findings declared a class size, how many did not, and the total. */
export interface PopulationReading {
  /** Findings carrying a readable population. */
  declared: number;
  /** Findings carrying none, or one this cannot read. UNMEASURED, not one. */
  undeclared: number;
  /** Instances claimed by the declared findings. Never includes a default. */
  instances: number;
  /** #1883: payload indices whose declared count their own search did not return. */
  contradicted: number[];
  /** #1883: findings that declared a count and named no search, so it is not believed. */
  unbacked: number;
}

/**
 * One population value as a count, or `null`.
 *
 * ONE binding, so there is one thing to mutate and one place that decides
 * what counts as a class size. `"3"`, `0`, `-1`, `1.5` and `true` are all
 * things a model emits and none is a population; each returns `null` and the
 * finding is UNMEASURED rather than contributing a number nobody measured.
 *
 * A string is refused rather than parsed on purpose. `duplicateOf` in
 * `lib/filing-compliance.ts` went the other way for a good reason — it reads
 * a ledger written by two writers over two days — but this field is being
 * introduced now, with one producer and a contract, so accepting a second
 * spelling on day one is how the contract stops meaning anything.
 */
// ── #1883: the population is counted by a search, not declared ──────────
//
// Inline here and not in a module of its own: four mutation batteries copy
// this file into scratch with only `./ai-review-step` redirected, so a new
// import would make every one of their mutants fail to load.

/**
 * A finding's class size, counted by a search instead of declared (#1883,
 * CRC-N3).
 *
 * The reviewer used to write `population` as a number it chose. On #1877 it
 * wrote `1, 1, 1, —, —, 1, 2, 2, 3` across eleven rounds, every round naming
 * one file, and the next round kept finding another instance of the same
 * class. A self-reported count of absences carries no information when the
 * model emits the same value whatever the truth.
 *
 * So the count changes provenance. The reviewer names the literal text it
 * searched the cited file for (`populationSearch`), and the count is the
 * number of lines of that file carrying any of it — run here, not asserted
 * there. A declared `population` with no search behind it is UNMEASURED, not
 * believed. A declared number the search does not return is refused, and the
 * search's count stands.
 *
 * **Literal text, never a pattern or a command.** The payload is written by a
 * model reading the branch under review, so anything here that executes is
 * an injection route into CI, and a regular expression is a denial-of-service
 * route (catastrophic backtracking). A substring test over each line does
 * neither.

 */
/** At most this many search terms on one finding. A class is not a word list. */
export const POPULATION_SEARCH_MAX_TERMS = 5;
/** A term shorter than this matches nearly every line and counts nothing real. */
export const POPULATION_SEARCH_TERM_MIN = 3;
/** A term longer than this is a paste, not a search. */
export const POPULATION_SEARCH_TERM_MAX = 200;

export type PopulationVerdict =
  /** Neither a count nor a search: the finding said nothing about its class. */
  | { kind: "undeclared" }
  /** A count with no search behind it. UNMEASURED: it is not believed. */
  | { kind: "unbacked"; declared: number }
  /** A search that could not run, or that ran and matched nothing. */
  | { kind: "unmeasured"; why: string }
  /** The search ran; the count is its output, and any declared number agreed. */
  | { kind: "measured"; count: number }
  /** The search ran and returned a different number than the one declared. */
  | { kind: "contradicted"; declared: number; count: number };

/**
 * One declared population as a count, or `null`.
 *
 * `"3"`, `0`, `-1`, `1.5` and `true` are things a model emits and none is a
 * population. A string is refused rather than parsed: the field has one
 * producer and a contract, and a second accepted spelling is how a contract
 * stops meaning anything.
 */
export function declaredPopulation(value: unknown): number | null {
  if (typeof value !== "number") return null;
  return Number.isInteger(value) && value >= 1 ? value : null;
}

/** The search terms a finding names, or `null` when they are not a usable search. */
export function searchTerms(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > POPULATION_SEARCH_MAX_TERMS) return null;
  const terms: string[] = [];
  for (const t of value) {
    if (typeof t !== "string" || /[\r\n]/.test(t)) return null;
    if (t.length < POPULATION_SEARCH_TERM_MIN || t.length > POPULATION_SEARCH_TERM_MAX) return null;
    terms.push(t);
  }
  return terms;
}

/** How many lines carry at least one of the terms, compared literally. */
export function matchingLines(lines: readonly string[], terms: readonly string[]): number {
  let n = 0;
  for (const line of lines) if (terms.some(t => line.includes(t))) n++;
  return n;
}

/**
 * The one decision: what a finding's population is, given the cited file's
 * lines (`null` when the file could not be read).
 */
export function populationVerdict(
  declaredRaw: unknown,
  searchRaw: unknown,
  lines: readonly string[] | null,
): PopulationVerdict {
  const declared = declaredPopulation(declaredRaw);
  if (searchRaw === undefined) {
    return declared === null ? { kind: "undeclared" } : { kind: "unbacked", declared };
  }
  const terms = searchTerms(searchRaw);
  if (terms === null) {
    return {
      kind: "unmeasured",
      why:
        `its search is not 1 to ${POPULATION_SEARCH_MAX_TERMS} literal strings of ` +
        `${POPULATION_SEARCH_TERM_MIN} to ${POPULATION_SEARCH_TERM_MAX} characters on one line`,
    };
  }
  if (lines === null) return { kind: "unmeasured", why: "the cited file could not be read in the checkout" };
  const count = matchingLines(lines, terms);
  if (count === 0) return { kind: "unmeasured", why: "its search matches no line of the cited file, so it does not describe the cited site" };
  if (declared !== null && declared !== count) return { kind: "contradicted", declared, count };
  return { kind: "measured", count };
}

/** The count a verdict stands behind, or `null` when it measured nothing. */
export function verifiedPopulation(v: PopulationVerdict): number | null {
  return v.kind === "measured" || v.kind === "contradicted" ? v.count : null;
}

/**
 * #1883: the cited file's lines, read out of the checkout, or `null` when
 * it could not be read. Supplied by the command (`checkoutLineReader` in
 * `lib/ai-review-suppression.ts`, bounded to the checkout); `null` means no
 * checkout was given, and then every search is UNMEASURED.
 */
export type CitedLines = ((file: string) => readonly string[] | null) & {
  /**
   * CRC-B4 (#3546): the same file at the BASE ref, read from a ref the branch
   * cannot write. Absent is "no base reader", which keeps a finding blocking.
   */
  atBase?: (file: string) => readonly string[] | null;
  /**
   * The same file at the HEAD COMMIT, read from the object database. The
   * identifier pre-check prefers it to the working tree, which the reviewer can
   * write, so the head counts describe the commit the ledger names.
   */
  atHead?: (file: string) => readonly string[] | null;
  /** The head and base commits those two readers read, for the ledger row. */
  revisions?: { head: string | null; base: string | null };
  /**
   * #4689: the 12-hex digest (`findingId`) of the key a finding's thread is posted under, or `null` for a
   * finding with no key. Supplied by `productionSuppression` (it reads the checkout's line text, as the
   * poster does); absent is "no reader". Not imported here: this module is copied alone by mutation batteries.
   */
  digestOf?: (finding: unknown) => string | null;
};

/**
 * #4689: how a per-finding detail line names its finding: the gate's own number (0-based over the findings
 * left after repeat suppression, which is NOT a `--key` position) and the digest `ai-review-reply --key`
 * takes unchanged. A finding with no readable key prints `digest UNMEASURED`, never an empty digest.
 */
export function findingLabel(i: number, item: unknown, citedLines: CitedLines | null): string {
  let digest: string | null = null;
  try {
    digest = citedLines?.digestOf?.(item) ?? null;
  } catch {
    digest = null;
  }
  return `finding ${i} (digest ${digest !== null && /^[0-9a-f]{12}$/.test(digest) ? digest : "UNMEASURED"})`;
}

/**
 * One finding's population verdict (#1883). The count is the output of the
 * literal search the finding names, run over its cited file — never the
 * integer it declared. `populationVerdict` above holds the decision; this
 * only fetches the lines.
 */
export function findingPopulation(item: unknown, citedLines: CitedLines | null = null): PopulationVerdict {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return { kind: "undeclared" };
  const finding = item as Record<string, unknown>;
  const f = AI_REVIEW_FINDING_FIELDS;
  const file = finding[f.file];
  const lines = citedLines !== null && typeof file === "string" && file !== "" ? citedLines(file) : null;
  return populationVerdict(finding[f.population], finding[f.populationSearch], lines);
}

/**
 * Did the reviewer say how big each defect class was?
 *
 * #1651's acceptance line is *"a finding payload carries the sibling sites it
 * found, or states that it swept and found none"*, and this is the reading
 * that makes it checkable. It judges nothing and blocks nothing — it reports,
 * so the class instruction in `REVIEW.md` stops being prose with no
 * instrument (`.claude/rules/checks-must-be-able-to-fail.md`).
 *
 * `declared + undeclared` is the payload size and `instances` is a different
 * unit entirely. Do not add them, and do not render `instances` as though an
 * undeclared finding contributed one to it.
 */
// The parameter is `reported` and not `findings` on purpose: AC-8a counts
// every `findings:` spelling across this module and `ai-review-step.ts` and
// requires exactly one, so that nothing reads the payload key except through
// `AI_REVIEW_FINDINGS_KEY`. A parameter name is indistinguishable from a key
// read to that census, and widening the census to exclude parameter names
// would weaken the check to buy a nicer identifier here.
/**
 * #1651. The population reading, as the line a real run prints.
 *
 * `populationReading` without this was an instrument with no consumer — the
 * aggregate existed, its tests passed, and no review run computed it. That is
 * the defect this pull request describes, written into the fix for it, and it
 * was caught on review rather than by me.
 *
 * Returns `null` for an empty payload, because "0 of 0 findings declared a
 * class size" is not a reading anybody can act on and a notice on every clean
 * review is a notice nobody reads.
 *
 * `instances` is printed only when something declared one, and it is NEVER
 * added to the finding count: they are different units (see
 * `PopulationReading`). An undeclared finding is reported as undeclared and
 * contributes nothing — `.claude/rules/config-access.md`'s rule against
 * substituting a default for a measurement nobody took.
 */
export function populationNotice(reported: readonly unknown[], citedLines: CitedLines | null = null): string | null {
  if (reported.length === 0) return null;
  const { declared, undeclared, instances, contradicted, unbacked } = populationReading(reported, citedLines);
  const head = `${declared} of ${reported.length} finding(s) declared how many instances their class has`;
  const tail =
    declared === 0
      ? ""
      : `, covering ${instances} instance(s) in total`;
  const rest =
    undeclared === 0
      ? "."
      : `. ${undeclared} did not, so for those the class size is UNMEASURED — not one. ` +
        `REVIEW.md asks for the whole class in one finding; the cap counts classes, not instances.`;
  // #1883: the two ways a declared number is not believed, said by name.
  const backed =
    unbacked === 0
      ? ""
      : ` ${unbacked} declared a count with no search behind it, so it is UNMEASURED, not believed.`;
  const refused =
    contradicted.length === 0
      ? ""
      : ` Refused: finding(s) ${contradicted.join(", ")} declared a count their own search did not return; ` +
        `the search's count stands.`;
  return `${head}${tail}${rest}${backed}${refused}`;
}

export function populationReading(
  reported: readonly unknown[],
  citedLines: CitedLines | null = null,
): PopulationReading {
  let declared = 0;
  let undeclared = 0;
  let instances = 0;
  let unbacked = 0;
  const contradicted: number[] = [];
  reported.forEach((item, i) => {
    const v = findingPopulation(item, citedLines);
    if (v.kind === "unbacked") unbacked++;
    if (v.kind === "contradicted") contradicted.push(i);
    const n = verifiedPopulation(v);
    if (n === null) {
      undeclared++;
      return;
    }
    declared++;
    instances += n;
  });
  return { declared, undeclared, instances, contradicted, unbacked };
}

/**
 * One finding, rendered for an annotation — capped, naming file and summary.
 *
 * Deliberately does NOT escape. Escaping happens once, at the single emission
 * site in `main()`, because two escapers applied in sequence turn `%` into
 * `%2525` and the bug that produces is invisible until someone reads a log.
 * One rule, one binding, applied last.
 *
 * `tag` is CRC-B7's Important / Nit / Pre-existing, appended AFTER the cap
 * rather than before it. A tag inside the capped region is a tag a long
 * summary deletes, and the one finding whose attribution a reader most needs
 * is the verbose one — "this is not your bug" truncated away reads as "this
 * is your bug". `null` renders nothing at all, because a finding whose
 * severity the contract does not declare has no tag, and an empty bracket
 * would read as one.
 *
 * The INDEX is the payload index and stays the payload index whatever the
 * display order is. The refusal and the advisory notice share this numbering
 * (#1178), so a sort that renumbered would make `finding 3` mean two
 * different findings in two annotations about the same run.
 */
export function renderFinding(
  index: number,
  finding: Record<string, unknown>,
  tag: Severity | null = null,
  citedLines: CitedLines | null = null,
): string {
  const f = AI_REVIEW_FINDING_FIELDS;
  const where = finding[f.file] !== undefined
    ? `${String(finding[f.file])}:${String(finding[f.line] ?? "?")}`
    : "(no file recorded)";
  const what = finding[f.summary] !== undefined
    ? String(finding[f.summary])
    : "(no summary recorded)";
  const line = `finding ${index} is ${String(finding[f.severity])} at ${where}: ${what}`;
  const body =
    line.length > AI_REVIEW_DETAIL_MAX ? `${line.slice(0, AI_REVIEW_DETAIL_MAX)}…` : line;
  // The class size, AFTER the cap, for the same reason `tag` is: the finding
  // whose class a reader most needs is the verbose one, and "this is 9 of a
  // kind" truncated away reads as "this is one line". A finding that
  // declared none renders nothing here — an invented "(1 instance)" is the
  // default substitution `populationReading` exists to refuse.
  // #1883: the count a search returned, never the one declared.
  const verdict = findingPopulation(finding, citedLines);
  const population = verifiedPopulation(verdict);
  const refusedNote = verdict.kind === "contradicted" ? `, counted by search; it declared ${verdict.declared}` : "";
  const sized = population === null
    ? body
    : `${body} [${population} instance${population === 1 ? "" : "s"} of this shape${refusedNote}]`;
  return tag === null ? sized : `${sized} [${tag}]`;
}

/**
 * EVERY finding a reading counted, rendered — not only the blocking ones.
 *
 * `detail` is not this list and must not become it. It is populated inside
 * `if (blocks)` in the loop below, which is correct for a BLOCKED refusal:
 * that annotation names what is stopping the pull request, and enumerating
 * the advisory tail beside it buries the thing a maintainer has to act on.
 *
 * But it is wrong for a CONTRADICTION (#1178). The shape actually seen in CI
 * — `BLOCK over 0 of 1 blocking finding(s)`, on runs 39770912983 and
 * 39795440261 and at roughly 6 of the last 20 runs — is a verdict of BLOCK
 * over a payload whose findings are all advisory. Every one of them is
 * filtered out of `detail`, so the refusal printed the arithmetic and
 * nothing else, and the one observation the reviewer made was destroyed by
 * the code reporting it. A re-run returns CLEAN and writes no contradiction,
 * so the loss is permanent: #1170's finding is gone.
 *
 * Rendered through `renderFinding` at the same index, so this list is a
 * SUPERSET of `detail` built by the same function rather than a second
 * renderer that can drift — and the contradiction arm uses it INSTEAD of
 * `detail`, never alongside it, which is what keeps a blocking finding from
 * being printed twice.
 *
 * Every item is already known to be an object carrying a declared severity
 * by the time a reading is anything other than UNMEASURED, so the fallback
 * arm is unreachable from `aiReviewRefusal`. It exists because the function
 * is exported and `unknown[]` is what it is handed: a renderer that throws
 * on a shape it was told it would never see is a refusal nobody can read.
 *
 * The result is indexed BY PAYLOAD INDEX and is deliberately not sorted here.
 * Callers that display it order it with `tagOrder`, and they have to: this
 * array is subscripted by `advisoryNotice` (`all[i]`, where `i` is the item's
 * position in `reported`), so a sort applied inside would silently re-point
 * every one of those lookups at a different finding. Rendering and ordering
 * are separate jobs and the bug that merges them is invisible.
 */
export function renderCountedFindings(
  reported: unknown[] | null,
  tags: readonly (Severity | null)[] | null = null,
  citedLines: CitedLines | null = null,
): string[] {
  if (reported === null) return [];
  return reported.map((item, i) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? renderFinding(i, item as Record<string, unknown>, tags?.[i] ?? null, citedLines)
      : `finding ${i} is ${JSON.stringify(item)}`,
  );
}

/** The annotation title the script prints its refusal under. */
export const AI_REVIEW_FINDINGS_TITLE = "AI review findings";

/**
 * The annotation title the advisory tail is printed under.
 *
 * A SEPARATE title from `AI_REVIEW_FINDINGS_TITLE`, deliberately. The refusal
 * is a thing somebody has to act on before the pull request moves; this is a
 * thing somebody has to answer before it merges, and GitHub groups
 * annotations by title. One title for both would make the advisory tail
 * read, in the checks UI, as part of the refusal — which is the misattribution
 * `blockingContractViolations` is about, arriving from the other direction.
 */
export const AI_REVIEW_ADVISORY_TITLE = "AI review advisory findings";

/** CRC-N4 (#1586). Repeats that were dropped, named rather than counted. */
export const AI_REVIEW_SUPPRESSED_TITLE = "AI review repeats not reported again";

/** CRC-N4 (#1586). The history could not be compared — not "no repeats". */
export const AI_REVIEW_SUPPRESSED_UNMEASURED_TITLE = "AI review repeat check UNMEASURED";

/**
 * #1651. How many of this round's findings said how big their class is.
 *
 * Its own title, for `AI_REVIEW_ADVISORY_TITLE`'s reason: this is not a
 * finding and nobody has to act on it. It is the reading that tells us
 * whether the class-naming instruction in `REVIEW.md` is being followed —
 * which, before this, nothing anywhere computed.
 */
export const AI_REVIEW_POPULATION_TITLE = "AI review class sizes declared";

/**
 * #1653 / CRC-A7. The reviewer's summary, beside the number of findings its
 * payload listed. `REVIEW.md` asks the summary to open with that number, as
 * a numeral, and to say plainly when it is 0.
 */
export interface AiReviewSummary {
  /** The summary as written, or `null` when the payload carried none usable. */
  text: string | null;
  /** How many findings the payload listed, before any repeat was suppressed. */
  listed: number;
}

export type AiReviewSummaryKind = "OPENS_WITH_COUNT" | "WRONG_COUNT" | "NO_COUNT" | "ABSENT";

/** Its own title, for `AI_REVIEW_POPULATION_TITLE`'s reason: it decides nothing. */
export const AI_REVIEW_SUMMARY_TITLE = "AI review summary";

/** A summary as the payload carried it: a non-blank string, or nothing. */
function summaryText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Whether the summary opens with the count it should. The count is the WHOLE
 * leading numeral, so "20 findings" over a list of 2 is a wrong count and
 * not a match on its first digit, and a zero said in words is no count.
 */
export function summaryReading(s: AiReviewSummary): {
  kind: AiReviewSummaryKind;
  says: number | null;
  listed: number;
} {
  if (s.text === null) return { kind: "ABSENT", says: null, listed: s.listed };
  const m = /^(\d+)/.exec(s.text);
  if (m === null) return { kind: "NO_COUNT", says: null, listed: s.listed };
  const says = Number(m[1]);
  return { kind: says === s.listed ? "OPENS_WITH_COUNT" : "WRONG_COUNT", says, listed: s.listed };
}

/**
 * The summary reading as one notice line, opening with its kind, or `null`
 * when no findings list was read: with no count there is nothing to judge
 * the summary against, and ABSENT would say the reviewer wrote a list and
 * left the key out.
 */
export function summaryNotice(reading: AiReviewFindingsReading): string | null {
  if (reading.summary === undefined) return null;
  const r = summaryReading(reading.summary);
  const text = reading.summary.text;
  if (r.kind === "OPENS_WITH_COUNT") {
    return `OPENS_WITH_COUNT — the summary opens with ${r.listed}, the number of findings the payload lists: ${text}`;
  }
  if (r.kind === "WRONG_COUNT") {
    return `WRONG_COUNT — the summary opens with ${r.says}, but the payload lists ${r.listed} finding(s): ${text}`;
  }
  if (r.kind === "NO_COUNT") {
    return `NO_COUNT — the summary does not open with a number; the payload lists ${r.listed} finding(s): ${text}`;
  }
  return (
    `ABSENT — the payload carries no '${AI_REVIEW_SUMMARY_KEY}'. REVIEW.md asks for one that opens ` +
    `with the number of findings (${r.listed} here) and says plainly when there is nothing to fix.`
  );
}

/**
 * A stable identity for one finding, so an answer can name it.
 *
 * @identity file+summary — whitespace-collapsed and case-folded, FNV-1a, 8
 * hex characters. Total: every finding gets a key, and it is never `null`.
 *
 * **This is the ADJUDICATION key** — "has this advisory already been counted
 * on this run". Within one payload there is only one version of the file, so
 * the line genuinely does not matter, and keying on it would split one
 * finding into two across a reformat.
 *
 * Its sibling is `carryKey` in `lib/ai-review-rounds.ts`, which is the
 * PERSISTENCE key — "is the thing this round raised the thing the last round
 * raised" — over `file` + the cited line's TEXT + `summary`, and partial: it
 * returns `null` for a finding it cannot key, which this hash cannot do. The
 * two were both called `findingKey` until #1398. They answer different
 * questions and the collapse loses one; neither can quietly become the
 * other, which was measured rather than assumed, but while they shared a
 * name no call site could say which it had asked.
 *
 * CRC-B8 asks that every finding be answered — fixed, or resolved with a
 * stated reason — and an answer has to name what it answers. The line number
 * cannot be that name: the same finding moves line between rounds, which is
 * exactly what #1319 measured (`bash-write-guard.ts:90 → :97` across two
 * rounds of #1213 was *one* finding). So the key is over the file and the
 * summary, whitespace-collapsed and case-folded, and it is deliberately NOT
 * over the severity either — a reviewer that re-rates the same observation
 * has not produced a second finding.
 *
 * FNV-1a, written out, rather than `node:crypto`. Not a preference: this
 * module is copied into a temp directory by the mutation battery in
 * `test/ai-review-advisory-findings.test.ts`, and every import it carries has
 * to be carried with it. The property wanted is determinism and a short
 * printable token, not collision resistance against an adversary.
 *
 * ## WHAT A COLLISION COSTS, and it is no longer only an annotation
 *
 * This docblock used to end *"a finding that forged another finding's key
 * would buy the forger an answer on the wrong row, which is a worse
 * annotation and not a bypass of anything."* That stopped being true the
 * moment CRC-B4 made the verifier quorum read a ballot filed under this
 * key: a collision between two BLOCKING findings would let one group's vote
 * decide both. The sentence is corrected rather than deleted because a
 * comment asserting a property the code no longer has is the reason nobody
 * checks it — `lib/cli-commands.ts` carried *"runs every command for real"*
 * over a test that ran one command of ten.
 *
 * What holds instead, and it is a property of the CALLER rather than of
 * this hash: `juryGate` derives the identity once over the whole blocking
 * set, refuses a key two of them share, and carries its decision back to
 * the reader **by position**. So a collision is seen and both findings keep
 * blocking; it cannot silently credit one finding's vote to another. The
 * hash is still not adversary-resistant and is not asked to be — nothing
 * downstream of it decides anything a collision could not already be
 * refused for.
 */
export function advisoryKey(finding: Record<string, unknown>): string {
  const f = AI_REVIEW_FINDING_FIELDS;
  const normalise = (v: unknown): string =>
    String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  const subject = `${normalise(finding[f.file])}\u0000${normalise(finding[f.summary])}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < subject.length; i++) {
    hash ^= subject.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * The findings this reading counted and did NOT act on — the advisory tail.
 *
 * `null`, never `[]`, when the complement cannot be taken. Under UNMEASURED
 * `blockingReported` is `null` — a withheld decision, not an empty one — so
 * subtracting it from `reported` would manufacture an advisory set out of
 * findings nobody classified. Those are different facts and this module's
 * whole philosophy is that they stay different.
 *
 * Computed by identity against `blockingReported` rather than by re-reading
 * the severities. Re-reading them here would be a second decider over the one
 * question `severityBlocks` already answers — the fourth shape in
 * `.claude/rules/checks-must-be-able-to-fail.md` — and a mutation of either
 * would leave the other holding every case up.
 */
export function advisoryReported(reading: AiReviewFindingsReading): unknown[] | null {
  if (reading.reported === null || reading.blockingReported === null) return null;
  const blocking = new Set(reading.blockingReported);
  return reading.reported.filter(item => !blocking.has(item));
}

/**
 * The sentence naming every advisory finding, or `null` when there is nothing
 * to name.
 *
 * ## The silent drop this closes (CRC-B8)
 *
 * `AI_REVIEW_SEVERITIES` declares `medium`, `low` and `info` as advisory, and
 * until this function existed a reading counted them and then dropped them.
 * `detail` is populated inside `if (blocks)`; `aiReviewRefusal` returns `null`
 * for CLEAN and lists only `detail` for BLOCKED. So `main()` printed the
 * outcome line and nothing else, and a payload carrying seven `medium`
 * findings produced **byte-identical output** to a payload carrying none.
 * The payload itself lives under `$RUNNER_TEMP`, is uploaded nowhere (#1319
 * measured zero artifacts) and dies with the runner, so the finding was not
 * merely unreported — it was unrecoverable the moment the job ended.
 *
 * That is CRC-B8's second sentence failing in the live path: *a finding is
 * never silently dropped*. It is also the reason the tail could not be
 * answered rather than filed — you cannot resolve on the pull request a
 * finding the pull request never shows you.
 *
 * ## Why CONTRADICTION returns null here
 *
 * The contradiction arm of `aiReviewRefusal` already prints EVERY counted
 * finding, advisory ones included, through `renderCountedFindings` — #1178,
 * and for a reason that still holds. Emitting this notice alongside it would
 * print the advisory tail twice, and that module's own comment says why that
 * is worse than printing it once: *a duplicate reads as two findings*. The
 * rule lives here, in one function, rather than as a condition at the call
 * site, so there is one binding to mutate.
 *
 * ## What this does NOT do
 *
 * It decides nothing. `aiReviewExitCode` is untouched and reads only the
 * outcome, so an advisory finding does not block and cannot be made to block
 * from here. Surfacing a finding and adjudicating one are different jobs, and
 * this module already holds the second; a notice that quietly became a
 * refusal would be a severity table nobody declared.
 */
export function advisoryNotice(reading: AiReviewFindingsReading): string | null {
  if (reading.outcome === "CONTRADICTION") return null;
  const advisory = advisoryReported(reading);
  if (advisory === null || advisory.length === 0) return null;

  // Rendered through `renderCountedFindings` over the WHOLE list and then
  // selected, rather than over the filtered list. Two reasons, and the second
  // is the one that bites: the renderer numbers what it is given, so rendering
  // the tail alone would renumber it from zero and `finding 3` in this notice
  // would be a different finding from `finding 3` in a refusal. And selecting
  // out of the full render means this notice and the contradiction arm's list
  // come from one call of one function, which is what keeps them from drifting.
  const reported = reading.reported ?? [];
  const all = renderCountedFindings(reported, reading.findingTags, reading.citedLines ?? null);
  // CRC-B7's sort, applied to the DISPLAY and not to the payload. `all` stays
  // subscripted by payload index — `tagOrder` returns indices into it — so
  // every line still says `finding <payload index>` and still agrees with the
  // refusal's numbering. Reordering `advisory` itself and re-rendering would
  // renumber the tail from zero, which AD-2 reds on.
  const rendered = tagOrder(
    reading.findingTags,
    advisory.map(item => reported.indexOf(item)),
  ).map(i => {
    const item = reported[i];
    const key =
      item !== null && typeof item === "object" && !Array.isArray(item)
        ? ` [key ${advisoryKey(item as Record<string, unknown>)}]`
        : "";
    return `${all[i]}${key}`;
  });

  // DERIVED from the rank table, not restated. #1914 round 2 added a fourth
  // tag and this sentence was a hardcoded list of three, so it would have
  // gone on naming an order it no longer described — the defect this module
  // spends most of its length guarding against, in its own output.
  const order = (Object.keys(SEVERITY_RANK) as Severity[])
    .sort((a, b) => SEVERITY_RANK[a] - SEVERITY_RANK[b])
    .join(" / ");
  // #1914 round 2: the demotion's reason reaches `detail`, and `detail` is
  // only read back for BLOCKED, CONTRADICTION and UNMEASURED. A payload
  // whose only blocking finding is demoted here is CLEAN, so this notice is
  // the ONLY thing the maintainer sees — a tag with no legend would be a
  // finding nobody can act on, which is the state this issue is about.
  const unobserved = rendered.some(line => line.includes("[Unobserved]"))
    ? `An [Unobserved] finding claims a test's outcome, and this job runs no test ` +
      `command — so it is an inference from reading the source, not a result. It is ` +
      `reported in full and does not block. `
    : "";
  return (
    `${advisory.length} advisory finding(s) were counted and block nothing, ` +
    `in ${order} order. ` +
    `${rendered.join("; ")}. ` +
    unobserved +
    `The threads step posts each one as a review thread, and the ` +
    `ai-review-answered status stays red while a finding thread has no reply from a person (CRC-B8, #2832). ` +
    `When the changed-file list was read, a finding on code this pull request does ` +
    `not touch, or naming no file that can be placed, goes on the first file it ` +
    `changes, saying where it is (#2855); a finding that predates this change still ` +
    `needs a reply saying so. Answer each on its thread (fix it, or reply saying why ` +
    `it stands). When the ` +
    `threads step reports it could not post (a read-only token, a pending review, ` +
    `no usable reading, or a finding it names as not posted), this annotation is ` +
    `the only place that finding survives the job, and nothing holds it to an ` +
    `answer (#3078). Filing an issue is the exception, not the default.`
  );
}

/** The four states a reading can be in. Exactly one is reached per run. */
export type AiReviewOutcome = "CLEAN" | "BLOCKED" | "CONTRADICTION" | "UNMEASURED";

/** Why a reading is UNMEASURED. Each is a different fact with a different fix. */
export type AiReviewUnmeasuredReason =
  | "FINDINGS_FILE_ABSENT"
  | "FINDINGS_FILE_UNREADABLE"
  | "FINDINGS_UNPARSEABLE"
  | "FINDINGS_NOT_AN_OBJECT"
  | "FINDINGS_KEY_ABSENT"
  | "FINDINGS_KEY_NOT_A_LIST"
  | "FINDING_NOT_AN_OBJECT"
  | "SEVERITY_ABSENT"
  | "SEVERITY_UNRECOGNISED"
  | "BLOCKING_FINDING_INCOMPLETE"
  // `BLOCKING_FINDING_UNLOCATABLE` was here and is gone with the merge of
  // #1204 into CRC-B7. Nothing produces it: a blocking finding naming a file
  // outside the diff is DEMOTED to `Pre-existing` and the run stays readable,
  // rather than refusing the whole reading. A member nothing emits is a state
  // no test can reach, and `not.toContain` against it passes vacuously for
  // ever — which is how a deleted check goes on looking guarded.
  | "ARGUMENTS_UNREADABLE"
  | "VERDICT_ABSENT"
  | "VERDICT_UNRECOGNISED"
  /**
   * A changed-file list was supplied and was EMPTY. A pull request always
   * touches something, so `[]` is a reading that failed rather than a pull
   * request that changed nothing — and taken at face value it would tag every
   * finding `Pre-existing` and block none of them, which is the fail-open this
   * module exists to refuse.
   */
  | "CHANGED_FILES_EMPTY"
  /**
   * A changed-file list entry could not be read as a repository path.
   * Comparing against a list the reader cannot normalise would demote every
   * finding, so the list being unreadable is a reading that failed.
   */
  | "CHANGED_FILES_UNREADABLE"
  /**
   * #1357. The changed files' line counts were named and could not be read,
   * or a row in them is not `<count><TAB><path>`. Judging a cited line against
   * the rows that happened to survive would let the damage decide which
   * findings block, so it refuses.
   */
  | "LINE_COUNTS_UNREADABLE"
  /**
   * CRC-B14 (#3682). The round heard from fewer runs than it planned, and
   * every blocker its union carried was demoted after the merge decided.
   * What is left reads as a pass; a pass is never measured from fewer runs.
   */
  | "ROUND_PARTIAL";

/** The merge's stamp of how many runs a partial round heard. Written only by `mergeDrafts`, on a partial round. */
export const AI_REVIEW_RUNS_HEARD_KEY = "runs_heard";
/** The merge's stamp of how many runs the round planned. */
export const AI_REVIEW_RUNS_PLANNED_KEY = "runs_planned";

/**
 * The runs a payload says it was merged from, when that is fewer than planned
 * — or a stamp that cannot be read, which fails closed. `null`: no stamp, or
 * a full round. The one decider of "was this round partial".
 */
export function partialRoundStamp(obj: Record<string, unknown>): { heard: unknown; planned: unknown } | null {
  if (!(AI_REVIEW_RUNS_HEARD_KEY in obj) && !(AI_REVIEW_RUNS_PLANNED_KEY in obj)) return null;
  const heard = obj[AI_REVIEW_RUNS_HEARD_KEY];
  const planned = obj[AI_REVIEW_RUNS_PLANNED_KEY];
  const readable = Number.isInteger(heard) && Number.isInteger(planned);
  return readable && (heard as number) >= (planned as number) ? null : { heard, planned };
}

/**
 * The fields a BLOCKING finding must carry, derived from the one contract map
 * rather than re-listed (#1166).
 *
 * `severity` is excluded because it is read before this runs and has its own
 * two reasons; a second check of it would be the fourth shape in
 * `.claude/rules/checks-must-be-able-to-fail.md` — two deciders agreeing about
 * one input, of which a mutation leaves either one holding the case up.
 *
 * `AI_REVIEW_OPTIONAL_FINDING_FIELDS` is subtracted rather than spelled out
 * here. Optionality is a property of the contract, so it is declared once,
 * beside the contract, and this module reads it — a second list of excluded
 * names in this file would be a second decider about what a finding must
 * carry, and the two would drift the first time either moved.
 */
export const AI_REVIEW_BLOCKING_REQUIRED_FIELDS: readonly string[] = Object.entries(
  AI_REVIEW_FINDING_FIELDS,
)
  .filter(([key]) => key !== "severity")
  .map(([, name]) => name)
  .filter(name => !AI_REVIEW_OPTIONAL_FINDING_FIELDS.includes(name));

/**
 * The contract fields a blocking finding failed to supply, in contract order.
 *
 * ONE binding, exported, so a test can mutate it and prove the refusal below
 * is what the case observed rather than an unrelated reason firing.
 *
 * Absent, `null`, and blank are the same fact: the annotation a maintainer
 * acts on names no code either way. `renderFinding` has printed
 * `(no file recorded)` for this since #631 and carried on, so a blocking
 * finding with a fabricated `failure_scenario`, no `file` and no `line`
 * adjudicated IDENTICALLY to one with evidence under it — BLOCKED is BLOCKED,
 * and the prompt's "every one of those member names is required on every
 * finding" was enforced by nothing.
 *
 * Measured instance, 2026-10-22, #1137: a HIGH claimed `PROTECTED_GATES` was
 * missing three gate names. Two of the three were real, the finding cited no
 * file and no line, and the names are never written as literals anywhere —
 * the write is `state.gates[gate] = …` inside `writeGateResult`. Requiring a
 * file and a line would have forced the reviewer to produce the site or drop
 * the finding; what happened instead was a round of argument from a grep.
 */
export function blockingContractViolations(finding: Record<string, unknown>): string[] {
  return AI_REVIEW_BLOCKING_REQUIRED_FIELDS.filter(name => {
    const value = finding[name];
    if (value === undefined || value === null) return true;
    return typeof value === "string" && value.trim() === "";
  });
}

/**
 * A thing whose outcome is a test run: the subject half of the claim.
 *
 * **`check`, `case`, `spec` and `assertion` are deliberately absent**, and
 * that is the whole of #1914 round 1. They are ordinary production
 * vocabulary in this repository — a `check` is a CI job or a guard, a
 * `case` is a branch, a `spec` is a document under `specs/` — so a
 * well-evidenced finding reading *"the required check is broken when the
 * payload omits the severity field"* matched the subject half and demoted
 * itself. The whole point of this module is the red required check; a
 * detector that turns one green over a live defect is worse than no
 * detector.
 *
 * `test` covers a path as well as a noun: `\b` fires at the slash and the
 * dot, so `test/ratchet.test.ts` matches without a second pattern.
 */
const TEST_SUBJECT = /\b(?:tests?|suites?)\b/i;

/**
 * The outcome half. One exclusion: **`fails to <verb>`**, because "the suite
 * fails to load the module" is a statement about what code DOES, which is
 * the ordinary subject of a review and must keep blocking.
 *
 * `broken` was briefly excluded too, on the reasoning above the subject
 * list, and the mutation that restored it turned **no case red** — once the
 * subject is `test` or `suite`, "broken" can only be describing a run. An
 * exclusion no case can see is not a decision, so it was withdrawn and
 * `the suite is broken` is pinned below instead.
 */
const TEST_OUTCOME =
  /\b(?:fail(?:s|ing|ed)?(?!\s+to\s+\w)|red|broken|do(?:es)?\s+not\s+pass|cannot\s+pass|will\s+not\s+pass|won't\s+pass)\b/i;

/**
 * Does this finding assert the OUTCOME of a test run? — #1879.
 *
 * ## Why an outcome claim is unfounded here by construction
 *
 * `.github/workflows/ai-review.yml` runs no test command of any kind. The
 * reviewer reads source and the diff; it never sees a result. So a finding
 * saying a named case fails is always an inference, and on #1878 the same
 * inference blocked three rounds running and was wrong all three times.
 *
 * That instance arrived through the restore — `.claude` is in
 * `AI_REVIEW_UNTRUSTED_PATHS`, so the reviewer read the BASE's ratchet file
 * beside the branch's source and concluded a case must fail. **The restore
 * is not what makes the claim unfounded**, and a check built around it would
 * be narrower than the defect: the same sentence about a file nothing
 * restores is just as unobserved. The prompt already forbids the
 * restore-shaped version of this, in those words, and was ignored anyway —
 * which is the argument for deciding it here rather than instructing it
 * again.
 *
 * ## What this is allowed to get wrong, and in which direction
 *
 * It is a text detector over prose, which is the shape this repository keeps
 * catching itself on, so the bound is stated rather than implied:
 *
 * - **A false negative is the status quo.** Today every one of these blocks.
 * - **A false positive costs a finding its blocking status and nothing
 *   else** — it stays in `reported` and reaches the maintainer in full.
 *
 * Both halves must land in ONE sentence, because "this test file is new"
 * followed by "the build is broken" is two statements and neither is a
 * claim about a case's outcome.
 *
 * The returned string is the sentence itself, so the refusal quotes what it
 * matched instead of asserting that it matched something.
 */
export function unrunTestClaim(finding: Record<string, unknown>): string | null {
  for (const key of [AI_REVIEW_FINDING_FIELDS.summary, AI_REVIEW_FINDING_FIELDS.failureScenario]) {
    const value = finding[key];
    if (typeof value !== "string") continue;
    for (const sentence of value.split(/(?<=[.!?])\s+|\n+/)) {
      if (TEST_SUBJECT.test(sentence) && TEST_OUTCOME.test(sentence)) return sentence.trim();
    }
  }
  return null;
}

// `AI_REVIEW_CHANGED_FILES_FLAG` lived here and is gone. #1204 argued for a
// FLAG over a second positional, citing #675: `--project-root <cwd>` "would
// arrive as a second positional and be read as a second payload".
//
// That hazard was CHECKED before the constant was removed, not waved away.
// `bin/rungate.ts` appends `--project-root` only when a command declares
// `projectRootFlag`, and `ai-review-findings` declares none — which is the
// very fact #1204 cited. So nothing injects a stray positional into THIS
// command, and the argument does not reach it.
//
// The positional wins because the deployed workflow passes one and #1356
// builds on that. Two spellings for one argument would be two deciders, and
// the spelling the generated step does not use is the one that would rot.

/**
 * The prefix of the line recording how the scope reading was taken.
 *
 * Distinct from `AI_REVIEW_OUTCOME_LINE`, which the generated step lifts its
 * verdict out of by parameter expansion on the FIRST occurrence of that
 * marker. This line is printed after it and contains neither that marker nor
 * a newline, so nothing about the verdict extraction moves.
 */
export const AI_REVIEW_SCOPE_LINE = "ai-review findings scope:";

/** Whether the pull request's changed-file list was read, and if not, why. */
export type AiReviewScopeStatus = "MEASURED" | "NOT_SUPPLIED" | "UNMEASURED";

/**
 * The changed-file reading. One discriminator, `status`, and the producing
 * code's own sentence beside it.
 *
 * `NOT_SUPPLIED` and `UNMEASURED` are different facts with different fixes.
 * Nobody handed this run a list is a property of the workflow that invoked
 * it; a list that could not be read is a property of this run. Collapsing
 * them would make a release in which the input does not exist yet look like
 * a `git diff` that failed.
 */
export type AiReviewScopeReading =
  | { status: "NOT_SUPPLIED"; files: null; detail: string; reason: null }
  | { status: "MEASURED"; files: string[]; detail: string; reason: null }
  | {
      status: "UNMEASURED";
      files: null;
      detail: string;
      reason: Extract<
        AiReviewUnmeasuredReason,
        "CHANGED_FILES_UNREADABLE" | "CHANGED_FILES_EMPTY"
      >;
    };

/** The reading for a run nobody handed a changed-file list. */
export function scopeNotSupplied(): AiReviewScopeReading {
  return {
    status: "NOT_SUPPLIED",
    files: null,
    reason: null,
    detail:
      `no changed-file list was given (second positional argument), so whether ` +
      `a blocking finding names a file this pull request touches was not checked. ` +
      // #1567. This said "the generated job does not supply the list yet",
      // which stopped being true when #1356 wired the writer: the step passes
      // the list as a second positional today. An operator reading the old
      // sentence would conclude the harness cannot do this, when the true
      // state is that THIS invocation arrived without one — a different
      // problem with a different fix.
      `This is a reading, not a pass. The generated job passes the list as a second ` +
        `positional, so an empty one here means either the step that writes it did not ` +
        `run, or the adjudicator was invoked by hand`,
  };
}

/**
 * The reading for a run whose changed-file list was supplied directly rather
 * than read from disk.
 *
 * Exists so a caller holding an array does not have to spell the discriminated
 * union by hand. `files` is carried raw; `readPayload` normalises.
 *
 * An EMPTY array is still MEASURED here and is refused downstream, on purpose:
 * "a list was supplied and it was empty" is a fact this type can represent and
 * `readAiReviewChangedFiles` cannot produce, so the refusal lives where every
 * caller passes through rather than only on the disk path.
 */
export function scopeMeasured(files: readonly string[]): AiReviewScopeReading {
  return {
    status: "MEASURED",
    files: [...files],
    reason: null,
    detail: `${files.length} changed path(s) supplied directly`,
  };
}

/**
 * Read the changed-file list from disk. Three states, each its own fact.
 *
 * A list that could not be read REFUSES and must never produce an empty list:
 * an empty changed set makes every blocking finding unlocatable, which is the
 * loud direction and loud for the wrong reason — it reads as the reviewer
 * having hallucinated every finding it wrote.
 *
 * A list that WAS read and names no paths refuses too, under its own reason.
 * A pull request that changes nothing is not a state this input can honestly
 * be in, so an empty file is a diff that was lost rather than a diff that was
 * empty — and the two reasons are kept apart because the fixes differ.
 *
 * The list must be taken from the RESTORED tree, before the reviewer could
 * have written to the checkout. That is why this function is handed a path
 * and never takes the diff itself: this module runs after the review, from
 * the payload's own directory, so a diff computed here is one the subject of
 * the review had an opportunity to edit.
 */
export function readAiReviewChangedFiles(path: string | undefined): AiReviewScopeReading {
  if (path === undefined || path === "") return scopeNotSupplied();

  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (e) {
    return {
      status: "UNMEASURED",
      files: null,
      reason: "CHANGED_FILES_UNREADABLE",
      detail:
        `the changed-file list at ${path} could not be read: ${(e as Error).message}. ` +
        `A diff that could not be taken is not a pull request that touches nothing`,
    };
  }

  // Entries are carried RAW, trimmed only. This function decides whether the
  // list is a reading; `readPayload` decides what each path means, through
  // `normaliseRepoPath`. Normalising here too would be two normalisers over
  // one input — and the weaker one would win silently, because it runs first.
  // `normaliseRepoPath` collapses dot segments, strips a `:line` suffix and
  // refuses git's C-quoted form; stripping `./` is the only thing the reader
  // that used to live here could do.
  const files = raw.split("\n").map(l => l.trim()).filter(p => p.length > 0);
  if (files.length === 0) {
    return {
      status: "UNMEASURED",
      files: null,
      reason: "CHANGED_FILES_EMPTY",
      detail:
        `the changed-file list at ${path} names no paths at all. A pull request that ` +
        `changes nothing is not a state this input can be in, so the diff was taken and ` +
        `lost rather than taken and empty — and reading it as empty would report every ` +
        `blocking finding as naming a file outside the pull request`,
    };
  }

  return {
    status: "MEASURED",
    files,
    reason: null,
    detail: `${files.length} changed path(s) read from ${path}`,
  };
}

/**
 * #1357. Whether the changed files' line counts were read, and if not, why.
 * Three states for the reason `AiReviewScopeReading` has three: nobody handed
 * this run the counts is a property of the workflow, counts that could not
 * be read are a property of this run.
 *
 * `counts` is keyed by `normaliseRepoPath`, the spelling a finding's `file`
 * is reduced to, so `./x` and `x` are one file here as they are in CRC-B7.
 */
export type AiReviewLineCountReading =
  | { status: "NOT_SUPPLIED"; counts: null; detail: string; reason: null }
  | { status: "MEASURED"; counts: ReadonlyMap<string, number>; detail: string; reason: null }
  | { status: "UNMEASURED"; counts: null; detail: string; reason: "LINE_COUNTS_UNREADABLE" };

/** The reading for a run nobody handed line counts. Nothing is judged on its line. */
export function lineCountsNotSupplied(): AiReviewLineCountReading {
  return {
    status: "NOT_SUPPLIED",
    counts: null,
    reason: null,
    detail:
      "no line counts were given, so whether a blocking finding cites a line inside " +
      "the file it names was not checked",
  };
}

function lineCountsUnreadable(detail: string): AiReviewLineCountReading {
  return { status: "UNMEASURED", counts: null, reason: "LINE_COUNTS_UNREADABLE", detail };
}

/**
 * Read the line counts the changed-files step wrote: one `<count><TAB><path>`
 * row per changed file, the larger of the reviewed tree's copy and the
 * base's, taken BEFORE the reviewer ran. This module never counts a file itself — it runs after
 * the review, and AC-10 in `test/ai-review-finding-scope.test.ts` holds it to
 * spawning nothing.
 *
 * An EMPTY file is a reading, unlike an empty changed-file list: a pull
 * request that only deletes files has nothing left to count. A row that is
 * not `<count><TAB><path>` refuses the whole file.
 *
 * A path `normaliseRepoPath` cannot read gets no entry, so a finding naming
 * it is never judged on its line and keeps blocking. Two rows reducing to one
 * key keep the LARGER count: the smaller one could call a real line missing.
 */
export function readAiReviewLineCounts(path: string | undefined): AiReviewLineCountReading {
  if (path === undefined || path === "") return lineCountsNotSupplied();

  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (e) {
    return lineCountsUnreadable(
      `the line counts at ${path} could not be read: ${(e as Error).message}. Counts that ` +
        `could not be taken are not files with no lines`,
    );
  }

  const counts = new Map<string, number>();
  const rows = raw.split("\n").filter(row => row.length > 0);
  for (const [at, row] of rows.entries()) {
    const m = row.match(/^(\d+)\t(.+)$/);
    if (m === null) {
      return lineCountsUnreadable(
        `row ${at + 1} of the line counts at ${path} is not "<count><TAB><path>": ` +
          `${JSON.stringify(row)}. Judging cited lines against the rows that did parse ` +
          `would let the damage decide which findings block`,
      );
    }
    const key = normaliseRepoPath(m[2]);
    if (key === null) continue;
    counts.set(key, Math.max(counts.get(key) ?? 0, Number(m[1])));
  }
  return {
    status: "MEASURED",
    counts,
    reason: null,
    detail: `${counts.size} file line count(s) read from ${path}`,
  };
}

/**
 * The line a finding cites, or `null` when it gives none this reader can use:
 * the declared `line` when it is a positive integer, else a `:N` suffix on
 * `file`. ONE binding — `reviewThreadRequests` anchors a comment on it and
 * `citedLinePastEnd` judges it, and two parsers could disagree about which
 * line one finding names.
 */
export function findingCitedLine(finding: Record<string, unknown>): number | null {
  const declared = finding[AI_REVIEW_FINDING_FIELDS.line];
  if (typeof declared === "number" && Number.isInteger(declared) && declared > 0) return declared;
  const suffixed = String(finding[AI_REVIEW_FINDING_FIELDS.file])
    .trim()
    .replace(/\\/g, "/")
    .match(/^(.*?):(\d+)(?::\d+)?$/);
  return suffixed ? Number(suffixed[2]) : null;
}

/**
 * #1357's one decider: the cited line and the file's count when the line is
 * past the end of the file, else `null`.
 *
 * `null` whenever the question cannot be answered — no counts, no usable
 * line, a path that cannot be read, or a file the counts do not name (in
 * neither the reviewed tree nor the base). Each of those keeps blocking:
 * unanswerable is not unlocatable, the direction CRC-B7 grades this stage in.
 *
 * Locatable, never RIGHT. Whether the line says what the finding claims is
 * not decided here, and must not grow to be.
 */
export function citedLinePastEnd(
  finding: Record<string, unknown>,
  counts: ReadonlyMap<string, number> | null,
): { line: number; count: number } | null {
  if (counts === null) return null;
  const line = findingCitedLine(finding);
  if (line === null) return null;
  const named = normaliseRepoPath(finding[AI_REVIEW_FINDING_FIELDS.file]);
  if (named === null) return null;
  const count = counts.get(named);
  if (count === undefined) return null;
  return line > count ? { line, count } : null;
}

/**
 * CRC-B4's mechanical pre-check (#3446): what the cited file at the reviewed
 * head says about the identifiers a finding cites.
 *
 * `absent` only when the finding declared a usable list, the cited file was
 * read, and NONE of the identifiers occurs in it. One that occurs keeps the
 * finding where it was: this stage errs toward blocking, the direction
 * CRC-B7 and #1357 set. `unmeasured` says why a declared list could not be
 * judged (not a usable list, no checkout, an unreadable file), and an
 * unmeasured finding is left as it is. `undeclared` is a finding that cites
 * none, the common case, and says nothing.
 *
 * Present, never RIGHT: that a name occurs says nothing about whether the
 * finding is correct. The search is over the cited file, as the population
 * search is (`CitedLines`), so a finding about a name defined elsewhere
 * should not list it; the prompt says so.
 */
export type CitedIdentifierReading =
  | { kind: "undeclared" }
  | { kind: "unmeasured"; why: string }
  | { kind: "present"; counts: Record<string, number> }
  | {
      kind: "absent";
      file: string;
      counts: Record<string, number>;
      /**
       * The second mechanical reading (#3546). `absent` means every name has 0
       * occurrences at the base too; `present` means this pull request removed
       * one; `unmeasured` means the base could not be read, with why.
       */
      base:
        | { kind: "absent"; counts: Record<string, number> }
        | { kind: "present"; counts: Record<string, number> }
        | { kind: "unmeasured"; why: string };
    };

/**
 * How many concurring mechanical readings demote a finding: the head's and the
 * base's. This is `VERIFIER_DEMOTE_QUORUM` in `lib/finding-jury.ts`, restated
 * because this file imports nothing from `lib/` (a mutation battery copies it
 * alone); `test/ai-review-identifier-precheck.test.ts` binds the two. Two
 * readings agreeing is the floor, and one reading alone can never demote.
 */
export const IDENTIFIER_DEMOTE_READINGS = 2;

/** A finding whose cited identifiers occur at neither head nor base (CRC-B4, #3546). It is always recorded; it is demoted only when it is marked an existence claim AND the verifier group voted it not real (#3717), and otherwise it still blocks (#3567). */
export interface IdentifierDemotion {
  /** The finding as read. */
  item: unknown;
  file: string;
  head: string | null;
  base: string | null;
  headCounts: Record<string, number>;
  baseCounts: Record<string, number>;
  /**
   * #3567: the reviewer marked the finding a pure existence claim (`existenceClaim`
   * is exactly `true`). The two mechanical readings alone record a would-be
   * demotion; this mark is recorded beside them. Without the mark nothing is
   * demoted, and with it only the verifier group's unanimous vote demotes (#3717).
   */
  existenceClaim: boolean;
  /**
   * #3717: the verifier group's decision on this finding, or `undefined` when
   * no group was asked (no ballot directory, or the finding is not marked an
   * existence claim). The finding is demoted exactly when `existenceClaim` is
   * true AND `verifier.demote` is true; `demoted` says which happened.
   */
  verifier?: VerifierDemotionDecision;
  /** #3717: the finding was demoted on the two readings plus the verifiers' vote: no thread, not blocking. */
  demoted: boolean;
}

/**
 * What the verifier group said about ONE existence claim whose cited
 * identifiers are absent at head and base (CRC-B4, #3717). Plain data, so this
 * file imports nothing from `lib/` (see `AiReviewJuryGate`); `lib/ai-review-jury.ts`
 * builds it from the ballot directory.
 *
 * `demote` is true only for a complete, distinct group that voted the finding
 * not real (`demotionReading`'s rule). Everything else is `false` with a
 * `refusal` naming why, so a group that could not be convened or a ballot that
 * could not be read keeps the finding blocking, loudly.
 */
export interface VerifierDemotionDecision {
  demote: boolean;
  /** One sentence, for the annotation. */
  reason: string;
  /** The named refusal when `demote` is false and the group did not produce a countable ballot; `null` otherwise. */
  refusal: string | null;
  /** The jury reading (`JuryReading`) the votes produced, or `null` when no group was convened. Written to the ledger row. */
  reading: unknown;
}

/**
 * The verifier group's decision on an existence claim, injected like
 * `AiReviewJuryGate` and for the same reason. It is handed the finding and
 * every finding in the payload, so a ballot filed under an identity two
 * findings share is refused rather than credited to one of them.
 */
export type VerifierDemotionGate = (finding: unknown, all: readonly unknown[]) => VerifierDemotionDecision;

/**
 * Whether ONE blocking finding is held by another open issue (#3891, CRC-N4).
 * Plain data, for `VerifierDemotionDecision`'s reason: this file imports
 * nothing from `lib/`, so `lib/ai-review-split.ts` builds the gate from the
 * carry step's thread list.
 *
 * `demote` is true only when the finding's own thread holds a pipeline-account
 * reply `split to #N` and #N is OPEN and its body quotes the finding's
 * file:line. A demoted finding is still reported, still re-reported on every
 * round, and blocks again the round after #N closes: only whether it blocks
 * changes, never whether it is said.
 */
export interface SplitDemotionDecision {
  demote: boolean;
  /** One sentence, for the annotation. */
  reason: string;
  /**
   * #4340: true when a thread that holds this finding's key, alone or shared,
   * carries a pipeline-account `split to #N` reply. A kept-blocking finding
   * prints `reason` only then, so a round with no split attempt reads as before.
   */
  splitReplied?: boolean;
}

export type SplitDemotionGate = (finding: unknown) => SplitDemotionDecision;

/**
 * Whether ONE blocking finding below `critical` is rungate's own generated
 * output, not the pull request's (ADR-055, CRC-N11). Plain data, for the reason
 * `SplitDemotionDecision` is: `lib/ai-review-suppression.ts` builds the gate from
 * the base ref and the diff, and this file imports nothing from `lib/`.
 *
 * `demote` is true only when the finding's file carries the managed banner at the
 * BASE ref and its cited line sits outside every hunk of the diff, inside a job
 * rungate always emits, in a file whose banner preamble, non-`jobs:` top-level
 * keys and that job have no hunk. `unmeasured` is true when the file or line
 * could not be compared (the finding keeps blocking, and the verdict says so);
 * it is false for a finding the reading simply does not apply to.
 */
export interface ManagedDemotionDecision {
  demote: boolean;
  /** One sentence, for the annotation. */
  reason: string;
  unmeasured?: boolean;
}

export type ManagedDemotionGate = (finding: unknown) => ManagedDemotionDecision;

/**
 * #4567: the words the split gate prints when a shared thread carries a split reply and no
 * same-finding verifier was passed, so the reply could not be weighed. The unchanged-diff
 * step reads them in the replay's output (`AI_REVIEW_NO_VERIFIER_NOTE` in
 * `lib/scaffold/ai-review-step.ts` holds the same text, and a test binds the two).
 */
export const SPLIT_NO_VERIFIER_NOTE = "no same-finding verifier was passed";
/** How many times `needle` occurs in `lines`, counted literally and across lines. */
function occurrences(lines: readonly string[], needle: string): number {
  let n = 0;
  for (const line of lines) {
    let at = line.indexOf(needle);
    while (at !== -1) {
      n++;
      at = line.indexOf(needle, at + needle.length);
    }
  }
  return n;
}

export function absentCitedIdentifiers(
  finding: Record<string, unknown>,
  citedLines: CitedLines | null,
): CitedIdentifierReading {
  const raw = finding[AI_REVIEW_FINDING_FIELDS.citedIdentifiers];
  if (raw === undefined || raw === null) return { kind: "undeclared" };
  const names = searchTerms(raw);
  if (names === null) {
    return {
      kind: "unmeasured",
      why: `${AI_REVIEW_FINDING_FIELDS.citedIdentifiers} is not 1 to ${POPULATION_SEARCH_MAX_TERMS} literal strings of ${POPULATION_SEARCH_TERM_MIN} to ${POPULATION_SEARCH_TERM_MAX} characters on one line`,
    };
  }
  const file = finding[AI_REVIEW_FINDING_FIELDS.file];
  if (typeof file !== "string" || file === "") return { kind: "unmeasured", why: "the finding names no cited file" };
  if (citedLines === null) return { kind: "unmeasured", why: "no checkout was given, so the head could not be read" };
  const lines = citedLines.atHead !== undefined ? citedLines.atHead(file) : citedLines(file);
  if (lines === null) return { kind: "unmeasured", why: `${JSON.stringify(file)} could not be read at the reviewed head` };
  const counts: Record<string, number> = {};
  for (const name of names) counts[name] = occurrences(lines, name);
  if (!names.every(n => counts[n] === 0)) return { kind: "present", counts };
  const baseLines = citedLines.atBase === undefined ? null : citedLines.atBase(file);
  if (baseLines === null) {
    return {
      kind: "absent",
      file,
      counts,
      base: {
        kind: "unmeasured",
        why:
          citedLines.atBase === undefined
            ? "no base reader was given, so the file at the base ref could not be read"
            : `${JSON.stringify(file)} could not be read at the base ref (a file this pull request adds, a ref that did not resolve, or a run with no base)`,
      },
    };
  }
  const baseCounts: Record<string, number> = {};
  for (const name of names) baseCounts[name] = occurrences(baseLines, name);
  return {
    kind: "absent",
    file,
    counts,
    base: names.every(n => baseCounts[n] === 0) ? { kind: "absent", counts: baseCounts } : { kind: "present", counts: baseCounts },
  };
}

// `unlocatableBlockingFinding` lived here and is gone. It was #1204's
// refusal predicate, and the merge with CRC-B7 retired the refusal; the
// comparison it performed now happens inside `readPayload` against
// `normaliseRepoPath`, which is the stronger reader. Deleted rather than
// left exported with no caller — `lib/ai-review-rounds.ts` (CRC-N4) and
// `lib/finding-jury.ts` (CRC-B4) are both open issues about exactly that,
// and adding a third would be the cheapest way to pretend this merge kept
// more than it did.

export interface AiReviewFindingsReading {
  /** The single discriminator. Everything else is a projection of the same pass. */
  outcome: AiReviewOutcome;
  /**
   * Computed from the severities alone, and `null` under UNMEASURED — a
   * withheld decision, not a defaulted one.
   */
  blocked: boolean | null;
  /** The payload as read, or `null` when there was nothing readable to read. */
  reported: unknown[] | null;
  /**
   * #1883: how a render reads a cited file's lines, so the population it
   * prints is the one a search returned. Absent or `null` when no checkout
   * was given; then every search is UNMEASURED.
   */
  citedLines?: CitedLines | null;
  /** The subset of `reported` whose severity blocks, or `null` under UNMEASURED. */
  blockingReported: unknown[] | null;
  /** The agent's own word, or `null` when it did not write a usable one. */
  verdict: string | null;
  /** Empty if and only if the outcome is not UNMEASURED. */
  unmeasuredReasons: AiReviewUnmeasuredReason[];
  /** The producing code's own sentences, one per reason or blocking finding. */
  detail: string[];
  /** How the pull request's changed-file list was read, and whether it was. */
  scope: AiReviewScopeReading;
  /**
   * Blocking findings naming a file the pull request does not touch — CARRIED,
   * never dropped, and `null` when the scope check did not run.
   *
   * `null` rather than `[]` for the did-not-run case on purpose: an empty list
   * and a check nobody performed are the states this module exists to keep
   * apart. `scope.status` is the discriminator; this is a projection of it.
   */
  unlocatableReported: unknown[] | null;
  /**
   * Changed-file entries this reader could not normalise and DROPPED from the
   * comparison set (#1472) — RAW, named, in list order.
   *
   * Three states, and the middle one is the reason this is not a count.
   * `null` is "no list was supplied, so nothing was read in full or in part";
   * `[]` is "a list was read and every entry of it was comparable"; a
   * non-empty list is "a list was read and these entries were not", which is
   * a reading over a NARROWER set than the pull request actually touched. A
   * reading that narrowed itself and did not say so is indistinguishable from
   * a complete one — `.claude/rules/config-access.md`'s *Silent Default
   * Substitution*, in the place it decides a required check.
   */
  scopeDropped: string[] | null;
  /** #1357: how the changed files' line counts were read, and whether they were. */
  lineCounts: AiReviewLineCountReading;
  /**
   * #1357: blocking findings citing a line past the end of the file they
   * name — CARRIED in `reported`, never dropped — or `null` when the counts
   * were not read. `null` and `[]` are "not checked" and "checked, none".
   */
  pastEndReported: unknown[] | null;
  /**
   * CRC-B4 (#3446): blocking findings none of whose cited identifiers occurs in the
   * cited file at the head — RECORDED, and still blocking unless the reviewer marked
   * a pure existence claim and the base agrees (#3567: the head alone
   * cannot tell a removed name from a hallucinated one). Absent on a reading built before the pre-check existed;
   * `[]` is "checked, none".
   */
  identifierAbsentReported?: unknown[];
  /**
   * CRC-B4's deciding half (#3717): the subset of `identifierAbsentReported`
   * that is marked an existence claim, absent at the base ref too, AND voted
   * not real by the verifier group. These do NOT block and get no thread; they
   * stay in `reported`. Without a ballot nothing is in here. Absent on a
   * reading built before this existed; `[]` is "checked, none".
   */
  identifierDemotedReported?: unknown[];
  /**
   * ADR-055 (CRC-N11): the findings read as rungate's own generated output (a
   * managed file's line the diff did not touch) and demoted. They stay in
   * `reported`. Absent when no gate was supplied; `[]` is "checked, none".
   */
  managedDemotedReported?: unknown[];
  /**
   * ADR-055 (CRC-N11): one sentence per blocking finding whose managed-file reading
   * could not be taken. Each keeps blocking. Absent when no gate was supplied.
   */
  managedUnmeasuredReported?: string[];
  /** The evidence for every finding absent at head and base, demoted or not (`demoted` says which), for the ledger. */
  identifierDemotions?: IdentifierDemotion[];
  /**
   * CRC-B7's tag for each entry of `reported`, BY PAYLOAD INDEX, or `null`
   * when there was no payload to tag.
   *
   * Parallel to `reported` rather than keyed, for the reason
   * `AiReviewJuryGate.wouldWithhold` is positional: a map from a finding
   * identity would be a second derivation of that identity over a list
   * already produced in order, and two findings sharing a key would share a
   * tag. An entry is `null` when the finding's severity is one the contract
   * does not declare — unclassified, which is not the same as `Nit`.
   *
   * Computed ONCE, during the payload pass, where `touched` exists. A
   * renderer that re-derived it would have to rebuild the changed-path set,
   * which is a second normaliser over the one input `partitionChangedFiles`
   * already reduced.
   */
  findingTags: (Severity | null)[] | null;
  /**
   * #1653 / CRC-A7: the reviewer's summary beside the number of findings its
   * payload listed, read together so the count can be checked. Absent when
   * no findings list was read, so there is no count to check against; `text`
   * is `null` when one was read and carried no usable summary. Nothing reads
   * it to decide the outcome.
   */
  summary?: AiReviewSummary;
  /**
   * Findings an earlier round already raised, DROPPED from this round's
   * report (CRC-N4, #1586) — raw, named, in payload order.
   *
   * Never a count. "Three repeats were dropped" and "these three were
   * dropped" differ exactly when somebody wants to know whether the drop was
   * right, which is the only question anybody asks of a drop.
   *
   * `[]` means the reader ran and found no repeat. There is no `null`
   * case — a run with no repeat reader simply suppresses nothing, and
   * `suppressionUnmeasured` is what says the prior state could not be read.
   */
  suppressedReported: unknown[];
  /** One line per entry in `suppressedReported`, in the same order. */
  suppressionReasons: string[];
  /**
   * Why the prior state could not be established, or `null`.
   *
   * `null` with an empty `suppressedReported` is "the reader ran and nothing
   * was a repeat". A sentence here is "nothing could be compared", and those
   * are different facts — the second one means this round's report is a
   * complete list that was never checked against the history, which is the
   * distinction #1568 cost three rounds of #1569 to learn.
   */
  suppressionUnmeasured: string | null;
}

/**
 * `true`, `false`, or `null` for a severity the table does not declare.
 *
 * Three states, not two: an unrecognised severity is unclassified, and
 * unclassified is not "does not block".
 *
 * The table is read for its OWN keys (#2657). A plain property read hands back
 * what every object inherits — `constructor` is the Object function,
 * `__proto__` is Object.prototype — which is neither undefined nor a boolean,
 * so the adjudicator read a severity nobody declared as blocking instead of
 * naming it `SEVERITY_UNRECOGNISED`.
 */
export function severityBlocks(severity: unknown): boolean | null {
  if (typeof severity !== "string" || !Object.hasOwn(AI_REVIEW_SEVERITIES, severity)) return null;
  return AI_REVIEW_SEVERITIES[severity];
}

/**
 * Whether a finding names code this pull request touched. FOUR states, and
 * the first two are the ones a boolean would destroy.
 *
 * `NOT_CHECKED` is "nobody handed this run a changed-file list", and
 * `UNDECIDABLE` is "a list was read and this finding's path could not be
 * compared to it". Neither is `PRE_EXISTING`, and collapsing either into it
 * is the fail-open CRC-B7's first cut shipped: a spelling the comparison
 * cannot read is never in the set, so every unreadable input demoted a
 * `critical` to CLEAN. The direction this stage is allowed to be wrong in is
 * toward blocking.
 *
 * **ONE binding, and the only place the question is answered.** `readPayload`
 * asks it to decide whether a blocking finding is demoted; `findingTag` asks
 * it to decide what the finding is labelled. Two sites answering it
 * separately would be the fourth shape in
 * `.claude/rules/checks-must-be-able-to-fail.md` — behaviourally one decider,
 * of which a mutation leaves the other holding every case up — and they would
 * be free to disagree, which is a run whose annotation says `Pre-existing`
 * about a finding that blocked it.
 *
 * Both sides of the comparison go through `normaliseRepoPath`, which is also
 * what makes the drop in `partitionChangedFiles` safe: an entry is dropped
 * exactly when it normalises to `null`, and a finding naming that same path
 * answers `UNDECIDABLE` here.
 */
export type FindingPathScope = "NOT_CHECKED" | "UNDECIDABLE" | "IN_DIFF" | "PRE_EXISTING";

export function findingPathScope(
  finding: Record<string, unknown>,
  touched: ReadonlySet<string> | null,
): FindingPathScope {
  if (touched === null) return "NOT_CHECKED";
  // `normaliseRepoPath` answers `null` for a non-string as well as for a
  // string it cannot read, so there is no separate type test here. Whether a
  // non-string `file` is additionally a CONTRACT violation is a different
  // question with a different answer per severity, and `readPayload` owns it.
  const named = normaliseRepoPath(finding[AI_REVIEW_FINDING_FIELDS.file]);
  if (named === null) return "UNDECIDABLE";
  return touched.has(named) ? "IN_DIFF" : "PRE_EXISTING";
}

/**
 * One inline review comment, as the REST API wants it minus the parts only
 * the caller knows (`commit_id`, the pull request number, the token).
 *
 * `line` is `null` when the finding named no line this reader could use. That
 * is a FILE-LEVEL comment — `POST /pulls/{n}/comments` documents `line` as
 * "Required unless using subject_type:file" — and not a finding to drop.
 */
export interface AiReviewThreadRequest {
  /** Repository-relative, in the spelling the finding wrote. */
  path: string;
  line: number | null;
  body: string;
}

/**
 * The comments a reading should become — the whole of the decision, in one
 * binding, with no network in it.
 *
 * Measured 2026-10-25 across every merged pull request on the consumer that
 * runs this: zero review threads, ever. The review's output has only ever
 * been a GitHub Actions annotation, which lives as long as the run log and
 * is not something `required_conversation_resolution` can read. So a repo
 * that switches that protection on gets a gate with no producer — satisfied
 * by construction, because nothing it governs is ever created.
 *
 * Three decisions are worth stating, because each has a cheaper wrong answer:
 *
 * **`unlocatableReported` is subtracted, and `null` subtracts nothing.** A
 * finding naming a file the pull request does not touch has no line in this
 * diff to hang off, so the API would refuse it. `null` is the scope check not
 * having run — see `AiReviewFindingsReading.unlocatableReported` — and a
 * reading that could not locate anything must not be read as one that located
 * everything. Membership is by IDENTITY, not by a key rebuilt from the
 * finding's fields: the field set is caller-supplied and two findings can
 * share every value in it, and `unlocatableReported` is already a subset of
 * `reported` by reference.
 *
 * **`normaliseRepoPath` decides whether a path is readable and never supplies
 * the value.** It lowercases, deliberately, because its job is to make two
 * spellings of one path compare equal. The API's job is the opposite: `path`
 * is matched against the diff exactly and a case difference is a 422. Those
 * two requirements fit in one function only if you never notice they are
 * different.
 *
 * **An unreadable line demotes rather than drops.** Being in the changed set
 * makes a finding locatable to a FILE; it does not prove the line sits inside
 * a hunk, which is a separate 422 the caller has to be able to fall back
 * from. Dropping here would silently lose findings whose only defect is that
 * the reviewer wrote no line number.
 *
 * **A finding whose file is not in the diff is not requested AT ITS PATH,
 * blocking or not.** `unlocatableReported` is populated by `readPayload`'s
 * DEMOTION branch, and that branch only runs for a finding that BLOCKS — so
 * the subtraction above cannot see a non-blocking finding carried forward
 * onto a path this branch has since stopped touching. It was sent, and GitHub
 * answered `422 pull_request_review_thread.path "could not be resolved"` at
 * the line AND again at file level, because the caller's demotion answers
 * "the line moved" and has no answer for "the file left". That lands in
 * `failed`, the one refusing outcome. Observed on #1740 head
 * `1d95e1da457cf5fc91298bd017a94087b8244d46`, run `41950364518`: two carried
 * findings on `lib/github.ts`, `0 of 2 posted`, exit 1, and a required check
 * permanently red over a branch with nothing wrong in it.
 *
 * **It is placed instead, on the first file the pull request changes (#2855).**
 * Skipping it was the fix for #1740, and it cost CRC-B8: a finding that never
 * becomes a thread is one nothing holds to an answer — `findingsUnanswered`
 * reads threads, and branch protection resolves threads — so it survived only
 * in an annotation. A file-level thread on a path the diff does hold is one
 * GitHub accepts, and the body names where the finding really is. A finding
 * naming no file the poster can read goes the same way. Each carries the key
 * the caller forms from the finding, never from the anchor, so the
 * suppression gate and the answered reading see it as the finding it is.
 * `carryKey` needs a file or a summary, so a finding with neither carries no
 * key; its thread carries the unkeyed marker instead (#3648), which suppresses
 * nothing and is what `findingsUnanswered` reads to hold it to a reply.
 *
 * A scope nobody took decides nothing, as above: with no changed-file list,
 * no finding can be told to be off the diff, so one naming a file is sent to
 * that file as it always was. Only a finding naming no readable file is then
 * left with nowhere to go, and it is returned in `unplaced`, with why, for
 * the poster to name. A scope that was attempted and could not be read makes
 * the whole reading UNMEASURED, and the poster posts nothing from it.
 *
 * The two ways a finding is found to be off the diff are NOT the fourth shape
 * in `.claude/rules/checks-must-be-able-to-fail.md`, because each has an
 * input the other cannot answer: a MEASURED scope with `unlocatableReported`
 * null is reachable only by the scope check, and a reading carrying no scope
 * with `unlocatableReported` set is reachable only by the subtraction.
 */
export function reviewThreadRequests(
  reading: AiReviewFindingsReading,
  keyFor?: (finding: Record<string, unknown>) => string | null,
): AiReviewThreadRequest[] {
  return reviewThreadPlan(reading, keyFor).requests;
}

/**
 * The comments a reading should become, and every finding that could become
 * none (#2855). `reviewThreadRequests` is this plan's `requests`; the poster
 * reads `unplaced` too, so a finding left out is named in its output rather
 * than dropped in silence (CRC-B8).
 */
export interface AiReviewThreadPlan {
  requests: AiReviewThreadRequest[];
  /** One sentence per finding no comment could carry, saying which and why. */
  unplaced: string[];
}

export function reviewThreadPlan(
  reading: AiReviewFindingsReading,
  keyFor?: (finding: Record<string, unknown>) => string | null,
): AiReviewThreadPlan {
  const f = AI_REVIEW_FINDING_FIELDS;
  if (reading.reported === null) return { requests: [], unplaced: [] };
  const unlocatable = new Set(reading.unlocatableReported ?? []);
  // CRC-B4 (#3717): a marked existence claim absent at head and base that the
  // verifier group voted down is demoted by `readPayload`, and opens no thread.
  // Without a ballot (or with one that is short, split or unreadable) this set is
  // empty and every such finding opens its thread.
  const identifierDemoted = new Set(reading.identifierDemotedReported ?? []);

  // Only a scope that was TAKEN can retire anything. `NOT_SUPPLIED` and
  // `UNMEASURED` leave `touched` null, which `findingPathScope` answers
  // `NOT_CHECKED` for every finding — a reading nobody took is not a pull
  // request that touched nothing, and must never become a blanket excuse for
  // posting less.
  const scope = reading.scope;
  let touched: ReadonlySet<string> | null = null;
  // The diff's own spelling of each changed file, keyed by the comparison
  // form. When a finding matches one, THAT spelling is sent: it is byte for
  // byte what the API resolves against (#1992).
  const diffSpelling = new Map<string, string>();
  // #2855: where a finding off the diff is placed — the first changed file
  // this reader can spell, in the diff's own spelling. `null` exactly when
  // `touched` is, because both come from the same readable entries.
  let anchor: string | null = null;
  if (scope?.status === "MEASURED") {
    for (const entry of scope.files) {
      const spelt = repoPathSpelling(entry);
      if (spelt === null) continue;
      diffSpelling.set(spelt.toLowerCase(), spelt);
      anchor ??= spelt;
    }
    // The same conversion `readPayload` makes, through the same function, so
    // the skip here and the demotion there cannot disagree about one finding.
    const { readable } = partitionChangedFiles(scope.files);
    // Nothing readable left is the input `readPayload` refuses the whole
    // reading over, for the reason stated there: comparing against it would
    // retire every finding. Here the equivalent is to decide nothing.
    if (readable.length > 0) touched = new Set(readable);
  }

  const requests: AiReviewThreadRequest[] = [];
  const unplaced: string[] = [];
  for (const item of reading.reported) {
    if (typeof item !== "object" || item === null) continue;
    if (identifierDemoted.has(item)) continue;
    const finding = item as Record<string, unknown>;

    // The scope check matches the NORMALISED spelling; the raw one —
    // `./lib/a.ts`, `lib//a.ts` — asks the API for a path it cannot resolve,
    // the file-level retry is refused the same way, and the round ends
    // FAILED over a finding that was correctly in the diff (#1992). So the
    // diff's own spelling is sent when the finding matched one, and the
    // finding's case-kept spelling otherwise. Both drop a `:line` suffix;
    // the number in it is still read below, as the only line given.
    const spelt = repoPathSpelling(finding[f.file]);
    // #1357: the one parser, shared with `citedLinePastEnd`.
    const line = findingCitedLine(finding);
    // `PRE_EXISTING` only. `UNDECIDABLE` is a path this reader could not
    // compare, and `spelt` is null for exactly those.
    const offDiff = unlocatable.has(item) || findingPathScope(finding, touched) === "PRE_EXISTING";

    if (!offDiff && spelt !== null) {
      const path = diffSpelling.get(spelt.toLowerCase()) ?? spelt;
      requests.push({ path, line, body: threadBody(finding, keyFor?.(finding)) });
      continue;
    }

    // #2855: off the diff, or naming no readable file. Placed on the anchor
    // at file level, saying where it is; named as unplaced when there is none.
    const cited = spelt === null ? null : line === null ? spelt : `${spelt}:${line}`;
    if (anchor === null) {
      const summary = finding[f.summary] === undefined ? "(no summary recorded)" : String(finding[f.summary]);
      unplaced.push(
        `"${summary.length > 160 ? `${summary.slice(0, 157)}...` : summary}" — ` +
          (cited === null ? "it names no file this review could place" : `\`${cited}\` is not in this pull request's diff`) +
          ", and no changed file could be read to place it on",
      );
      continue;
    }
    requests.push({
      path: anchor,
      line: null,
      body: threadBody(finding, keyFor?.(finding), placementNote(cited, anchor)),
    });
  }
  return { requests, unplaced };
}

/**
 * What a placed thread says about where it was placed (#2855). Written into
 * the body after the finding's own text, so the summary stays the first line
 * — `findingsUnanswered` quotes that line in its warning (#3584), and the
 * ai-review-answered status in its description.
 */
function placementNote(cited: string | null, anchor: string): string {
  const what =
    cited === null
      ? "This finding names no file this review could place"
      : `This finding is on \`${cited}\`, which this pull request does not change`;
  return (
    `_${what}, so it is placed here, on \`${anchor}\`, the first file this pull request changes. ` +
    `Answer it like any other finding: fix it, or reply saying why it stands._`
  );
}

/**
 * What one comment says.
 *
 * The failure scenario is carried whenever the finding wrote one. It is the
 * half a reader acts on — a summary alone is a label — and the annotation
 * path has never had room for it, which is part of why the annotations were
 * worth so little.
 */
/**
 * The thread a finding becomes, with the identity it was raised under
 * appended when the caller could form one.
 *
 * `key` is a parameter and not something read here, for the reason
 * `suppressRepeats` states about its own prior set: only the caller can
 * reach the checkout to read the text at the cited line, and a function that
 * fetches its own evidence cannot be given a negative control. It is also
 * why `carryKey` is not imported — this module is copied ALONE into a
 * scratch directory by several mutation batteries, and a relative import
 * added to it resolves to nothing, so the mutant fails to LOAD and reads as
 * a behavioural difference on every row.
 *
 * `undefined` and `""` emit NO marker, and that is deliberate: a caller that
 * supplied no key has recorded nothing, and "no key" must not be the same
 * bytes as an empty one. `null` is a caller that TRIED and could not key the
 * finding (`carryKey` needs a file or a summary): it emits the unkeyed marker
 * (#3648), which carries no payload and so can never suppress a finding, and
 * is what lets `findingsUnanswered` hold the thread to a reply (CRC-B8).
 */
export function threadBody(finding: Record<string, unknown>, key?: string | null, placed?: string): string {
  const f = AI_REVIEW_FINDING_FIELDS;
  // The model's text is written from a diff anyone can author, so an HTML
  // comment opener in it is shown, not hidden: a marker spelled there must
  // never read back as one this function wrote (#2570 review). `&lt;!--`
  // renders as the same characters a reader would have seen.
  const shown = (t: string): string => t.split("<!--").join("&lt;!--");
  const severity = finding[f.severity] !== undefined ? shown(String(finding[f.severity])) : null;
  const summary =
    finding[f.summary] !== undefined ? shown(String(finding[f.summary])) : "(no summary recorded)";
  const scenario =
    finding[f.failureScenario] !== undefined ? shown(String(finding[f.failureScenario])) : null;

  const head = severity === null ? summary : `**${severity}** — ${summary}`;
  // #3586: a finding only one of the round's runs raised says so on its thread (a
  // finding raised by several runs carries no line). Written by this function
  // from the merge's counts, never from the model's text.
  const runs = raisedByOneRun(finding);
  const body = scenario === null ? head : `${head}\n\n${scenario}`;
  const told = runs === null ? body : `${body}\n\n_${runs.raised} of ${runs.total} review runs raised this._`;
  // #2855: where a finding off the diff was placed, after its own text so the
  // summary stays the first line. Written by `placementNote`, never the model.
  const said = placed === undefined ? told : `${told}\n\n${placed}`;
  // CRC-N7 (#1818): a finding naming a class of two or more carries its
  // population, so a later round can ask whether the author stated theirs.
  // Before the key marker, which stays last for `threadKeyFrom`.
  const population = declaredPopulation(finding[f.population]);
  const populated =
    population !== null && population >= 2
      ? `${said}\n\n<!-- ${AI_REVIEW_THREAD_POPULATION_MARKER} ${population} -->`
      : said;
  // #3276: the class the reviewer named, so a later round can count it. Only a
  // well-formed slug is written; anything else is no class, not a cleaned one.
  const defectClass = defectClassSlug(finding[f.defectClass]);
  const classed = defectClass === null ? populated : `${populated}\n\n<!-- ${AI_REVIEW_THREAD_CLASS_MARKER} ${defectClass} -->`;
  // #3584: the declared severity, read back by `populationOwed`. Only a word the
  // table declares is written; anything else is no severity, not a cleaned one.
  const rawSeverity = finding[f.severity];
  const prose =
    typeof rawSeverity === "string" && /^[a-z]+$/.test(rawSeverity) && severityBlocks(rawSeverity) !== null
      ? `${classed}\n\n<!-- ${AI_REVIEW_THREAD_SEVERITY_MARKER} ${rawSeverity} -->`
      : classed;
  if (key === null) return `${prose}\n\n<!-- ${AI_REVIEW_THREAD_UNKEYED_MARKER} -->`;
  if (typeof key !== "string" || key === "") return prose;
  const payload = Buffer.from(key, "utf-8").toString("base64");
  return `${prose}\n\n<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${payload} -->`;
}

/**
 * CRC-N7 (#1818): the marker a class thread carries, followed by the
 * population its finding declared. A class finding is the one an author can
 * "resolve" by fixing the single cited line — measured seven times on one
 * pull request — so its thread has to say it was a class.
 */
export const AI_REVIEW_THREAD_POPULATION_MARKER = "rungate:ai-review-population:v1";

/** The population a thread was posted under, or `null` when it names no class. */
export function threadPopulationFrom(body: unknown): number | null {
  if (typeof body !== "string") return null;
  const at = body.lastIndexOf(`<!-- ${AI_REVIEW_THREAD_POPULATION_MARKER} `);
  if (at === -1) return null;
  const m = /^(\d+) -->/.exec(body.slice(at + `<!-- ${AI_REVIEW_THREAD_POPULATION_MARKER} `.length));
  if (m === null) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 2 ? n : null;
}

/**
 * #3276 (toward CRC-A8): the marker a finding's thread carries, followed by the
 * defect class the reviewer named for it (#3176), so a later round can count
 * the classes the earlier threads carry. Declared HERE, beside the population
 * marker: this module reads its own thread bodies and may import nothing but
 * `./ai-review-step`, because mutation batteries copy it into a scratch
 * directory carrying only that. `lib/finding-recurrence.ts` re-exports it.
 */
export const AI_REVIEW_THREAD_CLASS_MARKER = "rungate:ai-review-class:v1";

/** The annotation title a fix-at-source request is posted under. */
export const AI_REVIEW_FIX_AT_SOURCE_TITLE = "AI review fix at source";
/** The title the request reading's UNMEASURED state is named under. */
export const AI_REVIEW_FIX_AT_SOURCE_UNMEASURED_TITLE = "AI review fix at source UNMEASURED";

const DEFECT_CLASS_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The class slug a value spells, or `null`. Kebab-case, at most
 * `AI_REVIEW_DEFECT_CLASS_MAX_LENGTH` characters: the contract the prompt
 * states. A slug is written into an HTML comment a thread keeps, so one that
 * could close the comment or smuggle a second marker is refused, not escaped.
 */
export function defectClassSlug(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > AI_REVIEW_DEFECT_CLASS_MAX_LENGTH) return null;
  return DEFECT_CLASS_SLUG.test(value) ? value : null;
}

/** The class a thread was posted under, or `null` when it carries none. */
export function threadClassFrom(body: unknown): string | null {
  if (typeof body !== "string") return null;
  const open = `<!-- ${AI_REVIEW_THREAD_CLASS_MARKER} `;
  const at = body.lastIndexOf(open);
  if (at === -1) return null;
  const m = /^([^ ]+) -->/.exec(body.slice(at + open.length));
  return m === null ? null : defectClassSlug(m[1]);
}

/**
 * #3276: what `main` is handed to ask whether a class recurred. Built in
 * `lib/ai-review-suppression.ts` from the thread list, because the count lives
 * in `lib/finding-recurrence.ts`, which this module may not import. `ask`
 * returns the request's text, or `null` when no class recurred.
 */
export type AiReviewRecurrenceGate =
  | { status: "MEASURED"; ask: (reported: readonly unknown[]) => string | null }
  | { status: "UNMEASURED"; reason: string };

/**
 * CRC-N7: whether a reply states the population — N sites, M defective — and
 * the search that found them, as
 * `population: N sites, M defective — search: <what was searched>`.
 *
 * N is at least 1 and M at most N; any dash. A count with no search is not a
 * statement: the search is what lets the next reader re-run it.
 */
export function populationDeclared(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const m = /population:\s*(\d+)\s+sites?\s*,\s*(\d+)\s+defective\s*(?:—|–|-{1,2})\s*search:\s*\S/i.exec(text);
  if (m === null) return false;
  const sites = Number(m[1]);
  const defective = Number(m[2]);
  return sites >= 1 && defective <= sites;
}

/** One prior review thread as CRC-N7 reads it. */
export interface PopulationThread {
  body: unknown;
  /**
   * The replies after the finding, or `undefined` when the thread list
   * carried none at all — a carry step generated before #1818.
   */
  replies: readonly { body: unknown; bot: boolean }[] | undefined;
}

/**
 * Which earlier class threads still owe a population, one sentence each.
 *
 * Resolved threads count: resolving is the step the criterion says cannot
 * come first. Read thread by thread: a thread whose replies were not read is
 * unknown, and only it. Any thread known to owe is named, whatever else the
 * list holds; only when none is known to owe does an unread one make the
 * reading UNMEASURED, so a consumer on an older carry step is warned (#2570
 * review). Since #3584 a round only warns about either, and the
 * `ai-review-answered` status holds the reply.
 */
export type PopulationOwedReading =
  | { status: "MEASURED"; owed: string[]; owing: OwingThread[] }
  | { status: "UNMEASURED"; reason: string };

/**
 * One thread that owes a reply (#3848): its index in the list the reader was
 * given, its sentence, and the form the reply still needs. `reply` is any
 * person's reply; `population` is one that states the population.
 */
export interface OwingThread {
  index: number;
  sentence: string;
  form: "reply" | "population";
  /**
   * #4866: on a `reply` thread that holds several findings and has keyed replies only, the digests of the findings
   * none of them names. Absent when the thread has no reply from a person.
   */
  unnamed?: string[];
}

export const POPULATION_REPLIES_NOT_READ =
  "carried no replies — a carry step older than CRC-N7 writes none — " +
  "so whether their population was stated cannot be read";

/**
 * #3584: the marker a thread carries when its finding's severity is one the
 * contract declares. Read from a marker and never from the bold word the first
 * line opens with, because that line is the model's own text: a summary
 * spelling `**info** — x` on a finding with no severity would read as advisory.
 * The `<!--` opener in model text is escaped by `threadBody`, so this marker
 * cannot be forged. A thread without one (older, or an undeclared severity)
 * is never advisory.
 */
export const AI_REVIEW_THREAD_SEVERITY_MARKER = "rungate:ai-review-severity:v1";

/**
 * What `severityBlocks` answers for the severity a thread was posted under, or
 * `null` when the thread carries no severity marker. The same table decides
 * it: no second list of severity words.
 */
function threadSeverityBlocks(body: unknown): boolean | null {
  if (typeof body !== "string") return null;
  const open = `<!-- ${AI_REVIEW_THREAD_SEVERITY_MARKER} `;
  const at = body.lastIndexOf(open);
  if (at === -1) return null;
  const m = /^([a-z]+) -->/.exec(body.slice(at + open.length));
  return m === null ? null : severityBlocks(m[1]);
}

export function populationOwed(threads: readonly PopulationThread[]): PopulationOwedReading {
  const owed: string[] = [];
  const owing: OwingThread[] = [];
  let classes = 0;
  let unread = 0;
  for (const [index, t] of threads.entries()) {
    const population = threadPopulationFrom(t.body);
    if (population === null) continue;
    classes++;
    if (t.replies === undefined) {
      unread++;
      continue;
    }
    // #3584: an advisory class thread owes no population, so any reply from a
    // person answers it. Only a severity the table declares non-blocking is
    // advisory: an absent or undeclared one reads `null` and still owes.
    const advisory = threadSeverityBlocks(t.body) === false;
    if (t.replies.some(r => !r.bot && (advisory || populationDeclared(r.body)))) continue;
    const first = String(t.body).split("\n")[0]!.replace(/^\*\*[^*]+\*\* — /, "");
    const sentence = `"${first.length > 160 ? `${first.slice(0, 157)}...` : first}"`;
    // #4098: a person's `population:` reply the form refuses is not "no reply";
    // name it, so the author does not re-post to find the form by trial.
    const nearMiss = !advisory && t.replies.some(r => !r.bot && typeof r.body === "string" && /^\s*population:/im.test(r.body));
    owed.push(
      nearMiss
        ? `${sentence} has a population: reply that doesn't match the form "population: N sites, M defective — search: <what>" ` +
            `(nothing between "defective" and the dash; N at least 1, M at most N) (declared population ${population})`
        : `${sentence} (declared population ${population})`,
    );
    // An advisory thread with no reply wants any reply, not the population line.
    owing.push({ index, sentence, form: advisory ? "reply" : "population" });
  }
  if (owed.length === 0 && unread > 0) {
    return { status: "UNMEASURED", reason: `${unread} of ${classes} class thread(s): ${POPULATION_REPLIES_NOT_READ}` };
  }
  return { status: "MEASURED", owed, owing };
}

/** The annotation title a population owed is warned under (CRC-N7). */
export const AI_REVIEW_POPULATION_OWED_TITLE = "AI review population owed";
/** The title the owed reading's UNMEASURED state is named under. */
export const AI_REVIEW_POPULATION_OWED_UNMEASURED_TITLE = "AI review population owed UNMEASURED";

/** The refusal's one sentence, naming every owing thread. */
export function populationOwedRefusal(owed: readonly string[]): string {
  return (
    `${owed.length} class finding(s) from an earlier round have no reply stating their population: ` +
    `${owed.join("; ")}. A finding that names a class is not resolved by fixing the one cited line ` +
    `(CRC-N7). Reply on each thread with "population: N sites, M defective — search: <what you ` +
    `searched>"; the ai-review-answered status clears on the reply. This does not fail ai-review (#3584).`
  );
}

/**
 * CRC-B8 (#2832): which earlier finding threads no person has answered.
 *
 * A finding is answered by a reply: "fixed in <sha>", or a stated reason for
 * not fixing it. Resolving a thread with no reply is the silent drop the
 * criterion forbids. The words are not judged, only that a person wrote some.
 *
 * Only threads the poster wrote are read, told by the key marker, or by the
 * unkeyed marker a finding with no key carries (#3648), so a
 * person's own review comment is not this rule's. The marker's presence
 * decides, not whether its payload decodes: a posted finding whose key was
 * damaged is still a finding (review of #2851). A thread whose first comment
 * did not come through at all is unknown, never skipped. A class thread is
 * left to CRC-N7 (`populationOwed`), whose reply must also state the
 * population, so one thread is never refused twice. Read thread by thread, as
 * CRC-N7 is: a thread whose replies were not carried is unknown, and only it.
 *
 * A re-run of a round reads the threads its own earlier attempt posted, since
 * the carry step lists every thread on the pull request. So a re-run on the
 * same head names those too until they are answered. That is intended: a thread
 * must be answered before the merge whichever attempt posted it (review of
 * #2851); the status holds that, not the round (#3584).
 */
export type FindingsUnansweredReading =
  | { status: "MEASURED"; unanswered: string[]; owing: OwingThread[]; removed?: RemovedThread[] }
  | { status: "UNMEASURED"; reason: string };

/**
 * CRC-B18: what became of the line a finding thread cites, at the head.
 * `gone` names the commit that removed it; `stands` and `unreadable` both leave
 * the thread owing its reply.
 */
export type CitedTextReading =
  | { kind: "gone"; commit: string }
  | { kind: "stands" }
  | { kind: "unreadable"; why: string };

/**
 * INJECTED, like `AiReviewJuryGate`: this module cannot import
 * `lib/ai-review-rounds.ts` (three mutation batteries copy it into a scratch
 * directory carrying only `./ai-review-step`). It is given the thread's decoded
 * key, so the one parser of a key's anchor stays in `anchorOnlyKey` and is not
 * restated here, and returns `null` when the key carries no text anchor.
 */
export type CitedTextReader = (
  key: string,
  thread: PopulationThread & { commitOid?: string | null; path?: string | null },
  index: number,
) => CitedTextReading | null;

/** A finding thread answered by the commit that removed its cited line (CRC-B18). */
export interface RemovedThread {
  index: number;
  sentence: string;
  commit: string;
}

/**
 * #4866: `<Word> (finding <12 hex>)` straight after a reply's first word, the form `ai-review-reply --key` writes
 * (#4857). `lib/finding-reply-disposition.ts` reads the same form (`replyNamedFinding`); this module cannot import
 * it (a battery copies this file alone), so `test/ai-review-answered.test.ts` holds the two to the same bodies.
 */
const NAMED_FINDING_REPLY = /^[\s*_]*[A-Za-z]+[\s*_]*\(finding ([0-9a-f]{12})\)/i;
/** The split reply `<Word>: split to #N (finding <digest>)`, which names its finding after the issue number, not after the word (review of #4874). */
const SPLIT_FINDING_REPLY = /split to #\d+ \(finding ([0-9a-f]{12})\)/i;

/** The lower-case digest of the one finding a reply names, in either form, or undefined. */
function namedDigest(body: unknown): string | undefined {
  if (typeof body !== "string") return undefined;
  return (NAMED_FINDING_REPLY.exec(body)?.[1] ?? SPLIT_FINDING_REPLY.exec(body)?.[1])?.toLowerCase();
}

/** A finding's digest: the first 12 hex of the sha256 of its key, as `findingId` in `lib/ai-review-split.ts` writes it. */
function findingDigest(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

/**
 * #4866: the digests of the findings a thread holds that no person's reply answers. A plain (unkeyed) reply answers
 * the thread, so nothing is unnamed. Otherwise each keyed reply answers only the finding it names. A thread holding
 * one finding or none is answered by any reply, as before: a keyed reply on it names that one, or a repeat-finding
 * key the replay judges (#4589), which this reading cannot tell from a typo.
 */
function unnamedFindings(body: unknown, people: readonly { body: unknown }[]): string[] {
  if (people.length === 0) return [];
  const held = threadKeysFrom(body).map(findingDigest);
  if (held.length < 2) return [];
  const named = new Set<string>();
  for (const r of people) {
    const digest = namedDigest(r.body);
    if (digest === undefined) return [];
    named.add(digest);
  }
  return held.filter(d => !named.has(d));
}

export const UNANSWERED_REPLIES_NOT_READ =
  "carried no replies, so whether a person answered them cannot be read";

export function findingsUnanswered(
  threads: readonly PopulationThread[],
  citedText?: CitedTextReader,
): FindingsUnansweredReading {
  const unanswered: string[] = [];
  const owing: OwingThread[] = [];
  const removed: RemovedThread[] = [];
  let findings = 0;
  let unread = 0;
  for (const [index, t] of threads.entries()) {
    if (typeof t.body !== "string") {
      findings++;
      unread++;
      continue;
    }
    const posted =
      t.body.includes(`<!-- ${AI_REVIEW_THREAD_KEY_MARKER} `) || t.body.includes(`<!-- ${AI_REVIEW_THREAD_UNKEYED_MARKER} -->`);
    if (!posted || threadPopulationFrom(t.body) !== null) continue;
    findings++;
    if (t.replies === undefined) {
      unread++;
      continue;
    }
    const people = t.replies.filter(r => !r.bot);
    const unnamed = unnamedFindings(t.body, people);
    if (people.length > 0 && unnamed.length === 0) continue;
    const first = String(t.body).split("\n")[0]!.replace(/^\*\*[^*]+\*\* — /, "");
    const sentence = `"${first.length > 160 ? `${first.slice(0, 157)}...` : first}"`;
    // CRC-B18 (ADR-048): no reply, but the line the thread cites is gone at
    // the head, so a commit answered it. Anything short of `gone` — the text
    // still stands, no text anchor, a head that could not be read — owes the
    // reply as before: an unmeasured read never counts as an answer.
    const key = citedText === undefined ? null : threadKeyFrom(t.body);
    const gone = key === null ? null : citedText!(key, t, index);
    if (gone !== null && gone.kind === "gone") {
      removed.push({ index, sentence, commit: gone.commit });
      continue;
    }
    unanswered.push(sentence);
    owing.push({ index, sentence, form: "reply", ...(people.length > 0 ? { unnamed } : {}) });
  }
  if (unanswered.length === 0 && unread > 0) {
    return { status: "UNMEASURED", reason: `${unread} of ${findings} finding thread(s) ${UNANSWERED_REPLIES_NOT_READ}` };
  }
  return { status: "MEASURED", unanswered, owing, removed };
}

/**
 * #3848 (CRC-B8): every thread that owes a reply, and the form it still needs.
 *
 * Built from `findingsUnanswered` and `populationOwed` and from nothing else, so
 * the status, the job log and `rungate ai-review-reply --list` read one
 * decision. Sorted by index, the order the threads were listed in. UNMEASURED
 * only when no thread is known to owe and one could not be read, the same
 * reading `answeredStatus` always made.
 */
export type OwedRepliesReading =
  | { status: "MEASURED"; owing: OwingThread[]; removed?: RemovedThread[] }
  | { status: "UNMEASURED"; reason: string };

export function owedReplies(threads: readonly PopulationThread[], citedText?: CitedTextReader): OwedRepliesReading {
  const unanswered = findingsUnanswered(threads, citedText);
  const removed = unanswered.status === "MEASURED" ? unanswered.removed ?? [] : [];
  const owed = populationOwed(threads);
  const owing = [
    ...(unanswered.status === "MEASURED" ? unanswered.owing : []),
    ...(owed.status === "MEASURED" ? owed.owing : []),
  ].sort((a, b) => a.index - b.index);
  if (owing.length > 0) return { status: "MEASURED", owing, removed };
  if (unanswered.status === "UNMEASURED") return { status: "UNMEASURED", reason: unanswered.reason };
  if (owed.status === "UNMEASURED") return { status: "UNMEASURED", reason: owed.reason };
  return { status: "MEASURED", owing, removed };
}

/** The first line of a thread's finding, without its severity word. */
function threadFirstLine(body: unknown): string {
  return String(body ?? "").split("\n")[0]!.replace(/^\*\*[^*]+\*\* — /, "");
}

/**
 * One owing thread as the job log and `ai-review-reply --list` print it:
 * `<thread id> <path>:<line> <first line> <form>`. One formatter, so the two
 * cannot print different lines for the same thread.
 */
export function owingLine(
  thread: { id?: string | null; path?: string | null; line?: number | null; body: unknown },
  form: OwingThread["form"] | `resolve (${string})`,
): string {
  const where = thread.path ? `${thread.path}${thread.line ? `:${thread.line}` : ""}` : "(no path)";
  return `${thread.id ?? "(no id)"} ${where} ${threadFirstLine(thread.body)} ${form}`;
}

/**
 * #4289 (CRC-B8): every finding thread that still blocks the merge, one line
 * each, from the one reading `owedReplies` makes.
 *
 * A thread owing a reply prints its form (`reply`, `population`). A finding
 * thread that owes none but is still open prints `resolve (...)`: main requires
 * conversation resolution, so a thread answered by the commit that removed its
 * cited line (CRC-B18, `removed`) or already replied to stays a blocker until it
 * is resolved. An empty `lines` is the only reading `no thread owes a reply`
 * may be printed from. A thread whose resolution was not read is UNMEASURED,
 * never absent from the list. The status job's log and `ai-review-reply --list`
 * both print these lines, so the two cannot disagree.
 */
export type OpenFindingLines =
  | { status: "MEASURED"; lines: string[] }
  | { status: "UNMEASURED"; reason: string };

/**
 * #4411 (CRC-B8): every finding thread on the PR, in posting order, with the
 * state `openFindingLines` would give it: `owes` (a reply is still owed),
 * `resolve` (answered, still open) or `resolved`. `index` counts finding
 * threads only, from 1, so a worker holding "finding N" can name its thread.
 * `openFindingLines` is this reading with the `resolved` ones dropped, so the
 * two cannot disagree. A thread whose body or resolution was not read is
 * UNMEASURED, never `resolved`.
 */
export type FindingThreadState = "owes" | "resolve" | "resolved";
export interface FindingThreadEntry {
  index: number;
  thread: AnsweredThread;
  state: FindingThreadState;
  /** The line `openFindingLines` prints for it; empty for `resolved`. */
  line: string;
}
export type FindingThreadsReading =
  | { status: "MEASURED"; entries: FindingThreadEntry[] }
  | { status: "UNMEASURED"; reason: string };

export function findingThreadStates(threads: readonly AnsweredThread[], citedText?: CitedTextReader): FindingThreadsReading {
  const reading = owedReplies(threads, citedText);
  if (reading.status === "UNMEASURED") return { status: "UNMEASURED", reason: reading.reason };
  const owing = new Map(reading.owing.map(o => [o.index, o.form] as const));
  const removed = new Map((reading.removed ?? []).map(r => [r.index, r.commit] as const));
  const entries: FindingThreadEntry[] = [];
  for (const [index, t] of threads.entries()) {
    const form = owing.get(index);
    if (form !== undefined) {
      entries.push({ index: entries.length + 1, thread: t, state: "owes", line: owingLine(t, form) });
      continue;
    }
    // A thread whose body was not read cannot be shown not to be a finding.
    if (typeof t.body !== "string") return { status: "UNMEASURED", reason: `thread ${t.id ?? `#${index}`} carried no body` };
    const body = t.body;
    const finding =
      body.includes(`<!-- ${AI_REVIEW_THREAD_KEY_MARKER} `) || body.includes(`<!-- ${AI_REVIEW_THREAD_UNKEYED_MARKER} -->`);
    if (!finding) continue;
    if (typeof t.isResolved !== "boolean") {
      return { status: "UNMEASURED", reason: `whether thread ${t.id ?? `#${index}`} is resolved was not read` };
    }
    if (t.isResolved) {
      entries.push({ index: entries.length + 1, thread: t, state: "resolved", line: "" });
      continue;
    }
    const commit = removed.get(index);
    entries.push({
      index: entries.length + 1,
      thread: t,
      state: "resolve",
      line: owingLine(t, commit === undefined ? "resolve (answered)" : `resolve (answered by ${commit.slice(0, 7)})`),
    });
  }
  return { status: "MEASURED", entries };
}

export function openFindingLines(threads: readonly AnsweredThread[], citedText?: CitedTextReader): OpenFindingLines {
  const reading = findingThreadStates(threads, citedText);
  if (reading.status === "UNMEASURED") return reading;
  return { status: "MEASURED", lines: reading.entries.filter(e => e.state !== "resolved").map(e => e.line) };
}

/** The annotation title an unanswered finding is warned under (CRC-B8). */
export const AI_REVIEW_FINDING_UNANSWERED_TITLE = "AI review finding unanswered";
/** The title the unanswered reading's UNMEASURED state is named under. */
export const AI_REVIEW_FINDING_UNANSWERED_UNMEASURED_TITLE = "AI review finding unanswered UNMEASURED";

/** The refusal's one sentence, naming every unanswered thread. */
export function findingsUnansweredRefusal(unanswered: readonly string[]): string {
  return (
    `${unanswered.length} finding(s) from an earlier round have no reply from a person: ` +
    `${unanswered.join("; ")}. Every finding is answered, fixed or given a reason, and a thread ` +
    `resolved with no reply answers nothing (CRC-B8). Reply on each thread, saying what fixed it ` +
    `or why it stays; the ai-review-answered status clears on the reply. This does not fail ai-review (#3584).`
  );
}

/** The context name of the commit status `ai-review-answered.yml` sets (ADR-045). */
export const AI_REVIEW_ANSWERED_CONTEXT = "ai-review-answered";

/** GitHub refuses a commit status description past this with a 422. */
export const AI_REVIEW_ANSWERED_DESCRIPTION_MAX = 140;

/** A review thread, as the status reads it: the carry step's shape, plus its commit. */
export interface AnsweredThread extends PopulationThread {
  /** The commit the thread's first comment was made on, when the query read it. */
  commitOid?: string | null;
  /** GitHub's node id for the thread, which a reply is posted against (#3848). */
  id?: string | null;
  path?: string | null;
  line?: number | null;
  /** #4289: GitHub's `isResolved`. Absent or null: the query did not say. */
  isResolved?: boolean | null;
}

/** What was read about the head's `AI Review` runs and the ledger. */
export interface AnsweredHeadFacts {
  /** The conclusion of each FINISHED `AI Review` run on the head. */
  completedConclusions: readonly string[];
  /** True when the ledger comment holds a round for the head with a measured verdict. */
  roundMeasured: boolean;
  /**
   * #4969: the head's `AI Review` passed by the `AI_REVIEW_OVERRIDE_LABEL` waiver:
   * the label is on the pull request, a run on the head ended `success`, and the
   * ledger puts the head on a round that measured nothing. Absent: not waived.
   */
  waived?: boolean;
  /** #4022: why the ledger could not be read, when it was asked for and not read. Absent: it was read. */
  ledgerUnread?: string;
}

export interface AnsweredInput {
  /** `reply`: a review comment changed. `review`: an `AI Review` run finished. */
  trigger: "reply" | "review";
  /** The pull request's threads, or `null` when the list could not be read. */
  threads: readonly AnsweredThread[] | null;
  /** Why the list was not read, when `threads` is `null`. */
  threadsReason?: string;
  head: AnsweredHeadFacts;
  headSha: string;
  /** CRC-B18: reads whether a thread's cited line is gone at the head. Absent, only a reply answers. */
  citedText?: CitedTextReader;
}

export type AnsweredDecision =
  | { write: false; reason: string }
  | { write: true; state: "success" | "failure" | "error"; description: string };

/** The reply a class finding wants, as the status description names it (#3796). */
export const AI_REVIEW_POPULATION_REPLY_FORM = "population: N sites, M defective — search: <what>";

/** The command the status points a shepherd at (#3848). */
export const AI_REVIEW_REPLY_LIST_COMMAND = "rungate ai-review-reply --list";

function cutDescription(text: string): string {
  return text.length <= AI_REVIEW_ANSWERED_DESCRIPTION_MAX
    ? text
    : `${text.slice(0, AI_REVIEW_ANSWERED_DESCRIPTION_MAX - 1)}…`;
}

/**
 * A description whose last words are a remedy (#4499): `lead + variable + remedy`
 * when that fits the cap, otherwise only `variable` is shortened, ending in "…",
 * so the remedy stays whole. Only a lead and remedy with no room left fall back
 * to the cut from the end.
 */
export function describeWithRemedy(lead: string, variable: string, remedy: string): string {
  const whole = `${lead}${variable}${remedy}`;
  if (whole.length <= AI_REVIEW_ANSWERED_DESCRIPTION_MAX) return whole;
  const room = AI_REVIEW_ANSWERED_DESCRIPTION_MAX - lead.length - remedy.length - 1;
  if (room < 0) return cutDescription(whole);
  return `${lead}${variable.slice(0, room)}…${remedy}`;
}

/**
 * ADR-045 row 1 (#3574): the commit status that holds the LAST round's finding
 * threads to an answer.
 *
 * `findingsUnanswered` and `populationOwed` run inside a review round, so they
 * name a thread owing a reply (a `::warning` since #3584) and never run after
 * the last round. This is the same two
 * readers, called again from `ai-review-answered.yml` on every review and every
 * reply, and the result written as a status on the head SHA. The readers are
 * not restated: a second decider over the same threads could disagree with the
 * next round's, which is the case this exists to close.
 *
 * Three states, and no precedence between them produces `success` unless every
 * thread was read, every finding thread has its reply, and the head was
 * covered by a review that actually ran:
 *
 *  - `failure`: a thread is KNOWN unanswered. It wins over `error`, because a
 *    named thread is more readable than an unreadable one.
 *  - `error`: the replies, or the review, could not be read.
 *  - `success`: nothing above. A head whose review ended `failure` is never `success`.
 *
 * Nothing is written (`write: false`) only on a reply event for a head whose
 * review has not finished, and only when no thread is known unanswered and the
 * thread list was read: the head stays pending until the review's own
 * `workflow_run` event sets it, so a reply cannot write `success` before the
 * review covered the head.
 */
export function answeredStatus(input: AnsweredInput): AnsweredDecision {
  const err = (what: string): AnsweredDecision => ({ write: true, state: "error", description: cutDescription(what) });
  if (input.threads === null) {
    return { write: true, state: "error", description: describeWithRemedy("Review threads not read: ", input.threadsReason ?? "unknown reason", ". Re-run to clear.") };
  }

  // #3848: one decision, `owedReplies`, for the status, the job log and
  // `ai-review-reply --list`. It counts both kinds of owing thread and names
  // the form each needs; the command the description points at lists them.
  const reading = owedReplies(input.threads, input.citedText);
  if (reading.status === "MEASURED" && reading.owing.length > 0) {
    const population = reading.owing.filter(o => o.form === "population").length;
    // The count and the first thread, not every thread: the cap is 140, and
    // everything past the command is the first thing cut.
    const first = reading.owing[0]!.sentence.replace(/^"|"$/g, "");
    // The population form is spelled once, in `AI_REVIEW_POPULATION_REPLY_FORM`,
    // and begins with the word "population:" the sentence needs.
    const lead =
      population > 0
        ? `${reading.owing.length} thread(s) owe a reply, ${population} needs ${AI_REVIEW_POPULATION_REPLY_FORM}.`
        : `${reading.owing.length} thread(s) owe a reply.`;
    return {
      write: true,
      state: "failure",
      description: cutDescription(`${lead} List: ${AI_REVIEW_REPLY_LIST_COMMAND}. First: ${first}`),
    };
  }
  if (reading.status === "UNMEASURED") return err(`Replies not read: ${reading.reason}`);

  const { completedConclusions, roundMeasured } = input.head;
  if (input.trigger === "reply" && completedConclusions.length === 0) {
    return { write: false, reason: "no AI Review run on this head has finished, so a reply writes nothing; the review's own event sets it" };
  }

  // A head the review covered: any one run that ended `success` having
  // measured a round. A run that ended `failure` covers nothing, even with
  // threads posted on the head: one posted thread does not show every
  // blocking finding was posted, and the round is unread. That head needs a
  // push, which AI Review's own red already demands. A cancelled or failed
  // sibling cannot overwrite a success another run on the head earned.
  // #4969: a run the override label waived passes having measured nothing, so
  // its head has no measured round; the waiver is what covers it, and the status
  // says so. A run that ended `failure` is never covered by it.
  const waived = input.head.waived === true && completedConclusions.includes("success");
  const succeeded = completedConclusions.includes("success") && (roundMeasured || waived);
  if (!succeeded) {
    if (completedConclusions.length === 0) return err("No AI Review run finished on this head. Push, or re-run the review.");
    // #4022: a ledger that was not read is not a ledger with no round. Say which.
    if (completedConclusions.includes("success") && input.head.ledgerUnread) {
      return { write: true, state: "error", description: describeWithRemedy("AI Review ledger not read: ", input.head.ledgerUnread, ". Re-run to clear.") };
    }
    // #4483: a re-run replays the same merge commit, so the remedy is a fresh round
    // from an unchanged-diff push (what the job's error and pr-watch already say).
    const remedy = "Push an unchanged-diff commit; a re-run replays the same merge commit.";
    if (completedConclusions.includes("success")) return err(`AI Review ended success but no review ran (no measured round). ${remedy}`);
    return {
      write: true,
      state: "error",
      description: describeWithRemedy("No review covered this head: AI Review ", [...new Set(completedConclusions)].join(", "), `. ${remedy}`),
    };
  }

  if (waived && !roundMeasured) {
    return {
      write: true,
      state: "success",
      description: cutDescription(`Every finding thread has a reply. AI Review passed by the ${AI_REVIEW_OVERRIDE_LABEL} waiver; no round was measured.`),
    };
  }

  // CRC-B18: say which commit answered a thread nobody replied to.
  const removed = reading.status === "MEASURED" ? reading.removed ?? [] : [];
  if (removed.length > 0) {
    const commits = [...new Set(removed.map(r => r.commit.slice(0, 7)))].join(", ");
    return {
      write: true,
      state: "success",
      description: cutDescription(
        `Answered: ${removed.length} by the commit that removed the cited line (${commits}); no finding thread owes a reply.`,
      ),
    };
  }
  return { write: true, state: "success", description: "Every finding thread has a reply from a person." };
}

/**
 * Recover the key a thread was posted under, or `null`.
 *
 * `null` means THIS THREAD CANNOT BE SHOWN TO BE A REPEAT, and every way of
 * failing collapses to it: no marker, a marker this version does not know, a
 * payload that is not base64, a payload that does not decode to the bytes it
 * encoded. That collapse is safe in exactly one direction — a thread read as
 * unkeyed is re-posted, which is loud and self-correcting, whereas a thread
 * read under the WRONG key suppresses a live finding silently and
 * permanently.
 *
 * The round-trip check is why a corrupt payload cannot become a key by
 * accident: `Buffer.from` is lenient and will decode almost any string to
 * SOME bytes, so re-encoding and comparing is the only reading that
 * distinguishes a payload this writer produced from one it did not.
 */
export function threadKeyFrom(body: unknown): string | null {
  if (typeof body !== "string") return null;
  const at = body.lastIndexOf(`<!-- ${AI_REVIEW_THREAD_KEY_MARKER} `);
  if (at === -1) return null;
  const rest = body.slice(at + `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} `.length);
  const end = rest.indexOf("-->");
  if (end === -1) return null;
  const payload = rest.slice(0, end).trim();
  if (payload === "") return null;
  let decoded: string;
  try {
    decoded = Buffer.from(payload, "base64").toString("utf-8");
  } catch {
    return null;
  }
  if (decoded === "") return null;
  // THE CONTROL ON THE DECODE. Without it `@@@not base64@@@` decodes to
  // mojibake and is returned as a key, so every corrupt thread becomes a
  // repeat of every other corrupt thread.
  if (Buffer.from(decoded, "utf-8").toString("base64") !== payload) return null;
  return decoded;
}

/**
 * Every finding key a thread carries, in order and without repeats (#2838).
 * `threadKeyFrom` reads only the last marker, which was the only one until
 * findings that share a file and line went up as one thread. Each marker is
 * still decoded by `threadKeyFrom`, over the body cut just past it, so the
 * format keeps one reader. Model text cannot spell a marker: `threadBody`
 * shows its `<!--` as `&lt;!--`.
 */
export function threadKeysFrom(body: unknown): string[] {
  if (typeof body !== "string") return [];
  const opener = `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} `;
  const keys: string[] = [];
  for (let at = body.indexOf(opener); at !== -1; at = body.indexOf(opener, at + opener.length)) {
    const end = body.indexOf("-->", at);
    if (end === -1) break;
    const key = threadKeyFrom(body.slice(0, end + 3));
    if (key !== null && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

/**
 * CRC-B7's tag for one finding — `Important`, `Nit` or `Pre-existing`.
 *
 * A COMPOSITION of the two deciders that already exist, and not a third
 * table. Attribution is asked first because it outranks magnitude: a defect
 * the change did not introduce is `Pre-existing` whether it is `critical` or
 * `info`, which is the whole of "a pre-existing bug does not read as the
 * author's fault". Below that the tag is `severityBlocks`' own answer
 * re-spelt — blocking is `Important`, advisory is `Nit` — read from
 * `AI_REVIEW_SEVERITIES` rather than from a second list of severity words.
 *
 * `null` for a severity the contract does not declare. That reading is
 * already UNMEASURED by the time anything displays it, and a guessed
 * `Important` would be the module inventing the classification it refuses the
 * payload for omitting.
 *
 * Applied to EVERY finding, advisory ones included, which is wider than the
 * demotion in `readPayload` and deliberately so: the demotion changes what
 * blocks and must only ever touch findings that would block, while the tag
 * changes what a maintainer reads and an `info` about code on `main` is
 * misattributed exactly as badly as a `critical` is. It decides nothing —
 * `aiReviewExitCode` never sees it.
 */
export function findingTag(
  finding: Record<string, unknown>,
  touched: ReadonlySet<string> | null,
): Severity | null {
  if (findingPathScope(finding, touched) === "PRE_EXISTING") return "Pre-existing";
  const blocks = severityBlocks(finding[AI_REVIEW_SEVERITY_KEY]);
  // BEFORE the unrun check, and that order is #1914 round 4. An
  // unrecognised severity tags `null`, and the first version of #1879 put
  // the unrun check above this — so a finding declaring `severity: "spicy"`
  // whose prose matched read `[Unobserved]` instead of untagged. The
  // payload is `SEVERITY_UNRECOGNISED` and the reading is UNMEASURED, but
  // `tagsForPayload` runs independently of `reasons` and the annotation
  // showed the tag anyway: the module inventing a classification for a
  // payload it is refusing, which is what this docblock warns about.
  //
  // The `Pre-existing` branch above has the same shape and predates this
  // change. It is deliberately left alone — fixing it is a behaviour change
  // to CRC-B7 that nothing in this issue asked for.
  if (blocks === null) return null;
  // #1879, and in the same position relative to attribution as the demotion
  // is: a finding that is both pre-existing and an unrun claim reads
  // `Pre-existing`, so the tag and the demotion cannot disagree about one
  // finding. That is also why the check is HERE rather than beside the
  // demotion in `readPayload` — a tag that only tracked the demotion would
  // leave an ADVISORY unrun claim reading `Nit`, and the maintainer reads
  // the tag.
  if (unrunTestClaim(finding) !== null) return "Unobserved";
  return blocks ? "Important" : "Nit";
}

/**
 * The rank an untagged finding sorts at — below every declared tag, derived
 * from the table rather than written as a literal, so a fourth tag does not
 * leave this number sitting in the middle of the order.
 */
export const UNTAGGED_RANK = Object.keys(SEVERITY_RANK).length;

/**
 * CRC-B7's sort: payload indices, in the order they should be DISPLAYED.
 *
 * Indices rather than rendered strings, because the index is the one thing
 * the display order must not change. `renderFinding` prints `finding
 * <payload index>` and the blocking annotation and the advisory notice share
 * that numbering, so this reorders the lines and renumbers nothing —
 * `test/ai-review-advisory-findings.test.ts` AD-2 reds on the other
 * arrangement, correctly.
 *
 * **ONE comparator, exported, and the only ordering in this module.** The
 * ties break on the payload index rather than on `Array.prototype.sort`'s
 * stability, so the order is a total function of the input: a run that
 * printed findings in one order and a re-run that printed them in another
 * would be two readings of one payload.
 */
export function tagOrder(
  tags: readonly (Severity | null)[] | null,
  indices: readonly number[],
): number[] {
  const rankOf = (i: number): number => {
    const tag = tags?.[i] ?? null;
    return tag === null ? UNTAGGED_RANK : SEVERITY_RANK[tag];
  };
  return [...indices].sort((a, b) => rankOf(a) - rankOf(b) || a - b);
}

/**
 * Every finding's tag, by payload index. Non-objects tag `null`: they are
 * already a `FINDING_NOT_AN_OBJECT` reason, and a shape with no severity has
 * no tag to carry.
 */
function tagsForPayload(
  list: readonly unknown[],
  touched: ReadonlySet<string> | null,
): (Severity | null)[] {
  return list.map(item =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? findingTag(item as Record<string, unknown>, touched)
      : null,
  );
}

/**
 * #3586 (CRC-B11). The two counts `mergeDrafts` stamps on a finding: how many
 * of the round's runs raised it, and how many the round planned. The total is
 * stamped only when every run parsed, so a finding with no total was merged
 * from a partial round (read by `raisedByOneRun`, shown on the thread, and the round-2 rule's input in `mergeDrafts`: #3727): a partial round may establish a
 * block, never a pass. Declared here, beside the reader, because
 * `lib/ai-review-drafts.ts` imports this module and not the other way round.
 */
export const RUNS_RAISED_KEY = "runs_raised";
export const RUNS_TOTAL_KEY = "runs_total";

/**
 * The counts of a finding only ONE of several runs raised, or `null`. The only
 * place "raised by one run" is decided: a finding counts when `runs_raised` is
 * exactly 1 and `runs_total` is an integer of 2 or more. Anything else — a
 * missing, fractional, negative or string count, a single-run round — is
 * `null`: no line on the thread, which is the direction this is allowed to
 * be wrong in. A reviewer cannot raise the counts for itself: they are written
 * by the merge after the drafts, and a draft carrying them is overwritten.
 */
export function raisedByOneRun(finding: Record<string, unknown>): { raised: number; total: number } | null {
  const raised = finding[RUNS_RAISED_KEY];
  const total = finding[RUNS_TOTAL_KEY];
  if (raised !== 1 || typeof total !== "number" || !Number.isInteger(total) || total < 2) return null;
  return { raised, total };
}

/**
 * #3727 (CRC-B11). The round the prepare step wrote to `ai-review-round.txt`
 * (`review_round=<n>`), or `null` when it cannot be read: no path, a missing
 * file, no such line or a value that is not a whole number of 1 or more. `null`
 * is "round unknown", and the round-2 rule treats it as round 1, so nothing is
 * demoted on a round that could not be read. The file is written outside the
 * checkout, so the branch under review cannot change it.
 */
export function readReviewRound(path: string | undefined): number | null {
  if (path === undefined || path === "") return null;
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return null;
  }
  const m = text.replace(/\r/g, "").match(/^review_round=(\d+)$/m);
  if (m === null) return null;
  const round = Number(m[1]);
  return Number.isSafeInteger(round) && round >= 1 ? round : null;
}

/** The changed-file set `findingPathScope` compares against, or `null` when the scope was not measured (readPayload builds the same set). */
function touchedFrom(scope: AiReviewScopeReading): ReadonlySet<string> | null {
  if (scope.status !== "MEASURED") return null;
  const { readable } = partitionChangedFiles(scope.files);
  return readable.length === 0 ? null : new Set(readable);
}

/**
 * Whether a finding is demoted off the diff: it names a file this pull request
 * does not touch (`Pre-existing`), or cites a line past the end of its file.
 * The two demotions of `readPayload`, answered once by the same two functions
 * it asks, so the merge cannot read a finding as blocking that the adjudicator
 * will not (#3707).
 */
export function findingDemotedOffDiff(
  finding: Record<string, unknown>,
  scope: AiReviewScopeReading,
  lineCounts: AiReviewLineCountReading,
): boolean {
  if (findingPathScope(finding, touchedFrom(scope)) === "PRE_EXISTING") return true;
  return citedLinePastEnd(finding, lineCounts.status === "MEASURED" ? lineCounts.counts : null) !== null;
}

/**
 * Whether a finding BLOCKS once `readPayload`'s Pre-existing and past-end
 * demotions have run (#3707): `severityBlocks`, then the demotion. `null` is
 * "nobody classified it", as in `severityBlocks`. THE decider behind the merge's
 * partial-round rule, `roundRepresentative` and the merge's keep choice; each
 * reading the verdict before the demotion was #3586's repeat defect.
 */
export function blocksAfterDemotion(
  finding: unknown,
  scope: AiReviewScopeReading = scopeNotSupplied(),
  lineCounts: AiReviewLineCountReading = lineCountsNotSupplied(),
): boolean | null {
  if (finding === null || typeof finding !== "object" || Array.isArray(finding)) return null;
  const record = finding as Record<string, unknown>;
  const blocks = severityBlocks(record[AI_REVIEW_FINDING_FIELDS.severity]);
  if (blocks !== true) return blocks;
  // The last demotion readPayload applies (#1879): a claim that a test fails, with no test run.
  if (unrunTestClaim(record) !== null) return false;
  return findingDemotedOffDiff(record, scope, lineCounts) ? false : true;
}

/** Whether a finding's cited line can be posted on: located, and not past the end of its file. */
export function findingLineCitable(finding: Record<string, unknown>, lineCounts: AiReviewLineCountReading): boolean {
  const line = findingCitedLine(finding);
  if (line === null) return false;
  return citedLinePastEnd(finding, lineCounts.status === "MEASURED" ? lineCounts.counts : null) === null;
}

/**
 * Findings that are reported on EVERY round, whatever an earlier round said.
 *
 * ## This is the whole of CRC-N4's safety, and it is named for what it protects
 *
 * The deployed reviewer prompt (`buildReviewPrompt`) tells the reviewer:
 *
 * > CHECK EACH CARRIED FINDING AGAINST THE CODE AND RE-REPORT THE ONES THAT
 * > ARE STILL TRUE … A carried finding you silently leave out is a finding
 * > that has stopped being reported, and that is how a live defect reaches a
 * > green check.
 *
 * So on every round after the first, a live unresolved finding is **supposed**
 * to be in the payload, and it is key-identical to the one the ledger
 * recorded. Subtracting it is therefore not a de-duplication: it is the
 * deletion of the one signal the gate has. MEASURED on the real functions
 * before this was written — a round-1 blocking finding, re-reported on round 2
 * exactly as instructed, run through `suppressRepeats` with the ledger's keys:
 *
 * ```
 * kept: 0   suppressed: 1   severity of what survives: []
 * ```
 *
 * `blocking.length === 0` → `blocked: false` → `CLEAN`, which is a green
 * required check over a defect a previous round blocked on. That is
 * SUCCESS.md claim 4 failing inside this repository's own merge gate.
 *
 * ## Unclassified is protected too, and that is the three-state reading
 *
 * `severityBlocks` answers `true`, `false`, or `null` for a severity the
 * table does not declare. Only an explicit `false` — a severity this module
 * knows and knows does not block — is ever offered for suppression. `null`
 * is not "does not block"; it is "nobody classified this", and dropping it
 * would let an unrecognised severity become the way round the exemption.
 *
 * ## Widening this is a decision about the merge gate
 *
 * Anything that makes this return `false` more often lets a repeat stop
 * blocking. `test/ai-review-suppression.test.ts` mutates it to a constant
 * `false` and asserts the verdict flips from BLOCKED to CLEAN — the count
 * alone is not the assertion, because a count can stay right while the
 * verdict moves, and the verdict is the thing that gates.
 *
 * Recorded as a declared deviation from `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`
 * line 480, which says the adjudicator should drop any finding matching an
 * earlier round's key. The prompt above is the newer artefact and the correct
 * one; the deviations table carries the reasoning so a reader finds it there.
 */
export function findingMustAlwaysBeReported(finding: unknown): boolean {
  if (finding === null || typeof finding !== "object" || Array.isArray(finding)) return true;
  const severity = (finding as Record<string, unknown>)[AI_REVIEW_FINDING_FIELDS.severity];
  return severityBlocks(severity) !== false;
}

/**
 * The cross-round repeat reader, INJECTED exactly as `AiReviewJuryGate` is
 * and for the same mechanical reason: three mutation batteries copy this
 * module into a scratch directory carrying only `./ai-review-step`, and
 * `lib/ai-review-suppression.ts` pulls `lib/ai-review-rounds.ts` behind it.
 * A mutant that died on module resolution would report zero findings, which
 * reads exactly like a guard behaving differently.
 *
 * **It never sees a blocking finding.** The caller filters with
 * `findingMustAlwaysBeReported` before offering anything, so the exemption is
 * structural rather than a rule the gate is trusted to follow.
 *
 * **Positional, like the ballot.** A map keyed by a finding's identity would
 * be a SECOND derivation of that identity over a list already produced in
 * order, and two findings sharing a key would share a verdict.
 */
export interface AiReviewSuppressionGate {
  (candidates: readonly unknown[]): {
    /**
     * One entry per candidate, IN INPUT ORDER: the sentence saying an earlier
     * round already raised it, or `null` to report it.
     */
    repeat: readonly (string | null)[];
    /**
     * Why the prior state could not be established, or `null` when it was.
     * An unmeasured prior suppresses NOTHING — the direction this is allowed
     * to be wrong in is toward reporting a repeat twice, never toward
     * dropping something live.
     */
    unmeasured: string | null;
  };
}

function unmeasured(
  reasons: AiReviewUnmeasuredReason[],
  detail: string[],
  reported: unknown[] | null = null,
  findingTags: (Severity | null)[] | null = null,
): AiReviewFindingsReading {
  return {
    outcome: "UNMEASURED",
    blocked: null,
    reported,
    // Empty rather than null, and that is not the usual three-state reading
    // being skipped: `suppressionUnmeasured` is the field that says the
    // prior state was not established, and on an UNMEASURED payload it is
    // `readAiReviewFindings` that fills both from what `readPayload`
    // appended. Nothing was dropped on any path that reaches here.
    suppressedReported: [],
    suppressionReasons: [],
    suppressionUnmeasured: null,
    blockingReported: null,
    verdict: null,
    unmeasuredReasons: reasons,
    detail,
    scope: scopeNotSupplied(),
    unlocatableReported: null,
    scopeDropped: null,
    lineCounts: lineCountsNotSupplied(),
    pastEndReported: null,
    findingTags,
  };
}

/**
 * The ONE place a scope reading meets a payload reading.
 *
 * Every reading is built carrying the NOT_SUPPLIED default and passes through
 * here. A second site that set `scope`, or that raised a reading on a refused
 * scope, would be a second statement about the same input and the two could
 * disagree.
 *
 * A scope reading that REFUSES raises the whole reading, carrying the
 * payload's own reasons and findings with it rather than replacing them:
 * "the diff could not be taken" and "the payload is not JSON" are both true
 * of such a run, and a reader fixing one needs to see the other.
 */
function withScope(
  reading: AiReviewFindingsReading,
  scope: AiReviewScopeReading,
  unlocatableReported: unknown[] | null,
  scopeDropped: string[] | null,
  // #1357. The line counts are a second input of the same kind, so they meet
  // the reading HERE rather than at a second site that could disagree.
  lineCounts: AiReviewLineCountReading = lineCountsNotSupplied(),
  pastEndReported: unknown[] | null = null,
): AiReviewFindingsReading {
  const reasons = [...reading.unmeasuredReasons];
  const detail = [...reading.detail];
  if (scope.status === "UNMEASURED") {
    reasons.push(scope.reason);
    detail.push(scope.detail);
  }
  if (lineCounts.status === "UNMEASURED") {
    reasons.push(lineCounts.reason);
    detail.push(lineCounts.detail);
  }
  const merged =
    reasons.length > reading.unmeasuredReasons.length
      ? unmeasured(reasons, detail, reading.reported, reading.findingTags)
      : reading;
  // #1653: the payload WAS read even when the scope or line counts were not,
  // so its summary reading survives the rebuild above (review of #2465).
  // `undefined` still means no payload was read, and stays undefined.
  return { ...merged, summary: reading.summary, scope, unlocatableReported, scopeDropped, lineCounts, pastEndReported };
}

/**
 * Read a findings payload and decide what it means.
 *
 * `raw` is `null` for "there was no payload at all", which is a reading and
 * not an error: a job whose reviewer never wrote anything has not passed a
 * review, it has not had one.
 *
 * `scope` is the pull request's changed-file reading, and what this function
 * DOES with it is CRC-B7 (CODE-REVIEW-CONVERGENCE-SPEC): a finding naming no
 * file this pull request touched is tagged `Pre-existing` and does not block,
 * so a bug that was already on `main` does not read as the change's fault.
 * It still needs an answer: since #2855 it is a thread on the first changed
 * file, and the ai-review-answered status holds the merge until a person
 * replies (the round only warns, #3584), if only to say
 * it predates this change (CRC-B8 asks that of every finding).
 * `ai-review` reads the MERGE REF, so without this every defect on `main` is
 * reported against whichever pull request is standing closest — nine of them
 * at once on 2026-10-23.
 *
 * ## #1204 and CRC-B7 answered the same question and this merge picked one
 *
 * Both asked *does this finding apply to this pull request?* over the same
 * input. #1204 refused — `BLOCKING_FINDING_UNLOCATABLE`, a red required
 * check. CRC-B7 demotes. **CRC-B7 owns the case**, because #1204's answer
 * makes its own motivating measurement worse: under it each of those nine
 * findings becomes a REFUSING required check, so every pull request standing
 * near a defect on `main` is unmergeable until somebody fixes `main`. That is
 * worse than the state it was fixing. CRC-B7 also grades the error direction,
 * which the refusal does not: an undecidable path keeps blocking, and a
 * non-string path is a contract violation rather than a demotion input.
 *
 * What #1204 keeps is the INPUT layer — `scope`, three states as a type
 * rather than as conventions over a nullable array. It is the only side that
 * can tell "nobody handed this run a list" from "every finding was
 * locatable", and those are the two readings a green check must not conflate.
 * It defaults to NOT_SUPPLIED, under which nothing is demoted and the reading
 * is exactly what it was before any of this existed.
 *
 * The finding's DECLARED `file` is the input, not a path mined out of its
 * prose. `blockingContractViolations` already refuses a blocking finding that
 * carries none, and `lib/finding-jury.ts`'s `citedPaths` text-mines only
 * because the arbiter's findings arrive as prose. Mining a field the payload
 * declares would be a second decider for a question already answered.
 */
export function readAiReviewFindings(
  raw: string | null,
  scope: AiReviewScopeReading = scopeNotSupplied(),
  suppress: AiReviewSuppressionGate | null = null,
  citedLines: CitedLines | null = null,
  lineCounts: AiReviewLineCountReading = lineCountsNotSupplied(),
  verifierDemotion: VerifierDemotionGate | null = null,
  splitDemotion: SplitDemotionGate | null = null,
  managedDemotion: ManagedDemotionGate | null = null,
): AiReviewFindingsReading {
  const preExisting: unknown[] = [];
  // ADR-055 (CRC-N11), appended to by `readPayload` for `preExisting`'s reason.
  const managedDemoted: unknown[] = [];
  const managedUnmeasured: string[] = [];
  // #1357, appended to by `readPayload` for `preExisting`'s reason.
  const pastEnd: unknown[] = [];
  // CRC-B4 (#3446), appended to by `readPayload` for the same reason.
  const identifierAbsent: unknown[] = [];
  const identifierDemotions: IdentifierDemotion[] = [];
  // #3717: the subset of `identifierDemotions` the verifier group demoted.
  const identifierDemoted: unknown[] = [];
  // Appended to by `readPayload`, for the same reason `preExisting` is: the
  // entries belong to the reading its caller composes, and every early return
  // in there is a state in which the split had not happened yet.
  const dropped: string[] = [];
  // #1586, by the same arrangement and for the same reason.
  const suppressed: unknown[] = [];
  const suppression: { reasons: string[]; unmeasured: string | null } = {
    reasons: [],
    unmeasured: null,
  };
  const base = readPayload(
    raw,
    scope.status === "MEASURED" ? scope.files : undefined,
    preExisting,
    dropped,
    suppress,
    suppressed,
    suppression,
    citedLines,
    lineCounts.status === "MEASURED" ? lineCounts.counts : null,
    pastEnd,
    identifierAbsent,
    identifierDemotions,
    verifierDemotion,
    identifierDemoted,
    splitDemotion,
    managedDemotion,
    managedDemoted,
    managedUnmeasured,
  );
  const composed = {
    // #1883: carried on the reading so every later render counts by search.
    citedLines,
    ...withScope(
      base,
      scope,
      scope.status === "MEASURED" ? preExisting : null,
      scope.status === "MEASURED" ? dropped : null,
      lineCounts,
      lineCounts.status === "MEASURED" ? pastEnd : null,
    ),
    identifierAbsentReported: identifierAbsent,
    // #3717: only a finding the verifier group voted not real is in here.
    identifierDemotedReported: identifierDemoted,
    // ADR-055: present only when a gate was supplied, so "not checked" and "none" stay apart.
    ...(managedDemotion === null ? {} : { managedDemotedReported: managedDemoted, managedUnmeasuredReported: managedUnmeasured }),
    identifierDemotions,
    suppressedReported: suppressed,
    suppressionReasons: suppression.reasons,
    suppressionUnmeasured: suppression.unmeasured,
  };
  // CRC-B14 (#3682). The merge decides a partial round from the union, before
  // the demotions above run. A round that heard fewer runs than it planned may
  // establish a block and never a pass, so a CLEAN left standing after those
  // demotions is refused here, where the final reading is known.
  const partial = composed.outcome === "CLEAN" ? partialStampOf(raw) : null;
  if (partial !== null) {
    const stamp = `${String(partial.heard)} of ${String(partial.planned)}`;
    return {
      ...composed,
      outcome: "UNMEASURED",
      blocked: null,
      blockingReported: null,
      unmeasuredReasons: ["ROUND_PARTIAL"],
      detail: [
        ...composed.detail,
        `the round heard ${stamp} planned review runs, and nothing it reported still blocks after the ` +
          `demotions. A pass is never measured from fewer runs than the round planned`,
      ],
      identifierDemotions: [],
      identifierDemotedReported: [],
    };
  }
  // An UNMEASURED round refused its own verdict: a demotion recorded on the way
  // to that refusal is not a decision, so it reaches no ledger row and skips no
  // thread (#3546, round 4 finding at the ledger write).
  return composed.outcome === "UNMEASURED"
    ? { ...composed, identifierDemotions: [], identifierDemotedReported: [] }
    : composed;
}

/** `partialRoundStamp` over a raw payload; `null` when it is not a readable object (those readings are UNMEASURED already). */
function partialStampOf(raw: string | null): { heard: unknown; planned: unknown } | null {
  if (raw === null) return null;
  try {
    const doc: unknown = JSON.parse(raw);
    return doc !== null && typeof doc === "object" && !Array.isArray(doc) ? partialRoundStamp(doc as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The payload pass itself. `preExisting` is appended to rather than returned,
 * because the findings it collects belong to the reading its caller composes
 * and every early return here is a state in which none were collected.
 *
 * `preExisting` holds the findings CRC-B7 demoted (never an identifier-absent one, #3567). A COUNT would not do: "three were
 * demoted" and "these three were demoted" differ exactly when somebody wants
 * to know whether the demotion was right, which is the only question anybody
 * asks of a demotion.
 */
function readPayload(
  raw: string | null,
  changedFiles: readonly string[] | undefined,
  preExisting: unknown[],
  dropped: string[],
  suppress: AiReviewSuppressionGate | null,
  suppressedOut: unknown[],
  suppressionOut: { reasons: string[]; unmeasured: string | null },
  citedLines: CitedLines | null = null,
  lineCounts: ReadonlyMap<string, number> | null = null,
  pastEnd: unknown[] = [],
  identifierAbsent: unknown[] = [],
  identifierDemotions: IdentifierDemotion[] = [],
  verifierDemotion: VerifierDemotionGate | null = null,
  identifierDemoted: unknown[] = [],
  splitDemotion: SplitDemotionGate | null = null,
  managedDemotion: ManagedDemotionGate | null = null,
  managedDemotedOut: unknown[] = [],
  managedUnmeasuredOut: string[] = [],
): AiReviewFindingsReading {
  if (raw === null) {
    return unmeasured(["FINDINGS_FILE_ABSENT"], ["no findings payload was produced"]);
  }

  if (changedFiles !== undefined && changedFiles.length === 0) {
    return unmeasured(
      ["CHANGED_FILES_EMPTY"],
      [
        "a changed-file list was supplied and was empty. A pull request always touches " +
          "something, so this is a reading that failed rather than a pull request that " +
          "changed nothing — and taken at face value every finding would be tagged " +
          "Pre-existing and none would block.",
      ],
    );
  }
  let touched: Set<string> | null = null;
  if (changedFiles !== undefined) {
    // #1472. ONE unnormalisable entry used to refuse the WHOLE reading, so a
    // repository holding a single tracked path with a space in it could never
    // obtain a scope reading at all — `docs/my file.md` was enough, and the
    // remedy the refusal named (`-z`, `core.quotePath=false`) does not apply,
    // because git emits a space literally and the regex rejects it literally.
    //
    // The comparison is PER FINDING, so one bad entry says nothing about the
    // others. The entry is dropped, the drop is NAMED, and the findings over
    // normalisable paths are adjudicated as before.
    const { readable, dropped: unreadable } = partitionChangedFiles(changedFiles);
    dropped.push(...unreadable);
    // The refusal is NARROWED, not deleted. With nothing readable left,
    // `touched` is empty, every finding is tagged Pre-existing and the run
    // reports a green check for a review that found something — which is the
    // one input the original refusal was right about.
    if (readable.length === 0) {
      return unmeasured(
        ["CHANGED_FILES_UNREADABLE"],
        [
          `all ${unreadable.length} changed-file entr(ies) could not be read as a repository ` +
            `path: ${unreadable.map(p => JSON.stringify(p)).join(", ")}. ` +
            `Comparing against a list with nothing readable left in it would tag every ` +
            `finding Pre-existing. Produce the list with -z or core.quotePath=false`,
        ],
      );
    }
    touched = new Set(readable);
  }

  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (e) {
    return unmeasured(
      ["FINDINGS_UNPARSEABLE"],
      [`the payload is not JSON: ${(e as Error).message}`],
    );
  }

  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    return unmeasured(
      ["FINDINGS_NOT_AN_OBJECT"],
      [`the payload parsed to ${Array.isArray(doc) ? "an array" : String(doc)}, not an object`],
    );
  }

  const obj = doc as Record<string, unknown>;
  const present = Object.keys(obj);

  if (!(AI_REVIEW_FINDINGS_KEY in obj)) {
    return unmeasured(
      ["FINDINGS_KEY_ABSENT"],
      [
        `the payload carries no '${AI_REVIEW_FINDINGS_KEY}' key ` +
          `(it carries ${present.length > 0 ? present.join(", ") : "no keys at all"}). ` +
          `An absent key is not an empty list and an empty list is not a clean review.`,
      ],
    );
  }

  const list = obj[AI_REVIEW_FINDINGS_KEY];
  if (!Array.isArray(list)) {
    return unmeasured(
      ["FINDINGS_KEY_NOT_A_LIST"],
      [`'${AI_REVIEW_FINDINGS_KEY}' is ${typeof list}, not a list`],
    );
  }

  // #1653: read ONCE, here, where the list it counts is first known to be a
  // list, and attached to both exits below — the UNMEASURED one as well as
  // CLEAN/BLOCKED. A summary dropped on one exit and kept on the other is the
  // defect two review rounds of #2465 found one site at a time.
  const summary: AiReviewSummary = { text: summaryText(obj[AI_REVIEW_SUMMARY_KEY]), listed: list.length };

  const reasons: AiReviewUnmeasuredReason[] = [];
  const detail: string[] = [];
  const blocking: unknown[] = [];
  /** How many findings CRC-B7 demoted. See the `agreed` computation below. */
  let demoted = 0;

  // ── CRC-N4, and the ONE site a repeat is dropped (#1586) ───────────────
  //
  // BEFORE the classification below, so a suppressed finding is absent from
  // `reported`, from the annotation and from the ledger alike — "dropped
  // everywhere or nowhere". A finding filtered out of one projection and
  // left in another is two answers to one question.
  //
  // Only findings `findingMustAlwaysBeReported` declines to protect are ever
  // OFFERED. The exemption is therefore structural: there is no argument the
  // gate can return that drops a blocking finding, because a blocking
  // finding is never in the list it is handed. See that predicate for the
  // measurement that made this the design.
  const offered: unknown[] = [];
  const offeredAt: number[] = [];
  list.forEach((item, i) => {
    if (!findingMustAlwaysBeReported(item)) {
      offered.push(item);
      offeredAt.push(i);
    }
  });
  /** Per-index reason, or null to report. Positional, never keyed. */
  const repeatOf: (string | null)[] = list.map(() => null);
  let suppressionUnmeasured: string | null = null;
  if (suppress !== null && offered.length > 0) {
    try {
      const verdict = suppress(offered);
      suppressionUnmeasured = verdict.unmeasured;
      // A gate that answered about a different number of findings than it
      // was handed has lost the positional join, and a misaligned verdict
      // suppresses the wrong finding. Refuse the whole reading rather than
      // apply part of it.
      if (verdict.repeat.length !== offered.length) {
        suppressionUnmeasured =
          `the repeat reader answered about ${verdict.repeat.length} finding(s) and was handed ` +
          `${offered.length}, so no answer could be matched to a finding and nothing was ` +
          `suppressed. Every finding this round raised is reported.`;
      } else {
        verdict.repeat.forEach((why, k) => {
          if (typeof why === "string") repeatOf[offeredAt[k]!] = why;
        });
      }
    } catch (e) {
      // FAIL TOWARD REPORTING. A reader that threw has established nothing,
      // and the cost of being wrong here is one advisory printed twice —
      // against a live finding dropped, which is silent and permanent.
      suppressionUnmeasured =
        `the repeat reader threw and nothing was suppressed: ${(e as Error).message}. Every ` +
        `finding this round raised is reported, including any an earlier round already raised.`;
    }
  }
  // Appended rather than returned, for `preExisting`'s reason: these belong
  // to the reading the caller composes, and every early return above is a
  // state in which no suppression had happened yet.
  suppressedOut.push(...list.filter((_, i) => repeatOf[i] !== null));
  suppressionOut.reasons.push(...repeatOf.filter((r): r is string => r !== null));
  suppressionOut.unmeasured = suppressionUnmeasured;
  const kept = list.filter((_, i) => repeatOf[i] === null);

  kept.forEach((item, i) => {
    const label = findingLabel(i, item, citedLines);
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      reasons.push("FINDING_NOT_AN_OBJECT");
      detail.push(`${label} is not an object`);
      return;
    }
    const finding = item as Record<string, unknown>;
    if (!(AI_REVIEW_SEVERITY_KEY in finding)) {
      reasons.push("SEVERITY_ABSENT");
      detail.push(`${label} carries no '${AI_REVIEW_SEVERITY_KEY}'`);
      return;
    }
    const severity = finding[AI_REVIEW_SEVERITY_KEY];
    const blocks = severityBlocks(severity);
    if (blocks === null) {
      reasons.push("SEVERITY_UNRECOGNISED");
      detail.push(
        `${label} has severity ${JSON.stringify(severity)}, which the contract ` +
          `does not declare (${Object.keys(AI_REVIEW_SEVERITIES).join(", ")})`,
      );
      return;
    }
    if (blocks) {
      // #1166, and BLOCKING findings only. A non-blocking finding costs a
      // line in an annotation and nothing else, so holding it to the same
      // contract would redden runs over the cheap tail the module is already
      // losing (#1162) — and an incomplete `info` is not a decision anybody
      // acts on. What a blocking finding buys is a red required check, which
      // is the one output of this module worth forging.
      const missing = blockingContractViolations(finding);
      if (missing.length > 0) {
        reasons.push("BLOCKING_FINDING_INCOMPLETE");
        detail.push(
          `${label} blocks (severity ${JSON.stringify(severity)}) and carries no ` +
            `${missing.join(", ")}. A blocking finding that names no code is not a ` +
            `finding a maintainer can act on or refute, and the contract the ` +
            `reviewer was given requires every field on every finding`,
        );
        return;
      }
      // CRC-B7, and AFTER the contract check rather than before it. A finding
      // with no declared `file` cannot be tagged either way, and it has
      // already been refused as incomplete one branch up — so by here `file`
      // is known present, and the tag is decidable rather than guessed.
      //
      // It DEMOTES, it does not drop (CRC-B8). The finding stays in
      // `reported`, so `advisoryReported` carries it into the notice and a
      // maintainer still sees it; it stops blocking as a defect the diff did
      // not introduce and cannot fix. It still needs an answer: since #2855
      // it is a thread on the first changed file, and the ai-review-answered
      // status holds the merge until a person replies (the round only warns,
      // #3584), if only to say it predates this change.
      if (touched !== null) {
        const declared = finding[AI_REVIEW_FINDING_FIELDS.file];
        // A non-string `file` is a CONTRACT violation, not a demotion input.
        // `blockingContractViolations` refuses `undefined`, `null` and the
        // empty string and lets a number or an object through, so without
        // this a finding declaring `file: {}` stringifies to
        // `[object Object]`, matches nothing, and demotes itself.
        if (typeof declared !== "string") {
          reasons.push("BLOCKING_FINDING_INCOMPLETE");
          detail.push(
            `${label} blocks and declares a non-string ` +
              `'${AI_REVIEW_FINDING_FIELDS.file}' (${typeof declared}). A path that is not a ` +
              `string cannot be compared to the changed-file list, and a comparison that ` +
              `cannot be made is not a finding that is pre-existing`,
          );
          return;
        }
        // THE one decider, shared with `findingTag`. Re-reading the path
        // here would let the demotion and the tag disagree about one finding.
        const scoped = findingPathScope(finding, touched);
        // Undecidable is NOT pre-existing. The finding is well-formed and
        // this reader simply cannot resolve its path, so it keeps blocking —
        // the direction this stage is allowed to be wrong in.
        if (scoped === "UNDECIDABLE") {
          detail.push(
            `${label} declares ${JSON.stringify(declared)}, which could not be read as a ` +
              `repository path, so it could not be compared to the changed-file list. It ` +
              `keeps blocking: undecidable is not pre-existing`,
          );
        } else if (scoped === "PRE_EXISTING") {
          demoted += 1;
          // #1204's half that survived the merge: WHICH findings were
          // demoted, not just how many. The scope line reports it, so a
          // reader can ask whether a demotion was right — the only question
          // anybody asks of one.
          preExisting.push(item);
          detail.push(
            `${label} is Pre-existing: it names ${JSON.stringify(
              finding[AI_REVIEW_FINDING_FIELDS.file],
            )}, which this pull request does not touch. It is reported and does not block — ` +
              `ai-review reads the merge ref, so a defect already on the base branch is ` +
              `adjudicated against whichever pull request is standing closest to it. It still ` +
              `needs a reply on its thread, even one saying it predates this change`,
          );
          return;
        }
      }
      // #1357, AFTER the scope check: a finding naming a file outside the
      // diff is Pre-existing whatever line it cites, and is reported as such.
      // It demotes on CRC-B8's terms — carried in `reported`, named in
      // `pastEnd`, counted toward `demoted` so a BLOCK verdict over it is not
      // read as a CONTRADICTION.
      const past = citedLinePastEnd(finding, lineCounts);
      if (past !== null) {
        demoted += 1;
        pastEnd.push(item);
        detail.push(
          `${label} cites line ${past.line} of ${JSON.stringify(
            finding[AI_REVIEW_FINDING_FIELDS.file],
          )}, which has ${past.count} line(s) in the tree the reviewer read. A line that does ` +
            `not exist cannot be located, so it is reported and does not block. Whether the ` +
            `finding is right is not decided here — only that it cites nothing`,
        );
        return;
      }
      // CRC-B4's MECHANICAL pre-check (#3446): a finding none of whose cited
      // identifiers occurs in the cited file at the head is about code that is
      // not there (#1614's final round, `TRIGGER_NAME`). It is RECORDED with
      // the identifier, the file and the count, and it blocks unless the reviewer
      // marked it an existence claim and the base agrees (#3567; see the
      // branch below for why). An unreadable head says UNMEASURED.
      const identifiers = absentCitedIdentifiers(finding, citedLines);
      if (identifiers.kind === "absent") {
        // The head alone cannot tell "the finding is about code that was never
        // there" from "the finding is about code this pull request removed,
        // renamed or failed to add" (review rounds 1-2 of #3457): a finding
        // about omitted code cites the missing name by design. The BASE reading
        // separates them (#3546). A name present at the base and gone from the
        // head is this pull request's removal, so the finding keeps blocking.
        // Absent at both, with the file read at both, is two concurring
        // mechanical readings (`IDENTIFIER_DEMOTE_READINGS`): the finding is
        // about text that exists in neither tree, and it is recorded. An
        // unreadable base is not an absent one.
        identifierAbsent.push(item);
        const named = Object.entries(identifiers.counts)
          .map(([name, count]) => `${JSON.stringify(name)}: ${count} occurrence(s)`)
          .join(", ");
        // Count the concurring readings and compare with the floor, so the constant
        // decides. The head reading is "absent" by construction here.
        const baseReading = identifiers.base;
        const agreeing = 1 + (baseReading.kind === "absent" ? 1 : 0);
        // #3567: ONLY the literal `true` marks an existence claim. A string "true",
        // a 1 or a missing field is not one, so a malformed marker blocks.
        const marked = finding[AI_REVIEW_FINDING_FIELDS.existenceClaim] === true;
        // #3717 (CRC-B4's deciding half). Head and base text cannot tell an
        // invented name from a missing check, and the mark is the model's own
        // boolean (#3567), so neither decides alone. The finding is demoted only
        // when it is marked AND a verifier group, convened over its own ballot
        // directories, voted it not real. Anything short of that blocks, as it
        // did when the ballot was only recorded.
        const existenceClaim = marked;
        if (baseReading.kind === "absent" && agreeing >= IDENTIFIER_DEMOTE_READINGS) {
          const entry: IdentifierDemotion = {
            item,
            file: identifiers.file,
            head: citedLines?.revisions?.head ?? null,
            base: citedLines?.revisions?.base ?? null,
            headCounts: identifiers.counts,
            baseCounts: baseReading.counts,
            existenceClaim,
            demoted: false,
          };
          identifierDemotions.push(entry);
          let decision: VerifierDemotionDecision | undefined;
          if (existenceClaim && verifierDemotion !== null) {
            try {
              decision = verifierDemotion(item, list);
            } catch (err) {
              // A gate that throws is a group that could not be convened: refuse, block.
              decision = {
                demote: false,
                reason: `the verifier gate threw: ${err instanceof Error ? err.message : String(err)}`,
                refusal: "VERIFIER_GATE_THREW",
                reading: null,
              };
            }
            entry.verifier = decision;
          }
          if (decision !== undefined && decision.demote) {
            entry.demoted = true;
            demoted += 1;
            identifierDemoted.push(item);
            detail.push(
              `${label} cites ${named} in ${JSON.stringify(identifiers.file)} at the head the ` +
                `reviewer read AND at the base ref, and none of them is in either; the reviewer ` +
                `marked it an existence claim and the verifier group voted it not real ` +
                `(${decision.reason}). It is reported and does not block (CRC-B4, #3717)`,
            );
            return;
          }
          detail.push(
            `${label} cites ${named} in ${JSON.stringify(identifiers.file)} at the head the ` +
              `reviewer read AND at the base ref, and none of them is in either. Two mechanical ` +
              `readings agree, and it still blocks: ` +
              (decision !== undefined
                ? `the verifier group did not demote it (${decision.reason}). `
                : !existenceClaim
                  ? `the reviewer did not mark it an existence claim, and head and base text cannot tell an invented name from a missing check (#3546, #3567). `
                  : `no verifier ballot was supplied to decide it. `) +
              `The ledger records the identifier, the head, the base and both counts`,
          );
        } else detail.push(
          baseReading.kind === "present"
            ? `${label} cites ${named} in ${JSON.stringify(identifiers.file)} at the head the ` +
                `reviewer read, and at the base ref some of them occur: this pull request removed ` +
                `them, so the finding is about the diff and still blocks`
            : `${label} cites ${named} in ${JSON.stringify(identifiers.file)} at the head the ` +
                `reviewer read, and none of them is there; the base could not be read ` +
                `(${baseReading.kind === "unmeasured" ? baseReading.why : "fewer readings than the demotion floor"}), so it is UNMEASURED whether this pull request removed them ` +
                `and the finding still blocks`,
        );
      }
      if (identifiers.kind === "unmeasured") {
        detail.push(
          `${label} declares cited identifiers and the pre-check is UNMEASURED: ${identifiers.why}. ` +
            `It keeps blocking: an unreadable head is not an absent identifier`,
        );
      }
      // CRC-B4's verifier quorum subtracts from this list for ONE class of
      // finding only (#3717): a marked existence claim whose cited
      // identifiers are absent at the head AND at the base ref, in the
      // branch above. Both earlier objections are answered for that class.
      // The group is independent: one action invocation per verifier, each
      // with its own ballot directory (#1481). And the input is not
      // writable by the branch under review: the base reading comes from
      // `origin/<base>` (#3546), so code that argues itself clean cannot
      // supply the name that demotes the finding about itself.
      //
      // Every other blocking finding stays here and is only RECORDED: `main`
      // runs the gate for the ledger and the annotation, and a vote on a
      // finding about missing code changes nothing. See
      // `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` under CRC-B4.
      //
      // #1879, and LAST of the demotions rather than first. A finding that is
      // both pre-existing and an unrun claim is reported as pre-existing,
      // which is the older mechanism and the better-evidenced sentence; this
      // one only sees what would otherwise still redden the check.
      //
      // It demotes on the same terms CRC-B8 set: the finding stays in
      // `reported` and counts toward `demoted`, so a reviewer that said
      // BLOCK is not turned into a CONTRADICTION by the demotion working.
      const unrun = unrunTestClaim(finding);
      if (unrun !== null) {
        demoted += 1;
        detail.push(
          `${label} claims a test outcome, and no test ran: ${JSON.stringify(unrun)}. The ` +
            `review job executes no test command, so this is an inference from reading the ` +
            `source and not an observation. It is reported and does not block`,
        );
        return;
      }
      // #3891 (CRC-N4), AFTER every other demotion: the finding's thread holds a
      // pipeline-account `split to #N` reply and #N is open and quotes its
      // file:line, so the PR no longer owns the block. It stays in `reported`
      // and is said again next round; it blocks again once #N closes.
      if (splitDemotion !== null) {
        let split: SplitDemotionDecision;
        try {
          split = splitDemotion(item);
        } catch (err) {
          // A gate that throws decided nothing: the finding keeps blocking.
          split = { demote: false, reason: `the split gate threw: ${err instanceof Error ? err.message : String(err)}` };
        }
        if (split.demote) {
          demoted += 1;
          detail.push(
            `${label} is held by an open issue: ${split.reason}. It is reported and does not block ` +
              `while that issue is open, and blocks again when it closes (CRC-N4, #3891)`,
          );
          return;
        }
        // #4340 (CRC-N4): the gate kept the finding blocking although a split
        // reply names its thread. Say why, in the gate's own words, so the
        // shepherd can fix the reply or ask for a ruling.
        if (split.splitReplied === true) {
          detail.push(`${label} was not split: ${split.reason}`);
        }
      }
      // ADR-055 (CRC-N11), LAST of the demotions and an OWNERSHIP reading, not a
      // refutation: the finding's file carries the managed banner at the base ref
      // and its cited line is a line the branch did not touch, inside a job rungate
      // always emits, so the line is rungate's generated output and a consumer cannot
      // edit it. `critical` is never demoted here. The gate reads the base ref and the
      // diff only (`lib/ai-review-suppression.ts`), never a head config or pin. A
      // finding it could not compare keeps blocking and is named in the verdict.
      if (managedDemotion !== null && finding[AI_REVIEW_FINDING_FIELDS.severity] !== "critical") {
        let managed: ManagedDemotionDecision;
        try {
          managed = managedDemotion(item);
        } catch (err) {
          // A gate that throws decided nothing: the finding keeps blocking, UNMEASURED.
          managed = {
            demote: false,
            unmeasured: true,
            reason: `the managed-file gate threw: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (managed.demote) {
          demoted += 1;
          managedDemotedOut.push(item);
          detail.push(
            `${label} is on a line of a managed file this pull request did not change: ${managed.reason}. ` +
              `It is rungate's generated output, so it is reported and does not block (CRC-N11, ADR-055)`,
          );
          return;
        }
        if (managed.unmeasured === true) {
          managedUnmeasuredOut.push(`${label}: ${managed.reason}`);
          detail.push(`${label} keeps blocking: managed-file reading UNMEASURED: ${managed.reason}`);
        }
      }
      blocking.push(item);
      // Tagged through the same binding every other render uses. By here the
      // tag is `Important` by construction — the severity blocks and the
      // finding is not Pre-existing, or the branch above would have returned
      // — so this list is not re-ordered: a sort over one rank reorders
      // nothing, and applying one would be a comparator no case could redden.
      detail.push(renderFinding(i, finding, findingTag(finding, touched), citedLines));
    }
  });

  let verdict: string | null = null;
  if (!(AI_REVIEW_VERDICT_KEY in obj)) {
    reasons.push("VERDICT_ABSENT");
    detail.push(`the payload carries no '${AI_REVIEW_VERDICT_KEY}' key`);
  } else {
    const word = obj[AI_REVIEW_VERDICT_KEY];
    if (word !== AI_REVIEW_PASS_VERDICT && word !== AI_REVIEW_BLOCK_VERDICT) {
      reasons.push("VERDICT_UNRECOGNISED");
      detail.push(
        `'${AI_REVIEW_VERDICT_KEY}' is ${JSON.stringify(word)}, which is neither ` +
          `${AI_REVIEW_PASS_VERDICT} nor ${AI_REVIEW_BLOCK_VERDICT}`,
      );
    } else {
      verdict = word;
    }
  }

  // Over `kept`, not over `list` (#1586). `findingTags` is parallel to
  // `reported` by index, and `reported` is now the payload MINUS the repeats
  // this round suppressed — tagging the unfiltered list would shift every tag
  // by the number of findings dropped before it, so a `Nit` would be printed
  // against an `Important`. The two have to be derived from one array.
  const tags = tagsForPayload(kept, touched);

  if (reasons.length > 0) return { ...unmeasured(reasons, detail, kept, tags), summary };

  // The decision, and the only place it is made. `verdict` is compared to it
  // afterwards; it never contributes to it.
  const blocked = blocking.length > 0;
  // The agreement is measured BEFORE CRC-B7's demotion, not after it.
  //
  // The reviewer is not given the pull request's file list, so it cannot know
  // a finding is pre-existing and its `BLOCK` over one is honest. Comparing
  // its word against the post-demotion count would turn every successful
  // demotion into a CONTRADICTION — the arm would fire on the mechanism
  // working, which is the loudest possible way to be wrong.
  //
  // The real contradiction #1178 exists for is untouched: a `BLOCK` over a
  // payload whose findings are ALL advisory has `demoted === 0`, so it still
  // fires. Measured at roughly 6 of 20 runs when that was written.
  const wouldBlock = blocked || demoted > 0;
  const agreed = verdict === (wouldBlock ? AI_REVIEW_BLOCK_VERDICT : AI_REVIEW_PASS_VERDICT);
  const outcome: AiReviewOutcome = !agreed ? "CONTRADICTION" : blocked ? "BLOCKED" : "CLEAN";

  return {
    outcome,
    blocked,
    reported: kept,
    blockingReported: blocking,
    verdict,
    unmeasuredReasons: [],
    detail,
    // `readAiReviewFindings` owns these three, the way `withScope` owns the
    // two below: `readPayload` appended them to the arrays it was handed,
    // and a value here would be a second statement about the same input.
    suppressedReported: [],
    suppressionReasons: [],
    suppressionUnmeasured: null,
    // Both of these are `withScope`'s to set, and it is the only site that
    // sets either. A value here would be a second statement about the same
    // input, and the two could disagree.
    scope: scopeNotSupplied(),
    unlocatableReported: null,
    scopeDropped: null,
    lineCounts: lineCountsNotSupplied(),
    pastEndReported: null,
    findingTags: tags,
    // #1653: the payload's own count, not the post-suppression `kept`.
    summary,
  };
}

/**
 * The pull request's changed files, read from a newline-delimited file.
 *
 * `null` means the path was given and could not be read, which the caller
 * must NOT collapse into "no list was supplied" — see `readAiReviewFindings`
 * on why `undefined` and `[]` are different facts. This returns the third
 * one, and it is the same distinction a third time.
 *
 * Blank lines are dropped before the emptiness test, so a file containing
 * only whitespace reads as empty rather than as one unnamed file.
 */
/**
 * One repository path, in the one spelling both sides of CRC-B7's comparison
 * are reduced to — or `null` for "this cannot be read as a repository path".
 *
 * **`null` is the important return.** The first cut of CRC-B7 compared
 * `String(finding.file).toLowerCase()` against a raw list, and every input
 * the comparison could not read demoted a `critical` to CLEAN, because a
 * spelling that is never in the set is indistinguishable from a file the
 * pull request did not touch. Measured against a list holding `lib/mine.ts`:
 *
 * ```
 * CLEAN 0 blocking   {}   123   "./lib/mine.ts"   "lib/mine.ts:12"
 * CLEAN 0 blocking   "lib\mine.ts"                "/lib/mine.ts"
 * ```
 *
 * Six for six, five of them the SAME FILE spelt differently. `./x`, `/x`,
 * `x` and `x:12` are one file and four strings, and an equality test over
 * raw strings answers a different question from the one being asked.
 *
 * So both sides go through here, and a `null` on either side is a refusal
 * rather than a mismatch. The git C-quoted form — `"lib/\303\251.ts"`, which
 * git emits for a non-ASCII path unless `core.quotePath=false` — is
 * deliberately `null` rather than unescaped here: decoding octal escapes to
 * compare a path is a second parser, and the right repair is to produce the
 * list with `-z` or `core.quotePath=false` in the first place.
 *
 * It is `repoPathSpelling` lowercased: the two share every rule but case,
 * because this one COMPARES and that one is SENT (#1992).
 */
export function normaliseRepoPath(value: unknown): string | null {
  return repoPathSpelling(value)?.toLowerCase() ?? null;
}

/**
 * A path in the spelling the REST API can match: dot segments collapsed,
 * leading slashes, backslashes and a `:line` suffix removed, CASE KEPT. The
 * API matches the diff byte for byte, so the lowercased comparison form is
 * the predicate and never the value (#1992). `null` exactly where
 * `normaliseRepoPath` is `null`, because that one is this one lowercased.
 */
export function repoPathSpelling(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let p = value.trim().replace(/\\/g, "/");
  // git's C-quoted spelling. Not comparable without a second unescaper.
  if (p.startsWith('"') && p.endsWith('"')) return null;
  p = p.replace(/^\/+/, "").replace(/:\d+(?::\d+)?$/, "");

  // Dot segments are COLLAPSED, not stripped once. `.replace(/^\.\//, "")`
  // removes one leading `./` and leaves `././lib/a.ts` as `./lib/a.ts`, which
  // the shape test below accepts — `.` and `..` are both legal matches for
  // `[\w.@+-]+`. Measured on this file before the fix:
  //
  //   "././lib/mine.ts"    -> "./lib/mine.ts"
  //   "lib/./mine.ts"      -> "lib/./mine.ts"
  //   "lib/../lib/mine.ts" -> "lib/../lib/mine.ts"
  //
  // Each compares unequal to `lib/mine.ts`, so a blocking finding naming the
  // file in one of those spellings was demoted to Pre-existing against a
  // change list that contained it — the same fail-open round one shipped,
  // in a narrower spelling. Found by the push review on this branch.
  //
  // A `..` that would leave the repository root is refused rather than
  // clamped: `../outside.ts` is not a repository-relative path, and turning
  // it into `outside.ts` invents a file this change may well have touched.
  const out: string[] = [];
  for (const segment of p.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.pop() === undefined) return null;
      continue;
    }
    out.push(segment);
  }
  p = out.join("/");
  if (p === "") return null;

  // `~` is allowed INSIDE a segment (rungate's own claim files are named
  // `w~4211-x.json`, #4302), but a segment that is only `~`, or a path opening
  // with `~/`, reads as a home directory and stays refused. Kept identical to
  // the pattern in `lib/repo-path.ts`; a test pins that they agree.
  return /^(?:(?!~\/)[\w.@+~-]+\/)*(?!~$)[\w.@+~-]+$/.test(p) ? p : null;
}

/** What a changed-file list reduced to, split by whether it could be read. */
export interface ChangedFilePartition {
  /**
   * The entries that normalised, in the one spelling both sides of the
   * comparison are reduced to. This is what `touched` is built from.
   */
  readable: string[];
  /**
   * The entries that did not, RAW and in list order — so the reader can be
   * NAMED to whoever has to fix the tree, rather than counted at them.
   */
  dropped: string[];
}

/**
 * Split a changed-file list into the part this reader can compare against and
 * the part it cannot (#1472).
 *
 * **One exported binding, and the only place the split is decided.** A second
 * site answering "is this entry readable" would be two deciders over one
 * input, and a mutation of either would leave the other holding every case up
 * (`.claude/rules/checks-must-be-able-to-fail.md`, the fourth shape). It is
 * exported so a battery has one thing to short-circuit.
 *
 * **Dropping is safe here and it is not an optimistic reading.** A narrower
 * `touched` can only demote MORE findings, never fewer — and the findings a
 * dropped entry could falsely demote are none at all, because BOTH sides of
 * the comparison go through `normaliseRepoPath`: an entry is dropped exactly
 * when it normalises to `null`, and a finding naming that same path
 * normalises to `null` too, which `readPayload` answers with *"it keeps
 * blocking: undecidable is not pre-existing"*. The set the drop could reach
 * and the set the drop cannot decide are the same set.
 *
 * What a drop must never be is SILENT. The caller carries `dropped` onto the
 * reading as `scopeDropped` and `aiReviewScopeLine` prints it on every run:
 * "this list was read in full" and "this list was read in part" are different
 * facts, and a reading over a narrowed set that does not say it was narrowed
 * is Silent Default Substitution (`.claude/rules/config-access.md`).
 */
export function partitionChangedFiles(
  changedFiles: readonly string[],
): ChangedFilePartition {
  const readable: string[] = [];
  const dropped: string[] = [];
  for (const entry of changedFiles) {
    const normalised = normaliseRepoPath(entry);
    if (normalised === null) dropped.push(entry);
    else readable.push(normalised);
  }
  return { readable, dropped };
}

// `readChangedFiles` lived here and is gone. It returned `null` for BOTH an
// unreadable file and — via its caller — an empty one, and `main` reported
// that single `null` as `CHANGED_FILES_EMPTY`. A failed `git diff` writes no
// file at all, so that collapsed "the diff was lost" into "the diff was
// empty", which are different facts with different repairs.
// `readAiReviewChangedFiles` replaces it and keeps them apart.

/** Read the payload from disk. An absent file and an unreadable one differ. */
export function readAiReviewFindingsFile(
  path: string,
  scope: AiReviewScopeReading = scopeNotSupplied(),
  suppress: AiReviewSuppressionGate | null = null,
  citedLines: CitedLines | null = null,
  lineCounts: AiReviewLineCountReading = lineCountsNotSupplied(),
  verifierDemotion: VerifierDemotionGate | null = null,
  splitDemotion: SplitDemotionGate | null = null,
  managedDemotion: ManagedDemotionGate | null = null,
): AiReviewFindingsReading {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return withScope(
        unmeasured(["FINDINGS_FILE_ABSENT"], [`no findings payload at ${path}`]),
        scope,
        null,
        null,
        lineCounts,
      );
    }
    return withScope(
      unmeasured(
        ["FINDINGS_FILE_UNREADABLE"],
        [`the findings payload at ${path} could not be read: ${(e as Error).message}`],
      ),
      scope,
      null,
      null,
      lineCounts,
    );
  }
  return readAiReviewFindings(raw, scope, suppress, citedLines, lineCounts, verifierDemotion, splitDemotion, managedDemotion);
}

/** The sentence a refusal prints, or `null` when there is nothing to refuse. */
export function aiReviewRefusal(reading: AiReviewFindingsReading): string | null {
  // The producing code's own sentences, carried rather than re-derived. An
  // empty list is a reading too, so it must not print as a stray full stop.
  const detail = reading.detail.length > 0 ? `${reading.detail.join("; ")}. ` : "";
  switch (reading.outcome) {
    case "CLEAN":
      return null;
    case "UNMEASURED":
      return (
        `The AI review is UNMEASURED: ${reading.unmeasuredReasons.join(", ")}. ` +
        `${detail}Failing rather than reporting a green check for a review ` +
        `whose result nobody can read.`
      );
    case "BLOCKED":
      return (
        `The AI review reported ${reading.blockingReported?.length ?? 0} blocking ` +
        `finding(s). ${detail}`.trimEnd()
      );
    case "CONTRADICTION": {
      // THE WHOLE PAYLOAD, not `detail` (#1178). `detail` holds only the
      // findings that block, and the contradiction this issue is about —
      // `BLOCK over 0 of 1` — is one where none of them do, so `detail` is
      // empty and the refusal was arithmetic with the evidence stripped out.
      //
      // The annotation is the right place for it and the only durable one.
      // The payload file lives under `$RUNNER_TEMP` and dies with the runner;
      // three attempts to retrieve #1170's from there returned nothing. This
      // string reaches `::error` at the single emission site in `main()`, the
      // generated step captures the reader with `2>&1` and `printf`s the
      // capture, and GitHub records the result against the check run — so it
      // outlives the job, and it outlives a later re-run that comes back
      // CLEAN. Which is the point: a contradiction that resolves on retry
      // still has to leave something countable behind.
      //
      // Used INSTEAD of `detail` rather than appended to it. The two overlap
      // exactly on the blocking findings, so appending would print those
      // twice, and a duplicate reads as two findings.
      const counted = renderCountedFindings(reading.reported, reading.findingTags, reading.citedLines ?? null);
      // Same sort, same binding, same payload numbering. The contradiction
      // arm is the one place every counted finding is printed together, so
      // it is where an unordered list costs the most.
      const ordered = tagOrder(
        reading.findingTags,
        counted.map((_, i) => i),
      ).map(i => counted[i]);
      const payload = ordered.length > 0
        ? `${ordered.join("; ")}. `
        : `The payload records no findings at all. `;
      return (
        `The AI review's verdict ${JSON.stringify(reading.verdict)} contradicts its ` +
        `own payload: ${reading.blockingReported?.length ?? 0} of ` +
        `${reading.reported?.length ?? 0} finding(s) block. ${payload}` +
        `A verdict that disagrees with the findings beneath it is a contradiction, ` +
        `not a result. The findings above are what the reviewer actually wrote; ` +
        `they are reported here because this is the only place they survive the ` +
        `job, and a re-run that comes back clean will not produce them again.`
      );
    }
  }
}

/** 0 for a clean reading; the one imported refusal code for everything else. */
export function aiReviewExitCode(reading: AiReviewFindingsReading): number {
  return reading.outcome === "CLEAN" ? 0 : AI_REVIEW_REQUIRED_EXIT;
}

/** The annotation title the verifier quorum's own reading is printed under. */
export const AI_REVIEW_JURY_NOTICE_TITLE = "AI review verifier quorum";

/**
 * The title the quorum's UNMEASURED state is named under.
 *
 * A SEPARATE title, because it is a different fact with a different fix: a
 * group that met and disagreed is a reading, and a group that did not meet
 * is not one. GitHub groups annotations by title, so one title for both
 * would make the absence read as part of the vote.
 */
export const AI_REVIEW_JURY_UNMEASURED_TITLE = "AI review verifier quorum UNMEASURED";

/**
 * The verifier quorum, as `main` consumes it (CRC-B4).
 *
 * **Injected, not imported**, and the reason is mechanical rather than
 * stylistic. This module is copied into a scratch directory by three
 * mutation batteries, which carry its one relative dependency —
 * `./ai-review-step`, which has none — along with it. `lib/ai-review-jury.ts`
 * pulls in the finding arbiter and the filing gate behind it, and a mutant
 * that dies on module resolution reports zero findings, which reads exactly
 * like a guard behaving differently
 * (`.claude/rules/self-referential-tests.md`, Tier 1, last row).
 *
 * **The gate decides nothing.** It is consulted after the reading is
 * complete, its answer reaches an annotation and the finding ledger, and
 * `reading` is not rebuilt from it.
 *
 * So a gate that is absent, unreadable, malformed **or throwing** leaves
 * the verdict alone — and the last of those four is enforced by a `try`
 * at the call site rather than by this sentence. It is listed explicitly
 * because the first draft of this docblock claimed all four while only
 * three held: the call was outside any `catch`, so a throwing gate
 * propagated out of `main` and killed the process above the outcome
 * marker. A comment asserting a property the code lacks is the reason
 * nobody checks it — the instance this repository keeps is
 * `lib/cli-commands.ts`'s "runs every command for real" over a test that
 * ran one command of ten. `JG-6h` is now the assertion.
 *
 * That is the only honest arrangement while the group casting the votes
 * is not yet structurally independent. See `AI_REVIEW_JURY_NOTICE_TITLE`.
 *
 * **It takes the findings and nothing else.** The ballot directory is
 * bound by whoever supplies the gate, so this module never learns a path
 * and the CLI's argv contract — two positionals, `argv[2]` and up refused
 * — is untouched. A gate that is `null` is the whole of "no ballot".
 */
export interface AiReviewJuryGate {
  (blocking: readonly unknown[]): {
    /**
     * One entry per blocking finding, **in input order** — the sentence
     * saying the group would have withheld it, or `null`.
     *
     * Positional rather than keyed, and that is the contract rather than a
     * convenience. A map from a finding identity would be a SECOND
     * derivation of that identity over a list already produced in order,
     * and two findings sharing a key would share a vote.
     * `lib/finding-arbiter.ts`'s `SHARED_BALLOT` refuses exactly that one
     * level down — *"a vote is about a finding"*.
     *
     * **"Would have".** Nothing here subtracts: the entry is recorded and
     * announced, and the finding blocks exactly as it did before the group
     * met.
     */
    wouldWithhold: readonly (string | null)[];
    /** Non-null when the ballot source could not be read. Never fatal. */
    unmeasured: string | null;
    /** One sentence per finding voted on. */
    detail: readonly string[];
  };
}

/**
 * The line recording how the scope reading was taken, and the two counts a
 * reader needs to see differ when the gate fires (#1204).
 *
 * The number of findings PRODUCED and the number ALLOWED TO BLOCK are both
 * printed, because a review that quietly demoted a finding and a review that
 * never had one are otherwise the same output. The blocking count is
 * `withheld` under an UNMEASURED reading rather than `0` — the decision is
 * withheld there, and printing a number would be inventing one.
 *
 * It also reports its own COVERAGE of the changed-file list (#1472): a scan
 * that reports a verdict should say how much of its input it read. An entry
 * this reader could not normalise is dropped from the comparison rather than
 * refusing the whole run, so `dropped` is what keeps "the list was read in
 * full" apart from "the list was read in part" — and the entries are NAMED,
 * because a warning that does not say what was missing is a warning nobody
 * can act on. `not checked`, `0` and a named list are three facts, not one.
 */
export function aiReviewScopeLine(reading: AiReviewFindingsReading): string {
  const produced = reading.reported?.length ?? 0;
  const blocking =
    reading.blockingReported === null ? "withheld" : String(reading.blockingReported.length);
  const unlocatable =
    reading.unlocatableReported === null ? "not checked" : String(reading.unlocatableReported.length);
  const pastEnd =
    reading.pastEndReported === null
      ? `not checked (line counts ${reading.lineCounts.status})`
      : String(reading.pastEndReported.length);
  const identifierAbsent =
    reading.identifierAbsentReported === undefined ? "not checked" : String(reading.identifierAbsentReported.length);
  const drops = reading.scopeDropped;
  const dropped =
    drops === null
      ? "not checked"
      : drops.length === 0
        ? "0"
        : `${drops.length} (${drops.map(p => JSON.stringify(p)).join(", ")}), ` +
          `so this comparison ran over a NARROWER set than the pull request touched`;
  const identifierDemoted =
    reading.identifierDemotedReported === undefined ? "not checked" : String(reading.identifierDemotedReported.length);
  // ADR-055 (CRC-N11): counted here, in the verdict, and UNMEASURED named when a file or line could not be compared.
  const managed =
    reading.managedDemotedReported === undefined
      ? "not checked"
      : `${reading.managedDemotedReported.length} demoted` +
        ((reading.managedUnmeasuredReported ?? []).length > 0
          ? `, UNMEASURED for ${(reading.managedUnmeasuredReported ?? []).length} (kept blocking)`
          : "");
  return (
    `${AI_REVIEW_SCOPE_LINE} ${reading.scope.status} — findings reported: ${produced}, ` +
    `allowed to block: ${blocking}, unlocatable: ${unlocatable}, past end of file: ${pastEnd}, ` +
    `cited identifiers absent at the head: ${identifierAbsent}, of which marked an existence claim, absent at the base too and demoted: ${identifierDemoted}, ` +
    `managed-file findings on lines the diff did not touch: ${managed}, ` +
    `changed-file entries dropped: ${dropped}. ${reading.scope.detail}`
  );
}

/** The prefix of the line naming the changed files the reviewer read from base (#1887). */
export const AI_REVIEW_RESTORED_LINE = "ai-review restored from base, not reviewed:";

/**
 * The changed files the review step restored from the base branch before the
 * reviewer ran, so the verdict was reached over the BASE copy (#1887).
 *
 * The restore is correct and stays: it is what stops a pull request editing
 * the instructions that judge it. What was wrong is that the verdict said
 * nothing, so a review that never read three of four changed files (#1882)
 * looked like a review that read all four.
 *
 * `restored` defaults to `AI_REVIEW_UNTRUSTED_PATHS`, the list the generated
 * restore step is built from, so there is no second copy to drift. A path
 * counts when it IS a restored entry or sits under one as a directory, which
 * is how `git checkout <base> -- <path>` reaches it. The match is byte for
 * byte on git's spelling: the runner's filesystem is case-sensitive, so
 * `claude.md` is not `CLAUDE.md` and was not restored.
 */
export function restoredFromBase(
  files: readonly string[],
  restored: readonly string[] = AI_REVIEW_UNTRUSTED_PATHS,
): string[] {
  return files.filter(raw => {
    const f = repoPathSpelling(raw);
    return f !== null && restored.some(r => f === r || f.startsWith(`${r}/`));
  });
}

/**
 * The line `main` prints after the scope line: how many changed files were
 * reviewed against the base copy, and which. Printed on every run, an empty
 * overlap included as an explicit `0 of N` — "nothing was hidden" and "nobody
 * looked" must not be the same bytes. With no readable changed-file list the
 * overlap is UNMEASURED, never zero.
 *
 * A report only, as #1887 scopes it. Whether an unreviewed fraction should
 * ever block is a separate decision, and nothing here refuses.
 */
export function restoredFromBaseLine(scope: AiReviewScopeReading): string {
  if (scope.status !== "MEASURED") {
    return (
      `${AI_REVIEW_RESTORED_LINE} UNMEASURED — the changed-file list is ${scope.status}, so which ` +
      `changed files were reviewed against the base copy cannot be said`
    );
  }
  const hit = restoredFromBase(scope.files);
  const of = `${hit.length} of ${scope.files.length} changed files`;
  // An entry with no comparable spelling (git's C-quoted form for a non-ASCII
  // name, or a path escaping the root) cannot be classified either way. It is
  // NAMED rather than folded into "not restored": a restored `.claude/réglages.md`
  // arrives C-quoted, and counting it clean is the silence #1887 is about.
  const unread = scope.files.filter(f => repoPathSpelling(f) === null);
  const unreadNote =
    unread.length === 0
      ? ""
      : `; ${unread.length} could not be read as a repository path and may also have been ` +
        `restored: ${unread.map(p => JSON.stringify(p)).join(", ")}`;
  if (hit.length === 0) return `${AI_REVIEW_RESTORED_LINE} ${of}${unreadNote}`;
  return (
    `${AI_REVIEW_RESTORED_LINE} ${of} — the reviewer read the base branch's copy of ` +
    `${hit.map(p => JSON.stringify(p)).join(", ")}, not this pull request's${unreadNote}`
  );
}

// `parseFindingsArgv` and `AiReviewFindingsArgv` lived here and are gone.
// The parser refused a SECOND POSITIONAL argument by design, which is
// exactly the invocation CRC-B7 deploys, so the flag CLI and the
// positional one could not both stand. See `main` below.
//
// What the parser ALSO did is kept, in `argumentsBeyondTheContract`: it
// refused an argument nothing reads, rather than dropping it. Deleting the
// parser silently took that with it — measured, not assumed, on the merged
// tree: `main([payload, list, "extra"])` returned 0 and printed CLEAN. A
// dropped argument is a caller asking for something that did not happen,
// which is the same fault as a skipped check wearing different clothes.

/**
 * The arguments past the two this CLI reads. One exported binding, so the
 * refusal has a single site to mutate (`checks-must-be-able-to-fail.md`).
 *
 * It returns the arguments rather than a boolean because the refusal names
 * them: "an argument was ignored" is not something an operator can act on,
 * and the failing invocation is usually a workflow line nobody can see from
 * the log.
 */
export function argumentsBeyondTheContract(argv: readonly string[]): string[] {
  return argv.slice(2);
}

/**
 * The CLI the generated workflow step runs: the payload's path, and
 * optionally a second POSITIONAL path to the pull request's changed files.
 *
 * Positional, not a `--changed-files` flag. #1204 wrote the flag and CRC-B7
 * wrote the positional; the generated step passes positionally and #1356
 * builds on that, so the flag is the spelling that goes. Two spellings for
 * one argument would be two deciders over the same input, and the one the
 * deployed workflow does not use is the one that would rot.
 *
 * The second argument is optional: a caller that does not pass one gets
 * exactly the reading this module gave before any of this was wired, which
 * is what keeps every existing consumer working unchanged.
 *
 * An unreadable list is NOT silently treated as absent, and `readAiReview-
 * ChangedFiles` is what keeps those apart — `CHANGED_FILES_UNREADABLE` for a
 * list that was named and could not be read, `CHANGED_FILES_EMPTY` for one
 * that was read and names nothing. A failed `git diff` writes no file at
 * all, so collapsing the two would report a diff that was lost as a diff
 * that was taken.
 *
 * An argument past those two REFUSES. Nothing reads it, and a CLI that
 * accepts an argument it ignores reports success for an invocation that did
 * not happen.
 *
 * Separate from `main` so the argv contract is decided in one place and
 * `main` is only the printing. A refusal reached here still prints the
 * outcome line and the scope line, because the generated step reads the
 * outcome line before it reads the exit code.
 */
function readArgv(
  argv: string[],
  suppress: AiReviewSuppressionGate | null,
  citedLines: CitedLines | null = null,
  lineCounts: AiReviewLineCountReading = lineCountsNotSupplied(),
  verifierDemotion: VerifierDemotionGate | null = null,
  splitDemotion: SplitDemotionGate | null = null,
  managedDemotion: ManagedDemotionGate | null = null,
): AiReviewFindingsReading {
  const extra = argumentsBeyondTheContract(argv);
  if (extra.length > 0) {
    // Scope is NOT read here. The argv is already known to be a shape this
    // CLI does not accept, so which file argv[1] names is a question about
    // an invocation that is being refused.
    return withScope(
      unmeasured(
        ["ARGUMENTS_UNREADABLE"],
        [
          `${extra.length} argument(s) past the findings payload and the changed-file ` +
            `list were given and nothing reads them: ${extra.map(a => JSON.stringify(a)).join(", ")}. ` +
            `Usage: <path-to-findings.json> [<path-to-changed-files.txt>]`,
        ],
      ),
      scopeNotSupplied(),
      null,
      null,
    );
  }

  const path = argv[0];
  const scope = readAiReviewChangedFiles(argv[1]);
  return path === undefined || path === ""
    ? withScope(
        unmeasured(
          ["FINDINGS_FILE_ABSENT"],
          ["no findings payload path was given to the findings reader"],
        ),
        scope,
        null,
        null,
        lineCounts,
      )
    : readAiReviewFindingsFile(path, scope, suppress, citedLines, lineCounts, verifierDemotion, splitDemotion, managedDemotion);
}

/**
 * The CLI entry point. `readArgv` above decides what the arguments mean;
 * everything here is emission.
 *
 * Returns the exit code rather than calling `process.exit`, so a test can run
 * it in-process as well as spawn it.
 */
export function main(
  argv: string[],
  jury: AiReviewJuryGate | null = null,
  suppress: AiReviewSuppressionGate | null = null,
  citedLines: CitedLines | null = null,
  // #1357: bound by the wrapper from the environment, like the ballot and
  // never as a third positional — see the ballot's paragraph below.
  lineCounts: AiReviewLineCountReading = lineCountsNotSupplied(),
  // CRC-N7 (#1818): which earlier class threads still owe a population, read
  // by the wrapper from the carry step's thread list. `null` when no list is
  // plumbed — nothing is asked, and nothing is claimed to have been.
  owed: PopulationOwedReading | null = null,
  // CRC-B8 (#2832): which earlier finding threads no person answered, from
  // the same thread list. `null` when no list is plumbed, as for `owed`.
  unanswered: FindingsUnansweredReading | null = null,
  // #3276 (toward CRC-A8): the classes the earlier threads carry, from the same
  // list. `null` when no list is plumbed, as for `owed`. It adds an annotation
  // and decides nothing: the exit code never reads it.
  recurrence: AiReviewRecurrenceGate | null = null,
  // CRC-B4's deciding half (#3546): bound by the wrapper to the ledger writer, so
  // this module imports no ledger. It is handed each demotion at decision time
  // and returns one sentence per row it could not write. `null` records nothing.
  onDemotion: ((demotions: readonly IdentifierDemotion[]) => string[]) | null = null,
  // CRC-B4 (#3717): the verifier group's decision on a marked existence claim
  // absent at head and base, bound by the wrapper over its ballot directory
  // like `jury`. `null` demotes nothing.
  verifierDemotion: VerifierDemotionGate | null = null,
  // #3891 (CRC-N4): a blocking finding whose thread holds a pipeline-account
  // `split to #N` reply, with #N open and quoting its file:line, is reported
  // and does not block. Bound by the wrapper from the same thread list. `null`
  // demotes nothing.
  splitDemotion: SplitDemotionGate | null = null,
  // ADR-055 (CRC-N11): a blocking finding below critical on a managed file's line the diff did not touch is reported
  // and does not block. Built from the base ref and the diff only. `null` demotes nothing.
  managedDemotion: ManagedDemotionGate | null = null,
): number {
  const read = readArgv(argv, suppress, citedLines, lineCounts, verifierDemotion, splitDemotion, managedDemotion);
  // A population owed, or a finding unanswered, is a `::warning` and decides
  // nothing (ADR-045 decision 2, #3584): `ai-review` says whether the reviewer
  // ran and found a blocking finding, and the `ai-review-answered` status holds
  // replies. A reply gate that turned CLEAN into BLOCKED cost a full round of
  // three reviewer runs per reply, and 57 of 117 red rounds in a 15-PR study
  // were red only for that. The exit code reads `read.outcome` and nothing else.
  const owing = owed !== null && owed.status === "MEASURED" && owed.owed.length > 0 ? owed.owed : null;
  const silent =
    unanswered !== null && unanswered.status === "MEASURED" && unanswered.unanswered.length > 0 ? unanswered.unanswered : null;
  const reading: AiReviewFindingsReading = read;

  // CRC-B4, AFTER the reading and feeding nothing back into it.
  //
  // The group votes on `blockingReported` — the existing decider's own
  // answer to "which of these block", never a list re-derived from the
  // severities, which is the criterion's first clause: a quorum over the
  // advisory tail spends a full agent context per nit.
  //
  // WHAT IT DOES NOT DO IS SUBTRACT, and that is a decision with two
  // reasons, both of them properties of the tree rather than of this
  // function:
  //
  //  - **The group is not independent yet.** `AI_REVIEW_ALLOWED_TOOLS`
  //    grants the review action `Read,Grep,Glob,Write` and
  //    `AI_REVIEW_DENY_RULES` denies `Task`, so one invocation cannot spawn
  //    verifiers. Independence has to be a property of the WORKFLOW — one
  //    action invocation per verifier — and a ballot that subtracts before
  //    that holds is a quorum wired to a constant: populated, plausible,
  //    and filtering nothing. That is the counterfeit CRC-B4 names.
  //  - **The verifier reads the head checkout.** A subtracting ballot would
  //    make the branch under review an input to the gate on the branch
  //    under review.
  //
  // So the votes are counted, written to the finding ledger at decision
  // time, and announced. Nothing below reads `gate` except the annotation.
  // #3717 changed one thing: both reasons are answered for a marked
  // existence claim absent at head and base, and `readPayload` demotes that
  // class on `verifierDemotion` BEFORE this gate runs, so a demoted finding
  // is not in `blockingReported`. For every other finding CRC-B4's *"surfaced
  // only if enough agree"* clause is still NOT satisfied, and the spec says
  // so rather than this comment alone.
  //
  // **The ballot directory is NOT a third positional argument**, and that
  // is deliberate rather than incidental. `argumentsBeyondTheContract`
  // refuses `argv[2]` and up, and one of the invocations it catches is a
  // changed-file path containing a space that an unquoted expansion
  // word-split into two — `test/ai-review-changed-files-step.test.ts`
  // CF-6 names that case. Widening the contract by one slot to carry a
  // ballot would turn that refusal into an accepted argv whose second
  // half is read as a ballot directory. So the directory binds at the
  // wrapper, which closes over it and hands this function a gate or
  // `null`; "no ballot" and "a ballot nothing reads" collapse into one
  // state that cannot be reached.
  let juryDetail: readonly string[] = [];
  let juryUnmeasured: string | null = null;
  if (jury !== null && reading.blockingReported !== null && reading.blockingReported.length > 0) {
    try {
      const gate = jury(reading.blockingReported);
      juryDetail = gate.detail;
      juryUnmeasured = gate.unmeasured;
    } catch (e) {
      // A FAIL-OPEN, DELIBERATELY, and this is the one arrangement where
      // that is the correct choice rather than the first thing
      // `.claude/rules/checks-must-be-able-to-fail.md` tells you to
      // distrust. Its warning is about a guard that converts its own
      // breakage into "no problems found". This gate finds no problems
      // and gates nothing: the verdict is `aiReviewExitCode(reading)`
      // either way, so catching here cannot hide a finding — it can only
      // stop an advisory recorder from deciding a review it has no vote
      // in. The day the ballot is allowed to subtract, this catch must
      // become a refusal, and that is the line to change.
      //
      // Without it the throw propagates out of `main`, so
      // `process.exit(main(...))` never runs and a CLEAN review dies
      // non-zero. Worse than the exit code: this block sits ABOVE the
      // `AI_REVIEW_OUTCOME_LINE` print, which the generated step greps
      // for before it will read an exit code as a verdict, so the step
      // sees an adjudicator that could not run rather than a verdict.
      //
      // Three things inside the real gate are outside any catch of their
      // own — `juryReading`, `advisoryKey` over a hostile payload, and
      // all of `juryLedgerRow`. `JG-6h` is this case.
      juryUnmeasured =
        `the verifier quorum threw and was not counted, so no vote was recorded for this ` +
        `run: ${(e as Error).message}. The verdict below is the adjudicator's own and is ` +
        `unchanged — the group decides nothing this round — but the votes for these findings ` +
        `are lost rather than merely unfavourable, and the ledger has no row to recover`;
    }
  }

  // CRC-B4 (#3546): the demotions reach the ledger HERE, at decision time and
  // before any branch below can return. A ledger that cannot be written must
  // not change the verdict, so a throw is a sentence and nothing else: the
  // demotion has already been decided by the reader above.
  let demotionNotes: string[] = [];
  const demotions = reading.identifierDemotions ?? [];
  if (onDemotion !== null && demotions.length > 0) {
    try {
      demotionNotes = onDemotion(demotions);
    } catch (e) {
      demotionNotes = [
        `${demotions.length} identifier demotion(s) could not be written to the finding ledger (${(e as Error).message}); ` +
          `the verdict is unchanged (the demotion, if any, was decided above and is not undone)`,
      ];
    }
  }

  // FIRST, and before any branch below can return. The generated workflow step
  // greps its own output for this prefix and will not read the exit code as a
  // verdict without it (#1013) — an adjudicator that could not run and one that
  // refused both exit non-zero, and only this line tells them apart.
  console.log(`${AI_REVIEW_OUTCOME_LINE} ${reading.outcome}`);

  // AFTER the outcome line, and never instead of it. The generated step lifts
  // its verdict from the FIRST occurrence of that marker, so this line cannot
  // move it. Printed on EVERY run, including the one where no list was
  // supplied: an absent input that nothing reports is Silent Default
  // Substitution, and this line is the whole of what makes the skip a
  // reading. Escaped at emission like the annotation below — a path arriving
  // on the command line reaches a stream GitHub parses workflow commands out
  // of, and this module escapes exactly once, at the point of emission.
  console.log(escapeAnnotation(aiReviewScopeLine(reading)));
  // #1887: which changed files the reviewer saw only as the base copy. Same
  // escaping, for the same reason: these are paths off the command line.
  console.log(escapeAnnotation(restoredFromBaseLine(reading.scope)));

  // The ONE place a value reaches a workflow command. Everything upstream of
  // here — `renderFinding`, every `detail` sentence, `aiReviewRefusal` — builds
  // plain text and leaves escaping alone, so there is one binding to mutate and
  // no path where two escapers run in sequence and turn `%` into `%2525`.
  const refusal = aiReviewRefusal(read);
  if (refusal !== null) {
    console.error(`::error title=${AI_REVIEW_FINDINGS_TITLE}::${escapeAnnotation(refusal)}`);
  }
  if (owing !== null) {
    console.log(`::warning title=${AI_REVIEW_POPULATION_OWED_TITLE}::${escapeAnnotation(populationOwedRefusal(owing))}`);
  } else if (owed !== null && owed.status === "UNMEASURED") {
    console.log(
      `::warning title=${AI_REVIEW_POPULATION_OWED_UNMEASURED_TITLE}::${escapeAnnotation(
        `Whether earlier class findings had their population stated is UNMEASURED: ${owed.reason}. ` +
          `Nothing was refused for it.`,
      )}`,
    );
  }
  // #3276: a class the reviewer keeps raising is a request to fix it at the
  // source. A `::warning`, after the refusals and never instead of one: the
  // finding itself is reported and blocks exactly as it would without this.
  if (recurrence !== null && recurrence.status === "MEASURED") {
    const asked = recurrence.ask(reading.reported ?? []);
    if (asked !== null) console.log(`::warning title=${AI_REVIEW_FIX_AT_SOURCE_TITLE}::${escapeAnnotation(asked)}`);
  } else if (recurrence !== null) {
    console.log(
      `::warning title=${AI_REVIEW_FIX_AT_SOURCE_UNMEASURED_TITLE}::${escapeAnnotation(
        `Whether a class of finding keeps recurring is UNMEASURED: ${recurrence.reason}. Nothing was refused for it.`,
      )}`,
    );
  }
  if (silent !== null) {
    console.log(`::warning title=${AI_REVIEW_FINDING_UNANSWERED_TITLE}::${escapeAnnotation(findingsUnansweredRefusal(silent))}`);
  } else if (unanswered !== null && unanswered.status === "UNMEASURED") {
    console.log(
      `::warning title=${AI_REVIEW_FINDING_UNANSWERED_UNMEASURED_TITLE}::${escapeAnnotation(
        `Whether earlier findings were answered is UNMEASURED: ${unanswered.reason}. Nothing was refused for it.`,
      )}`,
    );
  }

  // AFTER the refusal and BEFORE the exit code, and on its own title. A
  // `::notice` rather than a `::warning` or an `::error`: the advisory tail
  // does not block, and a notice is what GitHub records against the check run
  // without changing its conclusion. It goes through the same single escaper
  // the refusal does — this is a new value reaching a workflow command, and
  // `escapeAnnotation`'s own docblock has the measured instance of what an
  // unescaped one can do to a verdict.
  const advisory = advisoryNotice(reading);
  if (advisory !== null) {
    console.log(`::notice title=${AI_REVIEW_ADVISORY_TITLE}::${escapeAnnotation(advisory)}`);
  }

  // #1651's reading, on its own title. A `::notice`: it decides nothing and
  // `aiReviewExitCode` never sees it — an undeclared class size is a thing to
  // watch across rounds, not a reason to refuse a pull request today. Emitted
  // for EVERY round including a clean one with findings, because the whole
  // point is a series: a rate that only appears when it is bad is a rate
  // nobody can compare against anything.
  const population = populationNotice(reading.reported ?? [], citedLines);
  if (population !== null) {
    console.log(`::notice title=${AI_REVIEW_POPULATION_TITLE}::${escapeAnnotation(population)}`);
  }

  // #1653 / CRC-A7's read-back, on its own title. A `::notice` for the
  // population reading's reason: whether the summary opens with the right
  // count is a series to watch, and `aiReviewExitCode` never sees it.
  const summaryLine = summaryNotice(reading);
  if (summaryLine !== null) {
    console.log(`::notice title=${AI_REVIEW_SUMMARY_TITLE}::${escapeAnnotation(summaryLine)}`);
  }

  // CRC-N4's reading, on its own title (#1586). A `::notice`, because a
  // repeat that was dropped is the mechanism working and nothing about it
  // is a problem with the pull request.
  //
  // It NAMES them. A count cannot be argued with and cannot be audited: the
  // only question anybody asks of a suppression is whether it was right,
  // and that question needs the finding. These are advisory by construction
  // — `findingMustAlwaysBeReported` never offers a blocking finding — so
  // this annotation is the entire record that they existed.
  if (reading.suppressedReported.length > 0) {
    console.log(
      `::notice title=${AI_REVIEW_SUPPRESSED_TITLE}::${escapeAnnotation(
        `${reading.suppressedReported.length} advisory finding(s) were raised on an earlier ` +
          `round of this pull request and are not reported again: ` +
          `${reading.suppressionReasons.join("; ")}. A BLOCKING finding is never suppressed, ` +
          `on any round, at any key — it is re-reported and it blocks exactly as it did the ` +
          `first time.`,
      )}`,
    );
  }

  // A `::warning`, and the state is NAMED, for `AI_REVIEW_JURY_UNMEASURED`'s
  // reason. An unreadable history that printed nothing would make "no
  // repeats were found" and "the history could not be compared" the same
  // observation, which is #1568 arriving one subsystem over.
  if (reading.suppressionUnmeasured !== null) {
    console.log(
      `::warning title=${AI_REVIEW_SUPPRESSED_UNMEASURED_TITLE}::${escapeAnnotation(
        `What earlier rounds of this pull request raised could not be established: ` +
          `${reading.suppressionUnmeasured}. Nothing was suppressed, so this round's report ` +
          `is complete and was simply never compared against the history. No finding's ` +
          `status changed either way.`,
      )}`,
    );
  }

  // The quorum's own reading, on its own title, and emitted whatever the
  // outcome was. The ledger row is the durable record and it lives on the
  // runner, which dies with the job; this annotation is the only part of
  // the vote that outlives the run, so it carries the whole reading rather
  // than a count.
  //
  // A `::notice`, never an `::error`. The ballot decides nothing this round
  // and an annotation that reddened a check would be a gate arriving by the
  // back door — see the block above `juryDetail`.
  if (juryDetail.length > 0) {
    console.log(
      `::notice title=${AI_REVIEW_JURY_NOTICE_TITLE}::${escapeAnnotation(
        `A separate verifier group voted on the ${juryDetail.length} finding(s) that would ` +
          `otherwise block. ${juryDetail.join("; ")}. THE VOTE IS RECORDED AND CHANGES ` +
          `NOTHING: every finding above blocks exactly as it would have without it. The ` +
          `group is not yet structurally independent and reads the head checkout, so acting ` +
          `on it would be a gate whose input is the thing it gates.`,
      )}`,
    );
  }

  for (const note of demotionNotes) {
    console.log(`::warning title=${AI_REVIEW_FINDINGS_TITLE}::${escapeAnnotation(note)}`);
  }

  // A `::warning`, and the state is NAMED. An absent or unreadable ballot
  // exiting 0 with no output is the Silent Default Substitution
  // `.claude/rules/config-access.md` forbids: `0`, `{}` and `null` are
  // indistinguishable from success and UNMEASURED is not. It does not
  // refuse, because the consumer decides whether an unmeasured quorum is
  // fatal and the honest default for a mechanism with no readings yet is an
  // annotation rather than a red pipeline.
  if (juryUnmeasured !== null) {
    console.log(
      `::warning title=${AI_REVIEW_JURY_UNMEASURED_TITLE}::${escapeAnnotation(
        `The verifier quorum is UNMEASURED for this run: ${juryUnmeasured}. No finding's ` +
          `status changed either way.`,
      )}`,
    );
  }

  return aiReviewExitCode(reading);
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
