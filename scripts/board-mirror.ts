#!/usr/bin/env bun
/**
 * Put a spec's criteria onto the project board, where they can be SEEN (#1647).
 *
 * Step 3 of `docs/adr/ADR-003-spec-to-tracker-mapping.md` says the issue body
 * declares which criteria the work serves. That is the right place for the
 * fact and the wrong place to read it from: a board renders FIELDS, not
 * bodies, so grouping by milestone shows the phase and the criteria stay
 * invisible until somebody opens all 27 issues one at a time.
 *
 * This command derives a text field from the bodies and writes it to the
 * board. **The field is a mirror. The body is the source.** A project custom
 * field is invisible to `gh` — `gh issue list --json projectItems` returns
 * Status and nothing else, measured on #1592 — so an agent can never read this
 * column, and nothing load-bearing may be put in it. It exists so a person can
 * look at the board and see the trace. If the column and the body disagree,
 * the body is right; re-run this, do not edit the cell.
 *
 * ## Ready is written, not filtered, and that is measured
 *
 * The obvious design is a saved view on `is:open no:blocked-by`. It does not
 * work: those filters match on whether a dependency LINK exists, not on
 * whether the blocker is still open. See `isReady` in `lib/board-mirror.ts`
 * for the four public issues that prove it. So readiness is computed from
 * `issueDependenciesSummary.blockedBy` — the OPEN count, a different field
 * from `totalBlockedBy` — and written to Status.
 *
 * ## It only ever moves Status between Backlog and Ready
 *
 * A board column is also a person's workspace. An item somebody has dragged to
 * *In progress*, *In review* or *Done* is a statement this command has no
 * standing to overrule, and the whole value of the lane dies the first time it
 * stamps on one. So the transition set is closed and tiny: empty or Backlog
 * may become Ready, Ready may fall back to Backlog, and every other reading is
 * left exactly where it is and reported as skipped.
 */
import { existsSync, readFileSync } from "fs";
import { isAbsolute, join } from "path";
import { parseArgs } from "util";
import { createGitHubClient, listIssueCommentRows, type GitHubClient } from "../lib/github";
import { nextCursor } from "../lib/graphql-cursor";
import { readFailure } from "./board-snapshot";
import { readOpenPrFiles } from "../lib/open-pr-files";
import { attachFileComments, daOwnedAmong, daOwnedFilesNamed, issueFilesReading, markerLines, type IssueComment } from "../lib/issue-file-overlap";
import { enginePrefixReading, readExpediteLabel, readHoldLabels, readQueueLabel, readReadyFloor } from "../lib/config-readers";
import {
  ghWithoutGhToken,
  inMilestoneFamily,
  readLiveIssues,
  type GraphQlExec,
  type LiveIssue,
} from "../lib/live-issues";
import {
  activeMilestone,
  heldReason,
  readyCap,
  readyDepth,
  rankableReading,
  readyOccupancy,
  scopedCandidates,
  selectReady,
  type ActiveMilestone,
  type ReadyFileClaims,
  withoutHeldLabels,
  workNextReading,
  type WorkNextReading,
  type ReadyOccupancy,
} from "../lib/board-ready-rule";
import { measureClosedIssues } from "../lib/board-throughput";
import { readOpenIssueMilestones } from "../lib/active-milestone";
import { incumbentDecisions } from "../lib/board-ready-fanout";
import {
  criterionIdsIn,
  isReady,
  mirrorRows,
  specCriteriaIn,
  specPathSweep,
} from "../lib/board-mirror";
import { placementCoverage } from "../lib/spec-placement";
import { honouredWithKeptExpedited, placementCell, scopeNamingLines } from "../lib/work-status";

/**
 * THE one non-zero exit, so `test/board-mirror.test.ts` can build a mutant
 * with it set to `0` and prove each refusal is what the case observed
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
export const REFUSAL_EXIT = 1;

/**
 * Which open issues in any queued milestone family lack the queue label —
 * #2062, SC-2609, widened to every opted-in family by SC-2777.
 *
 * `plan-issues --decompose` labels what it creates, and nothing labelled an
 * issue somebody milestoned by hand: on 2026-11-12 six such issues took the
 * `queue-label` reading (B6) from 12 of 12 to 6 of 12 (#2020). That reading
 * counts open issues whose milestone is in a queued family, so this picks
 * its population with the same {@link inMilestoneFamily} rather than a test
 * of its own — two deciders of "queued issue" would disagree on some title,
 * and the repair would leave the reading short while reporting nothing to do.
 *
 * A cut label list is `unreadable`, not missing: the label may be on the page
 * that was not read. An issue whose label WAS read is fine either way.
 */
export function queueLabelRepairs(
  issues: readonly Pick<LiveIssue, "number" | "state" | "milestone" | "labels" | "labelsTruncated">[],
  families: readonly string[],
  queueLabel: string,
): { add: number[]; unreadable: number[] } {
  const add: number[] = [];
  const unreadable: number[] = [];
  for (const i of issues) {
    // SC-2777: any family the queue holds, through the same inMilestoneFamily
    // the readings use, so "in a family" has one answer.
    if (i.state !== "OPEN" || !families.some(f => inMilestoneFamily(i.milestone, f))) continue;
    if (i.labels.includes(queueLabel)) continue;
    if (i.labelsTruncated === true) unreadable.push(i.number);
    else add.push(i.number);
  }
  return { add, unreadable };
}

/**
 * The milestone families whose phase issues belong in the one queue — SC-2777.
 *
 * Every spec that opts itself in (`board: { scope: active, prefix }`, SC-2776)
 * names its family; there is no list in config (ADR-018 Decision 1). The
 * configured engine family, `board.milestonePrefix`, is included as well, so a
 * tree whose specs have not opted in yet labels exactly what it labelled
 * before. The spec-placement reading holds the engine spec's own block to
 * that config, so the two do not drift apart unseen.
 *
 * A sweep that could not be read is UNMEASURED, not "no families": labelling
 * from a partial list would leave an opted-in family out of the queue with
 * nothing saying so. No family at all is refused the same way.
 */
export function queueFamilies(root: string): { families: string[]; unmeasured: string | null } {
  const sweep = placementCoverage(root, specPathSweep, (base, path) => readFileSync(join(base, path), "utf-8"));
  if (sweep.reading === "UNMEASURED") {
    return {
      families: [],
      unmeasured:
        `board-mirror: UNMEASURED — the specs/ sweep could not be read, so which families opt in is unknown: ` +
        `${sweep.unmeasuredReasons.join("; ")}. Nothing written.`,
    };
  }
  const families = new Set<string>();
  for (const s of sweep.specs) {
    const prefix = s.board.settings.prefix;
    if (s.board.scope === "active" && prefix !== undefined) families.add(prefix);
  }
  const engine = enginePrefixReading(root);
  if (engine.prefix !== null) families.add(engine.prefix);
  if (families.size === 0) {
    return {
      families: [],
      unmeasured:
        engine.unmeasured ??
        "board-mirror: UNMEASURED — no spec opts into the engine (board: { scope: active, prefix }) and " +
          "board.milestonePrefix is not set, so there is no family to label. Nothing written.",
    };
  }
  return { families: [...families].sort(), unmeasured: null };
}

