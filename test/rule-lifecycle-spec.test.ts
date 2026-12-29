/**
 * Covers the structural integrity of
 * `specs/RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md` (#544).
 *
 * The spec's 19 behavioural criteria (SC-1930..SC-1948) are NOT covered here.
 * Nothing implements them yet, and a test that asserts an unimplemented
 * criterion either fails the suite or — far worse — passes vacuously and
 * certifies work that was never done. `.claude/rules/checks-must-be-able-to-
 * fail.md` names that third shape by name, and #209 established the honest
 * alternative: an unimplemented criterion emits `test.todo`, never a swallowed
 * pass.
 *
 * What IS asserted here is everything about the spec document that can be
 * checked today: that its ids are unique, inside the range reserved for it,
 * declared in a position `sync-sc-status.ts` can read, and that the two
 * statements the design depends on — `paths` being the only load-time lever,
 * and the budget being concurrent-load rather than a count — are actually in
 * the document rather than only in an issue comment.
 *
 * To see this fail: renumber one SC to collide with another, or delete the
 * concurrent-load sentence from the spec body.
 */
import { describe, test, expect } from "bun:test";
import { readFileSync, existsSync } from "fs";
import { join } from "path";

import { isSuperseded } from "../lib/sc-cover";

const ROOT = join(import.meta.dir, "..");
const SPEC_REL = "specs/RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md";
const SPEC = join(ROOT, SPEC_REL);

/**
 * The blocks reserved for this spec, each with the owner that reserved it in
 * `specs/sc-reservations.json`. Widening this is a decision, not a typo fix —
 * which is why it is a list of named blocks rather than one widened interval:
 * `{ lo: 1930, hi: 2459 }` would accept 500 unreserved ids and read as the
 * same edit in a diff.
 */
const SC_RANGES = [
  { owner: "#544", lo: 1930, hi: 1948 },
  { owner: "#1009 (PR #1011)", lo: 2440, hi: 2459 },
  // #2104: ADR-015 promoted #1553's marked-section criterion into this spec,
  // allocated by finding-promotion in the pull request that consumes it.
  { owner: "#2104 (ADR-015, #1553)", lo: 2769, hi: 2769 },
  // #2568: ADR-024's criteria, reserved in specs/sc-reservations.json.
  { owner: "#2568 (ADR-024)", lo: 2796, hi: 2805 },
  // #5309: ADR-054's two criteria, allocated by create-sc in the pull request that places them.
  { owner: "#5309 (ADR-054)", lo: 2860, hi: 2861 },
] as const;

function specBody(): string {
  expect(existsSync(SPEC)).toBe(true);
  return readFileSync(SPEC, "utf-8");
}

function declaredSCs(body: string): number[] {
  // The declaring position sync-sc-status.ts reads: `- [ ] SC-N:` at line start.
  return [...body.matchAll(/^- \[([ xX])\] SC-(\d+):/gm)].map(m => Number(m[2]));
}

