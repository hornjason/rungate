---
description: Documentation routing and file creation conventions
paths:
  - "docs/**"
  - "specs/**"
  - "reference/**"
generated-sha: 65a1852df362e2bb
---

## Documentation Routing

| I need to understand... | Read |
|------------------------|------|
| Codebase structure (routes, components, modules, health) | `CODE-MAP.md` |
| Current project state, priorities, and session history | `PROJECT-STATE.md` |
| Specs — success criteria, constraints, requirements | `specs/` |
| ADRs — architecture decisions | `docs/adr/` |
| Research — findings, evaluations, competitive analysis | `docs/research/` |
| Council — synthesis, design debates | `docs/council/` |
| Guides — setup, onboarding, reference | `docs/guides/` |
| Reference — standing reference material (a file's `status:`, where it has one, says if it is current) | `reference/` |
| the notes list an AI-review reply of Noted appends to — edge cases answered and not acted on | `docs/review-notes.md` |
| incidents | `docs/incidents/` |
| spikes | `docs/spikes/` |

## Where to Create Things

| Type | Location | Frontmatter | Notes |
|------|----------|-------------|-------|
| Specs | `specs/` | `doc-type: spec`, `testable`, `governs` | SCs auto-generate tests |
| ADRs | `docs/adr/` | `doc-type: adr`, `status`, `created` | Architecture decisions |
| Research | `docs/research/` | `doc-type: research`, `governs` | Tool evaluations, competitive analysis, findings |
| Council | `docs/council/` | `doc-type: council` | Council synthesis, design debates |
| Guides | `docs/guides/` | `doc-type: guide` | Setup, onboarding, reference |
| Reference | `reference/` | — | Reference material |
| Source code | `src/` | — | Follow existing module structure |
| Tests | `test/` | — | Mirror source structure |
