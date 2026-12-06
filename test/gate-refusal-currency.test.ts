/**
 * Covers SC-1864..SC-1869 (HARNESS-STANDARD.md), #532.
 *
 * Run `wf_e230fddc-a71` returned nineteen refusals. Several were already
 * resolved: the ship gate RE-RUNS the verify checks, so a refusal banked at
 * verify had been measured a second time, later, and passed. The terminal
 * report was the UNION of every gate's list rather than the latest reading
 * of each check, and the one refusal that actually blocked the run — a
 * `SECURITY_REVIEW_STALE` — was buried among the stale ones.
 *
 * From that run's own `workflow-state.json`, which is the evidence rather
 * than the claim:
 *
 *   gates.verify.failures  → tests-pass, evidence-prevalidation, tsc-pass,
 *                            local-api-validated, local-ui-validated
 *   gates.ship.failures    → tests-pass, tsc-pass, local-api-validated,
 *                            local-ui-validated, …          (no evidence-prevalidation)
 *   state.evidencePrevalidation → {"verdict":"PASS", acs: [… all "ok" …]}
 *
 * `workflows/ship.js` cannot import (#69), so it carries an inlined copy of
 * the retirement rule. Both copies are driven here over ONE matrix — the
 * technique test/suite-measurement-parity.test.ts uses for `suiteCurrency`,
 * for the same reason: two copies of a rule is a defect waiting for one of
 * them to drift, and the drift is silent.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  checksPassedDigest as libDigest,
  failureCheckName as libFailureCheckName,
  resolvedCheckNames as libResolved,
  retireSupersededRefusals as libRetire,
} from "../lib/gate-refusal-currency";
import { BUNDLE_END, BUNDLE_START } from "../scripts/build-workflow-launch";
import { writeGateResult } from "../gates/orchestrator";
import { noGhLogin } from "./helpers/no-gh-login";

const REPO_ROOT = join(import.meta.dir, "..");
const SHIP = readFileSync(join(REPO_ROOT, "workflows", "ship.js"), "utf-8");


/**
 * Module scope on purpose. If the markers go missing this throws while the
 * file is loading and every test below fails to run — resolving it lazily
 * and skipping when absent would turn "ship.js lost its retirement rule"
 * into a quiet green run.
 */
const BLOCK: string = (() => {
  // The bundled lib region of the launch file, the code a run executes, not a
  // hand copy in ship.js (#2688, SC-2775; the same shape as #2400's
  // suiteCurrency). It fails to load if the build stops bundling the module.
  const launch = readFileSync(join(REPO_ROOT, "workflows", "ship.run.js"), "utf-8");
  const start = launch.indexOf(BUNDLE_START);
  const end = launch.indexOf(BUNDLE_END);
  if (start === -1 || end === -1) {
    throw new Error("workflows/ship.run.js carries no bundled lib region, so the code a run launches has no retirement rule to test");
  }
  return launch.slice(start + BUNDLE_START.length, end);
})();

const shipCopy = new Function(
  `${BLOCK}\nreturn { resolvedCheckNames, retireSupersededRefusals, failureCheckName, checksPassedDigest }`,
)() as {
  checksPassedDigest: (names: unknown) => string;
  resolvedCheckNames: (r: unknown) => string[] | null;
  retireSupersededRefusals: (e: any[], r: unknown) => any[];
  failureCheckName: (line: unknown, failedChecks: unknown) => string | undefined;
};

/** One row run through both copies, so neither can be right alone. */
const RAW_IMPLS = [
  [
    "lib",
    {
      resolvedCheckNames: libResolved as any,
      retireSupersededRefusals: libRetire as any,
      failureCheckName: libFailureCheckName as any,
      checksPassedDigest: libDigest as any,
    },
  ],
  ["the launch bundle", shipCopy],
] as const;

/**
 * #2692. A report resolves a check only when `checksPassed`, the list the gate
 * computes from its own verdicts, names it, and a report without that list
 * retires nothing. Every fixture written before the field existed witnesses
 * one of the older rules, and without the list each would come back null for
 * the new reason instead of its own. So those fixtures run through
 * `gateWrote`: the report as the gate writes it when the agent's lists agree
 * with it, `checksPassed` being `checksRun` minus `failedChecks`, signed with
 * the digest the gate writes beside it. A fixture that sets `checksPassed`
 * itself passes through untouched, and #2692's own cases use `RAW_IMPLS`.
 */
function gateWrote(report: unknown): unknown {
  if (!report || typeof report !== "object" || "checksPassed" in report) return report;
  const r = report as { checksRun?: unknown; failedChecks?: unknown };
  if (!Array.isArray(r.checksRun)) return report;
  const failed: unknown[] = Array.isArray(r.failedChecks) ? r.failedChecks : [];
  return signed({ ...report, checksPassed: r.checksRun.filter(c => !failed.includes(c)) });
}

/** A report carrying the digest the gate writes for its own `checksPassed` (#2695 review). */
function signed<T extends { checksPassed?: unknown }>(report: T): T & { checksPassedDigest: string } {
  return { ...report, checksPassedDigest: libDigest(report.checksPassed) };
}

