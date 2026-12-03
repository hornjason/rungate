import { z } from "zod";

// The one binding that answers "which ACs already cleared their own bar on
// the pre-change tree" (#669). The schema compares the persisted list against
// it; the gate's refusal names ids out of it. A second copy here would be a
// second source of truth for one fact, and the two would disagree silently.
import { COMMIT_SHA } from "../lib/commit-sha";
import { alreadySatisfiedIds } from "../lib/evidence-prevalidator";

// ── Gate contract interfaces (SC-373) ─────────────────────────────────────

export interface SchemaValidateInput {
  state: Record<string, unknown>;
}

export interface SchemaValidateResult {
  valid: boolean;
  issues: Array<{ path: string; message: string }>;
}

const BEHAVIORAL_PATTERN = /\b(DA should|remember to|make sure to|don't forget)\b/i;

const GARBAGE_PATTERNS = [
  /^file exists?$/i,
  /^it works?$/i,
  /^code is (?:correct|good|done|working)$/i,
  /^(?:the )?(?:feature|function|code|system) (?:works?|exists?|is (?:done|complete))$/i,
  /^no errors?$/i,
  /^tests? pass(?:es)?$/i,
  /^changes? (?:are )?(?:made|applied|done)$/i,
];

export const THRESHOLD_OPS = ["==", ">=", "<=", ">", "<", "!=", "contains", "exists"] as const;
export const EVIDENCE_METHOD_TYPES = ["GREP_CHECK", "FILE_EXISTS", "CURL_CHECK", "BUN_TEST", "SCREENSHOT", "PLAYWRIGHT", "COMMAND", "MANUAL", "grep", "command", "api", "screenshot", "manual"] as const;

export const ThresholdSchema = z.object({
  op: z.enum(THRESHOLD_OPS),
  value: z.union([z.string(), z.number()]),
  unit: z.string().optional(),
});

/** One recorded change to an evidence command (#614). */
export const EvidenceRewriteSchema = z.object({
  /** The site that made the change, named so a reader can go and read it. */
  by: z.string(),
  from: z.string(),
  /** null when the change removed the command: discovery's screen refused it (#2733). */
  to: z.string().nullable(),
  /** Why the command was removed. Required on a removal (#2740 review). */
  reason: z.string().optional(),
}).refine(r => r.to !== null || (typeof r.reason === "string" && r.reason.length > 0), {
  message: "a rewrite that removes the command must record the reason it was removed",
  path: ["reason"],
});

export const EvidenceMethodSchema = z.object({
  type: z.enum(EVIDENCE_METHOD_TYPES),
  command: z.string().optional(),
  /**
   * The command as the discovery agent wrote it, present once anything has
   * rewritten it (#614).
   *
   * Three sites legitimately rewrite an evidence command — discovery's path
   * normaliser, its evidence-type-ratio upgrade, and the git-ref
   * qualification at the execution boundary (#118) — and each used to
   * overwrite `command` in place. A fourth, discovery's screen, removes a
   * command it refuses and records why (#2733). A reader of a broken command then had no
   * way to tell a repair from a corruption, which is the question run
   * `wf_c92dd0a7-fe6` cost a post-mortem to answer.
   *
   * Declared rather than left to `passthrough()`: an undeclared key
   * round-trips through the writer and reads back exactly like a declared
   * one, so the state file cannot witness that this field has a producer
   * (#530).
   */
  authoredCommand: z.string().optional(),
  /** Every change made to `command`, oldest first. */
  rewrites: z.array(EvidenceRewriteSchema).optional(),
}).superRefine((em, ctx) => {
  // A rewrite list with no authored form beside it is the same fail-open the
  // pre-validator's `autoFixed`/`originalCommand` pairing closes: there is
  // nothing to compare the current command to, so a repaired command is
  // indistinguishable from one that was always written that way.
  if (em.rewrites && em.rewrites.length > 0 && em.authoredCommand === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "evidenceMethod records rewrites without authoredCommand — a rewrite that reports only " +
        "its replacement cannot be reviewed",
      path: ["authoredCommand"],
    });
  }
});

export const EvidenceSchema = z.object({
  type: z.enum(["file-citation", "grep-output", "api-response", "screenshot", "test-output", "command-output", "manual-attestation"]),
  content: z.string().optional(),
  value: z.number().nullable().optional(),
  url: z.string().nullable().optional(),
}).nullable().optional();

export const ContextFileSchema = z.object({
  path: z.string(),
  lines: z.string().optional(),
  reason: z.string().optional(),
});

export const ACSchema = z.object({
  id: z.string(),
  type: z.enum(["CODE", "OUTCOME"]).optional(),
  statement: z.string(),
  specElement: z.string().optional(),
  threshold: ThresholdSchema.optional(),
  evidenceMethod: EvidenceMethodSchema.optional(),
  contextFiles: z.array(ContextFileSchema).optional(),
  evidence: EvidenceSchema,
  verdict: z.enum(["PENDING", "PASS", "FAIL", "SKIP"]).optional(),
}).superRefine((ac, ctx) => {
  if (!ac.threshold) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${ac.id}: missing threshold`, path: ["threshold"] });
  }
  // #339. `acs-have-type` is named by all three ceremony profiles and the
  // field was `.optional()`, so an AC with no type passed the check named
  // after requiring one. Refined rather than made non-optional, to match how
  // `threshold` above states the same kind of rule.
  //
  // Safe to require: 0 of the 456 ACs across the 82 completed runs in
  // ~/.rungate lack a type. This makes a check that could not fail start
  // being true, not start failing.
  if (!ac.type) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${ac.id}: missing type (CODE or OUTCOME)`, path: ["type"] });
  }
  if (BEHAVIORAL_PATTERN.test(ac.statement)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${ac.id}: behavioral language "${ac.statement.match(BEHAVIORAL_PATTERN)?.[0]}"`, path: ["statement"] });
  }
  // Heuristic: minimum statement length (5 words)
  const words = ac.statement.split(/\s+/).filter(Boolean);
  if (words.length < 5) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${ac.id}: statement too short (${words.length} words, min 5)`,
      path: ["statement"],
    });
  }
  // Heuristic: garbage/tautological statement detection
  for (const pattern of GARBAGE_PATTERNS) {
    if (pattern.test(ac.statement.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${ac.id}: tautological/garbage statement "${ac.statement}"`,
        path: ["statement"],
      });
      break;
    }
  }
  // Heuristic: weak threshold detection
  if (ac.threshold) {
    const numVal = Number(ac.threshold.value);
    if (ac.threshold.op === ">=" && !isNaN(numVal) && numVal <= 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${ac.id}: threshold too weak (${ac.threshold.op} ${ac.threshold.value}) — effectively always passes`,
        path: ["threshold"],
      });
    }
  }
});

