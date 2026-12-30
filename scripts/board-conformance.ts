#!/usr/bin/env bun
/**
 * `rungate board-conformance` — does the board say what the spec says?
 *
 * This is item **B5** of the ladder in `project-state.json`, and it is the
 * plan's terminal condition: the overall goal's verify command is this
 * command with no arguments, and B1, B2, B3, B4 and B6 are each one of its
 * readings. Read the ladder for what any of that means; nothing here
 * restates a done-condition (AGENTS.md rule 10).
 *
 * ## Why the refusal was written before the command
 *
 * Six verify commands and the plan's own goal all run this one program. A
 * skeleton that exits 0 turns every one of them green in a single commit —
 * "green on the exit code, witnessing the wrong mechanism" from
 * `.claude/rules/checks-must-be-able-to-fail.md`, aimed at the instrument
 * that measures the whole plan. So the first thing this file does is
 * refuse, and `test/board-conformance.test.ts` proves it by running a
 * mutant copy — the refusal constant below rewritten to zero — beside the
 * real one on the same input.
 *
 * Three states, never two. A reading is `met`, `short`, or **`unmeasured`**
 * — and unmeasured refuses. A board nobody could read has not passed; it
 * has not been read, and `.claude/rules/config-access.md` names conflating
 * those *Silent Default Substitution*. With no `--snapshot` every reading
 * is unmeasured, which is why this command exits 1 on a clean checkout
 * today and will keep doing so until B1..B4 and B6 wire their sources.
 *
 * ## No relative imports, on purpose
 *
 * The mutant is a copy of this file in a temp directory. A relative import
 * would fail to resolve there, the mutant would exit non-zero, and every
 * case would read as "caught" while witnessing nothing. Keep this file
 * self-contained.
 */
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { parseArgs } from "util";

/**
 * The one exit code every refusal routes through, declared exactly once.
 *
 * `test/board-conformance.test.ts` asserts both halves of that sentence —
 * one assignment, and no exit call carrying its own numeric literal —
 * because an inlined one elsewhere would survive the mutation and hold up
 * a case that nothing was really catching. Those two assertions scan this
 * file's text, so do not spell either pattern in a comment.
 */
export const REFUSE_EXIT = 1;

/**
 * Printed on stderr with a refusal, only when every reading
 * the exit counts that is not met was MEASURED and short (met readings may sit
 * beside the short one; none unmeasured, no source failure).
 * A crash, a rate limit or an unreadable board exits the same code without it,
 * so a consumer that must tell "the board is short" from "the tool failed"
 * (SC-2850: a merge-base take) reads this marker, never the exit code.
 */
export const MEASURED_SHORT_MARKER = "board-conformance: MEASURED SHORT";

/** A snapshot of the board, as the readings need to see it. */
export interface BoardIssue {
  number: number;
  /**
   * Issue numbers this one is blocked by, as GitHub's own edges. Absent when
   * the links were not read for this issue — never an empty list in disguise.
   */
  blockedBy?: number[];
  /**
   * The board's Criteria column for this issue — a mirror of the body.
   *
   * **Absent means the producer did not read it. `null` means it read it
   * and the column is empty.** Those are different facts and writing both
   * as `null` would have `criteria-field` report `0 of N — N short` for a
   * column nothing queried, which is a number nobody measured.
   *
   * This is the opposite convention from `BoardCriterion.satisfiedByIssue`,
   * where an omitted key must NOT count as covered. Both point the same
   * way: toward refusing to claim. There, absence reading as met would
   * certify nothing; here, absence reading as short would invent a
   * measurement.
   */
  criteriaField?: string | null;
  labels: string[];
}

export interface BoardCriterion {
  id: string;
  /** The open issue that will satisfy it, or null. */
  satisfiedByIssue: number | null;
  /** Already true in the tree and needing no issue. */
  recordedTrue?: boolean;
  /**
   * The spec places it outside every phase — Blocked, Not adopted —
   * deliberate, or Not observable here — as written (SC-2778). Named apart and
   * out of both sides of `criterion-coverage`; never covered by an issue.
   */
  outside?: string;
  /** Placed under a value the engine does not know — the reading goes UNMEASURED (SC-2778). */
  unknownPlacement?: string;
}

/**
 * One phase of the spec, and whether the board carries its milestone.
 *
 * The phase population is what makes the `milestones` reading able to fail.
 * `scripts/board-snapshot.ts` says why the issue population cannot: an
 * "engine issue" is only identifiable by the milestone it sits in, so
 * *every engine issue sits in a milestone* is true by construction.
 */
export interface BoardPhase {
  phase: number;
  /** The criteria the spec's Phase placement table puts in this phase. */
  criteria: string[];
  /** `unchanged` means the live milestone already IS the derived one. */
  milestoneState: "create" | "rename" | "update" | "unchanged" | null;
  /**
   * #4159: set by the producer on a pull request only, on a phase whose milestone
   * description `plan-spec` would rewrite on merge (`update`) while the board still
   * carries exactly what origin/main's spec derives: the PR's own spec diff moved the
   * placement and only the merge writes the board. `from` and `to` are the criteria
   * counts in the board's description and in the head's spec. Absent anywhere else.
   */
  pendingPlacement?: { from: number; to: number };
}

export interface BoardSnapshot {
  issues: BoardIssue[];
  criteria: BoardCriterion[];
  phases: BoardPhase[];
  /**
   * The project's work-queue label, carried as DATA rather than read here.
   *
   * It arrives on the snapshot for a mechanical reason as well as a design
   * one. `test/board-conformance.test.ts` builds a mutant copy of this file
   * in an `mkdtemp` directory, and a relative import makes that copy fail
   * to load — which reads as a refusal on the merits and leaves every
   * negative case witnessing nothing
   * (`.claude/rules/self-referential-tests.md`). `scripts/board-snapshot.ts`
   * already imports `readQueueLabel`, so the producer resolves it and this
   * file stays import-free.
   *
   * **Absent means the producer never resolved one**, and `queue-label`
   * goes UNMEASURED rather than counting 0 — same convention as
   * {@link closedBlockers}.
   */
  queueLabel?: string | null;
  /**
   * The CLOSED issues that at least one engine issue names as a blocker.
   *
   * **Absent means the producer never read closed issues. `[]` means it
   * read them and there are none.** Same convention as
   * {@link BoardIssue.criteriaField}, and here for the sharper reason:
   * every snapshot written before #1704 was open-only, and reading its
   * silence as "there are none" reproduces the defect against every one
   * of them. `blocked-by-edges` goes UNMEASURED on an absent key rather
   * than narrowing quietly.
   *
   * It is NOT part of any denominator. A closed issue is finished work,
   * so it is not an engine issue; what it widens is only what an edge may
   * RESOLVE to. See {@link resolvableBlocker}.
   */
  closedBlockers?: number[];
  /**
   * The OPEN issues that at least one engine issue names as a blocker and
   * that are NOT on the board (#3415): they exist and are open, but are not
   * engine issues — a release, say, that serves no criterion, or one labelled
   * without a milestone.
   *
   * Same convention as {@link closedBlockers}: **absent means the producer
   * never read them, `[]` means it read them and there are none**, and
   * `blocked-by-edges` goes UNMEASURED on an absent key. Not part of any
   * denominator; it widens only what an edge may RESOLVE to. A number that
   * is no issue at all is on neither list and still reads SHORT.
   */
  openBlockers?: number[];

  /**
   * EVERY spec in the tree and whether its criteria are placed — SC-2615.
   *
   * The five readings above are engine-scoped: `phases` comes from the one
   * spec named in `board.engineSpec`, so a spec with no `### Phase placement`
   * table contributes no phases, raises no milestone, appears in no lane and
   * is indistinguishable from a spec with no work left. That is the
   * flattering reading of the two. 1 of 26 specs had a table on 2026-10-29.
   *
   * **Absent means the sweep was never taken**, and `spec-placement` goes
   * UNMEASURED — same convention as {@link closedBlockers}, and for the same
   * reason: an absent sweep and a tree of fully-placed specs produce the
   * identical empty list.
   */
  specPlacements?: SpecPlacementRow[];

  /**
   * The deferral bank — SC-2734. **Absent means it was never read**, and
   * `spec-placement` goes UNMEASURED as soon as any spec declares itself
   * deferred: an unread bank is not an empty one.
   */
  specDeferrals?: SpecDeferral[];

  /**
   * `board.engineSpec` and `board.milestonePrefix` as the config holds
   * them — SC-2776. The engine spec's own `board:` block must agree with
   * both, or the disagreement is reported by name.
   *
   * **Absent means the producer never read the config**, and
   * `spec-placement` goes UNMEASURED: whether the engine spec opts itself
   * in is then unknown, which is not the same as known to agree. `null` in
   * either field is a config that sets nothing there, so there is nothing
   * for the block to disagree with.
   */
  engineConfig?: { spec: string | null; prefix: string | null };

  /**
   * EVERY open issue in the repository and what it says it serves — SC-2616.
   *
   * Distinct from {@link issues}, which is the engine milestone's issues. 25
   * of 71 open issues named no criterion on 2026-10-30 and the two states —
   * *has not said* and *says it serves none* — rendered identically, so the
   * population that needs work could not be separated from the population
   * that is finished thinking.
   *
   * **Absent means repository-wide issues were never read**, and
   * `criteria-named` goes UNMEASURED.
   */
  repoIssues?: RepoIssueCriteria[];

  /**
   * The ordering the plan implies, and whether the tracker carries it — SC-2617.
   *
   * 0 of 71 open issues carried a `blocked by` edge on 2026-10-30, which
   * makes every ordering claim prose. `blocked-by-edges` above asks the
   * question of the five engine issues; this asks it of every edge the
   * dependency plan derives.
   *
   * **Absent means the plan was never derived**, and `dependency-edges` goes
   * UNMEASURED rather than reporting a tracker with no ordering as a tracker
   * that needs none.
   */
  plannedEdges?: PlannedEdge[];
  /**
   * Each open issue placed from an accepted ADR row, with that row's Files
   * cell and the issue's own "Files this will change" — #2951.
   *
   * **Absent means the placements were never read** (an ADR that could not be
   * read, or no repository to read them from), and `files-drift` goes
   * UNMEASURED. `[]` means they were read and no open issue is placed from a
   * row. An entry whose `issueFiles` is null is an issue whose Files section
   * could not be read: UNMEASURED too, named, never counted as a match.
   */
  placedFiles?: PlacedFiles[];

  /**
   * Work the repository DECLARES, and what each piece points at — SC-2752.
   *
   * Every unticked criterion in an in-scope spec (one that states criteria
   * and opts in with `board: { scope: active }`, SC-2776 — the population
   * `spec-placement` measures), and every open stage item in `project-state.json`.
   * A commitment written into a file is indistinguishable from one never
   * made until something reads the file and asks for its tracker object;
   * thirteen were found by hand on 2026-11-09 (#1938-#1946, #1948-#1951).
   *
   * **Absent means the producer never read it**, and `declared-work` goes
   * UNMEASURED — same convention as {@link closedBlockers}.
   */
  declaredWork?: DeclaredWork[];

  /**
   * EVERY open issue in ANY phase-milestone family, with the board's Criteria
   * column — #2223, stage item E4.
   *
   * Distinct from {@link issues}, which is the one family `--prefix` names
   * (B4's population). E4 is "the board column reflects the bodies" for the
   * rest of the specs too, and measuring it on `issues` would restate B4's
   * done-condition (AGENTS.md rule 10).
   *
   * **Absent means the producer never read the column for them**, and
   * `criteria-field-all` goes UNMEASURED. A row without `criteriaField` is a
   * column that was not read for that issue, the same convention as
   * {@link BoardIssue.criteriaField}.
   */
  familyIssues?: FamilyIssue[];

  /**
   * Every open issue a consumer filed (`from-consumer`), with when it was
   * filed, its milestone and its verdict marker — SC-2783, ADR-020.
   *
   * `takenAt` is when the producer read it, so the age is a property of the
   * snapshot and not of whoever reads it later. **Absent means it was never
   * read**, and `consumer-intake` goes UNMEASURED.
   */
  consumerIntake?: ConsumerIntake;
}

/** The consumer-filed issues and when they were read — SC-2783. */
export interface ConsumerIntake {
  takenAt: string;
  issues: ConsumerIntakeIssue[];
}

/** One open consumer-filed issue — SC-2783. */
export interface ConsumerIntakeIssue {
  number: number;
  createdAt: string;
  milestone: string | null;
  /** The verdict a trusted marker comment records, or null for none. */
  verdict: string | null;
}

/** How long a consumer issue may wait for an answer before it is overdue — SC-2783. */
export const CONSUMER_INTAKE_GRACE_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * The consumer issues older than the grace period with neither a verdict
 * marker nor a milestone — SC-2783. Either one answers the report; a
 * milestone a person set counts as much as a triage verdict.
 */
export function consumerIntakeOverdue(intake: ConsumerIntake): ConsumerIntakeIssue[] {
  const at = Date.parse(intake.takenAt);
  return intake.issues.filter(
    i => i.verdict === null && i.milestone === null && at - Date.parse(i.createdAt) > CONSUMER_INTAKE_GRACE_MS,
  );
}

/**
 * The consumer-filed issues still inside {@link CONSUMER_INTAKE_GRACE_MS},
 * by number — SC-2795, #2589. `criteria-named` does not count the ones that
 * name nothing as short: triage has the same two days to give them a
 * criterion that `consumer-intake` gives it to give them a verdict, and one
 * constant decides both, so the two readings start counting an issue at the
 * same millisecond.
 *
 * **An intake that was never read, or read at no time, graces nobody**, and
 * neither does a row whose filing time is not a time. Both are one fact: an
 * unparseable time is `NaN`, the age is then `NaN`, and `NaN <= x` is
 * false, so the row is counted. There is deliberately no second guard for it
 * — two deciders that agree are one decider nobody can tell is dead. A grace
 * the snapshot could not establish never makes the reading easier.
 */
