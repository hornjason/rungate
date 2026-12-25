/**
 * scaffold-ci-config.test.ts — CI workflow emission from .claude/rungate config.
 *
 * AC-1: a glob branch entry in ci.branches produces a ci.yml that parses as valid YAML
 * AC-2: the same glob branch entry produces a gates.yml that also parses as valid YAML
 * AC-3: the emitted runs-on value is wrapped in double quotes in both workflow files
 * AC-5: no string written by lib/scaffold/steps.ts names .claude/rungate.json as the
 *       customization path (the config lives in .claude/rungate/config.json)
 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CI_PULL_REQUEST_BAIL_EXPRESSION, createCiWorkflows, pullRequestBailText } from "../lib/scaffold/steps";
import { AI_REVIEW_EARLIER_ROUND_WAITS, AI_REVIEW_JOB, AI_REVIEW_EARLIER_ROUND_WAIT_SECONDS } from "../lib/scaffold/ai-review-step";
import { testCommandsNamedByCiWorkflow } from "../lib/test-command-positions";
import { MINIMAL_TS_PROJECT, scaffoldMinimalProject } from "./helpers/scaffold-fixture";

const ROOT = join(import.meta.dir, "..");
let TMP = "";

// `*` is an alias indicator and `*-dev` an unresolved alias in plain YAML, so an
// unquoted branch list turns a legal GitHub Actions glob into a parse error.
const GLOB_BRANCHES = ["main", "*", "*-dev", "release/**"];
const RUNNER = "ubuntu-latest";
const BUN_VERSION = "1.2.0";

function readWorkflow(name: string): string {
  return readFileSync(join(TMP, ".github", "workflows", name), "utf-8");
}

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), "rungate-ci-config-"));
  mkdirSync(join(TMP, ".claude", "rungate"), { recursive: true });
  writeFileSync(
    join(TMP, ".claude", "rungate", "config.json"),
    JSON.stringify({
      project: "ci-config-fixture",
      ci: { runner: RUNNER, bunVersion: BUN_VERSION, branches: GLOB_BRANCHES },
    }, null, 2) + "\n"
  );
  createCiWorkflows(TMP, []);
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("AC-1: ci.yml parses as valid YAML with glob branches", () => {
  test("ci.yml parses", () => {
    const yml = readWorkflow("ci.yml");
    expect(() => Bun.YAML.parse(yml)).not.toThrow();
  });

  test("ci.yml keeps every glob branch on push, and filters no base on pull_request", () => {
    const parsed = Bun.YAML.parse(readWorkflow("ci.yml")) as any;
    // YAML 1.1 folds a bare `on` key to boolean true; accept either spelling.
    const triggers = parsed.on ?? parsed[true as unknown as string];
    expect(triggers.push.branches).toEqual(GLOB_BRANCHES);
    // #1136: `ci.branches` reaches `push` only. It used to reach
    // `pull_request` too, which left a PR based on a feature branch matching
    // nothing and running nothing — while reporting CLEAN, because an absent
    // workflow leaves no required check pending. The quoting this file exists
    // to prove is still proved, by the `push` list above.
    expect(triggers.pull_request).toBeNull();
  });
});

describe("AC-2: gates.yml parses as valid YAML with glob branches", () => {
  test("gates.yml parses", () => {
    const yml = readWorkflow("gates.yml");
    expect(() => Bun.YAML.parse(yml)).not.toThrow();
  });

  test("gates.yml keeps every glob branch on push, and filters no base on pull_request", () => {
    const parsed = Bun.YAML.parse(readWorkflow("gates.yml")) as any;
    const triggers = parsed.on ?? parsed[true as unknown as string];
    expect(triggers.push.branches).toEqual(GLOB_BRANCHES);
    // #1136, as in ci.yml above.
    expect(triggers.pull_request).toBeNull();
  });
});

describe("AC-3: runs-on is double quoted", () => {
  for (const file of ["ci.yml", "gates.yml"]) {
    test(`${file} quotes runs-on`, () => {
      expect(readWorkflow(file)).toContain(`runs-on: "${RUNNER}"`);
    });
  }
});

/**
 * #4547 — `ci.boardRunner` puts the three board workflows on their own runner,
 * so a board write never queues behind CI on a self-hosted `ci.runner`.
 */
