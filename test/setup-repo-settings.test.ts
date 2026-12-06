/**
 * Part of #3900 (ADR-047): `rungate scaffold` takes `--merge-settings` and
 * `--require-closing-ref`, each on under `--setup`. Each writes to GitHub only
 * when asked, a second run changes nothing, and a setting it cannot read or
 * write is UNMEASURED with its reason. `--protect` is the successor issue's.
 * Every case here hands the writer a fake `gh` and counts the calls it makes:
 * a write that is not recorded did not happen, and a plain scaffold records none.
 */
import { describe, expect, test } from "bun:test";

import type { HumanStepReadings } from "../lib/scaffold/human-steps";
import {
  applyRepoSettings,
  mergeSettingsState,
  parseRepoSettingFlags,
  readRepoSettings,
  repoSettingsReport,
  type GhWrite,
  type RepoSettings,
} from "../lib/scaffold/setup-repo-settings";

const read = <T>(value: T) => ({ kind: "READ", value }) as const;
const unmeasured = (why: string) => ({ kind: "UNMEASURED", why }) as const;

const ALL = { mergeSettings: true, requireClosingRef: true };
const NONE = { mergeSettings: false, requireClosingRef: false };
const ON: RepoSettings = { autoMerge: true, deleteBranchOnMerge: true, updateBranch: true };

const human = (over: Partial<HumanStepReadings> = {}): HumanStepReadings => ({
  slug: read("o/n"),
  boardId: read(null),
  secretPresent: read(true),
  requireClosingRef: read("true"),
  protection: read({ branch: "main", contexts: ["closing-references"], statusChecks: "required-checks" }),
  processChecks: ["closing-references"],
  unreadableWorkflows: [],
  ...over,
});

/** A fake gh that records every call and answers with `status`. */
function recorder(status = 0, stderr = ""): { write: GhWrite; calls: { args: string[]; input?: string }[] } {
  const calls: { args: string[]; input?: string }[] = [];
  return {
    calls,
    write: (args, input) => (calls.push({ args, input }), { status, stdout: "", stderr }),
  };
}

const settled = (over: { human?: HumanStepReadings; repoSettings?: ReturnType<typeof read<RepoSettings>> | ReturnType<typeof unmeasured> } = {}) => ({
  human: over.human ?? human(),
  repoSettings: over.repoSettings ?? read(ON),
});

describe("the two flags, each on under --setup", () => {
  test("each flag turns on its own setting and no other", () => {
    expect(parseRepoSettingFlags(["."])).toEqual(NONE);
    expect(parseRepoSettingFlags([".", "--merge-settings"])).toEqual({ ...NONE, mergeSettings: true });
    expect(parseRepoSettingFlags([".", "--require-closing-ref"])).toEqual({ ...NONE, requireClosingRef: true });
  });

  test("--setup turns both on", () => {
    expect(parseRepoSettingFlags([".", "--setup"])).toEqual(ALL);
  });
});

