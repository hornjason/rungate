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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "agent-test.ts");
const dirs: string[] = [];

function git(dir: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "rg-agent-test-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  Bun.spawnSync(["git", "-C", dir, "config", "user.email", "t@example.com"]);
  Bun.spawnSync(["git", "-C", dir, "config", "user.name", "t"]);
  writeFileSync(join(dir, "notes.txt"), "base\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "base");
  return dir;
}

const CENSUS = join(import.meta.dir, "..", "scripts", "census-routing.ts");

// A mutant copy with the one refusal constant set to 0, run from a temp dir.
function mutantScript(): string {
  const src = readFileSync(SCRIPT, "utf8");
  expect(src.match(/export const REFUSED = 2;/g)?.length, "REFUSED is defined once").toBe(1);
  expect(src.match(/process\.exit\((?!REFUSED|0|run\.exitCode)/g), "no refusal bypasses the constant").toBeNull();
  expect(src, "a relative import would kill the mutant on resolution").not.toMatch(/from\s+["']\./);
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

describe("#3486: agent-test runs the changed test files plus the census line", () => {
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
    expect(out[0], "the log path is printed first").toBe(`agent-test: log ${log}`);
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
    expect(last, "failing title in the last lines").toContain("flaky timeout title");
    expect(last, "log path in the last lines").toContain(log);
    expect(out.find(l => /^agent-test: suite .*b\.test\.ts/.test(l)), "failed suite is marked").toMatch(/1 pass, 1 fail/);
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
});
