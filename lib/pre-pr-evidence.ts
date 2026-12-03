/**
 * What a pull request body must show before review, and what it is missing
 * (#3193, ADR-033 decisions 1 to 3).
 *
 * `scripts/audit-closing-references.ts` prints each violation as a warning
 * annotation. It never refuses on one: only 4 of 16 bodies carried test output
 * after #3124, so a refusal on its first day would turn most pull requests red
 * (ADR-033 decision 2). Every violation starts with `PRE_PR_EVIDENCE_PREFIX`,
 * so the check-run annotations can be counted before anyone decides to refuse.
 *
 * ## One rule per artefact
 *
 * CRC-A1's artefact is a fenced block holding the project's test command and
 * at least one more non-empty line, its output. CRC-A2's is a section headed
 * `Pre-PR review` holding what the fresh-context review found, or that it
 * found nothing (#3129). Both are entries in `RULES`, so both are exempted in
 * one place and printed by one loop.
 *
 * The section may also be headed `Fresh-context review`, the name the work
 * loop's step 5 gives the review. Of the 51 pull requests merged from
 * 2026-11-30T14:03:32Z, when #3124 added that step, to 2026-12-01T08:10Z, 18
 * headed a section that way, 5 used `Pre-PR review` and 28 used neither, so
 * reading only the ADR's name would warn on most of the bodies that did carry
 * the review. That widening is a default decision recorded on #3129, and it
 * can be reversed there.
 *
 * ## What this cannot tell
 *
 * That the command ran, or that the output is what it printed; that a
 * fresh-context agent wrote the section, or read the diff. Each artefact is
 * text the author wrote. That gap is why both criteria stay `needs: run`, and
 * an observed run, not this module's tests, is what ticks them (decision 5).
 */
import { owesNoClosingReference, type PullRequestAuthor } from "./closing-reference-audit";
import { closesFence, type FenceOpening, fenceOpening, readFences } from "./markdown-fence";

/** The fixed start of every warning this check prints (decision 2). */
export const PRE_PR_EVIDENCE_PREFIX = "PRE-PR EVIDENCE:";

/** What the check reads: the body, who opened it, what it changes, and the command it must show. */
export interface PrePrEvidenceInput {
  readonly body: string;
  readonly changedPaths: readonly string[];
  readonly author: PullRequestAuthor | null;
  /**
   * `testCommandDecision(checkout).command`, or `null` when it could not be
   * read. The caller reports that as UNMEASURED with its own error; the CRC-A1
   * rule is then not read, and the rules that do not need it still are.
   */
  readonly testCommand: string | null;
  /**
   * How many files the pull request changes, as GitHub counts them, or `null`
   * when the payload did not say. GitHub sends at most 100 paths, so the
   * docs/adr/ exemption, a claim about every changed file, is granted only
   * when this equals `changedPaths.length`.
   */
  readonly filesTotal: number | null;
}

interface PrePrEvidenceRule {
  readonly criterion: string;
  /** What the body is missing, or `null` when it shows the artefact. */
  readonly missing: (pr: PrePrEvidenceInput) => string | null;
}

/**
 * What ends an inline comment's paragraph before the comment closes: a blank
 * line, an ATX heading, a fence line, a rule, a quote, a list item or a line
 * opening another comment (an HTML block interrupts a paragraph). CommonMark
 * ends a paragraph at each (#3267).
 */
const endsParagraph = (line: string): boolean =>
  /^[ \t]*$/.test(line) ||
  atxHeading(line) !== null ||
  fenceOpening(line) !== null ||
  THEMATIC_BREAK.test(line) ||
  /^ {0,3}(?:<!--|>|[-*+][ \t]+\S|1[.)][ \t]+\S)/.test(line);

/**
 * Reads the prose at `lines[from]`, blanking each comment, and pushes one
 * output line per input line it consumed. A comment that opens a line is an
 * HTML block: it runs to the next `-->` across any lines, a fence line
 * included, or to the end of the body when nothing closes it. One opened
 * inside a line is inline HTML: it must close before its paragraph ends, or
 * it is literal text. Returns the index of the next line to read.
 */
