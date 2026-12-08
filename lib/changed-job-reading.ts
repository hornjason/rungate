/**
 * CRC-C5 (ADR-050, #4079): a pull request cannot merge while a CI job its own
 * diff adds or changes is red on its head.
 *
 * What happened: `test-no-network` (#3966) was added by a pull request and was
 * not a required context, so it merged red on its own head. `test` and
 * `ai-review` read the suite and the review; nothing read the job the diff
 * itself brought in.
 *
 * The reader is a step of the generated `test` aggregate, and it is SHELL, not
 * TypeScript, for the same reason the shard aggregate is: the aggregate runs on
 * a consumer's runner with a checkout and no `bun install`. This module holds
 * the shipped text and the names it reads, so a test executes the text that
 * ships against a planted git repository rather than a re-statement of it.
 *
 * What counts as changed. The CI workflow's jobs are compared between the
 * merge-base and the head, one checksum per job over its lines with comment and
 * blank lines dropped: a job is changed when it is new or its checksum moved.
 * The generator counts too: a diff touching {@link GENERATOR_PATH_PATTERN}
 * reads every job the aggregate waits on, because the generator is what writes
 * each of them.
 *
 * What it reads. Only a job the aggregate `needs` has a result in this run
 * (`needs.<job>.result`). A changed job it cannot read, or one that was skipped
 * or cancelled, is UNMEASURED and holds the merge exactly as red does: a job
 * nobody read is not a job that passed (`.claude/rules/config-access.md`, "An
 * absent credential is UNMEASURED, not a silent pass").
 *
 * Not read: jobs in other workflow files (separate runs, not in `needs`), and a
 * workflow with no `test` aggregate (the unsharded body).
 */

/** The one non-zero exit of the step. Every refusal routes through it. */
export const CHANGED_JOB_REFUSE_EXIT = 1;

/** The names of the environment values the step reads. The script holds no GitHub expression. */
export const CHANGED_JOB_ENV = {
  base: "CHANGED_JOB_BASE",
  head: "CHANGED_JOB_HEAD",
  workflow: "CHANGED_JOB_WORKFLOW",
  self: "CHANGED_JOB_SELF",
  results: "CHANGED_JOB_RESULTS",
  runUrl: "CHANGED_JOB_RUN_URL",
  event: "CHANGED_JOB_EVENT",
} as const;

/** The paths whose change reads every job the aggregate waits on (extended regex). */
export const GENERATOR_PATH_PATTERN = "^(lib/scaffold/|lib/changed-job-reading\\.ts$)";

/** The CI workflow the step reads, relative to the repository root. */
export const CHANGED_JOB_WORKFLOW_PATH = ".github/workflows/ci.yml";

/**
 * The `CHANGED_JOB_RESULTS` value: `job=result` pairs, one per job the
 * aggregate `needs`. The generator spells each result as a GitHub expression.
 */
export function changedJobResultsValue(needed: readonly string[]): string {
  return needed.map(job => `${job}=\${{ needs.${job}.result }}`).join(" ");
}

