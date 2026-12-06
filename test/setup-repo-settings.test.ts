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
  type RepoSettings,
  type RepoWriter,
} from "../lib/scaffold/setup-repo-settings";
import { setRepoVariable, updateRepoSettings, type GitHubClient } from "../lib/github";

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

type Call = { op: "patch"; slug: string; settings: Record<string, boolean> } | { op: "variable"; slug: string; name: string; value: string };

/** A fake writer that records every call and, with `refuse`, rejects like Octokit's RequestError. */
function recorder(refuse?: { status: number; message: string }): { writer: RepoWriter; calls: Call[] } {
  const calls: Call[] = [];
  const settle = async () => {
    if (refuse) throw Object.assign(new Error(refuse.message), { status: refuse.status });
  };
  return {
    calls,
    writer: {
      patchRepo: async (slug, settings) => (calls.push({ op: "patch", slug, settings }), settle()),
      setVariable: async (slug, name, value) => (calls.push({ op: "variable", slug, name, value }), settle()),
    },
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
  test("with no flag set, nothing is written even when every setting is wrong", async () => {
    const { writer, calls } = recorder();
    const wrong = settled({
      human: human({ requireClosingRef: read(null) }),
      repoSettings: read({ autoMerge: false, deleteBranchOnMerge: false, updateBranch: false }),
    });
    expect(await applyRepoSettings(wrong, NONE, writer)).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("--merge-settings", () => {
  test("only the settings that are off are turned on", async () => {
    const { writer, calls } = recorder();
    const out = await applyRepoSettings(
      settled({ repoSettings: read({ autoMerge: false, deleteBranchOnMerge: true, updateBranch: false }) }),
      { ...NONE, mergeSettings: true },
      writer,
    );
    expect(calls).toEqual([{ op: "patch", slug: "o/n", settings: { allow_auto_merge: true, allow_update_branch: true } }]);
    expect(out[0]).toMatchObject({ key: "merge-settings", status: "changed" });
  });

  test("a second run changes nothing", async () => {
    const { writer, calls } = recorder();
    const out = await applyRepoSettings(settled(), { ...NONE, mergeSettings: true }, writer);
    expect(calls).toEqual([]);
    expect(out[0]).toMatchObject({ key: "merge-settings", status: "unchanged" });
  });

  test("a refused PATCH is UNMEASURED with GitHub's status and words, never changed", async () => {
    const { writer, calls } = recorder({ status: 403, message: "Must have admin rights to Repository." });
    const out = await applyRepoSettings(
      settled({ repoSettings: read({ ...ON, autoMerge: false }) }),
      { ...NONE, mergeSettings: true },
      writer,
    );
    expect(calls).toHaveLength(1);
    expect(out[0]).toMatchObject({ key: "merge-settings", status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("HTTP 403");
    expect(out[0]!.detail).toContain("Must have admin rights");
  });

  test("unreadable settings are UNMEASURED with why and nothing is written", async () => {
    const { writer, calls } = recorder();
    const out = await applyRepoSettings(settled({ repoSettings: unmeasured("gh could not run (ENOENT)") }), { ...NONE, mergeSettings: true }, writer);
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
  test("a variable that is not exactly true is set to true", async () => {
    for (const value of [null, "false", "TRUE", "1"]) {
      const { writer, calls } = recorder();
      const out = await applyRepoSettings(settled({ human: human({ requireClosingRef: read(value) }) }), { ...NONE, requireClosingRef: true }, writer);
      expect(calls).toEqual([{ op: "variable", slug: "o/n", name: "RUNGATE_REQUIRE_CLOSING_REF", value: "true" }]);
      expect(out[0]).toMatchObject({ key: "require-closing-ref", status: "changed" });
    }
  });

  test("a second run changes nothing", async () => {
    const { writer, calls } = recorder();
    const out = await applyRepoSettings(settled(), { ...NONE, requireClosingRef: true }, writer);
    expect(calls).toEqual([]);
    expect(out[0]).toMatchObject({ key: "require-closing-ref", status: "unchanged" });
  });

  test("a refused variable write is UNMEASURED with GitHub's status, never changed", async () => {
    const { writer } = recorder({ status: 403, message: "Resource not accessible" });
    const out = await applyRepoSettings(settled({ human: human({ requireClosingRef: read(null) }) }), { ...NONE, requireClosingRef: true }, writer);
    expect(out[0]).toMatchObject({ key: "require-closing-ref", status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("HTTP 403");
  });

  test("an unreadable variable is UNMEASURED with why and nothing is written", async () => {
    const { writer, calls } = recorder();
    const out = await applyRepoSettings(settled({ human: human({ requireClosingRef: unmeasured("HTTP 403: no admin") }) }), { ...NONE, requireClosingRef: true }, writer);
    expect(calls).toEqual([]);
    expect(out[0]).toMatchObject({ key: "require-closing-ref", status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("HTTP 403: no admin");
  });
});

describe("no repository means no write and every asked setting UNMEASURED", () => {
  test("an origin that names no GitHub repository", async () => {
    const { writer, calls } = recorder();
    const out = await applyRepoSettings(settled({ human: human({ slug: read(null) }) }), ALL, writer);
    expect(calls).toEqual([]);
    expect(out.map(o => [o.key, o.status])).toEqual([
      ["merge-settings", "UNMEASURED"],
      ["require-closing-ref", "UNMEASURED"],
    ]);
    expect(out[0]!.detail).toContain("no GitHub repository");
  });
});

describe("the live writes go through lib/github.ts's Octokit client (SC-893)", () => {
  /** A client whose two write endpoints are scripted; every call is recorded. */
  function fakeClient(updateVariable: (p: Record<string, unknown>) => Promise<unknown>) {
    const calls: [string, Record<string, unknown>][] = [];
    const client = {
      rest: {
        repos: { update: async (p: Record<string, unknown>) => (calls.push(["repos.update", p]), { data: {} }) },
        actions: {
          updateRepoVariable: async (p: Record<string, unknown>) => (calls.push(["updateRepoVariable", p]), updateVariable(p)),
          createRepoVariable: async (p: Record<string, unknown>) => (calls.push(["createRepoVariable", p]), { data: {} }),
        },
      },
    } as unknown as GitHubClient;
    return { client, calls };
  }

  test("updateRepoSettings sends the settings as one repos.update for owner and repo", async () => {
    const { client, calls } = fakeClient(async () => ({}));
    await updateRepoSettings(client, "o/n", { allow_auto_merge: true });
    expect(calls).toEqual([["repos.update", { owner: "o", repo: "n", allow_auto_merge: true }]]);
  });

  test("setRepoVariable updates an existing variable and does not create", async () => {
    const { client, calls } = fakeClient(async () => ({}));
    await setRepoVariable(client, "o/n", "V", "true");
    expect(calls.map(c => c[0])).toEqual(["updateRepoVariable"]);
  });

  test("setRepoVariable creates the variable only on a 404", async () => {
    const { client, calls } = fakeClient(async () => {
      throw Object.assign(new Error("Not Found"), { status: 404 });
    });
    await setRepoVariable(client, "o/n", "V", "true");
    expect(calls.map(c => c[0])).toEqual(["updateRepoVariable", "createRepoVariable"]);
    expect(calls[1]![1]).toEqual({ owner: "o", repo: "n", name: "V", value: "true" });
  });

  test("setRepoVariable rethrows any other failure and never falls through to create", async () => {
    const { client, calls } = fakeClient(async () => {
      throw Object.assign(new Error("Forbidden"), { status: 403 });
    });
    await expect(setRepoVariable(client, "o/n", "V", "true")).rejects.toThrow("Forbidden");
    expect(calls.map(c => c[0])).toEqual(["updateRepoVariable"]);
  });

  test("a failure with no HTTP status is 'could not write', not 'GitHub refused'", async () => {
    const writer: RepoWriter = {
      patchRepo: async () => { throw new Error("no GitHub credential found"); },
      setVariable: async () => {},
    };
    const out = await applyRepoSettings(settled({ repoSettings: read({ ...ON, autoMerge: false }) }), { ...NONE, mergeSettings: true }, writer);
    expect(out[0]).toMatchObject({ status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("could not write");
    expect(out[0]!.detail).not.toContain("GitHub refused");
  });

  test("the CLI exits 1 and prints the UNMEASURED line when a flag's setting cannot be applied", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawnSync } = await import("node:child_process");
    const root = mkdtempSync(join(tmpdir(), "repo-flags-cli-"));
    const script = new URL("../scripts/scaffold-project.ts", import.meta.url).pathname;
    const r = spawnSync("bun", [script, root, "--merge-settings"], { encoding: "utf-8", timeout: 60_000 });
    expect(r.stdout).toContain("--merge-settings: UNMEASURED");
    expect(r.status).toBe(1);
  });

  test("the writer module spawns no gh subprocess of its own", async () => {
    const src = await Bun.file(new URL("../lib/scaffold/setup-repo-settings.ts", import.meta.url)).text();
    expect(src).not.toMatch(/spawnSync|spawn\(|execSync|child_process/);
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
    const asked = await applyRepoSettingFlags(root, [root, "--merge-settings"], rec.writer);
    expect(asked.unmeasured).toBe(1);
    expect(asked.lines.join("\n")).toContain("--merge-settings: UNMEASURED");
    expect(rec.calls).toEqual([]);
    const audited = await applyRepoSettingFlags(root, [root, "--merge-settings"], rec.writer, true);
    expect(audited.lines.join("\n")).toContain("an audit, but the repository-setting flag asked for the write");
    expect(asked.lines.join("\n")).not.toContain("an audit");
    // a bare --setup audit is a read: no line, no write; with --fix (audit false) it is the ask
    expect(await applyRepoSettingFlags(root, [root, "--setup"], rec.writer, true)).toEqual({ lines: [], unmeasured: 0 });
    expect((await applyRepoSettingFlags(root, [root, "--setup"], rec.writer, false)).unmeasured).toBe(2);
    const plain = await applyRepoSettingFlags(root, [root], rec.writer);
    expect(plain).toEqual({ lines: [], unmeasured: 0 });
  });
});
