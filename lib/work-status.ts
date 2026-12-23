/**
 * The two decisions `scripts/work-status.ts` makes, as functions, so they can
 * be mutated and watched to fail.
 *
 * Both exist because of the same defect: a status reading that is wrong while
 * looking healthy. Jason, 2026-11-03 — *"we get hallucinated status readings
 * at all times"* — and the first draft of that script proved the point by
 * being wrong about 44 issues.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { LaneReading } from "./board-lane-health";
import type { NetGrowthBasis } from "./issue-filing-gate";
import { NEEDS_CRITERION_LABEL, criterionAnswer, phaseOf } from "./board-mirror";
import {
  STATUS_VIEW_LABEL,
  placementOf,
  readyOccupancy,
  rankableReading,
  heldByDaOwnedLines,
  withoutDaOwnedFiles,
  withoutHeldLabels,
  readyOrderFor,
  scopedCandidates,
  undispatchableRemedy,
  type ActiveMilestone,
  type Rankable,
} from "./board-ready-rule";
import { PROJECT_STATE_KEYS, ladderViolations, nextStage, retrosOwed, unknownStateKeys, type ItemScope, type Stage } from "./stage-ladder";
import { UNREADABLE, successThing } from "./success-doc";
import { DOES_NOT_COMPLETE, excusesCriterion } from "./closing-reference-audit";

/**
 * Is this issue something anybody may pick up right now?
 *
 * **Takes the blockers, never a search qualifier.** One query string,
 * `is:open -is:blocked no:assignee`, measured against this repository on
 * 2026-11-03 across three transports:
 *
 * | transport | returned |
 * |---|---|
 * | `gh issue list --search` | 33 — correct |
 * | GraphQL `search` | 77 — `-is:blocked` dropped |
 * | REST `/search/issues` | 77 — `-is:blocked` dropped |
 *
 * Neither wrong path errors; both return a larger set that reads as fine. The
 * ground truth is `GET /issues/{n}/dependencies/blocked_by` per issue, and
 * that is what the caller must hand to this function.
 *
 * A CLOSED blocker does not block. That is the distinction the qualifier gets
 * right and a naive `blockers.length > 0` gets wrong — an issue whose one
 * dependency has already landed is pickable, and treating it otherwise parks
 * finished chains forever.
 */
export function isPickable(issue: {
  readonly state: string;
  readonly assignees: readonly unknown[];
  readonly blockers: readonly { readonly state: string }[];
}): boolean {
  if (issue.state !== "open") return false;
  if (issue.assignees.length > 0) return false;
  return !issue.blockers.some(b => b.state === "open");
}

/**
 * The bucket for issues carrying no milestone — A LANE, NOT A GAP.
 *
 * Measured on this repository 2026-11-06: of 82 open issues, **26 carry no
 * milestone at all**. They are maintenance and backlog work, they are real,
 * and a report that groups by milestone and silently omits them loses the
 * single largest group it has. Jason, 2026-11-06: *"not all issues will have
 * milestones right, like there's stuff that's just maintenance stuff in the
 * backlog — how do we track that"*.
 *
 * So it is a named row with its own count, and `--milestone none` focuses on
 * it exactly as a title does. The parenthesis is deliberate: GitHub cannot
 * have a milestone of this name, so the row can never collide with a real
 * one.
 */
export const NO_MILESTONE = "(no milestone)";

/** One milestone's standing, in the numbers that decide what to do next. */
export type MilestoneRow = {
  readonly milestone: string;
  readonly open: number;
  /**
   * Closed `completed`. **NOT every closed issue** — closed and done are
   * different facts (an issue closed `not_planned` was never done), and the first
   * version of this table reintroduced it one function later: it printed
   * `closed` under a header reading `done`, so a lane that abandoned four of
   * ten closures reported ten completed. Caught in review of #1825.
   */
  readonly done: number;
  /** Closed for any other reason, or none: `not_planned`, `duplicate`, null. */
  readonly dropped: number;
  /** Open AND assigned — somebody says they are on it. */
  readonly claimed: number;
  /** Open with at least one OPEN blocker. A closed blocker does not block. */
  readonly blocked: number;
  /** Open, unclaimed, unblocked — anybody may start it today. */
  readonly pickable: number;
};

/** An issue as this module needs it: the five fields, and nothing else. */
export type RollupIssue = {
  readonly number: number;
  readonly state: string;
  readonly milestone?: { readonly title?: string | null } | null;
  readonly assignees?: readonly unknown[] | null;
  readonly pull_request?: unknown;
  /** REST's `state_reason`. Absent and `null` both mean nobody said. */
  readonly state_reason?: string | null;
  /** From `GET /issues/{n}/dependencies/blocked_by` — never a search qualifier. */
  readonly blockers: readonly { readonly state: string }[];
};

/** The milestone an issue belongs to, with absence spelled as a lane. */
export function milestoneOf(issue: RollupIssue): string {
  const t = issue.milestone?.title;
  return typeof t === "string" && t.trim() !== "" ? t : NO_MILESTONE;
}

/**
 * Every milestone's standing, including the one that is not a milestone.
 *
 * Pull requests are dropped: `/issues` returns them too, and a PR counted as
 * an issue inflates every lane it touches. `isPickable` is reused rather
 * than re-derived — "what may anybody start" has one owner, and a second
 * spelling here would be two deciders over one question with nothing
 * comparing them.
 *
 * Sorted by open count descending, then by name, so the biggest pile of
 * unfinished work is the first thing read. `NO_MILESTONE` sorts with the
 * rest rather than being pinned anywhere: it is a lane.
 */
export function milestoneRollup(issues: readonly RollupIssue[]): MilestoneRow[] {
  type Counts = { open: number; done: number; dropped: number; claimed: number; blocked: number; pickable: number };
  const rows = new Map<string, Counts>();
  for (const i of issues) {
    if (i.pull_request) continue;
    const key = milestoneOf(i);
    const r = rows.get(key) ?? { open: 0, done: 0, dropped: 0, claimed: 0, blocked: 0, pickable: 0 };
    if (i.state === "open") {
      r.open += 1;
      if ((i.assignees?.length ?? 0) > 0) r.claimed += 1;
      if (i.blockers.some(b => b.state === "open")) r.blocked += 1;
      if (isPickable({ state: i.state, assignees: i.assignees ?? [], blockers: i.blockers })) {
        r.pickable += 1;
      }
    } else if (i.state_reason === "completed") {
      r.done += 1;
    } else {
      // CLOSED FAILS CLOSED: an
      // unknown reason and a `null` one are NOT completions. Over-reporting
      // `done` is the reading that makes a lane look finished.
      r.dropped += 1;
    }
    rows.set(key, r);
  }
  return [...rows]
    .map(([milestone, r]) => ({ milestone, ...r }))
    .sort((a, b) => b.open - a.open || a.milestone.localeCompare(b.milestone));
}

/** What `--milestone` resolved to, including the two ways it can fail. */
export type Focus =
  | { readonly kind: "all" }
  | { readonly kind: "one"; readonly title: string }
  | { readonly kind: "unknown"; readonly asked: string; readonly known: readonly string[] };

/**
 * Resolve `--milestone`, and REFUSE a name that matches nothing.
 *
 * This is the whole reason it is a function. A focus that quietly selects
 * zero issues prints a correct-looking report with an empty body, and a typo
 * is then indistinguishable from a milestone whose work is finished — the
 * *Silent Default Substitution* shape in `.claude/rules/config-access.md`,
 * in a tool whose entire purpose is that the status is not hallucinated.
 *
 * `unknown` carries the names that DO exist, because a refusal that does not
 * say what was available is a refusal nobody can act on.
 *
 * Absent means `all`. That is the change of 2026-11-06: the default used to
 * be one hardcoded title, `"Issue intake"`, which on that day was 1 open
 * issue of 82 — so 81 were invisible in the report the status was read from.
 */
