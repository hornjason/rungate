/**
 * upgrade-channel-config.test.ts — #4148, SC-2856's reader (ADR-050 Decision 2).
 *
 * `upgrade.channel` in the committed config is `latest` or `next`. One reader
 * serves `rungate upgrade --check` (#4075) and the Renovate generator (#4076).
 * Each case runs the reader against a real temp project root, in both config
 * layouts, so a layout that drops the key shows as a wrong answer, not as a
 * source-text match.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readUpgradeChannel, upgradeChannelIn } from "../lib/config-readers";

let TMP = "";

beforeEach(() => {
  TMP = mkdtempSync(join(tmpdir(), "rungate-upgrade-channel-"));
});

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

const BASE = { project: "p", repo: "o/p", issueRepo: "o/p" };

/** A project whose committed config is in the directory layout. */
function directoryProject(extra: Record<string, unknown>): string {
  const dir = mkdtempSync(join(TMP, "dir-"));
  mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
  writeFileSync(join(dir, ".claude", "rungate", "config.json"), JSON.stringify({ ...BASE, ...extra }));
  return dir;
}

/** A project whose committed config is the legacy monolith. */
function monolithProject(extra: Record<string, unknown>): string {
  const dir = mkdtempSync(join(TMP, "mono-"));
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(join(dir, ".claude", "rungate.json"), JSON.stringify({ ...BASE, ...extra }));
  return dir;
}

describe("upgrade.channel, read from the committed config", () => {
  test("a directory-layout config with next reads next, set", () => {
    const reading = readUpgradeChannel(directoryProject({ upgrade: { channel: "next" } }));
    expect(reading).toEqual({ channel: "next", unsetLine: null });
  });

  test("a legacy monolith config with next reads next: both layouts give one answer", () => {
    const reading = readUpgradeChannel(monolithProject({ upgrade: { channel: "next" } }));
    expect(reading).toEqual({ channel: "next", unsetLine: null });
  });

  test("latest reads latest, set, in both layouts", () => {
    expect(readUpgradeChannel(directoryProject({ upgrade: { channel: "latest" } }))).toEqual({ channel: "latest", unsetLine: null });
    expect(readUpgradeChannel(monolithProject({ upgrade: { channel: "latest" } }))).toEqual({ channel: "latest", unsetLine: null });
  });

  test("unset reads latest and says it was unset", () => {
    for (const root of [directoryProject({}), monolithProject({}), directoryProject({ upgrade: {} })]) {
      const reading = readUpgradeChannel(root);
      expect(reading.channel).toBe("latest");
      expect(reading.unsetLine).toStartWith("UNSET: upgrade.channel");
    }
  });

  test("no config at all reads latest and says it was unset", () => {
    const reading = readUpgradeChannel(mkdtempSync(join(TMP, "bare-")));
    expect(reading.channel).toBe("latest");
    expect(reading.unsetLine).toStartWith("UNSET: upgrade.channel");
  });

  test.each([
    ["\"beta\"", "beta"],
    ["1", 1],
    ["null", null],
    ["\"\"", ""],
    ["\"Next\"", "Next"],
  ])("channel %s throws, naming upgrade.channel and the value", (shown, value) => {
    expect(() => upgradeChannelIn({ upgrade: { channel: value } })).toThrow("`upgrade.channel`");
    expect(() => upgradeChannelIn({ upgrade: { channel: value } })).toThrow(shown);
    expect(() => readUpgradeChannel(directoryProject({ upgrade: { channel: value } }))).toThrow("`upgrade.channel`");
    expect(() => readUpgradeChannel(monolithProject({ upgrade: { channel: value } }))).toThrow("`upgrade.channel`");
  });

  test("an upgrade block that is not an object throws, naming upgrade.channel", () => {
    expect(() => upgradeChannelIn({ upgrade: "next" })).toThrow("`upgrade.channel`");
    expect(() => upgradeChannelIn({ upgrade: null })).toThrow("`upgrade.channel`");
    expect(() => upgradeChannelIn({ upgrade: ["next"] })).toThrow("`upgrade.channel`");
  });
});
