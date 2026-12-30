---
doc-type: adr
status: proposed
created: 2026-12-30
updated: 2026-12-30
---

# ADR-055 — A finding on a managed file the branch did not change is reported and does not block

## Status

**Proposed, 2026-12-30.** Written by worker nuc-w620 on #5253, to the PLAN the helm approved (https://github.com/hornjason/rungate/issues/5253#issuecomment-8214093808) and under the helm's ruling A (https://github.com/hornjason/rungate/issues/5253#issuecomment-8130411626): no sixth demotion kind lands without an ADR that amends CRC-B4's status note. Jason accepts, edits or drops each Decision below on the pull request, and merging it is the answer.

`status: proposed` is deliberate. The plan below is therefore **not a table**, and there is no `## Criteria` section (its quotes must equal a spec line, and the proposed criterion has none until acceptance): `closing-references` refuses a proposed ADR that carries a plan table (`proposedWithPlan`, `lib/issue-decomposition.ts`). When Jason accepts, the author of that edit sets `accepted` and turns the fenced rows under *Decomposition* into the live table in the same pull request (`.claude/rules/alignment-process.md`, step 2). Nothing in this pull request changes `lib/`, `scripts/`, the generated workflow or `specs/`.

## Context

Claim 5 of SUCCESS.md is "the harness works on a repo that is not this one". A consumer cannot take a rungate release while rungate's own review blocks on rungate's own generated files.

**The case.** asaCommandCenter PR #3323 (the rungate 0.8.73 to 0.8.76 pin bump, https://github.com/hornjason/asaCommandCenter/pull/3323). AI Review round 2 (run 51949448498, head 6c0ce9b8) raised a high finding on `.github/workflows/ai-review.yml`: `mode=vertex` follows `mode=none`. The file opens `# Managed by rungate — do not edit`; the cited lines at the head equal main's lines shifted by one (lines 91-136 at the head, 90-135 on main), so a hunk above them moved them and none touched them. The consumer cannot edit them, because a hand edit fails the scaffold check. The finding was ruled Wrong (https://github.com/hornjason/asaCommandCenter/pull/3323#issuecomment-8093563557), and the only ways out were a waiver, a split card for a problem the consumer does not have, or a same-tree push that buys another round (#5253's body).

**What was built, and what it showed.** PR #5262 (closed unmerged; branch `w/5253-nuc-w549` kept) built a gate, `lib/ai-review-managed-output.ts`, that runs rungate's generator over the head's config and pin and demotes a finding when the generated block equals the head's. It took four review rounds. Each found another input the branch under review writes and the gate read: the head's pin, the head's other `ci.*` keys (a `ci.shards` edit without regenerating `ci.yml` read as "owned by rungate"), a non-object `ci` read as "no pin", and in rungate's own repo the generator itself. Round 4 also said the gate "adds a sixth demotion kind the spec forbids" and that four rounds had fixed one defect class. The helm's ruling A closed it.

**What the spec says today.** CRC-B4's entry in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` (*Current state*) lists five demoted kinds (`pre-existing file`, `line past the end`, `unrun test claim`, `identifier absent at head and base`, `split to open issue`) and says "NO FURTHER KIND QUALIFIES (#3747, read 2026-12-05)". `JG-6c` in `test/ai-review-jury-gate.test.ts` pins both: the number of `demoted` sites in `lib/scaffold/ai-review-findings.ts` must equal its `DEMOTED_KINDS` list, and the entry must contain that sentence. That sentence is the pipeline's own status record (rungate-bot, d8c207b25), not Jason's criterion text, and it carries its own admission test: "a deterministic reading over inputs the branch under review cannot write (the base ref, the diff) refutes the finding's claim and not merely its address". The same entry calls `split to open issue` "an ownership reading, not a reading of whether the defect is real". So the entry already holds two kinds of demotion, ones that refute a claim and ones that say whose finding it is, and states a test only for the first.

**The readings that bound the choice.** (1) Every row of the failure above is a head input. A reading over the base ref and the diff has none, so the admission test holds as written for what it reads. (2) A managed-file finding is not refuted by it: whether `mode=vertex` follows `mode=none` correctly is rungate's to answer in rungate's own repository, where the generator is the checkout's own code and its own review reads it. In a consumer the finding is about a line the consumer neither wrote nor may change. That is an ownership reading, like `split to open issue`. (3) `managedPreamble` (`lib/scaffold/managed-workflow.ts`) already recognises the banner, so no new detector is needed.

