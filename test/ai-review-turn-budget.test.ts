/**
 * ai-review-turn-budget.test.ts — the reviewer's turn budget (#812).
 *
 * Covers AC-2 and AC-4.
 *
 * `AI_REVIEW_MAX_TURNS` was 25, chosen before any ai-review run had ever
 * executed. Run `39461944884` is the first one that got past the app-token
 * exchange, and it ended `error_max_turns` at `num_turns: 26` with no payload
 * written. Raising a number is a one-character change, so what is worth
 * testing is not the number — it is the two properties that make raising it
 * the honest repair rather than the cheap one.
 *
 * ## AC-1 carries no case here, deliberately
 *
 * AC-1 asks that the new value be justified against the measurement. The
 * justification is the docblock over the constant. A test asserting a
 * docblock contains a run id asserts that prose exists, which is
 * `.claude/rules/checks-must-be-able-to-fail.md`'s third shape wearing a
 * compliance badge — it cannot tell a justification from a sentence quoting
 * one. So it is not written, and this paragraph is the record of the choice
 * rather than an omission somebody later reads as an oversight.
 *
 * ## AC-4 is the one that matters, and it is EXECUTED
 *
 * The cheapest wrong fix for "an exhausted review produces nothing" is not to
 * raise the budget at all — it is to have the prompt write a payload in its
 * first turns and refine it afterwards, so exhaustion leaves a file behind.
 * That converts an honest UNMEASURED into a PASS over a review that never
 * finished (the fifth shape), and it is strictly worse than producing
 * nothing. So the reporting step's behaviour under a FAILED action is run as
 * bash rather than grepped: a run that exhausted its budget must still reach
 * the UNMEASURED annotation, and must still refuse when the consumer has
 * turned the refusal on.
 *
 * The success case stands beside it as a control. Without it, "the failure
 * case prints an UNMEASURED warning" is satisfied by a script that prints one
 * unconditionally, and a script that annotated everything would read exactly
 * like a script that distinguishes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createCiWorkflows } from "../lib/scaffold/steps";
import {
  AI_REVIEW_EXECUTION_FILE_VAR,
  AI_REVIEW_JOB,
  AI_REVIEW_MAX_TURNS,
  AI_REVIEW_REQUIRE_VALUE,
  AI_REVIEW_REQUIRE_VAR,
  AI_REVIEW_REQUIRED_EXIT,
  AI_REVIEW_UNMEASURED_TITLE,
  AI_REVIEW_WORKFLOW_FILE,
  aiReviewClaudeArgs,
  buildReviewRunScript,
  reviewDepthConfig,
  vertexCiConfig,
  type VertexCiDecision,
  AI_REVIEW_RUNS,
  AI_REVIEW_FANOUT_ARGS_VAR,
  AI_REVIEW_VERIFIER_GROUP_SIZE,
} from "../lib/scaffold/ai-review-step";
import { closureText, writeMutantClosure } from "./helpers/ai-review-scaffold-modules";
import { stubBunxAbsent } from "./helpers/stub-bunx";

/**
 * Where a turn budget is handed over (#5231 PR 3): the fan-out step's
 * `AI_REVIEW_CLAUDE_ARGS` env (one position for all three sessions) and each
 * verifier's `claude_args` action input (#1481). Before the fan-out each run
 * was an action step of its own.
 */
const BUDGET_POSITIONS = 1 + AI_REVIEW_VERIFIER_GROUP_SIZE;
/** The reviewer arguments a step hands over, from either position. */
const claudeArgsOf = (s: any): string =>
  String(s?.with?.claude_args ?? "") + String(s?.env?.[AI_REVIEW_FANOUT_ARGS_VAR] ?? "");
/** #5255: every position a step hands over: its own, and one per verifier session of the one verifiers step (`AI_REVIEW_VERIFIER_ARGS_k`). */
const argsPositionsOf = (s: any): string[] => [
  claudeArgsOf(s),
  ...Object.keys(s?.env ?? {}).filter(k => /^AI_REVIEW_VERIFIER_ARGS_\d+$/.test(k)).map(k => String(s.env[k])),
];

/**
 * A fixture version for the adjudicator's `bunx` pin (#1013), never the
 * real one. `buildReviewRunScript` takes the generating version as an
 * argument; passing `harnessVersion()` here would make every assertion
 * below agree with the generator by construction.
 */
