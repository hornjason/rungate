/**
 * Bounding review rounds on an open pull request (#1168).
 *
 * `lib/security-verdict.ts` already decides all of this for rook inside a
 * ship run: `reReviewDecision` caps rounds and fails closed on an unreadable
 * budget, `reReviewScope` works out that a stale FAIL and a stale PASS need
 * different re-review scopes, and `reviewIsCurrent` clears a finding when a
 * later commit replaced the code it was about. None of it is reachable from
 * CI, because it governs a ship run and the swarm bypasses ship.js.
 *
 * **This module does not reimplement any of it.** Every decision below
 * delegates to that file. What is added here is the part that file has no
 * opinion about: where a round NUMBER comes from on a pull request, and what
 * the reviewer should be told once the budget is spent.
 *
 * ## The measurement this was built from
 *
 * Anthropic report that `git blame` over what their reviewer kept flagging on
 * later rounds showed ~59% of it was code already present at the first pass —
 * the reviewer was finding a few more OLD bugs each round, not new ones.
 *
 * Measured here on 2026-10-22 over all 524 `AI Review` runs this repository
 * has ever had: the findings adjudicator has only existed since #1013, so the
 * whole population of blocking findings is 8, across 6 branches, and exactly
 * **2** of them are round-2-or-later. Both cite a line that was present at
 * round 1:
 *
 *   * `rg/1175`, round 2 flagged `lib/bash-write-guard.ts:375`
 *     (`LINK_CREATION`). The byte-identical line was at `:318` at round 1.
 *   * `fix/1129`, round 2 flagged `lib/launch-base.ts:184`
 *     (`canonical === given`). `git diff` between the two reviewed commits
 *     reports the file UNCHANGED.
 *
 * 2 of 2 is 100% on a denominator of 2. It is consistent with their 59% and
 * it is not a replication of it, and this module does not claim one.
 *
 * ## What that measurement changed in the design
 *
 * **A finding fingerprint may not be keyed on a line number.** The first case
 * above moved 318 → 375 between rounds while staying byte-identical, so a
 * `file:line` key would have failed to suppress the one repeat we can
 * actually observe. `carryKey` therefore keys on the file, the normalised
 * TEXT of the cited line, and the normalised summary.
 *
 * **`git blame` is the wrong instrument for this question.** It attributed
 * the first case to a commit that is not an ancestor of the round-1 head (the
 * branch was rebased between rounds) and the second to the round-2 commit
 * itself (the round-2 commit is an amend of the round-1 one). Blame would
 * have scored BOTH of our stale findings as fresh. Content presence is the
 * reading; authorship is not.
 *
 * ## Why diff-scoping a later round is not safe on its own
 *
 * Anthropic ship diff-only re-review after the first few passes. Applied
 * directly here that is `46034035` — the `fail-open-security-gate` this
 * repository found and reverted — because a diff against the flagged commit
 * does not contain the flagged code, so a later round that reads only the
 * diff says nothing about a finding raised earlier. Theirs is safe because
 * their findings are inline comments that PERSIST on the pull request and
 * block merge until they are answered; ours is a check-run annotation that
 * the next run replaces wholesale, so a finding not re-raised simply
 * disappears and the check goes green.
 *
 * So for as long as nothing re-emitted them, `reviewScopeForRound` delegated
 * gate 2 to `reReviewScope` and no round was ever narrowed. **`carryForward`
 * is what makes a diff-scoped round honest**: the unresolved earlier findings
 * are re-emitted by the ADJUDICATOR rather than re-discovered by the
 * reviewer, so they are in the payload whether or not the diff contains the
 * lines they name.
 *
 * That is now a production path rather than a plan — the generated
 * `ai-review-carry` step restates this module's walker in bash and reported
 * `2 finding(s) ... unanswered at this commit` on run `40137812549` — so
 * #1600 narrows from the floor below, gated on the carry having actually been
 * READ with no blind spots. See `reviewScopeForRound`.
 */

import {
  RE_REVIEW,
  REVIEW_CURRENT,
  REVIEW_SCOPE_DIFF,
  REVIEW_SCOPE_FULL,
  SECURITY_REREVIEW_EXHAUSTED,
  reReviewDecision,
  type ReviewScope,
} from "./security-verdict.ts";
import { closesFence, fenceOpening, type FenceOpening } from "./markdown-fence.ts";

export { REVIEW_SCOPE_DIFF, REVIEW_SCOPE_FULL, type ReviewScope };

/**
 * How many review rounds a pull request gets before the reviewer is told to
 * stop listing defects and assess the approach instead.
 *
 * Three, which is the number Anthropic shipped. Re-derived against this
 * repository rather than adopted: over 294 merged pull requests that had an
 * `AI Review` run, 22 (7.5%) went past three rounds, 13 (4.4%) reached five
 * or more, and the mean was 1.738. So a cap of three leaves 92.5% of pull
 * requests untouched and still reaches every run that has actually gone long.
 */
export const AI_REVIEW_ROUND_CAP = 3;

/**
 * The round from which a re-review may be scoped to the diff.
 *
 * Anthropic's "after the first few passes". It is a FLOOR and not the
 * decision — `reviewScopeForRound` has a second gate below it.
 *
 * **Three, re-derived against this repository rather than inherited from the
 * cap it happens to equal (#1600).** Measured 2026-10-24 over the ai-review
 * ledgers of the 90 most recent pull requests, all 90 parseable. Counted in
 * DISTINCT ROUNDS and not in ledger entries — an entry is a run ATTEMPT and a
 * re-run appends another at the same round number (#1592). 202 entries
 * collapse to 161 distinct rounds here, 1.25x, which is the same direction and
 * near the 1.32x that measurement reports.
 *
 * | round | distinct rounds | share |
 * |---|---|---|
 * | 1 | 90 | 55.9% |
 * | 2 | 37 | 23.0% |
 * | 3 | 19 | 11.8% |
 * | 4 | 9 | 5.6% |
 * | 5 | 6 | 3.7% |
 *
 * The internal control on that reading: round 1 is 90, which is exactly the
 * number of pull requests, and every pull request that has a ledger has had a
 * first round. A round-1 count below the PR count would have meant the walk
 * was dropping entries.
 *
 * So the floor decides what share of rounds narrows: **>=2 is 44.1%, >=3 is
 * 21.1%, >=4 is 9.3%.** Three is taken because it leaves the first two rounds
 * of every pull request reading the whole branch. Round 2 is the round most
 * likely to reach a part of the branch round 1 never got to — the reviewer is
 * a sampled instrument, not an enumerated one, and two full draws is the
 * cheapest protection against that. A floor of 4 narrows 9.3% of rounds and
 * would be adoption on paper.
 *
 * **The cohort is right-censored**: an open pull request can still gain a
 * round, so the tail shares are a lower bound. That moves the >=3 share UP,
 * which is the direction that argues for this floor rather than against it.
 *
 * ## 21.1% is this FLOOR's reach. It is not CRC-N2's reach
 *
 * Every number above is gate 1 alone — the share of rounds at or past the
 * floor. A reader reaching this table reads it as what narrowing does, and
 * narrowing does far less, because the other gates then refuse most of what
 * the floor admits. Both numbers belong here or the docblock overstates the
 * change by an order of magnitude.
 *
 * Re-measured 2026-10-25 by walking **all 828 pull requests** over the
 * GraphQL API and replaying the decision per round against the ledger **as
 * the carry step would have read it at that round** — entries with
 * `round < r`, never the final ledger, which charges a round 3 for an entry
 * that arrived on round 4:
 *
 * | | rounds | share of all 333 |
 * |---|---|---|
 * | at or past the floor (gate 1 alone) | 115 | 34.5% |
 * | **narrow under every gate as built** | **12** | **3.6%** |
 * | would narrow with #1592 fixed | 20 | 6.0% |
 *
 * **3.6%, not 34.5%.** The subtraction is almost entirely gate 3: of the 115
 * at-floor rounds it refuses 96, truncation refuses 46 and the round-gap
 * refuses 15 (not exclusive). **8 of the refusals are #1592 and nothing
 * else** — `unmeasured_rounds` counts dead ENTRIES, and a re-run appends an
 * entry at the same round number, so a round whose first attempt wrote no
 * payload and whose second wrote a full one is unmeasured for ever. #1569 is
 * the clean instance: 5 rounds, every one readable on attempt 2, three dead
 * attempt-1 entries, refused on every round it will ever have. That unit was
 * a warning's wording until this constant started reading it.
 *
 * **This corpus is larger than the one the table above was taken on** (147
 * pull requests carrying a parseable ledger, 333 distinct rounds, against 90
 * and 161). The earlier walk enumerated fewer pull requests; this one took
 * every one of the 828 and carries two controls — **0** ledger comments that
 * failed to parse, and **0** pull requests with more than 100 comments, so
 * no ledger was missed behind a comment page. The floor's shares move with
 * it (>=3 is 34.5% here) and the floor does not: rounds 1 and 2 are still
 * 65.5% and still read the whole branch.
 *
 * It equals `AI_REVIEW_ROUND_CAP` and is deliberately a SEPARATE constant:
 * they answer different questions — one bounds how many rounds an author
 * gets, the other says when a round may read less — and binding them would
 * make lowering the cap silently narrow earlier.
 */
export const AI_REVIEW_DIFF_SCOPE_FROM_ROUND = 3;

/**
 * The carry reading that makes a narrowed round honest.
 *
 * Declared again here and in `lib/scaffold/ai-review-step.ts` as
 * `AI_REVIEW_CARRY_READ`, and bound by an agreement assertion rather than an
 * import, for the reason every other constant in this file is: that module is
 * copied into a `mkdtemp` by the mutation batteries, where a relative
 * specifier does not resolve and the mutant fails to LOAD — which reads as a
 * behavioural difference on every row (`.claude/rules/self-referential-tests.md`,
 * Tier 1).
 */
export const AI_REVIEW_CARRY_READ_STATE = "AI_REVIEW_CARRY_READ";

/**
 * The carry step's reading, reduced to the two fields the scope depends on.
 *
 * Both `unknown`, because they arrive as text off a file written by a bash
 * step on a runner. `unmeasuredRounds` is the carry's own word for "rounds
 * this pull request recorded whose findings list could not be read", and it
 * is `"unknown"` when even that count could not be established.
 */
export interface CarryScopeReading {
  state: unknown;
  unmeasuredRounds: unknown;
  /**
   * How many paths this pull request changed, as the changed-files step
   * recorded them. A narrowed round is an instruction to read THIS list, so
   * a list that could not be read or that is empty is a `diff` scope naming
   * nothing — the one failure in this subsystem strictly worse than reading
   * too much, because a compliant reviewer then reads nothing at all.
   */
  changedFileCount: unknown;
  /**
   * How many earlier rounds the ledger dropped, from its own `truncated`
   * key (#1405). A COUNT, not a flag — measured across the corpus on
   * 2026-10-24, every #1405-era ledger reads the number `0` and no ledger
   * has ever read a boolean.
   *
   * It is a SEPARATE reading from `unmeasuredRounds` and the distinction is
   * the whole of why this field exists: `unmeasuredRounds` counts recorded
   * rounds whose findings list could not be PARSED, so it is a statement
   * about what is in front of the reader. A truncated ledger's earlier
   * rounds are ABSENT — nothing to fail to parse — so every entry still
   * present reads fine, `unmeasuredRounds` is `0`, and a completeness gate
   * built on it alone narrows the scope over a hole it cannot see. That is
   * #1601's shape one level up, and it was found by review rather than by
   * this file's own tests.
   */
  truncatedRounds: unknown;
  /**
   * The ledger's recorded rounds STRICTLY BELOW this one: how many distinct
   * round numbers, and the highest of them.
   *
   * Two numbers because one cannot say what this gate needs: rounds 1, 2
   * and 5 before a snapshot at 6 has a highest of 5 and a count of 3, and
   * the hole at 3 and 4 is exactly the difference. Nothing is truncated and
   * nothing is unparseable, so neither reading above can see it.
   *
   * **Strictly below**, because a re-run appends another entry at the round
   * it is re-running (#1592). Counting the current round's own entry would
   * make the gate refuse every re-run for a reason that is not a hole.
   *
   * Measured: of 197 rounds at or past the floor across 144 ledgers, 14
   * carry a genuine gap — #1420 has no round 2, #1391 no round 1 — and 100
   * are clean. So this refuses something real and is not adoption on paper.
   */
  priorRounds: unknown;
  highestPriorRound: unknown;
}

/**
 * The round budget could not be read, so this job does not know which round
 * it is on.
 *
 * DECLARED ONCE, as an exported constant, for the reason
 * `SECURITY_REREVIEW_EXHAUSTED` is: a second spelling is a second refusal
 * path, reachable by code the first one's tests never visit.
 *
 * This is a REFUSAL and not a warning, and the reasoning is
 * `reReviewDecision`'s own — a budget nobody can read is not a budget with
 * room left in it. The specific fail-open it closes: an unreadable counter
 * makes round 12 indistinguishable from round 1, and reading it as round 1
 * resets the bound on every run, which is a cap that can never be reached.
 */
export const AI_REVIEW_ROUNDS_UNMEASURED = "AI_REVIEW_ROUNDS_UNMEASURED";

/** The review is within budget and reviews normally. */
export const AI_REVIEW_ROUND_OPEN = "AI_REVIEW_ROUND_OPEN";
/**
 * The budget is spent. The reviewer still speaks — see the at-cap arm of
 * `buildReviewPrompt` in lib/scaffold/ai-review-step.ts, the instruction's one
 * spelling (#1168) — it just stops enumerating defects and says something
 * about the approach.
 */
export const AI_REVIEW_ROUND_AT_CAP = "AI_REVIEW_ROUND_AT_CAP";

export type RoundDecision =
  | typeof AI_REVIEW_ROUND_OPEN
  | typeof AI_REVIEW_ROUND_AT_CAP
  | typeof AI_REVIEW_ROUNDS_UNMEASURED;

export interface RoundOutcome {
  /** Exactly one of the three verdicts above. */
  decision: RoundDecision;
  /** The round this run is, or null when it could not be read. */
  round: number | null;
  /** Why the run is not in the ordinary state. Null — and only null — when it is. */
  reason: string | null;
}

/**
 * A round number as it arrives from the workflow: a decimal string on stdout,
 * or nothing.
 *
 * FAILS CLOSED. Anything that is not a positive decimal integer is null, and
 * null is the refusal above. `Number()` is not used: it reads `""` as 0,
 * `" 2 "` as 2 and `0x3` as 3, and a counter that accepts three spellings of
 * a number accepts inputs nobody has decided about.
 *
 * Zero is refused along with the rest. A run that is happening is at least
 * round 1, so a counter reporting 0 has not counted this run — which is a
 * different defect from an unreadable one and not one to paper over by
 * adding one to it.
 */
