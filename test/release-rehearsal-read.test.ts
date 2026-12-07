/**
 * scripts/release-rehearsal-read.ts — RELEASING.md step 4b's acceptance as a
 * tested command (#3542, successor to #3421).
 *
 * Three halves. `rehearsalReading` and `readFailures` are pure and are driven
 * through every reading. The script is spawned for real against a fake `gh`
 * that answers ONLY for the planted run id, so a script that asked about the
 * wrong run reads UNMEASURED instead of agreeing with itself. And six mutants
 * of the script's own source — the marker written early, never cleared, the
 * filter widened to the whole describe, a cancelled run read as red-with-fails,
 * the commit check removed, the exit code zeroed — each must be accepted by
 * the mutant and refused by the real script.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  EXPECTED_FAIL_NAMES,
  MARKER_NAME,
  REFUSE_EXIT,
  readFailures,
  rehearsalReading,
} from "../scripts/release-rehearsal-read";

// Each case spawns bun twice; under fleet load one spawn alone has taken seconds.
setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "release-rehearsal-read.ts");
const SOURCE = readFileSync(SCRIPT, "utf-8");
const GUIDE = readFileSync(join(ROOT, "docs", "guides", "RELEASING.md"), "utf-8");
const STANDING_TEST = readFileSync(join(ROOT, "test", "distribution-standing.test.ts"), "utf-8");

const [CASE_A, CASE_B] = [...EXPECTED_FAIL_NAMES];
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const WORKFLOW = "Release rehearsal";

/** A bun-in-CI log: every line carries gh's `job<TAB>step<TAB>timestamp` prefix. */
function logText(
  names: string[],
  opt: { fails?: number | null; errors?: number; summaryRepeat?: boolean; nested?: boolean } = {},
): string {
  const stamp = (i: number) => `rehearse\tbun test\t2026-12-03T10:00:${String(i).padStart(2, "0")}.1234567Z `;
  const lines: string[] = [];
  let i = 0;
  if (opt.nested) {
    // A test that drives `bun test` on one file: its summary lands mid-log, tests follow it.
    lines.push(stamp(i++) + "(pass) a nested run > inner case [1.00ms]");
    lines.push(stamp(i++) + " 1 pass");
    lines.push(stamp(i++) + " 0 fail");
    lines.push(stamp(i++) + " 1 error");
    lines.push(stamp(i++) + "Ran 1 test across 1 file. [5.00ms]");
    lines.push(stamp(i++) + "(pass) the next outer test [1.00ms]");
  }
  for (const n of names) {
    lines.push(stamp(i++) + "error: expect(received).toEqual(expected)");
    lines.push(stamp(i++) + `(fail) ${n} [${(i * 1.7).toFixed(2)}ms]`);
  }
  // bun repeats each failure in a closing list, which is why the old shell sorted -u.
  if (opt.summaryRepeat !== false) for (const n of names) lines.push(stamp(i++) + `(fail) ${n}`);
  lines.push(stamp(i++) + ` 17 pass`);
  const fails = opt.fails === undefined ? names.length : opt.fails;
  if (fails !== null) lines.push(stamp(i++) + ` ${fails} fail`);
  if (opt.errors) lines.push(stamp(i++) + ` ${opt.errors} error${opt.errors === 1 ? "" : "s"}`);
  lines.push(stamp(i++) + "Ran 19 tests across 1 file. [1.00s]");
  return lines.join("\n") + "\n";
}

const base = {
  status: "completed",
  conclusion: "failure" as string | null,
  headSha: SHA,
  expectedSha: SHA,
  workflowName: WORKFLOW,
  failNames: [CASE_A, CASE_B],
  failCount: 2 as number | null,
  errorCount: 0,
  logRead: true,
};