export function consumerGrace(b: BoardSnapshot): Set<number> {
  if (b.consumerIntake === undefined) return new Set();
  const at = Date.parse(b.consumerIntake.takenAt);
  return new Set(
    b.consumerIntake.issues
      .filter(i => at - Date.parse(i.createdAt) <= CONSUMER_INTAKE_GRACE_MS)
      .map(i => i.number),
  );
}

/** One open issue in some phase-milestone family — #2223 / E4. */
export interface FamilyIssue {
  number: number;
  /** The milestone family: `Pipeline`, `Convergence`, or `""` for bare `Phase N` titles. */
  family: string;
  /** Absent: not read. `null`: read and empty. */
  criteriaField?: string | null;
}

/** One piece of declared work — SC-2752. */
export interface DeclaredWork {
  /** `criterion`: an unticked criterion in an in-scope spec. `stage-item`: an open item in project-state.json. */
  kind: "criterion" | "stage-item";
  /** The criterion id, or the stage item id. */
  id: string;
  /** Where it is declared: the spec's repo-relative path, or `project-state.json`. */
  source: string;
  /**
   * A stage item's own `issue` field, or `null` when it names none. Absent on
   * a criterion, which is accounted for by an open issue NAMING it, read from
   * {@link BoardSnapshot.repoIssues} — the one decider of what an issue names.
   */
  issue?: number | null;
  /** A criterion its spec places outside every phase, as written — SC-2778. Never unaccounted. */
  outside?: string;
  /** A criterion placed under a value the engine does not know — `declared-work` goes UNMEASURED (SC-2778). */
  unknownPlacement?: string;
  /**
   * The ADR whose acceptance this change introduces and whose Decomposition
   * row names this criterion (#2323). Its issue is filed when that ADR merges,
   * so until then it is planned, named apart, and never unaccounted.
   */
  planned?: string;
  /**
   * origin/main ticks this criterion and the tree being read does not — #4167.
   * The tree is older than main, so its carrier closing on main is expected:
   * named apart in {@link Reading.later}, never unaccounted.
   */
  tickedOnMain?: true;
}

/**
 * The declared work no open issue accounts for, in declaration order — SC-2752.
 *
 * A criterion is accounted for when some open issue names it; a stage item
 * when its `issue` is an OPEN issue. A stage item pointing at a closed or
 * nonexistent issue names nothing: the work it declared is still not done and
 * the tracker no longer says so, which is the `readsIssueRefs` battery's
 * dangling reference.
 */
export function declaredWorkUnaccounted(b: BoardSnapshot): DeclaredWork[] {
  const open = new Set((b.repoIssues ?? []).map(i => i.number));
  const named = new Set((b.repoIssues ?? []).flatMap(i => i.names));
  // SC-2778: a criterion the spec parks outside every phase is declared, not
  // owed — asking for its issue asks for work the spec says cannot start.
  // #2323: a criterion an unmerged ADR plans has no issue YET, because the
  // merge is what files it — owed, but not by anybody who could have filed it.
  // #4167: and one main ticked after this tree, whose carrier closed on main.
  return (b.declaredWork ?? []).filter(w => w.outside === undefined && w.planned === undefined && w.tickedOnMain === undefined).filter(w =>
    w.kind === "criterion" ? !named.has(w.id) : !(typeof w.issue === "number" && open.has(w.issue)),
  );
}

/** One spec in the repository-wide placement sweep — SC-2615. */
export interface SpecPlacementRow {
  /** Repo-relative, as `lib/spec-placement.ts`'s sweep spells it. */
  path: string;
  /**
   * `NO_CRITERIA` is separate from `UNPLANNED` deliberately: a spec that
   * states nothing to place genuinely has no work in it, and a spec that
   * states twelve and places none has twelve. `UNREADABLE` makes the whole
   * reading unmeasured rather than shortening the list, because a shorter
   * list is exactly what a tree with fewer specs produces.
   */
  state: "PLANNED" | "UNPLANNED" | "NO_CRITERIA" | "UNREADABLE";
  /** How many criteria the spec states, and how many its table places. */
  criteria: number;
  placed: number;
  /** The spec declares `scope: deferred` (or the legacy `board-scope: deferred`) — SC-2734. */
  deferred?: boolean;
  /**
   * What the spec's own `board:` frontmatter declares — SC-2776. Absent for
   * a spec that declares nothing, which is never measured, whatever else it
   * carries (ADR-018 Decision 8).
   *
   * Carried WHOLE from `boardDeclaration` in `lib/spec-placement.ts`, where
   * the keys the engine knows are listed once: a new setting passes through
   * here without this file naming it.
   */
  board?: RowBoard;
}

/** A spec's `board:` declaration as the snapshot carries it — SC-2776. */
export interface RowBoard {
  /** `active` is the only scope measured. */
  scope: string;
  /** Every setting the block declares, as text — `settings.prefix`, and any key added later. */
  settings: Record<string, string>;
  /** What stops the declaration being read as written, each reported by name. */
  problems: string[];
}

/** The spec opts itself in — SC-2776. THE one test of membership, for every reader here. */
const optedIn = (s: SpecPlacementRow): boolean => s.board?.scope === "active";

/** One entry in the deferral bank, `.claude/spec-deferral-ratchet.json` — SC-2734. */
export interface SpecDeferral {
  path: string;
  criteria: number;
}

/**
 * The deferred rows that disagree with the bank, by name — SC-2734.
 *
 * An EQUALITY in both directions and on the count: a spec deferred that the
 * bank does not hold, a banked spec no longer deferred, and a deferred spec
 * whose criteria count moved are each a difference. So a member swapped for
 * another reads as two differences, never as an unchanged population.
 */
export function deferralDifferences(rows: readonly SpecPlacementRow[], bank: readonly SpecDeferral[]): string[] {
  const live = new Map(rows.filter(r => r.deferred === true).map(r => [r.path, r.criteria]));
  const banked = new Map(bank.map(d => [d.path, d.criteria]));
  const out: string[] = [];
  // A path banked twice is a bank that disagrees with itself. The Map keeps
  // only the last entry, so without this the other one vanishes unread.
  const seen = new Set<string>();
  for (const d of bank) {
    if (seen.has(d.path)) out.push(`${d.path} is in the bank more than once`);
    seen.add(d.path);
  }
  for (const [path, n] of live) {
    if (!banked.has(path)) out.push(`${path} is deferred and not in the bank`);
    else if (banked.get(path) !== n) out.push(`${path} states ${n} criteria and the bank holds ${banked.get(path)}`);
  }
  for (const path of banked.keys()) if (!live.has(path)) out.push(`${path} is in the bank and no longer deferred`);
  return out;
}

/**
 * Every `board:` declaration the reading cannot take as written, by name — SC-2776.
 *
 * Three kinds, each one sentence naming the spec:
 * - what the producer reported about a spec's own block (an unknown scope
 *   value, an active spec with no prefix, a block that is not YAML);
 * - a row both active and deferred, which no single block can say;
 * - the engine spec's block disagreeing with `board.engineSpec` or
 *   `board.milestonePrefix`, or the config never read at all.
 */
export function boardDeclarationProblems(
  rows: readonly SpecPlacementRow[],
  engine: BoardSnapshot["engineConfig"],
): string[] {
  const out = rowDeclarationProblems(rows);
  if (engine === undefined) {
    out.push("board.engineSpec and board.milestonePrefix were never read, so whether the engine spec opts itself in is unknown");
    return out;
  }
  if (engine.spec === null) return out;
  const row = rows.find(r => r.path === engine.spec);
  if (row === undefined) out.push(`board.engineSpec names ${engine.spec}, which the specs/ sweep did not find`);
  else if (!optedIn(row)) {
    out.push(`${engine.spec} is board.engineSpec and its frontmatter does not opt it in — it needs a board: block with scope: active`);
  } else if (engine.prefix !== null && row.board?.settings.prefix !== engine.prefix) {
    const declared = row.board?.settings.prefix;
    out.push(
      `${engine.spec} declares board.prefix ${declared === undefined ? "(none)" : JSON.stringify(declared)} and board.milestonePrefix is ${JSON.stringify(engine.prefix)}`,
    );
  }
  return out;
}

/**
 * What each spec's own `board:` declaration could not say, by name — the half
 * of {@link boardDeclarationProblems} that needs no config. `declared-work`
 * refuses on it too (SC-2778): a spec whose declaration is unreadable has an
 * unknown membership, so the population it would be counted in is unknown.
 */
export function rowDeclarationProblems(rows: readonly SpecPlacementRow[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    for (const p of r.board?.problems ?? []) out.push(`${r.path}: ${p}`);
    if (optedIn(r) && r.deferred === true) out.push(`${r.path} is read as both active and deferred`);
  }
  return out;
}

/** One open issue, and the criteria it names — SC-2616. */
export interface RepoIssueCriteria {
  number: number;
  /** The criterion ids the issue names. Empty is a BLANK cell, not a denial. */
  names: string[];
  /**
   * Criterion ids the issue names that this tree's specs lack and origin/main's
   * carry — #4233. A release final's tree is the last candidate's tag, older than
   * main, so an issue placed during the soak cites ids the tree cannot answer.
   * Absent or empty on main itself, and for an id neither spec has.
   */
  namesOnMain?: string[];
  /**
   * Set when the issue declares that it serves no criterion.
   *
   * This is the whole point of the criterion: `names: []` with this false is
   * an issue nobody has answered for, and `names: []` with it true is a
   * decision somebody made. Folding them together is what #1717 found
   * already folded.
   */
  servesNone: boolean;
}

/** One placed issue's file list beside its ADR row's — #2951. */
export interface PlacedFiles {
  issue: number;
  /** The row's outcome, which is the issue's title. */
  outcome: string;
  /** The ADR the row is in, as a repository path. */
  adr: string;
  /** The row's Files cell. */
  rowFiles: string[];
  /** The issue's "Files this will change", or null when that section could not be read. */
  issueFiles: string[] | null;
}

/** One edge the dependency plan derives, and whether the tracker has it — SC-2617. */
export interface PlannedEdge {
  /** The issue that should carry the edge. */
  blocked: number;
  /** The issue it should be blocked by. */
  blocker: number;
  /** True when the tracker already carries this exact edge. */
  present: boolean;
}

export type ReadingStatus = "met" | "short" | "unmeasured";

export interface Reading {
  name: string;
  /** The ladder item that owns wiring this reading to its real source. */
  item: string;
  what: string;
  status: ReadingStatus;
  measured: number;
  target: number;
  why: string;
  /**
   * The rows that are short, by name. Empty when the reading is met, and
   * empty for a reading that has no way to name them.
   *
   * A ratio is not a refusal somebody can act on. SC-2615 and SC-2616 both
   * say so in their own words — *"or the spec is reported UNPLANNED by
   * name"*, *"reported as a refusal naming the issue"* — and `23 of 26`
   * names nothing. Computed only when the reading is short, so a met
   * reading cannot pay for a list nobody reads.
   */
  offenders: string[];
  /**
   * Rows the reading leaves out of BOTH sides because the spec declares them
   * outside every phase — SC-2778. Named on every reading that took a
   * measurement, met or short, in a line of their own (ADR-018 Decision 5):
   * a criterion that silently left the denominator is indistinguishable from
   * one nobody wrote down. Always set by `takeReading`; optional so a Reading
   * built elsewhere (a test, a formatter caller) need not invent an empty list.
   */
  declared?: string[];
  /**
   * Rows left out of BOTH sides because an ADR this change accepts plans them,
   * and its merge files their issues (#2323). Named apart like {@link declared},
   * under their own heading so a planned criterion never reads as parked.
   */
  planned?: string[];
  /**
   * Rows not counted short because they are still inside a grace window —
   * SC-2795: a consumer-filed issue in its first two days that names no
   * criterion. They stay in the denominator, so a board of nothing else is
   * met rather than 0 of 0, and they are named apart like {@link declared},
   * so an issue the grace held back is never one nobody can see.
   */
  graced?: string[];
  /**
   * Phases counted met because their milestone only waits for this pull request's
   * merge to be written (#4159, `pending-placement`): named apart from a pass and from
   * a short. Empty off a pull request, where nothing is pending.
   */
  pending?: string[];
  /** Criteria origin/main ticked after the tree read, named apart from the figure: a #4167 criterion is left out of the count, a #4233 one is counted as named and listed here too. */
  later?: string[];
  /**
   * Set (to true, never false) on a report-only reading — #2951. It is
   * printed and emitted like the others and is NOT counted in any exit:
   * `conformant`, the whole-board verdict and `--reading` all ignore it.
   */
  reportOnly?: true;
}

