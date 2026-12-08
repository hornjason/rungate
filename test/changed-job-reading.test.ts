/**
 * Covers CRC-C5 (CODE-REVIEW-CONVERGENCE-SPEC.md): a pull request cannot merge
 * while a CI job its own diff adds or changes is red on its head.
 *
 * The cases execute the SHIPPED step text (`buildChangedJobScript`) under bash
 * against a planted git repository: a base commit, a head commit, and the
 * `job=result` pairs the aggregate would hand it. The refusals are re-run
 * against a mutant whose exit is `0`, so a case that goes red for an unrelated
 * reason is told apart from one the exit genuinely caught.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  CHANGED_JOB_ENV,
  CHANGED_JOB_REFUSE_EXIT,
  CHANGED_JOB_WORKFLOW_PATH,
  GENERATOR_PATH_PATTERN,
  buildChangedJobScript,
  changedJobResultsValue,
} from "../lib/changed-job-reading";

setDefaultTimeout(30_000);

const ROOT = join(import.meta.dir, "..");
const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

const workflow = (jobs: Record<string, string[]>, comment = "") =>
  [
    "name: CI",
    "on:",
    "  pull_request:",
    "jobs:",
    ...Object.entries(jobs).flatMap(([name, lines]) => [
      `  # ${comment}`,
      `  ${name}:`,
      ...lines.map(l => `    ${l}`),
      "",
    ]),
  ].join("\n");

const BASE_JOBS = {
  "test-shard": ["runs-on: ubuntu", "steps:", "  - run: bun test"],
  "test-no-network": ["runs-on: ubuntu", "steps:", "  - run: unshare bun test"],
  test: ["needs: test-shard", "steps:", "  - run: echo aggregate"],
};

/** A repository with a base commit and a head commit; returns both shas. */
function plant(
  head: { jobs?: Record<string, string[]>; comment?: string; files?: Record<string, string> },
  base: Record<string, string[]> = BASE_JOBS,
) {
  const dir = mkdtempSync(join(tmpdir(), "rungate-changed-job-"));
  scratch.push(dir, dir + "-tmp");
  git(dir, "init", "-q");
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  put(CHANGED_JOB_WORKFLOW_PATH, workflow(base));
  put("README.md", "base\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const baseSha = git(dir, "rev-parse", "HEAD");
  put(CHANGED_JOB_WORKFLOW_PATH, workflow(head.jobs ?? base, head.comment ?? ""));
  for (const [p, t] of Object.entries(head.files ?? {})) put(p, t);
  put("README.md", "head\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "head");
  return { dir, base: baseSha, head: git(dir, "rev-parse", "HEAD") };
}

function run(
  script: string,
  repo: { dir: string; base: string; head: string },
  results: Record<string, string>,
  over: Record<string, string> = {},
) {
  const r = spawnSync("bash", ["-c", script], {
    cwd: repo.dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      RUNNER_TEMP: repo.dir + "-tmp",
      [CHANGED_JOB_ENV.base]: repo.base,
      [CHANGED_JOB_ENV.head]: repo.head,
      [CHANGED_JOB_ENV.workflow]: CHANGED_JOB_WORKFLOW_PATH,
      [CHANGED_JOB_ENV.self]: "test",
      [CHANGED_JOB_ENV.results]: Object.entries(results)
        .map(([k, v]) => `${k}=${v}`)
        .join(" "),
      [CHANGED_JOB_ENV.runUrl]: "https://example.invalid/runs/9",
      ...over,
    },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const REAL = buildChangedJobScript();
const MUTANT = buildChangedJobScript(0);
const ALL_GREEN = { "test-shard": "success", "test-no-network": "success" };

const CHANGED_NO_NETWORK = {
  ...BASE_JOBS,
  "test-no-network": ["runs-on: ubuntu", "steps:", "  - run: unshare bun test --shard=1"],
};

describe("CRC-C5: a job this diff added or changed must be green on its head", () => {
  test("CRC-C5: a changed job that is red refuses, names the job and the run, and the mutant does not", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    const red = { ...ALL_GREEN, "test-no-network": "failure" };
    const real = run(REAL, repo, red);
    expect(real.code).toBe(CHANGED_JOB_REFUSE_EXIT);
    expect(real.out).toContain("job 'test-no-network'");
    expect(real.out).toContain("it is red");
    expect(real.out).toContain("https://example.invalid/runs/9");
    expect(run(MUTANT, repo, red).code).toBe(0);
  });

  test("CRC-C5: a changed job that is green passes, and says it read the job", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    const real = run(REAL, repo, ALL_GREEN);
    expect(real.code).toBe(0);
    expect(real.out).toContain("job 'test-no-network' was added or changed by this diff and concluded success");
  });

  test("CRC-C5: a red job the diff did not touch does not refuse here", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    const real = run(REAL, repo, { ...ALL_GREEN, "test-shard": "failure" });
    expect(real.code).toBe(0);
    expect(real.out).not.toContain("test-shard");
  });

  test("CRC-C5: an added job is read, not only an edited one", () => {
    const repo = plant({ jobs: { ...BASE_JOBS, "new-job": ["steps:", "  - run: echo"] } });
    const real = run(REAL, repo, { ...ALL_GREEN, "new-job": "failure" });
    expect(real.code).toBe(CHANGED_JOB_REFUSE_EXIT);
    expect(real.out).toContain("job 'new-job'");
    expect(run(MUTANT, repo, { ...ALL_GREEN, "new-job": "failure" }).code).toBe(0);
  });

  test("CRC-C5: a changed job this run cannot read is UNMEASURED and holds the merge", () => {
    const repo = plant({ jobs: { ...BASE_JOBS, "new-job": ["steps:", "  - run: echo"] } });
    const real = run(REAL, repo, ALL_GREEN);
    expect(real.code).toBe(CHANGED_JOB_REFUSE_EXIT);
    expect(real.out).toContain("UNMEASURED");
    expect(real.out).toContain("cannot read it");
    expect(run(MUTANT, repo, ALL_GREEN).code).toBe(0);
  });

  test("CRC-C5: a skipped changed job is UNMEASURED, never a pass", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    const skipped = { ...ALL_GREEN, "test-no-network": "skipped" };
    const real = run(REAL, repo, skipped);
    expect(real.code).toBe(CHANGED_JOB_REFUSE_EXIT);
    expect(real.out).toContain("UNMEASURED");
    expect(run(MUTANT, repo, skipped).code).toBe(0);
  });

  test("CRC-C5: a cancelled changed job is red", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    const real = run(REAL, repo, { ...ALL_GREEN, "test-no-network": "cancelled" });
    expect(real.code).toBe(CHANGED_JOB_REFUSE_EXIT);
    expect(real.out).toContain("it is red");
  });

  test("CRC-C5: a comment-only edit does not change a job", () => {
    const repo = plant({ jobs: BASE_JOBS, comment: "reworded" });
    const real = run(REAL, repo, { ...ALL_GREEN, "test-no-network": "failure", "test-shard": "failure" });
    expect(real.code).toBe(0);
    expect(real.out).toContain("no job other than test was added or changed");
  });

  test("CRC-C5: the aggregate's own edit is not read against itself", () => {
    const repo = plant({ jobs: { ...BASE_JOBS, test: ["needs: test-shard", "steps:", "  - run: echo changed"] } });
    const real = run(REAL, repo, { ...ALL_GREEN, test: "failure" });
    expect(real.code).toBe(0);
  });

  test("CRC-C5: a change to the generator reads every job the aggregate waits on", () => {
    const repo = plant({ jobs: BASE_JOBS, files: { "lib/scaffold/steps.ts": "// edited\n" } });
    const red = { ...ALL_GREEN, "test-no-network": "failure" };
    const real = run(REAL, repo, red);
    expect(real.code).toBe(CHANGED_JOB_REFUSE_EXIT);
    expect(real.out).toContain("the generator changed");
    expect(real.out).toContain("job 'test-no-network'");
    expect(run(MUTANT, repo, red).code).toBe(0);
    // And a file outside the generator does not.
    const other = plant({ jobs: BASE_JOBS, files: { "lib/other.ts": "// edited\n" } });
    expect(run(REAL, other, red).code).toBe(0);
  });

  test("CRC-C5: a pull request base that is not in the checkout is UNMEASURED", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    const real = run(REAL, { ...repo, base: "0".repeat(40) }, ALL_GREEN);
    expect(real.code).toBe(CHANGED_JOB_REFUSE_EXIT);
    expect(real.out).toContain("UNMEASURED");
    expect(run(MUTANT, { ...repo, base: "0".repeat(40) }, ALL_GREEN).code).toBe(0);
  });

  test("CRC-C5: a head whose workflow cannot be read, or holds no job, is UNMEASURED and not a pass", () => {
    const repo = plant({ jobs: BASE_JOBS });
    // The head commit is real but names no such workflow file.
    const gone = run(REAL, repo, ALL_GREEN, { [CHANGED_JOB_ENV.workflow]: ".github/workflows/absent.yml" });
    expect(gone.code).toBe(CHANGED_JOB_REFUSE_EXIT);
    expect(gone.out).toContain("could not read any job");
    expect(run(MUTANT, repo, ALL_GREEN, { [CHANGED_JOB_ENV.workflow]: ".github/workflows/absent.yml" }).code).toBe(0);
    // A workflow that parses to zero jobs is the same reading.
    const empty = plant({ jobs: {} });
    const none = run(REAL, empty, ALL_GREEN);
    expect(none.code).toBe(CHANGED_JOB_REFUSE_EXIT);
    expect(none.out).toContain("could not read any job");
    expect(run(MUTANT, empty, ALL_GREEN).code).toBe(0);
  });

  test("CRC-C5: outside a pull request there is no diff, so it reads nothing and passes", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    const real = run(REAL, repo, { ...ALL_GREEN, "test-no-network": "failure" }, {
      [CHANGED_JOB_ENV.base]: "",
      [CHANGED_JOB_ENV.head]: "",
    });
    expect(real.code).toBe(0);
    expect(real.out).toContain("not a pull request");
  });

  // #4114: on a merge_group run the generator hands the step the queue
  // commit's base_sha and head_sha, so the step reads the same diff the queue
  // is about to merge.
  test("CRC-C5: a merge_group run whose changed job is red refuses, and the mutant does not", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    const over = { [CHANGED_JOB_ENV.event]: "merge_group" };
    const results = { ...ALL_GREEN, "test-no-network": "failure" };
    const real = run(REAL, repo, results, over);
    expect(real.code).toBe(1);
    expect(real.out).toContain("job 'test-no-network' was added or changed by this diff");
    expect(real.out).toContain("it is red");
    expect(real.out).not.toContain("not a pull request");
    expect(run(MUTANT, repo, results, over).code).toBe(0);
  });

  test("CRC-C5: a merge_group run whose changed job is green passes, and says it read the job", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    const real = run(REAL, repo, ALL_GREEN, { [CHANGED_JOB_ENV.event]: "merge_group" });
    expect(real.code).toBe(0);
    expect(real.out).toContain("job 'test-no-network' was added or changed by this diff and concluded success");
  });

  test("CRC-C5: a merge_group run with an empty head or base is UNMEASURED and refuses, never 'not a pull request'", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    for (const empty of [CHANGED_JOB_ENV.head, CHANGED_JOB_ENV.base]) {
      const over = { [CHANGED_JOB_ENV.event]: "merge_group", [empty]: "" };
      const real = run(REAL, repo, ALL_GREEN, over);
      expect(real.code).toBe(1);
      expect(real.out).toContain("UNMEASURED");
      expect(real.out).not.toContain("not a pull request");
      expect(run(MUTANT, repo, ALL_GREEN, over).code).toBe(0);
    }
  });

  test("CRC-C5: a push or a schedule with no base or head still reads nothing and passes", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    for (const event of ["push", "schedule", "workflow_dispatch", ""]) {
      const real = run(REAL, repo, { ...ALL_GREEN, "test-no-network": "failure" }, {
        [CHANGED_JOB_ENV.event]: event,
        [CHANGED_JOB_ENV.base]: "",
        [CHANGED_JOB_ENV.head]: "",
      });
      expect(real.code).toBe(0);
      expect(real.out).toContain("not a pull request");
    }
  });

  test("CRC-C5: a pull_request run is unchanged by the event name", () => {
    const repo = plant({ jobs: CHANGED_NO_NETWORK });
    const real = run(REAL, repo, { ...ALL_GREEN, "test-no-network": "failure" }, {
      [CHANGED_JOB_ENV.event]: "pull_request",
    });
    expect(real.code).toBe(1);
    expect(real.out).toContain("it is red");
  });
});

