---
doc-type: adr
status: proposed
created: 2026-11-30
updated: 2026-11-30
---

# ADR-035 — Ready draws unplaced work after every placed phase, oldest first, and an issue is placed from its criterion when it is filed

## Status

**Proposed, 2026-11-30.** Worker w7 drafted it for #3050 because Jason asked for it on agent-workbench#606 at 2026-12-01T00:41Z: "start #3050 now (draft its ADR with /dry-run for me to merge)". The same comment told the coordinator to do by hand what row 1 makes the rule: "When Ready has nothing startable, take unplaced, unblocked, unclaimed rungate issues, oldest first."

**This ADR reverses two lines Jason wrote, so they are named first.** Row 1 amends ADR-013 row 8 (2026-11-11), "Label-only issues never enter Ready", and decision 10, "Everyday work … stays in Backlog until someone moves it into the active milestone". It also decides the line ADR-021 left under *Not decided here*: "The 12 issues with no milestone stay out of Ready". "`LABEL_RANK` is deleted" still holds, and decision 2 below keeps it deleted.

Jason decides whether to accept it, and whether row 2 ships with it or on its own. The worker decided everything else by default, and each of those choices can be reversed. The status stays `proposed` until Jason agrees with the dry run. The author then sets `accepted` on this branch, and Jason's merge places the plan (ADR-030 decision 1).

## Context

Measured on 2026-11-30 against `origin/main` at `f51da5415`:

