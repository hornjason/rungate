---
argument-hint: "[issue number]"
description: Work one issue from the Ready lane to a merged pull request — claim it, branch off the default branch, test first, open a pull request that closes it, and merge pinned to its head
doc-type: reference
status: active
updated: 2026-11-30
generated-sha: d72926d0d0598f07
---

Work one issue to a merged pull request. With an argument, work issue
**$ARGUMENTS**; without one, take the top of the Ready lane. Every command
runs from this repository's root and reads the repository from its origin
remote.

## Rules

- **Start only what Ready holds**, and only an issue nobody is assigned to.
- **Never work in the primary checkout.** Another session may be in it.
- **The test comes first, and it has to fail** for the reason the issue
  describes before you write the change.
- **Let the pull request close the issue.** Never close it by hand.
- **Merge pinned to the head you checked**, and check again after the merge.

## Steps

1. **Pick:** `env -u GH_TOKEN GITHUB_TOKEN="$(env -u GH_TOKEN gh auth token)" bun bin/rungate.ts work-status`.
   Take the top of its Ready lane, or the issue you were given. Read the
   issue: it names the files it will change and how we will know it worked.
2. **Claim:** `gh issue view <N> --json assignees`; if nobody holds it,
   `gh issue edit <N> --add-assignee @me`.
3. **Branch:** `git fetch -q origin`, then
   `git worktree add -b <branch> ../<worktree> origin/HEAD`, and do the rest
   inside that worktree. If `origin/HEAD` is not set,
   `git remote set-head origin --auto` sets it once.
4. **Test first:** write the test the issue's "How we will know" asks for,
   run `bun test`, and see it fail for the right reason. Commit it.
   Then make the change and run `bun test` until it passes, and
   commit it. Keep that command and its verbatim output for the pull request
   body: "the tests pass" is a claim, and the output is the evidence. This is
   the command CI runs (`dev.testCmd` in the rungate config, or what scaffold
   found in the project); if it is wrong, set `dev.testCmd` and re-scaffold.
5. **Fresh-context review:** before the pull request opens, have a subagent
   that did not write the change review `git diff origin/HEAD...` (committed
   work only), given only that diff and the issue, not your notes or
   reasoning. Fix what it finds that is real, commit, and
   run `bun test` again, so the body shows the last run's output.
   Keep its findings for the body's `## Pre-PR review` section.
6. **Pull request:** push the branch, then
   `gh pr create --title "<what it does>" --body-file <file>`. The body says
   `Fixes #<N>` on its own line, what you broke to see the test fail, the
   test command with its verbatim output, and the review's findings under
   the heading `## Pre-PR review`, or a line under that heading saying it
   found none. If a closed issue names a criterion (`SC-123`, `CRC-M1`),
   `closing-references` also needs, for each one, either this PR ticks it
   (run bun bin/rungate.ts sync-sc-status --only <ID>, from the test that proves it, commit the tick, then run `bun test` again and paste that output into the body) or the body says
   `does not complete <ID>`, with the ID straight after
   the words, in lowercase: "does not complete it" and "Does not complete SC-12" are refused. The check matches that phrase exactly.
7. **Merge pinned:** `env -u GH_TOKEN GITHUB_TOKEN="$(env -u GH_TOKEN gh auth token)" bun bin/rungate.ts verify-merge-ref --pr <PR>`
   prints the head to pin. Arm the merge with that head:
   `gh pr merge <PR> --squash --auto --match-head-commit <sha>`.
   A review thread blocks the merge: push the fix, arm again, then reply and
   resolve.
8. **Wait for it:** `--auto` only arms the merge; it happens when CI passes.
   Wait over REST, which costs no GraphQL quota (`gh pr checks --watch` spends
   it on every poll): `gh api repos/{owner}/{repo}/pulls/<PR> --jq .merged`
   says `true` once it merged (the same read with `--jq .state` says `closed` if it was closed unmerged), and
   `gh api --paginate repos/{owner}/{repo}/commits/<sha>/check-runs?per_page=100 --jq '.check_runs[] | [.name,.conclusion] | @tsv'`
   names what is red. Repeat both with a pause between, until `merged` is `true`, a
   check is red, or `state` reads `closed` with `merged` still `false` (stop and report it). The first red check ends the wait: fix it, push, and pin
   again from step 7. Go on only once `merged` is `true`.
9. **Check after the merge:** `env -u GH_TOKEN GITHUB_TOKEN="$(env -u GH_TOKEN gh auth token)" bun bin/rungate.ts verify-merge-ref --pr <PR> --after-merge`.
   Only when it passes, remove the worktree with `git worktree remove ../<worktree>`.

## Done means

The pull request is merged, `verify-merge-ref --after-merge` passed, the
issue was closed by the merge, and the worktree is gone.
