/**
 * ai-review-waiver.ts — when `ai-review-override` may waive a BLOCKED read (#4187, #4316).
 *
 * The label has always waived an UNREAD review (no payload, or the action did
 * not complete). It has never waived a finding on its own, and
 * `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` records that as a property. Jason's
 * rule of 2026-12-09 ("yes on the waiver rule", rungate #4121) adds one narrow
 * route: a reviewer that moves the goalposts, a different blocking finding on
 * the same function round after round, may be waived by the repository owner
 * once every remaining finding has its own successor issue.
 *
 * This module is the DECISION and nothing else. It does no I/O: the caller
 * (`scripts/ai-review-waiver.ts`) reads the ledger, the label events, the
 * comments and the issues, and hands them in. A reading the caller could not
 * take is passed as `null` and the decision refuses with UNMEASURED, never
 * with a guess.
 *
 * Rebuilt in one design (#4316) after rounds 4 and 5 of PR #4190 each found a
 * defect in the first version's text matching. Everything is decided on a
 * parsed fact, and every fact that cannot be parsed refuses:
 *
 *   1. the function span: a cited line is in a function only when a scanner
 *      that tracks brackets, strings, comments and templates finds it between
 *      that function's header and its closing brace (or the end of its
 *      expression body). Top-level code is in none, and a source the scanner
 *      cannot balance is UNMEASURED (`functionAt`);
 *   2. a successor key per finding: the waiver comment writes
 *      `successor #N: file:line`, one per finding still blocking, and the
 *      cited issue must be open, be an issue, quote that `file:line` itself,
 *      and be a different issue from every other finding's (`matchSuccessors`);
 *   3. an allow-list of finding kinds (`AI_REVIEW_WAIVABLE_KINDS`), read from
 *      the finding's own `defectClass`. A finding of any other kind, or of
 *      none, refuses. There is no list of words to avoid;
 *   4. the repeat key is the file plus the normalised text of the cited line,
 *      read at the commit the reviewer read. A reworded summary or a moved
 *      line is the same finding; a blob that cannot be read, or a cited line
 *      that is blank or absent, is UNMEASURED. The line NUMBER is never a key.
 *
 * The five conditions, in the order they are checked; the first that fails is
 * named and nothing after it is read:
 *
 *   a. the last 3 rounds each blocked on the SAME function (same file, same
 *      enclosing named function), and on nothing else;
 *   b. every blocking finding is of a waivable kind, and none repeats from an
 *      earlier round;
 *   c. a pull request comment carries the waiver marker and cites one open
 *      successor issue per finding still blocking in the last round;
 *   d. the `labeled` event that applied the label was made by an allow-listed
 *      account (the repository owner alone by default);
 *   e. at most 2 pull requests carry a marker comment in the last 24 hours,
 *      this one included.
 *
 * The ruling route (CRC-N9, ADR-052) widens condition b for one shape. With
 * `WaiverInput.ruling` supplied, a blocking finding raised on all 3 rounds
 * (same repeat key) is no longer refused when its enclosing function reads the
 * same at the first of the 3 rounds' commits as at the last, and the waiver
 * comment links (`ruling: <comment url>`) a comment on the pull request's own
 * issue that holds the line `ruling: out of scope` and names each repeated
 * finding's successor as `#N`. A critical finding anywhere in the loop, a
 * repeat on fewer than 3 rounds, a function that changed, a kind off the list,
 * a third waiver in 24 hours: each refuses as before. The ruling's author is
 * not checked: the Decisions agent posts as the same account as the shepherd
 * (ADR-052 Decision 4), so the link stands in for an allow-list.
 *
 * The merge-base reading (ADR-052 Amendment A1) widens the same repeat for a function the diff
 * DOES edit. With `WaiverInput.mergeBase` supplied, a repeat that the function reading refused is
 * let through when every blocking finding of the last round is main's code: its cited line lies
 * outside every hunk of the merge-base..head `git diff -U0`, maps to a merge-base line shifted by
 * the hunks above it, and reads the same there and at the head (`mainsCode`). One finding that is
 * not main's code, or a line the diff cannot map (binary, mode change, added, deleted or renamed
 * file, CRLF, an unreadable blob), keeps the refusal. The ruling, successor and cap limits hold.
 *
 * The waiver covers the ai-review check only. `test` and every other required
 * check are not read here. A waived pull request never auto-merges:
 * `verify-merge-ref` refuses to pin a labelled one (CRC-F6).
 */

import { normaliseLineText } from "./ai-review-rounds";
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

/**
 * The kinds of finding a waiver may cover: the `defectClass` slugs the
 * reviewer wrote on three or more pull requests (`.claude/rules/review-repeats.md`),
 * all of them about what a document, a comment, a test or a claim says rather
 * than what the code does at run time. One list, and anything not on it
 * refuses, including a finding that names no class: the old keyword list
 * missed wordings (signature, tamper, checksum), and a list of what to avoid
 * can only ever be one wording behind. Widening this list is Jason's call.
 */
export const AI_REVIEW_WAIVABLE_KINDS: readonly string[] = [
  "approach",
  "approach-assessment",
  "doc-contradicts-code",
  "stale-doc-claim",
  "stale-comment",
  "unfalsifiable-test",
  "test-cannot-fail",
  "claim-scope-gap",
  "claim-code-gap",
];

/** The source files whose functions `functionAt` can read; any extension that is neither this nor a data file is UNMEASURED. */
const SCANNABLE = /\.(?:ts|mts|cts|js|mjs|cjs)$/;

/** The data files condition a leaves out of the one-function question: JSON, YAML and Markdown, and nothing else (a shell, Python or TSX file is not one). */
const DATA_FILE = /\.(?:json|ya?ml|md|markdown)$/;

/** Whether `file` is a data file: it has no function to name, and a finding on it adds none to the set. */
export const isDataFile = (file: string): boolean => DATA_FILE.test(file);

/** The name of the single exit constant of `scripts/ai-review-waiver.ts`'s refusal. */
export type WaiverCondition = "a" | "b" | "c" | "d" | "e" | "unmeasured";

export type WaiverDecision =
  | { waive: true; summary: string }
  | { waive: false; failed: WaiverCondition; reason: string };