describe("#4547: ci.boardRunner places only the board workflows", () => {
  const BOARD_FILES = ["board-ready.yml", "board-flow.yml", "board-intake.yml"];
  const BOARD_RUNNER = "board-hosted";
  const CI_RUNNER = "mini-linux";
  const dirs: string[] = [];

  function emit(ci: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), "rungate-board-runner-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(dir, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "board-runner-fixture", ci: { bunVersion: BUN_VERSION, ...ci } }, null, 2) + "\n"
    );
    createCiWorkflows(dir, []);
    return dir;
  }
  const read = (dir: string, name: string) => readFileSync(join(dir, ".github", "workflows", name), "utf-8");

  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  for (const file of BOARD_FILES) {
    test(`${file} takes ci.boardRunner, and ci.yml and gates.yml keep ci.runner`, () => {
      const dir = emit({ runner: CI_RUNNER, boardRunner: BOARD_RUNNER });
      expect(read(dir, file)).toContain(`runs-on: "${BOARD_RUNNER}"`);
      expect(read(dir, file)).not.toContain(`runs-on: "${CI_RUNNER}"`);
      for (const other of ["ci.yml", "gates.yml"]) {
        expect(read(dir, other)).toContain(`runs-on: "${CI_RUNNER}"`);
        expect(read(dir, other)).not.toContain(BOARD_RUNNER);
      }
    });

    test(`${file} carries ci.runner when ci.boardRunner is unset`, () => {
      const dir = emit({ runner: CI_RUNNER });
      expect(read(dir, file)).toContain(`runs-on: "${CI_RUNNER}"`);
    });
  }

  // Setting the key changes the `runs-on` line and nothing else: swap the board
  // runner back for the CI runner in the keyed emission and it equals the
  // unkeyed one, so the key reaches no other byte of the three files.
  test("ci.boardRunner changes only the runs-on line of each board workflow", () => {
    const keyed = emit({ runner: CI_RUNNER, boardRunner: BOARD_RUNNER });
    const unkeyed = emit({ runner: CI_RUNNER });
    for (const file of BOARD_FILES) {
      const k = read(keyed, file);
      expect(k).not.toBe(read(unkeyed, file));
      expect(k.replaceAll(`runs-on: "${BOARD_RUNNER}"`, `runs-on: "${CI_RUNNER}"`).replace(/^# generated-sha: .*\n/, ""))
        .toBe(read(unkeyed, file).replace(/^# generated-sha: .*\n/, ""));
    }
  });

  test("with neither key set the board workflows run on ubuntu-latest", () => {
    const dir = emit({});
    for (const file of BOARD_FILES) expect(read(dir, file)).toContain(`runs-on: "ubuntu-latest"`);
  });

  // #4620: ai-review-answered.yml reads a PR's threads and sets one commit
  // status in seconds, so a shepherd's reply recount queued behind the CI
  // backlog on a self-hosted `ci.runner` and held its PR on the status.
  const ANSWERED = "ai-review-answered.yml";

  test(`${ANSWERED} takes ci.boardRunner, and ci.yml and gates.yml keep ci.runner (#4620)`, () => {
    const dir = emit({ runner: CI_RUNNER, boardRunner: BOARD_RUNNER });
    expect(read(dir, ANSWERED)).toContain(`runs-on: "${BOARD_RUNNER}"`);
    expect(read(dir, ANSWERED)).not.toContain(`runs-on: "${CI_RUNNER}"`);
    for (const other of ["ci.yml", "gates.yml"]) {
      expect(read(dir, other)).toContain(`runs-on: "${CI_RUNNER}"`);
      expect(read(dir, other)).not.toContain(BOARD_RUNNER);
    }
  });

  test(`${ANSWERED} carries ci.runner when ci.boardRunner is unset (#4620)`, () => {
    const dir = emit({ runner: CI_RUNNER });
    expect(read(dir, ANSWERED)).toContain(`runs-on: "${CI_RUNNER}"`);
  });

  test(`ci.boardRunner changes only the runs-on line of ${ANSWERED} (#4620)`, () => {
    const keyed = read(emit({ runner: CI_RUNNER, boardRunner: BOARD_RUNNER }), ANSWERED);
    const unkeyed = read(emit({ runner: CI_RUNNER }), ANSWERED);
    expect(keyed).not.toBe(unkeyed);
    expect(keyed.replace(`runs-on: "${BOARD_RUNNER}"`, `runs-on: "${CI_RUNNER}"`).replace(/^# generated-sha: .*\n/m, ""))
      .toBe(unkeyed.replace(/^# generated-sha: .*\n/m, ""));
  });
});

describe("AC-5: customization path points at the config directory", () => {
  for (const file of ["ci.yml", "gates.yml"]) {
    test(`${file} does not name .claude/rungate.json`, () => {
      const yml = readWorkflow(file);
      expect(yml).not.toContain(".claude/rungate.json");
      expect(yml).toContain(".claude/rungate/config.json");
    });
  }

  test("steps.ts has no 'Customize via ... rungate.json' string", () => {
    const src = readFileSync(join(ROOT, "lib", "scaffold", "steps.ts"), "utf-8");
    const offenders = src
      .split("\n")
      .filter((l) => /[Cc]ustomize[^\n]*rungate\.json/.test(l));
    expect(offenders).toEqual([]);
  });
});

/**
 * #72 AC-5 — a consumer scaffolded WITHOUT a tsconfig gets a CI type check step.
 *
 * `createCiWorkflows` emits the step only when tsconfig.json already exists on
 * disk (#65/#76: emitting it unconditionally gave every non-TypeScript consumer
 * a step that could only fail). That makes the step's presence a statement
 * about scaffold step ORDER, which the unit-level cases above cannot see
 * because they call createCiWorkflows directly. So this one runs the real
 * pipeline on a project that starts with no tsconfig at all.
 */
describe("AC-5: full scaffold of a project with no tsconfig emits the CI type check", () => {
  let dest = "";

  beforeAll(() => {
    dest = mkdtempSync(join(tmpdir(), "rungate-ci-no-tsconfig-"));
    scaffoldMinimalProject(dest);
  }, 180_000);
  afterAll(() => rmSync(dest, { recursive: true, force: true }));

  test("the project really had no tsconfig going in, and has one coming out", () => {
    expect(MINIMAL_TS_PROJECT["tsconfig.json"]).toBeUndefined();
    expect(existsSync(join(dest, "tsconfig.json"))).toBe(true);
  });

  test("ci.yml runs the type check", () => {
    const ci = readFileSync(join(dest, ".github", "workflows", "ci.yml"), "utf-8");
    // A consumer gets rungate's lib/, not its scripts/, so it falls back to
    // plain tsc rather than the ratchet script.
    expect(ci).toContain("- run: bunx tsc --noEmit");
  });
});

/**
 * #5221 (claim 5, CI plan row 2): the generated jobs carry a timeout, and a
 * pull-request test run stops at its first failure.
 *
 * The suite job's `timeout-minutes` is 25 (R2: failed attempts ran to 119 min),
 * the AI review job's is 30, not the issue's 20 (R1: a hung call held a runner for the 360-min
 * default), and `--bail=1` is added to a `bun test` run on `pull_request` only
 * (R3), because Bun 1.3.14 ignores a bunfig `bail`.
 */
describe("#5221: job timeouts and --bail=1 on pull_request", () => {
  const build = (ci: Record<string, unknown>): string => {
    const dir = mkdtempSync(join(tmpdir(), "rungate-ci-bail-"));
    try {
      mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
      writeFileSync(
        join(dir, ".claude", "rungate", "config.json"),
        JSON.stringify({ project: "bail-fixture", ci: { runner: RUNNER, bunVersion: BUN_VERSION, ...ci } }) + "\n",
      );
      createCiWorkflows(dir, []);
      return [
        readFileSync(join(dir, ".github", "workflows", "ci.yml"), "utf-8"),
        readFileSync(join(dir, ".github", "workflows", "ai-review.yml"), "utf-8"),
      ].join("\n---FILE---\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const BAIL = "${{ github.event_name == 'pull_request' && '--bail=1' || '' }}";
  const [single, aiReview] = build({}).split("\n---FILE---\n") as [string, string];
  const [sharded] = build({ shards: 2 }).split("\n---FILE---\n") as [string];
  const [optedOut] = build({ bailOnPullRequest: false }).split("\n---FILE---\n") as [string];

  const job = (yml: string, name: string) => (Bun.YAML.parse(yml) as any).jobs[name];

  test("the single suite job has timeout-minutes 25", () => {
    expect(job(single, "test")["timeout-minutes"]).toBe(25);
  });

  test("the sharded suite job has timeout-minutes 25", () => {
    expect(job(sharded, "test-shard")["timeout-minutes"]).toBe(25);
  });

  test("the ai-review job has timeout-minutes 30, above the earlier-round wait budget plus a review", () => {
    const timeout = job(aiReview, "ai-review")["timeout-minutes"];
    expect(timeout).toBe(30);
    const waitMinutes = (AI_REVIEW_EARLIER_ROUND_WAITS * AI_REVIEW_EARLIER_ROUND_WAIT_SECONDS) / 60;
    expect(waitMinutes).toBe(20);
    expect(timeout).toBeGreaterThanOrEqual(waitMinutes + 7);
  });

  test("the test-command extractor still reads `bun test` through the bail expression, in both bodies", () => {
    for (const yml of [single, sharded]) {
      const named = testCommandsNamedByCiWorkflow(yml);
      expect(named.length).toBeGreaterThan(0);
      for (const n of named) expect(n.command).toBe("bun test");
    }
  });

  test("pullRequestBailText gives the expression, and nothing when the command bails itself or ci opts out", () => {
    expect(pullRequestBailText("bun test", undefined)).toBe(` ${CI_PULL_REQUEST_BAIL_EXPRESSION}`);
    expect(CI_PULL_REQUEST_BAIL_EXPRESSION).toBe(BAIL);
    expect(pullRequestBailText("bun test --bail", undefined)).toBe("");
    expect(pullRequestBailText("bun test", { bailOnPullRequest: false })).toBe("");
    expect(pullRequestBailText("npm test", undefined)).toBe("");
  });

  test("the test step passes --bail=1 on pull_request only, in both bodies", () => {
    for (const [yml, name] of [[single, "test"], [sharded, "test-shard"]] as const) {
      const runs = job(yml, name).steps.map((s: any) => s.run).filter((r: unknown) => typeof r === "string" && r.startsWith("bun test"));
      expect(runs).toHaveLength(1);
      expect(runs[0].endsWith(` ${BAIL}`)).toBe(true);
    }
  });

  test("ci.testTimeoutMinutes raises the suite cap; a present non-positive or non-integer value is refused", () => {
    const [raised] = build({ testTimeoutMinutes: 60 }).split("\n---FILE---\n") as [string];
    expect(job(raised, "test")["timeout-minutes"]).toBe(60);
    const [raisedShards] = build({ shards: 2, testTimeoutMinutes: 45 }).split("\n---FILE---\n") as [string];
    expect(job(raisedShards, "test-shard")["timeout-minutes"]).toBe(45);
    for (const bad of [0, -5, 1.5, "60"]) {
      expect(() => build({ testTimeoutMinutes: bad })).toThrow(/ci\.testTimeoutMinutes must be a positive integer/);
    }
  });

  test("a present non-boolean ci.bailOnPullRequest is refused, not read as on", () => {
    for (const bad of ["false", 0, "no"]) {
      expect(() => build({ bailOnPullRequest: bad })).toThrow(/ci\.bailOnPullRequest must be true or false/);
    }
  });

  test("ci.bailOnPullRequest: false leaves the test step without the flag", () => {
    expect(optedOut).not.toContain("--bail");
    expect(job(optedOut, "test")["timeout-minutes"]).toBe(25);
  });

  // #5227: the generated text says what the job does, and names the setting.
  const [shardedOptedOut] = build({ shards: 2, bailOnPullRequest: false }).split("\n---FILE---\n") as [string];

  test("#5227: a sharded opt-out has no comment about --bail anywhere", () => {
    expect(shardedOptedOut).not.toContain("--bail");
    expect(shardedOptedOut).not.toContain("#5221");
    expect(job(shardedOptedOut, "test-shard").strategy["fail-fast"]).toBe(false);
  });

  test("#5227: a sharded run with the flag on still explains the --bail=1 trade", () => {
    expect(sharded).toContain("A pull_request run trades that for --bail=1 (#5221)");
  });

  test("#5227: each suite job names ci.testTimeoutMinutes beside timeout-minutes, and ci.bailOnPullRequest beside the flag", () => {
    for (const yml of [single, sharded]) {
      const lines = yml.split("\n");
      const at = lines.findIndex(l => /^\s*timeout-minutes: 25\b/.test(l));
      expect(at).toBeGreaterThan(-1);
      expect(lines[at]).toContain("ci.testTimeoutMinutes");
      const bailAt = lines.findIndex(l => l.includes(BAIL));
      expect(bailAt).toBeGreaterThan(-1);
      // The comment sits on the line above the step's `run:`, or on it.
      expect(lines.slice(Math.max(0, bailAt - 4), bailAt + 1).join("\n")).toContain("ci.bailOnPullRequest");
    }
    // A raised cap names the setting too, and the number it carries stays what the config said.
    const [raised] = build({ testTimeoutMinutes: 60 }).split("\n---FILE---\n") as [string];
    expect(raised.split("\n").find(l => /^\s*timeout-minutes: 60\b/.test(l))).toContain("ci.testTimeoutMinutes");
  });
});

/**
 * #5231 (CI plan row 7) — `ci.reviewRunner` places the `ai-review` job alone on
 * its own runner, so three model calls waiting on an API do not hold a test-pool
 * runner. Unset, the job keeps `ci.runner` and the file is byte-identical.
 */
describe("#5231: ci.reviewRunner places only the ai-review job", () => {
  const REVIEW_RUNNER = "review-hosted";
  const CI_RUNNER = "mini-linux";
  const dirs: string[] = [];

  function emit(ci: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), "rungate-review-runner-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(dir, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "review-runner-fixture", ci: { bunVersion: BUN_VERSION, ...ci } }, null, 2) + "\n"
    );
    createCiWorkflows(dir, []);
    return dir;
  }
  const read = (dir: string, name: string) => readFileSync(join(dir, ".github", "workflows", name), "utf-8");
  const reviewJobRunsOn = (dir: string) =>
    (Bun.YAML.parse(read(dir, "ai-review.yml")) as any).jobs[AI_REVIEW_JOB]["runs-on"];

  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test("the ai-review job takes ci.reviewRunner; ci.yml, gates.yml and the board files keep their own", () => {
    const dir = emit({ runner: CI_RUNNER, reviewRunner: REVIEW_RUNNER });
    expect(reviewJobRunsOn(dir)).toBe(REVIEW_RUNNER);
    for (const other of ["ci.yml", "gates.yml"]) {
      expect(read(dir, other)).toContain(`runs-on: "${CI_RUNNER}"`);
      expect(read(dir, other)).not.toContain(REVIEW_RUNNER);
    }
    expect(read(dir, "board-flow.yml")).not.toContain(REVIEW_RUNNER);
  });

  test("ci.reviewRunner unset: the ai-review job carries ci.runner", () => {
    expect(reviewJobRunsOn(emit({ runner: CI_RUNNER }))).toBe(CI_RUNNER);
  });

  test("ci.reviewRunner changes only the runs-on line of ai-review.yml", () => {
    const keyed = read(emit({ runner: CI_RUNNER, reviewRunner: REVIEW_RUNNER }), "ai-review.yml");
    const plain = read(emit({ runner: CI_RUNNER }), "ai-review.yml");
    expect(keyed).not.toBe(plain);
    const stamp = (s: string) => s.replace(/^# generated-sha: .*\n/, "");
    expect(stamp(keyed.replaceAll(`runs-on: "${REVIEW_RUNNER}"`, `runs-on: "${CI_RUNNER}"`))).toBe(stamp(plain));
  });
});
