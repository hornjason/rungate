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
 * `RUNGATE_UPGRADE_AUTHOR_EMAIL` is the address the Renovate config lists in
 * `gitIgnoredAuthors` (SC-2823; Renovate matches that setting against a
 * commit author's e-mail), so Renovate can still rebase the branch rather than
 * treating the extra commit as a human's edit.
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
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { UPGRADE_OWED_HEADING, type Reading } from "./human-steps";
import type { StepState } from "./setup-steps";

/** The file this module generates, under `.github/workflows/`. */
export const RUNGATE_UPGRADE_WORKFLOW_FILE = "rungate-upgrade.yml";

/** The one job in it. */
export const RUNGATE_UPGRADE_JOB = "complete-the-bump";

/** The secret the consumer stores (ADR-031, "Steps only Jason can take" 3). */
export const RUNGATE_UPGRADE_TOKEN_SECRET = "RUNGATE_UPGRADE_TOKEN";

/** The commit author; the Renovate config's `gitIgnoredAuthors` lists the e-mail. */
export const RUNGATE_UPGRADE_AUTHOR_NAME = "rungate-upgrade";
export const RUNGATE_UPGRADE_AUTHOR_EMAIL = "rungate-upgrade@users.noreply.github.com";

/** The CLI command the workflow runs before and after its re-scaffold to say which settings the new version asks for (#4443). */
export const UPGRADE_OWED_COMMAND = "upgrade-owed";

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
    // A package.json that exists and cannot be parsed is not evidence the tree does not pin rungate. Write the workflow: its run step reports UNMEASURED for an unreadable pin, so nothing is hidden and nothing is pushed.
    return true;
  }
}

/**
 * The first step's `run:` body: decide, re-scaffold, commit locally. It holds
 * NO token. Exported so `test/rungate-upgrade-workflow.test.ts` executes THIS
 * text, not a paraphrase.
 *
 * Why the token is not here: this step runs `bunx`, and Bun reads
 * `bunfig.toml` (a `preload` runs code) and `.npmrc` from where it runs. The
 * checkout is the pull request's head, so anyone who can push a branch controls
 * both. So Bun never runs inside the checkout: `bunx` runs from a clean
 * directory, on npm's registry, pointed at the checkout by path, and the
 * secret exists only in the second step, which runs `git push` and nothing
 * else. The scaffold itself may still read the head's files; that is what CI
 * does with them on every pull request, and CI holds no such token.
 *
 * A tracked `bun.lock` that does not record the new version is re-locked here
 * too (#5460, SC-2859): Renovate can leave it at the old release. `bun install
 * --lockfile-only` runs in a scratch folder under the clean directory, on
 * copies of `bun.lock` and every tracked `package.json`, with no `bunfig.toml`
 * and no `.npmrc`, so Bun still never runs in the checkout; the lock is copied
 * back only when it records the new version. The consequence is chosen: a
 * consumer whose resolution needs what the clean folder lacks (a private
 * registry behind `.npmrc`, `patchedDependencies`) gets a RED step naming
 * `bun.lock` and the version, where it used to get a green step and a stale
 * lock. A third outcome is left as it was: when the re-scaffold migrated the pin
 * to a range a lock at the old version satisfies, no install can record the new
 * version, so `bun.lock` is untouched, the step stays green and says UNMEASURED,
 * naming `bun update rungate`. A `bun.lock` already at the new version, or none,
 * is left byte for byte.
 *
 * Inputs, all by `env`: `BASE_SHA`, `HAS_TOKEN` (the string `true` when the
 * repository stores the secret; the value is never here), `DEFAULT_BRANCH`,
 * `GITHUB_REPOSITORY`, `GITHUB_OUTPUT` and `GITHUB_STEP_SUMMARY`.
 * The working tree is the pull request's head. It writes `push=true` to
 * `GITHUB_OUTPUT` only when there is a commit to push, and `owed=true` with
 * `owed_file` only when the new version adds a required check or a variable
 * the repository may not have (#4443). The comparison is the fork point's
 * workflows against the tree after the re-scaffold, and it runs whenever the
 * pin changed, including when the head already carried its re-scaffold and
 * there is nothing to push (#4943).
 *
 * Every outcome but two exits 0: an unchanged pin is a notice, a missing token
 * is UNMEASURED. A failing `scaffold` fails the step, which is the red a broken
 * tool should produce, and so is a re-lock that cannot run or leaves `bun.lock`
 * without `rungate@<new>` (exit 1, an `::error::` naming `bun.lock`).
 */
