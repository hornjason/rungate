---
doc-type: adr
status: accepted
created: 2026-12-07
updated: 2026-12-07
---

# ADR-049 — CRC-F5: the breaker is read where a merge is pinned, and its floor is one person

## Status

**Written 2026-12-07 by worker nuc-w97 on #4011, with `status: accepted` so the merge places the plan (ADR-030). Jason's merge is the acceptance.**
Open: whether the floor is a refusal or only a warning (Decision 3), and whether
a later ADR should move the check into branch protection (Not decided here).
Nothing here is irreversible: the wiring is one guard in one script, removed by
deleting the call.

## Context

| Fact | Reading | How it was read |
|---|---|---|
| The decision exists and is tested | `readBreaker` returns OPEN with a floor of one person when one measured rate rose, two when both did; `tightenApproval` never lowers a count | `lib/review-circuit-breaker.ts`; `test/review-circuit-breaker.test.ts` (#3142, #4005) |
| Nothing calls it | `readBreaker`, `tightenApproval` and `classifyChange` are referenced from `lib/` and `test/` only | `grep -rln "classifyChange\|readBreaker\|tightenApproval" .` on `eac9d6a3`, 2026-12-07 |
| The second-reviewer half is dropped | Jason, #3125 "You confirm, drop F5 half", recorded by #3986: no second person works this project, so nothing waits for one | `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, the CRC-F5 note |
| One human approver exists | `.github/CODEOWNERS` makes Jason the required reviewer for `docs/adr/` (#3369); the agents act as `rungate-bot`, a different account from his, so his approving review is a signal a bot cannot supply | `.github/CODEOWNERS` |
| Every merge is pinned by one script | the work loop and `parallel-sessions.md` both arm a merge with the head `bun scripts/verify-merge-ref.ts --pr <N>` prints, and run it again with `--after-merge` | `.claude/commands/work-loop.md` step 7; `scripts/verify-merge-ref.ts` |
| The live reading is UNMEASURED | revert rate HELD (0/945 against 0/1021); incident rate UNMEASURED (`NO_CONFIRMED_CASES`: one case row, none confirmed) | `bun scripts/guardrail-rates.ts` on `eac9d6a35`, 2026-12-07 |

So the breaker has no caller, and the one place every merge already passes
through before it is armed is `verify-merge-ref`. The reading it would act on
does not yet measure: the incident half stays UNMEASURED until a person
confirms a case row (CRC-M10), so the breaker reads UNMEASURED and tightens
nothing today. Wiring it now changes no merge; it makes the tightening real the
day a rate is measured and rises.

## Decision

`scripts/verify-merge-ref.ts`, before it prints a pin, reads the guardrail
(`readGuardrail`), the breaker (`readBreaker`) and the change's tier
(`classifyChange`), applies `tightenApproval`, and refuses to print the pin
when the tightened `humansRequired` is at least one and the pull request has
no approving review from a human account (not `rungate-bot`). The floor is
capped at **one person**, the one that exists. An UNMEASURED breaker adds
nothing, as `readBreaker` already says.

## Decisions

1. **The approval path is `verify-merge-ref`, not a new required check — proposed by the worker.** It is where every merge in this repository is already pinned, it runs for the author and the shepherd alike, and it needs no branch-protection change, which is Jason's. ADR-027 applies: a local script guards against accidents, and CI decides merges, so this is an approval *reminder with teeth*, not a security boundary.
2. **The floor is capped at one person — proposed by the worker, following Jason's drop of the second-reviewer half (#3125).** `tightenApproval` can return two when both rates rose; with one human approver a count of two is a deadlock, which is why CRC-E8 was withdrawn. The wiring reads `min(humansRequired, 1)` and the reason line says when the cap applied. `lib/review-circuit-breaker.ts` is not changed: the cap is the caller's, so the decision stays what its tests proved.
3. **A refusal, with a named override — proposed by the worker; Jason's to reverse.** The guard exits non-zero and says which rate rose and which reading it came from. `--accept-unreviewed --reason "<why>"` waives it and writes the reason into the output, the same shape as `verify-merge-content --accept`. A warning nobody has to act on is what the breaker exists to replace.
4. **The tick waits for a measured reading — by default.** CRC-F5 reads `needs: measurement`. It is ticked by `sync-sc-status --only CRC-F5` only once `bun scripts/guardrail-rates.ts` reads a verdict other than UNMEASURED on the commit the tick lands on, and the test that proves it is the describe "the breaker's decision across the whole reading", renamed to start `CRC-F5:`. Until then the wiring PR says `does not complete CRC-F5`.
5. **The threshold stays "any measured rise" — by default.** No reading supplies a margin; changing it is an edit to `lib/review-circuit-breaker.ts`.

## Not decided here

- **Moving the check into branch protection.** A required status check would hold for a merge made without `verify-merge-ref`. It needs a workflow and a protection change; it is a later ADR, if the script proves too easy to skip.
- **A margin for the rate rise.** Needs a reading with a measured, non-zero rate.
- **Which accounts count as human.** The first cut is "not `rungate-bot` and not a `[bot]` login"; a list in config is a follow-up if a second human is ever added.
- **Confirming the incident case row.** That is a person's act (CRC-M10) and what moves the reading off UNMEASURED.

## Criteria

- CRC-F5: Circuit breakers tighten approval when revert/incident rates move. *(the source names this as an admitted gap on their side; we adopt it as a target, not a copy)*

## Decomposition

Two rows. The first wires the guard; the second is the measured tick, which waits on the first and on a live reading, and carries the tick's three edits: `sync-sc-status --only CRC-F5`, the `CLAIMED_UNBINDABLE` bump in `test/sc-binding-split.test.ts`, and the spec note moved to its ticked form. The pull request that lands this ADR closes #4011, the issue it was filed under (AGENTS.md rule 9, step 1 exemption), and does not complete CRC-F5.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-F5 | CRC-F5: verify-merge-ref refuses a pin when the breaker is open and no person approved | scripts/verify-merge-ref.ts, lib/approval-floor.ts, test/verify-merge-ref.test.ts, test/approval-floor.test.ts | — | — |
| CRC-F5 | CRC-F5: tick the criterion once a live guardrail reading measures it | specs/CODE-REVIEW-CONVERGENCE-SPEC.md, test/review-circuit-breaker.test.ts, test/sc-binding-split.test.ts | — | CRC-F5: verify-merge-ref refuses a pin when the breaker is open and no person approved |
