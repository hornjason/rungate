/**
 * CRC-N4 "no repeats", in the deployed adjudication path (#1586).
 *
 * `lib/ai-review-rounds.ts` has exported `carryKey`, `suppressRepeats`,
 * `priorFindings` and four siblings since #1351 and **nothing in production
 * called any of them**. This file binds the half that was missing: a gate
 * built in `lib/ai-review-suppression.ts`, handed to the reader by
 * `scripts/ai-review-findings.ts`, in the path `bunx rungate
 * ai-review-findings` runs.
 *
 * ## The acceptance, as amended on the issue
 *
 * Two cases, and the second one is the reason the first is safe:
 *
 * - **AS-1** a planted prior **ADVISORY** that still applies is not
 *   re-emitted, and a mutant that removes the subtraction turns that case
 *   red.
 * - **AS-2** a planted prior **BLOCKING** finding is still re-emitted and
 *   **still blocks**, and a mutant that removes the EXEMPTION proves the
 *   exemption is what did it — asserting on the resulting `blocked` and the
 *   surviving severities, not on a count. A count can stay right while the
 *   verdict moves, and the verdict is the thing that gates.
 *
 * The original wording asked only for the first. Built as written it
 * specifies a GREEN CHECK OVER A LIVE DEFECT, which was measured on the real
 * functions before any of this was written: a round-1 blocking finding,
 * re-reported on round 2 exactly as `buildReviewPrompt` instructs, run
 * through `suppressRepeats` with the ledger's keys, gives
 * `kept: 0, suppressed: 1, severity of what survives: []` → `blocked: false`
 * → `CLEAN`. `AS-6` below is that measurement, executed.
 *
 * ## Two halves that had to land together
 *
 * Supplying `lineTextFor` makes this round's keys SYMMETRIC with the
 * ledger's — before it, every key the adjudicator formed was `n:<line>` and
 * every key the ledger held was `t:<text>`, so the dedupe silently matched
 * nothing (`AS-5`). The blocking exemption is what stops that symmetry from
 * dropping a live finding. A tree carrying the first without the second is a
 * tree where a blocking repeat greens, so they are in one commit and `AS-6`
 * is the measurement that says why.
 *
 * ## The ordering guard
 *
 * The deployed job runs `ai-review-carry` → the reviewer →
 * `ai-review-persist`, **which writes this round into the ledger** →
 * `ai-review-run`. A gate fetching the ledger itself would read this round's
 * own findings as prior and report CLEAN forever. The snapshot is taken at
 * the carry step and carries `taken_before_round=<N>`; `AS-4` plants a
 * snapshot taken at PERSIST instead and asserts it is refused, with a mutant
 * that removes the guard suppressing this round against itself.
 */

import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { spawnSync } from "child_process";

import {
  AI_REVIEW_PRIOR_MEASURED,
  carryKey,
  normaliseLineText,
  priorFindings,
  readLedger,
  suppressRepeats,
  type ReviewFinding,
} from "../lib/ai-review-rounds";
import {
  AI_REVIEW_CHECKOUT_ROOT_UNMEASURED,
  MANAGED_ALWAYS_EMITTED_JOBS,
  aiReviewSuppressionGate,
  baseRefLineReader,
  checkoutLineReader,
  checkoutLineText,
  managedDemotionFromCheckout,
  managedFileDemotion,
  parseDiffHunks,
  productionSuppression,
  priorKeysFrom,
  readOrNull,
  suppressionCheckoutRoot,
} from "../lib/ai-review-suppression";
import {
  THREADS_NOT_A_LIST,
  THREADS_NOT_READ,
  THREADS_UNPARSEABLE,
  postReviewThreads,
} from "../lib/ai-review-threads";
import {
  AI_REVIEW_OUTCOME_LINE,
  AI_REVIEW_SUPPRESSED_TITLE,
  AI_REVIEW_SUPPRESSED_UNMEASURED_TITLE,
  aiReviewExitCode,
  aiReviewScopeLine,
  findingMustAlwaysBeReported,
  readAiReviewFindings,
  severityBlocks,
  threadBody,
  type AiReviewSuppressionGate,
} from "../lib/scaffold/ai-review-findings";
import { WORKFLOW_OVERRIDE_COMMENT } from "../lib/scaffold/managed-workflow";
import {
  AI_REVIEW_CARRY_ABSENT,
  AI_REVIEW_CARRY_READ,
  AI_REVIEW_CARRY_STATE_KEY,
  AI_REVIEW_CARRY_STEP_NAME,
  AI_REVIEW_CARRY_UNMEASURED,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_LEDGER_IDENTITY_V1,
  AI_REVIEW_LEDGER_MARKER,
  AI_REVIEW_LEDGER_SNAPSHOT_PATH_VAR,
  AI_REVIEW_LEDGER_TEXT_FIELD,
  AI_REVIEW_RUN_STEP_NAME,
  AI_REVIEW_SNAPSHOT_ROUND_KEY,
  AI_REVIEW_CHECKOUT_ROOT_VAR,
  AI_REVIEW_THREADS_PATH_VAR,
  AI_REVIEW_THREADS_STEP_NAME,
  AI_REVIEW_VERDICT_KEY,
} from "../lib/scaffold/ai-review-step";

const ROOT = join(import.meta.dir, "..");
const LIB = join(ROOT, "lib");
/** The emitted workflow, which is where the step ORDER is decided (AS-4). */
const WORKFLOW = join(ROOT, ".github", "workflows", "ai-review.yml");

let SCRATCH: string;

beforeAll(() => {
  SCRATCH = mkdtempSync(join(tmpdir(), "ai-review-suppression-"));
});

afterAll(() => {
  if (SCRATCH) rmSync(SCRATCH, { recursive: true, force: true });
});

// ── fixtures ─────────────────────────────────────────────────────────────

/**
 * The text at the cited line, in the checkout AND in the ledger's record of
 * it. One constant, because the entire mechanism is those two agreeing: if
 * the fixture let them drift, every case below would pass by suppressing
 * nothing and `AS-5` would have nothing to be a control for.
 */
const CITED_LINE = "  await symlink(target, path);";
const CITED_FILE = "lib/example.ts";
const CITED_AT = 4;

function checkout(name: string): string {
  const dir = join(SCRATCH, `checkout-${name}`);
  mkdirSync(join(dir, dirname(CITED_FILE)), { recursive: true });
  const lines = Array.from({ length: 10 }, (_, i) => `// filler ${i}`);
  lines[CITED_AT - 1] = CITED_LINE;
  writeFileSync(join(dir, CITED_FILE), lines.join("\n"));
  return dir;
}

function advisory(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    severity: "low",
    file: CITED_FILE,
    line: CITED_AT,
    summary: "the variable could be named better",
    ...over,
  };
}

function blocking(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    severity: "high",
    file: CITED_FILE,
    line: CITED_AT,
    summary: "unsafe link creation",
    failure_scenario: "a caller follows the link out of the checkout",
    ...over,
  };
}

/** A ledger comment body in exactly the shape the persist step writes. */
function ledgerBody(entries: unknown): string {
  return [
    AI_REVIEW_LEDGER_MARKER,
    "",
    "### AI review findings ledger",
    "",
    "```json",
    JSON.stringify(entries, null, 2),
    "```",
    "",
  ].join("\n");
}

function round(n: number, findings: Record<string, unknown>[]): Record<string, unknown> {
  return {
    at: "2026-10-24T12:00:00Z",
    sha: "a".repeat(40),
    run: "1",
    attempt: "1",
    round: n,
    identity: AI_REVIEW_LEDGER_IDENTITY_V1,
    [AI_REVIEW_FINDINGS_KEY]: findings.map(f => ({
      ...f,
      [AI_REVIEW_LEDGER_TEXT_FIELD]: CITED_LINE,
    })),
  };
}

/** The snapshot exactly as `buildCarryScript` writes it: header, then body. */
function snapshotOf(takenBeforeRound: number, body: string): string {
  return `${AI_REVIEW_SNAPSHOT_ROUND_KEY}=${takenBeforeRound}\n${body}`;
}

function carryFile(state: string): string {
  return `${AI_REVIEW_CARRY_STATE_KEY}=${state}\n`;
}

function payloadOf(verdict: string, findings: Record<string, unknown>[]): string {
  return JSON.stringify({
    [AI_REVIEW_VERDICT_KEY]: verdict,
    [AI_REVIEW_FINDINGS_KEY]: findings,
  });
}

/**
 * The thread list exactly as the carry step writes it — the REAL poster's
 * body, marker and all, around the REAL key.
 *
 * Built from `threadBody` and `carryKey` rather than from a literal, because
 * the mechanism under test is those two agreeing across a round trip. A
 * hand-written marker would keep every case below green through a change to
 * either side, which is the shape #1586 spent seven months in.
 */
function threadsOf(
  entries: Array<{ finding?: Record<string, unknown>; resolved?: boolean; key?: string | null }>,
): string {
  return JSON.stringify(
    entries.map(e => {
      const key =
        e.key !== undefined ? e.key : carryKey(e.finding ?? advisory(), CITED_LINE);
      return { isResolved: e.resolved === true, body: threadBody(e.finding ?? advisory(), key) };
    }),
  );
}

/** One OPEN thread for a finding the reviewer is about to raise again. */
const raisedBefore = (finding: Record<string, unknown> = advisory()) => threadsOf([{ finding }]);

/** The gate as the wrapper builds it, over an in-memory thread list. */
function gate(opts: {
  threads?: string | null;
  root?: string;
  withLineText?: boolean;
  withOccurrences?: boolean;
}): AiReviewSuppressionGate {
  const root = opts.root ?? checkout("default");
  const reader = checkoutLineReader(root);
  return aiReviewSuppressionGate({
    // `undefined` means "a pull request with no threads" — MEASURED and
    // empty. `null` is the separate statement that the list was not read,
    // and a default that collapsed them would make every refusal row below
    // pass for the wrong reason.
    threads: opts.threads === undefined ? "[]" : opts.threads,
    lineTextFor:
      opts.withLineText === false ? () => undefined : reader.lineTextFor,
    // Wired by default because the production caller wires it
    // (`scripts/ai-review-findings.ts`). `withOccurrences: false` is the
    // unwired consumer, and AS-13d is the case that drives it.
    anchorOccurrences:
      opts.withOccurrences === false ? undefined : reader.occurrencesOf,
  });
}

// ── AS-0: the mutation bindings exist exactly once ───────────────────────
//
// Asserted before any battery runs, because a `String.replace` that matched
// nothing produces a mutant identical to the real source, and a battery over
// two identical modules reports a clean row having witnessed nothing.

const SUBTRACTION_BINDING = "const kept = list.filter((_, i) => repeatOf[i] === null);";
const SUBTRACTION_MUTANT = "const kept = list;";

const EXEMPTION_BINDING = "return severityBlocks(severity) !== false;";
const EXEMPTION_MUTANT = "return false;";

const PRIOR_SET_BINDING = "return { status: \"MEASURED\", keys: reading.threads.map(t => t.key) };";
const PRIOR_SET_MUTANT = "return { status: \"MEASURED\", keys: [] };";

describe("AS-0: each mutated binding is the only one of its kind", () => {
  test("AS-0a: the subtraction and the exemption appear exactly once each", () => {
    const source = readFileSync(join(LIB, "scaffold", "ai-review-findings.ts"), "utf-8");
    expect(source.split(SUBTRACTION_BINDING).length - 1).toBe(1);
    expect(source.split(EXEMPTION_BINDING).length - 1).toBe(1);
  });

  test("AS-0b: the prior set is formed in exactly one place", () => {
    const source = readFileSync(join(LIB, "ai-review-suppression.ts"), "utf-8");
    expect(source.split(PRIOR_SET_BINDING).length - 1).toBe(1);
    // AC-5: the dormant ledger reader is GONE, not merely uncalled. It was
    // kept "until AC-5 stops writing the snapshot it parses", and that has
    // now happened, so a reader left behind would parse a file no step
    // writes. The earlier form of this assertion counted its call sites and
    // required the declaration to exist, which is why the dead code survived
    // review for as long as it did: a guard that pins something in place
    // cannot also notice when it should go.
    for (const gone of ["ledgerPriorKeysFrom", "readSnapshot", "carryStateOf"]) {
      expect(
        source,
        `${gone} parses a file the carry step no longer writes (AC-5)`,
      ).not.toContain(`export function ${gone}(`);
    }
  });

  test("AS-0c: the exemption is the only place the reader decides what to offer", () => {
    const source = readFileSync(join(LIB, "scaffold", "ai-review-findings.ts"), "utf-8");
    // A second site deciding the same question would hold every case up
    // under a mutation of the first — two deciders that agree
    // (`.claude/rules/checks-must-be-able-to-fail.md`, the fourth shape).
    expect(source.split("findingMustAlwaysBeReported(").length - 1).toBe(2);
  });
});

/**
 * A copy of the reader whose own source is `mutate(source)` and whose one
 * relative import is redirected at the real module in this tree.
 *
 * `lib/scaffold/ai-review-findings.ts` has exactly one sibling specifier,
 * `./ai-review-step`, and three OTHER mutation batteries already copy it into
 * scratch directories carrying only that. Rewriting rather than copying keeps
 * this battery from being the one that has to be taught about a new
 * dependency — and a mutant that died on module resolution reports zero
 * findings, which reads exactly like a guard behaving differently.
 */
