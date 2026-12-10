/**
 * #1054 — a file that lifts a region of a source file it does not import.
 *
 * ## The defect, and the premise that did not survive contact with the tree
 *
 * #1054 reports that 23% of one evening's merged PRs needed a second CI
 * round, blames a test-to-source relationship "neither affected-tests nor
 * census-routing can see", and names PR #1034 as the instance: a change to
 * `workflows/ship.js` reddened five files, every one of which slices a
 * marker-delimited region out of `ship.js` and executes it, and the fixing
 * agent's report says *"none has 'container' in its name, so my local grep
 * missed them."*
 *
 * Re-measured at that commit before any of this was written, the stated
 * premise is wrong and its consequence is right. `affectedTests` with
 * `workflows/ship.js` changed selects all five — it has a basename-literal
 * rule and each of the five writes `join(REPO_ROOT, "workflows",
 * "ship.js")`. It selects them inside **226 of 538** test files, with no
 * statement of why any one of them is there. Three answers existed that
 * night: a filename grep (1 file, 1 of 5), `grep -rl container test/` (46
 * files, 5 of 5) and the graph (226 files, 5 of 5). The narrow one missed and
 * the complete ones were unreadable, so the agent grepped.
 *
 * So the gap is attribution, not reach, and the measurement this file is
 * about is the one in `## The corpus` below.
 *
 * ## What is a witness here and what is a control
 *
 *   WITNESS  "a region lift is an edge" — the defect verbatim, in the shape
 *            of #1034: a marker-delimited region, a reader that imports
 *            nothing, and a change inside the markers.
 *   WITNESS  "the reader is named with its anchor and its line span" — the
 *            thing none of the three existing answers produced.
 *   WITNESS  "a helper that lifts is reported, and the tests that import it
 *            are what runs" — `test/helpers/consumer-ship-sites.ts` is not a
 *            test file, so naming it alone is not an answer.
 *   CONTROL  "a change OUTSIDE the lifted region is not a direct hit" — a
 *            router that flags every reader of a file on any change to it is
 *            the 226-file answer again, and the count goes UP under both.
 *   CONTROL  "an unrelated reader is not named" — otherwise the witness is
 *            satisfied by returning everything.
 *   CONTROL  "an anchor that is prose is not an anchor" — the filter that
 *            took the reading from 510 of 538 test files down to a usable
 *            one, and the one that can be wrong in the dangerous direction.
 *   CONTROL  "UNMEASURED is not an empty selection" — a missing target and a
 *            target with no dependents must not produce the same output.
 *   CONTROL  "coverage is reported" — `36/426` and `426/426` are the same
 *            PASS when only the verdict is printed (#492).
 *
 * ## The cheapest wrong fix, named
 *
 * Run the full suite on every PR. The symptom in #1054 disappears completely
 * — no PR ever needs a second round for this reason — and it costs exactly
 * the thing the issue is about. **Every case in this file survives it, and
 * none of them vacuously**, because not one asserts that a run was green or
 * that a PR did not rework. They assert which readers `textDependents`
 * NAMES for a given diff, which is a property of the selection and is
 * unchanged by how many tests someone later decides to run. The second
 * cheapest wrong fix — a row in `.claude/rules/self-referential-tests.md`
 * warning that some tests parse source files — is reached by the same cases
 * for the same reason: prose names nothing, and these cases are about names.
 *
 * ## The corpus
 *
 * #1034 is reproduced by shape here rather than by SHA. Its commits were
 * squash-merged, so `0016547f` is reachable from no ref on `origin` and a
 * case pinned to it would pass on the machine that measured it and fail
 * everywhere else. The real-tree measurement is recorded in the PR body with
 * the commands that produce it; the fixture below carries the same four
 * properties: a marker region, a reader that imports nothing, an anchor that
 * is not the file's basename, and a change inside the markers.
 *
 * ## What was broken to prove it, run and counted
 *
 * Over this file. Each count and the cases it would redden were written down
 * before the battery ran, and the baseline was read first — an instrument
 * that has stopped reporting takes the baseline with it.
 *
 * | Row | Predicted | Measured | The input on which mutant and original differ |
 * |---|---|---|---|
 * | **baseline** — unmutated | 16 pass, 0 fail | **16 pass, 0 fail** | — |
 * | `regexAnchors` returns `[]` — the string-literal-only router | 1 | **1 of 16** | a reader anchoring with `/^const probeTarget = config\.probe \|\| null$/m`: the original names it and the helper's importer, the mutant names no reader at all |
 * | the sibling-name guard in `pairs` dropped, so any two adjacent sites pair | 1 | **1 of 16** | a change on line 11, between one reader's anchors on lines 2 and 16 and inside neither's block: the original leaves it unselected, the mutant makes it a direct hit |
 * | `direct` forced true — every anchor edge selects | 3 | **5 of 16** | a change far outside every lifted region: the original selects 0 readers, the mutant selects all four |
 * | a missing target treated as "no dependents" instead of UNMEASURED | 1 | **1 of 16** | a changed path that is not on disk: the original refuses with it named, the mutant returns MEASURED with an empty list |
 * | the prose filter dropped — length alone decides an anchor | 1 | **1 of 16** | a reader quoting `"the implementation"`, a phrase in the target's comments: the original ignores it, the mutant makes it a dependent |
 *
 * **The second row is the one worth keeping.** Run against the first draft
 * of this file it reddened NOTHING — 0 of 14 — while the real-tree
 * measurement said that same guard was the difference between 39 direct
 * readers and 13 on one diff. A rule carrying a third of the mechanism's
 * precision had no case, and the battery is the only reason that is known.
 * The two cases now paired around it refuse the guard in both directions,
 * so neither "never pair" nor "always pair" is green.
 *
 * None of the five is left in the tree. All were run and reverted, and
 * `lib/text-dependents.ts` was confirmed byte-identical to the measured
 * source afterwards by sha256 (`f723b7ca3b3650bb…`).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import {
  ANCHOR_READERS_MAX,
  HUB_IMPORTING_TESTS,
  literalRuns,
  regexAnchors,
  stringLiterals,
  textDependents,
  type ChangedFile,
} from "../lib/text-dependents";

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function put(root: string, rel: string, body: string): void {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
}

/**
 * `workflows/subject.js` in the shape of `ship.js`: a marker-delimited
 * region, a tier-gated block, and unrelated code on both sides.
 *
 * The region sits at lines 6 through 10 and the tier block at 13 through 17,
 * counted from 1, which is what the `hunks` in each case point into.
 */