export const SourceSpecSchema = z.object({
  path: z.string(),
  citedInDiscovery: z.boolean(),
  specElements: z.array(z.string()).optional(),
});

const AgentShape = {
  spawned: z.boolean().optional(),
  verdict: z.enum(["PASS", "FAIL", "SKIP"]).nullable().optional(),
  branch: z.string().optional(),
  iterations: z.number().optional(),
  comparedToSpec: z.boolean().optional(),
  screenshots: z.array(z.string()).optional(),
  findings: z.string().nullable().optional(),
  // One entry per blocking problem the agent found. Declared explicitly because
  // Zod strips undeclared keys: without this line a rook FAIL round-trips through
  // the schema as a verdict with no reasons attached. A FAIL verdict must carry a
  // non-empty list (see gates/SCHEMA-GUIDE.md).
  failures: z.array(z.string()).optional(),
  testedSha: z.string().optional(),
  testedPaths: z.array(z.string()).optional(),
  port: z.number().optional(),
};

export const AgentSchema = z.object(AgentShape).optional();

// ── The security review's re-review cap (#171) ────────────────────────────
//
// A remediation committed after the security review leaves the run holding a
// verdict for code it no longer ships (#169). The answer is to re-review the
// new tip, and that loop — remediate, re-review, remediate — is capped.
//
// Spending the cap is its OWN outcome. The run ends with code nobody reviewed,
// which is the exact thing the #129 gate exists to stop, so it may not
// serialise to anything a reader can mistake for either of the other two: not
// "rook looked and found nothing" (a PASS), and not "rook found something" (a
// FAIL carrying findings). It gets its own verdict member and its own named
// refusal, and the superRefine below makes the three mutually exclusive at
// write time rather than by convention.
export const SECURITY_REREVIEW_EXHAUSTED = "SECURITY_REREVIEW_EXHAUSTED";

/** Rook's verdict vocabulary. EXHAUSTED is rook's alone — see above. */
export const ROOK_VERDICTS = ["PASS", "FAIL", "SKIP", "EXHAUSTED"] as const;

export const RookAgentSchema = z.object({
  ...AgentShape,
  verdict: z.enum(ROOK_VERDICTS).nullable().optional(),
  /** The named refusal. Present only on an EXHAUSTED record. */
  refusal: z.literal(SECURITY_REREVIEW_EXHAUSTED).optional(),
  /** How many remediate/re-review rounds were spent before the cap ran out. */
  rounds: z.number().int().positive().optional(),
}).superRefine((r, ctx) => {
  if (r.verdict === "EXHAUSTED") {
    if (r.refusal !== SECURITY_REREVIEW_EXHAUSTED) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `agents.rook: an EXHAUSTED verdict must name its refusal — ` +
          `expected refusal "${SECURITY_REREVIEW_EXHAUSTED}"`,
        path: ["refusal"],
      });
    }
    if (r.rounds === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "agents.rook: an EXHAUSTED verdict must say how many rounds were spent — " +
          "a cap nobody can see the size of is not a bound",
        path: ["rounds"],
      });
    }
    if (Array.isArray(r.failures) && r.failures.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "agents.rook: an EXHAUSTED verdict must not carry failures — findings are how " +
          "'the review found something' is written down, and running out of attempts is not that",
        path: ["failures"],
      });
    }
  } else if (r.refusal !== undefined) {
    // Without this, the exhausted outcome could be parked under a PASS while
    // still recording the refusal honestly — the fail-open that every reader
    // checking `verdict === "PASS"` would walk straight past.
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        `agents.rook: refusal "${SECURITY_REREVIEW_EXHAUSTED}" was recorded against ` +
        `verdict ${JSON.stringify(r.verdict ?? null)} — only an EXHAUSTED verdict may carry it`,
      path: ["verdict"],
    });
  }
}).optional();

export const EnvironmentLocalSchema = z.object({
  api: z.enum(["PASS", "FAIL", "SKIP"]).nullable().optional(),
  apiSkipReason: z.string().optional(),
  ui: z.enum(["PASS", "FAIL", "SKIP"]).nullable().optional(),
  uiSkipReason: z.string().optional(),
  tests: z.enum(["PASS", "FAIL", "SKIP"]).nullable().optional(),
  quinn: z.object({
    port: z.number().optional(),
  }).optional(),
}).optional();

export const EnvironmentProdSchema = z.object({
  rebuild: z.enum(["PASS", "FAIL", "SKIP"]).nullable().optional(),
  rebuildSkipReason: z.string().nullable().optional(),
  smoke: z.enum(["PASS", "FAIL", "SKIP"]).nullable().optional(),
  smokeSkipReason: z.string().nullable().optional(),
  quinn: z.enum(["PASS", "FAIL", "SKIP"]).nullable().optional(),
  quinnSkipReason: z.string().nullable().optional(),
  quinnSpot: z.enum(["PASS", "FAIL", "SKIP"]).nullable().optional(),
  quinnSpotSkipReason: z.string().optional(),
}).optional();

export const GateResultSchema = z.object({
  result: z.enum(["PASS", "FAIL"]).nullable().optional(),
  attempt: z.number().optional(),
  failures: z.array(z.any()).optional(),
  /**
   * Every check the gate reported a verdict for, PASS and FAIL alike (#532).
   *
   * Optional rather than defaulted, and `lib/gate-refusal-currency.ts`
   * treats its absence as "this gate says nothing about what it ran" rather
   * than as "it ran nothing" — a record written by a harness older than this
   * field must not be read as a gate that retired every earlier refusal.
   */
  checksRun: z.array(z.string()).optional(),
  /**
   * The `checksRun` names with no FAIL or WARN verdict, computed by
   * `writeGateResult` (#2692). The only list that retires an earlier
   * refusal; absent, nothing is retired.
   */
  checksPassed: z.array(z.string()).optional(),
  /** `checksPassedDigest(checksPassed)`, so a mis-copied list retires nothing (#2695 review). */
  checksPassedDigest: z.string().optional(),
  ts: z.string().optional(),
  commitSha: z.string().optional(),
}).optional();

export const PhaseTimingEntry = z.object({
  enteredTs: z.string(),
  exitedTs: z.string().optional(),
  iteration: z.number().optional(),
  source: z.enum(["gate-runner", "DA"]),
});

