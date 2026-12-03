---
doc-type: adr
status: accepted
created: 2026-12-03
updated: 2026-12-03
---

# ADR-046 — A run proof is a streak of pull requests that showed the artefact, and a tool writes it

## Status

**Written 2026-12-03 by worker rg-w220 on #3524, with `status: accepted` so the merge places it (ADR-030). Jason's merge is the acceptance, and the number N in decision 2 is his to set before he merges.** The Decisions agent chose this route on #3524 (ADR-033 decision 5, AGENTS.md rule 9): draft the ADR that defines the run proof, because a gate change goes to an ADR. `/dry-run` until Jason agrees.

## Context

ADR-033 shipped the artefact check for CRC-A1 (the body shows the test command and its output) and CRC-A2 (a Pre-PR review section), and left two things open: what a run proof is, and which tool writes it. Both criteria are `needs: run`, and the only tool that ticks is `sync-sc-status`, which reads test claims. #3524 is `criterion-successor`'s issue for CRC-A1, and its generated "How we will know" asks for a test claim, which ADR-033 decision 5 forbids for this criterion.

| Fact | Reading | How it was read |
|---|---|---|
| The check's judge and the reading exist | `scripts/pre-pr-evidence-reading.ts` runs the same judge as `closing-references` over merged pull requests and prints shown, missing, exempt and the current streak. It decides nothing about a tick, by design: "a threshold chosen after looking at the numbers would be a tick chosen, not measured" | `sed -n 10,20p lib/pre-pr-evidence-reading.ts` |
| What the reading says today | CRC-A1: shown by 100 of 169 owing pull requests merged 2026-11-30 to 2026-12-03, streak 4. This is before CI annotates, so it measures agents following the instruction, not the check | `bun scripts/pre-pr-evidence-reading.ts --since 2026-11-30T14:03:33Z`, read 2026-12-03 |
| CI does not annotate yet | `.github/workflows/closing-references.yml` pins `rungate@0.8.51`, which predates the check. npm serves only 0.8.51; the pin moves with release 0.8.54 (#3368) | `grep -n rungate@ .github/workflows/closing-references.yml`; the Decisions agent's reading of npm on #3524, 2026-12-03 |
| `run` is a declared evidence kind with no writer | `EVIDENCE_KINDS` includes `run`; nothing under `specs/` carries a `proved-by:` of that kind, and nothing writes one | `grep -n EVIDENCE_KINDS lib/spec-evidence.ts`; `grep -rn "proved-by: run" specs/` finds none |
| The successor template ignores `needs:` | `criterion-successor` writes "A test names <id> in a declaring position" for every criterion, including a `needs: run` one | `sed -n 130,152p lib/criterion-successor.ts` |

## Decision

A `needs: run` criterion whose artefact the pre-PR check reads is ticked when the reading shows N consecutive owing pull requests, merged after the check reached CI, that all showed it. A command records that reading as `proved-by: run <date> <command>`, so the tick is a re-takeable observation and never a claim.

## Decisions

1. **The proof is a streak in merge order, over owing pull requests only — the DA, by default.** Pull requests that owe neither artefact (the exemptions `owesNoClosingReference` and the check already apply) neither count nor break it. One `missing` ends the streak at zero. A streak, not a rate: a rate lets a run of misses be averaged away, and the criterion says the agent *must* show the output.
2. **N is 10 — proposed; Jason sets the number.** The reasoning is stated before the window opens, not read off it: at the rate agents showed the artefact before any check annotated (59%, 100 of 169), ten in a row by chance is 0.5% (0.59^10), so a streak of ten is not luck. 20 would be stricter at the price of a longer wait, and 5 (7% by chance) would be luck. Whatever Jason sets goes in the table in the Decomposition's first row as a constant the recorder reads, and a change to it is an edit to that constant and this line.
3. **The window opens when the check reaches CI, never before — the DA, by default.** The streak counts only pull requests merged at or after the later of this ADR's merge and the merge that bumps the `closing-references.yml` pin to a release carrying the check (0.8.54, #3368). Until then the reading is a measurement of agents without the check, and a proof drawn from it would be a threshold chosen after looking at the numbers. The recorder takes `--since <that merge's timestamp>` and refuses an earlier one.
4. **The recorder is `pre-pr-evidence-reading.ts --record`, and it refuses to write on anything short of MEASURED — the DA, by default.** With `--record --criterion CRC-A1 --since <window start>` it re-takes the reading and, only when the streak is at least N, writes `proved-by: run <date> bun scripts/pre-pr-evidence-reading.ts --criterion CRC-A1 --since <window start>` beneath the criterion, ticks it, and exits 0. A short streak, an UNMEASURED reading (the search cap `GITHUB_SEARCH_CAP`, a pull request that could not be read) or an earlier `--since` writes nothing and exits non-zero naming why. Every other tool that edits a spec line keeps its own contract: `audit-spec-evidence --record-fingerprints` then records the fingerprint, as it does for every ticked criterion. `sync-sc-status` stays test-only (ADR-033's note that it "never reads `needs:`" is kept, and the next decision covers the leak).
5. **`sync-sc-status` and the successor template stop offering a test tick for a `needs: run` criterion — the DA, by default.** `criterion-successor` reads the criterion's `needs:` and, for `run`, writes "How we will know" as "`pre-pr-evidence-reading` records `proved-by: run` after N consecutive owing pull requests show it (ADR-046)". Rule 7: the tool wrote the wrong promise, so the tool is fixed, not the issue text by hand.
6. **CRC-A2 follows the same rule, in its own run.** `--criterion CRC-A2` reads the Pre-PR review section's streak the same way; the two criteria tick independently, each from its own streak. This ADR adds no criterion.

## Not decided here

- **When the warning becomes a refusal** (ADR-033). A proof that the agent shows its output says nothing about refusing a body that does not.
- **Whose config names the command** (ADR-033). The command is read from the pull request's own checkout, so a pull request can edit `dev.testCmd`. That still weakens a streak read over those pull requests; it needs fixing before either the refusal or, arguably, the proof, and it is the first thing a clean streak would be audited against. Open.
- **Whether `sync-sc-status` should refuse a test claim on a `needs: run` criterion.** Decision 4 leaves it as it is; a guard there would be a gate change of its own.
- **The pin bump itself.** It is release work (0.8.54, #3368) and no row of this ADR.
- **Whether a streak reset after the proof is written un-ticks the criterion.** No: a dated observation stays one. A later regression is the incident path, not this one.

## Criteria

Quoted from their spec lines exactly, both in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` under "Layer 1 — before the PR", `needs: run`, `placement: Phase 4`. This ADR adds none.

- CRC-A1: The agent is given something runnable and must show the output, not assert completion.
- CRC-A2: A fresh-context subagent reviews the diff before the PR opens.

## Decomposition

Two rows, each serving CRC-A1 so the criterion keeps an open issue after #3524 closes (the closing pull request says `does not complete CRC-A1`). Outcomes contain no comma, so `plan-issues --decompose` files them as written; neither adopts the bot's #3524, whose title has one. The pull request that lands this ADR closes #3524, the issue it was filed under (AGENTS.md rule 9, step 1 exemption). No spec line is added: the recorder writes the existing criteria's `proved-by:` when its streak is met, and nothing is ticked before then.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-A1 | The run-proof recorder ticks CRC-A1 and CRC-A2 after N shown in a row | scripts/pre-pr-evidence-reading.ts, lib/pre-pr-evidence-reading.ts, test/pre-pr-evidence-reading.test.ts | — | — |
| CRC-A1 | criterion-successor writes the run proof as how a needs-run criterion is known | lib/criterion-successor.ts, test/criterion-successor.test.ts | — | — |