describe("readFailures: what the log says failed", () => {
  test("strips gh's prefix and bun's timing, and dedupes the closing repeat", () => {
    const r = readFailures(logText([CASE_A, CASE_B]));
    expect([...r.names].sort()).toEqual([CASE_A, CASE_B].sort());
    expect(r.failCount).toBe(2);
    expect(r.errorCount).toBe(0);
  });
  test("no summary line is a null count, not zero", () => {
    expect(readFailures(logText([CASE_A], { fails: null })).failCount).toBeNull();
  });
  test("an error count is read", () => {
    expect(readFailures(logText([CASE_A], { errors: 1 })).errorCount).toBe(1);
  });
  // #3672: the 2026-12-04 rehearsal logs lost bun's closing summary, and the only
  // ` 0 fail` left was a test's own nested `bun test`, mid-log.
  test("a nested summary with test lines after it is not the outer run's: null count", () => {
    const r = readFailures(logText([CASE_A, CASE_B], { nested: true, fails: null }));
    expect(r.names.length).toBe(2); // the two (fail) lines were read ...
    expect(r.failCount, "the nested ` 0 fail` was read as the outer summary").toBeNull(); // ... the count was not
  });
  test("the control: a nested summary mid-log, then the real outer summary, reads the outer count", () => {
    const r = readFailures(logText([CASE_A, CASE_B], { nested: true }));
    expect(r.failCount).toBe(2);
  });
  test("a nested error count is dropped with the nested summary", () => {
    expect(readFailures(logText([CASE_A, CASE_B], { nested: true })).errorCount).toBe(0);
  });
});

describe("rehearsalReading: only two readings accept", () => {
  test("completed + success is ACCEPTED", () => {
    expect(rehearsalReading({ ...base, conclusion: "success", failNames: [], failCount: 0 }).reading).toBe("ACCEPTED");
  });
  test("completed + failure with exactly the two named cases is ACCEPTED", () => {
    expect(rehearsalReading(base).reading).toBe("ACCEPTED");
  });
  test("the control: either named case alone is REFUSED, not accepted", () => {
    expect(rehearsalReading({ ...base, failNames: [CASE_A], failCount: 1 }).reading).toBe("REFUSED");
    expect(rehearsalReading({ ...base, failNames: [CASE_B], failCount: 1 }).reading).toBe("REFUSED");
  });
  test("a third failing case is REFUSED", () => {
    const extra = "some other describe > some other case";
    expect(rehearsalReading({ ...base, failNames: [CASE_A, CASE_B, extra], failCount: 3 }).reading).toBe("REFUSED");
  });
  test("a failed run with no (fail) line is REFUSED", () => {
    expect(rehearsalReading({ ...base, failNames: [], failCount: 0 }).reading).toBe("REFUSED");
  });
  test("a summary count that disagrees with the lines is REFUSED", () => {
    expect(rehearsalReading({ ...base, failCount: 3 }).reading).toBe("REFUSED");
  });
  test("a missing summary count is UNMEASURED", () => {
    expect(rehearsalReading({ ...base, failCount: null }).reading).toBe("UNMEASURED");
  });
  test("an error outside a test is REFUSED", () => {
    expect(rehearsalReading({ ...base, errorCount: 1 }).reading).toBe("REFUSED");
  });
  for (const c of ["cancelled", "timed_out", "startup_failure", "skipped", "neutral", "action_required", "", null]) {
    test(`conclusion ${JSON.stringify(c)} with the two expected lines is UNMEASURED`, () => {
      expect(rehearsalReading({ ...base, conclusion: c }).reading).toBe("UNMEASURED");
    });
  }
  test("a run that has not completed is UNMEASURED", () => {
    expect(rehearsalReading({ ...base, status: "in_progress", conclusion: null }).reading).toBe("UNMEASURED");
  });
  test("a failed run whose log could not be read is UNMEASURED", () => {
    expect(rehearsalReading({ ...base, logRead: false }).reading).toBe("UNMEASURED");
  });
  test("a run on another commit is UNMEASURED, even a success", () => {
    expect(rehearsalReading({ ...base, conclusion: "success", headSha: OTHER_SHA }).reading).toBe("UNMEASURED");
  });
  test("a run of another workflow is UNMEASURED, even a success", () => {
    expect(rehearsalReading({ ...base, conclusion: "success", workflowName: "CI" }).reading).toBe("UNMEASURED");
  });
});