describe("CRC-C5: the refusal has one site, and what ships is what is tested", () => {
  test("CRC-C5: the shipped script exits non-zero in exactly one place, through the exported constant", () => {
    const exits = REAL.split("\n").filter(l => /^\s*exit\b/.test(l));
    expect(exits).toEqual([`  exit ${CHANGED_JOB_REFUSE_EXIT}`]);
    expect(REAL.match(/\bexit\b/g)?.length).toBe(1);
    expect(MUTANT.split("\n").filter(l => /^\s*exit\b/.test(l))).toEqual(["  exit 0"]);
  });

  test("CRC-C5: the script holds no GitHub expression, so a test can execute it", () => {
    expect(REAL).not.toContain("${{");
    expect(changedJobResultsValue(["a", "b"])).toBe("a=${{ needs.a.result }} b=${{ needs.b.result }}");
  });

  test("CRC-C5: the generator pattern names the scaffold directory", () => {
    const re = new RegExp(GENERATOR_PATH_PATTERN);
    expect(re.test("lib/scaffold/steps.ts")).toBe(true);
    expect(re.test("lib/scaffold/managed-workflow.ts")).toBe(true);
    expect(re.test("lib/changed-job-reading.ts")).toBe(true);
    expect(re.test("lib/other.ts")).toBe(false);
  });

  test("CRC-C5: this repository's committed ci.yml carries the step, the checkout and the needs it reads", () => {
    const path = join(ROOT, CHANGED_JOB_WORKFLOW_PATH);
    expect(existsSync(path)).toBe(true);
    const ci = readFileSync(path, "utf8");
    const aggregate = ci.slice(ci.indexOf("\n  test:\n"), ci.indexOf("\n  test-no-network:\n"));
    expect(aggregate).toContain("needs: [test-shard, test-no-network]");
    expect(aggregate).toContain("- name: Every job this diff added or changed passed");
    expect(aggregate).toContain(
      `${CHANGED_JOB_ENV.results}: "${changedJobResultsValue(["test-shard", "test-no-network"])}"`,
    );
    expect(aggregate).toContain("actions/checkout@");
    // #4114: the step's env names both event forms, so a merge-queue run reads
    // the queue commit and its base rather than nothing.
    expect(aggregate).toContain(
      `${CHANGED_JOB_ENV.base}: \${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}`,
    );
    expect(aggregate).toContain(
      `${CHANGED_JOB_ENV.head}: \${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}`,
    );
    expect(aggregate).toContain(`${CHANGED_JOB_ENV.event}: \${{ github.event_name }}`);
    // The shipped script is in the file as one block, byte for byte once the
    // step's indentation is removed: not line by line, where a repeated `fi`
    // is found anywhere after the last one.
    const dedented = aggregate.split("\n").map(l => l.replace(/^ {10}/, "")).join("\n");
    expect(dedented).toContain(REAL.trimEnd());
  });
});
