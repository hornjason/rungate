/**
 * `.github/workflows/specs-placed.yml`, generated — SC-2780, ADR-018 Decision 1.
 *
 * A push to main that changes `specs/` runs every opted-in family through the
 * engine with no command typed by hand: milestones from each family's
 * placement table, each open issue moved into the phase its criteria hold,
 * the links accepted plans declare (never phase order, ADR-021), the queue
 * label, and the board's Criteria column.
 *
 * ## The families are read at RUN time, from the specs
 *
 * `rungate plan-issues --families` prints the opted-in families, one
 * `<prefix><TAB><spec>` line each. It is the same reading `plan-issues
 * --place` takes, so the loop and the placement never disagree about which
 * specs are on the board, and a newly opted-in spec needs no re-scaffold.
 * A spec whose `board:` block or placement table cannot be read makes that
 * command refuse, so the run goes red by name instead of skipping the spec.
 *
 * ## The order is the one each step needs
 *
 *   plan-spec      per family, so every phase has its milestone
 *   plan-issues    --place, so issues sit in the phase their criteria hold
 *   plan-deps      per family, so the links follow the issues' NEW milestones
 *   board-mirror   --queue-label, because a milestone set by GITHUB_TOKEN
 *                  fires no `milestoned` event, so phase-order.yml never sees it
 *   board-mirror   the Criteria column on the board
 *
 * Placing before `plan-deps` is ADR-019 Decision 2: #1722's links follow its
 * move into Phase 10 in the same run.
 *
 * ## It never writes while an earlier ADR placement is running
 *
 * One merge often changes both `specs/` and an ADR, which fires this and
 * `adr-accepted.yml` together, and both write milestones and links (ADR-018,
 * "Not decided here"). A shared `concurrency:` group would serialise them
 * but cancels whatever is pending behind the running run. A cancelled
 * `adr-accepted` run is an accepted ADR whose plan is never placed, with
 * nothing saying so. So this workflow keeps a group of its own, which only
 * cancels its own pending runs, and each of those re-reads the whole tree.
 * Its first step then waits until no `adr-accepted` run created before it is
 * still unfinished.
 *
 * ## It calls the published CLI
 *
 * Like every generated workflow it runs `bunx rungate@<version>`, so the
 * commands it calls must be in a published release before this file is
 * (`docs/guides/RELEASING.md`, "A command a generated workflow calls ships
 * BEFORE the workflow that calls it"). `--families` and `--place` shipped in
 * 0.8.26.
 *
 * ## A merge made by automation runs it too
 *
 * A merge made with GITHUB_TOKEN starts no push run, so with
 * `board.mergeWorkflow` set this also runs when that workflow completes, as
 * `adr-accepted.yml` does (ADR-022, #2862). It runs the same steps, behind
 * the merge-trigger block `adr-accepted.yml` uses ({@link buildMergeTriggerBlock})
 * plus one more question, asked of `rungate specs-changed` (#2877): a
 * completion skips everything when main has not moved since this workflow
 * last succeeded, or when it moved and no file under specs/ changed, as the
 * push trigger's path filter would. Any other runs the full placement, which
 * is idempotent. The wait for an earlier ADR
 * placement runs on both events, because a bot merge starts both workflows.
 * The command is a TypeScript reading and needs bun, so a merge-triggered file
 * sets bun up and fetches the package, with no token, before the gate's second
 * step. Unset, the file is exactly the push-only one.
 */

import { SPECS_PATH_FILTER } from "../../scripts/specs-changed";
import { ADR_ACCEPTED_WORKFLOW_FILE, buildFamilyLoop, buildMergeTriggerBlock } from "./adr-accepted-workflow";

// The loop moved to adr-accepted-workflow.ts (#2895): both generators write it, and
// this module already imports that one, so the shared code lives there.
export { buildFamilyLoop };
import { boardProjectRun } from "./board-project-step";

/** The file this module generates, under `.github/workflows/`. */
export const SPECS_PLACED_WORKFLOW_FILE = "specs-placed.yml";

/** The one job in it. */
export const SPECS_PLACED_JOB = "run-the-engine";

/**
 * Every command the job calls, in run order. Each must be registered in
 * `lib/cli-commands.ts`, or the workflow calls a command `bin/rungate.ts`
 * refuses (#675's defect).
 */
export const SPECS_PLACED_COMMANDS = ["plan-issues", "plan-spec", "plan-deps", "board-mirror"] as const;