describe("RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC: document integrity", () => {
  test("frontmatter declares it testable and names what it governs", () => {
    const fm = specBody().match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    expect(fm).toContain("doc-type: spec");
    expect(fm).toContain("testable: true");
    // `governs` is what doc-hygiene routes on; the template ships it as TODO.
    expect(fm).toMatch(/^governs: (?!TODO)\S.*$/m);
  });

  test("every SC is declared in a position the status sync can read", () => {
    const scs = declaredSCs(specBody());
    expect(scs.length).toBeGreaterThan(0);
    // A bare `SC-1933` mid-sentence is a citation, not a claim — see
    // .claude/rules/claiming-sc-coverage.md. The count below is of claims.
    // 19 -> 27 on 2026-10-21: #1009's eight, SC-2440..SC-2447. #544 ticks
    // five of the original nineteen rather than adding any, so the count is
    // unchanged and the enumeration below is what moved. 27 -> 28 on
    // 2026-11-13: ADR-015's promotion of #1553 (#2104). 28 -> 38 on
    // 2026-11-20: ADR-024's ten, SC-2796..SC-2805 (#2568).
    // 38 -> 40 on 2026-12-28: ADR-054's two, SC-2860 and SC-2861 (#5309).
    expect(scs.length).toBe(40);
  });

  test("SC ids are unique", () => {
    const scs = declaredSCs(specBody());
    const dupes = scs.filter((n, i) => scs.indexOf(n) !== i);
    expect(dupes).toEqual([]);
  });

  test("SC ids stay inside the range reserved for #544", () => {
    const out = declaredSCs(specBody()).filter(
      n => !SC_RANGES.some(r => n >= r.lo && n <= r.hi),
    );
    expect(out, `ids outside every reserved block: ${SC_RANGES.map(r => `${r.lo}-${r.hi} (${r.owner})`).join(", ")}`).toEqual([]);
  });

  test("SC-1930 is retired as superseded and cites its owner and what replaced it (#4772)", () => {
    const line = specBody().split("\n").find(l => /^- \[[xX]\] SC-1930:/.test(l)) ?? "";
    expect(line, "SC-1930 must be a ticked line in the spec").not.toBe("");
    const statement = line.replace(/^- \[[xX]\] SC-1930:\s*/, "");
    expect(isSuperseded(statement), `not read as retired by isSuperseded: ${statement.slice(0, 80)}`).toBe(true);
    for (const cite of ["#4266", "SC-1932", "SC-1936", "https://github.com/hornjason/rungate/issues/4772#issuecomment-7775136078"]) {
      expect(line, `the retirement must cite ${cite}`).toContain(cite);
    }
    // No other criterion's text changed: SC-1931 is checked by #5346 and SC-1932 by #5301.
    expect(specBody()).toContain("- [x] SC-1931: Baseline rule bodies contain no repo-specific identifier");
    expect(specBody()).toContain("- [x] SC-1932: Every mined rule carries a `paths:` list scoped to the code it governs");
  });

  test("exactly the implemented criteria are checked, and no others", () => {
    const checked = [...specBody().matchAll(/^- \[[xX]\] SC-(\d+):/gm)].map(m => Number(m[1]));
    // Was `toEqual([])` while nothing was implemented. #544/#545 implement
    // two, so the honest form is an enumeration rather than a count: a list
    // keeps saying WHICH, and a count would be satisfied by any two.
    //
    // This list is what stops the next increment ticking a criterion by
    // accident. It already caught one: the first draft of
    // `test/failure-intake-promotion.test.ts` named three UNIMPLEMENTED ids
    // in declaring positions — a test title, a parenthetical — inside the
    // section whose whole subject was what the change does NOT cover, and
    // `sync-sc-status.ts` duly ticked all three. Mentioning a criterion in
    // order to disclaim it is still mentioning it
    // (`.claude/rules/claiming-sc-coverage.md`).
    //
    // #1009 ticks eight, SC-2440..SC-2447. Unlike #544's, every one is driven
    // by `test/instruction-surface-budget.test.ts` against the real script
    // and a mutant of it, so the enumeration grows rather than the list being
    // replaced by a count.
    //
    // #544 adds SC-1933..SC-1937, the concurrent-load budget. Every one is
    // driven by `test/instruction-surface-budget.test.ts` against the real
    // script and a mutant of it, and the battery is recorded in the spec's
    // "Proving it" section with the count and the assertion each mutation
    // reddened.
    //
    // SC-1941 joins them: `lib/rule-retirement.ts`, driven by
    // `test/rule-retirement.test.ts` against real git fixtures including a
    // real `--depth 1` clone, with its own eight-mutation battery recorded
    // in the spec.
    //
    // SC-1942 joins them (#4763): no module that decides or acts on retention
    // reaches an eval module at runtime, and a planted failing behavioural
    // cache moves nothing the real `extractConstraints` keeps or promotes,
    // driven by `test/rule-retention-eval-disabled.test.ts` with a
    // three-mutation battery recorded on its pull request.
    //
    // SC-1944 joins them (#4748): the generated `CODE-MAP.md` is left out of
    // the constraint scan, at the root and in a walked folder, driven by
    // `test/doc-scan-code-map-excluded.test.ts` with a three-mutation battery
    // recorded on its pull request.
    //
    // SC-1947 joins them (#2274): scaffold runs the doc-rule scan in report
    // mode, driven end to end by `test/scaffold-extract-constraints.test.ts`
    // with an eight-mutation battery recorded on its pull request.
    //
    // SC-2769 joins them (#1553): a `## Project-owned` section carries
    // forward through `decideRuleWrite`, driven by `test/marked-section.test.ts`
    // with an eight-mutation battery recorded on its pull request.
    //
    // SC-2796 joins them (#2597): a scaffold run reports the consumer's
    // instruction surface, driven by `test/consumer-instruction-surface.test.ts`
    // through a real `runScaffoldWriteSteps`, with its mutations recorded on
    // its pull request.
    //
    // SC-2799 joins them (#2600): CI renders the scaffold into two fixture
    // consumers and the surface lints read only that rendered tree, driven by
    // `test/rendered-surface.test.ts` through the real `rungate scaffold`,
    // with a five-mutation battery recorded on its pull request.
    //
    // SC-2797 joins them (#2598): the consumer's budget is read from its
    // rungate config, defaults to `SURFACE_BUDGET_BYTES`, and a set one
    // more than 35% above the measured peak is refused, driven by
    // `test/consumer-instruction-surface.test.ts` with a seven-mutation
    // battery recorded on its pull request.
    //
    // SC-2798 joins them (#2599): the generated conformity test refuses an
    // over-budget consumer surface, and an unreadable one as UNMEASURED,
    // driven by `test/scaffold-conformity-surface.test.ts` through the real
    // check spawned over planted consumers, with a six-mutation battery
    // recorded on its pull request.
    //
    // SC-2800 joins them (#2601): every file or table a rendered brief or rule
    // tells its agent to read exists in the rendered tree, driven by
    // `test/rendered-surface.test.ts` over both fixture renders and planted
    // copies of them, with a six-mutation battery recorded on its pull request.
    //
    // SC-2801 joins them (#2602): no rendered file carries an unexpanded
    // template variable, the test-only marker or a numbered list that skips,
    // driven by `test/rendered-surface.test.ts` over both fixture renders and
    // planted copies, with a nine-mutation battery recorded on its pull request.
    //
    // SC-2802 joins them (#2603): no always-loaded rendered rule states a
    // count of files that adding one file would change, driven by
    // `test/rendered-surface.test.ts` over both fixture renders and planted
    // copies, with a seven-mutation battery recorded on its pull request.
    //
    // The idempotency criterion, 1946, joins them (#4749): two fresh scaffolds
    // of the golden fixture, and a second scaffold over one of them, write
    // byte-identical `.claude/rules` folders, driven by
    // `test/scaffold-rules-idempotent.test.ts` through the real
    // `scaffold-project.ts --fix`, with a two-mutation battery recorded on its
    // pull request.
    //
    // SC-1943 joins them (#5305): the root Makefile's and each workflow's
    // comment lines, `package.json`'s script values and `"//"` keys reach the
    // candidate list and the coverage count, driven by
    // `test/extract-constraints-config-sources.test.ts` over planted projects
    // and a copy of `lib/doc-scan-targets.ts` with the listing disabled.
    //
    // SC-1948 joins them (#4762): a hand-edited rule file survives a re-scaffold
    // and an `extract-constraints --apply` run byte for byte, and the re-scaffold
    // names it once with its reason, driven by `test/rule-hand-edits-preserved.test.ts`
    // through the real scripts over a committed golden fixture, with a
    // three-mutation battery recorded on its pull request.
    //
    // SC-2805 joins them (#2606): `rungate prompt-audit` runs the surface
    // lints plus pressure-density and dangling-path on a consumer, labels each
    // finding by owner and drafts rungate's without filing them, driven by
    // `test/prompt-audit-command.test.ts` over a rendered fixture consumer,
    // with an eleven-mutation battery recorded on its pull request.
    //
    // SC-1930 is checked because it is retired, not because it is proved (#4772):
    // it is marked SUPERSEDED, the form `isSuperseded` in `lib/sc-cover.ts` reads,
    // and the test below pins that form and its three citations.
    //
    // SC-2804 joins them (#3361): every eval scaffold runs under the harness
    // through one shared guard, driven by `test/eval-scaffold-guard.test.ts`
    // over the guard's table of starting states, with a failing run recorded
    // before the guard moved.
    //
    // SC-2860 joins them (#5316): the generated commands-routing rule names
    // `--help` and carries no command table, driven by `test/commands-routed.test.ts`
    // and its behavioral-ratchet entry.
    //
    // SC-1940 joins them (#5304): rejecting a rule writes its hash to the veto
    // table and the extractor and promoter never bring it back, driven by
    // `test/rejected-constraints.test.ts` through the real extractor and promoter.
    //
    // SC-1945 joins them (#5306): scaffold reports a consumer with zero mined
    // rules as such, driven by `test/scaffold-zero-mined-rules.test.ts`.
    //
    // SC-2803 joins them (#5339): the prompt-audit review lens, driven by
    // `test/prompt-audit-lens.test.ts` and the planted-cruft readings in
    // `evals/ai-review-control/README.md`.
    //
    // SC-1931 joins them (#5346): no rendered baseline rule body names an identifier or a path only
    // one project has, driven by `test/baseline-rule-identifiers.test.ts` over the real render.
    //
    // SC-1932 joins them (#5301): no mined rule file outside the baseline lacks a scoped `paths:` list,
    // driven by `test/mined-rules-scoped.test.ts`.
    //
    // SC-1938 joins them (#5303): a scaffold run with stdin closed writes a populated rule set whose launch
    // surface is only the named always-on rules, driven by `test/scaffold-zero-interaction-rules.test.ts`.
    //
    // SC-2861 joins them (#5317): the harness spec routing rule loads only on
    // `specs/**`, driven by `test/gen-agents-md.test.ts`.
    expect(checked.sort((a, b) => a - b)).toEqual([
      1930, 1931, 1932, 1933, 1934, 1935, 1936, 1937, 1938, 1939, 1940, 1941, 1942, 1943, 1944, 1945, 1946, 1947, 1948, 2440, 2441, 2442, 2443, 2444, 2445, 2446, 2447, 2769, 2796, 2797, 2798, 2799, 2800, 2801, 2802, 2803, 2804, 2805, 2860, 2861,
    ]);
  });

  test("the spec states the two load-time facts the whole design rests on", () => {
    const body = specBody();
    // Without these the design is unmotivated, and both were established by
    // measurement rather than inference (verified against Claude Code docs
    // and reproduced in this repo, 2026-10-16).
    expect(body).toMatch(/`paths` is the \*\*only\*\* key Claude Code reads/);
    expect(body).toMatch(/max-concurrent-load, not a count/);
  });

  test("it records which SUCCESS.md claim governs it", () => {
    // SUCCESS.md:378 — an issue or spec that moves no claim is cleanup and
    // must say so rather than borrowing urgency.
    expect(specBody()).toContain("SUCCESS.md");
    expect(readFileSync(join(ROOT, "SUCCESS.md"), "utf-8"))
      .toContain("RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md");
  });
});

