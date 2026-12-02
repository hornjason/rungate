---
doc-type: adr
status: accepted
created: 2026-12-02
updated: 2026-12-02
---

# ADR-039 — Rungate is split into packages along its import closures, built from one table in this repository

## Status

**Written 2026-12-02 with `status: accepted` set for Jason's merge, which is the acceptance** (`.claude/rules/alignment-process.md`, step 2). Filed as #3071 from Jason's 2026-11-29 ask: "we keep expanding rungate capability, but we've got to function on individual pieces of this as separate NPM installs." Worker rg-w126 drafted it. Nothing is split out until the merge, and the npm scope (decision 6) is still Jason's to name before the first publish. Decisions 1-5 are the drafter's recommendation, the shape Jason is asked to accept or change at merge.

This ADR does not restate ADR-028's feature map. The map is the per-consumer view of a consumer's features. This one is about rungate's own commands.

## Context

Rungate 0.8.51 is one package: one bin (`rungate`), 55 scripts under `files`, and `bin/`, `lib/` (295 files), `gates/`, `hooks/`, `prompts/`, `config/` and `templates/` published whole. A consumer that wants one command installs all of it.

Measured on 2026-12-02 at `bfdd8874`, by reading each of the 55 published scripts' static `import` chain (every `from "./…"`, `import("./…")` and `import "./…"` whose target is a `.ts` file in this tree; paths built at run time and scripts one spawns are **not** followed, so each count is a floor). The raw per-script counts are on the flow page:

| Group (commands) | Files its scripts reach | Reached by no other group |
|---|---|---|
| worktrees and claims: `worktree-census`, `worktree-sweep`, `claim-files`, `verify-merge-ref` | 7 | 5 |
| review: `ai-review-findings`, `ai-review-threads`, `ai-review-merge-drafts`, `record-ai-review-unmeasured`, `read-review-execution`, `arbitrate-finding` | 50 | 18 |
| instruction surface: `generate-code-map`, `check-instruction-surface`, `extract-constraints`, `prompt-audit`, `audit-transcript` | 72 | 26 |
| spec tools: `create-spec`, `create-sc`, `convert-spec`, `split-spec`, `audit-specs`, `audit-spec-evidence`, `sync-sc-status`, `sync-spec-tests`, `detect-sc-drift`, `create-success` | 66 | not counted: the rest of this table is built on it |
| board and planning: the `board-*` commands, `plan-spec`, `plan-issues`, `plan-deps`, `criterion-*`, `intake`, `consumer-triage`, `work-status`, `status-view`, `unaccounted-work`, `close-merged-references`, `audit-closing-references` | 119 | not counted |

- **The shared kernel is the spec model, not the board.** 27 files are reached by a quarter or more of the 55 scripts, and the most shared are `lib/markdown-fence.ts` (33 scripts), `lib/strip-js-comments.ts` (29), `lib/github.ts`, `lib/sc-ids.ts` and `lib/spec-evidence.ts` (28 each). Most of the 27 read specs, criteria or issue shape. A package of spec tools would therefore carry nearly everything a consumer needs anyway.
- **32 of the review group's 50 files are also board files.** The review commands are small on their own and large through `lib/issue-filing-gate.ts`, `lib/issue-decomposition.ts` and their neighbours.
- **Third-party dependencies are few and fall out cleanly.** `@octokit/rest` is reached by review, board and instruction-surface closures; `unbash` by review and board; `acorn` by instruction surface; `zod` by most; worktrees reach none (an import scan of each closure).
- **Consumers run few of the commands.** In the workflows scaffold generated into DailyBriefDashboard (12 of its 16 workflow files call `bunx rungate@0.8.51 <command>`): `board-id` 7 times, `plan-issues` 6, `board-mirror` 6, `board-ready` 3, `ai-review-findings` 3, then 16 more commands once or twice (`plan-spec`, `plan-deps`, `criterion-successor`, `board-flow`, `criterion-label`, `consumer-triage`, `intake`, `board-intake-move`, `audit-closing-references`, `audit-spec-evidence`, `close-merged-references`, the other `ai-review-*`, `scaffold`, `board-init`). In agentgrit: `ai-review-findings` only. No consumer workflow, `package.json` script, settings file or rungate config calls a `worktree-*`, `claim-files` or `generate-code-map` command. That reads two consumers' call sites, not their editors or their hands, and a command run by hand from a terminal is unmeasured.
- **The one consumer that is not a full adopter wants one group.** agentgrit takes the whole package for the review's findings step, which is the clearest case for a standalone install.

## Decision

Rungate stays one repository and one version number, and publishes more than one package from it:

1. The packages are **built from one boundary table** in `config/package-boundaries.json`, which names the commands each package owns. A build step assembles each package's tarball from the table: the owned scripts plus every file their import closure reaches, copied in. Source files do not move, and no hand-kept `files` list exists per package.
2. A package **vendors its closure**, so installing one piece needs no other rungate package. All packages are released at the same version, so vendored copies of a shared kernel file are the same bytes.
3. The `rungate` package keeps its name and its bin, and keeps the spec tools, scaffold, conformity, gates and hooks. `bunx rungate@X <command>` still resolves every command: for one owned by a split-out package it runs the command when the package is present, and otherwise exits non-zero naming the one package to install.
4. The first split-outs, in this order:
   - **worktrees** (7 files, no third-party dependency): the cheapest, and the one that proves the build and the dispatcher.
   - **review**: the group the one standalone consumer wants.
   - **instruction-surface**: not run by any consumer workflow, so it can move without a consumer noticing.
   - **board** (planning and board commands, last): the largest and the one every generated workflow calls, so the workflows must name the package each command comes from before it moves.