const SUBJECT = [
  "// line 1 — unrelated preamble", // 1
  "function unrelatedHelper() {", // 2
  "  return 'nothing to do with the region'", // 3
  "}", // 4
  "", // 5
  "// ──── PROBE-REGION-START ────", // 6
  "const probeTarget = config.probe || null", // 7
  "function runProbe() { return probeTarget }", // 8
  "// the implementation reads the probe target here", // 9
  "// ──── PROBE-REGION-END ────", // 10
  "", // 11
  "let tierResult = null", // 12
  "if (discovery.tier !== 'LIGHT' && probeTarget) {", // 13
  "  tierResult = runProbe()", // 14
  "} else {", // 15
  "  tierResult = 'SKIPPED'", // 16
  "}", // 17
  "", // 18
  "// line 19 — unrelated epilogue", // 19
  "",
].join("\n");

/**
 * A project with one subject and four readers.
 *
 * None of the readers imports the subject — that is the whole point — and
 * each one is a different way of naming a place in it.
 */
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "text-dependents-"));
  made.push(root);

  put(root, "workflows/subject.js", SUBJECT);

  // A marker lift. Names the region and nothing else. #1034's shape.
  put(
    root,
    "test/marker-lift.test.ts",
    'import { readFileSync } from "fs";\n' +
      'const S = readFileSync("workflows/subject.js", "utf-8");\n' +
      'const START = "// ──── PROBE-REGION-START ────";\n' +
      'const END = "// ──── PROBE-REGION-END ────";\n' +
      "export const region = S.slice(S.indexOf(START), S.indexOf(END));\n",
  );

  // A regex lift, which is how most of this repository's lifters are
  // written. A string-literal-only router is blind to it.
  put(
    root,
    "test/helpers/regex-lift.ts",
    'import { readFileSync } from "fs";\n' +
      'const S = readFileSync("workflows/subject.js", "utf-8");\n' +
      "export const decl = /^const probeTarget = config\\.probe \\|\\| null$/m.exec(S);\n",
  );
  put(
    root,
    "test/imports-the-helper.test.ts",
    'import { decl } from "./helpers/regex-lift";\nexport const d = decl;\n',
  );

  // Anchors the tier block, which is OUTSIDE the marker region. The control
  // that stops "flag every reader of the file" from reading as a pass.
  put(
    root,
    "test/tier-block.test.ts",
    'import { readFileSync } from "fs";\n' +
      'const S = readFileSync("workflows/subject.js", "utf-8");\n' +
      "export const at = S.indexOf(\"if (discovery.tier !== 'LIGHT' && probeTarget) {\");\n",
  );

  // Two anchors with nothing in common, far apart, with unrelated code
  // between them. Whether the text between two of a reader's anchors is a
  // region depends on the anchors being siblings; without that, every
  // reader with two anchors claims everything between them.
  put(
    root,
    "test/two-unrelated-anchors.test.ts",
    'import { readFileSync } from "fs";\n' +
      'const S = readFileSync("workflows/subject.js", "utf-8");\n' +
      'export const a = S.indexOf("function unrelatedHelper() {");\n' +
      "export const b = S.indexOf(\"tierResult = 'SKIPPED'\");\n",
  );

  // Quotes a phrase that is in the subject's comments and is not a name.
  put(
    root,
    "test/prose-only.test.ts",
    'export const note = "the implementation";\nexport const other = "nothing to do with";\n',
  );

  return root;
}

/** A change to `workflows/subject.js` touching `lines`, as the caller gives it. */
const touching = (...lines: number[]): ChangedFile[] => [
  { path: "workflows/subject.js", hunks: lines.map(start => ({ start, lines: 1 })) },
];

const readersOf = (r: { edges: { reader: string; direct: boolean }[] }): string[] =>
  [...new Set(r.edges.filter(e => e.direct).map(e => e.reader))].sort();