describe("a plain scaffold changes no repository setting", () => {
  test("with no flag set, nothing is written even when every setting is wrong", () => {
    const { write, calls } = recorder();
    const wrong = settled({
      human: human({ requireClosingRef: read(null) }),
      repoSettings: read({ autoMerge: false, deleteBranchOnMerge: false, updateBranch: false }),
    });
    expect(applyRepoSettings(wrong, NONE, write)).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("--merge-settings", () => {
  test("only the settings that are off are turned on", () => {
    const { write, calls } = recorder();
    const out = applyRepoSettings(
      settled({ repoSettings: read({ autoMerge: false, deleteBranchOnMerge: true, updateBranch: false }) }),
      { ...NONE, mergeSettings: true },
      write,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["PATCH", "repos/o/n"]));
    expect(JSON.parse(calls[0]!.input!)).toEqual({ allow_auto_merge: true, allow_update_branch: true });
    expect(out[0]).toMatchObject({ key: "merge-settings", status: "changed" });
  });

  test("a second run changes nothing", () => {
    const { write, calls } = recorder();
    const out = applyRepoSettings(settled(), { ...NONE, mergeSettings: true }, write);
    expect(calls).toEqual([]);
    expect(out[0]).toMatchObject({ key: "merge-settings", status: "unchanged" });
  });

  test("unreadable settings are UNMEASURED with why and nothing is written", () => {
    const { write, calls } = recorder();
    const out = applyRepoSettings(settled({ repoSettings: unmeasured("gh could not run (ENOENT)") }), { ...NONE, mergeSettings: true }, write);
    expect(calls).toEqual([]);
    expect(out[0]).toMatchObject({ key: "merge-settings", status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("gh could not run (ENOENT)");
  });

  test("the repository's payload is read into the three booleans, and a payload missing one is not a reading", () => {
    const payload = JSON.stringify({ allow_auto_merge: true, delete_branch_on_merge: false, allow_update_branch: true });
    expect(readRepoSettings("o/n", () => ({ status: 0, stdout: payload }))).toEqual(read({ autoMerge: true, deleteBranchOnMerge: false, updateBranch: true }));
    expect(readRepoSettings("o/n", () => ({ status: 0, stdout: JSON.stringify({ allow_auto_merge: true }) })).kind).toBe("UNMEASURED");
    expect(readRepoSettings("o/n", () => ({ status: 1, stdout: "" })).kind).toBe("UNMEASURED");
    expect(readRepoSettings("o/n", () => ({ status: 0, stdout: "not json" })).kind).toBe("UNMEASURED");
  });

  test("the table's state is MET when all three are on and OWED with the command when one is off", () => {
    expect(mergeSettingsState("o/n", ON).kind).toBe("MET");
    const owed = mergeSettingsState("o/n", { ...ON, updateBranch: false });
    expect(owed).toEqual({ kind: "OWED", command: "gh api -X PATCH repos/o/n -F allow_update_branch=true" });
  });
});

describe("--require-closing-ref", () => {
  test("a variable that is not exactly true is set to true", () => {
    for (const value of [null, "false", "TRUE", "1"]) {
      const { write, calls } = recorder();
      const out = applyRepoSettings(settled({ human: human({ requireClosingRef: read(value) }) }), { ...NONE, requireClosingRef: true }, write);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args).toEqual(["variable", "set", "RUNGATE_REQUIRE_CLOSING_REF", "-R", "o/n", "--body", "true"]);
      expect(out[0]).toMatchObject({ key: "require-closing-ref", status: "changed" });
    }
  });

  test("a second run changes nothing", () => {
    const { write, calls } = recorder();
    const out = applyRepoSettings(settled(), { ...NONE, requireClosingRef: true }, write);
    expect(calls).toEqual([]);
    expect(out[0]).toMatchObject({ key: "require-closing-ref", status: "unchanged" });
  });

  test("an unreadable variable is UNMEASURED with why and nothing is written", () => {
    const { write, calls } = recorder();
    const out = applyRepoSettings(settled({ human: human({ requireClosingRef: unmeasured("HTTP 403: no admin") }) }), { ...NONE, requireClosingRef: true }, write);
    expect(calls).toEqual([]);
    expect(out[0]).toMatchObject({ key: "require-closing-ref", status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("HTTP 403: no admin");
  });
});

describe("no repository means no write and every asked setting UNMEASURED", () => {
  test("an origin that names no GitHub repository", () => {
    const { write, calls } = recorder();
    const out = applyRepoSettings(settled({ human: human({ slug: read(null) }) }), ALL, write);
    expect(calls).toEqual([]);
    expect(out.map(o => [o.key, o.status])).toEqual([
      ["merge-settings", "UNMEASURED"],
      ["require-closing-ref", "UNMEASURED"],
    ]);
    expect(out[0]!.detail).toContain("no GitHub repository");
  });
});

describe("the report", () => {
  test("one line per setting, saying changed, unchanged or UNMEASURED with why", () => {
    const lines = repoSettingsReport([
      { key: "merge-settings", status: "changed", detail: "turned on allow_auto_merge" },
      { key: "merge-settings", status: "unchanged", detail: "already on" },
      { key: "require-closing-ref", status: "UNMEASURED", detail: "HTTP 403" },
    ]);
    expect(lines).toEqual([
      "--merge-settings: changed — turned on allow_auto_merge",
      "--merge-settings: unchanged — already on",
      "--require-closing-ref: UNMEASURED — HTTP 403",
    ]);
  });
});

describe("applyRepoSettingFlags counts what could not be applied, for the exit status (#3900)", () => {
  test("a flag on a tree with no GitHub repository reports unmeasured: 1, and no flag reports 0 and no lines", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { applyRepoSettingFlags } = await import("../lib/scaffold/setup-steps");
    const root = mkdtempSync(join(tmpdir(), "repo-flags-"));
    const rec = recorder();
    const asked = await applyRepoSettingFlags(root, [root, "--merge-settings"], rec.write);
    expect(asked.unmeasured).toBe(1);
    expect(asked.lines.join("\n")).toContain("--merge-settings: UNMEASURED");
    expect(rec.calls).toEqual([]);
    const audited = await applyRepoSettingFlags(root, [root, "--merge-settings"], rec.write, true);
    expect(audited.lines.join("\n")).toContain("an audit, but the repository-setting flag asked for the write");
    expect(asked.lines.join("\n")).not.toContain("an audit");
    // a bare --setup audit is a read: no line, no write; with --fix (audit false) it is the ask
    expect(await applyRepoSettingFlags(root, [root, "--setup"], rec.write, true)).toEqual({ lines: [], unmeasured: 0 });
    expect((await applyRepoSettingFlags(root, [root, "--setup"], rec.write, false)).unmeasured).toBe(2);
    const plain = await applyRepoSettingFlags(root, [root], rec.write);
    expect(plain).toEqual({ lines: [], unmeasured: 0 });
  });
});
