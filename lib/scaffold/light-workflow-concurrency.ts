/**
 * The top-level `concurrency:` block of the four light workflows rungate
 * generates that ran no group at all — `gates.yml`, `closing-references.yml`,
 * `intake.yml` and `ci-reading.yml` (#4849).
 *
 * Without a group every push to a pull request queued a full new set while the
 * set for the old head ran to the end. Measured on a consumer on 2026-12-16:
 * 46 runs queued against 4 busy runners, the oldest over an hour, a release
 * PR's checks waiting behind them.
 *
 * The shape is `ci.yml`'s (`CI_CONCURRENCY` in steps.ts, #937/#952): a run is
 * cancelled only by another run in the SAME group, so
 *
 *   - a pull-request run keys on the PR, STABLE across pushes to it, so a newer
 *     push cancels the older run (the one case where cancelling is right);
 *   - every other run (`push`, `merge_group`, `workflow_dispatch`, `schedule`)
 *     keys on its own `github.sha`, so a main-push run is never cancelled by
 *     another main push or by a PR run. A main run is the only run that will
 *     ever build that commit.
 *
 * The name prefix keeps one workflow's group from being another's.
 * ai-review.yml and ai-review-unmeasured.yml carry no such block: a cancelled
 * review round is spent budget.
 *
 * This module imports nothing, so the workflow modules that use it stay
 * importable on their own.
 */

/** What identifies "the same pull request" for the trigger a workflow listens on. */
export type LightWorkflowPrKey = "pull_request" | "pull_request_target" | "none";

export interface LightWorkflowConcurrencyOptions {
  /** The workflow's group prefix. */
  name: string;
  /**
   * `pull_request`: group a PR run by `github.ref` (`refs/pull/<n>/merge`).
   * `pull_request_target`: its `github.ref` is the BASE branch, shared by every
   * PR, so group by the PR number instead. `none`: the workflow has no PR
   * trigger and every run keys on its sha.
   */
  pr: LightWorkflowPrKey;
  /**
   * Put the event name in a non-PR group. For a workflow whose push, schedule
   * and dispatch runs do different work on the same commit, so one cannot
   * cancel another's run of that commit.
   */
  perEvent?: boolean;
}

export function lightWorkflowConcurrency(opts: LightWorkflowConcurrencyOptions): string {
  const own = opts.perEvent ? "${{ github.event_name }}-${{ github.sha }}" : "${{ github.sha }}";
  const key =
    opts.pr === "pull_request"
      ? "${{ github.event_name == 'pull_request' && github.ref || github.sha }}"
      : opts.pr === "pull_request_target"
        ? "${{ github.event_name == 'pull_request_target' && github.event.pull_request.number || github.sha }}"
        : own;
  const why =
    opts.pr === "none"
      ? "# Every run keys on its own commit, so nothing else can cancel it (#4849; ci.yml's\n# group, #937 and #952). A re-run of the same event on a commit supersedes the older one."
      : opts.pr === "pull_request_target"
        ? "# A second close of the same pull request supersedes the older reading; a run for\n# any other event keys on its own commit (#4849; ci.yml's group, #937 and #952)."
        : "# A newer push to a pull request cancels the older run: it is about code nobody\n# will merge. Every other run (push, merge queue, dispatch) keys on its own\n# commit, so nothing else can cancel it (#4849; ci.yml's group, #937 and #952).";
  return `${why}
concurrency:
  group: ${opts.name}-${key}
  cancel-in-progress: true
`;
}