describe("#1054: a region lift is a dependency the import graph has no edge for", () => {
  // WITNESS. The defect verbatim: the change lands between two markers, and
  // the only file that names them imports nothing.
  test("a change inside the marker region names the marker lifter", () => {
    const root = project();
    const r = textDependents(root, touching(8));

    expect(r.reading, r.unmeasuredReasons.join("; ")).toBe("MEASURED");
    expect(
      readersOf(r),
      "the file that lifts the region the change landed in was not named",
    ).toContain("test/marker-lift.test.ts");
    expect(r.tests).toContain("test/marker-lift.test.ts");
  });

  // WITNESS. The attribution is the product — a path with no reason is what
  // the author already had from `grep`.
  test("the edge carries the anchor and the span that put it there", () => {
    const root = project();
    const r = textDependents(root, touching(8));

    const e = r.edges.find(x => x.reader === "test/marker-lift.test.ts" && x.direct);
    expect(e, `no direct edge: ${JSON.stringify(r.edges.slice(0, 4))}`).toBeDefined();
    expect(e!.target).toBe("workflows/subject.js");
    expect(e!.anchor, "the anchor is not the one the reader actually wrote").toContain(
      "PROBE-REGION",
    );
    expect(e!.scope).toBe("marker-pair");
    expect(e!.from, `span starts at ${e!.from}, the START marker is line 6`).toBe(6);
    expect(e!.to, `span ends at ${e!.to}, the END marker is line 10`).toBe(10);
  });

  // WITNESS. Most lifters in this tree anchor with a regex, and the anchor
  // is a run of literal text inside it.
  test("a regex anchor is an anchor, and a helper that lifts is reported", () => {
    const root = project();
    const r = textDependents(root, touching(7));

    expect(readersOf(r), "a regex-anchored lift was invisible").toContain(
      "test/helpers/regex-lift.ts",
    );
    expect(r.helpers, "the helper was not reported as a non-runnable reader").toContain(
      "test/helpers/regex-lift.ts",
    );
    expect(
      r.tests,
      "a helper is not a test file, so the tests that import it are what runs",
    ).toContain("test/imports-the-helper.test.ts");
    expect(r.tests, "the helper itself was handed to bun test").not.toContain(
      "test/helpers/regex-lift.ts",
    );
  });

  // CONTROL against a router that flags every reader of a changed file. The
  // count goes up under that one too, which is why this case exists.
  test("a change outside the region does not name the region's lifter", () => {
    const root = project();
    const r = textDependents(root, touching(14));

    expect(r.reading).toBe("MEASURED");
    expect(
      readersOf(r),
      "a change in the tier block was attributed to the marker region",
    ).not.toContain("test/marker-lift.test.ts");
    expect(readersOf(r), "the reader that anchors the tier block was missed").toContain(
      "test/tier-block.test.ts",
    );
    expect(r.tests).not.toContain("test/marker-lift.test.ts");
  });

  // CONTROL. A change in neither region selects neither reader. Without
  // this, "names the right one" is satisfied by naming both every time.
  test("a change in neither region selects no reader at all", () => {
    const root = project();
    const r = textDependents(root, touching(19));

    expect(r.reading, "an empty result was dressed up as a refusal").toBe("MEASURED");
    expect(readersOf(r), "an unrelated edit selected a lifter").toEqual([]);
    expect(r.tests).toEqual([]);
  });

  // CONTROL for the pairing rule, which is what keeps a region a region.
  // Line 11 lies between this reader's two anchors — line 2 and line 16 —
  // and inside neither of their blocks. A router that pairs any two
  // adjacent sites hands that reader everything in between, which on the
  // real tree was a `ship.js` 497-7000 "region" and three times the direct
  // readers.
  test("two anchors that are not siblings do not make the text between them a region", () => {
    const root = project();
    const r = textDependents(root, touching(11));

    expect(
      readersOf(r),
      "the gap between two unrelated anchors was treated as a lifted region",
    ).not.toContain("test/two-unrelated-anchors.test.ts");
    expect(r.tests).toEqual([]);
  });

  // The other half of the same rule: siblings DO pair, and the paired span
  // is what a change between the markers lands in. Without this, the guard
  // above could be satisfied by never pairing anything.
  test("two sibling anchors do make the text between them a region", () => {
    const root = project();
    const e = textDependents(root, touching(8)).edges.find(
      x => x.reader === "test/marker-lift.test.ts" && x.direct,
    );

    expect(e, "a START/END pair stopped delimiting anything").toBeDefined();
    expect(e!.scope).toBe("marker-pair");
    expect(e!.to - e!.from, "the pair span collapsed to one line").toBeGreaterThan(0);
  });

  // CONTROL for the filter that can be wrong in the dangerous direction.
  test("a prose phrase present in the subject is not an anchor", () => {
    const root = project();
    const r = textDependents(root, touching(9));

    expect(
      r.edges.some(e => e.reader === "test/prose-only.test.ts"),
      '"the implementation" is a phrase in the subject and was treated as a name',
    ).toBe(false);
  });
});

