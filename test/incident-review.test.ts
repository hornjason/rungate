/**
 * An incident review asks which layer should have caught it, and a review that
 * was run answers it (#1666).
 *
 * The template is `docs/guides/INCIDENT-REVIEW.md`. Reviews live in
 * `docs/incidents/`. The layers are the spec's own `### Layer` headings in
 * `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, read here rather than restated, so
 * a layer the spec adds or renames reddens the template until it agrees.
 *
 * "A template nobody has run is a document, not a practice" (the issue), so
 * this refuses an empty `docs/incidents/`, and refuses any review whose
 * sections are blank or whose layer answer names no layer the spec has.
 *
 * The risky paths are named in `.claude/rules/incident-cases.md`. Each one
 * named in the tree must exist, so a rename that strands the list reddens it,
 * and `ALWAYS_HIGH_PREFIXES` (the CI-workflow floor in `lib/risk-tier.ts`)
 * must be among them.
 *
 * Every checker below is a pure function over text, and each has planted
 * negative cases beside the reading of the real tree, so a checker that
 * stopped refusing is seen to stop.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ALWAYS_HIGH_PREFIXES } from "../lib/risk-tier";

const ROOT = join(import.meta.dir, "..");
const SPEC = join(ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md");
const GUIDE = join(ROOT, "docs", "guides", "INCIDENT-REVIEW.md");
const REVIEWS = join(ROOT, "docs", "incidents");
const RULE = join(ROOT, ".claude", "rules", "incident-cases.md");

const LAYER_QUESTION = "Which layer should have caught it";

/** `### Layer 1 — before the PR` → `Layer 1 — before the PR`, in spec order. */
function specLayers(spec: string): string[] {
  return [...readReview(spec).prose.matchAll(/^### (Layer [0-9/]+ — .+?)\s*$/gm)].map((m) => m[1]);
}

/** The `- **Layer … — …**` entries of the guide's layer list, in order. */
function guideLayers(guide: string): string[] {
  return [...readReview(guide).prose.matchAll(/^- \*\*(Layer [0-9/]+ — .+?)\*\*/gm)].map((m) => m[1]);
}

/** The body of the guide's first ```markdown fence: the skeleton a review copies. */
function templateSkeleton(guide: string): string | null {
  const fence = readReview(guide).fences.find((f) => f.info === "markdown");
  return fence ? fence.body + "\n" : null;
}

/** `s` without its closed `<!-- … -->` comments, found one at a time so a join across a removal is seen again. */
function withoutClosedComments(s: string): string {
  let out = s;
  for (;;) {
    const a = out.indexOf("<!--");
    const b = a < 0 ? -1 : out.indexOf("-->", a + 4);
    if (b < 0) return out;
    out = out.slice(0, a) + out.slice(b + 3);
  }
}

/** What the one reader makes of a review: its title, header-table rows and `## ` sections. */
interface Reading {
  /** The first `# ` line outside a fence and before the first `## ` heading, trimmed; null when there is none. */
  title: string | null;
  /** `## ` headings outside fences, in order. */
  headings: string[];
  /** Heading → what is under it, up to the next `## ` heading outside a fence (first of a heading wins). */
  sections: Map<string, { body: string; text: string; prose: string }>;
  /** `| label | value |` rows before the first `## ` heading and outside fences: the header table, not a section body. */
  rows: Map<string, string>;
  /** Every line outside a fence, joined, except the title and `## ` heading lines: what a line-pattern read of the body should see. */
  prose: string;
  /** Labels that head more than one header-table row. */
  dupRows: string[];
  /** Each fence's info string and body (its lines, without the fence lines). */
  fences: { info: string; body: string }[];
}

/**
 * The one reader of fence lines in this file. A fence opens on a
 * line of three or more backticks and closes on a line of only backticks, at
 * least as many, with trailing whitespace allowed (CommonMark); an unclosed
 * fence runs to the end. Backtick and tilde fences are both read; a heading may be indented up to three spaces. A `# `, `## ` or table line inside one is not read.
 * A leading `---` front-matter block is skipped, so a `#` comment in it is not the title.
 * `specLayers`, `guideLayers` and `templateSkeleton` read the spec and the guide
 * through it too, so a layer-looking line inside a fence is not a layer.
 *
 * `body` keeps a section's fence lines and text, so a section holding only a
 * log excerpt is answered; `text` drops the fence lines, so an empty fence is
 * not. `prose` is only what lies outside fences, for a reader that wants no
 * fenced example.
 */
function readReview(doc: string): Reading {
  const reading: Reading = { title: null, headings: [], sections: new Map(), rows: new Map(), prose: "", fences: [], dupRows: [] };
  const prose: string[] = [];
  let cur: { info: string; body: string[] } | null = null;
  let fence = 0; // length of the open fence's markers; 0 when none is open
  let mark = ""; // the open fence's marker character, a backtick or a tilde
  let open: { heading: string; body: string[]; text: string[]; prose: string[] } | null = null;
  const close = () => {
    if (open && open.heading && !reading.sections.has(open.heading)) {
      reading.sections.set(open.heading, { body: open.body.join("\n").trim(), text: open.text.join("\n").trim(), prose: open.prose.join("\n").trim() });
    }
    open = null;
  };
  let comment = false; // inside an HTML comment that spans lines
  let front = false; // inside a leading `---` front-matter block
  let first = true;
  for (const raw of doc.split("\n")) {
    let line = raw.replace(/\r$/, "").replace(/^\uFEFF/, "");
    if (first && line.trim() === "") continue; // blank lines (and a BOM) may precede the front matter
    if (first && line === "---") {
      front = true;
      first = false;
      continue;
    }
    first = false;
    if (front) {
      if (line === "---") front = false;
      continue;
    }
    const ticks = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const closes = ticks !== null && fence > 0 && ticks[1][0] === mark && ticks[1].length >= fence && ticks[2].trim() === "";
    const opens = ticks !== null && fence === 0 && !(ticks[1][0] === "`" && ticks[2].includes("`"));
    if (opens || closes) {
      fence = opens ? ticks![1].length : 0;
      mark = opens ? ticks![1][0] : "";
      if (opens) cur = { info: ticks![2].trim(), body: [] };
      else if (cur) {
        reading.fences.push({ info: cur.info, body: cur.body.join("\n") });
        cur = null;
      }
      open?.body.push(line);
      continue;
    }
    if (fence > 0) {
      cur?.body.push(line);
      open?.body.push(line);
      open?.text.push(line);
      continue;
    }
    // An HTML comment renders as nothing: what is inside one is not a heading, a title or a row.
    let visible = line;
    if (comment) {
      const end = visible.indexOf("-->");
      if (end < 0) continue;
      comment = false;
      visible = visible.slice(end + 3);
    }
    visible = withoutClosedComments(visible);
    const startOpen = visible.indexOf("<!--");
    if (startOpen >= 0) {
      comment = true;
      visible = visible.slice(0, startOpen);
    }
    if (visible !== line && visible.trim() === "") continue;
    line = visible;
    const h2 = /^ {0,3}##(?:[ \t]+(.*))?$/.exec(line);
    if (h2 && !line.trimStart().startsWith("###")) {
      close();
      const heading = (h2[1] ?? "").trim();
      if (heading) reading.headings.push(heading);
      open = { heading, body: [], text: [], prose: [] };
      continue;
    }
    const title = /^ {0,3}#(?:[ \t]+(.*))?$/.exec(line);
    if (title && reading.title === null && open === null) {
      reading.title = (title[1] ?? "").trim();
      continue;
    }
    prose.push(line);
    open?.body.push(line);
    open?.text.push(line);
    open?.prose.push(line);
    if (open !== null) continue; // header-table rows live before the first `## `
    const row = /^\|([^|\n]*)\|([^|\n]*)(?:\|.*)?$/.exec(line); // a third cell is allowed; the value is the second
    if (row) {
      const label = row[1].trim();
      if (label && !/^-+$/.test(label)) {
        if (reading.rows.has(label)) reading.dupRows.push(label);
        else reading.rows.set(label, row[2].trim());
      }
    }
  }
  close();
  if (cur) reading.fences.push({ info: cur.info, body: cur.body.join("\n") }); // unclosed: runs to the end
  reading.prose = prose.join("\n");
  return reading;
}

/** `## ` headings of a markdown document, outside fences. */
const sectionHeadings = (doc: string): string[] => readReview(doc).headings;

/** The text under a `## ` heading, fences kept, trimmed; null when there is no such heading. */
const sectionBody = (doc: string, heading: string): string | null => readReview(doc).sections.get(heading)?.body ?? null;

/** `| label | value |` rows outside fences, label → value. */
const tableRows = (doc: string): Map<string, string> => readReview(doc).rows;

/** `<https://…>` or `<a@b.c>`: a link is an answer, not a placeholder. */
const AUTOLINK = /^<(?:(?:https?|ftp|mailto|file):[^\s<>]+|[^\s<>@]+@[^\s<>]+)>[.:]?$/i;

/**
 * Blank, or only a stub such as `TBD`, `TODO`, `?` or `<TBD>`, however it is
 * dressed (`**TBD**`, `- TBD`, `> TBD`): either way it answers nothing. Takes
 * fence-free text, which is what the reader's `text` is.
 */
function unanswered(text: string): boolean {
  // An HTML comment renders as nothing, however many lines it spans or whether it closes.
  const withoutClosed = withoutClosedComments(text);
  const open = withoutClosed.indexOf("<!--");
  const shown = open < 0 ? withoutClosed : withoutClosed.slice(0, open);
  return shown.split("\n").every((line) => {
    const bare = line
      .trim()
      .replace(/^(?:(?:[-*+>]|\d+[.)])\s*)+/, "")
      .replace(/[*_~`]/g, "")
      .trim()
      .replace(/^[[(]\s*(.*?)\s*[\])]$/, "$1"); // `[TBD]` and `(TBD)` are stubs as well
    return (/^<[^<>]*>[.:]?$/.test(bare) && !AUTOLINK.test(bare)) || /^(?:tbd|tba|todo|fixme|\?+|\.{3}|…)?[.:]?$/i.test(bare);
  });
}

/** The skeleton's own `<…>` placeholders, so `Array<string>` in a review is not one. */
function placeholders(skeleton: string): string[] {
  return [...new Set([...skeleton.matchAll(/<[^>\n]+>/g)].map((m) => m[0]))];
}

/**
 * Why a review fails the template, or [] when it answers all of it.
 *
 * Every `## ` section and every table row the skeleton has must be present
 * and non-blank, and none of the skeleton's placeholders may be left anywhere,
 * including the title. The layer answer must open with `**<a spec layer>**`
 * and go on to give a reason, so "a layer", "the AI review, probably" and a
 * bare label do not pass.
 */
function reviewViolations(review: string, skeleton: string, layers: string[]): string[] {
  const out: string[] = [];
  const read = readReview(review);
  const left = placeholders(skeleton);
  // A skeleton placeholder is reported once, as left in, not again as blank.
  const blank = (text: string) => unanswered(text) && !left.includes(text.trim());
  if (read.title === null) out.push("missing title");
  else if (blank(read.title)) out.push("blank title");
  for (const heading of sectionHeadings(skeleton)) {
    const section = read.sections.get(heading);
    if (read.headings.filter((h) => h === heading).length > 1) out.push(`duplicate section: ${heading}`);
    else if (section === undefined) out.push(`missing section: ${heading}`);
    else if (blank(section.text)) out.push(`blank section: ${heading}`);
  }
  for (const label of tableRows(skeleton).keys()) {
    const value = read.rows.get(label);
    if (read.dupRows.includes(label)) out.push(`duplicate table row: ${label}`);
    else if (value === undefined) out.push(`missing table row: ${label}`);
    else if (blank(value)) out.push(`blank table row: ${label}`);
  }
  for (const p of left) if (review.includes(p)) out.push(`placeholder left in: ${p}`);
  const answer = read.sections.get(LAYER_QUESTION);
  if (answer?.text) {
    // The bold label may end the sentence: `**Layer 2 — AI review on every PR.**`
    // It opens the answer itself, not a fence holding one.
    const named = answer.body.startsWith("**") ? answer.text.match(/^\*\*(Layer [0-9/]+ — .+?)[.:]?\*\*(.*)/s) : null;
    if (!named) out.push(`the layer answer does not open with a bold layer name`);
    else if (!layers.includes(named[1])) out.push(`the layer answer names no spec layer: ${named[1]}`);
    else if (unanswered(named[2])) out.push(`the layer answer gives no reason`);
  }
  return out;
}

/** The first backticked path of each list item under `## The risky paths`. */
function riskyPaths(rule: string): string[] {
  const body = readReview(rule).sections.get("The risky paths")?.prose;
  if (body === undefined) return [];
  return [...body.matchAll(/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+`([^`]+)`/gm)].map((m) => m[1].replace(/\/$/, ""));
}

/** Every markdown file under docs/incidents/, in subfolders too, whatever the case of its `.md` or `.markdown` extension. */
const reviewFiles = (): string[] =>
  existsSync(REVIEWS)
    ? (readdirSync(REVIEWS, { recursive: true }) as string[]).filter((f) => /\.(?:md|markdown)$/i.test(f)).sort()
    : [];

describe("IR: the incident review template asks which layer should have caught it (#1666)", () => {
  test("IR-1: the spec's layer headings are readable, so the agreement below is not over an empty list", () => {
    const layers = specLayers(readFileSync(SPEC, "utf8"));
    expect(layers.length).toBeGreaterThanOrEqual(5);
    expect(layers[0]).toBe("Layer 1 — before the PR");
  });

  test("IR-2: the template asks the layer question and lists exactly the spec's layers", () => {
    expect(existsSync(GUIDE)).toBe(true);
    const guide = readFileSync(GUIDE, "utf8");
    const skeleton = templateSkeleton(guide);
    expect(skeleton).not.toBeNull();
    expect(sectionHeadings(skeleton!)).toContain(LAYER_QUESTION);
    expect(guideLayers(guide)).toEqual(specLayers(readFileSync(SPEC, "utf8")));
  });

  test("IR-3: at least one review has been run, because a template nobody ran is a document", () => {
    expect(reviewFiles().length).toBeGreaterThanOrEqual(1);
  });

  test("IR-4: every review answers every section of the template, and names a spec layer", () => {
    const skeleton = templateSkeleton(readFileSync(GUIDE, "utf8")) ?? "";
    // The view itself, so a skeleton the readers stopped parsing is not an empty pass.
    expect(sectionHeadings(skeleton).length).toBeGreaterThanOrEqual(4);
    expect([...tableRows(skeleton).keys()]).toEqual(["Found", "Caused by", "Fixed by", "Case row"]);
    expect(placeholders(skeleton).length).toBeGreaterThanOrEqual(5);
    const layers = specLayers(readFileSync(SPEC, "utf8"));
    const failing: Record<string, string[]> = {};
    for (const f of reviewFiles()) {
      const v = reviewViolations(readFileSync(join(REVIEWS, f), "utf8"), skeleton, layers);
      if (v.length) failing[f] = v;
    }
    expect(failing).toEqual({});
  });

  test("IR-5: the risky paths are named, each exists, and the CI-workflow floor is among them", () => {
    const named = riskyPaths(readFileSync(RULE, "utf8"));
    expect(named.length).toBeGreaterThanOrEqual(1);
    expect(named.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
    for (const prefix of ALWAYS_HIGH_PREFIXES) expect(named).toContain(prefix.replace(/\/$/, ""));
  });
});

describe("IR: each checker refuses what it exists to refuse (planted inputs)", () => {
  const layers = ["Layer 1 — before the PR", "Layer 2 — AI review on every PR"];
  const skeleton =
    `# <title>\n\n| | |\n|---|---|\n| Found | <when> |\n\n## What broke\n\n<what>\n\n` +
    `## ${LAYER_QUESTION}\n\n**<layer>.** <why>\n`;
  const good =
    `# A thing broke\n\n| | |\n|---|---|\n| Found | 2026-10-28 |\n\n## What broke\n\nA thing, typed Array<string>.\n\n` +
    `## ${LAYER_QUESTION}\n\n**Layer 2 — AI review on every PR.** Because.\n`;

  test("IR-6: a complete review passes, so the refusals below are not refusing everything", () => {
    expect(reviewViolations(good, skeleton, layers)).toEqual([]);
    // A section whose only content is a fenced excerpt is answered, not blank.
    const fenced = good.replace("A thing, typed Array<string>.", "```\nerror: 401\n```");
    expect(reviewViolations(fenced, skeleton, layers)).toEqual([]);
  });

  test("IR-7: a blank, missing or placeholder section, title or table row is refused", () => {
    expect(reviewViolations(good.replace("A thing, typed Array<string>.", ""), skeleton, layers)).toEqual([
      "blank section: What broke",
    ]);
    expect(reviewViolations(good.replace("## What broke", "## Something else"), skeleton, layers)).toEqual([
      "missing section: What broke",
    ]);
    expect(reviewViolations(good.replace("A thing broke", "<title>"), skeleton, layers)).toEqual([
      "placeholder left in: <title>",
    ]);
    expect(reviewViolations(good.replace("| 2026-10-28 |", "|  |"), skeleton, layers)).toEqual([
      "blank table row: Found",
    ]);
    expect(reviewViolations(good.replace("| Found | 2026-10-28 |\n", ""), skeleton, layers)).toEqual([
      "missing table row: Found",
    ]);
    // A stub answers nothing, the same as a blank.
    expect(reviewViolations(good.replace("A thing, typed Array<string>.", "TBD"), skeleton, layers)).toEqual([
      "blank section: What broke",
    ]);
    expect(reviewViolations(good.replace("| 2026-10-28 |", "| todo. |"), skeleton, layers)).toEqual([
      "blank table row: Found",
    ]);
    // So does a fence with nothing, or only a stub, inside it.
    for (const fence of ["```\n```", "```\nTBD\n```"]) {
      expect(reviewViolations(good.replace("A thing, typed Array<string>.", fence), skeleton, layers)).toEqual([
        "blank section: What broke",
      ]);
    }
    // The header's blank row still reads as blank when a later row repeats the label. That later row
    // is not read at all, which IR-9's tableRows assertion is what guards.
    const later = `${good.replace("| 2026-10-28 |", "|  |")}\n| | |\n|---|---|\n| Found | 2026-10-28 |\n`;
    expect(reviewViolations(later, skeleton, layers)).toEqual(["blank table row: Found"]);
  });

  test("IR-8: a layer answer that names no spec layer, has no bold label, or gives no reason is refused", () => {
    const unknown = good.replace("Layer 2 — AI review on every PR", "Layer 9 — wishful thinking");
    expect(reviewViolations(unknown, skeleton, layers)).toEqual([
      "the layer answer names no spec layer: Layer 9 — wishful thinking",
    ]);
    const vague = good.replace("**Layer 2 — AI review on every PR.**", "Probably the AI review.");
    expect(reviewViolations(vague, skeleton, layers)).toEqual([
      "the layer answer does not open with a bold layer name",
    ]);
    expect(reviewViolations(good.replace(" Because.", ""), skeleton, layers)).toEqual([
      "the layer answer gives no reason",
    ]);
    expect(reviewViolations(good.replace(" Because.", " TBD"), skeleton, layers)).toEqual([
      "the layer answer gives no reason",
    ]);
    expect(reviewViolations(good.replace(" Because.", "\n\n```\n```"), skeleton, layers)).toEqual([
      "the layer answer gives no reason",
    ]);
  });

  test("IR-10: a blank or missing title is refused, not only a title left as the skeleton's placeholder", () => {
    for (const blank of ["#", "# ", "#   "]) {
      expect(reviewViolations(good.replace("# A thing broke", blank), skeleton, layers)).toEqual(["blank title"]);
    }
    expect(reviewViolations(good.replace("# A thing broke\n", ""), skeleton, layers)).toEqual(["missing title"]);
    // A `# ` line inside a fence is not the title, and `##` is not a title.
    expect(reviewViolations(good.replace("# A thing broke", "```\n# A thing broke\n```"), skeleton, layers)).toEqual([
      "missing title",
    ]);
    // The header table now sits under a heading, so it is no longer the header table.
    expect(reviewViolations(good.replace("# A thing broke", "## A thing broke"), skeleton, layers)).toEqual([
      "missing title",
      "missing table row: Found",
    ]);
  });

  test("IR-11: an angle-bracket or decorated stub answers nothing, in a section, a row, the title or a reason", () => {
    const body = "A thing, typed Array<string>.";
    for (const stub of ["<TBD>", "<what happened>", "**TBD**", "- TBD", "* todo", "> TBD", "_TBD_", "`TBD`", "1. TBD", "<TBD>\n- TBD"]) {
      expect(reviewViolations(good.replace(body, stub), skeleton, layers)).toEqual(["blank section: What broke"]);
      expect(reviewViolations(good.replace("| 2026-10-28 |", `| ${stub.split("\n")[0]} |`), skeleton, layers)).toEqual([
        "blank table row: Found",
      ]);
      expect(reviewViolations(good.replace("# A thing broke", `# ${stub.split("\n")[0]}`), skeleton, layers)).toEqual([
        "blank title",
      ]);
      expect(reviewViolations(good.replace(" Because.", ` ${stub}`), skeleton, layers)).toEqual([
        "the layer answer gives no reason",
      ]);
    }
    // An empty list marker or quote answers nothing either; a link, as a whole value, does.
    for (const empty of ["-", "- ", ">", "> ", "1.", "*"]) {
      expect(reviewViolations(good.replace(body, empty), skeleton, layers)).toEqual(["blank section: What broke"]);
    }
    for (const link of ["<https://github.com/a/b/pull/1>", "<me@example.com>"]) {
      expect(reviewViolations(good.replace(body, link), skeleton, layers)).toEqual([]);
      expect(reviewViolations(good.replace("| 2026-10-28 |", `| ${link} |`), skeleton, layers)).toEqual([]);
    }
    // A CRLF document reads the same as an LF one.
    expect(reviewViolations(good.replace(/\n/g, "\r\n"), skeleton, layers)).toEqual([]);
    // A real answer that merely contains an angle token or a stub word still answers.
    for (const real of ["Array<string> broke", "the <TBD> field was TBD for a week", "- a list item\n- TBD"]) {
      expect(reviewViolations(good.replace(body, real), skeleton, layers)).toEqual([]);
    }
  });

  test("IR-12: one fence reader serves every checker — length, closer whitespace, and what a fence hides", () => {
    // A four-backtick fence is closed by four or more backticks, not by a three-backtick line inside it.
    const four = "````\n```\n## Inside\n| Found | 2026-10-28 |\n````";
    expect(sectionHeadings(`${four}\n## Outside\n`)).toEqual(["Outside"]);
    expect(reviewViolations(good.replace("| Found | 2026-10-28 |\n", `${four}\n`), skeleton, layers)).toEqual([
      "missing table row: Found",
    ]);
    expect(reviewViolations(good.replace("\n## What broke\n", `\n${four}\n## What broke\n`), skeleton, layers)).toEqual([]);
    // A closer may carry trailing whitespace; what follows it is read, not stripped.
    expect(sectionHeadings("```\n## Inside\n```  \n## Outside\n")).toEqual(["Outside"]);
    expect(sectionBody("## A\n```\nx\n```\t\nafter\n## B\n", "A")).toBe("```\nx\n```\t\nafter");
    expect([...tableRows("```\n| a | b |\n```  \n| c | d |\n").entries()]).toEqual([["c", "d"]]);
    // An unclosed fence runs to the end of the document, as CommonMark reads it.
    expect(sectionHeadings("## A\n```\n## B\n")).toEqual(["A"]);
    // A tilde line, or an info string on a closer, does not close a backtick fence.
    expect(sectionHeadings("```\n~~~\n```js\n## Inside\n```\n## Outside\n")).toEqual(["Outside"]);
    // A review whose layer answer is only a fence is not a bold layer name.
    expect(
      reviewViolations(good.replace("**Layer 2 — AI review on every PR.** Because.", "```\n**Layer 2 — AI review on every PR.** Because.\n```"), skeleton, layers),
    ).toEqual(["the layer answer does not open with a bold layer name"]);
  });

  test("IR-9: a fenced heading is not a section, and a list with no section reads empty", () => {
    expect(sectionHeadings("```\n## Inside\n```\n## Outside\n")).toEqual(["Outside"]);
    // A fenced `## ` line neither ends a section nor is one; the fence's text belongs to the section.
    expect(sectionBody("## A\n\n```\n## B\n```\nmore\n## C\n", "A")).toBe("```\n## B\n```\nmore");
    expect(sectionBody("```\n## B\n```\n", "B")).toBeNull();
    // A header row deleted but its label repeated in a body is still missing.
    expect(tableRows("# T\n\n| Found | x |\n\n## A\n\n| Caused by | PR #1 |\n").has("Caused by")).toBe(false);
    expect(tableRows("# T\n\n| Found | x |\n\n## A\n").get("Found")).toBe("x");
    // Trailing punctuation does not turn an angle stub into an answer.
    expect(unanswered("<TBD>.")).toBe(true);
    expect(unanswered("<what happened>:")).toBe(true);
    expect(unanswered("<https://example.com/x>.")).toBe(false);
    // A `#` comment in front matter is not the title.
    expect(readReview("---\n# owner note\n---\n#\n## A\n").title).toBe("");
    expect(readReview("\uFEFF\n\n---\n# owner note\n---\n#\n## A\n").title).toBe("");
    // The spec, the guide and the skeleton are read through the same fence reader.
    expect(specLayers("```\n### Layer 9 — fenced\n```\n### Layer 1 — real\n")).toEqual(["Layer 1 — real"]);
    expect(guideLayers("```\n- **Layer 9 — fenced**\n```\n- **Layer 1 — real**\n")).toEqual(["Layer 1 — real"]);
    expect(templateSkeleton("````markdown\n## A\n```\ninner\n```\n## B\n````\n")).toBe("## A\n```\ninner\n```\n## B\n");
    expect(unanswered("<TBD:>")).toBe(true);
    expect(unanswered("<what:happened>")).toBe(true);
    expect(unanswered("<https://example.com/x>")).toBe(false);
    expect(tableRows("# T\n\n| Found | 2026-10-28 | by CI |\n").get("Found")).toBe("2026-10-28");
    expect(unanswered("<!--\nthe real answer is commented out\n-->")).toBe(true);
    expect(unanswered("<!-- unclosed\nstill hidden")).toBe(true);
    expect(unanswered("<!-- note -->\nAn answer.")).toBe(false);
    // A section twice, the second blank, is refused rather than read as its first.
    expect(reviewViolations(good.replace("## What broke", "## What broke\n\nx\n\n## What broke\n"), skeleton, layers)).toEqual(["duplicate section: What broke"]);
    expect(riskyPaths("## The risky paths\n\n* `lib/a.ts` — x\n  + `lib/b.ts` — y\n")).toEqual(["lib/a.ts", "lib/b.ts"]);
    expect(riskyPaths("## The risky paths\n\n-   `lib/a.ts` — x\n1. `lib/b.ts` — y\n2) `lib/c.ts` — z\n")).toEqual(["lib/a.ts", "lib/b.ts", "lib/c.ts"]);
    expect(reviewViolations(good.replace("| Found |", "| Found | x |\n| Found |"), skeleton, layers)).toEqual(["duplicate table row: Found"]);
    // A heading inside a multi-line HTML comment is not a heading.
    expect(sectionHeadings("<!--\n## Hidden\nx\n-->\n## Shown\n")).toEqual(["Shown"]);
    expect(sectionHeadings("## A <!-- note\n## B\n--> tail\n## C\n")).toEqual(["A", "C"]);
    expect(sectionHeadings("<!-- one line -->\n## Shown\n")).toEqual(["Shown"]);
    expect(unanswered("[TBD]")).toBe(true);
    expect(unanswered("(TODO)")).toBe(true);
    expect(unanswered("[a real answer]")).toBe(false);
    // Tilde fences hide a heading; an indented heading is still a heading.
    expect(sectionHeadings("~~~\n## Inside\n~~~\n## Outside\n")).toEqual(["Outside"]);
    expect(sectionHeadings("```\n~~~\n## Inside\n```\n")).toEqual([]);
    expect(sectionHeadings("  ## Indented\n### Not\n")).toEqual(["Indented"]);
    expect(readReview("  #   Title\n").title).toBe("Title");
    // A fenced example in the risky-paths section names no path.
    expect(riskyPaths("## The risky paths\n\n```\n- `docs/example/` — x\n```\n- `lib/` — y\n")).toEqual(["lib"]);
    expect(riskyPaths("## Elsewhere\n\n- `.github/workflows/` — x\n")).toEqual([]);
    expect(riskyPaths("## The risky paths\n\n- `.github/workflows/` — x\n- not a path\n")).toEqual([
      ".github/workflows",
    ]);
  });
});

/**
 * Covers CRC-F4: incident reviews ask which layer should have caught it (#3386).
 *
 * IR-1..IR-5 read the real tree and IR-6..IR-12 plant inputs; this one holds
 * the two together on one claim. The template asks the question, a review was
 * run and answers it with a layer the spec has, and the checker that says so
 * is seen refusing a review whose answer is missing, so a pass over the real
 * review is not a checker that stopped looking.
 */
describe("CRC-F4: incident reviews ask which layer should have caught it", () => {
  test("CRC-F4: the template asks it, a review answers it with a spec layer, and a review that does not is refused", () => {
    const layers = specLayers(readFileSync(SPEC, "utf8"));
    const skeleton = templateSkeleton(readFileSync(GUIDE, "utf8"));
    expect(skeleton, "the template has no skeleton to ask from").not.toBeNull();
    expect(sectionHeadings(skeleton!)).toContain(LAYER_QUESTION);

    const reviews = reviewFiles();
    expect(reviews.length, "no incident review has been run").toBeGreaterThanOrEqual(1);
    for (const f of reviews) {
      const text = readFileSync(join(REVIEWS, f), "utf8");
      expect(reviewViolations(text, skeleton!, layers), f).toEqual([]);
      // The answer is read from the review itself: the question is a heading in it.
      expect(sectionHeadings(text), f).toContain(LAYER_QUESTION);
      expect(layers.some((l) => text.includes(l)), `${f} names no spec layer`).toBe(true);

      // Break it: drop the answer's layer name from this very review, and the checker must refuse.
      const broken = layers.reduce((t, l) => t.split(l).join("a layer"), text);
      const refused = reviewViolations(broken, skeleton!, layers);
      expect(refused.some((v) => v.startsWith("the layer answer")), `${f} with its layer removed: ${refused}`).toBe(true);
    }
  });
});