export function buildRungateUpgradeScript(): string {
  return `root="$PWD"
clean="\${RUNNER_TEMP:-$(mktemp -d)}/rungate-upgrade-clean"
mkdir -p "$clean"
# The pin, read from package.json on stdin by a Bun that is not in the checkout, so no bunfig.toml of the head's is read.
pin() {
  (cd "$clean" && bun -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8"));for(const s of ${JSON.stringify(DEP_SECTIONS)}){const v=p[s]&&p[s].${PINNED_PACKAGE};if(typeof v==="string"){console.log(v);break}}')
}
# The pin this branch forked at, not the base tip: a base that moved its pin since is not a change this pull request made.
fork=$(git merge-base "$BASE_SHA" HEAD 2>/dev/null || true)
if [ -z "$fork" ]; then
  echo "::warning::UNMEASURED — no merge-base between the base and this branch could be read, so whether this pull request changes the ${PINNED_PACKAGE} pin is unknown and nothing was pushed."
  exit 0
fi
old=$(git show "$fork:package.json" 2>/dev/null | pin || true)
new=$(pin < "$root/package.json" || true)
if [ -z "$new" ] && [ -z "$old" ]; then
  echo "::warning::UNMEASURED — no ${PINNED_PACKAGE} pin could be read from this branch's package.json or its fork point, so nothing was pushed."
  exit 0
fi
if [ "$old" = "$new" ]; then
  echo "The ${PINNED_PACKAGE} pin did not change in this pull request ($new); nothing to complete."
  exit 0
fi
if [ "\${HAS_TOKEN:-}" != "true" ]; then
  echo "::warning::UNMEASURED — this pull request changes the ${PINNED_PACKAGE} pin but the repository stores no ${RUNGATE_UPGRADE_TOKEN_SECRET}, so its generated files were not refreshed and nothing was pushed. The bump is pin-only: run \\\`bunx rungate scaffold . --fix\\\` on this branch, or store the token (Contents and Workflows write)."
  exit 0
fi
# An exact version only: it is what gets run, so it is never a range, a tag or a path.
exact='^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$'
if ! [[ "$new" =~ $exact ]]; then
  echo "::warning::UNMEASURED — the ${PINNED_PACKAGE} pin is not an exact published version, so there is no version to re-scaffold at and nothing was pushed."
  exit 0
fi
echo "Re-scaffolding at ${PINNED_PACKAGE}@$new (was \${old:-unpinned})."
# What the tree asks of the repository's settings, before and after (#4443). "Before" is the fork point's workflows, never the head's: a pull request that already carries its re-scaffold (rungate upgrade, a hand bump) has a head equal to "after", so a head snapshot could never read anything as owed (#4943). Git alone extracts them, so no Bun runs in the checkout; a fork with no .github/workflows is an empty tree, which reads as no checks and no variables. A version with no upgrade-owed command is UNMEASURED, never a failed upgrade.
before="$clean/settings-before.json"
owed="$clean/settings-owed.md"
forktree="$clean/fork-tree"
rm -rf "$forktree"
rm -f "$before" "$owed"
mkdir -p "$forktree"
extracted=true
if forkdir=$(git ls-tree "$fork" -- .github/workflows 2>/dev/null); then
  # Only an absent folder reads as no workflows; a git error (ls-tree failing) is not that. A symlink in the fork's tree is never followed: the snapshot would read what it points at.
  if [ -n "$forkdir" ]; then
    (set -o pipefail; git archive "$fork" .github/workflows | tar -x -C "$forktree") || extracted=false
    if [ -n "$(find "$forktree" -type l 2>/dev/null)" ]; then extracted=false; fi
  fi
else
  extracted=false
fi
if [ "$extracted" = "true" ]; then
  (cd "$clean" && BUN_CONFIG_REGISTRY=https://registry.npmjs.org bunx ${PINNED_PACKAGE}@"$new" ${UPGRADE_OWED_COMMAND} snapshot "$forktree" --out "$before") || rm -f "$before"
fi
(cd "$clean" && BUN_CONFIG_REGISTRY=https://registry.npmjs.org bunx ${PINNED_PACKAGE}@"$new" scaffold "$root" --fix)
# A Renovate pin bump can leave a tracked bun.lock at the old version (#5460): the bump would then merge with a lockfile that installs the old release, or fail a frozen install. Set it here. Bun runs in a scratch folder under the clean directory, never the checkout, on copies of bun.lock and every tracked package.json (so a workspace keeps its members) and with no bunfig.toml and no .npmrc, so nothing of the head's configures it. The checkout's bun.lock is replaced only by a lockfile that records the new version; a failure leaves it as it was and the step red, so nothing half-done is pushed.
# The entry the root resolves, not the version string anywhere in the file: a nested "pkg/rungate" entry is not it.
needle="\\"${PINNED_PACKAGE}\\":[[:space:]]*\\[\\"${PINNED_PACKAGE}@$new\\""
# The pin as the re-scaffold left it: a pin under dependencies is migrated to a devDependencies range, which a lock at the old version satisfies, so an install could not be made to record $new and the step must not turn red on a correct bump. That case keeps today's behavior: the lock is left and the reading is UNMEASURED.
after=$(pin < "$root/package.json" || true)
if [ "$after" != "$new" ] && [ -f bun.lock ] && [ ! -L bun.lock ] && git ls-files --error-unmatch bun.lock >/dev/null 2>&1 && ! grep -qE -- "$needle" bun.lock; then
  echo "::warning::UNMEASURED — the re-scaffold left the ${PINNED_PACKAGE} pin in package.json as '\${after:-none}', not the exact $new, so bun.lock could not be re-locked to ${PINNED_PACKAGE}@$new and was left as it was. Run \\\`bun update ${PINNED_PACKAGE}\\\` on this branch (a plain \\\`bun install\\\` keeps a lock that the range already satisfies) and push bun.lock."
elif [ -f bun.lock ] && [ ! -L bun.lock ] && git ls-files --error-unmatch bun.lock >/dev/null 2>&1 && ! grep -qE -- "$needle" bun.lock; then
  echo "bun.lock does not record ${PINNED_PACKAGE}@$new; re-locking it outside the checkout."
  relock="$clean/relock"
  rm -rf "$relock"
  mkdir -p "$relock"
  git ls-files -z -- bun.lock ':(glob)**/package.json' | while IFS= read -r -d '' f; do
    if [ -f "$f" ] && [ ! -L "$f" ]; then
      mkdir -p -- "$relock/$(dirname -- "$f")"
      cp -- "$f" "$relock/$f"
    fi
  done
  if ! (cd "$clean" && cd relock && BUN_CONFIG_REGISTRY=https://registry.npmjs.org bun install --lockfile-only --ignore-scripts); then
    echo "::error::bun.lock still names the old ${PINNED_PACKAGE}: 'bun install --lockfile-only' failed outside the checkout, so bun.lock was not set to ${PINNED_PACKAGE}@$new and nothing was pushed. A private registry behind .npmrc or patchedDependencies cannot be resolved from a clean folder; run \\\`bun install\\\` on this branch and push bun.lock."
    exit 1
  fi
  if [ ! -f "$relock/bun.lock" ] || ! grep -qE -- "$needle" "$relock/bun.lock"; then
    echo "::error::bun.lock does not record ${PINNED_PACKAGE}@$new after 'bun install --lockfile-only', so it was left as it was and nothing was pushed. Run \\\`bun install\\\` on this branch and push bun.lock."
    exit 1
  fi
  cp "$relock/bun.lock" "$root/bun.lock"
fi
if [ -f "$before" ]; then
  (cd "$clean" && BUN_CONFIG_REGISTRY=https://registry.npmjs.org bunx ${PINNED_PACKAGE}@"$new" ${UPGRADE_OWED_COMMAND} report "$root" --before "$before" --repo "$GITHUB_REPOSITORY" --branch "$DEFAULT_BRANCH" --out "$owed") || { rm -f "$owed"; echo "::warning::UNMEASURED — ${PINNED_PACKAGE}@$new could not report the settings it asks for, so whether this upgrade owes a required check or a variable was not read."; }
else
  echo "::warning::UNMEASURED — ${PINNED_PACKAGE}@$new could not take a snapshot of the settings it asks for, so whether this upgrade owes a required check or a variable was not read."
fi
if [ -f "$owed" ]; then
  if [ -n "\${GITHUB_STEP_SUMMARY:-}" ]; then cat "$owed" >> "$GITHUB_STEP_SUMMARY"; fi
  echo "owed=true" >> "$GITHUB_OUTPUT"
  echo "owed_file=$owed" >> "$GITHUB_OUTPUT"
fi
if [ -z "$(git status --porcelain)" ]; then
  echo "The re-scaffold at $new changed nothing; the bump is already complete."
  exit 0
fi
git add -A
git -c user.name="${RUNGATE_UPGRADE_AUTHOR_NAME}" -c user.email="${RUNGATE_UPGRADE_AUTHOR_EMAIL}" commit -q \\
  -m "Re-scaffold at ${PINNED_PACKAGE} $new" \\
  -m "Generated by ${PINNED_PACKAGE} scaffold --fix (${RUNGATE_UPGRADE_WORKFLOW_FILE})."
# A re-scaffold that cannot finish pushes itself forever: the push starts this workflow again and the next run writes one more blank line (#5038). A commit that changes nothing but blank lines and the generated-sha header is noise; the second one in a row, after this workflow's own, is not pushed.
noise_only() {
  [ -n "$(git diff --no-renames --name-only "$1^" "$1")" ] || return 1
  # A mode change, a file added or removed, or a binary file is content, never noise.
  [ -z "$(git diff --no-renames --summary "$1^" "$1")" ] || return 1
  if git diff --no-renames --numstat "$1^" "$1" | grep -q '^-'; then return 1; fi
  lines="$(git diff --no-renames --no-color -U0 "$1^" "$1" | awk '/^diff --git /{h=0} /^@@/{h=1; next} h')"
  [ -z "$(printf '%s\\n' "$lines" | grep -E '^[+-]' | grep -vE '^[+-][[:space:]]*$' | grep -vE '^[+-]# generated-sha: [0-9a-f]+[[:space:]]*$')" ] || return 1
  # Growth only: a commit that takes blank lines out is the repair, and is pushed.
  [ "$(printf '%s\\n' "$lines" | grep -cE '^[+][[:space:]]*$')" -ge "$(printf '%s\\n' "$lines" | grep -cE '^-[[:space:]]*$')" ]
}
if git rev-parse -q --verify HEAD~1 >/dev/null \\
  && [ "$(git log -1 --format=%ae HEAD~1)" = "${RUNGATE_UPGRADE_AUTHOR_EMAIL}" ] \\
  && case "$(git log -1 --format=%s HEAD~1)" in "Re-scaffold at "*) true;; *) false;; esac \\
  && noise_only HEAD && noise_only HEAD~1; then
  git reset -q --hard HEAD~1
  echo "::warning::The re-scaffold at $new changed only blank lines and the generated-sha header, and so did the one before it from this workflow. Nothing was pushed: pushing would start this workflow again, and a scaffold that is not idempotent on its own output would repeat it. Re-run \\\`bunx ${PINNED_PACKAGE} scaffold . --fix\\\` by hand and report what it rewrites."
  exit 0
fi
echo "push=true" >> "$GITHUB_OUTPUT"
`;
}