// #4043: `pairedWith` paired only when the FIRST unpaired site opened a pair,
// so one non-sibling anchor ahead of a START/END pair, or inside it, cancelled
// that pair and every later one for the reader. Each case fails on that rule
// and passes when an opener pairs with the next SIBLING site, skipping strays.
describe("#4043: a stray anchor does not cancel a START/END pair", () => {
  const strayRoot = (subject: string, reader: string): string => {
    const root = mkdtempSync(join(tmpdir(), "text-dependents-stray-"));
    made.push(root);
    put(root, "workflows/stray.js", subject);
    put(
      root,
      "test/stray-lift.test.ts",
      'import { readFileSync } from "fs";\n' +
        'const S = readFileSync("workflows/stray.js", "utf-8");\n' +
        reader,
    );
    return root;
  };
  const at = (line: number): ChangedFile[] => [
    { path: "workflows/stray.js", hunks: [{ start: line, lines: 1 }] },
  ];

  // The stray (line 2) is not a sibling of the markers, and sits ahead of them.
  test("a stray anchor before the pair leaves the pair intact", () => {
    const subject = [
      "// preamble", // 1
      "const strayBefore = 1", // 2
      "", // 3
      "", // 4
      "", // 5
      "// ──── GAP-REGION-START ────", // 6
      "const inside = 1", // 7
      "const alsoInside = 2", // 8
      "const stillInside = 3", // 9
      "// ──── GAP-REGION-END ────", // 10
      "// epilogue", // 11
      "",
    ].join("\n");
    const root = strayRoot(
      subject,
      'export const a = S.indexOf("const strayBefore = 1");\n' +
        'export const s = S.indexOf("// ──── GAP-REGION-START ────");\n' +
        'export const e = S.indexOf("// ──── GAP-REGION-END ────");\n',
    );
    const r = textDependents(root, at(8));
    const edge = r.edges.find(x => x.reader === "test/stray-lift.test.ts" && x.direct);

    expect(r.reading, r.unmeasuredReasons.join("; ")).toBe("MEASURED");
    expect(edge, "a stray ahead of START/END cancelled the pair").toBeDefined();
    expect(edge!.scope).toBe("marker-pair");
    expect(edge!.from).toBe(6);
    expect(edge!.to).toBe(10);
  });

  // The stray (line 7) sits between START and END, and line 8 is in the region
  // and outside the stray's own line.
  test("a stray anchor between START and END leaves the pair intact", () => {
    const subject = [
      "// preamble", // 1
      "", // 2
      "", // 3
      "", // 4
      "", // 5
      "// ──── GAP-REGION-START ────", // 6
      "const strayBetween = 1", // 7
      "const alsoInside = 2", // 8
      "const stillInside = 3", // 9
      "// ──── GAP-REGION-END ────", // 10
      "// epilogue", // 11
      "",
    ].join("\n");
    const root = strayRoot(
      subject,
      'export const s = S.indexOf("// ──── GAP-REGION-START ────");\n' +
        'export const a = S.indexOf("const strayBetween = 1");\n' +
        'export const e = S.indexOf("// ──── GAP-REGION-END ────");\n',
    );
    const r = textDependents(root, at(9));
    const edge = r.edges.find(
      x => x.reader === "test/stray-lift.test.ts" && x.direct && x.scope === "marker-pair",
    );

    expect(r.reading, r.unmeasuredReasons.join("; ")).toBe("MEASURED");
    expect(edge, "a stray between START and END cancelled the pair").toBeDefined();
    expect(edge!.from).toBe(6);
    expect(edge!.to).toBe(10);
  });

  // CONTROL: pairs do not overlap. END1 must not open a pair with START2, so
  // the text between them (line 8) is in no region. A sliding-window fix
  // passes both stray cases above and fails here.
  test("consecutive pairs stay disjoint, with a stray ahead of the first", () => {
    const subject = [
      "const strayAhead = 1", // 1
      "// ──── ONE-REGION-START ────", // 2
      "const a = 1", // 3
      "// ──── ONE-REGION-END ────", // 4
      "", // 5
      "", // 6
      "const between = 2", // 7
      "// ──── ONE-REGION-START ────", // 8
      "const b = 1", // 9
      "// ──── ONE-REGION-END ────", // 10
      "",
    ].join("\n");
    const root = strayRoot(
      subject,
      'export const z = S.indexOf("const strayAhead = 1");\n' +
        'export const s1 = S.indexOf("// ──── ONE-REGION-START ────");\n' +
        'export const e1 = S.indexOf("// ──── ONE-REGION-END ────");\n' +
        'export const s2 = S.lastIndexOf("// ──── ONE-REGION-START ────");\n' +
        'export const e2 = S.lastIndexOf("// ──── ONE-REGION-END ────");\n',
    );
    const spans = textDependents(root, at(6)).edges.filter(
      x => x.reader === "test/stray-lift.test.ts" && x.direct && x.scope === "marker-pair",
    );
    expect(spans, "a change between two pairs was attributed to a region").toEqual([]);
    const inside = textDependents(root, at(9)).edges.filter(
      x => x.reader === "test/stray-lift.test.ts" && x.direct && x.scope === "marker-pair",
    );
    expect(inside.length, "the second pair was lost behind a stray").toBeGreaterThan(0);
  });

  // CONTROL: skipping strays must not turn a stray into a region of its own,
  // nor pair two unrelated anchors. Line 4 is between them and in no block.
  test("two non-sibling anchors with nothing paired still make no region", () => {
    const subject = [
      "// preamble", // 1
      "const strayOne = 1", // 2
      "", // 3
      "// gap", // 4
      "", // 5
      "zzzzzz = 2 + yyyyyy", // 6
      "",
    ].join("\n");
    const root = strayRoot(
      subject,
      'export const a = S.indexOf("const strayOne = 1");\n' +
        'export const b = S.indexOf("zzzzzz = 2 + yyyyyy");\n',
    );
    const r = textDependents(root, at(4));
    expect(
      r.edges.some(e => e.direct && e.scope === "marker-pair"),
      "unrelated anchors were paired",
    ).toBe(false);
  });

  // A CODE anchor does not skip a stray: `function wordQuote(` and
  // `function wordQuoteAll(` with an unrelated anchor between them make no region.
  test("code anchors do not pair across a stray", () => {
    const subject = [
      "function wordQuote(s) {", // 1
      "  return s", // 2
      "}", // 3
      "const unrelatedValue = 1", // 4
      "function wordQuoteAll(s) {", // 5
      "  return s", // 6
      "}",
      "",
    ].join("\n");
    const root = strayRoot(
      subject,
      'export const a = S.indexOf("function wordQuote(s) {");\n' +
        'export const b = S.indexOf("const unrelatedValue = 1");\n' +
        'export const c = S.indexOf("function wordQuoteAll(s) {");\n',
    );
    const r = textDependents(root, at(4));
    expect(
      r.edges.some(e => e.direct && e.scope === "marker-pair"),
      "a code anchor paired across a stray",
    ).toBe(false);
  });

  // Interleaved pairs: BETA-REGION-START sits between ALPHA's opener and closer, and
  // must still open its own pair. Line 5 is inside BETA only.
  test("an opener between another pair's opener and closer still opens its pair", () => {
    const subject = [
      "// ──── ALPHA-REGION-START ────", // 1
      "// ──── BETA-REGION-START ────", // 2
      "const x = 1", // 3
      "// ──── ALPHA-REGION-END ────", // 4
      "const y = 2", // 5
      "// ──── BETA-REGION-END ────", // 6
      "",
    ].join("\n");
    const root = strayRoot(
      subject,
      'export const a = S.indexOf("// ──── ALPHA-REGION-START ────");\n' +
        'export const b = S.indexOf("// ──── BETA-REGION-START ────");\n' +
        'export const c = S.indexOf("// ──── ALPHA-REGION-END ────");\n' +
        'export const d = S.indexOf("// ──── BETA-REGION-END ────");\n',
    );
    const r = textDependents(root, at(5));
    expect(
      r.edges.some(
        e =>
          e.reader === "test/stray-lift.test.ts" && e.direct && e.scope === "marker-pair",
      ),
      "BETA-REGION-START was never considered as an opener",
    ).toBe(true);
  });
});

describe("#1054: UNMEASURED is a refusal, not an empty selection", () => {
  test("a changed path that is not on disk refuses, and names itself", () => {
    const root = project();
    const r = textDependents(root, [{ path: "workflows/deleted.js", hunks: [] }]);

    expect(r.reading, "a file nobody could read came back as a file with no dependents").toBe(
      "UNMEASURED",
    );
    expect(r.unmeasuredReasons.join(" ")).toContain("workflows/deleted.js");
    expect(r.tests, "an unmeasured reading still produced a selection").toEqual([]);
  });

  test("an empty change set refuses rather than returning nothing", () => {
    const r = textDependents(project(), []);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons[0]).toContain("no changed files");
  });

  // A caller with no line numbers cannot narrow, so nothing is narrowed.
  // The alternative — an empty set — is the `0`-reads-as-success shape in
  // the one position where it costs a red `main`.
  test("a change with no hunks selects every anchor, not none", () => {
    const root = project();
    const r = textDependents(root, [{ path: "workflows/subject.js" }]);

    expect(r.reading).toBe("MEASURED");
    expect(readersOf(r).length, "unknown line numbers resolved to an empty selection").toBeGreaterThan(
      1,
    );
    expect(readersOf(r)).toContain("test/marker-lift.test.ts");
    expect(readersOf(r)).toContain("test/tier-block.test.ts");
  });

  // #492: a scan that read 36 of 426 files and one that read all of them
  // return the same verdict unless the denominator is printed.
  test("the reading states how many candidate readers it read of how many it saw", () => {
    const root = project();
    const r = textDependents(root, touching(8));

    expect(r.filesSeen, "the walk saw nothing and still reported a result").toBeGreaterThan(0);
    expect(r.filesRead, "coverage was not reported").toBe(r.filesSeen);
    expect(r.unreadable).toEqual([]);
  });

  // The declared scope boundary, stated by name rather than by silence.
  test("a target outside the router's scope is listed, not silently dropped", () => {
    const root = project();
    put(root, "specs/X.md", "# a spec\n");
    const r = textDependents(root, [
      { path: "workflows/subject.js", hunks: [{ start: 8, lines: 1 }] },
      { path: "specs/X.md", hunks: [{ start: 1, lines: 1 }] },
    ]);

    expect(r.reading).toBe("MEASURED");
    expect(r.notAnchorable, "a declined target vanished from the report").toEqual(["specs/X.md"]);
  });
});