5. A test refuses a boundary table that assigns a script to no package or to two, and refuses a package whose closure reaches a file outside its own set (SC-2833).

## Decisions

1. **One table, one repository, one version, with the packages assembled by a build step — the drafter recommends.** The smallest change that gives consumers separate installs: no file moves, no workspace layout, no cross-package version matrix. Splitting into several repositories or hand-written package manifests would each reintroduce the drift ADR-028 names for hand-typed lists.
2. **Packages vendor their import closure instead of depending on `rungate` — the drafter recommends.** The shared kernel is 27 files and a dependency on `rungate` would make every piece install everything, which is the problem. The cost is duplicated bytes across tarballs. Lockstep versions bound the skew to nothing, and a later ADR can lift a kernel package out if the duplication hurts.
3. **The spec tools stay in `rungate` — the drafter recommends.** Their 66-file closure is the kernel; splitting them out would create a package every other package's users also need.
4. **`rungate` forwards to the package that owns a command rather than breaking — the drafter recommends.** Consumer workflows generated at 0.8.51 call `bunx rungate@X <command>`, and 21 distinct commands run in them. A forwarded command that names the package to install is a message; a command that vanishes is an outage.
5. **Worktrees first, board last — the drafter recommends.** The order follows closure size (7, 50, 72, 119) and use (the board and planning commands are most of the 21 a generated workflow calls).
6. **The npm scope and names are Jason's — reserved.** `@rungate/*` needs an npm organisation this ADR cannot check or create, and publishing is outward and irreversible. Row 1 of the plan uses working names (`worktrees`, `review`, `instruction-surface`, `board`) in the table. No package is published until Jason names the scope on #3071 in his own words.
7. **No package is split out before Jason has merged this ADR — Jason decided** (issue #3071, "How we will know").

## Not decided here

- **How a package is published**: version, tag and release-candidate rules are `docs/guides/RELEASING.md` and ADR-036. The build's output has to fit them, and the issue that adds the first package must say how.
- **Whether to lift a kernel package** (the 27 shared files) once two vendored copies have drifted or the tarballs are too large. Not measured yet.
- **Dynamic imports and spawned scripts.** The closures above follow static imports only; a script that runs another by path is not followed. The boundary test (SC-2833) reads the same imports, so a spawn it cannot see is a gap the first package's own test run has to find.
- **Consumers' hand-run commands.** Which commands a person types from a terminal is not in any repository; the issue that moves the board package should ask the consumers' owners.
- **Splitting `finding-promotion` and `scaffold`** (61 and 122 files reached): they stay in `rungate`.

## Criteria

- SC-2833: A boundary table assigns every script a package's `files` publishes to exactly one package, and a test refuses a script in none or in two, and a package whose import closure reaches a file the table gives to a different package that it does not vendor (behavioral)
- SC-2834: Running a command whose script belongs to a split-out package on a machine where only core is installed exits non-zero and prints the one package to install, and the same command runs when the package is present (behavioral)
- SC-2835: The worktrees package builds from the boundary table and runs worktree-census, worktree-sweep, claim-files and verify-merge-ref in a directory where no other rungate package is installed (behavioral)
- SC-2836: The review package builds from the boundary table and runs ai-review-findings, ai-review-threads and ai-review-merge-drafts in a repository that has no other rungate package installed (behavioral)
- SC-2837: The instruction-surface package builds from the boundary table and runs generate-code-map and check-instruction-surface in a directory where no other rungate package is installed (behavioral)
- SC-2838: The board package builds from the boundary table and runs the board and planning commands a consumer workflow calls in a repository that has no other rungate package installed, and the generated workflows name the package each command comes from (behavioral)

## Decomposition

One row per package boundary, plus the table and the dispatcher they all need. Every Files cell is a floor: the issue that finds it needs more than nine files splits itself (rule 3 of `AGENTS.md`). A row orders behind another by its criterion id.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| SC-2833 | Boundary table assigns every published script to one package and a test refuses overlap | config/package-boundaries.json, lib/package-boundaries.ts, test/package-boundaries.test.ts | — | — |
| SC-2834 | Rungate forwards a command to its package or names the package to install | bin/rungate.ts, lib/cli-commands.ts, lib/package-dispatch.ts, test/package-dispatch.test.ts | — | SC-2833 |
| SC-2835 | Worktrees package is built from the table and runs on its own | scripts/build-packages.ts, lib/package-build.ts, config/package-boundaries.json, package.json, test/package-build.test.ts, test/package-worktrees.test.ts | — | SC-2834 |
| SC-2836 | Review package is built from the table and runs on its own | config/package-boundaries.json, test/package-review.test.ts | — | SC-2835 |
| SC-2837 | Instruction-surface package is built from the table and runs on its own | config/package-boundaries.json, test/package-instruction-surface.test.ts | — | SC-2835 |
| SC-2838 | Board package is built from the table and generated workflows name each command's package | config/package-boundaries.json, lib/scaffold/adr-accepted-workflow.ts, lib/scaffold/specs-placed-workflow.ts, lib/scaffold/intake-workflow.ts, test/package-board.test.ts | — | SC-2836, SC-2837 |

Evidence for a reviewer: the per-script closure sizes are on `docs/adr/ADR-039-flow.html`, and the method is the Context paragraph's. DailyBriefDashboard's counts come from `grep -rhoE 'rungate(@[^ ]+)? [a-z][a-z-]+' .github/workflows` there at its 2026-12-02 `main`.
