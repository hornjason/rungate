/**
 * Covers SC-2844 (SPEC-TO-BOARD-PIPELINE-SPEC.md), ADR-047; #3900 and #3933:
 * `rungate scaffold` takes `--protect`, `--merge-settings` and
 * `--require-closing-ref`, each on under `--setup`. Each writes to GitHub only
 * when asked, a second run changes nothing, and a setting it cannot read or
 * write is UNMEASURED with its reason.
 * Every case here hands the writer a fake that counts the calls it makes:
 * a write that is not recorded did not happen, and a plain scaffold records none.
 */
import { describe, expect, test } from "bun:test";

import { PROTECT_COMMAND } from "../lib/branch-protection";
import { planProtection, protectionLines, type HumanStepReadings } from "../lib/scaffold/human-steps";
import {
  applyRepoSettings,
  mergeSettingsState,
  parseRepoSettingFlags,
  readRepoSettings,
  repoSettingsReport,
  type RepoSettings,
  type RepoWriter,
} from "../lib/scaffold/setup-repo-settings";
import { getBranchProtection, addRequiredStatusChecks, putBranchProtection, setRepoVariable, updateRepoSettings, type GitHubClient } from "../lib/github";

const read = <T>(value: T) => ({ kind: "READ", value }) as const;
const unmeasured = (why: string) => ({ kind: "UNMEASURED", why }) as const;

const ALL = { protect: true, mergeSettings: true, requireClosingRef: true };
const NONE = { protect: false, mergeSettings: false, requireClosingRef: false };
const ON: RepoSettings = { autoMerge: true, deleteBranchOnMerge: true, updateBranch: true };

const human = (over: Partial<HumanStepReadings> = {}): HumanStepReadings => ({
  slug: read("o/n"),
  boardId: read(null),
  secretPresent: read(true),
  requireClosingRef: read("true"),
  protection: read({ branch: "main", contexts: ["closing-references"], statusChecks: "required-checks", conversationResolution: true }),
  processChecks: ["closing-references"],
  unreadableWorkflows: [],
  ...over,
});

type Call =
  | { op: "patch"; slug: string; settings: Record<string, boolean> }
  | { op: "variable"; slug: string; name: string; value: string }
  | { op: "get-rule"; slug: string; branch: string }
  | { op: "put-rule"; slug: string; branch: string; body: Record<string, unknown> }
  | { op: "add-checks"; slug: string; branch: string; contexts: string[] };

/** What GET returns for a protected branch, as GitHub shapes it. */
type Rule = Record<string, unknown>;

/** A fake writer that records every call and, with `refuse`, rejects like Octokit's RequestError. */
function recorder(refuse?: { status: number; message: string }, rule: Rule = {}): { writer: RepoWriter; calls: Call[] } {
  const calls: Call[] = [];
  const settle = async () => {
    if (refuse) throw Object.assign(new Error(refuse.message), { status: refuse.status });
  };
  return {
    calls,
    writer: {
      patchRepo: async (slug, settings) => (calls.push({ op: "patch", slug, settings }), settle()),
      setVariable: async (slug, name, value) => (calls.push({ op: "variable", slug, name, value }), settle()),
      getProtection: async (slug, branch) => (calls.push({ op: "get-rule", slug, branch }), rule),
      putProtection: async (slug, branch, body) => (calls.push({ op: "put-rule", slug, branch, body }), settle()),
      addRequiredChecks: async (slug, branch, contexts) => (calls.push({ op: "add-checks", slug, branch, contexts }), settle()),
    },
  };
}

const settled = (over: { human?: HumanStepReadings; repoSettings?: ReturnType<typeof read<RepoSettings>> | ReturnType<typeof unmeasured> } = {}) => ({
  human: over.human ?? human(),
  repoSettings: over.repoSettings ?? read(ON),
});

describe("SC-2844: the three flags, each on under --setup", () => {
  test("each flag turns on its own setting and no other", () => {
    expect(parseRepoSettingFlags(["."])).toEqual(NONE);
    expect(parseRepoSettingFlags([".", "--protect"])).toEqual({ ...NONE, protect: true });
    expect(parseRepoSettingFlags([".", "--merge-settings"])).toEqual({ ...NONE, mergeSettings: true });
    expect(parseRepoSettingFlags([".", "--require-closing-ref"])).toEqual({ ...NONE, requireClosingRef: true });
  });

  test("--setup turns both on", () => {
    expect(parseRepoSettingFlags([".", "--setup"])).toEqual(ALL);
  });
});