async function mutantReader(
  name: string,
  mutate: (source: string) => string,
): Promise<typeof import("../lib/scaffold/ai-review-findings")> {
  const dir = join(SCRATCH, `mutant-${name}`);
  mkdirSync(dir, { recursive: true });
  const source = readFileSync(join(LIB, "scaffold", "ai-review-findings.ts"), "utf-8");
  const mutated = mutate(source);
  expect(mutated, `the mutation for ${name} did not change the reader`).not.toBe(source);
  const rewritten = mutated.replace(
    /from "\.\/ai-review-step"/g,
    `from "${join(LIB, "scaffold", "ai-review-step")}"`,
  );
  expect(rewritten, `the ${name} mutant kept a relative sibling import`).not.toBe(mutated);
  const path = join(dir, "ai-review-findings.ts");
  writeFileSync(path, rewritten);
  return (await import(path)) as typeof import("../lib/scaffold/ai-review-findings");
}

/** The same, for the gate module. Its siblings are rewritten the same way. */
async function mutantGate(
  name: string,
  mutate: (source: string) => string,
): Promise<typeof import("../lib/ai-review-suppression")> {
  const dir = join(SCRATCH, `mutant-gate-${name}`);
  mkdirSync(dir, { recursive: true });
  const source = readFileSync(join(LIB, "ai-review-suppression.ts"), "utf-8");
  const mutated = mutate(source);
  expect(mutated, `the mutation for ${name} did not change the gate`).not.toBe(source);
  const rewritten = mutated
    .replace(/from "\.\/scaffold\//g, `from "${join(LIB, "scaffold")}/`)
    .replace(/from "\.\/(?!scaffold)/g, `from "${LIB}/`);
  expect(rewritten, `the ${name} gate mutant kept a relative sibling import`).not.toBe(mutated);
  const path = join(dir, "ai-review-suppression.ts");
  writeFileSync(path, rewritten);
  return (await import(path)) as typeof import("../lib/ai-review-suppression");
}

// ── AS-1: a prior ADVISORY that still applies is not re-emitted ──────────

describe("AS-1: the planted prior advisory is suppressed, and the subtraction is what did it", () => {
  const threads = raisedBefore();
  const payload = payloadOf("PASS", [advisory()]);

  test("AS-1a: it is named in the suppressed set and absent from the report", () => {
    const reading = readAiReviewFindings(payload, undefined, gate({ threads }));

    expect(reading.suppressionUnmeasured).toBeNull();
    expect(reading.suppressedReported).toHaveLength(1);
    expect(reading.suppressedReported[0]).toMatchObject({ summary: advisory().summary });
    expect(reading.suppressionReasons).toHaveLength(1);
    expect(reading.suppressionReasons[0]).toContain(CITED_FILE);
    // Dropped EVERYWHERE, not filtered out of one projection.
    expect(reading.reported).toEqual([]);
    expect(reading.blockingReported).toEqual([]);
    expect(reading.outcome).toBe("CLEAN");
  });

  test("AS-1b: removing the subtraction turns AS-1a red", async () => {
    const mutant = await mutantReader("subtraction", s =>
      s.replace(SUBTRACTION_BINDING, SUBTRACTION_MUTANT),
    );
    const forged = mutant.readAiReviewFindings(payload, undefined, gate({ threads }));

    // Same input, opposite reading: the finding is back in the report.
    expect(forged.reported).toHaveLength(1);
    expect(readAiReviewFindings(payload, undefined, gate({ threads })).reported).toEqual([]);
  });

  test("AS-1c: a prior round raising something ELSE suppresses nothing", () => {
    // The vacuity control. Every assertion above would also hold if the gate
    // suppressed unconditionally, and this is the input that tells them
    // apart — same rig, one OPEN thread, a key that does not match.
    //
    // #1168 MOVED THE LINE, and the move is the point rather than an
    // accommodation. This control used to plant a different summary at the
    // SAME file and line, which is no longer "something else": measured over
    // 25 merged pull requests, every one of the eight same-anchor collisions
    // was one defect restated and none was a new finding at an old line, so
    // the gate now reads that shape as a repeat. The control keeps all of its
    // power — a gate that suppressed unconditionally still fails here —
    // because a DIFFERENT ANCHOR is what "a different finding" has to mean
    // once wording stops being part of the identity.
    //
    // The anchor is varied by FILE and not by line: `threadsOf` keys every
    // prior thread with `CITED_LINE` as its line text whatever `line` says,
    // so moving the line alone leaves both sides on the same text anchor and
    // the case would pass for a reason that is not the one written above.
    const other = raisedBefore(advisory({ file: "lib/elsewhere.ts", summary: "a different complaint" }));
    const reading = readAiReviewFindings(payload, undefined, gate({ threads: other }));

    expect(reading.suppressionUnmeasured).toBeNull();
    expect(reading.suppressedReported).toEqual([]);
    expect(reading.reported).toHaveLength(1);
  });
});

// ── AS-2: a prior BLOCKING finding still blocks ──────────────────────────

describe("AS-2: the planted prior blocking finding is re-emitted and still blocks", () => {
  const threads = raisedBefore(blocking());
  const payload = payloadOf("BLOCK", [blocking()]);

  test("AS-2a: it survives the gate, blocks, and is not in the suppressed set", () => {
    const reading = readAiReviewFindings(payload, undefined, gate({ threads }));

    expect(reading.suppressedReported).toEqual([]);
    expect(reading.reported).toHaveLength(1);
    expect(reading.blockingReported).toHaveLength(1);
    expect(reading.blocked).toBe(true);
    expect(reading.outcome).toBe("BLOCKED");
    expect(aiReviewExitCode(reading)).not.toBe(0);
  });

  test("AS-2b: removing the EXEMPTION drops the blocking finding and un-blocks", async () => {
    const mutant = await mutantReader("exemption", s =>
      s.replace(EXEMPTION_BINDING, EXEMPTION_MUTANT),
    );
    const forged = mutant.readAiReviewFindings(payload, undefined, gate({ threads }));

    // The assertion is `blocked` and the surviving SEVERITIES, not a count.
    // A count can stay right while the thing that gates moves.
    expect(forged.blocked).toBe(false);
    expect(forged.blockingReported).toEqual([]);
    expect(
      (forged.reported ?? []).map(f => (f as ReviewFinding).severity),
      "the mutant's surviving severities — the measurement in the predicate's docblock",
    ).toEqual([]);

    // And the real reader, over the same bytes, blocks.
    const real = readAiReviewFindings(payload, undefined, gate({ threads }));
    expect(real.blocked).toBe(true);
    expect(real.outcome).toBe("BLOCKED");
  });

  test("AS-2c: under a BLOCK verdict the mutant lands on CONTRADICTION, not CLEAN", async () => {
    // PREDICTED `CLEAN`; MEASURED `CONTRADICTION`. Worth keeping as a case
    // rather than correcting silently, because it names a SECOND guard
    // standing where the exemption stands.
    //
    // `agreed` compares the reviewer's word against the post-suppression
    // blocking count, so `BLOCK` over a payload the mutant emptied is
    // #1178's contradiction and still exits non-zero. The exemption is
    // therefore not the only thing holding this particular input up — which
    // is exactly what a battery is for, and it does not survive the input in
    // `AS-2d`.
    const mutant = await mutantReader("exemption", s =>
      s.replace(EXEMPTION_BINDING, EXEMPTION_MUTANT),
    );
    const forged = mutant.readAiReviewFindings(payload, undefined, gate({ threads }));
    expect(forged.outcome).toBe("CONTRADICTION");
    expect(mutant.aiReviewExitCode(forged)).not.toBe(0);
  });

  test("AS-2d: with a PASS verdict the mutant turns a refusal into a GREEN check", async () => {
    // The input `AS-2c` showed was missing, and the one the exemption is
    // actually load-bearing for. A reviewer that re-reports a carried
    // `high` finding while writing `PASS` — it believes the issue is minor
    // or settled — disagrees with the severity table. Today that is a
    // CONTRADICTION and the check is red. Under the mutant the finding is
    // suppressed, nothing blocks, the word and the payload agree, and the
    // run exits 0 over a defect an earlier round blocked on.
    //
    // The disagreement is not hypothetical: the `agreed` computation's own
    // docblock records it at roughly 6 of 20 runs.
    const disagreeing = payloadOf("PASS", [blocking()]);
    const mutant = await mutantReader("exemption", s =>
      s.replace(EXEMPTION_BINDING, EXEMPTION_MUTANT),
    );

    const real = readAiReviewFindings(disagreeing, undefined, gate({ threads }));
    const forged = mutant.readAiReviewFindings(disagreeing, undefined, gate({ threads }));

    expect(real.blocked).toBe(true);
    expect(aiReviewExitCode(real)).not.toBe(0);

    expect(forged.blocked).toBe(false);
    expect(forged.outcome).toBe("CLEAN");
    expect(mutant.aiReviewExitCode(forged)).toBe(0);
  });

  test("AS-2e: an UNRECOGNISED severity is protected too", () => {
    // `severityBlocks` answers true / false / null, and only an explicit
    // `false` is offered. `null` is "nobody classified this", which must not
    // become the way round the exemption.
    const odd = blocking({ severity: "spicy" });
    expect(severityBlocks("spicy")).toBeNull();
    expect(findingMustAlwaysBeReported(odd)).toBe(true);

    const reading = readAiReviewFindings(
      payloadOf("BLOCK", [odd]),
      undefined,
      gate({ threads: raisedBefore(odd) }),
    );
    expect(reading.suppressedReported).toEqual([]);
  });
});

// ── CRC-N4, as Jason reworded it on 2026-11-21 (#2552) ───────────────────
//
// "No repeats of advisory findings already posted; a blocking finding is
// re-reported until it is fixed." AS-1 and AS-2 above carry the mutations;
// this describe is the criterion's own claim over the deployed reader, one
// case per clause except one. "Until it is fixed" is decided before the
// reviewer runs, by the carry step, not by this gate: a prior finding whose
// cited line is unchanged is handed to the reviewer to re-report, and one
// whose line has changed is dropped. That clause's witness is AC-C2 in
// test/ai-review-carry-forward.test.ts ("an unchanged cited line carries the
// finding" / "a cited line whose text has CHANGED drops the finding"). The
// gate cannot see it — a round with no findings never reaches it (#2593
// review round 1) — so no case here pretends to.

describe("CRC-N4: an advisory finding already posted is not reported again; a blocking one is re-reported until it is fixed", () => {
  test("an advisory finding raised again at a place an earlier round posted is not reported, and is named as suppressed", () => {
    const reading = readAiReviewFindings(payloadOf("PASS", [advisory()]), undefined, gate({ threads: raisedBefore() }));

    expect(reading.reported).toEqual([]);
    expect(reading.suppressedReported).toHaveLength(1);
    expect(reading.outcome).toBe("CLEAN");
  });

  test("the same advisory reworded is still the same place, so it is still not reported again", () => {
    // The key is file + the TEXT of the cited line (#1168): the reviewer
    // rewords on essentially every re-raise, so a wording-keyed match would
    // never fire.
    const reworded = advisory({ summary: "this name does not say what the value holds" });
    const reading = readAiReviewFindings(payloadOf("PASS", [reworded]), undefined, gate({ threads: raisedBefore() }));

    expect(reading.reported).toEqual([]);
    expect(reading.suppressedReported).toHaveLength(1);
  });

  test("a blocking finding raised again is re-reported and blocks, every round it is raised", () => {
    // The history GROWS, as the carry step's thread list does: round N reads
    // the N-1 threads the earlier rounds posted for this finding, so a defect
    // that only appears against a longer history is not hidden behind three
    // byte-identical calls (#2593 review round 1).
    for (const roundNo of [2, 3, 4]) {
      const threads = threadsOf(Array.from({ length: roundNo - 1 }, () => ({ finding: blocking() })));
      const reading = readAiReviewFindings(payloadOf("BLOCK", [blocking()]), undefined, gate({ threads }));
      expect(reading.suppressedReported, `round ${roundNo}`).toEqual([]);
      expect(reading.blockingReported, `round ${roundNo}`).toHaveLength(1);
      expect(reading.outcome, `round ${roundNo}`).toBe("BLOCKED");
      expect(aiReviewExitCode(reading), `round ${roundNo}`).not.toBe(0);
    }
  });
});

// ── AS-3: an unreadable or absent history suppresses NOTHING ─────────────

describe("AS-3: every refusal reports everything, and says a different thing", () => {
  const payload = payloadOf("PASS", [advisory()]);

  /**
   * AC-4, as a table: *"an unreadable thread list is UNMEASURED by name,
   * distinguishable from 'no earlier findings'."*
   *
   * Four inputs, three facts, and the third column is the fact each
   * establishes. A list nobody wrote and a list that is the empty string are
   * the SAME fact — "it was not read" — and asserting they print differently
   * would be asserting that one event reports as two.
   *
   * Dropping from the ledger's eight rows to these is not a loss of coverage.
   * Five of the eight were ways for a PAIR of files to disagree about why one
   * of them was absent; the thread list is its own reading, so those states do
   * not exist to be confused.
   */
  const refusals: Array<[string, string | null, string]> = [
    ["a list nobody wrote", null, THREADS_NOT_READ],
    ["a file with no bytes in it", "", THREADS_NOT_READ],
    ["a write cut off halfway", '[{"isResolved": false, "body": "half', THREADS_UNPARSEABLE],
    ["a GraphQL error object", '{"errors":[{"message":"Bad credentials"}]}', THREADS_NOT_A_LIST],
  ];

  for (const [what, threads] of refusals) {
    test(`AS-3: ${what} suppresses nothing and names itself`, () => {
      const reading = readAiReviewFindings(payload, undefined, gate({ threads }));
      expect(reading.suppressedReported).toEqual([]);
      expect(reading.reported).toHaveLength(1);
      expect(reading.suppressionUnmeasured, what).not.toBeNull();
    });
  }

  test("AS-3i: one sentence per FACT, and no two facts share one", () => {
    // "Could not parse" and "there was nothing to carry" becoming one
    // observation is #1568. Distinct refusals printing one sentence is the
    // same defect with a larger population, so the distinctness is asserted
    // rather than hoped for — and so is the agreement inside each group,
    // which is what stops a later edit making one of them unique by accident.
    const byFact = new Map<string, Set<string | null>>();
    for (const [, threads, fact] of refusals) {
      const said = readAiReviewFindings(payload, undefined, gate({ threads })).suppressionUnmeasured;
      byFact.set(fact, (byFact.get(fact) ?? new Set()).add(said));
    }
    for (const [fact, said] of byFact) {
      expect(said.size, `${fact} printed more than one sentence`).toBe(1);
    }
    const sentences = [...byFact.values()].map(s => [...s][0]);
    expect(new Set(sentences).size).toBe(byFact.size);
    expect(byFact.size).toBe(3);
    // And the sentence the reader prints is the one the module declares —
    // not a paraphrase that drifted. A `toContain` would go green on a
    // message narrowed to say less.
    for (const [, threads, fact] of refusals) {
      expect(
        readAiReviewFindings(payload, undefined, gate({ threads })).suppressionUnmeasured,
      ).toContain(fact);
    }
  });

  test("AS-3j: an EMPTY list is MEASURED-with-no-keys, not a refusal", () => {
    // Round one of every pull request. It must NOT print the unmeasured
    // warning — a warning that fires on every first round is a warning
    // nobody reads, and this is the state the whole AC-4 split exists to
    // keep apart from a failed fetch.
    const reading = readAiReviewFindings(payload, undefined, gate({ threads: "[]" }));
    expect(reading.suppressionUnmeasured).toBeNull();
    expect(reading.suppressedReported).toEqual([]);
    expect(reading.reported).toHaveLength(1);
  });

  test("AS-3k: a gate that throws reports everything", () => {
    const reading = readAiReviewFindings(payload, undefined, () => {
      throw new Error("the history is on fire");
    });
    expect(reading.suppressedReported).toEqual([]);
    expect(reading.reported).toHaveLength(1);
    expect(reading.suppressionUnmeasured).toContain("the history is on fire");
  });

  test("AS-3l: a gate answering about the wrong number of findings is refused whole", () => {
    const reading = readAiReviewFindings(payloadOf("PASS", [advisory(), advisory()]), undefined, () => ({
      repeat: ["only one answer"],
      unmeasured: null,
    }));
    expect(reading.suppressedReported).toEqual([]);
    expect(reading.reported).toHaveLength(2);
    expect(reading.suppressionUnmeasured).toContain("could be matched");
  });

  test("AS-3m: no gate at all is the pre-#1586 reading", () => {
    const reading = readAiReviewFindings(payload);
    expect(reading.suppressedReported).toEqual([]);
    expect(reading.suppressionUnmeasured).toBeNull();
    expect(reading.reported).toHaveLength(1);
  });
});

// ── AS-4: self-suppression, prevented by step order rather than a guard ──

describe("AS-4: the list is taken before this round can add to it", () => {
  const payload = payloadOf("PASS", [advisory()]);

  test("AS-4a: the list is fetched before EITHER reader of it runs", () => {
    // The ledger needed a provenance header because the persist step wrote
    // this round into the ledger before the adjudicator read it. The thread
    // list has no such header and cannot have one — a thread records no
    // round — so the only thing preventing a payload from suppressing itself
    // is WHERE the list is taken.
    //
    // Measured on the emitted workflow, and it corrected an assumption worth
    // writing down: the POSTER runs BEFORE the adjudicator, not after. So
    // "fetch it late and it will be fine because posting comes last" is
    // false, and a gate that fetched its own list in either reader would
    // read this round's own threads.
    const yml = readFileSync(WORKFLOW, "utf8");
    const at = (name: string) => yml.indexOf(`name: ${name}`);
    const carryAt = at(AI_REVIEW_CARRY_STEP_NAME);
    const runAt = at(AI_REVIEW_RUN_STEP_NAME);
    const postAt = at(AI_REVIEW_THREADS_STEP_NAME);
    expect(carryAt, "the carry step is not in the committed workflow").toBeGreaterThan(-1);
    expect(runAt, "the adjudicator step is not in the committed workflow").toBeGreaterThan(-1);
    expect(postAt, "the thread poster is not in the committed workflow").toBeGreaterThan(-1);

    // The WRITER of the list runs before both readers of it. Either
    // inequality flipping is a round that suppresses its own findings and
    // reports CLEAN, which is why both are here.
    expect(carryAt, "the thread list is fetched after the poster has run").toBeLessThan(postAt);
    expect(carryAt, "the thread list is fetched after the adjudicator has run").toBeLessThan(runAt);
  });

  test("AS-4e: BOTH readers get the list, or the poster re-posts what the gate dropped", () => {
    // AC-3's wiring. `reviewThreadRequests` posts `reading.reported`, so a
    // poster with no gate opens a thread for a finding the adjudicator
    // suppressed — one new copy per push, which is what 11 threads for 3
    // findings looks like. The two steps are separate processes and neither
    // can see the other's answer, so each forms it from the same file.
    const yml = readFileSync(WORKFLOW, "utf8");
    const declarations = yml
      .split("\n")
      .filter(l => new RegExp(`^\\s+${AI_REVIEW_THREADS_PATH_VAR}: \\S`).test(l));
    // Four since #3030: the replies step rewrites the replies just before the adjudicator; five since #4196: the verifier-evidence step reads the sealed list for the same-finding questions.
    expect(
      declarations,
      `the thread list is not declared in the five steps that use it — the carry step writes ` +
        `it, the replies step re-reads its replies, the adjudicator, the poster and the verifier-evidence step each read it, ` +
        `and a step's \`env:\` does not carry forward:\n${declarations.join("\n")}`,
    ).toHaveLength(5);
    expect(new Set(declarations.map(l => l.trim())).size, "the steps name different paths").toBe(1);

    // And the poster's own source forms the gate rather than defaulting to
    // `null`, which is the state it shipped in and the state that looks
    // identical in a workflow diff.
    const poster = readFileSync(join(ROOT, "scripts", "ai-review-threads.ts"), "utf-8");
    // Spelled `productionSuppression(` since #1861 round 4 — the two commands
    // used to write the inputs out by hand and one of them fell behind. The
    // property asserted is unchanged: the poster forms a gate rather than
    // leaving the argument `null`, which is the state it shipped in and the
    // state a workflow diff cannot distinguish. AS-15 holds the factory.
    expect(poster, "the poster builds no suppression gate").toContain("productionSuppression(");
    expect(poster).toContain("readAiReviewFindingsFile(");
  });

  test("AS-4b: the fetch is in the carry step, not in the adjudicator", () => {
    // A gate that fetched its own list would read the threads this round is
    // about to post the moment anybody reorders the steps above. The reader
    // takes a FILE and the whole module touches no network — asserted on the
    // source, because "it does not fetch" has no behaviour to observe.
    const source = readFileSync(join(LIB, "ai-review-suppression.ts"), "utf-8");
    for (const reach of ["fetch(", "curl", "graphql", "https://"]) {
      expect(source, `the gate reaches the network with ${reach}`).not.toContain(reach);
    }
    const yml = readFileSync(WORKFLOW, "utf8");
    const carryAt = yml.indexOf(`name: ${AI_REVIEW_CARRY_STEP_NAME}`);
    const block = yml.slice(carryAt, yml.indexOf("      - name:", carryAt + 10));
    expect(block, "the carry step does not fetch the review threads").toContain("reviewThreads");
  });

  test("AS-4c: a RESOLVED thread still suppresses — the gate asks 'raised', not 'answered'", () => {
    // The disagreement with carry-forward, executed. Carry-forward drops a
    // finding whose thread a human resolved; this gate must NOT, or the act
    // of resolving a thread re-posts it on the next push — a duplicate aimed
    // at the person who just did the work.
    const reading = readAiReviewFindings(
      payload,
      undefined,
      gate({ threads: threadsOf([{ resolved: true }]) }),
    );
    expect(reading.suppressionUnmeasured).toBeNull();
    expect(reading.suppressedReported, "resolving a thread re-opened the finding").toHaveLength(1);
    expect(reading.reported).toEqual([]);
  });

  test("AS-4d: emptying the prior set turns every suppression off", async () => {
    // The mutation behind AS-1 and AS-4c alike. Without it both are satisfied
    // by a gate that suppresses for some other reason, and the row that
    // matters is the SECOND assertion: the real gate, same input, suppresses.
    const mutant = await mutantGate("prior-set", s =>
      s.replace(PRIOR_SET_BINDING, PRIOR_SET_MUTANT),
    );
    const forged = readAiReviewFindings(
      payload,
      undefined,
      mutant.aiReviewSuppressionGate({
        threads: raisedBefore(),
        lineTextFor: mutant.checkoutLineText(checkout("prior-set")),
      }),
    );
    expect(forged.suppressedReported).toEqual([]);
    expect(forged.reported).toHaveLength(1);
    // Not a refusal — MEASURED with nothing in it, which is the dangerous
    // shape: it prints no warning and looks like a round with no repeats.
    expect(forged.suppressionUnmeasured).toBeNull();

    const real = readAiReviewFindings(payload, undefined, gate({ threads: raisedBefore() }));
    expect(real.suppressedReported).toHaveLength(1);
  });
});

// ── AS-5: key symmetry — the half that made the dedupe inert ─────────────

describe("AS-5: without the checkout's line text the keys never meet", () => {
  const threads = raisedBefore();
  const payload = payloadOf("PASS", [advisory()]);

  test("AS-5a: a gate with no lineTextFor suppresses nothing, on an exact repeat", () => {
    const reading = readAiReviewFindings(
      payload,
      undefined,
      gate({ threads, withLineText: false }),
    );
    // This used to be a MEASURED reading that found no repeat — the dangerous
    // shape this comment named: it printed nothing and looked like a round
    // with no repeats. It is what `suppressRepeats` did for the seven months
    // it had no caller, and what the adjudicator did in CI for nine releases
    // (#1872: 0 of 420). Since #2257 the blind gate says it is blind, and
    // still reports the finding.
    expect(reading.suppressionUnmeasured).toContain("no cited line could be read");
    expect(reading.suppressedReported).toEqual([]);
    expect(reading.reported).toHaveLength(1);
  });

  test("AS-5b: the two keys are in different namespaces, and that is why", () => {
    const f = advisory();
    expect(carryKey(f, undefined)).toContain("\u0000n:");
    expect(carryKey(f, CITED_LINE)).toContain("\u0000t:");
    expect(carryKey(f, undefined)).not.toBe(carryKey(f, CITED_LINE));
  });

  test("AS-5c: the same rig WITH lineTextFor suppresses it", () => {
    const reading = readAiReviewFindings(payload, undefined, gate({ threads }));
    expect(reading.suppressedReported).toHaveLength(1);
  });

  test("AS-5d: an unreadable line falls back to the number anchor and is reported", () => {
    const empty = mkdtempSync(join(SCRATCH, "empty-"));
    const reading = readAiReviewFindings(payload, undefined, gate({ threads, root: empty }));
    expect(reading.suppressedReported).toEqual([]);
    expect(reading.reported).toHaveLength(1);
    // #2257: a root holding none of the cited files is the CI shape exactly.
    expect(reading.suppressionUnmeasured).toContain("no cited line could be read");
  });

  test("#2257: a readable cited line keeps the reading MEASURED, so the warning is not unconditional", () => {
    const reading = readAiReviewFindings(payload, undefined, gate({ threads }));
    expect(reading.suppressionUnmeasured).toBeNull();
  });
});

// ── AS-6: the measurement that made the exemption structural ─────────────

describe("AS-6: the unexempted design, executed", () => {
  test("AS-6: suppressRepeats over a re-reported blocking finding keeps nothing", () => {
    // Not an argument in a docblock. The real `suppressRepeats`, the real
    // `priorFindings`, a round-1 blocking finding and the round-2 payload
    // the deployed prompt asks the reviewer to produce.
    const prior = priorFindings(readLedger(ledgerBody([round(1, [blocking()])])));
    expect(prior.status).toBe(AI_REVIEW_PRIOR_MEASURED);
    if (prior.status !== AI_REVIEW_PRIOR_MEASURED) throw new Error("unreachable");

    const reading = suppressRepeats([blocking()], prior.keys, () => CITED_LINE);

    expect(reading.kept).toEqual([]);
    expect(reading.suppressed).toHaveLength(1);
    expect(reading.kept.map(f => (f as ReviewFinding).severity)).toEqual([]);

    // And the consequence: an adjudicator reading that `kept` sees nothing
    // that blocks. `blocked: false`, `CLEAN`, over a defect round 1 blocked
    // on — which is why the exemption filters BEFORE the gate is handed
    // anything, rather than being a rule the gate is trusted to follow.
    const asIfKept = readAiReviewFindings(payloadOf("PASS", []));
    expect(asIfKept.blocked).toBe(false);
    expect(asIfKept.outcome).toBe("CLEAN");
  });
});

// ── AS-7: within-round repeats, and the first occurrence is kept ─────────

describe("AS-7: the same finding twice in one payload", () => {
  test("AS-7: the second is suppressed and the first is reported", () => {
    const reading = readAiReviewFindings(
      payloadOf("PASS", [advisory(), advisory()]),
      undefined,
      gate({ threads: "[]" }),
    );
    expect(reading.reported).toHaveLength(1);
    expect(reading.suppressedReported).toHaveLength(1);
    expect(reading.suppressionUnmeasured).toBeNull();
  });

  test("AS-7b: a blocking finding twice in one payload is reported twice", () => {
    // It never reaches the gate, so the within-round half does not apply to
    // it either. Reporting a blocking finding twice is noise; dropping one
    // is a decision about a merge gate.
    const reading = readAiReviewFindings(
      payloadOf("BLOCK", [blocking(), blocking()]),
      undefined,
      gate({ threads: "[]" }),
    );
    expect(reading.reported).toHaveLength(2);
    expect(reading.blocked).toBe(true);
  });
});

// ── AS-8: the readers under the gate ─────────────────────────────────────

describe("AS-8: the files are read as the carry step writes them", () => {
  test("AS-8c: readOrNull is the only place absent and unreadable collapse", () => {
    expect(readOrNull(undefined)).toBeNull();
    expect(readOrNull("")).toBeNull();
    expect(readOrNull(join(SCRATCH, "nothing-here"))).toBeNull();
    const path = join(SCRATCH, "something-here");
    writeFileSync(path, "contents");
    expect(readOrNull(path)).toBe("contents");
  });

  test("AS-8d: checkoutLineText refuses a path that escapes the root", () => {
    const root = checkout("escape");
    const read = checkoutLineText(root);
    expect(read(advisory() as ReviewFinding)).toBe(CITED_LINE);
    // `resolve` normalises the `..` away, so the containment test is on the
    // resolved path. A payload names its own paths and is written by the
    // reviewer, so this is an input rather than a hypothetical.
    expect(read({ file: "../../etc/passwd", line: 1 })).toBeUndefined();
    expect(read({ file: "/etc/passwd", line: 1 })).toBeUndefined();
    expect(read({ file: CITED_FILE, line: 9999 })).toBeUndefined();
    expect(read({ file: CITED_FILE, line: 0 })).toBeUndefined();
    expect(read({ file: CITED_FILE })).toBeUndefined();
  });

  test("AS-8e: priorKeysFrom is pure and is the one place the states are decided", () => {
    const measured = priorKeysFrom(raisedBefore());
    expect(measured.status).toBe("MEASURED");
    if (measured.status !== "MEASURED") throw new Error("unreachable");
    expect(measured.keys).toHaveLength(1);
    const expected = carryKey(advisory(), CITED_LINE);
    expect(expected, "the fixture itself produced no key").not.toBeNull();
    expect(measured.keys[0]).toBe(expected!);
  });

  test("AS-8f: the gate's sentence is the one `suppressRepeats` writes", () => {
    // The gate restates the identity rule rather than calling
    // `suppressRepeats`, because the adjudicator's contract is positional
    // and that function returns partitioned lists. Restating a rule is how
    // two deciders start to disagree, so the agreement is asserted instead
    // of trusted: one input, both sentences, byte-identical.
    const body = ledgerBody([round(1, [advisory()])]);
    const prior = priorFindings(readLedger(body));
    if (prior.status !== AI_REVIEW_PRIOR_MEASURED) throw new Error("unreachable");

    const viaRounds = suppressRepeats([advisory()], prior.keys, () => CITED_LINE);
    const viaGate = gate({ threads: raisedBefore() })([advisory()]);

    expect(viaRounds.suppressed).toHaveLength(1);
    expect(viaGate.repeat).toEqual(viaRounds.reasons);
  });
});

// ── AS-10: AC-3, executed — two pushes, one thread ───────────────────────

describe("AS-10 (AC-3): a defect present on two pushes gets ONE thread", () => {
  /**
   * The acceptance says *"Executed, not asserted: the duplicate is the
   * failure this exists to avoid, so the test pushes a second round and
   * counts threads."* So this runs the REAL producer twice, with a poster
   * that behaves the way GitHub does — a posted comment becomes a thread,
   * and that thread is in the list the next round reads.
   *
   * Nothing here is simulated except the HTTP call. The key in the thread
   * body is written by `threadBody` through `reviewThreadRequests`, and read
   * back by `threadKeyFrom` inside `threadReadingFromJson`. A change to
   * either side breaks this, which is the point — the two halves never met
   * in a test before.
   */
  async function push(
    findings: Record<string, unknown>[],
    existing: Array<{ isResolved: boolean; body: string }>,
    root: string,
  ) {
    const lineTextFor = checkoutLineText(root);
    const reading = readAiReviewFindings(
      payloadOf("PASS", findings),
      undefined,
      aiReviewSuppressionGate({ threads: JSON.stringify(existing), lineTextFor }),
    );
    const posted: string[] = [];
    const result = await postReviewThreads(
      reading,
      async request => {
        posted.push(request.body);
        return { ok: true };
      },
      f => carryKey(f, lineTextFor(f)),
    );
    // GitHub's side of it: every accepted comment is now an OPEN thread.
    return { result, threads: [...existing, ...posted.map(body => ({ isResolved: false, body }))] };
  }

  test("AS-10a: the second push posts nothing, and one thread exists in total", async () => {
    const root = checkout("ac3");
    const one = await push([advisory()], [], root);
    expect(one.result.posted, "the first push posted nothing, so there is no duplicate to avoid").toBe(1);

    const two = await push([advisory()], one.threads, root);
    expect(two.result.posted, "the same defect on a second push opened a second thread").toBe(0);
    expect(two.threads, "the pull request ended with more than one thread").toHaveLength(1);
  });

  test("AS-10b: WITHOUT the gate the same two pushes produce two threads", async () => {
    // The control. Without it AS-10a is satisfied by a producer that posts
    // nothing at all, or by a reading that located nothing to anchor.
    const root = checkout("ac3-control");
    const lineTextFor = checkoutLineText(root);
    const ungated = () =>
      postReviewThreads(
        readAiReviewFindings(payloadOf("PASS", [advisory()])),
        async () => ({ ok: true }),
        f => carryKey(f, lineTextFor(f)),
      );
    expect((await ungated()).posted + (await ungated()).posted).toBe(2);
  });

  test("AS-10c: a DIFFERENT defect on the second push still gets its own thread", async () => {
    // The vacuity control on the other side: AS-10a also holds for a gate
    // that suppresses everything after round one, which would silence every
    // finding a later push introduces.
    //
    // #1168: a different LINE, for AS-1c's reason. A second finding at the
    // same line in different words is now read as the first one restated,
    // which is the measured shape; a finding somewhere else is the input that
    // still tells a working gate from one that suppresses everything.
    const root = checkout("ac3-other");
    const one = await push([advisory()], [], root);
    const two = await push(
      [advisory({ line: CITED_AT + 2, summary: "something else is wrong" })],
      one.threads,
      root,
    );
    expect(two.result.posted).toBe(1);
    expect(two.threads).toHaveLength(2);
  });

  test("AS-10d: a RESOLVED thread does not re-open on the next push", async () => {
    // What someone doing the work actually experiences. Resolving a thread
    // must not be the thing that brings it back.
    const root = checkout("ac3-resolved");
    const one = await push([advisory()], [], root);
    const resolved = one.threads.map(t => ({ ...t, isResolved: true }));
    const two = await push([advisory()], resolved, root);
    expect(two.result.posted, "resolving the thread re-posted the finding").toBe(0);
    expect(two.threads).toHaveLength(1);
  });
});

// ── AS-9: the deployed path, end to end ──────────────────────────────────

describe("AS-9: `rungate ai-review-findings` suppresses a repeat", () => {
  // The point of the whole issue is a PRODUCTION caller, so one case runs
  // the command the generated workflow runs, with the environment the
  // generated step sets, in a checkout. Everything above it tests the
  // reader; only this tests that anything reaches it.
  function run(env: Record<string, string>, findings: Record<string, unknown>[]) {
    const root = checkout(`e2e-${Object.keys(env).length}-${findings.length}`);
    const payload = join(root, "findings.json");
    writeFileSync(payload, payloadOf(findings.some(f => f.severity === "high") ? "BLOCK" : "PASS", findings));
    return spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "ai-review-findings", payload], {
      cwd: root,
      encoding: "utf-8",
      // The generated step names the checkout (#2257); since #4368 the working directory no longer stands in for it.
      env: { ...process.env, [AI_REVIEW_CHECKOUT_ROOT_VAR]: root, ...env },
    });
  }

  /**
   * The plumbing the generated step sets: one path, holding the thread list.
   * `null` plants the PATH and no file, which is how a failed fetch reaches
   * the adjudicator — the variable is always set, the bytes are not.
   */
  function plant(name: string, threads: string | null): Record<string, string> {
    const dir = mkdtempSync(join(SCRATCH, `e2e-${name}-`));
    const path = join(dir, "threads.json");
    if (threads !== null) writeFileSync(path, threads);
    return { [AI_REVIEW_THREADS_PATH_VAR]: path };
  }

  test("AS-9a: the advisory repeat is dropped and the notice names it", () => {
    const r = run(plant("hit", raisedBefore()), [advisory()]);
    const out = `${r.stdout}${r.stderr}`;

    expect(out).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
    expect(out).toContain(AI_REVIEW_SUPPRESSED_TITLE);
    expect(out).toContain(advisory().summary as string);
    expect(r.status).toBe(0);
  });

  test("AS-9b: the blocking repeat still blocks, through the same wiring", () => {
    const r = run(plant("block", raisedBefore(blocking())), [blocking()]);
    const out = `${r.stdout}${r.stderr}`;

    expect(out).toContain(`${AI_REVIEW_OUTCOME_LINE} BLOCKED`);
    expect(out).not.toContain(AI_REVIEW_SUPPRESSED_TITLE);
    expect(r.status).not.toBe(0);
  });

  test("AS-9c: a thread list that was never written warns and reports everything", () => {
    const r = run(plant("unmeasured", null), [advisory()]);
    const out = `${r.stdout}${r.stderr}`;

    expect(out).toContain(AI_REVIEW_SUPPRESSED_UNMEASURED_TITLE);
    expect(out).not.toContain(AI_REVIEW_SUPPRESSED_TITLE);
    expect(r.status).toBe(0);
  });

  test("AS-9d: with no threads path set, the command behaves exactly as before", () => {
    const root = checkout("e2e-unwired");
    const payload = join(root, "findings.json");
    writeFileSync(payload, payloadOf("PASS", [advisory()]));
    const env = { ...process.env };
    delete env[AI_REVIEW_THREADS_PATH_VAR];
    const r = spawnSync(
      "bun",
      [join(ROOT, "bin", "rungate.ts"), "ai-review-findings", payload],
      { cwd: root, encoding: "utf-8", env },
    );
    const out = `${r.stdout}${r.stderr}`;

    expect(out).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
    expect(out).not.toContain(AI_REVIEW_SUPPRESSED_TITLE);
    expect(out).not.toContain(AI_REVIEW_SUPPRESSED_UNMEASURED_TITLE);
  });
});