/** Its own group: it cancels only its own pending runs, each of which re-reads the tree. */
export const SPECS_PLACED_GROUP = "specs-placed";

/**
 * The clause that hangs every step after the gate off `specs-changed`'s answer
 * too (#2877). The command's step writes `go`, and a step that did not run
 * writes nothing, so a push run (no such step) reads empty and is not skipped.
 */
export const SPECS_STEP_SKIP = "steps.specs.outputs.go != 'false'";

/**
 * The `specs-changed` step's script (#2877). The command prints `go`, `skip` or
 * `UNMEASURED` with a reason; only `skip` ends the run, so a command that could
 * not run, or could not answer, runs the full placement, which is idempotent.
 */
export const SPECS_CHANGED_STEP = (cli: string): readonly string[] => [
  `verdict=$(${cli} specs-changed --last "$LAST" --main "$MAIN" --repo "$GITHUB_REPOSITORY") || verdict="UNMEASURED: specs-changed did not run"`,
  `echo "$verdict"`,
  `case "$verdict" in`,
  `  skip:*) echo "go=false" >> "$GITHUB_OUTPUT" ;;`,
  `  *) echo "go=true" >> "$GITHUB_OUTPUT" ;;`,
  `esac`,
];

/**
 * How long the first step waits for an earlier ADR placement, in minutes of
 * wall clock (#5023). It was 90 polls of 20 s, and a poll's read of the whole
 * run history took minutes in a repository with thousands of runs, so the
 * poll count bounded nothing: one wait held a runner for 80 minutes.
 */
export const WAIT_MINUTES = 30;

/** The pause between two polls, in seconds; the last one is cut to the time left. */
export const WAIT_POLL_SECONDS = 20;

export interface SpecsPlacedWorkflowOptions {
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
  /** The published harness version every step runs through `bunx`. */
  version: string;
  /** `board.mergeWorkflow`, read through `readBoardInputs` (#2862); null emits the push-only file. */
  mergeWorkflow: string | null;
}

/**
 * The wait step's script. The GitHub API lists the ADR workflow's runs; any
 * not yet `completed` that was created before this run, OR that runs on this
 * run's own commit, is waited for. The commit is what catches the merge that
 * starts both workflows in the same second (#2464): a strict `created_at <`
 * let that pair through, and `plan-issues --place` ran before the ADR's
 * issues existed. A later run from ANOTHER push is still not waited for, and
 * adr-accepted.yml has no wait of its own, so the two cannot wait on each
 * other.
 * #5023: each poll reads only the unfinished runs, one `status=` read per
 * unfinished status, never the history, so a poll costs a few REST calls
 * however many runs the workflow has (aCC: 5,370 runs, ~54 pages a poll). A
 * filtered read still pages, so more than 100 unfinished runs are all seen.
 * The reads go requested, pending, waiting, queued, in_progress: a run only moves toward
 * the later ones or to completed, so one that changes status between two
 * reads is read again and never missed (the reverse order could miss it).
 * The wait ends at a deadline taken from the clock when the step starts,
 * whatever each read costs, and a sleep is cut to the time left. A list it
 * cannot read fails the step, through `set -e`, rather than reading as "none
 * unfinished". The step holds a runner while it waits, and the placement it
 * waits for may need a runner of the same label, so the error says so.
 */
export function buildWaitScript(): string {
  return `set -euo pipefail
mine=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" --jq .created_at)
started=$(date +%s)
deadline=$((started + ${WAIT_MINUTES} * 60))
poll=0
while :; do
  poll=$((poll + 1))
  earlier=""
  for status in requested pending waiting queued in_progress; do
    ids=$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/workflows/${ADR_ACCEPTED_WORKFLOW_FILE}/runs?status=$status&per_page=100" --jq ".workflow_runs[] | select(.status != \\"completed\\" and (.created_at < \\"$mine\\" or .head_sha == \\"$GITHUB_SHA\\")) | .id" | paste -sd ' ' -)
    earlier="$earlier $ids"
  done
  earlier=$(printf '%s\\n' $earlier | sort -un | paste -sd ' ' -)
  if [ -z "$earlier" ]; then
    echo "No earlier ${ADR_ACCEPTED_WORKFLOW_FILE} run is unfinished; going ahead."
    exit 0
  fi
  now=$(date +%s)
  if [ "$now" -ge "$deadline" ]; then
    echo "::error::${ADR_ACCEPTED_WORKFLOW_FILE} run(s) $earlier are still unfinished after $(((now - started) / 60)) minutes, so this run wrote nothing rather than write the board beside them. This wait held a runner of this job's label the whole time, so a placement queued for the same label may have been waiting behind it. Re-run it once they finish."
    exit 1
  fi
  echo "Waiting for ${ADR_ACCEPTED_WORKFLOW_FILE} run(s) $earlier to finish (poll $poll, $(((now - started) / 60)) of ${WAIT_MINUTES} minutes)."
  left=$((deadline - now))
  if [ "$left" -gt ${WAIT_POLL_SECONDS} ]; then left=${WAIT_POLL_SECONDS}; fi
  sleep "$left"
done`;
}

