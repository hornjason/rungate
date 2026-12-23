/**
 * Covers SC-2843 (SPEC-TO-BOARD-PIPELINE-SPEC.md), ADR-047, #3901.
 *
 * `rungate scaffold --bot <login>` makes that login a collaborator with write
 * access and a writer on the project board, defaults to `rungate-bot` under
 * `--setup`, and reads both back afterwards; a login it cannot read access for
 * is UNMEASURED, never done. Every case hands the module a fake reader and a
 * recording writer: a write that is not recorded did not happen.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { LIVE_PROBES, type HumanStepProbes, type HumanStepReadings } from "../lib/scaffold/human-steps";
import { applySetupAndBoard } from "../lib/scaffold/setup-steps";
import { writeBoardConfig } from "../lib/config-loader";
import {
  applyBot,
  botReport,
  botBoardState,
  botRepoState,
  liveBotWriter,
  parseBotFlag,
  readRepoAccess,
  type BotWriter,
} from "../lib/scaffold/setup-bot";
import { addRepoCollaborator, grantBoardWriter, type GitHubClient } from "../lib/github";

const read = <T>(value: T) => ({ kind: "READ", value }) as const;
const unmeasured = (why: string) => ({ kind: "UNMEASURED", why }) as const;

const human = (over: Partial<HumanStepReadings> = {}): HumanStepReadings => ({
  slug: read("o/n"),
  boardId: read("PVT_abc"),
  secretPresent: read(true),
  requireClosingRef: read("true"),
  protection: read({ branch: "main", contexts: [], statusChecks: "required-checks" }),
  processChecks: [],
  unreadableWorkflows: [],
  ...over,
});

type Call = { op: "collaborator"; slug: string; login: string } | { op: "board"; project: string; login: string };

/** A recording writer; `boardLogins` is what GitHub's response lists, `refuse` makes every write reject like Octokit. */
function recorder(opts: { boardLogins?: string[]; refuse?: { status?: number; message: string } } = {}) {
  const calls: Call[] = [];
  const settle = async () => {
    if (opts.refuse) throw Object.assign(new Error(opts.refuse.message), opts.refuse.status ? { status: opts.refuse.status } : {});
  };
  const writer: BotWriter = {
    addCollaborator: async (slug, login) => (calls.push({ op: "collaborator", slug, login }), settle()),
    grantBoardWriter: async (project, login) => {
      calls.push({ op: "board", project, login });
      await settle();
      const logins = opts.boardLogins ?? [login];
      return { logins, total: logins.length };
    },
  };
  return { writer, calls };
}

/** An access reader that answers from a script, one answer per call. */
const accessSeq = (...answers: (ReturnType<typeof read<string>> | ReturnType<typeof unmeasured>)[]) => {
  let i = 0;
  const seen: string[] = [];
  const fn = (slug: string, login: string) => (seen.push(`${slug}:${login}`), (answers as any[])[Math.min(i++, answers.length - 1)]);
  return { fn, seen, count: () => i };
};

describe("SC-2843: the flag and its default", () => {
  test("--bot takes a login, with a space or an equals sign, and names the index of its value", () => {
    expect(parseBotFlag([".", "--bot", "ci-bot"], false)).toMatchObject({ login: "ci-bot", valueAt: 2 });
    expect(parseBotFlag([".", "--bot=ci-bot"], false)).toMatchObject({ login: "ci-bot", valueAt: -1 });
  });

  test("--setup names no login of its own (it reads board.pipelineAccount, #5150), and an explicit login wins", () => {
    expect(parseBotFlag([".", "--setup"], false)).toMatchObject({ login: null, fromConfig: true });
    expect(parseBotFlag([".", "--setup", "--bot", "other"], false)).toMatchObject({ login: "other", fromConfig: false });
  });

  test("with neither flag there is no login, so nothing is asked", () => {
    expect(parseBotFlag(["."], false)).toMatchObject({ login: null, problem: null });
  });

  test("a bare --setup in an audit is a read, as for the other setup flags; a named --bot is still the ask", () => {
    expect(parseBotFlag([".", "--setup"], true)).toMatchObject({ login: null, fromConfig: false });
    expect(parseBotFlag([".", "--setup", "--bot", "x"], true).login).toBe("x");
  });

  test("--bot with no login, or a login that is not a GitHub login, is a problem and never a default", () => {
    expect(parseBotFlag([".", "--bot"], false)).toMatchObject({ login: null, problem: expect.stringContaining("needs a login") });
    expect(parseBotFlag([".", "--bot", "--fix"], false).problem).toContain("needs a login");
    expect(parseBotFlag([".", "--bot", "a/b"], false).problem).toContain("not a GitHub login");
    expect(parseBotFlag([".", "--bot", "../x"], false).problem).toContain("not a GitHub login");
  });
});