export const ChangelogEntry = z.object({
  ts: z.string(),
  event: z.string(),
  detail: z.string().optional(),
  phase: z.string().optional(),
  actor: z.enum(["da", "marcus", "quinn", "rook", "gate-runner", "ship-workflow"]).optional(),
});

// ── Suite measurement (#224) ──────────────────────────────────────────────
//
// A suite result that does not say which commit it ran against is a number
// whose provenance was discarded: run wf_7ac5f614-d21 published
// `regressions: 0` over a branch with a failing test, and nothing could tell,
// because there was nothing to compare the count to. So `measuredSha` is
// required, and it must be a SHA rather than a ref — "HEAD" means "whatever
// the checkout happened to be", which is the same absence of provenance in
// different words.
//
// The verdict enum has no UNMEASURED member on purpose. UNMEASURED is what
// lib/suite-measurement.ts returns for the ABSENCE of a record; writing it
// would be a measurement asserting there was no measurement, and would give a
// caller a way to park an unmeasured run in the field that is supposed to
// prove the suite ran.
// ONE binding, in lib/commit-sha.ts. `harness.sha` below asks the same
// question of a different field, and a second copy would be two deciders
// that agree (#602).
const MEASURED_SHA = COMMIT_SHA;

const SuiteMeasurementShape = {
  // #673 — three words, and `PARTIAL` is not a third result. It says the
  // reading was taken over something smaller than the suite, which
  // `readSuiteMeasurement` resolves to UNMEASURED by name, so no gate can
  // act on it. `UNMEASURED` itself is still not writable: recording it would
  // be a measurement saying there was no measurement.
  verdict: z.enum(["PASS", "FAIL", "PARTIAL"]),
  measuredSha: z.string().regex(MEASURED_SHA, "measuredSha must be a commit SHA (7-40 hex), not a ref name"),
  failures: z.number().int().nonnegative(),
  measuredAt: z.string().optional(),
  // #490 — what the run covered, beside what it found. A verdict with no
  // coverage beside it cannot tell `0 fail` over 324 files from `0 fail` over
  // one empty one, and both print the same summary.
  //
  // `.nullable()`, and the recorder writes null rather than omitting the key
  // when a runner does not report a count: absent means "a harness older than
  // this field", null means "this runner was asked and did not say", and 0
  // means "it said none". Collapsing those is the defect one level down.
  tests: z.number().int().nonnegative().nullable().optional(),
  files: z.number().int().positive().nullable().optional(),
  // #673 — `tests` is the COLLECTED total and `ran` is `pass + fail`. On run
  // `wf_62d68d55-81c` those were 13915 and 13084, the changelog carried one
  // and this record carried the other, and nothing said which was which. The
  // difference is exactly `skip + todo`, so the three are recorded beside the
  // total and a reader never has to subtract to find out what a number means.
  //
  // `ran` is always a number on a measured run — it is `pass + fail`, and a
  // run with neither is refused upstream. `skip` and `todo` are `.nullable()`
  // for the reason `tests` and `files` are: a runner that reports no skip
  // count and a runner that skipped none are opposite facts, and `0` is the
  // value that would let a reader add them together. Absent on all three
  // means "recorded by a harness older than #673".
  ran: z.number().int().nonnegative().optional(),
  skip: z.number().int().nonnegative().nullable().optional(),
  todo: z.number().int().nonnegative().nullable().optional(),
  // #323 — the names beside the count. `failures` is a number, and the
  // refusal two fields up says "a FAIL must name at least one" while naming
  // nothing. A schema is a FILTER (#646): a recorder that writes these and a
  // schema that does not declare them is a record that silently loses them.
  //
  // The list may be SHORTER than `failures` and that is not a contradiction:
  // a module-scope error counts toward the total and prints no test name,
  // because the test that would carry it never ran. `describeSuiteFailures`
  // in lib/suite-run-reading.ts is the one place that says so in words.
  failingTests: z.array(z.string()).optional(),
  errors: z.number().int().nonnegative().nullable().optional(),
  // #323 SC-4 — how much work the run did, beside what it found.
  //
  // The 2026-10-11 series this issue is about left exactly one usable lead:
  // the run that failed executed 384 more assertions than either clean run,
  // against an almost identical test count. Nobody could say so at the time,
  // because the number lived in a terminal scrollback. Recorded, it is a
  // number a reader can compare across two PRs.
  //
  // `.nullable()`, for the reason `tests` gives above: absent means a
  // harness older than this field, null means the runner was asked and did
  // not say, and a number means it said. No gate reads it — a run executing
  // more assertions than the one before it is not a failure.
  expectCalls: z.number().int().nonnegative().nullable().optional(),
};

/**
 * The field names the measurement carries, exported so gates/schema-parity.test.ts
 * can check gates/SCHEMA-GUIDE.md against the schema in both directions — a
 * field added here and left undocumented turns that test red.
 */
export const SUITE_MEASUREMENT_FIELDS = Object.keys(SuiteMeasurementShape);

export const SuiteMeasurementSchema = z.object(SuiteMeasurementShape).superRefine((m, ctx) => {
  // A verdict its own count contradicts is not a result in either direction,
  // and the write path is where that is cheapest to stop.
  if (m.verdict === "PASS" && m.failures > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `suiteMeasurement: PASS with ${m.failures} failing test(s) — a PASS must carry zero failures`,
      path: ["failures"],
    });
  }
  if (m.verdict === "FAIL" && m.failures === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "suiteMeasurement: FAIL with no failing tests — a FAIL must name at least one",
      path: ["failures"],
    });
  }
  // #490. `files: z.number().positive()` refuses a run over no files, and on
  // its own that would be the PROXY enforced in place of the property: one
  // empty file satisfies it and measures nothing. A recorded `tests: 0` is
  // the property, and it is the shape this field exists to make visible.
  if (m.tests === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        'suiteMeasurement: a record carrying "tests": 0 is not a measurement — a runner that ' +
        "discovered nothing to run exits exactly like a clean suite (#490)",
      // Worded so it cannot be mistaken for `lib/suite-run-reading.ts`'s
      // refusal, which says "executed 0 tests". The two are a legitimate
      // pair — this one also catches a state the recorder did not produce —
      // but a test asserting on the reading's sentence must not be able to
      // pass on this one's. Measured: with identical wording, disabling the
      // reading's refusal left two rows green that exist to witness it.
      path: ["tests"],
    });
  }
});

