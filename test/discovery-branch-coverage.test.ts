/**
 * #523 — is the list of "fields that must be stable" still true?
 *
 * WHAT VARIES BETWEEN THE TWO READINGS, SAID FIRST.
 *
 * A determinism check that builds the same thing twice with the same code and
 * compares the two outputs is 0 red against the mutation it exists to catch.
 * This file is not that. Its two readings have different producers:
 *
 *   A — the DECLARATION: `STABLE_DISCOVERY_FIELDS`, `NOT_ASSERTED` and
 *       `BRANCHED_BUT_UNPERSISTED`, hand-written.
 *   B — the CODE: every discovery property read inside a condition of a
 *       source, parsed out with acorn.
 *
 * Editing either side alone changes the result. A branch added tomorrow on a
 * field nobody declared grows B; deleting an entry shrinks A; both are
 * reported, in both directions. The claim is (c): **a refusal when the two
 * readings disagree** — not a shape, not an order.
 *
 * NOTHING HERE CALLS A MODEL. The measurement of whether the model itself is
 * deterministic is `scripts/measure-discovery-stability.ts`, is a dated
 * report rather than a gate, and is still UNMEASURED pending a k >= 3 series.
 *
 * WHAT WAS REMOVED (#4212, ADR-051 / CRC-M21). This file once read the real
 * `workflows/ship.js`, which the retirement of the ship pipeline deletes, and
 * asserted that the declared lists still described it. Those cases went with
 * the file they read. What stays runs `lib/discovery-branch-points.ts` against
 * a synthetic source, so the extractor, the audit and its refusals still have
 * a test while the library lives.
 *
 * THE CHEAPEST WRONG FIX, AND WHETHER THESE CASES SURVIVE IT.
 *
 * Cheapest: append the new field's name to the `readAs` of any existing
 * entry. These cases do NOT survive that — it goes green: this check catches
 * SILENCE, a branch nobody classified, and not a deliberate false declaration.
 *
 * Second cheapest: delete the zero-branch-point refusal so a broken walk
 * returns `[]`. The refusal cases below fail against that, because they run
 * the real module beside the same module with its refusal constant zeroed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { WorkflowStateSchema } from "../gates/schema";
import { NOT_ASSERTED, STABLE_DISCOVERY_FIELDS } from "../lib/discovery-stability";
import {
  auditBranchCoverage,
  BRANCHED_BUT_UNPERSISTED,
  BranchCensusRefusal,
  coveredFields,
  DISCOVERY_ROOTS,
  extractDiscoveryBranchPoints,
  formatCoverageReport,
  type SourceMapped,
} from "../lib/discovery-branch-points";

const MODULE_PATH = join(import.meta.dir, "..", "lib", "discovery-branch-points.ts");
/** A synthetic source that branches on the four fields the cases below weaken. */
const SYNTHETIC_SOURCE = [
  "if (discovery.ceremonyTier === 'LIGHT') { a() }",
  "if (discovery.priorWork) { b() }",
  "if (discovery.filesToModify.length > 3) { c() }",
  "if (discovery.scopeOut) { d() }",
  "",
].join("\n");

/* ───────────────────────────── the mutant ───────────────────────────────── */
//
// Same idiom as test/reachability-refusals.test.ts: the module with its single
// refusal constant zeroed, written outside the repo. Both import rewrites fail
// closed, because a mutant that dies on module resolution throws, and a throw
// reads as "the mutation was rejected on the merits" when the mutant never ran.

type Mutant = {
  extractDiscoveryBranchPoints: typeof extractDiscoveryBranchPoints;
  auditBranchCoverage: typeof auditBranchCoverage;
};

let MUTANT_DIR = "";
let mutant: Mutant;

beforeAll(async () => {
  const source = readFileSync(MODULE_PATH, "utf8");
  const neutralised = source.replace(/BRANCH_CENSUS_REFUSE = 1\b/, "BRANCH_CENSUS_REFUSE = 0");
  if (neutralised === source) {
    throw new Error(
      "could not build the mutant: no `BRANCH_CENSUS_REFUSE = 1` in lib/discovery-branch-points.ts",
    );
  }
  const acorn = import.meta.resolve("acorn");
  const relocated = neutralised
    .replace(/ from "acorn"/g, ` from ${JSON.stringify(acorn)}`)
    .replace(
      / from "\.\/discovery-stability"/g,
      ` from ${JSON.stringify(join(import.meta.dir, "..", "lib", "discovery-stability.ts"))}`,
    );
  if (relocated.includes(' from "acorn"') || relocated.includes(' from "./discovery-stability"')) {
    throw new Error("could not build the mutant: an import was left unrelocated");
  }

  MUTANT_DIR = mkdtempSync(join(tmpdir(), "branch-census-mutant-"));
  const file = join(MUTANT_DIR, "discovery-branch-points.ts");
  writeFileSync(file, relocated);
  mutant = (await import(file)) as Mutant;
});

