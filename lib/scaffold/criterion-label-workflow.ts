/**
 * `.github/workflows/criterion-label.yml`, generated — #2467.
 *
 * An issue that names no criterion and does not say it serves none is
 * labelled `needs-criterion` when it is filed, gets one comment saying why,
 * and loses the label when an edit answers it (#2020). The daily run re-reads
 * every open issue, so a missed event cannot leave the label stale; it is the
 * backfill.
 *
 * ## Why it is generated
 *
 * `board-conformance`'s `criteria-named` reading and the label are compared
 * (by `/board` and `work-status`), and until #2467 only this repository had
 * the workflow. It was caller-owned and ran `bun scripts/criterion-label.ts`,
 * a path no consumer has, so every consumer read the label at 0 beside a
 * real shortfall — our first consumer, 2026-11-19: `criteria-named` 196 short,
 * label 0.
 *
 * ## It calls the published CLI
 *
 * Like every generated workflow it runs `bunx rungate@<version>`, so
 * `criterion-label` had to be in a published release before this file was
 * (`docs/guides/RELEASING.md`). It shipped in 0.8.36 (#2470).
 *
 * ## On a close, it files the successor
 *
 * #2532, serving SC-2625: when an issue closes, the job runs
 * `criterion-successor` on it, so a criterion whose last open issue closed
 * unticked gets a successor filed in its phase milestone, and nobody touches a
 * label, milestone or body by hand. The label step does not run on a close.
 * The command shipped in 0.8.40 (#2490, #2536).
 *
 * ## An opened or edited issue is placed from its criterion (SC-2832)
 *
 * ADR-035 row 2, #3317: on `opened` and `edited` the job runs
 * `plan-issues --place --issue <N> --write`, which moves that issue alone into
 * the phase milestone its criteria hold, by the decider the push to `specs/`
 * runs. A closed milestone is never a target, a milestone with no phase in its
 * title is never moved, and a phase with no milestone refuses, which turns the
 * job red on purpose: the plan is missing a milestone and `plan-spec` makes it.
 *
 * ## The daily run sweeps, and a filing reaches the board (#2542)
 *
 * The schedule and a by-hand run also run `criterion-successor --sweep`
 * (#2541), so a close whose event this workflow missed still gets its
 * successor within a day.
 *
 * A successor filed with the job's own GITHUB_TOKEN starts no workflow, so
 * `phase-order.yml` never writes its Criteria column or queue label. #2544,
 * the first live successor, got both only because `specs-placed.yml` happened
 * to run seconds later. So a run that files anything runs the same two
 * board-mirror steps itself, as `specs-placed.yml` and `adr-accepted.yml` do
 * after their own filings. A run that files nothing runs neither.
 *
 * ## A dispatched run sweeps only (#2997)
 *
 * `adr-accepted.yml` dispatches this workflow after an automated merge's
 * closes (#2978), because closes made with its own token start no `issues:
 * closed` run here. That run is for the successors those closes left owed. It
 * used to be the daily run, early: the labelling pass over every open issue as
 * well as the sweep, so every automated close bought a full labelling pass,
 * queued behind the others in the `criterion-label-all` group. The labelling
 * step now skips `workflow_dispatch`, so a dispatched run, adr-accepted.yml's
 * or one by hand, runs the sweep alone, and labelling stays on the schedule
 * and the issue events.
 *
 * ## An edit that cannot change a criterion answer takes no runner (#4941)
 *
 * The job carries an `if:` ({@link CRITERION_LABEL_JOB_IF}): a job skipped by its
 * own `if:` takes no runner, where a skipped step still costs a checkout and
 * setup-bun on a consumer whose self-hosted runners carry every workflow. Every
 * event but `edited` runs. An `edited` one runs when the edited title or body held
 * the word `serves` before or after, the one word every reading of the answer
 * contains; the expression language has no regular expression, so an edit inside a
 * body that holds it still runs. A skipped edit leaves the label, and the placement
 * for the same milestone state, as they were; the daily run recovers a stale label
 * but does not place. The concurrency group is per run for a skipped payload
 * ({@link CRITERION_LABEL_CONCURRENCY_GROUP}), so it cancels no pending run.
 */