/**
 * `board-mirror --queue-label --repo owner/name [--write]` — #2062, SC-2609.
 *
 * Reads the repository's open issues through the one reader the board
 * readings use (`readLiveIssues`), and adds `board.queueLabel` to each that
 * {@link queueLabelRepairs} names. It never touches the project board, so it
 * runs on the job's own `GITHUB_TOKEN`: ADR-013 puts issue writes there and
 * keeps `RUNGATE_PROJECT_TOKEN` to the board-mirror step that writes the
 * Criteria column. `.github/workflows/phase-order.yml` runs both, as separate
 * steps, when an issue's milestone changes.
 *
 * Idempotent like `plan-deps`: every run reads the whole tracker and adds only
 * what is missing, so it does not matter which issue fired it, and an issue
 * milestoned by a tool (whose `GITHUB_TOKEN` write fires no event) is repaired
 * by the next run.
 *
 * Refuses, writing nothing, when no family can be read ({@link queueFamilies})
 * or the queue label is not configured — a tree that never named a queue has
 * no queue, not an empty one — or when any candidate's label list was cut.
 */
export async function queueLabelRun(opts: {
  repo: string;
  /** Every family the queue holds — {@link queueFamilies}. Empty refuses. */
  families: readonly string[];
  familiesUnmeasured: string | null;
  queueLabel: string | null;
  write: boolean;
  exec?: GraphQlExec;
  log?: (line: string) => void;
}): Promise<number> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const exec = opts.exec ?? ghWithoutGhToken;
  if (opts.families.length === 0) {
    log(opts.familiesUnmeasured ?? "board-mirror: UNMEASURED — there is no milestone family to label. Nothing written.");
    return REFUSAL_EXIT;
  }
  if (opts.queueLabel === null) {
    log("board-mirror: UNMEASURED — board.queueLabel is not set, so there is no queue to label into. Nothing written.");
    return REFUSAL_EXIT;
  }
  const issues = await readLiveIssues(opts.repo, false, exec);
  const { add, unreadable } = queueLabelRepairs(issues, opts.families, opts.queueLabel);
  if (unreadable.length > 0) {
    log(
      `board-mirror: UNMEASURED — the label list was cut for ${unreadable.map(n => `#${n}`).join(", ")}, so ` +
        `"${opts.queueLabel}" may be on a page that was not read. Nothing written.`,
    );
    return REFUSAL_EXIT;
  }
  if (add.length === 0) {
    log(
      `board-mirror: every open issue in ${opts.families.map(f => `"${f} Phase"`).join(", ")} carries ` +
        `"${opts.queueLabel}" — nothing to add.`,
    );
    return 0;
  }
  // Every repair is attempted, and the run ends red naming each that failed
  // (#2099). The first failure used to throw out of the loop, so the rest of
  // the batch waited for the next run with no record of which were skipped.
  const failed: string[] = [];
  for (const n of add) {
    if (opts.write) {
      try {
        exec(["issue", "edit", String(n), "--repo", opts.repo, "--add-label", opts.queueLabel]);
      } catch (e) {
        failed.push(`#${n} (${(e as Error).message})`);
        log(`  FAILED     #${n}  + ${opts.queueLabel}: ${(e as Error).message}`);
        continue;
      }
    }
    log(`  ${opts.write ? "labelled" : "would label"}  #${n}  + ${opts.queueLabel}`);
  }
  if (!opts.write) log(`\n  (reporting only — pass --write to apply)`);
  if (failed.length > 0) {
    log(`board-mirror: ${failed.length} of ${add.length} label write(s) failed: ${failed.join(", ")}. Every other was attempted.`);
    return REFUSAL_EXIT;
  }
  return 0;
}

/**
 * `owner/name`, or `null` for anything that is not exactly that.
 *
 * **`split("/")[1]` is `undefined` for `--repo rungate`, and a `!` only
 * silences the type checker.** That `undefined` reached
 * `measureClosedIssues` and surfaced as an opaque GraphQL error far from
 * the typo that caused it — ai-review on #1795.
 *
 * Exported because the first version of this guard was inline in
 * `main()`, where no case could reach it: the mutation battery removed
 * the whole condition and read ZERO. A guard no test can observe is a
 * line in a file (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
export function parseRepo(value: string): { owner: string; name: string } | null {
  const parts = value.split("/");
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  if (!owner || !name) return null;
  return { owner, name };
}

/**
 * The items this command may move, and how many of them hold Ready.
 *
 * **One array, read twice — not two filters that happen to agree.**
 * `occupied` used to be counted over EVERY board item while the
 * transitions were computed over the open ones, so anything the command
 * can never move counted against the cap forever and silently starved
 * promotions. A closed issue whose Status was never taken off Ready is
 * the case ai-review named; a DRAFT board item, which has no state at
 * all, is the one that was live on the board when this was written.
 *
 * Returning both from one pass is the point. Re-spelling
 * `state === "OPEN"` beside the count would be two deciders answering one
 * question, which no behavioural test can tell apart
 * (`.claude/rules/checks-must-be-able-to-fail.md`) — and that is exactly
 * how the two came to disagree. ai-review round 3 of #1795.
 */
export function readyPopulation<T extends { state: string; status: string }>(
  items: readonly T[],
): { writable: T[]; occupied: number } {
  const writable = items.filter(i => i.state === "OPEN");
  return { writable, occupied: writable.filter(i => i.status === READY).length };
}

/**
 * Ready's incumbents that no phase milestone places any more (#2007, #2430;
 * before ADR-021 this was "outside the active milestone").
 *
 * `isReady` answers who may ENTER Ready, so an unblocked, unclaimed card
 * already there computes `to = Ready` and its change was filtered out as no
 * change — a card dragged in by hand, or left behind by a frontier move, held
 * its slot forever. `scripts/board-ready.ts` demoted the same card through
 * `incumbentDecisions`. This asks that same decider with the same scope, so
 * the two Ready writers cannot disagree about an UNCLAIMED incumbent — this
 * command never overwrites a claimed card (`mayWrite`, below), and claiming a
 * card moves it out of Ready anyway — and it adds no
 * predicate of its own (`.claude/rules/checks-must-be-able-to-fail.md`, two
 * deciders that agree).
 *
 * Every item here is an Issue: the board query reads `... on Issue` only.
 */
export function scopeDemotions<
  T extends {
    number: number;
    state: string;
    status: string;
    blockedByOpen: number;
    /** `false` when the blocker count was never read: the decider gets `null`, i.e. UNMEASURED. */
    blockersRead?: boolean;
    milestone: string | null;
    labels: readonly string[];
  },
>(
  items: readonly T[],
  active: ActiveMilestone,
  expediteLabel: string | null,
  holdLabels: readonly string[] = [],
): Array<{ item: T; to: string }> {
  const byNumber = new Map(items.map(i => [i.number, i]));
  const decisions = incumbentDecisions(
    items.map(i => ({
      number: i.number,
      typename: "Issue",
      state: i.state,
      boardStatus: i.status,
      blockedByOpen: i.blockersRead === false ? null : i.blockedByOpen,
      milestone: i.milestone,
      labels: i.labels,
    })),
    READY,
    // #3884: a Ready card carrying a `board.holdLabels` label is demoted here as in
    // scripts/board-ready.ts; a caller passing none applies none.
    { active, expediteLabel, holdLabels },
  );
  const out: Array<{ item: T; to: string }> = [];
  for (const d of decisions) {
    if (d.demote) out.push({ item: byNumber.get(d.number)!, to: d.to });
  }
  return out;
}

/**
 * The unplaced cards, and the held-out ones, `--ready` names (SC-2831, #3409).
 *
 * Every open, unclaimed, unblocked card — the movers AND the cards already in
 * Ready, which a changes-only reading never named — through the one scope and
 * the one builder `work-status` and `board-ready` print through. `isReady` is the pickable test, the same one that
 * decides who may enter.
 */