export function resolveFocus(asked: string | undefined, known: readonly string[]): Focus {
  // **Absent is `all`. Present-and-empty is a REFUSAL.** The condition used
  // to read `asked === undefined || asked.trim() === ""`, and `--milestone`
  // typed as the last argument arrives here as the empty string — a mistake
  // that then printed the unpinned report and read as if the pin had been
  // honoured.
  //
  // Nothing more is needed: an empty name matches no milestone and neither
  // keyword, so it falls through to the refusal at the bottom like any other
  // name that does not exist. A branch of its own here WAS written, and a
  // mutant deleting it left the suite 45 pass / 0 fail — a second decider
  // over a question this function already answers
  // (`.claude/rules/checks-must-be-able-to-fail.md`).
  if (asked === undefined) return { kind: "all" };

  // **A REAL milestone wins over the keyword that spells it.** GitHub titles
  // are free text, so a milestone named `all` or `none` is legal, and
  // checking the keywords first made one permanently unreachable — the
  // keyword answered, the real lane was never consulted, and nothing said
  // so. Caught in review of #1825.
  if (known.includes(asked)) return { kind: "one", title: asked };

  // `none` and the rendered label both reach the unmilestoned lane, so a
  // reader can copy the name out of the table and pass it straight back.
  if (asked === "none" || asked === NO_MILESTONE) return { kind: "one", title: NO_MILESTONE };
  if (asked === "all") return { kind: "all" };
  return { kind: "unknown", asked, known: [...known].sort() };
}

/** What a Ready reading means for whether the script may exit 0 — #1842. */
export type ReadyVerdict =
  /** The lane is below its depth, or empty while its depth is positive. */
  | "REFUSE"
  /** The lane's state could not be established. NEVER the same as fine. */
  | "UNMEASURED";

export interface ReadyRefusal {
  readonly verdict: ReadyVerdict;
  readonly count: number;
  readonly against: number | null;
  readonly why: string;
}

/**
 * Whether the Ready lane's reading lets this run exit 0 — #1842.
 *
 * The ONE decider. The script restates its answer and spells no condition of
 * its own: a second condition there would be two deciders over one input, and
 * a mutation of either would leave the other holding every case up
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 *
 * ## UNWRITTEN refuses, and the first version of this missed it
 *
 * `laneHealth` returns `UNWRITTEN`, not `SHORT`, when `count === 0` and the
 * denominator is positive — so **the SHORT branch is unreachable at zero**
 * and a gate keyed on SHORT alone exits 0 on a completely empty Ready lane,
 * which is the single case it exists for. Worse, the first control written
 * for this asserted that pass as correct, which is the "case that goes green
 * under the wrong fix" shape: it would have certified the bypass.
 *
 * Caught by the automated security review of the pushed commit, not by the
 * battery — the battery varied the health value and never asked which value
 * the producer emits at the boundary.
 *
 * ## UNMEASURED is its own answer, not silence
 *
 * A census that could not be taken is not a lane that is fine, and returning
 * `null` for it would make those two states the same bytes — the exact
 * confusion this whole report exists to remove. It gets its own verdict and
 * its own exit code at the call site.
 *
 * `NO_TARGET` is different and is NOT a refusal: it means no denominator
 * exists, so there is nothing the lane could be short OF. `OK` and `OVER` are
 * the lane working and the lane over-full; neither leaves a session with
 * nothing to start.
 *
 * ## The switch is exhaustive on purpose
 *
 * `LaneHealth` is the producer's own type and the `never` arm makes adding a
 * member a COMPILE error here rather than a silent pass. A `!==` test, or a
 * `Set` of strings, would let a seventh health value default to "fine" — and
 * that is precisely how UNWRITTEN slipped through the first time.
 */
export function readyRefusal(
  readings: readonly LaneReading[],
  /**
   * Open issues in the Ready column — the SAME number the report prints as
   * startable.
   *
   * The lane's own count is every board item in the column, closed ones
   * included, so a Ready holding three closed cards read `3 of 3 OK` while
   * the startable list showed nothing. The gate passed with no work to
   * start, which is the state it exists to catch. The count and the list
   * must come from one number or the report can disagree with itself inside
   * one page.
   */
  openInReady: number,
  /**
   * Cards in Ready this board reading could NOT see as issues — a draft, a
   * pull request. **Required, and there is no default** (ai-review round 1 of
   * #1857).
   *
   * `readyOccupancy`'s `cards` means every physical card in the lane, and the
   * only number this file had was issues-only: `boardStatus()` keeps items
   * whose content is an Issue and buckets the rest into `unseenByLane`, which
   * never reached here. So the gate read the live 2026-11-07 lane — one open
   * issue and one draft at a depth of 2 — as `1 of 2, one free slot, ROOM`,
   * while `scripts/board-ready.ts`, counting every card, read it as full.
   * **The exact disagreement #1852 exists to end survived inside the fix.**
   *
   * A default of `0` would have let a caller stay silent and be wrong, which
   * is how it was wrong in the first place. A caller that genuinely cannot
   * take the count must say so by other means; it may not say zero.
   */
  unseenInReady: number,
): ReadyRefusal | null {
  const ready = readings.find(r => r.lane === "Ready");
  // A board with no Ready row cannot be judged, and must not read as fine.
  if (ready === undefined) {
    return {
      verdict: "UNMEASURED",
      count: 0,
      against: null,
      why: "the board reading contains no Ready lane at all",
    };
  }
  // **The subtraction is `readyOccupancy`'s, not this file's** (#1852). It
  // used to be spelled here as `ready.count - openInReady`, which made this
  // the SECOND place that decided how full Ready is — and the two then
  // disagreed in production: on 2026-11-07 the writer read `2 of 2, full`
  // over every card while this read `1 of 2, SHORT` over open issues, and
  // no single site a mutation could move said which was right.
  //
  // Named rather than silently subtracted, as before: the lane disagreeing
  // with itself is a board defect somebody has to clear, and a gate that
  // quietly corrects for it hides the thing to fix.
  // **`ready.count` is issues only; the lane is not.** The sum is the whole
  // of the lane, and it is taken here rather than in the caller so the one
  // thing `readyOccupancy` is handed is the population its contract names.
  const occ = readyOccupancy(ready.count + unseenInReady, openInReady, ready.against);
  const why =
    occ.undispatchable > 0
      ? `${ready.why} — and ${occ.undispatchable} of the ${occ.cards} card(s) in this lane ` +
        `${occ.undispatchable === 1 ? "is" : "are"} not an open issue, so only ` +
        `${occ.dispatchable} can be started` +
        // The REMEDY, which is the half a count cannot carry. NOT
        // `heldReason` — that one answers the promoters' question, and its
        // ROOM arm says "Ready is at its depth", which is false of a lane
        // this gate is refusing for being SHORT. One reading, two renderings.
        `. ${undispatchableRemedy(occ)}`
      : ready.why;
  const seen = { count: openInReady, against: ready.against, why };
  // Judged on the OPEN count, so a lane filled with closed cards cannot
  // clear the gate on a number nobody can act on.
  if (ready.against !== null && openInReady < ready.against && ready.health !== "UNMEASURED") {
    return { verdict: "REFUSE", ...seen };
  }
  switch (ready.health) {
    case "SHORT":
    case "UNWRITTEN":
      return { verdict: "REFUSE", ...seen };
    case "UNMEASURED":
      return { verdict: "UNMEASURED", ...seen };
    case "OK":
    case "OVER":
    case "NO_TARGET":
      return null;
    default: {
      const unhandled: never = ready.health;
      throw new Error(
        `readyRefusal: unclassified lane health ${JSON.stringify(unhandled)}. ` +
          "Every LaneHealth must be sorted into refuse, unmeasured or fine — " +
          "defaulting a new one to fine is how UNWRITTEN bypassed this gate.",
      );
    }
  }
}

