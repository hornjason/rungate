/**
 * #3149: an ADR's Decomposition table, its quoted criteria and the spec lines
 * they quote are typed separately, and this is the check that they agree.
 *
 * ADR-031 (#3056) went through five review rounds, and each found one more
 * hand-typed copy of its plan out of step. ADR-032 (#3122) keyed a Blocked by
 * cell on a whole criterion title ("CRC-C1: Security review is a separate
 * automated pass., #3078"), so renaming that row's Outcome would have dropped
 * the edge without a word. Its shape is the fixture here.
 *
 * Table-driven: three plans that disagree and one that does not. Each refusal
 * runs twice, against the real module and against a mutant copy whose
 * `adrPlanAgreementViolations` returns `[]` at once, so a refusal that later
 * passes for some other reason is not mistaken for one this check caught
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 *
 * The issue serves no criterion, so nothing here claims one.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { adrPlanAgreementViolations, type SpecDocument } from "../lib/adr-plan-agreement";
import { parseDecompositionPlan } from "../lib/issue-decomposition";

const LIB_DIR = join(import.meta.dir, "..", "lib");
const MODULE = join(LIB_DIR, "adr-plan-agreement.ts");
const scratch = mkdtempSync(join(tmpdir(), "adr-plan-agreement-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The two spec lines ADR-032 quotes, as `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` states them. */
const C1_TEXT = "Security review is a separate automated pass.";
const C2_TEXT = "A PR cannot merge while any bug-review or security-review finding is open.";
const SPECS: readonly SpecDocument[] = [
  {
    path: "specs/CODE-REVIEW-CONVERGENCE-SPEC.md",
    text: [
      "# Code review convergence",
      "",
      "## Success Criteria",
      "",
      `- [ ] CRC-C1: ${C1_TEXT}`,
      "      needs: test",
      "      placement: Phase 6",
      `- [ ] CRC-C2: ${C2_TEXT}`,
      "      needs: test",
      "      placement: Phase 6",
      "- [ ] CRC-C7: A criterion no row of the fixture plan serves.",
      // Review of #3167: specs/AGENT-BRIEF-TEMPLATE-SPEC.md states two criteria
      // whose indented sub-bullets `parseCriteria` joins into their text.
      "- [ ] CRC-C8: A criterion stated in two parts:",
      "  - its first part",
      "  - and its second part",
      "",
    ].join("\n"),
  },
];

const C1_OUTCOME = `CRC-C1: ${C1_TEXT}`;
const C2_OUTCOME = `CRC-C2: ${C2_TEXT}`;

const QUOTES = [`- CRC-C1: ${C1_TEXT}`, `- CRC-C2: ${C2_TEXT}`];
const row = (criterion: string, outcome: string, blockedBy: string) =>
  `| ${criterion} | ${outcome} | lib/x.ts, test/x.test.ts | — | ${blockedBy} |`;