describe("SC-2843: reading the repository access", () => {
  const payload = (permission: string, role_name?: string) => JSON.stringify({ permission, role_name });
  test("write, maintain and admin are write access; read, triage and none are not", () => {
    const at = (p: string, r?: string) => readRepoAccess("o/n", "b", () => ({ status: 0, stdout: payload(p, r) }));
    expect(at("write", "write")).toEqual(read("write"));
    expect(at("write", "maintain")).toEqual(read("maintain"));
    expect(at("admin", "admin")).toEqual(read("admin"));
    expect(at("read", "triage")).toEqual(read("triage"));
    expect(at("none")).toEqual(read("none"));
  });

  test("an org custom role reads as the legacy level it maps to, so a write-level custom role is not re-invited", () => {
    const at = (p: string, r: string) => readRepoAccess("o/n", "b", () => ({ status: 0, stdout: payload(p, r) }));
    expect(at("write", "release-bot")).toEqual(read("write"));
    expect(at("read", "release-bot")).toEqual(read("read"));
  });

  test("a payload with no permission, a failed call, or no gh is UNMEASURED with why, never a reading of none", () => {
    expect(readRepoAccess("o/n", "b", () => ({ status: 0, stdout: "{}" })).kind).toBe("UNMEASURED");
    expect(readRepoAccess("o/n", "b", () => ({ status: 0, stdout: "not json" })).kind).toBe("UNMEASURED");
    const nf = readRepoAccess("o/n", "b", () => ({ status: 1, stdout: "", stderr: "gh: b is not a user (HTTP 404)" }));
    expect(nf).toMatchObject({ kind: "UNMEASURED" });
    expect((nf as { why: string }).why).toContain("b is not a user");
    expect(readRepoAccess("o/n", "b", () => ({ status: null, stdout: "", error: new Error("ENOENT") })).kind).toBe("UNMEASURED");
  });

  test("the call names the repository and the login", () => {
    let seen: string[] = [];
    readRepoAccess("o/n", "rungate-bot", (_c, a) => ((seen = a), { status: 0, stdout: payload("write", "write") }));
    expect(seen.join(" ")).toContain("repos/o/n/collaborators/rungate-bot/permission");
  });
});

