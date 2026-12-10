/**
 * #668 — an anchor that names two places.
 *
 * `lib/source-slice.ts` refused four bad cuts by name and returned a
 * CONFIDENT WRONG ONE for the fifth. `structuralCut` used `indexOf`,
 * `structuralCutAround` used `lastIndexOf`, and neither counted — so a
 * duplicated anchor produced a well-formed, non-empty cut about whichever
 * occurrence the direction of the search happened to reach.
 *
 * That is worse than the four it did refuse, because those return nothing
 * and this returns something. It is the failure line numbers already had
 * (#514), arriving in the module written to replace them.
 *
 * `lib/source-anchor.ts` is named in that module's own docblock as its
 * model, and has said *"not found and found-twice are both refusals"*
 * since it was written. This is the sibling catching up.
 *
 * ## The live instances, which the issue said did not exist
 *
 * #668 was filed saying *"Not live — no duplicate anchor among the
 * converted sites."* **Two of the eleven converted sites were live**, found
 * the moment the refusal was switched on, and neither was findable by
 * reading:
 *
 *   - `test/agent-timings-queued.test.ts` cut around `TIMING: ${t.agent}`,
 *     which occurs THREE times in that loop — the orphan line, the
 *     unterminated line and the one with the wait on it. The case is named
 *     "the TIMING log line prints the wait when there was one" and the cut
 *     was anchored on the orphan line.
 *   - `test/ac-coverage.test.ts` used the start anchor `    acs: {`, which
 *     is also a substring of the ten-space-indented
 *     `          acs: { type: 'array', … }` further down `ship.js`.
 *
 * Both were green. Both are now spelled uniquely.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

import {
  AmbiguousAnchorError,
  AnchorNotFoundError,
  anchorOccurrences,
  structuralCut,
  structuralCutAround,
} from "../../lib/source-slice";

const REPO = join(import.meta.dir, "..", "..");

/**
 * A document in which `marker` genuinely occurs twice, in two different
 * constructs that a cut would answer differently about.
 *
 * Not two identical blocks: if both occurrences produced the same cut, the
 * fixture would reach its assertion whether or not the feature existed
 * (#500). The second block's body differs, so "which one did you cut" has
 * an observable answer.
 */
const DOUBLED = [
  "function alpha() {",
  "  const marker = 1;",
  "  return 'FIRST_BODY';",
  "}",
  "",
  "function beta() {",
  "  const marker = 1;",
  "  return 'SECOND_BODY';",
  "}",
  "",
].join("\n");

