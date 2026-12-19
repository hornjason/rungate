/**
 * ADR-042 Decision 1 (#3666): which done items read the LIVE project board, and
 * whether a run of the suite executes them.
 *
 * ONE decider. The classification is this set, pinned by
 * `test/live-board-items.test.ts` to the 11 IDs the ADR names, so a change to
 * it is a reviewed diff. `readsLiveBoard` (lib/stage-ladder.ts) reads the
 * command text and is only the cross-check that test runs both ways.
 *
 * Held here and not as a field on the plan items: `project-state.json` is
 * DA-owned and a worktree may not write it (#296), so a field there could not
 * ride the pull request that needs it.
 *
 * "11" is the reading of 2026-12-03.
 */

/** The done items whose command reads the live board (ADR-042 Decision 1). */
export const LIVE_BOARD_ITEM_IDS: readonly string[] = ["B1", "B2", "B3", "B4", "B6", "E1", "E2", "E3", "E4", "F1", "F2"];

/** The env value `scripts/agent-test.ts` sets (to "1") on the suite it spawns. It no longer moves the live-board decision (#4919): a local run skips them unless it carries the opt-in. */
export const AGENT_TEST_RUN_ENV = "RUNGATE_AGENT_TEST_RUN";

/** Whether the plan item with this id reads the live board. */
export function isLiveBoardItem(id: string): boolean {
  return LIVE_BOARD_ITEM_IDS.includes(id);
}

/**
 * What a run does with the live items:
 *  - `skip`: not executed. The release rehearsal (`release-rehearsal.yml`, which must
 *    read what `release.yml` reads), a push (to main, or the tag push `release.yml` runs
 *    on) and a `merge_group` run (the pull request was measured against its
 *    own diff when it was queued) have no pull-request diff to keep them for.
 *  - `diff`: a pull_request run; ADR-042 Decision 4 decides from the diff it
 *    reads (SC-2839).
 *  - `run`: executed as today. On an Actions event not named here, a gate that
 *    cannot tell does not skip. With no event at all (a run on a dev box) they
 *    are `skip` unless `RUNGATE_LIVE_LOGIN=1` (`bun run test:live`), because their
 *    `gh` calls would answer from the operator's login (#4919).
 */
export type LiveBoardRunMode = "skip" | "diff" | "run";

/** `name:` of .github/workflows/release-rehearsal.yml; a test reads the file and compares. A dispatched `ci.yml` run is NOT skipped. */
export const RELEASE_REHEARSAL_WORKFLOW = "Release rehearsal";

export interface LiveBoardRunReading {
  mode: LiveBoardRunMode;
  /** False only for `skip`: `diff` and `run` leave the items executing until a diff says otherwise. */
  run: boolean;
  why: string;
}

/**
 * The one decision the suite's live case acts on: the event skips (push,
 * merge_group, the release rehearsal), a pull_request is decided by the diff it
 * carries (`diffDecision`, ADR-042 Decision 4), anything else runs. The diff is
 * read only when the event leaves it to the diff.
 */
export function decideLiveBoard(
  env: Record<string, string | undefined>,
  diffDecision: () => { run: boolean; why: string },
): { run: boolean; why: string } {
  const event = liveBoardRunMode(env);
  return event.mode === "diff" ? diffDecision() : { run: event.run, why: event.why };
}

export function liveBoardRunMode(env: Record<string, string | undefined>): LiveBoardRunReading {
  const reading = liveBoardModeOf(env);
  return { ...reading, run: reading.mode !== "skip" };
}

/** The opt-in a local run needs before the live-board items may read the operator's gh login (#4919). */
export const LIVE_LOGIN_ENV = "RUNGATE_LIVE_LOGIN";
/** The one command that sets it (package.json `test:live`). */
export const LIVE_LOGIN_COMMAND = "bun run test:live";

/**
 * What the run's event alone decides, the Actions events (ADR-042) with no local rule: an event
 * this does not name, and no event at all, read `run`. The project-state currency case reads this one, so a
 * local run keeps that comparison whatever it does with the live items.
 */
function eventModeOf(env: Record<string, string | undefined>): { mode: LiveBoardRunMode; why: string } {
  const event = env.GITHUB_EVENT_NAME ?? "";
  if (event === "push") {
    return { mode: "skip", why: "a push to main or a release tag has no pull-request diff; the live-board readings run as their own reading (ADR-042 Decision 1)" };
  }
  if (env.GITHUB_WORKFLOW === RELEASE_REHEARSAL_WORKFLOW) {
    return { mode: "skip", why: "the release rehearsal is dispatched and must read what release.yml reads, which does not execute them (ADR-042 Decision 1)" };
  }
  if (event === "merge_group") {
    return { mode: "skip", why: "a merge_group run: the pull request was measured against its own diff when it was queued (ADR-042 Decision 4)" };
  }
  if (event === "pull_request") {
    return { mode: "diff", why: "a pull_request run: the diff it carries decides whether the live-board items run (ADR-042 Decision 4)" };
  }
  return { mode: "run", why: `event "${event || "none"}" is not one the split names, so the live-board items run as they did before it` };
}

