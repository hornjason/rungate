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
import { PRE_PR_EVIDENCE_PREFIX, type PrePrEvidenceInput, prePrEvidenceViolations } from "../lib/pre-pr-evidence";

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

  // #3555: AGENTS.md tells an agent to run `dev.agentTestCmd` (`bun scripts/agent-test.ts`), whose output
  // never names `bun test`. 20 of the 69 pull requests merged 2026-12-12..14 that read "missing" pasted
  // exactly that block, so the reading counted the command the repo asked for as not shown.
  describe("the command the project tells an agent to run counts as the test command", () => {
    const AGENT = "bun scripts/agent-test.ts";
    const agentBlock = fenced(AGENT, "agent-test: 46 suites, 1785 pass, 0 fail");

    test("a block holding the agent test command and its output is the artefact", () => {
      expect(named({ body: `${agentBlock}${REVIEWED}`, agentTestCommand: AGENT })).toEqual([]);
    });

    test("with no agent test command declared, that block is not the artefact", () => {
      expect(named({ body: `${agentBlock}${REVIEWED}` })).toEqual([A1]);
      expect(named({ body: `${agentBlock}${REVIEWED}`, agentTestCommand: null })).toEqual([A1]);
    });

    test("the command alone, with no output, is still not the artefact", () => {
      expect(named({ body: `${fenced(AGENT, "")}${REVIEWED}`, agentTestCommand: AGENT })).toEqual([A1]);
    });

    test("another command is not the artefact because an agent command is declared", () => {
      expect(named({ body: `${fenced("npm run lint", "ok")}${REVIEWED}`, agentTestCommand: AGENT })).toEqual([A1]);
    });

    test("the full-suite command still counts when an agent command is declared", () => {
      expect(named({ agentTestCommand: AGENT })).toEqual([]);
    });

    test("the warning names both commands, so an author can tell what to paste", () => {
      const v = prePrEvidenceViolations(input({ body: `Fixes #9\n${REVIEWED}`, agentTestCommand: AGENT }));
      expect(v[0]).toContain("`bun test`");
      expect(v[0]).toContain(`\`${AGENT}\``);
    });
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
