---
doc-type: adr
status: accepted
created: 2026-12-02
updated: 2026-12-02
---

# ADR-040 — CRC-F5's breaker is built, and tightening an approval waits on an approval path

## Status

**Written 2026-12-02 by worker rg-w130 on #3426, with `status: accepted` so the merge places it (ADR-030). Jason's merge is the acceptance.**
Nothing here is irreversible: placing CRC-F5 back in Phase 6 is one line in the
spec. The criterion's text is not touched.

## Context

| Fact | Reading | How it was read |
|---|---|---|
| The decision exists | `readBreaker` reads a `guardrail-rates` reading and returns OPEN with a floor of one person when one measured rate rose, two when both did; `tightenApproval` never lowers a count; a rate that is UNMEASURED adds nothing, though a measured rise on the other rate still opens it | `lib/review-circuit-breaker.ts`, `test/review-circuit-breaker.test.ts` (PR #3418, #3142) |
| Nothing consumes the people a change needs | `humansRequired` is read in `lib/risk-tier.ts` and `lib/review-circuit-breaker.ts` only; no workflow, gate, hook or script reads it | `grep -rn humansRequired lib scripts bin gates hooks workflows .github`, 2026-12-02 |
| `classifyChange` has no live caller | its callers are `lib/` and `test/` | the same grep, and #3142's note in the spec |
| No approval can exist here | one account plus `enforce_admins: true`, and no required review other than the one `.github/CODEOWNERS` adds for `docs/adr/`, which waits on Jason alone (#3369), so no check counts a second person's approval; Jason is the one approver and he cannot be a second. CRC-E5, E6, E7, E8 and M9 are already placed *Blocked — needs a second person* for that reason, and E8 is withdrawn | `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` placement lines and the Blocked meanings row; `.github/CODEOWNERS`; `.claude/rules/incident-cases.md` (CRC-H2; its sentence that CRC-H2 "stays open while there is no `CODEOWNERS`" predates #3369 and is stale, and this ADR does not edit that rule) |
| The rates cannot supply a margin | reverts 0/787 against 0/958, incidents UNMEASURED, 2026-11-30 | `rungate guardrail-rates`, as `lib/review-circuit-breaker.ts` records |

So the half of CRC-F5 that can be built was built and merged. The other half,
tightening an approval a live path enforces, has nothing to tighten:
requiring one more person on a repository that cannot have a second one is the
deadlock CRC-E8 was withdrawn to avoid. Wiring the breaker into a gate is also
a gate change, which needs an ADR; there is no gate to name.

## Decision

CRC-F5 moves from Phase 6 to **Blocked — needs a second person**, beside
CRC-E5 to E8, CRC-M6 and CRC-M9. Its text stays as written and it stays
unticked and `needs: measurement`. `lib/review-circuit-breaker.ts` stays as
built.

## Decisions

1. **CRC-F5 is placed *Blocked — needs a second person* — proposed by the DA.** The count the breaker raises is enforced by nothing, and nothing can enforce it until a second person can approve. That is the same constraint as E5 to E8, so the same placement.
2. **The criterion's text is unchanged — by default.** Criterion text is Jason's in any case. "Tighten approval" stays the target, and the box stays open because the tightening is not applied anywhere.
3. **The threshold stays "any measured rise" — by default.** No reading supplies a margin yet. Changing it is an edit to `lib/review-circuit-breaker.ts`, not a new mechanism. *(Superseded 2026-12-21: ADR-049 Amendment A1 sets a margin of one event.)*
4. **The spec holds the reason; this ADR cites it — by default.** Placed outside every phase, `declared-work` and `criterion-coverage` stop asking for an issue. The reason is the Blocked meanings row's sentence about CRC-F5, and `test/code-review-convergence-spec.test.ts` refuses a placement whose meanings row does not name the criterion. The two Blocked-reasons tables do not list CRC-F5; the remainder bullet carries its history. This ADR does not restate the reason, so a later spec edit has one place to change.
5. **It unblocks without new design — by default.** When a second person can approve, `classifyChange` and `tightenApproval` get a caller in whichever check enforces required approvals; that wiring is its own ADR then, because it is a gate change.

## Not decided here

- **Which check enforces the count.** No approval check exists. It is decided when one does, with CRC-E6 to E8.
- **A margin for the rate rise.** Needs a reading with a measured, non-zero rate; today reverts are 0 in both windows and incidents UNMEASURED.
- **When a test ticks CRC-F5.** It stays `needs: measurement`; the pull request that lands this ADR does not complete CRC-F5.

## Criteria

- CRC-F5: Circuit breakers tighten approval when revert/incident rates move. *(the source names this as an admitted gap on their side; we adopt it as a target, not a copy)*

## Decomposition

One row, already filed as #3142 and closed by PR #3418; its Outcome is that issue's title word for word, so `plan-issues --decompose` matches it to an existing issue and files nothing. The pull request that lands this ADR closes #3426, the issue it was filed under (AGENTS.md rule 9, step 1 exemption). Once CRC-F5 is placed outside every phase, `declared-work` stops reading it as owed, so `criterion-successor` files no further successor.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-F5 | CRC-F5: Circuit breakers tighten approval when revert/incident rates move. *(the source names this as an… | lib/review-circuit-breaker.ts, test/review-circuit-breaker.test.ts | — | — |