/** The whole `specs-placed.yml` body. */
export function buildSpecsPlacedWorkflow(opts: SpecsPlacedWorkflowOptions): string {
  const cli = `bunx rungate@${opts.version}`;
  const indent = (script: string) => script.split("\n").map(l => (l === "" ? "" : `          ${l}`)).join("\n");
  const milestones = buildFamilyLoop(
    opts.version,
    c => `${c} plan-spec "$spec" --repo "$GITHUB_REPOSITORY" --prefix "$prefix" --write`,
    "plan-spec",
  );
  const links = buildFamilyLoop(
    opts.version,
    c => `${c} plan-deps --repo "$GITHUB_REPOSITORY" --milestone-prefix "$prefix" --write`,
    "plan-deps",
  );
  // #2862: the block both generators share (#2877). Its gate also writes the
  // two heads, which `specs-changed` takes, and every later step waits on that
  // command's answer as well as the gate's.
  const merged = buildMergeTriggerBlock({
    mergeWorkflow: opts.mergeWorkflow,
    workflowFile: SPECS_PLACED_WORKFLOW_FILE,
    triggerComment: [
      "#2862 (ADR-022): a merge the named workflow makes with GITHUB_TOKEN starts",
      "no push run, and a workflow_run event is created even then. Its gate step",
      "skips a completion when nothing under specs/ changed since the last success.",
    ],
    gateExtra: [`echo "main=$main" >> "$GITHUB_OUTPUT"`, `echo "last=$last" >> "$GITHUB_OUTPUT"`],
    stepConditions: [SPECS_STEP_SKIP],
  });
  const { name: mergeName, warning: mergeWarning, trigger: mergeTrigger, stepIf } = merged;
  const gateStep = mergeName === null ? "" : `${merged.gateStep}\n`;
  // The gate's own condition, for the steps that run before the command has answered.
  const gateIf = mergeName === null ? "" : `
        if: \${{ steps.merged.outputs.go != 'false' }}`;
  // On a merge-triggered run the command needs bun, so bun is set up here, once,
  // before the wait; a push-only file keeps the order it always had.
  const setupBun = `      - uses: ${opts.setupBun}${mergeName === null ? stepIf : gateIf}
        with:
${opts.setupBunWith}
${opts.setupBunEnv}`;
  // setup-bun reads .bun-version, so on a merge-triggered run the checkout
  // comes first (review finding on #3383).
  const earlyCheckout = `      - uses: ${opts.checkout}${gateIf}`;
  const specsStep =
    mergeName === null
      ? ""
      : `
      # No token: the package is fetched before any step that holds one.
      - name: Fetch rungate before any step holds a token${gateIf}
        run: ${cli} --version

      - id: specs
        name: Did anything under specs/ change?
        if: \${{ github.event_name == 'workflow_run' && steps.merged.outputs.go != 'false' }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          LAST: \${{ steps.merged.outputs.last }}
          MAIN: \${{ steps.merged.outputs.main }}
        run: |
${indent(SPECS_CHANGED_STEP(cli).join("\n"))}
`;

  return `# Managed by rungate — do not edit. Opt a spec in with
# board: { scope: active, prefix: <Name> } in its frontmatter and give it a
# placement table; nothing here names a spec.
#
# SC-2780 (ADR-018 Decision 1): a push to main that changes specs/ runs every
# opted-in family through the engine, with no command typed by hand. A person
# can also start it (#3211): a dispatched run does everything, skipping no gate.
#
#   plan-issues --families   which specs are on the board, read at run time
#   plan-spec                each family's milestones
#   plan-issues --place      each open issue into the phase its criteria hold
#   plan-deps                each family's declared links, after the moves
#   board-mirror             the queue label, then the Criteria column
#
# Every command is idempotent, so a re-run writes only what is missing.
#
# CREDENTIALS, SPLIT BY STEP. Issue, milestone, label and link writes use the
# job's own GITHUB_TOKEN. RUNGATE_PROJECT_TOKEN reaches only the board step.
name: Specs changed — run every opted-in family through the engine

on:
  push:
    branches: [main]
    paths: [${JSON.stringify(SPECS_PATH_FILTER)}]
  # #3211: a person starts it from the Actions tab, or \`gh workflow run ${SPECS_PLACED_WORKFLOW_FILE}\`.
  # When the board needs the engine and nothing can merge, no push touches
  # specs/ and the engine never runs. A dispatch runs everything: where a merge
  # gate and a did-specs-change question exist, they ask only a workflow_run.
  # A dispatch from any ref but main goes red at its first step, as the push trigger is main-only.
  workflow_dispatch:${mergeTrigger}

permissions:
  contents: read
  # Milestones, issues, labels and blocked-by links.
  issues: write
  # The wait step lists adr-accepted.yml's runs.
  actions: read

# Its own group, never adr-accepted's: a shared group cancels the run pending
# behind the running one, and a cancelled adr-accepted run is a plan that is
# never placed. The wait step below keeps the two from writing at once.
concurrency:
  # A refused off-main dispatch gets its own group, so it cannot cancel main's pending run.
  group: ${SPECS_PLACED_GROUP}${'${{ github.event_name == \'workflow_dispatch\' && github.ref != \'refs/heads/main\' && format(\'-{0}\', github.ref) || \'\' }}'}
  cancel-in-progress: false

jobs:
  ${SPECS_PLACED_JOB}:
    runs-on: ${opts.runsOn}
    steps:
      # Red, never skipped: a skipped job reads as success. Every later step needs
      # an earlier one to have succeeded or reads steps.families.outputs, which a
      # skipped step leaves empty, so nothing below runs after this fails.
      - name: Refuse a hand start from any ref but main
        if: \${{ github.event_name == 'workflow_dispatch' && github.ref != 'refs/heads/main' }}
        run: |
          echo "::error::specs-placed runs from main only; this was started from $GITHUB_REF"
          exit 1${gateStep}${mergeName === null ? "" : `${earlyCheckout}\n${setupBun}\n`}${specsStep}
      - name: Wait for an earlier ADR placement to finish${stepIf}
        env:
          GH_TOKEN: \${{ github.token }}
        run: |${mergeWarning}
${indent(buildWaitScript())}

${mergeName === null ? `      - uses: ${opts.checkout}${stepIf}\n${setupBun}` : "      # (checkout and bun were set up above, before the specs-changed question)"}
      # No token: the package is fetched before any step that holds one.
      - id: families${stepIf}
        name: Which specs are on the board?
        run: |
          ${cli} plan-issues --families > families.tsv
          echo "Opted-in families:"
          cat families.tsv
          if [ -s families.tsv ]; then echo "any=true" >> "$GITHUB_OUTPUT"; else echo "any=false" >> "$GITHUB_OUTPUT"; fi

      - name: Milestones from each family's placement table
        if: steps.families.outputs.any == 'true'
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
${indent(milestones)}

      - name: Each open issue into the phase its criteria hold
        if: steps.families.outputs.any == 'true'
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: ${cli} plan-issues --place --repo "$GITHUB_REPOSITORY" --write

      # \`!cancelled()\`: each of these reads the whole tracker and writes only
      # what is missing, so it never depends on an earlier step succeeding
      # (#2239). The run is still red when one of those failed.
      - name: Phase-order links for each family
        if: \${{ !cancelled() && steps.families.outputs.any == 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
${indent(links)}

      - name: Queue label on every opted-in family's phase issue
        if: \${{ !cancelled() && steps.families.outputs.any == 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: ${cli} board-mirror --queue-label --repo "$GITHUB_REPOSITORY" --write

      - name: Criteria column on the board
        if: \${{ !cancelled() && steps.families.outputs.any == 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.RUNGATE_PROJECT_TOKEN }}
          PROJECT_ID: \${{ vars.RUNGATE_PROJECT_ID }}
        run: |
${indent(boardProjectRun(cli, "Criteria column", `${cli} board-mirror --project "$project" --write`))}
`;
}
