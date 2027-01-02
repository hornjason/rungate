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
| Worktree branches off | `origin/main` | the last candidate's tag (step 2 picks it) |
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
while `main`'s workflows were the candidate's own, or when `SOAK_WINDOW_HOURS`
(12) have passed since the candidate's own merge into `main` (the tag-to-merge gap is not counted) and no commit on `main`'s first-parent line, from that
merge, has changed `.github/workflows/` from the tag's
tree (ADR-036, amendment 2027-01-02). The window is for a pause in merging:
the clock starts at that merge's committer time, "now" is the guard's own, the candidate's own merge
does not end it, and a change put back inside the window still ends it. It holds for a normal soak only: the
review-tooling fast path below keeps its one proven merge. When the window
passes the guard prints `soak: passed by the window (…)`; when it does not, the
refusal says how many of the 12 hours have passed or which commit changed the
workflows. The guard counts the merges from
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

**The review-tooling fast path (ADR-036, amendment 2026-12-26).** A candidate
whose tree differs from the previous final's only in review tooling needs one
soak merge, not three. "Only in review tooling" is a closed list in
`lib/release-soak.ts` (`REVIEW_TOOLING_PATHS`): the AI Review sources, their
generated workflows, `evals/ai-review-control/` and their tests. The guard reads
it from git, candidate against the previous final's tag with the version
rewritten, so the pins are not changes. Any other changed path, an unreadable
diff or no previous final makes the release a normal one. The one merge counts
only when its `ai-review` check run concluded `success`, its pull request has no
`ai-review-override` label, and an `ai-review-control` check run on the candidate
commit is `success`. Anything the guard cannot read, or reads as skipped, red or
missing, gives three. The guard prints which it judged:
`soak: review-tooling fast path (1 of 1)` or
`soak: normal (3 of 3; out of scope: <path>)`. The candidate still ships first on
`next` and the final's tree still equals it, so nothing else about the cut
changes. A fast release that goes red is a failed soak: cut a new candidate.
`.github/workflows/release-control.yml` publishes that `ai-review-control` check
run (#5325). On every `v*-rc.*` tag push it cuts the measurement branches for
`stale-doc-line/planted` and `stale-doc-line/clean` from a tree without the
answer key, opens a draft pull request on each, waits up to 45 minutes in all for the
`ai-review` ledger comment of each, then runs `capture`, `score` and `release-control`
(`evals/ai-review-control/`) and publishes the check run on the candidate commit
with the workflow's own token. It reads `success` only when `release-control`
exited 0 and printed its line (planted `DETECTED`, clean `QUIET`), and `failure`
on a miss or a false finding. A timeout, a failed cut or a job that died before
scoring publishes no check run, and the release soaks three merges. The draft
pull requests are closed and their branches deleted either way. Each candidate
costs two AI Review runs on the existing review credential, and the CI those
two pull requests also trigger.
The job opens its pull requests with the secret `RELEASE_CONTROL_TOKEN` (a pull
request opened with the workflow's own token starts no workflow, so the reviewer
would never run), a classic token with the `repo` and `workflow` scopes (or a
fine-grained one with Contents, Pull requests and Workflows: write): the pruned
base branch deletes workflow files main carries, which GitHub refuses to push
without the workflow scope. The fast path stays dormant only where that secret is not
provisioned: the job then publishes nothing and every release reads as normal.
The reader's three requirements (the reviewer proof read from the review run's
own `head_sha`, the `app.slug` pin to `github-actions`, and the
refusal of a credential-less `success`) landed in #5265.

**The candidate's PR merges with a merge commit, not a squash.** The guard
counts merges against the candidate's tag, and it refuses a final whose
candidate tag is not on `main` (`<tag> is not on origin/main`). Step 5 tags a
branch commit, and a squash merge leaves that commit on no path to `main`. A
merge commit puts it there. So the candidate's step 9 is
`gh pr merge <N> -R hornjason/rungate --merge --match-head-commit "$SHA"`. The
final's PR is not read by this check, and merges as step 9 says.

