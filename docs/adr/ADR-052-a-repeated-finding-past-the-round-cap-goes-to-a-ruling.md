---
doc-type: adr
status: accepted
created: 2026-12-11
updated: 2026-12-12
---

# ADR-052 — A repeated finding past the round cap goes to a ruling

## Status

**Accepted, 2026-12-12.** Jason accepted all six Decisions as written on PR #4402: "Accept all six (Recommended)" (https://github.com/hornjason/rungate/pull/4402#issuecomment-7639452091), with Decision 4's account question answered "no separate account now". He merges it. Proposed 2026-12-11. Written by worker rg-w502 on #4400, from his answer of 2026-12-11 (D1, option A, https://github.com/hornjason/agent-workbench/issues/741#issuecomment-7628260372): "Past the 3-round cap, a finding that repeats on unchanged code goes to Ops or the Decisions agent instead of Jason (an ADR, his to merge)."

`status: proposed` was the hold: `closing-references` refuses an ADR that carries a plan and still says `proposed`. Jason has now decided the defaults below, so the author set `accepted`; he merges (alignment-process step 2).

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

1. **What "unchanged" is measured against — proposed.** The finding's repeat key (file plus normalised cited-line text, the key waiver condition b and CRC-N8 already use) is the same in the raising round and the current round, and the diff between the two reviewed commits has no hunk inside the cited line's enclosing function (`functionAt` in `lib/ai-review-waiver.ts`). The raising commit is read from the ledger, or from the CRC-N8 thread when the ledger has evicted it. A commit that cannot be read, or a line in no function, refuses UNMEASURED. **Other candidates for Jason to choose from:** (a) the cited lines' blame, which reads "unchanged" as no commit touching those lines since the raising round; (b) the diff hunk alone, without the function span, the same reading in diff form. Both are looser than the function span: an edit two lines above the cited line that changes what it means leaves the cited line "unchanged" and lifts the hold.
2. **Who rules, and what a ruling produces — proposed.** The shepherd posts `Decision needed:` as it does today, and the Decisions agent rules. An in-scope ruling keeps the finding blocking, and the shepherd re-scopes per rule 5. An out-of-scope ruling has Ops file a successor issue that quotes the finding's `file:line`, and waives that finding on this pull request only.
3. **Which route carries the waiver — proposed.** The `ai-review-override` waiver, with a repeat condition that replaces condition b's refusal for findings that meet the trigger. **Alternative to record:** the split route (#3891) with its exact-quote condition relaxed to the unchanged-code reading. It is the smaller change to the gate's reading but it leaves the finding "still reported" under a reply nobody can tell from the shepherd's, and it blocks again when #N closes, so a ruling that carries a successor loses the waiver the moment the successor ships.
4. **Who may apply it — accepted; no separate account now (Jason, 2026-12-12).** The account overlap above means `RUNGATE_AI_REVIEW_WAIVER_ACTORS` alone cannot prove the Decisions agent ruled. The waiver comment must link a Decisions ruling comment on the pull request's issue, and the waiver script checks that link. Jason answered the account question "no separate account now": the Decisions agent keeps posting as `rungate-bot`, and the link check stands in for an allow-list.
5. **Limits — proposed.** The route shares the 2-in-24-hours cap, keeps `AI_REVIEW_WAIVABLE_KINDS` unchanged (Jason widens it), covers the ai-review check only, never auto-merges (CRC-F6), and leaves `test` required.
6. **What stays Jason's — proposed.** Widening kinds, raising the daily cap, and any finding of `critical` severity.

## Not decided here

- A separate account for the Decisions agent, and a change to `RUNGATE_AI_REVIEW_WAIVER_ACTORS` with it (Decision 4: not now).
- The fleetglass side. The LOOP line and the shepherd's `Decision needed:` already exist there (Context); this ADR changes the gate in this repository only, and a consumer takes it with a release and a re-scaffold.
- The `AI_REVIEW_WAIVABLE_KINDS` list and the daily cap. Both stay as they are.

## Criteria

- CRC-N9: A blocking finding raised on 3 rounds running, at a cited line whose enclosing function the diff between the raising commit and the current head does not touch, is waived on that pull request only, through the `ai-review-override` route, when the waiver comment links a Decisions ruling on the pull request's issue that calls the finding out of scope and names a successor issue quoting its `file:line`; an unreadable commit, a cited line in no function, a kind outside `AI_REVIEW_WAIVABLE_KINDS`, a `critical` finding or a third waiver in 24 hours refuses the waiver, and `test` stays required (2026-12-11, ADR-052) (behavioral)

## Decomposition

Three rows. The first changes the waiver's decision, the second makes the script check the ruling link, the third wires the ruling link into the generated workflow (`lib/scaffold/ai-review-step.ts`, which writes `.github/workflows/ai-review.yml`). The pull request that lands this ADR closes #4400, the issue it was filed under (AGENTS.md rule 9, step 1 exemption), and does not complete CRC-N9. The criterion text is Jason's to accept, edit or drop.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-N9 | CRC-N9: the waiver lets a finding repeated on unchanged code through when a ruling is linked | lib/ai-review-waiver.ts, test/ai-review-waiver.test.ts | — | — |
| CRC-N9 | CRC-N9: the waiver script checks the linked Decisions ruling and the successor issue | scripts/ai-review-waiver.ts, test/ai-review-waiver.test.ts | — | CRC-N9: the waiver lets a finding repeated on unchanged code through when a ruling is linked |
| CRC-N9 | CRC-N9: the generated workflow passes the ruling link to the waiver script | lib/scaffold/ai-review-step.ts, .github/workflows/ai-review.yml, test/ai-review-waiver.test.ts | — | CRC-N9: the waiver script checks the linked Decisions ruling and the successor issue |