export function readRoundNumber(v: unknown): number | null {
  if (typeof v === "number") {
    return Number.isInteger(v) && v >= 1 ? v : null;
  }
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (!/^[0-9]+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/**
 * Which state is this round in?
 *
 * The cap arithmetic is NOT done here. It is handed to `reReviewDecision`,
 * which already answers "is there a round left in this budget" and already
 * fails closed on an unreadable one — so the two cannot be changed apart, and
 * a mutation of its `spent < cap` is observable through this function. The
 * currency argument is the stale shape on purpose: a run that is reviewing is
 * by definition reviewing something a previous round did not clear, so the
 * only question left for that function is the budget one.
 *
 * `roundsSpent` is `round - 1` — the rounds that are already over. At round
 * 4 with a cap of 3 that is 3 of 3 and the budget is gone, which is what
 * makes round 4 the first capped round and rounds 1-3 the three the author
 * gets.
 */
export function roundOutcome(raw: unknown, cap: unknown = AI_REVIEW_ROUND_CAP): RoundOutcome {
  const round = readRoundNumber(raw);
  if (round === null) {
    return {
      decision: AI_REVIEW_ROUNDS_UNMEASURED,
      round: null,
      reason:
        `the review-round counter read ${describe(raw)}, which is not a round number — ` +
        `this job cannot tell a first review from a twelfth, so the round budget is ` +
        `unreadable and refusing is the only reading that is not a guess`,
    };
  }

  const stale = {
    current: false,
    reason: `this is review round ${round} on this pull request`,
  };
  const outcome = reReviewDecision(stale, round - 1, cap);

  if (outcome.decision === RE_REVIEW) {
    return { decision: AI_REVIEW_ROUND_OPEN, round, reason: null };
  }
  // REVIEW_CURRENT cannot be reached: the currency handed in is always stale.
  // Checked anyway rather than folded into the exhaustion branch, because the
  // two mean opposite things and a later change to the currency above would
  // otherwise report "nothing to review" as "out of rounds".
  if (outcome.decision === REVIEW_CURRENT) {
    return { decision: AI_REVIEW_ROUND_OPEN, round, reason: null };
  }
  return {
    decision: AI_REVIEW_ROUND_AT_CAP,
    round,
    reason: outcome.reason,
  };
}

/**
 * The scope the reviewer should read on this round.
 *
 * FOUR gates, and all four must open. Anything else is `REVIEW_SCOPE_FULL`.
 *
 *  1. the round number is readable, and is at or past the floor above;
 *  2. the carry reading is `READ` — the earlier rounds were actually read;
 *  3. no recorded round of this pull request had an unreadable findings list;
 *  4. the changed-file list was read and names at least one path.
 *
 * FAILS CLOSED TOWARD READING MORE, in every half. An unreadable round, an
 * unreadable carry, a carry that could not count its own blind spots: all
 * full reviews. A narrowed round is the only outcome that can lose a finding,
 * so it is the one that has to be earned.
 *
 * ## Why the held-verdict gate is gone, and what replaced it (#1600)
 *
 * This function used to delegate gate 2 to `reReviewScope`, which refuses to
 * diff-scope anything but a held PASS. That rule is #244's and it is right in
 * the context it was written for — a ship run, where a held FAIL names code
 * the diff does not contain, so a diff-scoped re-review says nothing about
 * it. `reReviewScope` still governs that path through `reReviewBaseFor` and
 * is unchanged.
 *
 * It is the wrong gate HERE, and not because the risk went away. There is no
 * held verdict on a CI round, so a conjunction including it could never open
 * and this function would be a decider that always answers FULL — a
 * configuration that reads like a decision, which is the shape this
 * repository keeps paying for.
 *
 * What makes a narrowed round honest is the thing #244 said was missing:
 * `carryForward` re-emits every earlier finding whose cited line still reads
 * as it did, **whether or not that line is in the diff**, and the prompt
 * requires the reviewer to check each one against the code. So the finding a
 * diff-scoped round would have lost is in the payload by construction. That
 * is the spec's own declared retirement condition for this deviation —
 * *"an adjudicator re-emits unresolved findings"* — and it fired in
 * production on run `40137812549`, which carried 2.
 *
 * Gate 3 is the part that keeps gate 2 from being a formality. `READ` with
 * `unmeasuredRounds > 0` means the carried set is a LOWER BOUND: some
 * recorded round's findings could not be read, so a live earlier finding may
 * be absent from the list. Narrowing on top of that is exactly the silent
 * loss the deviation existed to prevent, with the carry present and saying so
 * in a warning nobody is required to read. `"unknown"` — the carry could not
 * even count them — is refused with the rest.
 *
 * Gate 4 is the asymmetric one. Gates 1-3 fail toward a reviewer reading MORE
 * than it needed to, which costs turns. Gate 4 is the only one whose absence
 * fails the other way: `diff` is an instruction to read the changed files,
 * and a changed-file list that could not be produced — the step warns
 * `CHANGED_FILES_UNREADABLE` and writes nothing — leaves a compliant reviewer
 * with nothing to read at all. The prompt also tells the reviewer to fall
 * back to `full` in that case, and that is a second line of defence rather
 * than this one: a prompt is a request, and whether the reviewer honours one
 * is the thing this whole criterion cannot yet measure.
 *
 * ## What this function does NOT establish
 *
 * That the reviewer HONOURS the scope. This returns a word; whether a
 * narrowed round's reads were confined is a behaviour, measurable only from a
 * real run, and #1533 measured the reviewer reading whole files under a
 * prompt that told it to. Treat a `diff` here as a request, and see
 * `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` for why the observation is recorded
 * UNMEASURED rather than inferred from this value.
 */
export function reviewScopeForRound(rawRound: unknown, carry: unknown): ReviewScope {
  const round = readRoundNumber(rawRound);
  if (round === null || round < AI_REVIEW_DIFF_SCOPE_FROM_ROUND) return REVIEW_SCOPE_FULL;
  if (typeof carry !== "object" || carry === null || Array.isArray(carry)) return REVIEW_SCOPE_FULL;
  const c = carry as CarryScopeReading;
  if (c.state !== AI_REVIEW_CARRY_READ_STATE) return REVIEW_SCOPE_FULL;
  // Not `!= 0`, and not `Number(...)`: `""`, `" 0 "` and `"0x0"` all read as
  // zero through a coercion, and a blind-spot count nobody wrote is not a
  // count of zero. The carry writes a decimal integer or the word `unknown`.
  if (!isZeroCount(c.unmeasuredRounds)) return REVIEW_SCOPE_FULL;
  // A DIFFERENT question from the one above, and the reason is the whole of
  // this gate: `unmeasuredRounds` asks whether what is present parses.
  // `truncated` asks whether anything is missing. A ledger that dropped its
  // first four rounds parses perfectly, so the gate above reads `0` and
  // narrows the scope over history it cannot see.
  if (!isZeroCount(c.truncatedRounds)) return REVIEW_SCOPE_FULL;
  // And a hole needs neither truncation nor an unparseable round to exist:
  // rounds 1, 2 and 5 recorded before a snapshot at 6 is a gap that both
  // readings above call clean. The prior rounds must be exactly 1..round-1.
  const highest = readCount(c.highestPriorRound);
  const distinct = readCount(c.priorRounds);
  if (highest === null || distinct === null) return REVIEW_SCOPE_FULL;
  if (highest !== round - 1 || distinct !== highest) return REVIEW_SCOPE_FULL;
  if (!isPositiveCount(c.changedFileCount)) return REVIEW_SCOPE_FULL;
  return REVIEW_SCOPE_DIFF;
}

/**
 * A non-negative decimal integer, as a number or as the string a shell
 * emits — or `null` for anything that is not one.
 *
 * `null` rather than a sentinel number, because every caller above treats an
 * unreadable count as a refusal and a sentinel would have to be a value the
 * comparison could accidentally satisfy.
 */
function readCount(v: unknown): number | null {
  if (typeof v === "number") return Number.isInteger(v) && v >= 0 ? v : null;
  if (typeof v !== "string" || !/^[0-9]+$/.test(v)) return null;
  const n = Number.parseInt(v, 10);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Exactly zero, written as a number or as the decimal string a shell emits.
 *
 * Not `== 0` and not `Number(v) === 0`: `""`, `null`, `false`, `[]` and
 * `" 0 "` all read as zero through a coercion, and a count nobody wrote is
 * not a count of none. `"unknown"` — the carry's own word for a blind-spot
 * count it could not establish — fails here, which is the point.
 */
function isZeroCount(v: unknown): boolean {
  if (typeof v === "number") return Number.isInteger(v) && v === 0;
  return v === "0";
}

/** A decimal integer of at least one, as a number or as a shell's string. */
function isPositiveCount(v: unknown): boolean {
  if (typeof v === "number") return Number.isInteger(v) && v >= 1;
  if (typeof v !== "string" || !/^[0-9]+$/.test(v)) return false;
  const n = Number.parseInt(v, 10);
  return Number.isSafeInteger(n) && n >= 1;
}

/** A finding as the payload contract spells it (`AI_REVIEW_FINDING_FIELDS`). */
export interface ReviewFinding {
  severity?: unknown;
  file?: unknown;
  line?: unknown;
  summary?: unknown;
  failure_scenario?: unknown;
  [k: string]: unknown;
}

/**
 * Collapse the incidental differences between two spellings of one sentence.
 *
 * Case and whitespace only. Not punctuation, and not stemming: two findings
 * that differ in a word are two findings, and a key that erases the
 * difference suppresses a real one.
 *
 * **The case fold is ASCII-only on purpose, and `.toLowerCase()` is wrong
 * here.** This is one half of a pair: the generated jq re-derives the same key
 * from a thread body with its own `norm`, which folds case with
 * `ascii_downcase`. jq exposes no Unicode-aware downcase to match — its
 * `builtins` carry `ascii_downcase` and `ascii_upcase` and nothing else — so
 * the agreement can only be bought on this side. `.toLowerCase()` is
 * Unicode-aware, so it folded `É` to `é` where jq left it alone, the two
 * engines keyed one thread two ways, and a thread a human had resolved could
 * never answer its finding. `test/ai-review-carry-forward.test.ts` (AC-C9)
 * drives both engines and holds them to the same verdict.
 *
 * The whitespace half needs no such care: jq's `[[:space:]]+` and JS's `\s+`
 * were measured to agree on NBSP, U+2028 and U+3000.
 */
function normalise(v: unknown): string {
  return typeof v === "string"
    ? v.trim().replace(/[A-Z]/g, c => c.toLowerCase()).replace(/\s+/g, " ")
    : "";
}

/**
 * The identity of a finding, for deciding whether it has already been raised.
 *
 * @identity file+text+summary — `file`, the TEXT of the cited line (falling
 * back to the line NUMBER when the text is not known), and `summary`.
 * Partial: `null` for a finding it cannot key.
 *
 * **This is the PERSISTENCE key** — "is the thing this round raised the thing
 * the last round raised". It is the one the ledger's anchors are recorded
 * under ({@link AI_REVIEW_LEDGER_IDENTITY}) and the one that can refuse.
 *
 * Its sibling is `advisoryKey` in `lib/scaffold/ai-review-findings.ts`, which
 * is the ADJUDICATION key — "has this advisory already been counted on this
 * run" — over `file`+`summary` only, total, never `null`. The two were both
 * called `findingKey` until #1398 and they are deliberately different: a
 * line anchor here is what makes a re-summary of one file two findings
 * rather than one, and a line anchor THERE would split a single finding in
 * two across a reformat. Neither rule can quietly become the other —
 * measured, and both unification mutants are caught — but a call site could
 * not tell which question it was asking while they shared a name.
 *
 * `file` + the TEXT of the cited line + `summary`. **Not the line number**,
 * and that is the measured part rather than a preference: the one repeat this
 * repository can actually show moved from `:318` to `:375` between rounds
 * while staying byte-identical, so a `file:line` key would have let it
 * through. See this module's header.
 *
 * `lineText` is the content at the cited line, supplied by the caller because
 * only the caller has the checkout. Absent or empty, the key falls back to
 * the line NUMBER — which is weaker, and is the honest answer when the line
 * cannot be read: a key that pretends to content it never saw would suppress
 * on a collision of empty strings, and that suppresses everything.
 *
 * Returns null for a finding with no `file` and no `summary`. There is
 * nothing to compare such a finding against, and giving it a key would make
 * every one of them a repeat of the first.
 */
export function carryKey(finding: unknown, lineText?: unknown): string | null {
  if (typeof finding !== "object" || finding === null || Array.isArray(finding)) return null;
  const f = finding as ReviewFinding;
  const file = normalise(f.file);
  const summary = normalise(f.summary);
  if (!file && !summary) return null;
  const text = normalise(lineText);
  const anchor = text !== ""
    ? `t:${text}`
    : `n:${typeof f.line === "number" && Number.isInteger(f.line) ? f.line : ""}`;
  return `${file}\u0000${anchor}\u0000${summary}`;
}

/**
 * THE SAME KEY WITH THE WORDING DROPPED — `file \0 t:<text>` (#1168).
 *
 * @identity file+text — `file` and the TEXT of the cited line, and nothing
 * else. It answers a THIRD question, which is why it has a third name: not
 * *is this the same finding* (`carryKey`, which adds the summary) and not
 * *is this worth adjudicating* (`advisoryKey`), but **is this the same PLACE
 * an earlier round already objected to**. It is derived from a `carryKey`
 * string rather than from a finding, so the two cannot drift apart: there is
 * no second parse of a finding here to disagree with the first.
 *
 * `carryKey` ends in the summary, and `suppressRepeats`' docblock below
 * states what that buys: *a finding whose summary changed is not [a repeat]*.
 * That was a deliberate trade — protect a genuinely different finding that
 * happens to sit at a line an earlier round cited — and the measurement says
 * it costs everything to buy nothing.
 *
 * Read on the last 25 merged pull requests of this repository, 25 round-2+
 * findings: **0 repeats the full key could see, and 8 real ones**. Every one
 * of the eight was the same defect restated in different words, every one
 * confirmed by reading the pair, and **zero** were the case the summary
 * component protects. The reviewer rewords on essentially every re-raise, so
 * the population the full key can match is empty by construction — the `0` is
 * the shape of the key, not the state of the repo.
 *
 * ## Only a TEXT anchor, and that is the whole safety argument
 *
 * `carryKey` falls back to `n:<line>` when the caller could not read the
 * line. Two unrelated findings at line 4 of one file share that namespace and
 * nothing else, so matching on it would suppress across completely different
 * defects. This returns `null` for `n:` and the caller suppresses nothing —
 * which also keeps the asymmetry `checkoutLineText`'s docblock describes from
 * turning into over-suppression when a checkout cannot be read.
 *
 * ## A TEXT anchor is not automatically a DISTINCTIVE one
 *
 * A line reading `}` or `return null;` keys the same anchor wherever it
 * recurs in its file, so two findings at two different occurrences collide
 * here and this cannot tell them apart. That screen is the CALLER's, not
 * this function's — it needs the file, and this takes a string. See
 * `checkoutLineReader` and the uniqueness condition in
 * `lib/ai-review-suppression.ts`.
 *
 * Measured on the same 25 pull requests, 60 findings carrying a text anchor:
 * **5 — 8.3% — cite a line whose text recurs in its own file.** A minimum
 * anchor LENGTH does not separate them and was the fix not taken: four of the
 * five normalise to over twenty characters and one to forty-five
 * (`for (const t of tokenize(heredocView(cmd))) {`). Counting occurrences is
 * the only screen the reading supports.
 *
 * ## The direction this is allowed to be wrong in has CHANGED, deliberately
 *
 * Everything else here errs toward reporting a repeat twice. This errs toward
 * calling two differently-worded findings one finding, which can be wrong,
 * which is why the caller must report a DIFFERENT reason for it: a reader has
 * to be able to tell a verbatim re-post from a judgement. The judgement is
 * the only one of the two that can be appealed.
 *
 * Exported and total so there is one binding to mutate, and so the battery
 * can drive it without a thread list.
 */
export function anchorOnlyKey(key: string | null): string | null {
  if (typeof key !== "string") return null;
  const parts = key.split("\u0000");
  if (parts.length !== 3) return null;
  const [file, anchor] = parts as [string, string, string];
  if (!anchor.startsWith("t:") || anchor === "t:") return null;
  if (file === "") return null;
  return `${file}\u0000${anchor}`;
}

/**
 * The normalised TEXT out of an anchor key, so the distinctiveness screen
 * counts occurrences of the same string the key was built from (#1861).
 *
 * Not an identity and never used as one — it returns a component, and that
 * is why it is not named `…Key`. It exists so the caller does not re-derive
 * the text from the finding: a second derivation is a second decider, and the
 * two would agree until one of them was mutated, at which point the other
 * holds every case up. `null` for anything `anchorOnlyKey` would reject.
 */
export function anchorTextOf(anchorKey: string | null): string | null {
  if (typeof anchorKey !== "string") return null;
  const parts = anchorKey.split("\u0000");
  if (parts.length !== 2) return null;
  const anchor = parts[1] as string;
  if (!anchor.startsWith("t:") || anchor === "t:") return null;
  return anchor.slice(2);
}

/**
 * The normalisation `carryKey` applies to a cited line, exported so a reader
 * counting occurrences of that line compares like with like. One binding; a
 * private copy in the reader would be the two-deciders fault again.
 */
export function normaliseLineText(v: unknown): string {
  return normalise(v);
}

/**
 * CRC-N8 (ADR-048): a thread an earlier round opened, as the carry step's
 * list holds it. `keys` are the finding keys its first comment carries
 * (`threadKeysFrom`), `replies` the bodies of the comments after it.
 */
export interface HeldThread {
  id: string;
  keys: string[];
  replies: string[];
}

/**
 * The marker a repeat reply opens with. It carries the head, the round and
 * the finding keys the reply answered, so a rerun is recognised per finding
 * and the next round is read from the marker, never counted from replies. It is not the finding
 * key marker, so `threadKeysFrom` never reads a reply as a finding.
 */
export const REPEAT_REPLY_MARKER = "rungate:repeat-finding:v1";

/**
 * The thread that already holds the place `key` names, or `null` (CRC-N8).
 *
 * A place is the file and the TEXT of the cited line, whatever the reviewer's
 * wording: `anchorOnlyKey`, the one reading of it. An exact key match needs
 * nothing more, because the wording agrees too. A match on the anchor alone is
 * a judgement, so it also needs `unique` to say the line text names one line of
 * its file: a `}` recurs, and a finding at a second `}` is not a repeat of the
 * first. No key, or a key with no text anchor, is held by nothing.
 */
export function heldThreadFor(
  key: string | null,
  held: readonly HeldThread[],
  unique: () => boolean,
): HeldThread | null {
  if (key === null) return null;
  const exact = held.find(t => t.keys.includes(key));
  if (exact !== undefined) return exact;
  const anchor = anchorOnlyKey(key);
  if (anchor === null) return null;
  const thread = held.find(t => t.keys.some(k => anchorOnlyKey(k) === anchor));
  return thread !== undefined && unique() ? thread : null;
}

/** One repeat reply's marker, as `repeatReply` writes it (CRC-N8). */
interface RepeatMarker {
  head: string;
  round: number | null;
  keys: string[];
}

/**
 * The markers the thread's replies carry. The marker is the record: the head
 * and round the reply was written at and the finding keys it answered (base64,
 * as a key holds NUL). Nothing is inferred from how many replies there are or
 * from what they say. A marker that does not parse is not read as one.
 */
function repeatMarkers(thread: HeldThread): RepeatMarker[] {
  const opener = `<!-- ${REPEAT_REPLY_MARKER} `;
  const out: RepeatMarker[] = [];
  for (const body of thread.replies) {
    const at = body.indexOf(opener);
    if (at === -1) continue;
    const rest = body.slice(at + opener.length);
    const end = rest.indexOf(" -->");
    if (end <= 0) continue;
    const attrs = new Map<string, string>();
    for (const part of rest.slice(0, end).split(" ")) {
      const eq = part.indexOf("=");
      if (eq > 0) attrs.set(part.slice(0, eq), part.slice(eq + 1));
    }
    const head = attrs.get("head");
    if (head === undefined || head === "") continue;
    const round = Number(attrs.get("round"));
    const keys = (attrs.get("keys") ?? "")
      .split(",")
      .filter(k => k !== "")
      .map(k => Buffer.from(k, "base64").toString("utf8"));
    out.push({ head, round: Number.isInteger(round) && round >= 2 ? round : null, keys });
  }
  return out;
}

/**
 * #4589: the finding keys the repeat-finding replies among `replies` record. `all` is every key any marker
 * names; `latest` is the keys of the marker with the greatest round (a marker with no round counts as its
 * position plus two, as `repeatReply` reads it): the round the thread was last raised in again. The caller
 * decides whose replies to pass, so only the pipeline account's are read.
 */
export function repeatKeysFromReplies(replies: readonly string[]): { all: string[]; latest: string[]; latestRound: number | null } {
  const markers = repeatMarkers({ id: "", keys: [], replies: [...replies] });
  const rounds = markers.map((m, i) => m.round ?? i + 2);
  const top = rounds.length === 0 ? null : Math.max(...rounds);
  const all = [...new Set(markers.flatMap(m => m.keys))];
  const latest = [...new Set(markers.filter((_, i) => rounds[i] === top).flatMap(m => m.keys))];
  return { all, latest, latestRound: top };
}

/**
 * What a repeat says on its thread. The marker it writes records the head, the
 * round and the keys of the findings it names, and `pending` is decided per
 * finding key against the markers already on the thread, never per head: a
 * second finding at a place whose earlier reply did not name it is still owed
 * its own reply. The thread's own post is round 1; a reply at a head that
 * already has one keeps that round, and a new head is the greatest recorded
 * round plus one. `body` is null when every finding is already answered at
 * this head, which is a rerun of the same job and must say nothing twice.
 */
export function repeatReply(
  thread: HeldThread,
  head: string,
  findings: readonly { key: string; severity?: string; summary: string }[],
): { round: number; pending: readonly { key: string; severity?: string; summary: string }[]; body: string | null } {
  const markers = repeatMarkers(thread);
  const answered = new Set(markers.filter(m => m.head === head).flatMap(m => m.keys));
  const pending = findings.filter(f => !answered.has(f.key));
  const here = markers.find(m => m.head === head && m.round !== null);
  const recorded = markers.map((m, i) => m.round ?? i + 2);
  const round = here?.round ?? (recorded.length === 0 ? 2 : Math.max(...recorded) + 1);
  if (pending.length === 0) return { round, pending, body: null };
  const shown = (t: string): string => t.split("<!--").join("&lt;!--");
  const lines = pending.map(f => `- ${f.severity === undefined ? "" : `**${shown(f.severity)}** — `}${shown(f.summary)}`);
  const keys = pending.map(f => Buffer.from(f.key, "utf8").toString("base64")).join(",");
  const body =
    `<!-- ${REPEAT_REPLY_MARKER} head=${head} round=${round} keys=${keys} -->\n` +
    `Raised again in review round ${round} at head \`${head.slice(0, 7)}\`, at the line this thread holds:\n\n` +
    lines.join("\n");
  return { round, pending, body };
}

export interface SuppressionReading {
  /** Findings this round may report. */
  kept: ReviewFinding[];
  /** Findings dropped because an earlier round already raised them. */
  suppressed: ReviewFinding[];
  /** One line per suppressed finding, for the annotation. */
  reasons: string[];
}

/**
 * Drop findings an earlier round already raised.
 *
 * Keyed by `carryKey`, so a finding whose line number moved is still a
 * repeat and a finding whose summary changed is not.
 *
 * **Within this round too.** A reviewer that lists the same defect twice in
 * one payload is the same waste as one that lists it on two rounds, and the
 * first occurrence is kept. An unkeyable finding (no file, no summary) is
 * always kept: it cannot be shown to be a repeat, and the direction this is
 * allowed to be wrong in is toward reporting.
 *
 * `priorKeys` is what earlier rounds raised. It is a parameter rather than
 * something read here, because only the caller can reach the pull request's
 * history, and a function that fetches its own evidence cannot be given a
 * negative control.
 */
export function suppressRepeats(
  fresh: unknown,
  priorKeys: Iterable<string>,
  lineTextFor?: (f: ReviewFinding) => string | undefined,
): SuppressionReading {
  const seen = new Set<string>(priorKeys);
  const kept: ReviewFinding[] = [];
  const suppressed: ReviewFinding[] = [];
  const reasons: string[] = [];
  const list = Array.isArray(fresh) ? fresh : [];

  for (const raw of list) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      kept.push(raw as ReviewFinding);
      continue;
    }
    const f = raw as ReviewFinding;
    const key = carryKey(f, lineTextFor?.(f));
    if (key === null || !seen.has(key)) {
      if (key !== null) seen.add(key);
      kept.push(f);
      continue;
    }
    suppressed.push(f);
    reasons.push(
      `${String(f.file ?? "(no file)")}: ${String(f.summary ?? "(no summary)")} — already ` +
        `raised on an earlier round of this pull request, so it is not raised again`,
    );
  }

  return { kept, suppressed, reasons };
}

/**
 * Which of an earlier round's findings are still unresolved at this commit?
 *
 * This is what makes a diff-scoped round honest. A diff-scoped reviewer never
 * reads the code an earlier finding was about, so if the adjudicator does not
 * re-emit the unresolved ones the finding vanishes and the check goes green —
 * `46034035` arriving by a different door.
 *
 * A finding is RESOLVED when the line it names is no longer the line it named:
 * `currentLineText` differs from the text recorded with the finding. It is
 * UNRESOLVED when the text is unchanged. When the text cannot be read at all
 * it is UNRESOLVED, because a finding nobody could check is not a finding
 * anybody cleared — the direction `reviewIsCurrent` also fails in.
 *
 * **It is a CONTENT comparison and not `reviewIsCurrent`, deliberately.**
 * That function compares two commit SHAs, which is the right reading for "is
 * this whole review still about this branch" and the wrong one for "is this
 * one finding still true". Measured on this repository's own two multi-round
 * cases: on `rg/1175` the branch was rebased between rounds, so the commit
 * that introduced the flagged line is not an ancestor of the round-1 head
 * even though the line is byte-identical in it; on `fix/1129` the round-2
 * commit is an amend of the round-1 one, so blame attributes a line to it
 * that it did not touch. Both findings were stale and a SHA or ancestry
 * reading calls both of them fresh. Content is the only reading that was
 * right on both.
 */
export interface CarriedFinding {
  finding: ReviewFinding;
  /** The text at the cited line when the finding was raised. */
  recordedText?: string;
}

export function carryForward(
  prior: readonly CarriedFinding[],
  currentLineText: (f: ReviewFinding) => string | undefined,
  /**
   * #4494: whether a finding's FILE has left the pull request — absent from
   * the checkout and not named by the changed-file list. Only a `true` drops
   * it. Absent, or answering anything else, is today's behaviour: a reading
   * nobody took carries, so every undecidable case (no list, an unsafe path, a
   * deletion the pull request still makes) must answer `false`. So must a
   * finding whose recorded text is still live in another file (#4576: moved into
   * a file the pull request adds, or renamed by the base branch).
   */
  leftPullRequest?: (f: ReviewFinding) => boolean,
): ReviewFinding[] {
  const out: ReviewFinding[] = [];
  for (const entry of prior) {
    // Its subject is not in the change, so there is nothing for the author to
    // change and nothing the reviewer can check.
    // A text that was never recorded, or is blank, gives nothing to follow if
    // the text moved, so the finding is undecidable and CARRIES (#4576).
    if (
      typeof entry.recordedText === "string" &&
      entry.recordedText.trim() !== "" &&
      leftPullRequest?.(entry.finding) === true
    ) {
      continue;
    }
    // NOTHING WAS RECORDED, so resolution is UNDECIDABLE — carry it.
    //
    // This branch is the whole of the reading half's first defect. Without
    // it, `normalise(undefined)` is `""`, which differs from any real line,
    // so a finding whose text was never recorded is read as RESOLVED and
    // dropped — silently, every time. Measured against the ledger #1319
    // actually writes, which recorded `{severity, file, line, summary}` and
    // no text: one finding in, zero carried out. An absent reading is not a
    // reading that cleared, and this is the same refusal `roundOutcome`
    // makes about an unreadable budget.
    if (typeof entry.recordedText !== "string") {
      out.push(entry.finding);
      continue;
    }
    const now = currentLineText(entry.finding);
    if (typeof now !== "string") {
      out.push(entry.finding);
      continue;
    }
    if (normalise(now) !== normalise(entry.recordedText)) continue;
    out.push(entry.finding);
  }
  return out;
}

/* ──────────────── the same question, asked of the review threads ──────────
 *
 * `carryForward` above decides "is this finding still live" by comparing the
 * TEXT at its cited line against the text recorded when it was raised. That
 * is a heuristic over a moving document and #1601 is what it costs when it is
 * wrong: a required check reported CLEAN over a live blocker for two rounds,
 * because unrelated edits shifted the file and every finding read as
 * resolved.
 *
 * A review thread answers the same question authoritatively. `isResolved` is
 * a thing a PERSON did, on the finding itself, and no edit elsewhere in the
 * file can forge it. #1618 is what makes the match possible at all: a posted
 * thread now carries, base64 in an HTML comment, the key the finding was
 * raised under.
 *
 * ## The two readings disagree, and the disagreement is the point
 *
 * Text-resolution says "the code moved". Thread-resolution says "a human
 * accepted the answer". Only the second is a decision. The first is the one
 * that re-raised one observation on #1614 twelve times across fifteen rounds,
 * because the line numbers moved under it each round while the finding did
 * not.
 */

/** One review thread, reduced to the two facts the decision needs. */
export interface CarryThread {
  /** The finding key the thread was posted under, per `threadKeyFrom`. */
  key: string;
  isResolved: boolean;
}

/**
 * What was learned about the pull request's review threads.
 *
 * **Evidence is a PARAMETER, never fetched in here.** The decision has to be
 * runnable against a reading that is empty, a reading that is wrong, and a
 * reading that could not be taken — and a function that fetches its own
 * evidence can only ever be tested against whatever the network returned.
 */
export type ThreadReading =
  | { status: "MEASURED"; threads: readonly CarryThread[] }
  | { status: "UNMEASURED"; reason: string };

/**
 * Carry forward every prior finding no review thread shows was ANSWERED.
 *
 * @returns `carried` — the findings still live — and `unmeasured`, the reason
 * the thread list could not be read, or `null` when it was read. The two are
 * reported separately on purpose: an empty `carried` after a failed fetch and
 * an empty `carried` after a clean read are the same list and completely
 * different facts.
 *
 * ## Every undecidable case CARRIES
 *
 * An unreadable thread list, a finding this caller cannot key, and a key no
 * thread holds all carry. Re-raising something already dealt with is loud,
 * cheap and self-correcting. Dropping a live finding is silent and permanent.
 *
 * ## A finding with any OPEN thread is unanswered
 *
 * Not "the first thread found", and not "any resolved thread". One
 * observation produced twelve threads on #1614, so a reader that stops at the
 * first key match answers a live finding by coincidence of the API's
 * ordering. Every thread carrying the key must be resolved before the finding
 * is.
 */
export function carryForwardFromThreads(
  prior: readonly CarriedFinding[],
  reading: ThreadReading,
  keyFor: (f: ReviewFinding) => string | null,
): { carried: ReviewFinding[]; unmeasured: string | null } {
  if (reading.status !== "MEASURED") {
    return { carried: prior.map(e => e.finding), unmeasured: reading.reason };
  }

  // Fold the threads into one verdict per key BEFORE deciding anything, so
  // the decision cannot depend on where a key's threads sat in the list.
  const allResolved = new Map<string, boolean>();
  for (const t of reading.threads) {
    allResolved.set(t.key, (allResolved.get(t.key) ?? true) && t.isResolved === true);
  }
  // The empty key is refused on the FINDING side only, below, and once. It
  // was refused here too until a battery showed neither guard alone could be
  // made to fail: two deciders answering one question are behaviourally one,
  // and no test can say which of them is live
  // (`.claude/rules/checks-must-be-able-to-fail.md`). The surviving one is
  // the stronger — it also refuses the `null` that `keyFor` returns, which a
  // guard over `t.key` cannot see.

  // ONE decider, and `!== true` is the whole of it. An unkeyable finding, a
  // key no thread holds, and a key whose threads are not all resolved are
  // three different reasons and one outcome, and they share a line so that a
  // mutation of it moves all three. Spelling them as three branches would be
  // three deciders agreeing — no behavioural test could tell which was live,
  // and two of them would be dead (`.claude/rules/checks-must-be-able-to-fail.md`).
  const carried: ReviewFinding[] = [];
  for (const entry of prior) {
    const key = keyFor(entry.finding);
    const answered = typeof key === "string" && key !== "" && allResolved.get(key) === true;
    if (!answered) carried.push(entry.finding);
  }
  return { carried, unmeasured: null };
}

/* ───────────────── reading the ledger a previous round wrote ──────────────
 *
 * `lib/scaffold/ai-review-step.ts` upserts ONE comment per pull request
 * holding one JSON entry per review round (#1319). Everything above this line
 * takes the prior rounds as a parameter, deliberately — a function that
 * fetches its own evidence cannot be given a negative control. This is the
 * part that turns that comment into the parameter.
 *
 * The two properties it exists to hold, both of which are easy to lose:
 *
 *  1. **Identity is stated, not assumed.** The ledger stamps the rule its
 *     anchors were recorded under. A reader that meets a rule it does not
 *     know refuses to form keys rather than keying under its own — because
 *     keying under the wrong rule does not fail, it silently compares two
 *     different things and suppresses live findings.
 *
 *  2. **"Nothing recorded" and "could not read what was recorded" are
 *     different facts.** `lib/config-loader.ts` makes the same distinction
 *     about an absent config versus a corrupt one, for the same reason: both
 *     yield nothing, and only one of them is a reading. Here the type carries
 *     it — an unmeasured reading does not HAVE a `keys` field, so a caller
 *     cannot reach for one without narrowing the status first.
 *
 * These four constants are declared again in `lib/scaffold/ai-review-step.ts`
 * and must agree. They are not imported from there, and that file must not
 * import this one: the mutation batteries build a mutant by copying that file
 * alone into a scratch directory, so a relative import added to it resolves
 * to nothing and the mutant fails to LOAD — which reads as a behavioural
 * difference on every row (`.claude/rules/self-referential-tests.md`, Tier 1).
 * `test/ai-review-ledger-read.test.ts` AC-R6 binds all four instead.
 */

/**
 * The identity rule the ledger's recorded anchors were formed under.
 *
 * Versioned in the string itself. A reader meeting an identity it does not
 * recognise carries the findings and declines to key them, so changing the
 * rule is a safe, one-sided operation: old rounds stop suppressing, and
 * nothing silently compares an old anchor against a new rule.
 */
export const AI_REVIEW_LEDGER_IDENTITY = "file+text+summary@v1";

/** The HTML comment that identifies the ledger comment. */
export const AI_REVIEW_LEDGER_COMMENT_MARKER = "<!-- rungate:ai-review-ledger:v1 -->";

/** The key the per-round findings array is recorded under. */
export const AI_REVIEW_LEDGER_FINDINGS_KEY = "findings";

/**
 * The key the round array hangs off in the windowed ledger shape.
 *
 * The ledger's JSON block was originally the array itself. That shape has no
 * position to say anything ABOUT the array, which is #1405: a ledger holding
 * twelve rounds because twelve is all there have been, and a ledger holding
 * twelve because it evicted eight, are byte-identical. The eviction is
 * announced in a warning annotation that lives in the job log and expires.
 */
export const AI_REVIEW_LEDGER_ROUNDS_KEY = "rounds";

/** The key holding how many rounds the window has dropped off the front. */
export const AI_REVIEW_LEDGER_TRUNCATED_KEY = "truncated";

/**
 * The key holding a slim record of each round the round cap evicted (#4676).
 * It sits BESIDE `rounds`, never inside it: a reader of `rounds` must not be
 * able to mistake a slim entry for a round. `readLedger` exposes it read-only
 * as `evicted` and no other reader looks at it.
 */
export const AI_REVIEW_LEDGER_EVICTED_KEY = "evicted";

/** The key holding the text at the cited line when the finding was raised. */
export const AI_REVIEW_LEDGER_FINDING_TEXT = "text";

/**
 * The key holding how many turns the reviewer spent on this round (#1380).
 *
 * #1380 measured 3 of 3 observable same-tree re-runs producing a DIFFERENT
 * verdict, the strongest being merge commit `99d50fc` at round 5 both times,
 * BLOCKED then CLEAN, at 51 turns and 52 against a cap of 80. The turn count
 * is the only candidate mechanism anyone has for that, and it is the one
 * thing about a round that nothing recorded.
 *
 * Mining the history cannot settle it: at the pre-#1198 26% payload rate,
 * n=20 readable same-tree pairs needs ~290 re-runs and 28 exist. So the
 * number has to be captured going forward or not at all, and this is the
 * position that already records `sha`, `run`, `attempt`, `round` and
 * `identity` per entry.
 */
export const AI_REVIEW_LEDGER_TURNS_KEY = "turns";

/**
 * The key holding the commit the reviewer actually read (#1380).
 *
 * NOT the same fact as `sha`, and that is the whole reason it exists. `sha`
 * is `github.event.pull_request.head.sha`; the review ran over whatever
 * `actions/checkout` put in the tree, which on a `pull_request` event is the
 * MERGE commit — head merged into the base as it stood when the run started.
 *
 * So two rounds sharing a `sha` are not two rounds over one tree: the base
 * moves without the head moving, and the reviewer sees different bytes. A
 * same-tree pair is two rounds sharing THIS field, and #1380's whole
 * conditioning caveat — 28 same-tree pairs, 3 readable — was derived from
 * merge commits off the Actions API because the ledger could not answer it.
 */
export const AI_REVIEW_LEDGER_MERGE_KEY = "merge";

/**
 * The ledger entry's list of `AI Review` run ids that were NOT reviewed again
 * because the pull request's diff was unchanged since that round (#3585). The
 * skip step writes each id onto the round it repeats, so this list says which
 * runs (and so which heads) a round covers. Spelled as a literal here, as
 * `AI_REVIEW_LEDGER_MERGE_KEY` is, and bound to
 * `AI_REVIEW_LEDGER_UNCHANGED_FIELD` in `lib/scaffold/ai-review-step.ts` by an
 * agreement test (#3796).
 */
export const AI_REVIEW_LEDGER_UNCHANGED_KEY = "unchanged";

/**
 * The key holding the published rungate version the round ran under (#3133).
 *
 * The job runs `bunx rungate@<pin>`, so `lib/` reaches the reviewer only at a
 * release while the workflow is live on merge. `merge` attributes the workflow;
 * this attributes the published `lib/` that ran with it. Three states: no key
 * is a round written before #3133, `null` a step handed no version, a string
 * the version. Declared in `lib/scaffold/ai-review-step.ts` as
 * `AI_REVIEW_LEDGER_VERSION_FIELD` and bound by a test, not an import, for the
 * reason `AI_REVIEW_LEDGER_VERDICT_KEY` gives.
 */
export const AI_REVIEW_LEDGER_VERSION_KEY = "version";

/**
 * The key holding the verdict WORD the reviewer wrote beside its findings
 * (#1511).
 *
 * Not an adjudicated outcome and not derivable from `findings`. The payload
 * contract asks the reviewer for a word, `lib/scaffold/ai-review-findings.ts`
 * compares it to what the severities say, and a disagreement is a
 * CONTRADICTION — #1178's shape, measured at roughly a third of runs. A
 * reader handed findings alone can compute what the word SHOULD have been
 * and cannot recover what it WAS, so the contradiction is unobservable
 * through a ledger that does not record it.
 *
 * Which is what the ledger did until #1511, and why
 * `evals/ai-review-control/` could reach `QUIET`, `FIRED` and `MISSED` and
 * never `DETECTED`: every captured round scored `VERDICT_ABSENT`.
 *
 * Declared here and in `lib/scaffold/ai-review-step.ts` as
 * `AI_REVIEW_VERDICT_KEY`, bound by `AC-R6` in
 * `test/ai-review-ledger-read.test.ts` rather than by an import, because
 * that module must stay import-free — the mutation batteries copy it into a
 * temp directory where no relative specifier resolves.
 */
export const AI_REVIEW_LEDGER_VERDICT_KEY = "verdict";

/**
 * The key marking a round entry whose findings' remedies the ledger writer
 * removed to fit GitHub's comment limit (#3215).
 *
 * Before #4652 the writer removed every `remedy` before it evicted any round, and
 * marked each entry it stripped with `true`; no writer sets it now. A reader that drops the marker hands on
 * a round that looks as if its reviewer offered no remedy, when whether one
 * was offered cannot be read. Declared in `lib/scaffold/ai-review-step.ts` as
 * `AI_REVIEW_LEDGER_REMEDIES_DROPPED_FIELD` and bound by a test in
 * `test/review-control-capture.test.ts`, not an import, for the reason
 * `AI_REVIEW_LEDGER_VERDICT_KEY` gives.
 */
export const AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY = "remedies_dropped";

/**
 * The key a CAPTURED payload carries when the ledger round it was lifted from
 * cannot be shown to have recorded remedies (#3262): `LedgerRound`'s
 * `remediesRecorded` is false.
 *
 * Not a ledger key. No writer writes it: `evals/ai-review-control/capture.ts`
 * writes it into the payload, as `true` and nothing else, and the negative
 * control reads it. It exists because a reviewer's own payload may leave
 * `remedy` out on purpose ("no remedy offered"), so an absent remedy reads
 * `NONE` unless something outside the finding says the absence means "never
 * recorded". A round written before the writer projected `remedy` is that
 * case, and the round, not the finding, is what can say so.
 */
export const AI_REVIEW_REMEDIES_NOT_RECORDED_KEY = "remedies_not_recorded";

/** The round predates #1511. Nobody tried to record a verdict word. */
export const AI_REVIEW_VERDICT_NOT_RECORDED = "AI_REVIEW_VERDICT_NOT_RECORDED";

/** The round tried to record a verdict word and found none to record. */
export const AI_REVIEW_VERDICT_UNREADABLE = "AI_REVIEW_VERDICT_UNREADABLE";

/** A verdict word was recorded. What it SAYS is the adjudicator's question. */
export const AI_REVIEW_VERDICT_RECORDED = "AI_REVIEW_VERDICT_RECORDED";

/**
 * The verdict word a round recorded, or why there is none.
 *
 * Three states and not two, the same split `turns` carries one key over and
 * for the same reason: a round written before #1511 has no key, and a round
 * written after it always has one. Collapsing them makes a ledger that never
 * recorded a verdict indistinguishable from a reviewer that wrote none.
 *
 * `word` is `unknown` and is **never validated here**. Whether `PASS` and
 * `BLOCK` are the only legal words is
 * `lib/scaffold/ai-review-findings.ts`' decision and it already makes it;
 * a second gate here would be two deciders answering one question, of which
 * a mutation leaves either one holding the case up. A ledger carrying
 * `MAYBE` reports `MAYBE`, and the adjudicator calls it
 * `VERDICT_UNRECOGNISED` — which is the truth about that round.
 */
export type LedgerVerdictReading =
  | { status: typeof AI_REVIEW_VERDICT_NOT_RECORDED }
  | { status: typeof AI_REVIEW_VERDICT_UNREADABLE }
  | { status: typeof AI_REVIEW_VERDICT_RECORDED; word: unknown };

/**
 * Read the verdict word off a ledger round.
 *
 * `undefined` — no key at all — is NOT_RECORDED. A JSON `null` is the
 * writer saying it looked and found nothing, which is UNREADABLE. Anything
 * else is carried through verbatim, including shapes no contract declares.
 */
export function readRoundVerdict(raw: unknown): LedgerVerdictReading {
  if (raw === undefined) return { status: AI_REVIEW_VERDICT_NOT_RECORDED };
  if (raw === null) return { status: AI_REVIEW_VERDICT_UNREADABLE };
  return { status: AI_REVIEW_VERDICT_RECORDED, word: raw };
}

/** The round predates #1380. Nobody tried to read a turn count. */
export const AI_REVIEW_TURNS_NOT_RECORDED = "AI_REVIEW_TURNS_NOT_RECORDED";

/** This round tried to read a turn count and could not. */
export const AI_REVIEW_TURNS_UNREADABLE = "AI_REVIEW_TURNS_UNREADABLE";

/** The turn count was read. */
export const AI_REVIEW_TURNS_READ = "AI_REVIEW_TURNS_READ";

/**
 * How many turns the reviewer spent, or why that is not known.
 *
 * The non-READ arms carry **no count field at all**, the construction
 * `LedgerTruncation` and `PriorState` already use here: a caller cannot
 * reach for a number without narrowing the status first, so "I could not
 * tell" has no way to be read as zero. `0` is the answer that matters —
 * a run whose execution file never arrived and a run that spent no turns
 * are not the same event, and a `?? 0` makes them one.
 *
 * THREE STATES AND NOT TWO. Absent is NOT_RECORDED and `null` is
 * UNREADABLE, which is the same split `findings` already carries one key
 * over: every round written before #1380 has no key, and a round written
 * after it always has one. Collapsing them would make a ledger that
 * measured nothing indistinguishable from a ledger written last week.
 */
export type TurnReading =
  | { status: typeof AI_REVIEW_TURNS_NOT_RECORDED }
  | { status: typeof AI_REVIEW_TURNS_UNREADABLE }
  | { status: typeof AI_REVIEW_TURNS_READ; turns: number };

/**
 * Read the turn count off a ledger round.
 *
 * `undefined` — no key at all — is NOT_RECORDED. Anything that is not a
 * non-negative integer is UNREADABLE rather than the nearest number: a
 * `"51"` the writer never produces, a float, a negative, `null` itself.
 * There is no branch that returns a count it had to repair.
 */
export function readRoundTurns(raw: unknown): TurnReading {
  if (raw === undefined) return { status: AI_REVIEW_TURNS_NOT_RECORDED };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    return { status: AI_REVIEW_TURNS_UNREADABLE };
  }
  return { status: AI_REVIEW_TURNS_READ, turns: raw };
}

