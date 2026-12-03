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
import { closesFence, type FenceOpening, fenceOpening } from "./markdown-fence";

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
  readonly missing: (pr: PrePrEvidenceInput & { readonly lines: readonly ReadLine[] }) => string | null;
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
 * ## One tokenizer, one answer per line (#3267)
 *
 * The body is read ONCE, top to bottom, into one role per line, the way
 * CommonMark's block structure reads it. Fences, HTML blocks (a comment is
 * one), headings and paragraphs are decided in this one place, in the order
 * they appear, so no second reader can disagree about a line. Four review
 * rounds on #3265 and #3267 each found one more corner of a design that read
 * comments in one pass and fences in another and patched the join.
 *
 * - `fence` is a marker line, `code` a line inside a fence (never read for
 *   comments, headings or anything else), as `lib/markdown-fence.ts` decides.
 * - `comment` is a line of an HTML comment block, `html` one of another HTML
 *   block (`<details>`, `<div>`, ...). Their `text` is what the line still
 *   shows: whatever follows the closing marker, or the line without its tags.
 *   It is raw HTML, never read as a heading or a fence, so `--> ## x` is none.
 * - `prose` is a paragraph, heading or rule line. An inline comment is blanked,
 *   across lines when it closes before its paragraph ends, and is literal text
 *   when it does not.
 * - A block quote is read as a container: its `>` prefix is stripped, a block
 *   that opened inside one ends where the quote does, and a blank `>` line
 *   keeps a comment inside it open.
 *
 * Departures from CommonMark, inherited and unchanged: setext headings, indented
 * code, list-item containers and lazy-continuation corner cases are not modelled.
 */
type BlockRole = "blank" | "prose" | "fence" | "fenceEnd" | "code" | "comment" | "html";

interface ReadLine {
  readonly role: BlockRole;
  /** What the line shows once comments and tags are gone; a fence marker shows nothing. */
  readonly text: string;
  readonly heading: { level: number; text: string } | null;
}

interface HtmlStart {
  readonly kind: "comment" | "html";
  /** What ends the block on a line that holds it, or `null` for a blank line. */
  readonly end: RegExp | null;
}

const BLOCK_TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|" +
  "fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|" +
  "menuitem|nav|noframes|ol|optgroup|option|p|param|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const HTML_BLOCK_6 = new RegExp(`^<\\/?(?:${BLOCK_TAGS})(?:[ \\t]|\\/?>|$)`, "i");
const HTML_BLOCK_7 =
  /^(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;

/** The HTML block `line` starts, or `null`. A type-7 block cannot interrupt a paragraph. */
function htmlStart(line: string, interrupting: boolean): HtmlStart | null {
  const m = /^ {0,3}(<.*)$/.exec(line);
  if (m === null) return null;
  const s = m[1]!;
  if (s.startsWith("<!--")) return { kind: "comment", end: /--!?>/ };
  if (/^<(?:script|pre|style|textarea)(?:[ \t>]|$)/i.test(s)) return { kind: "html", end: /<\/(?:script|pre|style|textarea)>/i };
  if (s.startsWith("<?")) return { kind: "html", end: /\?>/ };
  if (s.startsWith("<![CDATA[")) return { kind: "html", end: /\]\]>/ };
  if (/^<![A-Za-z]/.test(s)) return { kind: "html", end: />/ };
  if (HTML_BLOCK_6.test(s)) return { kind: "html", end: null };
  if (!interrupting && HTML_BLOCK_7.test(s)) return { kind: "html", end: null };
  return null;
}

/** Where a comment that opened before `from` closes: `-->` or `--!>`, or `null`. */
function commentEnd(text: string, from: number): { at: number; length: number } | null {
  const a = text.indexOf("-->", from);
  const b = text.indexOf("--!>", from);
  if (a === -1 && b === -1) return null;
  if (b === -1 || (a !== -1 && a < b)) return { at: a, length: 3 };
  return { at: b, length: 4 };
}

/** A line's text without its complete comments; an unclosed `<!--` stays. Read, never emitted as HTML. */
function withoutInlineComments(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = text.indexOf("<!--", from);
    const end = open === -1 ? null : commentEnd(text, open + 4);
    if (open === -1 || end === null) return out + text.slice(from);
    out += text.slice(from, open);
    from = end.at + end.length;
  }
}