const IMPLS = RAW_IMPLS.map(([name, impl]) => [
  name,
  {
    resolvedCheckNames: (r: unknown) => impl.resolvedCheckNames(gateWrote(r) as any),
    retireSupersededRefusals: (e: any[], r: unknown) => impl.retireSupersededRefusals(e, gateWrote(r) as any),
    failureCheckName: impl.failureCheckName,
  },
] as const);

// #2692. The gate's agent re-types `failedChecks` from `failures`, so a
// failing check it leaves out of both lists looked like a pass. Retirement now
// needs the check named in `checksPassed`, which the gate computes in code.
describe("#2692: a refusal is retired only on a check the gate listed as passed", () => {
  const A = "verify checks > tests-pass";
  const B = "verify checks > tsc";
  const C = "verify checks > lint";
  const dropped = { result: "FAIL", checksRun: [A, B, C], failures: [`${C}: 1 error`], failedChecks: [C] };
  for (const [name, impl] of RAW_IMPLS) {
    test(`${name}: a failing check left out of both lists stays refused, because the gate did not list it as passed`, () => {
      const report = signed({ ...dropped, checksPassed: [A] });
      const ledger = [{ check: A }, { check: B }];
      expect(impl.resolvedCheckNames(report)).toEqual([A]);
      expect(impl.retireSupersededRefusals(ledger, report)).toEqual([{ check: A }]);
      expect(ledger, "tsc still fails and its refusal was retired").toEqual([{ check: B }]);
    });

    test(`${name}: CONTROL: the same report with tsc in checksPassed retires it`, () => {
      const report = signed({ ...dropped, checksPassed: [A, B] });
      const ledger = [{ check: A }, { check: B }];
      expect(impl.retireSupersededRefusals(ledger, report)).toEqual([{ check: A }, { check: B }]);
    });

    test(`${name}: a report with no checksPassed, or not a list, retires nothing`, () => {
      for (const report of [dropped, signed({ ...dropped, checksPassed: A })]) {
        const ledger = [{ check: A }];
        expect(impl.resolvedCheckNames(report), JSON.stringify(report)).toBeNull();
        expect(impl.retireSupersededRefusals(ledger, report)).toEqual([]);
        expect(ledger).toEqual([{ check: A }]);
      }
    });

    test(`${name}: checksPassed resolves only names that ran and that the report does not list as failed`, () => {
      const report = signed({ ...dropped, checksPassed: [A, C, "verify checks > never-ran"] });
      expect(impl.resolvedCheckNames(report)).toEqual([A]);
    });

    // #2695 review round 1. The agent copies checksPassed too, so a copy
    // error, such as checksRun copied in its place, would bring #2692's defect
    // back. The gate writes a digest of its own list beside it, and a list
    // that no longer matches it retires nothing.
    test(`${name}: a checksPassed that does not match the gate's digest retires nothing`, () => {
      const TSC = "verify checks > tsc-pass";
      const TESTS = "verify checks > tests-pass";
      const gateList: string[] = [];
      const copiedWrong = {
        result: "FAIL", checksRun: [TSC, TESTS], failures: [`${TESTS}: 3 failing`], failedChecks: [TESTS],
        checksPassed: [TSC, TESTS], checksPassedDigest: impl.checksPassedDigest(gateList),
      };
      const ledger = [{ check: TSC }];
      expect(impl.resolvedCheckNames(copiedWrong)).toBeNull();
      expect(impl.retireSupersededRefusals(ledger, copiedWrong)).toEqual([]);
      expect(ledger, "tsc-pass failed at the gate and its refusal was retired").toEqual([{ check: TSC }]);
      const { checksPassedDigest: _, ...unsigned } = copiedWrong;
      expect(impl.resolvedCheckNames(unsigned), "a report with no digest").toBeNull();
      expect(impl.resolvedCheckNames({ ...copiedWrong, checksPassedDigest: 7 }), "a digest that is not a string").toBeNull();
    });

    test(`${name}: the digest is the list's own: order, content and length each change it`, () => {
      const base = impl.checksPassedDigest(["a", "b"]);
      expect(typeof base).toBe("string");
      expect(impl.checksPassedDigest(["a", "b"])).toBe(base);
      for (const other of [["b", "a"], ["a"], ["a", "b", "c"], ["a", "bb"], [], ["ab"]]) {
        expect(impl.checksPassedDigest(other), JSON.stringify(other)).not.toBe(base);
      }
    });
  }
});