/** No ledger comment on this pull request. A MEASURED reading of nothing. */
export const AI_REVIEW_LEDGER_ABSENT = "AI_REVIEW_LEDGER_ABSENT";

/** A ledger is there and could not be read. NOT the same as absent. */
export const AI_REVIEW_LEDGER_UNREADABLE = "AI_REVIEW_LEDGER_UNREADABLE";

/** The ledger was read. */
export const AI_REVIEW_LEDGER_READ = "AI_REVIEW_LEDGER_READ";

/** Keyed on the file, the recorded TEXT of the cited line, and the summary. */
export const FINDING_IDENTITY_TEXT = "file+text+summary";

/**
 * Keyed on the file, the cited line NUMBER, and the summary.
 *
 * Weaker, and recorded as such rather than passed off as the above: the one
 * repeat this repository can demonstrate moved `:318` → `:375` between rounds
 * while staying byte-identical, so this key would have missed it.
 */
export const FINDING_IDENTITY_LINE = "file+line+summary";

/** No key could be formed. The finding is carried and suppresses nothing. */
export const FINDING_IDENTITY_NONE = "unclassifiable";

export type FindingIdentity =
  | typeof FINDING_IDENTITY_TEXT
  | typeof FINDING_IDENTITY_LINE
  | typeof FINDING_IDENTITY_NONE;

