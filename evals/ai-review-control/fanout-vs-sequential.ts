#!/usr/bin/env bun
/**
 * ai-review-control/fanout-vs-sequential.ts — the recall and wall-time reading
 * that gates #5231's PR 3 (CI plan row 7: the generator runs the three AI
 * reviewer sessions at once, `lib/ai-review-fanout.ts`, #5232).
 *
 *   bun evals/ai-review-control/fanout-vs-sequential.ts \
 *       --reviewer claude --prompt-file <file> --reviewer-arg -p [--rounds 3] \
 *       [--subjects a/planted,b/planted] [--timeout-s 600] [--runs 3] \
 *       [--pass-env ANTHROPIC_API_KEY] [--home <dir>] [--out <file>]
 *
 * For each round and each subject it stages the subject (`run.ts stage`, one
 * fresh repository per arm), then runs two arms over the same tree:
 *
 *   sequential — `runs` calls of `runFanout({ runs: 1 })`, one after the other
 *   fan-out    — one `runFanout({ runs })`, the sessions side by side
 *
 * and scores each arm's drafts the way the review does: the heard drafts are
 * merged (`mergeDrafts`) and the payload read by `readReviewControl`. The same
 * lib runs both arms, so the one variable is concurrency. What this does NOT
 * measure is the action's own start-up: PR 3's live job-minutes reading covers it.
 *
 * Two lines gate PR 3 (the issue's "How we will know"):
 *
 * - **wall time**: in every round, the fan-out's wall time is at most
 *   `WALL_RATIO_LIMIT` x the slowest single run of the sequential arm on the
 *   same subject. (The slowest run of the fan-out itself would make the ratio
 *   read 1.0 by construction: the wall time IS its slowest run. The sequential
 *   arm's runs ran alone, so they are what contention is measured against.)
 *   At least `ROUNDS_REQUIRED` rounds must have been run.
 * - **recall**: over all rounds, the fan-out detects at least as many planted
 *   defects as the sequential arm.
 *
 * A run that was not heard (failed, hung, refused for touching its copy) makes
 * the arm UNMEASURED for that subject and round; it is named and never counted
 * as a miss or a hit, and the reading as a whole fails.
 *
 * **Sandbox (P-055).** The reviewer is spawned with an environment built from
 * nothing: PATH, a fresh temp HOME and what `--pass-env` names. Staging and
 * scratch live under a fresh temp directory. `--reviewer` is required, as
 * `run.ts score` requires it: a reading that cannot say what it watched is a
 * number about nothing. The reading spends model sessions (2 arms x rounds x
 * subjects x runs); it never starts without `--reviewer`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { mergeDrafts, type DraftInput } from "../../lib/ai-review-drafts";
import { runFanout, type FanoutOptions, type FanoutSummary } from "../../lib/ai-review-fanout";
import { aiReviewDraftBasename } from "../../lib/scaffold/ai-review-step";
import { loadReviewControlSubjects, readReviewControl, REVIEW_CONTROL_SUBJECTS_DIR, type ReviewControlOutcome, type ReviewControlSubject } from "./control";

/** The one exit code for every refusal and for a red reading. */
export const FANOUT_EVAL_REFUSED_EXIT = 2;
/** Fan-out wall time over the slowest single sequential run, at most. */
export const WALL_RATIO_LIMIT = 1.5;
/** Rounds the reading needs before it can pass (the issue: 3 of 3). */
export const ROUNDS_REQUIRED = 3;
export const DEFAULT_RUNS = 3;
export const DEFAULT_TIMEOUT_S = 900;

export type ArmName = "sequential" | "fanout";

export interface ArmReading {
  /** The scored outcome, or UNMEASURED when a run was not heard. */
  outcome: ReviewControlOutcome;
  heard: number;
  planned: number;
  /** The arm's wall time: the sum of the sequential calls, or the one fan-out call. */
  wallSeconds: number;
  /** The slowest single run in this arm. */
  slowestRunSeconds: number;
  /** Each run that was not heard, named with why. */
  notHeard: string[];
}