// #2690. A gate's agent copies the failing check names into `failedChecks`
// from its `failures` lines. A partial copy left a still-failing check out of
// the list, so it counted as resolved and its earlier refusal was retired.
// A line is claimed only when exactly one reported name prefixes it (#532),
// and a report with an unclaimed line retires nothing.
describe("#2690: a report whose failedChecks does not claim every failure retires nothing", () => {
  const TESTS = "verify checks > tests-pass: test suite passes";
  const TSC = "verify checks > tsc-pass: typecheck passes";
  const LINT = "verify checks > lint-pass: lint passes";
  for (const [name, impl] of IMPLS) {
    test(`${name}: two failing lines, one named — nothing is resolved, nothing retired`, () => {
      const report = {
        checksRun: [TESTS, TSC],
        failures: [`${TESTS}: 3 failed`, `${TSC}: 2 errors`],
        failedChecks: [TSC],
      };
      const ledger = [{ check: TESTS }];
      expect(impl.resolvedCheckNames(report)).toBeNull();
      expect(impl.retireSupersededRefusals(ledger, report)).toEqual([]);
      expect(ledger, "the refusal for a check that still fails was retired").toEqual([{ check: TESTS }]);
    });

    test(`${name}: CONTROL: every failing line claimed — the check that passed is resolved`, () => {
      const report = { checksRun: [TESTS, TSC, LINT], failures: [`${TSC}: 2 errors`], failedChecks: [TSC] };
      const ledger = [{ check: TESTS }, { check: TSC }];
      expect(impl.resolvedCheckNames(report)).toEqual([TESTS, LINT]);
      expect(impl.retireSupersededRefusals(ledger, report)).toEqual([{ check: TESTS }]);
      expect(ledger).toEqual([{ check: TSC }]);
    });

    // Review round 1 (#2691). A bare prefix let "tsc" claim a "tsc-strict"
    // line, so a still-failing tsc-strict was resolved and its refusal tagged
    // "tsc". A name claims a line only at a boundary: the line ends, or the
    // next character cannot continue a name.
    test(`${name}: a name claims a line only at a boundary, so tsc does not claim tsc-strict`, () => {
      const TSC_ONLY = "verify checks > tsc";
      const STRICT = "verify checks > tsc-strict";
      expect(impl.failureCheckName(`${STRICT}: 2 errors`, [TSC_ONLY])).toBeUndefined();
      expect(impl.failureCheckName(`${TSC_ONLY}: 2 errors`, [TSC_ONLY])).toBe(TSC_ONLY);
      expect(impl.failureCheckName(TSC_ONLY, [TSC_ONLY]), "a line that is the name itself").toBe(TSC_ONLY);
      const report = { checksRun: [TSC_ONLY, STRICT], failures: [`${STRICT}: 2 errors`], failedChecks: [TSC_ONLY] };
      const ledger = [{ check: STRICT }];
      expect(impl.resolvedCheckNames(report)).toBeNull();
      expect(impl.retireSupersededRefusals(ledger, report)).toEqual([]);
      expect(ledger, "tsc-strict still fails and its refusal was retired").toEqual([{ check: STRICT }]);
    });

    // A truncated name can still claim a line at a boundary: check names may
    // contain ": ". If that line also belongs to a check that ran and is not in
    // failedChecks, the report contradicts itself, and it retires nothing.
    test(`${name}: a failure line that belongs to a ran-but-unlisted check retires nothing`, () => {
      const SHORT = "verify checks > tests-pass";
      const FULL = "verify checks > tests-pass: test suite passes";
      const report = { checksRun: [SHORT, FULL], failures: [`${FULL}: 3 failed`], failedChecks: [SHORT] };
      const ledger = [{ check: FULL }];
      expect(impl.resolvedCheckNames(report)).toBeNull();
      expect(impl.retireSupersededRefusals(ledger, report)).toEqual([]);
      expect(ledger).toEqual([{ check: FULL }]);
    });

    // Review round 2 (#2691). failedChecks is the `check` of every failure
    // entry, so a check failing on two lines is listed twice. A repeat is one
    // name, not two claimants: counting it twice left both lines unclaimed, so
    // nothing retired and both refusals lost their tag.
    test(`${name}: a name repeated in failedChecks still claims its own lines`, () => {
      const TESTS = "verify checks > tests-pass";
      const TSC = "verify checks > tsc";
      expect(impl.failureCheckName(`${TESTS}: 2 failing`, [TESTS, TESTS])).toBe(TESTS);
      const report = {
        checksRun: [TESTS, TSC],
        failures: [`${TESTS}: 2 failing`, `${TESTS}: 1 failing`],
        failedChecks: [TESTS, TESTS],
      };
      const ledger = [{ check: TSC }, { check: TESTS }];
      expect(impl.resolvedCheckNames(report)).toEqual([TSC]);
      expect(impl.retireSupersededRefusals(ledger, report)).toEqual([{ check: TSC }]);
      expect(ledger, "tests-pass still fails, so its refusal stays").toEqual([{ check: TESTS }]);
    });

    // Review round 3 (#2691). A gate that did not pass and names no failed
    // check says nothing about which of its checks passed. Reading the empty
    // list as "none failed" retired every refusal for the checks it ran, while
    // the same gate was refusing the run.
    test(`${name}: a report that did not pass and names no failed check retires nothing`, () => {
      const TESTS = "verify checks > tests-pass";
      for (const report of [
        { result: "FAIL", checksRun: [TESTS], failures: [], failedChecks: [] },
        { result: "FAIL", checksRun: [TESTS], failedChecks: [] },
        { checksRun: [TESTS], failedChecks: [] },
      ]) {
        const ledger = [{ check: TESTS }];
        expect(impl.resolvedCheckNames(report), JSON.stringify(report)).toBeNull();
        expect(impl.retireSupersededRefusals(ledger, report), JSON.stringify(report)).toEqual([]);
        expect(ledger, "a refusal was retired by a gate that did not pass").toEqual([{ check: TESTS }]);
      }
      const passed = { result: "PASS", checksRun: [TESTS], failedChecks: [] };
      const ledger = [{ check: TESTS }];
      expect(impl.retireSupersededRefusals(ledger, passed), "CONTROL: a gate that passed retires it").toEqual([{ check: TESTS }]);
      const failedOther = { result: "FAIL", checksRun: [TESTS, "verify checks > tsc"], failures: ["verify checks > tsc: 1 error"], failedChecks: ["verify checks > tsc"] };
      expect(impl.resolvedCheckNames(failedOther), "CONTROL: a FAIL that names its failure resolves the rest").toEqual([TESTS]);
    });

    // Names may contain ": ", so two names can both claim one line at a
    // boundary. Such a line is unclaimed.
    test(`${name}: a line two reported names both claim is unclaimed`, () => {
      expect(impl.failureCheckName("a: b: broke", ["a", "a: b"])).toBeUndefined();
      expect(impl.failureCheckName("a: b: broke", ["a: b"])).toBe("a: b");
      expect(impl.failureCheckName("a-b: broke", ["a", "a-b"]), "a has no boundary in a-b, so a-b is the one claimant").toBe("a-b");
      expect(impl.failureCheckName("c: broke", ["a-b"])).toBeUndefined();
      expect(impl.failureCheckName("", ["a"])).toBeUndefined();
      expect(impl.resolvedCheckNames({ checksRun: ["x"], failures: ["a: b: broke"], failedChecks: ["a", "a: b"] })).toBeNull();
    });
  }
});