describe("the two named cases are real test names", () => {
  test("each is `<describe> > <test>` and both titles are in distribution-standing.test.ts", () => {
    for (const name of EXPECTED_FAIL_NAMES) {
      const [d, t] = name.split(" > ");
      expect(t, `${name} is not in 'describe > test' form`).toBeDefined();
      expect(STANDING_TEST, `describe title '${d}' is not in distribution-standing.test.ts`).toContain(`describe("${d}"`);
      // #3943: a registry case is declared `registryCase("…")` (test.skipIf), a plain one `test("…")`.
      expect(
        STANDING_TEST.includes(`test("${t}"`) || STANDING_TEST.includes(`registryCase("${t}"`),
        `test title '${t}' is not in distribution-standing.test.ts`,
      ).toBe(true);
    }
    expect(EXPECTED_FAIL_NAMES.size).toBe(2);
  });
});

// ── the script, spawned for real ────────────────────────────

let dir = "";
let bin = "";
let work = "";
let marker = "";
let mutantDir = "";

interface Plant {
  runId?: string;
  status?: string;
  conclusion?: string | null;
  headSha?: string;
  workflowName?: string;
  log?: string;
  logFails?: boolean;
  viewFails?: boolean;
}

function runScript(path: string, plant: Plant, args?: string[], stale = true) {
  if (stale) writeFileSync(marker, OTHER_SHA);
  else rmSync(marker, { force: true });
  const view = JSON.stringify({
    status: plant.status ?? "completed",
    conclusion: plant.conclusion === undefined ? "failure" : plant.conclusion,
    headSha: plant.headSha ?? SHA,
    workflowName: plant.workflowName ?? WORKFLOW,
    url: "https://example.test/run/42",
  });
  writeFileSync(join(dir, "view.json"), view);
  writeFileSync(join(dir, "log.txt"), plant.log ?? logText([CASE_A, CASE_B]));
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_RUN_ID: plant.runId ?? "42",
    FAKE_DIR: dir,
    FAKE_VIEW_FAIL: plant.viewFails ? "1" : "",
    FAKE_LOG_FAIL: plant.logFails ? "1" : "",
  };
  const r = Bun.spawnSync(["bun", path, ...(args ?? ["--run", "42", "--sha", SHA, "--marker", marker])], {
    cwd: work,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: r.exitCode,
    out: new TextDecoder().decode(r.stdout).trim(),
    err: new TextDecoder().decode(r.stderr).trim(),
  };
}

/** Replace `from` with `to`, refusing unless `from` appears exactly once: a mutant that did not apply reads as a pass. */
function mutate(from: string, to: string): string {
  const hits = SOURCE.split(from).length - 1;
  if (hits !== 1) throw new Error(`could not build the mutant: '${from}' appears ${hits} times, not once`);
  return SOURCE.replace(from, to);
}

function writeMutant(name: string, text: string): string {
  const p = join(mutantDir, name, "release-rehearsal-read.ts");
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  return p;
}

const mutants: Record<string, string> = {};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rg-rehearsal-read-"));
  bin = join(dir, "bin");
  work = join(dir, "work");
  mutantDir = join(dir, "mutants");
  marker = join(dir, "marker");
  mkdirSync(bin, { recursive: true });
  mkdirSync(work, { recursive: true });
  Bun.spawnSync(["git", "init", "-q", work]);

  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
[ "$1 $2" = "run view" ] || exit 2
[ "$3" = "$FAKE_RUN_ID" ] || exit 1
case "$*" in
  *--log*) [ -n "$FAKE_LOG_FAIL" ] && exit 1; cat "$FAKE_DIR/log.txt"; exit 0 ;;
  *--json*) [ -n "$FAKE_VIEW_FAIL" ] && exit 1; cat "$FAKE_DIR/view.json"; exit 0 ;;
