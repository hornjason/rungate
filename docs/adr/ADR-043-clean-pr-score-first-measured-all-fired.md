---
doc-type: adr
status: accepted
created: 2026-12-03
updated: 2026-12-03
---

# ADR-043 — The clean-PR score reads a first-measured subject that FIRED on every draw as a REGRESSION,

## Status

**Written 2026-12-03 with `status: accepted` set for Jason's merge, which is the acceptance** (alignment-process.md, step 2), the way ADR-037 was. Filed as #3492, split out of #3394 (#3358) at its third review round (AGENTS.md rule 5). It changes what a gate reads as red, so he merges it (AGENTS.md rule 9, step 2). Every decision below is the DA's by default and reversible by a reply on #3492.

## Context

| Fact | Reading | How it was read |
|---|---|---|
| A first-measured subject is left out of the comparison | `compareCleanPrScores` splits the latest score's subjects into `shared` (compared against the lowest earlier rate) and `firstTime`, and `firstTime` only produces the line `not compared: <ids> — measured for the first time.` Nothing in `firstTime` can move the verdict | `evals/ai-review-control/clean-pr-score.ts`, `compareCleanPrScores` |
| What that did to #3394 | `stale-doc-line/clean` is FIRED 3 of 3 in the tenth readings, a subject no earlier score measured. The score reads `HELD` and passes. ai-review blocked #3394 at `high` on that point three rounds running | #3492's body |
| ADR-037 already says what a floor of zero allows | "A floor of zero allows nothing. The first FIRED draw on a subject that has never fired is new behaviour," and the existing cases read it as REGRESSION | `docs/adr/ADR-037-clean-pr-score-n-aware.md`, decision 2 |

## Decision

1. A subject measured for the first time in the latest compared score, which FIRED on every draw it was measured on, is a REGRESSION, including in the first compared entry (which has no earlier floor, and a floor of zero allows nothing). A first-measured subject that did not fire on every draw is still named and not compared. A subject whose every earlier reading FIRED on every draw (a floor of 100%) and which fires on every draw again is also a REGRESSION, not HELD: the first score that flags it must not become the floor that lets it through (decided by the Decisions agent under Jason's 14:10Z defect rule, 2026-12-03). The rule applies when the score is otherwise compared: the UNMEASURED returns (no draws, shared subjects all empty, first entry unread, missing subject) fail the gate on their own reading and do not name this rule.

## Decisions

1. **"Every draw" and not "any draw" — the DA, by default.** The issue states the case as FIRED on every draw, and that is the one a reader cannot misread as noise: the reviewer blocked a clean diff each time it looked. A first-measured subject that fired on some draws only has no floor to rise above and nothing says what rate is too high for a subject nobody has measured, which is a second decision, so it stays "not compared" and the line says so.
2. **The verdict is REGRESSION and not a new one — the DA, by default.** ADR-037 decision 2 already treats a floor of zero as allowing nothing, and a first-measured subject has no floor. A new verdict would touch every reader of `CleanPrVerdict`. The detail line says `measured for the first time and fired on every draw`, so it cannot be read as a rise against an earlier rate.
3. **A cited subject with no measured draw reads UNMEASURED and fails — the DA, by default (ai-review round 6).** It was never read, and "a comparison that could not be taken is not one that held". Before this it was filtered out of the verdict without a line, so a first-measured subject could hide there. It applies in the compared path (after the "measured before and not here" check) and in the first entry.

## Not decided here

- **Uncounted draws (`counted: false`).** Out of this ADR at the third review round (decision on #3492, 2026-12-03, AGENTS.md rule 5): what an uncounted draw does to a tally, and whether it needs a stated reason, is its own change and carries its own ADR: ADR-044 decides it.
- **One classifier for every return.** The measured filters and returns on the compare and first-entry paths are separate copies, so an UNMEASURED return does not append the first-measured all-FIRED lines; consolidating them into one helper (and the verdict word for an absent earlier subject) is the follow-up listed in the PR's Follow-ups.
- **A first-measured subject that fired on some draws.** See decision 1. Default: not compared, named.

## Criteria

Quoted exactly from its line in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, where it is unticked. This ADR adds no criterion and does not complete CRC-A4: it makes the clean-PR score able to fail on the second half's clean arm, which is what ticking it needs.

- CRC-A4: The reviewer flags code breaking a `CLAUDE.md` convention, AND changes that make a line in it out of date.

## Decomposition

One row, filed as #3492; its Outcome is that issue's title word for word, so `plan-issues --decompose` reads it as filed.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-A4 | Clean-PR scorer: a first-measured subject FIRED on every draw is a REGRESSION (ADR-043) | docs/adr/ADR-043-clean-pr-score-first-measured-all-fired.md, evals/ai-review-control/clean-pr-score.ts, test/clean-pr-score.test.ts, evals/ai-review-control/baselines/clean-pr-scores.json | — | — |
