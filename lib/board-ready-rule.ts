/**
 * What Ready holds, in one place — read by the writer AND by the health
 * reading, so the two cannot disagree.
 *
 * Covers SC-2710, SC-2711, SC-2712, SC-2715, SC-2716, SC-2719 (specs/BOARD-FLOW-SPEC.md).
 *
 * ## Why this file exists at all
 *
 * On 2026-11-05 two files held two different definitions of Ready and
 * neither knew about the other. `isReady` in `lib/board-mirror.ts` required
 * the frontier phase; `target()` in `lib/board-lane-health.ts` compared the
 * lane against every unblocked, unclaimed issue in the repository. Measured
 * over all 35 pickable issues that day, at most **3** could ever satisfy the
 * writer, and the lane held 5 — so the report said `SHORT by 30` and would
 * have said so forever. **The instrument blamed the board.**
 *
 * That is the fourth shape in `.claude/rules/checks-must-be-able-to-fail.md`
 * inverted: not two deciders that agree, but two that disagree, with no
 * single site a mutation could move. Hence one module, two callers, and
 * `test/board-ready-rule.test.ts` asserting that a mutation here reddens
 * both.
 *
 * ## The rule, decided by Jason on 2026-11-05
 *
 * | | Eligibility | Ordering | Size |
 * |---|---|---|---|
 * | before | unblocked + unclaimed + **current phase** | — | unbounded |
 * | now | unblocked + unclaimed | by phase, then issue number | **capped** |
 *
 * Phase moves out of eligibility and into ordering. It was doing crowd
 * control inside an eligibility test, which is why `lib/board-mirror.ts`
 * recorded that removing it made 36 of 46 open issues Ready — "the backlog
 * with a different name". **The cap is the answer to that, not a filter.**
 * Ready is Anderson's replenishment commitment point, and Yeret's line is
 * the one that matters: the number is not the policy, the policy is what
 * happens once it is reached.
 *
 * **This file is the SIZE and the ORDER. Eligibility is still elsewhere** —
 * `isReady` in `lib/board-mirror.ts`, which carried the phase gate until
 * 2026-11-05. The bound landed first deliberately: dropping the gate while nothing
 * caps the lane is the 36-of-46 reading again, so the bound has to exist
 * before the gate can go.
 */

import { NAMES_NONE, NEEDS_CRITERION_LABEL, criteriaNamedBy, nearMissDeclaration, nearMissLine, openFrontier, phaseOf } from "./board-mirror";
import { inMilestoneFamily } from "./live-issues";
import { daOwnedAmong, daOwnedFilesNamed } from "./issue-file-overlap";

/**
 * How much work was delivered, over how long.
 *
 * `days` is the observation window, not a count of working days — a window
 * that excluded weekends would make the rate higher than the queue actually
 * drains, and the cap would stop binding exactly when the swarm is quiet.
 */
export interface Throughput {
  /** Issues closed as delivered inside the window. */
  readonly delivered: number;
  /** The length of the window in days. Must be positive. */
  readonly days: number;
}

/**
 * How long a puller may wait for Ready to be replenished, in days.
 *
 * Half a day. Replenishment here is event-driven rather than a meeting, so
 * the tolerance is not a cadence — it is how much of a stall we accept if
 * every event mechanism is wedged at once. Little's Law turns it into a
 * depth: at the 2026-11-05 reading of 237 issues over 14 days ≈ 17/day, half
 * a day of cover is 8.
 */
export const READY_TOLERANCE_DAYS = 0.5;

/**
 * The queue depth, derived from live throughput.
 *
 * **A literal would go stale in both directions** — too shallow the moment a
 * swarm runs, too deep the moment one stops — and a depth nobody can
 * re-derive is a number nobody will ever change. So it is computed every
 * time from what the repository actually delivered.
 *
 * `null` for a window that cannot produce a rate. A zero-length window is
 * not a throughput of zero; those are opposite facts wearing the same digit,
 * and the caller must be able to tell a quiet fortnight from a failed read
 * (`.claude/rules/config-access.md`, *Silent Default Substitution*).
 *
 * The floor of 1 is not a fudge: a repository that genuinely delivered
 * nothing still has to let the first item through, or Ready can never start.
 */
export function readyCap(t: Throughput): number | null {
  if (!Number.isFinite(t.delivered) || !Number.isFinite(t.days)) return null;
  if (t.days <= 0) return null;
  if (t.delivered < 0) return null;
  return Math.max(1, Math.floor((t.delivered / t.days) * READY_TOLERANCE_DAYS));
}

/**
 * Ready's depth: the throughput cap, raised to `board.readyFloor` when the
 * repository sets one (#3912). The floor is the lanes' total workers: a
 * throughput-only depth of 1 starves a 4-worker lane while startable cards
 * wait in Backlog. Above the floor the derivation is untouched. A `null` cap
 * (throughput unreadable) stays `null`, never the floor: a floor is not a
 * measurement. No floor is today's depth.
 */
export function readyDepth(cap: number | null, floor: number | null): number | null {
  if (cap === null) return null;
  return floor === null ? cap : Math.max(cap, floor);
}

/** The line naming an unset `board.readyFloor`, or `null` when one is set. */
export function readyFloorUnsetLine(floor: number | null): string | null {
  if (floor !== null) return null;
  return (
    "UNSET: board.readyFloor — Ready's depth is throughput alone, so a lane running more workers than that " +
    'depth starves while startable cards wait in Backlog. To set a floor, add "readyFloor": <the lanes\' total workers> under "board" in .claude/rungate/config.json'
  );
}

/**
 * What Ready SHOULD hold: the cap, or the eligible count when there is less
 * work than cap.
 *
 * This is the denominator `lib/board-lane-health.ts` judges the lane
 * against, and it is the same number the writer fills to — which is the
 * point. `null` propagates: an unreadable cap makes the lane unjudged, never
 * healthy.
 */
export function readyTarget(eligible: number, cap: number | null): number | null {
  if (cap === null) return null;
  return Math.min(eligible, cap);
}

/**
 * Everything ordering reads. `milestone` is the milestone TITLE, or `null`.
 *
 * **The title and not a phase number** (#1943). A number has already thrown
 * away the family, and the family is half the order: this repository runs two
 * milestone families at once — `Pipeline Phase N`, the engine, and
 * `Convergence Phase N`, the payload the engine ships — and comparing their
 * numbers as one sequence puts the payload ahead of the engine whenever its
 * number is lower. Observed 2026-11-09 in `work-status`: `#1764 Convergence
 * Phase 3` ranked above `#1717 Pipeline Phase 6`, which inverts what
 * `specs/SPEC-TO-BOARD-PIPELINE-SPEC.md` states and what SC-2625 makes the
 * engine's own acceptance test.
 *
 * Carrying both the title and a pre-read number would be two views of one
 * fact, and a caller could hand over a pair that disagree. The title is the
 * one a caller already has; `phaseOf` is still the single thing that reads a
 * number out of it, imported rather than re-spelled.
 *
 * `labels` is **required, with no default** (#1853). An optional field here
 * would let a caller omit it and receive UNPLACED, which is a reading rather
 * than an absence — the same defect `laneHealthLines` records about its own
 * `offBoard` parameter, where a default invented a value the caller already
 * had. Both callers now have to say what they read.
 */
export interface Rankable {
  readonly milestone: string | null;
  readonly number: number;
  readonly labels: readonly string[];
  /**
   * SC-2741 (#2434): the milestone's due date, ISO 8601, or `null` for an
   * undated milestone. Absent is undated. Earliest first, undated last —
   * focus is an edit on GitHub's milestone page, not a pull request.
   */
  readonly dueOn?: string | null;
  /**
   * SC-2741: how many open issues this one blocks. More first, inside one
   * milestone and phase. Absent or `null` is unread, and ranks after every
   * count that was read.
   */
  readonly unblocks?: number | null;
  /**
   * #3847: the `nearMissDeclaration` of the issue's title and body, when the
   * caller read them. Words a refusal only; no ranking reads it. Absent or
   * `null` is "no near miss found or body not read". Only `rankableFromRestIssue`
   * (the `work-status` path) reads bodies today; `board-ready` and `board-mirror`
   * build Rankables without one, so their refusal carries no near-miss line.
   */
  readonly nearMiss?: string | null;
  /**
   * #4434: whether the issue's title or body names a criterion whose box is
   * not ticked — so its merge can move a tick. `true` ranks ahead of any other
   * reading inside one milestone and phase. `false` is "read, and names none"
   * (it serves no criterion, or only ticked ones). Absent or `null` is unread
   * and ranks with `false`: no caller that has not read the specs changes its
   * order. Set only by `rankableFromRestIssue` given the unticked ids.
   */
  readonly servesUnticked?: boolean | null;
}