import { boardProjectRun } from "./board-project-step";
import { UPDATE_BOT_LOGIN } from "../github";

/** The file this module generates, under `.github/workflows/`. */
export const CRITERION_LABEL_WORKFLOW_FILE = "criterion-label.yml";

/** The one job in it. */
export const CRITERION_LABEL_JOB = "criterion-label";

/**
 * #3764, serving SC-2779: the job that starts phase-order.yml after an
 * `edited` event placed an issue. It holds `actions: write` and no board
 * token, and runs no CLI: the Criteria cell is written by phase-order.yml's
 * own token step, a run of default-branch code that adds no card, so a card a
 * maintainer removed stays removed and `RUNGATE_PROJECT_TOKEN` is in no step an
 * `edited` event reaches. The same shape as adr-accepted.yml's dispatch (#2997).
 */
export const CRITERION_LABEL_DISPATCH_JOB = "start-phase-order";

/**
 * #4941: the label job's own `if:`. Any event but `edited` runs. An `edited` one runs
 * only when the field it changed held the word `serves` before or after it (see the
 * comment the job carries); `changes.<field>` is absent for a field not edited, so a
 * payload that names neither a title nor a body edit is skipped.
 */
export const CRITERION_LABEL_RUN_CONDITION =
  "github.event_name != 'issues' || github.event.action != 'edited' || " +
  "(github.event.changes.title && (contains(github.event.issue.title, 'serves') || contains(github.event.changes.title.from, 'serves'))) || " +
  "(github.event.changes.body && (contains(github.event.issue.body, 'serves') || contains(github.event.changes.body.from, 'serves')))";

/** The same condition as the job's `if:` value. */
export const CRITERION_LABEL_JOB_IF = "${{ " + CRITERION_LABEL_RUN_CONDITION + " }}";

/**
 * #4941: the workflow's concurrency group. The group is taken before any job `if:`, so a
 * run whose job is then skipped would still take the group's one pending slot and cancel
 * an earlier pending run that has real work (run A in progress, edit B adds a criterion
 * and waits, edit C changes a status line: C would cancel B, then be skipped). A payload
 * the condition skips gets a group of its own, the run id, so it queues behind nothing
 * and cancels nothing.
 */
export const CRITERION_LABEL_CONCURRENCY_GROUP =
  "criterion-label-${{ (" + CRITERION_LABEL_RUN_CONDITION + ") && (github.event.issue.number || 'all') || github.run_id }}";

/** The caller-owned workflow whose one token step writes every card's Criteria cell. */
export const PHASE_ORDER_WORKFLOW_FILE = "phase-order.yml";

/** Every command the job calls. Each must be registered in `lib/cli-commands.ts`. */
export const CRITERION_LABEL_COMMANDS = ["criterion-label", "plan-issues", "criterion-successor", "board-mirror", "board-id"] as const;

/** The successor steps' ids; the mirror steps read each one's `filed` output. */
export const CRITERION_SUCCESSOR_STEP_ID = "successor";
/** The placement step's id: the queue-label step reads its `moved` output (#3757). */
const PLACEMENT_STEP_ID = "placement";
export const CRITERION_SWEEP_STEP_ID = "sweep";

/**
 * One successor step's script. It keeps the command's own exit code and
 * records `filed=true` when any successor was filed, even if a later one
 * failed: the board then needs its mirror, and the run is still red.
 */
function successorRun(cli: string, args: string): string {
  return [
    "set -euo pipefail",
    'out="$RUNNER_TEMP/criterion-successor.out"',
    "code=0",
    `${cli} criterion-successor ${args} | tee "$out" || code=$?`,
    "if grep -q '^filed #' \"$out\"; then echo \"filed=true\" >> \"$GITHUB_OUTPUT\"; fi",
    'exit "$code"',
  ].join("\n");
}