afterAll(() => {
  if (MUTANT_DIR) rmSync(MUTANT_DIR, { recursive: true, force: true });
});

/* ─────────────── B: the extractor can find a field nobody declared ───────── */

describe("#523: a new branch on an undeclared field is caught", () => {
  test("a toy condition on an unknown field reports it", () => {
    const source = `if (discovery.riskTier === 'HIGH') { log('x') }\n`;
    const report = auditBranchCoverage(extractDiscoveryBranchPoints(source));
    expect(report.undeclared.map(u => u.field)).toEqual(["riskTier"]);
    expect(report.undeclared[0].points[0].construct).toBe("IfStatement.test");
    expect(report.undeclared[0].points[0].line).toBe(1);
  });

  /**
   * The toy case above passes for a census that reports every `discovery.X`
   * anywhere, which would drown the real list in prompt interpolations. This
   * is the input on which that mutant and the original differ.
   */
  test("a read OUTSIDE a condition is not a branch", () => {
    const branching = `if (discovery.riskTier) { x() }\nlog(\`tier \${discovery.other}\`)\n`;
    const report = auditBranchCoverage(extractDiscoveryBranchPoints(branching));
    expect(report.branchedFields).toEqual(["riskTier"]);
    expect(report.branchedFields).not.toContain("other");
  });

  /**
   * One line is appended to a source whose four fields are all classified, and
   * the census picks it out of the rest.
   */
  test("INJECTED — one new branch is found among classified ones", () => {
    const clean = auditBranchCoverage(extractDiscoveryBranchPoints(SYNTHETIC_SOURCE));
    expect(clean.undeclared, "the synthetic source's own fields must all be classified").toEqual([]);
    const injected = `${SYNTHETIC_SOURCE}\nif (discovery.blastRadiusTier === 'WIDE') { log('x') }\n`;
    const report = auditBranchCoverage(extractDiscoveryBranchPoints(injected));
    expect(report.undeclared.map(u => u.field)).toEqual(["blastRadiusTier"]);
    expect(report.branchedFields.length).toBe(clean.branchedFields.length + 1);
  });

  test("the report names the fields it could not measure rather than omitting them", () => {
    const text = formatCoverageReport(auditBranchCoverage(extractDiscoveryBranchPoints(SYNTHETIC_SOURCE)));
    expect(text).toContain("UNMEASURED");
    expect(text).toContain("it is the absence of one");
  });

  test("both discovery roots are walked, not just the long one", () => {
    for (const root of DISCOVERY_ROOTS) {
      const report = auditBranchCoverage(extractDiscoveryBranchPoints(`if (${root}.novel) { x() }`));
      expect(report.undeclared.map(u => u.field), `root \`${root}\` was not walked`).toEqual([
        "novel",
      ]);
    }
  });
});

/* ─────────────── C: deleting a declaration reddens, in both lists ────────── */

describe("#523: the declaration side is load-bearing", () => {
  const census = () => extractDiscoveryBranchPoints(SYNTHETIC_SOURCE);

  test("dropping a `readAs` makes its field undeclared", () => {
    const weakened: SourceMapped[] = STABLE_DISCOVERY_FIELDS.map(f =>
      f.path === "sizing.ceremonyTier" ? { path: f.path } : { path: f.path, readAs: f.readAs },
    );
    const report = auditBranchCoverage(census(), weakened);
    expect(report.undeclared.map(u => u.field)).toContain("ceremonyTier");
  });

  test("a TYPO'd `readAs` reddens twice — undeclared and stale", () => {
    const typo: SourceMapped[] = STABLE_DISCOVERY_FIELDS.map(f =>
      f.path === "sizing.ceremonyTier"
        ? { path: f.path, readAs: ["ceremonyTeir"] }
        : { path: f.path, readAs: f.readAs },
    );
    const report = auditBranchCoverage(census(), typo);
    expect(report.undeclared.map(u => u.field)).toContain("ceremonyTier");
    expect(report.staleJustification).toContain("ceremonyTeir");
  });

  test("removing the `priorWork` exclusion resurfaces it as a finding", () => {
    const without = NOT_ASSERTED.filter(n => n.path !== "priorWork").map(n => ({
      path: n.path,
      readAs: n.readAs,
    }));
    const report = auditBranchCoverage(census(), STABLE_DISCOVERY_FIELDS, without);
    expect(report.undeclared.map(u => u.field)).toContain("priorWork");
  });

  test("emptying the unpersisted register resurfaces both of its fields", () => {
    const report = auditBranchCoverage(census(), STABLE_DISCOVERY_FIELDS, NOT_ASSERTED, []);
    expect(report.undeclared.map(u => u.field).sort()).toEqual(["filesToModify", "scopeOut"]);
  });
});