function readProse(lines: readonly string[], from: number, out: string[]): number {
  let li = from;
  let line = lines[li]!;
  let pos = 0;
  let kept = "";
  for (;;) {
    const at = line.indexOf("<!--", pos);
    if (at === -1) {
      kept += line.slice(pos);
      break;
    }
    const block = pos === 0 && /^ {0,3}$/.test(line.slice(0, at));
    let endLine = -1;
    let endCol = 0;
    // A heading holds one line, so a comment opened on one closes on it. A quote's
    // comment runs across quoted lines: its `>` prefix is not an interrupter.
    const oneLine = !block && atxHeading(line) !== null;
    const quoted = !block && /^ {0,3}>/.test(lines[li]!);
    for (let j = li, searchFrom = at + 4; j < lines.length; j++, searchFrom = 0) {
      if (j > li && oneLine) break;
      const probe = quoted ? lines[j]!.replace(/^ {0,3}>[ \t]?/, "") : lines[j]!;
      if (j > li && !block && endsParagraph(probe)) break;
      const k = lines[j]!.indexOf("-->", searchFrom);
      if (k !== -1) {
        endLine = j;
        endCol = k + 3;
        break;
      }
    }
    if (endLine === -1 && block) {
      out.push(kept + line.slice(pos, at));
      for (let j = li + 1; j < lines.length; j++) out.push("");
      return lines.length;
    }
    if (endLine === -1) {
      kept += line.slice(pos, at + 4);
      pos = at + 4;
      continue;
    }
    kept += line.slice(pos, at);
    if (endLine > li) {
      out.push(kept);
      for (let j = li + 1; j < endLine; j++) out.push("");
      li = endLine;
      line = lines[li]!;
      kept = "";
    }
    pos = endCol;
    // What follows a block comment's `-->` on its line is part of that HTML block:
    // visible text, but never a heading or a fence opener, so a backslash defuses it.
    if (block && kept === "" && (atxHeading(line.slice(pos)) !== null || fenceOpening(line.slice(pos)) !== null)) kept = "\\";
  }
  out.push(kept);
  return li + 1;
}

/**
 * The body with each HTML comment that starts outside a fence blanked, its
 * line breaks kept, so both rules read what GitHub renders: a comment hides a
 * fenced block inside it, and a `<!--` inside a fenced block is code that
 * hides nothing. Comments and fences are read in ONE pass, each in the order
 * it appears (#3267): a fence line inside a comment is comment text, so it
 * opens nothing, and a comment's start is judged by the fences that actually
 * render, never by a first reading of the raw lines.
 */
function withoutComments(body: string): string {
  const lines = body.split("\n");
  const out: string[] = [];
  let open: FenceOpening | null = null;
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    if (open !== null) {
      if (closesFence(line, open)) open = null;
      out.push(line);
      i++;
      continue;
    }
    open = fenceOpening(line);
    if (open !== null) {
      out.push(line);
      i++;
      continue;
    }
    i = readProse(lines, i, out);
  }
  return out.join("\n");
}

/** Each fenced block's content lines, in order. An unclosed fence runs to the end, as a renderer shows it. */
function fencedContents(body: string): string[][] {
  const lines = body.split("\n");
  const { roles } = readFences(lines);
  const blocks: string[][] = [];
  let open = false;
  for (let i = 0; i < lines.length; i++) {
    if (roles[i] === "fence") {
      if (!open) blocks.push([]);
      open = !open;
    } else if (roles[i] === "code") {
      blocks[blocks.length - 1]!.push(lines[i]!);
    }
  }
  return blocks;
}

/** One block holding a line with the command and another non-empty line beside it. */
function showsTestOutput(body: string, command: string): boolean {
  return fencedContents(body).some(block => {
    const at = block.findIndex(line => line.includes(command));
    return at !== -1 && block.some((line, i) => i !== at && line.trim() !== "");
  });
}

/** The heading texts a review section may start with: ADR-033's name, and the work loop's. */
const REVIEW_HEADING = /^(?:pre[- ]?pr|fresh[- ]context) review\b/i;

