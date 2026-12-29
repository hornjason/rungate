/**
 * What `prePrEvidenceViolations` reads a pull request body for (#3193, #3129,
 * ADR-033 decisions 1 to 3).
 *
 * The artefacts read here are the ones the first two Layer 1 criteria of
 * `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` ask for: a fenced block holding the
 * project's test command and at least one more non-empty line, its output; and
 * a section headed `Pre-PR review` that says what a fresh-context review of the
 * diff found. Nothing here claims either criterion. ADR-033 decision 5 says the
 * tick comes from an observed run, so the ids below sit in string constants and
 * in prose, never in a title or a label.
 *
 * Each case holds the exemption inputs fixed (a person's pull request changing
 * one code file) and varies the body, or holds the body fixed and varies who
 * owes nothing, so a change that simply warned more, or less, cannot turn a
 * case green for the wrong reason. Each case about one artefact holds the
 * other one shown, and asserts which criteria were named, not how many.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { GOAL_PREDICTED_RULE_NAME, PRE_PR_EVIDENCE_PREFIX, PRE_PR_REVIEW_SETTING, PRE_PR_RULE_CRITERIA, PRE_PR_REVIEW_REFUSES, type PrePrEvidenceInput, prePrEvidenceRefusals, prePrEvidenceViolations, prePrReviewOff } from "../lib/pre-pr-evidence";

const A1 = "CRC-A1";
const A2 = "CRC-A2";
const HUMAN = { login: "a-person", __typename: "User" };
const RENOVATE = { login: "renovate", __typename: "Bot" };
const FENCE = "```";

/** The review section this repository's own pull requests carry. */
const REVIEWED = "\n## Pre-PR review\n\nA fresh-context subagent given only the diff and the issue found nothing to fix.\n";

/** A body whose only fenced block is `lines`, with the review section shown. */
const fenced = (...lines: string[]) => `Fixes #9\n\n## Suites\n\n${FENCE}\n${lines.join("\n")}\n${FENCE}\n${REVIEWED}`;

/** The command, then what it printed: the block this repository's own pull requests carry. */
const BLOCK = `${FENCE}\n$ bun test test/pre-pr-evidence.test.ts\n 12 pass\n 0 fail\n${FENCE}\n`;

/** Both artefacts shown. */
const SHOWN = fenced("$ bun test test/pre-pr-evidence.test.ts", " 12 pass", " 0 fail");

/** The test output shown, and `review` where the review section would be. */
const withReview = (review: string) => `Fixes #9\n\n## Suites\n\n${BLOCK}\n${review}`;

const input = (over: Partial<PrePrEvidenceInput> = {}): PrePrEvidenceInput => ({
  body: SHOWN,
  changedPaths: ["lib/x.ts"],
  author: HUMAN,
  testCommand: "bun test",
  filesTotal: (over.changedPaths ?? ["lib/x.ts"]).length,
  ...over,
});

/** The criterion each violation names, in order. */
const named = (over: Partial<PrePrEvidenceInput> = {}) =>
  prePrEvidenceViolations(input(over)).map(v => /CRC-A\d+/.exec(v)?.[0] ?? `unnamed: ${v}`);

