/**
 * Read a decomposition plan — step 4 of ADR-003.
 *
 * `plan-spec` turns a spec's Phase placement table into milestones and
 * `plan-deps` turns the order of those milestones into edges. Between them sits
 * the step nothing performed: turning ONE criterion into the RIGHT NUMBER of
 * issues. Measured on 2026-10-29, 42 of the 47 covered criteria sat at exactly
 * one issue — a 1:1 shape nobody chose, produced by hand one issue at a time.
 *
 * The judgement stays in a reviewed file in git. This reads that file; it
 * never decides how many issues a criterion deserves, and it never invents a
 * row. That is the same split `parseRepairPlan` uses, and it is why the
 * refusal below is the interesting half of this module.
 *
 * ## A row the parser cannot read is a rejection with a reason
 *
 * Never a row skipped. An unreadable row and an absent row produce the same
 * shorter list otherwise, and only one of them is a plan somebody can act on
 * (`.claude/rules/config-access.md`, *Silent Default Substitution*). Any
 * rejection makes the whole reading UNMEASURED: a plan that is partly
 * unreadable is not a plan that is partly done, and creating issues is not an
 * operation you want performed from half a table.
 *
 * ## Two of this repository's own rules are enforced here
 *
 * AGENTS.md rule 2 — an issue names the files it will change, and one that
 * cannot is not ready — and rule 3 — under ten files. Both are refusals at
 * plan time rather than findings at review time, because the point of the
 * plan file is that the shape is settled before anything is created.
 */

/** Criterion ids: `CRC-C2`, `SC-640`, `AR-20`. Same shape `parseRepairPlan` reads. */
const CRITERION = /\b[A-Z]+(?:-[A-Z]?\d+)+\b/g;

/** AGENTS.md rule 3. Google's distribution: ~90% of changes touch fewer than ten files. */
import { readFences } from "./markdown-fence";
import { PRE_PR_RULE_CRITERIA } from "./pre-pr-evidence";

export const MAX_FILES = 9;

/**
 * An outcome shorter than this is a title that says nothing, and it becomes
 * the issue's title verbatim. Chosen so "fix the parser" (16) passes and "wip"
 * does not — the bar is a sentence fragment, not a word.
 */
export const MIN_OUTCOME = 12;

export interface DecompositionRow {
  /** The criterion this issue proves. Several rows MAY name the same one — that is decomposition. */
  criterion: string;
  /** Becomes the issue title, verbatim. */
  outcome: string;
  /** Paths this issue will change. Never empty (rule 2), never over MAX_FILES (rule 3). */
  files: string[];
  /** Milestone title, or null for work that belongs to no phase. */
  milestone: string | null;
  /**
   * What must land first. A `#<n>` is an existing issue; anything else is
   * another row of THIS plan, held as that row's outcome. The cell may name
   * the row by its criterion id (#3149), which the parser replaces with the
   * outcome of every row serving that criterion, or by its outcome word for
   * word, as older plans do.
   */
  blockedBy: string[];
  /**
   * #2339: existing issues (`#<n>` only) that must wait on THIS row — the
   * optional sixth column, so a later plan can order an earlier plan's issues
   * behind its own work. Always set by the parser, `[]` when the table has no
   * Blocks column; optional only so a hand-built row need not spell it.
   */
  blocks?: string[];
  /** 1-indexed line of the row, for a message somebody can act on. */
  line: number;
}

export interface DecompositionReading {
  /** UNMEASURED FAILS. An empty row list from an unfound table is not a clean one. */
  reading: "MEASURED" | "UNMEASURED";
  unmeasuredReasons: string[];
  rows: DecompositionRow[];
  rejected: { line: number; text: string; why: string }[];
}

/**
 * The header the table must open with, so another table is never read as one.
 * Up to three leading spaces, as GFM renders a table row (#2955): `tableBody`
 * measured 0 to 3 render and 4 is a code block, and a header anchored at
 * column 0 missed an indented table in every reader while GitHub showed it.
 */
const HEADER = /^ {0,3}\|\s*Criterion\s*\|\s*Outcome\s*\|\s*Files\s*\|/;

/** An existing issue, as a cell names one. */
const ISSUE_REF = /^#\d+$/;

/**
 * Split a row on its UNESCAPED pipes, and turn `\|` back into `|`.
 *
 * `line.split("|")` read the escape as a separator, which made the refusal
 * message for an over-wide row a lie: it told the author to write `\|` and
 * the parser then produced the identical cell count and the identical
 * refusal, with nothing to distinguish the fixed plan from the broken one.
 * Found by the AI review of this change.
 *
 * Measured against `POST /markdown` with `mode=gfm` on 2026-10-30, because
 * the reviewer of a plan reads what GitHub RENDERS and this function reads
 * bytes — a disagreement is a plan somebody approved without seeing:
 *
 * | the row says | GFM renders |
 * |---|---|
 * | `an outcome with a \| pipe in it` | 5 cells, cell 2 holds a literal `\|` |
 * | `an outcome with a \| pipe in it` unescaped | 5 cells — split across two, and the row's LAST cell silently dropped |
 *
 * The second line is why `c.length !== 5` refuses rather than truncating. An
 * over-wide row renders as a well-formed five-column row with a cell missing,
 * so there is nothing in the rendered table for a reviewer to notice.
 */