interface ReadingSpec {
  name: string;
  item: string;
  what: string;
  /**
   * True when this measure consumes an ISSUE NUMBER pointing at another
   * row of the board — `satisfiedByIssue`, `blockedBy`.
   *
   * Declared rather than inferred, because the test battery needs to know
   * which readings a dangling-reference board is supposed to move. A
   * reading that reads a reference and does NOT validate it stays `met`
   * under that board, which is indistinguishable from a reading that
   * holds no references at all — so "it did not move" cannot be the
   * signal. This flag is the membership the battery predicts.
   *
   * **Adding a reading that resolves an issue number means setting this
   * and validating the reference.** Rounds 1, 2 and 5 of #1697 were the
   * same hole found three times, one reading at a time.
   */
  readsIssueRefs: boolean;
  /**
   * True for a reading that is reported and not counted — #2951, Jason's call
   * of 2026-11-29, the way ADR-028 decision 4 starts its checks. Copied onto
   * the {@link Reading}, where every consumer of the exit reads it.
   */
  reportOnly?: boolean;
  /**
   * Why this reading cannot be TAKEN against this board, or null.
   *
   * Separate from `measure` because the two answer different questions. A
   * measure says how much of the population conforms; this says whether the
   * population was read at all. Collapsing them means expressing "nobody
   * looked" as a ratio, and every ratio is a claim.
   *
   * Consulted before `measure`, so a reading that cannot be taken never
   * produces a number for anyone to quote.
   */
  unreadable?: (board: BoardSnapshot) => string | null;
  /** How many of `target` are conformant, and out of how many. */
  measure: (board: BoardSnapshot) => { measured: number; target: number };
  /**
   * The non-conformant rows, named. Consulted ONLY when the reading is
   * short, so it never costs a met run and can never change a verdict.
   *
   * A reading with no `offenders` of its own prints a ratio, which is what
   * the five engine readings did and still do. The three repository-wide
   * ones have populations in the dozens, where a ratio is unactionable.
   */
  offenders?: (board: BoardSnapshot) => string[];
  /** The rows declared outside every phase, named — see {@link Reading.declared}. */
  declared?: (board: BoardSnapshot) => string[];
  /** The rows an unmerged ADR plans, named — see {@link Reading.planned}. */
  planned?: (board: BoardSnapshot) => string[];
  /** The rows inside a grace window, named — see {@link Reading.graced}. */
  graced?: (board: BoardSnapshot) => string[];
  /** The phases counted met only because the merge will write their milestone — see {@link Reading.pending}. */
  pending?: (board: BoardSnapshot) => string[];
  /** The criteria main ticked after this tree — see {@link Reading.later}. */
  later?: (board: BoardSnapshot) => string[];
  /**
   * Why 0 of 0 is a PASS on this board, or null — #2645. Consulted only when
   * the measure counts nothing, so it can never change a reading that took a
   * number. Null keeps the frame's rule that an empty population is
   * UNMEASURED; a reason turns it MET and is printed as the reading's why.
   */
  finished?: (board: BoardSnapshot) => string | null;
}

/**
 * The engine is finished: the population was read, no engine issue is open,
 * and every engine criterion the phases count is recorded true — #2645.
 *
 * The issue-scoped readings (B3, B4, B6) count open engine issues, so on a
 * finished engine each is 0 of 0, and the frame reads that as nobody having
 * looked. It is the opposite: the board was read, and the work is done. What
 * separates the two is the criteria population, which the producer emits only
 * when a board is configured and read. An empty board — no criteria, no
 * issues — still answers null here and stays UNMEASURED.
 */
export function engineFinished(b: BoardSnapshot): string | null {
  if (b.issues.length !== 0) return null;
  const counted = b.criteria.filter(c => c.outside === undefined);
  if (counted.length === 0 || !counted.every(c => c.recordedTrue === true)) return null;
  return (
    `no engine issue is open and all ${counted.length} engine criteria are recorded true — ` +
    "the engine is finished, so there is no issue left for this reading to check"
  );
}

/** The issue numbers actually on the board, for resolving a reference. */
const onBoard = (b: BoardSnapshot): Set<number> => new Set(b.issues.map(i => i.number));

/**
 * True for an open issue `criteria-named` holds back — SC-2795: inside a
 * consumer's grace window AND naming nothing. One predicate for the measure,
 * the offenders and the named-apart list, so the three cannot disagree.
 */
/** The tail of a `later` entry for a criterion main added after the tree — #4233; the formatter groups on it. */
const ADDED_ON_MAIN = "added on main after this tree";

/** The open issues `criteria-named` counts short: naming nothing, declaring nothing, not held back. */
const namesNothing = (b: BoardSnapshot): RepoIssueCriteria[] => {
  const held = heldBack(b);
  return b.repoIssues!.filter(i => i.names.length === 0 && !i.servesNone && !held(i) && (i.namesOnMain ?? []).length === 0);
};
const heldBack = (b: BoardSnapshot) => {
  const young = consumerGrace(b);
  // #4233: an issue counted named from origin/main is not held back either, or the grace line would name it twice.
  return (i: RepoIssueCriteria): boolean => young.has(i.number) && i.names.length === 0 && !i.servesNone && (i.namesOnMain ?? []).length === 0;
};

/**
 * What a `blockedBy` edge is allowed to point at — #1704.
 *
 * Open engine issues, PLUS the closed issues and the open off-board issues
 * (#3415, `openBlockers`) a producer recorded as named by one. Deliberately not {@link onBoard} widened: that set answers "is
 * this an engine issue", and `criterion-coverage` asks it about a
 * criterion's `satisfiedByIssue`. A criterion pointed at a finished issue
 * is NOT covered — the work is done and the criterion still is not true —
 * while an edge pointed at a finished issue has resolved perfectly. Two
 * questions about the same numbers, so two sets, and the test names an
 * input on which they must disagree.
 *
 * Without this, `blocked-by-edges` flipped MET -> SHORT the first time an
 * engine issue closed: a finished blocker and a typo were both simply
 * absent from the open population, and nothing in the board could tell
 * them apart. It would have broken on the event the order exists to
 * produce, with no change to the board that caused it.
 */
const resolvableBlocker = (b: BoardSnapshot): Set<number> =>
  new Set([...b.issues.map(i => i.number), ...(b.closedBlockers ?? []), ...(b.openBlockers ?? [])]);

/**
 * How a placed issue's file list differs from its row's, or null when it is
 * the same set — #2951. One decider for the measure and the offenders.
 */
function filesDiffer(p: PlacedFiles): string | null {
  const have = new Set(p.issueFiles ?? []);
  const want = new Set(p.rowFiles);
  const missing = [...want].filter(f => !have.has(f));
  const extra = [...have].filter(f => !want.has(f));
  if (missing.length === 0 && extra.length === 0) return null;
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`its row lists ${missing.join(", ")} and the issue does not`);
  if (extra.length > 0) parts.push(`the issue lists ${extra.join(", ")} and its row does not`);
  return parts.join("; ");
}

/** What a pending-placement line starts with: the stage ladder reads it off a passing reading to name it apart (#4159). */
export const PENDING_PLACEMENT_MARKER = "PENDING-PLACEMENT";
/** A phase whose milestone waits only for this pull request's merge (#4159). */
export const isPendingPlacement = (p: BoardPhase): boolean => p.milestoneState === "update" && p.pendingPlacement !== undefined;

/**
 * The five readings, and the ladder item that owns each one's source.
 *
 * The measures are deliberately simple ratios: B5 ships the frame and the
 * refusal, and each of B1, B2, B3, B4 and B6 sharpens its own reading when
 * it wires the real source. What B5 fixes is that none of them can report
 * "met" without having counted something.
 */
