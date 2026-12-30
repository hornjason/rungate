#!/usr/bin/env bun
/**
 * Produce the board snapshot `rungate board-conformance` reads (item **B1**).
 *
 * `board-conformance` takes readings; it does not fetch. This is the half
 * that fetches. The split exists for one reason: that command's refusal is
 * proved by a mutation battery that copies its source into a temp directory,
 * so the source must have no relative imports — and the live sources
 * (`lib/spec-placement`, `lib/github`) are imports. Keeping the producer in
 * a sibling file lets the reader stay self-contained and still have a real
 * source.
 *
 * ## Why the phase population is not the issue population
 *
 * The obvious reading for B1 is *every engine issue sits in a milestone*.
 * It cannot fail. The set of "engine issues" is not written down anywhere;
 * the only way to enumerate it is to ask which issues sit in a Pipeline
 * Phase milestone, and a population defined by having a milestone is 100%
 * in a milestone by construction. Measured 2026-11-01: zero issues carry
 * the `engine` label, and the six in Pipeline Phase milestones would have
 * read 6 of 6.
 *
 * The population that can fail is the spec's own criteria. The engine spec
 * places all of them across phases in its Phase placement table, and a
 * phase whose milestone does not exist is a criterion with no home on the
 * board. On 2026-11-01 that read 15 of 26: Pipeline Phase 0-5 existed and
 * phases 6-9 did not.
 *
 * ## It never writes to the tracker
 *
 * `plan-spec --write` is what creates a missing milestone. This reports.
 * A producer that repaired the thing it measures would make the reading
 * true by taking it.
 */
import { spawnSync } from "child_process";
import { existsSync, readFileSync, readdirSync } from "fs";
import { isAbsolute, join, relative } from "path";
import { parseArgs } from "util";
import { describeSpecSource, resolveSpecSource, type GitRunner } from "../lib/spec-source";
import { openAfterPr, phaseOf } from "../lib/board-mirror";
import { withoutAmbientGitOverrides } from "../lib/git-isolation";
import { createGitHubClient, listMilestones } from "../lib/github";
import { readBoardConfig, readBoardInputs, readQueueLabel } from "../lib/config-readers";
import { resolveConfig } from "../lib/config-loader";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { resolveRepoSlug } from "../lib/branch-cleanup";
import {
  ghForBoard,
  ghWithoutGhToken,
  inMilestoneFamily,
  readIssueStates,
  readLiveIssues,
  readMilestonePrefix,
  readProjectFieldIdentity,
  readProjectFieldValues,
  type LiveIssue,
  type ProjectFieldReading,
} from "../lib/live-issues";
import {
  criterionCoverage,
  familyOf,
  milestonePlan,
  outsidePhases,
  placementCoverage,
  placementsById,
  placementReading,
  type CriterionCoverage,
  type SpecPlacement,
} from "../lib/spec-placement";
// SC-2615, SC-2616, SC-2617 — the three repository-wide populations.
import { NOT_A_SPEC, answerableIds, criterionAnswer, criterionIdsIn, specCriteriaIn, specPathSweep } from "../lib/board-mirror";
import { declaredDependencies, dependencyPlan, readDeclaredPlans, unreadPlansThatMatter, type DeclaredPlan } from "../lib/spec-deps";
import { declaredFiles } from "../lib/issue-file-overlap";
import { ISSUE_SECTIONS, headingFor, headingOccurrencesOf } from "../lib/issue-shape";
import type { ConsumerIntake, DeclaredWork, FamilyIssue, PlacedFiles, PlannedEdge, RepoIssueCriteria, SpecDeferral, SpecPlacementRow } from "./board-conformance";
import { CONSUMER_LABEL, trustedBodies, verdictIn, type IssueComment } from "../lib/consumer-triage";
import { parseCriteria } from "../lib/spec-evidence";
import { adrPlacement, hasDecompositionTable, parseDecompositionPlan } from "../lib/issue-decomposition";

/**
 * THE one non-zero exit, declared once so `test/board-snapshot.test.ts` can
 * build a mutant with it set to `0` and prove each refusal is what the case
 * observed (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
export const REFUSAL_EXIT = 1;

/**
 * The GitHub calls, injected so a test can hand this a board without a
 * network and — more to the point — count whether it called anything at all
 * on the paths that are supposed to refuse before reaching the API.
 */
export interface BoardSnapshotGitHub {
  createClient: typeof createGitHubClient;
  listMilestones: typeof listMilestones;
  /** Every OPEN issue in the repository, with its milestone, edges and labels. */
  readIssues: (repo: string) => Promise<LiveIssue[]>;
  /**
   * The state of SPECIFIC issue numbers — #1704.
   *
   * Targeted rather than a second full read. Reading every closed issue to
   * answer the same question costs nine pages against this repository where
   * this costs one call, on a command CI runs and an unattended loop polls.
   *
   * A number naming no issue is ABSENT from the map rather than defaulted,
   * because telling a finished blocker from a typo is the entire point.
   */
  readStates: (repo: string, numbers: readonly number[]) => Promise<Map<number, string>>;
  /** A ProjectV2 field id resolved to its name and owning project — B4. */
  readFieldIdentity: (fieldId: string) => Promise<{ name: string; projectId: string }>;
  /** One project field's value for specific issue numbers — B4. */
  readFieldValues: (
    repo: string,
    numbers: readonly number[],
    projectId: string,
    fieldName: string,
  ) => Promise<Map<number, ProjectFieldReading>>;
  /**
   * One issue's comments, with who wrote them — SC-2783, for the verdict
   * marker. Optional so a caller that never reads comments says so by
   * omission, and `consumer-intake` is then UNMEASURED rather than empty.
   */
  readComments?: (repo: string, number: number) => Promise<IssueComment[]>;
  /**
   * The accepted ADRs' Decomposition tables (SC-2606). A local read, not a
   * GitHub one; absent, it is `readDeclaredPlans` over `<root>/docs/adr`. On
   * the seam so a test can make the read throw on purpose (#2433): with the
   * filesystem, `plannedByUnmergedAdr` reads the same files later and fails
   * first in its own way.
   */
  readPlans?: typeof readDeclaredPlans;
  /**
   * The open issues pull request `pr` closes in `repo` (#3998), from GitHub's
   * own resolution of `Fixes`/`Closes`. Optional so a caller that never reads
   * a PR says so by omission: no PR is then running, and the population is the
   * open issues unchanged.
   */
  readClosingReferences?: (repo: string, pr: number) => Promise<number[]>;
}

/**
 * #4592: how a failed tracker read is worded on board-snapshot's could-not-read
 * line. Octokit words a 5xx by its response body (an HTML page, `Server Error`,
 * nothing at all) and a request nothing answered as `Unable to connect…`; none
 * of them carries the status, and only this producer holds it. So an error with
 * a numeric `status` leads with it: `HTTP <status>: ` when it carries a
 * response, `no HTTP response: ` when it carries none, the text after on one
 * line and cut at 200 characters (an empty text leaves the status alone). An
 * error with no `status` (gh's words, rungate's own throws) is printed as it
 * is, and so is one whose text already names its status.
 */
export function readFailure(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  const status = (e as { status?: unknown } | null | undefined)?.status;
  if (typeof status !== "number" || !Number.isFinite(status)) return message;
  if (new RegExp(`\\bHTTP ${status}\\b`).test(message)) return message;
  const text = message.replace(/\s+/g, " ").trim().slice(0, 200);
  const hasResponse = (e as { response?: unknown }).response != null;
  const lead = hasResponse ? `HTTP ${status}` : "no HTTP response";
  return text === "" ? lead : `${lead}: ${text}`;
}

export const LIVE_GITHUB: BoardSnapshotGitHub = {
  createClient: createGitHubClient,
  listMilestones,
  readIssues: repo => readLiveIssues(repo, false),
  readStates: (repo, numbers) => readIssueStates(repo, numbers),
  readFieldIdentity: fieldId => readProjectFieldIdentity(fieldId),
  readFieldValues: (repo, numbers, projectId, fieldName) =>
    readProjectFieldValues(repo, numbers, projectId, fieldName),
  readClosingReferences: async (repo, pr) => {
    // #4069: the BOARD credential first, then the job's own token. In a pull_request job
    // `GITHUB_TOKEN` is `contents: read` + `issues: read` and cannot read a pull request,
    // so this read failed there and every reading built on `repoIssues` came back UNMEASURED
    // while the same head's dispatch run (no PR event, no read) was green. The fallback keeps a
    // run with no board token (a fork, a repo with no board) on the read it made before; when
    // both are refused the error names both, so neither cause is lost.
    // A consumer on the default tracker secret has no RUNGATE_BOARD_TOKEN, so it is read through
    // the job-token fallback: the required `test-shard` job that runs this read grants
    // `pull-requests: read` (.github/workflows/ci.yml:83-86, generated by `trackerPermissions`, #4085).
    const args = ["pr", "view", String(pr), "-R", repo, "--json", "closingIssuesReferences"];
    let raw: string;
    try {
      raw = ghForBoard(args);
    } catch (boardErr) {
      try {
        raw = ghWithoutGhToken(args);
      } catch (jobErr) {
        throw new Error(`board credential: ${(boardErr as Error).message}; job token: ${(jobErr as Error).message}`);
      }
    }
    const nodes = (JSON.parse(raw) as {
      closingIssuesReferences?: unknown[];
    }).closingIssuesReferences;
    // An absent field is a failed read, never a PR closing nothing.
    if (!Array.isArray(nodes)) throw new Error("gh pr view returned no closingIssuesReferences");
    // Only this repository's issues. Spelled here, not imported from lib/closing-reference-audit.ts:
    // that module's import closure is not on the board-pipeline list (SC-2839).
    return nodes
      .filter((n): n is { number: number; repository?: { name?: string; owner?: { login?: string } } } =>
        n !== null && typeof n === "object" && typeof (n as { number?: unknown }).number === "number")
      .filter(n => `${n.repository?.owner?.login}/${n.repository?.name}` === repo)
      .map(n => n.number);
  },
  readComments: async (repo, number) =>
    ghWithoutGhToken(["api", "--paginate", `repos/${repo}/issues/${number}/comments?per_page=100`, "--jq", ".[] | [.body, .user.login, .author_association] | @json"])
      .split("\n")
      .filter(l => l.trim() !== "")
      .map(l => {
        const [body, author, association] = JSON.parse(l) as [string | null, string, string];
        return { body: body ?? "", author, association };
      }),
};

