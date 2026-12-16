/**
 * #4781 — SC-305: Hook registrations contain RUNGATE_HOOKS_DIR variable (behavioral)
 *
 * A hook registration names the hook it runs through the `${RUNGATE_HOOKS_DIR}`
 * variable, left unexpanded, so the registry survives the harness moving and
 * `deployHooksToConsumers` resolves it against each consumer. Three populations
 * are read: this repository's registry (through `loadRungateConfig`), the
 * greenfield defaults (`buildDefaultHooks`) and the `hooks.json` that
 * `generateOrAuditProjectHarness` writes into an empty root.
 *
 * A consumer's settings file holds the resolved path by design, so it is not
 * counted here.
 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { loadRungateConfig } from "../lib/config-loader";
import { buildDefaultHooks } from "../lib/scaffold/defaults";
import { generateOrAuditProjectHarness } from "../lib/scaffold/steps";

const HARNESS_ROOT = resolve(import.meta.dir, "..");

/** `bun ${RUNGATE_HOOKS_DIR}/<Name>.hook.ts`, the variable unexpanded. */
const REGISTRATION = /^bun \$\{RUNGATE_HOOKS_DIR\}\/[A-Za-z0-9_-]+\.hook\.ts$/;

/** Names the commands that do not carry the variable, so a failure says which. */
function offenders(commands: string[]): string[] {
  return commands.filter(c => typeof c !== "string" || !REGISTRATION.test(c));
}

function commandsOf(entries: Array<{ command?: unknown }>): string[] {
  return entries.map(e => e.command as string);
}

describe("Control: the reader is not one that passes everything", () => {
  test("each population is non-empty", () => {
    const registry = (loadRungateConfig(HARNESS_ROOT) as { hooks: any[] }).hooks;
    expect(registry.length, "this repository's registry resolved no hooks").toBeGreaterThan(0);
    expect(buildDefaultHooks().length, "greenfield defaults are empty").toBeGreaterThan(0);
  });

  test("the reader refuses an absolute path and a CLAUDE_PROJECT_DIR path, and accepts the variable", () => {
    expect(offenders(["bun /Users/someone/rungate/hooks/TestSuiteGuard.hook.ts"])).toHaveLength(1);
    expect(offenders(["bun ${CLAUDE_PROJECT_DIR}/hooks/TestSuiteGuard.hook.ts"])).toHaveLength(1);
    expect(offenders(["bun ${RUNGATE_HOOKS_DIR}/TestSuiteGuard.hook.ts"])).toHaveLength(0);
  });
});

describe("SC-305: hook registrations contain the RUNGATE_HOOKS_DIR variable", () => {
  test("every command in this repository's registry names its hook through the variable (SC-305)", () => {
    const registry = (loadRungateConfig(HARNESS_ROOT) as { hooks: any[] }).hooks;
    expect(registry.length).toBeGreaterThan(0);
    expect(offenders(commandsOf(registry))).toEqual([]);
  });

  test("greenfield defaults and the hooks.json a greenfield scaffold writes carry the variable, command for command (SC-305)", () => {
    const defaults = commandsOf(buildDefaultHooks());
    expect(defaults.length).toBeGreaterThan(0);
    expect(offenders(defaults)).toEqual([]);

    const root = mkdtempSync(join(tmpdir(), "sc305-greenfield-"));
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "sc305-proj", scripts: { test: "bun test" } }));
      generateOrAuditProjectHarness(root, []);
      const written = JSON.parse(readFileSync(join(root, ".claude", "rungate", "hooks.json"), "utf-8"));
      const entries: Array<{ command?: unknown }> = Array.isArray(written) ? written : written.hooks;
      const writtenCommands = commandsOf(entries);
      expect(offenders(writtenCommands)).toEqual([]);
      expect(writtenCommands).toEqual(defaults);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