/**
 * The second step's `run:` body: push the commit the first step made. The only
 * step that holds the token, and it runs no Bun and no script from the head.
 *
 * Inputs by `env`: `RUNGATE_UPGRADE_TOKEN`, `HEAD_REF`, `GITHUB_REPOSITORY`;
 * `RUNGATE_UPGRADE_PUSH_URL` replaces the target and exists for the test.
 * Never forced: a branch Renovate rebased under this run is theirs, and that
 * push starts a newer run, so a non-fast-forward rejection is a warning. Any
 * other refusal is red: the token is wrong, and a green run would hide that.
 */
export function buildRungateUpgradePushScript(): string {
  return `url="\${RUNGATE_UPGRADE_PUSH_URL:-https://x-access-token:\${${RUNGATE_UPGRADE_TOKEN_SECRET}}@github.com/\${GITHUB_REPOSITORY}.git}"
# --no-verify: the scaffold wrote rungate's pre-push hook into this checkout, and a hook must not run with the token in its environment.
if ! git push --no-verify -q "$url" HEAD:"refs/heads/$HEAD_REF" 2>push.err; then
  sed "s#\${${RUNGATE_UPGRADE_TOKEN_SECRET}}#***#g" push.err >&2 || true
  # A branch that moved under the run is a race, and a newer run follows that push.
  # Any other refusal (a token without Workflows write, an expired one) is a
  # misconfiguration the owner has to see, so it is red and says what to check.
  if grep -Eq 'non-fast-forward|fetch first|\(stale info\)' push.err; then
    rm -f push.err
    echo "::warning::The branch $HEAD_REF moved while this run re-scaffolded; nothing was forced. A newer run follows a push to it."
    exit 0
  fi
  rm -f push.err
  echo "::error::GitHub refused the push of the re-scaffold to $HEAD_REF. Check that ${RUNGATE_UPGRADE_TOKEN_SECRET} is current and has Contents and Workflows write on this repository; the re-scaffold changes workflow files."
  exit 1
fi
rm -f push.err
echo "Pushed the re-scaffold to $HEAD_REF."
`;
}

