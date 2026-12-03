/**
 * `.github/renovate.json`, generated — #3115, SC-2823, ADR-031 decision 2.
 *
 * The criterion is a list of behaviours of Renovate under this config, so the
 * cases do not grep the file for a key: `effective` applies `packageRules` the
 * way Renovate does (in order, a later rule wins, `*` and `!` in package-name
 * patterns) to a described update and returns what Renovate would do with it.
 * Each behaviour in the criterion is then asked of the config the scaffold
 * actually WROTE into a throwaway consumer, not of the builder's return value.
 *
 * `effective` supports only the matchers this config uses, and refuses any
 * other, so a rule that grows a matcher the evaluator cannot read fails loudly
 * rather than being ignored (a detector narrower than what it detects).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OWNED_FILES } from "../lib/scaffold/owned-files";
import { createCiWorkflows } from "../lib/scaffold/steps";
import {
  BUN_GROUP_PACKAGES,
  RENOVATE_CONFIG_PATH,
  RUNGATE_UPGRADE_LABEL,
  buildRenovateConfig,
  renovateConfigJson,
  type RenovateConfig,
} from "../lib/scaffold/renovate-config";
import { RUNGATE_UPGRADE_AUTHOR_EMAIL } from "../lib/scaffold/rungate-upgrade-workflow";
import { PINNING, actionRepo } from "../lib/workflow-actions";
import { renovateAppStep } from "../lib/scaffold/human-steps";

const ROOT = join(import.meta.dir, "..");

type Update = { dep: string; type: "major" | "minor" | "patch"; manager: string; datasource: string };

const MATCHERS = new Set(["description", "matchDatasources", "matchPackageNames", "matchUpdateTypes", "matchManagers"]);

function nameMatches(patterns: string[], dep: string): boolean {
  const positives = patterns.filter(p => !p.startsWith("!"));
  const negatives = patterns.filter(p => p.startsWith("!")).map(p => p.slice(1));
  if (negatives.includes(dep)) return false;
  return positives.length === 0 || positives.includes("*") || positives.includes(dep);
}

/** What Renovate does with one update under `config`: the merged result of the update-type block and every rule that matches. */
function effective(config: RenovateConfig, u: Update): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const typeBlock = config[u.type];
  if (typeBlock && typeof typeBlock === "object") Object.assign(out, typeBlock);
  for (const rule of config.packageRules as Record<string, unknown>[]) {
    const matchers = Object.keys(rule).filter(k => k.startsWith("match") || k === "description");
    for (const k of matchers) {
      if (!MATCHERS.has(k)) throw new Error(`the evaluator does not read ${k}`);
    }
    if (rule.matchDatasources && !(rule.matchDatasources as string[]).includes(u.datasource)) continue;
    if (rule.matchManagers && !(rule.matchManagers as string[]).includes(u.manager)) continue;
    if (rule.matchUpdateTypes && !(rule.matchUpdateTypes as string[]).includes(u.type)) continue;
    if (rule.matchPackageNames && !nameMatches(rule.matchPackageNames as string[], u.dep)) continue;
    for (const [k, v] of Object.entries(rule)) if (!MATCHERS.has(k)) {
      out[k] = k === "addLabels" ? [...((out.addLabels as string[]) ?? []), ...(v as string[])] : v;
    }
  }
  return out;
}

