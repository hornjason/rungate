/**
 * `.github/workflows/security-review.yml`, generated — #3156, ADR-032.
 *
 * CRC-C1 says security review is a separate automated pass. Jason chose
 * CodeQL on #1664 (2026-11-30): GitHub's own code scanning, free on a public
 * repository, running BESIDE the Claude `ai-review` and not instead of it.
 * It is a non-AI scanner, so it adds no AI spend (ADR-032 decision 1).
 *
 * ## Advanced setup, owned by the scaffold (decision 2)
 *
 * Default setup is a repository setting: no test can read it and no
 * re-scaffold can give it to a consumer. So the workflow is generated, one
 * job, `analyze`, named so its own check cannot be read as the `CodeQL`
 * result check code scanning creates from the upload. The job passes
 * whatever it finds; the result check is the one CRC-C2 requires.
 *
 * - **Every pull request, with no path filter and no branch filter.** A
 *   required check whose workflow skips a pull request never reports, so a
 *   manifest-only bump would wait forever and Renovate's automerge would
 *   stall behind it. An exclusion, if one is ever needed, goes in CodeQL's
 *   own configuration, which narrows what is analysed and still reports.
 *   No `branches:` under `pull_request` either, for #1136's reason: a
 *   stacked pull request based on a feature branch would run nothing, and
 *   when its parent merges GitHub retargets it to `main` with an `edited`
 *   event no default trigger hears, so a required check would wait until the
 *   next push. `push` keeps the configured branches: it fires on the base
 *   every pull request is compared with. Weekly as well.
 * - **`merge_group`, with no filter**, as every generated workflow that can
 *   produce a required check carries (#765). A queue builds a
 *   `gh-readonly-queue/…` ref, so a branch filter there matches nothing, and
 *   without the trigger a merge queue waits forever on `CodeQL`.
 * - **`javascript-typescript` and `actions`, `build-mode: none`, the default
 *   query suite.** `build-mode` is only accepted with one language per job,
 *   so the languages are a matrix. No `queries:` input is passed: with none,
 *   CodeQL runs its default suite, and `security-extended` is revisited after
 *   a month of alerts (ADR-032, "Not decided here"). The `actions` language
 *   reads every workflow in the tree, the generated ones included.
 *
 * ## A pull request from a fork: fail-closed (#3334, ADR-032 decision 7)
 *
 * A fork's `pull_request` run gets a read-only `GITHUB_TOKEN` whatever
 * `permissions:` says, so `security-events: write` is downgraded and the
 * upload may be refused. The policy is **fail-closed**: nothing here turns a
 * fork's missing result into a pass. Once `CodeQL` is a required context
 * (ADR-032 Steps, item 2, still to be done), a fork whose check never reports
 * is refused the merge; until then main requires test, ai-review and
 * closing-references only, and nothing refuses it. A maintainer recovers by
 * pushing the commits to a branch in this repository and opening a new pull
 * request from it, where the ordinary token applies; the fork's own pull
 * request keeps its unreported check. So the workflow carries
 *
 * - `pull_request`, never `pull_request_target`, which would run a fork's
 *   change with a write token and secrets;
 * - no `continue-on-error`, because a neutral result is fail-open;
 * - no `if:` that skips forks, because a skipped job reports nothing and
 *   leaves the required check pending with no reason on the page.
 *
 * Whether the upload actually succeeds on a fork's token is UNMEASURED:
 * GitHub's Dependabot guidance says code scanning allows an upload on a
 * `pull_request` run, and public issues report "Resource not accessible by
 * integration" on forks (search results, 2026-12-01, not reproduced).
 * Either answer leaves this policy as it is. The tests assert it across the
 * configs this generator accepts.
 *
 * ## Only where `ci.codeql` is `true` (decision 5, option A)
 *
 * Code scanning on a private repository needs GitHub Code Security, which is
 * bought on a Team or Enterprise plan. Emitted everywhere, the upload would
 * fail on every pull request of a private consumer without the licence. So
 * a consumer gets this file only when its config says `ci.codeql: true`,
 * read exactly: the boolean `true`, not `"true"`, not `1`. A loose reading of
 * a switch that adds a failing check is a check that turns itself on.
 */

/** The file this module generates, under `.github/workflows/`. */
export const SECURITY_REVIEW_WORKFLOW_FILE = "security-review.yml";

/**
 * The one job in it. Not `CodeQL`: that is the name of the result check code
 * scanning creates, which is what a branch protection requires. The job
 * passes whatever the analysis finds.
 */
export const SECURITY_REVIEW_JOB = "analyze";