// ── AS-11 (#1168): the reworded restatement ──────────────────────────────
//
// Covers #1168. MEASURED on the last 25 merged pull requests before this was
// written: 25 round-2+ findings, **0 byte-key repeats** and **8 genuine
// repeats**, every one of the eight carrying a reworded summary and every one
// confirmed by reading the pair. Zero of the eight were a different finding at
// the same anchor, which is the case the summary component was protecting.
//
// `carryKey` is `file \0 anchor \0 summary` and `suppressRepeats`' docblock
// states the consequence as a decision: *"a finding whose summary changed is
// not [a repeat]"*. The reviewer rewords on essentially every re-raise, so the
// population the exact key can see is empty by construction — which is what
// `0` measured, not a clean repo.
//
// The anchor is the discriminator the data supports: same file, same TEXT at
// the cited line. A LINE-NUMBER anchor is deliberately excluded below, because
// two unrelated findings at line 4 of the same file share nothing.
//
// Every number above is re-runnable rather than quoted. `scripts/measure-review-repeats.ts`
// produces the counts and carries its own negative control (`--control` injects one
// synthetic byte-identical repeat per multi-round pull request; byte-key repeats go
// 0 → 10, exactly the ten multi-round pull requests, so a run reporting 0 on real data
// is a reading and not a blind instrument). `scripts/print-review-repeat-pairs.ts`
// prints both summaries of every collision, which is what turned the count of eight
// into a judgement that all eight were restatements.