describe("the test command and its output, in one fenced block", () => {
  test("a block holding the command and what it printed owes nothing", () => {
    expect(prePrEvidenceViolations(input())).toEqual([]);
  });

  test("the prefix is the literal the annotations will be counted by", () => {
    expect(PRE_PR_EVIDENCE_PREFIX).toBe("PRE-PR EVIDENCE:");
  });

  test("a body with no fenced block is named as missing the test output, under the fixed prefix", () => {
    const v = prePrEvidenceViolations(input({ body: `Fixes #9\n\nAll tests pass.\n${REVIEWED}` }));
    expect(v).toHaveLength(1);
    expect(v[0]!.startsWith(PRE_PR_EVIDENCE_PREFIX)).toBe(true);
    expect(v[0]).toContain(A1);
    expect(v[0]).toContain("`bun test`");
  });

  test("the command written in prose and its output in a block is not the artefact", () => {
    const body = `Fixes #9\n\nRan \`bun test test/x.test.ts\`:\n\n${FENCE}\n 12 pass\n 0 fail\n${FENCE}\n${REVIEWED}`;
    expect(named({ body })).toEqual([A1]);
  });

  test("a block holding only the command, with no output, is not the artefact", () => {
    expect(named({ body: fenced("bun test test/x.test.ts", "", "   ") })).toEqual([A1]);
  });

  test("output under another command is not the project's: the command decides", () => {
    const npm = fenced("$ npm test", "12 passing");
    expect(named({ body: npm })).toEqual([A1]);
    expect(prePrEvidenceViolations(input({ body: npm, testCommand: "npm test" }))).toEqual([]);
    expect(named({ testCommand: "npm test" })).toEqual([A1]);
  });

  // #5320: a consumer whose `dev.agentTestCmd` wraps `testCmd` pastes the wrapper's line, and the wrapper's
  // output never names `testCmd`. The wrapper's head (the text before its first `<`) counts beside it.
  const WRAPPER = "scripts/check-unit-suite.sh <changed test files> --quiet";
  test("a block holding the agentTestCmd wrapper's command and its output passes, as one holding testCommand does", () => {
    const wrapped = fenced("$ scripts/check-unit-suite.sh test/a.test.ts test/b.test.ts", " 12 pass", " 0 fail");
    expect(named({ body: wrapped, testCommand: "bun test --isolate" })).toEqual([A1]);
    expect(named({ body: wrapped, testCommand: "bun test --isolate", agentTestCommand: WRAPPER })).toEqual([]);
  });

  test("a block holding neither testCommand nor the agentTestCmd wrapper still fails, and so does a wrapper with no output", () => {
    const other = fenced("$ scripts/other.sh test/a.test.ts", " 12 pass");
    expect(named({ body: other, testCommand: "bun test --isolate", agentTestCommand: WRAPPER })).toEqual([A1]);
    const bare = fenced("$ scripts/check-unit-suite.sh test/a.test.ts");
    expect(named({ body: bare, testCommand: "bun test --isolate", agentTestCommand: WRAPPER })).toEqual([A1]);
    // A head that is empty or blank names nothing: every line would contain it.
    const any = fenced("$ anything", " 12 pass");
    expect(named({ body: any, testCommand: "bun test --isolate", agentTestCommand: "<changed test files>" })).toEqual([A1]);
    expect(named({ body: any, testCommand: "bun test --isolate", agentTestCommand: "   " })).toEqual([A1]);
  });

  test("the command in one block and output that does not name it in another is not one block that shows both", () => {
    // Bun's own first output line, `bun test v1.3.14`, names the command, so a
    // block of bun's raw output does count: it holds the command and more.
    const body = `Fixes #9\n\n${FENCE}\nbun test test/x.test.ts\n${FENCE}\n\n${FENCE}\n12 pass\n${FENCE}\n${REVIEWED}`;
    expect(named({ body })).toEqual([A1]);
  });

  test("a block inside an HTML comment renders as nothing, so it is not the artefact", () => {
    const hidden = `Fixes #9\n\n<!--\n${FENCE}bash\n$ bun test\n 1 pass\n${FENCE}\n-->\n${REVIEWED}`;
    expect(named({ body: hidden })).toEqual([A1]);
  });

  test("a comment opened inside a line ends at a blank line, so it hides no block after one", () => {
    const body = `Fixes #9\n\nNothing to fix. <!-- see the thread\n\n${BLOCK}\n<!-- template note -->\n${REVIEWED}`;
    expect(named({ body })).toEqual([]);
  });

  test("a tilde fence with an info string counts: the fence is the shared reader's", () => {
    expect(prePrEvidenceViolations(input({ body: `~~~console\n$ bun test\n3 pass\n~~~\n${REVIEWED}` }))).toEqual([]);
  });

  test("a body GitHub stored with CRLF line ends reads as the same body", () => {
    expect(prePrEvidenceViolations(input({ body: SHOWN.replace(/\n/g, "\r\n") }))).toEqual([]);
  });
});

