---
doc-type: adr
status: accepted
created: 2026-11-30
updated: 2026-11-30
---

# ADR-034 — CRC-M6's buckets are read, and the human-authored half waits on a second person

## Status

**Accepted by Jason 2026-11-30, option 1, in chat with worker w1 on #3146.** The
question was how CRC-M6 should prove that a reply was written by a person, when
lane agents reply under the same login he does. The three options are in
https://github.com/hornjason/rungate/issues/3146#issuecomment-7294975523.
Jason merges this ADR.

## Context

Measured on 2026-11-30, after #3138 merged and v0.8.51 shipped:

| Fact | Reading | How it was read |
|---|---|---|
| The reply convention reaches threads | `9e3b70876` (#3138) is in v0.8.51. v0.8.51 was published at 18:17:34Z, and this repository's `ai-review` runs `bunx rungate@0.8.51` | `git merge-base --is-ancestor 9e3b70876 v0.8.51`; `npm view rungate time`; `.github/workflows/ai-review.yml` |
| The four buckets | 3095 finding threads on 519 of 1635 merged pull requests: FIXED 969, WRONG 3, INTENTIONAL 7, DIDNT_MATTER 8, UNDECLARED 1984, UNANSWERED 124. Nothing was cut by paging. `noiseRate=0.006` | `env -u GH_TOKEN bun evals/ai-review-control/outcomes-run.ts --repo hornjason/rungate --threads` |
| Who posted the 18 spoken-bucket replies | Every one is `User/hornjason`, on #3138, #3141, #3164, #3170, #3173, #3175, #3177 and #3189. The text is lane output. #3164 has three byte-identical replies posted 2 to 3 seconds apart, and #3189's opens "Unimportant: true, and declined at round 3 (AGENTS.md rule 5)" | GraphQL `reviewThreads { comments { author { __typename login } createdAt body } }` on each pull request merged since 15:00Z |
| What tells them apart | Nothing. Lane agents reply with `gh` under Jason's token (the work loop's step 7 tells them to reply and resolve), so a person's reply and an agent's carry the same login and the same type | `gh auth status`; `.claude/commands/work-loop.md` |
| What the spec asks | Phase 5 exits when "each of CRC-M6's four buckets [is] non-zero, each traced to a human-authored disposition". Phase 4 exits when threads are resolved with "no resolving actor a person". So in this repository, dispositions come from agents by design | the phase exit table, `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` |

So the first half of the Phase 5 exit is observed and the second half cannot be
observed here, whatever code is written. The reader still prints a noise rate
built from agent replies, and nothing on the line says so.

## Decision

CRC-M6 moves from Phase 5 to **Blocked — needs a second person**, beside CRC-E6
and CRC-M9. Its text and its exit condition stay as written. The reader reports
who posted each bucket's deciding reply. It never counts a login that agents
post as as a person, and it withholds `noiseRate` until a person's reply names
Wrong, Intentional or Unimportant.

## Decisions

1. **CRC-M6 is placed *Blocked — needs a second person* — Jason, 2026-11-30 (option 1).** With one account answering for the person and the agents alike, no reply here can be traced to a person, so the human-authored half is vacuous rather than unbuilt. That is the same reason E6 and M9 sit in that row.
2. **The criterion's text and its Phase 5 exit condition are unchanged — the DA, by default.** The condition is right. What is missing is a second author whose replies the reader can tell apart. Criterion text is Jason's in any case.
3. **The reader reports authorship, and a login agents post as is never a person — the DA, by default.** A deciding reply is `BOT` when GitHub types its author `Bot`. It is `AGENT_LOGIN` when its login is one the caller declares agents post as (`--agent-login`). It is `PERSON` only for any other `User`. Until the caller declares the agent logins, or declares that there are none (`--no-agent-logins`), every reply's authorship is `UNMEASURED`. Defaulting to "every user is a person" would read today's 18 agent replies as human, which is the exact wrong exit the phase table names. This repository takes its reading with `--agent-login hornjason`.
4. **In a thread reading, `noiseRate` counts only replies a person posted — the DA, by default.** It is withheld while no person's reply names a spoken bucket. The bucket counts themselves stay what the replies said, whoever posted them, with authorship printed beside each one.
5. **It unblocks without code — the DA, by default.** Either a second person replies on finding threads under their own login, or lane agents post under their own identity (option 2 on #3146). The same reader then reports `PERSON`, and moving the placement back to Phase 5 is a one-line spec edit.

## Not decided here

- **Giving lane agents their own GitHub identity** (option 2). It needs a new secret and a change to every lane's `gh`, so it is Jason's, and it was not chosen today.
- **Refusing a reply that names no bucket.** It changes `findingsUnanswered`, which is a gate change and needs its own ADR (#1660's plan).
- **When a reading ticks CRC-M6.** It stays `needs: measurement`. No test claims it, and the pull request that builds the reader says `does not complete` for it.

## Criteria

Quoted from its spec line exactly. It is in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`, `needs: measurement`. This ADR adds no criterion.

- CRC-M6: **Noise is measured by what people do with the comments**, in four buckets: fixed it / said it was wrong / said it was intentional / decided it didn't matter.

## Decomposition

One row, already filed as #3203. Its Outcome is that issue's title word for word, so `plan-issues --decompose` reads it as filed and files nothing. This pull request closes #3146, the issue it was filed under (AGENTS.md rule 9, step 1 exemption). Once CRC-M6 is no longer placed in a phase, `declared-work` stops reading it as owed, so `criterion-successor` files no successor for #3146.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| CRC-M6 | The CRC-M6 thread reading says who posted each deciding reply and withholds noiseRate unless a person posted it | lib/finding-reply-disposition.ts, evals/ai-review-control/outcomes.ts, evals/ai-review-control/outcomes-run.ts, evals/ai-review-control/README.md, test/finding-reply-disposition.test.ts, test/review-outcome-taxonomy.test.ts | — | — |