/**
 * SC-2741's due-date key: milliseconds since the epoch, or `Infinity` for an
 * undated or unreadable date, so undated sorts last. One binding, so one
 * mutation reaches every comparison that reads it.
 */
export function dueRank(r: Rankable): number {
  const t = typeof r.dueOn === "string" ? Date.parse(r.dueOn) : Number.NaN;
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
}

/**
 * SC-2741 (#2434): one issue from GitHub's REST issue list
 * (`GET /repos/{owner}/{repo}/issues`) as a Rankable, so `work-status`
 * ranks by the same keys `board-ready` reads over GraphQL.
 *
 * The REST list carries both keys. Measured 2026-11-19 on #2434:
 * `milestone.due_on` and `issue_dependencies_summary` =
 * `{blocked_by: 0, blocking: 3, total_blocked_by: 3, total_blocking: 4}`.
 * `blocking` is the OPEN count the rule ranks by; `total_blocking` counts
 * closed dependents too. An absent field is unread (`null`), never zero.
 */
export function rankableFromRestIssue(i: any): Rankable {
  return rankableReading(i, null);
}

/**
 * #4434: {@link rankableFromRestIssue} plus the ids whose box is not ticked, which
 * sets `servesUnticked`. A separate function, not a second parameter: callers
 * pass `rankableFromRestIssue` to `.map`, which would hand it the index.
 */
export function rankableReading(i: any, unticked: ReadonlySet<string> | null): Rankable {
  return {
    // #4434: `null` when the caller did not read the specs — never `false`.
    servesUnticked: unticked === null ? null : [...unticked].some(id => criteriaNamedBy(i, [id]).length > 0),
    number: i.number,
    milestone: i.milestone?.title ?? null,
    labels: (i.labels ?? [])
      .map((l: any) => (typeof l === "string" ? l : l?.name))
      .filter((n: any): n is string => typeof n === "string"),
    dueOn: typeof i.milestone?.due_on === "string" ? (i.milestone.due_on as string) : null,
    unblocks:
      typeof i.issue_dependencies_summary?.blocking === "number"
        ? (i.issue_dependencies_summary.blocking as number)
        : null,
    nearMiss: nearMissDeclaration(`${i.title ?? ""}\n${i.body ?? ""}`),
  };
}

/**
 * Which milestone family an issue's phase belongs to — 0 for the engine, 1
 * for everything else.
 *
 * `enginePrefix` is `board.milestonePrefix` from the project's own config —
 * `"Pipeline"` here — and it is **passed in, never read in this module**.
 * `lib/live-issues.ts` already records what happens when two places compile
 * their own `^<prefix> Phase (\d+)` : two deciders, and no behavioural case
 * can tell them apart.
 *
 * **Membership is `inMilestoneFamily`, delegated rather than re-decided.**
 * Round 2 of this PR's review: the first version matched with a bare
 * `milestone.startsWith(enginePrefix)`, which ranks any family whose NAME
 * merely begins with the engine's as the engine — `EngineX Phase 2` under
 * prefix `Engine`, and `Engine Phase 0` under a truncated `Eng`. That is the
 * same pair `lib/live-issues.ts` records as round 2 of #1703, *"the
 * cross-spec contamination the prefix exists to prevent, arriving through
 * the fix for it"* — and this file's docblock cited that one while the code
 * under it reintroduced the bug. Writing a boundary check here instead of
 * calling the existing one would be a THIRD decider of the same question,
 * which is what that file's whole docblock is about.
 *
 * **A `null` prefix ranks every family 0, and that is a reading rather than a
 * default.** A tree that declares no engine milestone family has ONE family,
 * so there is nothing to rank and the order falls back to phase alone —
 * exactly what every consumer did before #1943. It is not
 * `.claude/rules/config-access.md`'s Silent Default Substitution, which is
 * about inventing a value: nothing is invented here, and `placementOf`'s
 * `why` says which of the two readings it took so the distinction reaches
 * the report.
 */
export function familyRank(milestone: string | null, enginePrefix: string | null): number {
  if (enginePrefix === null) return 0;
  return inMilestoneFamily(milestone, enginePrefix) ? 0 : 1;
}

/**
 * **No label ranks an issue — SC-2741, ADR-013 row 8 (Jason, 2026-11-11).**
 *
 * `LABEL_RANK` lived here from #1853: a closed map from four labels to a
 * rank, used to order the 74% of candidates no milestone placed. It made
 * the label a second plan beside the milestone, and on 2026-11-11 it was
 * placing 50 of 59 candidates. It is deleted. Label-only work reaches Ready
 * only through the expedite label below, and otherwise waits until somebody
 * gives it a milestone — which is a decision a person makes on the tracker.
 */

/**
 * The label that makes one issue go next — Jason's call, 2026-11-09 (#1962).
 *
 * **Not a flag.** A flag is exercised once at promotion time and leaves
 * nothing behind, so nobody can later ask why a card jumped the queue. A
 * label is data on the card, visible in the issue's own timeline, and
 * AGENTS.md rule 4 says ordering is data.
 *
 * **It is its own tier, above PHASE, and that is the design** — the whole
 * point is to reach the top of the queue past work that outranks it, and it
 * is the one way label-only work enters Ready at all (SC-2741).
 *
 * **Its NAME is config, never a constant here** (SC-2735). It was
 * the constant `WORK_NEXT_LABEL`, which made this library the owner of
 * every consumer's vocabulary for the one label that reorders Ready. It is
 * `board.expediteLabel` now, read by `readExpediteLabel` in
 * `lib/config-readers.ts` and passed in by each caller — the same single
 * binding `board.queueLabel` already has — and a tree that configures none
 * gets `UNCONFIGURED`, which promotes nothing.
 */

/** Which source placed an issue — or that nothing did. */
export type PlacementTier = "NEXT" | "PHASE" | "UNPLACED";

/**
 * The label `scripts/status-view.ts` puts on the issue it publishes (ADR-035
 * decision 8). The pinned status view is open, unplaced and unassigned but it
 * is not work, so the one scope predicate holds an unplaced card carrying it
 * out of Ready. Declared here, imported by the status view: the name is
 * rungate's own artifact and must exist in exactly one file.
 */
export const STATUS_VIEW_LABEL = "status-view";

/** What the expedite label did, and why — `UNCONFIGURED` when the tree names none. */
export type WorkNextStatus = "NONE" | "HONOURED" | "OVER_BOUND" | "UNMEASURED" | "UNCONFIGURED" | "REFUSED";

/**
 * The carriers of the expedite label that also carry `needs-criterion` —
 * #2063, SC-2762. They are refused, by name: the one lever that skips the
 * ordinary order is not spent on an issue that has not said which criterion
 * it serves. The label is `criterion-label.yml`'s, from `criterionAnswer`,
 * so this reads the board's one answer to that question rather than asking it
 * again.
 */
export function needsCriterionRefusal(
  population: readonly Rankable[],
  carrying: readonly number[],
): number[] {
  return carrying.filter(n => population.find(i => i.number === n)?.labels.includes(NEEDS_CRITERION_LABEL));
}

/**
 * How many open issues carry `needs-criterion`, and the oldest of them —
 * SC-2762, the line `scripts/work-status.ts` prints. An issue in this set is
 * work nobody can trace to a criterion, so its count is shown, never left as
 * a number somebody has to go and look up.
 */
export function needsCriterionLine(
  open: readonly {
    readonly number: number;
    readonly labels: readonly string[];
    /** `null` when the creation date could not be read — never `""`, which sorts as the oldest. */
    readonly createdAt: string | null;
  }[],
): string {
  const carrying = open.filter(i => i.labels.includes(NEEDS_CRITERION_LABEL));
  if (carrying.length === 0) return `  No open issue carries ${NEEDS_CRITERION_LABEL}.`;
  const undated = carrying.filter(i => i.createdAt === null).map(i => `#${i.number}`);
  if (undated.length > 0) {
    return (
      `  ${carrying.length} open issue(s) carry ${NEEDS_CRITERION_LABEL}; the oldest is UNMEASURED, ` +
      `because ${undated.join(", ")} came back with no creation date.`
    );
  }
  const dated = carrying as readonly { number: number; createdAt: string }[];
  const oldest = [...dated].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.number - b.number)[0]!;
  return (
    `  ${carrying.length} open issue(s) carry ${NEEDS_CRITERION_LABEL}, oldest #${oldest.number} ` +
    `(${oldest.createdAt.slice(0, 10)}). None of them can be expedited until it names a criterion.`
  );
}

/**
 * #4434: how many of the issues Ready would draw name an unticked criterion,
 * the line `scripts/work-status.ts` prints beside the order. `UNMEASURED` when
 * no issue was read against the specs (`servesUnticked` null everywhere), never
 * "0 of N", which would say none serves one.
 */
