---
doc-type: reference
status: active
owner: jason
updated: 2026-12-21
---

# Incident case set (#1658)

Every number this repository has about reviewer quality comes from the
synthetic control in `evals/ai-review-control/`. That control measures
whether a planted defect is found. This set measures something else: whether
the defects that actually reached `main` would have been found. Scoring the
reviewer against it is `score.ts`, below (#3208, #1659).

## What counts as an incident

A defect that a merged pull request put on `main` and that was found after
the merge. It ends one of two ways:

- **revert**: a later pull request undid the one that caused it.
- **fix-forward**: a later pull request fixed it in place.

A defect that no pull request introduced, such as one present since the
first commit, is not a case: there is no change a reviewer could have read.

## A row

`cases.json` holds `{"cases": [...]}`, one object per incident:

| Field | What it holds |
|---|---|
| `causedBy` | the number of the pull request that introduced the defect |
| `incident` | what broke, in a sentence |
| `where` | the files the bug lived in, as a list |
| `fixedBy` | the number of the pull request that fixed it forward or reverted the cause |
| `fixKind` | `fix-forward` or `revert` |
| `issue` | optional: the number of the issue this row records. A fix-forward candidate is an issue, and one pull request can close several, so a row naming an issue holds only that issue. A row without it holds the issues its `fixedBy` closed, as before. Present, it must be a positive integer |
| `confirmedBy` | the person who confirmed the case, or `null` until one has |

`lib/incident-cases.ts` reads the set. A row with a missing or malformed
field refuses the whole set, naming the row and the field. So do two rows
with the same `causedBy` and `fixedBy`, confirmed or not: they are one
incident entered twice, and once confirmed the scorer would count it
twice. The refusal names every row holding it. One cause fixed by two
pull requests is two rows, and so is one fix for two causes. A set with no
confirmed row reads **UNMEASURED**, whether it holds zero rows or fifty. It
never reads as an empty pass.

## How a case gets confirmed

Only a person who knows the code confirms a case: they check that the
defect is real, that `causedBy` introduced it, and that `where` is where it
lived, then put their name in `confirmedBy`. An agent never fills in
`confirmedBy`, including for a row it wrote. An agent confirming its own
cases satisfies the letter of the criterion and removes its point.

## Finding candidates

```bash
bun scripts/incident-candidates.ts
```

It searches the history of `origin/main` for commits whose subject is
git's revert form, `Revert "<title>"`, and the tracker for closed `bug` and
`from-consumer` issues closed by a merged pull request. It prints how many of each it read, then
one line per candidate, marked `in set` or `missing`. When it finds nothing
it prints `EMPTY` beside those counts, which is a reading and not a pass. A
source it could not read makes the run **UNMEASURED**, and then it lists
nothing.

A candidate is not a case. The script cannot know which pull request caused
a fix-forward. A person names it, and many closed bugs are older design gaps
rather than defects a pull request introduced.

## The gap, read daily

`.github/workflows/incident-gap.yml` runs the script above every day and
puts its last line in the run's summary:
`incident-gap: fix-forward N of M candidates are not in the case set; revert N of M.`
A revert is refused on its own pull request
(`test/incident-case-obligation.test.ts`); a fix-forward cannot be, because
git does not record that another pull request caused it. So it is counted
and not enforced (Jason's choice on #3127, CRC-M3). A source the run could
not read fails the run: UNMEASURED is not a zero.

## Every new incident adds a row

The standing rule is `.claude/rules/incident-cases.md`: the pull request
that reverts or fixes forward an incident adds its row here, with
`confirmedBy: null`.

The revert half is checked (#3127). `test/incident-case-obligation.test.ts`
reads the branch's own commits, `origin/main..HEAD` without merges, through
`lib/incident-case-obligation.ts`. A commit counts as a revert when git's
`This reverts commit <sha>.` line names a commit already on `origin/main`.
That commit's subject names the pull request that caused it: the squash
suffix ` (#N)` that ends it, or GitHub's `Merge pull request #N from …`.
The set must then hold a `revert` row whose `causedBy` is `N`. Until it
does, the suite is red, and the failure prints the row to add. Four kinds
owe nothing:

- a revert of a commit not on `origin/main`: the branch's own work, and
  also a merged pull request's pre-squash branch commit, which a squash
  merge never puts on `main`. Git cannot tell the two apart, so the second
  is an undercount;
- a revert of a commit whose subject names no pull request, because nothing
  on it says which pull request landed it. A rebase-landed commit with no
  ` (#N)` is one;
- a revert of a revert titled in git's `Revert "…"` form, which reapplies a
  change;
- a revert that a later commit on the same branch reverts again, while that
  later commit is not itself reverted: in an odd chain the first still owes.

Every other revert owes a row, a deliberate rollback included. So does a
revert of a commit titled in prose, even when its body carries git's line:
a squash body pastes every branch commit's message, so the line may come
from one commit among several. Whether it undid a defect is for the person
confirming the row, who deletes the row if it did not.

On `main` the range is empty, so the check never turns `main` red after a
merge. It reads **UNMEASURED** when the clone is shallow, when the base
cannot be resolved, or when git cannot answer whether a commit landed. A
`Revert "…"` subject whose git line was deleted is not read; the test holds
that as a case. A rebase-landed commit carries no GitHub mark, so its own
trailing ` (#N)`, often an issue number, is read as the pull request; this
repository squash-merges. A stale local `origin/main` reads a commit merged
after the last fetch as never landed, so fetch before trusting a local
green.

A fix-forward leaves no mark in git, so nothing checks that half yet. A
person decides that a pull request fixed what another one introduced, and
the rule asks them to add the row.

## Scoring a reviewer against it

```bash
bun evals/incident-cases/score.ts --reviewer <id> --findings <dir> \
    --baseline-ref origin/main --mode change
```

For each confirmed row, `<dir>/<causedBy>.json` is the findings payload the
reviewer under test wrote for the pull request that caused the incident. It
uses the contract's shape plus a `reviewer` key. A case is **CAUGHT** when
the payload holds a blocking finding (`critical` or `high`) in a file the row's
`where` lists. Otherwise it is **MISSED**: an advisory finding would not have
stopped the merge either. The payload also carries `changedFiles` and
`lineCounts`, which `drive.ts` recomputes from the measurement's two trees by
the gate's own rules. With them, the scorer demotes what the live
gate demotes: a finding outside the pull request, or one citing a line past
the end of its file. Without them the case is UNMEASURED.

The score covers the whole set or nothing. One confirmed row with no
payload, an unreadable payload, or a payload recorded under a different
reviewer makes the reading **UNMEASURED**, and the row is named. So does a
set with no confirmed row.

`baseline.json` beside this file is the accepted score. `score.ts --out`
writes a reading in the shape the baseline takes, and a person commits a
MEASURED one there. A pull request that touches the reviewer is **KEEP**
only when it raises that score, and **DROP** otherwise. The daily run reads
**DRIFT** when the reviewer on `main` scores below it. A baseline scored over
a different case list cannot be compared, so the verdict is UNMEASURED until
the baseline is taken again. The same goes for a row whose `where` now lists
different files, because the scorer reads `cases.json` from the pull
request's tree. Each case in a reading records its `where` so this can be
checked (#3220). DROP, DRIFT and every refusal exit 2.

Every reading also names the findings reader that scored it. `score.ts`
imports the reader from its own checkout. The live gate adjudicates with the
release that `.github/workflows/ai-review.yml` pins
(`bunx rungate@<version> ai-review-findings`). The reading lists the files of
the checkout's reader with their git blob ids. The script bundles the reader
with only what it uses from its imports, once from the checkout and once
from the release tag `v<version>`. It reads **SAME** when the two bundles
are identical, **DIFFERENT** when they are not, and UNMEASURED when it
cannot compare them, for example when the tags were not fetched. It compares
bundles rather than files because the reader takes its constants from
`lib/scaffold/ai-review-step.ts`, the file that also holds the reviewer's
prompt, and a prompt edit is not a reader change. In `change` mode a pull request is KEEP or DROP
only when its reader is SAME and the baseline was scored by the same
release's reader. Otherwise the verdict is UNMEASURED, because a score the
reader moved is not the reviewer's. To score a reader change on purpose, run
it by hand with `--reader-change`. So commit a baseline from a SAME reading.

`.github/workflows/reviewer-eval.yml` runs it daily, on demand, and on every
pull request touching the reviewer's files. Its reading appears in the job
summary and as an artifact. When it scored nothing, a warning annotation
says UNMEASURED. `baseline.json` is committed: scheduled run 50737487188 (2026-12-21) read MEASURED, 1 scored, 0 caught, reader SAME at `rungate@0.8.72-rc.0`, committed on Jason's word (#5102). Each later re-take goes back to him.

## Putting a case in front of the reviewer

`drive.ts` runs before the scorer in the same job (#1659). Each confirmed
case becomes a draft pull request that the deployed `ai-review` job reviews.
It is opened with rungate-bot's token from the secret `RUNGATE_BOT_TOKEN`,
which needs the `repo` and `workflow` scopes, because the base rewrites a
workflow file.

- **base** is where the causing pull request forked, the merge-base of its
  own head and its base, with the reviewer under test's
  `.github/workflows/ai-review.yml` and `REVIEW.md` written over it.
- **head** is the causing pull request's own head (`refs/pull/<n>/head`),
  with the same overlay, committed on top of base. Its diff is the diff the
  reviewer read, whether the pull request was squashed, rebased or merged.

The reviewer reads a pull request's title and body as its intent, so a
measurement carries the causing pull request's own. Mentions, issue
references and github.com links are defanged with a zero-width space, so a
daily run notifies nobody and cross-references no issue. Both trees drop
`evals/incident-cases/`, which names the case, and the eval workflow itself.
Branches are `measurement/<tag>-c<index>-{base,head}`, and no commit message
names the case or the eval. When the review finishes, round 1 is captured
from the ledger and written as `<causedBy>.json`. It carries the reviewer id,
plus the changed files and line counts recomputed from the two trees by the
gate's own rules.

**What it will not measure.**

- **A changed `ai-review.yml`.** claude-code-action declines a run whose
  workflow file differs from the default branch's copy. So on a pull request
  that changes the reviewer's prompt, tools or model, nothing is opened and
  the reading says why. That change is scored by the daily run after it merges, where a fall below a baseline above 0 reads DRIFT; nothing reverts it for you.
- **A `REVIEW.md` change.** This one is measured before it merges.
- **A pull request whose reviewer files match its base.** Nothing is opened
  for it, because there is nothing new to measure.

Every pull request and branch a run opens is closed and deleted, however the
run ends; a sweep step does the same by tag if the job is cancelled. Each
case that cannot be measured is named and gets no payload, so the scorer
reads the whole reading UNMEASURED. The causes:

- a diff touching the overlaid or dropped files, renames included
- a review that does not finish within 60 minutes
- three forge errors in a row on one measurement
- a run with no token, including a fork's pull request, which is never given one

**What a confirmed case costs, per run:**

- three reviewer passes
- the CI suite and the other `pull_request` workflows its historical tree carries
- a card that `board-intake` adds to the project board

## Where the set stands

On 2026-12-21 the set holds one confirmed row (#2991, over `lib/board-init.ts`),
and its first MEASURED reading is the committed `baseline.json`: 1 scored, 0 caught, so the daily run cannot read DRIFT until a baseline above 0 is committed.
The baseline was scored at the gate pin `rungate@0.8.72-rc.0`, and `ai-review.yml`
now pins `rungate@0.8.72`. In `change` mode the reader release must match, so
while they differ a pull request touching the reviewer reads UNMEASURED; the
daily run is `drift` mode, which does not check the reader, so it reads HELD or
DRIFT. A larger case list needs a re-take, which goes back to Jason.

On 2026-11-30 the set held no rows, so it read UNMEASURED. The first run
of the candidate script read 2,219 commits on `origin/main`, 0 of them
reverts; 129 closed `bug` issues, 99 of them closed by a merged pull
request; and 16 closed `from-consumer` issues, all 16 closed by one. That
is 115 candidates, every one a fix-forward whose cause no one has named
yet. A row is added when a person names the cause and confirms it. No row
here was written on an agent's judgement alone.