describe("SC-2843: --bot writes the repository half and reads it back", () => {
  test("a login without write access is added, then read again, and a write-level reading afterwards is changed", async () => {
    const { writer, calls } = recorder();
    const access = accessSeq(read("none"), read("write"));
    const { outcomes } = await applyBot("rungate-bot", human(), access.fn, writer);
    expect(calls[0]).toEqual({ op: "collaborator", slug: "o/n", login: "rungate-bot" });
    expect(access.count()).toBe(2); // before the write, and the read-back
    expect(outcomes[0]).toMatchObject({ key: "bot-repo", status: "changed" });
  });

  test("a login that already has write access is left alone: no write, one read, unchanged", async () => {
    const { writer, calls } = recorder();
    const access = accessSeq(read("admin"));
    const { outcomes } = await applyBot("rungate-bot", human(), access.fn, writer);
    expect(calls.filter(c => c.op === "collaborator")).toEqual([]);
    expect(access.count()).toBe(1);
    expect(outcomes[0]).toMatchObject({ key: "bot-repo", status: "unchanged" });
  });

  test("a write GitHub accepts but the read-back does not show is UNMEASURED (an invitation waits), never changed", async () => {
    const { writer, calls } = recorder();
    const access = accessSeq(read("none"), read("none"));
    const { outcomes } = await applyBot("rungate-bot", human(), access.fn, writer);
    expect(calls.some(c => c.op === "collaborator")).toBe(true);
    expect(outcomes[0]).toMatchObject({ key: "bot-repo", status: "UNMEASURED" });
    expect(outcomes[0]!.detail).toContain("none afterwards");
  });

  test("a login whose access cannot be read is UNMEASURED with why, and nothing is written for it", async () => {
    const { writer, calls } = recorder();
    const access = accessSeq(unmeasured("gh api … exited 1 — b is not a user (HTTP 404)"));
    const { outcomes } = await applyBot("b", human(), access.fn, writer);
    expect(calls.filter(c => c.op === "collaborator")).toEqual([]);
    expect(outcomes[0]).toMatchObject({ key: "bot-repo", status: "UNMEASURED" });
    expect(outcomes[0]!.detail).toContain("b is not a user");
  });

  test("a read-back that fails after a write is UNMEASURED with the write named as done before it", async () => {
    const { writer } = recorder();
    const access = accessSeq(read("none"), unmeasured("gh could not run"));
    const { outcomes } = await applyBot("b", human(), access.fn, writer);
    expect(outcomes[0]).toMatchObject({ status: "UNMEASURED" });
    expect(outcomes[0]!.detail).toContain("gh could not run");
    expect(outcomes[0]!.detail).toContain("added b");
  });

  test("a refused PUT is UNMEASURED with GitHub's status and words; no status is 'could not write'", async () => {
    const refused = await applyBot("b", human(), accessSeq(read("none")).fn, recorder({ refuse: { status: 403, message: "Must have admin rights to Repository." } }).writer);
    expect(refused.outcomes[0]).toMatchObject({ key: "bot-repo", status: "UNMEASURED" });
    expect(refused.outcomes[0]!.detail).toContain("HTTP 403");
    expect(refused.outcomes[0]!.detail).toContain("Must have admin rights");
    const none = await applyBot("b", human(), accessSeq(read("none")).fn, recorder({ refuse: { message: "no GitHub credential found" } }).writer);
    expect(none.outcomes[0]!.detail).toContain("could not write");
    expect(none.outcomes[0]!.detail).not.toContain("GitHub refused");
  });

  test("an origin with no GitHub repository, or one that cannot be read, is UNMEASURED for both halves and nothing is written", async () => {
    const { writer, calls } = recorder();
    const a = await applyBot("b", human({ slug: read(null) }), accessSeq(read("write")).fn, writer);
    const b = await applyBot("b", human({ slug: unmeasured("no origin") }), accessSeq(read("write")).fn, writer);
    expect(calls).toEqual([]);
    expect(a.outcomes.map(o => o.status)).toEqual(["UNMEASURED", "UNMEASURED"]);
    expect(b.outcomes[0]!.detail).toContain("no origin");
  });
});