**Numbering.** `docs/adr/` ends at ADR-054 on origin/main and no open pull request adds an ADR. `.github/CODEOWNERS` gives `/docs/adr/` to Jason, who merges it (AGENTS.md rule 9, step 2).

## Decision

**Recommended (Decision 1, option A):** one further kind of demotion, `managed file, unchanged by the branch`, read from the base ref and the diff only. A blocking finding anchored on a consumer file whose banner (`# Managed by rungate — do not edit`) is present at the **base** ref, at a line that no hunk of the diff between the merge base and the head touches, is posted as a non-blocking thread that names rungate as the owner, and the verdict counts it. No generator runs, and no head config or pin is read. It does not apply in rungate's own repository, where the checkout is the generator, and a finding it cannot compare keeps blocking and says UNMEASURED.

## Decisions

Each is a proposed default. Jason accepts, edits or drops it on the pull request.

1. **Whether to admit the kind, and which — proposed: option A.**
   - **A. Base and diff only (recommended).** The reading above. It covers #3323: the cited lines sit outside every hunk and are main's lines shifted by the net length of the hunks above (the mapping ADR-052's Amendment A1 describes, from `git diff -U0 --no-renames --no-ext-diff <merge-base> <head>`, with the two lines' normalised text compared as a check). It does not cover a finding on a line the pin bump itself regenerated: that line is in a hunk and keeps blocking, and the waiver route (ADR-052) remains for it. It admits no head input, so the four rounds of #5262 have nothing to find in it. **The risk, recorded:** a hunk elsewhere in the file can change what an untouched line does, so a finding about the interaction is read as rungate's. A hand edit inside a hunk is itself a changed line, and findings on changed lines block as today; a regenerated hunk is rungate's output and cannot be told from a hand edit without running the generator, which is what option B pays for.
   - **A2. A, plus a span guard (alternative).** Keep blocking when a hunk lies inside the cited line's enclosing block (one job or top-level section of the managed file; no reader for that span exists in `lib/scaffold/managed-workflow.ts` or elsewhere today, so A2 would have the build write one), the same idea as ADR-052 Decision 1's function span. It closes the interaction hole above for a finding whose block was edited. **UNMEASURED here:** whether #3323's finding would still demote under it, because this session did not read run 51949448498's payload or the hunks of that pull request; the build must read both before Jason chooses A2 over A. The "outside every hunk" claim for #3323 rests on the issue's own reading (lines 91-136 at the head equal main's 90-135), not on a diff read here.
   - **B. Head inputs (#5262's design).** Pin from the head, everything else from the base, nothing demoted in rungate's own repo. It also covers a regenerated line. Cost: the admission test's wording must widen to "an input the branch writes, read under a guard list", and four rounds show the list is open-ended. The ADR would state the amended test.
   - **C. No new kind.** A consumer keeps `ai-review-override` (ADR-052). The cost is the one #3323 paid: a waiver on a finding the consumer did not cause, the cap shared with real ones.
2. **What the new kind is, in CRC-B4's entry — proposed.** An **ownership reading**, listed beside `split to open issue` and not beside the claim-refuting kinds. Its admission test, to be added to the entry, is: *the finding's file is stamped as managed at the base ref, the cited line is outside every hunk of the diff, and the repository is not the generator*; all three are readings over inputs the branch cannot write. The existing sentence changes from "NO FURTHER KIND QUALIFIES" to "ONE FURTHER KIND QUALIFIES (ADR-055, ownership reading)", keeping the claim-refuting test for claim-refuting kinds. `JG-6c`'s `DEMOTED_KINDS` gains `managed file, unchanged by the branch`, six in all, and every place that counts the kinds is corrected in the same pull request: the entry's own "Five kinds" and "the four kinds named above", the two *Current state* table rows that say "four kinds" (CRC-B4's and CRC-B3's), and the Increment 2 row's "three other kinds". Some of those are already stale against five; the pull request counts them from the code. **The criterion text of CRC-B4 is not edited**: that is Jason's.
3. **Where it sits — proposed.** One more injected gate beside `splitDemotion` in `readAiReviewFindings` (`lib/scaffold/ai-review-findings.ts`), built by `productionSuppression` (`lib/ai-review-suppression.ts`) and passed through `scripts/ai-review-findings.ts`, so the adjudicator and the #4062 replay read one decision. `aiReviewSuppressionGate` is the wrong seam: it drops a repeat and posts nothing, and requirement 1 of #5253 says the finding is posted. The prior art for the demotion shape is `lib/ai-review-managed-output.ts` on the kept branch.
4. **Refusals, never a quiet pass — proposed.** A file absent at the base (so its banner cannot be read there), a binary or mode-only change, CRLF at either commit, a line the diff cannot map, an unreadable base ref, and an unreadable repository identity each keep the finding blocking and put UNMEASURED in the verdict, not only in the detail list. The repository identity is read from the base ref, through the reader the suppression gate already uses for base lines (`baseRefLineReader`, keyed on `GITHUB_BASE_REF`): a merge-group run names no base, reads none, and so demotes nothing, which is the existing behaviour and is said in the verdict as UNMEASURED.
5. **A `critical` finding keeps blocking — proposed.** As under ADR-052 Decision 6. **No security or secret classifier exists in the gate**, so this ADR does not promise one: a `high` finding about a secret on an untouched managed line would be demoted, still posted, and named as rungate's. If Jason wants more, the successor adds a classifier first; this ADR does not specify one.
6. **The replay — proposed.** The #4062 replay applies the same function (it reads findings through `scripts/ai-review-findings.ts`; `lib/ai-review-replay.ts` has no suppression wiring today, so the build confirms the seam first and drops that file from its row if no change is needed), so a re-run on one merge commit cannot replay a block the gate would move. The proof set for the build is #3323's round-2 payload (run 51949448498) if it can still be fetched; if not, the body of that pull request says so and uses a fixture of its shape (a pin bump in `package.json`, `bun.lock` and `.claude/` also changed).

## Not decided here

- Option B's amended admission test beyond a sentence: if Jason picks B, a successor ADR amendment writes it.
- A change to `AI_REVIEW_WAIVABLE_KINDS`, the daily cap, or the ADR-052 route: unchanged.
- `lib/package-build.ts` and `test/package-review.test.ts` (PR #5262's test-shard rider): the helm's ruling keeps it on its own card.
- Whether a consumer's own generated files outside `.github/workflows/` that carry a banner are in scope: the build issue reads the banner wherever it is found, and Jason may narrow it to workflows.

## Proposed criterion (not in the spec; quoted here for Jason to accept, edit or drop)

It is not under `## Criteria` because that section must equal a spec line, and no spec line exists until acceptance. Proposed id CRC-N11 (CRC-N10 is reserved by ADR-052 Amendment A6): a blocking finding on a consumer file whose managed banner is present at the base ref, at a cited line that no hunk of the diff between the merge base and the head touches, is reported non-blocking and counted in the verdict, in the verdict and in the #4062 replay alike; a file or line that cannot be compared keeps blocking and says UNMEASURED, and a hand-edited line blocks (behavioral).

## Decomposition

A plan table is deferred to acceptance, as the Status says. The rows it would carry, shown fenced so the parser reads them as quoted text, each under 10 files, in order (the spec entry and JG-6c ride with the code row, because JG-6c counts the demotion sites against the entry and goes red if either moves alone):

```
| Criterion | Outcome | Files | Milestone | Blocked by |
| CRC-N11 | CRC-N11: a finding on a managed file's line the diff did not touch is read as rungate's and demoted | lib/scaffold/ai-review-findings.ts, lib/ai-review-suppression.ts, scripts/ai-review-findings.ts, specs/CODE-REVIEW-CONVERGENCE-SPEC.md, test/ai-review-suppression.test.ts, test/ai-review-jury-gate.test.ts | — | — |
| CRC-N11 | CRC-N11: the replay and the verdict count the demotion and say UNMEASURED for a file it cannot compare | lib/ai-review-replay.ts, test/ai-review-replay.test.ts | — | CRC-N11: a finding on a managed file's line the diff did not touch is read as rungate's and demoted |
```

The pull request that lands this ADR closes #5253, the issue it was filed under (AGENTS.md rule 9, step 1 exemption), and does not complete CRC-B4 or the proposed CRC-N11. The code is the successor issues the table files on merge.
