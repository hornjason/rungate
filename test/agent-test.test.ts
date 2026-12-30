/**
 * #3486 (Claim 6) — `scripts/agent-test.ts` is the one command AGENTS.md
 * points agents at: the test files their diff changes, plus the `bun test`
 * line `scripts/census-routing.ts` prints.
 *
 * What each case holds fixed: a throwaway git repo with one committed file,
 * and `--base HEAD` so the diff is exactly what the case wrote. `--print`
 * prints the command instead of running it, so the cases read the DECISION
 * without launching a nested suite.
 *
 *   WITNESS  a changed test file is in the command, beside a census test.
 *   WITNESS  a diff that routes nothing exits non-zero and says so.
 *   WITNESS  an unreadable diff (a base that is not a ref) exits non-zero
 *            naming the diff, not "ran nothing" — two mechanisms, two
 *            messages, so the exit code alone cannot satisfy this case.
 *   CONTROL  a test file the diff deleted is not named.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { prePrEvidenceViolations } from "../lib/pre-pr-evidence";

const SCRIPT = join(import.meta.dir, "..", "scripts", "agent-test.ts");
const dirs: string[] = [];

function git(dir: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

function fixture(withOrigin = true): string {
  const dir = mkdtempSync(join(tmpdir(), "rg-agent-test-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  Bun.spawnSync(["git", "-C", dir, "config", "user.email", "t@example.com"]);
  Bun.spawnSync(["git", "-C", dir, "config", "user.name", "t"]);
  writeFileSync(join(dir, "notes.txt"), "base\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "base");
  // #4337: --base reads the merge base with origin/main and refuses without one, so a fixture has one.
  if (withOrigin) git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  return dir;
}

const CENSUS = join(import.meta.dir, "..", "scripts", "census-routing.ts");

// #4093: the relative imports (the shared local budget; #4453 the sweep reader) are carried to the mutant as
// absolute paths; any other relative import would kill the mutant on resolution, so it is refused here.
const BUDGET_IMPORT = 'from "../lib/local-test-budget"';
const SWEEP_IMPORT = 'from "../lib/affected-tests"';
const LIVE_IMPORT = 'from "../lib/live-board-items"';
const CODE_MAP_IMPORT = 'from "../lib/generators/code-map"';
const ROUTE_SCAN_IMPORT = 'from "../lib/route-scan"';
const TEXT_PATH_SCAN_IMPORT = 'from "../lib/text-path-scan"';
function carried(src: string): string {
  let out = src;
  for (const [imp, mod] of [[BUDGET_IMPORT, "local-test-budget"], [SWEEP_IMPORT, "affected-tests"], [LIVE_IMPORT, "live-board-items"], [CODE_MAP_IMPORT, "generators/code-map"], [ROUTE_SCAN_IMPORT, "route-scan"], [TEXT_PATH_SCAN_IMPORT, "text-path-scan"]]) {
    expect(out.split(imp).length - 1, `the ${mod} import is one site`).toBe(1);
    out = out.replace(imp, `from ${JSON.stringify(join(import.meta.dir, "..", "lib", mod))}`);
  }
  expect(out, "a relative import would kill the mutant on resolution").not.toMatch(/from\s+["']\./);
  return out;
}

// A mutant copy with the one refusal constant set to 0, run from a temp dir.
function mutantScript(): string {
  const src = carried(readFileSync(SCRIPT, "utf8"));
  expect(src.match(/export const REFUSED = 2;/g)?.length, "REFUSED is defined once").toBe(1);
  expect(src.match(/process\.exit\((?!REFUSED|0|run\.exitCode|regexExit\)|mapExit \|\| REFUSED\))/g), "no refusal bypasses the constant").toBeNull();
  const d = mkdtempSync(join(tmpdir(), "rg-agent-test-mutant-"));
  dirs.push(d);
  const f = join(d, "agent-test.ts");
  writeFileSync(f, src.replace("export const REFUSED = 2;", "export const REFUSED = 0;"));
  return f;
}

function run(dir: string, base = "HEAD", script = SCRIPT, extra: string[] = []) {
  const r = Bun.spawnSync(["bun", script, "--root", dir, "--base", base, "--census", CENSUS, "--print", ...extra], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// Each case spawns the script, which spawns the census walk.
setDefaultTimeout(60_000);

describe("#3486: agent-test runs the changed test files plus the census and text-dependents lines", () => {
  test("a diff touching a test file names it and the census tests", () => {
    const dir = fixture();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test/widget.test.ts"), 'import { test } from "bun:test";\ntest("x", () => {});\n');
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/^bun test /);
    expect(r.out.split(/\s+/)).toContain("test/widget.test.ts");
    expect(r.out, "no census test beside the changed test file").toContain("test/census-routing.test.ts");
  });

  test("a diff that routes nothing exits non-zero and says it ran nothing", () => {
    const dir = fixture();
    writeFileSync(join(dir, "notes.txt"), "changed\n");
    const r = run(dir);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("ran nothing");
    expect(r.out).toBe("");
  });

  test("an unreadable diff exits non-zero naming the diff", () => {
    const dir = fixture();
    const r = run(dir, "no-such-ref");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("could not read the diff");
    expect(r.err).not.toContain("ran nothing");
  });

  test("a test file the diff deleted is not named", () => {
    const dir = fixture();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test/gone.test.ts"), "// x\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "add");
    rmSync(join(dir, "test/gone.test.ts"));
    const r = run(dir, "HEAD~1");
    expect(r.out.split(/\s+/)).not.toContain("test/gone.test.ts");
    // The command was still built (not a crash): the census routes the deletion.
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/^bun test /);
  });

  // Review of #3486: `bun test` also runs gates/*.test.ts, so a test outside test/ counts.
  test("a changed test file outside test/ is named", () => {
    const dir = fixture();
    mkdirSync(join(dir, "gates"));
    writeFileSync(join(dir, "gates/chain.test.ts"), 'import { test } from "bun:test";\ntest("x", () => {});\n');
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/)).toContain("gates/chain.test.ts");
  });

  test("each refusal exits non-zero for real and zero in the mutant", () => {
    const mutant = mutantScript();
    const quiet = fixture();
    writeFileSync(join(quiet, "notes.txt"), "changed\n");
    const bad = fixture();
    for (const [dir, base] of [[quiet, "HEAD"], [bad, "no-such-ref"]] as const) {
      expect(run(dir, base).code, `real, ${base}`).not.toBe(0);
      expect(run(dir, base, mutant).code, `mutant, ${base}`).toBe(0);
    }
  });

  // #3996: the third router. `lib/a.ts` holds a literal; `test/b.test.ts` reads it as text and
  // asserts it without importing it, so neither the diff nor the census names the test.
  function textFixture(): string {
    const dir = fixture();
    mkdirSync(join(dir, "lib"));
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "lib/a.ts"), 'export const a = 1;\nexport const label = "pinned";\nexport const z = 2;\n');
    writeFileSync(
      join(dir, "test/b.test.ts"),
      'import { test, expect } from "bun:test";\nimport { readFileSync } from "fs";\n' +
        'const S = readFileSync("lib/a.ts", "utf-8");\n' +
        'test("pins the label", () => { expect(S).toContain(\'export const label = "pinned";\'); });\n',
    );
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "lib and its text reader");
    writeFileSync(join(dir, "lib/a.ts"), 'export const a = 1;\nexport const label = "pinned"; // edited\nexport const z = 2;\n');
    return dir;
  }

  function mutantNoTextStep(): string {
    const src = carried(readFileSync(SCRIPT, "utf8"));
    const union = "const tests = [...new Set([...testFiles, ...censusTests, ...sweepList, ...importTests, ...textTests, ...givenTests])];";
    expect(src.split(union).length - 1, "the union is one site").toBe(1);
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-mutant-"));
    dirs.push(d);
    const f = join(d, "agent-test.ts");
    writeFileSync(f, src.replace(union, "const tests = [...new Set([...testFiles, ...censusTests, ...importTests, ...givenTests])];"));
    return f;
  }

  const TEXT = join(import.meta.dir, "..", "scripts", "text-dependents.ts");
  const withText = (path = TEXT) => ["--text-dependents", path];

  test("a test that reads the changed text without importing it is named; the mutant without the step does not name it", () => {
    const dir = textFixture();
    const real = run(dir, "HEAD", SCRIPT, withText());
    expect(real.code, real.err).toBe(0);
    expect(real.out.split(/\s+/), real.err).toContain("test/b.test.ts");
    expect(real.err).toMatch(/routers added — diff 0, census \d+, text-dependents 1 test/);
    const mutant = run(dir, "HEAD", mutantNoTextStep(), withText());
    // The mutant must have run to a command (not died or "ran nothing"), or the absence says nothing.
    expect(mutant.code, mutant.err).toBe(0);
    expect(mutant.out, mutant.err).toMatch(/^bun test /);
    expect(mutant.err).toContain("routers added");
    expect(mutant.out.split(/\s+/), mutant.err).not.toContain("test/b.test.ts");
  });

  test("run from a subdirectory, text-dependents is given the repository top, not the cwd", () => {
    const dir = textFixture();
    mkdirSync(join(dir, "sub"));
    const stub = join(mkdtempSync(join(tmpdir(), "rg-agent-test-stub-")), "text-dependents.ts");
    dirs.push(join(stub, ".."));
    // Only the root the router was handed can make this print the top's path.
    writeFileSync(stub, 'const i = process.argv.indexOf("--root"); console.log("bun test ROOT=" + process.argv[i + 1]);\n');
    const r = run(join(dir, "sub"), "HEAD", SCRIPT, withText(stub));
    const top = Bun.spawnSync(["git", "-C", dir, "rev-parse", "--show-toplevel"]).stdout.toString().trim();
    expect(r.out, r.err).toContain(`ROOT=${top}`);
    expect(r.out).not.toContain(`ROOT=${join(dir, "sub")}`);
  });

  test("a text-dependents exit of 2 prints UNMEASURED for that router, distinct from an empty selection", () => {
    const dir = textFixture();
    // #4337: an unreadable merge base is refused under --base, so this fixture has one.
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    const stub = join(mkdtempSync(join(tmpdir(), "rg-agent-test-stub-")), "text-dependents.ts");
    dirs.push(join(stub, ".."));
    writeFileSync(stub, 'console.error("text-dependents: UNMEASURED — stub"); process.exit(2);\n');
    const unmeasured = run(dir, "HEAD", SCRIPT, withText(stub));
    expect(unmeasured.err).toContain("agent-test: UNMEASURED — text-dependents exited 2");
    expect(unmeasured.err).toContain("text-dependents UNMEASURED test(s)");
    expect(unmeasured.out.split(/\s+/)).not.toContain("test/b.test.ts");
    // The empty-selection reading: exit 0, no stdout, and no UNMEASURED word from agent-test.
    const empty = join(stub, "..", "empty.ts");
    writeFileSync(empty, "process.exit(0);\n");
    const none = run(dir, "HEAD", SCRIPT, withText(empty));
    expect(none.err).not.toContain("agent-test: UNMEASURED");
    expect(none.err).toMatch(/text-dependents 0 test/);
  });

  test("a path git quotes (non-ASCII) is named, and printed shell-quoted when it has a space", () => {
    const dir = fixture();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test/a.test.ts"), "// a\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "a");
    writeFileSync(join(dir, "test/a.test.ts"), "// a2\n");
    writeFileSync(join(dir, "test/caf\u00e9.test.ts"), "// c\n");
    writeFileSync(join(dir, "test/my widget.test.ts"), "// w\n");
    writeFileSync(join(dir, "-x.test.ts"), "// x\n");
    const r = run(dir, "HEAD");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("test/caf\u00e9.test.ts");
    expect(r.out).toContain("'test/my widget.test.ts'");
    expect(r.out.split(/\s+/), "a leading - is not an option").toContain("./-x.test.ts");
  });

  test("run from a subdirectory of the repo, a changed test file is still named", () => {
    const dir = fixture();
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub/deep.test.ts"), "// d\n");
    const r = run(join(dir, "sub"), "HEAD");
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/)).toContain("sub/deep.test.ts");
  });
});

// #3663: a real run streams one line per suite as it finishes, keeps the whole
// output in a log whose path comes first, and ends a failure on the titles + path.
const PASS = (t: string) => `import { test } from "bun:test";\ntest("${t} one", () => {});\ntest("${t} two", () => {});\n`;
// Routes nothing: only the diff's own test files run. Made per run, because afterEach removes `dirs`.
function stubCensus(): string {
  const d = mkdtempSync(join(tmpdir(), "rg-agent-test-census-"));
  dirs.push(d);
  const f = join(d, "census.ts");
  writeFileSync(f, 'console.log("bun test");\n');
  return f;
}

function spawnRun(dir: string, log: string) {
  return Bun.spawn(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", log], {
    stdout: "pipe",
    stderr: "pipe",
    // bun hides passing tests under each of these; the script must still read every suite
    env: { ...process.env, CLAUDECODE: "1", AGENT: "1", REPL_ID: "1" },
  });
}

async function collect(s: ReadableStream<Uint8Array>, onLine?: (l: string, all: string[]) => void) {
  const lines: string[] = [];
  let buf = "";
  for await (const chunk of s as unknown as AsyncIterable<Uint8Array>) {
    buf += new TextDecoder().decode(chunk);
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      lines.push(buf.slice(0, i));
      onLine?.(buf.slice(0, i), lines);
      buf = buf.slice(i + 1);
    }
  }
  if (buf) lines.push(buf);
  return lines;
}

describe("#3663: agent-test streams each suite and keeps a log", () => {
  test("three suites print three lines as each finishes, and the log holds every line of output", async () => {
    const dir = fixture();
    const log = join(dir, "run.log");
    const release = join(dir, "release");
    // bun does not run bare-name arguments in the order they were given, so no suite is
    // "the third" by name. Each suite marks its start; whichever finds all three marks is the
    // last to run, and it cannot finish until the harness has SEEN the other two suites' lines
    // (a script that buffers to the end deadlocks here instead of passing).
    for (const [file, title, n] of [["a.test.ts", "alpha", 2], ["b.test.ts", "beta", 2], ["c.test.ts", "gamma", 1]] as const) {
      const tests = Array.from({ length: n }, (_, i) => `test(${JSON.stringify(`${title} ${i ? "two" : "one"}`)}, gate, 30000);`).join("\n");
      writeFileSync(
        join(dir, file),
        `import { test } from "bun:test";\nimport { existsSync, readdirSync, writeFileSync } from "fs";\n` +
          `writeFileSync(${JSON.stringify(join(dir, "started-" + file))}, "");\n` +
          `const gate = () => { if (readdirSync(${JSON.stringify(dir)}).filter(f => f.startsWith("started-")).length < 3) return;\n` +
          `  for (let i = 0; i < 400 && !existsSync(${JSON.stringify(release)}); i++) Bun.sleepSync(50); };\n${tests}\n`,
      );
    }
    const p = spawnRun(dir, log);
    const seen: string[] = [];
    const outP = collect(p.stdout, (l, all) => {
      seen.push(l);
      if (all.filter(x => /^agent-test: suite /.test(x)).length >= 2) writeFileSync(release, "go");
    });
    const [out, , code] = await Promise.all([outP, collect(p.stderr), p.exited]);
    expect(code, out.join("\n")).toBe(0);
    expect(out[0], "the log path is printed first").toStartWith(`agent-test: log ${log}`);
    const suites = out.filter(l => /^agent-test: suite /.test(l));
    expect(suites).toHaveLength(3);
    for (const [name, n] of [["a.test.ts", 2], ["b.test.ts", 2], ["c.test.ts", 1]] as const) {
      expect(suites.find(l => l.includes(name)), name).toMatch(new RegExp(`${n} pass, 0 fail`));
    }
    const logText = readFileSync(log, "utf8");
    for (const t of ["alpha one", "alpha two", "beta one", "beta two", "gamma one"]) {
      expect(logText, `log holds (pass) ${t}`).toContain(`(pass) ${t}`);
    }
    expect(logText).toContain("Ran 5 tests across 3 files");
  }, 30_000);

  test("a failing suite ends on its test title and the log path, with bun's exit code", async () => {
    const dir = fixture();
    const log = join(dir, "run.log");
    writeFileSync(join(dir, "a.test.ts"), PASS("alpha"));
    writeFileSync(
      join(dir, "b.test.ts"),
      'import { expect, test } from "bun:test";\ntest("flaky timeout title", () => { expect(1).toBe(2); });\ntest("beta ok", () => {});\n',
    );
    const p = spawnRun(dir, log);
    const [out, , code] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(code).toBe(1);
    const last = out.slice(-4).join("\n");
    expect(out.join("\n"), "the stop is said (#5386: bun bails, so beta ok never ran)").toContain("agent-test: stopped at the first failing test");
    expect(last, "failing title in the last lines").toContain("flaky timeout title");
    expect(last, "log path in the last lines").toContain(log);
    expect(out.find(l => /^agent-test: suite .*b\.test\.ts/.test(l)), "failed suite is marked").toMatch(/0 pass, 1 fail/);
    expect(readFileSync(log, "utf8")).toContain("Expected: 2"); // the detail the tail would have lost
  }, 30_000);

  test("a run that fails with no failing title still points at the log", async () => {
    const dir = fixture();
    const log = join(dir, "run.log");
    writeFileSync(join(dir, "a.test.ts"), 'import { x } from "./no-such-module";\nconsole.log(x);\n');
    const p = spawnRun(dir, log);
    const [out, , code] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(code).not.toBe(0);
    expect(out.slice(-3).join("\n")).toContain(log);
    expect(out.slice(-3).join("\n")).toMatch(/no failing test title/);
  }, 30_000);

  // #4961: a run whose only failure is the live-login preload's refusal names the refused call at its end, not "a load error or a crash".
  test("a run that only a live-login refusal failed ends on the refused call, not on a load error or a crash", async () => {
    const dir = fixture();
    const log = join(dir, "run.log");
    const preload = join(import.meta.dir, "preload-live-login.ts");
    // agent-test cannot import the preload (it installs its guard on import), so it spells the prefix: the two must agree.
    expect(readFileSync(preload, "utf8")).toContain('REFUSED_PREFIX = "REFUSED (live login)"');
    expect(readFileSync(SCRIPT, "utf8")).toContain('LIVE_LOGIN_REFUSED = "REFUSED (live login)"');
    writeFileSync(join(dir, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(preload)}]\n`);
    // The test swallows the guard's exit 97 and passes: only the preload's end-of-run report fails the run.
    writeFileSync(
      join(dir, "a.test.ts"),
      'import { test } from "bun:test";\ntest("calls gh", () => { Bun.spawnSync(["gh", "auth", "token"], { stdout: "pipe", stderr: "pipe" }); });\n',
    );
    // This test runs under the outer run's guard: a nested preload does nothing while that marker is set, and on Actions its guard passes calls through.
    const { RUNGATE_LIVE_LOGIN_ORIG_PATH: _o, RUNGATE_LIVE_LOGIN: _l, ...env } = process.env;
    const p = Bun.spawn(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", log], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...env, CLAUDECODE: "1", AGENT: "1", REPL_ID: "1", GITHUB_ACTIONS: "false" },
    });
    const [out, , code] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(code, out.join("\n")).not.toBe(0);
    const tail = out.slice(-6).join("\n");
    expect(tail, "the refusal line is among the last lines").toContain("REFUSED (live login)");
    expect(tail, "it names the command").toContain("gh auth token");
    expect(tail, "it names the test file the preload charged").toContain("a.test.ts");
    expect(tail, "the log path still ends the run").toContain(log);
    expect(tail, "the cause is not called a load error or a crash").not.toMatch(/load error or a crash/);
    expect(tail).toMatch(/live-login refusal/);
  }, 60_000);
});

// #3924: bun's own 5,000 ms per-test budget holds on a quiet CI runner and false-fails
// on a loaded laptop, so a local run carries a larger one, names it, and reports a
// test that only timed out as a timeout.
describe("#3924: agent-test gives a local run a per-test timeout and CI keeps bun's 5 s", () => {
  const slow = (ms: number) => `import { test } from "bun:test";\ntest("slow case", async () => { await Bun.sleep(${ms}); });\n`;

  test("the first line names a local timeout over 5000, and a 5.5 s test passes under it", async () => {
    const dir = fixture();
    const log = join(dir, "run.log");
    writeFileSync(join(dir, "a.test.ts"), slow(5500)); // fails under bun's default 5000 ms
    const p = spawnRun(dir, log);
    const [out, , code] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(code, out.join("\n")).toBe(0);
    const named = /^agent-test: log .*per-test timeout (\d+) ms/.exec(out[0]);
    expect(named, `first line: ${out[0]}`).not.toBeNull();
    expect(Number(named![1])).toBeGreaterThan(5000);
    expect(out.find(l => /^agent-test: suite .*a\.test\.ts/.test(l))).toMatch(/1 pass, 0 fail/);
  }, 30_000);

  test("--timeout <ms> sets the budget, and a test that only timed out is reported as a timeout", async () => {
    const dir = fixture();
    const log = join(dir, "run.log");
    writeFileSync(join(dir, "a.test.ts"), slow(1500));
    const p = Bun.spawn(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", log, "--timeout", "300"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, , code] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(code).toBe(1);
    expect(out[0]).toContain("per-test timeout 300 ms");
    const failed = out.find(l => /^agent-test: failed .*slow case/.test(l)) ?? "";
    expect(failed, "the failure line says timeout").toMatch(/timed out after 300 ?ms/);
    expect(out.join("\n")).toMatch(/1 timed out/);
  }, 30_000);

  test("a plain assertion failure is not called a timeout", async () => {
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), 'import { expect, test } from "bun:test";\ntest("plain", () => { expect(1).toBe(2); });\n');
    const p = spawnRun(dir, join(dir, "run.log"));
    const [out, , code] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(code).toBe(1);
    const line = out.find(l => /^agent-test: failed .*plain/.test(l));
    expect(line, "the failure is listed").toBeDefined();
    expect(line).not.toMatch(/timed out/);
    expect(out.join("\n")).not.toMatch(/\d+ timed out/);
  }, 30_000);

  test("two failures with one title: only the one that timed out is called a timeout", async () => {
    const dir = fixture();
    writeFileSync(
      join(dir, "a.test.ts"),
      'import { expect, test } from "bun:test";\ntest("dup", async () => { await Bun.sleep(1500); });\ntest("dup", () => { expect(1).toBe(2); });\n',
    );
    const p = Bun.spawn(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", join(dir, "run.log"), "--timeout", "300", "--keep-going"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, , code] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(code).toBe(1);
    const failed = out.filter(l => /^agent-test: failed .*dup/.test(l));
    expect(failed).toHaveLength(2);
    expect(failed.filter(l => /timed out after 300 ms/.test(l))).toHaveLength(1);
    expect(out.join("\n")).toMatch(/1 timed out of 2 failed/);
  }, 30_000);

  test("--timeout as the last argument, with no value, is refused rather than defaulted", () => {
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), PASS("alpha"));
    const r = Bun.spawnSync(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--timeout"], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(2);
  });

  test("a non-numeric --timeout is refused", () => {
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), PASS("alpha"));
    const r = Bun.spawnSync(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--timeout", "soon"], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString() + r.stdout.toString()).toMatch(/--timeout/);
  });

  // #4093: the census prints `bun test --timeout 60000 <files>`. Read as paths, the
  // flag and its value become two tests that do not exist, and the run carries two budgets.
  function budgetCensus(line: string): string {
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-census-"));
    dirs.push(d);
    const f = join(d, "census.ts");
    writeFileSync(f, `console.log(${JSON.stringify(line)});\n`);
    return f;
  }

  test("a census line carrying --timeout routes only its files, and the run passes one budget", async () => {
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), PASS("alpha"));
    writeFileSync(join(dir, "b.test.ts"), PASS("beta"));
    git(dir, "add", "b.test.ts");
    git(dir, "commit", "-qm", "b");
    const census = budgetCensus("bun test --timeout 60000 b.test.ts");

    const printed = Bun.spawnSync(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", census, "--print"], { stdout: "pipe", stderr: "pipe" });
    expect(printed.stdout.toString().trim().split(/\s+/).sort()).toEqual(["a.test.ts", "b.test.ts", "bun", "test"]);

    const p = Bun.spawn(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", census, "--log", join(dir, "run.log")], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, , code] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(code, out.join("\n")).toBe(0);
    expect(out[0]).toContain("per-test timeout 60000 ms");
    const suites = out.filter(l => /^agent-test: suite /.test(l));
    expect(suites.filter(l => /a\.test\.ts/.test(l))).toHaveLength(1);
    expect(suites.filter(l => /b\.test\.ts/.test(l))).toHaveLength(1);
    expect(suites.some(l => /--timeout|60000/.test(l)), suites.join("\n")).toBe(false);
  }, 30_000);

  test("the run's own --timeout is the budget the spawn carries, not the census line's", async () => {
    // b.test.ts sleeps 1.5 s: it passes under the census line's 60000 and times out under the run's 300.
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), PASS("alpha"));
    writeFileSync(join(dir, "b.test.ts"), 'import { test } from "bun:test";\ntest("slow b", async () => { await Bun.sleep(1500); });\n');
    git(dir, "add", "b.test.ts");
    git(dir, "commit", "-qm", "b");
    const census = budgetCensus("bun test --timeout 60000 b.test.ts");
    const p = Bun.spawn(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", census, "--log", join(dir, "run.log"), "--timeout", "300"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, , code] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(code, out.join("\n")).toBe(1);
    expect(out[0]).toContain("per-test timeout 300 ms");
    expect(out.find(l => /^agent-test: failed .*slow b/.test(l)) ?? "", out.join("\n")).toMatch(/timed out after 300 ?ms/);
  }, 30_000);

  test("--print still prints the bare `bun test` line, and CI's command is unchanged", () => {
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), PASS("alpha"));
    const r = Bun.spawnSync(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--print"], { stdout: "pipe", stderr: "pipe" });
    expect(r.stdout.toString().trim()).toBe("bun test a.test.ts");
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"));
    expect(pkg.scripts.test, "CI keeps bun's default budget").toBe("bun test");
  });
});

// #4387: a positional word was dropped without a word, so a check a worker named ran by hand outside the
// fixture HOME. Each word is now a flag, a flag's value, or a test file to add; the rest is refused by name.
describe("#4387: agent-test adds a positional test file and refuses a word it does not read", () => {
  function given(...args: string[]) {
    const dir = fixture();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test/x.test.ts"), PASS("given"));
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "x"); // committed, so the diff itself routes no test file
    return { dir, ...run(dir, "HEAD", SCRIPT, args) };
  }

  test("a positional test file is on the printed line and named on the router count", () => {
    const r = given("test/x.test.ts");
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/), r.out).toContain("test/x.test.ts");
    expect(r.err).toContain("given 1");
  });

  test("a mutant that drops the positional paths from the line turns the case red", () => {
    const src = carried(readFileSync(SCRIPT, "utf8"));
    expect(src.split("...textTests, ...givenTests]").length - 1, "the list is built at one site").toBe(1);
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-mutant-"));
    dirs.push(d);
    const f = join(d, "agent-test.ts");
    writeFileSync(f, src.replace("...textTests, ...givenTests]", "...textTests]"));
    const dir = fixture();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test/x.test.ts"), PASS("given"));
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "x");
    writeFileSync(join(dir, "other.test.ts"), PASS("other")); // untracked: the diff routes this one, so the mutant prints a real line
    const real = run(dir, "HEAD", SCRIPT, ["test/x.test.ts"]);
    const mutant = run(dir, "HEAD", f, ["test/x.test.ts"]);
    expect(real.out.split(/\s+/)).toContain("test/x.test.ts");
    expect(mutant.out.split(/\s+/), "the mutant lost the given path").not.toContain("test/x.test.ts");
    expect(mutant.out.split(/\s+/), "the mutant printed a real line (the diff-routed file), not a crash").toContain("other.test.ts");
    expect(mutant.code, mutant.err).toBe(0);
  });

  test("an unknown flag and a path that is no test file exit 2 and name the word, before any router runs", () => {
    for (const word of ["--bogus", "test/missing.test.ts", "notes.txt"]) {
      const dir = fixture();
      const real = run(dir, "HEAD", SCRIPT, [word]);
      expect(real.code, `${word}: ${real.err}`).toBe(2);
      expect(real.err).toContain(`"${word}"`);
      expect(real.err, "refused before the census ran").not.toContain("routers added");
      const mutant = run(dir, "HEAD", mutantScript(), [word]);
      expect(mutant.code, `${word}: the mutant (REFUSED = 0) does not refuse`).not.toBe(2);
    }
  });

  test("a path outside the root is refused", () => {
    const dir = fixture();
    const r = run(dir, "HEAD", SCRIPT, [join(import.meta.dir, "agent-test.test.ts")]);
    expect(r.code, r.err).toBe(2);
    expect(r.err).toContain("agent-test.test.ts");
  });

  test("a flag with no value and a nested node_modules test file are refused", () => {
    const dir = fixture();
    mkdirSync(join(dir, "pkg/node_modules/m"), { recursive: true });
    writeFileSync(join(dir, "pkg/node_modules/m/z.test.ts"), PASS("z"));
    for (const args of [["--base"], ["--root"], ["pkg/node_modules/m/z.test.ts"]]) {
      const r = run(dir, "HEAD", SCRIPT, args);
      expect(r.code, `${args}: ${r.err}`).toBe(2);
      expect(r.err, `${args}`).toContain("REFUSED");
    }
  });

  test("with --root a subdirectory, a given path is handed to bun relative to the git top", () => {
    const dir = fixture();
    mkdirSync(join(dir, "sub/test"), { recursive: true });
    writeFileSync(join(dir, "sub/test/y.test.ts"), PASS("sub"));
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "sub");
    const p = Bun.spawnSync([process.execPath, SCRIPT, "--root", join(dir, "sub"), "--base", "HEAD", "--census", stubCensus(), "--print", "test/y.test.ts"], { stdout: "pipe", stderr: "pipe" });
    const out = p.stdout.toString();
    expect(p.exitCode, p.stderr.toString()).toBe(0);
    expect(out.split(/\s+/), out).toContain("sub/test/y.test.ts");
    expect(out.split(/\s+/), "not the root-relative spelling").not.toContain("test/y.test.ts");
  });

  test("a flag's value is not read as a positional word", () => {
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), PASS("alpha"));
    const r = run(dir, "HEAD", SCRIPT, ["--timeout", "9000", "--log", join(dir, "l.log")]);
    expect(r.code, r.err).toBe(0);
    expect(r.out, "no positional: the line is what the routers alone print").toBe(run(dir).out);
    expect(r.out.split(/\s+/)).toContain("a.test.ts");
    expect(r.err).not.toContain("given");
  });
});

// #4030: in a long run bun 1.3.14 prints, after the last file, `N tests failed:`
// and each `(fail)` line again with no `path:` header. A `bun` shim on PATH
// replays bun's output for `bun test` (every other call goes to the real bun),
// so the recap is fed exactly as a 31-file run prints it, without 31 files.
describe("#4030: agent-test does not count bun's end-of-run failure recap against a suite", () => {
  const withStub = (body: string) => {
    const f = join(mkdtempSync(join(tmpdir(), "rg-agent-test-textstub-")), "text-dependents.ts");
    dirs.push(join(f, ".."));
    writeFileSync(f, body);
    return ["--text-dependents", f];
  };
  function replay(output: string, exitCode: number, textStub = "") {
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), PASS("alpha")); // routes one file so the run starts
    const shim = mkdtempSync(join(tmpdir(), "rg-agent-test-shim-"));
    dirs.push(shim);
    writeFileSync(join(shim, "out.txt"), output);
    writeFileSync(join(shim, "bun"), `#!/bin/sh\nif [ "$1" = test ]; then cat '${join(shim, "out.txt")}'; exit ${exitCode}; fi\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
    const p = Bun.spawn([process.execPath, SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), ...withStub(textStub), "--log", join(dir, "run.log")], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PATH: `${shim}:${process.env.PATH}` },
    });
    return Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
  }

  const FAILING_THEN_PASSING = [
    "test/b.test.ts:",
    "(fail) boom title [1.50ms]",
    "(pass) b ok [0.10ms]",
    "",
    "test/c.test.ts:",
    "(pass) c one [0.10ms]",
    "(pass) c two [0.10ms]",
    "",
  ];

  test("one failing suite, one passing suite, then the recap: 1 fail, only the failing suite FAIL, the title once", async () => {
    const [out, , code] = await replay(
      [...FAILING_THEN_PASSING, "1 tests failed:", "(fail) boom title [1.50ms]", "", " 3 pass", " 1 fail", ""].join("\n"),
      1,
    );
    expect(code).toBe(1);
    const suiteLines = out.filter(l => /^agent-test: suite /.test(l));
    expect(suiteLines.find(l => /b\.test\.ts/.test(l)), "failing suite").toMatch(/FAIL .*1 pass, 1 fail/);
    expect(suiteLines.find(l => /c\.test\.ts/.test(l)), "passing suite is not blamed").toMatch(/ok .*2 pass, 0 fail/);
    expect(out.find(l => /^agent-test: \d+ suites/.test(l))).toBe("agent-test: 2 suites, 3 pass, 1 fail (bun test)");
    expect(out.filter(l => /^agent-test: failed /.test(l)), "the title is listed once").toEqual(["agent-test: failed test/b.test.ts > boom title"]);
    expect(out.join("\n"), "no recap mismatch line").not.toContain("recap names");
  }, 30_000);

  test("a recap whose N differs from the counted failures prints one UNMEASURED line", async () => {
    const [out] = await replay([...FAILING_THEN_PASSING, "2 tests failed:", "(fail) boom title [1.50ms]", "(fail) (unnamed) [3.00ms]", ""].join("\n"), 1);
    const lines = out.filter(l => l.includes("recap names"));
    expect(lines).toEqual(["agent-test: UNMEASURED — bun's recap names 2 failures, the suites counted 1"]);
  }, 30_000);

  test("without a recap the same output counts as before (a short run prints none)", async () => {
    const [out] = await replay([...FAILING_THEN_PASSING, " 3 pass", " 1 fail", ""].join("\n"), 1);
    expect(out.find(l => /^agent-test: \d+ suites/.test(l))).toBe("agent-test: 2 suites, 3 pass, 1 fail (bun test)");
    expect(out.join("\n"), "no recap mismatch line").not.toContain("recap names");
  }, 30_000);

  // #4503: a body fencing `bun scripts/agent-test.ts` and the closing line, nothing else, is the CRC-A1 artefact.
  test("#4503: the command plus the closing line, fenced, reads as the test run; the old closing line draws the warning", async () => {
    const [out] = await replay([...FAILING_THEN_PASSING, " 3 pass", " 1 fail", ""].join("\n"), 1);
    const closing = out.find(l => /^agent-test: \d+ suites/.test(l)) ?? "";
    const evidence = (line: string) =>
      prePrEvidenceViolations({
        body: `Fixes #1\n\n\`\`\`\nbun scripts/agent-test.ts\n${line}\n\`\`\`\n`,
        changedPaths: ["lib/x.ts"],
        author: null,
        testCommand: "bun test",
        filesTotal: 1,
      }).filter(v => v.includes("CRC-A1"));
    expect(closing).toEndWith(" (bun test)");
    expect(evidence(closing)).toEqual([]);
    // control: the closing line as it read before names no runner, and the same block draws the warning
    expect(evidence(closing.replace(/ \(bun test\)$/, ""))).toHaveLength(1);
  }, 30_000);

  test("#4503: a run that read no suite prints no runner on its closing line, so an empty run is not the artefact", async () => {
    const [out] = await replay("", 0);
    const closing = out.find(l => /^agent-test: \d+ suites/.test(l)) ?? "";
    expect(closing).toBe("agent-test: 0 suites, 0 pass, 0 fail");
  }, 30_000);

  // #3555: for the criterion the pre-PR check reads, the run ends on a fenced block (the command on its first line, the closing line under it) that a
  // pull request body can carry as it prints, so pasting it is the least-effort way to show the output.
  const lastBlock = (out: string[]) => {
    const fences = out.map((l, i) => (l === "```" ? i : -1)).filter(i => i >= 0);
    return fences.length >= 2 ? out.slice(fences[fences.length - 2], fences[fences.length - 1] + 1) : [];
  };
  const crca1 = (block: string) =>
    prePrEvidenceViolations({
      body: `Fixes #1\n\n${block}\n`,
      changedPaths: ["lib/x.ts"],
      author: null,
      testCommand: "bun test",
      filesTotal: 1,
    }).filter(v => v.includes("CRC-A1"));

  test("#3555: the run ends on a fenced block the pre-PR evidence judge accepts as printed; a hand-typed summary with no command line does not", async () => {
    const [out] = await replay(["test/c.test.ts:", "(pass) c one [0.10ms]", "(pass) c two [0.10ms]", "", " 2 pass", " 0 fail", ""].join("\n"), 0);
    const block = lastBlock(out);
    expect(block, "the run ends on the block").toEqual(["```", "bun scripts/agent-test.ts", "agent-test: 1 suites, 2 pass, 0 fail (bun test)", "```"]);
    expect(out[out.length - 1], "nothing prints after the block").toBe("```");
    expect(crca1(block.join("\n"))).toEqual([]);
    // control: the result line alone, as a one-line hand-typed summary, draws the warning (the judge reads the block for the test command and a second line, not for which line comes first)
    expect(crca1(["```", block[2], "```"].join("\n"))).toHaveLength(1);
  }, 30_000);

  test("#3555: a failing run prints no block, so its failing titles and the log path stay last", async () => {
    const [out] = await replay([...FAILING_THEN_PASSING, " 3 pass", " 1 fail", ""].join("\n"), 1);
    expect(out.join("\n")).not.toContain("```");
    expect(out[out.length - 1]).toMatch(/^agent-test: full output in /);
  }, 30_000);

  test("#3555: a run that printed UNMEASURED for the recap prints no block, though bun exited 0", async () => {
    const [out] = await replay(["test/c.test.ts:", "(pass) c one [0.10ms]", "", "1 tests failed:", "(fail) ghost [1.00ms]", ""].join("\n"), 0);
    expect(out.find(l => l.includes("recap names")), "the recap line fired").toBeDefined();
    expect(out.join("\n")).not.toContain("```");
  }, 30_000);

  test("#3555: a run whose text-dependents router was UNMEASURED prints no block, though bun exited 0", async () => {
    const pass = ["test/c.test.ts:", "(pass) c one [0.10ms]", "", " 1 pass", " 0 fail", ""].join("\n");
    const [out] = await replay(pass, 0, 'console.error("text-dependents: UNMEASURED — stub"); process.exit(2);\n');
    expect(out.find(l => l.includes("text-dependents exited 2")), "the UNMEASURED line fired").toBeDefined();
    expect(out.join("\n")).not.toContain("```");
    expect((await replay(pass, 0))[0].join("\n"), "control: the same run with a measured router prints the block").toContain("```");
  }, 60_000);

  test("#3555: a run that read no suite prints no block, so an empty run is not offered as the artefact", async () => {
    const [out] = await replay("", 0);
    expect(out.join("\n")).not.toContain("```");
  }, 30_000);
});

describe("#4177: a local run gives the suites a fixture HOME, so the laptop's own settings are not read", () => {
  const probe = (dir: string, realHome: string) =>
    writeFileSync(
      join(dir, "home.test.ts"),
      `import { expect, test } from "bun:test";\nimport { existsSync, readFileSync } from "fs";\nimport { join } from "path";\n` +
        `test("home probe", () => {\n  const h = process.env.HOME!;\n  const s = join(h, ".claude", "settings.json");\n` +
        `  console.log("PROBE home=" + h + " settings=" + (existsSync(s) ? readFileSync(s, "utf8").trim() : "absent"));\n` +
        `  expect(h).toBe(${JSON.stringify(realHome)});\n});\n`,
    );
  const runIt = async (extra: string[]) => {
    const dir = fixture();
    const realHome = mkdtempSync(join(tmpdir(), "rg-agent-test-realhome-"));
    dirs.push(realHome);
    mkdirSync(join(realHome, ".claude"));
    writeFileSync(join(realHome, ".claude", "settings.json"), '{"hooks":{"MACHINE":"owned"}}');
    writeFileSync(join(realHome, ".gitconfig"), "[user]\n\tname = fixture\n");
    probe(dir, realHome);
    const log = join(dir, "run.log");
    const p = Bun.spawn(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", log, ...extra], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: realHome },
    });
    const [out] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    return { out, logText: readFileSync(log, "utf8"), realHome };
  };

  test("by default the suite sees an empty settings file, not the machine's, and the fixture is removed", async () => {
    const { logText, realHome, out } = await runIt([]);
    const line = /PROBE home=(\S+) settings=(.*)/.exec(logText);
    expect(line, logText).not.toBeNull();
    expect(line![1], "the suite ran on the real HOME").not.toBe(realHome);
    expect(line![2], "the suite read the machine's settings").toBe("{}");
    expect(out.join("\n")).toContain("HOME is a fixture");
    expect(existsSync(line![1]), "the fixture HOME was left behind").toBe(false);
  }, 60_000);

  test("#4919: there is no --real-home: the flag is refused, never a run on the real HOME", async () => {
    const dir = fixture();
    writeFileSync(join(dir, "t.test.ts"), `import { test } from "bun:test";\ntest("noop", () => {});\n`);
    const p = Bun.spawn(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", join(dir, "run.log"), "--real-home"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [o, e] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(await p.exited, [...o, ...e].join("\n")).not.toBe(0);
    expect([...o, ...e].join("\n")).toContain('"--real-home" is not a flag agent-test reads');
  }, 60_000);

  // #4919: the suite is marked as an agent-test run (#4497) but never carries the live-login opt-in, even when
  // the parent has it, and its HOME holds nothing of the real HOME's gh login: no `Library/Keychains` link (#4476)
  // and no real gh config folder (#4379).
  test("#4919: the suite is marked, drops RUNGATE_LIVE_LOGIN, and reads the live-board items as skip", async () => {
    const dir = fixture();
    const live = join(import.meta.dir, "..", "lib", "live-board-items");
    writeFileSync(
      join(dir, "marker.test.ts"),
      `import { test } from "bun:test";\nimport { liveBoardRunMode } from ${JSON.stringify(live)};\n` +
        `test("marker probe", () => {\n  const env = { ...process.env };\n  delete env.GITHUB_EVENT_NAME;\n  delete env.GITHUB_WORKFLOW;\n` +
        `  console.log("PROBE marker=" + process.env.RUNGATE_AGENT_TEST_RUN + " live=" + process.env.RUNGATE_LIVE_LOGIN + " mode=" + liveBoardRunMode(env).mode);\n});\n`,
    );
    const log = join(dir, "run.log");
    const p = Bun.spawn(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", log], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, RUNGATE_AGENT_TEST_RUN: "parent-value", RUNGATE_LIVE_LOGIN: "1" },
    });
    await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(readFileSync(log, "utf8")).toContain("PROBE marker=1 live=undefined mode=skip");
  }, 60_000);

  test("#4919: a real HOME holding a keychain and a gh login reaches the suite as neither", async () => {
    const dir = fixture();
    const realHome = mkdtempSync(join(tmpdir(), "rg-agent-test-realhome-"));
    dirs.push(realHome);
    mkdirSync(join(realHome, "Library", "Keychains"), { recursive: true });
    writeFileSync(join(realHome, "Library", "Keychains", "marker"), "keychain-marker");
    mkdirSync(join(realHome, ".config", "gh"), { recursive: true });
    writeFileSync(join(realHome, ".config", "gh", "hosts.yml"), "github.com:\n    user: fixture-login\n");
    writeFileSync(
      join(dir, "login.test.ts"),
      `import { test } from "bun:test";\nimport { existsSync } from "fs";\nimport { join } from "path";\n` +
        `test("login probe", () => {\n  const c = process.env.GH_CONFIG_DIR;\n  const h = process.env.HOME!;\n` +
        `  console.log("LOGINPROBE keychains=" + existsSync(join(h, "Library", "Keychains")) + " library=" + existsSync(join(h, "Library")) + " hosts=" + (c ? existsSync(join(c, "hosts.yml")) : false) + " home-gh=" + existsSync(join(h, ".config", "gh")) + " dir=" + c);\n});\n`,
    );
    const log = join(dir, "run.log");
    const { GH_CONFIG_DIR: _drop, XDG_CONFIG_HOME: _drop2, ...parent } = process.env;
    const p = Bun.spawn(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", log], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...parent, HOME: realHome },
    });
    await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    const text = readFileSync(log, "utf8");
    const line = /LOGINPROBE keychains=(\S+) library=(\S+) hosts=(\S+) home-gh=(\S+) dir=(\S+)/.exec(text);
    expect(line, text).not.toBeNull();
    expect(line![1], "the real keychain folder is reachable from the suite's HOME").toBe("false");
    expect(line![2], "the fixture HOME gained a Library folder").toBe("false");
    expect(line![3], "the suite's gh config folder holds the real login").toBe("false");
    expect(line![4], "the real gh folder is under the suite's HOME").toBe("false");
    expect(line![5], "the suite's GH_CONFIG_DIR is the real gh folder").not.toBe(join(realHome, ".config", "gh"));
  }, 60_000);
});

// #4337: after a review fix the re-run is `--base <the commit the last green run measured>`. A census
// sweep an earlier commit turned red must stay in it, so the census is also read at the merge base.
describe("#4337: --base keeps the branch's own census rows", () => {
  const sha = (dir: string) => Bun.spawnSync(["git", "-C", dir, "rev-parse", "HEAD"], { stdout: "pipe" }).stdout.toString().trim();
  // A branch off main (root): commit A adds a.txt, commit B adds b.txt. The census row fires only
  // when it is read at the merge base, and every census call is logged with its arguments.
  function branch() {
    const dir = fixture();
    const root = sha(dir);
    git(dir, "update-ref", "refs/remotes/origin/main", root);
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "A");
    const first = sha(dir);
    writeFileSync(join(dir, "b.txt"), "b\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "B");
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-census-"));
    dirs.push(d);
    const log = join(d, "calls.log");
    const f = join(d, "census.ts");
    writeFileSync(
      f,
      `import { appendFileSync } from "fs";\nconst a = process.argv.slice(2);\nappendFileSync(${JSON.stringify(log)}, a.join(" ") + "\\n");\n` +
        `const i = a.indexOf("--base");\nconsole.log(i >= 0 && [${JSON.stringify(root)}, "origin/main"].includes(a[i + 1]) ? "bun test sweep.test.ts" : "bun test");\n`,
    );
    const td = join(d, "text-dependents.ts");
    writeFileSync(td, 'console.log("bun test");\n');
    return { dir, root, first, census: f, td, log };
  }
  const go = (script: string, w: ReturnType<typeof branch>, args: string[]) =>
    Bun.spawnSync(["bun", script, "--root", w.dir, "--census", w.census, "--text-dependents", w.td, "--print", ...args], { stdout: "pipe", stderr: "pipe" });

  test("--base <first commit> still routes the row the first commit fired", () => {
    const w = branch();
    const r = go(SCRIPT, w, ["--base", w.first]);
    expect(r.stdout.toString().split(/\s+/), r.stderr.toString()).toContain("sweep.test.ts");
    expect(readFileSync(w.log, "utf8").trim().split("\n").sort()).toEqual([`--root ${w.dir} --base ${w.first}`, `--root ${w.dir} --base ${w.root}`].sort());
  });

  test("a mutant that passes --base <ref> to the census again loses the row (the break, observed)", () => {
    const w = branch();
    const src = carried(readFileSync(SCRIPT, "utf8"));
    expect(src.split("readCensus(mergeBase)").length - 1, "the merge-base read is one site").toBe(1);
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-mutant-"));
    dirs.push(d);
    const f = join(d, "agent-test.ts");
    writeFileSync(f, src.replace("readCensus(mergeBase)", "readCensus(base)"));
    const r = go(f, w, ["--base", w.first]);
    // the mutant routes nothing at all: its census never sees the merge base
    expect(r.stderr.toString()).toContain("ran nothing");
    expect(r.stdout.toString().split(/\s+/)).not.toContain("sweep.test.ts");
  });

  test("with no --base the census is read once, as before", () => {
    const w = branch();
    writeFileSync(join(w.dir, "c.test.ts"), 'import { test } from "bun:test";\ntest("x", () => {});\n');
    const r = go(SCRIPT, w, []);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(readFileSync(w.log, "utf8").trim().split("\n")).toEqual([`--root ${w.dir}`]);
  });

  test("--base the merge base reads the census once", () => {
    const w = branch();
    const r = go(SCRIPT, w, ["--base", w.root]);
    expect(r.stdout.toString().split(/\s+/)).toContain("sweep.test.ts");
    expect(readFileSync(w.log, "utf8").trim().split("\n")).toEqual([`--root ${w.dir} --base ${w.root}`]);
  });

  test("--base origin/main (a symbolic ref that is the merge base) reads the census once", () => {
    const w = branch();
    const r = go(SCRIPT, w, ["--base", "origin/main"]);
    expect(r.stdout.toString().split(/\s+/)).toContain("sweep.test.ts");
    expect(readFileSync(w.log, "utf8").trim().split("\n")).toEqual([`--root ${w.dir} --base origin/main`]);
  });

  test("an unreadable merge base under --base is refused (exit 2), not a green run", () => {
    const dir = fixture(false);
    writeFileSync(join(dir, "c.test.ts"), 'import { test } from "bun:test";\ntest("x", () => {});\n');
    const r = Bun.spawnSync(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus()], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toMatch(/the merge base with origin\/main is unreadable/);
  });

  test("a test both census reads route is run once", () => {
    const w = branch();
    writeFileSync(w.census, 'console.log("bun test sweep.test.ts");\n');
    const r = go(SCRIPT, w, ["--base", w.first]);
    expect(r.stdout.toString().split(/\s+/).filter(t => t === "sweep.test.ts")).toHaveLength(1);
    expect(r.stderr.toString()).toMatch(/census 1,/);
  });
});

// #4360: the fourth reading. A finding from scripts/regex-backtracking.ts ends the run with exit 1 before the suites (#4482), or after them with --keep-going, even
// when every test passed; an exit it does not know is UNMEASURED by name, not a pass.
describe("#4360: agent-test runs the regex-backtracking reading", () => {
  /** `extra` are more agent-test words (`--keep-going`); the fixture's one test file writes `marker` when it runs (#4482). */
  function runWith(stub: string, extra: string[] = []) {
    const dir = fixture();
    const marker = join(dir, "suite-ran.marker");
    writeFileSync(
      join(dir, "ok.test.ts"),
      PASS("regex wiring") + `import { writeFileSync } from "node:fs";\ntest("regex wiring marker", () => writeFileSync(${JSON.stringify(marker)}, "ran"));\n`,
    );
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-regex-"));
    dirs.push(d);
    const f = join(d, "regex-backtracking.ts");
    writeFileSync(f, stub);
    // The project's typecheck script prints TC-RAN, so a run that reached the typecheck says so (#4482: the stop comes before it).
    const tc = join(d, "tc.ts");
    writeFileSync(tc, 'console.log("STUB-TC-RAN");\n');
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { typecheck: `bun ${tc}` } }));
    const r = Bun.spawnSync(
      ["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", join(dir, "run.log"), "--regex-backtracking", f, ...extra],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, CLAUDECODE: "1", AGENT: "1", REPL_ID: "1" } },
    );
    return Object.assign(r, { suiteRan: existsSync(marker), typecheckRan: r.stdout.toString().includes("STUB-TC-RAN") });
  }
  const finding = 'console.log("BACKTRACKS a.ts:3: /(a+)+$/ — nested");\nprocess.exit(1);\n';

  // #4482 (a): a finding ends the run before the typecheck and any suite: the suites' result is spent, since any fix needs a rerun.
  test("a finding exits 1 before any suite runs, names the line, and prints FAILED (#4482)", () => {
    const r = runWith(finding);
    const out = r.stdout.toString();
    expect(out).toContain("BACKTRACKS a.ts:3:");
    expect(out).toContain("agent-test: FAILED — a regular expression on an added line can backtrack super-linearly");
    expect(out, "no suite ran").not.toMatch(/\d+ pass, \d+ fail/);
    expect(out, "no bun test command line").not.toContain("agent-test: runs bun test");
    expect(r.suiteRan, "the planted test wrote its marker").toBe(false);
    expect(r.typecheckRan, "the stop comes before the typecheck").toBe(false);
    expect(r.exitCode, r.stderr.toString()).toBe(1);
  });

  // #4482 (b): --keep-going is today's behaviour: the finding changes only the exit.
  test("a finding with --keep-going runs the suites and still exits 1", () => {
    const r = runWith(finding, ["--keep-going"]);
    expect(r.stdout.toString()).toContain("BACKTRACKS a.ts:3:");
    expect(r.stdout.toString()).toContain("3 pass, 0 fail");
    expect(r.suiteRan, "the planted test wrote its marker").toBe(true);
    expect(r.typecheckRan, "the run went on to the typecheck").toBe(true);
    expect(r.stdout.toString()).toContain("agent-test: FAILED — a regular expression");
    expect(r.exitCode, r.stderr.toString()).toBe(1);
  });

  test("--base is passed to the reading, so a re-run reads the lines since that base", () => {
    const r = runWith('console.log("ARGS " + process.argv.slice(2).join(" "));\n');
    expect(r.stdout.toString()).toMatch(/ARGS --root \S+ --base HEAD/);
  });

  test("a clean reading exits 0 and runs the suites", () => {
    const r = runWith("process.exit(0);\n");
    expect(r.exitCode, r.stdout.toString() + r.stderr.toString()).toBe(0);
    expect(r.suiteRan).toBe(true);
  });

  test("an unreadable diff (exit 2) is UNMEASURED by name, not a pass, and does not stop the run (#4482)", () => {
    const r = runWith("process.exit(2);\n");
    expect(r.exitCode, "exit 2 is not a pass").toBe(2);
    expect(r.stderr.toString() + r.stdout.toString()).toContain("UNMEASURED — regex-backtracking exited 2");
    expect(r.suiteRan, "UNMEASURED runs the suites").toBe(true);
    expect(r.stdout.toString()).toContain("3 pass, 0 fail");
  });

  /** A mutant copy of agent-test with `from` replaced by `to`, run on the finding stub: its stdout, exit and whether the suite ran. */
  function mutantRun(from: string, to: string, extra: string[], stubSrc = finding) {
    const src = carried(readFileSync(SCRIPT, "utf8"));
    expect(src.split(from).length - 1, `${from} is one site`).toBe(1);
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-mutant-"));
    dirs.push(d);
    const f = join(d, "agent-test.ts");
    writeFileSync(f, src.replace(from, to));
    const dir = fixture();
    const marker = join(dir, "suite-ran.marker");
    writeFileSync(join(dir, "ok.test.ts"), PASS("regex wiring") + `import { writeFileSync } from "node:fs";\ntest("marker", () => writeFileSync(${JSON.stringify(marker)}, "ran"));\n`);
    const stub = join(d, "stub.ts");
    writeFileSync(stub, stubSrc);
    const m = Bun.spawnSync(["bun", f, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", join(dir, "run.log"), "--regex-backtracking", stub, ...extra], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CLAUDECODE: "1", AGENT: "1", REPL_ID: "1" },
    });
    if (stubSrc === finding) expect(m.stdout.toString(), "the mutant ran the stub").toContain("BACKTRACKS a.ts:3:");
    return { exitCode: m.exitCode, stderr: m.stderr.toString(), ran: existsSync(marker) };
  }

  test("a mutant that drops the finding's exit goes green on the input the real script fails (the break, observed)", () => {
    const m = mutantRun("const regexExit = regexFound ? 1 : regexUnmeasured ? 2 : 0;", "const regexExit = 0;", ["--keep-going"]);
    expect(m.ran, "--keep-going ran the suite").toBe(true);
    expect(m.exitCode, m.stderr).toBe(0);
  });

  test("a mutant that drops the stop runs the suite the real script never reaches (the break, observed) (#4482)", () => {
    const m = mutantRun("const stopOnRegex = regexFound && !argv.includes(\"--keep-going\");", "const stopOnRegex = false;", []);
    expect(m.ran, "without the stop the suite runs").toBe(true);
  });

  test("a mutant that stops on exit 2 as well fails the UNMEASURED case (the break, observed) (#4482)", () => {
    const m = mutantRun("const stopOnRegex = regexFound && !argv.includes(\"--keep-going\");", "const stopOnRegex = (regexFound || regexUnmeasured !== undefined) && !argv.includes(\"--keep-going\");", [], "process.exit(2);\n");
    expect(m.stderr, "the mutant loaded and read the exit 2").toContain("UNMEASURED — regex-backtracking exited 2");
    expect(m.stderr, "the mutant did not crash").not.toMatch(/SyntaxError|ReferenceError|TypeError/);
    expect(m.ran, "stopping on exit 2 skips the suites the real script runs").toBe(false);
  });
});