describe("SC-2843: --bot writes the board half and reads it back from GitHub's response", () => {
  test("the login is granted on board.id, and its presence in the response is the read-back", async () => {
    const { writer, calls } = recorder({ boardLogins: ["someone", "Rungate-Bot"] });
    const { outcomes, board } = await applyBot("rungate-bot", human(), accessSeq(read("write")).fn, writer);
    expect(calls).toContainEqual({ op: "board", project: "PVT_abc", login: "rungate-bot" });
    expect(outcomes[1]).toMatchObject({ key: "bot-board", status: "granted" });
    expect(board).toEqual(read(true));
  });

  test("a response that does not list the login is UNMEASURED, never granted", async () => {
    const { writer } = recorder({ boardLogins: ["someone"] });
    const { outcomes, board } = await applyBot("rungate-bot", human(), accessSeq(read("write")).fn, writer);
    expect(outcomes[1]).toMatchObject({ key: "bot-board", status: "UNMEASURED" });
    expect(outcomes[1]!.detail).toContain("someone");
    expect(board.kind).toBe("UNMEASURED");
  });

  test("no board.id is UNMEASURED with why and no board write; the repository half still ran", async () => {
    const { writer, calls } = recorder();
    const { outcomes } = await applyBot("b", human({ boardId: read(null) }), accessSeq(read("write")).fn, writer);
    expect(calls.filter(c => c.op === "board")).toEqual([]);
    expect(outcomes[0]).toMatchObject({ status: "unchanged" });
    expect(outcomes[1]).toMatchObject({ key: "bot-board", status: "UNMEASURED" });
    expect(outcomes[1]!.detail).toContain("board.id is not set");
  });

  test("a refused board write is UNMEASURED with GitHub's status; the repository half keeps its own outcome", async () => {
    const { writer } = recorder({ refuse: { status: 403, message: "Resource not accessible by personal access token" } });
    const { outcomes } = await applyBot("b", human(), accessSeq(read("write")).fn, writer);
    expect(outcomes[0]).toMatchObject({ status: "unchanged" });
    expect(outcomes[1]).toMatchObject({ status: "UNMEASURED" });
    expect(outcomes[1]!.detail).toContain("HTTP 403");
  });

  test("a board write is not tried when the repository half did not end at write access", async () => {
    const { writer, calls } = recorder({ refuse: { status: 403, message: "no" } });
    const { outcomes } = await applyBot("b", human(), accessSeq(read("none"), read("none")).fn, writer);
    expect(outcomes[0]!.status).toBe("UNMEASURED");
    expect(calls.filter(c => c.op === "board")).toEqual([]);
    expect(outcomes[1]).toMatchObject({ status: "UNMEASURED" });
    expect(outcomes[1]!.detail).toContain("repository");
  });
});

describe("SC-2843: the report and the setup table's states", () => {
  test("one line per half, naming the flag, the status and why", () => {
    expect(botReport([
      { key: "bot-repo", status: "changed", detail: "added b" },
      { key: "bot-board", status: "UNMEASURED", detail: "HTTP 403" },
    ])).toEqual(["--bot: repository — changed: added b", "--bot: board — UNMEASURED: HTTP 403"]);
  });

  test("the table's repository half is MET at write access, OWED with the one command below it, UNMEASURED when unread", () => {
    expect(botRepoState("o/n", "b", read("write")).kind).toBe("MET");
    expect(botRepoState("o/n", "b", read("none"))).toEqual({
      kind: "OWED",
      command: "gh api -X PUT repos/o/n/collaborators/b -f permission=push",
    });
    expect(botRepoState("o/n", "b", unmeasured("gh could not run")).kind).toBe("UNMEASURED");
  });

  test("the table's board half is MET only from a write this run made; a read-only table says it cannot read it", () => {
    expect(botBoardState(read(true), "b").kind).toBe("MET");
    const s = botBoardState(unmeasured("x"), "b");
    expect(s.kind).toBe("UNMEASURED");
  });
});

describe("SC-2843: the setup table's step 4 reads the bot", () => {
  const { SETUP_STEPS } = require("../lib/scaffold/setup-steps") as typeof import("../lib/scaffold/setup-steps");
  const step = SETUP_STEPS.find(s => s.key === "bot")!;
  const ctx = (bot: unknown) => ({ human: human(), bot }) as never;

  test("step 4 is MET only when both halves are", () => {
    const met = step.read(ctx({ login: "b", repo: read("write"), board: read(true) }));
    expect(met.kind).toBe("MET");
  });

  test("step 4 is OWED when the repository half is owed, and UNMEASURED, never MET, when only the board half is unread", () => {
    expect(step.read(ctx({ login: "b", repo: read("none"), board: read(true) })).kind).toBe("OWED");
    const s = step.read(ctx({ login: "b", repo: read("write"), board: unmeasured("a read-only table cannot") }));
    expect(s.kind).toBe("UNMEASURED");
    expect((s as { why: string }).why).toContain("board");
  });
});

