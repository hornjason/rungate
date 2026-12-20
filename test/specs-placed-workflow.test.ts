/**
 * Covers SC-2780 (SPEC-TO-BOARD-PIPELINE-SPEC.md): a push to main that
 * changes `specs/` runs `plan-spec` and then `plan-deps` for each opted-in
 * family, and `board-mirror` once after the families, with no command typed by
 * hand; an opted-in spec whose `board:` block or placement table cannot be
 * read turns the run red by name rather than being skipped.
 *
 * The GENERATED workflow is what is measured: scaffold writes it into a
 * throwaway consumer, and its `run:` scripts are executed with `gh` and
 * `bunx` stubbed on PATH, so the loop, the wait and the refusals are run
 * rather than read.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { ADR_ACCEPTED_WORKFLOW_FILE, mergeWorkflowIgnoredWarning } from "../lib/scaffold/adr-accepted-workflow";
import { COMPARE_FILE_CEILING, SPECS_DIR, SPECS_PATH_FILTER, specsChanged, parseArgs, render } from "../scripts/specs-changed";
import {
  SPECS_PLACED_COMMANDS,
  SPECS_PLACED_GROUP,
  SPECS_PLACED_JOB,
  SPECS_PLACED_WORKFLOW_FILE,
  WAIT_MINUTES,
} from "../lib/scaffold/specs-placed-workflow";
import { createCiWorkflows } from "../lib/scaffold/steps";
import { boardProjectRun } from "../lib/scaffold/board-project-step";
import { NO_BOARD_REFUSAL } from "../lib/scaffold/board-ready-workflow";
import { workflowCensus } from "../lib/scaffold/workflow-census";

const ROOT = join(import.meta.dir, "..");

/** Scaffold a throwaway consumer; hand back the generated specs-placed.yml. `board` is its config's board block; `actions` collects what the scaffold prints. */
function generated(board?: Record<string, unknown>, actions: string[] = []): string {
  const root = mkdtempSync(join(tmpdir(), "rg-specs-placed-"));
  try {
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" }, ...(board ? { board } : {}) }),
    );
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));
    createCiWorkflows(root, actions, { force: true });
    const path = join(root, ".github", "workflows", SPECS_PLACED_WORKFLOW_FILE);
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const YML = generated();
// biome-ignore lint: the parsed workflow is untyped YAML.
const DOC = Bun.YAML.parse(YML) as any;
// Step 0 is the refusal of an off-main hand start (#3211); the rest is the placement.
const STEPS: any[] = (DOC?.jobs?.[SPECS_PLACED_JOB]?.steps ?? []).slice(1);
const runOf = (s: any) => String(s?.run ?? "");
const stepIndex = (pattern: RegExp) => STEPS.findIndex(s => pattern.test(runOf(s)));

/**
 * Run one `run:` script under bash with stub commands on PATH. Each stub is a
 * shell script body; every call is logged to calls.log as "<name> <args>".
 */
