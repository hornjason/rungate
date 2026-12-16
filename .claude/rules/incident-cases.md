---
description: An incident a merged pull request caused adds a row to the incident case set, every incident gets a review that names the layer that should have caught it, and only a person confirms a row
paths:
  - "evals/incident-cases/**"
  - "docs/incidents/**"
  - "docs/guides/INCIDENT-REVIEW.md"
  - "scripts/incident-candidates.ts"
  - "lib/incident-cases.ts"
  - ".github/workflows/**"
  - "lib/scaffold/**"
doc-type: reference
status: active
updated: 2026-12-01
---

## An incident a pull request caused adds a case

A pull request that reverts, or fixes forward, a defect another merged pull
request put on `main` adds that incident's row to
`evals/incident-cases/cases.json`, with `confirmedBy: null`. Never fill in
`confirmedBy` yourself: only a person who knows the code confirms a case
(see the 2026-12-15 widening under Project-owned below).
`bun scripts/incident-candidates.ts` lists the incidents the set does not
hold yet. Fields and what counts: `evals/incident-cases/README.md`.

## An incident review asks which layer should have caught it

Write an incident's review into `docs/incidents/` from the template in
`docs/guides/INCIDENT-REVIEW.md`. An incident no pull request caused gets a
review and no row. `test/incident-review.test.ts` refuses a review with a
blank section or no layer answer. Planned as ADR-004's row P6-3; nothing
yet requires a review for every incident.

## The risky paths

CRC-H2 names billing, an auto-updater and CI workflows. This repository has
no billing code, and its release path is a workflow, so CI workflows are
the category it has. A review says whether an incident was on one of these:

- `.github/workflows/` — every workflow, and the floor `lib/risk-tier.ts` classes high (`ALWAYS_HIGH_PREFIXES`)
- `lib/scaffold/` — writes the generated workflows into every consumer
- `lib/workflow-actions.ts` — which actions a generated workflow may use, and how each is pinned

Outside the tree, and keyed to the repository's name: the Vertex Workload
Identity grant the AI review authenticates through. A rename removed it
once (`docs/incidents/2026-10-28-vertex-grant-rename.md`). Naming these
requires no approval of anything: CRC-H2 stays open while there is no
`CODEOWNERS` and no required review.

## Project-owned

**Exception (Jason, 2026-12-09, https://github.com/hornjason/rungate/issues/4087#issuecomment-7555656734):**
an agent may re-apply a person's own confirmation commit with its author
kept (case 2991, commit 619b03ba), and never writes a new `confirmedBy`
itself: a value no person's record names is never an agent's to write. The
widening below is the only other way an agent's commit may set one. `confirmationProblems` in `lib/incident-cases.ts` refuses a
confirmed row without a GitHub-verified record of that person's commit.

**Widened (Jason, 2026-12-15, https://github.com/hornjason/rungate/issues/4688#issuecomment-7742418938):**
a later agent commit that re-applies that same value counts too, when its
`cases.json` diff touches nothing but that row's `confirmedBy`
(the last-writer walk #4688 adds judges it; 030368fb is one).
Any other later write of the row's `confirmedBy`, or of its `incident`, `where`
or `fixKind`, is refused once the last-writer walk #4688 adds is on main.
