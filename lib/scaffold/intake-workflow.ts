/**
 * `.github/workflows/intake.yml`, generated — #2233.
 *
 * Jason decided on #1126 (2026-11-15) that each intake source runs on its own
 * trigger, not on scaffold: "scaffold" reads as a one-time setup step, so
 * nobody re-runs it to re-mine, and intake should run when its data appears.
 * For `fix-commits` the data is the history of the default branch, and the
 * trigger is a push to it.
 *
 * ## Full history, or the reading is of the clone
 *
 * `mineFixCommits` reports `SHALLOW_HISTORY` on a shallow clone, and
 * `actions/checkout` clones to depth 1 unless told otherwise. That depth is
 * the only reason the source read UNMEASURED on a runner, so the checkout
 * sets `fetch-depth: 0`.
 *
 * ## Advisory, and never silent
 *
 * `rungate intake` exits 0 on every reading (#2248), so a reading never turns
 * the run red: an unreadable source says nothing about the push that fired
 * it. UNMEASURED is printed as the command prints it and raised as a warning
 * annotation, so it is visible on the run without being mistaken for zero.
 * A non-zero exit is the command refusing its arguments or `bunx` failing,
 * which is the tool broken, and the step goes red on it.
 *
 * ## It calls the published CLI
 *
 * A consumer has `node_modules/rungate`, not `scripts/`, so the step runs
 * `bunx rungate@<version> intake`, at the generating version like every other
 * pin. `intake` first shipped in 0.8.23 (#2250).
 */

/** The file this module generates, under `.github/workflows/`. */
export const INTAKE_WORKFLOW_FILE = "intake.yml";

/** The one job in it. */
export const INTAKE_JOB = "fix-commit-intake";

/**
 * The CLI command the step runs. `lib/cli-commands.ts` must register it, or
 * the workflow calls a command `bin/rungate.ts` refuses (#675's defect).
 */
export const INTAKE_COMMAND = "intake";

/**
 * The step's `run:` body. Exported so `test/intake-workflow.test.ts` executes
 * THIS text against a stub `bunx`, rather than a paraphrase.
 *
 * The output is captured so it can be both printed and inspected. Under
 * `bash -e` a failing command substitution in an assignment stops the step,
 * which is the red a broken tool should produce.
 */
export function buildIntakeScript(version: string): string {
  return `out=$(bunx rungate@${version} ${INTAKE_COMMAND} --source fix-commits)
printf '%s\\n' "$out"
case "$out" in
  *UNMEASURED*)
    echo "::warning::UNMEASURED — the fix-commits intake reading could not be taken on this run; the reason is printed above. This is not zero candidates."
    ;;
esac
`;
}

/** The weekly job (ADR-031 decision 7, #3119). */
export const DEPENDENCY_READ_JOB = "dependency-read";

/**
 * The cron: Mondays 06:17 UTC. Off the hour on purpose — GitHub drops runs
 * scheduled at the top of the hour under load. Weekly because the read takes
 * the week's merged updates; `workflow_dispatch` is beside it because GitHub
 * disables a schedule after 60 days of repository inactivity, as
 * `action-pins.yml` already notes.
 */
export const DEPENDENCY_READ_CRON = "17 6 * * 1";

/** Where the job keeps its inputs and outputs, under `RUNNER_TEMP`. */
export const DEPENDENCY_READ_DIR = "dependency-read";

/** Printed in the comment for a reading that could not be taken. Never a silent zero. */
const UNMEASURED_LINE = (what: string, why: string) => `${what}: UNMEASURED — ${why}`;

/**
 * Step 1 body: the two readings, each captured to a file. A command that
 * fails is not a finding about the dependencies, and the run must not turn
 * red on this job's account, so a non-zero exit becomes an UNMEASURED line in
 * the file, in the comment and as a warning annotation. It is never read as
 * zero advisories.
 */