// #5386: the run stops at the first failing suite (bun's `--bail`), as #4482 stops on a regex finding; `--keep-going` runs them all.
describe("#5386: agent-test stops at the first failing suite", () => {
  /** Two suites that each fail; each writes a start mark. bun picks which runs first, so the count of marks is the reading. */
  function runTwo(extra: string[] = [], script = SCRIPT) {
    const dir = fixture();
    const stub = join(mkdtempSync(join(tmpdir(), "rg-agent-test-rx-")), "regex-backtracking.ts");
    dirs.push(join(stub, ".."));
    writeFileSync(stub, "process.exit(0);\n");
    for (const name of ["a", "b"]) {
      writeFileSync(
        join(dir, `${name}.test.ts`),
        `import { test, expect } from "bun:test";\nimport { writeFileSync } from "node:fs";\n` +
          `writeFileSync(${JSON.stringify(join(dir, `started-${name}`))}, "");\n` +
          `test("suite ${name} fails", () => expect(1).toBe(2));\n`,
      );
    }
    const log = join(dir, "run.log");
    const r = Bun.spawnSync(["bun", script, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", log, "--regex-backtracking", stub, ...extra], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CLAUDECODE: "1", AGENT: "1", REPL_ID: "1", GITHUB_ACTIONS: "false" },
    });
    const started = ["a", "b"].filter(n => existsSync(join(dir, `started-${n}`)));
    return { r, started, out: r.stdout.toString(), log };
  }

  test("without --keep-going the second suite never starts, and the run names the failure and the log", () => {
    const { r, started, out, log } = runTwo();
    expect(started, out).toHaveLength(1);
    expect(r.exitCode, out).toBe(1);
    expect(out).toMatch(/agent-test: failed .*suite [ab] fails/);
    expect(out).toContain(`agent-test: full output in ${log}`);
    expect(out, "the stop is said, as a test, not a suite").toContain("agent-test: stopped at the first failing test");
    expect(out).toContain("--keep-going");
  });

  test("a timed-out test is a failure that stops the run", () => {
    const dir = fixture();
    const stub = join(mkdtempSync(join(tmpdir(), "rg-agent-test-rx-")), "regex-backtracking.ts");
    dirs.push(join(stub, ".."));
    writeFileSync(stub, "process.exit(0);\n");
    writeFileSync(join(dir, "slow.test.ts"), `import { test } from "bun:test";\ntest("slow one", async () => { await Bun.sleep(2000); });\ntest("slow two", () => {});\n`);
    const r = Bun.spawnSync(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", join(dir, "run.log"), "--regex-backtracking", stub, "--timeout", "100"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CLAUDECODE: "1", AGENT: "1", REPL_ID: "1", GITHUB_ACTIONS: "false" },
    });
    const out = r.stdout.toString();
    expect(r.exitCode, out).toBe(1);
    expect(out).toContain("agent-test: failed slow.test.ts > slow one — timed out after 100 ms");
    expect(out).toContain("agent-test: stopped at the first failing test");
  });

  test("with --keep-going both suites run and the exit is still 1", () => {
    const { r, started, out } = runTwo(["--keep-going"]);
    expect(started, out).toEqual(["a", "b"]);
    expect(r.exitCode, out).toBe(1);
    expect(out).not.toContain("agent-test: stopped at the first failing test");
  });

  test("a mutant that drops --bail runs the second suite the real script never starts (the break, observed)", () => {
    const src = carried(readFileSync(SCRIPT, "utf8"));
    const from = '...(argv.includes("--keep-going") ? [] : ["--bail"])';
    expect(src.split(from).length - 1, "the --bail spawn argument is one site").toBe(1);
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-mutant-"));
    dirs.push(d);
    const f = join(d, "agent-test.ts");
    writeFileSync(f, src.replace(from, "...[]"));
    const m = runTwo([], f);
    expect(m.started, m.out).toEqual(["a", "b"]);
  });
});

