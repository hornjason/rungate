---
doc-type: adr
status: accepted
created: 2026-12-08
updated: 2026-12-08
---

# ADR-051 — Retire the ship pipeline (ship.js, ship-issue) and keep every lane gate

## Status

**Proposed, 2026-12-08, by worker nuc-w130 on #4112.** Jason decides; he merges it.
His direction is recorded on #3005: "i would say retire adr, have we tested on
dashboard with UI work and how UI testing is done? I agree our solution now
looks better , quicker and more robust with less tokens probably"
(https://github.com/hornjason/rungate/issues/3005#issuecomment-7526098306).
Written with `status: accepted` so the merge places the plan (ADR-030;
`closing-references` refuses an ADR whose plan says `proposed`), so **Jason's
merge is the acceptance**. The criterion text (CRC-M20, CRC-M21), the
retirement of 80 existing criteria and the two Claim checks are his to approve
in that review; the new criteria are unticked, and no existing criterion's text
is changed here.
Proposed for him to reverse: `workflows/batch-ship.js` is retired with the
rest (Decision 2).
Nothing in this ADR deletes anything: every removal is a row below.

## Context

| Fact | Reading | How it was read |
|---|---|---|
| Lanes do not use the pipeline | Workers do work-loop steps 4-6 and shepherds steps 7-9; the pipeline is not in either brief | the worker brief (steps 4-6) and the shepherd brief (steps 7-9) under `~/.claude/coordinator/`; `.claude/commands/work-loop.md` |
| The pipeline is large | `workflows/ship.js` 9,542 lines, `ship.run.js` 6,322 (built by `scripts/build-workflow-launch.ts`), `ship-and-heal.js` 592 (launches `ship.run.js`), `batch-ship.js` 304 (does not call `ship.js`; no lane runs it) | `wc -l workflows/ship*.js workflows/batch-ship.js` on `3db39b6a`, 2026-12-08 |
| It drives four role agents | discovery, marcus, quinn and rook; never aditi, serena or auditor. Lane workers use the same four as subagents | `workflows/ship.js`; the worker brief; `.claude/agents/` holds seven |
| It reaches far | 173 files under `test/` name `ship.js` or `ship.run.js` (the issue counted 175 on `origin/HEAD` at filing; 22 are `test/ship-*.test.ts`), 95 non-test files outside `test/` name it, mostly in comments; 80 ticked criteria say "workflows/ship.js contains [...]": 67 in `specs/HARNESS-STANDARD.md`, 4 in `DA-COMPLIANCE-SPEC.md`, 4 in `INSTRUCTION-COMPLIANCE-SPEC.md`, 3 in `GITHUB-API-MIGRATION-SPEC.md`, 1 each in `AGENT-BRIEF-TEMPLATE-SPEC.md` and `HARNESS-GATES.md` | `git grep -l`, `git grep -c '^- \[x\].*workflows/ship' specs` on `3db39b6a`, 2026-12-08 |
| The measures name verdicts only it produces | SUCCESS.md's checks for Claim 2 (`TDD_SEQUENCE_VIOLATED`) and Claim 3 (`SHIP_FAILED`) | SUCCESS.md; #4112 |
| This repository already ships without it | `ship.mode` is `direct` since 2026-10-19 | `.claude/rules/ship-workflow.md`; `lib/ship-mode.ts` |
| DDB does not | DDB sets no `ship.mode`, so it is in harness mode: its generated rule says `Skill("ship-issue")` and its `CLAUDE.md` says Quinn and Rook run through the ship workflow | #4112 (measured by its filer on asaCommandCenter) |
| The skill is outside this repository | `~/.claude/skills/ship-issue/` and the old `~/.claude/skills/ship/` live in Jason's user config | #4112 |

### How UI work is tested on DDB today (Jason's question)

Read on asaCommandCenter by #4112's filer, 2026-12-08; this ADR repeats it and has not re-run it.

- DDB's `ci.yml` runs, on every pull request: `Visual regression tests` (line 481: `test/visual-baseline.spec.ts` against 4 committed PNG baselines); `Regression tests (UI + API)` (line 713: `scripts/ui-regression-local.sh`, running `test/ui-regression.spec.ts`, 64 describes, UI-REG-001 to UI-REG-058, and `test/regression.spec.ts`); and `Container E2E tests` (line 768: `test/api/` and `test/contracts/`, which are API tests, not UI tests).
- **Until Jason's change of 2026-12-08 none of these was a required check.** `main` required `Harness gate checks`, `test` and `ai-review`; `pr-watch.ts` under `~/.claude/coordinator/` lets a PR through when only a non-required check failed. Not observed: none of the last 40 merged DDB PRs had a red UI check at its head.
- **Now:** Jason answered "Yes, require both" and then "Done" on #4112; the helm read DDB's required contexts live at 19:04Z as `["Harness gate checks","test","ai-review","Regression tests (UI + API)","Visual regression tests"]`. Item 8 of the issue is closed by that branch-protection change, not by a file in this repository. Both jobs run only on `pull_request` (skipped, so passing, in the merge queue), on the self-hosted `mac-mini-live` runner.
- No worker drives a browser before its PR: lane workers start with no MCP servers (`dispatch.ts` under `~/.claude/coordinator/`) and DDB's quinn drives a browser only through `mcp__playwright__*`. PR #2802 passed all checks with one of 14 files UI, and its body says "Not measured: ... the rendered badge in a browser."
- **What the lanes lost:** for a project that declares `pages` (DDB declares 18), `ship.js` had quinn drive a browser with screenshots: against local dev in Validate (lines 5826-6043), against the rebuilt container in Verify (6784-8641) and for UI criteria in Prove (8982 onward). Nothing replaces that before the PR; CI is now the only UI gate, and it is required.

## Decision

**Not built yet: this ADR decides it, and the rows below build it.** The ship
pipeline is retired: the four `workflows/` files, `scripts/build-workflow-launch.ts`,
the `ship-issue` entry point and `ship.mode: "harness"` are removed, and every
lane gate stays where it is. Until a row merges, nothing in this repository
changes.

## Decisions

1. **Retire the pipeline — Jason, 2026-12-08 (#3005).** The lanes already ship through the work loop, which costs fewer tokens and has run every merged change since 2026-10-19; the pipeline's 16,760 lines and the 80 criteria that quote them are kept alive only by themselves.
2. **`batch-ship.js` goes with it — by default; Jason to reverse.** It does not call `ship.js` and no lane runs it, so keeping it keeps a launcher for a pipeline that is gone.
3. **Every lane gate stays, and lives where it lives today — by default.** None of the gates below runs inside the pipeline.

   | Gate | Lives in |
   |---|---|
   | `ai-review` | `lib/scaffold/ai-review-step.ts` |
   | `ai-review-answered` | `lib/scaffold/ai-review-answered-workflow.ts` |
   | `closing-references` | `scripts/audit-closing-references.ts`, `lib/pre-pr-evidence.ts` |
   | The ADR-033 pre-PR review | `templates/process/work-loop.md` step 5; the direct-mode branch of `lib/ship-mode.ts` |
   | `verify-merge-ref`, `pr-wait` | `scripts/verify-merge-ref.ts`, `scripts/pr-wait.ts` |
   | `test` (runs the stage ladder) | `.github/workflows/ci.yml` |
   | `issue-audit` | `.github/workflows/issue-audit.yml` |
4. **All seven role agents stay — by default.** The lanes use four as subagents and the scaffold ships all seven to consumers; the pipeline's retirement does not remove an agent.
5. **`lib/ship-mode.ts` loses its harness branch, and the direct-mode body is the only one — by default.** The `ShipPolicy` mode stays readable so a consumer config that still says `"harness"` is refused by name, not silently treated as direct. An absent `ship.mode` resolves to `direct` once the harness branch is gone (today `DEFAULT_SHIP_MODE` is `"harness"`, which is why DDB is in harness mode); DDB sets `ship.mode: "direct"` in its own config first, which is valid today, and is then re-scaffolded, through a DDB issue. The ordering is a tracker edge, not prose: whoever picks up row 22 (the harness-mode removal) files that DDB issue before starting, and that row's issue is marked `blocked by` it on GitHub (cross-repository), so row 22 is not ready until the DDB config change lands. `plan-issues` cannot express a cross-repository edge, so it is added by hand when the DDB issue is filed.
6. **Claims 2 and 3 are read from lane gates, not pipeline verdicts — proposed; Jason approves, the DA writes SUCCESS.md.**
   - Claim 2 (the proof is a test, not a tick): a merged pull request counts as clean when its `closing-references` ran and passed on the head and its body's `## Pre-PR review` section is present. `TDD_SEQUENCE_VIOLATED` is no longer a reading anywhere.
   - Claim 3 (a bad ship is stopped, not described): the reading is the share of merged pull requests whose required checks (`test`, `ai-review`, `closing-references`, `ai-review-answered`) all passed on the merged head, and `verify-merge-ref --after-merge` read no `PUSHED_AFTER_MERGE`. `SHIP_FAILED` is no longer a reading.
   - Both read GitHub's check runs, which already exist; a pull request whose checks cannot be read is UNMEASURED, never a pass.
7. **Jason removes the two skill folders himself — as ADR-029 decision 2 did.** An agent never writes under `~/.claude/skills/`.
8. **DDB's required UI checks are Jason's, and are done (2026-12-08).** The pre-PR half — nothing checks the UI before the PR — is a DDB issue: its `.claude/rules/regression-tests.md` (loads for `dashboard/src/**`) tells the worker to run `scripts/ui-regression-local.sh` before its PR. CI stays the gate; workers get no browser MCP. A DDB issue is filed by whoever picks this plan up, in that repository.

## Not decided here

- **The residual sweep.** After rows 1-6 merge, `git grep -n -E 'workflows/ship(\.run)?\.js|ship-and-heal|batch-ship|Skill\("ship-issue' -- ':!docs/adr' ':!docs/research' ':!reference'` names the remaining files exactly (about 95 non-test files, most of them a comment, and the tests that name `ship.js` only as a fixture). It is filed then, in groups of under ten files, because listing 270 files from this table would be a guess that rule 2 forbids.
- **`test/ship-skill-folder.test.ts` and `test/ship-skill-name.test.ts`.** They read the skill folders outside this repository; whether they go with the skill folders is decided in the row that touches them, after Jason's removal.
- **What replaces the browser quinn drove in Validate, Verify and Prove.** This ADR only closes the CI half (done) and the pre-PR instruction (DDB issue). A worker driving a browser before the PR is a larger decision, and no measurement says a red UI check has ever reached `main`.
- **The count of 80.** The retirement row re-runs `git grep -n '\- \[x\].*workflows/ship' specs/` on its own tip; criteria that name the files in other ways are decided there, each with Jason's text.

## Criteria

- CRC-M20: The ship pipeline is retired (2026-12-08, ADR-051): `workflows/ship.js`, `workflows/ship.run.js`, `workflows/ship-and-heal.js`, `workflows/batch-ship.js` and `scripts/build-workflow-launch.ts` do not exist, `lib/ship-mode.ts` has no `"harness"` mode, and no file outside `docs/adr`, `docs/research`, `reference` and retired criterion lines names the launch path, `ship-and-heal`, `batch-ship` or `Skill("ship-issue")`. Every lane gate in ADR-051 Decision 3 still exists. (behavioral)
- CRC-M21: Each criterion that says `workflows/ship.js contains [...]` is retired the way CRC-M19 retired CRC-M18: unticked, its proving test deleted with the file it read, and its reason kept under Deliberately not adopted in the spec that held it (2026-12-08, ADR-051). (behavioral)

## Decomposition

Twenty-three rows, ordered so that **no row's merge reds `test` for a file a later
row has yet to touch**. Rows 1 and 2 retire the criteria first, while the files
they read still exist, because a retirement unticks and so cannot go red;
rows 3 to 19 then delete or rewrite every test that reads a ship workflow file, row 20 the `test/helpers/ship-block.ts` and `consumer-ship-sites.ts` helpers with the tests still importing them, and row 21 `gates/schema-parity.test.ts` with the package-closure acknowledgements for it, after every group that imports it
(about ninety files), and only row 22 deletes the workflows, blocked by all of them.
Rows 23 and 24 follow it. `lib/launch-base.ts`, `lib/affected-tests.ts` and `scripts/sync-spec-tests.ts` are NOT deleted: `lib/issue-filing-gate.ts`, `scripts/select-affected-tests.ts`, `scripts/text-dependents.ts` and the gate executor still use them, so they are live code, not pipeline code. `CODE-MAP.md` is generated and is regenerated, never edited. The ordering is the finding of this ADR's own review: a
first draft deleted the files in row 1, and `test/spec-compliance.test.ts` reads
`workflows/ship.js` at module load, so every removal PR would have been red.

The file lists for rows 3 to 19 are a first cut by a heuristic (a test that
names a ship workflow file beside a file read, taken on `3db39b6a`, 2026-12-08):
a row's first step is to run its files with the four workflow files moved
aside, delete or rewrite what goes red, and drop a file that stays green from
the row; a row that finds it must touch more than 9 files splits itself before
it starts. Several of these tests cover a `lib/` module only the pipeline reaches
(for example `lib/issue-extraction.ts`); the module goes with its test in the
residual sweep (Not decided here), never before. `SUCCESS.md`,
`project-state.json` and `PROJECT-STATE.md` are DA-owned and are in no row
(Decision 6).

One row per issue; `plan-issues --decompose` reads this table.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-M21 | Retire the criteria that name ship.js in the harness standard | specs/HARNESS-STANDARD.md | — | — |
| CRC-M21 | Retire the criteria that name ship.js in the other five specs | specs/DA-COMPLIANCE-SPEC.md, specs/INSTRUCTION-COMPLIANCE-SPEC.md, specs/GITHUB-API-MIGRATION-SPEC.md, specs/AGENT-BRIEF-TEMPLATE-SPEC.md, specs/HARNESS-GATES.md | — | — |
| CRC-M21 | Delete the first group of ship pipeline tests | test/ship-ceremony-tier-floor.test.ts, test/ship-collect-destination.test.ts, test/ship-collect-target.test.ts, test/ship-config-unresolved.test.ts, test/ship-failure-report.test.ts, test/ship-gate-refusal-intake.test.ts, test/ship-local-env-clause.test.ts, test/ship-mcp-migration.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the second group of ship pipeline tests | test/ship-never-writes-main.test.ts, test/ship-phase-ordering-mutation.test.ts, test/ship-pipeline-hardening.test.ts, test/ship-pr-draft.test.ts, test/ship-pr-on-every-path.test.ts, test/ship-remediation-commits.test.ts, test/ship-scope-verdict.test.ts, test/ship-status-vocabulary.test.ts, test/ship-worktree-allowlist-order.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 1 | test/ac-coverage.test.ts, test/affected-tests.test.ts, test/agent-timings-queued.test.ts, test/agent-timings.test.ts, test/argument-shape-refusal.test.ts, test/bash-write-guard.test.ts, test/battery-record-currency.test.ts, test/blocking-grades.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 2 | test/blocking-grades-trust.test.ts, test/briefed-agent-model.test.ts, test/ci-workflow-probe.test.ts, test/claim-path-safety-parity.test.ts, test/claim-refusal-kinds.test.ts, test/cleanup-exit-not-swallowed.test.ts, test/collect-claim-enforcement.test.ts, test/collect-claim-ownership.test.ts, test/collect-refusal-atomicity.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 3 | test/commit-prompt-no-issue-title.test.ts, test/commit-staging-from-git.test.ts, test/config-reaches-ceremony-tier.test.ts, test/consumer-ceremony-fixture.test.ts, test/container-probe-target.test.ts, test/contract.test.ts, test/decomposed-ship-dispatch.test.ts, test/decomposition-waves.test.ts, test/deletion-verdict-relay.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 4 | test/discovery-ac-validation.test.ts, test/dry-run-evidence-quality.test.ts, test/evidence-satisfiability.test.ts, test/files-changed-path-shape.test.ts, test/gate-check-audit.test.ts, test/gate-refusal-currency.test.ts, test/gate-vacuous-checks.test.ts, test/hill-climb-section-selector.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 5 | test/implement-brief-precedence.test.ts, test/implement-empty-result.test.ts, test/issue-extraction.test.ts, test/persist-receipt-relay.test.ts, test/phase2-decomposition.test.ts, test/plan-coverage.test.ts, test/preserve-every-exit.test.ts, test/preserve-overlap-reading.test.ts, test/prior-branch-closing-keyword.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 6 | test/prior-branch-push-target.test.ts, test/prior-branch-remotes.test.ts, test/prior-work-detection.test.ts, test/prod-quinn-record.test.ts, test/record-build-commit.test.ts, test/recorder-command-executed.test.ts, test/reported-path-refusal.test.ts, test/resume-replays-terminal.test.ts, test/run-attribution.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 7 | test/run-branch-restore-exits.test.ts, test/run-branch-start.test.ts, test/scope-denylist.test.ts, test/security-verdict-blocks.test.ts, test/slug-derivation.test.ts, test/source-slice-structural.test.ts, test/spec-compliance-config.test.ts, test/stale-fail-rereview.test.ts, test/strip-js-comments.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 8 | test/suite-measurement-parity.test.ts, test/terminal-failure-reason.test.ts, test/test-brief-roles.test.ts, test/trajectory.test.ts, test/unit/ambiguous-anchor.test.ts, test/unit/deletion-build-commit-pair.test.ts, test/unit/harness-provenance.test.ts, test/unit/harness-provenance-wiring.test.ts, test/unit/js-top-level-code.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 9 | test/unit/launch-base-wiring.test.ts, test/unit/root-canonicality.test.ts, test/unit/run-branch-wiring.test.ts, test/unit/workflow-state-guard.test.ts, test/unit/worktree-isolation.test.ts, test/validate-workflow-tdz.test.ts, test/verify-deletion-enforcement.test.ts, test/verify-fanout.test.ts, test/wave-claim-propagation.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 10 | test/wave-integration.test.ts, test/workflow-contracts.test.ts, test/workflow-security-integration.test.ts, test/worktree-repo-field-meaning.test.ts, test/worktree-repo-gate.test.ts, test/worktree-repo.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 11 | gates/workflow.test.ts, test/adr-002-regression-guards.test.ts, test/audit-specs-lossless.test.ts, test/census-routing.test.ts, test/collect-rollback-atomicity.test.ts, test/compound-sc-clauses.test.ts, test/config-access-conformity.test.ts, test/config-access-mentions.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 12 | test/consumer-no-rebuild-delegation.test.ts, test/consumer-scope-gate-prevalidation.test.ts, test/consumer-tier-downgrade-mutation.test.ts, test/consumer-tier-gated-subsystems.test.ts, test/contract-parity-derivation.test.ts, test/contract-parity.test.ts, test/discovery-branch-coverage.test.ts, test/evidence-prevalidation-at-verify.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 13 | test/filing-plan.test.ts, test/gate-env-expressibility.test.ts, test/github-create-gated.test.ts, test/harness-standard-security.test.ts, test/line-citation-ratchet.test.ts, test/phase-5.test.ts, test/prompt-doc-reads-conditional.test.ts, test/prove-self-heal-commit.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 14 | test/reachability-refusals.test.ts, test/reported-path-refusal-case-census.test.ts, test/rook-review-scope.test.ts, test/sc-drift.test.ts, test/source-anchor-citations.test.ts, test/structure.test.ts, test/suite-binding-mutation.test.ts, test/sync-spec-tests-paths.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the ship workflow readers in group 15 | test/tdd-checker.test.ts, test/test-census.test.ts, test/text-dependents.test.ts, test/unit/hill-climb-unaccounted.test.ts, test/unit/worktree-file-collection.test.ts, test/validate-workflow-sandbox-capabilities.test.ts, test/workflow-security.test.ts, test/workflow-shell-interpolation.test.ts | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M21 | Delete the security-bundle helper and the tests that still import it | scripts/contract-parity.ts, test/helpers/ship-block.ts, test/helpers/consumer-ship-sites.ts, test/evidence-command-roundtrip.test.ts, test/files-changed-shape-mutation.test.ts, test/workflow-prompt-top-level-cd.test.ts, test/evidence-command-shell-mutation.test.ts, test/commit-subject-quoting.test.ts | — | Delete the first group of ship pipeline tests, Delete the second group of ship pipeline tests, Delete the ship workflow readers in group 1, Delete the ship workflow readers in group 2, Delete the ship workflow readers in group 3, Delete the ship workflow readers in group 4, Delete the ship workflow readers in group 5, Delete the ship workflow readers in group 6, Delete the ship workflow readers in group 7, Delete the ship workflow readers in group 8, Delete the ship workflow readers in group 9, Delete the ship workflow readers in group 10, Delete the ship workflow readers in group 11, Delete the ship workflow readers in group 12, Delete the ship workflow readers in group 13, Delete the ship workflow readers in group 14, Delete the ship workflow readers in group 15 |
| CRC-M21 | Delete the schema-parity reader and the package-closure acknowledgements for it | gates/schema-parity.test.ts, config/package-closure-acknowledged.json | — | Retire the criteria that name ship.js in the harness standard, Retire the criteria that name ship.js in the other five specs |
| CRC-M20 | Delete the four ship workflow files and the launch build script | workflows/ship.js, workflows/ship.run.js, workflows/ship-and-heal.js, workflows/batch-ship.js, scripts/build-workflow-launch.ts, test/workflow-launch-build.test.ts, test/ship-launch-scriptpath.test.ts, test/ship-and-heal.test.ts, test/spec-compliance.test.ts | — | CRC-M21 |
| CRC-M20 | Remove the harness mode from ship-mode and the docs that quote it | lib/ship-mode.ts, package.json, test/ship-mode.test.ts, .claude/rules/ship-workflow.md, hooks/IssueCloseGuard.hook.ts, CLAUDE.md, HARNESS.md, README.md | — | Delete the four ship workflow files and the launch build script |
| CRC-M20 | Delete the launch-base check and its reference page | scripts/check-launch-base.ts, reference/ship-workflow-launch-base.md | — | Remove the harness mode from ship-mode and the docs that quote it |

## Exit conditions

Each is observed, beside the state that must not read as a pass.

| Observed | Must NOT read as a pass |
|---|---|
| The `git grep` in CRC-M20 finds nothing outside retired criterion lines | A grep that ran against a tree where a row's deletion is still on a branch |
| CI `test` passes on each removal pull request, rows 1 to 22 included | A green `test` on a PR whose diff deleted the test that would have failed, or a row-22 merge with a reader test still in the tree |
| On the next lane PR, `ai-review`, `ai-review-answered`, `closing-references` (reading `## Pre-PR review`) and `verify-merge-ref --after-merge` all run | A gate that did not run reading as one that passed |
| On a DDB PR, a deliberately red visual baseline blocks the merge | The required-check list alone: it says the check is required, not that a red one blocks |