// ── Evidence pre-validation (#235) ────────────────────────────────────────
//
// The scope gate dry-runs every AC's evidence command before Marcus runs. That
// result used to exist only as stdout from a promise nobody awaited: the gate
// wrote workflow-state.json, started the gate tests, and the verdict arrived
// afterwards into a log. A reading no later check can read is not a check.
//
// Unlike suiteMeasurement, UNMEASURED IS writable here, and the difference is
// deliberate. There, a recorded UNMEASURED would be a way to park an unmeasured
// run in the field that proves the suite ran. Here the failure mode runs the
// other way: a pre-validation that threw and a pre-validation that found
// nothing wrong both used to leave the field empty, and a reader cannot tell
// an absent field from a clean one. So a throw is recorded, with its reason,
// and absence keeps its own meaning — nobody got as far as measuring.
export const PREVALIDATION_VERDICTS = ["PASS", "FAIL", "UNMEASURED"] as const;
export const PREVALIDATION_AC_STATUSES = ["ok", "broken", "empty", "skipped"] as const;

export const BASELINE_VERDICTS = ["MEASURED", "UNMEASURED"] as const;

/**
 * Which harness checkout graded this run (#602).
 *
 * `UNMEASURED` IS writable here, for `evidencePrevalidation`'s reason and
 * not `suiteMeasurement`'s: there, a recorded UNMEASURED would be a way to
 * park an unmeasured run in the field that proves the suite ran. Here the
 * failure mode runs the other way — a harness whose SHA could not be read
 * and a harness nobody asked about both leave the field absent, and a
 * reader cannot tell them apart. So a failed reading is recorded with its
 * reason, and absence keeps its own meaning: a run from before this field
 * existed, or one that never got as far as asking.
 *
 * `sha` reuses `MEASURED_SHA`, which is `COMMIT_SHA` from lib/commit-sha.ts
 * — ONE binding, because `measuredSha` above asks the same question of a
 * different field and two copies would be two deciders that agree.
 *
 * The contradictions below are refused for the same reason the baseline's
 * are: a verdict that disagrees with the fields beside it lets a reader
 * pick whichever half suits them.
 */
export const HarnessSchema = z.object({
  reading: z.enum(["MEASURED", "UNMEASURED"]),
  sha: z.string().regex(MEASURED_SHA, "harness.sha must be a commit SHA (7-40 hex), not a ref name").nullable(),
  branch: z.string().nullable(),
  dirty: z.array(z.string()),
  // null is NOT zero: a checkout with no upstream is one nobody can say
  // anything about, and 0 would be the silent default (#602).
  behind: z.number().int().nonnegative().nullable(),
  behindReason: z.string().nullable(),
  reason: z.string().nullable(),
}).superRefine((h, ctx) => {
  if (h.reading === "UNMEASURED") {
    if (!h.reason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "harness: UNMEASURED with no reason — an absence nobody can explain is not actionable",
      });
    }
    if (h.sha !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `harness: UNMEASURED while naming a SHA (${h.sha}) — a reading that could not be taken has no SHA to report`,
      });
    }
    return;
  }
  if (h.sha === null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "harness: MEASURED with no SHA — the SHA is the measurement",
    });
  }
  if (h.reason !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `harness: MEASURED while carrying a failure reason (${h.reason}) — one of the two is wrong`,
    });
  }
  // `behind` and `behindReason` are the same pair one level down: exactly
  // one of them says what happened.
  if ((h.behind === null) === (h.behindReason === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        h.behind === null
          ? "harness: behind is null with no behindReason — a number nobody could read must say why"
          : `harness: behind is ${h.behind} AND behindReason is set — a count and an excuse for not counting`,
    });
  }
});

/**
 * The threshold as the AC wrote it, copied into the baseline (#669).
 *
 * Loose on purpose — it is a RECORD of what was there, not a second place
 * that decides what a valid threshold is. `ThresholdSchema` above is that
 * place, and a baseline refusing a threshold the AC schema accepted would be
 * two deciders for one question.
 */
export const BaselineThresholdSchema = z.object({
  op: z.string().optional(),
  value: z.union([z.string(), z.number()]).optional(),
  unit: z.string().optional(),
});

/**
 * What an AC's evidence command printed on the pre-change tree, beside the
 * bar it will be judged against (#669).
 *
 * The contradictions below are refused for the same reason the reading's own
 * `UNMEASURED with no reason` is: an absence nobody can explain is not
 * actionable, and a verdict that disagrees with the fields beside it lets a
 * reader pick whichever half suits them.
 */
export const BaselineSchema = z.object({
  verdict: z.enum(BASELINE_VERDICTS),
  output: z.string(),
  reason: z.string().nullable(),
  threshold: BaselineThresholdSchema.nullable(),
  satisfiesThreshold: z.boolean().nullable(),
}).superRefine((b, ctx) => {
  if (b.verdict === "UNMEASURED") {
    if (!b.reason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "baseline: UNMEASURED with no reason — an absence nobody can explain is not actionable",
        path: ["reason"],
      });
    }
    if (b.satisfiesThreshold !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `baseline: UNMEASURED carrying satisfiesThreshold=${b.satisfiesThreshold} — an output ` +
          "nobody could read was reduced to a threshold comparison, which is how " +
          "`bun test v1.3.14 (d1632b29)` once counted as evidence",
        path: ["satisfiesThreshold"],
      });
    }
    return;
  }
  if (b.reason !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "baseline: reason is only for UNMEASURED — a measured output explains itself",
      path: ["reason"],
    });
  }
  if (b.output.trim().length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "baseline: MEASURED with no output — a command that printed nothing measured nothing",
      path: ["output"],
    });
  }
  if (b.satisfiesThreshold !== null && b.threshold === null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "baseline: satisfiesThreshold recorded against no threshold — there was no bar to clear",
      path: ["satisfiesThreshold"],
    });
  }
});

