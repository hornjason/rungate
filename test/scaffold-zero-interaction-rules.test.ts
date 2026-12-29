/**
 * Covers SC-1938 (specs/RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md, #5303): a scaffold run
 * with zero human interaction produces a populated, scoped rule set.
 *
 * "Zero human interaction" is executed, not described: `rungate scaffold --fix` runs as a
 * child process with stdin at /dev/null, in a fresh git tree and a scratch HOME, under a
 * timeout. Nothing in `bin/` or `lib/scaffold/` reads stdin today, so this is a regression
 * guard: a step that waited on input would hang to the timeout or end the run non-zero. "Populated" is a rule set read
 * off disk: more than the baseline floor, the baseline render's every file present.
 * "Scoped" is two readings of that same set: the launch surface (the rules that load at
 * start) is a strict subset of the rules written and measures under budget, and its members are
 * exactly the named always-on set. The run mines no rule from the tree's docs (SC-1945 reports
 * that), so "no rule outside the baseline loads at launch" holds here by construction: it is the
 * forward guard for the day a scaffold run writes one, and its probe shows it can fail.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

import { generateScopedRules } from "../lib/generators/agents-md";
import { scanProject } from "../lib/scanner";
import { isPathScoped, measureSurface, rulePaths, SURFACE_BUDGET_BYTES } from "../scripts/check-instruction-surface";

const ROOT = join(import.meta.dir, "..");
const BASELINE_FLOOR = 5;

// The scaffold child may run for up to 120 s; the file budget must strictly exceed that bound (#4901).
setDefaultTimeout(150_000);

let dir = "";
let home = "";
let run: ReturnType<typeof spawnSync>;
let written: string[] = [];
let baseline = new Set<string>();

/** Every rule file under `.claude/rules`, relative to it. */
function ruleFiles(root: string): string[] {
  return (readdirSync(join(root, ".claude", "rules"), { recursive: true }) as string[]).filter(f => f.endsWith(".md")).sort();
}

/**
 * The rules that load at launch: the surface's own reading of which rule is excluded,
 * so this test and the launch-surface gate cannot disagree on what "scoped" means.
 */
function launchRules(root: string): string[] {
  const prefix = ".claude/rules/";
  return measureSurface(root).entries.filter(e => e.excluded === null && e.file.startsWith(prefix)).map(e => e.file.slice(prefix.length));
}

/** Rules outside the baseline that load at launch, one line each. THE decider for "scoped" over mined rules. */
function minedRulesLoadingAtLaunch(root: string, base: ReadonlySet<string>): string[] {
  return launchRules(root).filter(f => !base.has(f));
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rungate-5303-"));
  home = mkdtempSync(join(tmpdir(), "rungate-5303-home-"));
  mkdirSync(join(dir, "docs"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# Probe\n\nA project.\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "probe", scripts: { test: "bun test" } }));
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  baseline = new Set(generateScopedRules(scanProject(dir)).map(r => r.filename));
  run = spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "scaffold", ".", "--fix"], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    encoding: "utf-8",
    env: { ...process.env, CI: "", HOME: home },
  });
  written = ruleFiles(dir);
}, 150_000);
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe("SC-1938: a zero-interaction scaffold run produces a populated, scoped rule set", () => {
  test("SC-1938: the run finishes with stdin closed, and not by timeout or signal", () => {
    expect(run.signal, "scaffold was killed: it waited on input").toBeNull();
    expect(run.status, `scaffold exited ${run.status}:\n${String(run.stdout).slice(-600)}${String(run.stderr).slice(-600)}`).toBe(0);
  });

  test("SC-1938: the rule set is populated: the baseline floor is cleared and every baseline rule is written", () => {
    expect(baseline.size, "the baseline render was empty, so 'every baseline rule is written' is vacuous").toBeGreaterThan(BASELINE_FLOOR);
    expect(written.length).toBeGreaterThan(BASELINE_FLOOR);
    expect([...baseline].filter(f => !written.includes(f)), "baseline rules the run did not write").toEqual([]);
    for (const f of written) expect(readFileSync(join(dir, ".claude", "rules", f), "utf-8").trim().length, `${f} is empty`).toBeGreaterThan(0);
  });

  test("SC-1938: the rule set is scoped: some rules are path-scoped, the launch surface is a strict subset and under budget", () => {
    const scoped = written.filter(f => isPathScoped(readFileSync(join(dir, ".claude", "rules", f), "utf-8")));
    expect(scoped.length, "no written rule carries paths:, so nothing is scoped").toBeGreaterThan(0);
    for (const f of scoped) expect(rulePaths(readFileSync(join(dir, ".claude", "rules", f), "utf-8")).length, `${f} has an empty paths list`).toBeGreaterThan(0);
    const surface = measureSurface(dir);
    expect(surface.entries.filter(e => e.file.startsWith(".claude/rules/")).length).toBe(written.length);
    expect(launchRules(dir).length, "every rule loads at launch: nothing is scoped").toBeLessThan(written.length);
    expect(surface.totalBytes).toBeLessThan(SURFACE_BUDGET_BYTES);
  });

  test("SC-1938: no rule outside the baseline loads at launch (forward guard: the run mines none today)", () => {
    expect(minedRulesLoadingAtLaunch(dir, baseline)).toEqual([]);
  });

  test("SC-1938: only the named always-on rules load at launch: a rule that loses its paths list is found by name", () => {
    // Membership, not a count: a rule that silently drops `paths:` joins the launch surface and
    // is named here. A new always-on rule is a launch-context cost, so it is added to this list on purpose.
    const ALWAYS_ON = ["agent-principles.md", "alignment-process.md", "docs-routing.md", "key-files.md", "parallel-sessions.md", "ship-workflow.md"];
    expect(launchRules(dir).sort()).toEqual(ALWAYS_ON);
  });

  test("SC-1938: the check can fail: an unscoped rule outside the baseline is found, and the same rule with paths is not", () => {
    const probe = mkdtempSync(join(tmpdir(), "rungate-5303-probe-"));
    try {
      const rules = join(probe, ".claude", "rules");
      mkdirSync(rules, { recursive: true });
      writeFileSync(join(probe, "CLAUDE.md"), "# c\n");
      writeFileSync(join(probe, "AGENTS.md"), "# a\n");
      writeFileSync(join(rules, "mined-none.md"), "---\ndescription: x\n---\n\nbody\n");
      writeFileSync(join(rules, "mined-scoped.md"), '---\ndescription: x\npaths:\n  - "lib/**"\n---\n\nbody\n');
      const found = minedRulesLoadingAtLaunch(probe, new Set());
      expect(found).toEqual(["mined-none.md"]);
    } finally {
      rmSync(probe, { recursive: true, force: true });
    }
  });
});
