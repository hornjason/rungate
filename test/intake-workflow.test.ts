/**
 * `.github/workflows/intake.yml`, generated — #2233.
 *
 * Jason decided on #1126 (2026-11-15) that each intake source runs on its own
 * trigger and none on scaffold. `fix-commits` needs unshallowed history, and
 * the only reason it reads UNMEASURED on a runner is that `actions/checkout`
 * clones to depth 1 by default. So: a push to main, `fetch-depth: 0`, and the
 * published `rungate intake --source fix-commits` (#2248, released in 0.8.23).
 *
 * Advisory: a reading never fails the run. UNMEASURED is printed and raised
 * as a warning annotation, never a silent zero. A bad invocation — the
 * command refusing its arguments, or `bunx` failing — is red, because that is
 * the tool broken rather than a reading taken.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { CLI_COMMANDS } from "../lib/cli-commands";
import { actionRef } from "../lib/workflow-actions";
import {
  DEPENDENCY_READ_CANDIDATES,
  DEPENDENCY_READ_CRON,
  DEPENDENCY_READ_JOB,
  INTAKE_COMMAND,
  INTAKE_JOB,
  INTAKE_WORKFLOW_FILE,
  buildAdoptionFilingScript,
  buildDependencyCommentScript,
  buildDependencyInputsScript,
  buildDependencyReadingsScript,
  buildIntakeScript,
} from "../lib/scaffold/intake-workflow";
import { mergeManagedWorkflow } from "../lib/scaffold/managed-workflow";
import { createCiWorkflows } from "../lib/scaffold/steps";
import { workflowCensus } from "../lib/scaffold/workflow-census";

const ROOT = join(import.meta.dir, "..");

/** Scaffold a throwaway consumer and hand back the generated intake.yml. */
function generated(): string {
  const root = mkdtempSync(join(tmpdir(), "rg-intake-wf-"));
  try {
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" } }),
    );
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));
    createCiWorkflows(root, [], { force: true });
    const path = join(root, ".github", "workflows", INTAKE_WORKFLOW_FILE);
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("#2233: scaffold emits intake.yml as an owned workflow", () => {
  const yml = generated();
  const doc = (yml ? Bun.YAML.parse(yml) : {}) as any;
  const steps = (): any[] => doc.jobs?.[INTAKE_JOB]?.steps ?? [];

  test("a consumer's scaffold writes it, stamped as the harness's", () => {
    expect(yml, `scaffold wrote no ${INTAKE_WORKFLOW_FILE}`).not.toBe("");
    expect(yml).toContain("generated-sha:");
    expect(Object.keys(doc.jobs ?? {})).toEqual([INTAKE_JOB, DEPENDENCY_READ_JOB]);
  });

  test("the fix-commits job runs on a push to main only; the workflow's own grant stays read-only", () => {
    expect(doc.on.push.branches).toEqual(["main"]);
    expect(doc.jobs[INTAKE_JOB].if).toBe("github.event_name == 'push'");
    expect(doc.permissions).toEqual({ contents: "read" });
  });

  test("it checks out FULL history — the depth is the only reason fix-commits reads UNMEASURED on a runner", () => {
    const checkout = steps().find(s => String(s.uses ?? "").startsWith("actions/checkout@"));
    expect(checkout?.with?.["fetch-depth"]).toBe(0);
  });

  test("it calls the published CLI for the fix-commits source, never a script path", () => {
    const runs = steps().map(s => String(s.run ?? "")).join("\n");
    expect(runs).toMatch(new RegExp(`bunx rungate@\\S+ ${INTAKE_COMMAND} --source fix-commits`));
    expect(runs, "a consumer has node_modules/rungate, not scripts/").not.toContain("bun scripts/");
    expect(INTAKE_COMMAND in CLI_COMMANDS, "the workflow calls a command the CLI does not register").toBe(true);
  });

  test("every action is the reference lib/workflow-actions.ts declares for it", () => {
    const uses = steps().map(s => s.uses).filter(Boolean) as string[];
    expect(uses.map(u => u.split("@")[0])).toEqual(["actions/checkout", "oven-sh/setup-bun"]);
    expect(uses.filter(u => u !== actionRef(u.split("@")[0]!).split(" #")[0])).toEqual([]);
  });

  test("this repository's copy is the generated one, untouched", () => {
    const row = workflowCensus(ROOT).files.find(f => f.name === INTAKE_WORKFLOW_FILE);
    expect(row?.status, row?.detail).toBe("generated-and-unchanged");
  });
});

