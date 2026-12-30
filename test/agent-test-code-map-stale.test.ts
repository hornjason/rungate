/**
 * #4690: a targeted `agent-test` run compares CODE-MAP.md's `scanned-files:` line with the tree's, so a diff that
 * adds a source file without regenerating the map fails the run that every worker runs first, not only the full
 * run (`test/harness-fixed-point.test.ts`). Three cases on a temp git repo, and two mutants: the comparison
 * skipped, and a mismatch printed but exiting 0 (checks-must-be-able-to-fail.md).
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { scannedFilesLine } from "../lib/generators/code-map";
import { sourceFiles } from "../lib/route-scan";

setDefaultTimeout(60_000);

const SCRIPTS = join(import.meta.dir, "..", "scripts");
const SCRIPT = join(import.meta.dir, "..", "scripts", "agent-test.ts");
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

const writeMap = (dir: string) =>
  writeFileSync(join(dir, "CODE-MAP.md"), `---\n${scannedFilesLine(sourceFiles(dir))}\n---\n# map\n`);

/** A committed repo whose CODE-MAP.md matches its tree (unless `withMap` is false). */
function fixture(withMap = true): string {
  const dir = mkdtempSync(join(tmpdir(), "rg-agent-test-map-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  Bun.spawnSync(["git", "-C", dir, "config", "user.email", "t@example.com"]);
  Bun.spawnSync(["git", "-C", dir, "config", "user.name", "t"]);
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "lib", "a.ts"), "export const a = 1;\n");
  if (withMap) writeMap(dir);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "base");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  return dir;
}

function stubCensus(): string {
  const d = mkdtempSync(join(tmpdir(), "rg-agent-test-map-census-"));
  dirs.push(d);
  const f = join(d, "census.ts");
  writeFileSync(f, 'console.log("bun test");\n');
  return f;
}

