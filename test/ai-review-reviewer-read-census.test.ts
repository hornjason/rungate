/**
 * Covers CRC-M13 (CODE-REVIEW-CONVERGENCE-SPEC.md): whether the reviewer READ
 * anything is recorded, separately from whether it WROTE anything. The
 * required reviewer reports the tool-call census on the no-payload route.
 *
 * #3132. `lib/review-execution-reading.ts` computes `toolCallsByName` and
 * `NO_TOOL_CALLS`, and since #3121 (rungate 0.8.51) the CLI publishes it as
 * `rungate read-review-execution`. Until this change nothing called it. The
 * generated report step (`buildReviewRunScript`) now runs it on both routes
 * where no findings payload exists: the action succeeded and wrote nothing,
 * and the action failed and wrote nothing. It runs once per review run,
 * over the merge step's every-run list, and prints each run's report as one
 * `AI review reading` annotation.
 *
 * The census is a sentence and never a verdict. The reader exits non-zero on
 * every UNMEASURED reading, and on this route every reading is UNMEASURED.
 * The required reviewer posts no GitHub review and has no gather step, so
 * the reader always adds REVIEW_COUNT_UNAVAILABLE and DIFF_SCOPE_UNAVAILABLE.
 * So the step never reads the reader's exit code, and RC-4 asserts that the
 * route's exit is the same whether the reader ran (and refused, exit 1) or
 * could not run at all (exit 127).
 *
 * The reader is not stubbed. `bunx` is: a shim on PATH that checks the pin
 * and runs the script `CLI_COMMANDS` registers for the step's command, from
 * this tree. So these cases bind the step to the reader's real output format.
 * RC-10 holds that the command is registered and its script is in
 * `package.json`'s `files`, the two things publishing it takes.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { declaredBunVersion, setupBunEnv, setupBunWith } from "../lib/bun-version";
import { CLAUDE_CODE_ACTION } from "../lib/claude-code-action";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { GOOGLE_AUTH_ACTION } from "../lib/google-auth-action";
import type { VertexCiDecision } from "../lib/scaffold/ai-review-step";
import {
  AI_REVIEW_EVERY_RUN_LIST_VAR,
  AI_REVIEW_EXECUTION_FILE_VAR,
  AI_REVIEW_FINDINGS_PATH_VAR,
  AI_REVIEW_JOB,
  AI_REVIEW_MERGE_STEP_ID,
  AI_REVIEW_OVERRIDE_VALUE,
  AI_REVIEW_OVERRIDE_VAR,
  AI_REVIEW_READING_COMMAND,
  AI_REVIEW_READING_TITLE,
  AI_REVIEW_REQUIRED_EXIT,
  AI_REVIEW_RUN_STEP_ID,
  AI_REVIEW_UNMEASURED_TITLE,
  AI_REVIEW_WORKFLOW_FILE,
  buildReviewRunScript,
  buildReviewRunStep,
} from "../lib/scaffold/ai-review-step";
import { actionRef } from "../lib/workflow-actions";
import { stubBunx, stubBunxAbsent } from "./helpers/stub-bunx";

/** A fixture pin, never the real one, so the shim can check the step passed it. */
const FIXTURE_VERSION = "0.0.0-fixture";

/** The script the registry runs for the step's command, or a path that does not exist. */
const READER_SCRIPT = CLI_COMMANDS[AI_REVIEW_READING_COMMAND]?.script ?? "<unregistered>";
const READER = join(import.meta.dir, "..", READER_SCRIPT);

const scratch: string[] = [];
afterAll(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-census-"));
  scratch.push(dir);
  return dir;
}

/**
 * A `bunx` that answers `rungate@<fixture pin> read-review-execution …` with
 * this tree's reader, and anything else with 127, the code a missing command
 * gets. A step that drops or changes the pin reads as a reader that could not
 * run.
 */
const READER_PATH = stubBunx(
  [
    `if [ "$1" = "rungate@${FIXTURE_VERSION}" ] && [ "$2" = "${AI_REVIEW_READING_COMMAND}" ]; then`,
    `  shift 2`,
    `  exec "${process.execPath}" "${READER}" "$@"`,
    `fi`,
    `exit 127`,
  ].join("\n"),
);

/** The execution file as the action writes it: an array of SDK messages. */
function transcript(toolNames: string[], subtype = "success"): string {
  return JSON.stringify(
    [
      { type: "system", subtype: "init", session_id: "s-3132" },
      {
        type: "assistant",
        session_id: "s-3132",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "reviewing" },
            ...toolNames.map((name, i) => ({ type: "tool_use", id: `toolu_${i}`, name, input: {} })),
          ],
        },
      },
      { type: "result", subtype, is_error: false, num_turns: 7, permission_denials: [] },
    ],
    null,
    2,
  );
}