export const READINGS: readonly ReadingSpec[] = [
  {
    name: "milestones",
    item: "B1",
    what: "every criterion the spec places sits in a phase whose milestone the board already carries",
    readsIssueRefs: false,
    // Counted in CRITERIA, not phases. A phase holding fourteen criteria
    // and one holding one are not the same amount of plan with no home,
    // and a phase count would call the board 90% conformant while the
    // largest phase on it did not exist.
    //
    // `unchanged` and nothing else. `create` is a missing milestone;
    // `rename` and `update` are a milestone whose title or criteria list
    // has drifted from the table, which is a board saying something the
    // spec does not — the exact thing this command asks about.
    //
    // #4159: and an `update` the producer marked `pendingPlacement` — the board is
    // what main's spec derives and only this pull request's own spec diff moved
    // the phase, so the merge's `specs-placed` write is what makes it equal.
    measure: b => ({
      measured: b.phases
        .filter(p => p.milestoneState === "unchanged" || isPendingPlacement(p))
        .reduce((n, p) => n + p.criteria.length, 0),
      target: b.phases.reduce((n, p) => n + p.criteria.length, 0),
    }),
    pending: b =>
      b.phases
        .filter(isPendingPlacement)
        .map(p => `${PENDING_PLACEMENT_MARKER} phase ${p.phase}: milestone description ${p.pendingPlacement!.from} to ${p.pendingPlacement!.to} criteria, written by plan-spec on merge`),
  },
  {
    name: "criterion-coverage",
    item: "B2",
    what: "every engine criterion names an open issue, or is recorded as already true",
    readsIssueRefs: true,
    // `typeof === "number"`, not `!== null`. A criterion object that simply
    // OMITS the field is `undefined`, and `undefined !== null` is true — so
    // a B2 generator relying on ordinary object omission rather than an
    // explicit null would have every uncovered criterion counted as covered.
    // That is this command's own failure mode, inverted: a reading reporting
    // met on data it never saw.
    //
    // And the number has to name an issue that is ON the board. A stale
    // reference, a typo or a renumbered issue is a pointer to nothing, and
    // counting it is the same defect one level deeper: coverage asserted
    // against data the reading never looked at.
    // SC-2778. A placement value the engine does not know is refused by
    // name: counting the criterion as missing or as declared would each be a
    // guess about what the spec meant.
    unreadable: b => {
      const unknown = b.criteria.filter(c => c.unknownPlacement !== undefined);
      return unknown.length === 0
        ? null
        : `the spec places criteria under values the engine does not know: ` +
            unknown.map(c => `${c.id} is placed ${JSON.stringify(c.unknownPlacement)}`).join("; ");
    },
    // A criterion declared outside every phase leaves BOTH sides — so an
    // issue that happens to name it is never counted as covering it.
    measure: b => {
      const counted = b.criteria.filter(c => c.outside === undefined);
      return { measured: counted.length - uncoveredCriteria(b).length, target: counted.length };
    },
    // Named, because a count alone cannot tell a shortfall main already has from
    // one criterion swapped for another: SC-2850 compares this output between a
    // pull request's head and its merge base, and needs the names to do it.
    offenders: b => uncoveredCriteria(b).map(c => `${c.id} names no open issue on the board`),
    declared: b => b.criteria.filter(c => c.outside !== undefined).map(c => `${c.id} — ${c.outside}`),
    // #4182: the same line `declared-work` prints, for a criterion whose ADR is in this change.
    planned: b => plannedCriteria(b).map(w => `${w.id} (${w.source}) — ${w.planned}`),
  },
  {
    name: "blocked-by-edges",
    item: "B3",
    what: "every blocked-by link on an engine issue resolves to an open or a finished issue, so what is next is computed",
    readsIssueRefs: true,
    // EVERY edge has to resolve, and `some` is not that.
    //
    // The reading exists so "what is next" can be computed from the graph:
    // an issue blocked by a number naming nothing is blocked by something
    // that can never close, so it never surfaces as next and the graph is
    // wrong. One real edge beside a stale one is still a wrong graph, which
    // is why this is `every` and not `some` — round 7 caught the two
    // disagreeing, with this comment already asserting `every`.
    //
    // An issue with NO links passes (#2433, ADR-021 decision 4: "every link
    // on an engine issue resolves"). Until ADR-021 this also required every
    // issue outside the lowest phase to carry an edge — phase order written
    // as links, so a phase was a gate. Phase is a sort order now, and an
    // issue nothing blocks is startable, not a hole in the graph.
    // An absent `closedBlockers` is NOT an empty one. A snapshot written
    // before #1704 read open issues only, so it cannot tell a finished
    // blocker from a typo — and treating its silence as "there are none"
    // is exactly the reading that broke. The denominator is unchanged by
    // either answer, so this is a statement about whether anybody looked.
    // An issue whose links were not read is not an issue with no links:
    // now that "no links" passes, an omitted `blockedBy` read as `[]` would
    // be the flattering reading, so it is UNMEASURED by name.
    unreadable: b => {
      const unread = b.issues.filter(i => i.blockedBy === undefined).map(i => `#${i.number}`);
      if (unread.length > 0) {
        return `the blocked-by links were not read for ${unread.length} issue(s) (${unread.slice(0, 5).join(", ")}) — that is not an issue with no links`;
      }
      if (b.issues.length === 0) return null;
      if (b.closedBlockers === undefined) {
        return (
          `closed issues were never read, so an edge to a FINISHED blocker is indistinguishable ` +
          `from an edge to one that never existed — both absent from the ${b.issues.length} open ` +
          `issue(s) on this board`
        );
      }
      return b.openBlockers !== undefined
        ? null
        : `open issues off the board were never read, so an edge to one (a release, say) is ` +
          `indistinguishable from an edge to one that never existed (#3415)`;
    },
    measure: b => {
      const present = resolvableBlocker(b);
      return {
        measured: b.issues.filter(
          i => i.blockedBy!.every(n => present.has(n)),
        ).length,
        target: b.issues.length,
      };
    },
    finished: engineFinished,
  },
  {
    name: "criteria-field",
    item: "B4",
    what: "the board's Criteria column is populated for every engine issue",
    readsIssueRefs: false,
    // ANY issue missing the key, not all of them. A partial read is not a
    // read: dropping the unread rows from the denominator makes this
    // reading easier to satisfy the less of the board was looked at, and
    // `1 of 1` is the most flattering sentence this command can produce.
    unreadable: b => {
      const unread = b.issues.filter(i => !("criteriaField" in i)).map(i => `#${i.number}`);
      return unread.length === 0
        ? null
        : `the Criteria column was not read for ${unread.length} of ${b.issues.length} issue(s) ` +
            `(${unread.slice(0, 5).join(", ")}${unread.length > 5 ? ", …" : ""}) — that is not an empty column`;
    },
    measure: b => ({ measured: b.issues.filter(i => (i.criteriaField ?? "").trim() !== "").length, target: b.issues.length }),
    finished: engineFinished,
  },
  {
    name: "queue-label",
    item: "B6",
    what: "every engine issue carries the queue label, so the queue is the label",
    readsIssueRefs: false,
    // The label is CONFIGURED, and this reading no longer knows its name on
    // its own. Before #1727 it spelled `"engine"` and was the only thing
    // that did, so `plan-issues --decompose --write` could create seven
    // issues without it and take this reading MET 12 of 12 → 5 of 12 — a
    // writer failing a reading it never consults. Both now go through
    // `readQueueLabel`, so there is ONE answer to mutate rather than two
    // that agree (`.claude/rules/checks-must-be-able-to-fail.md`).
    unreadable: b =>
      typeof b.queueLabel === "string" && b.queueLabel.trim() !== ""
        ? null
        : "no queue label is in the snapshot — set `board.queueLabel` in .claude/rungate/config.json and " +
          "re-take it. A tree that never named a queue has not got an empty one, so this is UNMEASURED " +
          "rather than 0 of N.",
    measure: b => {
      // Non-null here: `unreadable` above refused every other case, and
      // `takeReading` runs it first.
      const label = b.queueLabel!;
      return { measured: b.issues.filter(i => i.labels.includes(label)).length, target: b.issues.length };
    },
    finished: engineFinished,
  },
  {
    name: "spec-placement",
    item: "E1",
    what: "every criterion in every opted-in spec sits in a phase, or its spec is named UNPLANNED",
    readsIssueRefs: false,
    // Counted in CRITERIA, not specs — the same choice B1 makes and for the
    // same reason. A spec stating fourteen unplaced criteria and one stating
    // a single unplaced criterion are not the same amount of plan with no
    // home, and `25 of 26 specs` would call a tree conformant while the
    // largest body of unplanned work in it sat outside every phase.
    //
    // `NO_CRITERIA` specs contribute 0 to both sides. A spec with nothing to
    // place is neither conformant nor short; putting it in the denominator
    // would make the reading unsatisfiable, and putting it in the numerator
    // would let a tree of empty specs read as fully planned.
    unreadable: b => {
      if (b.specPlacements === undefined) {
        return "the specs/ sweep was never taken, so no spec's placement was read — that is a " +
          "producer that did not look, not a tree whose specs are all placed";
      }
      // ONE unreadable spec makes the whole reading unmeasured, not a
      // shorter list — `lib/spec-placement.ts` takes the same position, and
      // a shorter list is exactly what a tree with fewer specs produces.
      const broken = b.specPlacements.filter(s => s.state === "UNREADABLE").map(s => s.path);
      if (broken.length > 0) {
        return `${broken.length} spec(s) could not be read (${broken.slice(0, 5).join(", ")}` +
          `${broken.length > 5 ? ", …" : ""}), so the sweep covers an unknown fraction of the tree`;
      }
      // SC-2734. A deferred spec leaves the measure only when the bank agrees
      // with it exactly; otherwise the population is not one anybody banked.
      const anyDeferred = b.specPlacements.some(s => s.deferred === true);
      if (anyDeferred && b.specDeferrals === undefined) {
        return "specs declare themselves deferred and the deferral bank (.claude/spec-deferral-ratchet.json) " +
          "was not read, so the population being measured is not one anybody banked";
      }
      const diff = deferralDifferences(b.specPlacements, b.specDeferrals ?? []);
      if (diff.length > 0) return `the deferred specs disagree with .claude/spec-deferral-ratchet.json: ${diff.join("; ")}`;
      // SC-2776. A declaration the engine could not read leaves the spec's
      // membership unknown, so the population is not one anybody declared.
      const declared = boardDeclarationProblems(b.specPlacements, b.engineConfig);
      return declared.length === 0 ? null : `the specs' board: declarations cannot be read as written: ${declared.join("; ")}`;
    },
    // SC-2776: only the specs that opt themselves in. A spec with no
    // `board:` block is out of both sides, whatever table it carries.
    measure: b => {
      const specs = b.specPlacements!.filter(s => s.state !== "NO_CRITERIA" && optedIn(s));
      return {
        measured: specs.reduce((n, s) => n + s.placed, 0),
        target: specs.reduce((n, s) => n + s.criteria, 0),
      };
    },
    offenders: b =>
      b.specPlacements!
        .filter(s => s.state === "UNPLANNED" && optedIn(s))
        .map(s => `${s.path} — ${s.criteria - s.placed} of ${s.criteria} criteria in no phase`),
  },
  {
    name: "criteria-named",
    item: "E2",
    what: "every open issue names the criteria it serves, or declares that it serves none",
    readsIssueRefs: false,
    // A DECLARED `servesNone` counts; a blank cell does not. Those are the
    // two states SC-2616 exists to separate, and the whole criterion is that
    // they rendered identically — 25 of 71 open issues named nothing on
    // 2026-10-30 and nothing could say which of them had been decided.
    //
    // Reading `names.length > 0 || servesNone` rather than `names.length > 0
    // || names !== undefined` on purpose: an issue whose body says nothing
    // is not an issue that says it serves nothing, and a normaliser cannot
    // invent the difference.
    unreadable: b =>
      b.repoIssues === undefined
        ? "the repository's open issues were never read, so no issue's criteria were seen — " +
          "`issues` above is the engine milestone only, which is a different population"
        : null,
    //
    // SC-2795: a consumer-filed issue that names nothing is not counted
    // short for its first two days (`consumerGrace`) and is named apart.
    // The denominator stays EVERY open issue, as `consumer-intake`'s does:
    // shrinking it to the ungraced ones made a board of nothing but young
    // consumer issues 0 of 0, which this frame reads as UNMEASURED (#2592).
    measure: b => ({
      measured: b.repoIssues!.length - namesNothing(b).length,
      target: b.repoIssues!.length,
    }),
    offenders: b =>
      namesNothing(b).map(i => `#${i.number} — names no criterion and does not declare that it serves none`),
    graced: b => b.repoIssues!.filter(heldBack(b)).map(i => `#${i.number}`),
    // #4233: a criterion only origin/main's specs carry counts as named, and
    // the line says which ids were taken from main.
    later: b =>
      b.repoIssues!
        .filter(i => i.names.length === 0 && !i.servesNone)
        .flatMap(i => (i.namesOnMain ?? []).map(id => `${id} (#${i.number}) — ${ADDED_ON_MAIN}`)),
  },
  {
    name: "criteria-field-all",
    item: "E4",
    what: "the board's Criteria column is populated for every open issue in every phase-milestone family, not only the engine's",
    readsIssueRefs: false,
    // The same two refusals as B4's `criteria-field`, over a different
    // population. ANY row missing the key is unread, never short: dropping
    // it from the denominator would make the reading easier the less of the
    // board was looked at.
    unreadable: b => {
      if (b.familyIssues === undefined) {
        return (
          "the open issues of every milestone family were never read with their Criteria column — " +
          "`issues` above is the engine family only, which is B4's population"
        );
      }
      const unread = b.familyIssues.filter(i => !("criteriaField" in i)).map(i => `#${i.number}`);
      return unread.length === 0
        ? null
        : `the Criteria column was not read for ${unread.length} of ${b.familyIssues.length} family issue(s) ` +
            `(${unread.slice(0, 5).join(", ")}${unread.length > 5 ? ", …" : ""}) — that is not an empty column`;
    },
    measure: b => ({
      measured: b.familyIssues!.filter(i => (i.criteriaField ?? "").trim() !== "").length,
      target: b.familyIssues!.length,
    }),
    offenders: b =>
      b.familyIssues!
        .filter(i => (i.criteriaField ?? "").trim() === "")
        .map(i => `#${i.number} (${i.family}) — the Criteria column is empty`),
  },
  {
    name: "dependency-edges",
    item: "E3",
    what: "every dependency an accepted ADR declares between open issues is a blocked-by edge on the tracker, so what is next is computed",
    readsIssueRefs: true,
    // ADR-021 decision 4: MET when `plan-deps` would add nothing, SHORT naming
    // what is missing. The plan is what accepted ADRs' Decomposition tables
    // declare (SC-2606), so a tracker with no declared link between two open
    // issues is ordinary — and counted over the EDGES it read 0 of 0, which
    // this frame calls UNMEASURED, failing E3 and F2 on main (#2432). So the
    // denominator is the open issues, as `consumer-intake`'s is: "no open
    // issue is missing a link planning declared for it", asked of a
    // population that was read.
    //
    // BOTH endpoints have to resolve, and that is why this carries
    // `readsIssueRefs`. An edge naming an issue that is not in the open
    // population points at something that can never close, so the blocked
    // issue never surfaces as next. A blocker that is not open makes its
    // issue owe; a WAITING end that is not open is the two readings
    // disagreeing, and is UNMEASURED rather than dropped from the count.
    //
    // Resolved against `repoIssues`, not `onBoard`: the plan is repo-wide
    // and `issues` is the engine milestone, so resolving against the engine
    // population would report every edge outside it as dangling.
    unreadable: b => {
      if (b.plannedEdges === undefined) {
        return "the dependency plan was never derived, so no ordering was compared against the " +
          "tracker — a tracker with no edges is not a tracker that needs none";
      }
      if (b.repoIssues === undefined) {
        return "the repository's open issues were never read, so an edge pointing at a number cannot " +
          "be told from an edge pointing at nothing";
      }
      const open = new Set(b.repoIssues.map(i => i.number));
      const stray = [...new Set(b.plannedEdges.filter(e => !open.has(e.blocked)).map(e => `#${e.blocked}`))];
      return stray.length === 0
        ? null
        : `the plan has ${stray.join(", ")} waiting, which is not among the open issues read, so the two readings disagree`;
    },
    measure: b => {
      const open = new Set(b.repoIssues!.map(i => i.number));
      const owing = new Set(b.plannedEdges!.filter(e => !(e.present && open.has(e.blocker))).map(e => e.blocked));
      return { measured: b.repoIssues!.length - owing.size, target: b.repoIssues!.length };
    },
    offenders: b => {
      const open = new Set(b.repoIssues!.map(i => i.number));
      return b.plannedEdges!
        .filter(e => !(e.present && open.has(e.blocker)))
        .map(e =>
          !open.has(e.blocker)
            ? `#${e.blocked} blocked by #${e.blocker} — #${e.blocker} is not an open issue, so this edge resolves to nothing`
            : `#${e.blocked} blocked by #${e.blocker} — an accepted plan declares it and the tracker does not carry it`,
        );
    },
  },
  {
    name: "files-drift",
    item: "#2951",
    what: "each issue placed from an accepted ADR row lists the same files as that row, so an amendment to a row's Files cell reaches the issue or is named",
    readsIssueRefs: false,
    // #2951, Jason's call of 2026-11-29: REPORT-ONLY. It is printed and
    // emitted and is not counted in any exit, the way ADR-028 decision 4
    // starts its checks. The reason is Stage F's F2, which is done on this
    // command exiting 0: a counted reading would make that depend on a new
    // check and turn it red on the first drift on rungate's own board.
    //
    // Files are compared as SETS. An order is not a change; a file added or
    // dropped is, and so is one swapped for another of the same count.
    reportOnly: true,
    unreadable: b => {
      if (b.placedFiles === undefined) {
        return "the placed issues' file lists were never read against their ADR rows, so a changed Files cell " +
          "could not be told from none";
      }
      const unread = b.placedFiles.filter(p => p.issueFiles === null).map(p => `#${p.issue}`);
      return unread.length === 0
        ? null
        : `${unread.join(", ")} carr${unread.length === 1 ? "ies" : "y"} no readable "Files this will change", ` +
            "so its list could not be compared with its row";
    },
    measure: b => ({
      measured: b.placedFiles!.filter(p => filesDiffer(p) === null).length,
      target: b.placedFiles!.length,
    }),
    offenders: b =>
      b.placedFiles!.flatMap(p => {
        const d = filesDiffer(p);
        return d === null ? [] : [`#${p.issue} (${p.adr}) ${d}`];
      }),
    finished: () => "the placements were read and no open issue is placed from an accepted ADR row",
  },
  {
    name: "declared-work",
    item: "SC-2752",
    what: "every unticked criterion in an in-scope spec and every open stage item names an open issue",
    // A stage item's `issue` is an issue number, validated against the OPEN
    // set in `declaredWorkUnaccounted` — so this joins the battery's
    // dangling-reference sweep rather than crediting a pointer to nothing.
    readsIssueRefs: true,
    // Both halves of the question must have been read. Declared work with no
    // issue set to resolve it against would blame every row on a lookup that
    // never happened; an issue set with no declared work has nothing to ask.
    unreadable: b => {
      if (b.declaredWork === undefined) {
        return "declared work was never read — no unticked criteria and no stage items reached the snapshot, " +
          "which is not the same as a repository that declares none";
      }
      if (b.repoIssues === undefined) {
        return "open issues were never read, so whether any of them accounts for the declared work is unknown";
      }
      // SC-2778, and PR #2308's round 7: the population is the opted-in
      // specs, so a spec whose declaration cannot be read makes it unknown.
      const declarations = rowDeclarationProblems(b.specPlacements ?? []);
      if (declarations.length > 0) {
        return `a spec's board: declaration cannot be read, so which specs declare work is unknown: ${declarations.join("; ")}`;
      }
      const unknown = b.declaredWork.filter(w => w.unknownPlacement !== undefined);
      return unknown.length === 0
        ? null
        : `criteria are placed under values the engine does not know: ` +
            unknown.map(w => `${w.id} (${w.source}) is placed ${JSON.stringify(w.unknownPlacement)}`).join("; ");
    },
    measure: b => {
      const total = b.declaredWork!.filter(w => w.outside === undefined && w.planned === undefined && w.tickedOnMain === undefined).length;
      return { measured: total - declaredWorkUnaccounted(b).length, target: total };
    },
    offenders: b => declaredWorkUnaccounted(b).map(w => `${w.id} (${w.source}) names no open issue`),
    declared: b => b.declaredWork!.filter(w => w.outside !== undefined).map(w => `${w.id} (${w.source}) — ${w.outside}`),
    // Every planned row, parked or not: an ADR about to file an issue for a
    // criterion the spec parks is worth seeing on both lines.
    planned: b => b.declaredWork!.filter(w => w.planned !== undefined).map(w => `${w.id} (${w.source}) — ${w.planned}`),
    later: b => b.declaredWork!.filter(w => w.tickedOnMain !== undefined).map(w => `${w.id} (${w.source}) — ticked on main after this tree`),
  },
  {
    name: "consumer-intake",
    item: "SC-2783",
    what: "every consumer-filed issue older than two days carries a verdict marker or a milestone",
    readsIssueRefs: false,
    // The denominator is EVERY open issue, not the consumer ones: a
    // repository nobody has filed into is conformant, and counting only
    // consumer issues would make it 0 of 0, which this frame reads as
    // UNMEASURED — every repository without consumers would fail its board.
    // The question is therefore "no open issue is an unanswered consumer
    // report", asked of a population that was read.
    unreadable: b => {
      if (b.consumerIntake === undefined) {
        return "consumer-filed issues were never read with their comments, so whether any waits unanswered is unknown";
      }
      if (b.repoIssues === undefined) return "open issues were never read, so the intake has nothing to be counted against";
      if (Number.isNaN(Date.parse(b.consumerIntake.takenAt))) {
        return `the intake's read time ${JSON.stringify(b.consumerIntake.takenAt)} is not a time, so no issue's age is known`;
      }
      // A consumer row outside the open population would be dropped by the
      // ratio below, and the reading would get easier the more it disagreed.
      const open = new Set(b.repoIssues.map(i => i.number));
      const stray = b.consumerIntake.issues.filter(i => !open.has(i.number)).map(i => `#${i.number}`);
      return stray.length === 0
        ? null
        : `consumer issue(s) ${stray.join(", ")} are not among the open issues read, so the two readings disagree`;
    },
    measure: b => ({
      measured: b.repoIssues!.length - consumerIntakeOverdue(b.consumerIntake!).length,
      target: b.repoIssues!.length,
    }),
    offenders: b =>
      consumerIntakeOverdue(b.consumerIntake!).map(
        i => `#${i.number} — filed by a consumer at ${i.createdAt}, and carries neither a verdict marker nor a milestone`,
      ),
  },
];

