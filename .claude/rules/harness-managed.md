---
description: Files managed by rungate scaffold — do not edit directly
paths:
  - "AGENTS.md"
  - ".github/workflows/ci.yml"
  - ".github/workflows/gates.yml"
  - ".claude/agents/**"
  - ".claude/rules/**"
  - "test/scaffold-conformity.test.ts"
  - "CODE-MAP.md"
generated-sha: 5c9c9cb87f5f036f
doc-type: reference
status: active
updated: 2026-11-15
---

These files are managed by rungate. **Do not edit them directly.** What
"managed" means differs per file; the Strategy column says which (#208).

| File | Strategy | How to customize | What NOT to do |
|------|----------|-----------------|----------------|
| `AGENTS.md` | section-preserving | All but `## Hard Constraints` is generated; put project rules there and they carry forward | Don't hand-edit generated sections |
| `.github/workflows/ci.yml` | job-preserving | Set `ci` in `.claude/rungate/config.json`; add jobs beside `test` | Don't edit `test` |
| `.github/workflows/gates.yml` | job-preserving | Set `.claude/rungate/config.json`; add jobs beside `gates` | Don't edit `gates` |
| `.github/workflows/ai-review.yml` | job-preserving | Set `ci.vertex` for Vertex auth; add jobs beside `ai-review` | Don't edit `ai-review` or the `on.pull_request` trigger types (#2292) |
| `.github/workflows/ai-review-unmeasured.yml` | job-preserving | Set `ci.runner`; add jobs beside `record-unmeasured` | Don't edit `record-unmeasured` or add `merge_group` |
| `.github/workflows/ai-review-answered.yml` | job-preserving | Set `ci.runner`; add jobs beside `set-status` | Don't edit `set-status` or add `merge_group` |
| `.github/workflows/adr-accepted.yml` | job-preserving | Set `board.engineSpec`, `board.milestonePrefix`; add jobs beside `place-the-plan` | Don't edit `place-the-plan` |
| `.github/workflows/closing-references.yml` | job-preserving | `RUNGATE_REQUIRE_CLOSING_REF=true` refuses; add jobs beside `closing-references` | Don't edit `closing-references` or the `on.pull_request` trigger types (#2292) |
| `.github/workflows/board-ready.yml` | job-preserving | Set `board.id`, secret `RUNGATE_PROJECT_TOKEN`; add jobs beside `move-freed-issues-to-ready` | Don't edit `move-freed-issues-to-ready` |
| `.github/workflows/board-intake.yml` | job-preserving | Set `board.id`, secret `RUNGATE_PROJECT_TOKEN`; add jobs beside `add-to-board` | Don't edit `add-to-board` |
| `.github/workflows/intake.yml` | job-preserving | Add jobs beside `fix-commit-intake`, `dependency-read`, `dependency-file` | Don't edit `fix-commit-intake`, `dependency-read`, `dependency-file`, give the reader `issues: write` or drop `fetch-depth: 0` |
| `.github/workflows/ci-reading.yml` | job-preserving | Advisory; add jobs beside `write-the-reading` | Don't edit `write-the-reading` or its `pull_request_target` trigger |
| `.github/workflows/specs-placed.yml` | job-preserving | Opt specs in with a `board:` block; add jobs beside `run-the-engine` | Don't edit `run-the-engine` or share adr-accepted's group |
| `.github/workflows/consumer-intake.yml` | job-preserving | Add jobs beside `triage` | Don't edit `triage` |
| `.github/workflows/criterion-label.yml` | job-preserving | Add jobs beside `criterion-label`, `start-phase-order` | Don't edit `criterion-label` or `start-phase-order` |
| `.github/workflows/board-flow.yml` | job-preserving | Add jobs beside `write-the-lane` | Don't edit `write-the-lane` |
| `.github/workflows/security-review.yml` | job-preserving | Written only when `ci.codeql` is `true`; add jobs beside `analyze` | Don't edit `analyze` or add `paths` to its triggers |
| `.github/workflows/rungate-upgrade.yml` | job-preserving | Written only where `package.json` pins rungate; secret `RUNGATE_UPGRADE_TOKEN`; add jobs beside `complete-the-bump` | Don't edit `complete-the-bump` or push with `GITHUB_TOKEN` |
| `.github/renovate.json` | regenerate | Nothing: the policy is rungate's (ADR-031) | Don't edit |
| `.claude/agents/*.md` | section-preserving | All but `## Project Constraints` is generated; put rules mined from this repo's history there | Don't hand-edit generated sections |
| `.claude/commands/dry-run.md` | provenance | Edit freely; a hand edit is kept and reported | Keep its `generated-sha` marker |
| `.claude/commands/board.md` | provenance | Edit freely; a hand edit is kept and reported | Keep its `generated-sha` marker |
| `.claude/commands/work-loop.md` | provenance | Edit freely; a hand edit is kept and reported | Keep its `generated-sha` marker |
| `docs/adr/TEMPLATE.md` | regenerate | Copy to docs/adr/ADR-<n>-<slug>.md and edit the copy | Don't edit the template |
| `.claude/rules/*.md` | provenance | Edit under `## Project-owned`; the rest regenerates (#1553) | Don't edit outside it: the write is refused |
| `.claude/scaffold-profile.json` | regenerate | `scaffold --profile` | Don't edit |
| `test/scaffold-conformity.test.ts` | regenerate | Runs automatically | Don't edit |
| `CODE-MAP.md` | regenerate | Auto-generated from code scan | Don't edit |
| `project-state.json` | create-only | DA-owned (#296) — seeded once, then yours | Don't expect re-scaffold to update it; an agent in a worktree must never write it |
| `PROJECT-STATE.md` | create-only | DA-owned (#296) ; whether it is derived from the state JSON is reported in .claude/rules/key-files.md | Don't edit directly; don't expect re-scaffold to update it |
| `SUCCESS.md` | create-only | Seeded as a template (#485); `bunx rungate create-success` re-seeds | Don't leave the seed: SUCCESS-1 refuses a template |

What each strategy does on a re-scaffold, section ownership, CI-job rules and incidents: `reference/harness-managed-worked-instances.md`.
This file sets the PEAK instruction surface (#544, #1069).