export function mirrorNamingLines(
  writable: readonly {
    number: number;
    status: string;
    state: string;
    blockedByOpen: number;
    blockersRead?: boolean;
    assignees: number;
    milestone: string | null;
    labels: readonly string[];
  }[],
  active: ActiveMilestone,
  enginePrefix: string | null,
  honoured: ReadonlySet<number>,
  expediteLabel: string | null = null,
): string[] {
  // Only a card this command may move: one in In progress / In review is not
  // eligible for Ready, and the writer would leave it where it is.
  const pickable = writable.filter(
    i => i.blockersRead !== false && isReady(i) && MAY_OVERWRITE.includes(i.status),
  );
  const named = honouredWithKeptExpedited(
    honoured,
    pickable.filter(i => i.status === READY),
    expediteLabel,
  );
  return scopeNamingLines(scopedCandidates(pickable, active, named), enginePrefix, named);
}

/**
 * Split what this command MAY write into what the cap lets through.
 *
 * **The cap applies here too, and from the same function the workflow
 * uses.** This command is the hand-run second CALLER of Ready's rule —
 * not a second rule, which is the distinction that matters: it and
 * `board-ready.yml` both read `lib/board-ready-rule.ts`, so they cannot
 * size the lane differently. Before this, the workflow filled to a
 * derived depth and one hand-run of this command refilled the lane to
 * whatever happened to be eligible.
 *
 * **A demotion to Backlog is never capped**, and that is the half a
 * naive implementation gets wrong. The cap bounds what may ENTER Ready;
 * applying it to departures would pin a claimed or newly-blocked card in
 * the lane for as long as the lane stayed full — the cap would start
 * preserving exactly the staleness it exists to prevent.
 *
 * Exported so a case can hold it. Inline, the only way to observe it was
 * to run the command against a live board.
 */
export function splitReadyChanges<
  T extends {
    item: { number: number; milestone: string | null; labels: readonly string[]; status: string; title?: string; body?: string };
    to: string;
  },
>(
  eligible: readonly T[],
  cap: number | null,
  occupied: number,
  /**
   * `board.milestonePrefix` — the ENGINE milestone family (#1943). Passed
   * in, never read here: `lib/config-readers.ts` holds the one binding, and
   * a second reader is two deciders over one config key.
   */
  enginePrefix: string | null,
  /**
   * `board.expediteLabel` (SC-2735), passed in for the reason `enginePrefix`
   * is: `lib/config-readers.ts` holds the one binding.
   */
  expediteLabel: string | null,
  /**
   * The focus, from `activeMilestone` (SC-2741). REQUIRED: this writer used to
   * promote on its own rule — any phase, label-ranked — and ADR-013 row 8
   * ends that, so it draws from the same scope `scripts/board-ready.ts` does.
   */
  active: ActiveMilestone,
  /**
   * SC-2786: what each candidate names and which files are already taken —
   * built by `readReadyFileClaims`, the reading `scripts/board-ready.ts`
   * builds. REQUIRED, with `null` only for a caller that read none: an
   * optional parameter is how this writer came to fill without it (#3283).
   */
  claims: ReadyFileClaims | null,
  /** #4440: the unticked criterion ids, so the hold board-ready applies holds here too; null reads none. */
  unticked: ReadonlySet<string> | null = null,
): {
  readyWritable: T[];
  heldByCap: T[];
  /** Eligible promotions no phase milestone places — waiting, not held by the cap (#2430). */
  outOfScope: T[];
  selection: ReturnType<typeof selectReady>;
  /**
   * The `work-this-next` reading (#1962), RETURNED rather than printed.
   * This function runs on every invocation; only the caller knows whether
   * `--ready` was passed, and announcing a refused promotion during a
   * Criteria sync is a claim about something the run never attempted.
   */
  workNext: WorkNextReading;
  /** The reading the caller must restate, never re-derive (#1852). */
  occ: ReadyOccupancy;
} {
  const promotions = eligible.filter(c => c.to === READY);
  const demotions = eligible.filter(c => c.to !== READY);
  // **A demotion in THIS batch frees a slot in this batch.** `occupied`
  // is the pre-write count, so handing it to `selectReady` unchanged
  // under-promotes by however many cards are leaving Ready in the same
  // run — a frontier move that demotes three and promotes three would
  // promote none. ai-review round 2 of #1795.
  //
  // Only demotions FROM Ready free anything. This command may also
  // overwrite a card with no Status at all, and counting those would
  // over-promote past the cap — the opposite error, reached by the
  // obvious fix.
  const freed = demotions.filter(c => c.item.status === READY).length;
  // **This command's lane view is OPEN ISSUES ONLY, by design, so its two
  // occupancy counts are one number** (#1852). `readyPopulation` filters to
  // `state === "OPEN"` before counting, deliberately: a closed issue left on
  // Ready counted against the cap forever and starved promotions
  // (ai-review round 3 of #1795), and a draft has no state at all and is
  // dropped before it reaches here.
  //
  // So WEDGED is unreachable from this caller, and that is HONEST rather
  // than convenient: a lane held full by cards this command cannot see is a
  // lane it also cannot clear, and `scripts/board-ready.ts` reads the whole
  // column and reports it. What this caller must not do is invent a second
  // free-slot calculation, which is the defect #1852 closed.
  const after = Math.max(0, occupied - freed);
  const occ = readyOccupancy(after, after, cap);
  const candidates = promotions.map(c => ({
    number: c.item.number,
    milestone: c.item.milestone,
    labels: c.item.labels,
    servesUnticked: unticked === null ? null : rankableReading({ number: c.item.number, title: c.item.title ?? "", body: c.item.body ?? "" }, unticked).servesUnticked ?? null,
  }));
  // The `work-this-next` promotion (#1962), bounded by `cap` — the SAME
  // depth `occ` was built from, not a second reading of it. This is the
  // writer, so this is where the label stops being a report and becomes the
  // order cards are actually written in.
  //
  // `COMPLETE`: these candidates are the board's own items, which is the
  // whole of what this lane draws from, so the ratio has a denominator
  // somebody chose.
  //
  // **It does not log.** This function is called on every run, including a
  // plain `--field Criteria --write` that never passed `--ready` — round 2
  // of #1971's review found it announcing a refused Ready promotion during
  // a Criteria sync, which is a claim about something the run did not
  // attempt. The reading is RETURNED and the caller prints it under
  // `--ready`, where it is true.
  const workNext = workNextReading(candidates, cap, "COMPLETE", expediteLabel);
  // The one scope (SC-2741): the active milestone plus honoured expedite cards.
  const scoped = scopedCandidates(candidates, active, workNext.honoured);
  const waiting = new Set(scoped.outOfScope.map(c => c.number));
  const selection = selectReady(scoped.inScope, occ, enginePrefix, workNext.honoured, claims);
  const skippedFor = new Set(selection.skipped.map(s => s.number));
  // **Written in the order `selectReady` chose, not in board order.**
  // A `filter` over `promotions` re-derives the right MEMBERSHIP in the
  // wrong SEQUENCE, so the log and the write order stop matching the
  // phase-then-age ranking the lane is supposed to express — and a run
  // that dies part-way through would have written an arbitrary subset
  // rather than the highest-ranked one. ai-review round 2 of #1795.
  const byNumber = new Map(promotions.map(c => [c.item.number, c]));
  const chosen = selection.promote.map(p => byNumber.get(p.number)!).filter(Boolean);
  const chosenNumbers = new Set(chosen.map(c => c.item.number));
  return {
    readyWritable: [...demotions, ...chosen],
    heldByCap: promotions.filter(
      c => !chosenNumbers.has(c.item.number) && !waiting.has(c.item.number) && !skippedFor.has(c.item.number),
    ),
    outOfScope: promotions.filter(c => waiting.has(c.item.number)),
    selection,
    occ,
    workNext,
  };
}

