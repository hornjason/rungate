/**
 * Covers #5255 (CI plan row 7, after the review fan-out of #5231): the verifiers of a
 * blocked round run at once, so the verify phase lasts as long as its slowest verifier.
 *
 * What a pinned action step cannot do is run beside another step, so the three
 * verifier invocations became one step whose script starts the three sessions in the
 * background and waits for all of them. What stays as it was (#1481, #5215, Claim 4):
 * each verifier has its own ballot directory and its own args (sibling denials),
 * a verifier that fails leaves its directory empty (the jury records a short group),
 * and a round with nothing to vote on starts no session.
 *
 * The scripts run for real against a fake `claude` that sleeps, so overlap is
 * measured, not read off the text. The mutant is the same script with the one
 * backgrounding `&` removed: it must read as serial.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { declaredBunVersion, setupBunEnv, setupBunWith } from "../lib/bun-version";
import { CLAUDE_CODE_ACTION } from "../lib/claude-code-action";
import { GOOGLE_AUTH_ACTION } from "../lib/google-auth-action";
import {
  AI_REVIEW_EVIDENCE_STEP_ID,
  AI_REVIEW_JOB,
  AI_REVIEW_SAME_FINDING_STEP_ID,
  AI_REVIEW_VERIFIERS_STEP_ID,
  AI_REVIEW_VERIFIER_GROUP_SIZE,
  buildReviewRunStep,
  buildVerifiersScript,
  type VertexCiDecision,
  verifierBallotDir,
} from "../lib/scaffold/ai-review-step";
import { actionRef } from "../lib/workflow-actions";

setDefaultTimeout(60_000);

const REPO_ROOT = join(import.meta.dir, "..");
const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(d);
  return d;
};

const VERTEX = {
  config: { project: "p", region: "global", workloadIdentityProvider: "projects/1/locations/global/workloadIdentityPools/p/providers/g" },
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
const yamlOf = (steps: string) => `name: f\non:\n  pull_request:\njobs:\n  ${AI_REVIEW_JOB}:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;
const DOCUMENTS: ReadonlyArray<readonly [string, string]> = [
  ["the generator's output", yamlOf(JOB)],
  ["the committed workflow", readFileSync(join(REPO_ROOT, ".github/workflows/ai-review.yml"), "utf-8")],
];
const stepsOf = (yaml: string): any[] => (Bun.YAML.parse(yaml) as any).jobs[AI_REVIEW_JOB].steps;

describe("#5255: the verifiers are one step that runs them at once", () => {
  for (const [label, yaml] of DOCUMENTS) {
    test(`${label}: one verifiers step between the evidence and the same-finding collect, and no per-verifier action step`, () => {
      const steps = stepsOf(yaml);
      const at = (id: string) => steps.findIndex(s => s?.id === id);
      expect(at(AI_REVIEW_VERIFIERS_STEP_ID)).toBeGreaterThan(at(AI_REVIEW_EVIDENCE_STEP_ID));
      expect(at(AI_REVIEW_VERIFIERS_STEP_ID)).toBeLessThan(at(AI_REVIEW_SAME_FINDING_STEP_ID));
      expect(at(AI_REVIEW_EVIDENCE_STEP_ID)).toBeGreaterThan(-1);
      for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) expect(at(`ai-review-verifier-${k}`), `verifier ${k} is a step of its own again, so it runs after the one before`).toBe(-1);
    });

    test(`${label}: the step hands each verifier its own prompt, args and ballot directory, and the gate stays`, () => {
      const step = stepsOf(yaml).find(s => s?.id === AI_REVIEW_VERIFIERS_STEP_ID);
      expect(step?.["continue-on-error"]).toBe(true);
      expect(step?.if, "no `if:` on a step of this job").toBeUndefined();
      const seen = new Set<string>();
      for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) {
        const prompt: string = step.env[`AI_REVIEW_VERIFIER_PROMPT_${k}`];
        const args: string = step.env[`AI_REVIEW_VERIFIER_ARGS_${k}`];
        expect(prompt, `verifier ${k}'s prompt is gated on the evidence step's word (#5215)`).toContain("steps.ai-review-verifier-evidence.outputs.verifiers != 'skip'");
        expect(prompt).toContain(`verifier ${k} of ${AI_REVIEW_VERIFIER_GROUP_SIZE}`);
        const own = verifierBallotDir(k).replace(/\$\{\{\s*/g, "${{ ").replace(/\s*\}\}/g, " }}"); // regex-backtracking-ok: input is a few-hundred-char workflow expression, not user input
        expect(args.replace(/\$\{\{\s*/g, "${{ ").replace(/\s*\}\}/g, " }}")).toContain(`--add-dir ${own}`); // regex-backtracking-ok: same short workflow string
        // the other verifiers' directories are denied, so a verifier cannot read another's ballot
        for (let other = 1; other <= AI_REVIEW_VERIFIER_GROUP_SIZE; other++) {
          if (other !== k) expect(args).toContain(`verifier-${other}/**`);
        }
        expect(seen.has(args)).toBe(false);
        seen.add(args);
      }
    });
  }
});

