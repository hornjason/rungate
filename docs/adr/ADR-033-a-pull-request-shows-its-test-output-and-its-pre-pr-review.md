---
doc-type: adr
status: accepted
created: 2026-11-30
updated: 2026-11-30
---

# ADR-033 — A pull request shows its test output and its pre-PR review, and closing-references names one that does not

## Status

**Accepted by Jason 2026-11-30, decision 4 = option 1, in chat via the coordinator.** A lane agent drafted this ADR for #3128, at the coordinator's request, from #1656 and the research comment on it. Decision 4 was the one question that was Jason's. The repository's direct-ship step 5 tells an agent to have a fresh-context subagent review its diff before the PR opens. Jason's global instructions, which live outside this repository, tell agents never to use a subagent to double-check their own work. He chose option (1): follow the repository, so rungate's step 5 is the one exception to that rule, and CRC-A2 is kept with its row. The DA decided everything else by default, and all of it can be reversed. This ADR writes no criterion text and reserves no ids, because CRC-A1 and CRC-A2 already exist. The status is set to `accepted` on this branch, so Jason's merge is the step that places the plan (ADR-030 decision 1).

## Context

Measured on 2026-11-30, against `origin/main` at `905250ef2`:

| Fact | Reading | How it was read |
|---|---|---|
| What the direct lane instructs | Step 4 pastes the test command and its verbatim output into the PR body. Step 5 commits, then has a fresh-context subagent review `git diff origin/main...` and puts its findings in the body. The work loop that scaffold installs says the same in its steps 4 to 6. Both arrived with #3124, merged at 14:03:32Z | `shipWorkflowRule`, direct arm, `lib/ship-mode.ts`; `templates/process/work-loop.md` |
| What enforces either one | Nothing on the lane this project ships on. `missingEvidenceViolations` requires a runnable command per AC, but only inside a harness ship run, and `ship.mode` is `direct` | `lib/evidence-required.ts`; `.claude/rungate/config.json` |
| What agents did after #3124 | Of the 16 pull requests merged after #3124 up to 20:01Z (none bot-authored), 4 carry a fenced block holding a test runner's `N pass` or `N fail` line. 1 carries a pre-PR review section (#3136). 1 says it skipped the review, citing Jason's rule against agents double-checking their own work (#3148) | `gh pr list --state merged --search "merged:>=2026-11-30T14:03:32Z" --json number,author,body`. A body counts as showing output when a fenced block holds a line matching `^\s*\d+ (pass\|fail)\b`, and as naming a review when it says "fresh-context", "pre-PR review" or "subagent review" |
| What `closing-references` already reads | The pull request's body, author (`login`, `__typename`), changed files and commits, from one GraphQL query, on a checkout of the pull request. It re-runs when the body is edited, and it is a required check on `main`. CI runs `bunx rungate@0.8.49` | `.github/workflows/closing-references.yml`; `scripts/audit-closing-references.ts` |
| How a criterion gets ticked | `sync-sc-status` ticks a criterion from a declaring claim in a test file. It never reads the criterion's `needs:` line, so a test claim would tick a `needs: run` criterion on test evidence. No `needs: run` criterion in any spec under `specs/` is ticked | `grep -n needs scripts/sync-sc-status.ts`; the `- [x]` blocks under `specs/` |

## Decision

Once the check ships for both criteria and a release carries it to CI, `closing-references` reads every pull request body for two things: the project's test command with its output, and a pre-PR review section. When either is missing it prints a warning annotation that names what is missing. It refuses nothing. CRC-A1 and CRC-A2 stay `needs: run`, and an observed run is what ticks them, never these rows' tests.

## Decisions

