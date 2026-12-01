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
 * - **Every pull request to the default branch, with no path filter.** A
 *   required check whose workflow skips a pull request never reports, so a
 *   manifest-only bump would wait forever and Renovate's automerge would
 *   stall behind it. An exclusion, if one is ever needed, goes in CodeQL's
 *   own configuration, which narrows what is analysed and still reports.
 *   Also on a push to the default branch, which is the base every pull
 *   request is compared with, and weekly.
 * - **`javascript-typescript` and `actions`, `build-mode: none`, the default
 *   query suite.** `build-mode` is only accepted with one language per job,
 *   so the languages are a matrix. No `queries:` input is passed: with none,
 *   CodeQL runs its default suite, and `security-extended` is revisited after
 *   a month of alerts (ADR-032, "Not decided here"). The `actions` language
 *   reads every workflow in the tree, the generated ones included.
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
  /** The branches a pull request targets and a push lands on, unquoted. */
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
  pull_request:
    branches:
${branchList}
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
