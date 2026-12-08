/**
 * `.github/workflows/adr-accepted.yml`, generated — #2046, ADR-014 row 3,
 * SC-2744.
 *
 * Merging an ADR whose status changes to accepted places its plan on the board
 * with no command typed by hand (SC-2738, ADR-013 rule 9 step 3); a merged
 * `docs/plans/*.md` holding a decomposition table is filed the same way
 * (#4102). The file was
 * hand-written and caller-owned, and it ran `bun scripts/…` — paths a consumer
 * does not have. Rule 9 is every consumer's process, so the scaffold now
 * writes it, and this repository's copy is the generated one (ADR-014
 * decision 1).
 *
 * ## It calls the published CLI
 *
 * A consumer has `node_modules/rungate`, not `scripts/` (ADR-014 decision 2),
 * so every step runs `bunx rungate@<version> <command>`, at the generating
 * version — the same reading every other `bunx` pin takes.
 *
 * ## The engine's spec and family are read at scaffold time
 *
 * The hand-written file read `board.engineSpec` and `board.milestonePrefix`
 * at run time by importing `./lib/config-readers`, which a consumer does not
 * have either. They are read here instead, through the one loader, and
 * written into the job's `env:`. A config change is a re-scaffold, and the
 * workflow drift check sees a committed file that no longer matches.
 *
 * A value that is unset, or one that would be read as something other than
 * itself — a newline, or an Actions expression — is not written. The
 * acceptance step then refuses UNMEASURED, naming the key and why: a skipped
 * step reads as satisfied, and a missing family is not "nothing to place".
 */
import { boardProjectRun } from "./board-project-step";
import { NO_BOARD_REFUSAL } from "./board-ready-workflow";
import { CRITERION_LABEL_WORKFLOW_FILE } from "./criterion-label-workflow";

/** The file this module generates, under `.github/workflows/`. */
export const ADR_ACCEPTED_WORKFLOW_FILE = "adr-accepted.yml";

/** The job that places the plan, and on a merge-triggered run closes what the merge declared. */
export const ADR_ACCEPTED_JOB = "place-the-plan";

/**
 * The job that dispatches criterion-label.yml after those closes, written only
 * with a merge workflow named. The one job holding `actions: write` (#2997).
 */
export const ADR_ACCEPTED_DISPATCH_JOB = "start-successor-sweep";

/**
 * The six commands, in the order each needs the one before it, after the
 * acceptance read (`plan-issues --accepted-since`). Each must be registered in
 * `lib/cli-commands.ts`, or the workflow calls a command `bin/rungate.ts`
 * refuses (#675's defect).
 */
export const ADR_ACCEPTED_COMMANDS = ["plan-issues", "plan-spec", "plan-deps", "board-init", "board-mirror", "board-ready"] as const;

/**
 * The step that puts every open issue the board lacks on it, the plan's own
 * included (#3202).
 */
export const MEMBERSHIP_STEP = "Put every open issue the board lacks on it";

/**
 * The membership step's script (#3202). board-init acts on the config's
 * `board.id`, so that is what is read first, through board-id, and its
 * no-board refusal ends the step with a warning. `boardProjectRun` is not used:
 * it lets the RUNGATE_PROJECT_ID variable stand for the board, and board-init
 * never reads the variable, so with only the variable set it would look for a
 * board by title and make one.
 */
export function membershipRun(cli: string): string {
  return [
    'err="$RUNNER_TEMP/board-id.stderr"',
    "code=0",
    `${cli} board-id >/dev/null 2>"$err" || code=$?`,
    `cat "$err" >&2`,
    `if [ "$code" -ne 0 ] && grep -q '^${NO_BOARD_REFUSAL}' "$err"; then`,
    `  echo "::warning title=Board membership::UNMEASURED — no board.id in the rungate config, so no issue was put on the board. board-init reads board.id only, never the RUNGATE_PROJECT_ID variable. Set board.id and this runs."`,
    "  exit 0",
    "fi",
    `[ "$code" -eq 0 ] || exit "$code"`,
    `${cli} board-init --repo "$GITHUB_REPOSITORY" --write`,
  ].join("\n");
}

/** One engine input as the generator will write it, or why it will not. */
export type BoardInput = { value: string } | { value: null; why: string };