/**
 * The comment step's `run:` body (#4443): post the settings an upgrade owes as
 * ONE pull-request comment, opening `rungate upgrade: settings owed`. A later run
 * on the same pull request edits that comment instead of adding another.
 *
 * Inputs by `env`: `GH_TOKEN` (the job's `GITHUB_TOKEN`, `pull-requests: write`),
 * `GITHUB_REPOSITORY`, `PR_NUMBER`, `OWED_FILE`. It runs no Bun and no script from
 * the head; `OWED_FILE` is a path under the runner's temp folder.
 */
export function buildRungateUpgradeCommentScript(): string {
  return `heading=${JSON.stringify(UPGRADE_OWED_HEADING)}
api="repos/$GITHUB_REPOSITORY"
id=$(gh api "$api/issues/$PR_NUMBER/comments" --paginate --jq ".[] | select(.user.login == \\"github-actions[bot]\\" and (.body | startswith(\\"$heading\\"))) | .id" | head -n 1 || true)
if [ -n "$id" ]; then
  gh api -X PATCH "$api/issues/comments/$id" -F body=@"$OWED_FILE" > /dev/null
  echo "Updated the '$heading' comment."
else
  gh api -X POST "$api/issues/$PR_NUMBER/comments" -F body=@"$OWED_FILE" > /dev/null
  echo "Posted the '$heading' comment."
fi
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

# Read-only: the push is made with the stored token, not this one. The one write
# the job has is the settings-owed comment, in its own step (#4443).
permissions:
  contents: read

jobs:
  ${RUNGATE_UPGRADE_JOB}:
    # A fork's run has no secret and no business pushing.
    if: github.event.pull_request.head.repo.full_name == github.repository
    permissions:
      contents: read
      pull-requests: write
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
      # No token in this step: it runs Bun, and the head's bunfig.toml could run code.
      - name: Re-scaffold at the new version
        id: scaffold
        env:
          HAS_TOKEN: \${{ secrets.${RUNGATE_UPGRADE_TOKEN_SECRET} != '' }}
          BASE_SHA: \${{ github.event.pull_request.base.sha }}
          DEFAULT_BRANCH: \${{ github.event.repository.default_branch }}
        run: |
${indent(buildRungateUpgradeScript(), "          ")}
      # The only step that holds GITHUB_TOKEN: it runs gh and nothing else, so the head's bunfig.toml cannot reach it.
      - name: Say which settings the upgrade owes
        continue-on-error: true   # a failed comment must never skip the push that completes the bump
        if: steps.scaffold.outputs.owed == 'true'
        env:
          GH_TOKEN: \${{ github.token }}
          PR_NUMBER: \${{ github.event.pull_request.number }}
          OWED_FILE: \${{ steps.scaffold.outputs.owed_file }}
        run: |
${indent(buildRungateUpgradeCommentScript(), "          ")}
      # The only step that holds the token, and it runs git and nothing else.
      - name: Push the re-scaffold to the branch
        if: steps.scaffold.outputs.push == 'true'
        env:
          ${RUNGATE_UPGRADE_TOKEN_SECRET}: \${{ secrets.${RUNGATE_UPGRADE_TOKEN_SECRET} }}
          HEAD_REF: \${{ github.event.pull_request.head.ref }}
        run: |
${indent(buildRungateUpgradePushScript(), "          ")}
`;
}

