/**
 * What a pull request body must show before review, and what it is missing
 * (#3193, ADR-033 decisions 1 to 3).
 *
 * `scripts/audit-closing-references.ts` prints each violation as a warning
 * annotation, except two: a body with no CRC-A2 review section is refused
 * (ADR-053, `prePrEvidenceRefusals`, `PRE_PR_REVIEW_REFUSES`), and so is a body
 * with no `Predicted:` line that closes a `Source: goal` card (`GOAL_PREDICTED_RULE`). CRC-A1's rule
 * never refuses: only 4 of 16 bodies carried test output after #3124
 * (ADR-033 decision 2). Every violation starts with `PRE_PR_EVIDENCE_PREFIX`,
 * so the check-run annotations can be counted.
 *
 * A third rule is no criterion's artefact (#4940): a pull request that closes a
 * `Source: goal` issue is refused unless its body has a line that opens with
 * `Predicted:` (`GOAL_PREDICTED_RULE`), the lane goals tracker's root-cause rule.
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

/** The fixed start of every warning this check prints (decision 2). */
export const PRE_PR_EVIDENCE_PREFIX = "PRE-PR EVIDENCE:";

/** What the check reads: the body, who opened it, what it changes, and the command it must show. */
export interface PrePrEvidenceInput {
  readonly body: string;
  readonly changedPaths: readonly string[];
  readonly author: PullRequestAuthor | null;
  /**
   * `committedTestCommandDecision(base branch's files).command` (#5189), or `null` when it could not be
   * read. The caller reports that as UNMEASURED with its own error; the CRC-A1
   * rule is then not read, and the rules that do not need it still are.
   */
  readonly testCommand: string | null;
  /**
   * The base branch's committed `dev.agentTestCmd` (#5320), or absent / `null` when it declares none or
   * could not be read. A wrapper that runs `testCommand` without printing it is shown by its own command
   * line, so the text before its first `<` is accepted beside `testCommand` in CRC-A1's fenced block.
   */
  readonly agentTestCommand?: string | null;
  /**
   * How many files the pull request changes, as GitHub counts them, or `null`
   * when the payload did not say. GitHub sends at most 100 paths, so the
   * docs/adr/ exemption, a claim about every changed file, is granted only
   * when this equals `changedPaths.length`.
   */
  readonly filesTotal: number | null;
  /**
   * The issues the pull request closes here, each with its body as GitHub sent
   * it, or `null` when the body could not be read (#4940). Left out, nothing is
   * known about them and the goal-prediction rule is not read: the run-proof
   * recorder replays merged bodies with no issue payload.
   */
  readonly closedIssues?: readonly { readonly number: number; readonly body: string | null }[];
  /**
   * Whether the consumer's BASE-branch config leaves CRC-A2's refusal on (#5031). Asked only when the
   * body is missing its review section, so a caller can make it a tracker read. Left out, or `true`,
   * CRC-A2 refuses as it always has; `false` (`prePrReviewOff` read it) turns that one refusal into an
   * annotation naming the setting. GOAL-PREDICTED and CRC-A1 never read it.
   */
  readonly prePrReviewRefuses?: () => boolean;
}

/** The consumer config key that turns CRC-A2's refusal off: `closingReferences.prePrReview`. */
export const PRE_PR_REVIEW_SETTING = "closingReferences.prePrReview";

/**
 * Does this config turn CRC-A2's refusal off (#5031)? Only the exact string `"off"` does: an absent
 * key, `false`, `"OFF"` or any other value leaves it on, because a loose reading of a switch that
 * disables a check is a check that disables itself by accident. The caller passes the BASE branch's
 * committed config, never the pull request head's, so a pull request cannot switch off its own check.
 */
export function prePrReviewOff(config: unknown): boolean {
  if (typeof config !== "object" || config === null) return false;
  const section = (config as { closingReferences?: unknown }).closingReferences;
  if (typeof section !== "object" || section === null) return false;
  return (section as { prePrReview?: unknown }).prePrReview === "off";
}

/**
 * Whether a missing CRC-A2 review section is refused, not annotated (ADR-053
 * decision 4). The one site the refusal reads, so a test can turn it off and
 * watch the body pass (`.claude/rules/checks-must-be-able-to-fail.md`).
 * CRC-A1's rule never refuses (ADR-053 decision 3).
 */
export const PRE_PR_REVIEW_REFUSES = true;

interface PrePrEvidenceRule {
  /** A criterion id, or the rule's own name when it is no criterion's artefact (`recordable: false`). */
  readonly criterion: string;
  /** False for a rule no run-proof recorder reads; it stays out of `PRE_PR_RULE_CRITERIA`. */
  readonly recordable?: boolean;
  /** Whether a missing artefact is refused rather than annotated. */
  readonly refuses: (pr: PrePrEvidenceInput) => boolean;
  /** What the body is missing, or `null` when it shows the artefact. */
  readonly missing: (pr: PrePrEvidenceInput & { readonly lines: readonly Reading[] }) => string | null;
}

