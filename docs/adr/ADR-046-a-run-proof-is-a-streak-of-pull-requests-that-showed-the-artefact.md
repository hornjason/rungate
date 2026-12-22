---
doc-type: adr
status: accepted
created: 2026-12-03
updated: 2026-12-22
---

# ADR-046 — A run proof is a streak of pull requests that showed the artefact, and a tool writes it

## Status

**Written 2026-12-03 by worker rg-w220 on #3524, with `status: accepted` so the merge places it (ADR-030). Jason's merge is the acceptance, and the number N in decision 2 is his to set before he merges.** The Decisions agent chose this route on #3524 (ADR-033 decision 5, AGENTS.md rule 9): draft the ADR that defines the run proof, because a gate change goes to an ADR. `/dry-run` until Jason agrees.

**Amended 2026-12-22 by worker nuc-w500 on #4644 (Amendment A1, decision 4), on Jason's D-4644 A (https://github.com/hornjason/rungate/issues/4644#issuecomment-7955416599: "reply all A your recommemsatiins", on the helm's list where A is ADR-046 decision 4). The merge is his, as code owner of `docs/adr/`.** The amendment adds no row to the Decomposition: the recorder change is a separate card, filed after this merge.

## Context

ADR-033 shipped the artefact check for CRC-A1 (the body shows the test command and its output) and CRC-A2 (a Pre-PR review section), and left two things open: what a run proof is, and which tool writes it. Both criteria are `needs: run`, and the only tool that ticks is `sync-sc-status`, which reads test claims. #3524 is `criterion-successor`'s issue for CRC-A1, and its generated "How we will know" asks for a test claim, which ADR-033 decision 5 forbids for this criterion.

The table is the tree as read on 2026-12-03, when this ADR was written, and is not restated since: later changes (a `proved-by: run` line on CRC-A2, a successor template that reads `needs:`, the recorder flags that now exist) are read from the commands in its last column, not from this table.