describe("a Pre-PR review section that says what the review found", () => {
  test("a body showing its test output but no review section is named as missing the review, under the fixed prefix", () => {
    const v = prePrEvidenceViolations(input({ body: withReview("") }));
    expect(v).toHaveLength(1);
    expect(v[0]!.startsWith(PRE_PR_EVIDENCE_PREFIX)).toBe(true);
    expect(v[0]).toContain(A2);
    expect(v[0]).toContain("Pre-PR review");
  });

  test("the work loop's name for the section counts as well, with or without a note after it", () => {
    expect(named({ body: withReview("## Fresh-context review\n\nNothing to fix.\n") })).toEqual([]);
    expect(named({ body: withReview("## Fresh-context review (given only the diff and #9)\n\n1. A title.\n") })).toEqual([]);
    expect(named({ body: withReview("### pre-PR Review (fresh context)\n\nNo findings.\n") })).toEqual([]);
  });

  test("a heading with nothing under it is not the review: the next heading, or the end, closes it", () => {
    expect(named({ body: withReview("## Pre-PR review\n\n## Notes\n\nThe review is pending.\n") })).toEqual([A2]);
    expect(named({ body: withReview("## Pre-PR review\n\n   \n") })).toEqual([A2]);
  });

  test("a subheading inside the section is part of it, but is not content on its own", () => {
    expect(named({ body: withReview("## Pre-PR review\n\n### Findings\n\n1. A test title.\n") })).toEqual([]);
    expect(named({ body: withReview("## Pre-PR review\n\n### Findings\n\n## Notes\n\nx\n") })).toEqual([A2]);
  });

  test("a placeholder comment or a rule renders as nothing, so it is not what the review found", () => {
    expect(named({ body: withReview("## Pre-PR review\n\n<!-- paste the findings here -->\n") })).toEqual([A2]);
    expect(named({ body: withReview("## Pre-PR review\n\n<!--\npaste the findings\nhere\n-->\n") })).toEqual([A2]);
    expect(named({ body: withReview("## Pre-PR review\n\n---\n\n* * *\n") })).toEqual([A2]);
    expect(named({ body: withReview("## Pre-PR review\n\n<!-- one finding: --> A test title.\n") })).toEqual([]);
    expect(named({ body: withReview("## Pre-PR review\n\n- a test title\n") })).toEqual([]);
  });

  test("an unclosed comment that opens a line hides the rest of the body; one inside a line is literal text", () => {
    expect(named({ body: withReview("## Pre-PR review\n\n<!-- paste the findings here\n") })).toEqual([A2]);
    expect(named({ body: withReview("## Pre-PR review\n\n<!-- paste the findings here\nNothing to fix.\n") })).toEqual([A2]);
    expect(named({ body: withReview("## Pre-PR review\n\nNothing to fix. <!-- see the thread\n") })).toEqual([]);
  });

  test("a comment marker inside a fenced block is code, so it hides nothing after the block", () => {
    const block = `${FENCE}\n$ bun test x\n 1 pass\n<!-- unclosed sample\n${FENCE}\n`;
    expect(named({ body: `Fixes #9\n\n${block}\n## Pre-PR review\n\nNothing to fix.\n` })).toEqual([]);
    expect(named({ body: `Fixes #9\n\n${block}\n## Pre-PR review\n\n<!-- paste the findings here -->\n` })).toEqual([A2]);
  });

  test("comments and fences are read in one pass: a fence line inside a comment is comment text (#3267)", () => {
    // 1. the block after a comment that held a fence line is code, so it is the artefact
    const first = `Fixes #9\n\n<!--\n${FENCE}\n-->\n${FENCE}\n<!-- $ bun test -->\n 1 pass\n${FENCE}\n${REVIEWED}`;
    expect(named({ body: first })).toEqual([]);
    // 2. a second comment opened after one holding a fence line hides the block inside it
    const second = `Fixes #9\n\n<!-- note\n${FENCE}\n-->\n<!--\n${FENCE}\n$ bun test\n 1 pass\n${FENCE}\n-->\n${REVIEWED}`;
    expect(named({ body: second })).toEqual([A1]);
    // 3. a placeholder after a comment that held a fence line is still a placeholder
    const third = `Fixes #9\n\n${BLOCK}\n<!--\n${FENCE}\n-->\n## Pre-PR review\n<!-- paste the findings here -->\n`;
    expect(named({ body: third })).toEqual([A2]);
  });

  test("an inline comment ends at its paragraph: a heading or a fence line makes it literal text (#3267)", () => {
    const heading = `Fixes #9 <!-- see\n## Pre-PR review\nNothing to fix.\n<!-- done -->\n`;
    expect(named({ body: `${BLOCK}\n${heading}` })).toEqual([]);
    const fence = `${BLOCK}\nFixes #9 <!-- see\n${FENCE}\n<!-- done -->\n${FENCE}\n${REVIEWED}`;
    expect(named({ body: fence })).toEqual([]);
    // a quote, a list item and a rule end it too, so the section after them is kept
    for (const interrupter of ["> quote", "- item", "---"]) {
      const body = `${BLOCK}\nFixes #9 <!-- see\n${interrupter}\n## Pre-PR review\nNothing to fix.\n<!-- done -->\n`;
      expect(named({ body })).toEqual([]);
    }
  });

  test("text after a block comment's closing marker is HTML, never a heading or a fence (#3267)", () => {
    // a heading after the marker renders as no heading, so the review is not shown
    expect(named({ body: `${BLOCK}\nFixes #9\n<!-- x -->## Pre-PR review\n\nNothing to fix.\n` })).toEqual([A2]);
    expect(named({ body: `${BLOCK}\n<!--\npaste\n--> ## Pre-PR review\nNothing to fix.\n` })).toEqual([A2]);
    // a fence opener after the marker opens no block, so the test output is not shown
    const fence = `Fixes #9\n<!-- note --> ${FENCE}console\n$ bun test\n 3 pass\n${FENCE}\n${REVIEWED}`;
    expect(named({ body: fence })).toEqual([A1, A2]);
  });

  test("a comment opened in a quote runs across quoted lines; one opened on a heading line closes on it (#3267)", () => {
    expect(named({ body: withReview("## Pre-PR review\n\n> <!-- paste the findings here\n> -->\n") })).toEqual([A2]);
    expect(named({ body: `${BLOCK}\nFixes #9\n## Pre-PR review <!-- see\nNothing to fix. -->\n` })).toEqual([]);
  });

  test("one tokenizer reads every corner the review found in rounds 1 to 3 the way CommonMark does (#3267)", () => {
    const review = (b: string) => `${BLOCK}\nFixes #9\n${b}`;
    // an indented block comment's tail is HTML, not a heading or a fence
    expect(named({ body: review("  <!-- x -->## Pre-PR review\n\nNothing to fix.\n") })).toEqual([A2]);
    expect(named({ body: `Fixes #9\n  <!-- note --> ${FENCE}console\n$ bun test\n 3 pass\n${FENCE}\n${REVIEWED}` })).toEqual([A1, A2]);
    // a comment's tail inside a paragraph is text, so it opens no fence
    expect(named({ body: `Fixes #9 <!-- note\nx --> ${FENCE}\n$ bun test\n 12 pass\n${FENCE}\n${REVIEWED}` })).toEqual([A1, A2]);
    // a blank quoted line keeps a quoted comment open
    expect(named({ body: review("## Pre-PR review\n> <!--\n>\n> paste the findings here\n> -->\n") })).toEqual([A2]);
    expect(named({ body: review("## Pre-PR review\n\n> <!-- paste the findings here\n>\n> -->\n") })).toEqual([A2]);
    // a fence line inside an HTML block is raw HTML: it opens no block, so the output is not shown
    expect(named({ body: `Fixes #9\n<details>\n${FENCE}\n$ bun test\n 3 pass\n${FENCE}\n${REVIEWED}` })).toEqual([A1]);
    // the same <details> block after a blank line is text, and a fence after it is a real fence
    expect(named({ body: `Fixes #9\n\n<details>\n\n${BLOCK}</details>\n${REVIEWED}` })).toEqual([]);
  });

  test("a fence the end of its quote cut short does not flip the next block's open and close (#3267)", () => {
    const body = `Fixes #9\n\n> ${FENCE}\n> x\n\n${FENCE}\n$ bun test test/pre-pr-evidence.test.ts\n${FENCE}\n${REVIEWED}`;
    expect(named({ body })).toEqual([A1]);
    // a comment closed by `--!>` is a comment as a browser reads the HTML GitHub sends it (CommonMark closes only at `-->`)
    expect(named({ body: withReview("## Pre-PR review\n\n<!-- paste the findings here --!>\n") })).toEqual([A2]);
  });

  test("`<!-->` and `<!--->` are complete comments, so they hide nothing after them (#3267)", () => {
    expect(named({ body: withReview("## Pre-PR review\n\nA <!--> paste the findings here\n") })).toEqual([]);
    expect(named({ body: withReview("## Pre-PR review\n\n<!--> paste\n\nNothing to fix.\n") })).toEqual([]);
    expect(named({ body: withReview("## Pre-PR review\n\n<!--->\n") })).toEqual([A2]);
  });

  test("a review written as a table is read through its body cells (#3267)", () => {
    expect(named({ body: withReview("## Pre-PR review\n\n| Finding | Result |\n|---|---|\n| none | nothing to fix |\n") })).toEqual([]);
    expect(named({ body: withReview("## Pre-PR review\n\n| Finding | Result |\n|---|---|\n") })).toEqual([A2]);
  });

  test("a bold heading is the section's heading; an inline tag with no text shows nothing (#3267)", () => {
    expect(named({ body: withReview("## **Pre-PR review**\n\nNothing to fix.\n") })).toEqual([]);
    expect(named({ body: withReview("## Pre-PR review\n\n<span></span>\n") })).toEqual([A2]);
    expect(named({ body: withReview("## Pre-PR review\n\n- <b></b>\n") })).toEqual([A2]);
  });

  test("a `>` inside a quoted attribute value does not end its tag (#3267)", () => {
    expect(named({ body: withReview('## Pre-PR review\n\n<img src="x" alt=">">\n') })).toEqual([A2]);
    expect(named({ body: withReview('## Pre-PR review\n\n<img src="x" alt=">"> Nothing to fix.\n') })).toEqual([]);
  });

  test("a test command with &, < or quotes matches its fenced block as written (#3267)", () => {
    const cmd = 'bun run lint && bun test <x> "q"';
    const body = `Fixes #9\n\n${FENCE}\n${cmd}\n 12 pass\n${FENCE}\n${REVIEWED}`;
    expect(prePrEvidenceViolations(input({ body, testCommand: cmd }))).toEqual([]);
  });

  test("a link reference definition, a bare list marker or a bare quote marker renders as nothing", () => {
    expect(named({ body: withReview("## Pre-PR review\n\n[//]: # (paste the findings here)\n") })).toEqual([A2]);
    expect(named({ body: withReview("## Pre-PR review\n\n-\n\n>\n\n1.\n") })).toEqual([A2]);
    expect(named({ body: withReview("## Pre-PR review\n\n> Nothing to fix.\n") })).toEqual([]);
    expect(named({ body: withReview("## Pre-PR review\n\n1. A test title.\n") })).toEqual([]);
    expect(named({ body: withReview("## Pre-PR review\n\n[x] reviewed: nothing to fix\n") })).toEqual([]);
  });

  test("a review heading written as an HTML block heading is the section's heading (round 3)", () => {
    expect(named({ body: withReview("<h2>Pre-PR review</h2>\n\nNothing to fix.\n") })).toEqual([]);
    expect(named({ body: withReview("<h2>Pre-PR review</h2>\n") })).toEqual([A2]);
    expect(named({ body: withReview("<h2>Other</h2>\n\nNothing to fix.\n") })).toEqual([A2]);
    expect(named({ body: withReview('<h2 align="left">Pre-PR <b>review</b></h2>\n\nNothing to fix.\n') })).toEqual([]);
  });

  test("findings in a fenced block are content; a fence with nothing inside is not", () => {
    expect(named({ body: withReview(`## Pre-PR review\n\n${FENCE}\nfinding 1: a test title\n${FENCE}\n`) })).toEqual([]);
    expect(named({ body: withReview(`## Pre-PR review\n\n${FENCE}\n\n${FENCE}\n`) })).toEqual([A2]);
  });

  test("the words in a sentence, in bold, or after other words in a heading are not the section", () => {
    expect(named({ body: withReview("A pre-PR review found nothing.\n") })).toEqual([A2]);
    expect(named({ body: withReview("**Pre-PR review**\n\nNothing to fix.\n") })).toEqual([A2]);
    expect(named({ body: withReview("## No pre-PR review was run\n\nThe CI review is the review.\n") })).toEqual([A2]);
  });

  test("a heading inside a fenced block is quoted text, not a section", () => {
    expect(named({ body: withReview(`${FENCE}markdown\n## Pre-PR review\nNothing to fix.\n${FENCE}\n`) })).toEqual([A2]);
  });

  test("a test command that could not be read leaves the review still read", () => {
    expect(named({ testCommand: null })).toEqual([]);
    expect(named({ body: withReview(""), testCommand: null })).toEqual([A2]);
    expect(named({ body: "Fixes #9\n", testCommand: null })).toEqual([A2]);
  });
});

