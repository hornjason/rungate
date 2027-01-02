---
argument-hint: "[issue number]"
description: Work one issue from the Ready lane to a merged pull request — claim it, branch off the default branch, test first, open a pull request that closes it, and merge pinned to its head
doc-type: reference
status: active
updated: 2026-11-30
generated-sha: b1ec6287af882010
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

1. **Pick:** `bun bin/rungate.ts work-status`.
   Take the top of its Ready lane, or the issue you were given. Read the
   issue: it names the files it will change and how we will know it worked.
2. **Claim:** `gh issue view <N> --json assignees`; if nobody holds it,
   `gh issue edit <N> --add-assignee @me`.
3. **Branch:** `git fetch -q origin`, then
   `git worktree add -b <branch> ../<worktree> origin/HEAD`, and do the rest
   inside that worktree. If `origin/HEAD` is not set,
   `git remote set-head origin --auto` sets it once.
4. **Test first:** write the test the issue's "How we will know" asks for,
   run `bun scripts/agent-test.ts`, and see it fail for the
   right reason. Commit it. Then make the change and run the same tests until
   it passes, and commit it. CI's `test` job runs the full suite (`bun test`) on every pull request.
   Keep that command and its verbatim output for the pull request body, in one fenced
   block with the command on its first line: `closing-references` looks for that block.
   "The tests pass" is a claim, and the output is the evidence.