// ── #2257: the checkout the adjudicator reads is the one it is told ─────────
//
// Covers CRC-N4. The generated step runs the adjudicator from the payload's
// own directory, OUTSIDE the checkout, on purpose: `bunx` resolves
// bunfig.toml, .npmrc and package.json by walking up from its working
// directory. AS-9 runs it from INSIDE the checkout, which is why AS-9 stayed
// green while CI suppressed 0 of 420 round-2+ findings as anchor repeats
// (#1872's measurement): from the payload's directory no cited line could be
// read, and nothing said so.
describe("#2257: the adjudicator reads the checkout it is told, not the directory it runs in", () => {
  function runOutsideCheckout(name: string, checkoutRoot: string | null) {
    const root = checkout(`outside-${name}`);
    const payloadDir = mkdtempSync(join(SCRATCH, `payload-${name}-`));
    const payload = join(payloadDir, "findings.json");
    // The same finding at the same line, worded differently: only the anchor
    // rule can match it, and the anchor rule needs the cited line's text.
    writeFileSync(payload, payloadOf("PASS", [advisory({ summary: "this name says nothing about what it holds" })]));
    const threads = join(payloadDir, "threads.json");
    writeFileSync(threads, raisedBefore());
    const env: Record<string, string | undefined> = { ...process.env, [AI_REVIEW_THREADS_PATH_VAR]: threads };
    delete env[AI_REVIEW_CHECKOUT_ROOT_VAR];
    if (checkoutRoot === "the checkout") env[AI_REVIEW_CHECKOUT_ROOT_VAR] = root;
    const r = spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "ai-review-findings", payload], {
      cwd: payloadDir,
      encoding: "utf-8",
      env: env as Record<string, string>,
    });
    return `${r.stdout}${r.stderr}`;
  }

  test("run from the payload's directory with the checkout named, the reworded repeat is suppressed", () => {
    const out = runOutsideCheckout("named", "the checkout");
    expect(out).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
    expect(out).toContain(AI_REVIEW_SUPPRESSED_TITLE);
    expect(out).toContain("read as the same finding restated");
  });

  test("run from the payload's directory with no checkout named, it says it could read no cited line", () => {
    // The CI state before #2257's generator change. Not a silent "nothing to
    // suppress": the gate looked at nothing, and says so.
    const out = runOutsideCheckout("unnamed", null);
    expect(out).not.toContain("read as the same finding restated");
    expect(out).toContain(AI_REVIEW_SUPPRESSED_UNMEASURED_TITLE);
    expect(out).toContain("no cited line could be read");
  });
});