/** The heading texts a review section may start with: ADR-033's name, and the work loop's. */
const REVIEW_HEADING = /^(?:pre[- ]?pr|fresh[- ]context) review\b/i;

/**
 * ## The body is read by a CommonMark parser, not by this file (#3267)
 *
 * Four review rounds on #3265 and #3267 each found one more corner of a
 * block reader written here by hand: a comment's tail read as a heading, a
 * fence cut short by its quote, a blank quoted line, `<details>` before a
 * fence. A hand-written subset of CommonMark disagrees with GitHub at the next
 * corner by construction, so the reading is `Bun.markdown` (md4c, CommonMark
 * with GitHub's extensions), built into the Bun this repository pins in
 * `.bun-version`. No dependency is added.
 *
 * `Bun.markdown.render` calls back once per block in document order, so what
 * this file asks of it is only the sequence of what a reader sees: headings
 * (level and text), code blocks, HTML blocks, paragraphs and list items. A
 * fence inside an HTML block, a comment in a quote, a link reference
 * definition, a rule or an empty list marker are the parser's to decide, and
 * the ones that render nothing never reach the sequence.
 *
 * Two things stay ours, because the parser hands raw HTML through unread:
 * a comment's text is dropped (`withoutInlineComments`), and an HTML block
 * shows what is left once its tags are gone. What follows a comment's closing
 * marker in an HTML block is raw HTML text: visible, never a heading or a fence.
 *
 * Not told apart: `Bun.markdown`'s callbacks give an indented code block and a
 * fenced one the same `code` reading, so an indented block holding the command
 * and its output counts as well. The check only warns, so that costs a missed
 * warning, never a refusal.
 * A table is read through its body cells.
 */
type Reading =
  | { readonly kind: "heading"; readonly level: number; readonly text: string }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "text"; readonly text: string };

/** The part of `Bun.markdown` read here, declared locally so it does not depend on the installed Bun types. */
interface MarkdownRenderer {
  render(markdown: string, callbacks: Record<string, (children: string, meta?: { level?: number }) => string>): string;
}

/** Where a comment that opened before `from` closes: `-->` or `--!>`, or `null`. */
function commentEnd(text: string, from: number): { at: number; length: number } | null {
  const a = text.indexOf("-->", from);
  const b = text.indexOf("--!>", from);
  if (a === -1 && b === -1) return null;
  if (b === -1 || (a !== -1 && a < b)) return { at: a, length: 3 };
  return { at: b, length: 4 };
}

/** The text without its complete comments; an unclosed `<!--` stays. Read, never emitted as HTML. */
function withoutInlineComments(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = text.indexOf("<!--", from);
    if (open === -1) return out + text.slice(from);
    // `<!-->` and `<!--->` are complete comments in CommonMark 0.31.
    const short = text.startsWith("<!-->", open) ? 5 : text.startsWith("<!--->", open) ? 6 : 0;
    const end = short > 0 ? { at: open, length: short } : commentEnd(text, open + 4);
    if (end === null) return out + text.slice(from);
    out += text.slice(from, open);
    from = end.at + end.length;
  }
}