export const PrevalidatedACSchema = z.object({
  id: z.string(),
  status: z.enum(PREVALIDATION_AC_STATUSES),
  // The pre-change reading (#669). Optional: a reading written before the
  // field existed still validates, the same amnesty `broken` and `takenAt`
  // have.
  baseline: BaselineSchema.optional(),
  autoFixed: z.boolean().optional(),
  originalCommand: z.string().optional(),
  fixedCommand: z.string().optional(),
  needsRewrite: z.boolean().optional(),
  diagnostic: z.string().optional(),
}).superRefine((ac, ctx) => {
  // An auto-fix that reports only its replacement cannot be reviewed: there is
  // nothing to compare it to, and a repaired command is indistinguishable from
  // one that was always written that way.
  if (ac.autoFixed) {
    for (const field of ["originalCommand", "fixedCommand"] as const) {
      if (!ac[field]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${ac.id}: autoFixed without ${field} — an auto-fix must carry both the original and the fixed command`,
          path: [field],
        });
      }
    }
  }
});

/**
 * Which gate took the reading. Optional: a reading written before #264 has no
 * answer.
 *
 * In phase order, which is what `shouldRetakePrevalidation` and
 * `prevalidationViolations` both read. `ship` joined the list in #280, where
 * the ship gate was found consuming whatever block the verify gate left
 * behind — on run `wf_ea3e428f-64f` a reading an hour old that disagreed with
 * the tree by four ACs.
 */
export const PREVALIDATION_SOURCES = ["scope", "verify", "ship"] as const;

export type PrevalidationSource = (typeof PREVALIDATION_SOURCES)[number];

const EvidencePrevalidationShape = {
  verdict: z.enum(PREVALIDATION_VERDICTS),
  checkedAt: z.string(),
  acs: z.array(PrevalidatedACSchema),
  // The ids a FAIL refuses for (#274).
  //
  // `prevalidationViolations` in gates/workflow.test.ts — the single site that
  // turns this reading into a refusal — names the ACs to fix out of this key,
  // and no writer produced it until #274. So every genuine FAIL refused with
  // "no broken AC ids were recorded", which is true of the key and false of
  // the reading: the per-AC results were under `acs` all along. Fail-closed,
  // so nothing shipped that should not have, but a refusal that cannot name
  // what to fix costs the heal loop a round and teaches it nothing.
  //
  // Optional, so a reading written before this field existed still validates —
  // the same compatibility `takenAt` has. It is NOT optional on a FAIL: the
  // superRefine below requires it there, because that is the only verdict
  // whose whole job is to name something.
  broken: z.array(z.string()).optional(),
  // The ids whose pre-change output already satisfied their own threshold
  // (#669).
  //
  // Derived from the baselines under `acs`, never supplied, and cross-checked
  // below in both directions: a list that disagrees with its own results is
  // refused, and a reading that omits the key while its results carry a
  // satisfied baseline is refused too. Optional only so a reading written
  // before the field existed still validates — those carry no baselines, so
  // the derived list is empty and the absence agrees with it.
  alreadySatisfied: z.array(z.string()).optional(),
  reason: z.string().nullable(),
  // Which gate measured this (#264).
  //
  // "A reading exists" cannot separate two cases that want opposite treatment
  // on the next verify attempt: the scope gate measured this run's STARTING
  // conditions, which re-measuring after Marcus has run would answer a
  // different question; or a previous verify attempt measured it, in which
  // case freezing that reading means no heal round can ever clear a refusal.
  // #261 could not tell them apart and froze both, so run wf_c71f950f-c88
  // spent four verify attempts judged against one reading taken in the wrong
  // directory, with all six of its ACs passing.
  //
  // Optional, so a reading written before this field existed still validates
  // and still behaves exactly as it did — absent is treated as "not verify",
  // which preserves it.
  takenAt: z.enum(PREVALIDATION_SOURCES).optional(),
};

/**
 * The field names the reading carries, exported so the parity test in
 * test/unit/evidence-prevalidation-gate.test.ts can check gates/SCHEMA-GUIDE.md
 * against the schema in both directions.
 */
export const EVIDENCE_PREVALIDATION_FIELDS = Object.keys(EvidencePrevalidationShape);

export const EvidencePrevalidationSchema = z.object(EvidencePrevalidationShape).superRefine((r, ctx) => {
  const broken = r.acs.filter((ac) => ac.status === "broken");

  // `broken` is DERIVED, so it is checked against what it claims to summarise
  // rather than taken on its word (#274). A list a writer could set
  // independently of `acs` is a second source of truth for the same fact, and
  // the reader — the gate's refusal — would name whichever one was wrong.
  const named = r.broken;
  if (named !== undefined) {
    const measured = broken.map((ac) => ac.id);
    const differs =
      named.length !== measured.length || named.some((id, i) => id !== measured[i]);
    if (differs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `evidencePrevalidation: broken names [${named.join(", ")}] but the results classify ` +
          `[${measured.join(", ")}] broken — a derived list that disagrees with its own results ` +
          `is a second source of truth, and the refusal would name the wrong AC`,
        path: ["broken"],
      });
    }
  } else if (r.verdict === "FAIL") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "evidencePrevalidation: FAIL with no `broken` list — the gate's refusal names the ACs to " +
        "fix out of this field, and a FAIL that names none costs a heal round and teaches it nothing",
      path: ["broken"],
    });
  }

  // #669 — the vacuous-AC list, held to its own results the same way.
  const satisfied = alreadySatisfiedIds(r.acs);
  if (r.alreadySatisfied !== undefined) {
    const named = r.alreadySatisfied;
    const differs =
      named.length !== satisfied.length || named.some((id, i) => id !== satisfied[i]);
    if (differs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `evidencePrevalidation: alreadySatisfied names [${named.join(", ")}] but the baselines ` +
          `classify [${satisfied.join(", ")}] as already satisfied — the gate's refusal would ` +
          "name the wrong AC",
        path: ["alreadySatisfied"],
      });
    }
  } else if (satisfied.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        `evidencePrevalidation: ${satisfied.length} AC baseline(s) already satisfy their own ` +
        "threshold and the reading names none — a vacuous AC that nothing records is one " +
        "nothing can refuse",
      path: ["alreadySatisfied"],
    });
  }

  if (r.verdict === "FAIL" && broken.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "evidencePrevalidation: FAIL with no broken evidence command — a FAIL must name at least one",
      path: ["acs"],
    });
  }
  if (r.verdict === "PASS" && broken.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `evidencePrevalidation: PASS with ${broken.length} broken evidence command(s) — a PASS must carry none`,
      path: ["acs"],
    });
  }
  if (r.verdict === "UNMEASURED") {
    if (!r.reason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "evidencePrevalidation: UNMEASURED with no reason — an absence nobody can explain is not actionable",
        path: ["reason"],
      });
    }
    if (r.acs.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `evidencePrevalidation: UNMEASURED with ${r.acs.length} AC result(s) — results mean it was measured`,
        path: ["acs"],
      });
    }
  } else if (r.reason !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "evidencePrevalidation: reason is only for UNMEASURED — a measured verdict explains itself through its ACs",
      path: ["reason"],
    });
  }
});

