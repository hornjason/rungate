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
 *  - `run`: executed as today. Outside CI, or on an event not named here, a
 *    gate that cannot tell does not skip.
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

function liveBoardModeOf(env: Record<string, string | undefined>): { mode: LiveBoardRunMode; why: string } {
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
