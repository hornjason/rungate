---
doc-type: adr
status: accepted
created: 2026-12-03
updated: 2026-12-03
---

# ADR-045 — The last round's finding threads are held to an answer by a commit status

## Status

**Written 2026-12-03 by worker rg-w213 on #3077, with `status: accepted` so the merge places the plan (ADR-030 decision 1). Jason's merge is the acceptance.** Every decision below is marked "by default": the issue asked for a choice between two shapes, and no reply has chosen one. Reply on #3077 to reverse any of them. Nothing here is irreversible: the new status is informational until Jason adds it as a required context, and removing that context is one `gh api -X DELETE`. This ADR writes no criterion text and reserves no ids, because CRC-B8 exists.

This ADR serves SUCCESS.md claim 3, *a bad ship is stopped, not described*. Today the last round's findings are only described.

## Context

Read on 2026-12-03 against `origin/main` at `336d2e158`:

| Fact | Reading | How it was read |
|---|---|---|
| What reads whether a finding thread was answered | `findingsUnanswered` reads the threads the carry step lists, and refuses the **next** round while any finding thread has no reply from a person (`!r.bot`). It runs inside a review round, so it never runs after the last one | `lib/scaffold/ai-review-findings.ts` (`findingsUnanswered`); `lib/ai-review-suppression.ts` (`findingsUnansweredFromThreads`) |
| What `unreasonedResolutions` (CRC-C3) covers | The same blind spot: it names resolved-without-reply threads on the next round, on the conversation, as a nudge | `lib/ai-review-threads.ts` (`unreasonedResolutions`) and its docblock |
| What GitHub holds at merge | `required_conversation_resolution` requires each thread to be **resolved**, not **answered**. A resolved thread with no reply passes | `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, the CRC-B8 bullet and the "What holds a green-check finding" row of ADR-032 |
| Which required contexts exist | The ADR-032 reading names `test`, `ai-review` and `closing-references`. The token this worker runs under cannot read branch protection (`gh api …/protection/required_status_checks` answers 404), so today's set is **UNMEASURED** from here | `docs/adr/ADR-032-codeql-is-the-separate-security-pass.md`; `gh api repos/hornjason/rungate/branches/main/protection/required_status_checks` |
| Merge queue | None: no rulesets, so no `merge_group` run at merge time | ADR-032 context table |
| What triggers `ai-review` | `pull_request` with `opened, synchronize, reopened, labeled, unlabeled`, plus `merge_group` and `push` to main (neither has a pull request); no review-comment event. Its permissions are `contents: read`, `id-token: write`, `actions: read`, `pull-requests: write`, `issues: read`; no `statuses: write` | `.github/workflows/ai-review.yml`, lines 41-94 |
| Fork pull requests | 0 of the last 300 pull requests are cross-repository (`isCrossRepository: false` for all) | `gh pr list -R hornjason/rungate --state all --limit 300 --json isCrossRepository` |
| Whether a check run from a `pull_request_review_comment` run attaches to the pull request's head SHA | UNMEASURED. GitHub documents `GITHUB_SHA` for that event as the last merge commit on the ref, not the head | not read; the reason the shape below sets a status on an explicit SHA |

## Decision

A new commit status context, `ai-review-answered`, is set on the pull request's head SHA by **one** writer: a generated workflow, `ai-review-answered.yml`. It is `success` when every finding thread on the pull request has a reply from a person, `failure` when one has none, and `error` when the replies could not be read. It runs when a reply is created, edited or deleted (`pull_request_review_comment`) and when an `ai-review` run finishes (`workflow_run: completed`), which is after that run has posted its findings. Once Jason makes it a required context on `main`, a final-round finding resolved with no reply cannot be merged, because the status stays red whatever the thread's resolved flag says.

## Decisions

1. **A commit status from a workflow of its own, not a second meaning for the `ai-review` check — by default.** This is the issue's first shape. One check keeps one meaning: `ai-review` says whether the reviewer ran and found a blocking finding. A reply event needs no model call, no OIDC token and no round budget, so re-running the whole job on it would spend all three to read a thread list. A status is written against an explicit SHA, which the check-run route cannot promise (the last row above).
2. **The readers are the existing two, over every finding thread on the pull request — by default.** `findingsUnanswered` defines "a finding thread" as a thread carrying the key marker, so the gate's coverage is the marker's coverage and a thread without it, a person's own, is not held and "answered" (a reply with `!r.bot`), and it skips a class thread. `populationOwed` holds a class thread to the stricter reply CRC-N7 asks for ("population: N sites, M defective — search: ..."). The status calls **both**, unchanged, so a class finding in the last round is held too, and the next round and the merge gate cannot disagree. It reads **every** finding thread, not only the last round's, because the carried threads are already refused until answered: a thread from round one resolved with no reply was refused at round two, and is refused again here. Resolving a thread changes nothing either reader looks at, so the gate needs no resolution event: it stays red until a person replies. The thread list is read **again after the round posts its findings**: the carry step's list predates them.
3. **Three states, and an unreadable thread list is `error`, never `success` — by default.** `UNANSWERED_REPLIES_NOT_READ` is the existing UNMEASURED reading, and `POPULATION_REPLIES_NOT_READ` is `populationOwed`'s own: either one sets `error` when nothing else is known, so a class thread whose replies were not carried never reads as `success`. When some thread is known unanswered the state is `failure`, which wins over `error` because a named thread is more readable than an unreadable one; no precedence produces `success`. A status that reads green when the replies were not carried is the shape `.claude/rules/checks-must-be-able-to-fail.md` forbids. Each state's description names the unanswered threads, so the red is readable from the pull request. Each description is cut to GitHub's 140-character cap for a commit status (a longer one is refused with 422, so the state would never be written), naming the first unanswered thread and a count rather than every thread.
4. **One writer, so there is no ordering to argue about — by default.** `.github/workflows/ai-review-answered.yml`, an owned file beside `security-review.yml`, with `permissions: pull-requests: read, actions: read, statuses: write` and nothing else (`actions: read` lets a reply-event run list the head's `ai-review` runs, which decision 5's skip rule needs), is the only thing that writes the status. It triggers on `pull_request_review_comment: [created, edited, deleted]` and on `workflow_run: workflows: [AI Review], types: [completed]`, so a review that posts findings is followed by a read of them, and a reply is followed by another. It checks out nothing from the pull request and runs no pull-request code; the `workflow_run` event carries `head_sha` and the pull request number, and a run with none sets nothing. Each run re-reads the thread list at its start, and the workflow serialises per pull request (`concurrency`, `cancel-in-progress: false`), so every write is made from a read taken after the one before it. `ai-review.yml` is not touched: it gains no permission and no step. A reply that lands between a run's read and its write leaves the status red until the next event; that is the safe direction, and the status description says how to clear it.
5. **A new head has no status, and the review's end sets one — by default.** A required context that has not reported blocks, so after a push the new SHA is blocked until `ai-review` finishes and its `workflow_run` event sets the status. That must not become a block that never clears, so the workflow always reads the thread list and sets the state decisions 2 and 3 give. One rule, which defers to Decision 3 for every run conclusion: a thread known unanswered gives `failure`, whatever the run's conclusion; otherwise a head the review never covered gives `error`; otherwise `success`, and an unreadable thread list is `error` before any of these (Decision 3). A reply-event run writes nothing on a head whose `ai-review` run has not completed, so the head stays pending until the `workflow_run` event sets it and a reply cannot write `success` before the review covered the head. A head the review never covered is one whose run ended `failure` with no finding thread on this head (a thread whose commit is the head SHA; the review step exits `failure` at its required-exit paths before posting anything), or ended `cancelled`, `timed_out`, `startup_failure`, `skipped`, `neutral`, `action_required`, `stale` or any other conclusion that is not `success`; its description names the conclusion, and a re-run clears it. A `failure` run that did post a finding thread on this head is read from the threads, because a run that posts a blocking finding ends `failure` (ADR-032). A `success` run is covered only when the review's ledger comment holds a round for this head SHA with a measured verdict (findings not null): a consumer tree with no credential ends the run `success` having reviewed nothing (`ai-review.yml`'s credential step exits 0 unless `RUNGATE_REQUIRE_AI_REVIEW` is `true`), writes no such round, and so reads `error` naming "no review ran", never `success`; the ledger is a pull-request comment, so `pull-requests: read` reads it. Only a covered head with no unanswered thread gets `success`, so a clean pull request is not left waiting and no completed run leaves the head pending. The `push` and `merge_group` triggers have no pull request: `workflow_run` there finds none, sets nothing, and the context is not read on them while no merge queue exists. Turning a merge queue on while the context is required would block every queued merge, because GitHub reads the context on the `merge_group` temporary SHA; that is a decision of its own, and the probe's Human-steps line names it as a precondition. Renovate's pull requests run `ai-review` like any other and so reach the workflow.
6. **A fork pull request cannot satisfy the gate, and that is accepted — by default.** On a fork, `pull_request_review_comment` runs get a read-only token and cannot set the status, and a `workflow_run` for a fork head carries an empty pull request list, so it finds none and sets nothing. The context never reports and the merge is refused. Nothing is lost that was working: no pull request here has come from a fork (row above), and a maintainer unblocks one by pushing its head to a branch in this repository, the route Renovate already takes (ADR-031 decision 1). Making a fork's findings answerable is #3078's question, and this ADR does not pre-empt it.
7. **Making it required is Jason's step, after the workflow has run once — by default.** It is a settings change that needs an admin token. Until then the status is informational and blocks nothing, so the first row can merge without risk to any open pull request. The step follows ADR-032's: the `contexts` endpoint adds one context and leaves the rest of the protection alone, and a whole-object `PUT` would turn `required_conversation_resolution` off.
8. **A conformity probe holds the setting, beside PROTECT-2 — by default.** In a tree whose generated workflows include `ai-review-answered.yml`, the probe fails unless the required contexts include `ai-review-answered`, the same shape as the PROTECT-3 row ADR-032 plans for `CodeQL` under CRC-C2 (PROTECT-3 is not built yet; PROTECT-2 in `lib/conformity.ts` is the built model). Human-steps names the context as owed. Without it a later settings change could drop the context and nothing would say.
9. **CRC-B8 stays unticked after both rows — by default.** The last round's threads are held, but a finding that never became a thread is still held to nothing (#3078, which carries CRC-B8). The pull request that lands each row says `does not complete CRC-B8`.

## Not decided here

- **A finding that is not a thread.** #3078's routes (the pending-review lock, a fork's token, the conversation fallback) and a finding no changed file can hold stay with #3078.
- **A reply that is only "ok".** The reader asks for a reply from a person, as the next round does. Whether a reply must state a reason is CRC-C3's text, which this ADR does not change.
- **The reply-event check run.** Whether a check run on `pull_request_review_comment` attaches to the head SHA is UNMEASURED. If a later reading shows it does, a job-as-context shape becomes possible and would need its own ADR.
- **Whether `rungate-bot` replies count.** The reader's `bot` flag is unchanged. A worker acting as `rungate-bot` is treated as the existing next-round rule treats it.

## Steps only Jason can take

1. **Merge this pull request.** That places the two rows below (ADR-030).
2. **Require the status**, after row 1 has merged and the context has appeared on a pull request. Read the exact name from a head SHA first (`gh api repos/hornjason/rungate/commits/<sha>/statuses --jq '.[].context'`), then add it:

   ```
   gh api -X POST repos/hornjason/rungate/branches/main/protection/required_status_checks/contexts -f 'contexts[]=ai-review-answered'
   ```

## Criteria

Quoted from the spec line exactly (`specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, `needs: test`, `placement: Phase 4`). This ADR adds none and changes no text.