const OPEN_PRS_FILES_QUERY = `query($o:String!,$n:String!,$c:String){repository(owner:$o,name:$n){
  pullRequests(first:50,after:$c,states:[OPEN]){
    pageInfo{hasNextPage endCursor}
    nodes{number files(first:100){pageInfo{hasNextPage endCursor} nodes{path}}}}}}`;

const OPEN_ISSUES_FILES_QUERY = `query($o:String!,$n:String!,$c:String){repository(owner:$o,name:$n){
  issues(first:100,after:$c,states:[OPEN]){
    pageInfo{hasNextPage endCursor}
    nodes{number body assignees{totalCount} comments{totalCount}}}}}`;

/**
 * SC-2786 (#3283): the file claims `board-mirror --ready` hands `selectReady`,
 * built the way `scripts/board-ready.ts` builds them — files held by open
 * pull requests, by claimed (assigned) open issues, and by cards that stay in
 * Ready, each read through `issueFilesReading`. First holder wins.
 *
 * `{ unmeasured }` is a refusal: a read that failed is not a repository
 * where nobody holds a file, and promoting on it seats two issues on one
 * file. Both reads are injected so a case can feed them without a network.
 */
export async function readReadyFileClaims(
  read: {
    graphql: (query: string, vars: Record<string, unknown>) => Promise<any>;
    comments: (issue: number) => Promise<readonly IssueComment[]>;
  },
  repo: { owner: string; name: string },
  who: { candidates: readonly number[]; readyIncumbents: readonly number[] },
): Promise<{ claims: ReadyFileClaims; notes: string[] } | { unmeasured: string }> {
  const notes: string[] = [];
  const held = new Map<string, string>();
  try {
    let cursor: string | null = null;
    for (;;) {
      const d: any = await read.graphql(OPEN_PRS_FILES_QUERY, { o: repo.owner, n: repo.name, c: cursor });
      const prs = d?.repository?.pullRequests;
      if (!prs) return { unmeasured: "the open pull request read returned no pullRequests connection" };
      if (!Array.isArray(prs.nodes)) return { unmeasured: "the open pull request read returned no nodes list" };
      for (const pr of prs.nodes) {
        const prFiles = await readOpenPrFiles(read.graphql, repo, pr);
        if ("unmeasured" in prFiles) return { unmeasured: prFiles.unmeasured };
        for (const path of prFiles.paths) {
          if (!held.has(path)) held.set(path, `PR #${pr.number}`);
        }
      }
      const step = nextCursor(prs.pageInfo);
      if (step.kind === "unreadable") return { unmeasured: `the open pull request read: ${step.why}` };
      if (step.kind === "done") break;
      cursor = step.cursor;
    }
    const issues = new Map<
      number,
      { number: number; body: string; comments: number | null; fileComments?: readonly IssueComment[] }
    >();
    const claimed: number[] = [];
    cursor = null;
    for (;;) {
      const d: any = await read.graphql(OPEN_ISSUES_FILES_QUERY, { o: repo.owner, n: repo.name, c: cursor });
      const page = d?.repository?.issues;
      if (!page) return { unmeasured: "the open issue read returned no issues connection" };
      if (!Array.isArray(page.nodes)) return { unmeasured: "the open issue read returned no nodes list" };
      for (const n of page.nodes) {
        issues.set(n.number, {
          number: n.number,
          body: typeof n?.body === "string" ? n.body : "",
          comments: typeof n?.comments?.totalCount === "number" ? n.comments.totalCount : null,
        });
        // A count that could not be read holds its files, as board-ready does.
        const count = n?.assignees?.totalCount;
        if (typeof count !== "number" || count > 0) claimed.push(n.number);
      }
      const step = nextCursor(page.pageInfo);
      if (step.kind === "unreadable") return { unmeasured: `the open issue read: ${step.why}` };
      if (step.kind === "done") break;
      cursor = step.cursor;
    }
    const wanted = [...new Set([...claimed, ...who.readyIncumbents, ...who.candidates])];
    const unread = [...who.readyIncumbents, ...who.candidates].filter(n => !issues.has(n));
    if (unread.length > 0) {
      return {
        unmeasured: `${unread.map(n => `#${n}`).join(", ")} not among ${repo.owner}/${repo.name}'s open issues (closed, or another repository's), so its files could not be read`,
      };
    }
    const toRead = wanted.flatMap(n => {
      const i = issues.get(n);
      return i === undefined ? [] : [i];
    });
    await attachFileComments([toRead], read.comments);
    for (const line of markerLines(toRead)) notes.push(line.trim());
    const filesOf = (n: number): string[] => {
      const i = issues.get(n);
      return i === undefined ? [] : issueFilesReading(i.body, i.fileComments).files;
    };
    const hold = (n: number, as: string) => {
      for (const f of filesOf(n)) if (!held.has(f)) held.set(f, `#${n} (${as})`);
    };
    for (const n of claimed) hold(n, "in progress");
    for (const n of who.readyIncumbents) hold(n, "in Ready");
    return {
      claims: { filesOf: new Map(who.candidates.map(n => [n, filesOf(n)])), held },
      notes,
    };
  } catch (e) {
    return { unmeasured: (e as Error).message };
  }
}

const USAGE = `rungate board-mirror --project <node-id> [--spec <spec.md>] [--field <name>] [--write] [--ready] [--json]
       rungate board-mirror --queue-label --repo <owner/name> [--write]

  --queue-label  instead of the board, add board.queueLabel to every open
             issue in an opted-in family's phase milestone that lacks it:
             every spec with board: { scope: active, prefix }, plus
             board.milestonePrefix (#2062, SC-2777).
             Needs --repo, and refuses --project: it is an issue write made
             with the repository's own token, never the board token.

  --project  the ProjectV2 node id, e.g. PVT_kwHO…
  --spec     narrow the column to ONE spec's criteria. Omit it — which is the
             normal case — and every spec under specs/ is read. An issue does
             not know which spec you had in mind, so narrowing blanks the cell
             of every issue serving any other spec (SC-2610).
  --field    the TEXT field to mirror into. Default "Criteria". It must
             already exist on the project — this does not create one, because
             a typo would silently add a column nobody looks at.
  --write    write the field. Without it nothing is mutated.
  --repo     owner/name — required with --ready, which derives Ready's depth
             from how much that repository delivered. A board can span
             repositories and carries no single answer, so there is no
             default: without it the depth is UNMEASURED and nothing moves.
  --ready    also move Status between Backlog and Ready from the OPEN
             blocked-by count. Implies nothing unless --write is given too.
  --json     the whole reading.`;

/** Status names this command is allowed to write, and what it may overwrite. */
/**
 * Whether a board card may be promoted to, or hold files in, Ready by this
 * run: only under `--ready` with a `--repo`, and only when the card's own
 * repository (GitHub's canonical casing) equals `--repo` as typed in any case
 * (#3283). Exported so a test can feed it a foreign card instead of reading
 * the source as text.
 */
