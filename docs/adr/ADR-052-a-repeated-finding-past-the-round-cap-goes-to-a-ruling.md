---
doc-type: adr
status: accepted
created: 2026-12-11
updated: 2026-12-15
---

# ADR-052 — A repeated finding past the round cap goes to a ruling

## Status

**Accepted, 2026-12-12.** Jason accepted all six Decisions as written on PR #4402: "Accept all six (Recommended)" (https://github.com/hornjason/rungate/pull/4402#issuecomment-7639452091), with Decision 4's account question answered "no separate account now". He merges it. Proposed 2026-12-11. Written by worker rg-w502 on #4400, from his answer of 2026-12-11 (D1, option A, https://github.com/hornjason/agent-workbench/issues/741#issuecomment-7628260372): "Past the 3-round cap, a finding that repeats on unchanged code goes to Ops or the Decisions agent instead of Jason (an ADR, his to merge)."

`status: proposed` was the hold: `closing-references` refuses an ADR that carries a plan and still says `proposed`. Jason has now decided the defaults below, so the author set `accepted`; he merges (alignment-process step 2).

**Amendment A — proposed, 2026-12-15, until Jason answers.** Written by worker nuc-w330 on #4715, from Jason's answer of 2026-12-15, "Yes, file it (Recommended)" (https://github.com/hornjason/agent-workbench/issues/741#issuecomment-7743654607). Decisions A1 to A7 below are each proposed: Jason accepts, edits or drops each on the pull request, and merging it with an edit or a drop is the answer. The front matter stays `accepted` because Decisions 1 to 6 are accepted and `closing-references` refuses a proposed ADR that carries a plan; the Amendment's Decomposition rows are placed when he merges, as the `grew` case of `adrPlacement` (`lib/issue-decomposition.ts`) reads a line added to an accepted ADR's table. A dropped Decision means its row is deleted from the table in the same edit, and until he merges, Decisions 1 and 5 stand as written.

## Context

Claim 3 of SUCCESS.md is "A bad ship is stopped, not described." Today a blocking finding that keeps repeating past the cap on code nobody changed leaves Jason two moves: let it hold the pull request, or merge past every check by hand.

