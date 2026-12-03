---
doc-type: adr
status: accepted
created: 2026-12-03
updated: 2026-12-03
---

# ADR-044 — A draw banked `counted: false` leaves the clean-PR tally only when it is QUIET and says why

## Status

**Written 2026-12-03 by worker rg-w192 on #3518, with `status: accepted` so the merge places it (ADR-030). Jason's merge is the acceptance.** It is the half of #3492 that PR #3514 took out at its fourth ai-review round (AGENTS.md rule 5; the Decisions agent's option 3 on #3492). ADR-037 left the question open: "Whether an uncounted draw is in the score — default: it stays".

## Context

- A banked draw carries `counted`, a boolean the control floor reads (#2586): a retry attempt, or an attempt the carry step handed an earlier attempt's findings (#1381), is banked `counted: false` with `armInterpretationWhy` saying so. Measured on `baselines/review-control-readings.json` at origin/main: four draws are `counted: false`, all in `fifthReadings` (two each in `symptom-guard/planted` and `symptom-guard/clean`), all QUIET or DETECTED, each with `armInterpretationWhy` set.
- `tallyCase` in `evals/ai-review-control/clean-pr-score.ts` read none of this: every draw counted, so `symptom-guard/clean` in the 2026-10-24 entry's excluded `fifthReadings` read 5 draws, two of them retries.
- PR #3514 left every uncounted draw out of every sum, and ai-review found a new hole each round: (1) a FIRED uncounted draw left a cited FIRED rate by the flag alone; (2) a subject whose every draw was uncounted passed as HELD; (3) a FIRED uncounted draw in an excluded case passed the "FIRED is cited, never excluded" guard. All three have one cause: the flag was allowed to take out a draw whose outcome the score exists to see.

## Decision

`counted` is read as `true`, `false` or absent (absent is counted, as every block before the field is). A draw banked `counted: false` leaves the tally only if it is QUIET, sits in a case with no FIRED draw, and carries a non-empty `armInterpretationWhy`. A FIRED or UNMEASURED draw banked uncounted stays in the tally: a flag cannot clear a firing, and cannot hide an unread draw from the unread rule. A cited case with draws and no counted draw is UNMEASURED.

## Decisions

1. **An uncounted QUIET draw is out of every sum, and counted apart as `uncounted` — decided by default (worker rg-w192), reply to reverse.** A retry that read QUIET is not an independent draw (#1381). Removing it raises that case's FIRED rate, which is the strict direction for the latest score but the loose one for an earlier entry, whose rate is the floor a later one is held to (found in the pre-PR review). So a flag takes QUIET draws only out of a case that never fired; in a case holding a FIRED draw every draw stays and `uncounted` reads 0. The flag is read per case: a score that cites two cases of one subject with a flag among them is refused, because the subject's summed rate is both that score's rate and the next one's floor, and no one sum is right for both (review rounds 1-2 of #3522). `CaseTally` gains `uncounted`; `draws`, `quiet` and the rest read the draws that stayed.
2. **An uncounted FIRED or UNMEASURED draw stays in the tally — decided by default.** This closes holes 1 and 3 at once with no extra rule: a FIRED draw is in `fired` wherever it was banked, so the existing refusal of an excluded case holding a FIRED draw needs no uncounted branch, and a cited rate cannot fall by a flag. It differs from the option the Decisions agent set aside on #3492 (refuse an uncounted FIRED draw outright) in that no banked file has to be re-read: a retry that fired is scored, not refused.
3. **`counted: false` without a stated reason is refused — decided by default.** The reason is the existing `armInterpretationWhy` (already in the readings schema and on all four banked draws), a non-empty string; no new key, so no banked block changes. Any `counted` that is not a boolean is refused by name.
4. **A cited case whose every draw is uncounted makes the history UNMEASURED — decided by default (hole 2).** It joins the unread rule's list, which is read over every score in the history, so the first entry reads UNMEASURED and not FIRST, and a later one not HELD. An excluded case with no counted draw is harmless and is not listed.

## Not decided here

- A cited or excluded case whose `draws` list is empty (#3526): decided and merged on main apart from this ADR (a case with no draw measures nothing and is listed). This ADR adds one exception to it: an excluded case whose every draw is banked uncounted is harmless and is not listed (Decision 4).
- Whether the control floor (#2586) should read the same rule: it already leaves uncounted draws out of its own sum, and this ADR does not touch it.
- #3394's tenth readings, which hold two uncounted draws in `described-defect/clean`: they read under this rule when they land, and a FIRED one among them counts.

## Criteria

- CRC-A4: The reviewer flags code breaking a `CLAUDE.md` convention, AND changes that make a line in it out of date.

## Decomposition

One row, already filed as #3518 and closed by the pull request that lands this ADR; its Outcome is that issue's title word for word, so `plan-issues --decompose` matches it to an existing issue and files nothing. This PR does not complete CRC-A4: it makes the clean-PR score's tally trustworthy for the clean arm.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-A4 | Clean-PR scorer: decide what a draw banked counted: false does to the tally | evals/ai-review-control/clean-pr-score.ts, test/clean-pr-score.test.ts, evals/ai-review-control/baselines/clean-pr-scores.json, docs/adr/ADR-044-clean-pr-score-uncounted-draws.md | — | — |
