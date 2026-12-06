/**
 * Covers SC-2844 (SPEC-TO-BOARD-PIPELINE-SPEC.md), ADR-047, #3900.
 *
 * `rungate scaffold` takes `--protect`, `--merge-settings` and
 * `--require-closing-ref`, each on under `--setup`. Each writes to GitHub only
 * when asked, a second run changes nothing, and a setting it cannot read or
 * write is UNMEASURED with its reason. Every case here hands the writer a fake
 * `gh` and counts the calls it makes: a write that is not recorded did not
 * happen, and a plain scaffold records none.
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

const ALL = { protect: true, mergeSettings: true, requireClosingRef: true };
const NONE = { protect: false, mergeSettings: false, requireClosingRef: false };
const ON: RepoSettings = { autoMerge: true, deleteBranchOnMerge: true, updateBranch: true };

type Protection = Extract<HumanStepReadings["protection"], { kind: "READ" }>["value"];
const protection = (over: Partial<Protection> = {}): HumanStepReadings["protection"] =>
  read({ branch: "main", contexts: ["closing-references"], statusChecks: "required-checks", conversationResolution: true, ...over });

const human = (over: Partial<HumanStepReadings> = {}): HumanStepReadings => ({
  slug: read("o/n"),
  boardId: read(null),
  secretPresent: read(true),
  requireClosingRef: read("true"),
  protection: protection(),
  processChecks: ["closing-references"],
  unreadableWorkflows: [],
  ...over,
});

/** A fake gh that records every write and answers with `status`. */
function recorder(status = 0, stderr = "", ruleJson = "{}"): { write: GhWrite; calls: { args: string[]; input?: string }[]; writes: () => { args: string[]; input?: string }[] } {
  const calls: { args: string[]; input?: string }[] = [];
  return {
    calls,
    // A call with no `-X` is the read of the rule; every other call is a write.
    writes: () => calls.filter(c => c.args.includes("-X")),
    write: (args, input) => (calls.push({ args, input }), { status, stdout: args.includes("-X") ? "" : ruleJson, stderr }),
  };
}

/** What GET .../protection answers for a rule rungate's own repository has: no required reviews, no restrictions. */
const RULE = JSON.stringify({
  required_status_checks: { strict: true, contexts: ["test"], checks: [{ context: "test", app_id: 15368 }] },
  enforce_admins: { enabled: true },
  required_pull_request_reviews: undefined,
  restrictions: undefined,
  required_linear_history: { enabled: false },
  allow_force_pushes: { enabled: false },
  allow_deletions: { enabled: false },
  required_conversation_resolution: { enabled: false },
});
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

  test("--setup turns all three on", () => {
    expect(parseRepoSettingFlags([".", "--setup"])).toEqual(ALL);
  });
});