1. **The check lives in `closing-references` — the DA, by default.** That job already holds the body, the author, the files and a checkout, and it re-runs on a body edit, so the change needs no new workflow and no regenerated one. `lib/pre-pr-evidence.ts` holds one exported function that turns the payload into a list of what is missing, and `scripts/audit-closing-references.ts` prints that list.
2. **It annotates and never refuses — the DA, by default.** Only 4 of 16 bodies carried output after #3124, so a refusal on its first day would turn most pull requests red. CRC-B1's intent check took the same path: it annotated first, and it refused only after its skip rate had been measured. Each warning starts with a fixed prefix, so the check-run annotations can be counted later. Turning the warning into a refusal is a gate change, and it is not decided here.
3. **What each artefact is, and who owes none — the DA, by default.** For CRC-A1, the body has a fenced block that contains the project's test command (`testCommandDecision`, `lib/test-command.ts`) and at least one more non-empty line. For CRC-A2, the body has a section headed `Pre-PR review` that holds the review's findings, or says it found none. Two kinds of pull request owe neither: the ones `owesNoClosingReference` already exempts (the session record, an update bot's bump), and one whose files are all under `docs/adr/`, because an ADR shows its dry run instead. The check can tell that a block exists, but not that the command ran or that a fresh-context agent wrote the section. That gap is why both criteria stay `needs: run`.
4. **Step 5 stays, and is this repository's exception to the rule against subagents double-checking an agent's own work — Jason, 2026-11-30 (option 1).** The fresh-context review is the only reader of a change that holds none of the assumptions that produced it before CI starts, and CRC-A2 asks for exactly that, before the PR opens. Jason records the exception in his own instructions. This ADR cannot write it. The CRC-A2 row below is kept.
5. **Ticks come from an observed run, not from the pull requests that build the check — the DA, by default.** Their tests do not claim CRC-A1 or CRC-A2 in a declaring position, and each of those pull requests says `does not complete` for its criterion. `criterion-successor` then files the next issue for each criterion, and that issue is where the run reading is owed.

## Not decided here

- **When the warning becomes a refusal.** It needs a compliance reading from the counted annotations first, and the switch is a gate change of its own (rule 9, step 2).
- **What a run proof is, and what writes it.** How many consecutive merged pull requests must read both artefacts as present, and which tool records that reading as `proved-by:`, are open. `sync-sc-status` writes only test claims.
- **The release, and the `closing-references` pin bump that carries the check to CI.** Both are release work, so neither is a row.
- **Whose config names the command.** The command is read from the checkout of the pull request, so a pull request that edits its own `dev.testCmd` picks what it must show. That is acceptable while the check only annotates, and it needs a fix before the check refuses.

## Criteria

Quoted from their spec lines exactly. Both are in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` under "Layer 1 — before the PR", `needs: run`, `placement: Phase 4`. This ADR adds none.

- CRC-A1: The agent is given something runnable and must show the output, not assert completion.
- CRC-A2: A fresh-context subagent reviews the diff before the PR opens.

## Decomposition

One row. **CRC-A1's work has no row.** It lands through the same check, because `lib/pre-pr-evidence.ts` serves both criteria. Its carrier is the issue `criterion-successor` files when this pull request closes #3128, which keeps exactly one issue on CRC-A1: the bot's. A row cannot adopt that issue, because the bot's title contains a comma and an Outcome may not, so a CRC-A1 row would file a second issue. After the merge, the coordinator comments the CRC-A1 work's files onto the bot's issue: `lib/pre-pr-evidence.ts`, `test/pre-pr-evidence.test.ts`, `scripts/audit-closing-references.ts`, `test/audit-closing-references.test.ts`.

The CRC-A2 row's Outcome is exactly the title `criterion-successor` gave its open issue, #3129, so `plan-issues --decompose` reads that issue as the row already filed and files nothing. Its Blocked by is `—`, because the bot's CRC-A1 issue has no number until the merge. The two carriers change the same four files, so they must not run at once. The row sets no milestone, because the merge places it in Phase 4 by its criterion (ADR-030 decision 2).

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-A2 | CRC-A2: A fresh-context subagent reviews the diff before the PR opens. | lib/pre-pr-evidence.ts, test/pre-pr-evidence.test.ts, scripts/audit-closing-references.ts, test/audit-closing-references.test.ts | — | — |