describe("who owes no evidence", () => {
  const BARE = "Fixes #9\n";

  test("a session record and the update bot's bump owe nothing, as they owe no closing reference", () => {
    expect(prePrEvidenceViolations(input({ body: BARE, changedPaths: ["project-state.json", "PROJECT-STATE.md"] }))).toEqual([]);
    expect(prePrEvidenceViolations(input({ body: BARE, changedPaths: ["package.json", "bun.lock"], author: RENOVATE }))).toEqual([]);
  });

  test("the same files from a person, or with one code file more, owe both artefacts", () => {
    expect(named({ body: BARE, changedPaths: ["package.json", "bun.lock"] })).toEqual([A1, A2]);
    expect(named({ body: BARE, changedPaths: ["project-state.json", "lib/x.ts"] })).toEqual([A1, A2]);
  });

  test("a pull request whose files are all under docs/adr/ owes nothing; one more file and it owes both", () => {
    const adr = "docs/adr/ADR-901-a-fixture.md";
    expect(prePrEvidenceViolations(input({ body: BARE, changedPaths: [adr, "docs/adr/notes/x.md"] }))).toEqual([]);
    expect(named({ body: BARE, changedPaths: [adr, "lib/x.ts"] })).toEqual([A1, A2]);
    expect(named({ body: BARE, changedPaths: ["docs/adrs.md"] })).toEqual([A1, A2]);
  });

  test("a docs/adr/ list GitHub cut short, or whose total was never sent, grants no exemption", () => {
    const adr = "docs/adr/ADR-901-a-fixture.md";
    expect(named({ body: BARE, changedPaths: [adr], filesTotal: 101 })).toEqual([A1, A2]);
    expect(named({ body: BARE, changedPaths: [adr], filesTotal: null })).toEqual([A1, A2]);
    expect(prePrEvidenceViolations(input({ body: BARE, changedPaths: [adr], filesTotal: 1 }))).toEqual([]);
  });

  test("no changed files is not an exemption", () => {
    expect(named({ body: BARE, changedPaths: [] })).toEqual([A1, A2]);
  });
});