describe("#1054: the anchor extractors", () => {
  test("a template that interpolates is not a literal, and one that does not is", () => {
    expect(stringLiterals("const a = `a plain template`")).toContain("a plain template");
    expect(stringLiterals("const a = `a ${x} template`")).toEqual([]);
  });

  test("a regex body yields its literal runs, with the escapes unescaped", () => {
    expect(literalRuns("^const containerConfig = projectConfig\\.container$")).toContain(
      "const containerConfig = projectConfig.container",
    );
    // A class escape ends a run — `\s` is not the letter s.
    expect(literalRuns("abcdefgh\\sijklmnop")).toEqual(["abcdefgh", "ijklmnop"]);
  });

  test("a division is not a regex", () => {
    expect(regexAnchors("const r = total / countOfThings / 2")).toEqual([]);
  });
});

// #4018: a call token every script uses is not a name. Measured at origin/main
// 2026-12-07: one trailing comment on `scripts/agent-test.ts:62` routed 44 test
// files, 43 through the one anchor `"process.exit(1);"`, and only 2 of the 44
// name `agent-test` at all.
describe("#4018: an anchor common across readers does not tie a reader that never names the subject", () => {
  const SUBJECT_TS =
    'import { x } from "./y";\n' + // 1
    "export function run(code: number) {\n" + // 2
    "  if (code > 1) {\n" + // 3
    "    process.exit(1);\n" + // 4
    "  }\n" + // 5
    "  return code;\n" + // 6
    "}\n"; // 7

  const NOISE = 10;
  const changeLine4: ChangedFile[] = [
    { path: "scripts/subject.ts", hunks: [{ start: 4, lines: 1 }] },
  ];

  function tree(): string {
    const root = mkdtempSync(join(tmpdir(), "text-dependents-4018-"));
    made.push(root);
    put(root, "scripts/subject.ts", SUBJECT_TS);
    // Names the subject AND holds the same call token as its anchor.
    put(
      root,
      "test/names-subject.test.ts",
      'import { readFileSync } from "fs";\n' +
        'const S = readFileSync("scripts/subject.ts", "utf-8");\n' +
        'export const at = S.indexOf("process.exit(1);");\n',
    );
    for (let i = 0; i < NOISE; i++) {
      put(
        root,
        `test/noise-${i}.test.ts`,
        `export const needle${i} = "process.exit(1);";\n` + `export const other${i} = ${i};\n`,
      );
    }
    return root;
  }

  test("a change to the subject's process.exit line routes the reader that names it, not the noise", () => {
    const r = textDependents(tree(), changeLine4);

    expect(r.reading, r.unmeasuredReasons.join("; ")).toBe("MEASURED");
    expect(readersOf(r), "the reader that names the subject was dropped").toEqual([
      "test/names-subject.test.ts",
    ]);
    expect(r.tests).toEqual(["test/names-subject.test.ts"]);
  });

  test("the declined anchor is named, with how many readers shared it and how many edges it cost", () => {
    const r = textDependents(tree(), changeLine4);

    expect(r.declinedCommon.map(d => d.anchor)).toEqual(["process.exit(1);"]);
    expect(r.declinedCommon[0].readers, "readers sharing the anchor").toBe(NOISE + 1);
    expect(r.declinedCommon[0].dropped, "edges removed by the decline").toBe(NOISE);
  });

  test("an anchor shared by few readers still routes them, naming the subject or not", () => {
    const root = tree();
    for (let i = 0; i < NOISE; i++) rmSync(join(root, `test/noise-${i}.test.ts`));
    put(root, "test/few.test.ts", 'export const needle = "process.exit(1);";\n');
    const r = textDependents(root, changeLine4);

    expect(readersOf(r)).toEqual(["test/few.test.ts", "test/names-subject.test.ts"]);
    expect(r.declinedCommon).toEqual([]);
  });

  // Boundary: ANCHOR_READERS_MAX readers keep their edges, one more declines.
  test("the decline starts above ANCHOR_READERS_MAX readers, not at it", () => {
    const withNoise = (n: number) => {
      const root = tree();
      for (let i = n; i < NOISE; i++) rmSync(join(root, `test/noise-${i}.test.ts`));
      return textDependents(root, changeLine4);
    };
    const atMax = withNoise(ANCHOR_READERS_MAX - 1); // + the naming reader = MAX
    expect(readersOf(atMax)).toHaveLength(ANCHOR_READERS_MAX);
    expect(atMax.declinedCommon).toEqual([]);

    const over = withNoise(ANCHOR_READERS_MAX); // MAX + 1 readers
    expect(readersOf(over)).toEqual(["test/names-subject.test.ts"]);
    expect(over.declinedCommon.map(d => d.readers)).toEqual([ANCHOR_READERS_MAX + 1]);
  });

  test("a reader that names the subject only by its stem keeps its edge", () => {
    const root = tree();
    put(
      root,
      "test/stem-only.test.ts",
      'import { run } from "../scripts/subject";\nexport const at = "process.exit(1);";\nexport const r = run;\n',
    );
    const r = textDependents(root, changeLine4);
    expect(readersOf(r)).toEqual(["test/names-subject.test.ts", "test/stem-only.test.ts"]);
  });

  test("a reader holding the stem only as a bare word does not name the subject", () => {
    const root = tree();
    put(
      root,
      "test/bare-word.test.ts",
      'const subject = build();\nexport const at = "process.exit(1);";\nexport const r = subject;\n',
    );
    const r = textDependents(root, changeLine4);
    expect(readersOf(r)).toEqual(["test/names-subject.test.ts"]);
  });

  test("a marker anchor is never declined for being common", () => {
    const root = mkdtempSync(join(tmpdir(), "text-dependents-4018-"));
    made.push(root);
    put(
      root,
      "scripts/subject.ts",
      "// ──── SHARED-REGION-START ────\nexport const a = 1;\n// ──── SHARED-REGION-END ────\n",
    );
    for (let i = 0; i < NOISE; i++) {
      put(root, `test/m-${i}.test.ts`, 'export const s = "// ──── SHARED-REGION-START ────";\n');
    }
    const r = textDependents(root, [{ path: "scripts/subject.ts", hunks: [{ start: 1, lines: 1 }] }]);

    expect(readersOf(r)).toHaveLength(NOISE);
    expect(r.declinedCommon).toEqual([]);
  });
});