describe("SC-2843: the Octokit helpers (SC-893: no gh subprocess in lib)", () => {
  function fakeClient(graphql: (q: string, v?: Record<string, unknown>) => Promise<any>) {
    const calls: [string, unknown][] = [];
    const client = {
      rest: { repos: { addCollaborator: async (p: unknown) => (calls.push(["addCollaborator", p]), { data: {} }) } },
      graphql: async (q: string, v?: Record<string, unknown>) => (calls.push(["graphql", { q, v }]), graphql(q, v)),
    } as unknown as GitHubClient;
    return { client, calls };
  }

  test("addRepoCollaborator PUTs push permission for the login on the owner and repo", async () => {
    const { client, calls } = fakeClient(async () => ({}));
    await addRepoCollaborator(client, "o/n", "b");
    expect(calls[0]).toEqual(["addCollaborator", { owner: "o", repo: "n", username: "b", permission: "push" }]);
  });

  test("grantBoardWriter resolves the user id, asks for the WRITER role on the project, and returns the listed logins", async () => {
    const { client, calls } = fakeClient(async (q) =>
      q.includes("updateProjectV2Collaborators")
        ? { updateProjectV2Collaborators: { collaborators: { totalCount: 2, nodes: [{ login: "a" }, { slug: "team" }, { login: "b" }] } } }
        : { user: { id: "U_1" } });
    const r = await grantBoardWriter(client, "PVT_abc", "b");
    expect(r).toEqual({ logins: ["a", "b"], total: 2 });
    const mutation = calls.find(c => (c[1] as any).q?.includes("updateProjectV2Collaborators"))![1] as any;
    expect(mutation.q).toContain("WRITER");
    expect(mutation.v).toMatchObject({ project: "PVT_abc", user: "U_1" });
  });

  test("grantBoardWriter throws, writing nothing, when GitHub has no such user", async () => {
    const { client, calls } = fakeClient(async () => ({ user: null }));
    await expect(grantBoardWriter(client, "PVT_abc", "nobody")).rejects.toThrow("nobody");
    expect(calls.filter(c => (c[1] as any).q?.includes("updateProjectV2Collaborators"))).toEqual([]);
  });

  test("the bot module spawns no gh subprocess of its own", async () => {
    const src = await Bun.file(new URL("../lib/scaffold/setup-bot.ts", import.meta.url)).text();
    expect(src).not.toMatch(/spawnSync|spawn\(|execSync|child_process/);
  });
});

/**
 * #4099: `--setup` reads `gh auth status` through LIVE_SETUP_PROBES, so a CLI case
 * run on the live environment reads the machine's logins (and costs REST calls on
 * every run). The cases below run the CLI with a `gh` first on PATH that logs each
 * call and exits 1, an empty GH_CONFIG_DIR and no token: no case reaches a real gh.
 */
async function fakeGhEnv(): Promise<{ env: NodeJS.ProcessEnv; calls: () => string[] }> {
  const { mkdtempSync, writeFileSync, chmodSync, existsSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, delimiter } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  const log = join(dir, "gh-calls.log");
  const bin = join(dir, "bin");
  const config = join(dir, "gh-config");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(bin);
  mkdirSync(config);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${log}"\nexit 1\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, GH_CONFIG_DIR: config };
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) delete env[key];
  return { env, calls: () => (existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter(Boolean) : []) };
}