export interface Measurement {
  round: number;
  subject: string;
  kind: "planted" | "clean";
  sequential: ArmReading;
  fanout: ArmReading;
}

export interface Verdict {
  pass: boolean;
  /** The table and the pass line, one string per line. */
  lines: string[];
  /** Every reason the reading is red, empty when it passes. */
  reasons: string[];
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** Fan-out wall time over the slowest single sequential run, or null when there is no measured time to divide by. */
export function wallRatio(m: Measurement): number | null {
  const r = exactWallRatio(m);
  return r === null ? null : round1(r);
}

/** The ratio the limit is compared against: unrounded, so 1.54x never reads as 1.5x. */
function exactWallRatio(m: Measurement): number | null {
  const slowest = m.sequential.slowestRunSeconds;
  return slowest > 0 ? m.fanout.wallSeconds / slowest : null;
}

/** The reading's verdict: pure, so the test can hand it any measurements. */
export function verdict(ms: readonly Measurement[]): Verdict {
  const reasons: string[] = [];
  const lines: string[] = ["round  subject                          arm         outcome     heard  wall s  slowest s  ratio"];
  for (const m of ms) {
    for (const arm of ["sequential", "fanout"] as const) {
      const a = m[arm];
      lines.push(
        `${String(m.round).padEnd(7)}${m.subject.padEnd(33)}${arm.padEnd(12)}${a.outcome.padEnd(12)}${`${a.heard}/${a.planned}`.padEnd(7)}` +
          `${String(a.wallSeconds).padEnd(8)}${String(a.slowestRunSeconds).padEnd(11)}${arm === "fanout" ? (wallRatio(m) ?? "-") : ""}`,
      );
    }
  }

  for (const m of ms) {
    for (const arm of ["sequential", "fanout"] as const) {
      for (const why of m[arm].notHeard) reasons.push(`UNMEASURED: round ${m.round} ${m.subject} ${arm}: ${why}`);
      // Every run was heard but the drafts did not merge or score (a draft that
      // is not valid JSON, say): the arm is still UNMEASURED, and the reading fails.
      if (m[arm].outcome === "UNMEASURED" && m[arm].notHeard.length === 0) {
        reasons.push(`UNMEASURED: round ${m.round} ${m.subject} ${arm}: ${m[arm].heard} of ${m[arm].planned} runs were heard but their drafts did not merge into a scorable payload`);
      }
    }
  }

  const rounds = [...new Set(ms.map(m => m.round))].sort((a, b) => a - b);
  if (rounds.length < ROUNDS_REQUIRED) reasons.push(`wall time: ${rounds.length} round(s) read, ${ROUNDS_REQUIRED} are required`);
  const slowRounds: string[] = [];
  for (const r of rounds) {
    const inRound = ms.filter(m => m.round === r);
    const ratios = inRound.map(m => ({ m, ratio: exactWallRatio(m) }));
    const unread = ratios.filter(x => x.ratio === null).map(x => x.m.subject);
    if (unread.length > 0) reasons.push(`wall time: round ${r} has no measured single-run time for ${unread.join(", ")}`);
    for (const x of ratios) if (x.ratio !== null && x.ratio > WALL_RATIO_LIMIT) slowRounds.push(`round ${r} ${x.m.subject} ${round1(x.ratio)}x`);
  }
  if (slowRounds.length > 0) reasons.push(`wall time: over ${WALL_RATIO_LIMIT}x the slowest single run: ${slowRounds.join("; ")}`);

  // Recall compares only the (round, subject) pairs both arms measured: an arm
  // with a run that was not heard is UNMEASURED there, never a miss for it.
  const planted = ms.filter(m => m.kind === "planted" && m.sequential.outcome !== "UNMEASURED" && m.fanout.outcome !== "UNMEASURED");
  const found = (arm: ArmName): number => planted.filter(m => m[arm].outcome === "DETECTED").length;
  const seq = found("sequential");
  const fan = found("fanout");
  if (planted.length === 0) reasons.push("recall: no planted subject was measured by both arms, so recall is UNMEASURED");
  if (fan < seq) reasons.push(`recall: fan-out found ${fan} of ${planted.length} seeded defects, sequential ${seq}`);

  const pass = reasons.length === 0;
  lines.push("");
  lines.push(`recall: sequential ${seq} of ${planted.length}, fan-out ${fan} of ${planted.length} seeded defects`);
  const worst = ms.map(wallRatio).filter((x): x is number => x !== null);
  lines.push(`wall time: worst fan-out / slowest single run ${worst.length > 0 ? `${Math.max(...worst)}x` : "-"} (limit ${WALL_RATIO_LIMIT}x), ${rounds.length} round(s)`);
  lines.push(pass ? "PASS: PR 3 may start" : `FAIL: ${reasons.length} reason(s), PR 3 stays stopped`);
  for (const r of reasons) lines.push(`  - ${r}`);
  return { pass, lines, reasons };
}

export interface EvalOptions {
  reviewer: { command: string; args: readonly string[] };
  /** Names the reviewer in each reading; defaults to the command. */
  reviewerLabel: string;
  promptTemplate: string;
  rounds: number;
  runs: number;
  timeoutMs: number;
  subjects: ReviewControlSubject[];
  /** The reviewer's environment, already built by `reviewerEnv`. */
  env: Record<string, string>;
  /** A fresh directory this reading owns: staging and scratch live under it. */
  workDir: string;
}

export interface EvalDeps {
  fanout: (o: FanoutOptions) => Promise<FanoutSummary>;
  /** Stage the subject into `dir` as one repository holding the diff a reviewer reads. */
  stage: (subject: ReviewControlSubject, dir: string) => void;
}

const RUN_SCRIPT = join(import.meta.dir, "run.ts");

export const defaultDeps: EvalDeps = {
  fanout: runFanout,
  stage(subject, dir) {
    mkdirSync(dir, { recursive: true });
    const r = spawnSync("bun", [RUN_SCRIPT, "stage", subject.id, dir], { encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`staging ${subject.id} failed: ${(r.stderr || r.stdout).trim()}`);
  },
};

/** realpath of the path, or of its nearest existing parent with the rest re-appended: a symlinked temp root (macOS /tmp, /var/folders) reads the same from both sides. */
export function realish(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    rest.unshift(basename(cur));
    cur = parent;
  }
  return join(realpathSync(cur), ...rest);
}

/** What the sandbox refuses, before anything is staged or spawned. Empty when the call may run. */
export function sandboxViolations(o: {
  reviewer: string | null;
  workDir: string;
  rounds: number;
  runs: number;
  home: string | null;
  realHome?: string;
}): string[] {
  const out: string[] = [];
  if (o.reviewer === null || o.reviewer.trim() === "") out.push("--reviewer is required: a reading that cannot say what it watched is a number about nothing");
  if (!Number.isInteger(o.rounds) || o.rounds < 1) out.push(`--rounds must be a positive integer, got ${o.rounds}`);
  if (!Number.isInteger(o.runs) || o.runs < 1) out.push(`--runs must be a positive integer, got ${o.runs}`);
  const tmp = realpathSync(tmpdir());
  const work = realish(o.workDir);
  if (work !== tmp && !work.startsWith(tmp + sep)) out.push(`the work dir ${work} is outside ${tmp}: staging and scratch stay in a temp directory`);
  const real = o.realHome ?? homedir();
  if (o.home !== null && realish(o.home) === realish(real)) {
    out.push(`--home names the real home ${real}: pass a directory that holds only the reviewer's login, never the machine's home`);
  }
  return out;
}

/**
 * The reviewer's environment: nothing but PATH, a HOME and what the caller
 * names. A real reviewer needs a credential; it is named, never inherited.
 */
export function reviewerEnv(parent: Record<string, string | undefined>, passNames: readonly string[], home: string): Record<string, string> {
  const env: Record<string, string> = { PATH: parent.PATH ?? "", HOME: home };
  for (const name of passNames) {
    const v = parent[name];
    if (v !== undefined) env[name] = v;
  }
  return env;
}

function readDrafts(outDir: string, runs: number): DraftInput[] {
  const drafts: DraftInput[] = [];
  for (let k = 1; k <= runs; k++) {
    const path = join(outDir, aiReviewDraftBasename(k));
    drafts.push({ path, text: existsSync(path) ? readFileSync(path, "utf-8") : null });
  }
  return drafts;
}

function describeNotHeard(s: FanoutSummary, label: string): string[] {
  return s.runs.filter(r => r.outcome !== "heard").map(r => `${label}run ${r.run} ${r.outcome}${r.why ? ` (${r.why})` : ""}`);
}

/** The prompt a run gets: the template, plus the intent the subject states, when it states one. */
export function promptFor(template: string, subject: ReviewControlSubject): string {
  return subject.intent === null ? template : `${template}\n\nPull request description:\n${subject.intent}\n`;
}

/** Score a set of heard drafts as the review does: merge, then read against the subject. */
function scoreDrafts(subject: ReviewControlSubject, drafts: DraftInput[], reviewer: string): ReviewControlOutcome {
  const merged = mergeDrafts(drafts);
  if (merged.payload === null) return "UNMEASURED";
  return readReviewControl(subject, JSON.stringify(merged.payload), reviewer).outcome;
}

async function runArm(o: EvalOptions, deps: EvalDeps, subject: ReviewControlSubject, arm: ArmName, dir: string): Promise<ArmReading> {
  const tree = join(dir, "tree");
  deps.stage(subject, tree);
  const prompt = promptFor(o.promptTemplate, subject);
  const base = { tree, prompt, reviewer: o.reviewer, timeoutMs: o.timeoutMs, env: o.env };
  const drafts: DraftInput[] = [];
  const notHeard: string[] = [];
  let heard = 0;
  let wall = 0;
  let slowest = 0;
  const take = (s: FanoutSummary, label: string, outDir: string): void => {
    heard += s.heard;
    wall += s.wallSeconds;
    slowest = Math.max(slowest, ...s.runs.map(r => r.seconds));
    notHeard.push(...describeNotHeard(s, label));
    for (const d of readDrafts(outDir, s.planned)) if (d.text !== null) drafts.push(d);
  };
  if (arm === "fanout") {
    const outDir = join(dir, "out");
    take(await deps.fanout({ ...base, runs: o.runs, outDir, scratchDir: join(dir, "scratch") }), "", outDir);
  } else {
    for (let k = 1; k <= o.runs; k++) {
      const outDir = join(dir, `out-${k}`);
      const s = await deps.fanout({ ...base, runs: 1, outDir, scratchDir: join(dir, `scratch-${k}`) });
      take(s, `sequential call ${k}: `, outDir);
    }
  }
  const complete = notHeard.length === 0 && heard === o.runs;
  return {
    outcome: complete ? scoreDrafts(subject, drafts, o.reviewerLabel) : "UNMEASURED",
    heard,
    planned: o.runs,
    wallSeconds: round1(wall),
    slowestRunSeconds: round1(slowest),
    notHeard,
  };
}

/** Run every round and subject through both arms. */
export async function runEval(o: EvalOptions, deps: EvalDeps = defaultDeps): Promise<Measurement[]> {
  const out: Measurement[] = [];
  for (let round = 1; round <= o.rounds; round++) {
    for (const subject of o.subjects) {
      const slug = subject.id.replace(/\//g, "-");
      // One fresh staged repository per arm: neither arm can see the other's tree.
      // The arm order alternates by round, so a cold first session (prompt cache,
      // auth warm-up) does not always land on the same arm.
      const seqDir = join(o.workDir, `round-${round}`, slug, "sequential");
      const fanDir = join(o.workDir, `round-${round}`, slug, "fanout");
      let sequential: ArmReading;
      let fanout: ArmReading;
      if (round % 2 === 1) {
        sequential = await runArm(o, deps, subject, "sequential", seqDir);
        fanout = await runArm(o, deps, subject, "fanout", fanDir);
      } else {
        fanout = await runArm(o, deps, subject, "fanout", fanDir);
        sequential = await runArm(o, deps, subject, "sequential", seqDir);
      }
      out.push({ round, subject: subject.id, kind: subject.kind, sequential, fanout });
    }
  }
  return out;
}

function flag(argv: readonly string[], name: string): string | null {
  const at = argv.indexOf(name);
  return at === -1 ? null : (argv[at + 1] ?? null);
}

function flagAll(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => {
    if (a === name && argv[i + 1] !== undefined) out.push(argv[i + 1] as string);
  });
  return out;
}

export async function main(argv: readonly string[], parentEnv: Record<string, string | undefined> = process.env, deps: EvalDeps = defaultDeps): Promise<number> {
  const reviewer = flag(argv, "--reviewer");
  const promptFile = flag(argv, "--prompt-file");
  const rounds = Number(flag(argv, "--rounds") ?? ROUNDS_REQUIRED);
  const runs = Number(flag(argv, "--runs") ?? DEFAULT_RUNS);
  const timeoutS = Number(flag(argv, "--timeout-s") ?? DEFAULT_TIMEOUT_S);
  const home = flag(argv, "--home");
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "rungate-fanout-eval-")));
  const refuse = (msgs: string[]): number => {
    for (const m of msgs) process.stderr.write(`fanout-vs-sequential: ${m}\n`);
    return FANOUT_EVAL_REFUSED_EXIT;
  };
  const bad = sandboxViolations({ reviewer, workDir, rounds, runs, home });
  if (promptFile === null) bad.push("--prompt-file is required: the prompt the reviewer is given, with @@AI_REVIEW_FINDINGS_PATH@@ where its draft path goes");
  if (!Number.isFinite(timeoutS) || timeoutS <= 0) bad.push(`--timeout-s must be positive, got ${timeoutS}`);
  if (bad.length > 0 || reviewer === null || promptFile === null) return refuse(bad);

  let promptTemplate: string;
  try {
    promptTemplate = readFileSync(promptFile, "utf-8");
  } catch (e) {
    return refuse([`could not read --prompt-file ${promptFile}: ${(e as Error).message}`]);
  }
  const all = loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR);
  const named = flag(argv, "--subjects");
  const wanted = named === null ? all.filter(s => s.kind === "planted").map(s => s.id) : named.split(",").filter(s => s !== "");
  const subjects: ReviewControlSubject[] = [];
  for (const id of wanted) {
    const s = all.find(x => x.id === id);
    if (s === undefined) return refuse([`no subject ${id}. Known: ${all.map(x => x.id).join(", ")}`]);
    subjects.push(s);
  }
  if (subjects.length === 0) return refuse(["no subject to read"]);

  const sandboxHome = home ?? join(workDir, "home");
  mkdirSync(sandboxHome, { recursive: true });
  const env = reviewerEnv(parentEnv, flag(argv, "--pass-env")?.split(",").filter(n => n !== "") ?? [], sandboxHome);
  const ms = await runEval(
    {
      reviewer: { command: reviewer, args: flagAll(argv, "--reviewer-arg") },
      reviewerLabel: flag(argv, "--reviewer-label") ?? reviewer,
      promptTemplate,
      rounds,
      runs,
      timeoutMs: timeoutS * 1000,
      subjects,
      env,
      workDir,
    },
    deps,
  );
  const v = verdict(ms);
  for (const l of v.lines) process.stdout.write(`${l}\n`);
  const outPath = flag(argv, "--out");
  if (outPath !== null) writeFileSync(outPath, `${JSON.stringify({ reviewer: flag(argv, "--reviewer-label") ?? reviewer, measurements: ms, pass: v.pass, reasons: v.reasons }, null, 2)}\n`);
  return v.pass ? 0 : FANOUT_EVAL_REFUSED_EXIT;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