// #4018 review round 1: the decline's three deciders each had a defect.
describe("#4018: the decline's exemptions and counts are exact", () => {
  const sub = (anchorLine: string) =>
    `export function f() {\n  ${anchorLine}\n}\n`;
  const change: ChangedFile[] = [{ path: "scripts/ship.ts", hunks: [{ start: 2, lines: 1 }] }];
  const noise = (root: string, n: number, lit: string) => {
    for (let i = 0; i < n; i++) put(root, `test/n-${i}.test.ts`, `export const a${i} = ${JSON.stringify(lit)};\n`);
  };
  const fresh = () => {
    const root = mkdtempSync(join(tmpdir(), "text-dependents-4018b-"));
    made.push(root);
    return root;
  };

  test("a code anchor holding a capitalised run is declined, not exempted as a marker", () => {
    const lit = "process.env.SOME_SECRET_KEY";
    const root = fresh();
    put(root, "scripts/ship.ts", sub(`const t = ${JSON.stringify(lit)};`));
    noise(root, 12, lit);
    const r = textDependents(root, change);
    expect(readersOf(r)).toEqual([]);
    expect(r.declinedCommon.map(d => d.anchor)).toEqual([lit]);
  });

  test("the subject quoting its own anchor does not count as a reader", () => {
    const lit = "process.exit(1);";
    const root = fresh();
    put(root, "scripts/ship.ts", sub(`const t = ${JSON.stringify(lit)};`));
    noise(root, ANCHOR_READERS_MAX, lit); // MAX readers besides the subject
    const r = textDependents(root, change);
    expect(readersOf(r)).toHaveLength(ANCHOR_READERS_MAX);
    expect(r.declinedCommon).toEqual([]);
  });

  test("a short stem named through an import specifier keeps its edge", () => {
    const lit = "process.exit(1);";
    const root = fresh();
    put(root, "scripts/ship.ts", sub(`const t = ${JSON.stringify(lit)};`));
    noise(root, 10, lit);
    put(root, "test/imp.test.ts", `import { f } from "../scripts/ship";\nexport const a = ${JSON.stringify(lit)};\n`);
    expect(readersOf(textDependents(root, change))).toEqual(["test/imp.test.ts"]);
  });

  test("a basename inside a longer name is not naming the subject", () => {
    const lit = "process.exit(1);";
    const root = fresh();
    put(root, "scripts/git.ts", sub(`const t = ${JSON.stringify(lit)};`));
    noise(root, 10, lit);
    put(root, "test/digit.test.ts", `export const f = "digit.ts";\nexport const a = ${JSON.stringify(lit)};\n`);
    const r = textDependents(root, [{ path: "scripts/git.ts", hunks: [{ start: 2, lines: 1 }] }]);
    expect(readersOf(r)).toEqual([]);
  });
});

describe("#4018 review round 2: an all-caps code literal is not a marker", () => {
  test("a literal like MAX_BYTES = 4096; is declined when many readers hold it", () => {
    const lit = "MAX_BYTES = 4096;";
    const root = mkdtempSync(join(tmpdir(), "text-dependents-4018c-"));
    made.push(root);
    put(root, "scripts/ship.ts", `export function f() {\n  ${lit}\n}\n`);
    for (let i = 0; i < 12; i++) put(root, `test/c-${i}.test.ts`, `export const a${i} = ${JSON.stringify(lit)};\n`);
    const r = textDependents(root, [{ path: "scripts/ship.ts", hunks: [{ start: 2, lines: 1 }] }]);
    expect(readersOf(r)).toEqual([]);
    expect(r.declinedCommon.map(d => d.anchor)).toEqual([lit]);
  });
});