// #4417: the fifth reading. CI's test job runs `bun run typecheck` after the suite, so a run that
// passed every test on a tree whose types fail is a green the next push turns red. The project's own
// `typecheck` script runs from the git top; a failure exits 1 even when every test passed.
describe("#4417: agent-test runs the project's typecheck script", () => {
  const CLEAN_REGEX = "process.exit(0);\n";
  const failing = 'console.log("STUB-TS2322 type error");\nprocess.exit(1);\n';
  const passing = 'console.log("STUB-typecheck ok");\nprocess.exit(0);\n';
  const env = { ...process.env, CLAUDECODE: "1", AGENT: "1", REPL_ID: "1" };

  /** A fixture whose package.json is `pkg` (undefined: none; a function gets the stub's path); the stub sits outside it. */
  function runWith(pkg: string | ((stub: string) => string) | undefined, stubSrc: string, extra: string[] = [], script = SCRIPT) {
    const dir = fixture();
    writeFileSync(join(dir, "ok.test.ts"), PASS("typecheck wiring"));
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-tc-"));
    dirs.push(d);
    const stub = join(d, "stub.ts");
    writeFileSync(stub, stubSrc);
    const rx = join(d, "regex-backtracking.ts");
    writeFileSync(rx, CLEAN_REGEX);
    if (pkg !== undefined) writeFileSync(join(dir, "package.json"), typeof pkg === "function" ? pkg(stub) : pkg);
    const r = Bun.spawnSync(["bun", script, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", join(dir, "run.log"), "--regex-backtracking", rx, ...extra], {
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString() };
  }
  const withScript = (stub: string) => JSON.stringify({ scripts: { typecheck: `bun ${stub}` } });

  test("a failing typecheck exits 1 with every test green, prints its output and names the failure", () => {
    const r = runWith(withScript, failing);
    expect(r.out).toContain("2 pass, 0 fail");
    expect(r.all).toContain("STUB-TS2322 type error");
    expect(r.out).toContain("agent-test: FAILED — `bun run typecheck` exited 1 (output above); CI's test job runs it after the suite");
    expect(r.code, r.all).toBe(1);
  });

  test("a passing typecheck prints its output and exits 0", () => {
    const r = runWith(withScript, passing);
    expect(r.all).toContain("STUB-typecheck ok");
    expect(r.out).not.toContain("FAILED");
    expect(r.code, r.all).toBe(0);
  });

  test("no package.json: says the types were not checked, exit unchanged", () => {
    const r = runWith(undefined, failing);
    expect(r.all).toContain("agent-test: no typecheck script in package.json — types were not checked");
    expect(r.all).not.toContain("STUB-TS2322");
    expect(r.code, r.all).toBe(0);
  });

  test("a package.json without the script: says the types were not checked, exit unchanged", () => {
    const r = runWith(JSON.stringify({ scripts: { build: "true" } }), failing);
    expect(r.all).toContain("agent-test: no typecheck script in package.json — types were not checked");
    expect(r.code, r.all).toBe(0);
  });

  test("a package.json that is not JSON is UNMEASURED by name and exits 2", () => {
    const r = runWith("{ not json", failing);
    expect(r.all).toContain("agent-test: UNMEASURED — package.json could not be read");
    expect(r.out, "the closing lines repeat it").toContain("UNMEASURED — package.json could not be read");
    expect(r.code, r.all).toBe(2);
  });

  test("--print runs no type check (the control)", () => {
    const r = runWith(withScript, failing, ["--print"]);
    expect(r.all).not.toContain("STUB-TS2322");
    expect(r.all).not.toContain("typecheck");
    expect(r.code, r.all).toBe(0);
  });

  test("a mutant that forces the typecheck exit to 0 goes green on the stub the real script fails (the break, observed)", () => {
    const src = carried(readFileSync(SCRIPT, "utf8"));
    const site = "const typecheckExit = typecheckFailed !== undefined ? 1 : typecheckUnmeasured ? 2 : 0;";
    expect(src.split(site).length - 1, "the typecheck exit is one site").toBe(1);
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-mutant-"));
    dirs.push(d);
    const f = join(d, "agent-test.ts");
    writeFileSync(f, src.replace(site, "const typecheckExit = 0;"));
    const m = runWith(withScript, failing, [], f);
    expect(m.all, "the mutant ran the stub").toContain("STUB-TS2322 type error");
    expect(m.code, m.all).toBe(0);
  });
});

// #4399: a run prints the `bun test` line it spawns, so a pull request body that fences
// the run's output holds the project's test command, which is what `closing-references` reads.
describe("#4399: a run prints the bun test command it spawns", () => {
  const body = (lines: string[]) => `Fixes #1\n\n\`\`\`\n$ bun scripts/agent-test.ts\n${lines.join("\n")}\n\`\`\`\n`;
  const testEvidence = (lines: string[]) =>
    prePrEvidenceViolations({ body: body(lines), changedPaths: ["lib/x.ts"], author: null, testCommand: "bun test", filesTotal: 1 }).filter(v =>
      v.includes("CRC-A1"),
    );

  test("the second stdout line is the command, and a body fencing the output reads clean", async () => {
    const dir = fixture();
    const log = join(dir, "run.log");
    writeFileSync(join(dir, "a.test.ts"), PASS("alpha"));
    const p = spawnRun(dir, log);
    const [out, , code] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    expect(code, out.join("\n")).toBe(0);
    expect(out[0]).toStartWith(`agent-test: log ${log}`);
    expect(out[1]).toMatch(/^agent-test: runs bun test --timeout \d+ a\.test\.ts$/);
    expect(testEvidence(out)).toEqual([]);
    // control: the same block without any line naming `bun test` (the runs line and, since #4503, the closing line) draws the warning
    expect(testEvidence(out.filter(l => !l.includes("bun test")))).toHaveLength(1);
    // and the command plus the closing line alone reads clean (#4503)
    expect(testEvidence(out.filter(l => /^agent-test: \d+ suites/.test(l)))).toEqual([]);
  }, 30_000);
});

// #4453 (Claim 6): a test that walks every tracked file has no import, census row or anchor literal for the
// other routers to find it by, so a state-only diff that reddened one in CI read green here. The fourth
// router adds every such test whenever the diff changes a path.
describe("#4453: agent-test routes the tests that walk the tracked tree", () => {
  const SCAN = 'import { test } from "bun:test";\ntest("scan", () => { Bun.spawnSync(["git", "ls-files", "-z"], { cwd: process.cwd() }); });\n';

  /** A scratch repo whose committed tree holds the retired-name scan and a plain test, with only a state file changed. */
  function stateOnlyDiff() {
    const dir = fixture();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test/ship-pipeline-retired.test.ts"), SCAN);
    writeFileSync(join(dir, "test/plain.test.ts"), PASS("plain"));
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "tests");
    writeFileSync(join(dir, "project-state.json"), "{}\n"); // the only change: no module, no test
    return dir;
  }

  test("a state-only diff names the scratch copy of the retired-name scan, and counts it as a sweep", () => {
    const dir = stateOnlyDiff();
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/), r.err).toContain("test/ship-pipeline-retired.test.ts");
    expect(r.out.split(/\s+/), "a test that walks nothing is not a sweep").not.toContain("test/plain.test.ts");
    expect(r.err).toMatch(/text-dependents \d+ test\(s\), sweeps 1(?!\d)/);
  });

  test("with no changed path there is no sweep to add", () => {
    const dir = fixture();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test/ship-pipeline-retired.test.ts"), SCAN);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "scan");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD"); // the scan is on main: the diff is empty
    const r = run(dir);
    expect(r.code, "ran nothing: nothing changed and the scan is no reason to run it").toBe(2);
    expect(r.err).toContain("ran nothing");
  });

  test("a sweep the diff already names appears once on the line, and counts under the diff, not sweeps", () => {
    const dir = stateOnlyDiff();
    writeFileSync(join(dir, "test/ship-pipeline-retired.test.ts"), `${SCAN}// edited\n`);
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/).filter(w => w === "test/ship-pipeline-retired.test.ts")).toHaveLength(1);
    expect(r.err).toMatch(/diff 1, .*sweeps 0(?!\d)/);
  });

  test("a sweep that is also a positional test appears once on the line", () => {
    const dir = stateOnlyDiff();
    const r = run(dir, "HEAD", SCRIPT, ["test/ship-pipeline-retired.test.ts"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/).filter(w => w === "test/ship-pipeline-retired.test.ts")).toHaveLength(1);
  });

  // #4537: a test that lists only a temp folder is a sweep, but a local run leaves it to CI and says so.
  const TEMP_LISTER = 'import { test } from "bun:test";\ntest("tmp", () => { const d = mkdtempSync(join(tmpdir(), "x-")); readdirSync(d); });\n';

  test("a committed temp-folder lister plus a state-only diff names the retired-name scan, not the lister, and counts it left to CI", () => {
    const dir = stateOnlyDiff();
    writeFileSync(join(dir, "test/temp-lister.test.ts"), TEMP_LISTER);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "lister");
    writeFileSync(join(dir, "project-state.json"), "{\"a\":1}\n");
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/), r.err).toContain("test/ship-pipeline-retired.test.ts");
    expect(r.out.split(/\s+/), "left to CI").not.toContain("test/temp-lister.test.ts");
    expect(r.err).toContain("sweeps 1 (1 that list only a temp folder, a fixture or one sub-folder left to CI)");
  });

  test("a mutant copy that routes every sweep again names the temp-folder lister (the narrowing is what the case reads)", () => {
    const src = carried(readFileSync(SCRIPT, "utf8"));
    const site = "const sweepList = sweepSplit.routed;";
    expect(src.split(site).length - 1, "the routed list is read at one site").toBe(1);
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-mutant-"));
    dirs.push(d);
    const f = join(d, "agent-test.ts");
    writeFileSync(f, src.replace(site, "const sweepList = [...sweepSplit.routed, ...sweepSplit.leftToCi];"));
    const dir = stateOnlyDiff();
    writeFileSync(join(dir, "test/temp-lister.test.ts"), TEMP_LISTER);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "lister");
    writeFileSync(join(dir, "project-state.json"), "{\"a\":1}\n");
    const real = run(dir);
    const mutant = run(dir, "HEAD", f);
    expect(real.out.split(/\s+/), real.err).not.toContain("test/temp-lister.test.ts");
    expect(mutant.code, mutant.err).toBe(0);
    expect(mutant.out.split(/\s+/), mutant.err).toContain("test/temp-lister.test.ts");
  });

  test("a mutant copy without the fourth router does not name the scan (reverting it turns the case red)", () => {
    const src = carried(readFileSync(SCRIPT, "utf8"));
    const site = "const sweepSplit = changedAny ? treeListingTests(top, changedPaths) : { routed: [], leftToCi: [] };";
    expect(src.split(site).length - 1, "the router is built at one site").toBe(1);
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-mutant-"));
    dirs.push(d);
    const f = join(d, "agent-test.ts");
    writeFileSync(f, src.replace(site, "const sweepSplit = { routed: [] as string[], leftToCi: [] as string[] };"));
    const dir = stateOnlyDiff();
    writeFileSync(join(dir, "test/other.test.ts"), PASS("other")); // untracked: the diff routes this one, so the mutant prints a real line
    const real = run(dir);
    const mutant = run(dir, "HEAD", f);
    expect(real.out.split(/\s+/), real.err).toContain("test/ship-pipeline-retired.test.ts");
    expect(mutant.code, mutant.err).toBe(0);
    expect(mutant.out.split(/\s+/), "the mutant printed a real line, not a crash").toContain("test/other.test.ts");
    expect(mutant.out.split(/\s+/), "the mutant lost the sweep").not.toContain("test/ship-pipeline-retired.test.ts");
  });

  // #4585: a git listing that names its folders is routed only when the diff touches one of them.
  const DOCS_LISTER = 'import { test } from "bun:test";\ntest("docs", () => { Bun.spawnSync(["git", "ls-files", "-z", "--", "docs"], { cwd: process.cwd() }); });\n';

  function docsListerDiff() {
    const dir = stateOnlyDiff();
    writeFileSync(join(dir, "test/docs-lister.test.ts"), DOCS_LISTER);
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs/a.md"), "a\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "docs lister");
    writeFileSync(join(dir, "project-state.json"), "{\"a\":1}\n");
    return dir;
  }

  test("a committed `-- docs` lister is left to CI on a state-only diff, and counted", () => {
    const r = run(docsListerDiff());
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/), "left to CI").not.toContain("test/docs-lister.test.ts");
    expect(r.err).toContain("sweeps 1 (1 that list only a temp folder, a fixture or one sub-folder left to CI)");
  });

  test("the same `-- docs` lister is on the line once the diff changes docs/a.md", () => {
    const dir = docsListerDiff();
    writeFileSync(join(dir, "docs/a.md"), "changed\n");
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/), r.err).toContain("test/docs-lister.test.ts");
    expect(r.err).toContain("sweeps 2");
    expect(r.err).not.toContain("left to CI");
  });

  test("a file moved out of docs/ still routes the `-- docs` lister (a rename lists both paths)", () => {
    const dir = docsListerDiff();
    mkdirSync(join(dir, "elsewhere"));
    git(dir, "mv", "docs/a.md", "elsewhere/a.md");
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/), r.err).toContain("test/docs-lister.test.ts");
  });

  test("a temp-folder lister the diff itself changes runs, and the stderr line does not count it left to CI", () => {
    const dir = stateOnlyDiff();
    writeFileSync(join(dir, "test/temp-lister.test.ts"), TEMP_LISTER);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "lister");
    writeFileSync(join(dir, "test/temp-lister.test.ts"), `${TEMP_LISTER}// edited\n`);
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/), r.err).toContain("test/temp-lister.test.ts");
    expect(r.err).not.toContain("left to CI");
  });

  test("a mutant copy whose stderr count is unfiltered again counts the lister the run executes", () => {
    const src = carried(readFileSync(SCRIPT, "utf8"));
    const site = "const leftToCi = sweepSplit.leftToCi.filter(t => !known.has(t) && !importTests.includes(t) && !textTests.includes(t) && !givenTests.includes(t));";
    expect(src.split(site).length - 1, "the count is filtered at one site").toBe(1);
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-mutant-"));
    dirs.push(d);
    const f = join(d, "agent-test.ts");
    writeFileSync(f, src.replace(site, "const leftToCi = sweepSplit.leftToCi;"));
    const dir = stateOnlyDiff();
    writeFileSync(join(dir, "test/temp-lister.test.ts"), TEMP_LISTER);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "lister");
    writeFileSync(join(dir, "test/temp-lister.test.ts"), `${TEMP_LISTER}// edited\n`);
    expect(run(dir).err).not.toContain("left to CI");
    expect(run(dir, "HEAD", f).err).toContain("left to CI");
  });

  test("a mutant copy that passes no diff to the router leaves the touched `-- docs` lister off the line", () => {
    const src = carried(readFileSync(SCRIPT, "utf8"));
    const site = "treeListingTests(top, changedPaths)";
    expect(src.split(site).length - 1, "the router reads the diff at one site").toBe(1);
    const d = mkdtempSync(join(tmpdir(), "rg-agent-test-mutant-"));
    dirs.push(d);
    const f = join(d, "agent-test.ts");
    writeFileSync(f, src.replace(site, "treeListingTests(top, [])"));
    const dir = docsListerDiff();
    writeFileSync(join(dir, "docs/a.md"), "changed\n");
    expect(run(dir).out.split(/\s+/)).toContain("test/docs-lister.test.ts");
    expect(run(dir, "HEAD", f).out.split(/\s+/)).not.toContain("test/docs-lister.test.ts");
  });
});

