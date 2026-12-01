/**
 * Covers CRC-M16 (CODE-REVIEW-CONVERGENCE-SPEC.md), #1816.
 *
 * `AGENTS.md` rule 5 says: at the third review round, stop repairing and
 * re-scope. A push that narrows and a push that repairs are the same git
 * operation, so no counter can tell them apart from the commits. What rule 5
 * asks the author to do that a repair does not is SAY something — what a
 * further round would fix that the third did not. `repairedPastStepBack`
 * reads the round counter the reviewer's at-cap arm reads, and past the cap
 * looks for that statement as a `Re-scoped:` line in the pull request body.
 *
 * What separates pass from fail: the same round reads REPAIRED or RESCOPED
 * depending only on the body (SB-4). A mutant whose `rescopeDeclaration`
 * always answers null reds SB-3 and SB-4; one that answers any `Re-scoped:`
 * prefix reds SB-6 and SB-7; one that never answers NOT_REACHED reds SB-1;
 * one that drops the unreadable-cap guard reds SB-10; one that reads an
 * unreadable body as empty reds SB-9; one that reads hidden text reds SB-17.
 */
import { describe, expect, test } from "bun:test";

import {
  AI_REVIEW_LEDGER_COMMENT_MARKER,
  AI_REVIEW_LEDGER_READ,
  AI_REVIEW_ROUND_AT_CAP,
  AI_REVIEW_ROUND_CAP,
  RESCOPE_DECLARATION_PREFIX,
  STEP_BACK_NOT_REACHED,
  STEP_BACK_REPAIRED,
  STEP_BACK_RESCOPED,
  STEP_BACK_UNMEASURED,
  lastLedgerRound,
  repairedPastStepBack,
  rescopeDeclaration,
  roundOutcome,
  type LedgerReading,
} from "../lib/ai-review-rounds";
import { STEP_BACK_NO_LEDGER, readPull, renderReading, type PullNode } from "../scripts/step-back-reading";

const PAST = AI_REVIEW_ROUND_CAP + 1;
const DECLARED = `Fixes #1\n\n${RESCOPE_DECLARATION_PREFIX} round four would chase a second defect class; filed as #2.\n`;
const UNDECLARED = "Fixes #1\n\nFixed the round-three finding.\n";