// #4051: `CODE_ANCHOR` admitted any literal holding one bracket, so a bare
// call token such as `console.error(` was an anchor and matched every reader
// that shared nothing with the source but the call. A name followed only by
// `(` is admitted only when the TARGET declares that name.
describe("#4051: a bare call token is not an anchor", () => {
  const bareRoot = (reader: string): string => {
    const root = mkdtempSync(join(tmpdir(), "text-dependents-bare-"));
    made.push(root);
    put(
      root,
      "lib/bare.ts",
      [
        "export function runContainerVerify(x: number) {", // 1
        "  console.error(x);", // 2
        "  const result = x + offset;", // 3
        "}", // 4
        "",
      ].join("\n"),
    );
    put(
      root,
      "test/bare-reader.test.ts",
      'import { readFileSync } from "fs";\n' +
        'const S = readFileSync("lib/bare.ts", "utf-8");\n' +
        reader,
    );
    return root;
  };
  const at = (line: number): ChangedFile[] => [
    { path: "lib/bare.ts", hunks: [{ start: line, lines: 1 }] },
  ];
  const routed = (root: string, line: number): boolean =>
    textDependents(root, at(line)).edges.some(e => e.reader === "test/bare-reader.test.ts");

  test("a reader whose only shared text is `console.error(` is not routed", () => {
    const root = bareRoot('export const a = S.indexOf("console.error(");\n');
    expect(routed(root, 2), "`console.error(` was admitted as an anchor").toBe(false);
  });

  test("a bare call to a name the target declares still routes", () => {
    const root = bareRoot('export const a = S.indexOf("runContainerVerify(");\n');
    expect(routed(root, 1), "a bare call to a target-declared name lost its edge").toBe(true);
  });

  test("a line that names a target-defined identifier still routes", () => {
    const root = bareRoot('export const a = S.indexOf("  const result = x + offset;");\n');
    expect(routed(root, 3), "a line of source lost its edge").toBe(true);
  });

  test("a bare call to a class method the target declares still routes", () => {
    const root = mkdtempSync(join(tmpdir(), "text-dependents-bare-method-"));
    made.push(root);
    put(root, "lib/klass.ts", "export class Holder {\n  recordOutcome(x: number) {\n    return x;\n  }\n}\n");
    put(
      root,
      "test/bare-reader.test.ts",
      'import { readFileSync } from "fs";\n' +
        'const S = readFileSync("lib/klass.ts", "utf-8");\n' +
        'export const a = S.indexOf("recordOutcome(");\n',
    );
    const r = textDependents(root, [{ path: "lib/klass.ts", hunks: [{ start: 2, lines: 1 }] }]);
    expect(r.edges.some(e => e.reader === "test/bare-reader.test.ts"), "a method head lost its edge").toBe(true);
  });

  const targetRouted = (targetSource: string, anchor: string): boolean => {
    const root = mkdtempSync(join(tmpdir(), "text-dependents-bare-form-"));
    made.push(root);
    put(root, "lib/klass.ts", targetSource);
    put(
      root,
      "test/bare-reader.test.ts",
      'import { readFileSync } from "fs";\n' +
        'const S = readFileSync("lib/klass.ts", "utf-8");\n' +
        `export const a = S.indexOf(${JSON.stringify(anchor)});\n`,
    );
    const r = textDependents(root, [{ path: "lib/klass.ts", hunks: [{ start: 2, lines: 1 }] }]);
    return r.edges.some(e => e.reader === "test/bare-reader.test.ts");
  };

  test.each([
    ["a parameter list holding a bracket", "export class H {\n  recordOutcome(h: (x: number) => void) {\n    return 1;\n  }\n}\n"],
    ["an override modifier", "export class H {\n  public override recordOutcome(x: number) {\n    return x;\n  }\n}\n"],
    ["an object-literal return type", "export class H {\n  recordOutcome(x: number): { ok: boolean } {\n    return { ok: true };\n  }\n}\n"],
    ["a one-line body", "export class H {\n  recordOutcome(x: number) { return x; }\n}\n"],
    ["a multi-line parameter list", "export class H {\n  async recordOutcome(\n    x: number,\n  ): Promise<void> {\n    return;\n  }\n  run() {\n    this.recordOutcome(1);\n  }\n}\n"],
    ["a generic method", "export class H {\n  recordOutcome<T>(x: T) {\n    return x;\n  }\n  run() {\n    this.recordOutcome(1);\n  }\n}\n"],
    ["a class-property arrow", "export class H {\n  private recordOutcome = (x: number) => {\n    return x;\n  };\n  run() {\n    this.recordOutcome(1);\n  }\n}\n"],
    ["an exports assignment", "exports.recordOutcome = (x) => x;\nfunction other() {\n  return recordOutcome(1);\n}\n"],
  ])("a declared name still routes: %s", (_label, src) => {
    expect(targetRouted(src, "recordOutcome("), `${_label} lost its edge`).toBe(true);
  });

  test("an imported-only name, a call statement and a space before the bracket do not route", () => {
    const callOnly = 'import { recordOutcome } from "./x";\nexport function g() {\n  recordOutcome(1);\n}\n';
    expect(targetRouted(callOnly, "recordOutcome(")).toBe(false);
    expect(targetRouted("export function g() {\n  console.error (1);\n}\n", "console.error (")).toBe(false);
    expect(targetRouted("describe(\"s\", function () {\n  return 1;\n});\n", "describe(")).toBe(false);
    expect(targetRouted("export class H {\n  serializeRecord(x) {\n    return x;\n  }\n  run() {\n    this.serializeRecord(1);\n  }\n}\n", ".serializeRecord(")).toBe(false);
    expect(targetRouted("export async function g() {\n  await console.error(1);\n}\n", "await console.error(")).toBe(false);
  });

  test("a bare call with a long uppercase run is gated like any other", () => {
    const src = 'import { parseHTTPSRESPONSE } from "./x";\nexport function g() {\n  parseHTTPSRESPONSE(1);\n}\n';
    expect(targetRouted(src, "parseHTTPSRESPONSE(")).toBe(false);
  });
});

// #4177: the walk outward from a reader that is not a test file. On merged PRs #4081,
// #4107 and #4116 this router added 392, 175 and 181 tests, nearly all through a
// production reader (`lib/scaffold/steps.ts`) whose importers are everything.
describe("#4177: a production reader routes the tests that import it, not the import closure", () => {
  const fixture = (): string => {
    const root = mkdtempSync(join(tmpdir(), "text-dependents-4177-"));
    made.push(root);
    put(root, "workflows/subject.js", SUBJECT);
    // A production reader: lifts the probe region as text.
    put(
      root,
      "lib/reader.ts",
      'import { readFileSync } from "fs";\n' +
        'export const S = readFileSync("workflows/subject.js", "utf-8");\n' +
        "export const decl = /^const probeTarget = config\\.probe \\|\\| null$/m.exec(S);\n",
    );
    put(root, "test/reader.test.ts", 'import { decl } from "../lib/reader";\nexport const d = decl;\n');
    // Two hops away: a production file importing the reader, and a test importing that.
    put(root, "lib/mid.ts", 'import { decl } from "./reader";\nexport const m = decl;\n');
    put(root, "test/far.test.ts", 'import { m } from "../lib/mid";\nexport const f = m;\n');
    // A test helper that reads the region, one more helper over it, and a test over both.
    put(
      root,
      "test/helpers/lift.ts",
      'import { readFileSync } from "fs";\n' +
        'const S = readFileSync("workflows/subject.js", "utf-8");\n' +
        "export const decl = /^const probeTarget = config\\.probe \\|\\| null$/m.exec(S);\n",
    );
    put(root, "test/helpers/wrap.ts", 'import { decl } from "./lift";\nexport const w = decl;\n');
    put(root, "test/through-helpers.test.ts", 'import { w } from "./helpers/wrap";\nexport const t = w;\n');
    return root;
  };

  test("the test that imports the production reader runs; the test two hops away does not", () => {
    const r = textDependents(fixture(), touching(7));
    expect(r.reading, r.unmeasuredReasons.join("; ")).toBe("MEASURED");
    expect(readersOf(r)).toContain("lib/reader.ts");
    expect(r.tests, "the test that imports the reader directly was dropped").toContain("test/reader.test.ts");
    expect(r.tests, "a test two import hops from the reader was routed").not.toContain("test/far.test.ts");
  });

  test("a test helper's importers are still walked through other helpers", () => {
    const r = textDependents(fixture(), touching(7));
    expect(readersOf(r)).toContain("test/helpers/lift.ts");
    expect(r.tests, "a test reaching the lifting helper through a second helper was dropped").toContain(
      "test/through-helpers.test.ts",
    );
  });
});

