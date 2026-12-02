---
doc-type: adr
status: accepted
created: 2026-12-02
updated: 2026-12-02
---

# ADR-039 — Rungate is split into packages along its import closures, built from one table in this repository

## Status

**Written 2026-12-02 with `status: accepted` set for Jason's merge, which is the acceptance** (`.claude/rules/alignment-process.md`, step 2). Filed as #3071 from Jason's 2026-11-29 ask: "we keep expanding rungate capability, but we've got to function on individual pieces of this as separate NPM installs." Worker rg-w126 drafted it. Nothing is split out until the merge, and the npm scope (decision 7) is Jason's to name before the first publish. Decisions 1-6 are the drafter's recommendation, the shape Jason is asked to accept or change at merge.

## Context

Rungate 0.8.51 is one package: one bin (`rungate`), 55 scripts under `files`, and `bin/`, `lib/` (327 files), `gates/`, `hooks/`, `prompts/`, `config/` and `templates/` published whole. A consumer that wants one command installs all of it.

Measured on 2026-12-02 at `bfdd8874` by following each published script's static imports (every `from "./…"`, `import("./…")` and `import "./…"` whose target is a `.ts` file in this tree). Paths built at run time, files read at run time and scripts one spawns are **not** followed, so each count is a floor. The per-script counts are on the flow page.

| Package | Commands | Files reached | Also reached by what stays in `rungate` | Third-party dependencies |
|---|---|---|---|---|
| `rungate` (core) | the 25 below | 230 | — | `@octokit/rest`, `acorn`, `unbash`, `zod` |
| worktrees | `claim-files`, `verify-merge-ref` | 4 | 1 | none |
| review | `ai-review-findings`, `ai-review-threads`, `ai-review-merge-drafts`, `record-ai-review-unmeasured`, `read-review-execution`, `arbitrate-finding` | 50 | 31 | `@octokit/rest`, `unbash`, `zod` |
| board | the 22 board, planning, intake and closing commands (nine are `board-*`) (listed in decision 4) | 119 | 76 | `@octokit/rest`, `unbash`, `zod` |

**What stays in `rungate`, and why each one does** (25 of the 55 scripts; every published script is in this table or the one above):

- the **spec tools**, 10: `create-spec`, `create-success`, `create-sc`, `convert-spec`, `split-spec`, `audit-specs`, `audit-spec-evidence`, `sync-sc-status`, `sync-spec-tests`, `detect-sc-drift`. Their closure is the kernel (below).
- **scaffold and install health**: `scaffold-project`, `check-installed-hook-currency`, `owned-jobs`, `finding-promotion` (`scaffold-project` alone reaches 122 files).
- **imported by core code**: `check-instruction-surface` and `extract-constraints` (`lib/conformity.ts` and `lib/scaffold/steps.ts` import them, and `rungate/lib/conformity` is a public `exports` subpath consumers' tests import); `audit-transcript`, `worktree-census` and `worktree-sweep` (core's closure reaches them; a hook, `hooks/StaleTTLCleanup.hook.ts`, imports the sweep).
- **instruction surface, not split**: `generate-code-map` and `prompt-audit` reach 57 files, and 52 of those are files core also reaches. Five files would be the package's own.
- **rates and CI readings**: `ci-reading`, `specs-changed`, `revert-rate`, `guardrail-rates`: small, called from core's workflows, and no group of their own.

Also:

- **The shared kernel is the spec model, not the board.** 27 files are reached by a quarter or more of the 55 scripts, and the most shared are `lib/markdown-fence.ts` (33 scripts), `lib/strip-js-comments.ts` (29), and `lib/github.ts`, `lib/sc-ids.ts` and `lib/spec-evidence.ts` (28 each). Most read specs, criteria or issue shape.
- **31 of review's 50 files are core files too**, mostly the issue-filing gate and its neighbours (`lib/issue-filing-gate.ts`, `lib/issue-decomposition.ts`, `lib/issue-shape.ts`). A review package is therefore small on its own and large through the kernel, which is why decision 2 vendors.
- **Consumers run few of the commands.** 12 of DailyBriefDashboard's 16 workflow files call `bunx rungate@0.8.51 <command>`, always from a fresh `mktemp -d` directory. They call 19 distinct commands (`grep -rhoE 'bunx rungate@[^ ]+ [a-z][a-z-]+' .github/workflows` there at its 2026-12-02 `main`): `plan-issues`, `board-mirror` and `board-id` six times each, `ai-review-findings` three, `plan-spec`, `plan-deps`, `criterion-successor` and `board-ready` twice each, the rest once. 18 of the 19 are board, planning or review commands; the other is `audit-spec-evidence`, which stays in core. No consumer workflow, `package.json` script, settings file or rungate config in either consumer calls `worktree-*`, `claim-files` or `generate-code-map`. That reads call sites only; a command typed by hand is unmeasured.
- **agentgrit runs no rungate command.** Its `ai-review.yml:21` has a comment that `ai-review-findings` is reachable and "no step in this job runs it". Its coupling is `package.json` (`rungate` pinned from git) and tests that import `rungate/lib/conformity`. So no consumer yet wants a single group, and the order of work below follows closure size and consumer use, not a consumer's request.
- **ADR-028's feature map does not bear on these boundaries.** It maps a consumer's own features. The unit here is rungate's commands, and the import closure is the structure that decides what a package must carry.

