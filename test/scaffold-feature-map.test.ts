/**
 * Covers SC-2817 (SCAFFOLD-DECOMPOSITION-SPEC.md, ADR-028, #2894).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { generateScopedRules } from "../lib/generators/agents-md";
import { mockProjectScan } from "../lib/generators/types";
import { FEATURE_ADAPTER_TIMEOUT_MS, FEATURE_MANIFEST_PATH } from "../lib/conformity";
import { FEATURE_MANIFEST_VERSION } from "../lib/feature-manifest";
import { CLI_COMMANDS, commandNamesLine } from "../lib/cli-commands";
import {
  FEATURE_MAP_RULE_FILE,
  FEATURE_MAP_CONTRACT_PHRASES,
  FEATURE_MAP_MANIFEST_PATH,
  featureMapRule,
} from "../lib/scaffold/feature-map-step";

const ROOT = join(import.meta.dir, "..");

describe("SC-2817: the scaffold ships the feature-map command and a rule that states the adapter contract", () => {
  test("a consumer's scaffold emits the rule, carrying every clause of the adapter contract", () => {
    const rule = generateScopedRules(mockProjectScan({ name: "consumer" })).find(r => r.filename === FEATURE_MAP_RULE_FILE);
    expect(rule, `the generator emits no ${FEATURE_MAP_RULE_FILE}`).toBeDefined();
    expect(FEATURE_MAP_CONTRACT_PHRASES.length).toBeGreaterThanOrEqual(5);
    for (const phrase of FEATURE_MAP_CONTRACT_PHRASES) {
      expect(rule!.content, `the rule lost the contract clause "${phrase}"`).toContain(phrase);
    }
    expect(rule!.content).toContain(FEATURE_MANIFEST_VERSION);
    expect(rule!.content).toContain(FEATURE_MAP_MANIFEST_PATH);
  });

  test("clause 5 states the condition the conformity check applies, and not its inverse", () => {
    const conformity = readFileSync(join(ROOT, "lib", "conformity.ts"), "utf-8");
    expect(conformity, "FEATURE-MANIFEST-2 no longer says what the rule restates").toContain(
      "is declared by no feature and is not marked shared",
    );
    expect(featureMapRule()).toContain("declared by no feature and not marked shared");
    expect(featureMapRule()).not.toContain("or marked shared");
  });

  test("the path and schema the rule names are the ones the conformity check reads", () => {
    expect(FEATURE_MAP_MANIFEST_PATH).toBe(FEATURE_MANIFEST_PATH);
  });

  test("the time limit the rule states is the one the conformity check applies", () => {
    expect(FEATURE_ADAPTER_TIMEOUT_MS).toBe(30_000);
    expect(featureMapRule()).toContain(`within ${FEATURE_ADAPTER_TIMEOUT_MS / 1000} seconds`);
  });

  test("a consumer's scaffold routes the feature-map command, as `bunx rungate feature-map`", () => {
    expect(Object.keys(CLI_COMMANDS)).toContain("feature-map");
    // The command is routed by name in the AGENTS.md line every session loads
    // (ADR-054: the rule's table is gone, `--help` carries the summary).
    expect(commandNamesLine()).toContain("`feature-map`");
    expect(readFileSync(join(ROOT, "AGENTS.md"), "utf-8")).toContain(commandNamesLine());
    const rule = generateScopedRules(mockProjectScan({ name: "consumer" })).find(r => r.filename === FEATURE_MAP_RULE_FILE);
    expect(rule!.content).toContain("bunx rungate feature-map");
  });

  test("the rule loads where the manifest is edited, not at every launch", () => {
    expect(featureMapRule()).toMatch(/^---\ndescription: .*\npaths:\n {2}- "feature-manifest\.json"\n---\n/);
  });

  test("this repository's copy is the generated one", () => {
    const path = join(ROOT, ".claude", "rules", FEATURE_MAP_RULE_FILE);
    expect(existsSync(path), `${FEATURE_MAP_RULE_FILE} is not in this repository`).toBe(true);
    const ours = readFileSync(path, "utf-8").replace(/^generated-sha: .*\n/m, "");
    expect(ours).toBe(featureMapRule("bun bin/rungate.ts"));
  });
});