describe("#1816 / CRC-M16: repaired past the round-three step-back, or re-scoped", () => {
  test("SB-1: rounds within the cap have not reached the step-back, whatever the body says", () => {
    for (let round = 1; round <= AI_REVIEW_ROUND_CAP; round++) {
      for (const body of [UNDECLARED, DECLARED]) {
        const r = repairedPastStepBack(round, body);
        expect(r.state).toBe(STEP_BACK_NOT_REACHED);
        expect(r.round).toBe(round);
        expect(r.reason).toBeNull();
      }
    }
  });

  test("SB-2: a round past the cap with no Re-scoped: line is reported as a repair, naming the round and the cap", () => {
    const r = repairedPastStepBack(PAST, UNDECLARED);
    expect(r.state).toBe(STEP_BACK_REPAIRED);
    expect(r.round).toBe(PAST);
    expect(r.declaration).toBeNull();
    expect(r.reason).toContain(`round ${PAST}`);
    expect(r.reason).toContain(`round ${AI_REVIEW_ROUND_CAP}`);
    expect(r.reason).toContain(RESCOPE_DECLARATION_PREFIX);
  });

  test("SB-3: a round past the cap whose body carries a Re-scoped: line reads as a re-scope, with the statement", () => {
    const r = repairedPastStepBack(PAST + 3, DECLARED);
    expect(r.state).toBe(STEP_BACK_RESCOPED);
    expect(r.round).toBe(PAST + 3);
    expect(r.declaration).toBe("round four would chase a second defect class; filed as #2.");
    expect(r.reason).toBeNull();
  });

  test("SB-4: the same round is distinguishable by the body alone", () => {
    const repaired = repairedPastStepBack(PAST, UNDECLARED);
    const rescoped = repairedPastStepBack(PAST, DECLARED);
    expect(repaired.round).toBe(rescoped.round);
    expect(repaired.state).not.toBe(rescoped.state);
    expect([repaired.state, rescoped.state]).toEqual([STEP_BACK_REPAIRED, STEP_BACK_RESCOPED]);
  });

  test("SB-5: the threshold is the reviewer's own at-cap decision, not a second constant", () => {
    for (let round = 1; round <= AI_REVIEW_ROUND_CAP + 5; round++) {
      for (const cap of [1, 2, AI_REVIEW_ROUND_CAP, 5]) {
        const past = repairedPastStepBack(round, UNDECLARED, cap).state === STEP_BACK_REPAIRED;
        expect(past).toBe(roundOutcome(round, cap).decision === AI_REVIEW_ROUND_AT_CAP);
      }
    }
  });

  test("SB-6: a Re-scoped: line with nothing after it states nothing, and is not a declaration", () => {
    for (const body of [`${RESCOPE_DECLARATION_PREFIX}`, `${RESCOPE_DECLARATION_PREFIX}   \n`, `x\n  ${RESCOPE_DECLARATION_PREFIX}\t\ny`]) {
      expect(rescopeDeclaration(body)).toBeNull();
      expect(repairedPastStepBack(PAST, body).state).toBe(STEP_BACK_REPAIRED);
    }
  });

  test("SB-7: the prefix counts only where it opens a line, outside a code fence", () => {
    const quoted = [
      `The convention is a line starting \`${RESCOPE_DECLARATION_PREFIX} what changes\`.`,
      `> ${RESCOPE_DECLARATION_PREFIX} quoted from someone else`,
      "```text",
      `${RESCOPE_DECLARATION_PREFIX} an example inside a fence`,
      "```",
      "~~~~",
      `${RESCOPE_DECLARATION_PREFIX} inside a tilde fence`,
      "~~~",
      `${RESCOPE_DECLARATION_PREFIX} still inside: a shorter closer does not close a longer opener`,
      "~~~~",
    ].join("\n");
    expect(rescopeDeclaration(quoted)).toBeNull();
    expect(repairedPastStepBack(PAST, quoted).state).toBe(STEP_BACK_REPAIRED);

    // CONTROL: the same body with one real declaration after the fences.
    const real = `${quoted}\n  ${RESCOPE_DECLARATION_PREFIX} after the fence closes\r\n`;
    expect(rescopeDeclaration(real)).toBe("after the fence closes");
    expect(repairedPastStepBack(PAST, real).state).toBe(STEP_BACK_RESCOPED);
  });

  test("SB-17: text the rendered body does not show is not a declaration — an HTML comment or an indented code block", () => {
    const hidden = [
      `<!-- ${RESCOPE_DECLARATION_PREFIX} a template hint on one line -->`,
      "<!--",
      `${RESCOPE_DECLARATION_PREFIX} a template hint across lines`,
      "-->",
      "Example:",
      "",
      `    ${RESCOPE_DECLARATION_PREFIX} an indented code block`,
      `\t${RESCOPE_DECLARATION_PREFIX} a tab-indented code block`,
      "    ```",
      `${RESCOPE_DECLARATION_PREFIX} an indented fence opens nothing, but this line is not indented`,
    ].join("\n");
    // The last line IS shown — four-space "```" is code, not a fence — so it declares.
    expect(rescopeDeclaration(hidden)).toBe("an indented fence opens nothing, but this line is not indented");
    expect(rescopeDeclaration(hidden.split("\n").slice(0, -1).join("\n"))).toBeNull();

    // An unclosed comment hides everything after it, as GitHub renders it.
    expect(rescopeDeclaration(`<!-- never closed\n${RESCOPE_DECLARATION_PREFIX} hidden`)).toBeNull();

    // CONTROLS: three spaces is the author's line, and text after a closed comment is shown.
    expect(rescopeDeclaration(`   ${RESCOPE_DECLARATION_PREFIX} three spaces`)).toBe("three spaces");
    expect(rescopeDeclaration(`<!-- hint -->\n${RESCOPE_DECLARATION_PREFIX} shown`)).toBe("shown");
    expect(repairedPastStepBack(PAST, `<!--\n${RESCOPE_DECLARATION_PREFIX} hint\n-->`).state).toBe(STEP_BACK_REPAIRED);
  });

  test("SB-18: an indented line that continues a paragraph or a list item is shown, so it declares", () => {
    // Every case here was rendered with GitHub's own renderer (POST /markdown,
    // mode gfm) on 2026-11-30. An indented code block cannot interrupt a
    // paragraph, so each of these shows the indented line as text.
    for (const before of ["Fixed the round-three finding.", "- a list item", "Para <!-- inline --> text"]) {
      expect(rescopeDeclaration(`${before}\n    ${RESCOPE_DECLARATION_PREFIX} continues it`)).toBe("continues it");
    }
    expect(repairedPastStepBack(PAST, `Fixed it.\n\t${RESCOPE_DECLARATION_PREFIX} a tab continues it too`).state)
      .toBe(STEP_BACK_RESCOPED);
    // A continued paragraph is still a paragraph on the line after.
    expect(rescopeDeclaration(`Para.\n    more of it\n    ${RESCOPE_DECLARATION_PREFIX} still the paragraph`))
      .toBe("still the paragraph");

    // CONTROLS, from the same renderer: after a line that is not paragraph
    // text, or at the start of the body, the indented line is code.
    const notParagraph = [
      "",
      "## A heading",
      "Title\n---",
      "***",
      "- - -",
      "```\nx\n```",
      "Para.\n```\nx\n```",
      "Para.\n<!-- a comment on its own line -->",
      "Para.\n  ",
      "Para.\n\n    a line of indented code",
    ];
    for (const before of notParagraph) {
      expect(rescopeDeclaration(`${before}\n    ${RESCOPE_DECLARATION_PREFIX} code`)).toBeNull();
    }
    expect(rescopeDeclaration(`    ${RESCOPE_DECLARATION_PREFIX} code at the start of the body`)).toBeNull();

    // ai-review round 2 on #3219: an indented fence marker right after
    // list-item text opens a fence inside the item, so its content is code;
    // the same marker after a paragraph is an inline code span. Both hide.
    expect(rescopeDeclaration(`- Step one\n    \`\`\`\n    ${RESCOPE_DECLARATION_PREFIX} drop the tests\n    \`\`\``))
      .toBeNull();
    expect(rescopeDeclaration(`Para.\n    \`\`\`\n    ${RESCOPE_DECLARATION_PREFIX} inline code\n    \`\`\``)).toBeNull();
    // ...and the indented closer closes it, so a line after it is shown.
    expect(rescopeDeclaration(`- Step one\n    \`\`\`\n    x\n    \`\`\`\n${RESCOPE_DECLARATION_PREFIX} after the list fence`))
      .toBe("after the list fence");
    // CONTROL: inside a fence opened at the margin, an indented marker is content, not a close.
    expect(rescopeDeclaration(`\`\`\`\n    \`\`\`\n${RESCOPE_DECLARATION_PREFIX} still in the fence\n\`\`\``)).toBeNull();

    // A STATED LIMIT, held here so the docblock cannot drift from it: a line
    // reader cannot see list containers, so a line indented under a list item
    // AFTER a blank line reads as code, although GitHub shows it. It errs
    // toward REPAIRED, the direction that reports.
    expect(rescopeDeclaration(`- a list item\n\n    ${RESCOPE_DECLARATION_PREFIX} under it`)).toBeNull();
  });

  test("SB-8: an unreadable round is UNMEASURED, never a round inside the budget", () => {
    for (const raw of [null, undefined, "", "0", 0, "abc", "2.5", -1, {}]) {
      const r = repairedPastStepBack(raw, UNDECLARED);
      expect(r.state).toBe(STEP_BACK_UNMEASURED);
      expect(r.round).toBeNull();
      expect(r.reason).toBeTruthy();
    }
  });

  test("SB-9: past the cap, an unreadable body is UNMEASURED, not a repair nobody can see", () => {
    for (const body of [null, undefined, 42, {}]) {
      const r = repairedPastStepBack(PAST, body);
      expect(r.state).toBe(STEP_BACK_UNMEASURED);
      expect(r.round).toBe(PAST);
      expect(r.reason).toContain("body");
    }
    // Within the cap the body is never read, so it cannot make the reading unmeasured.
    expect(repairedPastStepBack(1, null).state).toBe(STEP_BACK_NOT_REACHED);
  });

  test("SB-10: an unreadable cap is UNMEASURED, not the reviewer's fail-closed AT_CAP read as a repair", () => {
    // `roundOutcome` reads an unreadable cap as AT_CAP — right for the
    // reviewer, wrong here: it would report every pull request as repaired.
    expect(roundOutcome(1, "three").decision).toBe(AI_REVIEW_ROUND_AT_CAP);
    for (const cap of ["three", 0, null, -3, 2.5]) {
      const r = repairedPastStepBack(1, UNDECLARED, cap);
      expect(r.state).toBe(STEP_BACK_UNMEASURED);
      expect(r.reason).toContain("cap");
    }
  });
});

