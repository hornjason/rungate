---
doc-type: adr
status: accepted
created: 2026-12-14
updated: 2026-12-14
---

# ADR-053 — `closing-references` refuses a pull request body that has no pre-PR review section

## Status

**Written 2026-12-14 by worker nuc-w301 on #3525, with `status: accepted` so the merge places it (ADR-030). Jason's merge is the acceptance.** Why an ADR: the helm's 2026-12-14 comment on #3525 asked to make the pre-PR review required where it is only an instruction, and turning ADR-033's warning into a refusal is "a gate change of its own" (ADR-033 decision 2, "Not decided here"; AGENTS.md rule 9, step 2). `/dry-run` until Jason agrees.

## Context

ADR-033 put a check in `closing-references` that annotates a pull request body with no `Pre-PR review` section (CRC-A2) and refuses nothing. ADR-046 made CRC-A2's proof a streak of 20 owing pull requests in a row that showed the section. A streak is broken by one miss, and nothing makes the section appear, so the streak cannot form.

| Fact | Reading | How it was read |
|---|---|---|
| The streak is 1 | Of 199 owing pull requests merged 2026-12-10T00:02Z to 2026-12-14T21:56Z, 150 showed the section and 49 did not; 5 were exempt and #4407 was unmeasured (197 changed files, the list held 100). The newest miss, #4632 (merged 2026-12-14T21:44Z), was followed by one shown pull request, #4630, which is the streak of 1 | `bun scripts/pre-pr-evidence-reading.ts --criterion CRC-A2 --since 2026-12-10T00:00:00Z --limit 300`, read 2026-12-14 |
| The misses are not clustered | They run from #4190 (2026-12-10T17:54Z) to #4632, among shown ones, so a day of compliance does not last. All 49 were opened by `rungate-bot`, which is every worker's account, so the author does not tell them apart. 4 of the 49 are release pull requests (branches `rg/rel…`) | the same reading, then `gh api repos/hornjason/rungate/pulls/<n>` for the 49 numbers, read 2026-12-14 |
| Most misses name a review somewhere else in the body | 46 of the 49 bodies contain the word "review" (for example an `ai-review` line under Follow-ups), 3 do not. This was a word match, not a reading of each body, so it says the section is missing, not that no review ran | the same `gh api` read, matching `(?i)review` in `.body` |
| The check already annotates in CI | `.github/workflows/closing-references.yml` pins `rungate@0.8.66` today, a release that carries the check. Which pin each of the 49 ran under was not read, so some may have merged under an older pin, and none of the annotations was counted | `grep -n rungate@ .github/workflows/closing-references.yml` |
| Nothing else makes the review run | The generated pre-push hook runs conformity tests, not a review, and the work loop's step 5 and `.claude/rules/ship-workflow.md` step 5 are instructions | `.claude/commands/work-loop.md` step 5 and `.claude/rules/ship-workflow.md` step 5 (instructions); the pre-push claim is `lib/pre-pr-evidence.ts`'s sibling reading in the spec's CRC-A2 entry (`grep -n "pre-push hook" specs/CODE-REVIEW-CONVERGENCE-SPEC.md`), not re-taken here |

ADR-033 asked for "a compliance reading from the counted annotations" before a refusal. This ADR reads the merged bodies with the same judge instead (`readPrePrEvidence` runs `prePrEvidenceViolations`, so the two agree by construction). Nobody has counted the check-run annotations; whether that is enough is Jason's to say.

## Decision

`closing-references` refuses a pull request that owes the pre-PR review artefact and whose body has no section headed `Pre-PR review` (or `Fresh-context review`) that says what the review found or that it found nothing. The refusal is for CRC-A2's rule alone. CRC-A1's rule stays an annotation.

## Decisions