/** One round as the decision reads it: the findings and where they were read. */
export interface WaiverRound {
  /** The head the round reviewed. Never read from: it differs from the tree the reviewer saw once the branch is behind its base. */
  sha: string;
  /**
   * The commit the reviewer actually read (the merge commit, the ledger's
   * `merge`): every cited line and blob is read at it. `""` when unknown,
   * which reads as UNMEASURED.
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

/** An issue a waiver comment cites: `open` or `closed`, with its body so it can be read for the finding it carries. */
export interface WaiverIssue {
  state: "open" | "closed";
  body: string;
}

/** A Decisions ruling comment: the issue it sits on and its text. */
export interface WaiverRuling {
  issueNumber: number;
  body: string;
}

/** The pull request's merge base and head, and the one file's diff between them. */
export interface MergeBaseReading {
  /** The merge base of the pull request and main. */
  base: string;
  /** The pull request's head. */
  head: string;
  /** `git diff -U0 --no-renames --no-ext-diff <base> <head> -- <file>`, or null when it cannot be run. */
  diff: (file: string) => string | null;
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
  /** The issue `n` (not a pull request), `"missing"` when there is none, `null` when the lookup failed. */
  issue: (n: number) => WaiverIssue | "missing" | null;
  /**
   * The issue numbers this pull request closes (`Fixes #N` in its body or
   * title), or null when the pull request could not be read. A closing issue
   * is the PR's own work, never a successor to it.
   */
  closing: number[] | null;
  /**
   * The ruling route (CRC-N9, ADR-052). Absent = the route is off, and a repeated
   * finding refuses as it always did. Present, it reads the comment a waiver
   * comment links: the comment, `"missing"` when it is not a comment of this
   * repository (another repository's included), or `null` when the lookup failed.
   */
  ruling?: (link: CitedRuling) => WaiverRuling | "missing" | null;
  /**
   * The merge-base reading (CRC-N9, ADR-052 Amendment A1). Absent = off, and a repeat on a
   * function the diff edits refuses as Decision 1 says. Present, such a repeat is let through
   * only when every blocking finding of the last round is main's code on it.
   */
  mergeBase?: MergeBaseReading;
  pr: number;
  now: Date;
}

// ── 1. the function span ────────────────────────────────────────────────────

type Tok = { t: string; kind: "id" | "p" | "lit"; line: number };

const CONTROL = new Set(["if", "for", "while", "switch", "catch", "with"]);
const REGEX_AFTER_WORD = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "yield", "await"]);
/** A word that can only start a statement: seeing one at an expression arrow's own depth ends the arrow (no semicolon). */
const STATEMENT_START = new Set(["const", "let", "var", "export", "import", "class", "interface", "enum", "if", "for", "while", "switch", "try", "throw", "return"]);
/**
 * Words that join two expressions: a line ending in or starting with one does not end the
 * statement. Prefix words (`new`, `await`, `void`, `typeof`, `delete`, `yield`) are not here:
 * they cannot continue the line above, and `void` ends a line in `() => void`.
 */
const OPERATOR_WORDS = new Set(["in", "of", "instanceof", "as", "satisfies"]);
/** Prefix words that need an operand: a line ending in one always runs on into the next line. */
const NEEDS_OPERAND = new Set(["new", "await", "typeof", "delete"]);
/** Punctuation that, opening a line, continues the expression above it. */
const LINE_CONTINUERS = new Set([".", "?", ":", "+", "-", "*", "/", "%", "&", "|", "^", "<", ">", "=", ",", "=>"]);
const ID_START =/[A-Za-z_$#\u0080-￿]/;
const ID_PART = /[A-Za-z0-9_$\u0080-￿]/;

class Unbalanced extends Error {}

/** True when a `/` straight after `prev` opens a regex literal rather than dividing: the one rule the top level and a template substitution share. */
function regexAllowedAfter(prev: { t: string; kind: string } | undefined): boolean {
  return prev === undefined || (prev.kind === "p" && ![")", "]", "}"].includes(prev.t)) || (prev.kind === "id" && REGEX_AFTER_WORD.has(prev.t));
}

/** Tokenise a script: strings, templates, comments and regex literals are skipped whole, so a brace inside one is never counted. */
function tokenise(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  let line = 1;
  const n = src.length;

  /** The index just past the regex literal opening at `at`, or -1 when the line holds no closing `/`. */
  const regexEnd = (at: number): number => {
    let j = at + 1;
    let inClass = false;
    while (j < n && src[j] !== "\n" && (inClass || src[j] !== "/")) {
      if (src[j] === "\\") j++;
      else if (src[j] === "[") inClass = true;
      else if (src[j] === "]") inClass = false;
      j++;
    }
    return j < n && src[j] === "/" ? j + 1 : -1;
  };

  const skipQuoted = (quote: string): void => {
    i++;
    while (i < n && src[i] !== quote) {
      if (src[i] === "\\") i++;
      if (src[i] === "\n") line++;
      i++;
    }
    if (i >= n) throw new Unbalanced("unterminated string");
    i++;
  };
  const skipTemplate = (): void => {
    i++;
    while (i < n) {
      const c = src[i];
      if (c === "\\") { if (src[i + 1] === "\n") line++; i += 2; continue; }
      if (c === "\n") line++;
      if (c === "`") { i++; return; }
      if (c === "$" && src[i + 1] === "{") {
        i += 2;
        let depth = 1;
        // The last significant token in the substitution, for the same regex-or-divide rule the top level uses.
        let sub: { t: string; kind: string } | undefined;
        while (i < n && depth > 0) {
          const d = src[i];
          if (d === "{") { depth++; sub = { t: d, kind: "p" }; }
          else if (d === "}") { depth--; sub = { t: d, kind: "p" }; }
          else if (d === "\n") line++;
          else if (d === " " || d === "\t" || d === "\r") { /* whitespace keeps the last token */ }
          else if (d === "'" || d === '"') { skipQuoted(d); sub = { t: "str", kind: "lit" }; continue; }
          else if (d === "`") { skipTemplate(); sub = { t: "tpl", kind: "lit" }; continue; }
          else if (d === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
          else if (d === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); if (e < 0) throw new Unbalanced("unterminated comment"); for (const ch of src.slice(i, e)) if (ch === "\n") line++; i = e + 2; continue; }
          else if (d === "/" && regexAllowedAfter(sub)) {
            const end = regexEnd(i);
            if (end >= 0) { i = end; sub = { t: "re", kind: "lit" }; continue; }
            sub = { t: d, kind: "p" };
          } else if (/[0-9]/.test(d)) {
            let j = i + 1;
            while (j < n && /[0-9A-Za-z_.]/.test(src[j])) j++;
            i = j;
            sub = { t: "num", kind: "lit" };
            continue;
          } else if (ID_START.test(d)) {
            let j = i + 1;
            while (j < n && ID_PART.test(src[j])) j++;
            sub = { t: src.slice(i, j), kind: "id" };
            i = j;
            continue;
          } else if ((d === "+" || d === "-") && src[i + 1] === d) {
            // a postfix `a++ / 2` ends an operand, so the `/` after it divides
            sub = { t: d + d, kind: "lit" };
            i += 2;
            continue;
          } else sub = { t: d, kind: "p" };
          i++;
        }
        if (depth > 0) throw new Unbalanced("unterminated template substitution");
        continue;
      }
      i++;
    }
    throw new Unbalanced("unterminated template");
  };

  while (i < n) {
    const c = src[i];
    if (c === "\n") { line++; i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      if (e < 0) throw new Unbalanced("unterminated comment");
      for (const ch of src.slice(i, e)) if (ch === "\n") line++;
      i = e + 2;
      continue;
    }
    if (i === 0 && c === "#" && src[1] === "!") { while (i < n && src[i] !== "\n") i++; continue; }
    const startLine = line;
    if (c === "'" || c === '"') { skipQuoted(c); toks.push({ t: "str", kind: "lit", line: startLine }); continue; }
    if (c === "`") { skipTemplate(); toks.push({ t: "tpl", kind: "lit", line: startLine }); continue; }
    if (c === "/") {
      if (regexAllowedAfter(toks[toks.length - 1])) {
        const end = regexEnd(i);
        if (end >= 0) { i = end; toks.push({ t: "re", kind: "lit", line: startLine }); continue; }
      }
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(src[j])) j++;
      i = j;
      toks.push({ t: "num", kind: "lit", line: startLine });
      continue;
    }
    if (ID_START.test(c)) {
      let j = i + 1;
      while (j < n && ID_PART.test(src[j])) j++;
      toks.push({ t: src.slice(i, j), kind: "id", line: startLine });
      i = j;
      continue;
    }
    if (c === "=" && src[i + 1] === ">") { toks.push({ t: "=>", kind: "p", line: startLine }); i += 2; continue; }
    toks.push({ t: c, kind: "p", line: startLine });
    i++;
  }
  return toks;
}