// ── what a later gate retires ───────────────────────────────────────────────

describe("#532: a refusal a later gate re-ran and did not reproduce", () => {
  // The live run, as a fixture. Names shortened to their check titles; the
  // relationship between the two lists is the whole subject and is exact.
  const VERIFY_FAILED = [
    "verify checks > tests-pass: test suite passes",
    "verify checks > evidence-prevalidation: AC evidence commands pre-validated before ship",
    "verify checks > tsc-pass: no new TypeScript errors above baseline",
  ];
  const SHIP_REPORT = {
    checksRun: [
      "verify checks > tests-pass: test suite passes",
      "verify checks > evidence-prevalidation: AC evidence commands pre-validated before ship",
      "verify checks > tsc-pass: no new TypeScript errors above baseline",
      "ship checks > all-gates-pass: scope + verify gates PASS",
    ],
    failedChecks: [
      "verify checks > tests-pass: test suite passes",
      "verify checks > tsc-pass: no new TypeScript errors above baseline",
      "ship checks > all-gates-pass: scope + verify gates PASS",
    ],
  };

  for (const [name, impl] of IMPLS) {
    test(`SC-1864 (${name}): the resolved check is retired and the others are kept`, () => {
      const ledger = VERIFY_FAILED.map(check => ({ kind: "GATE_FAIL", phase: "Verify", check }));
      const dropped = impl.retireSupersededRefusals(ledger, SHIP_REPORT);

      expect(dropped.map((d: any) => d.check)).toEqual([
        "verify checks > evidence-prevalidation: AC evidence commands pre-validated before ship",
      ]);
      // And the two that are STILL failing are still there. Without this the
      // row is satisfied by a retirement that empties the ledger.
      expect(ledger.map(e => e.check)).toEqual([
        "verify checks > tests-pass: test suite passes",
        "verify checks > tsc-pass: no new TypeScript errors above baseline",
      ]);
    });

    test(`SC-1865 (${name}): a gate that reported no checksRun retires nothing`, () => {
      // The distinction the whole thing turns on. Absence from a failure
      // list means "passed" OR "never ran", and those are opposite facts —
      // so with no positive witness, nothing is retired.
      const ledger = VERIFY_FAILED.map(check => ({ kind: "GATE_FAIL", phase: "Verify", check }));
      expect(impl.retireSupersededRefusals(ledger, { failedChecks: [] })).toEqual([]);
      expect(ledger).toHaveLength(3);

      expect(impl.resolvedCheckNames({ failedChecks: [] }), "null, not []").toBeNull();
      expect(impl.resolvedCheckNames(undefined)).toBeNull();
      expect(impl.resolvedCheckNames({ checksRun: "not an array" })).toBeNull();
      // …and a gate that passed and genuinely ran nothing is an EMPTY list,
      // not null.
      expect(impl.resolvedCheckNames({ result: "PASS", checksRun: [], failedChecks: [] })).toEqual([]);
    });

    test(`SC-1866 (${name}): a refusal with no check name is never retired`, () => {
      // Refusals that no gate produced — a stale security review, a commit
      // that could not be pushed. Nothing re-measures them, so nothing can
      // show them resolved, and the run that filed this issue was blocked
      // by exactly one of them.
      const ledger: any[] = [
        { kind: "SECURITY_REVIEW_STALE", phase: "Verify", detail: "the review is two commits behind" },
        { kind: "GATE_FAIL", phase: "Verify", check: "verify checks > tsc-pass: no new TypeScript errors above baseline" },
      ];
      const dropped = impl.retireSupersededRefusals(ledger, {
        result: "PASS",
        checksRun: ["verify checks > tsc-pass: no new TypeScript errors above baseline"],
        failedChecks: [],
      });
      expect(dropped).toHaveLength(1);
      expect(ledger).toHaveLength(1);
      expect(ledger[0].kind).toBe("SECURITY_REVIEW_STALE");
    });

    test(`SC-1867 (${name}): the ledger is edited in place, and the removals are returned`, () => {
      // In place, because the ledger is one array the whole run appends to —
      // a copy would leave the original for whichever reader got there
      // first. Returned, because a retired refusal is a thing an operator
      // may want to see and a silently shortened list stops being checkable.
      const ledger: any[] = [
        { kind: "GATE_FAIL", phase: "Scope", check: "a" },
        { kind: "GATE_FAIL", phase: "Verify", check: "b" },
        { kind: "GATE_FAIL", phase: "Verify", check: "c" },
      ];
      const same = ledger;
      const dropped = impl.retireSupersededRefusals(ledger, {
        result: "PASS",
        checksRun: ["a", "c"],
        failedChecks: [],
      });
      expect(same, "a new array was returned instead of the ledger being edited").toBe(ledger);
      expect(ledger.map(e => e.check)).toEqual(["b"]);
      // Order preserved, so the report still reads chronologically.
      expect(dropped.map((d: any) => d.check)).toEqual(["a", "c"]);
    });

    test(`SC-1868 (${name}): a check the later gate ALSO failed is not retired`, () => {
      // The direction that would be worse than the bug: retiring a refusal
      // that is still true. `checksRun` contains every name the gate
      // measured, failures included, so the subtraction is what makes it a
      // list of passes rather than a list of names.
      const ledger: any[] = [{ kind: "GATE_FAIL", phase: "Verify", check: "still-broken" }];
      expect(
        impl.retireSupersededRefusals(ledger, {
          checksRun: ["still-broken"],
          failedChecks: ["still-broken"],
        }),
      ).toEqual([]);
      expect(ledger).toHaveLength(1);
    });
  }
});

