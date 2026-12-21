/**
 * #2467: `criterion-label.yml` is generated, so a consumer gets the
 * `needs-criterion` label that `board-conformance`'s `criteria-named`
 * reading is compared against. It was caller-owned here and ran
 * `bun scripts/criterion-label.ts`, a path no consumer has. The generated
 * job calls the published CLI, which carries the command since 0.8.36
 * (#2470).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CLI_COMMANDS } from "../lib/cli-commands";
import {
  CRITERION_LABEL_COMMANDS,
  CRITERION_LABEL_DISPATCH_JOB,
  CRITERION_LABEL_JOB,
  CRITERION_LABEL_WORKFLOW_FILE,
  buildCriterionLabelWorkflow,
} from "../lib/scaffold/criterion-label-workflow";
import { mergeManagedWorkflow } from "../lib/scaffold/managed-workflow";
import { createCiWorkflows, resolveManagedWrite } from "../lib/scaffold/steps";
import { OWNED_FILES } from "../lib/scaffold/owned-files";
import { workflowCensus } from "../lib/scaffold/workflow-census";
import { stubBunx } from "./helpers/stub-bunx";

const ROOT = join(import.meta.dir, "..");
const OPTS = {
  runsOn: '"ubuntu-latest"',
  checkout: "actions/checkout@abc",
  setupBun: "oven-sh/setup-bun@def",
  setupBunWith: "          bun-version-file: .bun-version",
  setupBunEnv: "",
  version: "9.9.9",
};

type Step = { id?: string; name?: string; run?: string; env?: Record<string, string>; uses?: string; if?: string };
const yml = () => buildCriterionLabelWorkflow(OPTS);
const doc = () =>
  Bun.YAML.parse(yml()) as {
    on: { issues: { types: string[] }; schedule: { cron: string }[]; workflow_dispatch: unknown };
    permissions: Record<string, string>;
    jobs: Record<string, { steps: Step[] }>;
  };
const label = () => doc().jobs[CRITERION_LABEL_JOB]!.steps.find(s => (s.run ?? "").includes("criterion-label "))!;
const successor = () => doc().jobs[CRITERION_LABEL_JOB]!.steps.find(s => (s.run ?? "").includes("criterion-successor"));

describe("#2467: criterion-label.yml is generated and calls the published CLI", () => {
  test("#2467: it fires on filing, on edits and reopening, daily, and by hand — and on closing for #2532", () => {
    const on = doc().on;
    expect(on.issues.types).toEqual(["opened", "edited", "reopened", "closed"]);
    expect(on.schedule.length).toBe(1);
    expect("workflow_dispatch" in on).toBe(true);
  });

  test("#2467: it runs the published command, never a script path a consumer does not have", () => {
    const run = label().run ?? "";
    expect(run).toContain("bunx rungate@9.9.9 criterion-label");
    expect(yml()).not.toContain("scripts/criterion-label.ts");
    for (const c of CRITERION_LABEL_COMMANDS) expect(Object.keys(CLI_COMMANDS), `${c} is not a registered command`).toContain(c);
  });

  test("#2467: it comments only on an issue just opened, and never splices issue text into the script", () => {
    const run = label().run ?? "";
    const commentLines = run.split("\n").filter(l => l.includes("--comment"));
    expect(commentLines.length).toBe(1);
    expect(commentLines[0]).toMatch(/\$ACTION" = "opened"/);
    // The title and body are written by whoever opened the issue.
    expect(yml()).not.toMatch(/\$\{\{\s*github\.event\.issue\.(title|body)/);
    expect(label().env?.ISSUE).toMatch(/github\.event\.issue\.number/);
  });

  test("#2467: the scaffold owns the file, as a job-preserving managed workflow", () => {
    const row = OWNED_FILES.find(f => f.path === `.github/workflows/${CRITERION_LABEL_WORKFLOW_FILE}`);
    expect(row?.strategy, "criterion-label.yml is not in OWNED_FILES").toBe("job-preserving");
  });

  test("#2467: this repository's copy is the generated one, untouched", () => {
    const row = workflowCensus(ROOT).files.find(f => f.name === CRITERION_LABEL_WORKFLOW_FILE);
    expect(row?.status, row?.detail).toBe("generated-and-unchanged");
  });
});

/**
 * #2532, serving SC-2625 without completing it: when an issue closes, the
 * generated job runs `rungate criterion-successor` on it, so a criterion whose
 * last open issue closed unticked gets a successor filed and milestoned with
 * no person touching a label, milestone or body. The command shipped in 0.8.40
 * (#2490, #2536): a generated workflow may only call a published command.
 */