export function buildDependencyReadingsScript(version: string): string {
  const reading = (source: string, file: string) => `if ! bunx rungate@${version} ${INTAKE_COMMAND} --source ${source} > "$dir/${file}" 2>&1; then
  printf '%s\\n' "${UNMEASURED_LINE(source, "the command exited non-zero; its output is above")}" >> "$dir/${file}"
fi
if [ ! -s "$dir/${file}" ]; then
  printf '%s\\n' "${UNMEASURED_LINE(source, "the command exited 0 and printed nothing")}" >> "$dir/${file}"
fi
cat "$dir/${file}"
case "$(cat "$dir/${file}")" in
  *UNMEASURED*)
    echo "::warning::UNMEASURED — the ${source} reading could not be fully taken; the reason is in this step's output. This is not zero findings."
    ;;
esac
`;
  return `dir="$RUNNER_TEMP/${DEPENDENCY_READ_DIR}"
mkdir -p "$dir"
${reading("model-pins", "model-pins.txt")}${reading("bun-audit", "bun-audit.txt")}`;
}

/**
 * Step 2 body: the release notes. Merged update pull requests since the last
 * successful scheduled or dispatched run of this workflow (thirty days when there is none),
 * and the Dependency Dashboard, whose number it records for the comment and whose
 * body it keeps in dashboard.md for the release-note reader that follows (#3550);
 * nothing in this job reads the majors list yet. Reads go through `gh` with the job's GITHUB_TOKEN; a read
 * that fails is an UNMEASURED line in the file, never an empty list.
 */
export function buildDependencyInputsScript(updateBot: string): string {
  const author = `app/${updateBot.replace(/\[bot\]$/, "")}`;
  return `dir="$RUNNER_TEMP/${DEPENDENCY_READ_DIR}"
mkdir -p "$dir"
# Newest successful run of this job's own triggers. A push run is a different
# job of the same workflow and every merge makes one, so they are not asked for:
# under a shared limit they would crowd the weekly run out of the list.
runs=""
lookup_failed=0
for ev in schedule workflow_dispatch; do
  if t=$(gh run list --workflow intake.yml --event "$ev" --status success --limit 1 --json createdAt --jq '.[0].createdAt // empty' 2>/dev/null); then
    runs="$runs $t"
  else
    lookup_failed=1
    echo "since: UNMEASURED — gh could not list the last successful $ev run, so the window may start later than the last read" | tee -a "$dir/merged-updates.unmeasured"
  fi
done
since=$(printf '%s\\n' $runs | sort | tail -1)
if [ -z "$since" ]; then
  # No successful scheduled or dispatched run has been seen: reach back past a
  # few red weeks, not one cadence, and say so in the reading.
  since=$(date -u -d '30 days ago' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-30d +%Y-%m-%dT%H:%M:%SZ)
  if [ "$lookup_failed" = 1 ]; then
    echo "since: $since (the run lookup failed: the window is the last 30 days)" > "$dir/since.txt"
  else
    echo "since: $since (no earlier successful run: the window is the last 30 days)" > "$dir/since.txt"
  fi
else
  echo "since: $since" > "$dir/since.txt"
fi
if gh pr list --state merged --author "${author}" --search "merged:>=$since" --limit 1000 \\
    --json number,title,body,mergedAt > "$dir/merged-updates.json"; then
  echo "merged update pull requests since $since: $(jq length "$dir/merged-updates.json")"
  if [ "$(jq length "$dir/merged-updates.json")" -ge 1000 ]; then
    # Not the refusal's file: a window past the cap never shrinks by itself, so
    # reddening it would keep the job red every week with no way back to green.
    echo "merged-updates: UNMEASURED — the list reached its limit of 1000, so the oldest merges in the window are missing" | tee -a "$dir/merged-updates.capped"
    echo "::warning::UNMEASURED — the merged update list reached its limit of 1000; the comment names the first 100 only."
  fi
else
  echo "UNMEASURED — gh could not list the merged update pull requests; this file is not a list" > "$dir/merged-updates.json"
  echo "merged-updates: UNMEASURED — gh could not list the merged update pull requests" | tee -a "$dir/merged-updates.unmeasured"
fi
if [ -s "$dir/merged-updates.unmeasured" ]; then
  echo "::warning::UNMEASURED — the merged update pull requests were not fully read: $(tr '\\n' ' ' < "$dir/merged-updates.unmeasured"). This is not zero updates."
fi
if gh issue list --state open --author "${author}" --search "Dependency Dashboard in:title" --limit 1 \\
    --json number,title,body > "$dir/dashboard.json"; then
  if [ "$(jq length "$dir/dashboard.json")" -gt 0 ]; then
    jq -r '.[0].number' "$dir/dashboard.json" > "$dir/dashboard-number.txt"
    jq -r '.[0].body' "$dir/dashboard.json" > "$dir/dashboard.md"
    echo "Dependency Dashboard: #$(cat "$dir/dashboard-number.txt")"
  else
    # Read, and empty: the repository has no Dashboard to post to. The reading
    # goes to the job summary, and the window advances.
    echo "dashboard: no open Dependency Dashboard issue by ${author} exists" | tee "$dir/dashboard.unmeasured"
    echo "::warning::UNMEASURED — no Dependency Dashboard issue was found, so there is nowhere to post the week's comment."
  fi
else
  # Not read: that is not an absent Dashboard. Red the run so the window is read again.
  echo "dashboard: UNMEASURED — gh could not list the Dependency Dashboard issue" | tee "$dir/dashboard.unmeasured" >> "$dir/merged-updates.unmeasured"
  echo "::warning::UNMEASURED — the Dependency Dashboard could not be read, so the week's comment cannot be posted; the run will fail so the window is read again."
fi
`;
}