const OPEN: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSERS = new Set([")", "]", "}"]);

/** The index of the opener matching the closer at `at`, scanning back; -1 when none. */
function matchBack(toks: Tok[], at: number): number {
  let depth = 0;
  for (let k = at; k >= 0; k--) {
    const t = toks[k];
    if (t.kind !== "p") continue;
    if (CLOSERS.has(t.t)) depth++;
    else if (t.t in OPEN) { depth--; if (depth === 0) return k; }
  }
  return -1;
}

/** True when the `>` at `at` closes a `<` opened earlier in the same expression (a generic), not a comparison. */
function closesGeneric(toks: Tok[], at: number): boolean {
  let depth = 0;
  for (let k = at; k >= 0; k--) {
    const t = toks[k];
    if (t.kind !== "p") continue;
    if (t.t === ">") depth++;
    else if (t.t === "<") { depth--; if (depth === 0) return true; }
    else if (t.t === ";" || t.t === "{" || t.t === "}" || t.t === "=>") return false;
  }
  return false;
}

/** Tokens a return-type annotation may end in; a `:` straight before `{` is a label or a ternary, never one. */
function endsAType(t: Tok): boolean {
  return t.kind === "id" || t.kind === "lit" || t.t === ">" || t.t === "]" || t.t === "}";
}

/** True when a `?` at the same depth precedes `at` in its statement; a statement starts at a depth-0 `;`, `{` or `}`, never at a newline. */
function ternaryBefore(toks: Tok[], at: number): boolean {
  for (let k = at - 1; k >= 0; k--) {
    const t = toks[k];
    if (t.kind !== "p") continue;
    if (t.t === ";" || t.t === "}" || t.t === "{" || t.t === "(" || t.t === "[") return false;
    if (t.t === ")" || t.t === "]") { k = matchBack(toks, k); if (k < 0) return true; continue; }
    if (t.t === "?") return true;
  }
  return false;
}

/**
 * The index of the `)` closing a function's parameter list that the token at
 * `from` ends, allowing a `: ReturnType` between them; -1 when `from` is not
 * the end of a function header.
 */
function paramClose(toks: Tok[], from: number): number {
  if (from < 0) return -1;
  if (toks[from].t === ")") return from;
  if (!endsAType(toks[from])) return -1;
  let angle = 0;
  let sq = 0;
  for (let k = from; k >= 0; k--) {
    const t = toks[k];
    if (t.kind !== "p") continue;
    // A `}` here closes an object type in the return annotation: step over the whole `{ ... }`.
    // Only when its `{` sits where a type may start (after `:`, `|`, `&`, `<` or `,`): a body's `{`
    // follows `)` or a type word, so the previous function's body is never walked into.
    if (t.t === "}") {
      const open = matchBack(toks, k);
      if (open < 1 || ![":", "|", "&", "<", ","].includes(toks[open - 1].t)) return -1;
      // A `?` earlier in the statement makes this `{ ... }` maybe a ternary arm: refuse rather than guess.
      if (ternaryBefore(toks, open)) return -1;
      k = open;
      continue;
    }
    if (t.t === ">") angle++;
    else if (t.t === "<") angle--;
    else if (t.t === "]") sq++;
    else if (t.t === "[") sq--;
    else if (angle === 0 && sq === 0 && t.t === ")") return toks[k + 1]?.t === ":" ? k : -1;
    else if (angle === 0 && sq === 0 && [";", "{", "=", "=>", ",", "(", "?"].includes(t.t)) return -1;
  }
  return -1;
}

/** The name a header assigned to a variable or property carries: `const NAME =`, `NAME =`, `NAME:`; null when it is anonymous. */
function nameFromAssignment(toks: Tok[], hdrStart: number): string | null {
  let k = hdrStart - 1;
  if (k >= 0 && toks[k].t === "async") k--;
  if (k < 1) return null;
  if (toks[k].t === ":" && toks[k - 1].kind === "id") {
    // `flag ? noop : (e) => {}` names the branch of a ternary, not a property: it is anonymous.
    for (let m = k - 2; m >= 0; m--) {
      const t = toks[m];
      if (t.kind !== "p") continue;
      if (CLOSERS.has(t.t)) { m = matchBack(toks, m); if (m < 0) return null; continue; }
      if (t.t === "?") return null;
      if ([";", "{", ",", "(", "["].includes(t.t)) break;
    }
    return toks[k - 1].t;
  }
  if (toks[k].t !== "=") return null;
  for (let m = k - 1; m >= 0; m--) {
    const t = toks[m];
    if (t.t === "const" || t.t === "let" || t.t === "var") return toks[m + 1]?.kind === "id" ? toks[m + 1].t : null;
    if (t.kind === "p" && [";", "{", "}", "(", ")", ","].includes(t.t)) break;
  }
  return toks[k - 1].kind === "id" ? toks[k - 1].t : null;
}

export interface FunctionSpan {
  /** `null` for an anonymous function. */
  name: string | null;
  /** 1-indexed, inclusive: the header's first token to the closing brace (or the last token of an expression body). */
  start: number;
  end: number;
}

