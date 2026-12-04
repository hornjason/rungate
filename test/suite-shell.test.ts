/**
 * #3672: the release suite step runs under `scripts/suite-shell.sh`, which keeps
 * bun's report out of a pipe (bun 1.3.14 drops a pipe-bound report's tail,
 * oven-sh/bun#41782, so four of five 2026-12-04 rehearsal runs lost the summary
 * step 4b reads).
 *
 * What is asserted: the wrapper hands back the step's exit status and every byte
 * of both streams, and both release workflows' suite step carries it. What is
 * not: bun's own loss, which depends on the runner's reader. The proof of that
 * is a rehearsal run whose log ends with `Ran N tests across M files`, recorded
 * on #3672.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
const WRAPPER = join(ROOT, "scripts", "suite-shell.sh");
const SOURCE = readFileSync(WRAPPER, "utf-8");
const SHELL_LINE = "shell: bash scripts/suite-shell.sh {0}";

function withStep(script: string, wrapper: string, fn: (run: () => { code: number; out: string; err: string }) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "suite-shell-"));
  try {
    const step = join(dir, "step.sh");
    writeFileSync(step, script);
    const w = join(dir, "wrapper.sh");
    writeFileSync(w, wrapper);
    fn(() => {
      const r = Bun.spawnSync(["bash", w, step], { stdout: "pipe", stderr: "pipe", env: { ...process.env, RUNNER_TEMP: dir } });
      return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("scripts/suite-shell.sh", () => {
  test("a failing step exits with its own status and still prints what it wrote", () => {
    withStep("echo out-line\necho err-line >&2\nexit 3\n", SOURCE, run => {
      const r = run();
      expect(r.code).toBe(3);
      expect(r.out).toContain("out-line");
      expect(r.out).toContain("err-line"); // stderr is folded into the one log
    });
  });

  test("a passing step exits 0", () => {
    withStep("echo fine\n", SOURCE, run => expect(run().code).toBe(0));
  });

  test("a 3 MB report arrives whole, ending on its last line", () => {
    withStep(`for i in $(seq 1 30000); do printf '(todo) case %06d %0100d\\n' "$i" 0 >&2; done\necho 'Ran 30000 tests across 1 file.' >&2\nexit 1\n`, SOURCE, run => {
      const r = run();
      expect(r.code).toBe(1);
      expect(r.out.length).toBeGreaterThan(3_000_000);
      expect(r.out.trimEnd().endsWith("Ran 30000 tests across 1 file.")).toBe(true);
    });
  });

  test("the step runs with -e, as the default shell would: a failed line stops it", () => {
    withStep("false\necho not-reached\n", SOURCE, run => {
      const r = run();
      expect(r.code).toBe(1);
      expect(r.out).not.toContain("not-reached");
    });
  });

  test("mutant: the exit status dropped is seen as a pass only by the mutant", () => {
    const mutant = SOURCE.replace('exit "$status"', "exit 0");
    expect(mutant).not.toBe(SOURCE);
    withStep("exit 3\n", SOURCE, real => expect(real().code).toBe(3));
    withStep("exit 3\n", mutant, m => expect(m().code).toBe(0));
  });
});

describe("both release workflows run the suite under it", () => {
  for (const f of ["release.yml", "release-rehearsal.yml"]) {
    test(`${f}: the plain \`bun test\` step carries the shell line`, () => {
      const yml = readFileSync(join(ROOT, ".github", "workflows", f), "utf-8");
      const at = yml.indexOf("\n      - run: bun test\n");
      expect(at, `${f} has no plain \`- run: bun test\` step`).toBeGreaterThan(-1);
      const next = yml.indexOf("\n      - ", at + 1);
      const block = yml.slice(at, next === -1 ? undefined : next);
      expect(block, `${f}: the suite step is not under suite-shell.sh, so bun's report goes through a pipe`).toContain(SHELL_LINE);
    });
  }
});