describe("SC-2843: the CLI", () => {
  test("#4099: --setup reaches the fake gh, not a real one: its log holds the `auth status` read", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawnSync } = await import("node:child_process");
    const fake = await fakeGhEnv();
    const root = mkdtempSync(join(tmpdir(), "setup-bot-cli-fake-"));
    const script = new URL("../scripts/scaffold-project.ts", import.meta.url).pathname;
    spawnSync("bun", [script, "--setup", root], { encoding: "utf-8", timeout: 60_000, env: fake.env });
    // Fails when the fake is not first on PATH: the call went to the real gh and the log is empty.
    expect(fake.calls()).toContain("auth status");
  }, 120_000);

  test("--bot on a tree with no GitHub repository prints both halves UNMEASURED and exits 1; no flag prints no --bot line", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawnSync: liveSpawn } = await import("node:child_process");
    const fake = await fakeGhEnv();
    // Every spawn here runs with the fake gh environment (#4099), never the machine's logins.
    const spawnSync = ((cmd: string, args: string[], opts: Record<string, unknown>) => liveSpawn(cmd, args, { ...opts, env: fake.env })) as typeof liveSpawn;
    const root = mkdtempSync(join(tmpdir(), "setup-bot-cli-"));
    const script = new URL("../scripts/scaffold-project.ts", import.meta.url).pathname;
    // The flag comes before the path: the login's value must not be taken for the project path.
    const r = spawnSync("bun", [script, "--bot", "ci-bot", "--fix", root], { encoding: "utf-8", timeout: 60_000 });
    expect(r.stdout).toContain("--bot: repository — UNMEASURED");
    expect(r.stdout).toContain("--bot: board — UNMEASURED");
    expect(r.status).toBe(1);
    const plain = spawnSync("bun", [script, root], { encoding: "utf-8", timeout: 60_000 });
    expect(plain.stdout).not.toContain("--bot:");
    // A bare --setup in an audit (no --fix) is a read: it must not reach the bot writer. Passing `fix` for `!fix` would print --bot lines here.
    const audit = spawnSync("bun", [script, "--setup", root], { encoding: "utf-8", timeout: 60_000 });
    expect(audit.stdout).toContain("Setup:");
    expect(audit.stdout).not.toContain("--bot:");
    // --setup with --fix is the ask, but the login comes from board.pipelineAccount (#5150): unset, it is UNMEASURED naming the key and no login is tried.
    const fixed = spawnSync("bun", [script, "--setup", "--fix", root], { encoding: "utf-8", timeout: 60_000 });
    expect(fixed.stdout).toContain("--bot: UNMEASURED");
    expect(fixed.stdout).toContain("board.pipelineAccount");
    expect(fixed.stdout).not.toContain("--bot: repository");
    // Set, the same ask tries that login: with no repository both halves say UNMEASURED.
    const cfgPath = join(root, ".claude", "rungate", "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
    writeFileSync(cfgPath, JSON.stringify({ ...cfg, board: { ...(cfg.board ?? {}), pipelineAccount: "lane-pipeline-bot" } }));
    const named = spawnSync("bun", [script, "--setup", "--fix", root], { encoding: "utf-8", timeout: 60_000 });
    expect(named.stdout).toContain("--bot: repository — UNMEASURED");
    // A malformed login is refused, named, and exits 1; it is never taken for the project path.
    const bad = spawnSync("bun", [script, "--bot", "bad_login", "--fix", root], { encoding: "utf-8", timeout: 60_000 });
    expect(bad.stdout).toContain("--bot: --bot \"bad_login\" is not a GitHub login");
    expect(bad.status).toBe(1);
  }, 120_000);
});

describe("SC-2843: the live writer asks for the token that fits each write", () => {
  test("the collaborator PUT takes the repository-purpose client and the board mutation the board-purpose one", async () => {
    const asked: string[] = [];
    const client = {
      rest: { repos: { addCollaborator: async () => ({ data: {} }) } },
      graphql: async (q: string) =>
        q.includes("updateProjectV2Collaborators")
          ? { updateProjectV2Collaborators: { collaborators: { totalCount: 1, nodes: [{ login: "b" }] } } }
          : { user: { id: "U1" } },
    } as unknown as GitHubClient;
    const w = liveBotWriter(purpose => (asked.push(purpose), client));
    await w.addCollaborator("o/n", "b");
    await w.grantBoardWriter("PVT_1", "b");
    expect(asked).toEqual(["repo", "board"]);
  });
});