describe("RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC: behaviour (unimplemented)", () => {
  // One todo per criterion. These become real tests in the implementation PR;
  // until then they are visible as outstanding rather than silently absent.
  // SC-1933..SC-1937 are implemented and covered in
  // `test/instruction-surface-budget.test.ts` (#544). Their todos are
  // deleted rather than left here: since #810 a todo declaration OUTRANKS a
  // comment citing the same criterion, so leaving them would keep five ids
  // reading as unimplemented while their tests ran green.
  // SC-1938 is implemented and covered in `test/scaffold-zero-interaction-rules.test.ts`
  // (#5303). Its todo is deleted for the same reason (#810).
  // SC-1939 is implemented and covered in
  // `test/failure-intake-promotion.test.ts` (#544/#545). Its todo is deleted
  // rather than left beside the real cases: since #810 a todo declaration
  // OUTRANKS a comment citing the same criterion, so leaving it here would
  // keep the id reading as unimplemented while tests for it ran green — two
  // positions disagreeing about one fact, with the wrong one winning.
  //
  // SC-1940 is implemented and covered in `test/rejected-constraints.test.ts`
  // (#5304): `lib/rejected-constraints.ts` writes the veto table. Its todo is
  // deleted for the reason SC-1941's was: a todo outranks the real claim (#810).
  // SC-1941 is implemented and covered in `test/rule-retirement.test.ts`
  // (#544). Its todo is deleted rather than left beside the real cases:
  // since #810 a todo declaration OUTRANKS a comment citing the same
  // criterion.
  // SC-1942 is implemented and covered in `test/rule-retention-eval-disabled.test.ts`
  // (#4763). Its todo is deleted for the same reason (#810).
  // SC-1943 is implemented and covered in
  // `test/extract-constraints-config-sources.test.ts` (#5305). Its todo is
  // deleted for the same reason (#810).
  // SC-1945 is implemented and covered in `test/scaffold-zero-mined-rules.test.ts`
  // (#5306). Its todo is deleted for the same reason (#810).
  // The extraction-runs-in-scaffold criterion is implemented and covered in
  // `test/scaffold-extract-constraints.test.ts` (#2274). Its todo is deleted
  // for the reason SC-1941's was: a todo outranks the real claim (#810).
});