export const WorkflowStateSchema = z.object({
  schemaVersion: z.literal(2),
  issue: z.number(),
  repo: z.string().optional(),
  issueRepo: z.string().optional(),
  projectRoot: z.string().optional(),

  /**
   * The tree a gate check must MEASURE, as opposed to `projectRoot`, which is
   * where configuration is READ from (#314).
   *
   * On a worktree-isolated run these differ: `projectRoot` is the main
   * checkout, already merged and green by construction, while the change under
   * test lives in `.claude/worktrees/<run>-N`. Eight checks executed commands
   * against `projectRoot` and therefore measured the wrong tree — `tsc-pass`
   * typechecked `main`, `code-committed` ran `git status` on a checkout the
   * work was never in, and `code-pushed` asked whether `main` was ahead of its
   * upstream. All three passed unconditionally.
   *
   * ship.js writes this whenever it establishes the commit directory. Absent is
   * a refusal rather than a fallback to `projectRoot`: falling back is exactly
   * the behaviour being removed, and it is indistinguishable from a correct
   * measurement.
   */
  treeUnderTest: z.string().optional(),

  /**
   * Every worktree this run built in, so a gate can read each one's `origin`
   * off the disk (#414, follow-up to #218).
   *
   * `treeUnderTest` names ONE tree. A decomposed run has one worktree per
   * sub-issue, and the #218 incident was a second agent landing in a
   * different checkout while the first was correct — so checking only the
   * tree under test reads the right answer off the wrong worktree.
   *
   * `reportedRepo` is what the AGENT said `git remote get-url origin`
   * printed. It is recorded, not trusted: the gate compares the disk, and
   * keeping the reply beside it is what lets the refusal distinguish "the
   * worktree is in the wrong place" from "the reply was right and the
   * checkout disagrees". The second is the case the ship workflow
   * structurally cannot see, because the reply is the only remote it has.
   *
   * Absent is not a pass — `worktreeRepoViolations` refuses an empty list,
   * because every run reaching this gate has at least a tree under test.
   */
  worktrees: z.array(z.object({
    path: z.string(),
    reportedRepo: z.string().optional(),
  })).optional(),

  slug: z.string(),
  phase: z.enum(["GOAL", "DISCOVERY", "SCOPE", "BUILD", "VERIFY", "SHIP", "DONE", "CIRCUIT_BREAK"]),
  issueGoal: z.string().min(1, "issueGoal cannot be empty"),

  sourceSpecs: z.array(SourceSpecSchema).optional(),

  sizing: z.object({
    predicted: z.enum(["XS", "S", "M", "L"]).optional(),
    ceremonyTier: z.enum(["LIGHT", "STANDARD", "THOROUGH"]).optional(),
    actualFiles: z.number().optional(),
    actualMinutes: z.number().optional(),
  }).optional(),

  acs: z.array(ACSchema),

  /**
   * Dev- and prod-server liveness as the prove gate measured it, or did not
   * (#304).
   *
   * `UNMEASURED` is a first-class status, not an absence. The prove gate used
   * to `process.exit(1)` when a server did not answer at a route hardcoded
   * into the harness; the route is read from `dev.healthPath` now, and a
   * consumer that has not set one cannot be probed. Reporting DOWN for that
   * consumer is a false FAIL on a healthy server, so the gate does not refuse
   * — which means the gap has to be written down somewhere durable, or
   * relaxing the refusal is a silent fail-open.
   *
   * Nothing refuses on this yet; #346 defines the refusal that should.
   */
  liveness: z.array(z.object({
    tier: z.string(),
    status: z.enum(["UP", "DOWN", "UNMEASURED"]),
    detail: z.string(),
  })).optional(),

  governingSpec: z.object({
    path: z.string(),
    detectedFrom: z.string().optional(),
  }).optional(),

  agents: z.object({
    marcus: AgentSchema,
    quinn: AgentSchema,
    rook: RookAgentSchema,
  }).optional(),

  environments: z.object({
    local: EnvironmentLocalSchema,
    prod: EnvironmentProdSchema,
  }).optional(),

  gates: z.object({
    scope: GateResultSchema,
    verify: GateResultSchema,
    ship: GateResultSchema,
  }).optional(),

  iterationCount: z.number().optional(),
  startTs: z.string().optional(),
  updatedTs: z.string().optional(),

  phaseTimings: z.record(z.string(), z.array(PhaseTimingEntry)).optional(),

  gateContract: z.object({
    /**
     * How many tests each file declared at the last gate run (#307 SC-A19).
     *
     * Carried across gate runs so a heal round that deletes a test is
     * visible to the re-run that follows it. Not banked when a regression
     * is found — see `nextCensus`.
     */
    testCensus: z.record(z.string(), z.number()).optional(),
    /**
     * The gate's HMAC over `testCensus` and the run's slug (#494).
     *
     * Declared because a `z.object` is a FILTER, not a description: a field
     * the schema does not name is stripped from every parsed state, so an
     * undeclared signature would reach the next gate run looking exactly
     * like one an agent had deleted.
     *
     * `.optional()` on purpose, and it is not a hole. Making it required
     * would refuse the state file rather than report the erasure, which
     * turns a detectable tamper into a crashed run — and the heal agent
     * writes this file through `writeWorkflowState`, so the refusal would
     * land on the wrong party. The detection is in `readPersistedCensus`
     * and `censusVerdict`, where an absent signature beside an existing
     * witness reads UNMEASURED.
     */
    testCensusSignature: z.string().optional(),
    /**
     * Which reader took `testCensus` — `TEST_CENSUS_READER` (#883).
     *
     * Declared for the same reason the signature is: a `z.object` is a
     * FILTER, so an undeclared stamp would be stripped on every parse and
     * every round would look like a reader change.
     *
     * Absent means the pre-#883 reader, which is the whole point: a banked
     * census with no stamp was taken by an instrument that counted prose
     * and missed `test.each`, so its numbers are not comparable with this
     * one's. `censusVerdict` reads that as UNMEASURED rather than as a
     * regression, and the round banks the new reading so the NEXT one
     * compares like with like.
     */
    testCensusReader: z.string().optional(),
    environments: z.any().optional(),
    verdicts: z.any().optional(),
    evidence: z.any().optional(),
    baselines: z.object({
      testBaseline: z.number().optional(),
      /**
       * Why no number is recorded (#307). Present exactly when `testBaseline`
       * is absent, and never beside it: a reason sitting next to a `0` would
       * let `?? 0` keep reading the run as a measured clean tree, which is
       * the defect the reason exists to report.
       */
      testBaselineUnmeasured: z.string().optional(),
      tscBaseline: z.number().optional(),
    }).optional(),
  }).optional(),

  changelog: z.array(ChangelogEntry).optional(),

  verifyBlockers: z.array(z.object({
    id: z.string(),
    description: z.string(),
    fixCommit: z.string().optional(),
    quinnReverified: z.boolean().default(false),
  })).optional(),

  /**
   * What this run decided to measure, and what it decided not to (#251).
   *
   * A finished run showing six ACs is ambiguous: six because the issue had
   * six criteria, or six because one was dropped? Run wf_e105dd33-220 was the
   * second, and nothing anywhere recorded it. `deferrals` is the answer, and
   * `uncovered` must be empty on any run that got past discovery — a
   * non-empty one is a run that shipped against criteria it never measured.
   */
  acCoverage: z.object({
    criteriaCount: z.number(),
    acCount: z.number(),
    covered: z.array(z.string()),
    deferrals: z.array(z.object({
      specElement: z.string(),
      reason: z.string(),
      subIssue: z.number().optional(),
    })),
    uncovered: z.array(z.string()),
  }).nullable().optional(),

  /**
   * Which run wrote this file (#288).
   *
   * `WORK_DIR` is keyed by slug, so every run of one issue writes into one
   * directory. Without this a reader cannot tell a live run's state file from
   * the previous night's — and on 2026-10-13 a healthy #254 run was cancelled
   * on exactly that misreading. `gates/run-attribution.ts` compares it against
   * the directory's `run.json` marker; a disagreement reads as MIXED.
   */
  runId: z.string().optional(),

  /**
   * The prior branch this run adopted work from, as detection reported it
   * (#288). Null means detection ran and found none; absent means nobody
   * looked.
   *
   * ship.js has passed this to `initWorkflow` since the field existed and
   * nothing persisted it — the call is assembled into a `bun -e` template
   * string, so TypeScript never saw the excess property and the drop was
   * silent. It is why #185 and #223 each had to reconstruct prior-branch
   * detection from scratch to investigate it.
   */
  priorWork: z.object({
    branch: z.string().optional(),
    refName: z.string().optional(),
    commitCount: z.number().nullable().optional(),
    acStatus: z.array(z.object({
      id: z.string(),
      status: z.string(),
      evidence: z.string().optional(),
    })).optional(),
  }).passthrough().nullable().optional(),

  /**
   * Where each AC's verdict came from: earned by this run, or adopted from a
   * prior branch (#288).
   *
   * A run that inherited six passing ACs and a run that implemented six
   * passing ACs produce the same artefact without it. Every AC in the prior
   * work's list is labelled, because an absent entry is what an AC nobody
   * classified looks like.
   */
  acProvenance: z.record(z.string(), z.object({
    source: z.enum(["adopted", "this-run"]),
    branch: z.string().optional(),
  })).optional(),

  bootstrappedFrom: z.string().optional(),
  beforeState: z.object({
    type: z.enum(["text", "screenshot", "api", "data", "none"]),
    path: z.string().nullable(),
    capturedAt: z.string(),
    description: z.string().optional(),
  }).optional(),

  /**
   * Which of the three readings the prove gate took of `beforeState` (#1540).
   *
   * `beforeState` has no producer in this tree and never had one, so the
   * absent case is the only one the corpus contains. It is recorded rather
   * than inferred because `beforeState.type` admits `"none"` — /goal is told
   * to write that when it looked and found nothing — and a reader cannot
   * otherwise tell "nobody looked" from "looked, nothing there".
   */
  beforeStateStatus: z.enum(["CAPTURED", "DECLARED_NONE", "UNMEASURED"]).optional(),

  /**
   * Why no before-state was read (#1540). Present exactly when
   * `beforeStateStatus` is `UNMEASURED`, and deleted when it is not —
   * `recordBeforeState` keeps the two exclusive, for the same reason
   * `testBaselineUnmeasured` is exclusive with `testBaseline`.
   */
  beforeStateUnmeasured: z.string().optional(),

  issueType: z.enum(["feature", "bug-fix", "bug", "refactor", "chore"]).optional(),
  rca: z.object({
    rootCause: z.string().optional(),
    prediction: z.string().optional(),
    predictionVerified: z.boolean().optional(),
  }).optional(),

  blastRadius: z.object({
    filesRead: z.number(),
    filesChanged: z.number(),
  }).optional(),

  foundIssues: z.array(z.object({
    description: z.string(),
    disposition: z.enum(["fixed", "filed", "scoped-out"]).optional(),
    issueNumber: z.number().optional(),
  })).optional(),

  filesChangedOutsideBrief: z.array(z.string()).optional(),

  conformityFindings: z.any().optional(),

  preExistingFailures: z.array(z.string()).optional(),

  /**
   * The commit the run built and measured. Written by
   * `scripts/record-build-commit.ts`.
   *
   * Read at the ship gate (`gates/workflow.test.ts`) to decide whether the run
   * has a commit at all, and undeclared until #317 — a field that gates
   * shipping was not in the contract describing the state it is shipped from.
   */
  buildCommit: z.string().optional(),

  /** The merge commit, written by `gates/orchestrator.ts` after the merge. */
  mergeCommitSha: z.string().optional(),

  /**
   * Instruction-compliance grades for the run's agents, written by
   * `scripts/persist-compliance.ts`. `z.any()` rather than a shape: the
   * grader owns the structure and this schema only needs to stop claiming the
   * field does not exist.
   */
  compliance: z.any().optional(),

  // Absent means UNMEASURED (#224). Write it with
  // scripts/record-suite-measurement.ts, never by hand.
  suiteMeasurement: SuiteMeasurementSchema.optional(),

  // The scope gate's evidence dry-run (#235). Absent means UNMEASURED — the
  // gate never got as far as measuring. Written by the scope gate, not by hand.
  evidencePrevalidation: EvidencePrevalidationSchema.optional(),

  // Which harness graded this run (#602). Absent means UNMEASURED, and that
  // is the state every run before this field was in: a stale harness and a
  // current one emit byte-identical artefacts, so the run's own output
  // could never say which validator produced its verdicts. Written by
  // scripts/record-harness-provenance.ts, never by hand.
  harness: HarnessSchema.optional(),
});