/**
 * The consumer-filed open issues, each with its age and verdict — SC-2783.
 *
 * `null` (the key is then omitted, and `consumer-intake` is UNMEASURED) when
 * any part of the population cannot be read: comments were not readable, an
 * issue carries no filing time, or a cut label list hides whether an issue is
 * a consumer's at all. A partial intake would drop exactly the reports the
 * reading exists to name.
 */
export async function readConsumerIntake(
  gh: BoardSnapshotGitHub,
  repo: string,
  open: readonly LiveIssue[],
  takenAt: string,
): Promise<ConsumerIntake | null> {
  if (gh.readComments === undefined) return null;
  if (open.some(i => i.labelsTruncated === true && !i.labels.includes(CONSUMER_LABEL))) return null;
  const consumer = open.filter(i => i.labels.includes(CONSUMER_LABEL));
  if (consumer.some(i => i.createdAt === undefined)) return null;
  const issues: ConsumerIntake["issues"] = [];
  try {
    for (const i of consumer) {
      const verdict = verdictIn(trustedBodies(await gh.readComments(repo, i.number)));
      issues.push({ number: i.number, createdAt: i.createdAt!, milestone: i.milestone, verdict });
    }
  } catch {
    return null; // a comment read that failed is a reading not taken, never "no marker"
  }
  return { takenAt, issues };
}

/**
 * The remedy for a missing spec or prefix, written ONCE here (#5389).
 * `board-conformance` relays this producer's refusal verbatim and imports
 * nothing relative, so a second wording there would be a second decider for
 * one reason. It names both spellings, because a consumer who ran
 * `board-conformance` and read only board-snapshot's usage typed the
 * positional form, which board-conformance does not read, and got the same
 * refusal back; and it names the opt-in, because `create-spec` writes
 * `scope: deferred`, which makes scaffold set neither config key.
 */
const REMEDY_DIRECT_ROUTE = "  bun scripts/board-snapshot.ts <spec.md> --prefix <name>";
const REMEDY_TAIL = [
  "or set them once: put `board: { scope: active, prefix: <name> }` in one spec's frontmatter,",
  "then run `rungate scaffold . --fix`, which writes `board.engineSpec` and `board.milestonePrefix`",
  "into the keys that are unset.",
];
const REMEDY = [
  "Either pass both on the command line:",
  REMEDY_DIRECT_ROUTE,
  "  rungate board-conformance --spec <spec.md> --prefix <name>",
  ...REMEDY_TAIL,
].join("\n");

/**
 * #5422: who is calling, said through the environment so the producer's argv
 * stays what `board-conformance` forwards. Under it the refusal is relayed to
 * a consumer who has no `scripts/board-snapshot.ts`, no `rungate
 * board-snapshot` command, and a caller that refuses a positional, so the
 * text names only the routes that run there. One wording, written here.
 */
const CALLER_ENV = "RUNGATE_BOARD_SNAPSHOT_CALLER";
const underBoardConformance = (): boolean => process.env[CALLER_ENV] === "board-conformance";

const remedyText = (): string =>
  underBoardConformance()
    ? ["Either pass both on the command line:", "  rungate board-conformance --spec <spec.md> --prefix <name>", ...REMEDY_TAIL].join("\n")
    : REMEDY;

const usageText = (): string => (underBoardConformance() ? CLI_COMMANDS["board-conformance"].usage : USAGE);

const USAGE = `bun scripts/board-snapshot.ts <spec.md> --prefix <name> [--repo <owner/name>]

  --prefix   the milestone name prefix, e.g. "Pipeline" for
             "Pipeline Phase 4 — every spec is planned". Required, for the
             reason plan-spec states: deriving it from the filename calls
             the live milestones something they are not.
  --repo     owner/name. Defaults to $GITHUB_REPOSITORY.
  --pr       the pull request being judged (#3998); an open issue it closes is
             read as closed. Defaults to the number in the Actions event of a
             pull_request run.

The snapshot goes to stdout. It writes no file on purpose: a snapshot
somebody can commit is a snapshot that goes stale, and SC-2619 of
SPEC-TO-BOARD-PIPELINE-SPEC.md refuses a step that reads one.`;

/** One phase of the spec, and whether the board already carries its milestone. */
export interface SnapshotPhase {
  phase: number;
  criteria: string[];
  /** `milestonePlan`'s verdict verbatim; `unchanged` is the conformant one. */
  milestoneState: "create" | "rename" | "update" | "unchanged";
  /** #4159: set on a pull request only — see `pendingPlacements`. */
  pendingPlacement?: { from: number; to: number };
}

/** origin/main's copy of the spec, or null when it cannot be read: unreadable means nothing is pending. */
export function readSpecAtMain(git: GitRunner, relPath: string): string | null {
  const r = git(["show", `${PLANNED_ADR_REF}:${relPath}`]);
  return r.ok ? r.stdout : null;
}

/**
 * #4159: the phases a pull request's own spec diff leaves waiting for the merge to
 * write their milestone. A phase is pending when its action at head is `update`
 * (its description is the only thing `plan-spec` would change) AND the same live
 * board reads `unchanged` against origin/main's spec: the board is exactly what main
 * derives, so the head's placement change is the whole difference, and the merge's
 * `specs-placed` write closes it. A board somebody edited to anything else is
 * `update` against main's spec too, and is not pending. `create` and `rename` are not
 * pending: they need a milestone or a title change the PR did not place here. Fails
 * closed: no main copy of the spec, or a phase main does not hold, is nothing pending.
 */
export function pendingPlacements(
  actions: readonly { phase: number; criteria: string[]; action: string }[],
  mainContent: string | null,
  live: Parameters<typeof milestonePlan>[1],
  prefix: string,
): Map<number, { from: number; to: number }> {
  const pending = new Map<number, { from: number; to: number }>();
  if (mainContent === null) return pending;
  const atMain = new Map(milestonePlan(mainContent, live, prefix).actions.map(a => [a.phase, a]));
  for (const a of actions) {
    if (a.action !== "update") continue;
    const base = atMain.get(a.phase);
    if (base?.action === "unchanged" && base.criteria.join() !== a.criteria.join()) {
      pending.set(a.phase, { from: base.criteria.length, to: a.criteria.length });
    }
  }
  return pending;
}

/**
 * One engine issue (item **B3**).
 *
 * ## What makes an issue an engine issue, and why it is not the label
 *
 * Membership is *sits in a milestone whose title starts with the prefix*.
 * Not the `engine` label — that is what the `queue-label` reading COUNTS,
 * and a population defined by the predicate it is measured against is 100%
 * conformant by construction. It is the same trap the `milestones` reading
 * walked into: see the note at the top of this file.
 *
 * ## `criteriaField` is read from the project, not from the issue
 *
 * The board's Criteria column is a Projects v2 custom field; the issue query
 * cannot see it, which is why B4 is a second read. The key is PRESENT with a
 * value or `null` when the column was read, and ABSENT when it was not —
 * because no board is configured, because the project read failed, or
 * because that issue's project-item list was cut. `board-conformance` turns
 * the absent key into UNMEASURED, and emitting `null` in those cases would
 * report `0 of N — N short` for a column nobody finished reading.
 */
export interface SnapshotIssue {
  number: number;
  /** The issue numbers that already block this one, live. */
  blockedBy: number[];
  /** Every label on the issue, read rather than assumed empty. */
  labels: string[];
  /**
   * The board's Criteria column for this issue — B4.
   *
   * PRESENT and a string: populated. PRESENT and `null`: read, and either
   * blank or the issue is on no item of this project — both are *the column
   * is not populated*, which is the question `criteria-field` asks. ABSENT:
   * not read, which makes the reading UNMEASURED rather than short.
   */
  criteriaField?: string | null;
}

