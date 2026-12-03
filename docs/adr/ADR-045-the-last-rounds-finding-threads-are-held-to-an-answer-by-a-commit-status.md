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
| What triggers `ai-review` | `pull_request` with `opened, synchronize, reopened, labeled, unlabeled`; no review-comment event. Its permissions are `contents: read`, `id-token: write`, `actions: read`, `pull-requests: write`, `issues: read`; no `statuses: write` | `.github/workflows/ai-review.yml`, lines 41-94 |
| Fork pull requests | 0 of the last 300 pull requests are cross-repository (`isCrossRepository: false` for all) | `gh pr list -R hornjason/rungate --state all --limit 300 --json isCrossRepository` |
| Whether a check run from a `pull_request_review_comment` run attaches to the pull request's head SHA | UNMEASURED. GitHub documents `GITHUB_SHA` for that event as the last merge commit on the ref, not the head | not read; the reason the shape below sets a status on an explicit SHA |

## Decision

A new commit status context, `ai-review-answered`, is set on the pull request's head SHA. It is `success` when every finding thread on the pull request has a reply from a person, `failure` when one has none, and `error` when the replies could not be read. The `ai-review` threads step sets it after posting, and a small generated workflow on `pull_request_review_comment: created` sets it again when a reply arrives. Once Jason makes it a required context on `main`, a final-round finding resolved with no reply cannot be merged, because the status stays red whatever the thread's resolved flag says.

## Decisions