// ── #2669: the poster reads the checkout it is told, too ───────────────────
//
// #2664 moves the generated steps' `bunx` out of every directory a branch or
// the reviewer can write, because `bunx` resolves bunfig.toml by walking up
// from where it runs. The adjudicator could move: it reads the checkout from
// AI_REVIEW_CHECKOUT_ROOT (#2257, above). The poster could not, because it
// read cited lines from its working directory, so from an empty directory it
// could no longer see a restated finding and posted it again. This is the
// poster driven end to end from outside the checkout, against a local API.
describe("#2669: the poster reads the checkout it is told, not the directory it runs in", () => {
  async function postOutsideCheckout(name: string, checkoutRoot: string | null) {
    const root = checkout(`poster-${name}`);
    const payloadDir = mkdtempSync(join(SCRATCH, `poster-payload-${name}-`));
    const payload = join(payloadDir, "findings.json");
    // The same finding at the same line, worded differently: only the anchor
    // rule can match it, and the anchor rule needs the cited line's text.
    writeFileSync(payload, payloadOf("PASS", [advisory({ summary: "this name says nothing about what it holds" })]));
    const threads = join(payloadDir, "threads.json");
    writeFileSync(threads, raisedBefore());

    const posted: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
        if (req.method === "POST" && url.pathname === "/repos/o/r/pulls/1/comments") {
          posted.push(String(((await req.json()) as { path?: string }).path));
          return json({ id: posted.length }, 201);
        }
        if (req.method === "GET" && url.pathname === "/repos/o/r/issues/1/comments") return json([]);
        if (req.method === "POST" && url.pathname === "/graphql") {
          return json({
            data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } },
          });
        }
        return json({ message: "Not Found" }, 404);
      },
    });
    try {
      const env: Record<string, string | undefined> = {
        ...process.env,
        [AI_REVIEW_THREADS_PATH_VAR]: threads,
        GITHUB_TOKEN: "stub-token",
        GH_TOKEN: "stub-token",
        GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
      };
      delete env[AI_REVIEW_CHECKOUT_ROOT_VAR];
      if (checkoutRoot === "the checkout") env[AI_REVIEW_CHECKOUT_ROOT_VAR] = root;
      const child = Bun.spawn(
        ["bun", join(ROOT, "bin", "rungate.ts"), "ai-review-threads", payload, "--repo", "o/r", "--pr", "1", "--commit", "a".repeat(40)],
        { cwd: payloadDir, env: env as Record<string, string>, stdout: "pipe", stderr: "pipe" },
      );
      // A hang is a failure, not a wait.
      const killer = setTimeout(() => child.kill(), 30_000);
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      clearTimeout(killer);
      return { out: `${stdout}${stderr}`, posted };
    } finally {
      server.stop(true);
    }
  }

  test("run from outside the checkout with the checkout named, the reworded repeat is not posted again", async () => {
    const r = await postOutsideCheckout("named", "the checkout");
    // The run reached the poster and finished: its summary line is printed.
    expect(r.out).toContain("ai-review-threads:");
    expect(r.out).toContain("attempted 0");
    expect(r.posted, `the poster re-posted a finding already raised:\n${r.out}`).toEqual([]);
  });

  test("CONTROL: with no checkout named, the same run cannot see the repeat and posts it", async () => {
    // The state before #2669, and what the named case is measured against: the
    // stub does accept a thread, so an empty list above is the gate's doing.
    const r = await postOutsideCheckout("unnamed", null);
    expect(r.posted, `the control posted nothing, so it measures nothing:\n${r.out}`).toEqual([CITED_FILE]);
  });
});

describe("#2669: both commands resolve the checkout through one function", () => {
  test("each command passes suppressionCheckoutRoot() to productionSuppression, and neither reads the variable itself", () => {
    // Two copies of "the variable, or else the working directory" is two
    // deciders that agree until one is edited. That is the shape that left
    // the poster on process.cwd() when the adjudicator moved (#2257).
    for (const name of ["ai-review-findings.ts", "ai-review-threads.ts"] as const) {
      const src = readFileSync(join(ROOT, "scripts", name), "utf-8");
      // Booleans, so a failure names the file instead of printing its source.
      expect(src.includes("suppressionCheckoutRoot()"), `${name} does not resolve the checkout through suppressionCheckoutRoot`).toBe(true);
      expect(src.includes("AI_REVIEW_CHECKOUT_ROOT_VAR"), `${name} reads the checkout variable itself`).toBe(false);
      expect(/productionSuppression\([^)]*process\.cwd\(\)/.test(src), `${name} hands productionSuppression its working directory`).toBe(false);
    }
  });

  test("suppressionCheckoutRoot: the named checkout, else UNMEASURED (null), never the working directory (#4368)", () => {
    expect(suppressionCheckoutRoot({ [AI_REVIEW_CHECKOUT_ROOT_VAR]: "/work/tree" })).toBe("/work/tree");
    // An unset and an empty variable are the same reading: no checkout named.
    expect(suppressionCheckoutRoot({})).toBeNull();
    expect(suppressionCheckoutRoot({ [AI_REVIEW_CHECKOUT_ROOT_VAR]: "" })).toBeNull();
  });

  test("the function takes no working directory to fall back on (#4368)", () => {
    // A second parameter is the fallback coming back under a new name.
    expect(suppressionCheckoutRoot.length).toBeLessThanOrEqual(1);
    const src = readFileSync(join(ROOT, "lib", "ai-review-suppression.ts"), "utf-8");
    const body = src.slice(src.indexOf("export function suppressionCheckoutRoot("), src.indexOf("export function productionSuppression("));
    expect(body.includes("process.cwd()"), "suppressionCheckoutRoot reads the working directory").toBe(false);
  });
});

// ── #4368: no checkout named is UNMEASURED for every reader, not the cwd ────
//
// With `AI_REVIEW_CHECKOUT_ROOT` unset the root used to be `process.cwd()`, so
// the cited-line reader, the base-ref git reader and the pipeline-account
// config read all took the directory the command happened to run in. A
// trusted account and a cited line must come from the checkout under review.
describe("#4368: productionSuppression with no checkout named reads nothing from the working directory", () => {
  test("a null root: no cited line, no population, no base read, no split demotion", () => {
    const threads = join(SCRATCH, "unmeasured-root-threads.json");
    writeFileSync(threads, raisedBefore());
    const named = productionSuppression(threads, checkout("named-root"), {});
    const blind = productionSuppression(threads, null, {});
    const finding = advisory() as never;
    // CONTROL: the same finding against a named checkout does read its line.
    expect(named.lineTextFor(finding)).toBe(CITED_LINE);
    expect(blind.lineTextFor(finding)).toBeUndefined();
    expect(blind.linesOf(CITED_FILE)).toBeNull();
    expect(blind.linesOf.revisions).toEqual({ head: null, base: null });
    // A real anchor key (file, NUL, `t:<line text>`): the named checkout holds the line once, the blind reader counts nothing.
    const anchorKey = `${CITED_FILE}\u0000t:${normaliseLineText(CITED_LINE)}`;
    expect(named.anchorUnique(finding, anchorKey)).toBe(true);
    expect(blind.anchorUnique(finding, anchorKey)).toBe(false);
  });

  test("the pipeline account comes from a named root only: the same `split to #N` reply demotes with a root and not without", () => {
    // A checkout whose config names the pipeline account. Its cited file is absent,
    // so the line text is undefined for a named root and for a null one alike.
    const root = join(SCRATCH, "split-root");
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ board: { pipelineAccount: "rungate-bot" } }));
    const f = blocking();
    const threads = join(SCRATCH, "split-root-threads.json");
    writeFileSync(
      threads,
      JSON.stringify([
        {
          id: "T1",
          isResolved: false,
          body: threadBody(f as never, carryKey(f, undefined) as string),
          replies: [{ body: "split to #77", bot: false, login: "rungate-bot" }],
          issues: { "77": { state: "open", author: "rungate-bot", body: `${CITED_FILE}:${CITED_AT}` } },
        },
      ]),
    );
    // CONTROL: with the root named the reply demotes; so it is the null root alone that withholds the account.
    expect(productionSuppression(threads, root, {}).splitDemotion?.(f as never).demote).toBe(true);
    expect(productionSuppression(threads, null, {}).splitDemotion?.(f as never).demote).toBe(false);
  });

  test("a null root builds the one gate the callers' own unmeasured reading is read from", () => {
    const threads = join(SCRATCH, "unmeasured-root-gate.json");
    writeFileSync(threads, raisedBefore());
    const blind = productionSuppression(threads, null, {});
    const verdict = blind.gate!([advisory({ summary: "this name says nothing about what it holds" })]);
    expect(verdict.repeat).toEqual([null]);
    expect(verdict.unmeasured).toContain("no cited line could be read");
  });

  test("each command, run from inside a checkout with the variable unset, names the root UNMEASURED and reads no line from it", async () => {
    // The defect: from the checkout's own directory the working-directory
    // fallback read the cited line, and the reworded repeat was suppressed.
    const root = checkout("cwd-is-checkout");
    const payloadDir = mkdtempSync(join(SCRATCH, "payload-cwd-"));
    const payload = join(payloadDir, "findings.json");
    writeFileSync(payload, payloadOf("PASS", [advisory({ summary: "this name says nothing about what it holds" })]));
    const threads = join(payloadDir, "threads.json");
    writeFileSync(threads, raisedBefore());
    const env: Record<string, string | undefined> = { ...process.env, [AI_REVIEW_THREADS_PATH_VAR]: threads };
    delete env[AI_REVIEW_CHECKOUT_ROOT_VAR];

    // ai-review-findings
    const f = spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "ai-review-findings", payload], {
      cwd: root,
      encoding: "utf-8",
      env: env as Record<string, string>,
    });
    const findingsOut = `${f.stdout}${f.stderr}`;
    expect(findingsOut).toContain(AI_REVIEW_CHECKOUT_ROOT_UNMEASURED);
    expect(findingsOut).not.toContain("read as the same finding restated");
    expect(findingsOut).toContain("no cited line could be read");

    // ai-review-threads, against a stub API that accepts one thread
    const posted: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
        if (req.method === "POST" && url.pathname === "/repos/o/r/pulls/1/comments") {
          posted.push(String(((await req.json()) as { path?: string }).path));
          return json({ id: posted.length }, 201);
        }
        if (req.method === "GET" && url.pathname === "/repos/o/r/issues/1/comments") return json([]);
        if (req.method === "POST" && url.pathname === "/graphql") {
          return json({
            data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } },
          });
        }
        return json({ message: "Not Found" }, 404);
      },
    });
    try {
      const child = Bun.spawn(
        ["bun", join(ROOT, "bin", "rungate.ts"), "ai-review-threads", payload, "--repo", "o/r", "--pr", "1", "--commit", "a".repeat(40)],
        {
          cwd: root,
          env: { ...env, GITHUB_TOKEN: "stub-token", GH_TOKEN: "stub-token", GITHUB_API_URL: `http://127.0.0.1:${server.port}` } as Record<string, string>,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const killer = setTimeout(() => child.kill(), 30_000);
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      clearTimeout(killer);
      const threadsOut = `${stdout}${stderr}`;
      expect(threadsOut).toContain(AI_REVIEW_CHECKOUT_ROOT_UNMEASURED);
      // The repeat is NOT recognised from the working directory, so it is posted again.
      expect(posted, `the poster read a cited line from its working directory:\n${threadsOut}`).toEqual([CITED_FILE]);
    } finally {
      server.stop(true);
    }
  }, 60_000);
});

describe("AS-11 (#1168): a prior finding re-raised in different words", () => {
  const REWORDED = advisory({
    summary: "this identifier does not say what it holds and should be renamed",
  });

  test("AS-11a: the original wording is still suppressed — the exact key is untouched", () => {
    const verdict = gate({ threads: raisedBefore() })([advisory()]);
    expect(verdict.unmeasured).toBeNull();
    expect(verdict.repeat[0]).toBeTypeOf("string");
  });

  test("AS-11b: a reworded restatement at the same anchor is suppressed", () => {
    const verdict = gate({ threads: raisedBefore() })([REWORDED]);
    expect(verdict.unmeasured).toBeNull();
    expect(verdict.repeat[0]).toBeTypeOf("string");
  });

  test("AS-11c: its reason says it was the ANCHOR that matched, not the wording", () => {
    const verdict = gate({ threads: raisedBefore() })([REWORDED]);
    const why = String(verdict.repeat[0]);
    // The two reasons must be distinguishable in the annotation: a reader has
    // to be able to tell an exact re-post from a judgement that two different
    // sentences are the same finding, because only the second can be wrong.
    expect(why).toContain("same line");
    expect(why).not.toBe(String(gate({ threads: raisedBefore() })([advisory()]).repeat[0]));
  });

  test("AS-11d: a DIFFERENT file at the same line text is NOT suppressed", () => {
    const elsewhere = advisory({ file: "lib/other.ts" });
    const verdict = gate({ threads: raisedBefore() })([elsewhere]);
    expect(verdict.repeat[0]).toBeNull();
  });

  test("AS-11e: with no line text to anchor on, nothing is suppressed by anchor", () => {
    // `withLineText: false` drives both sides into the `n:<line>` namespace.
    // A line NUMBER is not evidence two findings are the same, so the anchor
    // rule must not fire here — the exact key is the only thing left, and the
    // wording differs.
    const verdict = gate({ threads: raisedBefore(), withLineText: false })([REWORDED]);
    expect(verdict.repeat[0]).toBeNull();
  });

  test("AS-11f: an unmeasured prior still suppresses nothing", () => {
    const verdict = gate({ threads: null })([REWORDED]);
    expect(verdict.unmeasured).toBeTypeOf("string");
    expect(verdict.repeat[0]).toBeNull();
  });

  test("AS-11g: the control — a PR with no prior threads reports the finding", () => {
    const verdict = gate({})([REWORDED]);
    expect(verdict.unmeasured).toBeNull();
    expect(verdict.repeat[0]).toBeNull();
  });
});

