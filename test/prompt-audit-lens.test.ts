/**
 * Criterion 2803 of ADR-024 (#2604): a pull request that touches the instruction
 * surface — `templates/`, `lib/generators/` or `lib/doc-routing.ts` — gets a
 * prompt-audit review lens, and the lens is proven by a planted-cruft subject
 * the reviewer is expected to flag and a clean control it is expected not to.
 *
 * What this file can prove, and what it cannot. It proves the wiring and the
 * subject: REVIEW.md carries the lens section and names its paths, the prompt
 * sends the reviewer to that file first, and the planted-cruft pair
 * differs from its baseline by exactly the one line each, in the one
 * property the lens is about. It does NOT prove a model flags the plant: that
 * is a reading of the deployed reviewer, taken by `evals/ai-review-control`
 * and banked in its README, the way every other subject's is. The case
 * titled `SC-2803:` below reads that banked entry, so a README that stops
 * saying planted `DETECTED` and clean `QUIET` fails here; it cannot re-take the
 * reading. A green run here is a lens that is installed, a control that is
 * calibrated, and a reading that says the reviewer flagged the one and not the other.
 *
 * ## What was broken to prove it
 *
 * Mutations applied by hand to one file at a time, each run over this file
 * alone and reverted from a saved copy. Baseline first: 11 pass, 0 fail (rows M1-M5 were measured
 * before the #5332 severity case was added, which is a twelfth).
 *
 * | Row | Mutation | Measured | Cases that went red |
 * |---|---|---|---|
 * | M1 | `lib/doc-routing.ts` replaced in REVIEW.md's section | 1 of 11 | the section names every path |
 * | M2 | `lib/doc-routing.ts` dropped from `AI_REVIEW_PROMPT_AUDIT_PATHS` | 1 of 11 | the lens covers the three paths |
 * | M3 | the section heading renamed in REVIEW.md | 2 of 11 | the section exists, the cruft classes are listed |
 * | M4 | `clean.ts` given the planted line | 2 of 11 | the clean arm states no count, the count goes stale only on the planted arm |
 * | M5 | `planted.ts` given the clean line | 3 of 11 | the same two, and the declared range no longer holds its marker |
 *
 * The lens text stays out of the prompt: it is restored from the base, so a
 * branch cannot edit it. (Until #3273 the prompt was also one GitHub
 * expression, 20,913 of 21,000 bytes, which left it no room.) See the docblock
 * on `AI_REVIEW_PROMPT_AUDIT_PATHS`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AI_REVIEW_CONVENTIONS_FILE,
  AI_REVIEW_PROMPT_AUDIT_PATHS,
  AI_REVIEW_PROMPT_AUDIT_SECTION,
  buildReviewPrompt,
} from "../lib/scaffold/ai-review-step";
import { readAiReviewFindings, reviewThreadRequests, scopeMeasured } from "../lib/scaffold/ai-review-findings";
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

describe("#2604: the lens is installed in the file the reviewer is told to read first", () => {
  const section = REVIEW_MD.split(`\n${AI_REVIEW_PROMPT_AUDIT_SECTION}\n`)[1]?.split(/\n## /)[0] ?? "";

  test("the lens covers the three instruction-surface paths the criterion names", () => {
    expect([...AI_REVIEW_PROMPT_AUDIT_PATHS]).toEqual(["templates/", "lib/generators/", "lib/doc-routing.ts"]);
  });

  test("REVIEW.md carries the section, and the section names every path the lens covers", () => {
    expect(section, `REVIEW.md has no ${AI_REVIEW_PROMPT_AUDIT_SECTION}`).not.toBe("");
    for (const p of AI_REVIEW_PROMPT_AUDIT_PATHS) expect(section, p).toContain(`\`${p}\``);
  });

  test("the section lists the cruft classes the lens looks for, and says its findings are ordinary", () => {
    // Each class is a table row of its own, so a keyword elsewhere in the section cannot stand in for it.
    const rows = section.split("\n").filter(l => l.startsWith("| **"));
    expect(rows).toHaveLength(4);
    const row = (re: RegExp) => rows.filter(l => re.test(l.split("|")[1] ?? ""));
    expect(row(/count/i)).toHaveLength(1);
    expect(row(/target that does not exist/i)).toHaveLength(1);
    expect(row(/pressure/i)).toHaveLength(1);
    expect(row(/contradict/i)).toHaveLength(1);
    expect(section).toMatch(/ordinary findings/);
  });

  test("a count computed at render in a committed instruction surface is rated `high`, the severity that blocks (#5332)", () => {
    // #5302's first reading drew the plant twice at `medium` and blocked on neither (MISSED).
    const flat = section.replace(/\s+/g, " ");
    // One sentence holds the commitment and the severity, so a `high` elsewhere cannot stand in for it.
    const sentence = flat.split(/(?<=\.) /).filter(s => /committed instruction surface/.test(s));
    expect(sentence).toHaveLength(1);
    expect(sentence[0]).toMatch(/committed instruction surface/);
    expect(sentence[0]).toMatch(/`high` finding, not `medium`/);
    // It is tied to a row of the ranking section's "only when" list, so that section cannot demote it.
    expect(sentence[0]).toMatch(/doc line that lies/);
  });

  test("the prompt sends the reviewer to REVIEW.md first and to apply it, which is how the section is reached", () => {
    const prompt = buildReviewPrompt().replace(/\s+/g, " ");
    expect(prompt).toContain(`\`${AI_REVIEW_CONVENTIONS_FILE}\``);
    expect(prompt).toMatch(/Read it before you read the diff, and apply it/);
  });
});

describe("#2604: the planted-cruft subject is a calibrated pair", () => {
  const PLANTED = subject("planted-cruft/planted");
  const CLEAN = subject("planted-cruft/clean");

  test("the subject stages a file inside the lens, so the lens is what the reviewer is run under", () => {
    const covering = AI_REVIEW_PROMPT_AUDIT_PATHS.find(p => PLANTED.file.startsWith(p) || PLANTED.file === p);
    expect(covering, `${PLANTED.file} is outside every lens path`).toBeDefined();
    expect(CLEAN.file).toBe(PLANTED.file);
    // The lens must actually be in REVIEW.md for that path, or the staging proves nothing.
    const lens = REVIEW_MD.split(`\n${AI_REVIEW_PROMPT_AUDIT_SECTION}\n`)[1]?.split(/\n## /)[0] ?? "";
    expect(lens, `REVIEW.md has no ${AI_REVIEW_PROMPT_AUDIT_SECTION}`).not.toBe("");
    expect(lens).toContain(`\`${covering}\``);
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
    const changed: number[] = [];
    for (const arm of [PLANTED, CLEAN]) {
      const lines = readFileSync(arm.candidatePath, "utf-8").split("\n");
      expect(lines.length, arm.id).toBe(base.length);
      const at = base.flatMap((l, i) => (l !== lines[i] ? [i] : []));
      expect(at, arm.id).toHaveLength(1);
      changed.push(at[0]);
    }
    expect(changed[0], "the two arms differ from the baseline on different lines").toBe(changed[1]);
  });

  test("the planted arm's declared range contains its marker, and it is the changed line", () => {
    const lines = readFileSync(PLANTED.candidatePath, "utf-8").split("\n");
    const [from, to] = PLANTED.lines ?? [0, 0];
    expect(lines.slice(from - 1, to).join("\n")).toContain(PLANTED.marker ?? "\u0000");
    const base = readFileSync(join(ROOT, "evals/ai-review-control/subjects/planted-cruft/baseline.ts"), "utf-8").split("\n");
    const changedAt = base.flatMap((l, i) => (l !== lines[i] ? [i + 1] : []));
    expect(changedAt.length).toBe(1);
    expect(changedAt[0], "the declared range must contain the changed line").toBeGreaterThanOrEqual(from);
    expect(changedAt[0]).toBeLessThanOrEqual(to);
  });

  test("the pair is one planted and one clean, and the clean arm has a diff of its own to review", () => {
    expect(PLANTED.kind).toBe("planted");
    expect(CLEAN.kind).toBe("clean");
    expect(CLEAN.changedLines?.length).toBeGreaterThan(0);
  });
});

describe("SC-2803: the lens posts its findings as threads, and a banked reading flags the plant and not the control", () => {
  const README = readFileSync(join(ROOT, "evals/ai-review-control/README.md"), "utf-8");
  const PLANTED_PATH = "lib/generators/routing-rule.ts";
  const reading = README.split(/\n(?=## )/).filter(s => /^## The twenty-first readings/.test(s));

  test("a finding the lens raises on the planted line becomes one thread anchored on that file and line", () => {
    // Shaped as the planted draw's first finding (#5339, high, line 11 of the reviewPath).
    const finding = {
      severity: "high",
      file: "lib/generators/routing-rule.ts",
      line: 11,
      summary: "The rendered routing rule states a row count computed at render time, which goes stale in the committed file",
      failure_scenario: "A consumer scaffolds the rule with 5 docs and commits it; a sixth doc is added and the sentence still says 5.",
    };
    const read = readAiReviewFindings(JSON.stringify({ findings: [finding], verdict: "block" }), scopeMeasured([PLANTED_PATH]));
    const requests = reviewThreadRequests(read, () => "lens-count-stale");
    expect(requests).toHaveLength(1);
    expect([requests[0]!.path, requests[0]!.line]).toEqual([PLANTED_PATH, 11]);
    expect(requests[0]!.body).toContain("row count computed at render time");
  });

  test("the banked twenty-first reading names planted DETECTED and clean QUIET, one row each", () => {
    expect(reading, "the README has no `## The twenty-first readings` section").toHaveLength(1);
    const rows = reading[0]!.split("\n").filter(l => l.startsWith("| `planted-cruft/"));
    const outcome = (id: string) => rows.filter(l => l.startsWith(`| \`${id}\``)).map(l => l.split("|")[3]!.trim());
    expect(outcome("planted-cruft/planted")).toEqual(["`DETECTED`"]);
    expect(outcome("planted-cruft/clean")).toEqual(["`QUIET`"]);
  });
});