export function isOurs(
  item: { repository?: string | null },
  repo: { owner: string; name: string } | null,
  ready: boolean,
): boolean {
  return repo === null || !ready || item.repository?.toLowerCase() === `${repo.owner}/${repo.name}`.toLowerCase();
}

export const READY = "Ready";
export const BACKLOG = "Backlog";
export const MAY_OVERWRITE: readonly string[] = ["", BACKLOG, READY];

/**
 * Whether one planned status change may be written: the card's status is one
 * this command may overwrite, nobody has claimed it, and a promotion to Ready
 * is of a card from `--repo` (#3283). Exported so a test drives the filter
 * itself, not the source text.
 */
export function mayWriteChange(
  c: { item: { status: string; assignees: number; repository?: string | null }; to: string },
  repo: { owner: string; name: string } | null,
  ready: boolean,
): boolean {
  return MAY_OVERWRITE.includes(c.item.status) && c.item.assignees === 0 && (c.to !== READY || isOurs(c.item, repo, ready));
}


interface Item {
  itemId: string;
  number: number;
  title: string;
  body: string;
  state: string;
  status: string;
  assignees: number;
  blockedByOpen: number;
  blockedByTotal: number;
  /**
   * Whether `issueDependenciesSummary` came back at all. GitHub omits it when
   * the token cannot read it, and `blockedByOpen` above defaults that to 0
   * for the promotion path; the incumbent decider must see UNMEASURED
   * instead (review of #2027).
   */
  blockersRead: boolean;
  criteriaCell: string;
  /**
   * `owner/name` of the repository the card's issue lives in, `null` when the
   * read did not return it. File claims are per repository (#3283): a card
   * from another repository, or one whose repository is unknown, is never
   * looked up by its bare number in `--repo`'s issues.
   */
  repository: string | null;
  /** The milestone TITLE, or `null` — the contract `Rankable` states (#1965). */
  milestone: string | null;
  /** Ordering's second source when no milestone places the issue (#1853). */
  labels: readonly string[];
}

const ITEMS_QUERY = `query($project: ID!, $field: String!, $after: String) {
  node(id: $project) {
    ... on ProjectV2 {
      field(name: $field) { ... on ProjectV2Field { id name dataType } }
      items(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          fieldValueByName(name: $field) { ... on ProjectV2ItemFieldTextValue { text } }
          status: fieldValueByName(name: "Status") {
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
          content {
            ... on Issue {
              number title body state
              repository { nameWithOwner }
              milestone { title }
              labels(first: 20) { pageInfo { hasNextPage } nodes { name } }
              assignees { totalCount }
              issueDependenciesSummary { blockedBy totalBlockedBy }
            }
          }
        }
      }
    }
  }
}`;

/**
 * What the board holds after a write, by item id (#4185): the field's text and
 * the Status name, read through `ITEMS_QUERY` — the query the run planned from.
 * Throws when a page cannot be read, so the caller says UNMEASURED rather than
 * counting a write nobody saw.
 */
export async function readBackCells(
  client: GitHubClient,
  project: string,
  field: string,
): Promise<Map<string, { cell: string; status: string }>> {
  const out = new Map<string, { cell: string; status: string }>();
  let after: string | null = null;
  for (;;) {
    const page: any = await client.graphql(ITEMS_QUERY, { project, field, after });
    const node = page?.node;
    if (!node?.items?.nodes || !node.items.pageInfo) {
      throw new Error(`the read-back of ${project} returned no items`);
    }
    for (const n of node.items.nodes) {
      out.set(n.id, { cell: n.fieldValueByName?.text ?? "", status: n.status?.name ?? "" });
    }
    const next = nextCursor(node.items.pageInfo);
    if (next.kind === "done") break;
    if (next.kind === "unreadable") {
      throw new Error(`the read-back of ${project} could not be paged: ${next.why}`);
    }
    after = next.cursor;
  }
  return out;
}