// #5099: two runs in one worktree walked the live tree at once and flaked suites that count its files
// (board-ready-rule, code-map-scan-reading). A run takes a per-worktree lock under the git dir before it
// spawns `bun test`; another worktree has its own git dir, so it never waits.
describe("#5099: agent-test takes an exclusive per-worktree lock before it spawns bun test", () => {
  const LOCK = "rungate-agent-test.lock";
  const lockPath = (dir: string) => join(dir, ".git", LOCK);
  // Each run of this suite appends `start`/`end` to `marker`, holding ~1.2 s between them.
  const SLOW = (marker: string) =>
    `import { test } from "bun:test";\nimport { appendFileSync } from "fs";\n` +
    `test("slow", () => { appendFileSync(${JSON.stringify(marker)}, "start\\n"); Bun.sleepSync(1200); appendFileSync(${JSON.stringify(marker)}, "end\\n"); });\n`;
  const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : []);
  async function finish(p: ReturnType<typeof spawnRun>) {
    const [out, err, code] = await Promise.all([collect(p.stdout), collect(p.stderr), p.exited]);
    return { out, err, code };
  }
  function slowFixture(marker: string): string {
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), SLOW(marker));
    return dir;
  }
  function deadPid(): number {
    const r = Bun.spawnSync(["true"]);
    return r.pid;
  }

  test("two runs in one worktree serialise: start, end, start, end", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "rg-agent-test-marker-")), "m.log");
    dirs.push(join(marker, ".."));
    const dir = slowFixture(marker);
    const a = spawnRun(dir, join(dir, "a.log"));
    const b = spawnRun(dir, join(dir, "b.log"));
    const [ra, rb] = await Promise.all([finish(a), finish(b)]);
    expect(ra.code, ra.out.join("\n")).toBe(0);
    expect(rb.code, rb.out.join("\n")).toBe(0);
    expect(lines(marker)).toEqual(["start", "end", "start", "end"]);
    expect([...ra.out, ...rb.out].filter(l => l.includes("waiting for")), "the waiter says whom it waits for").toHaveLength(1);
    expect(existsSync(lockPath(dir)), "the lock is released at exit").toBe(false);
  }, 60_000);

  test("two runs in different worktrees overlap: neither waits on the other", async () => {
    const shared = mkdtempSync(join(tmpdir(), "rg-agent-test-marker-"));
    dirs.push(shared);
    // Each suite marks its start, then waits (up to 8 s) for the other's mark: it only sees it if both run at once.
    const gated = (me: string, other: string) =>
      `import { test, expect } from "bun:test";\nimport { existsSync, writeFileSync } from "fs";\n` +
      `test("overlap", () => { writeFileSync(${JSON.stringify(join(shared, me))}, "");\n` +
      `  for (let i = 0; i < 160 && !existsSync(${JSON.stringify(join(shared, other))}); i++) Bun.sleepSync(50);\n` +
      `  expect(existsSync(${JSON.stringify(join(shared, other))})).toBe(true); }, 20000);\n`;
    const d1 = fixture();
    const d2 = fixture();
    writeFileSync(join(d1, "a.test.ts"), gated("one", "two"));
    writeFileSync(join(d2, "a.test.ts"), gated("two", "one"));
    const [r1, r2] = await Promise.all([finish(spawnRun(d1, join(d1, "l.log"))), finish(spawnRun(d2, join(d2, "l.log")))]);
    expect(r1.code, r1.out.join("\n")).toBe(0);
    expect(r2.code, r2.out.join("\n")).toBe(0);
  }, 60_000);

  test("a lock whose pid is dead is taken over, and the run passes", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "rg-agent-test-marker-")), "m.log");
    dirs.push(join(marker, ".."));
    const dir = slowFixture(marker);
    writeFileSync(lockPath(dir), `${deadPid()}\n`);
    const r = await finish(spawnRun(dir, join(dir, "l.log")));
    expect(r.code, r.out.join("\n")).toBe(0);
    expect(lines(marker)).toEqual(["start", "end"]);
    expect(existsSync(lockPath(dir)), "the lock is released at exit").toBe(false);
  }, 60_000);

  test("--no-wait with a live holder exits 2 on one line naming the holder's pid, and runs nothing", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "rg-agent-test-marker-")), "m.log");
    dirs.push(join(marker, ".."));
    const dir = slowFixture(marker);
    writeFileSync(lockPath(dir), `${process.pid}\n`); // this test process is alive
    const go = (script: string) => {
      const r = Bun.spawnSync(["bun", script, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", join(dir, "l.log"), "--no-wait", "--text-dependents", join(import.meta.dir, "..", "scripts", "text-dependents.ts"), "--regex-backtracking", join(import.meta.dir, "..", "scripts", "regex-backtracking.ts")], { stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode, text: r.stdout.toString() + r.stderr.toString() };
    };
    const real = go(SCRIPT);
    expect(real.code, real.text).toBe(2);
    const said = real.text.split("\n").filter(l => l.includes(String(process.pid)));
    expect(said, "one line names the holder").toHaveLength(1);
    expect(said[0]).toContain("REFUSED");
    expect(lines(marker), "bun test never spawned").toEqual([]);
    expect(readFileSync(lockPath(dir), "utf8").trim(), "a refused run leaves the holder's lock alone").toBe(String(process.pid));
    // The mutant (REFUSED = 0) exits 0 on the same state, so the 2 above is the refusal and not an earlier failure.
    const mut = go(mutantScript());
    expect(mut.code, mut.text).toBe(0);
  }, 60_000);

  test("a worktree and a linked worktree of one repository overlap: each has its own git dir", async () => {
    const shared = mkdtempSync(join(tmpdir(), "rg-agent-test-marker-"));
    dirs.push(shared);
    const gated = (me: string, other: string) =>
      `import { test, expect } from "bun:test";\nimport { existsSync, writeFileSync } from "fs";\n` +
      `test("overlap", () => { writeFileSync(${JSON.stringify(join(shared, me))}, "");\n` +
      `  for (let i = 0; i < 160 && !existsSync(${JSON.stringify(join(shared, other))}); i++) Bun.sleepSync(50);\n` +
      `  expect(existsSync(${JSON.stringify(join(shared, other))})).toBe(true); }, 20000);\n`;
    const main = fixture();
    const linked = join(shared, "linked");
    git(main, "worktree", "add", "-q", "-b", "side", linked);
    writeFileSync(join(main, "a.test.ts"), gated("m-main", "m-linked"));
    writeFileSync(join(linked, "a.test.ts"), gated("m-linked", "m-main"));
    const [r1, r2] = await Promise.all([finish(spawnRun(main, join(main, "l.log"))), finish(spawnRun(linked, join(linked, "l.log")))]);
    expect(r1.code, r1.out.join("\n")).toBe(0);
    expect(r2.code, r2.out.join("\n")).toBe(0);
  }, 60_000);

  test("a lock file with no readable pid is taken over once it is old, and not before", async () => {
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), PASS("alpha"));
    writeFileSync(lockPath(dir), "garbage\n");
    const fresh = Bun.spawnSync(["bun", SCRIPT, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--log", join(dir, "l.log"), "--no-wait", "--text-dependents", join(import.meta.dir, "..", "scripts", "text-dependents.ts"), "--regex-backtracking", join(import.meta.dir, "..", "scripts", "regex-backtracking.ts")], { stdout: "pipe", stderr: "pipe" });
    expect(fresh.exitCode, "a just-written unreadable lock is a writer mid-write: held").toBe(2);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath(dir), old, old);
    const r = await finish(spawnRun(dir, join(dir, "l.log")));
    expect(r.code, r.out.join("\n")).toBe(0);
    expect(existsSync(lockPath(dir))).toBe(false);
  }, 60_000);

  test("the lock is released when the suite fails", async () => {
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), `import { test, expect } from "bun:test";\ntest("boom", () => { expect(1).toBe(2); });\n`);
    const r = await finish(spawnRun(dir, join(dir, "l.log")));
    expect(r.code, r.out.join("\n")).not.toBe(0);
    expect(existsSync(lockPath(dir))).toBe(false);
  }, 60_000);

  test("--print takes no lock: a held lock does not stop it", () => {
    const dir = fixture();
    writeFileSync(join(dir, "a.test.ts"), PASS("alpha"));
    writeFileSync(lockPath(dir), `${process.pid}\n`);
    const r = run(dir, "HEAD", SCRIPT, ["--no-wait"]);
    expect(r.code, r.err).toBe(0);
  });
});