**The final.** Cut from the last candidate's commit, not from `main`: step 2
reads that tag and cuts a new branch on it, never the worker's own `w/` branch
reset to the tag's tree.
The final's tree must equal the candidate's with every occurrence of the candidate's version
replaced by the final's. That is every file that holds the candidate's version
string, `package.json` and the workflow pins among them: after step 3,
`git grep -l 'X.Y.Z-rc.N'` must list nothing. `SUCCESS.md`'s standing line is
the one other difference, which step 3 rewrites.
`release.yml` refuses any other difference, and a final tagged from `main`
differs by whatever merged since the candidate. It also refuses a final with
fewer than the three soak merges
(one on the fast path; `lib/release-soak.ts`, run by `scripts/release-guard.ts --phase preflight`).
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
path for a security fix: one that cannot wait for three merges has none, and a
final with no soaked candidate is refused. The review-tooling fast path above is
a shorter soak, not an expedite path.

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
branch (step 2 checks the dispatched branch is level with `origin/main`). For a
final, it keeps `BRANCH` as `rg/release-<XYZ>`, a new branch step 2 cuts in the
worker's worktree, because a `w/` branch would revert what merged since the
candidate's tag. Either way it sets `WT` to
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
BRANCH=rg/release-XYZ; WT=~/Projects/rg-wt-rel-XYZ; export BRANCH WT
#    A lane worker cutting a candidate sets BRANCH=w/<N>-<worker>, the branch it
#    was dispatched on, written out. A lane worker cutting a final keeps
#    BRANCH=rg/release-XYZ, which step 2 cuts at the candidate's tag. Either
#    way it sets WT to the absolute path of the worktree it was dispatched in,
#    written out, never read from the current directory: a fresh shell starts
#    in the launch directory, which may be the shared checkout, and step 2
#    refuses a WT that is the shared checkout, not a wrong path.
#      BRANCH=w/<N>-<worker>; WT=/absolute/path/of/your/worktree; export BRANCH WT
#    A final whose `rg/release-XYZ` is already on origin from an earlier
#    attempt (`git ls-remote --heads origin rg/release-XYZ` prints a line) sets
#    BRANCH=rg/release-XYZ-final instead, and step 2 cuts it at the candidate's
#    tag. Never delete or force-push the old branch.

# 2. Cut the branch off the commit its version names, in a worktree (never the
#    primary checkout), and install. The command picks the base, so none is typed,
#    and a `BASE` left in the shell is ignored. The rule, written once: a candidate
#    branches off origin/main, or, resumed from step 4's DA entry, off that entry's
#    merge commit (add `--resume <the entry's merge commit>`; it must be on main);
#    a final branches off the newest `vX.Y.Z-rc.N` tag on origin by N as a number,
#    so its tree is the one that soaked, and takes no `--resume`. Where it runs:
#    cutting alone, from the shared checkout (`cd ~/Projects/rungate`, on main,
#    after `git pull --ff-only`, since a checkout behind main lacks this command
#    and the current base rule, #2207), which makes
#    `$WT`; a lane worker, from its own worktree, which `$WT` already is. A lane
#    worker's candidate with no `--resume` cuts no second branch: it stays on its
#    own `w/<N>-<worker>` branch and the command checks that it is clean, on
#    `$BRANCH`, not on main, and level with origin/main (a branch behind main:
#    `git merge origin/main`, then run step 2 again). Every other lane cut switches
#    its worktree to a new `$BRANCH` at the base, so `$BRANCH` is a name that does
#    not exist yet and the worktree is clean. It prints the base it cut at, then
#    runs `bun install --frozen-lockfile` in `$WT`. Its tests: test/release-step.test.ts.
bun scripts/release-step.ts 2 --version X.Y.Z

# 2b. The pre-flight, IN that worktree: the red that costs a version number
#    if found after tagging. It reads the LIVE board and must run on
#    the tree being released; the primary checkout can be far behind (#2207).
#    If it is red, nothing is tagged and nothing is spent: fix the board and
#    re-run only this line. The worktree step 2 made stays.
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

# 4. Census, as one command (#5045), reading BRANCH and WT as step 1b set them. It runs
#    `bun scripts/census-routing.ts`, runs the one `bun test` line that prints with a JUnit
#    report, and reads each failing case from the report. It accepts as expected only the
#    2 `test/distribution-standing.test.ts` cases ("no release run for it in flight": they
#    clear once the tag's release.yml run starts, #1266) and, for a final only, the one
#    `test/project-state-currency.test.ts` case ("no PR has landed since the last recorded
#    session": a laptop reads origin/main, a tag push and the rehearsal read the tree's own
#    history, `historyRef`, #3770). It then reads that file as the rehearsal reads it
#    (`GITHUB_WORKFLOW="Release rehearsal"`). It prints one line saying what it accepted.
#    It refuses (UNMEASURED, exit 1, no tag) on: any other failing case, named with its
#    file; no `bun test` line from census-routing; an unreadable or empty report, or a
#    file that did not load; and a red rehearsal read. That last refusal prints the
#    instruction for a project-state.json whose newest session predates PRs merged since
#    (it is DA-owned, #296): post `Blocked:` on the release issue naming the DA session
#    entry, stop before 4b, and (a candidate only) restart at step 2 with `--resume` set to
#    that entry's merge commit; a final restarts nowhere and asks the helm. Its
#    tests: test/release-step.test.ts.
bun scripts/release-step.ts 4 --version X.Y.Z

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
#    has merged. One command runs it (#5012), reading BRANCH and WT as step 1b
#    set them; a missing --version, or an unset BRANCH or WT, reads UNMEASURED
#    before any git or gh call. It clears the accepted-SHA marker first, commits
#    a dirty tree as `release: X.Y.Z`, pushes the branch, refuses when the
#    branch's release-rehearsal.yml differs from main's, records the newest run
#    id before it dispatches and takes only a run on this head newer than that
#    (#4313), then waits and hands the run to the reader. Its tests:
#    test/release-step.test.ts.
bun scripts/release-step.ts 4b --version X.Y.Z
#    (release-wait reads `gh run view` once a minute for up to 45 minutes and waits past a failed read, a
#    rate-limit 403 included; a `gh run watch` polls every 3 s by default, 1,094 REST requests in one
#    17.5-minute rehearsal, and died on a 403 with the run still going, #4428; a red run exits 0 and the
#    reader judges it, an unfinished one exits 1 and the reader refuses it)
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
#    One command runs it (#5012), with the step-0 issue as --issue: it reads the
#    marker, refuses unless HEAD is that SHA and the tree has no uncommitted
#    edits, runs the preflight below, tags, pushes the tag, consumes the marker,
#    looks for the tag's release run by head sha and posts one line on the issue
#    (a failed comment prints WARN and does not undo the tag). Its tests:
#    test/release-step.test.ts.
bun scripts/release-step.ts 5 --version X.Y.Z --issue <step-0 issue>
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
#    One command does that (#5012); it ends on release-wait's exit code, never on
#    its comment's. Its tests: test/release-step.test.ts.
bun scripts/release-step.ts 6 --version X.Y.Z --issue <step-0 issue>

