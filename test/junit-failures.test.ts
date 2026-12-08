/**
 * #4128: a red test shard names its failing cases from its own JUnit report.
 *
 * Three outcomes, each tested apart, because they are three different answers
 * and the cheapest wrong version folds them into one:
 *   - the report lists failing cases      -> each full name and file
 *   - a readable report lists none        -> its own named line
 *   - no readable report                  -> `UNMEASURED: <reason>`, never
 *                                            "0 failing cases"
 *
 * The step that runs the command never changes the job's result: the shell is
 * executed here, under -e, against a planted report and a stand-in for the
 * published CLI, and exits 0 on every branch.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CLI_COMMANDS } from "../lib/cli-commands";
import {
  ANNOTATION_CAP,
  junitFailuresReading,
  renderAnnotations,
  renderText,
} from "../scripts/junit-failures";
import { buildJunitFailuresScript, buildJunitFailuresStep, createCiWorkflows } from "../lib/scaffold/steps";

const dir = mkdtempSync(join(tmpdir(), "junit-failures-"));
const plant = (name: string, body: string): string => {
  const p = join(dir, name);
  writeFileSync(p, body);
  return p;
};

const case_ = (name: string, failed: boolean) =>
  failed
    ? `<testcase name="${name}" classname="x" time="0.1"><failure type="AssertionError"/></testcase>`
    : `<testcase name="${name}" classname="x" time="0.1"/>`;
const report = (cases: string[]) =>
  `<?xml version="1.0"?><testsuites name="bun test" tests="${cases.length}">` +
  `<testsuite name="test/a.test.ts" file="test/a.test.ts">${cases.join("")}</testsuite></testsuites>`;

const TWO_RED = plant("two-red.xml", report([case_("alpha holds", true), case_("beta holds", false), case_("gamma holds", true)]));
const ALL_GREEN = plant("green.xml", report([case_("alpha holds", false)]));
const MALFORMED = plant("malformed.xml", "this is not a report");
const MISSING = join(dir, "never-written.xml");

describe("#4128: rungate junit-failures", () => {
  test("two failing cases: both full names and their file are printed", () => {
    const text = renderText(junitFailuresReading(TWO_RED));
    expect(text).toContain("alpha holds");
    expect(text).toContain("gamma holds");
    expect(text).not.toContain("beta holds");
    expect(text).toContain("test/a.test.ts");
    expect(text).toMatch(/2 failing case/);
  });

  test("a readable report with no failing case gets its own named line", () => {
    const text = renderText(junitFailuresReading(ALL_GREEN));
    expect(text).toContain("no failing case in the report");
    expect(text).not.toContain("UNMEASURED");
  });

  test("a missing path prints UNMEASURED with its reason, never zero failing cases", () => {
    const text = renderText(junitFailuresReading(MISSING));
    expect(text).toMatch(/^UNMEASURED: .*could not be read/);
    expect(text).not.toMatch(/0 failing case/);
    expect(text).not.toContain("no failing case in the report");
  });

  test("a malformed file prints UNMEASURED with its reason", () => {
    const text = renderText(junitFailuresReading(MALFORMED));
    expect(text).toMatch(/^UNMEASURED: .*not a bun JUnit report/);
    expect(text).not.toMatch(/0 failing case/);
  });

  test("annotations: one ::error per case, capped, with an '… and N more' line", () => {
    const many = plant(
      "many.xml",
      report(Array.from({ length: ANNOTATION_CAP + 3 }, (_, i) => case_(`case ${i}`, true))),
    );
    const lines = renderAnnotations(junitFailuresReading(many)).split("\n");
    expect(lines.filter(l => l.startsWith("::error"))).toHaveLength(ANNOTATION_CAP);
    expect(lines.join("\n")).toContain("… and 3 more");
  });

  test("annotation text escapes what a workflow command would otherwise misread", () => {
    const nasty = plant("nasty.xml", report([case_("a%b&amp;c", true)]));
    const out = renderAnnotations(junitFailuresReading(nasty));
    expect(out).toContain("%25");
    expect(out.split("\n").filter(l => l.startsWith("::error"))).toHaveLength(1);
  });

  test("annotation properties escape ':' and ',', and a newline in data becomes %0A", () => {
    const f = plant(
      "props.xml",
      `<testsuites><testsuite name="a:b,c.test.ts"><testcase name="line1&#10;line2" file="a:b,c.test.ts"><failure type="X"/></testcase></testsuite></testsuites>`,
    );
    const reading = junitFailuresReading(f);
    const out = renderAnnotations(reading);
    expect(out).toContain("file=a%3Ab%2Cc.test.ts,");
    expect(out.split("\n")).toHaveLength(1);
    expect(renderText(reading).split("\n")).toHaveLength(2);
  });

  test("a report with no testcase at all gets the named no-failing-case line", () => {
    const f = plant("empty.xml", `<testsuites name="bun test" tests="0"></testsuites>`);
    expect(renderText(junitFailuresReading(f))).toContain("no failing case in the report");
  });

  test("the command is registered and its script exists", () => {
    expect(CLI_COMMANDS["junit-failures"]?.script).toBe("scripts/junit-failures.ts");
    expect(existsSync(join(import.meta.dir, "..", "scripts/junit-failures.ts"))).toBe(true);
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf-8"));
    expect(pkg.files).toContain("scripts/junit-failures.ts");
  });

  test("the command line exits 0 on the readings and 2 only on a bad command line", () => {
    const run = (...args: string[]) =>
      Bun.spawnSync(["bun", join(import.meta.dir, "..", "scripts/junit-failures.ts"), ...args], {
        stdout: "pipe",
        stderr: "pipe",
      });
    expect(run(TWO_RED).exitCode).toBe(0);
    expect(run(MISSING).exitCode).toBe(0);
    expect(run().exitCode).toBe(2);
  });
});

describe("#4128: the generated step", () => {
  const SHELL = existsSync("/usr/bin/bash") ? "/usr/bin/bash" : "/bin/bash";

  /** Run the shipped script text with a stand-in `bunx` that behaves as given. */
  const runStep = (reportPath: string, bunx: string) => {
    const bin = mkdtempSync(join(dir, "bin-"));
    writeFileSync(join(bin, "bunx"), `#!/bin/sh\n${bunx}\n`);
    chmodSync(join(bin, "bunx"), 0o755);
    const summary = join(bin, "summary.md");
    writeFileSync(summary, "");
    const r = Bun.spawnSync([SHELL, "-e", "-c", buildJunitFailuresScript("9.9.9")], {
      env: { PATH: `${bin}:${process.env.PATH}`, JUNIT_REPORT: reportPath, GITHUB_STEP_SUMMARY: summary },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), summary: readFileSync(summary, "utf-8") };
  };
  const realCli = `shift 2; exec bun ${join(import.meta.dir, "..", "scripts/junit-failures.ts")} "$@"`;

  test("exits 0 and names the cases when the report lists failures", () => {
    const r = runStep(TWO_RED, realCli);
    expect(r.code).toBe(0);
    expect(r.out).toContain("::error");
    expect(r.out).toContain("alpha holds");
    expect(r.summary).toContain("gamma holds");
  });

  test("exits 0 and says so when a readable report lists no failing case", () => {
    const r = runStep(ALL_GREEN, realCli);
    expect(r.code).toBe(0);
    expect(r.out).toContain("no failing case in the report");
  });

  test("exits 0 with UNMEASURED when the report is missing", () => {
    const r = runStep(MISSING, realCli);
    expect(r.code).toBe(0);
    expect(r.out).toContain("UNMEASURED");
    expect(r.out).not.toMatch(/0 failing case/);
  });

  test("a release without the command prints UNMEASURED naming it, and exits 0", () => {
    const r = runStep(TWO_RED, `echo "error: unknown command junit-failures" >&2; exit 1`);
    expect(r.code).toBe(0);
    expect(r.out).toContain("UNMEASURED");
    expect(r.out).toContain("junit-failures");
    expect(r.out).toContain("9.9.9");
  });

  test("the step is gated on failure and follows the test step in both generated shapes", () => {
    const step = buildJunitFailuresStep("      ", "bun test", "-1", "9.9.9");
    expect(step).toContain("if: failure()");
    expect(step).toContain("JUNIT_REPORT:");
    expect(buildJunitFailuresStep("      ", "npm run something-else", "-1", "9.9.9")).toBe("");
    for (const shards of [0, 4]) {
      const root = mkdtempSync(join(dir, "proj-"));
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(
        join(root, ".claude", "rungate", "config.json"),
        JSON.stringify({ slug: "jf", test: { command: "bun test", timeout: 300000 }, ci: shards ? { shards } : {} }),
      );
      writeFileSync(join(root, ".bun-version"), "1.4.3\n");
      createCiWorkflows(root, [], { force: true });
      const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf-8");
      const at = ci.indexOf("name: Name the failing cases");
      expect(at, `shards=${shards}: the step is generated`).toBeGreaterThan(0);
      expect(at).toBeGreaterThan(ci.indexOf("run: bun test"));
      expect(ci).toContain("junit-failures \"$report\"");
    }
  });
});
