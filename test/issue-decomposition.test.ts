/**
 * Covers SC-2601, SC-2602, SC-2603, SC-2604, SC-2605, SC-2607, SC-2738 (SPEC-TO-BOARD-PIPELINE-SPEC.md).
 *
 * Step 4 of ADR-003: one criterion into the right number of issues.
 *
 * The interesting half is the refusals. A parser that silently drops a row it
 * cannot read produces a shorter list, and a shorter list is exactly what a
 * plan with less work in it produces — so every rejection below is paired with
 * a prediction about WHICH rows survive, not just how many
 * (`.claude/rules/checks-must-be-able-to-fail.md`, the seventh shape).
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import { importBindings, parseTsModule, type AstNode } from "../lib/ts-ast";
import type { BoardMembershipApi } from "../lib/board-membership";
import { LIVE_DECOMPOSE, REFUSAL_EXIT, main as planIssuesMain } from "../scripts/plan-issues";

/** A board that takes every card: these suites read the repo's own board.id, and must never reach the live one (#3485). */
const NO_BOARD: BoardMembershipApi = { nodeId: async () => "node", addItem: async () => "item" };
import type { DecomposeGitHub } from "../scripts/plan-issues";
import {
  ADR_STATUSES,
  MAX_FILES,
  MIN_OUTCOME,
  namesOnlySpecFiles,
  type AdrStatusName,
  type DecompositionRow,
  type LiveTracker,
  PLAN_BOT_LOGIN,
  PLANNED_ISSUE_FOOTER,
  adrPlacement,
  rewriteFilesSection,
  filesSectionItems,
  adrStatus,
  adrStatusRefusal,
  isAdrDocument,
  matchAdrStatus,
  type UnmeasuredAdrStatus,
  closedIssueCounts,
  SUCCESSOR_ISSUE_MARKER,
  trustedAuthored,
  decomposedBody,
  hasDecompositionTable,
  newlyAccepted,
  parseDecompositionPlan,
  planDecomposition,
  proposedWithPlan,
  hasPlanTable,
} from "../lib/issue-decomposition";
import { readSuiteRun } from "../lib/suite-run-reading";

const HEAD = ["| Criterion | Outcome | Files | Milestone | Blocked by |", "|---|---|---|---|---|"];

function plan(...rows: string[]): string {
  return ["# A plan somebody reviewed", "", ...HEAD, ...rows, ""].join("\n");
}

/** The criterion ids this file's plans name, as a spec states them. */
const FIXTURE_IDS = ["CRC-C2", "CRC-C3", "CRC-C4"];
const STATED: ReadonlySet<string> = new Set(FIXTURE_IDS);

/**
 * A `specs/` directory stating `FIXTURE_IDS`, for a case whose project root is
 * a scratch directory. `--decompose` refuses a criterion no spec states
 * (SC-2738), so a root with no specs refuses every row.
 */
function seedSpecs(dir: string): void {
  mkdirSync(join(dir, "specs"), { recursive: true });
  writeFileSync(
    join(dir, "specs", "FIXTURE-SPEC.md"),
    ["# Fixture", "", ...FIXTURE_IDS.map(id => `- [ ] ${id}: a criterion this fixture states`), ""].join("\n"),
  );
}

const GOOD = "| CRC-C2 | plan-deps refuses a single-phase reading | lib/spec-deps.ts | Phase 3 | — |";

