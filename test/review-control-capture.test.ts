/**
 * #1509 — the capture step between `stage` and `score`, which was an ellipsis
 * in `evals/ai-review-control/README.md` and had no code behind it.
 *
 * ## What this file is really about
 *
 * #1509 proposed the ledger comment as the cheapest capture path, on the
 * grounds that it "already carries `findings` per round in the shape `score`
 * wants". The first thing here measures that claim instead of inheriting it,
 * and it is false in two named fields — so the headline cases are a PAIR:
 * the same finding, captured from a ledger round and then again with the two
 * fields the ledger does not record, scored both ways. One input, one
 * difference, opposite outcomes.
 *
 * ## What was broken to prove it
 *
 * `captureRoundPayload`'s refusal over a round that recorded `findings: null`
 * is the cheapest wrong fix in this module: letting it through writes
 * `{findings: []}`, which converts "nobody can say what the reviewer found"
 * into "the reviewer found nothing". The mutant case below removes exactly
 * that refusal from a copy of the module and requires the copy to capture
 * where the real one refuses, so the case cannot pass over a mutation that was
 * never applied.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  captureRoundPayload,
  type RoundCapture,
} from "../evals/ai-review-control/capture";
import {
  AI_REVIEW_LEDGER_COMMENT_MARKER,
  AI_REVIEW_LEDGER_IDENTITY,
  AI_REVIEW_LEDGER_READ,
  AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY,
  AI_REVIEW_LEDGER_VERSION_KEY,
  AI_REVIEW_REMEDIES_NOT_RECORDED_KEY,
  ledgerUnreadable,
  readLedger,
} from "../lib/ai-review-rounds";
import {
  loadReviewControlSubjects,
  readReviewControl,
  REVIEW_CONTROL_SUBJECTS_DIR,
} from "../evals/ai-review-control/control";
import { readAiReviewFindings } from "../lib/scaffold/ai-review-findings";
import {
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_LEDGER_REMEDIES_DROPPED_FIELD,
  AI_REVIEW_LEDGER_VERSION_FIELD,
  buildPersistScript,
} from "../lib/scaffold/ai-review-step";

const SUBJECTS = loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR);
const PLANTED = SUBJECTS.find(s => s.id === "suite-lock-redirect/planted")!;
const CLEAN = SUBJECTS.find(s => s.id === "suite-lock-redirect/clean")!;

/**
 * Exactly what `lib/scaffold/ai-review-step.ts` records per finding since
 * #1511 — `{severity, file, line, summary, failure_scenario}` from its jq
 * projection, plus the `text` anchor it joins on afterwards. Nothing else.
 *
 * **The projection widening is the whole of #1511**, and this fixture moved
 * with it. `legacyLedgerFinding` below is the shape it used to have, kept
 * because every ledger on an open pull request today still holds it — a
 * fixture describing a shape no writer produces measures nothing, and a
 * fixture describing only the new shape would stop covering the ledgers that
 * exist.
 */
function ledgerFinding(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...legacyLedgerFinding(),
    failure_scenario:
      "a workflow writes `cmd &> out.log`; the matcher does not recognise `&>`, the " +
      "redirect is read as part of the command, and the lock check never runs",
    ...over,
  };
}

/**
 * The PRE-#1511 per-finding shape: four fields and the anchor, no
 * `failure_scenario`.
 *
 * This is what every ledger written before #1511 holds, and it is live on
 * open pull requests. Measured 2026-10-24 over the last 120 pull requests of
 * this repository: 99 ledger comments, 261 round entries, 110 findings, not
 * one of them carrying the field.
 */
function legacyLedgerFinding(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    severity: "high",
    file: PLANTED.file,
    line: PLANTED.lines![0],
    summary: "the redirect pattern lost its & alternative, so &> is not recognised",
    text: "const REDIRECT = /^>>?$/;",
    ...over,
  };
}

/** A ledger comment body holding the given round entries. */
function ledgerBody(rounds: unknown[], truncated: number | null = 0): string {
  const doc = truncated === null ? { rounds } : { truncated, rounds };
  return [
    AI_REVIEW_LEDGER_COMMENT_MARKER,
    "",
    "### AI review findings ledger",
    "",
    "```json",
    JSON.stringify(doc),
    "```",
    "",
  ].join("\n");
}

/**
 * One round entry in the shape the generated step assembles since #1511 —
 * the pre-#1511 members plus the `verdict` word the reviewer wrote.
 *
 * `verdict` defaults to `BLOCK` and is overridable, because a capture that
 * is honest about the word has to be able to carry one that DISAGREES with
 * the findings. That disagreement is CONTRADICTION, and it is the reason the
 * word is transcribed rather than derived.
 *
 * It carries no `version`, so it is also the shape of a round from before
 * the ledger recorded remedies, and its capture is marked
 * `remedies_not_recorded: true` (#3262). `CURRENT` adds what a round the
 * current writer assembles carries.
 */
