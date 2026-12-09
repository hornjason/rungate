---
doc-type: reference
status: active
owner: jason
updated: 2026-12-08
---

# rungate

## Project Identity

A ship harness for AI-first development: from issue to merged PR, with a report you can trust.
**Tech:** Bun, TypeScript, ESM
- **Repo:** https://github.com/hornjason/rungate

## Hard Constraints

### How we work — ten rules; 1-7 are Jason's call of 2026-10-28, 8 and 10 of 2026-10-30 and 2026-11-01, and 9 of 2026-11-09 and 2026-11-11 (ADR-013), replacing a 2026-10-31 call

1. **A spec says what must be true; it is never the to-do list.** Specs still
   carry checkboxes. Nobody works from them — work comes off the tracker.
2. **Work is an issue, and the issue names the files it will change.** Cannot
   name them → not ready → split it before starting, not during review.
3. **Under ten files per issue.** Google's own published distribution: ~90%
   of their changes touch fewer than ten files, median 24 lines. What
   predicts a failed change is how many separate files it spreads across.
4. **Ordering is data, not prose.** Use GitHub's `blocked by`. "Not adoptable
   before X" in a sentence is unreadable by every tool we own. *What's next*
   is then everything unblocked.
5. **At the third review round, stop repairing and re-scope.** Not an
   automatic close — say what a fourth round would fix that the third did
   not, and if that is a different problem it is a second issue. Rounds are
   a rejection signal, not progress: across 40,214 PRs each extra reviewer
   comment *lowered* merge odds 2.8% on agent-authored changes and *raised*
   them 2.7% on human ones (Yoshioka et al., MSR '26, arXiv:2601.18749;
   review activity explains ~5% of the outcome). **We are above three
   today, and three is the target rather than the norm** — O1 in
   `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` reads 4.50 rounds per change and
   that spec marks it untrustworthy twice: the cohort spans two mechanism
   changes, and #1592 records the counter counting run ATTEMPTS where the
   sentence says ROUNDS.
6. **The proof is a test, not a tick.** `proved-by:` names what ran, blank fails
   the build; a `needs: run` one is `run <date> <command>`, tool-written (ADR-046).
7. **A review finding is a PR comment by default** — an issue only when it is
   out of that PR's scope *and* somebody will act on it. Watch issues opened
   against issues closed: above 1 the backlog diverges however fast the work
   goes. A swarm once ran at three-to-one.
8. **Three attempts on a blocker, then change method** — research it, ask for
   a second opinion, find another route. Bounded, not a rabbit hole. Only if
   that comes back empty is it logged as a blocker and left for the next
   unblocked item. Abandoning on the third try throws away the problems that
   were one search away from solved. Jason's call, 2026-10-30.
9. **An agreement is not real until it is an issue — four steps.**
   (1) Agree and file one issue the same turn, naming its files.
   (2) Bigger than one issue, or a rule or gate change: an ADR from
   `docs/adr/TEMPLATE.md`, its SC lines in the spec, `/dry-run` until Jason
   agrees; he merges it. (3) On merge
   `.github/workflows/adr-accepted.yml` places the plan. (4) Each PR says
   `Fixes #N`; `closing-references` refuses one closing no issue, or whose
   issue names no criterion nor `serves no criterion`. **Exempt:** step 1
   skips work that decides the issues — an ADR, a retro, a review, an audit
   — as its PR closes the issue it was filed under; step 4 skips a PR whose
   files are all `project-state.json`, `PROJECT-STATE.md`, `SUCCESS.md`
   (DA-owned, never written from a worktree, #296) —
   the diff decides, never the branch name. Nine gaps lived only in prose (#1938-#1946).
10. **The engine's build order is `project-state.json`'s `goal`, `goals` and
    `stages`; all other work is an issue first (rule 9).** Each item carries the command that proves it; a stage is
    complete when every command exits 0, never because a document says so,
    and carries a `retro` before the next may start. Read it before any
    stage; `bun test test/stage-ladder.test.ts` runs it. **Never restate a
    done-condition elsewhere** — three copies is how Stage A was scored
    wrong twice.

## Rules

- Verify before asserting — try it first, report what actually happened
- Never fake results or hide failures — if it fails, report it honestly
- Fix all test failures before reporting done — a green suite is the minimum bar
- Before you commit, run the tests your change touches (`bun scripts/agent-test.ts`) and show real output — no summaries. CI's `test` job runs the full suite (`bun test`) on every pull request
- Fix the source, not the output — fix generator, not generated files
- Commit all changes before reporting done — uncommitted work is lost work
- Read PROJECT-STATE.md first on session start — it's the session bridge

## Commands

| Action | Command |
|--------|---------|
| Test | `bun test` |
| Type check | `bun run typecheck` |
| Test as CI sees it | `bun scripts/test-clean-env.ts` |
| Conformity | `bun test test/scaffold-conformity.test.ts` |
| Create spec | `bun bin/rungate.ts create-spec "title"` |
| Create SC | `bun bin/rungate.ts create-sc --pattern <name> --params '<json>'` |
| Re-scaffold | `bun bin/rungate.ts scaffold .` |
| Tick a criterion | `bun bin/rungate.ts sync-sc-status --dry-run`, then `bun bin/rungate.ts sync-sc-status --only SC-<N>` (the proving test carries the id) |
| Convert spec | `bun scripts/convert-spec.ts <file> [--dry-run] [--title "..."] [--governs "..."]` |
| Every CLI command | `scaffold`, `create-spec`, `create-success`, `prompt-audit`, `create-sc`, `convert-spec`, `audit-specs`, `sync-sc-status`, `junit-failures`, `audit-spec-evidence`, `plan-spec`, `criterion-inventory`, `board-mirror`, `board-conformance`, `plan-issues`, `consumer-triage`, `criterion-label`, `adoption-issues`, `board-scope`, `board`, `work-status`, `fleet-view`, `verify-merge-ref`, `pr-wait`, `upgrade`, `plan-deps`, `board-ready`, `board-flow`, `board-id`, `owned-jobs`, `board-init`, `ci-reading`, `specs-changed`, `board-intake-move`, `unaccounted-work`, `intake`, `feature-map`, `revert-rate`, `guardrail-rates`, `audit-closing-references`, `close-merged-references`, `criterion-successor`, `sync-spec-tests`, `generate-code-map`, `extract-constraints`, `finding-promotion`, `claim-files`, `ai-review-findings`, `ai-review-threads`, `ai-review-merge-drafts`, `ai-review-answered`, `ai-review-reply`, `record-ai-review-unmeasured`, `read-review-execution`, `same-finding-pairs`; each is described in the commands-routing rule, which loads when you edit bin/, lib/cli-commands.ts, package.json or specs/ (--help prints arguments) |

## Workflow
- **Repo:** https://github.com/hornjason/rungate
- **Test:** `bun test`