// ── the two copies agree ────────────────────────────────────────────────────

// #2688 review. A FAIL gate re-ran a check and failed it again, but its report
// carried `checksRun` and no `failedChecks` (the gate's schema requires only
// `result`). Reading the absent list as "nothing failed" retired the earlier
// refusal for a check that had just failed.
describe("#2688: a report that does not say what failed retires nothing", () => {
  const TESTS_PASS = "verify checks > tests-pass: test suite passes";
  for (const [name, impl] of IMPLS) {
    test(`${name}: failedChecks absent or not a list reads as unknown, not as none`, () => {
      for (const report of [{ checksRun: [TESTS_PASS] }, { checksRun: [TESTS_PASS], failedChecks: "x" }]) {
        const ledger = [{ check: TESTS_PASS }];
        expect(impl.resolvedCheckNames(report), JSON.stringify(report)).toBeNull();
        expect(impl.retireSupersededRefusals(ledger, report), JSON.stringify(report)).toEqual([]);
        expect(ledger, "the refusal for a check that just failed was retired").toEqual([{ check: TESTS_PASS }]);
      }
    });

    test(`${name}: CONTROL: the same report with an empty failedChecks retires it`, () => {
      const ledger = [{ check: TESTS_PASS }];
      expect(impl.retireSupersededRefusals(ledger, { result: "PASS", checksRun: [TESTS_PASS], failedChecks: [] })).toEqual([{ check: TESTS_PASS }]);
      expect(ledger).toEqual([]);
    });
  }
});