/** The shell. Runs under `bash`; no GitHub expression appears in it. */
export function buildChangedJobScript(exitCode: number = CHANGED_JOB_REFUSE_EXIT): string {
  const E = CHANGED_JOB_ENV;
  return `set -uo pipefail

base="\${${E.base}:-}"
head="\${${E.head}:-}"
event="\${${E.event}:-}"
workflow="\${${E.workflow}:-}"
self="\${${E.self}:-test}"
results="\${${E.results}:-}"
run_url="\${${E.runUrl}:-this run}"
bad=0

# The one place a refusal is recorded. The step exits once, at the end.
refuse() {
  echo "::error::$1"
  bad=1
}

# A merge-queue run always carries a base and a head: without them it read
# nothing, and nothing read is UNMEASURED, not a pass (#4114).
if [ "$event" = "merge_group" ] && { [ -z "$base" ] || [ -z "$head" ]; }; then
  refuse "a merge_group run carries no base or head sha. UNMEASURED, so refusing."
# Neither a pull request nor a queue run (push, schedule): there is no diff to
# read, so nothing here is UNMEASURED.
elif [ -z "$base" ] || [ -z "$head" ]; then
  echo "::notice::not a pull request, so no job was added or changed by a diff."
elif [ -z "$workflow" ]; then
  refuse "${E.workflow} is empty. UNMEASURED, so refusing."
else
  work="\${RUNNER_TEMP:-\${TMPDIR:-/tmp}}/rungate-changed-jobs-$$"
  rm -rf "$work"
  mkdir -p "$work/base" "$work/head"

  # One file per job holding its lines minus comments and blanks, so a changed
  # comment is not a changed job. Jobs are the 2-space keys under \`jobs:\`.
  split_jobs() {
    awk -v dir="$2" '
      /^jobs:[[:space:]]*$/ { injobs = 1; cur = ""; next }
      injobs && /^[^[:space:]#]/ { injobs = 0; cur = "" }
      injobs && /^  [A-Za-z0-9_-]+:[[:space:]]*(#.*)?$/ {
        name = $1; sub(/:$/, "", name); cur = dir "/" name; printf "" > cur; next
      }
      injobs && cur != "" && !/^[[:space:]]*(#.*)?$/ { print >> cur }
    ' "$1"
  }

  mb="$(git merge-base "$base" "$head" 2>/dev/null)" || mb=""
  if [ -z "$mb" ]; then
    refuse "no merge-base between $base and $head in this checkout. UNMEASURED, so refusing."
  elif ! files="$(git diff --name-only --no-renames "$mb" "$head" 2>/dev/null)"; then
    refuse "could not list the files $mb..$head changed. UNMEASURED, so refusing."
  else
    git show "$mb:$workflow" > "$work/base.yml" 2>/dev/null || : > "$work/base.yml"
    head_read=1
    git show "$head:$workflow" > "$work/head.yml" 2>/dev/null || head_read=0
    split_jobs "$work/base.yml" "$work/base"
    split_jobs "$work/head.yml" "$work/head"
    heads=0
    for f in "$work"/head/*; do
      [ -e "$f" ] && heads=$((heads + 1))
    done
    # A head workflow that cannot be read, or that holds no job, is not a
    # diff with nothing changed: failing open here is the defect this step exists for.
    if [ "$head_read" -eq 0 ] || [ "$heads" -eq 0 ]; then
      refuse "could not read any job of $workflow at $head. UNMEASURED, so refusing."
    fi

    changed=""
    for f in "$work"/head/*; do
      [ -e "$f" ] || continue
      job="$(basename "$f")"
      if [ ! -e "$work/base/$job" ] || ! cmp -s "$f" "$work/base/$job"; then
        changed="$changed $job"
      fi
    done

    if grep -Eq '${GENERATOR_PATH_PATTERN}' <<< "$files"; then
      echo "the generator changed in this diff, so every job this run waits on is read."
      for pair in $results; do
        changed="$changed \${pair%%=*}"
      done
    fi

    checked=0
    for job in $(printf '%s\\n' $changed | sort -u); do
      [ "$job" = "$self" ] && continue
      result=""
      for pair in $results; do
        [ "\${pair%%=*}" = "$job" ] && result="\${pair#*=}"
      done
      checked=$((checked + 1))
      case "$result" in
        success)
          echo "job '$job' was added or changed by this diff and concluded success."
          ;;
        failure | cancelled)
          refuse "job '$job' was added or changed by this diff and concluded '$result' on $head: it is red. $run_url"
          ;;
        "")
          refuse "job '$job' was added or changed by this diff and this run cannot read it. UNMEASURED, so refusing. $run_url"
          ;;
        *)
          refuse "job '$job' was added or changed by this diff and concluded '$result', which is not a pass. UNMEASURED, so refusing. $run_url"
          ;;
      esac
    done
    if [ "$checked" -eq 0 ]; then
      echo "no job other than $self was added or changed by this diff."
    fi
  fi
  rm -rf "$work"
fi

if [ "$bad" -ne 0 ]; then
  exit ${exitCode}
fi
`;
}