export interface LedgerRound {
  /** The round number the entry recorded, or null if it recorded none. */
  round: number | null;
  /** The pull request's HEAD commit at the round. NOT the tree reviewed. */
  sha: string;
  /**
   * The commit the reviewer actually read — see `AI_REVIEW_LEDGER_MERGE_KEY`.
   * `""` when the entry recorded none, which is every round before #1380.
   */
  mergeSha: string;
  /** How many turns the reviewer spent, or why that is unknown (#1380). */
  turns: TurnReading;
  /** The verdict word the reviewer wrote, or why there is none (#1511). */
  verdict: LedgerVerdictReading;
  /** False when the entry recorded `findings: null`, or was not an object. */
  measured: boolean;
  /** True when the entry stamped the identity rule this reader knows. */
  keyable: boolean;
  /**
   * True when the writer removed this entry's remedies to fit the comment
   * (`AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY`). Read as `true` only: the
   * writer writes nothing else, and no key is a round it did not strip.
   */
  remediesDropped: boolean;
  /**
   * True when the entry shows its writer recorded every finding's `remedy`
   * (#3262). Two things show it: the entry carries
   * `AI_REVIEW_LEDGER_VERSION_KEY` as a writer writes it (a non-empty string,
   * or `null`), which dates the writer at or after #3198 (the pull request that
   * closed #3133, the issue the key's own docblock names), a descendant of
   * #3173, which began projecting `remedy` onto every finding as `null` where
   * none was offered; or the entry is marked `remediesDropped`, since only a
   * writer that recorded remedies can remove them.
   *
   * False is "cannot be shown", not "not recorded": every round before #3173,
   * and a round from a workflow generated between #3173 and #3198, which
   * projected `remedy` and stamped no version. That second kind holds `remedy: null`
   * where none was offered, so a reader treats only an ABSENT key as unrecorded.
   * The version's value is not read: it is the published `lib/` the job ran,
   * not the workflow that wrote the round.
   */
  remediesRecorded: boolean;
  /**
   * The ids of the `AI Review` runs the skip step recorded on this round: a
   * push whose diff was unchanged since it (#3585). Absent on a round no
   * skipped run was recorded on, and on every round before #3585. Ids are
   * strings; the writer stores `GITHUB_RUN_ID` as text.
   */
  unchangedRuns?: string[];
  findings: ReviewFinding[];
}