export function servesCriterionLine(drawn: readonly Rankable[]): string {
  if (drawn.length > 0 && drawn.every(r => r.servesUnticked == null)) {
    return "  Ready issues that name an unticked criterion: UNMEASURED (the specs were not read).";
  }
  const serving = drawn.filter(r => r.servesUnticked === true).length;
  return (
    `  ${serving} of ${drawn.length} issue(s) eligible for Ready name an unticked criterion; ` +
    "those rank ahead of the rest inside a phase, and the others' merges tick no box."
  );
}

/**
 * Whether a caller can see every candidate it is ordering, or only some.
 *
 * `COMPLETE` means *every candidate this surface orders*, not *every issue
 * in the repository* — the report's pickable list, the board's own items,
 * the top-up's open set. Each is the whole of what its own lane draws from,
 * and each is a denominator somebody chose.
 *
 * `SLICE` is a run that was handed a subset of its own population, and it
 * promotes nothing. `scripts/board-ready.ts --closed-issue N` is the
 * instance: its candidates are the direct dependents of one closed issue,
 * and a ratio taken over them answers about a set nobody picked.
 *
 * **The caller declares it, and a test asserts which one each caller
 * passes** — see `test/board-ready-rule.test.ts`. A declaration is only as
 * honest as the caller, so it is checked in the one place that can see all
 * of them at once rather than trusted per site.
 */
export type PopulationScope = "COMPLETE" | "SLICE";

export interface WorkNextReading {
  readonly status: WorkNextStatus;
  /**
   * Every issue carrying the label, ascending. Populated in the four states
   * that have a label to look for; empty under `UNCONFIGURED`, which has none.
   */
  readonly carrying: readonly number[];
  /** Whose promotion is actually applied. EMPTY unless `HONOURED`. */
  readonly honoured: ReadonlySet<number>;
  /** Ready's depth, the bound. `null` when it could not be read. */
  readonly cap: number | null;
  readonly why: string;
}

/**
 * The six facts the work-next outcome is decided from — #2125.
 *
 * The outcome used to be chosen by the ORDER of an if-chain, and each review
 * round of PR #2123 found one more combination the order got wrong. These
 * are the inputs that order was secretly enumerating, named, so
 * `test/board-ready-rule.test.ts` can walk every combination of them.
 */
export const WORK_NEXT_FACTS = ["carries", "slice", "depthUnread", "universal", "allRefused", "overDepth"] as const;

export type WorkNextFacts = { readonly [K in (typeof WORK_NEXT_FACTS)[number]]: boolean };

export type WorkNextOutcome =
  | "NONE"
  | "UNMEASURED_SLICE"
  | "UNMEASURED_DEPTH"
  | "OVER_BOUND_UNIVERSAL"
  | "REFUSED"
  | "OVER_BOUND_DEPTH"
  | "HONOURED";

export interface WorkNextRow {
  /** The facts this row requires. A fact it does not name is one it does not depend on. */
  readonly when: Partial<WorkNextFacts>;
  readonly outcome: WorkNextOutcome;
}

/**
 * Every outcome, with its conditions said out loud rather than implied by
 * position. Each row names the facts every earlier row tested, negated, so
 * the rows are disjoint by construction and the coverage test proves it.
 */
export const WORK_NEXT_ROWS: readonly WorkNextRow[] = [
  // Nobody asked, so there is nothing to measure (round 3 of #1971's review).
  // A bound answers "are there too many"; with none the question is unasked,
  // and every caller's `status !== "NONE"` gate is written against this row.
  { when: { carries: false }, outcome: "NONE" },
  // A slice cannot bound anything (round 2 of #1971's review): both tests the
  // bound applies are ratios against a population nobody chose. Before the
  // depth, so two UNMEASURED causes never hide each other.
  { when: { carries: true, slice: true }, outcome: "UNMEASURED_SLICE" },
  // An unread depth is not zero and not infinity (Silent Default Substitution).
  { when: { carries: true, slice: false, depthUnread: true }, outcome: "UNMEASURED_DEPTH" },
  // If every candidate carries the label, it ranks nothing — keyed on EVERY
  // carrier, refused or not, because refusing one does not make the label
  // discriminate (review of #2123). Before REFUSED: with the label universal,
  // naming a criterion cannot lift anything, so the refusal must not promise
  // it would (round 3 of #2123).
  { when: { carries: true, slice: false, depthUnread: false, universal: true }, outcome: "OVER_BOUND_UNIVERSAL" },
  // Every carrier is refused for needs-criterion (#2063, SC-2762).
  {
    when: { carries: true, slice: false, depthUnread: false, universal: false, allRefused: true },
    outcome: "REFUSED",
  },
  // More eligible carriers than Ready is deep: nothing is promoted, never "the
  // first cap of them", which would be a promotion nobody chose.
  {
    when: { carries: true, slice: false, depthUnread: false, universal: false, allRefused: false, overDepth: true },
    outcome: "OVER_BOUND_DEPTH",
  },
  {
    when: { carries: true, slice: false, depthUnread: false, universal: false, allRefused: false, overDepth: false },
    outcome: "HONOURED",
  },
];

/** The rows whose conditions `facts` meets. Exactly one, for every combination. */
export function workNextRows(facts: WorkNextFacts): WorkNextRow[] {
  return WORK_NEXT_ROWS.filter(row =>
    (Object.keys(row.when) as (keyof WorkNextFacts)[]).every(k => row.when[k] === facts[k]),
  );
}

/**
 * Whether the `work-this-next` label is honoured, and over how many issues.
 *
 * ## The bound is the whole of the design
 *
 * If every issue carries the label, the label ranks nothing. So the count
 * carrying it is bounded by **Ready's own depth** — `readyCap`, derived from
 * live throughput — rather than by a number somebody typed. A lever with no
 * bound is a lever that has stopped being one, and a typed bound goes stale
 * in both directions the way `READY_TOLERANCE_DAYS` already records.
 *
 * ## It fails toward NOT promoting
 *
 * Over the bound, **nothing is promoted and the issues are named**. Not "the
 * first `cap` of them" — a silent truncation is a promotion nobody chose, and
 * picking which `cap` to honour is exactly the hand-placement this board
 * exists to replace. A card that did not jump the queue costs a cycle; a
 * silent override nobody can audit costs the property the board is for.
 *
 * An unreadable cap is `UNMEASURED` and promotes nothing either, for the same
 * reason — `.claude/rules/config-access.md`, Silent Default Substitution. A
 * depth that could not be read is not a depth of zero and not a depth of
 * infinity, and only one of the three is honest.
 */