// ── AS-12 (#1861 round 1): the anchor rule does NOT reach inside one round ──
//
// `seen` grows as candidates are walked and `anchors` deliberately does not.
// The asymmetry is the finding from #1861's first round: growing `anchors`
// would suppress a second, differently-worded finding at one line because a
// SIBLING in this very round cited it, under a sentence that says "an earlier
// round" and would be false.
//
// It was also unmeasured when the decision was taken, and #1168's 8-of-8 is
// on CROSS-round restatements only. It is measured now, and the conservative
// choice was the right one. Widening the reading to the last 40 merged pull
// requests turns up **three** same-round anchor collisions, and they do not
// behave like the cross-round ones:
//
// | pair | the two summaries |
// |---|---|
// | #1823 r2 | the SAME defect twice — unassign succeeds, the status write fails |
// | #1810 r4 | the defect, AND the round-budget finding, at one line |
// | #1810 r5 | the same pairing again |
//
// One of three is a genuine duplicate. **Two of three are a real finding
// sitting at the same line as the round-budget finding** — which is AC-3's
// only current signal and the regression this change already names. A gate
// that grew `anchors` within the round would have eaten it twice in forty
// pull requests. Re-read with
// `bun scripts/print-review-repeat-pairs.ts 1823 1810`.

describe("AS-12 (#1861): two differently-worded findings at one line in ONE round", () => {
  const first = advisory({ summary: "the variable could be named better" });
  const second = advisory({ summary: "this allocation is not freed on the error path" });

  test("AS-12a: both are reported — a same-round sibling is not an earlier round", () => {
    const verdict = gate({})([first, second]);
    expect(verdict.unmeasured).toBeNull();
    expect(verdict.repeat).toEqual([null, null]);
  });

  test("AS-12b: the EXACT duplicate in one round is still suppressed", () => {
    // The control for AS-12a. A gate that had simply stopped looking within
    // the round would also pass it, and within-round exact dedupe is
    // pre-existing behaviour this change must not have removed.
    const verdict = gate({})([first, advisory()]);
    expect(verdict.repeat[0]).toBeNull();
    expect(verdict.repeat[1]).toBeTypeOf("string");
  });

  test("AS-12c: a PRIOR round still reaches both of them", () => {
    // And the control on the other side: the anchor rule is not switched off,
    // it is scoped. With the same two candidates and a thread from an earlier
    // round at that anchor, both are suppressed.
    const verdict = gate({ threads: raisedBefore() })([first, second]);
    expect(verdict.repeat[0]).toBeTypeOf("string");
    expect(verdict.repeat[1]).toBeTypeOf("string");
  });
});

// ── AS-13 (#1861 round 3): an anchor must name ONE line ──────────────────
//
// The anchor key is the cited line's TEXT, so a line reading `}` or
// `return null;` keys the same anchor wherever it recurs in its file — and a
// genuinely new finding at a second occurrence would be suppressed as a
// restatement of a defect somewhere else entirely.
//
// MEASURED over the same 25 merged pull requests, 60 findings carrying a text
// anchor: **5 — 8.3% — cite a line whose text recurs in its own file.** The
// review suggested a minimum anchor LENGTH and the reading refuses it: four
// of the five normalise to over twenty characters and the worst is
// forty-five (`for (const t of tokenize(heredocView(cmd))) {`). Length does
// not predict distinctiveness. Occurrences measure it.
//
// `scripts/measure-anchor-distinctiveness.ts` takes that reading and carries
// its own negative control: `--control` forces every anchor to `}` before
// counting, so a run reporting "all anchors unique" on real data AND under
// the control is an instrument that never opened a file.
//
// Cost, stated rather than hidden: one of the eight real repeats #1168 found
// (`const facts = await probe(slug);` on #1858) sits on an x2 anchor and is
// no longer suppressed. That is the trade this module's header already
// declares — a repeat re-posted is loud and self-correcting, a live finding
// dropped is silent and permanent.

describe("AS-13 (#1861): the anchor rule fires only on a DISTINCTIVE line", () => {
  const REWORDED = advisory({
    summary: "this identifier does not say what it holds and should be renamed",
  });

  /** A checkout where `CITED_LINE` appears twice — the ambiguous anchor. */
  function ambiguousCheckout(name: string): string {
    const dir = join(SCRATCH, `checkout-${name}`);
    mkdirSync(join(dir, dirname(CITED_FILE)), { recursive: true });
    const lines = Array.from({ length: 10 }, (_, i) => `// filler ${i}`);
    lines[CITED_AT - 1] = CITED_LINE;
    // The second occurrence. Indented differently on purpose: `normalise`
    // collapses whitespace, so a counter that compared raw strings would
    // read this as one occurrence and the case would pass vacuously.
    lines[8] = `    ${CITED_LINE.trim()}`;
    writeFileSync(join(dir, CITED_FILE), lines.join("\n"));
    return dir;
  }

  test("AS-13a: the baseline — one occurrence, and the reword IS suppressed", () => {
    // Read first. Every row below is a zero, and a zero against a baseline
    // that was never shown to be non-zero is an instrument, not a finding.
    const verdict = gate({ threads: raisedBefore() })([REWORDED]);
    expect(verdict.repeat[0]).toBeTypeOf("string");
  });

  test("AS-13b: the SAME input, with the cited text appearing twice, is reported", () => {
    const verdict = gate({
      threads: raisedBefore(),
      root: ambiguousCheckout("ambiguous"),
    })([REWORDED]);
    expect(verdict.unmeasured).toBeNull();
    expect(verdict.repeat[0]).toBeNull();
  });

  test("AS-13c: the EXACT key still suppresses on an ambiguous anchor", () => {
    // The control for AS-13b. The screen narrows the anchor JUDGEMENT only —
    // a finding whose wording also matches is the same finding by identity,
    // and a change that switched suppression off wholesale would pass
    // AS-13b too.
    const verdict = gate({
      threads: raisedBefore(),
      root: ambiguousCheckout("ambiguous-exact"),
    })([advisory()]);
    expect(verdict.repeat[0]).toBeTypeOf("string");
  });

  test("AS-13d: a consumer that never wired the counter suppresses no anchor", () => {
    const verdict = gate({ threads: raisedBefore(), withOccurrences: false })([REWORDED]);
    expect(verdict.unmeasured).toBeNull();
    expect(verdict.repeat[0]).toBeNull();
  });

  test("AS-13e: occurrencesOf counts after normalisation, and refuses to escape the root", () => {
    const { occurrencesOf } = checkoutLineReader(ambiguousCheckout("counter"));
    expect(occurrencesOf(CITED_FILE, normaliseLineText(CITED_LINE))).toBe(2);
    expect(occurrencesOf(CITED_FILE, normaliseLineText("// filler 0"))).toBe(1);
    expect(occurrencesOf(CITED_FILE, "nothing in this file says this")).toBe(0);
    // "I could not look" is not "it appears once", and both are not-unique.
    expect(occurrencesOf("../../etc/passwd", "root")).toBeUndefined();
    expect(occurrencesOf("lib/absent.ts", "anything")).toBeUndefined();
  });
});

// ── AS-14 (#1861 round 3): the sentence names the round that matched ─────
//
// `seen` is seeded from the prior round AND grows as this round's candidates
// are walked, so one `seen.has(key)` covers two different facts. The sentence
// used to report both as "already raised on an earlier round of this pull
// request", which is false for a payload that listed one finding twice — and
// it reaches a human verbatim through the suppressed-findings notice.

// ── AS-15 (#1861 round 4): ONE assembly site, enforced ───────────────────
//
// The round-4 review read three rounds of findings as one root cause, and it
// was right: `SuppressionInputs` was hand-written as an object literal in two
// commands, so #1861 added `anchorOccurrences` to the adjudicator and left the
// POSTER — the half that produces #1168's symptom, 11 threads for 3 findings
// on #1616 — with the anchor rule dead.
//
// A behavioural test cannot catch the next one. Both commands would pass every
// case while differing in a field neither test supplied. So this asserts the
// STRUCTURE: `productionSuppression` is the only thing that builds the inputs,
// and neither command may reach past it.

describe("AS-15 (#1861): both commands form the gate through one function", () => {
  const COMMANDS = ["ai-review-findings.ts", "ai-review-threads.ts"] as const;

  test("AS-15a: each command calls productionSuppression", () => {
    for (const name of COMMANDS) {
      const src = readFileSync(join(ROOT, "scripts", name), "utf-8");
      expect(src, `${name} must build its gate through productionSuppression`)
        .toContain("productionSuppression(");
    }
  });

  test("AS-15b: neither command assembles SuppressionInputs itself", () => {
    // The thing that actually went wrong. `aiReviewSuppressionGate({...})` in
    // a command is an object literal somebody has to remember to keep level
    // with the other one, and nobody did.
    for (const name of COMMANDS) {
      const src = readFileSync(join(ROOT, "scripts", name), "utf-8");
      for (const reaching of [
        "aiReviewSuppressionGate",
        "checkoutLineText",
        "checkoutLineReader",
      ]) {
        // The CALL, not the name. Both commands discuss these in prose and
        // should keep being able to; a detector that caught a docblock would
        // be fixed by deleting the explanation, which is the wrong repair.
        expect(
          src.includes(`${reaching}(`),
          `${name} must not call ${reaching} directly — add the field to ` +
            "productionSuppression in lib/ai-review-suppression.ts instead, " +
            "so both commands get it",
        ).toBe(false);
      }
    }
  });

  test("AS-15c: the assembly site passes every field the gate reads", () => {
    // The control. AS-15a and AS-15b are both satisfied by a
    // `productionSuppression` that forgot a field, which is the original
    // defect wearing the fix's name.
    const src = readFileSync(join(LIB, "ai-review-suppression.ts"), "utf-8");
    const body = src.slice(src.indexOf("export function productionSuppression"));
    for (const field of ["threads:", "lineTextFor:", "anchorOccurrences:"]) {
      expect(body, `productionSuppression must pass ${field}`).toContain(field);
    }
  });

  test("AS-15d: the poster really does suppress a reworded repeat now", () => {
    // And the behavioural half, because AS-15a..c are all about text. Built
    // the way the poster builds it — through the factory, with a thread file
    // on disk — rather than through the test's own `gate()` helper, which
    // would prove nothing about the command.
    const root = checkout("production-assembly");
    const threadsFile = join(SCRATCH, "production-threads.json");
    writeFileSync(threadsFile, raisedBefore());
    const { gate: g, lineTextFor } = productionSuppression(threadsFile, root);
    expect(g).not.toBeNull();
    const reworded = advisory({ summary: "this name does not say what it holds" });
    expect(g!([reworded]).repeat[0]).toBeTypeOf("string");
    // One reader: the key the poster writes is the key the gate forms.
    expect(lineTextFor(advisory() as ReviewFinding)).toBe(CITED_LINE);
  });

  test("AS-15e: no thread list still means no gate, in both commands", () => {
    expect(productionSuppression(undefined, checkout("no-threads")).gate).toBeNull();
    expect(productionSuppression("", checkout("empty-threads")).gate).toBeNull();
  });
});

describe("AS-14 (#1861): an exact duplicate says WHICH round raised it first", () => {
  test("AS-14a: a prior round's key says 'an earlier round'", () => {
    const why = String(gate({ threads: raisedBefore() })([advisory()]).repeat[0]);
    expect(why).toContain("an earlier round of this pull request");
  });

  test("AS-14b: a same-round duplicate says this round, and does NOT claim an earlier one", () => {
    const verdict = gate({})([advisory(), advisory()]);
    expect(verdict.repeat[0]).toBeNull();
    const why = String(verdict.repeat[1]);
    expect(why).toContain("this round");
    expect(why).not.toContain("earlier round");
  });
});