/**
 * One open item of the plan, as the report prints it.
 *
 * `reading` is the field that earns this type. An item with a command and an
 * item with `verify: null` are both "not done", and printing them as one list
 * says nine things are startable when three are: six of the nine open on
 * 2026-11-11 had no command at all, so no run of `/stage-audit` could ever
 * tick them. `.claude/rules/checks-must-be-able-to-fail.md` calls this the
 * sixth shape — two states behind one observable — and the fix is to give
 * them two spellings rather than a count.
 */
export interface LadderRow {
  /** `B4` — the stage letter and the 1-based position. */
  readonly id: string;
  readonly stage: string;
  readonly what: string;
  /** `OPEN` carries a command that can tick it. `UNVERIFIABLE` does not. */
  readonly reading: "OPEN" | "UNVERIFIABLE";
  /** Where the command can run. Absent in the document means `repo`. */
  readonly scope: ItemScope;
}

export type LadderReport =
  | { readonly kind: "UNMEASURED"; readonly why: string }
  /** #2925, SC-2822: the document holds no `stages`, so there is no ladder to read. */
  | { readonly kind: "UNWRITTEN"; readonly why: string }
  | {
      readonly kind: "READ";
      /** The stage id `nextStage` names, or `null` when every stage is complete. */
      readonly next: string | null;
      /** `nextStage`'s precondition, verbatim. `null` when nothing blocks it. */
      readonly blocked: string | null;
      /** Every open item of every stage, in ladder order. */
      readonly open: readonly LadderRow[];
      /** Stage ids complete with no retro — rule 10's gate. */
      readonly retrosOwed: readonly string[];
    };

/**
 * The plan, read rather than transcribed — #1984.
 *
 * `scripts/work-status.ts` took **zero** reads of `project-state.json` before
 * this. Its "THE AGREED ORDER" section printed a hand-typed array whose own
 * docblock called itself a known defect, and the stage ladder AGENTS.md rule
 * 10 names as the only place the plan lives appeared in no report at all. On
 * 2026-11-11 that hid nine open items — B4, D4, E1 through E5, F1, F2 — from
 * every session that read the report to decide what to work on.
 *
 * **Takes the source text, not a path.** The three ways this reading fails —
 * the file is absent, the file is not JSON, the document is not a well-formed
 * ladder — are different facts, and a function handed a parsed object cannot
 * tell the first two apart. Each gets its own `why`, because *Silent Default
 * Substitution* (`.claude/rules/config-access.md`) in this position prints an
 * empty plan, which is byte-identical to a plan with nothing left to do.
 *
 * **Well-formedness is `ladderViolations`, which is already the one decider
 * for it.** A second validator here would be two deciders over one fact: a
 * mutation of either leaves the other holding every case up, and neither
 * reads as dead.
 */
export function ladderReport(source: string | null, where: string): LadderReport {
  if (source === null) {
    return { kind: "UNMEASURED", why: `${where} could not be read, so the plan was not consulted` };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(source);
  } catch (e) {
    return {
      kind: "UNMEASURED",
      why: `${where} is not valid JSON (${e instanceof Error ? e.message : String(e)})`,
    };
  }
  if (doc !== null && typeof doc === "object" && !Array.isArray(doc)) {
    // #2957: a key outside the closed set is refused before anything reads an
    // absent key as unwritten, so a misspelled `stages` or `goal` is never an
    // absent one. Both readers of the document come through here first.
    const unknown = unknownStateKeys(doc);
    if (unknown.length > 0) {
      return {
        kind: "UNMEASURED",
        why:
          `${where} has ${unknown.length === 1 ? "a key" : "keys"} outside the known set: ` +
          `${unknown.map(k => JSON.stringify(k)).join(", ")}. The known keys are ${PROJECT_STATE_KEYS.join(", ")}; ` +
          `a misspelled key is not an absent one`,
      };
    }
    // #2925, SC-2822: a project-state.json with no `stages` key has no ladder
    // written, which is a reading, not a failure to take one. The scaffold
    // writes a consumer's file without one, and that read as UNMEASURED for the
    // whole plan. A `stages` key that is present still goes to the validator.
    if (!("stages" in doc)) {
      return { kind: "UNWRITTEN", why: `${where} holds no "stages", so there is no ladder to read` };
    }
  }
  const violations = ladderViolations(doc);
  if (violations.length > 0) {
    return {
      kind: "UNMEASURED",
      why: `${where} is not a well-formed plan: ${violations.join("; ")}`,
    };
  }
  // `ladderViolations` returning empty is what establishes the shape. The
  // cast is the assertion it already made, not a second opinion about it.
  const stages = (doc as { stages: Stage[] }).stages;
  // Review of #2948, round 2: a well-formed plan with `"stages": []` has no
  // ladder written either. Read as READ it printed "every stage is complete",
  // and `stageIsComplete` calls a stage with no items NOT complete.
  if (stages.length === 0) {
    return { kind: "UNWRITTEN", why: `${where} lists no stages, so there is no ladder to read` };
  }

  const open: LadderRow[] = [];
  for (const stage of stages) {
    for (const item of stage.items) {
      if (item.done) continue;
      open.push({
        id: item.id,
        stage: stage.id,
        what: item.what,
        reading: typeof item.verify === "string" && item.verify.trim() !== "" ? "OPEN" : "UNVERIFIABLE",
        scope: item.scope ?? "repo",
      });
    }
  }

  const next = nextStage(stages);
  return {
    kind: "READ",
    next: next === null ? null : (next.stage?.id ?? null),
    blocked: next === null ? null : next.blocked,
    open,
    retrosOwed: retrosOwed(stages),
  };
}

/** #2925, SC-2822: how both plan views say a project has no ladder written. */
export const NO_STAGES_WRITTEN = "no stages written";

/**
 * The goal the plan views show, and where it came from (#2925, SC-2822).
 *
 * `project-state.json`'s `goal.statement` when the document has a `goal`.
 * When it has none, SUCCESS.md's `## The thing` (`successThing`), which every
 * consumer already writes with `create-success`: ADR-030 decision 6, one goal
 * source per project. A goal key that is present is never replaced by
 * SUCCESS.md, so a malformed one stays UNMEASURED, and a plan the ladder
 * refuses gives the ladder's reason, as it did before.
 */
export type GoalReading =
  | { readonly kind: "READ"; readonly statement: string; readonly from: "project-state.json" | "SUCCESS.md" }
  | { readonly kind: "UNMEASURED"; readonly why: string };

export function goalReading(source: string | null, where: string, success: string | null): GoalReading {
  // The ladder first (review of #2948): a plan it refuses gives its reason
  // for the goal too, whatever SUCCESS.md says, as it did before #2925.
  const ladder = ladderReport(source, where);
  if (ladder.kind === "UNMEASURED") return { kind: "UNMEASURED", why: ladder.why };
  // READ or UNWRITTEN: the document parsed, as an object. A READ ladder
  // always has a goal (`ladderViolations`), so SUCCESS.md is read only for a
  // document with no ladder written.
  const doc = JSON.parse(source as string) as Record<string, unknown>;
  // `ladderReport` refused any key outside the closed set, so an absent
  // `goal` here is absent, never misspelled (#2957).
  if (!("goal" in doc)) {
    const lead = `${where} has no goal, so it is read from SUCCESS.md's "## The thing"`;
    if (success === null) return { kind: "UNMEASURED", why: `${lead}, and there is no SUCCESS.md` };
    if (success === UNREADABLE) return { kind: "UNMEASURED", why: `${lead}, and SUCCESS.md could not be read` };
    const thing = successThing(success);
    if (thing === null) {
      return { kind: "UNMEASURED", why: `${lead}, and that section is absent or still the template's placeholder` };
    }
    return { kind: "READ", statement: thing, from: "SUCCESS.md" };
  }
  // Read on a READ ladder, which `ladderViolations` checked, and on an
  // UNWRITTEN one, which nothing else checked.
  const goal = doc.goal;
  const statement =
    goal !== null && typeof goal === "object" && typeof (goal as { statement?: unknown }).statement === "string"
      ? ((goal as { statement: string }).statement).trim()
      : "";
  if (statement === "") return { kind: "UNMEASURED", why: `${where}'s goal has no statement` };
  return { kind: "READ", statement, from: "project-state.json" };
}

