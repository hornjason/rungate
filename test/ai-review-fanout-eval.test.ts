/**
 * ai-review-fanout-eval.test.ts — the fan-out vs sequential reading (#5231, PR 2).
 *
 * `evals/ai-review-control/fanout-vs-sequential.ts` gates PR 3. Its verdict is
 * pure, so the gate cases hand it measurements (recall equal passes; a missing
 * seed fails; a wall ratio over 1.5 fails, on numbers, with no load generated;
 * a hung run is UNMEASURED, never a miss). The end-to-end cases run `main`
 * against a FAKE reviewer CLI first on a default-deny PATH (P-055: PATH holds
 * the fake and a few symlinked tools, HOME is a temp dir, the reviewer's env is
 * built from nothing), so no case reaches the network, the machine's home or a
 * real `claude`.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArmReading,
  FANOUT_EVAL_REFUSED_EXIT,
  type Measurement,
  ROUNDS_REQUIRED,
  WALL_RATIO_LIMIT,
  main,
  reviewerEnv,
  runEval,
  sandboxViolations,
  verdict,
  wallRatio,
} from "../evals/ai-review-control/fanout-vs-sequential";
import { loadReviewControlSubjects, REVIEW_CONTROL_SUBJECTS_DIR } from "../evals/ai-review-control/control";
import type { FanoutOptions, FanoutSummary } from "../lib/ai-review-fanout";

setDefaultTimeout(60_000);

const arm = (over: Partial<ArmReading> = {}): ArmReading => ({
  outcome: "DETECTED",
  heard: 3,
  planned: 3,
  wallSeconds: 60,
  slowestRunSeconds: 60,
  notHeard: [],
  ...over,
});

/** Three rounds of one planted subject, both arms detecting it and the fan-out as fast as one run. */
function rounds(over: (round: number) => Partial<Measurement> = () => ({})): Measurement[] {
  return [1, 2, 3].map(round => ({
    round,
    subject: "suite-lock-redirect/planted",
    kind: "planted" as const,
    sequential: arm({ wallSeconds: 180 }),
    fanout: arm({ wallSeconds: 70 }),
    ...over(round),
  }));
}

describe("verdict: the gate", () => {
  test("equal recall and a wall time within 1.5x of the slowest single run passes", () => {
    const v = verdict(rounds());
    expect(v.reasons).toEqual([]);
    expect(v.pass).toBe(true);
    expect(v.lines.join("\n")).toContain("recall: sequential 3 of 3, fan-out 3 of 3");
    expect(v.lines.join("\n")).toContain("PASS");
  });

  test("a fan-out that misses a seed the sequential arm found fails on recall", () => {
    const v = verdict(rounds(r => (r === 2 ? { fanout: arm({ outcome: "MISSED", wallSeconds: 70 }) } : {})));
    expect(v.pass).toBe(false);
    expect(v.reasons).toEqual(["recall: fan-out found 2 of 3 seeded defects, sequential 3"]);
  });

  test("a fan-out that finds more than the sequential arm passes", () => {
    const v = verdict(rounds(r => (r === 2 ? { sequential: arm({ outcome: "MISSED", wallSeconds: 180 }) } : {})));
    expect(v.pass).toBe(true);
  });

  test("a wall ratio over 1.5 in one round fails, and names the round", () => {
    const at = verdict(rounds(r => (r === 3 ? { fanout: arm({ wallSeconds: 90 }) } : {}))); // exactly 1.5x: "at most" passes
    expect(at.pass).toBe(true);
    const over = verdict(rounds(r => (r === 3 ? { fanout: arm({ wallSeconds: 96 }) } : {}))); // 1.6x
    expect(over.pass).toBe(false);
    expect(over.reasons).toEqual([`wall time: over ${WALL_RATIO_LIMIT}x the slowest single run: round 3 suite-lock-redirect/planted 1.6x`]);
  });

  test("a ratio of 1.53x is over the limit even though it prints as 1.5x", () => {
    const v = verdict(rounds(r => (r === 3 ? { fanout: arm({ wallSeconds: 92 }) } : {}))); // 92 / 60 = 1.533
    expect(v.pass).toBe(false);
    expect(v.reasons).toEqual([`wall time: over ${WALL_RATIO_LIMIT}x the slowest single run: round 3 suite-lock-redirect/planted 1.5x`]);
  });

  test("an arm whose runs were all heard but whose drafts did not score is UNMEASURED, named, and fails", () => {
    const unscored = arm({ outcome: "UNMEASURED", heard: 3, notHeard: [] });
    const v = verdict(rounds(r => (r === 2 ? { fanout: unscored } : {})));
    expect(v.pass).toBe(false);
    expect(v.reasons).toEqual(["UNMEASURED: round 2 suite-lock-redirect/planted fanout: 3 of 3 runs were heard but their drafts did not merge into a scorable payload"]);
  });

  test("fewer than three rounds cannot pass, even with every line green", () => {
    const v = verdict(rounds().slice(0, 2));
    expect(v.pass).toBe(false);
    expect(v.reasons).toEqual([`wall time: 2 round(s) read, ${ROUNDS_REQUIRED} are required`]);
  });

  test("a hung fan-out run is UNMEASURED and named: it is not counted as a miss", () => {
    const hung = arm({ outcome: "UNMEASURED", heard: 2, notHeard: ["run 2 timeout (killed at the 2000 ms limit)"] });
    const v = verdict(rounds(r => (r === 1 ? { fanout: hung } : {})));
    expect(v.pass).toBe(false);
    expect(v.reasons).toEqual(["UNMEASURED: round 1 suite-lock-redirect/planted fanout: run 2 timeout (killed at the 2000 ms limit)"]);
    // no "recall: fan-out found 2 of ..." reason: the pair both arms measured is the only one compared
    expect(v.lines.join("\n")).toContain("recall: sequential 2 of 2, fan-out 2 of 2");
  });

  test("a subject with no measured single-run time cannot be divided by, and fails", () => {
    const v = verdict(rounds(r => (r === 1 ? { sequential: arm({ slowestRunSeconds: 0, wallSeconds: 0 }) } : {})));
    expect(v.pass).toBe(false);
    expect(v.reasons.join("\n")).toContain("round 1 has no measured single-run time");
  });

  test("no planted subject measured leaves recall UNMEASURED, which fails", () => {
    const v = verdict(rounds(() => ({ kind: "clean" as const })));
    expect(v.pass).toBe(false);
    expect(v.reasons.join("\n")).toContain("recall is UNMEASURED");
  });
});

