/**
 * CRC-N4's suppression gate — the production caller `suppressRepeats` never
 * had (#1586).
 *
 * `lib/ai-review-rounds.ts` has exported `carryKey → suppressRepeats` since
 * #1351 and nothing called either. #1381 shipped the WALKER — the generated
 * `ai-review-carry` step reads the ledger and hands the reviewer the
 * unresolved set — so a repeat became *marked* rather than *dropped*. This is
 * the half that drops it.
 *
 * ## Since AC-1 the prior set is the pull request's review threads
 *
 * The ledger keyed a repeat by `file + cited line text + summary`, which a
 * reformat moves — measured on #1616 as 11 threads for 3 findings. A thread
 * is GitHub's own answer to the same question, so AC-1 moved the gate onto
 * it: `priorKeysFrom` reads the list the carry step fetched and nothing else.
 * The ledger reader that used to sit beside it is GONE — AC-5 stopped writing
 * the snapshot it parsed and `ledgerPriorKeysFrom`, `readSnapshot` and
 * `carryStateOf` were deleted with it. `test/ai-review-suppression.test.ts`
 * (AS-0b) asserts all three stay absent, so this paragraph cannot go stale
 * again in the other direction.
 *
 * ## Why the prior state arrives as a file and not as a fetch
 *
 * Unchanged, and for a sharper reason than before. The generated job runs
 * `ai-review-carry` → the reviewer → `ai-review-threads` (the poster, **which
 * posts this round's threads**) → `ai-review-run` (this gate). So a fetch
 * here would not be safe at all: by the time this gate runs, the poster has
 * already opened this round's threads, and a live fetch would read them as
 * prior, suppress the entire payload and report CLEAN forever.
 *
 * The file is what makes the gate correct, and it does not depend on where in
 * a YAML file somebody put a step. The carry step runs before the reviewer,
 * so the list it writes cannot contain this round's work whatever the later
 * order becomes. `test/ai-review-suppression.test.ts` (AS-4) asserts the
 * ordering that matters — `ai-review-carry` precedes both the poster and this
 * gate — rather than the one this comment used to assert.
 *
 * ## Every refusal suppresses NOTHING
 *
 * There is one direction of error this module is allowed to make. Re-posting
 * an advisory that was already answered is loud, cheap and self-correcting;
 * dropping a finding that is still live is silent and permanent. So a thread
 * list that was never fetched, one that was cut off mid-write, and one that
 * parsed into something that is not a list all produce the same behaviour —
 * report everything — and each produces a DIFFERENT sentence saying so
 * (AC-4), because "nothing was a repeat" and "nothing could be compared" are
 * different facts about this round's report.
 *
 * ## It never sees a blocking finding
 *
 * `findingMustAlwaysBeReported` in `lib/scaffold/ai-review-findings.ts`
 * filters before anything reaches this gate. The exemption is structural, not
 * a rule this module is trusted to follow — see that predicate for the
 * measurement, and for the declared deviation from the spec it rests on.
 */
import { readFileSync, realpathSync, statSync } from "fs";
import { spawnSync } from "child_process";
import { isAbsolute, normalize, resolve, sep } from "path";

import {
  AI_REVIEW_PRIOR_MEASURED,
  anchorOnlyKey,
  anchorTextOf,
  carryKey,
  normaliseLineText,
  priorFindings,
  readLedger,
  type ReviewFinding,
} from "./ai-review-rounds";
import { threadReadingFromJson } from "./ai-review-threads";
import { findingId, SAME_FINDING_BALLOT_DIR_VAR, sameFindingVerifierFromBallots, splitDemotionFromThreads } from "./ai-review-split";
import { readPipelineAccount } from "./config-readers";
import { normaliseRepoPath } from "./repo-path";
import {
  AI_REVIEW_CARRY_ABSENT,
  AI_REVIEW_CARRY_READ,
  AI_REVIEW_CARRY_STATE_KEY,
  AI_REVIEW_CARRY_UNMEASURED,
  AI_REVIEW_CHECKOUT_ROOT_VAR,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_SNAPSHOT_ROUND_KEY,
  AI_REVIEW_THREAD_KEY_MARKER,
} from "./scaffold/ai-review-step";
import type {
  AiReviewSuppressionGate,
  SplitDemotionGate,
  FindingsUnansweredReading,
  PopulationOwedReading,
  PopulationThread,
} from "./scaffold/ai-review-findings";
import { MANAGED_BANNER_PREFIX, WORKFLOW_OVERRIDE_COMMENT } from "./scaffold/managed-workflow";
import type { ManagedDemotionGate } from "./scaffold/ai-review-findings";
import {
  AI_REVIEW_THREAD_SEVERITY_MARKER,
  findingCitedLine,
  findingsUnanswered,
  populationOwed,
  threadKeyFrom,
  type AiReviewRecurrenceGate,
  type CitedLines,
} from "./scaffold/ai-review-findings";
import { classInstancesOf, findingRecurrence, recurrenceNotice, threadClassFrom, threadSummary } from "./finding-recurrence";

/** What the gate reads, so a test can drive it without a filesystem. */
export interface SuppressionInputs {
  /**
   * The review-thread list the carry step fetched, or `null` when the file
   * was not there. Since AC-1 this is the ONLY thing the gate decides from —
   * see `priorKeysFrom`.
   */
  threads: string | null;
  /** The text at a finding's cited line NOW, or `undefined`. */
  lineTextFor: (finding: ReviewFinding) => string | undefined;
  /**
   * How many lines of `file` carry `normalisedText`, or `undefined` when the
   * file could not be read (#1861).
   *
   * Optional, and absent means the anchor rule never fires. A caller that has
   * not been rewired keeps the behaviour it had before the rule existed,
   * which is the direction this module is allowed to be wrong in.
   */
  anchorOccurrences?: (file: string, normalisedText: string) => number | undefined;
}

/** A prior set that was established, or the sentence saying it was not. */
export type PriorKeys =
  | { status: "MEASURED"; keys: string[] }
  | { status: "UNMEASURED"; reason: string };

/**
 * THE PRIOR SET, read from the pull request's own review threads (AC-1).
 *
 * ## Why a thread and not the ledger
 *
 * The ledger answers "was this raised before?" with a text heuristic —
 * `file + the text at the cited line + summary` — and a reformat moves the
 * key, so round 4 cannot tell it is re-raising round 1's finding. Measured on
 * #1616: **11 threads for 3 distinct findings**, re-raised across four rounds
 * while the line numbers moved under them. A thread is the authoritative
 * answer to the same question: the comment is on the pull request, or it is
 * not.
 *
 * ## A RESOLVED thread is still a prior key
 *
 * This is the one place this reader and `carryForwardFromThreads` deliberately
 * disagree, and the difference is the question each is asking:
 *
 * | Reader | Question | Resolved thread |
 * |---|---|---|
 * | this gate | has this already been **raised**? | yes — do not post it twice |
 * | carry-forward | is this still **unanswered**? | no — a human answered it |
 *
 * A gate that treated resolution as "not raised" would re-post a thread the
 * moment someone resolved it, which is the duplicate-per-round failure the
 * whole increment exists to prevent, aimed at the people who are doing the
 * work.
 *
 * ## Self-suppression is prevented by WHERE THE LIST IS FETCHED, not by a guard
 *
 * The ledger reader needed a provenance header because the ledger is written
 * *during* the job, before the adjudicator reads it. Threads are no better on
 * that count — `ai-review-threads` posts this round's threads BEFORE
 * `ai-review-run` adjudicates, so a list fetched at adjudication time would
 * contain them.
 *
 * What rules self-suppression out is that the list is not fetched here. It is
 * fetched by `ai-review-carry`, which runs before the reviewer and therefore
 * before anything this round could have posted, and handed to this gate as a
 * file. That property lives in the workflow's step order and is asserted
 * there; see `test/ai-review-suppression.test.ts` (AS-4), which pins
 * `ai-review-carry` ahead of both the poster and the adjudicator.
 *
 * Exported and pure so the battery can drive every refusal without a
 * filesystem, and so there is one place to mutate.
 */