function execute(script: string, stubs: Record<string, string>, files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rg-specs-placed-run-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const [name, body] of Object.entries(stubs)) {
      const path = join(bin, name);
      // `#!/bin/bash`, not `#!/usr/bin/env bash`: env is one more exec per
      // stub call, and the wait cases call two stubs per poll (#3168).
      writeFileSync(path, `#!/bin/bash\necho "${name} $*" >> "${join(dir, "calls.log")}"\n${body}\n`);
      chmodSync(path, 0o755);
    }
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const r = spawnSync("bash", ["-e", "-c", script], {
      cwd: dir,
      encoding: "utf-8",
      env: { PATH: `${bin}:/usr/bin:/bin`, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "77", GITHUB_SHA: "abc123", GITHUB_OUTPUT: join(dir, "out.txt"), HOME: dir, RUNNER_TEMP: dir },
    });
    const log = existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf-8").trim().split("\n") : [];
    const written = existsSync(join(dir, "out.txt")) ? readFileSync(join(dir, "out.txt"), "utf-8").trim() : "";
    return { code: r.status, out: `${r.stdout}${r.stderr}`, calls: log, dir, written };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("SC-2780: scaffold writes specs-placed.yml, and it runs on a push that changes specs", () => {
  test("SC-2780: a consumer's scaffold writes it, stamped as the harness's, with one job", () => {
    expect(YML, `scaffold wrote no ${SPECS_PLACED_WORKFLOW_FILE}`).not.toBe("");
    expect(YML).toContain("generated-sha:");
    expect(Object.keys(DOC.jobs)).toEqual([SPECS_PLACED_JOB]);
  });

  test("SC-2780: it fires on a push to main that touches specs/, and on a hand start (#3211), and on nothing else", () => {
    // Bun.YAML reads the bare `on:` key as the string "on".
    expect(DOC.on).toEqual({ push: { branches: ["main"], paths: ["specs/**"] }, workflow_dispatch: null });
  });

  test("#3211: a dispatched run is not skipped by any gate, so it runs the placement", () => {
    // biome-ignore lint: the parsed workflow is untyped YAML.
    const steps: any[] = STEPS;
    expect(YML).toContain("workflow_dispatch:");
    // Push-only file: the only `if:` any step carries is the families check, and none names an event.
    const conditions = steps.filter(x => x.if !== undefined);
    expect(conditions.length, "the families-gated steps carry an if: — zero means the reading saw nothing").toBeGreaterThan(0);
    for (const s of conditions) {
      expect(String(s.if), String(s.name ?? s.uses)).toMatch(/steps\.families\.outputs\.any == 'true'/);
      expect(String(s.if), String(s.name ?? s.uses)).not.toContain("github.event_name");
    }
    expect(YML).toContain("plan-issues --place");
  });

  test("#3211 review: a dispatch from any ref but main goes red at the first step, and is not skipped", () => {
    // biome-ignore lint: the parsed workflow is untyped YAML.
    const job: any = DOC.jobs[SPECS_PLACED_JOB];
    expect(job.if, "a job-level if: skips the job, and a skipped job reads green").toBeUndefined();
    const first = job.steps[0];
    expect(String(first.if)).toContain("github.event_name == 'workflow_dispatch'");
    expect(String(first.if)).toContain("github.ref != 'refs/heads/main'");
    expect(String(first.run)).toContain("exit 1");
  });

  test("#3211 review: an off-main dispatch has its own concurrency group, a main run keeps the shared one", () => {
    const group = String(DOC.concurrency.group);
    expect(group).toContain(SPECS_PLACED_GROUP);
    expect(group).toContain("github.ref != 'refs/heads/main'");
    expect(group).toContain("format('-{0}', github.ref)");
  });

  test("SC-2780: it calls the published CLI, and every command it calls is registered", () => {
    expect(YML, "a consumer has node_modules/rungate, not scripts/").not.toContain("bun scripts/");
    expect(YML, "a consumer has no ./lib to import at run time").not.toContain("./lib/");
    for (const cmd of SPECS_PLACED_COMMANDS) {
      expect(YML).toMatch(new RegExp(`bunx rungate@\\S+ ${cmd} `));
      expect(cmd in CLI_COMMANDS, `the workflow calls ${cmd}, which the CLI does not register`).toBe(true);
    }
  });

  test("SC-2780: families, then plan-spec, then placement, then plan-deps, then board-mirror once", () => {
    const order = [
      stepIndex(/plan-issues --families/),
      stepIndex(/ plan-spec /),
      stepIndex(/plan-issues --place/),
      stepIndex(/ plan-deps /),
      stepIndex(/board-mirror --queue-label/),
      stepIndex(/board-mirror --project/),
    ];
    expect(order.every(i => i >= 0), `a step is missing: ${order}`).toBe(true);
    expect([...order].sort((a, b) => a - b), "the steps are out of order").toEqual(order);
    // ADR-019 Decision 2: issues are placed BEFORE the links are derived.
    expect(stepIndex(/plan-issues --place/)).toBeLessThan(stepIndex(/ plan-deps /));
    expect(STEPS.filter(s => /board-mirror --project/.test(runOf(s))).length, "board-mirror's board write runs once").toBe(1);
  });

  test("SC-2780: a later step never depends on an earlier one succeeding, except placement on milestones", () => {
    const ifOf = (pattern: RegExp) => String(STEPS[stepIndex(pattern)]?.if ?? "");
    for (const p of [/ plan-deps /, /board-mirror --queue-label/, /board-mirror --project/]) expect(ifOf(p), String(p)).toContain("!cancelled()");
    // Placement needs the milestones plan-spec makes, so it keeps the implicit success().
    expect(ifOf(/plan-issues --place/)).not.toContain("!cancelled()");
  });

  test("SC-2780: the board token reaches only the board step", () => {
    const holders = STEPS.filter(s => JSON.stringify(s.env ?? {}).includes("RUNGATE_PROJECT_TOKEN"));
    expect(holders.map(runOf).every(r => r.includes("board-mirror --project"))).toBe(true);
    expect(holders.length).toBe(1);
  });

  test("this repository's copy is the generated one, untouched", () => {
    const row = workflowCensus(ROOT).files.find(f => f.name === SPECS_PLACED_WORKFLOW_FILE);
    expect(row?.status, row?.detail).toBe("generated-and-unchanged");
  });
});

