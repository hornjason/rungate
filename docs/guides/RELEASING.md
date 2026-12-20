---
doc-type: guide
status: active
updated: 2026-12-04
---

# Releasing rungate

Everything here was learned by getting it wrong. `.github/workflows/release.yml`
already explains **why** each guard in the pipeline exists, at length. What was
never written down is the **sequence** — and the sequence is what fails, because
three of its steps are counter-intuitive and none of them is enforced.

On 2026-11-04 (v0.8.11) and again on 2026-11-13 (v0.8.18), a release was cut,
failed, and had to be re-cut under a new version number. Every cause is below.

## Every release is cut twice from one tree

Decided in ADR-036 (#3139): a release reaches `latest` only after this
repository has run it. So each release is two cuts of one tree, and "The
sequence" below is run once for each.

| | Candidate | Final |
|---|---|---|
| Version and tag | `X.Y.Z-rc.N`, tag `vX.Y.Z-rc.N` | `X.Y.Z`, tag `vX.Y.Z` |
| Worktree branches off | `origin/main` | the last candidate's tag, `vX.Y.Z-rc.N` (step 2) |
| Published to | `next`; `latest` does not move | `latest` |
| Step 6 reads | `release-wait.ts --version X.Y.Z-rc.N` | `release-wait.ts --version X.Y.Z` |
| Release issue and PR | the version's one issue; the PR says `Refs #<issue>` and closes nothing | the same issue; the PR says `Fixes #<issue>` |

**The candidate.** `release.yml` publishes a prerelease with `--tag next`, and
`scripts/release-guard.ts --phase dist-tag` decides that, so `latest` still
names the previous final and no consumer moves. Step 3's `scaffold . --fix`
pins every workflow at the candidate, and the candidate's PR merges, so every
workflow on `main` runs it. The standing line names the candidate on both
halves once it is on `next`. A consumer that wants to go first, ahead of the
soak, runs `bunx rungate@next scaffold . --fix`; `ci.reviewPin` still holds one
job at one version. The candidate's postflight polls for 20 minutes
(`POSTFLIGHT_CANDIDATE_BUDGET_MS`, #3748), because npm's receipt waiver covers a
final and never a candidate: rc.1's run read the version absent over 120 s and
npm served it about 7 minutes after the publish. A version that never appears
still ends UNMEASURED; never re-tag or re-run a publish that landed.

**The soak.** A candidate has soaked when three pull requests merged into `main`
while `main`'s workflows were the candidate's own. The guard counts them from
git: merges after the candidate's tag whose parent commit's
`.github/workflows/` is byte-identical to the tag's. The candidate's own merge
does not count, and neither does a merge after a generator change has rewritten
the workflow text, whatever its pins say. So a change to `.github/workflows/`
on `main` during the soak ends it: the merge that makes the change still
counts (its parent still has the candidate's workflows), but every merge after
it does not, and step 4b refuses a final if `release-rehearsal.yml` on `main` differs from the final's.
Cut a new candidate. The count cannot see two things: a
merge labelled `ai-review-override` counts though no review ran, and it judges no
run green or red beyond the required checks every merge already passed.

**The candidate's PR merges with a merge commit, not a squash.** The guard
counts merges against the candidate's tag, and it refuses a final whose
candidate tag is not on `main` (`<tag> is not on origin/main`). Step 5 tags a
branch commit, and a squash merge leaves that commit on no path to `main`. A
merge commit puts it there. So the candidate's step 9 is
`gh pr merge <N> -R hornjason/rungate --merge --match-head-commit "$SHA"`. The
final's PR is not read by this check, and merges as step 9 says.

**The final.** Cut from the last candidate's commit, not from `main`. Step 2's
worktree line for it is
`git worktree add -b "$BRANCH" "$WT" vX.Y.Z-rc.N`, and a lane worker's is
step 2's worker block with `CUT_BASE=vX.Y.Z-rc.N`: a new branch on the tag, never
its own `w/` branch reset to the tag's tree.
The final's tree must equal the candidate's with every occurrence of the candidate's version
replaced by the final's. That is every file that holds the candidate's version
string, `package.json` and the workflow pins among them: after step 3,
`git grep -l 'X.Y.Z-rc.N'` must list nothing. `SUCCESS.md`'s standing line is
the one other difference, which step 3 rewrites.
`release.yml` refuses any other difference, and a final tagged from `main`
differs by whatever merged since the candidate. It also refuses a final with
fewer than the three soak merges
(`lib/release-soak.ts`, run by `scripts/release-guard.ts --phase preflight`).
Work merged during the soak is not in the final. It goes into the next
candidate. The same holds for `release.yml` and the guard themselves: the
final runs the copies in the candidate's tree.

**A failed soak cuts a new candidate, never a patched final.** The fix merges to
`main` and ships as `vX.Y.Z-rc.N+1`, and the soak starts over, because the final
must match the last candidate's tree. A release that goes red for a reason
outside the tree (the live board, see "A failed release costs a version
number") needs no tree change: re-cut it from the same candidate under the next
patch number of the same MAJOR.MINOR. A re-cut that changes MAJOR.MINOR changes
the harness dependency range, so it is a new candidate.

**Not yet measured.** That a merge commit is accepted on `main` and that
`verify-merge-ref.ts --after-merge` reads one as it reads a squash: the
repository allows the strategy, and neither reading has been taken on a release
PR. Whether npm's trusted publishing accepts
`npm publish --tag next` has not been read. The first candidate's release run is
that reading. If it is refused, the run fails at the Publish step after the
suite and spends that candidate's number, not a final's. There is no expedite
path: a security fix that cannot wait for three merges has none, and a final with
no soaked candidate is refused.

## The sequence

Do these in order. Every step below has failed at least once when it was
skipped or reordered. `X.Y.Z` is the version you are cutting; for a candidate it
reads `X.Y.Z-rc.N` (the table above says which cut changes which step). The
branch and worktree a cut uses are two names, `BRANCH` and `WT`, set once in
step 1b and read by every later step, which stops when either is unset. Cutting
alone, they are `rg/release-<XYZ>` and `~/Projects/rg-wt-rel-<XYZ>` (`XYZ` is the
version without its punctuation, with `rcN` added for a candidate). A lane
worker dispatched on the release issue already has a worktree and a
`w/<N>-<worker>` branch. For a candidate, it sets `BRANCH` to that `w/<N>-<worker>`
branch, because a dispatched branch starts at `origin/main`, which is where a
candidate starts, provided a fetch shows nothing merged since (step 2 gives the
check). For a final, it keeps `BRANCH` as `rg/release-<XYZ>` and step 2's worker
block cuts it in the worker's worktree at the last candidate's tag, because a
`w/` branch is cut off `main` at some later commit than that tag, and a final
cut on it would revert what merged between the two. Either way it sets `WT` to
that worktree's absolute path (step 1b). A final also reads these
steps from `origin/main`'s guide (`git show origin/main:docs/guides/RELEASING.md`),
never from the copy in a worktree cut at the candidate's tag, because a step
added since the candidate is on `main` only (step 5's preflight was missing from
the 0.8.64 final's worktree copy). The `bun` scripts read their own token, in this order:
`GITHUB_TOKEN`, `GH_TOKEN`, then the login `gh` holds, read in the script and
never passed on a command line (#3883). With none of the three they come back
UNMEASURED and name the missing login: run `gh auth login`. Never put
`gh auth token` in a command substitution: the permission classifier refuses
it. Step 2b reads a user-level project board, which the lane account may not
see; it runs with `GH_TOKEN` unset so it answers as the login `gh` holds, and
that login must be the owner's (`gh auth switch`).

Run one numbered step at a time. Any step with more than one command runs
inside `( set -euo pipefail … )`. So a failure stops that step and nothing
after it runs. An `exit` leaves only the subshell, never your terminal. Keep
the wrapper when you copy a step.

```bash
# 0. File the release issue, titled `Release X.Y.Z: ...`. File from
#    ~/Projects/rungate, without --repo. The body needs the sections the filing
#    gate asks for and the line "This serves no criterion: a release." #2195 is
#    a worked example.
#    File ONE per version, not one per cut (#4303). The candidate's PR (every
#    -rc.N) says `Refs #N` and closes nothing: closing-references owes no
#    closing reference to a `chore(release): X.Y.Z-rc.N` PR whose body says
#    `Refs #N` for an open issue titled `Release X.Y.Z...`. The final's PR says
#    `Fixes #N` and closes it. A final, a closed issue or another title is
#    refused as any PR closing no issue is, and an issue the tracker cannot
#    read is UNMEASURED and refused. No new filing and no hand reopen. As with
#    the #3888 rule below, this holds from the rungate release that carries
#    #4303 and once the workflow's pin is on it; an earlier pin still refuses a
#    candidate's PR that closes nothing.
#    Never close an issue that carries a criterion (#3750, #3768 did): the
#    carrier is the criterion's only open issue, and closing it leaves
#    board-conformance F2 reading "names no open issue" until somebody reopens
#    it. From the rungate release that carries #3888, and once the workflow's
#    pin is on it (0.8.58 never reads the title), closing-references refuses
#    a `chore(release)` PR that closes one, when RUNGATE_REQUIRE_CLOSING_REF is
#    "true" (an annotation otherwise); until then, check by hand.
#    criterion-successor re-carries it when a close slips past.

# 1. What the registry serves now = PUBLISHED below
npm view rungate version

# 1b. Name the branch and the worktree, once. Every later step reads these two
#    names and stops when either is unset, so set them in the terminal that
#    runs the steps, and again at the top of each step when your tool starts a
#    fresh shell per command. Cutting alone, step 2 makes both:
BRANCH=rg/release-XYZ; WT=~/Projects/rg-wt-rel-XYZ; CUT_BASE=origin/main; export BRANCH WT CUT_BASE
#    A lane worker cutting a candidate sets BRANCH=w/<N>-<worker>, the branch it
#    was dispatched on, written out. A lane worker cutting a final keeps
#    BRANCH=rg/release-XYZ, which step 2 cuts at the candidate's tag. Either
#    way it sets WT to the absolute path of the worktree it was dispatched in,
#    written out, never read from the current directory: a fresh shell starts
#    in the launch directory, which may be the shared checkout, and `${WT:?}`
#    refuses an empty value, not a wrong one.
#      BRANCH=w/<N>-<worker>; WT=/absolute/path/of/your/worktree; CUT_BASE=<origin/main, or step 4's DA entry commit>; export BRANCH WT CUT_BASE
#    A final whose `rg/release-XYZ` is already on origin from an earlier
#    attempt (`git ls-remote --heads origin rg/release-XYZ` prints a line) sets
#    BRANCH=rg/release-XYZ-final instead, and step 2 cuts it at the candidate's
#    tag. Never delete or force-push the old branch.

# 2. Branch off main in a worktree (never the primary checkout), and install.
#    This is where the two cuts part. A candidate branches off origin/main, unless
#    step 4 named a DA entry's merge commit as `CUT_BASE`, and then it branches off
#    that commit. Step 2 takes its base from `CUT_BASE`, which every path sets on
#    purpose (step 1b) and the block refuses to run without: a `BASE` left in the
#    shell is ignored. A lane worker then sets BRANCH as a final does (step 1b),
#    and runs the final's lane-worker block below with CUT_BASE set to that commit:
#    its `w/` branch fails the candidate block's merge-base check, which wants
#    main's current tip, and a BASE commit is never that once a PR has merged
#    since. A final branches off the last candidate's tag, so its tree is the one that
#    soaked: set CUT_BASE to that tag, `CUT_BASE=vX.Y.Z-rc.N`. A final branched off
#    main differs from the candidate by whatever merged since, and is refused.
( set -euo pipefail
  : "${BRANCH:?}" "${WT:?}"
  BASE=${CUT_BASE:?step 2 needs CUT_BASE: origin/main, or the DA entry commit from step 4}   # a candidate: origin/main or step 4's DA entry commit; a final: vX.Y.Z-rc.N
  git -C ~/Projects/rungate fetch -q origin --tags
  echo "cutting at BASE=$BASE ($(git -C ~/Projects/rungate rev-parse --short "$BASE"))"   # read it: a candidate is origin/main or step 4's DA entry
  git -C ~/Projects/rungate worktree add -b "$BRANCH" "$WT" "$BASE"
  cd "$WT" && bun install --frozen-lockfile )
#    A lane worker has its worktree already, and the shared checkout is not its
#    to run git in, so instead of the block above it uses its own worktree.
#
#    A lane worker cutting a candidate cuts no second branch: it stays on its
#    own `w/<N>-<worker>` branch (BRANCH, step 1b), which starts at origin/main,
#    where a candidate starts, provided nothing merged since dispatch. The
#    fetch and the merge-base line are that check: a branch behind main fails
#    it, and `git merge origin/main` brings the branch up to date before this
#    block runs again.
#      ( set -euo pipefail
#        : "${BRANCH:?}" "${WT:?}"
#        cd "$WT"
#        [ "$(git rev-parse --show-toplevel)" = "$WT" ]   # WT is a worktree root, not a subfolder
#        [ "$(git branch --show-current)" = "$BRANCH" ]   # on the w/ branch BRANCH names
#        [ "$(git branch --show-current)" != main ]       # and not on main
#        [ "$(git rev-parse --absolute-git-dir)" != "$(git rev-parse --path-format=absolute --git-common-dir)" ]   # a linked worktree, never the shared checkout
#        [ -z "$(git status --porcelain)" ]               # clean
#        git fetch -q origin
#        [ "$(git merge-base HEAD origin/main)" = "$(git rev-parse origin/main)" ]   # nothing merged since dispatch
#        bun install --frozen-lockfile )
#    A lane worker cutting a final cuts the release branch in its own worktree.
#    The branch starts at CUT_BASE, the same commit the block above starts at, so
#    a final's merge-base with main is the candidate's tag and its squash
#    reverts nothing. The worker's own `w/` branch stays where it is:
#      ( set -euo pipefail
#        : "${BRANCH:?}" "${WT:?}"
#        BASE=${CUT_BASE:?step 2 needs CUT_BASE: the last candidate tag, vX.Y.Z-rc.N}
#        cd "$WT"
#        [ "$(git rev-parse --show-toplevel)" = "$WT" ]   # WT is a worktree root, not a subfolder
#        [ "$(git branch --show-current)" != main ]       # and not on main
#        [ "$(git rev-parse --absolute-git-dir)" != "$(git rev-parse --path-format=absolute --git-common-dir)" ]   # a linked worktree, never the shared checkout
#        [ -z "$(git status --porcelain)" ]               # clean: a switch carries uncommitted edits onto the release branch
#        git fetch -q origin --tags
#        git switch --no-track -c "$BRANCH" "$BASE"
#        bun install --frozen-lockfile )

# 2b. The pre-flight, IN that worktree: the red that costs a version number
#    if found after tagging. It reads the LIVE board and must run on
#    the tree being released; the primary checkout can be far behind (#2207).
#    If it is red, nothing is tagged and nothing is spent: fix the board and
#    re-run only this line. The worktree from the block above stays.
#    2b stays as written (ADR-042 Decision 1): run by hand there is no
#    GITHUB_EVENT_NAME, so the live-board items still run here. Only
#    release.yml's own `bun test` (a push of the tag) stops running them.
#    A final's worktree is the last candidate's tag, older than main by the
#    whole soak. A criterion main ticked during the soak reads as done here
#    ("ticked on main after this tree" on the declared-work reading), so its
#    closed carrier needs no hand reopen (#4167).
(cd "${WT:?}" && env -u GH_TOKEN bun test test/stage-ladder.test.ts)

# 3. In the worktree: bump, standing line, pins. Steps 3 to 6 each cd into
#    it, because a cd inside one step's subshell does not carry to the next.
#    package.json  "version": "X.Y.Z"
#    SUCCESS.md    - **Distribution standing (<today>)** — tree `X.Y.Z`, published `rungate@<PUBLISHED>`.
#                  (CLAUDE.md allows this one line in a worktree; SUCCESS.md is
#                  otherwise DA-owned, so touch nothing else in it.)
#    A final also holds to the soak's rule: no other change. Every file naming
#    the candidate's version gets the final's, so `git grep -l 'X.Y.Z-rc.N'`
#    must list nothing before you commit, and `git checkout --` below must not
#    undo one of them. If the grep lists a file that is not a pin (a test
#    fixture, say), stop: a final cannot change it. Fix it on `main`, ship the fix
#    in the next candidate, and cut the final from that one. `test/release-soak.test.ts`
#    ("no file under test/ names package.json's version") catches it in a candidate.
#    The pin in .github/workflows/closing-references.yml moves with the others,
#    and the run-proof recorder reads it from git: its window start is the
#    commit time of the first-parent commit that set that pin to its current
#    version (`readRunProofWindowStart`, lib/pre-pr-evidence-reading.ts). No
#    test or constant is edited for it. A final of the same `X.Y.Z` as its
#    candidate (`0.8.57-rc.1` to `0.8.57`) does not move the start: the
#    reading takes the version before the suffix.
( set -euo pipefail
  cd "${WT:?}"
  bun bin/rungate.ts scaffold . --fix   # moves every `bunx rungate@` pin
  git status --short )                  # only package.json, SUCCESS.md and .github/workflows/*
                                        # (each workflow's line 1
                                        # `# generated-sha:` stamp moves with its pins: the soak
                                        # guard accepts exactly that stamp);
                                        # `git checkout --` anything else (CODE-MAP.md churns)

# 4. Census
(cd "${WT:?}" && bun scripts/census-routing.ts)   # prints a `bun test --timeout <local budget> …` line (the budget is already on it, #4093); run it as (cd "$WT" && <that line>)
#    EXPECTED: test/distribution-standing.test.ts fails 2 cases ("no release
#    run for it in flight"). They clear once the tag's release.yml run starts
#    (#1266). A final's laptop census can fail a third case in
#    test/project-state-currency.test.ts:
#    "no PR has landed since the last recorded session"
#    On a laptop it reads origin/main, where the soak's merges are dated
#    after the tree's newest session; a tag push and the rehearsal read the
#    tree's own history (`historyRef`, #3770). Read that one file as the
#    rehearsal reads it, and it must pass (27 of 27 at v0.8.65-rc.0); if it
#    fails there, step 4b's reader refuses the rehearsal. The rehearsal's
#    reading also fails when project-state.json's newest session
#    predates PRs merged since. project-state.json is DA-owned (CLAUDE.md,
#    #296), so a release worker cannot clear it: it posts `Blocked:` on the
#    release issue, naming the DA session entry it needs, and stops before 4b
#    (the 0.8.67-rc.0 worker, #4691, waited for PR #4681's session 128).
#    If currency reads SHORT, ask the helm for the DA session entry. Once it
#    merges, the cut's base is that entry's merge commit, not main's tip, so a
#    later merge can't turn the rehearsal red: set `CUT_BASE=<the entry's merge
#    commit>` and restart at step 2. (#4999: the 0.8.71 candidate, #4992, cut
#    from #4984's merge commit.) The stopped cut pushed nothing, so discard it
#    first: cutting alone, `git worktree remove --force "$WT"` and
#    `git branch -D "$BRANCH"` (or set new BRANCH and WT names); a lane worker,
#    read `git diff`, then `git restore .` to drop step 3's uncommitted edits,
#    and a lane worker sets a new BRANCH name (the old one exists, and the
#    final's block's `git switch -c` refuses it).
#    Every cut reads this one file as the rehearsal reads it:
(cd "${WT:?}" && GITHUB_WORKFLOW="Release rehearsal" bun test test/project-state-currency.test.ts)
#    ANY OTHER red: stop and fix it before tagging.

# 4b. release.yml's test command, once, on release.yml's own runner: plain
#    `bun test`, not sharded. CI runs four shards, and each one runs its files
#    in a different order and process from release.yml's single run. That
#    difference alone stopped v0.8.50 (#3130): CI was green, and in the
#    unsharded run one file's `bun install` broke a later file's sandbox.
#    It runs on GitHub's runner, not on this Mac (#3421): under fleet load the
#    local run of 0.8.54 took 3 hours with 250 timeouts, and that reading
#    cannot tell an order-dependent failure from load. The workflow is
#    .github/workflows/release-rehearsal.yml: release.yml's checkout, fetch,
#    setup, install and test steps, byte for byte, with no tag, publish or
#    write. Commit and push the branch first, so the run reads the commit you
#    are on; it takes about 17 minutes. `gh workflow run` can only
#    dispatch a workflow that is on the default branch, which it is once #3421
#    has merged.
( set -euo pipefail
  : "${BRANCH:?}" "${WT:?}"
  cd "$WT"
  rm -f "$(git rev-parse --git-path release-rehearsal-accepted)"   # first, so a 4b that stops anywhere before the reader leaves no earlier accepted SHA for step 5 (#4313)
  git diff --quiet || git commit -am "release: X.Y.Z"   # a clean tree (a re-run of 4b) skips the commit
  git push -u origin "$BRANCH"
  git fetch -q origin main
  git diff --quiet origin/main -- .github/workflows/release-rehearsal.yml \
    || { echo "UNMEASURED: the branch's rehearsal differs from main's, which the guard checked: no tag"; exit 1; }
  BEFORE=$(gh run list --workflow release-rehearsal.yml --branch "$BRANCH" \
          --limit 1 --json databaseId --jq '.[0].databaseId // 0')   # the newest run before the dispatch (#4313)
  gh workflow run release-rehearsal.yml --ref "$BRANCH"
  HEAD_SHA=$(git rev-parse HEAD)
  RUN=""
  for _ in $(seq 1 12); do        # the run takes a moment to exist: poll, do not guess
    RUN=$(gh run list --workflow release-rehearsal.yml --branch "$BRANCH" \
          --limit 5 --json databaseId,headSha \
          --jq "map(select(.headSha == \"$HEAD_SHA\" and .databaseId > $BEFORE)) | .[0].databaseId // empty") || RUN=""
    [ -n "$RUN" ] && break
    sleep 10
  done
  [ -n "$RUN" ] || { echo "UNMEASURED: no rehearsal run for $HEAD_SHA: no tag"; exit 1; }
  bun scripts/release-wait.ts --run "$RUN" --wait-only >/dev/null || true   # a red run exits 0 and the reader judges it; an unfinished one exits 1 and the reader refuses it
#    (release-wait reads `gh run view` once a minute for up to 45 minutes and waits past a failed read, a
#    rate-limit 403 included; a `gh run watch` polls every 3 s by default, 1,094 REST requests in one
#    17.5-minute rehearsal, and died on a 403 with the run still going, #4428)
  bun scripts/release-rehearsal-read.ts --run "$RUN" --sha "$HEAD_SHA" )   # exits non-zero unless it ACCEPTED
#    Record the run URL it prints on the release issue: it is the step 4b reading.
#    scripts/release-rehearsal-read.ts owns the acceptance (#3542; its tests:
#    test/release-rehearsal-read.test.ts). It ACCEPTS a run that is completed and
#    succeeded, or completed and failed with exactly step 4's two
#    distribution-standing cases and nothing else (a third failing case, one
#    missing, or an error outside a test is REFUSED). A run that is cancelled,
#    timed out, has no conclusion, is another commit's or another workflow's, or
#    whose log cannot be read reads UNMEASURED, and UNMEASURED means no tag. It
#    removes any earlier marker first and writes the accepted SHA to
#    `$(git rev-parse --git-path release-rehearsal-accepted)` last, only on
#    ACCEPTED: step 5 tags that SHA. A failed run whose log has no closing
#    ` N fail` / `Ran N tests` summary also reads UNMEASURED: a ` 0 fail` with
#    test lines after it is a nested run's, not the suite's (#3672). bun 1.3.14
#    drops a pipe-bound report's tail (oven-sh/bun#41782), so both suite steps
#    run under `shell: bash scripts/suite-shell.sh {0}`, which writes the report
#    to a file and prints it when the suite ends; a log still cut short wants a
#    re-run, never a hand reading (the reader refuses or reads UNMEASURED, and
#    either is no tag). A run that took over 30 minutes: stop and
#    look before tagging, the reader does not time it. Do not run this suite on
#    the laptop to get the answer.
#    The three suites that read this Mac's own state are a separate reading,
#    not a release gate: test/hook-tree-divergence.test.ts,
#    test/cd-guard-mode.test.ts and test/evidence-portability.test.ts, one at a
#    time with your own HOME (#3153). Any red there is this Mac's, not the tree's.

# 5. Tag the SHA step 4b accepted (HEAD must be it, or no tag), and push the tag.
#    The reader wrote that SHA last, only on ACCEPTED, and removed any earlier
#    one first, so a missing or malformed marker means 4b did not accept: run 4b.
( set -euo pipefail
  cd "${WT:?}"
  SHA=$(cat "$(git rev-parse --git-path release-rehearsal-accepted)")
  [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "UNMEASURED: step 4b accepted no commit: no tag"; exit 1; }
  [ "$(git rev-parse HEAD)" = "$SHA" ] || { echo "UNMEASURED: HEAD is not the SHA step 4b accepted: run 4b again, no tag"; exit 1; }
  git diff --quiet HEAD || { echo "UNMEASURED: the worktree has uncommitted edits the guard would read: run 4b again, no tag"; exit 1; }
  git fetch -q origin main --tags
  bun scripts/release-guard.ts --phase preflight --tag vX.Y.Z   # the guard release.yml runs after the push, read before it: a refusal exits here, no tag, no version spent
  git tag -a vX.Y.Z -m "rungate X.Y.Z" "$SHA"
  git push origin vX.Y.Z
  rm -f "$(git rev-parse --git-path release-rehearsal-accepted)"   # consumed: the next release must run 4b
  URL=""
  for _ in $(seq 1 12); do        # the tag's run takes a moment to exist, as 4b's does: find it by head sha
    URL=$(gh run list --workflow release.yml --branch vX.Y.Z \
          --limit 5 --json url,headSha \
          --jq "map(select(.headSha == \"$SHA\")) | .[0].url // empty") || URL=""
    [ -n "$URL" ] && break
    sleep 10
  done
  gh issue comment <step-0 issue> -R hornjason/rungate \
    --body "Tagged vX.Y.Z at $SHA; release run ${URL:-not yet visible: step 6 looks again}" \
    || echo "WARN: the tag is pushed but the comment was not posted: post it by hand, and do not re-run step 5" )
#    The preflight is `release.yml`'s own Preflight step, run here first (#4555):
#    4b's rehearsal takes long enough for main to move, and a candidate whose base
#    is behind main's workflows is refused only after its tag is pushed, which
#    spends the version (v0.8.64-rc.0 was). No tag was made on a refusal, so nothing
#    is spent. Read the guard's line: "behind origin/main's workflows" means bring
#    the candidate's branch up to date with `git merge origin/main`, then run step
#    4b again, because the accepted SHA changes. A cut from a DA entry's merge
#    commit (step 4) merges origin/main here only when the guard says so, and
#    then ask the helm for a fresh DA entry first: the merge brings in the PRs
#    the base left out, so currency reads SHORT again. When that merge conflicts in a file
#    `scaffold . --fix` generates (a workflow pin under `.github/workflows/`: step 3
#    already regenerated the candidate's copy, so main's change meets it), take main's
#    side of each such file with `git checkout --theirs -- <file>` (then `git add`
#    it, or the commit refuses), re-run
#    `scaffold . --fix`, commit, and only then run step 4b again: a hand-resolved
#    generated file is never committed (#4703). Any other line (the version is on
#    the registry, the tag and package.json disagree, a final is not its soaked
#    candidate's tree) is not cured by a merge: a final must never merge main
#    before its tag. After the publish, step 9 says when its PR does.
#    release.yml runs the full suite and a typecheck, then publishes. The comment
#    is the release issue's only word between 4b's run URL and the PR, so a watch
#    reading the issue sees the release going and not an hour of silence (#3894).
#    Plain `gh issue comment`, as the lane's own login: no token prefix (#3883).

# 6. Wait for the run, then the registry. It takes several minutes and prints
#    one reading. Only SPENT means X.Y.Z is used up: read the run's log, fix,
#    and cut the next version (see "A failed release costs a version number").
#    NO_RUN, NO_OUTCOME and NOT_SERVED spend nothing: look, then re-run it.
#    NOT_PUBLISHED spends nothing either: the run failed on TLOG_CREATE_ENTRY_ERROR
#    in Publish and the registry does not serve X.Y.Z. npm writes the
#    transparency-log entry before it uploads, so Sigstore's refusal means no
#    tarball arrived. Wait until status.sigstore.dev reads operational, then
#    `gh run rerun <run id>` in full, never `--failed`; the tag is not moved
#    (#4375). A TLOG failure for a served version, or a log that could not be
#    read, is SPENT.
#    PUBLISHED is the only reading that goes on to step 7. The script and its
#    tests: scripts/release-wait.ts, test/release-wait.test.ts.
#    The reading is posted on the step-0 issue whatever it is, a refusal too:
#    only PUBLISHED prints on stdout, every other reading prints on stderr, so both
#    are captured, and the exit code is kept for the step to end on (#3894).
( set -euo pipefail
  cd "${WT:?}"
  RC=0
  OUT=$(bun scripts/release-wait.ts --version X.Y.Z 2>&1) || RC=$?
  echo "$OUT"
  gh issue comment <step-0 issue> -R hornjason/rungate \
    --body "release-wait vX.Y.Z: $(echo "$OUT" | grep -m1 -E '^(PUBLISHED|SPENT|NOT_PUBLISHED|NO_RUN|NO_OUTCOME|NOT_SERVED|UNMEASURED)' || echo 'no reading printed')" \
    || echo "WARN: the reading is not posted on the issue: post it by hand"
  exit "$RC" )   # the reading's own exit code, never the comment's

# 7. Published half: set SUCCESS.md's line to published `rungate@X.Y.Z`,
#    then commit and push. For a candidate that is `rungate@X.Y.Z-rc.N`, which
#    the standing line accepts while `next` names it. After a final publishes,
#    its PR is where that line stops naming the candidate.

# 8. Open the PR, labelled when you open it. A final closes the step-0 issue;
#    a candidate only refers to it.
gh pr create -R hornjason/rungate --label ai-review-override \
  --title "chore(release): X.Y.Z[-rc.N] — <what it ships>" --body-file <file>
#    A final's body says `Fixes #<step-0 issue>`. For each SC-N the issue cites,
#    it also says "does not complete SC-N", one phrase per id. A candidate's body
#    says `Refs #<step-0 issue>` instead and closes nothing (#4303), and only while its files are the bump, SUCCESS.md and the workflow pins. Every other release PR, a final included, must name the closing keyword itself.
#    Beyond that one case closing-references exempts only a session record and
#    a dependency bump (`owesNoClosingReference`,
#    lib/closing-reference-audit.ts), so any other release PR without a closing keyword is refused.
#    The body also needs a `## Pre-PR review` section, in every release PR body, a candidate's and a final's:
#    `closing-references` refuses a body without it whatever RUNGATE_REQUIRE_CLOSING_REF says (ADR-053,
#    `prePrEvidenceRefusals` in lib/pre-pr-evidence.ts), and its exemptions (a body whose changed files are
#    all docs/adr/ paths, a session record, a dependency bump) never cover a release. Under it say what the
#    fresh-context review read and found: the release run (step 6's reading, or the candidate's run for a final)
#    and the pin diff (the bump, SUCCESS.md and the workflow pins), or that it found none (#4980 was refused for the missing section).

# 9. Merge BY HAND once `test` passes. Never --auto on this label.
#    `--by-hand`, because the label refuses the arming mode (WAIVED_REVIEW,
#    no SHA printed). It still refuses a head the branch has moved past.
#    MODE is `--merge` for a candidate's PR and `--squash` for a final's (see
#    "Every release is cut twice": the guard needs the candidate's tag on main).
#    A final's PR reads DIRTY because the candidate's step 7 commit rewrote
#    SUCCESS.md's standing line on main after the tag, and it reads BEHIND
#    whenever main moves. Step 6 has read PUBLISHED, so a merge into the PR
#    branch changes nothing released: "a final must never merge main" is the
#    rule before the tag. While `gh pr view <N> -R hornjason/rungate --json
#    mergeStateStatus -q .mergeStateStatus` reads DIRTY or BEHIND, merge main
#    (a merge, not a rebase: a rebase takes the tagged commit off the branch
#    and needs a force-push), then wait for `test`. On a SUCCESS.md conflict
#    keep the final's standing line and main's text everywhere else, then
#    `git commit` and `git push`. Run this only when the read says DIRTY or
#    BEHIND (a candidate's PR reads BEHIND the same way when main moved,
#    and takes the same merge), so it is commented out here:
#    ( set -euo pipefail; cd "${WT:?}"; git fetch -q origin main; git merge origin/main; git push )
#    Threads first (#4319): `required_conversation_resolution` is on, so an
#    answered thread left open keeps the PR BLOCKED with every check green
#    (v0.8.62 final #4253). Resolve each open thread the worker account has
#    replied on; list any open thread it has not and stop BEFORE the merge. An
#    unanswered thread is never resolved here: answer it on the PR first.
MODE=--merge   # candidate; set MODE=--squash for a final
( set -euo pipefail
  ME=$(gh api user -q .login)
  T="${CLAUDE_JOB_DIR:-${TMPDIR:-/tmp}}/threads-<N>.json"
  gh api graphql -F n=<N> -f query='query($n:Int!){repository(owner:"hornjason",name:"rungate"){pullRequest(number:$n){reviewThreads(first:100){nodes{id isResolved comments(first:100){nodes{author{login}}}}}}}}' \
    -q '.data.repository.pullRequest.reviewThreads.nodes' > "$T"
  for ID in $(jq -r --arg me "$ME" '.[] | select(.isResolved|not) | select([.comments.nodes[1:][].author.login] | index($me)) | .id' "$T"); do
    gh api graphql -f id="$ID" -f query='mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}' >/dev/null
  done
  LEFT=$(jq -r --arg me "$ME" '.[] | select(.isResolved|not) | select(([.comments.nodes[1:][].author.login] | index($me)) | not) | .id' "$T")
  if [ -n "$LEFT" ]; then echo "UNANSWERED thread(s), not merging: $LEFT" >&2; exit 1; fi
  SHA=$(bun scripts/verify-merge-ref.ts --pr <N> --by-hand)
  gh pr merge <N> -R hornjason/rungate "$MODE" --match-head-commit "$SHA"
  bun scripts/verify-merge-ref.ts --pr <N> --after-merge )
#    Alone, remove the worktree step 2 made, once this passes:
#    `git -C ~/Projects/rungate worktree remove "${WT:?}"`. A lane worker leaves
#    its own worktree: the lane removes it.

# 10. Rebase every open PR onto main. See "Moving the pins" below. A
#     generator PR that was waiting on this release: rebase it, run
#     `scaffold . --fix` so its pin moves to X.Y.Z, and push.

```

Steps 5 and 9 run in that order: the package publishes before the PR merges.
Step 8's label is required (see below). Step 9 is a hand merge because the
label waives the AI review when it was never read, so auto-merge would land a
diff nobody has read. The label waives an UNREAD review (no payload, or
the action did not complete), and a read finding only through the repository
owner's narrow three-round route, once every remaining finding has its own
successor issue (`lib/ai-review-waiver.ts`); never a read finding on its own.
Otherwise a finding read on a release PR is fixed or split, as on PR #4353,
where run 48673965181 refused the merge with the label on.

## A command a generated workflow calls ships BEFORE the workflow that calls it

Generated workflows run `bunx rungate@<package.json version>`
(`harnessVersion()` in `lib/scaffold/steps.ts`). That fetches the
**published** package. So if a generator change makes a workflow call a
command npm does not serve yet, the workflow breaks the moment the change
merges.

Split the work into three pieces and order them with `blocked by` edges
(AGENTS.md rule 4):

1. the command PR. It merges, and nothing reaches consumers yet;
2. the release that publishes it;
3. the generator PR. Rebase it after the release so `scaffold . --fix` moves
   its pin to a version that contains the command.

`board-id` went #2173 → 0.8.19 → #2166. `board-intake-move` went #2193 →
0.8.20 → #2183.

## The three that bite

### The published half of the standing line LAGS by one release

`SUCCESS.md` carries one line:

```
- **Distribution standing (YYYY-MM-DD)** — tree `X.Y.Z`, published `rungate@A.B.C`.
```

`tree` is `package.json`'s version and moves in the bump commit. **`published`
is what the registry serves at the moment you write it** — the *previous*
release — and it moves in a later commit, after the publish.

Why it cannot be set to the version you are cutting: `release.yml` runs
`bun test` **before** `npm publish`, and `test/distribution-standing.test.ts`
asserts the published half is a version the registry actually serves. Naming
the unpublished version fails the job and nothing is published.

The evidence is in the repository and was there to be read: at tag `v0.8.10`
the line reads ``tree `0.8.10`, published `rungate@0.8.8` ``. Two different
numbers, deliberately.

The tolerance is one release. Two behind is refused as stale, not as lag.

### The tag goes on a BRANCH commit, and publishes before the PR merges

`release.yml` triggers on `push: tags: v*`. The tag names the commit the
release is cut from, and that commit lives on the release branch — `v0.8.10`
points at a commit on `rg/release-089` that is not on main and never was.

This is not a workaround. The standing line cannot be made correct on main
before the publish, because until the publish happens the version is not one a
consumer can obtain. Publishing first and merging second is what makes both
halves true at the same time.

### A failed release costs a version number

Tags are not moved, deleted or re-pointed — a reference that can be re-aimed
stops identifying a commit. So a release that fails is re-cut as the **next**
version, not as a second attempt at the same one.

One exception: `release-wait` reading `NOT_PUBLISHED` (step 6). Nothing reached
the registry, so no version is spent and the run is re-run in full under the
same version.

`v0.8.11` exists and published nothing. `v0.8.12` is the release that carried
the same change. That is the expected shape of a failure, not debris to tidy.
A failed candidate spends its `-rc.N` the same way: the next is `-rc.N+1`.

## What runs before anything is published

`release.yml` runs the **full suite** and a typecheck before `npm publish`, so
any red anywhere blocks the release — including self-referential checks that
have nothing to do with the version. Two reddened the 2026-11-04 attempt:

| Red | Cause | Fix |
|---|---|---|
| `distribution-standing` | published half named the unpublished version | name what the registry serves |
| `line-citation-ratchet` | the rendered `PROJECT-STATE.md` inherited a `path:NNN` citation from a session entry | drop the line number — the entry already named the symbol |
| `stage-ladder` live plan row (v0.8.18, 2026-11-13) | the suite reads the **live board**. Criterion coverage was 47 of 49: #2047 had closed before its successors were placed in the engine milestone | fix the board, then cut the next version (0.8.19). Nothing in the tree was wrong, which is why step 2b runs this before the tag, in the release worktree |
| `local-review-rounds` sandbox cases (v0.8.50, 2026-11-29) | the sandbox had no `node_modules`, so `zod` resolved only through Bun's auto-install. An earlier file's `bun install` without a lockfile left zod's manifest in the global cache, and auto-install then failed with `ENOENT while resolving package 'zod'`. In CI's shards that file never runs before these cases, so CI was green | the copier links the checkout's `node_modules` (#3130). Step 4b runs release.yml's unsharded order before the tag |

Run these locally before tagging and the round trip is minutes rather than a
failed job:

```bash
bun scripts/census-routing.ts    # the exact `bun test --timeout <local budget> …` line for your diff; add no budget by hand
```

## Never hand-edit the version pins

The `bunx rungate@<version>` pins live in several generated workflows. On
2026-11-04 that was six pins in two files. On 2026-11-14 it was fifteen pins in
six files. Every new generated workflow adds more, so this guide gives no
number. Count them:

```bash
git grep -c 'bunx rungate@' origin/main -- .github/workflows/
```

`scaffold . --fix` owns every pin. `test/harness-fixed-point.test.ts` refuses a
generated file the generator would rewrite. Editing one by hand reddens the
build and the remedy is to re-run the scaffold anyway.

## Moving the pins breaks every open pull request

A release rewrites every file that command lists. One of them is
`.github/workflows/ai-review.yml`, and that is the one with a consequence: the
review action **refuses to run when a pull request's copy of its own workflow
differs from the default branch's** — so after a release merges, every open
pull request needs rebasing onto main before its reviewer will run again.

The other pinned workflows have no such guard, so they change without
breaking anything.

This is expected and is not a fault in any of those pull requests. On
2026-11-04 it took #1740, #1747 and #1607 out at once.

## The release PR cannot pass `ai-review`, and that is why step 8 carries a label

The same refusal lands on the release pull request **itself**, every time,
without exception. Step 3 rewrites the pin inside `.github/workflows/ai-review.yml`,
so the release branch's copy of that file necessarily differs from main's, so
the action declines before it starts. `ai-review` is a required check on main
and it stays **red** until the label — no re-run and no rebase can clear it,
because the difference is the thing being shipped. (Red, not pending: the
reason it gives is `UNMEASURED`, and the distinction is spelled out below.)

`ai-review-override` is the designed answer, and this is the one case the
standing rule against that label explicitly allows: the reviewer is
**structurally unable to run**, not being waived after reporting something.
Verified on the last release — #1749 carried the label and its `ai-review`
check reports pass in 30s, which is the waiver path, not a review.

Label it when you open the pull request rather than after watching the check
fail. The waiver is standing: it survives later pushes, so a human reads the
diff instead.

### One red check on a release PR is expected. A second one is not — investigate it

Read the required set, never recall it: `gh api repos/hornjason/rungate/branches/main
--jq .protection.required_status_checks.contexts` lists it. Whether a branch must
be up to date is not readable by a worker login (the protection endpoint answers
404 without admin), so a PR that reads BEHIND needs main merged (step 9). So:

| Check | On a release PR | Why | Blocks the merge? |
|---|---|---|---|
| `ai-review` | **red until the label** — the step exits 1 | structural: step 3 rewrites the pin inside `ai-review.yml`, so the action declines | **yes** — required |

Any other red check on a release pull request is an unexplained failure, not
scenery: investigate it before merging. This table once had a second row, for
the trial reviewer's `review` check, and an earlier revision called that check
red-but-normal on a release. It was wrong: `review` passed on #1738 and #1634
and failed on #1749 for a reason never established. The trial was deleted in
#2627, and the lesson stays: writing a red check off as expected is how a real
one gets waved through.

**The outcome and the reason are different things, and this repository is
strict about not confusing them.** `ai-review` is red, not pending and not
neutral: the no-payload branch ends in `exit 1`. What is UNMEASURED is the
*review*, not the check — nobody looked at the diff, so there is no verdict,
and the check refuses rather than reporting a pass for a review that never
happened. "UNMEASURED, not a silent pass" is the rule in
`.claude/rules/config-access.md`; a green check there would be the defect.

Applying `ai-review-override` turns that red into a pass and prints
`AI review WAIVED`. The review is still UNMEASURED afterwards — the label
changes what the pipeline does about it, not whether anyone read the diff.
That is why a human reads the release diff.

**What actually blocks a merge, in order of how often it catches people:**
`required_conversation_resolution` is on, so an unresolved review thread
blocks — resolve threads, do not just re-run checks. A failing *required*
check blocks, and the required set is the one read above. A failing
non-required check makes the pull request `UNSTABLE`, which is still
mergeable — but see the paragraph above: on a release that is a signal to
investigate, not a state to merge through.

## A merged fix is not a shipped fix

CI runs the adjudicator as `bunx rungate@<version>`, which resolves to the
**published package**. Code merged into `lib/` is dormant until a release cuts
— the only half of a change that takes effect on merge is whatever lives inside
a generated workflow file.

#1748 merged a reviewer prompt and the instrument that reads its output. The
prompt was live immediately; the instrument emitted nothing, because 0.8.10 did
not contain it. Before concluding a merged change does not work, check whether
it is published.

## Authentication

OIDC trusted publishing — no token, no `NODE_AUTH_TOKEN`, no `--provenance`
flag. `release.yml`'s header documents the constraints that come with it
(npm >= 11.5.1 to publish, 11.21.0 to dist-tag, node >= 22.14.0, an exact `repository.url`). Nothing in this
guide changes any of that.

A mismatched package (CRC-M15, #3562, #3627): when the Contents step reads the
served tarball as STALE, the release job writes a `refused-<x-y-z>` dist-tag on
that version first, before any other step that can fail. The `rollback` job then
moves `latest` back with `npm dist-tag add`, over OIDC, to what it pointed at
before the publish (the release job reads it just before `npm publish`; the
job refuses an empty one or one carrying a `refused-` tag); the mismatched version stays
installable by exact version. It needs "Allow npm dist-tag" ticked on rungate's
trusted publisher on npmjs.com. When the record could not be written the job
moves nothing and fails by name: then move the tag yourself
(`npm dist-tag add rungate@<previous good> latest`, choosing a version no
`refused-` tag marks). The old `NPM_DEPRECATE_TOKEN` repository secret is no
longer read by any workflow and can be deleted.

The rollback drill (CRC-M15, #3646): to run the `rollback` job against the live
registry once, commit `.claude/rungate/release-drill.json` as
`{"version": "<X.Y.Z-rc.0>", "tag": "drill"}` together with that version's bump,
on a throwaway branch that never merges, then tag that commit as for any release.
The version is a prerelease (#3712): since ADR-036 row 4 (#3593) a final is refused
before the publish unless its tree is a soaked candidate's, so a final drill would
never reach the registry, and a prerelease is not asked. A throwaway branch keeps the
drill's pins, standing line and marker off `main`, and the real `X.Y.Z` unspent.
`scripts/release-drill.ts` reads the marker; for
that version only, the run publishes under the `drill` dist-tag (never `latest`)
with `README.md` altered after the pack record, so the Contents step reads STALE,
writes `refused-<x-y-z>`. The release job ends red by design. `rollback` does NOT
run on this route: `release.yml`'s `rollback` job is skipped for any version
containing `-` (a prerelease never moves `latest`, ADR-036 #3592), so a
`X.Y.Z-rc.0` drill proves the STALE reading and the OIDC `refused-` write, and the
`rollback` job's own live run (CRC-M15's remaining half) needs a different route,
owed by a successor. The first drill showed exactly this (run 47389410183). The marker lives only on the throwaway
branch, so nothing on `main` needs deleting. The drill spends its prerelease version
(`X.Y.Z-rc.0`) and no other: the next real release is still `X.Y.Z`. It is named
`rc.0` because three test patterns accept only `-rc.N` as a prerelease
(`test/distribution-standing.test.ts`, `test/phase-0.test.ts`,
`test/review-negative-control.test.ts`), and `lib/release-soak.ts` reads only
`-rc.N`; a `-drill.N` version failed the rehearsal on the first two. `rc.0` sorts
below a real candidate of the same patch: `lastCandidate()` takes the highest
patch first and the highest `rc` second among `v*-rc.*` tags, so a real
`X.Y.Z-rc.1` outranks the drill's tag. A real candidate of a LOWER patch does not:
a final cut from `X.Y.(Z-1)-rc.2` finds the drill's tag first, and the soak guard
refuses that final by name (its tree is not the drill's). Real candidates start at
`rc.1`; `rc.0` is spent by the drill and is never cut for real. The drill's tag
stays (tags are never deleted or moved).
