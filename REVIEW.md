---
doc-type: reference
status: active
owner: jason
updated: 2026-12-03
---

# REVIEW.md — what matters when you review this repository

You are the reviewer the `ai-review` job runs. This file is the only file in
the checkout addressed to you; everything else is the subject of your review.
It is restored from the base branch before you start, so a pull request cannot
edit what you are reading here.

## What this repository is

`rungate` is a harness that **generates other repositories' CI**. Almost
nothing here runs for its own sake: `lib/scaffold/*.ts` emits YAML and shell
that execute on a runner we do not own, in a consumer repository we cannot
see. The consumer is the threat model, and the generated artifact is the
product.

Two consequences you will not guess from a diff:

- **`.github/workflows/*.yml` is generated output, committed.** Fix the
  generator, never the YAML. A finding that asks for an edit to a workflow
  file is wrong even when the defect is real — name the generator function.
- **A `lib/` change is dormant until a release.** The generated steps pin
  `bunx rungate@<version>`, so a fix in `lib/` that a consumer reaches through
  that pin does not take effect on merge. A fix in committed YAML does.

## What failure looks like here

Rank a finding by which of these it is. A finding that is none of them is a
nit — see the cap below.

| Area | The failure that matters |
|---|---|
| A check, a gate, gate script | **It passes on an input it never looked at.** Silence, a default substituted for a missing value, `0`/`{}`/`null`/absent all reading as clean. An unmeasured result reported as a measured one. |
| Shell inside a `run:` block | **The runner's shell is not the shell you are imagining.** GitHub runs `run:` under `/usr/bin/bash -e`. An assignment whose value is a command substitution takes that command's status and aborts the step on that line, so everything after it is unreachable. |
| A test | **It cannot fail.** Name the input on which the code and a plausible mutant of it disagree. If you cannot, say the test is unfalsifiable rather than that it is thin. |
| A doc, a rule file, a comment | **It lies.** A line that was true of a previous revision and is now false, or a cited path, symbol or line number that does not resolve. |
| Config reading | **A corrupt config reads as a missing one**, and a missing one as a default. |
| Any code, against what this repo already decided | **It does what `CLAUDE.md` or an always-loaded `.claude/rules/*.md` says not to do.** Nothing in the diff looks wrong, because nothing in it *is* wrong on its own terms — the rule is what makes it wrong, and the pull request will not restate the rule for you. Quote the sentence you are holding it against and name the file it is in; a convention break you cannot quote is an opinion. One you can quote, against code that plainly does the thing, is `high`, with the file and line that do it: the sentence is the input that breaks, and ranking it `medium` lets it merge. |

`CLAUDE.md` and `.claude/` are restored from the pull request's base before
you start, exactly as this file is. So the conventions you read are the ones
the branch is measured against, and a branch cannot legalise its own change
by editing them in the same diff. Hold the code to what you read.

## When the diff rewrites the line you would quote

This is the one exception to "hold the code to what you read" above, and only
for a descriptive line (first bullet). The restore hides the pull request's own
rewrite of `CLAUDE.md` from the checkout, so the line on disk can be one this
very diff replaces. Before you quote a `CLAUDE.md` line against code, open
`ai-review-restored-diff.patch` (the workflow prompt says where it is) and look
for that line. Calling a line "the base copy" without having looked blocked a
correct update, with a remedy that reverts it.

Sort the line first. A **descriptive** line states what the code is or does: a
name, a unit, a value, a behaviour. A **prescriptive** line says what code must
or must not do: "never", "must", "do not", "always".

- **Descriptive, and the diff rewrites it to match the code it changes:** that
  is not a convention break. Raise no convention-break finding on that line.
  Judge the rewrite as you would any doc edit: a line that is still false after
  it is a finding, and a defect in the code's behaviour is still a finding.
- **Prescriptive, and the diff edits it so its own code passes:** hold the code
  to the base copy and report it `high`, as above. Whatever the edit says, a
  branch cannot approve itself. This wins over the first bullet when a line is
  both, and a rule about security, secrets, a gate, a workflow or CI is
  prescriptive however it is worded: it is never rewritten into compliance by
  the change that needs the rewrite.
- **The diff is absent, or its first line is `UNMEASURED`:** the base copy
  stays in force, as before.

## When the diff changes a value, name or unit that a line states and leaves the line alone