/**
 * The goal as one string: the statement, and where it came from when that was
 * SUCCESS.md. A goal from project-state.json prints as it always did.
 */
export function goalText(r: Extract<GoalReading, { kind: "READ" }>): string {
  return r.from === "SUCCESS.md"
    ? `${r.statement} (from SUCCESS.md's "## The thing": project-state.json has no goal)`
    : r.statement;
}

/** The goal line of `work-status`'s plan section. A printer; `goalReading` decides. */
export function goalLines(r: GoalReading): string[] {
  const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  return r.kind === "UNMEASURED" ? [`  Goal: UNMEASURED — ${clean(r.why)}`] : [`  Goal: ${clean(goalText(r))}`];
}

/**
 * The plan section of the report, as lines — #1984.
 *
 * A printer, not a decider: every fact here is `ladderReport`'s, and the only
 * choice made is how two different facts look different. OPEN and
 * UNVERIFIABLE get their own words on every row, because a reader scanning the
 * list for something to start must not pick an item no command can tick.
 * UNMEASURED prints its reason and no list at all — an empty list under a
 * heading is byte-identical to a plan with nothing left to do.
 */
export function ladderLines(r: LadderReport): string[] {
  // The plan is repository content any pull request can change, so its text
  // reaches a terminal only with control characters removed: an escape code in
  // an item could otherwise redraw the rows above it (security review, #2014).
  const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  if (r.kind === "UNMEASURED") return [`  UNMEASURED — ${clean(r.why)}`];
  if (r.kind === "UNWRITTEN") return [`  ${NO_STAGES_WRITTEN} — ${clean(r.why)}`];
  const out: string[] = [];
  out.push(`  Next stage: ${r.next ?? "none — every stage is complete"}`);
  if (r.blocked !== null) out.push(`  Blocked: ${clean(r.blocked)}`);
  const runnable = r.open.filter(o => o.reading === "OPEN").length;
  out.push(
    `  Open items (${r.open.length}): ${runnable} can be ticked by a command, ` +
      `${r.open.length - runnable} are UNVERIFIABLE (verify: null)`,
  );
  for (const o of r.open) {
    const text = clean(o.what);
    const what = text.length > 90 ? `${text.slice(0, 89)}…` : text;
    const scope = o.scope === "repo" ? "" : ` (${o.scope})`;
    out.push(`    ${o.reading.padEnd(12)} ${o.id.padEnd(4)} ${what}${scope}`);
  }
  out.push(`  Retros owed: ${r.retrosOwed.length > 0 ? r.retrosOwed.join(", ") : "none"}`);
  return out;
}

/**
 * The FILING CAP line (#2087, SC-2764): the trailing day's opened and closed
 * issue counts and the cap they set, under ADR-016.
 *
 * It formats a decision and decides nothing. The cap and its basis come from
 * `netGrowthCeiling` in lib/issue-filing-gate.ts, the gate's own decider, so
 * the board cannot report a cap the gate does not enforce. The numbers it
 * needs beyond that are passed in rather than imported, which keeps this
 * module free of the gate's runtime dependencies.
 */
export function netGrowthLine(
  decision: { cap: number; basis: NetGrowthBasis | null },
  caps: {
    shipCap: number;
    ceiling: number;
    queueCap: number;
    /**
     * The cap setting the gate could not read, or null. A corrupt `ship`
     * block or a malformed `board.filingsPerRun` falls back to the strict cap,
     * and that fallback must read as UNMEASURED, never as a setting (review of
     * #2089; `.claude/rules/config-access.md`, Silent Default Substitution).
     */
    unreadable: string | null;
    /**
     * Why the COMMITTED config could not be read at all — no `origin/main`
     * resolved, so nothing was read (#1964). Wins over `unreadable`: there is
     * no setting to name, and the repair is a fetch, not a config edit.
     */
    committedUnmeasured?: string | null;
    /**
     * The repository budget and the sentence that decided it, from
     * `repoFilingsCap` over the same basis (#4091). Read only for a basis a
     * committed `board.filingsPerRun` took for the budget (`forBudget`): then
     * the line prints it beside the counts, rather than a ceiling that does
     * not apply to an override.
     */
    repository?: { cap: number; why: string };
  },
): string {
  const head = `Filing cap: ${decision.cap}`;
  const queue = decision.cap < caps.queueCap ? ` (${caps.queueCap} for an engine-labelled filing)` : "";
  const basis = decision.basis;
  if (basis === null && typeof caps.committedUnmeasured === "string") {
    return (
      `${head}${queue} — UNMEASURED: ${caps.committedUnmeasured}, so the gate fell back to its strict cap ` +
      "and the net-growth ceiling does not apply. The repair is a `git fetch`, not a config edit."
    );
  }
  if (basis === null && caps.unreadable !== null) {
    return (
      `${head}${queue} — ${caps.unreadable} could not be read, so the gate fell back to its strict cap; ` +
      "that cap is UNMEASURED as a setting, and the net-growth ceiling does not apply."
    );
  }
  if (basis === null) {
    return `${head}${queue} — set by ship mode or board.filingsPerRun, so the net-growth ceiling does not apply.`;
  }
  if (basis.forBudget === true) {
    const counts =
      basis.reading === "MEASURED"
        ? `the repo opened ${basis.opened} and closed ${basis.closed} issue(s) in the last 24h`
        : `the trailing day's issue counts are UNMEASURED (${basis.why})`;
    const budget = caps.repository === undefined ? "" : `; the repository budget is ${caps.repository.cap} (${caps.repository.why})`;
    return `${head}${queue} — set by the committed board.filingsPerRun, which is also the floor under the repository budget: ${counts}${budget}.`;
  }
  if (basis.reading === "UNMEASURED") {
    return (
      `${head}${queue} — the trailing day's issue counts are UNMEASURED (${basis.why}), ` +
      `so the ceiling of ${caps.ceiling} does not apply.`
    );
  }
  const counts = `the repo opened ${basis.opened} and closed ${basis.closed} issue(s) in the last 24h`;
  if (basis.ceiling) return `${head}${queue} — ${counts}, so the net-growth ceiling applies (ADR-016).`;
  const net = basis.opened - basis.closed;
  return (
    `${head}${queue} — ${counts} (net +${net}), so the cap stays at the ship-mode ${caps.shipCap}; ` +
    `it rises to ${caps.ceiling} once closes catch up (ADR-016).`
  );
}


/**
 * Which labels hold an unplaced card out of Ready, for the card's own report
 * line. Which cards ARE held out is `scopedCandidates`' answer; this only
 * says why, so a mutation of the scope moves the list and not this sentence.
 */
function heldOutBy(labels: readonly string[]): string[] {
  return [NEEDS_CRITERION_LABEL, STATUS_VIEW_LABEL].filter(l => labels.includes(l));
}