function run(dir: string, script = SCRIPT) {
  const r = Bun.spawnSync(["bun", script, "--root", dir, "--base", "HEAD", "--census", stubCensus(), "--regex-backtracking", join(SCRIPTS, "regex-backtracking.ts"), "--text-dependents", join(SCRIPTS, "text-dependents.ts")], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, CLAUDECODE: "1", AGENT: "1", REPL_ID: "1" },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const STALE = "CODE-MAP.md is stale for this file set";
const REPAIR = "bun bin/rungate.ts generate-code-map .";

/** A mutant copy of the script, its relative imports made absolute, with one edit applied. */
function mutant(edit: (src: string) => string): string {
  let src = readFileSync(SCRIPT, "utf8");
  for (const mod of ["affected-tests", "generators/code-map", "live-board-items", "local-test-budget", "route-scan", "text-path-scan"]) {
    const imp = `from "../lib/${mod}"`;
    expect(src.split(imp).length - 1, `the ${mod} import is one site`).toBe(1);
    src = src.replace(imp, `from ${JSON.stringify(join(import.meta.dir, "..", "lib", mod))}`);
  }
  expect(src, "a relative import would kill the mutant on resolution").not.toMatch(/from\s+["']\./);
  const edited = edit(src);
  expect(edited, "the mutant edit changed the script").not.toBe(src);
  const d = mkdtempSync(join(tmpdir(), "rg-agent-test-map-mutant-"));
  dirs.push(d);
  const f = join(d, "agent-test.ts");
  writeFileSync(f, edited);
  return f;
}

describe("agent-test CODE-MAP.md staleness (#4690)", () => {
  test("a diff that adds a source file without regenerating the map fails with the repair line; regenerated, it does not", () => {
    const dir = fixture();
    writeFileSync(join(dir, "lib", "b.ts"), "export const b = 2;\n");
    const stale = run(dir);
    expect(stale.out).toContain(STALE);
    expect(stale.out).toContain(REPAIR);
    expect(stale.code).toBe(1);

    writeMap(dir);
    const fresh = run(dir);
    expect(fresh.out + fresh.err).not.toContain(STALE);
    expect(fresh.code).not.toBe(1);
  });

  test("a diff that changes only an existing file's content runs the comparison and prints nothing", () => {
    const dir = fixture();
    writeFileSync(join(dir, "lib", "a.ts"), "export const a = 2;\n");
    const r = run(dir);
    expect(r.out + r.err).not.toContain(STALE);
    expect(r.out + r.err).not.toContain("UNMEASURED — CODE-MAP.md");
    expect(r.code).not.toBe(1);
  });

  test("a repo with no CODE-MAP.md prints UNMEASURED and does not fail on that account", () => {
    const dir = fixture(false);
    writeFileSync(join(dir, "lib", "b.ts"), "export const b = 2;\n");
    const r = run(dir);
    expect(r.err).toContain("UNMEASURED — CODE-MAP.md is missing or has no `scanned-files:` line");
    expect(r.out).not.toContain(STALE);
    expect(r.code).not.toBe(1);
  });

  test("a real run that routes a suite, on a stale map, exits 1 with the finding repeated last and no fenced evidence block", () => {
    const dir = fixture();
    writeFileSync(join(dir, "lib", "b.ts"), "export const b = 2;\n");
    writeFileSync(join(dir, "ok.test.ts"), 'import { expect, test } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n');
    const r = run(dir);
    expect(r.out).toContain("1 suites, 1 pass, 0 fail");
    expect(r.out.trimEnd().split("\n").at(-1), "the finding closes the run").toContain(STALE);
    expect(r.out).not.toContain("```");
    expect(r.code).toBe(1);
    const m = mutant(s => s.replace("process.exit(run.exitCode || regexExit || typecheckExit || mapExit);", "process.exit(run.exitCode || regexExit || typecheckExit);"));
    expect(run(dir, m).code, "without the final mapExit the same run exits 0").toBe(0);
  });

  test("a source file in a gitignored folder is not in the file set, as in the full run", () => {
    const dir = fixture();
    writeFileSync(join(dir, ".gitignore"), "scratch/\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "ignore");
    mkdirSync(join(dir, "scratch"));
    writeFileSync(join(dir, "scratch", "left.ts"), "export const x = 1;\n");
    writeFileSync(join(dir, "lib", "a.ts"), "export const a = 3;\n");
    const r = run(dir);
    expect(r.out + r.err).not.toContain(STALE);
    expect(r.code).not.toBe(1);
  });

  test("the printed repair, run on a tree with a gitignored source file, clears the check", () => {
    const dir = fixture();
    writeFileSync(join(dir, ".gitignore"), "scratch/\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "ignore");
    mkdirSync(join(dir, "scratch"));
    writeFileSync(join(dir, "scratch", "left.ts"), "export const x = 1;\n");
    writeFileSync(join(dir, "lib", "b.ts"), "export const b = 2;\n");
    expect(run(dir).out, "stale before the repair").toContain(STALE);
    const gen = Bun.spawnSync(["bun", join(SCRIPTS, "generate-code-map.ts"), dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, CLAUDECODE: "1" } });
    expect(gen.exitCode, gen.stderr.toString()).toBe(0);
    const after = run(dir);
    expect(after.out + after.err).not.toContain(STALE);
    expect(after.code).not.toBe(1);
  });

  test("mutant: the comparison skipped — the stale case goes green", () => {
    const dir = fixture();
    writeFileSync(join(dir, "lib", "b.ts"), "export const b = 2;\n");
    const m = mutant(s => s.replace("if (committed !== scannedFilesLine(sourceFiles(top).filter(f => inCommit.has(f)))) {", "if (false) {"));
    const r = run(dir, m);
    expect(r.out).not.toContain(STALE);
    expect(run(dir).out, "the real script reads the same tree red").toContain(STALE);
  });

  test("mutant: a mismatch printed but exiting 0 — the exit assertion goes red", () => {
    const dir = fixture();
    writeFileSync(join(dir, "lib", "b.ts"), "export const b = 2;\n");
    const m = mutant(s => s.replace("const mapExit = mapStale ? 1 : 0;", "const mapExit = 0;"));
    const r = run(dir, m);
    expect(r.out, "the mutant still prints the finding").toContain(STALE);
    expect(r.code, "…and no longer exits 1").not.toBe(1);
    expect(run(dir).code).toBe(1);
  });
});
