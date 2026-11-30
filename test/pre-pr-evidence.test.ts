/**
 * What `prePrEvidenceViolations` reads a pull request body for (#3193,
 * ADR-033 decisions 1 to 3).
 *
 * The artefact read here is the one the first Layer 1 criterion of
 * `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` asks for: a fenced block holding the
 * project's test command and at least one more non-empty line, its output.
 * Nothing here claims that criterion. ADR-033 decision 5 says the tick comes
 * from an observed run, so the ids below sit in string constants and in prose,
 * never in a title or a label.
 *
 * Each case holds the exemption inputs fixed (a person's pull request changing
 * one code file) and varies the body, or holds the body fixed and varies who
 * owes nothing, so a change that simply warned more, or less, cannot turn a
 * case green for the wrong reason.
 */

import { describe, expect, test } from "bun:test";
import { PRE_PR_EVIDENCE_PREFIX, type PrePrEvidenceInput, prePrEvidenceViolations } from "../lib/pre-pr-evidence";

const A1 = "CRC-A1";
const HUMAN = { login: "a-person", __typename: "User" };
const RENOVATE = { login: "renovate", __typename: "Bot" };
const FENCE = "```";

/** A body whose only fenced block is `lines`. */
const fenced = (...lines: string[]) => `Fixes #9\n\n## Suites\n\n${FENCE}\n${lines.join("\n")}\n${FENCE}\n`;

/** The one block this repository's own pull requests carry: the command, then what it printed. */
const SHOWN = fenced("$ bun test test/pre-pr-evidence.test.ts", " 12 pass", " 0 fail");

const input = (over: Partial<PrePrEvidenceInput> = {}): PrePrEvidenceInput => ({
  body: SHOWN,
  changedPaths: ["lib/x.ts"],
  author: HUMAN,
  testCommand: "bun test",
  ...over,
});

describe("the test command and its output, in one fenced block", () => {
  test("a block holding the command and what it printed owes nothing", () => {
    expect(prePrEvidenceViolations(input())).toEqual([]);
  });

  test("the prefix is the literal the annotations will be counted by", () => {
    expect(PRE_PR_EVIDENCE_PREFIX).toBe("PRE-PR EVIDENCE:");
  });

  test("a body with no fenced block is named as missing the test output, under the fixed prefix", () => {
    const v = prePrEvidenceViolations(input({ body: "Fixes #9\n\nAll tests pass.\n" }));
    expect(v).toHaveLength(1);
    expect(v[0]!.startsWith(PRE_PR_EVIDENCE_PREFIX)).toBe(true);
    expect(v[0]).toContain(A1);
    expect(v[0]).toContain("`bun test`");
  });

  test("the command written in prose and its output in a block is not the artefact", () => {
    const body = "Fixes #9\n\nRan `bun test test/x.test.ts`:\n\n```\n 12 pass\n 0 fail\n```\n";
    expect(prePrEvidenceViolations(input({ body }))).toHaveLength(1);
  });

  test("a block holding only the command, with no output, is not the artefact", () => {
    expect(prePrEvidenceViolations(input({ body: fenced("bun test test/x.test.ts", "", "   ") }))).toHaveLength(1);
  });

  test("output under another command is not the project's: the command decides", () => {
    const npm = fenced("$ npm test", "12 passing");
    expect(prePrEvidenceViolations(input({ body: npm }))).toHaveLength(1);
    expect(prePrEvidenceViolations(input({ body: npm, testCommand: "npm test" }))).toEqual([]);
    expect(prePrEvidenceViolations(input({ testCommand: "npm test" }))).toHaveLength(1);
  });

  test("the command in one block and output that does not name it in another is not one block that shows both", () => {
    // Bun's own first output line, `bun test v1.3.14`, names the command, so a
    // block of bun's raw output does count: it holds the command and more.
    const body = `Fixes #9\n\n${FENCE}\nbun test test/x.test.ts\n${FENCE}\n\n${FENCE}\n12 pass\n${FENCE}\n`;
    expect(prePrEvidenceViolations(input({ body }))).toHaveLength(1);
  });

  test("a tilde fence with an info string counts: the fence is the shared reader's", () => {
    expect(prePrEvidenceViolations(input({ body: "~~~console\n$ bun test\n3 pass\n~~~\n" }))).toEqual([]);
  });
});

describe("who owes no evidence", () => {
  const BARE = "Fixes #9\n";

  test("a session record and the update bot's bump owe nothing, as they owe no closing reference", () => {
    expect(prePrEvidenceViolations(input({ body: BARE, changedPaths: ["project-state.json", "PROJECT-STATE.md"] }))).toEqual([]);
    expect(prePrEvidenceViolations(input({ body: BARE, changedPaths: ["package.json", "bun.lock"], author: RENOVATE }))).toEqual([]);
  });

  test("the same files from a person, or with one code file more, owe the evidence", () => {
    expect(prePrEvidenceViolations(input({ body: BARE, changedPaths: ["package.json", "bun.lock"] }))).toHaveLength(1);
    expect(
      prePrEvidenceViolations(input({ body: BARE, changedPaths: ["project-state.json", "lib/x.ts"] })),
    ).toHaveLength(1);
  });

  test("a pull request whose files are all under docs/adr/ owes nothing; one more file and it owes the evidence", () => {
    const adr = "docs/adr/ADR-901-a-fixture.md";
    expect(prePrEvidenceViolations(input({ body: BARE, changedPaths: [adr, "docs/adr/notes/x.md"] }))).toEqual([]);
    expect(prePrEvidenceViolations(input({ body: BARE, changedPaths: [adr, "lib/x.ts"] }))).toHaveLength(1);
    expect(prePrEvidenceViolations(input({ body: BARE, changedPaths: ["docs/adrs.md"] }))).toHaveLength(1);
  });

  test("no changed files is not an exemption", () => {
    expect(prePrEvidenceViolations(input({ body: BARE, changedPaths: [] }))).toHaveLength(1);
  });
});
