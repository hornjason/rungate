/**
 * Which remote branches have gone quiet.
 *
 * The caller lists every remote branch but the default one, each with the
 * time of its newest commit and whether an open pull request still has it as
 * its head; this half only decides. It lists and never deletes: a quiet
 * branch can still hold the only copy of somebody's work, and what happens to
 * it is that person's call.
 */

/** One remote branch, as the caller read it. */
export interface BranchReading {
  name: string;
  /** Epoch milliseconds of the branch's newest commit. */
  lastCommitMs: number;
  /** An open pull request has this branch as its head. */
  openPullRequest: boolean;
}

/**
 * How long a branch may go without a commit before it is listed, in days.
 * Fourteen rather than thirty: a branch whose pull request was closed
 * unmerged is given up within days, and a month of those buried the few
 * quiet branches that still held work somebody meant to come back to.
 */
export const STALE_AFTER_DAYS = 14;

const DAY_MS = 86_400_000;

/** The branches to list as stale, oldest first. */
export function staleBranches(branches: readonly BranchReading[], nowMs: number): BranchReading[] {
  return branches
    .filter(b => !b.openPullRequest)
    .filter(b => nowMs - b.lastCommitMs > STALE_AFTER_DAYS * DAY_MS)
    .sort((a, b) => a.lastCommitMs - b.lastCommitMs);
}