// ---- the script, run for real against a fake claude ----

interface Round {
  /** start and end epoch milliseconds of each verifier, by k. */
  spans: Map<number, [number, number]>;
  ballots: Map<number, string[]>;
  launched: number[];
  out: string;
  status: number;
}

/** Run `script` as the step would, with a fake claude that sleeps `holdMs` and writes one ballot into the directory named by its second `--add-dir`. */
function runRound(script: string, opts: { holdMs?: number; failK?: number[]; prompts?: boolean[]; writeFirst?: boolean } = {}): Round {
  const dir = tmp("rungate-verifiers-");
  const ballotParent = join(dir, "ballots");
  const evidence = join(dir, "evidence");
  const log = join(dir, "launch.log");
  mkdirSync(evidence, { recursive: true });
  for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) mkdirSync(join(ballotParent, `verifier-${k}`), { recursive: true });
  const fake = join(dir, "claude");
  writeFileSync(
    fake,
    [
      "#!/bin/bash",
      `ballot=""; prev=""; for a in "$@"; do if [ "$prev" = "--add-dir" ] && [ -z "$ballot" ]; then case "$a" in */verifier-*) ballot="$a";; esac; fi; prev="$a"; done`,
      `k="\${ballot##*verifier-}"`,
      `cat > /dev/null`,
      ...(opts.writeFirst ? [`printf '{"ballots":[]}' > "$ballot/ballot.json"`] : []),
      `s=$(date +%s%3N)`,
      `echo "start $k $s" >> "${log}"`,
      `sleep ${(opts.holdMs ?? 1500) / 1000}`,
      `printf '{"ballots":[]}' > "$ballot/ballot.json"`,
      `e=$(date +%s%3N)`,
      `echo "end $k $e" >> "${log}"`,
      `case " ${(opts.failK ?? []).join(" ")} " in *" $k "*) exit 1;; esac`,
      `exit 0`,
    ].join("\n"),
  );
  chmodSync(fake, 0o755);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    RUNNER_TEMP: dir,
    GITHUB_OUTPUT: join(dir, "output"),
    GITHUB_WORKSPACE: dir,
    AI_REVIEW_CLAUDE_EXECUTABLE: fake,
  };
  for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) {
    env[`AI_REVIEW_VERIFIER_PROMPT_${k}`] = (opts.prompts ?? [true, true, true])[k - 1] ? `You are verifier ${k}.` : "";
    env[`AI_REVIEW_VERIFIER_ARGS_${k}`] = `--model m --add-dir ${evidence} --add-dir ${join(ballotParent, `verifier-${k}`)} --disallowedTools Edit(/${evidence}/**)`;
    env[`AI_REVIEW_VERIFIER_BALLOT_${k}`] = join(ballotParent, `verifier-${k}`);
  }
  const r = Bun.spawnSync(["bash", "-e", "-c", script], { cwd: dir, env });
  const spans = new Map<number, [number, number]>();
  const launched: number[] = [];
  if (existsSync(log)) {
    for (const line of readFileSync(log, "utf-8").split("\n").filter(Boolean)) {
      const [what, k, t] = line.split(" ");
      const n = Number(k);
      if (what === "start") {
        launched.push(n);
        spans.set(n, [Number(t), 0]);
      } else spans.get(n)![1] = Number(t);
    }
  }
  const ballots = new Map<number, string[]>();
  for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) ballots.set(k, readdirSync(join(ballotParent, `verifier-${k}`)));
  return { spans, ballots, launched, out: r.stdout.toString() + r.stderr.toString(), status: r.exitCode };
}