export async function main(argv: string[], injectedClient?: GitHubClient): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        project: { type: "string" },
        spec: { type: "string" },
        field: { type: "string", default: "Criteria" },
        write: { type: "boolean", default: false },
        ready: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        "project-root": { type: "string" },
        repo: { type: "string" },
        "queue-label": { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
  } catch (e) {
    console.error(`board-mirror: ${(e as Error).message}\n\n${USAGE}`);
    return REFUSAL_EXIT;
  }
  const { values } = parsed;
  // **`split("/")[1]` is `undefined` for `--repo rungate`, and the `!`
  // only silences the type checker.** That `undefined` reaches
  // `measureClosedIssues` and surfaces as an opaque GraphQL error far
  // from the typo that caused it. Validated here, where the message can
  // name the flag. ai-review on #1795.
  if (values.repo !== undefined && parseRepo(values.repo) === null) {
    console.error(`board-mirror: --repo must be owner/name, got "${values.repo}"\n\n${USAGE}`);
    return REFUSAL_EXIT;
  }
  // #2062: the label mode is its own run. It holds the repository's token and
  // the board mode holds the board token (ADR-013), so one invocation doing
  // both would need the widened credential that decision forbids.
  if (values["queue-label"]) {
    if (values.project !== undefined || values.ready) {
      console.error(`board-mirror: --queue-label is its own run — it refuses --project and --ready\n\n${USAGE}`);
      return REFUSAL_EXIT;
    }
    if (values.repo === undefined) {
      console.error(`board-mirror: --queue-label needs --repo owner/name\n\n${USAGE}`);
      return REFUSAL_EXIT;
    }
    const labelRoot = values["project-root"] ?? process.cwd();
    const read = queueFamilies(labelRoot);
    return queueLabelRun({
      repo: values.repo,
      families: read.families,
      familiesUnmeasured: read.unmeasured,
      queueLabel: readQueueLabel(labelRoot),
      write: values.write,
    });
  }
  if (!values.project) {
    console.error(`board-mirror: --project is required\n\n${USAGE}`);
    return REFUSAL_EXIT;
  }
  const root = values["project-root"] ?? process.cwd();

  // The id set the column is drawn from. Default: every spec in the tree —
  // see SC-2610 and `specCriteriaIn`. `--spec` narrows it, which is useful
  // for inspecting one spec and wrong for writing the board.
  let ids: string[];
  let sourceDescription: string;
  if (values.spec) {
    const specPath = isAbsolute(values.spec) ? values.spec : join(root, values.spec);
    if (!existsSync(specPath)) {
      console.error(`board-mirror: no such spec: ${specPath}`);
      return REFUSAL_EXIT;
    }
    // Through the SAME reader as the sweep below, or the two paths of
    // this one script disagree about a spec that states an id twice.
    ids = criterionIdsIn(readFileSync(specPath, "utf-8"));
    if (ids.length === 0) {
      console.error(`board-mirror: ${specPath} declares no criteria — nothing could be mirrored`);
      return REFUSAL_EXIT;
    }
    sourceDescription = `${values.spec} only — every other spec's criteria will render as an empty cell`;
  } else {
    const sweep = specCriteriaIn(root);
    if (sweep.reading === "UNMEASURED") {
      console.error(`board-mirror: UNMEASURED — the criteria could not be read:`);
      for (const r of sweep.unmeasuredReasons) console.error(`  - ${r}`);
      return REFUSAL_EXIT;
    }
    // Reported, not refused: an id two specs both state still produces one
    // correct cell. What it breaks is the reader's ability to tell which
    // spec the cell meant, and that is worth saying out loud once.
    for (const c of sweep.collisions) {
      console.error(`board-mirror: note — ${c.id} is stated by ${c.specs.join(" and ")}`);
    }
    ids = [...sweep.ids];
    sourceDescription = `${sweep.specs.filter(s => s.ids.length > 0).length} specs under specs/`;
  }

  // #5398: a client that cannot be made (no credential) and an items read that throws (an
  // id no token can read answers with `errors`, which Octokit throws) are UNMEASURED by
  // name, never a stack trace. Both sit in a `try` (the client, then each page), as board-snapshot guards
  // its client with its first read. Nothing is written: every write comes after this read.
  const unreadable = (e: unknown): number => {
    console.error(
      `board-mirror: UNMEASURED — could not read project ${values.project}: ${readFailure(e)}. ` +
        `That is not a board with no items. Nothing was written.`,
    );
    return REFUSAL_EXIT;
  };

  // ── Read every item, and the field we are about to write ─────────────────
  const items: Item[] = [];
  let fieldId: string | undefined;
  let after: string | null = null;
  let client: GitHubClient;
  try {
    client = injectedClient ?? createGitHubClient();
  } catch (e) {
    return unreadable(e);
  }
  for (;;) {
    let page: any;
    try {
      page = await client.graphql(ITEMS_QUERY, {
        project: values.project,
        field: values.field,
        after,
      });
    } catch (e) {
      return unreadable(e);
    }
    const node = page?.node;
    if (!node) {
      console.error(`board-mirror: ${values.project} is not a project this token can read`);
      return REFUSAL_EXIT;
    }
    if (!node.field) {
      console.error(
        `board-mirror: the project has no field named "${values.field}". ` +
          `Create it first — this command does not, because a typo would add a ` +
          `column nobody looks at rather than failing.`,
      );
      return REFUSAL_EXIT;
    }
    if (node.field.dataType !== "TEXT") {
      console.error(
        `board-mirror: field "${values.field}" is ${node.field.dataType}, not TEXT. ` +
          `Refusing: writing a single-select regenerates every option id and ` +
          `clears every value on the board.`,
      );
      return REFUSAL_EXIT;
    }
    fieldId = node.field.id;
    for (const n of node.items.nodes) {
      if (!n.content?.number) continue; // a draft item has no issue
      // **A truncated label list is UNMEASURED, not a short one** (#1853).
      // Ordering reads a label when no milestone places the issue, so a
      // ranked label sitting on page two makes this writer promote the
      // issue as if nothing placed it — and that is indistinguishable from
      // an issue nothing places. `scripts/board-ready.ts` refuses the same
      // state; this file silently did not, which is the one-site-fixed
      // shape ai-review round 1 of #1855 named.
      if (n.content.labels?.pageInfo?.hasNextPage) {
        console.error(
          `board-mirror: #${n.content.number} carries more than 20 labels, so the label that ` +
            `ranks it may be unread and its position in Ready would be wrong. UNMEASURED, ` +
            `nothing written.`,
        );
        return REFUSAL_EXIT;
      }
      items.push({
        itemId: n.id,
        number: n.content.number,
        title: n.content.title ?? "",
        body: n.content.body ?? "",
        state: n.content.state ?? "",
        status: n.status?.name ?? "",
        assignees: n.content.assignees?.totalCount ?? 0,
        blockedByOpen: n.content.issueDependenciesSummary?.blockedBy ?? 0,
        blockedByTotal: n.content.issueDependenciesSummary?.totalBlockedBy ?? 0,
        blockersRead: n.content.issueDependenciesSummary != null,
        criteriaCell: n.fieldValueByName?.text ?? "",
        repository: typeof n.content.repository?.nameWithOwner === "string" ? n.content.repository.nameWithOwner : null,
        // `null` and never `""` — ONE absent value, matching `Rankable` and
        // the five other producers in the tree (#1965 round 4). `""` reads
        // identically today only because `phaseOf` and `phaseInFamily`
        // normalise it, so a `=== null` added to the ordering later would
        // misbehave here and nowhere else.
        milestone: n.content.milestone?.title ?? null,
        // Ordering's second source (#1853). This writer promotes too, so a
        // mirror run that ranked everything milestone-less as UNPLACED
        // would order by age exactly where the fan-out no longer does.
        labels: (n.content.labels?.nodes ?? [])
          .map((l: any) => l?.name)
          .filter((x: any) => typeof x === "string"),
      });
    }
    const next = nextCursor(node.items.pageInfo);
    if (next.kind === "done") break;
    if (next.kind === "unreadable") {
      console.error(
        `board-mirror: UNMEASURED — the items of ${values.project} could not be paged: ${next.why}. ` +
          `Nothing written.`,
      );
      return REFUSAL_EXIT;
    }
    after = next.cursor;
  }

  const rows = mirrorRows(items, ids);
  const byNumber = new Map(rows.map(r => [r.number, r]));

  const fieldChanges = items
    .filter(i => (byNumber.get(i.number)?.text ?? "") !== i.criteriaCell)
    .map(i => ({ item: i, to: byNumber.get(i.number)!.text }));

  // The ENGINE milestone family, from this project's own config (#1943),
  // and whether the absence of one was MEASURED — round 3 of #1965's review.
  //
  // This is the call site that matters most and the one I left behind when I
  // fixed the other two: `board-mirror --ready --write` is the only thing
  // that writes the Ready lane. A `null` prefix orders by phase alone, so a
  // root with no config promotes `Convergence Phase 3` ahead of `Pipeline
  // Phase 6` — the exact pre-#1943 ordering, written to the board, in
  // silence. `enginePrefixReading` tells that apart from a tree that
  // genuinely declares one family.
  const engine = enginePrefixReading(root);
  if (engine.unmeasured !== null) console.error(`  ${engine.unmeasured}`);
  const enginePrefix = engine.prefix;
  // A board can span repositories, so there is no repository to default
  // to and no honest depth without one. UNMEASURED, and nothing is
  // promoted on a null cap.
  // Re-parsed rather than carried, so there is one spelling of what a
  // repository argument is. `main` has already refused anything this
  // returns null for.
  const repo = values.repo === undefined ? null : parseRepo(values.repo);

  // **The focus is read over every OPEN issue in the REPOSITORY (#2037)**,
  // claimed and blocked ones included (SC-2741) — the population
  // `scripts/board-ready.ts` reads. It used to be the open cards on this
  // board, so an earlier-phase issue that never reached the board (a failed
  // intake run) moved this writer's focus and not the workflow's: two Ready
  // writers, two answers.
  //
  // Read only under `--ready` with a repository, the one case that writes
  // Ready. With no reading there is no focus — not a focus of "nothing",
  // which `activeMilestone` reports as `title: null`. Since #2430 the focus
  // is reported and orders nothing here; scope does not read it.
  const openInRepo =
    values.ready && repo
      ? await readOpenIssueMilestones((q, v) => client.graphql(q, v), repo.owner, repo.name)
      : null;
  const active: ActiveMilestone =
    openInRepo !== null
      ? activeMilestone(openInRepo, enginePrefix)
      : {
          title: null,
          why: !values.ready
            ? "not computed — --ready was not passed"
            : repo === null
              ? "UNMEASURED — pass --repo owner/name; the focus is read from the repository's open issues"
              : `UNMEASURED — the open issues of ${values.repo} could not be read, so no focus was computed`,
        };
  const expediteLabel = readExpediteLabel(root);

  const { writable, occupied } = readyPopulation(items);
  // #3759: `board.holdLabels` keep a card out of Ready on this promotion path
  // too, not only in `scripts/board-ready.ts`. A held card is not moved at all
  // (it stays in its column), and a card already in Ready is never touched here.
  const holdLabels = values.ready ? readHoldLabels(root) : [];
  const readyChanges = writable
    // A card whose blocker count was not read is UNMEASURED, not unblocked:
    // its 0 is a default, so it is neither promoted nor demoted here.
    .filter(i => i.blockersRead !== false)
    .map(i => ({ item: i, to: isReady(i) ? READY : BACKLOG }))
    .filter(c => c.to !== c.item.status)
    // #4165: no DA-owned (#296) cut here. One decider reads a card's claimed files, body
    // and trusted marked comment alike: `selectReady`, handed `readReadyFileClaims`' reading.
    .filter(c => c.to !== READY || withoutHeldLabels([c.item], holdLabels).held.length === 0);
  // #2007: an incumbent outside the focus, which `isReady` alone keeps. A card
  // already changing (blocked, so leaving for Backlog) is not added twice.
  const changing = new Set(readyChanges.map(c => c.item.number));
  // On every `--ready` run, read focus or not (#2430). #2037 ran this only on
  // a focus that was read, because an unread one put every incumbent out of
  // scope. Scope is now "carries a phase milestone, or is expedited", read
  // off the card itself, so a missing `--repo` or a failed repository read
  // must not keep an unplaced card in Ready.
  if (values.ready) {
    for (const d of scopeDemotions(writable, active, expediteLabel, holdLabels)) {
      if (!changing.has(d.item.number)) readyChanges.push(d);
    }
  }

  // An assignee is a person saying "mine". Where their card sits is then
  // theirs to decide, and demoting a claimed issue to Backlog makes it look
  // abandoned on a board somebody is reading at a glance. So the guard is
  // two-part: the status must be one this command may overwrite, AND nobody
  // may have claimed the issue.
  // A Ready promotion needs its files read from --repo's issues, so a card
  // from another repository (or one whose repository was not read) is never
  // promoted by number (#3283, ai-review rounds 4-5).
  const ours = (i: Item) => isOurs(i, repo, values.ready === true);
  const mayWrite = (c: { item: Item; to: string }) => mayWriteChange(c, repo, values.ready === true);
  const eligible = readyChanges.filter(mayWrite);
  const readySkipped = readyChanges.filter(c => !mayWrite(c));

  // **Gated on `--ready`, not merely on `--repo`.** This pages every
  // closed issue in the repository, and a plain Criteria sync that
  // happens to pass `--repo` has no use for a depth. ai-review round 2
  // of #1795.
  const closedReadings =
    values.ready && repo
      ? await measureClosedIssues((q, v) => client.graphql(q, v), repo.owner, repo.name)
      : null;
  // #3912: the same depth `board-ready` writes: throughput, raised to `board.readyFloor`.
  const cap = readyDepth(
    closedReadings === null ? null : readyCap(closedReadings.throughput),
    values.ready ? readReadyFloor(root) : null,
  );
  // SC-2786 (#3283): the file claims, read before anything is written. A
  // failed read refuses the run — `null` would fill without the check.
  // Skipped when nothing is up for promotion: `selectReady` has nothing to seat,
  // and a transient read failure should not refuse a run that only demotes.
  let fileClaims: ReadyFileClaims | null = null;
  if (values.ready && repo && eligible.some(c => c.to === READY)) {
    const slug = `${repo.owner}/${repo.name}`;
    const leaving = new Set(eligible.filter(c => c.to !== READY && ours(c.item)).map(c => c.item.number));
    const reading = await readReadyFileClaims(
      {
        graphql: (q, v) => client.graphql(q, v),
        comments: async n => (await listIssueCommentRows(client, slug, n)) as IssueComment[],
      },
      repo,
      {
        candidates: eligible.filter(c => c.to === READY).map(c => c.item.number),
        readyIncumbents: items
          .filter(i => i.status === READY && i.state === "OPEN" && ours(i) && !leaving.has(i.number))
          .map(i => i.number),
      },
    );
    if ("unmeasured" in reading) {
      console.error(
        `board-mirror: UNMEASURED — ${reading.unmeasured}, so which files are taken could not be told ` +
          `and an issue could be seated onto one under change. Nothing written.`,
      );
      return REFUSAL_EXIT;
    }
    for (const note of reading.notes) console.error(`board-mirror: note — ${note}`);
    fileClaims = reading.claims;
  }
  const specSweepNow = specCriteriaIn(root);
  const untickedNow: ReadonlySet<string> | null =
    specSweepNow.reading === "MEASURED"
      ? new Set(specSweepNow.specs.flatMap(s => s.unticked).filter(id => specSweepNow.ids.includes(id)))
      : null;
  const { readyWritable, heldByCap, outOfScope, selection, occ, workNext } = splitReadyChanges(
    eligible,
    cap,
    occupied,
    enginePrefix,
    expediteLabel,
    active,
    fileClaims,
    untickedNow,
  );

  if (values.json) {
    console.log(
      JSON.stringify(
        {
          field: values.field,
          criteriaInSpec: ids.length,
          items: items.length,
          rows: rows.map(r => ({ number: r.number, criteria: r.criteria })),
          fieldChanges: fieldChanges.map(c => ({ number: c.item.number, from: c.item.criteriaCell, to: c.to })),
          readyWritable: readyWritable.map(c => ({ number: c.item.number, from: c.item.status, to: c.to })),
          readySkipped: readySkipped.map(c => ({ number: c.item.number, status: c.item.status })),
          // The depth and what it held back, so a consumer reading this
          // JSON can tell "nothing was eligible" from "the lane is full"
          // from "the depth could not be read". Three different facts
          // that all used to come out as an empty `readyWritable`.
          readyCap: cap,
          readyOccupied: occupied,
          readyHeldByCap: heldByCap.map(c => c.item.number),
          // Passed over for a file collision (SC-2786): in none of the three lists above.
          readyPassedOver: selection.skipped.map(s => ({ number: s.number, file: s.file, holder: s.holder })),
          // Both gated on `--ready`, like `workNext` below: without it no Ready
          // decision was attempted (ai-review round 2 of #2006).
          readyFocus: values.ready ? active.title : null,
          readyOutOfScope: values.ready ? outOfScope.map(c => c.item.number) : null,
          // ai-review round 4. The text branch below printed the work-next
          // reading and this one did not, so a consumer parsing the JSON
          // could not see that an ordering it is being handed was promoted
          // — or REFUSED. The two branches render the same run; a field
          // that exists in one of them is a field that silently does not
          // exist for whoever reads the other.
          //
          // `honoured` is a Set and would serialise as `{}`, which is the
          // Silent Default Substitution shape: present, empty, and
          // indistinguishable from "nothing was promoted". Emitted as a
          // sorted array.
          //
          // **Gated on `--ready`, exactly as the text branch is.** Round 5
          // caught the first cut of this emitting unconditionally: with
          // `--ready` absent, `cap` is forced `null` above, so a plain
          // `--field Criteria --write --json` sync reported
          // `status: "UNMEASURED"` and a `why` saying nothing was promoted
          // — a claim about a promotion the run never attempted. That is
          // round 2's finding, recommitted on the other surface by the fix
          // for round 4.
          //
          // `null` is the honest value for "Ready was not requested", and
          // it is distinguishable from the UNMEASURED object, which means
          // "it was requested and the depth could not be read".
          workNext: values.ready
            ? {
                status: workNext.status,
                carrying: workNext.carrying,
                honoured: [...workNext.honoured].sort((a, b) => a - b),
                cap: workNext.cap,
                why: workNext.why,
              }
            : null,
          wrote: values.write,
        },
        null,
        2,
      ),
    );
  } else {
    const named = rows.filter(r => r.criteria.length > 0);
    console.log(`\nboard-mirror — ${values.field} on ${items.length} item(s)\n`);
    console.log(`  ${ids.length} criteria, read from ${sourceDescription}`);
    console.log(`  ${named.length} of ${items.length} items name at least one`);
    console.log(`  ${new Set(named.flatMap(r => r.criteria)).size} distinct criteria reached\n`);
    for (const c of fieldChanges) {
      console.log(`  #${c.item.number}  "${c.item.criteriaCell}" -> "${c.to}"`);
    }
    if (fieldChanges.length === 0) console.log(`  every cell already agrees with its issue body`);
    if (values.ready) {
      console.log(
        `\n  Ready lane — unblocked and unclaimed; placed phases first, then unplaced work (SC-2741, ADR-035)`,
      );
      console.log(`    Focus: ${active.why}`);
      // Held cards the writer never promotes are not named as pullable (#3759); a card
      // already in Ready stays named, since it stays there.
      const namable = writable.filter(
        i =>
          i.status === READY ||
          (withoutHeldLabels([i], holdLabels).held.length === 0 &&
            daOwnedFilesNamed(i.body).length === 0 &&
            // #4193: a DA-owned file named only in a trusted marked comment is held out too.
            daOwnedAmong(fileClaims?.filesOf.get(i.number) ?? []).length === 0),
      );
      for (const line of mirrorNamingLines(namable, active, enginePrefix, workNext.honoured, expediteLabel)) console.log(`  ${line}`);
      console.log(`    depth: ${cap ?? "UNMEASURED"}. ${selection.why}`);
      // Under `--ready` only (#1962, round 2): this run did attempt a Ready
      // promotion, so a refusal here is a true statement about it.
      if (workNext.status !== "NONE") console.log(`    ${workNext.why}`);
      if (cap === null && !values.repo) {
        console.log(
          `    pass --repo owner/name to derive the depth; a board can span repositories ` +
            `so there is nothing to default to, and nothing is promoted without it`,
        );
      }
      for (const c of heldByCap) {
        // `heldReason(cap)`, never a literal. The literal was the exact
        // defect ai-review found in `scripts/board-ready.ts` on #1794 —
        // an unmeasured depth reported as a full lane — and I wrote it
        // fresh here one pull request later, with the fix exported and
        // in the tree. `test/board-ready-rule.test.ts` now refuses the
        // string anywhere but its own binding.
        console.log(`    #${c.item.number} (${placementCell(c.item.milestone)}) eligible but held: ${heldReason(occ)}`);
      }
      for (const s of selection.skipped) {
        console.log(
          `    #${s.number} eligible but passed over: it names ${s.file}, which ${s.holder} holds. ` +
            "It keeps its place and is first in line once that file is free.",
        );
      }
      for (const c of readyWritable) {
        console.log(`    #${c.item.number}  ${c.item.status || "(none)"} -> ${c.to}  (${placementCell(c.item.milestone)}; ${c.item.blockedByOpen} open of ${c.item.blockedByTotal} blockers, ${c.item.assignees} assignee(s))`);
      }
      for (const c of readySkipped) {
        const why =
          c.item.assignees > 0 ? `someone has claimed it` : `not this command's to move`;
        console.log(`    #${c.item.number}  left at ${c.item.status || "(none)"} — ${why}`);
      }
      if (readyWritable.length === 0) console.log(`    nothing to move`);
    }
    if (!values.write) console.log(`\n  (reporting only — pass --write to apply)`);
  }

  if (!values.write) return 0;

  for (const c of fieldChanges) {
    await client.graphql(
      `mutation($p:ID!,$i:ID!,$f:ID!,$v:String!){updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{text:$v}}){projectV2Item{id}}}`,
      { p: values.project, i: c.item.itemId, f: fieldId, v: c.to },
    );
  }
  if (values.ready) {
    const statusField: any = await client.graphql(
      `query($p:ID!){node(id:$p){... on ProjectV2{field(name:"Status"){... on ProjectV2SingleSelectField{id options{id name}}}}}}`,
      { p: values.project },
    );
    const sf = statusField?.node?.field;
    if (!sf) {
      console.error(`board-mirror: the project has no Status field — --ready cannot be applied`);
      return REFUSAL_EXIT;
    }
    const optionFor = new Map<string, string>(sf.options.map((o: any) => [o.name, o.id]));
    for (const c of readyWritable) {
      const option = optionFor.get(c.to);
      if (!option) {
        console.error(`board-mirror: Status has no option named "${c.to}" — refusing`);
        return REFUSAL_EXIT;
      }
      await client.graphql(
        `mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$o}}){projectV2Item{id}}}`,
        { p: values.project, i: c.item.itemId, f: sf.id, o: option },
      );
    }
  }
  // **A mutation's response is not the board.** On PR #4119 this printed
  // `wrote 2 Criteria cell(s)` while a read of the board still held both old
  // values (#4185). Read every written cell back through the query the run
  // planned from, and count only those that hold the planned value.
  const plannedCells = fieldChanges.map(c => ({ number: c.item.number, id: c.item.itemId, to: c.to }));
  const plannedStatus = values.ready
    ? readyWritable.map(c => ({ number: c.item.number, id: c.item.itemId, to: c.to as string }))
    : [];
  if (plannedCells.length === 0 && plannedStatus.length === 0) {
    // Nothing was written, so there is nothing to read back: a transient board-read
    // failure must not turn a no-op run red.
    (values.json ? console.error : console.log)(`\n  wrote 0 of 0 ${values.field} cell(s)`);
    return 0;
  }
  let board: Map<string, { cell: string; status: string }>;
  try {
    board = await readBackCells(client, values.project, values.field);
  } catch (e) {
    const named = [
      ...plannedCells.map(c => `#${c.number} ${values.field}`),
      ...plannedStatus.map(c => `#${c.number} Status`),
    ];
    console.error(
      `board-mirror: UNMEASURED — the board could not be read back after writing (${(e as Error).message}), ` +
        `so whether these cells took is unknown: ${named.join(", ") || "(none planned)"}.`,
    );
    return REFUSAL_EXIT;
  }
  let refused = false;
  const tally = (label: string, planned: { number: number; id: string; to: string }[], pick: "cell" | "status") => {
    let took = 0;
    for (const c of planned) {
      const read = board.get(c.id)?.[pick];
      if (read === c.to) {
        took++;
        continue;
      }
      refused = true;
      console.error(
        `board-mirror: #${c.number} ${label}: planned "${c.to}", read "${read ?? "(item not on the board)"}" ` +
          `(read straight after the write, with no retry)`,
      );
    }
    return took;
  };
  const tookCells = tally(values.field, plannedCells, "cell");
  const tookStatus = tally("Status", plannedStatus, "status");
  // With --json, stdout holds the JSON document alone: the count goes to stderr.
  (values.json ? console.error : console.log)(
    `\n  wrote ${tookCells} of ${plannedCells.length} ${values.field} cell(s)` +
      (values.ready ? ` and ${tookStatus} of ${plannedStatus.length} Status value(s)` : ``),
  );
  return refused ? REFUSAL_EXIT : 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
