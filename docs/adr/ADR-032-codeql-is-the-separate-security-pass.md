---
doc-type: adr
status: proposed
created: 2026-11-30
updated: 2026-11-30
---

# ADR-032 — CodeQL is the separate security pass, and an open finding from either review blocks the merge

## Status

**Proposed, 2026-11-30.** Jason chose the security pass on 2026-11-30, in his comment on #1664: CodeQL, GitHub's free code scanning for a public repository, runs beside the Claude `ai-review`. It does not replace it. A coordinator lane drafted this ADR from #1664 and the research lane's comment there. Decisions 2 to 5 are the DA's recommendations and wait on him. The merge is his. Making a check required on `main` is a merge-gate change, so it needs an ADR (AGENTS.md rule 9 step 2). Once he agrees, the status changes to `accepted` on this branch, and his merge places the plan (ADR-030 decision 1). This ADR writes no criterion text and reserves no ids, because CRC-C1 and CRC-C2 already exist. Filed under #1664, which this ADR's pull request closes.

## Context

Measured on 2026-11-30, against `origin/main` at `3c4e93726`:

| Fact | Reading | How it was read |
|---|---|---|
| The repository is public | `"visibility":"PUBLIC"`, `isPrivate: false`; owner type `User` | `gh repo view hornjason/rungate --json visibility,isPrivate`; `gh api repos/hornjason/rungate --jq .owner.type` |
| What there is to scan | TypeScript 26,782,756 bytes, JavaScript 920,736, Shell 128,629. That is 1,330 tracked `.ts`/`.js`/`.mjs` files, 595,619 lines | `gh api repos/hornjason/rungate/languages`; `git ls-files '*.ts' '*.js' '*.mjs' \| xargs cat \| wc -l` |
| Code scanning today | Default setup `"state":"not-configured"`, and the languages it detects are `actions` and `javascript-typescript`. No analysis exists: the alerts endpoint answers 404, "no analysis found" | `gh api repos/hornjason/rungate/code-scanning/default-setup`; `gh api repos/hornjason/rungate/code-scanning/alerts` |
| A security pass in CI | None. None of the 23 files in `.github/workflows/` names `codeql` or asks for `security-events` | `grep -il codeql .github/workflows/*`; `grep -l security-events .github/workflows/*` |
| The security review that exists | The local Claude Code `/security-review` plugin, which an agent invokes in a session. No artefact in this tree records that it ran (the spec's "A mechanism exists; this repository cannot observe it" table, CRC-C1 row) | `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` |
| How merges are blocked | Classic branch protection on `main`. Required contexts: `test`, `ai-review`, `closing-references`. `strict: false`, `enforce_admins: true`, `required_conversation_resolution: true`, no required reviews, no rulesets (`[]`) | `gh api repos/hornjason/rungate/branches/main/protection`; `gh api repos/hornjason/rungate/rulesets` |
| What turns `ai-review` red | `critical` and `high`, and only on a file the pull request touches. A finding on a file it does not touch is demoted to Pre-existing and does not block, at any severity. `medium`, `low` and `info` leave the check green | `AI_REVIEW_SEVERITIES`, `lib/scaffold/ai-review-step.ts`; `findingPathScope` and the `PRE_EXISTING` demotion, `lib/scaffold/ai-review-findings.ts` |
| What holds a green-check finding | Every reported finding, at any severity and Pre-existing ones included, becomes a review thread: `reviewThreadPlan` reads `reading.reported`, the whole reported list, and a finding off the diff is placed on the first changed file (#2855). `required_conversation_resolution` then refuses the merge until the thread is resolved. PROTECT-2 reads that setting live and fails when it is off | `lib/scaffold/ai-review-findings.ts`; `lib/conformity.ts` |
| Where the bug-review half leaks | A finding that never becomes a review thread is held by nothing (#3078: the pending-review lock, a fork's token, the conversation fallback). A last-round thread resolved with no reply is a separate gap, about whether it was answered rather than whether it is open (#3077, CRC-B8) | #3077, #3078 |
| The one consumer this tree names | DailyBriefDashboard (hornjason/asaCommandCenter) is `PRIVATE` and owned by a `User` | `gh repo view hornjason/asaCommandCenter --json visibility`; `.owner.type` |
| How long a merge waits on checks today | Critical path 5m 51s on #3056 (`test-shard (1)` → `test` → `closing-references` → `write-the-lane`) | `rungate ci-reading --pr 3056 --repo hornjason/rungate` |

What GitHub's documentation says, read on 2026-11-30:

- Code scanning and the CodeQL CLI are available on a public repository without the paid product. A private repository needs GitHub Code Security, which can only be bought on a GitHub Team or Enterprise plan ("About GitHub Advanced Security").
- Standard GitHub-hosted runners are free in public repositories. Larger runners are billed ("GitHub Actions billing").
- CodeQL analyses `javascript-typescript` and "GitHub Actions workflows" ("About code scanning with CodeQL").
- On a pull request, code scanning posts a review that shows each new alert on a changed line as an annotation. By default the check fails only for `error`, `critical` or `high`; anything lower is "treated as warnings or notes and the check succeeds". Branch protection's conversation resolution covers "those on code scanning alerts" too. An alert closes when a commit fixes it, or when someone with write access dismisses it with a reason ("Triaging code scanning alerts in pull requests").
- A branch ruleset's `code_scanning` rule names the tools that must report, each with an `alerts_threshold` (`none`, `errors`, `errors_and_warnings`, `all`) and a `security_alerts_threshold` (`none`, `critical`, `high_or_higher`, `medium_or_higher`, `all`) (REST, "Repository rules"). It refuses the merge while a required tool's alert at those severities is open, while its analysis is still in progress, and while the tool is not configured ("Available rules for rulesets").

## Decision

Once both rows ship and Jason has taken the steps under "Steps only Jason can take":

- Every pull request to `main` from a branch in this repository gets a CodeQL analysis of its TypeScript, JavaScript and workflow files. What a pull request from a fork gets is under "Not decided here". The analysis comes from a generated workflow of its own, with its own check, beside `ai-review` and independent of it.
- A pull request cannot merge while any CodeQL alert it raises is open, at any severity, while the analysis is still running, or while a conversation code scanning opened on it is unresolved.
- The bug-review half stays as it is today: `ai-review` is required, every finding is a thread, and every thread must be resolved. Conformity reads both halves live, so neither can be switched off without the suite saying so.
- It costs rungate no money. A consumer that opts in pays only what its own `ci.runner` costs (decision 5). The local `/security-review` plugin stays a session tool and gates nothing.

## Decisions

1. **The separate security pass is CodeQL, running beside `ai-review` and not instead of it — Jason, 2026-11-30, on #1664.** It is a non-AI scanner, so it adds no AI spend and ADR-025 does not apply. Its findings come from a different instrument than the reviewer's, which is what makes it a separate pass and not a second draw of the same one (CRC-B3's caution about sampled instruments).
2. **The scaffold owns the workflow; this is advanced setup, not default setup — the DA recommends.** `lib/scaffold/security-review-workflow.ts` emits `.github/workflows/security-review.yml`, a job-preserving owned file listed in `OWNED_FILES` and in `.claude/rules/harness-managed.md`, like every other workflow the harness ships. Its generated job is `codeql`. It runs on `pull_request` to `main`, on `push` to `main` (the base every pull request's alerts are compared with) and weekly. It analyses `javascript-typescript` and `actions` with `build-mode: none`, so nothing is built and Bun is not installed. It uses the `default` query suite and runs on `ci.runner`. `github/codeql-action` is not in GitHub's `actions/*` namespace, so `lib/workflow-actions.ts` pins it to a full commit SHA under that file's existing rule for third-party actions.
   - Default setup is a repository setting. Nothing in the tree records it, so no test can read it, and CRC-C1 says `needs: test`. A re-scaffold cannot give it to a consumer, and its version cannot be pinned. It reads `not-configured` today, and GitHub's switch to advanced setup has you disable it first, so it stays off.
   - A hand-written `codeql.yml` would be a workflow only rungate has. The `.github/workflows/` files a consumer gets are the ones the scaffold generates, and rungate's own copy is generated by the same scaffold (`.claude/rules/harness-managed.md`).
3. **What blocks under CRC-C2 — the DA recommends.** The criterion says *any* finding, so the security half blocks at every severity. GitHub's default, which fails only `error`, `critical` and `high`, would repeat #1162's shape: a finding open and the check green.
   - **Security half:** a branch ruleset on the default branch with one `code_scanning` rule. Its tool is `CodeQL`, with `alerts_threshold: all` and `security_alerts_threshold: all`, and it has no bypass actors, as `enforce_admins` has none today. A ruleset is chosen over adding `CodeQL` to the classic required contexts, for two reasons. Its thresholds are part of the rule, so a reader can check them (`GET /repos/{owner}/{repo}/rules/branches/main`), where the classic check's failure threshold is a separate setting. And it fails closed: an analysis still running, or a tool not configured, refuses the merge. The classic protection stays as it is, and the two layer.
   - **Conversations:** the review code scanning posts on a pull request is held by the `required_conversation_resolution` already on, so it must be resolved too.
   - **A false positive** clears by dismissing the alert with a reason, which is GitHub's own mechanism for an alert. CRC-C3's text names closing a review thread, so this ADR claims no part of CRC-C3 for a dismissal. The conversation code scanning opened is still closed the CRC-C3 way.
   - **Bug-review half:** unchanged. `ai-review` stays required, and PROTECT-2 stays the reading that a thread blocks.

   | A finding | What blocks it today | What blocks it after both rows |
   |---|---|---|
   | `ai-review`, `critical` or `high`, on a file the pull request touches | the red `ai-review` check, and its unresolved thread | unchanged |
   | `ai-review`, Pre-existing (a file the pull request does not touch), any severity | its unresolved thread only; the check is green | unchanged |
   | `ai-review`, `medium`, `low` or `info` | its unresolved thread only; the check is green | unchanged, and the CRC-C2 row proves it |
   | `ai-review`, never posted as a thread | nothing (#3078) | #3078; the CRC-C2 row waits on it |
   | CodeQL alert, any severity | no pass exists | the ruleset, until it is fixed or dismissed; its conversation, until resolved |
   | CodeQL analysis running or not configured | no pass exists | the ruleset |

4. **A consumer gets the workflow only when `ci.codeql` is `true` in its config: opt-in, default off — the DA recommends.** Rungate sets it in its own `.claude/rungate/config.json`. CodeQL on a private repository needs GitHub Code Security, which is sold only on Team and Enterprise plans. The one consumer this tree names is private and owned by a user. So a default-on workflow would fail there on every pull request, and it could not be fixed by buying anything. A public consumer turns it on with one key. Its ruleset is then a step the scaffold's human-steps report lists as owed (the CRC-C2 row). The scaffold writes no protection itself (`lib/branch-protection.ts`, "Reads. Never writes."). When a public consumer appears, defaulting the key on for a public repository is a later issue.
5. **Cost: zero dollars for rungate, and CodeQL's run time joins the merge's critical path — the DA recommends accepting it.** Code scanning is free on a public repository. The job runs on `ci.runner`, which rungate's config sets to `ubuntu-24.04`, a standard hosted runner, and standard hosted runners are free in public repositories. A consumer's cost follows its own `ci.runner`. Unset, it is `ubuntu-latest` (`lib/scaffold/steps.ts`), also a standard hosted runner. A larger hosted runner is billed even on a public repository. A self-hosted runner uses the consumer's own machine. The ruleset refuses the merge while the analysis is still running. So if CodeQL takes longer than the 5m 51s critical path #3056 measured, it becomes the critical path. Its duration on this tree is UNMEASURED. The CRC-C1 row records the first pull-request run's duration, and the alerts the first run on `main` finds, in its pull request body.

## Not decided here

- **Whether GitHub accepts a `code_scanning` rule on a user-owned repository.** It refused a `merge_queue` rule for this owner type with a 422 (`lib/branch-protection.ts` records the call). The documentation names no plan or owner restriction for `code_scanning`. That stays UNMEASURED until Jason creates the ruleset. If it is refused, the fallback is adding `CodeQL` to the classic required contexts, with the repository's check failure threshold set to every severity. That loses the refusal while an analysis is running, so choosing it is Jason's call.
- **Alerts the first run finds on `main`.** Whether an alert already on `main` refuses a pull request that did not raise it is UNMEASURED. The documentation describes annotations for new alerts on changed lines only. Jason's step 2 below waits until `main` has no open alert, so the question never has to be answered under load.
- **A pull request from a fork.** Its `pull_request` run gets a read-only `GITHUB_TOKEN`. The documentation read for this ADR does not say whether CodeQL's upload succeeds with that token, so it is UNMEASURED. If the upload is refused, the analysis has no result and the ruleset refuses the merge. That is the fail-closed direction: such a pull request never merges unscanned. How a maintainer then lands the change, for example by re-opening it from a branch in this repository, is decided when the first one arrives. The CRC-C1 row records the first fork pull request's reading if one arrives, and UNMEASURED if none does.
- **The query suite.** `default` is chosen. `security-extended` adds lower-precision queries, and at a threshold of `all` each one would be a merge it can block. Revisit it after a month of alerts.
- **Excluding paths.** Whether `test/fixtures/` needs `paths-ignore` waits on what the first run finds and how long it takes.
- **A consumer's ruleset.** It stays a human step, and the scaffold reports it as one. Writing protection from the scaffold is out of scope (#909's line in `lib/branch-protection.ts`).

## Steps only Jason can take

1. **Accept and merge this pull request.** On his agreement, the status changes to `accepted` on this branch first.
2. **Create the ruleset**, after the CRC-C1 row has merged, CodeQL has run once on `main`, and `main` has no open alert:

   ```
   gh api -X POST repos/hornjason/rungate/rulesets --input - <<'JSON'
   {"name":"security-review","target":"branch","enforcement":"active",
    "conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},
    "rules":[{"type":"code_scanning","parameters":{"code_scanning_tools":[
      {"tool":"CodeQL","alerts_threshold":"all","security_alerts_threshold":"all"}]}}]}
   JSON
   ```

   The response settles the first item under "Not decided here".

## Criteria

Quoted from their spec lines exactly. Both are in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` under "Layer 3 — security review", `needs: test`, `placement: Phase 6`. This ADR adds none.

- CRC-C1: Security review is a separate automated pass.
- CRC-C2: A PR cannot merge while any bug-review or security-review finding is open.

## Decomposition

Two rows, one per criterion. Each is under ten files.

The CRC-C1 row ships the workflow. It ticks CRC-C1 from its test, and it moves CRC-C1 out of the spec's "cannot observe it" table, because the pass is then repo CI.

The CRC-C2 row is blocked by two things. The first is the CRC-C1 row: the ruleset needs CodeQL results on `main`, and Jason's step 2 sits between the two rows. The second is #3078: while a finding can miss its thread, "any bug-review finding" is not held. The row adds PROTECT-3 to the conformity suite, beside PROTECT-2 and on the same probe. PROTECT-3 reads the branch's active rules and fails, in a tree that sets `ci.codeql`, unless a `code_scanning` rule names `CodeQL` at `all` and `all`. The row teaches human-steps to name that ruleset as owed. It also adds the case #1664 asks for: a pull request with an open `medium` finding, its check green, is refused. Proving that refusal, and not a vacuous pass, is the half #1664 calls the one to prove.

Neither row's milestone is set: the merge places each in Phase 6 by its criterion (ADR-030 decision 2).

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-C1 | Scaffold emits a CodeQL security-review workflow beside the AI review | lib/scaffold/security-review-workflow.ts, lib/scaffold/steps.ts, lib/scaffold/owned-files.ts, .claude/rules/harness-managed.md, lib/workflow-actions.ts, .claude/rungate/config.json, .github/workflows/security-review.yml, test/security-review-workflow.test.ts | — | — |
| CRC-C2 | A pull request with any open review finding or CodeQL alert cannot merge | lib/branch-protection.ts, lib/conformity.ts, lib/scaffold/human-steps.ts, test/branch-protection-gate.test.ts, test/human-steps.test.ts, test/ai-review-workflow.test.ts | — | Scaffold emits a CodeQL security-review workflow beside the AI review, #3078 |