const FIXTURE_VERSION = "0.0.0-fixture";


// The closure, not the one file: code that moves into a sibling stays in view (#3191).
const source = closureText();

const FIXTURE_CI = {
  runner: "ubuntu-latest",
  bunVersion: "1.2.0",
  vertex: {
    project: "fixture-vertex-project",
    workloadIdentityProvider:
      "projects/111122223333/locations/global/workloadIdentityPools/fixture-pool/providers/fixture-provider",
  },
};
const VERTEX: VertexCiDecision = vertexCiConfig(FIXTURE_CI);

const scratch: string[] = [];
afterAll(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

// ── AC-2: one declaring position ─────────────────────────────────────────

describe("AC-2: the turn budget is declared once and interpolated", () => {
  test("the module holds exactly one declaration of the constant", () => {
    const decl = /^export const AI_REVIEW_MAX_TURNS = /gm;
    expect(
      source.match(decl)?.length ?? 0,
      "AI_REVIEW_MAX_TURNS is declared more than once, so a mutation of " +
        "either copy leaves the other answering for it",
    ).toBe(1);
  });

  test("no literal turn count is written beside the interpolation", () => {
    // `--max-turns 25` typed into the args string would satisfy every
    // assertion below while the constant became decorative. The only
    // occurrence this module is allowed is the interpolated one.
    const literal = [...source.matchAll(/--max-turns\s+(\S+)/g)].map(m => m[1]!);
    expect(
      literal.length,
      "the module names --max-turns somewhere unexpected:\n" + literal.join("\n"),
    ).toBeGreaterThan(0);
    // #1655: the args interpolate the configured depth's budget, which is
    // derived from the constant (the next test moves it with a mutant).
    for (const value of literal) {
      expect(value, "a turn count is written out instead of interpolated").toBe(
        "${depth.maxTurns}",
      );
    }
  });

  test("the rendered args move with the constant, so they are not a second copy", async () => {
    // `toContain(String(AI_REVIEW_MAX_TURNS))` is satisfied by a number typed
    // into the template a second time. The input on which the mutant and the
    // original differ, named rather than assumed: the constant's own value.
    const SENTINEL = 7;
    expect(SENTINEL, "the sentinel equals the real value, so the case is vacuous").not.toBe(
      AI_REVIEW_MAX_TURNS,
    );

    const needle = `export const AI_REVIEW_MAX_TURNS = ${AI_REVIEW_MAX_TURNS};`;
    const count = source.split(needle).length - 1;
    if (count !== 1) {
      throw new Error(
        `could not build the mutant: \`${needle}\` appears ${count} times in ` +
          `lib/scaffold/ai-review-step.ts`,
      );
    }
    const copy = writeMutantClosure({
      mutate: s => s.replace(needle, `export const AI_REVIEW_MAX_TURNS = ${SENTINEL};`),
      dir: scratchDir("ai-review-turns-mutant-"),
    });
    const mutant = (await import(copy.entry)) as {
      aiReviewClaudeArgs: (v: VertexCiDecision) => string;
    };

    expect(aiReviewClaudeArgs(VERTEX)).toContain(`--max-turns ${AI_REVIEW_MAX_TURNS}`);
    expect(mutant.aiReviewClaudeArgs(VERTEX)).toContain(`--max-turns ${SENTINEL}`);
    expect(
      mutant.aiReviewClaudeArgs(VERTEX),
      "the rendered args still carry the real value, so they are a second copy",
    ).not.toContain(`--max-turns ${AI_REVIEW_MAX_TURNS}`);
  });
});

// ── AC-3: the generated file follows the source ──────────────────────────

describe("AC-3: the generated workflow carries the declared budget", () => {
  test("a scaffolded ai-review.yml names the constant's value exactly once", () => {
    const project = scratchDir("ai-review-turns-project-");
    mkdirSync(join(project, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(project, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "ai-review-turn-fixture", ci: FIXTURE_CI }, null, 2) + "\n",
    );
    createCiWorkflows(project, []);

    const text = readFileSync(
      join(project, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE),
      "utf-8",
    );
    // Through the parser, not a grep: a block scalar that mangled the args
    // line would still contain the substring.
    const doc = Bun.YAML.parse(text) as any;
    expect(Object.keys(doc.jobs ?? {}), "the ai-review job is gone").toContain(AI_REVIEW_JOB);
    const args = (doc.jobs[AI_REVIEW_JOB].steps as any[])
      .flatMap(argsPositionsOf)
      .filter(a => a.includes("--max-turns"));
    // One for the fan-out step (all three sessions), one per verifier (#1481); every one is the constant's.
    expect(args.length, "the steps handing over a turn budget are not the fan-out step and one per verifier").toBe(BUDGET_POSITIONS);
    for (const a of args) expect(a).toContain(`--max-turns ${AI_REVIEW_MAX_TURNS}`);
  });
});

/**
 * AC-5: the COMMITTED reviewer workflow runs on the declared budget (#1966,
 * #2626).
 *
 * AC-2 and AC-3 make the budget one declaration reaching one generated
 * workflow, generated into a scratch directory. They are silent about any
 * workflow file this repository actually runs. This case reads the committed
 * `.github/workflows/ai-review.yml`.
 *
 * It was written against the trial reviewer, `claude-review.yml`, which was
 * hand-written and caller-owned and therefore never received #812's raise. It
 * sat on 25 for as long as this file had existed, and in exactly the same way:
 * all turns spent, nothing written. #2626 moved the read to the reviewer that
 * can block a merge so the trial could be deleted.
 *
 * Run 42868398515 on PR #1965, 2026-11-10:
 *
 *   UNMEASURED — tool calls: 25 (Grep×17, Read×7, ToolSearch×1);
 *   reviews added by this run: 0
 *     NO_REVIEW_POSTED: this run added no review to the pull request (AC-1)
 *
 * 25 of 25, none of them a write. The three MCP tools that job grants —
 * create pending, add comment, submit — were never reached, so a required
 * check failed on a review that had not happened. `project-state.json`
 * records the same shape once before, which makes it a mechanism rather
 * than a draw.
 *
 * **Asserted as equality with the constant, never with a literal.** A number
 * typed in here would be a second place that decides the budget, which is the
 * thing that just cost two rounds: #812 raised one site and nothing carried
 * it to the other, and nothing could see the two had drifted.
 *
 * Breaking it: set `--max-turns 25` in the committed workflow and this goes
 * red naming both numbers, while AC-2 and AC-3 stay green — they read a
 * freshly generated file and cannot see this one.
 */
describe("AC-5: the committed reviewer workflow runs on the declared budget (#1966)", () => {
  test("the committed ai-review.yml's --max-turns is AI_REVIEW_MAX_TURNS, not a literal of its own", () => {
    const text = readFileSync(
      join(import.meta.dir, "..", ".github", "workflows", AI_REVIEW_WORKFLOW_FILE),
      "utf-8",
    );
    const budgets = text
      .split("\n")
      .map(l => l.trim())
      .filter(l => !l.startsWith("#"))
      .flatMap(l => [...l.matchAll(/--max-turns\s+(\d+)/g)].map(m => Number(m[1])));

    expect(
      budgets.length,
      `the committed ${AI_REVIEW_WORKFLOW_FILE} does not carry one --max-turns for the fan-out step and one per verifier (#1481) outside a comment — ` +
        "with none this case would pass vacuously, and a reviewer with no turn budget is a job with no bound",
    ).toBe(BUDGET_POSITIONS);

    // Every run's budget, not only the first (#2667).
    expect(
      new Set(budgets).size,
      `the runs in the committed ${AI_REVIEW_WORKFLOW_FILE} disagree on their budget: ${budgets.join(", ")}`,
    ).toBe(1);
    expect(
      budgets[0],
      `the committed ${AI_REVIEW_WORKFLOW_FILE} runs on ${budgets[0]} turns and AI_REVIEW_MAX_TURNS says ` +
        `${AI_REVIEW_MAX_TURNS}. One number, in AI_REVIEW_MAX_TURNS — #812 raised it once ` +
        "and a hand-written workflow did not follow, which cost #1965 two UNMEASURED rounds.",
    ).toBe(AI_REVIEW_MAX_TURNS);

    // The control. Without it the equality above is satisfied by two sites
    // that both still hold the pre-#812 default, and this case would have
    // passed on the very tree that produced the failure.
    expect(
      AI_REVIEW_MAX_TURNS,
      "the budget this asserts equality with is the one 25 was raised FROM — the case " +
        "could not have come back wrong",
    ).toBeGreaterThan(25);
  });
});

// ── AC-4: exhaustion stays UNMEASURED and writes nothing ─────────────────

/** Run the generated reporting step as bash and read what it did. */
function runReportStep(
  env: Record<string, string>,
  payload?: string,
): { code: number; out: string; err: string } {
  const dir = scratchDir("ai-review-report-");
  const path = join(dir, "report.sh");
  writeFileSync(path, buildReviewRunScript(FIXTURE_VERSION));
  // Since #816 a successful action with no payload is the SKIP state, not a
  // completed review. The control below is about a review that finished, so
  // it has to plant one.
  const planted: Record<string, string> = {};
  if (payload !== undefined) {
    const findings = join(dir, "findings.json");
    writeFileSync(findings, payload);
    planted.AI_REVIEW_FINDINGS_PATH = findings;
  }
  const r = Bun.spawnSync(["bash", "-e", path], {
    cwd: dir,
    env: { PATH: stubBunxAbsent(), ...planted, ...env },
  });
  return {
    code: r.exitCode,
    out: new TextDecoder().decode(r.stdout),
    err: new TextDecoder().decode(r.stderr),
  };
}

describe("AC-4: a review that exhausted its budget is UNMEASURED, not a pass", () => {
  // `error_max_turns` makes the action step exit 1, so GitHub records its
  // outcome as `failure`. That is the input, and it is the one the real run
  // produced.
  const EXHAUSTED = { AI_REVIEW_MODE: "vertex", AI_REVIEW_ACTION_OUTCOME: "failure" };

  test("it annotates UNMEASURED and says no payload was written", () => {
    const r = runReportStep(EXHAUSTED);
    expect(r.out, `stderr was:\n${r.err}`).toContain(`::warning title=${AI_REVIEW_UNMEASURED_TITLE}`);
    expect(r.out).toContain("no findings payload was written");
    expect(r.out).toContain("UNMEASURED, not a passing review");
    // #1180 inverted this line. It read `toBe(0)` with the note "the step
    // itself failed, which is a different state" — true of the STEP and not
    // of the CHECK, which was green over a review that burned its whole turn
    // budget and wrote nothing. A credential resolved and the reviewer ran,
    // so this is an attempted measurement that did not produce one.
    expect(r.code, "an exhausted review still passes the required check").toBe(
      AI_REVIEW_REQUIRED_EXIT,
    );
  });

  test("a consumer that required the review gets a refusal, not a warning alone", () => {
    const r = runReportStep({ ...EXHAUSTED, [AI_REVIEW_REQUIRE_VAR]: AI_REVIEW_REQUIRE_VALUE });
    expect(r.err).toContain(`::error title=${AI_REVIEW_UNMEASURED_TITLE}`);
    expect(r.code, "the refusal did not fail the step").not.toBe(0);
  });

  test("the control: a COMPLETED review reaches a different reading", () => {
    // Without this, the two cases above are satisfied by a script that
    // annotates every run identically, and nothing could tell a step that
    // distinguishes the states from one that does not.
    const r = runReportStep(
      { AI_REVIEW_MODE: "vertex", AI_REVIEW_ACTION_OUTCOME: "success" },
      '{"findings": [], "verdict": "PASS"}',
    );
    // Both streams: a completed review whose payload nothing adjudicated
    // refuses on stderr since #1013's review, while the exhausted reading
    // this is the control for still warns on stdout.
    const text = `${r.out}${r.err}`;
    expect(text).toContain("wrote a findings payload");
    expect(
      text,
      "a completed review reports the same sentence as an exhausted one",
    ).not.toContain("no findings payload was written");
  });

  test("the two readings are different strings, so the pair measures the outcome", () => {
    // #585's pair discipline: exactly one input varies between these two
    // runs — `AI_REVIEW_ACTION_OUTCOME` — so a difference in what they print
    // is a measurement of that reading and of nothing else.
    const failed = runReportStep(EXHAUSTED).out;
    const okRun = runReportStep(
      { AI_REVIEW_MODE: "vertex", AI_REVIEW_ACTION_OUTCOME: "success" },
      '{"findings": [], "verdict": "PASS"}',
    );
    const ok = `${okRun.out}${okRun.err}`;
    expect(failed.length, "the exhausted run printed nothing at all").toBeGreaterThan(0);
    expect(ok.length, "the completed run printed nothing at all").toBeGreaterThan(0);
    expect(failed).not.toBe(ok);
  });
});

/**
 * #1655: review depth is a per-repo setting, `ci.reviewDepth`, and each value
 * changes what the reviewer is handed. Quick is three quarters of the turn
 * budget and Deep doubles it; Standard is `AI_REVIEW_MAX_TURNS`, so a repository that sets it,
 * or sets nothing, keeps the workflow it has. An absent key reviews at
 * Standard and the generated workflow says so; any other value is refused,
 * since a corrupt setting is never a missing one (.claude/rules/config-access.md).
 */
describe("CRC-B9: review depth is configurable per repo as Quick, Standard or Deep (#1655)", () => {
  const generate = (ci: Record<string, unknown>): string => {
    const project = scratchDir("ai-review-depth-project-");
    mkdirSync(join(project, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(project, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "ai-review-depth-fixture", ci }, null, 2) + "\n",
    );
    createCiWorkflows(project, []);
    return readFileSync(join(project, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "utf-8");
  };
  const turnsIn = (text: string): number[] =>
    ((Bun.YAML.parse(text) as any).jobs[AI_REVIEW_JOB].steps as any[])
      .flatMap(argsPositionsOf).map(a => /--max-turns (\d+)/.exec(a)?.[1])
      .filter((t): t is string => t !== undefined)
      .map(Number);

  test("the reading: three depths, each with its budget, and an absent key at Standard with a reason", () => {
    expect(reviewDepthConfig({ reviewDepth: "quick" })).toMatchObject({ depth: "quick", maxTurns: (AI_REVIEW_MAX_TURNS * 3) / 4 });
    expect(reviewDepthConfig({ reviewDepth: "standard" })).toMatchObject({ depth: "standard", maxTurns: AI_REVIEW_MAX_TURNS });
    expect(reviewDepthConfig({ reviewDepth: "deep" })).toMatchObject({ depth: "deep", maxTurns: AI_REVIEW_MAX_TURNS * 2 });
    const absent = reviewDepthConfig({ runner: "ubuntu-latest" });
    expect(absent).toMatchObject({ depth: "standard", maxTurns: AI_REVIEW_MAX_TURNS, declared: false });
    expect(absent.reason).toContain("ci.reviewDepth");
    expect(reviewDepthConfig(undefined).declared).toBe(false);
  });

  test.each([["Quick"], ["DEEP"], ["fast"], [""], [1], [true], [null], [["deep"]]])(
    "a ci.reviewDepth of %p is refused, not read as Standard",
    value => {
      expect(() => reviewDepthConfig({ reviewDepth: value })).toThrow(/ci\.reviewDepth/);
    },
  );

  // #2725 review: a ci section that is not an object is corrupt, not one that
  // declares nothing, for this reader and for ci.vertex's beside it.
  test.each([["deep"], [["deep"]], [5], [true], [null]])("a ci section of %p is refused, not read as declaring nothing", ci => {
    expect(() => reviewDepthConfig(ci)).toThrow(/\bci\b.*object/);
    expect(() => vertexCiConfig(ci)).toThrow(/\bci\b.*object/);
  });

  test("the three depths produce three different reviewer invocations: the fan-out step and each verifier", () => {
    // The fan-out step (all three sessions) and each verifier (#1481) run on the configured depth's budget.
    const quick = turnsIn(generate({ ...FIXTURE_CI, reviewDepth: "quick" }));
    const standard = turnsIn(generate({ ...FIXTURE_CI, reviewDepth: "standard" }));
    const deep = turnsIn(generate({ ...FIXTURE_CI, reviewDepth: "deep" }));
    expect(quick).toEqual(Array(BUDGET_POSITIONS).fill((AI_REVIEW_MAX_TURNS * 3) / 4));
    expect(standard).toEqual(Array(BUDGET_POSITIONS).fill(AI_REVIEW_MAX_TURNS));
    expect(deep).toEqual(Array(BUDGET_POSITIONS).fill(AI_REVIEW_MAX_TURNS * 2));
  });

  test("an absent key reviews at Standard and the workflow records why; a declared Standard is the same workflow without the note", () => {
    const absent = generate(FIXTURE_CI);
    const declared = generate({ ...FIXTURE_CI, reviewDepth: "standard" });
    expect(turnsIn(absent)).toEqual(turnsIn(declared));
    expect(absent).toContain(reviewDepthConfig(FIXTURE_CI).reason);
    expect(declared).not.toContain(reviewDepthConfig(FIXTURE_CI).reason);
  });

  test("the turn-limit diagnosis names the configured budget, not the Standard one", () => {
    const deep = reviewDepthConfig({ reviewDepth: "deep" });
    expect(buildReviewRunScript(FIXTURE_VERSION, deep)).toContain(`this job's maximum of ${AI_REVIEW_MAX_TURNS * 2}.`);
    expect(buildReviewRunScript(FIXTURE_VERSION)).toContain(`this job's maximum of ${AI_REVIEW_MAX_TURNS}.`);
    expect(generate({ ...FIXTURE_CI, reviewDepth: "deep" })).toContain(`maximum of ${AI_REVIEW_MAX_TURNS * 2}.`);
  });
});

/**
 * #2728: a consumer cannot set `AI_REVIEW_MAX_TURNS`, a constant inside
 * rungate. The two routes that end on the turn budget name the setting that
 * is theirs, `ci.reviewDepth`, and the depth and budget this review ran at.
 * Each route is driven by its own execution file, and each row first checks
 * it reached that route, so a message printed by some other branch cannot
 * satisfy it.
 */
describe("#2728: the turn-budget messages name ci.reviewDepth, the setting a consumer controls", () => {
  const ROUTES = {
    "out of turns": {
      outcome: "success",
      execution: JSON.stringify([{ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 81 }]),
      marker: "error_max_turns",
    },
    "rejected over the limit": {
      outcome: "failure",
      execution: JSON.stringify([{ type: "result", subtype: "success", is_error: false, num_turns: 82 }]),
      marker: "reported a SUCCESSFUL result",
    },
  } as const;
  const DEPTHS = {
    "no depth declared": reviewDepthConfig(undefined),
    quick: reviewDepthConfig({ reviewDepth: "quick" }),
    standard: reviewDepthConfig({ reviewDepth: "standard" }),
    deep: reviewDepthConfig({ reviewDepth: "deep" }),
  };
  const run = (route: keyof typeof ROUTES, depth: keyof typeof DEPTHS): string => {
    const dir = scratchDir("ai-review-depth-lever-");
    const script = join(dir, "report.sh");
    writeFileSync(script, buildReviewRunScript(FIXTURE_VERSION, DEPTHS[depth]));
    const exec = join(dir, "claude-execution-output.json");
    writeFileSync(exec, ROUTES[route].execution);
    const r = Bun.spawnSync(["bash", "-e", script], {
      cwd: dir,
      env: {
        PATH: stubBunxAbsent(),
        AI_REVIEW_MODE: "vertex",
        AI_REVIEW_ACTION_OUTCOME: ROUTES[route].outcome,
        AI_REVIEW_FINDINGS_PATH: join(dir, "findings.json"),
        [AI_REVIEW_EXECUTION_FILE_VAR]: exec,
        GITHUB_OUTPUT: join(dir, "github_output"),
      },
    });
    return new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr);
  };
  const ROWS = (Object.keys(ROUTES) as Array<keyof typeof ROUTES>).flatMap(route =>
    (Object.keys(DEPTHS) as Array<keyof typeof DEPTHS>).map(depth => [route, depth] as const),
  );

  test.each(ROWS)("%s, %s: the message names ci.reviewDepth and this depth's budget", (route, depth) => {
    const out = run(route, depth);
    expect(out, "the run did not reach this route").toContain(ROUTES[route].marker);
    expect(out, "the message names a constant inside rungate as the lever").not.toContain("AI_REVIEW_MAX_TURNS");
    expect(out, "the message does not name the setting").toContain("ci.reviewDepth");
    expect(out, "the message does not say which budget this review had").toContain(`(${DEPTHS[depth].maxTurns} turns)`);
    if (DEPTHS[depth].depth === "deep") {
      expect(out, "a Deep review is told to raise a depth there is none above").toContain("the largest budget ci.reviewDepth allows");
    } else {
      expect(out, "the deeper setting is not named").toContain(`deep is ${DEPTHS.deep.maxTurns} turns`);
    }
  });

  test.each(Object.keys(ROUTES) as Array<keyof typeof ROUTES>)(
    "%s: an undeclared depth is said to be one, and a declared Standard is not",
    route => {
      expect(run(route, "no depth declared")).toContain("declares no ci.reviewDepth");
      expect(run(route, "standard")).not.toContain("declares no ci.reviewDepth");
    },
  );

  // #2729 review: both config layouts are supported (.claude/rules/config-access.md),
  // so the note that tells a consumer where to set the depth names both.
  test.each(Object.keys(ROUTES) as Array<keyof typeof ROUTES>)(
    "%s: the undeclared note names both config layouts",
    route => {
      const out = run(route, "no depth declared");
      expect(out).toContain(".claude/rungate/config.json");
      expect(out).toContain(".claude/rungate.json");
    },
  );

  test("the out-of-turns route keeps the guidance against an early payload", () => {
    expect(run("out of turns", "standard")).toContain("making the prompt write a payload early is NOT");
  });
});

/**
 * #3240: a result that says `"subtype": "success"` with `"is_error": true` is
 * the action reporting the reviewer FAILED (run 40779361533: the Vertex grant
 * was gone and the run lasted 18 seconds). The turn budget cannot be the cause,
 * so the route must not blame it or point at `ci.reviewDepth`. The rejected-
 * over-the-limit route (`is_error: false`) still names it. Each case drives
 * the generated script with its own execution file, in both spellings of the
 * JSON, and first checks which route it reached.
 */
describe("#3240: a success result with is_error:true does not blame the turn budget", () => {
  const PRETTY = (result: object) => JSON.stringify([result], null, 2);
  const COMPACT = (result: object) => JSON.stringify([result]);
  const REJECTED_MARKER = "reported a SUCCESSFUL result";
  const run = (execution: string): string => {
    const dir = scratchDir("ai-review-is-error-");
    const script = join(dir, "report.sh");
    writeFileSync(script, buildReviewRunScript(FIXTURE_VERSION, reviewDepthConfig(undefined)));
    const exec = join(dir, "claude-execution-output.json");
    writeFileSync(exec, execution);
    const r = Bun.spawnSync(["bash", "-e", script], {
      cwd: dir,
      env: {
        PATH: stubBunxAbsent(),
        AI_REVIEW_MODE: "vertex",
        AI_REVIEW_ACTION_OUTCOME: "failure",
        AI_REVIEW_FINDINGS_PATH: join(dir, "findings.json"),
        [AI_REVIEW_EXECUTION_FILE_VAR]: exec,
        GITHUB_OUTPUT: join(dir, "github_output"),
      },
    });
    return new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr);
  };

  test.each([["pretty-printed", PRETTY], ["compact", COMPACT]])(
    "%s: is_error:true gets a route that names neither the budget nor ci.reviewDepth",
    (_name, spell) => {
      const out = run(spell({ type: "result", subtype: "success", is_error: true, num_turns: 3 }));
      expect(out, "the run did not reach the is_error route").toContain("is_error");
      expect(out).not.toContain(REJECTED_MARKER);
      expect(out).not.toContain("max-turns");
      expect(out).not.toContain("ci.reviewDepth");
      expect(out).toContain("UNMEASURED");
    },
  );

  test.each([["pretty-printed", PRETTY], ["compact", COMPACT]])(
    "%s: is_error:false still gets the rejected-over-the-limit route",
    (_name, spell) => {
      const out = run(spell({ type: "result", subtype: "success", is_error: false, num_turns: 82 }));
      expect(out).toContain(REJECTED_MARKER);
      expect(out).toContain("ci.reviewDepth");
    },
  );

  test("is_error before subtype, and a nested object between the keys, still reach the is_error route", () => {
    for (const exec of [
      JSON.stringify([{ type: "result", is_error: true, subtype: "success", num_turns: 3 }]),
      JSON.stringify([{ type: "result", subtype: "success", usage: { input_tokens: 1 }, is_error: true, num_turns: 3 }]),
      JSON.stringify([{ type: "result", is_error: true, usage: { input_tokens: 1 }, subtype: "success" }]),
    ]) {
      const out = run(exec);
      expect(out, exec).not.toContain(REJECTED_MARKER);
      expect(out, exec).not.toContain("max-turns");
      expect(out, exec).toContain("is_error");
    }
  });

  test("an is_error:true on a tool result elsewhere in the file does not stand for the result's own", () => {
    const out = run(
      JSON.stringify(
        [
          { type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "no such file" }] } },
          { type: "result", subtype: "success", is_error: false, num_turns: 82 },
        ],
        null,
        2,
      ),
    );
    expect(out).toContain(REJECTED_MARKER);
  });
});