export function rowCells(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && line[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (line[i] === "|") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += line[i];
  }
  out.push(cur);

  // GFM's leading and trailing delimiters are BOTH optional, and measured on
  // 2026-10-30 a row missing either still renders as a full row:
  //
  //   CRC-C3 | no leading pipe | lib/b.ts | Phase 3 | — |   -> 5 cells
  //   | CRC-C3 | no trailing pipe | lib/b.ts | Phase 3 | —   -> 5 cells
  //
  // `slice(1, -1)` assumed both were present, so it ate a real cell from any
  // row that omitted one — a five-cell row with the author's `Blocked by`
  // quietly gone, reported MEASURED. Dropping a boundary part only when it
  // is BLANK is the same rule the renderer applies.
  if (out.length > 0 && out[0].trim() === "") out.shift();
  if (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
  return out.map(s => s.trim());
}

/**
 * The ONE normalisation every value this module compares passes through.
 *
 * There were two. An outcome was `replaceAll("`", "")` and a cell entry was
 * `replace(/^`|`$/g, "")` — all backticks against boundary backticks — and
 * they agree on every value except the one that matters: an outcome with an
 * INLINE backtick, which is how anybody writes a title naming a function.
 * "add bounds check to `cells()`" is stored as `add bounds check to cells()`
 * and a blocked-by cell quoting it character for character normalised to
 * "add bounds check to `cells()", so the reference missed and the plan was
 * refused with "neither #<issue> nor the outcome of another row" about a
 * row that was right there. Found by the AI review of this change.
 *
 * Two functions answering one question are behaviourally one function with
 * a disagreement nobody can see — `.claude/rules/checks-must-be-able-to-fail.md`,
 * the fourth shape. Hence one binding rather than two kept in step.
 */
export function plain(text: string): string {
  return text.replaceAll("`", "").trim();
}

/**
 * Split a cell on commas, drop the empties. `—` and `-` both mean "none".
 * Exported with {@link rowCells} and {@link plain} so `lib/spec-deps.ts` reads
 * an old plan's row with this module's own rules rather than a copy (SC-2606).
 */
export function cells(text: string): string[] {
  const t = text.trim();
  if (t === "" || t === "—" || t === "-") return [];
  return t.split(",").map(plain).filter(s => s !== "");
}

/**
 * Every cycle in the plan's own blocking graph, each as the outcomes around it.
 *
 * The first version of this check tested `b === r.outcome` — a row blocked by
 * ITSELF — because that was the case the review found. Two rows naming each
 * other slipped straight through it: each names the OTHER row's real outcome,
 * so neither is self-referential and both resolve, and `--write` created both
 * issues and then wired each blocked by the other. Neither can ever start,
 * which is the same harm, reached by two rows instead of one. Found by the AI
 * review of this change.
 *
 * So the property is acyclicity and self-blocking is its N=1 member, rather
 * than two checks that would have to be kept in agreement.
 *
 * `#<n>` blockers are not nodes. They name issues outside this plan, and
 * whether the tracker's existing edges close a cycle is not a question this
 * file can answer from a plan file.
 */
function blockingCycles(
  rows: readonly DecompositionRow[],
  byOutcome: ReadonlyMap<string, number>,
): string[][] {
  // #2339: an existing issue IS a node once a row can block it. A row that
  // waits on #77 and also blocks #77 closes a ring through the tracker that
  // this file can see without reading it; edges already on the tracker are
  // still out of view.
  const blockers = new Map<string, string[]>();
  for (const r of rows) {
    blockers.set(
      r.outcome,
      r.blockedBy.filter(b => ISSUE_REF.test(b) || byOutcome.has(b)),
    );
  }
  for (const r of rows) {
    for (const n of r.blocks ?? []) {
      if (!ISSUE_REF.test(n)) continue;
      blockers.set(n, [...(blockers.get(n) ?? []), r.outcome]);
    }
  }

  const found: string[][] = [];
  const reported = new Set<string>();
  const done = new Set<string>();
  const path: string[] = [];
  const onPath = new Set<string>();

  const walk = (node: string): void => {
    path.push(node);
    onPath.add(node);
    for (const next of blockers.get(node) ?? []) {
      if (onPath.has(next)) {
        const cycle = path.slice(path.indexOf(next));
        // One cycle is one finding however many nodes it is entered from.
        const key = [...cycle].sort().join("\u0000");
        if (!reported.has(key)) {
          reported.add(key);
          found.push(cycle);
        }
        continue;
      }
      if (!done.has(next)) walk(next);
    }
    onPath.delete(node);
    path.pop();
    done.add(node);
  };

  for (const node of blockers.keys()) if (!done.has(node)) walk(node);
  return found;
}

/**
 * The body of the table whose header is at `start`: each line after it, with
 * its leading whitespace removed and its 1-based line number, separator rows
 * skipped. THE one place that decides where a Decomposition table ends, so
 * the parser and the growth check (#2366) cannot read different tables.
 *
 * GFM accepts up to THREE leading spaces on a table row and reads four as an
 * indented code block, which ends the table. MEASURED against POST /markdown
 * mode=gfm on 2026-10-30: 0, 1, 2 and 3 all render the row; 4 and 5 end the
 * table.
 *
 * A table ends at a blank line or an indented code block — NOT at a row that
 * omits its leading pipe, which GFM renders as a full row. Measured
 * 2026-10-30: all three rows render when the middle one has no leading pipe.
 * A bare `!line.startsWith("|")` ENDED THE SCAN on such a row — silently,
 * dropping it and every row after it. A plan's reviewer approves three rows
 * and the tool creates one, which is this module's cardinal failure arriving
 * through whitespace an editor inserts. Found by the AI review of the parser,
 * and again by the AI review of #2582, when the growth check had its own copy
 * of the old stop.
 */
function tableBody(lines: string[], start: number): { at: number; line: string }[] {
  const out: { at: number; line: string }[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    let indent = 0;
    let pos = 0;
    for (; pos < lines[i].length && (lines[i][pos] === " " || lines[i][pos] === "\t"); pos++) {
      indent += lines[i][pos] === "\t" ? 4 : 1;
    }
    const line = lines[i].slice(pos);
    if (indent >= 4 || line.trim() === "") break;
    if (/^\|[\s|:-]+\|$/.test(line)) continue;
    out.push({ at: i + 1, line });
  }
  return out;
}

/** `refuseSpecOnly` (#5343): only `plan-issues --decompose` sets it. Every other reader (the merge gate, plan-deps, board-snapshot) keeps reading a spec-only row, as accepted ADR-050 and ADR-051 carry them. */
export function parseDecompositionPlan(content: string, opts: { refuseSpecOnly?: boolean } = {}): DecompositionReading {
  const lines = content.split("\n");
  // #3813 round 12: a header inside a fenced block is quoted text, the reading
  // `unreadablePlanHeader` takes — one fence reader, so the two agree on which
  // table is the plan. A CR is stripped for the fence read only.
  const fenceRoles = readFences(lines.map(l => l.replace(/\r$/, ""))).roles;
  const start = lines.findIndex((l, i) => fenceRoles[i] === "prose" && HEADER.test(l));
  if (start === -1) {
    return {
      reading: "UNMEASURED",
      unmeasuredReasons: [
        "no `| Criterion | Outcome | Files |` table — a plan with no table reads " +
          "exactly like a plan with nothing left to create",
      ],
      rows: [],
      rejected: [],
    };
  }

  // #2339: an optional sixth column, Blocks, read only when the header names
  // it. Every row is then held to six cells, so a five-cell row is refused
  // rather than read as "blocks nothing" — the same reason `!== 5` refuses.
  const head = rowCells(lines[start]);
  const withBlocks = head.length === 6 && plain(head[5]).toLowerCase() === "blocks";
  const width = withBlocks ? 6 : 5;

  const rows: DecompositionRow[] = [];
  const rejected: { line: number; text: string; why: string }[] = [];
  for (const { at, line } of tableBody(lines, start)) {
    // Anything non-blank in the table is READ and refused on its cell count,
    // because a loud refusal is recoverable and a silent drop is the failure
    // this module exists to prevent. Where the table ends is tableBody's.
    const c = rowCells(line);
    const reject = (why: string): void => {
      rejected.push({ line: at, text: line.slice(0, 70), why });
    };
    // Exactly the header's width — five, or six with a Blocks column (#2339).
    // `< 5` let a row with a leaked `|` — an unescaped pipe in an outcome or
    // a blocked-by — through, and only the first `width` cells are ever read,
    // so its tail was silently truncated. That is the one thing this module
    // promises not to do. Found by the AI review of this change.
    if (c.length !== width) {
      reject(
        c.length < width
          ? `only ${c.length} cells, need ${width}`
          : `${c.length} cells, need ${width} — an unescaped \`|\` in a cell splits the row, and the ` +
            `extra cells would be dropped without this refusal; write it as \`\\|\``,
      );
      continue;
    }
    const criteria = [...c[0].matchAll(CRITERION)].map(m => m[0]);
    if (criteria.length !== 1) {
      reject(
        criteria.length === 0
          ? `first cell holds no criterion id`
          : `first cell names ${criteria.length} criteria (${criteria.join(", ")}) — one row is one issue serving one criterion`,
      );
      continue;
    }
    const outcome = plain(c[1]);
    if (outcome.length < MIN_OUTCOME) {
      reject(`outcome "${outcome}" is ${outcome.length} characters — it becomes the issue title`);
      continue;
    }
    // A `Blocked by` cell is a comma-separated list, and an outcome is how a
    // row is referenced, so an outcome containing a comma is a row no other
    // row can ever name: `cells()` would split the reference into fragments
    // and each fragment fails the "outcome of another row" test. Refused HERE
    // rather than discovered there, because the failure lands on the row
    // doing the referencing and the message blames a table that is correct.
    // Found by the AI review of this change.
    if (outcome.includes(",")) {
      reject(
        `outcome "${outcome}" contains a comma — a \`Blocked by\` cell is a comma-separated ` +
          `list, so no other row could ever reference this one; rewrite the outcome without it`,
      );
      continue;
    }
    const files = cells(c[2]);
    if (files.length === 0) {
      reject("names no file — AGENTS.md rule 2 says that is not ready, so split it before creating it");
      continue;
    }
    if (files.length > MAX_FILES) {
      reject(`names ${files.length} files and the limit is ${MAX_FILES} — AGENTS.md rule 3`);
      continue;
    }
    // #5343: a row whose every file is a spec reaches a worker with nothing it
    // edits by hand named. The criterion's own spec row is written by
    // sync-sc-status, so a spec-only cell names no work.
    if (opts.refuseSpecOnly && files.every(f => f.replaceAll("\\", "/").replace(/^(\.\/)+/, "").toLowerCase().startsWith("specs/"))) {
      reject(
        "names only spec files; name the code and test files the work changes " +
          "(the spec row is written by sync-sc-status)",
      );
      continue;
    }
    // THIRD normalisation site, and it was doing none. The fix for "two
    // normalisations that agree on most inputs" collapsed the outcome and
    // the cell entries onto `plain()` and left this one doing a bare trim,
    // so a milestone written `` `Phase 3` `` kept its backticks, missed a
    // live milestone that genuinely exists, and the plan was refused
    // telling the author to create it. Replacing one name is not the fix;
    // sweeping for the others is. Found by the AI review of this change,
    // one round after the collapse.
    const m = plain(c[3]);
    rows.push({
      criterion: criteria[0],
      outcome,
      files,
      milestone: m === "" || m === "—" || m === "-" ? null : m,
      blockedBy: cells(c[4]),
      blocks: withBlocks ? cells(c[5]) : [],
      line: at,
    });
  }

  const reasons: string[] = [];
  if (rows.length === 0 && rejected.length === 0) {
    reasons.push("the table has a header and no rows");
  }

  // Two rows with the same outcome would create two issues with one title, and
  // nothing downstream could then say which one a `blocked by` reference meant.
  const byOutcome = new Map<string, number>();
  for (const r of rows) {
    const first = byOutcome.get(r.outcome);
    if (first !== undefined) {
      reasons.push(`"${r.outcome}" appears twice, at lines ${first} and ${r.line}`);
    }
    byOutcome.set(r.outcome, r.line);
  }

  // #3149: Blocked by is keyed on criterion ids. A cell entry that is exactly
  // one id, in the shape the first cell is read with, names every row serving
  // that criterion, and is held as their outcomes, so every reader downstream
  // (`planDecomposition`, `plan-issues`, `plan-deps`) resolves it as it always
  // resolved an outcome. An outcome is at least MIN_OUTCOME characters and an
  // id is shorter, but an outcome is tried first all the same, so an older
  // plan's title reads as it did. Retyping a title made renaming its row break
  // the edge (ADR-031's SC-2823 and SC-2826 rows).
  const byCriterion = new Map<string, string[]>();
  for (const r of rows) byCriterion.set(r.criterion, [...(byCriterion.get(r.criterion) ?? []), r.outcome]);
  const isCriterionId = (b: string): boolean => {
    const ids = [...b.matchAll(CRITERION)].map(m => m[0]);
    return ids.length === 1 && ids[0] === b;
  };

  // A blocker naming neither an existing issue nor another row in this plan is
  // an order nothing can apply. Silently dropping it is the failure mode rule 4
  // exists to prevent: the edge would be absent and the plan would read as
  // satisfied.
  for (const r of rows) {
    const resolved: string[] = [];
    for (const b of r.blockedBy) {
      if (ISSUE_REF.test(b) || byOutcome.has(b)) {
        resolved.push(b);
        continue;
      }
      if (isCriterionId(b)) {
        const serving = byCriterion.get(b);
        if (serving !== undefined) {
          resolved.push(...serving);
          continue;
        }
        reasons.push(`line ${r.line}: blocked by "${b}", a criterion id no row of this plan serves`);
        resolved.push(b);
        continue;
      }
      reasons.push(
        `line ${r.line}: blocked by "${b}", which is neither #<issue> nor the outcome of another row ` +
          `nor the criterion id of one, so it names no row of this plan`,
      );
      // Kept as written, as before #3149: the refusal above names it, and a
      // row read from a refused plan still says what its author wrote.
      resolved.push(b);
    }
    r.blockedBy = [...new Set(resolved)];
  }

  // #2339: Blocks names existing issues only. Two rows of one plan are
  // ordered by Blocked by on the row that waits; a second spelling of the same
  // edge would be a second decider for one fact.
  for (const r of rows) {
    for (const b of r.blocks ?? []) {
      if (ISSUE_REF.test(b)) continue;
      reasons.push(
        `line ${r.line}: blocks "${b}" — the Blocks column takes #<issue> only; to order two rows ` +
          `of this plan, write it as Blocked by on the row that waits`,
      );
    }
  }

  // Then cycles, over the edges that resolved above. A plan that creates a
  // ring of issues each waiting on the next produces work that is on the
  // board, correctly linked, and permanently unstartable — which is worse
  // than work nobody filed, because "what is unblocked" silently skips it
  // for ever. See `blockingCycles` for why self-blocking is a member of this
  // family rather than a check of its own.
  for (const cycle of blockingCycles(rows, byOutcome)) {
    if (cycle.length === 1) {
      reasons.push(
        `line ${byOutcome.get(cycle[0])}: blocked by itself — an issue that blocks itself never starts`,
      );
      continue;
    }
    const chain = [...cycle, cycle[0]].map(o => (ISSUE_REF.test(o) ? o : `"${o}"`)).join(" <- ");
    reasons.push(
      `lines ${cycle.filter(o => byOutcome.has(o)).map(o => byOutcome.get(o)).join(", ")}: a blocking CYCLE, ${chain} ` +
        `(<- reads "is blocked by") — none of these issues could ever start`,
    );
  }

  if (rejected.length > 0) {
    reasons.push(
      `${rejected.length} row(s) could not be read — a plan that is partly unreadable is ` +
        `not a plan that is partly done`,
    );
  }

  return {
    reading: reasons.length > 0 ? "UNMEASURED" : "MEASURED",
    unmeasuredReasons: reasons,
    rows,
    rejected,
  };
}

/** What the tracker already holds, so a re-run creates nothing twice. */
export interface LiveTracker {
  /** Title → number, for every OPEN issue. The idempotence key. */
  openTitles: Map<string, number>;
  /** Title → number, for every CLOSED issue. A row matching one is done, never re-filed (SC-2738). */
  closedTitles: Map<string, number>;
  /** Milestone titles that exist. A plan naming one that does not is refused. */
  milestones: Set<string>;
  /** Every criterion id a spec under `specs/` states. A row naming any other is refused (SC-2738). */
  statedCriteria: ReadonlySet<string>;
  /** Criterion id → its `needs:` kind, so a `needs: run` row asks for a run proof, not a test claim (#3557). Absent reads as no kind. */
  needs?: ReadonlyMap<string, string | null>;
  /**
   * #2339: the state of each `#<n>` the plan names, as the tracker holds it.
   * A number absent here is not an issue in the repository (or is a pull
   * request), and the row naming it is refused by that number.
   */
  namedIssues: ReadonlyMap<number, "open" | "closed">;
}

export type DecomposeAction =
  /** Nothing on the tracker has this title; create it. */
  | { kind: "create"; row: DecompositionRow; title: string; body: string }
  /** An open issue already has this exact title. Re-runs land here. */
  | { kind: "exists"; row: DecompositionRow; number: number }
  /** Only a CLOSED issue has this title: the work is done, so nothing is filed. */
  | { kind: "closed"; row: DecompositionRow; number: number };

export interface DecompositionPlan {
  /** UNMEASURED means apply NOTHING — not "apply the readable part". */
  reading: "MEASURED" | "UNMEASURED";
  unmeasuredReasons: string[];
  actions: DecomposeAction[];
  /** `blocked` and `blocker` are row outcomes or `#<n>`, resolved by the caller. */
  edges: { blocked: string; blocker: string }[];
}

/**
 * Turn rows into what would be done, against the tracker as it is now.
 *
 * Pure, and the only place that decides. The script holds the IO and restates
 * this reading rather than taking its own view — one binding to mutate, so a
 * test can prove the refusals are what a case observed.
 *
 * ## Re-running is the normal case, not the exceptional one
 *
 * The title is the identity. An open issue whose title equals a row's outcome
 * IS that row, already created, so the row becomes `exists` and its edges are
 * still wired. Without that, the second run of a plan whose first run died
 * halfway creates duplicates of everything that succeeded — and `plannedTitles`
 * would authorise every one of them, because the plan still names them.
 *
 * The match is exact, for the reason `lib/filing-plan.ts` gives about
 * substrings.
 *
 * ## A closed issue counts too (SC-2738)
 *
 * This used to read open titles only, on the reasoning that a duplicate
 * somebody can close beats refusing to file. That held while a person read
 * every dry run. ADR-013's first dry run proposed re-creating three rows whose
 * issues had already closed, and once a merge runs this with nobody watching
 * (`.github/workflows/adr-accepted.yml`) that proposal is a duplicate filed
 * for real. So a row whose title only a closed issue holds is `closed`: not
 * filed, and its number still resolves the rows blocked by it. An open issue
 * with the same title wins, because that is the live one.
 *
 * ## A criterion no spec states is refused (SC-2738)
 *
 * The parser checks an id's shape and nothing else, so a transposed digit
 * filed an issue serving a criterion that does not exist, and no test could
 * ever tick it.
 */
export function planDecomposition(
  rows: readonly DecompositionRow[],
  live: LiveTracker,
  planPath: string,
  criteriaHeading: string,
): DecompositionPlan {
  const reasons: string[] = [];

  // A milestone that does not exist is a refusal, never a creation. `plan-spec`
  // owns making them; creating one here would mean this command invented a
  // phase nobody put in a spec's placement table.
  for (const r of rows) {
    if (r.milestone !== null && !live.milestones.has(r.milestone)) {
      reasons.push(
        `line ${r.line}: milestone "${r.milestone}" does not exist — run \`rungate plan-spec\` ` +
          `so the spec's placement makes it, or correct the row`,
      );
    }
  }

  for (const r of rows) {
    if (!live.statedCriteria.has(r.criterion)) {
      reasons.push(
        `line ${r.line}: criterion "${r.criterion}" is stated in no spec under specs/ — ` +
          `write it as a \`- [ ] ${r.criterion}: …\` line in the governing spec first, or correct the row`,
      );
    }
  }

  // #2339: every #<n> must be an issue the tracker holds. A closed one may be
  // waited on — a row whose title only a closed issue holds resolves the same
  // way (SC-2738) — but it cannot be made to wait: it is finished.
  for (const r of rows) {
    for (const b of r.blockedBy) {
      if (ISSUE_REF.test(b) && !live.namedIssues.has(Number(b.slice(1)))) {
        reasons.push(`line ${r.line}: blocked by ${b}, which is not an issue in this repository`);
      }
    }
    for (const b of r.blocks ?? []) {
      if (!ISSUE_REF.test(b)) continue;
      const state = live.namedIssues.get(Number(b.slice(1)));
      if (state === undefined) {
        reasons.push(`line ${r.line}: blocks ${b}, which is not an issue in this repository`);
      } else if (state === "closed") {
        reasons.push(`line ${r.line}: blocks ${b}, which is closed — a finished issue cannot wait on a new row`);
      }
    }
  }

  const actions: DecomposeAction[] = [];
  for (const r of rows) {
    const existing = live.openTitles.get(r.outcome);
    if (existing !== undefined) {
      actions.push({ kind: "exists", row: r, number: existing });
      continue;
    }
    const closed = live.closedTitles.get(r.outcome);
    if (closed !== undefined) {
      actions.push({ kind: "closed", row: r, number: closed });
      continue;
    }
    actions.push({
      kind: "create",
      row: r,
      title: r.outcome,
      body: decomposedBody(r, criteriaHeading, planPath, live.needs?.get(r.criterion) ?? null),
    });
  }

  const edges: { blocked: string; blocker: string }[] = [];
  for (const r of rows) {
    for (const b of r.blockedBy) edges.push({ blocked: r.outcome, blocker: b });
    for (const b of r.blocks ?? []) edges.push({ blocked: b, blocker: r.outcome });
  }

  return {
    reading: reasons.length > 0 ? "UNMEASURED" : "MEASURED",
    unmeasuredReasons: reasons,
    actions,
    edges,
  };
}

/**
 * The start of the footer every issue `plan-issues --decompose` files ends
 * with, followed by the plan's path and a closing backtick. One binding:
 * `decomposedBody` writes it and `readPlannedIssue` reads it (#2927), for
 * consumer triage to leave a planned issue unjudged (#2415) and for the
 * filing gate and the closed-issue count to know the plan's own issues.
 */
export const PLANNED_ISSUE_FOOTER = "Created by `rungate plan-issues --decompose ";

/**
 * The account an accepted plan files its issues as (#2953): the workflow
 * bot, `WORKFLOW_BOT_LOGIN` in `lib/github.ts`. Spelled here rather than
 * imported because this module imports nothing (its tests copy it into a
 * scratch directory); `test/issue-decomposition.test.ts` asserts the two agree.
 */
export const PLAN_BOT_LOGIN = "github-actions[bot]";

/**
 * The heading of the section `decomposedBody` writes the same way for every
 * row. Everything from it down is template, the footer included.
 */
const PLANNED_TEMPLATE_HEADING = "## How we will know";

/**
 * What an issue body reads as (#2927): not a planned issue; a planned issue
 * and the text its own row supplied; or a planned issue whose row cannot be
 * told from the shared template, with the reason.
 */
export type PlannedIssueReading =
  | { readonly kind: "unplanned" }
  | { readonly kind: "planned"; readonly plan: string; readonly row: string }
  | { readonly kind: "planned-row-unread"; readonly plan: string; readonly why: string };

/** The plan a footer names when its path cannot be read off the line. */
export const UNREADABLE_PLAN_PATH = "a plan whose path is unreadable";

/**
 * The one reading of a planned issue's body (#2927). The filing gate's trust
 * check and corpus, the closed-issue count and consumer triage all ask it, so
 * a body reads one way everywhere. They used to split it on `\n` in one place
 * and `\r?\n` in another, and to require the footer after a `---` rule in one
 * reader and anywhere at a line start in two.
 *
 * - **Line endings are normalised once, here.**
 * - **Planned** means the footer `decomposedBody` writes, directly after a
 *   `---` rule, blank lines between allowed, which is how `decomposedBody`
 *   writes every body. The rule is any line that trims to `---`, so a space
 *   edited in beside it does not unmake a planned issue (review of #3046).
 *   The same words quoted in a sentence or a list item do not make a body
 *   planned, and a section appended after the footer does not unmake one
 *   (reviews of #2416). Planned is a reading of the text only: it says
 *   nothing about who wrote it, so a reader that trusts the text must also
 *   check the author, as the gate's `trustedAuthor` and `closedIssueCounts`
 *   do. Consumer triage does not (its issues carry no author).
 * - **The row** is the text above the template heading, which every row of
 *   every plan shares (#2906 review): it names `scripts/sync-sc-status.ts`,
 *   `.claude/rules/claiming-sc-coverage.md` and the plan's path, so sibling
 *   rows read as duplicates on it. The heading is the last exact line of it
 *   above the rule, so an outcome that is the heading's text does not cut
 *   the row. A heading edited by hand, a trailing space say, is not found,
 *   and the body is reported as unread rather than compared whole.
 */
export function readPlannedIssue(body: string | null | undefined): PlannedIssueReading {
  const lines = (body ?? "").replace(/\r\n?/g, "\n").split("\n");
  let plan: string | null = null;
  let ruleAt = -1;
  // The rule is a line that trims to `---`, so a hand edit that leaves a
  // space beside it is still the rule (review of #3046): read exactly, a
  // closed planned issue stopped counting and a re-run filed its row again.
  for (let rule = 1; rule < lines.length && plan === null; rule++) {
    if (lines[rule].trim() !== "---") continue;
    let next = rule + 1;
    while (next < lines.length && lines[next].trim() === "") next++;
    const footer = (lines[next] ?? "").trimStart();
    if (!footer.startsWith(PLANNED_ISSUE_FOOTER)) continue;
    const rest = footer.slice(PLANNED_ISSUE_FOOTER.length);
    const end = rest.indexOf("`");
    plan = end > 0 ? rest.slice(0, end) : UNREADABLE_PLAN_PATH;
    ruleAt = rule;
  }
  if (plan === null) return { kind: "unplanned" };
  // The template heading is the LAST one above the rule (review of #3046):
  // a row's outcome may be the heading's own text, and a section appended
  // after the footer may repeat it.
  const at = lines.lastIndexOf(PLANNED_TEMPLATE_HEADING, ruleAt);
  if (at < 0) {
    return {
      kind: "planned-row-unread",
      plan,
      why:
        `its template heading ${JSON.stringify(PLANNED_TEMPLATE_HEADING)} is not a line of the body, so the row's own ` +
        `text cannot be told from the template every row of the plan shares, and it is not compared`,
    };
  }
  return { kind: "planned", plan, row: lines.slice(0, at).join("\n") };
}

/**
 * How an issue body says the criterion will be known, one sentence for both
 * writers of it (#3557). A `needs: run` criterion is
 * known by a dated reading anyone can re-take, written by a tool (ADR-046); a
 * test claim must not be asked for, because `sync-sc-status` would tick it from
 * a comment (ADR-033 decision 5). Every other criterion keeps the test claim.
 */
const NON_TEST_KINDS: Readonly<Record<string, (id: string) => string>> = {
  run: id =>
    [
      PRE_PR_RULE_CRITERIA.includes(id)
        ? `${id} is \`needs: run\`, so no test claim proves it and none should be written for it. It is known by a run proof: a command that ran, and a dated reading anyone can re-take, written as \`proved-by: run <date> <command>\` by the run-proof recorder (\`bun scripts/pre-pr-evidence-reading.ts --criterion ${id} --record\`), which records only while its window is open (its window start is read from git, ADR-046), so never hand-write that line: leave the criterion unticked and say what is left.`
        : `${id} is \`needs: run\`, so no test claim proves it and none should be written for it. It is known by a run proof: a command that ran, and a dated reading anyone can re-take, written as \`proved-by: run <date> <command>\` (ADR-046), by the run recorder (\`bun scripts/run-recorder.ts --spec <the spec file> --criterion ${id}\`) when the criterion's spec block declares one \`reading: <command>\` line on main (ADR-046 Amendment A1): it runs that command itself from main's tip, takes no command or exit code from you, and writes the line only on exit 0, in a window that opens at the commit that set the \`reading:\` line. Without that line no rungate tool records this criterion's run yet (the pre-PR recorder reads only the pre-PR artefact criteria), so never hand-write that line: add the \`reading:\` line in a pull request, or leave the criterion unticked and say what is left.`,
      "Name the command that takes the reading, and what it must print for the criterion to be met.",
    ].join(" "),
  measurement: id =>
    `${id} is \`needs: measurement\`, so no test claims it and none should be written for it (ADR-034). It is known by a reading someone takes and records against it: name what is measured, by whom, and what the reading must show for the criterion to be met. Leave the criterion unticked until then.`,
  review: id =>
    `${id} is \`needs: review\`, so no test claims it and none should be written for it. It is known by a person's review: name who reviews, what they are shown, and what they must conclude for the criterion to be met. Leave the criterion unticked until then.`,
};

/** True when the kind is known by a test claim, so the tick line applies to it. */
export function claimsATest(needs: string | null): boolean {
  return nonTestSentence(needs) === undefined;
}

/** Own keys only: `__proto__` and `constructor` are not kinds. */
function nonTestSentence(needs: string | null): ((id: string) => string) | undefined {
  const k = needs?.trim() ?? "";
  return Object.hasOwn(NON_TEST_KINDS, k) ? NON_TEST_KINDS[k] : undefined;
}

export function howWeWillKnow(id: string, needs: string | null): string {
  const write = nonTestSentence(needs);
  return write !== undefined ? write(id) : `A test names ${id} in a declaring position, and \`sync-sc-status\` ticks it from that claim.`;
}

/**
 * The body a created issue carries.
 *
 * It names the criterion in the section `lib/issue-repair.ts` already owns the
 * spelling of, so one reader finds both a created issue and a repaired one.
 * The files are listed because rule 2 is about the issue, not about the plan:
 * an issue whose file list lives only in a plan file is one nobody can check.
 *
 * ## #1741 — this is a CONSUMER of `lib/issue-shape.ts`, not a second opinion
 *
 * It used to emit two of the form's five fields under headings of its own
 * choosing (`## Criterion` for what the form calls *What must become true*,
 * and no proof section at all), which is exactly why the filing gate could
 * not require the form's fields: doing so would have refused every row of
 * every plan. `test/issue-shape.test.ts` now binds the headings here to
 * `requiredSections("spec-work")` by EQUALITY in both directions, so this
 * generator cannot drift from the form and the form cannot drift from it.
 *
 * **The proof section is derived, not a placeholder.** Every decomposed row
 * has exactly one honest answer to *how we will know*, chosen by the
 * criterion's `needs:` kind in {@link howWeWillKnow}: a test naming the
 * criterion id (AGENTS.md rule 6), or for `needs: run` a run proof (ADR-046).
 * It names `row.criterion`, so
 * a row that lost its criterion produces a body that says so rather than a
 * body carrying a sentence true of anything.
 */
export function decomposedBody(
  row: DecompositionRow,
  criteriaHeading: string,
  planPath: string,
  needs: string | null = null,
): string {
  return [
    `## What must become true`,
    ``,
    `${row.outcome}`,
    ``,
    // Criteria BEFORE files, which is the order `ISSUE_SECTIONS` declares
    // and the order both forms show. It used to be the other way round, and
    // `lib/issue-shape.ts`'s docblock claimed the order was load-bearing
    // here while the two disagreed — caught by review. `IS-30` now asserts
    // the ORDER and not just the set, so the claim is tested rather than
    // written down.
    criteriaHeading,
    ``,
    row.criterion,
    ``,
    `## Files this will change`,
    ``,
    ...row.files.map(f => `- \`${f}\``),
    ``,
    PLANNED_TEMPLATE_HEADING,
    ``,
    howWeWillKnow(row.criterion, needs),
    ...(!claimsATest(needs)
      ? []
      : [
          `The tick comes from the test, never from closing this issue — AGENTS.md`,
          `rule 6, and \`.claude/rules/claiming-sc-coverage.md\` for what counts as`,
          `a claim rather than a citation.`,
        ]),
    ``,
    `---`,
    ``,
    `${PLANNED_ISSUE_FOOTER}${planPath}\` from a reviewed plan.`,
    `The plan is the record of why this is one issue and not two.`,
  ].join("\n");
}

/**
 * #3488: where the "Files this will change" section sits in `body`, outside
 * any fenced block: its lines (split on LF only, so a CR stays on its line),
 * the heading's index and the index of the next heading (or the end). `null`
 * when there is no such section, or a fence opened and never closed, so the
 * section's extent cannot be told. Import-free like the rest of this module:
 * the fence reader is the one shared import (`lib/markdown-fence.ts`).
 */
function findFilesSection(body: string): { lines: string[]; roles: string[]; start: number; end: number } | null {
  const lines = body.split("\n");
  // The shared fence reader (#2130); a CR is stripped for the read only.
  const { roles, unclosedAt } = readFences(lines.map(l => l.replace(/\r$/, "")));
  // An unclosed fence leaves the section's extent unknown and would swallow every later section.
  if (unclosedAt !== null) return null;
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (roles[i] !== "prose") continue;
    const line = lines[i]!.replace(/\r$/, "");
    if (start < 0) {
      if (/^#{1,6}\s+Files this will change\s*$/.test(line)) start = i;
    } else if (/^#{1,6}\s+\S/.test(line)) {
      end = i;
      break;
    }
  }
  if (start < 0) return null;
  return { lines, roles: roles.map(String), start, end };
}

const FILES_ITEM = /^\s*[-*]\s+`([^`]+)`\s*$/;

/**
 * #3488: the paths listed in a body's "Files this will change" section, root
 * files included (`declaredFiles` reads only paths with a `/`), or `null` when
 * there is no such section to read. Only the section is read: a path named in
 * another section does not count.
 */
export function filesSectionItems(body: string): string[] | null {
  const sec = findFilesSection(body);
  if (sec === null) return null;
  const out: string[] = [];
  for (let i = sec.start + 1; i < sec.end; i++) {
    // A line inside a fenced block is an example, not a declared file.
    if (sec.roles[i] !== "prose") continue;
    const m = FILES_ITEM.exec(sec.lines[i]!.replace(/\r$/, ""));
    if (m !== null) out.push(m[1]!);
  }
  return out;
}

/**
 * #3488: `body` with its "Files this will change" list replaced by `files`,
 * or `null` when {@link findFilesSection} finds no section (the caller names
 * that, it never writes a guess). Only the list items are replaced: a prose
 * line a person wrote inside the section stays, after the new list. Every
 * other section is untouched.
 */
export function rewriteFilesSection(body: string, files: readonly string[]): string | null {
  const sec = findFilesSection(body);
  if (sec === null) return null;
  const eol = body.includes("\r\n") ? "\r" : "";
  // Fenced lines (the fence markers too) are kept verbatim, whatever they look like.
  const kept = sec.lines.slice(sec.start + 1, sec.end).filter((l, j) =>
    sec.roles[sec.start + 1 + j] !== "prose" || (l.trim() !== "" && !FILES_ITEM.test(l.replace(/\r$/, ""))));
  const list = files.map(f => `- \`${f}\`${eol}`);
  const prose = kept.length === 0 ? [] : [...kept, eol];
  return [...sec.lines.slice(0, sec.start + 1), eol, ...list, eol, ...prose, ...sec.lines.slice(sec.end)].join("\n");
}