describe("SC-2780: an opted-in spec that cannot be read turns the run red by name", () => {
  const families = runOf(STEPS[stepIndex(/plan-issues --families/)]);

  test("SC-2780: a --families refusal fails the step and writes no family list", () => {
    const r = execute(families, { bunx: 'echo "plan-issues --families: UNMEASURED — specs/ODD.md: its board: declaration cannot be read" >&2; exit 1' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("specs/ODD.md");
    expect(families, "a refusal swallowed by || true would read as no family").not.toContain("|| true");
  });

  test("SC-2780: one family's refusal does not stop the next, and the step exits red naming it", () => {
    const loop = runOf(STEPS[stepIndex(/ plan-spec /)]);
    // The stub READS stdin: a loop that fed the families on stdin would lose
    // every family after the first to it.
    const r = execute(loop, { bunx: 'cat > /dev/null; case "$*" in *"--prefix Broken"*) exit 1;; esac; exit 0' }, {
      "families.tsv": "Broken\tspecs/BROKEN.md\nEngine\tspecs/ENGINE.md\n",
    });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("[Broken]");
    expect(r.out).not.toContain("[Engine]");
    expect(r.calls.filter(c => c.includes("plan-spec")).length, r.calls.join("\n")).toBe(2);
    expect(r.calls.some(c => c.includes('plan-spec specs/ENGINE.md --repo o/r --prefix Engine --write'))).toBe(true);
  });

  test("SC-2780: plan-deps runs per family, with the family's own prefix", () => {
    const loop = runOf(STEPS[stepIndex(/ plan-deps /)]);
    const r = execute(loop, { bunx: "cat > /dev/null; exit 0" }, { "families.tsv": "Convergence\tspecs/C.md\nEngine\tspecs/E.md\n" });
    expect(r.code, r.out).toBe(0);
    expect(r.calls.map(c => c.replace(/^bunx rungate@\S+ /, ""))).toStrictEqual([
      "plan-deps --repo o/r --milestone-prefix Convergence --write",
      "plan-deps --repo o/r --milestone-prefix Engine --write",
    ]);
  });
});

describe("SC-2780: it never writes while an earlier ADR placement is running", () => {
  const wait = runOf(STEPS[0]);
  /** A `gh` stub: the run's own created_at, then the runs list from a file that the test rewrites. */
  // The poll counter is read with the `read` builtin: `$(cat polls)` forked
  // and exec'd once per poll, 90 times in the case that never finishes (#3168).
  // A poll is five reads, one per unfinished status (#5023), so the counter
  // moves on the poll's first read (`status=requested`) and the other four of
  // that poll reuse it. Every status answers the same list; the step dedupes.
  const gh = (lists: string[]) =>
    [
      'case "$*" in',
      '  *"actions/runs/77"*) echo "2026-11-17T12:00:00Z";;',
      "  *) n=0; [ -f polls ] && read -r n < polls;",
      '     case "$*" in *status=requested*) n=$((n+1)); echo $n > polls;; esac',
      ...lists.map((l, i) => `     [ $n -eq ${i + 1} ] && { echo "${l}"; exit 0; };`),
      `     echo "${lists[lists.length - 1]}";;`,
      "esac",
    ].join("\n");
  /**
   * A clock the step reads through `date +%s` (#5023): it starts at 0 and each
   * read moves it `step` seconds on, so a deadline is tested by a number, never
   * by waiting. A `gh` stub may also move it, to model a slow read.
   */
  const clock = (step: number) =>
    ['t=0; [ -f clock ] && read -r t < clock;', 'echo $t;', `echo $((t+${step})) > clock`].join(" ");
  /**
   * A `sleep` stub that ends the step at its first wait, with an exit code
   * nothing else in the step produces (#3168). The cases that ask WHICH run
   * holds the step stop there: with a fixed runs list, every later poll repeats
   * poll 1 exactly. Only the cases that never finish wait to the deadline,
   * and it is the one that proves the step keeps waiting and then goes red.
   */
  const HELD = 42;
  const stopAtFirstWait = `exit ${HELD}`;

  test("the wait is the first step, before the checkout and before any bunx", () => {
    expect(STEPS[0]?.name).toContain("Wait");
    expect(wait).toContain(`actions/workflows/${ADR_ACCEPTED_WORKFLOW_FILE}/runs`);
    expect(STEPS.findIndex(s => String(s.uses ?? "").startsWith("actions/checkout"))).toBeGreaterThan(0);
  });

  test("no earlier unfinished ADR run: it goes ahead at once", () => {
    const r = execute(wait, { gh: gh([""]), sleep: "exit 0" });
    expect(r.code, r.out).toBe(0);
    expect(r.calls.filter(c => c.startsWith("sleep"))).toStrictEqual([]);
  });

  test("an earlier ADR run still going: it waits, then goes ahead when it finishes", () => {
    const r = execute(wait, { gh: gh(["4242", "4242", ""]), sleep: "exit 0" });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("Waiting for adr-accepted.yml run(s) 4242");
    expect(r.calls.filter(c => c.startsWith("sleep")).length).toBe(2);
  });

  test("#5023: an ADR run that never finishes: red at the deadline, naming the elapsed minutes and the held runner", () => {
    // The clock moves 5 minutes a read of it: the step reads it once at the
    // start and once per poll, so the deadline falls at the sixth poll.
    const r = execute(wait, { gh: gh(["4242"]), sleep: "exit 0", date: clock(300) });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("still unfinished after 30 minutes");
    // Five reads each answer run 4242; the step names it once.
    expect(r.out).toContain("run(s) 4242 are still unfinished");
    expect(r.out).toContain("wrote nothing");
    expect(r.out).toContain("held a runner");
    expect(r.calls.filter(c => c.startsWith("sleep")).length).toBe(5);
    expect(WAIT_MINUTES).toBe(30);
  });

  test("#5023: a slow read does not stretch the wait: the deadline is a clock, not a poll count", () => {
    // Each run-list read costs 10 minutes (aCC's whole-history read cost minutes
    // a poll). A poll is five reads, so the first poll alone is 50 minutes
    // and the step ends there, naming the real elapsed minutes, not "30".
    const slowGh = [
      'case "$*" in',
      '  *"actions/runs/77"*) echo "2026-11-17T12:00:00Z";;',
      '  *) t=0; [ -f clock ] && read -r t < clock; echo $((t+600)) > clock; echo 4242;;',
      "esac",
    ].join("\n");
    const r = execute(wait, { gh: slowGh, sleep: "exit 0", date: 't=0; [ -f clock ] && read -r t < clock; echo $t' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("still unfinished after 50 minutes");
    expect(r.calls.filter(c => c.startsWith("sleep"))).toStrictEqual([]);
    expect(r.calls.filter(c => c.startsWith("gh api") && c.includes("/runs?")).length).toBe(5);
  });

  test("#5023: each poll reads only unfinished runs, one status at a time, never the whole history", () => {
    const r = execute(wait, { gh: gh([""]), sleep: "exit 0" });
    expect(r.code, r.out).toBe(0);
    const reads = r.calls.filter(c => c.includes(`workflows/${ADR_ACCEPTED_WORKFLOW_FILE}/runs`));
    const statuses = reads.map(c => /status=(\w+)/.exec(c)?.[1]);
    expect(statuses.sort()).toStrictEqual(["in_progress", "pending", "queued", "requested", "waiting"]);
    // Every read carries a filter, so none walks the history. A filtered read may page.
    for (const c of reads) expect(c).toMatch(/runs\?status=\w+&per_page=100/);
  });

  test("#5023: the sleep never carries the step past its deadline", () => {
    // 1,790 s in, a 20 s sleep would end at 1,810: the step sleeps the 10 s left.
    const r = execute(wait, { gh: gh(["4242"]), sleep: "exit 0", date: 't=0; [ -f clock ] && read -r t < clock; echo $t; echo $((t+1790)) > clock' });
    expect(r.code).not.toBe(0);
    expect(r.calls.filter(c => c.startsWith("sleep"))).toStrictEqual(["sleep 10"]);
  });

  test("the query waits only on runs created BEFORE this one, so the two workflows cannot wait on each other", () => {
    // The stub runs the step's own --jq expression through jq over a runs
    // list, so the filter is executed, not read. A later unfinished run and an
    // earlier finished one must not hold it; an earlier unfinished one must.
    const runs = (list: { id: number; status: string; created_at: string }[]) => JSON.stringify({ workflow_runs: list });
    const jqGh = [
      'expr=""; for a in "$@"; do [ "$prev" = "--jq" ] && expr="$a"; prev="$a"; done',
      'case "$*" in',
      '  *"actions/runs/77"*) echo "2026-11-17T12:00:00Z";;',
      '  *) jq -r "$expr" < runs.json;;',
      "esac",
    ].join("\n");
    expect(spawnSync("jq", ["--version"]).status, "jq must be on PATH: without it this case measures nothing").toBe(0);
    const later = execute(wait, { gh: jqGh, sleep: stopAtFirstWait }, {
      "runs.json": runs([
        { id: 1, status: "in_progress", created_at: "2026-11-17T12:05:00Z" },
        { id: 2, status: "completed", created_at: "2026-11-17T11:00:00Z" },
      ]),
    });
    expect(later.code, later.out).toBe(0);
    expect(later.calls.filter(c => c.startsWith("sleep"))).toStrictEqual([]);
    const earlier = execute(wait, { gh: jqGh, sleep: stopAtFirstWait }, {
      "runs.json": runs([{ id: 9, status: "queued", created_at: "2026-11-17T11:59:00Z" }]),
    });
    expect(earlier.code, `it did not reach the wait: ${earlier.out}`).toBe(HELD);
    expect(earlier.out).toContain("run(s) 9");
    // Main ran all 90 polls: 5,003 ms at the 0.8.51 census, 3.3-3.8 s at
    // 1-min load 4-8. Stopped at the first wait: 0.6-0.7 s at load 4-10.
    // 10 s is 2x main's slowest (#3168).
  }, 10_000);

  test("#2464: an unfinished ADR run from this push holds it even when created in the same second", () => {
    // Measured in a consumer on 0.8.35: adr-accepted and specs-placed were
    // created at the same second by one merge, the strict `<` let
    // specs-placed go ahead, and `plan-issues --place` ran before the ADR's
    // issues existed. The run's own push is matched by commit, which cannot
    // tie on a timestamp.
    const runs = (list: { id: number; status: string; created_at: string; head_sha: string }[]) =>
      JSON.stringify({ workflow_runs: list });
    const jqGh = [
      'expr=""; for a in "$@"; do [ "$prev" = "--jq" ] && expr="$a"; prev="$a"; done',
      'case "$*" in',
      '  *"actions/runs/77"*) echo "2026-11-17T12:00:00Z";;',
      '  *) jq -r "$expr" < runs.json;;',
      "esac",
    ].join("\n");
    expect(spawnSync("jq", ["--version"]).status, "jq must be on PATH: without it this case measures nothing").toBe(0);
    const samePush = execute(wait, { gh: jqGh, sleep: stopAtFirstWait }, {
      "runs.json": runs([{ id: 5, status: "in_progress", created_at: "2026-11-17T12:00:00Z", head_sha: "abc123" }]),
    });
    expect(samePush.code, `a same-second run from this push did not hold it: ${samePush.out}`).toBe(HELD);
    expect(samePush.out).toContain("run(s) 5");
    // The control: the same second, another push's commit. Not this run's
    // placement to wait for, and adr-accepted never waits back either way.
    const otherPush = execute(wait, { gh: jqGh, sleep: stopAtFirstWait }, {
      "runs.json": runs([{ id: 6, status: "in_progress", created_at: "2026-11-17T12:00:00Z", head_sha: "def456" }]),
    });
    expect(otherPush.code, otherPush.out).toBe(0);
    expect(otherPush.calls.filter(c => c.startsWith("sleep"))).toStrictEqual([]);
    // Main ran all 90 polls: 3.1-3.9 s at 1-min load 4-8. Stopped at the
    // first wait: 0.5-0.7 s at load 4-10. 10 s, as the case above (#3168).
  }, 10_000);

  // #2528: this case runs the wait step over a 100-run page through stubbed gh
  // and jq. Running all 90 polls it took 4.26s on a quiet laptop, timed out
  // under bun's 5s default under load, and failed stage F's retro command at a
  // release's step 2b, so it got a 60 s budget. Stopped at the first wait it
  // runs 0.35-0.61 s at 1-min load 4-10 (main: 3.4-4.2 s at load 4-8), and
  // 10 s, as the cases above, still leaves a wide margin (#3168).
  test("an earlier unfinished run past the first page of runs still holds it", () => {
    // The list endpoint is newest-first, 100 a page. The stub serves page 2
    // only when the step asks for every page, so a single-page query never
    // sees run 9 and goes ahead beside it (review thread on #2322).
    const page = (list: { id: number; status: string; created_at: string }[]) => JSON.stringify({ workflow_runs: list });
    const newer = Array.from({ length: 100 }, (_, i) => ({
      id: 1000 + i,
      status: "completed",
      created_at: `2026-11-17T11:${String(59 - (i % 60)).padStart(2, "0")}:30Z`,
    }));
    const pagedGh = [
      'expr=""; pag=0; for a in "$@"; do [ "$prev" = "--jq" ] && expr="$a"; [ "$a" = "--paginate" ] && pag=1; prev="$a"; done',
      'case "$*" in',
      '  *"actions/runs/77"*) echo "2026-11-17T12:00:00Z";;',
      '  *) jq -r "$expr" < page1.json; if [ $pag -eq 1 ]; then jq -r "$expr" < page2.json; fi;;',
      "esac",
    ].join("\n");
    const files = {
      "page1.json": page(newer),
      "page2.json": page([{ id: 9, status: "queued", created_at: "2026-11-17T10:00:00Z" }]),
    };
    const r = execute(wait, { gh: pagedGh, sleep: stopAtFirstWait }, files);
    expect(r.code, `it did not reach the wait: ${r.out}`).toBe(HELD);
    expect(r.out).toContain("Waiting for adr-accepted.yml run(s) 9 to finish");
    expect(r.out).not.toContain("going ahead");
  }, 10_000);

  test("a runs list it cannot read is red, never a go-ahead", () => {
    const failing = ['case "$*" in', '  *"actions/runs/77"*) echo "2026-11-17T12:00:00Z";;', "  *) exit 1;;", "esac"].join("\n");
    const r = execute(wait, { gh: failing, sleep: "exit 0" });
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain("going ahead");
  });

  test("its own concurrency group, never adr-accepted's, and permission to list runs", () => {
    expect(DOC.concurrency["cancel-in-progress"]).toBe(false);
    expect(String(DOC.concurrency.group).startsWith(SPECS_PLACED_GROUP)).toBe(true);
    expect(SPECS_PLACED_GROUP).not.toBe("adr-accepted");
    expect(DOC.permissions).toEqual({ contents: "read", issues: "write", actions: "read" });
  });
});

describe("a repository with no board: the Criteria step warns and passes instead of failing every specs push", () => {
  const step = STEPS.find(s => s.name === "Criteria column on the board");
  const run = runOf(step);
  const noBoard = 'case "$*" in *board-id*) echo "UNMEASURED: no board — set board.id in the rungate config under /x. Nothing was printed." >&2; exit 2;; esac; exit 0';

  test("the snippet makes no scratch file of its own, and reads the refusal from NO_BOARD_REFUSAL (review of #2355)", () => {
    const snippet = boardProjectRun("bunx rungate@0.0.0", "T", "true");
    expect(snippet).not.toContain("mktemp");
    expect(snippet).toContain('"$RUNNER_TEMP/board-id.stderr"');
    expect(snippet).toContain(`grep -q '^${NO_BOARD_REFUSAL}'`);
  });

  test("no variable and no board.id: a warning naming UNMEASURED, exit 0, and nothing written", () => {
    expect(run, "the Criteria step is missing").not.toBe("");
    const r = execute(run, { bunx: noBoard });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("::warning title=Criteria column::UNMEASURED — no board is configured");
    expect(r.calls.map(c => c.replace(/^bunx rungate@\S+ /, ""))).toStrictEqual(["board-id"]);
  });

  test("no variable, board.id set: the board-id answer is the board written", () => {
    const r = execute(run, { bunx: 'case "$*" in *board-id*) echo PVT_from_config;; esac; exit 0' });
    expect(r.code, r.out).toBe(0);
    expect(r.calls.map(c => c.replace(/^bunx rungate@\S+ /, ""))).toStrictEqual(["board-id", "board-mirror --project PVT_from_config --write"]);
  });

  test("the variable set: it wins, and board-id is never asked", () => {
    const r = execute(`PROJECT_ID=PVT_from_var\n${run}`, { bunx: noBoard });
    expect(r.code, r.out).toBe(0);
    expect(r.calls.map(c => c.replace(/^bunx rungate@\S+ /, ""))).toStrictEqual(["board-mirror --project PVT_from_var --write"]);
  });

  test("board-id refusing for any other reason stays red: only the no-board wording is a warning", () => {
    const r = execute(run, { bunx: 'case "$*" in *board-id*) echo "UNMEASURED: unknown argument \\"--x\\"." >&2; exit 2;; esac; exit 0' });
    expect(r.code).toBe(2);
    expect(r.out).not.toContain("::warning");
    expect(r.calls.map(c => c.replace(/^bunx rungate@\S+ /, ""))).toStrictEqual(["board-id"]);
  });
});

/**
 * #2862: with `board.mergeWorkflow` set, a merge that workflow makes with
 * GITHUB_TOKEN starts no push run, so specs-placed.yml runs on its
 * `workflow_run` too: ADR-022's reasoning, applied to the second workflow it
 * covers. The failure matrix, written before the build: no earlier run, an
 * earlier ADR placement still running, a merge-workflow run that merged
 * nothing, and a name the config gets wrong.
 */
describe("#2862: a merge made by automation runs specs-placed.yml too", () => {
  const MERGED = generated({ mergeWorkflow: "Approve on green" });
  // biome-ignore lint: the parsed workflow is untyped YAML.
  const doc = Bun.YAML.parse(MERGED) as any;
  // biome-ignore lint: the parsed workflow is untyped YAML.
  const steps: any[] = (doc?.jobs?.[SPECS_PLACED_JOB]?.steps ?? []).slice(1);

  /**
   * Run the gate step's own script with a stub `gh`; hand back what it wrote
   * to GITHUB_OUTPUT. It answers one question: has main moved since this
   * workflow last succeeded (#2842). Whether specs/ changed is `specs-changed`'s.
   */
  function gate(main: string, last: string): string {
    const dir = mkdtempSync(join(tmpdir(), "rg-specs-placed-gate-"));
    try {
      writeFileSync(join(dir, "gh"), `#!/bin/bash\ncase "$*" in *commits/*) echo ${JSON.stringify(main)} ;; *runs*) echo ${JSON.stringify(last)} ;; esac\n`);
      chmodSync(join(dir, "gh"), 0o755);
      const out = join(dir, "out.txt");
      writeFileSync(out, "");
      spawnSync("bash", ["-e", "-c", runOf(steps[0])], {
        encoding: "utf-8",
        env: { PATH: `${dir}:/usr/bin:/bin`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "o/r", GITHUB_REF_NAME: "main" },
      });
      return readFileSync(out, "utf-8").trim().split("\n").join(" ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The `specs` step's own script, run with a stub `bunx` that prints `verdict` (or fails, when null). */
  function specsStep(verdict: string | null) {
    const step = steps.find(s => s.id === "specs");
    return execute(runOf(step), { bunx: verdict === null ? "exit 1" : `echo ${JSON.stringify(verdict)}` });
  }

  test("unset: the file is today's push-only one, byte for byte", () => {
    expect(generated({ mergeWorkflow: null })).toBe(YML);
    expect(YML).not.toContain("workflow_run:");
  });

  test("#3211: with the merge trigger set, a dispatch skips the merge gate and the specs question, and runs everything", () => {
    expect(doc.on).toHaveProperty("workflow_dispatch");
    // Both questions are asked only of a workflow_run, and every later step runs unless one answered `false`,
    // so on a dispatch neither step runs and neither writes `go=false`.
    expect(String(steps.find(s => s.id === "merged").if)).toBe("${{ github.event_name == 'workflow_run' }}");
    expect(String(steps.find(s => s.id === "specs").if)).toContain("github.event_name == 'workflow_run'");
    for (const s of steps.filter(x => /Wait for an earlier|Which specs are on the board/.test(`${x.name}`))) {
      expect(String(s.if)).toContain("!= 'false'");
    }
    // No step but the two questions may name an event at all, in any position.
    for (const s of steps.filter(x => x.id !== "merged" && x.id !== "specs" && x.if !== undefined)) {
      expect(String(s.if), String(s.name ?? s.uses)).not.toContain("event_name");
    }
  });

  test("set: a workflow_run trigger on that workflow's completion, beside the unchanged push trigger", () => {
    expect(doc.on.workflow_run).toEqual({ workflows: ["Approve on green"], types: ["completed"] });
    expect(doc.on.push).toEqual(DOC.on.push);
  });

  test("a merge-workflow run that merged nothing: a gate decides first, and every step after it is skipped", () => {
    expect(steps[0].id).toBe("merged");
    expect(String(steps[0].if)).toContain("github.event_name == 'workflow_run'");
    expect(runOf(steps[0])).toContain(`actions/workflows/${SPECS_PLACED_WORKFLOW_FILE}/runs?status=success`);
    // the wait, the checkout and the families read sit behind the gate AND the specs question;
    // every later step already hangs off the families read
    // The one checkout is the early one: setup-bun reads .bun-version, so the checkout precedes it
    // and the specs question (review finding on #3383); it hangs off the gate alone.
    const checkouts = steps.filter(s => /actions\/checkout/.test(String(s.uses)));
    expect(checkouts).toHaveLength(1);
    expect(String(checkouts[0].if)).toContain("steps.merged.outputs.go != 'false'");
    expect(steps.indexOf(checkouts[0])).toBeLessThan(steps.findIndex(s => /setup-bun/.test(String(s.uses))));
    const behind = steps.slice(1).filter(s => /Wait for an earlier|Which specs are on the board/.test(`${s.name} ${s.uses}`));
    expect(behind).toHaveLength(2);
    for (const s of behind) {
      expect(String(s.if), String(s.name ?? s.uses)).toContain("steps.merged.outputs.go != 'false'");
      expect(String(s.if), String(s.name ?? s.uses)).toContain("steps.specs.outputs.go != 'false'");
    }
    for (const s of steps.filter(x => x.name && /Milestones from|Each open issue|Phase-order|Queue label|Criteria column/.test(x.name))) {
      expect(String(s.if), String(s.name)).toMatch(/steps\.families\.outputs\.any == 'true'/);
    }
    expect(gate("abc", "abc")).toBe("main=abc last=abc go=false");
  });

  test("no earlier successful run, or main moved since it: the gate goes ahead, and hands the two heads to the command", () => {
    expect(gate("abc", "")).toBe("main=abc last= go=true");
    expect(gate("abc", "def")).toBe("main=abc last=def go=true");
  });

  test("an earlier ADR placement still running: the wait runs on a merge-triggered run, and is the push run's wait", () => {
    // the same script, so the push cases above (#2464's same-second race
    // included) are this run's cases too
    const wait = steps.find(s => /Wait for an earlier/.test(String(s.name)));
    expect(runOf(wait)).toBe(runOf(STEPS[0]));
    expect(runOf(wait)).toContain(ADR_ACCEPTED_WORKFLOW_FILE);
    expect(String(wait.if)).not.toContain("event_name");
  });

  test("#2877: whether specs/ changed is the registered command's, run after the gate and before anything that writes", () => {
    const at = steps.findIndex(s => s.id === "specs");
    expect(at).toBeGreaterThan(0);
    expect("specs-changed" in CLI_COMMANDS, "the workflow calls a command the CLI does not register").toBe(true);
    expect(runOf(steps[at])).toMatch(/bunx rungate@\S+ specs-changed --last "\$LAST" --main "\$MAIN" --repo "\$GITHUB_REPOSITORY"/);
    expect(runOf(steps[0]), "the gate no longer reads the compare API: the command does").not.toContain("compare/");
    // heads come through env, never spliced into the script
    expect(steps[at].env).toEqual({ GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}", LAST: "${{ steps.merged.outputs.last }}", MAIN: "${{ steps.merged.outputs.main }}" });
    expect(runOf(steps[at])).not.toContain("${{");
    // bun is set up once, before the command; the package is fetched by a step that holds no token
    expect(steps.filter(s => String(s.uses ?? "").includes("setup-bun"))).toHaveLength(1);
    const bun = steps.findIndex(s => String(s.uses ?? "").includes("setup-bun"));
    const fetch = steps.findIndex(s => runOf(s).trim().endsWith("--version"));
    expect(bun).toBeLessThan(fetch);
    expect(fetch).toBeLessThan(at);
    expect(JSON.stringify(steps[fetch].env ?? {})).not.toContain("secrets.");
    // CONTROL: the push-only file has neither the command nor the question
    expect(YML).not.toContain("specs-changed");
    expect(STEPS.some(s => s.id === "specs")).toBe(false);
  });

  test("#2877: only `skip` ends the run; go, UNMEASURED, and a command that did not run all run the placement", () => {
    expect(specsStep("skip: nothing under specs/ changed (2 file(s) listed)").written).toBe("go=false");
    expect(specsStep("go: specs/A.md changed").written).toBe("go=true");
    expect(specsStep("UNMEASURED: 300 or more files changed").written).toBe("go=true");
    expect(specsStep(null).written, "bunx failing is not 'nothing changed'").toBe("go=true");
    expect(specsStep("").written, "an empty answer is not 'nothing changed'").toBe("go=true");
  });

  test("#2877: the push trigger's path filter and the command's reading are one constant", () => {
    expect(DOC.on.push.paths).toEqual([SPECS_PATH_FILTER]);
    expect(SPECS_PATH_FILTER).toBe(`${SPECS_DIR}**`);
    expect(readFileSync(join(ROOT, "lib", "scaffold", "specs-placed-workflow.ts"), "utf-8"), "a second copy of the filter").not.toMatch(/"specs\/\*\*"/);
  });

  test("#2872 review: a board.mergeWorkflow that is not a string, or is blank, writes no trigger, and the scaffold says why", () => {
    for (const value of [["Approve on green"], 7, true, "", "   "]) {
      const actions: string[] = [];
      expect(generated({ mergeWorkflow: value }, actions), JSON.stringify(value)).toBe(YML);
      expect(actions.filter(a => a.includes("board.mergeWorkflow"))).toEqual([mergeWorkflowIgnoredWarning(JSON.stringify(value))]);
    }
    // CONTROL: absent, null and a string are not this warning
    for (const board of [{}, { mergeWorkflow: null }, { mergeWorkflow: "Approve on green" }]) {
      const actions: string[] = [];
      generated(board, actions);
      expect(actions.some(a => a.includes("names no workflow")), JSON.stringify(board)).toBe(false);
    }
  });

  test("a name the config gets wrong: no trigger is written, and every run says so", () => {
    const bad = generated({ mergeWorkflow: "Approve\non green" });
    expect(bad).not.toContain("workflow_run:");
    expect(bad).toContain("Merge workflow trigger UNMEASURED");
  });
});

/**
 * #2877: whether specs/ changed is a command, so its cases run on fixture
 * compare-API responses rather than through a stubbed `gh` and a shell string.
 * These are the rows #2872's gate cases covered, each with the verdict it must
 * print, and the three the shell could only reach by accident: a page walk, a
 * reply with no file list, and a bad command line.
 */
describe("#2877: rungate specs-changed reads the compare API and prints go, skip or UNMEASURED", () => {
  const LAST = "a".repeat(40);
  const MAIN = "b".repeat(40);
  type File = { filename: string; previous_filename?: string };
  const lib = (n: number, from = 0): File[] => Array.from({ length: n }, (_, i) => ({ filename: `lib/f${from + i}.ts` }));

  /** A request double serving `files` 100 to a page, as the compare API does; null is a call that fails. */
  function serve(files: File[] | null, calls: Record<string, unknown>[] = []) {
    return async (route: string, params: Record<string, unknown>) => {
      calls.push({ route, ...params });
      if (files === null) throw Object.assign(new Error("Server Error"), { status: 500 });
      const page = Number(params.page);
      return { data: { files: files.slice((page - 1) * 100, page * 100) } };
    };
  }
  const run = async (files: File[] | null, last = LAST, main = MAIN) => (await specsChanged(serve(files), "o/r", last, main));

  test("main not moved: skip, and the API is never asked", async () => {
    const calls: Record<string, unknown>[] = [];
    const v = await specsChanged(serve([{ filename: "specs/A.md" }], calls), "o/r", MAIN, MAIN);
    expect(v.verdict).toBe("skip");
    expect(v.reason).toContain("main has not moved");
    expect(calls).toEqual([]);
  });

  test("no spec changed: skip. A spec changed: go, naming the file", async () => {
    expect((await run([...lib(2), { filename: "README.md" }])).verdict).toBe("skip");
    const v = await run([...lib(1), { filename: "specs/B.md" }]);
    expect(v).toEqual({ verdict: "go", reason: "specs/B.md changed" });
  });

  test("a rename out of specs/ changed specs/; a rename that never touched it did not", async () => {
    const out = await run([{ filename: "docs/FOO.md", previous_filename: "specs/FOO.md" }]);
    expect(out.verdict).toBe("go");
    expect(out.reason).toContain("specs/FOO.md");
    // CONTROL: the same shape, off a path that is not specs/
    expect((await run([{ filename: "docs/FOO.md", previous_filename: "lib/FOO.md" }])).verdict).toBe("skip");
    // a directory that only starts with the same letters is not specs/
    expect((await run([{ filename: "specsheet/A.md" }, { filename: "docs/specs/A.md" }])).verdict).toBe("skip");
  });

  test("a listing larger than a pipe's buffer still sees the spec change, wherever it sits in it", async () => {
    const long = Array.from({ length: 98 }, (_, i) => ({ filename: `lib/${"d".repeat(240)}/f${i}.ts` }));
    expect(JSON.stringify(long).length).toBeGreaterThan(20_000);
    expect((await run([{ filename: "specs/A.md" }, ...long])).verdict).toBe("go");
    expect((await run([...long, { filename: "specs/A.md" }])).verdict).toBe("go");
    // CONTROL: the same listing with no spec skips
    expect((await run([{ filename: "lib/A.md" }, ...long])).verdict).toBe("skip");
  });

  test("the 300-file ceiling is UNMEASURED, and 299 files are not", async () => {
    expect(COMPARE_FILE_CEILING).toBe(300);
    const at = await run(lib(300));
    expect(at.verdict).toBe("UNMEASURED");
    expect(at.reason).toContain("300 or more");
    expect((await run(lib(299))).verdict).toBe("skip");
    // a rename is one file with two paths, not two files
    expect((await run(lib(299).map(f => ({ ...f, previous_filename: `old/${f.filename}` })))).verdict).toBe("skip");
    // the walk reads pages until it is sure, and does not read past the ceiling
    const calls: Record<string, unknown>[] = [];
    await specsChanged(serve(lib(450), calls), "o/r", LAST, MAIN);
    expect(calls.map(c => c.page)).toEqual([1, 2, 3]);
    expect(calls[0]).toMatchObject({ route: "GET /repos/{owner}/{repo}/compare/{basehead}", basehead: `${LAST}...${MAIN}`, per_page: 100 });
  });

  test("an unreadable compare, a reply with no file list, and a head that is not known are UNMEASURED, each saying why", async () => {
    const failed = await run(null);
    expect(failed.verdict).toBe("UNMEASURED");
    expect(failed.reason).toContain("500");
    const none = await specsChanged(async () => ({ data: {} }), "o/r", LAST, MAIN);
    expect(none).toMatchObject({ verdict: "UNMEASURED" });
    expect(none.reason).toContain("no files array");
    expect((await run([{ filename: "specs/A.md" }], "")).reason).toContain("no earlier successful run");
    expect((await run([{ filename: "specs/A.md" }], LAST, "")).reason).toContain("could not be read");
  });

  test("a server that answers a full page forever is stopped at the ceiling, not read forever", async () => {
    const v = await specsChanged(async () => ({ data: { files: lib(100) } }), "o/r", LAST, MAIN);
    expect(v.verdict).toBe("UNMEASURED");
    expect(v.reason).toContain("300 or more");
  });

  test("the reading is one line whose first word the workflow reads, and a bad command line exits 2 rather than printing a reading", () => {
    expect(render({ verdict: "skip", reason: "a\nb" })).toBe("skip: a b");
    expect(parseArgs(["--last", LAST, "--main", MAIN, "--repo", "o/r"], {})).toEqual({ last: LAST, main: MAIN, repo: "o/r" });
    // the gate passes empty heads when it could not read them: a reading, not a usage error
    expect(parseArgs(["--last", "", "--main", "", "--repo", "o/r"], {})).toEqual({ last: "", main: "", repo: "o/r" });
    for (const argv of [[], ["--last", LAST], ["--last", "abc", "--main", MAIN, "--repo", "o/r"], ["--last", LAST, "--main", MAIN], ["--last", LAST, "--main", MAIN, "--repo", "o/r", "--x"]]) {
      expect(typeof parseArgs(argv, {}), JSON.stringify(argv)).toBe("string");
    }
    const r = spawnSync("bun", [join(ROOT, "scripts", "specs-changed.ts"), "--last", "nope"], { encoding: "utf-8" });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
  });
});
