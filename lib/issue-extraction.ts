/**
 * Reading a goal and its acceptance criteria out of an issue body (#210, #202).
 *
 * `scripts/precompute-goal.ts` replaces two ceremony agents with two regexes
 * run over the raw markdown of a GitHub issue. Both were wrong in the same
 * way, and the shared cause is worth stating before either case:
 *
 *   **The extractor had no model of the document it was reading.** It matched
 *   lines. A line inside a fenced code block, a line under a "Scope" heading,
 *   and a line the harness itself wrote into the issue are all just lines.
 *
 * Two measured instances:
 *
 *  - **#210.** Shipping #209, the criteria list came back as exactly one AC:
 *    ``SC-N: `workflows/ship.js` executes [MARKER-NAME]``. That is an
 *    illustration inside a fenced block showing the SYNTAX of a proposed SC.
 *    Marcus was about to be briefed with one acceptance criterion made
 *    entirely of placeholders, and nothing downstream would have asked.
 *  - **#202.** When a run rescopes an issue for the 6-AC limit it PREPENDS a
 *    blockquote banner, which then becomes the first paragraph and therefore
 *    the goal. Measured on #200: 414 characters describing the split, none
 *    describing the defect. The harness degraded its own input, and only on
 *    the LARGE issues where the goal statement matters most.
 *
 * ## Why this is a module and not twenty lines in the script
 *
 * It was twenty lines in the script, at module top level, so none of it was
 * reachable from a test — which is why both defects were found by reading
 * pipeline output by hand rather than by the suite. The functions here take a
 * string and return a value; every case below is a fixture.
 *
 * ## The direction these are allowed to be wrong in
 *
 * Toward extracting LESS and saying so. A criterion missed costs Discovery
 * writing one, which is the designed path. A criterion invented out of
 * documentation is briefed to an agent as a thing to build.
 */

import { closesFence, fenceOpening, type FenceOpening } from "./markdown-fence";

/**
 * Markers that identify a blockquote as harness-authored metadata rather than
 * the author's prose.
 *
 * Exported and asserted against `workflows/ship.js`'s decompose prompt by
 * `test/issue-extraction.test.ts`, which is the "fails loudly" half: the
 * banner is written by an agent told to use this wording, so a change to the
 * instruction and no change here turns the suite red instead of silently
 * handing the banner back as a goal (#202).
 *
 * A leading blockquote carrying NONE of these is kept. That is the positive
 * control, and it is the whole difficulty of the case: a parser that
 * discarded every leading blockquote would pass the banner cases for free and
 * lose the goal of any issue whose author opens with a quote.
 */
export const HARNESS_BANNER_MARKERS = [
  "Rescoped to Phase",
  "Sub-issues:",
] as const;

/**
 * Line prefixes that make a leading paragraph harness-written front matter.
 *
 * Found by this change rather than reported: `test/fixtures/github/issue-48.json`
 * is a sub-issue, sub-issue bodies open with `Parent: #47`, and the old regex
 * took the first paragraph. So **every decomposed run has briefed its agent
 * with the goal "Parent: #N"** — eleven characters of cross-reference. Same
 * defect as #202's banner, one producer earlier and far more frequent: the
 * banner fires only on a rescope, this fires on every sub-issue.
 *
 * `workflows/ship.js`'s decompose step is told to write both lines, and
 * `test/issue-extraction.test.ts` asserts they are still in that prompt.
 *
 * A paragraph is skipped only when EVERY line in it is one of these and short.
 * An author writing a sentence that begins "Spec: the contract says…" keeps
 * their goal.
 */
export const HARNESS_PREAMBLE_MARKERS = [
  "Parent: #",
  "Spec: ",
] as const;

/** Above this, a line is prose that happens to start with a marker. */
const MAX_PREAMBLE_LINE_CHARS = 120;

/** A goal shorter than this is a failed extraction, not a terse author. */
export const MIN_GOAL_CHARS = 40;

/**
 * The one exit code every refusal in `scripts/precompute-goal.ts` routes
 * through, per `.claude/rules/checks-must-be-able-to-fail.md`. Declared once
 * so the test can build a mutant copy of the script with it set to `0` and
 * watch the refusals stop refusing.
 *
 * Not `1`: `1` is the usage error the script already exits with for missing
 * arguments, and a caller that cannot tell "you called me wrong" from "this
 * issue cannot be read" learns nothing from either.
 */
export const GOAL_REFUSE_EXIT = 3;

export interface GoalReading {
  /** The goal paragraph, or null when nothing usable was left. */
  goal: string | null;
  /** Non-null when the body yielded no goal a brief could be written from. */
  refusal: string | null;
  /** True when a harness banner was recognised and stepped over. */
  skippedBanner: boolean;
}