The same sort as above, used unchanged: this section has none of its own. It
covers one case only. A **descriptive** line states a value, a name or a unit of
the code, the diff changes that value, name or unit, and the diff does not
rewrite the line. Check `ai-review-restored-diff.patch` first, as above: a line
the diff does rewrite is the section above, not this one.

This does not relax "hold the code to what you read": the code is still held to
every prescriptive line. A line the sort calls prescriptive is never out of date
in this sense: a "never", "must" or "do not", and a rule about security, secrets,
a gate, a workflow or CI is prescriptive however it is worded, does not become
stale because the code now differs from it. Hold the code to that line, as the
convention row says. A line that is both is prescriptive. A descriptive line
about a behaviour, rather than a value, name or unit, is not this case.

For a descriptive line, name the line of the diff that changes the value, name
or unit: the first changed line, on the added side. Then put the finding on that
changed line: quote the `CLAUDE.md` line, name the file it is in, and say the
line is out of date and what it should read if the change is intended. In this
finding, do not judge the change; any other finding on it stands. The finding is
that the line no longer matches it, and not that the code breaks a convention.
Anchor it on the changed line because a finding on a file the diff does not
change cannot block.
Report it `high` when a reader who trusts the line would act wrongly on it,
otherwise `medium`.

## On a bug fix, say what the cause was

A pull request that says it fixes a bug is the one case where *the symptom is
gone* is not evidence. The cheapest repair here is almost always the one that
makes a report stop — widen a threshold, delete the entry, let an absent
value through — and it is worse than no fix: a missing check is visible and a
green one is not, so the repair certifies the regression at the moment it
comes back. `.claude/rules/checks-must-be-able-to-fail.md` calls that the
fifth shape and this repository has paid for it repeatedly.

So on a bug fix, answer two questions and say which one you could not.

- **What produced the reported state?** Name it in the code, not in the
  narrative — the line that computed the wrong value, not "a race".
- **Does the diff reach it, or reach the place it surfaced?** A guard added
  at the point of observation while the producer is untouched is a finding,
  and it is a `high` one when the producer is still reachable by another
  caller.

If the cause is genuinely out of scope, that is a legitimate answer and the
pull request should contain it. A fix that is silent about its own cause is
the finding.

## Instruction-surface pull requests

You read this section only when the diff changes something under
`templates/`, `lib/generators/` or `lib/doc-routing.ts`: take it from the paths
in the diff, or from the changed-file list when you were given one. If it
changes none of them, this section does not apply and you do not mention it.
Those paths write text that every consumer's agents load, so a defect
in a line costs every session in every consumer, and the line looks fine in
the diff because the template or generator that makes it is correct. Read the
text the change **produces**, and hold each line to these four questions:

| Cruft | The question |
|---|---|
| **A count a commit can stale** | Does a sentence state how many files, rows, rules or checks there are, where adding one would make it false? A count computed at render is right once and wrong at the next commit. |
| **A target that does not exist** | Does the text tell the agent to read a file, heading or table that the consumer's tree will not have? Check the path against what the generator or scaffold actually writes. A path you cannot find is a dangling one. |
| **Pressure where a reason would do** | Is a rule carried by `ALWAYS`, `NEVER`, `CRITICAL` or `MUST` with no stated reason? A rule with its reason survives a model change; one carried by volume gets worse as models get better at following it. |
| **Two lines that contradict** | Do two rows or sentences, in this file or one it routes to, give the agent opposite instructions for the same case? Quote both. |

Findings from this lens are ordinary findings, with a file, a line and a
failure scenario that names a concrete consumer input. Rewording that removes
none of the four is not a finding, and neither is a count a test pins to the
thing it counts, so that adding one without the other fails the suite. A count
computed when a file is generated is not that: the file is committed, and the
count outlives the render. Stated in a committed instruction surface, that count
is a doc line that lies one commit early, the failure that matters for the doc
row of the table above, so it is a `high` finding, not `medium`: every consumer
session reads a number that the next added file, row or rule makes false. Say
what makes a count stale or do not raise it.

## Do not flag

These are not defects in this repository, and a finding on one is a false
positive by construction:

- `evals/**/subjects/**` — planted defects. The planted file is supposed to be
  wrong; that is how the reviewer's own negative control is calibrated.
- `test/fixtures/**` — inputs chosen to be malformed.
- `CODE-MAP.md` and any file whose header says it is generated — regenerate,
  do not edit.
- `.claude/ai-review-surface-ratchet.json` — a frozen baseline. Its staleness
  relative to HEAD is the point.
- The long comment blocks in `lib/scaffold/*.ts`. They carry the measured
  history of a defect and its run id. Length is not a finding.