export function workNextReading(
  population: readonly Rankable[],
  cap: number | null,
  scope: PopulationScope,
  /**
   * `board.expediteLabel`, from `readExpediteLabel` — REQUIRED, with no
   * default, for the reason `placementOf`'s promoted set is: a caller that
   * could omit it would receive a name it never read (SC-2735).
   */
  label: string | null,
): WorkNextReading {
  // **No configured label, no promotion — and it says so** (SC-2735). Not
  // `NONE`: that word means *nobody asked*, and here nobody COULD ask,
  // because the tree never named the label. Every caller prints any status
  // but `NONE`, so a project that has not configured one is told once per
  // run what to set rather than being handed a built-in name.
  if (label === null) {
    return {
      status: "UNCONFIGURED",
      carrying: [],
      honoured: new Set(),
      cap,
      why:
        "UNCONFIGURED — no expedite label is set (board.expediteLabel in the rungate " +
        "config), so nothing can be promoted to the top of Ready",
    };
  }
  const carrying = population
    .filter(i => i.labels.includes(label))
    .map(i => i.number)
    .sort((a, b) => a - b);
  const named = carrying.map(n => `#${n}`).join(", ");
  // #2063, SC-2762: a carrier that also carries needs-criterion is refused by
  // name, and holds no place in the bound.
  const refused = needsCriterionRefusal(population, carrying);
  const asking = carrying.filter(n => !refused.includes(n));
  const refusedNames = refused.map(n => `#${n}`).join(", ");
  // #3847: a refused carrier that did write the declaration in the wrong case is
  // told so, by number — it still does not answer the criterion question.
  const nearMissNote = refused
    .map(n => ({ n, m: population.find(i => i.number === n)?.nearMiss ?? null }))
    .filter((x): x is { n: number; m: string } => x.m !== null)
    .map(x => ` #${x.n}: ${nearMissLine(x.m)}.`)
    .join("");
  const refusedNote =
    refused.length === 0
      ? ""
      : ` Refused: ${refusedNames}, which carr${refused.length === 1 ? "ies" : "y"} ${NEEDS_CRITERION_LABEL}.${nearMissNote}`;
  const askingNames = asking.map(n => `#${n}`).join(", ");
  const facts: WorkNextFacts = {
    carries: carrying.length > 0,
    slice: scope === "SLICE",
    depthUnread: cap === null,
    universal: carrying.length > 0 && carrying.length >= population.length,
    allRefused: asking.length === 0,
    overDepth: cap !== null && asking.length > cap,
  };
  const rows = workNextRows(facts);
  const base = { carrying, honoured: new Set<number>(), cap };
  // Fails toward NOT promoting. The coverage test makes this unreachable; if a
  // row were ever lost, an undecided combination promotes nothing and says so.
  if (rows.length !== 1) {
    return {
      ...base,
      status: "UNMEASURED",
      why:
        `UNMEASURED — the work-next table matched ${rows.length} rows for ${JSON.stringify(facts)}, ` +
        `so NOTHING was promoted${named ? `, including ${named}` : ""}`,
    };
  }
  switch (rows[0]!.outcome) {
    case "NONE":
      return { ...base, status: "NONE", why: `no issue carries "${label}", so the ordinary order stands` };
    case "UNMEASURED_SLICE":
      return {
        ...base,
        status: "UNMEASURED",
        why:
          `UNMEASURED — this run sees only a slice of the candidates, so the bound on ` +
          `"${label}" has no denominator and NOTHING was promoted, ` +
          `including ${named}`,
      };
    case "UNMEASURED_DEPTH":
      return {
        ...base,
        status: "UNMEASURED",
        why:
          `UNMEASURED — Ready's depth could not be read, so the bound on "${label}" ` +
          `is unknown and NOTHING was promoted, including ${named}`,
      };
    case "OVER_BOUND_UNIVERSAL":
      return {
        ...base,
        status: "OVER_BOUND",
        why:
          `REFUSED — all ${population.length} candidate(s) carry "${label}", so it ` +
          `ranks nothing among them whatever Ready's depth of ${cap} allows. NONE was ` +
          `promoted: ${named}.${refusedNote}`,
      };
    case "REFUSED":
      return {
        ...base,
        status: "REFUSED",
        why:
          `REFUSED — ${refusedNames} carr${refused.length === 1 ? "ies" : "y"} "${label}" and also ` +
          `${NEEDS_CRITERION_LABEL}, so NOTHING was promoted: an issue that names no criterion is ` +
          `never expedited. Name the criterion it serves, or "${NAMES_NONE}", and the label lifts.${nearMissNote}`,
      };
    case "OVER_BOUND_DEPTH":
      return {
        ...base,
        status: "OVER_BOUND",
        why:
          `REFUSED — ${asking.length} issues carry "${label}" and Ready's depth is ` +
          `${cap}, so the label ranks nothing. NONE of them was promoted: ${askingNames}. ` +
          `Remove the label from ${asking.length - cap!} of them.${refusedNote}`,
      };
    case "HONOURED":
      return {
        ...base,
        status: "HONOURED",
        honoured: new Set(asking),
        why:
          `${asking.length} of a bound of ${cap} carry "${label}" and go first: ${askingNames}.${refusedNote}`,
      };
  }
}

/** Nothing is promoted. The reading a caller that has not taken one must pass. */
export const NO_WORK_NEXT: ReadonlySet<number> = new Set<number>();

export interface Placement {
  readonly tier: PlacementTier;
  /**
   * Which milestone family placed it — `familyRank`, so 0 is the engine
   * (#1943). Compared BEFORE the tier, because a phase number is only
   * meaningful inside its own family.
   *
   * Always 0 outside the PHASE tier: an absence belongs to no milestone
   * family, and giving it one would be an ordering nothing declared.
   */
  readonly family: number;
  /** Rank inside the tier. `POSITIVE_INFINITY` for UNPLACED. */
  readonly rank: number;
  readonly why: string;
}

/**
 * NEXT before PHASE before UNPLACED.
 *
 * `work-this-next` beats the milestone, because an honoured promotion is a person saying *this one, now*
 * about a bounded, auditable number of cards (#1962). Everything below it is
 * unchanged, so an empty promotion set leaves the order exactly as #1853 and
 * #1943 left it.
 */
const TIER_ORDER: Readonly<Record<PlacementTier, number>> = {
  NEXT: 0,
  PHASE: 1,
  UNPLACED: 2,
};

/**
 * Where an issue sits in the plan — milestone, else nowhere.
 *
 * ## The label tier is gone (SC-2741)
 *
 * #1853 added a second source: of 38 candidates on 2026-11-06, 28 carried no
 * milestone and the lane was ordered by age, so a closed label rank placed
 * them. ADR-013 row 8 replaced that with a focus: Ready draws from the active
 * milestone only (`activeMilestone`), so ranking milestone-less work is a
 * question Ready no longer asks. Such work is UNPLACED, and the report names
 * it so somebody can give it a milestone.
 *
 * ## The promoted set is REQUIRED, with no default (#1962)
 *
 * The same reason `labels` is, one field up: an optional parameter lets a
 * caller omit it and receive an answer it never asked for. Here the honest
 * empty value is `NO_WORK_NEXT`, which promotes nothing — so a caller that
 * has not taken the reading has to say so in its own source, where a census
 * test can see it, rather than inheriting the safe answer by accident.
 */
export function placementOf(
  r: Rankable,
  enginePrefix: string | null,
  honoured: ReadonlySet<number>,
): Placement {
  const phase = phaseOf(r.milestone);
  if (honoured.has(r.number)) {
    // **The promotion reports where the card WOULD have sat**, so the lever
    // is auditable from the report alone: "work-this-next promotes it above
    // every tier — the Engine family places it in phase 6" says both that it
    // jumped and what it jumped. A sentence naming only the label would make
    // the promotion unreviewable after the fact, which is the property that
    // ruled out a flag in the first place.
    //
    // Family and rank are 0 for every promoted card, so promoted cards order
    // among themselves by issue number — the oldest ask goes first. Carrying
    // the underlying family and rank up would compare a phase number against
    // a label rank inside one tier, which is two scales in one expression.
    const base = unpromotedPlacement(r, enginePrefix, phase);
    return {
      tier: "NEXT",
      family: 0,
      rank: 0,
      why: `the expedite label promotes it above every tier — ${base.why}`,
    };
  }
  return unpromotedPlacement(r, enginePrefix, phase);
}

/** Where a card sits with no promotion applied. `placementOf`'s other half. */
function unpromotedPlacement(
  r: Rankable,
  enginePrefix: string | null,
  phase: number | null,
): Placement {
  if (phase !== null) {
    const family = familyRank(r.milestone, enginePrefix);
    return {
      tier: "PHASE",
      family,
      rank: phase,
      // The family is in the sentence because it is in the order. #1943 was
      // found by reading `work-status` output that said *"milestone places
      // it in phase 3"* above one that said *"phase 6"* — both true, and
      // between them they hid the fact that the two numbers were counted in
      // different sequences.
      why:
        enginePrefix === null
          ? `milestone places it in phase ${phase} (no engine family is configured, ` +
            "so phase alone orders this)"
          : family === 0
            ? `the ${enginePrefix} family places it in phase ${phase}`
            : `phase ${phase}, but NOT in the ${enginePrefix} family — the engine ships first, ` +
              "so every engine phase outranks this",
    };
  }
  return {
    tier: "UNPLACED",
    family: 0,
    rank: Number.POSITIVE_INFINITY,
    why:
      (r.milestone === null
        ? "unplaced: it has no milestone, so it ranks after every issue in a placed phase (ADR-035)"
        : `unplaced: milestone "${r.milestone}" has no phase in its title, so it ranks after every ` +
          "issue in a placed phase, by its milestone's due date first (ADR-035)") +
      (r.labels.length === 0
        ? ""
        : `; its label${r.labels.length === 1 ? "" : "s"} (${r.labels.join(", ")}) place nothing — ` +
          "only the expedite label ranks one"),
  };
}

/**
 * ORDERING: which eligible issue should be pulled first.
 *
 * Tier first (expedite, then phase, then unplaced), rank inside the tier, then
 * issue number. **Age still breaks ties and no longer decides the tier** —
 * before #1853 it decided the tier for 28 of 38 candidates, because every
 * one of them ranked `POSITIVE_INFINITY` and the tiebreak was the whole
 * ordering.
 *
 * Phase ascending, because the phase placement table is the project's own
 * declared order and is data rather than a judgement made here. **A
 * phase-less issue sorts last, not never** — that is the whole difference
 * between ordering and the eligibility gate it replaces, and on 2026-11-05
 * it was the difference between 3 candidates and 35. Issue number ascending
 * is age: the oldest work in a tier goes first, so nothing is starved by a
 * steady arrival of newer items.
 *
 * Two UNPLACED items compare `Infinity !== Infinity`, which is false, so the
 * rank test falls through to the number rather than producing `NaN`.
 */