export function priorKeysFrom(threads: string | null): PriorKeys {
  const reading = threadReadingFromJson(threads);
  if (reading.status !== "MEASURED") {
    return { status: "UNMEASURED", reason: reading.reason };
  }
  // Open and resolved alike. The fold that distinguishes them belongs to
  // carry-forward, for the reason tabled above.
  return { status: "MEASURED", keys: reading.threads.map(t => t.key) };
}

/**
 * Does this anchor identify ONE line of the file it names (#1861 round 3)?
 *
 * The screen the round-3 review asked for, and deliberately NOT the one it
 * suggested. A minimum anchor length was the obvious fix and the measurement
 * refuses it: of the five ambiguous anchors in the 60-finding corpus, four
 * normalise to over twenty characters and the worst is forty-five. Length
 * does not predict distinctiveness; counting the occurrences measures it.
 *
 * Every reading that is not exactly `1` answers `false`, including every way
 * of failing to read. A caller with no counter, a file that is not there, a
 * key whose text cannot be recovered and a path with two matching lines all
 * mean the same thing here: this anchor cannot be shown to name one place,
 * so nothing is suppressed on it.
 */
function uniqueAnchor(
  inputs: SuppressionInputs,
  finding: ReviewFinding,
  anchorKey: string,
): boolean {
  return anchorIsUnique(inputs.anchorOccurrences, finding, anchorKey);
}

/** `uniqueAnchor` over the counter alone, so CRC-N8's poster asks the one question the suppression gate asks. */
export function anchorIsUnique(
  count: SuppressionInputs["anchorOccurrences"],
  finding: ReviewFinding,
  anchorKey: string,
): boolean {
  if (count === undefined) return false;
  const text = anchorTextOf(anchorKey);
  if (text === null || text === "") return false;
  const file = finding.file;
  if (typeof file !== "string" || file === "") return false;
  return count(file, text) === 1;
}

/**
 * #3727 (CRC-B11, ADR-025 decision 2, Jason 2026-12-05 "option 2"): does ANY
 * earlier round's thread name this finding's file, at any line? The one place
 * the round-2 one-run rule asks. It deliberately does not ask whether a thread
 * holds THIS finding: that is a heuristic over file, line and line text, and
 * three review rounds on #3731 each found a way it fails toward PASS (a
 * respelled path, an edited line, a reworded summary). Reading only the file
 * (as `normaliseRepoPath` spells it) fails safe by construction: a file with
 * any earlier thread is never one a one-run finding is demoted in.
 *
 * It answers `true` ("held") for anything it cannot establish, because a
 * `false` lets a blocker be posted as advisory: an unmeasured thread list, a
 * finding with no readable file, a thread key whose shape cannot be read.
 */
export function priorHoldsFile(inputs: Pick<SuppressionInputs, "threads">, finding: unknown): boolean {
  const prior = priorKeysFrom(inputs.threads);
  if (prior.status === "UNMEASURED") return true;
  const want = normaliseRepoPath((finding as ReviewFinding).file);
  if (want === null) return true;
  return prior.keys.some(k => {
    const parts = k.split("\u0000");
    // A key whose shape cannot be read might hold this file: matched.
    if (parts.length !== 3) return true;
    // Likewise a file part `normaliseRepoPath` cannot read (quoted, empty, outside the repo).
    const have = normaliseRepoPath(parts[0]);
    return have === null || have === want;
  });
}

/** lowerCamelCase words that are product names in prose, not code. */
const PROSE_CAMEL: ReadonlySet<string> = new Set(["macOS", "iOS", "iPhone", "iPad", "iPadOS", "watchOS", "tvOS", "eBay"]);

/**
 * #4425: one finding an open thread (or an earlier finding of this round)
 * already holds on a file: where, how bad, and which symbols it names.
 */
export interface HeldSymbolFinding {
  file: string;
  severity: string | null;
  symbols: ReadonlySet<string>;
  /** The held finding's own summary, so a note can say which finding this repeats. */
  summary: string;
}

/**
 * The code symbols a summary names: a backticked word, a word called with
 * `(`, a snake_case word, or a lowerCamelCase word. Case kept, because the
 * thread key lowercases and this is read from the summary itself. PascalCase
 * alone is NOT a symbol: `GitHub` and `TypeScript` are prose, and a prose word
 * must never hide a finding (the reviewer's round-1 finding on #4425). A
 * summary naming none returns an empty set, and an empty set never matches.
 */