/** How many rounds fell off the front of the window could not be established. */
export const AI_REVIEW_TRUNCATION_UNKNOWN = "AI_REVIEW_TRUNCATION_UNKNOWN";

/** The ledger states how many rounds it has dropped. `0` is a statement. */
export const AI_REVIEW_TRUNCATION_STATED = "AI_REVIEW_TRUNCATION_STATED";

/**
 * The round cap in force when every bare-array ledger in existence was
 * written (#1447).
 *
 * **Deliberately not `AI_REVIEW_LEDGER_MAX_ROUNDS`, and deliberately not
 * imported from it.** Two separate reasons, and they are both load-bearing:
 *
 * The derivation below — *a bare array shorter than its cap was never cut* —
 * is only sound against the cap that was in force when that array was
 * written. Binding it to the live cap would mean lowering the cap tomorrow
 * silently re-reads ledgers written months ago as complete when they were
 * truncated. It cannot do that here: the bare-array shape is CLOSED. #1405's
 * writer migrates every ledger it touches to `{rounds, truncated}`, so no new
 * bare array will ever be written and the population this constant describes
 * is fixed. A fact about history is spelled as a historical constant.
 *
 * The value is 12 because `AI_REVIEW_LEDGER_MAX_ROUNDS` has been 12 since it
 * was introduced in `41f2e93f` (#1168) and has never held another value —
 * checked rather than assumed, because a cap that had once been lower would
 * make every bare array between the old cap and 12 read as a complete history
 * when it had been cut. That is the direction `lib/rounds-to-pass.ts` warns
 * about in its own docblock: this metric's errors all flatter.
 *
 * And this module must gain no import. Mutation batteries copy it into a
 * tmpdir, where a relative import dies on module resolution and the mutant
 * reads as a refusal rather than as a guard that held —
 * `.claude/rules/self-referential-tests.md`, Tier 1.
 */
export const AI_REVIEW_LEGACY_LEDGER_CAP = 12;

/**
 * Whether the rounds in hand are the whole history.
 *
 * UNKNOWN carries **no count field at all**, the same construction
 * `PriorState` uses: a caller cannot reach for a number without narrowing the
 * status first, so "I could not tell" has no way to be read as zero. That is
 * the defect this type exists to make unrepresentable — on #1396 an
 * unreadable eviction count and "nothing was dropped" shared a `case` arm in
 * the shell, and the ledger was written having evicted rounds it did not
 * mention.
 *
 * A legacy ledger — the bare array, written before #1405 — is UNKNOWN and not
 * zero. It may well be complete, and nothing in it says so.
 */
export type LedgerTruncation =
  | { status: typeof AI_REVIEW_TRUNCATION_UNKNOWN; reason: string }
  | { status: typeof AI_REVIEW_TRUNCATION_STATED; dropped: number };

/**
 * The UNREADABLE arm, named so one construction site serves both a READING
 * of a ledger body and a SELECTION among comments. Two literals would be two
 * things to keep in step for one fact.
 */
export type LedgerUnreadable = {
  status: typeof AI_REVIEW_LEDGER_UNREADABLE;
  reason: string;
};

export type LedgerReading =
  | { status: typeof AI_REVIEW_LEDGER_ABSENT }
  | LedgerUnreadable
  | {
      status: typeof AI_REVIEW_LEDGER_READ;
      rounds: LedgerRound[];
      truncation: LedgerTruncation;
      /**
       * #4676: the slim records of rounds the cap evicted, when the ledger
       * carries any. Read-only evidence for a reader asking which heads an
       * evicted round reviewed and what it found. ABSENT from the reading when
       * the ledger has no such key, and it is never a round: `rounds` and
       * `truncation` read the same with and without it.
       */
      evicted?: LedgerEvicted;
    };

/**
 * A slim record of an evicted round, as written: head sha, time, diff digest,
 * run id, verdict, and each finding as `[severity, file, text]`. It carries no
 * `failure_scenario` and no remedy.
 */
export type LedgerEvictedRound = Record<string, unknown>;

/**
 * The `evicted` field: `entries` oldest first, and `dropped`, how many slim
 * entries fell off the front of them for size. `dropped` is null when the
 * ledger did not state a readable count, never zero.
 */
export type LedgerEvicted = { dropped: number | null; entries: LedgerEvictedRound[] };

/**
 * Say that the ledger could not be read, for a reason only the caller knows.
 *
 * The API call that lists a pull request's comments can fail, and when it
 * does the caller has no body to hand to `readLedger`. Without this it would
 * have to pass `null`, which reads as ABSENT — a failed fetch would then be
 * indistinguishable from a pull request on its first round, and every earlier
 * finding would silently stop being carried.
 */
export function ledgerUnreadable(reason: string): LedgerUnreadable {
  return { status: AI_REVIEW_LEDGER_UNREADABLE, reason };
}

/**
 * The login the ledger comment is written as, and the only one selected.
 *
 * **This clause is the load-bearing one, and the repository's own tracker is
 * the counter-example that makes it so.** The rationale this selection used
 * to carry said the conjunction was safe because *nothing else writes the
 * marker*. Measured against the live API on 2026-10-24, pull requests #1319
 * and #1386 each carry TWO comments containing
 * `AI_REVIEW_LEDGER_COMMENT_MARKER`: the ledger, written by
 * `github-actions[bot]`, and a `type: "User"` comment that quotes the marker
 * while discussing it. The marker is a quotable string and uniqueness of a
 * quotable string is not obtainable — so making the marker more exotic is
 * not the answer, and the login clause is what separates the two today.
 *
 * `lib/scaffold/ai-review-step.ts` declares the same string as
 * `AI_REVIEW_LEDGER_BOT_LOGIN` and `test/ai-review-ledger-selection.test.ts`
 * binds the two, rather than importing: that module is copied into a tmpdir
 * by mutation batteries, where a relative specifier dies on resolution.
 */
export const AI_REVIEW_LEDGER_BOT_LOGIN_NAME = "github-actions[bot]";

/**
 * How many comments on one pull request may be the ledger. **One.**
 *
 * The single site every ambiguity refusal below is routed through, so a test
 * can build a mutant copy of this module with the bound widened and watch
 * the refusal stop happening. Raise it and `selectLedgerComment` returns the
 * first match instead — which is the defect, performed and observed, rather
 * than a sentence claiming the guard works
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
export const AI_REVIEW_LEDGER_MAX_MATCHES = 1;

/**
 * A pull-request comment, reduced to the four fields the selection reads.
 *
 * Every field is `unknown` because they arrive from an API response that a
 * caller has at best parsed, never validated. A comment whose author block
 * is missing is not a comment this selection may adopt.
 */
export interface LedgerCandidate {
  id: unknown;
  body: unknown;
  login: unknown;
  type: unknown;
}

/** A candidate that passed the selection — every field narrowed. */
export interface LedgerComment {
  id: number;
  body: string;
  login: string;
  type: string;
}

/**
 * Which comment on a pull request IS the ledger, or why that is not knowable.
 *
 * Deliberately the same three statuses `LedgerReading` uses, because they are
 * the same three facts one step earlier: there is no ledger here, there is
 * something here that cannot be read as one, or here it is. A fourth status
 * would be a second vocabulary for a question already answered.
 */
export type LedgerSelection =
  | { status: typeof AI_REVIEW_LEDGER_ABSENT }
  | LedgerUnreadable
  | { status: typeof AI_REVIEW_LEDGER_READ; comment: LedgerComment };

/**
 * Pick the ledger out of a pull request's comments, or REFUSE.
 *
 * **Two matches is not a reading, and the first of them is not an answer.**
 * This is the whole of #1412: a reader handed more than one comment carrying
 * the ledger marker has no way to tell which document it is about, and a
 * wrong comment that parses is byte-indistinguishable from a right one — so
 * every number computed off it (rounds-to-pass, the unmeasured split, the
 * turn counts) would be read off a population nobody can name. Ambiguous and
 * absent are different states and neither one is a ledger.
 *
 * Three readings, and they are kept apart on purpose:
 *
 *   * **ABSENT** — no comment here was written by this bot carrying the
 *     marker. A MEASURED reading of nothing, correct and complete on round
 *     one, and the only one that licenses POSTing a first ledger.
 *   * **UNREADABLE** — more than one did. The reason names every id, because
 *     a refusal that does not say which documents collided is a refusal
 *     nobody can act on.
 *   * **READ** — exactly one, narrowed.
 *
 * A `type: "User"` comment quoting the marker is not a candidate and does
 * not make the reading ambiguous either: it is not a ledger, so it is not
 * one of the things that could be. See `AI_REVIEW_LEDGER_BOT_LOGIN_NAME` for
 * why that clause — and not the marker's supposed uniqueness — is what makes
 * this selection an identity.
 */
