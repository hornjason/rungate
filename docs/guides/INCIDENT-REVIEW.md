---
doc-type: guide
governs: the incident review template, the question it asks (which layer should have caught it), and where a review is written
created: 2026-12-01
status: active
updated: 2026-12-01
---

# Incident review (#1666)

When something gets through, the question is which layer should have stopped
it. The answer says where the fix belongs. The question is easy to skip: a
review that only says what broke and what fixed it can never say why the
fix landed where it did.

## When to write one

For an incident: a defect that reached `main`, or a change outside any pull
request that broke something the repository depends on. The pull request
that reverts it or fixes it forward is the place to write it. When no pull
request fixed it, whoever found it writes it. Nothing yet requires a review
for every incident; ADR-004's row P6-3 planned the template, not a gate.

A review is not a row in `evals/incident-cases/cases.json`. A row records a
defect a pull request introduced, so a reviewer can be scored against it.
A review asks which layer should have caught it. An incident that no pull
request caused gets a review and no row. The review says which of the two
applies.

## The layers

These are the spec's layers, the `### Layer` headings of
`specs/CODE-REVIEW-CONVERGENCE-SPEC.md`. `test/incident-review.test.ts`
refuses this list when it stops matching those headings. The spec has no
Layer 4.

- **Layer 1 — before the PR**: the author's own checks. The agent runs
  something and shows the output, and a fresh-context review reads the diff
  before the pull request opens.
- **Layer 2 — AI review on every PR**: the `ai-review` job reads the diff
  against the repository and the pull request's stated intent.
- **Layer 3 — security review**: a separate security pass. This repository
  does not run one in CI yet (CRC-C1).
- **Layer 5 — human approval scaled by risk**: the tier a change's paths and
  size give it, and the people that tier asks for.
- **Layer 6/7 — merge, release, detection**: merge checks, the release path,
  and whatever notices a defect once it is live.

## The template

Copy this into `docs/incidents/<date found>-<slug>.md` and fill in every
section and every row of the table. `test/incident-review.test.ts` refuses
a review that has a missing or blank section, a missing or blank table row,
or any of the template's own `<…>` placeholders left in it. It also refuses
a layer answer that does not open with one of the layer names above, in
bold, followed by the reason.

```markdown
---
doc-type: reference
status: active
updated: <date>
---

# <what broke, in a sentence>

| | |
|---|---|
| Found | <date, and what noticed it> |
| Caused by | <pull request, or the change outside any pull request> |
| Fixed by | <pull request>, <revert or fix-forward> |
| Case row | <the cases.json row, or why this is not a case> |

## What broke

<what was wrong, and what it cost>

## Which layer should have caught it

**<one layer name from the guide, exactly>.** <why that layer, and why not an earlier one>

## Why it did not

<what that layer read, and why the defect was not in what it read>

## What changes at that layer

<what was changed there, with pull request numbers, and what is still open>

## Was it on a risky path

<whether the incident touched a path in .claude/rules/incident-cases.md, and whether the list should change>
```

Name one layer. Name the earliest layer that could have caught it with the
evidence it had. Do not name the layer that would have been cheapest. When
an earlier layer could not see the change at all, say so under the answer.
That is a finding about the layers, not a blank.

## Reviews written so far

- `docs/incidents/2026-10-28-vertex-grant-rename.md`: the rename to
  `hornjason/rungate` removed the AI review's Vertex access, and the job
  that failed named a different cause.
