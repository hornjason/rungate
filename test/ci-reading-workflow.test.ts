/**
 * `.github/workflows/ci-reading.yml`, generated — #1046, SC-2767.
 *
 * Every merged pull request carries its CI breakdown. Jason decided on #1046
 * (2026-11-16): the run's job summary plus `rungate ci-reading --pr N`, and
 * nothing posted to the pull request. The command shipped in 0.8.51 (#2277).
 *
 * The case that matters most is the trigger. A `pull_request: closed` run
 * carries the PR's head sha and is still in progress while the command reads,
 * and `ciReadingFor` refuses a reading with any run in progress, so that
 * workflow would write UNMEASURED on every merge. `pull_request_target` runs
 * carry the base sha, so it is never one of the runs read.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { CLI_COMMANDS } from "../lib/cli-commands";
import { actionRef } from "../lib/workflow-actions";
import {
  CI_READING_COMMAND,
  CI_READING_JOB,
  CI_READING_WORKFLOW_FILE,
  buildCiReadingScript,
} from "../lib/scaffold/ci-reading-workflow";
import { createCiWorkflows } from "../lib/scaffold/steps";
import { workflowCensus } from "../lib/scaffold/workflow-census";

const ROOT = join(import.meta.dir, "..");

/** Scaffold a throwaway consumer and hand back the generated ci-reading.yml. */
function generated(): string {
  const root = mkdtempSync(join(tmpdir(), "rg-ci-reading-wf-"));
  try {
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" } }),
    );
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));
    createCiWorkflows(root, [], { force: true });
    const path = join(root, ".github", "workflows", CI_READING_WORKFLOW_FILE);
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("#1046: scaffold emits ci-reading.yml as an owned workflow", () => {
  const yml = generated();
  const doc = (yml ? Bun.YAML.parse(yml) : {}) as any;
  const job = (): any => doc.jobs?.[CI_READING_JOB] ?? {};
  const steps = (): any[] => job().steps ?? [];

  test("a consumer's scaffold writes it, stamped as the harness's, with one job", () => {
    expect(yml, `scaffold wrote no ${CI_READING_WORKFLOW_FILE}`).not.toBe("");
    expect(yml).toContain("generated-sha:");
    expect(Object.keys(doc.jobs ?? {})).toEqual([CI_READING_JOB]);
  });

  test("it runs on a pull request CLOSING under pull_request_target — never pull_request, whose run is still in progress while it reads", () => {
    expect(Object.keys(doc.on)).toEqual(["pull_request_target"]);
    expect(doc.on.pull_request_target.types).toEqual(["closed"]);
  });

  test("it reads only a MERGED pull request, and the guard is on the job", () => {
    expect(String(job().if)).toBe("github.event.pull_request.merged == true");
  });

  test("its token reads runs, jobs and the pull request, and writes nothing", () => {
    expect(doc.permissions).toEqual({ actions: "read", contents: "read", "pull-requests": "read" });
  });

  test("the number arrives through env, never interpolated into the script", () => {
    const run = steps().find(s => String(s.run ?? "").includes(CI_READING_COMMAND));
    expect(run?.env?.PR).toBe("${{ github.event.pull_request.number }}");
    expect(String(run?.run)).not.toContain("${{");
    expect(yml, "no step may check out the pull request's head").not.toMatch(/github\.(event\.pull_request\.head|head_ref)|^\s+(ref|repository):/m);
  });

  test("it calls the published CLI with the markdown format, never a script path", () => {
    const runs = steps().map(s => String(s.run ?? "")).join("\n");
    expect(runs).toMatch(new RegExp(`bunx rungate@\\S+ ${CI_READING_COMMAND} --pr "\\$PR" --format markdown`));
    expect(runs, "a consumer has node_modules/rungate, not scripts/").not.toContain("bun scripts/");
    expect(CI_READING_COMMAND in CLI_COMMANDS, "the workflow calls a command the CLI does not register").toBe(true);
  });

  test("it writes the job summary and posts nothing to the pull request", () => {
    const runs = steps().map(s => String(s.run ?? "")).join("\n");
    expect(runs).toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(runs, "Jason's 2026-11-16 decision: nothing is posted to the PR").not.toMatch(/gh pr comment|gh api|issues\/\S*comments/);
  });

  test("every action is the reference lib/workflow-actions.ts declares for it", () => {
    const uses = steps().map(s => s.uses).filter(Boolean) as string[];
    expect(uses.map(u => u.split("@")[0])).toEqual(["actions/checkout", "oven-sh/setup-bun"]);
    expect(uses.filter(u => u !== actionRef(u.split("@")[0]!).split(" #")[0])).toEqual([]);
  });

  test("this repository's copy is the generated one, untouched", () => {
    const row = workflowCensus(ROOT).files.find(f => f.name === CI_READING_WORKFLOW_FILE);
    expect(row?.status, row?.detail).toBe("generated-and-unchanged");
  });
});

/**
 * The step's `run:` body, executed as Actions runs it (`bash -e`), with a fake
 * `bunx` that records its arguments and prints a reading.
 */