const read = (rounds: (number | null)[]): LedgerReading => ({
  status: AI_REVIEW_LEDGER_READ,
  truncation: { status: "AI_REVIEW_TRUNCATION_STATED", dropped: 0 },
  rounds: rounds.map(round => ({
    round,
    sha: "a".repeat(40),
    mergeSha: "",
    turns: { status: "AI_REVIEW_TURNS_NOT_RECORDED" },
    verdict: { status: "AI_REVIEW_VERDICT_NOT_RECORDED" },
    measured: true,
    keyable: true,
    findings: [],
  })) as never,
});

describe("#1816: the round a pull request reached, read off its ledger", () => {
  test("SB-11: the last round is the highest recorded, in any order", () => {
    expect(lastLedgerRound(read([1, 2, 2, 3, 5, 4]))).toBe(5);
    expect(lastLedgerRound(read([1]))).toBe(1);
  });

  test("SB-12: a ledger with no rounds, a round it did not record, or no ledger at all has no last round", () => {
    expect(lastLedgerRound(read([]))).toBeNull();
    expect(lastLedgerRound(read([1, null, 3]))).toBeNull();
    expect(lastLedgerRound({ status: "AI_REVIEW_LEDGER_ABSENT" })).toBeNull();
    expect(lastLedgerRound({ status: "AI_REVIEW_LEDGER_UNREADABLE", reason: "x" })).toBeNull();
  });
});