| Fact | Reading | How it was read |
|---|---|---|
| The check's judge and the reading exist | `scripts/pre-pr-evidence-reading.ts` runs the same judge as `closing-references` over merged pull requests and prints shown, missing, exempt and the current streak. It decides nothing about a tick, by design: "a threshold chosen after looking at the numbers would be a tick chosen, not measured" | `sed -n 10,20p lib/pre-pr-evidence-reading.ts` |
| What the reading says today | CRC-A1: shown by 100 of 169 owing pull requests merged 2026-11-30 to 2026-12-03, streak 4. This is before CI annotates, so it measures agents following the instruction, not the check | `bun scripts/pre-pr-evidence-reading.ts --since 2026-11-30T14:03:33Z`, read 2026-12-03 |
| CI does not annotate yet | `.github/workflows/closing-references.yml` pins `rungate@0.8.51`, which predates the check. npm serves only 0.8.51; the pin moves with release 0.8.54 (#3368) | `grep -n rungate@ .github/workflows/closing-references.yml`; the Decisions agent's reading of npm on #3524, 2026-12-03 |
| `run` is a declared evidence kind with no writer | `EVIDENCE_KINDS` includes `run`; nothing under `specs/` carries a `proved-by:` of that kind, and nothing writes one | `grep -n EVIDENCE_KINDS lib/spec-evidence.ts`; `grep -rn "proved-by: run" specs/` finds none |
| The successor template ignores `needs:` | `criterion-successor` writes "A test names <id> in a declaring position" for every criterion, including a `needs: run` one | `sed -n 130,152p lib/criterion-successor.ts` |

## Decision

A `needs: run` criterion whose artefact the pre-PR check reads is ticked when the reading shows N consecutive owing pull requests, merged after the check reached CI, that all showed it. A command records that reading as `proved-by: run <date> <command>`, so the tick is a re-takeable observation and never a claim. (Amendment A1, decision 4, adds a second kind of run proof, for a criterion the check does not read, with no streak and no N.) What N measures is that agents show their output consistently once the check is live; it is a threshold on behaviour, not a test against chance.

## Decisions

1. **The proof is a streak in merge order, over owing pull requests only — the DA, by default.** Pull requests that owe neither artefact (the exemptions `owesNoClosingReference` and the check already apply) neither count nor break it. One `missing` ends the streak at zero. A streak, not a rate: a rate lets a run of misses be averaged away, and the criterion says the agent *must* show the output.
2. **N is 20 — proposed; Jason sets the number.** The reason comes from before the window, not from it: on 2026-12-01 the spec records a streak of 11 with no CI annotation running (`specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, the CRC-A1 entry in its open-items list, line 1829: 31 of 52 owing pull requests showed the output, read with `bun scripts/pre-pr-evidence-reading.ts --since 2026-11-30T14:03:33Z --until 2026-12-01T08:44:36Z`), so ten in a row is reachable by agents who merely happen to follow step 4 that week, and independence between consecutive pull requests does not hold (the same workers and templates write them). Twenty is beyond anything seen unannotated and still takes under a week at the current merge rate. 10 would be reachable without the check doing anything; 30 only lengthens the wait. N lives as one exported constant in `lib/pre-pr-evidence-reading.ts`; the recorder's test pins it to the number on this line, so changing N is an edit to both.
3. **AGENTS.md rule 6 is amended for `needs: run` criteria.** "The proof is a test, not a tick" gains one sentence: for a `needs: run` criterion the proof is a command that ran and a dated reading anyone can re-take (`proved-by: run <date> <command>`), written by a tool and never by hand. The rule's text is edited in the recorder row's pull request; Jason's merge of this ADR is the sanction.
4. **Amendment A1, 2026-12-22: a `needs: run` criterion the pre-PR check does not read is proved by a command its own spec block declares — Jason's D-4644 A, on #4644.** Decisions 1 and 2 cover a criterion whose artefact the pre-PR check reads. Any other `needs: run` criterion had no route to a tick, and `lib/issue-decomposition.ts` tells a worker to leave it unticked. Decision 4 covers a criterion whose whole proof is one command that exits 0, in the repository whose recorder runs it: today that is rungate SC-2640. fleetglass SC-1 and SC-4 have the same shape but live in another repository, and SC-1 needs readings on two machines; neither is proved by this decision until the two Not-decided lines on those points are settled, and until then they stay unticked.
   - (a) **The reading is declared on main.** The criterion's spec block carries one `reading: <command>` line, the command being the rest of that line. The criterion carries its own reading; no config entry names it.
   - (b) **The window opens at the commit that set the line.** It is read from git, as the first-parent commit on main whose diff added or changed that line; any change to the line's text, whitespace included, counts, and so does a move of the spec file that carries it, so a doubt resolves to a later window. The recorder refuses unless the checkout it runs in is main's tip, which contains that commit, and a proof is dated after it. What this guards against is a pull request that edits the command, or a stale checkout that re-records an older run: the edit starts the window again, so the new command has to run before it can tick.
   - (c) **The recorder runs the declared command itself.** It reads the line from main, never taking a command or an exit code from its caller. It writes `proved-by: run <date> <command>` only on exit 0, on the machine where the reading is taken; any other exit, a missing line, or a line whose setting commit it cannot read refuses and writes nothing. Which machine counts is the command's to check: a `reading:` that needs a particular machine tests for it and exits non-zero elsewhere. This is decision 3's rule (a tool writes it, never a hand) applied to a command, not a streak; there is no N. The command comes from a spec on main, so the trust rests on the review of an edit to that line, and (b) makes every such edit restart the window. A proof written stays after a later failing run, as the last Not-decided line says of a streak.
   - (d) **Out of scope, each for its own ADR:** a human or outside event (fleetglass SC-7, SC-8, SC-9), and a criterion proved over time (CRC-M5, SC-2859, which ADR-050 decision 5 points at this ADR). Neither is a command that exits 0.

   The recorder's code, its refusals, the spec-line parser and the `issue-decomposition.ts` message change are a separate card, filed after this merge, so this amendment adds no Decomposition row. This amendment does not tick any criterion.

What this ADR leaves to the implementation pull requests, where code and tests are the source (decisions 1-3; decision 4's recorder is its own later card): the window-start constant and how it is set, the recorder's behaviour and its refusals (`--record`, `--until`, `--limit`), the `criterion-successor` template change, and CRC-A2's own streak. The Decomposition rows below file that work.

## Not decided here

- **When the warning becomes a refusal** (ADR-033). A proof that the agent shows its output says nothing about refusing a body that does not.
- **Whose config names the command** (ADR-033). The command is read from the pull request's own checkout, so a pull request can edit `dev.testCmd`. That still weakens a streak read over those pull requests; it needs fixing before either the refusal or, arguably, the proof, and it is the first thing a clean streak would be audited against. Open.
- **Whether `sync-sc-status` should refuse a test claim on a `needs: run` criterion.** This ADR leaves it as it is; a guard there would be a gate change of its own.
- **A criterion that needs a reading on more than one machine** (fleetglass SC-1 names a fresh macOS and a fresh Ubuntu machine). Decision 4 writes the proof from one reading on one machine, so SC-1 is outside it until a later decision says whether two machines' readings combine.
- **Whose repository records a proof for a consumer's criterion.** The fleetglass criteria (SC-1, SC-4) live in hornjason/fleetglass, the recorder in rungate. Decision 4 says nothing of how the recorder reaches a spec outside its own checkout, so those criteria stay outside it until a later decision does.
- **The pin bump itself.** It is release work (0.8.54, #3368) and no row of this ADR.
- **Whether a streak reset after the proof is written un-ticks the criterion.** No: a dated observation stays one. A later regression is the incident path, not this one.

## Criteria

Quoted from their spec lines exactly, both in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` under "Layer 1 — before the PR", `needs: run`, `placement: Phase 4`. This ADR adds none.

- CRC-A1: The agent is given something runnable and must show the output, not assert completion.
- CRC-A2: A fresh-context subagent reviews the diff before the PR opens. caveats: observed over ONE window (36 merged pull requests, 2026-12-16T06:04:02Z to 23:22:39Z), after closing-references began refusing a body with no section (ADR-053), so a streak of 20 measures bodies that must carry the section, not agents choosing to; every section is text its author wrote, so the reading cannot show the review ran or that the reviewer was a fresh agent

## Decomposition

Three rows. Two serve CRC-A1, so the criterion keeps an open issue after #3524 closes (the closing pull request says `does not complete CRC-A1`). Outcomes contain no comma, so `plan-issues --decompose` files them as written; neither adopts the bot's #3524, whose title has one. The third adopts #3525, the open issue `criterion-successor` already filed for CRC-A2, by its exact title, so nothing new is filed for it and it waits on the recorder. The pull request that lands this ADR closes #3524, the issue it was filed under (AGENTS.md rule 9, step 1 exemption). No spec line is added: the recorder writes the existing criteria's `proved-by:` when its streak is met, and nothing is ticked before then.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-A1 | The run-proof recorder ticks CRC-A1 and CRC-A2 after N shown in a row | scripts/pre-pr-evidence-reading.ts, lib/pre-pr-evidence-reading.ts, test/pre-pr-evidence-reading.test.ts, AGENTS.md | — | — |
| CRC-A1 | criterion-successor writes the run proof as how a needs-run criterion is known | lib/criterion-successor.ts, test/criterion-successor.test.ts | — | — |
| CRC-A2 | CRC-A2: A fresh-context subagent reviews the diff before the PR opens. | lib/pre-pr-evidence-reading.ts, test/pre-pr-evidence-reading.test.ts | — | The run-proof recorder ticks CRC-A1 and CRC-A2 after N shown in a row |