describe("sandbox (P-055)", () => {
  const ok = { reviewer: "claude", workDir: join(tmpdir(), "x"), rounds: 3, runs: 3, home: null };

  test("a call that names its reviewer, a temp work dir and no real home is allowed", () => {
    expect(sandboxViolations(ok)).toEqual([]);
  });

  test("no --reviewer is refused, as is a blank one", () => {
    expect(sandboxViolations({ ...ok, reviewer: null }).join("\n")).toContain("--reviewer is required");
    expect(sandboxViolations({ ...ok, reviewer: "  " }).join("\n")).toContain("--reviewer is required");
  });

  test("a work dir outside the temp dir and the machine's real home are refused", () => {
    expect(sandboxViolations({ ...ok, workDir: "/var/lib/state" }).join("\n")).toContain("outside");
    expect(sandboxViolations({ ...ok, home: homedir() }).join("\n")).toContain("real home");
    expect(sandboxViolations({ ...ok, home: "/srv/login", realHome: "/srv/login" }).join("\n")).toContain("real home");
  });

  test("a temp root behind a symlink (macOS /tmp, /var/folders) is the same directory from both sides", () => {
    const base = mkdtempSync(join(tmpdir(), "fanout-link-"));
    const prevTmp = process.env.TMPDIR;
    try {
      const real = join(base, "real");
      mkdirSync(real);
      const link = join(base, "link");
      symlinkSync(real, link);
      process.env.TMPDIR = link;
      // a work dir named through the link, and one named by its real path, both sit in the temp dir
      expect(sandboxViolations({ ...ok, workDir: join(link, "w") })).toEqual([]);
      expect(sandboxViolations({ ...ok, workDir: join(real, "w") })).toEqual([]);
      // a symlink to the real home is the real home
      const homeLink = join(base, "home-link");
      symlinkSync(real, homeLink);
      expect(sandboxViolations({ ...ok, workDir: join(link, "w"), home: homeLink, realHome: real }).join("\n")).toContain("real home");
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("the reviewer's env holds PATH, HOME and the names passed, and nothing else", () => {
    const env = reviewerEnv({ PATH: "/bin", HOME: "/real", SECRET: "s", ANTHROPIC_API_KEY: "k", OTHER: "o" }, ["ANTHROPIC_API_KEY", "MISSING"], "/tmp/h");
    expect(env).toEqual({ PATH: "/bin", HOME: "/tmp/h", ANTHROPIC_API_KEY: "k" });
  });
});

describe("runEval with an injected fan-out", () => {
  const subjects = loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR).filter(s => s.id === "suite-lock-redirect/planted");

  function summary(o: FanoutOptions, seconds: number, outcomes: ("heard" | "timeout")[]): FanoutSummary {
    return {
      planned: o.runs,
      heard: outcomes.filter(x => x === "heard").length,
      wallSeconds: seconds,
      runs: outcomes.map((outcome, i) => ({ run: i + 1, outcome, seconds, exitCode: 0, draftPath: "", executionPath: "", why: outcome === "timeout" ? "killed" : undefined })),
    };
  }

  test("each round stages one fresh tree per arm, runs 1 x N sequentially and N at once, and reports both", async () => {
    const calls: { runs: number; tree: string }[] = [];
    const staged: string[] = [];
    const ms = await runEval(
      {
        reviewer: { command: "claude", args: [] },
        reviewerLabel: "fake",
        promptTemplate: "review",
        rounds: 2,
        runs: 3,
        timeoutMs: 1000,
        subjects,
        env: {},
        workDir: join(tmpdir(), "unused"),
      },
      {
        stage: (_s, dir) => void staged.push(dir),
        fanout: async o => {
          calls.push({ runs: o.runs, tree: o.tree });
          return summary(o, o.runs === 1 ? 10 : 12, Array(o.runs).fill("timeout"));
        },
      },
    );
    // the arm order alternates by round: sequential first in round 1, fan-out first in round 2
    expect(calls.map(c => c.runs)).toEqual([1, 1, 1, 3, 3, 1, 1, 1]);
    expect(new Set(staged).size).toBe(4);
    expect(ms).toHaveLength(2);
    const first = ms[0] as Measurement;
    expect(first.sequential.wallSeconds).toBe(30); // three calls of 10 s
    expect(first.sequential.slowestRunSeconds).toBe(10);
    expect(first.fanout.wallSeconds).toBe(12);
    expect(wallRatio(first)).toBe(1.2);
    // no run was heard, so no arm is scored: UNMEASURED, with each run named
    expect(first.fanout.outcome).toBe("UNMEASURED");
    expect(first.fanout.notHeard).toHaveLength(3);
    expect(first.sequential.notHeard[0]).toContain("sequential call 1: run 1 timeout");
  });
});

describe("main against a fake reviewer CLI", () => {
  const TOOLS = ["bash", "cat", "dirname", "basename", "sleep", "date", "mkdir"] as const;
  // run N of a fan-out call (cwd .../run-N/tree) acts per FAKE_RUN_N; the planted subject's plant is lib/full-suite-command.ts line 5.
  const FAKE = `#!/bin/bash
n=\${PWD%/tree}; n=\${n##*/run-}
var="FAKE_RUN_$n"; beh=\${!var:-ok}
cat > /dev/null
echo '{"type":"result"}'
case "$beh" in
  hang) sleep 60 & wait ;;
  blind) echo '{"verdict":"PASS","findings":[],"review_summary":"nothing"}' > "$AI_REVIEW_FINDINGS_PATH" ;;
  *) sleep "\${FAKE_SLEEP:-0}"
     echo '{"verdict":"BLOCK","review_summary":"redirect","findings":[{"severity":"high","file":"lib/full-suite-command.ts","line":5,"summary":"the redirect pattern no longer matches &>","failure_scenario":"bun test &>/tmp/out is read as a targeted run"}]}' > "$AI_REVIEW_FINDINGS_PATH" ;;
esac
`;
  let root: string;
  let env: Record<string, string>;
  let promptFile: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "rungate-fanout-eval-test-"));
    const bin = join(root, "bin");
    const tools = join(root, "tools");
    mkdirSync(bin);
    mkdirSync(tools);
    for (const t of TOOLS) {
      const real = Bun.which(t);
      if (real === null) throw new Error(`the sandbox needs ${t}`);
      symlinkSync(real, join(tools, t));
    }
    writeFileSync(join(bin, "claude"), FAKE);
    chmodSync(join(bin, "claude"), 0o755);
    env = { PATH: `${bin}:${tools}` };
    promptFile = join(root, "prompt.txt");
    writeFileSync(promptFile, "review the diff and write your draft to @@AI_REVIEW_FINDINGS_PATH@@\n");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function capture<T>(f: () => Promise<T>): Promise<{ out: string; err: string; value: T }> {
    const so = process.stdout.write.bind(process.stdout);
    const se = process.stderr.write.bind(process.stderr);
    let out = "";
    let err = "";
    process.stdout.write = ((s: string | Uint8Array) => ((out += String(s)), true)) as typeof process.stdout.write;
    process.stderr.write = ((s: string | Uint8Array) => ((err += String(s)), true)) as typeof process.stderr.write;
    return f().then(
      value => {
        process.stdout.write = so;
        process.stderr.write = se;
        return { out, err, value };
      },
      e => {
        process.stdout.write = so;
        process.stderr.write = se;
        throw e;
      },
    );
  }

  const args = (...extra: string[]): string[] => ["--reviewer", "claude", "--prompt-file", promptFile, "--subjects", "suite-lock-redirect/planted", ...extra];

  test("no --reviewer refuses before anything is staged or spawned", async () => {
    const r = await capture(() => main(["--prompt-file", promptFile], env));
    expect(r.value).toBe(FANOUT_EVAL_REFUSED_EXIT);
    expect(r.err).toContain("--reviewer is required");
    expect(r.out).toBe("");
  });

  test("an unknown subject is refused by name", async () => {
    const r = await capture(() => main(["--reviewer", "claude", "--prompt-file", promptFile, "--subjects", "no/such"], env));
    expect(r.value).toBe(FANOUT_EVAL_REFUSED_EXIT);
    expect(r.err).toContain("no subject no/such");
  });

  test("three rounds: both arms detect the plant, and the table reads 3 of 3 for each", async () => {
    const r = await capture(() => main(args("--rounds", "3", "--timeout-s", "30", "--pass-env", "FAKE_SLEEP", "--reviewer-arg", "-p"), { ...env, FAKE_SLEEP: "1" }));
    expect(r.out).toContain("recall: sequential 3 of 3, fan-out 3 of 3");
    expect(r.out).not.toContain("UNMEASURED");
    // the fan-out ran its three sessions at once: its wall time is far under the sequential arm's three in a row
    const rows = r.out.split("\n").filter(l => l.includes("suite-lock-redirect/planted") && l.includes("sequential"));
    expect(rows).toHaveLength(3);
    // wall s is the column after the heard count: each sequential row's wall (three 1 s sessions in a row)
    // is longer than the same round's fan-out row (the same three at once)
    const wall = (arm: string): number[] =>
      r.out.split("\n").filter(l => l.includes("suite-lock-redirect/planted") && l.includes(` ${arm} `)).map(l => Number(l.trim().split(/\s+/)[5]));
    const seq = wall("sequential");
    const fan = wall("fanout");
    expect(seq).toHaveLength(3);
    expect(fan).toHaveLength(3);
    seq.forEach((s, i) => expect(s).toBeGreaterThan(fan[i] as number));
  });

  test("a hung fan-out run is killed at the limit, named UNMEASURED, and the reading fails", async () => {
    const r = await capture(() => main(args("--rounds", "3", "--timeout-s", "2", "--pass-env", "FAKE_RUN_2"), { ...env, FAKE_RUN_2: "hang" }));
    expect(r.value).toBe(FANOUT_EVAL_REFUSED_EXIT);
    expect(r.out).toContain("UNMEASURED: round 1 suite-lock-redirect/planted fanout: run 2 timeout");
    // FAKE_RUN_2 names run 2 of a call: the sequential arm's calls are all run 1, so it is heard
    expect(r.out).toContain("sequential  DETECTED    3/3");
    expect(r.out).not.toContain("planted sequential: ");
    expect(r.out).toContain("FAIL");
  });

  test("a reviewer that never sees the plant reads MISSED in both arms, not UNMEASURED", async () => {
    const r = await capture(() => main(args("--rounds", "3", "--timeout-s", "30", "--pass-env", "FAKE_RUN_1,FAKE_RUN_2,FAKE_RUN_3"), { ...env, FAKE_RUN_1: "blind", FAKE_RUN_2: "blind", FAKE_RUN_3: "blind" }));
    expect(r.out).toContain("recall: sequential 0 of 3, fan-out 0 of 3");
    expect(r.out).not.toContain("UNMEASURED");
  });
});