/**
 * The shell that puts each successor a run filed on the board (#3224).
 *
 * The job files with its own GITHUB_TOKEN, which starts no workflow, so
 * `board-intake.yml` never adds the issue to the board. `board-mirror` writes
 * cells of cards already there, so #3426 got none, and `criteria-field-all`
 * read it one short for good. Adding an item that is already on the board
 * returns the existing item, so a re-run is harmless. The mutation is
 * retried as `board-intake.yml` retries it (#2185); an item still not on the
 * board after three tries is red, never a silent success.
 *
 * The board is resolved by `boardProjectRun`, the same way the next step
 * (`board-mirror`) resolves it, on purpose: the item must be added to the
 * board whose Criteria cell is then written. adr-accepted's `membershipRun`
 * resolves through board-init and `board.id` for a different job; a consumer
 * who sets the variable and `board.id` to different boards is already split
 * between those two jobs, and this step stays with the one it feeds.
 */
function addFiledToBoardRun(): string {
  return addToBoardRun(
    ['out="$RUNNER_TEMP/criterion-successor.out"'],
    `$(sed -n 's/^filed #\\([0-9][0-9]*\\).*/\\1/p' "$out")`,
  );
}

/**
 * #3726: the one issue an `opened` event names, put on the board. `opened`
 * only: board-intake.yml already holds this same token behind `opened`, once
 * per issue; `edited` is repeatable by an author on any issue they filed
 * (and would re-add a card a maintainer removed), so the token never sits
 * behind it, as phase-order.yml's header says. An issue placed by an edit is
 * covered by the `${CRITERION_LABEL_DISPATCH_JOB}` job instead (#3764), which
 * dispatches phase-order.yml.
 * The issue is added before its Criteria cell is written: `board-intake.yml`
 * adds it on the same
 * event in a separate workflow, so nothing orders the two, and `board-mirror`
 * writes only cards already there: a mirror that wins the race writes nothing
 * and exits 0. Adding an item already on the board returns the existing one.
 */
function addPlacedToBoardRun(): string {
  return addToBoardRun([], '"$ISSUE"');
}

/** The board's token, or UNMEASURED: an absent secret must not turn every issue event red (board-intake.yml warns the same way). */
function projectTokenGuard(): string {
  return [
    'if [ -z "$GITHUB_TOKEN" ]; then',
    '  echo "::warning title=Criteria column::UNMEASURED — RUNGATE_PROJECT_TOKEN is not set, so the issue was not put on the board and its Criteria cell was not written."',
    "  exit 0",
    "fi",
  ].join("\n");
}

/** `prelude` sets whatever `ids` reads; `ids` is the shell word list of issue numbers to add. */
function addToBoardRun(prelude: string[], ids: string): string {
  return [
    ...prelude,
    "failed=0",
    `for n in ${ids}; do`,
    // The node id is read with the job's own token: the board's token is a
    // project token and may not read this repository's issues.
    '  content=$(GH_TOKEN="$READ_TOKEN" gh api "repos/$GITHUB_REPOSITORY/issues/$n" --jq .node_id) || content=""',
    '  if [ -z "$content" ]; then',
    '    echo "::error title=Criteria column::could not read the node id of #$n, so it is NOT on the board." >&2',
    "    failed=1",
    "    continue",
    "  fi",
    '  item=""',
    "  for attempt in 1 2 3; do",
    "    item=$(gh api graphql -f project=\"$project\" -f content=\"$content\" -f query='",
    "      mutation($project: ID!, $content: ID!) {",
    "        addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } }",
    "      }' --jq '.data.addProjectV2ItemById.item.id') || item=\"\"",
    '    if [ -n "$item" ] && [ "$item" != "null" ]; then break; fi',
    '    item=""',
    "    sleep $(( attempt * 2 ))",
    "  done",
    '  if [ -z "$item" ]; then',
    '    echo "::error title=Criteria column::addProjectV2ItemById gave no item for #$n after 3 attempts, so it is NOT on the board and its Criteria cell cannot be written." >&2',
    "    failed=1",
    "    continue",
    "  fi",
    '  echo "added #$n to the board"',
    "done",
    '[ "$failed" = 0 ] || exit 1',
  ].join("\n");
}

