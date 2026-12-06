/**
 * Covers SC-2848 (SPEC-TO-BOARD-PIPELINE-SPEC.md), ADR-047 step 10.
 *
 * Setup prints, for each machine that runs a lane, the one command that gives
 * Claude Code trust for the repository folder, and reads trust on the machine
 * it runs on from Claude Code's own record of accepted folders. A machine it
 * cannot read is printed UNMEASURED with its reason, and trust on any other
 * machine is never reported as done.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { SETUP_STEPS, evaluateSteps, setupReport, type SetupContext, type SetupStep } from "../lib/scaffold/setup-steps";
import { claudeRecordPath, readTrust, trustCommand, trustState } from "../lib/scaffold/setup-trust";

const scratch: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "setup-trust-")));
  scratch.push(d);
  return d;
}
afterEach(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

/** A home with Claude Code's record holding `projects`, and a repository folder inside it. */
function machine(projects: unknown, raw?: string): { home: string; repo: string } {
  const home = tmp();
  const repo = join(home, "work", "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(home, ".claude.json"), raw ?? JSON.stringify({ numStartups: 3, projects }));
  return { home, repo };
}

describe("SC-2848: this machine's trust is read from Claude Code's record of accepted folders", () => {
  test("the folder recorded as accepted is read as trusted, naming the folder and the file", () => {
    const { home, repo } = machine({});
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
    const r = readTrust(repo, home, {});
    expect(r).toEqual({ kind: "READ", value: { file: join(home, ".claude.json"), acceptedAt: repo, configDir: null } });
  });

  test("a folder recorded with the dialog NOT accepted is read as not trusted", () => {
    const { home, repo } = machine({});
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: false } } }));
    expect(readTrust(repo, home, {})).toEqual({ kind: "READ", value: { file: join(home, ".claude.json"), acceptedAt: null, configDir: null } });
  });

  test("only the literal true counts: the string \"true\" and 1 are not acceptance", () => {
    const { home, repo } = machine({});
    for (const v of ["true", 1]) {
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: v } } }));
      expect((readTrust(repo, home, {}) as { value: { acceptedAt: string | null } }).value.acceptedAt).toBeNull();
    }
  });

  test("a folder that is not in the record is not trusted, and a sibling's acceptance does not carry over", () => {
    const { home, repo } = machine({});
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [`${repo}-other`]: { hasTrustDialogAccepted: true } } }));
    expect((readTrust(repo, home, {}) as { value: { acceptedAt: string | null } }).value.acceptedAt).toBeNull();
  });

  test("a parent folder Claude Code trusts covers the repository folder", () => {
    const { home, repo } = machine({});
    const parent = join(home, "work");
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [parent]: { hasTrustDialogAccepted: true } } }));
    expect((readTrust(repo, home, {}) as { value: { acceptedAt: string | null } }).value.acceptedAt).toBe(parent);
  });

  test("CLAUDE_CONFIG_DIR moves the record, and the home's own record is then not the one read", () => {
    const { home, repo } = machine({ [tmp()]: { hasTrustDialogAccepted: true } });
    const cfg = tmp();
    writeFileSync(join(cfg, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
    expect(claudeRecordPath(home, { CLAUDE_CONFIG_DIR: cfg })).toBe(join(cfg, ".claude.json"));
    expect((readTrust(repo, home, { CLAUDE_CONFIG_DIR: cfg }) as { value: { acceptedAt: string | null } }).value.acceptedAt).toBe(repo);
    expect((readTrust(repo, home, {}) as { value: { acceptedAt: string | null } }).value.acceptedAt).toBeNull();
  });
});

describe("SC-2848: a record that cannot be read is UNMEASURED with its reason, never 'not trusted'", () => {
  test("no record file", () => {
    const home = tmp();
    const r = readTrust(join(home, "repo"), home, {});
    expect(r.kind).toBe("UNMEASURED");
    expect((r as { why: string }).why).toContain(join(home, ".claude.json"));
  });

  test("a record that is not JSON, not an object, or has a non-object projects", () => {
    for (const raw of ["{ not json", "[]", JSON.stringify({ projects: [] }), JSON.stringify({ projects: "x" })]) {
      const { home, repo } = machine(undefined, raw);
      const r = readTrust(repo, home, {});
      expect(r.kind).toBe("UNMEASURED");
      expect((r as { why: string }).why.length).toBeGreaterThan(10);
    }
  });
});

