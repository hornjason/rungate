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
  return [...spec.matchAll(/^### (Layer [0-9/]+ — .+?)\s*$/gm)].map((m) => m[1]);
}

/** The `- **Layer … — …**` entries of the guide's layer list, in order. */
function guideLayers(guide: string): string[] {
  return [...guide.matchAll(/^- \*\*(Layer [0-9/]+ — .+?)\*\*/gm)].map((m) => m[1]);
}

/** The body of the guide's first ```markdown fence: the skeleton a review copies. */
function templateSkeleton(guide: string): string | null {
  const m = guide.match(/^```markdown\n([\s\S]*?)^```$/m);
  return m ? m[1] : null;
}

/** `## ` headings of a markdown document, outside fences. */
function sectionHeadings(doc: string): string[] {
  return [...stripFences(doc).matchAll(/^## (.+?)\s*$/gm)].map((m) => m[1]);
}

function stripFences(doc: string): string {
  return doc.replace(/^```[\s\S]*?^```$/gm, "");
}

/**
 * The text under a `## ` heading, up to the next `## ` heading, trimmed. A
 * `## ` line inside a fence is neither the heading nor the end, but the
 * fence's text is kept, so a section holding only a log excerpt is answered.
 */
function sectionBody(doc: string, heading: string): string | null {
  const lines = doc.split("\n");
  let fenced = false;
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("```")) fenced = !fenced;
    else if (fenced || !lines[i].startsWith("## ")) continue;
    else if (start < 0) {
      if (lines[i].trim() === `## ${heading}`) start = i + 1;
    } else {
      end = i;
      break;
    }
  }
  return start < 0 ? null : lines.slice(start, end).join("\n").trim();
}

/**
 * Blank, or only a stub such as `TBD`, `TODO` or `?`: either way it answers
 * nothing. Fence lines are not an answer, so an empty fence, or one holding
 * only a stub, is blank too.
 */
function unanswered(text: string): boolean {
  const prose = text
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("```"))
    .join("\n");
  return /^(?:tbd|tba|todo|fixme|\?+|\.{3}|…)?[.:]?$/i.test(prose.trim());
}

/** The skeleton's own `<…>` placeholders, so `Array<string>` in a review is not one. */
function placeholders(skeleton: string): string[] {
  return [...new Set([...skeleton.matchAll(/<[^>\n]+>/g)].map((m) => m[0]))];
}

/**
 * `| label | value |` rows outside fences, label → value. The first row of a
 * label wins: the header table comes first, so a later table cannot answer it.
 */
function tableRows(doc: string): Map<string, string> {
  const rows = new Map<string, string>();
  for (const m of stripFences(doc).matchAll(/^\|([^|\n]*)\|([^|\n]*)\|\s*$/gm)) {
    const label = m[1].trim();
    if (label && !/^-+$/.test(label) && !rows.has(label)) rows.set(label, m[2].trim());
  }
  return rows;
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
  for (const heading of sectionHeadings(skeleton)) {
    const body = sectionBody(review, heading);
    if (body === null) out.push(`missing section: ${heading}`);
    else if (unanswered(body)) out.push(`blank section: ${heading}`);
  }
  const rows = tableRows(review);
  for (const label of tableRows(skeleton).keys()) {
    if (!rows.has(label)) out.push(`missing table row: ${label}`);
    else if (unanswered(rows.get(label)!)) out.push(`blank table row: ${label}`);
  }
  for (const p of placeholders(skeleton)) if (review.includes(p)) out.push(`placeholder left in: ${p}`);
  const answer = sectionBody(review, LAYER_QUESTION);
  if (answer) {
    // The bold label may end the sentence: `**Layer 2 — AI review on every PR.**`
    const named = answer.match(/^\*\*(Layer [0-9/]+ — .+?)[.:]?\*\*(.*)/s);
    if (!named) out.push(`the layer answer does not open with a bold layer name`);
    else if (!layers.includes(named[1])) out.push(`the layer answer names no spec layer: ${named[1]}`);
    else if (unanswered(named[2])) out.push(`the layer answer gives no reason`);
  }
  return out;
}

/** The first backticked path of each list item under `## The risky paths`. */
function riskyPaths(rule: string): string[] {
  const body = sectionBody(rule, "The risky paths");
  if (body === null) return [];
  return [...body.matchAll(/^- `([^`]+)`/gm)].map((m) => m[1].replace(/\/$/, ""));
}

const reviewFiles = (): string[] =>
  existsSync(REVIEWS) ? readdirSync(REVIEWS).filter((f) => f.endsWith(".md")).sort() : [];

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
    // A later table's row of the same label does not answer the header's blank one.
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
    expect(reviewViolations(good.replace("# A thing broke", "## A thing broke"), skeleton, layers)).toEqual([
      "missing title",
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
    expect(riskyPaths("## Elsewhere\n\n- `.github/workflows/` — x\n")).toEqual([]);
    expect(riskyPaths("## The risky paths\n\n- `.github/workflows/` — x\n- not a path\n")).toEqual([
      ".github/workflows",
    ]);
  });
});
