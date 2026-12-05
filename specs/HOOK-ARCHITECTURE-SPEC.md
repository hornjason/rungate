---
doc-type: spec
status: draft
owner: jason
created: 2026-09-21
updated: 2026-09-21
governs: Hook architecture — hooks as thin triggers delegating to lib/ modules, not deep logic in hook files
testable: true
compliance: strict
board-scope: deferred
---

# Hook Architecture

## Problem Statement

RunGate has 10 hooks (1,634 lines total). Most are reasonably sized (37–143 lines), but `AgentBriefGuard.hook.ts` is 586 lines — more code than most lib/ modules. It contains validation logic, template comparison, brief assembly, and error reporting that should live in `lib/` where it's testable, reusable, and not coupled to the hook trigger mechanism.

Hooks should follow the same deep module / thin consumer pattern that the migration just proved works for tests: the hook is a thin trigger (detect event → call lib function → report result), the logic lives in a deep module.

## Design Decisions

| # | Decision | Rationale |
|---|----------|-----------|
| D-1 | Hooks are thin triggers — under 50 lines each | Hooks detect an event and call a lib function. Logic in hooks is untestable without simulating the hook trigger |
| D-2 | Hook logic extracted to `lib/` modules | Validation, assembly, and reporting logic moves to lib/ where it's importable and testable |
| D-3 | AgentBriefGuard split: validation in lib/, trigger in hook | 586 lines → ~50 line hook + ~400 line `lib/brief-validator.ts` |
| D-4 | Every hook has a governing spec | Currently hooks have no spec coverage. Each hook should trace to an SC |

## Current State