/**
 * The two naming lines every reader of the Ready scope prints (SC-2831): the
 * unplaced cards the scope lets in, in the order Ready would pull them, and the
 * cards held out with their label. `work-status`, `board-ready`
 * and `board-mirror` all print through this, so none can say a count where
 * another names the cards. Each feeds it the pickable cards (open, unclaimed,
 * unblocked) it can see — the movers and the cards already in Ready (#3409).
 * `work-status` sees every open issue; the two writers see the board's cards,
 * and `board-ready` on a fan-out run only the freed dependents and Ready.
 * Either list empty prints nothing for it.
 */
export function namedScopeLines(
  unplaced: readonly number[],
  heldOut: readonly { number: number; labels: readonly string[] }[],
): string[] {
  const lines: string[] = [];
  if (unplaced.length > 0) {
    lines.push(
      "  Unplaced issues eligible for Ready, in the order it would pull them (milestone due date, then what each\n" +
        "  unblocks, then number; a dated milestone with no phase ranks its issues first):",
      `    ${unplaced.map(n => `#${n}`).join(" ")}`,
    );
  }
  if (heldOut.length > 0) {
    lines.push(
      "  Held out of Ready until the label is gone:",
      `    ${heldOut.map(h => `#${h.number} (${h.labels.join(", ")})`).join(" ")}`,
    );
  }
  return lines;
}

/**
 * `honoured` plus the Ready incumbents that carry the expedite label. The
 * writer keeps such a card in Ready (`incumbentDecisions`), so the naming must
 * not print it as held out; `honoured` alone is built from movers (#3409).
 */
export function honouredWithKeptExpedited(
  honoured: ReadonlySet<number>,
  readyIncumbents: readonly { number: number; labels: readonly string[] }[],
  expediteLabel: string | null,
): ReadonlySet<number> {
  if (expediteLabel === null) return honoured;
  return new Set([...honoured, ...readyIncumbents.filter(c => c.labels.includes(expediteLabel)).map(c => c.number)]);
}

/**
 * `board-ready`'s reading of the same scope, from its own decisions: the
 * candidates the scope lets in, sorted the way the writer picks them, so the
 * unplaced ones are named in the order a run would pull them.
 */
export function scopeNamingLines(
  scoped: { inScope: readonly Rankable[]; outOfScope: readonly Rankable[] },
  enginePrefix: string | null,
  honoured: ReadonlySet<number>,
): string[] {
  const drawn = [...scoped.inScope].sort(readyOrderFor(enginePrefix, honoured));
  const unplaced = drawn.filter(r => placementOf(r, enginePrefix, honoured).tier === "UNPLACED").map(r => r.number);
  return namedScopeLines(unplaced, scoped.outOfScope.map(r => ({ number: r.number, labels: heldOutBy(r.labels) })));
}

/**
 * #4457: what Ready's lane-health row reads against. `pickable` is the on-board
 * issues `board-ready` would move (the ones `candidates` keeps); `held` is the
 * on-board ones it never moves (a hold label or a DA-owned file), named in the
 * row and never counted. An off-board issue is in neither.
 */
export function readyCensus(
  pickable: readonly any[],
  candidates: readonly Rankable[],
  onBoard: (n: number) => boolean,
  // The candidates Ready may draw from (`scopedCandidates`' inScope); a needs-criterion
  // or status-view card is a candidate but out of scope: neither movable nor held.
  drawn: readonly Rankable[] = candidates,
): { pickable: number; held: number } {
  const kept = new Set<number>(candidates.map(c => c.number));
  const inScope = new Set<number>(drawn.map(c => c.number));
  const board = pickable.filter(i => onBoard(i.number));
  const movable = board.filter(i => inScope.has(i.number)).length;
  const held = board.filter(i => !kept.has(i.number)).length;
  return { pickable: movable, held };
}

/**
 * The candidates `work-status` ranks, filtered the way `board-ready` filters
 * its own (#4165): a configured hold label (`withoutHeldLabels`, #3759) and a
 * DA-owned file in the body's Files section (`withoutDaOwnedFiles`) each keep
 * an issue out, so the eligible count and list match what a run would move.
 * `pickable` is the REST issues (body and labels attached); `daOwnedLines` is
 * the shared sentence for each issue held for its files.
 */
export function workStatusCandidates(
  pickable: readonly any[],
  holdLabels: readonly string[],
  // The files an issue names, body or trusted marked comment (`issueFilesReading`).
  filesOf?: (issue: any) => readonly string[],
  // #4434: the ids whose box is not ticked; `null` leaves the order as it was.
  unticked: ReadonlySet<string> | null = null,
): { candidates: Rankable[]; daOwnedLines: string[] } {
  const byNumber = new Map<number, any>(pickable.map(i => [i.number as number, i]));
  const bodies = new Map<number, string>(pickable.map(i => [i.number as number, typeof i.body === "string" ? i.body : ""]));
  const { kept } = withoutHeldLabels(pickable.map(i => rankableReading(i, unticked)), holdLabels);
  const { kept: candidates, held } = withoutDaOwnedFiles(
    kept,
    n => bodies.get(n),
    filesOf === undefined ? undefined : n => filesOf(byNumber.get(n)),
  );
  return { candidates, daOwnedLines: heldByDaOwnedLines(held) };
}

/**
 * ADR-035 row 1b: what Ready draws from the candidates, said the way
 * the writer decides it.
 *
 * Membership is `scopedCandidates` and order is `readyOrderFor` — the same two
 * calls `scripts/board-ready.ts` and `scripts/board-mirror.ts` make — so this
 * reading cannot disagree with them. Until row 1b the report told a session
 * that Ready "never draws" an unplaced issue while the writer was drawing it.
 *
 * `drawn` is in the order the writer picks. `lines` names the unplaced cards
 * among them, as unplaced, and the cards held out with their label. A board
 * with neither prints neither line.
 */
export function readyScopeLines(
  candidates: readonly Rankable[],
  active: ActiveMilestone,
  enginePrefix: string | null,
  honoured: ReadonlySet<number>,
  total: number,
): {
  drawn: Rankable[];
  heldOut: { number: number; labels: string[] }[];
  lines: string[];
} {
  const scoped = scopedCandidates(candidates, active, honoured);
  const drawn = [...scoped.inScope].sort(readyOrderFor(enginePrefix, honoured));
  const tierOf = (r: Rankable) => placementOf(r, enginePrefix, honoured).tier;
  const unplaced = drawn.filter(r => tierOf(r) === "UNPLACED");
  const expedited = drawn.filter(r => tierOf(r) === "NEXT");
  const heldOut = scoped.outOfScope.map(r => ({ number: r.number, labels: heldOutBy(r.labels) }));
  const lines = [
    `  Eligible for Ready: ${drawn.length} of ${total} open unassigned unblocked issues (${expedited.length} work-this-next, ` +
      `${drawn.length - unplaced.length - expedited.length} placed, ${unplaced.length} unplaced (no milestone, or a milestone with no phase in its title)); ` +
      "unplaced rank after every placed issue (ADR-035). A run moves only as many as the lane has free slots, skips one that names a file a Ready card names; one not yet on the board is counted here but waits until `board-init --write` adds it",
  ];
  lines.push(...namedScopeLines(unplaced.map(r => r.number), heldOut));
  return { drawn, heldOut, lines };
}

/**
 * The milestone cell for a Ready card's line: the milestone itself when a
 * phase places it, else that it is unplaced and why.
 */
export function placementCell(milestone: string | null): string {
  if (milestone === null || milestone === "") return "unplaced, no milestone";
  return phaseOf(milestone) !== null ? milestone : `unplaced, milestone "${milestone}" has no phase`;
}

// ── conditional reads of the per-issue blocker list (#3447) ─────────────────
//
// `GET /issues/{n}/dependencies/blocked_by` has its own hourly bucket,
// reported as `core`, and `work-status` read it once per issue per run from
// two lanes: on 2026-12-02 the bucket hit 0 and neither lane could read
// Ready for 20 minutes. A conditional request (`If-None-Match`) that comes
// back 304 counts against no limit, so each page's ETag and body are kept on
// disk and an unchanged issue costs nothing.

