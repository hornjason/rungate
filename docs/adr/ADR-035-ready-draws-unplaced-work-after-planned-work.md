---
doc-type: adr
status: accepted
created: 2026-11-30
updated: 2026-12-01
---

# ADR-035 — Ready draws unplaced work after every placed phase, and an issue is placed from its criterion when it is filed

## Status

**Accepted by Jason 2026-12-01: yes to all three questions, in chat with the PR's shepherd session, recorded on #3050 (https://github.com/hornjason/rungate/issues/3050#issuecomment-7311028441).** His merge of this ADR is the act that places its plan, so a misread relay would stop at that merge rather than reach the tracker. Worker w7 drafted it for #3050 because Jason asked for it on agent-workbench#606 at 2026-12-01T00:41Z: "start #3050 now (draft its ADR with /dry-run for me to merge)". The same comment told the coordinator to do by hand what rows 1a and 1b make the rule: "When Ready has nothing startable, take unplaced, unblocked, unclaimed rungate issues, oldest first."

**This ADR reverses two lines Jason wrote, so they are named first.** Rows 1a and 1b amend ADR-013 row 8 (2026-11-11), "Label-only issues never enter Ready", and decision 10, "Everyday work … stays in Backlog until someone moves it into the active milestone". They also decide the line ADR-021 left under *Not decided here*: "The 12 issues with no milestone stay out of Ready". "`LABEL_RANK` is deleted" still holds, and decision 2 below keeps it deleted.

Jason decided the three questions that were his: he amends ADR-013 row 8 and decision 10 and decides ADR-021's open line (decision 1), the tier is ranked by SC-2741's keys with no label rank (decision 2), and row 2 ships with this ADR (decision 7). The worker decided everything else by default, and each of those choices can be reversed. The status is set to `accepted` on this branch, so Jason's merge is the step that places the plan (ADR-030 decision 1).

## Context

Measured on 2026-11-30 against `origin/main` at `f51da5415`:

| Fact | Reading | How it was read |
|---|---|---|
| Open issues with no milestone | 41 of 76 open issues. 39 of the 41 have no assignee | `gh issue list --state open --json number,milestone,assignees,labels,body` |
| What their labels are | `engine` 13, `spec:convergence` 3, `follow-up` 3, `external-audit` 2; the rest have none | same list |
| Issues carrying `p1-ship-next` or `p2-this-week` | **0** open issues. Both are `PROTECTED_LABELS` in `lib/issue-closure-audit.ts`, and `hooks/IssueCloseGuard.hook.ts` spells the same two out. Both uses block a close. Neither ranks anything | same list; `grep -rn p1-ship-next lib hooks` |
| What keeps an unplaced issue out | `inReadyScope` in `lib/board-ready-rule.ts`. It takes `{ milestone }` and, unless the issue is expedited, returns `phaseOf(milestone) !== null`. `scopedCandidates` wraps it for `scripts/board-ready.ts`, `scripts/board-mirror.ts` and `scripts/work-status.ts`. `incumbentDecisions` in `lib/board-ready-fanout.ts` calls it directly. So it is one predicate in one module, and every caller already holds the card's labels | reading the source |
| How Ready sorts | `readyOrderFor` sorts by tier (`NEXT`, `PHASE`, `UNPLACED`), then due date, family and phase rank, then **open issues unblocked, more first**, then number. Unplaced issues tie on the middle keys, so among themselves they sort by what they unblock and then by age. Widening the scope needs no new sort key | reading the source |
| `isReady` in `lib/board-mirror.ts` | Reads state, open blockers and assignees, and never the milestone. #3050 lists it among its files, but it needs no change | reading the source |
| Placement from a declared criterion exists already | `plan-issues --place` (SC-2779, `issuePlacement` in `lib/issue-repair.ts`) moves an open issue into the phase its criteria hold. Dry run today: 5 to move, 33 already placed, 2 left where they are, 36 name no opted-in criterion, 0 refused. It runs only from `specs-placed.yml`, on a push to `main` that touches `specs/**`, and always over every open issue. An issue filed today waits for the next spec push | `bun bin/rungate.ts plan-issues --place --repo hornjason/rungate` |
| How `--place` fails | A phase with no milestone gives `refuse`. Any refusal stops the whole `--write`, so one unplaceable issue holds back every other move | `issuePlacement`; `scripts/plan-issues.ts`, `if (write && refused.length === 0)` |
| What placement can reach among the 41 | It would move 5. 1 issue (#3204) says it serves no criterion, so its ids place nothing. The other 35 name no criterion an opted-in spec states: most cite ids from specs that are not on the board, such as `specs/BOARD-FLOW-SPEC.md` (`board-scope: deferred`). No placement rule can give those a phase | the same dry run |
| `--place` moves issues into closed milestones | `placingFamilies` reads milestones listed with `state=all`, so `--place` would move #3050 into "Engine Phase 6 — the board's state is a reading". That milestone is **closed**, with 0 open issues and 55 closed | `scripts/plan-issues.ts`; `gh api repos/hornjason/rungate/milestones?state=all` |
| What places an accepted ADR's rows | `adr-accepted.yml` files them and runs no `--place`. #2895 is open for that gap. A merge that touches `specs/` also fires `specs-placed.yml`, which waits for unfinished `adr-accepted.yml` runs and then runs `--place --write` | `.github/workflows/adr-accepted.yml`; `.github/workflows/specs-placed.yml`; `gh issue view 2895` |
| What the guide says today | "An issue with no phase milestone is never Ready, and that is correct rather than a defect to route around." | `docs/guides/HOW-WORK-FLOWS.md`, *Why the Ready column and the pickable query are different* |
| `needs-criterion` carriers | 1 open issue, #3202. `needsCriterionRefusal` already refuses to expedite one. #3202 is placed in Engine Phase 7, so it is in Ready today anyway | same list; `lib/board-ready-rule.ts`; `bun scripts/work-status.ts` |
| An open issue that is not work | #2106, "Where we are: Engine", is the pinned status view `scripts/status-view.ts` publishes (its body starts with `STATUS_MARKER`). It is open, unplaced, unassigned, unblocked and unlabelled, so `work-status` counts it among the 34 unplaced pickable issues. Only the milestone gate keeps it out of Ready. Every other bot-authored open issue is a filed piece of work | `bun scripts/work-status.ts`; the same list, by author and body |
| Ready today | 14 of 14 at a depth of 14. Of 63 pickable issues, 29 are in a placed phase and 34 are unplaced. `board-ready.yml` runs the published `rungate@0.8.51` | `bun scripts/work-status.ts`, START HERE and the census lines; `.github/workflows/board-ready.yml` |

The effect, as #3050 and its comments read it: once placed work runs out of eligible issues, Ready goes empty while the 34 unplaced pickable issues the census above counts wait in Backlog. The coordinator then hand-picks lanes from them and records the priority as prose. Starting work that way "is how the board stops describing the work" (`work-status`).

## Decision

Ready stops refusing an issue because it has no milestone. An unplaced issue may enter Ready if it is open, has no assignee, has nothing open blocking it, and carries neither `needs-criterion` nor the status-view label. It ranks after every eligible issue in a placed phase. Among unplaced issues, SC-2741's own keys decide: more open issues unblocked first, then lowest number. `work-this-next` still ranks above everything, and no other label ranks anything. Every writer and reader names such a card as unplaced. All of them take that from the one predicate in `lib/board-ready-rule.ts`.

Separately, when an issue is opened or edited, `plan-issues --place` places that one issue. A closed milestone is never a target: the issue is left where it is and named, not moved and not refused.

## Decisions

1. **Unplaced work enters Ready, after every placed issue — Jason, 2026-12-01, confirming the default drawn from his 00:41Z instruction.** An empty Ready beside 34 unplaced pickable issues sends every session back to hand-picking, and the coordinator follows this rule by hand tonight. Placed work still ranks first at every refill, so a milestone and its due date stay the way to say what matters. That is a rank, not a slot: a card already in Ready keeps its place (decision 4), so a placed issue that becomes eligible while Ready is full of unplaced cards takes the next slot that frees.
2. **SC-2741's keys order the unplaced tier, and no label does — Jason, 2026-12-01, confirming the default; #3050 proposed otherwise.** Jason said "oldest first". The comparator already ranks an issue that unblocks others ahead of an older one that unblocks nothing, and this keeps that refinement rather than special-casing the tier. Its last key is the issue number, not the creation date. With no blocked-by edges that is oldest first for every issue opened here, and only an issue transferred in, which GitHub renumbers, ranks by its new number. #3050 proposed ranking the tier by `p1-ship-next` and `p2-this-week`. That would bring back the label rank ADR-013 row 8 deleted, as a second plan beside the milestone. No open issue carries either label, so today it would rank nothing. To make an unplaced issue go sooner, give it a milestone or the expedite label. To reverse this decision, name the labels and their order.
3. **`needs-criterion` carriers stay out of the unplaced tier — decided by default.** The pull request would be refused by `closing-references` (AGENTS.md rule 9, step 4), and `needsCriterionRefusal` already refuses to expedite such an issue for that reason. Today 1 open issue carries the label. It is named as held out, not silently ranked last.
4. **No pre-emption — decided by default.** An unplaced card already in Ready keeps its slot when a placed issue becomes eligible, and the placed issue takes the next free slot. `incumbentDecisions` demotes a card only when it is blocked or outside the scope, and this ADR does not add a third reason. Demoting by rank would churn a card a session may be about to start.
5. **The tier is named, so nothing sorts silently last — decided by default.** Stage H asks that an issue nothing can rank should say so. Under this rule SC-2741's keys rank every unplaced issue, so the unplaced tier is what gets named. Each card's reason reads *unplaced*, and `work-status` counts unplaced work apart from placed work in START HERE. The only issues held out are the ones decisions 3 and 8 name, and each is named with its reason.
6. **The criteria go in the Engine spec, not `specs/BOARD-FLOW-SPEC.md` as #3050 listed — decided by default.** `BOARD-FLOW-SPEC.md` is `board-scope: deferred`, so a criterion there gets no phase, and its build issue would be unplaced too. SC-2741, the rule this amends, is in `specs/SPEC-TO-BOARD-PIPELINE-SPEC.md`. Both criteria are placed in Phase 7 ("nothing is hand-run") because SC-2741's Phase 6 milestone is closed.
7. **Row 2 ships with this ADR — Jason, 2026-12-01.** It is the "place from the declared criterion" half from #3050's third comment. The measurement makes it smaller than that comment says: placement exists, and the gaps are *when* it runs, *how much* one run covers, and the closed-milestone move. It changes none of the files rows 1a and 1b change, so it can be built in parallel with them.
8. **The status view is not work, and a label says so — decided by default; the dry run found it.** The milestone gate kept #2106 out only as a side effect. Today `scripts/status-view.ts` sets no label, and #2106 carries none. Row 1a makes it put a status-view label on its own issue when it publishes, including when it edits the issue that already exists, and it creates the label first, the way `scripts/criterion-label.ts` runs `gh label create --force` for `needs-criterion`, because the repository does not define it yet. That labels #2106 before the wider predicate can admit it: `status-issue.yml` runs `scripts/status-view.ts` from source on every push to main, so row 1a's own merge publishes and labels #2106, while `board-ready.yml` reads the predicate from the published package and sees the change only after a later release and pin bump. If that publish fails, #2106 stays unlabelled, so row 1a's live check holds the release until the label is on it. Its name is a constant beside `STATUS_MARKER`, owned by `lib/board-ready-rule.ts` and imported by `status-view`, because the label is rungate's own artifact and not a consumer's vocabulary. Every candidate builder already reads labels: `Rankable` requires them, and so does the fanout's `Incumbent`. So the one predicate can widen from `{ milestone }` to `{ milestone, labels }` without a new field on any caller. Reading the body would add a field to every candidate builder.
9. **Row 1 is two rows — decided by default; the review found the first draft over the limit.** Row 1a changes the predicate, its callers' types, the status view's label and the writer. Row 1b changes the readers' wording and the guide. Row 1b waits on row 1a, so between the two merges `work-status` and `board-mirror` already follow the new scope, but their advice still reads as the old rule.

## Not decided here

- **Whether `p1-ship-next` and `p2-this-week` should rank anything.** Today they only guard closes. Decision 2 keeps labels out of the tier's order.
- **Whether `needs-criterion` should hold a placed issue out too.** Decision 3 limits the change to the unplaced tier. #3202 shows a placed carrier sits in Ready today. Holding placed work out as well would change SC-2741's scope, so it needs its own issue.
- **The 35 unplaced issues naming criteria from specs that are not on the board.** Rows 1a and 1b bring them into Ready as unplaced work. Giving them phases means opting their specs in with a `board:` block, and that is decided spec by spec.
- **The release and the `rungate@0.8.51` pin bump.** `board-ready.yml`, `board-mirror` and `criterion-label.yml` all run the published CLI. None of the three rows reaches CI until a release carries it. That is release work, so it has no row.
- **Stage H's goal wording in `project-state.json`.** That file is DA-owned (#296), so this ADR states the change as prose for the DA: Stage H's "an issue nothing can rank says so instead of sorting last" now reads as decision 5.
- **The number.** ADR-034 is taken on `w/3146-w1`, which has not merged yet, so this ADR takes 035.

## Criteria

Quoted from their spec lines exactly. Both are in `specs/SPEC-TO-BOARD-PIPELINE-SPEC.md`, `needs: test`, `placement: Phase 7`, and their ids are reserved for this branch in `specs/sc-reservations.json`.

- SC-2831: Ready draws an issue with no milestone when nothing open blocks it, nobody is assigned, and it carries neither `needs-criterion` nor the status-view label `scripts/status-view.ts` puts on its own issue; such an issue ranks after every eligible issue in a placed phase, and among themselves by SC-2741's own keys, more open issues unblocked first and then lowest number; `work-this-next` still ranks first, no other label ranks one, and `board-ready`, `board-mirror` and `work-status` name each such card as unplaced, all reading the one scope predicate in `lib/board-ready-rule.ts` (ADR-035)
- SC-2832: When an issue is opened or edited, `plan-issues --place` places that issue alone: if its body names criteria an opted-in spec places in one phase, it moves into that phase's milestone by the same decider the push to `specs/` runs, and a closed milestone is never a target, so the issue is left where it is and named rather than moved or refused (ADR-035)

## Decomposition

Three rows. Rows 1a and 1b serve SC-2831, and row 1b waits on row 1a. Row 2 shares no file with either. No row sets a milestone. `adr-accepted.yml` files the rows and does not place them (#2895). The `specs-placed.yml` run that this merge fires waits for it, then places them in Phase 7 by their criteria. That run uses the published `--place`, which can move into a closed milestone, but Phase 7 is open.

**Row 1a, how we will know**, from #3050. The fixture board has every placed phase blocked and six unplaced issues, none of them blocking another:

- two blocked
- one expedited
- one labelled `p1-ship-next`
- one with the status-view label
- one with no label

Ready must hold the expedited issue first, then the other eligible ones by number, and never the blocked ones or the status-view one. The `p1-ship-next` issue ranks by its number like the rest. A mutant that restores "placed only" in `inReadyScope` empties Ready on that fixture. A mutant that drops the label check lets the status view in.

A second fixture adds an eligible placed issue, which must rank ahead of every unplaced one, and an unplaced issue that unblocks another, which must rank ahead of an older one that unblocks nothing. The fanout keeps an unplaced incumbent in Ready instead of demoting it, and its `why` names the card as unplaced, never "in a placed phase". An unplaced card it does demote, for `needs-criterion` or the status-view label, is demoted with that reason, not "it has no milestone". The status-view label's name must be declared in exactly one file. Publishing onto an existing, unlabelled status issue, in a repository where the label is not yet defined, creates the label and adds it; a mutant that labels only a newly created status issue leaves that fixture unlabelled, and one that skips creating the label fails the add. On the live repository, after row 1a merges, `gh issue view 2106 --json labels` lists the status-view label, and the release that carries row 1a is cut only once it does.

**Row 1b, how we will know.** On the same fixtures, `work-status`'s START HERE and `board-mirror`'s Ready reading list the unplaced cards as unplaced, in the writer's order. Neither tells a session that Ready never draws them. On the live repository, START HERE must equal what `board-ready --top-up` would move. A mutant that makes `work-status` read the old `{ milestone }` scope drops the unplaced cards from START HERE and turns the first check red, and one that ranks the unplaced tier above placed work turns the order check red.

**Row 2, how we will know.** The scaffolded `criterion-label.yml` runs `plan-issues --place --issue <N> --write` on `issues: [opened, edited]`, for the event's issue only. The fixture places the criterion in a phase whose milestone is closed. `issuePlacement` must return `left` and name the closed milestone, and a mutant that reads closed milestones as open must move the issue. In a fixture where another issue would refuse, the named issue is still placed.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| SC-2831 | Ready admits unplaced work after every placed phase through its one predicate | lib/board-ready-rule.ts, lib/board-ready-fanout.ts, test/board-ready-rule.test.ts, test/board-ready-fanout.test.ts, scripts/board-ready.ts, scripts/status-view.ts, test/status-view.test.ts | — | — |
| SC-2831 | work-status and board-mirror name the unplaced cards Ready holds | scripts/work-status.ts, test/work-status.test.ts, scripts/board-mirror.ts, docs/guides/HOW-WORK-FLOWS.md | — | Ready admits unplaced work after every placed phase through its one predicate |
| SC-2832 | An issue is placed from its criterion when it is opened or edited | lib/scaffold/criterion-label-workflow.ts, .github/workflows/criterion-label.yml, test/criterion-label-workflow.test.ts, lib/issue-repair.ts, scripts/plan-issues.ts, test/plan-issues.test.ts | — | — |