/**
 * The event's decision, then the local rule (#4919): a run with no CI event is a run on a dev box,
 * where the items' `gh` calls answer from the operator's login, its keychain and its rate limit and
 * not from the tree. It skips them unless the run is `bun run test:live` (`RUNGATE_LIVE_LOGIN=1`).
 * The agent-test marker no longer moves the decision: agent-test drops the opt-in from its suite.
 */
function liveBoardModeOf(env: Record<string, string | undefined>): { mode: LiveBoardRunMode; why: string } {
  if ((env.GITHUB_EVENT_NAME ?? "") !== "") return eventModeOf(env);
  const local = localLoginSkip(env);
  return { mode: local.skip ? "skip" : "run", why: local.why };
}

/**
 * Whether this run is a local one that must not read the operator's gh login: no CI event and no
 * opt-in. The stage-ladder's overall-goal case reads this and nothing else of the decision: its
 * behaviour on an Actions event is not changed (#4919).
 */
export function localLoginSkip(env: Record<string, string | undefined>): { skip: boolean; why: string } {
  if ((env.GITHUB_EVENT_NAME ?? "") !== "") return { skip: false, why: "a CI event decides, not the local rule" };
  if (env[LIVE_LOGIN_ENV] === "1") {
    return { skip: false, why: `${LIVE_LOGIN_ENV}=1: this run may read the operator's gh login (${LIVE_LOGIN_COMMAND})` };
  }
  return {
    skip: true,
    why: `a local run does not read the operator's gh login: set ${LIVE_LOGIN_ENV}=1 with \`${LIVE_LOGIN_COMMAND}\` to run the live-board items (#4919)`,
  };
}

/**
 * Whether a live item still short at this head is read again against the merge
 * base's tree (ADR-048, SC-2850). Only a pull_request run has a merge base to
 * read; a push, a release run or any other event keeps the first verdict.
 */
export function mergeBaseReadApplies(env: Record<string, string | undefined>): boolean {
  return env.GITHUB_EVENT_NAME === "pull_request" && liveBoardModeOf(env).mode === "diff";
}

/** The env value the live-board reading sets so the currency case runs there although its event is a push or a schedule. */
export const CURRENCY_READING_ENV = "RUNGATE_PROJECT_STATE_CURRENCY";
export const CURRENCY_READING_VALUE = "reading";

/** A release tag push or the release rehearsal: the runs whose checkout IS the candidate tree (#3770). */
export function isReleaseRun(env: Record<string, string | undefined>): boolean {
  return env.GITHUB_REF_TYPE === "tag" || (env.GITHUB_REF ?? "").startsWith("refs/tags/") || env.GITHUB_WORKFLOW === RELEASE_REHEARSAL_WORKFLOW;
}

/**
 * Whether the project-state currency case runs in this process (ADR-042
 * Decision 6, #3695). It leaves the pull-request gate: on a pull_request, a
 * merge_group and a push to main it does not run, and says why. A release tag
 * and the release rehearsal keep it (release.yml's guard). Its staleness is the live-board reading's to report.
 * Outside those events, and in the reading itself, it runs: a gate that
 * cannot tell does not skip.
 */
export function currencyCaseRuns(env: Record<string, string | undefined>): { run: boolean; why: string } {
  if (env[CURRENCY_READING_ENV] === CURRENCY_READING_VALUE) {
    return { run: true, why: "the live-board reading takes the currency check (ADR-042 Decision 6)" };
  }
  // A release tag is a release guard (release.yml), not the pull-request gate: it keeps the comparison.
  if (isReleaseRun(env)) {
    return { run: true, why: "a release tag or the release rehearsal keeps the currency check: release.yml publishes on it (ADR-042 Decision 6 moves only the pull-request gate)" };
  }
  // The local skip of the live-board items (#4919) never moves this comparison: a local run keeps it.
  const event = eventModeOf(env);
  if (event.mode === "skip" || event.mode === "diff") {
    return { run: false, why: `the currency check runs in the live-board reading, not on this path (ADR-042 Decision 6): ${event.why}` };
  }
  return { run: true, why: event.why };
}
