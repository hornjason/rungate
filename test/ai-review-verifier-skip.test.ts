/**
 * Covers #5215: the verifier group is not convened on a round with no blocking
 * finding.
 *
 * The evidence step already counts the round's blocking findings (#1481). It
 * now publishes `verifiers=skip` when that count is 0 and `verifiers=run` when
 * it is above 0, and publishes nothing when it could not count. Each verifier's
 * prompt is gated on that output through `aiReviewGatedPrompt`, the gate the
 * unchanged-diff case already uses, so the job gains no `if:`
 * (`lib/conformity.ts` `aiReviewAuthScript` refuses one on any step). At the
 * pinned claude-code-action (`src/entrypoints/run.ts:212-221`) an empty prompt
 * is no trigger, and the action returns before its Claude Code install and
 * before any model call.
 *
 * The gate fails open: a count that is unset, empty or anything but `skip`
 * runs the verifiers exactly as before. The value is a word and not the number
 * because GitHub compares loosely: an unset output is `null`, and `null` and
 * `'0'` both coerce to the number 0, so a `!= '0'` gate would skip the
 * verifiers whenever the evidence step failed to publish. VS-3 evaluates the
 * gate under those documented rules.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { declaredBunVersion, setupBunEnv, setupBunWith } from "../lib/bun-version";
import { CLAUDE_CODE_ACTION } from "../lib/claude-code-action";
import { GOOGLE_AUTH_ACTION } from "../lib/google-auth-action";
import { aiReviewJuryGate } from "../lib/ai-review-jury";
import { AI_REVIEW_JURY_UNMEASURED_TITLE, AI_REVIEW_PASS_VERDICT, AI_REVIEW_BLOCK_VERDICT, main } from "../lib/scaffold/ai-review-findings";
import {
  AI_REVIEW_BALLOT_DIR_OUTPUT,
  AI_REVIEW_BUILT_ON_VAR,
  AI_REVIEW_EVIDENCE_STEP_ID,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_FINDINGS_PATH_VAR,
  AI_REVIEW_JOB,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_UNCHANGED_STEP_ID,
  AI_REVIEW_UNCHANGED_VAR,
  AI_REVIEW_VERIFIER_GROUP_SIZE,
  AI_REVIEW_VERIFIER_STEP_IDS,
  AI_REVIEW_VERIFIERS_STEP_ID,
  aiReviewVerifierEnvVar,
  buildReviewRunStep,
  buildVerifierEvidenceScript,
  buildVerifierPrompt,
  type VertexCiDecision,
} from "../lib/scaffold/ai-review-step";
import { actionRef } from "../lib/workflow-actions";

// These cases spawn bash and git; the 5s default flakes on a loaded machine.
setDefaultTimeout(30_000);

const REPO_ROOT = join(import.meta.dir, "..");
const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});
function scratchDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(d);
  return d;
}

/** The output and its two values, written out: the contract between the step and the gate. */
const OUTPUT = "verifiers";
const SKIP = "skip";
const RUN = "run";

const BLOCKING = Object.keys(AI_REVIEW_SEVERITIES).find(k => AI_REVIEW_SEVERITIES[k])!;
const PASSIVE = Object.keys(AI_REVIEW_SEVERITIES).find(k => !AI_REVIEW_SEVERITIES[k])!;

// ── the evidence step ────────────────────────────────────────────────────

const GIT_ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };

/** A repository with one change between base and head, and a payload holding `findings`. */
function fixture(payloadBody: string): { work: string; temp: string; payload: string; base: string } {
  const root = scratchDir("ai-review-verifier-skip-");
  const work = join(root, "repo");
  const temp = join(root, "_temp");
  mkdirSync(work, { recursive: true });
  mkdirSync(temp, { recursive: true });
  const git = (...a: string[]) => {
    const r = Bun.spawnSync(["git", "-C", work, ...a], { env: GIT_ENV });
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${new TextDecoder().decode(r.stderr)}`);
    return new TextDecoder().decode(r.stdout).trim();
  };
  const write = (rel: string, body: string) => {
    mkdirSync(dirname(join(work, rel)), { recursive: true });
    writeFileSync(join(work, rel), body);
  };
  Bun.spawnSync(["git", "init", "-q", "-b", "main", work], { env: GIT_ENV });
  write("lib/x.ts", "export const value = 'BASE';\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  write("lib/x.ts", "export const value = 'HEAD';\n");
  git("add", "-A");
  git("commit", "-qm", "head");
  const payload = join(temp, "payload.json");
  writeFileSync(payload, payloadBody);
  return { work, temp, payload, base };
}

const payloadOf = (findings: unknown[]) => JSON.stringify({ [AI_REVIEW_FINDINGS_KEY]: findings });
const finding = (severity: string) => ({ severity, file: "lib/x.ts", line: 1, summary: `a ${severity} finding`, failure_scenario: "s" });

/** Runs the evidence step; returns every output it published, by name. */
function evidence(f: { work: string; temp: string; payload: string; base: string }, env: Record<string, string> = {}) {
  const out = join(f.temp, "github-output");
  writeFileSync(out, "");
  const path = join(scratchDir("ai-review-verifier-skip-script-"), "step.sh");
  writeFileSync(path, buildVerifierEvidenceScript());
  const r = Bun.spawnSync(["bash", "-e", path], {
    cwd: f.work,
    env: { ...GIT_ENV, RUNNER_TEMP: f.temp, GITHUB_OUTPUT: out, [AI_REVIEW_FINDINGS_PATH_VAR]: f.payload, [AI_REVIEW_BUILT_ON_VAR]: f.base, ...env },
  });
  const outputs: Record<string, string> = {};
  for (const line of readFileSync(out, "utf-8").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) outputs[line.slice(0, at)] = line.slice(at + 1);
  }
  return { code: r.exitCode, stdout: new TextDecoder().decode(r.stdout), stderr: new TextDecoder().decode(r.stderr), outputs };
}

describe("VS-1 (#5215): the evidence step says whether the verifiers have anything to vote on", () => {
  test("0 blocking findings (an advisory one only): verifiers=skip", () => {
    const r = evidence(fixture(payloadOf([finding(PASSIVE)])));
    expect(r.code, r.stderr).toBe(0);
    expect(r.outputs[OUTPUT]).toBe(SKIP);
    expect(r.stdout).toContain("0 blocking finding(s)");
  });

  test("an empty findings list: verifiers=skip", () => {
    const r = evidence(fixture(payloadOf([])));
    expect(r.code, r.stderr).toBe(0);
    expect(r.outputs[OUTPUT]).toBe(SKIP);
  });

  test("1 blocking finding: verifiers=run, and each verifier has its own ballot directory", () => {
    const r = evidence(fixture(payloadOf([finding(BLOCKING), finding(PASSIVE)])));
    expect(r.code, r.stderr).toBe(0);
    expect(r.outputs[OUTPUT]).toBe(RUN);
    expect(readdirSync(r.outputs[AI_REVIEW_BALLOT_DIR_OUTPUT]!).sort()).toEqual(AI_REVIEW_VERIFIER_STEP_IDS.map((_, i) => `verifier-${i + 1}`));
  });

  test("no count, nothing published: no payload, no built-on commit, an unreadable payload, an unchanged diff", () => {
    const empty = fixture(payloadOf([finding(PASSIVE)]));
    writeFileSync(empty.payload, "");
    const noBase = fixture(payloadOf([finding(PASSIVE)]));
    const unreadable = fixture("{not json");
    const unchanged = fixture(payloadOf([finding(PASSIVE)]));
    const cases: Array<[string, ReturnType<typeof evidence>]> = [
      ["no payload", evidence(empty)],
      ["no built-on commit", evidence({ ...noBase, base: "" })],
      ["an unreadable payload", evidence(unreadable)],
      ["an unchanged diff", evidence(unchanged, { [AI_REVIEW_UNCHANGED_VAR]: "yes" })],
    ];
    for (const [label, r] of cases) {
      expect({ label, code: r.code }).toEqual({ label, code: 0 });
      expect({ label, published: Object.hasOwn(r.outputs, OUTPUT) }).toEqual({ label, published: false });
    }
  });
});

// ── the generated gate ───────────────────────────────────────────────────

const VERTEX = {
  config: {
    project: "fixture-project",
    region: "global",
    workloadIdentityProvider: "projects/1/locations/global/workloadIdentityPools/p/providers/g",
  },
  reason: "fixture",
} as VertexCiDecision;

const JOB = buildReviewRunStep(
  VERTEX,
  {
    checkout: actionRef("actions/checkout"),
    auth: actionRef(GOOGLE_AUTH_ACTION),
    review: actionRef(CLAUDE_CODE_ACTION),
    setupBun: actionRef("oven-sh/setup-bun"),
    setupBunWith: setupBunWith(declaredBunVersion(REPO_ROOT), "    "),
    setupBunEnv: setupBunEnv("  "),
    uploadArtifact: actionRef("actions/upload-artifact"),
  },
  "0.0.0-fixture",
);
const JOB_YAML = `name: fixture\non:\n  pull_request:\njobs:\n  ${AI_REVIEW_JOB}:\n    runs-on: ubuntu-latest\n    steps:\n${JOB}`;
const DOCUMENTS: ReadonlyArray<readonly [string, string]> = [
  ["the generator's own output", JOB_YAML],
  ["the committed workflow", readFileSync(join(REPO_ROOT, ".github/workflows/ai-review.yml"), "utf-8")],
];
const stepsOf = (yaml: string): any[] => (Bun.YAML.parse(yaml) as any).jobs[AI_REVIEW_JOB].steps;

const UNCHANGED_PATH = `steps.${AI_REVIEW_UNCHANGED_STEP_ID}.outputs.unchanged`;
const VERIFIERS_PATH = `steps.${AI_REVIEW_EVIDENCE_STEP_ID}.outputs.${OUTPUT}`;

/**
 * A gated prompt, taken apart: its conditions, the format() text decoded, and its arguments.
 * Anchored at the closing braces with nothing after them: text outside the expression
 * reaches the action as it stands, and a `prompt: |` block's kept newline made a gated-off
 * prompt "\n", which the action reads as a trigger (Ops 276 on c2360166, job 159295358416).
 */
function parseGated(prompt: string): { conditions: string[]; text: string } | null {
  const m = /^\$\{\{ ((?:[\w.-]+ != '[^']*' && )+)format\('([\s\S]*)'((?:, [\w.-]+)*)\) \|\| '' \}\}$/.exec(prompt);
  if (m === null) return null;
  const conditions = m[1]!.split(" && ").filter(Boolean);
  const args = (m[3] ?? "").split(", ").filter(Boolean);
  const text = m[2]!
    .replace(/\{(\d+)\}/g, "\u0000$1\u0000")
    .replaceAll("{{", "{")
    .replaceAll("}}", "}")
    .replaceAll("''", "'")
    .replace(/\u0000(\d+)\u0000/g, (_x, i: string) => `\${{ ${args[Number(i)]} }}`);
  return { conditions, text };
}

/**
 * GitHub's `!=` on one context path and one string literal, as the expression
 * docs define it: two strings compare ignoring case; otherwise both sides
 * coerce to a number (null is 0, a string is its JSON number or NaN, the empty
 * string is 0), and NaN equals nothing. An unset output is null.
 */
function notEqual(value: string | null, literal: string): boolean {
  if (typeof value === "string") return value.toLowerCase() !== literal.toLowerCase();
  const num = (v: string | null): number => {
    if (v === null) return 0;
    if (v.trim() === "") return 0;
    const n = Number(v);
    return /^\s*-?\d+(\.\d+)?([eE][+-]?\d+)?\s*$/.test(v) && Number.isFinite(n) ? n : NaN;
  };
  const a = num(value);
  const b = num(literal);
  return Number.isNaN(a) || Number.isNaN(b) || a !== b;
}

/** Whether the action is handed a prompt, given the outputs the job published (absent = unset). */
function promptGiven(conditions: string[], outputs: Record<string, string>): boolean {
  return conditions.every(c => {
    const m = /^([\w.-]+) != '([^']*)'$/.exec(c);
    if (m === null) throw new Error(`a gate condition this reader does not know: ${c}`);
    return notEqual(m[1]! in outputs ? outputs[m[1]!]! : null, m[2]!);
  });
}

/** #5255: verifier k's prompt is an env var of the one verifiers step, no longer an action input. */
const promptOf = (yaml: string, k: number): string =>
  String(stepsOf(yaml).find(s => s?.id === AI_REVIEW_VERIFIERS_STEP_ID)?.env?.[aiReviewVerifierEnvVar("PROMPT", k)] ?? "");

describe("VS-2 (#5215): every verifier's prompt is gated on the count, and the job gains no if:", () => {
  test("each verifier prompt is empty on an unchanged diff or verifiers=skip, and otherwise the generator's own text", () => {
    for (const [label, yaml] of DOCUMENTS) {
      const steps = stepsOf(yaml);
      for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) {
        const parsed = parseGated(promptOf(yaml, k));
        expect({ label, k, gated: parsed !== null }).toEqual({ label, k, gated: true });
        expect({ label, k, conditions: parsed!.conditions }).toEqual({
          label,
          k,
          conditions: [`${UNCHANGED_PATH} != 'yes'`, `${VERIFIERS_PATH} != '${SKIP}'`],
        });
        expect(parsed!.text).toBe(buildVerifierPrompt(k).trimEnd());
      }
    }
  });

  test("nothing but the expression is in a verifier's prompt, so a gated-off prompt reaches the verifiers step empty", () => {
    // claude-code-action@5eb090f3 run.ts:214 triggers on `!!context.inputs?.prompt`, untrimmed
    // (context.ts:148): a newline after the closing braces starts the session the gate stops.
    for (const [label, yaml] of DOCUMENTS) {
      for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) {
        const prompt = promptOf(yaml, k);
        expect({ label, k, opens: prompt.startsWith("${{ "), closes: prompt.endsWith(" }}") }).toEqual({ label, k, opens: true, closes: true });
      }
    }
  });

  test("no step in the job carries an if:, so none can report skipped", () => {
    for (const [label, yaml] of DOCUMENTS) {
      expect({ label, conditional: stepsOf(yaml).filter(s => s?.if !== undefined).map(s => s.id) }).toEqual({ label, conditional: [] });
      expect({ label, jobIf: (Bun.YAML.parse(yaml) as any).jobs[AI_REVIEW_JOB].if }).toEqual({ label, jobIf: undefined });
    }
  });
});

describe("VS-3 (#5215): the gate under GitHub's loose comparison fails open", () => {
  const verifierConditions = (yaml: string): string[][] =>
    AI_REVIEW_VERIFIER_STEP_IDS.map((_, i) => parseGated(promptOf(yaml, i + 1))?.conditions ?? ["unparsed != ''"]);

  test("verifiers=skip empties all three prompts; unset, empty, run or any other word gives all three today's prompt", () => {
    for (const [label, yaml] of DOCUMENTS) {
      const gates = verifierConditions(yaml);
      const given = (outputs: Record<string, string>) => gates.map(c => promptGiven(c, outputs));
      const none = gates.map(() => false);
      const all = gates.map(() => true);
      expect({ label, skip: given({ [UNCHANGED_PATH]: "no", [VERIFIERS_PATH]: SKIP }) }).toEqual({ label, skip: none });
      expect({ label, unset: given({ [UNCHANGED_PATH]: "no" }) }).toEqual({ label, unset: all });
      expect({ label, empty: given({ [UNCHANGED_PATH]: "no", [VERIFIERS_PATH]: "" }) }).toEqual({ label, empty: all });
      expect({ label, run: given({ [UNCHANGED_PATH]: "no", [VERIFIERS_PATH]: RUN }) }).toEqual({ label, run: all });
      expect({ label, zero: given({ [UNCHANGED_PATH]: "no", [VERIFIERS_PATH]: "0" }) }).toEqual({ label, zero: all });
      // The unchanged-diff gate is kept: an unchanged diff runs no verifier whatever the count.
      expect({ label, unchanged: given({ [UNCHANGED_PATH]: "yes", [VERIFIERS_PATH]: RUN }) }).toEqual({ label, unchanged: none });
    }
  });

  test("end to end: the evidence step's own outputs give no verifier prompt at 0 blocking findings and three at 1", () => {
    const gates = verifierConditions(JOB_YAML);
    const outputsAfter = (findings: unknown[]) => {
      const r = evidence(fixture(payloadOf(findings)));
      expect(r.code, r.stderr).toBe(0);
      const published: Record<string, string> = { [UNCHANGED_PATH]: "no" };
      if (OUTPUT in r.outputs) published[VERIFIERS_PATH] = r.outputs[OUTPUT]!;
      return published;
    };
    const atZero = outputsAfter([finding(PASSIVE)]);
    const atOne = outputsAfter([finding(BLOCKING)]);
    expect(gates.map(c => promptGiven(c, atZero))).toEqual(gates.map(() => false));
    expect(gates.map(c => promptGiven(c, atOne))).toEqual(gates.map(() => true));
    expect(gates.length).toBe(AI_REVIEW_VERIFIER_GROUP_SIZE);
  });
});

// ── what the adjudicator reads when no verifier ran ──────────────────────

describe("VS-4 (#5215): a round with no blocking finding never reads the ballots", () => {
  /** Captures everything main prints, on both streams. */
  function captureBoth(fn: () => number): { lines: string[]; code: number } {
    const written: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void written.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => void written.push(a.map(String).join(" "));
    try {
      return { code: fn(), lines: written };
    } finally {
      console.log = log;
      console.error = err;
    }
  }
  /** The ballot parent a skipped group leaves: one empty directory per verifier, no ballot file. */
  function emptyBallots(): string {
    const dir = scratchDir("ai-review-verifier-skip-ballots-");
    for (let i = 1; i <= AI_REVIEW_VERIFIER_GROUP_SIZE; i++) mkdirSync(join(dir, `verifier-${i}`));
    return dir;
  }
  const payloadFile = (body: string) => {
    const p = join(scratchDir("ai-review-verifier-skip-payload-"), "payload.json");
    writeFileSync(p, body);
    return p;
  };
  const advisory = { severity: PASSIVE, file: "lib/x.ts", line: 1, summary: "a nit", failure_scenario: "s" };
  const blocker = { severity: BLOCKING, file: "lib/x.ts", line: 1, summary: "a defect", failure_scenario: "s" };

  test("0 blocking findings: no UNMEASURED quorum, and the same lines and exit as with no ballot at all", () => {
    const payload = payloadFile(JSON.stringify({ [AI_REVIEW_FINDINGS_KEY]: [advisory], verdict: AI_REVIEW_PASS_VERDICT }));
    const dir = emptyBallots();
    const withGate = captureBoth(() => main([payload], blocking => aiReviewJuryGate(blocking, dir)));
    const without = captureBoth(() => main([payload]));
    expect(withGate.lines.some(l => l.includes(AI_REVIEW_JURY_UNMEASURED_TITLE))).toBe(false);
    expect(withGate).toEqual(without);
  });

  test("control: missing ballots with a blocking finding still read UNMEASURED, as today", () => {
    const payload = payloadFile(JSON.stringify({ [AI_REVIEW_FINDINGS_KEY]: [blocker], verdict: AI_REVIEW_BLOCK_VERDICT }));
    const dir = emptyBallots();
    const withGate = captureBoth(() => main([payload], blocking => aiReviewJuryGate(blocking, dir)));
    expect(withGate.lines.some(l => l.includes(AI_REVIEW_JURY_UNMEASURED_TITLE))).toBe(true);
  });
});
