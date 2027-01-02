/**
 * `.github/renovate.json`, generated — #3115, #3521, ADR-031 decision 2.
 * Covers SC-2823 (SCAFFOLD-DECOMPOSITION-SPEC.md).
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

/** `effective` over the top-level keys it does not read: a rule's own key wins, the top level fills the rest (#5205). */
function resolved(top: Record<string, unknown>, rule: Record<string, unknown>): Record<string, unknown> {
  const inherited: Record<string, unknown> = {};
  for (const k of ["rebaseWhen", "updateNotScheduled", "automerge"]) if (k in top) inherited[k] = top[k];
  return { ...inherited, ...rule };
}

/**
 * Whether a lookup that finds an OSV advisory ends in a pull request. Modelled on
 * what Renovate 45.12.1 did in the dry runs recorded on #3521: OSV must be on,
 * and Renovate copies `vulnerabilityAlerts` into each OSV rule's `force`, so an
 * `enabled: false` there disables the dependency and returns no branch.
 */
function securityPrOpens(c: RenovateConfig): boolean {
  if (c.osvVulnerabilityAlerts !== true) return false;
  const alerts = c.vulnerabilityAlerts as { enabled?: boolean } | undefined;
  return alerts?.enabled !== false;
}

/** Scaffold a throwaway consumer and return the file the scaffold wrote there, or null. */
function written(upgrade?: Record<string, unknown>): string | null {
  const root = mkdtempSync(join(tmpdir(), "rg-renovate-"));
  try {
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" }, ...(upgrade ? { upgrade } : {}) }),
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

describe("#3115, Renovate config (its OSV clause is #3521's): `rungate scaffold` writes a Renovate config in which every pending update is listed and each class of update behaves as ADR-031 says", () => {
  test("the scaffold writes .github/renovate.json, and it is exactly what the builder renders", () => {
    expect(text).not.toBeNull();
    expect(text).toBe(renovateConfigJson());
  });

  test("the Dependency Dashboard is on, and its footer says the issue serves no criterion", () => {
    expect(config.dependencyDashboard).toBe(true);
    expect(config.dependencyDashboardFooter).toContain("serves no criterion");
    expect(config.dependencyDashboardFooter).toContain("it is Renovate's view of its own work");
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

  test("#5093: every automerging group and the lock-file refresh is limited to one open pull request, so a base move rebases one Renovate branch, not all of them", () => {
    // Renovate rebases every open branch behind its base (rebaseWhen "auto") while automerge is on; only one can merge per base move.
    expect(text).not.toBeNull(); // the scaffold wrote the file, so the reads below are not of the empty fallback
    for (const type of ["patch", "minor"] as const) {
      expect(effective(config, npm("lodash", type)).prConcurrentLimit).toBe(1);
      expect(effective(config, npm("bun-types", type)).prConcurrentLimit).toBe(1);
      expect(effective(config, { dep: "oven/bun", type, manager: "dockerfile", datasource: "docker" }).prConcurrentLimit).toBe(1);
    }
    expect(config.lockFileMaintenance).toMatchObject({ prConcurrentLimit: 1 });
  });

  test("#5093: the limit leaves the rungate pin, every major and a non-merging update alone, and no rebaseWhen can strand an automerge branch", () => {
    expect(effective(config, npm("rungate", "minor")).prConcurrentLimit).toBeUndefined();
    expect(effective(config, npm("rungate", "patch")).prConcurrentLimit).toBeUndefined();
    expect(effective(config, npm("lodash", "major")).prConcurrentLimit).toBeUndefined();
    expect(effective(config, { dep: "left-pad", type: "minor", manager: "pip_requirements", datasource: "pypi" }).prConcurrentLimit).toBeUndefined();
    // effective() reads no top-level key, so name it: a global limit would hold the pin and majors too.
    expect("prConcurrentLimit" in config).toBe(false);
    expect("prConcurrentLimit" in JSON.parse(text ?? "{}")).toBe(false);
    // #5205 revisits #5093's "rebaseWhen stays unset": it is set per automerging rule below, because a top-level "conflicted" alone would strand them.
    const merging = (config.packageRules as Record<string, unknown>[]).filter(r => r.automerge === true);
    expect(merging.length).toBe(2); // the weekly group and the Bun group: a loop over none would pass
    for (const rule of merging) expect(rule.rebaseWhen).toBe("behind-base-branch");
  });

  test("#5205: an open Renovate pull request is not rebased on every base move: a rebase happens in the schedule or for a conflict, never otherwise", () => {
    expect(text).not.toBeNull();
    // Top level, in the file the scaffold wrote: effective() reads no top-level key, so name them.
    const top = JSON.parse(text ?? "{}");
    expect(top.updateNotScheduled).toBe(false);
    expect(top.rebaseWhen).toBe("conflicted");
    // The pin, every major and a non-merging update: no schedule, no automerge, so only a conflict rebases them.
    // A schedule on the pin would be held back by updateNotScheduled: false, so say it has none.
    for (const u of [npm("rungate", "minor"), npm("rungate", "patch"), npm("lodash", "major"), npm("bun-types", "major"), { dep: "left-pad", type: "minor", manager: "pip_requirements", datasource: "pypi" } as Update]) {
      const r = resolved(top, effective(config, u));
      expect(r.rebaseWhen).toBe("conflicted");
      expect(r.automerge).not.toBe(true);
      if (u.dep === "rungate" || u.type === "major") expect(r.schedule).toBeUndefined();
    }
    // Accepted cost, pinned so a change to it is deliberate: an npm security fix matches the automerging rules, so it keeps rebasing (see the note above DEFAULT_REBASE_WHEN).
    expect(resolved(top, effective(config, npm("hono", "patch"))).rebaseWhen).toBe("behind-base-branch");
  });

  test("#5205: a behind automerging update still reaches a merge: it is rebased to the base head inside its schedule, and only there", () => {
    expect(text).not.toBeNull();
    const top = JSON.parse(text ?? "{}");
    const automerging: Record<string, unknown>[] = [
      ...(["patch", "minor"] as const).flatMap(type => [
        effective(config, npm("lodash", type)),
        effective(config, npm("bun-types", type)),
        effective(config, { dep: "oven/bun", type, manager: "dockerfile", datasource: "docker" }),
      ]),
      config.lockFileMaintenance as Record<string, unknown>,
    ];
    expect(automerging.length).toBe(7);
    for (const rule of automerging) {
      const r = resolved(top, rule);
      expect(r.automerge).toBe(true);
      // "conflicted" or "never" strands a non-conflicted branch behind a strict base forever (#5093); only behind-base-branch merges it.
      expect(r.rebaseWhen).toBe("behind-base-branch");
      // ...and that rebase happens in the Monday window only: a schedule exists and updates outside it are off.
      expect(r.schedule).toEqual(["before 6am on monday"]);
      expect(r.updateNotScheduled).toBe(false);
    }
  });

  test("security updates come from OSV: it is on, and `vulnerabilityAlerts` does not disable it (#3521)", () => {
    // Measured, Renovate 45.12.1 `--dry-run=lookup`, lodash 4.17.20: with
    // `vulnerabilityAlerts: { enabled: false }` beside OSV, "Dependency: lodash,
    // is disabled", 0 branches; with OSV alone, `renovate/npm-lodash-vulnerability`.
    expect(config.osvVulnerabilityAlerts).toBe(true);
    expect(securityPrOpens(config)).toBe(true);
    expect("vulnerabilityAlerts" in config).toBe(false);
  });

  test("the OSV check can fail: the pair ADR-031 first wrote opens no security PR, and the evaluator says so", () => {
    expect(securityPrOpens({ ...config, vulnerabilityAlerts: { enabled: false } })).toBe(false);
    expect(securityPrOpens({ ...config, osvVulnerabilityAlerts: false })).toBe(false);
    expect(securityPrOpens({ ...config, osvVulnerabilityAlerts: undefined })).toBe(false);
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

describe("#3115, Renovate config (its OSV clause is #3521's): the evaluator and the config can fail", () => {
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

/**
 * #4646: Renovate refuses a `matchPackageNames` list that holds `*` or `**`
 * beside another pattern ("Your input contains * or ** along with other
 * patterns"), and stops every update pull request until the config is fixed
 * (hornjason/asaCommandCenter#2977). "Everything but X" is negations alone.
 * Serves SC-2823 (SCAFFOLD-DECOMPOSITION-SPEC.md); no criterion reading moves.
 */
function starBesideOthers(config: RenovateConfig): string[] {
  // A walk of the whole config, not only packageRules, so a list nested under
  // another key (lockFileMaintenance, a manager block) is read too.
  const bad: string[] = [];
  const walk = (node: unknown, path: string, label: string): void => {
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`, path.endsWith("packageRules") ? String((v as Record<string, unknown>)?.description) : label));
    if (node === null || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node)) {
      if (k === "matchPackageNames" && Array.isArray(v) && v.length >= 2 && v.some(n => n === "*" || n === "**")) {
        bad.push(`${path} (${label}): matchPackageNames ${JSON.stringify(v)}`);
      } else walk(v, `${path}.${k}`, label);
    }
  };
  walk(config, "config", "");
  return bad;
}

describe("#4646: no matchPackageNames list holds * or ** beside another pattern, which Renovate refuses", () => {
  for (const channel of ["latest", "next"] as const) {
    test(`the ${channel} channel's config has none`, () => {
      expect(starBesideOthers(buildRenovateConfig(channel))).toEqual([]);
    });
  }

  test("the detector can fail: a star put back beside a negation is named by index and description", () => {
    const mutant = structuredClone(buildRenovateConfig());
    const rules = mutant.packageRules as Record<string, unknown>[];
    rules[0]!.matchPackageNames = ["*", ...(rules[0]!.matchPackageNames as string[])];
    const found = starBesideOthers(mutant);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith("config.packageRules[0] (Patch and minor updates");
  });

  test("the detector reads a list nested outside packageRules too, and a lone * is allowed", () => {
    const mutant = structuredClone(buildRenovateConfig("next"));
    (mutant as Record<string, unknown>).lockFileMaintenance = { matchPackageNames: ["**", "!x"] };
    expect(starBesideOthers(mutant)).toEqual(['config.lockFileMaintenance (): matchPackageNames ["**","!x"]']);
    (mutant as Record<string, unknown>).lockFileMaintenance = { matchPackageNames: ["*"] };
    expect(starBesideOthers(mutant)).toEqual([]);
  });
});

describe("#3115, Renovate config (its OSV clause is #3521's): the file is owned, regenerated, and this repository holds the generated copy", () => {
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

/**
 * Covers SC-2857 (SPEC-TO-BOARD-PIPELINE-SPEC.md): the rungate pin's rule follows
 * the consumer's channel, with no weekly schedule and no minimumReleaseAge for
 * rungate; every other package keeps ADR-031's weekly policy (ADR-050).
 * Each case reads the file the scaffold WROTE into a consumer whose committed
 * config sets `upgrade.channel`, not the builder's return value.
 */
describe("SC-2857: the rungate pin's Renovate rule follows the consumer's channel and has no weekly window", () => {
  const nextText = written({ channel: "next" });
  const nextConfig: RenovateConfig = nextText ? JSON.parse(nextText) : { packageRules: [] };
  const latestText = written({ channel: "latest" });
  const latestConfig: RenovateConfig = latestText ? JSON.parse(latestText) : { packageRules: [] };

  test("a consumer on `next` follows the next tag; a consumer on `latest`, and one that sets nothing, follows no other tag", () => {
    for (const type of ["major", "minor", "patch"] as const) {
      expect(effective(nextConfig, npm("rungate", type)).followTag, type).toBe("next");
      expect(effective(latestConfig, npm("rungate", type)).followTag, type).toBeUndefined();
      expect(effective(config, npm("rungate", type)).followTag, type).toBeUndefined();
    }
    expect(effective(nextConfig, npm("lodash", "minor")).followTag).toBeUndefined();
  });

  test("the rungate pin has no weekly schedule and no minimumReleaseAge, on either channel", () => {
    for (const c of [nextConfig, latestConfig, config]) {
      for (const type of ["minor", "patch"] as const) {
        const r = effective(c, npm("rungate", type));
        expect(r.schedule, type).toBeUndefined();
        expect(r.minimumReleaseAge, type).toBeUndefined();
      }
    }
  });

  test("every other package keeps the weekly schedule and the three-day age, on either channel", () => {
    for (const c of [nextConfig, latestConfig]) {
      const r = effective(c, npm("lodash", "minor"));
      expect(r.schedule).toEqual(["before 6am on monday"]);
      expect(r.minimumReleaseAge).toBe("3 days");
      expect(effective(c, { dep: "node", type: "minor", manager: "dockerfile", datasource: "docker" }).schedule).toEqual(["before 6am on monday"]);
      expect(effective(c, npm("bun", "patch")).schedule).toEqual(["before 6am on monday"]);
    }
  });

  test("the pin keeps its own labelled pull request and Renovate never merges it", () => {
    const r = effective(nextConfig, npm("rungate", "minor"));
    expect(r.groupName).toBe("rungate");
    expect(r.addLabels).toContain(RUNGATE_UPGRADE_LABEL);
    expect(r.automerge).toBe(false);
  });

  test("a channel that is not latest or next is refused, and no Renovate config is written", () => {
    expect(written({ channel: "beta" })).toBeNull();
  });

  test("the check can fail: a config that restores the weekly rule or the age gate for rungate is caught", () => {
    const mutant = structuredClone(buildRenovateConfig("next"));
    for (const rule of mutant.packageRules as Record<string, unknown>[]) {
      if (rule.schedule || rule.minimumReleaseAge) delete rule.matchPackageNames;
    }
    const r = effective(mutant, npm("rungate", "minor"));
    expect(r.schedule).toEqual(["before 6am on monday"]);
    expect(r.minimumReleaseAge).toBe("3 days");
    const real = effective(buildRenovateConfig("next"), npm("rungate", "minor"));
    expect(real.schedule).toBeUndefined();
    expect(real.minimumReleaseAge).toBeUndefined();
  });
});