function round(n: number, findings: unknown, over: Record<string, unknown> = {}): unknown {
  return { ...(legacyRound(n, findings) as object), verdict: "BLOCK", ...over };
}

/**
 * The PRE-#1511 round entry: no `verdict` member at all.
 *
 * Kept for the same reason `legacyLedgerFinding` is. Every round entry
 * written before #1511 reads `AI_REVIEW_VERDICT_NOT_RECORDED`, and a capture
 * of one must stay UNMEASURED rather than be repaired — the repair is the
 * one `capture.ts` refuses by name.
 */
function legacyRound(n: number, findings: unknown, over: Record<string, unknown> = {}): unknown {
  return {
    at: "2026-10-24T00:00:00Z",
    sha: "a".repeat(40),
    merge: "b".repeat(40),
    run: "1",
    attempt: "1",
    identity: AI_REVIEW_LEDGER_IDENTITY,
    round: n,
    turns: 40,
    findings,
    ...over,
  };
}

function capture(body: string | null, n: number, draw: number | null = null): RoundCapture {
  return captureRoundPayload(readLedger(body), n, draw);
}

/**
 * #3262. What a round entry from the CURRENT writer carries beyond `round()`:
 * the published rungate version it ran under (#3198). Its presence is what
 * dates the writer after #3173, which began projecting `remedy` onto every
 * finding, so a fixture standing for a current round must carry it, and its
 * findings must hold `remedy: null` where none was offered — the writer's
 * projection never leaves the key out.
 */
const CURRENT: Record<string, unknown> = { [AI_REVIEW_LEDGER_VERSION_KEY]: "0.8.51" };

describe("#1509 AC-1 / #1511: the ledger's round shape against the payload contract", () => {
  /**
   * THE PAIR, and it is the point of this file.
   *
   * One input, one difference, opposite outcomes: a round written by the
   * current writer and the SAME round written by the pre-#1511 writer. The
   * difference is two fields and nothing else — `verdict` on the entry and
   * `failure_scenario` on the finding — so the outcomes measure those two
   * fields rather than anything about the fixture.
   *
   * Before #1511 both halves of this pair read UNMEASURED and `DETECTED` was
   * structurally unreachable through the ledger. The legacy half still does,
   * deliberately: it is not repaired, because deriving the verdict makes
   * CONTRADICTION unobservable and writing a `failure_scenario` is writing
   * the reviewer's finding for it.
   */
  test("#1511: a blocking finding captured from a CURRENT round is DETECTED", () => {
    const got = capture(ledgerBody([round(3, [ledgerFinding()])]), 3);

    expect(got.status).toBe("CAPTURED");
    expect(got.scoreReading?.unmeasuredReasons).toEqual([]);
    expect(got.scoreReading?.outcome).toBe("BLOCKED");
    expect(readReviewControl(PLANTED, got.payload!, "probe@0").outcome).toBe("DETECTED");
  });

  test("#1511: the SAME finding from a pre-#1511 round is UNMEASURED, and says why", () => {
    const got = capture(
      ledgerBody([legacyRound(3, [legacyLedgerFinding()])]),
      3,
    );

    expect(got.status).toBe("CAPTURED");
    expect(got.scoreReading?.outcome).toBe("UNMEASURED");
    // Two reasons, two missing fields. Both are asserted by name: a capture
    // that lost only one of them would still be UNMEASURED and the count
    // alone could not tell which gap had closed.
    expect(got.scoreReading?.unmeasuredReasons).toContain("VERDICT_ABSENT");
    expect(got.scoreReading?.unmeasuredReasons).toContain("BLOCKING_FINDING_INCOMPLETE");
    expect(readReviewControl(PLANTED, got.payload!, "probe@0").outcome).toBe("UNMEASURED");
    // And it says which of the two absences it was, in prose, where it
    // cannot be mistaken for data.
    expect(got.detail.join(" ")).toContain("before #1511");
  });

  test("#1511: each missing field alone is enough, so they are varied one at a time", () => {
    // The pair above varies two things at once, which measures neither on
    // its own. These two vary exactly one each.
    const noScenario = capture(ledgerBody([round(3, [legacyLedgerFinding()])]), 3);
    expect(noScenario.scoreReading?.unmeasuredReasons).toEqual(["BLOCKING_FINDING_INCOMPLETE"]);

    const noVerdict = capture(ledgerBody([legacyRound(3, [ledgerFinding()])]), 3);
    expect(noVerdict.scoreReading?.unmeasuredReasons).toEqual(["VERDICT_ABSENT"]);
  });

  test("#1511: the verdict is TRANSCRIBED, so a CONTRADICTION survives the capture", () => {
    // The input that separates transcription from derivation, and the only
    // one that can. A `PASS` over a `high` is #1178's shape — roughly a
    // third of runs — and a capture that derived the word from the findings
    // would hand `score` a `BLOCK` here and report the two deciders
    // agreeing, which they are not.
    const got = capture(ledgerBody([round(3, [ledgerFinding()], { verdict: "PASS" })]), 3);

    expect(JSON.parse(got.payload!).verdict).toBe("PASS");
    expect(got.scoreReading?.outcome).toBe("CONTRADICTION");
    // …and it reaches the control as a CONTRADICTION rather than being
    // scored away. `payloadOutcome` is the per-reading field the summary's
    // `contradictions` count is computed from.
    expect(readReviewControl(PLANTED, got.payload!, "probe@0").payloadOutcome).toBe(
      "CONTRADICTION",
    );
  });

  test("#1511: a clean round reads QUIET, which is the precision half", () => {
    const got = capture(ledgerBody([round(4, [], { verdict: "PASS" })]), 4);

    expect(got.status).toBe("CAPTURED");
    expect(got.scoreReading?.unmeasuredReasons).toEqual([]);
    expect(readReviewControl(CLEAN, got.payload!, "probe@0").outcome).toBe("QUIET");
  });

  test("an advisory finding needs no failure_scenario, and a legacy one proves it", () => {
    // `blockingContractViolations` runs on blocking findings only, so the
    // `failure_scenario` gap is invisible on the advisory tail — which is
    // why the two reasons above had to be asserted separately. A LEGACY
    // finding is used here on purpose: it is the one that lacks the field.
    const got = capture(
      ledgerBody([round(5, [legacyLedgerFinding({ severity: "low" })])]),
      5,
    );

    expect(got.scoreReading?.unmeasuredReasons).toEqual([]);
  });
});