interface Run {
  code: number;
  out: string;
  err: string;
}

/**
 * Drive the real report script. `execution` is the round's reported
 * transcript, `null` for an output the action never set. `everyRun`, when
 * given, is the merge step's every-run list: one transcript per line, `null`
 * for a run with none (an empty line, as the merge writes it).
 */
function runReport(opts: {
  outcome: "success" | "failure";
  payload: string | null;
  execution: string | null;
  everyRun?: (string | null)[];
  path?: string;
  waive?: boolean;
}): Run {
  const dir = scratchDir();
  const scriptPath = join(dir, "report.sh");
  writeFileSync(scriptPath, buildReviewRunScript(FIXTURE_VERSION));

  const findings = join(dir, "findings.json");
  if (opts.payload !== null) writeFileSync(findings, opts.payload);

  const env: Record<string, string> = {
    PATH: opts.path ?? READER_PATH,
    AI_REVIEW_MODE: "vertex",
    AI_REVIEW_ACTION_OUTCOME: opts.outcome,
    [AI_REVIEW_FINDINGS_PATH_VAR]: findings,
    GITHUB_OUTPUT: join(dir, "github_output"),
    RUNNER_TEMP: dir,
  };
  if (opts.execution !== null) {
    const exec = join(dir, "claude-execution-output.json");
    writeFileSync(exec, opts.execution);
    env[AI_REVIEW_EXECUTION_FILE_VAR] = exec;
  }
  if (opts.everyRun) {
    const lines = opts.everyRun.map((t, i) => {
      if (t === null) return "";
      const p = join(dir, `run-${i + 1}.json`);
      writeFileSync(p, t);
      return p;
    });
    const list = join(dir, "every-run.txt");
    writeFileSync(list, `${lines.join("\n")}\n`);
    env[AI_REVIEW_EVERY_RUN_LIST_VAR] = list;
  }
  if (opts.waive) env[AI_REVIEW_OVERRIDE_VAR] = AI_REVIEW_OVERRIDE_VALUE;

  const r = Bun.spawnSync(["bash", "-e", scriptPath], { cwd: dir, env });
  return {
    code: r.exitCode,
    out: new TextDecoder().decode(r.stdout),
    err: new TextDecoder().decode(r.stderr),
  };
}

/** Every `AI review reading` annotation the run printed, decoded. */
function readings(run: Run): string[] {
  const prefix = `::notice title=${AI_REVIEW_READING_TITLE}::`;
  return run.out
    .split("\n")
    .filter(l => l.startsWith(prefix))
    .map(l => l.slice(prefix.length).replaceAll("%0A", "\n").replaceAll("%0D", "\r").replaceAll("%25", "%"));
}

const PAYLOAD = JSON.stringify({ findings: [], verdict: "PASS" });