export function symbolsNamedBy(summary: unknown): ReadonlySet<string> {
  const out = new Set<string>();
  if (typeof summary !== "string") return out;
  for (const m of summary.matchAll(/`([A-Za-z_$][\w$]*)(?:\([^`]*\))?`/g)) out.add(m[1] as string);
  for (const m of summary.matchAll(/\b[A-Za-z_$][\w$]*\b(\()?/g)) {
    const w = m[0].replace(/\($/, "");
    if (m[1] !== undefined || w.includes("_") || (/^[a-z][a-z0-9]*[A-Z]/.test(w) && !PROSE_CAMEL.has(w))) out.add(w);
  }
  return out;
}

/** The magnitude words most severe first, as the one severity table declares them. */
const SEVERITY_ORDER: readonly string[] = Object.keys(AI_REVIEW_SEVERITIES);

/** `true` when `severity` is not more severe than `held`; `false` when either cannot be read. */
function notWorseThan(severity: unknown, held: string | null): boolean {
  if (typeof severity !== "string" || held === null) return false;
  const a = SEVERITY_ORDER.indexOf(severity);
  const b = SEVERITY_ORDER.indexOf(held);
  return a !== -1 && b !== -1 && a >= b;
}

/**
 * Every finding the pull request's OPEN threads hold, with the file, severity
 * and symbols each names (#4425). A thread's finding sections are read in
 * marker order: the text between one key marker and the next belongs to the
 * later key, its first paragraph is the summary line, and the last severity
 * marker in it is the severity. Anything unreadable drops out, which is the
 * direction this is allowed to be wrong in: a finding not held is posted.
 */
export function openThreadFindings(threads: string | null): HeldSymbolFinding[] {
  if (threads === null || threads === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(threads);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const keyOpen = `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} `;
  const sevOpen = `<!-- ${AI_REVIEW_THREAD_SEVERITY_MARKER} `;
  const out: HeldSymbolFinding[] = [];
  for (const t of parsed as unknown[]) {
    if (t === null || typeof t !== "object") continue;
    const { isResolved, body } = t as { isResolved?: unknown; body?: unknown };
    if (isResolved === true || typeof body !== "string") continue;
    let from = 0;
    for (let at = body.indexOf(keyOpen); at !== -1; at = body.indexOf(keyOpen, at + keyOpen.length)) {
      const end = body.indexOf("-->", at);
      if (end === -1) break;
      const key = threadKeyFrom(body.slice(0, end + 3));
      const segment = body.slice(from, at);
      from = end + 3;
      if (key === null) continue;
      const file = normaliseRepoPath(key.split("\u0000")[0]);
      if (file === null) continue;
      const sevAt = segment.lastIndexOf(sevOpen);
      const sev = sevAt === -1 ? null : /^([a-z]+) -->/.exec(segment.slice(sevAt + sevOpen.length));
      const head = segment.replace(/^\s*(?:---\s*)?/, "").split("\n\n")[0] ?? "";
      const summary = head.replace(/^\*\*[a-z]+\*\* — /, "");
      out.push({ file: file.toLowerCase(), severity: sev === null || sev === undefined ? null : (sev[1] as string), symbols: symbolsNamedBy(summary), summary });
    }
  }
  return out;
}

/**
 * The finding in `held` this one repeats on a file with no unique anchor
 * (#4425): same file, every symbol it names is one the held finding names, and
 * a severity no worse than the held one. `null` when nothing is held.
 */
export function heldBySymbol(finding: ReviewFinding, held: readonly HeldSymbolFinding[]): HeldSymbolFinding | null {
  const file = normaliseRepoPath(finding.file);
  if (file === null) return null;
  const symbols = symbolsNamedBy(finding.summary);
  if (symbols.size === 0) return null;
  const want = file.toLowerCase();
  for (const h of held) {
    if (h.file !== want || !notWorseThan(finding.severity, h.severity)) continue;
    if ([...symbols].every(s => h.symbols.has(s))) return h;
  }
  return null;
}

/**
 * Is this finding one the older anchor rule cannot judge (#4425)? Only two
 * shapes qualify: it cites no line (file-level), or the line's text was read
 * and occurs more than once in the file. A line that could not be read, a
 * counter that is not wired and a missing file are NOT this: they post, as
 * before.
 */
function hasNoTrustworthyAnchor(inputs: SuppressionInputs, f: ReviewFinding, anchor: string | null): boolean {
  if (!(Number.isInteger(f.line) && (f.line as number) >= 1)) return true;
  if (anchor === null || inputs.anchorOccurrences === undefined) return false;
  const text = anchorTextOf(anchor);
  const file = f.file;
  if (text === null || typeof file !== "string" || file === "") return false;
  const count = inputs.anchorOccurrences(file, text);
  return typeof count === "number" && count > 1;
}

/**
 * Build the gate the adjudicator is handed, or `null` when nothing is plumbed.
 *
 * `null` rather than a gate that answers "no repeats": a consumer that has
 * not re-scaffolded gets exactly the reading it had before #1586, and "no
 * repeat reader" is a state that cannot be confused with "the reader found
 * nothing".
 */
export function aiReviewSuppressionGate(inputs: SuppressionInputs): AiReviewSuppressionGate {
  return (candidates: readonly unknown[]) => {
    const prior = priorKeysFrom(inputs.threads);
    if (prior.status === "UNMEASURED") {
      return { repeat: candidates.map(() => null), unmeasured: prior.reason };
    }
    // `suppressRepeats` is not called here, and that is deliberate: it
    // returns partitioned LISTS, and the adjudicator's contract is
    // positional. Re-deriving the position from a list would be a second
    // identity derivation over findings already in order — the fault
    // `AiReviewJuryGate`'s docblock names. `carryKey` is the shared rule and
    // the within-round half is the growing `seen` set, exactly as
    // `suppressRepeats` spells it.
    // The keys an EARLIER round posted, kept apart from the growing set
    // below so the two sentences can say which of them matched (#1861 round
    // 3). They used to be one set, and the message said "an earlier round"
    // for a duplicate that came from this round's own payload.
    const priorSet = new Set<string>(prior.keys);
    const seen = new Set<string>(prior.keys);
    // #1168. The same prior set read with the wording dropped. Built from the
    // SAME strings rather than from the threads a second time: two derivations
    // of one identity are two deciders that agree, and a mutation of either
    // leaves the other holding every case up.
    const anchors = new Set<string>();
    for (const k of prior.keys) {
      const a = anchorOnlyKey(k);
      if (a !== null) anchors.add(a);
    }
    // #2257: how many findings cite a line, and how many of those lines could
    // be read. Read from the SAME calls the keys are built from, not a second
    // pass, so the count cannot disagree with what the keys saw.
    // #4425: the findings of OPEN threads, and the ones this round has let through so far.
    const heldOpen = openThreadFindings(inputs.threads);
    const heldThisRound: HeldSymbolFinding[] = [];
    let located = 0;
    let readable = 0;
    const repeat = candidates.map(c => {
      const cited = c as ReviewFinding;
      const lineText = inputs.lineTextFor(cited);
      if (typeof cited?.file === "string" && Number.isInteger(cited?.line) && (cited.line as number) >= 1) {
        located++;
        if (lineText !== undefined) readable++;
      }
      const key = carryKey(c, lineText);
      // Unkeyable CARRIES. It cannot be shown to be a repeat, and the
      // direction this is allowed to be wrong in is toward reporting.
      if (key === null) return null;
      const f = c as ReviewFinding;
      const where = String(f.file ?? "(no file)");
      const what = String(f.summary ?? "(no summary)");
      if (seen.has(key)) {
        // WHICH set matched is the difference between two true sentences and
        // one false one. `priorSet` is fixed at the prior round's keys;
        // anything else in `seen` was added by a sibling a few lines below.
        return priorSet.has(key)
          ? `${where}: ${what} — already ` +
            `raised on an earlier round of this pull request, so it is not raised again`
          : `${where}: ${what} — listed more than once in this round's own ` +
            `report, word for word, so it is reported once`;
      }
      const anchor = anchorOnlyKey(key);
      // The wording differs and the anchor does not. Measured at #1168: of
      // eight such collisions across 25 merged pull requests, eight were the
      // same defect restated and none was a new finding at an old line. This
      // is a JUDGEMENT rather than an identity, so it says so — the sentence
      // is what lets a reader appeal it.
      //
      // And it fires only on an anchor that identifies ONE line of the file.
      // `}` and `return null;` key the same anchor wherever they recur, so a
      // new finding at a second occurrence would be suppressed as a
      // restatement of a defect somewhere else entirely. Measured at #1861:
      // 5 of 60 anchors in the corpus — 8.3% — recur in their own file. An
      // unreadable file counts as NOT unique, because "I could not look" and
      // "it appears once" must not be the same reading.
      const uniquelyAnchored = anchor !== null && uniqueAnchor(inputs, f, anchor);
      if (anchor !== null && anchors.has(anchor) && uniquelyAnchored) {
        return (
          `${where}: ${what} — an earlier round of this pull request already ` +
          `raised a finding at the same line of text in this file, in different words, ` +
          `so this is read as the same finding restated and is not raised again`
        );
      }
      // #4425. A file-level finding, or one at a line whose text recurs, has no
      // anchor the rule above can trust, so every rewording was posted. Where
      // an open thread, or an earlier finding of this round, holds the file and
      // names the same symbol at no lower severity, it is that finding again.
      const heldBy = hasNoTrustworthyAnchor(inputs, f, anchor)
        ? heldBySymbol(f, [...heldOpen, ...heldThisRound])
        : null;
      if (heldBy !== null) {
        return (
          `${where}: ${what} — an open thread or an earlier finding of this round ("${heldBy.summary}") ` +
          `already holds this file and names the same symbol at the same or a higher severity, ` +
          `so this is read as the same finding restated and is not raised again`
        );
      }
      const named = symbolsNamedBy(f.summary);
      if (named.size > 0) {
        const heldFile = normaliseRepoPath(f.file);
        if (heldFile !== null) {
          heldThisRound.push({
            file: heldFile.toLowerCase(),
            severity: typeof f.severity === "string" ? f.severity : null,
            symbols: named,
            summary: what,
          });
        }
      }
      seen.add(key);
      // `anchors` is NOT grown here, and the asymmetry with `seen` above is
      // deliberate (#1861 round 1).
      //
      // `seen` growing is the established within-round rule and is safe on an
      // EXACT key: two candidates with the same file, anchor AND wording are
      // the same finding listed twice. The anchor key drops the wording, so
      // growing it would suppress a second, differently-worded finding at the
      // same line because a SIBLING in this very round cited it — and the
      // sentence above, which says "an earlier round", would be false.
      //
      // It is also unmeasured: #1168's reading characterises cross-round
      // collisions only, 8 of 8 restatements. It says nothing about two
      // findings a reviewer raises at one line while looking at it once,
      // which is the more plausible place for two genuine defects to share an
      // anchor. Suppressing on evidence that was never taken is the thing
      // this whole increment is a correction for.
      return null;
    });
    // #2257. A gate that could read no cited line built every key from a line
    // NUMBER, which never equals a key an earlier round recorded from line
    // TEXT. "Nothing to suppress" from that gate is a reading of nothing, and
    // it printed the same words as a gate that read every line (#1872: 0 of
    // 420 in CI). Byte-key matches above still stand; this says the anchor
    // half was blind.
    const unmeasured =
      located > 0 && readable === 0 && prior.keys.length > 0
        ? `no cited line could be read for any of this round's ${located} finding(s) that cite one, ` +
          `so no key could match one an earlier round recorded from the line's text, and a ` +
          `restated finding could not be recognised. The checkout the gate reads is probably not ` +
          `the one under review (#2257).`
        : null;
    return { repeat, unmeasured };
  };
}