This table covers the hooks this repository owns. A second tree, `~/.pai/hooks`,
supplies 45 further registrations on Jason's machine and shares eight names with
this one. Which of those belong in the shipped package, which stay personal, and
which copy wins for each duplicate is classified in
`docs/research/hook-tree-classification.md` (#713). Read it before moving a hook
between trees — it also records that `hooks/` is absent from `package.json`'s
`files` array and that no entry here sets `deployToConsumers`, so SC-472's
deployment path currently reaches zero hooks.

| Hook | File | Lines | Governing SCs | Assessment |
|------|------|-------|---------------|-----------|
| AgentBriefGuard | AgentBriefGuard.hook.ts | 42 | SC-367, SC-370 | Deep logic in hook — extract to lib/. **Declared at USER scope since #1585; registered live in ~/.claude/settings.json (2026-11-15, #2225).** It reads and writes `WORK_DIR`/`BASE_DIR` (`~/.rungate`, `~/.claude`), so it guards machine state; its `project` registration never loaded in the worktree sessions where agents spawn agents. The repo no longer registers it (SC-518) and reports it UNMEASURED. The session-start hook-currency reading reports it if user settings stops registering it (#2229). |
| GateEnforcement | GateEnforcement.hook.ts | 92 | SC-369, SC-370 | Thin trigger — signal shaping and the doc-hygiene sweep live in lib/gate-enforcement.ts |
| AgentVerdictCapture | AgentVerdictCapture.hook.ts | 182 | SC-370, SC-371 | Acceptable |
| HookCurrency | HookCurrency.hook.ts | 149 | SC-370, SC-371 | Acceptable — **since #3067, when `RUNGATE_FOLDER_SYNC` is exactly `true` (opt-in, off by default since #3079's review round 4), it first fast-forwards the session's folder and each hook tree to origin/main when that is safe** (HEAD on main or a parked snapshot of origin/main, no git operation in progress, no tracked edits, no uchg/schg or filtered file in the update's path; a mode-only change is not an edit) and reports `updated <old>..<new> (N commits)` plus every merged commit that touched `hooks/`; anything else is reported and left alone, and no lock is ever changed. Logic in `syncFolderToOriginMain`; the write calls are exactly fetch and merge, each with `SYNC_WRITE_CONFIG` on top of the isolation. Then, **since #3729, it reinstalls every STALE managed git hook from the generator** (`refreshStaleHooks`: marker present and bytes differ; absent, hand-written and symlinked hooks are never written, and nothing is written from a generator tree behind `RUNGATE_HOOK_REFRESH_BASE`, default `origin/main`) so a merged generator change reaches the next push. Then two readings, both thin triggers: `scripts/check-installed-hook-currency.ts` for `.git/hooks` (#879) and `lib/hook-tree-currency.ts` for how old the tree a Claude Code registration resolves to is (#1216). Its git runner is `spawnGitRunner`, which is `lib/git-isolation.ts` in both projections — the directories it reads are by definition unsupervised, and git executes its own config |
| StaleTTLCleanup | StaleTTLCleanup.hook.ts | 170 | SC-370, SC-371 | Acceptable |
| CommitEnforcement | CommitEnforcement.hook.ts | 146 | SC-304, SC-370 | Acceptable |
| SpecSCGuard | SpecSCGuard.hook.ts | 123 | SC-370, SC-371 | Acceptable |
| IssueCloseGuard | IssueCloseGuard.hook.ts | 119 | SC-370, SC-371 | Acceptable |
| VerifyPhaseLock | VerifyPhaseLock.hook.ts | 84 | SC-370, SC-371 | Good |
| FilingIntentRelease | FilingIntentRelease.hook.ts | 68 | SC-370, SC-371 | Good — PostToolUseFailure on Bash (#3809); gives back a failed `gh issue create`'s intent by `tool_use_id`, logic in `releaseCommandIntents` |
| FilingIntentSettle | FilingIntentSettle.hook.ts | 52 | SC-370, SC-371 | Good — PostToolUse on Bash (#3821); records that a call ran, by `tool_use_id`, so an intent no Post event settled lapses after `ORPHAN_AFTER_MS` (a sibling-denied create never ran), logic in `settleCommandIntents` |
| AutoVerifyGate | AutoVerifyGate.hook.ts | 79 | SC-370, SC-371 | Good |
| PostCompact | PostCompact.hook.ts | 60 | SC-370, SC-371 | Good |
| MergeGuard | MergeGuard.hook.ts | 58 | SC-370, SC-371 | Good |
| TaskCompleted | TaskCompleted.hook.ts | 51 | SC-370, SC-372 | Good — logic in lib/task-completion-checks.ts |
| SpecConformityTrigger | SpecConformityTrigger.hook.ts | 43 | SC-370, SC-371 | Good — thin trigger pattern |
| WorkflowStateGuard | WorkflowStateGuard.hook.ts | 97 | SC-370, SC-371 | Ideal thin trigger. **Declared at USER scope since #1585; registered live in ~/.claude/settings.json (2026-11-15, #2225).** Its matcher has no project scoping and a live `workflow-state.json` is almost never inside the project root (`lib/bash-write-guard.ts`), so it guards machine-wide state; its `project` registration never fired while `GateResultProtection` fired on the same calls from user settings. The repo no longer registers it (SC-518) and reports it UNMEASURED. Consumers still receive it — deployment filters on `deployToConsumers`, not scope. The session-start hook-currency reading reports it if user settings stops registering it (#2229). |
| TestSuiteGuard | TestSuiteGuard.hook.ts | 45 | SC-473, SC-370, SC-625 | Ideal thin trigger — logic in lib/test-suite-lock.ts |
| TestSuiteRelease | TestSuiteRelease.hook.ts | 42 | SC-370, SC-516, SC-517, SC-518, SC-625 | Ideal thin trigger — logic in lib/test-suite-lock.ts. **Registered nowhere (#910)** |
| ProjectStateSync | ProjectStateSync.hook.ts | 43 | SC-370, SC-371 | Thin trigger — delegates to update-project-state.ts. **Registered nowhere (#910)** |
| TopLevelCdGuard | TopLevelCdGuard.hook.ts | 147 | SC-370, SC-371 | Thin trigger — the parse, the rung and the rewrite all live in lib/top-level-cd.ts. **Since #3039, `cd <dir> && <cmd>` is RUN as `(cd <dir> && <cmd>)` instead of refused:** "allow" only under `bypassPermissions`; in every other mode the hook returns `updatedInput` with no decision, so the rewritten command goes through the normal permission flow. A bare `cd`, and anything the rewrite cannot read, is still refused. Known limit: in `auto` mode a changed input with no decision can be denied, and a repeat runs the original. **Declared a HARD REFUSAL at USER scope (#992, reclassified by #1578); registered live since #1986.** Jason's decision on the refusal, taken with the measurement in hand rather than against it: 32.7% of 31,577 recorded commands carry a top-level `cd`, every one of them real, so it fires often by design. `#1040` built the WARN→FAIL ladder and took no rung; this takes `block` by moving `CD_GUARD_DEFAULT_MODE`, so `RUNGATE_CD_GUARD=warn\|off` still reverses it without code. Scoped to harnessed projects via lib/harness-project.ts. The refusal exits through `CD_GUARD_DECISION`, the single mutable site. **#1578 corrected the scope, and the correction is the interesting part.** #992 registered it at project scope reasoning that `${CLAUDE_PROJECT_DIR}` is the worktree and every worktree carries the committed `.claude/settings.json`. The worktree does carry it; the session does not load it. Measured in a worktree registering this hook: three bare `cd` calls unrefused, while user-scoped COMP-7 fired on the same `Bash` matcher in the same session, with the decider returning `block` when invoked by hand from that cwd. So it was green, registered and inert from #1050 to #1578. What a hook protects decides its scope, and this protects the SESSION's primary directory — machine-wide under SC-518, misclassified from the start. The repo no longer registers it in `.claude/settings.json` (SC-518: dual registration fires twice) and `test/hook-registration-reconciler.test.ts` reports it UNMEASURED every run, which is the honest reading rather than a loss. Registered live in ~/.claude/settings.json (measured 2026-11-11, #1986). The session-start hook-currency reading reports it if user settings stops registering it (#2229). |
| BunTestPathGuard | BunTestPathGuard.hook.ts | 107 | SC-370, SC-371, SC-2540, SC-2541, SC-2542, SC-2543, SC-2544, SC-2545, SC-2546, SC-2547 | Thin trigger — the parse, the stat and the rung all live in lib/bun-test-paths.ts. **Registered as a hard refusal at project scope (#1544).** `bun test` treats a path argument matching no file as a name FILTER and exits non-zero only when NOTHING matched, so `bun test <real> <absent>` exits 0 and prints a pass total. Measured on bun 1.3.14 in this tree: lone absent path → exit 1; real + absent → exit 0, `Ran 4 tests across 1 file`; real + `./`absent → exit 0 and no message at all, so the `./` prefix bun itself suggests is quieter than the bare form rather than louder and is not a remedy. The issue's headline reading of exit 0 for a LONE absent path did not reproduce — that came from a pipeline, where `$?` is the last element's. Bound to the Bash tool rather than a wrapper on a measurement: 55 sites in this tree exec `bun test` with a path argument and 49 are inside `test/`, so a wrapper covers 0 of them the day it lands and covers a hand-composed command never — and the failure that produced the issue was a hand-composed command. The declared gap is the complement: a spawn from inside a running process never reaches a PreToolUse hook. Three argument classes are skipped rather than resolved, because the hook sees the command before the shell expands it — globs, variables and substitutions, and anything not path-shaped (bun's bare-word name filter is legitimate). A path is resolved against EVERY candidate root — the tool call's cwd plus every `cd` target the command names — and refused only when absent under all of them; see SC-2545 for why that replaces modelling subshell scoping, and for the AI review on PR #1562 that found the single-root reading wrong in both directions. `RUNGATE_BUN_TEST_PATH_GUARD=warn\|off` reverses it without code. The refusal exits through `BUN_TEST_PATH_GUARD_DECISION`, the single mutable site |
| SkillGuard | SkillGuard.hook.ts | 69 | SC-370, SC-371 | Good — migrated from `~/.pai/hooks` by #713. `BLOCKED_SKILLS` is the whole configuration; the keybindings-help position bias is a Claude Code platform defect, not a PAI one |
| HarnessAFKGate | HarnessAFKGate.hook.ts | 85 | SC-370, SC-371 | Good — migrated by #713. Reads `WORK_DIR` from hooks/lib/paths (`RUNGATE_WORK_DIR`, else `~/.rungate`), so it is rungate-owned. The `.pai` docstring claimed `MEMORY/WORK/`; corrected here |
| TeamInit | TeamInit.hook.ts | 85 | SC-370, SC-371 | Good — migrated by #713. Writes under Claude Code's own config dir, not a PAI one; idempotent, exits 0 on every error path |
| ActionVerificationGate | ActionVerificationGate.hook.ts | 89 | SC-370, SC-371 | Good — migrated by #713. No file I/O and no path resolution at all; the most portable of the nine PRODUCT hooks |
| GateResultProtection | GateResultProtection.hook.ts | 95 | SC-370, SC-371 | Good — migrated by #713, thinned 93→69 lines onto `lib/gate-result-protection.ts` by #1137, which found it failing open three ways: a literal-`includes` detector a space defeated, an unparseable Write ALLOWED by a bare `catch`, and the protected gate set enumerated a second time in `lib/gate-enforcement.ts`. Both enumerations now read `lib/gate-names.ts`. Pure rungate gate integrity; reads no path the tool call did not already name |
| BashWriteGuard | BashWriteGuard.hook.ts | 70 | SC-370, SC-371 | Thin trigger over `lib/bash-write-guard.ts`. **An accident guard, not a boundary** (ADR-027): a reader of command text cannot stop an agent that owns the files — a program written to a file and then run walks past it — so it stops the ordinary command that writes a gate artifact or a hook by mistake and stays out of the way of reads and fixture work, and CI decides merges. Every check is structural and per segment (#1120): what a segment writes, mutates in place or links, whether it runs an interpreter body, and whether its command word is `chmod`. A protected name under a fixed scratch root is a fixture when a shell write lands there by its real directory, and a command that makes a link has no exemption (ADR-027 decision 4); `ln` and `cp`'s link flags naming a protected artifact are refused by name. An interpreter body is refused when it names a protected artifact beside a declared write verb, wherever it points, and is read for nothing else (#2858). The run store and the trees hook registrations resolve to are subtracted from the exemption wherever they are (#1175). Swept over this machine's transcripts by `test/bash-write-guard.test.ts` and the pull requests that change it |
| DocHygiene | DocHygiene.hook.ts | 148 | SC-370, SC-371 | Acceptable — migrated by #713, thinned 220→135 lines onto `lib/frontmatter.ts`, which its own `.pai` header already named as the tested binding. Stamped `owner: jason` as a literal until #1119, which **omits the key** rather than sourcing it from config: nothing downstream reads it, so a config field would transport a value with no consumer. The three keys it still stamps are all inferable from the document or the clock |

The seven rows above are #713's migration of the PRODUCT-classified hooks in
`docs/research/hook-tree-classification.md`. Two of that classification's nine
were deliberately NOT migrated: `ForceBypassPermissions`, which forces
permission bypass onto every Agent spawn and is a decision about a consumer's
machine rather than a file move, and `HookIntegrity`, which hard-codes
`~/.pai/hooks` and `~/.claude` and duplicates `HookCurrency.hook.ts` — the
classification itself asks for those two to be reconciled rather than both
shipped.

`BashToolGuard` (COMP-7, "use Read, not cat/head/tail via Bash") had a row
here until #2939 retired it: Claude Code's Edit and Write tools refuse a file
that was not Read in the session, and its bypass-mode prompt tells the model
to read files with cat or head, so the guard refused 1,205 tool calls in 30
days and protected nothing the platform does not.

**Correctly scoped and still inert (#1585).** When #1579 moved
`TopLevelCdGuard` to user scope, its audit found five hooks still enabled at
project scope. #1585 moved the two that guard machine state. The other three
are correctly `project` and still never fire where the work happens, because
agent sessions run in worktrees and do not load project settings. Correct
classification does not make a hook run:

| hook | why it still never fires |
|---|---|
| `BunTestPathGuard` | shipped 2026-10-24 for a failure an agent made in a worktree; agent sessions do not load project scope, so it has never fired |
| `SpecSCGuard` | agent sessions are where specs get edited |
| `HookCurrency` | inert in worktree sessions |

Anything newly shipped at project scope lands in the same position for as
long as agent sessions do not load project settings.

## Which hooks a consumer receives (#1047)

Before #1047 the answer was **none**, in two independent ways and by nobody's
decision: `hooks/` was absent from `package.json`'s `files` array, so the
tarball carried no hook files; and **0 of 20** entries in
`.claude/rungate/hooks.json` set `deployToConsumers`, so SC-472's deployment
path — built, and wired into `lib/scaffold/defaults.ts`,
`lib/scaffold/rehearsal.ts` and `lib/scaffold/steps.ts` — reached zero hooks
on every run it has ever had. It reported success each time, because a
scaffold that installs no hooks is indistinguishable from a correct run on a
project that wanted none.

Both halves are fixed, and the second is the one that lasts. **Adding
`hooks/` to `files[]` alone would have closed the gap on paper and changed
nothing a consumer could observe** — `CLOSURE-1` asks whether a published
file's imports resolve, never whether anything runs, so it would have gone
green over a directory no consumer ever registers.

### The field is required

`HookRegistration.deployToConsumers` is a required `boolean`, for the reason
`scope` is (#479): optional makes *decided no* and *nobody looked* the same
value. `deployHooksToConsumers` reads it with `!== true`, so an omission
silently means no.

A `false` entry carries `notDeployedReason`, mirroring `disabledReason`. The
reason is also the only place the two kinds of *no* are told apart:

- **HARNESS-ONLY** — about this repository's own shared checkout, its
  worktree pool, or its swarm. A consumer should never receive it.
- **OPT-IN** — ships inside the tarball, registered by the project once it
  has the thing the hook guards (specs, an issue tracker, a gate salt).
  Deploying it by default would install a guard that declines on every call,
  which reads exactly like a guard that is not installed.

`test/hook-traceability.test.ts` AC-11 refuses an entry that omits the field,
AC-12 one that is `false` without a reason, AC-13 one marked to ship whose
file `files[]` does not publish, and AC-14 drives the classifier over all
three verdicts so a clean census cannot be a census of nothing.

### The deployment step can no longer report success over an empty set

`deployHooksToConsumers` had four silent `return`s and an `else` branch that
printed `SKIP: All hooks already deployed` when **nothing had been eligible**.
Each exit now leaves a reading, and an empty eligible set is `UNMEASURED`
naming how many entries were read and how many opted in — `0 deployed because
the project wanted none` and `0 deployed because nobody set the flag` are
different facts and only one of them is fine. A `DEPLOYED` line names the
hooks, because a count cannot be checked against a registry and a list can.

### A deployed entry is one Claude Code executes, pointing at a file the consumer has (#1088)

Until #1088 the **SHIPS** rows below were a claim the code did not deliver, in
two independent ways, while the run reported `DEPLOYED: 12 hooks`.

**The shape.** Claude Code nests event → matcher group → `hooks[]` →
`{ type: "command", command }`. The deployment pushed a bare `{ command }`
straight into the event array, which Claude Code does not recognise as a hook.
No test caught it because every reading went through `settingsCommands` in
`lib/hook-trees.ts`, which collects a `command` string at any depth — a
tolerance that is correct for a census and fatal as an acceptance test. The
repository's own reader and the authoritative one disagreed, and the one under
test was not the one that decides whether a guard runs.

**The path.** `${RUNGATE_HOOKS_DIR}` was expanded against the **harness**
root, so a consumer that installed rungate from npm received commands naming a
directory on the harness author's machine, and nothing checked that any file
was there. It is now resolved against the **consumer** —
`${CLAUDE_PROJECT_DIR}/node_modules/rungate/hooks`, or
`${CLAUDE_PROJECT_DIR}/hooks` when the consumer is the harness itself, decided
by `isHarnessItself` — and a hook whose file is not at the path being written
is `UNMEASURED` naming the hook and the path, with no entry written.

Three further readings the step did not have: a consumer entry that names one
of our hooks but executes a different file is a `CONFLICT` and is left alone,
not overwritten and not counted as deployed; an inert entry left by the old
shape is `REPAIRED` — removed and replaced, because reading it as "already
deployed" would strand every consumer that already received one; and a
**relative** consumer path that resolves outside the repository is refused
(an absolute one is the owner naming another tree on purpose, which stays
supported).

The acceptance evidence is a round trip through `executingHookCommands`, which
reads the schema strictly. It is deliberately a second binding beside
`settingsCommands` and the two must be able to disagree: their disagreement on
a bare `{ command }` is the whole defect, and a single tolerant reader cannot
witness it.

### Verdicts

**11 SHIP, 4 OPT-IN, 4 HARNESS-ONLY** (12 SHIP until #2939 retired BashToolGuard). `StaleTTLCleanup` was classified SHIP in the
first pass and corrected on review: the classification had been made from the
hook's header and first screen, and the destructive arm is behind an
`await import` sixty lines down. AC-15 in `test/hook-traceability.test.ts` is
the mechanical form of that correction — it walks what a shipping hook
reaches, through `await import` as well as `import … from`, and refuses a
remote-destructive git call. **Reading a hook's header is not classifying it.**

| Hook | Consumer | Why |
|---|---|---|
| TopLevelCdGuard | **SHIPS** | Registered in a scaffolded consumer's `.claude/settings.local.json` by `deployHooksToConsumers`. |
| TestSuiteGuard | **SHIPS** | Registered in a scaffolded consumer's `.claude/settings.local.json` by `deployHooksToConsumers`. |
| TestSuiteRelease | **SHIPS** | Registered in a scaffolded consumer's `.claude/settings.local.json` by `deployHooksToConsumers`. |
| AgentBriefGuard | **SHIPS** | Registered in a scaffolded consumer's `.claude/settings.local.json` by `deployHooksToConsumers`. |
| AgentVerdictCapture | **SHIPS** | Registered in a scaffolded consumer's `.claude/settings.local.json` by `deployHooksToConsumers`. |
| AutoVerifyGate | **SHIPS** | Registered in a scaffolded consumer's `.claude/settings.local.json` by `deployHooksToConsumers`. |
| CommitEnforcement | **SHIPS** | Registered in a scaffolded consumer's `.claude/settings.local.json` by `deployHooksToConsumers`. |
| GateEnforcement | **SHIPS** | Registered in a scaffolded consumer's `.claude/settings.local.json` by `deployHooksToConsumers`. |
| PostCompact | **SHIPS** | Registered in a scaffolded consumer's `.claude/settings.local.json` by `deployHooksToConsumers`. |
| HookCurrency | **SHIPS** | Registered in a scaffolded consumer's `.claude/settings.local.json` by `deployHooksToConsumers`. |
| WorkflowStateGuard | **SHIPS** | Registered in a scaffolded consumer's `.claude/settings.local.json` by `deployHooksToConsumers`. |
| IssueCloseGuard | OPT-IN | Couples to two things a fresh consumer does not have: a GitHub issue tracker wired to ship-gate, and the HMAC `.gate-salt` it validates PASS provenance against. With neither present it declines on every call, and a guard that declines on every call is indistinguishable from one that is not installed. It ships in the tarball; a project registers it once ship-gate runs against its tracker. |
| MergeGuard | OPT-IN | Reads `.ship-active` markers under WORK_DIR and a verify-gate PASS out of workflow-state.json; a project that has not run the ship loop has neither, so it warns about nothing. Ships in the tarball; register it once the ship loop runs. |
| StaleTTLCleanup | HARNESS-ONLY | Deletes remote branches at every SessionStart. Sixty lines below a header promising a file sweep, `await import('../lib/branch-cleanup.ts')` runs `cleanupStaleBranches({maxAgeDays: 7})`, which issues `git push origin --delete` per stale branch; the open-PR guard that is meant to spare one defaults its slug to `hornjason/pai-harness`, so on a consumer it answers about THIS repository and can never say stop. It fails OPEN for the consumer who HAS a token, since this repository is public. See the registry entry for what would have to change first. |
| SpecConformityTrigger | HARNESS-ONLY | A disabled entry that also claimed consumer deployment would be two answers to one question. Re-classify if and when it is re-enabled. |
| SpecSCGuard | OPT-IN | Validates new SC lines against `config/matcher-registry.json`, which means it has nothing to say until the project has specs carrying SCs. Ships in the tarball; register it once `specs/` exists. |
| TaskCompleted | HARNESS-ONLY | It spawns a CONCURRENT full suite, which is the thing lib/test-suite-lock.ts exists to prevent, so deploying it to a consumer would export the defect that disabled it here. Re-classify if and when it is re-enabled. |
| VerifyPhaseLock | OPT-IN | Blocks `gh issue create` during the VERIFY phase, so it presumes both a GitHub tracker and an active rungate workflow. Ships in the tarball; register it once the project ships through phases against a tracker. |
| FilingIntentRelease | OPT-IN | Paired with VerifyPhaseLock, which reserves the filing allowance this gives back when `gh issue create` fails. Ships in the tarball; register it wherever VerifyPhaseLock is registered. |
| FilingIntentSettle | OPT-IN | Paired with VerifyPhaseLock, whose PreToolUse reservation it settles when the call runs. Ships in the tarball; register it wherever VerifyPhaseLock is registered. |
| ProjectStateSync | HARNESS-ONLY | It execs `<projectRoot>/scripts/update-project-state.ts`, which `package.json` `files[]` does not publish, so on a consumer `projectStateTarget` returns `declined-no-generator` on every write — zero reading as success, the shape #1047 is about. And #910's #296 blast-radius question is open: it is registered on BOTH Write and Edit at user scope, so it would fire on every agent edit in a consumer's worktree, and PROJECT-STATE.md is DA-owned. Deploying it is blocked on publishing the generator AND closing #910; revisit on either, not on neither. |

## The workflow-state.json write contract (#1152)

Two hooks decide every `Write` or `Edit` whose `file_path` is
`workflow-state.json`, they match on the same matcher, and until #1152 nothing
in the repository said which answers what. This section is that statement. It
is **not** the contract — `test/workflow-state-write-contract.test.ts` is, and
it holds the same table as executed rows. Prose here and a table there is
deliberate: the one that can go stale is this one, and the other one goes red
when it does.

### Which tree the table was measured against (#713, #1216)

A decision table that does not name its tree has the defect it describes:
right about some bytes, silent about which. The contract measures
`<this tree>/hooks/` — the copies this repository owns and publishes — and the
test asserts that provenance rather than stating it, by resolving the paths it
spawned and refusing any that land outside the tree the suite runs from.

Which copy a *session* executes is a different question and cannot be answered
from a path, because every registration is spelled through a variable.
`registrationTree` in `lib/hook-trees.ts` answers which root a command is
*spelled* with; `lib/hook-target-tree.ts` answers which directory that root
names on the machine reading it. #999 is the cost of conflating them — the
spelling was right and the executing bytes were another tree's.

Resolved with `registeredTreeCensus` on 2026-10-22, `repoRoot` as the shared
primary checkout, reading `MEASURED` over four registrations with no
unresolved variables:

| hook | scope | spelled through | target |
|---|---|---|---|
| `WorkflowStateGuard` | project-settings | `CLAUDE_PROJECT_DIR` | in-repo |
| `WorkflowStateGuard` | repo-registry | `RUNGATE_HOOKS_DIR` | in-repo |
| `GateResultProtection` | user-settings, ×2 | `PAI_HOOKS_DIR` | **foreign** |

So the blanket guard's rows describe bytes that run. The specific guard's rows
describe bytes this repository owns that a session on this machine **does
not** execute — which is #713, and it means a merged fix to the repo copy does
not reach a live session. Nothing here claims anything about that other tree's
contents; it was not read, and the resolution is from the registration strings
and `env` blocks alone.

Two cautions for anyone repeating the reading:

- `RUNGATE_HOOKS_DIR` names the shared primary checkout, so the same
  registration reads `in-repo` from there and `foreign` from every agent
  worktree. A `foreign` verdict means nothing until you know which root
  produced it.
- An `in-repo` resolution does not make the bytes current. That checkout was
  measured 180 commits behind `origin/main` — #1216. `hook-target-tree`
  answers *which directory*, never *which commit*.

### Which commit the resolved directory is on (#1216)

`lib/hook-tree-currency.ts` answers the second caution above, and
`hooks/HookCurrency.hook.ts` prints it once per session beside #879's
installed-git-hook reading. The tree reading itself repairs nothing (the git-hook half reinstalls stale managed hooks since #3729): every git
invocation in it is a query, asserted as such, because silently moving code
somebody is executing removes the one moment they could have noticed.

Since #3067 the same hook can run a folder sync FIRST, which does fetch and
fast-forward. It is opt-in: it runs only when `RUNGATE_FOLDER_SYNC` is
exactly `true`, and with it off the hook still reinstalls stale git hooks (#3729) but moves no checkout.
When on, it fetches and fast-forwards the session's repository and each hook
tree's, when HEAD is on `main` or a parked snapshot of `origin/main` and
nothing is in the way, and reports every update it makes. So at SessionStart
a row for a synced tree is read against an `origin/main` fetched moments
earlier. The sync's roots come from the census read before the update: a
tree the update itself registers is not synced until the next session, and
this session reads it against its own unfetched `origin/main` — which, if
stale enough, reads `current`.

Three states, and the third never degrades to the first:

| state | means |
|---|---|
| `current` | the directory's HEAD contains every commit on the base |
| `behind` | N commits on the base are not in that HEAD — N, HEAD and the base SHA are all named |
| `unmeasured` | not a working tree, absent, the base ref does not resolve there, or uncommitted bytes under it |

Uncommitted changes can only block a `current` reading, never mask a
`behind` one. The base is the **target** directory's own `origin/main`, and
the reading does not fetch it — only the sync above does, and only for the
trees it was handed — which is why every line carries the base SHA: two rows
disagreeing about `origin/main` is then visible at a glance.

Read on this machine, 2026-10-23, from a worktree:

```
Hook tree currency: 0 current, 2 BEHIND, 0 UNMEASURED — of 2 director(ies) hook registrations execute from
  BEHIND 16:  /Users/jhorn/Projects/rg-hooks-live/hooks is at 7817f1df … [30 registration(s)]
  BEHIND 241: /Users/jhorn/Projects/rungate/hooks  is at bc56a7c2 … [4 registration(s)]
```

That is the same shared primary checkout the row above measured at 180, sixty
commits later, still executing four registrations. The live tree went stale
three times in one day on 2026-10-23 (`62536bd3` → `9f2080d6` → `7817f1df`),
which is the argument for a per-session reading rather than a one-off audit.

### Reading a directory nobody supervises means isolating git's config

Every invocation goes through `spawnGitRunner`, the one binding that applies
both projections of `lib/git-isolation.ts` and a per-call timeout. This is the
sharpest instance of #1001's lesson in the tree, and it comes from the
feature's own premise: the directories being read are the ones nothing is
watching — that is *why* they go stale — and the reading runs at SessionStart
in every session on the machine.

Measured 2026-10-23 with the key planted in the target's **own**
`.git/config`, which the env half of the isolation cannot reach:

| poisoned key | unisolated | isolated |
|---|---|---|
| `core.fsmonitor` → a script writing a marker | **marker written twice — git ran it** | not run |
| `core.excludesFile` → a list naming the edited hook | **`current`** | `unmeasured` |

The second row is specific to this reading: poisoning `core.excludesFile`
blinds the uncommitted-bytes check, so a hand-edited hook certifies as
matching a merged commit. The directory gets to lie about its own cleanliness
to the reading whose job is to catch exactly that.

`test/unit/hook-tree-currency.test.ts` holds both halves. HC-18 asserts the
**population** of invocations — every call the runner makes carries all four
`-c` pairs, all three env vars and a timeout — because a subcommand allowlist
alone stays green against an unisolated call for ever. HC-19 performs the
`core.excludesFile` exploit against real git with an unisolated control that
must reproduce it.

This is also `registeredTreeCensus`'s first caller outside `test/`.

### Who is authoritative for what

| hook | authoritative for | matcher | reach |
|---|---|---|---|
| `WorkflowStateGuard` | **whether a tool call may write the artifact at all.** The sanctioned writer is `writeWorkflowState()`, which Zod-validates; the Write and Edit tools bypass that, so every such call is refused regardless of content | `path.toLowerCase().includes('workflow-state.json')` — case-FOLDED substring, per #1211 | **SHIPS.** `deployToConsumers: true` |
| `GateResultProtection` | **what a permitted write may contain.** It refuses a write that forges, erases or changes a `gates.<name>.result`, that advances `phase` to `DONE`, or that the guard could not model | `filePath.toLowerCase().endsWith('workflow-state.json')` — case-FOLDED suffix, per #1184 | **OPT-IN.** `deployToConsumers: false` |

Since #1211 the two matchers agree on WHICH paths are the artifact and differ
only in reach — a substring match here, a suffix match there — so the specific
guard's refusals are a **subset** of the blanket guard's. The contract test
asserts that asymmetry in both directions rather than asserting about it:

- There must be inputs **only the blanket guard** refuses. If there are not,
  the pair has collapsed into one decider — the fourth shape in
  `.claude/rules/checks-must-be-able-to-fail.md` — and a mutation of either is
  invisible.
- There must be **no** input only the specific guard refuses. One would be an
  input the SHIPPING guard permits, and a consumer tree has no other guard on
  the artifact.

The second claim used to be its mirror — that such an input must exist — and
#1211 is why it was inverted. The only member that set ever had was the
uppercase spelling, and that member was a hole in the shipping guard. A pair
whose non-redundancy rests on one of them having a gap is not defence in
depth, so closing the gap emptied the set and the claim that required a member
now forbids one.

**Subsumed is not dead.** The two do not ship to the same trees: a scaffolded
consumer gets the blanket guard and not the specific one, and on this machine
the specific guard's registration resolves outside this repository (#713).
Behavioural subsumption is a statement about one tree holding both, and
neither of those is that tree.

### #1152's body has the deployment backwards

The issue reasons that the specific guard "travels with the package" while the
blanket guard "may not be wired in a consumer's tree", and concludes the
overlap is defensible on those grounds. Measured on `origin/main` at
`dbf10445`, `.claude/rungate/hooks.json` says the reverse:
`WorkflowStateGuard` carries `deployToConsumers: true` and
`GateResultProtection` carries `deployToConsumers: false` with an explicit
`notDeployedReason`. `deployHooksToConsumers` filters on
`deployToConsumers === true`, so a scaffolded consumer receives the blanket
guard and not the specific one.

The conclusion survives — both should stay, and deleting either without a
decision is still wrong — but the reason inverts, and so does which gap is
consumer-reachable. **It is the blanket guard, the one that ships, whose
allow-path nothing was exercising.**

### Where they disagree, and which disagreements are intended

Five of the contract's fourteen rows diverge. Three are the split above working
as designed: a legitimate Write, a legitimate Edit, and an edit to a run whose
phase is already `DONE` are all refused by the blanket guard and permitted by
the specific one. That set **is** the specific guard's allow-path, and running
each hook alone is what makes it observable — #1152's resolution item 3.

The other two are accidents of two independently written path predicates. Both
are in the benign direction — the blanket guard over-blocking — and both are
left alone deliberately:

- A sibling path such as `workflow-state.json.bak` is refused by the blanket
  guard's substring match and permitted by the specific guard's suffix match.
  Over-blocking a backup file costs a rename; this is the direction to be
  wrong in.
- The blanket guard falls back to a `path` key that neither tool sends. Dead
  today; a tool-schema change makes it live without either hook being touched.

**A third accident sat here until #1211, and it was the one in the dangerous
direction**: a forged gate result written to `WORKFLOW-STATE.JSON` was
permitted by the blanket guard, because `String.includes` is case-sensitive.
#1184 had measured that the two spellings resolve to the same inode on a
case-insensitive filesystem and case-folded the specific guard; the fix was
never carried across, and the guard that kept the defect was the one that
ships — so on a consumer tree that input reached disk with no guard at all.

#1211 case-folded the blanket guard's matcher. Because folding a matcher can
only **widen** what it claims, and widening a guard is not automatically safe,
`test/workflow-state-guard-case.test.ts` runs the old matcher alongside the new
one over a corpus of spellings and asserts the difference: the refusal set grew
by exactly six case-variants of the artifact's own name, and shrank by nothing.
Near-misses the fold must not reach — `workflow_state.json`,
`workflowstate.json`, `workflow-state.yaml` — are rows in that corpus, so the
bound on what the guard may claim is executed rather than argued.

**A fourth sat one function over, and #1359 closed it.** The specific guard
wraps `decideGateResultWrite` in a `try`/`catch` whose stated intent is that
"a guard that crashes must not thereby allow the thing it guards" (#1137).
That arm narrowed to the artifact with its **own** hand-written `endsWith`,
case-sensitive — so #1184's fold reached the predicate a reader looks at and
not the fallback, and a crash on a payload naming `WORKFLOW-STATE.JSON`
permitted the write. Measured, not read, because the issue was right to insist
on the difference: with `decideGateResultWrite` forced to throw,
`workflow-state.json` was refused and `WORKFLOW-STATE.JSON` was allowed
silently. The arm now calls `isWorkflowState`, so there is one binding for the
question rather than two that drift.

This changes no row in the write contract — the corpus exercises the ordinary
path and the fallback only fires on a crash — which is why the arm went
untested from #1137 until #1359. `test/gate-result-crash-fallback.test.ts`
covers it now, injecting the crash with `mock.module` while re-exporting the
**real** `isWorkflowState`, so its rows follow the shipped predicate instead of
agreeing with a copy written in the test.

### If you change either hook

Update the row in `test/workflow-state-write-contract.test.ts` and the table
here in the same commit, and say which hook moved. A row deleted to make the
suite green deletes the only record that the two were ever compared.

## The full-suite budget is keyed on a worker, not a session (#239)

SC-517 fixed the unit for CONCURRENCY — one slot is one running suite — and
left it wrong for the RATE window. `counterPath` still built
`rungate-test-suite-count-${sessionId}`, and sub-agent Bash calls reach
PreToolUse carrying the parent session's id, so a ship run that fans out to
three implementers gave three agents two runs per 30 minutes *between them*,
spent by whoever asked first.

Measured on run `wf_18abb197-f03`: both units went to sub-agents 235001 and
235003, and 235002 spent roughly 22 minutes in `sleep 580` loops waiting for
the window to age out while its siblings had been finished for twenty.

Raising `maxRuns` is the wrong fix. The budget exists because concurrent full
suites exhausted the VM compressor and rebooted this machine on 2026-10-05.
The budget is right; its key is wrong.

A **worker** is the session id plus the working directory — the fact that
distinguishes sibling agents, each of which runs in its own worktree —
reduced to ONE filename-safe segment. The reduction is not cosmetic: the key
is concatenated into `join(lockDir, ...)`, so a cwd carrying `/` or `..`
would steer the counter file out of the lock directory, and two workers whose
traversals pointed at the same place would share a budget again. Sanitising
alone would collapse `/a/b` and `-a-b` into one key, so a digest of the raw
input is appended to keep distinct directories distinct.

Three properties the change must not break, each asserted by a test that was
watched failing:

- **The cap is untouched.** No spread of worker ids across one session can put
  more than `capacity` suites in flight (SC-516, SC-517).
- **Acquire and release agree.** Both hooks derive the identity the same way;
  if they disagreed, a finished suite would free a sibling's slot — or none —
  and the slot would be held for a full 420s TTL.
- **A refusal costs nothing.** A refused run neither appends its attempt nor
  moves the window's oldest entry, so a worker polling the gate cannot push
  back the moment its budget frees up.

What was broken to prove those are checks and not lines in a report, run and
counted rather than asserted, over `test/test-suite-lock.test.ts` +
`test/test-suite-lock-key-mutation.test.ts` (121 tests):

| Mutation | Red |
|---|---|
| `counterKey` short-circuited to `return sessionId` | 5 |
| `counterKey` renamed | both files abort — the import fails to resolve and the mutant builder throws "the binding signature appears 0 times" |
| the guard hook stops passing `{ workerId }` | 2 |
| the release hook stops passing `{ workerId }` | 2 |
| a refused run appends its attempt to the window | 2 |

None is left in the tree; all were run and reverted. The two hook mutations
are the ones a grep cannot make: the hook still derives a `workerId` and the
word is still in the file — it just never reaches the lock. That is why the
hooks are driven as subprocesses rather than matched as text.

## Success Criteria

- [x] SC-367: hooks/AgentBriefGuard.hook.ts is under [50] lines
- [x] SC-368: lib/agent-brief-validation.ts exists (extracted from hook)
- [x] SC-369: hooks/GateEnforcement.hook.ts is under [100] lines
- [x] SC-370: Every hook file traces to at least one SC in a testable spec (behavioral)
- [x] SC-371: No hook file exceeds 150 lines (behavioral)
- [x] SC-372: Hook logic in lib/ has unit tests independent of hook trigger mechanism (behavioral)
- [x] SC-391: Hook registrations in settings.json contain hookFor and command fields (behavioral)
- [x] SC-392: Hook activation controlled by config enabled field (behavioral)
- [x] SC-472: Scaffold deploys consumer-facing hooks to .claude/settings.local.json driven by rungate.json hooks[].deployToConsumers (behavioral)
- [x] SC-473: TestSuiteGuard blocks full test suite (bun test) once a worker has spent its rate — Tier 3 enforcement for DIR-L29. The rate is `DEFAULT_MAX_RUNS_PER_WORKER` in `lib/test-suite-lock.ts` (2 → 4 on 2026-10-10, overridable per session with `RUNGATE_MAX_FULL_SUITE_RUNS`) and is stated there and nowhere else; `transcript-checker.ts` COMP-2 reads the same function rather than restating the number.
- [x] SC-516: TestSuiteGuard caps concurrent full suites across sessions at 2 — issue #67. The per-session cap in SC-473 does not bound the machine: N sessions obeying the CLAUDE.md pre-implementation gate means N simultaneous 5.4 GB suites, which exhausted the VM compressor and rebooted the machine on 2026-10-05. Slots are files, not a process count — the agentgrit suite leaks ~31 dangling bun processes per run, and BSD `pgrep` has no `-c` flag so the obvious count silently returns nothing. Fails open, never silent.
- [x] SC-517: A slot is one running suite, not one session — issue #67-B. Subagent Bash calls reach PreToolUse with the PARENT session's id (hook `session_id` is the same identifier as the transcript `sessionId`, and all 292 records of a live three-agent run carried the parent's). Keying ownership on the session therefore blocked Quinn's mandatory suite behind Marcus's slot and surfaced it as a test failure. Each live suite takes its own slot and releases exactly one; the cap counts suites, so no distribution across session ids can exceed it.
- [x] SC-625: lib/test-suite-lock.ts contains [export function counterKey, export function deriveWorkerId] — the rate budget's key is ONE named site and the worker identity is derived in ONE place, so the mutation below has something to remove and no second path can survive it (#239)
- [x] SC-626: test/test-suite-lock.test.ts contains [sibling workers sharing one session id spend separate rate budgets, a refused run neither consumes nor re-arms the budget window, the hooks derive and pass a worker identity] — the sibling case, the refusal case and the two hooks are all asserted by running them; the hooks are driven as subprocesses rather than grepped (#239)
- [x] SC-627: test/test-suite-lock-key-mutation.test.ts contains [could not build the mutant, MUTANT: #239 counter key reverted to the bare session id] — the key change is proved by removing it from a copy of the source every run, and a renamed or duplicated binding aborts the file instead of passing it (#239)
- [x] SC-518: Machine-wide hooks are registered in user settings, not project settings — issue #67-A. Project `.claude/settings.json` only loads for sessions started in that directory, so a cross-session cap registered there is inert for every session rooted elsewhere, including sessions working on the repo via an added working directory. Registration must appear in exactly one scope: the two are not de-duplicated, so dual registration fires the hook twice and consumes two slots per suite.
- [x] SC-2540: test/bun-test-path-guard.test.ts contains [across 1 file] — the premise is EXECUTED, not described: a fixture hands `bun test` one real path and one absent path, and asserts exit 0 with `Ran 4 tests across 1 file`. Two path arguments, one file. If bun is ever fixed this goes red, which is the thing worth being told (#1544)
- [x] SC-2541: lib/bun-test-paths.ts contains [bunTestPathRefusal] — the decision is ONE exported function in lib/, so there is one binding to mutate and the hook stays the thin trigger SC-371 and SC-372 ask for. The path-argument extraction is not a second copy either: `suitePathArgumentsBySegment` and `looksLikeTestPath` are exported once and read by both this guard and `isFullSuiteCommand`, which ask opposite questions of the same reading (#1544)
- [x] SC-2542: test/bun-test-path-guard.test.ts contains [the control — the guard does NOT fire on a clean command] — a guard that refuses everything also refuses nothing usefully. Seven control rows: all paths present, a bare full suite, a `-t` name filter, a non-`bun test` command, a flag's value, an unexpanded glob, and a variable or substitution. The last two are the false-refusal risk the pre-flight creates, since the hook sees the command before the shell expands it (#1544)
- [x] SC-2543: .claude/settings.json contains [BunTestPathGuard.hook.ts] — the guard is registered in all FOUR positions and they must agree: the hook file's SC comment, .claude/rungate/hooks.json, the table in this spec, and .claude/settings.json. Project scope, matcher Bash, enabled. test/bun-test-path-guard.test.ts AC-6c reads all four rather than this one, because a registration present in one position and absent from another is the failure mode, and a single-file matcher cannot see it (#1544)
- [x] SC-2544: lib/bun-test-paths.ts contains [BUN_TEST_PATH_GUARD_DECISION] — the refusal exits through one exported constant, declared exactly once, and test/bun-test-path-guard.test.ts builds a mutant copy of the decider with the refusal neutralised and asserts the real one refuses while the mutant does not. A battery row that puts the absent path FIRST is survived by a guard reading only the first argument, so AC-2c puts it fifth of five — the live instance had it sixth of six (#1544)
- [x] SC-2545: lib/bun-test-paths.ts contains [candidateRoots] — a path argument is refused only when it is absent under EVERY candidate root: the tool call's cwd plus every `cd` target the command names. Raised by the AI review on PR #1562 and verified in both directions before being accepted. `splitTopLevel` does not track parenthesis depth and this project mandates the `cd`-into-a-subshell form for any command working outside the session's own directory, so the single-root reading REFUSED a correct command — naming a path that existed exactly where bun would have looked — and ALLOWED one absent there but present in the session's directory. Modelling subshell scoping needs a depth counter, which is a detector the next spelling defeats; refusing only on absence under every root makes the scoping question stop mattering instead of answering it. An unresolvable `cd` target returns null and the command is not judged. The declared cost: a path present under one root and absent under the one bun uses is allowed, which is the direction this guard is allowed to be wrong in, and it is not the #1536 shape, since a typo'd filename exists nowhere (#1544)
- [x] SC-2546: lib/test-suite-lock.ts contains [duplicateFd] — an `&` belonging to a redirect is not a command separator. Second finding from the AI review on PR #1562, and the first proposed fix did not reach it: the reviewer named the REDIRECT pattern, whose non-capturing duplicate-fd group made `2>&1` present as a redirect with an empty target and consume the token after it. That was real and is fixed, but it was not the cause — the splitter ate the `&` first, so the token never survived to be matched, and the segment ended mid-operator with everything after it stranded in a segment carrying no suite invocation. Both spellings were affected and both are asserted: `2>&1` and `&>`. The controls assert that `&&` and a backgrounding `&` still end a segment, because this splitter is also what the cross-session concurrency cap reads (#1544)
- [x] SC-2547: test/bun-test-path-guard.test.ts contains [subshell and nesting spellings, as a kept corpus] — 16 rows over subshell and nesting forms, both verdicts represented and the membership asserted rather than only the total, kept as a regression control for anyone who edits the splitter or the roots. It found the one spelling nobody hand-wrote: a NESTED subshell lost its `cd` target because the leading-cd pattern allowed a single `(`, refusing a correct command. **It also settles whether the two splitters are two deciders, and they are not.** `topLevelSegments` splits only at depth 0, so it returns a subshell as ONE opaque segment — correct for its question, since a `cd` inside a subshell cannot move the session. Measured: handed the mandated form it yields a single segment that the anchored suite-invocation pattern does not match at all, so adopting it here would make this guard blind to every `bun test` inside a subshell — a silent miss, which is the failure mode the guard exists to prevent. One parser must treat a subshell as opaque and the other must see inside it; they answer opposite questions about parentheses and no input can make them agree (#1544)
- [x] SC-825: lib/issue-create-override.ts contains [verifyPhaseRefusal] — the VERIFY lock's decision is ONE exported function in lib/, not eight lines in the hook, so there is one binding to mutate and the hook stays the thin trigger SC-371 and SC-372 ask for
- [x] SC-826: lib/issue-create-override.ts contains [external-audit] — a second override naming an origin outside the ship loop. `follow-up` was the only one, so #362, #363 and #364 all had to claim they were follow-up work from a shipped issue, and they were not
- [x] SC-827: test/verify-phase-lock.test.ts contains [the override word is in the TITLE] — the bypass the issue named is a table row, and the hook is SPAWNED over a real VERIFY state. A decision correct in lib/ that the hook never consults is the decorative check this repo keeps finding
- [x] SC-1658: test/hook-registration-reconciler.test.ts contains [a project-scoped hook declared enabled and absent from the repo settings is reported] — the half of the reconciliation CI can run- over `.claude/settings.json`- which the repo owns and commits
- [x] SC-1659: test/hook-registration-reconciler.test.ts contains [a user-scoped hook is UNMEASURED from the repo - never clean] — a user-scoped entry reports on every run even when it IS registered- because the repo cannot tell those two apart and saying nothing would claim it could
- [x] SC-1660: test/hook-registration-reconciler.test.ts contains [registered but unresolvable is a different finding from unregistered] — #199's SC-651- as three arms through one reconciler: an unset path variable- a resolved file that is missing- and no registration at all have three different fixes
- [x] SC-1661: lib/scaffold/defaults.ts contains [disabledReason] — the inventory is generated- so a decision recorded only in `.claude/rungate/hooks.json` is a decision the next scaffold repair overwrites
- [x] SC-1662: test/hook-registration-reconciler.test.ts contains [an entry that is off must say why] — off and never-registered look identical in a file- and the fastest way to resolve that ambiguity is to turn it back on
- [x] SC-2810: lib/bash-write-guard.ts is between [100] and [2000] lines
      proved-by: test/bash-write-guard.test.ts "SC-2810: lib/bash-write-guard.ts is between 100 and 2000 lines"
- [x] SC-2811: An interpreter body that names a protected artifact beside a declared write verb is refused by the bash write guard whatever directory it names
      proved-by: test/bash-write-guard.test.ts

### An inventory with no reconciler, half-fixed (#199, #479)

`.claude/rungate/hooks.json` declared sixteen hooks `enabled: true`. Five were
registered in no settings file and had never fired. #199 filed it, shipped
`test/hook-registration-reconciler.test.ts`, and closed — with the five still
inert four weeks later, because the live check its own SC-650 asked for was
judged impossible and the per-hook decision its AC-3 asked for was never made.

The judgement was half right, and the half that was wrong is the interesting
one. Reading `~/.claude/settings.json` from a repo test passes on one laptop
and fails in CI; SC-518 above *requires* machine-wide hooks to live there; so
registration is machine state and the repo cannot assert it. All true — of the
eleven. Every one of the five acts on the **current project**: this project's
agent spawns, this project's `specs/*.md`, this project's
`workflow-state.json`, `runAllCompletionChecks(process.cwd())`. SC-518 does not
reach them, project `.claude/settings.json` is committed, and for a
project-scoped hook "is it registered" is an ordinary repo fact.

What the inventory never recorded is which kind an entry is. With `scope` on
each one the reconciliation splits, and neither half pretends to be the other:

| scope | measured | reported |
|---|---|---|
| `project` | registration in `.claude/settings.json`, and the resolved command's file | enforced — a finding fails the suite |
| `user` | only whether the repo ALSO registers it (SC-518's double-fire) | UNMEASURED on every run, never counted as checked |

The UNMEASURED row is the rule from `.claude/rules/config-access.md` applied to
a check rather than to config: `0`, `{}`, `null` and `SKIP` are
indistinguishable from success. An entry the repo cannot see must say so out
loud, every run, or the next reader counts sixteen entries as sixteen checks.

**The decision per hook, which is what AC-3 asked for and the measurement
behind each one.** Three on, two off:

| hook | | why |
|---|---|---|
| `AgentBriefGuard` | ON | the only mechanical enforcement of "never spawn Marcus, Quinn or Rook directly". It blocks nothing outside a recognised agent definition, and the two blocking paths are the two the rule names |
| `WorkflowStateGuard` | ON | `workflow-state.json` is what every gate reads. Twenty modules write it through `writeWorkflowState()` for Zod validation and none of them uses the Write or Edit tool, so the guard's entire blast radius is the hand-edit it exists to stop |
| `SpecSCGuard` | ON | read-only, in-process, and it enforces a rule the repo already has. PostToolUse cannot undo an edit, only report one |
| `SpecConformityTrigger` | OFF | `package.json` already runs `scripts/sync-sc-status.ts` as `posttest`. A second trigger is two deciders answering one question — the fourth shape — and it is the worse of the two: it ticks coverage on a text edit, with no suite having run |
| `TaskCompleted` | OFF | `checkTests` spawns a full `bun test` with a 120 000 ms timeout against a suite that measures ~400 s, so it can never complete; and it spawns a CONCURRENT full suite, which is what DIR-L29 and SC-516 exist to prevent |

Two findings fell out of the files this touched, both measured:

- **`BashToolGuard` was registered twice** — `~/.claude/settings.json` and
  `.claude/settings.json` — which SC-518 says in as many words fires the hook
  twice. The project copy is removed; it was a hard-coded absolute path into
  one developer's home directory, so it had never provided portable coverage
  to lose. The reconciler now reports this shape as `dual-scope`, which is the
  one thing about a user-scoped entry the repo *can* check.
- **`RUNGATE_HOOKS_DIR` resolves to the primary checkout.** A session working
  in a linked worktree runs `main`'s hook code, not the branch's, so a hook
  change cannot be exercised by the branch that makes it. The three project
  registrations use `${CLAUDE_PROJECT_DIR}` instead, which Claude Code binds to
  the session's own project root. Filed rather than fixed for the eleven.

What was broken to prove it, predicted before the battery ran and measured
after, over `test/hook-registration-reconciler.test.ts` (24 tests):

| Mutation | Predicted | Red |
|---|---|---|
| `reconcile` short-circuited to `return []` | 6 | 6 |
| `resolveCommandPath` stops expanding, returning the command unchanged | 4 | 4 |
| the absent-scope branch deleted, so a missing scope falls through | 1 | 1 |
| the three project entries re-tagged `scope: "user"` | 2 | 2 |
| `unexplainedDisabled` short-circuited to `return []` | 1 | 1 |
| `AgentBriefGuard`'s registration removed from `.claude/settings.json` | 1 | 1 |
| `disabledReason` dropped from the `TaskCompleted` entry | 2 | 2 |

None is left in the tree; all were run and reverted. Every row matched its
prediction, so no pair of deciders is covering for the other.

Two of the rows are worth reading rather than counting. The fourth —
re-tagging the three back to `user` — is the cheapest way to make a red
reconciliation green, and it is caught by the vacuity arm rather than by the
enforcement arm, which would go quiet. And the fifth is only 1 red because
SC-1662's own assertion **passes vacuously** under it: a reconciler that
reports nothing satisfies "nothing is unexplained". The unit case over a
planted reasonless entry is what makes that criterion mean anything, and it is
the only reason that row is not 0.

### A guard wider than the thing it guards (#365)

`hooks/VerifyPhaseLock.hook.ts:72` decided with:

```ts
if (cmd.includes('--label') && cmd.includes('follow-up')) process.exit(0);
```

That is not a test that a label argument equals `follow-up`. It is a test
that the string appears somewhere in the command, so

```
gh issue create --label bug --title "Fix the follow-up handler"
```

bypassed the lock entirely while applying no override label at all. Shape two
of `.claude/rules/checks-must-be-able-to-fail.md` — a detector that cannot
tell an argument from a word in a title — pointed outward rather than inward.

The same shape hid a **second bypass one line down**, which the issue did not
name. `cmd.includes('gh issue comment')` is unreachable for a plain comment,
because the create check above it has already exited; it is reachable for
`gh issue comment … && gh issue create …`, where the comment clause excuses
the create clause. Deciding per *clause* rather than per *command* closes
both with one change.

**The second defect is about the tracker, not the hook.** `follow-up` means
"follow-up work from a shipped issue" and was the only override, so anything
filed during VERIFY had to claim an origin it did not have. #362, #363 and
#364 came from an external audit of DailyBriefDashboard and project-ape and
all three wear `follow-up`; an agent filtering that label for loose ends from
recent ships gets three unrelated results. `external-audit` is accepted as a
second override and the refusal text is generated from the same map the
decision reads, so a third one cannot be accepted while the message still
names two.

#### Each fix was the same defect, narrower — three times

Three rounds of commit security review found bypasses in the replacement, and
all three rounds were right. **Round one:** the new tokenizer split on
*whitespace alone*, so a shell operator glued to a word never became an
operator and `gh` never started a token. **Round two:** with that fixed, the
parser still disagreed with the shell about what names a command. **Round
three:** with both fixed, it still disagreed about which characters are
syntax — a backslash-newline and a `#` comment.

| command | allowed by | because |
|---|---|---|
| `foo;gh issue create --label bug` | fix 1 | the token was `foo;gh` |
| `gh issue comment 1&&gh issue create --label bug` | fix 1 | the token was `1&&gh` |
| `(gh issue create --label bug)` | fix 1 | the token was `(gh` |
| two creates on two lines, the first with an override | fix 1 | a newline is not a separator, so one override covered both |
| `bash -c "gh issue create --label bug"` | fix 1 | the inner command was one quoted token |
| ```gh issue create --label bug``` in backticks | fix 2 | the token was ```gh``` |
| `/usr/bin/gh issue create --label bug` | fix 2 | compared against the literal `gh` |
| `./gh issue create --label bug` | fix 2 | the same |
| `sh -lc 'gh issue create --label bug'` | fix 2 | short flags combine; only the last letter takes the argument |
| `eval 'gh issue create --label bug'` | fix 2 | `eval`'s argument is a command |
| a create wrapped across two lines with a trailing backslash | fix 3 | a backslash-newline was read as an escaped character, so the token was a newline glued to `create` |
| `gh issue create --label bug # --label follow-up` | fix 3 | `#` was not a comment, so a commented-out override counted as one |
| `gh issue create --label bug --title "--label=follow-up"` | fix 3 | a flag-shaped *value* was read as a flag — #365 itself, through the back door |

That is the substring matcher's defect wearing the opposite sign. The
original was *wider* than a label and matched a word in a title; all three
replacements were *narrower* than a command and missed the command. Every one
is shape two of `.claude/rules/checks-must-be-able-to-fail.md`, and having
just written the fix for one was no protection against writing the next.

Round three's first two are worth separating from rounds one and two, because
they are not evasion. A long command wrapped across lines and a note after a
command are things people type for their own reasons, which puts them inside
the boundary below rather than outside it: the lock exists to catch a reflex,
and both of these are reflexes. The fixes are the shell's own rules — a
backslash-newline joins and contributes nothing, and `#` opens a comment only
at the start of a word. Both directions of the second are asserted, because
treating every `#` as a comment would silently truncate
`--title '#5 regression'`.

**Round three's third is #365 itself, reintroduced by the parser written to
fix it.** `labelValues` scanned the clause for a token beginning `--label=`,
which is a detector wider than the thing it guards in exactly the original
way: `--title "--label=follow-up"` gives `gh` a *title* and the label `bug`,
while the scan read an override and allowed it. The quoting is not what makes
it work — the shell strips it either way, and the unquoted form is the same
command.

The fix is to walk the clause tracking arity the way `gh`'s own flag parser
does: a flag consumes the next token unless it is known to be boolean. An
unknown flag is assumed to take a value, so the only error this can make is
to MISS a `--label` — and a missed label is a refusal, the direction this
guard is allowed to be wrong in. Both ends are asserted, because the opposite
default would have eaten the override in `--web --label follow-up`.

That this bypass existed at all is the strongest evidence for the rule the
whole file is an instance of. A detector narrower than what it detects and a
detector wider than it are the same defect, and fixing one of them is the
moment you are most likely to write the other.

**The shell allowlist was removed because nothing could distinguish it.**
Fix one's recursion descended only into `sh`, `bash`, `zsh`, `dash`, `ksh`
and `fish`, resolving the program name past any `VAR=value` prefix. Deleting
the check scored **0 red of 38**: a non-shell interpreter's `-c` argument is
source code, source code quotes the command it runs, and quoted text arrives
as one token while `createsIssue` needs three adjacent ones.
`python3 -c "print('gh issue create --label bug')"` is a table case and is
allowed either way. A branch no input can distinguish will be wrong
silently, so it is gone rather than kept for reassurance.

#### Where the parser stops, and why that is an answer

A third review round would find a fourth shape. So the scope is written into
the module and asserted by a test rather than left to the next reviewer's
judgement: **this is workflow discipline over `gh` invocations reaching
PreToolUse on Bash, and it is not a sandbox.** It exists to catch a reflex,
and a reflex is defeated by refusing the shapes someone actually types.

Out of scope on purpose, and not a gap to file: `curl` against the REST API
and the GitHub MCP tools, because neither is Bash and the hook never sees
them; `ssh host "gh issue create …"`, because that runs on another machine
against whatever repo it is configured for; variable indirection
(`GH=gh; $GH issue create`), because resolving it means tracking assignments
across clauses and nobody reaches for `$GH` by reflex; here-strings and
here-documents, for the same reason; and a caller who writes a script and
runs it. Each takes a decision to get around the lock, and an agent that has
made that decision is a problem no matcher fixes. Chasing them trades false
refusals — which teach people to work around a guard — for protection against
someone already doing so.

**The boundary is a measurement, not a claim.** `GH=gh; $GH issue create
--label bug` and `bash <<< 'gh issue create --label bug'` are table rows
asserting that they are *allowed*, so the scope is re-checked every run rather
than documented once and left to drift.

#### What was broken to prove it (SC-825..827)

Run and counted over `test/verify-phase-lock.test.ts` (70 tests). **Every row
was re-measured after each round's new tests**, so none is carried over from
an earlier denominator:

| Mutation | Red |
|---|---|
| the decision reverted to the old hook's two-line substring form — **the mutation the issue specified** | 40 of 70 |
| `verifyPhaseRefusal` always allows | 31 of 70 |
| `labelValues` stops skipping non-flag tokens | 24 of 70 |
| only the label test reverts to a substring, clause splitting kept | 14 of 70 |
| `tokenize` stops honouring quotes | 13 of 70 |
| operators stop being their own tokens — **review 1's finding** | 9 of 70 |
| the command-argument recursion removed entirely | 7 of 70 |
| `external-audit` removed from the override map | 6 of 70 |
| `labelValues` stops tracking flag arity — a flag-shaped value is a flag again — **review 3's finding** | 6 of 70 |
| clause splitting removed — the whole command is one clause | 3 of 70 |
| the newline dropped from the operator list | 3 of 70 |
| `#` comments are no longer stripped — **review 3's finding** | 3 of 70 |
| `createsIssue` compares the raw token, not the basename — **review 2's finding** | 2 of 70 |
| the command flag narrowed back to exactly `-c` | 2 of 70 |
| the hook stops consulting the library and inlines the old test | 2 of 70 |
| a backslash-newline goes back to being an escaped character — **review 3's finding** | 2 of 70 |
| `BOOLEAN_FLAGS` emptied — a boolean flag eats the override after it | 2 of 70 |
| the attached short-flag value branch removed (`-lfollow-up`) | 2 of 70 |
| `eval` dropped as a command sink | 1 of 70 |
| the backtick dropped from the operator list | 1 of 70 |
| `#` opens a comment anywhere, not only at a word start — **the over-correction** | 1 of 70 |
| the out-of-scope bullet list deleted | 1 of 70 |
| the "it is not a sandbox" sentence deleted | 1 of 70 |
| the recursion depth bound raised from 4 to 400 | **0 of 70** |

A twenty-fifth was run and is not listed because it is the arity row restated
(`if (false) i++` rather than deleting the line); it reproduces 6 of 70
exactly, which is the cross-check that the row measures the branch and not
the comment attached to it.

Four notes on that table.

**The top row scores higher than "always allows", and that is the finding.**
A matcher that allows everything fails 31 cases; the original substring form
fails 40 — *more* than doing nothing. It refuses `echo 'gh issue create …'`
and `python3 -c "print('gh issue create …')"`, neither of which creates
anything, while allowing the title bypass #365 is about. The same detector was
wider than a label and narrower than a command at once, which is why replacing
it with a stricter substring test was never the fix.

**Two rows scored 0 on their first attempt, both times because the MUTATION
was at fault rather than the test.** The first attempt replaced the boundary
paragraph with a note that itself contained the phrase the assertion looks
for, so `toContain` found its own epitaph — the fifth self-reference trap of
the day, this one inside a mutation. The second deleted the section *heading*
and left every asserted sentence in place. Both are recorded because a 0 that
turns out to be the mutation's fault is the same reading as a 0 that is the
test's fault, and only re-running tells them apart.

The depth-bound row is recorded rather than hidden, and unlike the allowlist
it is kept. The bound is a resource property and not a decision property: a
mutation raising it is *supposed* to leave every verdict unchanged, and the
test covering it asserts only that a twelve-deep wrapper chain does not
throw. An unverified branch that cannot change an answer is a different thing
from one that silently can.

**Both directions of the arity fix are measured, which is the point of the
last two 2s.** Emptying `BOOLEAN_FLAGS` and deleting the attached-value
branch are mutations that make the guard *refuse more*, and each turns two
cases red. A guard proved only against under-refusing drifts toward refusing
everything, and this file's whole argument is that false refusals teach
people to work around it.

None of the twenty-five is left in the tree; all were run and reverted. The
hook is 84 lines, within SC-371.

## Implementation

### Phase 1: AgentBriefGuard extraction
1. Extract validation logic from AgentBriefGuard.hook.ts into `lib/brief-validator.ts`
2. Hook becomes: detect PostToolUse → call validateBrief() → report
3. Add unit tests for brief-validator
4. Verify: hook still fires correctly, same behavior

### Phase 2: GateEnforcement review (done — #209)
1. Audit GateEnforcement.hook.ts for extractable logic
2. Extract enforcement logic to lib/ if over 100 lines remain
3. Add tests

### Phase 3: Spec coverage
1. Audit each hook for SC traceability
2. Add SCs to relevant specs for uncovered hooks

## Cautions

- Hooks fire in Claude Code's PostToolUse/PreToolUse context — test the trigger behavior, not just the extracted logic
- Don't break hook registration — the hook filename and export pattern must be preserved
- WorkflowStateGuard (64 lines, 23 of them the #1152 contract statement) is the reference pattern for what a thin hook looks like
