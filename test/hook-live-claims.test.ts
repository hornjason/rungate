/**
 * #1986: `.claude/rungate/hooks.json` described `TopLevelCdGuard` as NOT LIVE
 * while `~/.claude/settings.json` registered it and it was refusing commands.
 * The registry is the one place the repository says which hooks run, and
 * nothing compared its claim with the registration.
 *
 * Covers `liveClaimLines` in `lib/hook-scopes.ts` and its report from
 * `hooks/HookCurrency.hook.ts`.
 *
 * What is proved, with fixtures that drive the real decider:
 *
 *   - a registry entry that claims NOT LIVE for a hook a settings scope
 *     registers produces a named disagreement;
 *   - the same entry with the registration removed produces nothing;
 *   - with the machine scopes unreadable — the state of every CI runner —
 *     the result is UNMEASURED, never a verdict either way;
 *   - the registry naming the hook does not count as a registration, because
 *     every hook in the registry names itself there and a session does not
 *     load hooks from it.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

import { LIVE_CLAIM, REGISTRATION_SCOPES, liveClaimLines, liveClaimReport, type ScopeReading } from "../lib/hook-scopes";

const ROOT = join(import.meta.dir, "..");
const CMD = "bun /h/hooks/PlantedGuard.hook.ts";
const NOT_LIVE = { name: "PlantedGuard", description: "Refuses things. This hook is NOT LIVE." };

/** Every scope readable; `commands` per scope, the registry naming the hook as it always does. */
function readings(commands: Partial<Record<string, string[] | null>>): ScopeReading[] {
  return REGISTRATION_SCOPES.map(scope => {
    const c = scope in commands ? commands[scope] : scope === "repo-registry" ? [CMD] : [];
    return c === null
      ? { scope, commands: null, unreadable: "not on this machine" }
      : { scope, commands: c ?? [] };
  });
}

describe("#1986: a registry entry's NOT LIVE claim is checked against the registration", () => {
  test("#1986: claims NOT LIVE, user settings registers it — a named disagreement", () => {
    const lines = liveClaimLines([NOT_LIVE], readings({ "user-settings": [CMD] }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("PlantedGuard");
    expect(lines[0]).toContain("user-settings");
    expect(lines[0]).toMatch(/DISAGREES/);
  });

  test("#1986: the same entry with the registration removed — nothing to report", () => {
    expect(liveClaimLines([NOT_LIVE], readings({}))).toEqual([]);
  });

  test("#1986: the registry naming the hook is not a registration a session loads", () => {
    // Every registry entry carries its own command, so counting the registry
    // would make every NOT LIVE claim disagree with itself.
    expect(liveClaimLines([NOT_LIVE], readings({ "repo-registry": [CMD] }))).toEqual([]);
  });

  test("#1986: machine scopes unreadable — UNMEASURED, not silence and not a verdict", () => {
    const lines = liveClaimLines(
      [NOT_LIVE],
      readings({ "user-settings": null, "user-local-settings": null }),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/UNMEASURED/);
    expect(lines[0]).not.toMatch(/DISAGREES/);
  });

  test("#1986: an entry that claims nothing about liveness is never reported", () => {
    const plain = { name: "PlantedGuard", description: "Refuses things." };
    expect(liveClaimLines([plain], readings({ "user-settings": [CMD] }))).toEqual([]);
  });
});

/**
 * #2229: the reverse claim. An entry that says it is registered live in user
 * settings read as live forever, whatever the machine held, because only NOT
 * LIVE claims were compared. Checked against user-settings specifically:
 * that is the file the claim names.
 */
describe("#2229: a registry entry's 'registered live' claim is checked too", () => {
  const LIVE = {
    name: "PlantedGuard",
    description: "Refuses things. Registered live in ~/.claude/settings.json (measured 2026-11-15).",
  };

  test("#2229: claims registered live, user settings does not register it — a named disagreement", () => {
    const lines = liveClaimLines([LIVE], readings({}));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/DISAGREES/);
    expect(lines[0]).toContain("PlantedGuard");
    expect(lines[0]).toContain("registered live");
  });

  test("#2229: the same entry with the user registration present — nothing to report", () => {
    expect(liveClaimLines([LIVE], readings({ "user-settings": [CMD] }))).toEqual([]);
  });

  test("#2229: registered somewhere else, not in user settings — still a disagreement, naming where", () => {
    const lines = liveClaimLines([LIVE], readings({ "project-settings": [CMD] }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/DISAGREES/);
    expect(lines[0]).toContain("project-settings");
  });

  test("#2229: registered in user-local-settings — the wrong file named, never 'does not run here'", () => {
    // Review of #2232, round 2: a registration in ~/.claude/settings.local.json
    // runs, so saying the hook does not run would be false.
    const lines = liveClaimLines([LIVE], readings({ "user-local-settings": [CMD] }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("user-local-settings instead");
    expect(lines[0]).not.toContain("does not run here");
  });

  test("#2229: registered nowhere a session loads — 'does not run here'", () => {
    const lines = liveClaimLines([LIVE], readings({}));
    expect(lines[0]).toContain("does not run here");
  });

  test("#2229: user settings unreadable — UNMEASURED, not silence and not a verdict", () => {
    const lines = liveClaimLines([LIVE], readings({ "user-settings": null }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/UNMEASURED/);
    expect(lines[0]).not.toMatch(/DISAGREES/);
  });

  test("#2229: the live tree's three user-scoped entries each make the claim the check reads", () => {
    // The check is only as good as the spelling it matches; if an entry's
    // wording drifts off LIVE_CLAIM, its registration is silently unchecked.
    const registry = JSON.parse(readFileSync(join(ROOT, ".claude", "rungate", "hooks.json"), "utf-8"));
    const hooks: Array<{ name: string; description?: string }> = Array.isArray(registry) ? registry : registry.hooks;
    for (const name of ["TopLevelCdGuard", "AgentBriefGuard", "WorkflowStateGuard"]) {
      const d = hooks.find(h => h.name === name)?.description ?? "";
      expect(LIVE_CLAIM.test(d), `${name}'s entry does not make the claim the session-start check reads`).toBe(true);
    }
  });
});

describe("#1986: the comparison is its own reading", () => {
  test("#1986: a settings file that cannot be parsed gives UNMEASURED, and nothing throws", () => {
    // Review of #2026: sharing another reading's catch let a git failure
    // silence this check. It now catches its own, so it can run first.
    const lines = liveClaimReport({
      repoRoot: "/r",
      home: "/h",
      readFile: () => "{ not json",
      registry: [NOT_LIVE],
      registryCommands: [CMD],
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Hook registry UNMEASURED: NOT LIVE claims could not be compared/);
  });

  test("#1986: with readable settings it reports exactly what liveClaimLines reports", () => {
    const settings = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: CMD }] }] } });
    const lines = liveClaimReport({
      repoRoot: "/r",
      home: "/h",
      readFile: p => (p === "/h/.claude/settings.json" ? settings : null),
      registry: [NOT_LIVE],
      registryCommands: [CMD],
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/DISAGREES/);
    expect(lines[0]).toContain("user-settings");
  });
});

