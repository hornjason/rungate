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

A `needs: run` criterion whose artefact the pre-PR check reads is ticked when the reading shows N consecutive owing pull requests, merged after the check reached CI, that all showed it. A command records that reading as `proved-by: run <date> <command>`, so the tick is a re-takeable observation and never a claim. What N measures is that agents show their output consistently once the check is live; it is a threshold on behaviour, not a test against chance.

## Decisions

1. **The proof is a streak in merge order, over owing pull requests only — the DA, by default.** Pull requests that owe neither artefact (the exemptions `owesNoClosingReference` and the check already apply) neither count nor break it. One `missing` ends the streak at zero. A streak, not a rate: a rate lets a run of misses be averaged away, and the criterion says the agent *must* show the output.
2. **N is 20 — proposed; Jason sets the number.** The reason comes from before the window, not from it: on 2026-12-01 the spec records a streak of 11 with no CI annotation running (`specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, the CRC-A1 entry in its open-items list, line 1829: 31 of 52 owing pull requests showed the output, read with `bun scripts/pre-pr-evidence-reading.ts --since 2026-11-30T14:03:33Z --until 2026-12-01T08:44:36Z`), so ten in a row is reachable by agents who merely happen to follow step 4 that week, and independence between consecutive pull requests does not hold (the same workers and templates write them). Twenty is beyond anything seen unannotated and still takes under a week at the current merge rate. 10 would be reachable without the check doing anything; 30 only lengthens the wait. N lives as one exported constant in `lib/pre-pr-evidence-reading.ts`; the recorder's test pins it to the number on this line, so changing N is an edit to both.
3. **The window opens when the check reaches CI, never before — the DA, by default.** The streak counts only pull requests merged at or after the later of this ADR's merge and the merge that bumps the `closing-references.yml` pin to a release carrying the check (0.8.54, #3368). Until then the reading is a measurement of agents without the check, and a proof drawn from it would be a threshold chosen after looking at the numbers. The window start is an exported constant beside N in `lib/pre-pr-evidence-reading.ts`, written by the DA, in a one-line pull request opened after the later of the two merges, from that later merge's timestamp: the pin-bump release does not write it, because it may merge before this ADR. Until that pull request merges the constant is unset. The recorder does not take it from the command line: `--record` ignores a typed `--since` and reads the constant, and while the constant is unset it refuses as UNMEASURED.
4. **The recorder is `pre-pr-evidence-reading.ts --record`, and it refuses to write on anything short of MEASURED — the DA, by default.** With `--record --criterion CRC-A1` it re-takes the reading from the window start and, only when the streak is at least N, writes `proved-by: run <date> bun scripts/pre-pr-evidence-reading.ts --criterion CRC-A1 --since <window start> --until <merge time of the streak's newest pull request> --limit 300` beneath the criterion, ticks it, and exits 0. The streak is counted newest first, so `--until` is the merge time of the newest owing pull request the reading counted (not the oldest): a re-run from that point reads back through the same pull requests to the window start and finds the same streak. The fixed `--until` is what makes it re-takeable: re-running the recorded command later reads the same pull requests, whatever merged since. A short streak, an UNMEASURED reading (the search cap `GITHUB_SEARCH_CAP`, a pull request that could not be read) or an unset window start writes nothing and exits non-zero naming why. The DA runs it from the primary checkout and the spec edit lands through a pull request like any other. This ADR amends AGENTS.md rule 6, "The proof is a test, not a tick": for a `needs: run` criterion the proof is a command that ran and a dated reading anyone can re-take (`proved-by: run <date> <command>`), written by the recorder and never by hand. The rule's text is edited in the recorder row's pull request, and Jason's merge of this ADR is the sanction for it. The file's header comment ("It decides nothing about a tick … prints the reading and stops") is rewritten in the same change. Every other tool that edits a spec line keeps its own contract: `audit-spec-evidence --record-fingerprints` then records the fingerprint, as it does for every ticked criterion. `sync-sc-status` is not changed here (ADR-033's note that it "never reads `needs:`" stands); see "Not decided here".
5. **The successor template stops promising a test tick for a `needs: run` criterion — the DA, by default.** `criterion-successor` reads the criterion's `needs:` and, for `run`, writes "How we will know" as "`pre-pr-evidence-reading` records `proved-by: run` after N consecutive owing pull requests show it (ADR-046)". `.claude/rules/agent-principles.md`: the tool wrote the wrong promise, so the tool is fixed, not the issue text patched by hand.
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

Three rows. Two serve CRC-A1, so the criterion keeps an open issue after #3524 closes (the closing pull request says `does not complete CRC-A1`). Outcomes contain no comma, so `plan-issues --decompose` files them as written; neither adopts the bot's #3524, whose title has one. The third adopts #3525, the open issue `criterion-successor` already filed for CRC-A2, by its exact title, so nothing new is filed for it and it waits on the recorder. The pull request that lands this ADR closes #3524, the issue it was filed under (AGENTS.md rule 9, step 1 exemption). No spec line is added: the recorder writes the existing criteria's `proved-by:` when its streak is met, and nothing is ticked before then.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-A1 | The run-proof recorder ticks CRC-A1 and CRC-A2 after N shown in a row | scripts/pre-pr-evidence-reading.ts, lib/pre-pr-evidence-reading.ts, test/pre-pr-evidence-reading.test.ts, AGENTS.md | — | — |
| CRC-A1 | criterion-successor writes the run proof as how a needs-run criterion is known | lib/criterion-successor.ts, test/criterion-successor.test.ts | — | — |
| CRC-A2 | CRC-A2: A fresh-context subagent reviews the diff before the PR opens. | lib/pre-pr-evidence-reading.ts, test/pre-pr-evidence-reading.test.ts | — | The run-proof recorder ticks CRC-A1 and CRC-A2 after N shown in a row |