**The evidence at the ask.** From 5 to 11 December, 22.5% of rungate pull requests took 5 or more AI-review runs, against 3.3% on fleetglass, and 97 pull requests looped on a repeated blocking finding (the sweep's LOOP lines), as read in agent-workbench #741. One live case: fleetglass PR #783 spent its last rounds blocked at line 2187 of `plugins/fleetglass/src/coordinator/dispatch.ts` and landed only by an admin merge, on a point the Decisions agent had split to fleetglass #795. It stayed blocked because #795 quotes other lines of that file, so the split route's exact `file:line` condition never held.

(This document cites code by symbol, not by line number: `test/line-citation-ratchet.test.ts` allows a document absent from `.claude/line-citation-ratchet.json` no `path:NNN` citation, and a line number decays. The file:line pairs read at cc56eb871 are on #4400.)

**Two different things are called "the 3-round cap"**, read at cc56eb871:

1. **The workflow's review-round budget.** `AI_REVIEW_ROUND_CAP = 3` in `lib/ai-review-rounds.ts`, and round 4 is the first capped round (the same file). The workflow sets `round_budget=3` and `round_budget_spent` above round 3. It changes what the reviewer looks for; its prompt says the cap "CHANGES NOTHING ABOUT WHAT BLOCKS (#1241)". CRC-N1 in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` states the cap: after three rounds the reviewer asks the author to step back.
2. **AGENTS.md rule 5** (`AGENTS.md`, Hard Constraints): "At the third review round, stop repairing and re-scope." The fleetglass sweep enforces it per finding: when the same blocking finding has been raised 3 rounds running, the shepherd stops and posts `Decision needed:` for the Decisions agent (the LOOP line in `plugins/fleetglass/src/steward/fleet-status.ts`, hornjason/fleetglass at 0aed99d).

The helm's "past the 3-round cap, a finding that repeats" is per finding, so it means (2). **The trigger is therefore: the same blocking finding raised on 3 rounds running (rule 5, as the LOOP line counts it), on code unchanged since the round that first raised it.** The workflow budget (1) is not the trigger, because it never changes what blocks.

**The two existing routes, and why neither fits:**

- **The waiver** (`lib/ai-review-waiver.ts`, its header; Jason's rule of 2026-12-09, #4121; built by #4316, wired by #4187). The `ai-review-override` label waives a BLOCKED read only for moving goalposts: the last 3 rounds blocked on one function with a different finding each round. Condition b (in `lib/ai-review-waiver.ts`) refuses a repeat: "a repeat ... is a known bug and not a moved goalpost". Its repeat key is the file plus the normalised text of the cited line, read at the commit the reviewer read. Kinds are limited to `AI_REVIEW_WAIVABLE_KINDS`, and widening that list is Jason's call. Condition d: the label must be applied by an allow-listed account; `scripts/ai-review-waiver.ts` defaults that list to the repository owner, and the workflow feeds it from `vars.RUNGATE_AI_REVIEW_WAIVER_ACTORS`. At most 2 waivers in 24 hours (`AI_REVIEW_WAIVER_DAILY_CAP`). A waiver covers the ai-review check only, and `verify-merge-ref` refuses to pin a labelled pull request, so it never auto-merges (the CRC-F6 entries in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`).
- **The split route** (#3891). A finding stops blocking, though it is still reported, when four things hold: its own thread holds a `split to #N` reply from the pipeline account, #N is an open issue, #N was opened by that account, and #N's body quotes the finding's exact `file:line`. It blocks again when #N closes. A ruling that splits a finding to an issue quoting nearby lines does not satisfy it.

**Accounts.** The Decisions agent posts its rulings as `rungate-bot` (fleetglass#630 issuecomment-7604525233), the same account lanes reply with. Lanes also reply as `hornjason`, the repository owner (CRC-M6 entry in the spec). So an allow-list of accounts cannot tell the Decisions agent from the shepherd it rules on, and the owner default cannot tell Jason from a lane.

**The ledger forgets.** The PR ledger keeps a bounded window of rounds and evicts by body size: fleetglass PR #783's ledger held 1 round entry and recorded 10 evicted. The round that first raised a finding may survive only on its CRC-N8 thread, whose replies name each round and head (CRC-N8 in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`).

**Numbering.** `docs/adr/` ended at ADR-051 at cc56eb871 and no open pull request adds an ADR, so this is ADR-052. `.github/CODEOWNERS` gives `/docs/adr/` to Jason (#3369, `test/codeowners-adr.test.ts`), and AGENTS.md rule 9 step 2 says he merges an ADR.

## Decision

A blocking finding that meets the trigger goes to a Decisions ruling instead of a hand merge. The ai-review verdict is still read, the Decisions agent rules, and the ruling is recorded with a successor issue. In scope: the finding keeps blocking and the shepherd re-scopes per rule 5. Out of scope: Ops files a successor quoting the finding's `file:line`, and the finding is waived on that pull request only, through the existing `ai-review-override` waiver with one new condition that replaces condition b's refusal for findings that meet the trigger. Nothing else about the waiver loosens.

## Decisions

Each is a proposed default. Jason accepts, edits or drops it on the pull request.

1. **What "unchanged" is measured against — proposed.** The finding's repeat key (file plus normalised cited-line text, the key waiver condition b and CRC-N8 already use) is the same in the raising round and the current round, and the diff between the two reviewed commits has no hunk inside the cited line's enclosing function (`functionAt` in `lib/ai-review-waiver.ts`). The raising commit is read from the ledger, or from the CRC-N8 thread when the ledger has evicted it. A commit that cannot be read, or a line in no function, refuses UNMEASURED. **Other candidates for Jason to choose from:** (a) the cited lines' blame, which reads "unchanged" as no commit touching those lines since the raising round; (b) the diff hunk alone, without the function span, the same reading in diff form. Both are looser than the function span: an edit two lines above the cited line that changes what it means leaves the cited line "unchanged" and lifts the hold. *Amendment A1 proposes to widen this reading for the land route.*
2. **Who rules, and what a ruling produces — proposed.** The shepherd posts `Decision needed:` as it does today, and the Decisions agent rules. An in-scope ruling keeps the finding blocking, and the shepherd re-scopes per rule 5. An out-of-scope ruling has Ops file a successor issue that quotes the finding's `file:line`, and waives that finding on this pull request only.
3. **Which route carries the waiver — proposed.** The `ai-review-override` waiver, with a repeat condition that replaces condition b's refusal for findings that meet the trigger. **Alternative to record:** the split route (#3891) with its exact-quote condition relaxed to the unchanged-code reading. It is the smaller change to the gate's reading but it leaves the finding "still reported" under a reply nobody can tell from the shepherd's, and it blocks again when #N closes, so a ruling that carries a successor loses the waiver the moment the successor ships.
4. **Who may apply it — accepted; no separate account now (Jason, 2026-12-12).** The account overlap above means `RUNGATE_AI_REVIEW_WAIVER_ACTORS` alone cannot prove the Decisions agent ruled. The waiver comment must link a Decisions ruling comment on the pull request's issue, and the waiver script checks that link. Jason answered the account question "no separate account now": the Decisions agent keeps posting as `rungate-bot`, and the link check stands in for an allow-list.
5. **Limits — proposed.** The route shares the 2-in-24-hours cap, keeps `AI_REVIEW_WAIVABLE_KINDS` unchanged (Jason widens it), covers the ai-review check only, never auto-merges (CRC-F6), and leaves `test` required. *Amendment A4 proposes one exception to "never auto-merges".*
6. **What stays Jason's — proposed.** Widening kinds, raising the daily cap, and any finding of `critical` severity.

## Amendment A — land over main's own code (proposed, 2026-12-15)

**Why.** Claim 3 of SUCCESS.md is "A bad ship is stopped, not described." A pull request whose only blocking findings sit in main's old code, which it did not change, still lands only by the owner's admin merge: Decision 1's function span loses the route when the diff edits anywhere in the cited line's enclosing function, and Decision 5 never auto-merges a labelled pull request. On 2026-12-15 rungate PR #4666 and asaCommandCenter PR #2981 both landed by an admin merge after Ops's pre-merge run read PASS on that day's main. Jason's question was: let the bot land a pull request over a red AI review when every blocking finding is in main's old, unchanged code, including inside a function the pull request touches, by extending this waiver, so the owner no longer runs an admin merge each time. He answered yes (the comment cited in Status). **The risk he accepted:** a finding wrongly called main's code. **The guard he named:** the Decisions ruling plus Ops's pre-merge run on today's main.

Nothing here loosens the waiver for any other pull request: a waiver that does not meet A2 and A3 behaves as Decisions 1 to 6 say.

**A1. Unchanged, widened — proposed.** For the land route only, a blocking finding counts as main's code when the cited line is the same line of the same file at the pull request's merge base on main and at its head: the diff between them maps the head's cited line to a merge-base line (the line is a context line of a hunk, or outside every hunk, shifted by the hunks above it), and the two lines' normalised text, the one the repeat key already uses, is equal. A line the diff adds does not count even when its text equals some line at the base. This holds when the diff edits the enclosing function, so `functionAt` no longer decides this route; it still decides Decision 1's route. **The risk, recorded:** a pull request can change what an untouched line does by editing code around it, and a finding about that line is then read as main's. The guard against that is A2's ruling and A3's run, which exercise the head; this reading does not. A file or line that cannot be read at the merge base or at the head, a file absent at the merge base, and a line the diff cannot map refuse UNMEASURED, as Decision 1 does today. *Alternative for Jason to choose:* keep the function span and add the line comparison beside it, a narrower widening that keeps refusing a pull request editing the cited line's own function.

**A2. Every finding, not some — proposed.** The land route applies only when every blocking finding on the head meets A1 and carries a Decisions ruling link that Decision 4's check accepts (a ruling on the pull request's issue that calls the finding out of scope and names a successor issue quoting its `file:line`). One finding in changed code, or one finding without a ruling, keeps the whole pull request blocked: there is no landing over some findings. The waiver comment is one waiver for the 2-in-24-hours cap, as today.

**A3. The guard: Ops's pre-merge run — proposed.** The pipeline may land the pull request only when the latest Ops comment on it records a pass of the repository's full test command on the head merged into main, in a form a script reads:

```
ops pre-merge: PASS
head: <40-hex sha of the pull request head>
main: <40-hex sha of main's tip the head was merged into>
command: <the repository's full test command>
pass: <N> fail: 0
```

The reader refuses a comment whose opener line is not exactly `ops pre-merge: PASS` on its first line, whose `head` is not the pull request's current head (a push voids it), whose `main` is not main's current tip when the merge is armed, whose `fail` is not 0, or whose `pass` is missing or 0; a newer Ops comment replaces an older one, so a run re-taken over a moved main is a new comment. Ops posts it as `rungate-bot`, the account the Decisions agent and the lanes use (Context, Accounts), so the author cannot tell Ops from a lane and the reader checks the form, not the author; the label's allow-listed applier (Decision 4's `RUNGATE_AI_REVIEW_WAIVER_ACTORS`) is what stands behind it, and no separate account is proposed, as Jason answered for Decision 4. **Main moving between arming and merge** is not read by the pipeline: the arm-time check holds only at the moment of arming. Whether the repository's branch protection requires a branch to be up to date before merging, which would put a pull request behind a moved main and void its comment, was not read here (the bot's token cannot read the protection setting, HTTP 404): UNMEASURED, and Decomposition row 4 reads it before relying on it. If it is off, the ADR's proposed fallback is that the workflow's last step, which already reads auto-merge, also reads main's tip on each run and fails the review when the comment's `main` has moved.

**A4. Decision 5 and CRC-F6 change for this route only — proposed.** `verify-merge-ref` pins a pull request labelled `ai-review-override` only when A2 and A3 hold; every other labelled pull request still prints `WAIVED_REVIEW` and no sha, and `--by-hand` stays as it is. The review job's last step that fails an armed waived review exempts the pull request A2 and A3 clear, and no other. `test` stays required. The 2-in-24-hours cap, `AI_REVIEW_WAIVABLE_KINDS` and the `critical` exclusion are unchanged unless Jason widens them.

**A5. The trigger — proposed.** The trigger stays: the same blocking finding raised on 3 rounds running (AGENTS.md rule 5), with the same repeat key. A Decisions ruling is not asked at the first round a finding sits in main's code. **Alternative for Jason to choose:** ask at the first round the finding is main's code, which shortens the wait to a first review round and removes the signal that the finding is a loop and not a one-off.

**A6. Criteria — proposed.** The text below is for Jason to accept, edit or drop; it is not in the spec and not quoted under `## Criteria`, because that section must equal the spec's lines (`adrPlanAgreementViolations`, `lib/adr-plan-agreement.ts`). On acceptance the worker doing row 1 of the Amendment's plan edits CRC-N9's spec line to the amended text and adds the new criterion with `bun scripts/create-sc.ts`, and the ADR's `## Criteria` quote is changed in that same pull request.

- Amended CRC-N9: A blocking finding raised on 3 rounds running, at a cited line that is main's code, is waived on that pull request only, through the `ai-review-override` route, when the waiver comment links a Decisions ruling on the pull request's issue that calls the finding out of scope and names a successor issue quoting its `file:line`; a cited line is main's code when the diff between the raising commit and the current head does not touch its enclosing function, or when the line is the same line of the same file, with the same text, at the pull request's merge base and at its head; an unreadable commit or line, a line the diff cannot map, a kind outside `AI_REVIEW_WAIVABLE_KINDS`, a `critical` finding or a third waiver in 24 hours refuses the waiver, and `test` stays required (behavioral)
- Amended CRC-F6: arming auto-merge on a pull request labelled `ai-review-override` is refused at arming time (`verify-merge-ref`), unless every blocking finding on its head is main's code under the amended CRC-N9 with a ruling link and the latest Ops pre-merge comment records a pass of the full test command on the head merged into main's current tip; a run that finds auto-merge armed on any other waived review says so under its own title
- New, proposed id CRC-N10: the Ops pre-merge comment is read as data: a comment whose opener, `head`, `main`, `fail` or `pass` fails A3's reading is refused with the field named, and a comment whose `head` or `main` is stale is never a pass (behavioral)

**A7. Decomposition — proposed.** Four rows, one per code change, each with its test file, added to the table below, none touching more than three files. Each is filed under CRC-N9, the criterion that exists in a spec today; rows 2 to 4 are blocked by the one before so that the reading lands before the pin that depends on it. The amended CRC-F6 text and CRC-N10 get their spec lines in the pull request that lands row 1.

## Not decided here

- A separate account for the Decisions agent, and a change to `RUNGATE_AI_REVIEW_WAIVER_ACTORS` with it (Decision 4: not now).
- The fleetglass side. The LOOP line and the shepherd's `Decision needed:` already exist there (Context); this ADR changes the gate in this repository only, and a consumer takes it with a release and a re-scaffold.
- The `AI_REVIEW_WAIVABLE_KINDS` list and the daily cap. Both stay as they are.

## Criteria

- CRC-N9: A blocking finding raised on 3 rounds running, at a cited line whose enclosing function the diff between the raising commit and the current head does not touch, is waived on that pull request only, through the `ai-review-override` route, when the waiver comment links a Decisions ruling on the pull request's issue that calls the finding out of scope and names a successor issue quoting its `file:line`; an unreadable commit, a cited line in no function, a kind outside `AI_REVIEW_WAIVABLE_KINDS`, a `critical` finding or a third waiver in 24 hours refuses the waiver, and `test` stays required (2026-12-11, ADR-052) (behavioral)

## Decomposition

Three rows. The first changes the waiver's decision, the second makes the script check the ruling link, the third wires the ruling link into the generated workflow (`lib/scaffold/ai-review-step.ts`, which writes `.github/workflows/ai-review.yml`). The pull request that lands this ADR closes #4400, the issue it was filed under (AGENTS.md rule 9, step 1 exemption), and does not complete CRC-N9. The criterion text is Jason's to accept, edit or drop.

Amendment A adds four rows (A7), the last four below: the waiver's merge-base reading, the Ops comment reader (a new file), `verify-merge-ref`'s pin rule, and the generated workflow's last step. The pull request that lands Amendment A closes #4715, the issue it was filed under (the same step 1 exemption), and does not complete CRC-N9.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-N9 | CRC-N9: the waiver lets a finding repeated on unchanged code through when a ruling is linked | lib/ai-review-waiver.ts, test/ai-review-waiver.test.ts | — | — |
| CRC-N9 | CRC-N9: the waiver script checks the linked Decisions ruling and the successor issue | scripts/ai-review-waiver.ts, test/ai-review-waiver.test.ts | — | CRC-N9: the waiver lets a finding repeated on unchanged code through when a ruling is linked |
| CRC-N9 | CRC-N9: the generated workflow passes the ruling link to the waiver script | lib/scaffold/ai-review-step.ts, .github/workflows/ai-review.yml, test/ai-review-waiver.test.ts | — | CRC-N9: the waiver script checks the linked Decisions ruling and the successor issue |
| CRC-N9 | CRC-N9: the waiver reads a finding as main's code when the cited line is the same at the merge base and at the head | lib/ai-review-waiver.ts, test/ai-review-waiver.test.ts | — | — |
| CRC-N9 | CRC-N9: a reader parses the Ops pre-merge comment and refuses a stale or malformed one | lib/ai-review-premerge-run.ts, test/ai-review-premerge-run.test.ts | — | CRC-N9: the waiver reads a finding as main's code when the cited line is the same at the merge base and at the head |
| CRC-N9 | CRC-N9: verify-merge-ref pins a labelled pull request when every finding is main's code with a ruling and the Ops comment is fresh | scripts/verify-merge-ref.ts, test/verify-merge-ref.test.ts | — | CRC-N9: a reader parses the Ops pre-merge comment and refuses a stale or malformed one |
| CRC-N9 | CRC-N9: the generated workflow exempts only that pull request from the armed-waiver failure and reads main's tip | lib/scaffold/ai-review-step.ts, .github/workflows/ai-review.yml, test/ai-review-waiver-disarm.test.ts | — | CRC-N9: verify-merge-ref pins a labelled pull request when every finding is main's code with a ruling and the Ops comment is fresh |