/** The spans of every function in a script; throws `Unbalanced` when the brackets do not balance. */
export function functionSpans(src: string): FunctionSpan[] {
  const toks = tokenise(src);
  const spans: FunctionSpan[] = [];
  const stack: { ch: string; fn?: { name: string | null; start: number } }[] = [];
  const pending: { name: string | null; start: number; depth: number }[] = [];

  /** The header a `{` or an `=>` closes: its name and its first line; null when the `{` opens a block, a class body or an object. */
  const header = (idx: number): { name: string | null; start: number; hdrStart: number } | null => {
    const prev = idx - 1;
    if (prev < 0) return null;
    if (toks[prev].t === "=>") {
      const close = paramClose(toks, prev - 1);
      const hdrStart = close >= 0 ? matchBack(toks, close) : toks[prev - 1]?.kind === "id" ? prev - 1 : -1;
      if (hdrStart < 0) return null;
      return { name: nameFromAssignment(toks, hdrStart), start: toks[hdrStart].line, hdrStart };
    }
    const close = paramClose(toks, prev);
    if (close < 0) return null;
    const open = matchBack(toks, close);
    if (open < 1) return null;
    let q = open - 1;
    if (toks[q].t === ">") {
      let depth = 0;
      for (; q >= 0; q--) {
        if (toks[q].t === ">") depth++;
        else if (toks[q].t === "<") { depth--; if (depth === 0) break; }
      }
      q--;
      if (q < 0) return null;
    }
    // `class A extends mixin(B) {`: the `)` closes a call in the heritage clause, and the `{` opens a class body.
    // Only when the scan reaches the `class` keyword: a conditional type's `extends` on an earlier
    // semicolon-free line is not a heritage clause, since no `class` sits before it without a brace.
    // The callee itself may be named `type`, `declare` or `export`, so no word stops the scan.
    let sawExtends = false;
    for (let k = q; k >= 0; k--) {
      const t = toks[k];
      if (t.kind === "p" && [";", "{", "}"].includes(t.t)) break;
      if (t.kind !== "id") continue;
      if (t.t === "extends") sawExtends = true;
      if (t.t === "class") {
        if (sawExtends) return null;
        break;
      }
    }
    const nameTok = toks[q];
    if (nameTok.kind === "id") {
      if (CONTROL.has(nameTok.t)) return null;
      if (nameTok.t === "await" && toks[q - 1]?.t === "for") return null;
      if (nameTok.t === "function") return { name: nameFromAssignment(toks, q), start: nameTok.line, hdrStart: q };
      return { name: nameTok.t, start: nameTok.line, hdrStart: q };
    }
    if (nameTok.t === "*" && toks[q - 1]?.t === "function") return { name: nameFromAssignment(toks, q - 1), start: toks[q - 1].line, hdrStart: q - 1 };
    return null;
  };

  const endPending = (downTo: number, endLine: number): void => {
    while (pending.length > 0 && pending[pending.length - 1].depth > downTo) {
      const p = pending.pop() as (typeof pending)[number];
      spans.push({ name: p.name, start: p.start, end: Math.max(p.start, endLine) });
    }
  };

  for (let idx = 0; idx < toks.length; idx++) {
    const t = toks[idx];
    const last = idx > 0 ? toks[idx - 1].line : t.line;
    if (t.kind === "id" && STATEMENT_START.has(t.t)) endPending(stack.length - 1, last);
    // An expression arrow with no `;` ends where automatic semicolon insertion ends it: at a
    // line break, unless the line before ends mid-expression or this one continues it.
    // A line that opens with `(`, `[` or a template could be either, so it is not guessed.
    if (idx > 0 && t.line > toks[idx - 1].line && pending.length > 0 && pending[pending.length - 1].depth === stack.length && !CLOSERS.has(t.t)) {
      const prev = toks[idx - 1];
      // A line ending in `>` closes a generic (`Promise<void>`) when a `<` opened it on this arrow's own
      // line run; otherwise it is a comparison and the expression runs on.
      const midExpression = (prev.kind === "p" && !CLOSERS.has(prev.t) && (prev.t !== ">" || !closesGeneric(toks, idx - 1))) || (prev.kind === "id" && (OPERATOR_WORDS.has(prev.t) || NEEDS_OPERAND.has(prev.t)));
      const continues = (t.kind === "p" && LINE_CONTINUERS.has(t.t)) || (t.kind === "id" && OPERATOR_WORDS.has(t.t));
      // `++y` and `--y` on a new line start a statement, `+ y` continues one: two signs in a row are not guessed.
      const next = toks[idx + 1];
      if (continues && t.kind === "p" && (t.t === "+" || t.t === "-") && next !== undefined && next.t === t.t && next.line === t.line) {
        throw new Unbalanced(`line ${t.line} opens with ${t.t}${t.t} after an arrow body, which may start a statement or continue it`);
      }
      if (!midExpression && !continues) {
        if (t.t === "(" || t.t === "[" || t.t === "tpl") throw new Unbalanced(`line ${t.line} opens with ${t.t} after an arrow body, which may continue it`);
        endPending(stack.length - 1, last);
      }
    }
    if (t.kind !== "p") continue;
    if (t.t === ";" || t.t === ",") {
      // An expression arrow ends at a `;` or `,` on its own depth.
      while (pending.length > 0 && pending[pending.length - 1].depth === stack.length) endPending(stack.length - 1, last);
    } else if (t.t === "=>") {
      if (toks[idx + 1]?.t !== "{") {
        const h = header(idx + 1);
        if (h === null) throw new Unbalanced(`an arrow at line ${t.line} has no readable parameter list`);
        pending.push({ name: h.name, start: h.start, depth: stack.length });
      }
    } else if (t.t in OPEN) {
      if (t.t === "{") {
        const h = header(idx);
        stack.push(h === null ? { ch: "{" } : { ch: "{", fn: { name: h.name, start: h.start } });
      } else stack.push({ ch: t.t });
    } else if (CLOSERS.has(t.t)) {
      const top = stack.pop();
      if (top === undefined || OPEN[top.ch] !== t.t) throw new Unbalanced(`unbalanced ${t.t} at line ${t.line}`);
      endPending(stack.length, last);
      if (top.fn) spans.push({ name: top.fn.name, start: top.fn.start, end: t.line });
    }
  }
  if (stack.length > 0) throw new Unbalanced("a bracket is never closed");
  endPending(-1, toks.length > 0 ? toks[toks.length - 1].line : 1);
  return spans;
}

export type FunctionReading =
  | { status: "in"; id: string; name: string; start: number; end: number }
  | { status: "outside" }
  | { status: "unmeasured"; why: string };

/**
 * The named function the 1-indexed `line` of `source` sits in, by its span:
 * the innermost NAMED function whose header-to-end range holds the line.
 * `id` is the name; a file holding two functions of one name is `unmeasured`
 * (an ordinal moves when one is deleted). `outside` is a determinate answer
 * (top-level code, or only an anonymous callback); `unmeasured` means the
 * scanner could not read the file and nothing is known.
 */
export function functionAt(file: string, source: string, line: number): FunctionReading {
  if (!SCANNABLE.test(file)) return { status: "unmeasured", why: `${file || "a finding with no file"} is not a script the span scanner reads` };
  if (!Number.isInteger(line) || line < 1 || line > source.split("\n").length) return { status: "unmeasured", why: `line ${line} is not inside ${file}` };
  let spans: FunctionSpan[];
  try {
    spans = functionSpans(source);
  } catch (e) {
    if (!(e instanceof Unbalanced)) throw e;
    return { status: "unmeasured", why: `${file} could not be balanced: ${e.message}` };
  }
  const named = spans.filter(s => s.name !== null).sort((x, y) => x.start - y.start || y.end - x.end);
  const holding = named.filter(s => s.start <= line && line <= s.end).sort((x, y) => (x.end - x.start) - (y.end - y.start));
  if (holding.length === 0) return { status: "outside" };
  const s = holding[0];
  // Two functions of one name cannot be told apart across commits (an ordinal moves when one is
  // deleted), so a file holding two is not read: UNMEASURED, never a guess.
  if (named.filter(o => o.name === s.name).length > 1) {
    return { status: "unmeasured", why: `${file} holds more than one function named ${s.name}, so which one a line sits in is not stable across commits` };
  }
  return { status: "in", id: s.name as string, name: s.name as string, start: s.start, end: s.end };
}