describe("#532: the inlined copy and the library agree", () => {
  const MATRIX: Array<{ label: string; report: unknown; ledger: () => any[] }> = [
    { label: "no report at all", report: undefined, ledger: () => [{ check: "a" }] },
    { label: "report is null", report: null, ledger: () => [{ check: "a" }] },
    { label: "checksRun absent", report: { failedChecks: ["a"] }, ledger: () => [{ check: "a" }] },
    { label: "checksRun not an array", report: { checksRun: 7 }, ledger: () => [{ check: "a" }] },
    { label: "checksRun empty", report: { checksRun: [] }, ledger: () => [{ check: "a" }] },
    { label: "failedChecks absent", report: { checksRun: ["a", "b"] }, ledger: () => [{ check: "a" }, { check: "b" }] },
    { label: "failedChecks not an array", report: { checksRun: ["a"], failedChecks: "a" }, ledger: () => [{ check: "a" }] },
    // The one relationship the function is about, and the first draft of
    // this matrix did not have it: a name in BOTH lists. Found by the
    // battery — dropping the subtraction from the library was predicted to
    // turn this row red and did not, because no row made the two lists
    // overlap. Twelve rows, none of them exercising the subtraction.
    { label: "a name in both lists", report: { checksRun: ["a", "b"], failedChecks: ["a"] }, ledger: () => [{ check: "a" }, { check: "b" }] },
    { label: "non-string names are ignored", report: { result: "PASS", checksRun: ["a", 3, null, ""], failedChecks: [] }, ledger: () => [{ check: "a" }, { check: "" }] },
    { label: "a non-string check on the entry", report: { result: "PASS", checksRun: ["a"], failedChecks: [] }, ledger: () => [{ check: 7 }, { check: "a" }] },
    { label: "duplicate names", report: { result: "PASS", checksRun: ["a", "a"], failedChecks: [] }, ledger: () => [{ check: "a" }, { check: "a" }] },
    { label: "nothing matches", report: { result: "PASS", checksRun: ["z"], failedChecks: [] }, ledger: () => [{ check: "a" }] },
    { label: "an empty ledger", report: { result: "PASS", checksRun: ["a"], failedChecks: [] }, ledger: () => [] },
    // #2691 review round 3: a gate that did not pass and names no failed check.
    { label: "FAIL naming no failed check", report: { result: "FAIL", checksRun: ["a"], failedChecks: [] }, ledger: () => [{ check: "a" }] },
  ];

  test("SC-1869: both copies give the same answer on every row", () => {
    const divergent: string[] = [];
    for (const row of MATRIX) {
      const a = row.ledger();
      const b = row.ledger();
      const report = gateWrote(row.report);
      const da = libRetire(a, report as any);
      const db = shipCopy.retireSupersededRefusals(b, report);
      const same =
        JSON.stringify(da) === JSON.stringify(db) &&
        JSON.stringify(a) === JSON.stringify(b) &&
        JSON.stringify(libResolved(report as any)) ===
          JSON.stringify(shipCopy.resolvedCheckNames(report));
      if (!same) {
        divergent.push(
          `${row.label}: lib dropped ${JSON.stringify(da)} leaving ${JSON.stringify(a)}; ` +
            `ship.js dropped ${JSON.stringify(db)} leaving ${JSON.stringify(b)}`,
        );
      }
    }
    expect(divergent, `the two copies disagree:\n${divergent.join("\n")}`).toEqual([]);
    // The matrix is not empty, which is the one way the row above passes for
    // no reason at all.
    expect(MATRIX.length).toBeGreaterThanOrEqual(10);
  });

  test("the matrix can see a divergence", () => {
    // The instrument. Two copies that agree prove nothing unless a
    // disagreement would be caught, and the comparison above is exact
    // equality over JSON — easy to get subtly wrong on `undefined` vs
    // absent. A deliberately wrong copy must be reported.
    const wrong = (entries: any[], report: any) => {
      // The fail-open this whole file exists to rule out: absence read as a
      // pass, with no `checksRun` witness required.
      const failed = new Set((report?.failedChecks ?? []) as string[]);
      const dropped: any[] = [];
      for (let i = entries.length - 1; i >= 0; i--) {
        if (typeof entries[i]?.check === "string" && !failed.has(entries[i].check)) {
          dropped.unshift(entries.splice(i, 1)[0]);
        }
      }
      return dropped;
    };
    // Which rows separate them is a fact to be measured, not guessed: the
    // first draft picked `checksRun absent` by name, and on that row the
    // fail-open happens to agree because `failedChecks` already holds the
    // entry. So the matrix is asked how many of its rows can tell them
    // apart, and the answer has to be more than none.
    const separating = MATRIX.filter(row => {
      const a = row.ledger();
      const b = row.ledger();
      libRetire(a, gateWrote(row.report) as any);
      wrong(b, row.report);
      return JSON.stringify(a) !== JSON.stringify(b);
    }).map(r => r.label);

    expect(
      separating,
      "no row in the matrix can tell the real rule from a fail-open one — it is blind",
    ).not.toEqual([]);
    // Named, so a later edit that quietly removes the separating rows shows
    // up as this list shrinking rather than as nothing at all.
    expect(separating).toContain("checksRun not an array");
    expect(separating).toContain("no report at all");
    // #2688 review: a report naming what it ran but not what it failed says
    // nothing about which checks passed, so the real rule retires nothing on
    // it and the fail-open retires everything. Until then this row was where
    // the two agreed, and this line asserted that they did.
    expect(separating).toContain("failedChecks absent");
    // Not `failedChecks not an array`: its value is the string "a", and the
    // fail-open's `new Set("a")` happens to hold "a", so the two agree there.
    expect(separating).not.toContain("failedChecks not an array");
  });
});

// ── the producer ────────────────────────────────────────────────────────────

/**
 * Everything above is the CONSUMER. `checksRun` is the positive witness the
 * whole rule rests on, and a consumer with no producer is the defect #530
 * had just finished being — so the gate runner is executed here and the
 * field read back off the state it wrote.
 */