describe("#5129: --setup --fix grants the lane account after the board step makes the board", () => {
  const LANE = "lane-pipeline-bot"; // not the fleet's login: the grant must follow the config, never a literal
  const sequence = async (boardWrites: boolean, access = read("write"), extra: Record<string, unknown> = { board: { pipelineAccount: LANE } }) => {
    const d = mkdtempSync(join(tmpdir(), "rg-setup-bot-5129-"));
    mkdirSync(join(d, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(d, ".claude", "rungate", "config.json"), JSON.stringify({ project: "w", ...extra }));
    const probes: HumanStepProbes = {
      ...LIVE_PROBES, // boardId is the live reader of the config this test's board step writes
      slug: () => read("o/n"),
      secret: async () => read(true),
      variable: async () => read("true"),
      protection: async () => ({ branch: "main", contexts: [], statusChecks: "required-checks" }) as any,
    };
    const { writer, calls } = recorder();
    const order: string[] = [];
    try {
      const out = await applySetupAndBoard(d, [d, "--setup"], false, {
        emit: () => {},
        boardStep: async () => {
          order.push("board");
          if (boardWrites) writeBoardConfig(d, { id: "PVT_new", fields: { Status: "f1", Criteria: "f2" } });
          return 0;
        },
        botWriter: { ...writer, grantBoardWriter: async (p, l) => (order.push("grant"), writer.grantBoardWriter(p, l)) },
        access: () => access,
        human: probes,
        probes: { human: probes, run: () => ({ status: 1, stdout: "", stderr: "no gh in this test" }), secretNames: async () => read([]), trust: () => unmeasured("no record in this test") },
        writer: { patchRepo: async () => {}, setVariable: async () => {}, getProtection: async () => ({}), putProtection: async () => {}, addRequiredChecks: async () => {} },
      });
      return { out, calls, order };
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  };

  test("a fresh consumer with no board.id: the board step runs first, then one grant for the new board id, read back", async () => {
    const { out, calls, order } = await sequence(true);
    expect(order).toEqual(["board", "grant"]);
    expect(calls).toEqual([{ op: "board", project: "PVT_new", login: LANE }]);
    expect(out.boardExit).toBe(0);
    expect(out.bot.board).toEqual(read(true));
  });

  test("when the board step writes no board.id, the grant stops UNMEASURED and asks GitHub for nothing", async () => {
    const { out, calls } = await sequence(false);
    expect(calls).toEqual([]);
    expect(out.bot.board).toEqual(unmeasured(expect.stringContaining("board.id is not set") as unknown as string));
    expect(out.unmeasured).toBeGreaterThan((await sequence(true)).out.unmeasured);
  });

  test("a corrupt board.pipelineAccount is not read as missing: no grant to any default, and why is named", async () => {
    const { out, calls } = await sequence(true, read("write"), { board: { pipelineAccount: 42 } });
    expect(calls).toEqual([]);
    expect(out.bot.login).toBe("(no login)");
    expect(out.bot.problem).toContain("board.pipelineAccount");
    // #5150 review: a corrupt key counts as UNMEASURED exactly as the unset key does, so the scaffold cannot exit 0 over a table that says UNMEASURED.
    expect(out.unmeasured).toBeGreaterThan((await sequence(true)).out.unmeasured);
  });

  test("#5150: board.pipelineAccount unset: UNMEASURED naming the key, no grant, and no fleet login substituted", async () => {
    const { out, calls } = await sequence(true, read("write"), {});
    expect(calls).toEqual([]);
    expect(out.bot.login).not.toBe("rungate-bot");
    expect(out.bot.problem).toContain("board.pipelineAccount");
    expect(out.unmeasured).toBeGreaterThan((await sequence(true)).out.unmeasured);
  });
});