export type WorkflowState = z.infer<typeof WorkflowStateSchema>;

// ── AFK batch plan schema (#468) ────────────────────────────

const REJECTED_SKIP_REASONS = [
  "needs investigation",
  "needs browser testing",
  "can't do from here",
];

export const AfkBatchPlanSchema = z.object({
  approvedAt: z.string(),
  planned: z.array(z.number()),
  shipped: z.array(z.number()),
  skipped: z.array(z.object({
    issue: z.number(),
    reason: z.string(),
    delegationAction: z.string().optional(),
  })),
  inProgress: z.number().nullable(),
});

export type AfkBatchPlan = z.infer<typeof AfkBatchPlanSchema>;

export { REJECTED_SKIP_REASONS };

// ── Adversary report schema (ADR-009 B1) ──────────────────────

export const AdversaryReportSchema = z.object({
  gameable: z.number(),
  approved: z.boolean(),
  exploits: z.array(z.object({
    acId: z.string(),
    exploit: z.string(),
    recommendation: z.string(),
  })),
});

// ── Chain artifact schemas ──────────────────────────────────

export const GoalRecordSchema = z.object({
  contractVersion: z.string(),
  id: z.string(),
  goalStatement: z.string().min(1),
  governingSpec: z.object({
    path: z.string(),
    detectedFrom: z.string().optional(),
  }).optional(),
  successCriteria: z.array(z.object({
    id: z.string(),
    assertion: z.string(),
    evidenceType: z.string(),
    threshold: z.object({ op: z.string(), value: z.string(), unit: z.string().optional() }),
  })),
  scopeBoundary: z.object({ in: z.array(z.string()), out: z.array(z.string()) }).optional(),
  artifactRef: z.object({ type: z.string(), locator: z.string() }).optional(),
});

