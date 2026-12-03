---
doc-type: adr
status: accepted
created: 2026-12-03
updated: 2026-12-03
---

# ADR-042 — The live-board readings leave the pull-request gate and run on main as a reading

## Status

**Written 2026-12-03 with `status: accepted` set for Jason's merge, which is the acceptance** (`.claude/rules/alignment-process.md`, step 2); rejecting the pull request rejects the ADR. Filed as #3434. The issue records that Jason approved drafting it (a "Yes", helm session, history.jsonl 1796235253906, which is one answer in a numbered reply to several questions; this worker did not re-derive which question it answered). Worker rg-w173 drafted Decisions 1-7; they are the shape Jason is asked to accept or change at merge. Nothing is built until the merge, and the implementation is a separate issue filed after it (Decomposition). Decision 6 (the project-state currency check) and Decision 5 (a schedule) each reverse something this repository wrote down, so they are named as such.

## Context

The required `test` check of every pull request, and the same suite on every push to main and in `release.yml`, executes `test/stage-ladder.test.ts`'s case "every DONE item's verify command exits 0". That case runs each done item's command. Read on 2026-12-03 from `project-state.json` through `readsLiveBoard` (`lib/stage-ladder.ts`): **41 done items, 11 of which read the live GitHub Project board** — B1, B2, B3, B4, B6, E1, E2, E3, E4, F1 and F2, each a `board-conformance` reading. The other 30 read only the tree. The CI jobs hand the suite `RUNGATE_PROJECT_TOKEN` for this (`ci.yml` line 167, `release.yml` line 225), because the built-in token cannot see a user-level board.