// ── 2. a successor key per finding ──────────────────────────────────────────

/** One `successor #N: file:line` line of a waiver comment. */
export interface CitedSuccessor {
  issue: number;
  file: string;
  line: number;
}

/**
 * The successors a waiver comment cites, one per line written
 * `successor #N: path/to/file.ts:LINE` (a bullet and backticks around the
 * place are allowed). A line that names an issue but no `file:line` is not an
 * entry: a count of issue numbers cannot say which finding each one carries.
 */
export function citedSuccessors(body: string): CitedSuccessor[] {
  const out: CitedSuccessor[] = [];
  for (const raw of body.split("\n")) {
    const m = /^\s*(?:[-*]\s+)?successor\s+#(\d+)\s*:\s*`?([^\s`:]+):(\d+)`?\s*$/i.exec(raw);
    if (m) out.push({ issue: Number(m[1]), file: m[2], line: Number(m[3]) });
  }
  return out;
}

/** A Decisions ruling a waiver comment links, written `ruling: https://github.com/<owner>/<repo>/issues/<N>#issuecomment-<ID>`. */
export interface CitedRuling {
  repo: string;
  issue: number;
  commentId: number;
  url: string;
}

/**
 * The ruling a waiver comment links: its last `ruling: <comment url>` line (a
 * bullet and backticks are allowed), or null when none is a comment URL. Only
 * a comment link counts: a bare issue URL names no ruling.
 */
export function citedRuling(body: string): CitedRuling | null {
  let out: CitedRuling | null = null;
  for (const raw of body.split("\n")) {
    const m = /^\s*(?:[-*]\s+)?ruling\s*:\s*`?(https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)#issuecomment-(\d+))`?\s*$/i.exec(raw);
    if (m) out = { repo: m[2], issue: Number(m[3]), commentId: Number(m[4]), url: m[1] };
  }
  return out;
}

/**
 * What a ruling comment says about scope: one line `ruling: out of scope` or
 * `ruling: in scope`. A comment with neither, or with both, is null: an
 * ambiguous ruling rules nothing.
 */
export function rulingCall(body: string): "out-of-scope" | "in-scope" | null {
  const calls = new Set<string>();
  for (const raw of body.split("\n")) {
    const m = /^(?:[-*]\s+)?ruling\s*:\s*(out of scope|in scope)\.?$/i.exec(raw.trim());
    if (m) calls.add(m[1].toLowerCase());
  }
  if (calls.size !== 1) return null;
  return calls.has("out of scope") ? "out-of-scope" : "in-scope";
}

/**
 * The issues of `repo` that a pull request's title and body close: every
 * number in a run after a closing keyword (`Fixes #1, #2 and #3`), in the bare
 * `#N`, `owner/name#N` and issue-URL spellings. An issue of another
 * repository is not read.
 */
export function closingIssues(repo: string, ...texts: string[]): number[] {
  const out = new Set<number>();
  const ref = String.raw`(?:https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)|([\w.-]+\/[\w.-]+)?#(\d+))`;
  const run = new RegExp(String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s*((?:${ref})(?:\s*(?:,|and|&)\s*(?:${ref}))*)`, "gi");
  const one = new RegExp(ref, "g");
  for (const text of texts) {
    for (const m of text.matchAll(run)) {
      for (const r of m[1].matchAll(one)) {
        const where = r[1] ?? r[3];
        if (where !== undefined && where.toLowerCase() !== repo.toLowerCase()) continue;
        out.add(Number(r[2] ?? r[4]));
      }
    }
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * True when `body` quotes exactly `file:line`: a single line number, not a
 * range (`lib/x.ts:1-400` would quote every line of a file) and not a longer
 * number that merely starts with these digits. The file may not run on at the
 * front (`lib/a.ts` is not `xlib/a.ts`).
 */
export function quotesExactLine(body: string, file: string, line: number): boolean {
  const needle = `${file}:`;
  for (let at = body.indexOf(needle); at !== -1; at = body.indexOf(needle, at + 1)) {
    const before = at === 0 ? "" : body.charAt(at - 1);
    if (/[A-Za-z0-9_.\/-]/.test(before)) continue;
    const m = /^(\d+)(?![\d\-‐-―−…]|\.\.)/.exec(body.slice(at + needle.length));
    if (m !== null && Number(m[1]) === line) return true;
  }
  return false;
}

/**
 * Pair every blocking finding with its own successor: an entry at that
 * finding's `file:line`, whose issue is open, is not another finding's, is not
 * an issue this pull request closes, and quotes that exact `file:line` in its
 * own body. Returns the issue numbers in finding order, or the refusal.
 */
function matchSuccessors(
  findings: ReviewFinding[],
  cited: CitedSuccessor[],
  lookup: WaiverInput["issue"],
  closing: number[],
): { ok: true; issues: number[] } | { ok: false; failed: WaiverCondition; reason: string } {
  const used = new Set<number>();
  const issues: number[] = [];
  for (const f of findings) {
    const file = asText(f.file);
    const line = typeof f.line === "number" ? f.line : NaN;
    const place = `${file || "a finding with no file"}:${f.line ?? "?"}`;
    if (!file || !Number.isInteger(line)) {
      return { ok: false, failed: "c", reason: `a finding still blocking cites no file and line (${place}), so no successor can name it` };
    }
    const here = cited.filter(c => c.file === file && c.line === line && !used.has(c.issue));
    if (here.length === 0) {
      return { ok: false, failed: "c", reason: `no \`successor #N: ${place}\` line names an issue of its own for the finding still blocking at ${place}` };
    }
    let found: number | null = null;
    for (const c of here) {
      if (closing.includes(c.issue)) {
        return { ok: false, failed: "c", reason: `successor #${c.issue} is an issue this pull request closes, so it is the PR's own work and not a successor to it` };
      }
      const got = lookup(c.issue);
      if (got === null) return { ok: false, failed: "c", reason: `UNMEASURED: issue #${c.issue}, cited as the successor for ${place}, could not be looked up` };
      if (got === "missing") return { ok: false, failed: "c", reason: `successor #${c.issue} is not an issue in this repository` };
      if (got.state !== "open") return { ok: false, failed: "c", reason: `successor #${c.issue} is closed; a successor must be open` };
      if (!quotesExactLine(got.body, file, line)) {
        return { ok: false, failed: "c", reason: `successor #${c.issue} does not quote exactly ${place} (a range does not count) in its body, so it is not shown to carry that finding` };
      }
      found = c.issue;
      break;
    }
    used.add(found as number);
    issues.push(found as number);
  }
  return { ok: true, issues };
}