export function selectLedgerComment(
  comments: readonly LedgerCandidate[],
): LedgerSelection {
  const matches: LedgerComment[] = [];
  for (const c of comments) {
    if (c.type !== "Bot") continue;
    if (c.login !== AI_REVIEW_LEDGER_BOT_LOGIN_NAME) continue;
    if (typeof c.body !== "string") continue;
    if (!c.body.includes(AI_REVIEW_LEDGER_COMMENT_MARKER)) continue;
    // A continuation of a split ledger (#4568) may quote the marker in its chunk; it is not a second ledger.
    if (c.body.startsWith(AI_REVIEW_LEDGER_PART_MARKER_PREFIX)) continue;
    if (typeof c.id !== "number" || !Number.isInteger(c.id)) {
      return ledgerUnreadable(
        `a comment written by ${AI_REVIEW_LEDGER_BOT_LOGIN_NAME} carries the ledger ` +
          `marker and reports ${JSON.stringify(c.id)} as its id, which is not one, so ` +
          "it cannot be addressed and is not being treated as absent",
      );
    }
    matches.push({ id: c.id, body: c.body, login: c.login, type: c.type });
  }
  if (matches.length === 0) return { status: AI_REVIEW_LEDGER_ABSENT };
  if (matches.length > AI_REVIEW_LEDGER_MAX_MATCHES) {
    return ledgerUnreadable(
      `${matches.length} comments on this pull request are written by ` +
        `${AI_REVIEW_LEDGER_BOT_LOGIN_NAME} and carry the ledger marker (ids ` +
        `${matches.map(m => m.id).join(", ")}), so which one is the ledger cannot be ` +
        "established. Refusing to read the first: a wrong ledger that parses is " +
        "indistinguishable from the right one afterwards",
    );
  }
  const declared = ledgerPartsDeclared(matches[0].body);
  if (declared === null) return { status: AI_REVIEW_LEDGER_READ, comment: matches[0] };
  return assembleSplitLedger(matches[0], declared, comments);
}

/**
 * A ledger one round of which is over the comment limit is recorded across
 * several comments (#4568), whole: nothing is shortened. The ledger comment
 * carries the ledger marker and, on the next line, `…ledger-parts:v1 1/N -->`;
 * each continuation comment opens with `…ledger-part:v1 K/N -->` and holds the
 * next chunk of the ledger document. Neither string contains
 * `AI_REVIEW_LEDGER_COMMENT_MARKER`, so a continuation is never a second ledger
 * to `selectLedgerComment` (#1412). `lib/scaffold/ai-review-step.ts` declares
 * the same strings and `test/ai-review-ledger-step.test.ts` binds the two.
 */
export const AI_REVIEW_LEDGER_PARTS_MARKER_PREFIX = "<!-- rungate:ai-review-ledger-parts:v1 ";
export const AI_REVIEW_LEDGER_PART_MARKER_PREFIX = "<!-- rungate:ai-review-ledger-part:v1 ";

/** `N` when this ledger comment says it is part 1 of N (N above 1); else `null`. */
export function ledgerPartsDeclared(body: unknown): number | null {
  if (typeof body !== "string") return null;
  // Line 2 only, never anywhere in the body: a finding may quote the marker.
  const line = body.split("\n")[1]?.replace(/\r$/, "") ?? "";
  if (!line.startsWith(AI_REVIEW_LEDGER_PARTS_MARKER_PREFIX)) return null;
  const m = /^1\/(\d+) -->/.exec(line.slice(AI_REVIEW_LEDGER_PARTS_MARKER_PREFIX.length));
  if (m === null) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 1 ? n : null;
}

/** The text between the first `json` fence and its close: one chunk of the document. */
function partChunk(body: string): string | null {
  const open = body.indexOf("\n```json\n");
  if (open === -1) return null;
  const from = open + "\n```json\n".length;
  const close = body.indexOf("\n```", from);
  return close === -1 ? null : body.slice(from, close);
}

/**
 * Put a split ledger back together: the ledger comment, with its chunk
 * replaced by every chunk joined in index order and its parts line removed, so
 * the result reads as the one-comment ledger `readLedger` knows. A part that is
 * missing, repeated, of another total, or has no json block makes the whole
 * ledger UNREADABLE, never a shorter round: a ledger read short of a part
 * would be a round with a field gone, and nothing would mark it.
 */
function assembleSplitLedger(
  primary: LedgerComment,
  total: number,
  comments: readonly LedgerCandidate[],
): LedgerSelection {
  const byIndex = new Map<number, string[]>();
  for (const c of comments) {
    if (c.type !== "Bot" || c.login !== AI_REVIEW_LEDGER_BOT_LOGIN_NAME) continue;
    const of = ledgerPartOf(c.body);
    if (of === null || of.total !== total) continue;
    const k = of.index;
    if (k < 2 || k > total) continue;
    const chunk = partChunk(c.body as string);
    byIndex.set(k, [...(byIndex.get(k) ?? []), chunk ?? ""]);
  }
  const first = partChunk(primary.body);
  const chunks: string[] = [first ?? ""];
  const problems: string[] = [];
  if (first === null) problems.push("part 1 has no json block");
  for (let k = 2; k <= total; k++) {
    const held = byIndex.get(k) ?? [];
    if (held.length === 0) problems.push(`part ${k} is missing`);
    else if (held.length > 1) problems.push(`part ${k} is on ${held.length} comments`);
    else if (held[0] === "") problems.push(`part ${k} has no json block`);
    chunks.push(held[0] ?? "");
  }
  if (problems.length > 0) {
    return ledgerUnreadable(
      `the ledger is split across ${total} comments and ${problems.join(", ")}, so the round ` +
        "it holds cannot be read whole. It is not being read as a shorter one",
    );
  }
  const body = primary.body;
  const open = body.indexOf("\n```json\n") + "\n```json\n".length;
  const close = body.indexOf("\n```", open);
  const partsAt = body.indexOf("\n") + 1; // line 2, where ledgerPartsDeclared read it
  let partsEnd = body.indexOf("-->", partsAt) + "-->".length;
  if (body[partsEnd] === "\n") partsEnd++; // the parts line goes whole, its newline with it
  const joined =
    body.slice(0, partsAt) +
    body.slice(partsEnd, open) +
    chunks.join("") +
    body.slice(close);
  return { status: AI_REVIEW_LEDGER_READ, comment: { ...primary, body: joined } };
}

/**
 * A continuation comment's own position: `{index, total}` when `body` opens
 * with `…ledger-part:v1 K/N -->`, else `null`. The one reading of that line,
 * shared by the assembly above and by whoever must tell a part of one total
 * from a part of another (the recorder's orphan sweep).
 */
export function ledgerPartOf(body: unknown): { index: number; total: number } | null {
  if (typeof body !== "string") return null;
  if (!body.startsWith(AI_REVIEW_LEDGER_PART_MARKER_PREFIX)) return null;
  const m = /^(\d+)\/(\d+) -->/.exec(body.slice(AI_REVIEW_LEDGER_PART_MARKER_PREFIX.length));
  if (m === null) return null;
  return { index: Number(m[1]), total: Number(m[2]) };
}

/**
 * GraphQL's `Actor.login` for the built-in Actions bot, which writes the
 * ledger. REST spells the same account `github-actions[bot]` (and says
 * `type: "Bot"`); GraphQL names no type, so the GraphQL readings pick by this
 * login. One constant, because `scripts/crc-reading.ts` and
 * `scripts/step-back-reading.ts` each held a copy.
 */
export const AI_REVIEW_LEDGER_GRAPHQL_LOGIN = "github-actions";

/** A comment as GraphQL returns it: `author{login} body`. */
export interface GraphqlComment {
  author: { login: string } | null;
  body: string;
}

/**
 * Is this GraphQL comment a ledger comment (part 1 of a split one included)?
 * The Actions bot wrote it and its body carries the marker. A continuation
 * (#4568) is NEVER one, though its chunk may quote the marker: it is a part of
 * the ledger, not a second ledger (#1412).
 */
export function isGraphqlLedgerComment(c: GraphqlComment): boolean {
  return (
    c.author?.login === AI_REVIEW_LEDGER_GRAPHQL_LOGIN &&
    typeof c.body === "string" &&
    c.body.includes(AI_REVIEW_LEDGER_COMMENT_MARKER) &&
    !c.body.startsWith(AI_REVIEW_LEDGER_PART_MARKER_PREFIX)
  );
}

/**
 * The whole ledger body behind a picked ledger comment: the body itself when
 * it is one comment, the parts joined through `assembleSplitLedger` (the same
 * join `selectLedgerComment` runs) when it declares part 1 of N. A part that is
 * missing, repeated or of another total is UNREADABLE and names the part,
 * never a shorter ledger.
 */
export function wholeLedgerBody(
  picked: string,
  comments: readonly GraphqlComment[],
): { status: typeof AI_REVIEW_LEDGER_READ; body: string } | LedgerUnreadable {
  const declared = ledgerPartsDeclared(picked);
  if (declared === null) return { status: AI_REVIEW_LEDGER_READ, body: picked };
  const candidates: LedgerCandidate[] = comments.map((c, i) => ({
    id: i,
    body: c.body,
    login: c.author?.login === AI_REVIEW_LEDGER_GRAPHQL_LOGIN ? AI_REVIEW_LEDGER_BOT_LOGIN_NAME : null,
    type: c.author?.login === AI_REVIEW_LEDGER_GRAPHQL_LOGIN ? "Bot" : null,
  }));
  const joined = assembleSplitLedger(
    { id: -1, body: picked, login: AI_REVIEW_LEDGER_BOT_LOGIN_NAME, type: "Bot" },
    declared,
    candidates,
  );
  return joined.status === AI_REVIEW_LEDGER_READ
    ? { status: AI_REVIEW_LEDGER_READ, body: joined.comment.body }
    : (joined as LedgerUnreadable);
}

/**
 * Cut a ledger document into chunks at CHARACTER boundaries, each at most
 * `maxBytes` UTF-8 bytes (callers pass `AI_REVIEW_LEDGER_PART_CHUNK_BYTES`,
 * which this module may not import). The chunks joined are the document byte
 * for byte. The count is at least 2 and never `avoidTotal` (the old ledger's
 * total): a reader between two writes must find one whole ledger, and a part
 * of the new total beside the old ledger comment would read as a part of it.
 * Where the cut lands on 1 or on `avoidTotal`, the first chunk is halved, as
 * the persist step does. `null` when the document cannot be cut that way.
 */
export function splitLedgerBodies(
  document: string,
  maxBytes: number,
  avoidTotal: number | null,
): string[] | null {
  if (!Number.isInteger(maxBytes) || maxBytes < 4) return null;
  const chunks: string[] = [];
  let cur = "";
  let curBytes = 0;
  for (const ch of document) {
    const w = Buffer.byteLength(ch, "utf8");
    if (curBytes + w > maxBytes) {
      chunks.push(cur);
      cur = "";
      curBytes = 0;
    }
    cur += ch;
    curBytes += w;
  }
  if (cur !== "" || chunks.length === 0) chunks.push(cur);
  while (chunks.length < 2 || chunks.length === avoidTotal) {
    const cs = Array.from(chunks[0]);
    if (cs.length < 2) return null;
    const half = Math.floor(cs.length / 2);
    chunks.splice(0, 1, cs.slice(0, half).join(""), cs.slice(half).join(""));
  }
  return chunks;
}

/**
 * The comment bodies of a ledger written as `chunks.length` parts, given the
 * whole ledger body it is cut from (a one-comment shape, no parts line): part 1
 * keeps the ledger comment's header and adds the parts line on line 2; every
 * other part is a continuation. Same shapes the persist step writes.
 */
export function ledgerPartBodies(whole: string, chunks: readonly string[]): string[] | null {
  const open = whole.indexOf("\n```json\n");
  const close = open === -1 ? -1 : whole.indexOf("\n```", open + "\n```json\n".length);
  const nl = whole.indexOf("\n");
  if (open === -1 || close === -1 || nl === -1 || nl > open) return null;
  const total = chunks.length;
  const headEnd = open + "\n```json\n".length;
  const out: string[] = [
    whole.slice(0, nl + 1) +
      `${AI_REVIEW_LEDGER_PARTS_MARKER_PREFIX}1/${total} -->\n` +
      whole.slice(nl + 1, headEnd) +
      chunks[0] +
      whole.slice(close),
  ];
  for (let k = 2; k <= total; k++) {
    out.push(
      `${AI_REVIEW_LEDGER_PART_MARKER_PREFIX}${k}/${total} -->\n<details>\n` +
        `<summary>AI review findings ledger, part ${k} of ${total}: the continuation of the ledger comment. Machine state; nothing here needs a human.</summary>\n\n` +
        "```json\n" +
        `${chunks[k - 1]}\n` +
        "```\n</details>\n",
    );
  }
  return out;
}

/**
 * Parse the ledger comment's body.
 *
 * `null`, `undefined` and a body without the marker are ABSENT: there is no
 * ledger, which is the correct and complete reading on round one. A body that
 * HAS the marker and whose JSON block is missing, truncated, unparseable or
 * neither of the two round shapes is UNREADABLE — never an empty ledger,
 * because treating a damaged ledger as empty discards every round it holds at
 * exactly the moment nothing can tell that it happened.
 *
 * Two round shapes are accepted and the reading says which was found through
 * `truncation`: a bare array, which is every ledger written before #1405 and
 * is still live on open pull requests, and `{rounds, truncated}`, which can
 * say how much of the history fell off the front of the window. Rejecting the
 * bare array would discard the history of every pull request mid-flight at
 * the moment the new writer merged.
 */
export const LEDGER_PAYLOAD_FOUND = "LEDGER_PAYLOAD_FOUND";
export const LEDGER_PAYLOAD_NO_MARKER = "LEDGER_PAYLOAD_NO_MARKER";
export const LEDGER_PAYLOAD_NO_FENCE = "LEDGER_PAYLOAD_NO_FENCE";
export const LEDGER_PAYLOAD_UNCLOSED = "LEDGER_PAYLOAD_UNCLOSED";

/**
 * Four arms, not two — one object type per status rather than one carrying a
 * union of three. TypeScript narrows a discriminated union by eliminating
 * ARMS, so three `if (status === …) return` checks against a single
 * three-literal arm eliminate none of it and `payload.text` stays an error.
 */
export type LedgerPayload =
  | { readonly status: typeof LEDGER_PAYLOAD_FOUND; readonly text: string }
  | { readonly status: typeof LEDGER_PAYLOAD_NO_MARKER }
  | { readonly status: typeof LEDGER_PAYLOAD_NO_FENCE }
  | { readonly status: typeof LEDGER_PAYLOAD_UNCLOSED };