/** One criterion with the id it states for itself, or `null` when it states no single one. */
export interface CriterionEntry {
  id: string | null;
  text: string;
}

export interface CriteriaReading {
  criteria: string[];
  /**
   * The same list as `criteria`, each with its id as a field (#4344), so no
   * later step reads an id out of the text. A line with no single id is kept
   * with `id: null`, never dropped: prove.js reads it as unmeasured.
   */
  entries: CriterionEntry[];
  /** Where they came from, so "none found" can say which question it answered. */
  source: "success-criteria-section" | "none";
  /** Non-null when what was found cannot be briefed — see `isPlaceholder`. */
  refusal: string | null;
  /**
   * List lines in the section that open with a criterion id and were NOT read as
   * a criterion (`- SC-2 — text`, `1. SC-2: text`). Each is owed and unreadable:
   * a shape the reader does not know must never drop silently (#4352).
   */
  unread: string[];
}

/**
 * Blank out code so a line inside it cannot be read as content.
 *
 * Lines are REPLACED with empty lines rather than removed: every caller below
 * reasons about headings and ordering, and silently renumbering the document
 * would make a section boundary land somewhere else than the author put it.
 *
 * Indented code is only recognised outside a list. Four-space indentation is
 * also how a nested checkbox is written, and `- [ ] SC-2` nested under a
 * bullet is an acceptance criterion in every issue in this repo — treating it
 * as code would delete real criteria to catch a rare fake one, which is the
 * wrong direction for this module to be wrong in.
 */
export function stripCodeBlocks(body: string): string {
  const lines = String(body ?? "").split("\n");
  const out: string[] = [];
  let fence: FenceOpening | null = null;
  let inList = false;

  for (const line of lines) {
    if (fence !== null) {
      // A closing fence is the same character, at least as long, alone on its
      // line — `lib/markdown-fence.ts`'s rule (#2135). Anything else is
      // content. Three spaces at most, because four is indented code here.
      out.push("");
      if ((fenceOpening(line)?.indent ?? 4) <= 3 && closesFence(line, fence)) fence = null;
      continue;
    }

    const open = fenceOpening(line);
    if (open !== null && open.indent <= 3) {
      fence = open;
      out.push("");
      continue;
    }

    if (line.trim() === "") {
      // A blank line does not close a list: an indented item after one is still
      // nested (CommonMark). Only a non-indented, non-list line does (below).
      out.push(line);
      continue;
    }

    // Indentation is checked BEFORE the list marker, and only outside a list.
    // An indented bullet is a nested list item when a list is open and an
    // indented code block when one is not, and the two are the same bytes —
    // the only thing that tells them apart is what came before.
    if (!inList && /^(?: {4,}|\t)/.test(line)) {
      out.push("");
      continue;
    }

    if (/^\s*(?:[-*+]|\d+[.)])\s/.test(line)) {
      inList = true;
      out.push(line);
      continue;
    }

    if (!/^\s/.test(line)) inList = false;
    out.push(line);
  }

  return out.join("\n");
}