describe("SC-2848: the step's state, and what is printed per machine", () => {
  const root = "/work/my repo";
  const file = "/home/p/.claude.json";

  test("not trusted here: OWED with the one command, which runs in the repository folder and starts claude", () => {
    const s = trustState({ kind: "READ", value: { file, acceptedAt: null, configDir: null } }, root);
    expect(s.kind).toBe("OWED");
    expect(trustCommand(root)).toBe(`cd '/work/my repo' && claude   # answer yes to "trust this folder", then exit`);
    expect((s as { command: string }).command).toContain(trustCommand(root));
  });

  test("trusted here: MET for this machine only, and the command is still printed for every other machine, unread", () => {
    const s = trustState({ kind: "READ", value: { file, acceptedAt: root, configDir: null } }, root);
    expect(s.kind).toBe("MET");
    const detail = (s as { detail: string }).detail;
    expect(detail).toContain(`this machine trusts ${root}`);
    expect(detail).toContain("no other machine was read");
    expect(detail).toContain(trustCommand(root));
  });

  test("a machine it cannot read: UNMEASURED with the reason and the command, never MET", () => {
    const s = trustState({ kind: "UNMEASURED", why: "record missing" }, root);
    expect(s.kind).toBe("UNMEASURED");
    expect((s as { why: string }).why).toContain("record missing");
    expect((s as { why: string }).why).toContain(trustCommand(root));
  });

  test("an UNMEASURED record under a non-default CLAUDE_CONFIG_DIR prints the command under it", () => {
    const s = trustState({ kind: "UNMEASURED", why: "record missing" }, root, "/cfg");
    expect((s as { why: string }).why).toContain(trustCommand(root, "/cfg"));
    expect((s as { why: string }).why).toContain("CLAUDE_CONFIG_DIR='/cfg' claude");
  });

  test("a path with a single quote is quoted so the printed command runs where it says", () => {
    expect(trustCommand("/work/o'brien")).toContain(`cd '/work/o'\\''brien' && claude`);
  });

  test("the table's trust row (step 10) reads through this module, and the report prints its line", () => {
    const row = SETUP_STEPS.find(s => s.key === "trust")!;
    expect(row.n).toBe(10);
    const base = { root, trust: { kind: "READ", value: { file, acceptedAt: null, configDir: null } } } as unknown as SetupContext;
    const lines = setupReport(evaluateSteps(base, [row]));
    expect(lines[0]).toContain("[10]");
    expect(lines[0]).toContain("OWED");
    expect(lines[0]).toContain(trustCommand(root));
    expect(lines.at(-1)).toContain("SETUP: not done");

    const met = { ...base, trust: { kind: "READ", value: { file, acceptedAt: root, configDir: null } } } as unknown as SetupContext;
    const metLines = setupReport(evaluateSteps(met, [row]));
    expect(metLines[0]).toContain("MET");
    expect(metLines[0]).toContain("no other machine was read");
  });

  test("with this machine trusted and every other step MET, the closing line still says other machines were not read", () => {
    const row = SETUP_STEPS.find(s => s.key === "trust")!;
    const met = { root, trust: { kind: "READ", value: { file, acceptedAt: root, configDir: null } } } as unknown as SetupContext;
    const others: SetupStep[] = [{ n: null, key: "other", who: "agent", flag: "--x", title: "other", read: () => ({ kind: "MET", detail: "ok" }) }];
    const last = setupReport(evaluateSteps(met, [...others, row])).at(-1)!;
    expect(last).toContain("SETUP: nothing owed");
    expect(last).toContain("not read: trust: Claude Code trust on every other machine that runs a lane");
    // and a step that is MET with nothing unread leaves the closing line bare
    expect(setupReport(evaluateSteps(met, others)).at(-1)).toBe("SETUP: nothing owed");
  });
});

describe("SC-2848: paths and the record's location", () => {
  test("a repository reached through a symlink is trusted when Claude Code recorded the real path, and the reverse", () => {
    const { home, repo } = machine({});
    const link = join(home, "link");
    symlinkSync(repo, link);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
    expect((readTrust(link, home, {}) as { value: { acceptedAt: string | null } }).value.acceptedAt).toBe(repo);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [link]: { hasTrustDialogAccepted: true } } }));
    expect((readTrust(link, home, {}) as { value: { acceptedAt: string | null } }).value.acceptedAt).toBe(link);
  });

  test("when CLAUDE_CONFIG_DIR moved the record, the printed command runs claude under it", () => {
    const { home, repo } = machine({});
    const cfg = tmp();
    writeFileSync(join(cfg, ".claude.json"), JSON.stringify({ projects: {} }));
    const s = trustState(readTrust(repo, home, { CLAUDE_CONFIG_DIR: cfg }), repo);
    expect(s.kind).toBe("OWED");
    expect((s as { command: string }).command).toContain(`&& CLAUDE_CONFIG_DIR='${cfg}' claude`);
    const plain = trustState(readTrust(repo, home, {}), repo);
    expect((plain as { why?: string; command?: string }).command ?? "").not.toContain("CLAUDE_CONFIG_DIR");
  });

  test("a record with no projects key is read as nothing accepted (OWED), a choice pinned here on purpose", () => {
    const { home, repo } = machine(undefined, JSON.stringify({ numStartups: 1 }));
    expect(trustState(readTrust(repo, home, {}), repo).kind).toBe("OWED");
  });
});
