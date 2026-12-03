---
description: Every command the rungate CLI exposes in this project, generated from its command registry
generated-sha: edc14cfa86bde029
---

## Command Routing

Generated from the CLI's command registry. Run one as
`bun bin/rungate.ts <command>`; `--help` prints its arguments.

| Command | What it does |
|---------|--------------|
| `scaffold` | Generate or refresh a project's agent files, rules and conformity suite |
| `create-spec` | Create a spec file with the required frontmatter |
| `create-success` | Seed SUCCESS.md — what this project is for, and the claims that prove it |
| `prompt-audit` | Lint what this project's agents load, sort findings by owner, and draft rungate's as upstream reports |
| `create-sc` | Write a success-criterion line from a registered pattern, or a behavioural one as stated |
| `convert-spec` | Convert an existing document into a testable spec |
| `audit-specs` | Report which success criteria are matched, unmatched or uncovered |
| `sync-sc-status` | Tick each criterion a passing test claims, in this project's specs |
| `audit-spec-evidence` | Refuse a ticked criterion that does not name what proved it |
| `plan-spec` | Derive a repository's milestones from each criterion's placement line, or an older placement table |
| `criterion-inventory` | Trace every criterion to the tests, issues and pull requests that name it |
| `board-mirror` | Show every spec's criteria, and what is ready to pick up, on the project board |
| `board-conformance` | Whether the board says what the spec says, reading by reading |
| `plan-issues` | Apply an approved issue plan: --decompose files issues, --repair links and demotes them |
| `consumer-triage` | Give each consumer-filed issue with no verdict exactly one |
| `criterion-label` | Label open issues that name no criterion |
| `adoption-issues` | File at most three issues a run from a dependency reader's candidates |
| `board-scope` | Spec criteria and opt-in, with looks-done hints |
| `board` | Each phase's open issues and blockers |
| `work-status` | What is being worked, what is Ready next, and the plan, read live |
| `fleet-view` | Every live session, its helpers, and each one's issue, lane, PR and CI |
| `verify-merge-ref` | Print the head to pin a merge to, or confirm after a merge that the work is on main |
| `pr-wait` | Wait on a pull request over REST and print one terminal state: merged, red, closed, blocked or held-by-review |
| `plan-deps` | Write the blocked-by links accepted ADRs declare onto the tracker |
| `board-ready` | Move the work a closed blocker freed, or the top of the backlog, into the board's Ready lane |
| `board-flow` | Move an issue's card to the lane an issue or pull request event decides |
| `board-id` | Print the board's node id from config |
| `owned-jobs` | Print the workflow jobs the scaffold owns, for this project's config |
| `board-init` | Make this repository's project board and write its ids into the config |
| `ci-reading` | Print a merged pull request's CI breakdown — per-check time, queue, critical path, re-runs |
| `specs-changed` | Whether anything under specs/ changed between the last successful specs-placed run and main |
| `board-intake-move` | Move a board item to a column, verified in the item and in the board's search index |
| `unaccounted-work` | Undone work declared in prose that no open issue covers |
| `intake` | Run each intake source and print its reading, MEASURED or UNMEASURED |
| `feature-map` | Render a feature manifest as one self-contained page of overview and drill-down cards |
| `revert-rate` | Reverts per merge over a window, beside the git command |
| `guardrail-rates` | Revert and incident rates over a window and the one before it, and whether either rose |
| `audit-closing-references` | Refuse a pull request whose closing reference GitHub will not act on, or that closes no issue |
| `close-merged-references` | Close the issues a pull request merged by automation declares |
| `criterion-successor` | File a successor for each criterion a closed issue leaves owed by nobody |
| `sync-spec-tests` | Regenerate the conformity suite from the specs |
| `generate-code-map` | Regenerate CODE-MAP.md from the source tree |
| `extract-constraints` | Extract constraints from a project's docs into agent rules |
| `finding-promotion` | Turn a review finding that names real work into a spec criterion |
| `claim-files` | Claim the files an issue will change, so parallel agents do not collide |
| `ai-review-findings` | Adjudicate an AI review's findings payload — exits non-zero on a blocking finding |
| `ai-review-threads` | Post an AI review's findings onto the pull request's diff as review threads |
| `ai-review-merge-drafts` | Merge an AI review round's drafts into one payload — their union, duplicates removed |
| `ai-review-answered` | Set the ai-review-answered commit status from a pull request's finding threads |
| `record-ai-review-unmeasured` | Record WHICH kind of unmeasured each unmeasured AI-review round was |
| `read-review-execution` | Read what an AI review run did — tool calls by name, reviews posted — and refuse on UNMEASURED |