## Decision

Rungate stays one repository and one version number, and publishes more than one package from it:

1. The packages are **built from one boundary table** in `config/package-boundaries.json`, which names the commands each package owns. A build step assembles each package's tarball: the owned scripts plus every file their imports and runtime file reads reach (`lib/package-closure.ts` already reads both), copied in. Source files do not move, and no hand-kept `files` list exists per package.
2. A package **vendors its closure**, so installing one piece needs no other rungate package. All packages are released at one version, so a kernel file vendored in two packages is the same bytes in both.
3. **`rungate` keeps its name and bin** and everything the table does not give away: the spec tools, scaffold, conformity, gates, hooks and the commands listed above. `bunx rungate@X <command>` still resolves every command. For one a split-out package owns, `rungate` runs `bunx <package>@X <command>`, the same version `X` it is, and exits non-zero naming the package if it cannot be fetched. That is what keeps the workflows already generated into consumers working: they call `bunx rungate@<pinned> <command>` from an empty directory, where no sibling package is installed.
4. **Three packages split out**, in this order: **worktrees** (`claim-files`, `verify-merge-ref`), then **review**, then **board** (`board-mirror`, `board-conformance`, `board-snapshot`, `board-scope`, `board-ready`, `board-flow`, `board-id`, `board-init`, `board-intake-move`, `status-view`, `work-status`, `consumer-triage`, `intake`, `unaccounted-work`, `criterion-successor`, `close-merged-references`, `audit-closing-references`, `plan-spec`, `plan-issues`, `plan-deps`, `criterion-label`, `criterion-inventory`).
5. **Two tests keep the table true**: one refuses a command in no package or two, and a package that does not ship what its scripts reach (SC-2833); one holds `rungate` itself to the same rule, so a command or hook that stays in it cannot reach a file the table gave away (SC-2837).

## Decisions

