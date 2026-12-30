#!/usr/bin/env bun
/**
 * Adjudicate an AI review's findings payload (#675).
 *
 * Usage:
 *   bunx rungate ai-review-findings <path-to-findings.json>     # a consumer
 *   bun bin/rungate.ts ai-review-findings <path>                # this repo
 *
 * The reading, the severity table, the contradiction check and the exit code
 * all live in `lib/scaffold/ai-review-findings.ts` and none of them is
 * restated here. This file exists for ONE reason, and it is a reachability
 * problem rather than a logic one.
 *
 * ## Why a wrapper, when the module already has a `main`
 *
 * `lib/scaffold/ai-review-findings.ts` ends with
 * `if (import.meta.main) process.exit(main(process.argv.slice(2)))` and its
 * `main` is documented as "the CLI the generated workflow step runs". Two
 * things stop that being reachable from a scaffolded project:
 *
 * - **A consumer has no copy of rungate's sources at a path it can name.**
 *   The reader is inside the installed package, and the generated workflow
 *   cannot hardcode `node_modules/rungate/lib/scaffold/…` without becoming a
 *   second declaring position for a path the package controls.
 *   `lib/cli-commands.ts` is the one place that says where a command lives,
 *   and `test/cli-contract.test.ts` holds it to `package.json`'s `files`.
 * - **`import.meta.main` is FALSE under the dispatcher.** `bin/rungate.ts`
 *   rewrites `process.argv` and then `await import(script)` — the import IS
 *   the invocation — so a module guarded on `import.meta.main` loads, runs
 *   nothing, and the dispatcher exits 0. That is a subcommand that reports
 *   success having adjudicated nothing, which is the exact shape of defect
 *   #675 is about. This file calls `main` unconditionally, so there is no
 *   state in which it is dispatched and does not decide.
 *
 * The exit code is the module's, not this file's. `aiReviewExitCode` routes
 * every refusal through `AI_REVIEW_REQUIRED_EXIT` in
 * `lib/scaffold/ai-review-step.ts`, which is the one constant a mutant zeroes
 * — see `test/ai-review-exit-binding.test.ts`. A `process.exit(1)` written
 * here would be a second non-zero exit that the mutation cannot reach, and
 * the case would go green over a refusal that no longer came from the
 * constant.
 *
 * ## The one thing this file supplies rather than forwards (CRC-B4)
 *
 * `aiReviewJuryGate` — the verifier quorum that counts the ballot before a
 * finding is allowed to block. It is handed in here because the reader
 * cannot import it: three mutation batteries copy
 * `lib/scaffold/ai-review-findings.ts` into a scratch directory carrying
 * only its one dependency, and this gate pulls the finding arbiter and the
 * filing gate behind it. A mutant that died on module resolution would
 * report zero findings, which reads exactly like a guard behaving
 * differently.
 *
 * **The ballot directory binds HERE, out of the environment, and never as
 * a third positional.** `argumentsBeyondTheContract` refuses `argv[2]` and
 * up, and one invocation it catches is a changed-file path containing a
 * space that an unquoted expansion word-split in two (CF-6 in
 * `test/ai-review-changed-files-step.test.ts`). Widening the argv contract
 * by one slot to carry a ballot would make that refusal an accepted argv
 * whose second half is read as a directory, so the refusal keeps its full
 * width and the path arrives by a channel word-splitting cannot reach.
 *
 * With no `AI_REVIEW_BALLOT_DIR_ENV` set, the gate handed over is `null`
 * and the reader behaves exactly as it did before the group existed. There
 * is no third state: a ballot directory nothing can read is impossible
 * here rather than refused, because the reader never learns a path it has
 * no gate for. `test/ai-review-findings-command.test.ts` holds this file
 * to supplying the gate when the variable is set.
 *
 * ## The second thing it supplies (CRC-N4, #1586)
 *
 * `aiReviewSuppressionGate` — the "no repeats" subtraction. Same reasoning
 * as the jury, twice over: `lib/ai-review-suppression.ts` pulls
 * `lib/ai-review-rounds.ts` behind it, which the batteries do not copy, and
 * it reads the CHECKOUT, which a reader running from a scratch directory
 * does not have.
 *
 * Since AC-1 it takes ONE path, and the collapse from two is not a loss.
 * The ledger needed a pair — bytes, plus a state file saying why the bytes
 * were absent — because an absent snapshot could mean three different
 * things. The thread list is itself the reading: it is written only when the
 * fetch completed, so absent means exactly "not read", and the adjudicator
 * names that rather than suppressing nothing in silence. Unset the variable
 * and the gate is `null`: a consumer on an older scaffold gets the
 * pre-#1586 reading, not a quiet "nothing was a repeat".
 *
 * **A blocking finding never reaches this gate.**
 * `findingMustAlwaysBeReported` filters first, inside the reader, so no
 * answer the gate could give can drop one. That is a structural exemption
 * rather than a rule the gate is trusted with, and it is a declared
 * deviation from CRC-N4 as written — see the deviations table in
 * `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`.
 */