/* ────────── D: the "we could not measure it" excuse is itself checked ────── */

describe("#523: an unmeasurable field stops being excused the moment it is persisted", () => {
  /**
   * The independent witness is the zod object that EMITS the state, never the
   * register being checked. Sourcing the fixture from the list under test is
   * the shape that lets a list agree with itself forever.
   */
  const stateShape = () => (WorkflowStateSchema as any)._def.shape as Record<string, unknown>;

  test("every entry is genuinely absent from WorkflowStateSchema", () => {
    const shape = stateShape();
    const nowPresent = BRANCHED_BUT_UNPERSISTED.filter(u => shape[u.field] !== undefined);
    expect(
      nowPresent.map(u => u.field),
      "this field IS in WorkflowStateSchema now, so a series CAN read it. " +
        "The excuse is stale — move it into STABLE_DISCOVERY_FIELDS with a declared equality.",
    ).toEqual([]);
  });

  /**
   * The negative control for the assertion above: if `stateShape` resolved to
   * an empty object, every field would read as absent and the check would
   * pass forever. A field known to be in the schema must be seen.
   */
  test("NEGATIVE CONTROL — the schema witness can see a field that IS present", () => {
    const shape = stateShape();
    expect(shape["sizing"]).toBeDefined();
    expect(shape["priorWork"]).toBeDefined();
    expect(Object.keys(shape).length).toBeGreaterThan(20);
  });

  test("no field is classified twice", () => {
    const stable = coveredFields(STABLE_DISCOVERY_FIELDS);
    const excluded = coveredFields(NOT_ASSERTED);
    const unpersisted = new Set(BRANCHED_BUT_UNPERSISTED.map(u => u.field));
    const overlaps = [...stable].filter(f => excluded.has(f) || unpersisted.has(f));
    for (const f of excluded) if (unpersisted.has(f)) overlaps.push(f);
    expect(overlaps, "a field cannot be both asserted and excused").toEqual([]);
  });
});

/* ───────────────────── E: the refusals, against the mutant ──────────────── */

describe("#523: a census that measured nothing refuses instead of agreeing", () => {
  /**
   * Both halves are required: the real module refuses, and the same code with
   * the single refusal constant zeroed does not. Without the second half a
   * case can pass because of something other than the refusal under test.
   */
  function refuses(run: (m: Pick<Mutant, "extractDiscoveryBranchPoints">) => unknown) {
    expect(() => run({ extractDiscoveryBranchPoints })).toThrow(BranchCensusRefusal);
    expect(
      () => run(mutant),
      "the mutant (BRANCH_CENSUS_REFUSE = 0) still threw — this case is not being " +
        "caught by the refusal under test",
    ).not.toThrow();
  }

  test("a source with no discovery condition is UNMEASURED, not clean", () => {
    refuses(m => m.extractDiscoveryBranchPoints(`const x = 1\nif (other.thing) { y() }\n`));
  });

  test("a source that does not parse is UNMEASURED, not clean", () => {
    refuses(m => m.extractDiscoveryBranchPoints(`if (discovery.x { `));
  });

  test("a declaration that maps to nothing is a broken mapping, not a catastrophe", () => {
    const points = extractDiscoveryBranchPoints(SYNTHETIC_SOURCE);
    expect(() => auditBranchCoverage(points, [{ path: "a" }], [{ path: "b" }])).toThrow(
      BranchCensusRefusal,
    );
    expect(() =>
      mutant.auditBranchCoverage(points, [{ path: "a" }], [{ path: "b" }]),
    ).not.toThrow();
  });

  /**
   * POSITIVE CONTROL. Without it, a module whose every entry point is
   * `refuse(...)` passes every case above.
   */
  test("POSITIVE CONTROL — a classified source is accepted, not refused", () => {
    expect(() => auditBranchCoverage(extractDiscoveryBranchPoints(SYNTHETIC_SOURCE))).not.toThrow();
  });
});
