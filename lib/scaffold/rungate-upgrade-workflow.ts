/**
 * `.github/workflows/rungate-upgrade.yml`, generated — #3114, SC-2824, ADR-031
 * decision 4.
 *
 * A rungate bump is the pin plus a re-scaffold. DDB #2489 took 0.8.49 as the
 * pin and then `bunx rungate scaffold . --fix` rewrote 17 more files, 12 of
 * them workflows; a pin-only bump leaves every generated file at the old
 * version. When a pull request changes the rungate version in `package.json`,
 * this workflow runs `bunx rungate@<new> scaffold . --fix` and pushes the
 * result to the pull request's branch, so the bump and its generated files
 * merge together.
 *
 * ## The token is the consumer's
 *
 * It pushes with `RUNGATE_UPGRADE_TOKEN`, a fine-grained token with Contents
 * and Workflows write access. Not `GITHUB_TOKEN`: a push made with it may not
 * change workflow files (`workflows` is not one of its permission keys) and
 * starts no new workflow run, so the checks would never run on the completed
 * bump. With no token the run says UNMEASURED, pushes nothing, and the pull
 * request stays a pin-only bump that a session completes.
 *
 * ## It commits as one author
 *
 * `RUNGATE_UPGRADE_AUTHOR_NAME` is the name the Renovate config lists in
 * `gitIgnoredAuthors` (SC-2823), so Renovate can still rebase the branch
 * rather than treating the extra commit as a human's edit.
 *
 * ## Emitted only where package.json pins rungate
 *
 * `pinsRungate` decides. rungate does not pin itself, so it gets no copy; a
 * consumer that never installed it has no bump to complete.
 *
 * ## Safe for the reason the pull_request trigger is
 *
 * It is `pull_request`, not `pull_request_target`: a fork's run gets no secret
 * (and the job refuses a fork outright), and the only thing run is the
 * PUBLISHED rungate at the version `package.json` names, never a script from
 * the head. Pull request data reaches the script through `env`, never
 * interpolated into it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The file this module generates, under `.github/workflows/`. */
export const RUNGATE_UPGRADE_WORKFLOW_FILE = "rungate-upgrade.yml";

/** The one job in it. */
export const RUNGATE_UPGRADE_JOB = "complete-the-bump";

/** The secret the consumer stores (ADR-031, "Steps only Jason can take" 3). */
export const RUNGATE_UPGRADE_TOKEN_SECRET = "RUNGATE_UPGRADE_TOKEN";

/** The commit author; the Renovate config's `gitIgnoredAuthors` names the same one. */
export const RUNGATE_UPGRADE_AUTHOR_NAME = "rungate-upgrade";
export const RUNGATE_UPGRADE_AUTHOR_EMAIL = "rungate-upgrade@users.noreply.github.com";

/** Every section a dependency declaration can sit in. */
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

/** The package whose pin a bump changes. */
const PINNED_PACKAGE = "rungate";

/** Whether the tree's `package.json` pins rungate, in any dependency section. */
export function pinsRungate(root: string): boolean {
  const path = join(root, "package.json");
  if (!existsSync(path)) return false;
  try {
    const pkg = JSON.parse(readFileSync(path, "utf-8"));
    return DEP_SECTIONS.some(s => typeof pkg?.[s]?.[PINNED_PACKAGE] === "string");
  } catch {
    // An unreadable package.json is a tree we cannot say pins it.
    return false;
  }
}

/**
 * The step's `run:` body. Exported so `test/rungate-upgrade-workflow.test.ts`
 * executes THIS text, not a paraphrase.
 *
 * Inputs, all by `env`: `BASE_SHA`, `HEAD_REF`, `GITHUB_REPOSITORY`, and
 * `RUNGATE_UPGRADE_TOKEN`. `RUNGATE_UPGRADE_PUSH_URL` replaces the push target
 * and exists for the test, like `CI_READING_TRIES` beside it. The working
 * tree is the pull request's head.
 *
 * Every outcome but a broken tool exits 0: an unchanged pin is a notice, a
 * missing token is UNMEASURED, a branch that moved under the run is a warning
 * (a newer run follows that push). A failing `scaffold` fails the step, which
 * is the red a broken tool should produce.
 */
