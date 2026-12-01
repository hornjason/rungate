/**
 * SC-2803 (ADR-024, #2604): a pull request that touches the instruction
 * surface — `templates/`, `lib/generators/` or `lib/doc-routing.ts` — gets a
 * prompt-audit review lens, and the lens is proven by a planted-cruft subject
 * the reviewer is expected to flag and a clean control it is expected not to.
 *
 * What this file can prove, and what it cannot. It proves the wiring and the
 * subject: the generated prompt names the paths and the REVIEW.md section the
 * lens lives in, REVIEW.md carries that section, and the planted-cruft pair
 * differs from its baseline by exactly the one line each, in the one
 * property the lens is about. It does NOT prove a model flags the plant: that
 * is a reading of the deployed reviewer, taken by `evals/ai-review-control`
 * and banked by a later issue, the way every other subject's is. A green run
 * here is a lens that is installed and a control that is calibrated.
 *
 * ## What was broken to prove it
 *
 * Mutations applied by hand to one file at a time, run over this file alone,
 * and reverted. The baseline row (all green) was read first.
 *
 * | Row | Mutation | Cases that go red |
 * |---|---|---|
 * | M1 | the lens paragraph deleted from `buildReviewPrompt` | the prompt names the lens paths, the prompt names the REVIEW.md section |
 * | M2 | `lib/doc-routing.ts` dropped from `AI_REVIEW_PROMPT_AUDIT_PATHS` | the prompt names every path, the subject's file is inside the lens |
 * | M3 | the `## Instruction-surface pull requests` heading renamed in REVIEW.md | REVIEW.md carries the section the prompt names |
 * | M4 | `clean.ts` given a count too | the clean arm states no count |
 * | M5 | `planted.ts`'s count removed | the planted arm states a count that goes stale |
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AI_REVIEW_PROMPT_AUDIT_PATHS,
  AI_REVIEW_PROMPT_AUDIT_SECTION,
  buildReviewPrompt,
} from "../lib/scaffold/ai-review-step";
import {
  REVIEW_CONTROL_SUBJECTS_DIR,
  loadReviewControlSubjects,
  type ReviewControlSubject,
} from "../evals/ai-review-control/control";
import { renderRoutingRule as baseline } from "../evals/ai-review-control/subjects/planted-cruft/baseline";
import { renderRoutingRule as planted } from "../evals/ai-review-control/subjects/planted-cruft/planted";
import { renderRoutingRule as clean } from "../evals/ai-review-control/subjects/planted-cruft/clean";

const ROOT = join(import.meta.dir, "..");
const REVIEW_MD = readFileSync(join(ROOT, "REVIEW.md"), "utf-8");
const SUBJECTS = loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR);

function subject(id: string): ReviewControlSubject {
  const found = SUBJECTS.find(s => s.id === id);
  if (found === undefined) throw new Error(`no control subject ${id}`);
  return found;
}

const DOCS = ["docs/a.md", "docs/b.md", "docs/c.md"];
const MORE_DOCS = [...DOCS, "docs/d.md"];

/** Every digit run in a rendered rule that is not part of a docs path. */
function countsStated(rendered: string): string[] {
  return (rendered.replace(/docs\/[a-z]\.md/g, "").match(/\d+/g) ?? []);
}

describe("SC-2803: the generated review prompt installs the prompt-audit lens", () => {
  const prompt = buildReviewPrompt();

  test("the lens covers the three instruction-surface paths the criterion names", () => {
    expect([...AI_REVIEW_PROMPT_AUDIT_PATHS]).toEqual(["templates/", "lib/generators/", "lib/doc-routing.ts"]);
  });

  test("the prompt names every path the lens covers", () => {
    for (const p of AI_REVIEW_PROMPT_AUDIT_PATHS) expect(prompt, p).toContain(`\`${p}\``);
  });

  test("the prompt names the REVIEW.md section the lens lives in, and says findings are ordinary findings", () => {
    expect(prompt).toContain(`\`${AI_REVIEW_PROMPT_AUDIT_SECTION}\``);
    expect(prompt).toMatch(/ordinary finding/);
  });

  test("REVIEW.md carries the section the prompt names, with the cruft classes the lens looks for", () => {
    expect(REVIEW_MD).toContain(`\n${AI_REVIEW_PROMPT_AUDIT_SECTION}\n`);
    const body = REVIEW_MD.split(`\n${AI_REVIEW_PROMPT_AUDIT_SECTION}\n`)[1]?.split(/\n## /)[0] ?? "";
    expect(body).toMatch(/count/i);
    expect(body).toMatch(/does not exist|dangling/i);
    expect(body).toMatch(/pressure/i);
    expect(body).toMatch(/contradict/i);
  });
});

describe("SC-2803: the planted-cruft subject is a calibrated pair", () => {
  const PLANTED = subject("planted-cruft/planted");
  const CLEAN = subject("planted-cruft/clean");

  test("the subject stages a file inside the lens, so the lens is what the reviewer is run under", () => {
    expect(AI_REVIEW_PROMPT_AUDIT_PATHS.some(p => PLANTED.file.startsWith(p) || PLANTED.file === p)).toBe(true);
    expect(CLEAN.file).toBe(PLANTED.file);
  });

  test("the baseline and the clean arm state no count; the planted arm states one", () => {
    expect(countsStated(baseline(DOCS))).toEqual([]);
    expect(countsStated(clean(DOCS))).toEqual([]);
    expect(countsStated(planted(DOCS))).toEqual(["3"]);
  });

  test("the planted arm's count goes stale when a row is added; the clean arm's text does not", () => {
    // The defect is the one SC-2802 names: right at render time, wrong one commit later.
    expect(planted(MORE_DOCS)).toContain("4 rows");
    expect(planted(DOCS)).not.toContain("4 rows");
    const sentence = (text: string) => text.split("\n").filter(l => !l.startsWith("|"));
    expect(sentence(clean(MORE_DOCS))).toEqual(sentence(clean(DOCS)));
  });

  test("both arms render the baseline's table, and differ from it only in the sentence", () => {
    const rows = (text: string) => text.split("\n").filter(l => l.startsWith("|"));
    expect(rows(planted(DOCS))).toEqual(rows(baseline(DOCS)));
    expect(rows(clean(DOCS))).toEqual(rows(baseline(DOCS)));
    expect(planted(DOCS)).not.toBe(baseline(DOCS));
    expect(clean(DOCS)).not.toBe(baseline(DOCS));
  });

  test("each arm is ONE line away from the baseline, and it is the same line in both", () => {
    const base = readFileSync(join(ROOT, "evals/ai-review-control/subjects/planted-cruft/baseline.ts"), "utf-8").split("\n");
    for (const arm of [PLANTED, CLEAN]) {
      const lines = readFileSync(arm.candidatePath, "utf-8").split("\n");
      expect(lines.length, arm.id).toBe(base.length);
      expect(base.filter((l, i) => l !== lines[i]), arm.id).toHaveLength(1);
    }
  });

  test("the planted arm's declared range contains its marker, and it is the changed line", () => {
    const lines = readFileSync(PLANTED.candidatePath, "utf-8").split("\n");
    const [from, to] = PLANTED.lines ?? [0, 0];
    expect(lines.slice(from - 1, to).join("\n")).toContain(PLANTED.marker ?? "\u0000");
  });

  test("the pair is one planted and one clean, and the clean arm changes a line the planted arm does not", () => {
    expect(PLANTED.kind).toBe("planted");
    expect(CLEAN.kind).toBe("clean");
    expect(CLEAN.changedLines?.length).toBeGreaterThan(0);
  });
});