/** Where the tag opened at `open` ends: its `>`, outside any quoted attribute value, or -1. */
function tagEnd(text: string, open: number): number {
  let quote = "";
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== "") {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/** The text without its comments and its tags, for what an HTML block still shows. Read, never emitted as HTML. */
function withoutTags(text: string): string {
  const bare = withoutInlineComments(text);
  let out = "";
  let from = 0;
  for (;;) {
    const open = bare.indexOf("<", from);
    const close = open === -1 ? -1 : tagEnd(bare, open);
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

/** The body as the sequence of what a reader sees, in document order. */
function readBody(body: string): Reading[] {
  const seen: Reading[] = [];
  const markdown = (Bun as unknown as { markdown: MarkdownRenderer }).markdown;
  const text = (children: string) => {
    // Raw inline tags show nothing: `<span></span>` is an empty paragraph.
    seen.push({ kind: "text", text: withoutTags(children) });
    return children;
  };
  markdown.render(body, {
    heading: (children, meta) => {
      seen.push({ kind: "heading", level: meta?.level ?? 1, text: withoutTags(children).trim() });
      return children;
    },
    code: children => {
      seen.push({ kind: "code", text: children });
      return children;
    },
    html: children => {
      // In raw HTML an unclosed `<!--` is a comment to the end of the block.
      // GitHub renders a leading `<h2>Pre-PR review</h2>` as a heading, so it is one here too.
      const h = /^\s*<h([1-6])(?:\s[^>]*)?>([\s\S]*?)<\/h\1>/i.exec(children);
      if (h) seen.push({ kind: "heading", level: Number(h[1]), text: withoutTags(h[2]!).trim() });
      const bare = withoutTags(h ? children.slice(h[0].length) : children);
      const open = bare.indexOf("<!--");
      seen.push({ kind: "text", text: open === -1 ? bare : bare.slice(0, open) });
      return children;
    },
    paragraph: text,
    listItem: text,
    // A review written as a table is read through its body cells.
    td: text,
  });
  return seen;
}

/** Each code block's lines, in order. */
function fencedContents(seen: readonly Reading[]): string[][] {
  return seen.flatMap(r => (r.kind === "code" ? [r.text.split("\n")] : []));
}

/**
 * The part of `dev.agentTestCmd` that is the command itself: the text before its first `<`, which opens
 * a placeholder such as `<changed test files>` (#5320). Null when nothing is left, so a value that opens
 * with a placeholder or is blank names no command, and a `prose:` value is a sentence, not one.
 */
export function agentCommandHead(agentTestCommand: string | null | undefined): string | null {
  if (typeof agentTestCommand !== "string" || agentTestCommand.trim().startsWith("prose:")) return null;
  const head = agentTestCommand.split("<")[0]!.trim();
  return head === "" ? null : head;
}

/** One block holding a line with a command and another non-empty line beside it. */
function showsTestOutput(seen: readonly Reading[], commands: readonly string[]): boolean {
  return fencedContents(seen).some(block => {
    const at = block.findIndex(line => commands.some(command => line.includes(command)));
    return at !== -1 && block.some((line, i) => i !== at && line.trim() !== "");
  });
}

/**
 * A review heading with something a reader sees under it, before the next
 * heading of the same or a higher level. A subheading stays inside the
 * section. A comment, a rule, an empty list or quote marker and a link
 * reference definition show nothing, so a section holding only a template's
 * `<!-- paste the findings here -->` says nothing about what the review found.
 */
function showsReview(seen: readonly Reading[]): boolean {
  for (let i = 0; i < seen.length; i++) {
    const h = seen[i]!;
    if (h.kind !== "heading" || !REVIEW_HEADING.test(h.text)) continue;
    for (let j = i + 1; j < seen.length; j++) {
      const next = seen[j]!;
      if (next.kind === "heading") {
        if (next.level <= h.level) break;
        continue;
      }
      if (next.text.trim() !== "") return true;
    }
  }
  return false;
}

/** The name the goal-prediction rule's refusal carries; it is no criterion's id. */
export const GOAL_PREDICTED_RULE_NAME = "GOAL-PREDICTED";

/** A line of an issue body that opens with `Source: goal` (and not `Source: goals` or `goal-x`). */
const GOAL_SOURCE_LINE = /^[ \t]*(?:>[ \t]*)?(?:[-*+][ \t]+)?(?:\*\*|__)?Source:(?:\*\*|__)?[ \t]*goal(?![\w-])/im;

/** Whether some paragraph, list item or cell of the body has a line that opens with `Predicted:`. */
function showsPrediction(seen: readonly Reading[]): boolean {
  return seen.some(r => r.kind === "text" && r.text.split("\n").some(line => /^\s*Predicted:\s*\S/.test(withoutTags(line))));
}

/**
 * The lane goals tracker's root-cause rule (fleetglass #1979 step 2.3, rungate
 * #4940): a fix PR for a `Source: goal` card names the number it should move
 * and by how much. A card's `Predicted:` line stayed on the card in all three
 * goal-2 PRs merged on 2026-12-19 (#4904, #4932, #4934), so the reading that
 * tests the fix's cause had no number to test against.
 */
const GOAL_PREDICTED_RULE: PrePrEvidenceRule = {
  criterion: GOAL_PREDICTED_RULE_NAME,
  recordable: false,
  refuses: () => true,
  missing: pr => {
    const goal: number[] = [];
    for (const issue of pr.closedIssues ?? []) {
      if (typeof issue.body !== "string") {
        return (
          `the body of closed issue #${issue.number} could not be read, so whether it is a \`Source: goal\` ` +
          `card that owes a \`Predicted:\` line was never read. UNMEASURED, not clean.`
        );
      }
      if (GOAL_SOURCE_LINE.test(issue.body.replace(/\r\n?/g, "\n"))) goal.push(issue.number);
    }
    if (goal.length === 0 || showsPrediction(pr.lines)) return null;
    const cards = goal.map(n => `#${n}`).join(", ");
    return (
      `this pull request closes ${cards}, a \`Source: goal\` card, and its body has no line that opens with ` +
      `\`Predicted:\`. Copy the card's \`Predicted:\` line into the body when the card has one; when it has ` +
      `none, write one: the number this change should move, from what to what, and the day it is read.`
    );
  },
};

const RULES: readonly PrePrEvidenceRule[] = [
  {
    criterion: "CRC-A1",
    refuses: () => false,
    missing: pr => {
      if (pr.testCommand === null) return null;
      const wrapper = agentCommandHead(pr.agentTestCommand);
      if (showsTestOutput(pr.lines, wrapper === null ? [pr.testCommand] : [pr.testCommand, wrapper])) return null;
      return (
        `no fenced block holds the test command \`${pr.testCommand}\`` +
        (wrapper === null ? "" : ` or the agent test command \`${wrapper}\``) +
        ` and its output. Paste the command you ran and what it printed into one fenced block (ADR-033 decision 3).`
      );
    },
  },
  {
    criterion: "CRC-A2",
    refuses: pr => PRE_PR_REVIEW_REFUSES && (pr.prePrReviewRefuses?.() ?? true),
    missing: pr =>
      showsReview(pr.lines)
        ? null
        : "no section headed `Pre-PR review` (or `Fresh-context review`) says what the review found. Before " +
          "the pull request opens, have a subagent that did not write the change review the diff, given only " +
          "the diff and the issue, and put its findings, or that it found none, under that heading " +
          "(ADR-033 decision 3).",
  },
  GOAL_PREDICTED_RULE,
];

/**
 * The criteria the pre-PR check has a rule for, read from `RULES` so there is one
 * list (#4178). The run-proof recorder (`scripts/pre-pr-evidence-reading.ts`) reads
 * a pre-PR artefact from merged PRs, so it can record these and no other criterion.
 */
export const PRE_PR_RULE_CRITERIA: readonly string[] = RULES.filter(rule => rule.recordable !== false).map(rule => rule.criterion);


/** One artefact the body is missing: its criterion, the annotation text, and whether it is refused. */
interface PrePrFinding {
  readonly criterion: string;
  readonly text: string;
  readonly refuses: boolean;
}

/**
 * The one judge: what the body is missing, and for each whether it refuses.
 * Empty for a pull request that owes no closing reference, and for one whose
 * files are all under `docs/adr/`, because an ADR shows its dry run instead
 * (decision 3). No files is not an exemption, and neither is a list GitHub cut
 * short or whose total it did not send.
 *
 * `unread` is true when that exemption might apply to files nobody read: every
 * fetched path is under `docs/adr/` (an empty list included) and the list is
 * not known complete. Such a reading is annotated and never refused (ADR-053
 * decision 2). A fetched path outside `docs/adr/` settles that it owes the
 * artefact, whatever the total says.
 */
function findings(pr: PrePrEvidenceInput): PrePrFinding[] {
  if (owesNoClosingReference(pr.changedPaths, pr.author)) return [];
  const everyFileRead = pr.filesTotal === pr.changedPaths.length;
  const adrOnly = pr.changedPaths.every(p => p.startsWith("docs/adr/"));
  if (everyFileRead && pr.changedPaths.length > 0 && adrOnly) return [];
  const unread = !everyFileRead && adrOnly;
  // A body edited in GitHub's web form is stored with CRLF line ends, and a
  // fence marker or a heading followed by `\r` matches neither reader.
  // Both rules then read the one tokenization of the body, as rendered.
  const read = { ...pr, lines: readBody(pr.body.replace(/\r\n?/g, "\n")) };
  return RULES.flatMap(rule => {
    const missing = rule.missing(read);
    if (missing === null) return [];
    const refuses = rule.refuses(pr);
    // #5031: CRC-A2 is on for every project unless its base config turns it off, and then the annotation says so.
    const switchedOff = rule.criterion === "CRC-A2" && PRE_PR_REVIEW_REFUSES && !refuses;
    const note = switchedOff
      ? ` This is an annotation, not a refusal, because the base branch's rungate config sets \`${PRE_PR_REVIEW_SETTING}\` to "off".`
      : "";
    return [
      {
        criterion: rule.criterion,
        text: `${PRE_PR_EVIDENCE_PREFIX} ${rule.criterion} not shown: ${missing}${note}`,
        refuses: refuses && !unread,
      },
    ];
  });
}

/** Every artefact the body is missing, each starting with the prefix and naming its criterion. */
export function prePrEvidenceViolations(pr: PrePrEvidenceInput): string[] {
  return findings(pr).map(f => f.text);
}

/**
 * The violations that refuse: CRC-A2's (ADR-053), when `PRE_PR_REVIEW_REFUSES`
 * is on and the reading is of every changed file or of a path outside
 * `docs/adr/`, and GOAL-PREDICTED's (#4940). The rest of `prePrEvidenceViolations` stays an annotation.
 */
export function prePrEvidenceRefusals(pr: PrePrEvidenceInput): string[] {
  return findings(pr).flatMap(f => (f.refuses ? [f.text] : []));
}