/** The line without its comments and its tags, for what an HTML block still shows. Read, never emitted as HTML. */
function withoutTags(text: string): string {
  const bare = withoutInlineComments(text);
  let out = "";
  let from = 0;
  for (;;) {
    const open = bare.indexOf("<", from);
    const close = open === -1 ? -1 : bare.indexOf(">", open);
    if (open === -1 || close === -1) return out + bare.slice(from);
    if (/^<\/?[A-Za-z]/.test(bare.slice(open, open + 3))) {
      out += bare.slice(from, open);
      from = close + 1;
    } else {
      out += bare.slice(from, open + 1);
      from = open + 1;
    }
  }
}

/**
 * What ends a paragraph before an inline comment closes: a blank line, an ATX
 * heading, a fence line, a rule, a quote, a list item or an HTML block that
 * may interrupt one. CommonMark ends a paragraph at each.
 */
const endsParagraph = (line: string): boolean =>
  /^[ \t]*$/.test(line) ||
  atxHeading(line) !== null ||
  fenceOpening(line) !== null ||
  THEMATIC_BREAK.test(line) ||
  htmlStart(line, true) !== null ||
  /^ {0,3}(?:>|[-*+][ \t]+\S|1[.)][ \t]+\S)/.test(line);

const QUOTE_PREFIX = /^ {0,3}>[ \t]?/;

/** A line's block-quote depth is one or more: its content, `>` markers removed. */
function unquote(line: string): string {
  let rest = line;
  while (QUOTE_PREFIX.test(rest)) rest = rest.replace(QUOTE_PREFIX, "");
  return rest;
}

type Mode =
  | { kind: "none" }
  | { kind: "fence"; open: FenceOpening; quoted: boolean }
  | { kind: "html"; start: HtmlStart; quoted: boolean };

/** Every line of `lines` read once into a role and the text it still shows. */
function readBlocks(lines: readonly string[]): ReadLine[] {
  const out: ReadLine[] = [];
  const contentOf = (line: string) => {
    const quoted = QUOTE_PREFIX.test(line);
    return { quoted, content: quoted ? unquote(line) : line };
  };
  let mode: Mode = { kind: "none" };
  let paragraph = false;
  for (let i = 0; i < lines.length; i++) {
    const { quoted, content } = contentOf(lines[i]!);
    if (mode.kind !== "none" && mode.quoted && !quoted) mode = { kind: "none" };
    const c = mode.kind !== "none" && !mode.quoted ? lines[i]! : content;
    if (mode.kind === "fence") {
      if (closesFence(c, mode.open)) {
        mode = { kind: "none" };
        out.push({ role: "fenceEnd", text: "", heading: null });
      } else {
        out.push({ role: "code", text: c, heading: null });
      }
      continue;
    }
    if (mode.kind === "html") {
      const { start } = mode;
      if (start.end === null) {
        if (c.trim() === "") {
          mode = { kind: "none" };
          paragraph = false;
          out.push({ role: "blank", text: "", heading: null });
        } else {
          out.push({ role: "html", text: withoutTags(c), heading: null });
        }
        continue;
      }
      const hit = start.end.exec(c);
      if (hit === null) {
        out.push({ role: start.kind, text: "", heading: null });
      } else {
        mode = { kind: "none" };
        const rest = c.slice(hit.index + hit[0].length);
        out.push({ role: start.kind, text: start.kind === "comment" ? withoutInlineComments(rest) : withoutTags(c), heading: null });
      }
      continue;
    }
    // mode is "none": read one block start, or a paragraph line.
    if (c.trim() === "") {
      paragraph = false;
      out.push({ role: "blank", text: "", heading: null });
      continue;
    }
    const open = fenceOpening(c);
    if (open !== null) {
      mode = { kind: "fence", open, quoted };
      paragraph = false;
      out.push({ role: "fence", text: "", heading: null });
      continue;
    }
    const start = htmlStart(c, paragraph);
    if (start !== null) {
      paragraph = false;
      const from = start.kind === "comment" ? c.indexOf("<!--") + 4 : 0;
      const hit = start.end === null ? null : start.end.exec(c.slice(from));
      if (start.end !== null && hit === null) {
        mode = { kind: "html", start, quoted };
        out.push({ role: start.kind, text: start.kind === "html" ? withoutTags(c) : "", heading: null });
      } else if (start.end === null) {
        mode = { kind: "html", start, quoted };
        out.push({ role: "html", text: withoutTags(c), heading: null });
      } else {
        const rest = c.slice(from + hit!.index + hit![0].length);
        out.push({ role: start.kind, text: start.kind === "comment" ? withoutInlineComments(rest) : withoutTags(c), heading: null });
      }
      continue;
    }
    const heading = atxHeading(c);
    if (heading !== null) {
      paragraph = false;
      const text = withoutInlineComments(heading.text).trim();
      out.push({ role: "prose", text, heading: { level: heading.level, text } });
      continue;
    }
    if (THEMATIC_BREAK.test(c)) {
      paragraph = false;
      out.push({ role: "prose", text: c, heading: null });
      continue;
    }
    // A paragraph line. An inline comment is blanked across lines when it closes before the
    // paragraph ends; one that does not is literal text.
    paragraph = true;
    let text = "";
    let rest = c;
    let at = i;
    for (;;) {
      const open = rest.indexOf("<!--");
      if (open === -1) {
        text += rest;
        break;
      }
      const close = commentEnd(rest, open + 4);
      if (close !== null) {
        text += rest.slice(0, open);
        rest = rest.slice(close.at + close.length);
        continue;
      }
      let found = -1;
      let tail = "";
      for (let j = at + 1; j < lines.length; j++) {
        const probe = quoted ? unquote(lines[j]!) : lines[j]!;
        if (endsParagraph(probe)) break;
        const k = commentEnd(probe, 0);
        if (k !== null) {
          found = j;
          tail = probe.slice(k.at + k.length);
          break;
        }
      }
      if (found === -1) {
        text += rest.slice(0, open + 4);
        rest = rest.slice(open + 4);
        continue;
      }
      text += rest.slice(0, open);
      out.push({ role: "prose", text, heading: null });
      for (let j = at + 1; j < found; j++) out.push({ role: "prose", text: "", heading: null });
      at = found;
      text = "";
      rest = tail;
    }
    out.push({ role: "prose", text, heading: null });
    i = at;
  }
  return out;
}