describe("#4177: a hub reader routes the tests named for it and is reported", () => {
  const hubFixture = (importing: number): string => {
    const root = mkdtempSync(join(tmpdir(), "text-dependents-4177-hub-"));
    made.push(root);
    put(root, "workflows/subject.js", SUBJECT);
    put(
      root,
      "lib/hubby.ts",
      'import { readFileSync } from "fs";\n' +
        'export const S = readFileSync("workflows/subject.js", "utf-8");\n' +
        "export const decl = /^const probeTarget = config\\.probe \\|\\| null$/m.exec(S);\n",
    );
    put(root, "test/hubby.test.ts", 'import { decl } from "../lib/hubby";\nexport const d = decl;\n');
    // named for the hub by containing its stem, not only by starting with it
    put(root, "test/lib-hubby-contract.test.ts", 'import { decl } from "../lib/hubby";\nexport const d = decl;\n');
    for (let i = 0; i < importing; i++) {
      put(root, `test/other-${i}.test.ts`, 'import { S } from "../lib/hubby";\nexport const s = S;\n');
    }
    return root;
  };

  test("over the limit: only the test named for the hub runs, and the hub is named", () => {
    const r = textDependents(hubFixture(HUB_IMPORTING_TESTS + 1), touching(7));
    expect(r.tests).toContain("test/hubby.test.ts");
    expect(r.tests, "a test whose name contains the hub's stem was dropped").toContain("test/lib-hubby-contract.test.ts");
    expect(r.tests.filter(t => t.startsWith("test/other-")), "an unrelated importer of the hub was routed").toEqual([]);
    expect(r.hubs).toEqual([{ reader: "lib/hubby.ts", importingTests: HUB_IMPORTING_TESTS + 3 }]);
  });

  test("at the limit: every importing test runs and nothing is reported", () => {
    const r = textDependents(hubFixture(HUB_IMPORTING_TESTS - 2), touching(7));
    expect(r.tests.filter(t => t.startsWith("test/other-")).length).toBe(HUB_IMPORTING_TESTS - 2);
    expect(r.hubs).toEqual([]);
  });
});

describe("#4238: a deleted file is read from the base commit, not reported UNMEASURED", () => {
  const sh = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    }).trim();

  /** A repo whose first commit holds `test/pipeline.test.ts` and a reader of it; the second deletes the test and edits the spec. */
  function deleted(): { root: string; base: string } {
    const root = mkdtempSync(join(tmpdir(), "text-dependents-4238-"));
    made.push(root);
    sh(root, "init", "-q");
    // The deleted file's own text carries a literal found nowhere else, so only a read of
    // the deleted text can route `lifter.test.ts` (reader.test.ts is reached through the spec too).
    put(root, "test/pipeline.test.ts", 'export const a = "runShipPipeline(1);";\nexport const z = "deletedOnlyAnchor();";\n');
    put(root, "test/lifter.test.ts", 'const p = "test/pipeline.test.ts";\nexport const c = "deletedOnlyAnchor();";\n');
    put(root, "test/reader.test.ts", 'const p = "test/pipeline.test.ts";\nexport const b = "runShipPipeline(1);";\n');
    put(root, "specs/S.md", "- [ ] runShipPipeline(1); runs\n");
    sh(root, "add", "-A");
    sh(root, "commit", "-q", "-m", "base");
    const base = sh(root, "rev-parse", "HEAD");
    sh(root, "rm", "-q", "test/pipeline.test.ts");
    put(root, "specs/S.md", "- [ ] runShipPipeline(1); is gone\n");
    sh(root, "add", "-A");
    sh(root, "commit", "-q", "-m", "delete");
    return { root, base };
  }
  const change: ChangedFile[] = [
    { path: "test/pipeline.test.ts", hunks: [{ start: 0, lines: 0 }] },
    { path: "specs/S.md", hunks: [{ start: 1, lines: 1 }] },
  ];

  test("a path deleted from the tree is read from --base and routes its lifters", () => {
    const { root, base } = deleted();
    const r = textDependents(root, change, base);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toContain("test/reader.test.ts");
    expect(r.tests).toContain("test/lifter.test.ts");
    expect(r.readFromBase).toEqual([`read from ${base.slice(0, 7)}: test/pipeline.test.ts`]);
  });

  test("a --base that is a ref name prints as a 7-character commit id", () => {
    const { root, base } = deleted();
    sh(root, "tag", "the-base", base);
    const r = textDependents(root, change, "the-base");
    expect(r.readFromBase).toEqual([`read from ${base.slice(0, 7)}: test/pipeline.test.ts`]);
  });

  test("a --base that names no commit is UNMEASURED and says so", () => {
    const { root } = deleted();
    const r = textDependents(root, change, "no-such-ref");
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join("\n")).toContain("names no commit");
  });

  test("a path missing at the base too is UNMEASURED and named", () => {
    const { root, base } = deleted();
    const r = textDependents(root, [{ path: "test/never-existed.test.ts" }], base);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join("\n")).toContain("test/never-existed.test.ts");
    expect(r.readFromBase).toEqual([]);
  });

  test("with no base given a missing path is UNMEASURED, as before", () => {
    const { root } = deleted();
    const r = textDependents(root, change);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join("\n")).toContain("test/pipeline.test.ts");
  });
});