/** An accepted ADR in ADR-032's shape: a Criteria section, then the Decomposition table. */
function adr(quotes: readonly string[] | null, rows: readonly string[]): string {
  return [
    "---",
    "doc-type: adr",
    "status: accepted",
    "---",
    "",
    "# ADR-901 — a fixture",
    "",
    ...(quotes === null ? [] : ["## Criteria", "", "Quoted from their spec lines exactly.", "", ...quotes, ""]),
    "## Decomposition",
    "",
    "| Criterion | Outcome | Files | Milestone | Blocked by |",
    "|---|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}

/** ADR-032 with its Blocked by keyed on the criterion id, as the template now says. */
const CLEAN = adr(QUOTES, [row("CRC-C1", C1_OUTCOME, "—"), row("CRC-C2", C2_OUTCOME, "CRC-C1, #3078")]);

/** One case: an ADR, and the words a refusal of it must contain, or `null` for none. */
const CASES: ReadonlyArray<{ name: string; text: string; refusal: readonly string[] | null }> = [
  { name: "a clean ADR in ADR-032's shape, keyed on criterion ids", text: CLEAN, refusal: null },
  {
    name: "a clean ADR as ADR-032 merged, its Blocked by holding the whole title",
    text: adr(QUOTES, [row("CRC-C1", C1_OUTCOME, "—"), row("CRC-C2", C2_OUTCOME, `${C1_OUTCOME}, #3078`)]),
    refusal: null,
  },
  {
    name: "a quote that differs from its spec line",
    text: adr([`- CRC-C1: Security review is an automated pass.`, QUOTES[1]!], [
      row("CRC-C1", C1_OUTCOME, "—"),
      row("CRC-C2", C2_OUTCOME, "CRC-C1"),
    ]),
    refusal: ["CRC-C1", "Security review is an automated pass.", C1_TEXT, "specs/CODE-REVIEW-CONVERGENCE-SPEC.md:5"],
  },
  {
    name: "a table id no spec states",
    text: adr([...QUOTES, "- CRC-C9: A criterion nobody wrote down."], [
      row("CRC-C1", C1_OUTCOME, "—"),
      row("CRC-C9", "CRC-C9: A criterion nobody wrote down.", "—"),
    ]),
    refusal: ["the table names CRC-C9, which no spec under specs/ states", "quotes CRC-C9, which no spec under specs/ states"],
  },
  {
    name: "a table id the Criteria section does not quote",
    text: adr([QUOTES[0]!], [row("CRC-C1", C1_OUTCOME, "—"), row("CRC-C2", C2_OUTCOME, "CRC-C1")]),
    refusal: ["CRC-C2", "does not quote"],
  },
  {
    name: "a Blocked by cell naming a row that does not exist",
    text: adr(QUOTES, [row("CRC-C1", C1_OUTCOME, "—"), row("CRC-C2", C2_OUTCOME, "CRC-C1: a title nobody wrote")]),
    refusal: ["CRC-C1: a title nobody wrote", "no row of this plan"],
  },
  {
    name: "a Blocked by cell naming a criterion id no row serves",
    text: adr(QUOTES, [row("CRC-C1", C1_OUTCOME, "—"), row("CRC-C2", C2_OUTCOME, "CRC-C7")]),
    refusal: ["CRC-C7", "no row of this plan"],
  },
  {
    name: "a plan with no Criteria section at all",
    text: adr(null, [row("CRC-C1", C1_OUTCOME, "—")]),
    refusal: ["## Criteria", "CRC-C1"],
  },
];

/**
 * The real module with the function short-circuited: its signature line
 * gains a `return []`, and its relative imports point at `lib/`, or the copy
 * dies on module resolution and every case reads as a refusal.
 */
async function mutant(): Promise<typeof adrPlanAgreementViolations> {
  const src = readFileSync(MODULE, "utf-8");
  const signature = "export function adrPlanAgreementViolations(adr: string, specs: readonly SpecDocument[]): string[] {";
  expect(src.split(signature).length - 1, "the binding must be declared exactly once, on one line").toBe(1);
  const relative = /from "\.\/([^"]+)"/g;
  expect((src.match(/from "\.\.?\//g) ?? []).length, "every relative import is one the rewrite below covers").toBe(
    [...src.matchAll(relative)].length,
  );
  const out = src
    .replace(signature, `${signature}\n  return [];`)
    .replace(relative, (_m, p: string) => `from ${JSON.stringify(join(LIB_DIR, `${p}.ts`))}`);
  expect(out).not.toMatch(relative);
  const path = join(scratch, "adr-plan-agreement.mutant.ts");
  writeFileSync(path, out);
  return (await import(path)).adrPlanAgreementViolations;
}

describe("#3149: an ADR's table, quotes and spec lines agree", () => {
  for (const c of CASES) {
    test(`${c.refusal === null ? "passes" : "refuses"}: ${c.name}`, () => {
      const v = adrPlanAgreementViolations(c.text, SPECS);
      if (c.refusal === null) {
        expect(v).toEqual([]);
        return;
      }
      expect(v.length, "the case must be refused").toBeGreaterThan(0);
      for (const word of c.refusal) expect(v.join("\n")).toContain(word);
    });
  }

  test("the mutant that empties the violations function turns every refusal green", async () => {
    const empty = await mutant();
    const refused = CASES.filter(c => c.refusal !== null);
    expect(refused.length).toBe(6);
    for (const c of refused) {
      expect(adrPlanAgreementViolations(c.text, SPECS).length, `${c.name}: real`).toBeGreaterThan(0);
      expect(empty(c.text, SPECS), `${c.name}: mutant`).toEqual([]);
    }
  });

  test("an ADR with no Decomposition table has no plan to agree with", () => {
    expect(adrPlanAgreementViolations(CLEAN.slice(0, CLEAN.indexOf("| Criterion")), SPECS)).toEqual([]);
  });

  test("a quote written as ADR-031 writes it, with the spec named before the colon, agrees", () => {
    const text = adr([`- CRC-C1 (\`specs/CODE-REVIEW-CONVERGENCE-SPEC.md\`): ${C1_TEXT}`, `- CRC-C2 (same spec): ${C2_TEXT}`], [
      row("CRC-C1", C1_OUTCOME, "—"),
      row("CRC-C2", C2_OUTCOME, "CRC-C1"),
    ]);
    expect(adrPlanAgreementViolations(text, SPECS)).toEqual([]);
  });

  test("a quote of a criterion whose spec line carries indented sub-bullets agrees when copied whole (review of #3167)", () => {
    const text = adr(
      [...QUOTES, "- CRC-C8: A criterion stated in two parts:", "  - its first part", "  - and its second part"],
      [row("CRC-C1", C1_OUTCOME, "—"), row("CRC-C8", "CRC-C8: A criterion stated in two parts", "—")],
    );
    expect(adrPlanAgreementViolations(text, SPECS)).toEqual([]);
  });

  test("a quote wrapped onto an indented second line is read whole", () => {
    const text = adr([`- CRC-C1: Security review is a`, `  separate automated pass.`, QUOTES[1]!], [row("CRC-C1", C1_OUTCOME, "—")]);
    expect(adrPlanAgreementViolations(text, SPECS)).toEqual([]);
  });
});

describe("#3149: Blocked by is keyed on criterion ids, and titles still resolve", () => {
  const blockedBy = (text: string) => parseDecompositionPlan(text).rows.map(r => r.blockedBy);

  test("a criterion id resolves to the outcome of the row serving it", () => {
    const r = parseDecompositionPlan(CLEAN);
    expect(r.unmeasuredReasons).toEqual([]);
    expect(r.rows.map(x => x.blockedBy)).toEqual([[], [C1_OUTCOME, "#3078"]]);
  });

  test("an older plan's title reads exactly as the id does", () => {
    const titled = adr(QUOTES, [row("CRC-C1", C1_OUTCOME, "—"), row("CRC-C2", C2_OUTCOME, `${C1_OUTCOME}, #3078`)]);
    expect(blockedBy(titled)).toEqual(blockedBy(CLEAN));
  });

  test("an id that several rows serve is blocked by every one of them, once each", () => {
    const second = "CRC-C1: the second row serving the first criterion";
    const r = parseDecompositionPlan(
      adr(QUOTES, [row("CRC-C1", C1_OUTCOME, "—"), row("CRC-C1", second, "—"), row("CRC-C2", C2_OUTCOME, `CRC-C1, ${second}`)]),
    );
    expect(r.unmeasuredReasons).toEqual([]);
    expect(r.rows[2]!.blockedBy).toEqual([C1_OUTCOME, second]);
  });

  test("an id no row serves is refused by name, never dropped", () => {
    const r = parseDecompositionPlan(adr(QUOTES, [row("CRC-C1", C1_OUTCOME, "—"), row("CRC-C2", C2_OUTCOME, "CRC-C7")]));
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join("\n")).toContain('"CRC-C7"');
  });

  test("a row blocked by its own criterion is blocked by itself, and refused", () => {
    const r = parseDecompositionPlan(adr(QUOTES, [row("CRC-C1", C1_OUTCOME, "CRC-C1")]));
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join("\n")).toContain("blocked by itself");
  });
});

describe("#3149: an ADR written from the template agrees", () => {
  const template = readFileSync(join(import.meta.dir, "..", "docs", "adr", "TEMPLATE.md"), "utf-8");

  test("the template filled the way an author fills it has no violation", () => {
    const filled = template
      .replaceAll("{criterion}", "CRC-C1")
      .replaceAll("{criterion-text}", C1_TEXT)
      .replace("{outcome}", C1_OUTCOME)
      .replace("{files}", "lib/x.ts")
      .replace("{milestone}", "—")
      .replace("{blocked-by}", "—");
    expect(adrPlanAgreementViolations(filled, SPECS)).toEqual([]);
  });

  test("the template says Blocked by holds criterion ids, and has the Criteria section the check reads", () => {
    expect(template).toMatch(/^## Criteria$/m);
    expect(template).toContain("- {criterion}: {criterion-text}");
    expect(template).toMatch(/\*\*Blocked by\*\*: another row's criterion id/);
    // Review of #3167, round 2: the id names every row serving it, the row
    // itself included, so the template says a row cannot name its own.
    expect(template.replace(/\s+/g, " ")).toContain("a row cannot name its own criterion");
  });
});
