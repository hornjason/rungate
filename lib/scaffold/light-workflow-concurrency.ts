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
 * ai-review.yml and ai-review-unmeasured.yml carry the `cancelInProgress:
 * false` form (#4897): a started review round is spent budget, so only a run
 * still queued is replaced. board-flow.yml and board-intake.yml carry no group:
 * each run acts on its triggering payload, so a replaced run is a write lost.
 *
 * This module imports nothing, so the workflow modules that use it stay
 * importable on their own.
 */

/** What identifies "the same pull request" for the trigger a workflow listens on. */
export type LightWorkflowPrKey = "pull_request" | "pull_request_target" | "workflow_run" | "none";

export interface LightWorkflowConcurrencyOptions {
  /** The workflow's group prefix. */
  name: string;
  /**
   * `pull_request`: group a PR run by `github.ref` (`refs/pull/<n>/merge`).
   * `pull_request_target`: its `github.ref` is the BASE branch, shared by every
   * PR, so group by the PR number instead. `none`: the workflow has no PR
   * trigger and every run keys on its sha. `workflow_run`: every run keys on
   * the head sha of the run that just finished (`github.event.workflow_run.head_sha`),
   * so one head has one group and a second head never shares it (#4897).
   */
  pr: LightWorkflowPrKey;
  /**
   * Default `true`: a newer run cancels the older one, running or queued.
   * `false` (#4897): a newer run replaces only a QUEUED run in the group and
   * never one that has started. GitHub keeps one running and one pending
   * run per group, and a third arrival evicts the pending one whatever this
   * flag says (see test/ci-concurrency.test.ts, #952). Used where a started run
   * is spent work (an AI review round) or must finish (a ledger write).
   */
  cancelInProgress?: boolean;
  /**
   * Put the event name in a non-PR group. For a workflow whose push, schedule
   * and dispatch runs do different work on the same commit, so one cannot
   * cancel another's run of that commit.
   */
  perEvent?: boolean;
  /**
   * `pr: "pull_request"` only (#4997). A run for an `edited` event keys on the
   * PR's head sha, not on the PR: an edit does not change the head, so it must
   * neither cancel nor be cancelled by the run a push or reopen started for that
   * same head. A required check left reading `cancelled` beside a green run on
   * one head stalls the merge (#4980). Only a later edit of the same head
   * replaces an edit run; a push still cancels the older head's run, which is
   * the one case where cancelling is right.
   */
  editsByHead?: boolean;
}

export function lightWorkflowConcurrency(opts: LightWorkflowConcurrencyOptions): string {
  const own = opts.perEvent ? "${{ github.event_name }}-${{ github.sha }}" : "${{ github.sha }}";
  const key =
    opts.pr === "pull_request"
      ? opts.editsByHead
        ? "${{ github.event.action == 'edited' && github.event.pull_request.head.sha || github.event_name == 'pull_request' && github.ref || github.sha }}"
        : "${{ github.event_name == 'pull_request' && github.ref || github.sha }}"
      : opts.pr === "pull_request_target"
        ? "${{ github.event_name == 'pull_request_target' && github.event.pull_request.number || github.sha }}"
        : opts.pr === "workflow_run"
          ? "${{ github.event.workflow_run.head_sha }}"
          : own;
  const cancel = opts.cancelInProgress ?? true;
  const why = !cancel
    ? opts.pr === "workflow_run"
      ? "# At most one run per head commit WAITS: a run that arrives while another for\n# the same head is queued replaces it, and a run that has started is never\n# cancelled (#4897). Safe only because each run reads every round of the pull\n# request, so the newest run covers the rounds of the one it replaced."
      : "# A newer push to a pull request replaces a run still QUEUED for an older head,\n# and never one that has started: a started review round is spent budget\n# (#4897). Every other run (push, merge queue, dispatch) keys on its own\n# commit, so nothing but a re-run of that same commit can replace it (ci.yml's group, #937 and #952)."
    : opts.pr === "none"
      ? "# Every run keys on its own commit, so nothing else can cancel it (#4849; ci.yml's\n# group, #937 and #952). A re-run of the same event on a commit supersedes the older one."
      : opts.pr === "pull_request_target"
        ? "# A second close of the same pull request supersedes the older reading; a run for\n# any other event keys on its own commit (#4849; ci.yml's group, #937 and #952)."
        : opts.editsByHead
          ? "# A newer push to a pull request cancels the older run: it is about code nobody\n# will merge. An edit of the body keys on the head it was made on, so it never\n# cancels, and is never cancelled by, the run a push or reopen started for that\n# head: a required check left cancelled beside a green run stalls the merge\n# (#4997). Every other run (merge queue, dispatch) keys on its own commit\n# (#4849; ci.yml's group, #937 and #952)."
        : "# A newer push to a pull request cancels the older run: it is about code nobody\n# will merge. Every other run (push, merge queue, dispatch) keys on its own\n# commit, so nothing else can cancel it (#4849; ci.yml's group, #937 and #952).";
  return `${why}
concurrency:
  group: ${opts.name}-${key}
  cancel-in-progress: ${cancel}
`;
}