/** One cached page of a list read: its validator and the body it validated. */
export interface EtagEntry {
  etag: string;
  body: unknown[];
  /** The `rel="next"` URL the 200 carried: a 304 need not repeat the Link header. */
  next?: string | null;
  /** When a run last read this page (200 or 304), in ms. An entry with none is dropped on save. */
  seen?: number;
}
export type EtagCache = Map<string, EtagEntry>;
/** Days a page may go unread before a save drops it (#4518). Every page a run reads is re-stamped, so only pages no run reads age out. */
export const ETAG_KEEP_DAYS = 3;
/** What a run spent: pages fetched in full, and pages a 304 confirmed. */
export interface ConditionalStats {
  fetched: number;
  notModified: number;
}

/**
 * #3547: whether a response was a core-REST call GitHub charges for. A 304
 * answering a conditional request is uncounted, and GraphQL has its own
 * bucket; everything else from the REST API is one call.
 */
export function countsAsCoreCall(url: string, status: number): boolean {
  if (status === 304) return false;
  return !/^https:\/\/api\.github\.com\/graphql(\?|$)/.test(url);
}

/** The run's last line: what it spent, so a reader can compare it with the `rate_limit` delta. */
export function coreCallsLine(calls: number): string {
  return `Core REST calls spent: ${calls}`;
}

/** A bucket the tracker says is spent: which one, where, and when it refills. */
export class RateLimitSpent extends Error {
  constructor(
    readonly resource: string,
    readonly url: string,
    readonly resetAt: string | null,
  ) {
    super(
      `UNMEASURED: rate limit spent: bucket "${resource}" is at 0 on ${url.replace(/^https:\/\/api\.github\.com/, "")}` +
        (resetAt === null ? " (no reset time in the headers)" : `; resets ${resetAt}. Blockers were not read, so nothing after this is a reading of Ready`),
    );
    this.name = "RateLimitSpent";
  }
}

/**
 * Whether a response says a bucket is spent: a 403 or 429 whose
 * `X-RateLimit-Remaining` is `0`. A 403 without that header (permissions,
 * abuse detection) is not named a quota — null, so the caller reports it as
 * the status it was.
 */
export function rateLimitReading(
  status: number,
  headers: Headers,
): { resource: string; resetAt: string | null } | null {
  if (status !== 403 && status !== 429) return null;
  if (headers.get("x-ratelimit-remaining")?.trim() !== "0") return null;
  const reset = Number(headers.get("x-ratelimit-reset"));
  return {
    resource: headers.get("x-ratelimit-resource") ?? "unknown",
    resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null,
  };
}

/**
 * The cache on disk. Absent, unparseable or the wrong shape is an EMPTY
 * cache: every read is then unconditional, which is slower and never wrong.
 * `null` is an in-memory cache.
 */
export function loadEtagCache(file: string | null): EtagCache {
  const cache: EtagCache = new Map();
  if (file === null) return cache;
  try {
    const raw = JSON.parse(readFileSync(file, "utf-8"));
    for (const [k, v] of Object.entries(raw ?? {})) {
      const e = v as EtagEntry;
      if (
        typeof e?.etag === "string" &&
        Array.isArray(e.body) &&
        (e.next === null || e.next === undefined || typeof e.next === "string")
      ) cache.set(k, e);
    }
  } catch {
    cache.clear();
  }
  return cache;
}

/**
 * Write the cache beside its final name and rename, so a reader never sees half a file.
 * Only entries read within `ETAG_KEEP_DAYS` are kept: an unstamped one (an old file's) or
 * a page no run has read lately is dead weight, and #4518's file grew to 2.1 GB of them
 * until one run's new pages made it too large to serialize. Returns `null` once written,
 * or the reason it could not be: a failed write costs the next run its 304s, and the
 * caller says so rather than swallow it.
 */
export function saveEtagCache(file: string, cache: EtagCache, now = Date.now()): string | null {
  try {
    const oldest = now - ETAG_KEEP_DAYS * 86_400_000;
    const kept: Record<string, EtagEntry> = {};
    for (const [k, e] of cache) if (typeof e.seen === "number" && e.seen >= oldest) kept[k] = e;
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(kept));
    renameSync(tmp, file);
    return null;
  } catch (e) {
    return (e instanceof Error && e.message) || String(e);
  }
}

/**
 * A paginated list read where every page is conditional. `send` is the
 * caller's credentialed request (it owns redirect and host checks) and
 * `checkNext` validates a `Link: rel="next"` URL before it is followed.
 * A 304 returns the cached body; a 200 replaces it; a spent bucket throws
 * `RateLimitSpent`; any other non-2xx throws with its status and URL.
 */
export async function conditionalList(
  firstUrl: string,
  send: (url: string, headers: Record<string, string>) => Promise<Response>,
  cache: EtagCache,
  stats: ConditionalStats,
  checkNext: (next: string, from: string) => string = n => n,
): Promise<any[]> {
  const out: any[] = [];
  let url: string | null = firstUrl;
  while (url) {
    const cached: EtagEntry | undefined = cache.get(url);
    let r: Response = await send(url, cached ? { "if-none-match": cached.etag } : {});
    // A 304 with no Link on a full page that cached no successor cannot say
    // whether the list grew a page: read it unconditionally rather than trust it.
    if (
      r.status === 304 && cached && !cached.next && cached.body.length >= 100 &&
      !/rel="next"/.test(r.headers.get("link") ?? "")
    ) {
      await r.body?.cancel().catch(() => {});
      r = await send(url, {});
    }
    let body: unknown[];
    let nextRaw: string | null;
    if (r.status === 304 && cached) {
      stats.notModified++;
      await r.body?.cancel().catch(() => {});
      body = cached.body;
      // A 304's own Link header wins: the ETag covers the body, not the link,
      // so a page that grew a successor still validates as unchanged.
      const linked = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") ?? "")?.[1];
      nextRaw = linked ?? cached.next ?? null;
      // Write a newly seen successor back, so a later 304 with no Link keeps it.
      if (linked && linked !== cached.next) cache.set(url, { ...cached, next: linked });
      // Stamp the entry the cache holds now, so the save keeps a page a run read.
      cache.get(url)!.seen = Date.now();
    } else if (r.ok) {
      body = (await r.json()) as unknown[];
      stats.fetched++;
      nextRaw = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") ?? "")?.[1] ?? null;
      const etag = r.headers.get("etag");
      if (etag) cache.set(url, { etag, body, next: nextRaw, seen: Date.now() });
      else cache.delete(url);
    } else {
      const spent = rateLimitReading(r.status, r.headers);
      await r.body?.cancel().catch(() => {});
      if (spent) throw new RateLimitSpent(spent.resource, url, spent.resetAt);
      throw new Error(`${r.status} on ${url}`);
    }
    out.push(...body);
    url = nextRaw ? checkNext(nextRaw, url) : null;
  }
  return out;
}

// ── the one data object both views render from — #3188 ──────────────────────
//
// `scripts/work-status.ts` printed as it read, so a coordinator that wanted the
// Ready lane, the open pull requests or the milestone table had to parse
// rendered text. The script now fills ONE `StatusView` as it reads, and the
// text sections and `--json` both render from it. Two renderers over one
// object cannot disagree about a row: drop a Ready row from the object and
// both views lose it.

export type SectionName = "ready" | "pullRequests" | "milestones" | "plan";
export type SectionStatus = { status: "MEASURED" | "UNMEASURED"; reason: string | null };