/** Scaffold a throwaway consumer and return the file the scaffold wrote there, or null. */
function written(): string | null {
  const root = mkdtempSync(join(tmpdir(), "rg-renovate-"));
  try {
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" } }),
    );
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", devDependencies: { rungate: "0.8.49" } }));
    createCiWorkflows(root, [], { force: true });
    const path = join(root, RENOVATE_CONFIG_PATH);
    return existsSync(path) ? readFileSync(path, "utf-8") : null;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const text = written();
const config: RenovateConfig = text ? JSON.parse(text) : { packageRules: [] };
const npm = (dep: string, type: Update["type"]): Update => ({ dep, type, manager: "bun", datasource: "npm" });

describe("#3115, cites SC-2823 (OSV clause is the successor's): `rungate scaffold` writes a Renovate config in which every pending update is listed and each class of update behaves as ADR-031 says", () => {
  test("the scaffold writes .github/renovate.json, and it is exactly what the builder renders", () => {
    expect(text).not.toBeNull();
    expect(text).toBe(renovateConfigJson());
  });

  test("the Dependency Dashboard is on, and its footer says the issue serves no criterion", () => {
    expect(config.dependencyDashboard).toBe(true);
    expect(config.dependencyDashboardFooter).toContain("serves no criterion");
    expect(config.dependencyDashboardFooter).toContain("ADR-031");
  });

  test("a patch or minor update opens weekly, in one group, and merges itself", () => {
    for (const type of ["patch", "minor"] as const) {
      const a = effective(config, npm("lodash", type));
      const b = effective(config, npm("zod", type));
      expect(a.schedule).toEqual(["before 6am on monday"]);
      expect(a.automerge).toBe(true);
      expect(a.groupName).toBeString();
      expect(a.groupName).toBe(b.groupName);
    }
  });

  test("a patch or minor update that is not npm opens weekly too, and does not merge itself", () => {
    for (const type of ["patch", "minor"] as const) {
      const u = effective(config, { dep: "node", type, manager: "dockerfile", datasource: "docker" });
      expect(u.schedule, type).toEqual(["before 6am on monday"]);
      expect(u.automerge, type).toBeUndefined();
    }
  });

  test("every major update waits for approval on the Dashboard, never merges itself, and says so", () => {
    for (const dep of ["lodash", "rungate", "bun", "bun-types", "@types/bun"]) {
      const m = effective(config, npm(dep, "major"));
      expect(m.dependencyDashboardApproval, dep).toBe(true);
      expect(m.automerge, dep).toBe(false);
      expect(m.addLabels, dep).toContain("major-update");
    }
    expect(effective(config, { dep: "oven/bun", type: "major", manager: "dockerfile", datasource: "docker" }).dependencyDashboardApproval).toBe(true);
  });

  test("a patch or minor update does not wait for approval", () => {
    expect(effective(config, npm("lodash", "minor")).dependencyDashboardApproval).toBeUndefined();
    expect(effective(config, npm("bun-types", "patch")).dependencyDashboardApproval).toBeUndefined();
  });

  test(".bun-version, engines.bun, Dockerfile oven/bun tags and Bun's type packages move in one pull request", () => {
    const sites: Update[] = [
      { dep: "bun", type: "minor", manager: "bun-version", datasource: "npm" },
      { dep: "bun", type: "minor", manager: "bun", datasource: "npm" },
      { dep: "oven/bun", type: "minor", manager: "dockerfile", datasource: "docker" },
      { dep: "docker.io/oven/bun", type: "minor", manager: "dockerfile", datasource: "docker" },
      { dep: "bun-types", type: "minor", manager: "bun", datasource: "npm" },
      { dep: "@types/bun", type: "minor", manager: "bun", datasource: "npm" },
    ];
    const groups = new Set(sites.map(s => effective(config, s).groupName));
    expect(groups.size).toBe(1);
    const [group] = [...groups];
    expect(group).toBeString();
    // ...and it is not the weekly group, which would put Bun's pins in a pull request with lodash.
    expect(group).not.toBe(effective(config, npm("lodash", "minor")).groupName);
    // Every spelling the config names is in the group, so none is left to open a pull request alone.
    for (const name of BUN_GROUP_PACKAGES) {
      expect(effective(config, { dep: name, type: "minor", manager: "dockerfile", datasource: "docker" }).groupName, name).toBe(group);
    }
    // Its patch and minor updates merge themselves (decision 5).
    expect(effective(config, sites[0]!).automerge).toBe(true);
  });

  test("the rungate pin moves in a pull request of its own, labelled, and is never auto-merged", () => {
    for (const type of ["patch", "minor"] as const) {
      const r = effective(config, npm("rungate", type));
      expect(r.automerge, type).toBe(false);
      expect(r.addLabels, type).toContain(RUNGATE_UPGRADE_LABEL);
      expect(r.groupName, type).toBeString();
      expect(r.groupName, type).not.toBe(effective(config, npm("lodash", type)).groupName);
      expect(r.groupName, type).not.toBe(effective(config, npm("bun-types", type)).groupName);
    }
  });

  test("bun.lock is refreshed weekly, and the refresh merges itself", () => {
    expect(config.lockFileMaintenance).toMatchObject({ enabled: true, schedule: ["before 6am on monday"], automerge: true });
  });

  test("the security-alert keys are left out until a dry run shows what the OSV pair does (successor to #3115)", () => {
    // `vulnerabilityAlerts: { enabled: false }` is copied into the OSV rules, so
    // ADR-031's OSV-on, alerts-off pair may open no security PR. Not written here.
    expect("osvVulnerabilityAlerts" in config).toBe(false);
    expect("vulnerabilityAlerts" in config).toBe(false);
  });

  test("no action lib/workflow-actions.ts declares is ever updated, in any file", () => {
    const repos = [...new Set(PINNING.map(p => actionRepo(p.action)))];
    expect(repos.length).toBeGreaterThan(3);
    for (const repo of repos) {
      const u: Update = { dep: repo, type: "minor", manager: "github-actions", datasource: "github-tags" };
      for (const type of ["major", "minor", "patch"] as const) {
        expect(effective(config, { ...u, type }).enabled, `${repo} ${type}`).toBe(false);
      }
    }
    // An action the consumer adds itself is tracked.
    expect(effective(config, { dep: "someone/their-own-action", type: "minor", manager: "github-actions", datasource: "github-tags" }).enabled).toBeUndefined();
  });

  test("Renovate may still rebase the rungate-upgrade commit: its author is ignored", () => {
    expect(config.gitIgnoredAuthors).toEqual([RUNGATE_UPGRADE_AUTHOR_EMAIL]);
  });

  test("a release is not taken until three days old, for npm", () => {
    expect(effective(config, npm("lodash", "minor")).minimumReleaseAge).toBe("3 days");
  });
});

describe("#3115, cites SC-2823 (OSV clause is the successor's): the evaluator and the config can fail", () => {
  test("a config that lets one action through is caught", () => {
    const mutant = structuredClone(buildRenovateConfig());
    const rules = mutant.packageRules as Record<string, unknown>[];
    const rule = rules.find(r => r.enabled === false)!;
    rule.matchPackageNames = (rule.matchPackageNames as string[]).slice(1);
    const gone = actionRepo(PINNING[0]!.action);
    expect(effective(mutant, { dep: gone, type: "minor", manager: "github-actions", datasource: "github-tags" }).enabled).toBeUndefined();
    expect(effective(buildRenovateConfig(), { dep: gone, type: "minor", manager: "github-actions", datasource: "github-tags" }).enabled).toBe(false);
  });

  test("each mechanism of major approval holds alone: dropping one leaves a major waiting, dropping both does not", () => {
    const dropBlock = structuredClone(buildRenovateConfig());
    delete (dropBlock as Record<string, unknown>).major;
    const dropRule = structuredClone(buildRenovateConfig());
    dropRule.packageRules = (dropRule.packageRules as Record<string, unknown>[]).filter(r => r.dependencyDashboardApproval !== true);
    const dropBoth = structuredClone(dropBlock);
    dropBoth.packageRules = dropRule.packageRules;
    expect(effective(dropBlock, npm("lodash", "major")).dependencyDashboardApproval).toBe(true);
    expect(effective(dropRule, npm("lodash", "major")).dependencyDashboardApproval).toBe(true);
    expect(effective(dropBoth, npm("lodash", "major")).dependencyDashboardApproval).toBeUndefined();
  });

  test("an unreadable matcher is refused, not skipped", () => {
    const mutant = structuredClone(buildRenovateConfig());
    (mutant.packageRules as Record<string, unknown>[]).push({ matchFileNames: ["x"], automerge: true });
    expect(() => effective(mutant, npm("lodash", "minor"))).toThrow("does not read matchFileNames");
  });
});

describe("#3115, cites SC-2823 (OSV clause is the successor's): the file is owned, regenerated, and this repository holds the generated copy", () => {
  test("OWNED_FILES declares it as regenerate", () => {
    expect(OWNED_FILES.find(f => f.path === RENOVATE_CONFIG_PATH)?.strategy).toBe("regenerate");
  });

  test("this repository's committed .github/renovate.json is the generated one", () => {
    expect(readFileSync(join(ROOT, RENOVATE_CONFIG_PATH), "utf-8")).toBe(renovateConfigJson());
  });

  test("the scaffold says the App is not installed by it, as UNMEASURED, and names where to install it", () => {
    const line = renovateAppStep({ kind: "READ", value: "o/n" });
    expect(line).toStartWith("UNMEASURED: the Renovate GitHub App on o/n");
    expect(line).toContain("https://github.com/apps/renovate");
    expect(renovateAppStep({ kind: "UNMEASURED", why: "x" })).toContain("the repository");
  });
});