/**
 * Whether `raw` can be written into the job's `env:` as itself. A newline
 * could forge a second key wherever a step echoes it, and `${{` is evaluated
 * by Actions before the shell sees it — either way the step would read
 * something the config does not say.
 */
export function boardInput(key: string, raw: string | null): BoardInput {
  if (raw === null) return { value: null, why: `board.${key} is not set` };
  if (/[\r\n]/.test(raw)) return { value: null, why: `board.${key} contains a newline` };
  if (raw.includes("${{")) return { value: null, why: `board.${key} contains an Actions expression marker, a dollar sign and two braces` };
  return { value: raw };
}

export interface AdrAcceptedWorkflowOptions {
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
  /** `board.engineSpec`, read through `readBoardInputs`. */
  engineSpec: string | null;
  /** `board.milestonePrefix`, read through `readBoardInputs`. */
  milestonePrefix: string | null;
  /**
   * `board.mergeWorkflow`, read through `readBoardInputs` (ADR-022, SC-2787).
   * Null emits exactly the push-only workflow; a name adds the
   * `workflow_run` trigger and the range read that goes with it.
   */
  mergeWorkflow: string | null;
}

/**
 * The first step's script on a merge-triggered run (#2842). The merge
 * workflow completes about three times a push in a consumer, and each run did
 * a full-depth checkout and set up bun before anything asked whether it had
 * merged. This decides `go` first, from one reading: whether the default
 * branch's head differs from the head of this workflow's newest successful
 * run, so that something reached main since the last placement.
 *
 * It reads nothing else, on purpose (review round 1 of #2847). A skipped run
 * still concludes success, and its head becomes the next run's range base
 * (`--accepted-since-last-run`). So any skip while main has moved hides
 * every merge in between. The triggering run's conclusion is not evidence
 * either: a merge lands, then a later step fails, and the run concludes
 * `failure` with the merge on main. Nor is a fork's head: the job runs this
 * repository's own workflow file, and the board step's actor check is the
 * gate on who may write the board. Only "main has not moved" is safe to
 * skip, because a success at that head moves the base nowhere.
 *
 * A reading the API could not give is not "nothing merged": `go` stays
 * true and the run does today's full work, which is idempotent.
 *
 * `specs-placed.yml` gates its own merge-triggered runs with it too, reading
 * its own runs, and adds `extra`: whether anything under specs/ changed (#2862).
 */
export function buildMergedGateScript(workflowFile: string = ADR_ACCEPTED_WORKFLOW_FILE, extra: readonly string[] = []): string {
  return [
    `go=true`,
    `main=$(gh api "repos/$GITHUB_REPOSITORY/commits/$GITHUB_REF_NAME" --jq .sha) || main=""`,
    `last=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/${workflowFile}/runs?status=success&per_page=1" --jq '.workflow_runs[0].head_sha // ""') || last=""`,
    `if [ -z "$main" ]; then`,
    `  echo "::notice::The head of $GITHUB_REF_NAME could not be read, so whether anything merged is UNMEASURED; running the full placement."`,
    `elif [ -n "$last" ] && [ "$main" = "$last" ]; then`,
    `  echo "Nothing reached $GITHUB_REF_NAME since this workflow last succeeded at $last."; go=false`,
    `fi`,
    ...extra,
    `echo "go=$go" >> "$GITHUB_OUTPUT"`,
  ].join("\n");
}

/**
 * The warning a scaffold prints when `board.mergeWorkflow` names no workflow
 * under `.github/workflows` (#2842), or null when one has that `name:`. The
 * trigger matches the merging workflow's `name:` exactly, so a typo writes a
 * trigger that never fires and nothing else reports it.
 *
 * `nameless` is each workflow with no `name:`, by its path (#2873). GitHub's
 * workflow syntax says that "if you omit `name`, GitHub displays the workflow
 * file path relative to the root of the repository", and the `workflow_run`
 * section of "Events that trigger workflows" shows `workflows:` only with
 * names: it does not say a path matches. Read 2026-11-26. So a nameless
 * workflow named by its path is UNMEASURED, and every nameless workflow is
 * listed by its path rather than left out of the warning. `named` is each
 * named workflow's path and name: a path that is a named workflow's is
 * UNMEASURED for the same reason, and the warning gives the name to use.
 */
