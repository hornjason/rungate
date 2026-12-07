---
doc-type: adr
status: accepted
created: 2026-12-02
updated: 2026-12-07
---

# ADR-038 — The filing gate counts a daily budget per repository, across every checkout

## Status

**Written 2026-12-02 with `status: accepted` set for Jason's merge, which is the acceptance** (alignment-process.md, step 2). It changes what the filing gate refuses, so he merges it (AGENTS.md rule 9, step 2; #3286). The mechanism is Jason's call of 2026-12-01 ("cap engineer filings, using the mechanism that already exists"). The number is the DA's by default and the one thing to edit: see decision 2.

## Context

| Fact | Reading | How it was read |
|---|---|---|
| The per-run cap's unit is one checkout | `runIdFor` returns the checkout's toplevel; `intentsInRun` counts live intents carrying that `run` | `lib/issue-filing-gate.ts`, `runIdFor`, `runIntents` |
| The v2 coordinator gives every worker a fresh worktree | A swarm of N workers has N runs, so N allowances of `FILINGS_PER_RUN_DIRECT` (12), and the fleet as a whole has none | #3286 body, agent-workbench#606 |
| What that did on 2026-12-01 | Since 00:00Z rungate opened 45 issues and closed 31 (74 → 84 open). `rungate-bot` filed 34 and 20 are still open. The finding ledger holds 94 ISSUE verdicts across 54 sessions and 2 `OVER_CAP` refusals | #3286 body |
| Later the same day | 68 opened by 18:30Z, 43 of them by v2 sessions from 38 sessions; the fleet merged 51, so it re-filed 84% of what it closed | #3286, comment of 2026-12-01 |
| The ledger already spans checkouts | `ledgerPath()` is one file for every agent on the machine, so a repository-wide count needs no new store, only a repository on each row | `lib/issue-filing-gate.ts`, `ledgerPath` |

## Decision

**This ADR decides the rule; it does not implement it.** Until #3449 merges the gate enforces only the per-run cap, and `REPO_FILINGS_PER_DAY` does not exist in the code. The present tense below states what the gate will do once #3449 lands.

On top of the per-run cap, the gate refuses (`OVER_CAP`) a filing once the repository budget (`REPO_FILINGS_PER_DAY_RELAXED`, or `REPO_FILINGS_PER_DAY` while the trailing day opened more than it closed: decision 2, amended 2026-12-07) of issues have been reserved against the same repository in the last 24 hours, counting every checkout. It is the same count by the same rule as the per-run cap: live intents in `RUN_WINDOW_MS`, a release gives its place back, and a title a merged plan names is exempt. The refusal says the budget is shared, so a fresh worktree is no reason to retry.

## Decisions