// ── What setup reads of it (SC-2858, ADR-050) ───────────────────

/** What `scaffold --setup` took of the workflow and its secret: the workflow's presence, the repository's secret names, and the repository they were listed for. */
export interface UpgradeTokenReading {
  workflow: Reading<boolean>;
  secrets: Reading<string[]>;
  slug: string | null;
}

/** Whether the tree carries `.github/workflows/rungate-upgrade.yml`. A path that cannot be statted is UNMEASURED, never absent. */
export function readUpgradeWorkflowPresent(root: string): Reading<boolean> {
  const path = join(root, ".github", "workflows", RUNGATE_UPGRADE_WORKFLOW_FILE);
  try {
    statSync(path);
    return { kind: "READ", value: true };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT" || (e as NodeJS.ErrnoException)?.code === "ENOTDIR") return { kind: "READ", value: false };
    return { kind: "UNMEASURED", why: `.github/workflows/${RUNGATE_UPGRADE_WORKFLOW_FILE} could not be read (${(e as Error).message})` };
  }
}

/**
 * The setup row's state. With the workflow present and the secret off the
 * repository's list, the workflow warns UNMEASURED and pushes nothing, so the
 * step is OWED: never `SETUP: nothing owed`. The secret is read by NAME (GitHub
 * matches a name without regard to case); its value and scope cannot be read,
 * and the MET line says so.
 */
