---
doc-type: adr
status: accepted
created: 2026-12-24
updated: 2026-12-24
---

# ADR-054 — The small checks run as one job, and the job keeps the name `closing-references`

## Status

**Written 2026-12-24 by worker nuc-w536 on #5223, with `status: accepted` as `.claude/rules/alignment-process.md` step 2 has the author set it; Jason's merge is the acceptance.** Why an ADR: the change renames or drops a required status context, which is a gate change (AGENTS.md rule 9 step 2). The Decisions agent ruled that change 5 of #5221 moves whole to a successor whose first step is this ADR (https://github.com/hornjason/rungate/issues/5221#issuecomment-8043707516). No generator, workflow or protection edit rides with it. Open for Jason: decision 1 (which name survives), decision 4 (what happens to a consumer that requires `gates`) and decision 8 (the checks of `gates` become merge-blocking wherever `closing-references` is required).

## Context

Serves no criterion: this is consumer CI cost from fleetglass's CI plan row 2 (fleetglass #1979), and no `specs/` line names it.

| Fact | Reading | How it was read |
|---|---|---|
| Two workflows each pay for a runner | `gates.yml` holds one job, `gates` (checkout with full history, setup-bun, `bun install`, the conformity test, spec evidence, secret scan). `closing-references.yml` holds one job, `closing-references` (checkout, setup-bun, `bunx rungate@<pin> audit-closing-references`). | `.github/workflows/gates.yml` and `.github/workflows/closing-references.yml` at `341cc8188`, which are the generated copies (`lib/scaffold/steps.ts` `gatesYml`, `lib/scaffold/closing-references-workflow.ts`) |
| Each run is short | Of the last 30 successful `pull_request` runs, `gates` ran 17 to 29 s (mean 23 s) and `closing-references` 11 to 22 s (mean 15 s). | `gh api repos/hornjason/rungate/actions/workflows/<file>/runs?event=pull_request&per_page=30&status=success`, wall time `updated_at - run_started_at` on 2026-12-24 |
| So the saving is billing rounding, not time | GitHub bills each job to the next whole minute, so two jobs of 15 to 25 s bill 2 runner-min and one of about 40 s bills 1. That matches the plan's predicted 1.0 to 1.3 runner-min per PR. Wall time per PR does not fall, and may rise by the shorter job's length, because the steps now run in series. | Arithmetic from the row above; the plan's figure is fleetglass CI plan row 2 change 5. **The billed minutes were not read from a billing API.** |
| The two have different triggers | `gates`: `workflow_dispatch`, `merge_group`, `push` to the default branch, `pull_request` with no `types:` (so `opened`, `synchronize`, `reopened`). `closing-references`: `pull_request` with `types: [opened, synchronize, reopened, edited]` and `merge_group`. `edited` is ADR-013 decision 4: editing the body is the remedy the refusal prints. | the two files above |
| And different concurrency | `gates` keys a pull request run on `github.ref`. `closing-references` keys an `edited` run on the head sha so an edit never cancels, and is never cancelled by, the run a push started: a required check left cancelled beside a green run stalls the merge (#4997). | `lib/scaffold/light-workflow-concurrency.ts`, the generated `concurrency:` blocks |
| `closing-references` is the required one | This repository's required contexts are `test`, `ai-review`, `closing-references`, `ai-review-answered` and CodeQL. `gates` is not among them here. A consumer's protection is its own: `MERGE_GATE_CHECKS` in `lib/scaffold/human-steps.ts` owes `test` and `ai-review`, and `PROCESS_CHECK_WORKFLOWS` lists `closing-references.yml` only. **Whether any consumer requires `gates` was not read**; the scaffold neither sets nor reads it. | `#5223`'s brief for this repository's list; `lib/scaffold/human-steps.ts` for the scaffold's. Branch protection could not be read with the worker's token (404 from `branches/main/protection`). |
| rungate generates no `name-check` workflow | The CI plan's third small check does not exist here, so the one job holds two checks, not three. | `ls .github/workflows`; `git grep -l name-check -- lib/scaffold` |
| `plugin-release` stays separate | #5223 says `plugin-release.yml:128` re-runs it by file, so folding it in would break that re-run. rungate has no such workflow (`ls .github/workflows`, `git grep -n plugin-release -- lib`: nothing), so it is a fleetglass file and out of this change. | #5223's body, and the two commands |

A status context is a job name. One job reports one context, so **no merge of two jobs can keep both names**. "Every required context is still reported" is therefore true only for the name that survives, and for the other the protection is edited in the same release (#5223's own words).

## Decision

The generator emits one job that runs the small checks, with each step `if: !cancelled()` so a failed step does not hide the next one's result. The job and its context are named `closing-references`. `gates.yml` is no longer generated, its job `gates` stops reporting, and the release that does this carries the protection edit and the consumer step below.

## Decisions

1. **The surviving context is `closing-references` — proposed for Jason.** It is the one this repository requires and the one the scaffold's setup already names (`PROCESS_CHECK_WORKFLOWS`). Keeping it means this repository's protection needs no edit and the one context a consumer was told to require is unchanged. The alternative is to keep `gates` and edit the protection to name it; that edits the protection of every repository that followed the setup, so it was not taken.
2. **The workflow file is `closing-references.yml`, and its triggers are the union of the two.** `workflow_dispatch`, `merge_group`, `push` to the default branch, and `pull_request` with `types: [opened, synchronize, reopened, edited]`. The union is what keeps the required context reporting in every event it reports in today: a required check with no `merge_group` trigger hangs a queue (`test/merge-group-trigger.test.ts`).
3. **Every check step runs on every `pull_request` and `merge_group` event, `edited` included, so the one context means the same thing on every run of a head that branch protection reads.** An `edited` run keys its concurrency on the head sha and runs beside the run a push started (#4997), so two same-named check runs can sit on one sha. A skipped gates step on `edited` would make the later, green run speak for a head whose earlier run failed conformity, spec evidence or the secret scan; how GitHub resolves two same-named runs for a required context was not verified, so the design does not depend on it. The cost is a body edit paying for `bun install` and the gates steps, which the saving is read net of (Not decided here). Steps differ only where an event cannot carry the input: the closing-references audit runs on `pull_request` and `merge_group` and is skipped on `push` and `workflow_dispatch`, which have no pull request to read. Those two events carry no head a protection rule reads (a required context is read on a pull request or a queue entry), so a green `push` or dispatch run with the audit not run speaks for no merge; the claim above holds for every run a protection rule reads. Each step is `if: !cancelled() && <its event condition>`, and a test pins the step set each event runs.
4. **A consumer that requires `gates` is told, and nothing edits its protection.** The release's upgrade output carries a line for it in the form the scaffold's human steps use (`OWED: …`), naming the context to add and the one to drop. The scaffold must not call the protection API: protection is the owner's setting (ADR-027, hooks are not a boundary, CI decides merges, so the CI that decides must keep its required contexts). Until the owner edits it, a protection that still requires `gates` waits for a context nobody reports, and the pull request is blocked. That is the cost of the change and it is a refusal, not a silent pass.
5. **The scaffold drops the generated `gates` job, and deletes `gates.yml` only when that leaves it with no job.** `gates` is in `HARNESS_OWNED_JOBS` (`lib/scaffold/managed-workflow.ts`), so a merge of a generated file that no longer emits it drops it rather than carrying it as a consumer job. That is the mechanism, and it is why the header is not the test: `lib/scaffold/owned-files.ts` tells consumers to add jobs beside `gates` in that file, and the merge keeps the regenerated `# generated-sha:` header on a file that holds them. A file left with no job is deleted; a file left with a consumer job keeps it, and the upgrade says `gates.yml` is no longer generated. The precedent is narrow: `setup-steps.ts` (`rmSync(jobFile, …)` under the mode-none path) already removes the generated `ai-review.yml`, but it deletes the file unconditionally, consumer jobs beside it included, so it is no precedent for the rule here; the deletion that checks for other jobs first, and its test, are new.
6. **The concurrency group is `closing-references`'s, unchanged.** An `edited` run keys on the head sha and everything else on its ref or commit, as #4997 requires. The `gates` group's push and dispatch arms are the same shape, so no run is cancelled that was not before.
7. **Nothing a consumer wrote is deleted.** Decision 5 is the whole rule: only the generated `gates` job goes, and a file is deleted only when it holds no other job.

8. **The merge signal widens, and this ADR says so — proposed for Jason.** `gates` is not required here, so today a red conformity, spec-evidence or secret-scan result does not by protection block a merge. Inside the required `closing-references` job it does, here and on every consumer that requires `closing-references`, and on the merge-queue path. #5223 asks that "green runs and the merge signal do not change"; that holds for a head whose gates pass and does not hold for one whose gates fail. This is the price of keeping the required name (decision 1); the other way to hold the signal is to leave `gates` out of the one job, which defeats the change.
9. **The job takes the union of the two jobs' settings.** `permissions:` is `contents: read`, `pull-requests: read` and `issues: read` (the audit's GraphQL reads need the last two); the checkout is `fetch-depth: 0` (a bounded depth reports UNMEASURED, #987) and setup-bun runs on every event, because the audit's `bunx` needs it too. Widening a read-only token is the cost; no write scope is added.
10. **Decisions 5, 7 and the Decomposition below are guidance for the successor issue, not rulings on its code.** What this ADR rules on is the surviving context, the triggers, the step conditions, the signal and the consumer line.

## Not decided here

- **What happens to the measured saving if bun install dominates, or if body edits eat it (decision 3).** The plan's 1.0 to 1.3 is the target; it is read from fleetglass's effmap rows on its first 3 to 5 pull requests after the release (the issue's "How we will know"). If the reading is under 1.0 the change is reverted by the same route, a successor issue and an ADR, not by editing this one.
- **Whether `closing-references`'s audit should wait for the gates steps or run first.** The steps are independent and each runs under `!cancelled()`, so order only changes which result is read first. The implementation chooses, and a test pins it.
- **Whether `plugin-release` and the other small workflows (`specs-placed`, `criterion-label`) join the job.** Only the two named in the ruling do.
- **The consumer count that requires `gates`.** Decision 4 is written for the unmeasured case; if the reading says none does, its line is a no-op, not a reason to drop it.

## Criteria

None. This ADR serves no criterion and ticks nothing.

## Decomposition

One issue follows this ADR's merge, serving no criterion, named here because `plan-issues --decompose` reads criterion rows and there is none to table:

- **Outcome:** the generator emits one job named `closing-references` for the small checks, removes the `gates.yml` it used to write, and the upgrade names the protection edit a consumer owes.
- **Files:** `lib/scaffold/closing-references-workflow.ts`, `lib/scaffold/steps.ts`, `lib/scaffold/managed-workflow.ts`, `lib/scaffold/human-steps.ts`, `lib/scaffold/owned-files.ts`, and the other `lib/scaffold` files that name `gates.yml` or the `gates` job (`workflow-census.ts`, `workflow-drift.ts`, `write-steps.ts`, `defaults.ts`, `profiles.ts`, `rehearsal.ts`), `.github/workflows/gates.yml` (deleted) and `.github/workflows/closing-references.yml` (regenerated), `test/closing-references-workflow.test.ts`, `test/scaffold-ci-config.test.ts`.
- **Blocked by:** this ADR's merge.

**Size warning, from `git grep -ln "gates.yml" -- test`:** at least ten test files name `gates.yml` (34 files at the time of writing, among them `ai-review-workflow`, `bun-version-agreement`, `bun-version-moving-tag`, `ci-concurrency`, `ci-history-depth`, `consumer-requirements-ownership`, `gates-spec-evidence-step` and `workflow-drift-validation`), so #5223's file list is short and the change very likely breaks AGENTS.md rule 3's ten-file bound. The successor issue is split before it starts, not during review: generator and `gates.yml` removal first, then the tests that read it, with the committed `.github/workflows/` copies regenerated by `rungate scaffold .`, never by hand.