esac
exit 2
`,
  );
  chmodSync(join(bin, "gh"), 0o755);

  // The guards, so a mutant that fails to load is a thrown error here, not a silent green.
  if ((SOURCE.split("export const REFUSE_EXIT = 1;").length - 1) !== 1) {
    throw new Error("the exit constant must be declared exactly once");
  }
  if ([...SOURCE.matchAll(/process\.exit\(\s*[1-9]/g)].length > 0) throw new Error("a refusal exits with a literal code");
  if ([...SOURCE.matchAll(/from\s+["']\.{1,2}\//g)].length > 0) throw new Error("a relative import would die in a temp directory");

  mutants.exit = writeMutant("exit", mutate("export const REFUSE_EXIT = 1;", "export const REFUSE_EXIT = 0;"));
  mutants.early = writeMutant("early", mutate("removeMarker(marker);", "removeMarker(marker); writeFileSync(marker, sha);"));
  mutants.never = writeMutant("never", mutate("removeMarker(marker);", ""));
  mutants.widened = writeMutant("widened", mutate("return EXPECTED_FAIL_NAMES.has(name);", 'return name.startsWith("#366 SC-823");'));
  mutants.cancelled = writeMutant("cancelled", mutate('if (conclusion !== "failure") {', 'if (conclusion !== "failure" && conclusion !== "cancelled") {'));
  mutants.commit = writeMutant("commit", mutate("input.headSha !== input.expectedSha", "false"));
});

afterAll(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
});

describe("the script: acceptance writes the marker last, and only then", () => {
  test("a success is ACCEPTED, prints the SHA and the url, and the marker holds exactly the SHA", () => {
    const r = runScript(SCRIPT, { conclusion: "success", log: logText([]) });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe(`ACCEPTED: ${SHA} https://example.test/run/42`);
    expect(readFileSync(marker, "utf-8").trim()).toBe(SHA);
  });

  test("the expected red (the two named cases) is ACCEPTED, and replaces a stale marker", () => {
    const r = runScript(SCRIPT, {});
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(marker, "utf-8").trim()).toBe(SHA);
  });

  test("the default marker is inside the git dir, not the working tree", () => {
    const r = runScript(SCRIPT, {}, ["--run", "42", "--sha", SHA], false);
    expect(r.code, r.err).toBe(0);
    const p = Bun.spawnSync(["git", "-C", work, "rev-parse", "--path-format=absolute", "--git-path", MARKER_NAME], { stdout: "pipe" });
    const path = new TextDecoder().decode(p.stdout).trim();
    expect(path).toContain(".git");
    expect(readFileSync(path, "utf-8").trim()).toBe(SHA);
    const status = Bun.spawnSync(["git", "-C", work, "status", "--short"], { stdout: "pipe" });
    expect(new TextDecoder().decode(status.stdout).trim()).toBe("");
  });
});

/** Every refusal: the real script exits REFUSE_EXIT and leaves NO marker (a stale one is removed); the exit mutant does not refuse. */
describe("the script: every refusal exits non-zero with no marker", () => {
  const refusals: Array<[string, Plant, string]> = [
    ["a third failing case", { log: logText([CASE_A, CASE_B, "#366 SC-823: the recorded versions are checked, not just present > the tree version in SUCCESS.md is package.json's"]) }, "REFUSED"],
    ["only one of the two cases", { log: logText([CASE_A]) }, "REFUSED"],
    ["a failed run with no (fail) line", { log: logText([]) }, "REFUSED"],
    ["a summary count of 3 over 2 lines", { log: logText([CASE_A, CASE_B], { fails: 3 }) }, "REFUSED"],
    ["an error outside a test", { log: logText([CASE_A, CASE_B], { errors: 1 }) }, "REFUSED"],
    ["a log whose only summary is a nested run's (#3672)", { log: logText([CASE_A, CASE_B], { nested: true, fails: null }) }, "UNMEASURED"],
    ["a cancelled run with the two lines in its log", { conclusion: "cancelled" }, "UNMEASURED"],
    ["a timed-out run", { conclusion: "timed_out" }, "UNMEASURED"],
    ["a run with no conclusion yet", { status: "in_progress", conclusion: null }, "UNMEASURED"],
    ["a log that could not be read", { logFails: true }, "UNMEASURED"],
    ["a run that could not be viewed", { viewFails: true }, "UNMEASURED"],
    ["a run on another commit", { conclusion: "success", headSha: OTHER_SHA }, "UNMEASURED"],
    ["another workflow's run", { conclusion: "success", workflowName: "CI" }, "UNMEASURED"],
    ["a run id gh does not know", { runId: "7" }, "UNMEASURED"],
  ];
  for (const [label, plant, word] of refusals) {
    test(`${label} reads ${word}`, () => {
      const real = runScript(SCRIPT, plant);
      expect(real.code, `the real script did not refuse:\n${real.out}\n${real.err}`).toBe(REFUSE_EXIT);
      expect(real.err).toStartWith(`${word}:`);
      expect(existsSync(marker), "a refusal left a marker for step 5 to find").toBe(false);
      const mut = runScript(mutants.exit, plant);
      expect(mut.code, "the exit mutant refused too: the case did not observe the exit constant").toBe(0);
    });
  }

  test("usage errors refuse, and clear a stale marker too", () => {
    const m = ["--marker", marker];
    for (const args of [m, ["--run", "42", ...m], ["--run", "42", "--sha", "abc", ...m], ["--sha", SHA, ...m]]) {
      const r = runScript(SCRIPT, {}, args);
      expect(r.code).toBe(REFUSE_EXIT);
      expect(r.err).toContain("usage:");
      expect(existsSync(marker), "a usage error left the earlier acceptance in place").toBe(false);
    }
  });
});