/**
 * Where the ledger's JSON payload starts and stops. THE ONLY SITE.
 *
 * The fence rule is `indexOf("```json")` from the marker, then
 * `indexOf("\n```")` from there, and the obvious alternative —
 * `split("```json")[1].split("```")[0]` — is wrong on live data rather than
 * in theory: a ledger whose stored finding quotes a fenced code block is cut
 * at the quote. On 2026-10-27 that cut a 27,252-character ledger at 18,021,
 * and the text at the cut was a reviewer quoting the recipe that did the
 * cutting.
 *
 * It is one exported function because it was briefly two. #1633 round 6
 * found `readLedger` and `ledgerRawRounds` each computing these three
 * offsets, agreeing by convention with nothing enforcing it — the *two
 * deciders that agree* shape in `.claude/rules/checks-must-be-able-to-fail.md`,
 * where no behavioural test can tell them apart and a mutation of either
 * leaves the other holding the case up. They cannot now disagree, because
 * there is only one of them.
 *
 * `scripts/record-ai-review-unmeasured.ts` still cuts its own, because it
 * needs the whole DOCUMENT rather than the payload — it splices annotated
 * rounds back in, and the bare-array and `{rounds}` shapes are written back
 * differently. That one is a declared second decider and it is narrower:
 * it indexes from the start of the body rather than from the marker.
 */
export function ledgerPayloadText(body: unknown): LedgerPayload {
  if (typeof body !== "string") return { status: LEDGER_PAYLOAD_NO_MARKER };
  const marker = body.indexOf(AI_REVIEW_LEDGER_COMMENT_MARKER);
  if (marker === -1) return { status: LEDGER_PAYLOAD_NO_MARKER };
  const fence = body.indexOf("```json", marker);
  if (fence === -1) return { status: LEDGER_PAYLOAD_NO_FENCE };
  const start = body.indexOf("\n", fence);
  const close = start === -1 ? -1 : body.indexOf("\n```", start);
  if (close === -1) return { status: LEDGER_PAYLOAD_UNCLOSED };
  return { status: LEDGER_PAYLOAD_FOUND, text: body.slice(start + 1, close) };
}

export function readLedger(body: unknown): LedgerReading {
  const payload = ledgerPayloadText(body);
  if (payload.status === LEDGER_PAYLOAD_NO_MARKER) {
    return { status: AI_REVIEW_LEDGER_ABSENT };
  }
  const parts = ledgerPartsDeclared(body);
  if (parts !== null) {
    // #4568: this body is part 1 of a split ledger, handed over alone. Its json
    // block is a chunk of the document; read as one it would be a prefix.
    return ledgerUnreadable(
      `the ledger comment is part 1 of ${parts}: the rest is on other comments, so the round ` +
        "it holds cannot be read from this body alone. Read it through selectLedgerComment",
    );
  }
  if (payload.status === LEDGER_PAYLOAD_NO_FENCE) {
    return ledgerUnreadable(
      "the ledger comment is present and holds no ```json block, so the rounds it " +
        "recorded cannot be read; it is not being treated as an empty ledger",
    );
  }
  if (payload.status === LEDGER_PAYLOAD_UNCLOSED) {
    return ledgerUnreadable(
      "the ledger comment's ```json block is not closed, so it was truncated in " +
        "transit or in storage and the rounds it recorded cannot be read",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.text);
  } catch (e) {
    return ledgerUnreadable(
      `the ledger comment's JSON block could not be parsed (${
        e instanceof Error ? e.message : String(e)
      }), so the rounds it recorded cannot be read`,
    );
  }
  // Two shapes, and the older one is still on every open pull request that
  // has a ledger. A bare array is the pre-#1405 ledger: readable, and silent
  // about whether it is the whole history — but not therefore unknowable.
  if (Array.isArray(parsed)) {
    return {
      status: AI_REVIEW_LEDGER_READ,
      rounds: parsed.map(toLedgerRound),
      truncation: legacyTruncation(parsed.length),
    };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return ledgerUnreadable(
      `the ledger comment's JSON block is ${describe(parsed)} rather than an array of ` +
        "rounds, so the rounds it recorded cannot be read",
    );
  }
  const obj = parsed as Record<string, unknown>;
  const rounds = obj[AI_REVIEW_LEDGER_ROUNDS_KEY];
  if (!Array.isArray(rounds)) {
    return ledgerUnreadable(
      `the ledger comment's JSON block is an object whose \`${AI_REVIEW_LEDGER_ROUNDS_KEY}\` ` +
        `is ${describe(rounds)} rather than an array, so the rounds it recorded cannot be read`,
    );
  }
  const evicted = readEvicted(obj[AI_REVIEW_LEDGER_EVICTED_KEY]);
  return {
    status: AI_REVIEW_LEDGER_READ,
    rounds: rounds.map(toLedgerRound),
    truncation: readTruncation(obj[AI_REVIEW_LEDGER_TRUNCATED_KEY]),
    ...(evicted === null ? {} : { evicted }),
  };
}

/**
 * The `evicted` field (#4676), or null when it is absent or not the shape the
 * writer writes. An unreadable field is not an error: it is evidence about
 * rounds the reader never needed, so it never turns a readable ledger
 * unreadable.
 */
function readEvicted(raw: unknown): LedgerEvicted | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.entries)) return null;
  const dropped =
    typeof r.dropped === "number" && Number.isInteger(r.dropped) && r.dropped >= 0
      ? r.dropped
      : null;
  return {
    dropped,
    entries: r.entries.filter(
      (e): e is LedgerEvictedRound => typeof e === "object" && e !== null && !Array.isArray(e),
    ),
  };
}

/**
 * The ledger's round entries **as written**, for readers that need a field
 * `LedgerRound` does not carry.
 *
 * `readLedger` is the reading; this is the same bytes with nothing dropped.
 * The `unmeasured` key is the case that forced it — `lib/ai-review-unmeasured.ts`
 * adds it in a second pass and `toLedgerRound` has no slot for it, so counting
 * how many rounds were `declined` rather than `no_payload` means going back to
 * the entry.
 *
 * **It does not compute the fence** — `ledgerPayloadText` does, for this and
 * for `readLedger` both, so the two cannot disagree about where the payload
 * is (#1633 round 6).
 *
 * `null` means `readLedger` would not have returned READ either — absent,
 * unfenced, unparseable, or an object with no `rounds` array. A caller wanting
 * to know WHICH should ask `readLedger`; this answers only "hand me the
 * entries".
 *
 * **IT CANNOT THROW**, and the reason is structural rather than a catch. A
 * reader of a RANGE calls it once per pull request,
 * and an exception from one of them would abort the whole reading and lose
 * the other forty-five — the exact failure the jq recipe this replaces had.
 * Refusing one entry costs one `UNMEASURED` line.
 */
export function ledgerRawRounds(body: unknown): unknown[] | null {
  if (readLedger(body).status !== AI_REVIEW_LEDGER_READ) return null;
  const payload = ledgerPayloadText(body);
  /* c8 ignore next — narrowing the union; a READ reading implies FOUND. */
  if (payload.status !== LEDGER_PAYLOAD_FOUND) return null;
  // No try/catch, deliberately. READ means `readLedger` already parsed THIS
  // STRING — the same bytes from the same function — so a catch here could
  // never fire, and a guard against a state nothing can produce is a guard
  // no test can prove (`.claude/rules/checks-must-be-able-to-fail.md`). What
  // makes the throw impossible is the single fence site, and that is
  // asserted rather than defended against.
  const parsed: unknown = JSON.parse(payload.text);
  if (Array.isArray(parsed)) return parsed;
  const rounds = (parsed as Record<string, unknown>)[AI_REVIEW_LEDGER_ROUNDS_KEY];
  return Array.isArray(rounds) ? rounds : null;
}

/**
 * How deep a legacy bare-array ledger is, derived from its length (#1447).
 *
 * The list grows by exactly one entry per round and is only ever cut when it
 * reaches the cap, so **a length below the cap means the cut never ran** and
 * the array is the whole history. That is a derivation from the writer's
 * behaviour, not an assumption about it, and #1405's writer already makes the
 * identical one when it migrates such a ledger forward — this is the reader
 * catching up to it, for the ledgers no future round will ever touch.
 *
 * At or above the cap the length is a LOWER BOUND and nothing more: this
 * round's eviction is knowable and the ones before it are not, and writing
 * the bound as a count would hand a caller a number it cannot tell from a
 * total.
 *
 * The cheap wrong fix is to call every bare array complete. It passes every
 * case below the cap and is wrong at it, which is why
 * `test/ai-review-ledger-read.test.ts` puts 11 and 12 adjacent.
 */
function legacyTruncation(length: number): LedgerTruncation {
  if (length < AI_REVIEW_LEGACY_LEDGER_CAP) {
    return { status: AI_REVIEW_TRUNCATION_STATED, dropped: 0 };
  }
  return {
    status: AI_REVIEW_TRUNCATION_UNKNOWN,
    reason:
      `the ledger's JSON block is a bare array of ${length} rounds, the shape written ` +
      `before the \`${AI_REVIEW_LEDGER_TRUNCATED_KEY}\` count existed, and it is at or past ` +
      `the ${AI_REVIEW_LEGACY_LEDGER_CAP}-round cap those ledgers were written under. A ` +
      `shorter one could be derived complete — the list only grows by one per round and is ` +
      `only cut at the cap — but at the cap its length is a lower bound on the rounds it ` +
      `held and says nothing about how many fell off the front`,
  };
}

/**
 * Read the dropped-round count off a windowed ledger.
 *
 * A malformed count is UNKNOWN, never zero, and never a reason to refuse the
 * whole ledger: the rounds in hand are still real and still carryable. What
 * the caller must not be able to do is report the history as complete on the
 * strength of a field it could not read — which is exactly what a `?? 0`
 * here would let it do.
 */
function readTruncation(raw: unknown): LedgerTruncation {
  if (raw === undefined) {
    return {
      status: AI_REVIEW_TRUNCATION_UNKNOWN,
      reason:
        `the ledger is an object and carries no \`${AI_REVIEW_LEDGER_TRUNCATED_KEY}\` key, so ` +
        "it states nothing about rounds dropped off the front",
    };
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    return {
      status: AI_REVIEW_TRUNCATION_UNKNOWN,
      reason:
        `the ledger's \`${AI_REVIEW_LEDGER_TRUNCATED_KEY}\` is ${describe(raw)} rather than a ` +
        "non-negative integer, so how many rounds it dropped cannot be established",
    };
  }
  return { status: AI_REVIEW_TRUNCATION_STATED, dropped: raw };
}

function toLedgerRound(raw: unknown): LedgerRound {
  // An entry that is not an object is a round that was recorded and cannot be
  // read. It is counted, not skipped: a round that vanishes from the count
  // makes a three-round pull request look like a two-round one.
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    // An unreadable entry has not stated a turn count, and it has not failed
    // to read one either — nobody got as far as asking. NOT_RECORDED, which
    // is also what every pre-#1380 round reads as.
    return {
      round: null,
      sha: "",
      mergeSha: "",
      turns: { status: AI_REVIEW_TURNS_NOT_RECORDED },
      // Nobody got as far as asking, which is NOT_RECORDED for the same
      // reason the turn count above is: an entry that is not an object has
      // not stated a verdict and has not failed to state one.
      verdict: { status: AI_REVIEW_VERDICT_NOT_RECORDED },
      measured: false,
      keyable: false,
      remediesDropped: false,
      // Nobody can show what an unreadable entry recorded.
      remediesRecorded: false,
      findings: [],
    };
  }
  const e = raw as Record<string, unknown>;
  const list = e[AI_REVIEW_LEDGER_FINDINGS_KEY];
  const measured = Array.isArray(list);
  const remediesDropped = e[AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY] === true;
  // #3262. Strict: the writer writes the version as a non-empty string, or as
  // null when it was handed none. Any other value is not its writing.
  const version = e[AI_REVIEW_LEDGER_VERSION_KEY];
  const versioned =
    Object.hasOwn(e, AI_REVIEW_LEDGER_VERSION_KEY) &&
    (version === null || (typeof version === "string" && version !== ""));
  return {
    round: readRoundNumber(e.round),
    sha: typeof e.sha === "string" ? e.sha : "",
    mergeSha:
      typeof e[AI_REVIEW_LEDGER_MERGE_KEY] === "string"
        ? (e[AI_REVIEW_LEDGER_MERGE_KEY] as string)
        : "",
    turns: readRoundTurns(e[AI_REVIEW_LEDGER_TURNS_KEY]),
    verdict: readRoundVerdict(e[AI_REVIEW_LEDGER_VERDICT_KEY]),
    measured,
    keyable: e.identity === AI_REVIEW_LEDGER_IDENTITY,
    remediesDropped,
    remediesRecorded: versioned || remediesDropped,
    ...(Array.isArray(e[AI_REVIEW_LEDGER_UNCHANGED_KEY])
      ? {
          unchangedRuns: (e[AI_REVIEW_LEDGER_UNCHANGED_KEY] as unknown[])
            .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
            .map(String),
        }
      : {}),
    findings: measured
      ? (list as unknown[]).filter(
          (f): f is ReviewFinding => typeof f === "object" && f !== null && !Array.isArray(f),
        )
      : [],
  };
}

/** The prior state could not be established at all. */
export const AI_REVIEW_PRIOR_UNMEASURED = "AI_REVIEW_PRIOR_UNMEASURED";

/** The prior state was established — possibly as nothing. */
export const AI_REVIEW_PRIOR_MEASURED = "AI_REVIEW_PRIOR_MEASURED";

export interface PriorFinding {
  finding: ReviewFinding;
  /**
   * The text at the cited line when the finding was raised. Absent when the
   * ledger did not record one — and absent is UNDECIDABLE in `carryForward`,
   * not resolved.
   */
  recordedText?: string;
  /** Which rule formed this finding's key. Stated, so a caller can weigh it. */
  identity: FindingIdentity;
  /** The key, or null when no identity could be formed. */
  key: string | null;
  /** The round it was raised on, where the ledger recorded one. */
  round: number | null;
}

export type PriorState =
  | { status: typeof AI_REVIEW_PRIOR_UNMEASURED; reason: string }
  | {
      status: typeof AI_REVIEW_PRIOR_MEASURED;
      /** Keys earlier rounds raised, for `suppressRepeats`. */
      keys: string[];
      /** Everything earlier rounds raised, for `carryForward`. */
      prior: PriorFinding[];
      /** Rounds recorded whose findings were never read. */
      unmeasuredRounds: number;
      /** Rounds read under an identity rule this reader does not know. */
      unkeyableRounds: number;
    };

/**
 * Turn a ledger reading into what `suppressRepeats` and `carryForward` take.
 *
 * `PriorFinding` is assignable to `CarriedFinding`, so `prior` goes straight
 * into `carryForward` with no adapter between them — that join is the point
 * of the shape.
 *
 * **An UNREADABLE ledger returns a state with no `keys` and no `prior`.** Not
 * empty ones: absent ones. A caller holding an unmeasured state cannot
 * suppress a finding or resolve one, and the type stops it reaching for the
 * fields that would let it, instead of trusting it to check a boolean nobody
 * has to read.
 */