export interface ProducedSnapshot {
  /** When this was taken. A snapshot with no timestamp cannot be called stale. */
  producedAt: string;
  /** The spec the phases came from, as given. */
  spec: string;
  phases: SnapshotPhase[];
  /** The engine issues — see {@link SnapshotIssue} for what makes one. */
  issues: SnapshotIssue[];
  /**
   * The CLOSED issues at least one engine issue names as a blocker — #1704.
   *
   * ALWAYS emitted, `[]` when there are none. `board-conformance` treats an
   * absent key as "closed issues were never read" and makes
   * `blocked-by-edges` UNMEASURED, so omitting it on an empty list would
   * turn every clean board into a refusal.
   *
   * Only the ones NAMED. Emitting every closed issue in the repository
   * would widen what an edge may resolve to across the whole tracker, so a
   * typo landing on any finished issue would resolve — the defect this
   * fixes, one size larger.
   *
   * Not narrowed to the family. The question is whether the number names a
   * real issue, and an engine issue blocked by another spec's finished work
   * has a resolved edge.
   */
  closedBlockers: number[];
  /**
   * The blockers the API ANSWERED as OPEN that are not on the board (#3415):
   * real, open issues with no milestone or queue label — a release, say. An
   * edge to one is true, so it resolves. Only numbers the API answered:
   * a number it said nothing about is a typo and is on neither list.
   */
  openBlockers: number[];
  /**
   * The work-queue label from `board.queueLabel`, or `null` when the
   * project configures none. Resolved HERE because `board-conformance`
   * must stay free of relative imports — its mutation battery copies it
   * into an `mkdtemp` and a relative import makes the mutant fail to load
   * (`.claude/rules/self-referential-tests.md`).
   */
  queueLabel: string | null;
  /**
   * The spec's criteria, and what the board says about each — item **B2**.
   *
   * EMPTY when the Criteria column was not read for every engine issue, or
   * when there was no column to read: `board-conformance` reports that
   * UNMEASURED, which is the true thing to say. Filling it with partial
   * data would make the reading SHORT — a number nobody measured. See
   * {@link criterionCoverage}, which owns that decision.
   */
  criteria: CriterionCoverage[];
  /**
   * The three REPOSITORY-WIDE populations — SC-2615, SC-2616, SC-2617.
   *
   * Optional in the type because they are optional on the wire: each is
   * emitted only when it could be taken, and `board-conformance` reads an
   * absent key as UNMEASURED rather than as a zero.
   *
   * The row types are IMPORTED from the reader rather than spelled again
   * here. Two declarations of one wire shape are two deciders that agree —
   * `.claude/rules/checks-must-be-able-to-fail.md` — and nothing would have
   * gone red when they drifted. The import is `type`-only and the reader has
   * no relative imports of its own, so its mutation battery is untouched.
   */
  specPlacements?: SpecPlacementRow[];
  /** SC-2734: the bank in `.claude/spec-deferral-ratchet.json`. Absent when it could not be read. */
  specDeferrals?: SpecDeferral[];
  /** SC-2776: `board.engineSpec` and `board.milestonePrefix` as the config holds them. */
  engineConfig?: { spec: string | null; prefix: string | null };
  repoIssues?: RepoIssueCriteria[];
  plannedEdges?: PlannedEdge[];
  /** #2951: each open issue placed from an accepted ADR row, with both file lists. Absent when the ADRs could not be read. */
  placedFiles?: PlacedFiles[];
  /** SC-2752: unticked criteria in in-scope specs and open stage items. Absent when it could not be read. */
  declaredWork?: DeclaredWork[];
  /** #2223 / E4: every open issue in any phase-milestone family, with the Criteria column. Absent when the column was not read. */
  familyIssues?: FamilyIssue[];
  /** SC-2783. Absent when any consumer issue's labels, age or comments could not be read. */
  consumerIntake?: ConsumerIntake;
}

/**
 * The work this repository DECLARES — SC-2752, #1953.
 *
 * Every unticked criterion in an in-scope spec, then every open stage item
 * in `project-state.json`. In scope is the same population `spec-placement`
 * counts: a spec that states criteria (`PLANNED` or `UNPLANNED`) and opts in
 * with `board: { scope: active }` (SC-2776). A spec that declares nothing is
 * never planned, so its unticked criteria are not work anybody declared. The criteria are read through `parseCriteria`, the one reader of
 * a spec's checkbox lines, so "unticked" has one answer in the tree.
 *
 * A consumer repository has no `project-state.json`: an absent file declares
 * no stage work, which is a measured fact. A file that is present and will
 * not parse, an UNREADABLE in-scope spec, or a spec that cannot be read is
 * returned as `{}` — the key omitted, which `declared-work` reads as
 * UNMEASURED. A shorter list is exactly what a tree with fewer commitments
 * produces, so a partial read must never be emitted as one.
 */
export function readDeclaredWork(
  root: string,
  specs: readonly { path: string; state: SpecPlacementRow["state"]; deferred?: boolean; board?: { scope: string } }[],
  /** Criteria an ADR this change accepts plans, from {@link plannedByUnmergedAdr} — #2323. */
  planned: ReadonlyMap<string, string> = new Map(),
  /** `path#id` of criteria origin/main ticks, from {@link criteriaTickedOnMain} — #4167. */
  tickedOnMain: ReadonlySet<string> = new Set(),
): { declaredWork?: DeclaredWork[] } {
  const work: DeclaredWork[] = [];
  for (const s of specs) {
    // UNREADABLE first: a spec nobody could read has no declaration to be
    // read either, and skipping it as "not opted in" would shorten the list.
    if (s.state === "UNREADABLE") return {};
    if (s.board?.scope !== "active" || s.state === "NO_CRITERIA") continue;
    let content: string;
    try {
      content = readFileSync(join(root, s.path), "utf-8");
    } catch {
      // Named as UNMEASURED by the omitted key, never read as an empty spec.
      return {};
    }
    // SC-2778: the same predicate criterion-coverage's rows go through, so
    // the two readings agree on every criterion the spec parks.
    const placed = placementsById(content);
    for (const c of parseCriteria(content)) {
      if (!c.ticked) {
        const adr = planned.get(c.id);
        work.push({
          kind: "criterion",
          id: c.id,
          source: s.path,
          ...outsidePhases(placed.get(c.id)),
          ...(adr === undefined ? {} : { planned: adr }),
          // #4167: this tree is older than main, which ticked it since.
          ...(tickedOnMain.has(`${s.path}#${c.id}`) ? { tickedOnMain: true as const } : {}),
        });
      }
    }
  }
  const statePath = join(root, "project-state.json");
  if (existsSync(statePath)) {
    let state: unknown;
    try {
      state = JSON.parse(readFileSync(statePath, "utf-8"));
    } catch {
      return {};
    }
    // Every level must be the shape it claims, or the population is unread.
    // `JSON.parse` accepts `null` and `[]`, and optional chaining on either
    // reads as "no stages", which would drop the stage half silently (AI
    // review of #2096). Only a plan with no `stages` key declares none.
    const isObject = (v: unknown): v is Record<string, unknown> =>
      v !== null && typeof v === "object" && !Array.isArray(v);
    if (!isObject(state)) return {};
    const stages = state.stages;
    if (stages !== undefined && !Array.isArray(stages)) return {};
    for (const stage of (stages ?? []) as unknown[]) {
      if (!isObject(stage) || !Array.isArray(stage.items)) return {};
      for (const item of stage.items as unknown[]) {
        if (!isObject(item)) return {};
        if (item.done !== false || typeof item.id !== "string") continue;
        work.push({
          kind: "stage-item",
          id: item.id,
          source: "project-state.json",
          issue: typeof item.issue === "number" ? item.issue : null,
        });
      }
    }
  }
  return { declaredWork: work };
}

/** The ref an ADR's acceptance is read against: the main every reading here is about. */
export const PLANNED_ADR_REF = "origin/main";

/**
 * The criteria origin/main ticks in the in-scope specs, as `path#id` — #4167.
 *
 * A tree older than main (a release final's worktree is the last candidate's
 * tag) leaves `- [ ]` a criterion main ticked during the soak, and its carrier
 * closed on main. The test is "ticked at origin/main", not "the carrier closed
 * after this tree's base": it reads no closed issue, and excuses only work main
 * shows as done.
 *
 * Fails closed: a spec whose copy at origin/main cannot be read contributes
 * nothing, so every criterion of it stays counted as before.
 */
export function criteriaTickedOnMain(
  specs: readonly { path: string; state: SpecPlacementRow["state"] }[],
  git: GitRunner,
): Set<string> {
  const ticked = new Set<string>();
  // A tree that REOPENED a criterion main ticked (base had it ticked) is newer than main, not older: only a criterion unticked at the merge-base is excused.
  const mb = git(["merge-base", "HEAD", PLANNED_ADR_REF]);
  const base = mb.ok ? mb.stdout.trim() : "";
  if (base === "") return ticked;
  for (const s of specs) {
    if (s.state === "UNREADABLE" || s.state === "NO_CRITERIA") continue;
    const text = readSpecAtMain(git, s.path);
    const baseRead = git(["show", `${base}:${s.path}`]);
    if (text === null || !baseRead.ok) continue;
    const unticked = new Set(parseCriteria(baseRead.stdout).filter(c => !c.ticked).map(c => c.id));
    for (const c of parseCriteria(text)) if (c.ticked && unticked.has(c.id)) ticked.add(`${s.path}#${c.id}`);
  }
  return ticked;
}

/**
 * The criterion ids origin/main's specs state that this tree's specs do not — #4233.
 *
 * A release final's worktree is the last candidate's tag, older than main. An issue
 * placed during the soak cites an id only main's specs carry, and the tree's own
 * sweep reads that issue as naming nothing. These are the ids such an issue may
 * name and still be counted named. On main itself the tree has every id, so the
 * result is empty and nothing changes.
 *
 * Fails closed: a `specs/` listing or a spec at origin/main that cannot be read
 * contributes nothing, so an id it would have supplied stays short as before.
 */