1. **One table, one repository, one version, with the packages assembled by a build step — the drafter recommends.** The smallest change that gives separate installs: no file moves, no workspace layout, no cross-package version matrix. Several repositories or hand-written package manifests would reintroduce the drift ADR-028 names for hand-typed lists.
2. **Packages vendor their import closure instead of depending on `rungate` — the drafter recommends.** The kernel is 27 files, and review shares 31 of its 50 with core. A dependency on `rungate` would make every piece install everything, which is the problem. The cost is duplicated bytes across tarballs; lockstep versions bound the skew, and a later ADR can lift a kernel package out if the duplication hurts.
3. **The forwarder installs the package at its own version — the drafter recommends.** Old workflows call `bunx rungate@<pinned> <command>` from an empty directory, so a forwarder that only checks for an installed package would fail in every one of them. Forwarding to `bunx <package>@<same version>` costs one extra install in CI and no re-scaffold. A consumer that re-scaffolds later may call the package directly; that is an option, not part of this plan.
4. **Instruction surface does not split, and the spec tools, scaffold and rate readings stay — the drafter recommends.** Each is reached by core code or shares most of its closure with it (table above). The measurement may change; "Not decided" says what would reopen it.
5. **Worktrees first, board last — the drafter recommends.** The order follows closure size (4, 50, 119) and use: 18 of the 19 commands a generated workflow calls are board, planning or review commands, so the board package is the one every consumer feels. It moves after the build and forwarder have been proved on the cheapest package and on review.
6. **Forwarding rather than breaking — the drafter recommends.** A forwarded command works; a command that vanishes is an outage in every generated workflow at once.
7. **The npm scope and names are Jason's — reserved.** `@rungate/*` needs an npm organisation this ADR cannot check or create, and publishing is outward and irreversible. The table uses working names (`worktrees`, `review`, `board`). No package is published until Jason names the scope on #3071 in his own words.
8. **No package is split out before Jason has merged this ADR — Jason decided** (issue #3071, "How we will know").

## Not decided here

- **How a package is published**: version, tag and release-candidate rules are `docs/guides/RELEASING.md` and ADR-036. The issue that adds the first package must say how its output fits them.
- **Whether to lift a kernel package** (the 27 shared files) once two vendored copies have drifted or the tarballs are too large. Not measured yet.
- **Reopening the instruction-surface split.** If `generate-code-map` or `prompt-audit` gain closure files core does not reach (5 of 57 today), or a consumer asks for the code map alone, it becomes a fourth package by one row.
- **Dynamic imports and spawned scripts.** The counts above follow static imports; a script that runs another by path is not followed. SC-2833's closure rule reads imports and runtime file reads the way `lib/package-closure.ts` does, so a spawn it cannot see is a gap the first package's own run has to find.
- **Consumers' hand-run commands.** Not in any repository. The issue that moves the board package should ask the consumers' owners.
- **Calling a package directly from re-scaffolded workflows.** Decision 3 makes it optional; a later issue can do it for the commands each consumer calls.

## Criteria

- SC-2833: A boundary table gives every published command to exactly one package, and a test refuses a command in none or in two, and refuses a package that does not ship every file its scripts' imports and runtime file reads reach, as `lib/package-closure.ts` reads them (behavioral)
- SC-2834: Running a command that a split-out package owns through `bunx rungate@<version>` in an empty directory runs it from that package at the same version, and when the package cannot be fetched it exits non-zero naming the package (behavioral)
- SC-2835: The worktrees package builds from the boundary table and runs claim-files and verify-merge-ref in a directory where no other rungate package is installed (behavioral)
- SC-2836: The review package builds from the boundary table and runs ai-review-findings, ai-review-threads and ai-review-merge-drafts in a repository that has no other rungate package installed (behavioral)
- SC-2837: The `rungate` package is held to the same closure rule as the others: a command or hook that stays in it, such as the stale-worktree sweep a hook imports, reaches no file the boundary table gives to another package (behavioral)
- SC-2838: The board package builds from the boundary table and runs the board and planning commands a consumer workflow calls in a repository that has no other rungate package installed (behavioral)

## Decomposition

One row per package boundary, plus the table, the forwarder and the check on `rungate` itself. Every Files cell is a floor: the issue that finds it needs more than nine files splits itself (rule 3 of `AGENTS.md`). A row orders behind another by that row's Outcome text, which every version of the tool accepts.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| SC-2833 | Boundary table gives every published command to one package and a test refuses overlap and gaps | config/package-boundaries.json, lib/package-boundaries.ts, test/package-boundaries.test.ts | — | — |
| SC-2837 | Rungate itself is held to the closure rule the packages are held to | lib/package-boundaries.ts, hooks/StaleTTLCleanup.hook.ts, test/package-core-closure.test.ts | — | Boundary table gives every published command to one package and a test refuses overlap and gaps |
| SC-2834 | Rungate runs a split-out package's command at its own version or names the package | bin/rungate.ts, lib/cli-commands.ts, lib/package-dispatch.ts, test/package-dispatch.test.ts, test/cli-contract.test.ts | — | Boundary table gives every published command to one package and a test refuses overlap and gaps |
| SC-2835 | Worktrees package is built from the table and runs on its own | scripts/build-packages.ts, lib/package-build.ts, config/package-boundaries.json, package.json, test/package-build.test.ts, test/package-worktrees.test.ts | — | Rungate runs a split-out package's command at its own version or names the package, Rungate itself is held to the closure rule the packages are held to |
| SC-2836 | Review package is built from the table and runs on its own | config/package-boundaries.json, test/package-review.test.ts | — | Worktrees package is built from the table and runs on its own |
| SC-2838 | Board package is built from the table and runs on its own | config/package-boundaries.json, test/package-board.test.ts | — | Review package is built from the table and runs on its own |

Evidence for a reviewer: per-script closure sizes are on `docs/adr/ADR-039-flow.html`; the method is the Context paragraph's. DailyBriefDashboard's counts come from the `grep` in the Context bullet, and agentgrit's from `.github/workflows/ai-review.yml:21` there.