/** Every status an ADR may declare (#2955). */
export const ADR_STATUSES = ["proposed", "accepted", "superseded", "deprecated", "rejected"] as const;
export type AdrStatusName = (typeof ADR_STATUSES)[number];

/**
 * A `status:` an ADR declares that is none of {@link ADR_STATUSES} (#2955):
 * the value as read, so a refusal can name it. No reader can say whether such
 * an ADR is proposed or accepted, so each refuses rather than read it as
 * "not proposed" or "not accepted".
 */
export interface UnmeasuredAdrStatus {
  /**
   * The value as read, or `null` when there is no `status:` key to read: the
   * key spelled another way (`Status:`, `staus:`), or no frontmatter opening
   * on the first line at all (review of #2959, rounds 1 and 2).
   */
  readonly unmeasured: string | null;
  /**
   * #2964: the first line opens a frontmatter and no `---` line closes it, so
   * where the frontmatter ends, and whether a `status:` line is in it or in
   * the body, cannot be told.
   */
  readonly unclosed?: true;
  /**
   * Review of #2999: the first line inside the frontmatter that is not YAML,
   * met before any `---` closed it, such as a close mistyped as `----`.
   * Absent when no such line came before the end of the text.
   */
  readonly brokenAt?: string;
}

/**
 * A line that can sit inside a YAML frontmatter: blank, indented (a
 * continuation or a nested item), a sequence item at column 0 (`- a` under
 * its key, which YAML allows at the key's own indentation), a top-level
 * `key:`, quoted or not, or a comment (review of #2999, round 2). Anything
 * else (`----`, a table row, a sentence) means the frontmatter's close was
 * missed, so a later `---` in the body is not taken as it (review of #2999).
 */