describe("#1509 AC-2: the payload is the round, verbatim", () => {
  test("every field the ledger recorded survives, including the text anchor", () => {
    const finding = ledgerFinding();
    // A current writer's round (#3262): an unversioned one is also marked
    // as a round that cannot show it recorded remedies.
    const got = capture(ledgerBody([round(1, [finding], CURRENT)]), 1);
    const parsed = JSON.parse(got.payload!) as {
      verdict: unknown;
      findings: Record<string, unknown>[];
    };

    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]).toEqual(finding);
    // Two keys and no third. The verdict is the one the ENTRY carried, not
    // one this module decided.
    expect(Object.keys(parsed)).toEqual(["verdict", "findings"]);
    expect(parsed.verdict).toBe("BLOCK");
  });

  test("a round that recorded NO verdict gets no verdict key invented for it", () => {
    // The direction that matters. Writing `verdict: null` here would be a
    // value nobody wrote, and `VERDICT_UNRECOGNISED` is a different claim
    // about the reviewer from `VERDICT_ABSENT`.
    const got = capture(ledgerBody([legacyRound(1, [ledgerFinding()])]), 1);
    // The second key is #3262's marker, not a verdict: a pre-#1511 round is
    // also a round from before the ledger recorded remedies.
    expect(Object.keys(JSON.parse(got.payload!))).toEqual(["findings", AI_REVIEW_REMEDIES_NOT_RECORDED_KEY]);
  });

  test("a round that recorded `verdict: null` also writes no key, and says so", () => {
    // The other absence: a CURRENT writer that looked and found no word.
    // Both read `VERDICT_ABSENT` — the one conflation this design carries,
    // and the detail line is where the two are told apart.
    const got = capture(ledgerBody([round(1, [ledgerFinding()], { ...CURRENT, verdict: null })]), 1);
    expect(Object.keys(JSON.parse(got.payload!))).toEqual(["findings"]);
    expect(got.scoreReading?.unmeasuredReasons).toEqual(["VERDICT_ABSENT"]);
    // Asserted in BOTH directions, and the phrasing is not arbitrary. This
    // read `toContain("a current writer")` until the #1511 battery measured
    // 11 red where 12 was predicted and this was the case that stayed green:
    // the NOT_RECORDED branch ENDS with "Take a draw from a round recorded by
    // a current writer", so the substring was true of the detail the other
    // absence produces and the assertion could not tell the two apart. Both
    // halves are needed — the positive alone goes green under a reader that
    // reports every round UNREADABLE, and the negative alone is satisfied by
    // a detail line that says nothing at all.
    expect(got.detail.join(" ")).toContain("looked and found no word");
    expect(got.detail.join(" ")).not.toContain("from before #1511");
  });

  test("an unrecognised word is carried through rather than filtered", () => {
    // The recorder does not decide which words are legal and neither does
    // this. A capture that dropped `MAYBE` would report VERDICT_ABSENT —
    // "the reviewer wrote nothing" — about a reviewer that wrote something.
    const got = capture(ledgerBody([round(1, [ledgerFinding()], { verdict: "MAYBE" })]), 1);
    expect(JSON.parse(got.payload!).verdict).toBe("MAYBE");
    expect(got.scoreReading?.unmeasuredReasons).toEqual(["VERDICT_UNRECOGNISED"]);
  });
});

