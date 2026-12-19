/**
 * #4931: a one-process suite on every push to main, read by the rehearsal's
 * rule. Sharded CI never puts every test file in one bun process, so a test
 * that leaks into another file (#4603, #4827) reached main green and was first
 * seen when it refused a release candidate. Serves no criterion: lane goal 2's
 * release-process reading.
 *
 * Two halves: `suiteReportReading` over planted bun reports (and the script
 * spawned over a report file, against a mutant whose exit code is zeroed), and
 * the workflow's shape read from the file.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { EXPECTED_FAIL_NAMES, REFUSE_EXIT, suiteReportReading } from "../scripts/release-rehearsal-read";

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "release-rehearsal-read.ts");
const WORKFLOW = join(ROOT, ".github", "workflows", "one-process-suite.yml");
const [CASE_A, CASE_B] = [...EXPECTED_FAIL_NAMES];

/** The workflow with comment lines and trailing comments gone (release-guard.test.ts does the same). */
const workflowSteps = (src: string): string =>
  src
    .split("\n")
    .filter(l => !l.trimStart().startsWith("#"))
    .map(l => (l.includes(" #") ? l.slice(0, l.indexOf(" #")).trimEnd() : l))
    .join("\n");

/** The lines indented under a top-level key, trimmed: `keyLines(body, "on")`. */
function keyLines(body: string, key: string): string[] {
  const lines = body.split("\n");
  const at = lines.indexOf(`${key}:`);
  if (at < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (l.trim() === "") continue;
    if (!l.startsWith(" ")) break;
    out.push(l.trim());
  }
  return out;
}

/** One string per step. */
function stepBlocks(src: string): string[] {
  const out: string[] = [];
  for (const line of workflowSteps(src).split("\n")) {
    if (line.trim() === "") continue;
    if (/^      - /.test(line)) out.push(line);
    else if (out.length > 0 && /^        /.test(line)) out[out.length - 1] += `\n${line}`;
  }
  return out;
}

/** A bun report as suite-shell prints it: no gh prefix, the summary at the end. */
function report(fails: string[], summary: { fail?: number; ran?: boolean; errors?: number } = {}): string {
  const lines = ["bun test v1.3.14", "", "test/a.test.ts:", "(pass) a > one [1.00ms]"];
  for (const f of fails) lines.push(`error: expect(received).toBe(expected)`, `(fail) ${f} [2.00ms]`);
  lines.push("", " 600 pass", `${summary.fail ?? fails.length} fail`.padStart(8));
  if (summary.errors) lines.push(` ${summary.errors} error`);
  lines.push(" 1200 expect() calls");
  if (summary.ran !== false) lines.push(`Ran ${600 + fails.length} tests across 622 files. [1200.00s]`);
  return `${lines.join("\n")}\n`;
}

const LEAK = "test/code-map-scan-reading.test.ts > the scan reads every file > 621 against 622 files";

describe("suiteReportReading: the rehearsal's rule over a suite-shell report", () => {
  test("the #4827 failure (621 against 622 files) is refused, naming it", () => {
    const r = suiteReportReading(report([LEAK]));
    expect(r.reading).toBe("REFUSED");
    expect(r.detail).toContain(LEAK);
  });

  test("a failure beside the expected two is refused, naming only the other", () => {
    const r = suiteReportReading(report([CASE_A, LEAK, CASE_B]));
    expect(r.reading).toBe("REFUSED");
    expect(r.detail).toContain(LEAK);
    expect(r.detail).not.toContain(CASE_A);
  });

  test("a failure the summary counts but no (fail) line names is refused", () => {
    expect(suiteReportReading(report([], { fail: 1 })).reading).toBe("REFUSED");
  });

  test("an error outside any test is refused", () => {
    expect(suiteReportReading(report([], { errors: 1 })).reading).toBe("REFUSED");
  });

  test("no failure, or only the two expected names (either, or both), passes", () => {
    expect(suiteReportReading(report([])).reading).toBe("ACCEPTED");
    expect(suiteReportReading(report([CASE_A, CASE_B])).reading).toBe("ACCEPTED");
    expect(suiteReportReading(report([CASE_B])).reading).toBe("ACCEPTED");
  });

  test("an empty, truncated or summary-less report is UNMEASURED, never a pass", () => {
    expect(suiteReportReading("").reading).toBe("UNMEASURED");
    expect(suiteReportReading("   \n").reading).toBe("UNMEASURED");
    const full = report([]);
    expect(suiteReportReading(full.slice(0, full.indexOf(" 600 pass"))).reading).toBe("UNMEASURED");
    expect(suiteReportReading(report([], { ran: false })).reading).toBe("UNMEASURED");
  });
});

