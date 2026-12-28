// #5272: README.md's Quick start must run as written. Its scaffold line wrote
// nothing (without --fix the command only rehearses) and its create-success
// line wrote a template the conformity suite refuses until it is hand-edited.
// This reads the block the way test/readme-ship-account.test.ts reads its
// section, then RUNS the create-success line over the scaffold's seed.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { claimsIn } from "../lib/issue-filing-gate";
import { seedSuccessDoc } from "../lib/scaffold/steps";
import { readSuccessTemplate, successViolations } from "../lib/success-doc";
import { governsOf, isValidGoverns } from "../lib/spec-registry";

const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
const CREATE_SUCCESS = join(import.meta.dir, "..", "scripts", "create-success.ts");
const CREATE_SPEC = join(import.meta.dir, "..", "scripts", "create-spec.ts");
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function section(from: string, to: string): string {
  const start = readme.indexOf(from);
  const end = readme.indexOf(to, start + from.length);
  if (start === -1 || end === -1) throw new Error(`README has no ${from} .. ${to} span`);
  return readme.slice(start, end);
}

/** The Quick start's fenced block, with a trailing-backslash continuation joined to one line. */
const block = section("## Quick start", "\nThe planning and board commands").replace(/\\\n\s*/g, " ");
const commands = block.split("\n").filter(l => /^bunx rungate /.test(l));
const lineOf = (name: string): string => {
  const hits = commands.filter(l => l.split(/\s+/)[2] === name);
  if (hits.length !== 1) throw new Error(`Quick start has ${hits.length} ${name} lines, wanted 1`);
  return hits[0];
};

/** Split a command line as a shell would: quotes group, an unquoted `#` word starts a comment. */
function shellSplit(line: string): string[] {
  const words: string[] = [];
  let cur = "";
  let started = false;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      started = true;
    } else if (/\s/.test(c)) {
      if (started) words.push(cur);
      cur = "";
      started = false;
    } else if (c === "#" && !started) {
      break;
    } else {
      cur += c;
      started = true;
    }
  }
  if (quote) throw new Error(`unterminated ${quote} in: ${line}`);
  if (started) words.push(cur);
  return words;
}

describe("README's Quick start runs as written (#5272)", () => {
  test("the scaffold line carries --fix and says what happens without it", () => {
    const line = lineOf("scaffold");
    expect(shellSplit(line)).toContain("--fix");
    const comment = line.slice(line.indexOf(" #") + 2);
    expect(comment).toContain("rehears");
    expect(comment).toContain("Human steps owed");
    expect(comment).toContain("OWED");
    expect(comment).toContain("UNMEASURED");
  });

  test("the create-success line carries all five flags", () => {
    const words = shellSplit(lineOf("create-success"));
    for (const flag of ["--thing", "--not", "--claim", "--fails", "--measure"]) {
      expect(words).toContain(flag);
    }
  });

  test("run over the scaffold's seed it exits 0 and writes a SUCCESS.md the filing gate reads", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    seedSuccessDoc(root, []);
    const args = shellSplit(lineOf("create-success")).slice(3);
    const run = Bun.spawnSync(["bun", CREATE_SUCCESS, "--project-root", root, ...args], { cwd: root });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    const text = readFileSync(join(root, "SUCCESS.md"), "utf8");
    expect(text).not.toContain("rungate:placeholder");
    const verdict = successViolations(text, readSuccessTemplate());
    expect(verdict.violations).toEqual([]);
    expect(verdict.unmeasured).toBeNull();
    expect(claimsIn(text)).toEqual({ kind: "claims", numbers: [1] });
  });

  test("the create-spec line, run as written, writes a spec whose governs HYGIENE-1 admits (#5294)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    const line = lineOf("create-spec");
    const args = shellSplit(line).slice(3);
    const run = Bun.spawnSync(["bun", CREATE_SPEC, "--project-root", root, ...args], { cwd: root });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    const written = /Created specs\/(\S+)/.exec(run.stdout.toString());
    expect(written).not.toBeNull();
    const governs = governsOf(readFileSync(join(root, "specs", written![1]), "utf8"));
    expect(isValidGoverns(governs)).toBe(true);
    expect(governs!.trim().length).toBeGreaterThanOrEqual(6);
    const comment = line.slice(line.indexOf(" #") + 2);
    expect(comment).toContain("governs");
    expect(comment).toContain("refuses");
  });

  test("create-spec with only a title still writes the spec, and its notice names HYGIENE-1 and the two-argument form (#5294)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    const run = Bun.spawnSync(["bun", CREATE_SPEC, "--project-root", root, "Title"], { cwd: root });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    const out = run.stdout.toString();
    expect(isValidGoverns(governsOf(readFileSync(join(root, "specs", "TITLE-SPEC.md"), "utf8")))).toBe(false);
    expect(out).toContain("HYGIENE-1");
    expect(out).toContain('rungate create-spec "Title" "what it governs"');
    expect(out).not.toContain("update it before scaffolding");
  });

  test("every `bunx rungate <name>` in the block names a CLI command, or is --help", () => {
    expect(commands.length).toBeGreaterThan(0);
    for (const line of commands) {
      const name = line.split(/\s+/)[2];
      expect(name === "--help" || Object.hasOwn(CLI_COMMANDS, name)).toBe(true);
    }
  });
});