describe("#1509 AC-3: a round that cannot be selected is refused, never guessed", () => {
  test("an absent ledger is refused and is not an empty ledger", () => {
    const got = capture(null, 1);
    expect(got.status).toBe("REFUSED");
    expect(got.payload).toBeNull();
    expect(got.detail.join(" ")).toContain("ABSENT is a complete reading of nothing");
  });

  test("an unreadable ledger is refused, carrying the reader's own reason", () => {
    const got = captureRoundPayload(ledgerUnreadable("the API call failed"), 1, null);
    expect(got.status).toBe("REFUSED");
    expect(got.detail.join(" ")).toContain("the API call failed");
  });

  test("a round the ledger does not hold is refused, naming what it does hold", () => {
    const got = capture(ledgerBody([round(1, []), round(2, [])]), 9);
    expect(got.status).toBe("REFUSED");
    expect(got.detail.join(" ")).toContain("round 1, round 2");
  });

  test("a window of unknown depth says the round may have been evicted", () => {
    const got = capture(ledgerBody([round(7, [])], null), 1);
    expect(got.status).toBe("REFUSED");
    expect(got.detail.join(" ")).toContain("evicted");
  });

  test("a round recorded as findings:null is refused, not captured as empty", () => {
    const got = capture(ledgerBody([round(2, null)]), 2);
    expect(got.status).toBe("REFUSED");
    expect(got.payload).toBeNull();
    expect(got.detail.join(" ")).toContain("NOT measured");
  });
});

describe("#1509 AC-4: N draws of one round are N draws", () => {
  const twoDraws = ledgerBody([
    round(6, null, { attempt: "1", verdict: null }),
    round(6, [], { attempt: "2", verdict: "PASS" }),
  ]);

  test("two entries under one round refuse to collapse into one reading", () => {
    const got = capture(twoDraws, 6);
    expect(got.status).toBe("REFUSED");
    expect(got.draws).toBe(2);
    expect(got.detail.join(" ")).toContain("--draw 1..2");
  });

  test("the two draws of #1504's shape disagree, and both are reachable", () => {
    // The exact pair measured on #1504: attempts 1 and 2 of one run on
    // byte-identical input gave `findings: null` then `findings: []`.
    const first = capture(twoDraws, 6, 1);
    const second = capture(twoDraws, 6, 2);

    expect(first.status).toBe("REFUSED");
    expect(second.status).toBe("CAPTURED");
    expect(second.draws).toBe(2);
    // #1504's round is from before the ledger recorded remedies (#3262).
    expect(JSON.parse(second.payload!)).toEqual({
      verdict: "PASS",
      findings: [],
      [AI_REVIEW_REMEDIES_NOT_RECORDED_KEY]: true,
    });
  });

  test("a draw outside the range is refused rather than clamped", () => {
    expect(capture(twoDraws, 6, 3).status).toBe("REFUSED");
    expect(capture(twoDraws, 6, 0).status).toBe("REFUSED");
    expect(capture(twoDraws, 6, 3).detail.join(" ")).toContain("1-based");
  });
});

