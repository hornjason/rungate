---
doc-type: adr
status: accepted
created: 2026-11-30
updated: 2026-11-30
---

# ADR-034 — CRC-M6's buckets are read, and the human-authored half waits on a second person

## Status

**Accepted by Jason on 2026-11-30: option 1 on #3146.** The question was how
CRC-M6 proves a reply was written by a person when lane agents reply under the
same login he does. The three options are in
https://github.com/hornjason/rungate/issues/3146#issuecomment-7294975523. The
decision is recorded at
https://github.com/hornjason/rungate/issues/3146#issuecomment-7295964411
(2026-12-01T00:07Z), and it replaced an option-2 answer recorded at 23:43Z.
Both comments are posted as `hornjason` and written in the third person
("Decided by Jason"), so nothing on GitHub says whether he typed them or a
session relayed him. That is the same attribution gap this ADR is about. His merge of this ADR is the record that
he accepted it.

## Context

| Fact | Reading | How it was read |
|---|---|---|
| The reply convention reaches threads | `9e3b70876` (#3138) is in v0.8.51, and this repository's `ai-review` runs `bunx rungate@0.8.51` | `git merge-base --is-ancestor 9e3b70876 v0.8.51`; `.github/workflows/ai-review.yml` |
| The four buckets | 3155 finding threads on 528 of 1645 merged pull requests: FIXED 996, WRONG 7, INTENTIONAL 14, DIDNT_MATTER 26, UNDECLARED 1988, UNANSWERED 124. Nothing was cut by paging | `bun evals/ai-review-control/outcomes-run.ts --repo hornjason/rungate --threads`, 2026-12-01T03:35Z, reader at `b8cee0fac` |
| Who posted the 47 spoken-bucket replies | 38 as `hornjason` and 9 as `rungate-bot`. Person 0 in every bucket. `noiseRate=WITHHELD` | the same reading, its *who wrote each bucket's deciding reply* block |
| Why no reply counts as a person's | `review.agentLogins` in `.claude/rungate/config.json` lists `hornjason` and `rungate-bot`. `hornjason` is Jason's own login, and lanes that use his `gh` token reply under it as well. The v2 coordinator starts its workers as `rungate-bot`, but other lanes still post as `hornjason`. GitHub returns no field that separates a person's reply from an agent's posted with the same token | #3203 (PR #3209); the reading's per-login split above (hornjason 980, 3, 11, 24); agent-workbench `4059a31c` (the dispatcher's `--as rungate-bot`), as the comments on #3146 record |
| What the reading printed before #3203 | `noiseRate=0.006` from 18 spoken replies, all posted as `hornjason` by lanes, with nothing on the line saying so | the first comment on #3146, 2026-11-30 |
| What the spec asks | Phase 5 exits when "each of CRC-M6's four buckets [is] non-zero, each traced to a human-authored disposition". Phase 4 exits when threads are resolved with "no resolving actor a person", so in this repository dispositions come from agents by design | the phase exit table, `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` |

So the first half of the Phase 5 exit holds and the second cannot be observed
here, whatever code is written. #3203 made the reader say so instead of printing
the agents' rate as a human one.

## Decision

CRC-M6 moves from Phase 5 to **Blocked — needs a second person**, beside CRC-E5,
CRC-E6, CRC-E7, CRC-E8 and CRC-M9. Its text and its Phase 5 exit condition stay
as written. The meanings row for that placement now says why each of its
criteria is there, and a test refuses a criterion placed there that the row
does not name.

## Decisions

1. **CRC-M6 is placed *Blocked — needs a second person* — Jason, 2026-11-30 (option 1).** While one login answers for the person and for the agents, no reply here can be traced to a person, so the human-authored half is vacuous rather than unbuilt. That is the same kind of reason E6 and M9 sit in that row, though not the same reason: for them no approval can exist, and here no reply can be told apart.
2. **The criterion's text and its Phase 5 exit condition are unchanged — the DA, by default.** The condition is right. What is missing is a person whose replies the reader can tell apart from an agent's. Criterion text is Jason's in any case.
3. **The reader is #3203's, and this ADR adds nothing to it — the DA, by default.** A reply is a person's only when GitHub types its author `User` and the login is not in `review.agentLogins`. A `Bot`, a listed login and a deleted account never count, and with the key absent no reply counts. `noiseRate` counts only a person's spoken replies and is `WITHHELD` when there are none. This repository's reading is therefore UNMEASURED for the human half rather than 0.006.
4. **Each criterion placed Blocked or Not adopted is named in its meanings row — the DA, by default.** Once a criterion is placed outside every phase, `criterion-coverage` and `declared-work` stop asking for an issue (`DECLARED_OUTSIDE_PHASES`, `lib/spec-placement.ts`). Only the row's reason then says why it waits. The test `every criterion placed Blocked or Not adopted is named in its meanings row's reason` in `test/code-review-convergence-spec.test.ts` holds the row to that. It found CRC-E5 and CRC-E7 placed there with no reason given, and the row now names them by citing Phase 0, which already recorded their constraint.
5. **It unblocks without code — the DA, by default.** A person's reply has to become distinguishable from an agent's. That happens when either a second person replies on finding threads under their own login, or every lane posts as `rungate-bot` and `hornjason` is removed from `review.agentLogins`, so Jason's own replies count. The same reader then reports a person. Moving CRC-M6 back to Phase 5 then needs no code, but it is more than the placement line. It also means rewriting the Phase 5 note that says ADR-034 moved it, the Blocked meanings row's sentence about M6, and M6's line under *Not done*. The reading under *Measured non-obvious facts* is dated 2026-12-01 and stays as a record. Nothing goes red if one of those is left behind: the test in decision 4 reads only criteria placed outside every phase.

## Not decided here

- **Moving every lane onto `rungate-bot` and removing `hornjason` from `review.agentLogins`.** The coordinator's workers already post as `rungate-bot`. The work loop's own scripts and other lanes still use the keyring's `hornjason`. Removing the login before that is complete would credit agent replies to a person, which is the wrong exit the Phase 5 row names. It is a change to who every lane posts as, so it is Jason's.
- **Refusing a reply that names no bucket.** It changes `findingsUnanswered`, which is a gate change and needs its own ADR (#1660's plan).
- **When a reading ticks CRC-M6.** It stays `needs: measurement`, no test claims it, and the pull request that lands this ADR says `does not complete` for it.

## Criteria

Quoted exactly from its line in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, where it is `needs: measurement`. This ADR adds no criterion.

- CRC-M6: **Noise is measured by what people do with the comments**, in four buckets: fixed it / said it was wrong / said it was intentional / decided it didn't matter.

## Decomposition

One row, already filed as #3203 and closed by PR #3209. Its Outcome is that issue's title word for word, so `plan-issues --decompose` reads it as done and files nothing (SC-2738). The pull request that lands this ADR closes #3146, the issue it was filed under (AGENTS.md rule 9, step 1 exemption). Once CRC-M6 is placed outside every phase, `declared-work` stops reading it as owed, so `criterion-successor` files no successor for #3146.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-M6 | The CRC-M6 thread reading says who posted each deciding reply and withholds noiseRate unless a person posted it | lib/finding-reply-disposition.ts, evals/ai-review-control/outcomes.ts, evals/ai-review-control/outcomes-run.ts, evals/ai-review-control/README.md, lib/config-readers.ts, .claude/rungate/config.json, test/finding-reply-disposition.test.ts, test/review-outcome-taxonomy.test.ts | — | — |
