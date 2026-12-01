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

/** The text under a `## ` heading, up to the next `## ` heading, trimmed. */
function sectionBody(doc: string, heading: string): string | null {
  const text = stripFences(doc);
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (at < 0) return null;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
}

/**
 * Why a review fails the template, or [] when it answers every section.
 *
 * A section is blank when it is missing, empty, or still holds a `<…>`
 * placeholder from the skeleton. The layer answer must open with
 * `**<a spec layer>**`, so "a layer" and "the AI review, probably" do not pass.
 */
function reviewViolations(review: string, required: string[], layers: string[]): string[] {
  const out: string[] = [];
  for (const heading of required) {
    const body = sectionBody(review, heading);
    if (body === null) out.push(`missing section: ${heading}`);
    else if (body === "") out.push(`blank section: ${heading}`);
    else if (/<[^>\n]+>/.test(body)) out.push(`placeholder left in: ${heading}`);
  }
  const answer = sectionBody(review, LAYER_QUESTION);
  if (answer) {
    // The bold label may end the sentence: `**Layer 2 — AI review on every PR.**`
    const named = answer.match(/^\*\*(Layer [0-9/]+ — .+?)[.:]?\*\*/);
    if (!named) out.push(`the layer answer does not open with a bold layer name`);
    else if (!layers.includes(named[1])) out.push(`the layer answer names no spec layer: ${named[1]}`);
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
    const guide = readFileSync(GUIDE, "utf8");
    const required = sectionHeadings(templateSkeleton(guide) ?? "");
    expect(required.length).toBeGreaterThanOrEqual(4);
    const layers = specLayers(readFileSync(SPEC, "utf8"));
    const failing: Record<string, string[]> = {};
    for (const f of reviewFiles()) {
      const v = reviewViolations(readFileSync(join(REVIEWS, f), "utf8"), required, layers);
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
  const required = ["What broke", LAYER_QUESTION];
  const good = `## What broke\n\nA thing.\n\n## ${LAYER_QUESTION}\n\n**Layer 2 — AI review on every PR.** Because.\n`;

  test("IR-6: a complete review passes, so the refusals below are not refusing everything", () => {
    expect(reviewViolations(good, required, layers)).toEqual([]);
  });

  test("IR-7: a blank, missing or placeholder section is refused", () => {
    expect(reviewViolations(good.replace("A thing.", ""), required, layers)).toEqual(["blank section: What broke"]);
    expect(reviewViolations(good.replace("## What broke", "## Something else"), required, layers)).toEqual([
      "missing section: What broke",
    ]);
    expect(reviewViolations(good.replace("A thing.", "<what broke>"), required, layers)).toEqual([
      "placeholder left in: What broke",
    ]);
  });

  test("IR-8: a layer answer that names no spec layer, or names it without the bold label, is refused", () => {
    const unknown = good.replace("Layer 2 — AI review on every PR", "Layer 9 — wishful thinking");
    expect(reviewViolations(unknown, required, layers)).toEqual([
      "the layer answer names no spec layer: Layer 9 — wishful thinking",
    ]);
    const vague = good.replace("**Layer 2 — AI review on every PR.**", "Probably the AI review.");
    expect(reviewViolations(vague, required, layers)).toEqual([
      "the layer answer does not open with a bold layer name",
    ]);
  });

  test("IR-9: a fenced heading is not a section, and a list with no section reads empty", () => {
    expect(sectionHeadings("```\n## Inside\n```\n## Outside\n")).toEqual(["Outside"]);
    expect(riskyPaths("## Elsewhere\n\n- `.github/workflows/` — x\n")).toEqual([]);
    expect(riskyPaths("## The risky paths\n\n- `.github/workflows/` — x\n- not a path\n")).toEqual([
      ".github/workflows",
    ]);
  });
});
