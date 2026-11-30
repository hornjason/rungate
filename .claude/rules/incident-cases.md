---
description: Every new incident adds a row to the incident case set, and only a person confirms one
doc-type: reference
status: active
updated: 2026-11-30
---

## Every new incident adds a case

A pull request that reverts, or fixes forward, a defect another merged pull
request put on `main` adds that incident's row to
`evals/incident-cases/cases.json`, with `confirmedBy: null`. Never fill in
`confirmedBy` yourself: only a person who knows the code confirms a case.
`bun scripts/incident-candidates.ts` lists the incidents the set does not
hold yet. Fields and what counts: `evals/incident-cases/README.md`.