export const READING_NAMES: readonly string[] = READINGS.map(r => r.name);

/**
 * Take one reading.
 *
 * `board` is null when nothing could be read — no snapshot, or one this
 * command cannot parse. That is UNMEASURED and it refuses.
 *
 * **An empty board is UNMEASURED too.** A reading whose target is 0 is
 * satisfied by counting nothing, which is the vacuous-assertion shape in
 * `.claude/rules/checks-must-be-able-to-fail.md`: `0 of 0` would report
 * `met` and a board with no issues on it would certify the whole plan.
 */
export function takeReading(spec: ReadingSpec, board: BoardSnapshot | null): Reading {
  const taken = takeReadingCounted(spec, board);
  return spec.reportOnly === true ? { ...taken, reportOnly: true } : taken;
}

function takeReadingCounted(spec: ReadingSpec, board: BoardSnapshot | null): Reading {
  const base = { name: spec.name, item: spec.item, what: spec.what };
  if (board === null) {
    // **THE REASON NAMES THE CALLER, NOT THE READING.** This said
    // `${spec.item} has not wired this reading's source yet` — a claim that
    // the reading is unimplemented — for every caller that simply had no
    // board to hand it. `main` can no longer reach this arm at all (#1718:
    // every source either produces a board or returns a reason), so the one
    // way here is an API caller passing null, and that is what it now says.
    return { ...base, status: "unmeasured", measured: 0, target: 0, why: "no board snapshot was passed to this reading, so nothing was measured — that is a caller with no board, not a board with nothing on it", offenders: [], declared: [], planned: [], graced: [] };
  }
  const why = spec.unreadable?.(board) ?? null;
  if (why !== null) return { ...base, status: "unmeasured", measured: 0, target: 0, why, offenders: [], declared: [], planned: [], graced: [] };
  const { measured, target } = spec.measure(board);
  const declared = spec.declared?.(board) ?? [];
  const planned = spec.planned?.(board) ?? [];
  const graced = spec.graced?.(board) ?? [];
  const pending = spec.pending?.(board) ?? [];
  const later = spec.later?.(board) ?? [];
  if (target === 0) {
    // #2645: a reading may say why counting nothing is a pass HERE. Without a
    // reason the frame's rule stands.
    const done = spec.finished?.(board) ?? null;
    if (done !== null) return { ...base, status: "met", measured, target, why: done, offenders: [], declared, planned, graced, pending, later };
    return { ...base, status: "unmeasured", measured, target, why: "the board carries nothing for this reading to count, so 0 of 0 is not a pass", offenders: [], declared, planned, graced, pending, later };
  }
  if (measured >= target) return { ...base, status: "met", measured, target, why: `${measured} of ${target}`, offenders: [], declared, planned, graced, pending, later };
  // Named only here. A met reading never pays for the list, and an
  // UNMEASURED one must not print rows — it did not read the population it
  // would be naming them out of.
  return {
    ...base,
    status: "short",
    measured,
    target,
    why: `${measured} of ${target} — ${target - measured} short`,
    offenders: spec.offenders?.(board) ?? [],
    declared,
    planned,
    graced,
    pending,
    later,
  };
}

export function takeReadings(board: BoardSnapshot | null): Reading[] {
  return READINGS.map(spec => takeReading(spec, board));
}

/**
 * True when every COUNTED reading is `met`. Any other status refuses.
 * A report-only reading (#2951) is left out of both sides: it is named in the
 * output and never in the verdict.
 */
export function conformant(readings: readonly Reading[]): boolean {
  const counted = readings.filter(r => r.reportOnly !== true);
  return counted.length > 0 && counted.every(r => r.status === "met");
}

/**
 * How many offending rows a short reading prints before it stops.
 *
 * A cap, not a sample: the line below says how many were withheld, so the
 * reader is never told a truncated list is the whole one.
 */
export const OFFENDERS_SHOWN = 10;

/** The counted criteria no board issue covers and none is recorded true: one decider for `criterion-coverage`'s measure and its offenders. */
function uncoveredCriteria(b: BoardSnapshot): BoardSnapshot["criteria"] {
  const present = onBoard(b);
  const planned = new Set(plannedCriteria(b).map(w => w.id));
  return b.criteria.filter(
    c =>
      c.outside === undefined &&
      // #4182: an ADR this change accepts plans its issue; the merge files it.
      !planned.has(c.id) &&
      !((typeof c.satisfiedByIssue === "number" && present.has(c.satisfiedByIssue)) || c.recordedTrue === true),
  );
}

/**
 * The criterion rows an accepted ADR in this change plans — #4182. Read from
 * the same `DeclaredWork.planned` mark `declared-work` reads, which
 * `plannedByUnmergedAdr` sets: one ADR reader, not a second. Only criteria
 * the engine reading also counts are listed, in the board's own order.
 */
function plannedCriteria(b: BoardSnapshot): DeclaredWork[] {
  const ids = new Set(b.criteria.filter(c => c.outside === undefined).map(c => c.id));
  return (b.declaredWork ?? []).filter(w => w.kind === "criterion" && w.planned !== undefined && ids.has(w.id));
}

export function formatReading(r: Reading): string {
  const mark = r.status === "met" ? "MET        " : r.status === "short" ? "SHORT      " : "UNMEASURED ";
  // SC-2778: named apart on a met reading too — a row that left the
  // denominator silently reads the same as one nobody wrote down.
  const named = r.declared ?? [];
  const declared = named.length === 0 ? "" : `\n             declared outside phases (${named.length}): ${named.join(", ")}`;
  // #2323: work an unmerged ADR plans, whose issues its merge files.
  const plans = r.planned ?? [];
  const planned = plans.length === 0 ? "" : `\n             planned by an ADR this change accepts (${plans.length}): ${plans.join(", ")}`;
  // SC-2795: issues still inside a grace window, not counted short.
  const young = r.graced ?? [];
  const graced = young.length === 0 ? "" : `\n             in their first two days, not yet counted (${young.length}): ${young.join(", ")}`;
  // #4159: counted met, and named: the merge writes these milestones.
  const waiting = r.pending ?? [];
  const pending = waiting.length === 0 ? "" : `\n             pending-placement (${waiting.length}): ${waiting.join("; ")}`;
  // #4167: criteria main ticked after this tree, not counted owed.
  const afterAll = r.later ?? [];
  const added = afterAll.filter(a => a.endsWith(ADDED_ON_MAIN));
  const after = afterAll.filter(a => !a.endsWith(ADDED_ON_MAIN));
  const later =
    (after.length === 0 ? "" : `\n             ticked on main after this tree (${after.length}): ${after.map(a => a.split(" ")[0]).join(", ")}`) +
    // #4233: criteria an issue names that only origin/main's specs carry.
    (added.length === 0 ? "" : `\n             ${ADDED_ON_MAIN} (${new Set(added.map(a => a.split(" ")[0])).size}): ${[...new Set(added.map(a => a.split(" ")[0]))].join(", ")}`);
  const only = r.reportOnly === true ? " — report only, not counted in the exit" : "";
  const head = `${mark} ${r.name.padEnd(20)} ${r.why}\n             ${r.what}  [${r.item}]${only}${declared}${planned}${graced}${pending}${later}`;
  if (r.offenders.length === 0) return head;
  // #4182: the reading counts the board field, so an issue body naming the criterion changes nothing.
  const field = r.name === "criterion-coverage" && r.status === "short"
    ? "\n             counts each open issue's board Criteria field (the issue body is not read); `rungate board-mirror --field Criteria --write` writes it from the specs"
    : "";
  const shown = r.offenders.slice(0, OFFENDERS_SHOWN).map(o => `\n               ${o}`).join("");
  const rest = r.offenders.length > OFFENDERS_SHOWN
    ? `\n               … and ${r.offenders.length - OFFENDERS_SHOWN} more`
    : "";
  return `${head}${field}${shown}${rest}`;
}

/**
 * An absent optional field is NOT an unreadable board.
 *
 * The boundary normalises where the measures already tolerate absence —
 * `milestone`, `criteriaField`, `satisfiedByIssue`, `blockedBy`,
 * `labels` — and refuses only where it cannot. Validating those strictly
 * was worse than not validating them: a generator that builds a criterion
 * without ever touching `satisfiedByIssue` produces JSON with the key
 * dropped, which is an ordinary way to produce JSON, and the whole
 * snapshot became unparseable. Every reading then said UNMEASURED,
 * including the four that had nothing to do with the missing field,
 * instead of `criterion-coverage` alone going short.
 *
 * `number` and `id` are different: they are what a reference RESOLVES
 * against. A row that cannot be identified makes every pointer to it
 * unanswerable, so a board containing one is genuinely unread.
 */
const asText = (v: unknown): string | null => (typeof v === "string" ? v : null);
const asList = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

const normaliseIssue = (v: unknown): BoardIssue | null => {
  if (typeof v !== "object" || v === null) return null;
  const i = v as Partial<BoardIssue>;
  if (typeof i.number !== "number") return null;
  return {
    number: i.number,
    // Read only when it IS a list of numbers (#2433, review of #2447). An
    // omitted key, `null`, a string, or a list holding anything else is
    // UNREAD, never coerced to `[]`: "no links" now passes blocked-by-edges,
    // so a coerced empty list would be the flattering reading.
    ...(Array.isArray(i.blockedBy) && i.blockedBy.every(n => typeof n === "number")
      ? { blockedBy: [...(i.blockedBy as number[])] }
      : {}),
    // Key PRESENCE, not value. `asText(undefined)` is `null`, which would
    // erase the distinction this field exists to carry — an omitted column
    // and a column read as empty would arrive here identical.
    ...("criteriaField" in (v as object) ? { criteriaField: asText(i.criteriaField) } : {}),
    labels: asList<string>(i.labels).filter(l => typeof l === "string"),
  };
};

const normaliseCriterion = (v: unknown): BoardCriterion | null => {
  if (typeof v !== "object" || v === null) return null;
  const c = v as Partial<BoardCriterion>;
  if (typeof c.id !== "string") return null;
  return {
    id: c.id,
    satisfiedByIssue: typeof c.satisfiedByIssue === "number" ? c.satisfiedByIssue : null,
    recordedTrue: c.recordedTrue === true,
    ...placementAnnotation(c),
  };
};

/**
 * SC-2778's two row annotations, carried across the snapshot boundary
 * present-only. A non-string value is kept as an unknown placement rather
 * than dropped: dropping `outside` would count a parked criterion as missing,
 * and dropping `unknownPlacement` would measure what the engine cannot read.
 */
const placementAnnotation = (r: { outside?: unknown; unknownPlacement?: unknown }): { outside?: string; unknownPlacement?: string } => {
  if (r.unknownPlacement !== undefined) {
    return { unknownPlacement: typeof r.unknownPlacement === "string" ? r.unknownPlacement : JSON.stringify(r.unknownPlacement) };
  }
  if (r.outside === undefined) return {};
  return typeof r.outside === "string" ? { outside: r.outside } : { unknownPlacement: JSON.stringify(r.outside) };
};

/**
 * The four values `milestonePlan` emits. Spelled out rather than accepted
 * as any string, because a typo — or a producer inventing a fifth verdict —
 * would land in the `!== "unchanged"` bucket and read as an honest SHORT
 * instead of the unreadable row it is.
 */
const MILESTONE_STATES = ["create", "rename", "update", "unchanged"] as const;

const hasRepeat = <T>(xs: T[]): boolean => new Set(xs).size !== xs.length;

const normalisePhase = (v: unknown): BoardPhase | null => {
  if (typeof v !== "object" || v === null) return null;
  const p = v as Partial<BoardPhase>;
  if (typeof p.phase !== "number") return null;
  const state = MILESTONE_STATES.find(s => s === p.milestoneState) ?? null;
  if (p.milestoneState !== undefined && p.milestoneState !== null && state === null) return null;
  // A malformed marker is dropped, never trusted: absent reads the phase as short.
  const pp = p.pendingPlacement;
  const pending =
    state === "update" && pp !== undefined && pp !== null && Number.isInteger(pp.from) && Number.isInteger(pp.to)
      ? { pendingPlacement: { from: pp.from, to: pp.to } }
      : {};
  return {
    phase: p.phase,
    criteria: asList<string>(p.criteria).filter(c => typeof c === "string"),
    milestoneState: state,
    ...pending,
  };
};

/**
 * The four states `placementCoverage` emits, spelled out for the same reason
 * {@link MILESTONE_STATES} is: an unknown fifth would fall into the
 * not-PLANNED bucket and read as an honest UNPLANNED instead of the row
 * nobody can interpret that it is.
 */
const PLACEMENT_STATES = ["PLANNED", "UNPLANNED", "NO_CRITERIA", "UNREADABLE"] as const;