describe("#668: a duplicated anchor is refused, not guessed at", () => {
  test("the premise: the two occurrences really would cut different regions", () => {
    // Without this the refusal could be hiding an ambiguity that does not
    // matter, and no count in this file would show it.
    const first = DOUBLED.indexOf("const marker = 1;");
    const last = DOUBLED.lastIndexOf("const marker = 1;");
    expect(first).not.toBe(last);
    expect(DOUBLED.slice(first).includes("FIRST_BODY")).toBe(true);
    expect(DOUBLED.slice(last).includes("FIRST_BODY")).toBe(false);
  });

  test("structuralCut refuses a doubled subject anchor, with the count", () => {
    let thrown: unknown;
    try {
      structuralCut(DOUBLED, "const marker = 1;", { endAnchor: "\n}" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(AmbiguousAnchorError);
    const err = thrown as AmbiguousAnchorError;
    expect(err.occurrences, "the count is the thing a reader would otherwise go and compute").toBe(2);
    expect(err.message).toContain("appears 2 times");
    expect(err.message, "and the anchor itself, or nobody knows which cut refused")
      .toContain("const marker = 1;");
    expect(err.message).toContain("anchor");
  });

  test("structuralCutAround refuses a doubled SUBJECT anchor", () => {
    expect(() =>
      structuralCutAround(DOUBLED, "const marker = 1;", {
        startAnchor: "function alpha() {",
        end: { balanced: "{" },
      }),
    ).toThrow(AmbiguousAnchorError);
  });

  /**
   * The half the cheapest wrong fix leaves out.
   *
   * `structuralCutAround` reached for `lastIndexOf(startAnchor, at)`, which
   * makes a duplicated start anchor look RESOLVED — it picks the nearest
   * preceding occurrence, which is a plausible region and not necessarily
   * the right one. A refusal added only to `structuralCut` would leave this
   * exactly as it was.
   */
  test("structuralCutAround refuses a doubled START anchor, named as the start anchor", () => {
    const doc = ["function wrap() {", DOUBLED, "}", ""].join("\n");
    let thrown: unknown;
    try {
      structuralCutAround(doc, "SECOND_BODY", {
        startAnchor: "const marker = 1;",
        end: { balanced: "{" },
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(AmbiguousAnchorError);
    expect((thrown as AmbiguousAnchorError).message, "the role tells the caller WHICH argument to fix")
      .toContain("start anchor");
  });

  test("a unique anchor is unaffected — the refusal is about duplication, not about counting", () => {
    expect(structuralCut(DOUBLED, "function beta() {", { balanced: "{" })).toContain("SECOND_BODY");
    expect(structuralCut(DOUBLED, "function beta() {", { balanced: "{" })).not.toContain("FIRST_BODY");
  });

  test("absent is still AnchorNotFoundError, and the two refusals stay distinct", () => {
    // One refusal for both would make "you spelled it wrong" and "you named
    // two places" the same message, and they need different fixes.
    expect(() => structuralCut(DOUBLED, "function gamma() {", { balanced: "{" }))
      .toThrow(AnchorNotFoundError);
    expect(() => structuralCut(DOUBLED, "const marker = 1;", { endAnchor: "\n}" }))
      .not.toThrow(AnchorNotFoundError);
  });

  /**
   * The end anchor is NOT counted, and that is a decision rather than an
   * omission carried forward.
   *
   * An end anchor is a boundary searched FORWARD from a known start, so the
   * nearest one is correct by construction. `"\n}"` closes hundreds of
   * functions in any file worth cutting; refusing it as ambiguous would
   * make the end-anchor form unusable, which is how a refusal becomes one
   * everybody learns to click past.
   */
  test("a repeated END anchor is not ambiguous — the nearest one is the boundary", () => {
    expect(anchorOccurrences(DOUBLED, "\n}"), "the premise: the end anchor really does repeat")
      .toBe(2);
    const cut = structuralCut(DOUBLED, "function alpha() {", { endAnchor: "\n}" });
    expect(cut).toContain("FIRST_BODY");
    expect(cut, "it must stop at the FIRST close, not run to the second").not.toContain("SECOND_BODY");
  });
});

describe("#668: anchorOccurrences is the one binding that counts", () => {
  test("it counts overlapping-free occurrences, and an empty anchor is zero", () => {
    expect(anchorOccurrences("a b a b a", "a")).toBe(3);
    expect(anchorOccurrences("abc", "z")).toBe(0);
    // `"abc".split("")` is three elements, so the naive form reports 2 for
    // an anchor that names nothing — and `indexOf("")` is 0, so without the
    // guard an empty anchor silently cuts from the top of the file.
    expect(anchorOccurrences("abc", ""), "an anchor that names nothing occurs nowhere").toBe(0);
  });

  test("an empty anchor is refused rather than cutting from offset zero", () => {
    expect(() => structuralCut(DOUBLED, "", { balanced: "{" })).toThrow(AnchorNotFoundError);
  });

  test("test/worktree-repo.test.ts no longer counts occurrences by hand", () => {
    // Criterion 2. The mutant builder there wrote
    // `source.split(ELSE_SITE).length - 1` and refused on anything but 1,
    // which is the same question `structuralCut` now asks. Two deciders
    // answering one question are behaviourally one: mutating either leaves
    // the other refusing, and the row measures 0.
    const src = readFileSync(join(REPO, "test", "worktree-repo.test.ts"), "utf-8");
    expect(src).not.toContain("source.split(ELSE_SITE).length - 1");
    expect(src, "and the site is still cut, so the refusal is still reached")
      .toContain("structuralCut(source, ELSE_SITE");
  });
});
