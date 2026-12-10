/**
 * ai-review-waiver.ts — when `ai-review-override` may waive a BLOCKED read (#4187).
 *
 * The label has always waived an UNREAD review (no payload, or the action did
 * not complete). It has never waived a finding, and
 * `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` records that as a property. Jason's
 * rule of 2026-12-09 ("yes on the waiver rule", rungate #4121) adds one narrow
 * route: a reviewer that moves the goalposts, a different blocking finding on
 * the same function round after round, may be waived by the repository owner
 * once every remaining finding has a successor issue.
 *
 * This module is the DECISION and nothing else. It does no I/O: the caller
 * (`scripts/ai-review-waiver.ts`) reads the ledger, the label events, the
 * comments and the issues, and hands them in. That is what lets every
 * condition be driven by a test, and what keeps a failed API read from
 * becoming a waiver: a reading the caller could not take is passed as `null`
 * and the decision refuses with UNMEASURED, never with a guess.
 *
 * The five conditions, in the order they are checked. The first that fails is
 * named, and nothing else is read after it:
 *
 *   a. the last 3 rounds each blocked on the SAME function (same file, the
 *      enclosing function of the finding's anchor), and on nothing else;
 *   b. no blocking finding repeats word for word across those rounds (the
 *      ledger identity `file+text+summary@v1`), and none is a security,
 *      secret or permission finding;
 *   c. a pull request comment carries the waiver marker and cites one open
 *      successor issue per finding still blocking in the last round;
 *   d. the `labeled` event that applied the label was made by an allow-listed
 *      account (the repository owner alone by default);
 *   e. at most 2 pull requests carry a marker comment in the last 24 hours,
 *      this one included.
 *
 * The waiver covers the ai-review check only. `test` and every other required
 * check are not read here. A waived pull request never auto-merges:
 * `verify-merge-ref` refuses to pin a labelled one (CRC-F6).
 */

import { AI_REVIEW_LEDGER_FINDING_TEXT, carryKey } from "./ai-review-rounds";
import type { ReviewFinding } from "./ai-review-rounds";
import { AI_REVIEW_OVERRIDE_LABEL, AI_REVIEW_SEVERITIES } from "./scaffold/ai-review-step";

/** The visible opening text that makes a pull request comment a waiver record (not an HTML comment: search may not index one; helm note, #4187). */
export const AI_REVIEW_WAIVER_MARKER = "ai-review waiver:";

/** Rounds the loop must span. */
export const AI_REVIEW_WAIVER_ROUNDS = 3;

/** Waivers the repository may carry inside the window. */
export const AI_REVIEW_WAIVER_DAILY_CAP = 2;

/** The window the cap is counted over. */
export const AI_REVIEW_WAIVER_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The name of the single exit constant of `scripts/ai-review-waiver.ts`'s refusal. */
export type WaiverCondition = "a" | "b" | "c" | "d" | "e" | "unmeasured";

export type WaiverDecision =
  | { waive: true; summary: string }
  | { waive: false; failed: WaiverCondition; reason: string };

/** One round as the decision reads it: the blocking findings and where they were read. */
export interface WaiverRound {
  /** The head the round reviewed; the blob is read at it. */
  sha: string;
  /**
   * The commit the reviewer actually read (the merge commit, the ledger's
   * `merge`): every cited line and blob is read at it, never at `sha`, which is
   * the head and differs once the branch is behind its base. `""` when unknown,
   * which reads as unmeasured.
   */
  readSha: string;
  /** Every finding of the round. Advisory ones are ignored here. */
  findings: ReviewFinding[];
}

export interface WaiverComment {
  body: string;
  createdAt: string;
  /** The pull request (or issue) number the comment sits on. */
  issueNumber: number;
}

export interface WaiverLabelEvent {
  event: string;
  label: string;
  actor: string;
  createdAt: string;
}

export interface WaiverInput {
  /** Oldest first; the last entry is the round being decided. */
  rounds: WaiverRound[];
  /** The file at a sha, or null when it cannot be read. */
  readBlob: (sha: string, file: string) => string | null;
  /** Every issue comment on THIS pull request, or null when they could not be listed. */
  prComments: WaiverComment[] | null;
  /** Every marker comment in the repository inside the window, or null when unreadable. */
  repoMarkerComments: WaiverComment[] | null;
  /** The pull request's label events, or null when unreadable. */
  labelEvents: WaiverLabelEvent[] | null;
  /** Logins allowed to apply the label. */
  allowList: readonly string[];
  /** `open`, `closed`, or `missing` for an issue number; `null` when the lookup failed. */
  issueState: (n: number) => "open" | "closed" | "missing" | null;
  pr: number;
  now: Date;
}

const BLOCKING = (f: ReviewFinding): boolean =>
  typeof f.severity === "string" && AI_REVIEW_SEVERITIES[f.severity] === true;

/**
 * A finding about security, a secret or a permission. Deliberately wide: a
 * false positive refuses a waiver, which is the cheap direction, and a miss
 * lets a known security bug past a read review.
 */
