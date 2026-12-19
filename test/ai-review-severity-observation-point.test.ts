/**
 * #4907 (lane goal 2, step 2.3): THE SEVERITY RULE ranks a guard added over an
 * untouched producer by the path the finding names, not by the shape alone.
 * This serves no criterion: it carries the triage rule of #4815 into the
 * generated review prompt, which a consumer's reviewer reads instead of REVIEW.md.
 *
 * A text pin proves the prompt says it, not that the reviewer obeys it; that is
 * read live from the ledgers over the 7 days after merge (the issue's "How we
 * will know"). Each fixture below is a ledger finding, quoted, tagged with the
 * clause that ranks it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

import { AI_REVIEW_ROOT_CAUSE_SECTION } from "../lib/scaffold/ai-review-step";

const flat = (s: string): string => s.replace(/\s+/g, " ").trim();

const CLAUSES = {
  1: /the finding is `high` only when the diff leaves the wrong behaviour live on another path that real use reaches, and the finding names that path: the other caller, its file and line, and the input that still gets the wrong result/i,
  2: /when it names no such path, the finding is `medium` and names the producer/i,
  3: /when the behaviour it names is what the producer already does on main for its other callers, and you cannot name an input for which that behaviour gives a result nobody wants, it is `medium` too/i,
  4: /a `medium` one is not anchored inside the diff to keep it blocking, and one whose line the diff does not change is Pre-existing/i,
  5: /this rule ranks only this shape: a wrong result the diff itself brings in, on a path that real use reaches, is ranked as before: `high` only when you can name the input that reaches it/i,
} as const;

interface Fixture {
  pr: string;
  successor: string;
  clause: keyof typeof CLAUSES | null;
  severity: "high" | "medium" | "low";
  finding: string;
}

/** The five findings the issue names, as each pull request's ledger wrote them. */
const FIXTURES: Fixture[] = [
  {
    pr: "#4750",
    successor: "#4751",
    clause: 2,
    severity: "medium",
    finding:
      "The read-back guard refuses the bad body at the writer but leaves the producer that emits the invalid escape untouched, so the defect is only hidden at the point of posting.",
  },
  {
    pr: "#4863",
    successor: "#4866",
    clause: 3,
    severity: "medium",
    finding:
      "A keyed reply naming one finding of a multi-finding thread clears the whole thread in the post-check, so the other held findings are never answered and the status reads them as answered.",
  },
  {
    pr: "#4580",
    successor: "#4586",
    clause: 1,
    severity: "high",
    finding:
      "Once a round over the comment limit has been split, the next round's eviction loop drops that split round and every older round, so the whole-across-parts recording lasts exactly one round.",
  },
  {
    pr: "#4545",
    successor: "#4576",
    clause: 5,
    severity: "high",
    finding:
      "anchor_left_pr returns 0 for any file absent from the checkout and unlisted, so a finding whose text was moved into a path this pull request adds is dropped silently.",
  },
  {
    pr: "#4359",
    successor: "#4437",
    clause: null,
    severity: "low",
    finding:
      "The final refusal reason omits the shared-thread notes (not confirmed / no verifier) whenever another thread already selected the finding, so the reason line does not say why the shared thread kept the finding blocking.",
  },
];

const committed = flat(readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ai-review.yml"), "utf8"));
const section = flat(AI_REVIEW_ROOT_CAUSE_SECTION);

describe("the severity rule ranks a guard over an untouched producer by the path it names (lane goal 2)", () => {
  for (const f of FIXTURES) {
    const label = `${f.pr} (${f.successor}) is ${f.severity}, ${f.clause ? `clause ${f.clause}` : "no clause: already low"}`;
    test(label, () => {
      expect(f.finding.length).toBeGreaterThan(0);
      if (f.clause === null) {
        // Not this shape: the rule neither raises nor lowers it.
        expect(section).not.toMatch(/`low`/);
        return;
      }
      expect(section, `clause ${f.clause} is not in the generator's section`).toMatch(CLAUSES[f.clause]);
      // Both generated copies carry the same clause, not only the constant.
      const n = committed.match(new RegExp(CLAUSES[f.clause].source, "gi"))?.length ?? 0;
      expect(n, `clause ${f.clause} must be in both committed copies (first and second pass)`).toBe(2);
    });
  }

  test("clause 4: a `medium` one is not anchored inside the diff to keep it blocking, in both copies", () => {
    expect(section).toMatch(CLAUSES[4]);
    expect(committed.match(new RegExp(CLAUSES[4].source, "gi"))?.length ?? 0).toBe(2);
  });

  test("clause 3 says why it differs from clause 1: a kept rule, not a wrong result", () => {
    expect(section).toMatch(/made nothing worse, so it is a kept rule, not a wrong result/i);
    expect(section).toMatch(/when you can name such an input, the first clause applies, not this one/i);
  });

  test("a finding that names no path is no longer `high, never medium`", () => {
    expect(section).not.toMatch(/never `medium`/i);
    expect(section).not.toMatch(/added, still `high`/i);
    expect(committed).not.toMatch(/the finding is `high`, never `medium`/i);
  });
});