export function priorFindings(reading: LedgerReading): PriorState {
  if (reading.status === AI_REVIEW_LEDGER_UNREADABLE) {
    return { status: AI_REVIEW_PRIOR_UNMEASURED, reason: reading.reason };
  }
  if (reading.status === AI_REVIEW_LEDGER_ABSENT) {
    return {
      status: AI_REVIEW_PRIOR_MEASURED,
      keys: [],
      prior: [],
      unmeasuredRounds: 0,
      unkeyableRounds: 0,
    };
  }

  const keys: string[] = [];
  const prior: PriorFinding[] = [];
  let unmeasuredRounds = 0;
  let unkeyableRounds = 0;

  for (const round of reading.rounds) {
    if (!round.measured) {
      unmeasuredRounds++;
      continue;
    }
    if (!round.keyable) unkeyableRounds++;
    for (const finding of round.findings) {
      const recorded = finding[AI_REVIEW_LEDGER_FINDING_TEXT];
      const recordedText = typeof recorded === "string" ? recorded : undefined;
      let identity: FindingIdentity = FINDING_IDENTITY_NONE;
      let key: string | null = null;
      // Only a round stamped with the rule this reader knows gets a key. An
      // unrecognised rule is carried, never dropped, and never keyed.
      if (round.keyable) {
        key = carryKey(finding, recordedText);
        if (key !== null) {
          identity = normalise(recordedText) !== "" ? FINDING_IDENTITY_TEXT : FINDING_IDENTITY_LINE;
          keys.push(key);
        }
      }
      prior.push({ finding, recordedText, identity, key, round: round.round });
    }
  }

  return { status: AI_REVIEW_PRIOR_MEASURED, keys, prior, unmeasuredRounds, unkeyableRounds };
}

/**
 * The block appended to the prompt listing what has already been said.
 *
 * Handed to the reviewer as well as enforced by the adjudicator, and both on
 * purpose: the instruction saves the round, and the adjudicator makes the
 * saving checkable. An instruction nobody enforces is a request.
 */
export function noRepeatsInstruction(priorSummaries: readonly string[]): string {
  if (priorSummaries.length === 0) return "";
  const list = priorSummaries.map(s => `  - ${s}`).join("\n");
  return (
    `ALREADY RAISED ON AN EARLIER ROUND OF THIS PULL REQUEST. Do not report any of ` +
    `these again, at any severity, however you would word it:\n` +
    `${list}\n` +
    `\n` +
    `A later step drops a finding that matches one of these on the file, the text of ` +
    `the cited line and the summary — it does NOT match on the line number, so moving ` +
    `the same defect to a new line does not make it a new finding. Report what is new ` +
    `on this round, or report nothing.`
  );
}

function describe(v: unknown): string {
  if (v === undefined) return "nothing";
  if (v === null) return "null";
  if (Array.isArray(v)) return `an array of ${v.length}`;
  if (typeof v === "object") return "an object";
  return JSON.stringify(v);
}

export { SECURITY_REREVIEW_EXHAUSTED };

// ---------------------------------------------------------------------------
// After the step-back: repaired again, or re-scoped? (#1816, CRC-M16)
// ---------------------------------------------------------------------------

/**
 * The line an author writes in the pull request body to say they re-scoped
 * at the step-back instead of repairing past it.
 *
 * `AGENTS.md` rule 5: *at the third review round, stop repairing and
 * re-scope — say what a fourth round would fix that the third did not, and if
 * that is a different problem it is a second issue.* A push that narrows
 * scope and a push that repairs are the same git operation, so no counter can
 * tell them apart from the commits (#1816). What rule 5 asks for that a
 * repair does not include is a STATEMENT, and a statement can be read. This
 * prefix is where it goes.
 *
 * ONE SPELLING, matched exactly, at the start of a line indented by at most
 * three spaces, and only where a reader of the rendered body sees it — not in
 * a code block or an HTML comment. `Rescoped:`, `re-scoped:` or `**Re-scoped:**`
 * is not a declaration and reads as a repair. That is the wrong direction to
 * be wrong in only if it hides something, and it hides nothing: the reading
 * reports a repair, names this prefix in its reason, and the author fixes it
 * with one line. A matcher accepting several spellings would accept text
 * nobody decided about.
 */
export const RESCOPE_DECLARATION_PREFIX = "Re-scoped:";

/** The pull request has not been reviewed past the cap, so there is nothing to read yet. */
export const STEP_BACK_NOT_REACHED = "STEP_BACK_NOT_REACHED";
/** Past the cap, and the body says what the further rounds are for. */
export const STEP_BACK_RESCOPED = "STEP_BACK_RESCOPED";
/** Past the cap, and the body says nothing: another repair round, not a re-scope. */
export const STEP_BACK_REPAIRED = "STEP_BACK_REPAIRED";
/** The round, the cap or the body could not be read, so neither answer is a reading. */
export const STEP_BACK_UNMEASURED = "STEP_BACK_UNMEASURED";

export type StepBackState =
  | typeof STEP_BACK_NOT_REACHED
  | typeof STEP_BACK_RESCOPED
  | typeof STEP_BACK_REPAIRED
  | typeof STEP_BACK_UNMEASURED;

export interface StepBackReading {
  state: StepBackState;
  /** The round the reading was taken at, or null when it could not be read. */
  round: number | null;
  /** The re-scope statement — the text after the prefix. Set only on RESCOPED. */
  declaration: string | null;
  /** Why the reading is REPAIRED or UNMEASURED. Null on the other two. */
  reason: string | null;
}

/**
 * The re-scope statement in a pull request body, or null when it has none.
 *
 * Only text a reader of the rendered body sees can declare anything, so a
 * body that QUOTES the convention — this repository's own pull request
 * introducing it, or a template showing an example — is not read as using
 * it. A declaration is a line whose FIRST COLUMN holds the prefix — no
 * leading space at all — outside an HTML comment and a fence. That is not
 * CommonMark's block grammar, and it is not meant to be: on #3219, review
 * rounds 2 to 4 each found a case where modelling that grammar line by line
 * read a declaration GitHub shows only as code. A first-column line ends
 * every container that needs indentation — a list item, a blockquote's
 * fence, indented code — because fenced and indented code take no lazy
 * line, so only a fence at the margin and a comment can still hide it, and
 * those two are read here. Every disagreement with GitHub is then a shown
 * line not read: toward REPAIRED, the direction that reports. Skipped:
 *
 *  - an HTML comment, where templates keep their hints. An unclosed `<!--`
 *    hides the rest of the body, as it does when rendered. Comments are
 *    stripped before fences are read, so a lone `<!--` shown literally inside
 *    a code block also hides the rest — toward REPAIRED, the direction that
 *    reports;
 *  - a fenced code block, by `lib/markdown-fence.ts`'s grammar (#2130). A
 *    marker opens at ANY indentation, that module's own departure, because a
 *    fence inside a list item is indented by the item and its content need
 *    not be. A fence opened on an indented line closes only on an indented
 *    closer, and one opened at the margin only on a margin closer: a margin
 *    marker after an indented fence is outside the list item, where GitHub
 *    opens a new fence. So a literal ``` in indented code, or a closer at
 *    an indentation this does not expect, hides what follows — toward
 *    REPAIRED;
 *  - any line with leading whitespace. GitHub shows a line indented one to
 *    three spaces, and one continuing a paragraph or a list item, and none
 *    is read: the stated cost of erring one way. No case toward hiding is
 *    known: raw HTML does not provide one, since GitHub escapes `<script>`
 *    and `<style>` and shows their text, and a collapsed `<details>` still
 *    holds the line (its POST /markdown, 2026-11-30).
 *
 * A prefix with nothing after it states nothing and is not a declaration.
 */
export function rescopeDeclaration(body: string): string | null {
  const closed = body.replace(/<!--[\s\S]*?-->/g, comment => comment.replace(/[^\r\n]/g, ""));
  const unclosed = closed.indexOf("<!--");
  const shown = unclosed === -1 ? closed : closed.slice(0, unclosed);
  let fence: FenceOpening | null = null;
  // Whether the open fence's marker was indented; only a closer indented the same way closes it.
  let fenceIndented = false;
  for (const raw of shown.split(/\r?\n/)) {
    const indented = /^( {0,3}\t| {4,})/.test(raw);
    if (fence !== null) {
      if (indented === fenceIndented && closesFence(raw, fence)) fence = null;
      continue;
    }
    const opening = fenceOpening(raw);
    if (opening !== null) {
      fence = opening;
      fenceIndented = indented;
      continue;
    }
    if (!raw.startsWith(RESCOPE_DECLARATION_PREFIX)) continue;
    const text = raw.slice(RESCOPE_DECLARATION_PREFIX.length).trim();
    if (text !== "") return text;
  }
  return null;
}

/**
 * Was this pull request repaired past the round-three step-back, or did its
 * author re-scope?
 *
 * **The threshold is `roundOutcome`'s, not a second one.** Past the step-back
 * means the round the reviewer's at-cap arm fires on or later — round
 * `cap + 1` onward, so round 4 under a cap of 3: the first round run after
 * three were spent, which is the round rule 5 says should not be another
 * repair. Delegating keeps the two from being changed apart.
 *
 * Within the cap the body is never read. Past it, the body decides: a
 * `RESCOPE_DECLARATION_PREFIX` line is a re-scope, its absence a repair.
 *
 * FAILS CLOSED TO UNMEASURED, never to either answer:
 *
 *  - an unreadable round — `roundOutcome` already refuses it;
 *  - an unreadable cap — checked here FIRST, because `roundOutcome` reads a
 *    cap it cannot parse as AT_CAP. That is right for the reviewer (a budget
 *    nobody can read has no room left) and wrong here, where it would report
 *    every pull request as repaired past a step-back nobody can place;
 *  - a body that is not a string, past the cap. Reading it as empty would
 *    report a repair on a body nobody looked at.
 *
 * ## What this does not see
 *
 * **When the line was written.** The body is read as it is now, and GitHub
 * keeps its edit history apart from it, so a `Re-scoped:` line added after
 * the sixth repair reads the same as one written at round three. This is a
 * reading, not a gate: it reports whether the statement rule 5 asks for
 * exists, and whether it is honest stays a judgement — a reviewer's, on the
 * pull request. **Whether a re-scope is real** is the same: the reading
 * checks that something was said, not that it narrowed anything.
 *
 * `scripts/step-back-reading.ts` takes the reading over a repository's pull
 * requests, reading each one's round off its ai-review ledger.
 */
export function repairedPastStepBack(
  rawRound: unknown,
  body: unknown,
  cap: unknown = AI_REVIEW_ROUND_CAP,
): StepBackReading {
  const budget = readRoundNumber(cap);
  if (budget === null) {
    return {
      state: STEP_BACK_UNMEASURED,
      round: readRoundNumber(rawRound),
      declaration: null,
      reason:
        `the round cap read ${describe(cap)}, which is not a round count, so where the ` +
        `step-back falls cannot be placed`,
    };
  }
  const outcome = roundOutcome(rawRound, budget);
  if (outcome.decision === AI_REVIEW_ROUNDS_UNMEASURED || outcome.round === null) {
    return { state: STEP_BACK_UNMEASURED, round: null, declaration: null, reason: outcome.reason };
  }
  const round = outcome.round;
  if (outcome.decision === AI_REVIEW_ROUND_OPEN) {
    return { state: STEP_BACK_NOT_REACHED, round, declaration: null, reason: null };
  }
  if (typeof body !== "string") {
    return {
      state: STEP_BACK_UNMEASURED,
      round,
      declaration: null,
      reason:
        `review round ${round} is past the step-back, and the pull request body read ` +
        `${describe(body)}, so whether the author re-scoped could not be looked for`,
    };
  }
  const declaration = rescopeDeclaration(body);
  if (declaration !== null) {
    return { state: STEP_BACK_RESCOPED, round, declaration, reason: null };
  }
  return {
    state: STEP_BACK_REPAIRED,
    round,
    declaration: null,
    reason:
      `review round ${round} ran after the step-back at round ${budget}, and the pull ` +
      `request body has no \`${RESCOPE_DECLARATION_PREFIX}\` line saying what a further ` +
      `round fixes that round ${budget} did not (AGENTS.md rule 5)`,
  };
}

/**
 * The highest round a pull request's ai-review ledger recorded, or null.
 *
 * Null when the ledger is absent or unreadable, records no rounds, or holds
 * an entry with no readable round number. The last is a refusal and not a
 * skip: an entry whose round is unknown could be the latest one, and the
 * maximum of the rest would then understate the round — reading a pull
 * request past the step-back as one inside it. A ledger truncated from the
 * front keeps its latest entries, so truncation alone does not hide the
 * highest round.
 *
 * **A round is a review run, not a push.** The counter behind the ledger's
 * `round` counts every `pull_request` run, and a label event starts one at
 * the same head, so a round past the cap is an UPPER BOUND on the repairs
 * behind it — the same bound `buildRoundsScript` documents for the reviewer.
 * Measured 2026-11-30 over the 400 newest pull requests on this repository:
 * of 104 whose last round was past the cap, 1 (#3064, round 5) had reviewed
 * only 3 distinct heads. The error runs toward reporting a repair that was a
 * re-run, and it is the reviewer's own count, so the reading and the
 * step-back cannot disagree about which round is which.
 *
 * **One gap runs the other way, toward hiding.** The counter counts a run when
 * it starts; the ledger gains an entry only from a run that reaches the
 * step persisting the round's findings. A run that stops before it — the
 * refusal of a reviewer that modified the tree, say — leaves the ledger a
 * round behind the counter, so a pull request whose fourth run died there
 * reads NOT_REACHED at round 3. Reading the counter's own run list would
 * close it at one more API call per pull request; it is not done here.
 */
export function lastLedgerRound(reading: LedgerReading): number | null {
  if (reading.status !== AI_REVIEW_LEDGER_READ || reading.rounds.length === 0) return null;
  let last = 0;
  for (const entry of reading.rounds) {
    if (entry.round === null) return null;
    if (entry.round > last) last = entry.round;
  }
  return last;
}

/**
 * #4589: whether `login` may record a repeat-finding marker the split gate reads. The pipeline account and the
 * ledger bot (`github-actions`, with or without GraphQL's missing `[bot]`) both do: the ai-review workflow itself
 * writes the repeat reply, so on a live thread (PR #4577) the marker is the ledger bot's, never the pipeline
 * account's. Any other login records nothing. The demotion still rests on the pipeline account's own digest reply.
 */
export function isRepeatMarkerAuthor(login: string, pipelineAccount: string): boolean {
  const l = login.trim().toLowerCase();
  if (l === pipelineAccount.trim().toLowerCase()) return true;
  return l.replace(/\[bot\]$/, "") === AI_REVIEW_LEDGER_BOT_LOGIN_NAME.replace(/\[bot\]$/, "");
}