const SECURITY =
  /secur|secret|credential|token|password|passwd|api[ _-]?key|private[ _-]?key|(signing|ssh|deploy)[ _-]?key|\bleak|expos(e|ing|ure)|permission|privilege|authori[sz]|authenticat|\bauth\b|inject|vulnerab|\bxss\b|\bcsrf\b|\bssrf\b|traversal|exfiltrat|escalat|sanitiz|unsafe|\bcve-|\brce\b|code[ _-]?execution|command[ _-]?injection|arbitrary[ _-]?(code|command)|remote[ _-]?code|\bexec(ute)?\b.*(untrusted|user|branch)|redirect|symlink|outside the checkout|location header|spoof|impersonat|forg(e|ed|ery)|bypass|\bshell\b|eval\(/i;

/** Keywords a `name(...) {` line can start with that are not a function. */
const NOT_A_FUNCTION = new Set(["if", "for", "while", "switch", "catch", "else", "return", "with", "do", "try"]);

const FUNCTION_START: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z0-9_$]+)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*(?::[^=]+)?=>/,
  /^\s*(?:(?:public|private|protected|static|async|readonly)\s+)*([A-Za-z0-9_$]+)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/,
  /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z0-9_]+)/,
];

/**
 * True when a brace-delimited function opened on line index `from` has closed
 * before line index `to`: the cited line is then top-level code after it, and
 * must not be attributed to it. A header that opens no brace (an expression
 * arrow, a Python def) is never reported closed. Braces inside strings are
 * counted; the cost is a wrong `null`, which the decision treats as unmeasured.
 */
function closedBefore(lines: string[], from: number, to: number): boolean {
  let depth = 0;
  let opened = false;
  for (let j = from; j < to; j++) {
    for (const ch of lines[j]) {
      if (ch === "{") { depth++; opened = true; }
      else if (ch === "}") depth--;
    }
    if (opened && depth <= 0) return true;
  }
  return false;
}

/**
 * The name of the function the 1-indexed `line` sits in: the nearest line at
 * or above it that opens one. `null` when none does, which the decision
 * treats as unmeasured rather than as "the same function" — two unknowns are
 * not equal.
 */
export function enclosingFunction(source: string, line: number): string | null {
  const lines = source.split("\n");
  if (!Number.isInteger(line) || line < 1 || line > lines.length) return null;
  for (let i = line - 1; i >= 0; i--) {
    for (const re of FUNCTION_START) {
      const m = re.exec(lines[i]);
      if (m && !NOT_A_FUNCTION.has(m[1])) return closedBefore(lines, i, line - 1) ? null : m[1];
    }
  }
  return null;
}

/**
 * The ledger identity `file+text+summary@v1` of a finding. The ledger records
 * the cited line's text under `text`; a finding that carries none (the
 * payload of the round being decided) has it read from the blob at the
 * round's sha. Without it the key falls back to the line NUMBER, and a repeat
 * that moved lines between rounds would read as a new finding — the direction
 * that lets a known bug through.
 */
function keyOf(f: ReviewFinding, round: WaiverRound, readBlob: WaiverInput["readBlob"]): string | null {
  let text: unknown = f[AI_REVIEW_LEDGER_FINDING_TEXT];
  if (typeof text !== "string" || text === "") {
    const file = asText(f.file);
    const source = file ? readBlob(round.readSha, file) : null;
    if (source !== null && typeof f.line === "number") text = source.split("\n")[f.line - 1] ?? "";
  }
  return carryKey(f, text);
}

const refuse = (failed: WaiverCondition, reason: string): WaiverDecision => ({ waive: false, failed, reason });

const asText = (v: unknown): string => (typeof v === "string" ? v : "");

function marker(c: WaiverComment): boolean {
  return c.body.trimStart().startsWith(AI_REVIEW_WAIVER_MARKER);
}

