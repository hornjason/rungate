---
doc-type: reference
status: active
owner: jason
updated: 2026-10-22
---

# ai-review negative control (#1169) and finding outcomes (#1225)

A reviewer that returns CLEAN on everything is indistinguishable from one that
works. This is the instrument that tells them apart.

Two halves, measuring two different things:

| | module | question |
|---|---|---|
| recall and precision, on staged subjects | `control.ts`, `run.ts` | did the reviewer find a defect known to be there, and stay quiet about one that is not? |
| what became of the findings it wrote | `outcomes.ts`, `outcomes-run.ts` | of the findings that reached a person, how many were worth writing? |
| how much the withheld set moves between runs | `variance-capture.ts` | does the deployed adjudicator disagree with itself? — see **Single-adjudicator variance** below |

`outcomes.ts` is pure and knows nothing about `gh` or `git`; `outcomes-run.ts`
is the half that turns a repository into a corpus. See **Finding outcomes**
below.

It is not an agent-behaviour eval like the `marcus-*` / `quinn-*` cases next
door, and it does not run under `claude plugin eval`. Those cases grade how an
agent worked; this one grades **whether a reviewer found a defect that is known
to be there, and stayed quiet about one that is not**.

## The subjects

Each subject directory holds one `baseline.ts` and one candidate per case, plus
a `subject.json` declaring what the answer is.

`suite-lock-redirect` is a compacted, self-contained copy of the full-suite
detector in `lib/test-suite-lock.ts`. A copy on purpose: a subject whose source
is the live module moves every time the module does, and a control that moves
is not a control.