export function buildRungateUpgradeScript(): string {
  return `# The pin, read from package.json on stdin: the first dependency section that names rungate.
pin() {
  bun -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8"));for(const s of ${JSON.stringify(DEP_SECTIONS)}){const v=p[s]&&p[s].${PINNED_PACKAGE};if(typeof v==="string"){console.log(v);break}}'
}
old=$(git show "$BASE_SHA:package.json" 2>/dev/null | pin || true)
new=$(pin < package.json)
if [ "$old" = "$new" ]; then
  echo "The ${PINNED_PACKAGE} pin did not change in this pull request ($new); nothing to complete."
  exit 0
fi
if [ -z "\${${RUNGATE_UPGRADE_TOKEN_SECRET}:-}" ]; then
  echo "::warning::UNMEASURED — this pull request changes the ${PINNED_PACKAGE} pin ($old -> $new) but the repository stores no ${RUNGATE_UPGRADE_TOKEN_SECRET}, so its generated files were not refreshed and nothing was pushed. The bump is pin-only: run \\\`bunx rungate scaffold . --fix\\\` on this branch, or store the token (Contents and Workflows write)."
  exit 0
fi
if ! printf '%s' "$new" | grep -Eq '^[~^]?[0-9]'; then
  echo "::warning::UNMEASURED — the ${PINNED_PACKAGE} pin '$new' is not a published version, so there is no version to re-scaffold at and nothing was pushed."
  exit 0
fi
echo "Re-scaffolding at ${PINNED_PACKAGE}@$new (was $old)."
bunx ${PINNED_PACKAGE}@"$new" scaffold . --fix
if [ -z "$(git status --porcelain)" ]; then
  echo "The re-scaffold at $new changed nothing; the bump is already complete."
  exit 0
fi
git add -A
git -c user.name="${RUNGATE_UPGRADE_AUTHOR_NAME}" -c user.email="${RUNGATE_UPGRADE_AUTHOR_EMAIL}" commit -q \\
  -m "Re-scaffold at ${PINNED_PACKAGE} $new" \\
  -m "Generated by ${PINNED_PACKAGE} scaffold --fix (${RUNGATE_UPGRADE_WORKFLOW_FILE})."
url="\${RUNGATE_UPGRADE_PUSH_URL:-https://x-access-token:\${${RUNGATE_UPGRADE_TOKEN_SECRET}}@github.com/\${GITHUB_REPOSITORY}.git}"
# Never forced: a branch Renovate rebased under this run is theirs, and that push starts a newer run.
if ! git push -q "$url" HEAD:"refs/heads/$HEAD_REF" 2>push.err; then
  sed "s#\${${RUNGATE_UPGRADE_TOKEN_SECRET}}#***#g" push.err >&2 || true
  rm -f push.err
  echo "::warning::The branch $HEAD_REF moved, or refused the push, while this run re-scaffolded; nothing was forced. A newer run follows a push to it."
  exit 0
fi
rm -f push.err
echo "Pushed the re-scaffold at $new to $HEAD_REF."
`;
}

export interface RungateUpgradeWorkflowOptions {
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
}

/** The whole `rungate-upgrade.yml` body. */
export function buildRungateUpgradeWorkflow(opts: RungateUpgradeWorkflowOptions): string {
  const indent = (text: string, pad: string) =>
    text
      .trimEnd()
      .split("\n")
      .map(line => (line === "" ? "" : `${pad}${line}`))
      .join("\n");

  return `# Managed by rungate — do not edit.
#
# A pull request that changes the ${PINNED_PACKAGE} pin in package.json is completed
# here: this runs \`${PINNED_PACKAGE} scaffold . --fix\` at the new version and pushes the
# result to the pull request's branch, so the bump and the files it generates
# merge together (ADR-031 decision 4). It pushes with the repository secret
# ${RUNGATE_UPGRADE_TOKEN_SECRET}; with none it warns UNMEASURED and pushes nothing.
name: Rungate upgrade

on:
  pull_request:
    types: [opened, synchronize, reopened]
    paths: [package.json]

# A newer push to the branch replaces a run still going.
concurrency:
  group: rungate-upgrade-\${{ github.event.pull_request.number }}
  cancel-in-progress: true

# Read-only: the push is made with the stored token, not this one.
permissions:
  contents: read

jobs:
  ${RUNGATE_UPGRADE_JOB}:
    # A fork's run has no secret and no business pushing.
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ${opts.runsOn}
    steps:
      # The head, with the history the base sha needs, and no credential left in
      # git config: the push names its own.
      - uses: ${opts.checkout}
        with:
          fetch-depth: 0
          ref: \${{ github.event.pull_request.head.sha }}
          persist-credentials: false
      - uses: ${opts.setupBun}
        with:
${opts.setupBunWith}
${opts.setupBunEnv}
      - name: Re-scaffold at the new version and push it to the branch
        env:
          ${RUNGATE_UPGRADE_TOKEN_SECRET}: \${{ secrets.${RUNGATE_UPGRADE_TOKEN_SECRET} }}
          BASE_SHA: \${{ github.event.pull_request.base.sha }}
          HEAD_REF: \${{ github.event.pull_request.head.ref }}
        run: |
${indent(buildRungateUpgradeScript(), "          ")}
`;
}