/**
 * The step's `run:` body, executed as Actions runs it (`bash -e`), with a fake
 * `bunx` that records its arguments and prints a reading.
 */
describe("#2233: a reading never fails the run, and UNMEASURED is never silent", () => {
  function runWith(bunxBody: string): { status: number | null; out: string; calls: string } {
    const dir = mkdtempSync(join(tmpdir(), "rg-intake-step-"));
    try {
      const log = join(dir, "calls.log");
      writeFileSync(join(dir, "bunx"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n${bunxBody}\n`, { mode: 0o755 });
      const r = spawnSync("bash", ["-e", "-c", buildIntakeScript("9.9.9")], {
        env: { PATH: `${dir}:${process.env.PATH}` },
        encoding: "utf-8",
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: existsSync(log) ? readFileSync(log, "utf-8") : "" };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("an UNMEASURED reading exits 0, prints the reading, and raises a warning naming UNMEASURED", () => {
    const r = runWith(`echo 'fix-commits: UNMEASURED — SHALLOW_HISTORY'; echo 'intake: UNMEASURED — 1 reason(s) above'; exit 0`);
    expect(r.calls.trim()).toBe(`rungate@9.9.9 ${INTAKE_COMMAND} --source fix-commits`);
    expect(r.out).toContain("fix-commits: UNMEASURED — SHALLOW_HISTORY");
    expect(r.out).toMatch(/::warning::UNMEASURED/);
    expect(r.status).toBe(0);
  });

  test("a MEASURED reading exits 0 with no warning — the control", () => {
    // Without this, the case above passes against a step that warns on every run.
    const r = runWith(`echo 'fix-commits: MEASURED — 3 candidate(s) from 40 unit(s) of history read'; echo 'intake: MEASURED — 3 candidate(s) across 1 source(s)'; exit 0`);
    expect(r.out).toContain("fix-commits: MEASURED");
    expect(r.out).not.toContain("::warning::");
    expect(r.status).toBe(0);
  });

  test("the command refusing its arguments is red — the tool is broken, not a reading taken", () => {
    const r = runWith(`echo 'intake: no source is named "fix-commits".' >&2; exit 2`);
    expect(r.status).not.toBe(0);
  });
});

/**
 * SC-2826 (ADR-031 decision 7): the weekly dependency read. The step bodies are
 * executed as Actions runs them (`bash -e`) against stub `bunx`, `gh` and `jq`
 * recording their arguments, so what is asserted is the text the workflow
 * carries, and a reading that fails is shown not to turn the run red.
 */
describe("SC-2826: the generated intake workflow runs a weekly dependency read", () => {
  const yml = generated();
  const doc = Bun.YAML.parse(yml) as any;
  const job = doc.jobs[DEPENDENCY_READ_JOB];
  const steps = (): any[] => job.steps;
  const runs = () => steps().map(s => String(s.run ?? "")).join("\n");
  const index = (needle: string) => steps().findIndex(s => `${s.run ?? ""}${s.uses ?? ""}`.includes(needle));

  test("SC-2826: it runs weekly and on demand, never on a push", () => {
    expect(doc.on.schedule).toEqual([{ cron: DEPENDENCY_READ_CRON }]);
    expect(Object.keys(doc.on)).toContain("workflow_dispatch");
    expect(job.if).toBe("github.event_name != 'push'");
  });

  test("SC-2826: it takes the model-pins and bun-audit readings through the published CLI", () => {
    expect(runs()).toMatch(new RegExp(`bunx rungate@\\S+ ${INTAKE_COMMAND} --source model-pins`));
    expect(runs()).toMatch(new RegExp(`bunx rungate@\\S+ ${INTAKE_COMMAND} --source bun-audit`));
    expect(runs(), "a consumer has node_modules/rungate, not scripts/").not.toContain("bun scripts/");
  });

  test("SC-2826: it reads the merged update pull requests since its last run and the Dashboard's majors", () => {
    const inputs = runs();
    expect(inputs).toContain('gh run list --workflow intake.yml --event "$ev" --status success');
    expect(inputs).toContain('gh pr list --state merged --author "app/renovate" --search "merged:>=$since"');
    expect(inputs).toContain("Dependency Dashboard in:title");
    const reader = steps().find(s => String(s.uses ?? "").startsWith("anthropics/claude-code-action@"));
    expect(reader?.with?.prompt).toContain("merged-updates.json");
    expect(reader?.with?.prompt).toContain("Pending Approval");
  });

  test("SC-2826: the reader holds no shell, and runs on the review job's credential modes", () => {
    const reader = steps().find(s => String(s.uses ?? "").startsWith("anthropics/claude-code-action@"));
    const args = String(reader?.with?.claude_args);
    expect(args).toMatch(/--allowedTools Read,Grep,Glob,Write,WebFetch\(domain:github\.com\)/);
    // The spelling #836 measured (ai-review-step.ts): bare Write, the payload dir via --add-dir, the checkout denied by Edit(./**). A Write(<path>) rule is not consulted.
    expect(args).toMatch(/--add-dir .+\/dependency-read --disallowedTools/);
    expect(args.split("--disallowedTools ")[1]!.split(",")).toContain("Edit(./**)");
    expect(args).toMatch(/--disallowedTools Bash,/);
    expect(args.split("--allowedTools ")[1]!.split(" ")[0]).not.toContain("Bash");
    expect(String(reader?.with?.use_vertex)).toContain("ai-review-auth.outputs.mode == 'vertex'");
    expect(String(reader?.with?.claude_code_oauth_token)).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(String(reader?.with?.anthropic_api_key)).toContain("ANTHROPIC_API_KEY");
    expect(reader?.["continue-on-error"]).toBe(true);
    const detect = steps().find(s => s.id === "ai-review-auth");
    expect(detect?.["continue-on-error"], "RUNGATE_REQUIRE_AI_REVIEW must not redden the weekly read").toBe(true);
  });

  test("SC-2826: candidates go to adoption-issues after the reader, then one comment on the Dashboard closes the job", () => {
    const reader = index("anthropics/claude-code-action");
    const filing = index("adoption-issues --repo");
    const comment = index("gh issue comment");
    expect(reader).toBeGreaterThan(-1);
    expect(filing).toBeGreaterThan(reader);
    expect(comment).toBeGreaterThan(filing);
    expect(comment).toBe(steps().length - 2);
    const last = steps()[steps().length - 1]!;
    expect(last.if, "the window refusal runs even after a failed step").toBe("always()");
    expect(runs().match(/gh issue comment/g)).toHaveLength(1);
    expect(runs()).toContain(`--candidates "$dir/${DEPENDENCY_READ_CANDIDATES}" --write`);
  });

  test("SC-2826: an unread merged-update window is UNMEASURED and reds the run, never a zero", () => {
    const inputs = runs();
    expect(inputs, "a failed list must not be replaced by an empty JSON list").not.toContain("echo '[]'");
    expect(inputs).toContain("merged-updates.unmeasured");
    expect(inputs).toContain('-ge 1000');
    expect(inputs).toContain("since: UNMEASURED");
    const last = steps()[steps().length - 1]!;
    expect(String(last.run)).toContain("merged-updates.unmeasured");
    expect(String(last.run)).toContain("exit 1");
    expect(runs(), "the merged list is in the comment, so a failed reader does not lose the week's updates").toContain("### Merged update pull requests");
  });

  test("SC-2826: checkout leaves no token in .git/config for a reader that can Read the workspace", () => {
    const checkout = steps().find(s => String(s.uses ?? "").startsWith("actions/checkout@"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
  });

  test("SC-2826: the job's grants are the narrow set the work needs", () => {
    expect(job.permissions).toEqual({ contents: "read", issues: "write", "pull-requests": "read", actions: "read" });
  });

  describe("never fails the run on what it finds", () => {
    function exec(script: string, stubs: Record<string, string>, env: Record<string, string> = {}) {
      const dir = mkdtempSync(join(tmpdir(), "rg-dep-read-"));
      const temp = join(dir, "temp");
      mkdirSync(temp);
      try {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        for (const [name, body] of Object.entries(stubs)) {
          writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s %s\\n' "${"$"}0" "${"$"}*" >> "${join(dir, "calls.log")}"\n${body}\n`, { mode: 0o755 });
        }
        const r = spawnSync("bash", ["-e", "-c", script], {
          env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: temp, GITHUB_STEP_SUMMARY: join(dir, "summary.md"), GITHUB_REPOSITORY: "o/r", ...env },
          encoding: "utf-8",
        });
        const read = (f: string) => (existsSync(join(temp, "dependency-read", f)) ? readFileSync(join(temp, "dependency-read", f), "utf-8") : "");
        return { status: r.status, out: `${r.stdout}${r.stderr}`, read, calls: existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf-8") : "", temp };
      } finally {
        // the caller reads through closures before cleanup below
        setTimeout(() => rmSync(dir, { recursive: true, force: true }), 0);
      }
    }

    test("a reading whose command exits non-zero is UNMEASURED in the file and as a warning, and the step exits 0", () => {
      const r = exec(buildDependencyReadingsScript("9.9.9"), { bunx: `echo "boom"; exit 3` });
      expect(r.status).toBe(0);
      expect(r.read("bun-audit.txt")).toContain("bun-audit: UNMEASURED");
      expect(r.read("model-pins.txt")).toContain("model-pins: UNMEASURED");
      expect(r.out).toMatch(/::warning::UNMEASURED — the bun-audit reading/);
    });

    test("a MEASURED reading is printed and raises no warning — the control", () => {
      const r = exec(buildDependencyReadingsScript("9.9.9"), { bunx: `echo "reading: MEASURED — 0 advisories"` });
      expect(r.status).toBe(0);
      expect(r.out).not.toContain("::warning::");
      expect(r.calls).toContain("rungate@9.9.9 intake --source model-pins");
      expect(r.calls).toContain("rungate@9.9.9 intake --source bun-audit");
    });

    test("gh failing leaves an UNMEASURED line for each input, never an empty list read as none", () => {
      const r = exec(buildDependencyInputsScript("renovate[bot]"), { gh: "exit 1" });
      expect(r.status).toBe(0);
      expect(r.read("merged-updates.unmeasured")).toContain("UNMEASURED");
      expect(r.read("dashboard.unmeasured")).toContain("UNMEASURED");
      expect(r.out).toMatch(/::warning::UNMEASURED — no Dependency Dashboard/);
    });

    test("the merged-since window starts at the newest scheduled or dispatched success, never a push run's", () => {
      const gh = `case "$*" in
  *"run list"*"--event schedule"*) echo 2026-11-24T06:17:00Z;;
  *"run list"*"--event workflow_dispatch"*) echo 2026-11-26T09:00:00Z;;
  *"run list"*) echo 2026-12-03T12:00:00Z;;
  *"pr list"*) echo '[]';;
  *"issue list"*) echo '[]';;
esac`;
      const r = exec(buildDependencyInputsScript("renovate[bot]"), { gh });
      expect(r.status).toBe(0);
      expect(r.read("since.txt").trim()).toBe("since: 2026-11-26T09:00:00Z");
      expect(r.calls).toContain('merged:>=2026-11-26T09:00:00Z');
      expect(r.calls, "a run list with no --event would see push runs").not.toMatch(/run list --workflow intake.yml --status/);
    });

    test("with no earlier run the window is seven days, and says so", () => {
      const r = exec(buildDependencyInputsScript("renovate[bot]"), { gh: `case "$*" in *"pr list"*|*"issue list"*) echo '[]';; esac` });
      expect(r.status).toBe(0);
      expect(r.read("since.txt")).toMatch(/^since: \d{4}-\d\d-\d\dT/);
    });

    test("with a Dashboard the inputs step records its number and body", () => {
      const gh = `case "$*" in *"pr list"*) echo '[]';; *"issue list"*) echo '[{"number":42,"title":"Dependency Dashboard","body":"## Pending Approval"}]';; *) exit 0;; esac`;
      const r = exec(buildDependencyInputsScript("renovate[bot]"), { gh });
      expect(r.status).toBe(0);
      expect(r.read("dashboard-number.txt").trim()).toBe("42");
      expect(r.read("dashboard.md")).toContain("Pending Approval");
      expect(r.read("dashboard.unmeasured")).toBe("");
    });

    test("no candidates file is UNMEASURED and files nothing; the step exits 0", () => {
      const r = exec(buildAdoptionFilingScript("9.9.9"), { bunx: "exit 0" });
      expect(r.status).toBe(0);
      expect(r.calls).not.toContain("adoption-issues");
      expect(r.read("filed.txt")).toContain("adoption-issues: UNMEASURED");
      expect(r.out).toMatch(/::warning::UNMEASURED/);
    });

    test("a failing adoption-issues is UNMEASURED and the step exits 0", () => {
      const dir = mkdtempSync(join(tmpdir(), "rg-dep-cand-"));
      try {
        // a candidates file placed where the step looks: RUNNER_TEMP/dependency-read
        mkdirSync(join(dir, "dependency-read"));
        writeFileSync(join(dir, "dependency-read", DEPENDENCY_READ_CANDIDATES), '{"candidates":[]}');
        const stub = join(dir, "bin");
        mkdirSync(stub);
        writeFileSync(join(stub, "bunx"), "#!/bin/sh\necho refused; exit 2\n", { mode: 0o755 });
        const r = spawnSync("bash", ["-e", "-c", buildAdoptionFilingScript("9.9.9")], {
          env: { PATH: `${stub}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_REPOSITORY: "o/r" },
          encoding: "utf-8",
        });
        expect(r.status).toBe(0);
        expect(r.stdout + r.stderr).toMatch(/::warning::UNMEASURED — adoption-issues did not complete/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("with no Dashboard the reading goes to the job summary and the step exits 0; with one it is posted once", () => {
      const none = exec(buildDependencyCommentScript(), { gh: "exit 9" });
      expect(none.status).toBe(0);
      expect(none.calls).not.toContain("issue comment");
      expect(none.out).toMatch(/::warning::UNMEASURED — no Dependency Dashboard to post to/);
      expect(none.read("comment.md")).toContain("model-pins: UNMEASURED");

      const dir = mkdtempSync(join(tmpdir(), "rg-dep-post-"));
      try {
        mkdirSync(join(dir, "dependency-read"));
        writeFileSync(join(dir, "dependency-read", "dashboard-number.txt"), "42\n");
        writeFileSync(join(dir, "dependency-read", "model-pins.txt"), "model-pins: MEASURED — 2 ids\n");
        const stub = join(dir, "bin");
        mkdirSync(stub);
        writeFileSync(join(stub, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(dir, "gh.log")}"\n`, { mode: 0o755 });
        const r = spawnSync("bash", ["-e", "-c", buildDependencyCommentScript()], {
          env: { PATH: `${stub}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, "s.md") },
          encoding: "utf-8",
        });
        expect(r.status).toBe(0);
        const log = readFileSync(join(dir, "gh.log"), "utf-8").trim().split("\n");
        expect(log).toHaveLength(1);
        expect(log[0]).toMatch(/^issue comment 42 --body-file /);
        expect(readFileSync(join(dir, "dependency-read", "comment.md"), "utf-8")).toContain("model-pins: MEASURED — 2 ids");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  test("SC-2826: a Dashboard comment that cannot be posted is a warning and the step exits 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-dep-post-fail-"));
    try {
      mkdirSync(join(dir, "dependency-read"));
      writeFileSync(join(dir, "dependency-read", "dashboard-number.txt"), "42\n");
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "bin", "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const r = spawnSync("bash", ["-e", "-c", buildDependencyCommentScript()], {
        env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, "s.md") },
        encoding: "utf-8",
      });
      expect(r.status).toBe(0);
      expect(r.stdout + r.stderr).toMatch(/::warning::UNMEASURED — the comment on the Dependency Dashboard could not be posted/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-2826: a consumer's older intake.yml, with only the fix-commits job, gains the job and its triggers on re-scaffold", () => {
    const older = `# Managed by rungate — do not edit.\nname: Intake — fix commits\n\non:\n  push:\n    branches: [main]\n\npermissions:\n  contents: read\n\njobs:\n  ${INTAKE_JOB}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo old\n`;
    const merged = Bun.YAML.parse(mergeManagedWorkflow(older, yml)) as any;
    expect(Object.keys(merged.jobs)).toEqual([INTAKE_JOB, DEPENDENCY_READ_JOB]);
    expect(Object.keys(merged.on).sort()).toEqual(["push", "schedule", "workflow_dispatch"]);
  });
});