/**
 * #3464: which JSON key carries each section the text view prints, by the
 * title its `bar(...)` gives it, or the stated reason it has none. A section
 * in neither list fails `test/work-status-json.test.ts`, so a new text section
 * must choose: get a field, or say why a coordinator does not get it.
 */
export const JSON_SECTION_OF_BAR: Readonly<Record<string, SectionName>> = {
  "THE PLAN": "plan",
  "EVERY MILESTONE": "milestones",
  "OPEN PULL REQUESTS": "pullRequests",
  "START HERE": "ready",
};
export const JSON_OMITTED_BARS: Readonly<Record<string, string>> = {
  "WHAT IS ACTUALLY BEING WORKED": "not yet a JSON field: the section's verdicts (INVISIBLE, PARKED, UNMEASURED) join GitHub claims to local branches, so a coordinator reading only --json sees neither the verdicts nor the local-only work behind them",
  "PROMOTION CANDIDATES": "input to the Ready lane, not work to start",
  "FILING CAP": "a filing-side budget, read by the filing gate",
  "MILESTONE": "the per-issue detail of one `--milestone`; `milestones` carries its rollup row",
  "BOARD LANE HEALTH": "a human diagnosis of the lanes; its gate verdict is `readyGate`",
  "MERGED, CRITERION TICK": "a human reading of recent merges against the specs; the `criteria-progress` readout row counts ticks at origin/main and not this",
};

export type StatusView = {
  /**
   * #3464: how the run ended. `exit` is the process exit code (0, 3 and 4 from
   * the Ready gate; 2 an argument or credential refusal; 1 a thrown error) and
   * `reason` says why when it is not 0. `null` only while the run is still going.
   */
  run: { exit: number | null; reason: string | null };
  /**
   * #3464: one reading per section, so a section the run never reached is
   * UNMEASURED with a reason and never an empty list that looks like a fact.
   */
  sections: Record<SectionName, SectionStatus>;
  /** The Ready lane, in the order the text view lists it. */
  ready: { number: number; title: string; files: string[] }[];
  pullRequests: {
    number: number;
    title: string;
    head: string;
    autoMerge: boolean;
    mergeState: string;
    checks: string;
  }[];
  milestones: {
    name: string;
    open: number;
    claimed: number;
    blocked: number;
    startable: number;
    done: number;
    dropped: number;
  }[];
  /**
   * Ready cards that are not issues (drafts, pull requests) and so are absent
   * from `ready`: a short `ready` list is not a short lane without this.
   */
  readyNotShown: number;
  /**
   * The Ready gate's verdict, the one the exit code carries: OK, REFUSE (exit
   * 3) or UNMEASURED (exit 4). `ready` is the whole list the run read whatever
   * the verdict; the verdict says whether the lane is short or unmeasured.
   */
  readyGate: "OK" | "REFUSE" | "UNMEASURED" | null;
  /**
   * `goal` is null when the goal could not be read; `goalUnmeasured` then says
   * why (null when the goal was read), whatever `status` is.
   */
  plan: {
    status: "READ" | "UNWRITTEN" | "UNMEASURED";
    goal: string | null;
    goalUnmeasured: string | null;
    /** Where a READ goal came from (project-state.json or SUCCESS.md); null when no goal was read. */
    goalSource: string | null;
    next: string | null;
    /** `nextStage`'s precondition, verbatim: why the stage named in `next` may not be started. Null when nothing blocks it. */
    blocked: string | null;
    /** Stages' open items and retros owed, as the text prints them. */
    open: readonly LadderRow[];
    retrosOwed: readonly string[];
  };
};

export function newStatusView(): StatusView {
  const unread: SectionStatus = { status: "UNMEASURED", reason: "the run ended before this section was read" };
  return {
    run: { exit: null, reason: null },
    sections: { ready: { ...unread }, pullRequests: { ...unread }, milestones: { ...unread }, plan: { ...unread } },
    ready: [],
    readyNotShown: 0,
    readyGate: null,
    pullRequests: [],
    milestones: [],
    plan: { status: "UNMEASURED", goal: null, goalUnmeasured: "the run ended before the plan was read", goalSource: null, next: null, blocked: null, open: [], retrosOwed: [] },
  };
}

export function milestoneViewRows(rollup: readonly MilestoneRow[]): StatusView["milestones"] {
  return rollup.map(r => ({
    name: r.milestone,
    open: r.open,
    claimed: r.claimed,
    blocked: r.blocked,
    startable: r.pickable,
    done: r.done,
    dropped: r.dropped,
  }));
}

export function planView(goal: GoalReading, ladder: LadderReport): StatusView["plan"] {
  return {
    status: ladder.kind === "READ" && goal.kind === "UNMEASURED" ? "UNMEASURED" : ladder.kind,
    goal: goal.kind === "READ" ? goal.statement : null,
    goalUnmeasured: goal.kind === "UNMEASURED" ? goal.why : null,
    goalSource: goal.kind === "READ" ? goal.from : null,
    next: ladder.kind === "READ" ? ladder.next : null,
    blocked: ladder.kind === "READ" ? ladder.blocked : null,
    open: ladder.kind === "READ" ? ladder.open : [],
    retrosOwed: ladder.kind === "READ" ? ladder.retrosOwed : [],
  };
}

/** #3464: the plan section's reading — UNMEASURED when the ladder or the goal could not be read. */
export function planSection(goal: GoalReading, ladder: LadderReport): SectionStatus {
  if (ladder.kind === "UNMEASURED") return { status: "UNMEASURED", reason: ladder.why };
  if (goal.kind === "UNMEASURED") return { status: "UNMEASURED", reason: goal.why };
  return { status: "MEASURED", reason: ladder.kind === "UNWRITTEN" ? ladder.why : null };
}

/**
 * #3464: the code the Ready gate exits with, decided once so the object's
 * `run.exit` and the process exit read the same value.
 */
export function gateExitCode(
  refusal: { verdict: string } | null,
  codes: { short: number; unmeasured: number },
): number {
  if (refusal?.verdict === "REFUSE") return codes.short;
  if (refusal?.verdict === "UNMEASURED") return codes.unmeasured;
  return 0;
}

/**
 * #3464: the object's `run` for the gate path — the exit the process takes and
 * the reason, from the one verdict, so the two cannot be written apart.
 */
export function gateRun(
  refusal: { verdict: string; why: string } | null,
  codes: { short: number; unmeasured: number },
): { exit: number; reason: string | null } {
  return { exit: gateExitCode(refusal, codes), reason: refusal?.why ?? null };
}

/**
 * #3464: the Ready section's reading from the gate's verdict. A lane the gate
 * could not establish is UNMEASURED with its reason; a REFUSE keeps its reason
 * on a MEASURED section, because the list is whole and the lane is short.
 */
export function readySection(refusal: { verdict: string; why: string } | null): SectionStatus {
  if (refusal?.verdict === "UNMEASURED") return { status: "UNMEASURED", reason: refusal.why };
  return { status: "MEASURED", reason: refusal?.why ?? null };
}

/**
 * #3204: the Ready lane in the order `board-ready` draws with — `readyOrderFor`,
 * the one comparator — so the first line START HERE prints is the next issue by
 * the plan. The REST list arrives newest first, and printing it as fetched
 * handed a coordinator that takes the top line the wrong issue. Returns a new
 * array of the same issue objects; the input is not reordered.
 */
export function readyLaneOrder<T>(
  issues: readonly T[],
  enginePrefix: string | null,
  honoured: ReadonlySet<number>,
  unticked: ReadonlySet<string> | null = null,
): T[] {
  const cmp = readyOrderFor(enginePrefix, honoured);
  // Read each issue once: the reading scans every unticked id, so it is not repeated per comparison.
  return issues
    .map(issue => ({ issue, r: rankableReading(issue, unticked) }))
    .sort((a, b) => cmp(a.r, b.r))
    .map(x => x.issue);
}