const normaliseSpecPlacement = (v: unknown): SpecPlacementRow | null => {
  if (typeof v !== "object" || v === null) return null;
  const s = v as Partial<SpecPlacementRow>;
  if (typeof s.path !== "string") return null;
  const state = PLACEMENT_STATES.find(x => x === s.state);
  if (state === undefined) return null;
  const criteria = typeof s.criteria === "number" ? s.criteria : 0;
  const placed = typeof s.placed === "number" ? s.placed : 0;
  // A row claiming more placed than stated would let one spec carry another
  // spec's shortfall, and the sum is the whole reading.
  if (criteria < 0 || placed < 0 || placed > criteria) return null;
  return {
    path: s.path,
    state,
    criteria,
    placed,
    ...(s.deferred === true ? { deferred: true } : {}),
    ...("board" in s ? { board: normaliseRowBoard(s.board) } : {}),
  };
};

/**
 * A row's `board` declaration — SC-2776. Generic over the settings, so no key
 * is named here. A declaration that is PRESENT and malformed is kept as a
 * problem rather than dropped: dropping it would turn an opted-in spec into an
 * undeclared one, which leaves the measure, so the reading would get easier.
 */
const normaliseRowBoard = (v: unknown): RowBoard => {
  const b = (typeof v === "object" && v !== null ? v : {}) as Partial<Record<keyof RowBoard, unknown>>;
  const settings = typeof b.settings === "object" && b.settings !== null && !Array.isArray(b.settings)
    ? Object.fromEntries(Object.entries(b.settings).filter((e): e is [string, string] => typeof e[1] === "string"))
    : null;
  const problems = Array.isArray(b.problems) ? b.problems.filter((p): p is string => typeof p === "string") : null;
  if (typeof b.scope !== "string" || settings === null || problems === null) {
    return { scope: "invalid", settings: {}, problems: ["the snapshot carries a board declaration this command cannot read"] };
  }
  return { scope: b.scope, settings, problems };
};

const normaliseDeferral = (v: unknown): SpecDeferral | null => {
  if (typeof v !== "object" || v === null) return null;
  const d = v as Partial<SpecDeferral>;
  return typeof d.path === "string" && Number.isInteger(d.criteria) ? { path: d.path, criteria: d.criteria as number } : null;
};

const normaliseRepoIssue = (v: unknown): RepoIssueCriteria | null => {
  if (typeof v !== "object" || v === null) return null;
  const i = v as Partial<RepoIssueCriteria>;
  if (typeof i.number !== "number") return null;
  return {
    number: i.number,
    names: asList<string>(i.names).filter(n => typeof n === "string" && n.trim() !== ""),
    // #4233: present-only, so a producer that never read main emits nothing and reads as before.
    ...(Array.isArray(i.namesOnMain)
      ? { namesOnMain: i.namesOnMain.filter((n): n is string => typeof n === "string" && n.trim() !== "") }
      : {}),
    // `=== true`, so a producer that omits the key produces a BLANK cell
    // rather than a declaration. The omission must not be able to say
    // something the issue did not.
    servesNone: i.servesNone === true,
  };
};

const normalisePlannedEdge = (v: unknown): PlannedEdge | null => {
  if (typeof v !== "object" || v === null) return null;
  const e = v as Partial<PlannedEdge>;
  if (typeof e.blocked !== "number" || typeof e.blocker !== "number") return null;
  // `=== true` again: an edge whose presence nobody recorded has not been
  // found on the tracker, and reading the omission as present would credit
  // the reading for an ordering that is not there.
  return { blocked: e.blocked, blocker: e.blocker, present: e.present === true };
};

/**
 * A board, or the reason there is not one. Never a bare null.
 *
 * Every way of failing to read a snapshot used to return the same `null`
 * and the same sentence, so the command's refusal was identical whether a
 * population was missing, a row was unidentifiable or the file was not
 * JSON. A case asserting on that sentence is asserting on a signal three
 * mechanisms share — `.claude/rules/checks-must-be-able-to-fail.md`'s
 * *green on the exit code, witnessing the wrong mechanism*, found by the
 * mutation battery for exactly this: dropping the required-population
 * check left every case green, because an absent population became an
 * empty one and UNMEASURED refuses too.
 */
export type SnapshotRead = { board: BoardSnapshot; why: null } | { board: null; why: string };

const unread = (why: string): SnapshotRead => ({ board: null, why });

function readSnapshot(path: string): SnapshotRead {
  try {
    return readSnapshotText(readFileSync(path, "utf-8"));
  } catch (e) {
    return unread(`${path} could not be read: ${(e as Error).message}`);
  }
}

/**
 * Every POPULATION is required; every FIELD inside a row is tolerated.
 *
 * The two are different questions and this used to answer only the first.
 * A population the snapshot never mentions is a reading with no input, and
 * an absent array is indistinguishable from an empty one — which this
 * command calls UNMEASURED on purpose. So the three arrays must be
 * present, and a producer adding a fourth population makes every older
 * snapshot unreadable by name rather than quietly dropping a reading.
 *
 * Inside a row the call goes the other way: an absent optional key
 * degrades its own reading. Round 6 of #1697 is why — the strict version
 * refused the whole board over one omitted key and turned four unrelated
 * readings UNMEASURED.
 */
export function readSnapshotText(text: string): SnapshotRead {
  let raw: Partial<BoardSnapshot>;
  try {
    raw = JSON.parse(text) as Partial<BoardSnapshot>;
  } catch (e) {
    return unread(`it is not JSON: ${(e as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null) return unread("it is not a JSON object");
  for (const population of ["issues", "criteria", "phases"] as const) {
    if (!Array.isArray(raw[population])) {
      return unread(`it carries no \`${population}\` array — a population nobody wrote down is not an empty one`);
    }
  }

  const issues = raw.issues!.map(normaliseIssue);
  const criteria = raw.criteria!.map(normaliseCriterion);
  const phases = raw.phases!.map(normalisePhase);
  const unidentifiable: [string, (number | null)[]][] = [
    ["issues", issues.map((v, n) => (v === null ? n : null))],
    ["criteria", criteria.map((v, n) => (v === null ? n : null))],
    ["phases", phases.map((v, n) => (v === null ? n : null))],
  ];
  for (const [population, flagged] of unidentifiable) {
    const at = flagged.find(n => n !== null);
    if (at !== undefined) {
      return unread(
        `\`${population}\`[${at}] has no usable identity, or a value this command does not define — ` +
          `a row nothing can resolve against makes every pointer to it unanswerable`,
      );
    }
  }

  // A repeated identity is an unread board, not a longer one. Every
  // reading here is a ratio over a population, so two rows carrying one
  // row's identity inflate the denominator — and `onBoard` dedupes issue
  // numbers into a Set, so the numerator would not rise with it. The
  // board would report short against a target nothing can reach.
  //
  // A LIST a measure counts the length of is a population too, and
  // `phases[].criteria` is one: the `milestones` reading sums it, so one
  // criterion listed in two phases — or twice in one — raises the target
  // while only one of the two can ever be credited. Found in review as
  // the same defect one level down from the row identities, which is
  // where a sweep that stops at the row shape leaves it.
  //
  // `blockedBy` and `labels` are NOT here, and the test asserts that
  // membership rather than this comment doing it: nothing counts their
  // length, so a repeat in either moves no reading, and refusing a board
  // over a duplicate that changes no reading is a refusal nobody can act
  // on.
  const repeats: [string, unknown[]][] = [
    ["issues", issues.map(i => i!.number)],
    ["criteria", criteria.map(c => c!.id)],
    ["phases", phases.map(p => p!.phase)],
    ["phases[].criteria", phases.flatMap(p => p!.criteria)],
  ];
  for (const [population, ids] of repeats) {
    if (hasRepeat(ids)) {
      return unread(`\`${population}\` repeats an identity, so its denominator counts one row twice`);
    }
  }

  // `closedBlockers` is spread in only when the key is PRESENT, because
  // its absence is the signal. Writing `closedBlockers: raw.closedBlockers`
  // unconditionally would put the key on the object with value `undefined`
  // — and `"closedBlockers" in board` would then be true for a snapshot
  // that never carried it. A non-array value is dropped the same way an
  // absent one is: a producer that wrote something else did not write a
  // list of closed blockers.
  const closed = Array.isArray(raw.closedBlockers)
    ? { closedBlockers: raw.closedBlockers.filter((n): n is number => typeof n === "number") }
    : {};

  // Present-only, exactly like `closedBlockers` and for the same reason (#3415).
  const open = Array.isArray(raw.openBlockers)
    ? { openBlockers: raw.openBlockers.filter((n): n is number => typeof n === "number") }
    : {};

  // TRIMMED here, which is the only place it can be. `readQueueLabel`
  // trims at the config read, but that is the PRODUCER path — this function
  // also accepts a hand-written or externally produced `--snapshot`, and
  // copying `" engine "` through verbatim passed `unreadable` (non-blank
  // after trim) and then had `measure` search issue labels for the literal
  // `" engine "`, which no GitHub label can equal. The reading would have
  // said 0 of N — a confident wrong number where UNMEASURED or the right
  // count belonged. Found in review of #1727.
  //
  // Normalising at the boundary rather than re-trimming inside `measure`
  // keeps ONE answer to *what is the label*: `unreadable` and `measure`
  // then read the same bytes by construction, instead of two guards
  // agreeing to trim and a third one later forgetting.
  //
  // `queueLabel` is carried the same way as `closedBlockers`, for the same
  // reason — #1727.
  // This function rebuilds the board from a NAMED list of fields rather
  // than spreading `raw`, so a key nobody adds here is silently dropped on
  // EVERY path: `--snapshot` as well as `--produce`. The producer wrote
  // the label, the reading never saw it, and `queue-label` reported
  // UNMEASURED against a snapshot that carried exactly what it asked for.
  //
  // Present-only, like `closedBlockers`: absence is the signal the reading
  // reports on, so writing the key unconditionally would make a tree that
  // never configured a queue indistinguishable from one that did.
  const queue = typeof raw.queueLabel === "string" ? { queueLabel: raw.queueLabel.trim() } : {};

  // The three repository-wide populations, carried the same present-only
  // way and for the same reason: absence IS the reading. They are NOT in
  // the required list above, because adding a required population makes
  // every snapshot written before today unreadable BY NAME — which is the
  // documented behaviour and the right one for a population every reading
  // depends on, and the wrong one here, where exactly one reading does.
  //
  // Each is validated into its own shape rather than trusted. A row this
  // command cannot identify is DROPPED from the population rather than
  // refusing the board, which is deliberate and is the opposite of the rule
  // for `issues`: a dropped row shortens a denominator, so the reading gets
  // EASIER — and that is why `specPlacements` carries `UNREADABLE` as a
  // state rather than relying on the row vanishing. A producer emitting
  // malformed rows is caught by its own tests, not by shortening a ratio
  // here where no reader would see it.
  const placements = Array.isArray(raw.specPlacements)
    ? { specPlacements: raw.specPlacements.map(normaliseSpecPlacement).filter((s): s is SpecPlacementRow => s !== null) }
    : {};
  // SC-2734. A malformed bank entry is DROPPED, which can only add a
  // difference, so it refuses rather than shortening the comparison.
  const deferrals = Array.isArray(raw.specDeferrals)
    ? { specDeferrals: raw.specDeferrals.map(normaliseDeferral).filter((d): d is SpecDeferral => d !== null) }
    : {};
  // SC-2776. Present-only, like the populations: absence is "never read".
  // A field that is neither a string nor null makes the whole object unread
  // rather than guessing which half to keep.
  const ec = raw.engineConfig as { spec?: unknown; prefix?: unknown } | undefined;
  const textOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
  const engine =
    typeof ec === "object" && ec !== null && textOrNull(ec.spec) && textOrNull(ec.prefix)
      ? { engineConfig: { spec: ec.spec, prefix: ec.prefix } }
      : {};
  const repoIssues = Array.isArray(raw.repoIssues)
    ? { repoIssues: raw.repoIssues.map(normaliseRepoIssue).filter((i): i is RepoIssueCriteria => i !== null) }
    : {};
  // #2951. The declared-work rule: one row this command cannot identify
  // unreads the whole population, because a dropped row is a drift the
  // reading would never name.
  const placedRows = Array.isArray(raw.placedFiles) ? raw.placedFiles.map(normalisePlacedFiles) : null;
  const placed =
    placedRows !== null && placedRows.every(p => p !== null) ? { placedFiles: placedRows as PlacedFiles[] } : {};
  const edges = Array.isArray(raw.plannedEdges)
    ? { plannedEdges: raw.plannedEdges.map(normalisePlannedEdge).filter((e): e is PlannedEdge => e !== null) }
    : {};
  // SC-2752. ONE malformed row makes the whole population unread, the
  // opposite of the drop rule above, because here a dropped row shortens
  // exactly the list the reading blames: a declared item the parser could not
  // identify would vanish from `declared-work` and the reading would get
  // easier. Omitting the key is UNMEASURED, which is the honest reading of a
  // population this command could not fully identify.
  const declaredRows = Array.isArray(raw.declaredWork) ? raw.declaredWork.map(normaliseDeclaredWork) : null;
  const declared =
    declaredRows !== null && declaredRows.every(w => w !== null) ? { declaredWork: declaredRows as DeclaredWork[] } : {};
  // #2223 / E4. The declared-work rule, for the declared-work reason: one
  // row this command cannot identify unreads the whole population, because
  // dropping it would shorten the denominator `criteria-field-all` counts.
  const familyRows = Array.isArray(raw.familyIssues) ? raw.familyIssues.map(normaliseFamilyIssue) : null;
  const family =
    familyRows !== null && familyRows.every(f => f !== null) ? { familyIssues: familyRows as FamilyIssue[] } : {};
  // SC-2783. The declared-work rule: one row this command cannot identify
  // unreads the whole intake, because a dropped row is an unanswered report
  // the reading would never name.
  const intake = normaliseConsumerIntake(raw.consumerIntake);

  return {
    board: {
      issues: issues as BoardIssue[],
      criteria: criteria as BoardCriterion[],
      phases: phases as BoardPhase[],
      ...closed,
      ...open,
      ...queue,
      ...placements,
      ...deferrals,
      ...engine,
      ...repoIssues,
      ...edges,
      ...placed,
      ...declared,
      ...family,
      ...(intake === null ? {} : { consumerIntake: intake }),
    },
    why: null,
  };
}

