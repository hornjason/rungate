/**
 * `.github/workflows/ai-review-answered.yml`, generated — ADR-045 row 1, #3574.
 *
 * Sets the commit status `ai-review-answered` on a pull request's head SHA:
 * `success` when every finding thread has a reply from a person, `failure`
 * when one has none, `error` when the replies or the review could not be
 * read. The decision is `answeredStatus` in `lib/scaffold/ai-review-findings.ts`
 * and the reading is `scripts/ai-review-answered.ts`; this file only says when
 * the command runs and what it may touch.
 *
 * ## Why a workflow of its own, and not a second meaning for `ai-review`
 *
 * A reply needs no model call, no OIDC token and no round budget, so re-running
 * the review job on one would spend all three to read a thread list. A status is
 * also written against an explicit SHA, which a check run from a
 * `pull_request_review_comment` run cannot promise (ADR-045 decision 1).
 *
 * ## Triggers
 *
 * - `pull_request_review_comment` `created`, `edited`, `deleted`: a reply.
 * - `workflow_run` of `AI Review` `completed`: the review has posted its
 *   findings, so the threads are read again after them.
 *
 * No `merge_group`, no `push`: neither carries a pull request, and while no
 * merge queue exists the context is not read on them (ADR-045 decision 5).
 *
 * ## What it may touch
 *
 * `pull-requests: read` (threads and the ledger comment), `actions: read` (the
 * head's `AI Review` runs) and `statuses: write`, and nothing else. It checks
 * out nothing and runs no pull-request code; no comment text reaches the shell,
 * since every value comes from an event field the pull request's author cannot
 * make shell-active (a number and a SHA). A fork's reply gets a read-only token
 * and cannot set the status, and a fork's `workflow_run` carries no pull
 * request, so the context never reports and the merge is refused: accepted,
 * ADR-045 decision 6.
 *
 * ## Serialised per pull request
 *
 * `concurrency` with `cancel-in-progress: false`, so every write is made from
 * a read taken after the one before it. A reply that lands between a run's
 * read and its write leaves the status red until the next event, which is the
 * safe direction.
 */

import { AI_REVIEW_WORKFLOW_NAME } from "./ai-review-unmeasured-workflow";

/** The file this module generates, under `.github/workflows/`. */
export const AI_REVIEW_ANSWERED_WORKFLOW_FILE = "ai-review-answered.yml";

/** The one job in it. */
export const AI_REVIEW_ANSWERED_JOB = "set-status";

/**
 * The CLI command the step runs. `lib/cli-commands.ts` must register it, or
 * the generated workflow invokes a command `bin/rungate.ts` refuses.
 */
export const AI_REVIEW_ANSWERED_COMMAND = "ai-review-answered";

export interface AiReviewAnsweredWorkflowOptions {
  /** The `runs-on:` value, already JSON-quoted by the caller. */
  runsOn: string;
  /** The pinned `oven-sh/setup-bun` action reference. */
  setupBun: string;
  /** The `with:` body of that step, from the project's single bun declaration. */
  setupBunWith: string;
  /** The step's `env:` block, from `setupBunEnv`. */
  setupBunEnv: string;
  /** The published harness version the step runs through `bunx`. */
  version: string;
}

/** The pull request number, on either trigger; empty on a fork's `workflow_run`. */
const PR_EXPR = "github.event.pull_request.number || github.event.workflow_run.pull_requests[0].number";

export function buildAiReviewAnsweredWorkflow(opts: AiReviewAnsweredWorkflowOptions): string {
  return `# Managed by rungate — do not edit. Customize the ci section of .claude/rungate/config.json.
#
# Holds the last round's finding threads to an answer (ADR-045, CRC-B8).
#
# The next review round refuses while a finding thread has no reply from a
# person, so it never runs after the last round, and GitHub's own merge rule
# asks for a thread RESOLVED, not ANSWERED. This sets the commit status
# \`ai-review-answered\` on the head: success when every finding thread has a
# reply or its cited line is gone at the head (CRC-B18), failure when one has
# neither, error when the replies could not be read.
# It is informational until the context is made required on the base branch.
#
# It checks out nothing and runs no pull-request code. It cannot be a merge
# queue check: no \`merge_group\` trigger, because neither that nor \`push\`
# carries a pull request.
name: AI Review Answered

on:
  pull_request_review_comment:
    types: [created, edited, deleted]
  workflow_run:
    # The NAME of the producing workflow, the only thing \`workflow_run\` matches.
    workflows: ["${AI_REVIEW_WORKFLOW_NAME}"]
    types: [completed]

permissions:
  # The file a finding cites, read at the head through the API (CRC-B18).
  # Nothing is checked out.
  contents: read
  # Review threads and the AI-review ledger comment.
  pull-requests: read
  # The head's AI Review runs, to say whether the review covered it.
  actions: read
  # The one write: the commit status.
  statuses: write

concurrency:
  group: ai-review-answered-\${{ ${PR_EXPR} || github.run_id }}
  cancel-in-progress: false

jobs:
  ${AI_REVIEW_ANSWERED_JOB}:
    runs-on: ${opts.runsOn}
    steps:
      - uses: ${opts.setupBun}
        with:
${opts.setupBunWith}
${opts.setupBunEnv}
      - name: Set the ai-review-answered status
        env:
          AI_REVIEW_ANSWERED_REPO: \${{ github.repository }}
          AI_REVIEW_ANSWERED_PR: \${{ ${PR_EXPR} }}
          AI_REVIEW_ANSWERED_SHA: \${{ github.event.pull_request.head.sha || github.event.workflow_run.head_sha }}
          AI_REVIEW_ANSWERED_TRIGGER: \${{ github.event_name == 'workflow_run' && 'review' || 'reply' }}
          GH_TOKEN: \${{ github.token }}
        run: |
          set -u
          bunx rungate@${opts.version} ${AI_REVIEW_ANSWERED_COMMAND} \\
            --repo "\${AI_REVIEW_ANSWERED_REPO}" \\
            --pr "\${AI_REVIEW_ANSWERED_PR}" \\
            --sha "\${AI_REVIEW_ANSWERED_SHA}" \\
            --trigger "\${AI_REVIEW_ANSWERED_TRIGGER}"
`;
}