describe("parseDecompositionPlan reads a reviewed table", () => {
  test("a well-formed row becomes one issue", () => {
    const r = parseDecompositionPlan(plan(GOOD));
    expect(r.reading).toBe("MEASURED");
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({
      criterion: "CRC-C2",
      outcome: "plan-deps refuses a single-phase reading",
      files: ["lib/spec-deps.ts"],
      milestone: "Phase 3",
      blockedBy: [],
    });
  });

  test("several rows MAY name one criterion — that is what decomposition IS", () => {
    const r = parseDecompositionPlan(
      plan(
        "| CRC-C2 | the first half of the work | lib/a.ts | — | — |",
        "| CRC-C2 | the second half of the work | lib/b.ts | — | — |",
      ),
    );
    expect(r.reading).toBe("MEASURED");
    expect(r.rows.map(x => x.criterion)).toEqual(["CRC-C2", "CRC-C2"]);
  });

  test("a row may be blocked by another row in the same plan", () => {
    const r = parseDecompositionPlan(
      plan(
        "| CRC-C2 | the first half of the work | lib/a.ts | — | — |",
        "| CRC-C2 | the second half of the work | lib/b.ts | — | the first half of the work |",
      ),
    );
    expect(r.reading).toBe("MEASURED");
    expect(r.rows[1].blockedBy).toEqual(["the first half of the work"]);
  });

  /**
   * Every row here is a plan that must NOT be applied. The prediction is the
   * reading AND that nothing survived to be created — an UNMEASURED reading
   * whose rows still got used would be the whole point missed.
   */
  const refuse: { why: string; row: string; reason: RegExp }[] = [
    {
      why: "no criterion id in the first cell",
      row: "| something | an outcome long enough to pass | lib/a.ts | — | — |",
      reason: /holds no criterion id/,
    },
    {
      why: "two criteria in one row — one row is one issue serving one criterion",
      row: "| CRC-C2, CRC-C3 | an outcome long enough to pass | lib/a.ts | — | — |",
      reason: /names 2 criteria/,
    },
    {
      why: "an outcome too short to be a title",
      row: "| CRC-C2 | wip | lib/a.ts | — | — |",
      reason: /characters — it becomes the issue title/,
    },
    {
      why: "names no file — AGENTS.md rule 2 says it is not ready",
      row: "| CRC-C2 | an outcome long enough to pass | — | — | — |",
      reason: /names no file/,
    },
    {
      why: `names more than ${MAX_FILES} files — AGENTS.md rule 3`,
      row: `| CRC-C2 | an outcome long enough to pass | ${Array.from({ length: MAX_FILES + 1 }, (_, i) => `lib/f${i}.ts`).join(", ")} | — | — |`,
      reason: new RegExp(`names ${MAX_FILES + 1} files`),
    },
    {
      why: "too few cells to be a row at all",
      row: "| CRC-C2 | an outcome long enough to pass |",
      reason: /only 2 cells, need 5/,
    },
    {
      // `c.length < 5` let this through and only c[0]..c[4] were read, so
      // the tail was silently truncated — the one thing this module promises
      // not to do. Found by the AI review of this change.
      why: "TOO MANY cells — an unescaped `|` leaked into a cell",
      row: "| CRC-C2 | an outcome with a | pipe in it | lib/a.ts | — | — |",
      reason: /6 cells, need 5/,
    },
    {
      // Refused here rather than at the blocker check, where the message
      // would blame the referencing row for a table that is correct.
      why: "an outcome containing a comma — nothing could ever reference it",
      row: "| CRC-C2 | fix off-by-one, add bounds check | lib/a.ts | — | — |",
      reason: /contains a comma/,
    },
  ];

  for (const r of refuse) {
    test(`REFUSED: ${r.why}`, () => {
      const reading = parseDecompositionPlan(plan(r.row));
      expect(reading.reading, `this plan was readable: ${r.why}`).toBe("UNMEASURED");
      expect(reading.rejected.map(x => x.why).join(" | ")).toMatch(r.reason);
      expect(reading.rows, "a refused row still produced an issue to create").toEqual([]);
    });
  }

  test("a row naming a spec file AND a code file is accepted as before (#5343)", () => {
    const r = parseDecompositionPlan(
      plan("| CRC-C2 | the spec and the code move together | specs/FOO-SPEC.md, lib/a.ts | — | — |"),
    );
    expect(r.reading).toBe("MEASURED");
    expect(r.rows[0].files).toEqual(["specs/FOO-SPEC.md", "lib/a.ts"]);
  });

  test("every other reader still reads a spec-only row: only --decompose refuses it (#5343 review)", () => {
    const r = parseDecompositionPlan(plan("| CRC-C2 | an outcome long enough to pass | specs/FOO-SPEC.md | — | — |"));
    expect(r.reading).toBe("MEASURED");
    for (const adr of ["ADR-051-retire-the-ship-pipeline.md", "ADR-050-engine-phase-12-a-consumer-runs-the-current-rungate.md"]) {
      expect(parseDecompositionPlan(readFileSync(join(import.meta.dir, "..", "docs", "adr", adr), "utf8")).reading).toBe("MEASURED");
    }
  });

  test("a file merely CONTAINING 'specs/' deeper in its path is not a spec file (#5343)", () => {
    const r = parseDecompositionPlan(plan("| CRC-C2 | the outcome is long enough | lib/specs/a.ts | — | — |"));
    expect(r.reading).toBe("MEASURED");
  });

  test("one bad row makes the WHOLE reading unmeasured, not a partial plan", () => {
    // The control the rows above need: the good row is readable on its own,
    // so a red here is the contamination and not the fixture.
    expect(parseDecompositionPlan(plan(GOOD)).reading).toBe("MEASURED");
    const mixed = parseDecompositionPlan(plan(GOOD, "| CRC-C3 | wip | lib/b.ts | — | — |"));
    expect(mixed.reading).toBe("UNMEASURED");
    expect(mixed.rows).toHaveLength(1);
    expect(mixed.unmeasuredReasons.join(" ")).toMatch(/partly unreadable is not a plan/);
  });

  test("two rows with one outcome are refused — nothing could say which an edge meant", () => {
    const r = parseDecompositionPlan(
      plan(
        "| CRC-C2 | the very same outcome text | lib/a.ts | — | — |",
        "| CRC-C3 | the very same outcome text | lib/b.ts | — | — |",
      ),
    );
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toMatch(/appears twice/);
  });

  test("a row blocked by ITSELF is refused — it would never start", () => {
    // `byOutcome` holds every row INCLUDING this one, so the membership test
    // was true for the row's own outcome even though the message two lines
    // below said "another row". On --write both ends of the edge resolved to
    // one freshly created number and the issue was filed blocked by itself.
    // Found by the AI review of this change.
    const r = parseDecompositionPlan(
      plan("| CRC-C2 | an outcome long enough to pass | lib/a.ts | — | an outcome long enough to pass |"),
    );
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toMatch(/blocked by itself/);
  });

  test("TWO rows blocking each other are refused — the self-block case at N=2", () => {
    // The self-block guard tested `b === r.outcome`, so a 2-cycle walked
    // straight past it: each row names the OTHER row's real outcome, so
    // neither is self-referential and both resolve. On --write that created
    // both issues and wired each blocked by the other — the same permanently
    // unstartable pair, reached by two rows. Found by the AI review of this
    // change, after the N=1 fix.
    const r = parseDecompositionPlan(
      plan(
        "| CRC-C2 | the first half of the work | lib/a.ts | — | the second half of the work |",
        "| CRC-C2 | the second half of the work | lib/b.ts | — | the first half of the work |",
      ),
    );
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toMatch(/blocking CYCLE/);
  });

  test("a THREE-row ring is refused too — the property is acyclicity, not pairs", () => {
    const r = parseDecompositionPlan(
      plan(
        "| CRC-C2 | the first part of the work | lib/a.ts | — | the second part of the work |",
        "| CRC-C2 | the second part of the work | lib/b.ts | — | the third part of the work |",
        "| CRC-C2 | the third part of the work | lib/c.ts | — | the first part of the work |",
      ),
    );
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toMatch(/blocking CYCLE/);
  });

  test("a three-row CHAIN is accepted — the control the two cases above need", () => {
    // Same three rows, one edge reversed so the ring opens. Without this,
    // a detector that refused every multi-row ordering would pass both
    // cases above while making the whole feature unusable.
    const r = parseDecompositionPlan(
      plan(
        "| CRC-C2 | the first part of the work | lib/a.ts | — | — |",
        "| CRC-C2 | the second part of the work | lib/b.ts | — | the first part of the work |",
        "| CRC-C2 | the third part of the work | lib/c.ts | — | the second part of the work |",
      ),
    );
    expect(r.reading, r.unmeasuredReasons.join(" | ")).toBe("MEASURED");
    expect(r.rows).toHaveLength(3);
  });

  test("a DIAMOND is accepted — two rows sharing a blocker is not a cycle", () => {
    // The other way a cycle detector goes wrong: revisiting a node that is
    // merely reachable twice, rather than one that is on the current path.
    const r = parseDecompositionPlan(
      plan(
        "| CRC-C2 | the groundwork everything needs | lib/a.ts | — | — |",
        "| CRC-C2 | the left branch of the work | lib/b.ts | — | the groundwork everything needs |",
        "| CRC-C2 | the right branch of the work | lib/c.ts | — | the groundwork everything needs |",
        "| CRC-C2 | the join at the end of it | lib/d.ts | — | the left branch of the work, the right branch of the work |",
      ),
    );
    expect(r.reading, r.unmeasuredReasons.join(" | ")).toBe("MEASURED");
    expect(r.rows).toHaveLength(4);
  });

  test("an outcome with an INLINE backtick can still be referenced", () => {
    // Two normalisations: the outcome stripped every backtick and a cell
    // entry stripped only boundary ones. They agree on everything except a
    // title naming a function — which is most titles — so a blocked-by
    // quoting the row character for character missed, and the plan was
    // refused about a row that was right there. Found by the AI review.
    const r = parseDecompositionPlan(
      plan(
        "| CRC-C2 | add bounds check to `cells()` | lib/a.ts | — | — |",
        "| CRC-C2 | the work that comes after it | lib/b.ts | — | add bounds check to `cells()` |",
      ),
    );
    expect(r.reading, r.unmeasuredReasons.join(" | ")).toBe("MEASURED");
    expect(r.rows[0].outcome).toBe("add bounds check to cells()");
    expect(r.rows[1].blockedBy).toEqual(["add bounds check to cells()"]);
  });

  test("ONE normalisation, not two that agree on most inputs", () => {
    // The control for the case above. Both sides must land on the same
    // string for a value where a boundary-only strip and an all-strip give
    // different answers — asserting the agreement, not just one output.
    const r = parseDecompositionPlan(
      plan("| CRC-C2 | wraps `a` and `b` tightly | `lib/a.ts`, lib/`b`.ts | — | — |"),
    );
    expect(r.reading, r.unmeasuredReasons.join(" | ")).toBe("MEASURED");
    expect(r.rows[0].outcome).toBe("wraps a and b tightly");
    expect(r.rows[0].files).toEqual(["lib/a.ts", "lib/b.ts"]);
  });

  test("a row that omits its LEADING pipe is read, as GFM reads it", () => {
    // `startsWith("|")` broke the scan here, dropping this row and every
    // row after it with no `rejected` entry. MEASURED, POST /markdown
    // mode=gfm, 2026-10-30: all three rows render.
    const r = parseDecompositionPlan(
      plan(
        "| CRC-C2 | the first row of the plan | lib/a.ts | — | — |",
        "CRC-C3 | no leading pipe at all | lib/b.ts | — | — |",
        "| CRC-C4 | the third row of the plan | lib/c.ts | — | — |",
      ),
    );
    expect(r.reading, r.unmeasuredReasons.join(" | ")).toBe("MEASURED");
    expect(r.rows.map(x => x.criterion)).toEqual(["CRC-C2", "CRC-C3", "CRC-C4"]);
  });

  test("a row that omits its TRAILING pipe keeps its last cell", () => {
    // `slice(1, -1)` assumed both boundary pipes were present and ate the
    // real last cell of any row missing one.
    const r = parseDecompositionPlan(
      plan("| CRC-C2 | an outcome long enough to pass | lib/a.ts | — | #999"),
    );
    expect(r.reading, r.unmeasuredReasons.join(" | ")).toBe("MEASURED");
    expect(r.rows[0].blockedBy, "the author's ordering was silently dropped").toEqual(["#999"]);
  });

  test("SIX values and no trailing pipe is REFUSED, not quietly trimmed to five", () => {
    // The shape round 10 reported and I declined on the grounds that GFM
    // truncates the same way. The decline was wrong in the direction that
    // matters: the renderer dropping a value the author wrote does not make
    // it acceptable for the tool to create the issue without it. Six cells
    // now reach the count check and are refused by name.
    const r = parseDecompositionPlan(
      plan("| CRC-C2 | an outcome long enough to pass | lib/a.ts | — | — | #999"),
    );
    expect(r.reading).toBe("UNMEASURED");
    expect(r.rejected.map(x => x.why).join(" ")).toMatch(/6 cells, need 5/);
  });

  test("a BLANK line ends the table — the control for reading past the rows", () => {
    // The scan no longer stops at the first line without a leading pipe, so
    // something must still end it. Without this, prose under the table would
    // be read as rows and the whole plan refused.
    const r = parseDecompositionPlan(
      [
        "# A plan somebody reviewed",
        "",
        "| Criterion | Outcome | Files | Milestone | Blocked by |",
        "|---|---|---|---|---|",
        "| CRC-C2 | the only row of the plan | lib/a.ts | — | — |",
        "",
        "Some prose explaining why this is one issue and not two.",
        "",
      ].join("\n"),
    );
    expect(r.reading, r.unmeasuredReasons.join(" | ")).toBe("MEASURED");
    expect(r.rows).toHaveLength(1);
  });

  test("a row indented up to THREE spaces is read, as GFM reads it", () => {
    // `!line.startsWith("|")` ended the scan on a row the renderer shows,
    // with no `rejected` entry — dropping it AND every row after it. A
    // reviewer approves three rows and the tool creates one.
    //
    // MEASURED, POST /markdown mode=gfm, 2026-10-30: 0,1,2,3 leading spaces
    // all render the row; 4 and 5 end the table.
    const r = parseDecompositionPlan(
      plan(
        "| CRC-C2 | the first row of the plan | lib/a.ts | — | — |",
        "   | CRC-C3 | indented by three spaces | lib/b.ts | — | — |",
        "| CRC-C4 | the third row of the plan | lib/c.ts | — | — |",
      ),
    );
    expect(r.reading, r.unmeasuredReasons.join(" | ")).toBe("MEASURED");
    expect(r.rows.map(x => x.criterion)).toEqual(["CRC-C2", "CRC-C3", "CRC-C4"]);
  });

  test("FOUR spaces ends the table — the control, and GFM agrees", () => {
    // Not a looser rule: at four spaces the renderer stops showing a table
    // too, so ending the scan is what the reviewer saw. Without this case,
    // stripping all leading whitespace unconditionally would pass the case
    // above while disagreeing with the renderer in the other direction.
    const r = parseDecompositionPlan(
      plan(
        "| CRC-C2 | the first row of the plan | lib/a.ts | — | — |",
        "    | CRC-C3 | indented by four spaces | lib/b.ts | — | — |",
      ),
    );
    expect(r.reading).toBe("MEASURED");
    expect(r.rows.map(x => x.criterion)).toEqual(["CRC-C2"]);
  });

  test("TWO backslashes before a pipe: the pipe stays escaped, as GFM reads it", () => {
    // Round 11 reported this as a column merge — "GFM renders these as two
    // columns and rowCells() merges them". MEASURED against POST /markdown
    // mode=gfm on 2026-10-30, it does not:
    //
    //   row  | CRC-C2 | ends in backslash\\| lib/a.ts | x | y |
    //     -> ['CRC-C2', 'ends in backslash| lib/a.ts', 'x', 'y', '']
    //   row  | CRC-C2 | has a \| pipe here | lib/a.ts | x |      (the control)
    //     -> ['CRC-C2', 'has a | pipe here', 'lib/a.ts', 'x', '']
    //
    // Identical shape. GFM's table splitter uses a ONE-character lookbehind,
    // so a pipe preceded by a backslash is never a delimiter however many
    // backslashes precede THAT. The renderer pads the short row to the
    // header width; this parser refuses it on the cell count, which is the
    // safe direction and the one #1671 established.
    //
    // Written as a case rather than only as a reply because the premise was
    // asserted about a renderer, and on #1671 accepting exactly that kind of
    // unmeasured premise introduced a real bypass.
    const TWO = String.fromCharCode(92, 92);
    expect(TWO.length, "the fixture does not hold two backslashes").toBe(2);
    const r = parseDecompositionPlan(
      // The fixture proves its own premise before asserting anything. The
      // first version wrote the backslashes as a TS escape and decoded to
      // ONE at runtime, so it exercised the single-escape control under a
      // title claiming two, and could not have told the implementation
      // apart from a mutant that pairs backslashes. Caught by the AI review,
      // which read the literal rather than the title.
      plan(`| CRC-C2 | ends in backslash${TWO}| lib/a.ts | Phase 3 | — |`),
    );
    expect(r.reading).toBe("UNMEASURED");
    expect(r.rejected.map(x => x.why).join(" ")).toMatch(/only 4 cells, need 5/);
  });

  test("a backticked MILESTONE matches the live one — the third normalisation site", () => {
    // The outcome and the cells were collapsed onto one `plain()` and this
    // was left on a bare trim, so `` `Phase 3` `` kept its backticks, missed
    // a milestone that exists, and the plan was refused telling the author
    // to create it. Found by the AI review one round after that collapse.
    const r = parseDecompositionPlan(
      plan("| CRC-C2 | an outcome long enough to pass | lib/a.ts | `Phase 3` | — |"),
    );
    expect(r.reading, r.unmeasuredReasons.join(" | ")).toBe("MEASURED");
    expect(r.rows[0].milestone).toBe("Phase 3");
  });

  test("a blocker naming neither #<n> nor another row is refused, never dropped", () => {
    const r = parseDecompositionPlan(
      plan("| CRC-C2 | an outcome long enough to pass | lib/a.ts | — | some work elsewhere |"),
    );
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toMatch(/neither #<issue> nor the outcome of another row/);
  });

  test("a #<n> blocker is accepted — it names an issue that already exists", () => {
    const r = parseDecompositionPlan(
      plan("| CRC-C2 | an outcome long enough to pass | lib/a.ts | — | #1234 |"),
    );
    expect(r.reading).toBe("MEASURED");
    expect(r.rows[0].blockedBy).toEqual(["#1234"]);
  });

  test("no table at all is UNMEASURED, not an empty plan", () => {
    // These are different facts: one is a plan with nothing left to create,
    // the other is a file this command cannot read.
    const r = parseDecompositionPlan("# A document with prose and no table\n");
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toMatch(/no .* table/);
  });

  test("a header with no rows under it is UNMEASURED too", () => {
    expect(parseDecompositionPlan(plan()).reading).toBe("UNMEASURED");
  });

  /**
   * The refusal above tells the author to write `\|`. These are the cases
   * that make that sentence true rather than a loop they cannot escape — the
   * previous round shipped the message while `split("|")` still read the
   * escape as a separator, so following the advice reproduced the identical
   * refusal.
   *
   * The expectations are what `POST /markdown` with `mode=gfm` returned on
   * 2026-10-30, not what the escape ought to mean.
   */
  test("an ESCAPED pipe is one cell, and the backslash does not survive into the title", () => {
    const r = parseDecompositionPlan(
      plan("| CRC-C2 | an outcome with a \\| pipe in it | lib/a.ts | — | — |"),
    );
    expect(r.reading).toBe("MEASURED");
    expect(r.rows[0].outcome).toBe("an outcome with a | pipe in it");
  });

  test("an escaped pipe in a FILES cell is part of the path, not a column break", () => {
    const r = parseDecompositionPlan(
      plan("| CRC-C2 | an outcome long enough to pass | lib/a\\|b.ts | — | — |"),
    );
    expect(r.reading).toBe("MEASURED");
    expect(r.rows[0].files).toEqual(["lib/a|b.ts"]);
  });

  test("the escape is the ONLY thing that saves the row — the control", () => {
    // Same bytes without the backslash. If this went MEASURED too, the case
    // above would be green whether or not the escape was ever implemented.
    expect(
      parseDecompositionPlan(
        plan("| CRC-C2 | an outcome with a | pipe in it | lib/a.ts | — | — |"),
      ).reading,
    ).toBe("UNMEASURED");
  });

  test("the thresholds the refusals quote are the ones the module exports", () => {
    expect(MAX_FILES).toBe(9);
    expect(MIN_OUTCOME).toBe(12);
  });
});

/**
 * Four rounds of this PR found four defects and the AI review's fourth round
 * named the thing they had in common: each was a read or a check that treated
 * an incomplete result as a clean one, and each was repaired one call site at
 * a time. Fixing `openTitles` did not prevent the identical miss in
 * `milestones` one function away.
 *
 * `.claude/rules/checks-must-be-able-to-fail.md` calls that the N-sites shape
 * and says what to do about it: **assert the property across the sites**
 * rather than repairing them one at a time, because a behavioural suite
 * catches only the last site to regress. This is that assertion. It reads the
 * source because the completeness of a paginated read is not observable from
 * a fake in a unit test — the fake returns whatever it was handed.
 */
describe("every live list read proves it is complete", () => {
  const SRC = readFileSync(join(import.meta.dir, "..", "scripts", "plan-issues.ts"), "utf8");

  /**
   * The first version of this keyed on `per_page`: it flagged a call that
   * asked for a page size without asking for every page. That could not
   * fail for the population it was written about — the two sites it missed
   * (`dep()` in the repair path, `blockedBy` in the decompose path) carried
   * NO `per_page`, so the predicate never looked at them, and the check
   * certified a completeness it had not examined. It was a control written
   * against the two defects already fixed rather than against the property.
   * Found by the AI review of this change, one round after the check landed.
   *
   * The predicate is now the property: a `gh api` call reads every page.
   */
  const apiCalls = (): string[] =>
    [...SRC.matchAll(/gh\(\[([\s\S]*?)\]\)/g)].map(m => m[1]).filter(c => c.includes('"api"'));

  /**
   * #2339: the exemption the message below always offered, now read. A call
   * marked `// single resource:` must also address ONE thing — its endpoint
   * ends in an interpolated id — so the marker cannot excuse a list read.
   */
  const singleResource = (c: string): boolean =>
    c.includes("// single resource:") && /\/\$\{\w+\}`/.test(c);

  test("EVERY `gh api` call reads every page", () => {
    expect(
      apiCalls().filter(c => !c.includes("--paginate") && !singleResource(c)),
      "a `gh api` read with no `--paginate` returns the FIRST page and reports it as the " +
        "whole answer. Add `--paginate` (and `--jq` per row — `--paginate` concatenates each " +
        "page's response, so the result is not one JSON document). If the endpoint really " +
        "returns a single resource rather than a list, say so in a comment on the call.",
    ).toEqual([]);
  });

  test("#2339 CONTROL: the single-resource marker does not excuse a list endpoint", () => {
    expect(singleResource('// single resource: x\n "api", `repos/${repo}/issues/${n}`')).toBe(true);
    expect(singleResource('// single resource: x\n "api", `repos/${repo}/issues?state=open`')).toBe(false);
    expect(singleResource('"api", `repos/${repo}/issues/${n}`')).toBe(false);
  });

  test("the scan can see the calls at all — the control", () => {
    // Without this, renaming `gh` or deleting the readers makes the case
    // above green by matching nothing, which is the failure it exists to
    // catch wearing the costume of a pass. Four today: two dependency
    // reads, the issue list and the milestone list.
    expect(apiCalls().length).toBeGreaterThanOrEqual(4);
  });

  /**
   * The same N-sites shape, on a second axis, and the reason this is a
   * property rather than a fourth point fix.
   *
   * The AI review of #1674 named the pattern across the whole branch: an
   * incomplete read or result treated as complete, repaired call site by
   * call site. Pagination on `openTitles`, then independently on
   * `milestones`, then the missing try/catch around the pre-flight reads,
   * then `--json` ignored on every refusal. Four instances, each fixed where
   * it was found. The case above closed the pagination axis for good; this
   * closes the reporting axis the same way.
   *
   * Every refusal in `decompose()` must leave through `refuse()`, which is
   * the single place that knows whether the caller asked for JSON. A branch
   * that prints its own message is the `--json` bug returning, and it would
   * be invisible to any behavioural test that does not happen to exercise
   * that one branch with that one flag.
   */
  const decomposeBody = (): string => {
    const at = SRC.indexOf("async function decompose(");
    const end = SRC.indexOf("export async function main(", at);
    // Both anchors asserted, because a slice that silently ran to the end of
    // the file would sweep `main()`'s own refusals into the population and a
    // slice that came back empty would satisfy any `toEqual([])` below.
    expect(at, "decompose() was renamed, so this scan examines nothing").toBeGreaterThan(-1);
    expect(end, "main() was renamed, so this slice overruns into it").toBeGreaterThan(at);
    return SRC.slice(at, end);
  };

  test("EVERY refusal in decompose() leaves through the one reporter", () => {
    const body = decomposeBody();
    // `plan-issues:` is the refusal prefix. Progress output inside the
    // function — the per-row FAILED list — is not a refusal and is not in
    // the population.
    expect(
      body.split("\n").filter(l => l.includes("console.error(") && l.includes("plan-issues:")),
      "a refusal in decompose() that prints for itself cannot honour --json, which is the " +
        "exact gap the AI review found after three rounds of fixing this class one site at a " +
        "time. Route it through `refuse(headline, reasons, rejected?)`.",
    ).toEqual([]);
    // The control: the scan really is looking at a function with refusals
    // in it, and at the right one.
    expect(
      body.split("\n").filter(l => l.includes("return refuse(")).length,
      "no refusal was found in decompose(), so the assertion above is vacuous",
    ).toBeGreaterThanOrEqual(3);
  });
});

describe("planDecomposition resolves rows against the tracker as it is now", () => {
  const row = (over: Partial<DecompositionRow> = {}): DecompositionRow => ({
    criterion: "CRC-C2",
    outcome: "plan-deps refuses a single-phase reading",
    files: ["lib/spec-deps.ts"],
    milestone: null,
    blockedBy: [],
    line: 3,
    ...over,
  });
  const empty: LiveTracker = {
    openTitles: new Map(),
    closedTitles: new Map(),
    milestones: new Set(),
    statedCriteria: STATED,
    namedIssues: new Map(),
  };
  const HEADING = "## Criteria this serves";

  test("a title nothing holds becomes a create", () => {
    const p = planDecomposition([row()], empty, "docs/adr/ADR-009.md", HEADING);
    expect(p.reading).toBe("MEASURED");
    expect(p.actions).toHaveLength(1);
    expect(p.actions[0].kind).toBe("create");
    if (p.actions[0].kind === "create") {
      expect(p.actions[0].title).toBe("plan-deps refuses a single-phase reading");
      expect(p.actions[0].body).toContain("CRC-C2");
      expect(p.actions[0].body).toContain("lib/spec-deps.ts");
    }
  });

  test("RE-RUN: an open issue with the same title is not created again", () => {
    const live: LiveTracker = {
      ...empty,
      openTitles: new Map([["plan-deps refuses a single-phase reading", 1700]]),
    };
    const p = planDecomposition([row()], live, "docs/adr/ADR-009.md", HEADING);
    expect(p.actions[0]).toEqual({ kind: "exists", row: row(), number: 1700 });
  });

  test("the match is EXACT — a title containing a row's outcome is a different issue", () => {
    // The control for the re-run case. A substring match here would read a
    // longer, unrelated title as "already created" and silently skip the row.
    const live: LiveTracker = {
      ...empty,
      openTitles: new Map([
        ["plan-deps refuses a single-phase reading, and also deletes main", 1700],
      ]),
    };
    expect(planDecomposition([row()], live, "p.md", HEADING).actions[0].kind).toBe("create");
  });

  test("a milestone that does not exist refuses the run rather than inventing a phase", () => {
    const p = planDecomposition([row({ milestone: "Phase 9" })], empty, "p.md", HEADING);
    expect(p.reading).toBe("UNMEASURED");
    expect(p.unmeasuredReasons.join(" ")).toMatch(/Phase 9.*does not exist.*plan-spec/);
  });

  test("a milestone that DOES exist is accepted — the control for the refusal above", () => {
    const live: LiveTracker = { ...empty, milestones: new Set(["Phase 9"]) };
    expect(planDecomposition([row({ milestone: "Phase 9" })], live, "p.md", HEADING).reading).toBe(
      "MEASURED",
    );
  });

  test("edges are emitted for every blocker, including to a row that already exists", () => {
    const live: LiveTracker = { ...empty, openTitles: new Map([["the first half", 1700]]), namedIssues: new Map([[9, "open"]]) };
    const p = planDecomposition(
      [
        row({ outcome: "the first half" }),
        row({ outcome: "the second half", blockedBy: ["the first half", "#9"] }),
      ],
      live,
      "p.md",
      HEADING,
    );
    expect(p.edges).toEqual([
      { blocked: "the second half", blocker: "the first half" },
      { blocked: "the second half", blocker: "#9" },
    ]);
  });
});

describe("decomposedBody writes what the issue has to carry", () => {
  const r: DecompositionRow = {
    criterion: "CRC-C2",
    outcome: "plan-deps refuses a single-phase reading",
    files: ["lib/spec-deps.ts", "test/spec-deps.test.ts"],
    milestone: "Phase 3",
    blockedBy: [],
    line: 3,
  };

  test("the criterion sits under the heading issue-repair already owns", () => {
    // One reader finds a created issue and a repaired one, or the inventory
    // sees half the population.
    const body = decomposedBody(r, "## Criteria this serves", "docs/adr/ADR-009.md");
    const at = body.indexOf("## Criteria this serves");
    expect(at).toBeGreaterThan(-1);
    expect(body.slice(at)).toContain("CRC-C2");
  });

  test("every file is named in the body, not only in the plan", () => {
    // AGENTS.md rule 2 is about the ISSUE. A file list that lives only in a
    // plan file is one nobody reading the tracker can check.
    const body = decomposedBody(r, "## Criteria this serves", "docs/adr/ADR-009.md");
    for (const f of r.files) expect(body).toContain(f);
  });

  test("the body names the plan it came from", () => {
    expect(decomposedBody(r, "## Criteria this serves", "docs/adr/ADR-009.md")).toContain(
      "docs/adr/ADR-009.md",
    );
  });
});

describe("scripts/plan-issues --decompose: what reaches GitHub", () => {
  /** Records every call, so a case asserts on what was DONE, not what was returned. */
  function recorder(
    seed: {
      open?: [string, number][];
      closed?: [string, number][];
      milestones?: string[];
      wired?: [number, number[]][];
    } = {},
  ) {
    const calls: string[] = [];
    let next = 2000;
    const wired = new Map(seed.wired ?? []);
    // The WHOLE issue object each `create` received, beside the existing
    // `calls` strings rather than folded into them. `calls` records the
    // title and the milestone and nothing else, which is exactly why a
    // dropped `label` was invisible to every case in this file: the fake's
    // own recording was the blind spot, so no assertion over `calls` could
    // ever have caught it. Kept separate so the existing string assertions
    // are untouched.
    const created: Array<{
      title: string;
      body: string;
      milestone: string | null;
      label: string | null;
    }> = [];
    const api: DecomposeGitHub = {
      openTitles: async () => new Map(seed.open ?? []),
      closedTitles: async () => new Map(seed.closed ?? []),
      milestones: async () => new Set(seed.milestones ?? []),
      blockedBy: async (_repo, issue) => {
        calls.push(`read blocked-by of #${issue}`);
        return wired.get(issue) ?? [];
      },
      create: async (_repo, issue) => {
        const n = next++;
        created.push(issue);
        calls.push(`create #${n} "${issue.title}" milestone=${issue.milestone ?? "-"}`);
        return n;
      },
      issueStates: async () => new Map(),
      addBlockedBy: async (_repo, blocked, blocker) => {
        calls.push(`edge #${blocked} blocked by #${blocker}`);
      },
    };
    return { api, calls, created };
  }

  async function run(rows: string[], api: DecomposeGitHub, extra: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), "rg-decompose-"));
    try {
      const p = join(dir, "plan.md");
      writeFileSync(p, plan(...rows));
      const code = await planIssuesMain(
        ["--decompose", p, "--repo", "o/r", ...extra],
        undefined as never,
        api, undefined as never, undefined as never, NO_BOARD,
      );
      return code;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * The same `run`, but against a project root carrying a real config, so
   * `readQueueLabel(root)` at the call site is INSIDE what is measured.
   * Without this the chain is only ever exercised with `undefined as never`
   * as the root, which resolves to no label and tests nothing.
   */
  async function runInProject(
    rows: string[],
    api: DecomposeGitHub,
    config: unknown,
    extra: string[] = [],
  ) {
    const dir = mkdtempSync(join(tmpdir(), "rg-decompose-root-"));
    try {
      seedSpecs(dir);
      mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
      writeFileSync(
        join(dir, ".claude", "rungate", "config.json"),
        JSON.stringify(config, null, 2),
      );
      const p = join(dir, "plan.md");
      writeFileSync(p, plan(...rows));
      return await planIssuesMain(
        ["--decompose", p, "--repo", "o/r", "--project-root", dir, ...extra],
        undefined as never,
        api, undefined as never, undefined as never, NO_BOARD,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ── #1727: the label reaches the issue, end to end ──────────────────────
  //
  // Raised on rounds 2, 3 and 4 of this pull request and not written until
  // the fourth. The reviewer was right that it was the one test missing: the
  // defect this PR exists to fix is that `plan-issues --decompose --write`
  // created #1716..#1722 with no queue label, and until these cases existed
  // nothing failed if the label stopped arriving.
  //
  // Proved able to fail. Three mutations of `scripts/plan-issues.ts`, each
  // run and reverted, each reddening exactly ONE of the two cases:
  //
  //   | mutation                                   | red                |
  //   |--------------------------------------------|--------------------|
  //   | `label: queueLabel` -> `label: null`       | the case below     |
  //   | `readQueueLabel(root)` -> `null`           | the case below     |
  //   | `readQueueLabel(root)` -> `"engine"`       | the CONTROL below  |
  //
  // The third is why there are two cases and not one. A single case asserting
  // the label arrives is satisfied by spelling `"engine"` in the writer —
  // which fixes the day and builds the *two deciders that agree* shape the
  // docblock on `readQueueLabel` exists to forbid. The control is the only
  // thing that can tell a read value from an invented one.

  /** A plan row in the markdown the parser actually reads. */
  const planRow = (criterion: string, outcome: string) =>
    `| ${criterion} | ${outcome} | lib/spec-deps.ts | Phase 3 | — |`;

  // #5343: --decompose refuses a row it is about to FILE that names only spec
  // files, and leaves a row whose issue already exists alone (accepted ADR-050
  // and ADR-051 carry such rows).
  const specOnlyRow = (criterion: string, outcome: string) =>
    `| ${criterion} | ${outcome} | specs/FIXTURE-SPEC.md | Phase 3 | — |`;

  test("#5343: a spec-only row that would be filed is refused and nothing is created", async () => {
    const { api, created } = recorder({ milestones: ["Phase 3"] });
    const code = await runInProject(
      [planRow("CRC-C2", "first outcome"), specOnlyRow("CRC-C3", "second outcome")],
      api,
      { project: "fixture", board: { queueLabel: "engine" } },
      ["--write"],
    );
    expect(code).not.toBe(0);
    expect(created, "the code row was filed beside a refused spec-only row").toEqual([]);
  });

  test("#5343: a spec-only row whose issue already exists is not refused", async () => {
    const { api, created } = recorder({ milestones: ["Phase 3"], open: [["second outcome", 77]] });
    const code = await runInProject(
      [specOnlyRow("CRC-C3", "second outcome")],
      api,
      { project: "fixture", board: { queueLabel: "engine" } },
      ["--write"],
    );
    expect(code).toBe(0);
    expect(created).toEqual([]);
  });

  test("#5343: namesOnlySpecFiles reads case, backslashes and ./ , and a mixed row is not spec-only", () => {
    expect(namesOnlySpecFiles(["specs/A.md", "./specs/B.md", ".\\Specs\\C.md"])).toBe(true);
    expect(namesOnlySpecFiles(["specs/A.md", "lib/a.ts"])).toBe(false);
    expect(namesOnlySpecFiles(["lib/specs/a.ts"])).toBe(false);
    expect(namesOnlySpecFiles([])).toBe(false);
  });

  test("#1727: the configured queue label reaches every created issue", async () => {
    const { api, created } = recorder({ milestones: ["Phase 3"] });
    const code = await runInProject(
      [planRow("CRC-C2", "first outcome"), planRow("CRC-C3", "second outcome")],
      api,
      { project: "fixture", board: { queueLabel: "engine" } },
      ["--write"],
    );
    expect(code).toBe(0);
    expect(created.length, "nothing was created, so the assertion below is vacuous").toBe(2);
    expect(
      created.map(i => i.label),
      "an issue was created without the configured queue label — this is #1727, " +
        "where seven issues reached the board and `queue-label` fell to 5 of 12",
    ).toEqual(["engine", "engine"]);
  });

  test("#1727 CONTROL: no configured label means null, not an invented one", async () => {
    // Or the case above passes under a hardcoded "engine" that ignores
    // config entirely, which is the cheapest wrong fix available here.
    const { api, created } = recorder({ milestones: ["Phase 3"] });
    const code = await runInProject(
      [planRow("CRC-C2", "first outcome")],
      api,
      { project: "fixture" },
      ["--write"],
    );
    expect(code).toBe(0);
    expect(created.length).toBe(1);
    expect(
      created[0].label,
      "a label was stamped on an issue with no `board.queueLabel` configured — " +
        "the value is invented rather than read",
    ).toBeNull();
  });

  test("without --write nothing is created", async () => {
    // `Phase 3` must exist even for a dry run: the reading is validated
    // against the live tracker either way, so a plan you could not apply
    // does not print a list that looks applicable.
    const { api, calls } = recorder({ milestones: ["Phase 3"] });
    expect(await run([GOOD], api, [])).toBe(0);
    expect(calls, "a dry run reached GitHub").toEqual([]);
  });

  test("with --write the issue is created, carrying its milestone", async () => {
    const { api, calls } = recorder({ milestones: ["Phase 3"] });
    expect(await run([GOOD], api, ["--write"])).toBe(0);
    expect(calls).toEqual([
      'create #2000 "plan-deps refuses a single-phase reading" milestone=Phase 3',
    ]);
  });

  /**
   * The two-pass property, and the reason the passes exist. A row blocked by
   * another row in the SAME plan has no number until that row is created, so
   * a one-pass implementation drops every forward reference — silently, since
   * an absent edge looks exactly like an order nobody asked for.
   */
  /**
   * Found on the first real run of this command, 2026-10-30: issues #1675 to
   * #1678 each carry
   * `rungate plan-issues --decompose /Users/jhorn/Projects/rg-wt-step4/docs/adr/ADR-008-…`
   * in their body. The absolute path is a reading of ONE machine's filesystem
   * at one moment, written into the one artefact the whole pipeline exists to
   * make readable by somebody else. Nobody can run it, and a worktree that is
   * deleted next week makes the provenance line point at nothing.
   *
   * `main()` resolves the plan to an absolute path because `readFileSync`
   * needs one, and then the same string is used as the label. Two different
   * needs, one variable.
   */
  test("the body names the plan by its path in the REPOSITORY, not on this disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-decompose-root-"));
    try {
      seedSpecs(dir);
      const bodies: string[] = [];
      const api: DecomposeGitHub = {
        openTitles: async () => new Map(),
        closedTitles: async () => new Map(),
        milestones: async () => new Set(["Phase 3"]),
        blockedBy: async () => [],
        create: async (_repo, issue) => {
          bodies.push(issue.body);
          return 2000;
        },
        issueStates: async () => new Map(),
        addBlockedBy: async () => {},
      };
      // A plan INSIDE the project root, reached by an absolute path — which
      // is how the CLI always reaches it, since `main()` resolves it before
      // anything downstream sees it.
      mkdirSync(join(dir, "docs", "adr"), { recursive: true });
      const rel = join("docs", "adr", "ADR-009-plan.md");
      writeFileSync(join(dir, rel), plan(GOOD));
      const code = await planIssuesMain(
        ["--decompose", join(dir, rel), "--repo", "o/r", "--project-root", dir, "--write"],
        undefined as never,
        api, undefined as never, undefined as never, NO_BOARD,
      );
      expect(code).toBe(0);
      expect(bodies, "nothing was created, so the assertion below is vacuous").toHaveLength(1);
      expect(bodies[0]).toContain(`--decompose ${rel}\``);
      // The control the line above needs: `toContain` of the relative path
      // also passes on the absolute one, because the absolute path ENDS with
      // it. This is the half that can actually fail.
      expect(
        bodies[0].includes(dir),
        `the body leaks the author's filesystem path:\n${bodies[0]}`,
      ).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * `relative()` says "outside the root" only when its result is exactly
   * `..` or begins with `..` AND a separator. A bare `startsWith("..")` also
   * catches `..config/plan.md` — a legal filename INSIDE the root — and the
   * consequence is the absolute path going into the issue body, which is the
   * leak the case above exists to close. Found by the AI review of #1674.
   */
  test("a file whose NAME starts with two dots is inside the root, not outside it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-decompose-dots-"));
    try {
      seedSpecs(dir);
      const bodies: string[] = [];
      const api: DecomposeGitHub = {
        openTitles: async () => new Map(),
        closedTitles: async () => new Map(),
        milestones: async () => new Set(["Phase 3"]),
        blockedBy: async () => [],
        create: async (_repo, issue) => {
          bodies.push(issue.body);
          return 2000;
        },
        issueStates: async () => new Map(),
        addBlockedBy: async () => {},
      };
      mkdirSync(join(dir, "..config"), { recursive: true });
      const rel = join("..config", "plan.md");
      writeFileSync(join(dir, rel), plan(GOOD));
      // The premise, proved rather than assumed: this path really is inside
      // the root, so treating it as an escape would be wrong.
      expect(relative(dir, join(dir, rel)), "the fixture is not inside the root").toBe(rel);
      expect(
        await planIssuesMain(
          ["--decompose", join(dir, rel), "--repo", "o/r", "--project-root", dir, "--write"],
          undefined as never,
          api, undefined as never, undefined as never, NO_BOARD,
        ),
      ).toBe(0);
      expect(bodies, "nothing was created, so the assertion below is vacuous").toHaveLength(1);
      expect(bodies[0].includes(dir), `the body leaks the author's path:\n${bodies[0]}`).toBe(false);
      expect(bodies[0]).toContain(`--decompose ${rel}\``);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * `--json` documents itself as "the whole reading". All three refusal
   * paths printed prose to stderr and nothing to stdout, so a caller parsing
   * stdout got a parse error instead of the reasons it came for — the
   * structured half of the contract missing exactly when there is something
   * to report. The `--repair` path already branched on it. Found by the AI
   * review of #1674.
   */
  test("--json makes a REFUSAL parseable too, not only a success", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-decompose-json-"));
    const said: string[] = [];
    const real = console.log;
    console.log = (...a: unknown[]) => void said.push(a.join(" "));
    try {
      const p = join(dir, "plan.md");
      // A milestone no tracker has: the "does not fit the tracker" refusal.
      writeFileSync(p, plan("| CRC-C2 | a well formed outcome here | lib/a.ts | Phase 9 | — |"));
      const api: DecomposeGitHub = {
        openTitles: async () => new Map(),
        closedTitles: async () => new Map(),
        milestones: async () => new Set(["Phase 3"]),
        blockedBy: async () => [],
        create: async () => {
          throw new Error("must not create on a refusal");
        },
        issueStates: async () => new Map(),
        addBlockedBy: async () => {},
      };
      const code = await planIssuesMain(
        ["--decompose", p, "--repo", "o/r", "--json"],
        undefined as never,
        api, undefined as never, undefined as never, NO_BOARD,
      );
      expect(code).toBe(REFUSAL_EXIT);
      expect(said.length, "nothing reached stdout, so there is nothing to parse").toBeGreaterThan(0);
      const payload = JSON.parse(said.join("\n")) as {
        reading: string;
        unmeasuredReasons: string[];
      };
      expect(payload.reading).toBe("UNMEASURED");
      // The control: the payload must carry the REASON, not merely be valid
      // JSON. An empty `{}` parses too.
      expect(payload.unmeasuredReasons.join(" ")).toContain("Phase 9");
    } finally {
      console.log = real;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an edge to a row created in the same run is wired, not dropped", async () => {
    const { api, calls } = recorder();
    const code = await run(
      [
        "| CRC-C2 | the first half of the work | lib/a.ts | — | — |",
        "| CRC-C2 | the second half of the work | lib/b.ts | — | the first half of the work |",
      ],
      api,
      ["--write"],
    );
    expect(code).toBe(0);
    expect(calls).toEqual([
      'create #2000 "the first half of the work" milestone=-',
      'create #2001 "the second half of the work" milestone=-',
      // The edge pass READS before it writes. Asserted in the sequence
      // rather than as a separate case, so a version that writes blind
      // cannot satisfy this list.
      "read blocked-by of #2001",
      "edge #2001 blocked by #2000",
    ]);
  });

  test("an edge to an issue that already exists uses its number", async () => {
    const { api, calls } = recorder({ open: [["the first half of the work", 1700]] });
    await run(
      [
        "| CRC-C2 | the first half of the work | lib/a.ts | — | — |",
        "| CRC-C2 | the second half of the work | lib/b.ts | — | the first half of the work |",
      ],
      api,
      ["--write"],
    );
    expect(calls).toEqual([
      'create #2000 "the second half of the work" milestone=-',
      "read blocked-by of #2000",
      "edge #2000 blocked by #1700",
    ]);
  });

  /**
   * The other half of the re-run story. `openTitles` made issue creation
   * idempotent and nothing made the EDGES idempotent, so every already-wired
   * edge was re-issued.
   *
   * Measured against the live API on 2026-10-30 rather than assumed:
   * `gh issue edit 1667 --add-blocked-by 1658` on an edge that already
   * existed exited **1** with "Validation failed: Target issue has already
   * been taken", and the edge was neither duplicated nor removed. `gh()`
   * turns a non-zero exit into a throw, so a perfectly clean re-run put every
   * correct edge in `failed` and the command refused. The tracker was right
   * and the report was wrong — the worse direction, because the report is
   * what somebody acts on.
   */
  test("RE-RUN does not re-issue an edge the tracker already has", async () => {
    const { api, calls } = recorder({
      open: [
        ["the first half of the work", 1700],
        ["the second half of the work", 1701],
      ],
      wired: [[1701, [1700]]],
    });
    const code = await run(
      [
        "| CRC-C2 | the first half of the work | lib/a.ts | — | — |",
        "| CRC-C2 | the second half of the work | lib/b.ts | — | the first half of the work |",
      ],
      api,
      ["--write"],
    );
    expect(code, "a clean re-run refused").toBe(0);
    expect(calls).toEqual(["read blocked-by of #1701"]);
  });

  test("the SAME plan against a tracker with no edge DOES wire it — the control", async () => {
    // Identical input, one field different: nothing is wired yet. Without
    // this, a version that skipped every edge unconditionally would pass the
    // case above and write no orders at all.
    const { api, calls } = recorder({
      open: [
        ["the first half of the work", 1700],
        ["the second half of the work", 1701],
      ],
      wired: [],
    });
    expect(
      await run(
        [
          "| CRC-C2 | the first half of the work | lib/a.ts | — | — |",
          "| CRC-C2 | the second half of the work | lib/b.ts | — | the first half of the work |",
        ],
        api,
        ["--write"],
      ),
    ).toBe(0);
    expect(calls).toEqual(["read blocked-by of #1701", "edge #1701 blocked by #1700"]);
  });

  test("RE-RUN creates nothing the second time", async () => {
    const { api, calls } = recorder({
      open: [["plan-deps refuses a single-phase reading", 1700]],
      milestones: ["Phase 3"],
    });
    expect(await run([GOOD], api, ["--write"])).toBe(0);
    expect(calls, "a re-run created a duplicate").toEqual([]);
  });

  test("an unreadable plan refuses and reaches GitHub for nothing but the reads", async () => {
    const { api, calls } = recorder();
    expect(await run(["| CRC-C2 | wip | lib/a.ts | — | — |"], api, ["--write"])).toBe(REFUSAL_EXIT);
    expect(calls).toEqual([]);
  });

  test("a tracker read that THROWS refuses cleanly, it does not crash the command", async () => {
    // These two were the only api.* calls in decompose() with no try/catch,
    // so a rate limit propagated as a stack out of main(). A command that
    // crashes and a command that refuses are different facts, and only one
    // of them tells the operator what to do next. Found by the AI review.
    const calls: string[] = [];
    const api: DecomposeGitHub = {
      openTitles: async () => {
        throw new Error("API rate limit exceeded");
      },
      closedTitles: async () => new Map(),
      milestones: async () => new Set(["Phase 3"]),
      blockedBy: async () => [],
      create: async () => {
        calls.push("create");
        return 1;
      },
      issueStates: async () => new Map(),
      addBlockedBy: async () => {
        calls.push("edge");
      },
    };
    expect(await run([GOOD], api, ["--write"])).toBe(REFUSAL_EXIT);
    expect(calls, "something was written after the tracker read failed").toEqual([]);
  });

  test("a milestone that does not exist refuses BEFORE creating anything", async () => {
    // The order matters: refusing after creating half the plan leaves a
    // tracker nobody planned and a command that reports failure.
    const { api, calls } = recorder({ milestones: [] });
    expect(await run([GOOD], api, ["--write"])).toBe(REFUSAL_EXIT);
    expect(calls).toEqual([]);
  });

  test("a creation that throws is reported and exits non-zero, never silently", async () => {
    const calls: string[] = [];
    const api: DecomposeGitHub = {
      openTitles: async () => new Map(),
      closedTitles: async () => new Map(),
      milestones: async () => new Set(["Phase 3"]),
      blockedBy: async () => [],
      create: async () => {
        throw new Error("rate limited");
      },
      issueStates: async () => new Map(),
      addBlockedBy: async (_r, b, k) => {
        calls.push(`edge #${b} #${k}`);
      },
    };
    expect(await run([GOOD], api, ["--write"])).toBe(REFUSAL_EXIT);
    expect(calls).toEqual([]);
  });

  test("--repair and --decompose together are refused — two plans, one tracker", async () => {
    const { api } = recorder();
    expect(
      await planIssuesMain(
        ["--repair", "a.md", "--decompose", "b.md", "--repo", "o/r"],
        undefined as never,
        api, undefined as never, undefined as never, NO_BOARD,
      ),
    ).toBe(REFUSAL_EXIT);
  });
});

/**
 * covers SC-2602 — the refusals are proved able to fail.
 *
 * Every case above asserts a row is REJECTED. None of them can tell a working
 * refusal from a refusal that was never reachable, because a rejection and an
 * absence produce the same shorter list — the thing this file's own header
 * warns about, turned on the file itself.
 *
 * So the whole suite is re-run against a copy of `lib/issue-decomposition.ts`
 * whose one rejection binding is a no-op. `reject(...)` is followed by
 * `continue` at every site, so emptying it does not make a bad row pass: it
 * makes the row **vanish**, which is the exact failure mode the module was
 * written to prevent.
 *
 * **The membership is declared, not counted.** A total alone would be
 * satisfied by eleven unrelated cases going red
 * (`.claude/rules/checks-must-be-able-to-fail.md`, the seventh shape).
 */
const MUTANT_GUARD = "RUNGATE_DECOMPOSITION_SKIP_MUTANT";

// Eleven, and SC-2602's own sentence says seven — *"the six refusal cases
// plus the whole-reading case"*. The criterion was written from the six
// `reject(` call sites in the source. Measured 2026-11-06, the suite names
// eleven, and the extra four are all real:
//
//   - the cells check is ONE call site with TWO cases, too few and too many,
//     so six sites are eight named refusals
//   - `SIX values and no trailing pipe` and `TWO backslashes before a pipe`
//     both assert a refusal as their point, through the same site
//
// The spec line is corrected rather than this list trimmed to match it: the
// prediction was a count of call sites, and what a mutant can redden is a
// count of CASES.
const PREDICTED_RED = [
  "REFUSED: no criterion id in the first cell",
  "REFUSED: two criteria in one row — one row is one issue serving one criterion",
  "REFUSED: an outcome too short to be a title",
  "REFUSED: an outcome containing a comma — nothing could ever reference it",
  "REFUSED: names no file — AGENTS.md rule 2 says it is not ready",
  "REFUSED: names more than 9 files — AGENTS.md rule 3",
  "REFUSED: too few cells to be a row at all",
  "REFUSED: TOO MANY cells — an unescaped `|` leaked into a cell",
  "SIX values and no trailing pipe is REFUSED, not quietly trimmed to five",
  "TWO backslashes before a pipe: the pipe stays escaped, as GFM reads it",
  "one bad row makes the WHOLE reading unmeasured, not a partial plan",
  // #2339: the width check now reads the header, so it has two more cases
  // asserting its refusal — a sixth cell under five headers, and a fifth
  // under six.
  "CONTROL: a table without a Blocks column parses exactly as today",
  "with a Blocks header, a five-cell row is refused, never read as Blocks-empty",
];

describe.skipIf(process.env[MUTANT_GUARD] === "1")(
  "a bad row skipped instead of rejected turns the refusals red",
  () => {
    test("SC-2602: the skip mutant reddens exactly the declared cases", () => {
      // The guard is the recursion stop: the copy below contains this block,
      // and without it the mutant would spawn its own mutant forever. Assert
      // we are the REAL run before trusting anything downstream.
      expect(process.env[MUTANT_GUARD], "this is the unmutated run").toBeUndefined();

      const root = join(import.meta.dir, "..");
      const dir = mkdtempSync(join(tmpdir(), "rungate-decomp-skip-"));
      try {
        // ── the mutant source ──────────────────────────────────────────────
        const lib = readFileSync(join(root, "lib", "issue-decomposition.ts"), "utf8");
        const BINDING =
          "    const reject = (why: string): void => {\n" +
          "      rejected.push({ line: at, text: line.slice(0, 70), why });\n" +
          "    };";
        // An anchor that no longer matches is UNMEASURED, not a clean run:
        // the copy would be byte-identical to the original and every case
        // would pass, which reads exactly like a suite that cannot fail.
        expect(
          lib.includes(BINDING),
          "the single rejection binding moved — this battery would copy the " +
            "source unchanged and report a green mutant, witnessing nothing",
        ).toBe(true);
        // Exactly one, so no refusal can push onto `rejected` around the
        // mutation and hold a case up that the mutant was meant to drop.
        expect(
          (lib.match(/rejected\.push\(/g) ?? []).length,
          "every refusal must leave through the one binding this mutates",
        ).toBe(1);
        const mutantLib = join(dir, "issue-decomposition.ts");
        writeFileSync(
          mutantLib,
          lib
            .replace(BINDING, "    const reject = (_why: string): void => {};")
            .replace(/from "\.\/markdown-fence"/g, `from ${JSON.stringify(join(root, "lib", "markdown-fence.ts"))}`)
            .replace(/from "\.\/pre-pr-evidence"/g, `from ${JSON.stringify(join(root, "lib", "pre-pr-evidence.ts"))}`),
        );

        // ── the mutant suite ───────────────────────────────────────────────
        // A copy, so every case runs against the mutant rather than a hand-
        // picked subset. Its four relative references are rewritten to
        // absolute ones; each rewrite is asserted, because a substitution
        // that silently matched nothing produces a suite that fails to load,
        // and a suite that fails to load reports zero named failures.
        const suite = readFileSync(join(import.meta.dir, "issue-decomposition.test.ts"), "utf8");
        // **Patterns, not the literal specifiers.** A table of plain strings
        // rewrote ITSELF — the copy's own `'"../lib/issue-decomposition"'`
        // entry became an absolute path inside its own quotes, and the
        // mutant died on a syntax error: `0 pass`, which is indistinguishable
        // from a mutant nothing could redden. An escaped pattern cannot match
        // its own source.
        const rewrites: [RegExp, string][] = [
          [/from "\.\.\/lib\/issue-decomposition"/g, `from ${JSON.stringify(mutantLib)}`],
          [
            /from "\.\.\/scripts\/plan-issues"/g,
            `from ${JSON.stringify(join(root, "scripts", "plan-issues.ts"))}`,
          ],
          [
            /from "\.\.\/lib\/suite-run-reading"/g,
            `from ${JSON.stringify(join(root, "lib", "suite-run-reading.ts"))}`,
          ],
          // #3015: the ADR-status census reads the syntax tree through it.
          [/from "\.\.\/lib\/ts-ast"/g, `from ${JSON.stringify(join(root, "lib", "ts-ast.ts"))}`],
          [/import\.meta\.dir/g, JSON.stringify(import.meta.dir)],
        ];
        let text = suite;
        for (const [from, to] of rewrites) {
          expect(from.test(text), `the copy has nothing matching ${from} to rewrite`).toBe(true);
          from.lastIndex = 0;
          text = text.replace(from, to);
        }
        const mutantSuite = join(dir, "mutant.test.ts");
        writeFileSync(mutantSuite, text);

        // ── run it ─────────────────────────────────────────────────────────
        // **Both timeouts, and the pair is the point.** `bunfig.toml` sets
        // `[test] timeout = 5000` and bun enforces it, so a nested run — a
        // second bun process, TypeScript loading, and this suite's own cases
        // including several that touch the filesystem — is killed on a loaded
        // runner and reported FAILED whatever the mutant did. That is a
        // correct harness reported as a wrong one: the "unmeasured read as
        // measured" shape this file's header warns about, arriving through
        // the clock. It takes ~300ms here, which is exactly why no local run
        // would ever show it. The repo's other nested spawns all pair a
        // `spawnSync` timeout with a `test(..., N)` override above it —
        // test/phase-0-collection-stability.test.ts is 170_000 and 180_000.
        // Found by the AI review of #1831, twice.
        const r = spawnSync("bun", ["test", mutantSuite], {
          cwd: root,
          encoding: "utf-8",
          timeout: 60_000,
          env: { ...process.env, [MUTANT_GUARD]: "1" },
        });
        // A killed spawn leaves empty output, which `readSuiteRun` reports
        // UNMEASURED — but it would name the output rather than the clock,
        // so say which happened here.
        expect(
          r.signal,
          `the mutant run was killed after 60s, so nothing it would have said was read`,
        ).toBeNull();
        const run = readSuiteRun(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
        // UNMEASURED first. A mutant that did not load and a mutant that
        // passed everything are the same zero on the channel being watched.
        expect(
          run.status,
          `the mutant run produced no reading: ${run.status === "UNMEASURED" ? run.reason : ""}`,
        ).toBe("MEASURED");
        if (run.status !== "MEASURED") return;
        expect(run.pass, "the mutant must still execute the rest of the suite").toBeGreaterThan(0);

        // **The COUNT comes from `fail`, the MEMBERSHIP from the names.**
        // They are two readings and conflating them cost a red CI: the names
        // were compared as a list, and under GitHub Actions bun prints each
        // failure twice — once as a `(fail)` line and once as a `::error::`
        // annotation — so a run that was correct arrived as 22 entries
        // against 11. Locally, with no annotations, the same suite read 11.
        // How many times a reporter names a failure is not a property of
        // this module.
        expect(
          run.fail,
          "the mutant must fail once per case that asserts a refusal",
        ).toBe(PREDICTED_RED.length);

        // A duplicate here would make the set smaller than the count and
        // turn the two assertions against each other, so the declaration
        // has to be a set before it is used as one.
        expect(new Set(PREDICTED_RED).size, "the declared cases are distinct").toBe(
          PREDICTED_RED.length,
        );

        const red = [...new Set(run.failingTests.map(n => n.split(" > ").at(-1)!.trim()))].sort();
        expect(
          red,
          "the skip mutant must redden exactly the cases that assert a refusal, " +
            "and nothing else — a different set means either a refusal has no " +
            "case or a case passes for a reason unrelated to the rejection",
        ).toEqual([...PREDICTED_RED].sort());
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      // Above the spawn's own 60s, so a nested run that hangs is killed by
      // the spawn — which this case REPORTS — rather than by the outer
      // runner, which would report a timeout naming nothing.
    }, 90_000);
  },
);

// ── SC-2738: the filing refuses a duplicate of a CLOSED issue and an unknown id ──
//
// Found by the first ADR-013 dry run, and still true after row 6 merged:
// `--decompose` proposed creating SC-2735, SC-2737 and SC-2739 again because
// their issues were closed and only OPEN titles were read. Once a merge runs
// this with no person watching (the `adr-accepted` workflow), a re-proposal is
// a duplicate filed for real.
describe("SC-2738: --decompose files nothing twice and nothing no spec states", () => {
  const row = (over: Partial<DecompositionRow> = {}): DecompositionRow => ({
    criterion: "CRC-C2",
    outcome: "plan-deps refuses a single-phase reading",
    files: ["lib/spec-deps.ts"],
    milestone: null,
    blockedBy: [],
    line: 3,
    ...over,
  });
  const live = (over: Partial<LiveTracker> = {}): LiveTracker => ({
    openTitles: new Map(),
    closedTitles: new Map(),
    milestones: new Set(),
    statedCriteria: STATED,
    namedIssues: new Map(),
    ...over,
  });
  const HEADING = "## Criteria this serves";

  test("SC-2738: a row whose title a CLOSED issue holds is not created again", () => {
    const p = planDecomposition(
      [row()],
      live({ closedTitles: new Map([["plan-deps refuses a single-phase reading", 1650]]) }),
      "p.md",
      HEADING,
    );
    expect(p.reading).toBe("MEASURED");
    expect(p.actions).toEqual([{ kind: "closed", row: row(), number: 1650 }]);
  });

  test("SC-2738: an OPEN issue wins over a closed one with the same title", () => {
    // Reopened work, or a re-filing after a close: the open one is the live
    // issue, and the plan's edges belong on it.
    const t = "plan-deps refuses a single-phase reading";
    const p = planDecomposition(
      [row()],
      live({ openTitles: new Map([[t, 1700]]), closedTitles: new Map([[t, 1650]]) }),
      "p.md",
      HEADING,
    );
    expect(p.actions).toEqual([{ kind: "exists", row: row(), number: 1700 }]);
  });

  test("SC-2738: a criterion id no spec states refuses the whole plan, naming the id", () => {
    const p = planDecomposition([row(), row({ criterion: "CRC-C99", outcome: "a row for a criterion nobody wrote", line: 4 })], live(), "p.md", HEADING);
    expect(p.reading).toBe("UNMEASURED");
    expect(p.unmeasuredReasons.join("\n")).toMatch(/line 4: criterion "CRC-C99" is stated in no spec/);
    // Exactly one reason: the stated row beside it is not refused.
    expect(p.unmeasuredReasons).toHaveLength(1);
  });

  test("SC-2738 CONTROL: every id stated → MEASURED, so the refusal above is about the id", () => {
    expect(planDecomposition([row(), row({ criterion: "CRC-C3", outcome: "the second stated row" })], live(), "p.md", HEADING).reading).toBe("MEASURED");
  });

  function api(seed: { open?: [string, number][]; closed?: [string, number][] }) {
    const calls: string[] = [];
    const gh: DecomposeGitHub = {
      openTitles: async () => new Map(seed.open ?? []),
      closedTitles: async () => new Map(seed.closed ?? []),
      milestones: async () => new Set(["Phase 3"]),
      blockedBy: async () => [],
      create: async (_r, issue) => {
        calls.push(`create "${issue.title}"`);
        return 3000;
      },
      issueStates: async () => new Map(),
      addBlockedBy: async (_r, blocked, blocker) => {
        calls.push(`edge #${blocked} blocked by #${blocker}`);
      },
    };
    return { gh, calls };
  }

  async function decomposeIn(rows: string[], gh: DecomposeGitHub, withSpecs: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "rg-decompose-sc2738-"));
    const said: string[] = [];
    const real = { log: console.log, error: console.error };
    console.log = (...a: unknown[]) => void said.push(a.join(" "));
    console.error = (...a: unknown[]) => void said.push(a.join(" "));
    try {
      if (withSpecs) seedSpecs(dir);
      writeFileSync(join(dir, "plan.md"), plan(...rows));
      const code = await planIssuesMain(
        ["--decompose", "plan.md", "--repo", "o/r", "--project-root", dir, "--write"],
        undefined as never,
        gh, undefined as never, undefined as never, NO_BOARD,
      );
      return { code, said: said.join("\n") };
    } finally {
      console.log = real.log;
      console.error = real.error;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("SC-2738 end to end: a closed row is not filed, and a row blocked by it is still wired", async () => {
    const { gh, calls } = api({ closed: [["plan-deps refuses a single-phase reading", 1650]] });
    const r = await decomposeIn(
      [GOOD, "| CRC-C3 | the row that waits for the closed one | lib/b.ts | Phase 3 | plan-deps refuses a single-phase reading |"],
      gh,
      true,
    );
    expect(r.code).toBe(0);
    expect(calls).toEqual([
      `create "the row that waits for the closed one"`,
      "edge #3000 blocked by #1650",
    ]);
    expect(r.said).toMatch(/closed\s+#1650\s+plan-deps refuses a single-phase reading/);
  });

  test("SC-2738 end to end: an unknown criterion files NOTHING, not the readable rows", async () => {
    const { gh, calls } = api({});
    const r = await decomposeIn(
      [GOOD, "| CRC-C99 | a row for a criterion nobody wrote | lib/b.ts | Phase 3 | — |"],
      gh,
      true,
    );
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(calls).toEqual([]);
    expect(r.said).toContain(`"CRC-C99" is stated in no spec`);
  });

  test("SC-2738 end to end: a root whose specs cannot be read refuses — an empty id set is not a reading", async () => {
    const { gh, calls } = api({});
    const r = await decomposeIn([GOOD], gh, false);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(calls).toEqual([]);
    // The sweep's own refusal, not the unknown-criterion one an empty id set
    // would also produce (that message names `specs/` too).
    expect(r.said).toContain("the criterion ids under");
  });
});

// #2339: a Decomposition table links its rows to issues that already exist,
// in both directions. `#N` in Blocked by already resolved; what was missing
// is an optional Blocks column (an existing issue waits on a new row) and a
// check that each named number is an issue the tracker actually holds.
describe("#2339: a plan links rows to existing issues, both directions", () => {
  const HEAD6 = [
    "| Criterion | Outcome | Files | Milestone | Blocked by | Blocks |",
    "|---|---|---|---|---|---|",
  ];
  const plan6 = (...rows: string[]) => ["# A plan", "", ...HEAD6, ...rows, ""].join("\n");
  const TILE = "| CRC-C2 | admin shows one uniform tile per module | lib/a.ts | — | #77 | #2070, #2071 |";

  test("an optional Blocks column is read into the row", () => {
    const r = parseDecompositionPlan(plan6(TILE));
    expect(r.reading, r.unmeasuredReasons.join("; ")).toBe("MEASURED");
    expect(r.rows[0].blockedBy).toEqual(["#77"]);
    expect(r.rows[0].blocks).toEqual(["#2070", "#2071"]);
  });

  test("CONTROL: a table without a Blocks column parses exactly as today", () => {
    const r = parseDecompositionPlan(plan("| CRC-C2 | an outcome long enough to pass | lib/a.ts | — | #77 |"));
    expect(r.reading).toBe("MEASURED");
    expect(r.rows[0].blockedBy).toEqual(["#77"]);
    expect(r.rows[0].blocks).toEqual([]);
    // And a sixth cell is still refused when the header has five.
    const wide = parseDecompositionPlan(plan("| CRC-C2 | an outcome long enough to pass | lib/a.ts | — | — | #77 |"));
    expect(wide.reading).toBe("UNMEASURED");
    expect(wide.rejected[0].why).toContain("6 cells, need 5");
  });

  test("with a Blocks header, a five-cell row is refused, never read as Blocks-empty", () => {
    const r = parseDecompositionPlan(plan6("| CRC-C2 | an outcome long enough to pass | lib/a.ts | — | #77 |"));
    expect(r.reading).toBe("UNMEASURED");
    expect(r.rejected[0].why).toContain("only 5 cells, need 6");
  });

  test("Blocks takes existing issues only; a row title there is refused, pointing at Blocked by", () => {
    const r = parseDecompositionPlan(
      plan6(
        "| CRC-C2 | the first half of the work | lib/a.ts | — | — | the second half of the work |",
        "| CRC-C2 | the second half of the work | lib/b.ts | — | — | |",
      ),
    );
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain('blocks "the second half of the work"');
    expect(r.unmeasuredReasons.join(" ")).toContain("Blocked by");
  });

  test("a row that both waits on and blocks the same issue is a cycle", () => {
    const r = parseDecompositionPlan(plan6("| CRC-C2 | an outcome long enough to pass | lib/a.ts | — | #77 | #77 |"));
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toMatch(/blocking CYCLE.*#77/);
  });

  const live = (issues: [number, "open" | "closed"][]): LiveTracker => ({
    openTitles: new Map(),
    closedTitles: new Map(),
    milestones: new Set(),
    statedCriteria: STATED,
    namedIssues: new Map(issues),
  });

  test("a Blocks #N becomes an edge with the existing issue on the blocked end", () => {
    const rows = parseDecompositionPlan(plan6(TILE)).rows;
    const p = planDecomposition(rows, live([[77, "open"], [2070, "open"], [2071, "open"]]), "p.md", "## C");
    expect(p.reading, p.unmeasuredReasons.join("; ")).toBe("MEASURED");
    expect(p.edges).toEqual([
      { blocked: "admin shows one uniform tile per module", blocker: "#77" },
      { blocked: "#2070", blocker: "admin shows one uniform tile per module" },
      { blocked: "#2071", blocker: "admin shows one uniform tile per module" },
    ]);
  });

  test("an unknown #N is refused by number, in either column, with the rest of the plan still reported", () => {
    const rows = parseDecompositionPlan(
      plan6(
        "| CRC-C2 | admin shows one uniform tile per module | lib/a.ts | Phase 9 | #999 | #2070, #998 |",
      ),
    ).rows;
    const p = planDecomposition(rows, live([[2070, "open"]]), "p.md", "## C");
    expect(p.reading).toBe("UNMEASURED");
    const said = p.unmeasuredReasons.join("\n");
    expect(said).toContain("blocked by #999, which is not an issue in this repository");
    expect(said).toContain("blocks #998, which is not an issue in this repository");
    expect(said, "a known number was refused").not.toContain("#2070,");
    expect(said, "the other refusal was swallowed").toContain('milestone "Phase 9" does not exist');
  });

  test("a closed #N in Blocks is refused: a finished issue cannot wait on a new row", () => {
    const rows = parseDecompositionPlan(plan6("| CRC-C2 | admin shows one uniform tile per module | lib/a.ts | — | — | #2070 |")).rows;
    const p = planDecomposition(rows, live([[2070, "closed"]]), "p.md", "## C");
    expect(p.reading).toBe("UNMEASURED");
    expect(p.unmeasuredReasons.join(" ")).toContain("blocks #2070, which is closed");
  });

  test("a closed #N in Blocked by is accepted, as a row whose title only a closed issue holds is (SC-2738)", () => {
    const rows = parseDecompositionPlan(plan6("| CRC-C2 | admin shows one uniform tile per module | lib/a.ts | — | #77 | |")).rows;
    const p = planDecomposition(rows, live([[77, "closed"]]), "p.md", "## C");
    expect(p.reading, p.unmeasuredReasons.join("; ")).toBe("MEASURED");
    expect(p.edges).toEqual([{ blocked: "admin shows one uniform tile per module", blocker: "#77" }]);
  });

  /** A fake tracker recording what reached it. */
  function tracker(issues: [number, "open" | "closed"][]) {
    const calls: string[] = [];
    const asked: number[][] = [];
    let next = 2000;
    const api: DecomposeGitHub = {
      openTitles: async () => new Map(),
      closedTitles: async () => new Map(),
      milestones: async () => new Set(),
      issueStates: async (_repo, numbers) => {
        asked.push([...numbers]);
        const known = new Map(issues);
        return new Map(numbers.filter(n => known.has(n)).map(n => [n, known.get(n)!] as const));
      },
      blockedBy: async () => [],
      create: async (_repo, issue) => {
        const n = next++;
        calls.push(`create #${n} "${issue.title}"`);
        return n;
      },
      addBlockedBy: async (_repo, blocked, blocker) => {
        calls.push(`edge #${blocked} blocked by #${blocker}`);
      },
    };
    return { api, calls, asked };
  }

  async function decompose(text: string, api: DecomposeGitHub, extra: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), "rg-2339-"));
    const said: string[] = [];
    const real = { log: console.log, error: console.error };
    console.log = (...a: unknown[]) => void said.push(a.join(" "));
    console.error = (...a: unknown[]) => void said.push(a.join(" "));
    try {
      const p = join(dir, "plan.md");
      writeFileSync(p, text);
      const code = await planIssuesMain(["--decompose", p, "--repo", "o/r", ...extra], undefined as never, api, undefined as never, undefined as never, NO_BOARD);
      return { code, said: said.join("\n") };
    } finally {
      console.log = real.log;
      console.error = real.error;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a dry run prints both directions, and reads only the numbers the plan names", async () => {
    const { api, calls, asked } = tracker([[77, "open"], [2070, "open"], [2071, "open"]]);
    const r = await decompose(plan6(TILE), api);
    expect(r.code, r.said).toBe(0);
    expect(r.said).toContain('order   "admin shows one uniform tile per module" blocked by #77');
    expect(r.said).toContain('order   #2070 blocked by "admin shows one uniform tile per module"');
    expect(r.said).toContain('order   #2071 blocked by "admin shows one uniform tile per module"');
    expect(asked).toEqual([[77, 2070, 2071]]);
    expect(calls, "a dry run reached GitHub").toEqual([]);
  });

  test("--write creates both edges, the Blocks one with the existing issue blocked", async () => {
    const { api, calls } = tracker([[77, "open"], [2070, "open"], [2071, "open"]]);
    const r = await decompose(plan6(TILE), api, ["--write"]);
    expect(r.code, r.said).toBe(0);
    expect(calls).toEqual([
      'create #2000 "admin shows one uniform tile per module"',
      "edge #2000 blocked by #77",
      "edge #2070 blocked by #2000",
      "edge #2071 blocked by #2000",
    ]);
  });

  test("an unknown #N refuses the dry run by number and creates nothing", async () => {
    const { api, calls } = tracker([[2070, "open"]]);
    const r = await decompose(plan6(TILE), api, ["--write"]);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(calls).toEqual([]);
    expect(r.said).toContain("blocked by #77, which is not an issue in this repository");
    expect(r.said).toContain("blocks #2071, which is not an issue in this repository");
  });

  test("a plan naming no #N never asks the tracker about numbers", async () => {
    const { api, asked } = tracker([]);
    const r = await decompose(plan("| CRC-C2 | an outcome long enough to pass | lib/a.ts | — | — |"), api);
    expect(r.code, r.said).toBe(0);
    expect(asked).toEqual([]);
  });
});

// #2921: the predicate the closing-references audit refuses on. The audit's
// own cases (test/audit-closing-references.test.ts) claim the criterion.
describe("#2921: an ADR is refused for merge only while it says proposed and carries a plan", () => {
  const TABLE = "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|\n";
  const doc = (frontmatter: string, body: string) => `---\n${frontmatter}\n---\n\n# ADR\n\n${body}`;

  test("#3827: a plan header shown inside a fenced block is quoted text, not a plan", () => {
    const fenced = "Example shape:\n\n```md\n" + TABLE + "```\n";
    expect(hasPlanTable(doc("status: proposed", fenced))).toBe(false);
    expect(proposedWithPlan(doc("status: proposed", fenced))).toBe(false);
    // the same header outside a fence still counts, so the fence is what changed the answer
    expect(hasPlanTable(doc("status: proposed", TABLE))).toBe(true);
    // a real table beside a fenced example is still a plan
    expect(proposedWithPlan(doc("status: proposed", fenced + "\n" + TABLE))).toBe(true);
  });

  test("proposed with a Decomposition table, in any YAML spelling of the status", () => {
    for (const status of ["proposed", '"proposed"', "'Proposed'", "PROPOSED"]) {
      expect(proposedWithPlan(doc(`status: ${status}`, TABLE)), status).toBe(true);
    }
  });

  test("a trailing YAML comment is not part of the status, inside quotes it is", () => {
    expect(proposedWithPlan(doc("status: proposed  # awaiting the owner", TABLE))).toBe(true);
    expect(proposedWithPlan(doc('status: "proposed" # quoted, then a comment', TABLE))).toBe(true);
    expect(proposedWithPlan(doc('status: "proposed # not a comment"', TABLE))).toBe(false);
    // Review of #2945: an unclosed quote is malformed, and it is still refused.
    expect(proposedWithPlan(doc("status: 'proposed", TABLE))).toBe(true);
    expect(proposedWithPlan(doc('status: "proposed', TABLE))).toBe(true);
  });

  test("a header the parser does not read as a plan is not a plan", () => {
    expect(proposedWithPlan(doc("status: proposed", "| Criterion | Outcome | Notes |\n|---|---|---|\n"))).toBe(false);
  });

  test("any other status, no table, or a status only the body states, is not refused", () => {
    expect(proposedWithPlan(doc("status: accepted", TABLE))).toBe(false);
    expect(proposedWithPlan(doc("status: superseded", TABLE))).toBe(false);
    expect(proposedWithPlan(doc("status: proposed", "No plan here."))).toBe(false);
    expect(proposedWithPlan(`# ADR\n\nstatus: proposed\n\n${TABLE}`), "a body line is not frontmatter").toBe(false);
  });
});

/**
 * #2953: a closed issue the plan itself filed is finished work. The plan files
 * as the workflow bot (association NONE), so the #2009 trusted-author rule
 * alone dropped every closed planned issue, and a re-run of the plan, such as
 * an ADR amendment, planned their rows as `create` again. ADR-029's #2930,
 * #2931 and #2932 were three of them.
 */
describe("#2953: a closed issue the plan filed counts as finished work, and nothing else new does", () => {
  const planned = `## What must become true\n\nx\n\n---\n\n${PLANNED_ISSUE_FOOTER}docs/adr/ADR-029.md\` from a reviewed plan.\n`;
  const bot = { author_association: "NONE", user_login: PLAN_BOT_LOGIN, user_type: "Bot" };

  test("completed, by the workflow bot, carrying the planned-issue footer: counts", () => {
    expect(closedIssueCounts({ ...bot, state_reason: "completed", body: planned })).toBe(true);
  });

  test("the same issue closed as not planned or duplicate does not count", () => {
    for (const r of ["not_planned", "duplicate", null]) {
      expect(closedIssueCounts({ ...bot, state_reason: r, body: planned }), String(r)).toBe(false);
    }
  });

  test("the bot without the footer, the footer without the bot, and the footer mid-line do not count", () => {
    // The pinned status issue is the bot's too, and its text is rebuilt from titles anybody can write.
    expect(closedIssueCounts({ ...bot, state_reason: "completed", body: "Where we are\n\n- a title" })).toBe(false);
    expect(closedIssueCounts({ ...bot, state_reason: "completed", body: null })).toBe(false);
    // A stranger who copies the footer into an issue of their own.
    expect(closedIssueCounts({ author_association: "NONE", user_login: "someone", user_type: "User", state_reason: "completed", body: planned })).toBe(false);
    expect(closedIssueCounts({ ...bot, user_type: "User", state_reason: "completed", body: planned })).toBe(false);
    expect(closedIssueCounts({ ...bot, state_reason: "completed", body: `see ${PLANNED_ISSUE_FOOTER}x` })).toBe(false);
  });

  // #2905: the criterion-successor bot's issues are the workflow bot's too.
  const successor = `${SUCCESSOR_ISSUE_MARKER} when #3427 closed. CRC-M15 is still unticked.\n\n## What must become true\n\n> x\n`;

  test("#2905: completed, by the workflow bot, opening with the criterion-successor marker: counts", () => {
    expect(closedIssueCounts({ ...bot, state_reason: "completed", body: successor })).toBe(true);
    expect(trustedAuthored({ association: "NONE", login: PLAN_BOT_LOGIN, type: "Bot", body: successor })).toBe(true);
  });

  test("#2905: the marker by dependabot, by a NONE user, mid-body, or on a not-planned close does not count", () => {
    expect(closedIssueCounts({ author_association: "NONE", user_login: "dependabot[bot]", user_type: "Bot", state_reason: "completed", body: successor })).toBe(false);
    expect(closedIssueCounts({ author_association: "NONE", user_login: "someone", user_type: "User", state_reason: "completed", body: successor })).toBe(false);
    expect(closedIssueCounts({ ...bot, user_type: "User", state_reason: "completed", body: successor })).toBe(false);
    expect(closedIssueCounts({ ...bot, state_reason: "completed", body: `Where we are\n\n${successor}` })).toBe(false);
    expect(closedIssueCounts({ ...bot, state_reason: "not_planned", body: successor })).toBe(false);
  });

  test("#2905: one decider — an owner is trusted, a bare NONE user and a null body are not", () => {
    expect(trustedAuthored({ association: "OWNER", login: "hornjason", type: "User", body: null })).toBe(true);
    expect(trustedAuthored({ association: "NONE", login: "someone", type: "User", body: planned })).toBe(false);
    expect(trustedAuthored({ association: "NONE", login: PLAN_BOT_LOGIN, type: "Bot", body: null })).toBe(false);
  });

  // The agreement with lib/github.ts's WORKFLOW_BOT_LOGIN is asserted in
  // test/plan-issues.test.ts: the SC-2602 battery copies THIS file and
  // rewrites only its three relative imports.
});

/**
 * #2955: an ADR's plan table and its status are read one way by every reader.
 * GFM renders a table row indented by up to three spaces and reads four, or a
 * tab, as a code block. So the merge refusal, the parser, the growth check and
 * the table test all find a table indented by one to three spaces, and none
 * finds one indented by four. A status outside the known set is UNMEASURED and
 * keeps its value: never "not proposed", "not accepted" or "no status".
 */
describe("#2955: every reader finds the same Decomposition table and reads the same status", () => {
  const ROW = "| SC-9955 | An indented table still places its one row | lib/x.ts | — | — |";
  const table = (indent: string, rows = [ROW]) => [...HEAD, ...rows].map(l => indent + l).join("\n");
  const doc = (status: string, body: string) => `---\nstatus: ${status}\n---\n\n# ADR\n\n## Decomposition\n\n${body}\n`;

  test("a table indented by one to three spaces is refused while proposed, parsed, and placed on acceptance", () => {
    for (const n of [0, 1, 2, 3]) {
      const t = table(" ".repeat(n));
      expect(proposedWithPlan(doc("proposed", t)), `${n} spaces`).toBe(true);
      expect(hasDecompositionTable(doc("accepted", t)), `${n} spaces`).toBe(true);
      const parsed = parseDecompositionPlan(doc("accepted", t));
      expect(parsed.reading, `${n} spaces: ${parsed.unmeasuredReasons.join("; ")}`).toBe("MEASURED");
      expect(parsed.rows.map(r => r.criterion), `${n} spaces`).toEqual(["SC-9955"]);
      const placed = adrPlacement(doc("proposed", t), doc("accepted", t));
      expect(placed.kind, `${n} spaces`).toBe("accepted");
      expect(placed.rows.map(r => r.criterion), `${n} spaces`).toEqual(["SC-9955"]);
      // The growth check reads the same table: an indented row added after acceptance is placed.
      const grew = adrPlacement(doc("accepted", table(" ".repeat(n), [])), doc("accepted", t));
      expect(grew.kind, `${n} spaces`).toBe("grew");
      expect(grew.rows.map(r => r.criterion), `${n} spaces`).toEqual(["SC-9955"]);
    }
  });

  test("four spaces or a tab is a code block: no reader finds a table", () => {
    for (const indent of ["    ", "\t"]) {
      const t = table(indent);
      expect(proposedWithPlan(doc("proposed", t)), JSON.stringify(indent)).toBe(false);
      expect(hasDecompositionTable(doc("accepted", t)), JSON.stringify(indent)).toBe(false);
      expect(parseDecompositionPlan(doc("accepted", t)).rows).toEqual([]);
      expect(adrPlacement(doc("proposed", t), doc("accepted", t)).rows).toEqual([]);
    }
  });

  test("each known status reads as itself, in any YAML spelling, and the set is exactly five", () => {
    expect([...ADR_STATUSES]).toEqual(["proposed", "accepted", "superseded", "deprecated", "rejected"]);
    for (const s of ADR_STATUSES) {
      expect(adrStatus(doc(s, "x")), s).toBe(s);
      expect(adrStatus(doc(`"${s.toUpperCase()}"  # a comment`, "x")), s).toBe(s);
    }
    expect(adrStatus("# no frontmatter\n\nstatus: accepted\n"), "a body line is not a status").toEqual({ unmeasured: null });
  });

  test("a status outside the known set is UNMEASURED, keeps its value, and is neither proposed nor accepted", () => {
    for (const value of ["acepted", "accepted, revised", "draft", '"proposed # not a comment"', ""]) {
      const s = adrStatus(doc(value, table("")));
      const read = value.startsWith('"') ? value.slice(1, -1) : value;
      expect(s, JSON.stringify(value)).toEqual({ unmeasured: read });
      expect(proposedWithPlan(doc(value, table(""))), JSON.stringify(value)).toBe(false);
      expect(newlyAccepted(doc("proposed", table("")), doc(value, table(""))), JSON.stringify(value)).toBe(false);
    }
  });

  test("review of #2959: a frontmatter with no `status:` key is UNMEASURED, so `Status:` and `staus:` are never read as no status", () => {
    for (const key of ["Status", "staus", "doc-type"]) {
      const text = `---\n${key}: accepted\n---\n\n# ADR\n\n${table("")}\n`;
      expect(adrStatus(text), key).toEqual({ unmeasured: null });
      expect(adrStatusRefusal(text) ?? "", key).toContain("declares no `status:` key");
      expect(adrPlacement(null, text).kind, key).toBe("unmeasured");
    }
    // An unclosed frontmatter with no key is the same. Round 2: so is a text
    // whose first line opens no frontmatter, body-only or with a blank line first.
    expect(adrStatus("---\ndoc-type: adr\n\n# ADR\n")).toEqual({ unmeasured: null, unclosed: true });
    for (const text of [`# ADR\n\nstatus: accepted\n\n${table("")}\n`, `\n---\nstatus: proposed\n---\n\n${table("")}\n`]) {
      expect(adrStatus(text), JSON.stringify(text.slice(0, 20))).toEqual({ unmeasured: null });
      expect(proposedWithPlan(text)).toBe(false);
      expect(adrPlacement(null, text).kind).toBe("unmeasured");
    }
  });

  test("an ADR whose status is UNMEASURED places nothing and says why, naming the value", () => {
    const p = adrPlacement(doc("proposed", table("")), doc("acepted", table("")));
    expect(p.kind).toBe("unmeasured");
    expect(p.rows).toEqual([]);
    expect(p.kind === "unmeasured" ? p.why : "").toContain('"acepted"');
    // An edit to an ADR whose status was already unreadable is unmeasured too.
    expect(adrPlacement(doc("acepted", table("")), doc("acepted", table("")) + "\nA paragraph added.\n").kind).toBe("unmeasured");
    // Review of #2959: one the change did not touch places nothing and refuses nothing.
    expect(adrPlacement(doc("acepted", table("")), doc("acepted", table("")))).toEqual({ kind: "none", rows: [] });
    // Control: an unreadable status BEFORE the change does not stop this change accepting it.
    expect(adrPlacement(doc("acepted", table("")), doc("accepted", table(""))).kind).toBe("accepted");
  });

  test("every ADR in this repository declares a known status, so none is refused by this change", () => {
    const dir = join(import.meta.dir, "..", "docs", "adr");
    const names = readdirSync(dir).filter(n => /^ADR-.*\.md$/.test(n));
    expect(names.length, "no ADRs listed, so this case measured nothing").toBeGreaterThan(20);
    const unread = names.filter(n => {
      const s = adrStatus(readFileSync(join(dir, n), "utf-8"));
      return s === null || typeof s === "object";
    });
    expect(unread).toEqual([]);
  });
});

/**
 * #2964: two ways a file in `docs/adr/` was still misread after #2955.
 * A frontmatter that never closes was read into the body, so a body line could
 * file a plan. And every markdown file there was an ADR, so a plain index note
 * with no frontmatter was refused for having no `status:` key. One rule,
 * `isAdrDocument`, tells an ADR from a note, and `adrStatusRefusal` (which
 * both readers call) asks it first.
 */
describe("#2964: an unclosed frontmatter is UNMEASURED, and a note in docs/adr is not an ADR", () => {
  const TABLE = [...HEAD, "| SC-9964 | A row a body line must not place | lib/x.ts | — | — |"].join("\n");
  const unclosed = `---\n# ADR\n\nstatus: accepted\n\n${TABLE}\n`;
  const note = "# Decisions\n\nAn index of this folder.\n\n- ADR-001: the first decision\n";

  test("a frontmatter with no closing fence reads UNMEASURED, not the status a body line states", () => {
    expect(adrStatus(unclosed)).toMatchObject({ unmeasured: null, unclosed: true });
    // `----` is not a closing fence either.
    expect(adrStatus("---\ndoc-type: adr\n----\nstatus: accepted\n")).toMatchObject({ unmeasured: null, unclosed: true, brokenAt: "----" });
    expect(adrStatusRefusal(unclosed) ?? "").toContain("never closes");
    const p = adrPlacement(null, unclosed);
    expect(p.kind).toBe("unmeasured");
    expect(p.rows).toEqual([]);
    // Control: the same text with the fence closed reads its status.
    expect(adrStatus(unclosed.replace("---\n# ADR", "---\nstatus: accepted\n---\n# ADR"))).toBe("accepted");
  });

  // Review round 1: a later `---` in the body, a horizontal rule as ADR-001
  // and ADR-002 carry, was taken as the close of a frontmatter whose own
  // close was mistyped, so the body's status filed the plan.
  test("round 1: a body `---` rule does not close a frontmatter broken by a line that is not YAML", () => {
    const broken = `---\ndoc-type: adr\n----\n# ADR\n\nstatus: accepted\n\n---\n\n${TABLE}\n`;
    expect(adrStatus(broken)).toEqual({ unmeasured: null, unclosed: true, brokenAt: "----" });
    expect(adrStatusRefusal(broken) ?? "").toContain("never closes");
    expect(adrStatusRefusal(broken) ?? "").toContain("`----`");
    expect(adrPlacement(null, broken)).toMatchObject({ kind: "unmeasured", rows: [] });
    // Control: a closed frontmatter with a body rule and a body status reads its own.
    expect(adrStatus("---\nstatus: accepted\n---\n# ADR\n\n---\n\nstatus: proposed\n")).toBe("accepted");
  });

  // Round 2: a sequence item at column 0 under its key, and a quoted key
  // holding a colon, are YAML; read as breaks, a well-formed accepted ADR was
  // refused as never closing and its plan was never placed.
  test("round 2: a column-0 list item and a quoted key with a colon are YAML, so the frontmatter closes", () => {
    for (const fm of ["tags:\n- adr\n- board", "tags:\n-\n- adr", '"a:b": c', "'x:y': z"]) {
      const text = `---\ndoc-type: adr\nstatus: accepted\n${fm}\n---\n\n# ADR\n\n${TABLE}\n`;
      expect(adrStatus(text), fm).toBe("accepted");
      expect(adrStatusRefusal(text), fm).toBeNull();
      expect(adrPlacement(null, text).kind, fm).toBe("accepted");
    }
    // Control: `----` and `--- x` still break it.
    for (const bad of ["----", "--- x"]) {
      expect(adrStatus(`---\ndoc-type: adr\n${bad}\nstatus: accepted\n`), bad).toMatchObject({ unclosed: true, brokenAt: bad });
    }
  });

  test("round 1: a frontmatter after a blank first line is an ADR, so its unreadable status is still refused", () => {
    const text = "\n---\ndoc-type: adr\nstatus: accpeted\n---\n\n# ADR\n\nNo plan.\n";
    expect(isAdrDocument(text)).toBe(true);
    expect(adrStatusRefusal(text)).not.toBeNull();
    expect(adrPlacement(null, text).kind).toBe("unmeasured");
  });

  test("a file with no frontmatter on its first line and no Decomposition table is a note: neither refused nor placed", () => {
    expect(isAdrDocument(note)).toBe(false);
    expect(adrStatusRefusal(note)).toBeNull();
    expect(adrPlacement(null, note)).toEqual({ kind: "none", rows: [] });
    expect(adrPlacement(note, note + "\n- ADR-002: the second\n")).toEqual({ kind: "none", rows: [] });
    expect(proposedWithPlan(note)).toBe(false);
  });

  test("a frontmatter on the first line, or a Decomposition table, makes it an ADR, whose unreadable status is still refused", () => {
    const frontmatterOnly = "---\ndoc-type: adr\n---\n\n# ADR\n\nNo plan.\n";
    const tableOnly = `# ADR\n\nStatus: accepted\n\n${TABLE}\n`;
    for (const [label, text] of [["frontmatter, no table", frontmatterOnly], ["table, no frontmatter", tableOnly], ["unclosed", unclosed]] as const) {
      expect(isAdrDocument(text), label).toBe(true);
      expect(adrStatusRefusal(text), label).not.toBeNull();
      expect(adrPlacement(null, text).kind, label).toBe("unmeasured");
    }
  });
});

/**
 * #2992: `adrStatus` returns a known status or an UNMEASURED one, and a reader
 * could still compare its result with one literal: it typechecked, and an
 * unreadable status then read as "not accepted". `lib/spec-deps.ts` did that,
 * so an ADR whose status no reader can read was skipped with no word. Every
 * reader now goes through `matchAdrStatus`, whose `unmeasured` arm is
 * required, and the census below fails while any such comparison exists under
 * `lib/` or `scripts/`.
 */
describe("#2992: every reader of an ADR's status handles the unknown case on its own branch", () => {
  const doc = (status: string) => `---\nstatus: ${status}\n---\n\n# ADR\n`;

  /**
   * Each place in `source` where `adrStatus`'s result is compared with a
   * string literal, read from the syntax tree (`lib/ts-ast.ts`), so neither a
   * parenthesis, a line break nor the order of the operands is a spelling to
   * keep current (review round 1 of #3020; #968 says why a regex cannot).
   *
   * - A call is `adrStatus(…)`, a local name imported for it, a local name
   *   bound to the function itself (`const f = idc.adrStatus`, `const {
   *   adrStatus: st } = idc`), or a member call `<x>.adrStatus(…)`, as
   *   through a namespace import (#3015; review round 2 of #3020).
   * - A comparison is `===`, `!==`, `==` or `!=` with a string literal, or a
   *   template with nothing interpolated, on the other side; or a `switch`
   *   with such a `case` of its own (#3015). `typeof` compares the result's
   *   type, not the status, so it is not one.
   * - The result counts where it stands, through `??`, `||`, `&&`, either
   *   branch of a conditional or an optional chain, and through a name a
   *   declaration or an assignment binds it to: every comparison of that name
   *   inside the binding's scope (the block of a `const` or `let`, the
   *   function of a `var` or an assignment), before or after the binding in
   *   the text, since a loop or a closure runs it after (review round 2 of
   *   #3020), unless a nearer parameter, declaration, loop variable or caught
   *   error of the same name shadows it.
   * - Not followed: a result passed into a function's parameter, returned
   *   from a function, or stored in an object or array. Following values
   *   across functions is a different reading than this census takes.
   *
   * `calls` counts the call sites read, so a scan that saw none is visible. A
   * source that does not parse is one line, never clean.
   */
  /** The census's one line for a source it could not parse. */
  const UNPARSED = "does not parse, so its comparisons were not read";

  function adrStatusLiteralComparisons(source: string): { calls: number; comparisons: string[] } {
    if (!source.includes("adrStatus")) return { calls: 0, comparisons: [] };
    const parsed = parseTsModule(source);
    if (parsed === null) return { calls: 0, comparisons: [UNPARSED] };
    const { tree, js } = parsed;
    const parent = new Map<AstNode, AstNode>();
    const nodes: AstNode[] = [];
    const visit = (n: AstNode): void => {
      nodes.push(n);
      for (const v of Object.values(n)) {
        for (const c of Array.isArray(v) ? v : [v]) {
          if (c !== null && typeof c === "object" && typeof (c as AstNode).type === "string" && typeof (c as AstNode).start === "number") {
            parent.set(c as AstNode, n);
            visit(c as AstNode);
          }
        }
      }
    };
    visit(tree);
    const node = (v: unknown) => v as AstNode;
    const names = new Set(["adrStatus"]);
    for (const [local, b] of importBindings(tree)) if (b.imported === "adrStatus") names.add(local);
    /** Whether `n` names the function itself: a known name, or `<x>.adrStatus`. */
    const isFunctionRef = (n: AstNode | null | undefined): boolean =>
      !!n &&
      ((n.type === "Identifier" && names.has(String(n.name))) ||
        (n.type === "MemberExpression" && !n.computed && node(n.property).type === "Identifier" && node(n.property).name === "adrStatus"));
    // Review round 2 of #3020: a local alias of the function, assigned or
    // destructured, is a name too, followed until no new one appears.
    for (let size = -1; size !== names.size; ) {
      size = names.size;
      for (const n of nodes) {
        if (n.type !== "VariableDeclarator") continue;
        const id = node(n.id);
        if (id.type === "Identifier" && isFunctionRef(n.init as AstNode | null)) names.add(String(id.name));
        if (id.type === "ObjectPattern") {
          for (const p of id.properties as AstNode[]) {
            const key = node(p.key);
            if (p.type === "Property" && !p.computed && key?.type === "Identifier" && key.name === "adrStatus" && node(p.value).type === "Identifier") names.add(String(node(p.value).name));
          }
        }
      }
    }
    const isLiteral = (n: AstNode | null | undefined) =>
      !!n && ((n.type === "Literal" && typeof n.value === "string") || (n.type === "TemplateLiteral" && (n.expressions as unknown[]).length === 0));
    const isName = (n: AstNode | null | undefined, name: string) => n?.type === "Identifier" && n.name === name;
    const text = (n: AstNode) => js.slice(n.start, n.end);
    const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
    /**
     * The outermost expression `n`'s value flows into: through an optional
     * chain, `??`, `||` or `&&`, either branch of a conditional, or the last
     * of a sequence (review round 2 of #3020). Not through a conditional's
     * test, which decides a branch and is not its value.
     */
    const outer = (n: AstNode): AstNode => {
      let at = n;
      for (let up = parent.get(at); up; up = parent.get(at)) {
        const through =
          up.type === "ChainExpression" ||
          up.type === "LogicalExpression" ||
          (up.type === "ConditionalExpression" && up.test !== at) ||
          (up.type === "SequenceExpression" && (up.expressions as AstNode[]).at(-1) === at);
        if (!through) break;
        at = up;
      }
      return at;
    };
    /** The comparison with a literal that `n` stands in, or null. */
    const literalUse = (n: AstNode): string | null => {
      const at = outer(n);
      const up = parent.get(at);
      if (up?.type === "BinaryExpression" && ["===", "!==", "==", "!="].includes(String(up.operator))) {
        if (isLiteral(node(up.left === at ? up.right : up.left))) return text(up);
      }
      if (up?.type === "SwitchStatement" && up.discriminant === at) {
        const hit = (up.cases as AstNode[]).find(c => isLiteral(node(c.test)));
        if (hit) return `switch (${text(at)}) case ${text(node(hit.test))}`;
      }
      return null;
    };
    /** The nearest ancestor of `n` that `is` accepts, or the whole tree. */
    const enclosing = (n: AstNode, is: (k: AstNode) => boolean) => {
      let up = parent.get(n);
      while (up && !is(up)) up = parent.get(up);
      return up ?? tree;
    };
    const isBlock = (k: AstNode) => k.type === "BlockStatement" || k.type === "Program" || k.type === "StaticBlock";
    const isFunctionBody = (k: AstNode) => k.type === "Program" || (k.type === "BlockStatement" && FUNCTIONS.has(parent.get(k)?.type ?? ""));
    /** Whether the binding pattern `p` declares `name`, destructured or not. */
    const declares = (p: AstNode | null | undefined, name: string): boolean => {
      if (!p) return false;
      if (p.type === "Identifier") return p.name === name;
      if (p.type === "AssignmentPattern") return declares(node(p.left), name);
      if (p.type === "RestElement") return declares(node(p.argument), name);
      if (p.type === "ArrayPattern") return (p.elements as (AstNode | null)[]).some(e => declares(e, name));
      if (p.type === "ObjectPattern") return (p.properties as AstNode[]).some(q => declares(node(q.type === "Property" ? q.value : q.argument), name));
      return false;
    };
    const declarationDeclares = (d: AstNode | null | undefined, name: string) =>
      d?.type === "VariableDeclaration" && (d.declarations as AstNode[]).some(x => declares(node(x.id), name));
    /**
     * Whether a parameter, block declaration, loop variable or caught error
     * of `name` between `from` and `scope` shadows the binding (a loop
     * variable and a caught error: review round 2 of #3020).
     */
    const shadowed = (from: AstNode, scope: AstNode, name: string): boolean => {
      for (let up = parent.get(from); up && up !== scope; up = parent.get(up)) {
        if (FUNCTIONS.has(up.type) && (up.params as AstNode[]).some(p => declares(p, name))) return true;
        if (isBlock(up) && (up.body as AstNode[]).some(st => declarationDeclares(st, name))) return true;
        if ((up.type === "ForOfStatement" || up.type === "ForInStatement") && declarationDeclares(node(up.left), name)) return true;
        if (up.type === "ForStatement" && declarationDeclares(node(up.init), name)) return true;
        if (up.type === "CatchClause" && declares(node(up.param), name)) return true;
      }
      return false;
    };
    const out: string[] = [];
    let calls = 0;
    for (const call of nodes) {
      if (call.type !== "CallExpression") continue;
      if (!isFunctionRef(node(call.callee))) continue;
      calls++;
      const direct = literalUse(call);
      if (direct) out.push(direct);
      const at = outer(call);
      const up = parent.get(at);
      let bound: { name: string; scope: AstNode } | null = null;
      if (up?.type === "VariableDeclarator" && up.init === at && node(up.id).type === "Identifier") {
        bound = { name: String(node(up.id).name), scope: enclosing(up, parent.get(up)?.kind === "var" ? isFunctionBody : isBlock) };
      } else if (up?.type === "AssignmentExpression" && up.operator === "=" && up.right === at && node(up.left).type === "Identifier") {
        bound = { name: String(node(up.left).name), scope: enclosing(up, isFunctionBody) };
      }
      if (bound === null) continue;
      for (const n of nodes) {
        // Review round 2 of #3020: before the binding in the text is not before
        // it at run time (a loop, a closure, a hoisted function), so position
        // in the scope is not a filter.
        if (!isName(n, bound.name) || n.start < bound.scope.start || n.end > bound.scope.end) continue;
        const use = literalUse(n);
        if (use !== null && !shadowed(n, bound.scope, bound.name)) out.push(`${text(up!)} … ${use}`);
      }
    }
    return { calls, comparisons: out };
  }

  /** Every `.ts` file under `lib/` and `scripts/`, relative to the repository root. */
  function sources(): string[] {
    const root = join(import.meta.dir, "..");
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (rel.endsWith(".ts")) out.push(rel);
      }
    };
    walk("lib");
    walk("scripts");
    return out;
  }

  test("matchAdrStatus hands each known status to `status`, by name, and an unreadable one to `unmeasured`", () => {
    const arms = {
      status: (s: AdrStatusName) => `status ${s}`,
      unmeasured: (u: UnmeasuredAdrStatus) => `unmeasured ${JSON.stringify(u)}`,
    };
    for (const s of ADR_STATUSES) expect(matchAdrStatus(doc(s), arms), s).toBe(`status ${s}`);
    expect(matchAdrStatus(doc("acepted"), arms)).toBe('unmeasured {"unmeasured":"acepted"}');
    expect(matchAdrStatus("# no frontmatter\n\nstatus: accepted\n", arms)).toBe('unmeasured {"unmeasured":null}');
    expect(matchAdrStatus("---\nstatus: accepted\n", arms)).toBe('unmeasured {"unmeasured":null,"unclosed":true}');
  });

  test("the census sees a comparison in either order, across lines and through a const; typeof and another block are not one", () => {
    const flagged = [
      `for (const text of texts) {\n  if (adrStatus(text) !== "accepted" || !hasDecompositionTable(text)) continue;\n}`,
      `return adrStatus(t) === 'proposed';`,
      'return adrStatus(t) == `accepted`;',
      `return "accepted" === adrStatus(t);`,
      `return adrStatus(\n  text,\n) != "accepted";`,
      `const s = adrStatus(text);\nif (s === "accepted") go();`,
      `const s: AdrStatusName | UnmeasuredAdrStatus = adrStatus(text);\nreturn "proposed" !== s;`,
    ];
    const clean = [
      `const s = adrStatus(text);\nreturn typeof s === "string" ? a(s) : b(s);`,
      `return typeof adrStatus(t) === "string";`,
      `export function adrStatus(text: string): X {\n  return lines[0] === "---" ? a : b;\n}`,
      `return adrStatusRefusal(text) !== "x";`,
      `function f() {\n  const s = adrStatus(t);\n  return g(s);\n}\nconst h = (s: string) => s === "accepted";`,
    ];
    for (const src of flagged) expect(adrStatusLiteralComparisons(src).comparisons.filter(c => c !== UNPARSED).length, src).toBe(1);
    for (const src of clean) expect(adrStatusLiteralComparisons(src).comparisons, src).toEqual([]);
  });

  // #3015, from the round-1 review of #3010: a `switch` with a literal `case`
  // and a member call through a namespace import are the same comparison.
  test("the census sees a switch with a literal case and a member call; a typeof switch and a nested switch's case are not one", () => {
    const flagged = [
      `switch (adrStatus(t)) {\n  case "accepted":\n    return true;\n  default:\n    return false;\n}`,
      `const s = adrStatus(text);\nswitch (s) {\n  case 'proposed': return 1;\n}`,
      `if (idc.adrStatus(text) === "proposed") go();`,
      `return "accepted" !== idc.adrStatus(t);`,
      `const s = idc.adrStatus(text);\nif (s === "accepted") go();`,
      `switch (idc.adrStatus(t)) { case \`accepted\`: return 1; }`,
    ];
    const clean = [
      `switch (typeof adrStatus(t)) {\n  case "string": return a();\n}`,
      `switch (adrStatus(t)) {\n  default:\n    switch (k) { case "x": return 1; }\n}`,
      `return typeof idc.adrStatus(t) === "string";`,
      `return idc.adrStatusRefusal(text) !== "x";`,
      `const s = idc.adrStatus(text);\nreturn typeof s === "string" ? a(s) : b(s);`,
    ];
    for (const src of flagged) expect(adrStatusLiteralComparisons(src).comparisons.filter(c => c !== UNPARSED).length, src).toBe(1);
    for (const src of clean) {
      const read = adrStatusLiteralComparisons(src);
      expect(read.calls, `the census read no call in: ${src}`).toBe(src.includes("Refusal") ? 0 : 1);
      expect(read.comparisons, src).toEqual([]);
    }
  });

  // Review round 1 of #3020: the census reads the syntax tree, so a parenthesis,
  // a later assignment or an imported alias is not a spelling it can miss.
  test("the census sees an assignment, a parenthesised call or literal, and an alias; shadowing is not one", () => {
    const flagged = [
      `let s: AdrStatusName | UnmeasuredAdrStatus;\ns = adrStatus(text);\nif (s === "accepted") go();`,
      `if ((adrStatus(t)) === "accepted") go();`,
      `if (adrStatus(text) === ("accepted")) go();`,
      `let s;\nif (x) {\n  s = adrStatus(t);\n}\nif (s !== "accepted") return;`,
      `import { adrStatus as st } from "./issue-decomposition";\nif (st(t) === "accepted") go();`,
      `if (idc?.adrStatus(text) === "proposed") go();`,
    ];
    const clean = [
      `let s;\ns = adrStatus(t);\nuse(s);\nconst h = (s: string) => s === "accepted";`,
      `function f() {\n  const s = adrStatus(t);\n  if (x) {\n    const s = other();\n    if (s === "accepted") go();\n  }\n  use(s);\n}`,
    ];
    for (const src of flagged) expect(adrStatusLiteralComparisons(src).comparisons.filter(c => c !== UNPARSED).length, src).toBe(1);
    for (const src of clean) {
      const read = adrStatusLiteralComparisons(src);
      expect(read.calls, `the census read no call in: ${src}`).toBe(1);
      expect(read.comparisons, src).toEqual([]);
    }
    // A source the census cannot parse is never read as clean.
    expect(adrStatusLiteralComparisons(`if (adrStatus(t) === `).comparisons).toEqual([UNPARSED]);
  });

  // Review round 2 of #3020. Source order is not run order, so a name that
  // holds the status is held to the rule everywhere in its scope; the status
  // flows through `??`, `||`, `&&` and either branch of a conditional; an
  // alias may be the function itself or destructured; and a loop variable or
  // a caught error shadows the name like a parameter does.
  test("the census follows the status through loops, closures, wrappers and aliases; a loop or catch binding shadows it", () => {
    const flagged = [
      `let s;\nwhile (more) {\n  if (s === "accepted") go();\n  s = adrStatus(next());\n}`,
      `let s: string | undefined;\nconst isAccepted = () => s === "accepted";\ns = adrStatus(t);`,
      `function check() {\n  return s === "accepted";\n}\nconst s = adrStatus(t);`,
      `let s = other();\nif (s === "accepted") go();\ns = adrStatus(t);\nuse(s);`,
      `const s = adrStatus(t) ?? "proposed";\nif (s === "accepted") go();`,
      `const s = cond ? adrStatus(t) : null;\nif (s === "accepted") go();`,
      `if ((adrStatus(t) || fallback) === "accepted") go();`,
      `import * as idc from "./issue-decomposition";\nconst { adrStatus: st } = idc;\nif (st(t) === "accepted") go();`,
      `const f = idc.adrStatus;\nif (f(t) === "accepted") go();`,
      `const s = (log(), adrStatus(t));\nif (s === "accepted") go();`,
    ];
    const clean = [
      `const s = adrStatus(t);\nfor (const s of xs) {\n  if (s === "x") go();\n}\nuse(s);`,
      `const s = adrStatus(t);\ntry {\n  go();\n} catch (s) {\n  if (s === "x") log();\n}\nuse(s);`,
      `const s = adrStatus(t);\nconst h = ({ s }: { s: string }) => s === "x";\nuse(s);`,
      `const label = adrStatus(t) ? "known" : "none";\nif (label === "known") go();`,
    ];
    for (const src of flagged) expect(adrStatusLiteralComparisons(src).comparisons.filter(c => c !== UNPARSED).length, src).toBe(1);
    for (const src of clean) {
      const read = adrStatusLiteralComparisons(src);
      expect(read.calls, `the census read no call in: ${src}`).toBe(1);
      expect(read.comparisons, src).toEqual([]);
    }
  });

  test("no reader under lib/ or scripts/ compares adrStatus's result with one literal", () => {
    const root = join(import.meta.dir, "..");
    const read = sources().map(f => ({ f, ...adrStatusLiteralComparisons(readFileSync(join(root, f), "utf-8")) }));
    expect(read.length, "no source listed, so this case measured nothing").toBeGreaterThan(100);
    expect(read.filter(r => r.calls > 0).map(r => r.f), "the census found no caller, so it measured nothing").toContain("lib/issue-decomposition.ts");
    expect(read.flatMap(r => r.comparisons.map(c => `${r.f}: ${c}`))).toEqual([]);
  });
});

/**
 * #2951: an accepted ADR's amendment that changes the Files cell of a row whose
 * outcome is unchanged is reported as its own kind, with the files it added and
 * dropped. It used to read as `grew` with no rows: placed nothing, said nothing.
 */
describe("#2951: adrPlacement reports a changed Files cell as its own kind", () => {
  const row = (files: string, outcome = "Placed work reaches its issue with the right file list") =>
    `| SC-9951 | ${outcome} | ${files} | — | — |`;
  const doc = (...rows: string[]) =>
    `---\nstatus: accepted\n---\n\n# ADR\n\n## Decomposition\n\n${[...HEAD, ...rows].join("\n")}\n`;

  test("a file added to an unchanged row is `amended`, naming the row, the file and the old set", () => {
    const p = adrPlacement(doc(row("`lib/a.ts`")), doc(row("`lib/a.ts`, `src/consumer-registry.ts`")));
    expect(p.kind).toBe("amended");
    expect(p.rows, "a changed Files cell is not a new row to place").toEqual([]);
    expect(p.amended).toEqual([
      {
        criterion: "SC-9951",
        outcome: "Placed work reaches its issue with the right file list",
        was: ["lib/a.ts"],
        now: ["lib/a.ts", "src/consumer-registry.ts"],
      },
    ]);
  });

  test("a dropped file and a reorder: dropped is reported, a reorder alone is nothing", () => {
    const dropped = adrPlacement(doc(row("`lib/a.ts`, `lib/b.ts`")), doc(row("`lib/a.ts`")));
    expect(dropped.kind).toBe("amended");
    expect(dropped.amended?.[0]?.now).toEqual(["lib/a.ts"]);
    const reordered = adrPlacement(doc(row("`lib/a.ts`, `lib/b.ts`")), doc(row("`lib/b.ts`, `lib/a.ts`")));
    expect(reordered.amended, "same set in another order is no drift").toBeUndefined();
  });

  test("a new row beside an amended one stays `grew`, and still reports the amendment", () => {
    const p = adrPlacement(
      doc(row("`lib/a.ts`")),
      doc(row("`lib/a.ts`, `lib/c.ts`"), row("`lib/n.ts`", "A second row nobody has placed yet at all")),
    );
    expect(p.kind).toBe("grew");
    expect(p.rows.map(r => r.outcome)).toEqual(["A second row nobody has placed yet at all"]);
    expect(p.amended?.map(a => a.criterion)).toEqual(["SC-9951"]);
  });

  test("a Files edit with a Criterion or Blocks edit on the same line stays `grew`", () => {
    const before = doc(row("`lib/a.ts`"));
    const crit = adrPlacement(before, doc(row("`lib/a.ts`, `lib/b.ts`").replace("SC-9951", "SC-9952")));
    expect(crit.kind).toBe("grew");
    expect(crit.amended).toBeUndefined();
    const blocksHead = [HEAD[0]!.replace(/\|\s*$/, "| Blocks |"), HEAD[1]! + "---|", ];
    const withBlocks = (files: string, blocks: string) =>
      `---\nstatus: accepted\n---\n\n# ADR\n\n## Decomposition\n\n${[...blocksHead, row(files).replace(/\|\s*$/, `| ${blocks} |`)].join("\n")}\n`;
    const b = adrPlacement(withBlocks("`lib/a.ts`", "#12"), withBlocks("`lib/a.ts`, `lib/b.ts`", "#13"));
    expect(b.kind).toBe("grew");
    expect(b.amended).toBeUndefined();
  });

  test("an edit to another cell stays `grew` with no rows, as before, and reports no amendment", () => {
    const before = doc(row("`lib/a.ts`"));
    const after = before.replace("| — | — |", "| Phase 2 | — |");
    const p = adrPlacement(before, after);
    expect(p.kind).toBe("grew");
    expect(p.rows).toEqual([]);
    expect(p.amended).toBeUndefined();
  });

  test("an unchanged table is `none`, and an ADR accepted by this change reports no amendment", () => {
    expect(adrPlacement(doc(row("`lib/a.ts`")), doc(row("`lib/a.ts`")))).toEqual({ kind: "none", rows: [] });
    const proposed = doc(row("`lib/a.ts`")).replace("accepted", "proposed");
    expect(adrPlacement(proposed, doc(row("`lib/z.ts`"))).kind).toBe("accepted");
  });
});

// #3557: the second writer of the "how we will know" sentence. A `needs: run` row
// asks for the run proof; every other kind keeps the test claim (the shared
// kind table for measurement and review is a follow-up).
describe("#3557: decomposedBody asks a needs: run row for the run proof, never a test claim", () => {
  const r: DecompositionRow = { criterion: "CRC-A1", outcome: "o", files: ["lib/a.ts"], milestone: null, blockedBy: [], line: 3 };
  const H = "## Criteria this serves";
  test("needs: run — run proof, no test claim", () => {
    const body = decomposedBody(r, H, "docs/adr/ADR-009.md", "run");
    expect(body).toContain("proved-by: run <date> <command>");
    expect(body).not.toContain("in a declaring position");
    expect(body).not.toContain("The tick comes from the test");
  });
  // #4178: the planned-issue writer shares NON_TEST_KINDS, so it shares the defect.
  test("#4178: a consumer's needs: run row does not name the recorder; a pre-PR artefact row does", () => {
    const consumer = decomposedBody({ ...r, criterion: "TST-1" }, H, "docs/adr/ADR-009.md", "run");
    expect(consumer).not.toContain("pre-pr-evidence-reading");
    expect(consumer).toContain("no rungate tool records this criterion's run yet");
    for (const id of ["CRC-A1", "CRC-A2"]) {
      const body = decomposedBody({ ...r, criterion: id }, H, "docs/adr/ADR-009.md", "run");
      expect(body).toContain(`bun scripts/pre-pr-evidence-reading.ts --criterion ${id} --record`);
    }
  });
  test("needs: measurement and needs: review — no test claim, no tick line", () => {
    for (const kind of ["measurement", "review"]) {
      const body = decomposedBody(r, H, "docs/adr/ADR-009.md", kind);
      expect(body).toContain(`needs: ${kind}`);
      expect(body).not.toContain("in a declaring position");
      expect(body).not.toContain("The tick comes from the test");
    }
  });
  test("a prototype key is not a kind: __proto__ and constructor keep the test claim", () => {
    for (const kind of ["__proto__", "constructor", "toString"]) {
      expect(decomposedBody(r, H, "docs/adr/ADR-009.md", kind)).toContain("A test names CRC-A1 in a declaring position");
    }
  });
  test("no kind keeps the test claim", () => {
    const body = decomposedBody(r, H, "docs/adr/ADR-009.md");
    expect(body).toContain("A test names CRC-A1 in a declaring position");
    expect(body).not.toContain("proved-by: run");
  });
  test("planDecomposition reads the kind from live.needs", () => {
    const live: LiveTracker = { openTitles: new Map(), closedTitles: new Map(), milestones: new Set(), statedCriteria: new Set(["CRC-A1"]), namedIssues: new Map(), needs: new Map([["CRC-A1", "run"]]) };
    const a = planDecomposition([r], live, "docs/adr/ADR-009.md", H).actions[0]!;
    expect(a.kind === "create" && a.body.includes("proved-by: run")).toBe(true);
  });
});

/**
 * #3488: `decompose` brings an open issue's "Files this will change" in line
 * with the row it was placed from, where #2951's `files-drift` only reports it.
 */
describe("#3488: decompose rewrites an open issue's Files list when its row's Files cell changed", () => {
  const OUTCOME = "plan-deps refuses a single-phase reading";
  // Not `declaredFiles`: a relative import here dies inside the mutant battery's scratch copy of this file.
  const readFilesOf = (body: string): string[] =>
    [...(body.match(/## Files this will change\n([\s\S]*?)(?=\n## |$)/)?.[1] ?? "").matchAll(/^- `([^`]+)`/gm)].map(m => m[1]!);
  const ROW = (files: string) => `| CRC-C2 | ${OUTCOME} | ${files} | Phase 3 | — |`;
  const OLD_FILES = ["lib/old-a.ts", "lib/old-b.ts"];
  const issueBody = (files: string[]) =>
    decomposedBody(
      { criterion: "CRC-C2", outcome: OUTCOME, files, milestone: "Phase 3", blockedBy: [], line: 1 },
      "## Criteria this serves",
      "plan.md",
    );

  /** A tracker holding one open issue, #1700, with `body`; every body write is recorded. */
  function tracker(body: string | null, over: Partial<DecomposeGitHub> = {}) {
    const writes: Array<{ number: number; body: string }> = [];
    const api: DecomposeGitHub = {
      openTitles: async () => new Map([[OUTCOME, 1700]]),
      closedTitles: async () => new Map(),
      milestones: async () => new Set(["Phase 3"]),
      blockedBy: async () => [],
      create: async () => {
        throw new Error("the row has an issue; nothing is created");
      },
      issueStates: async () => new Map(),
      addBlockedBy: async () => {},
      issueBody: async () => body,
      setBody: async (_repo, number, next) => void writes.push({ number, body: next }),
      ...over,
    };
    return { api, writes };
  }

  /** An accepted ADR, as the plans `decompose` is run against are. */
  const accepted = (text: string) => `---\nstatus: accepted\n---\n\n${text}`;

  /** `was`: the row's Files cell before this edit (#3488: only an amended row moves its issue's list). */
  async function decomposeWith(api: DecomposeGitHub, files: string, extra: string[] = [], was: string | null = OLD_FILES.join(", ")) {
    const dir = mkdtempSync(join(tmpdir(), "rg-decompose-3488-"));
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      seedSpecs(dir);
      const p = join(dir, "plan.md");
      writeFileSync(p, accepted(plan(ROW(files))));
      const wasArgs: string[] = [];
      if (was !== null) {
        writeFileSync(join(dir, "was.md"), accepted(plan(was.startsWith("|") ? was : ROW(was))));
        wasArgs.push("--was", join(dir, "was.md"));
      }
      const code = await planIssuesMain(
        ["--decompose", p, "--repo", "o/r", "--project-root", dir, ...wasArgs, ...extra],
        undefined as never,
        api, undefined as never, undefined as never, NO_BOARD,
      );
      return { code, out: out.join("\n") };
    } finally {
      console.log = log;
      console.error = err;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("rewriteFilesSection replaces the list and leaves every other section as it was", () => {
    const body = issueBody(OLD_FILES);
    const next = rewriteFilesSection(body, ["lib/new.ts", "test/new.test.ts"])!;
    expect(next).toContain("- `lib/new.ts`\n- `test/new.test.ts`\n");
    expect(next).not.toContain("old-a");
    // Everything outside the Files section is byte for byte what it was.
    const outside = (b: string) => b.replace(/## Files this will change\n[\s\S]*?(?=\n## )/, "");
    expect(outside(next)).toBe(outside(body));
    expect(readFilesOf(next)).toEqual(["lib/new.ts", "test/new.test.ts"]);
  });

  test("rewriteFilesSection keeps a fenced example inside the Files section, and filesSectionItems does not count it (#3488)", () => {
    const body = "## Files this will change\n\n- `x/old.ts`\n\n```md\n- `docs/example.md`\n\n```\n\n## Next\n\ny\n";
    expect(filesSectionItems(body)).toEqual(["x/old.ts"]);
    const next = rewriteFilesSection(body, ["a/b.ts"])!;
    expect(next).toContain("```md\n- `docs/example.md`\n\n```");
    expect(filesSectionItems(next)).toEqual(["a/b.ts"]);
  });

  test("rewriteFilesSection finds no section in a body without one, and ignores a fenced copy of the heading", () => {
    expect(rewriteFilesSection("## What must become true\n\nx\n", ["lib/a.ts"])).toBeNull();
    const fenced = "```\n## Files this will change\n- `lib/x.ts`\n```\n";
    expect(rewriteFilesSection(fenced, ["lib/a.ts"])).toBeNull();
  });

  test("rewriteFilesSection refuses an unclosed fence, reads a ### heading, and keeps a lone CR outside the section", () => {
    const body = issueBody(OLD_FILES);
    const open = body.replace("## Files this will change\n", "## Files this will change\n```\n");
    expect(rewriteFilesSection(open, ["lib/a.ts"])).toBeNull();
    const h3 = body.replace("## Files this will change", "### Files this will change");
    expect(readFilesOf(rewriteFilesSection(h3, ["lib/a.ts"])!.replace("### Files", "## Files"))).toEqual(["lib/a.ts"]);
    const cr = body.replace("## Criteria this serves", "## Criteria this serves\rstray");
    expect(rewriteFilesSection(cr, ["lib/a.ts"])!).toContain("serves\rstray");
  });

  test("a row whose only change is a root file still rewrites the list", async () => {
    const { api, writes } = tracker(issueBody(OLD_FILES));
    await decomposeWith(api, "lib/old-a.ts, lib/old-b.ts, AGENTS.md", ["--write"]);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.body).toContain("`AGENTS.md`");
  });

  test("a root file dropped from the row leaves the list, and one the body mentions elsewhere is still added", async () => {
    const withRoot = rewriteFilesSection(issueBody(OLD_FILES), [...OLD_FILES, "AGENTS.md"])!;
    const drop = tracker(withRoot);
    await decomposeWith(drop.api, OLD_FILES.join(", "), ["--write"], [...OLD_FILES, "AGENTS.md"].join(", "));
    expect(drop.writes).toHaveLength(1);
    expect(readFilesOf(drop.writes[0]!.body)).toEqual(OLD_FILES);
    const mention = issueBody(OLD_FILES).replace("## Criteria this serves", "## Criteria this serves\n`AGENTS.md` is named here");
    const add = tracker(mention);
    await decomposeWith(add.api, [...OLD_FILES, "AGENTS.md"].join(", "), ["--write"]);
    expect(add.writes).toHaveLength(1);
    expect(readFilesOf(add.writes[0]!.body)).toContain("AGENTS.md");
  });

  test("prose a person wrote inside the section survives a rewrite", () => {
    const body = issueBody(OLD_FILES).replace("- `lib/old-b.ts`", "- `lib/old-b.ts`\nAlso touches the generator; see #1234.");
    const next = rewriteFilesSection(body, ["lib/new.ts"])!;
    expect(next).toContain("Also touches the generator; see #1234.");
    expect(readFilesOf(next)).toEqual(["lib/new.ts"]);
  });

  test("a planned body whose template cannot be read is not called hand-written", async () => {
    const body = issueBody(OLD_FILES).replace("## How we will know", "## How we will know ");
    const { api, writes } = tracker(body);
    const { out } = await decomposeWith(api, "lib/new.ts", ["--write"]);
    expect(writes).toEqual([]);
    expect(out).toMatch(/template cannot be read/);
    expect(out).not.toMatch(/not one `decompose` filed/);
  });

  test("an issue whose author is not trusted is named, never written", async () => {
    const { api, writes } = tracker(issueBody(OLD_FILES), { issueTrusted: async () => false });
    const { out } = await decomposeWith(api, "lib/new.ts", ["--write"]);
    expect(writes).toEqual([]);
    expect(out).toMatch(/author is not one/);
  });

  test("--write: a changed Files cell rewrites the open issue's list, and the run says so", async () => {
    const { api, writes } = tracker(issueBody(OLD_FILES));
    const { code, out } = await decomposeWith(api, "lib/new.ts, lib/old-a.ts", ["--write"]);
    expect(code).toBe(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.number).toBe(1700);
    expect(readFilesOf(writes[0]!.body).sort()).toEqual(["lib/new.ts", "lib/old-a.ts"]);
    expect(out).toContain("#1700");
    expect(out).toMatch(/files\s+#1700/);
  });

  test("a path a maintainer hand-added survives --write when the row's Files cell did not change", async () => {
    const handAdded = rewriteFilesSection(issueBody(OLD_FILES), [...OLD_FILES, "docs/hand-added.md"])!;
    const { api, writes } = tracker(handAdded);
    const { code, out } = await decomposeWith(api, OLD_FILES.join(", "), ["--write"]);
    expect(code).toBe(0);
    expect(writes).toEqual([]);
    expect(out, "a list left alone is still named, never silent").toMatch(/#1700.*did not change its row's Files cell/);
    // An edit that amends the row still leaves that body alone: its list is
    // neither the row's earlier list nor its new one, so a re-run on the same
    // commit cannot take the hand-edit back out.
    const amended = tracker(handAdded);
    const again = await decomposeWith(amended.api, "lib/new.ts", ["--write"]);
    expect(amended.writes).toEqual([]);
    expect(again.out).toMatch(/#1700.*neither the row's earlier list nor its new one/);
    // The same row amendment DOES rewrite a body still showing the earlier list.
    const untouched = tracker(issueBody(OLD_FILES));
    await decomposeWith(untouched.api, "lib/new.ts", ["--write"]);
    expect(untouched.writes).toHaveLength(1);
  });

  test("a row whose Files cell changed together with its milestone still rewrites its issue's list", async () => {
    const { api, writes } = tracker(issueBody(OLD_FILES));
    const earlier = ROW(OLD_FILES.join(", ")).replace("Phase 3", "Phase 2");
    await decomposeWith(api, "lib/new.ts", ["--write"], earlier);
    expect(writes).toHaveLength(1);
    expect(readFilesOf(writes[0]!.body)).toEqual(["lib/new.ts"]);
  });

  test("a plan whose earlier text cannot be read rewrites nothing and says so", async () => {
    const { api, writes } = tracker(issueBody(OLD_FILES));
    const { code, out } = await decomposeWith(api, "lib/new.ts", ["--write"], null);
    expect(code).toBe(0);
    expect(writes).toEqual([]);
    expect(out).toMatch(/#1700.*earlier text|not rewritten/);
  });

  test("a dry run names the rewrite and writes nothing", async () => {
    const { api, writes } = tracker(issueBody(OLD_FILES));
    const { code, out } = await decomposeWith(api, "lib/new.ts");
    expect(code).toBe(0);
    expect(writes).toEqual([]);
    expect(out).toMatch(/files\s+#1700 would be rewritten/);
  });

  test("an issue filed from another plan is left alone and the run names both plans", async () => {
    const other = issueBody(OLD_FILES).replace("plan.md", "docs/adr/ADR-other.md");
    const { api, writes } = tracker(other);
    const { out } = await decomposeWith(api, "lib/new.ts", ["--write"]);
    expect(writes).toEqual([]);
    expect(out).toMatch(/not rewritten.*ADR-other\.md/);
  });

  test("rewriteFilesSection keeps CRLF, stops at the next heading, and a ``` info string does not close a fence", () => {
    const crlf = "## Files this will change\r\n\r\n- `lib/a.ts`\r\n\r\n## After\r\n\r\ntext\r\n";
    const out = rewriteFilesSection(crlf, ["lib/z.ts"])!;
    expect(out).toBe("## Files this will change\r\n\r\n- `lib/z.ts`\r\n\r\n## After\r\n\r\ntext\r\n");
    const tilde = "~~~\n## Files this will change\n~~~\n";
    expect(rewriteFilesSection(tilde, ["lib/z.ts"])).toBeNull();
    const info = "```\n```ts\n## Files this will change\n```\n";
    expect(rewriteFilesSection(info, ["lib/z.ts"])).toBeNull();
  });

  test("a list that already matches, in any order, is not written", async () => {
    const { api, writes } = tracker(issueBody(OLD_FILES));
    const { code } = await decomposeWith(api, "lib/old-b.ts, lib/old-a.ts", ["--write"]);
    expect(code).toBe(0);
    expect(writes).toEqual([]);
  });

  test("an issue that is not a planned one is left alone and the run says why", async () => {
    const hand = "## What must become true\n\nx\n\n## Files this will change\n\n- `lib/old-a.ts`\n";
    const { api, writes } = tracker(hand);
    const { code, out } = await decomposeWith(api, "lib/new.ts", ["--write"]);
    expect(code).toBe(0);
    expect(writes).toEqual([]);
    expect(out).toMatch(/#1700/);
    expect(out).toMatch(/not rewritten/);
  });

  test("a planned body with no Files section is named, never written", async () => {
    const body = issueBody(OLD_FILES).replace("## Files this will change", "## Files");
    const { api, writes } = tracker(body);
    const { out } = await decomposeWith(api, "lib/new.ts", ["--write"]);
    expect(writes).toEqual([]);
    expect(out).toMatch(/not rewritten/);
  });

  test("a body that cannot be read, or a write that fails, is a refusal, not a pass", async () => {
    const unread = tracker(null, { issueBody: async () => { throw new Error("HTTP 502"); } });
    const a = await decomposeWith(unread.api, "lib/new.ts", ["--write"]);
    expect(a.code).toBe(REFUSAL_EXIT);
    expect(a.out).toContain("HTTP 502");
    const failing = tracker(issueBody(OLD_FILES), { setBody: async () => { throw new Error("HTTP 403"); } });
    const b = await decomposeWith(failing.api, "lib/new.ts", ["--write"]);
    expect(b.code).toBe(REFUSAL_EXIT);
    expect(b.out).toContain("HTTP 403");
  });

  test("a dry run that cannot read the body refuses too", async () => {
    const unread = tracker(null, { issueBody: async () => { throw new Error("HTTP 502"); } });
    const r = await decomposeWith(unread.api, "lib/new.ts");
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.out).toContain("HTTP 502");
  });

  test("the live tracker reads a body, reads the author and writes through gh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-fakegh-3488-"));
    const log = join(dir, "calls.log");
    writeFileSync(
      join(dir, "gh"),
      `#!/bin/sh\necho "$@" >> "${log}"\ncat > /dev/null\ncase "$*" in\n  *'.body | @json'*) echo '"the body"';;\n  *author_association*) echo '["MEMBER","someone","User","text"]';;\nesac\n`,
      { mode: 0o755 },
    );
    const was = process.env.PATH;
    process.env.PATH = `${dir}:${was}`;
    try {
      expect(await LIVE_DECOMPOSE.issueBody!("o/r", 7)).toBe("the body");
      expect(await LIVE_DECOMPOSE.issueTrusted!("o/r", 7)).toBe(true);
      await LIVE_DECOMPOSE.setBody!("o/r", 7, "next");
      const calls = readFileSync(log, "utf-8");
      expect(calls).toContain("repos/o/r/issues/7");
      expect(calls).toContain("issue edit 7 --repo o/r --body-file -");
    } finally {
      process.env.PATH = was;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