describe("SC-2844: a plain scaffold changes no repository setting", () => {
  test("with no flag set, nothing is written even when every setting is wrong", () => {
    const { write, calls } = recorder();
    const wrong = settled({
      human: human({ requireClosingRef: read(null), protection: protection({ statusChecks: "unprotected", contexts: [], conversationResolution: false }) }),
      repoSettings: read({ autoMerge: false, deleteBranchOnMerge: false, updateBranch: false }),
    });
    expect(applyRepoSettings(wrong, NONE, write)).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("SC-2844: --protect", () => {
  test("an unprotected branch is protected with the process checks and conversation resolution, and nothing else", () => {
    const { write, calls } = recorder();
    const out = applyRepoSettings(
      settled({ human: human({ protection: protection({ statusChecks: "unprotected", contexts: [], conversationResolution: false }) }) }),
      { ...NONE, protect: true },
      write,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["PUT", "repos/o/n/branches/main/protection"]));
    expect(JSON.parse(calls[0]!.input!)).toEqual({
      required_status_checks: { strict: false, contexts: ["closing-references"] },
      enforce_admins: null,
      required_pull_request_reviews: null,
      restrictions: null,
      required_conversation_resolution: true,
    });
    expect(out).toEqual([expect.objectContaining({ key: "protect", status: "changed" })]);
  });

  test("a protected branch missing a check and conversation resolution is rewritten once, keeping what the rule already had", () => {
    // GitHub has no endpoint for conversation resolution alone: it is a field of the whole-rule PUT.
    const { write, calls, writes } = recorder(0, "", RULE);
    const out = applyRepoSettings(
      settled({ human: human({ protection: protection({ contexts: ["test"], conversationResolution: false }) }) }),
      { ...NONE, protect: true },
      write,
    );
    expect(calls[0]!.args).toEqual(["api", "repos/o/n/branches/main/protection"]); // the read comes first
    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.args).toEqual(["api", "-X", "PUT", "repos/o/n/branches/main/protection", "--input", "-"]);
    expect(JSON.parse(writes()[0]!.input!)).toEqual({
      required_status_checks: { strict: true, checks: [{ context: "test", app_id: 15368 }, { context: "closing-references" }] },
      enforce_admins: true,
      required_pull_request_reviews: null,
      restrictions: null,
      required_conversation_resolution: true,
      required_linear_history: false,
      allow_force_pushes: false,
      allow_deletions: false,
    });
    expect(out[0]).toMatchObject({ key: "protect", status: "changed" });
  });

  test("a rule that only lacks a check, with conversation resolution already on, is POSTed the check and nothing is rewritten", () => {
    const { write, writes } = recorder();
    applyRepoSettings(settled({ human: human({ protection: protection({ contexts: ["test"], conversationResolution: true }) }) }), { ...NONE, protect: true }, write);
    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.args).toEqual(["api", "-X", "POST", "repos/o/n/branches/main/protection/required_status_checks/contexts", "--input", "-"]);
    expect(JSON.parse(writes()[0]!.input!)).toEqual({ contexts: ["closing-references"] });
  });

  test("no single-setting conversation-resolution endpoint is ever called: GitHub has none", () => {
    const { write, calls } = recorder(0, "", RULE);
    applyRepoSettings(settled({ human: human({ protection: protection({ conversationResolution: false }) }) }), { ...NONE, protect: true }, write);
    expect(calls.some(c => c.args.some(a => a.endsWith("/required_conversation_resolution")))).toBe(false);
  });

  test("a rule with required reviews or push restrictions is not rewritten, and the part not written is UNMEASURED with why", () => {
    for (const extra of [{ required_pull_request_reviews: { required_approving_review_count: 1 } }, { restrictions: { users: [], teams: [], apps: [] } }]) {
      const { write, writes } = recorder(0, "", JSON.stringify({ ...JSON.parse(RULE), ...extra }));
      const out = applyRepoSettings(settled({ human: human({ protection: protection({ conversationResolution: false }) }) }), { ...NONE, protect: true }, write);
      expect(writes()).toEqual([]);
      expect(out[0]).toMatchObject({ key: "protect", status: "UNMEASURED" });
      expect(out[0]!.detail).toContain("required reviews or push restrictions");
    }
  });

  test("a rule that cannot be read is not rewritten, and the reason carries gh's stderr", () => {
    const { write, writes } = recorder(1, "HTTP 403: Must have admin rights");
    const out = applyRepoSettings(settled({ human: human({ protection: protection({ conversationResolution: false }) }) }), { ...NONE, protect: true }, write);
    expect(writes()).toEqual([]);
    expect(out[0]).toMatchObject({ key: "protect", status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("HTTP 403: Must have admin rights");
  });

  test("a workflow that could not be read means no check is guessed: an unprotected branch is not protected at all", () => {
    const { write, writes } = recorder();
    const out = applyRepoSettings(
      settled({ human: human({ unreadableWorkflows: ["ci.yml"], protection: protection({ statusChecks: "unprotected", contexts: [], conversationResolution: false }) }) }),
      { ...NONE, protect: true },
      write,
    );
    expect(writes()).toEqual([]);
    expect(out[0]).toMatchObject({ key: "protect", status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("ci.yml");
  });

  test("a second run changes nothing: the branch already requires every check and conversation resolution", () => {
    const { write, calls } = recorder();
    const out = applyRepoSettings(settled(), { ...NONE, protect: true }, write);
    expect(calls).toEqual([]);
    expect(out).toEqual([expect.objectContaining({ key: "protect", status: "unchanged" })]);
  });

  test("a protected branch with no required checks takes them in the same rewrite, as a rule that had none", () => {
    const rule = JSON.stringify({ ...JSON.parse(RULE), required_status_checks: null });
    const { write, writes } = recorder(0, "", rule);
    const out = applyRepoSettings(
      settled({ human: human({ protection: protection({ statusChecks: "no-required-checks", contexts: [], conversationResolution: false }) }) }),
      { ...NONE, protect: true },
      write,
    );
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(writes()[0]!.input!).required_status_checks).toEqual({ strict: false, checks: [{ context: "closing-references" }] });
    expect(out[0]).toMatchObject({ key: "protect", status: "changed" });
  });

  test("a protection that could not be read is UNMEASURED with its reason and nothing is written", () => {
    const { write, calls } = recorder();
    const out = applyRepoSettings(settled({ human: human({ protection: unmeasured("HTTP 403: needs admin") }) }), { ...NONE, protect: true }, write);
    expect(calls).toEqual([]);
    expect(out[0]).toMatchObject({ key: "protect", status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("HTTP 403: needs admin");
  });

  test("a conversation-resolution reading that said nothing is UNMEASURED, never assumed off", () => {
    const { write, calls } = recorder();
    const out = applyRepoSettings(settled({ human: human({ protection: protection({ conversationResolution: null }) }) }), { ...NONE, protect: true }, write);
    expect(calls).toEqual([]);
    expect(out[0]).toMatchObject({ key: "protect", status: "UNMEASURED" });
  });

  test("a write GitHub refuses is UNMEASURED with its stderr, never reported as changed", () => {
    const { write } = recorder(1, "HTTP 403: Resource not accessible");
    const out = applyRepoSettings(
      settled({ human: human({ protection: protection({ conversationResolution: false }) }) }),
      { ...NONE, protect: true },
      write,
    );
    expect(out[0]).toMatchObject({ key: "protect", status: "UNMEASURED" });
    expect(out[0]!.detail).toContain("HTTP 403: Resource not accessible");
  });
});

describe("SC-2844: --merge-settings", () => {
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

describe("SC-2844: --require-closing-ref", () => {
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

describe("SC-2844: no repository means no write and every asked setting UNMEASURED", () => {
  test("an origin that names no GitHub repository", () => {
    const { write, calls } = recorder();
    const out = applyRepoSettings(settled({ human: human({ slug: read(null) }) }), ALL, write);
    expect(calls).toEqual([]);
    expect(out.map(o => [o.key, o.status])).toEqual([
      ["protect", "UNMEASURED"],
      ["merge-settings", "UNMEASURED"],
      ["require-closing-ref", "UNMEASURED"],
    ]);
    expect(out[0]!.detail).toContain("no GitHub repository");
  });
});

describe("SC-2844: the report", () => {
  test("one line per setting, saying changed, unchanged or UNMEASURED with why", () => {
    const lines = repoSettingsReport([
      { key: "protect", status: "changed", detail: "required closing-references" },
      { key: "merge-settings", status: "unchanged", detail: "already on" },
      { key: "require-closing-ref", status: "UNMEASURED", detail: "HTTP 403" },
    ]);
    expect(lines).toEqual([
      "--protect: changed — required closing-references",
      "--merge-settings: unchanged — already on",
      "--require-closing-ref: UNMEASURED — HTTP 403",
    ]);
  });
});