describe("#532: the gate runner records what it measured, not only what it failed", () => {
  const WORK = mkdtempSync(join(tmpdir(), "refusal-currency-"));

  test("SC-1870: a real gate run writes checksRun, and it is a superset of its failures", () => {
    const dir = join(WORK, "light");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "workflow-state.json"),
      JSON.stringify({
        schemaVersion: 2,
        issue: 9999,
        repo: "test/repo",
        issueRepo: "test/repo",
        projectRoot: "/tmp/test",
        slug: "light",
        phase: "DONE",
        issueGoal: "the gate records every check it measured",
        sizing: { predicted: "XS", ceremonyTier: "LIGHT" },
        acs: [
          {
            id: "AC-1",
            type: "CODE",
            statement: "the gate records every check it measured",
            threshold: { op: ">=", value: 1 },
            evidenceMethod: { type: "BUN_TEST", command: "bun test" },
            evidence: { type: "command-output", content: "24 pass" },
            verdict: "PASS",
          },
        ],
        gates: {},
        environments: { local: { api: "PASS", ui: "PASS", tests: "PASS" } },
        agents: { marcus: { spawned: true, verdict: "PASS" } },
        buildCommit: "abc1234",
        changelog: [],
        bootstrappedFrom: "ship-workflow",
      }),
    );

    const runner = join(REPO_ROOT, "gates", "run-gate.ts");
    const noGh = noGhLogin();
    spawnSync(
      "bun",
      ["run", runner, "--gate", "scope", "--slug", "light", "--issue", "9999",
       "--tree-under-test", "/tmp/test", "--force"],
      {
        encoding: "utf-8",
        timeout: 120000,
        cwd: REPO_ROOT,
        env: { ...process.env, RUNGATE_WORK_DIR: WORK, RUNGATE_SKIP_AGENTS: "1", GITHUB_TOKEN: "", GH_TOKEN: "", PATH: noGh.PATH },
      },
    );
    noGh.cleanup();

    const written = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf-8"));
    const gate = written.gates?.scope;
    expect(gate, "the gate recorded no result at all").toBeTruthy();
    expect(Array.isArray(gate.checksRun), "the gate recorded no checksRun — the witness has no producer")
      .toBe(true);
    // Not merely non-empty. The first implementation sourced `checksRun`
    // from the `results` array, which bun 1.3.14 leaves holding only the
    // FAILURES — measured, that was 2 names out of 118 checks, and a
    // witness that small retires nothing on any run. The threshold
    // separates those two numbers: far above 2, far below the 118 measured
    // on 2026-10-17, so churn in `gates/` cannot turn it red.
    // test/junit-checks.test.ts owns the reading itself.
    expect(gate.checksRun.length, "the witness names about as few checks as the failure list did")
      .toBeGreaterThan(50);

    // The superset property is what makes the subtraction meaningful: a
    // `checksRun` that omitted failures would report a failing check as
    // resolved, which is worse than the bug this closes.
    const failed = (gate.failures || []).map((f: any) => f?.check).filter(Boolean);
    const missing = failed.filter((c: string) => !gate.checksRun.includes(c));
    expect(missing, `checksRun omits checks this gate failed:\n${missing.join("\n")}`).toEqual([]);

    // And the consumer agrees with the producer over the real record.
    //
    // Asserted as MEMBERSHIP rather than as `checksRun.length -
    // failed.length`, which is the same proxy-for-the-property mistake the
    // skip count was. That arithmetic assumes the failure ledger holds no
    // two entries with one name, and CI (bun 1.4.3) produced exactly that:
    // 117 resolved where the subtraction predicted 116. `checksRun` is
    // de-duplicated by `unionNames` and `failures` is not, so two checks
    // sharing a full name are one entry in the witness and two in the
    // ledger. The property is that no failing check comes back resolved and
    // every other measured one does — which is true either way.
    //
    // #2692: the consumer resolves what the gate listed as passed, so the
    // real record's `checksPassed` is read rather than rebuilt here.
    expect(Array.isArray(gate.checksPassed), "the gate recorded no checksPassed").toBe(true);
    const failedSet = new Set<string>(failed);
    expect(gate.checksPassed.filter((c: string) => !gate.checksRun.includes(c)), "checksPassed names a check that did not run")
      .toEqual([]);
    expect(gate.checksPassed.filter((c: string) => failedSet.has(c)), "checksPassed names a check this gate failed")
      .toEqual([]);
    expect(gate.checksPassed.length).toBeGreaterThan(0);
    expect(gate.checksPassedDigest, "the gate wrote no digest of its checksPassed").toBe(libDigest(gate.checksPassed));
    const resolved = libResolved({
      result: gate.result,
      checksRun: gate.checksRun,
      checksPassed: gate.checksPassed,
      checksPassedDigest: gate.checksPassedDigest,
      failedChecks: failed,
    });
    expect(resolved).toEqual(gate.checksPassed);
  }, 180000);

  // #2695 review round 2. checksRun names come from the JUnit report, and the
  // console parser cuts a failing title at " [", so its FAIL verdict carries a
  // shorter name than the testcase. A testcase the JUnit report marks failed
  // is never passed, whatever name the console gave it.
  test("#2695: a testcase the JUnit report marks failed is not passed under its full name", () => {
    const dir = mkdtempSync(join(tmpdir(), "checks-passed-junit-"));
    try {
      const sf = join(dir, "workflow-state.json");
      writeFileSync(sf, JSON.stringify({ acs: [], gates: {}, changelog: [] }));
      const FULL = "verify checks > parses [x] input";
      const CUT = "verify checks > parses";
      writeGateResult(
        sf, "verify", 1, 1, 0,
        [{ check: CUT, result: "FAIL", detail: "1 failing" }],
        dir, [FULL, "verify checks > other", CUT], [FULL],
      );
      const verify = JSON.parse(readFileSync(sf, "utf-8")).gates.verify;
      expect(verify.checksPassed, "a failing testcase was listed as passed under its JUnit name").toEqual(["verify checks > other"]);
      expect(verify.checksPassedDigest).toBe(libDigest(["verify checks > other"]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #2692. The list is computed from the gate's own verdicts: a check with a
  // FAIL or WARN verdict is not passed, so a WARN never retires a refusal.
  test("#2692: writeGateResult lists as passed the checks that ran with no FAIL or WARN verdict", () => {
    const dir = mkdtempSync(join(tmpdir(), "checks-passed-"));
    try {
      const sf = join(dir, "workflow-state.json");
      writeFileSync(sf, JSON.stringify({ acs: [], gates: {}, changelog: [] }));
      writeGateResult(
        sf, "verify", 1, 1, 1,
        [{ check: "b", result: "FAIL", detail: "broke" }, { check: "c", result: "WARN", detail: "slow" }],
        dir, ["a", "b", "c"],
      );
      const verify = JSON.parse(readFileSync(sf, "utf-8")).gates.verify;
      expect(verify.checksRun).toEqual(["a", "b", "c"]);
      expect(verify.checksPassed).toEqual(["a"]);
      expect(verify.checksPassedDigest).toBe(libDigest(["a"]));

      // #2695 review round 1, end to end from the written state: the report
      // the gate's agent sends, copied right and copied wrong.
      const agentReport = (checksPassed: unknown) => ({
        result: verify.result,
        checksRun: verify.checksRun,
        failures: verify.failures.map((f: any) => `${f.check}: ${f.detail}`),
        failedChecks: verify.failures.map((f: any) => f.check),
        checksPassed,
        checksPassedDigest: verify.checksPassedDigest,
      });
      expect(libResolved(agentReport(verify.checksPassed)), "copied verbatim").toEqual(["a"]);
      expect(libResolved(agentReport(verify.checksRun)), "checksRun copied in its place").toBeNull();
      expect(libResolved(agentReport(["a", "c"])), "a WARN check added").toBeNull();

      // CONTROL: no reading of what ran, so no list of what passed. An empty
      // list would say nothing passed, which is a claim.
      writeGateResult(sf, "scope", 0, 1, 0, [{ check: "b", result: "FAIL", detail: "broke" }], dir, null);
      const scope = JSON.parse(readFileSync(sf, "utf-8")).gates.scope;
      expect(scope.checksRun).toBeUndefined();
      expect(scope.checksPassed).toBeUndefined();
      expect(scope.checksPassedDigest).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── the wiring ──────────────────────────────────────────────────────────────

describe("#532: the retirement runs where it has to", () => {
  test("gateExit retires before it records, and the block appears once", () => {
    // Order matters: recording first would bank this gate's own refusals and
    // then retire them against its own passes, which is a different and
    // wrong operation.
    const exit = SHIP.slice(SHIP.indexOf("const gateExit = result =>"));
    const retireAt = exit.indexOf("retireSupersededRefusals(refusals, result)");
    const recordAt = exit.indexOf("recordGateRefusal(phaseName, gateName, result)");
    expect(retireAt, "gateExit does not retire superseded refusals").toBeGreaterThan(-1);
    expect(recordAt, "gateExit does not record this gate's refusals").toBeGreaterThan(-1);
    expect(retireAt, "the retirement runs after the recording").toBeLessThan(recordAt);

    // One binding to mutate: the library's, bundled into the launch file.
    // ship.js holds no copy of either function (#2688).
    for (const name of ["resolvedCheckNames", "retireSupersededRefusals"]) {
      expect(SHIP, `ship.js declares its own ${name} again`).not.toContain(`function ${name}(`);
      expect(BLOCK.split(`function ${name}(`).length - 1, `the launch bundle declares ${name} once`).toBe(1);
    }
  });

  test("the gate prompt asks for the names, and forbids reconstructing them", () => {
    // `checksRun` is the positive witness. An agent that assembled it from
    // somewhere else would retire refusals the gate never ran, which is the
    // failure mode worse than the bug.
    expect(SHIP).toContain("checksRun: { type: 'array', items: { type: 'string' } }");
    expect(SHIP).toContain("failedChecks: { type: 'array', items: { type: 'string' } }");
    expect(SHIP).toContain("do NOT reconstruct it from anything");
    // #2692: the gate's own list of what passed, copied, never rebuilt.
    expect(SHIP).toContain("checksPassed: { type: 'array', items: { type: 'string' } }");
    expect(SHIP).toContain("checksPassed: its \\`checksPassed\\` array exactly as it appears");
    expect(SHIP).toContain("Do NOT build it from\n     checksRun and failedChecks");
    // #2695 review: and the digest that lets a copy error be caught.
    expect(SHIP).toContain("checksPassedDigest: { type: 'string' }");
    // #2695 review round 2: the gate hands the JUnit report's failed testcases
    // to the writer, so a name the console cut short is still not passed.
    const executor = readFileSync(join(REPO_ROOT, "gates", "gate-executor.ts"), "utf-8");
    expect(executor).toContain("readJunitOutcomes(junitPath)");
    expect(executor).toMatch(/writeGateResult\([^)]*checksRun, junitOutcomes\.failed\)/);
    expect(SHIP).toContain("checksPassedDigest: its \\`checksPassedDigest\\` string exactly as it\n     appears");
  });
});