/**
 * The checkout both commands read cited lines from (#2257, #2669).
 *
 * The generated steps run `bunx` from a directory made for it, outside the
 * checkout and outside the reviewer's payload directory (#2664), because
 * `bunx` resolves `bunfig.toml`, `.npmrc` and `package.json` by walking up
 * from where it runs. So the working directory is not the checkout, and the
 * steps name it in `AI_REVIEW_CHECKOUT_ROOT`. An empty value is no value,
 * which is what `${GITHUB_WORKSPACE:-}` expands to when the runner set
 * nothing, and no value is `null`: UNMEASURED (#4368). The working directory
 * is never the answer, because it is whatever directory the command ran in
 * and the cited lines, the base-ref git reads and the trusted pipeline
 * account all come from this root. A step generated before the variable was
 * set reads nothing and says so (`AI_REVIEW_CHECKOUT_ROOT_UNMEASURED`).
 *
 * One function for both commands. The poster stayed on `process.cwd()` when
 * the adjudicator learned the variable, because each held its own copy of
 * this choice.
 */
export function suppressionCheckoutRoot(env: Record<string, string | undefined> = process.env): string | null {
  const named = env[AI_REVIEW_CHECKOUT_ROOT_VAR];
  return named !== undefined && named !== "" ? named : null;
}

/** #4368: the sentence both commands print when no checkout is named. */
export const AI_REVIEW_CHECKOUT_ROOT_UNMEASURED =
  "UNMEASURED — AI_REVIEW_CHECKOUT_ROOT is not set, so no cited line, base ref or pipeline account is read from the working directory";

/** #4368: the reader of no checkout: it can read no line, so nothing is keyed on a line's text or counted. */
const BLIND_LINE_READER = {
  lineTextFor: (_finding: ReviewFinding): string | undefined => undefined,
  occurrencesOf: (_file: string, _text: string): number | undefined => undefined,
  linesOf: (_file: string): readonly string[] | null => null,
};

/**
 * THE ONE PLACE A PRODUCTION `SuppressionInputs` IS ASSEMBLED (#1861 round 4).
 *
 * Two commands form this gate — `scripts/ai-review-findings.ts`, which decides
 * the exit code, and `scripts/ai-review-threads.ts`, which posts the threads.
 * `ai-review-threads.ts`' own comment states the invariant: the gate is *"the
 * same function the adjudicator builds, over the same file, which is what
 * makes 'already raised' one decision rather than two that agree until they
 * do not"*. They ran BEFORE this existed as two hand-written object literals,
 * and the round-4 review found the predicted consequence: `anchorOccurrences`
 * was added to one of them, so the whole anchor rule was dead in the poster —
 * the half that produces #1168's actual symptom, 11 threads for 3 findings.
 *
 * Returning the reader alongside the gate is the other half. The poster needs
 * `lineTextFor` again for the key it writes INTO each thread, and it used to
 * build a second `checkoutLineText` with a second cache. One reader, one
 * cache, one normalisation — and nothing left for a future field to be wired
 * into unevenly.
 *
 * `gate` is `null` when no thread list is plumbed, which is each command's
 * pre-existing behaviour and is NOT the same as a gate that finds no repeats.
 * `test/ai-review-suppression.test.ts` (AS-15) asserts neither command
 * assembles its own.
 */
