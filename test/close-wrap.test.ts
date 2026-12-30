/**
 * #5425 (A of #5405): the `gh` wrapper reads a close at run time.
 *
 * The text guard (`hooks/IssueCloseGuard.hook.ts`) reads a Bash command before the shell has expanded it. These rows run
 * real shell lines with `hooks/gh-wrap/gh` first on PATH and a recording fake as the real gh, so what is judged is the
 * argv that reaches `gh`, not the text that was typed.
 *
 * P-055 sandbox guard: nothing below may reach a real `gh`, which would close a real issue. `sandboxRefusal` runs before
 * every spawn and the harness throws on a refusal; a row proves the refusal can fail.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, dirname, join, resolve, sep } from "path";

const REPO_ROOT = join(import.meta.dir, "..");
const WRAP_DIR = join(REPO_ROOT, "hooks", "gh-wrap");

/**
 * The refusal that keeps a test from touching a real gh: RUNGATE_GH_REAL must point into the test's temp dir (the
 * recorder), and no PATH entry other than the wrapper's own folder may hold a `gh`. An empty PATH entry is the working
 * directory, so it counts as an entry too.
 */
export function sandboxRefusal(env: Record<string, string | undefined>, tmp: string, wrapDir: string = WRAP_DIR): string | null {
  const real = env.RUNGATE_GH_REAL;
  const root = resolve(tmp) + sep;
  if (!real) return "RUNGATE_GH_REAL is unset: the wrapper would search PATH and could run a real gh";
  if (!resolve(real).startsWith(root)) return `RUNGATE_GH_REAL (${real}) is outside the test's temp dir ${tmp}`;
  for (const entry of (env.PATH ?? "").split(delimiter)) {
    if (entry === "") return "PATH holds an empty entry, which is the working directory";
    if (resolve(entry) === resolve(wrapDir)) continue;
    if (existsSync(join(entry, "gh"))) return `PATH entry ${entry} resolves a gh that is not the wrapper`;
  }
  return null;
}

/** `rg` is part of the Q3 line, so a sandbox without one is a failure, never a skip. */
function findRg(): string {
  for (const d of (process.env.PATH ?? "").split(delimiter)) if (d && existsSync(join(d, "rg"))) return join(d, "rg");
  const named = process.env.RUNGATE_TEST_RG;
  if (named && existsSync(named)) return named;
  throw new Error("no `rg` binary on PATH and RUNGATE_TEST_RG names none: these rows run `rg --pre`, so install ripgrep (a shell function is not a binary)");
}

const TOOLS = ["bash", "sh", "cat", "date", "env", "xargs", "tee", "cp", "nice", "run-parts", "awk", "dirname", "mkdir", "chmod", "printf", "sleep", "head", "tr", "node", "rm", "ls", "grep", "sed"];

function onRealPath(tool: string): string | null {
  for (const d of (process.env.PATH ?? "").split(delimiter)) if (d && existsSync(join(d, tool)) && d !== WRAP_DIR) return join(d, tool);
  return null;
}

interface Sandbox { tmp: string; calls: string; env: Record<string, string>; }
const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

function makeSandbox(extra: Record<string, string> = {}): Sandbox {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "close-wrap-")));
  made.push(tmp);
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  for (const t of TOOLS) { const p = onRealPath(t); if (p) symlinkSync(p, join(bin, t)); }
  symlinkSync(findRg(), join(bin, "rg"));
  symlinkSync(process.execPath, join(bin, "bun"));
  const calls = join(tmp, "calls.log");
  const recorder = join(tmp, "real-gh");
  writeFileSync(recorder, `#!/bin/bash\nprintf 'CALL %s\\n' "$*" >> "${calls}"\nexit 0\n`);
  chmodSync(recorder, 0o755);
  mkdirSync(join(tmp, "work"));
  mkdirSync(join(tmp, "harness", "gates"), { recursive: true });
  mkdirSync(join(tmp, "home"));
  const env: Record<string, string> = {
    PATH: [WRAP_DIR, bin].join(delimiter),
    HOME: join(tmp, "home"),
    RUNGATE_GH_REAL: recorder,
    RUNGATE_WORK_DIR: join(tmp, "work"),
    HARNESS_ROOT: join(tmp, "harness"),
    GITHUB_API_URL: "http://127.0.0.1:1",
    ...extra,
  };
  return { tmp, calls, env };
}

/** Runs one shell script in the sandbox; refuses first if the sandbox could reach a real gh. */
function run(sb: Sandbox, script: string, over: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string; calls: string[] } {
  const env = { ...sb.env, ...over };
  const refusal = sandboxRefusal(env, sb.tmp);
  if (refusal) throw new Error(`sandbox refused to run (P-055): ${refusal}`);
  const r = spawnSync("bash", ["-c", script], { cwd: sb.tmp, env, encoding: "utf-8", timeout: 60_000 });
  const calls = existsSync(sb.calls) ? readFileSync(sb.calls, "utf-8").split("\n").filter(Boolean) : [];
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", calls };
}

describe("P-055 sandbox guard: no row can reach a real gh", () => {
  test("a PATH entry that holds a real gh is refused", () => {
    const sb = makeSandbox();
    const real = onRealPath("gh");
    expect(real, "this row needs a real gh somewhere on PATH to prove the refusal").not.toBeNull();
    const poisoned = { ...sb.env, PATH: [sb.env.PATH, dirname(real!)].join(delimiter) };
    expect(sandboxRefusal(poisoned, sb.tmp)).toMatch(/resolves a gh/);
    expect(() => run(sb, "true", { PATH: poisoned.PATH })).toThrow(/sandbox refused to run/);
  });

  test("RUNGATE_GH_REAL outside the temp dir, or unset, is refused", () => {
    const sb = makeSandbox();
    expect(sandboxRefusal({ ...sb.env, RUNGATE_GH_REAL: "/usr/bin/gh" }, sb.tmp)).toMatch(/outside the test's temp dir/);
    expect(sandboxRefusal({ ...sb.env, RUNGATE_GH_REAL: undefined }, sb.tmp)).toMatch(/unset/);
    expect(() => run(sb, "true", { RUNGATE_GH_REAL: "/usr/bin/gh" })).toThrow(/sandbox refused to run/);
  });

  test("an empty PATH entry (the working directory) is refused", () => {
    const sb = makeSandbox();
    expect(sandboxRefusal({ ...sb.env, PATH: `${sb.env.PATH}${delimiter}` }, sb.tmp)).toMatch(/empty entry/);
  });

  test("the sandbox the rows use passes the refusal", () => {
    const sb = makeSandbox();
    expect(sandboxRefusal(sb.env, sb.tmp)).toBeNull();
    expect(run(sb, "true").status).toBe(0);
  });

  test("rg is a binary in the sandbox (a missing rg fails here, never skips)", () => {
    const sb = makeSandbox();
    const r = run(sb, "rg --version");
    expect(r.status).toBe(0);
  });
});