/** Run the script over a report file; `script` may be a mutant copy. */
function readReport(script: string, text: string | null): { code: number; out: string; err: string } {
  const dir = mkdtempSync(join(tmpdir(), "one-process-suite-"));
  try {
    const path = join(dir, "report.log");
    if (text !== null) writeFileSync(path, text);
    const r = Bun.spawnSync(["bun", script, "--report", path], { stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("release-rehearsal-read.ts --report", () => {
  const source = readFileSync(SCRIPT, "utf-8");
  const dir = mkdtempSync(join(tmpdir(), "one-process-suite-mutant-"));
  const mutant = join(dir, "mutant.ts");
  writeFileSync(mutant, source.replace("export const REFUSE_EXIT = 1;", "export const REFUSE_EXIT = 0;"));

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("the mutant differs, and the script has no relative import a copy would lose", () => {
    expect(readFileSync(mutant, "utf-8")).not.toBe(source);
    expect(source).not.toMatch(/from "\.\.?\//);
  });

  test("a leak is refused by the real script and passed by the exit-zeroed mutant", () => {
    const real = readReport(SCRIPT, report([LEAK]));
    expect(real.code, real.err).toBe(REFUSE_EXIT);
    expect(real.err).toContain(LEAK);
    expect(readReport(mutant, report([LEAK])).code).toBe(0);
  });

  test("a clean report exits 0, and a missing or empty file is refused as UNMEASURED", () => {
    expect(readReport(SCRIPT, report([CASE_A])).code).toBe(0);
    const missing = readReport(SCRIPT, null);
    expect(missing.code).toBe(REFUSE_EXIT);
    expect(missing.err).toContain("UNMEASURED");
    const empty = readReport(SCRIPT, "");
    expect(empty.code).toBe(REFUSE_EXIT);
    expect(empty.err).toContain("UNMEASURED");
  });

});

describe("the workflow", () => {
  const yml = () => readFileSync(WORKFLOW, "utf-8");
  const body = () => workflowSteps(yml());

  test("it triggers on push to main and workflow_dispatch, and cancels a superseded main run", () => {
    const on = keyLines(body(), "on");
    expect(on, "the `on:` block was not read").not.toEqual([]);
    expect(on).toEqual(["push:", "branches: [main]", "workflow_dispatch:"]);
    const concurrency = keyLines(body(), "concurrency");
    expect(concurrency.some(l => l.startsWith("group:"))).toBe(true);
    expect(concurrency).toContain("cancel-in-progress: true");
  });

  test("it runs `bun test` under suite-shell into a report file, then reads it with the rehearsal's reader", () => {
    const steps = stepBlocks(yml());
    expect(steps.length).toBeGreaterThanOrEqual(7);
    const suite = steps.findIndex(s => /bun test/.test(s));
    const read = steps.findIndex(s => /release-rehearsal-read\.ts --report/.test(s));
    expect(suite, "no step runs bun test").toBeGreaterThan(-1);
    expect(read, "no step reads the report").toBeGreaterThan(suite);
    expect(steps[suite]).toContain("shell: bash scripts/suite-shell.sh {0}");
    expect(steps[suite]).toMatch(/bun test > "\$REPORT" 2>&1/);
    // The suite step logs bun's status and exits 0 (a failing suite must still reach the reader); the reader decides.
    expect(steps[suite]).toContain('|| echo "bun test exited $?"');
    expect(steps[read]).toContain('"$REPORT"');
  });

  test("`runner` is read per step, never at job level, where it is not a context", () => {
    const job = body().split("\n").slice(body().split("\n").findIndex(l => l.startsWith("jobs:")));
    const firstStep = job.findIndex(l => l.trim() === "steps:");
    expect(firstStep, "the job has no steps").toBeGreaterThan(0);
    expect(job.slice(0, firstStep).join("\n")).not.toContain("runner.");
    expect(body()).toContain("runner.temp");
  });

  test("it can be neither a required check nor a writer: no token write, publish or tag", () => {
    expect(body()).not.toMatch(/continue-on-error/);
    expect(keyLines(body(), "permissions")).toEqual(["contents: read"]);
    expect(body()).not.toMatch(/:\s*write\b|id-token|npm publish|git (tag|push)/);
  });
});