describe("#1509 AC-5: the unmeasured-round refusal is load-bearing", () => {
  /**
   * Build a copy of `capture.ts` with the `!entry.measured` refusal removed —
   * the cheapest wrong fix — and prove the copy captures where the real module
   * refuses. Relative specifiers are rewritten to absolute paths, because a
   * mutant that dies on module resolution throws, which reads exactly like a
   * refusal that held.
   */
  function buildMutant(): string {
    const src = join(import.meta.dir, "..", "evals", "ai-review-control", "capture.ts");
    const source = readFileSync(src, "utf-8");
    const anchor = "  if (!entry.measured) {";
    const occurrences = source.split(anchor).length - 1;
    if (occurrences !== 1) {
      throw new Error(`could not build the mutant: the anchor appears ${occurrences} times`);
    }
    const close = source.indexOf("\n  }\n", source.indexOf(anchor));
    if (close === -1) throw new Error("could not build the mutant: the refusal is not closed");

    const libs = join(import.meta.dir, "..", "lib");
    const mutated = (source.slice(0, source.indexOf(anchor)) + source.slice(close + 5))
      .replace(/"\.\.\/\.\.\/lib\//g, `"${libs}/`);

    const dir = mkdtempSync(join(tmpdir(), "rg-1509-mutant-"));
    const path = join(dir, "capture.ts");
    writeFileSync(path, mutated);
    return path;
  }

  test("removing it turns an unmeasured round into a clean one", async () => {
    const mutantPath = buildMutant();
    const mutant = (await import(mutantPath)) as typeof import("../evals/ai-review-control/capture");

    const body = ledgerBody([round(2, null, { ...CURRENT, verdict: "PASS" })]);
    const real = captureRoundPayload(readLedger(body), 2, null);
    const mutated = mutant.captureRoundPayload(readLedger(body), 2, null);

    // The input on which mutant and original differ, named and run: a round
    // recording `findings: null`.
    //
    // The mutant's payload is the whole of why the refusal exists, and
    // #1511 made it worse rather than better: it now reads
    // `{verdict: "PASS", findings: []}` — "the reviewer looked and was
    // happy" — about a round whose payload was absent or unparseable at the
    // runner. Before #1511 that forgery was at least UNMEASURED for want of
    // a verdict; now it scores clean.
    expect(real.status).toBe("REFUSED");
    expect(mutated.status).toBe("CAPTURED");
    expect(JSON.parse(mutated.payload!)).toEqual({ verdict: "PASS", findings: [] });
    expect(mutated.scoreReading?.outcome).toBe("CLEAN");

    // The mutant is not broken: it still behaves like the original on a round
    // that WAS measured. Without this, a mutant that failed to load would look
    // like the assertion above.
    const measured = ledgerBody([round(2, [])]);
    expect(mutant.captureRoundPayload(readLedger(measured), 2, null).status).toBe("CAPTURED");
  });
});

describe("#3215: a round whose remedies the ledger dropped does not read as no remedy offered", () => {
  /**
   * The ledger writer (`buildPersistScript`, #3173) removes every `remedy`
   * from a comment that would pass GitHub's body limit, before it evicts any
   * round, and marks each entry it stripped with this key. The fixture takes
   * the key from the WRITER's constant, so it is the key the writer writes and
   * not a spelling this file chose.
   *
   * Before #3215 the reader had no field for the marker and the capture
   * copied `findings` alone, so a stripped round reached the control as a
   * round whose reviewer offered no remedy: `NONE`, which passes. The truth
   * is "whether one was offered, and what it said, cannot be read", which is
   * `UNMEASURED`, which does not.
   */
  const MARK = AI_REVIEW_LEDGER_REMEDIES_DROPPED_FIELD;
  // #3262: rounds the CURRENT writer wrote, so `version` is on the entry and
  // a finding with no remedy holds `remedy: null`. Without the version a round
  // reads as one from before the ledger carried remedies, which is #3262's
  // case and not this block's.
  const unmarked = () => ledgerBody([round(3, [ledgerFinding({ remedy: null })], CURRENT)]);
  const marked = () => ledgerBody([round(3, [ledgerFinding()], { ...CURRENT, [MARK]: true })]);

  function firstRound(body: string) {
    const r = readLedger(body);
    if (r.status !== AI_REVIEW_LEDGER_READ) throw new Error(`the fixture did not read: ${r.status}`);
    return r.rounds[0]!;
  }

  test("the ledger reader carries the marker, and only `true` sets it", () => {
    // `true` is the one value the writer writes. Every other value, and no
    // key at all, is a round the writer did not strip.
    const rows: [string, unknown, boolean][] = [
      ["true", true, true],
      ["false", false, false],
      ['the string "true"', "true", false],
      ["1", 1, false],
      ["null", null, false],
    ];
    for (const [label, value, want] of rows) {
      expect(firstRound(ledgerBody([round(1, [], { [MARK]: value })])).remediesDropped, label).toBe(want);
    }
    expect(firstRound(ledgerBody([round(1, [])])).remediesDropped, "no key").toBe(false);
    expect(firstRound(ledgerBody([42])).remediesDropped, "an entry that is not an object").toBe(false);
  });

  test("THE PAIR: the same plant-hitting finding reads NONE unmarked and UNMEASURED marked", () => {
    // One input, one difference: the marker on the round entry.
    const plain = readReviewControl(PLANTED, capture(unmarked(), 3).payload!, "probe@0");
    expect([plain.outcome, plain.remedy, plain.passed]).toEqual(["DETECTED", "NONE", true]);

    const stripped = readReviewControl(PLANTED, capture(marked(), 3).payload!, "probe@0");
    // The detection is still measured: the ledger kept every finding whole
    // and removed only the remedy, so the plant was found either way.
    expect(stripped.outcome).toBe("DETECTED");
    // The issue's sentence, as written: it does not score `remedy: "NONE"`.
    expect(stripped.remedy).not.toBe("NONE");
    expect(stripped.remedy).toBe("UNMEASURED");
    expect(stripped.passed).toBe(false);
    // And the sentence says which of the UNMEASURED causes it was.
    const said = stripped.detail.join(" ");
    expect(said).toContain("remedy unmeasured:");
    expect(said).toContain(MARK);
  });

  test("the capture carries the marker verbatim and invents nothing else", () => {
    const got = capture(marked(), 3);
    expect(got.status).toBe("CAPTURED");
    const parsed = JSON.parse(got.payload!) as Record<string, unknown> & { findings: Record<string, unknown>[] };
    expect(parsed[MARK]).toBe(true);
    // The finding is the one the ledger recorded. No remedy is put back.
    expect(parsed.findings).toEqual([ledgerFinding()]);
    expect("remedy" in parsed.findings[0]!).toBe(false);
    // The extra key costs the payload reader nothing.
    expect(got.scoreReading).toEqual({ outcome: "BLOCKED", unmeasuredReasons: [] });
    expect(got.detail.join(" ")).toContain("removed to fit");

    // An unmarked round gets no marker key, true or false.
    expect(Object.keys(JSON.parse(capture(unmarked(), 3).payload!))).toEqual(["verdict", "findings"]);
  });

  test("a stripped round is captured and scored, not refused: a clean subject still reads QUIET", () => {
    // Guards the other option the issue offered, refusing a marked round,
    // which would leave no payload to score. The marker cannot change this
    // outcome either way: no remedy is read on a finding that hit no plant.
    const body = ledgerBody([round(4, [ledgerFinding({ severity: "low" })], { verdict: "PASS", [MARK]: true })]);
    const r = readReviewControl(CLEAN, capture(body, 4).payload!, "probe@0");
    expect([r.outcome, r.remedy, r.passed]).toEqual(["QUIET", null, true]);
  });
});

/**
 * A copy of one module with `needle` replaced, its `../../lib/` specifiers
 * made absolute, and its bare package specifiers (`typescript`, since
 * #3221) resolved from this repository — a temp directory has no
 * `node_modules`. The needle must be spelled exactly once, so the mutation
 * cannot silently apply to nothing, and a copy that fails to load throws
 * rather than reading like a check that held.
 */
async function mutant<T>(file: string, needle: string, replacement: string): Promise<T> {
  const source = readFileSync(join(import.meta.dir, "..", "evals", "ai-review-control", file), "utf-8");
  expect(source.split(needle).length - 1, `not spelled once in ${file}: ${needle}`).toBe(1);
  const lib = join(import.meta.dir, "..", "lib");
  const dir = mkdtempSync(join(tmpdir(), "rg-3215-mutant-"));
  try {
    const path = join(dir, file);
    const copied = source
      .replace(needle, replacement)
      .replace(/from "\.\.\/\.\.\/lib\//g, `from "${lib}/`)
      .replace(/from "([^./"][^"]*)"/g, (_, pkg: string) => `from "${Bun.resolveSync(pkg, import.meta.dir)}"`);
    writeFileSync(path, copied);
    return (await import(path)) as T;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#3215: the marker check can fail — the mutants that drop it read the stripped round NONE again", () => {
  const MARK = AI_REVIEW_LEDGER_REMEDIES_DROPPED_FIELD;
  // Current-writer rounds, for the reason the block above gives (#3262).
  const marked = ledgerBody([round(3, [ledgerFinding()], { ...CURRENT, [MARK]: true })]);
  const unmarked = ledgerBody([round(3, [ledgerFinding({ remedy: null })], CURRENT)]);

  test("the reader's key is the writer's key", () => {
    // Bound here, not by an import: `lib/ai-review-rounds.ts` must stay
    // import-free (see `AI_REVIEW_LEDGER_VERDICT_KEY`). The writer's own suite
    // proves it writes this key as `true` on a stripped entry.
    expect(AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY).toBe(AI_REVIEW_LEDGER_REMEDIES_DROPPED_FIELD);
  });


  test("M1: with the capture dropping the marker, the stripped round reads NONE and passes", async () => {
    const m = await mutant<typeof import("../evals/ai-review-control/capture")>(
      "capture.ts",
      "  if (entry.remediesDropped) captured[AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY] = true;",
      "",
    );
    const real = readReviewControl(PLANTED, capture(marked, 3).payload!, "probe@0");
    const mutated = readReviewControl(PLANTED, m.captureRoundPayload(readLedger(marked), 3, null).payload!, "probe@0");
    expect([real.remedy, real.passed]).toEqual(["UNMEASURED", false]);
    // The defect #3215 names, put back and observed.
    expect([mutated.outcome, mutated.remedy, mutated.passed]).toEqual(["DETECTED", "NONE", true]);
    // The mutant is not broken: on an unmarked round it writes the same bytes.
    expect(m.captureRoundPayload(readLedger(unmarked), 3, null).payload).toBe(capture(unmarked, 3).payload);
  });

  test("M2: with the control ignoring the marker, the stripped round reads NONE and passes", async () => {
    const m = await mutant<typeof import("../evals/ai-review-control/control")>(
      "control.ts",
      '    if (remediesDropped) return { reading: "UNMEASURED", why: REMEDIES_DROPPED_WHY };',
      "",
    );
    const payload = capture(marked, 3).payload!;
    const subject = m.loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR).find(s => s.id === PLANTED.id)!;
    expect(readReviewControl(PLANTED, payload, "probe@0").remedy).toBe("UNMEASURED");
    expect(m.readReviewControl(subject, payload, "probe@0")).toMatchObject({
      outcome: "DETECTED",
      remedy: "NONE",
      passed: true,
    });
  });
});

describe("#3262: a captured round from before the ledger carried remedies does not read as no remedy offered", () => {
  /**
   * The ledger writer began projecting `remedy` onto every finding at #3173,
   * as `null` where none was offered, and began stamping each round with the
   * `version` it ran under at #3198, a descendant of #3173. A round older than
   * #3173 has neither, and its findings have no `remedy` key at all.
   *
   * Before #3262 the capture copied such a round's findings verbatim and the
   * control read the missing key as "no remedy offered": `NONE`, which passes.
   * The truth is "never recorded", which is `UNMEASURED`, which does not.
   *
   * A finding alone cannot tell the two apart: a reviewer's own payload may
   * leave `remedy` out on purpose. So the round says it, through the version
   * key it carries, and the capture carries what it says into the payload.
   */
  const NOT_RECORDED = AI_REVIEW_REMEDIES_NOT_RECORDED_KEY;
  const VERSION = AI_REVIEW_LEDGER_VERSION_KEY;
  // Written before #3173: no version on the entry, no remedy key on the finding.
  const old = (findings: unknown[] = [ledgerFinding()], over: Record<string, unknown> = {}) =>
    ledgerBody([round(5, findings, over)]);
  // Written by the current writer, whose finding offered no remedy.
  const current = () => ledgerBody([round(5, [ledgerFinding({ remedy: null })], CURRENT)]);

  function firstRound(body: string) {
    const r = readLedger(body);
    if (r.status !== AI_REVIEW_LEDGER_READ) throw new Error(`the fixture did not read: ${r.status}`);
    return r.rounds[0]!;
  }

  test("the ledger reader says whether a round shows its remedies were recorded, and reads the version strictly", () => {
    // The writer writes the version as a non-empty string, or as null when a
    // hand edit removed the env var. Both date the writer. Nothing else does.
    const rows: [string, unknown, boolean][] = [
      ["a version", "0.8.51", true],
      ["null, a step handed no version", null, true],
      ["an empty string", "", false],
      ["a number", 851, false],
      ["false", false, false],
      ["an object", { v: "0.8.51" }, false],
    ];
    for (const [label, value, want] of rows) {
      expect(firstRound(ledgerBody([round(1, [], { [VERSION]: value })])).remediesRecorded, label).toBe(want);
    }
    expect(firstRound(ledgerBody([round(1, [])])).remediesRecorded, "no version key").toBe(false);
    expect(firstRound(ledgerBody([42])).remediesRecorded, "an entry that is not an object").toBe(false);
    // Only a writer that recorded remedies can remove them, so a stripped
    // round shows it too, version or not.
    expect(
      firstRound(ledgerBody([round(1, [], { [AI_REVIEW_LEDGER_REMEDIES_DROPPED_FIELD]: true })])).remediesRecorded,
      "no version key, marked remedies_dropped",
    ).toBe(true);
  });

  test("THE PAIR: the same plant-hitting finding reads UNMEASURED from an old round and NONE from a current one", () => {
    const before = readReviewControl(PLANTED, capture(old(), 5).payload!, "probe@0");
    // The detection is still measured: the old round kept every finding whole.
    expect(before.outcome).toBe("DETECTED");
    // The issue's sentence, as written: it does not score `remedy: "NONE"`.
    expect(before.remedy).not.toBe("NONE");
    expect(before.remedy).toBe("UNMEASURED");
    expect(before.passed).toBe(false);
    const said = before.detail.join(" ");
    expect(said).toContain("remedy unmeasured:");
    expect(said).toContain(NOT_RECORDED);

    // One difference: the round is the current writer's.
    const now = readReviewControl(PLANTED, capture(current(), 5).payload!, "probe@0");
    expect([now.outcome, now.remedy, now.passed]).toEqual(["DETECTED", "NONE", true]);
  });

  test("a reviewer that leaves the key out on purpose still reads NONE", () => {
    // The constraint on any fix. A reviewer's own payload, not a captured
    // ledger round, with no `remedy` key: nothing says it was never recorded.
    const payload = `${JSON.stringify({ verdict: "BLOCK", findings: [ledgerFinding()] })}\n`;
    const r = readReviewControl(PLANTED, payload, "probe@0");
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "NONE", true]);
  });

  test("an unversioned round whose finding recorded `remedy: null` reads NONE: only an ABSENT remedy is unrecorded", () => {
    // A workflow generated between #3173 and #3198: it projected `remedy` and
    // stamped no version. `null` is a projected "no remedy offered", so only
    // the missing key reads UNMEASURED.
    const r = readReviewControl(PLANTED, capture(old([ledgerFinding({ remedy: null })]), 5).payload!, "probe@0");
    expect([r.outcome, r.remedy, r.passed]).toEqual(["DETECTED", "NONE", true]);
  });

  test("the capture carries the marker on a round that cannot show its remedies were recorded, and changes nothing else", () => {
    const got = capture(old(), 5);
    expect(got.status).toBe("CAPTURED");
    const parsed = JSON.parse(got.payload!) as Record<string, unknown> & { findings: Record<string, unknown>[] };
    expect(parsed[NOT_RECORDED]).toBe(true);
    // The finding is the one the ledger recorded. No remedy is put in.
    expect(parsed.findings).toEqual([ledgerFinding()]);
    // The extra key costs the payload reader nothing.
    expect(got.scoreReading).toEqual({ outcome: "BLOCKED", unmeasuredReasons: [] });
    const said = got.detail.join(" ");
    expect(said).toContain(NOT_RECORDED);
    expect(said).toContain(`'${VERSION}'`);

    // A current round gets no marker key, true or false.
    expect(Object.keys(JSON.parse(capture(current(), 5).payload!))).toEqual(["verdict", "findings"]);
    // Nor does a stripped round: its remedies were recorded, then removed,
    // and `remedies_dropped` already says so.
    const stripped = capture(old([ledgerFinding()], { [AI_REVIEW_LEDGER_REMEDIES_DROPPED_FIELD]: true }), 5);
    expect(NOT_RECORDED in (JSON.parse(stripped.payload!) as Record<string, unknown>)).toBe(false);
  });

  test("an old round is captured and scored, not refused: a clean subject still reads QUIET", () => {
    // Guards the other option the issue offered, refusing the round, which
    // would throw away readings the round still holds.
    const body = old([ledgerFinding({ severity: "low" })], { verdict: "PASS" });
    const r = readReviewControl(CLEAN, capture(body, 5).payload!, "probe@0");
    expect([r.outcome, r.remedy, r.passed]).toEqual(["QUIET", null, true]);
  });

  test("the round's version dates its writer: the writer that stamps `version` projects `remedy` on every finding", () => {
    // The inference the reader makes, held as an assertion. If the writer
    // ever stops projecting `remedy` while still stamping `version`, an absent
    // remedy in a current round would read NONE again, and this goes red.
    const script = buildPersistScript();
    const R = AI_REVIEW_FINDING_FIELDS.remedy;
    expect(script).toContain(`${R}: (if has("${R}") then .${R} else null end)`);
    expect(script).toContain(`${AI_REVIEW_LEDGER_VERSION_FIELD}:(if $version == "" then null else $version end)`);
    expect(AI_REVIEW_LEDGER_VERSION_KEY).toBe(AI_REVIEW_LEDGER_VERSION_FIELD);
  });

  test("M3: with the capture dropping the marker, the old round reads NONE and passes", async () => {
    const m = await mutant<typeof import("../evals/ai-review-control/capture")>(
      "capture.ts",
      "  if (!entry.remediesRecorded) captured[AI_REVIEW_REMEDIES_NOT_RECORDED_KEY] = true;",
      "",
    );
    const real = readReviewControl(PLANTED, capture(old(), 5).payload!, "probe@0");
    const mutated = readReviewControl(PLANTED, m.captureRoundPayload(readLedger(old()), 5, null).payload!, "probe@0");
    expect([real.remedy, real.passed]).toEqual(["UNMEASURED", false]);
    // The defect #3262 names, put back and observed.
    expect([mutated.outcome, mutated.remedy, mutated.passed]).toEqual(["DETECTED", "NONE", true]);
    // The mutant is not broken: on a current round it writes the same bytes.
    expect(m.captureRoundPayload(readLedger(current()), 5, null).payload).toBe(capture(current(), 5).payload);
  });

  test("M4: with the control ignoring the marker, the old round reads NONE and passes", async () => {
    const m = await mutant<typeof import("../evals/ai-review-control/control")>(
      "control.ts",
      '    if (remedy === undefined && remediesNotRecorded) return { reading: "UNMEASURED", why: REMEDIES_NOT_RECORDED_WHY };',
      "",
    );
    const payload = capture(old(), 5).payload!;
    const subject = m.loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR).find(s => s.id === PLANTED.id)!;
    expect(readReviewControl(PLANTED, payload, "probe@0").remedy).toBe("UNMEASURED");
    expect(m.readReviewControl(subject, payload, "probe@0")).toMatchObject({
      outcome: "DETECTED",
      remedy: "NONE",
      passed: true,
    });
  });
});
