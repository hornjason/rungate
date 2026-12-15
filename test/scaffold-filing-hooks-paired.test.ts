/**
 * #4673: the filing gate is never installed without the hooks that give its
 * reservation back.
 *
 * `VerifyPhaseLock` reserves a repository's filing allowance; only
 * `FilingIntentRelease` (PostToolUseFailure) and `FilingIntentSettle`
 * (PostToolUse) return it. A machine that held the first without the second kept
 * a failed `gh issue create`'s slot for 24 h. Every assertion reads what the
 * deployer wrote into a temp consumer's settings, through the executing reader.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { deployHooksToConsumers, executingHookCommands } from "../lib/scaffold/steps";
import { REQUIRED_PARTNERS, unpairedHooks } from "../lib/hook-scopes";
import {
  releaseCommandIntents,
  repoIntents,
  reserveAllowance,
  type FilingLedgerRow,
} from "../lib/issue-filing-gate";

const NAMES = ["VerifyPhaseLock", "FilingIntentRelease", "FilingIntentSettle"] as const;
const EVENT: Record<(typeof NAMES)[number], string> = {
  VerifyPhaseLock: "PreToolUse",
  FilingIntentRelease: "PostToolUseFailure",
  FilingIntentSettle: "PostToolUse",
};

function entry(name: (typeof NAMES)[number], deploy = true) {
  return {
    name,
    hookFor: EVENT[name],
    command: "bun ${RUNGATE_HOOKS_DIR}/" + name + ".hook.ts",
    enabled: true,
    matcher: "Bash",
    deployToConsumers: deploy,
  };
}

let root: string;
let consumer: string;

function setup(hooks: unknown[]) {
  mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
  mkdirSync(consumer, { recursive: true });
  const dir = join(consumer, "node_modules", "rungate", "hooks");
  mkdirSync(dir, { recursive: true });
  for (const n of NAMES) writeFileSync(join(dir, `${n}.hook.ts`), "export {};\n");
  writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ project: "paired", consumers: [consumer] }));
  writeFileSync(join(root, ".claude", "rungate", "hooks.json"), JSON.stringify(hooks));
}

function deployed(): { actions: string[]; settings: any } {
  const actions: string[] = [];
  deployHooksToConsumers(root, actions);
  const path = join(consumer, ".claude", "settings.local.json");
  return { actions, settings: existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : { hooks: {} } };
}

const cmd = (n: string) => "bun ${CLAUDE_PROJECT_DIR}/node_modules/rungate/hooks/" + n + ".hook.ts";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rungate-4673-"));
  consumer = join(root, "consumer");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("SC-1 (#4673): the deployer registers VerifyPhaseLock with its pair", () => {
  test("all three eligible: each lands on its own event", () => {
    setup(NAMES.map(n => entry(n)));
    const { settings } = deployed();
    expect(executingHookCommands(settings, "PreToolUse")).toEqual([cmd("VerifyPhaseLock")]);
    expect(executingHookCommands(settings, "PostToolUseFailure")).toEqual([cmd("FilingIntentRelease")]);
    expect(executingHookCommands(settings, "PostToolUse")).toEqual([cmd("FilingIntentSettle")]);
    expect(settings.hooks.PostToolUseFailure[0].matcher).toBe("Bash");
    expect(settings.hooks.PostToolUse[0].matcher).toBe("Bash");
  });

  test("VerifyPhaseLock alone is refused, and the refusal names what is missing", () => {
    setup([entry("VerifyPhaseLock"), entry("FilingIntentRelease", false), entry("FilingIntentSettle", false)]);
    const { actions, settings } = deployed();
    expect(executingHookCommands(settings, "PreToolUse")).toEqual([]);
    const line = actions.find(a => a.startsWith("REFUSED:") && a.includes("VerifyPhaseLock"));
    expect(line).toBeDefined();
    expect(line).toContain("FilingIntentRelease (PostToolUseFailure)");
    expect(line).toContain("FilingIntentSettle (PostToolUse)");
  });

  test("one partner is not enough: the gate with only Release is refused, naming Settle", () => {
    setup([entry("VerifyPhaseLock"), entry("FilingIntentRelease"), entry("FilingIntentSettle", false)]);
    const { actions, settings } = deployed();
    expect(executingHookCommands(settings, "PreToolUse")).toEqual([]);
    const line = actions.find(a => a.startsWith("REFUSED:"))!;
    expect(line).toContain("FilingIntentSettle (PostToolUse)");
    expect(line).not.toContain("FilingIntentRelease (");
  });

  test("a partner on the wrong event does not pair", () => {
    setup([entry("VerifyPhaseLock"), { ...entry("FilingIntentRelease"), hookFor: "PostToolUse" }, entry("FilingIntentSettle")]);
    const { settings } = deployed();
    expect(executingHookCommands(settings, "PreToolUse")).toEqual([]);
  });

  test("a partner on another matcher does not pair", () => {
    setup([entry("VerifyPhaseLock"), { ...entry("FilingIntentRelease"), matcher: "Edit" }, entry("FilingIntentSettle")]);
    expect(executingHookCommands(deployed().settings, "PreToolUse")).toEqual([]);
  });

  test("a consumer whose copy lacks a partner's file gets no gate, and the line says so", () => {
    setup(NAMES.map(n => entry(n)));
    rmSync(join(consumer, "node_modules", "rungate", "hooks", "FilingIntentRelease.hook.ts"));
    const { actions, settings } = deployed();
    expect(executingHookCommands(settings, "PreToolUse")).toEqual([]);
    expect(executingHookCommands(settings, "PostToolUse")).toEqual([cmd("FilingIntentSettle")]);
    expect(actions.some(a => a.startsWith("REFUSED: ") && a.includes("VerifyPhaseLock not deployed"))).toBe(true);
  });

  test("a gate already registered alone in a consumer is left alone and named", () => {
    setup(NAMES.map(n => entry(n)));
    rmSync(join(consumer, "node_modules", "rungate", "hooks", "FilingIntentRelease.hook.ts"));
    mkdirSync(join(consumer, ".claude"), { recursive: true });
    writeFileSync(
      join(consumer, ".claude", "settings.local.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: cmd("VerifyPhaseLock") }] }] } }),
    );
    const { actions, settings } = deployed();
    expect(executingHookCommands(settings, "PreToolUse")).toEqual([cmd("VerifyPhaseLock")]);
    expect(actions.some(a => a.includes("ALREADY registered here without its partner"))).toBe(true);
  });

  test("the pair without the gate still deploys: the partners ask nothing of it", () => {
    setup([entry("VerifyPhaseLock", false), entry("FilingIntentRelease"), entry("FilingIntentSettle")]);
    const { settings } = deployed();
    expect(executingHookCommands(settings, "PostToolUseFailure")).toEqual([cmd("FilingIntentRelease")]);
  });

  test("the committed registry declares the same pairing the deployer enforces", () => {
    const hooks = JSON.parse(readFileSync(resolve(import.meta.dir, "../.claude/rungate/hooks.json"), "utf-8"));
    for (const [gate, partners] of Object.entries(REQUIRED_PARTNERS)) {
      expect(hooks.some((h: any) => h.name === gate)).toBe(true);
      for (const p of partners) {
        const found = hooks.find((h: any) => h.name === p.hook);
        expect(found?.hookFor, p.hook).toBe(p.hookFor);
      }
    }
    // The committed registry, were it all deployed, would be paired.
    expect(unpairedHooks(hooks.filter((h: any) => NAMES.includes(h.name)))).toEqual([]);
  });
});

describe("SC-2 (#4673): the 2026-12-15T03:42:47Z case releases", () => {
  test("an admitted `(cd <dir> && gh issue create … --label 'engine')` that fails on a missing label gives the slot back", () => {
    const AT = "2026-12-15T03:42:47.962Z";
    const run = "/Users/x/.claude";
    const ledger: FilingLedgerRow[] = [];
    const won = reserveAllowance(
      {
        at: AT, run, key: "29bfa28c.49406/" + AT + "/0", id: "new", title: "t", symptomHash: "h", category: "correctness",
        severity: null, disposition: "ISSUE", refusal: null, emitted: true, overridden: false, toolUseId: "toolu_4673",
      } as FilingLedgerRow,
      run,
      { now: Date.parse(AT), append: r => (ledger.push(r), true), readLedger: () => ledger, cap: 1, budgetKey: "hornjason/agent-workbench" },
    );
    expect(won.outcome).toBe("WON");
    expect(repoIntents(ledger, "hornjason/agent-workbench", Date.parse(AT) + 12 * 60_000)).toHaveLength(1);

    const reading = releaseCommandIntents(
      {
        toolUseId: "toolu_4673",
        failed: true,
        output: "Exit code 1\ncould not add label: 'engine' not found",
        command: "(cd /Users/x/.claude && gh issue create -R hornjason/agent-workbench --title t --body-file /x/b.md --label 'engine')",
      },
      { readLedger: () => ledger, append: r => (ledger.push(r), true) },
    );
    expect(reading).toEqual({ outcome: "RELEASED", released: 1 });
    expect(repoIntents(ledger, "hornjason/agent-workbench", Date.parse(AT) + 12 * 60_000)).toHaveLength(0);
    // The command door writes no `releasedBecause` (only the tool door and the
    // orphan sweep do); the release row's `releases` names the intent it gave back.
    const release = ledger.find(r => typeof (r as any).releases === "string" && (r as any).releases.startsWith("29bfa28c.49406/" + AT));
    expect(release).toBeDefined();
    expect(release!.intent).toBe(false);
  });
});