export function upgradeTokenState(r: UpgradeTokenReading | undefined): StepState {
  if (r === undefined) return { kind: "UNMEASURED", why: `whether ${RUNGATE_UPGRADE_WORKFLOW_FILE} would push is not read: no reading was taken` };
  if (r.workflow.kind === "UNMEASURED") return { kind: "UNMEASURED", why: r.workflow.why };
  if (!r.workflow.value) return { kind: "MET", detail: `no ${RUNGATE_UPGRADE_WORKFLOW_FILE} in this tree, so nothing pushes with ${RUNGATE_UPGRADE_TOKEN_SECRET}` };
  if (r.secrets.kind === "UNMEASURED") return { kind: "UNMEASURED", why: `${RUNGATE_UPGRADE_WORKFLOW_FILE} pushes with ${RUNGATE_UPGRADE_TOKEN_SECRET}, but the repository secrets could not be listed (${r.secrets.why})` };
  if (r.secrets.value.some(n => n.toLowerCase() === RUNGATE_UPGRADE_TOKEN_SECRET.toLowerCase())) {
    return {
      kind: "MET",
      detail: `${RUNGATE_UPGRADE_TOKEN_SECRET} is on the repository's secret list`,
      unread: `${RUNGATE_UPGRADE_TOKEN_SECRET}'s value and scope (Contents and Workflows write) cannot be read from the list`,
    };
  }
  const repo = r.slug === null ? "" : ` -R ${r.slug}`;
  return {
    kind: "OWED",
    command: `gh secret set ${RUNGATE_UPGRADE_TOKEN_SECRET}${repo}   # a fine-grained token with Contents and Workflows write; without it ${RUNGATE_UPGRADE_WORKFLOW_FILE} pushes nothing and a rungate bump merges pin-only`,
  };
}