# 7. Published half: set SUCCESS.md's line to published `rungate@X.Y.Z`,
#    then commit and push. For a candidate that is `rungate@X.Y.Z-rc.N`, which
#    the standing line accepts while `next` names it. After a final publishes,
#    its PR is where that line stops naming the candidate.

# 8. Open the PR, labelled when you open it. A final closes the step-0 issue;
#    a candidate only refers to it.
#    One command (#5026): it writes the body, reads it as closing-references will, and opens the PR
#    only if both readers pass it. `--review` is a file holding the text of the `## Pre-PR review`
#    section, written from what the fresh-context review read; the command writes no finding itself.
#    The title is `chore(release): <version> — <the issue title after "Release X.Y.Z: ">`. The command passes `--label ai-review-override`, so the label is
#    `ai-review-override`. A refusal prints the reader's own text, exits 1 and opens nothing.
bun scripts/release-step.ts 8 --version X.Y.Z --issue <step-0 issue> --review <file>
#    A final's body says `Fixes #<step-0 issue>`; the command writes it. It writes no "does not complete SC-N" line,
#    and none would help: a release PR that closes an issue carrying an unticked SC-N is refused
#    (`RELEASE_CLOSES_CARRIER`) whatever its body says, so the command refuses too, naming the id. The remedy is
#    to reword the step-0 issue so it names no criterion (the filing gate keeps that normally true), not to edit the body.
#    The command also refuses when `--version` differs from the version in the issue's title, so a final never says
#    `Fixes` on another release's issue. A candidate's body says `Refs #<step-0 issue>` instead and closes nothing (#4303),
#    and only while its files are the bump, SUCCESS.md and the workflow pins. Every other release PR, a final included, must name the closing keyword itself (the command writes it for you).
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
#    One command (#5065), run in `WT` on `BRANCH` like the steps before it. It takes the mode from
#    `--version` (`--merge` for a candidate's PR, `--squash` for a final's: the guard needs the
#    candidate's tag on main) and pins the head with `verify-merge-ref --by-hand`, because the label
#    refuses the arming mode. It never passes `--auto`.
bun scripts/release-step.ts 9 --version X.Y.Z --pr <release PR>
#    It refuses, exits 1 and merges nothing, when: the PR is not titled `chore(release): <version> — ...`
#    for this `--version`; it is not OPEN; the `test` check on its head does not read SUCCESS (wait for it);
#    an open review thread has no reply from the worker account (it names each; answer it on the PR first).
#    `required_conversation_resolution` is on, so an answered thread left open keeps the PR BLOCKED with every
#    check green (v0.8.62 final #4253); the command resolves each open thread the worker account replied on.
#    A PR that reads DIRTY or BEHIND (a final's reads DIRTY because the candidate's step 7 commit rewrote SUCCESS.md's
#    standing line on main after the tag, and either kind reads BEHIND whenever main moves) takes
#    a merge of origin/main first, only when `v<version>` is on origin: step 6 has read PUBLISHED, so the merge
#    changes nothing released, whereas "a final must never merge main" holds before the tag. It is a merge, never
#    a rebase (a rebase takes the tagged commit off the branch and needs a force-push), pushed, and the command
#    exits 1: run step 9 again once `test` passes at the new head. A merge that conflicts is aborted, its files named and nothing
#    pushed; resolve it by hand (on SUCCESS.md keep the final's standing line and main's text everywhere else), then
#    `git commit`, `git push` and run step 9 again. Its tests: test/release-step.test.ts.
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
