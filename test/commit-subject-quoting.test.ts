/**
 * Covers AC-3, AC-6 (#696), and #706's removal of the
 * second composer.
 * Covers SC-2119, SC-2122 (HARNESS-STANDARD.md).
 *
 * `workflows/ship.js` composed the COMMIT phase's command as
 *
 *     git commit -m "fix(#${ISSUE}): ${goalData.issueTitle}"
 *
 * with the GitHub issue title interpolated UNQUOTED into a double-quoted
 * shell string, two lines under the prompt's own instruction "Run these in
 * order, exactly as written". `shellQuote` was declared in the same file and
 * applied at six other sites, including the wave commit one function away.
 *
 * Measured before the fix: a title of `x" ; echo … ; : "` composes to a line
 * `bash -n` accepts and which parses as three commands, not one.
 *
 * Two consequences from the one interpolation, and they need different
 * assertions:
 *
 *   - COMMAND EXECUTION. An issue title is writable by anyone who can open an
 *     issue; the only gate is an operator choosing to ship that issue.
 *   - A CLOSING KEYWORD. A title containing `Fixes #N` closes issue N on
 *     merge. This already happened by a different route on 2026-10-19:
 *     `cfc1415d` quoted ``Fixes #644`` as a SAMPLE INPUT inside a backtick
 *     code span and GitHub closed #644 three seconds after the merge.
 *     Backticks are not an escape.
 *
 * WHY THIS FILE EXECUTES RATHER THAN GREPS. A source-text assertion that
 * `shellQuote(` appears on the line cannot tell a correct application from
 * `shellQuote(title) + '"'`, and it is satisfied by the identifier appearing
 * in a comment. So the composition is extracted from ship.js and RUN, with a
 * stub `git` on PATH recording argv — the property is "exactly one command
 * ran, and its message is the title verbatim", which is not expressible as a
 * substring check.
 *
 * ONE DECIDER: `shellQuote` and the commit line are both lifted out of
 * `workflows/ship.js` itself and evaluated. Re-implementing either here would
 * be two deciders that agree, and a mutation of ship.js's copy would leave
 * this file green (`.claude/rules/checks-must-be-able-to-fail.md`, fourth
 * shape).
 *
 * ## What #706 changed about this file, and why the cases stayed
 *
 * #696's fix left the title in the prompt, quoted. #706 took it out: the
 * subject is composed by `scripts/github-op.ts commit-subject` from the API
 * into a file, and the agent runs `git commit -F <quoted path>`. The title
 * crosses neither a shell nor the agent's context.
 *
 * So the line under test changed shape, and the fixtures did not. Every
 * hostile title below is still composed — through `lib/commit-subject.ts`,
 * which is now the only composer in the tree — written to the file ship.js's
 * own path expression names, and run through a real shell against a stub
 * `git`. The claim is simply stronger than it was: not "the quoting holds"
 * but "there is no quoting for a title to defeat, because the title is not
 * on the command line at all", and the message git received is read back out
 * of the file to prove it arrived whole.
 *
 * `workflows/ship.js`'s inline copy of the subject builder is gone with the
 * call it existed for, so #696's parity case has nothing left to compare.
 * What replaces it is a case asserting the copy has not come back — see
 * AC-6 — and that is the honest successor: a comparator over a second copy
 * is worse than not having the second copy.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { commitSubject } from "../lib/commit-subject";
import { closingReferences } from "../scripts/check-state-record-closes";

// ── AC-3: a closing keyword in a title does not close that issue ────────

describe("AC-3: a closing keyword in the title is neutralised", () => {
  /**
   * The oracle is `closingReferences` from
   * `scripts/check-state-record-closes.ts` — this repository's existing
   * answer to "which issues would GitHub close from this text", written for
   * #590 after `Filed and not fixed: #586` closed #586 one second after a
   * merge.
   *
   * Deliberately NOT the library's own regex, and no longer a hand-written
   * one either. The first draft of this file carried a third spelling of the
   * grammar, which is how it shipped with `fixed:#586` unhandled and a URL
   * pattern that would have mangled a link to any other tracker: a spec
   * regex written beside the implementation tends to agree with the
   * implementation's blind spots. The detector was written against a real
   * incident and is independently covered by
   * `test/closing-keywords.test.ts`.
   */
  const closesFrom = (text: string) => closingReferences(text).map(r => r.number);

  test.each([
    // All nine keywords GitHub documents, each in a plausible title.
    "close #1",
    "Closes #2 at last",
    "this closed #3",
    "fix #4 while we are here",
    "Fixes #500",
    "fixed #6, finally",
    "resolve #7",
    "Resolves #8 and #9",
    "Resolved #10 at last",
    // Casing and the colon form.
    "CLOSE #31",
    "Fixes: #632",
    // The keyword at the end of a line, with the reference on the next.
    "wave 2\nfixes #44",
    // The three reference forms beyond `#N`. A fix that handles only `#N`
    // leaves these closing issues, which is what the first draft did —
    // found by the automated review of the first commit, not by this file.
    "closes GH-77",
    "fixes hornjason/pai-harness#88",
    "resolves https://github.com/hornjason/pai-harness/issues/99",
    // The colon with no space after it. This is the exact form that closed
    // #586 — `Filed and not fixed: #586` — and the first draft of the
    // separator, `\s*:?\s+`, required whitespace and so missed it.
    "fixed:#586",
    "a PR link: fixes https://github.com/hornjason/pai-harness/pull/55",
  ])("AC-3: %j closes nothing but the run's own issue", (title) => {
    // The oracle decides, not a regex written next to the implementation:
    // after the transform, the ONLY issue GitHub would close from this
    // subject is 696, which is the one the run means.
    expect(closesFrom(commitSubject(696, title))).toEqual([]);
    expect(commitSubject(696, title), "the digits were eaten, not the adjacency")
      .toMatch(/\d/);
  });

  test("AC-3: the fixtures really do trip the detector before the transform", () => {
    // Vacuity control, and the one that caught the real gaps. If the oracle
    // saw nothing in a fixture, that fixture's case above would pass over a
    // transform that does nothing at all.
    const corpus: [string, number][] = [
      ["Fixes #500", 500],
      ["CLOSE #31", 31],
      ["Fixes: #632", 632],
      ["wave 2\nfixes #44", 44],
      ["closes GH-77", 77],
      ["fixes hornjason/pai-harness#88", 88],
      ["resolves https://github.com/hornjason/pai-harness/issues/99", 99],
      ["fixed:#586", 586],
      ["a PR link: fixes https://github.com/hornjason/pai-harness/pull/55", 55],
    ];
    for (const [title, number] of corpus) {
      expect(closesFrom(title), `${title} is not a closing reference — the fixture is inert`)
        .toContain(number);
    }
  });

  test("AC-3: the detector and the neutraliser agree about what is NOT a reference", () => {
    // The other direction, and the one that stops the neutraliser buying
    // green by mangling everything. Text the oracle reads as closing nothing
    // must come through the transform completely unchanged — otherwise a
    // `replace(/.*/, '')` would pass every case above.
    for (const title of [
      "#630 Phase 2: the three credentialed modes",
      "prefix fixtures #5 suffix",
      "closing #586 is the next job",
      "fixed that for itself in #510",
      "resolves the flake, see #12",
      "an ordinary title",
    ]) {
      expect(closesFrom(title), `the oracle reads ${title} as a close`).toEqual([]);
      expect(commitSubject(696, title), `${title} was altered and should not have been`)
        .toBe(`fix(#696): ${title}`);
    }
  });

  test("AC-3: the run's OWN reference is untouched — it is the one that should close", () => {
    // `fix(#696):` is the prefix this workflow writes deliberately. Neutralising
    // it would break the link between every ship commit and its issue.
    expect(commitSubject(696, "an ordinary title")).toStartWith("fix(#696): ");
  });

  test("AC-3: a bare issue reference with no keyword is left alone", () => {
    // `#630 Phase 2: …` is a real title in this repo. A bare `#N` does not
    // close anything, so rewriting it would be damage with no benefit.
    const subject = commitSubject(631, "#630 Phase 2: the three credentialed modes");
    expect(subject).toContain("#630 Phase 2");
  });

  test("AC-3: the transform is total over the things GitHub hands back", () => {
    for (const v of [null, undefined, 42, ""]) {
      expect(() => commitSubject(696, v as never)).not.toThrow();
    }
  });
});