/**
 * Step 3 body: the week's reading as one comment on the Dashboard. The two
 * readings and the merged update pull requests are posted verbatim. With no Dashboard the comment goes to the job
 * summary instead, so the reading is not lost.
 */
export function buildDependencyCommentScript(): string {
  return `dir="$RUNNER_TEMP/${DEPENDENCY_READ_DIR}"
mkdir -p "$dir"
body="$dir/comment.md"
# A reading is cut at 12000 bytes so the comment stays under GitHub's limit. A
# cut is said, and any UNMEASURED line the readings step appended is kept: it is
# the last thing in the file and the first thing a plain cut would lose.
show_reading() {
  if [ ! -f "$2" ]; then echo "$1: UNMEASURED — the readings step did not run"; return; fi
  head -c 12000 "$2"
  if [ "$(wc -c < "$2")" -gt 12000 ]; then
    echo
    echo "[truncated at 12000 bytes: the full reading is in the readings step's log]"
    grep UNMEASURED "$2" | tail -n 3 || true
  fi
}
{
  echo "## Weekly dependency read"
  echo
  cat "$dir/since.txt" 2>/dev/null || echo "since: UNMEASURED — the inputs step did not run"
  if [ -s "$dir/merged-updates.unmeasured" ]; then echo; cat "$dir/merged-updates.unmeasured"; fi
  if [ -s "$dir/merged-updates.capped" ]; then echo; cat "$dir/merged-updates.capped"; fi
  echo
  echo "### Merged update pull requests"
  # At most 100 titles and 12000 characters per reading, titles cut to 120: a comment over GitHub's
  # 65536 characters is refused, and a refused post reds the run, which would
  # repeat with a larger window every week.
  jq -r '.[:100][] | "- #\\(.number) \\(.title[:120])"' "$dir/merged-updates.json" 2>/dev/null || echo "merged-updates: UNMEASURED — no readable list"
  jq -r 'if length > 100 then "- … and \\(length - 100) more, not listed here"  else empty end' "$dir/merged-updates.json" 2>/dev/null || true
  echo
  echo "### model-pins"
  echo '\`\`\`'; show_reading "model-pins" "$dir/model-pins.txt"; echo '\`\`\`'
  echo
  echo "### bun-audit"
  echo '\`\`\`'; show_reading "bun-audit" "$dir/bun-audit.txt"; echo '\`\`\`'
} > "$body"
cat "$body" >> "$GITHUB_STEP_SUMMARY"
if [ ! -s "$dir/dashboard-number.txt" ]; then
  echo "::warning::UNMEASURED — no Dependency Dashboard to post to; the reading is in this run's job summary only."
  exit 0
fi
if ! gh issue comment "$(cat "$dir/dashboard-number.txt")" --body-file "$body"; then
  echo "::warning::UNMEASURED — the comment on the Dependency Dashboard could not be posted; the reading is in this run's job summary."
  echo "dashboard-comment: UNMEASURED — the comment could not be posted, so this window's merged updates were not reported" >> "$dir/merged-updates.unmeasured"
fi
`;
}

/**
 * Last step. A run whose merged-update window was not fully read is red, so it
 * is not a "successful run" and the next window still starts at the last full
 * read: the failed list is read again, not skipped. A reading's UNMEASURED never
 * fails the run; an unreadable input window is not a reading, and does.
 */