1. **The repository is the one the issue lands in, written on every row as `origin` — the DA, by default.** A clause with `--repo` is counted against that repository (`ghRepoTarget` of it, then `repoSlug`, so the `HOST/OWNER/REPO` spelling `gh` accepts keys the same way); one without lands where the checkout's origin points, so that origin is its key (`NON_CHECKOUT` for the shared bucket). Both reviews of this PR found the first draft, keyed by the checkout's own origin, one command from a bypass: re-point `origin` at a fresh slug and every worker gets a fresh budget while `--repo` still files to the real tracker. A row written before this change, or by a checkout still on an older branch, names no repository and is not counted; that lasts as long as old branches keep writing, not one day, and it narrows as they merge. The Octokit door (`scripts/github-op.ts issue-create`) writes the same `origin`, from its `--repo`, so it takes a place in the count too. `repoSlug` drops the host, so `github.com/a/b` and `gitlab.com/a/b` share a count; this project files to one host.
2. **The budget is 100 per repository per 24 hours (a runaway guard), and 24 only while the trailing day opened more issues than it closed, in code — Jason, 2026-12-07 (amended twice; first written by the DA, by default as 24, then 36 while draining).** The 2026-12-05 text below is kept as the record of what it replaced. 24 is `QUEUE_FILINGS_PER_RUN`, the ceiling the gate already grants the population the project itself declares, so no new calibration is claimed. It halves 2026-12-01's 45 opened and sits near the 31 closed, which is what `opened ÷ closed` under 1 needs. It is a constant and never config, for #1595's reason: a number an agent can raise is not a cap.

   **Amended 2026-12-07 (#3984): relaxed by default, tightened on evidence. This supersedes the paragraph below.** The repository budget is `REPO_FILINGS_PER_DAY_RELAXED` (100), a runaway guard rather than a throttle, in every state except one: a MEASURED trailing 24-hour reading with *opened > closed* for the repository tightens it to `REPO_FILINGS_PER_DAY` (24), and it relaxes again once closes catch up. A reading that is not taken does not tighten it. A trailing-day read that fails (UNMEASURED) keeps the strict 24 (Claim 4, fail closed), not the relaxed 100 that "relaxed by default" would give it; the owner chooses between the two when approving this ADR change (#3984, Decisions rulings https://github.com/hornjason/rungate/issues/3984#issuecomment-7485600785 and https://github.com/hornjason/rungate/issues/3984#issuecomment-7485628309). Not taken covers harness mode, a foreign `--repo`, a committed `board.filingsPerRun` override (which sets `direct: false`, so no trailing-day reading is taken and its floor above 24 binds only inside `repoFilingsCap`). A committed config that could not be read (#1964) is the exception: it takes the STRICT 24, because corruption must never be a route to the larger allowance (FG-192), and the Octokit door takes no reading and stays at 24. The per-run cap (`board.filingsPerRun`) stays as each session's own runaway guard. Why: with the budget starting closed at 24, rungate sat at 24 of 24 all morning of 2026-12-07 with its Ready lane emptied by holds, the helm filed workers' refused successors by hand, and fleetglass's 9 queued filings waited for a slot; the worker cap, from machine load, already limits how much runs at once. Jason, 2026-12-07: "So if the if we have open capacity to open issues, like we have a backlog and it's not it should have a a pretty relaxed measurement until we need to tighten it down because the data. We shouldn't start with it closed and then open it up as we go. We should we should allow as much throughput as possible until agents prove us wrong by opening more than their closing." (https://github.com/hornjason/rungate/issues/3791#issuecomment-7482595690). The 100 is decided by default (#3984; reply to reverse). The Octokit door (`scripts/github-op.ts`) still takes no trailing-day reading and stays at 24, the fail-closed side. The number stays in code, never config.

   **Amended 2026-12-05 (#3791), superseded by the 2026-12-07 amendment above: the budget follows the drain.** While the trailing 24-hour reading is MEASURED and *closed > opened* for the repository, the budget is `NET_GROWTH_CEILING` (36), the number the per-run cap already takes in the same state. Otherwise it stays 24: opened ≥ closed, the reading UNMEASURED or failed, or no reading taken (harness mode), so an unread count never raises it. Why: in the 24 hours to 2026-12-05 13:2xZ rungate opened 32 issues and closed 44, and at 24 of 24 the gate still refused a successor a Decisions ruling required and the helm's friction filing; the cap exists for a growing backlog (rule 7), and that backlog was shrinking. Jason, 2026-12-05: "Yeah, I already said that I rec I go with your recommendations for the filing budget." (https://github.com/hornjason/agent-workbench/issues/606#issuecomment-7439018173). `repoFilingsCap` in `lib/issue-filing-gate.ts` is the one decider, read by the hook gate's pre-read, its reservation and both its refusals. The Octokit door (`scripts/github-op.ts`) takes no trailing-day reading, so it stays at 24, the fail-closed side. In that gate an `OVER_CAP` refusal names the cap and why (`repository cap 24 (opened 40 ≥ closed 31 in 24h)`). The number stays in code, never config.
3. **Planned filings stay exempt and queued filings do not — the DA, by default.** A title a merged plan names takes no place in either count, as today. A queued clause keeps its raised per-run ceiling but still counts against the repository budget: skipping it would make the queue label a way past the fleet's cap, which is the bypass the per-run cap's queue route was reviewed against (#1963).
4. **The two counts are two reasons for one refusal, decided in both places the per-run cap is — the DA, by default.** The pre-read and the reservation stage each read the repository count beside the run count, so a filing in flight in another checkout is as visible as one in this one. Neither stage is a second decider: each asks the same two counts.

## Not decided here

- **Whether `criterion-successor` filings count.** They do not go through this gate's hook path today (#3350), so this budget does not bound them. #3350 decides that.
- **Unkeyed sessions.** A filing with no `CLAUDE_CODE_SESSION_ID` has a null key, which cannot be named or released. The gate today keeps that null key and `releaseAllowance` refuses it, so a refused or failed unkeyed filing is not given back. #3449 decides the repair (the draft on `w/3286-code-preserved` gives the row a pid-plus-nonce key); nothing here claims it is in the tree.
- **Other hosts.** `ghRepoTarget` returns null for a non-github.com host on purpose, and `repoSlug` drops the host, so `ghe.corp/a/b` and `github.com/a/b` would share one budget. This project files to one host; #3449 decides whether to key by host.
- **The number.** 24 is a first reading. If the `drain-direction` row in agent-workbench's readout does not fall under 1 within a week, lower it by editing the constant and this line.

## Criteria

This ADR adds no criterion: it serves no criterion. #3286 says so, and the budget is a defect in the gate's own cap (#1595).

## Decomposition

This pull request carries the ADR alone and does not close #3286: the gate enforces nothing until #3449's pull request lands, and that one closes #3286. The code is not in it: it is preserved on the branch `w/3286-code-preserved` (ten review rounds, FG-314..319 tests) and lands through #3449, which replaces the door-by-door key derivation with one wrapper that derives the budget key and releases on every non-WON path. The SC block FG-314..319 and the file claim are made by that issue's pull request, not this one.