export function mergeWorkflowWarning(
  mergeWorkflow: string | null,
  names: readonly string[],
  unreadable: readonly string[] = [],
  nameless: readonly string[] = [],
  named: ReadonlyMap<string, string> = new Map(),
): string | null {
  if (mergeWorkflow === null || names.includes(mergeWorkflow)) return null;
  // A path is compared as GitHub shows it: from the repository root, so a leading ./ is dropped.
  const asPath = mergeWorkflow.replace(/^\.\//, "");
  const nameAtPath = named.get(asPath);
  if (nameAtPath !== undefined) {
    return (
      `WARN: board.mergeWorkflow is ${JSON.stringify(mergeWorkflow)}, the path of the workflow named ${JSON.stringify(nameAtPath)}. ` +
      `GitHub's documentation shows a workflow_run trigger matching a workflow by its name and does not say a path matches, so whether the ` +
      `triggers in adr-accepted.yml and specs-placed.yml fire is UNMEASURED. Set board.mergeWorkflow to ${JSON.stringify(nameAtPath)}, and re-run rungate scaffold.`
    );
  }
  if (nameless.includes(asPath)) {
    return (
      `WARN: board.mergeWorkflow is ${JSON.stringify(mergeWorkflow)}, a workflow with no name:. GitHub shows a workflow with no name: by its path, ` +
      `but its documentation does not say a workflow_run trigger matches one by its path, so whether the triggers in adr-accepted.yml and ` +
      `specs-placed.yml fire is UNMEASURED. Give that workflow a name:, set board.mergeWorkflow to it, and re-run rungate scaffold.`
    );
  }
  const unread = unreadable.length === 0 ? "" : ` ${unreadable.join(", ")} could not be read, or have a name: that is not text, so whether one of them has it is UNMEASURED.`;
  const seen = [...names.map(n => JSON.stringify(n)), ...nameless.map(p => `${p} (no name:)`)];
  return (
    `WARN: board.mergeWorkflow is ${JSON.stringify(mergeWorkflow)}, and no workflow under .github/workflows has that name ` +
    `(${seen.length === 0 ? "none found" : seen.join(", ")}).${unread} ` +
    `The workflow_run triggers in adr-accepted.yml and specs-placed.yml name it, so ${unreadable.length === 0 ? "" : "unless one of the files that could not be read, or whose name: is not text, has it, "}the trigger never fires and a merge made by automation places nothing. ` +
    `Set board.mergeWorkflow to the merging workflow's name: exactly, and re-run rungate scaffold.`
  );
}

/**
 * The warning a scaffold prints when `board.mergeWorkflow` is present and
 * reads as unset — not a string, or blank (#2872 review) — given it as
 * written. No workflow_run trigger is written, and nothing else would say why.
 */
export function mergeWorkflowIgnoredWarning(written: string): string {
  return (
    `WARN: board.mergeWorkflow is ${written}, which names no workflow, so it is read as unset. ` +
    `adr-accepted.yml and specs-placed.yml get no workflow_run trigger, and a merge made by automation places nothing. ` +
    `Set board.mergeWorkflow to the merging workflow's name:, or remove it, and re-run rungate scaffold.`
  );
}

/**
 * A loop over the families file, one command per family. It reads the file on
 * descriptor 3, so a command inside the loop that reads standard input cannot
 * swallow the families after it. One family's refusal does not stop the next;
 * the step exits red at the end, naming every family that refused.
 */
export function buildFamilyLoop(version: string, command: (cli: string) => string, what: string): string {
  const cli = `bunx rungate@${version}`;
  return `set -uo pipefail
refused=""
while IFS=$'\\t' read -r prefix spec <&3; do
  [ -n "$prefix" ] || continue
  echo "== $prefix ($spec)"
  if ! ${command(cli)}; then
    refused="$refused [$prefix]"
  fi
done 3< families.tsv
if [ -n "$refused" ]; then
  echo "::error::${what} refused for$refused. Every other family was still run."
  exit 1
fi`;
}

export interface MergeTriggerInput {
  /** `board.mergeWorkflow`, read through `readBoardInputs`; null builds the push-only file's empty block. */
  mergeWorkflow: string | null;
  /** The workflow file whose last successful run the gate reads: the generated file's own name. */
  workflowFile: string;
  /** The trigger's comment, one entry per line, without the leading `# `. */
  triggerComment: readonly string[];
  /** Shell lines the gate script runs before it writes `go` (see {@link buildMergedGateScript}). */
  gateExtra?: readonly string[];
  /** Further `&&` clauses of a later step's `if:`, for a generator that adds its own gate (#2877). */
  stepConditions?: readonly string[];
}

/**
 * What both generators write for `board.mergeWorkflow` (#2877). Every field is
 * the empty string when no usable name is set, so a push-only file is the file
 * it was before.
 */
export interface MergeTriggerBlock {
  /** The name written into the trigger, or null when none is (unset, or refused by name). */
  name: string | null;
  /** The warning line a refused name adds to the first `run:` it reaches, so every run says why no trigger was written. */
  warning: string;
  /** The `workflow_run:` trigger, at two spaces under `on:`. */
  trigger: string;
  /** The `if:` line that skips a step once the gate found nothing to do. */
  stepIf: string;
  /** The gate step, its script indented for a `run: |` at ten spaces. */
  gateStep: string;
}

/**
 * The merge-trigger block of a generated workflow: the refusal of a name that
 * would be read as something other than itself, the warning that says so on
 * every run, the `workflow_run` trigger, the gate step and the `if:` that hangs
 * every later step off it. `adr-accepted.yml` and `specs-placed.yml` both call
 * this, so a fix to any of the four lands in both files at once; each round of
 * #2872 fixed a sibling in one copy and then the other.
 *
 * A name is refused by `boardInput`: a newline could forge a second key and
 * `${{` is evaluated by Actions before the shell sees it.
 */
export function buildMergeTriggerBlock(input: MergeTriggerInput): MergeTriggerBlock {
  const merge = input.mergeWorkflow === null ? null : boardInput("mergeWorkflow", input.mergeWorkflow);
  const name = merge?.value ?? null;
  const warning =
    merge !== null && merge.value === null
      ? `
          echo "::warning title=Merge workflow trigger UNMEASURED::${merge.why}, so this workflow does not run when the merge workflow completes, and a merge made by automation places nothing. Fix it and re-run rungate scaffold."`
      : "";
  if (name === null) return { name, warning, trigger: "", stepIf: "", gateStep: "" };
  const comment = input.triggerComment.map(l => `  # ${l}`).join("\n");
  const trigger = `
${comment}
  workflow_run:
    workflows: [${JSON.stringify(name)}]
    types: [completed]`;
  const condition = ["steps.merged.outputs.go != 'false'", ...(input.stepConditions ?? [])].join(" && ");
  const stepIf = `
        if: \${{ ${condition} }}`;
  const script = buildMergedGateScript(input.workflowFile, input.gateExtra ?? [])
    .split("\n")
    .map(l => (l === "" ? "" : `          ${l}`))
    .join("\n");
  const gateStep = `
      - id: merged
        name: Did the merge workflow merge anything?
        if: \${{ github.event_name == 'workflow_run' }}
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
${script}`;
  return { name, warning, trigger, stepIf, gateStep };
}

/** The whole `adr-accepted.yml` body. */
export function buildAdrAcceptedWorkflow(opts: AdrAcceptedWorkflowOptions): string {
  const spec = boardInput("engineSpec", opts.engineSpec);
  const prefix = boardInput("milestonePrefix", opts.milestonePrefix);
  const missing = [spec, prefix].flatMap(i => (i.value === null ? [i.why] : []));
  const cli = `bunx rungate@${opts.version}`;
  // ADR-022: a merge made by automation starts no push run. The block says
  // what happens to a name that would be read as something other than itself.
  const merged = buildMergeTriggerBlock({
    mergeWorkflow: opts.mergeWorkflow,
    workflowFile: ADR_ACCEPTED_WORKFLOW_FILE,
    triggerComment: [
      "ADR-022 (SC-2787): a merge the named workflow makes with GITHUB_TOKEN",
      "starts no push run, and a workflow_run event is created even then. No",
      "branches filter: that workflow runs on pull request events.",
    ],
  });
  const { name: mergeName, warning: mergeWarning, trigger: mergeTrigger } = merged;
  // #2997: actions: write is not here. Every step of ${ADR_ACCEPTED_JOB} would
  // hold it, the range read that runs the CLI with GITHUB_TOKEN among them, so
  // the dispatch is a job of its own and holds it in its own permissions.
  const writesComment =
    mergeName === null
      ? `
  # Issues, milestones and blocked-by edges. Nothing else this job writes is
  # reachable with GITHUB_TOKEN.`
      : `
  # Issues, milestones and blocked-by edges. Nothing else ${ADR_ACCEPTED_JOB} writes is
  # reachable with GITHUB_TOKEN. ${ADR_ACCEPTED_DISPATCH_JOB} alone holds actions: write,
  # in its own permissions below, to dispatch ${CRITERION_LABEL_WORKFLOW_FILE} (#2997).`;
  const mergePermission = mergeName === null ? "" : `
  # The range read lists this workflow's own successful runs (ADR-022).
  actions: read
  # The merged pull requests, and the issues each declares closed (SC-2788).
  pull-requests: read`;
  // #2842: on a merge-triggered run, whether anything merged is decided
  // before the checkout, and every step after it is gated on the answer. A
  // push run skips the gate, so its output is empty and nothing is skipped.
  const gate = mergeName === null ? "" : ` && steps.merged.outputs.go != 'false'`;
  const { stepIf, gateStep } = merged;
  const fetchStep =
    mergeName === null
      ? ""
      : `
      # The range read below holds GITHUB_TOKEN on a merge-triggered run, so
      # the package is fetched here first, by a step that holds no token.
      - name: Fetch rungate before any step holds a token${stepIf}
        run: ${cli} --version`;
  const acceptedEnv =
    mergeName === null
      ? `
          BEFORE: \${{ github.event.before }}`
      : `
          BEFORE: \${{ github.event.before }}
          EVENT: \${{ github.event_name }}
          # Only a merge-triggered run reads the API; a push run holds no token.
          GITHUB_TOKEN: \${{ github.event_name == 'workflow_run' && secrets.GITHUB_TOKEN || '' }}`;
  const acceptedRead =
    mergeName === null
      ? `${cli} plan-issues --accepted-since "$BEFORE" > accepted.txt`
      : `# A workflow_run carries no before sha: the range starts at the head of
          # this workflow's newest successful run that is on this branch, and
          # with no such run the read refuses rather than guess one.
          if [ "$EVENT" = "workflow_run" ]; then
            ${cli} plan-issues --accepted-since-last-run ${ADR_ACCEPTED_WORKFLOW_FILE} --repo "$GITHUB_REPOSITORY" > accepted.txt
          else
            ${cli} plan-issues --accepted-since "$BEFORE" > accepted.txt
          fi`;
  // #4102 (Claim 7): a decomposition plan under docs/plans/ is filed like an
  // accepted ADR's table. `plan-issues --accepted-since` lists ADRs only, so
  // this adds each `docs/plans/*.md` the push added or changed that holds a
  // `| Criterion | Outcome |` table to the same accepted.txt, and every later
  // step runs unchanged. Filing is idempotent (plan-issues matches a row by
  // title), so listing a plan again files nothing twice. A base the clone does
  // not hold (a new branch's all-zero sha, or no earlier run) lists every plan:
  // the safe direction, for the same reason. `[|]`, not `\|`: this is a
  // template literal.
  const plansBase =
    mergeName === null
      ? `base="$BEFORE"`
      : `base="$BEFORE"
          if [ "$EVENT" = "workflow_run" ]; then
            # The base the --accepted-since-last-run read above started from.
            base=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/${ADR_ACCEPTED_WORKFLOW_FILE}/runs?status=success&branch=$GITHUB_REF_NAME&per_page=1" --jq '.workflow_runs[0].head_sha // ""') || base=""
          fi`;
  const plansRead = `
          # #4102: the decomposition plans this push added or changed.
          ${plansBase}
          if [ -n "$base" ] && git cat-file -e "$base^{commit}" 2>/dev/null; then
            git diff -z --name-only --diff-filter=AM "$base" HEAD -- 'docs/plans/*.md' > plans.txt
          else
            git ls-files -z 'docs/plans/*.md' > plans.txt
          fi
          # NUL-delimited (-z), so no path is quoted by git. A plan is listed when
          # a line outside a code fence opens a table whose first cell is
          # Criterion: a header the parser cannot read is then refused by name
          # (the ADR path's convention), never skipped silently. A header shown
          # inside a fence is an example, and the parser skips it too.
          while IFS= read -r -d '' plan; do
            if [ -f "$plan" ] && awk '/^ ? ? ?([\`][\`][\`]|~~~)/ { fence = !fence; next } !fence && /^ ? ? ?[|][[:space:]]*Criterion[[:space:]]*[|]/ { found = 1 } END { exit !found }' "$plan"; then
              echo "$plan" >> accepted.txt
            fi
          done < plans.txt`;
  // ADR-022 (SC-2788, #2497): a merge made with GITHUB_TOKEN runs none of
  // GitHub's closing keywords, so the issues it declared stay open. A
  // merge-triggered run closes each one still open, over every pull request
  // merged since this workflow's last successful run. `!cancelled()` and no
  // acceptance gate: it depends on no planning step, and a bot merge of a
  // change that is not an ADR declares issues too. A push run is a person's
  // merge, and GitHub closes its issues itself.
  //
  // #2978: those closes use the same token, so they start no workflow, and
  // ${CRITERION_LABEL_WORKFLOW_FILE}'s `issues: closed` run never files the successor a
  // close left owed; only its daily sweep did, up to a day later. So when the
  // close step closed anything, the workflow dispatches that workflow:
  // `workflow_dispatch` is one of the two events a GITHUB_TOKEN call does
  // start a run for.
  //
  // #2997: the step's signal is `closed=<n>`, which the command itself records
  // with --github-output, counted from the closes that returned. It used to
  // grep the printed `closed #` line, so a reworded line would have stopped
  // the dispatch and turned nothing red. The job hands the count on as an
  // output; job outputs are evaluated at the end of the job, whatever its
  // result. The dispatch is a job of its own, the only one holding
  // `actions: write`, and the run it starts sweeps only: the labelling pass
  // stays on that workflow's schedule and issue events. `!cancelled()`, so a
  // ${ADR_ACCEPTED_JOB} that went red after closing one still starts it, and a
  // count that is absent or empty compares as 0 (GitHub's expression
  // coercion). A dispatch that cannot start (the workflow deleted or disabled)
  // is a warning, not a red run: the closes already landed, and the daily
  // sweep still files what they left owed (review of #2979).
  const jobOutputs =
    mergeName === null
      ? ""
      : `
    # How many issues the close step closed, for ${ADR_ACCEPTED_DISPATCH_JOB} (#2997).
    outputs:
      closed: \${{ steps.close.outputs.closed }}`;
  const closeStep =
    mergeName === null
      ? ""
      : `

      - name: Close the issues a merge made by automation declared
        id: close
        if: \${{ !cancelled() && github.event_name == 'workflow_run'${gate} }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: ${cli} close-merged-references --since-last-run ${ADR_ACCEPTED_WORKFLOW_FILE} --repo "$GITHUB_REPOSITORY" --write --github-output "$GITHUB_OUTPUT"`;
  const dispatchJob =
    mergeName === null
      ? ""
      : `

  # #2978, #2997: the closes above start no workflow, so this dispatches
  # ${CRITERION_LABEL_WORKFLOW_FILE}, whose dispatched run sweeps for the successors they
  # left owed. The one job holding actions: write; it runs no CLI.
  ${ADR_ACCEPTED_DISPATCH_JOB}:
    needs: ${ADR_ACCEPTED_JOB}
    if: \${{ !cancelled() && needs.${ADR_ACCEPTED_JOB}.outputs.closed > 0 }}
    runs-on: ${opts.runsOn}
    permissions:
      actions: write
    steps:
      - name: Start ${CRITERION_LABEL_WORKFLOW_FILE}'s sweep now, so the successors those closes left owed are filed today
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          REF: \${{ github.event.repository.default_branch }}
        run: |
          if ! gh workflow run ${CRITERION_LABEL_WORKFLOW_FILE} --repo "$GITHUB_REPOSITORY" --ref "$REF"; then
            echo "::warning title=Successor filing not started::${CRITERION_LABEL_WORKFLOW_FILE} could not be dispatched, so the successors these closes left owed wait for its daily sweep"
          fi`;
  const indent = (script: string) => script.split("\n").map(l => (l === "" ? "" : `          ${l}`)).join("\n");
  // JSON is a YAML double-quoted scalar, so a quote or backslash in a value
  // stays inside it.
  const familyMilestones = buildFamilyLoop(
    opts.version,
    c => `${c} plan-spec "$spec" --repo "$GITHUB_REPOSITORY" --prefix "$prefix" --write`,
    "plan-spec",
  );
  const familyLinks = buildFamilyLoop(
    opts.version,
    c => `${c} plan-deps --repo "$GITHUB_REPOSITORY" --milestone-prefix "$prefix" --write`,
    "plan-deps",
  );
  const envValue = (i: BoardInput) => JSON.stringify(i.value ?? "");
  const refusal =
    missing.length === 0
      ? ""
      : `
          echo "::error::UNMEASURED — ${missing.join("; ")}, so this push's plan has no milestones to land in. Nothing was written. Set board.engineSpec and board.milestonePrefix in the rungate config and re-run rungate scaffold."
          exit 1`;

  return `# Managed by rungate — do not edit. Set board.engineSpec and board.milestonePrefix
# in .claude/rungate/config.json and re-run \`rungate scaffold\`.
#
# SC-2738 (ADR-013 row 5): merging an ADR whose status changes to accepted
# places its plan on the board, with no command typed by hand. Generated since
# #2046 (ADR-014 row 3), so a consumer gets step 3 of the four-step process and
# this repository's copy is the generated one.
#
# The six commands, in the order each needs the one before it:
#
#   plan-spec      the engine spec's milestones, so every row's milestone exists
#   plan-issues    the ADR's Decomposition rows become issues, with blocked-by,
#                  then --place puts each in the phase its criteria hold, with
#                  every spec family's milestones made first (#2895)
#   plan-deps      any declared link plan-issues did not write; never phase order
#   board-init     every open issue the board lacks goes on it, because issues
#                  created with GITHUB_TOKEN fire no board-intake.yml run (#3202)
#   board-mirror   the Criteria column on the board
#   board-ready    a Ready top-up, because issues created with GITHUB_TOKEN
#                  fire no \`issues: opened\` run of board-ready.yml
#
# Every one is idempotent, so a re-run writes only what is missing. An edit to
# an ADR that was ALREADY accepted lists nothing and every later step is skipped.
#
# CREDENTIALS, SPLIT BY STEP. The issue, milestone and edge writes use the
# job's own GITHUB_TOKEN, passed as GITHUB_TOKEN because plan-issues drops
# GH_TOKEN. RUNGATE_PROJECT_TOKEN reaches only the three board steps, in their
# own env (#1761). The first \`bunx\` runs in the acceptance step, which holds
# no token, so the package is fetched before any step that holds the PAT.
name: ADR accepted — place its plan on the board

on:
  push:
    branches: [main]
    paths: ["docs/adr/**", "docs/plans/**"]${mergeTrigger}

permissions:
  contents: read${writesComment}
  issues: write${mergePermission}

# Two merges in quick succession must not race each other's issue creation:
# the second run reads the tracker the first one wrote.
concurrency:
  group: adr-accepted
  cancel-in-progress: false

jobs:
  ${ADR_ACCEPTED_JOB}:
    runs-on: ${opts.runsOn}${jobOutputs}
    env:
      SPEC: ${envValue(spec)}
      PREFIX: ${envValue(prefix)}
    steps:${gateStep}
      # fetch-depth 0: the acceptance read compares each ADR with the commit
      # before this push, and refuses when that commit is not in the clone.
      - uses: ${opts.checkout}${stepIf}
        with:
          fetch-depth: 0
      - uses: ${opts.setupBun}${stepIf}
        with:
${opts.setupBunWith}
${opts.setupBunEnv}${fetchStep}
      - id: accepted
        name: Which ADRs or plans did this push accept?${stepIf}
        env:${acceptedEnv}
        run: |${mergeWarning}
          ${acceptedRead}${plansRead}
          echo "Accepted by this push:"
          cat accepted.txt
          if [ ! -s accepted.txt ]; then
            echo "any=false" >> "$GITHUB_OUTPUT"
            exit 0
          fi${refusal}
          echo "any=true" >> "$GITHUB_OUTPUT"

      - name: Milestones from the engine spec's placement table
        if: steps.accepted.outputs.any == 'true'
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: ${cli} plan-spec "$SPEC" --repo "$GITHUB_REPOSITORY" --prefix "$PREFIX" --write

      # One ADR at a time; \`bash -e\` stops at the first refusal, so a plan the
      # filing tool refuses is a red run naming the ADR.
      - name: Issues and blocked-by edges from each accepted ADR or merged plan
        if: steps.accepted.outputs.any == 'true'
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
          while IFS= read -r adr; do
            echo "== $adr"
            ${cli} plan-issues --decompose "$adr" --repo "$GITHUB_REPOSITORY" --write
          done < accepted.txt

      # #2895: \`plan-issues --decompose\` files a row with milestone \`—\` when its
      # phase does not exist before the merge, and specs-placed.yml runs only on
      # a push that touches specs/, so an ADR accepted by a docs/adr-only PR
      # would stay unphased. --place puts each issue in the phase its criteria
      # hold. It refuses the whole run when a phase has no milestone, so every
      # opted-in family's milestones are made first, the loop specs-placed.yml
      # uses. No token: the families are read from the checkout.
      #
      # \`!cancelled()\` (#4064): plan-issues adds what it files to the board
      # under GITHUB_TOKEN, which cannot write a user project, so it can exit
      # non-zero AFTER filing. With no status function every step below was
      # skipped and the new issues kept no milestone (run 47921301478). These
      # read the whole tracker and write what is missing, so they depend on no
      # earlier step succeeding; a phase with no milestone is refused by
      # --place itself, and the run is still red when decompose failed.
      - id: families
        name: Which specs are on the board?
        if: \${{ !cancelled() && steps.accepted.outputs.any == 'true' }}
        run: |
          ${cli} plan-issues --families > families.tsv
          echo "Opted-in families:"
          cat families.tsv

      - name: Milestones from each family's placements
        if: \${{ !cancelled() && steps.accepted.outputs.any == 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
${indent(familyMilestones)}

      - name: Each filed issue into the phase its criteria hold
        if: \${{ !cancelled() && steps.accepted.outputs.any == 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: ${cli} plan-issues --place --repo "$GITHUB_REPOSITORY" --write

      - name: Phase-order links between milestones
        if: \${{ !cancelled() && steps.accepted.outputs.any == 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: ${cli} plan-deps --repo "$GITHUB_REPOSITORY" --milestone-prefix "$PREFIX" --write

      # --place can move an issue into any opted-in family's phase, so each
      # family's links are written after it, as specs-placed.yml does.
      - name: Phase-order links for each opted-in family
        if: \${{ !cancelled() && steps.accepted.outputs.any == 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
${indent(familyLinks)}

      # The board steps. THE SECRET IS \`RUNGATE_PROJECT_TOKEN\`: board-init and
      # board-mirror read it as GITHUB_TOKEN, board-ready as BOARD_PROJECT_TOKEN.
      # An absent secret is the empty string with no error, so each command's
      # own UNMEASURED refusal is what reports it.
      #
      # \`!cancelled()\` (#2239): an \`if:\` with no status function means
      # \`success() && …\`, so a refusal in any step above skipped all of these
      # for every issue the merge had just created. Each reads the whole board
      # and writes only what is missing, so it never depends on an earlier step
      # succeeding. The run is still red when one of those failed.
      #
      # #3202: the issues plan-issues just filed were created with GITHUB_TOKEN,
      # so board-intake.yml never ran for them, and the two steps after this
      # one write only items already on the board. board-init owns membership
      # (#2941): it adds every open issue the board lacks, these among them.
      # It reads board.id from the config, never the RUNGATE_PROJECT_ID
      # variable, and with no board.id it would look for a board by title and
      # make one. So board.id is read first, and none is a warning.
      - name: ${MEMBERSHIP_STEP}
        if: \${{ !cancelled() && steps.accepted.outputs.any == 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.RUNGATE_PROJECT_TOKEN }}
        run: |
${indent(membershipRun(cli))}

      - name: Criteria column on the board
        if: \${{ !cancelled() && steps.accepted.outputs.any == 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.RUNGATE_PROJECT_TOKEN }}
          PROJECT_ID: \${{ vars.RUNGATE_PROJECT_ID }}
        run: |
${indent(boardProjectRun(cli, "Criteria column", `${cli} board-mirror --project "$project" --write`))}

      - name: Top up Ready from the new issues
        if: \${{ !cancelled() && steps.accepted.outputs.any == 'true' }}
        env:
          BOARD_PROJECT_TOKEN: \${{ secrets.RUNGATE_PROJECT_TOKEN }}
          PROJECT_ID: \${{ vars.RUNGATE_PROJECT_ID }}
          ACTOR: \${{ github.actor }}
        run: |
${indent(boardProjectRun(cli, "Ready top-up", `${cli} board-ready --repo "$GITHUB_REPOSITORY" --project "$project" --actor "$ACTOR" --top-up --write`))}${closeStep}${dispatchJob}
`;
}
