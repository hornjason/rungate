---
description: A check is only worth what it fails on — prove a guard can go red before trusting it green
paths:
  - "test/**"
  - "gates/**"
  - "lib/**"
  - "scripts/**"
  - "hooks/**"
  - ".github/workflows/**"
doc-type: reference
status: active
owner: jason
updated: 2026-10-22
---

## The rule

Before you trust a check, prove it fails. Break the thing it guards, in a
scratch edit you throw away, and watch it go red. If it stays green you have a
line in a report, not a check. This holds for anything whose job is to catch a
problem: a test, a gate, a lint rule, a ratchet, a CI step. It is the most
common defect in this tooling (five of eight issues shipped on 2026-10-06:
`reference/check-failure-worked-instances.md`, *Why*).

## What makes this hard to notice

A check that cannot fail looks like a satisfied one, and better over time: it
never flakes and never blocks anyone. Seven shapes, each invisible to the
instrument that finds the one before it (why, per shape:
`reference/check-failure-worked-instances.md`):

- **Fail-open error handling.** A `catch` that returns "no problems found", or
  a parse failure that defaults to an empty violation list. Anything that can
  throw inside a fail-open guard is a guard bypass; the fail-open is the amplifier.
- **A detector narrower than what it detects.** Text matching that a reformat,
  a line break or a different platform defeats. If the guard's view of the
  input can silently shrink, assert on the view itself.
- **Assertions that hold vacuously.** Two empty collections compared, a pattern
  matched against text stripped upstream, a value the test just set.
- **Two deciders that agree.** Two guards answering the same question about the
  same input are behaviourally ONE guard: a mutation of either leaves the other
  holding the case up, and one is dead with nobody able to see which. At N sites
  **a behavioural suite catches only the last one to regress**, so assert the
  property across the sites. **Before collapsing two parsers into one,** name an
  input on which they must disagree for both to be correct. None: collapse them.
  One exists: different questions sharing a surface, and collapsing deletes a
  guard silently (SC-2547).
- **A case that goes green under the WRONG fix.** It fails today for a true
  reason and stops failing under the cheapest repair, so it certifies the
  regression it was written to block.
- **Green on the exit code, witnessing the wrong mechanism.** The run never
  reached the mechanism, because something earlier produced the SAME observable.
  **A status code is almost never specific to one mechanism**: assert something
  only the intended one can emit.
- **A battery that varies one axis while the defect sits on the other.** Every
  row hands the guard the same shape of input, so rows match their predictions
  because prediction and battery share a blind spot. Name what every row holds
  fixed, then write the row that does not.

**A mutation battery is the only instrument that finds the fourth**, the sixth
is byte-identical to success on the channel you watch, and for the seventh
**predict the membership, not just the total**. In full, and the fourth at N=3:
`reference/check-failure-worked-instances.md`,
`reference/self-referential-tests-worked-instances.md`. Before you report a
slow check, **read the `kind`**: a duration is not a mechanism (#1268 is falsified).

## In practice

Say in the commit or PR **what you broke to make the guard fail**, one line:
"removing the slice makes it compare the run against itself, which this now
catches." **Write it as an assertion, not a comment**: a docblock saying a
property is tested is the reason nobody tests it (#1322). A guard that has to
ship red (a known-violations ratchet) banks progress in the commit that earns
it, and says what the number means.

## For a script whose job is to exit non-zero

Route every refusal through **one exported exit-code constant** on a single
line; the test builds a mutant copy with it set to `0` and runs each negative
case twice, real and mutant: the real one refuses, the mutant does not. Two
properties are **asserted by the test**: the constant appears **exactly once**
(no refusal inlines `process.exit(1)`), and the script has **no relative
imports** (a mutant that dies on module resolution reads as a refusal).
Example (#129): `scripts/rook-review-scope.ts`, `test/rook-review-scope.test.ts`.

## For a gate check, where the guard is itself a test

The single site is **one exported function turning the reading into a list of
violations**; the mutant is a copy of the suite file with it short-circuited to
`return []`. Spawn both (`bun test <mutant> -t <check name>`) against the same
planted state: real red, mutant green. **Asserted by the test**: the fixture is
**executed, not described**, its failures counted with the harness's own
parser; the check is **observed running** (`ran === 1` first: a `-t` matching
nothing and a mutant that failed to load both report zero failures); the
binding signature appears **exactly once**; the mutant has **no relative
imports**. Example (#224): `suiteVerdictViolations` in `gates/workflow.test.ts`,
`test/suite-binding-mutation.test.ts`.
