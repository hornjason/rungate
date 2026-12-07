---
description: Read the governing spec BEFORE making changes in spec-governed areas
paths:
  - "specs/**"
  - "lib/**"
  - "gates/**"
  - "hooks/**"
  - "scripts/**"
generated-sha: ea6d2b1cd22da6e3
---

Read the governing spec BEFORE making changes in that area.

| Spec | Governs | Testable |
|------|---------|----------|
| AGENT-BRIEF-TEMPLATE-SPEC.md | Agent brief templates — externalized markdown templates with variable substitution, not hardcoded TypeScript strings | true |
| AGENTS-MD-TEMPLATE-SPEC.md | AGENTS.md template structure — what's baked in, what's scanned, how to update | true |
| BOARD-FLOW-SPEC.md | Board flow — what each lane is FOR, what may enter it, who writes the transition, and what it costs when a lane is wrong | true |
| BOOTSTRAP-DATA-FLOW-SPEC.md | STATES NO CRITERIA — Redirect stub — this spec was split into specs/bootstrap-data-flow/; it governs nothing itself and exists to point reade | false |
| BOOTSTRAP-TEST-PLAN.md | Test strategy for BOOTSTRAP-DATA-FLOW-SPEC.md — verification approach, phased implementation, golden fixture, content as | true |
| CODE-REVIEW-CONVERGENCE-SPEC.md | Automated code review convergence — the mechanisms from Anthropic's "Solving code review" that RunGate adopts, what each | true |
| CONFIG-DIRECTORY-STRUCTURE-SPEC.md | rungate config architecture — directory-based config replacing monolithic rungate.json, self-describing compliance polic | true |
| CONFIG-DRIVEN-TESTING-SPEC.md | Test architecture — config-driven testing, matcher expansion, zero SC fallthrough, phase test migration | true |
| DA-COMPLIANCE-SPEC.md | DA compliance evaluation — role-specific grading criteria for DA, Marcus, and Quinn agents with scoring dashboard | false |
| DOC-HYGIENE-ARCHITECTURE-SPEC.md | Doc-hygiene architecture — spec discovery via governs-field, mechanical drift detection, signal-based enforcement | true |
| GATE-CONTRACTS-SPEC.md | Gate contracts — what gates exist, their inputs/outputs, pass/fail criteria, and how they chain | true |
| GITHUB-API-MIGRATION-SPEC.md | GitHub API access — two-layer architecture replacing gh CLI with MCP (agent prompts) and Octokit (TypeScript infrastruct | true |
| HARNESS-GATES.md | Gate definitions — what checks run at each harness gate and their pass/fail criteria | true |
| HARNESS-SKILL-CHAIN.md | STATES NO CRITERIA — Skill chaining — how goal → ship → prove → close sequences connect and pass state | true |
| HARNESS-SKILL-CONTRACT.md | STATES NO CRITERIA — Skill interface contracts — inputs, outputs, artifacts, and handoff protocols between skills | true |
| HARNESS-STANDARD.md | Harness workflow — the GOAL → DISCOVERY → EXECUTION → VERIFICATION loop and how skills chain | true |
| HOOK-ARCHITECTURE-SPEC.md | Hook architecture — hooks as thin triggers delegating to lib/ modules, not deep logic in hook files | true |
| INSTRUCTION-COMPLIANCE-SPEC.md | Instruction compliance testing — grading, behavioral verification, and hill climbing template files | true |
| PARALLEL-AGENT-COORDINATION-SPEC.md | Parallel agent coordination — file-claim manifests and module-boundary decomposition to prevent merge conflicts in multi | true |
| PROJECT-STATE.md | Project state management — how project-state.json drives PROJECT-STATE.md generation and session handoff | true |
| RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md | Agent rule lifecycle — baseline vs mined tiers, path-scoped loading, concurrent-load budget, automatic promotion and ret | true |
| SCAFFOLD-DECOMPOSITION-SPEC.md | Scaffold decomposition — extracting scan, generation, and validation from the 1,844-line scaffold-project.ts into focuse | true |
| SESSION-AUDIT-SPEC.md | Session behavioral audit — two feedback loops for instruction quality improvement | false |
| SESSION-LIFECYCLE-SPEC.md | Session start and end rituals — cold-start context loading, session-end state capture, handoff brief generation | true |
| SPEC-AUTHORING-SPEC.md | Spec authoring — the frame a new spec is born with, and the rule that a ticked criterion must name what proved it | true |
| SPEC-TO-BOARD-PIPELINE-SPEC.md | THE ENGINE that turns a spec into board state — not the specs it ships. Payload: CODE-REVIEW-CONVERGENCE-SPEC.md | true |
| harness-automation-matrix.md | STATES NO CRITERIA — Automation strategy — bash scripts vs hooks vs workflows for harness enforcement | true |
| bootstrap-data-flow/ (6 specs) | Bootstrap data flow — scan order, data sources, consumer requirements, re-run behavior | true |

## New SC lines must

1. **matchable-or-behavioral** — State it so a pattern in `config/matcher-registry.json` matches (`bun scripts/create-sc.ts --list` shows them), or end it with `(behavioral)`. Enforced by `validateNewSCs` in `lib/sc-guard.ts`, run by `hooks/SpecSCGuard.hook.ts` on every spec edit.
2. **reserved-id** — Take its id from a block reserved in `specs/sc-reservations.json`: allocate with `bun scripts/create-sc.ts --spec <spec> --pattern <name> --params '<json>'`, never by typing the next number. Enforced by the allocator, `scripts/create-sc.ts` (`lib/sc-reservations.ts`), which hands out ids only from a reserved block; nothing refuses a hand-typed id.
3. **crc-bucket** — A new `CRC-` criterion in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` needs exactly one bucket: an entry under `### Not done — the remainder` (or another bucket's section) in the same edit. Enforced by `test/code-review-convergence-spec.test.ts`, "every criterion is accounted for in exactly one bucket".
4. **dated-number** — A bullet that states a number in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`'s `## Measured non-obvious facts` or `### Not done — the remainder` section (the only two it is checked in) names the date it was read, the run, the commit or the command that gives it again. Enforced by `unretakeableBullets` in `test/code-review-convergence-spec.test.ts`.