1. **Refuse the missing section, and only that — Jason, on merge.** The section costs the author one heading and a line, and the reading shows 25% of owing pull requests skipping it, most likely while warned (the pin each ran under was not read). The streak in ADR-046 needs 20 in a row, and a warning has not produced 20. A section is text the author wrote, so a refusal makes an agent write it; it cannot make a fresh reviewer read the diff. That limit is already on the spec line's caveats and does not change.
2. **The rule is the existing one, with no new exemptions.** `prePrEvidenceViolations` keeps deciding who owes the artefact (`owesNoClosingReference` and the `docs/adr/` exemption, granted only when GitHub's file count matches the list). Refusing changes what a violation does, not who has one. A body whose changed-file list is cut at 100 and cannot be exempted stays unmeasured and is annotated, never refused: a refusal on a reading nobody took is the shape ADR-033's decision 2 warns against.
3. **CRC-A1's rule stays a warning.** ADR-033 and ADR-046 both leave open that the test command is read from the pull request's own checkout, so a pull request can edit `dev.testCmd` to change what it must show. That has to be fixed before the CRC-A1 rule refuses, and this ADR does not touch it.
4. **One exported constant says whether the section rule refuses.** The implementation routes it through a single site, so a test can run the case with it off and see the body pass (`.claude/rules/checks-must-be-able-to-fail.md`). The annotation text keeps `PRE_PR_EVIDENCE_PREFIX`, so past counts still match.
5. **The streak counts from the first pull request merged after the refusal reaches CI.** The workflow pins a published `rungate`, so the refusal reaches CI with the release that carries it and the bump of that pin. No new constant is needed: the recorder's window start is read from git by `readRunProofWindowStart` as the commit that set the current pin (#4144), one start for every criterion, so the pin bump moves it. Pull requests merged before it neither count nor break the streak. The pin bump is release work and no row of this ADR (ADR-033, ADR-046).
6. **A release pull request is read like any other.** The reading finds 4 `rg/rel…` pull requests among the 49, so the judge already counts them as owing. Whether a release pull request should carry the section or be exempted is Jason's: exempting it is a one-line change in the exemption list, and refusing it with the rest costs a heading in a body the release worker already writes.

## Not decided here

- **Whether a refusal counts as the run proof ADR-046 wants.** A streak read after a refusal measures that bodies carry the section once they must, which is weaker than agents choosing to. ADR-046 decision 2 says N measures the behaviour once the check is live. A refusal changes what that behaviour is evidence of. Whether N should stay 20 over refused pull requests is open; this ADR leaves N where it is.
- **Whether the review ran.** Nothing here reads that a subagent was started or that the diff was what it read. A later criterion could read the review's own record (a transcript or a comment the reviewer wrote), and that is a different artefact.
- **CRC-A1's refusal** (decision 3), and the `dev.testCmd` hole it waits on.
- **Why 49 bodies skipped the section.** The reading says it was missing, and the word match says most mention a review elsewhere. Whether the instruction is unclear, the heading name is not the one workers use, or a template omits it is not read here. If it is the template, the fix is the template, and the refusal still stands.

## Criteria

Quoted from its spec line exactly, in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` under "Layer 1 — before the PR", `needs: run`, `placement: Phase 4`. This ADR adds none and ticks nothing.

- CRC-A2: A fresh-context subagent reviews the diff before the PR opens. caveats: observed over ONE saved window (32 owing merged pull requests, 2026-12-03T02:00:00Z to 10:00:00Z, a single author); every section is text that author wrote, so the reading cannot show the reviewer was a fresh agent; one section (#3481) is not a pre-PR review and is excluded by number; the page is a checked-in file, so a hand-written one would pass the same reads

## Decomposition

Two rows, both serving CRC-A2, so the criterion keeps an open issue after the pull request that lands this ADR closes #3525, the issue it was filed under (AGENTS.md rule 9, step 1 exemption; that pull request says `does not complete CRC-A2`). The first row is the refusal. The second is recording CRC-A2's run proof with the recorder that already exists (`--record --criterion CRC-A2`), which ADR-046 had adopted #3525 for: it waits on the first, and on the release that moves the pin, which is no row here. Its files are the ones the recorder writes and tests, and it may turn out to need no code. It is also where Jason's answer to the first "Not decided here" item is applied: after a refusal a streak of 20 is close to automatic, so the row says what a streak over refused pull requests proves before it records anything.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-A2 | closing-references refuses a body with no pre-PR review section | lib/pre-pr-evidence.ts, scripts/audit-closing-references.ts, test/pre-pr-evidence.test.ts, test/audit-closing-references.test.ts, .claude/commands/work-loop.md | — | — |
| CRC-A2 | The run-proof recorder records CRC-A2 after the refusal has reached CI | specs/CODE-REVIEW-CONVERGENCE-SPEC.md, lib/pre-pr-evidence-reading.ts, test/pre-pr-evidence-reading.test.ts | — | closing-references refuses a body with no pre-PR review section |
