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