/** Every verifier started before any finished: the sessions overlapped. */
function overlapped(r: Round): boolean {
  const spans = [...r.spans.values()];
  if (spans.length < AI_REVIEW_VERIFIER_GROUP_SIZE) return false;
  return Math.max(...spans.map(s => s[0])) < Math.min(...spans.map(s => s[1]));
}

describe("#5255: the script runs the verifiers concurrently, and keeps what #1481 and #5215 kept", () => {
  const script = buildVerifiersScript();

  test("the three sessions overlap, and each writes its own ballot directory only", () => {
    const r = runRound(script);
    expect(r.status, r.out).toBe(0);
    expect(r.launched.sort()).toEqual([1, 2, 3]);
    expect(overlapped(r), `spans ${JSON.stringify([...r.spans])}`).toBe(true);
    for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) expect(r.ballots.get(k), `verifier ${k}'s directory`).toEqual(["ballot.json"]);
  });

  test("mutant: with the backgrounding `&` removed the verifiers run one after another, and the overlap check reads it", () => {
    const launch = 'run_verifier "$k" &';
    expect(script.split(launch).length - 1, "one launch line, so one mutation site").toBe(1);
    const mutant = script.replace(launch, 'run_verifier "$k"');
    const r = runRound(mutant);
    expect(r.launched.sort()).toEqual([1, 2, 3]);
    expect(overlapped(r), "serial verifiers must not read as concurrent").toBe(false);
  });

  test("a verifier that fails leaves its own directory empty, and the others' ballots stand (a short group, never a vote)", () => {
    const r = runRound(script, { failK: [2], holdMs: 300 });
    expect(r.status, r.out).toBe(0);
    expect(r.ballots.get(2)).toEqual([]);
    expect(r.ballots.get(1)).toEqual(["ballot.json"]);
    expect(r.ballots.get(3)).toEqual(["ballot.json"]);
    expect(r.out).toContain("verifier 2");
  });

  test("a verifier that outlives its limit is killed, its half-written ballot is removed, and the warning says so", () => {
    const short = script.replace("sleep 600 &", "sleep 1 &");
    expect(short, "one watchdog sleep, so one mutation site").not.toBe(script);
    const r = runRound(short, { holdMs: 6000, writeFirst: true });
    expect(r.status, r.out).toBe(0);
    for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) expect(r.ballots.get(k), `verifier ${k}`).toEqual([]);
    expect(r.out).toContain("outlived its limit");
  });

  test("an empty prompt (nothing blocking, or the diff unchanged) starts no session", () => {
    const r = runRound(script, { prompts: [false, false, false], holdMs: 100 });
    expect(r.status, r.out).toBe(0);
    expect(r.launched).toEqual([]);
    for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) expect(r.ballots.get(k)).toEqual([]);
  });

  test("an executable that is missing starts nothing and says so", () => {
    const dir = tmp("rungate-verifiers-nobin-");
    const r = Bun.spawnSync(["bash", "-e", "-c", script], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", RUNNER_TEMP: dir, AI_REVIEW_CLAUDE_EXECUTABLE: join(dir, "nope"), AI_REVIEW_VERIFIER_PROMPT_1: "p", AI_REVIEW_VERIFIER_PROMPT_2: "p", AI_REVIEW_VERIFIER_PROMPT_3: "p" },
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString() + r.stderr.toString()).toContain("UNMEASURED");
  });
});