describe("#1046: a reading never fails the run, and UNMEASURED is never silent", () => {
  function runWith(bunxBody: string, extraEnv: Record<string, string> = {}): { status: number | null; out: string; calls: string; summary: string } {
    const dir = mkdtempSync(join(tmpdir(), "rg-ci-reading-step-"));
    try {
      const log = join(dir, "calls.log");
      const summary = join(dir, "summary.md");
      writeFileSync(join(dir, "bunx"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n${bunxBody}\n`, { mode: 0o755 });
      const r = spawnSync("bash", ["-e", "-c", buildCiReadingScript("9.9.9")], {
        env: { PATH: `${dir}:${process.env.PATH}`, PR: "42", GITHUB_STEP_SUMMARY: summary, CI_READING_SLEEP: "0", ...extraEnv },
        encoding: "utf-8",
      });
      return {
        status: r.status,
        out: `${r.stdout}${r.stderr}`,
        calls: existsSync(log) ? readFileSync(log, "utf-8") : "",
        summary: existsSync(summary) ? readFileSync(summary, "utf-8") : "",
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a MEASURED reading is appended to the summary with no warning — the control", () => {
    // Without this, the case below passes against a step that warns on every run.
    const r = runWith(`echo '### CI reading — #42'; echo '| ai-review / review | 5m 30s | 1 |'; exit 0`);
    expect(r.calls.trim()).toBe(`rungate@9.9.9 ${CI_READING_COMMAND} --pr 42 --format markdown`);
    expect(r.summary).toContain("### CI reading — #42");
    expect(r.summary).toContain("| ai-review / review | 5m 30s | 1 |");
    expect(r.out).not.toContain("::warning::");
    expect(r.status).toBe(0);
  });

  test("an UNMEASURED reading exits 0, is written to the summary, and raises a warning naming UNMEASURED", () => {
    const r = runWith(`echo '### CI reading — #42'; echo ''; echo 'UNMEASURED — run 7 attempt 1 is in_progress'; exit 0`);
    expect(r.summary).toContain("UNMEASURED — run 7 attempt 1 is in_progress");
    expect(r.out).toMatch(/::warning::UNMEASURED/);
    expect(r.status).toBe(0);
  });

  test("the command refusing its arguments is red and writes no summary — the tool is broken, not a reading taken", () => {
    const r = runWith(`echo 'ci-reading: --pr needs a number' >&2; exit 2`);
    expect(r.status).not.toBe(0);
    expect(r.summary).toBe("");
  });
});

/**
 * ai-review-unmeasured.yml fires on workflow_run and carries the PR's head sha,
 * and no merge waits for it, so one run can still be open when this workflow
 * reads. That single refusal is retried; every other UNMEASURED is final.
 */
describe("#1046: only the open-run refusal is retried", () => {
  function runCounting(openRuns: number, reason: string): { status: number | null; out: string; summary: string; calls: number } {
    const dir = mkdtempSync(join(tmpdir(), "rg-ci-reading-retry-"));
    try {
      const count = join(dir, "count");
      const summary = join(dir, "summary.md");
      writeFileSync(count, "0");
      writeFileSync(
        join(dir, "bunx"),
        `#!/bin/sh\nn=$(($(cat "${count}") + 1)); echo $n > "${count}"\n` +
          `if [ "$n" -le ${openRuns} ]; then printf '### CI reading — #42\\n\\nUNMEASURED — ${reason}\\n'; else printf '### CI reading — #42\\n\\n| ai-review / review | 5m 30s | 1 |\\n'; fi\n`,
        { mode: 0o755 },
      );
      const r = spawnSync("bash", ["-e", "-c", buildCiReadingScript("9.9.9")], {
        env: { PATH: `${dir}:${process.env.PATH}`, PR: "42", GITHUB_STEP_SUMMARY: summary, CI_READING_SLEEP: "0", CI_READING_TRIES: "4" },
        encoding: "utf-8",
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, summary: readFileSync(summary, "utf-8"), calls: Number(readFileSync(count, "utf-8")) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a run still in progress is retried until the reading is taken, and the summary holds the final one only", () => {
    const r = runCounting(2, "run 7 attempt 1 is in_progress");
    expect(r.calls).toBe(3);
    expect(r.summary).toContain("| ai-review / review | 5m 30s | 1 |");
    expect(r.summary).not.toContain("UNMEASURED");
    expect(r.out).not.toContain("::warning::");
    expect(r.status).toBe(0);
  });

  test("the retry is bounded: a run that never completes ends UNMEASURED with a warning after the last try", () => {
    const r = runCounting(99, "run 7 attempt 1 is in_progress");
    expect(r.calls).toBe(4);
    expect(r.summary).toContain("UNMEASURED — run 7 attempt 1 is in_progress");
    expect(r.out).toMatch(/::warning::UNMEASURED/);
    expect(r.status).toBe(0);
  });

  test("any other UNMEASURED reason is final on the first try — the control", () => {
    // Without this, the retry cases pass against a step that retries every UNMEASURED.
    const r = runCounting(99, "the pull request is not merged");
    expect(r.calls).toBe(1);
    expect(r.out).toMatch(/::warning::UNMEASURED/);
    expect(r.status).toBe(0);
  });
});