export const ShipEvidenceSchema = z.object({
  contractVersion: z.string(),
  issueNumber: z.number(),
  gateOut: z.object({
    status: z.enum(["PASS", "FAIL"]),
    evidence: z.array(z.object({
      criterion: z.string(),
      // PENDING is a legitimate ship-time state (#2255): an OUTCOME criterion
      // waits for Quinn or /prove, and the verify gate passes it through
      // (checkVerifyPendingACs). The writer copies the criterion's verdict.
      result: z.enum(["PASS", "FAIL", "SKIP", "PENDING"]),
      detail: z.any().optional(),
    })),
  }),
  mergeCommitSha: z.string().optional(),
  capturedAt: z.string(),
  iterationCount: z.number().optional(),
  sizing: z.object({ predicted: z.string().optional(), actual: z.string().optional() }).optional(),
});

/**
 * `prove-evidence.json`'s `beforeEvidence` block (#1540).
 *
 * Four arms, and the fourth is the reason this is a union rather than a
 * widening. The first three are what `beforeEvidenceFor` emits; the last is
 * every artefact written before #1540, which carries no `status` at all and
 * still sits on disk under `~/.rungate`. `gates/chain.test.ts` validates
 * whatever artefact it finds, so a schema that admitted only the new shape
 * would redden on a run nobody touched.
 *
 * UNMEASURED declares no `type`, which is the whole point: the old fallback
 * put `"none"` there, and `"none"` is a value /goal legitimately writes. The
 * other arms keep `type` and `capturedAt` REQUIRED, so admitting the absent
 * case costs nothing on the cases that were already honest.
 */
const BeforeEvidenceSchema = z.union([
  // `.strict()` carries the claim. Zod strips unknown keys by default, so a
  // block spelling `{ status: "UNMEASURED", type: "none" }` would otherwise
  // be ACCEPTED with the type quietly discarded — the declaration would read
  // as enforced while admitting exactly the shape it exists to forbid.
  z.object({
    status: z.literal("UNMEASURED"),
    reason: z.string(),
  }).strict(),
  z.object({
    status: z.literal("DECLARED_NONE"),
    type: z.literal("none"),
    path: z.null(),
    capturedAt: z.string(),
    description: z.string(),
  }),
  z.object({
    status: z.literal("CAPTURED"),
    type: z.enum(["text", "screenshot", "api", "data"]),
    path: z.string().nullable(),
    capturedAt: z.string(),
    description: z.string().optional(),
  }),
  // Pre-#1540 artefacts. No `status`, and `"none"` here is ambiguous by
  // construction — that ambiguity is what the issue was about, and it cannot
  // be resolved retroactively for a file already written.
  z.object({
    type: z.enum(["text", "screenshot", "api", "data", "none"]),
    path: z.string().nullable(),
    capturedAt: z.string(),
    description: z.string(),
  }),
]);

/**
 * One row of `prove-evidence.json`'s `criteriaResults` (#1559). The shape all
 * three writers already emit — B3's reproducer, `gates/prove.test.ts` and
 * `workflows/prove.js` — and the one the deleted
 * `config/prove-evidence.schema.json` declared. SKIP is the reproducer's
 * verdict for a UI criterion it has no browser to check.
 */
const CriterionResultSchema = z.object({
  scId: z.string(),
  verdict: z.enum(["PASS", "FAIL", "SKIP"]),
  evidence: z.string(),
});

export const ProveEvidenceSchema = z.object({
  issueNumber: z.number(),
  verdict: z.enum(["PROVEN", "UNPROVEN", "INCONCLUSIVE"]),
  // Required, but not `.min(1)`: an INCONCLUSIVE with no criteria is a record
  // `gates/prove.test.ts` legitimately writes. That a PROVEN needs a PASS row
  // is `buildProveEvidence`'s rule, because it is about two fields at once.
  criteriaResults: z.array(CriterionResultSchema),
  commitSHA: z.string(),
  capturedAt: z.string(),
  beforeEvidence: BeforeEvidenceSchema,
  afterEvidence: z.object({
    type: z.enum(["text", "screenshot", "api", "data", "none"]),
    path: z.string().nullable(),
    capturedAt: z.string(),
    environment: z.enum(["local", "prod"]),
    description: z.string(),
    // Who observed the after-state (#2262): `AFTER_OBSERVERS` in
    // gates/gate-executor.ts, which decides the types each may report. Optional
    // because a `none` record has no observer.
    observedBy: z.enum(["reproducer", "quinn"]).optional(),
  }),
  comparisonSummary: z.string(),
  quinnVerdict: z.enum(["PASS", "FAIL", "SKIP"]).optional(),
  reproduced: z.boolean(),
  gaps: z.array(z.object({ ac: z.string(), status: z.string(), detail: z.string() })).optional(),
});