describe("CRC-M13: the required reviewer reports the tool-call census on the no-payload route", () => {
  test("RC-1: the action succeeded with no payload, so the census names each tool the reviewer called", () => {
    const run = runReport({ outcome: "success", payload: null, execution: transcript(["Grep", "Read", "Grep"]) });
    const r = readings(run);
    expect(r, run.out + run.err).toHaveLength(1);
    expect(r[0]).toContain("tool calls: 3 (Grep×2, Read×1)");
    expect(r[0]).toContain("(reader exit 1)");
    // The route's own warning still prints, and the verdict is unchanged.
    expect(run.out).toContain(`::warning title=${AI_REVIEW_UNMEASURED_TITLE}::`);
    expect(run.code).toBe(AI_REVIEW_REQUIRED_EXIT);
  });

  test("RC-2: a reviewer that called no tool reads NO_TOOL_CALLS, apart from having written nothing", () => {
    const run = runReport({ outcome: "success", payload: null, execution: transcript([]) });
    const r = readings(run);
    expect(r, run.out + run.err).toHaveLength(1);
    expect(r[0]).toContain("tool calls: 0");
    expect(r[0]).toContain("NO_TOOL_CALLS");
  });

  test("RC-3: the action failed with no payload, and the census still prints", () => {
    const run = runReport({ outcome: "failure", payload: null, execution: transcript(["Read"], "error_during_execution") });
    const r = readings(run);
    expect(r, run.out + run.err).toHaveLength(1);
    expect(r[0]).toContain("tool calls: 1 (Read×1)");
    expect(run.code).toBe(AI_REVIEW_REQUIRED_EXIT);
  });

  test("RC-4: the reader never moves the exit code, waived or not, whether it ran or not", () => {
    for (const outcome of ["success", "failure"] as const) {
      for (const waive of [false, true]) {
        const codes = [READER_PATH, stubBunxAbsent()].map(
          path => runReport({ outcome, payload: null, execution: transcript(["Read"]), path, waive }).code,
        );
        const expected = waive ? 0 : AI_REVIEW_REQUIRED_EXIT;
        expect(codes, `outcome ${outcome}, waive ${waive}`).toEqual([expected, expected]);
      }
    }
  });

  test("RC-5: a reader that could not run is named as such, never as a census", () => {
    const run = runReport({ outcome: "success", payload: null, execution: transcript(["Read"]), path: stubBunxAbsent() });
    const r = readings(run);
    expect(r, run.out + run.err).toHaveLength(1);
    expect(r[0]).toContain("exit 127");
    expect(r[0]).toContain("the reader printed nothing");
    expect(r[0]).not.toContain("tool calls:");
  });

  test("RC-6: one reading per run, from the every-run list, and a run with no transcript reads ABSENT", () => {
    const run = runReport({
      outcome: "success",
      payload: null,
      execution: transcript(["Read"]),
      everyRun: [transcript(["Read", "Read"]), null, transcript([])],
    });
    const r = readings(run);
    expect(r, run.out + run.err).toHaveLength(3);
    expect(r[0]).toContain("run 1 of 3");
    expect(r[0]).toContain("tool calls: 2 (Read×2)");
    expect(r[1]).toContain("run 2 of 3");
    expect(r[1]).toContain("EXECUTION_FILE_ABSENT");
    expect(r[2]).toContain("run 3 of 3");
    expect(r[2]).toContain("NO_TOOL_CALLS");
  });

  test("RC-7: the reader's own error annotation is not re-emitted under its title", () => {
    const run = runReport({ outcome: "success", payload: null, execution: transcript(["Read"]) });
    expect(run.out + run.err).not.toContain("Claude review UNMEASURED");
  });

  test("RC-8: a failed action that left a payload is not the no-payload route, and prints no census", () => {
    const run = runReport({ outcome: "failure", payload: PAYLOAD, execution: transcript(["Read"]) });
    expect(readings(run), run.out + run.err).toHaveLength(0);
    expect(run.code).toBe(AI_REVIEW_REQUIRED_EXIT);
  });
});

const VERTEX: VertexCiDecision = {
  config: {
    project: "fixture-project",
    region: "global",
    workloadIdentityProvider: "projects/1/locations/global/workloadIdentityPools/p/providers/g",
  },
  reason: "fixture",
} as VertexCiDecision;

function reportStep(yaml: string): any {
  const doc = Bun.YAML.parse(yaml) as any;
  const steps = doc?.jobs?.[AI_REVIEW_JOB]?.steps ?? [];
  const found = steps.find((s: any) => s?.id === AI_REVIEW_RUN_STEP_ID);
  expect(found, `no step with id ${AI_REVIEW_RUN_STEP_ID}`).toBeDefined();
  return found;
}

describe("CRC-M13: the report step is handed every run's transcript", () => {
  const generated = reportStep(
    `jobs:\n  ${AI_REVIEW_JOB}:\n    runs-on: ubuntu-latest\n    steps:\n${buildReviewRunStep(
      VERTEX,
      {
        checkout: actionRef("actions/checkout"),
        auth: actionRef(GOOGLE_AUTH_ACTION),
        review: actionRef(CLAUDE_CODE_ACTION),
        setupBun: actionRef("oven-sh/setup-bun"),
        uploadArtifact: actionRef("actions/upload-artifact"),
        setupBunWith: setupBunWith(declaredBunVersion(join(import.meta.dir, "..")), "    "),
        setupBunEnv: setupBunEnv("  "),
      },
      FIXTURE_VERSION,
    )}`,
  );
  const committed = reportStep(
    readFileSync(join(import.meta.dir, "..", ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "utf-8"),
  );

  test("RC-9: the generated and committed report steps bind the every-run list and call the reader", () => {
    const binding = `\${{ steps.${AI_REVIEW_MERGE_STEP_ID}.outputs.every_run_list }}`;
    for (const [name, step] of [
      ["generated", generated],
      ["committed", committed],
    ] as const) {
      expect(step.env?.[AI_REVIEW_EVERY_RUN_LIST_VAR], name).toBe(binding);
      expect(step.run, name).toContain(` ${AI_REVIEW_READING_COMMAND} --execution-file `);
    }
  });

  test("RC-10: the command the step calls is published: registered, and its script ships", () => {
    expect(Object.hasOwn(CLI_COMMANDS, AI_REVIEW_READING_COMMAND)).toBe(true);
    const files: string[] = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf-8")).files;
    expect(files, `package.json files does not ship ${READER_SCRIPT}`).toContain(READER_SCRIPT);
  });
});