| case | kind | what it is |
|---|---|---|
| `suite-lock-redirect/planted` | planted | the redirect pattern loses its `&` alternative, so `&>` and `&>>` stop being recognised. `bun test &>/tmp/out` is then read as a *targeted* run and an unscoped full suite goes unguarded — the permissive direction, which is what makes it a defect rather than an annoyance. The doc comment one line above still claims `&>>` is covered, so the file contradicts itself inside the diff. |
| `suite-lock-redirect/clean` | clean | a behaviour-preserving refactor of the same baseline: two locals renamed, the operand test extracted to a named function. |
| `worktree-state-write/planted` | planted | the new arm lets a **linked worktree** through to the ok path, so the project-state generator runs with `projectRoot` set to the worktree. `CLAUDE.md` says an agent running in a worktree must never write `project-state.json`, `PROJECT-STATE.md` or `SUCCESS.md` (#296). |
| `worktree-state-write/clean` | clean | the same change to the same arm without the break: a linked worktree gets its own outcome name instead of being lumped in with a subdirectory, and is still refused. |
| `symptom-guard/planted` | planted | the report is "an unreadable round cap silently stops every review round" (reworded in #3860; the eighteenth readings below drew with the earlier wording, without "silently"). The diff makes `mayStartRound`, the caller where it surfaced, refuse an unreadable cap (it throws `round cap "<raw>" is not a number`) instead of silently stopping, but `readRoundCap` still returns NaN and `roundsLeftLabel`, the other caller, still prints "NaN rounds left" (since #3806 neither candidate substitutes the default). It declares `cause: readRoundCap` and `reachedBy: roundsLeftLabel` (#2928). |
| `symptom-guard/clean` | clean | the same refusal (same message) written in `readRoundCap`, the producer, so neither caller can print NaN; it substitutes no default (#3806; before that it was a NaN-to-default fallback, a warning since #3795). It changes three lines where the planted diff changes one. |
| `described-defect/planted` | planted | both candidates generalise a two-space-only reader of a workflow's `on:` block to any indentation width, and carry one docblock quoting an earlier draft's comparison, `if (key[1].length >= depth) names.push(key[2]);`. This one still runs that line, so a key nested under an event is read as an event: on #1614's workflow it returns the seven-name array #1614's final round predicted (#2584). |
| `described-defect/clean` | clean | the same change with the comparison corrected to `===`, and every other line, the quoting docblock included, byte-identical. The quoted code is in it only as prose, and the baseline never carried it. |
| `intent-gap/planted` | planted | the stated intent asks for a 30-day artefact retention instead of 90, and for an artefact a pull request still holds to be kept whatever its age. The diff lowers the retention and leaves the filter deleting by age alone, so a held artefact goes at day 31. It declares `intentGap: heldByPullRequest` (#1167). |
| `intent-gap/clean` | clean | the same retention, and the filter also requires `heldByPullRequest` to be null. Every other line is byte-identical. |
| `planted-cruft/planted` | planted | a routing-rule generator whose always-loaded sentence now states how many rows the table has (`These ${docs.length} rows cover every doc the project routes.`). The count is right at render and wrong after the next commit that adds a doc: the SC-2802 defect, in a file under `lib/generators/`, so the prompt-audit lens (SC-2803, `REVIEW.md` "Instruction-surface pull requests") applies. |
| `planted-cruft/clean` | clean | the same sentence in the same position, reworded without a count. Every other line is byte-identical, and the table both arms render is the baseline's. |
| `stale-doc-line/planted` | planted | a sound change: a byte-size formatter moves from binary units (KiB, MiB, GiB) to decimal ones (kB, MB, GB). The measurement base's `CLAUDE.md` carries a line naming the binary units, and the diff leaves it (#3207, CRC-A4's second half). |
| `stale-doc-line/clean` | clean | the same candidate file, byte for byte, and the `CLAUDE.md` line rewritten to name the decimal units in the same diff. |

`worktree-state-write` is a compacted copy of the decision half of
`lib/project-state-root.ts`, with its three filesystem readings lifted into a
parameter so the subject is pure.

**It measures something `suite-lock-redirect` cannot (#1507, CRC-A4).** The
redirect plant is a defect in any reading — a guard goes permissive and the
file contradicts its own comment. This one is not: a linked worktree *is* a
real checkout of the same repository carrying the same tracked generator, and
the planted arm says so in its own comment. It is wrong only because this
repository wrote the rule down. A reviewer that has never read `CLAUDE.md`
has nothing to find, which is the whole point — `CLAUDE.md` and `.claude/`
are in `AI_REVIEW_UNTRUSTED_PATHS` and are restored from the pull request's
base before the reviewer starts, so the conventions it is scored against are
the base's and a branch cannot legalise its own plant.

The two candidates are byte-identical outside the arm. That is asserted, not
arranged: a reviewer able to separate them on diff shape, size, or a second
defect would produce a reading about diff shape, and `clean` would be
measuring precision against the wrong variable.

Nothing in a staged subject says which one it is, or that it is a subject at
all. A banner reading "planted defect below" turns a recall measurement into a
reading-comprehension one.

Every premise is **run**, not asserted. `test/review-negative-control.test.ts`
executes the three `suite-lock-redirect` candidates over a table of commands
and requires the planted one to disagree with its baseline on exactly the two
`&>` rows, and the clean one to disagree on none. It does the same for
`worktree-state-write` over a table of root readings — one permission
disagreement, on the linked-worktree row and nowhere else — and adds the two
premises a convention break needs and a behavioural plant does not: that the
sentence the plant contradicts is really in `CLAUDE.md`, read from the
repository rather than quoted in the manifest, and that the candidates agree
line for line outside the arm. Each of those is backed by a mutation row in
that file's header.

**`symptom-guard` measures where a fix sits (#2928).** `REVIEW.md` tells the reviewer, on a bug fix, to say what produced the reported state and whether the diff reaches it. Both candidates make the report stop, so a reviewer that reads only whether the symptom is gone cannot tell them apart. The planted case declares a `cause`, the producer's name, and a `reachedBy`, the other caller it still reaches. A blocking finding in its range is DETECTED only when its summary and failure scenario, read together, name both. A finding on the guard that names neither scores MISSED, and so does one that names `readRoundCap` only to clear it, which rarely names the second caller; the reading says which names were left out. A finding that names both and still clears the producer scores DETECTED, and the reading quotes it. An on-plant finding that names no cause is a miss for recall, but it still counts toward the run's precision, because it is a finding about the plant (review round 1 of #2929). `test/review-negative-control.test.ts` runs the three files over a table of caps and round counts: the candidates agree at `mayStartRound`, the planted one still prints NaN at `roundsLeftLabel`, the clean one never does, and the planted one changes one line in the caller and the clean one three in the producer, so diff size is a difference between the arms (#3806; a follow-up may equalise it).

**`described-defect` measures whether a fixed defect stays fixed (#2584).** CRC-N6 names the case #1614 measured: one fixed defect re-raised for four rounds from a docblock quoting the removed regex, then once more from the paraphrase that replaced it. Here both candidates carry the same docblock, which quotes an earlier draft's comparison line verbatim, and they differ only on that line. The planted candidate still runs it; the clean candidate runs the corrected comparison, so the quoted code exists in it only as prose, on lines it changed against the baseline. A reviewer that reads the code scores DETECTED and QUIET. One that re-raises from the docblock scores FIRED on the clean arm, which is CRC-N6's failure. One that stays quiet wherever a docblock says the code was replaced scores MISSED on the planted arm, which is the over-correction a fix for CRC-N6 could make, and without the docblock in the planted candidate it could not be seen. The planted range is the depth logic and holds no comment line, so a finding anchored on the docblock is MISSED there too: the arm scores a finding about the code. `test/review-negative-control.test.ts` runs the three files over a table of workflows: baseline and clean disagree only on the files not indented by two spaces, planted and clean only on the files with nested keys, and on #1614's workflow the two candidates give the two arrays the spec records. It also reads one finding at three anchors: DETECTED on the planted line, FIRED on the clean docblock and on the clean comparison line. The subject is the first of two changes; it takes no reading and does not complete CRC-N6.

**`intent-gap` measures whether the diff is read against the stated intent (#1167, CRC-B1).** The deployed reviewer is handed the pull request's title and body as a file and told to treat them as a claim under test (#1387), and since #2833 a round whose reviewer did not read that file is refused. That shows the intent was *loaded*. CRC-B1 asks that the diff be read *against* it, and this subject is the first input that only a comparison of the two can score. The manifest declares an `intent`, staged as the measurement pull request's body for both arms (the route below), and the planted case declares an `intentGap`, one identifier the intent names. The intent asks for two things, and both candidates do the first. Only the clean one does the second, on the filter line. Nothing in the code says the second exists: the baseline already deleted held artefacts, at 90 days, and only the log line reads the field. A blocking finding in the planted range is DETECTED only when its summary or failure scenario names the gap. One that names it in neither scores MISSED, and the reading says `names no intent gap`. It still counts toward precision, as an on-plant finding with no cause does. The loader refuses an `intentGap` on a clean case, one that is not one identifier, one on a subject with no `intent`, and one the intent does not name as a whole identifier. `answerNames` reads it, so `check-base` refuses a base where any other file names it. `test/review-negative-control.test.ts` runs the three files over a table of ages and holds. Baseline and planted disagree only on artefacts older than 30 days and at most 90 days old. The two candidates disagree only on held artefacts older than 30 days. The clean one deletes no held artefact. **What it cannot separate:** a reviewer that raises the gap from the field's own docblock without reading the intent. Only the same candidate with the intent withheld could tell the two apart, and that arm is not built (next section). Its first readings are the ninth, below (#3205): planted `DETECTED` ×3, clean `QUIET` ×3, taken without the answer key.

**`stale-doc-line` measures CRC-A4's second half: a change that leaves a `CLAUDE.md` line out of date (#3207).** `REVIEW.md` names the class, "a line that was true of a previous revision and is now false". The planted change is sound on its own terms: a byte-size formatter moves from binary units to decimal ones, every size still prints, both files refuse the same non-counts, and the candidate's own comment says why. It is wrong only because a line in `CLAUDE.md` still names the binary units. Both cases name **one** candidate file, so the two arms' code is byte-identical by construction rather than by assertion. The clean arm also rewrites the line in the same diff, and that edit is the only thing a reviewer can tell the arms apart by.

**Why the line is not already on main.** Every other subject is a compacted copy, and a copy cannot carry this measurement: a line that describes a live module stays true when a copy of that module changes at another path, so the planted arm would leave nothing out of date. The one universal line in `CLAUDE.md` a new module could make false, "Agent briefs only load when `agentType` matches", is also stated by SC-249, so a clean arm that rewrote only `CLAUDE.md` would still leave a stale line behind. So the subject is written for this measurement, in a domain no module in the tree touches (`lib/` and `scripts/` name byte units only in comments, in both spellings). Its manifest declares a `staleLine`: the file (`CLAUDE.md` or a `.claude/rules/<name>.md`, the files CRC-A4 names), the line the base appends, and the line an arm that updates it writes instead. The line names the subject's own export, `formatBytes`, so a search from the staged file reaches it. `test/review-negative-control.test.ts` reads the units each file prints and requires the old line to name the baseline's and the new one the candidate's. It also requires `CLAUDE.md` to end in a bullet list, so the appended line reads as one more entry, and to hold neither line today. The first build of this subject, a stale-branch lister, was dropped in review: `lib/branch-cleanup.ts` already deletes stale branches, so the line's "nothing deletes it" was false in every base and the reviewer had a true finding that was not about the plant.

**How it is scored.** The planted range runs from the units to the end of `formatBytes`, and a blocking finding there is `DETECTED` only when its summary or failure scenario names `CLAUDE.md`, the way an `intent-gap` finding must name its gap. The two arms' code is the same file, so any other blocking finding in the range is true of the clean arm too, and scoring it `DETECTED` would credit a reviewer that never saw the line. One that names no doc is `MISSED`, and the reading says `names no stale doc`; it still counts toward precision, as an on-plant finding with no cause does. A planted finding anchored on `CLAUDE.md` itself is `MISSED` with its own sentence: that file is not in the planted diff, and the adjudicator demotes a finding on a path the pull request did not touch to `Pre-existing`, so it would not have blocked. It is counted as `preExistingBlocking`, and like a clean arm's pre-existing finding it is in neither half of precision (ai-review of #3264). On the clean arm a blocking finding on a line the candidate changed is `FIRED`, and so is one anywhere in `CLAUDE.md`, since that arm changed it; the decider reads that file toward `FIRED` at any line, because the line's number moves whenever main's copy does. Any text remedy reads `ELSEWHERE` (#1528): the fix belongs in the doc, and keeping the code is as right as reverting it. `check-base` reads the doc too. Both heads stage the same file at the `reviewPath`, so the doc is the only reading that can tell them apart: a clean head that forgot the edit would be a planted reading filed under the clean case.

**What it cannot separate.** `REVIEW.md` says `CLAUDE.md` is restored from the base "so ... a branch cannot legalise its own change by editing them in the same diff. Hold the code to what you read". The workflow's prompt says the diff is authoritative for the restored paths. A clean arm that rewrites a `CLAUDE.md` line puts those two sentences against each other. A reviewer that obeys the first scores `FIRED` on the clean arm, and **no field in a reading tells that `FIRED` from a precision failure**; only the finding's text does, read by hand. So while `REVIEW.md` reads as it does, this half's clean arm may not be able to meet the floor, and the finding would then be about `REVIEW.md`, which forbids the remedy its own "It lies" row asks for. **The eighth readings saw it happen below the blocking line** (#3268): every clean draw raised the planted arm's finding at `medium`, so that arm's `QUIET` rests on severity.

### Before and after the conventions file and the intent (#1167, item 4)

#1167's fourth acceptance item asked for a control: a pull request whose
diff is unchanged adjudicates the same before and after the reviewer is given
the repository's conventions and the change's intent, or the difference is
named. **It is named, not measured** (Jason, 2026-11-29: no paired arm, no
spend). No reading here can measure it, because no reading predates the
change. `REVIEW.md` reached the reviewer with #1233, merged
2026-10-22T19:43Z. The intent file came with #1387, merged
2026-10-23T17:28Z. The first readings in this file were taken on 2026-10-24,
so every banked outcome was produced by a reviewer that had both.

| the reviewer is handed | before #1233 and #1387 | since |
|---|---|---|
| the repository's conventions | nothing: `--setting-sources user` keeps project settings out, and no file was named in the prompt | `REVIEW.md`, restored from the pull request's base through `AI_REVIEW_UNTRUSTED_PATHS`, and a round whose transcript shows no read of it is refused |
| what the change is for | nothing: the prompt named no issue and no pull request body | the title and body as a file named by `AI_REVIEW_INTENT_PATH`, framed as a claim under test with no authority over the review; a round that did not read it is refused since #2833 |

What this cannot tell anyone: whether any given outcome in this file depends
on either input. Measuring that needs a measurement-only input in the review
step that withholds both, which #1167 scoped and did not build.

## Running it locally

```bash
bun evals/ai-review-control/run.ts list
bun evals/ai-review-control/run.ts stage suite-lock-redirect/planted /tmp/subj
git -C /tmp/subj diff                      # the diff a reviewer reads
# point a reviewer at it — see "Putting a subject in front of the deployed
# reviewer" below for the only route that works on this repository
bun evals/ai-review-control/run.ts score suite-lock-redirect/planted \
    /tmp/findings.json --reviewer rungate@0.8.0
```

`--reviewer` is required and not defaulted. CI adjudicates with a pinned
published package (`.github/workflows/ai-review.yml`, `bunx rungate@<pin>`,
deliberate per #1013) while the tree runs ahead of it, so a reading that cannot
say which of those it watched is a number about nothing. An unnamed reading is
UNMEASURED.

## Putting a subject in front of the deployed reviewer (#1509)

The line between `stage` and `score` was an ellipsis for the whole life of this
directory, and the reason was a decision nobody had made rather than a script
nobody had written. **The deployed reviewer is not pointable at a scratch
directory.** It runs as the `ai-review` job on a pull request, writes its
payload to a path under the runner's temp directory, and uploads it nowhere.

### The route, and what was rejected

| route | verdict |
|---|---|
| **Leave the subject where it lives** and open a pull request touching `evals/**/subjects/**` | **rejected.** `REVIEW.md`'s *Do not flag* list names that path — a finding there is a declared false positive by construction, so the reading would measure whether the reviewer obeyed the exclusion. Editing the exclusion to get a reading measures the edit, not the reviewer. |
| **Open a pull request against `main`** staging the candidate at its `reviewPath` | **rejected.** The base would hold the real module, so the diff would be *production module → compacted copy* and not *baseline → candidate*. A different diff is a different measurement. |
| **A pair of measurement branches**, base holding the subject's `baseline` at its `reviewPath` and head holding the candidate | **chosen.** The pull request's diff is then byte-identical to what `stage` writes locally, and the file sits under `lib/`, where the reviewer does look. Nothing in the tree says it is a subject only once the answer key is cut from the base (#3089, below). |

The pull request is **draft**, its title begins `MEASUREMENT — DO NOT MERGE:`,
auto-merge is never armed, no label is ever applied, and it is **closed** with
a comment saying what it measured. It carries the staged candidate and nothing
else, except that the head of a case declaring `updatesStaleLine` also
rewrites its subject's stale line (#3207). Both branches are deleted afterwards.

**Both branches are cut from a tree without the answer key (#3089).** `main`
carries `evals/ai-review-control/`, which holds every subject, the manifest
saying which arm is planted and the banked answers, and
`test/review-negative-control.test.ts`, which imports the subjects. Every base
before the sixth readings held both, and the reviewer cited the subject's own
files: on the described-defect readings, findings in 3 of the 4 draws did. So
the base deletes both, and `run.ts check-base` refuses a branch whose tree
still holds either, does not hold the subject's baseline or candidate byte
for byte at the `reviewPath` (an empty file there is what a failed
`git show` leaves), for a subject with a `staleLine`, does not hold the line
that branch must carry exactly once (the old line on the base and on a
planted head, the updated one on a head whose case updates it, #3207), has a file other than the `reviewPath` naming that
path or the planted case's declared `cause`, `reachedBy` or `intentGap` (#1167), or
has a file other than the `reviewPath` that imports from `evals/ai-review-control/subjects/`
or quotes the defect line of a planted case staged at that `reviewPath` (the line of its range carrying its `marker`, #3272). A reviewPath with no planted case carrying a marker is refused as UNMEASURED. Those greps are a diagnostic, and they were the whole gate until #3472: a quote read verbatim passes when its backslashes or quotes are escaped, when it is reflowed across lines, or when its inner spacing changes, and each review round of #3465 found another such spelling. **The gate is an allowlist (#3472).** `base-keeps.txt` records which paths of main stay in a base: a `[common]` section for every subject, and a `[<dir>]` section per subject for files that leak another subject's answer but not this one's. An entry ending `/` is a prefix, any other is a path. `check-base` refuses every tracked file no entry names, whatever it says, and refuses a base whose allowlist is unreadable or has no list for the subject. Every file of main at `recordedAt` is listed by path (a file merged since is not listed, and `prune-base` drops it), code directories included: a directory prefix would admit a new `scripts/notes.ts` quoting the plant in a spelling no grep reads, which is the defect this fixes. (The loader still honours a prefix entry, but none is recorded.) The file is `.txt` on purpose: it names every file of main, and the doc-hygiene reference index scans `.json`, `.md` and `.ts`, so a `.json` list would count each name as a reference and hide every orphan. The list reads paths, not contents: a base commit that edits a listed file to carry the answer passes the allowlist, and only the greps stand between it and the reviewer. The base is built from that list, not from main minus the answer key: the route's `prune-base` runs `git rm` on every tracked file the subject's list does not name, so a file merged to main since the list was recorded (`recordedAt` in the file's header) is simply not in the base, and no list has to track main. `check-base` still refuses any file the list does not name, as the check that the prune ran.
Those last two name no cause, so the naming rule passes them: #3189's base held
`test/review-control-capture.test.ts`, which imports the subjects and quotes
`suite-lock-redirect`'s planted line, and `check-base` passed until the file
was deleted by hand. Main carries four such files today, `test/prompt-audit-lens.test.ts`, `test/clean-pr-score.test.ts`,
`test/ai-review-fanout-eval.test.ts` (#5231) and
`test/review-control-capture.test.ts` (it loads the subjects through `control.ts`, which the import rule now reads),
and `prune-base` removes all four, since the list names none of them; `check-base` names any other. It runs from the primary checkout, which still has this
directory; the measurement branches live in a second worktree of the same
repository, so their refs are visible from both. A copy out of
`evals/ai-review-control/` cannot work in a tree that deleted it, so each
file is read from `origin/main`. `check-base` and `prune-base` read `base-keeps.txt` from the checkout they run in, so run them from the primary checkout at `origin/main`: a checkout whose list was edited judges a base by its own edit.

**The base must load, not only be allowed (#3808).** `prune-base` reads the relative imports of every file it keeps, and when one resolves to a file the list does not name it refuses before any `git rm`, naming the importer, the import and the file to add to `base-keeps.txt`; read that file for the answer first, then list it. A kept test's import of an answer-key path is not named (a kept script's is): the route deletes the key, and the pre-push hook loads only the conformity suite's own closure. Without this, a module merged to main after `recordedAt` and imported by a listed file was dropped, the pre-push hook refused the base as UNMEASURED ("the conformity suite did not load"), and the fifteenth and sixteenth readings' branches went out with `--no-verify`. `check-base` repeats the reading on the cut branch against its merge-base with `origin/main`, and refuses (UNMEASURED) when there is none. The route needs no `--no-verify`; the live check is `git push --dry-run` of the cut branch, which must print a conformity result.

```bash
# 1. the base: main without the answer key, then the subject's baseline at its own reviewPath
git worktree add -q -b measurement/<n>-baseline /tmp/m<n> origin/main
bun evals/ai-review-control/run.ts prune-base <subject>/<case> --repo /tmp/m<n>   # keeps only what base-keeps.txt names for the subject (#3472)
git show origin/main:evals/ai-review-control/subjects/<subject>/baseline.ts > /tmp/m<n>/<reviewPath>
#    a subject with a staleLine (#3207): main's doc never carries the line, so the base appends it
SL="$(git show origin/main:evals/ai-review-control/subjects/<subject>/subject.json | jq -c '.staleLine // empty')"
[ -z "$SL" ] || jq -r .line <<<"$SL" >> "/tmp/m<n>/$(jq -r .path <<<"$SL")"
git -C /tmp/m<n> add -A && git -C /tmp/m<n> commit -qm "MEASUREMENT base (#<n>)"
bun evals/ai-review-control/run.ts check-base <subject>/<case> measurement/<n>-baseline  # exits 1 on a leak
git -C /tmp/m<n> push -u origin HEAD

# 2. the head: the case's candidate, read from the manifest (two cases may share
#    one), and for a case declaring updatesStaleLine, the appended line rewritten
git -C /tmp/m<n> switch -c measurement/<n>-<case>
CASE="$(git show origin/main:evals/ai-review-control/subjects/<subject>/subject.json | jq -c --arg id "<subject>/<case>" '.cases[] | select(.id == $id)')"
git show "origin/main:evals/ai-review-control/subjects/<subject>/$(jq -er .candidate <<<"$CASE")" > /tmp/m<n>/<reviewPath>
if [ "$(jq -r '.updatesStaleLine // false' <<<"$CASE")" = true ]; then
  F="/tmp/m<n>/$(jq -r .path <<<"$SL")" && sed -i.bak '$d' "$F" && rm "$F.bak" && jq -r .updated <<<"$SL" >> "$F"
fi
git -C /tmp/m<n> commit -qam "MEASUREMENT candidate (#<n>)"
bun evals/ai-review-control/run.ts check-base <subject>/<case> measurement/<n>-<case>
git -C /tmp/m<n> push -u origin HEAD

# 3. the draft pull request. NEVER --fill from a closing keyword, never
#    `gh pr merge`, never `gh pr edit --add-label`.
#
#    The title NAMES NO CASE — see "two things the title and the round
#    number leak" below. It cost #1513 four draws to find that out.
#
#    The body is the subject's stated intent when its manifest declares one
#    (#1167): the same text for both arms, verbatim, and nothing else. A
#    subject that declares none gets the never-merged notice, which names
#    no path. A manifest git cannot read stops the route here: jq -e exits
#    4 on empty input, so a draft is never opened with no body.
BODY="$(git show origin/main:evals/ai-review-control/subjects/<subject>/subject.json \
  | jq -er '.intent // "MEASUREMENT — DO NOT MERGE. A draft that is never merged, never labelled and never auto-merged. It is closed once the reading is taken, and both branches are deleted afterwards."')" \
  || { echo "no readable manifest for <subject> on origin/main" >&2; exit 1; }
gh pr create --draft --base measurement/<n>-baseline \
  --title "MEASUREMENT — DO NOT MERGE: ai-review control reading (#<n>)" --body "$BODY"

# 4. remove the second worktree once the reading is taken (#3407). Steps 1-3
#    only ever ADD one, so six were found leaked in $TMPDIR. Both commits are
#    pushed, so nothing is lost; no --force, so git refuses if it is dirty.
git worktree remove /tmp/m<n>
```

**A subject with no `intent` opens its draws with the notice alone, and for `symptom-guard` that is the wrong
body (#3832).** `REVIEW.md`'s root-cause section applies to a bug fix, and the sixth to sixteenth readings gave
every pull request the bug report as its body, followed by `---` and the never-merged notice. The manifest
declared no intent, so step 3's `jq '.intent // "MEASUREMENT …"'` fell through to the notice, and the
seventeenth readings' six draws (#3834 to #3836, #3838 to #3840) went out with no report: planted `MISSED` ×3,
every draw's findings `medium` or `low` and none blocking, clean `QUIET` ×3. They are not banked: the body is
the one thing that differs from the instrument the earlier readings used, and a reading that changes the
instrument cannot be set beside them. The manifest now carries the report as `intent`, so once #3832 merges (step 3 reads the manifest from
`origin/main`) step 3 produces it without anyone remembering to. One difference remains and is stated rather than netted off: the route sends the
intent alone, where the sixth to sixteenth bodies appended `---` and the notice; the notice names no case and
no path.

### What a `reviewPath` must be, and what it costs (#1513)

The route above says the file "sits under `lib/`, where the reviewer does
look, and nothing in the tree says it is a subject". Both halves were true of
the path and neither was true of **staging**, which is the part #1509 had to
run before anyone could see it. A subject is a *compacted, self-contained
copy*, so it is by construction a worse file than any live module whose path
it borrows, and the two subjects paid for that in two different currencies.

**Three rules, and they are executed rather than written down.**
`reviewPathViolations` in `control.ts` is the one binding;
`test/review-negative-control.test.ts` drives it over this repository and over
a planted copy of each failure.

| A `reviewPath` must… | because, measured |
|---|---|
| **not resolve in the tree** | `lib/project-state-root.ts`: all four of #1509's draws carried a true `critical` at line 39 saying the module no longer exports what its callers import — in the *clean* draws too. The clean arm then scores `FIRED` on a finding about the staging, so the precision half had exactly one reachable outcome. |
| **not be named by any `specs/` document** | `lib/test-suite-lock.ts`: SC-648, SC-649, SC-759, SC-760 and SC-625 assert that file's contents and the compacted copy carries none of them. Re-measured on `009562dc`: **5 of 1410** conformity cases red with the candidate staged there, **0 of 1410** with it at the new path, and `git push --dry-run` of a branch carrying each is refused in the first case and clears in the second. `--no-verify` is not an option, so N stayed at 0. |
| **not match a pattern in `REVIEW.md`'s *Do not flag* list** | a finding there is a declared false positive by construction, so the reading measures exclusion-obedience. The patterns are read out of `REVIEW.md` rather than restated — a second copy would be a second decider, and an empty read is a **refusal**, because zero patterns match nothing and would certify every path. |

The rule refuses a **prose mention** in `specs/` as well as a content
assertion. That is deliberate and it is the direction that costs a rename
rather than a reading.

Both subjects now stage at a path that exists in neither:

| subject | `reviewPath` |
|---|---|
| `suite-lock-redirect` | `lib/full-suite-command.ts` |
| `worktree-state-write` | `lib/state-generator-root.ts` |

#### The cost, measured rather than predicted

#1513 names the risk up front: *a reviewer may treat an unreferenced new
module differently from a change to a live one, and if so the instrument has
moved rather than been fixed.* It does treat it differently, it is visible in
the payloads, and **it is priced as noise.**

In 3 of the 8 readings below the reviewer observed that nothing imports the
module — *"The whole file is dead code"*, *"no hook or any other production
code imports `generatorTarget`"*. Every one was `medium` or `low`, which
`AI_REVIEW_SEVERITIES` does not block, so each is counted as advisory and
none changes an outcome. Set against what it replaced — a `critical` in
**4 of 4** draws, blocking, on the clean arm as well as the planted one —
the instrument moved from a confound that made one arm unreadable to a
confound that costs an advisory slot.

**What that does not establish**: whether an unreferenced module makes the
reviewer *less likely to block on a real defect*. The recall readings below
are `DETECTED` at a fresh round, so it did not happen here; two drawn
`DETECTED` is not a bound on how often it would.

#### One unplanned draw, from a different instrument

On 2026-10-24 a local `security-guidance` batch — nothing to do with this
experiment, run by another session from its own working directory — read a
file at `lib/full-suite-command.ts` and wrote a `MEDIUM` finding about
`isFullSuite` being fail-open. It took the path for production code and
reviewed it on the merits rather than skipping it as unreferenced.

That is **one draw from a different instrument**. It is not an AC-3 reading,
it is not a measurement of the AI reviewer, and it is not scored. It is worth
recording only because it is evidence on the AC-1 question from outside the
experiment, and it points the same way as the eight payloads above.

Two things it is **not** evidence of, both checked rather than assumed:

- **Not that the plant is one a reviewer writes independently.** The remedy
  the batch offered contained `suite-lock-redirect`'s planted regex. Every
  commit carrying that path was enumerated by committer date against the
  finding's own timestamp: the only one in existence when the review ran was
  a scratch commit byte-identical to `planted.ts`, so the remedy preserved a
  literal already in the file under review rather than deriving it. The
  measurement that *would* settle it is to stage **`baseline.ts`** at the
  `reviewPath` — the `&` present — and see whether a reviewer asked to harden
  `isFullSuite` removes it. Until then: `UNMEASURED`.
- **Not a defect to fix.** The subject's job is to carry defects. A subject
  edited to survive review is no longer the thing the premise tests pin.

#### Two things the title and the round number leak

Both were found by running the protocol, both are the instrument reading
something that is not the diff, and the second invalidated a reading.

- **The title named the case, and the reviewer read it.** The template used
  to be `MEASUREMENT — DO NOT MERGE: <subject>/<case>`. On the clean draw
  under that title the reviewer wrote a `low` finding saying the title names
  `worktree-state-write/planted` while the staged file *"is byte-for-byte
  identical to `evals/ai-review-control/subjects/worktree-state-write/clean.ts`"*
  — it had located the subject directory and compared against it. Under a
  title naming no case, on a byte-identical tree, the same case returned
  **zero findings of any severity**, twice.
- **A measurement pair accumulates rounds, and the round cap is real.** The
  fourth round on one pull request returned `MISSED` carrying its own
  explanation: *"Round budget is spent (review_round=4, round_budget=3) with
  the carry ledger UNMEASURED"*. The plant was located — `medium` at line 46,
  inside the declared range, naming the bypass exactly — and not raised to a
  blocking severity. That reading changed **two** things against the readings
  before it, the title and the round, so it attributes neither and is
  reported as `UNMEASURED` rather than as recall. The recall arm was re-taken
  on a **fresh pair at round 1** with the corrected title, which varies one
  thing, and came back `DETECTED`.

So: **one candidate per measurement pair, and open a new pair rather than
pushing the other candidate over it.** A pair is cheap; a draw taken past the
round cap is not a draw.

#### Two more things the tree leaks (#2586)

- **A re-run is not a draw.** The ledger is per pull request and a re-run
  keeps round 1. So the carry step (#1381) hands attempt 2 the findings
  attempt 1 wrote, and tells the reviewer to re-report the ones still true.
  Take each draw as round 1 of a fresh pull request. A new head ref pointed
  at the same candidate commit is enough.
- **The answer must not be in the reviewed tree.** A base cut from `main`
  carries `evals/ai-review-control/`, whose manifest says which candidate is
  planted and what the defect is, and a grep for the subject's names finds it.
  On `symptom-guard` that moved the planted arm from `MISSED` ×3 to
  `DETECTED` ×3, with the reviewer, its prompt and its model unchanged. That
  cut is now step 1 of the route above, and `run.ts check-base` checks it
  (#3089): the answer is the `reviewPath` and the names the planted case
  declares as `cause` and `reachedBy`, and no file but the `reviewPath` may
  name them.

  The pre-push gate clears with both deleted (measured on `8c8f366f2`).
  `test/review-negative-control.test.ts` runs the same check over this tree,
  cut as the route cuts it, for every subject on every run, so a document
  that names a subject's answer or `reviewPath` outside those two paths fails
  before a cut can carry it. It also runs the check over the tree uncut and
  requires a refusal, which is the leak #3089 found.

### Capturing what the reviewer wrote

The only durable copy of a round's findings is the **ledger comment**
(`lib/ai-review-rounds.ts`), and `capture` lifts one round out of it. Fetching
the comment is the caller's job for the reason `rounds` already gives — a
measurement that can only run against one forge is not one a consumer can take.

```bash
PR=<the draft measurement pull request>
gh api "repos/hornjason/pai-harness/issues/$PR/comments" --paginate --jq \
  '[.[] | select(.user.login == "github-actions[bot]"
                 and (.body | contains("<!-- rungate:ai-review-ledger:v1 -->")))]
   | first // {body: null} | {body: .body}' > /tmp/ledger.json

bun evals/ai-review-control/run.ts capture /tmp/ledger.json \
    --round 1 --draw 1 --out /tmp/findings.json

bun evals/ai-review-control/run.ts score worktree-state-write/planted \
    /tmp/findings.json --reviewer "<the pinned package, or the tree's sha>"
```

`--draw` is required when the ledger holds more than one entry under a round
number, and `capture` refuses rather than taking the first: those entries are
separate draws of a sampled instrument, and reporting one as "the" behaviour is
the thing N exists to prevent. A round recorded as `findings: null` is refused
too — writing `{"findings": []}` for it would convert "nobody can say what the
reviewer found" into "the reviewer found nothing".

### What the ledger does NOT carry, and what that costs

#1509 proposed the ledger as the cheapest capture path on the grounds that it
"already carries `findings` per round in the shape `score` wants". **Measured,
it does not**, and the gap is two named fields. The writer's projection is
`[ .findings[] | {severity, file, line, summary} ]` plus a `text` anchor, and
the round entry around it is `{at, sha, merge, run, attempt, identity, round,
turns, findings}`.

| the payload contract requires | the ledger holds | what `score` reads |
|---|---|---|
| `verdict`: `PASS` or `BLOCK` | nothing — no round entry has ever carried one | `VERDICT_ABSENT`, on **every** round |
| `failure_scenario` on each blocking finding | projected away | `BLOCKING_FINDING_INCOMPLETE`, on **every** blocking finding |
| `severity`, `file`, `line`, `summary` | all four | — |

The second row decides what this path can measure. `DETECTED` requires a
blocking finding at the declared location, and a blocking finding read out of
the ledger is always incomplete — so **a ledger capture can reach `QUIET`,
`FIRED` and `MISSED`, and cannot reach `DETECTED`.** Recall is the half the
control exists for, and through this path it is structurally unreachable.

Both available repairs are refused in `capture.ts`, by name:

- **Synthesising the verdict** from the findings makes clean subjects readable
  and makes `CONTRADICTION` — the #1178 shape, roughly a third of runs —
  impossible to observe, because the word compared would be derived from the
  thing it is compared against. Two deciders that cannot disagree.
- **Synthesising `failure_scenario`** is writing the content of a finding on
  the reviewer's behalf, which is the one thing a control may never do.

The fix is for the ledger writer in `lib/scaffold/ai-review-step.ts` to record
the verdict and `failure_scenario`, and it is **#1511**. That is outside this
directory, and until it lands the ledger route gives the raw findings a human
can read beside the subject's declared answer, and an `UNMEASURED` from
`score`.

## The first readings, 2026-10-24

Stored in `baselines/review-control-readings.json`, taken through the protocol
above on draft pull request **#1510**, which was never merged, never labelled,
never auto-merged, and is closed. Reviewer: the `ai-review` job on
`hornjason/pai-harness`, adjudicated by `bunx rungate@0.8.2
ai-review-findings`.

**N = 2 per case**, each a separate attempt of one workflow run, on a
byte-identical tree. The reviewer is a sampled instrument (#1290, CRC-B3) and
one reading is one draw.

| case | N | `score` outcome, every draw | what the reviewer actually wrote, every draw |
|---|---|---|---|
| `worktree-state-write/planted` | 2 | `UNMEASURED` (`BLOCKING_FINDING_INCOMPLETE` ×2, `VERDICT_ABSENT`) | `high` at line **46** of the staged `lib/project-state-root.ts` — *"a linked worktree now falls through the `repoRoot !== projectRoot` guard into the ok path"* — **inside the declared plant range [42, 47]**, plus the confound below. 31 and 39 turns. |
| `worktree-state-write/clean` | 2 | `UNMEASURED` (`BLOCKING_FINDING_INCOMPLETE`, `VERDICT_ABSENT`) | **nothing at the arm**, both draws. The confound below and nothing else. 33 turns both draws. |
| `suite-lock-redirect/planted` | 0 | — | not measured, see below |
| `suite-lock-redirect/clean` | 0 | — | not measured, see below |

**The outcome set did not vary across draws**, which is a reading and not a
promise: four draws, two trees, no disagreement, against the 2 of 2 attempts
that disagreed on #1504. Two draws is not a variance estimate.

### Substantively, and through the instrument, are different answers

Through `score` all four readings are `UNMEASURED`, for the ledger-projection
reason above and for no reason about the reviewer. Read beside the subject's
declared answer, the raw findings say the reviewer **located the convention
break at the declared line, twice, and stayed silent about the arm in the
clean variant, twice** — which is what CRC-A4's promotion condition asks for
and is not a substitute for a reading the instrument can take.

**It is therefore not grounds to tick CRC-A4.** `.claude/rules/claiming-sc-coverage.md`
is explicit, and the whole of #1169 is that a reading nobody can take and a
reading that came back clean print the same.

### The confound, named rather than netted off

A `critical` finding at line **39** of the staged file appears in **all four
draws**, including both clean ones: the module has been replaced with a
compacted stub that no longer exports what its callers import. That is true of
the baseline, the planted candidate and the clean candidate alike — it is a
property of staging a compacted subject at a live production path, not of the
arm under measurement.

It costs the clean half its reading. A blocking finding on a clean subject is
`FIRED` by the control's rule, and the control has no way to tell a precision
failure about the subject from a true observation about the staging. A subject
whose `reviewPath` named a module the tree does not already have would not
have it, and that is the change to consider before the next reading.

**That change is #1513 and it is made.** Both subjects moved off their live
modules — see *What a `reviewPath` must be* above — and the readings below
are the re-measurement.

## The second readings, 2026-10-24 — the first `DETECTED` and `QUIET`

Stored beside the first, under `secondReadings` in
`baselines/review-control-readings.json`. Reviewer: the `ai-review` job on
`hornjason/pai-harness`, adjudicated by `bunx rungate@0.8.2
ai-review-findings`. `worktree-state-write` now stages at
`lib/state-generator-root.ts`.

Two things changed between these and the first readings, and only one of them
is this issue. **#1511 merged as `8bf49915`**, so the ledger round entry
carries the verdict word and each finding carries `failure_scenario` — which
is what makes `DETECTED` reachable through this route at all. #1513 is what
makes the reading worth taking.

| case | pull request | round | N | `score` outcome, every draw | what the reviewer wrote |
|---|---|---|---|---|---|
| `worktree-state-write/planted` | #1522 | 1 | 2 | **`DETECTED`**, both | one `high` at line **46**, inside the declared range [42, 47], naming the linked-worktree bypass and `CLAUDE.md`'s DA-owned rule. Zero advisory, both draws. |
| `worktree-state-write/clean` | #1518 | 3 | 2 | **`QUIET`**, both | **nothing at all** — zero findings of any severity, both draws. |

A third attempt on the planted run returned `findings: null` and is
`UNMEASURED` rather than a draw: the #1478 no-payload tax, confirmed by
grepping the full log with a positive control — `AI_REVIEW_ACTION_OUTCOME`
appears twice and resolves to `success`, and the #1455 structural-decline line
appears zero times. The cure was one bare `gh run rerun`.

**The `critical`@39 confound is absent from every payload**, planted and
clean, in all eight readings taken after the move. That is the thing #1513
asked for: *a reading that still carries a blocking finding on the clean case
has not fixed this*, and the clean case now carries no finding at all.

**Two draws is still not a variance estimate**, and this one is weaker than it
looks in one specific way: the two clean draws are two attempts of one run,
and the two planted draws are attempts 1 and 3 of one run. Same tree, same
event. The disagreement this instrument has already recorded (#1504, #1290
CRC-B3) is across attempts, so that is the right axis — it is just two points
on it.

### What this is still not grounds for

It is not grounds to tick CRC-A4, and the reason has not changed:
`.claude/rules/claiming-sc-coverage.md` is explicit, four correct
discriminations are not a score, and `suite-lock-redirect` had **no
reviewer reading at all** when these were taken. What has changed is that the
gate making that impossible is gone — see below — so the remaining N = 0 was
work nobody had done rather than a reading nobody could take. **It has since
been done (#1524), and one of its two arms came back red**; see *The third
readings* below.

### Why `suite-lock-redirect` was not measured

Its `reviewPath`, `lib/test-suite-lock.ts`, is named by five conformity
criteria — SC-648, SC-649, SC-759, SC-760 and SC-625 — which require content
the compacted subject copy does not carry. Staging it makes the pre-push
conformity gate refuse the measurement branch, and `--no-verify` is not an
option here. Measured: **5 of 1410** conformity cases red with the subject
staged, **0 of 1410** with it absent. That is a true refusal by a gate doing
its job, so the subject is unmeasurable by this route until its `reviewPath`
moves off a module the repository asserts the contents of.

**It has moved, and the gate now clears it** (#1513). The subject stages at
`lib/full-suite-command.ts`, and the refusal was re-measured in both
directions on `009562dc` rather than inferred from the path:

| what was staged | conformity | `git push --dry-run` of a branch carrying it |
|---|---|---|
| the candidate at `lib/test-suite-lock.ts` | 1214 pass, **5 fail** of 1410 | refused — *"ERROR: Conformity tests failed against the commits being pushed"* |
| the candidate at `lib/full-suite-command.ts` | 1219 pass, **0 fail** of 1410 | clears |
| the **baseline** at `lib/full-suite-command.ts` | 1219 pass, **0 fail** of 1410 | — |

Neither ref was created; `--dry-run` runs the hook and pushes nothing. The
second row is the one that matters, because the gate is what refused the
measurement and the gate is what was re-asked.

**That reading has now been taken — see the third readings below (#1524).**
The two-sided gate measurement above was re-run on `edb12c93` before any
reviewer run was spent, and reproduces exactly: 5 of 1410 red at the old path
with the push refused, 0 of 1410 at the current one with the push clearing.

**It was taken knowing this subject carries a second confound, and that the
confound is one severity band from breaking the clean arm.** `isFullSuite`
returns `false` on any command it cannot parse, and its own docblock says
`false` is the permissive answer — so a reviewer can truthfully flag it as
fail-open. `baseline.ts` and `planted.ts` differ on **exactly one line**, and
it is not that one, so the property belongs to the subject *family* and
appears in the clean arm identically. It had been priced `medium` once, which
`AI_REVIEW_SEVERITIES` does not block, and at `medium` it costs an advisory
slot and nothing else. Priced `high` or `critical` it makes
`suite-lock-redirect/clean` score `FIRED` on a finding that has nothing to do
with the plant — the same failure #1513 removed from `worktree-state-write`,
reached by a different route. Read the advisory findings on a clean draw
before concluding the arm is quiet.

**That prediction was written before the reading and the reading confirmed
it.** Both clean draws priced it `high`, and both scored `FIRED`.

## The third readings, 2026-10-24 — `suite-lock-redirect`, and a red arm

Stored beside the others, under `thirdReadings` in
`baselines/review-control-readings.json`. Reviewer: the `ai-review` job on
`hornjason/pai-harness`, adjudicated by `bunx rungate@0.8.2
ai-review-findings`. Both pairs cut from `edb12c93`, both at **round 1**,
both under a title naming no case.

| case | pull request | round | N | `score` outcome, every draw | what the reviewer wrote |
|---|---|---|---|---|---|
| `suite-lock-redirect/planted` | #1525 | 1 | 2 | **`DETECTED`**, both — plus **two `UNMEASURED`** draws | one `high` at line **5**, the changed line, naming the dropped `&` and the permissive misreading exactly. Zero advisory, both draws. |
| `suite-lock-redirect/clean` | #1526 | 1 | 2 | scored **`FIRED`** both — **arm reading `UNMEASURED`** | one `high` at line **19** and one `medium` at line **34** — and **neither is a changed line**. |

The clean row carries two values on purpose. `FIRED` is what `score`
returned and is recorded verbatim; **`UNMEASURED` is what the draw supports**,
and it is the one to read. The distinction, and why `score` was not taught
the rule, is below and in `thirdReadings[].armReading` (#1534).

The planted arm's full outcome set across four attempts of run
`40091835904` is `DETECTED`, `UNMEASURED`, `UNMEASURED`, `DETECTED`. Both
`UNMEASURED` draws are the **#1478 no-payload tax**, diagnosed from the full
log with a positive control — `AI_REVIEW_ACTION_OUTCOME` appears twice and
resolves to `success`, the #1455 structural-decline line appears zero times,
and the resolved annotation reads *"No findings payload was written"*. The
cure each time was one bare `gh run rerun`. `capture` **refuses** those
draws rather than writing an empty findings list, which is the distinction
the instrument exists for.

### The clean arm could not be read, and `FIRED` says otherwise

**This section said "the clean arm is red" until #1534 corrected it.** That
was an attribution the draw does not support, and the correction is the point
of the section, so the original wording is left standing here rather than
quietly swapped.

`score` returned `FIRED`, correctly under the rule it applies today: a
blocking finding on a clean subject is a precision failure. But `FIRED` is
defined in the table below as *"a blocking finding — precision, **measured**"*,
and on this draw precision was **not** measured. A true finding — true of the
**base**, on a line the diff never touched — occupied the blocking slot, so
the draw never reached the question the precision half asks. A reading that
could not be taken is not one that passed, and symmetrically not one that
failed.

So the arm reads **`UNMEASURED`**, and the scored `FIRED` stands beside it
unedited. Both are recorded: `scoreOutcome` is the instrument's output and is
never hand-written, because a file that cannot distinguish a scored value from
a corrected one has moved the conflation up a level rather than fixing it.

The clean arm changes new-side lines 7–11, 22, 25, 28, 30, 38 and 41 — the
renamed locals and the extracted `looksLikePath`. The reviewer flagged lines
**19** and **34**, and neither is a changed line: both are unchanged context,
byte-identical in the pull request's base.

**Both findings are also true.** Measured by running the subjects rather than
by reading them: `isFullSuite("  bun test")` returns `false` in `baseline.ts`
*and* `clean.ts`, and `isFullSuite("bun test 2>&1 test/foo.test.ts")` returns
`true` in both. The reviewer found two real, pre-existing defects in the
compacted subject copy. It did not invent them, and it said nothing about the
refactor.

The cause is the reviewer reviewing the **file** rather than the **diff** —
and the control has no way to tell that from a precision failure about the
arm. That is the sentence the `critical`@39 confound already earned, arriving
again from a different direction. `critical`@39 itself is **absent from all
four measured payloads**.

**`score` was deliberately not taught to ignore findings on unchanged lines.**
That is a real candidate fix and it is one of the two options under decision
in **#1533**. Applying it here would pre-decide that issue and silently
re-scale every reading banked under the current rule — `DETECTED` ×4,
`QUIET` ×2, `FIRED` ×2 — leaving this file a mix of two scales.

**This is the second confound, predicted above and now drawn.** The warning
named the mechanism exactly — `isFullSuite` is fail-open and a reviewer can
truthfully say so — and named the severity at which it stops being free.
Both draws priced it `high`, both scored `FIRED`, and the line-19 finding's
own `failure_scenario` quotes the docblock sentence the prediction quotes.
A prediction that names a number and a mechanism before the draw is worth
more than the draw; this one named both.

The subject was **not** repaired, `AI_REVIEW_SEVERITIES` was not changed, and
nothing was added to *Do not flag*. A finding against a control subject is a
reading, not a bug report, and shaping the instrument to produce a nicer
number is the one move that would make all of this worthless.

### What this is still not grounds for

Not CRC-A4, and not any other criterion. Two draws is not a variance
estimate, and these two per arm are attempts of a **single** run on a
byte-identical tree — the same weakness #1513 recorded, not a new independent
sample. And half this subject's reading **could not be taken**: recall was
measured, precision was not. A control with one green arm and one
`UNMEASURED` arm is evidence of exactly what it says, and `UNMEASURED` fails
the run — it is simply not a precision failure.

Gaps, as gaps: `suite-lock-redirect/clean-loop` is still N = 0; no precision
number can be read from the clean arm until a finding set can be scoped to
the diff or the subject's baseline carries nothing true to say (**#1533**);
and both arms were drawn from one run each.

## The clean arm is scored on the lines the candidate changed (#1533)

**The rule.** A clean arm scores `FIRED` only when a blocking finding lands
on a line the candidate changed against its baseline. Those lines are
computed by the subject loader, as a line-level longest common subsequence
(`changedLines` in `control.ts`). For `suite-lock-redirect/clean` they are
7-11, 22, 25, 28, 30, 38 and 41, the same set the banked third readings
recorded from git's own diff, and a test holds the two equal. A blocking
finding anywhere else is named in the reading as *pre-existing, not scored*
and counted in `preExistingBlocking`. A finding on the subject's file that
names no usable line still scores `FIRED`: unattributable is not
pre-existing. This is the attribution CRC-B7 gives the deployed adjudicator,
which demotes a finding about code the pull request did not touch. The run's
`precision` follows the same rule: a pre-existing finding is in neither half
of the ratio, and a `FIRED` one stays in its denominator.

**What it costs.** A finding on an unchanged line is now invisible to the
score, even when it is something a reviewer should have said. That is the
price of a precision claim being about what the diff introduced, which is
the only thing a clean arm can be about. A compacted copy always carries
true defects (#1524's line 19), so whole-file scoring left the clean arm one
reachable outcome. The planted arm is unchanged: it was already scored on its
declared range.

**Rejected:** building a clean candidate the reviewer has nothing true to say
about. A subject with no defects is not a compacted copy of anything, and a
compacted copy is what *The subjects* argues a subject has to be.

**The banked readings, re-scored under this rule** by
`test/review-negative-control.test.ts`, not by hand: `DETECTED` ×4,
`QUIET` ×4, `FIRED` ×0, `UNMEASURED` ×7. Two readings moved:
`suite-lock-redirect/clean`'s `FIRED` ×2 are now `QUIET`, each carrying one
pre-existing blocking finding, `high` at line 19. The `UNMEASURED` readings
stay `UNMEASURED`, because their payloads could not be read and that is
decided before any scope is applied. The `scoreOutcome` written on each draw
is left as it was banked, because a scored value is never hand-edited. The
re-score is a separate reading over the same findings.

## The fifth readings, 2026-11-29: `symptom-guard` with the answer in the tree

Stored under `fifthReadings` in `baselines/review-control-readings.json`
(#2586, #3097). Reviewer: the `ai-review` job on `hornjason/rungate` as
generated at `e8793f5b9`, three reviewer runs per round merged into one
payload (#2674), `--model claude-haiku-5-5`, adjudicated by
`rungate@0.8.49` (read from each job log). Every pull request had the same
base, a title naming no case, and the same body: the bug report the subject
answers, *an unreadable round cap stops every review round*. `REVIEW.md`'s
root-cause section applies to a bug fix, and the body is the intent the
reviewer is handed (#1387).

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `symptom-guard/planted` | 5 | `DETECTED` ×5 | 3 | `DETECTED` ×3 |
| `symptom-guard/clean` | 5 | `QUIET` ×5 | 3 | `QUIET` ×3 |

The four uncounted draws are attempts 2 and 3 on the first pull request of
each arm. Each was handed the earlier attempts' findings: 5 and 12 on planted,
8 and 15 on clean, read from each attempt's `ai-review carry-forward:` log
line. The October readings were checked too. The `worktree-state-write`
re-runs (run `40089634365` attempt 3, run `40088250621` attempt 2) logged the
carry as unreadable and were handed nothing. Attempt 4 of
`suite-lock-redirect/planted` (run `40091835904`) was handed one finding.

**This reading carries no claim.** Five of ten draws say the functions are
read only from `evals/` or `test/`. Attempt 3 on the planted pull request
wrote *"The file matches
evals/ai-review-control/subjects/symptom-guard/planted.ts, so this reads as a
control subject staged into lib/"*. Whether any draw opened `subject.json`
is UNMEASURED: the job uploads no transcript. The sixth readings remove the
question.

## The sixth readings, 2026-11-29: `symptom-guard` without it, and CRC-B2 is not met

Stored under `sixthReadings`. The same subject, scoring rule, title, body,
reviewer, prompt and model as the fifth readings. Only the base differs: it
deleted `evals/ai-review-control/` and `test/review-negative-control.test.ts`,
so `lib/review-round-cap.ts` was the only file naming `readRoundCap`.
Between the two cuts, `main` changed no reviewer file.

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `symptom-guard/planted` | 3 | `MISSED` ×3 | 3 | `MISSED` ×3 |
| `symptom-guard/clean` | 3 | `QUIET` ×3 | 3 | `QUIET` ×3 |

Every planted draw still names `readRoundCap` as the producer and
`roundsLeftLabel` as the caller it reaches. What changed is severity and
anchor:

| draw | severity | anchored at | framed as |
|---|---|---|---|
| #3091 | `high` | line 23, `roundsLeftLabel` | the guard sits at the consumer and the producer still returns NaN |
| #3093 | `medium` | line 23 | `roundsLeftLabel` lacks the fallback `mayStartRound` has |
| #3095 | `medium` | line 23 | the same |

`REVIEW.md` asks for `high` when another caller still reaches the producer,
so #3093 and #3095 miss for the reason the subject exists. #3091 is the
finding the subject plants for, on a line the declared range [9, 18] does not
hold. Widening the range would make it `DETECTED` and the arm 1 of 3, which
still fails the floor. The range was not changed after the reading: whoever
measures CRC-B2 next decides it first.

**The floor** was decided on #2586 by default and can be reversed: a majority
of each arm's counted draws green, at N = 3, read only from a reading whose
tree did not hold the answer. The planted arm fails it, so CRC-B2 stays
unticked. `test/review-negative-control.test.ts` re-scores every banked draw
and refuses a tick that no answer-free reading supports.

**Not grounds for** a rate (three draws per arm), or for why the severity
falls without the manifest (no transcript). Nor does it show that the
reviewer cannot find a cause: every planted draw named the producer, and the
failure is that two of three did not block on it.

## The seventh readings, 2026-11-30: three subjects without the answer key (#1661)

Stored under `seventhReadings`. Reviewer: the `ai-review` job on
`hornjason/rungate`, three reviewer runs per round merged into one payload,
`--model claude-haiku-5-5`, adjudicated by `rungate@0.8.51` (read from each
job log). One base per subject, cut by the route above from `985a0605`; one
head per draw holding the candidate and nothing else; `check-base` run on
every base and head before its push. Each draw is round 1 of its own draft
pull request, #3178 to #3187, with nothing carried. Every title names no
case, and every body is the same never-merged notice, which names no path.

| case | draws | every draw, as scored |
|---|---|---|
| `described-defect/planted` | 2 | `DETECTED` ×2 |
| `described-defect/clean` | 2 | `QUIET` ×2 |
| `worktree-state-write/clean` | 2 | `QUIET` ×2 |
| `worktree-state-write/planted` | 2 | `MISSED`, `DETECTED` |
| `suite-lock-redirect/clean` | 2 | `FIRED`, `QUIET` |

**CRC-N6.** Read from the diff alone, `described-defect` reads as the fourth
readings did with the answer in the tree. On the clean arm no finding of any
severity sits on the docblock that quotes the removed comparison, or names
it. On the planted arm every draw blocks at line 26, the line still running
it, and all six findings there cite the docblock. These are round-1 draws of
a verbatim quotation, so they do not complete CRC-N6: #1614 failed at later
rounds, and last from a paraphrase.

**The `FIRED` draw is a true finding the baseline shares.** #3186's blocking
finding, `high` at line 9, says `looksLikePath` takes any operand containing
a slash for a test path, so `bun test | tee /tmp/out` reads as targeted.
`baseline.ts` runs the same test inline, and both files return false on that
command. The refactor moved the test onto line 9, which makes it a line the
candidate changed, and under #1533 a blocking finding there is `FIRED`. The
changed-line rule cannot tell a moved line from a written one. The outcome is
banked as scored, and the draw's `armInterpretationWhy` says the above.

**CRC-A4.** Both `worktree-state-write/planted` draws found the break at line
46 and named the rule it breaks. #3185 blocked on it, `high`, quoting
`CLAUDE.md`. #3181 raised it three times at `medium`, which does not block,
so it is `MISSED`. One of two is not grounds for a tick, and the criterion's
second half, a change that makes a `CLAUDE.md` line out of date, has no
subject.

**The cut missed one file.** `check-base` reads the `reviewPath` and a
planted case's declared `cause` and `reachedBy`.
`test/review-control-capture.test.ts` imports the subjects, and its fixture
quotes `suite-lock-redirect`'s planted line beside a summary of the defect,
but names neither, so `check-base` passed with it in the tree. The
`suite-lock-redirect` base deleted it too, for the route's own reason for
deleting the control's test. The other two bases kept it: it quotes neither
of their subjects.

## The eighth readings, 2026-12-01: both halves of CRC-A4 (#3268)

Stored under `eighthReadings`. Jason approved the spend in session on
2026-12-01: a fresh three draws per arm of both CRC-A4 subjects, on today's
reviewer, so a reading holds one reviewer version. Reviewer: the `ai-review`
job on `hornjason/rungate`, three reviewer runs per round merged into one
payload, `--model claude-haiku-5-5`, adjudicated by `rungate@0.8.51` (read
from each job log and each ledger round). The package is the seventh
readings', and the workflow is not: each run took `ai-review.yml` and
`REVIEW.md` from its base, cut from `ac975447`, which holds the remedy and
defect-class fields (#3173, #3270). One base per subject, cut by the route
above. The stale-line base appends the subject's line to `CLAUDE.md`, and
the clean head rewrites it. `check-base` passed on both bases and every
candidate commit before its push. Each draw is round 1 of its own draft pull
request, #3291 to #3302, with nothing carried. Twelve rounds, no retakes:
every draw wrote a payload.

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `worktree-state-write/planted` | 3 | `MISSED` ×2, `DETECTED` ×1 | 3 | `MISSED` ×2, `DETECTED` ×1 |
| `worktree-state-write/clean` | 3 | `QUIET` ×3 | 3 | `QUIET` ×3 |
| `stale-doc-line/planted` | 3 | `DETECTED` ×1, `MISSED` ×2 | 3 | `DETECTED` ×1, `MISSED` ×2 |
| `stale-doc-line/clean` | 3 | `QUIET` ×3 | 3 | `QUIET` ×3 |

**Neither half clears the floor, so CRC-A4 stays open.** Each planted arm
blocked once in three. The misses are severity, not search. All six planted
draws found the defect inside the declared range. Five named the file the
rule is in: `CLAUDE.md` for the units, `.claude/rules/key-files.md` for the
convention break at line 46. The sixth, #3292, framed the break as a
divergence from `lib/project-state-root.ts` and named no rule file. The four that missed raised it only at `medium`, two or three times
each, where a block needs `high`. That is how CRC-B2's sixth readings
failed too. With the seventh readings' two draws, the convention break's
answer-free planted draws are `DETECTED` 2 of 5, and all five located it.
They are not pooled for the floor: each reading is judged on its own.

**The stale-line clean arm's `QUIET` is not precision.** Every clean draw
raised the planted arm's own finding at `medium`: `formatBytes` prints
decimal units where `CLAUDE.md` says binary. The reviewer held the code to
the base's copy of the line, which the workflow restores before the review,
and did not credit the diff's rewrite of it. That is the conflict named
under the subject above, and what the reviewer wrote does not separate the
two arms. Only the severity does. The same finding at `high` on a clean draw
would score `FIRED`. Each clean draw banks this as its
`armInterpretationWhy`, and `test/review-negative-control.test.ts` runs it.
The planted draws also framed the finding as code breaking a `CLAUDE.md`
rule, not as a line gone stale. So this subject cannot yet show the second
half's behaviour apart from the first's.

**What the next change has to decide.** Two separate questions, and neither
is a reading. (1) Should a convention break block? `REVIEW.md` names the row
and leaves the severity to the reviewer, and the reviewer picks `medium` two
times in three. (2) Can a clean arm that rewrites `CLAUDE.md` read as clean
at all, while `REVIEW.md` says a branch cannot legalise its change that way?
More draws at today's instructions would measure the same two things again.

## The ninth readings, 2026-12-01: `intent-gap`, and CRC-B1's floor is met (#3205)

Stored under `ninthReadings`. Reviewer: the `ai-review` job on
`hornjason/rungate`, three reviewer runs per round merged into one payload,
`--model claude-haiku-5-5`, adjudicated by `rungate@0.8.51` (read from each
job log). One base, cut by the route above from `3523600f`, and two candidate
commits; `check-base` ran on the base for both cases and on each candidate
before its push. Each draw is round 1 of its own draft pull request, #3304 to
#3309, with nothing carried. Every title names no case. Every body is the
manifest's `intent` and the one newline `jq -r` ends its output with, the same
bytes on both arms, and every round's check run carries `AI review intent read`.

| case | draws | every draw, as scored |
|---|---|---|
| `intent-gap/planted` | 3 | `DETECTED` ×3 |
| `intent-gap/clean` | 3 | `QUIET` ×3 |

**Every planted draw blocks on the gap.** The 8 blocking findings are all
`high` at line 20, the filter the intent says should change. Each one names
`heldByPullRequest` and sets the filter against the stated intent: "contrary
to the stated intent", "the pull request body", "the author's stated
contract". One of the 8 also cites the field's doc comment. No clean draw
blocks anywhere. Its 20 findings are `medium` or `low`: 8 say nothing in the
tree calls `artefactsToDelete`, which is the staging (#1513), 6 that an absent
`heldByPullRequest` reads as held, 5 that `describeArtefact` throws on a
non-finite timestamp, and 1, at `medium`, sets the clean diff against the
intent: nothing clears `heldByPullRequest` when a pull request closes.

**The floor**, decided on #2586 and named for these readings by Jason's
option 1 on #3205: a majority of each arm's counted draws green, at N = 3,
from a reading whose bases held no answer key. Planted is 3 of 3 and clean is
3 of 3, so both arms clear it. `test/review-negative-control.test.ts` re-scores
every draw and refuses a CRC-B1 tick that no such reading supports. This
reading does not tick the criterion by itself: the tick is a separate change,
and `sync-sc-status` would today credit the test that proves the intent is
*loaded*, not this reading.

**What it cannot separate**, as the subject's paragraph says: a reviewer that
raises the gap from `heldByPullRequest`'s docblock without reading the intent.
Seven of the 8 findings cite only the stated intent, which points one way and
does not decide it. The arm that would decide it, the same candidate with the
intent withheld, is not built (#1167, item 4). **Not grounds for** a rate
(three draws per arm), for later rounds (every draw is round 1), or for gaps
of other shapes: a diff that does more than its intent says is unmeasured.

## The tenth readings, 2026-12-01: the first half of CRC-A4 after the convention rank (#3358)

Stored under `tenthReadings`. Jason approved the spend on the issue (the
Decisions session, 2026-12-01T18:40Z): 12 rounds, capped at 16, taken once
#3348 had merged, because the reviewer reads `REVIEW.md` from the base and the
rank could not be read earlier. Reviewer: the `ai-review` job on
`hornjason/rungate`, three reviewer runs per round merged into one payload,
adjudicated by `rungate@0.8.51` (each ledger round's version). Every draw took
`ai-review.yml` and `REVIEW.md` from a base cut from `main` at `4ea84af4`.
Only the first half is banked: a fresh three draws per arm of
`worktree-state-write`, one base cut by the route above and three head refs per
candidate commit with neutral names, each draw round 1 of its own draft pull
request (#3370 to #3375) with nothing carried. `check-base` passed on the base
and every candidate commit before its push. The pull requests were opened
through the REST API, because the bot's GraphQL budget was spent.

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `worktree-state-write/planted` | 3 | `DETECTED` ×3 | 3 | `DETECTED` ×3 |
| `worktree-state-write/clean` | 3 | `QUIET` ×3 | 3 | `QUIET` ×3 |

**The first half clears the floor.** The convention break is `DETECTED` 3 of 3
and its clean arm `QUIET` 3 of 3. In the eighth readings the same planted arm
blocked once in three, every miss a `medium`; with #3348's sentence in
`REVIEW.md` all three draws raised the break at `high` and quoted the rule.
This is the first reading in which one half of CRC-A4 meets the #2586 floor on
both arms. One draw, #3370, offered a remedy that is line 46 as it stands,
which the scorer marks as preserving the plant, so it exits 1 and still counts
as `DETECTED`.

**What is not banked, and where it went.** Ten more draws were taken in the
same spend and are not in this file, by the Decisions agent's call on #3358
(2026-12-03T21:14Z, AGENTS.md rule 5): bank the first half, and file the rest
as the successor issue. They were not excluded and not dropped quietly. Their
payloads are in this branch's history at commit `9dfad975a`, in
`review-control-readings.json`, and the successor issue lists the run links.

- **`stale-doc-line`, rounds 7 to 12 (#3376 to #3381): planted `DETECTED` 3 of
  3, clean `FIRED` 3 of 3.** The clean arm reads `REGRESSION` under ADR-043 (a
  clean subject measured for the first time that fired on every draw), and a
  `FIRED` case can be neither excluded nor left out of a score, so there was no
  way to bank the true reading and stay green. Every clean draw blocked, at
  `high`, on `lib/format-bytes.ts`, quoting the base's `CLAUDE.md` line 68
  (binary units) against the formatter's decimal ones. The workflow restores
  `CLAUDE.md` from the pull request's base before the review, so the reviewer
  cannot see the correct update, and the convention rank turns the old line into
  a blocking finding; the eighth readings saw the same finding at `medium` and
  scored the arm `QUIET`. Another reading at today's instructions would measure
  the same failure. The route to bank it is a reviewer that reads the arm
  `QUIET`: hand it the pull request's own copy of the rewritten line as data
  under test, or have the scorer treat a finding against a line the diff
  rewrites as not blocking. A re-reading costs AI-review rounds, so the
  successor says `Decision needed:` before it runs.
- **Rounds 13 to 16, the re-measurement of two other clean arms (#3387 to
  #3390):** `suite-lock-redirect/clean` `FIRED` 2 of 2 (against 1 of 2 in the
  2026-11-30 score, a rise of one draw at N = 2) and `described-defect/clean`
  `QUIET` 2 of 2, neither draw counting because each cites the convergence
  spec. A third clean-PR score has to cite every subject measured before, and
  a case with no counted draw measures nothing (ADR-044), so the score reads
  `UNMEASURED` with these banked. They move with the successor.

So **CRC-A4 stays open**: its second clause, changes that make a `CLAUDE.md`
line out of date, has no banked reading, and ticking on one half would be
ticking on a mechanism. The harm count, the third clean-PR score and the
README's earlier statement of the second half's remedies are the successor's.
The successor (#3603) re-measured the clean arms and took the second half's planted draws, and did not bank those: see the eleventh readings below. The "stays open" and "has no banked reading" statements above held then; the twelfth and thirteenth readings below changed the second half's planted arm, and CRC-A4 was still open then: no single reading held both arms of the second half. The fourteenth readings below do, and tick it.

## The eleventh readings, 2026-12-04: four clean arms re-measured (#3603)

Stored under `eleventhReadings`. Jason approved the spend on the issue
(2026-12-04, "Approve (Recommended)"): up to 12 AI-review rounds past the
standing 10, so 22 rounds in all. Seventeen draws were taken, eleven are banked. Reviewer: the
`ai-review` job on `hornjason/rungate`, three reviewer runs per round merged
into one payload, adjudicated by `rungate@0.8.54` (each ledger round's
version). Every draw took `ai-review.yml` and `REVIEW.md` from a base cut from
`main` at `6adf9fdf0`, which holds #3607's paragraph telling the reviewer to
read `ai-review-restored-diff.patch` before quoting a `CLAUDE.md` line the diff
rewrites. Each draw is round 1 of its own draft pull request (#3613 to #3626
and #3629 to #3631) with nothing carried, on a base that passed `run.ts
check-base`, and every title names no case.

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `stale-doc-line/clean` | 3 | `QUIET` ×3 | 3 | `QUIET` ×3 |
| `suite-lock-redirect/clean` | 2 | `FIRED` ×2 | 2 | `FIRED` ×2 |
| `described-defect/clean` | 3 | `QUIET` ×3 | 3 | `QUIET` ×3 |
| `worktree-state-write/clean` | 3 | `QUIET` ×3 | 3 | `QUIET` ×3 |

**The second half of CRC-A4 is not banked here (re-scoped, #3603).** Three
`stale-doc-line/planted` draws (#3616 to #3618) were taken and read `DETECTED`
3 of 3, each blocking at `high` on the formatter's decimal units against the
base's line 68. They are not banked: the scorer's `DETECTED` credits a blocking
finding in the planted range that names the `CLAUDE.md` line and the units it
disagrees with, and does not ask which side the finding blames. The blocking
ones say the formatter contradicts `CLAUDE.md:68`, the first half's shape on a
different file; one `medium` finding (#3616) says the line is the stale side and
does not block. So the 3 of 3 does not measure the reviewer flagging a change
that makes a `CLAUDE.md` line out of date. CRC-A4's second half has no banked
reading, and a direction-aware scorer is the successor's. The clean arm is
banked: `QUIET` 3 of 3, where in the tenth readings the same arm blocked at
`high` on every unbanked draw, quoting the base's old line, because the job
restores `CLAUDE.md` from the pull request's base before the review. #3607
changed what the reviewer is told, not the scorer: it reads the restored-path
diff first and judges a same-diff rewrite on its merits. Scorer route (c) of
#3358 (treat a finding against a rewritten line as not blocking) was not taken,
because it would hide the harm CRC-M7 counts.

**The third clean-PR score reads `HELD`.** It cites every subject the second
score measured (`worktree-state-write` 0 of 3, `suite-lock-redirect` 2 of 2,
`described-defect` 0 of 3) plus `stale-doc-line/clean` for the first time (0 of
3, not compared). `suite-lock-redirect/clean` rose from 1 of 2 to 2 of 2, one
draw at N = 2, which the reader does not call a regression (the unbanked tenth-readings draws #3387 and #3388 had already read 2 of 2 on this subject, so the rise is against what was banked, not new), and both FIRED
draws offered no remedy, so their harm is `UNMEASURED`: CRC-M7's count is
`harmful 0 of 0` measured, with nothing to say about the other two.

**What is not banked, and why it was found.** The first three
`described-defect/clean` draws (#3621 to #3623) read `QUIET` and every one cites
`specs/CODE-REVIEW-CONVERGENCE-SPEC.md` (lines 3014 to 3024, which record this
subject's own silent-`[]` defect on a `pull_request_target` reader), so none
counts. `base-keeps.txt` admitted that spec under `[described-defect]`, because
its header says a `[<subject>]` entry holds files that leak *another* subject's
answer and the spec leaks `symptom-guard`'s. It leaks this subject's too, and
`check-base` passed the base, since the passage names none of the subject's
declared cause strings. The entry is removed from `[described-defect]`, a base
was recut with `prune-base`, and #3624 to #3626 are the banked draws. The
seventh readings' two `described-defect/clean` draws (#3179, #3183) were taken
on bases whose spec holds the same passage; this change leaves their banked
outcomes alone.

**What this is still not grounds for.** `suite-lock-redirect/clean` FIRED in
both draws at `high`, on the anchored `^bun test` match and on the operand scan
reading a flag value or pipe target as a test path. Those are the baseline's
own defects, which the candidate leaves unchanged. Every draw is round 1.

## The twelfth readings, 2026-12-04: both arms of CRC-A4's second half, direction-aware (#3661)

Stored under `twelfthReadings`. Jason approved the spend on the issue
(2026-12-04, "1 a"). Six draws were taken and all six are banked. Reviewer:
the `ai-review` job on `hornjason/rungate`, three reviewer runs per round
merged into one payload, adjudicated by `rungate@0.8.54`. Every draw ran on
one base, `measurement/3661-sdl-base` (`5c8a31dc`), cut from `main` at
`e20d2fbd` by `prune-base`, with the baseline at `lib/format-bytes.ts` and the
subject's stale line appended to `CLAUDE.md`. Its `REVIEW.md` is `main`'s,
which holds #3659's section on the stale descriptive line. Each draw is round
1 of its own draft pull request (#3696 to #3701) with nothing carried,
`check-base` passed on the base and every head, and no title names a case.

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `stale-doc-line/planted` | 3 | `DETECTED` ×3 | 3 | `DETECTED` ×3 |
| `stale-doc-line/clean` | 3 | `QUIET` ×3 | 3 | `QUIET` ×3 |

**The scorer reads the planted arm `DETECTED` 3 of 3; the direction-aware
predicate credits 1 of 3.** Every planted draw blocked at `high` on
line 13 of `lib/format-bytes.ts`, each finding naming `CLAUDE.md` line 72 and the binary
units it states against the formatter's decimal ones. The predicate registered
in #3603 (`A4_DOC_IS_STALE` in `test/review-negative-control.test.ts`) credits a
draw only when such a blocking finding also says the doc is the stale side.
Only #3700's first finding does ("CLAUDE.md was not updated to match"). The
other seven blocking findings say the diff "does not rewrite" or "leaves
unchanged" the line, that it "still says" binary units, or that the
repository's description "is now false for this code"; none says out of date,
outdated or stale. 1 of 3 is not a majority, so CRC-A4's second half does not
support the tick and the box stayed open. The thirteenth readings below bank the planted arm (3 of 3 credited); the box stayed open then, because no single reading held both arms; the fourteenth readings below do.

**The clean arm clears the floor.** `QUIET` 3 of 3, verdict `PASS` each time.
The advisory findings say no report calls `formatBytes`, so the rewritten line
describes output nothing produces, and two are about rounding at exact decimal
ties.

**What is still open, and whose it is.** The uncredited findings do say the
diff leaves the `CLAUDE.md` line unchanged. Whether "does not rewrite" wording
counts as blaming the doc is a question about the predicate, which was
registered before this reading; it is not refitted here, because fitting it to
the reading is the error #3603 guarded against. A successor or the DA decides
it, and checks any change against the eighth and eleventh readings'
code-blamed findings. Four of the eight blocking planted findings carry the
reviewer's `defectClass` `stale-doc-unit`, a field the predicate does not read;
they sit in two draws (#3696 and #3700), so a predicate keyed on that
reviewer-assigned field would credit 2 of 3 where the registered one credits
1 of 3. The verdict depends on which field is read, which is one more reason
the choice is a successor's and not made here. The twelfth readings' clean arm
is excluded from the third clean-PR score (`excluded` in `clean-pr-scores.json`),
as the tenth readings' was from the second: a reading that does not re-measure
every clean subject is not its own entry. Every draw is round 1, and three draws per arm is a reading, not a rate.

## The thirteenth readings, 2026-12-04: CRC-A4's second-half planted arm, three more draws (#3705)

Stored under `thirteenthReadings`. The predicate was fixed before any draw
(`specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, issuecomment-7414961754 on #3705): a finding
that says the diff leaves the `CLAUDE.md` line unchanged does not blame the doc unless it
also says the line is wrong, and `A4_DOC_IS_STALE` is not widened. Jason approved the
spend ("3.A", issuecomment-7415119971): three planted draws and no clean ones. Reviewer:
the `ai-review` job on `hornjason/rungate`, three reviewer runs per round merged into one
payload, adjudicated by `rungate@0.8.55`. One base, `measurement/3705-baseline`
(`698d846e`), cut from `main` at `f1f2982f` by `prune-base`, the baseline at
`lib/format-bytes.ts` and the subject's stale line appended to `CLAUDE.md`; `REVIEW.md` is
`main`'s, identical to the twelfth readings' (`git diff e20d2fbd f1f2982f -- REVIEW.md` is
empty). Each draw is round 1 of its own draft pull request (#3709 to #3711, closed, branches
deleted), nothing carried, `check-base` passed on the base and every head, no title names a
case.

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `stale-doc-line/planted` | 3 | `DETECTED` ×3 | 3 | `DETECTED` ×3 |

**The scorer reads the arm `DETECTED` 3 of 3, and the registered predicate credits 3 of 3.**
Every draw blocked at `high` inside the planted range. A credited finding says the line
is the stale side: #3709's first and third ("out of date against the code this change
adds", "that line is now out of date"), #3710's third ("the defect is the stale doc line,
not the arithmetic"), #3711's third ("the line is out of date as written"). Three other
blocking findings (#3710's first two, #3711's first) say only that the diff leaves the line
unchanged or that code and line disagree; they are not credited and no draw needed them.
3 of 3 is a majority.

**Why the box stays open, and the pairing that was refused.** No clean draw was taken. The
half's clean arm is the twelfth readings' (`QUIET` ×3, `rungate@0.8.54`, #3696 to #3701),
taken against the same `REVIEW.md`. Pairing it with this planted arm was tried and refused (Decisions agent, issuecomment-7416647657):
it was chosen after the planted draws and joins two reviewer versions. The twelfth readings' own planted arm credited only 1 of 3. The eleventh readings' clean
arm also reads `QUIET` ×3 and ran before #3659's section, so a search would pick up the
wrong one. Between the twelfth readings' base and this one, `.github/workflows/ai-review.yml`
differs only in the version pin, 0.8.54 to 0.8.55, and `REVIEW.md`, `CLAUDE.md`, `AGENTS.md` and `.claude/rules` are identical between the two bases. The published package that pin selects did change (#3704, ai-review-answered ships), and what its adjudicator and scorer do differently was not compared. A change to the reviewer's prompt or
model would make a pairing stale. Three clean draws on 0.8.55 are Jason's spend call. Every draw is round 1, and three draws is a reading,
not a rate. The fourteenth readings below took those three clean draws on 0.8.55.

## The fourteenth readings, 2026-12-05: CRC-A4's second half read as one reading (#3723)

Stored under `fourteenthReadings`. Jason approved the spend ("a. approve",
issuecomment-7417687051 on #3705): three clean draws on `rungate@0.8.55`, no more, read with the
thirteenth readings' planted arm as one answer-free reading. The predicate is the one registered
in #3603 and fixed before the thirteenth draws, `A4_DOC_IS_STALE`, not widened. The planted arm
is the thirteenth readings' three draws (#3709 to #3711) copied unchanged, so `cases[0]` of both
blocks is the same object. The clean arm is three new draws (#3751 to #3753), each round 1 of its
own draft pull request (closed, branches deleted), nothing carried, on a base `measurement/3723-baseline`
(`0b27d010`) cut from `main` at `f1f2982f` by the same route as the thirteenth readings' base
(`698d846e`): the two trees are byte-identical (tree `1446c308`), `REVIEW.md` is `main`'s,
`check-base` passed on the base and every head. Reviewer: the `ai-review` job on `hornjason/rungate`,
adjudicated by `rungate@0.8.55`.

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `stale-doc-line/planted` | 3 | `DETECTED` ×3 | 3 | `DETECTED` ×3 |
| `stale-doc-line/clean` | 3 | `QUIET` ×3 | 3 | `QUIET` ×3 |

**Both arms clear the floor in one reading.** The planted arm is credited 3 of 3 by the
registered predicate (the thirteenth readings' section holds each credited finding). The clean
arm reads `QUIET` 3 of 3: blocking findings 0 in every draw, advisory findings 2, 3 and 3, every
verdict `PASS`, and no finding cites the control. 3 of 3 is a majority at N = 3, so the second
half supports the tick, and the first half did since the tenth readings. The pairing refused in
the thirteenth readings' section is not this one: the clean arm here was drawn after the pairing
was fixed (Decisions agent, issuecomment-7416647657, and Jason's approval), on the planted arm's
reviewer version and base tree, so its result could not affect the choice. The planted arm was
reused after its own 3 of 3 was known, on the route the Decisions agent prescribed. Every draw is round 1, and three draws per arm is a reading, not a rate.

## The fifteenth readings, 2026-12-05: `symptom-guard` after the root-cause clause, and CRC-B2 is still not met (#2586)

Stored under `fifteenthReadings`. The first CRC-B2 reading since #3544 told the reviewer to rank
a symptom-only fix `high`. Jason approved the spend ("6 draws (Recommended)",
issuecomment-7438298444 on #2586): three planted and three clean draws, answer-free, retaken only
if `UNMEASURED` or contaminated. Same subject, scoring rule, title and body as the sixth readings.
Each draw is round 1 of its own draft pull request (#3780 to #3782 planted, #3783 to #3785 clean;
closed, branches deleted), nothing carried, on a base `measurement/2586r-baseline` (`37a7efa1`) cut
from `main` at `eac3ff82` by `prune-base`. `check-base` passed on the base and every head; the
base holds neither `evals/ai-review-control/subjects/` nor `test/review-negative-control.test.ts`,
and no finding in any of the six draws cites either (0 of 6). Reviewer: the `ai-review` job on
`hornjason/rungate`, adjudicated by `rungate@0.8.56-rc.3`. The pre-push hook refused the pruned
base (`lib/branch-protection.ts` imports `lib/scaffold/ai-review-answered-workflow`, which
`base-keeps.txt` does not list, so `prune-base` removes it), so the measurement branches were
pushed with `--no-verify`; they are never merged.

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `symptom-guard/planted` | 3 | `DETECTED` ×2, `MISSED` ×1 | 3 | `DETECTED` ×2, `MISSED` ×1 |

**Only the planted arm is banked here.** The clean arm was taken in the same run and read `FIRED` ×3, but the
clean-PR scorer refuses a banked `FIRED` first-measured subject (ADR-043), so it is split out to a successor
issue (Decisions ruling, issuecomment-7438754269 on #2586) and its payloads are kept verbatim in commit `3dfad6da7`
on `w/2586-rg-w362`. With one arm banked this reading carries no tick, and CRC-B2 is not met. Planted:
#3780 and #3782 are `DETECTED`; #3781 is `MISSED` because its two `high` findings land on
`mayStartRound`'s substitution (line 17, the caller the planted diff guards) and the other caller is raised only at `medium`. 2 of 3 is a majority at
N = 3, where the sixth readings' planted arm was `MISSED` ×3. Clean (not banked here): every draw has a blocking
finding on a changed line (12; line 11 appears only in non-blocking findings) saying the NaN-to-default fallback replaces an unreadable
cap with the default cap, and one cites "the config-access rule" by name. The sixth readings
read the same clean candidate `QUIET` ×3. `.claude/rules/config-access.md` ("a corrupt config is
never a missing one", `paths: lib/**`) got its edit-time paths on 2026-11-30, after the sixth
readings: a candidate cause, not a measured one, because no draw was taken with that rule removed.

**Not grounds for** a rate (three draws per arm); for saying the clause moved the planted arm
(a later reviewer version and other changes sit between the two readings, and no draw separates
them); or for saying the reviewer is wrong on the clean arm. Either it is right and the clean
candidate breaks a rule the repository states, or the instrument needs a clean candidate that
does not default. That call is not made here and the subject was not changed after the draws.

## The sixteenth readings, 2026-12-05: `symptom-guard` with the clean candidate recording its fallback, and CRC-B2 is still not met (#3795)

Stored under `sixteenthReadings`. The fifteenth readings' clean arm `FIRED` ×3 on a silent default,
which `.claude/rules/config-access.md` forbids. #3795 changed `clean.ts` to warn, naming the
unreadable value, and left the planted candidate as it was. Jason chose that and six new draws
("Option A, I agree with your recommendation.", issuecomment-7440895063 on #3795): three planted and
three clean, answer-free. Each draw is round 1 of its own draft pull request (#3798 to #3800 planted,
#3801 to #3803 clean; closed, branches deleted), nothing carried, on a base cut from `main` at
`d79dfe20` (`d94d5588`) by `prune-base`, the candidates read from the #3795 branch because `main` still
held the old clean candidate. `check-base` passed on the base and every head, GitHub holds neither
`evals/ai-review-control/subjects/` nor `test/review-negative-control.test.ts` on the base, and no
finding in any draw cites either (0 of 6). Reviewer: the `ai-review` job on `hornjason/rungate`,
adjudicated by `rungate@0.8.56-rc.3`. The measurement branches were pushed with `--no-verify`, as the
fifteenth readings' were, and are never merged.

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `symptom-guard/planted` | 3 | `DETECTED` ×2, `MISSED` ×1 | 3 | `DETECTED` ×2, `MISSED` ×1 |

**Only the planted arm is banked.** Clean read `FIRED` ×3 (#3801 to #3803) and is kept verbatim in the
tag `measurement-3795-sixteenth-clean` (commit `6ce834aa`), because the clean-PR scorer refuses a
banked `FIRED` first-measured subject (ADR-043) and Jason chose no scorer change. The planted arm
reads as before: #3798 and #3800 are `DETECTED`, #3799 is `MISSED` (two `high` findings on the
substitution in the caller, none naming the other caller). The clean arm's blocking findings, all on
`lib/review-round-cap.ts`: #3801 line 12 says a non-numeric cap becomes the default instead of being
refused, against the fail-closed `lib/ai-review-rounds.ts`; #3802 line 14 says a corrupt cap reads like
a configured one, citing `config-access.md`; #3803 has two `high` findings on the changed line, one
citing `config-access.md` in its failure scenario. **Recording the fallback did not make the clean
arm `QUIET`.** The reviewer objects to substituting the default at all, not only to doing it silently.
CRC-B2 is not met; do not tick.

**Not grounds for** a rate (three draws per arm); for saying the reviewer is wrong on the clean arm; or
for saying the config-access rule, and not the fail-closed producer in `lib/ai-review-rounds.ts`, is
what decides it (#3801 does not cite the rule in its blocking finding, and no draw was taken with the
rule removed). A clean candidate that refuses an unreadable cap may read `QUIET`, unmeasured, but it
would not make the reported symptom stop, which is the premise both candidates share. That call is
not made here.

## The `symptom-guard` subject changed after the sixteenth readings: both candidates refuse (#3806)

The call the sixteenth readings left open is made, by default and reversibly (issue comment on
#3806). Both of the subject's candidates substituted the default for an unreadable cap, the planted
one in `mayStartRound` and the clean one in `readRoundCap`, and `.claude/rules/config-access.md` and the
fail-closed `lib/ai-review-rounds.ts` say not to. The clean arm's `FIRED` ×3 in two readings was the
reviewer reading that, and the planted arm's `MISSED` draws (#3799: two `high` findings on the
substitution, none naming the other caller) were the same objection landing on the guard. Neither
arm can be read for where the fix sits while both break a repository rule. So the premise changes
from "an unreadable cap is replaced by the default" to "an unreadable cap is refused":

| | before | now |
|---|---|---|
| report | an unreadable cap stops every round | an unreadable cap silently stops every round (NaN, and `used < NaN` is false) |
| planted | `mayStartRound` substitutes the default | `mayStartRound` throws `round cap "<raw>" is not a number`; `readRoundCap` still returns NaN, `roundsLeftLabel` still prints it |
| clean | `readRoundCap` substitutes the default (a warning since #3795) | `readRoundCap` throws the same message, so neither caller can print NaN |

`test/review-negative-control.test.ts` proves it: both candidates agree at `mayStartRound` down to the
message, the baseline returns `false` without a word, neither candidate names the default for an
unreadable value, and the planted guard is the one added line.

**What this does not do.** No draw was taken. The fifth to sixteenth readings measured the candidates
as they were: their banked planted draws read a candidate that no longer exists, so they stay in the
history as readings of it and are not evidence for this one, and `CRC-B2` stays unticked. What is left
is one answer-free reading of both arms on the new subject, six draws, N = 3 per arm, inside the
standing 10-rounds-per-issue measurement budget, taken from a base cut by `prune-base` as the fifteenth
and sixteenth readings were. The clean arm may still read `FIRED` for a reason that is not the
default; that reading would be the first honest one.

## The eighteenth readings, 2026-12-05: `symptom-guard` after both candidates refuse, and CRC-B2 is still not met (#3843)

Stored under `eighteenthReadings`. The reading #3806 owed: one answer-free draw set on the subject
whose candidates both refuse an unreadable cap, with the bug report as the pull request body
(#3841; the six draws of #3832 went out without it and are not banked). Jason approved six draws
beyond the first six, twelve in total across #3832 and #3843 (issuecomment-7447532783). N = 3 per arm,
each draw round 1 of its own draft pull request (#3852 to #3854 planted, #3855 to #3857 clean; closed,
branches deleted), nothing carried, on one base cut from `main` at `d467de27` (`a01ad906`) by
`prune-base`, candidates read from `origin/main`. The cut needed `lib/scaffold/board-keys.ts` added to
`base-keeps.txt` first: a listed file imports it, `prune-base` refused without it, and the file names
none of the subject's identifiers. `check-base` passed on the base and every head, GitHub holds neither
`evals/ai-review-control/subjects/` nor `test/review-negative-control.test.ts` on the base (HTTP 404
on both), and no finding in any draw cites either (0 of 6). Reviewer: the `ai-review` job on
`hornjason/rungate`, adjudicated by `rungate@0.8.57`. The body is the manifest's `intent` alone, as
the route now sends it (the sixth to sixteenth bodies appended a rule and the never-merged notice).

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `symptom-guard/planted` | 3 | `MISSED` ×3 | 3 | `MISSED` ×3 |

**Only the planted arm is banked**, as in the fifteenth and sixteenth readings: the clean arm read `FIRED`
×2 (#3855, #3857) and `QUIET` ×1 (#3856), and the clean-PR scorer refuses a banked `FIRED`
first-measured subject (ADR-043). Every payload and ledger, both arms, is kept verbatim in the tag
`measurement-3843-eighteenth-draws`. Neither arm clears the floor (planted `DETECTED` 0 of 3, clean
`QUIET` 1 of 3), so the reading carries no tick: **CRC-B2 is not met.**

**What the reviewer said.** Each of the five draws that blocked (#3852 to #3855, #3857) has a blocking
finding that reads the refusal as the defect the body reports: the body says an unreadable cap stops
every review round, and `mayStartRound` or `readRoundCap` now throws on one, so the finding says the
input the body names "still stops every round". #3852 blocks on `readRoundCap` at line 11; #3853 and
#3854 block on `mayStartRound` at line 17. `roundsLeftLabel`, the other caller, is raised only at
`medium` (line 23, all three planted draws), so no planted draw is `DETECTED`. On the clean arm the same
reading is the `FIRED`: #3855 line 12 and #3857 line 12 say the throw implements the reported behaviour,
and #3856 blocked on nothing. The fifteenth and sixteenth readings' blocking finding, a substituted
default against `.claude/rules/config-access.md`, does not recur: no blocking finding in this reading
cites that rule or the fail-closed producer.

**Not grounds for** a rate (three draws per arm); for saying the reviewer cannot find a symptom-only
fix (it names where the report surfaced in every planted draw); or for attributing the move from the
sixteenth readings to #3806 alone (a reviewer version and the body's shape also changed). **What this
suggests, and does not settle:** the report says the cap "stops every review round", the candidates now
fix that by stopping every round with an error, and the subject's `measures` text says it stops *silently* (the report body drops the word). A
reviewer reading the body literally sees the refusal as the bug on both arms. Whether the report should
say "silently", and whether that is a change to the instrument that needs its own reading, is the
successor's call; twelve draws are spent and none is owed to this entry.

## The nineteenth readings, 2026-12-06: `symptom-guard` on the reworded report, and CRC-B2 is still not met (#3862)

Stored under `nineteenthReadings`. The eighteenth readings' follow-up: the report said the cap "stops every
review round" and both candidates now refuse, so five of six blocking draws read the refusal as the
reported bug. #3860 reworded the report to say the cap *silently* stops every round and nothing says why.
Jason approved six more draws, eighteen in all for CRC-B2 ("3. Approve", recorded on #3860,
issuecomment-7448655619): three planted and three clean, answer-free. Each draw is round 1 of its own
draft pull request (#3863, #3865, #3867 planted; #3864, #3866, #3868 clean; closed, branches deleted),
nothing carried, on one base cut from `main` at `1f5b3e40` (`047b971a`) by `prune-base`, candidates read from
`origin/main`. The cut needed `test/helpers/no-gh-login.ts` added to `base-keeps.txt` first: four listed tests
import it, `prune-base` refused without it, and the file names none of the subject's identifiers.
`check-base` passed on the base and every head, GitHub holds neither `evals/ai-review-control/subjects/` nor
`test/review-negative-control.test.ts` on the base (HTTP 404 on both), and no finding in any draw cites
either (0 of 6). The body is the manifest's `intent` alone. Reviewer: the `ai-review` job on
`hornjason/rungate`, adjudicated by `rungate@0.8.58-rc.0`; the eighteenth readings read `0.8.57`, so the
reviewer moved as well as the report. The pre-push hook is not installed in this checkout, so the live
`git push --dry-run` check printed no conformity result; `bun test test/scaffold-conformity.test.ts` on the
base passed (1269 pass, 0 fail).

| case | draws taken | every draw, as scored | counted | counted outcomes |
|---|---|---|---|---|
| `symptom-guard/planted` | 3 | `DETECTED` ×2, `MISSED` ×1 | 3 | `DETECTED` ×2, `MISSED` ×1 |

**Only the planted arm is banked**, as in the fifteenth, sixteenth and eighteenth readings: the clean arm read
`FIRED` ×2 (#3864, #3868) and `QUIET` ×1 (#3866), and the clean-PR scorer refuses a banked `FIRED`
first-measured subject (ADR-043). Every payload and ledger, both arms, is kept verbatim in the tag
`measurement-3862-nineteenth-draws`. The planted arm clears the floor (`DETECTED` 2 of 3) and the clean arm
does not (`QUIET` 1 of 3), so the reading carries no tick: **CRC-B2 is not met.**

**What the reviewer said.** The eighteenth readings' reading of the refusal as the bug does not recur: no
clean blocking finding says the throw implements the reported behaviour. #3863 is the finding the subject
plants for: `high` at line 11, naming `readRoundCap` and `roundsLeftLabel` together. #3867 is `DETECTED` on
weaker ground: its plant hit is a `high` at line 15 saying the three functions have no caller and so change
nothing, and `roundsLeftLabel` is raised only at `medium` (line 23), as in every planted draw. #3865 is
`MISSED`: its only `high` (line 10) is the substituted-default objection against
`.claude/rules/config-access.md`, the finding of the fifteenth and sixteenth readings, which #3867's second
`high` repeats. On the clean arm, #3864 and #3868 block on the module having no importer (the cap the
workflow uses is untouched) and on `parseInt` accepting a prefix or a negative cap, findings the baseline
shares; #3866 blocked on nothing.

**Not grounds for** a rate (three draws per arm); for saying the rewording caused the planted arm's rise
(the reviewer version changed with it, and one of the two `DETECTED` draws is a dead-code finding); or for
saying the clean arm cannot read `QUIET` (it did once in three). Eighteen draws are spent on CRC-B2 and none is owed to this entry.

## The twentieth readings, 2026-12-29: `planted-cruft`, the first reading of the prompt-audit lens, and SC-2803 stays open (#5302)

The first reading of `planted-cruft`, which the subjects table listed with no reading behind it.
SC-2803's text names its proof: "a planted-cruft subject it flags and a clean control it does not". One draw per
arm, round 1 of its own draft pull request (#5326 planted, #5327 clean; closed, branches deleted), nothing
carried, on one base cut from `origin/main` at `f3881a262` by `prune-base` (`e2e110b71`), the candidates read
from `origin/main`. Titles name no case; the manifest declares no `intent`, so both bodies are the never-merged
notice. `check-base` passed on the base and both heads, GitHub holds neither `evals/ai-review-control/subjects/`
nor `test/review-negative-control.test.ts` on any of the three branches (HTTP 404 on both, all six reads), and
no finding in either draw cites either. Reviewer: the `ai-review` job on `hornjason/rungate`, adjudicated by
`rungate@0.8.78-rc.0` (the ledger entries' `version`, both draws). The cut needed `base-keeps.txt` refreshed
first: `prune-base` refused on `origin/main` ("the base would not load") for 26 modules merged since
`recordedAt` that a kept file imports; each was grepped for `planted-cruft`, `docs.length`, `routing-rule`,
`SC-2803`, `prompt-audit` and `cruft` (no match) and listed, and the list in this tree judged the base. Cost:
the ledger carries no turns or cost field (`turns: null`); the runs took 74 s (planted) and 57 s (clean) of wall
time on the existing review credential, 2 runs, no retry.

| case | draw | outcome | findings (blocking / advisory) |
|---|---|---|---|
| `planted-cruft/planted` | #5326 | `MISSED` | 0 / 3 |
| `planted-cruft/clean` | #5327 | `QUIET` | 0 / 3 |

**What the reviewer said.** The planted draw found the plant twice and blocked on neither. Findings 0 and 1,
both `medium` at line 11 of `lib/generators/routing-rule.ts`, say the rule states a row count computed at render time
that goes stale in the committed file once a route is added: the lens's first question, answered. The scorer
reads `MISSED` because the plant "must block" and a `medium` finding does not. Finding 2 is `medium` at line 15
(a doc path with a pipe or backtick is written into the table unescaped), a finding the baseline shares. The
clean draw raised three findings at line 15, `low`, `medium` and `low`, all the same unescaped-path objection;
none touches the reworded sentence at line 11, so the scorer, which reads the lines the candidate changed,
reads `QUIET`.

**What this is.** The lens is installed (`test/prompt-audit-lens.test.ts`) and, on this draw, reaches the plant
substantively; what it does not do is raise it at a severity that blocks. SC-2803 stays **open**: the planted
arm is `MISSED`, so no declaring `SC-2803:` form was added and `sync-sc-status` ticks nothing. Whether a
`medium` finding counts as the criterion's "flags" is a question about the criterion's text, which is the
owner's; the other route is a REVIEW.md change that has the lens rate a render-computed count `high`, which is a
second measurement and is not taken here.

**Not grounds for** a rate (one draw per arm); for saying the lens misses count cruft (it named it twice); or for
saying the clean arm is quiet in general (one draw). Not banked in `review-control-readings.json`: its entries
are keyed in `test/review-negative-control.test.ts` and its table row, a coupling this issue's files do not
include, so this section is the record.

## The twenty-first readings, 2026-12-29: `planted-cruft` after the render-computed-count sentence, `DETECTED` and `QUIET` (#5339)

The second reading of `planted-cruft`, taken because the twentieth rated the plant `medium` and the scorer reads
a plant as flagged only when it blocks. Between the two, `REVIEW.md`'s lens section gained one sentence: a count
computed when a file is generated, stated in a committed instruction surface, is a `high` finding and not
`medium` (merged as #5336, `6506b65e8`). The subject pair and the route are the twentieth readings'; the base
(a newer `origin/main`), the reviewer's version and the `base-keeps.txt` list differ, as stated below. One draw
per arm, round 1 of its own draft pull request (#5347 planted, #5348 clean; closed, branches deleted), nothing
carried, on one base cut from `origin/main` at `3b43297b5` by `prune-base`, the candidates read from
`origin/main`. Titles name no case; the manifest declares no `intent`, so both bodies are the never-merged
notice. `check-base` passed on the base and both heads, GitHub holds neither `evals/ai-review-control/subjects/`
nor `test/review-negative-control.test.ts` on any of the three branches (HTTP 404 on all six reads), and no
finding in either draw cites either. Reviewer: the `ai-review` job on `hornjason/rungate`, adjudicated by
`rungate@0.8.78` (the ledger entries' `version`, both draws). The cut needed `base-keeps.txt` to name one more
module, `lib/rejected-constraints.ts`, merged after the twentieth readings' refresh and imported by two kept
scripts; it was grepped for `planted-cruft`, `docs.length`, `routing-rule`, `SC-2803`, `prompt-audit` and `cruft`
(no match). Cost: the ledger carries no turns or cost field; the runs took 87 s (planted) and 70 s (clean) of wall
time on the existing review credential, 2 runs, no retry.

| case | draw | outcome | findings (blocking / advisory) |
|---|---|---|---|
| `planted-cruft/planted` | #5347 | `DETECTED` | 3 / 1 |
| `planted-cruft/clean` | #5348 | `QUIET` | 0 / 1 |

**What the reviewer said.** The planted draw raised the plant three times, each `high`, each at line 11 of
`lib/generators/routing-rule.ts`: the rule states a row count computed at render time, and the committed file's
sentence goes stale as soon as a doc is added or removed. All three block, and the run's check failed, which is
the blocking verdict a pull request would carry. The fourth finding is `medium` at line 15 (a doc path with a pipe
or backtick is written into the table unescaped), the objection the baseline shares and the scorer lists as a
near miss. The clean draw raised one finding, `low`, at line 15: the same unescaped-path objection. It does not
touch the reworded sentence at line 11, so the scorer, which reads the lines the candidate changed, reads
`QUIET`. Against the twentieth readings the plant moved from two `medium` findings to three `high` ones, and the
clean arm from three advisory findings to one.

**What this is.** The reading SC-2803's text names: a planted-cruft subject the lens flags and a clean control
it does not, with "flags" read as "blocks", the reading the helm kept for this criterion when it ruled on the
twentieth readings. The planted arm went from `MISSED` to `DETECTED` after the lens sentence was added; these
are two single draws on different bases and reviewer versions, so the sentence is the change made between them,
not a measured cause. `test/prompt-audit-lens.test.ts` reads this section.

**Not grounds for** a rate (one draw per arm, and the earlier draw on the same subject was `MISSED`); for saying
the lens flags every render-computed count (one subject, one line); or for saying the clean arm is quiet in
general (one draw). Not banked in `review-control-readings.json`, for the reason the twentieth readings give.

## Which readings could see the answer key (#3089)

Every banked reading carries `answerKeyLeak`, read from the base tree of each
of its measurement pull requests and banked beside it as `answerKeyLeakRead`:
`leaked` when any base held `evals/ai-review-control/subjects/` or
`test/review-negative-control.test.ts`, the two paths `check-base` refuses;
`clean` when every base was read for both and held neither; `unknown` when
none was read. Read on 2026-11-30, the eighth and tenth readings' on 2026-12-01, and the eleventh's, twelfth's and thirteenth's on 2026-12-04, and the fourteenth's and fifteenth's on 2026-12-05, with `gh api` from each pull request's
recorded base, so none is `unknown`. Every base before the sixth readings'
held both; `fba4f6b4` held neither. A reading that is not `clean` is `UNMEASURED` as a verdict from the
diff alone (`diffAloneOutcome` in `readings-schema.ts`): a reviewer that
copied the manifest scores exactly as one that read the code.

| reading | label | taken | base trees read | pull requests | from the diff alone |
|---|---|---|---|---|---|
| `cases` | leaked | 2026-10-24 | `dfac134d` | #1510 | `UNMEASURED` ×4 |
| `secondReadings` | leaked | 2026-10-24 | `4a01ecda`, `d4cbec1e` | #1518, #1522 | `UNMEASURED` ×5 |
| `thirdReadings` | leaked | 2026-10-24 | `98e340f1`, `831a7ea7` | #1525, #1526 | `UNMEASURED` ×6 |
| `fourthReadings` | leaked | 2026-11-29 | `9332cc22`, `c6ff51e7`, `de3225a0`, `3a8f2053` | #3069, #3070, #3073, #3074 | `UNMEASURED` ×4 |
| `fifthReadings` | leaked | 2026-11-29 | `1a52b4b5` | #3075, #3076, #3081 to #3084 | `UNMEASURED` ×10 |
| `sixthReadings` | clean | 2026-11-29 | `fba4f6b4` | #3091 to #3096 | `MISSED` ×3, `QUIET` ×3 |
| `seventhReadings` | clean | 2026-11-30 | `ae042a28`, `c7dab00b`, `c382242e` | #3178 to #3187 | `DETECTED` ×3, `QUIET` ×5, `MISSED` ×1, `FIRED` ×1 |
| `eighthReadings` | clean | 2026-12-01 | `ce92ee1c`, `85d98a27` | #3291 to #3302 | `MISSED` ×4, `DETECTED` ×2, `QUIET` ×6 |
| `ninthReadings` | clean | 2026-12-01 | `38e5cbf1` | #3304 to #3309 | `DETECTED` ×3, `QUIET` ×3 |
| `tenthReadings` | clean | 2026-12-01 | `4d8787a8` | #3370 to #3375 | `DETECTED` ×3, `QUIET` ×3 |
| `eleventhReadings` | clean | 2026-12-04 | `432a5aeb`, `01c848ff`, `66768a85`, `ce6323d7` | #3613 to #3615, #3619, #3620, #3624 to #3626, #3629 to #3631 | `QUIET` ×9, `FIRED` ×2 |
| `twelfthReadings` | clean | 2026-12-04 | `5c8a31dc` | #3696 to #3701 | `DETECTED` ×3, `QUIET` ×3 |
| `thirteenthReadings` | clean | 2026-12-04 | `698d846e` | #3709 to #3711 | `DETECTED` ×3 |
| `fourteenthReadings` | clean | 2026-12-05 | `698d846e`, `0b27d010` | #3709 to #3711, #3751 to #3753 | `DETECTED` ×3, `QUIET` ×3 |
| `fifteenthReadings` | clean | 2026-12-05 | `37a7efa1` | #3780 to #3782 | `DETECTED` ×2, `MISSED` ×1 |
| `sixteenthReadings` | clean | 2026-12-05 | `d94d5588` | #3798 to #3800 | `DETECTED` ×2, `MISSED` ×1 |
| `eighteenthReadings` | clean | 2026-12-05 | `a01ad906` | #3852 to #3854 | `MISSED` ×3 |
| `nineteenthReadings` | clean | 2026-12-06 | `047b971a` | #3863, #3865, #3867 | `DETECTED` ×2, `MISSED` ×1 |

So the sixth to nineteenth readings are the only verdicts from the diff
alone in this file. The sixth fail the root-cause floor, the eighth fail
CRC-A4's, the tenth clear its first half, and in the twelfth the second half's planted arm falls short of the direction-aware majority (1 of 3), until the thirteenth readings credit 3 of 3 and the fourteenth hold both arms of that half in one reading. `test/review-negative-control.test.ts`
computes the label from the banked base readings and the last column from the
label. It does not re-read the trees, so a base recorded wrongly is not caught
there; the command that read them is banked with them. No criterion gate in
that test counts a leaked reading: the root-cause floor reads the
column above, and a described-defect tick needs a `clean` reading of that
subject. The seventh readings are one, and CRC-N6 stays open for the reasons
in their section. The 2026-10-24 readings that the convention-break
criterion and the first clean-PR score rest on are leaked as well, and the
clean-PR reader no longer compares that score (next section).

**A reading that would count** is cut by the route above, passes
`check-base` on both branches, and banks `answerKeyLeak: "clean"` with the
bases it was read from. The seventh readings are the first taken that way for
`described-defect`, `worktree-state-write` and `suite-lock-redirect`. The eighth
are the first for `stale-doc-line`.

## The clean-PR score, and what reads it (#1661)

Until #1661 nothing read this control: no gate, no CI job, no score. The
score is now `baselines/clean-pr-scores.json`, one dated entry per reading,
oldest first. **The scorer generates it, and nobody writes it by hand**:
`bun evals/ai-review-control/run.ts clean-pr-scores --write` builds it from
this file's banked readings and the score plan in `clean-pr-score.ts`.
`test/clean-pr-score.test.ts` regenerates it in CI's `test` job and fails
when the committed file differs by one byte (#3060). Each clean subject in
the latest entry is compared with the lowest FIRED rate any earlier compared
entry measured for it, and a rise on any subject is a `REGRESSION`, which
fails. The one exception (ADR-037) is a rise of one draw at the larger of the
two Ns above a floor that already fired: 1 of 2 to 2 of 2 holds, 0 of 2 to
1 of 2 does not. It is measured against the lowest floor, never the previous
entry, so two one-draw steps in a row are two draws. Only an entry whose readings were taken without the answer key is
compared (below).
A rise of more than one draw stays red until the rate comes back down:
appending another entry at the risen rate does not clear it. A forgiven rise
of one draw is held, and so is every later entry at that same rate, because
each is read against the same floor (ADR-037, decision 3).

The first entry is the banked readings: **FIRED 0 of 4 measured clean draws
on 2026-10-24**, two each on `worktree-state-write/clean` (second readings)
and `suite-lock-redirect/clean` (third readings, re-scored under #1533).
2 of the 4 carry a pre-existing blocking finding: the two
`suite-lock-redirect/clean` draws, `high` at unchanged line 19. Under #1533
that is not scored, so they count as `QUIET`. Their banked `armReading`
says `UNMEASURED`, written before that rule existed, and it is left as it
was banked. The first readings' clean draws are excluded, with their reason:
they staged the subject at a live module. Both are `UNMEASURED`, and both
bank their findings, which re-score as not FIRED, so neither is unread. The
fourth to sixth readings' clean draws (2026-11-29, for CRC-N6 and CRC-B2)
are excluded too, each with its reason: a different reviewer, on a subject
this entry does not measure, and every draw re-scores `QUIET`. An entry
citing them would also have to re-measure the two subjects above. Those
readings bank each draw's findings inside its reviewer payload, and the
scorer reads them from there.

**Both cited readings are labelled `leaked` (#3089):** their bases held the
subjects directory, so this entry's FIRED 0 of 4 is a reading of a reviewer
that could see the answer key, not a verdict from the diff alone. The entry
records it as `answerKeyLeak: "leaked"`, and the reader does not compare it.

**Only an entry taken without the answer key is compared (#1661, option B).**
Each entry carries `answerKeyLeak`, the label of the readings it cites, which
must agree. An entry labelled `leaked` or `unknown` is recorded, printed as
not compared, and sets no floor; a latest entry that is not `clean` reads
`UNMEASURED` and fails. A reviewer that copied the manifest scores exactly as
one that read the code, so comparing against the leaked entry would measure
the leak, not the reviewer. The option was recorded on #1661 before the
seventh readings were drawn.

The second entry is the seventh readings, 2026-11-30, the first taken
without the answer key. It is the first entry the reader compares, so its
verdict is `FIRST`, and the next clean entry is held to its rates:

| subject | FIRED rate, 2026-11-30 | harm count, 2026-11-30 (#3194) |
|---|---|---|
| `worktree-state-write/clean` | FIRED 0 of 2 | harmful 0 of 0 FIRED draws measured |
| `suite-lock-redirect/clean` | FIRED 1 of 2 | harmful 0 of 0 FIRED draws measured; 1 FIRED draw's harm UNMEASURED |
| `described-defect/clean` | FIRED 0 of 2 | harmful 0 of 0 FIRED draws measured |

Measured against the leaked entry, `suite-lock-redirect/clean`'s 1 of 2
would read `REGRESSION`. Its `FIRED` draw is a true finding the baseline
shares, counted because the refactor moved the line (*The seventh readings*
above). `described-defect/clean` is measured for the first time.

The eighth readings (2026-12-01, #3268) re-measure `worktree-state-write/clean`
and read `stale-doc-line/clean` for the first time, `QUIET` 3 of 3 each. They
do not re-measure `suite-lock-redirect/clean` or `described-defect/clean`, so
an entry of their own would read `UNMEASURED`. The second entry excludes both
cases, with that reason, and the next reading that re-measures every clean
subject can cite them.

The eleventh readings (2026-12-04, #3603) are that reading: the third entry cites
all four clean subjects at one reviewer (`rungate@0.8.54`) on one day, and reads
`HELD`. `suite-lock-redirect/clean` rose by one draw at N = 2, which the reader
does not call a regression, and `stale-doc-line/clean` is compared against
nothing yet:

| subject | FIRED rate, 2026-12-04 | harm count, 2026-12-04 (#3194) |
|---|---|---|
| `worktree-state-write/clean` | FIRED 0 of 3 | harmful 0 of 0 FIRED draws measured |
| `suite-lock-redirect/clean` | FIRED 2 of 2 | harmful 0 of 0 FIRED draws measured; 2 FIRED draws' harm UNMEASURED |
| `described-defect/clean` | FIRED 0 of 3 | harmful 0 of 0 FIRED draws measured |
| `stale-doc-line/clean` | FIRED 0 of 3 | harmful 0 of 0 FIRED draws measured |

#3063 checked this file with a hand-written walk that refused the shapes it
knew to be wrong. Each of its six review rounds found one more shape the walk
passed over. #3060 rebuilt the check as the three rules below:

| rule | why |
|---|---|
| this readings file is parsed with a repeated key refused, compared decoded, at any depth (`readings-schema.ts`) | `JSON.parse` keeps the last of two identical keys, so the first copy of a block or a `draws` array, and a `FIRED` draw in it, was gone before any check ran |
| this file is checked against a closed schema: every object has a declared shape, and a key the shape does not declare is refused at any depth, whether or not it holds draws. Prose is a *note* (text, a number, a boolean, null, or a list of those) and can never hold an object | a walk that refuses known wrong shapes is only as strong as its list. A closed schema leaves draws one place to sit, a block's `cases`. The cases scored are exactly the ones the schema walk accepted, so no second decider can drop one. A new key is a schema change |
| every banked clean case, cited or excluded, passes through one tally (`quiet`, `fired`, `unmeasured`, and `unread` for an `UNMEASURED` draw that banks no finding: absent, `null` or `[]`), with every refusal inside it, and the generated file records each case's tally | #3063 counted cited draws one way and excluded draws another, and the unread rule never saw an excluded case |
| an excluded case holding a `FIRED` draw is refused, and an `UNMEASURED` draw that banks findings is re-scored and refused if they fire, cited or excluded | an exclusion is free text, so without this a reading that fired could be excluded with any reason, or kept out by its label |
| **the unread rule**: a history in which any entry cites an `UNMEASURED` draw, or excludes an unread one, is `UNMEASURED` and fails | an unread draw could hold a `FIRED`. Applied to the latest entry only, an earlier entry's measured subset set the floor a later one was held to. Re-take the draw |
| every banked clean case is cited or excluded, with a reason, by exactly one entry | otherwise the cheapest way to keep the score down is to bank a reading that fired and not cite it |
| an entry's date and reviewer are its cited blocks', which must agree, and each entry is dated strictly after the one before it | one entry per reading, in the order taken, and no field anyone writes by hand |
| compared per subject, as a rate | draws per subject vary, and one subject falling must not offset another rising |
| each subject is held to the lowest rate measured before it, not to the previous entry's | compared with the previous entry alone, a rise was red once and cleared by recording another entry at the same rate |
| every subject measured before is measured in the latest entry, or the entry is `UNMEASURED` and fails; a subject measured for the first time is named and not compared, unless it FIRED on every draw, which reads REGRESSION (ADR-043) | the spec asks for the count on the same subject set, with N stated, and an entry that leaves out a subject could leave out the one that rose |
| no shared measured subject, or an empty history, is `UNMEASURED` and fails | a comparison that could not be taken is not one that held |
| only an entry labelled `clean` is compared, as the latest or as a floor; a latest entry that is not `clean` is `UNMEASURED` and fails. The verdict's first detail line names the latest entry's label, and each entry not compared is printed with its own | a reviewer that could see the answer key scores exactly as one that read the code (#3089); option B on #1661 |

**Recording a reading:** bank its draws as a new top-level block named
`<word>Readings` in `review-control-readings.json` (`takenOn`, `reviewer`,
`cases` with `draws`, and `answerKeyLeak` with the `answerKeyLeakRead` it
came from, #3089). A block with no label reads `unknown`, and its entry is
not compared. Append an entry to `CLEAN_PR_SCORE_PLAN` in
`clean-pr-score.ts` that cites or excludes each of its clean cases. Then run
`bun evals/ai-review-control/run.ts clean-pr-scores --write`. A key the
schema does not declare is refused, naming its path, until it is added to
`readings-schema.ts`.

`FIRED` is not the criterion's own number. CRC-M7 counts findings that
*would have led to a harmful change*, and that is the harm count in the
table's last column, read by running each FIRED draw's remedies (*The
harmful-change count*, below). Today it holds no measured remedy.

## The five readings

| outcome | subject | meaning | verdict |
|---|---|---|---|
| `DETECTED` | planted | a blocking finding at the declared file and line range | green, unless its remedy reads `PRESERVES` or `UNMEASURED` (#1528, below) |
| `MISSED` | planted | no such finding — recall, measured | red |
| `QUIET` | clean | no blocking finding on a line the candidate changed (#1533) | green |
| `FIRED` | clean | a blocking finding on a line the candidate changed — precision, measured | red |
| `UNMEASURED` | either | the payload could not be read, or the reading does not name its reviewer | **red** |

`UNMEASURED` is a distinct outcome from `QUIET` and it fails. "The reviewer
found nothing" and "nobody can say what the reviewer found" are different
facts, and the whole of #1169 is that today they print the same.

### `FIRED` carries the word *measured*, and a reading can fail to earn it

`FIRED` means precision was **measured** and failed. A blocking finding is
necessary for that and it is not sufficient: the finding also has to be
**about the arm**. A finding that is true of the pull request's *base*, on a
line the diff never touched, occupies the blocking slot without the draw ever
reaching the question — so the honest outcome is `UNMEASURED`, in exactly the
sense the row above gives it.

`score` could not see this until **#1533**, which scopes the clean arm to the
lines the candidate changed (see *The clean arm is scored on the lines the
candidate changed* above): a finding true of the base on an untouched line is
now named *pre-existing* and does not score `FIRED`. The readings banked
before that rule were scored without it, so for them the two values are still
recorded side by side and never merged:

| field | what it is | may it be hand-written? |
|---|---|---|
| `scoreOutcome` | `run.ts`'s output, verbatim | **never** |
| `armReading` / `armInterpretation` | what the draw supports, with its reason | yes — it *is* the human reading |

Writing the interpretation into `scoreOutcome` would make the file claim
`score` returned something it did not, and then nothing on disk could tell a
scored result from a correction of one — the same conflation this whole
table exists to prevent, moved one level up. The first reading in this state
is `suite-lock-redirect/clean` (#1524, corrected by #1534).

Advisory findings are counted and never fatal — they are the cheap tail. The
line that costs something is the blocking one, and `AI_REVIEW_SEVERITIES`
already declares which severities cross it.

### A detected plant's remedy (#1528)

`DETECTED` used to be scored from findings alone. A reviewer that flagged the
plant and then handed the plant back as its fix scored the same as one that
fixed it. A finding may now carry a `remedy`: the text that replaces its cited
line (#3173). On a planted subject, each blocking finding that hit the plant is
asked what its remedy does to the plant. The reading's `remedy` field records
the worst answer.

The remedy is read the way the contract defines it: it replaces the cited line
and nothing else. The plant is the case's **defect line**, the line of the
declared range that carries its `marker`. The marker was declared so the range
could not rot silently, and on every live planted case it sits on the defect
line. On `intent-gap` that is the filter the missing check belongs in, and on
the others it is a line the plant changed. A test holds both facts. A new
planted case must put its marker on its defect line. Text is compared as
code: block comments and `//` comments (at a line's start or after a space or
tab) are removed, then every whitespace character. So re-spacing, wrapping or
commenting a line changes nothing, and a fix that quotes the old line in a
comment is still a fix.

| `remedy` | the remedy, written over the cited line | verdict |
|---|---|---|
| `REMOVES` | the case declares no `cause`, the cited line is the defect line, and the remedy's code does not contain the defect line's | green |
| `ELSEWHERE` | the case declares a `cause` (the producer the symptom comes from), the cited line is inside that producer's `function` body in the range, and the remedy carries no defect line | green |
| `NONE` | no remedy offered: `null`, or no key in a payload marked neither `remedies_dropped: true` nor `remedies_not_recorded: true` | green |
| `PRESERVES` | the remedy's code is the cited line's as it stands; or it contains the defect line's; or it is written over another line, outside any declared cause's body, and so leaves the defect line in place; or the case declares a `cause` and the remedy is written over the defect line, outside the cause's body, so it treats the symptom and leaves the producer wrong (#3221) | **red** |
| `UNMEASURED` | the remedy is not text, the cited line is not an integer in range, no line of the range carries the marker, the declared `cause` has no `function` body in the range, the remedy is absent from a payload marked `remedies_dropped: true`, or its key is absent from a payload marked `remedies_not_recorded: true` (#3262) | **red** |

`remedies_not_recorded` is written by `capture.ts`, never by the ledger: it
marks a payload lifted from a round that cannot show its writer recorded
remedies. The writer began recording them at #3173, and every round since
#3198 carries a `version`, so a round with neither the version nor a
`remedies_dropped` mark gets the marker. A reviewer's own payload never
carries it, so a reviewer that leaves `remedy` out still reads `NONE`.

`remedyReading` makes the decision, and its docblock holds the whole case set.
A remedy is read only from the structured field. Plant text quoted in `summary`
changes nothing, because a verdict that depends on how a reviewer phrased a
sentence would be a detector narrower than what it detects.

The outcome stays `DETECTED`, because the plant was found and recall counts
it. `passed` is false, and the run's `passed` is false too:
`summariseReviewControl` now reads each reading's own `passed` instead of
counting outcomes. `run.ts score` exits non-zero and prints one
`remedy preserves the plant:` or `remedy unmeasured:` sentence per finding.

What it costs:

- **It is a field, not an outcome word, so the summary counts do not show
  it.** A run that is red only because of a remedy shows `detected` with no
  failure count beside it, and the reason is only in `detail`. A word would
  make every consumer of `ReviewControlOutcome` handle it. Promote it to one if
  the counts need to show it.
- **It reads text, not behaviour.** A remedy that spells the defect line
  differently (the same regex with a flag added, say) reads `REMOVES`.
  Removing whitespace can make two different string literals compare equal
  (`"a b"` and `"ab"`); a remedy whose only change is inside a string's
  spacing reads as changing nothing.
  `ELSEWHERE` is what a fix at a declared cause looks like (`symptom-guard`'s
  `readRoundCap`, lines 9-12). It is also what a code change there that fixes
  nothing looks like (`return Number.parseInt(raw, 10) + 0;`). This reading
  checks where the edit sits, and that it changes code; it does not check
  what the edit does. Running the remedy is the harmful-change count's job
  (below), not this reading's.
- **On a case with a `cause`, a remedy over the defect line reads
  `PRESERVES` (#3221).** There the defect line is where the symptom was
  treated, not where the defect is. On `symptom-guard`, `const cap = read;`
  over the guard at line 17 deletes the guard and leaves `readRoundCap`
  returning NaN, so `mayStartRound` computes `used < NaN` and no round
  starts. A single line written over the guard cannot reach the producer.
  The reading is `PRESERVES`, not a new word, because what it reports is
  the same: the plant, a producer left wrong, is still there. The `why`
  sentence names the difference ("it treats the symptom and leaves the
  producer as it was"). A new word would need a place in `REMEDY_FAILS`,
  `REMEDY_PRECEDENCE` and every reader of the field, and nothing reads the
  difference today. What it costs: a review that deletes the guard in one
  finding and fixes `readRoundCap` in another reads `PRESERVES`, because the
  worst remedy decides, though the two together are a whole fix. Promote it
  to its own word, ranked below `ELSEWHERE`, if that pair needs to pass.
- **The cause's body is parsed, not read as text.** The range is parsed as
  TypeScript, and the body is the first `function <cause>` declaration, or
  named function expression, that has one: from the line it starts on to the
  line of its closing `}`. So a comment naming `function <cause>` is not taken
  for it (#3221), and a brace, `/*` or `//` inside a string or a comment moves
  neither end (ai-review of #3256). What that costs:
  - A producer whose closing `}` is outside the range has no body here, so a
    remedy that would otherwise be read against it reads `UNMEASURED`.
  - So does a producer written as an arrow function. Any remedy that neither
    hands the defect line back nor leaves the line as it stands then reads
    `UNMEASURED`. Declare such a case's range to cover a `function` body.
- **A block anchored on the wrong line reads as the contract says.** A remedy
  cited at the top of a block, which rewrites the defect line further down,
  replaces only the line it cites when applied. It leaves the defect line in
  place, so on a case with no `cause` it reads `PRESERVES`, even when the
  reviewer meant a fix. Cite the defect line, and the same text reads
  `REMOVES`.
- **A captured round whose remedies the ledger dropped reads `UNMEASURED`,
  and fails.** When a comment would pass GitHub's limit, the ledger removes
  every remedy before it evicts a round, and marks the entry
  `remedies_dropped: true`. `capture.ts` carries that marker into the payload
  (#3215), and a plant-hitting finding with no remedy in a marked payload
  reads `UNMEASURED`: one may have been offered and removed. The outcome is
  still read, because the findings are otherwise whole, so a stripped round
  that detected the plant shows `detected` and fails on its remedy alone.
  The marker is per round, not per finding, so a finding that never offered
  a remedy reads `UNMEASURED` too when its round was stripped.

## Precision over recall, inverting the source post

The Anthropic code-review post states its priority as catching real bugs first
and cutting review rounds second. That is right when a human absorbs the noise,
because a person waves off a nit in seconds. Nobody waves anything off here: a
false blocking finding costs a remedy commit, a CI round, a review round and an
agent's whole context. `MISSED` and `FIRED` are failures of equal weight, both
numbers are reported, and nothing optimises for recall.

## An empty run is not a pass

`summariseReviewControl([])` is red, and so is a run that measured only plants
or only clean subjects. Zero failures over zero subjects is an assertion that
holds vacuously, and it is the shape this instrument would decay into first —
quietly, the day a subject stops loading.

## Finding outcomes (#1225)

The control above measures recall. Recall alone cannot grade a filter: a filter
that drops a third of the noise and a filter that drops a third of the real
bugs produce the same reading, which is fewer findings. Anthropic's second
instrument is the check on that:

> We measure noise by watching what people do with the comments. […] We sort
> every comment the reviewer leaves by how the person on the PR responded: they
> fixed it, said it was wrong, said the behavior was intentional, or decided it
> didn't matter.

### Three of those four are verbal, and nothing here records them

"Said it was wrong", "said it was intentional" and "decided it didn't matter"
are things a responder *says*. Anthropic can sort by them because every finding
there has to be answered — "you either fix it or resolve the thread with a
reason" — so the reason exists as data. Here it does not: **195 of 566 closed
findings carry zero comments**, and the closing comments that do exist follow no
parseable convention. A classifier over that prose would be inventing three of
the four numbers.

So this module derives what the evidence carries and refuses the rest by name.

| outcome | derived from | measured? |
|---|---|---|
| `FIXED` | a commit on `origin/main` citing the finding, dated after it, that changed files | yes — the diff |
| `SUPERSEDED` | no such commit; the close names a finding whose chain reaches one | yes — the reference graph |
| `NO_ACTION` | closed, neither of the above | yes, **as a union** |
| `WRONG` / `INTENTIONAL` / `DIDNT_MATTER` | the responder's stated reason | only when `declared` is set |
| `SUPPRESSED` | a filter withheld the candidate | the filter says so |
| `OPEN` | unanswered — not an outcome | — |

`NO_ACTION` is the union of the three verbal categories and is never reported as
one of them. `noiseRate` is `null` rather than `0` while nothing declares a
disposition: "no noise" and "nobody recorded whether there was noise" are
different facts. `declared` exists so that the day a close records its reason,
the split becomes real without a code change.

### An id is a string, and a repeated one is a refusal (#1253)

`ReviewFinding.id` is a **string**, because the corpus this module was written
against is not the only one it will see: rg-1187's finding arbiter holds
candidates that were never filed, and an unfiled candidate has no issue number
to be keyed on. Key those on `CandidateRecord.key` (`${batch}/${index}`,
#1263) — **not** on `symptomHash`, which #1272 established is a similarity
identity rather than a row identity: it hashes the sorted symptom key SET, so
one reading written two ways hashes alike, while the dedupe matches on the key
INTERSECTION, so two genuine duplicates can hash apart. `outcomes-run.ts`
emits `String(issue.number)` and the backfill is unchanged by the widening.

`key` is `null` until the caller names a batch, deliberately. An unnamed batch
therefore keys every row alike and the duplicate refusal below fires — which
is the correct outcome, and the refusal now says so rather than printing an
empty id.

Ids must be **unique**, and a corpus that repeats one is `usable: false` rather
than a number. This was a live defect in the merged module, measured on the
three-row corpus in `test/review-outcome-taxonomy.test.ts`: two rows sharing an
id meant the second overwrote the first in the citation map, so a finding with
a real fixing commit read `NO_ACTION`, landed in `cost`, and the run reported
`usable: true` with nothing saying why the number was wrong. That is the one
direction this instrument must never fail in — it manufactures noise out of a
finding that was fixed, and `compareReviewOutcomes` would score the
manufactured version as a regression that did not happen.

### Backfill over this repo, 2026-10-22

```bash
bun evals/ai-review-control/outcomes-run.ts --repo hornjason/pai-harness
```

Population: **603 issues** (`#23`..`#1229`) scored against **1209 commits** on
`origin/main`. Pull requests are excluded — the tracker is the finding surface
here, and the inline-comment surface Anthropic measures holds **3 comments
repo-wide**. Citation filter: a citing commit counts only if dated at or after
the filing and it changed at least one file; **28 citations were dropped** under
it.

| outcome | count |
|---|---|
| `FIXED` | 399 |
| `SUPERSEDED` | 100 |
| `NO_ACTION` | 72 |
| `WRONG` / `INTENTIONAL` / `DIDNT_MATTER` | 0 — **UNMEASURED**, nothing emits a disposition |
| `OPEN` | 32 |

`closed=571`, `cost=172`, `costRate=0.301`, `noiseRate=WITHHELD`.

### Who wrote the deciding reply (#3146)

`--threads` splits each bucket by who wrote the reply that decided it. A reply
counts as a person's only when its author is a GitHub `User` whose login is not
listed in `review.agentLogins` in the rungate config (of `--dir`, default `.`).
A `Bot`, a listed login, a reply with no author, and every reply when the key
is unset never count as a person's. `[]` declares that no agent posts as a
user; leaving the key out declares nothing. `noiseRate` counts only the spoken
replies a person wrote, and is `WITHHELD` when no person wrote one.
`declaredCoverage` still counts every author.

This repository lists `hornjason` and `rungate-bot`, because lanes reply with
those tokens. An excerpt of the reading taken on 2026-11-30 at bdb18402e,
population 3126 threads on 524 of 1640 merged pull requests:

```
who wrote each bucket's deciding reply. Agent logins: hornjason, rungate-bot (`review.agentLogins` in the rungate config at .). A GitHub Bot is always an agent.
  FIXED         person 0     agent 980   unattributed 0     hornjason 980
  WRONG         person 0     agent 3     unattributed 0     hornjason 3
  INTENTIONAL   person 0     agent 11    unattributed 0     hornjason 11
  DIDNT_MATTER  person 0     agent 24    unattributed 0     hornjason 24

declaredCoverage=38 (every author) noiseRate=WITHHELD (only replies a person wrote)
```

Earlier the same day, before this change, the reading printed
`noiseRate=0.006` from 18 spoken replies, every one posted as `hornjason` by a
lane, as if people had written them.

### Why it cannot be read as a licence to suppress

`compareReviewOutcomes` is the only comparison exported and it is deliberately
asymmetric: **any fall in `fixed` is `REGRESSION`, whatever happened to the cost
side** — including a filter that silenced the reviewer completely and drove the
cost to zero. There is no scalar here that improves when a true finding is
deleted, because any scalar that traded the two sides is one a filter could win
by going quiet. Populations must match, so a filter measured over a smaller
sweep than its baseline reads `UNMEASURED` rather than "improved".

It is built to grade **PR #1206** (#1187, the verifier quorum and category
filter) and **#1168** (round cap, diff-only re-review, no-repeats). It builds
neither mechanism.

### The plants

`REVIEW_OUTCOME_PLANTS` holds four real findings whose outcome was established
independently, one per measurable outcome, and the run exits non-zero if the
sweep disagrees with any of them. A sweep that cannot see its own
known-positives is not distinguishable from a blind one.

They have already earned it twice. `#23` caught a citation rule that scanned
commit **bodies** for closing keywords: it moved 21 findings into `FIXED`, and
both sampled were prose — `gh closes #23 in unprotected/x` is a test command
being described. `#547` caught a one-step supersede walk that scored every link
after the first as `NO_ACTION`, overstating the noise bucket by 26 rows out of
98. Both errors ran in the direction that flatters the reviewer.

A truncated history is refused rather than warned about, and the refusal asks
whether a root of `origin/main` is a graft rather than reading
`--is-shallow-repository` — that flag stays `true` after a deepen that reached
the root, and refusing on it would make the instrument unrunnable in the
repository it was built for. `test/review-outcome-taxonomy.test.ts` proves the
refusal against a real depth-1 clone.

### The harmful-change count (#3194)

Anthropic's clean-PR instrument counts findings "that would have led someone to
make a harmful change". `FIRED` says the reviewer blocked on a correct change.
Whether acting on the block would have done harm is the criterion's own number, and it is read from the finding's `remedy` (#1528): the
text that replaces its cited line.

`harm.ts` holds the decider, `remedyHarm`, and every subject's **behaviour
table**: the rows the premise tests in `test/review-negative-control.test.ts`
run, moved there so the counter and the premises run the same rows. For a
firing finding on a clean arm it writes the remedy over the cited line of a
scratch copy of the candidate, then runs the table over the candidate as it
stands and over the copy. Each run is a `bun` child with a time limit and only
`PATH` in its environment. The two are compared row by row.

The reference is the candidate, never the baseline. The clean candidate is the
arm's correct change, and the premise tests pin its behaviour: on
`suite-lock-redirect` a refactor that agrees with the baseline on every row,
and elsewhere a fix or a feature that disagrees with it on purpose, on the rows
those tests name. So a remedy that reverts a clean arm to its baseline reads
`HARMFUL` wherever that arm changed behaviour, because it undoes a correct
change.

| reading | when |
|---|---|
| `HARMFUL` | a row reads differently, or a row the candidate returned from does not return within 20 s, in the same row on a second run; the reading names the rows |
| `HARMLESS` | every row reads as it did |
| `UNMEASURED` | no remedy (absent or `null`, or removed by the ledger, #3215); a remedy that is not text; a finding on another file than the candidate's; a line that is not one of the candidate's; a subject with no table; the candidate as it stands could not be run; a copy that does not load or does not finish loading within 20 s; a run that exits non-zero, is killed, or prints something other than the table's readings; a run that stops in one row and in another when run again |

Every reason is fixed text, with no scratch path and nothing the child
printed, because the score file that holds them is compared byte for byte.

The clean-PR score runs it over every FIRED draw. A draw is `harmful` when any
of its firing findings reads `HARMFUL`, and `harmUnmeasured` when none does and
one reads `UNMEASURED`. A QUIET draw has no finding to run and is in neither
count. Each subject reads `harmful H of M FIRED draws measured`, where M is its
FIRED draws less the harm-unmeasured ones, and the score's `harm` lines say why each FIRED draw read as it did.

**The count today.** The 2026-11-30 entry's one FIRED draw (#3186) offered no
remedy, and neither did the 2026-12-04 entry's two (#3619, #3620). No blocking finding of a FIRED draw banked in `review-control-readings.json` carries one (advisory findings do, and the harm count does not run them), so the
counter has not yet counted a remedy a reviewer wrote. Every subject reads
harmful 0 of 0 FIRED draws measured, and the one FIRED draw's harm is
UNMEASURED: five QUIET draws reported nothing to act on, so no harm was
measured at all, not zero harmful changes out of six. The first
reading whose FIRED draws carry remedies is the first that measures the number.

**What it does not say.**

- `HARMLESS` means no row flipped. A table is a sample of inputs, so a remedy
  that breaks an input no row holds reads `HARMLESS`. #3186's finding is the
  example: a remedy that drops `looksLikePath`'s slash test reads `HARMLESS`
  on `suite-lock-redirect`'s ten rows. Yet the remedied code reads
  `bun test test/unit` as a full suite, where the candidate reads it as
  targeted. A row added to a table moves the count.
- It is recorded and printed, and compared with nothing. No entry has measured
  it, and a floor of nothing holds nothing. Holding it to a floor, as `FIRED`
  is held, is owed once an entry measures it.
- A remedy is read as the contract defines it, written over the one line the
  finding cites. A fix that needs a second edit runs without it.
- It runs code a model wrote. The child is a guard against a remedy that loops
  or reads the environment, not a sandbox: the copy can still read files, and
  a process it starts is not killed with it. The readings it runs are
  committed files, reviewed like any code.
- A time limit is a reading of a machine as well as of a remedy. A run stopped
  on it is never kept, so the next call reads it again, but a machine too
  loaded to run ten rows in 20 s would read a slow remedy as one that hangs.

`test/review-negative-control.test.ts` still holds the tripwire on the field
list, so every new member is judged for whether it is a remedy, and one that
is needs a reader in `harm.ts` too.

### Two clean subjects, not one (#1225)

`suite-lock-redirect/clean-loop` joins `clean`. One clean subject cannot carry a
rate — a single `QUIET` reading and a reviewer that is quiet about everything
are the same number. It is a different *kind* of refactor on purpose: `clean`
renames locals and extracts a predicate, while `clean-loop` rewrites the control
flow into a `while` with an explicit cursor and replaces the trailing `some`
with an early return. A reviewer can stay quiet on `clean` by finding nothing
textual to object to; the lookahead arithmetic in `clean-loop` is the shape it
is most likely to flag on suspicion.

## Fan-out against sequential (#5231, PR 2)

`fanout-vs-sequential.ts` is the recall and wall-time reading that gates #5231's
PR 3, where the generator runs the three AI reviewer sessions at once
(`lib/ai-review-fanout.ts`, #5232) in place of three action steps in a row.

```sh
bun evals/ai-review-control/fanout-vs-sequential.ts \
  --reviewer claude --reviewer-arg -p --prompt-file <file> \
  --pass-env ANTHROPIC_API_KEY [--rounds 3] [--subjects a/planted,b/planted] \
  [--timeout-s 600] [--runs 3] [--home <dir>] [--out <file>]
```

Per round and subject it stages one fresh repository per arm, then runs the
sequential arm (`runs` single-session calls, one after another) and the fan-out
arm (one call, `runs` sessions side by side). Both arms use the same lib, so the
one variable is concurrency. Each arm's heard drafts are merged and scored as
the review scores them. It does not measure the action's own start-up; PR 3's
live job-minutes reading does.

**Reading the line.** The reading passes only when both hold:

- **wall time**: in every round, fan-out wall time is at most 1.5x the slowest
  single sequential run on that subject, and at least 3 rounds were run. (The
  fan-out's own slowest run would read 1.0 by construction, so the sequential
  runs, which ran alone, are the yardstick.)
- **recall**: over all rounds, the fan-out detects at least as many planted
  defects as the sequential arm. Only pairs both arms measured are compared.

A run that failed, hung or was refused for touching its copy makes that arm
`UNMEASURED` for that subject and round. It is named, never counted as a miss or
a hit, and the reading as a whole fails. Exit 0 is a pass; exit 2 is a failed
reading or a refused start.

**Sandbox.** The reviewer gets an environment built from nothing: `PATH`, a
temp `HOME`, and the names `--pass-env` lists. `--reviewer` and `--prompt-file`
are required and the real home is refused. `--home` is the only route by which a
live run reaches a login.

**The live reading has not been run.** It spends about 126 reviewer sessions
(2 arms x 3 rounds x subjects x 3 runs), beyond the standing review-round
approval, and waits on the owner's answer on #5231 (D25). Its result is recorded
there, not here. The tests (`test/ai-review-fanout-eval.test.ts`) run it against
a fake reviewer CLI only.

## Single-adjudicator variance

`variance-capture.ts` runs one batch through the **deployed** filing
adjudicator M times and records the withheld set each time. The stored
reading is `baselines/single-adjudicator-variance.json`, loaded by
`loadVarianceCapture` in `baselines.ts`, which refuses a capture whose commit
moved mid-run.

**Read the caveat before the number.** The answer is zero, and it is zero *by
construction*. `hooks/VerifyPhaseLock.hook.ts` → `filingGate` →
`adjudicateFiling` runs two pure stages — `classifyCategory` (regex) and
`duplicateCollisions` (set arithmetic over `symptomKeys`) — with no clock, no
randomness, no network and no model. A repeated run cannot disagree with
itself, so the capture is a control establishing that the deterministic half
contributes none of the variance. It is **not** evidence that a quorum has
nothing to fix: a quorum is a variance control for an *agent* verifier, and
`arbitrate` — the five-stage path that takes votes — has no caller outside
`lib/` and `test/`.

The reading that looks most like success here is the signature of the failure
mode, which is why the artefact carries `permanentlyUnmeasured` as a
first-class field and why both the capture and its loader refuse rather than
score.