export function productionSuppression(
  threadsPath: string | undefined,
  /** `null` is UNMEASURED (#4368): every reader below is blind rather than reading the working directory. */
  root: string | null,
  env: Record<string, string | undefined> = process.env,
): {
  gate: AiReviewSuppressionGate | null;
  lineTextFor: (finding: ReviewFinding) => string | undefined;
  /**
   * #1883: the same bounded reader's lines, for counting a finding's population search.
   * CRC-B4 (#3546): carries the base-ref reader as `atBase` and the two commits as `revisions`.
   */
  linesOf: CitedLines;
  /** CRC-N7 (#1818): the class threads that still owe a population, from the same list; `null` when none is plumbed. */
  populationOwed: PopulationOwedReading | null;
  /** CRC-B8 (#2832): the finding threads no person answered, from the same list; `null` when none is plumbed. */
  findingsUnanswered: FindingsUnansweredReading | null;
  /** #3276: the classes the earlier threads carry, from the same list; `null` when none is plumbed. */
  recurrence: AiReviewRecurrenceGate | null;
  /** #3891 (CRC-N4): a blocking finding held by an open split issue, from the same list; `null` when none is plumbed. */
  splitDemotion: SplitDemotionGate | null;
  /** ADR-055 (CRC-N11): a managed file's line the diff did not touch, from the base ref and the diff; `null` when no checkout is named. */
  managedDemotion: ManagedDemotionGate | null;
  /** CRC-N8: does this anchor name ONE line of its file; the same counter and rule the suppression gate uses. */
  anchorUnique: (finding: ReviewFinding, anchorKey: string) => boolean;
} {
  const reader = root === null ? BLIND_LINE_READER : checkoutLineReader(root);
  // CRC-B4 (#3546): the base read, from the ref the restore step fetched. The
  // runner names the pull request's base in GITHUB_BASE_REF and no repository
  // setting can; a merge-group run has none, so it reads no base and nothing
  // is demoted there.
  const baseReader =
    root === null
      ? { linesOf: () => null, headLinesOf: () => null, revisions: { head: null, base: null } }
      : baseRefLineReader(root, env.GITHUB_BASE_REF ?? "");
  const citedLines: CitedLines = Object.assign((file: string) => reader.linesOf(file), {
    atBase: baseReader.linesOf,
    atHead: baseReader.headLinesOf,
    revisions: baseReader.revisions,
    // #4689: the digest `ai-review-reply --key` takes, of the key the poster files the finding's thread under.
    digestOf: (finding: unknown): string | null => {
      const key = carryKey(finding, reader.lineTextFor(finding as ReviewFinding));
      return key === null ? null : findingId(key);
    },
  });
  const owed = threadsPath === undefined || threadsPath === "" ? null : populationOwedFromThreads(readOrNull(threadsPath));
  const unanswered =
    threadsPath === undefined || threadsPath === "" ? null : findingsUnansweredFromThreads(readOrNull(threadsPath));
  const recurrence =
    threadsPath === undefined || threadsPath === ""
      ? null
      : recurrenceFromThreads(readOrNull(threadsPath), new Date().toISOString());
  const gate =
    threadsPath === undefined || threadsPath === ""
      ? null
      : aiReviewSuppressionGate({
          threads: readOrNull(threadsPath),
          lineTextFor: reader.lineTextFor,
          anchorOccurrences: reader.occurrencesOf,
        });
  // #3891: the pipeline account, through the config reader. Only read when a
  // thread list is plumbed. A corrupt config throws here and is not read as "no
  // account" (.claude/rules/config-access.md); an absent one is `null`, which
  // trusts no reply and demotes nothing.
  const splitDemotion =
    threadsPath === undefined || threadsPath === ""
      ? null
      : splitDemotionFromThreads(
          readOrNull(threadsPath),
          root === null ? null : readPipelineAccount(root),
          reader.lineTextFor,
          // #4106: a same-finding verifier only where a ballot directory is named; unset passes none.
          sameFindingVerifierFromBallots(env[SAME_FINDING_BALLOT_DIR_VAR]),
        );
  return {
    gate,
    lineTextFor: reader.lineTextFor,
    linesOf: citedLines,
    populationOwed: owed,
    findingsUnanswered: unanswered,
    recurrence,
    splitDemotion,
    managedDemotion: root === null ? null : managedDemotionFromCheckout(root, baseReader as ReturnType<typeof baseRefLineReader>),
    anchorUnique: (finding, anchorKey) => anchorIsUnique(reader.occurrencesOf, finding, anchorKey),
  };
}

/**
 * #3276 (toward CRC-A8): the classes the earlier threads carry, from the same
 * bytes and through the same parse as the owed and unanswered readings, so the
 * three cannot read one list three ways. `date` stamps the evidence of any
 * candidate a recurrence yields; it is a parameter so a test can pin it.
 */
export function recurrenceFromThreads(text: string | null, date: string): AiReviewRecurrenceGate {
  const carried = carriedThreads(text);
  if (carried.status !== "MEASURED") return carried;
  const earlier = carried.threads.map(t => ({ defectClass: threadClassFrom(t.body), summary: threadSummary(t.body) }));
  return {
    status: "MEASURED",
    ask: reported => recurrenceNotice(findingRecurrence(earlier, classInstancesOf(reported), { date })),
  };
}

/**
 * CRC-N7 (#1818): the owed reading, from the bytes the carry step wrote.
 *
 * The parse and its three refusals are `threadReadingFromJson`'s, so an
 * unreadable list is UNMEASURED here for the same named reason it is
 * UNMEASURED to the suppression gate. A thread whose `replies` is absent or
 * not a list reads as a list with no replies, which `populationOwed` names
 * UNMEASURED rather than owing.
 */
export function populationOwedFromThreads(text: string | null): PopulationOwedReading {
  const carried = carriedThreads(text);
  return carried.status === "MEASURED" ? populationOwed(carried.threads) : carried;
}

/**
 * CRC-B8 (#2832): the unanswered reading, from the same bytes and through the
 * same parse as the owed reading above, so the two cannot read one list two
 * ways.
 */
export function findingsUnansweredFromThreads(text: string | null): FindingsUnansweredReading {
  const carried = carriedThreads(text);
  return carried.status === "MEASURED" ? findingsUnanswered(carried.threads) : carried;
}

/** The carry step's thread list as `PopulationThread`s, or why it could not be read. */
function carriedThreads(
  text: string | null,
): { status: "MEASURED"; threads: PopulationThread[] } | { status: "UNMEASURED"; reason: string } {
  const reading = threadReadingFromJson(text);
  if (reading.status !== "MEASURED") return { status: "UNMEASURED", reason: reading.reason };
  const raw = JSON.parse(text as string) as unknown[];
  const threads: PopulationThread[] = [];
  for (const t of raw) {
    if (t === null || typeof t !== "object") continue;
    const node = t as { body?: unknown; replies?: unknown };
    const replies = Array.isArray(node.replies)
      ? node.replies
          .filter((r): r is { body?: unknown; bot?: unknown } => r !== null && typeof r === "object")
          .map(r => ({ body: r.body, bot: r.bot === true }))
      : undefined;
    threads.push({ body: node.body, replies });
  }
  return { status: "MEASURED", threads };
}

/**
 * THE KEY-SYMMETRY HALF. The text at a finding's cited line, read out of the
 * checkout.
 *
 * `carryKey` anchors on the TEXT of the cited line and falls back to the line
 * NUMBER when no text is supplied — so a caller that supplies nothing is not
 * computing a weaker version of the same key, it is computing keys in a
 * DIFFERENT NAMESPACE from the ledger's. The ledger records `recordedText`
 * and keys `t:<text>`; a text-less caller keys `n:<line>`; the two never
 * collide, so the dedupe silently suppresses nothing and every round looks
 * like a round with no repeats. Measured before this landed: `kept: 1,
 * suppressed: 0` on a planted exact repeat.
 *
 * A line that cannot be read yields `undefined` and the finding falls back to
 * the number anchor — asymmetric again, for that one finding, and therefore
 * reported rather than dropped.
 *
 * `root` bounds it. A payload is written by the reviewer and names its own
 * paths, so `../../etc/passwd` is an input this must handle; `resolve`
 * normalises the `..` away, which is why the containment test is on the
 * RESOLVED path and not on the spelling.
 */
export function checkoutLineText(root: string): (finding: ReviewFinding) => string | undefined {
  return checkoutLineReader(root).lineTextFor;
}