/** Once a day, off the hour so it does not queue behind every other scheduled job. */
export const CRITERION_LABEL_CRON = "41 6 * * *";

export interface CriterionLabelWorkflowOptions {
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
}

/** The whole `criterion-label.yml` body. */
export function buildCriterionLabelWorkflow(opts: CriterionLabelWorkflowOptions): string {
  const cli = `bunx rungate@${opts.version}`;
  const indent = (script: string) => script.split("\n").map(l => (l === "" ? "" : `          ${l}`)).join("\n");
  const filed = `steps.${CRITERION_SUCCESSOR_STEP_ID}.outputs.filed == 'true' || steps.${CRITERION_SWEEP_STEP_ID}.outputs.filed == 'true'`;
  return `# Managed by rungate — do not edit the generated job.
#
# #2020, generated since #2467: an issue that names no criterion and does not
# say it serves none is labelled needs-criterion when it is filed, told why
# once, and unlabelled when an edit answers it. The daily run re-reads every
# open issue. When an issue closes, a criterion it leaves owed by nobody gets a
# successor (#2532); the daily run sweeps for any a missed event left, and a
# run that files one writes the board's Criteria column and queue label itself
# (#2542). A dispatched run sweeps only: adr-accepted.yml dispatches one after
# an automated merge's closes, and labelling every open issue is not its job
# (#2997).
name: Criterion label

on:
  issues:
    types: [opened, edited, reopened, closed]
  schedule:
    - cron: "${CRITERION_LABEL_CRON}"
  workflow_dispatch:

permissions:
  contents: read
  # The label and the one comment, a successor issue, and its queue label.
  issues: write

# One run per issue at a time; the daily sweep has its own group. #4941: an edit
# the job's \`if:\` skips gets a group of its own (its run id), so it cannot cancel
# the pending run of an earlier edit that has work to do.
concurrency:
  group: ${CRITERION_LABEL_CONCURRENCY_GROUP}
  cancel-in-progress: false

jobs:
  ${CRITERION_LABEL_JOB}:
    # #4941: an \`edited\` event takes a runner only when the edit touched text that
    # can carry a criterion answer. A job skipped by its \`if:\` takes no runner,
    # where a step skipped inside it costs a checkout and setup-bun first. The
    # answer is read from the declaration (\`serves no criterion\`, title and body)
    # and two body forms, a \`## Criteria this serves\` section and a line that
    # begins \`Serves\` or \`It serves\`: all contain the word, which \`contains\`
    # finds in any letter case. An edit whose before and after of the edited field
    # never hold it leaves the label and, for the same milestone state, the
    # placement as they were. An expression has no regular expression, so an edit to
    # a body that holds the word runs. \`closed\` stays for the successor. The daily
    # run recovers a label a skipped edit left stale; it does not place an issue.
    if: ${CRITERION_LABEL_JOB_IF}
    runs-on: ${opts.runsOn}
    # #3764: whether the placement step moved the issue, for the job below.
    outputs:
      moved: \${{ steps.${PLACEMENT_STEP_ID}.outputs.moved }}
    steps:
      - uses: ${opts.checkout}
      - uses: ${opts.setupBun}
        with:
${opts.setupBunWith}
${opts.setupBunEnv}
      # The issue number and the event name go through env:, never into the
      # script text. The title and body are written by whoever opened the
      # issue, so they are read through the API and never interpolated here.
      # Not on a dispatch, which sweeps only (#2997): the schedule re-reads
      # every open issue, and an issue event labels its own.
      - name: Label issues that name no criterion
        if: github.event_name != 'workflow_dispatch' && github.event.action != 'closed'
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          ISSUE: \${{ github.event.issue.number }}
          ACTION: \${{ github.event.action }}
        run: |
          set -euo pipefail
          args=(--repo "$GITHUB_REPOSITORY" --write)
          if [ -n "\${ISSUE}" ]; then
            args+=(--issue "$ISSUE")
            if [ "$ACTION" = "opened" ]; then args+=(--comment); fi
          fi
          ${cli} criterion-label "\${args[@]}"

      # SC-2832 (ADR-035 row 2): the issue this event names is placed in the
      # phase milestone its criteria hold. That issue alone: another issue that
      # would refuse never stops it. A phase with no milestone refuses, and the
      # job goes red on purpose.
      - name: Place the issue in its criterion's phase
        id: ${PLACEMENT_STEP_ID}
        if: github.event_name == 'issues' && (github.event.action == 'opened' || github.event.action == 'edited')
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          ISSUE: \${{ github.event.issue.number }}
        run: |
          set -euo pipefail
          # The pinned release may predate \`--issue\`: say so as UNMEASURED
          # rather than failing every opened or edited issue (#3346 review).
          if ! ${cli} plan-issues --help 2>&1 | grep -q -e '--issue'; then
            echo "::warning title=Issue placement UNMEASURED::the pinned rungate release has no 'plan-issues --place --issue'; issue #$ISSUE was not placed. Bump the pin to a release that carries it."
            exit 0
          fi
          # The output is kept so the run can tell a placement that moved the
          # issue (a \`placed\` line) from one that moved nothing (#3757). The
          # command's own exit code stays the step's.
          out="$RUNNER_TEMP/placement.out"
          rc=0
          ${cli} plan-issues --place --issue "$ISSUE" --repo "$GITHUB_REPOSITORY" --write | tee "$out" || rc=$?
          if grep -q '^  placed ' "$out"; then echo "moved=true" >> "$GITHUB_OUTPUT"; fi
          exit "$rc"

      # #3757 (SC-2777): the milestone that step wrote used the job's own token,
      # which fires no \`milestoned\` event, so phase-order.yml never ran
      # \`board-mirror --queue-label\` for the issue and it sat in a phase
      # milestone with no queue label, short on the F1 reading. A run whose
      # placement moved nothing writes no label. The label is an issue write
      # the job's \`issues: write\` covers: no board token, so nothing here
      # puts the board's token behind a repeatable \`edited\` event.
      - name: Queue label on the issue just placed
        if: \${{ !cancelled() && steps.${PLACEMENT_STEP_ID}.outputs.moved == 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: ${cli} board-mirror --queue-label --repo "$GITHUB_REPOSITORY" --write

      # #2532: a criterion this close left unticked and named by no open issue
      # gets one successor, in its phase milestone. A second run files none.
      - name: File a successor for each criterion the closed issue left owed
        id: ${CRITERION_SUCCESSOR_STEP_ID}
        if: github.event_name == 'issues' && github.event.action == 'closed'
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          ISSUE: \${{ github.event.issue.number }}
        run: |
${indent(successorRun(cli, '--issue "$ISSUE" --repo "$GITHUB_REPOSITORY" --write'))}

      # #2542: a close whose event this workflow missed still gets its
      # successor, on the next daily run or a run by hand (#2541).
      - name: File a successor for every criterion a missed close left owed
        id: ${CRITERION_SWEEP_STEP_ID}
        if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
${indent(successorRun(cli, '--sweep --repo "$GITHUB_REPOSITORY" --write'))}

      # #2542: an issue the job's own token filed starts no workflow, so
      # phase-order.yml never sees it. The two board-mirror steps it would
      # have run, run here, only after a filing.
      - name: Queue label on the filed successors
        if: \${{ !cancelled() && (${filed}) }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: ${cli} board-mirror --queue-label --repo "$GITHUB_REPOSITORY" --write

      # #3224: those successors are on no board either, because board-intake.yml
      # starts on an issue event this token does not make. The mirror below only
      # writes cards that exist, so each filed one is added first.
      - name: Put the filed successors on the board
        if: \${{ !cancelled() && (${filed}) }}
        env:
          GITHUB_TOKEN: \${{ secrets.RUNGATE_PROJECT_TOKEN }}
          READ_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          PROJECT_ID: \${{ vars.RUNGATE_PROJECT_ID }}
        run: |
${indent(boardProjectRun(cli, "Criteria column", addFiledToBoardRun()))}

      - name: Criteria column on the board
        if: \${{ !cancelled() && (${filed}) }}
        env:
          GITHUB_TOKEN: \${{ secrets.RUNGATE_PROJECT_TOKEN }}
          PROJECT_ID: \${{ vars.RUNGATE_PROJECT_ID }}
        run: |
${indent(boardProjectRun(cli, "Criteria column", `${cli} board-mirror --project "$project" --write`))}

      # #3726 (SC-2779): the milestone the placement step wrote used the job's
      # own token, which fires no \`milestoned\` event, so phase-order.yml never
      # ran for it and the issue's Criteria cell stayed empty until a person
      # edited a milestone. For an issue an \`opened\` event milestoned, the
      # cell is written here, in that run; an issue an \`edited\` event placed
      # is covered by the ${CRITERION_LABEL_DISPATCH_JOB} job below, which
      # starts ${PHASE_ORDER_WORKFLOW_FILE} (#3764), so the board's token
      # stays out of every step an \`edited\` event reaches. After a refused placement too: the issue
      # is still on the board, and its cell does not depend on its milestone. The issue is put
      # on the board first: board-intake.yml does it on the same event, in a
      # separate workflow, and the mirror writes only cards already there.
      - name: Put the issue just placed on the board
        if: \${{ !cancelled() && github.event_name == 'issues' && github.event.action == 'opened' && github.event.issue.user.login != '${UPDATE_BOT_LOGIN}' }}
        env:
          GITHUB_TOKEN: \${{ secrets.RUNGATE_PROJECT_TOKEN }}
          READ_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          PROJECT_ID: \${{ vars.RUNGATE_PROJECT_ID }}
          ISSUE: \${{ github.event.issue.number }}
        run: |
${indent(`${projectTokenGuard()}\n${boardProjectRun(cli, "Criteria column", addPlacedToBoardRun())}`)}

      - name: Criteria column on the issue just placed
        if: \${{ !cancelled() && github.event_name == 'issues' && github.event.action == 'opened' && github.event.issue.user.login != '${UPDATE_BOT_LOGIN}' }}
        env:
          GITHUB_TOKEN: \${{ secrets.RUNGATE_PROJECT_TOKEN }}
          PROJECT_ID: \${{ vars.RUNGATE_PROJECT_ID }}
        run: |
${indent(`${projectTokenGuard()}\n${boardProjectRun(cli, "Criteria column", `${cli} board-mirror --project "$project" --write`)}`)}

  # #3764 (SC-2779): an issue an \`edited\` event placed got its milestone from
  # this workflow's own token, so no \`milestoned\` event ran ${PHASE_ORDER_WORKFLOW_FILE} and its
  # Criteria cell stayed empty. This starts that run. The job holds
  # actions: write and no board token, and runs no CLI: ${PHASE_ORDER_WORKFLOW_FILE}'s own
  # token step writes the cell, adds no card (a card a maintainer removed
  # stays removed) and is one idempotent run of default-branch code. It starts only
  # for an issue whose author has repository access: an author without any can edit
  # the body, and that must not start a run that holds the board token (the rule
  # ${PHASE_ORDER_WORKFLOW_FILE} states for itself). Such an issue gets its cell at the next
  # milestone event instead.
  ${CRITERION_LABEL_DISPATCH_JOB}:
    needs: ${CRITERION_LABEL_JOB}
    if: \${{ !cancelled() && github.event_name == 'issues' && github.event.action == 'edited' && needs.${CRITERION_LABEL_JOB}.outputs.moved == 'true' && contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.issue.author_association) }}
    runs-on: ${opts.runsOn}
    permissions:
      actions: write
    steps:
      - name: Start ${PHASE_ORDER_WORKFLOW_FILE}, so the issue just placed gets its Criteria cell
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          REF: \${{ github.event.repository.default_branch }}
        run: |
          if ! gh workflow run ${PHASE_ORDER_WORKFLOW_FILE} --repo "$GITHUB_REPOSITORY" --ref "$REF"; then
            echo "::warning title=Criteria cell not started::${PHASE_ORDER_WORKFLOW_FILE} could not be dispatched, so the issue just placed has no Criteria cell until a milestone is next edited"
          fi
`;
}