export function readyOrderFor(
  enginePrefix: string | null,
  honoured: ReadonlySet<number>,
): (a: Rankable, b: Rankable) => number {
  return (a, b) => {
    const pa = placementOf(a, enginePrefix, honoured);
    const pb = placementOf(b, enginePrefix, honoured);
    // Tier first: an honoured expedite card, then the declared plan.
    if (TIER_ORDER[pa.tier] !== TIER_ORDER[pb.tier]) {
      return TIER_ORDER[pa.tier] - TIER_ORDER[pb.tier];
    }
    // SC-2741 (#2434): the milestone's due date, earliest first and undated
    // last, ABOVE family and phase. Jason, 2026-11-18: focus is a date on a
    // milestone. Two undated compare `Infinity === Infinity` and fall through.
    const da = dueRank(a);
    const db = dueRank(b);
    if (da !== db) return da < db ? -1 : 1;
    // **Then family, INSIDE the tier, and before rank** (#1943). A phase
    // number is only meaningful inside its own family, so comparing
    // `Convergence Phase 3` against `Pipeline Phase 6` on the number alone
    // puts the payload ahead of the engine that ships it.
    //
    // **Above the tier was the first spelling and it was wrong.** `family`
    // is 0 outside the PHASE tier, so hoisting it made every milestone-less
    // issue honorary engine — a category beating a declared plan.
    if (pa.family !== pb.family) return pa.family - pb.family;
    if (pa.rank !== pb.rank) return pa.rank - pb.rank;
    // #4434: inside one phase, an issue that names an unticked criterion goes
    // before one that serves none, so a slot goes to work whose merge can tick
    // a box. Unread ranks with "names none"; it never crosses a phase.
    const sa = a.servesUnticked === true ? 0 : 1;
    const sb = b.servesUnticked === true ? 0 : 1;
    if (sa !== sb) return sa - sb;
    // SC-2741: then how many open issues each unblocks, more first. Unread
    // ranks after every count that was read, never as zero.
    const ua = typeof a.unblocks === "number" ? a.unblocks : -1;
    const ub = typeof b.unblocks === "number" ? b.unblocks : -1;
    if (ua !== ub) return ub - ua;
    return a.number - b.number;
  };
}

/** How many candidates each source placed. The report's one reading. */
export interface PlacementCensus {
  /** Promoted by `work-this-next` and honoured (#1962). */
  readonly next: number;
  readonly phase: number;
  readonly unplaced: number;
}

/**
 * The census the report prints.
 *
 * It lives here rather than inline in `scripts/work-status.ts` so that a
 * mutation of the placement rule moves the writer's ordering AND the
 * reader's count — which is the property `lib/board-lane-health.ts`'s own
 * header says was missing the last two times this area went wrong.
 *
 * **UNPLACED is counted, not folded into "no milestone".** An issue nothing
 * can rank currently reads identically to one ranked last, and that is the
 * distinction every row in the lane-health report exists to keep.
 */
export function placementCensus(
  items: readonly Rankable[],
  enginePrefix: string | null,
  honoured: ReadonlySet<number>,
): PlacementCensus {
  let next = 0;
  let phase = 0;
  let unplaced = 0;
  for (const i of items) {
    const t = placementOf(i, enginePrefix, honoured).tier;
    if (t === "NEXT") next++;
    else if (t === "PHASE") phase++;
    else unplaced++;
  }
  return { next, phase, unplaced };
}

/**
 * The one focus Ready refills from — SC-2741, ADR-013 row 8.
 *
 * `title` is the milestone, or `null` when no open issue sits in any phase
 * milestone at all. Since ADR-035 that no longer empties Ready: unplaced work
 * is drawn after placed work, so a missing focus is a reading, not a gate.
 */
export interface ActiveMilestone {
  readonly title: string | null;
  readonly why: string;
}

/**
 * **The lowest engine phase with an open issue, else the payload's.**
 *
 * Kanban pull, Jason's call of 2026-11-11: one active focus. The frontier is
 * `openFrontier` in `lib/board-mirror.ts` — the reading `plan-deps` already
 * prints as "Frontier: Phase 6" — reused rather than re-decided, because a
 * second minimum over the same phases is a second decider.
 *
 * - `open` is EVERY open issue the caller can see, claimed and blocked ones
 *   included. A phase whose work is all in progress is still the focus;
 *   reading only the pickable ones would move the focus past work that is
 *   not finished.
 * - Milestone open/closed state is not read. Phases 0-5 here are open
 *   milestones holding no open issue, and they are finished.
 * - **Payload waits for the car** (ADR-013 decision 9): a milestone outside
 *   the engine family becomes the focus only when no engine phase has an
 *   open issue. A `null` prefix is one family — `familyRank`'s reading — so
 *   the lowest phase overall leads.
 * - Two titles at one phase in one family resolve by title, so the answer
 *   does not depend on the order GitHub returned issues in.
 */
export function activeMilestone(
  open: readonly { readonly milestone: string | null }[],
  enginePrefix: string | null,
): ActiveMilestone {
  const phased = open.filter(i => phaseOf(i.milestone) !== null);
  const engine = phased.filter(i => familyRank(i.milestone, enginePrefix) === 0);
  const payload = phased.filter(i => familyRank(i.milestone, enginePrefix) !== 0);
  const focusIn = (pool: typeof phased): string | null => {
    const frontier = openFrontier(pool.map(i => ({ state: "OPEN", phase: phaseOf(i.milestone) })));
    if (frontier === null) return null;
    const titles = pool
      .filter(i => phaseOf(i.milestone) === frontier)
      .map(i => i.milestone as string)
      .sort();
    return titles[0] ?? null;
  };
  const car = focusIn(engine);
  if (car !== null) {
    return {
      title: car,
      why:
        enginePrefix === null
          ? `${car} is the lowest phase with an open issue (no engine family is configured)`
          : `${car} is the lowest ${enginePrefix} phase with an open issue`,
    };
  }
  const load = focusIn(payload);
  if (load !== null) {
    return {
      title: load,
      why: `no ${enginePrefix} phase has an open issue, so the payload's lowest phase, ${load}, is next`,
    };
  }
  return {
    title: null,
    why: "no open issue sits in any phase milestone, so no phase is the focus; unplaced work is drawn after it in its own order (ADR-035)",
  };
}

/**
 * May this card be in Ready? The ONE predicate, for entry and for stay.
 *
 * #2430, ADR-021 decision 1 (Jason, 2026-11-18): **phases order work; they do
 * not gate it.** A card in ANY placed phase may be in Ready — engine or
 * payload, lowest phase or not — because what may start is decided by what
 * blocks it (eligibility, before this), and phase is only how Ready SORTS
 * (`readyOrderFor`). Until #2430 this read "the active milestone exactly",
 * which held 31 of 37 Convergence issues back behind nothing anyone wrote.
 *
 * ADR-035 (SC-2831): **unplaced work enters too, after every placed phase.**
 * A card no phase milestone places — no milestone, or one with no `Phase N`
 * in its title — may be in Ready when it is eligible, and `readyOrderFor`
 * ranks it after every placed card (tier), then by its milestone's due date,
 * then by what it unblocks, then by number. This amends ADR-013 row 8 ("label-only
 * issues never enter Ready") and ADR-021's "not decided here"; the phase is still
 * only how Ready SORTS.
 *
 * Two labels hold an UNPLACED card out, and only an unplaced one (ADR-035
 * decision 3): `needs-criterion`, whose pull request `closing-references`
 * would refuse, and `STATUS_VIEW_LABEL`, because the pinned status issue is
 * not work. A placed card carrying `needs-criterion` is untouched; that is a
 * separate question the ADR leaves open.
 *
 * `expedited` is the caller's reading of the expedite lane: an honoured
 * promotion on the way in, carrying the configured label for a card already
 * in Ready. It enters from anywhere, held-out labels included, as it always did.
 *
 * `active` is no longer read here. It stays in the signature because every
 * caller already holds it and reports it as the focus; the decision no longer
 * depends on it.
 */
export function inReadyScope(
  r: { readonly milestone: string | null; readonly labels: readonly string[] },
  _active: ActiveMilestone,
  expedited: boolean,
): boolean {
  if (expedited) return true;
  if (phaseOf(r.milestone) !== null) return true;
  return !r.labels.includes(NEEDS_CRITERION_LABEL) && !r.labels.includes(STATUS_VIEW_LABEL);
}