/** The issue numbers a marker comment cites as `successor: #N` / `successor #N`, in order, deduplicated. */
export function citedSuccessors(body: string): number[] {
  const out: number[] = [];
  for (const m of body.matchAll(/successor\s*:?\s*#(\d+)/gi)) {
    const n = Number(m[1]);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

export function decideWaiver(input: WaiverInput): WaiverDecision {
  const last = input.rounds.slice(-AI_REVIEW_WAIVER_ROUNDS);
  if (last.length < AI_REVIEW_WAIVER_ROUNDS) {
    return refuse("a", `only ${last.length} round(s) are recorded; the waiver needs the last ${AI_REVIEW_WAIVER_ROUNDS} to have blocked on one function`);
  }

  // a. one function, every round.
  const functions = new Set<string>();
  for (const [i, round] of last.entries()) {
    const blocking = round.findings.filter(BLOCKING);
    if (blocking.length === 0) {
      return refuse("a", `round ${i + 1} of the last ${AI_REVIEW_WAIVER_ROUNDS} has no blocking finding, so it is not a loop on one function`);
    }
    for (const f of blocking) {
      const file = asText(f.file);
      const line = typeof f.line === "number" ? f.line : NaN;
      const source = file ? input.readBlob(round.readSha, file) : null;
      const fn = source === null ? null : enclosingFunction(source, line);
      if (fn === null) {
        return refuse("a", `UNMEASURED: the function enclosing ${file || "a finding with no file"}:${f.line ?? "?"} at ${round.readSha.slice(0, 8) || "an unrecorded commit"} could not be read, so whether the rounds share one function is not known`);
      }
      functions.add(`${file}::${fn}`);
    }
  }
  if (functions.size !== 1) {
    return refuse("a", `the last ${AI_REVIEW_WAIVER_ROUNDS} rounds blocked on ${functions.size} functions (${[...functions].sort().join(", ")}), not one`);
  }

  // b. no verbatim repeat, nothing about security.
  const seen = new Map<string, number>();
  for (const [i, round] of last.entries()) {
    const roundKeys = new Set<string>();
    for (const f of round.findings.filter(BLOCKING)) {
      const key = keyOf(f, round, input.readBlob);
      if (key === null) {
        return refuse("b", `UNMEASURED: a blocking finding in round ${i + 1} has no file and no summary, so whether it repeats cannot be shown`);
      }
      if (SECURITY.test(`${asText(f.summary)} ${asText(f.failure_scenario)}`)) {
        return refuse("b", `a blocking finding in round ${i + 1} reads as a security, secret or permission finding ("${asText(f.summary).slice(0, 80)}"); the waiver never covers one`);
      }
      const earlier = seen.get(key);
      if (earlier !== undefined && earlier !== i) {
        return refuse("b", `the finding "${asText(f.summary).slice(0, 80)}" is repeated word for word from round ${earlier + 1} in round ${i + 1}; a repeat is a known bug, not a moved goalpost`);
      }
      roundKeys.add(key);
    }
    for (const k of roundKeys) seen.set(k, i);
  }

  // c. one open successor per finding still blocking in the last round.
  if (input.prComments === null) {
    return refuse("c", "UNMEASURED: the pull request's comments could not be listed, so no waiver marker was read");
  }
  const lastRound = last[last.length - 1];
  const owed = new Set(lastRound.findings.filter(BLOCKING).map(f => keyOf(f, lastRound, input.readBlob)));
  const markers = input.prComments.filter(marker);
  if (markers.length === 0) {
    return refuse("c", `no comment on #${input.pr} carries the waiver marker ${AI_REVIEW_WAIVER_MARKER}`);
  }
  const cited = citedSuccessors(markers[markers.length - 1].body);
  if (cited.length < owed.size) {
    return refuse("c", `${owed.size} finding(s) still block in the last round and the latest waiver comment cites ${cited.length} successor issue(s); one open issue per finding is required, written \`successor #N\``);
  }
  for (const n of cited) {
    const state = input.issueState(n);
    if (state === null) return refuse("c", `UNMEASURED: issue #${n}, cited as a successor, could not be looked up`);
    if (state !== "open") return refuse("c", `successor #${n} is ${state === "missing" ? "not an issue in this repository" : "closed"}; a successor must exist and be open`);
  }

  // d. the label was applied by an allow-listed account.
  if (input.labelEvents === null) {
    return refuse("d", "UNMEASURED: the pull request's label events could not be listed, so who applied the label is not known");
  }
  const applied = input.labelEvents.filter(e => e.event === "labeled" && e.label === AI_REVIEW_OVERRIDE_LABEL);
  if (applied.length === 0) {
    return refuse("d", `no \`labeled\` event for ${AI_REVIEW_OVERRIDE_LABEL} is on the pull request, so who applied it is not known`);
  }
  const by = applied[applied.length - 1].actor;
  if (!input.allowList.includes(by)) {
    return refuse("d", `the label was applied by ${by || "an unknown account"}, which is not on the allow-list (${input.allowList.join(", ") || "empty"})`);
  }

  // e. at most the daily cap, counted from marker comments, this pull request included.
  if (input.repoMarkerComments === null) {
    return refuse("e", "UNMEASURED: the repository's comments could not be listed, so the waivers of the last 24 hours were not counted");
  }
  const since = input.now.getTime() - AI_REVIEW_WAIVER_WINDOW_MS;
  const prs = new Set<number>([input.pr]);
  for (const c of input.repoMarkerComments) {
    if (marker(c) && Date.parse(c.createdAt) >= since) prs.add(c.issueNumber);
  }
  if (prs.size > AI_REVIEW_WAIVER_DAILY_CAP) {
    return refuse("e", `${prs.size} pull requests (${[...prs].sort((x, y) => x - y).map(n => `#${n}`).join(", ")}) carry a waiver marker in the last 24 hours; the cap is ${AI_REVIEW_WAIVER_DAILY_CAP}`);
  }

  return {
    waive: true,
    summary: `waived on a ${AI_REVIEW_WAIVER_ROUNDS}-round loop on ${[...functions][0]}, label by ${by}, successors ${cited.map(n => `#${n}`).join(", ")}, ${prs.size} of ${AI_REVIEW_WAIVER_DAILY_CAP} waivers today`,
  };
}