/** `## Heading` → its level, or 0 for a line that is not a heading. */
function headingLevel(line: string): number {
  const m = line.match(/^(#{1,6})\s+\S/);
  return m ? m[1]!.length : 0;
}

/**
 * The lines under the Success Criteria heading, or null when there is none.
 *
 * Ends at the next heading of the SAME OR HIGHER level, so a `### Phase 2`
 * subsection inside the criteria is kept and the next `## Acceptance` is not.
 */
export function successCriteriaSection(body: string): string | null {
  const lines = String(body ?? "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const level = headingLevel(lines[i]!);
    if (!level) continue;
    if (!/^#{1,6}\s+success\s+criteria\b/i.test(lines[i]!)) continue;
    const taken: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const nextLevel = headingLevel(lines[j]!);
      if (nextLevel > 0 && nextLevel <= level) break;
      taken.push(lines[j]!);
    }
    return taken.join("\n");
  }
  return null;
}

/**
 * Is this criterion made of placeholders rather than of a requirement?
 *
 * `SC-N`, `[MARKER-NAME]` and `<thing>` are how this repo writes a TEMPLATE.
 * An AC list consisting of them is the #210 reading exactly, and it reached
 * the point of being briefed.
 */
export function isPlaceholder(text: string): boolean {
  const s = String(text ?? "").trim();
  if (!s) return true;
  // SC- followed by anything that is not a digit: SC-N, SC-X, SC-NNN.
  if (/\bSC-(?![0-9])[A-Za-z]/.test(s) && !/\bSC-A\d/.test(s)) return true;
  // A bracketed ALL-CAPS slug, which is this repo's template notation.
  if (/\[[A-Z][A-Z0-9_-]{2,}\]/.test(s)) return true;
  // An angle-bracketed placeholder that is not an HTML tag or an email.
  if (/<[a-z][a-z0-9 _-]*>/i.test(s) && !/<\/|@/.test(s)) return true;
  if (/\b(?:TBD|TODO|FIXME|XXX)\b/.test(s)) return true;
  return false;
}

/**
 * Acceptance criteria, from the Success Criteria section only.
 *
 * **Section-scoped, not body-scoped.** The ship skill's own contract says
 * "all lines matching `- [ ] SC-` … under '## Success Criteria'"; the regex
 * it replaced ignored the heading and matched the whole document, so a
 * checklist under "Scope" or "Open questions" was silently promoted to an
 * acceptance criterion (#210).
 *
 * **No section is `[]`, not a refusal.** Most issues in this repo have none,
 * and Discovery authoring the ACs is the designed path. The refusal is for
 * criteria that were found and cannot be briefed.
 */
export function extractSuccessCriteria(body: string): CriteriaReading {
  const section = successCriteriaSection(stripCodeBlocks(body));
  if (section === null) {
    return { criteria: [], entries: [], source: "none", refusal: null, unread: [] };
  }

  const criteria: string[] = [];
  // `SC-` is required, not decorative. The old pattern's `|.+` branch made
  // every `- [ ]` line qualify, so the prefix tested nothing.
  // A bullet is a criterion when it is a checkbox, or when it opens with an id
  // and a colon (`- SC-2: text`), so a plain bullet beside checkboxes is owed too.
  const line = /^[ \t]*[-*+][ \t]*(?:\[[ xX]\][ \t]*|(?=\**[A-Za-z][A-Za-z0-9]*-[A-Za-z]*\d+(?:\.\d+)*\**:))(\S.*)$/gm;
  let m: RegExpExecArray | null;
  while ((m = line.exec(section)) !== null) {
    const text = m[1]!.trim();
    if (text) criteria.push(text);
  }
  // Fail closed: a list line that opens with an id and was not read above is owed
  // and unreadable, never dropped. Only a line that OPENS with the id (after the
  // marker, an optional checkbox and bold marks) counts, so a bullet that merely
  // cites an id mid-sentence stays prose.
  const unread: string[] = [];
  const listLine = /^\s*(?:[-*+]\s*|\d+[.)]\s+)(?:\[[ xX]\]\s*)?(\S.*)$/;
  const idHead = /^\**[A-Za-z][A-Za-z0-9]*-[A-Za-z]*\d+(?:\.\d+)*\b/;
  const idDeclaration = /^[ \t]*\**[A-Za-z][A-Za-z0-9]*-[A-Za-z]*\d+(?:\.\d+)*\**[ \t]*[:\-–—]/;
  // What follows the blockquote marks (`>`, nested or spaced) or the heading marks
  // (`#` to `######` and a space) that open a line, with the heading allowed inside a quote.
  const quoteOrHeadingBody = /^[ \t]*(?:(?:>[ \t]*)+(?:#{1,6}[ \t]+)?|#{1,6}[ \t]+)(.*)$/;
  // Headings and quotes are ordinary structure in a section (`### Part-1: Parser`,
  // `> Re-2: see above`), far more than bare lines are, so inside them only an
  // all-capitals prefix (`SC-`, `AC-`, `CRC-`) is an id; a capitalised word is prose.
  const quotedIdHead = /^\**[A-Z][A-Z0-9]*-[A-Z]*\d+(?:\.\d+)*\b/;
  const quotedIdDeclaration = /^[ \t]*\**[A-Z][A-Z0-9]*-[A-Z]*\d+(?:\.\d+)*\**[ \t]*[:\-–—]/;
  for (const raw of section.split("\n").map((l) => l.replace(/\r$/, ""))) {
    const lm = listLine.exec(raw);
    if (!lm) {
      // A non-list line is prose unless an id opens it and a colon or dash follows
      // at once (`SC-2: text`, `**SC-2** — text`): that is a criterion declaration.
      if (idDeclaration.test(raw)) { unread.push(raw.trim()); continue; }
      // The same line inside a blockquote (`> SC-2: text`, `> - SC-2: text`) or as a
      // heading (`#### SC-2: text`). `line` reads neither, so one that declares an id
      // is owed and unreadable (#4664).
      const inner = quoteOrHeadingBody.exec(raw);
      if (inner) {
        const rest = inner[1]!;
        const innerList = listLine.exec(rest);
        if (innerList ? quotedIdHead.test(innerList[1]!) : quotedIdDeclaration.test(rest)) unread.push(raw.trim());
      }
      continue;
    }
    if (!idHead.test(lm[1]!)) continue;
    if (line.test(raw)) { line.lastIndex = 0; continue; }
    line.lastIndex = 0;
    unread.push(raw.trim());
  }

  if (criteria.length === 0) {
    return { criteria, entries: [], source: "success-criteria-section", refusal: null, unread };
  }

  const fake = criteria.filter(isPlaceholder);
  if (fake.length === criteria.length) {
    return {
      criteria: [],
      entries: [],
      source: "success-criteria-section",
      unread,
      refusal:
        `every acceptance criterion read from this issue is a placeholder — ` +
        `${JSON.stringify(fake)}. Briefing an agent with a criterion made of ` +
        `placeholders is worse than briefing it with none, because Discovery ` +
        `writes criteria when there are none and accepts these when there are (#210).`,
    };
  }

  return { criteria, entries: criteria.map(criterionEntry), source: "success-criteria-section", refusal: null, unread };
}

/**
 * The id a criterion line states for itself: its first token, whole
 * (`SC-12`, `AC-2.1`), when that token is followed by a colon, with the
 * author's bold markers allowed. A line that opens with a list of ids, or that
 * carries a second `ID:` clause, states no single id and reads `null`:
 * handing out the first would drop the rest from what is owed a PASS.
 */
export function criterionEntry(text: string): CriterionEntry {
  const head = /^\**([A-Za-z][A-Za-z0-9]*-[A-Za-z]*\d+(?:\.\d+)*)\**:/.exec(text);
  const second = head && /[\s;,.(]\**[A-Za-z][A-Za-z0-9]*-[A-Za-z]*\d+(?:\.\d+)*\**:/.test(text.slice(head[0].length));
  return { id: head && !second ? head[1]! : null, text };
}

/** Does this blockquote carry a marker that makes it harness metadata? */
function isHarnessBanner(block: string): boolean {
  return HARNESS_BANNER_MARKERS.some(marker => block.includes(marker));
}

/**
 * The goal paragraph: the first prose paragraph the author wrote.
 *
 * Steps over a leading blockquote ONLY when it carries a harness banner
 * marker, so an author who opens with a quote keeps their goal (#202 AC-3 —
 * the parser has to be correct for prose it did not write, because consumer
 * repos have their own conventions).
 */
export function extractGoal(body: string, title: string): GoalReading {
  const stripped = stripCodeBlocks(body);
  const lines = stripped.split("\n");
  let i = 0;
  let skippedBanner = false;

  const skipBanner = () => {
    while (i < lines.length && lines[i]!.trim() === "") i++;
    if (i >= lines.length || !/^\s*>/.test(lines[i]!)) return false;
    const start = i;
    while (i < lines.length && (/^\s*>/.test(lines[i]!) || lines[i]!.trim() === "")) {
      // A blank line ends the quote unless the next line resumes it.
      if (lines[i]!.trim() === "" && !/^\s*>/.test(lines[i + 1] ?? "")) break;
      i++;
    }
    const block = lines.slice(start, i).join("\n");
    if (isHarnessBanner(block)) return true;
    i = start; // the author's own quote — keep it
    return false;
  };

  if (skipBanner()) skippedBanner = true;

  /** The next paragraph's lines, without consuming them. */
  const peekParagraph = (from: number): { lines: string[]; next: number } => {
    let k = from;
    while (k < lines.length && lines[k]!.trim() === "") k++;
    const taken: string[] = [];
    for (; k < lines.length; k++) {
      if (lines[k]!.trim() === "") break;
      if (headingLevel(lines[k]!) > 0) break;
      taken.push(lines[k]!);
    }
    return { lines: taken, next: k };
  };

  // Step over harness front matter the same way, and for the same reason. A
  // paragraph counts only if EVERY line is a short marker line, so prose that
  // opens with one of the words is kept.
  for (;;) {
    const { lines: para, next } = peekParagraph(i);
    if (para.length === 0) break;
    const allMetadata = para.every(
      l =>
        l.trim().length <= MAX_PREAMBLE_LINE_CHARS &&
        HARNESS_PREAMBLE_MARKERS.some(marker => l.trim().startsWith(marker)),
    );
    if (!allMetadata) break;
    skippedBanner = true;
    i = next;
  }

  const paragraph = peekParagraph(i).lines;
  const goal = paragraph.join("\n").trim();

  if (!goal) {
    return {
      goal: null,
      skippedBanner,
      refusal:
        `this issue body yielded no goal paragraph${skippedBanner ? " after its harness banner" : ""} — ` +
        `the title alone is not a problem statement, and a brief written from it would ` +
        `describe the work by its name rather than by what is wrong (#202).`,
    };
  }

  if (goal.length < MIN_GOAL_CHARS) {
    return {
      goal: null,
      skippedBanner,
      refusal:
        `the goal paragraph read from this issue is ${goal.length} characters, under the ` +
        `${MIN_GOAL_CHARS} a problem statement needs — ${JSON.stringify(goal)}. A short goal and a ` +
        `missing goal are not the same state, and neither is a goal (#202).`,
    };
  }

  return { goal, refusal: null, skippedBanner };
}
