---
doc-type: adr
status: accepted
created: 2026-12-01
updated: 2026-12-01
---

# ADR-037 — The clean-PR score does not read a one-draw move at N = 2 as a regression

## Status

**Written 2026-12-01 with `status: accepted` set for Jason's merge, which is the acceptance** (alignment-process.md, step 2). Filed as #3392 from #3358, which it blocks. It changes what a gate reads as red, so he merges it (AGENTS.md rule 9, step 2). Every decision below is the DA's by default and reversible by a reply on #3392; only the two choices under *Not decided here* are open, each with a default.

## Context

| Fact | Reading | How it was read |
|---|---|---|
| Before this change the scorer read any rise at any N as REGRESSION | `compareCleanPrScores` computed `l.fired * measured(p) > p.fired * measured(l)` (an expression this change replaces with the cross-multiplied `step`) against the lowest earlier rate for the subject, and any `true` makes the verdict REGRESSION | `evals/ai-review-control/clean-pr-score.ts`, `compareCleanPrScores` |
| What that did on 2026-12-01 | CRC-A4's ninth readings (#3358, #3387-#3390) re-measured `suite-lock-redirect/clean` as FIRED 2 of 2, against 1 of 2 in the 2026-11-30 score. The third score reads REGRESSION and "the latest recorded score has not risen" in `test/clean-pr-score.test.ts` goes red | #3392's body |
| What a draw is worth at N = 2 | 1 of 2 to 2 of 2 is one draw. The move is 0.5 in rate, and it is the smallest move N = 2 can show | arithmetic on the two readings |
| Where the first FIRED draw differs | 0 of 2 to 1 of 2 is also one draw, and it is not noise in the same sense: the floor had never fired, and the existing cases (`0 of 2 → 1 of 2 — ROSE`) hold it a regression | `test/clean-pr-score.test.ts`, "a later draw that blocks on a changed line is a REGRESSION" |

## Decision

A rise is a REGRESSION unless it is **one draw at the larger of the two Ns, above a floor that already fired**. A floor of zero allows nothing. The reading names a forgiven rise, so a held score does not hide it: `FIRED 1 of 2 → 2 of 2 — rose by one draw or less at N = 2, not read as a regression`.

## Decisions

1. **The tolerance is one draw at the larger N — the DA, by default.** For a floor `p.fired of p.n` and a later reading `l.fired of l.n`, the rise is forgiven when `l.fired * p.n - p.fired * l.n <= min(l.n, p.n)` and `p.fired > 0`. Those units are cross-multiplied so no rate is a float, and `min(l.n, p.n)` is one draw at `max(l.n, p.n)`, the finest step either reading can show. A later reading at a smaller N gets no extra room: 1 of 100 to 1 of 2 is a rise of 0.49 against one draw of 0.01, and reads REGRESSION (a fresh-context review of this PR found the first draft, one draw at the smaller N, forgave it). At N = 2: 1 of 2 to 2 of 2 holds (one draw at N = 2 is 0.5, and the rise is 0.5). At N = 10: 1 of 10 to 2 of 10 holds, 1 of 10 to 3 of 10 does not. The alternative was a minimum N before any rise reads as REGRESSION. It was not chosen because it leaves every rise unread until N is large, and N = 3 is this control's own floor (#2586).
2. **A floor of zero allows nothing — the DA, by default.** The first FIRED draw on a subject that has never fired is new behaviour, not a re-draw of old behaviour, and the existing cases already read it as REGRESSION.
3. **The allowance is measured against the lowest earlier rate, never the previous score — the DA, by default.** The comparison is unchanged: a rise is not cleared by appending another score at the same rate, and two one-draw steps in a row are two draws against the floor, so the second is a REGRESSION (1 of 4, then 2 of 4, then 3 of 4).
4. **No recorded score changes — the DA, by default.** The two scores on `main` read as before. The file's `what` sentence describes the reader's rule, so it is regenerated with the new wording and nothing else in the file moves. #3358 regenerates it with `bun evals/ai-review-control/run.ts clean-pr-scores --write` once this lands, and its third score then reads HELD.

## Not decided here

- **Whether an uncounted draw is in the score — default: it stays.** `clean-pr-score.ts` never reads a draw's `counted`, so the 2026-12-01 entry cites both `described-defect/clean` draws (#3389, #3390) as QUIET although each is banked `counted: false`, because each cites the convergence spec. The default is to leave it, for two reasons. This ADR is about how a rise is read, and dropping the uncounted draws changes N and every recorded rate, which is a second gate change. A FIRED uncounted draw is also still a real block on a clean diff. Whether a QUIET one should count is a question about the score's population and wants its own issue and ADR.
- **A statistical test in place of the one-draw rule.** At N = 2 to 3 no test separates anything the one-draw rule does not. Revisit it when a subject is read at N of ten or more.

## Criteria

Quoted exactly from its line in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, where it is unticked. This ADR adds no criterion and does not complete CRC-A4: it unblocks banking its ninth readings.

- CRC-A4: The reviewer flags code breaking a `CLAUDE.md` convention, AND changes that make a line in it out of date.

## Decomposition

One row, filed as #3392; its Outcome is that issue's title word for word, so `plan-issues --decompose` reads it as filed.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-A4 | The clean-PR score must not read a one-draw move at N = 2 as REGRESSION (blocks #3358) | docs/adr/ADR-037-clean-pr-score-n-aware.md, evals/ai-review-control/clean-pr-score.ts, evals/ai-review-control/README.md, test/clean-pr-score.test.ts | — | — |
