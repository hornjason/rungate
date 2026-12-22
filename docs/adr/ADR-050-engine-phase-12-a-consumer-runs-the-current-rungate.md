---
doc-type: adr
status: accepted
created: 2026-12-07
updated: 2026-12-22
---

# ADR-050 — A consumer runs the current rungate with no hand step (Engine Phase 12)

## Status

**Accepted on merge, 2026-12-07** (`status: accepted` is set in this pull request, as alignment-process step 2 has the author do, because `closing-references` refuses a plan on a `proposed` ADR, ADR-030 Decision 1; the pull request is not merged until Jason says yes, and his merge is the decision). He chose the shape: "Option 1 + CRC-C5 (Recommended)" (#2106 issuecomment-7496441787). On this pull request he accepts, edits or drops each of the seven criterion texts below: an edit is a change to the spec line and to its quote in Criteria, and a drop removes the line, its row here and its reservation. Filed as #4038, which this pull request closes.

## Context

It serves Claim 5 (the harness works on a repo that is not this one) first. Today a rungate release reaches a consumer's pin only through a bump pull request someone files by hand. Measured on 2026-12-07, from the pull request lists of the three repositories:

| # | Reading | Measured | Where the cause is |
|---|---|---|---|
| 1 | **Hand-filed bump pull requests** | 8 in 4 days (2026-12-03 23:31Z to 12-07 15:42Z), all opened by rungate-bot workers: asaCommandCenter #2680, #2788, #2801, #2807; fleetglass #30, #57, #160, #208 | No command makes the pin pull request, so each lane writes one |
| 2 | **Renovate opens none** | 0 pull requests on rungate, fleetglass and asaCommandCenter | The rungate rule waits for "before 6am on monday" and a 3-day release age (`lib/scaffold/renovate-config.ts`, ADR-031 Decision 2), and a candidate's soak is already its age gate (`docs/guides/RELEASING.md`, "The soak") |
| 3 | **`rungate-upgrade.yml` pushes nothing** | On both consumers it ends `success` with "UNMEASURED — ... the repository stores no RUNGATE_UPGRADE_TOKEN" (asaCommandCenter run 47783433405) | Setup's rows (`lib/scaffold/setup-steps.ts`) do not list that secret, so nothing tells a person it is owed |
| 4 | **A job merged red on its own head** | #3966 added `test-no-network` and merged with shards (2) and (4) red on its head `975108d83`; 22 red main runs followed, and 22 of the next 40 merged pull requests carried that job red at their head | Nothing ties the merge to a job the pull request's own diff added |

Engine Phase 11 (ADR-048, milestone 23) is closed, 9 issues closed and 0 open, so Ready is thin and this phase is the next unblocked work. Row 4 is not about consumers; it rides here because the same option carries it (Decision 3).

## Decision

Once every row below ships, a release reaches each consumer's pin with no hand step: `rungate upgrade <version>` opens the pin pull request carrying the pin and that version's re-scaffold (SC-2855); `rungate upgrade --check` says whether a pin is current for its channel (SC-2856); Renovate's rule for the pin follows the channel instead of waiting for a weekly window (SC-2857); setup lists the one secret the upgrade workflow needs (SC-2858); after a reply the answered check reads the head's latest measured round (CRC-B19); a pull request cannot merge while a job its own diff changed is red (CRC-C5); and two releases reach both consumers' pins that way with no bump issue filed by hand (SC-2859).

The engine criteria are `### Phase 12 — a consumer runs the current rungate with no hand step` in `specs/SPEC-TO-BOARD-PIPELINE-SPEC.md`; the review criteria go in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`'s Phase 4 and Phase 6.

## Decisions

1. **`rungate upgrade` opens each consumer's pin pull request as the fleet's lane login, rungate-bot, so it needs no new secret — Jason, 2026-12-07 (#2106 issuecomment-7496441787).** The command runs where a lane already holds that login. A run that cannot push prints UNMEASURED and names the missing credential, never success (SC-2855).
2. **fleetglass follows the `next` channel — Jason, 2026-12-07 (same comment).** A consumer opts in through its committed config; every other consumer stays on `latest` (SC-2856, SC-2857). The fleet's sweep reads the `--check` line and runs SC-2855; that half is fleetglass's, in agent-workbench, and is not a row here.
3. **CRC-C5 rides alongside as one row in Convergence Phase 6 — Jason, 2026-12-07 (same comment).** It is not a consumer criterion. CRC-B19, the other review row, is placed in Phase 4 with the answered-check rows; #4022 carries its other half, so the plan gives it no second row.
4. **SC-2857 amends ADR-031 Decision 2 for the rungate pin only — drafted by the helm, accepted by Jason, 2026-12-08 (PR #4042 comment 7517397923).** The pin keeps its own pull request and its `rungate-upgrade` label; it loses the weekly window and the 3-day `minimumReleaseAge`. Every other package keeps ADR-031's weekly policy. **It also gains an exemption from ADR-031's "never auto-merged" — Jason, 2026-12-08 (PR #4042, "Pin PR auto-merges"):** the pin pull request merges itself once the consumer's required checks pass, so no release waits on him; SC-2855's pull request carries the re-scaffold from the start, so the reason for the rule is gone for this pull request. Every other pull request ADR-031 covers stays unmerged by automation.
5. **The exit is a `needs: run` criterion with an id of its own, SC-2859 — decided by default, reply to reverse.** The issue lists it as an exit row; the plan table reads one `SC-<N>` per row, so it takes the next id above the four the issue reserved. Its proof is `run <date> <command>`, tool-written (ADR-046), and a stretch with no release must read UNMEASURED.
6. **The spec lines are in this pull request, with `status: accepted` — decided by default, reply to reverse.** The issue asked for `proposed` and criterion lines nowhere. `closing-references` refuses a pull request that changes a `proposed` ADR carrying a plan, and refuses a plan row whose id no spec states (ADR-048's Status did the same). The pull request still does not merge without Jason, so setting the status is not accepting it.
7. **SC-2855..SC-2859, CRC-B19 and CRC-C5 stand as written in "## Criteria" — Jason, 2026-12-08 (PR #4042 comment 7517397923).** He accepted the seven criterion texts without edit and dropped none.
8. **SC-2858 stays — Jason, 2026-12-08 (PR #4042 comment 7517397923).** Decision 1 needs no secret for `rungate upgrade`, but `rungate-upgrade.yml` (the Renovate path, row 3) still pushes with `RUNGATE_UPGRADE_TOKEN`, so SC-2858 lists it as a person step. If Renovate stops carrying the pin (SC-2857 dropped), that workflow and SC-2858 may go too.
9. **Claim 5's check is the sentence below — Jason, 2026-12-08 (PR #4042 comment 7517397923).** `SUCCESS.md` names a full ship.js run with `projectRoot !== harnessRoot` at a non-LIGHT tier, but rungate's `ship.mode` is `direct` (`.claude/rules/ship-workflow.md`), so no consumer run can show it and the old check cannot be met. The new check: *"Check: the two most recent rungate releases reached every consumer's pin through `rungate upgrade` with no hand-filed bump, and each consumer's own required checks passed on the resulting pull request."* `SUCCESS.md` is DA-owned, so this pull request does not touch it: the DA writes the sentence into `SUCCESS.md` in its own state-only pull request after this one merges.
10. **SC-2859 reads the next two releases after 2026-12-21T10:25Z, which amends Decision 7 for SC-2859 — Jason, 2026-12-17: "Amend + defect card (Recommended)" (#4080 issuecomment-7814426135); the date is the helm's default, reply to reverse.** As first written, SC-2859 failed: 0.8.63 and 0.8.64 reached neither consumer, because the upgrade workflow ran only on pull-request events, never on a release (#4080 issuecomment-7790051118). His answer amends it to "the next two releases after `<date>`" and files one defect card for the missing release trigger, fleetglass #1735 (closed 2026-12-19). The helm set `<date>` to 2026-12-21, so that the releases counted are 0.8.73 and the one after it (#4080 issuecomment-7921274908). It is written here as 10:25Z, when #5086 (supersede a stuck bump), the last upgrade-path fix, merged. 0.8.72 was published at 07:12Z that day, before #5086, and its asaCommandCenter bump needed a worker-built pull request (aCC #3224), so a bare date would count a release cut before the path was whole. 0.8.73 was published at 20:48Z. The reading is `bun scripts/upgrade-reach-reading.ts --since 2026-12-21T10:25:00Z --consumer hornjason/fleetglass@next --consumer hornjason/asaCommandCenter --limit 1000`, and `--record` writes the run proof (ADR-046). SC-2859 is met when its verdict reads MET; SHORT or UNMEASURED is not met.

## Not decided here

Left open here; neither is a question for Jason.

- **Not measured, and left to the row that needs it:** whether the registry's `next` dist-tag exists for rungate today and how releases are numbered between it and `latest` (SC-2856 reads it); whether rungate-bot may push to fleetglass and asaCommandCenter from a lane (the eight pull requests above were opened by it, so it can open one; branch-protection reach is unread); the CRC-B19 failure itself is described in #4022, not re-measured here.
- SUCCESS.md's claims table is not updated here. That is the DA's job.

## Criteria

- SC-2855: `rungate upgrade <version>`, run in a consumer, sets the rungate pin in `package.json` and `bun.lock`, runs that version's `scaffold . --fix`, opens one pull request labelled `rungate-upgrade` that carries both changes, and files no issue; a version the registry does not serve is refused, and a run that cannot push prints UNMEASURED and names the missing credential (ADR-050) (behavioral)
- SC-2856: `rungate upgrade --check` prints the consumer's pin beside its channel's dist-tag; the channel is `latest`, or `next` when the consumer's committed config opts in; the line reads CURRENT, or BEHIND with the number of releases between, and an unreadable registry reads UNMEASURED (ADR-050) (behavioral)
- SC-2857: The generated Renovate rule for the rungate pin follows the consumer's channel, with no weekly schedule and no `minimumReleaseAge` for rungate, because a candidate's soak is its age gate; every other package keeps ADR-031's weekly policy (ADR-050; amends ADR-031 Decision 2) (behavioral)
- SC-2858: `scaffold --setup` lists `RUNGATE_UPGRADE_TOKEN` as a person step, read by name from the repository's secret list, and a consumer whose `rungate-upgrade.yml` would push nothing reads OWED, never `SETUP: nothing owed` (ADR-050) (behavioral)
- SC-2859: The next two rungate releases after 2026-12-21T10:25Z reach fleetglass's and asaCommandCenter's pins through `rungate upgrade` (SC-2855), with 0 bump issues filed by hand in that stretch; a stretch with no release reads UNMEASURED, never a pass (ADR-050; ADR-046) (behavioral)
- CRC-B19: After a reply with no new push, `ai-review-answered` reads the head's latest measured round from the ledger and counts the reply; it reports "no measured round" only when the ledger holds no round for that head, and a thread of info severity never turns the check to error (2026-12-07, ADR-050; #4022 carries the other half) (behavioral)
- CRC-C5: A pull request cannot merge while a CI job that its own diff adds or changes is red on its head; "changes" includes a workflow file and the generator that writes it, the required `test` names the job and its run, and a job it cannot read holds the merge as UNMEASURED (2026-12-07, ADR-050) (behavioral)

## Decomposition

Seven rows, ordered by dependency. SC-2856 waits on SC-2855 because both change `lib/rungate-upgrade.ts` and the claim registry runs them one after the other; SC-2857 waits on SC-2856 because the Renovate rule reads the channel that row defines; SC-2859 waits on the three that make a release reach a pin. No row names more than 5 files. Functions each row changes: SC-2855 and SC-2856 a new `lib/rungate-upgrade.ts` and its command entry in `lib/cli-commands.ts`; SC-2857 the rungate-pin rule in `lib/scaffold/renovate-config.ts`; SC-2858 the rows of `lib/scaffold/setup-steps.ts`; CRC-B19 `main` in `scripts/ai-review-answered.ts` and `findingsUnanswered` in `lib/scaffold/ai-review-findings.ts`; CRC-C5 a new `lib/changed-job-reading.ts` and the generator in `lib/scaffold/managed-workflow.ts`, so `ci.yml` is regenerated and never hand-edited.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| SC-2855 | rungate upgrade opens one labelled pull request carrying the pin and the re-scaffold | lib/rungate-upgrade.ts, lib/cli-commands.ts, bin/rungate.ts, test/rungate-upgrade.test.ts, specs/SPEC-TO-BOARD-PIPELINE-SPEC.md | — | — |
| SC-2856 | rungate upgrade --check prints the pin beside its channel and reads CURRENT or BEHIND | lib/rungate-upgrade.ts, lib/cli-commands.ts, test/rungate-upgrade-check.test.ts, specs/SPEC-TO-BOARD-PIPELINE-SPEC.md | — | SC-2855 |
| SC-2857 | The generated Renovate rule for the rungate pin follows the channel with no weekly window | lib/scaffold/renovate-config.ts, .github/renovate.json, test/scaffold-renovate-config.test.ts, docs/adr/ADR-031-dependencies-are-found-bumped-and-read-for-features.md, specs/SPEC-TO-BOARD-PIPELINE-SPEC.md | — | SC-2856 |
| SC-2858 | Setup lists RUNGATE_UPGRADE_TOKEN as a person step and reads OWED while it is missing | lib/scaffold/setup-steps.ts, lib/scaffold/rungate-upgrade-workflow.ts, test/setup-steps.test.ts, specs/SPEC-TO-BOARD-PIPELINE-SPEC.md | — | — |
| CRC-B19 | ai-review-answered counts a reply against the head's latest measured round | scripts/ai-review-answered.ts, lib/scaffold/ai-review-findings.ts, test/ai-review-answered.test.ts, specs/CODE-REVIEW-CONVERGENCE-SPEC.md | — | — |
| CRC-C5 | A pull request cannot merge while a CI job its own diff changed is red on its head | lib/changed-job-reading.ts, lib/scaffold/managed-workflow.ts, .github/workflows/ci.yml, test/changed-job-reading.test.ts, specs/CODE-REVIEW-CONVERGENCE-SPEC.md | — | — |
| SC-2859 | The next two releases reach both consumers pins through rungate upgrade with no hand-filed bump | specs/SPEC-TO-BOARD-PIPELINE-SPEC.md | — | SC-2855, SC-2856, SC-2857 |

## Exit conditions

Each is observed, beside the state that must not read as a pass.

| Observed | Must NOT read as a pass |
|---|---|
| The next two rungate releases after 2026-12-21T10:25Z reach fleetglass's and asaCommandCenter's pins through `rungate upgrade`, each as a pull request labelled `rungate-upgrade`, with 0 bump issues filed by hand (SC-2859, `needs: run`) | A stretch with no release: it reads UNMEASURED, not zero bumps |
| `rungate upgrade --check` run in each consumer prints CURRENT for its channel after the bump merges | A registry that could not be read printing CURRENT: it must print UNMEASURED |
| A planted red job in a pull request's own workflow diff holds the merge, naming the job and its run | A pull request whose changed job is green going red, or a job the check cannot read passing |