describe("SC-2844: a plain scaffold changes no repository setting", () => {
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

const PROTECT = { ...NONE, protect: true };
const prot = (value: Record<string, unknown>) =>
  human({ protection: read({ branch: "main", contexts: [], statusChecks: "required-checks", conversationResolution: true, ...value }) as never });

describe("SC-2844: --protect: the default branch requires the process checks and conversation resolution", () => {
  test("#5106: the command PROTECT-2 and PROTECT-4 name is the command the OWED line prints", () => {
    const plan = planProtection(prot({ statusChecks: "unprotected", conversationResolution: false }));
    expect(protectionLines(plan).join("\n")).toContain(PROTECT_COMMAND);
  });

  test("an unprotected branch gets a new rule: the missing checks, conversation resolution, nothing else", async () => {
    const { writer, calls } = recorder();
    const out = await applyRepoSettings(settled({ human: prot({ statusChecks: "unprotected", conversationResolution: false }) }), PROTECT, writer);
    expect(calls).toEqual([
      {
        op: "put-rule",
        slug: "o/n",
        branch: "main",
        body: {
          required_status_checks: { strict: false, contexts: ["closing-references"] },
          enforce_admins: null,
          required_pull_request_reviews: null,
          restrictions: null,
          required_conversation_resolution: true,
        },
      },
    ]);
    expect(out[0]).toMatchObject({ key: "protect", status: "changed" });
  });

  test("a rule with the checks but no conversation resolution is read, then written back with it and everything it had", async () => {
    const rule: Rule = {
      required_status_checks: { strict: true, checks: [{ context: "closing-references", app_id: 15368 }, { context: "test", app_id: null }] },
      enforce_admins: { enabled: true },
      required_pull_request_reviews: null,
      restrictions: null,
      required_linear_history: { enabled: true },
      allow_force_pushes: { enabled: false },
    };
    const { writer, calls } = recorder(undefined, rule);
    const out = await applyRepoSettings(settled({ human: prot({ contexts: ["closing-references", "test"], conversationResolution: false }) }), PROTECT, writer);
    expect(calls.map(c => c.op)).toEqual(["get-rule", "put-rule"]);
    expect((calls[1] as { body: Record<string, unknown> }).body).toEqual({
      required_status_checks: { strict: true, contexts: ["closing-references", "test"], checks: [{ context: "closing-references", app_id: 15368 }, { context: "test", app_id: -1 }] },
      enforce_admins: true,
      required_pull_request_reviews: null,
      restrictions: null,
      required_conversation_resolution: true,
      required_linear_history: true,
      allow_force_pushes: false,
    });
    expect(out[0]).toMatchObject({ key: "protect", status: "changed" });
  });

  test("a protected rule with no required checks takes the missing check in the same whole-rule PUT", async () => {
    const { writer, calls } = recorder(undefined, { required_status_checks: null, enforce_admins: { enabled: false } });
    await applyRepoSettings(settled({ human: prot({ statusChecks: "no-required-checks", conversationResolution: true }) }), PROTECT, writer);
    expect(calls.map(c => c.op)).toEqual(["get-rule", "put-rule"]);
    const body = (calls[1] as { body: Record<string, unknown> }).body;
    expect(body.required_status_checks).toEqual({ strict: false, contexts: ["closing-references"], checks: [{ context: "closing-references" }] });
    expect(body.required_conversation_resolution).toBe(true);
  });

  test("a GET with `checks: []` beside legacy `contexts` keeps every required check in the PUT", async () => {
    const { writer, calls } = recorder(undefined, { required_status_checks: { strict: false, contexts: ["test", "closing-references"], checks: [] }, enforce_admins: { enabled: false } });
    await applyRepoSettings(settled({ human: prot({ contexts: ["test", "closing-references"], conversationResolution: false }) }), PROTECT, writer);
    const body = (calls[1] as { body: Record<string, unknown> }).body;
    expect((body.required_status_checks as { contexts: string[] }).contexts).toEqual(["test", "closing-references"]);
  });

  test("a missing check on a rule that already requires others, with resolution on, is one POST of the missing contexts", async () => {
    const { writer, calls } = recorder();
    await applyRepoSettings(settled({ human: prot({ contexts: ["test"], conversationResolution: true }) }), PROTECT, writer);
    expect(calls).toEqual([{ op: "add-checks", slug: "o/n", branch: "main", contexts: ["closing-references"] }]);
  });

  test("a second run changes nothing: checks required and resolution on writes and reads nothing", async () => {
    const { writer, calls } = recorder();
    const out = await applyRepoSettings(settled({ human: prot({ contexts: ["closing-references"] }) }), PROTECT, writer);
    expect(calls).toEqual([]);
    expect(out[0]).toMatchObject({ key: "protect", status: "unchanged" });
  });

  test("a rule with required reviews or push restrictions is not rewritten: UNMEASURED with why, no PUT", async () => {
    for (const extra of [{ required_pull_request_reviews: { required_approving_review_count: 1 } }, { restrictions: { users: [] } }]) {
      const { writer, calls } = recorder(undefined, { required_status_checks: { strict: false, checks: [] }, ...extra });
      const out = await applyRepoSettings(settled({ human: prot({ conversationResolution: false, contexts: ["closing-references"] }) }), PROTECT, writer);
      expect(calls.map(c => c.op)).toEqual(["get-rule"]);
      expect(out[0]).toMatchObject({ key: "protect", status: "UNMEASURED" });
      expect(out[0]!.detail).toContain("required reviews or push restrictions");
    }
  });

  test("a refused PUT is UNMEASURED with GitHub's status and words, never changed", async () => {
    const { writer } = recorder({ status: 403, message: "Upgrade to GitHub Pro" });
    const out = await applyRepoSettings(settled({ human: prot({ statusChecks: "unprotected", conversationResolution: false }) }), PROTECT, writer);
    expect(out[0]).toMatchObject({ key: "protect", status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("HTTP 403");
    expect(out[0]!.detail).toContain("Upgrade to GitHub Pro");
  });

  test("an unreadable protection or workflow is UNMEASURED and nothing is written", async () => {
    const a = recorder();
    const unread = await applyRepoSettings(settled({ human: human({ protection: unmeasured("HTTP 403: no admin") }) }), PROTECT, a.writer);
    expect(a.calls).toEqual([]);
    expect(unread[0]!.detail).toContain("HTTP 403: no admin");

    const b = recorder();
    const noWorkflow = await applyRepoSettings(
      settled({ human: human({ protection: read({ branch: "main", contexts: [], statusChecks: "unprotected", conversationResolution: false }) as never, unreadableWorkflows: ["ci.yml (bad yaml)"] }) }),
      PROTECT,
      b.writer,
    );
    expect(b.calls).toEqual([]);
    expect(noWorkflow[0]).toMatchObject({ status: "UNMEASURED" });
    expect(noWorkflow[0]!.detail).toContain("ci.yml");
  });

  test("whether conversation resolution is on could not be read: UNMEASURED, no write for it", async () => {
    const { writer, calls } = recorder();
    const out = await applyRepoSettings(settled({ human: prot({ contexts: ["closing-references"], conversationResolution: null }) }), PROTECT, writer);
    expect(calls).toEqual([]);
    expect(out[0]).toMatchObject({ key: "protect", status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("conversation resolution");
  });

  test("the setup table and the writer read one plan: what the OWED line says it does is what the writer does", async () => {
    const cases: [string, ReturnType<typeof human>][] = [
      ["unprotected", prot({ statusChecks: "unprotected", conversationResolution: false })],
      ["no resolution", prot({ contexts: ["closing-references"], conversationResolution: false })],
      ["missing check", prot({ contexts: ["test"] })],
    ];
    for (const [name, h] of cases) {
      const plan = planProtection(h);
      expect(plan.kind, name).toBe("WRITE");
      const { writer, calls } = recorder(undefined, { required_status_checks: { strict: false, checks: [] } });
      const out = await applyRepoSettings(settled({ human: h }), PROTECT, writer);
      expect(calls.length, name).toBeGreaterThan(0);
      expect(out[0]!.detail, name).toContain((plan as { summary: string }).summary);
    }
    expect(planProtection(prot({ contexts: ["closing-references"] })).kind).toBe("MET");
  });
});

describe("SC-2844: --merge-settings", () => {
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

describe("SC-2844: --require-closing-ref", () => {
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
      ["protect", "UNMEASURED"],
      ["merge-settings", "UNMEASURED"],
      ["require-closing-ref", "UNMEASURED"],
    ]);
    expect(out[0]!.detail).toContain("no GitHub repository");
  });
});

describe("the protection writes go through lib/github.ts's Octokit client (SC-893)", () => {
  function client() {
    const calls: [string, Record<string, unknown>][] = [];
    const rec = (name: string, data: unknown = {}) => async (p: Record<string, unknown>) => (calls.push([name, p]), { data });
    return {
      calls,
      client: {
        rest: {
          repos: {
            getBranchProtection: rec("getBranchProtection", { enforce_admins: { enabled: true } }),
            updateBranchProtection: rec("updateBranchProtection"),
            addStatusCheckContexts: rec("addStatusCheckContexts"),
          },
        },
      } as unknown as GitHubClient,
    };
  }

  test("each call names owner, repo and branch", async () => {
    const { client: c, calls } = client();
    expect(await getBranchProtection(c, "o/n", "main")).toEqual({ enforce_admins: { enabled: true } });
    await putBranchProtection(c, "o/n", "main", { enforce_admins: true });
    await addRequiredStatusChecks(c, "o/n", "main", ["test"]);
    expect(calls).toEqual([
      ["getBranchProtection", { owner: "o", repo: "n", branch: "main" }],
      ["updateBranchProtection", { owner: "o", repo: "n", branch: "main", enforce_admins: true }],
      ["addStatusCheckContexts", { owner: "o", repo: "n", branch: "main", contexts: ["test"] }],
    ]);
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
      ...recorder().writer,
      patchRepo: async () => { throw new Error("no GitHub credential found"); },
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
    // #4099: the child reads `gh auth status`; give it the fake gh, never the machine's logins.
    const r = spawnSync("bun", [script, root, "--merge-settings", "--fix"], { encoding: "utf-8", timeout: 60_000, env: (await fakeGhEnv()).env });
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

/**
 * #4099: applyRepoSettingFlags reaches `readSetup` with LIVE_SETUP_PROBES, whose `run`
 * is a real spawn, so `gh auth status` would read the machine's logins on every run.
 * Bun does not pass a late write to process.env on to a child (#1096), so the cases
 * run in a child process that gets `fakeGhEnv()`: a `gh` that logs each call and
 * exits 1 first on PATH, an empty GH_CONFIG_DIR and no token.
 */
async function fakeGhEnv(): Promise<{ dir: string; env: NodeJS.ProcessEnv; calls: () => string[] }> {
  const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, delimiter } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  const log = join(dir, "gh-calls.log");
  const bin = join(dir, "bin");
  const config = join(dir, "gh-config");
  mkdirSync(bin);
  mkdirSync(config);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${log}"\nexit 1\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, GH_CONFIG_DIR: config };
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) delete env[key];
  return { dir, env, calls: () => (existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter(Boolean) : []) };
}

/** Runs applyRepoSettingFlags five ways in a child with the fake gh; the writer is a proxy that records and refuses every call. */
async function flagsInChild(root: string) {
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const fake = await fakeGhEnv();
  const mod = new URL("../lib/scaffold/setup-steps.ts", import.meta.url).pathname;
  const child = join(fake.dir, "flags-child.ts");
  writeFileSync(
    child,
    [
      `import { applyRepoSettingFlags } from ${JSON.stringify(mod)};`,
      `const writes: string[] = [];`,
      `const writer: any = new Proxy({}, { get: (_t, name) => (..._a: unknown[]) => { writes.push(String(name)); throw new Error("writer reached: " + String(name)); } });`,
      `const root = process.argv[2]!;`,
      `const asked = await applyRepoSettingFlags(root, [root, "--merge-settings"], writer);`,
      `const audited = await applyRepoSettingFlags(root, [root, "--merge-settings"], writer, true);`,
      `const setupAudit = await applyRepoSettingFlags(root, [root, "--setup"], writer, true);`,
      `const setupFix = await applyRepoSettingFlags(root, [root, "--setup"], writer, false);`,
      `const plain = await applyRepoSettingFlags(root, [root], writer);`,
      `console.log(JSON.stringify({ asked, audited, setupAudit, setupFix, plain, writes }));`,
    ].join("\n"),
  );
  const r = spawnSync("bun", [child, root], { encoding: "utf-8", timeout: 60_000, env: fake.env });
  expect(r.status, r.stderr).toBe(0);
  return { out: JSON.parse(r.stdout.trim().split("\n").pop()!), ghCalls: fake.calls() };
}

describe("applyRepoSettingFlags counts what could not be applied, for the exit status (#3900)", () => {
  test("#4099: a flag run reaches the fake gh, not a real one: its log holds the `auth status` read", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "repo-flags-fake-"));
    const { ghCalls } = await flagsInChild(root);
    // Fails when the fake is not first on PATH: the call went to the real gh and the log is empty.
    expect(ghCalls).toContain("auth status");
  });

  test("a flag on a tree with no GitHub repository reports unmeasured: 1, and no flag reports 0 and no lines", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "repo-flags-"));
    const { out } = await flagsInChild(root);
    expect(out.asked.unmeasured).toBe(1);
    expect(out.asked.lines.join("\n")).toContain("--merge-settings: UNMEASURED");
    expect(out.audited.lines.join("\n")).toContain("so nothing was applied");
    expect(out.audited.unmeasured).toBe(1);
    expect(out.asked.lines.join("\n")).not.toContain("an audit");
    // a bare --setup audit is a read: no line, no write; with --fix (audit false) it is the ask
    expect(out.setupAudit).toEqual({ lines: [], unmeasured: 0 });
    expect(out.setupFix.unmeasured).toBe(3);
    expect(out.plain).toEqual({ lines: [], unmeasured: 0 });
    // no write was reached on any of the five calls
    expect(out.writes).toEqual([]);
  });
});
