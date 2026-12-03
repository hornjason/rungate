---
doc-type: adr
status: proposed
created: {date}
updated: {date}
---

# ADR-{number} — {title}

<!--
The ADR template, written by `rungate scaffold`. Copy this file to
docs/adr/ADR-<next number>-<slug>.md and replace every {placeholder}.

Write an ADR when the work is bigger than one issue, or when it changes a
rule or a gate (step 2 of `.claude/rules/alignment-process.md`). Small
decisions skip straight to an issue.

Leave `status: proposed` until the repository owner accepts it. Merging the ADR with
`status: accepted` is what places its plan on the board.
-->

## Status

**Proposed, {date}.** {Who is deciding, and what is still open.}

## Context

{What is true today, measured, with the command or run that measured it. A
claim with no measurement behind it belongs under "Not decided here".}

## Decision

{What will be true once every row below ships, in a few lines.}

## Decisions

1. **{The decision} — {who decided}.** {Why, in one or two sentences.}

## Not decided here

- {What this ADR deliberately leaves open, and where it will be decided.}

## Criteria

Quote each criterion the table below names, one line each, copied from its
spec line exactly: the id, a colon, then the text after the id's colon in
the spec. `closing-references` refuses an ADR whose quote differs from its
spec line, whose table names an id this section does not quote, or that
names an id no spec under `specs/` states.

- {criterion}: {criterion-text}

## Decomposition

{Write each criterion id as a `- [ ] SC-<N>: …` line in the governing spec,
and reserve the ids first if several branches allocate them. Place each one:
a `placement: Phase <N>` line beneath it in a spec that uses placement
lines, or its id in an older spec's Phase placement table, if the spec
still has one.}

One row per issue. `plan-issues --decompose` reads this table and refuses
the whole plan if any row breaks a rule, so check each one:

- **Criterion**: one `SC-<N>` id. Write it in the governing spec first. The
  tool checks the id's shape. Several rows may serve the same criterion.
- **Outcome**: becomes the issue title word for word. At least 12 characters,
  and no comma, because a Blocked by cell is a comma-separated list.
- **Files**: the paths the issue will change, comma-separated. At least one,
  and at most 9 files: an issue that names more is two issues.
- **Milestone**: `—`. When the merge lands, `adr-accepted.yml` runs
  `plan-issues --place` (#2895): an issue whose criterion is in an opted-in
  spec is moved to that criterion's phase, whatever title you wrote, and any
  other stays where it was filed. A title is therefore only the starting
  point for a criterion no opted-in spec holds.
- **Blocked by**: another row's criterion id (`SC-<N>`, which means every
  row serving it, that row included, so a row cannot name its own
  criterion), `#<issue>`, or `—`. Another row's Outcome word for word is
  still read: older plans write it, and it is how a row waits for another
  serving the same criterion, though renaming that row then breaks the
  edge. A cycle is refused, and so is an id no row serves or a `#<issue>`
  this repository does not hold.
- **Blocks** (optional sixth column): existing issues, `#<issue>` only, that
  wait on this row once it exists. To use it, add `| Blocks |` to the header;
  every row then has six cells. An unknown or closed issue is refused.

Keep the table outside code fences and comments. The filing tool reads only
live table rows.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| {criterion} | {outcome} | {files} | {milestone} | {blocked-by} |
