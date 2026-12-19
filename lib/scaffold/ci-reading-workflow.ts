/**
 * `.github/workflows/ci-reading.yml`, generated — #1046, SC-2767.
 *
 * Every merged pull request carries its CI breakdown. #2272 built the
 * calculation (`ciReadingFor`) and #2277 the command (`rungate ci-reading --pr
 * N`); this is the third piece, the one that makes it "every". Jason decided
 * on #1046 (2026-11-16): the run's job summary plus the command, and nothing
 * posted to the pull request. So the step appends the command's markdown to
 * `$GITHUB_STEP_SUMMARY`, and writes no comment anywhere.
 *
 * ## The trigger decides whether there is a reading at all
 *
 * A `pull_request: closed` run has the pull request's HEAD sha, and that run
 * is still in progress while the command reads. `ciReadingFor` refuses a
 * reading taken with any run in progress, so such a workflow would print
 * UNMEASURED on every merge: the one reading it exists to take. A
 * `pull_request_target` run is stamped with the BASE sha, so it is never one of
 * the runs the command looks for. That is why this is `pull_request_target`.
 * It does not make the reading immune: a `workflow_run` workflow
 * (ai-review-unmeasured.yml) carries the head sha and may still be open when
 * the merge lands, which is why the step retries that one refusal.
 *
 * It is safe for the reason board-flow.yml's is: no contributor code runs. The
 * checkout is the base branch, and the number arrives through `env`, never
 * interpolated into the script. The token is the run's own read-only
 * `GITHUB_TOKEN`: `actions: read` for runs and jobs, `pull-requests: read` for
 * the pull request.
 *
 * ## Advisory, and never silent
 *
 * The command exits 0 on every reading, UNMEASURED included. An UNMEASURED
 * reading is printed into the summary as the command prints it and raised as a
 * warning annotation, so it is visible on the run and never read as "no CI".
 * A non-zero exit is the command refusing its arguments or `bunx` failing,
 * which is the tool broken, and the step goes red on it.
 *
 * ## It calls the published CLI
 *
 * A consumer has `node_modules/rungate`, not `scripts/`, so the step runs
 * `bunx rungate@<version> ci-reading`, at the generating version like every
 * other pin. `ci-reading` first shipped in 0.8.51 (#2277).
 */

import { lightWorkflowConcurrency } from "./light-workflow-concurrency";

/** The file this module generates, under `.github/workflows/`. */
export const CI_READING_WORKFLOW_FILE = "ci-reading.yml";

/** The one job in it. */
export const CI_READING_JOB = "write-the-reading";

/**
 * The CLI command the step runs. `lib/cli-commands.ts` must register it, or
 * the workflow calls a command `bin/rungate.ts` refuses (#675's defect).
 */
export const CI_READING_COMMAND = "ci-reading";

/**
 * The step's `run:` body. Exported so `test/ci-reading-workflow.test.ts`
 * executes THIS text against a stub `bunx`, rather than a paraphrase.
 *
 * `$PR` is the pull request number and `$GITHUB_STEP_SUMMARY` the file the
 * runner provides; the repository comes from `$GITHUB_REPOSITORY`, which the
 * command reads itself. The output is captured so it can be both appended and
 * inspected. Under `bash -e` a failing command substitution in an assignment
 * stops the step, which is the red a broken tool should produce. A reading
 * refused only because another run on the head sha is still open is retried
 * (6 tries, 30 s apart); any other UNMEASURED reason is final.
 */
export function buildCiReadingScript(version: string): string {
  return `# A run this workflow did not start can still be in progress when the merge lands:
# ai-review-unmeasured.yml fires on workflow_run and carries the head sha, and no
# merge waits for it. The reading is refused while any run is open, so retry that
# one reason (and only it) before reporting UNMEASURED.
tries=\${CI_READING_TRIES:-6}
n=1
while :; do
  out=$(bunx rungate@${version} ${CI_READING_COMMAND} --pr "$PR" --format markdown)
  if printf '%s\\n' "$out" | grep -Eq '^UNMEASURED — run .* is (queued|in_progress|waiting|pending|requested)' && [ "$n" -lt "$tries" ]; then
    n=$((n + 1))
    sleep "\${CI_READING_SLEEP:-30}"
    continue
  fi
  break
done
printf '%s\\n' "$out" >> "$GITHUB_STEP_SUMMARY"
printf '%s\\n' "$out"
if printf '%s\\n' "$out" | grep -q '^UNMEASURED'; then
  echo "::warning::UNMEASURED — the CI reading for #$PR could not be taken; the reason is in the job summary. This is not zero minutes of CI."
fi
`;
}

export interface CiReadingWorkflowOptions {
  /** The `runs-on:` value, already JSON-quoted by the caller. */
  runsOn: string;
  /** The pinned `actions/checkout` reference. */
  checkout: string;
  /** The pinned `oven-sh/setup-bun` reference. */
  setupBun: string;
  /** The `with:` body of that step, at ten spaces — the project's single bun declaration (#622). */
  setupBunWith: string;
  /** The step's `env:` block, from `setupBunEnv` (#2039). */
  setupBunEnv: string;
  /** The published harness version the step runs through `bunx`. */
  version: string;
}

/** The whole `ci-reading.yml` body. */
export function buildCiReadingWorkflow(opts: CiReadingWorkflowOptions): string {
  const indent = (text: string, pad: string) =>
    text
      .trimEnd()
      .split("\n")
      .map(line => (line === "" ? "" : `${pad}${line}`))
      .join("\n");

  return `# Managed by rungate — do not edit. Customize the ci section of .claude/rungate/config.json.
#
# Writes each merged pull request's CI breakdown — per-check duration, queue
# time, critical path, re-runs and the three spans — to this run's job summary
# (#1046). Nothing is posted to the pull request; \`rungate ${CI_READING_COMMAND} --pr N\`
# prints the same reading on demand. Advisory: a reading never fails the run,
# and an UNMEASURED one is raised as a warning rather than read as zero.
name: CI reading

on:
  # Not \`pull_request\`: that run carries the pull request's head sha and is
  # still in progress while the command reads, and a reading taken with a run
  # in progress is refused. This run carries the base sha, so it is never one
  # of the runs read. Safe because no contributor code runs: the checkout is
  # the base, and the number arrives through env.
  pull_request_target:
    types: [closed]

${lightWorkflowConcurrency({ name: "ci-reading", pr: "pull_request_target" })}
permissions:
  actions: read
  contents: read
  pull-requests: read

jobs:
  ${CI_READING_JOB}:
    if: github.event.pull_request.merged == true
    runs-on: ${opts.runsOn}
    steps:
      # The base, never the head. The checkout is the project's bun declaration.
      - uses: ${opts.checkout}
      - uses: ${opts.setupBun}
        with:
${opts.setupBunWith}
${opts.setupBunEnv}
      - name: Write the CI reading to the job summary
        env:
          GITHUB_TOKEN: \${{ github.token }}
          PR: \${{ github.event.pull_request.number }}
        run: |
${indent(buildCiReadingScript(opts.version), "          ")}
`;
}