/**
 * Split candidates into the ones Ready may draw from and the ones it may not.
 *
 * Every Ready writer and the report call this between the eligibility
 * decision and `selectReady`, so the scope is decided once (SC-2741). Order
 * is preserved; ordering is still `readyOrderFor`'s.
 */
export function scopedCandidates<T extends Rankable>(
  eligible: readonly T[],
  active: ActiveMilestone,
  honoured: ReadonlySet<number>,
): { inScope: T[]; outOfScope: T[] } {
  const inScope: T[] = [];
  const outOfScope: T[] = [];
  for (const c of eligible) {
    (inReadyScope(c, active, honoured.has(c.number)) ? inScope : outOfScope).push(c);
  }
  return { inScope, outOfScope };
}

/**
 * How full Ready is — the ONE answer, read by the writer and by the report.
 *
 * ## Why this exists (#1852)
 *
 * Two files answered "how full is Ready" and answered differently.
 * `scripts/board-ready.ts` counted **every card**, arguing correctly that a
 * pull request parked in the lane occupies a slot a puller can see.
 * `scripts/work-status.ts` counted **open issues only**, arguing equally
 * correctly that a lane of closed cards has nothing to start. Neither was
 * wrong about the question it asked; they were asking different questions
 * and the plan treated the answers as one number.
 *
 * Measured on main 2026-11-07, with a draft card and issue #1650 in the
 * lane at a cap of 2: the writer reported `2 of 2, so it is full and nothing
 * was promoted` and refused 37 eligible issues, while the report reported
 * `1 of 2 SHORT` and exited non-zero. **The lane was physically full and
 * functionally empty, and no single integer could say so.**
 *
 * That is `.claude/rules/checks-must-be-able-to-fail.md`'s fourth shape
 * inverted — not two deciders that agree, but two that disagree with no
 * single site a mutation could move — and this module's own header records
 * it happening here before, on 2026-11-05, between `isReady` and `target()`.
 *
 * ## Both numbers, because the state needs both
 *
 * `cards` bounds promotion: a slot held by anything is not free, so the
 * writer cannot exceed the depth by however many non-issues the lane holds.
 * `dispatchable` is what a session can actually start. `WEDGED` is the state
 * that needed naming: full by cards, empty by work, and reachable by one
 * undispatchable card at a cap of 2.
 */
export type OccupancyVerdict = "ROOM" | "FULL" | "WEDGED" | "UNMEASURED";

/**
 * One card in the Ready lane, as much of it as the occupancy decision needs.
 *
 * Deliberately not the GraphQL node. The caller reads the board; this module
 * decides. A test that had to build a `ProjectV2Item` to ask a yes/no question
 * would be testing the query.
 */
export interface ReadyCard {
  /** `content.__typename` — `"Issue"`, `"PullRequest"`, or absent for a draft. */
  readonly typename?: string;
  /** `content.state` — `"OPEN"` or `"CLOSED"` for an issue. */
  readonly state?: string;
  /**
   * `content.number`. Absent when the query did not select it, which holds
   * the slot — see {@link holdsReadySlot}.
   */
  readonly number?: number;
}

/**
 * Does this card hold a Ready slot? — #1905.
 *
 * ## The race
 *
 * `board-ready.yml` and `board-flow.yml` both fire on `issues: assigned`.
 * `board-ready` counted the just-assigned card as occupying Ready, concluded
 * the lane was full, and promoted nothing; `board-flow` moved that same card
 * to *In progress* one second later. Measured 2026-11-08: `board-ready` at
 * 13:06:55Z read *"Ready holds 1 of its depth of 1"*, `board-flow` moved
 * #1668 out at 13:06:56Z, and the lane was then empty with nothing queued.
 *
 * ## `movingIssue` is ONE issue number, and that bound is the whole design
 *
 * The caller passes the number of the issue **this event is about** — the
 * card `board-flow` is moving out of Ready in the run racing this one. That
 * single card does not hold its slot. Nothing else is excluded.
 *
 * **The first version of this excluded every assigned open issue**, on the
 * argument that `laneFor` maps `issue_assigned` to `In progress`
 * unconditionally, so such a card is always leaving. Review found the hole
 * and it is a real one: `laneFor` is a pure decision function, not a
 * guarantee the write it feeds ever lands. `scripts/board-flow.ts` gates the
 * write behind `actorMayWrite`, which refuses GitHub's **Triage** role —
 * sufficient to assign an issue, absent from `WRITING_PERMISSIONS` — and the
 * write also fails on an expired token or a GraphQL error, both recorded
 * happening here. A card whose move failed is OPEN, assigned, and still in
 * Ready **forever**; the old predicate excluded it on every later run, so
 * the writer promoted on top of it with nothing bounding the pile. That is
 * the over-the-cap outcome this file says must never happen, and it also
 * re-opened #1852's split: `lib/board-lane-health.ts` kept counting that
 * card, so the writer and the health report disagreed permanently.
 *
 * Keying on the event's own issue number bounds all of it:
 *
 * - **At most one card** is ever excluded, in the one run that races.
 * - **It is self-correcting.** A later run is about a different issue, so a
 *   card whose move failed is counted normally again and the lane reads
 *   over-depth, which `board-lane-health` reports.
 * - **No permanent disagreement.** The health report takes its own reading
 *   with no event, so it excludes nothing; the difference exists only
 *   during the racing run.
 *
 * **The residual, stated rather than hidden:** if `board-flow`'s write
 * fails, the lane ends that run one card over its depth. At the instant
 * this predicate is asked, a successful move and a failed one are
 * indistinguishable — the card is in Ready either way — so one is the floor,
 * not a choice. Bounded and visible beats dry and silent.
 *
 * ## Why not the three options #1905 listed
 *
 * - **Chain `board-ready` on `board-flow`'s completion.** It drops
 *   triggers. `board-ready` fires on five issue events and `board-flow` on
 *   three; a `workflow_run` chain loses `unassigned` and `opened`, both
 *   `--top-up` sources, and its payload carries neither the originating
 *   issue nor the action, so the mode could not be resolved.
 * - **Fold the top-up into `board-flow`.** Works, and couples the move to
 *   the refill for a defect one predicate wide.
 * - **Re-read before concluding FULL.** #1905 rejected it and was right:
 *   it narrows the window instead of closing it.
 *
 * ## The direction this is allowed to be wrong in
 *
 * Toward **holding** the slot, so every uncertain reading holds:
 *
 * - `movingIssue` **absent** excludes nothing. A caller that does not know
 *   which card is moving must not thereby empty the lane.
 * - A card whose **`number`** the query did not select holds it. Absent is
 *   UNMEASURED, never "matches".
 * - A **non-issue** holds it. A pull request parked in Ready takes a slot
 *   exactly as an issue does, and `board-flow` moves no PR on an issue
 *   assignment.
 * - A **closed** issue holds it, because nothing here is a tidier.
 */
export function holdsReadySlot(card: ReadyCard, movingIssue?: number): boolean {
  if (card.typename !== "Issue") return true;
  if (card.state !== "OPEN") return true;
  // **ONE guard for both absences, and the mutation battery is why.** They
  // were two lines — `movingIssue === undefined` and `card.number ===
  // undefined` — and mutating EITHER turned zero cases red, because each
  // was held up by the other through the `!==` below. Two guards answering
  // one question are behaviourally one guard, and no behavioural test can
  // tell them apart.
  //
  // They are not redundant, which is the trap: `undefined !== undefined` is
  // FALSE, so with both removed a card whose number was never selected, in
  // a run that named no mover, frees its slot — and that is every card on
  // the board. One site, and a case that is red when it goes.
  if (movingIssue === undefined || card.number === undefined) return true;
  return card.number !== movingIssue;
}

export interface ReadyOccupancy {
  /** Every card in the lane — an issue, a pull request, a draft. */
  readonly cards: number;
  /** Cards a session can start: open issues. Never above `cards`. */
  readonly dispatchable: number;
  /** `cards - dispatchable`. Named, because it is the thing to clear. */
  readonly undispatchable: number;
  readonly cap: number | null;
  /** Slots a promoter may fill. Always 0 when the cap is unreadable. */
  readonly free: number;
  readonly verdict: OccupancyVerdict;
  readonly why: string;
}

/**
 * The one reading. `dispatchable` above `cards` is a caller bug, not a lane
 * state — it means the two were counted over different populations, which is
 * the defect this function exists to end — so it is refused rather than
 * clamped. A clamp would make the wrong call site look right.
 */
