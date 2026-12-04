---
doc-type: reference
status: active
owner: jason
updated: 2026-09-22
---

# Project Rules

@AGENTS.md

## MANDATORY GATE — do these steps IN ORDER before any implementation

**Steps 3 and 4 are SUSPENDED while `ship.mode` is `"direct"` (#911).** Read
`.claude/rules/ship-workflow.md` first: it is generated from `ship` in
`.claude/rungate/config.json`, it states the date and the reason, and it says
what to do instead. Steps 1 and 2 still apply. The steps below are the
harness-mode gate and come back the moment the mode is set to `"harness"` —
nothing here has been deleted.

STOP. Do NOT read source code, edit files, or write code until all 4 steps are done:

1. Run the tests your change touches — `bun scripts/agent-test.ts`, plus the
   `bun test <files>` line `bun scripts/census-routing.ts` prints for your diff (run it
   again once the diff exists) — and confirm 0 failures. If any fail, fix them first.
   On a branch with no diff yet, `agent-test.ts` exits 2 ("ran nothing"): that is no
   failure and nothing to run, so go on, and run it again once your first change exists.
   CI's `test` job runs the full suite; do not run a bare `bun test` here (#3587), and
   `lib/transcript-checker.ts` DA-02 still matches the targeted `bun test <files>` line.
   If the guard blocks you because other sessions are running suites, wait or run
   targeted paths — do NOT treat a blocked run as a satisfied gate (#67).
2. Find the governing spec in the Specs table in `.claude/rules/specs-routing.md`. Read it.
3. Use `Skill("ship-issue")` with the issue number — it runs the full pipeline via `workflows/ship.run.js`, generated from `workflows/ship.js`. **NEVER spawn Marcus, Quinn, or Rook directly with the Agent tool** — direct spawns bypass compliance grading, gates, and transcript capture.
4. If `Skill("ship-issue")` is unavailable, invoke `Workflow({ scriptPath: "~/Projects/rungate/workflows/ship.run.js" })` with issue args. See `.claude/rules/ship-workflow.md`.

If you skip any step, the session is invalid.

## Rules

- **SUCCESS.md is the measure** — it states what we are building and the five
  falsifiable claims that mean it works. Before filing an issue, reviewing a PR,
  or acting on an audit finding, say which claim it moves. Something that moves
  none of them is cleanup and should say so rather than borrowing urgency.
- **PROJECT-STATE.md at milestones, and the DA writes it** — update after every
  merge, SC, or milestone, and update SUCCESS.md's standing table in the same edit.
  **`project-state.json`, `PROJECT-STATE.md` and `SUCCESS.md` are DA-owned: an
  agent running in a worktree must never write them.** They are a single shared
  state document, so four parallel worktrees each updating their own copy produce
  four conflicting versions — and the collection guard (#178, SC-413) refuses the
  whole run when a worktree reports a file no sub-issue claimed. On 2026-10-11
  that cost run `wf_0b15a933-b2b` four worktrees and 2,565 lines of correct,
  validated work, because one agent read this line and did what it said. If you
  are an agent and think one of these files needs updating, say so in your
  findings as prose and let the DA write it. See #296.
- **SCs without tests are wishes** — add the test in the same session you add the SC.

## Non-goals

- Shipping fast for its own sake: the product is a report you can trust, not the automation (SUCCESS.md).
- Treating a green suite, a passing gate or a merged PR as success on its own (SUCCESS.md, "What is not success").
- Using a spec as the to-do list: work comes off the tracker (AGENTS.md, rule 1).
- Treating local hooks as a security boundary: they guard against accidents, and CI decides merges (ADR-027).

## Project-Specific References

- Council synthesis output: `~/.rungate/{slug}/council-synthesis.json`
- Workflow invocation: always `Workflow({ scriptPath: "~/Projects/rungate/workflows/{name}.js" })`, never `Workflow({ name })` — cached snapshots miss edits. Ship is the exception to `{name}.js`: it launches from the generated `workflows/ship.run.js` (ADR-017)
- Issues and code both live on **hornjason/rungate** (this repo) — renamed from
  `hornjason/pai-harness` on 2026-10-28; GitHub redirects the old name, and the
  dated measurements in comments that name it are records, not stale references
- **Releasing to npm:** follow `docs/guides/RELEASING.md` step by step, starting at step 0. Do not improvise the order; each step failed once when skipped
- See `specs/INSTRUCTION-COMPLIANCE-SPEC.md` for compliance testing system
- Agent briefs only load when `agentType` matches `.claude/agents/{name}.md` filename (SC-249)
