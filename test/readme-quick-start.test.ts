// #5272: README.md's Quick start must run as written. Its scaffold line wrote
// nothing (without --fix the command only rehearses) and its create-success
// line wrote a template the conformity suite refuses until it is hand-edited.
// This reads the block the way test/readme-ship-account.test.ts reads its
// section, then RUNS the create-success line over the scaffold's seed.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { generateScopedRules, specsRoutingRule } from "../lib/generators/agents-md";
import type { ProjectScan } from "../lib/generators/types";
import { scanSpecs } from "../lib/scanner";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { isDependencyManifest } from "../lib/closing-reference-audit";
import { ownedFileFor } from "../lib/scaffold/owned-files";
import { deferUndeclaredSpecs } from "../lib/scaffold/spec-scope";
import { commitFixture, initFixtureRepo } from "./helpers/git-fixture";
import { claimsIn } from "../lib/issue-filing-gate";
import { seedSuccessDoc } from "../lib/scaffold/steps";
import { readSuccessTemplate, successViolations } from "../lib/success-doc";
import { governsOf, isValidGoverns } from "../lib/spec-registry";

const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
const CREATE_SUCCESS = join(import.meta.dir, "..", "scripts", "create-success.ts");
const CREATE_SPEC = join(import.meta.dir, "..", "scripts", "create-spec.ts");
const CLI = join(import.meta.dir, "..", "bin", "rungate.ts");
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

  // #5368: the spec create-spec writes is born the way the next
  // scaffold would leave it, so a first re-scaffold writes no consumer-owned file.
  const BANK = ".claude/spec-deferral-ratchet.json";
  const createSpecLine = (root: string) =>
    Bun.spawnSync(["bun", CREATE_SPEC, "--project-root", root, ...shellSplit(lineOf("create-spec")).slice(3)], { cwd: root });

  test("create-spec declares the spec's board scope and banks it, and the scaffold's step then writes nothing (#5368)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    const run = createSpecLine(root);
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    const specPath = join(root, "specs", "TITLE-SPEC.md");
    expect(readFileSync(specPath, "utf8")).toContain("board: { scope: deferred }");
    expect(JSON.parse(readFileSync(join(root, BANK), "utf8")).deferred).toEqual([
      { path: "specs/TITLE-SPEC.md", criteria: 0 },
    ]);
    const before = [readFileSync(specPath, "utf8"), readFileSync(join(root, BANK), "utf8")];
    const actions: string[] = [];
    deferUndeclaredSpecs(root, actions);
    expect(actions.filter(a => /^(UPDATED|CREATED|REFUSED)/.test(a))).toEqual([]);
    expect([readFileSync(specPath, "utf8"), readFileSync(join(root, BANK), "utf8")]).toEqual(before);
  });

  test("create-spec leaves a spec that already declares a scope as written, and banks only the new one (#5368)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    mkdirSync(join(root, "specs"), { recursive: true });
    const other = join(root, "specs", "OTHER-SPEC.md");
    const otherText = "---\ntitle: Other\ngoverns: other things entirely\nboard: { scope: active, prefix: other }\n---\n\n# Other\n";
    writeFileSync(other, otherText);
    const run = createSpecLine(root);
    expect(run.exitCode).toBe(0);
    expect(readFileSync(other, "utf8")).toBe(otherText);
    const bank = JSON.parse(readFileSync(join(root, BANK), "utf8")).deferred;
    expect(bank.map((r: { path: string }) => r.path)).toEqual(["specs/TITLE-SPEC.md"]);
  });

  test("a refused scope step prints its REFUSED line, exits non-zero, and leaves no half-written bank (#5368)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, BANK), "{ not json");
    const run = createSpecLine(root);
    expect(run.stdout.toString()).toContain("REFUSED: spec board scopes");
    expect(run.exitCode).toBe(1);
    expect(readFileSync(join(root, BANK), "utf8")).toBe("{ not json");
    expect(readFileSync(join(root, "specs", "TITLE-SPEC.md"), "utf8")).not.toContain("board:");
  });

  test("scaffold, create-spec, commit, scaffold again: every changed path is a manifest or scaffold-owned (#5368)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: root }).stdout.toString();
    const scaffold = () => {
      const r = Bun.spawnSync(["bun", CLI, "scaffold", ".", "--fix"], { cwd: root });
      expect(r.exitCode).toBe(0);
    };
    initFixtureRepo(root);
    writeFileSync(join(root, "README.md"), "# seeded\n");
    commitFixture(root, "seed");
    scaffold();
    commitFixture(root, "scaffold");
    expect(createSpecLine(root).exitCode).toBe(0);
    commitFixture(root, "spec");
    scaffold();
    const changed = git("status", "--porcelain", "-uall")
      .split("\n")
      .filter(Boolean)
      .map(l => l.slice(3));
    const unowned = changed.filter(p => !(isDependencyManifest(p) || ownedFileFor(p) !== null));
    expect(unowned).toEqual([]);
    expect(changed).not.toContain("specs/TITLE-SPEC.md");
    expect(changed).not.toContain(BANK);
  });

  // #5377: the routing rule lists the spec the moment it exists, so HYGIENE-4 runs on the
  // first push and a later spec needs no re-scaffold.
  const ROUTING = ".claude/rules/specs-routing.md";
  const specFiles = (root: string) =>
    readdirSync(join(root, "specs")).filter(f => f.endsWith(".md") && f !== "SPEC-TEMPLATE.md");
  const rulesWritten = (root: string) =>
    existsSync(join(root, ".claude", "rules")) ? readdirSync(join(root, ".claude", "rules")) : [];

  test("create-spec writes specs-routing.md listing the spec, and nothing else under .claude/rules/ (#5377)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    const run = createSpecLine(root);
    expect(run.exitCode).toBe(0);
    const text = readFileSync(join(root, ROUTING), "utf8");
    for (const f of specFiles(root)) expect(text).toContain(f);
    expect(text).toContain("TITLE-SPEC.md");
    expect(rulesWritten(root)).toEqual(["specs-routing.md"]);
    const out = run.stdout.toString();
    const ruleLines = out.split("\n").filter(l => l.includes(".claude/rules/"));
    expect(ruleLines.length).toBe(1);
    expect(ruleLines[0]).toContain("specs-routing.md");
    expect(out).not.toContain("REFRESHED");
  });

  test("a second create-spec rewrites the table so it names both specs (#5377)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    expect(createSpecLine(root).exitCode).toBe(0);
    const second = Bun.spawnSync(
      ["bun", CREATE_SPEC, "--project-root", root, "Billing", "Billing exports and invoices"],
      { cwd: root },
    );
    expect(second.exitCode).toBe(0);
    const text = readFileSync(join(root, ROUTING), "utf8");
    expect(text).toContain("TITLE-SPEC.md");
    expect(text).toContain("BILLING-SPEC.md");
  });

  test("a hand-edited routing rule is kept byte for byte, and the output says PRESERVED and names HYGIENE-4 (#5377)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    mkdirSync(join(root, ".claude", "rules"), { recursive: true });
    const mine = "---\ndescription: mine\n---\n\nmy own routing table, no stamp\n";
    writeFileSync(join(root, ROUTING), mine);
    const run = createSpecLine(root);
    expect(run.exitCode).toBe(0);
    expect(readFileSync(join(root, ROUTING), "utf8")).toBe(mine);
    const out = run.stdout.toString();
    expect(out).toContain("PRESERVED: .claude/rules/specs-routing.md");
    const line = out.split("\n").find(l => l.includes("HYGIENE-4 will refuse"));
    expect(line).toContain("TITLE-SPEC.md");
  });

  test("a hand-edited routing rule that already lists the spec draws no HYGIENE-4 warning (#5377)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    mkdirSync(join(root, ".claude", "rules"), { recursive: true });
    const mine = "---\ndescription: mine\n---\n\n| TITLE-SPEC.md | whatever |\n";
    writeFileSync(join(root, ROUTING), mine);
    const run = createSpecLine(root);
    expect(run.exitCode).toBe(0);
    expect(readFileSync(join(root, ROUTING), "utf8")).toBe(mine);
    const out = run.stdout.toString();
    expect(out).toContain("PRESERVED: .claude/rules/specs-routing.md");
    expect(out).not.toContain("HYGIENE-4 will refuse");
  });

  test("a routing rule that cannot be written is REFUSED, the spec stays written, and the exit is non-zero (#5377)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".claude", "rules"), "a file where the directory should be\n");
    const run = createSpecLine(root);
    expect(run.exitCode).toBe(1);
    expect(run.stdout.toString()).toContain("REFUSED: .claude/rules/specs-routing.md was not written");
    expect(readFileSync(join(root, "specs", "TITLE-SPEC.md"), "utf8")).toContain("# ");
  });

  test("generateScopedRules and the routing builder return the same specs-routing.md for one scan (#5377)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    expect(createSpecLine(root).exitCode).toBe(0);
    const specs = scanSpecs(root);
    const viaScan = generateScopedRules({ ...({} as ProjectScan), root, specs, keyFiles: [], testFiles: [], docRouting: [], categories: [], refFiles: [], consumers: [], hasCodeMap: true, testCmd: "bun test", harnessConfig: null } as ProjectScan)
      .find(r => r.filename === "specs-routing.md");
    expect(viaScan?.content).toBe(specsRoutingRule(root, specs).content);
  });

  test("scaffold --fix after create-spec leaves the tree clean, and the scaffolded suite runs HYGIENE-4 on both pushes (#5377)", () => {
    const root = mkdtempSync(join(tmpdir(), "readme-quick-start-"));
    roots.push(root);
    const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: root }).stdout.toString();
    // The scaffolded suite, as the pre-push hook runs it. A skipped HYGIENE-4 reads as a passed
    // testcase, so the assertion is on the printed SKIP line, not on the exit code alone.
    const suite = () => {
      const r = Bun.spawnSync(["bun", "test", "test/scaffold-conformity.test.ts"], { cwd: root });
      return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
    };
    initFixtureRepo(root);
    writeFileSync(join(root, "README.md"), "# seeded\n");
    commitFixture(root, "seed");
    expect(Bun.spawnSync(["bun", CLI, "scaffold", ".", "--fix"], { cwd: root }).exitCode).toBe(0);
    commitFixture(root, "scaffold");
    expect(createSpecLine(root).exitCode).toBe(0);
    commitFixture(root, "spec");
    const before = readFileSync(join(root, ROUTING), "utf8");
    expect(Bun.spawnSync(["bun", CLI, "scaffold", ".", "--fix"], { cwd: root }).exitCode).toBe(0);
    expect(readFileSync(join(root, ROUTING), "utf8")).toBe(before);
    expect(git("status", "--porcelain", "-uall")).toBe("");
    // First push: the check runs and passes.
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(join(import.meta.dir, ".."), join(root, "node_modules", "rungate"));
    const first = suite();
    expect(first.out).not.toContain("SKIP HYGIENE-4");
    expect(first.out).not.toMatch(/error: HYGIENE-4|\(fail\)[^\n]*HYGIENE-4/);
    expect(first.code).toBe(0);
    // A second spec, committed with no scaffold run between: still listed, still passing.
    const second = Bun.spawnSync(["bun", CREATE_SPEC, "--project-root", root, "Billing", "Billing exports and invoices"], { cwd: root });
    expect(second.exitCode).toBe(0);
    commitFixture(root, "second spec");
    const again = suite();
    expect(again.out).not.toContain("SKIP HYGIENE-4");
    expect(again.out).not.toMatch(/error: HYGIENE-4|\(fail\)[^\n]*HYGIENE-4/);
    expect(again.code).toBe(0);
  });

  test("every `bunx rungate <name>` in the block names a CLI command, or is --help", () => {
    expect(commands.length).toBeGreaterThan(0);
    for (const line of commands) {
      const name = line.split(/\s+/)[2];
      expect(name === "--help" || Object.hasOwn(CLI_COMMANDS, name)).toBe(true);
    }
  });
});