export function criteriaOnMainOnly(git: GitRunner, treeIds: readonly string[]): string[] {
  const listed = git(["ls-tree", "-r", "--name-only", PLANNED_ADR_REF, "--", "specs/"]);
  if (!listed.ok) return [];
  // An id the merge-base states was REMOVED by this tree, not added on main after it: only an id absent from the base too is main's addition. No merge-base, no answer.
  const mb = git(["merge-base", "HEAD", PLANNED_ADR_REF]);
  const base = mb.ok ? mb.stdout.trim() : "";
  if (base === "") return [];
  const have = new Set(treeIds);
  const found = new Set<string>();
  for (const path of listed.stdout.split("\n").map(p => p.trim())) {
    if (!path.endsWith(".md") || (NOT_A_SPEC as readonly string[]).includes(path)) continue;
    const text = readSpecAtMain(git, path);
    if (text === null) continue;
    for (const id of criterionIdsIn(text)) if (!have.has(id)) found.add(id);
  }
  for (const path of listed.stdout.split("\n").map(p => p.trim())) {
    if (!path.endsWith(".md") || (NOT_A_SPEC as readonly string[]).includes(path)) continue;
    const atBase = git(["show", `${base}:${path}`]);
    if (!atBase.ok) continue;
    for (const id of criterionIdsIn(atBase.stdout)) found.delete(id);
  }
  return [...found];
}

/**
 * Criteria planned by an ADR this tree accepts, or grows — #2323, #2366.
 *
 * An ADR that adds criteria to an opted-in spec states them before their
 * issues exist, because merging the ADR is what files them (AGENTS.md rule 9
 * step 3, `adr-accepted.yml`). On its own pull request `declared-work` would
 * read each as "names no open issue", and the live stage ladder would refuse
 * the merge that is the only way to file them.
 *
 * So a criterion a Decomposition row names is planned when `adrPlacement`,
 * the same decider `plan-issues --accepted-since` uses, places that row
 * against {@link PLANNED_ADR_REF}: every row of an ADR this tree accepts, and
 * only the added rows of one already accepted there whose table this tree
 * grows (#2366). Any other row of an ADR already accepted on main is not this
 * change's plan, and its missing issue is a real gap: `adr-accepted.yml` did
 * not place it.
 *
 * Fails closed: a ref that does not resolve, a git that does not run, or an
 * answer this cannot read exempts NOTHING, so every criterion reads as missing.
 * Returns criterion id → the ADR's repo-relative path.
 */
export function plannedByUnmergedAdr(root: string, git: GitRunner): Map<string, string> {
  const dir = join(root, "docs", "adr");
  if (!existsSync(dir)) return new Map();
  const planned = new Map<string, string>();
  for (const name of readdirSync(dir).filter(n => /^ADR-\d+.*\.md$/.test(n)).sort()) {
    const rel = `docs/adr/${name}`;
    const text = readFileSync(join(dir, name), "utf-8");
    if (!hasDecompositionTable(text)) continue;
    const at = git(["cat-file", "-e", `${PLANNED_ADR_REF}:${rel}`]);
    if (at.code === null) return new Map();
    let before: string | null = null;
    if (at.ok) {
      const shown = git(["show", `${PLANNED_ADR_REF}:${rel}`]);
      if (!shown.ok) return new Map();
      before = shown.stdout;
    } else if (!/does not exist|exists on disk, but not in/.test(at.stderr)) {
      // THE ONE fail-closed decider for the ref. A ref that does not resolve
      // says "invalid object name", which is not "the path is absent at the
      // ref", so an unreadable origin/main exempts nothing. A separate
      // rev-parse probe would be a second decider for the same question.
      return new Map();
    }
    // The same decider plan-issues --accepted-since lists by (#2366): an ADR
    // this change accepts plans every row, an accepted one whose table grew
    // plans only its new rows, and nothing else plans anything. An unreadable
    // table exempts nothing, as before.
    if (parseDecompositionPlan(text).reading !== "MEASURED") continue;
    for (const row of adrPlacement(before, text).rows) if (!planned.has(row.criterion)) planned.set(row.criterion, rel);
  }
  return planned;
}

/**
 * Does an unreadable accepted plan name an open issue's title anywhere? #2951.
 * Stricter than `unreadPlansThatMatter`, whose "declares no dependency" exemption
 * is about Blocked by: a row with an empty Blocked by still has a Files cell, so
 * any row naming an open issue makes the file lists unreadable.
 */
export function unreadPlanNamesOpenIssue(
  unreadable: ReturnType<typeof readDeclaredPlans>["unreadable"],
  issues: readonly { title: string; state: string }[],
): boolean {
  const titles = issues.filter(i => i.state === "OPEN" && i.title.trim() !== "").map(i => i.title.trim());
  return unreadable.some(
    u => u.statusUnmeasured !== undefined || titles.some(t => u.text.replaceAll("\\|", "|").replaceAll("`", "").includes(t)),
  );
}

/**
 * Each open issue placed from an accepted ADR row, with the row's Files cell
 * and the issue's own "Files this will change" — #2951.
 *
 * A row names its issue by its outcome, which is the title `plan-issues` filed
 * it under, resolved the way {@link declaredDependencies} resolves it: only an
 * OPEN issue, and a title two open issues share (or two rows share) is UNREAD for each
 * candidate, because attributing a list to the wrong one of two is worse than
 * naming none, and dropping it would read as a match.
 * `issueFiles` is null when the issue carries no readable list, which the
 * reading calls UNMEASURED and never a match: an empty list compared with a
 * row's files would otherwise read as drift for the wrong reason, or as a pass
 * if the row were empty.
 */
