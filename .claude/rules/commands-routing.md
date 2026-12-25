---
description: Every command the rungate CLI exposes in this project, generated from its command registry
paths:
  - "bin/**"
  - "lib/cli-commands.ts"
  - "package.json"
  - "specs/**"
generated-sha: aa8b48af61785eb0
---

## Command Routing

Generated from the CLI's command registry. Run one as
`bun bin/rungate.ts <command>`; `--help` prints its arguments.

| Command | What it does |
|---------|--------------|
| `scaffold` | Generate or refresh a project's agent files, rules and conformity suite. Without --fix, scaffold rehearses against a discarded copy and writes nothing to the tree; --fix writes. --board, --hold-labels, --bot and the repository-setting flags write to GitHub and the config only with --fix; an audit refuses them. |
| `install-hooks` | Install only the generated git hooks (pre-commit, pre-push) into this checkout, keeping any hand-written hook |
| `create-spec` | Create a spec file with the required frontmatter |
| `create-success` | Seed SUCCESS.md — what this project is for, and the claims that prove it |
| `prompt-audit` | Lint what this project's agents load; draft rungate's findings as upstream reports |
| `create-sc` | Write a success-criterion line from a registered pattern, or a behavioural one as stated |
| `convert-spec` | Convert an existing document into a testable spec |
| `audit-specs` | Report which success criteria are matched, unmatched or uncovered |
| `sync-sc-status` | Tick each criterion a passing test claims, in this project's specs |
| `junit-failures` | Name the failing cases of a test shard from its JUnit report |
| `audit-spec-evidence` | Refuse a ticked criterion that does not name what proved it |
| `plan-spec` | Derive a repo's milestones from each criterion's placement line |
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
| `run-recorder` | Run a needs-run criterion's declared reading command and record proved-by: run on exit 0 |
| `verify-merge-ref` | Print the head to pin a merge to, or confirm after a merge that the work is on main |
| `pr-wait` | Wait on a PR and print one terminal state: merged, red, closed, blocked or held-by-review |
| `upgrade` | Set the rungate pin in package.json, bun.lock and a tracked package-lock.json, run that version's scaffold --fix, open one rungate-upgrade pull request and arm squash auto-merge on it |
| `plan-deps` | Write the blocked-by links accepted ADRs declare onto the tracker |
| `board-ready` | Move work a closed blocker freed, or the backlog's top, into the Ready lane |
| `board-flow` | Move an issue's card to the lane an issue or pull request event decides |
| `board-id` | Print the board's node id from config |
| `owned-jobs` | Print the workflow jobs the scaffold owns, for this project's config |
| `board-init` | Make this repository's project board and write its ids into the config |
| `ci-reading` | Print a merged PR's CI breakdown: time, queue, critical path |
| `specs-changed` | Whether specs/ changed between the last successful specs-placed run and main |
| `board-intake-move` | Move a board item to a column, verified in the item and in the board's search index |
| `unaccounted-work` | Undone work declared in prose that no open issue covers |
| `upgrade-owed` | What a rungate upgrade asks of the repository settings that the tree before it did not: required checks and variables |
| `intake` | Run each intake source and print its reading, MEASURED or UNMEASURED |
| `feature-map` | Render a feature manifest as one self-contained page of overview and drill-down cards |
| `revert-rate` | Reverts per merge over a window, beside the git command |
| `guardrail-rates` | Revert and incident rates over a window and the one before it, and whether either rose |
| `audit-closing-references` | Refuse a PR whose closing reference GitHub ignores, or that closes no issue |
| `close-merged-references` | Close the issues a pull request merged by automation declares |
| `criterion-successor` | File a successor for each criterion a closed issue leaves owed by nobody |
| `sync-spec-tests` | Regenerate the conformity suite from specs |
| `generate-code-map` | Regenerate CODE-MAP.md from the source tree |
| `extract-constraints` | Extract constraints from a project's docs into rules |
| `finding-promotion` | Turn a review finding naming real work into a spec criterion |
| `claim-files` | Claim the files an issue will change, so parallel agents don't collide |
| `ai-review-findings` | Adjudicate an AI review's findings payload; non-zero on a blocking finding |
| `ai-review-threads` | Post an AI review's findings onto the PR's diff as review threads |
| `ai-review-merge-drafts` | Merge an AI review round's drafts into one payload, duplicates removed |
| `ai-review-fanout` | Run an AI review round's reviewer sessions at once, each in its own copy of the tree |
| `ai-review-answered` | Set the answered status from finding threads |
| `ai-review-reply` | List the finding threads that owe a reply, or post one reply to one |
| `ai-review-waiver` | Decide whether the override label may waive a blocked AI review |
| `record-ai-review-unmeasured` | Record which kind of unmeasured each AI-review round was |
| `read-review-execution` | Read what an AI review run did — tool calls, reviews posted; refuse on UNMEASURED |
| `same-finding-pairs` | Write the same-finding questions the verifier group votes on, or list the pairs its ballots voted on |