describe("#5401: agent-test routes the tests that import a changed source file, directly or through other source", () => {
  /**
   * A scratch repo: lib/x.ts is the file the diff changes; test/direct imports it; test/viaY imports lib/y.ts, which
   * imports lib/x.ts; test/unrelated imports nothing. The tests reach lib/x.ts by import only: no census row, no
   * anchor literal and no tree walk names it.
   */
  function importFixture(extraTests = 0) {
    const dir = fixture();
    mkdirSync(join(dir, "lib"));
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "lib/x.ts"), "export const x = 1;\n");
    writeFileSync(join(dir, "lib/y.ts"), 'import { x } from "./x";\nexport const y = x + 1;\n');
    writeFileSync(join(dir, "test/direct.test.ts"), `import "../lib/x";\n${PASS("direct")}`);
    writeFileSync(join(dir, "test/via-y.test.ts"), `import "../lib/y";\n${PASS("viaY")}`);
    writeFileSync(join(dir, "test/unrelated.test.ts"), PASS("unrelated"));
    for (let i = 0; i < extraTests; i++) writeFileSync(join(dir, `test/more-${i}.test.ts`), `import "../lib/x";\n${PASS(`more${i}`)}`);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "tree");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(dir, "lib/x.ts"), "export const x = 2;\n"); // the diff: one source file, no test file
    return dir;
  }

  test("a changed source file routes the tests that import it, direct and transitive, and not an unrelated one", () => {
    const dir = importFixture();
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    const words = r.out.split(/\s+/);
    expect(words, r.err).toContain("test/direct.test.ts");
    expect(words, "reached through lib/y.ts").toContain("test/via-y.test.ts");
    expect(words).not.toContain("test/unrelated.test.ts");
    expect(r.err).toMatch(/sweeps [^\n]*, imports 2(?!\d)/);
  });

  test("the four older counts are unchanged and the import router has its own", () => {
    const dir = importFixture();
    const r = run(dir);
    expect(r.err).toMatch(/routers added — diff 0, census \d+, text-dependents \d+ test\(s\), sweeps \d+(?: \([^)]*\))?, imports 2(?!\d)/);
  });

  test("a test another router already chose is counted there, once on the line, not under imports", () => {
    const dir = importFixture();
    const r = run(dir, "HEAD", SCRIPT, ["test/direct.test.ts"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/).filter(w => w === "test/direct.test.ts")).toHaveLength(1);
    expect(r.err).toMatch(/imports 1(?!\d)/);
  });

  test("a diff that changes only a test file adds no import-routed test", () => {
    const dir = importFixture();
    git(dir, "checkout", "-q", "--", "lib/x.ts");
    writeFileSync(join(dir, "test/unrelated.test.ts"), `${PASS("unrelated")}// edited\n`);
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/)).not.toContain("test/direct.test.ts");
    expect(r.err).toMatch(/imports 0(?!\d)/);
  });

  test("a budget that cuts the list says so, by name, and the tests it kept run", () => {
    const dir = importFixture(3); // 5 importers in all
    const r = run(dir, "HEAD", SCRIPT, ["--import-budget", "2"]);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toMatch(/imports 2(?!\d)/);
    expect(r.err).toMatch(/import budget 2 cut 3 test\(s\)/);
    const cut = (r.err.match(/cut 3 test\(s\) \([^)]*\): ([^\n]*)/)?.[1] ?? "").split(", ").filter(Boolean);
    expect(cut, r.err).toHaveLength(3);
    for (const t of cut) expect(r.out.split(/\s+/), `${t} was cut, so it is not in the command`).not.toContain(t);
    expect(cut.every(t => /^test\/.*\.test\.ts$/.test(t)), "named by path").toBe(true);
  });

  test("a budget cut drops the tests farthest by import hops first, whatever their path order", () => {
    const dir = importFixture();
    // sorts before `direct` by path, but reaches lib/x.ts through lib/y.ts: two hops against one
    writeFileSync(join(dir, "test/aaa-far.test.ts"), `import "../lib/y";\n${PASS("far")}`);
    git(dir, "add", "test/aaa-far.test.ts");
    git(dir, "commit", "-qm", "far");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD"); // committed on main: not part of the diff
    const r = run(dir, "HEAD", SCRIPT, ["--import-budget", "1"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/), r.err).toContain("test/direct.test.ts");
    expect(r.err).toMatch(/cut 2 test\(s\) \([^)]*\): test\/aaa-far\.test\.ts, test\/via-y\.test\.ts/);
  });

  test("a test that spawns a module that imports the change ranks by that read, not last", () => {
    const dir = importFixture();
    writeFileSync(join(dir, "lib/runner.ts"), 'import "./x";\n');
    // `zzz-spawn` sorts after every other test by path and reaches lib/x.ts only through a read of lib/runner.ts
    writeFileSync(join(dir, "test/zzz-spawn.test.ts"), `import { join } from "path";\nconst P = join(import.meta.dir, "..", "lib", "runner.ts");\n${PASS("spawn")}`);
    writeFileSync(join(dir, "lib/z.ts"), 'import "./y";\n'); // three hops: yyy-far, z, y, x
    writeFileSync(join(dir, "test/yyy-far.test.ts"), `import "../lib/z";\n${PASS("yfar")}`);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "spawn");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(dir, "lib/x.ts"), "export const x = 3;\n");
    const r = run(dir, "HEAD", SCRIPT, ["--import-budget", "3"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/), r.err).toContain("test/zzz-spawn.test.ts");
    expect(r.err, "the three-hop test that sorts earlier by path is cut instead").toMatch(/cut \d test\(s\) \([^)]*\):.*test\/yyy-far\.test\.ts/);
  });

  test("a deleted source file is named UNMEASURED, not read as nothing importing it", () => {
    const dir = importFixture();
    rmSync(join(dir, "lib/y.ts"));
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toMatch(/UNMEASURED[^\n]*no longer exist: lib\/y\.ts/);
    expect(r.err).toMatch(/imports UNMEASURED/);
  });

  test("a changed .d.ts file, which the walk skips by name, is not reported as outside the walked tree", () => {
    const dir = importFixture();
    writeFileSync(join(dir, "lib/types.d.ts"), "export type T = 1;\n");
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.err).not.toMatch(/outside the walked tree/);
    expect(r.err).not.toMatch(/imports UNMEASURED/);
  });

  test("a sweep the tree-listing router left to CI is not routed by the import router, which counts imports only", () => {
    const dir = importFixture();
    const lister = 'import { test } from "bun:test";\ntest("tmp", () => { const d = mkdtempSync(join(tmpdir(), "x-")); readdirSync(d); });\n';
    writeFileSync(join(dir, "test/temp-lister.test.ts"), lister);
    git(dir, "add", "test/temp-lister.test.ts");
    git(dir, "commit", "-qm", "lister");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split(/\s+/)).not.toContain("test/temp-lister.test.ts");
    expect(r.err).toMatch(/imports 2(?!\d)/);
  });

  test("an import-reached test whose path bun is not handed is named UNMEASURED, not dropped", () => {
    const dir = importFixture();
    writeFileSync(join(dir, "test/odd name.test.ts"), `import "../lib/x";\n${PASS("odd")}`);
    git(dir, "add", "test/odd name.test.ts");
    git(dir, "commit", "-qm", "odd");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    const r = run(dir);
    expect(r.err).toMatch(/UNMEASURED[^\n]*test\/odd name\.test\.ts/);
  });

  test("no cut prints no cut line", () => {
    const dir = importFixture();
    expect(run(dir).err).not.toContain("import budget");
  });

  test("--import-budget needs a whole number", () => {
    const dir = importFixture();
    const r = run(dir, "HEAD", SCRIPT, ["--import-budget", "many"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--import-budget");
  });

  test("a source file the walk cannot see is named UNMEASURED, never read as nothing reaching it", () => {
    const dir = importFixture();
    mkdirSync(join(dir, "elsewhere"));
    writeFileSync(join(dir, "elsewhere/z.ts"), "export const z = 1;\n");
    const r = run(dir);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toMatch(/UNMEASURED[^\n]*elsewhere\/z\.ts/);
  });

  test("the mutant copy (REFUSED = 0) routes the same tests: the router is not a refusal", () => {
    const dir = importFixture();
    const real = run(dir);
    const mutant = run(dir, "HEAD", mutantScript());
    expect(mutant.out).toBe(real.out);
  });
});