/**
 * The check code scanning creates from the uploaded results, as ADR-032
 * decision 3 expects it to be named. It has never run here, so Jason's step 2
 * confirms the name from the first run on `main` before requiring it.
 */
export const CODEQL_RESULT_CHECK = "CodeQL";

/** What CodeQL analyses, one matrix row each, all with `build-mode: none`. */
export const CODEQL_LANGUAGES = ["javascript-typescript", "actions"] as const;

/**
 * Does this project run the CodeQL pass? `ci.codeql`, read exactly.
 *
 * Absent, `false`, `"true"` and `1` all answer no: the file is then not
 * generated, and the scaffold says so in its report rather than saying
 * nothing.
 */
export function codeqlEnabled(ci: unknown): boolean {
  return (ci as { codeql?: unknown } | null | undefined)?.codeql === true;
}

export interface SecurityReviewWorkflowOptions {
  /** The `runs-on:` value, already JSON-quoted by the caller. */
  runsOn: string;
  /** The branches a push runs it on, unquoted. Never a pull request filter (#1136). */
  branches: readonly string[];
  /** The pinned `actions/checkout` reference. */
  checkout: string;
  /** The pinned `github/codeql-action/init` reference. */
  init: string;
  /** The pinned `github/codeql-action/analyze` reference. */
  analyze: string;
}

/** The whole `security-review.yml` body. */
export function buildSecurityReviewWorkflow(opts: SecurityReviewWorkflowOptions): string {
  // Globs such as `*` are YAML alias indicators, so each name is emitted as a
  // double-quoted scalar, the way ci.yml's branch list is.
  const branchList = opts.branches.map(b => `      - ${JSON.stringify(String(b))}`).join("\n");
  const matrix = CODEQL_LANGUAGES.map(l => `          - language: ${l}\n            build-mode: none`).join("\n");

  return `# Managed by rungate — do not edit. Customize the ci section of .claude/rungate/config.json.
#
# CodeQL, the separate security pass (ADR-032, #3156). It runs beside
# ai-review, not instead of it. Every pull request gets it, with no path
# filter: a required check whose workflow skips a pull request never reports.
# Generated only where ci.codeql is true, because code scanning on a private
# repository needs a paid GitHub Code Security licence.
name: Security review — CodeQL

on:
  # NO branches: or paths: filter, deliberately. A stacked pull request based
  # on a feature branch would run nothing (#1136), and a skipped pull request
  # leaves a required check pending forever.
  pull_request:
    types: [opened, synchronize, reopened, edited]
  # No filter either: a merge queue builds a gh-readonly-queue/ ref that no
  # branch list matches, and without this a queue waits on CodeQL forever (#765).
  merge_group:
  push:
    branches:
${branchList}
  schedule:
    - cron: "27 5 * * 1"

permissions:
  contents: read

jobs:
  ${SECURITY_REVIEW_JOB}:
    runs-on: ${opts.runsOn}
    # The upload needs security-events: write. actions: read lets the analysis
    # read this run's own workflow details.
    permissions:
      actions: read
      contents: read
      security-events: write
    strategy:
      fail-fast: false
      matrix:
        include:
${matrix}
    steps:
      - uses: ${opts.checkout}
      # No queries: input, so CodeQL runs its default suite.
      - uses: ${opts.init}
        with:
          languages: \${{ matrix.language }}
          build-mode: \${{ matrix.build-mode }}
      - uses: ${opts.analyze}
        with:
          category: "/language:\${{ matrix.language }}"
`;
}

/** security-review.yml with the three consumer-chosen values (runner, push branches, pinned action refs) masked, for comparison by equality. */
export function maskSecurityReview(body: string): string {
  const lines = body
    .split(/\r?\n/)
    .filter(l => !/^# generated-sha: [0-9a-f]+\s*$/.test(l) && !/^ {6}- "/.test(l))
    .map(l => l.trimEnd().replace(/^( {4}runs-on:).*$/, "$1 X").replace(/^(\s*- uses: [^@\s]+)@\S+(\s+#.*)?$/, "$1@X"));
  // Drop trailing empty lines by index, not with /\n+$/: that pattern is quadratic on a long run of newlines (#3990, js/polynomial-redos).
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end--;
  return lines.slice(0, end).join("\n");
}

/** The generator's own output, masked the same way. */
export const GENERATED_SECURITY_REVIEW_SHAPE: string = maskSecurityReview(
  buildSecurityReviewWorkflow({ runsOn: '"x"', branches: ["x"], checkout: "actions/checkout@x", init: "github/codeql-action/init@x", analyze: "github/codeql-action/analyze@x" }),
);