import { aiReviewJuryGate, recordIdentifierDemotions, verifierDemotionGate } from "../lib/ai-review-jury";
import { prepareReplay } from "../lib/ai-review-replay";
import { AI_REVIEW_CHECKOUT_ROOT_UNMEASURED, productionSuppression, suppressionCheckoutRoot } from "../lib/ai-review-suppression";
import { main, readAiReviewLineCounts } from "../lib/scaffold/ai-review-findings";
import {
  AI_REVIEW_BALLOT_DIR_ENV,
  AI_REVIEW_LINE_COUNTS_PATH_VAR,
  AI_REVIEW_SPLIT_REPLAY_MARKER,
  AI_REVIEW_SPLIT_REPLAY_VAR,
  AI_REVIEW_THREADS_PATH_VAR,
} from "../lib/scaffold/ai-review-step";

// #4365: `--replay --repo <owner/name> --pr <n> [--round <k>]` builds the split-gate replay's two
// files from the PR, the way the workflow does, and points the environment at them. It runs before
// anything below reads `AI_REVIEW_THREADS_PATH`, and rewrites `process.argv` to the payload's path. Without `--replay` it touches nothing.
await prepareReplay(process.argv.slice(2));

const ballotDir = process.env[AI_REVIEW_BALLOT_DIR_ENV];
const jury =
  ballotDir === undefined || ballotDir === ""
    ? null
    : (blocking: readonly unknown[]) => aiReviewJuryGate(blocking, ballotDir);

// CRC-B4 (#3717): the same ballot directory decides a marked existence claim
// absent at head and base. `ai-review-threads.ts` builds the same gate, so the
// finding that is demoted here opens no thread there.
const verifierDemotion = ballotDir === undefined || ballotDir === "" ? null : verifierDemotionGate(ballotDir);

// Assembled in `lib/`, not here. This command and `ai-review-threads.ts` must
// form the SAME gate from the same file, and two hand-written literals is how
// `anchorOccurrences` reached one of them and not the other (#1861 round 4).
// #2257: the checkout by name. The generated step runs this outside the
// checkout on purpose, so the working directory is not the checkout; it is
// the fallback only for a step generated before the variable was set. Resolved
// in `lib/`, as the poster resolves it (#2669).
// #4368: no variable is no checkout (null), never the working directory: every
// reader behind `productionSuppression` is blind then, and this says so.
const root = suppressionCheckoutRoot();
if (root === null) console.log(`::warning title=AI review checkout::ai-review-findings: ${AI_REVIEW_CHECKOUT_ROOT_UNMEASURED}`);
// #1883: `linesOf` reads the same checkout, so a finding's population is counted by its search.
// CRC-N7 (#1818): `populationOwed` reads the same thread list, and so does
// CRC-B8's `findingsUnanswered` (#2832), and `recurrence` (#3276).
const {
  gate: suppress,
  linesOf: citedLines,
  populationOwed,
  findingsUnanswered,
  recurrence,
  splitDemotion,
  managedDemotion,
} = productionSuppression(process.env[AI_REVIEW_THREADS_PATH_VAR], root);

// One line, and `process.exit(main(` is load-bearing text: AC-4 in
// `test/ai-review-findings-command.test.ts` reads it to prove this file
// declares no exit code of its own. Wrapping the call across lines makes
// that case red for a formatting reason, which is worth knowing before
// reformatting it.
// #1357: the changed files' line counts, written before the reviewer ran. Bound
// here out of the environment for the ballot's reason: a third positional would
// turn AC-9b's refusal of a word-split path into an accepted argv. Unset, it is
// NOT_SUPPLIED and nothing is judged on its line.
const lineCounts = readAiReviewLineCounts(process.env[AI_REVIEW_LINE_COUNTS_PATH_VAR]);

// #4062: a REPLAY of a round the unchanged-diff step repeats re-reads that round's
// findings against today's threads for ONE question, whether a split has since
// taken every blocking finding. Every other gate is dropped, so the answer is the
// split gate's alone, and `recordIdentifierDemotions` (which appends ledger rows,
// and a replay must not write) never runs. `citedLines` stays, for the split
// gate's reading. The marker line is how the step knows THIS reader honoured the
// mode: a release from before it ignores the variable and prints no marker, and
// the step then keeps the red.
const replay = process.env[AI_REVIEW_SPLIT_REPLAY_VAR] === "1";
if (replay) console.log(AI_REVIEW_SPLIT_REPLAY_MARKER);
// ADR-055 (CRC-N11): the managed-file demotion is the one other gate a replay keeps. It writes nothing and reads
// the base ref, the diff and the head's text (`headLinesOf`); `prepareReplay` names the base ref when the runner did not (lib/ai-review-replay.ts).
const gates = replay
  ? { jury: null, suppress: null, owed: null, unanswered: null, recurrence: null, onDemotion: null, verifier: null, managed: managedDemotion }
  : { jury, suppress, owed: populationOwed, unanswered: findingsUnanswered, recurrence, onDemotion: recordIdentifierDemotions, verifier: verifierDemotion, managed: managedDemotion };

process.exit(main(process.argv.slice(2), gates.jury, gates.suppress, citedLines, lineCounts, gates.owed, gates.unanswered, gates.recurrence, gates.onDemotion, gates.verifier, splitDemotion, gates.managed));