/** A ledger comment body whose rounds are the given numbers. */
function ledgerBody(rounds: number[]): string {
  const payload = {
    identity: "file+text+summary@v1",
    truncated: 0,
    rounds: rounds.map(round => ({ round, sha: "b".repeat(40), findings: [] })),
  };
  return `${AI_REVIEW_LEDGER_COMMENT_MARKER}\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n`;
}

function node(body: unknown, comments: { login: string; body: string }[], totalCount = comments.length): PullNode {
  return {
    number: 7,
    state: "MERGED",
    body,
    comments: { totalCount, nodes: comments.map(c => ({ author: { login: c.login }, body: c.body })) },
  };
}

describe("#1816: scripts/step-back-reading.ts reads one pull request", () => {
  const bot = (rounds: number[]) => ({ login: "github-actions", body: ledgerBody(rounds) });

  test("SB-13: a ledger past the cap and no declaration is a repair; the same with one is a re-scope", () => {
    const rounds = [1, 2, 3, PAST, PAST + 1];
    expect(readPull(node(UNDECLARED, [bot(rounds)])).state).toBe(STEP_BACK_REPAIRED);
    expect(readPull(node(UNDECLARED, [bot(rounds)])).round).toBe(PAST + 1);
    expect(readPull(node(DECLARED, [bot(rounds)])).state).toBe(STEP_BACK_RESCOPED);
    expect(readPull(node(UNDECLARED, [bot([1, 2])])).state).toBe(STEP_BACK_NOT_REACHED);
  });

  test("SB-14: no ledger is its own bucket, and a human comment quoting the marker is not a ledger", () => {
    expect(readPull(node(UNDECLARED, [])).state).toBe(STEP_BACK_NO_LEDGER);
    const quoting = { login: "someone", body: ledgerBody([1, 2, 3, 4, 5]) };
    expect(readPull(node(UNDECLARED, [quoting])).state).toBe(STEP_BACK_NO_LEDGER);
  });

  test("SB-15: two ledgers, a truncated comment list with none, or an unreadable ledger is UNMEASURED", () => {
    const two = readPull(node(UNDECLARED, [bot([1]), bot([1, 2, 3, 4])]));
    expect(two.state).toBe(STEP_BACK_UNMEASURED);
    expect(two.detail).toContain("2 comments carry the ledger marker");

    const cut = readPull(node(UNDECLARED, [{ login: "someone", body: "hi" }], 250));
    expect(cut.state).toBe(STEP_BACK_UNMEASURED);
    expect(cut.detail).toContain("of 250 comments");

    // ai-review round 2 on #3219: one ledger in a cut list is not the only
    // ledger — a second may sit past the cut, which is #1412's UNMEASURED.
    const cutWithOne = readPull(node(UNDECLARED, [bot([1, 2])], 120));
    expect(cutWithOne.state).toBe(STEP_BACK_UNMEASURED);
    expect(cutWithOne.detail).toContain("of 120 comments");
    expect(readPull(node(UNDECLARED, [bot([1, 2])])).state).toBe(STEP_BACK_NOT_REACHED);

    const broken = readPull(node(UNDECLARED, [{ login: "github-actions", body: `${AI_REVIEW_LEDGER_COMMENT_MARKER}\nno fence` }]));
    expect(broken.state).toBe(STEP_BACK_UNMEASURED);
  });

  test("SB-16: an author's statement cannot put a control character on the reader's terminal", () => {
    const hostile = `Fixes #1\n${RESCOPE_DECLARATION_PREFIX} narrowed \u001b[2J\u001b]8;;http://x\u0007click\u009b31m\n`;
    const row = readPull(node(hostile, [bot([1, 2, 3, PAST])]));
    expect(row.state).toBe(STEP_BACK_RESCOPED);
    expect(row.detail).toContain("\u001b");
    const text = renderReading("o/r", [row]).join("\n");
    expect(text).toContain("narrowed");
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  });
});