const FRONTMATTER_LINE = /^\s*$|^\s|^-(\s|$)|^"[^"]*"\s*:(\s|$)|^'[^']*'\s*:(\s|$)|^[A-Za-z0-9_][^:]*:(\s|$)|^#/;

/**
 * The `status:` an ADR's FRONTMATTER declares: one of {@link ADR_STATUSES},
 * or {@link UnmeasuredAdrStatus} for anything else (#2955): any other value, a
 * frontmatter with no `status:` key, or a text whose first line opens no
 * frontmatter. Every ADR here declares a status in a frontmatter on its first
 * line, so any other shape is one no reader can read, never "no status".
 *
 * Only the frontmatter: an ADR's body quotes statuses freely ("revision 2 was
 * accepted"), and a body line must not be able to file a plan.
 */
export function adrStatus(text: string): AdrStatusName | UnmeasuredAdrStatus {
  const lines = text.split("\n");
  // Review of #2959: a frontmatter with no `status:` key, closed or not, and a
  // text whose first line opens none (a body-only ADR, a blank line before the
  // fence) are each a declaration no reader can read, never "no status".
  const NO_KEY: UnmeasuredAdrStatus = { unmeasured: null };
  if (lines[0]?.trim() !== "---") return NO_KEY;
  // #2964: the fence is found first. Without it the loop read on into the
  // body, so `status: accepted` under a mistyped `----` filed the plan.
  // Review of #2999: and only past lines that can be YAML. A body `---` rule
  // after a mistyped close was otherwise taken as the close, and the body's
  // status filed the plan all the same.
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "---") {
      close = i;
      break;
    }
    if (!FRONTMATTER_LINE.test(line)) return { unmeasured: null, unclosed: true, brokenAt: line.trim() };
  }
  if (close === -1) return { unmeasured: null, unclosed: true };
  for (let i = 1; i < close; i++) {
    const line = lines[i]!;
    // Quotes and case are YAML spelling, not a different status: `"accepted"`
    // and `Accepted` were read as not-accepted and the plan was silently
    // never placed (security review of #2009).
    const m = /^status:\s*(.*?)\s*$/.exec(line);
    if (m) {
      // A quoted value is read to its closing quote, so a `#` inside it is
      // text. Unquoted, ` #…` is a YAML comment and not part of the status
      // (review of #2945): `status: proposed  # awaiting the owner` is proposed.
      const quoted = /^(["'])(.*?)\1/.exec(m[1]!);
      // An opening quote with no closing one is malformed YAML. Its value is
      // read past the quote, so `status: 'proposed` is still proposed and still
      // refused, rather than read as some other status (review of #2945).
      const value = (quoted ? quoted[2]! : m[1]!.replace(/^["']/, "").replace(/\s+#.*$/, "")).trim().toLowerCase();
      // #2955: a value outside the set is kept and named, never read as some
      // other status. Rounds 1 to 3 of #2945 each found one more spelling this
      // reader misread; whatever the next one is, it now refuses.
      return (ADR_STATUSES as readonly string[]).includes(value) ? (value as AdrStatusName) : { unmeasured: value };
    }
  }
  return NO_KEY;
}

/**
 * Read an ADR's status with the unknown case as an arm of its own (#2992).
 * Every reader under `lib/` and `scripts/` goes through here, so none can ask
 * "is it accepted?" with one comparison and have an unreadable status answer
 * "no" by falling through: `unmeasured` is required, and the caller decides
 * what an unreadable status means at its own call site. A census in
 * `test/issue-decomposition.test.ts` fails on a comparison of
 * {@link adrStatus}'s result with a string literal anywhere there.
 */
export function matchAdrStatus<T>(
  text: string,
  arms: { readonly status: (name: AdrStatusName) => T; readonly unmeasured: (status: UnmeasuredAdrStatus) => T },
): T {
  const s = adrStatus(text);
  return typeof s === "string" ? arms.status(s) : arms.unmeasured(s);
}

/**
 * Did this change ACCEPT the ADR? True only when it is `accepted` now and was
 * not before — `before` is `null` for a file the earlier commit did not have.
 * An edit to an ADR that was already accepted is not an acceptance (SC-2738);
 * whether such an edit still has rows to place is {@link adrPlacement}'s
 * question (#2366).
 */
export function newlyAccepted(before: string | null, after: string): boolean {
  // #2992: an unreadable status AFTER is no acceptance, and `adrPlacement`
  // refuses it by name before asking this. One BEFORE was not accepted (#2955),
  // so a change that corrects it to `accepted` is an acceptance.
  return isAccepted(after, { unmeasured: false }) && (before === null || !isAccepted(before, { unmeasured: false }));
}

/**
 * Is this ADR `accepted`? What an unreadable status counts as is the caller's
 * argument, written at each call site, never a fall-through (#2992).
 */
function isAccepted(text: string, ifStatusIs: { readonly unmeasured: boolean }): boolean {
  return matchAdrStatus(text, { status: s => s === "accepted", unmeasured: () => ifStatusIs.unmeasured });
}

/**
 * The body lines of an ADR's Decomposition table, as written: the same lines
 * the parser reads ({@link tableBody}), unparsed, so a row the parser rejects
 * is still a row here.
 */
function decompositionTableLines(text: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex(l => HEADER.test(l));
  if (start === -1) return [];
  return tableBody(lines, start).map(b => b.line.trim());
}

/** One placed row whose Files cell changed — #2951. */
export interface AmendedRow {
  criterion: string;
  outcome: string;
  /** The Files cell before the change, in the order it was written. */
  was: string[];
  /** The Files cell now. */
  now: string[];
}

/** The same set of paths, in any order. */
export function sameFileSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every(f => right.has(f));
}

/** What a change to one ADR gives its plan to place (#2366). */
export interface AdrPlacement {
  /**
   * `accepted`: this change accepted it, so every row is placed (SC-2738).
   * `grew`: accepted before and after, and its table gained a line, so the
   * new rows are placed. `amended` (#2951): accepted before and after, and
   * the only change is the Files cell of a row whose outcome is unchanged:
   * nothing is placed, and {@link AdrPlacement.amended} says what moved.
   * `none`: anything else, including an edit to an
   * accepted ADR that adds no row, which is SC-2738's case unchanged.
   */
  kind: "accepted" | "grew" | "amended" | "none" | "unmeasured";
  /**
   * The parsed rows to place. For `grew`, only rows whose outcome the earlier
   * text did not have: the outcome becomes the issue title, and `decompose`
   * already skips a title that is filed, so this is the same identity. A
   * `grew` with no rows is an added line the parser rejects; it is still
   * `grew`, so the plan is run and `decompose` refuses that row out loud.
   */
  rows: DecompositionRow[];
  /**
   * #2951: rows accepted before and after whose outcome is unchanged and whose
   * Files cell is a different SET of paths. Present only when there is one, so
   * a placement with none is the same bytes it always was. It rides on `grew`
   * too, when the same change also adds a row.
   */
  amended?: AmendedRow[];
  /**
   * `unmeasured` only (#2955): the ADR now declares a status none of the
   * readers knows, so nothing is placed, and this says why, naming the value,
   * for the caller to print.
   */
  why?: string;
}

/**
 * THE decider for "does this change give the ADR's plan something to place".
 * `plan-issues --accepted-since` lists an ADR on it and `board-snapshot`
 * exempts its rows' criteria on it, so the two cannot disagree (#2366).
 *
 * Growth is judged on the table's LINES and placement on its ROWS. Judged on
 * rows alone, an added row the parser rejects would be no growth at all, and
 * the plan would never run to say why.
 */
export function adrPlacement(before: string | null, after: string): AdrPlacement {
  // #2955: a status the change leaves unreadable places nothing, out loud.
  // Only the AFTER text: an unreadable status before is not accepted, so a
  // change that corrects it to `accepted` is an acceptance.
  const why = adrStatusRefusal(after);
  // Review of #2959: an ADR this change did not touch places nothing and
  // refuses nothing, so an old unreadable status cannot hold up a plan
  // another ADR accepts in the same push.
  if (why !== null) return before === after ? { kind: "none", rows: [] } : { kind: "unmeasured", rows: [], why };
  if (newlyAccepted(before, after)) {
    // #3813: a plan-shaped table the parser does not read would be placed as
    // "accepted" with fewer rows, or none, and the run would end green. Say so.
    const unreadable = unreadablePlanHeader(after);
    if (unreadable !== null) {
      return { kind: "unmeasured", rows: [], why: `has a Decomposition-shaped plan table the parser does not read (header \`${unreadable}\`)` };
    }
    return { kind: "accepted", rows: parseDecompositionPlan(after).rows };
  }
  // #2992: `after` has no unreadable status here (refused above) unless it is
  // no ADR at all, which places nothing. An unreadable `before` with an
  // accepted `after` was an acceptance, returned above.
  if (before === null || !isAccepted(before, { unmeasured: false }) || !isAccepted(after, { unmeasured: false })) return { kind: "none", rows: [] };
  // Counted, not collected: a second copy of a row the table already had
  // once is a line added, so a pasted duplicate reaches decompose and is
  // refused there rather than read as no change (#2582 review).
  const had = new Map<string, number>();
  for (const l of decompositionTableLines(before)) had.set(l, (had.get(l) ?? 0) + 1);
  const added = decompositionTableLines(after).some(l => {
    const left = had.get(l) ?? 0;
    had.set(l, left - 1);
    return left === 0;
  });
  if (!added) return { kind: "none", rows: [] };
  const was = parseDecompositionPlan(before).rows;
  const titled = new Set(was.map(r => r.outcome));
  const afterRows = parseDecompositionPlan(after).rows;
  const rows = afterRows.filter(r => !titled.has(r.outcome));
  // #2951: a row the earlier text had under the same outcome, with a different
  // set of files. Its title is filed already, so `decompose` skips it and the
  // issue keeps the old list: the row-level list is exposed here for a caller to print;
  // `decompose` (alignFiles in scripts/plan-issues.ts, #3488) rewrites a
  // same-plan issue's list from the row, and `files-drift` in board-conformance
  // reports the issue against the row for any other issue.
  const wasByOutcome = new Map(was.map(r => [r.outcome, r]));
  const amended: AmendedRow[] = [];
  const amendedLines: string[] = [];
  const afterLines = after.split("\n");
  for (const r of afterRows) {
    const earlier = wasByOutcome.get(r.outcome);
    if (earlier === undefined || sameFileSet(earlier.files, r.files)) continue;
    // A row whose Criterion, Milestone, Blocked-by or Blocks changed with its
    // Files stays `grew`: only a Files-only edit is a pure amendment.
    const setKey = (a: readonly string[] | undefined) => [...(a ?? [])].sort().join("\n");
    if (
      earlier.criterion !== r.criterion ||
      earlier.milestone !== r.milestone ||
      setKey(earlier.blockedBy) !== setKey(r.blockedBy) ||
      setKey(earlier.blocks) !== setKey(r.blocks)
    ) continue;
    amended.push({ criterion: r.criterion, outcome: r.outcome, was: [...earlier.files], now: [...r.files] });
    amendedLines.push((afterLines[r.line - 1] ?? "").trim());
  }
  // The kind is `amended` only when the amended rows' own lines are ALL the
  // table gained: a line they do not explain (a new row the parser rejects, a
  // milestone edit) keeps the old `grew`, so its plan still runs and says why.
  const unexplained = [...decompositionTableLines(after)];
  for (const l of decompositionTableLines(before)) {
    const at = unexplained.indexOf(l);
    if (at !== -1) unexplained.splice(at, 1);
  }
  for (const l of amendedLines) {
    const at = unexplained.indexOf(l);
    if (at !== -1) unexplained.splice(at, 1);
  }
  const extra = amended.length > 0 ? { amended } : {};
  if (rows.length === 0 && unexplained.length === 0 && amended.length > 0) return { kind: "amended", rows: [], ...extra };
  return { kind: "grew", rows, ...extra };
}

/**
 * The first words of an issue `rungate criterion-successor` files
 * (`successorBody` in `lib/criterion-successor.ts` writes them, #2905). Like
 * the planned-issue footer it is text, so it says nothing about who wrote it.
 */
export const SUCCESSOR_ISSUE_MARKER = "Filed by `rungate criterion-successor`";

/**
 * Whose issue's text may suppress a filing, and whose close counts: the decider
 * of those two only (#2905). Other readers keep their own rules for their own
 * questions (`scripts/status-view.ts`, `scripts/criterion-successor.ts`,
 * `lib/consumer-triage.ts`); this is not a claim that they agree. Three readers used to keep three rules; `trustedAuthor` in `lib/issue-filing-gate.ts` (what may suppress
 * a filing), `closedIssueCounts` below (what a close counts for, in the plan
 * and in the filing cap) and a bare association list. They all call this.
 *
 * Trusted is an association of OWNER, MEMBER or COLLABORATOR, or an issue the
 * repository's workflow bot filed AND whose text opens as one of the bot's
 * own filings does: a plan's issue (the footer after a `---` rule, as
 * `readPlannedIssue` reads it, #2927) or a criterion successor (its marker as
 * the body's first words). The login and type alone are not enough, as #2901
 * found: the same bot writes the pinned status issue, whose text comes from
 * titles anybody can write, and that body opens with neither. A stranger
 * cannot author as the bot, and a stranger who types the footer or the marker
 * into their own issue is still a stranger.
 */
export function trustedAuthored(issue: {
  association: string;
  login: string;
  type: string;
  body: string | null | undefined;
}): boolean {
  if (["OWNER", "MEMBER", "COLLABORATOR"].includes(issue.association)) return true;
  if (issue.type !== "Bot" || issue.login !== PLAN_BOT_LOGIN) return false;
  return readPlannedIssue(issue.body).kind !== "unplanned" || (issue.body ?? "").startsWith(SUCCESSOR_ISSUE_MARKER);
}

/**
 * May this CLOSED issue stand for a plan row with the same title, and count
 * as a close toward the filing cap? (SC-2738)
 *
 * Only finished work, opened by somebody `trustedAuthored` trusts. Security
 * review of #2009: on a public repository anyone can open an issue titled
 * with a row's outcome (copied from the open ADR pull request) and close it
 * themselves; read as done, the row is never filed and its dependents point
 * at the stranger's issue. A close as "not planned" or "duplicate" is not
 * finished work either.
 */
export function closedIssueCounts(issue: {
  state_reason: string | null;
  author_association: string;
  user_login: string;
  user_type: string;
  body: string | null;
}): boolean {
  if (issue.state_reason !== "completed") return false;
  return trustedAuthored({ association: issue.author_association, login: issue.user_login, type: issue.user_type, body: issue.body });
}

// A level-1 heading is a section when it opens on the word (`# Decomposition: the plan`, `# 4. Decomposition of X`), never when the
// word is only inside the title (`# ADR-050: Service decomposition`). The two readers decide that on purpose with different
// predicates (#4991, #5064): `unreadablePlanHeader` uses STARTS_DECOMPOSITION, because a table under `# Decomposition: the plan` is refused;
// `declaresADecomposition` uses BARE_TITLE, because that same heading over prose declares no plan. Both read the heading itself through `readHeading`.
const STARTS_DECOMPOSITION = /^[\s\d.)(*_`>-]*(issue\s+)?decomposition\b/i;
const BARE_TITLE = /^[\s\d.)(*_`>-]*(issue\s+)?decomposition(\s+plan)?[\s*_`:]*$/i;
// The line a YAML frontmatter block closes on, or -1: no line at or above it is a heading, in either reader (#4991).
function frontmatterEnd(lines: string[]): number {
  if (lines[0]?.trim() !== "---") return -1;
  const close = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  return close > 0 ? close : -1;
}

/**
 * #5064: the one heading reader. The heading on `lines[i]` as `{ level, text }`, or null. Level 1-6 is ATX or
 * setext, 7 a bold-only line. GFM's rules: at most 3 spaces of indent on an ATX, bold or underline line (4 is an
 * indented code block; a setext text line is not checked, as `unreadablePlanHeader` never did), quote
 * markers stripped, closing hashes dropped, a setext underline only under a prose line that is not a table row,
 * a bold-only line only when it holds no pipe. Callers say which lines are prose (fences, frontmatter) and what
 * the text must name; no heading is parsed anywhere else. No unanchored or nested pattern: nothing backtracks super-linearly.
 */
export function readHeading(lines: string[], i: number): { level: number; text: string } | null {
  const unquote = (l: string): string => {
    let k = 0;
    while (k < 3 && l[k] === " ") k++;
    if (l[k] !== ">") return l;
    while (l[k] === ">") {
      k++;
      while (k < l.length && /\s/.test(l[k]!)) k++;
    }
    return l.slice(k);
  };
  const skipIndent = (l: string): string => {
    let k = 0;
    while (k < 3 && l[k] === " ") k++;
    return l.slice(k);
  };
  const hl = unquote(lines[i] ?? "");
  const body = skipIndent(hl);
  // ATX: 1-6 hashes then whitespace; the text is what follows, minus closing hashes.
  let hashes = 0;
  while (body[hashes] === "#") hashes++;
  if (hashes >= 1 && hashes <= 6 && /\s/.test(body[hashes] ?? "")) {
    let text = body.slice(hashes).trim();
    let end = text.length;
    while (end > 0 && text[end - 1] === "#") end--;
    text = text.slice(0, end).trimEnd();
    return { level: hashes, text };
  }
  // Setext: a prose line, not a table row, over a `===` (level 1) or `---` (level 2) underline.
  if (hl.trim() !== "" && !body.startsWith("|")) {
    const under = skipIndent(unquote(lines[i + 1] ?? "")).trimEnd();
    if (/^(=+|-+)$/.test(under)) return { level: under.startsWith("=") ? 1 : 2, text: hl };
  }
  // Bold-only: `**5. Decomposition**` or `__5. Decomposition__`, no pipe on the line.
  if (!hl.includes("|")) {
    const t = body.trimEnd();
    const open = t.slice(0, 2);
    const close = t.slice(-2);
    if ((open === "**" || open === "__") && (close === "**" || close === "__") && t.length >= 5) {
      return { level: 7, text: t.slice(2, -2) };
    }
  }
  return null;
}

/**
 * #4981: whether a document declares a plan at all, so `--decompose` has
 * something to read. It does when it has a Decomposition heading outside a
 * fenced block (ATX at any level, numbered, quoted or bold, or setext, containing the word, as `unreadablePlanHeader` reads it: `## 4.2 Issue decomposition`, `## Decomposition plan`; a level-1 heading is the title unless it is the bare word, and YAML frontmatter is no heading), a table the
 * parser reads, or a table shaped like a plan that it refuses
 * ({@link unreadablePlanHeader}). An accepted ADR that decides something and
 * plans no issues has none of these: nothing to place. One that has any of
 * them and no readable table is still UNMEASURED. A table quoted in a fence
 * is not a plan. Every test below is a string method or an anchored,
 * non-nested pattern, so none backtracks super-linearly.
 */
export function declaresADecomposition(text: string): boolean {
  const lines = text.split("\n").map(l => l.replace(/\r$/, ""));
  const { roles } = readFences(lines);
  // A YAML frontmatter block is no heading: its closing `---` would make the key above it a setext heading.
  const fmEnd = frontmatterEnd(lines);
  const prose = (i: number) => i > fmEnd && roles[i] === "prose";
  // A heading names the word, and a level-1 one (the document title) only when it is the bare word: an ADR titled
  // "Service decomposition" plans nothing (round 1, #4985, #4991). The heading itself is `readHeading`'s.
  const headed = lines.some((_, i) => {
    if (!prose(i)) return false;
    const h = readHeading(lines, i);
    return h !== null && /decomposition/i.test(h.text) && (h.level > 1 || BARE_TITLE.test(h.text));
  });
  // The adr-accepted plans listing opens on a prose line whose first cell is Criterion, so any such table
  // is a plan the loop hands to --decompose, whatever its other columns (round 1).
  const criterionTable = lines.some((l, i) => prose(i) && /^ {0,3}\|\s*criterion\s*\|/i.test(l));
  return headed || criterionTable || hasPlanTable(text) || unreadablePlanHeader(text) !== null;
}

/**
 * Whether a document carries a Decomposition table for `--decompose` to read.
 * Looser than the parser's header on purpose, so a table missing its Files
 * column is still handed to the parser and refused there by name; indented
 * by up to three spaces, as the parser's header is (#2955).
 */
export function hasDecompositionTable(text: string): boolean {
  // #3813: a `Criterion | <other> | Files` header counts too, so every reader hands it to the
  // parser, which refuses it by name, instead of reading the ADR as declaring no plan.
  return /^ {0,3}\|\s*Criterion\s*\|\s*(Outcome\s*\||[^|\n]*\|\s*Files\s*\|)/m.test(text);
}

/**
 * Is this file in `docs/adr/` an ADR at all (#2964)? Yes when its first line
 * that is not blank opens a frontmatter, as every ADR here does, or when it carries a
 * Decomposition table, so a plan written without a frontmatter is still
 * read. Anything else, such as a plain index note, is not an ADR: no reader
 * refuses it for its status, and it has no plan to place.
 */
export function isAdrDocument(text: string): boolean {
  // Review of #2999: the first line that is not blank, so a frontmatter after
  // a blank line is still an ADR, refused as `adrStatus` reads it, unreadable.
  const first = text.split("\n").find(l => l.trim() !== "");
  return first?.trim() === "---" || hasDecompositionTable(text);
}

/**
 * Why no reader can say what this ADR's status is, naming the value, or `null`
 * when it declares a known status or is not an ADR at all ({@link isAdrDocument},
 * #2964). The one sentence the merge audit and placement both print, so both
 * readers tell an ADR from a note by the same rule.
 */
export function adrStatusRefusal(text: string): string | null {
  if (!isAdrDocument(text)) return null;
  return matchAdrStatus<string | null>(text, { status: () => null, unmeasured: unmeasuredAdrStatusSentence });
}

/**
 * The sentence {@link adrStatusRefusal} prints for a status no reader can
 * read, naming the value. `lib/spec-deps.ts` prints the same one for an ADR
 * whose plan it cannot read for that reason (#2992).
 */
export function unmeasuredAdrStatusSentence(s: UnmeasuredAdrStatus): string {
  const declares =
    s.unclosed
      ? s.brokenAt !== undefined
        ? `opens a frontmatter on its first line that never closes: its line \`${s.brokenAt}\` is not YAML and comes before any \`---\`, so where the frontmatter ends, and whether a \`status:\` line is in it or in the body, cannot be told`
        : "opens a frontmatter on its first line that no `---` line closes, so it never closes and its `status:` cannot be told from the body"
      : s.unmeasured === null
      ? "declares no `status:` key in a frontmatter opening on its first line (a key spelled any other way, such as `Status:`, or a status only the body states, is not read)"
      : `declares status ${JSON.stringify(s.unmeasured)}, which is none of ${ADR_STATUSES.join(", ")}`;
  return `${declares}, so whether its plan is proposed, accepted or neither was never read. UNMEASURED, not "not accepted"`;
}

/**
 * An ADR whose merge is refused (SC-2820, ADR-030 decision 1): it carries a
 * Decomposition table and still says `status: proposed`. Merged like that,
 * its plan is never placed, because {@link adrPlacement} places a plan only
 * when the status changes to `accepted`. Any other status is not refused, so
 * a superseded ADR that carries a plan can still be edited.
 */
export function proposedWithPlan(text: string): boolean {
  // The parser's own header, not the looser `hasDecompositionTable`: a table
  // `--decompose` would not read is not a plan it could fail to place
  // (review of #2945).
  // #2992: an unreadable status is not refused HERE; `adrStatusRefusal`
  // refuses it by name, and the merge audit asks both.
  const proposed = matchAdrStatus(text, { status: s => s === "proposed", unmeasured: () => false });
  return proposed && hasPlanTable(text);
}

/**
 * Whether a document carries a table the parser reads as a plan: its own
 * header, Files column included, unlike the looser {@link hasDecompositionTable}.
 * The merge audit's two ADR checks ask this one question (SC-2820, #3149).
 */
export function hasPlanTable(text: string): boolean {
  // A header inside a fenced block is quoted text: the same fence reading as the parser's, so
  // an ADR that only shows an example plan is not "proposed with a plan" (#3827).
  const lines = text.split("\n");
  const { roles } = readFences(lines.map(l => l.replace(/\r$/, "")));
  return lines.some((l, i) => roles[i] === "prose" && HEADER.test(l));
}

/**
 * The header of a table that is shaped like a plan but that the parser does
 * not read, or `null` (#3813). A document with such a table skips both
 * merge-audit plan checks and is placed as "no plan", which is how
 * two consumer pull requests merged an ADR whose rows were never placed.
 * The claim (#3827): any Markdown table under a Decomposition heading, in any
 * heading style, a level-1 heading only when it is the bare word (a longer one is a title, #4985), is read by {@link parseDecompositionPlan} or refused here.
 * A non-bare level-1 title that opens on the word is a section only to the next ATX or
 * setext heading (#4998); a bold-only label never closes it.
 * Under that heading every table is refused but the parser's own; anywhere
 * else a header whose first cell is Criterion and that names Outcome or Files
 * is a plan and refused. Every line goes through one normaliser (`cellsOf`):
 * any indent, with or without a leading pipe, bold marks, and with or without
 * a delimiter row, so a table indented four spaces (the parser reads up to
 * three) is refused rather than missed. A table about something else outside
 * the section is not a plan, nor is prose. A fenced code block is quoted text,
 * never a table. Every table is read, so a valid one beside an unreadable one
 * does not hide it.
 */
export function unreadablePlanHeader(text: string): string | null {
  const lines = text.split("\n").map(l => l.replace(/\r$/, ""));
  // The one normaliser: a table row's cells, whatever its indent, leading or trailing pipe or
  // bold marks, lowercased. Every reading below goes through it.
  const cellsOf = (l: string) =>
    l
      .trim()
      .replace(/^(>\s*)+/, "") // a quoted table is still a table to the author
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map(c => c.trim().replace(/^(\*{1,2}|_{1,2}|`)(.*)\1$/, "$2").trim().toLowerCase());
  // GFM: a delimiter row of as many cells as the header makes a table. Without one it is prose
  // to GFM, though still a plan to anyone who wrote it.
  const delimiterMatches = (head: string, next: string | undefined) =>
    next !== undefined &&
    /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(next.trim().replace(/^(>\s*)+/, "")) &&
    cellsOf(next).length === cellsOf(head).length;
  const planShaped = (l: string) => {
    const c = cellsOf(l);
    return c.length >= 2 && /^criteri(on|a)$/.test(c[0]!) && (c[1] === "outcome" || c.includes("files"));
  };
  // The shared fence reader (#2130): a quoted table is never read.
  const { roles, unclosedAt } = readFences(lines);
  const fmEnd = frontmatterEnd(lines);
  // An unclosed fence runs to the end, so a plan-shaped line after it reads as code and would
  // pass; refuse it as `findFilesSection` does (#3813 round 12).
  if (unclosedAt !== null) {
    const after = lines.slice(unclosedAt + 1).find(l => /^ {0,3}\|?\s*Criteri(on|a)\s*\|/i.test(l));
    if (after !== undefined) return after.trim();
  }
  let section: number | null = null; // the level of the Decomposition heading we are inside
  let sectionIsTitle = false; // the section was opened by a non-bare level-1 title (#4998)
  let parserTables = 0; // the tables the parser's own header matched so far
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (roles[i] !== "prose" || i <= fmEnd) continue;
    // A quoted heading is still the author's heading: `readHeading` reads every shape, quote strip included.
    const heading = planShaped(line) ? null : readHeading(lines, i); // a plan-shaped header is a plan line, never a setext heading over a one-cell ---
    if (heading) {
      const bold = heading.level === 7; // a bold-only line has no level of its own
      // A level-1 heading is the document title (#4985), unless it IS the section: only the word
      // itself (`# Decomposition`, `# 4. Decomposition plan`) opens one at level 1, so a title that
      // merely ends in it (`# ADR-050: Service decomposition`) does not, and a bad table under the
      // bare heading is still refused rather than read as no plan.
      const namesSection = heading.level > 1 || STARTS_DECOMPOSITION.test(heading.text);
      if (/decomposition/i.test(heading.text) && namesSection) {
        // A nested heading that names Decomposition never narrows the section already open.
        // A bold-only heading has no level of its own: it opens at 2, so a `###` sub-heading
        // beneath it stays inside the section and only a `#`/`##` heading closes it.
        const opens = bold ? 2 : heading.level;
        // #4998: a non-bare level-1 title (`# Decomposition: the plan`) is a section only as far as the next
        // heading; the bare word and every heading below level 1 keep their own reach.
        const titleOnly = !bold && heading.level === 1 && !BARE_TITLE.test(heading.text);
        if (section === null) {
          section = opens;
          sectionIsTitle = titleOnly;
        } else if (sectionIsTitle && !titleOnly) {
          // A real section opens inside the title's: it runs by its own level, not the title's.
          section = opens;
          sectionIsTitle = false;
        } else section = Math.min(section, opens);
      } else if (section !== null && (sectionIsTitle ? !bold : heading.level <= section)) {
        // A title's section ends at any ATX or setext heading; a bold-only label has no level and never
        // closes it (fails closed). Every other section ends at a heading of its own level or above.
        section = null;
        sectionIsTitle = false;
      }
      continue;
    }
    if (!line.includes("|")) continue;
    const isTable = delimiterMatches(line, lines[i + 1]);
    // The parser reads the FIRST header it matches only (parseDecompositionPlan), so a
    // second parser-shaped table is a plan nothing places. It needs no delimiter row to read one.
    if (HEADER.test(line)) {
      if (parserTables > 0 && isTable) return line.trim();
      parserTables++;
      continue;
    }
    // Everything else is read by CONTENT, whatever its indent (4+ spaces is a table to the author
    // and none to the parser) and with or without a delimiter row: a header that names Criterion
    // and Outcome or Files is a plan, and under a Decomposition heading any table is.
    if (planShaped(line)) return line.trim();
    if (section !== null && isTable) return line.trim();
  }
  return null;
}