// ── AS-16 (#4425): a file-level finding reworded each round ─────────────────
//
// Serves no criterion. PR #4403: round 1 posted a low on
// `lib/closing-reference-audit.ts` at line 1, and round 2 posted the same point
// twice more in other words. Line 1 is `/**`, which recurs in the file, so the
// restated-anchor rule (AS-11) cannot fire. The fixtures are the three findings.
describe("AS-16 (#4425): the same symbol, severity or lower, on a file with an open thread is not posted again", () => {
  const FILE = "lib/closing-reference-audit.ts";
  const FIRST =
    "The #4303 doc comment for isReleaseCandidateRef now sits above the isReleaseBumpOnly doc block";
  const SECOND =
    "The #4303 doc block describing isReleaseCandidateRef now sits above the isReleaseBumpOnly doc block";
  const THIRD =
    "The #4303 doc comment for isReleaseCandidateRef now sits above isReleaseBumpOnly, leaving two JSDoc blocks";
  const fileLevel = (summary: string, severity = "low"): Record<string, unknown> => ({
    severity,
    file: FILE,
    line: 1,
    summary,
  });

  function fileLevelRoot(): string {
    const dir = mkdtempSync(join(SCRATCH, "as16-"));
    mkdirSync(join(dir, dirname(FILE)), { recursive: true });
    writeFileSync(join(dir, FILE), ["/**", " * one", " */", "export const a = 1;", "/**", " * two", " */", "export const b = 2;"].join("\n"));
    return dir;
  }
  const held = (finding: Record<string, unknown>, resolved = false) => ({
    finding,
    resolved,
    key: carryKey(finding, "/**"),
  });

  test("AS-16a: round 2 restates a held round-1 low in new words: neither copy is posted, and each note names the thread", () => {
    const g = gate({ root: fileLevelRoot(), threads: threadsOf([held(fileLevel(FIRST))]) });
    const verdict = g([fileLevel(SECOND), fileLevel(THIRD)]);
    expect(verdict.unmeasured).toBeNull();
    for (const [i, summary] of [SECOND, THIRD].entries()) {
      const why = String(verdict.repeat[i]);
      expect(why).toContain(summary);
      expect(why).toContain("names the same symbol");
      expect(why).toContain(`("${FIRST}")`);
    }
  });

  test("AS-16b: inside one round, a second wording of the same point is not posted", () => {
    const verdict = gate({ root: fileLevelRoot() })([fileLevel(FIRST), fileLevel(SECOND)]);
    expect(verdict.repeat[0]).toBeNull();
    expect(String(verdict.repeat[1])).toContain("names the same symbol");
  });

  test("AS-16c: a finding that names a different function is posted", () => {
    const other = fileLevel("The doc comment for parseClosingKeyword is out of date");
    const verdict = gate({ root: fileLevelRoot(), threads: threadsOf([held(fileLevel(FIRST))]) })([other]);
    expect(verdict.repeat[0]).toBeNull();
  });

  test("AS-16d: the same symbol at a higher severity over a held low is posted", () => {
    const verdict = gate({ root: fileLevelRoot(), threads: threadsOf([held(fileLevel(FIRST))]) })([
      fileLevel(SECOND, "medium"),
    ]);
    expect(verdict.repeat[0]).toBeNull();
  });

  test("AS-16e: a RESOLVED thread does not hold the file", () => {
    const verdict = gate({ root: fileLevelRoot(), threads: threadsOf([held(fileLevel(FIRST), true)]) })([
      fileLevel(SECOND),
    ]);
    expect(verdict.repeat[0]).toBeNull();
  });

  test("AS-16f: with the thread list unreadable, all three are posted", () => {
    for (const threads of [null, "not json", "{}"]) {
      const verdict = gate({ root: fileLevelRoot(), threads })([fileLevel(FIRST), fileLevel(SECOND), fileLevel(THIRD)]);
      expect(verdict.repeat.map(r => r === null)).toEqual([true, true, true]);
    }
  });

  test("AS-16g: a finding with no symbol in it is posted, and so is one over a thread with none", () => {
    const plain = fileLevel("this comment is out of date");
    const verdict = gate({ root: fileLevelRoot(), threads: threadsOf([held(plain)]) })([fileLevel("this comment reads wrong")]);
    expect(verdict.repeat[0]).toBeNull();
  });

  test("AS-16h: a finding at a line whose text is unique keeps the older rules, not this one", () => {
    const root = fileLevelRoot();
    const at4 = (summary: string): Record<string, unknown> => ({ severity: "low", file: FILE, line: 4, summary });
    const prior = at4(FIRST);
    const g = gate({ root, threads: threadsOf([{ finding: prior, key: carryKey(prior, "export const a = 1;") }]) });
    // A different unique line, same symbol: this rule does not apply to it.
    const elsewhere: Record<string, unknown> = { severity: "low", file: FILE, line: 8, summary: SECOND };
    expect(g([elsewhere]).repeat[0]).toBeNull();
  });

  test("AS-16i: a line that cannot be read, or a counter that is not wired, posts (this rule is for a line read as recurring)", () => {
    const threads = threadsOf([held(fileLevel(FIRST))]);
    for (const opts of [{ withOccurrences: false }, { withLineText: false }]) {
      const verdict = gate({ root: fileLevelRoot(), threads, ...opts })([fileLevel(SECOND)]);
      expect(verdict.repeat[0]).toBeNull();
    }
    // and with the counter wired, the same finding is suppressed: the two differ only in what was read
    expect(gate({ root: fileLevelRoot(), threads })([fileLevel(SECOND)]).repeat[0]).toBeTypeOf("string");
  });

  test("AS-16j: a finding naming only a prose word (GitHub, TypeScript, macOS) is never held by symbol", () => {
    const prior = fileLevel("GitHub and TypeScript behave differently on macOS here");
    const verdict = gate({ root: fileLevelRoot(), threads: threadsOf([held(prior)]) })([
      fileLevel("GitHub renders this differently on macOS"),
    ]);
    expect(verdict.repeat[0]).toBeNull();
  });

  test("AS-16k: a finding with no line at all is file-level, and is held by symbol", () => {
    const noLine = { severity: "low", file: FILE, summary: SECOND };
    const verdict = gate({ root: fileLevelRoot(), threads: threadsOf([held(fileLevel(FIRST))]) })([noLine]);
    expect(verdict.repeat[0]).toBeTypeOf("string");
  });
});

// ── ADR-055, the first row of its plan (the criterion itself waits on the replay row): a managed file's line the diff did not touch is rungate's ──