/** The consumer intake, or `null` when it is absent or any part is unidentifiable — SC-2783. */
function normaliseConsumerIntake(raw: unknown): ConsumerIntake | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.takenAt !== "string" || !Array.isArray(r.issues)) return null;
  const issues: ConsumerIntakeIssue[] = [];
  for (const row of r.issues as unknown[]) {
    if (typeof row !== "object" || row === null) return null;
    const i = row as Record<string, unknown>;
    if (typeof i.number !== "number" || !Number.isInteger(i.number)) return null;
    if (typeof i.createdAt !== "string" || Number.isNaN(Date.parse(i.createdAt))) return null;
    if (i.milestone !== null && typeof i.milestone !== "string") return null;
    if (i.verdict !== null && typeof i.verdict !== "string") return null;
    issues.push({ number: i.number, createdAt: i.createdAt, milestone: i.milestone as string | null, verdict: i.verdict as string | null });
  }
  return { takenAt: r.takenAt, issues };
}

/** One family-issue row, or `null` for one this command cannot identify — #2223 / E4. */
function normaliseFamilyIssue(raw: unknown): FamilyIssue | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.number !== "number" || !Number.isInteger(r.number) || typeof r.family !== "string") return null;
  // Present-only, like `BoardIssue.criteriaField`: absence is "not read".
  if (!("criteriaField" in r)) return { number: r.number, family: r.family };
  if (r.criteriaField !== null && typeof r.criteriaField !== "string") return null;
  return { number: r.number, family: r.family, criteriaField: r.criteriaField as string | null };
}

/** One placed issue's two file lists, or `null` for a row this command cannot identify — #2951. */
function normalisePlacedFiles(raw: unknown): PlacedFiles | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const paths = (v: unknown): v is string[] => Array.isArray(v) && v.every(f => typeof f === "string" && f !== "");
  if (typeof r.issue !== "number" || !Number.isInteger(r.issue)) return null;
  if (typeof r.outcome !== "string" || typeof r.adr !== "string" || r.adr === "") return null;
  if (!paths(r.rowFiles) || (r.issueFiles !== null && !paths(r.issueFiles))) return null;
  return { issue: r.issue, outcome: r.outcome, adr: r.adr, rowFiles: r.rowFiles, issueFiles: r.issueFiles };
}

/** One declared-work row, or `null` for one this command cannot identify — SC-2752. */
function normaliseDeclaredWork(raw: unknown): DeclaredWork | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id === "" || typeof r.source !== "string") return null;
  if (r.kind === "criterion") {
    // #2323: absent is "not planned"; present and not a path is a row this
    // command cannot identify, and dropping the mark would count it missing.
    if ("planned" in r && (typeof r.planned !== "string" || r.planned === "")) return null;
    return {
      kind: "criterion",
      id: r.id,
      source: r.source,
      ...placementAnnotation(r),
      ...(typeof r.planned === "string" ? { planned: r.planned } : {}),
      ...(r.tickedOnMain === true ? { tickedOnMain: true as const } : {}),
    };
  }
  if (r.kind !== "stage-item") return null;
  if (r.issue === null || r.issue === undefined) return { kind: "stage-item", id: r.id, source: r.source, issue: null };
  return typeof r.issue === "number" && Number.isInteger(r.issue)
    ? { kind: "stage-item", id: r.id, source: r.source, issue: r.issue }
    : null;
}

/**
 * Run the producer and read what it wrote — SPAWNED, never imported.
 *
 * The producer imports `lib/spec-placement` and `lib/github`. Importing it
 * here would put those on this file's import graph, the mutation battery's
 * copy in a temp directory would die on module resolution, and every
 * negative case would go green having witnessed nothing
 * (`.claude/rules/checks-must-be-able-to-fail.md`). A subprocess has no
 * module graph to carry, so the path is resolved rather than imported.
 *
 * Which also means a mutant cannot use this: its `import.meta.dir` is the
 * temp directory and the spawn fails. The battery uses `--snapshot`, which
 * is why that stays the only source the negative cases touch.
 *
 * ## `notes` exists because the producer's stderr used to be thrown away
 *
 * Every failure arm below quotes `r.stderr`; the SUCCESS arm read `r.stdout`
 * and dropped the rest on the floor. So on the one path anybody runs daily,
 * the producer's provenance — which tree the spec came from (D3), which
 * inputs were resolved from config rather than typed, which readings it
 * could not take — was written, captured, and discarded.
 *
 * It is RETURNED rather than written here so a case can assert on it. A
 * `process.stderr.write` inside this function is invisible to an in-process
 * test, which is how it would have gone uncovered a second time.
 *
 * `producer` is a parameter for the same reason: pointed at a stub, a case
 * can drive the success arm without a network, which no case could do while
 * the path was a constant.
 */
export const DEFAULT_PRODUCER = join(import.meta.dir, "board-snapshot.ts");

/**
 * #2612: a directory one run keeps its produced boards in.
 *
 * `test/stage-ladder.test.ts` runs every done item's verify command in turn,
 * and nine of them ran `board-conformance --produce` over the same spec,
 * prefix and repository — nine board productions, about 96 GitHub calls a
 * CI run, and nine readings taken at nine moments inside one verdict. With
 * this set, the first `--produce` for a set of inputs asks the producer and
 * keeps what it emitted; every later one for the same inputs reads that
 * file, and says so in `notes`.
 *
 * The directory is the caller's and the run's: the ladder makes it with
 * `mkdtemp` and removes it, so no board outlives the run that read it.
 * Unset, nothing changes. A kept board that will not read is UNMEASURED — it
 * is never re-fetched behind the caller's back, and never an empty board.
 */
export const BOARD_SNAPSHOT_DIR_ENV = "RUNGATE_BOARD_SNAPSHOT_DIR";

/**
 * Where a run keeps the board these inputs produce: one file per spec, prefix
 * and repository as given, AND per directory the producer runs in.
 *
 * The directory is part of what was asked: with a flag omitted the producer
 * resolves it from that directory's rungate config, so two checkouts asking
 * with no flags at all are asking about two different boards (#2618 review).
 */
export function keptBoardPath(
  dir: string,
  flags: Pick<Flags, "spec" | "prefix" | "repo">,
  cwd: string = process.cwd(),
): string {
  const key = createHash("sha256")
    .update(JSON.stringify([resolve(cwd), flags.spec ?? null, flags.prefix ?? null, flags.repo ?? null]))
    .digest("hex")
    .slice(0, 16);
  return join(dir, `board-${key}.json`);
}

export function produceBoard(
  flags: Flags,
  producer: string = DEFAULT_PRODUCER,
  keepIn: string | undefined = process.env[BOARD_SNAPSHOT_DIR_ENV] || undefined,
): { board: BoardSnapshot | null; error: string | null; notes: string } {
  const { spec, prefix, repo, specGiven, prefixGiven, repoGiven } = flags;
  // **GIVEN-AND-BLANK REFUSES. ABSENT FORWARDS NOTHING.** These used to be
  // one case and #1718 split them, because they carry opposite
  // instructions. `--prefix ""` is somebody typing a value, and reaching
  // past it to a configured default would override a person with a file.
  // Omitting the flag entirely carries no instruction at all, so the
  // producer resolves it from `board.engineSpec` / `board.milestonePrefix`
  // and refuses by name when the config has not got it — which is how
  // `rungate board-conformance` with no arguments became a command that
  // takes its own reading instead of five UNMEASURED rows blaming itself.
  //
  // The blank arm stays for the reason it was written: an empty value
  // reaching the producer makes the reader report the CHILD's refusal for
  // an argument this command was handed. Same population as plan-deps'
  // --milestone-prefix and board-snapshot's own --prefix.
  //
  // **WRITTEN AS A SWEEP OVER EVERY FORWARDED INPUT, not a case per
  // flag.** Review of #1890 found `--repo` left out of a two-row version
  // of this list: `"" ?? env` keeps the empty string and `resolveRepoSlug`
  // reads it as "not given", so a blank reached the producer and resolved
  // this checkout's own origin. A list that enumerates the inputs cannot
  // be short by one the way three hand-written conditions can — adding a
  // fourth forwarded flag without a row here is a visible omission.
  const blank = ([
    ["--spec", specGiven, spec],
    ["--prefix", prefixGiven, prefix],
    ["--repo", repoGiven, repo],
  ] as [string, boolean, string | undefined][])
    .filter(([, given, value]) => given && (value === undefined || value.trim() === ""))
    .map(([flag]) => flag);
  if (blank.length > 0) {
    return {
      board: null,
      notes: "",
      error:
        `${blank.join(" and ")} was given with no usable value. Pass a value, or omit the flag ` +
        `entirely and the spec and prefix are read from \`board.engineSpec\` and ` +
        `\`board.milestonePrefix\` in this project's rungate config.`,
    };
  }
  // #2612: a board this run already produced, for these inputs, is read
  // rather than produced again.
  const kept = keepIn === undefined ? null : keptBoardPath(keepIn, flags);
  if (kept !== null && existsSync(kept)) {
    const read = readSnapshot(kept);
    return read.board === null
      ? { board: null, notes: "", error: `the board this run already produced (${kept}) will not read — ${read.why}` }
      : {
          board: read.board,
          notes: `board-conformance: read the board this run already produced for these inputs (${kept}, ${BOARD_SNAPSHOT_DIR_ENV}); no API call.`,
          error: null,
        };
  }
  const args = [producer];
  if (spec !== undefined) args.push(spec);
  if (prefix !== undefined) args.push("--prefix", prefix);
  if (repo !== undefined) args.push("--repo", repo);
  // A TIMEOUT, because a hang is the one failure mode every other branch
  // here turns into a crisp refusal and this one did not. `listMilestones`
  // has no timeout of its own, and B5 exists so a loop can run
  // unattended — a wedge is worse than a refusal, because nothing
  // observes it.
  const r = spawnSync("bun", args, {
    encoding: "utf-8",
    timeout: PRODUCE_TIMEOUT_MS,
    env: { ...process.env, RUNGATE_BOARD_SNAPSHOT_CALLER: "board-conformance" },
  });
  // The timeout BEFORE the generic error. An expired `timeout` sets
  // `error` as well as `signal`, so checking `error` first puts a hang
  // into the "could not be started" branch, which says the opposite of
  // what happened.
  //
  // `signal`, and not `error.code === "ETIMEDOUT"`. Measured on this
  // runtime: a killed child reports `status: null, signal: "SIGTERM",
  // error.code: "ETIMEDOUT"` — BOTH — so an `||` across the two has a
  // half no input here can reach, and a clause nothing can exercise is
  // not a guard.
  if (r.signal !== null && r.signal !== undefined) {
    // AND WHAT THE CHILD ALREADY SAID. This was the one arm reaching
    // neither `error` nor `notes`, so the producer's provenance — the
    // `board-snapshot: resolved from…` lines, and how far it got before
    // it stuck — was discarded on exactly the failure where knowing WHERE
    // it stuck is the whole question. Every other arm below quotes it.
    // The producer redacts its own credentials before writing, so this
    // relays an already-redacted reading. Review of #1896 round 12.
    const said = (r.stderr ?? "").trim();
    return {
      board: null,
      notes: "",
      error:
        `board-snapshot was killed by ${r.signal ?? "the timeout"} after ${PRODUCE_TIMEOUT_MS}ms. A producer ` +
        `that hangs is UNMEASURED, not a board — an unattended loop cannot observe a wedge.` +
        (said === "" ? " It wrote nothing before it was killed." : ` It got as far as: ${said}`),
    };
  }
  // Then a spawn that never started — no `bun` on PATH. It sets `error`
  // and leaves status null with both streams empty, so reading only
  // those reports "exit none: no output" for the one failure whose cause
  // is already in hand.
  if (r.error) {
    return { board: null, notes: "", error: `board-snapshot could not be started: ${r.error.message}` };
  }
  if (r.status !== 0) {
    // `notes` stays EMPTY on this arm, not a second copy of the same bytes:
    // the refusal message already quotes `r.stderr`, and printing both puts
    // the producer's reason on screen twice with nothing saying they are one
    // reading.
    return {
      board: null,
      notes: "",
      error: `board-snapshot refused (exit ${r.status ?? "none"}): ${(r.stderr || r.stdout || "no output").trim()}`,
    };
  }
  // PAST THE EXIT CODE, so `notes` carries what the producer said on the
  // path where nothing else quotes it. This is the daily path, and it is the
  // one that used to be silent.
  let notes = (r.stderr ?? "").trim();
  const read = readSnapshotText(r.stdout);
  if (read.board === null) {
    return { board: null, notes, error: `board-snapshot exited 0 and what it emitted is unreadable — ${read.why}` };
  }
  // Kept only once it has read as a board, so a later produce can never be
  // handed something this one refused.
  if (kept !== null) {
    try {
      writeFileSync(kept, r.stdout);
    } catch (e) {
      notes = `${notes}${notes ? "\n" : ""}board-conformance: could not keep this board for the rest of the run (${(e as Error).message}); the next produce asks again.`;
    }
  }
  return { board: read.board, notes, error: null };
}

/**
 * How long the producer gets. A reading is a few API calls; a minute is
 * a hang.
 *
 * Overridable by env ONLY so the hang can be proved — a timeout nothing
 * can reach inside a test run is a timeout nobody has watched fire, and
 * that is the shape this whole file is about. A non-numeric or absent
 * value falls back to the default rather than to zero, because `0`
 * disables the timeout entirely in `spawnSync` and a mis-set variable
 * would quietly remove the bound.
 */