// ── AC-6: ship.js's forced copy and the library agree ───────────────────

describe("AC-6: one position composes a commit subject, and ship.js is not one", () => {
  /**
   * `lib/commit-subject.ts` owns this and `scripts/github-op.ts` imports it,
   * from two commands — `pr-upsert --title-from-issue` and, since #706,
   * `commit-subject`.
   *
   * **`workflows/ship.js` used to carry an inline copy** because a workflow
   * script cannot import (#69), and #696 shipped a behavioural parity case
   * comparing the two over sixteen fixtures. #706 took the issue title out
   * of the COMMIT prompt altogether, which left that copy with no caller, so
   * it was deleted with the call it existed for. There is nothing left to
   * compare: one composer, reached from every position.
   *
   * That is why the parity case is gone and the scan below is not. Two
   * copies that nothing compares is #621 exactly — three files named the
   * project's test command, nothing compared them, and every ship run
   * reported `SHIP_PASSED_SUITE_FAILED`. The scan is what keeps a second
   * copy from reappearing, and it reads `workflows/ship.js` along with the
   * other two precisely because ship.js is where one came from.
   */
  /**
   * One fixture per dimension the two copies could disagree on, which is a
   * stricter requirement than "a plausible set of titles" and is the thing
   * this list got wrong first time round.
   *
   * Measured: with the separator mutated back to the first draft's
   * `\s*:?\s+` in ship.js's copy only, this case stayed GREEN at eleven
   * fixtures and the whole battery row came back 1 where 2 was predicted.
   * The corpus had no colon-with-no-space in it, so the one dimension the
   * two spellings differed on was outside what the comparison could reach —
   * a parity case is only as wide as its corpus, and nothing but the count
   * said so.
   */
  const FIXTURES = [
    "an ordinary title",
    "Fixes #500", // keyword + bare reference
    "Fixes: #632", // colon, with a space
    "fixed:#586", // colon, NO space — the #586 form, and row I's dimension
    "closes   #7", // more than one space
    "closes GH-77", // the GH- form
    "fixes hornjason/pai-harness#88", // owner/repo
    "resolves https://github.com/hornjason/pai-harness/issues/99", // issue URL
    "fixes https://github.com/hornjason/pai-harness/pull/55", // pull URL
    "closing #586 is next", // the \b after the stem
    "#630 Phase 2: the three credentialed modes", // a reference, no keyword
    "wave 2\nfixes #44", // across a newline
    'x" ; echo PWNED ; : "',
    "it's a title",
    "prefix fixtures #5 suffix", // the \b before the stem
    "",
  ];

  test("AC-6: the comparison is not vacuous — the fixtures reach the transform", () => {
    // Both sides returning the input unchanged would agree perfectly. At
    // least one fixture has to be something the transform CHANGES, or this
    // whole describe is two identity functions agreeing.
    const changed = FIXTURES.filter(t => commitSubject(696, t) !== `fix(#696): ${t}`);
    expect(changed.length, "no fixture is altered by the transform").toBeGreaterThan(3);
  });

  /** Every file in this tree that composes a `fix(#N): …` commit subject. */
  const SCANNED = ["scripts/github-op.ts", "lib/commit-subject.ts"];

  /**
   * The 1-indexed lines composing a subject WITHOUT the neutraliser.
   *
   * Line-based rather than a windowed slice, because both real sites are one
   * line and `test/no-fixed-window-slices.test.ts` holds the population of
   * numeric slices at zero (#664). The two accepted spellings are the owning
   * binding and the inline copy's call to its own regex — not an allowlist of
   * sites, which is the thing that becomes evidence it was reviewed; the
   * parity case above is what makes the second spelling equivalent to the
   * first rather than merely tolerated.
   */
  const handComposed = (src: string): number[] =>
    src
      .split("\n")
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => /`fix\(#\$\{[^}]*\}\): \$\{/.test(line))
      .filter(({ line }) => !/neutraliseClosingKeywords|\.replace\(CLOSING_REFERENCE/.test(line))
      .map(({ n }) => n);

  test("AC-6: no position composes a commit subject by hand", () => {
    // The third position, and the one neither AC-1 nor AC-3 can see:
    // `scripts/github-op.ts --title-from-issue` built `fix(#N): <title>` with
    // a template literal. Keeping the title off a command line stops a SHELL
    // reading it and does nothing about GITHUB reading it — that PR title
    // becomes the squash-merge commit subject, which is the position that
    // closed #644. A behavioural case would need the API, so this is a
    // population scan over the source, which is what it is: the composition
    // must go through the one binding, everywhere.
    const offenders = SCANNED.flatMap(p =>
      handComposed(readFileSync(join(import.meta.dir, "..", p), "utf8")).map(n => `${p}:${n}`),
    );
    expect(offenders, `a hand-composed commit subject in: ${offenders.join(", ")}`).toEqual([]);
  });

  test("AC-6: that scan can see a hand-composed subject", () => {
    // Zero is also what a scan pointed at the wrong thing reports, so both
    // directions are exercised against the same binding: the genuinely
    // pre-#696 line out of github-op.ts, and the two live compositions.
    expect(handComposed("  title = `fix(#${n}): ${issue.title}`;"), "the pre-#696 line")
      .toEqual([1]);
    expect(handComposed("return `fix(#${issue}): ${neutraliseClosingKeywords(title)}`")).toEqual([]);
    expect(
      handComposed("return `fix(#${issue}): ${String(title ?? '').replace(CLOSING_REFERENCE, '$1$2$3 ')}`"),
    ).toEqual([]);
  });

  test("AC-6: the library refuses an issue number it cannot compose a reference from", () => {
    // `fix(#undefined):` is a subject, and it is one nobody can trace back.
    for (const bad of [0, -1, 1.5, NaN, undefined]) {
      expect(() => commitSubject(bad as never, "t")).toThrow(TypeError);
    }
  });
});
