---
doc-type: reference
status: active
owner: jason
updated: 2026-09-22
---

# Project Rules

@AGENTS.md

## MANDATORY GATE — do these steps IN ORDER before any implementation

**Steps 3 and 4 are SUSPENDED: the harness mode is gone (ADR-051), so `ship.mode`
is `"direct"` and cannot be anything else.** Read
`.claude/rules/ship-workflow.md` first: it is generated from `ship` in
`.claude/rungate/config.json`, it states the date and the reason, and it says
what to do instead. Steps 1 and 2 still apply. Steps 3 and 4 below are the
retired harness-mode gate and nothing brings them back.

STOP. Do NOT read source code, edit files, or write code until all 4 steps are done:

1. Run the tests your change touches: `bun scripts/agent-test.ts` (it already
   runs the `bun test <files>` line `bun scripts/census-routing.ts` prints for your diff;
   no second census run); confirm 0 failures. With no diff yet, agent-test exits 2 ("ran nothing"): run `bun test <file>` for the
   area you will change, and agent-test again after your first change. CI runs the full suite; no bare `bun test` here (#3587), and
   `lib/transcript-checker.ts` DA-02 matches the targeted `bun test <files>` line.
   If the guard blocks you because other sessions are running suites, wait or run
   targeted paths — do NOT treat a blocked run as a satisfied gate (#67).
2. Find the governing spec in the Specs table in `.claude/rules/specs-routing.md`. Read it.
3. The ship pipeline is retired (ADR-051): there is no launch script to run. Ship by the steps in `.claude/rules/ship-workflow.md`. **NEVER spawn Marcus, Quinn, or Rook directly with the Agent tool** — it bypasses grading, gates and transcript capture.
4. Open the pull request as that rule says and let `Fixes #N` close the issue.

If you skip any step, the session is invalid.

## Rules

- **SUCCESS.md is the measure** — it states the five falsifiable claims that
  mean this works. Before filing an issue, reviewing a PR, or acting on an audit
  finding, say which claim it moves; one that moves none is cleanup, and says so.
  A PR whose issue names a criterion either ticks it in the same PR, once its
  proof exists (`sync-sc-status --only <ID>` ticks it in the spec, never in
  SUCCESS.md, which the DA writes), or files the tick issue before the PR merges. A PR that serves
  no criterion says "serves no criterion" in its body (#4414).
- **PROJECT-STATE.md at milestones, and the DA writes it** — update after every
  merge, SC, or milestone, and update SUCCESS.md's standing table in the same edit.
  **`project-state.json`, `PROJECT-STATE.md` and `SUCCESS.md` are DA-owned: an
  agent running in a worktree must never write them.** They are one shared
  state document, and the collection guard (#178, SC-413) refuses a whole run
  when a worktree reports a file no sub-issue claimed (#296 lost four worktrees
  that way). If one needs updating, say so in your findings as prose and let
  the DA write it. **One exception:** a release PR's worker writes
  `SUCCESS.md`'s `Distribution standing` line, and nothing else in that file,
  as `docs/guides/RELEASING.md` step 3 says.
- **SCs without tests are wishes** — add the test in the same session you add the SC.

## Non-goals

- Shipping fast for its own sake: the product is a report you can trust, not the automation (SUCCESS.md).
- Treating local hooks as a security boundary: they guard against accidents, and CI decides merges (ADR-027).

## Project-Specific References

- Council synthesis output: `~/.rungate/{slug}/council-synthesis.json`
- Workflow invocation: always `Workflow({ scriptPath: "~/Projects/rungate/workflows/{name}.js" })`, never `Workflow({ name })` — cached snapshots miss edits.- Issues and code both live on **hornjason/rungate** (renamed from `hornjason/pai-harness` 2026-10-28; GitHub redirects)
- **Releasing to npm:** follow `docs/guides/RELEASING.md` step by step, starting at step 0. Do not improvise the order; each step failed once when skipped
- Agent briefs only load when `agentType` matches `.claude/agents/{name}.md` filename (SC-249)