describe("#2532: on a closed issue, the job files a successor for each criterion it left owed", () => {
  test("#2532: the successor step runs the published command on the closed issue, with --write", () => {
    const step = successor();
    expect(step, "no step runs criterion-successor").toBeDefined();
    expect(step!.run).toContain('bunx rungate@9.9.9 criterion-successor --issue "$ISSUE" --repo "$GITHUB_REPOSITORY" --write');
    expect(CRITERION_LABEL_COMMANDS as readonly string[]).toContain("criterion-successor");
    expect(Object.keys(CLI_COMMANDS)).toContain("criterion-successor");
  });

  test("#2532: it runs only when an issue closes, and the label step never runs then", () => {
    expect(successor()!.if).toBe("github.event_name == 'issues' && github.event.action == 'closed'");
    expect(label().if, "the label step runs on a close too").toContain("github.event.action != 'closed'");
  });

  test("#2532: it holds the job's own token, and the issue number reaches it through env, never the script text", () => {
    expect(successor()!.env).toEqual({ GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}", ISSUE: "${{ github.event.issue.number }}" });
    expect(successor()!.run).not.toMatch(/\$\{\{/);
    expect(doc().permissions).toEqual({ contents: "read", issues: "write" });
  });
});

/**
 * #2542, serving SC-2625 without completing it. Two halves, one file.
 *
 * The sweep: `criterion-successor --sweep` (#2541) runs on the daily schedule
 * and by hand, so a close whose event the workflow missed still gets its
 * successor within a day.
 *
 * The mirror: a successor filed with the job's own GITHUB_TOKEN starts no
 * workflow, so `phase-order.yml` never wrote #2544's Criteria column or queue
 * label. `specs-placed.yml`, running by coincidence, did. So a run that files
 * a successor runs the same two board-mirror steps itself, the way
 * `specs-placed.yml` and `adr-accepted.yml` already do after their filings.
 */
describe("#2542: the sweep runs daily, and a filed successor reaches the board", () => {
  const steps = () => doc().jobs[CRITERION_LABEL_JOB]!.steps;
  const sweep = () => steps().find(s => (s.run ?? "").includes("criterion-successor --sweep"));
  const queue = () => steps().find(s => s.name === "Queue label on the filed successors");
  const criteria = () => steps().find(s => (s.run ?? "").includes('board-mirror --project "$project" --write'));

  test("#2542: the sweep runs the published --sweep mode, on the schedule and by hand only, with the job's own token", () => {
    const step = sweep();
    expect(step, "no step runs criterion-successor --sweep").toBeDefined();
    expect(step!.run).toContain('bunx rungate@9.9.9 criterion-successor --sweep --repo "$GITHUB_REPOSITORY" --write');
    expect(step!.if).toBe("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
    expect(step!.env).toEqual({ GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}" });
  });

  test("#2542: after a filing, the queue label runs with the job's token and the Criteria column with the board's", () => {
    const q = queue();
    const c = criteria();
    expect(q, "no step writes the queue label").toBeDefined();
    expect(c, "no step writes the Criteria column").toBeDefined();
    expect(q!.run).toContain('bunx rungate@9.9.9 board-mirror --queue-label --repo "$GITHUB_REPOSITORY" --write');
    expect(q!.env).toEqual({ GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}" });
    expect(c!.env).toEqual({ GITHUB_TOKEN: "${{ secrets.RUNGATE_PROJECT_TOKEN }}", PROJECT_ID: "${{ vars.RUNGATE_PROJECT_ID }}" });
    // No board configured is a warning naming UNMEASURED, never a red run.
    expect(c!.run).toContain("UNMEASURED — no board is configured");
    for (const cmd of ["board-mirror", "board-id"]) {
      expect(CRITERION_LABEL_COMMANDS as readonly string[], `${cmd} is called but not declared`).toContain(cmd);
      expect(Object.keys(CLI_COMMANDS)).toContain(cmd);
    }
  });

  test("#2542: the mirror steps run only when a successor step reported a filing, and never after a cancel", () => {
    const ids = new Set(steps().map(s => s.id).filter(Boolean));
    for (const step of [queue()!, criteria()!]) {
      const cond = step.if ?? "";
      expect(cond).toContain("!cancelled()");
      const named = [...cond.matchAll(/steps\.([\w-]+)\.outputs\.filed == 'true'/g)].map(m => m[1]!);
      // Both successor steps, by ids that exist: a typo here is a step that never runs.
      expect(named.sort()).toEqual([successor()!.id!, sweep()!.id!].sort());
      for (const id of named) expect(ids.has(id), `${id} is not a step id`).toBe(true);
    }
  });

  // The two successor steps' scripts, run for real against a stubbed bunx: the
  // filed flag is the only thing the mirror steps read, so it is what is asserted.
  for (const which of ["close", "sweep"] as const) {
    test(`#2542: the ${which} step reports a filing, and keeps the command's own exit code`, () => {
      const step = which === "close" ? successor()! : sweep()!;
      const run = (stub: string) => {
        const dir = mkdtempSync(join(tmpdir(), "rg-2542-"));
        const out = join(dir, "output");
        Bun.write(out, "");
        const proc = Bun.spawnSync(["bash", "-c", step.run!], {
          env: { PATH: stubBunx(stub), RUNNER_TEMP: dir, GITHUB_OUTPUT: out, ISSUE: "5", GITHUB_REPOSITORY: "o/n" },
        });
        return { code: proc.exitCode, output: readFileSync(out, "utf-8") };
      };
      expect(run('echo "filed #9: TST-1: a thing (in Fixture Phase 1)"')).toEqual({ code: 0, output: "filed=true\n" });
      expect(run('echo "leave TST-1: named by another open issue"')).toEqual({ code: 0, output: "" });
      // One filed, one failed: the board still needs the mirror, and the run stays red.
      expect(run('echo "filed #9: TST-1: a thing (in Fixture Phase 1)"; exit 1')).toEqual({ code: 1, output: "filed=true\n" });
      expect(run('echo "criterion-successor: UNMEASURED — no spec" >&2; exit 2')).toEqual({ code: 2, output: "" });
    });
  }
});

/**
 * #3224: a successor the job's own token filed starts no workflow, so
 * `board-intake.yml` never put it on the board. The Criteria-column step
 * mirrors only cards already there, wrote 0 cells for #3426, and E4
 * (`criteria-field-all`) read it 1 short, with no cell ever coming. The job
 * adds each filed successor to the board before the mirror steps run.
 */
describe("#3224: a filed successor is put on the board before its Criteria cell is written", () => {
  const steps = () => doc().jobs[CRITERION_LABEL_JOB]!.steps;
  const adder = () => steps().find(s => (s.run ?? "").includes("addProjectV2ItemById"));
  const criteria = () => steps().find(s => (s.run ?? "").includes('board-mirror --project "$project" --write'));

  test("the step exists, runs before the Criteria column, on the same condition, with the board's token", () => {
    const a = adder();
    expect(a, "no step adds a filed successor to the board").toBeDefined();
    const all = steps();
    const at = (re: string) => all.findIndex(x => (x.run ?? "").includes(re));
    expect(at("addProjectV2ItemById")).toBeGreaterThan(-1);
    expect(at("addProjectV2ItemById")).toBeLessThan(at('board-mirror --project "$project" --write'));
    expect(a!.if).toBe(criteria()!.if);
    expect(a!.env).toEqual({
      GITHUB_TOKEN: "${{ secrets.RUNGATE_PROJECT_TOKEN }}",
      READ_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      PROJECT_ID: "${{ vars.RUNGATE_PROJECT_ID }}",
    });
    expect(a!.run).toContain("UNMEASURED — no board is configured");
  });

  // The step's script, run for real with `gh` and `sleep` stubbed. `gh` logs
  // each call; `$GH_FAIL` makes the add mutation print nothing and exit 1.
  const run = (filedOut: string, opts: { fail?: boolean; nullItem?: boolean } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "rg-3224-"));
    const bin = join(dir, "bin");
    Bun.spawnSync(["mkdir", bin]);
    const log = join(dir, "calls.log");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\necho "$*" | tr '\\n' ' ' >> "${log}"; echo >> "${log}"\ncase "$*" in\n  *addProjectV2ItemById*) [ -n "$GH_FAIL" ] && exit 1; [ -n "$GH_NULL" ] && { echo null; exit 0; }; echo PVTI_x ;;\n  *) echo "NODE_$(echo "$*" | sed 's/.*issues\\/\\([0-9]*\\).*/\\1/')" ;;\nesac\n`,
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(dir, "criterion-successor.out"), filedOut);
    const proc = Bun.spawnSync(["bash", "-e", "-c", adder()!.run!], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        GITHUB_REPOSITORY: "o/n",
        PROJECT_ID: "PVT_board",
        READ_TOKEN: "job-token",
        ...(opts.fail ? { GH_FAIL: "1" } : {}),
        ...(opts.nullItem ? { GH_NULL: "1" } : {}),
      },
    });
    const calls = existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter(Boolean) : [];
    return { code: proc.exitCode, calls, stderr: proc.stderr.toString() };
  };
  const adds = (calls: string[]) => calls.filter(c => c.includes("addProjectV2ItemById"));

  test("every `filed #N` line is added to the board, by its node id", () => {
    const r = run("filed #3426: CRC-F5: a (in P6)\nleave CRC-X: named\nfiled #3500: CRC-F6: b (in P6)\n");
    expect(r.code).toBe(0);
    expect(adds(r.calls)).toHaveLength(2);
    expect(r.calls.join("\n")).toContain("project=PVT_board");
    expect(r.calls.join("\n")).toContain("content=NODE_3426");
    expect(r.calls.join("\n")).toContain("content=NODE_3500");
  });

  test("a run that filed nothing adds nothing", () => {
    const r = run("leave CRC-X: named by another open issue\n");
    expect(r.code).toBe(0);
    expect(adds(r.calls)).toHaveLength(0);
  });

  test("an add that answers null is not on the board either, and is red", () => {
    const r = run("filed #3426: CRC-F5: a (in P6)\n", { nullItem: true });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("NOT on the board");
  });

  test("an add that never answers is red, and says the item is not on the board", () => {
    const r = run("filed #3426: CRC-F5: a (in P6)\n", { fail: true });
    expect(r.code).not.toBe(0);
    expect(adds(r.calls)).toHaveLength(3);
    expect(r.stderr).toContain("NOT on the board");
  });

  test("one successor that cannot be added does not stop the next being tried, and the step is still red", () => {
    const r = run("filed #3426: CRC-F5: a (in P6)\nfiled #3500: CRC-F6: b (in P6)\n", { fail: true });
    expect(r.code).not.toBe(0);
    expect(adds(r.calls)).toHaveLength(6);
    expect(r.stderr).toContain("#3426");
    expect(r.stderr).toContain("#3500");
  });
});

/**
 * #2997: adr-accepted.yml dispatches this workflow after an automated merge's
 * closes (#2978), to file the successors those closes left owed. Its run was
 * the daily run, early: the labelling pass over every open issue as well as
 * the sweep, so each automated close bought a full labelling pass, queued in
 * the `criterion-label-all` group. A dispatched run now sweeps only, and the
 * labelling pass stays on the schedule and the issue events.
 */
describe("#2997: a dispatched run sweeps only; the labelling pass stays on the schedule and issue events", () => {
  const steps = () => doc().jobs[CRITERION_LABEL_JOB]!.steps;
  const sweep = () => steps().find(s => (s.run ?? "").includes("criterion-successor --sweep"))!;
  /**
   * A step's `if:` for one event: `||` of `&&` of `<context> ==|!= '<value>'`,
   * reading only the event name and action. A term of any other shape throws,
   * so a condition that grows a third input cannot be read as true or false here.
   */
  const runs = (cond: string, event: string, action = ""): boolean => {
    const context: Record<string, string> = { "github.event_name": event, "github.event.action": action };
    return cond.split("||").some(any =>
      any.split("&&").every(term => {
        const m = term.trim().match(/^(github\.event_name|github\.event\.action) (==|!=) '([a-z_]*)'$/);
        if (!m) throw new Error(`a term this reader does not know: ${JSON.stringify(term.trim())} in ${cond}`);
        return (context[m[1]!] === m[3]) === (m[2] === "==");
      }),
    );
  };
  const EVENTS: [string, string, { label: boolean; successor: boolean; sweep: boolean }][] = [
    ["schedule", "", { label: true, successor: false, sweep: true }],
    ["issues", "opened", { label: true, successor: false, sweep: false }],
    ["issues", "edited", { label: true, successor: false, sweep: false }],
    ["issues", "reopened", { label: true, successor: false, sweep: false }],
    ["issues", "closed", { label: false, successor: true, sweep: false }],
    // A dispatch carries no action. adr-accepted.yml's, or one by hand: the sweep only.
    ["workflow_dispatch", "", { label: false, successor: false, sweep: true }],
  ];

  for (const [event, action, want] of EVENTS) {
    test(`#2997: on ${event}${action === "" ? "" : ` ${action}`}, the label step ${want.label ? "runs" : "does not run"} and the sweep ${want.sweep ? "runs" : "does not"}`, () => {
      expect({
        label: runs(label().if!, event, action),
        successor: runs(successor()!.if!, event, action),
        sweep: runs(sweep().if!, event, action),
      }).toEqual(want);
    });
  }

  test("#2997: the label step names the dispatch it skips, and the header says a dispatched run sweeps only", () => {
    expect(label().if).toBe("github.event_name != 'workflow_dispatch' && github.event.action != 'closed'");
    expect(yml()).toContain("A dispatched run sweeps only");
    expect(yml(), "the header still offers a run by hand as the label backfill").not.toContain("a run by hand with no issue is the backfill");
  });
});

describe("SC-2832: an issue is placed from its criterion when it is opened or edited (ADR-035)", () => {
  const placeStep = () => doc().jobs[CRITERION_LABEL_JOB]!.steps.find(s => (s.run ?? "").includes("plan-issues"));

  test("SC-2832: the job runs the published plan-issues --place for the event's issue alone, writing", () => {
    const step = placeStep();
    expect(step, "no step runs plan-issues").toBeDefined();
    const run = step!.run ?? "";
    expect(run).toContain("bunx rungate@9.9.9 plan-issues --place");
    expect(run).toContain('--issue "$ISSUE"');
    expect(run).toContain("--write");
    expect(run).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(CRITERION_LABEL_COMMANDS).toContain("plan-issues");
  });

  test("SC-2832: only on opened and edited, never on a close, a reopen, the schedule or a dispatch", () => {
    const cond = placeStep()!.if ?? "";
    expect(cond).toContain("github.event_name == 'issues'");
    expect(cond).toContain("github.event.action == 'opened'");
    expect(cond).toContain("github.event.action == 'edited'");
    expect(cond).not.toMatch(/closed|reopened|schedule|workflow_dispatch/);
  });

  test("SC-2832: the issue number reaches the script through env, never spliced in, with a token that can write the milestone", () => {
    const step = placeStep()!;
    expect(step.env?.ISSUE).toMatch(/github\.event\.issue\.number/);
    expect(step.env?.GITHUB_TOKEN).toMatch(/secrets\.GITHUB_TOKEN/);
    expect(step.run ?? "").not.toMatch(/\$\{\{/);
    expect(doc().permissions.issues).toBe("write");
  });
});

/**
 * #3726, serving SC-2779 and SC-2777: the milestone this job writes with
 * GITHUB_TOKEN fires no `milestoned` event, so `phase-order.yml` never ran for
 * it and the issue's board Criteria cell stayed empty until a person edited a
 * milestone. For an issue an `opened` event milestoned, the job writes the
 * cell itself in that run; an edit-placed issue is not covered here.
 */
describe("#3726: the run an `opened` event places an issue in writes its Criteria cell (SC-2779)", () => {
  const steps = () => doc().jobs[CRITERION_LABEL_JOB]!.steps;
  const placeIdx = () => steps().findIndex(s => (s.run ?? "").includes("plan-issues"));
  const placedMirror = () => steps().findIndex(s => s.name === "Criteria column on the issue just placed");

  test("#3726: a Criteria mirror step follows the placement step", () => {
    expect(placeIdx(), "no placement step").toBeGreaterThanOrEqual(0);
    const at = placedMirror();
    expect(at, "no step writes the Criteria cell of the placed issue").toBeGreaterThan(placeIdx());
    const step = steps()[at]!;
    expect(step.run ?? "").toContain('bunx rungate@9.9.9 board-mirror --project "$project" --write');
    expect(step.env).toEqual({ GITHUB_TOKEN: "${{ secrets.RUNGATE_PROJECT_TOKEN }}", PROJECT_ID: "${{ vars.RUNGATE_PROJECT_ID }}" });
  });

  test("#3726: it runs on opened only (board-intake.yml already holds the token behind opened; edited is repeatable per issue, so the token never sits behind it), after a refused placement, never after a cancel", () => {
    const cond = steps()[placedMirror()]?.if ?? "";
    expect(cond).toContain("!cancelled()");
    expect(cond).toContain("github.event_name == 'issues'");
    expect(cond).toContain("github.event.action == 'opened'");
    expect(cond).not.toContain("edited");
    expect(cond).not.toMatch(/closed|reopened|schedule|workflow_dispatch/);
  });

  test("#3726 (SC-2828): neither placed-issue step runs for the update bot's issue, which is never a card", () => {
    for (const name of ["Put the issue just placed on the board", "Criteria column on the issue just placed"]) {
      const cond = steps().find(s => s.name === name)?.if ?? "";
      expect(cond, name).toContain("github.event.issue.user.login != 'renovate[bot]'");
    }
  });

  test("#3726: the issue is put on the board before its cell is written, on the same condition, with the issue number in env only", () => {
    const addAt = steps().findIndex(s => s.name === "Put the issue just placed on the board");
    expect(addAt, "no step adds the placed issue to the board").toBeGreaterThan(placeIdx());
    expect(addAt).toBeLessThan(placedMirror());
    const add = steps()[addAt]!;
    expect(add.if).toBe(steps()[placedMirror()]!.if);
    expect(add.env).toEqual({
      GITHUB_TOKEN: "${{ secrets.RUNGATE_PROJECT_TOKEN }}",
      READ_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      PROJECT_ID: "${{ vars.RUNGATE_PROJECT_ID }}",
      ISSUE: "${{ github.event.issue.number }}",
    });
    expect(add.run ?? "").not.toMatch(/\$\{\{/);
  });

  // The two steps' scripts, run for real with `gh` and `bunx` stubbed.
  const runStep = (name: string, token: string) => {
    const step = steps().find(s => s.name === name)!;
    const dir = mkdtempSync(join(tmpdir(), "rg-3726-"));
    const bin = join(dir, "bin");
    Bun.spawnSync(["mkdir", bin]);
    const log = join(dir, "calls.log");
    const stub = `#!/bin/sh\necho "$*" | tr '\\n' ' ' >> "${log}"; echo >> "${log}"\ncase "$*" in\n  *addProjectV2ItemById*) echo PVTI_x ;;\n  *) echo "NODE_$(echo "$*" | sed 's/.*issues\\/\\([0-9]*\\).*/\\1/')" ;;\nesac\n`;
    writeFileSync(join(bin, "gh"), stub, { mode: 0o755 });
    writeFileSync(join(bin, "bunx"), stub, { mode: 0o755 });
    writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const proc = Bun.spawnSync(["bash", "-e", "-c", step.run!], {
      env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_REPOSITORY: "o/n", PROJECT_ID: "PVT_board", READ_TOKEN: "job", ISSUE: "7", GITHUB_TOKEN: token },
    });
    const calls = existsSync(log) ? readFileSync(log, "utf-8") : "";
    return { code: proc.exitCode, calls, stderr: proc.stderr.toString(), stdout: proc.stdout.toString() };
  };

  test("#3726: the placed issue is added by its node id, and the mirror runs for the board", () => {
    const add = runStep("Put the issue just placed on the board", "tok");
    expect(add.code).toBe(0);
    expect(add.calls).toContain("content=NODE_7");
    expect(add.calls).toContain("project=PVT_board");
    const mirror = runStep("Criteria column on the issue just placed", "tok");
    expect(mirror.code).toBe(0);
    expect(mirror.calls).toContain("board-mirror --project PVT_board --write");
  });

  test("#3726: with no board token both steps say UNMEASURED and touch nothing, and neither is red", () => {
    for (const name of ["Put the issue just placed on the board", "Criteria column on the issue just placed"]) {
      const r = runStep(name, "");
      expect(r.code, name).toBe(0);
      expect(r.calls, name).toBe("");
      expect(r.stdout, name).toContain("UNMEASURED — RUNGATE_PROJECT_TOKEN is not set");
    }
  });

  test("#3726: the board's token is in no step that takes an issue event's text, and not in the placement step", () => {
    const place = steps()[placeIdx()]!;
    expect(JSON.stringify(place.env)).not.toContain("RUNGATE_PROJECT_TOKEN");
    const label = steps().find(s => (s.run ?? "").includes("criterion-label "))!;
    expect(JSON.stringify(label.env)).not.toContain("RUNGATE_PROJECT_TOKEN");
  });
});

describe("SC-2832: the placement step's probe reads text the CLI really prints", () => {
  test("SC-2832: plan-issues --help names --issue, so the probe in the generated step can match", () => {
    const r = Bun.spawnSync(["bun", "bin/rungate.ts", "plan-issues", "--help"], { cwd: join(import.meta.dir, "..") });
    expect(new TextDecoder().decode(r.stdout)).toContain("--issue");
  });
});

/**
 * #3757, serving SC-2777: the milestone the placement step writes uses the
 * job's own token, which fires no `milestoned` event, so phase-order.yml never
 * ran `board-mirror --queue-label` for it and the placed issue sat in a phase
 * milestone with no queue label (the F1 reading read short on #3597, #3747).
 * After a placement that moved an issue, this run writes the label itself.
 */
describe("#3757: a placement that moved an issue is followed by the queue label (SC-2777)", () => {
  const steps = () => doc().jobs[CRITERION_LABEL_JOB]!.steps;
  const placeAt = () => steps().findIndex(s => (s.run ?? "").includes("plan-issues"));
  const labelAt = () => steps().findIndex(s => s.name === "Queue label on the issue just placed");

  test("#3757: the step exists after placement, reads the placement's own output, on the job's token", () => {
    expect(labelAt(), "no step labels the placed issue").toBeGreaterThan(placeAt());
    const s = steps()[labelAt()]!;
    const place = steps()[placeAt()]!;
    expect(place.id, "the placement step has no id for the label step to read").toBeTruthy();
    expect(s.if).toContain(`steps.${place.id}.outputs.moved == 'true'`);
    expect(s.if).toContain("!cancelled()");
    expect(s.run).toContain('board-mirror --queue-label --repo "$GITHUB_REPOSITORY" --write');
    expect(s.env).toEqual({ GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}" });
    expect(s.run ?? "").not.toMatch(/\$\{\{/);
  });

  test("#3757: the condition names no event action, so it holds for opened and for edited alike", () => {
    const s = steps()[labelAt()]!;
    expect(s.if).not.toMatch(/github\.event/);
    expect(steps()[placeAt()]!.if).toContain("github.event.action == 'edited'");
    expect(steps()[placeAt()]!.if).toContain("github.event.action == 'opened'");
  });

  // The placement step's script, run for real with `bunx` stubbed to print what plan-issues prints.
  const runPlace = (stub: string) => {
    const step = steps()[placeAt()]!;
    const dir = mkdtempSync(join(tmpdir(), "rg-3757-"));
    const out = join(dir, "output");
    writeFileSync(out, "");
    const proc = Bun.spawnSync(["bash", "-e", "-c", step.run!], {
      env: { PATH: stubBunx(stub), RUNNER_TEMP: dir, GITHUB_OUTPUT: out, ISSUE: "5", GITHUB_REPOSITORY: "o/n" },
    });
    return { code: proc.exitCode, output: readFileSync(out, "utf-8") };
  };
  const stubPlan = (body: string) =>
    `case "$*" in *"plan-issues --help"*) echo "  --issue N";; *) ${body};; esac`;

  test("#3757: a run whose placement moved an issue reports moved=true, and keeps the command's exit code", () => {
    const placed = 'echo "WRITING"; echo "  placed    #5  in \\"Phase 2\\""';
    expect(runPlace(stubPlan(placed))).toEqual({ code: 0, output: "moved=true\n" });
    expect(runPlace(stubPlan(`${placed}; exit 2`))).toEqual({ code: 2, output: "moved=true\n" });
  });

  test("#3757: a run whose placement moved nothing reports no output", () => {
    const stay = 'echo "ACTIONS"; echo "  0 to move, 1 already placed"; echo "WRITING"';
    expect(runPlace(stubPlan(stay))).toEqual({ code: 0, output: "" });
    expect(runPlace(stubPlan('echo "  FAILED    #5: boom"; exit 2'))).toEqual({ code: 2, output: "" });
  });

  test("#3757: a pinned release with no --issue is UNMEASURED and reports no move", () => {
    const r = runPlace('echo "usage: plan-issues"');
    expect(r).toEqual({ code: 0, output: "" });
  });
});

/**
 * #3764, serving SC-2779 and SC-2832: an issue an `edited` event places has its
 * Criteria cell written by phase-order.yml, which this run dispatches. The
 * board's token stays out of every step an `edited` event reaches (the
 * phase-order.yml header), and the dispatch job holds `actions: write` and no
 * token, as adr-accepted.yml's does (#2997).
 */
describe("#3764: an issue an edited event placed has its Criteria cell written by a run this one starts (SC-2779)", () => {
  type Job = { needs?: string; if?: string; permissions?: Record<string, string>; outputs?: Record<string, string>; steps: Step[] };
  const jobs = () => doc().jobs as unknown as Record<string, Job>;
  const dispatchJob = () => jobs()[CRITERION_LABEL_DISPATCH_JOB]!;
  const placeId = () => jobs()[CRITERION_LABEL_JOB]!.steps.find(s => (s.run ?? "").includes("plan-issues"))!.id!;

  test("#3764: the placing job publishes its `moved` output and the dispatch job reads it, on edited only", () => {
    expect(jobs()[CRITERION_LABEL_JOB]!.outputs?.moved).toBe(`\${{ steps.${placeId()}.outputs.moved }}`);
    const j = dispatchJob();
    expect(j, "no job dispatches phase-order.yml").toBeDefined();
    expect(j.needs).toBe(CRITERION_LABEL_JOB);
    expect(j.if).toContain(`needs.${CRITERION_LABEL_JOB}.outputs.moved == 'true'`);
    expect(j.if).toContain("github.event.action == 'edited'");
    expect(j.if).toContain("!cancelled()");
  });

  test("#3764: the dispatch job holds actions: write and no board token, and runs no CLI", () => {
    const j = dispatchJob();
    expect(j.permissions).toEqual({ actions: "write" });
    expect(JSON.stringify(j)).not.toContain("RUNGATE_PROJECT_TOKEN");
    for (const s of j.steps) expect(s.run ?? "").not.toMatch(/bunx|\$\{\{/);
  });

  // The dispatched phase-order.yml holds the board token, so an edit reaches it transitively:
  // the dispatch is held to an issue whose author has repository access.
  test("#3764: the dispatch starts only for an issue whose author has repository access", () => {
    const cond = dispatchJob().if ?? "";
    expect(cond).toContain("github.event.issue.author_association");
    for (const a of ["OWNER", "MEMBER", "COLLABORATOR"]) expect(cond).toContain(a);
    for (const a of ["NONE", "CONTRIBUTOR", "FIRST_TIME"]) expect(cond).not.toContain(a);
  });

  test("#3764: the committed criterion-label.yml carries the generator's dispatch condition and comment", () => {
    const committed = readFileSync(join(ROOT, ".github/workflows/criterion-label.yml"), "utf8");
    expect(committed).toContain(dispatchJob().if!);
    expect(committed).toContain("The label and the one comment, a successor issue, and its queue label.");
  });

  test("#3764: no step an edited event can reach reads RUNGATE_PROJECT_TOKEN", () => {
    for (const [name, job] of Object.entries(jobs())) {
      for (const s of job.steps) {
        if (!JSON.stringify(s.env ?? {}).includes("RUNGATE_PROJECT_TOKEN")) continue;
        // A token step is held behind `opened`, or behind a filing only a close, the schedule or a dispatch makes.
        // A condition that also names `edited` is not held: `(opened || edited)` reaches it.
        const cond = s.if ?? "";
        const held = (cond.includes("github.event.action == 'opened'") || cond.includes(".outputs.filed")) && !cond.includes("'edited'");
        expect(held, `${name}: "${s.name}" holds the board token and an edited event reaches it`).toBe(true);
      }
    }
  });

  // The dispatch step's script, run for real with `gh` stubbed to record its arguments.
  const runDispatch = (ghBody: string) => {
    const step = dispatchJob().steps[0]!;
    const dir = mkdtempSync(join(tmpdir(), "rg-3764-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${dir}/calls"\n${ghBody}\n`, { mode: 0o755 });
    const proc = Bun.spawnSync(["bash", "-e", "-c", step.run!], {
      env: { PATH: `${bin}:/usr/bin:/bin`, GITHUB_REPOSITORY: "o/n", REF: "main" },
    });
    const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf-8") : "";
    return { code: proc.exitCode, calls, out: new TextDecoder().decode(proc.stdout) };
  };

  test("#3764: the step dispatches phase-order.yml on the default branch; a refused dispatch is a warning, not red", () => {
    expect(runDispatch("exit 0")).toMatchObject({ code: 0, calls: "workflow run phase-order.yml --repo o/n --ref main\n" });
    const refused = runDispatch("exit 1");
    expect(refused.code).toBe(0);
    expect(refused.out).toContain("::warning");
  });
});

/**
 * #4941: a run whose only job is skipped by its job-level `if:` takes no runner. The consumer's sessions edit
 * issue bodies often (status lines, Blocked by lines, checklists), and every `edited` event took a self-hosted
 * runner for a checkout and setup-bun before the steps learned there was nothing to do.
 *
 * The expression language has no regular expression, so the criterion answer cannot be read in it. What it can
 * tell is whether the edit touched any text that could carry one: `criterionAnswer` reads the declaration
 * (`serves no criterion`, title and body) and two fixed body forms (`## Criteria this serves`, a line that
 * begins `Serves` / `It serves`), and all three contain the word `serves`. An edit whose before and after of the
 * edited field never hold that word leaves the answer, and so the label and the placement, as it was.
 */
describe("#4941: an edited event that cannot change a criterion answer takes no runner", () => {
  type Payload = {
    event_name: string;
    action?: string;
    issue?: { number?: number; title?: string | null; body?: string | null };
    changes?: { title?: { from: string }; body?: { from: string } };
  };
  const job = () => (doc().jobs as unknown as Record<string, { if?: string }>)[CRITERION_LABEL_JOB]!;
  /** The expression held by a `${{ … }}` span of a value, with any text around the span removed. */
  const innerOf = (value: string): string => {
    const open = value.indexOf("${{");
    const close = value.lastIndexOf("}}");
    return open >= 0 && close > open ? value.slice(open + 3, close) : value;
  };
  /** An expression read over a payload: `||` `&&` `!=` `==` `!`, `contains` (case-insensitive, null is false) and context paths. */
  const evalOver = (cond: string, p: Payload): unknown => {
    const ctx: Record<string, unknown> = {
      "github.run_id": "RUN-ID",
      "github.event.issue.number": p.issue?.number ?? null,
      "github.event_name": p.event_name,
      "github.event.action": p.action ?? null,
      "github.event.issue.title": p.issue?.title ?? null,
      "github.event.issue.body": p.issue?.body ?? null,
      "github.event.changes.title": p.changes?.title ?? null,
      "github.event.changes.title.from": p.changes?.title?.from ?? null,
      "github.event.changes.body": p.changes?.body ?? null,
      "github.event.changes.body.from": p.changes?.body?.from ?? null,
    };
    const js = innerOf(cond)
      .replace(/\bgithub(?:\.[a-z_]+)+/g, path => {
        if (!(path in ctx)) throw new Error(`a context this reader does not know: ${path} in ${cond}`);
        return `c[${JSON.stringify(path)}]`;
      });
    if (/[;`]|=>|\bnew\b|\bfunction\b/.test(js)) throw new Error(`a construct this reader does not know in ${cond}`);
    const contains = (hay: unknown, needle: string) => typeof hay === "string" && hay.toLowerCase().includes(needle.toLowerCase());
    return new Function("c", "contains", `return (${js});`)(ctx, contains);
  };
  const jobRuns = (cond: string, p: Payload): boolean => Boolean(evalOver(cond, p));
  /** The concurrency group the workflow gives a payload. */
  const groupOf = (p: Payload): string => {
    const g = (doc() as unknown as { concurrency: { group: string } }).concurrency.group;
    return g.slice(0, g.indexOf("${{")) + String(evalOver(g, p)) + g.slice(g.lastIndexOf("}}") + 2);
  };
  const edit = (issue: Payload["issue"], changes: Payload["changes"]): Payload => ({ event_name: "issues", action: "edited", issue, changes });
  const SERVES = "## Criteria this serves\n- SC-1\n";

  // [name, payload, the job runs]
  const TABLE: [string, Payload, boolean][] = [
    ["opened", { event_name: "issues", action: "opened", issue: { title: "t", body: "b" } }, true],
    ["reopened", { event_name: "issues", action: "reopened", issue: { title: "t", body: "b" } }, true],
    ["closed (it serves the criterion successor)", { event_name: "issues", action: "closed", issue: { title: "t", body: "b" } }, true],
    ["the daily schedule", { event_name: "schedule" }, true],
    ["a dispatch", { event_name: "workflow_dispatch" }, true],
    ["edited, a status line in a body that names no criterion", edit({ title: "t", body: "Status: running" }, { body: { from: "Status: queued" } }), false],
    ["edited, a body that names no criterion, from an empty body", edit({ title: "t", body: "plain" }, { body: { from: "" } }), false],
    ["edited, a body that holds no criterion, to an empty body", edit({ title: "t", body: null }, { body: { from: "plain" } }), false],
    ["edited, a title only, in an issue that holds no declaration", edit({ title: "new", body: "b" }, { title: { from: "old" } }), false],
    ["edited, a title only, the body naming a criterion (the title is never read for an id)", edit({ title: "new", body: SERVES }, { title: { from: "old" } }), false],
    ["edited, with neither a title nor a body change in the payload", edit({ title: "t", body: SERVES }, {}), false],
    ["edited, a body that gains a criterion", edit({ title: "t", body: SERVES }, { body: { from: "plain" } }), true],
    ["edited, a body that loses its criterion", edit({ title: "t", body: "plain" }, { body: { from: SERVES } }), true],
    ["edited, a body that gains the declaration", edit({ title: "t", body: "It Serves no criterion" }, { body: { from: "plain" } }), true],
    ["edited, a body that keeps a criterion and changes another line (cannot be told apart: it runs)", edit({ title: "t", body: `${SERVES}Status: b` }, { body: { from: `${SERVES}Status: a` } }), true],
    ["edited, a title that gains the declaration", edit({ title: "Serves no criterion: x", body: "b" }, { title: { from: "x" } }), true],
    ["edited, a title that loses the declaration", edit({ title: "x", body: "b" }, { title: { from: "serves no criterion: x" } }), true],
    ["edited, a title that loses the declaration, the body holding none (only changes.title.from holds the word)", edit({ title: "x", body: null }, { title: { from: "Serves no criterion: x" } }), true],
    ["edited, a body that gains an all-capitals SERVES line", edit({ title: "t", body: "SERVES SC-1" }, { body: { from: "plain" } }), true],
    ["edited, a body that loses an all-capitals SERVES line", edit({ title: "t", body: "plain" }, { body: { from: "SERVES SC-1" } }), true],
  ];
  for (const [name, payload, runs] of TABLE) {
    test(`#4941: ${name} — the job ${runs ? "takes a runner" : "is skipped"}`, () => {
      expect(job().if, "the job has no job-level if:").toBeDefined();
      expect(jobRuns(job().if!, payload)).toBe(runs);
    });
  }

  test("#4941: a skipped job is never one whose edit could change what the label and the placement read", async () => {
    const { criterionAnswer } = await import("../lib/board-mirror");
    const answer = (title: string | null | undefined, body: string | null | undefined) => JSON.stringify(criterionAnswer({ title: title ?? "", body: body ?? "" }, ["SC-1", "SC-2"]));
    let skipped = 0;
    for (const [name, p] of TABLE) {
      // A payload with no changed field compares the issue with itself; it proves nothing, so it is left out.
      if (p.action !== "edited" || !(p.changes?.title || p.changes?.body) || jobRuns(job().if!, p)) continue;
      skipped++;
      const beforeTitle = p.changes?.title?.from ?? p.issue?.title;
      const beforeBody = p.changes?.body ? p.changes.body.from : p.issue?.body;
      expect(answer(p.issue?.title, p.issue?.body), `${name}: the edit changed the answer the job reads`).toBe(answer(beforeTitle, beforeBody));
    }
    expect(skipped, "no edited payload in the table is skipped, so this proved nothing").toBeGreaterThan(3);
  });

  test("#4941: a payload the job skips gets a concurrency group of its own; one that runs keeps the issue's group", () => {
    let own = 0;
    let shared = 0;
    const groups = new Set<string>();
    for (const [name, p] of TABLE) {
      const withIssue: Payload = p.event_name === "issues" ? { ...p, issue: { ...p.issue, number: 7 } } : p;
      const g = groupOf(withIssue);
      if (jobRuns(job().if!, withIssue)) {
        shared++;
        expect(g, `${name}: a run that does work must queue by issue`).toBe(p.event_name === "issues" ? "criterion-label-7" : "criterion-label-all");
      } else {
        own++;
        expect(g, `${name}: a skipped run must not share the issue's group (it would cancel its pending run)`).toBe("criterion-label-RUN-ID");
        groups.add(g);
      }
    }
    expect(own, "no payload is skipped, so this proved nothing").toBeGreaterThan(3);
    expect(shared).toBeGreaterThan(3);
  });

  test("#4941: the follow-on job waits on the skipped one and takes no runner of its own (a text check, not a run)", () => {
    const dispatch = (doc().jobs as unknown as Record<string, { needs?: string; if?: string }>)[CRITERION_LABEL_DISPATCH_JOB]!;
    expect(dispatch.needs).toBe(CRITERION_LABEL_JOB);
    // needs.<job>.outputs.moved is empty when the job is skipped, so it is skipped too.
    expect(dispatch.if).toContain(`needs.${CRITERION_LABEL_JOB}.outputs.moved == 'true'`);
  });

  test("#4941: the committed criterion-label.yml carries the generator's job condition", () => {
    const committed = readFileSync(join(ROOT, ".github/workflows/criterion-label.yml"), "utf8");
    expect(committed).toContain(`    if: ${job().if}`);
    expect(committed).toContain(`  group: ${(doc() as unknown as { concurrency: { group: string } }).concurrency.group}`);
  });

  // ai-review round 1 on #4948: the per-run group is written at the top of the file, and the
  // merge keeps a consumer's top-level `concurrency:`, so an existing copy took the job `if:` and
  // kept the old group, where a skipped edit still takes the pending slot and cancels a real run.
  test("#4941: a consumer copy with the old harness-written group ends with the generator's group", () => {
    const generated = yml();
    const legacy = generated.replace(
      /^concurrency:\n {2}group: .*\n/m,
      "concurrency:\n  group: criterion-label-${{ github.event.issue.number || 'all' }}\n",
    );
    expect(legacy, "the fixture did not change").not.toBe(generated);
    const merged = mergeManagedWorkflow(legacy, generated);
    const group = (text: string) => /^concurrency:\n {2}group: (.*)$/m.exec(text)?.[1];
    expect(group(merged)).toBe(group(generated));
    expect(merged.match(/^concurrency:/gm)?.length, "the group is in two places").toBe(1);
    expect(resolveManagedWrite(legacy, generated).refusal).toBeNull();
    // A group the harness did not write is the consumer's and stays.
    for (const own of ["  group: my-own\n  cancel-in-progress: false", "  group: criterion-label-${{ github.event.issue.number || 'all' }}\n  cancel-in-progress: true"]) {
      const theirs = legacy.replace(/^ {2}group: .*\n {2}cancel-in-progress: false/m, own);
      expect(theirs, "the fixture did not change").not.toBe(legacy);
      expect(group(mergeManagedWorkflow(theirs, generated)), `a consumer block ${own} was replaced`).not.toBe(group(generated));
    }
    // Naming `concurrency` in ci.workflowOverrides keeps the block.
    expect(group(mergeManagedWorkflow(legacy, generated, ["concurrency"]))).not.toBe(group(generated));
  });
});

// #5120: criterion-label.yml reads one issue's text and writes a label in
// seconds (its daily sweep run took 15-16 s on 2026-12-20 and 12-21), so on a
// self-hosted `ci.runner` it queued behind pull-request CI for up to 115 min.
// It takes `ci.boardRunner` the way the board workflows do (#4547). Both of its
// jobs move: the sweep is the same job as the per-event one, not a long second.
describe("#5120: criterion-label.yml takes ci.boardRunner", () => {
  const BOARD = "board-hosted";
  const CI = "mini-linux";
  const emit = (ci: Record<string, unknown>): string => {
    const dir = mkdtempSync(join(tmpdir(), "rungate-crit-label-runner-"));
    mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(dir, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "crit-label-runner-fixture", ci: { bunVersion: "1.2.0", ...ci } }, null, 2) + "\n",
    );
    createCiWorkflows(dir, []);
    const text = readFileSync(join(dir, ".github", "workflows", CRITERION_LABEL_WORKFLOW_FILE), "utf-8");
    rmSync(dir, { recursive: true, force: true });
    return text;
  };
  const runsOn = (text: string) => [...text.matchAll(/^ {4}runs-on: (.*)$/gm)].map(m => m[1]);

  test("both jobs run on ci.boardRunner when it is set", () => {
    const text = emit({ runner: CI, boardRunner: BOARD });
    expect(runsOn(text)).toEqual([`"${BOARD}"`, `"${BOARD}"`]);
    expect(text).not.toContain(CI);
  });

  test("with no ci.boardRunner it is byte-identical to the ci.runner emission", () => {
    const unkeyed = emit({ runner: CI });
    expect(runsOn(unkeyed)).toEqual([`"${CI}"`, `"${CI}"`]);
    const keyed = emit({ runner: CI, boardRunner: BOARD });
    const strip = (t: string) => t.replace(/^# generated-sha: .*\n/m, "");
    expect(strip(keyed.replaceAll(`"${BOARD}"`, `"${CI}"`))).toBe(strip(unkeyed));
  });
});