export function buildWindowRefusalScript(): string {
  return `dir="$RUNNER_TEMP/${DEPENDENCY_READ_DIR}"
if [ -s "$dir/merged-updates.unmeasured" ]; then
  echo "::error title=Weekly dependency read::UNMEASURED — the merged update window was not fully read ($(tr '\\n' ' ' < "$dir/merged-updates.unmeasured")). Failing so the next run starts from the last complete read."
  exit 1
fi
`;
}

export interface IntakeWorkflowOptions {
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
  /** What the weekly dependency-read job needs (ADR-031 decision 7). */
  dependencyRead: DependencyReadOptions;
}

/** What the weekly dependency-read job needs beyond the workflow's shared pins. */
export interface DependencyReadOptions {
  /** The update bot's login, whose pull requests and Dashboard the job reads. */
  updateBot: string;
}

/** The whole `intake.yml` body. */
export function buildIntakeWorkflow(opts: IntakeWorkflowOptions): string {
  const indent = (text: string, pad: string) =>
    text
      .trimEnd()
      .split("\n")
      .map(line => (line === "" ? "" : `${pad}${line}`))
      .join("\n");

  const dr = opts.dependencyRead;
  const run = (name: string, script: string, env: string[] = []) =>
    `      - name: ${name}\n` +
    (env.length ? `        env:\n${env.map(e => `          ${e}`).join("\n")}\n` : "") +
    `        run: |\n${indent(script, "          ")}\n`;
  const runAlways = (name: string, script: string) =>
    `      - name: ${name}\n        if: always()\n        run: |\n${indent(script, "          ")}\n`;
  const ghEnv = ["GH_TOKEN: ${{ github.token }}"];

  return `# Managed by rungate — do not edit. Customize the ci section of .claude/rungate/config.json.
#
# Mines the default branch's fix commits into rule candidates on every push to
# it (#2233). Jason's #1126 decision: each intake source runs on its own
# trigger, never on scaffold. Advisory: a reading never fails the run, and an
# UNMEASURED one is raised as a warning rather than read as zero. The one
# exception is the weekly job's last step, which reds the run when its merged
# update window could not be read, so that window is read again next time.
#
# Weekly, and on demand, the ${DEPENDENCY_READ_JOB} job reads what the week's dependency
# updates added (ADR-031 decision 7, #3119). The release-note reader is not in
# this job yet: it follows once a write scope for it has been measured.
name: Intake

on:
  push:
    branches: [main]
  schedule:
    - cron: "${DEPENDENCY_READ_CRON}"
  workflow_dispatch:

permissions:
  contents: read

jobs:
  ${INTAKE_JOB}:
    if: github.event_name == 'push'
    runs-on: ${opts.runsOn}
    steps:
      # Full history: a depth-1 clone is the only reason this source reads
      # UNMEASURED (SHALLOW_HISTORY) on a runner.
      - uses: ${opts.checkout}
        with:
          fetch-depth: 0
      - uses: ${opts.setupBun}
        with:
${opts.setupBunWith}
${opts.setupBunEnv}
      - name: Mine fix commits into rule candidates
        run: |
${indent(buildIntakeScript(opts.version), "          ")}

  ${DEPENDENCY_READ_JOB}:
    if: github.event_name != 'push'
    runs-on: ${opts.runsOn}
    # Narrowest grants that do the work: comments on the Dashboard and reads
    # pull requests and runs.
    permissions:
      contents: read
      issues: write
      pull-requests: read
      actions: read
    steps:
      # persist-credentials: false — nothing here pushes, so the job's token
      # is not left in .git/config.
      - uses: ${opts.checkout}
        with:
          persist-credentials: false
      - uses: ${opts.setupBun}
        with:
${opts.setupBunWith}
${opts.setupBunEnv}
${run("Take the model-pins and bun-audit readings", buildDependencyReadingsScript(opts.version))}${run("Gather the release notes and the Dependency Dashboard", buildDependencyInputsScript(dr.updateBot), ghEnv)}${run("Post the week's reading on the Dependency Dashboard", buildDependencyCommentScript(), ghEnv)}${runAlways("Refuse a window that was not fully read", buildWindowRefusalScript())}`;
}