1. **A commit status set by the threads step, not a second meaning for the `ai-review` check — by default.** This is the issue's first shape. One check keeps one meaning: `ai-review` says whether the reviewer ran and found a blocking finding. A reply event needs no model call, no OIDC token and no round budget, so re-running the whole job on it would spend all three to read a thread list. A status is written against an explicit SHA, which the check-run route cannot promise (the last row above).
2. **The readers are the existing two, over every finding thread on the pull request — by default.** `findingsUnanswered` defines "a finding thread" (the key marker) and "answered" (a reply with `!r.bot`), and it skips a class thread. `populationOwed` holds a class thread to the stricter reply CRC-N7 asks for ("population: N sites, M defective — search: ..."). The status calls **both**, unchanged, so a class finding in the last round is held too, and the next round and the merge gate cannot disagree. It reads **every** finding thread, not only the last round's, because the carried threads are already refused until answered: a thread from round one resolved with no reply was refused at round two, and is refused again here. Resolving a thread changes nothing either reader looks at, so the gate needs no resolution event: it stays red until a person replies. The thread list is read **again after the round posts its findings**: the carry step's list predates them.
3. **Three states, and an unreadable thread list is `error`, never `success` — by default.** `UNANSWERED_REPLIES_NOT_READ` is the existing UNMEASURED reading, and `POPULATION_REPLIES_NOT_READ` is `populationOwed`'s own: either one sets `error` when nothing else is known, so a class thread whose replies were not carried never reads as `success`. When some thread is known unanswered the state is `failure`, which wins over `error` because a named thread is more readable than an unreadable one; no precedence produces `success`. A status that reads green when the replies were not carried is the shape `.claude/rules/checks-must-be-able-to-fail.md` forbids. Each state's description names the unanswered threads, so the red is readable from the pull request.
4. **A reply workflow of its own, generated by the scaffold — by default.** `.github/workflows/ai-review-answered.yml`, an owned file beside `security-review.yml`, with `permissions: pull-requests: read, statuses: write` and nothing else. It triggers on `pull_request_review_comment: [created]`. It checks out nothing from the pull request and runs no pull-request code, so the read-only fork token and the write token never meet untrusted input. Both writers re-read the thread list immediately before they write, and the reply workflow serialises per pull request (`concurrency`, `cancel-in-progress: false`). The `ai-review` job's write sits outside that group (it has no `concurrency`, and adding one would serialise the whole review), so two runs on one head can interleave: a run that read the list before another posted a finding can write `success` after that run's `failure`. The window is narrow and closes itself, because each posted finding is a created review comment that fires the serialised reply workflow, which re-reads the list and writes `failure` again; it is not excluded by construction, and the row-1 test does not claim it is. The residual is the other direction too: a reply that lands between a reader's read and its write leaves the status red until the next reply or re-run. That is the safe direction, and the status description says how to clear it.
5. **A new head has no status, and every path through `ai-review` that starts a step ends by setting one — by default.** A required context that has not reported blocks, so after a push the new SHA is blocked until its review runs. That must not become a block that never clears. The status step therefore runs `if: always()` in the `ai-review` job, after the threads step, and the workflow-level `permissions` block of the generated `ai-review.yml` (the only one it has; row 1's files) gains `statuses: write` beside its five entries, not a job-level block, which would replace them and drop `id-token: write`; today's block lacks it (row above), without which the POST is refused and a clean pull request would never report. It sets: `success` when the thread list was read and every finding thread is answered, or there are none; `failure` when one is not; `error` when the list could not be read, **and** when the job stopped before the threads step (no credentials, the round budget spent, an earlier step failed), with a description naming that reason, so the red says why and a re-run clears it. A run that never starts a step (runner or job provisioning failed) posts nothing and leaves the context pending: that is the one path the status step cannot cover, and the recovery is the same re-run, which is also how a failed `ai-review` check is cleared today. A pull request with no finding threads gets `success` from the same step, so a clean pull request is not left waiting. The `push` and `merge_group` triggers have no pull request: the step sets nothing there, and the context is not read on them while no merge queue exists. Turning a merge queue on while the context is required would block every queued merge, because GitHub reads the context on the `merge_group` temporary SHA; that needs the step to set it there too, is a decision of its own, and the probe's Human-steps line names it as a precondition. Renovate's pull requests run `ai-review` like any other and so reach the step.
6. **A fork pull request cannot satisfy the gate, and that is accepted — by default.** On a fork, `pull_request` and `pull_request_review_comment` runs get a read-only token, so neither writer can set the status, the context never reports, and the merge is refused. Nothing is lost that was working: no pull request here has come from a fork (row above), and a maintainer unblocks one by pushing its head to a branch in this repository, the route Renovate already takes (ADR-031 decision 1). Making a fork's findings answerable is #3078's question, and this ADR does not pre-empt it.
7. **Making it required is Jason's step, after the workflow has run once — by default.** It is a settings change that needs an admin token. Until then the status is informational and blocks nothing, so the first row can merge without risk to any open pull request. The step follows ADR-032's: the `contexts` endpoint adds one context and leaves the rest of the protection alone, and a whole-object `PUT` would turn `required_conversation_resolution` off.
8. **A conformity probe holds the setting, beside PROTECT-2 — by default.** In a tree whose generated workflows include `ai-review-answered.yml`, the probe fails unless the required contexts include `ai-review-answered`, the same shape as the PROTECT-3 row ADR-032 plans for `CodeQL` under CRC-C2 (PROTECT-3 is not built yet; PROTECT-2 in `lib/conformity.ts` is the built model). Human-steps names the context as owed. Without it a later settings change could drop the context and nothing would say.
9. **CRC-B8 stays unticked after both rows — by default.** The last round's threads are held, but a finding that never became a thread is still held to nothing (#3078, which carries CRC-B8). The pull request that lands each row says `does not complete CRC-B8`.

## Not decided here

- **A finding that is not a thread.** #3078's routes (the pending-review lock, a fork's token, the conversation fallback) and a finding no changed file can hold stay with #3078.
- **A reply that is only "ok".** The reader asks for a reply from a person, as the next round does. Whether a reply must state a reason is CRC-C3's text, which this ADR does not change.
- **The reply-event check run.** Whether a check run on `pull_request_review_comment` attaches to the head SHA is UNMEASURED. If a later reading shows it does, a job-as-context shape becomes possible and would need its own ADR.
- **A reply deleted or edited afterwards.** The reply workflow triggers on `created` only, so a deleted reply leaves the status green until the next run on the pull request. Closing this needs `deleted` and `edited` triggers and is a follow-up row if it is seen.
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
| CRC-B8 | Set an ai-review-answered status from the finding threads on every review and every reply | lib/scaffold/ai-review-answered-workflow.ts, lib/scaffold/ai-review-step.ts, lib/scaffold/ai-review-findings.ts, lib/scaffold/steps.ts, lib/scaffold/owned-files.ts, .claude/rules/harness-managed.md, .github/workflows/ai-review-answered.yml, .github/workflows/ai-review.yml, test/ai-review-answered.test.ts | — | — |
| CRC-B8 | Refuse a tree that does not require the ai-review-answered status | lib/branch-protection.ts, lib/conformity.ts, lib/scaffold/human-steps.ts, test/branch-protection-gate.test.ts, test/human-steps.test.ts | — | Set an ai-review-answered status from the finding threads on every review and every reply |