/**
 * Both readings of the checkout, over ONE file cache.
 *
 * `lineTextFor` is the key-symmetry half documented above. `occurrencesOf`
 * is the distinctiveness half #1861 added: how many lines of a file carry a
 * given normalised text. They share a cache because they read the same files
 * on the same run, and they share `normaliseLineText` with `carryKey`
 * because a counter normalising differently from the key would count
 * occurrences of a string the key never built.
 *
 * `undefined` from `occurrencesOf` is "I could not look" — an unreadable
 * file, an absolute path, an escape out of the checkout — and the caller
 * reads it as not-unique. Zero is a different fact (the file was read and
 * the text is not in it) and is also not one, so both refuse.
 */
/** #1883: a cited file larger than this is not read. Source files are far smaller. */
export const CITED_FILE_MAX_BYTES = 2 * 1024 * 1024;

/**
 * CRC-B4 (#3546): a cited file's lines AT THE BASE REF, never from the checkout.
 *
 * The review runs on the head checkout, so anything read from the working tree
 * is text the branch under review wrote. The base is read out of the object
 * database by commit id: `refs/remotes/origin/<base>` was fetched by the
 * restore step, and a branch's commits cannot move it. A name that occurs at
 * the base and not at the head is code this pull request removed, which is a
 * finding about the diff and must keep blocking.
 *
 * `null` for every state that is not "the file was read at the base": no base
 * named (a merge-group run), a ref that does not resolve, a path that is not
 * in the base (a file this pull request adds), a path that escapes the tree,
 * a file over the cap. The caller reads `null` as UNMEASURED, never as absent.
 * The ref and the path are validated before they reach git, so neither can
 * spell an option.
 */
export function baseRefLineReader(
  root: string,
  baseRef: string,
  /** The runner's `GITHUB_REF`: `refs/pull/N/merge` says HEAD is the synthetic merge of the pull request. */
  mergeRef: string | undefined = process.env.GITHUB_REF,
): {
  linesOf: (file: string) => readonly string[] | null;
  /** The same file at the head commit, from the object database. */
  headLinesOf: (file: string) => readonly string[] | null;
  revisions: { head: string | null; base: string | null };
} {
  const git = (...args: string[]): string | null => {
    const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf-8", maxBuffer: CITED_FILE_MAX_BYTES + 1024 });
    return r.status === 0 && typeof r.stdout === "string" ? r.stdout : null;
  };
  const name = baseRef.replace(/^refs\/heads\//, "");
  const nameOk = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(name) && !name.includes("..");
  const rev = (spec: string): string | null => {
    const out = git("rev-parse", "--verify", "--quiet", `${spec}^{commit}`);
    const sha = out?.trim() ?? "";
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  };
  // The base is the first parent of the merge commit under review when the
  // clone holds it: that is the base the merge was built on, and it cannot move
  // while the job runs. A shallow checkout has no such parent, and then the
  // fetched tip is read (it may have moved; an identical removal landing on the
  // base meanwhile is the residual).
  const headSha = rev("HEAD");
  const parents = (git("rev-list", "--parents", "-n", "1", "HEAD") ?? "").trim().split(/\s+/);
  // A two-parent HEAD is the runner's synthetic merge only when its first parent is the base. A branch head that
  // merged its base in has the branch's own previous commit first and the base second, and reading that first
  // parent as the base would make the PR's own earlier edits look like base text. So the first parent counts only
  // when the runner says HEAD is the pull request's merge ref, or when it is an ancestor of the named base's tip
  // (the base moved on, never sideways). Otherwise the base is the named ref's tip, and with no such ref there is no base: the caller reads UNMEASURED.
  const tip = nameOk ? rev(`refs/remotes/origin/${name}`) : null;
  const firstParent = parents.length === 3 ? rev(`${parents[1]}`) : null;
  const syntheticMerge =
    firstParent !== null &&
    (/^refs\/pull\/[0-9]+\/merge$/.test(mergeRef ?? "") ||
      (tip !== null && spawnSync("git", ["-C", root, "merge-base", "--is-ancestor", firstParent, tip]).status === 0));
  const baseSha = !nameOk ? null : syntheticMerge ? firstParent : tip;
  const readerAt = (sha: string | null) => {
    const cache = new Map<string, string[] | null>();
    return (file: string): string[] | null => {
      if (sha === null || typeof file !== "string" || file === "" || file.includes("\0") || isAbsolute(file)) return null;
      const path = normalize(file).split(sep).join("/");
      if (path === ".." || path.startsWith("../") || path.startsWith("-") || path === ".") return null;
      if (!cache.has(path)) {
        // A regular file only: a symlink's blob is its target's NAME, and a
        // gitlink is no file. Either read as text would count the wrong thing.
        const entry = git("ls-tree", "-z", sha, "--", path) ?? "";
        const regular = /^100[0-9]{3} blob /.test(entry);
        const size = regular ? Number((git("cat-file", "-s", `${sha}:${path}`) ?? "").trim()) : NaN;
        const text = Number.isInteger(size) && size <= CITED_FILE_MAX_BYTES ? git("cat-file", "blob", `${sha}:${path}`) : null;
        cache.set(path, text === null ? null : text.split("\n"));
      }
      return cache.get(path) ?? null;
    };
  };
  const linesOf = readerAt(baseSha);
  const headLinesOf = readerAt(headSha);
  return { linesOf, headLinesOf, revisions: { head: headSha, base: baseSha } };
}


export function checkoutLineReader(root: string): {
  lineTextFor: (finding: ReviewFinding) => string | undefined;
  occurrencesOf: (file: string, normalisedText: string) => number | undefined;
  /** #1883: a cited file's lines, bounded to the checkout, or `null`. */
  linesOf: (file: string) => readonly string[] | null;
} {
  const base = resolve(root);
  // #1883: the bound is checked again on the REAL path. A symlink the branch
  // under review commits passes the lexical check above and points anywhere,
  // and a population search made the count of matching lines an oracle over
  // whatever it points at — the runner's files included. Only a regular file
  // inside the real checkout, under the size cap, is read.
  let realBase: string | null = null;
  try {
    realBase = realpathSync(base);
  } catch {
    realBase = null;
  }
  const cache = new Map<string, string[] | null>();
  const readBounded = (path: string): string[] | null => {
    if (realBase === null) return null;
    const real = realpathSync(path);
    if (real !== realBase && !real.startsWith(realBase + sep)) return null;
    const st = statSync(real);
    if (!st.isFile() || st.size > CITED_FILE_MAX_BYTES) return null;
    return readFileSync(real, "utf-8").split("\n");
  };
  const linesOf = (file: string): string[] | null => {
    if (typeof file !== "string" || file === "") return null;
    if (isAbsolute(file)) return null;
    const path = resolve(base, file);
    if (path !== base && !path.startsWith(base + sep)) return null;
    if (!cache.has(path)) {
      try {
        cache.set(path, readBounded(path));
      } catch {
        cache.set(path, null);
      }
    }
    return cache.get(path) ?? null;
  };
  return {
    linesOf,
    lineTextFor: (finding: ReviewFinding) => {
      const file = finding.file;
      const line = finding.line;
      if (typeof file !== "string") return undefined;
      if (typeof line !== "number" || !Number.isInteger(line) || line < 1) return undefined;
      const lines = linesOf(file);
      if (lines === null) return undefined;
      const text = lines[line - 1];
      return typeof text === "string" && text.trim() !== "" ? text : undefined;
    },
    occurrencesOf: (file: string, normalisedText: string) => {
      const lines = linesOf(file);
      if (lines === null) return undefined;
      let n = 0;
      for (const l of lines) if (normaliseLineText(l) === normalisedText) n++;
      return n;
    },
  };
}

/**
 * Read a path, or `null`. Absent and unreadable collapse HERE and only here,
 * because the caller's three-state reading comes from the carry file's
 * contents rather than from its presence — and every `null` reaching
 * `priorKeysFrom` produces an UNMEASURED sentence rather than an empty set.
 */
export function readOrNull(path: string | undefined): string | null {
  if (path === undefined || path === "") return null;
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

// ── ADR-055 (CRC-N11): a managed file's line the diff did not touch is rungate's ──

/**
 * The jobs rungate emits on EVERY scaffold, by file (ADR-055 decision 1, bounded
 * exception (i)). A static list, written from the generator and checked by
 * `test/ai-review-suppression.test.ts` (CRC-N11) against the workflows this repository
 * itself carries (not against scaffold output): `HARNESS_OWNED_JOBS` in
 * `lib/scaffold/managed-workflow.ts` is not this list, because it names jobs the
 * harness owns whether or not it emitted one this run (`test-shard`,
 * `test-no-network`), and a conditionally emitted job may be a consumer's.
 * A branch cannot add to this list, and a job it is not on is never demoted.
 */
export const MANAGED_ALWAYS_EMITTED_JOBS: ReadonlyMap<string, readonly string[]> = new Map([
  [".github/workflows/ci.yml", ["test"]],
  [".github/workflows/gates.yml", ["gates"]],
  [".github/workflows/ai-review.yml", ["ai-review"]],
  [".github/workflows/ai-review-unmeasured.yml", ["record-unmeasured"]],
  [".github/workflows/ai-review-answered.yml", ["set-status"]],
  [".github/workflows/adr-accepted.yml", ["place-the-plan"]],
  [".github/workflows/closing-references.yml", ["closing-references"]],
]);

/** The repository `name` at which this reading is off: rungate's own checkout is the generator. */
export const MANAGED_GENERATOR_REPOSITORY = "rungate";

/** One hunk of `git diff -U0`: `oldCount`/`newCount` of 0 is a pure insertion/deletion after line `*Start`. */
export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** The hunk adds a line at column 0 that is not a comment: a top-level key, whatever block it sits beside. */
  addsTopLevel?: boolean;
}

/**
 * The hunks of ONE file's `git diff -U0` text. `opaque` is true when the text
 * carries something a line range cannot describe (a binary change, a mode change,
 * a rename, an added or deleted file): the caller reads that as UNMEASURED.
 */
export function parseDiffHunks(diff: string): { hunks: DiffHunk[]; opaque: boolean } {
  const hunks: DiffHunk[] = [];
  let opaque = false;
  for (const line of diff.split("\n")) {
    const added = /^\+(?![+]{2} )(\S)/.exec(line);
    if (added && added[1] !== "#" && hunks.length > 0) hunks[hunks.length - 1].addsTopLevel = true;
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      hunks.push({
        oldStart: Number(m[1]),
        oldCount: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newCount: m[4] === undefined ? 1 : Number(m[4]),
      });
    } else if (/^(Binary files |GIT binary patch|old mode |new mode |rename |copy |deleted file mode |new file mode |similarity index )/.test(line)) {
      opaque = true;
    }
  }
  return { hunks, opaque };
}