- CRC-B8: **Every finding is answered** — fixed, or resolved with a stated reason. A finding is never silently dropped and never becomes a tracker item by default.

## Decomposition

Two rows, both serving CRC-B8, each under ten files. Row 2 is blocked by row 1's Outcome, word for word, because two rows serving one criterion cannot name its id, and by Jason's step 2 sitting between them in time (the probe is only true once the context is required). Neither pull request ticks CRC-B8: each says `does not complete CRC-B8`, and #3078 is the open issue that carries it.

Row 1 plants a final-round finding thread (and, in a second case, a class thread with a reply that states no population) resolved with no person's reply and asserts the status is `failure`. A mutant with the refusal removed must go `success`. Its second case asserts a reply flips the status to `success`, and its third that an unreadable thread list sets `error`.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-B8 | Set an ai-review-answered status from the finding threads on every review and every reply | lib/scaffold/ai-review-answered-workflow.ts, lib/scaffold/ai-review-findings.ts, lib/scaffold/steps.ts, lib/scaffold/owned-files.ts, .claude/rules/harness-managed.md, .github/workflows/ai-review-answered.yml, test/ai-review-answered.test.ts | — | — |
| CRC-B8 | Refuse a tree that does not require the ai-review-answered status | lib/branch-protection.ts, lib/conformity.ts, lib/scaffold/human-steps.ts, test/branch-protection-gate.test.ts, test/human-steps.test.ts | — | Set an ai-review-answered status from the finding threads on every review and every reply |