describe("#1986: the live tree", () => {
  test("#1986: TopLevelCdGuard's entry no longer says it is NOT LIVE", () => {
    const registry = JSON.parse(readFileSync(join(ROOT, ".claude", "rungate", "hooks.json"), "utf-8"));
    const hooks: Array<{ name: string; description?: string }> = Array.isArray(registry)
      ? registry
      : registry.hooks;
    const entry = hooks.find(h => h.name === "TopLevelCdGuard");
    expect(entry, "TopLevelCdGuard is missing from the registry").toBeDefined();
    expect(entry!.description ?? "").not.toMatch(/not live/i);
  });

  test("#2225: AgentBriefGuard's and WorkflowStateGuard's entries no longer say they are NOT LIVE", () => {
    const registry = JSON.parse(readFileSync(join(ROOT, ".claude", "rungate", "hooks.json"), "utf-8"));
    const hooks: Array<{ name: string; description?: string }> = Array.isArray(registry)
      ? registry
      : registry.hooks;
    for (const name of ["AgentBriefGuard", "WorkflowStateGuard"]) {
      const entry = hooks.find(h => h.name === name);
      expect(entry, `${name} is missing from the registry`).toBeDefined();
      expect(entry!.description ?? "", name).not.toMatch(/not live/i);
    }
  });

  test("#1986: the session-start hook reports the comparison", () => {
    const hook = readFileSync(join(ROOT, "hooks", "HookCurrency.hook.ts"), "utf-8");
    const at = hook.indexOf("liveClaimReport(");
    expect(at, "the hook does not call liveClaimReport").toBeGreaterThan(-1);
    // Before the git-backed reading, so that reading throwing cannot skip it.
    // The call, not the import: the import line spells the name with no paren.
    const reading = hook.indexOf("readRegistrationCurrency(");
    expect(reading, "the hook no longer calls readRegistrationCurrency").toBeGreaterThan(-1);
    expect(at).toBeLessThan(reading);
  });
});