/** What a hunk touches at the HEAD, as an inclusive range: a hunk with no new lines (a pure deletion) touches the two lines it sits between, so a cited line beside one blocks; a hunk that adds lines touches only those. */
function touchedRange(start: number, count: number): [number, number] {
  return count > 0 ? [start, start + count - 1] : [start, start + 1];
}

/** What a hunk touches at the BASE. A pure insertion after line `a` belongs to the block holding line `a` and touches that line only, so a line added beside a job does not turn that job off. */
function touchedRangeAtBase(start: number, count: number): [number, number] {
  return count > 0 ? [start, start + count - 1] : [start, start];
}

const overlaps = (a: [number, number], b: [number, number]): boolean => a[0] <= b[1] && b[0] <= a[1];

interface WorkflowShape {
  /** 1-based inclusive line ranges, in the base file. */
  preamble: [number, number] | null;
  otherKeys: [number, number][];
  jobs: { name: string; range: [number, number] }[];
}

/** The top-level shape of a workflow by its indentation: the preamble, each top-level key's block, and each job's block under `jobs:`. */
function workflowShape(lines: readonly string[]): WorkflowShape {
  const keyAt: { key: string; line: number }[] = [];
  lines.forEach((text, i) => {
    const m = /^["']?([A-Za-z_][\w-]*)["']?\s*:/.exec(text);
    if (m) keyAt.push({ key: m[1], line: i + 1 });
  });
  const shape: WorkflowShape = { preamble: null, otherKeys: [], jobs: [] };
  if (keyAt.length === 0) return shape;
  if (keyAt[0].line > 1) shape.preamble = [1, keyAt[0].line - 1];
  keyAt.forEach((k, i) => {
    const end = i + 1 < keyAt.length ? keyAt[i + 1].line - 1 : lines.length;
    if (k.key !== "jobs") {
      shape.otherKeys.push([k.line, end]);
      return;
    }
    const jobKeys: { name: string; line: number }[] = [];
    for (let n = k.line + 1; n <= end; n++) {
      // Any two-space key ends the job before it (a quoted id, an anchor, a flow mapping): an
      // unrecognised consumer job must never fall into the range of the job above it.
      const line = lines[n - 1];
      if (!/^  [^\s#]/.test(line)) continue;
      const m = /^  ["']?([A-Za-z0-9_.-]+)["']?\s*:/.exec(line);
      jobKeys.push({ name: m ? m[1] : "", line: n });
    }
    jobKeys.forEach((j, ji) => {
      shape.jobs.push({ name: j.name, range: [j.line, ji + 1 < jobKeys.length ? jobKeys[ji + 1].line - 1 : end] });
    });
    // The `jobs:` line itself, and any line between it and the first job, is not a job's.
    shape.otherKeys.push([k.line, jobKeys.length > 0 ? jobKeys[0].line - 1 : end]);
  });
  return shape;
}

/** What `managedFileDemotion` reads: the BASE ref, the diff, and the cited file at the head commit (`headLinesOf`, to map a line across the diff). None is a head config, pin or generated text read as policy. */
export interface ManagedDemotionInputs {
  /** The cited file's lines at the base ref; `null` when it cannot be read there (absent, over the cap, no base named). */
  baseLinesOf: (file: string) => readonly string[] | null;
  /** The same file at the head commit. */
  headLinesOf: (file: string) => readonly string[] | null;
  /** `git diff -U0 --no-renames --no-ext-diff <merge-base> <head> -- <file>`: `""` when unchanged, `null` when it could not be run. */
  diffOf: (file: string) => string | null;
  /** The `name` field of `package.json` at the base ref; `null` when unreadable. */
  repositoryNameAtBase: () => string | null;
}

/**
 * ADR-055 (CRC-N11): the one decider for "this finding is on rungate's generated
 * output, not the branch's". It demotes only when ALL of these hold, each read from
 * the base ref, the diff and the head text: the file's managed banner is present at the base; the
 * cited line sits in no hunk and maps to the same text at the base; the line is
 * inside a job `MANAGED_ALWAYS_EMITTED_JOBS` names for that file and no
 * `ci.workflowOverrides` marker is in it; no hunk lies in the banner preamble, in a
 * top-level key outside `jobs:` or in that job; and the repository is not rungate's
 * own. A file or line it cannot compare is `unmeasured` and keeps blocking.
 */
export function managedFileDemotion(inputs: ManagedDemotionInputs): ManagedDemotionGate {
  const no = (reason: string) => ({ demote: false, reason });
  const unmeasured = (reason: string) => ({ demote: false, unmeasured: true, reason });
  return (finding: unknown) => {
    const f = (typeof finding === "object" && finding !== null ? finding : {}) as Record<string, unknown>;
    const file = normaliseRepoPath(f.file);
    const line = findingCitedLine(f);
    if (file === null) return unmeasured("the finding names no file this reader can compare");
    // A file that holds no job rungate always emits is never demoted, so it is never compared: reading its base first
    // counted every finding on a new file, and every one in a merge-group run, as "managed-file reading UNMEASURED".
    if (!MANAGED_ALWAYS_EMITTED_JOBS.has(file)) return no(`${file} holds no job rungate always emits, so it is never read as rungate's`);
    // `normaliseRepoPath` lowercases, so a finding on `.GitHub/Workflows/CI.yml` would read the managed file it folds onto.
    // The file is read only in the spelling the finding gave: any other spelling keeps blocking.
    if (f.file !== file) return unmeasured(`the finding spells its file ${JSON.stringify(f.file)}, not exactly as ${file}, so it is not read as that file`);
    if (line === null) return unmeasured("the finding cites no line this reader can compare");
    const base = inputs.baseLinesOf(file);
    if (base === null) return unmeasured(`${file} cannot be read at the base ref (absent there, too large, or no base was named), so its banner was not read`);
    if (!base.some(l => l.startsWith(MANAGED_BANNER_PREFIX))) return no(`${file} carries no managed banner at the base ref`);
    const head = inputs.headLinesOf(file);
    if (head === null) return unmeasured(`${file} cannot be read at the head commit`);
    if (base.some(l => l.endsWith("\r")) || head.some(l => l.endsWith("\r"))) {
      return unmeasured(`${file} has CRLF line endings, so its lines cannot be mapped`);
    }
    const repo = inputs.repositoryNameAtBase();
    if (repo === null) return unmeasured("the repository's name could not be read from package.json at the base ref");
    if (repo === MANAGED_GENERATOR_REPOSITORY) return no(`this is ${MANAGED_GENERATOR_REPOSITORY}'s own repository, where the checkout is the generator`);
    const diff = inputs.diffOf(file);
    if (diff === null) return unmeasured(`the diff of ${file} between the merge base and the head could not be read`);
    const { hunks, opaque } = parseDiffHunks(diff);
    if (opaque) return unmeasured(`${file} has a binary, mode, rename or whole-file change, which line ranges cannot describe`);

    // The cited line is a head line. A hunk that touches it (or the gap beside an insertion
    // or deletion) makes it the branch's edit, and it blocks as it does today.
    if (hunks.some(h => overlaps([line, line], touchedRange(h.newStart, h.newCount)))) {
      return no(`line ${line} of ${file} is in a hunk of this pull request's diff`);
    }
    const offset = hunks.filter(h => touchedRange(h.newStart, h.newCount)[1] < line).reduce((n, h) => n + h.oldCount - h.newCount, 0);
    const baseLine = line + offset;
    const headText = head[line - 1];
    const baseText = base[baseLine - 1];
    if (headText === undefined || baseText === undefined || normaliseLineText(headText) !== normaliseLineText(baseText)) {
      return unmeasured(`line ${line} of ${file} does not map to the same text at the base ref (base line ${baseLine})`);
    }

    const shape = workflowShape(base);
    const job = shape.jobs.find(j => baseLine >= j.range[0] && baseLine <= j.range[1]);
    if (job === undefined) return no(`line ${line} of ${file} is not inside a job, so it may be the consumer's`);
    if (!(MANAGED_ALWAYS_EMITTED_JOBS.get(file) ?? []).includes(job.name)) {
      return no(`job ${job.name} of ${file} is not one rungate always emits, so it may be the consumer's`);
    }
    if (base.slice(job.range[0] - 1, job.range[1]).some(l => l.includes(WORKFLOW_OVERRIDE_COMMENT))) {
      return no(`job ${job.name} of ${file} carries a ci.workflowOverrides marker, so it is the consumer's`);
    }
    // The next job's header line is guarded too: deleting or editing it would merge that job's steps into this one.
    const nextHeader: [number, number][] = job.range[1] < base.length ? [[job.range[1] + 1, job.range[1] + 1]] : [];
    const guarded: [number, number][] = [...(shape.preamble === null ? [] : [shape.preamble]), ...shape.otherKeys, job.range, ...nextHeader];
    const hit = hunks.find(h => h.addsTopLevel === true || guarded.some(g => overlaps(g, touchedRangeAtBase(h.oldStart, h.oldCount))));
    if (hit !== undefined) {
      return no(`a hunk of this pull request (old line ${hit.oldStart}) lies in the banner preamble, a top-level key outside jobs:, or job ${job.name} of ${file}`);
    }
    return {
      demote: true,
      reason:
        `line ${line} of ${file} (base line ${baseLine}) is in job ${job.name}, which rungate always emits, and no hunk of ` +
        `the diff touches it, the banner preamble, a top-level key outside jobs:, or that job; the file carries the managed ` +
        `banner at the base ref, so a consumer cannot edit it`,
    };
  };
}

/**
 * `managedFileDemotion` over a checkout: the base and head from `baseRefLineReader`, the
 * diff from git against the merge base, the repository's name from `package.json` at the
 * base. A merge-group run names no base, so every read is `null` and nothing is demoted.
 */
export function managedDemotionFromCheckout(
  root: string,
  reader: ReturnType<typeof baseRefLineReader>,
): ManagedDemotionGate {
  const git = (...args: string[]): string | null => {
    const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf-8", maxBuffer: CITED_FILE_MAX_BYTES * 4 });
    return r.status === 0 && typeof r.stdout === "string" ? r.stdout : null;
  };
  return managedFileDemotion({
    baseLinesOf: reader.linesOf,
    headLinesOf: reader.headLinesOf,
    diffOf: (file: string): string | null => {
      const { base: mb, head } = reader.revisions;
      // The path reached `reader.linesOf` first and was validated there; a path that
      // could spell an option never gets here with a readable base text.
      // A two-dot diff of the very commit the base text was read at: its old-side numbers describe that text
      // whatever the commit is, and no merge base is needed (the ai-review checkout is depth 1, so none exists).
      // A base tip that moved only widens the hunks, which guards more lines.
      if (mb === null || head === null || file.startsWith("-") || file.includes("\0")) return null;
      return git("diff", "-U0", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", mb, head, "--", file);
    },
    repositoryNameAtBase: () => {
      const lines = reader.linesOf("package.json");
      if (lines === null) return null;
      try {
        const name = (JSON.parse(lines.join("\n")) as { name?: unknown }).name;
        return typeof name === "string" && name !== "" ? name : null;
      } catch {
        return null;
      }
    },
  });
}
