---
doc-type: adr
status: accepted
created: 2026-11-30
updated: 2026-12-01
---

# ADR-032 — CodeQL is the separate security pass, and an open finding from either review blocks the merge

## Status

**Accepted, 2026-11-30.** Jason chose the security pass on 2026-11-30, in his comment on #1664: CodeQL, GitHub's free code scanning for a public repository, runs beside the Claude `ai-review`. It does not replace it. A coordinator lane drafted this ADR from #1664 and the research lane's comment there. **The three open questions were decided under Jason's delegation, 2026-11-30.** At about 17:30Z he told the coordinator session "I trust your judgment", and that session relayed the answers:

- (1) decision 3 is the classic required `CodeQL` check only. The `code_scanning` ruleset is declined, and decision 3 marks it so.
- (2) decision 5 is option A: required on public repositories, and private consumers opt in.
- (3) the CRC-C2 row waits on #3078.

Decisions 2, 4 and 6 stand as the DA recommended. Making a check required on `main` is a merge-gate change, so it needs an ADR (AGENTS.md rule 9 step 2). The status is set to `accepted` on this branch, so Jason's merge is the step that places the plan (ADR-030 decision 1). The merge stays his. This ADR writes no criterion text and reserves no ids, because CRC-C1 and CRC-C2 already exist. Filed under #1664, which this ADR's pull request closes.

## Context

Measured on 2026-11-30, against `origin/main` at `3c4e93726`:

| Fact | Reading | How it was read |
|---|---|---|
| The repository is public | `"visibility":"PUBLIC"`, `isPrivate: false`; owner type `User` | `gh repo view hornjason/rungate --json visibility,isPrivate`; `gh api repos/hornjason/rungate --jq .owner.type` |
| What there is to scan | TypeScript 26,782,756 bytes, JavaScript 920,736, Shell 128,629. That is 1,330 tracked `.ts`/`.js`/`.mjs` files, 595,619 lines | `gh api repos/hornjason/rungate/languages`; `git ls-files '*.ts' '*.js' '*.mjs' \| xargs cat \| wc -l` |
| Code scanning today | Default setup `"state":"not-configured"`, and the languages it detects are `actions` and `javascript-typescript`. No analysis exists: the alerts endpoint answers 404, "no analysis found" | `gh api repos/hornjason/rungate/code-scanning/default-setup`; `gh api repos/hornjason/rungate/code-scanning/alerts` |
| A security pass in CI | None. None of the 23 files in `.github/workflows/` names `codeql` or asks for `security-events` | `grep -il codeql .github/workflows/*`; `grep -l security-events .github/workflows/*` |
| The security review that exists | The local Claude Code `/security-review` plugin, which an agent invokes in a session. No artefact in this tree records that it ran (the spec's "A mechanism exists; this repository cannot observe it" table, CRC-C1 row) | `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` |
| How merges are blocked | Classic branch protection on `main`. Required contexts: `test`, `ai-review`, `closing-references`. `strict: false`, `enforce_admins: true`, `required_conversation_resolution: true`, no required reviews. No rulesets exist (`[]`). One was accepted on this repository on 2026-10-21, under its name before the 2026-10-28 rename, hornjason/pai-harness, without the `merge_queue` rule GitHub refused for this owner type (`lib/branch-protection.ts`; `gh api repos/hornjason/pai-harness` answers `hornjason/rungate`, the same id). Whether a `code_scanning` rule is accepted is UNMEASURED, because measuring it means creating one | `gh api repos/hornjason/rungate/branches/main/protection`; `gh api repos/hornjason/rungate/rulesets` |
| What turns `ai-review` red | A `critical` or `high` finding that `readPayload` does not demote. Its demotions include a finding on a file the pull request does not touch (Pre-existing), one citing a line past the file's end, and one claiming a test it never ran. `medium`, `low` and `info` leave the check green | `AI_REVIEW_SEVERITIES`, `lib/scaffold/ai-review-step.ts`; `readPayload`, `lib/scaffold/ai-review-findings.ts` |
| What holds a green-check finding | Its review thread. `reviewThreadPlan` reads every reported finding, demoted ones included, and places a finding off the diff on the first changed file (#2855). `required_conversation_resolution` refuses the merge until the thread is resolved, and PROTECT-2 reads that setting live and fails when it is off | `lib/scaffold/ai-review-findings.ts`; `lib/conformity.ts` |
| Where the bug-review half leaks | A finding that never becomes a review thread is held by nothing: #3078's routes (the pending-review lock, a fork's token, the conversation fallback), and a finding no changed file can hold (#2855). A last-round thread resolved with no reply is a separate gap, about whether it was answered rather than whether it is open (#3077, CRC-B8) | #3077, #3078 |
| Dependency updates | ADR-031 (merged today) files #3111 to #3119; all are open, and `.github/renovate.json` is not on `main` yet. Renovate opens its pull requests from branches in this repository (ADR-031 decision 1), and it never updates an action `lib/workflow-actions.ts` declares (decision 2) | `gh issue view 3111`…`3119`; `git ls-tree origin/main .github/` |
| The one consumer this tree names | DailyBriefDashboard (hornjason/asaCommandCenter) is `PRIVATE` and owned by a `User` | `gh repo view hornjason/asaCommandCenter --json visibility`; `.owner.type` |
| How long a merge waits on checks today | Critical path 5m 51s on #3056 (`test-shard (1)` → `test` → `closing-references` → `write-the-lane`) | `rungate ci-reading --pr 3056 --repo hornjason/rungate` |

What GitHub's documentation and the action say, read on 2026-11-30:

- Code scanning and the CodeQL CLI are available on a public repository without the paid product. A private repository needs GitHub Code Security, which can only be bought on a GitHub Team or Enterprise plan ("About GitHub Advanced Security").
- Standard GitHub-hosted runners are free in public repositories. Larger runners are billed ("GitHub Actions billing").
- CodeQL analyses `javascript-typescript` and "GitHub Actions workflows" ("About code scanning with CodeQL").
- On a pull request, code scanning posts a review that shows each new alert on a changed line as an annotation. By default the check fails only for `error`, `critical` or `high`; anything lower is "treated as warnings or notes and the check succeeds". Branch protection's conversation resolution covers "those on code scanning alerts" too. An alert closes when a commit fixes it, or when someone with write access dismisses it with a reason ("Triaging code scanning alerts in pull requests").
- The one documented way to choose other failing severities is a ruleset's `code_scanning` rule, with an `alerts_threshold` (`none` … `all`) and a `security_alerts_threshold` (`none` … `all`). It refuses the merge while a required tool's alert at those severities is open, while its analysis is in progress, and while the tool is not configured ("Editing your configuration of default setup"; "Available rules for rulesets"; REST, "Repository rules").
- `github/codeql-action` has no input that allows or refuses an actor, unlike `claude-code-action`'s `allowed_bots`. Its `analyze` step needs the built-in token with `security-events: write` (`init/action.yml`, `analyze/action.yml` in github/codeql-action).

## Decision

Once both rows ship and Jason has taken the steps under "Steps only Jason can take":

- Every pull request to `main` gets a CodeQL analysis of its TypeScript, JavaScript and workflow files. Renovate's bump pull requests are included. The analysis comes from a generated workflow of its own, with its own check, beside `ai-review` and independent of it.
- A pull request cannot merge until its `CodeQL` check has reported, while a `critical` or `high` CodeQL alert it raises is open, or while a conversation code scanning opened on it is unresolved.
- The bug-review half stays as it is today. Conformity reads both halves live, so neither can be switched off without the suite saying so.
- It costs rungate no money. The local `/security-review` plugin stays a session tool and gates nothing.

## Decisions

1. **The separate security pass is CodeQL, running beside `ai-review` and not instead of it — Jason, 2026-11-30, on #1664.** It is a non-AI scanner, so it adds no AI spend and ADR-025 does not apply.
2. **The scaffold owns the workflow; this is advanced setup, not default setup — the DA recommends.** `lib/scaffold/security-review-workflow.ts` emits `.github/workflows/security-review.yml`, a job-preserving owned file listed in `OWNED_FILES` and `.claude/rules/harness-managed.md`. Its job `analyze`, named so that its own check cannot be read as the `CodeQL` result check, analyses `javascript-typescript` and `actions` with `build-mode: none` and the `default` query suite, on `ci.runner`. The `actions` language includes every generated workflow.
   - **It runs on every pull request, whatever its base branch (#1136), with no `paths` or `paths-ignore` under its triggers.** A required check whose workflow skips a pull request never reports. A manifest-only bump would then wait forever, and Renovate's automerge (ADR-031 decision 5) would stall behind it. An exclusion, if one is ever needed, goes in CodeQL's own configuration, which narrows what is analysed and still reports. The CRC-C1 row's test asserts that the trigger carries no path filter. It also runs on `push` to `main`, the base each pull request is compared with, and weekly.
   - `github/codeql-action` is declared in `lib/workflow-actions.ts`, pinned to a full commit SHA (it is not in `actions/*`). So Renovate leaves it alone, and it moves with the rungate pin (ADR-031 decision 2).
   - Default setup is a repository setting, so no test can read it and no re-scaffold can give it to a consumer. It stays off.
3. **What blocks under CRC-C2: a classic required `CodeQL` check, beside the three there today — decided under Jason's delegation; the stricter ruleset is declined.** The required context is the check run code scanning creates from the uploaded results. GitHub's checks list shows it as "Code scanning results / CodeQL", and a required context matches the check run's own name, which is expected to be `CodeQL`. It is not the `analyze` job, which passes whatever it finds. Classic required contexts are how this repository already gates merges. This one has never run here, so Jason's step 2 confirms its name from the first run. It holds a CodeQL alert the way `ai-review` holds a finding. A `critical` or `high` alert keeps the check red until a commit fixes it or someone dismisses it with a reason. A lower alert on a changed line is held by its code scanning conversation, which must be resolved. A check that has not reported refuses the merge. CRC-C3's text names closing a review thread, so this ADR claims none of it for dismissing an alert.
   - **Declined (Status):** add a ruleset whose `code_scanning` rule requires `CodeQL` at `all`/`all`. Every alert would then block until it is fixed or dismissed, not only until its conversation is resolved. Rulesets are accepted here; the `code_scanning` rule is not yet measured.

   | A finding | Held today by | Held after both rows by |
   |---|---|---|
   | `ai-review`, `critical`/`high`, not demoted | the red check and its thread | unchanged |
   | `ai-review`, any other | its thread; the check is green | unchanged, and the CRC-C2 row proves it |
   | `ai-review`, never posted as a thread | nothing (#3078, #2855) | the CRC-C2 row waits on #3078 |
   | CodeQL, `critical`/`high` | no pass exists | the red `CodeQL` check, until fixed or dismissed |
   | CodeQL, lower, on a changed line | no pass exists | its conversation |
   | CodeQL, lower, off the changed lines | no pass exists | nothing: the classic check stays green and no conversation opens (a residual; see the CRC-C2 row) |
   | CodeQL, not yet reported | no pass exists | the pending `CodeQL` check |

4. **Renovate's pull requests pass CodeQL with no special case, and CodeQL does not read dependencies — the DA recommends.**
   - A bump pull request comes from a branch in this repository, so the job gets the ordinary token, and `codeql-action` has no actor allow-list to configure. Nothing like #3111's `allowed_bots` or #3112's exemption is needed. A bump that changes only manifests changes nothing CodeQL analyses, so it raises no new alert, and its check goes green once the analysis reports.
   - **The split:** CodeQL reads first-party source and workflows, never dependencies. Advisories in dependencies belong to ADR-031. Renovate's `osvVulnerabilityAlerts: true` opens an immediate fix for a direct dependency, and there is no `vulnerabilityAlerts` key, because `enabled: false` there would disable the OSV fix; Dependabot alerts are off per repository instead (ADR-031 decision 2, amended in #3521). The `bun-audit` intake source (#3118) reads `bun.lock`, transitive packages included, at `high` and above, weekly. Those two overlap only on direct-dependency advisories (bun-audit reports them, Renovate fixes them), and CodeQL overlaps neither.
5. **A private repository needs a paid licence, so where CodeQL is required is Jason's call — the DA recommends option A.**
   - **A (recommended):** required only on a public repository, which today is rungate itself. A consumer gets the workflow only when its config sets `ci.codeql: true`. A private consumer sets that only after buying GitHub Code Security (Team or Enterprise plan). DDB is private and owned by a user, so it cannot buy it at all.
   - **B:** emitted for every consumer by default. It fails on every pull request in a private consumer without the licence.
   - **C:** rungate only; consumers never get it.

   Under A, the scaffold's human-steps report names the required check as owed in a tree that sets `ci.codeql`. The scaffold writes no protection itself (`lib/branch-protection.ts`, "Reads. Never writes.").
6. **Cost: zero dollars for rungate, and CodeQL's run time joins the merge's critical path — the DA recommends accepting it.** Code scanning is free on a public repository. Rungate's `ci.runner` is `ubuntu-24.04`, a standard hosted runner, free in public repositories. A consumer pays for what its own `ci.runner` costs. A pull request waits for the `CodeQL` check, so if the analysis takes longer than #3056's 5m 51s critical path, it becomes the critical path. Its duration here is UNMEASURED, and the CRC-C1 row records the first run's duration in its pull request body.

7. **A pull request from a fork: fail-closed — decided by default on #3334, reply to reverse.** A fork's `pull_request` run gets a read-only token, so `CodeQL`'s upload may be refused. Whether it is refused here is UNMEASURED: GitHub's Dependabot guidance says code scanning allows an upload when a `pull_request` event triggers the run, and public issue threads on `github/codeql-action` report "Resource not accessible by integration" on fork pull requests (read from search results on 2026-12-01, not reproduced here). The policy does not depend on the answer.
   - **Chosen:** run the analysis as for any pull request and accept the outcome. Once `CodeQL` is a required context (Steps item 2, still to be done; today only `test`, `ai-review` and `closing-references` are required), a fork whose check never reports is refused the merge. A maintainer recovers by pushing the contributor's commits to a branch in this repository and opening a new pull request from it, where the ordinary token applies; the fork's own pull request keeps its unreported check. This is the direction decision 3 already takes for a check that has not reported.
   - **Declined: a neutral result** (`continue-on-error`, or a job that skips forks). A fork's change would merge with no security pass and nothing on the page to say so. It is fail-open.
   - **Declined: `pull_request_target`.** It would give a fork's change a write token and secrets.
   - The generator's tests assert it across the configs it accepts: `pull_request` only, no `continue-on-error`, no `if:` on the job or its steps, and the only write grant is the job's `security-events: write`. Whether this repository has received a fork pull request is unchecked; when one arrives and its upload succeeds, the policy is unchanged and this paragraph gets a reading.

## Not decided here

- **Alerts already on `main`.** Jason's step 2 waits until `main` has no open alert, so whether an old alert blocks a pull request that did not raise it never has to be answered under load.
- **The query suite.** `default` is chosen. `security-extended` is revisited after a month of alerts.

## Steps only Jason can take

1. **Accept and merge this pull request.** On his agreement, the status changes to `accepted` on this branch first.
2. **Require the check.** Do this after the CRC-C1 row has merged and CodeQL has run once on `main` with no open alert. Read the result check's name from that run (`gh api repos/hornjason/rungate/commits/<sha>/check-runs --jq '.check_runs[].name'`), and add exactly that name; `CodeQL` below is the expected one. The `contexts` endpoint adds one context and leaves the rest of the protection as it is. A whole-object `PUT` would turn `required_conversation_resolution` off (`lib/branch-protection.ts`):

   ```
   gh api -X POST repos/hornjason/rungate/branches/main/protection/required_status_checks/contexts -f 'contexts[]=CodeQL'
   ```

## Criteria

Quoted from their spec lines exactly. Both are in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` under "Layer 3 — security review", `needs: test`, `placement: Phase 6`. This ADR adds none.

- CRC-C1: Security review is a separate automated pass.
- CRC-C2: A PR cannot merge while any bug-review or security-review finding is open.

## Decomposition

Two rows, one per criterion, each under ten files. **Each Outcome is the title `criterion-successor` gives that criterion, on purpose.** This pull request closes #1664, which names CRC-C1 and CRC-C2. On ADR-031's merge (#3056), `criterion-label.yml`'s successor step finished at 13:15:47Z. `adr-accepted.yml` filed its first row at 13:15:57Z (runs 46426575260 and 46426565813). So the successor reads the open issues before any row exists, and it would file both criteria. `plannedByUnmergedAdr` compares the tree with `origin/main`, and after the merge both are the merge commit, so it exempts nothing. With matching titles, `plan-issues --decompose` reads each successor as its row already filed (`exists`) and wires the blocked-by edges onto it, so nothing is duplicated whichever runs first. The successor's body names no files and points at #1664 and what merged for it, which is this ADR's row.

The CRC-C1 row ships the workflow and ticks CRC-C1 from its test. The CRC-C2 row is blocked by the CRC-C1 row, because the check must exist before it can be required, and Jason's step 2 sits between them. It is also blocked by #3078, because while a finding can miss its thread, "any bug-review finding" is not held. The row adds PROTECT-3 beside PROTECT-2, on the same probe: in a tree that sets `ci.codeql`, it fails unless the required contexts include `CodeQL`. It teaches human-steps to name that check as owed. It also adds the case #1664 asks for: a pull request with an open `medium` finding and a green check is refused. Its pull request says `does not complete CRC-C2`: under the classic check, a lower-severity CodeQL alert off the changed lines is held by nothing (decision 3's table). A later issue can add the `code_scanning` rule once GitHub's acceptance of it here is measured. Neither row sets a milestone: the merge places each in Phase 6 by its criterion (ADR-030 decision 2).

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-C1 | CRC-C1: Security review is a separate automated pass. | lib/scaffold/security-review-workflow.ts, lib/scaffold/steps.ts, lib/scaffold/owned-files.ts, .claude/rules/harness-managed.md, lib/workflow-actions.ts, .claude/rungate/config.json, .github/workflows/security-review.yml, test/security-review-workflow.test.ts | — | — |
| CRC-C2 | CRC-C2: A PR cannot merge while any bug-review or security-review finding is open. | lib/branch-protection.ts, lib/conformity.ts, lib/scaffold/human-steps.ts, test/branch-protection-gate.test.ts, test/human-steps.test.ts, test/ai-review-workflow.test.ts | — | CRC-C1: Security review is a separate automated pass., #3078 |
