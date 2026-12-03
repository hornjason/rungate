---
doc-type: adr
status: accepted
created: 2026-12-03
updated: 2026-12-03
---

# ADR-043 — The clean-PR score reads a first-measured subject that FIRED on every draw as a REGRESSION, and leaves uncounted draws out

## Status

**Written 2026-12-03 with `status: accepted` set for Jason's merge, which is the acceptance** (alignment-process.md, step 2), the way ADR-037 was. Filed as #3492, split out of #3394 (#3358) at its third review round (AGENTS.md rule 5). It changes what a gate reads as red, so he merges it (AGENTS.md rule 9, step 2). Every decision below is the DA's by default and reversible by a reply on #3492. It settles the question ADR-037 left under *Not decided here* about uncounted draws.

## Context

| Fact | Reading | How it was read |
|---|---|---|
| A first-measured subject is left out of the comparison | `compareCleanPrScores` splits the latest score's subjects into `shared` (compared against the lowest earlier rate) and `firstTime`, and `firstTime` only produces the line `not compared: <ids> — measured for the first time.` Nothing in `firstTime` can move the verdict | `evals/ai-review-control/clean-pr-score.ts`, `compareCleanPrScores` |
| What that did to #3394 | `stale-doc-line/clean` is FIRED 3 of 3 in the tenth readings, a subject no earlier score measured. The score reads `HELD` and passes. ai-review blocked #3394 at `high` on that point three rounds running | #3492's body |
| ADR-037 already says what a floor of zero allows | "A floor of zero allows nothing. The first FIRED draw on a subject that has never fired is new behaviour," and the existing cases read it as REGRESSION | `docs/adr/ADR-037-clean-pr-score-n-aware.md`, decision 2 |
| `tallyCase` never reads a draw's `counted` | A draw banked `counted: false` (a retry attempt, or one that cites the convergence spec) is in `draws`, `quiet`, `fired` and so in the subject sum the floor is made from. ADR-037 left this open: "Whether an uncounted draw is in the score — default: it stays" | `evals/ai-review-control/clean-pr-score.ts`, `tallyCase`; ADR-037, *Not decided here* |
| Where it bites today | `symptom-guard/clean` in the 2026-10-24 entry's excluded `fifthReadings` is recorded as 5 draws; two of them are banked `counted: false`. `described-defect/clean` in the tenth readings has two uncounted draws | `evals/ai-review-control/baselines/review-control-readings.json`, `bun evals/ai-review-control/run.ts clean-pr-scores --write` |

## Decision

1. A subject measured for the first time in the latest compared score, which FIRED on every draw it was measured on, is a REGRESSION, including in the first compared entry (which has no earlier floor, and a floor of zero allows nothing). A first-measured subject that did not fire on every draw is still named and not compared.
2. A draw banked `counted: false` is in no tally: not in `draws`, not in `quiet`, `fired` or `unmeasured`, so not in any subject sum and not in any floor. It is still read by the scorer: a malformed draw is refused as before, and an unread one (UNMEASURED with no findings banked) is refused too, because skipping it would also skip the unread rule.

## Decisions

1. **"Every draw" and not "any draw" — the DA, by default.** The issue states the case as FIRED on every draw, and that is the one a reader cannot misread as noise: the reviewer blocked a clean diff each time it looked. A first-measured subject that fired on some draws only has no floor to rise above and nothing says what rate is too high for a subject nobody has measured, which is a second decision, so it stays "not compared" and the line says so.
2. **The verdict is REGRESSION and not a new one — the DA, by default.** ADR-037 decision 2 already treats a floor of zero as allowing nothing, and a first-measured subject has no floor. A new verdict would touch every reader of `CleanPrVerdict`. The detail line says `measured for the first time and fired on every draw`, so it cannot be read as a rise against an earlier rate.
3. **A cited subject whose every draw is uncounted reads UNMEASURED and fails — the DA, by default.** It measured nothing, and "a comparison that could not be taken is not one that held". The detail names it (`measured nowhere in this score`). This applies in the first compared entry too.
4. **`counted: false` removes the draw from every sum, FIRED ones included — the DA, by default.** ADR-037 kept uncounted draws because dropping them changes N and a recorded rate, "a second gate change." This is that second change, and it is the one the control's own rule asks for: the floor reads "a majority of each arm's counted draws" (#2586), and an uncounted draw is by definition not one. A FIRED uncounted draw stays in `review-control-readings.json` with its findings, where a reader can see it. It does not move the floor, so it cannot make a REGRESSION and cannot hide one that counted draws show.
5. **`counted` is a boolean or absent — the DA, by default.** Absent is counted, as every draw banked before this change reads. Any other value is refused: the string `"false"` would otherwise be counted without anyone meaning it.
6. **Recorded numbers move — the DA, by default.** `symptom-guard/clean` in `fifthReadings` goes from 5 draws to 3, all QUIET, in the 2026-10-24 entry's excluded cases. That entry is labelled `leaked`, is never compared, and the score's verdict on `main` reads as before. The file and its `what` sentence are regenerated with `bun evals/ai-review-control/run.ts clean-pr-scores --write`. The tenth readings (#3394) bank the draws that make rule 1 read red; they rebase onto this change.

## Not decided here

- **An uncounted FIRED draw in an excluded case.** The guard "a reading that fired is cited, never excluded" reads the tally, and the tally no longer holds an uncounted draw, so an excluded case whose only FIRED draw is uncounted passes it. The draw is still in the readings file with its findings. Default: leave it. Revisit when a score excludes a case that banks one.
- **A first-measured subject that fired on some draws.** See decision 1. Default: not compared, named.

## Criteria

Quoted exactly from its line in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, where it is unticked. This ADR adds no criterion and does not complete CRC-A4: it makes the clean-PR score able to fail on the second half's clean arm, which is what ticking it needs.

- CRC-A4: The reviewer flags code breaking a `CLAUDE.md` convention, AND changes that make a line in it out of date.

## Decomposition

One row, filed as #3492; its Outcome is that issue's title word for word, so `plan-issues --decompose` reads it as filed.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-A4 | Clean-PR scorer: a first-measured subject FIRED on every draw is a REGRESSION; uncounted draws are in no tally (ADR-043 and #3492) | docs/adr/ADR-043-clean-pr-score-first-measured-and-uncounted.md, evals/ai-review-control/clean-pr-score.ts, test/clean-pr-score.test.ts, evals/ai-review-control/baselines/clean-pr-scores.json | — | — |