export function readyOccupancy(
  cards: number,
  dispatchable: number,
  /**
   * How deep the lane is allowed to be. The WRITER passes `readyCap`; the
   * REPORT passes `readyTarget`, which is the smaller of the cap and the
   * eligible count. Both are "the depth", and the sentences below say depth
   * for that reason — calling a target a cap in the report's own output is
   * the drift this module exists to stop.
   */
  cap: number | null,
): ReadyOccupancy {
  if (!Number.isInteger(cards) || !Number.isInteger(dispatchable) || cards < 0 || dispatchable < 0) {
    throw new Error(
      `readyOccupancy: cards and dispatchable must be non-negative integers, got ` +
        `${cards} and ${dispatchable}. A count that could not be taken is not a count of zero.`,
    );
  }
  if (dispatchable > cards) {
    throw new Error(
      `readyOccupancy: dispatchable (${dispatchable}) exceeds cards (${cards}), so the two were ` +
        "counted over different populations — which is exactly the defect #1852 closed. " +
        "Both must be read from one pass over one lane.",
    );
  }
  const undispatchable = cards - dispatchable;
  if (cap === null) {
    return {
      cards,
      dispatchable,
      undispatchable,
      cap: null,
      free: 0,
      verdict: "UNMEASURED",
      why:
        "UNMEASURED — throughput could not be read, so Ready's depth is unknown and nothing was promoted",
    };
  }
  const free = Math.max(0, cap - cards);
  if (free > 0) {
    return {
      cards,
      dispatchable,
      undispatchable,
      cap,
      free,
      verdict: "ROOM",
      why: `Ready holds ${cards} of its depth of ${cap}, so ${free} slot(s) are free`,
    };
  }
  // Full by cards. WEDGED is the half that had no name: the lane is at its
  // depth and nothing in it can be started, so the writer will not refill it
  // and the reader will keep refusing. It unsticks only by hand.
  if (dispatchable === 0) {
    return {
      cards,
      dispatchable,
      undispatchable,
      cap,
      free: 0,
      verdict: "WEDGED",
      why:
        `Ready holds ${cards} of its depth of ${cap} and NONE of them can be started — ` +
        `${undispatchable} card(s) in the lane ${undispatchable === 1 ? "is" : "are"} not an open ` +
        "issue. Nothing can dispatch a draft or a pull request, and nothing ages one out, so this " +
        "lane is full and empty at the same time and no event will refill it. Clear the lane.",
    };
  }
  return {
    cards,
    dispatchable,
    undispatchable,
    cap,
    free: 0,
    verdict: "FULL",
    why:
      `Ready holds ${cards} of its depth of ${cap}, so it is full and nothing was promoted` +
      (undispatchable > 0
        ? ` — and ${undispatchable} of them cannot be started, so only ${dispatchable} is real work`
        : ""),
  };
}

/**
 * SELECTION: which eligible issues to promote right now.
 *
 * It takes a `ReadyOccupancy` rather than a cap and a count, so the free-slot
 * arithmetic exists exactly once (#1852). It used to compute
 * `max(0, cap - occupied)` itself, which made it the second site that decided
 * how full the lane was.
 *
 * This is the replenishment half of the commitment point, and it is what
 * makes the cap something other than a ceiling nobody reaches: a pull frees a
 * slot and the next event refills it.
 *
 * **An unreadable cap promotes nothing, and says so.** The tempting
 * fallback — promote everything eligible and let a human trim it — is the
 * exact failure the cap exists to prevent, performed automatically.
 */
/**
 * SC-2786 (#2431): what each eligible issue names, and which files are
 * already taken and by whom — an in-progress issue, an open pull request, or
 * a card already in Ready. `filesOf` lacking an issue means it names none.
 */
export interface ReadyFileClaims {
  readonly filesOf: ReadonlyMap<number, readonly string[]>;
  readonly held: ReadonlyMap<string, string>;
}

/** One issue Ready passed over this fill, and the file that stopped it. */
export interface ReadySkip {
  readonly number: number;
  readonly file: string;
  readonly holder: string;
}

/**
 * SC-2786's one decider: the first of `files` somebody already holds, and
 * who, or `null`. Exact paths, as `sharedFiles` in `lib/issue-file-overlap.ts`
 * compares them — a source file and its test are edited together by one
 * issue, and stem matching would make nearly every pair collide.
 */
export function fileCollision(
  files: readonly string[],
  taken: ReadonlyMap<string, string>,
): { file: string; holder: string } | null {
  for (const file of files) {
    const holder = taken.get(file);
    if (holder !== undefined) return { file, holder };
  }
  return null;
}

/**
 * #4440: the line a draw prints for how many of the issues eligible for it name
 * an unticked criterion, and which others it held back. UNMEASURED when none
 * was read against the specs (never "0 name one"); unread issues are never held.
 */
export function drawServesLine(d: {
  readonly serving: number;
  readonly others: number;
  readonly unread: number;
  readonly heldNoCriterion: readonly number[];
}): string {
  if (d.serving + d.others === 0 && d.unread > 0) {
    return "  Draw: UNMEASURED (the specs were not read, so no issue was split by criterion).";
  }
  const held =
    d.heldNoCriterion.length === 0
      ? ""
      : `; held back because a serving issue in their milestone was taken: ${d.heldNoCriterion.map(n => `#${n}`).join(", ")}`;
  return `  Draw: ${d.serving} name an unticked criterion, ${d.others} do not${held}.`;
}

export function selectReady<T extends Rankable>(
  eligible: readonly T[],
  occ: ReadyOccupancy,
  enginePrefix: string | null,
  honoured: ReadonlySet<number>,
  // SC-2786. `null` is a caller that read no files, and fills exactly as
  // before; the writer always passes one.
  claims: ReadyFileClaims | null = null,
): {
  readonly promote: readonly T[];
  readonly why: string;
  readonly skipped: readonly ReadySkip[];
  /** #4440: eligible issues that name an unticked criterion. */
  readonly serving: number;
  /** #4440: eligible issues that were read and name none (or only ticked ones). */
  readonly others: number;
  /** #4440: eligible issues never read against the specs. */
  readonly unread: number;
  /** #4440: issues held back because a serving issue in their milestone was promoted. */
  readonly heldNoCriterion: readonly number[];
} {
  const serving = eligible.filter(i => i.servesUnticked === true).length;
  const others = eligible.filter(i => i.servesUnticked === false).length;
  const unread = eligible.length - serving - others;
  if (occ.free === 0) {
    // One branch for every reason there is no room — UNMEASURED, FULL and
    // WEDGED each carry their own sentence on the reading itself, so this
    // does not restate them and cannot disagree with them.
    return { promote: [], why: occ.why, skipped: [], serving, others, unread, heldNoCriterion: [] };
  }
  // A copy, not a sort in place: the caller's array is its own decision
  // record and reordering it changes what its log prints.
  const ranked = [...eligible].sort(readyOrderFor(enginePrefix, honoured));
  const promote: T[] = [];
  const skipped: ReadySkip[] = [];
  // Taken = what others hold, plus what this fill has already picked. An
  // issue passed over keeps its rank: it is skipped, never re-ordered, so the
  // next fill meets it first again once its file is free.
  const taken = new Map(claims?.held ?? []);
  // #4440: inside one milestone `readyOrderFor` visits every issue that names
  // an unticked criterion before one that was read and names none, so by the
  // time a "names none" issue comes up, every serving one of its milestone has
  // been promoted or passed over. If any was promoted, the spare slot is not
  // given to work whose merge ticks no box. A serving issue passed over for a
  // file collision is not "left", so it never starves the lane. Unread (null)
  // issues are never held, and an honoured expedite card sorts into the first tier, before any serving issue is promoted, so it is never held either.
  const heldNoCriterion: number[] = [];
  const servingPromoted = new Set<string>();
  const milestoneKey = (i: Rankable): string => i.milestone ?? "";
  for (const issue of ranked) {
    if (promote.length >= occ.free) break;
    if (issue.servesUnticked === false && servingPromoted.has(milestoneKey(issue))) {
      heldNoCriterion.push(issue.number);
      continue;
    }
    const files = claims?.filesOf.get(issue.number) ?? [];
    // #4165: a DA-owned file (#296), in the body or a trusted marked comment,
    // is never promoted — the same reading `board-ready` holds by.
    const daOwned = daOwnedAmong(files);
    if (daOwned.length > 0) {
      skipped.push({ number: issue.number, file: daOwned[0]!, holder: "DA-owned state (#296)" });
      continue;
    }
    const hit = fileCollision(files, taken);
    if (hit !== null) {
      skipped.push({ number: issue.number, file: hit.file, holder: hit.holder });
      continue;
    }
    promote.push(issue);
    if (issue.servesUnticked === true && !honoured.has(issue.number)) servingPromoted.add(milestoneKey(issue));
    for (const f of files) if (!taken.has(f)) taken.set(f, `#${issue.number} (picked this fill)`);
  }
  return {
    promote,
    skipped,
    serving,
    others,
    unread,
    heldNoCriterion,
    why:
      `${occ.why}; ${eligible.length} eligible, promoting ${promote.length} ` +
      (enginePrefix === null
        ? "in phase then age order"
        : `in ${enginePrefix}-first, then phase, then age order`) +
      (skipped.length === 0 ? "" : `, passing over ${skipped.length} that name a file already taken`),
  };
}