5. **Fresh-context review:** before the pull request opens, have a subagent
   that did not write the change review the diff `git diff origin/HEAD...`
   prints (committed work only), given only that diff and the issue, not your
   notes or reasoning. Write the output of `git diff origin/HEAD...` and the issue body to two
   files outside your checkout, under `$TMPDIR` (`git diff origin/HEAD... > "${TMPDIR:-/tmp}/pre-pr-<N>.diff"`,
   `gh issue view <N> --json title,body > "${TMPDIR:-/tmp}/pre-pr-<N>-issue.json"`), and give the reviewer
   their two absolute paths to read, expanded (`echo "${TMPDIR:-/tmp}/pre-pr-<N>.diff"`), not the variable.
   Paste neither into its prompt, so a large diff never fills both contexts, and write no `$(cat …)`
   in it: a prompt is not a shell, and the reviewer receives that text literally; and never
   ask it to run git in your checkout: an isolated reviewer is refused there and reviews blind. A reviewer that must
   run tests does so in its own isolated worktree, at your head (push the branch, then
   `git fetch` it there), never by changing into yours. Fix what it finds that is real, commit, and
   run the same tests again as `bun scripts/agent-test.ts --base <the commit your last green run measured>` (it routes the text-dependents of only what changed since that run, and keeps the branch's own census rows, read at the merge base, so a sweep an earlier commit turned red is run again; run no second census line). The pull request body carries both outputs: the full run with its commit, and the re-run with its base, so it says which commits each number covers.
   Keep its findings for the body's `## Pre-PR review` section.
6. **Pull request:** push the branch, write the body to a file, run
   `bun bin/rungate.ts audit-closing-references --body-file <file>` on it, and fix the body until it exits 0
   (it needs no network and no token: it reads the file, and the test command from your local `origin/main`;
   it fails on a missing pre-PR review section and on a missing fenced test block). Only then
   `gh pr create --title "<what it does>" --body-file <file>`. The body says
   `Fixes #<N>` on its own line, what you broke to see the test fail, the
   test command with its verbatim output (the one fenced block from step 4), and the review's findings under
   the heading `## Pre-PR review`, or a line under that heading saying it
   found none. `closing-references` refuses a body with no such section,
   whatever its other contents: a pull request that owes the review and shows no
   heading `Pre-PR review` (or `Fresh-context review`) with a line under it stays red until the
   body is edited. If a closed issue names a criterion (`SC-9012`, `SC-9013`),
   `closing-references` also needs, for each one, either this PR ticks it
   (run bun bin/rungate.ts sync-sc-status --only <ID>, from the test that proves it, commit the tick, then run that test file again, with the same command, and paste that output into the body) or the body says
   `does not complete <ID>`, with the ID straight after
   the words, in lowercase: "does not complete it" and "Does not complete SC-9013" are refused. The check matches that phrase exactly.
7. **Merge pinned:** `bun bin/rungate.ts verify-merge-ref --pr <PR>`
   prints the head to pin. Arm the merge with that head:
   `gh pr merge <PR> --squash --auto --match-head-commit <sha>`.
   Before any push to a pull request whose merge is armed, disarm it: `gh pr merge <PR> --disable-auto`. GitHub keeps auto-merge armed across a push, and `--match-head-commit` is read only when the merge is armed, so the old arming could merge a new head that `verify-merge-ref` never checked. After the push, pin again from the top of this step: `bun bin/rungate.ts verify-merge-ref --pr <PR>` on the new head, then arm with that head.
   Once a pull request is open, nobody merges main into its branch until the merge turn's update-branch (when GitHub reads the branch as BEHIND its base just before the final pin, run `gh pr update-branch <PR>` once, then pin the new head from the top of this step), whoever updates the branch, the owner's account included: each such merge is a push, so CI runs again and waits again. There are two exceptions: (1) `git merge-tree --write-tree HEAD origin/main` exits 1, or GitHub reads the PR as DIRTY (a conflict); (2) a required check on the head is red, and main carries its fix. The merge turn's own update-branch, and the Full suite on that final head, stay as they are.
   A release PR (the guide puts `ai-review-override` on it) merges by hand and never with `--auto`: pin it with `bun bin/rungate.ts verify-merge-ref --pr <PR> --by-hand`, then merge in the mode the repository's release guide names for it. When the tag sits on the release branch's commit that is `gh pr merge <PR> --merge --match-head-commit <sha>`, because a squash leaves that commit off main and the release cannot be published from it; where the guide says `--squash`, as for a final, it is that.
   A finding is blocking when its thread is tagged `Important` and advisory when it is tagged `Nit`; a red
   `ai-review` check with no `Important` thread is carried replies, not a finding: reply to each thread, then `gh run rerun`
   the ai-review run. A blocking finding: disarm, push the fix, arm again, then reply and resolve. An advisory
   finding: reply, then resolve the thread, and never push only for it, because every push starts another
   ai-review round. Every reply starts with one word, **Fixed** (only when the fix rode on a push made for a
   blocking finding), **Intentional**, **Wrong**, **Unimportant** or **Noted**, then the reason; a reply that defers a
   true, high-impact finding starts with **Intentional** (leaving it for now is meant, and it is not noise) and names
   its line under `## Follow-ups` in the PR body, which you add. An edge case or low finding is **Noted**: reply,
   resolve; the reply writes nothing into your worktree, and it files no issue, adds no
   `## Follow-ups` line and needs no push of its own. The reply on the merged PR is the record of the notes list, docs/review-notes.md, so `bun bin/rungate.ts ai-review-reply --sync-notes --pr <PR>` (with this repository's owner/name as its repo flag) adds its line once the PR has merged, and `--since <date>` does it for every merged PR's.
8. **Wait for it:** `--auto` only arms the merge; it happens when CI passes.
   `bun bin/rungate.ts pr-wait --pr <PR>` waits over REST and prints one line, `STATE`
   and one of: `merged` (go on), `red` (a required check failed: fix it, disarm with `gh pr merge <PR> --disable-auto`, push,
   and pin again from step 7; for a red `test` check, read the failing cases CI kept before anything runs again: the annotations on the check run of the test job or shard that failed (not the aggregate; in a sharded CI the aggregate `test` carries none of the failing cases): `gh api --paginate "repos/{owner}/{repo}/commits/<head sha>/check-runs"` lists the head's check runs, and `gh api --paginate "repos/{owner}/{repo}/check-runs/<check run id>/annotations"` reads one; and that job's `rungate-junit-<attempt>` report (a sharded CI names it `rungate-junit-<attempt>-<shard>`; `<run id>` is in the check run's `html_url`: `gh run download <run id> -n <the report's name> -D "$TMPDIR/rungate-junit-<run id>"`, a folder outside the checkout), read with `bun bin/rungate.ts junit-failures <the file in that folder>`. The annotations are capped and say how many more there are, so when they do, the report holds the rest. Then run again only the cases they name. When that reading is UNMEASURED, or names no failing case, the suite died or failed outside a case: read that job's log; but a line naming only `ai-review-answered (failure` means replies
   are owed, not code (beside another failed check it says only "reply on each thread": fix that check from step 7 too): list and answer the threads with
   `bun bin/rungate.ts ai-review-reply --pr <PR>` with this repository's owner/name as its
   repo flag (`--list` first), never push for it, then run pr-wait again), `closed` (closed without merging: stop and
   say so), `blocked` (a conflict to rebase, a draft, a branch behind its base (disarm the merge, run `gh pr update-branch <PR>`, and pin again from step 7), or a wait it could not measure:
   the line says which) or `held-by-review` (every check passed and the merge
   still waits; read the line's reason for which hold it is. `changes
   requested by <who>`: a reviewer clears it, no push does: say so and stop.
   `REST cannot say why`: look at the pull request's threads yourself: if one
   is open and blocking, disarm with `gh pr merge <PR> --disable-auto`, push the fix, arm again from step 7, then reply and resolve; if it is
   advisory, reply and resolve it without a push; if none is, a missing approval or another rule holds it, which no push
   fixes: say so and stop). Go on only on `STATE merged`.
9. **Check after the merge:** `bun bin/rungate.ts verify-merge-ref --pr <PR> --after-merge`.
   Only when it passes, remove the worktree with `git worktree remove ../<worktree>`.

## Done means

The pull request is merged, `verify-merge-ref --after-merge` passed, the
issue was closed by the merge, and the worktree is gone.