| Fact | Reading | How it was read |
|---|---|---|
| Open issues with no milestone | 41 of 76 open issues. 39 of the 41 have no assignee | `gh issue list --state open --json number,milestone,assignees,labels,body` |
| What their labels are | `engine` 13, `spec:convergence` 3, `follow-up` 3, `external-audit` 2; the rest have none | same list |
| Issues carrying `p1-ship-next` or `p2-this-week` | **0** open issues. The labels are `PROTECTED_LABELS` in `lib/issue-closure-audit.ts` and in `hooks/IssueCloseGuard.hook.ts`, which block a close. They do not rank anything | same list; `grep -rn p1-ship-next lib hooks` |
| What keeps an unplaced issue out | `inReadyScope` in `lib/board-ready-rule.ts`: unless the issue is expedited, it returns `phaseOf(milestone) !== null`. `scopedCandidates` wraps it for `scripts/board-ready.ts`, `scripts/board-mirror.ts` and `scripts/work-status.ts`, and `lib/board-ready-fanout.ts` calls it directly. So it is one predicate in one module | reading the source |
| The order already has the tier | `placementOf` returns `UNPLACED` with rank `Infinity`, and `readyOrderFor` sorts by tier (`NEXT`, `PHASE`, `UNPLACED`) and then by number. Widening the scope needs no new sort key | reading the source |
| `isReady` in `lib/board-mirror.ts` | Reads state, open blockers and assignees, and never the milestone. #3050 lists it among its files, but it needs no change | reading the source |
| Placement from a declared criterion exists already | `plan-issues --place` (SC-2779, `issuePlacement` in `lib/issue-repair.ts`) moves an open issue into the phase its criteria hold. Dry run today: 5 to move, 33 already placed, 2 left where they are, 36 name no opted-in criterion, 0 refused. It runs only from `specs-placed.yml`, on a push to `main` that touches `specs/**`. An issue filed today waits for the next spec push | `bun bin/rungate.ts plan-issues --place --repo hornjason/rungate` |
| What placement can reach among the 41 | It would move 5. 1 issue (#3204) says it serves no criterion, so its ids place nothing. The other 35 name no criterion an opted-in spec states: most cite ids from specs that are not on the board, such as `specs/BOARD-FLOW-SPEC.md` (`board-scope: deferred`). No placement rule can give those a phase | the same dry run |
| `--place` moves issues into closed milestones | It lists milestones with `state=all`, so it would move #3050 into "Engine Phase 6 — the board's state is a reading". That milestone is **closed**, with 0 open issues and 55 closed | `scripts/plan-issues.ts` (`placingFamilies`); `gh api repos/hornjason/rungate/milestones?state=all` |
| What the guide says today | "An issue with no phase milestone is never Ready, and that is correct rather than a defect to route around." | `docs/guides/HOW-WORK-FLOWS.md`, *Why the Ready column and the pickable query are different* |
| `needs-criterion` carriers | 1 open issue, #3202. `needsCriterionRefusal` already refuses to expedite one. #3202 is placed in Engine Phase 7, so it is in Ready today anyway | same list; `lib/board-ready-rule.ts`; `bun scripts/work-status.ts` |
| An open issue that is not work | #2106, "Where we are: Engine", is the pinned status view `scripts/status-view.ts` publishes (its body starts with `STATUS_MARKER`). It is open, unplaced, unassigned and unblocked, so `work-status` counts it among the 34 unplaced pickable issues. Only the milestone gate keeps it out of Ready, and oldest first would rank it third in the unplaced tier. It is the only such issue: every other bot-authored open issue is a filed piece of work | `bun scripts/work-status.ts`; the same list, by author and body |
| Ready today | 14 of 14 at a depth of 14. Of 63 pickable issues, 29 are in a placed phase and 34 are unplaced | `bun scripts/work-status.ts`, START HERE and the census lines |

The effect, as #3050 and its comments read it: once placed work runs out of eligible issues, Ready goes empty while 39 pickable issues wait in Backlog. The coordinator then hand-picks lanes from them and records the priority as prose. Starting work that way "is how the board stops describing the work" (`work-status`).

## Decision

Ready stops refusing an issue because it has no milestone. An unplaced issue may enter Ready if it is open, has no assignee, has nothing open blocking it, does not carry `needs-criterion`, and is not the status view. It ranks after every eligible issue in a placed phase, and among unplaced issues the oldest goes first. `work-this-next` still ranks above everything, and no other label ranks anything. Every writer and reader names such a card as unplaced. All of them take that from the one predicate in `lib/board-ready-rule.ts`.

Separately, `plan-issues --place` also runs when an issue is opened or edited, so an issue naming a placed criterion gets its phase when it is filed. It never moves an issue into a closed milestone.

## Decisions

1. **Unplaced work enters Ready, after every placed issue. Decided by default from Jason's 00:41Z instruction; Jason confirms.** An empty Ready beside 39 pickable issues sends every session back to hand-picking, and the coordinator follows this rule by hand tonight. Placed work still always comes first, so a milestone and its due date stay the way to say what matters.
2. **Oldest first inside the unplaced tier, and no label ranks it. Decided by default; #3050 proposed otherwise.** #3050 proposed ranking the tier by `p1-ship-next` and `p2-this-week`. That would bring back the label rank ADR-013 row 8 deleted, as a second plan beside the milestone. No open issue carries either label, so today it would rank nothing. To make an unplaced issue go sooner, give it a milestone or the expedite label. To reverse this decision, name the labels and their order. The rule then needs a rank key, which `placementOf` deliberately lacks today.
3. **`needs-criterion` carriers stay out. Decided by default.** The pull request would be refused by `closing-references` (AGENTS.md rule 9, step 4), and `needsCriterionRefusal` already refuses to expedite such an issue for that reason. Today 1 open issue carries the label. It is named as held out, not silently ranked last.
4. **No pre-emption. Decided by default.** An unplaced card already in Ready keeps its slot when a placed issue becomes eligible, and the placed issue takes the next free slot. `incumbentDecisions` in `lib/board-ready-fanout.ts` demotes a card only when it is blocked or outside the scope, and this ADR does not add a third reason. Demoting by rank would churn a card a session may be about to start.
5. **The tier is named, so nothing sorts silently last. Decided by default.** Stage H asks that an issue nothing can rank should say so. Under this rule age ranks every unplaced issue, so the unplaced tier is what gets named. Each card's reason reads *unplaced*, and `work-status` counts unplaced work apart from placed work in START HERE. The only issues the rule cannot rank are the `needs-criterion` carriers held out by decision 3.
6. **The criteria go in the Engine spec, not `specs/BOARD-FLOW-SPEC.md` as #3050 listed. Decided by default.** `BOARD-FLOW-SPEC.md` is `board-scope: deferred`, so a criterion there gets no phase, and its build issue would be unplaced too. SC-2741, the rule this amends, is in `specs/SPEC-TO-BOARD-PIPELINE-SPEC.md`. Both criteria are placed in Phase 7 ("nothing is hand-run") because SC-2741's Phase 6 milestone is closed.
7. **Row 2 ships with this ADR but can be split off. Decided by default; Jason may split it.** It is the "place from the declared criterion" half from #3050's third comment. The measurement makes it smaller than that comment says: placement exists, and the gaps are only *when* it runs and the closed-milestone move. It changes none of row 1's files, so the two can be built in parallel.
8. **The status view is not work, and it never enters Ready. Decided by default; the dry run found it.** Until now the milestone gate kept #2106 out as a side effect. With the gate widened, the rule has to say so itself. `STATUS_MARKER` moves from `scripts/status-view.ts` into `lib/board-ready-rule.ts`, and `status-view` imports it from there. One constant then both writes the marker and keeps the issue out, so the two cannot drift apart.

## Not decided here

- **Whether `p1-ship-next` and `p2-this-week` should rank anything.** Today they only guard closes. Decision 2 leaves the tier unranked by labels.
- **Whether `needs-criterion` should hold a placed issue out too.** Decision 3 keeps the change to the unplaced tier. #3202 shows a placed carrier sits in Ready today. Holding placed work out as well would change SC-2741's scope, so it needs its own issue.
- **The 35 unplaced issues naming criteria from specs that are not on the board.** Row 1 brings them into Ready as unplaced work. Giving them phases means opting their specs in with a `board:` block, and that is decided spec by spec.
- **The release and the `rungate@0.8.51` pin bump.** Row 2's workflow runs the published CLI, so `--place`'s closed-milestone reading reaches CI only with a release. That is release work, so neither has a row.
- **Stage H's goal wording in `project-state.json`.** That file is DA-owned (#296), so this ADR states the change as prose for the DA: Stage H's "an issue nothing can rank says so instead of sorting last" now reads as decision 5.
- **The number.** ADR-034 is taken on `w/3146-w1`, which has not merged yet, so this ADR takes 035.

## Criteria

Quoted from their spec lines exactly. Both are in `specs/SPEC-TO-BOARD-PIPELINE-SPEC.md`, `needs: test`, `placement: Phase 7`, and their ids are reserved for this branch in `specs/sc-reservations.json`.

- SC-2831: Ready draws an issue with no milestone when nothing open blocks it, nobody is assigned, it does not carry `needs-criterion` and it is not the status view `scripts/status-view.ts` publishes, ranked after every eligible issue in a placed phase and oldest first among its kind; `work-this-next` still ranks first, no other label ranks one, and `board-ready`, `board-mirror` and `work-status` name each such card as unplaced, all reading the one scope predicate in `lib/board-ready-rule.ts` (ADR-035)
- SC-2832: An open issue whose body names criteria an opted-in spec places in one phase is moved into that phase's milestone when the issue is opened or edited, by the same `plan-issues --place` decider the push to `specs/` runs, and a phase whose milestone is closed is treated as one with no milestone: the issue is left where it is and named, never moved into the closed milestone (ADR-035)

## Decomposition

Two rows, and they share no file. Row 1 names nine files, the most a row may name. Neither sets a milestone, because on merge each is placed in Phase 7 by its criterion (ADR-030 decision 2).

**Row 1, how we will know**, from #3050. The fixture board has every placed phase blocked and five unplaced issues: two blocked, one expedited, one labelled `p1-ship-next`, and one with no label. Ready must hold the expedited issue first, then the other unblocked ones by number, and never the blocked ones. The `p1-ship-next` issue ranks by its number like the rest. A mutant that restores "placed only" in `inReadyScope` empties Ready on that fixture. A second fixture adds one eligible placed issue, which must rank ahead of every unplaced one. A third adds an unplaced issue whose body starts with `STATUS_MARKER`, which Ready never holds. `STATUS_MARKER` must be declared in exactly one file, and a mutant that drops the marker check lets it in. On the live repository, `work-status`'s START HERE must equal what `board-ready --top-up` would move.

**Row 2, how we will know.** The scaffolded `criterion-label.yml` runs `plan-issues --place --write` on `issues: [opened, edited]`. `issuePlacement` given a closed target milestone returns `left` and names it, and a mutant that reads closed milestones as open moves the issue. The live dry run then reads #3050's SC-2741 as left, naming the closed Phase 6 milestone, not as a move.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| SC-2831 | Ready draws unplaced work after every placed phase and oldest first | lib/board-ready-rule.ts, test/board-ready-rule.test.ts, test/board-ready-fanout.test.ts, scripts/board-ready.ts, scripts/board-mirror.ts, scripts/work-status.ts, test/work-status.test.ts, scripts/status-view.ts, docs/guides/HOW-WORK-FLOWS.md | — | — |
| SC-2832 | An issue is placed from its criterion when it is opened or edited | lib/scaffold/criterion-label-workflow.ts, .github/workflows/criterion-label.yml, test/criterion-label-workflow.test.ts, lib/issue-repair.ts, scripts/plan-issues.ts, test/plan-issues.test.ts | — | — |