describe("managed file: a managed file's line the diff did not touch is read as rungate's and demoted (ADR-055)", () => {
  const CI = ".github/workflows/ci.yml";
  const baseWorkflow = [
    "# Managed by rungate — do not edit",
    "name: CI",
    "on:",
    "  pull_request:",
    "jobs:",
    "  lint:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo lint",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo one",
    "      - run: echo two",
    "",
  ].join("\n");
  // The cited line in every case below: `echo two` is line 14 at the base.
  const TWO = 14;

  /** Edits to the head's copy of the workflow, as [base line (1-based), replacement text or lines to insert after it]. */
  const headFrom = (edit: (lines: string[]) => string[]): string => edit(baseWorkflow.split("\n")).join("\n");

  /** A git repository: `main` holds the base, `origin/main` points at it, HEAD holds the head. */
  const repoWith = (opts: { head: string; pkgName?: string | null; baseFile?: string | null; headFile?: string }): string => {
    const dir = mkdtempSync(join(tmpdir(), "crc-n11-"));
    const git = (...a: string[]) => {
      const r = spawnSync("git", ["-C", dir, ...a], { encoding: "utf-8" });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
    };
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("config", "commit.gpgsign", "false");
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    if (opts.pkgName !== null) writeFileSync(join(dir, "package.json"), JSON.stringify({ name: opts.pkgName ?? "a-consumer" }));
    if (opts.baseFile !== null) writeFileSync(join(dir, CI), opts.baseFile ?? baseWorkflow);
    writeFileSync(join(dir, "README.md"), "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(dir, CI), opts.head);
    git("add", "-A");
    git("commit", "-q", "-m", "head");
    return dir;
  };
  const roots: string[] = [];
  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });
  const decide = (
    root: string,
    finding: Record<string, unknown>,
    baseRef = "main",
    mergeRef: string | undefined = "",
  ): { demote: boolean; reason: string; unmeasured?: boolean } => {
    roots.push(root);
    return managedDemotionFromCheckout(root, baseRefLineReader(root, baseRef, mergeRef))(finding);
  };
  const finding = (line: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    severity: "high",
    file: CI,
    line,
    summary: "a finding",
    failure_scenario: "x",
    ...extra,
  });
  // `echo lint` gains a sibling step: the test job shifts down by one line and no hunk touches it.
  const shiftedHead = headFrom(l => [...l.slice(0, 9), "      - run: echo more", ...l.slice(9)]);

  test("managed file: a line the diff only shifted, in a job rungate always emits, is demoted and named as rungate's", () => {
    const d = decide(repoWith({ head: shiftedHead }), finding(TWO + 1));
    expect(d.demote).toBe(true);
    expect(d.reason).toContain("base line 14");
    expect(d.reason).toContain("job test");
  });

  test("managed file: a hand-edited line blocks (it is in a hunk)", () => {
    const head = headFrom(l => l.map((t, i) => (i === TWO - 1 ? "      - run: echo EDITED" : t)));
    const d = decide(repoWith({ head }), finding(TWO));
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("is in a hunk");
  });

  test("managed file: a hunk in the cited line's own job keeps the finding blocking", () => {
    const head = headFrom(l => l.map((t, i) => (i === TWO - 2 ? "      - run: echo ONE-EDITED" : t)));
    const d = decide(repoWith({ head }), finding(TWO));
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("lies in the banner preamble");
  });

  test("managed file: a hunk in a top-level key outside jobs: turns the reading off for the whole file", () => {
    const head = headFrom(l => [...l.slice(0, 4), "  push:", ...l.slice(4)]);
    const d = decide(repoWith({ head }), finding(TWO + 1));
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("lies in the banner preamble");
  });

  test("managed file: a top-level key added beside a job (a hunk the job's own lines do not show) turns the reading off", () => {
    const head = headFrom(l => [...l.slice(0, 9), "permissions:", "  contents: write", ...l.slice(9)]);
    const d = decide(repoWith({ head }), finding(TWO + 2));
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("lies in the banner preamble");
  });

  test("managed file: a hunk in the banner preamble turns the reading off (a head cannot unmanage the file and keep the kind live)", () => {
    const head = headFrom(l => [...l.slice(1)]);
    // The banner is deleted at the head; it is still read at the base, and the deleting hunk blocks.
    const d = decide(repoWith({ head }), finding(TWO - 1));
    expect(d.demote).toBe(false);
  });

  test("managed file: a consumer's own job, a line outside any job, and a job rungate does not always emit are never demoted, and never say UNMEASURED", () => {
    const root = repoWith({ head: shiftedHead });
    for (const line of [7, 2, 4]) {
      const d = decide(root, finding(line));
      expect(d.demote).toBe(false);
      expect(d.unmeasured).toBeUndefined();
    }
  });

  test("managed file: a managed file's job outside the always-emitted list is not demoted", () => {
    const base = baseWorkflow.replace("  test:\n", "  test-shard:\n");
    const head = base.split("\n");
    head.splice(9, 0, "      - run: echo more");
    const d = decide(repoWith({ baseFile: base, head: head.join("\n") }), finding(TWO + 1));
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("not one rungate always emits");
  });

  test("managed file: a ci.workflowOverrides marker inside the job keeps the finding blocking", () => {
    const base = baseWorkflow.replace("    steps:\n      - run: echo one", `    steps:\n      ${WORKFLOW_OVERRIDE_COMMENT}\n      - run: echo one`);
    const head = base.split("\n");
    head.splice(9, 0, "      - run: echo more");
    const d = decide(repoWith({ baseFile: base, head: head.join("\n") }), finding(TWO + 2));
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("ci.workflowOverrides marker");
  });

  test("managed file: a consumer job whose id is quoted ends the job above it, so its lines are never read as that job's", () => {
    const base = baseWorkflow.replace(/\n$/, `\n  "deploy":\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo deploy\n`);
    const head = base.split("\n");
    head.splice(9, 0, "      - run: echo more");
    // `echo deploy` is base line 18, head line 19; it sits under the quoted `deploy` job, never under `test`.
    const d = decide(repoWith({ baseFile: base, head: head.join("\n") }), finding(19));
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("job deploy of");
    expect(d.reason).toContain("not one rungate always emits");
  });

  test("managed file: a consumer job with an anchored header ends the job above it too (any two-space key is a boundary)", () => {
    const base = baseWorkflow.replace(/\n$/, `\n  &lint lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo deploy\n`);
    const head = base.split("\n");
    head.splice(9, 0, "      - run: echo more");
    const d = decide(repoWith({ baseFile: base, head: head.join("\n") }), finding(19));
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("not one rungate always emits");
  });

  test("managed file: an edit to the header of the job after the cited one keeps the finding blocking (it would merge that job's steps into this one)", () => {
    const base = baseWorkflow.replace(/\n$/, `\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo deploy\n`);
    const head = base.split("\n").map(t => (t === "  deploy:" ? "  deploy-renamed:" : t));
    const d = decide(repoWith({ baseFile: base, head: head.join("\n") }), finding(TWO));
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("lies in the banner preamble");
  });

  test("managed file: a finding with no cited line is UNMEASURED on a managed file and plain no on a file rungate never emits", () => {
    const root = repoWith({ head: shiftedHead });
    const { line: _line, ...noLine } = finding(1) as Record<string, unknown>;
    const onManaged = decide(root, noLine);
    expect(onManaged.demote).toBe(false);
    expect(onManaged.unmeasured).toBe(true);
    const elsewhere = decide(root, { ...noLine, file: "lib/other.ts" });
    expect(elsewhere.demote).toBe(false);
    expect(elsewhere.unmeasured).toBeUndefined();
  });

  test("managed file: a finding on a differently cased spelling of a managed file is never read as that file", () => {
    const root = repoWith({ head: shiftedHead });
    const d = decide(root, finding(TWO + 1, { file: ".GitHub/workflows/CI.yml" }));
    expect(d.demote).toBe(false);
    expect(d.unmeasured).toBe(true);
    expect(d.reason).toContain("not exactly as");
    expect(decide(repoWith({ head: shiftedHead }), finding(TWO + 1)).demote).toBe(true);
  });

  test("managed file: a head that merged its base in (first parent the branch's own commit) keeps a hand-edited managed line blocking in a replay", () => {
    const edited = headFrom(l => l.map((t, i) => (i === TWO - 1 ? "      - run: echo HAND-EDIT" : t)));
    const root = repoWith({ head: edited });
    roots.push(root);
    const sh = (...a: string[]) => {
      const r = spawnSync("git", ["-C", root, ...a], { encoding: "utf-8" });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };
    // `main` moves on; the branch then merges it in with `update-branch`: parents [branch's own commit, base].
    const branch = sh("rev-parse", "HEAD");
    sh("checkout", "-q", "-b", "moved", "refs/remotes/origin/main");
    writeFileSync(join(root, "README.md"), "moved\n");
    sh("commit", "-qam", "moved");
    sh("update-ref", "refs/remotes/origin/main", "HEAD");
    sh("checkout", "-q", "-B", "feature", branch);
    sh("merge", "-q", "--no-ff", "-m", "update branch", "moved");
    expect(sh("rev-list", "--parents", "-n", "1", "HEAD").split(" ")[1]).toBe(branch);
    const d = decide(root, finding(TWO), "main", "");
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("is in a hunk");
  });

  test("managed file: a two-parent head whose first parent is not the base, with no base ref to compare, is UNMEASURED, not demoted", () => {
    const edited = headFrom(l => l.map((t, i) => (i === TWO - 1 ? "      - run: echo HAND-EDIT" : t)));
    const root = repoWith({ head: edited });
    roots.push(root);
    const sh = (...a: string[]) => {
      const r = spawnSync("git", ["-C", root, ...a], { encoding: "utf-8" });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const branch = sh("rev-parse", "HEAD");
    sh("checkout", "-q", "-b", "moved", "refs/remotes/origin/main");
    writeFileSync(join(root, "README.md"), "moved\n");
    sh("commit", "-qam", "moved");
    sh("checkout", "-q", "-B", "feature", branch);
    sh("merge", "-q", "--no-ff", "-m", "update branch", "moved");
    sh("update-ref", "-d", "refs/remotes/origin/main");
    const d = decide(root, finding(TWO), "main", "");
    expect(d.demote).toBe(false);
    expect(d.unmeasured).toBe(true);
    // The runner's merge ref says this HEAD is the synthetic merge, so its first parent is the base even with no base ref fetched.
    expect(baseRefLineReader(root, "main", "refs/pull/5440/merge").revisions.base).toBe(branch);
    expect(baseRefLineReader(root, "main", "refs/heads/feature").revisions.base).toBeNull();
  });

  test("managed file: a depth-1 checkout with the base fetched at depth 1 (no merge base exists) still demotes", () => {
    const src = repoWith({ head: shiftedHead });
    roots.push(src);
    const sh = (dir: string, ...a: string[]) => {
      const r = spawnSync("git", ["-C", dir, ...a], { encoding: "utf-8" });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const baseSha = sh(src, "rev-parse", "HEAD~1");
    const shallow = mkdtempSync(join(tmpdir(), "crc-n11-shallow-"));
    sh(shallow, "init", "-q", "-b", "main");
    sh(shallow, "fetch", "-q", "--depth=1", `file://${src}`, "HEAD");
    sh(shallow, "checkout", "-q", "FETCH_HEAD");
    sh(shallow, "fetch", "-q", "--depth=1", `file://${src}`, `${baseSha}:refs/remotes/origin/main`);
    // The premise: git itself finds no merge base here, which is what the CI checkout looks like.
    expect(spawnSync("git", ["-C", shallow, "merge-base", "origin/main", "HEAD"], { encoding: "utf-8" }).status).not.toBe(0);
    const d = decide(shallow, finding(TWO + 1));
    expect(d.unmeasured).toBeUndefined();
    expect(d.demote).toBe(true);
  });

  test("managed file: a base tip that moved is diffed as read, so the old-side numbers still describe the text read", () => {
    const root = repoWith({ head: shiftedHead });
    const sh = (...a: string[]) => {
      const r = spawnSync("git", ["-C", root, ...a], { encoding: "utf-8" });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };
    // origin/main moves on to a sibling commit (same tree): it is no longer an ancestor of HEAD.
    const moved = sh("commit-tree", "HEAD~1^{tree}", "-p", "HEAD~1", "-m", "moved");
    sh("update-ref", "refs/remotes/origin/main", moved);
    const d = decide(root, finding(TWO + 1));
    expect(d.unmeasured).toBeUndefined();
    expect(d.demote).toBe(true);
  });

  test("managed file: a file with no managed banner at the base is not demoted", () => {
    const base = baseWorkflow.replace("# Managed by rungate — do not edit\n", "");
    const head = base.split("\n");
    head.splice(8, 0, "      - run: echo more");
    const d = decide(repoWith({ baseFile: base, head: head.join("\n") }), finding(TWO));
    expect(d).toMatchObject({ demote: false });
    expect(d.unmeasured).toBeUndefined();
    expect(d.reason).toContain("no managed banner");
  });

  test("managed file: rungate's own repository is not demoted (the checkout is the generator)", () => {
    const d = decide(repoWith({ head: shiftedHead, pkgName: "rungate" }), finding(TWO + 1));
    expect(d.demote).toBe(false);
    expect(d.reason).toContain("own repository");
  });

  test("managed file: every file or line that cannot be compared keeps blocking and says UNMEASURED", () => {
    const cases: [string, ReturnType<typeof decide>][] = [
      // The file is absent at the base: its banner cannot be read there.
      ["absent at base", decide(repoWith({ baseFile: null, head: shiftedHead }), finding(TWO + 1))],
      // package.json is absent at the base: the repository identity is unreadable.
      ["no package.json", decide(repoWith({ head: shiftedHead, pkgName: null }), finding(TWO + 1))],
      // No base named (a merge-group run): nothing can be read there.
      ["no base ref", decide(repoWith({ head: shiftedHead }), finding(TWO + 1), "")],
      // CRLF at the head.
      ["CRLF", decide(repoWith({ head: shiftedHead.replace(/\n/g, "\r\n") }), finding(TWO + 1))],
      // A cited line that exists at neither commit.
      ["line past the end", decide(repoWith({ head: shiftedHead }), finding(999))],
      // No line at all.
      ["no line", decide(repoWith({ head: shiftedHead }), { severity: "high", file: CI, summary: "s" })],
    ];
    for (const [name, d] of cases) {
      expect(d.demote, name).toBe(false);
      expect(d.unmeasured, name).toBe(true);
    }
  });

  test("managed file: a file that holds no always-emitted job is not read, so a new file or a merge-group run never counts as UNMEASURED", () => {
    const root = repoWith({ head: shiftedHead });
    roots.push(root);
    const gate = managedFileDemotion({
      baseLinesOf: () => { throw new Error("the base was read"); },
      headLinesOf: () => null,
      diffOf: () => null,
      repositoryNameAtBase: () => null,
    });
    for (const file of ["src/new-file.ts", ".github/workflows/board-ready.yml", "package.json"]) {
      const d = gate(finding(3, { file }));
      expect(d.demote, file).toBe(false);
      expect(d.unmeasured, file).toBeUndefined();
    }
    // A merge-group run (no base named) on a file that cannot hold a managed job: not counted either, through the reader.
    const read = readAiReviewFindings(
      JSON.stringify({ findings: [finding(3, { file: "src/new-file.ts" })] }),
      undefined, null, null, undefined, null, null,
      productionSuppression(undefined, root, {}).managedDemotion,
    );
    expect(read.managedUnmeasuredReported).toEqual([]);
  });

  test("managed file: a diff that cannot be run is UNMEASURED, never read as untouched", () => {
    const gate = managedFileDemotion({
      baseLinesOf: () => baseWorkflow.split("\n"),
      headLinesOf: () => shiftedHead.split("\n"),
      diffOf: () => null,
      repositoryNameAtBase: () => "a-consumer",
    });
    const d = gate(finding(TWO + 1));
    expect(d.demote).toBe(false);
    expect(d.unmeasured).toBe(true);
    expect(d.reason).toContain("could not be read");
  });

  test("managed file: a head that is a merge commit (what CI checks out) is diffed against its first parent and still demotes", () => {
    const root = repoWith({ head: shiftedHead });
    roots.push(root);
    const sh = (...a: string[]) => {
      const r = spawnSync("git", ["-C", root, ...a], { encoding: "utf-8" });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };
    // Base moves on (an unrelated file), then the merge commit joins it to the head, as GitHub's refs/pull/N/merge does.
    const headSha = sh("rev-parse", "HEAD");
    sh("checkout", "-q", "-b", "tip", "HEAD~1");
    writeFileSync(join(root, "OTHER.md"), "moved\n");
    sh("add", "-A");
    sh("commit", "-q", "-m", "base moved");
    sh("update-ref", "refs/remotes/origin/main", "HEAD");
    sh("merge", "-q", "--no-ff", "-m", "merge", headSha);
    expect(sh("rev-list", "--parents", "-n", "1", "HEAD").split(/\s+/)).toHaveLength(3);
    const d = decide(root, finding(TWO + 1));
    expect(d.unmeasured).toBeUndefined();
    expect(d.demote).toBe(true);
  });

  test("managed file: a mode-only or binary change to the file is UNMEASURED, never read as untouched", () => {
    expect(parseDiffHunks("diff --git a/x b/x\nold mode 100644\nnew mode 100755\n")).toEqual({ hunks: [], opaque: true });
    expect(parseDiffHunks("Binary files a/x and b/x differ\n").opaque).toBe(true);
    expect(parseDiffHunks("@@ -3 +3,2 @@ x\n-a\n+  b\n+  c\n")).toEqual({
      hunks: [{ oldStart: 3, oldCount: 1, newStart: 3, newCount: 2 }],
      opaque: false,
    });
  });

  test("managed file: through the reader a demoted finding does not block, is reported and counted in the scope line; a critical one still blocks", () => {
    const root = repoWith({ head: shiftedHead });
    roots.push(root);
    const { managedDemotion } = productionSuppression(undefined, root, { GITHUB_BASE_REF: "main" });
    expect(managedDemotion).not.toBeNull();
    const payload = (severity: string) =>
      JSON.stringify({ findings: [finding(TWO + 1, { severity })], verdict: "BLOCK" });
    const demoted = readAiReviewFindings(payload("high"), undefined, null, null, undefined, null, null, managedDemotion);
    expect(demoted.blocked).toBe(false);
    expect(demoted.outcome).toBe("CLEAN");
    expect(demoted.reported).toHaveLength(1);
    expect(demoted.managedDemotedReported).toHaveLength(1);
    expect(aiReviewScopeLine(demoted)).toContain("managed-file findings on lines the diff did not touch: 1 demoted");
    expect(demoted.detail.join("\n")).toContain("rungate's generated output");

    const critical = readAiReviewFindings(payload("critical"), undefined, null, null, undefined, null, null, managedDemotion);
    expect(critical.blocked).toBe(true);
    expect(critical.managedDemotedReported).toHaveLength(0);

    // Without the gate, the same payload blocks: the demotion is the gate's, nothing else's.
    const ungated = readAiReviewFindings(payload("high"));
    expect(ungated.blocked).toBe(true);
    expect(ungated.managedDemotedReported).toBeUndefined();
  });

  test("managed file: a finding the gate could not compare blocks, and the verdict's scope line says UNMEASURED for it", () => {
    const root = repoWith({ head: shiftedHead, pkgName: null });
    roots.push(root);
    const { managedDemotion } = productionSuppression(undefined, root, { GITHUB_BASE_REF: "main" });
    const read = readAiReviewFindings(
      JSON.stringify({ findings: [finding(TWO + 1)], verdict: "BLOCK" }),
      undefined, null, null, undefined, null, null, managedDemotion,
    );
    expect(read.blocked).toBe(true);
    expect(read.managedUnmeasuredReported).toHaveLength(1);
    expect(aiReviewScopeLine(read)).toContain("UNMEASURED for 1 (kept blocking)");
  });

  test("managed file: a gate that throws decides nothing, and the finding keeps blocking UNMEASURED", () => {
    const read = readAiReviewFindings(
      JSON.stringify({ findings: [finding(TWO + 1)], verdict: "BLOCK" }),
      undefined, null, null, undefined, null, null,
      () => {
        throw new Error("boom");
      },
    );
    expect(read.blocked).toBe(true);
    expect(read.managedUnmeasuredReported?.[0]).toContain("boom");
  });

  test("managed file: the deployed command wires the gate, and --replay keeps it (CRC-N11)", () => {
    const wrapper = readFileSync(join(import.meta.dir, "..", "scripts", "ai-review-findings.ts"), "utf8");
    expect(wrapper).toContain("managedDemotion,");
    expect(wrapper).toContain("gates.verifier, splitDemotion, gates.managed)");
    expect(wrapper).toContain("verifier: null, managed: managedDemotion }");
  });

  test("managed file: every always-emitted job names a job this repository's own generated workflows carry", () => {
    for (const [file, jobs] of MANAGED_ALWAYS_EMITTED_JOBS) {
      const text = readFileSync(join(import.meta.dir, "..", file), "utf8");
      expect(text, file).toContain("# Managed by rungate");
      for (const job of jobs) expect(text, `${file}: ${job}`).toMatch(new RegExp(`^  ${job}:\\s*$`, "m"));
    }
    // The conditionally emitted jobs are NOT on it (HARNESS_OWNED_JOBS is a different list).
    expect([...MANAGED_ALWAYS_EMITTED_JOBS.values()].flat()).not.toContain("test-shard");
    expect([...MANAGED_ALWAYS_EMITTED_JOBS.values()].flat()).not.toContain("test-no-network");
  });
});