describe("ADR-053: which violations refuse", () => {
  const BARE = "Fixes #9\n";
  const adr = "docs/adr/ADR-901-a-fixture.md";
  const refusals = (over: Partial<PrePrEvidenceInput> = {}) => prePrEvidenceRefusals(input(over));

  test("a missing review section refuses, and only it: the missing test output stays an annotation", () => {
    const r = refusals({ body: BARE });
    expect(r).toHaveLength(1);
    expect(r[0]).toContain(A2);
    expect(r[0]!.startsWith(PRE_PR_EVIDENCE_PREFIX)).toBe(true);
    expect(refusals({ body: `Fixes #9\n${REVIEWED}` })).toEqual([]);
    expect(named({ body: `Fixes #9\n${REVIEWED}` })).toEqual([A1]);
    expect(refusals({ body: SHOWN })).toEqual([]);
  });

  test("a refusal is one of the violations, so the annotation count and the refusal agree", () => {
    const all = prePrEvidenceViolations(input({ body: BARE }));
    for (const r of refusals({ body: BARE })) expect(all).toContain(r);
  });

  test("whoever owes no evidence is not refused", () => {
    expect(refusals({ body: BARE, changedPaths: ["project-state.json"] })).toEqual([]);
    expect(refusals({ body: BARE, changedPaths: ["package.json"], author: RENOVATE })).toEqual([]);
    expect(refusals({ body: BARE, changedPaths: [adr], filesTotal: 1 })).toEqual([]);
  });

  test("a docs/adr/-only list that is cut short, or has no total, or is empty, is annotated and never refused", () => {
    for (const over of [{ filesTotal: 101 }, { filesTotal: null }] as const) {
      expect(refusals({ body: BARE, changedPaths: [adr], ...over }), JSON.stringify(over)).toEqual([]);
      expect(named({ body: BARE, changedPaths: [adr], ...over }), JSON.stringify(over)).toEqual([A1, A2]);
    }
    expect(refusals({ body: BARE, changedPaths: [], filesTotal: null })).toEqual([]);
    expect(named({ body: BARE, changedPaths: [], filesTotal: null })).toEqual([A1, A2]);
    // A list read in full that is empty is a reading, and no exemption.
    expect(refusals({ body: BARE, changedPaths: [], filesTotal: 0 })).toHaveLength(1);
  });

  test("a cut-short list with one path outside docs/adr/ is refused: that path settles that it owes the review", () => {
    expect(refusals({ body: BARE, changedPaths: [adr, "lib/x.ts"], filesTotal: 101 })).toHaveLength(1);
    expect(refusals({ body: BARE, changedPaths: ["lib/x.ts"], filesTotal: null })).toHaveLength(1);
  });

  test("the switch is read at one site, and with it off the same body passes", () => {
    expect(PRE_PR_REVIEW_REFUSES).toBe(true);
    const src = readFileSync(join(import.meta.dir, "..", "lib", "pre-pr-evidence.ts"), "utf-8");
    const decl = "export const PRE_PR_REVIEW_REFUSES = true;";
    expect(src.split(decl).length - 1).toBe(1);
    // The mutant has no relative import left to die on resolution.
    const dir = mkdtempSync(join(tmpdir(), "rungate-pre-pr-switch-"));
    try {
      const relative = /from "\.\/closing-reference-audit"/;
      expect(relative.test(src)).toBe(true);
      const mutant = src
        .replace(decl, "export const PRE_PR_REVIEW_REFUSES = false;")
        .replace(relative, `from ${JSON.stringify(join(import.meta.dir, "..", "lib", "closing-reference-audit.ts"))}`);
      expect(/from "\.\.?\//.test(mutant)).toBe(false);
      const file = join(dir, "pre-pr-evidence-mutant.ts");
      writeFileSync(file, mutant);
      const probe = `import { prePrEvidenceRefusals, prePrEvidenceViolations } from ${JSON.stringify(file)};
const pr = { body: "Fixes #9\\n", changedPaths: ["lib/x.ts"], author: { login: "a-person", __typename: "User" }, testCommand: "bun test", filesTotal: 1 };
console.log(JSON.stringify({ refusals: prePrEvidenceRefusals(pr).length, violations: prePrEvidenceViolations(pr).length }));`;
      const probeFile = join(dir, "probe.ts");
      writeFileSync(probeFile, probe);
      const r = spawnSync(process.execPath, [probeFile], { encoding: "utf-8" });
      expect(r.status, r.stderr).toBe(0);
      // Off: the same body is annotated twice (A1 and A2) and refused never.
      expect(JSON.parse(r.stdout)).toEqual({ refusals: 0, violations: 2 });
      expect(refusals({ body: BARE })).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#4940: a pull request closing a `Source: goal` card carries a `Predicted:` line", () => {
  const G = GOAL_PREDICTED_RULE_NAME;
  const PREDICTED = "Predicted: rounds at 3 or later move from about 23 a week to about 10, read over the 7 days after merge.";
  // The body of PR #4932 (closes #4930) as merged: every section, and no `Predicted:` line.
  const PR_4932 = [
    "Fixes #4930",
    "",
    "Serves no criterion: it is lane goal 2's review-rounds reading (rounds per merged PR, follow-up share).",
    "",
    "## What changed",
    "",
    "- `lib/scaffold/ai-review-step.ts`: new `AI_REVIEW_COMPLETE_THE_CLASS_SECTION`, printed right after `AI_REVIEW_ROOT_CAUSE_SECTION`.",
    "",
    "## Proof",
    "",
    `${FENCE}`,
    "$ bun test",
    " 9476 pass",
    `${FENCE}`,
    REVIEWED,
    "## Follow-ups",
    "",
    "- None.",
    "",
  ].join("\n");
  // The card #4930 as filed: a `Source: goal` line, and the line to copy.
  const CARD_4930 = `Source: goal (lane goal 2, PRs merge in 1 or 2 review rounds)\n\nClaim 3: a bad ship is stopped.\n\n${PREDICTED}\n`;
  const CARD_4903 = "Source: goal (lane goal 2)\n\nClaim 3: a bad ship is stopped.\n";
  const MILESTONE = "Source: milestone (Engine Phase 12)\n\nPredicted: not read from a non-goal card is irrelevant.\n";
  const goalRefusals = (over: Partial<PrePrEvidenceInput>) => prePrEvidenceRefusals(input(over)).filter(r => r.includes(G));

  test("PR #4932's real body, closing #4930's card, is refused, and the refusal says to copy the card's line", () => {
    const r = goalRefusals({ body: PR_4932, closedIssues: [{ number: 4930, body: CARD_4930 }] });
    expect(r).toHaveLength(1);
    expect(r[0]!.startsWith(`${PRE_PR_EVIDENCE_PREFIX} ${G} not shown:`)).toBe(true);
    expect(r[0]).toContain("#4930");
    expect(r[0]).toContain("Copy the card's `Predicted:` line");
    expect(prePrEvidenceViolations(input({ body: PR_4932, closedIssues: [{ number: 4930, body: CARD_4930 }] }))).toContain(r[0]!);
  });

  test("the same body with the card's line copied in passes, as a paragraph, a list item, in bold or after a CRLF edit", () => {
    const closedIssues = [{ number: 4930, body: CARD_4930 }];
    for (const line of [PREDICTED, `- ${PREDICTED}`, `**Predicted:** rounds move from 23 to 10`, `Serves no criterion: x\n${PREDICTED}`]) {
      const body = PR_4932.replace("## What changed", `${line}\n\n## What changed`);
      expect(goalRefusals({ body, closedIssues }), line).toEqual([]);
      expect(goalRefusals({ body: body.replace(/\n/g, "\r\n"), closedIssues }), line).toEqual([]);
    }
  });

  test("a goal card whose Source line is bold, a list item or quoted is read as a goal card", () => {
    for (const source of ["**Source:** goal (lane goal 2)", "**Source: goal**", "- Source: goal", "* **Source:** goal", "> Source: goal", "__Source:__ goal"]) {
      const closedIssues = [{ number: 4930, body: `${source}\n\nClaim 3: x.\n` }];
      expect(goalRefusals({ body: PR_4932, closedIssues }), source).toHaveLength(1);
    }
  });

  test("a card with no prediction (#4903's) is refused too, and the refusal says to write one", () => {
    const r = goalRefusals({ body: PR_4932, closedIssues: [{ number: 4903, body: CARD_4903 }] });
    expect(r).toHaveLength(1);
    expect(r[0]).toContain("write one");
  });

  test("a `Predicted:` that is not a line of what a reader sees does not count: in a comment, a fence, or mid-sentence", () => {
    const closedIssues = [{ number: 4930, body: CARD_4930 }];
    const hidden = ["Predicted:", "**Predicted:**", `<!-- ${PREDICTED} -->`, `${FENCE}\n${PREDICTED}\n${FENCE}`, `I wrote Predicted: it later.`, `## Predicted: heading text`];
    for (const h of hidden) {
      const body = PR_4932.replace("## What changed", `${h}\n\n## What changed`);
      expect(goalRefusals({ body, closedIssues }), h).toHaveLength(1);
    }
  });

  test("a PR closing no goal card reads as it does today: milestone, friction or no issue, with or without the line", () => {
    for (const closedIssues of [
      [{ number: 9, body: MILESTONE }],
      [{ number: 9, body: "Source: worker friction (nuc-w1)\n" }],
      [{ number: 9, body: "Source: goals are not a source\n" }],
      [{ number: 9, body: "A body that mentions Source: goal mid-line only.\n" }],
      [],
      undefined,
    ]) {
      expect(goalRefusals({ body: PR_4932, closedIssues }), JSON.stringify(closedIssues)).toEqual([]);
    }
    expect(prePrEvidenceRefusals(input({ body: SHOWN, closedIssues: [{ number: 9, body: MILESTONE }] }))).toEqual([]);
  });

  test("one goal card among several closed issues is enough, and a CRLF card is read", () => {
    const closedIssues = [{ number: 9, body: MILESTONE }, { number: 4930, body: CARD_4930.replace(/\n/g, "\r\n") }];
    expect(goalRefusals({ body: PR_4932, closedIssues })).toHaveLength(1);
  });

  test("whoever owes no evidence is not refused here either, and an unread docs/adr/ list is annotated only", () => {
    const closedIssues = [{ number: 4930, body: CARD_4930 }];
    expect(goalRefusals({ body: PR_4932, closedIssues, changedPaths: ["project-state.json"] })).toEqual([]);
    expect(goalRefusals({ body: PR_4932, closedIssues, changedPaths: ["package.json"], author: RENOVATE })).toEqual([]);
    const adr = ["docs/adr/ADR-901-a-fixture.md"];
    expect(goalRefusals({ body: PR_4932, closedIssues, changedPaths: adr, filesTotal: 101 })).toEqual([]);
  });

  test("an issue body that could not be read refuses with that reason, never passes", () => {
    const r = goalRefusals({ body: PR_4932, closedIssues: [{ number: 4930, body: null }] });
    expect(r).toHaveLength(1);
    expect(r[0]).toContain("#4930 could not be read");
    expect(r[0]).toContain("UNMEASURED");
    // Even with the line shown: an unread body is not a card that owes nothing.
    const withLine = PR_4932.replace("## What changed", `${PREDICTED}\n\n## What changed`);
    expect(goalRefusals({ body: withLine, closedIssues: [{ number: 4930, body: null }] })).toHaveLength(1);
  });

  test("the rule is a name no criterion reads: the recorder's list holds the CRC ids and not it", () => {
    expect(PRE_PR_RULE_CRITERIA).toEqual([A1, A2]);
  });

  test("dropped from RULES, the same body passes: the rule is listed once and the refusal comes from it (mutant)", () => {
    const src = readFileSync(join(import.meta.dir, "..", "lib", "pre-pr-evidence.ts"), "utf-8");
    const entry = "\n  GOAL_PREDICTED_RULE,\n];";
    expect(src.split(entry).length - 1).toBe(1);
    const dir = mkdtempSync(join(tmpdir(), "rungate-pre-pr-goal-"));
    try {
      const relative = /from "\.\/closing-reference-audit"/;
      expect(relative.test(src)).toBe(true);
      const abs = `from ${JSON.stringify(join(import.meta.dir, "..", "lib", "closing-reference-audit.ts"))}`;
      const run = (name: string, source: string) => {
        const file = join(dir, `${name}.ts`);
        writeFileSync(file, source.replace(relative, abs));
        const probeFile = join(dir, `${name}-probe.ts`);
        writeFileSync(
          probeFile,
          `import { prePrEvidenceRefusals } from ${JSON.stringify(file)};
const pr = { body: ${JSON.stringify(PR_4932)}, changedPaths: ["lib/x.ts"], author: { login: "a-person", __typename: "User" }, testCommand: "bun test", filesTotal: 1,
  closedIssues: [{ number: 4930, body: ${JSON.stringify(CARD_4930)} }] };
console.log(JSON.stringify(prePrEvidenceRefusals(pr).length));`,
        );
        const r = spawnSync(process.execPath, [probeFile], { encoding: "utf-8" });
        expect(r.status, r.stderr).toBe(0);
        return JSON.parse(r.stdout) as number;
      };
      expect(run("real", src)).toBe(1);
      const mutant = src.replace(entry, "\n];");
      expect(/from "\.\.?\//.test(mutant.replace(relative, abs))).toBe(false);
      expect(run("mutant", mutant)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#5031: a consumer's base config turns CRC-A2's refusal into an annotation", () => {
  const BARE = "Fixes #9\n";
  const GOAL_CARD = "Source: goal (lane goal 2)\n\nClaim 3: a bad ship is stopped.\n";
  const off = () => false;
  const on = () => true;

  test("prePrReviewOff reads only the exact string \"off\" under closingReferences.prePrReview", () => {
    expect(PRE_PR_REVIEW_SETTING).toBe("closingReferences.prePrReview");
    expect(prePrReviewOff({ closingReferences: { prePrReview: "off" } })).toBe(true);
    for (const config of [
      null,
      undefined,
      "off",
      {},
      { closingReferences: null },
      { closingReferences: {} },
      { closingReferences: { prePrReview: "OFF" } },
      { closingReferences: { prePrReview: false } },
      { closingReferences: { prePrReview: "on" } },
      { prePrReview: "off" },
    ]) {
      expect(prePrReviewOff(config), JSON.stringify(config)).toBe(false);
    }
  });

  test("with the setting off, a body with no review section is annotated, not refused, and the annotation names the setting", () => {
    const refused = prePrEvidenceRefusals(input({ body: BARE, prePrReviewRefuses: off }));
    expect(refused).toEqual([]);
    const crca2 = prePrEvidenceViolations(input({ body: BARE, prePrReviewRefuses: off })).filter(v => v.includes(A2));
    expect(crca2).toHaveLength(1);
    expect(crca2[0]).toContain(PRE_PR_REVIEW_SETTING);
    expect(crca2[0]).toContain("annotation, not a refusal");
  });

  test("with the key absent or left out, or the setting reading on, it refuses as it always did, with no setting named", () => {
    for (const over of [{}, { prePrReviewRefuses: on }] as const) {
      const r = prePrEvidenceRefusals(input({ body: BARE, ...over }));
      expect(r, JSON.stringify(Object.keys(over))).toHaveLength(1);
      expect(r[0]).toContain(A2);
      expect(r[0]).not.toContain(PRE_PR_REVIEW_SETTING);
    }
  });

  test("the setting is asked only when the body is missing its review: a reviewed body never reads it", () => {
    let asked = 0;
    const counting = () => (asked++, true);
    prePrEvidenceRefusals(input({ body: `Fixes #9\n${REVIEWED}`, prePrReviewRefuses: counting }));
    expect(asked).toBe(0);
    prePrEvidenceRefusals(input({ body: BARE, prePrReviewRefuses: counting }));
    expect(asked).toBeGreaterThan(0);
  });

  test("GOAL-PREDICTED still refuses with the setting off, only CRC-A2 moves", () => {
    const r = prePrEvidenceRefusals(
      input({ body: `Fixes #9\n${REVIEWED}`, prePrReviewRefuses: off, closedIssues: [{ number: 9, body: GOAL_CARD }] }),
    );
    expect(r).toHaveLength(1);
    expect(r[0]).toContain(GOAL_PREDICTED_RULE_NAME);
    // A body missing both: the review is annotated, the missing prediction refuses.
    const both = prePrEvidenceRefusals(input({ body: BARE, prePrReviewRefuses: off, closedIssues: [{ number: 9, body: GOAL_CARD }] }));
    expect(both).toHaveLength(1);
    expect(both[0]).toContain(GOAL_PREDICTED_RULE_NAME);
  });

  test("the missing-test-output annotation is untouched by the setting: it stays an annotation either way, with no setting named", () => {
    for (const prePrReviewRefuses of [off, on]) {
      const a1 = prePrEvidenceViolations(input({ body: `Fixes #9\n${REVIEWED}`, prePrReviewRefuses })).filter(v => v.includes(A1));
      expect(a1).toHaveLength(1);
      expect(a1[0]).not.toContain(PRE_PR_REVIEW_SETTING);
    }
  });
});