export function readyViewLines(view: StatusView): string[] {
  if (view.ready.length === 0) return ["  NOTHING IS READY. Promote before starting — see the candidates below."];
  return view.ready.map(i => `    #${i.number} ${i.title.slice(0, 62)}`);
}

export function pullRequestViewLines(view: StatusView): string[] {
  return view.pullRequests.map(
    p => `  PR #${p.number}  ${p.mergeState.padEnd(9)} checks=${p.checks.padEnd(8)} ${p.title.slice(0, 54)}`,
  );
}

export function milestoneViewLines(view: StatusView): string[] {
  const n = (v: number) => String(v).padStart(5);
  return [
    `  ${"milestone".padEnd(52)} ${"open".padStart(5)} ${"claim".padStart(5)} ` +
      `${"block".padStart(5)} ${"pick".padStart(5)} ${"done".padStart(5)} ${"drop".padStart(5)}`,
    ...view.milestones.map(
      r =>
        `  ${r.name.slice(0, 52).padEnd(52)} ${n(r.open)} ${n(r.claimed)} ${n(r.blocked)} ` +
        `${n(r.startable)} ${n(r.done)} ${n(r.dropped)}`,
    ),
  ];
}

/**
 * #3464: the object a run that ends early prints — an argument refusal (2) or a
 * thrown error (1) — so stdout holds one object on every exit. Sections read
 * before the end stay as read; the rest say they were not.
 */
export function endedJson(view: StatusView, exit: number, reason: string): string {
  view.run = { exit, reason };
  return statusJson(view);
}

/** What `--json` prints: the object itself, nothing derived a second time. */
export function statusJson(view: StatusView): string {
  return JSON.stringify(view, null, 2);
}

/**
 * #4426: what each recently merged pull request did for the criterion it
 * served. The `criteria-progress` readout row counts ticked boxes at
 * origin/main only, so a merge that did the work and left the box unticked
 * moves nothing and looks like any other merge. This names, per merged pull
 * request, the criterion each closed issue carries and whether its box is
 * ticked, so an unticked one reads as a tick task and not as done.
 */
export interface MergedPullRequest {
  readonly number: number;
  readonly title: string;
  /** The pull request's own body, where `does not complete <id>` (#2005) excuses a criterion (#4539). Absent when not read. */
  readonly body?: string;
  /** The issues it closed (`closingIssuesReferences`), with the text the criterion is read from. */
  readonly closes: readonly { readonly number: number; readonly title: string; readonly body: string }[];
  /** The closing list did not fit one page: the reading of this pull request is short. */
  readonly closesTruncated: boolean;
}

export type MergedCriterionReading = {
  readonly pr: number;
  readonly issue: number | null;
  readonly kind: "UNTICKED" | "EXCUSED" | "NOT OWED" | "SERVES NONE" | "NAMES NONE" | "CLOSES NO ISSUE";
  readonly criterion: string | null;
  readonly title: string;
};

/**
 * One reading per (pull request, closed issue, criterion). `criteria` is
 * `closingCriteria(root)`: `null` is UNMEASURED and is handed back by the
 * caller, never read here as "nothing is unticked".
 */
export function mergedCriterionReadings(
  merged: readonly MergedPullRequest[],
  criteria: { readonly ids: readonly string[]; readonly unticked: readonly string[] },
): MergedCriterionReading[] {
  const unticked = new Set(criteria.unticked);
  const out: MergedCriterionReading[] = [];
  for (const pr of merged) {
    if (pr.closes.length === 0) {
      out.push({ pr: pr.number, issue: null, kind: "CLOSES NO ISSUE", criterion: null, title: pr.title });
      continue;
    }
    for (const issue of pr.closes) {
      const answer = criterionAnswer(issue, criteria.ids);
      if (answer.names.length > 0) {
        for (const id of answer.names) {
          const kind = !unticked.has(id) ? "NOT OWED" : excusesCriterion(pr.body ?? "", id) ? "EXCUSED" : "UNTICKED";
          out.push({ pr: pr.number, issue: issue.number, kind, criterion: id, title: issue.title });
        }
      } else {
        out.push({ pr: pr.number, issue: issue.number, kind: answer.servesNone ? "SERVES NONE" : "NAMES NONE", criterion: null, title: issue.title });
      }
    }
  }
  return out;
}

/** The section's lines: a verdict line, then every UNTICKED reading, then the rest counted. */
export function mergedCriterionLines(
  merged: readonly MergedPullRequest[],
  criteria: { readonly ids: readonly string[]; readonly unticked: readonly string[] } | null,
  windowHours: number,
): string[] {
  if (criteria === null) {
    return [`  UNMEASURED: the criteria in specs/ could not be read, so ${merged.length} merged pull request(s) were not judged for a tick.`];
  }
  const rows = mergedCriterionReadings(merged, criteria);
  const owed = rows.filter(r => r.kind === "UNTICKED");
  const excused = rows.filter(r => r.kind === "EXCUSED");
  const count = (k: MergedCriterionReading["kind"]) => rows.filter(r => r.kind === k).length;
  const lines = [
    `  ${merged.length} pull request(s) merged in ${windowHours}h; ${owed.length} reading(s) name a criterion whose box is still UNTICKED ` +
      `(${excused.length} excused by the pull request's own "${DOES_NOT_COMPLETE} <id>", ${count("NOT OWED")} not owed a tick (ticked, retired or ambiguous id), ${count("SERVES NONE")} serve none, ${count("NAMES NONE")} name none, ${count("CLOSES NO ISSUE")} close no issue).`,
  ];
  for (const r of owed) {
    lines.push(`    PR #${r.pr} -> #${r.issue} serves ${r.criterion}, UNTICKED: tick it (sync-sc-status --only ${r.criterion}) or file the tick issue`);
  }
  if (excused.length > 0) {
    lines.push(`    excused, not owed a tick here: ${excused.map(r => `PR #${r.pr} ${r.criterion}`).join(", ")}`);
  }
  for (const pr of merged.filter(p => p.closesTruncated)) {
    lines.push(`    PR #${pr.number}: its closing list did not fit one page, so its criteria are read short`);
  }
  return lines;
}

/**
 * The account whose merges the readout's `criteria-progress` row judges is `board.pipelineAccount`; no login is
 * built in (#5151). Unset reads as UNMEASURED naming that key, never as a default: the caller prints the message.
 */
export function mergedAuthor(pipelineAccount: string | null | undefined): string {
  if (pipelineAccount === undefined || pipelineAccount === null || pipelineAccount.trim() === "") {
    throw new Error("board.pipelineAccount is not set, so no account is known whose merges this row judges");
  }
  const login = pipelineAccount.trim();
  // The login goes into a search query as `author:<login>`: a value with a space or a qualifier would add terms.
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/.test(login)) {
    throw new Error(`board.pipelineAccount is ${JSON.stringify(pipelineAccount)}, which must be a GitHub login`);
  }
  return login;
}

/** The window of that row (#4426). */
export const MERGED_WINDOW_HOURS = 24;

/**
 * The read deadline for one work-status request, each redirect hop its own request (#4459). A
 * socket that outlived a laptop sleep can sit with nothing arriving; without a deadline the run
 * never reaches UNMEASURED. The abort rejects with a TimeoutError, which the script's uncaught
 * handler reads as `UNMEASURED: the run threw: …`.
 */
export const READ_TIMEOUT_MS = 60_000;

/** `init` with a deadline signal added; a caller's own signal is kept. */
export function withReadTimeout(init: RequestInit, ms: number = READ_TIMEOUT_MS): RequestInit {
  return { ...init, signal: init.signal ?? AbortSignal.timeout(ms) };
}