/**
 * Why an eligible issue did not move.
 *
 * **Two causes, two sentences.** The writer printed "Ready is at its
 * depth" for every eligible issue it held back, including when the depth
 * was never read — so a run that measured nothing told the reader the lane
 * was full, one line below its own UNMEASURED warning. ai-review found it
 * on #1793 and it is the same defect in miniature as the lane health row
 * that blamed the board: a reading that names the wrong cause sends the
 * next person to the wrong place.
 *
 * It lives here rather than inline in the script so a case can hold it.
 *
 * **Three causes now, not two** (#1852). "Ready is at its depth" is true of a
 * WEDGED lane and sends the reader to the depth — which is not the thing to
 * change. A lane held at its cap by cards nobody can start needs clearing,
 * and the held issues are the evidence that something wants the slot.
 */
export function heldReason(occ: ReadyOccupancy): string {
  switch (occ.verdict) {
    case "UNMEASURED":
      return "Ready's depth could not be measured, so nothing was promoted";
    case "WEDGED":
      return (
        `Ready is at its depth of ${occ.cap} and WEDGED — every card in it is undispatchable, ` +
        "so clearing the lane is the fix, not lowering the depth"
      );
    case "FULL":
    case "ROOM":
      return "Ready is at its depth";
    default: {
      const unhandled: never = occ.verdict;
      throw new Error(
        `heldReason: unclassified occupancy verdict ${JSON.stringify(unhandled)}. ` +
          "Every verdict must name its own cause — defaulting a new one to 'at its depth' is " +
          "how WEDGED read as a lane that only needed a bigger cap.",
      );
    }
  }
}

/**
 * What to do about cards in Ready nobody can start — the REPORT's question.
 *
 * ## Not the same question as `heldReason`, which is why it is not the same
 * sentence
 *
 * ai-review round 1 of #1857. `heldReason` answers *why did this eligible
 * issue not move*, and both callers ask it while iterating items they held
 * back. In a `ROOM` reading those items are held because promoting into the
 * free slots reaches the depth, so "Ready is at its depth" is true of them.
 *
 * `scripts/work-status.ts` promotes nothing. It is describing a lane, and it
 * says this whenever the lane holds a card that is not an open issue —
 * including when the lane is SHORT. Routing that through `heldReason` printed
 * "Ready is at its depth" over a lane holding 2 of a depth of 5. That is
 * false, and it is the wrong instruction besides: a short lane is fixed by
 * promoting, not by clearing.
 *
 * ## Two renderings, one decider
 *
 * Both switch on a verdict neither computes. `readyOccupancy` remains the only
 * thing that decides how full Ready is, so a mutation of the reading moves
 * both sentences together and neither can drift from the other's arithmetic —
 * which is the property #1852 bought and the thing a second *decider* would
 * have given back.
 */
export function undispatchableRemedy(occ: ReadyOccupancy): string {
  switch (occ.verdict) {
    case "UNMEASURED":
      return (
        "Ready's depth could not be read, so whether those card(s) are costing a slot " +
        "is unknown too"
      );
    case "WEDGED":
      return (
        `Ready is at its depth of ${occ.cap} and WEDGED — NOTHING in the lane can be started, ` +
        "so clearing the lane is the fix. Promotion cannot help: there is no slot to promote into"
      );
    case "FULL":
      return (
        `Ready is at its depth of ${occ.cap}, so each of them holds a slot a startable issue ` +
        "could be in — clear them and the next promotion fills the lane"
      );
    case "ROOM":
      return (
        `Ready is NOT full — it holds ${occ.cards} of its depth of ${occ.cap}, so ${occ.free} ` +
        "slot(s) are free and PROMOTING is what fixes this lane. Clearing the undispatchable " +
        "card(s) is worth doing and is not what is holding it short"
      );
    default: {
      const unhandled: never = occ.verdict;
      throw new Error(
        `undispatchableRemedy: unclassified occupancy verdict ${JSON.stringify(unhandled)}. ` +
          "Every verdict must name its own remedy — defaulting a new one to 'clear the lane' " +
          "sends a SHORT lane's reader to the one fix that cannot work.",
      );
    }
  }
}

/**
 * A candidate a consumer's configured hold label keeps out of Ready — #3759.
 * `labels` is every configured hold label the issue carries, in config order.
 */
export interface HeldByLabel {
  readonly number: number;
  readonly labels: readonly string[];
}

/**
 * Split candidates into those Ready may draw from and those a consumer's
 * `board.holdLabels` keep out (#3759). A consumer has issues no worker may
 * take (`ready-for-human`, `needs-info`); rungate cannot know their names, so
 * the consumer lists them. With none configured every candidate is kept, which
 * is the behaviour before the key existed. Order is preserved.
 *
 * Applied to the candidates only. A card already in Ready that carries a hold
 * label is demoted by `incumbentDecisions` (lib/board-ready-fanout.ts, #3884),
 * which reads the same labels the same way.
 */
export function withoutHeldLabels<T extends Rankable>(
  candidates: readonly T[],
  holdLabels: readonly string[],
): { readonly kept: T[]; readonly held: HeldByLabel[] } {
  const kept: T[] = [];
  const held: HeldByLabel[] = [];
  for (const c of candidates) {
    // GitHub label names are case-insensitive, so the match is too.
    const have = c.labels.map(l => l.toLowerCase());
    const carried = holdLabels.filter(l => have.includes(l.toLowerCase()));
    if (carried.length === 0) kept.push(c);
    else held.push({ number: c.number, labels: carried });
  }
  return { kept, held };
}

/** A candidate whose Files section names DA-owned files — #4165. */
export interface HeldByDaOwned {
  readonly number: number;
  readonly files: readonly string[];
}

/**
 * Split candidates into those Ready may draw from and those whose body's
 * "## Files this will change" names a DA-owned file (#4165). The DA writes
 * `project-state.json`, `PROJECT-STATE.md` and `SUCCESS.md`; a lane worker
 * never does (#296), so Ready must not hand it one. `bodyOf` returns `undefined`
 * for a body that was not read, which keeps the card (a miss reads fewer files,
 * never invents one). Order is preserved. Applied to candidates only: a card
 * already in Ready is not moved.
 */
export function withoutDaOwnedFiles<T extends { readonly number: number }>(
  candidates: readonly T[],
  bodyOf: (number: number) => string | undefined,
  filesOf?: (number: number) => readonly string[],
): { readonly kept: T[]; readonly held: HeldByDaOwned[] } {
  const kept: T[] = [];
  const held: HeldByDaOwned[] = [];
  for (const c of candidates) {
    // The body's Files section, or the files a trusted marked comment names
    // (`filesOf`, #3192): one decider for every reader (#4165).
    const files = [
      ...new Set([...daOwnedFilesNamed(bodyOf(c.number) ?? ""), ...daOwnedAmong(filesOf?.(c.number) ?? [])]),
    ];
    if (files.length === 0) kept.push(c);
    else held.push({ number: c.number, files });
  }
  return { kept, held };
}

/**
 * The one sentence for a card held out for naming a DA-owned file, shared by
 * `board-ready`'s run summary and `work-status`.
 */
export function heldByDaOwnedLine(h: HeldByDaOwned): string {
  return (
    `#${h.number} held out of Ready: its Files this will change names ${h.files.join(", ")}, ` +
    `which ${h.files.length === 1 ? "is" : "are"} DA-owned (#296); the DA writes it, not a lane worker`
  );
}

/** One line per held card; `[]` when none, so an unaffected tree prints what it did before. */
export function heldByDaOwnedLines(held: readonly HeldByDaOwned[]): string[] {
  return held.map(heldByDaOwnedLine);
}

/**
 * The run-summary lines for what `withoutHeldLabels` skipped: one count per
 * label, then each issue by number. `[]` when nothing was skipped, so a tree
 * with no hold labels prints exactly what it printed before.
 */
export function heldByLabelLines(held: readonly HeldByLabel[]): string[] {
  if (held.length === 0) return [];
  const perLabel = new Map<string, number[]>();
  for (const h of held) {
    for (const l of h.labels) perLabel.set(l, [...(perLabel.get(l) ?? []), h.number]);
  }
  return [...perLabel].map(
    ([label, numbers]) =>
      `  ${numbers.length} eligible issue(s) skipped for carrying hold label "${label}" (board.holdLabels): ` +
      numbers.map(n => `#${n}`).join(", "),
  );
}