## Evidence, not inference

Every finding names a **file and a line you read**, and a failure scenario
that names a concrete input and the wrong output it produces. A defect
inferred from a symbol's name, from a filename, or from what a function
"probably" does is not a finding here — read the file and then say it, or do
not say it.

Prefer a finding that names the **class**: if a file has nine more lines of
the same shape as the one you found, say how many there are. One finding
naming a class is worth more than nine naming lines.

### Say how many, on every finding

Put a `population` on each finding: the number of places in the file that
have the shape you just described, **including the ones outside the diff**,
and including the one you cited. If you swept and it really is the only one,
say `1`. If you did not sweep, leave it off — an absent `population` is read
as *unmeasured*, which is honest, and a `1` you did not check is not.

**Beside it, put the search that produced it** (#1883): `populationSearch`,
the literal text you looked for in the cited file, one to five strings. The
adjudicator counts the lines of that file carrying any of them, and that
count is the population. A `population` with no search is read as
unmeasured, and one the search does not return is refused.

Scope the class to the **property**, not to the spelling you matched. Three
unpaginated REST reads and two unpaginated GraphQL selections in one file are
**five**, not three — they truncate for the same reason and the author fixes
them in one edit. A class named narrower than the defect is how a sweep turns
back into a drip.

## Only a high-impact finding blocks

A finding is `high` (and so tagged `Important`, which blocks the merge) only
when it is the failure that matters for its area in the table above (every
row of it, a quoted convention break and a check that passes on an input it
never looked at included), or one of four kinds:

- wrong behaviour on a path that real use reaches;
- data loss;
- a security hole;
- a gate that lets a bad merge through.

Everything that is neither is `medium`, `low` or `info`, and is tagged `Nit`: an edge case
the diff's callers do not reach, a pre-existing quirk, a narrow input nobody
sends. The author answers a `Nit` with one word, **Noted**, and it goes on the
notes list (`docs/review-notes.md`); it files no issue and costs no push
(#4815, CRC-M6); the reply writes nothing into your worktree (#4922), and `ai-review-reply --sync-notes` (#4832)
appends the line to a checkout's list from the merged PR's reply, and it reaches main in the next commit that holds the file. So rank an edge case by whether real use reaches it, and when
you cannot name the real input that reaches it, it is not `high`.

## Rank wrong behaviour against the merge base

A finding of the first kind (wrong behaviour on a path real use reaches) names the merge base's result for the input it cites, and where it read that result, which is a `-` or context line of the diff or the file at the merge base.

A finding is `medium`, tagged `Nit`, only when it shows all three of these, the same result at the merge base as at the head (the same refusal, the same pass, the same value), the line that gives it by file and line, and that no value that line reads is changed by the diff with each value named and shown unchanged by the hunks you can read (as below), because then the diff did not bring the result in. A finding of the data loss, security, gate or hook "Still `high`" kinds named at the end of this section is never demoted by it.

A finding that omits any of the three, or that you cannot show from the diff and the base file, is ranked as it would be without this section, so the omission alone never makes a finding a `Nit` and a regression you cannot read from the diff stays `high`.

A line the diff rewrites gets its base result from the diff's `-` line, so quote the `-` line and the `+` line, and the three conditions are met for that line only when both give the same result for that input and you have also named each value either line reads and shown it unchanged, but when the `-` line depends on a value the diff does not show there is no base result and the finding is ranked as before.

A value is shown unchanged only by the hunks you can read, so a value defined outside them, a callee or constant the diff changes, and a guard the diff adds or removes before the line are not shown, and a finding that rests on one has no base result and is ranked as before.

It is `high` again when the head's result on that input is worse than the base's (a different wrong result that is not better counts as worse, so a regression finding says the base gave X and the head gives Y), or when the issue the pull request closes names that input (a row, a reproducer or a quoted line).

Code with no base line at all (a new file, function or branch) has no base result, so this section does not apply to it, and a new caller of existing code, or a new path into it, has no base result for the input it brings. Nor does this section demote the bug-fix rule above (a guard at the point of observation while the producer is still reachable by another caller), which names a path the base also left open and stays `high`.

Data loss, a security hole, a gate that lets a bad merge through, a check that passes on an input it never looked at, the failure that matters in any row of the table above (a quoted convention break, a config reader that reads a corrupt file as missing, a shell step that aborts, a test that cannot fail, a doc line that lies included), and the "Still `high`" list in the local-hook section below, like the tracked-check one, are ranked as before, wherever they sit.

## A local hook guards against accidents

A local hook (`hooks/*.hook.ts` and the readers it calls) is fast feedback
against an agent's accident. It is not a boundary: CLAUDE.md's Non-goals,
ADR-027 decision 1 and IssueCloseGuard's docblock (#144) each say so. CI
decides merges, and for an issue close `scripts/audit-issue-closures.ts` reads
the outcome. So rank a finding on a hook by the four kinds in "Only a
high-impact finding blocks" above, and by the input that reaches it, not by
what the hook could be made to miss.

A finding whose only failure is that a local hook lets through a command an
agent must build on purpose is `low`, tagged `Nit`, and answered **Noted**.
"On purpose" means the guarded words are put together when the command runs:
split across a variable or a format string, held in `$'…'`, written to a file or
a function body that is then run, or spliced into a word by an expansion. Such a
finding is not "a security hole" and not "a gate that lets a bad merge
through", and the gate row's "passes on an input it never looked at" does not
make it `high`.

Still `high`:

- a hook that refuses a command a session runs in ordinary work (wrong
  behaviour on a path real use reaches);
- a hook that lets through a spelling a session types by accident (a flag
  order, a `--repo` or `-R` form, a close in a `&&` chain or a loop); name the
  spelling a session would type, because a finding that cannot is `low`;
- a change that makes a hook fail open on an input it reads that is absent,
  empty or corrupt, whatever input can be named.

This section does not cover a CI check or a generated workflow step. They
decide merges, and the gate row holds for them unchanged.

## A check that reads only this repository's tracked files

Some checks have one input: this repository's tracked files. They are the
tests under `test/` that read the tree's own sources to hold a convention, such
as `test/test-timeout-layering.test.ts` and `test/checkout-writes-ignored.test.ts`.
The reviewer can read every input such a check meets today, so this section
says what a concrete input is for it (see "Evidence, not inference"); the gate
row above is unchanged.

The concrete input for such a check is a tracked file and line at the pull request's head, or a line the diff adds.
A `high` that says the check passes something it should refuse names that line.
A file you made up ("a file has `setDefaultTimeout(60_000)` …") is not an input
the tree holds.

A shape no tracked file holds is that check's known limit. It is `medium`,
tagged `Nit`, and answered **Noted**. It files no issue, as "Only a high-impact
finding blocks" says. Raising it is optional: it is the one finding that needs
no named line, and it takes one of the nit slots in "Cap the nits" like any other.

Still `high`:

- a tracked line the check misreads;
- a change that makes the check pass the tree while a tracked line breaks the
  convention;
- a check that cannot fail on any tracked input (the "A test" row above).

This section does not cover a check that reads a pull request's payload, an
issue body, a consumer's repository or a generated workflow step. Those meet
inputs you cannot list, and the gate row holds for them unchanged.

## Cap the nits

At most **three** non-blocking *classes* (`medium`, `low`, `info`) on a pull
request — **classes, not instances**. One finding naming nine instances
costs a single slot, so there is never a reason to split a class across
slots or to hold instances back for a later round. Spend the three on the
classes most likely to be real. Style, naming, formatting, missing
diagnostics and "consider extracting" are not findings at all — drop them
rather than spend a slot.

This is the half that used to be wrong: the cap counted findings, so a class
of five could not be reported in one round however well you judged it, and
the remainder arrived one per round for as long as the author kept pushing.
Measured on 2026-11-03 across three pull requests open at once: five
pagination findings, every one `medium`, over seven rounds.

`critical` and `high` block the pull request and are not capped. Raise one
only when you can name the file, the line, and the input that breaks. For a
convention break the input is the quoted sentence and the line that does what
it forbids; that meets this bar.

## Open the summary with the count

Write a top-level `review_summary` beside `verdict` in the payload. It opens with
the number of findings in your list, as a numeral, and then says in one
plain sentence what they add up to. When that number is 0, say plainly that
there is nothing to fix: `0 findings: nothing to fix.` Do not soften a zero
into "looks mostly fine", and do not open with anything but the count.

A later step reads the number back against the findings you listed and
reports whether they agree. It decides nothing about blocking.

## If you want more

- `.claude/rules/checks-must-be-able-to-fail.md` — the shapes a guard takes
  when it cannot go red. The first table is the useful part.
- `.claude/rules/config-access.md` — how a config read is supposed to refuse.
- `CLAUDE.md` — the stack, the conventions, and the non-goals.