export const PRODUCE_TIMEOUT_MS = Number(process.env.RUNGATE_PRODUCE_TIMEOUT_MS) || 60_000;

export interface Flags {
  listReadings: boolean;
  produce: boolean;
  snapshot?: string;
  snapshotGiven: boolean;
  reading?: string;
  readingGiven: boolean;
  spec?: string;
  /** The flag APPEARED, whatever its value — `--spec ""` is given. */
  specGiven: boolean;
  prefix?: string;
  prefixGiven: boolean;
  repo?: string;
  repoGiven: boolean;
  /** Bare words on the command line. The command reads none; `main` refuses one by name. */
  positionals: string[];
  /**
   * Where to write the readings as JSON, for a consumer that must not
   * parse this command's prose — #1889.
   *
   * `scripts/check-state-claims.ts` re-derives the figures
   * `project-state.json` states about the board, and it needs `measured`
   * and `target` as numbers. Reading them back out of `formatReading`'s
   * output would be a detector narrower than what it detects: a change to
   * the padding or the wording there would silently stop the state check
   * from seeing anything, and an extractor that matches nothing certifies
   * by counting nothing.
   */
  emitReadings?: string;
  emitReadingsGiven: boolean;
}

/**
 * ONE parser for the whole command, and the same one the producer uses.
 *
 * This read its flags with `argv.indexOf(name)` and the producer reads
 * its own with `parseArgs`, so `--spec=x` worked when `board-snapshot`
 * was called directly and was silently refused when `board-conformance
 * --produce` forwarded it. Two parsers for one input, free to disagree
 * about exactly the spelling that matters —
 * `.claude/rules/checks-must-be-able-to-fail.md`, *two deciders*. Found
 * in review. `parseArgs` is from `node:util`, so this costs no relative
 * import and the mutant still loads.
 *
 * `strict: false` because this command's flag set is not the producer's
 * and an unknown flag is not what refuses here.
 */
function readFlags(argv: readonly string[]): Flags {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      "list-readings": { type: "boolean" },
      produce: { type: "boolean" },
      snapshot: { type: "string" },
      reading: { type: "string" },
      spec: { type: "string" },
      prefix: { type: "string" },
      repo: { type: "string" },
      "emit-readings": { type: "string" },
    },
    strict: false,
    allowPositionals: true,
  });
  // A flag whose value is another flag, or absent, parses as `true` or as
  // the next flag's name. Neither is a value, and both have to stay
  // distinguishable from "not given at all".
  const str = (v: unknown): string | undefined =>
    typeof v === "string" && !v.startsWith("--") ? v : undefined;
  return {
    listReadings: values["list-readings"] === true,
    produce: values.produce === true,
    snapshot: str(values.snapshot),
    snapshotGiven: values.snapshot !== undefined,
    reading: str(values.reading),
    readingGiven: values.reading !== undefined,
    spec: str(values.spec),
    specGiven: values.spec !== undefined,
    prefix: str(values.prefix),
    prefixGiven: values.prefix !== undefined,
    repo: str(values.repo),
    repoGiven: values.repo !== undefined,
    positionals,
    emitReadings: str(values["emit-readings"]),
    emitReadingsGiven: values["emit-readings"] !== undefined,
  };
}

export function main(argv: readonly string[]): number {
  let flags: Flags;
  try {
    flags = readFlags(argv);
  } catch (e) {
    console.error(`board-conformance: ${(e as Error).message}`);
    return REFUSE_EXIT;
  }

  // #1889, and ABOVE every early return rather than beside the write.
  //
  // `--reading` and `--list-readings` both answer and return before the
  // readings are taken as a set, so either combined with --emit-readings
  // wrote nothing — and `--list-readings` exits ZERO, so a caller running
  // `board-conformance … && check-state-claims …` proceeds onto whatever
  // that path held from an earlier run. A stale artefact consumed as live
  // is the exact defect `scripts/check-state-claims.ts` exists to catch,
  // so this command must not be the thing that creates one.
  //
  // The rule this encodes: every exit from `main` that was given
  // --emit-readings either writes the file or refuses. There is no third
  // outcome, because a caller cannot tell the third from success.
  if (flags.emitReadingsGiven && (flags.readingGiven || flags.listReadings)) {
    console.error(
      "board-conformance: --emit-readings writes the whole set; --reading takes one and " +
        "--list-readings takes none. Pass one. Combined, the file is not written, and a consumer " +
        "cannot tell that from a file written by an earlier run.",
    );
    return REFUSE_EXIT;
  }
  if (flags.emitReadingsGiven && flags.emitReadings === undefined) {
    console.error("board-conformance: --emit-readings needs a path");
    return REFUSE_EXIT;
  }
  // #5389. This command reads no positional, and used to drop one in
  // silence: `board-conformance specs/X.md` spawned the producer with
  // nothing forwarded and printed the refusal that said to pass the spec as
  // the first argument. The spec has one spelling here, `--spec`, so a bare
  // word is refused by name rather than read as the spec.
  if (flags.positionals.length > 0) {
    console.error(
      `board-conformance: takes no positional argument (got ${flags.positionals.map((p) => JSON.stringify(p)).join(", ")}). ` +
        `If \`${flags.positionals[0]}\` was meant as the spec, pass it as \`--spec ${flags.positionals[0]}\` with \`--prefix <name>\`; ` +
        `with neither, the spec and prefix are read from \`board.engineSpec\` and \`board.milestonePrefix\` in this project's rungate config.`,
    );
    return REFUSE_EXIT;
  }
  // THE TARGET IS REMOVED BEFORE ANY SOURCE IS RESOLVED, so that no
  // refusal below can leave an earlier run's file sitting at the path.
  //
  // The flag-combination guard above only covered the combinations. The
  // likelier failure is a source that will not read — `produceBoard`
  // throwing, a snapshot that is not a board — and every one of those
  // returns before the write. A caller that logs the non-zero exit and
  // feeds the old file onward is the stale-artefact hazard this flag
  // exists to avoid creating, and "gate on the exit code" is a rule for
  // somebody else's script.
  //
  // Absent is now the only other state: a consumer reads a fresh file or
  // no file, and no file is loud.
  //
  // **The clear is also the writability probe, and that is deliberate.**
  // `rmSync(..., { force: true })` on a path whose directory does not exist
  // succeeds silently — ENOENT is exactly what `force` suppresses — so
  // clearing alone proved nothing about whether the write at the end of
  // `main` can land. A directory that is absent, read-only, or actually a
  // directory was discovered at the LAST line of a run that had already
  // produced the board: several API calls and tens of seconds spent to
  // learn something knowable in the first millisecond.
  //
  // An `existsSync(dirname(...))` would be the narrower detector: it names
  // the absent directory and misses every permission case. Writing a byte
  // and removing it asks the question that is actually being asked.
  //
  // The cost, stated: between the two calls an EMPTY file exists at the
  // path. A process killed in that window leaves one behind — and an empty
  // file is not readable JSON, so `scripts/check-state-claims.ts` refuses
  // it rather than reading it as a board. That is the direction this is
  // allowed to be wrong in.
  if (flags.emitReadingsGiven && flags.emitReadings !== undefined) {
    // Its own name, not `flags.emitReadings` a second time. The two writes
    // in this file are two different acts — a zero-byte probe that is
    // removed, and the payload at the end of `main` — and the spec-write
    // registry keys on the symbol, so sharing one would file them under a
    // single explanation.
    const probeAt = flags.emitReadings;
    try {
      writeFileSync(probeAt, "");
      rmSync(probeAt, { force: true });
    } catch (e) {
      console.error(
        `board-conformance: cannot write ${flags.emitReadings}: ${(e as Error).message}. ` +
          `Refusing before taking any reading — the path is checked first so a run that cannot ` +
          `deliver its readings does not spend the board production to find out.`,
      );
      return REFUSE_EXIT;
    }
  }

  if (flags.listReadings) {
    for (const r of READINGS) console.log(`${r.name.padEnd(20)} ${r.what}  [${r.item}]`);
    return 0;
  }

  const snapshotPath = flags.snapshot;
  if (flags.snapshotGiven && snapshotPath === undefined) {
    console.error("board-conformance: --snapshot needs a path");
    return REFUSE_EXIT;
  }

  // **THE READING NAME IS VALIDATED BEFORE ANY SOURCE IS RESOLVED.** It
  // used to be checked after, which cost nothing while a source was always
  // a file somebody passed. Once a bare run produces its own board (#1718)
  // that ordering makes a typo spend a live board fetch — several API
  // calls, tens of seconds — before saying the word is misspelt. Nothing
  // about an unknown reading depends on the board, so nothing about it
  // should wait for one.
  const named = flags.readingGiven ? READINGS.find(r => r.name === flags.reading) : undefined;
  if (flags.readingGiven && named === undefined) {
    // A typo must never read as a pass. This is the first case the mutant
    // has to fail to catch, because it is the one an agent in a loop will
    // hit by writing a reading that does not exist yet.
    console.error(
      `board-conformance: unknown reading "${flags.reading ?? ""}". Known readings: ${READING_NAMES.join(", ")}.\n` +
        `Run \`rungate board-conformance --list-readings\` for what each one measures.`,
    );
    return REFUSE_EXIT;
  }

  let board: BoardSnapshot | null = null;
  let producerUnmeasured: string[] = [];
  let sourceFailed: string | null = null;
  if (flags.produce && flags.snapshotGiven) {
    console.error("board-conformance: --produce and --snapshot are two sources. Pass one.");
    return REFUSE_EXIT;
  }
  // **NO SOURCE IS NOT A SOURCE, AND IT USED TO BE TREATED AS ONE.** With
  // neither flag this fell through with `board === null` and printed five
  // UNMEASURED rows whose stated reason was `B1 has not wired this
  // reading's source yet` — a sentence about an unfinished tool, emitted by
  // a finished one, because nobody had passed a spec. It exited 1, so the
  // terminal condition was right and the diagnosis was a fabrication, which
  // is the worse half: a reader acts on the reason, not the exit code.
  //
  // Taking its own reading is the fix, not a better sentence (#1718,
  // SC-2618/SC-2619). The producer resolves the spec, the prefix and the
  // repository from the project itself and refuses naming the config key it
  // could not find, so every outcome here is now a reading or a refusal
  // that says what is missing.
  if (flags.produce || !flags.snapshotGiven) {
    const produced = produceBoard(flags);
    // WHAT THE PRODUCER SAID, on stderr, before any verdict. It names which
    // tree the spec came from (D3) and which inputs were resolved from
    // config rather than typed — both captured and discarded until
    // 2026-11-08, on the success path and only on the success path.
    if (produced.notes !== "") console.error(produced.notes);
    // #4069: the producer's UNMEASURED lines are the CAUSE of an unmeasured reading, and they
    // come early; a refusal excerpt (`refusalExcerpt`) keeps only the last lines of stderr.
    // Kept so they can be said again beside the verdict.
    producerUnmeasured = produced.notes.split("\n").filter(l => /^board-snapshot: UNMEASURED/.test(l));
    if (produced.error !== null) sourceFailed = produced.error;
    else board = produced.board;
  } else if (snapshotPath !== undefined) {
    const read = readSnapshot(snapshotPath);
    board = read.board;
    if (read.board === null) sourceFailed = `${snapshotPath} is not a readable board snapshot: ${read.why}.`;
  }
  if (sourceFailed !== null) {
    console.error(`board-conformance: UNMEASURED — ${sourceFailed} That is not an empty board.`);
    return REFUSE_EXIT;
  }

  if (named !== undefined) {
    const reading = takeReading(named, board);
    console.log(formatReading(reading));
    // Report-only is uncounted in the full battery; a NAMED reading that could
    // not be read is still not a clean one (UNMEASURED exits non-zero).
    if (reading.status === "short" && reading.reportOnly !== true) console.error(MEASURED_SHORT_MARKER);
    return reading.status === "met" || (reading.reportOnly === true && reading.status !== "unmeasured") ? 0 : REFUSE_EXIT;
  }

  const readings = takeReadings(board);
  // WRITTEN BEFORE THE VERDICT, and on every path that got this far. A
  // short reading is still a reading, and a consumer that only receives
  // the file when the board is fully conformant would be unmeasured for
  // exactly as long as anything is outstanding — which is now (#1889).
  // `flags.emitReadings` is known present: the flag-combination guard at
  // the top of `main` refused a bare `--emit-readings` before any source
  // was resolved, so nothing reaches here with the flag given and no path.
  if (flags.emitReadingsGiven && flags.emitReadings !== undefined) {
    try {
      writeFileSync(flags.emitReadings, `${JSON.stringify(readings, null, 2)}\n`);
    } catch (e) {
      console.error(`board-conformance: could not write ${flags.emitReadings}: ${(e as Error).message}`);
      return REFUSE_EXIT;
    }
  }
  for (const r of readings) console.log(formatReading(r));
  // #2951: a report-only reading is printed above and counted nowhere here.
  const outstanding = readings.filter(r => r.status !== "met" && r.reportOnly !== true);
  const reported = readings.filter(r => r.status !== "met" && r.reportOnly === true);
  if (outstanding.length > 0) {
    // #4069: the producer's own reason for an unmeasured reading, once more, at the end.
    for (const l of producerUnmeasured) console.error(l);
    if (outstanding.every(r => r.status === "short")) console.error(MEASURED_SHORT_MARKER);
    console.error(
      `\nboard-conformance: ${outstanding.length} of ${readings.length} reading(s) are not met — ` +
        `${outstanding.map(r => `${r.name} (${r.status})`).join(", ")}.`,
    );
    return REFUSE_EXIT;
  }
  if (reported.length > 0) {
    console.log(
      // Keeps the phrase `every reading is met`, which the goal's verdict
      // (test/stage-ladder.test.ts) reads, and says what it covers.
      `\nboard-conformance: every reading is met that the exit counts. Report-only, not counted: ` +
        `${reported.map(r => `${r.name} (${r.status})`).join(", ")}.`,
    );
    return 0;
  }
  console.log("\nboard-conformance: every reading is met.");
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