// ── the decision ────────────────────────────────────────────────────────────

const BLOCKING = (f: ReviewFinding): boolean =>
  typeof f.severity === "string" && AI_REVIEW_SEVERITIES[f.severity] === true;

const refuse = (failed: WaiverCondition, reason: string): WaiverDecision => ({ waive: false, failed, reason });

const asText = (v: unknown): string => (typeof v === "string" ? v : "");

function marker(c: WaiverComment): boolean {
  return c.body.trimStart().startsWith(AI_REVIEW_WAIVER_MARKER);
}

/** The cited line's text at the commit the reviewer read, or why it cannot be read. */
function citedLine(f: ReviewFinding, source: string | null): { text: string } | { why: string } {
  if (source === null) return { why: "the file could not be read at the commit the reviewer read" };
  const line = typeof f.line === "number" ? f.line : NaN;
  const text = Number.isInteger(line) ? normaliseLineText(source.split("\n")[line - 1] ?? "") : "";
  return text === "" ? { why: `line ${f.line ?? "?"} is absent or blank there, so it identifies nothing` } : { text };
}

/** One hunk header of `git diff -U0`: the old and new start and length. */
interface Hunk {
  newStart: number;
  newCount: number;
  oldCount: number;
}

/** Header lines of a diff the line mapping cannot read through: a binary, a mode change, an added, deleted or renamed file. */
const UNMAPPABLE_HEADER = /^(?:Binary files |GIT binary patch|old mode |new mode |new file mode |deleted file mode |rename |copy |similarity index |dissimilarity index |--- \/dev\/null|\+\+\+ \/dev\/null)/;

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The hunks of one file's `git diff -U0 --no-renames --no-ext-diff`, or why they cannot be mapped. An empty diff is no hunks. */
function parseHunks(diff: string): Hunk[] | { why: string } {
  const hunks: Hunk[] = [];
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("@@")) {
      const m = HUNK_HEADER.exec(raw);
      if (m === null) return { why: `a hunk header it cannot read (${raw.slice(0, 40)})` };
      hunks.push({ oldCount: m[1] === undefined ? 1 : Number(m[1]), newStart: Number(m[2]), newCount: m[3] === undefined ? 1 : Number(m[3]) });
    } else if (hunks.length === 0 && UNMAPPABLE_HEADER.test(raw)) {
      return { why: `the diff is not a line-for-line edit of an existing file (${raw.slice(0, 40)})` };
    }
  }
  return hunks;
}

/**
 * Whether the finding's cited line is main's code (ADR-052 Amendment A1): the head's line lies
 * outside every hunk of the merge-base..head diff, maps to a merge-base line shifted by the net
 * length of the hunks above it, and reads the same there and at the head. Position decides, and the
 * text equality checks the mapping. The head's text must also be the text the reviewer cited, so the
 * line NUMBER means the same at the head as where the finding was read. Anything it cannot map refuses.
 */
function mainsCode(
  mb: MergeBaseReading,
  f: ReviewFinding,
  citedText: string,
  readBlob: WaiverInput["readBlob"],
): { ok: true } | { ok: false; unmeasured: boolean; why: string } {
  const no = (why: string, unmeasured = false) => ({ ok: false as const, unmeasured, why });
  const file = asText(f.file);
  const line = typeof f.line === "number" ? f.line : NaN;
  if (file === "" || !Number.isInteger(line) || line < 1) return no("the finding names no file or line");
  const diff = mb.diff(file);
  if (diff === null) return no(`the diff ${mb.base.slice(0, 8)}..${mb.head.slice(0, 8)} of ${file} could not be read`, true);
  const hunks = parseHunks(diff);
  if ("why" in hunks) return no(hunks.why);
  const baseSrc = readBlob(mb.base, file);
  const headSrc = readBlob(mb.head, file);
  if (baseSrc === null || headSrc === null) return no(`${file} could not be read at ${baseSrc === null ? "the merge base" : "the head"}`, true);
  if (baseSrc.includes("\r") || headSrc.includes("\r")) return no("the file has CRLF line ends at the merge base or the head");
  let shift = 0;
  for (const h of hunks) {
    if (h.newCount > 0 && line >= h.newStart && line < h.newStart + h.newCount) return no("a hunk of the diff adds or changes that line");
    // A hunk of length 0 sits after line newStart, so it is above this line when newStart < line.
    if (h.newCount > 0 ? h.newStart + h.newCount <= line : h.newStart < line) shift += h.newCount - h.oldCount;
  }
  const baseLine = line - shift;
  const text = (src: string, n: number) => normaliseLineText(src.split("\n")[n - 1] ?? "");
  const atHead = text(headSrc, line);
  const atBase = text(baseSrc, baseLine);
  if (atHead === "" || atHead !== citedText) return no(`line ${line} at the head is not the text the reviewer cited`);
  if (atBase !== atHead) return no(`the diff maps it to merge-base line ${baseLine}, which reads differently`);
  return { ok: true };
}