/** Each fenced block's content lines, in order. An unclosed fence runs to the end, as a renderer shows it. */
function fencedContents(lines: readonly ReadLine[]): string[][] {
  const blocks: string[][] = [];
  for (const line of lines) {
    // `fence` always opens a block, so a fence a quote's end cut short cannot flip a later one's parity.
    if (line.role === "fence") blocks.push([]);
    else if (line.role === "code") blocks[blocks.length - 1]!.push(line.text);
  }
  return blocks;
}

/** One block holding a line with the command and another non-empty line beside it. */
function showsTestOutput(lines: readonly ReadLine[], command: string): boolean {
  return fencedContents(lines).some(block => {
    const at = block.findIndex(line => line.includes(command));
    return at !== -1 && block.some((line, i) => i !== at && line.trim() !== "");
  });
}

/**
 * A review heading outside any fence or HTML block, with a line under it that
 * renders as text, before the next heading of the same or a higher level. A
 * subheading stays inside the section. A fence marker, a rule, a comment, an
 * empty list or quote marker and a link reference definition render as no
 * text, so a section holding only a template's `<!-- paste the findings here -->`
 * says nothing about what the review found.
 */
function showsReview(lines: readonly ReadLine[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i]!.heading;
    if (h === null || !REVIEW_HEADING.test(h.text)) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (next.heading !== null && next.heading.level <= h.level) break;
      if (next.heading !== null) continue;
      if (next.role === "code") {
        if (next.text.trim() !== "") return true;
      } else if (next.role !== "blank" && next.role !== "fence" && next.role !== "fenceEnd" && next.text.trim() !== "" && rendersText(next.text)) {
        return true;
      }
    }
  }
  return false;
}

const RULES: readonly PrePrEvidenceRule[] = [
  {
    criterion: "CRC-A1",
    missing: pr =>
      pr.testCommand === null || showsTestOutput(pr.lines, pr.testCommand)
        ? null
        : `no fenced block holds the test command \`${pr.testCommand}\` and its output. Paste the command ` +
          `you ran and what it printed into one fenced block (ADR-033 decision 3).`,
  },
  {
    criterion: "CRC-A2",
    missing: pr =>
      showsReview(pr.lines)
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
  // Both rules then read the one tokenization of the body, as rendered.
  const read = { ...pr, lines: readBlocks(pr.body.replace(/\r\n?/g, "\n").split("\n")) };
  return RULES.flatMap(rule => {
    const missing = rule.missing(read);
    return missing === null ? [] : [`${PRE_PR_EVIDENCE_PREFIX} ${rule.criterion} not shown: ${missing}`];
  });
}
