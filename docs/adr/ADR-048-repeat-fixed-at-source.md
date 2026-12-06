---
doc-type: adr
status: accepted
created: 2026-12-06
updated: 2026-12-06
---

# ADR-048 — A repeat is fixed once, at its source (Engine Phase 11)

## Status

**Accepted on merge, 2026-12-06** (`status: accepted` is set in this pull request, as alignment-process step 2 has the author do, because `closing-references` refuses a plan on a `proposed` ADR; Jason's merge is the decision). He asked for this phase ("Plan rungate's next phase", agent-workbench #606 issuecomment-7457380396) and answered its four shape questions in the helm's /decide box (#606 issuecomment-7459342886, -7459343173, -7459343435, -7459343696). On this pull request he accepts, edits or drops each of the seven criterion texts below: an edit is a change to the spec line and to its quote in Criteria, and a drop removes the line, its row here and its reservation. Filed as #3913, which this pull request closes.

## Context

Five failure classes recur across the fleet, and each is closed today only by a hand edit, a hand reply or a hand placement. The measured draft is agent-workbench #606 issuecomment-7459031090, read at rungate `origin/main` `f3f94c650`. It serves Claim 7 (no person or agent placed it) first, Claim 4 (*could not measure* never reads as *nothing wrong*) for class 1's printed inherited reading, and Claim 3 (a bad ship is stopped, not described) for classes 3 and 4.

| # | Class | Measured | Root cause | Fix at the source |
|---|---|---|---|---|
| 1 | **Shared red**: a pull request's required `test` goes red on a reading its diff did not cause | 310 of 432 commits on main in 7 days touched an ADR-042 Decision 4 path (`git log origin/main --since 2026-11-29T14:00Z` against `BOARD_PIPELINE_PREFIXES` and `_FILES`, `lib/stage-ladder.ts`), 255 of them `specs/` alone, so those pull requests still ran the 11 live-board items. PRs #3882 and #3910 went red on one filing (#3909 issuecomment-7458275989). Main: 822 red minutes in 7 days (agent-workbench #607 issuecomment-7457240469) | The verdict depends on state outside the pull request's tree: the live board on 72% of them, the npm registry on every one (`test/distribution-standing.test.ts`). Nothing tells a shortness the pull request caused from one it inherited | SC-2850, SC-2851 |
| 2 | **Near-miss declaration**: "Serves no criterion" in another letter case reads as naming nothing | #3825, #3837 (recorded in #3847) and #3909, each needing a hand edit; #3909 left board-conformance's live `criteria-named` reading at 30 of 31 for about 20 minutes | `criterionAnswer` in `lib/board-mirror.ts` accepts only the exact lowercase literal (SC-2609). #3847 added a hint to the refusal (`nearMissDeclaration`) and nothing else | SC-2852 |
| 3 | **Re-posted finding**: a blocking finding opens a new thread every round | PR #3882: 7 AI-review rounds, 38 finding posts, one cited line posted 3 more times after the reply "Intentional: split to #3909". LOOP lines: 48 on 23 PRs from 2026-12-04 08:20Z to 12-05 19:14Z | `carryKey` in `lib/ai-review-rounds.ts` includes the reviewer's summary, which is reworded every round, so a repeat at the same place is a new thread and ADR-045 then asks for a new reply | CRC-N8 |
| 4 | **Every thread holds the merge** until someone types a reply, even after the cited code was fixed | The top friction theme: 13 of 190 lines (2026-12-04 12:15Z to 12-06 01:00Z) | `ai-review-answered` (ADR-045 Decision 2) reads each thread through `findingsUnanswered` and counts only a typed reply | CRC-B18 |
| 5 | **Ready placed by hand** | 16 STARVED lines from 2026-12-04 to 12-06; 5 `needs: run` successors in 4 days held or blocked by hand (#3911); 3 starvations in 2 days (#3912) | Before #3914 and #3918 merged (both on 2026-12-06, after this ADR was drafted), Ready decided depth and startability from throughput and labels only: `readyCap()` gave a slow repository depth 1 however many workers it runs, and `planSuccessors()` filed a `needs: run` successor as startable work | SC-2853 (#3911), SC-2854 (#3912) |

`re-file-rate` stands at 22.4% (68 of 303, target under 25%). That is an outcome reading for the phase to report, not a target it sets.

## Decision

Each class is fixed once, in the code that produces it. After every row below ships: a short live-board item is re-read at the merge base and a pull request fails only when main reads met (SC-2850), every case that reads outside the tree is on one declared list that a no-network job enforces (SC-2851), one decider reads a "serves no criterion" line in any letter case (SC-2852), a `needs: run` successor never enters Ready as startable (SC-2853), Ready's depth has a floor (SC-2854), a re-raised finding is a reply on its thread (CRC-N8), and a thread whose cited text is gone is answered by the commit that removed it (CRC-B18).

The engine criteria are `### Phase 11 — a repeat is fixed once, at its source` in `specs/SPEC-TO-BOARD-PIPELINE-SPEC.md`; the review criteria go in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`'s Phase 1 and Phase 4.

## Decisions

1. **Placement: a new Engine Phase 11, plus rows in Convergence Phases 1 and 4 — Jason, 2026-12-06 (#606 issuecomment-7459342886).** SC-2850..SC-2854 are `placement: Phase 11`. CRC-N8 is in Phase 1 and CRC-B18 in Phase 4. The sentence "Strictly last" under Phase 10 is reworded to say Phase 10 is the last phase that builds the engine and Phase 11 builds none of it. The helm's working title is already the name of Convergence Phase 1, so the Engine phase carries the longer name.
2. **SC-2852: an issue declares it serves no criterion when its title or body contains the words `serves no criterion`, in any letter case — wording chosen by the audit Jason delegated it to (#3913 issuecomment-7464779088; delegation #3913 issuecomment-7464749876); the principle is Jason's, 2026-12-06 (#606 issuecomment-7459343173).** It amends SC-2609, whose literal stays the spelling the tools write; the reading widens only by letter case, and position and punctuation never mattered, so every declaration the tools write today still counts. Any other spelling still answers nothing, and `nearMissDeclaration` names it.
3. **CRC-B18: a thread whose cited line text is gone at the head is answered by the commit that removed it — Jason, 2026-12-06 (#606 issuecomment-7459343435).** It amends ADR-045 Decision 2, which counts only a typed reply. A thread whose text still stands, or a head whose files cannot be read, stays unanswered, so an unmeasured read never counts as an answer.
4. **Order: Engine Phase 11 gets a due date, so Ready ranks it ahead of Engine Phase 7's setup rows (#3899-#3906) — Jason, 2026-12-06 (#606 issuecomment-7459343696).** ADR-021 Decision 7: Ready ranks the earliest-due milestone first and undated ones after. Phase 7 is undated, so any date ranks Phase 11 first. The due date is an edit on the milestone page once `adr-accepted` has created the milestone, made by the DA; the helm's `work-this-next` label on #3913 comes off then.
5. **#3911 and #3912 are cited, not re-filed — decided by default, reply to reverse.** They serve SC-2853 and SC-2854 and have no row. Both merged and closed before this ADR: #3912 by PR #3914 (`board.readyFloor`) and #3911 by PR #3918 (the `needs-run` label), so those two pull requests are the evidence for SC-2854 and SC-2853. The two criteria stay unticked here, because no test names their ids yet: ticking is the proving test's act (`sync-sc-status`), not this ADR's. The DA edits each closed issue's last line from "It serves no criterion" to name its id only if the tracker still needs it for the placement reading.
6. **Setup does not write `board.readyFloor` — decided by default, reply to reverse.** #3912's last sentence ("Scaffold writes `board.readyFloor` from the setup's worker count") conflicts with ADR-047 Decision 6, under which setup reads nothing of the fleet half, workers included. `lib/scaffold` has no `readyFloor` today (checked 2026-12-06), so the floor stays a key a person or the fleet sets, and SC-2854 asks for nothing more.
7. **SC-2853 amends SC-2845's `board.holdLabels` default to add `needs-run` — decided by default, reply to reverse.** SC-2845's own line is left as ADR-047 wrote it; SC-2853's text names the amended default, and the DA folds the two when SC-2845 is ticked.
7. **Rows 5 and 6 wait on a release.** The generated review jobs run `bunx rungate@<pinned>`, so a change to `lib/` takes effect only when the pin moves (CRC-N4's placement note records the same). The release is covered by Jason's standing approval of 2026-12-03 (#3368 issuecomment-7365789465).

## Not decided here

- **Fleet-side repeats** live in `~/.claude/coordinator` (agent-workbench), not here: quota stalls, orphan PRs, the `pr-watch` friction themes, `handoff-cost` and `asks-recorded`.
- **Merge skew** (base behind by 1-2 commits): CRC-F1 is contested and PROTECT-1 refuses `strict`. One rungate red in the window (#1552).
- **Load-sensitive timeouts and a slow census**, and **the census missing tests that pin a file's content** (one issue on `scripts/census-routing.ts`, not a row).
- **CRC-N2 (#3693) and CRC-N6 (#3745)** stay held.
- **In flight elsewhere:** the filing-cap work (#3881, #3909, PR #3882) and ADR-047's setup rows (#3899-#3906).
- **Not measured, and left to the row that needs it:** how #3909 got past the filing gate (the gate calls `criterionAnswer`; the finding ledger has no row for it, and whether the criteria reading was UNMEASURED is unread); LOOP coverage after 2026-12-05 19:14Z; how many of the 13 friction lines CRC-B18 would remove (its pull request measures that on the last 7 days of threads); whether refusing network access works for `bun test` and `gh` in CI (row 2 chooses and tests the mechanism); whose account owns `RUNGATE_PROJECT_TOKEN`.
- SUCCESS.md's claims table is not updated here. That is the DA's job.

## Criteria

- SC-2850: When a live-board done item reads short in a pull request's required `test`, the run reads the same item again against the merge base's tree in the same job, and the pull request fails only when the merge base reads met; an item short at both is printed `INHERITED: short on main too` with both readings and the board-live-readings issue named, and does not fail the case; a merge-base reading that cannot be taken fails the case as today (ADR-048) (behavioral)
- SC-2851: Every case in the required `test` whose verdict reads a source outside the tree (the GitHub API, the npm registry) is named in one declared list; a pull request's or push's required `test` runs a declared case only under SC-2850's merge-base rule, and otherwise it runs in `release.yml` or as a reading on main; the SC-823 registry cases are on the list; and a non-required CI job runs the suite with network access refused and goes red naming every case whose verdict changes that the list does not name (ADR-048) (behavioral)
- SC-2852: An issue declares it serves no criterion when its title or body contains the words `serves no criterion`, in any letter case; the words with any other spelling still answer nothing and are named by `nearMissDeclaration`, and the label, `criteria-named` and `closing-references` read that one decider (ADR-048; amends SC-2609's exact-literal rule) (behavioral)
- SC-2853: A criterion successor whose criterion is `needs: run` is filed with the `needs-run` label, and rungate's config and scaffold's default `board.holdLabels` both name `needs-run` (this amends SC-2845's default to `helm-hold, ready-for-human, needs-info, needs-run`), so it never enters Ready as startable; a successor of any other `needs` kind carries no label (#3911, ADR-048) (behavioral)
- SC-2854: Ready's depth is the larger of `readyCap`'s throughput cap and `board.readyFloor` when that key is set; with the key unset, depth is today's and board-ready prints one `UNSET: board.readyFloor` line, as the other unset board keys print (#3912, ADR-048) (behavioral)
- CRC-N8: A blocking finding raised again at a place an earlier round's thread already holds (the same file and the same cited line text, whatever the reviewer's wording) is re-reported as a reply on that thread naming the round and head, never as a new thread, so a finding that blocks N rounds is one thread; a finding at a place no thread holds opens one (2026-12-06, ADR-048) (behavioral)
- CRC-B18: `ai-review-answered` counts a finding thread as answered when the line text it cites is gone from that file at the head, and names the commit that removed it in the status description; a thread whose cited text still stands needs a reply as before, and a head whose files cannot be read leaves the thread unanswered (2026-12-06, ADR-048; amends ADR-045 Decision 2) (behavioral)

## Decomposition

Six rows, ordered by dependency. Rows 2 and 3 serve the same criterion, so row 3 waits on row 2 by its Outcome. Rows 1 and 2 share `lib/live-board-items.ts`, so the claim registry runs them one after the other. No row names more than 6 files. #3911 (SC-2853) and #3912 (SC-2854) are already merged and have no row (Decisions 5 and 6). Functions each row changes: row 1 `rereadShort` and `readLiveBoardDiff` in `lib/stage-ladder.ts` and `decideLiveBoard` in `lib/live-board-items.ts`; row 2 a new `lib/live-sources.ts`, the generator in `lib/scaffold/managed-workflow.ts` (so `ci.yml` is regenerated, never hand-edited) and `LIVE_BOARD_ITEM_IDS`; row 3 the SC-823 cases in `test/distribution-standing.test.ts` and `distributionViolations`; row 4 `criterionAnswer` and `nearMissDeclaration` in `lib/board-mirror.ts`, the near-miss line in `lib/closing-reference-audit.ts` and `noCriterionReason` in `lib/issue-filing-gate.ts`; row 5 `carryKey`, `anchorOnlyKey` and `suppressRepeats` in `lib/ai-review-rounds.ts`, `postReviewThreads` and `aiReviewSuppressionGate`; row 6 `readThreads` and `main` in `scripts/ai-review-answered.ts` and `findingsUnanswered` in `lib/scaffold/ai-review-findings.ts`.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| SC-2850 | A short live-board item is re-read at the merge base and passes as INHERITED when main is short too | lib/stage-ladder.ts, lib/live-board-items.ts, test/stage-ladder.test.ts, test/live-board-diff-decision.test.ts, specs/SPEC-TO-BOARD-PIPELINE-SPEC.md | — | — |
| SC-2851 | The required test's live cases are one declared list and a no-network job names an undeclared one | lib/live-sources.ts, lib/live-board-items.ts, lib/scaffold/managed-workflow.ts, .github/workflows/ci.yml, test/live-sources.test.ts, specs/SPEC-TO-BOARD-PIPELINE-SPEC.md | — | SC-2850 |
| SC-2851 | The registry readings leave pull request and push runs and run in release.yml | test/distribution-standing.test.ts, lib/distribution-standing.ts, lib/live-sources.ts, .github/workflows/release.yml, test/live-sources.test.ts | — | The required test's live cases are one declared list and a no-network job names an undeclared one |
| SC-2852 | criterionAnswer reads the words serves no criterion in any letter case anywhere in title or body as a declaration | lib/board-mirror.ts, lib/closing-reference-audit.ts, lib/issue-filing-gate.ts, test/board-mirror.test.ts, test/closing-reference-audit.test.ts, specs/SPEC-TO-BOARD-PIPELINE-SPEC.md | — | — |
| CRC-N8 | A blocking finding raised again at a held place is a reply on its thread and never a new thread | lib/ai-review-rounds.ts, lib/ai-review-threads.ts, lib/ai-review-suppression.ts, test/ai-review-threads.test.ts, test/ai-review-carry-forward.test.ts, specs/CODE-REVIEW-CONVERGENCE-SPEC.md | — | — |
| CRC-B18 | ai-review-answered counts a thread whose cited text is gone at the head as answered by that commit | scripts/ai-review-answered.ts, lib/scaffold/ai-review-findings.ts, lib/scaffold/ai-review-answered-workflow.ts, test/ai-review-answered.test.ts, specs/CODE-REVIEW-CONVERGENCE-SPEC.md | — | — |

## Exit conditions

Each is observed, beside the state that must not read as a pass.

| Observed | Must NOT read as a pass |
|---|---|
| An open pull request that touches `specs/` while main's live reading is short prints `INHERITED` and stays green | A pull request that adds a criterion no issue covers going green: it must still go red on criterion-coverage |
| The no-network job runs on main and names zero undeclared cases | A job that refused nothing: a planted registry read outside the list must turn it red |
| The next `needs: run` successor is filed with `needs-run` and stays out of Ready | A `needs: test` successor also held |
| After the release that carries CRC-N8, a finding that blocks 3 or more rounds is one thread with N reports | A second round that posts nothing: a different-place finding in that round must still open a new thread |
| Over 7 days: no SHARED-RED line caused by a live reading, and the friction themes "advisory review threads block merge" and "ai-review re-raises answered finding" add no new lines | A quiet week with no lanes running |