export function decideWaiver(input: WaiverInput): WaiverDecision {
  const last = input.rounds.slice(-AI_REVIEW_WAIVER_ROUNDS);
  if (last.length < AI_REVIEW_WAIVER_ROUNDS) {
    return refuse("a", `only ${last.length} round(s) are recorded; the waiver needs the last ${AI_REVIEW_WAIVER_ROUNDS} to have blocked on one function`);
  }

  // Every blob is read once, at the commit the reviewer read, never at the head.
  const blobs = new Map<string, string | null>();
  const blob = (round: WaiverRound, file: string): string | null => {
    if (round.readSha === "" || file === "") return null;
    const k = `${round.readSha}\0${file}`;
    if (!blobs.has(k)) blobs.set(k, input.readBlob(round.readSha, file));
    return blobs.get(k) ?? null;
  };

  // a. one named function, every round.
  const functions = new Set<string>();
  const roundData: Set<string>[] = last.map(() => new Set<string>());
  const dataOnly: number[] = [];
  const roundScript = last.map(() => false);
  for (const [i, round] of last.entries()) {
    const blocking = round.findings.filter(BLOCKING);
    if (blocking.length === 0) {
      return refuse("a", `round ${i + 1} of the last ${AI_REVIEW_WAIVER_ROUNDS} has no blocking finding, so it is not a loop on one function`);
    }
    for (const f of blocking) {
      const file = asText(f.file);
      const source = blob(round, file);
      const at = `${file || "a finding with no file"}:${f.line ?? "?"}`;
      if (source === null) {
        return refuse("a", `UNMEASURED: ${at} could not be read at ${round.readSha.slice(0, 8) || "an unrecorded commit"}, so whether the rounds share one function is not known`);
      }
      if (file !== "" && isDataFile(file)) {
        // A data file (JSON, YAML, Markdown) has no function: it is outside the one-function question
        // and adds nothing to the set. It must still be readable and the line must be in it (#4574).
        const n = typeof f.line === "number" ? f.line : NaN;
        if (!Number.isInteger(n) || n < 1 || n > source.split("\n").length) {
          return refuse("a", `UNMEASURED: line ${f.line ?? "?"} is not inside ${file} (${at}), so whether the rounds share one function is not known`);
        }
        roundData[i].add(file);
        continue;
      }
      const reading = functionAt(file, source, typeof f.line === "number" ? f.line : NaN);
      if (reading.status === "unmeasured") return refuse("a", `UNMEASURED: ${reading.why} (${at}), so whether the rounds share one function is not known`);
      if (reading.status === "outside") return refuse("a", `${at} sits in no named function, so round ${i + 1} is not a loop on one function`);
      functions.add(`${file}::${reading.id}`);
      roundScript[i] = true;
    }
    if (!roundScript[i]) dataOnly.push(i + 1);
  }
  let loopOn = [...functions][0];
  if (dataOnly.length > 0) {
    // A round whose blocking findings are all on data files has no function to share, so it holds
    // only when every round of the last 3 blocks on one and the same such file.
    const shared = [...roundData[0]].filter(file => roundData.every(s => s.has(file)));
    if (functions.size > 0) {
      return refuse("a", `round ${dataOnly.join(", ")} of the last ${AI_REVIEW_WAIVER_ROUNDS} blocks on no function while another round blocks on one, so it is not a loop on one function; a data-only round holds condition a only when every round of the last ${AI_REVIEW_WAIVER_ROUNDS} blocks on the same such file`);
    }
    if (shared.length === 0) {
      return refuse("a", `round ${dataOnly.join(", ")} of the last ${AI_REVIEW_WAIVER_ROUNDS} blocks only on a data file the span scanner does not read; that holds condition a only when every round of the last ${AI_REVIEW_WAIVER_ROUNDS} blocks on the same such file, and no one file is blocked on in every round`);
    }
    if (functions.size === 0) loopOn = `the data file ${shared[0]}`;
  }
  if (functions.size > 1) {
    return refuse("a", `the last ${AI_REVIEW_WAIVER_ROUNDS} rounds blocked on ${functions.size} functions (${[...functions].sort().join(", ")}), not one`);
  }

  // b. a waivable kind, and no repeat of an earlier round's finding, except one raised on every
  // one of the 3 rounds on a function nobody touched, which a linked ruling may carry (CRC-N9).
  const seen = new Map<string, number>();
  const roundsOf = new Map<string, Map<number, ReviewFinding>>();
  for (const [i, round] of last.entries()) {
    const roundKeys = new Set<string>();
    for (const f of round.findings.filter(BLOCKING)) {
      const kind = typeof f.defectClass === "string" ? f.defectClass.trim().toLowerCase() : "";
      if (!AI_REVIEW_WAIVABLE_KINDS.includes(kind)) {
        return refuse("b", `a blocking finding in round ${i + 1} is of kind ${kind === "" ? "(none named)" : `"${kind}"`}, which is not one of the waivable kinds (${AI_REVIEW_WAIVABLE_KINDS.join(", ")}); the waiver covers only those`);
      }
      const file = asText(f.file);
      const cited = citedLine(f, blob(round, file));
      if ("why" in cited) return refuse("b", `UNMEASURED: whether the finding at ${file}:${f.line ?? "?"} in round ${i + 1} repeats cannot be shown: ${cited.why}`);
      const key = `${file}\0${cited.text}`;
      const earlier = seen.get(key);
      if (earlier !== undefined && earlier !== i && input.ruling === undefined) {
        return refuse("b", `the finding at ${file}:${f.line} in round ${i + 1} cites the same line text as one in round ${earlier + 1}; a repeat, however it is worded or wherever the line moved, is a known bug and not a moved goalpost`);
      }
      roundKeys.add(key);
      if (!roundsOf.has(key)) roundsOf.set(key, new Map());
      (roundsOf.get(key) as Map<number, ReviewFinding>).set(i, f);
    }
    for (const k of roundKeys) seen.set(k, i);
  }

  // The repeats the ruling route may carry: a key raised on all 3 rounds. Any other repeat is
  // not "3 rounds running" and refuses exactly as it always did.
  const repeats = new Set<string>();
  for (const [key, hits] of input.ruling === undefined ? [] : roundsOf) {
    if (hits.size < 2) continue;
    const at = `${asText(hits.get([...hits.keys()][0])?.file)}:${hits.get([...hits.keys()][0])?.line ?? "?"}`;
    if (hits.size !== AI_REVIEW_WAIVER_ROUNDS) {
      return refuse("b", `the finding at ${at} cites the same line text in rounds ${[...hits.keys()].map(n => n + 1).join(" and ")} only; a repeat, however it is worded or wherever the line moved, is a known bug and not a moved goalpost, and the ruling route needs it raised on all ${AI_REVIEW_WAIVER_ROUNDS} rounds`);
    }
    repeats.add(key);
  }
  // The merge-base reading of every blocking finding on the head: null when each is main's code, else
  // the first refusal. Read once, and only for a repeat the function reading refused.
  let widenedMemo: string | null | undefined;
  const widened = (): string | null => {
    if (widenedMemo !== undefined) return widenedMemo;
    const mb = input.mergeBase as MergeBaseReading;
    const lastRound = last[last.length - 1];
    widenedMemo = null;
    for (const f of lastRound.findings.filter(BLOCKING)) {
      const file = asText(f.file);
      const cited = citedLine(f, blob(lastRound, file));
      const at = `${file || "a finding with no file"}:${f.line ?? "?"}`;
      if ("why" in cited) {
        widenedMemo = `UNMEASURED: whether ${at} is main's code cannot be shown: ${cited.why}`;
        break;
      }
      const reading = mainsCode(mb, f, cited.text, input.readBlob);
      if (!reading.ok) {
        widenedMemo = reading.unmeasured
          ? `UNMEASURED: whether ${at} is main's code cannot be read: ${reading.why}`
          : `${at} is not main's code on the merge-base reading: ${reading.why}`;
        break;
      }
    }
    return widenedMemo;
  };

  if (repeats.size > 0) {
    // The ruling route widens b for these findings only, so every other limit holds here.
    for (const [key, hits] of roundsOf) {
      if (!repeats.has(key)) continue;
      const firstAt = Math.min(...hits.keys());
      const lastAt = Math.max(...hits.keys());
      const first = hits.get(firstAt) as ReviewFinding;
      const lastF = hits.get(lastAt) as ReviewFinding;
      const at = `${asText(lastF.file)}:${lastF.line ?? "?"}`;
      if (last.some(r => r.findings.some(f => BLOCKING(f) && f.severity === "critical"))) {
        return refuse("b", `a critical finding is among the blocking ones, and the ruling route never covers a critical finding (${at} repeats); that is Jason's`);
      }
      // Unchanged = the enclosing function reads the same at the raising commit and at the head the
      // last round read. Both spans were already read as one named function by (a).
      const file = asText(lastF.file);
      // The raising commit is the earliest round of the unbroken run that carries the key (ADR-052
      // Decision 1), which may lie before the last 3: walk back through every earlier round while
      // some blocking finding in it still cites the same line text.
      let raised: { round: WaiverRound; finding: ReviewFinding } = { round: last[firstAt], finding: first };
      if (firstAt === 0) {
        const lastBase = input.rounds.length - AI_REVIEW_WAIVER_ROUNDS;
        for (let g = lastBase - 1; g >= 0; g--) {
          const round = input.rounds[g];
          let carried: ReviewFinding | null = null;
          for (const f of round.findings.filter(BLOCKING)) {
            if (asText(f.file) !== file) continue;
            const cited = citedLine(f, blob(round, file));
            if ("why" in cited) {
              return refuse("b", `UNMEASURED: whether the finding at ${at} was already raised in the round before round ${g + 2} cannot be shown: ${cited.why}`);
            }
            if (`${file}\0${cited.text}` === key) { carried = f; break; }
          }
          if (carried === null) break;
          // The same limits as the last 3 rounds hold for every round the walk-back reaches: the
          // run is the whole unbroken span, not the window.
          if (round.findings.some(f => f.severity === "critical" && BLOCKING(f))) {
            return refuse("b", `a critical finding is among the blocking ones of round ${g + 1}, which the unbroken run of ${at} reaches, and the ruling route never covers a critical finding; that is Jason's`);
          }
          const carriedKind = typeof carried.defectClass === "string" ? carried.defectClass.trim().toLowerCase() : "";
          if (!AI_REVIEW_WAIVABLE_KINDS.includes(carriedKind)) {
            return refuse("b", `the finding at ${at} was raised in round ${g + 1} as kind ${carriedKind === "" ? "(none named)" : `"${carriedKind}"`}, which is not one of the waivable kinds (${AI_REVIEW_WAIVABLE_KINDS.join(", ")}); the waiver covers only those`);
          }
          raised = { round, finding: carried };
        }
      }
      const then = blob(raised.round, asText(raised.finding.file));
      const now = blob(last[lastAt], file);
      const before = then === null ? null : functionAt(asText(raised.finding.file), then, typeof raised.finding.line === "number" ? raised.finding.line : NaN);
      const after = now === null ? null : functionAt(file, now, typeof lastF.line === "number" ? lastF.line : NaN);
      if (then === null || now === null || before === null || after === null || before.status !== "in" || after.status !== "in") {
        return refuse("b", `UNMEASURED: whether the function around ${at} is unchanged between the raising commit and the head cannot be read`);
      }
      const unreadable = then === null || now === null || before === null || after === null || before.status !== "in" || after.status !== "in";
      let functionWhy: string | null = null;
      if (unreadable) {
        functionWhy = `UNMEASURED: whether the function around ${at} is unchanged between the raising commit and the head cannot be read`;
      } else {
        const bodyThen = then.split("\n").slice(before.start - 1, before.end).join("\n");
        const bodyNow = now.split("\n").slice(after.start - 1, after.end).join("\n");
        if (before.id !== after.id || bodyThen !== bodyNow) {
          functionWhy = `the function ${after.id} around ${at} changed between the commit that first raised the finding and the head, so it is not a finding on code nobody touched`;
        }
      }
      if (functionWhy !== null) {
        // The merge-base reading (ADR-052 Amendment A1) rescues a repeat Decision 1's reading refused,
        // only when every blocking finding on the head is main's code on it; one that is not keeps this refusal.
        if (input.mergeBase === undefined) return refuse("b", functionWhy);
        const widenedWhy = widened();
        if (widenedWhy !== null) return refuse("b", `${functionWhy}; the merge-base reading does not clear it: ${widenedWhy}`);
      }
    }
  }

  // c. an open successor of its own per finding still blocking in the last round.
  if (input.prComments === null) {
    return refuse("c", "UNMEASURED: the pull request's comments could not be listed, so no waiver marker was read");
  }
  const markers = input.prComments.filter(marker);
  if (markers.length === 0) {
    return refuse("c", `no comment on #${input.pr} carries the waiver marker ${AI_REVIEW_WAIVER_MARKER}`);
  }
  const owed = last[last.length - 1].findings.filter(BLOCKING);
  if (input.closing === null) {
    return refuse("c", "UNMEASURED: the pull request's closing issues could not be read, so a successor cannot be told from the PR's own issue");
  }
  const matched = matchSuccessors(owed, citedSuccessors(markers[markers.length - 1].body), input.issue, input.closing);
  if (!matched.ok) return refuse(matched.failed, matched.reason);

  // c, ruling. A repeat carried by the ruling route needs a Decisions ruling, linked from the
  // waiver comment, on the pull request's own issue, that calls it out of scope and names the
  // successor of every repeated finding.
  let rulingLink: string | null = null;
  if (repeats.size > 0) {
    const lastRound = last[last.length - 1];
    const link = citedRuling(markers[markers.length - 1].body);
    if (link === null) {
      return refuse("c", "a finding repeats on unchanged code, and the waiver comment links no ruling: add a line `ruling: <url of the Decisions comment>`");
    }
    const lookup = (input.ruling as NonNullable<WaiverInput["ruling"]>)(link);
    if (lookup === null) return refuse("c", `UNMEASURED: the ruling comment ${link.url} could not be looked up`);
    if (lookup === "missing") return refuse("c", `the ruling ${link.url} is not a comment on an issue of this repository`);
    if (!input.closing.includes(lookup.issueNumber)) {
      return refuse("c", `the ruling ${link.url} sits on #${lookup.issueNumber}, which this pull request does not close, so it is not a ruling on this pull request's issue`);
    }
    if (rulingCall(lookup.body) !== "out-of-scope") {
      return refuse("c", `the ruling ${link.url} does not call the finding out of scope: it needs a line \`ruling: out of scope\` and no \`ruling: in scope\``);
    }
    for (const [k, f] of owed.entries()) {
      const cited = citedLine(f, blob(lastRound, asText(f.file)));
      if ("why" in cited || !repeats.has(`${asText(f.file)}\0${cited.text}`)) continue;
      const n = matched.issues[k];
      if (!new RegExp(`(^|[\\s(])#${n}(?!\\d)`).test(lookup.body)) {
        return refuse("c", `the ruling ${link.url} does not name successor #${n} for the repeated finding at ${asText(f.file)}:${f.line}`);
      }
    }
    rulingLink = link.url;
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
    summary: `waived on a ${AI_REVIEW_WAIVER_ROUNDS}-round loop on ${loopOn}, label by ${by}, successors ${matched.issues.map(n => `#${n}`).join(", ")}, ${prs.size} of ${AI_REVIEW_WAIVER_DAILY_CAP} waivers today${rulingLink === null ? "" : `, repeated finding carried by the ruling ${rulingLink}`}`,
  };
}