describe("mutants of the script itself are each refused by the real one", () => {
  test("marker written early: a refused run leaves a marker in the mutant, none in the real script", () => {
    const plant: Plant = { log: logText([CASE_A, CASE_B, "x > y"]) };
    const real = runScript(SCRIPT, plant);
    expect(real.code).toBe(REFUSE_EXIT);
    expect(existsSync(marker)).toBe(false);
    const mut = runScript(mutants.early, plant, undefined, false);
    expect(mut.code).toBe(REFUSE_EXIT);
    expect(existsSync(marker), "the early-write mutant left no marker: the case does not see it").toBe(true);
  });

  test("marker never cleared: a stale marker survives a refusal in the mutant only", () => {
    const plant: Plant = { conclusion: "cancelled" };
    expect(runScript(SCRIPT, plant).code).toBe(REFUSE_EXIT);
    expect(existsSync(marker)).toBe(false);
    expect(runScript(mutants.never, plant).code).toBe(REFUSE_EXIT);
    expect(readFileSync(marker, "utf-8")).toBe(OTHER_SHA);
  });

  test("filter widened to the whole describe: a third SC-823 case is accepted by the mutant only", () => {
    const plant: Plant = {
      log: logText([CASE_A, CASE_B, "#366 SC-823: the recorded versions are checked, not just present > the tree version in SUCCESS.md is package.json's"]),
    };
    expect(runScript(SCRIPT, plant).code).toBe(REFUSE_EXIT);
    const mut = runScript(mutants.widened, plant);
    expect(mut.code, mut.err).toBe(0);
  });

  test("a cancelled run read as red-with-fails is accepted by the mutant only", () => {
    const plant: Plant = { conclusion: "cancelled" };
    expect(runScript(SCRIPT, plant).code).toBe(REFUSE_EXIT);
    const mut = runScript(mutants.cancelled, plant);
    expect(mut.code, mut.err).toBe(0);
  });

  test("the commit check removed: a run of another commit is accepted by the mutant only", () => {
    const plant: Plant = { conclusion: "success", headSha: OTHER_SHA };
    expect(runScript(SCRIPT, plant).code).toBe(REFUSE_EXIT);
    const mut = runScript(mutants.commit, plant);
    expect(mut.code, mut.err).toBe(0);
  });
});

describe("RELEASING.md hands acceptance to the tool and tags the SHA it wrote", () => {
  const step4b = GUIDE.slice(GUIDE.indexOf("# 4b."), GUIDE.indexOf("# 5. Tag"));
  const step5 = GUIDE.slice(GUIDE.indexOf("# 5. Tag"), GUIDE.indexOf("# 6. Wait"));

  test("step 4b calls the reader and carries no acceptance logic of its own", () => {
    expect(step4b.length).toBeGreaterThan(0);
    expect(step4b).toContain("bun scripts/release-rehearsal-read.ts --run");
    expect(step4b).not.toContain("grep -ao");
    expect(step4b).not.toContain("sort -u");
  });

  test("step 5 tags the SHA in the reader's marker explicitly, and refuses without one", () => {
    expect(step5.length).toBeGreaterThan(0);
    expect(step5).toContain(MARKER_NAME);
    expect(step5).toMatch(/git tag -a vX\.Y\.Z -m "[^"]*" "\$\{?SHA\}?"/);
    expect(step5, "the marker must be consumed once the tag is pushed").toMatch(/git push origin vX\.Y\.Z\n\s+rm -f "\$\(git rev-parse --git-path release-rehearsal-accepted\)"/);
    expect(step5).toMatch(/\[\[ "\$SHA" =~ \^\[0-9a-f\]\{40\}\$ \]\]/);
  });
});