/** An ATX heading's level and text, or `null` for any other line. */
function atxHeading(line: string): { level: number; text: string } | null {
  const m = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/.exec(line);
  if (m === null) return null;
  return { level: m[1]!.length, text: (m[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim() };
}

/** A line of three or more `-`, `*` or `_`, which renders as a rule. */
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

/** A list or quote marker with nothing after it, which renders as an empty item or quote. */
const EMPTY_MARKER = /^ {0,3}(?:[-*+]|\d{1,9}[.)]|>)[ \t]*$/;

/** A link reference definition, such as a template's `[//]: # (paste here)`, which renders as nothing. */
const LINK_DEFINITION = /^ {0,3}\[[^\]]+\]:[ \t]*\S/;

/** A prose line that renders as text: not a rule, an empty marker or a link definition. */
const rendersText = (line: string) =>
  !THEMATIC_BREAK.test(line) && !EMPTY_MARKER.test(line) && !LINK_DEFINITION.test(line);

/**
 * A review heading outside any fence, with a line under it that renders as
 * text, before the next heading of the same or a higher level. A subheading
 * stays inside the section. A heading, a fence marker, a rule, an HTML
 * comment, an empty list or quote marker and a link reference definition
 * render as no text, so a section holding only a template's
 * `<!-- paste the findings here -->` says nothing about what the review found.
 */
function showsReview(body: string): boolean {
  const lines = body.split("\n");
  const { roles } = readFences(lines);
  const heading = (i: number) => (roles[i] === "prose" ? atxHeading(lines[i]!) : null);
  for (let i = 0; i < lines.length; i++) {
    const h = heading(i);
    if (h === null || !REVIEW_HEADING.test(h.text)) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const next = heading(j);
      if (next !== null && next.level <= h.level) break;
      const text = lines[j]!;
      if (next !== null || text.trim() === "") continue;
      if (roles[j] === "code" || (roles[j] === "prose" && rendersText(text))) return true;
    }
  }
  return false;
}

const RULES: readonly PrePrEvidenceRule[] = [
  {
    criterion: "CRC-A1",
    missing: pr =>
      pr.testCommand === null || showsTestOutput(pr.body, pr.testCommand)
        ? null
        : `no fenced block holds the test command \`${pr.testCommand}\` and its output. Paste the command ` +
          `you ran and what it printed into one fenced block (ADR-033 decision 3).`,
  },
  {
    criterion: "CRC-A2",
    missing: pr =>
      showsReview(pr.body)
        ? null
        : "no section headed `Pre-PR review` (or `Fresh-context review`) says what the review found. Before " +
          "the pull request opens, have a subagent that did not write the change review the diff, given only " +
          "the diff and the issue, and put its findings, or that it found none, under that heading " +
          "(ADR-033 decision 3).",
  },
];

/**
 * Every artefact the body is missing, each starting with the prefix and naming
 * its criterion. Empty for a pull request that owes no closing reference, and
 * for one whose files are all under `docs/adr/`, because an ADR shows its dry
 * run instead (decision 3). No files is not an exemption, and neither is a
 * list GitHub cut short or whose total it did not send.
 */
export function prePrEvidenceViolations(pr: PrePrEvidenceInput): string[] {
  if (owesNoClosingReference(pr.changedPaths, pr.author)) return [];
  const everyFileRead = pr.filesTotal === pr.changedPaths.length;
  if (everyFileRead && pr.changedPaths.length > 0 && pr.changedPaths.every(p => p.startsWith("docs/adr/"))) return [];
  // A body edited in GitHub's web form is stored with CRLF line ends, and a
  // fence marker or a heading followed by `\r` matches neither reader.
  // Both rules then read the body as rendered, with its comments blanked.
  const read = { ...pr, body: withoutComments(pr.body.replace(/\r\n?/g, "\n")) };
  return RULES.flatMap(rule => {
    const missing = rule.missing(read);
    return missing === null ? [] : [`${PRE_PR_EVIDENCE_PREFIX} ${rule.criterion} not shown: ${missing}`];
  });
}