export function readPlacedFiles(
  plans: readonly DeclaredPlan[],
  issues: readonly { number: number; title: string; state: string; body: string | null }[],
): PlacedFiles[] {
  const open = issues.filter(i => i.state === "OPEN");
  const byTitle = new Map<string, (typeof open)[number][]>();
  for (const i of open) byTitle.set(i.title, [...(byTitle.get(i.title) ?? []), i]);
  // An outcome two rows share cannot be told apart by title: both are UNREAD.
  const rowsPerOutcome = new Map<string, number>();
  for (const p of plans) for (const r of p.rows) rowsPerOutcome.set(r.outcome, (rowsPerOutcome.get(r.outcome) ?? 0) + 1);
  const filesHeading = headingFor(ISSUE_SECTIONS.find(s => s.id === "files")!);
  const out: PlacedFiles[] = [];
  for (const p of plans) {
    for (const r of p.rows) {
      const candidates = byTitle.get(r.outcome) ?? [];
      if (candidates.length === 0) continue;
      // Ambiguous (two open issues, or two rows, share the outcome): one
      // unreadable entry per candidate, so the reading goes UNMEASURED naming
      // them instead of dropping drift it cannot attribute.
      if (candidates.length > 1 || (rowsPerOutcome.get(r.outcome) ?? 0) > 1) {
        for (const c of candidates) out.push({ issue: c.number, outcome: r.outcome, adr: p.path, rowFiles: [...r.files], issueFiles: null });
        continue;
      }
      const issue = candidates[0]!;
      // `declaredFiles` keeps only a path-shaped word (a `/` and an extension),
      // so a row naming `AGENTS.md` or `package.json` cannot be compared on
      // either side: UNREAD, never a match.
      const unshaped = r.files.some(
        f => declaredFiles(`${filesHeading}\n\n- \`${f}\`\n`).length === 0,
      );
      if (unshaped) {
        out.push({ issue: issue.number, outcome: r.outcome, adr: p.path, rowFiles: [...r.files], issueFiles: null });
        continue;
      }
      // BOTH sides go through `declaredFiles`, the decider that reads an
      // issue's list. It keeps only a path-shaped word (a `/` and an
      // extension), so a row's `AGENTS.md` would otherwise differ from an
      // issue that was filed with it and lost it in the read. A row with
      // nothing path-shaped compares as an empty list, so an issue still
      // listing a path is drift, not silence.
      const rowFiles = declaredFiles(`${filesHeading}\n\n${r.files.map(f => `- \`${f}\``).join("\n")}\n`);
      const body = issue.body ?? "";
      const listed = declaredFiles(body);
      // A body with the heading and no path (a successor's "Not named yet") has
      // an EMPTY list, which differs from its row. A body with no heading has no
      // list to read at all, which is null: UNMEASURED, never a match.
      const hasSection = headingOccurrencesOf(body, filesHeading).length > 0;
      out.push({
        issue: issue.number,
        outcome: r.outcome,
        adr: p.path,
        rowFiles,
        issueFiles: listed.length > 0 ? listed : hasSection ? [] : null,
      });
    }
  }
  return out;
}

/** The path the deferral bank lives at, relative to the project root — SC-2734. */
export const DEFERRAL_BANK = ".claude/spec-deferral-ratchet.json";

/**
 * Read the deferral bank — SC-2734. Returns `{}` (the key omitted) when the
 * file is absent or is not `{ "deferred": [{ path, criteria }] }`, and says
 * which on stderr, because a corrupt bank is never a missing one.
 */
/**
 * One sweep row as the snapshot carries it — SC-2615, SC-2734, SC-2776.
 *
 * Present-only, so a row from a spec that declares nothing is the same
 * bytes it always was. The `board:` declaration travels with the row because
 * `board-conformance` names it by path and cannot re-read the file (it stays
 * import-free).
 */
export function placementRow(s: SpecPlacement): SpecPlacementRow {
  return {
    path: s.path,
    state: s.state,
    criteria: s.criteria,
    placed: s.placed,
    ...(s.deferred ? { deferred: true } : {}),
    // Whole, so a setting added to BOARD_KEYS reaches the reading untouched.
    // Unknown keys stay behind: they never block a reading (ADR-018 Decision 9).
    ...(s.board.scope !== "undeclared"
      ? { board: { scope: s.board.scope, settings: { ...s.board.settings }, problems: [...s.board.problems] } }
      : {}),
  };
}

/**
 * What the config says the engine is — SC-2776 — carried as DATA so
 * `board-conformance` (import-free) can hold the engine spec's own `board:`
 * block to it. Paths are spelled the way the sweep spells them, so
 * `./specs/X.md` and `specs/X.md` are one spec.
 *
 * **A config nobody could find omits the key.** `readBoardInputs` returns the
 * same two `null`s for an absent config and for one that sets neither key,
 * and `null` here means "nothing to disagree with", so a run from the wrong
 * directory would read as agreement. `resolveConfig` separates the two, as
 * `enginePrefixReading` does for #1965 (review of #2308).
 */
export function readEngineConfig(root: string): { engineConfig?: { spec: string | null; prefix: string | null } } {
  if (resolveConfig(root).status === "absent") return {};
  const configured = readBoardInputs(root);
  return {
    engineConfig: {
      spec:
        configured.engineSpec === null
          ? null
          : relative(root, isAbsolute(configured.engineSpec) ? configured.engineSpec : join(root, configured.engineSpec)),
      prefix: configured.milestonePrefix,
    },
  };
}

export function readDeferralBank(root: string): { specDeferrals?: SpecDeferral[] } {
  const path = join(root, DEFERRAL_BANK);
  if (!existsSync(path)) {
    process.stderr.write(`board-snapshot: ${DEFERRAL_BANK} is absent; deferred specs cannot be checked\n`);
    return {};
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    process.stderr.write(`board-snapshot: ${DEFERRAL_BANK} could not be parsed (${(e as Error).message}); deferred specs cannot be checked\n`);
    return {};
  }
  const list = (raw as { deferred?: unknown })?.deferred;
  if (!Array.isArray(list) || !list.every(d => typeof d?.path === "string" && Number.isInteger(d?.criteria))) {
    process.stderr.write(`board-snapshot: ${DEFERRAL_BANK} is not { "deferred": [{ path, criteria }] }; deferred specs cannot be checked\n`);
    return {};
  }
  return { specDeferrals: list.map(d => ({ path: d.path as string, criteria: d.criteria as number })) };
}

/**
 * `git -C <root> …`, built per root so the runner cannot be pointed at one
 * checkout while the reading is taken in another.
 *
 * Injected for the same reason {@link BoardSnapshotGitHub} is: a case that
 * reaches a real repository measures whatever this machine happens to be on,
 * and goes green or red for reasons the case never wrote down.
 */
/**
 * How long any one `git` call may take before it is killed.
 *
 * **One of these calls is network I/O.** `resolveSpecSource` runs `git fetch`,
 * and a stalled remote or an HTTPS remote that drops to a credential prompt
 * blocks `spawnSync` forever. Through `board-conformance` the outer
 * `PRODUCE_TIMEOUT_MS` eventually kills the child, but `board-snapshot` is
 * also a standalone entry point and there is nothing above it — so an
 * unattended run wedges with no bound at all. A wedge is worse than a
 * refusal, because nothing observes it. Review of #1896 round 3.
 *
 * **And it must be strictly UNDER the outer bound, which is why it is
 * derived rather than written.** Round 12 found the two equal: this was
 * `60_000` and `board-conformance`'s `PRODUCE_TIMEOUT_MS` is
 * `Number(process.env.RUNGATE_PRODUCE_TIMEOUT_MS) || 60_000`. With both at
 * 60s the outer `spawnSync` kills the whole child at the same moment the
 * inner timeout would fire, so the specific message this code builds —
 * *"it timed out — the bound is 60000ms"* — never reaches anyone through
 * the primary caller. The reader saw `board-snapshot was killed by
 * SIGTERM` instead, which names the wrong bound and the wrong subject.
 *
 * A diagnostic that cannot fire in the path it was written for is the
 * shape `.claude/rules/checks-must-be-able-to-fail.md` calls a line in a
 * report. Reading the same env var keeps the margin under a consumer who
 * lowers the outer bound, which a fixed smaller number would not.
 */
export const GIT_TIMEOUT_FRACTION = 0.5;

/** The outer bound this must stay under, read the same way the outer reads it. */
export function gitTimeoutFor(env: NodeJS.ProcessEnv): number {
  const outer = Number(env.RUNGATE_PRODUCE_TIMEOUT_MS) || 60_000;
  return Math.max(1, Math.floor(outer * GIT_TIMEOUT_FRACTION));
}

export const GIT_TIMEOUT_MS = gitTimeoutFor(process.env);

/**
 * The ambient environment with every git override removed.
 *
 * **The list is not declared here.** Round 8 of this review added a
 * seven-name denylist to this file and round 9 found it short by the whole
 * `GIT_CONFIG*` family — which is the predictable outcome of a second
 * registry, not bad luck about one entry: two deciders over one question
 * are behaviourally one, and no case here could tell which was answering
 * (`.claude/rules/checks-must-be-able-to-fail.md`). `lib/git-isolation.ts`
 * has owned this set since #1001, so this is the declaration's second
 * consumer rather than its second spelling.
 *
 * {@link withoutAmbientGitOverrides} is the half that only REMOVES.
 * `gitIsolatedEnv` is deliberately not used: it additionally sets
 * `GIT_CONFIG_GLOBAL=/dev/null`, which discards `credential.helper` —
 * measured on this machine as the system gitconfig's `osxkeychain` — and
 * {@link GIT_TIMEOUT_MS}'s comment above records that one of these calls
 * is a `git fetch`. Isolation that cannot authenticate turns a reading
 * into a refusal.
 */
export function gitEnv(from: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...withoutAmbientGitOverrides(from), GIT_TERMINAL_PROMPT: "0" };
}

/**
 * `spawnSync`, injected so a case can assert WHAT was asked for.
 *
 * A timeout is invisible from outside unless something hangs, and a test
 * that hangs to prove it does not hang is not a test. The seam puts the
 * options object where a case can read it, and lets a case hand back the
 * shape `spawnSync` returns when it kills a child — which is the half that
 * actually decides what the caller sees.
 */
export type GitSpawn = typeof spawnSync;

export const LIVE_GIT = (root: string, spawn: GitSpawn = spawnSync): GitRunner => {
  return args => {
    const r = spawn("git", ["-C", root, ...args], {
      encoding: "utf-8",
      timeout: GIT_TIMEOUT_MS,
      // A prompt is a hang wearing a different hat: git waits on a terminal
      // nobody is sitting at. Refusing to ask is what makes the timeout the
      // last line of defence rather than the first.
      //
      // **AND THE REPO-LOCATING VARIABLES ARE STRIPPED.** `GIT_DIR`,
      // `GIT_WORK_TREE` and friends take precedence over `-C root`'s
      // discovery, so a caller that already set them — a git hook, a
      // wrapper around its own nested git — silently points every call
      // here at a DIFFERENT repository while each downstream check still
      // reports a clean, confident reading for the wrong tree. That is
      // this module's whole defect reached through the environment
      // instead of through an exit code. Review of #1896 round 8.
      env: gitEnv(process.env),
    });
    // `code` carries `status`, and `status` is NULL when the process never
    // ran — no `git` on PATH — or when it was killed by a signal, which now
    // includes the timeout above. Both are a different fact from any exit
    // code, and `lib/spec-source.ts` refuses on either rather than reading
    // it as an answer about a file.
    //
    // **BUT THEY ARE NOT THE SAME SENTENCE, AND A SIGNAL IS NOT A
    // MECHANISM.** Measured, with Bun's `spawnSync`:
    //
    //   timeout    status null       signal SIGTERM   code ETIMEDOUT
    //   maxBuffer  status null       signal SIGTERM   code ENOBUFS
    //   no binary  status UNDEFINED  signal null      code ENOENT
    //
    // Two things fall out, and neither was in the review that prompted
    // this. The middle row is indistinguishable from the first by signal
    // alone, so only `ETIMEDOUT` may name the bound — `r.signal !== null`
    // attributed an out-of-buffer kill, or an OOM killer, to a timeout
    // that had not fired. And the last row returns **undefined**, not
    // null, so `code: r.status` made `inRepo.code === null` false and a
    // missing `git` walked past the one guard written for it into a
    // working-tree read. `?? null` is the fix and the tri-state is the
    // lesson again.
    const code = r.status ?? null;
    const why =
      code !== null || r.error === undefined
        ? ""
        : (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT"
          ? `${r.error.message} (timed out — the bound is ${GIT_TIMEOUT_MS}ms)`
          : r.signal !== null
            ? `${r.error.message} (killed by ${r.signal}; the cause was not reported as a timeout)`
            : `${r.error.message} (it never started — this is not a timeout)`;
    return {
      ok: r.status === 0,
      code,
      stdout: r.stdout ?? "",
      stderr: [r.stderr ?? "", why].filter(s => s !== "").join("\n"),
    };
  };
};

/**
 * The pull request this run is judging (#3998): `--pr` when given, else the
 * number in the Actions event for a `pull_request` run, else `null` — not in
 * a PR. A flag or event that names no positive integer is an error to say,
 * never a quiet `null`: that would read the board as if no PR were running.
 */
export function runningPullRequest(
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
): { pr: number | null } | { error: string } {
  const asNumber = (v: unknown) => (typeof v === "number" || typeof v === "string") && /^[1-9][0-9]*$/.test(String(v)) ? Number(v) : null;
  if (flag !== undefined) {
    const n = asNumber(flag);
    return n === null ? { error: `--pr was given as ${JSON.stringify(flag)}, which is not a pull request number` } : { pr: n };
  }
  if (!/^pull_request(_target)?$/.test(env.GITHUB_EVENT_NAME ?? "")) return { pr: null };
  const path = env.GITHUB_EVENT_PATH;
  if (!path) return { error: "GITHUB_EVENT_NAME is a pull_request event and GITHUB_EVENT_PATH is not set" };
  try {
    const n = asNumber((JSON.parse(readFileSync(path, "utf8")) as { number?: unknown }).number);
    return n === null ? { error: `the event at ${path} carries no pull request number` } : { pr: n };
  } catch (e) {
    return { error: `the event at ${path} could not be read: ${(e as Error).message}` };
  }
}

export async function main(
  argv: string[],
  gh: BoardSnapshotGitHub = LIVE_GITHUB,
  git: (root: string) => GitRunner = LIVE_GIT,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        prefix: { type: "string" },
        repo: { type: "string" },
        "project-root": { type: "string" },
        pr: { type: "string" },
      },
      allowPositionals: true,
    });
  } catch (e) {
    console.error(`board-snapshot: ${(e as Error).message}\n\n${usageText()}`);
    return REFUSAL_EXIT;
  }

  const { values, positionals } = parsed;
  // THE ROOT IS RESOLVED FIRST, because the config under it is now one of
  // the places the arguments come from (#1718). It used to be read after
  // every argument check, which is fine when arguments are the only source
  // and impossible once they are not.
  const root = values["project-root"] ?? process.cwd();
  const configured = readBoardInputs(root);

  // **An argument the caller gave always wins, and a BLANK one still
  // refuses.** Falling back to config on a blank would substitute a value
  // for one somebody typed — `--prefix ""` is a mistake to name, not a
  // request for the default. So the fallback is reached only by absence,
  // which is the one case that carries no instruction to override.
  const specArg = positionals[0] ?? configured.engineSpec ?? undefined;
  if (!specArg) {
    console.error(
      `board-snapshot: no spec given, and no \`board.engineSpec\` in this project's rungate config ` +
        `(read from ${root}). ${underBoardConformance() ? "Pass `--spec <spec.md>`" : "Pass the spec as the first argument"}, or set \`board.engineSpec\` so the ` +
        `command can take its own reading.\n\n${remedyText()}\n\n${usageText()}`,
    );
    return REFUSAL_EXIT;
  }
  // ONE reading, trimmed once — the same binding `plan-spec` and `plan-deps`
  // call. `if (!prefix)` was false for `"   "`, so a blank prefix derived
  // milestone titles starting with the space, matched none of the live ones,
  // and reported a conformant board as needing every milestone created.
  // Round 1 of #1705.
  const prefixRead = readMilestonePrefix(values.prefix ?? configured.milestonePrefix ?? undefined);
  if (prefixRead.kind !== "given") {
    console.error(
      prefixRead.kind === "absent"
        ? `board-snapshot: --prefix is required, and no \`board.milestonePrefix\` is set in this ` +
            `project's rungate config (read from ${root}).\n\n${remedyText()}\n\n${usageText()}`
        : `board-snapshot: --prefix was given as ${JSON.stringify(prefixRead.raw)}, which is blank. ` +
            `It would match no milestone on the board and report every phase as missing.\n\n${usageText()}`,
    );
    return REFUSAL_EXIT;
  }
  const prefix = prefixRead.prefix;
  // The third input, same shape: the flag, then the environment CI sets,
  // then the project's own `origin`. `resolveRepoSlug` is the existing
  // binding for that last step and carries its own reason when it fails —
  // a second reader here would be two deciders over one fact.
  //
  // **AND THE SAME BLANK RULE, which review of #1890 found applied to two
  // of the three inputs.** `"" ?? x` keeps `""`, and `resolveRepoSlug`'s
  // own `if (repo && repo.trim())` is falsy for it, so `--repo ""` — a CI
  // line interpolating an unset `$REPO` — fell through to this checkout's
  // `origin` and took a live reading against a repository the caller never
  // named, without even the provenance line, which fires only when the
  // flag was ABSENT. Spelled here rather than inside `resolveRepoSlug`:
  // its other callers may legitimately read a blank as "not given", and
  // this command's contract is that a typed empty is a mistake to name.
  if (values.repo !== undefined && String(values.repo).trim() === "") {
    console.error(
      `board-snapshot: --repo was given as ${JSON.stringify(values.repo)}, which is blank. Falling back to ` +
        `this project's origin would take a reading against a repository you did not name. Pass a value, or ` +
        `omit --repo entirely.\n\n${usageText()}`,
    );
    return REFUSAL_EXIT;
  }
  const slug = resolveRepoSlug({ projectRoot: root, repo: values.repo ?? process.env.GITHUB_REPOSITORY });
  const repo = slug.slug;
  if (!repo) {
    console.error(
      `board-snapshot: --repo is required (or set GITHUB_REPOSITORY). Falling back to this ` +
        `project's origin remote did not resolve one either: ${slug.reason ?? "no reason given"}\n\n${usageText()}`,
    );
    return REFUSAL_EXIT;
  }

  // WHERE EACH INPUT CAME FROM, on stderr so it never reaches the snapshot
  // on stdout. A reading taken from config and one taken from the command
  // line are the same bytes downstream, and only one of them is reproducible
  // by somebody who did not watch you type it.
  const fromConfig = [
    positionals[0] === undefined && configured.engineSpec !== null ? `spec=${specArg} (board.engineSpec)` : null,
    values.prefix === undefined && configured.milestonePrefix !== null
      ? `prefix=${prefix} (board.milestonePrefix)`
      : null,
    slug.source === "origin" ? `repo=${repo} (origin remote of ${root})` : null,
  ].filter((s): s is string => s !== null);
  if (fromConfig.length > 0) {
    console.error(`board-snapshot: resolved from the repository, not the command line — ${fromConfig.join(", ")}`);
  }

  // **THE SPEC COMES FROM `origin/main`, AND THE LINE BELOW SAYS SO** — D3.
  // (Inside a running pull request it comes from `HEAD` instead, and the line
  // says that: #4088, at the call below.)
  // This was a bare `readFileSync` until 2026-11-08, so every reading it
  // produced was scoped by whichever branch the caller stood on and the
  // output named none of them. A branch mid-edit on a Phase placement table
  // and a branch four days behind main give different numbers against the
  // SAME live board, and both printed as an ordinary reading.
  //
  // Three answers, and the third is the point: a tracked path is read from
  // the ref; an UNTRACKED one is read from disk and said so (a planted
  // fixture has no `origin/main` version, which is a fact about the file);
  // and a failure anywhere in between is UNMEASURED. It does NOT fall back
  // to disk — that is the working-tree read wearing a repair, and it fires
  // in exactly the case where the two disagree most.
  const specPath = isAbsolute(specArg) ? specArg : join(root, specArg);
  // #4088. Inside a running pull request the spec is read as the PR leaves it
  // (`HEAD`, the tree the job checked out), the same condition under which
  // `openAfterPr` reads the issues as the PR leaves them: a PR that ticks its
  // criterion and closes its only issue is otherwise judged against two trees.
  // Outside a PR, everything above stands. A `--pr`/event that names no number
  // is an error the issue half already says; it is not evidence of a PR, so
  // the spec stays on D3's `origin/main` there.
  const running = runningPullRequest(values.pr, env);
  const inPullRequest = "pr" in running && running.pr !== null;
  const source = resolveSpecSource({ root, absPath: specPath, git: git(root), prTree: inPullRequest });
  // ALWAYS, never only on the interesting arm. A provenance line that
  // appears when something is odd teaches the reader that silence means
  // origin/main, and silence is also what a broken emitter looks like.
  console.error(`board-snapshot: ${describeSpecSource(source)}`);
  if (source.kind === "unmeasured") return REFUSAL_EXIT;
  if (source.kind === "untracked" && !existsSync(specPath)) {
    console.error(`board-snapshot: no such spec: ${specPath}`);
    return REFUSAL_EXIT;
  }
  const content = source.kind === "ref" ? source.content : readFileSync(specPath, "utf-8");

  // An unsound placement table is UNMEASURED, not a board with fewer
  // phases. A criterion the table never places, or places twice, makes the
  // denominator wrong in the quiet direction — the reading would go met
  // while the criteria nobody placed have no home at all.
  const placement = placementReading(content);
  if (placement.reading === "UNMEASURED") {
    console.error(
      `board-snapshot: UNMEASURED — ${specArg}'s placement could not be read:\n` +
        placement.unmeasuredReasons.map(r => `  - ${r}`).join("\n"),
    );
    return REFUSAL_EXIT;
  }
  const unsound = [
    ...placement.unplaced.map(id => `${id} is placed in no phase`),
    ...placement.doubled.map(d => `${d.id} is placed in ${d.placements.join(" and ")}`),
    ...placement.unknown.map(id => `${id} is in the table and stated nowhere`),
    ...placement.unrecognised.map(p => `"${p}" is neither a phase nor a known non-phase placement`),
  ];
  if (unsound.length > 0) {
    console.error(
      `board-snapshot: UNMEASURED — ${specArg}'s placement is unsound, so the ` +
        `denominator would be wrong:\n` +
        unsound.map(r => `  - ${r}`).join("\n"),
    );
    return REFUSAL_EXIT;
  }

  // A board this could not reach is UNMEASURED and says so by name. An
  // empty milestone list would render identically to a repository whose
  // milestones were all deleted, and those are different facts —
  // `.claude/rules/config-access.md`, Silent Default Substitution.
  let live;
  try {
    live = await gh.listMilestones(gh.createClient(), repo);
  } catch (e) {
    console.error(
      `board-snapshot: UNMEASURED — could not read ${repo}'s milestones: ${readFailure(e)}. ` +
        `That is not a repository with no milestones.`,
    );
    return REFUSAL_EXIT;
  }

  // Same refusal, same reason: a repository whose issues could not be read
  // and one with no issues produce the same empty array, and only one of
  // them is a reading.
  let liveIssues;
  try {
    liveIssues = await gh.readIssues(repo);
  } catch (e) {
    console.error(
      `board-snapshot: UNMEASURED — could not read ${repo}'s issues: ${readFailure(e)}. ` +
        `That is not a repository with no engine issues.`,
    );
    return REFUSAL_EXIT;
  }

  // #3998. Inside a pull request, an open issue the PR closes is judged as the
  // PR leaves it: closed. Read ONCE, here, and handed to `openAfterPr`; the
  // decider `criterionAnswer` never sees a PR. A list that cannot be read
  // omits `repoIssues` (UNMEASURED), as an unreadable sweep does: an unread
  // list is not an empty one, and reading it as empty is today's false red.
  let closedByPr = new Set<number>();
  let closingUnread: string | null = "error" in running ? running.error : null;
  if ("pr" in running && running.pr !== null && gh.readClosingReferences !== undefined) {
    try {
      closedByPr = new Set(await gh.readClosingReferences(repo, running.pr));
    } catch (e) {
      closingUnread = `could not read what #${running.pr} closes: ${(e as Error).message}`;
    }
  }
  if (closingUnread !== null) {
    console.error(
      `board-snapshot: UNMEASURED — ${closingUnread}, so the snapshot is refused and every reading built on the open issues (criteria-named, the engine, family and criteria populations) reads UNMEASURED. ` +
        `That is not a pull request closing nothing.`,
    );
    // Every population below is built from `liveIssues`, which still holds the
    // issues the PR closes as OPEN; emitting any of them would print a
    // measured value for a tree the PR does not leave (review of #4081).
    return REFUSAL_EXIT;
  }
  liveIssues = openAfterPr(liveIssues, closedByPr);
  // Applied to `liveIssues` itself, once, so the engine, family, plan and placed-files
  // populations and `repoIssues` all describe the same tree (review of #4024).

  // The population: a milestone in this spec's family that carries a phase
  // number. `inMilestoneFamily` is the single binding `plan-deps` also
  // calls — it anchors on `<prefix> Phase `, so a family whose name merely
  // begins with this one is out. `phaseOf` is still required on top: a
  // hand-made `Pipeline Phase X` has no place in an order.
  const engine = liveIssues.filter(
    i => inMilestoneFamily(i.milestone, prefix) && phaseOf(i.milestone) !== null,
  );

  // A CUT list is not a short one, on EITHER connection. A blocker past the
  // page boundary makes `blocked-by-edges` count the issue short — or, once
  // somebody adds one edge, met on a list this never saw the end of. A label
  // past the boundary makes `queue-label` read `engine` as absent. One loop
  // over both, because fixing the connection a reviewer names and leaving
  // the next one silent is how this came back in round 1.
  const cut: string[] = [
    ...engine.filter(i => i.blockedByTruncated === true).map(i => `#${i.number} (blockers)`),
    ...engine.filter(i => i.labelsTruncated === true).map(i => `#${i.number} (labels)`),
  ];
  if (cut.length > 0) {
    console.error(
      `board-snapshot: UNMEASURED — a paged list was cut for ${cut.length} issue(s) ` +
        `(${cut.join(", ")}). A row past the page boundary reads as absent.`,
    );
    return REFUSAL_EXIT;
  }

  // Which absent numbers are FINISHED, rather than never-existed — #1704.
  //
  // Only the edges that did NOT resolve against the engine population are
  // asked about, so this costs one extra call for a handful of numbers
  // rather than paging the whole repository. A number naming no issue at
  // all comes back ABSENT from the map, which is the distinction the
  // reading depends on: a typo stays short.
  // Against the whole OPEN read, not the engine subset of it. An issue
  // outside the milestone family is known OPEN the moment `readIssues`
  // returns, so asking the API about it is a round trip for an answer
  // already in hand — and on a tracker carrying several specs, most of a
  // cross-spec edge list is exactly that. Round 1 of #1706.
  const known = new Set(liveIssues.map(i => i.number));
  const unresolved = [...new Set(engine.flatMap(i => i.blockedBy))].filter(n => !known.has(n));
  let states: Map<number, string>;
  try {
    states = unresolved.length === 0 ? new Map() : await gh.readStates(repo, unresolved);
  } catch (e) {
    console.error(
      `board-snapshot: UNMEASURED — could not resolve ${unresolved.length} blocker number(s) ` +
        `against ${repo}: ${(e as Error).message}. Guessing would make a FINISHED blocker and a ` +
        `typo the same answer, which is the whole reason this read exists.`,
    );
    return REFUSAL_EXIT;
  }
  const named = unresolved.filter(n => (states.get(n) ?? "OPEN") !== "OPEN");
  // #3415: an engine issue's blocker that is a real OPEN issue and not itself
  // an engine issue — a release with no milestone, say. Two sources, neither a
  // typo: a number already in `known` (the open read returned it, and the
  // engine population did not), and one the API ANSWERED open — answered, not
  // absent, because absent is how a typo comes back.
  const engineNumbers = new Set(engine.map(i => i.number));
  const openOffBoard = [
    ...new Set([
      ...engine.flatMap(i => i.blockedBy).filter(n => known.has(n) && !engineNumbers.has(n)),
      ...unresolved.filter(n => states.get(n) === "OPEN"),
    ]),
  ];

  // The board's Criteria column — item B4.
  //
  // Everything here fails to ABSENT rather than to `null`, and never to a
  // refusal. A tree with no `board` block, a project API that is down, and
  // an item list that was cut are all "this column was not read", which
  // `board-conformance` reports UNMEASURED. Refusing the whole snapshot
  // instead would take `milestones` and `blocked-by-edges` down with it,
  // and both are met and polled unattended; emitting `null` instead would
  // report `0 of N — N short` for a column nobody finished reading.
  const criteria = new Map<number, ProjectFieldReading>();
  const board = readBoardConfig(root);
  // #2223 / E4: every OPEN issue in ANY phase-milestone family, read in the
  // same query as the engine's so one answer covers both populations.
  const familyOpen = liveIssues.filter(i => i.state === "OPEN" && familyOf(i.milestone) !== null);
  const fieldNumbers = [...new Set([...engine.map(i => i.number), ...familyOpen.map(i => i.number)])];
  /** True only when `readFieldValues` answered; anything else is "not read". */
  let columnQueried = false;
  if (board !== null && fieldNumbers.length > 0) {
    try {
      const identity = await gh.readFieldIdentity(board.criteriaFieldId);
      if (identity.projectId !== board.projectId) {
        // Two identifiers in one config block, finally compared. A field
        // from another project would answer, and the answers would look
        // exactly like a reading of this board.
        console.error(
          `board-snapshot: the Criteria column was NOT read — the configured field ` +
            `${board.criteriaFieldId} belongs to project ${identity.projectId}, not to the configured ` +
            `board ${board.projectId}. Reading it would measure another project's column.`,
        );
      } else {
        for (const [number, reading] of await gh.readFieldValues(
          repo,
          fieldNumbers,
          board.projectId,
          identity.name,
        )) {
          criteria.set(number, reading);
        }
        columnQueried = true;
      }
    } catch (e) {
      console.error(
        `board-snapshot: the Criteria column was NOT read — ${(e as Error).message}. The ` +
          `criteria-field reading is UNMEASURED; every other reading in this snapshot stands.`,
      );
    }
  } else if (board === null) {
    console.error(
      `board-snapshot: the Criteria column was NOT read — no board.id and board.fields.Criteria in ` +
        `${root}'s rungate config. That is a project with no board, not a board with an empty column.`,
    );
  }

  /** PRESENT only when the column was actually read for this issue. */
  const criteriaKey = (number: number): { criteriaField?: string | null } => {
    const reading = criteria.get(number);
    if (reading === undefined || reading.kind === "truncated") return {};
    return { criteriaField: reading.kind === "value" ? reading.value : null };
  };

  const { actions } = milestonePlan(content, live, prefix);
  // #4159: on a pull request only, a phase `plan-spec` would rewrite on merge while the
  // board still carries what origin/main's spec derives is named pending-placement.
  const pendingByPhase = inPullRequest
    ? pendingPlacements(actions, readSpecAtMain(git(root), relative(root, specPath)), live, prefix)
    : new Map<number, { from: number; to: number }>();
  const snapshotIssues = engine.map(i => ({
    number: i.number,
    blockedBy: [...i.blockedBy],
    labels: [...i.labels],
    ...criteriaKey(i.number),
  }));

  // B2's population is inverted out of the SAME readings `criteriaField`
  // emits — one query, one answer about which issue covers what. A second
  // source for the same question would be behaviourally one decider, so no
  // test could tell them apart and a mutation of either would leave the
  // other holding every case up.
  //
  // `columnRead` is the gate, and it is deliberately conjunctive: a board
  // must be configured AND every engine issue must have come back with a
  // key. A population built from a column read for only some of them would
  // call a criterion uncovered on the strength of a row nobody could read.
  //
  // An engine family with NO open issue passes the second half (#2645). Until
  // then this also demanded at least one issue, so a finished engine — every
  // criterion ticked, its last issue closed — emitted no population and read
  // `criterion-coverage` 0 of 0, UNMEASURED, which reddened every pull
  // request through the stage ladder. With no issue there is no column to
  // read and nothing unread: "no issue names this criterion" is then a fact
  // about the family, and the spec still says which criteria are true.
  const columnRead = board !== null && snapshotIssues.every(i => "criteriaField" in i);

  // ── The three REPOSITORY-WIDE populations — SC-2615, SC-2616, SC-2617 ──
  //
  // Everything above this line is engine-scoped: `phases` comes from the one
  // spec named on the command line and `issues` is that spec's milestone
  // family. Each of the three below asks the same shape of question of the
  // whole tree, and each is emitted ONLY when it could actually be taken —
  // `board-conformance` reads an absent key as UNMEASURED, and an absent key
  // is the honest thing to write when nothing was read.

  // SC-2615. The sweep's own `specs` rows are passed through, UNREADABLE
  // ones included: the reading refuses on them by name, which it cannot do
  // if the producer drops them. The key is omitted only when the sweep could
  // not enumerate `specs/` at all — then there are no rows to carry, and an
  // empty list would be indistinguishable from a tree whose specs are all
  // placed.
  const coverage = placementCoverage(root, specPathSweep, (base, path) =>
    readFileSync(join(base, path), "utf-8"),
  );
  const placements =
    coverage.specs.length === 0 && coverage.reading === "UNMEASURED"
      ? {}
      : {
          specPlacements: coverage.specs.map(placementRow),
        };

  const engineConfig = readEngineConfig(root);

  // SC-2734. The bank the deferred specs are compared against. An absent or
  // malformed file omits the key, and the reading goes UNMEASURED as soon as
  // any spec declares itself deferred — a bank nobody could read is not an
  // empty bank, and reading it as one would let every deferral through.
  const deferrals = readDeferralBank(root);

  // SC-2616. The criterion union comes from the SAME sweep `board-mirror`
  // uses to build the column, so "which ids exist" has one answer. A second
  // enumeration here would be a second decider that no behavioural case
  // could separate from the first.
  //
  // `servesNone` is the `NAMES_NONE` words in any letter case (SC-2852), and
  // no other spelling (SC-2609). Matching anything
  // looser — "no criterion", "n/a" — would let an issue opt out by accident,
  // and the entire criterion is that *has not said* and *says none* are
  // different facts.
  // An UNMEASURED sweep omits the key, the same way the other two do. `ids`
  // is `[]` on a sweep that refused — an unreadable `specs/`, a criterion two
  // specs both state — and an empty union matches nothing in any issue, so
  // every issue would report `names: []` whatever it actually names. The
  // reading has no way to tell that from a tracker where nobody has declared
  // anything: it would call all 72 issues offenders, or, if every one of them
  // happened to carry the `servesNone` text, report MET. Raised in review of
  // #1903 — the producer had the gate on the other two populations and not on
  // this one.
  const sweep = specCriteriaIn(root);
  const openIssues = liveIssues.filter(i => i.state === "OPEN");
  const ids = answerableIds(sweep);
  // #4233: ids only origin/main's specs state, read once and only when some issue names
  // nothing the tree knows (so a board with none touches git no more than before).
  let onMainOnly: string[] | null = null;
  const mainOnly = () => (onMainOnly ??= criteriaOnMainOnly(git(root), ids));
  const repoIssues =
    sweep.reading === "UNMEASURED" || closingUnread !== null
      ? {}
      : {
          repoIssues: openIssues.map(i => {
            // The one decider (#2020): the `needs-criterion` label reads it too.
            const { names, servesNone } = criterionAnswer({ title: i.title, body: i.body, number: i.number }, ids);
            if (names.length > 0 || servesNone) return { number: i.number, names, servesNone };
            const namesOnMain = criterionAnswer({ title: i.title, body: i.body, number: i.number }, mainOnly()).names;
            return namesOnMain.length === 0 ? { number: i.number, names, servesNone } : { number: i.number, names, servesNone, namesOnMain };
          }),
        };

  // SC-2617, SC-2606. `missing` and `present` are the plan's own two halves —
  // declared dependencies the tracker lacks, and ones it carries. The plan is
  // what accepted ADRs' Decomposition tables declare, read from this root;
  // phase order is no longer a dependency (ADR-021). `extra` is deliberately
  // excluded: an edge no plan declares is reported by `plan-deps` and removed
  // by nobody, so counting it here would let hand-added ordering satisfy a
  // reading about declared ordering.
  //
  // An UNMEASURED plan omits the key. `dependencyPlan` returns UNMEASURED
  // for a truncated `blockedBy` among other reasons, and a truncated read
  // produces exactly the false `missing` edges this reading would then count
  // as the tracker's failure.
  //
  // ADRs that cannot be read omit the key too: an unread declaration is not
  // a declaration of nothing. So does an accepted plan whose table does not
  // parse and names an open issue — `dependencyPlan` reads it UNMEASURED
  // (`unreadPlansThatMatter`, review of #2439). One naming no open issue
  // provably owes no link, and is not a reason to blind the reading.
  // The `try` holds the READ only (reviews of #2439, rounds 4 and 5, carried
  // to #2433). A throw from the two pure functions after it is a bug, and
  // escapes rather than reading as "nothing measured". A failed read is
  // UNMEASURED, and said: the key is omitted below and dependency-edges reads
  // it as never derived. It is never the reading of no ADRs, which emits
  // `plannedEdges: []`.
  let adrPlans: ReturnType<typeof readDeclaredPlans> | null;
  try {
    adrPlans = (gh.readPlans ?? readDeclaredPlans)(root);
  } catch (e) {
    adrPlans = null;
    console.error(
      `board-snapshot: UNMEASURED — the accepted ADRs under docs/adr could not be read (${(e as Error).message}), ` +
        `so plannedEdges is omitted and dependency-edges reads UNMEASURED`,
    );
  }
  const plan =
    adrPlans === null
      ? null
      : dependencyPlan(liveIssues, declaredDependencies(adrPlans.plans, liveIssues), {
          unreadPlans: unreadPlansThatMatter(adrPlans.unreadable, liveIssues),
        });
  if (plan !== null && plan.reading !== "MEASURED") {
    console.error(
      `board-snapshot: UNMEASURED — the dependency plan could not be read, so plannedEdges is omitted:\n` +
        plan.unmeasuredReasons.map(r => `  - ${r}`).join("\n"),
    );
  }
  const edges =
    plan === null || plan.reading !== "MEASURED"
      ? {}
      : {
          plannedEdges: [
            ...plan.present.map(e => ({ blocked: e.blocked, blocker: e.blocker, present: true })),
            ...plan.missing.map(e => ({ blocked: e.blocked, blocker: e.blocker, present: false })),
          ],
        };

  // #2951. The same read of the ADRs as `plannedEdges`, gated the same way: a
  // failed read, or an accepted plan that does not parse and names an open
  // issue, omits the key, and `files-drift` reads UNMEASURED. A plan nobody
  // could read is not a plan with no placements.
  const placed =
    adrPlans === null || unreadPlanNamesOpenIssue(adrPlans.unreadable, liveIssues)
      ? {}
      : { placedFiles: readPlacedFiles(adrPlans.plans, liveIssues) };

  // SC-2752. Built from the SAME sweep rows `spec-placement` reads, so the two
  // readings cannot disagree about which specs are in scope. A sweep that
  // could not enumerate `specs/` emits no rows, and `declared-work` is then
  // UNMEASURED rather than a stage-only count.
  const declared =
    placements.specPlacements === undefined
      ? {}
      : readDeclaredWork(
          root,
          placements.specPlacements,
          plannedByUnmergedAdr(root, git(root)),
          criteriaTickedOnMain(placements.specPlacements, git(root)),
        );

  // #2223 / E4. Emitted only when the column was actually queried: no board,
  // a mismatched field, or a failed read all omit the key, and
  // `criteria-field-all` is then UNMEASURED on its own.
  const family = columnQueried
    ? {
        familyIssues: familyOpen.map(i => ({
          number: i.number,
          family: familyOf(i.milestone) as string,
          ...criteriaKey(i.number),
        })),
      }
    : {};

  // SC-2783. Read at the same instant the snapshot is stamped, so the age the
  // reading computes is the age the producer saw.
  const producedAt = new Date().toISOString();
  const consumerIntake = await readConsumerIntake(gh, repo, openIssues, producedAt);

  const snapshot: ProducedSnapshot = {
    producedAt,
    spec: specArg,
    phases: actions.map(a => ({
      phase: a.phase,
      criteria: a.criteria,
      milestoneState: a.action,
      ...(pendingByPhase.has(a.phase) ? { pendingPlacement: pendingByPhase.get(a.phase)! } : {}),
    })),
    issues: snapshotIssues,
    closedBlockers: [...named].sort((a, b) => a - b),
    openBlockers: [...openOffBoard].sort((a, b) => a - b),
    queueLabel: readQueueLabel(root),
    criteria: criterionCoverage(content, snapshotIssues, columnRead),
    ...placements,
    ...deferrals,
    ...engineConfig,
    ...repoIssues,
    ...edges,
    ...placed,
    ...declared,
    ...family,
    ...(consumerIntake === null ? {} : { consumerIntake }),
  };

  process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