So a reading that is short on the board reddens the `test` of every open pull request, whatever that pull request changes. `lib/stage-ladder.ts` already tries to soften this: a short reading is re-taken `LIVE_BOARD_REREADS = 4` times, 30 seconds apart (#3246). That bounds a two-minute lag. It does nothing for a board that stays short, and a pull request cannot fix the board.

Three times on 2026-12-02, from the issue's record:

| When (UTC) | What read short | Defect in the PRs it blocked |
|---|---|---|
| Morning | F1 `blocked-by-edges` read 25/26: an edge pointed at a release issue that is not on the board. Removed by hand on Jason's "a." | none |
| First merge of the UTC day | project-state currency stayed red until a session entry landed (#3414) | none |
| From 16:48Z | a successor race, then E4 `criteria-field-all` 23/24 because #3426 was on no project item (#3224, PR #3429). Every open rungate PR's `test` and release 0.8.54 (#3368) waited behind it for hours | none |

On 2026-12-03 the second row happened again: #3461 (251a6e6f, about 05:06Z) was the first merge of the UTC day and main's `test` and every open lane PR's went red on `project-state currency > no PR has landed since the last recorded session` (helm comment on #3434). That check is not a board reading. It reads `project-state.json`'s newest session date against the merges on main's history (`test/project-state-currency.test.ts`), and `project-state.json` is DA-owned, so a worker in a worktree cannot write the entry that clears it (CLAUDE.md, #296).

What already exists: `.github/workflows/board-conformance.yml` runs `scripts/board-conformance.ts` on every push to main and by `workflow_dispatch`, with no `pull_request` trigger. Its header states that it reports and gates nothing, and that this was settled in #1892 because a merge that closes the last issue for a criterion takes the board short for the minutes before the tick. Read on 2026-12-03, its last five runs on main are `failure`, `failure`, `failure`, `cancelled`, `failure` (`gh run list`, 04:38Z to 05:23Z). A red run is its only notification, and it is not read by anything. It also carries no schedule, by a stated choice ("A cron is the thing this repository is removing", #1744).

Measured against `SUCCESS.md`: this moves Claim 4 (a reading that could not be taken never reads as "nothing wrong"), because the answer to a blocked gate today is a hand edit of the board or the state file by whoever notices, and because a short reading with no owner is silent. It serves no criterion: no spec criterion says which readings gate a pull request.

## Decision

A pull request's `test` holds only readings that depend on the tree the pull request carries. The 11 live-board readings leave it and run on main and on a schedule as a **reading**: it reports, it gates no pull request and no release, and a short or unmeasured reading is written onto one tracker issue, so it is never silent. A pull request that changes the board pipeline itself keeps the live readings, decided inside the run from its diff.

## Decisions

1. **The 11 live-board readings leave the `test` check of pull requests, of pushes to main and of `release.yml` — rung by `readsLiveBoard`, which already names them.** A done item whose command reads the board is not executed by the suite on those three paths. The 30 tree-only items still are, every pull request, and "done means its command exits 0" stays true of them. A short board is not a defect in a pull request, and two days' evidence (2026-12-02 and 2026-12-03) is that a pull request cannot clear it.
2. **They run as a reading: on every push to main, on a schedule, and by `workflow_dispatch`.** Like `board-conformance.yml` today, the reading reports and gates nothing: no `pull_request` trigger, so no one can make it a required check, and the credential is `RUNGATE_PROJECT_TOKEN` with no fallback (that file's reasons stand). What the reading runs is the 11 items' own commands, taken from the plan, so the plan stays the one place a done-condition lives (AGENTS.md rule 10) and nothing restates them. `board-conformance.yml` runs `scripts/board-conformance.ts` with no arguments, which this ADR has not shown covers those 11 named readings (F1 reads `CODE-REVIEW-CONVERGENCE`'s spec, the others the pipeline spec), so the implementation either extends that workflow to run them or adds one, and says which in its PR.
3. **A short or unmeasured reading updates one issue, so it is never silent.** One open issue, found by a fixed title and label, carries the latest reading: which items were short, which were unmeasured and why, the commit and run it read, and the time. It is edited in place, not filed anew per run, so the reading adds no issue to the backlog (AGENTS.md rule 7: issues opened against issues closed). A reading that could not be taken says `UNMEASURED` and says why; it never closes the issue as met. A reading that is met says so on the same issue and leaves it open for the next one.
4. **A pull request that changes the board pipeline keeps the live readings, and the run decides that, not a workflow `if:`.** A skipped job or step reports SKIPPED, which reads as satisfied (`board-conformance.yml`, `.claude/rules/config-access.md`), so the live readings are not selected by a path filter on a job. The `test` run itself reads `git diff --name-only origin/main...HEAD`, and when any path is under `lib/board-*`, `.github/workflows/board-*`, `lib/stage-ladder.ts`, or the files the `board-conformance` command and its readings import (`scripts/board-conformance.ts` and what it reaches), it executes the live items as today, re-reads included (this applies to pull requests only: on a push to main and in `release.yml` there is no pull-request diff, and Decision 1 holds there, the live items not run), and says in its output that it did and why. When none is, it says in its output that it did not, naming the diff it read. If a pull request's diff cannot be read, the live items run: a gate that cannot tell does not skip. The exact path list is the implementation's to derive from the board code's import closure, and a test pins that every file a live reading imports is on it, so a new board file cannot fall off the list.
5. **The reading is also scheduled, which reverses a stated choice of `board-conformance.yml` (#1744).** That file takes no schedule because "the board changes when main changes". 2026-12-02's third incident disproves it: #3426 was on no project item because of a successor race, not because of a commit, and a push-only reading would not have read until the next merge. A schedule of every 30 minutes (cost per run unmeasured here) bounds how long a short board goes unread; the implementation may choose a different interval and says why. This decision is the one Jason may want to reject independently: without it the reading is push-only and Decision 3's issue can be up to a merge stale.
6. **The project-state currency check leaves the pull-request gate with them, and runs in the same reading.** It reads no board, but it blocks pull requests in the same way, from a different cause: a clock and main's history decide it, a pull request cannot clear it, and a worker in a worktree is forbidden to write the file that would (#296). The alternative is to keep it gating and require the DA to write the day's session entry before the first merge of each UTC day; the helm's comment on #3434 names it as the other way. The recommendation is to move it, because the alternative asks a person to win a race against the first merge every day and held the fleet on both 2026-12-02 (until #3414 at 14:34Z) and 2026-12-03. The cost is that a stale state file stops blocking merges: its staleness is then reported on the Decision 3 issue instead, and Claim 4's "never silent" is the whole defence. Jason rules on this one explicitly at merge; if he keeps it gating, Decisions 1-5 stand without it.
7. **A short reading reaches the lanes within minutes through what already runs, and this ADR builds nothing new for it.** The helm's pipe watch already prints `MAIN:` lines for a red main run, per the issue; that is where a short live reading is seen. The reading's run is red when a reading is short and green only when every one is met (no `continue-on-error`, no `|| true`, as in `board-conformance.yml`), so the watch sees it without a change of its own, and the Decision 3 issue is the durable record. Whether the pipe watch reads this workflow by name is unverified here — that tool is not in this repository — and the implementation confirms it before it claims the lanes are told.

## Not decided here

- The schedule's interval, the issue's exact title and label, and the exact path list of Decision 4: the implementation derives and tests them.
- Whether a short reading should ever stop a **release**. This ADR removes the board readings from `release.yml`'s `bun test`, as the 0.8.54 hold (#3368) shows it should not wait on them. Whether a release should instead read the Decision 3 issue's last reading and refuse on `UNMEASURED` is a separate decision, and `.claude/rules/` on releasing governs it until one is made.
- Whether the 30 tree-only done items should also be sampled rather than run in full on every pull request. Nothing here is evidence about them.
- Changing any reading's own definition, or the `LIVE_BOARD_REREADS` re-read, which stays for the pull requests that keep the live readings (Decision 4).

## Criteria

This ADR adds no criterion: it serves no criterion. It moves Claim 4 of `SUCCESS.md`; a claim is not a criterion. The criteria that prove the split are written in the spec the first issue after the merge names.

## Decomposition

This pull request carries the ADR alone and closes #3434, the issue it was filed under (AGENTS.md rule 9, step 1 exemption). It has no table: every row needs an `SC-<N>` id written in a governing spec first, ids reserved in `specs/sc-reservations.json` first (`.claude/rules/parallel-sessions.md`), and none exists for this. On merge `adr-accepted.yml` therefore places nothing.

After the merge the work is these issues, each naming its files, none above nine (AGENTS.md rules 2 and 3), filed by the DA in this order:

1. **The split.** `test/stage-ladder.test.ts` and `lib/stage-ladder.ts` skip the 11 board-reading items unless the diff touches the Decision 4 paths; the skip is printed, never silent, and a test proves each side can fail. `.github/workflows/release.yml` stops handing the suite the board token for them. Criteria, with ids reserved first, go in the spec that governs the plan's ladder. Files: `lib/stage-ladder.ts`, `test/stage-ladder.test.ts`, `.github/workflows/release.yml`, `specs/sc-reservations.json`, and the spec.
2. **The reading.** A workflow runs the 11 items' commands from the plan on push to main, on schedule and by dispatch, red when any reading is short or unmeasured, and updates the one issue of Decision 3. It shows whether `board-conformance.yml` covers them or is extended. Files: `.github/workflows/board-conformance.yml` or a new `board-live-readings.yml`, a script under `scripts/`, its test.
3. **The currency check.** Per Decision 6, only if Jason moves it: the check runs in the reading and leaves the suite on pull requests. Files: `test/project-state-currency.test.ts` and the reading's script.

Row 1 and row 2 are independent; row 1 must not merge before row 2, or the board is read by nothing in between.
