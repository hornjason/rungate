/**
 * Covers SC-2842 (SPEC-TO-BOARD-PIPELINE-SPEC.md), ADR-047, #3899.
 *
 * `rungate scaffold --setup` runs every consumer-setup step as one table and
 * ends on one closing line. `SETUP: nothing owed` only when every step that
 * can be read was read, none is owed and none is UNMEASURED; an attested step
 * (Renovate) is printed beside it as acknowledged, not read; a step it could
 * not read is UNMEASURED and never counted as done; the owner, bot and Claude
 * billing logins are read from each CLI's own status.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { humanSteps, planProtection, type HumanStepProbes, type HumanStepReadings, type Run } from "../lib/scaffold/human-steps";
import { closureText } from "./helpers/ai-review-scaffold-modules";
import {
  NOTHING_OWED,
  SETUP_STEPS,
  acknowledgeCommand,
  parseSetupFlags,
  evaluateSteps,
  loginsState,
  applySetupFlags,
  publishingState,
  readAcknowledgements,
  readClaudeLogin,
  readGhLogins,
  readPublishingWorkflows,
  readSetup,
  recordAcknowledgement,
  setupReport,
  type LoginReadings,
  type SetupContext,
  type SetupStep,
  type StepState,
} from "../lib/scaffold/setup-steps";
import { useNoGhLogin } from "./helpers/no-gh-login";

useNoGhLogin();

const ROOT = join(import.meta.dir, "..");
const read = <T>(value: T) => ({ kind: "READ", value }) as const;
const unmeasured = (why: string) => ({ kind: "UNMEASURED", why }) as const;

const scratch: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "setup-steps-"));
  scratch.push(d);
  return d;
}
afterEach(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

const allSet: HumanStepReadings = {
  slug: read("o/n"),
  boardId: read("PVT_kwDOtest"),
  secretPresent: read(true),
  requireClosingRef: read("true"),
  protection: read({ branch: "main", contexts: ["closing-references"], statusChecks: "required-checks" }),
  processChecks: ["closing-references"],
  unreadableWorkflows: [],
};
const goodLogins: LoginReadings = {
  gh: read({ accounts: ["owner-person", "rungate-bot"], active: "owner-person" }),
  bot: read("rungate-bot"),
  claude: read({ loggedIn: true, provider: "firstParty" }),
};
const ctx = (over: Partial<SetupContext> = {}): SetupContext => ({
  root: "/nowhere",
  human: allSet,
  acknowledgements: read({}),
  logins: goodLogins,
  publishing: read({ publishers: [], secrets: read([]), workflowText: "", slug: "o/n" }),
  repoSettings: read({ autoMerge: true, deleteBranchOnMerge: true, updateBranch: true }),
  trust: read({ file: "/home/p/.claude.json", acceptedAt: "/nowhere", configDir: null }),
  boardBlock: read({ holdLabels: ["helm-hold"], engineSpec: "specs/X.md", milestonePrefix: "Phase", expediteLabel: "work-this-next", queueLabel: "engine" }),
  labels: read(["work-this-next", "helm-hold", "needs-criterion", "engine"]),
  bot: { login: "rungate-bot", repo: read("write"), board: unmeasured("a read-only table cannot") },
  upgrade: { workflow: read(false), secrets: read([]), slug: "o/n" },
  waiverActors: read(null),
  waiverSlug: "o/n",
  ...over,
});
const step = (key: string): SetupStep => SETUP_STEPS.find(s => s.key === key)!;
const stateOf = (key: string, c: SetupContext): StepState => step(key).read(c);

const fakeStep = (key: string, state: StepState): { step: SetupStep; state: StepState } => ({
  step: { n: null, key, who: "agent", flag: "--x", title: `title of ${key}`, read: () => state },
  state,
});
const MET: StepState = { kind: "MET", detail: "read and done" };

describe("SC-2842: the table is the one source of the steps", () => {
  test("every row of agent-workbench #622's list 1-12 is in the table exactly once, in order", () => {
    expect(SETUP_STEPS.filter(s => s.n !== null).map(s => s.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(new Set(SETUP_STEPS.map(s => s.key)).size).toBe(SETUP_STEPS.length);
  });

  test("the fleet's steps 13 and 14 are not in it (ADR-047 decision 6)", () => {
    expect(SETUP_STEPS.some(s => (s.n ?? 0) > 12)).toBe(false);
  });

  test("the report has exactly one line per step, the fleet boundary line, then one closing line, and the closing line is last", () => {
    const lines = setupReport(evaluateSteps(ctx()));
    expect(lines.length).toBe(SETUP_STEPS.length + 2);
    expect(lines.slice(0, -1).filter(l => l.startsWith("SETUP:"))).toEqual([]);
    expect(lines[lines.length - 1]!.startsWith("SETUP:")).toBe(true);
  });
});

describe("SC-2842: the closing line counts only what was read", () => {
  test("nothing owed only when every step is MET", () => {
    expect(setupReport([fakeStep("a", MET), fakeStep("b", MET)]).at(-1)).toBe(NOTHING_OWED);
  });

  test("an UNMEASURED step keeps the line from saying nothing owed, and is named with its reason", () => {
    const last = setupReport([fakeStep("a", MET), fakeStep("b", { kind: "UNMEASURED", why: "gh was not reachable" })]).at(-1)!;
    expect(last).not.toContain(NOTHING_OWED);
    expect(last).toContain("UNMEASURED");
    expect(last).toContain("gh was not reachable");
  });

  test("an OWED step is named with its exact command", () => {
    const cmd = "gh variable set RUNGATE_REQUIRE_CLOSING_REF -R o/n --body true";
    const last = setupReport([fakeStep("a", MET), fakeStep("b", { kind: "OWED", command: cmd })]).at(-1)!;
    expect(last).not.toContain(NOTHING_OWED);
    expect(last).toContain(cmd);
  });

  test("a report of no rows is never nothing owed", () => {
    expect(setupReport([]).at(-1)).not.toContain(NOTHING_OWED);
  });

  test("an acknowledged step is printed as acknowledged, not read, beside the closing line, and is not a MET one", () => {
    const rows = [fakeStep("a", MET), fakeStep("renovate", { kind: "ACKNOWLEDGED", note: "recorded by someone" })];
    const lines = setupReport(rows);
    expect(lines[1]).toContain("ACKNOWLEDGED, not read");
    expect(lines[1]).not.toContain("MET");
    expect(lines.at(-1)).toBe(`${NOTHING_OWED} (acknowledged, not read: renovate)`);
  });

  test("a step whose reading throws is UNMEASURED with the error, not skipped and not done", () => {
    const boom: SetupStep = { n: null, key: "boom", who: "agent", flag: "--x", title: "boom", read: () => { throw new Error("it broke"); } };
    const rows = evaluateSteps(ctx(), [boom]);
    expect(rows[0]!.state).toEqual({ kind: "UNMEASURED", why: "its reading threw: it broke" });
    expect(setupReport(rows).at(-1)).not.toContain(NOTHING_OWED);
  });

  test("with today's table the line does not say nothing owed: the steps with no reading yet are UNMEASURED, not MET", () => {
    const rows = evaluateSteps(ctx({ acknowledgements: read({ renovate: { by: "p", at: "2026-12-06T00:00:00.000Z" } }) }));
    const pendingKeys = rows.filter(r => r.state.kind === "UNMEASURED").map(r => r.step.key);
    expect(pendingKeys).toEqual(expect.arrayContaining(["bot", "ai-review", "ai-review-credential"]));
    expect(pendingKeys).not.toContain("labels");
    expect(pendingKeys).not.toContain("trust");
    expect(setupReport(rows).at(-1)).not.toContain(NOTHING_OWED);
  });
});

describe("SC-2849: the fleet half is named as the fleet manager's and read by nothing here", () => {
  const FLEET_TERMS = ["lanes", "machines", "parity", "workers", "Ready depth", "reference checkouts"];
  const fleetLine = (lines: string[]) => lines.filter(l => l.startsWith("FLEET:"));

  test("the report prints exactly one line naming the fleet half and its owner, ahead of the closing line", () => {
    for (const rows of [[fakeStep("a", MET)], [fakeStep("a", { kind: "OWED", command: "do x" })], []]) {
      const lines = setupReport(rows);
      expect(fleetLine(lines).length).toBe(1);
      expect(lines.indexOf(fleetLine(lines)[0]!)).toBe(lines.length - 2);
      expect(fleetLine(lines)[0]).toContain("fleet manager");
      for (const term of FLEET_TERMS) expect(fleetLine(lines)[0]).toContain(term);
    }
  });

  test("the line claims nothing: no MET, OWED or UNMEASURED, and it never moves the closing line", () => {
    const line = fleetLine(setupReport([fakeStep("a", MET)]))[0]!;
    expect(line).not.toMatch(/\b(MET|OWED|UNMEASURED|done|owed)\b/);
    expect(setupReport([fakeStep("a", MET)]).at(-1)).toBe(NOTHING_OWED);
    expect(setupReport([fakeStep("a", { kind: "OWED", command: "do x" })]).at(-1)).toContain("SETUP: not done");
  });

  test("no step in the table names the fleet half in its title or its printed line", () => {
    // The trust row (SC-2848) legitimately says "machine that runs a lane": it prints a per-machine
    // command and reads this machine only. It is the one row that may name them; every other row may not.
    const FLEET = /lanes?\b|machines|parity|workers?\b|Ready depth|reference checkout/i;
    const rowsAll = [evaluateSteps(ctx()), evaluateSteps(ctx({ human: { ...allSet, slug: unmeasured("no remote") } }))];
    for (const rows of rowsAll) {
      expect(rows.length).toBe(SETUP_STEPS.length);
      for (const { step: s } of rows.filter(r => r.step.key !== "trust")) expect(s.title).not.toMatch(FLEET);
      const printed = setupReport(rows).filter(l => !l.startsWith("FLEET:") && !l.startsWith("SETUP:") && !l.includes("Claude Code trust"));
      expect(printed.length).toBe(SETUP_STEPS.length - 1);
      for (const l of printed) expect(l).not.toMatch(FLEET);
    }
  });
});

describe("SC-2842: steps read from the readings the human-steps list already takes", () => {
  test("the variable not true is OWED with the command, true is MET", () => {
    const owed = stateOf("require-closing-ref", ctx({ human: { ...allSet, requireClosingRef: read(null) } }));
    expect(owed).toMatchObject({ kind: "OWED" });
    expect((owed as { command: string }).command).toContain("gh variable set RUNGATE_REQUIRE_CLOSING_REF -R o/n --body true");
    expect(stateOf("require-closing-ref", ctx()).kind).toBe("MET");
  });

  test("with no repository the GitHub-side steps are UNMEASURED with why, never MET", () => {
    const human = { ...allSet, slug: read(null) };
    for (const key of ["protect", "require-closing-ref", "board-token"]) {
      expect(stateOf(key, ctx({ human }))).toMatchObject({ kind: "UNMEASURED", why: expect.stringContaining("no GitHub repository") });
    }
  });

  test("#3900: step 2 is MET with all three merge settings on, OWED with one off, UNMEASURED when unread", () => {
    expect(stateOf("merge-settings", ctx()).kind).toBe("MET");
    expect(stateOf("merge-settings", ctx({ repoSettings: read({ autoMerge: false, deleteBranchOnMerge: true, updateBranch: true }) })).kind).toBe("OWED");
    expect(stateOf("merge-settings", ctx({ repoSettings: unmeasured("gh exited 1") }))).toEqual({ kind: "UNMEASURED", why: "gh exited 1" });
  });

  test("#3933: step 1 is OWED with the --protect command when a check or conversation resolution is missing, MET when both are in place, UNMEASURED when unread", () => {
    const prot = (v: Record<string, unknown>) => ({ ...allSet, protection: read({ branch: "main", contexts: ["closing-references"], statusChecks: "required-checks" as const, conversationResolution: true, ...v }) });
    expect(stateOf("protect", ctx({ human: prot({ contexts: [] }) }))).toMatchObject({ kind: "OWED", command: expect.stringContaining("bunx rungate scaffold . --protect") });
    expect(stateOf("protect", ctx({ human: prot({ conversationResolution: false }) }))).toMatchObject({ kind: "OWED", command: expect.stringContaining("conversation resolution") });
    expect(stateOf("protect", ctx({ human: prot({}) })).kind).toBe("MET");
    // not read is not met
    expect(stateOf("protect", ctx({ human: prot({ conversationResolution: null }) })).kind).toBe("UNMEASURED");
    expect(stateOf("protect", ctx({ human: { ...allSet, protection: unmeasured("HTTP 403") } }))).toMatchObject({ kind: "UNMEASURED", why: "HTTP 403" });
  });

  // SC-2844 (#3936): the setup row and the human-steps list print what `--protect`'s
  // plan says, and the writer's report reads the same plan (test/setup-repo-settings.test.ts),
  // so a branch state cannot be described one way and written another.
  test("#3936: the setup row and the human-steps list both carry the plan's text, for every branch state, with UNMEASURED beside OWED", () => {
    const prot = (v: Record<string, unknown>) => ({ ...allSet, protection: read({ branch: "main", contexts: ["closing-references"], statusChecks: "required-checks" as const, conversationResolution: true, ...v }) });
    const states: [string, HumanStepReadings][] = [
      ["unprotected", prot({ statusChecks: "unprotected", contexts: [], conversationResolution: false })],
      ["protected, no checks", prot({ statusChecks: "no-required-checks", contexts: [] })],
      ["a check missing", prot({ contexts: ["test"] })],
      ["resolution off", prot({ conversationResolution: false })],
      ["resolution unread beside a missing check", prot({ contexts: ["test"], conversationResolution: null })],
    ];
    for (const [name, h] of states) {
      const plan = planProtection(h);
      if (plan.kind !== "WRITE") throw new Error(`${name}: expected a WRITE plan`);
      const row = stateOf("protect", ctx({ human: h }));
      expect(row.kind, name).toBe("OWED");
      expect((row as { command: string }).command, name).toStartWith(`bunx rungate scaffold . --protect --fix   # ${plan.summary}`);
      expect(humanSteps(h)[0], name).toBe(`OWED: bunx rungate scaffold . --protect --fix   # ${plan.summary}`);
      if (plan.unknown !== undefined) {
        expect((row as { command: string }).command, name).toContain(`UNMEASURED: branch protection — ${plan.unknown}`);
        expect(humanSteps(h)[1], name).toBe(`UNMEASURED: branch protection — ${plan.unknown}`);
      }
    }
  });

  test("no board.id is OWED with the board-init command", () => {
    expect(stateOf("board", ctx({ human: { ...allSet, boardId: read(null) } }))).toMatchObject({ kind: "OWED", command: expect.stringContaining("board-init --write") });
  });

  test("no stored project token is OWED with gh secret set; a stored one is never MET (its value cannot be read)", () => {
    expect(stateOf("board-token", ctx({ human: { ...allSet, secretPresent: read(false) } })).kind).toBe("OWED");
    expect(stateOf("board-token", ctx()).kind).toBe("UNMEASURED");
  });
});

describe("SC-2842: the Renovate App is recorded once as acknowledged by the person who installed it", () => {
  test("not recorded: OWED with the link and the command that records it", () => {
    const s = stateOf("renovate", ctx());
    expect(s).toMatchObject({ kind: "OWED" });
    expect((s as { command: string }).command).toContain("https://github.com/apps/renovate");
    expect((s as { command: string }).command).toContain("--acknowledge renovate");
  });

  test("recorded: ACKNOWLEDGED naming who and when, never MET", () => {
    const s = stateOf("renovate", ctx({ acknowledgements: read({ renovate: { by: "jason", at: "2026-12-06T10:00:00.000Z" } }) }));
    expect(s).toEqual({ kind: "ACKNOWLEDGED", note: "the Renovate App, recorded by jason on 2026-12-06T10:00:00.000Z" });
  });

  test("an unreadable record is UNMEASURED, not 'not recorded'", () => {
    expect(stateOf("renovate", ctx({ acknowledgements: unmeasured("bad json") })).kind).toBe("UNMEASURED");
  });

  test("--acknowledge parsing: value form, = form, missing value, absent, and the value is not the project path", () => {
    expect(parseSetupFlags(["p", "--acknowledge", "renovate"])).toEqual({ setup: false, acknowledge: "renovate", valueAt: 2 });
    expect(parseSetupFlags(["p", "--acknowledge=renovate"])).toEqual({ setup: false, acknowledge: "renovate", valueAt: -1 });
    expect(parseSetupFlags(["p", "--acknowledge"]).acknowledge).toBeNull();
    expect(parseSetupFlags(["p", "--acknowledge", "--setup"]).acknowledge).toBeNull();
    expect(parseSetupFlags(["p", "--setup"])).toEqual({ setup: true, acknowledge: undefined, valueAt: -1 });
  });

  test("acknowledgeCommand: records under the active login; refuses a step nobody attests to and a missing login, writing nothing", () => {
    const root = tmp();
    const loggedIn: Run = () => ({ status: 0, stdout: "  ✓ Logged in to github.com account o-person (x)\n  - Active account: true\n" });
    const none: Run = () => ({ status: 1, stdout: "" });
    expect(acknowledgeCommand(root, "protect", loggedIn)).toMatchObject({ ok: false });
    expect(acknowledgeCommand(root, null, loggedIn)).toMatchObject({ ok: false });
    expect(acknowledgeCommand(root, "renovate", none)).toMatchObject({ ok: false });
    expect(readAcknowledgements(root)).toEqual({ kind: "READ", value: {} });
    expect(acknowledgeCommand(root, "renovate", loggedIn)).toMatchObject({ ok: true, message: expect.stringContaining("Recorded") });
    const rec = readAcknowledgements(root);
    expect(rec.kind === "READ" && rec.value.renovate?.by).toBe("o-person");
  });

  test("recording writes once; a second call by someone else changes nothing", () => {
    const root = tmp();
    const first = recordAcknowledgement(root, "renovate", "first-person", () => new Date("2026-12-06T10:00:00Z"));
    expect(first.status).toBe("recorded");
    const bytes = readFileSync(first.path, "utf-8");
    const second = recordAcknowledgement(root, "renovate", "second-person", () => new Date("2027-01-01T00:00:00Z"));
    expect(second.status).toBe("already-recorded");
    expect(readFileSync(first.path, "utf-8")).toBe(bytes);
    expect(readAcknowledgements(root)).toEqual(read({ renovate: { by: "first-person", at: "2026-12-06T10:00:00.000Z" } }));
  });

  test("a step that can be read is refused as an attestation, and a corrupt record is never overwritten", () => {
    const root = tmp();
    expect(() => recordAcknowledgement(root, "protect", "p", () => new Date())).toThrow(/is not a step a person attests to/);
    mkdirSync(join(root, ".claude"));
    writeFileSync(join(root, ".claude", "setup-acknowledgements.json"), "{not json");
    expect(() => recordAcknowledgement(root, "renovate", "p", () => new Date())).toThrow(/could not be read/);
    expect(readFileSync(join(root, ".claude", "setup-acknowledgements.json"), "utf-8")).toBe("{not json");
  });

  test("the CLI refuses a step it does not attest, and takes the project path whichever side the value falls", () => {
    const root = tmp();
    const r = spawnSync("bun", [join(ROOT, "scripts", "scaffold-project.ts"), "--acknowledge", "bogus", root, "--fix"], { encoding: "utf-8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("bogus is not a step a person attests to");
  });
});

describe("SC-2842: the owner, bot and Claude billing logins are read from each CLI's own status", () => {
  const ghStatus = [
    "github.com",
    "  ✓ Logged in to github.com account owner-person (keyring)",
    "  - Active account: true",
    "  ✓ Logged in to github.com account rungate-bot (hosts.yml)",
    "  - Active account: false",
  ].join("\n");
  const runner = (table: Record<string, { status: number | null; stdout: string; error?: Error }>): Run => (cmd, args) =>
    table[`${cmd} ${args.join(" ")}`] ?? { status: 127, stdout: "", error: new Error("not found") };

  test("gh auth status gives the accounts and the active one", () => {
    expect(readGhLogins(runner({ "gh auth status": { status: 0, stdout: ghStatus } }))).toEqual(read({ accounts: ["owner-person", "rungate-bot"], active: "owner-person" }));
  });

  test("gh missing, or no account listed, is UNMEASURED", () => {
    expect(readGhLogins(runner({})).kind).toBe("UNMEASURED");
    expect(readGhLogins(runner({ "gh auth status": { status: 1, stdout: "" } }))).toMatchObject({ kind: "UNMEASURED", why: expect.stringContaining("listed no account") });
  });

  test("claude auth status: logged in, logged out, and unreadable are three different readings", () => {
    const at = (stdout: string, status = 0) => readClaudeLogin(runner({ "claude auth status": { status, stdout } }));
    expect(at('{"loggedIn":true,"apiProvider":"vertex"}')).toEqual(read({ loggedIn: true, provider: "vertex" }));
    expect(at('{"loggedIn":false}')).toEqual(read({ loggedIn: false, provider: null }));
    expect(at("not json", 1).kind).toBe("UNMEASURED");
    expect(readClaudeLogin(runner({})).kind).toBe("UNMEASURED");
  });

  test("all three read and present: MET", () => {
    expect(loginsState(goodLogins).kind).toBe("MET");
  });

  test("the bot's login absent from gh is OWED; only the bot's login on the machine means the owner's is OWED", () => {
    const noBot = loginsState({ ...goodLogins, gh: read({ accounts: ["owner-person"], active: "owner-person" }) });
    expect(noBot).toMatchObject({ kind: "OWED", command: expect.stringContaining("as rungate-bot") });
    const onlyBot = loginsState({ ...goodLogins, gh: read({ accounts: ["rungate-bot"], active: "rungate-bot" }) });
    expect(onlyBot).toMatchObject({ kind: "OWED", command: expect.stringContaining("repository owner") });
  });

  test("Claude logged out is OWED; an unreadable CLI is UNMEASURED and never MET", () => {
    expect(loginsState({ ...goodLogins, claude: read({ loggedIn: false, provider: null }) }).kind).toBe("OWED");
    expect(loginsState({ ...goodLogins, claude: unmeasured("claude could not run") }).kind).toBe("UNMEASURED");
    expect(loginsState({ ...goodLogins, gh: unmeasured("gh could not run") }).kind).toBe("UNMEASURED");
    expect(loginsState({ ...goodLogins, bot: read(null) }).kind).toBe("UNMEASURED");
  });
});

describe("#3899 ask: the publishing row — OIDC or token, and an unused publish secret", () => {
  const OIDC = "permissions:\n  id-token: write\njobs:\n  p:\n    steps:\n      - run: npm publish\n";
  const TOKEN = "jobs:\n  p:\n    steps:\n      - run: npm publish\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n";
  const withWorkflows = (files: Record<string, string>): string => {
    const root = tmp();
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    for (const [f, t] of Object.entries(files)) writeFileSync(join(root, ".github", "workflows", f), t);
    return root;
  };
  const state = (files: Record<string, string>, secrets: string[]): StepState => {
    const w = readPublishingWorkflows(withWorkflows(files));
    if (w.kind === "UNMEASURED") throw new Error(w.why);
    return publishingState({ ...w.value, secrets: read(secrets), slug: "o/n" });
  };

  test("OIDC publishing and a stored NPM_TOKEN no workflow reads: OWED, naming the secret and saying delete it", () => {
    const s = state({ "release.yml": OIDC }, ["NPM_TOKEN", "RUNGATE_PROJECT_TOKEN"]);
    expect(s.kind).toBe("OWED");
    expect((s as { command: string }).command).toContain("unused publish secret NPM_TOKEN: delete it");
    expect((s as { command: string }).command).toContain("gh secret delete NPM_TOKEN -R o/n");
    expect((s as { command: string }).command).not.toContain("RUNGATE_PROJECT_TOKEN");
  });

  test("a workflow that reads the secret gives no such line", () => {
    expect(state({ "release.yml": OIDC, "other.yml": "env:\n  X: ${{ secrets.NPM_TOKEN }}\n" }, ["NPM_TOKEN"]).kind).toBe("MET");
  });

  test("publishing with a token (reads NODE_AUTH_TOKEN) is MET and the secret is in use", () => {
    expect(state({ "release.yml": TOKEN }, ["NPM_TOKEN"])).toMatchObject({ kind: "MET", detail: expect.stringContaining("token") });
  });

  test("a comment naming NODE_AUTH_TOKEN or secrets.NPM_TOKEN is not a read of it (release.yml's own header says both)", () => {
    const commented = `# no NODE_AUTH_TOKEN, and no \${{ secrets.NPM_TOKEN }} is read by this file.\n${OIDC}`;
    const s = state({ "release.yml": commented }, ["NPM_TOKEN"]);
    expect(s.kind).toBe("OWED");
    expect((s as { command: string }).command).toContain("unused publish secret NPM_TOKEN: delete it");
  });

  test("a read GitHub would match is a read: other case, the bracket form; a trailing comment is not one", () => {
    expect(state({ "release.yml": OIDC, "o.yml": "env:\n  X: ${{ secrets.npm_token }}\n" }, ["NPM_TOKEN"]).kind).toBe("MET");
    expect(state({ "release.yml": OIDC, "o.yml": "env:\n  X: ${{ secrets['NPM_TOKEN'] }}\n" }, ["NPM_TOKEN"]).kind).toBe("MET");
    // The trailing comment names NODE_AUTH_TOKEN and secrets.NPM_TOKEN: neither is a read, so the secret is still unused.
    const trailing = OIDC.replace("id-token: write", "id-token: write  # no NODE_AUTH_TOKEN, no secrets.NPM_TOKEN");
    expect(state({ "release.yml": trailing }, ["NPM_TOKEN"]).kind).toBe("OWED");
  });

  test("secrets: inherit or toJSON(secrets) passes every secret on: UNMEASURED, never 'delete it'", () => {
    expect(state({ "release.yml": OIDC, "o.yml": "jobs:\n  c:\n    uses: ./x.yml\n    secrets: inherit\n" }, ["NPM_TOKEN"]).kind).toBe("UNMEASURED");
    expect(state({ "release.yml": OIDC, "o.yml": "env:\n  ALL: ${{ toJSON(secrets) }}\n" }, ["NPM_TOKEN"]).kind).toBe("UNMEASURED");
  });

  test("no workflow publishes: MET, nothing to check", () => {
    expect(state({ "ci.yml": "jobs: {}\n" }, ["NPM_TOKEN"]).kind).toBe("MET");
  });

  test("OIDC with the secret list unreadable is UNMEASURED, never MET", () => {
    const w = readPublishingWorkflows(withWorkflows({ "release.yml": OIDC }));
    if (w.kind === "UNMEASURED") throw new Error(w.why);
    expect(publishingState({ ...w.value, secrets: unmeasured("HTTP 403"), slug: "o/n" }).kind).toBe("UNMEASURED");
  });
});

describe("SC-2842: readSetup takes every reading and the table turns them into one report", () => {
  test("SC-2843: the default bot is the account the pipeline signs as (board.pipelineAccount); --bot overrides it; none configured is UNMEASURED naming the key, never a fleet login (#5150)", async () => {
    const noop = { addCollaborator: async () => {}, grantBoardWriter: async () => ({ logins: [], total: 0 }) };
    const withConfig = (account: string | null) => {
      const root = tmp();
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(join(root, ".claude", "rungate.json"), JSON.stringify({ board: account === null ? {} : { pipelineAccount: account } }));
      return root;
    };
    const login = async (root: string, args: string[], audit = false) => (await applySetupFlags(root, args, audit, undefined, noop)).bot.login;
    expect(await login(withConfig("acme-bot"), ["--setup"])).toBe("acme-bot");
    expect(await login(withConfig("acme-bot"), ["--setup", "--bot", "other-bot"])).toBe("other-bot");
    expect(await login(withConfig("acme-bot"), ["--setup"], true)).toBe("acme-bot"); // the read-only table names it too
    const unset = (await applySetupFlags(withConfig(null), ["--setup"], false, undefined, noop)).bot;
    expect(unset.login).not.toBe("rungate-bot");
    expect(unset.problem).toContain("board.pipelineAccount");
    // A refused value names what was asked, never a default.
    const bad = await applySetupFlags(withConfig("acme-bot"), ["--setup", "--bot", "bad login"], false, undefined, noop);
    expect(bad.bot.login).toBe("bad login");
    expect(bad.bot.problem).toContain("refused");
  }, 60_000);

  test("SC-2843: a refused --bot value is never read as the default bot: step 4 is UNMEASURED though the default has write", async () => {
    const root = tmp();
    const human: HumanStepProbes = {
      slug: () => read("o/n"),
      boardId: () => read(null),
      secret: async () => read(false),
      variable: async () => read(null),
      protection: async () => ({ branch: "main", contexts: [], unreadable: undefined } as never),
    };
    const run: Run = (cmd, args) =>
      cmd === "gh" && args.some(a => a.includes("/permission")) ? { status: 0, stdout: '{"permission":"write","role_name":"write"}' } : { status: 0, stdout: "" };
    const probes = { human, run, secretNames: async () => read(["X"]), trust: () => unmeasured("no record in this test") };
    const step4 = async (bot?: Parameters<typeof readSetup>[3]) =>
      evaluateSteps(await readSetup(root, probes, {}, bot)).find(s => s.step.key === "bot")!.state;
    const refused = await step4({ login: "rungate-bot", board: read("WRITER") as never, problem: "the --bot value was refused" });
    expect(refused.kind).toBe("UNMEASURED");
    // Without the problem the same probes read the repository half as write: the refusal alone is what changed.
    expect((await step4({ login: "rungate-bot", board: read("WRITER") as never })).kind).toBe("MET");
  });

  test("end to end with fake probes: one line per step, every GitHub read asked once, nothing written", async () => {
    const root = tmp();
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(join(root, ".github", "workflows", "release.yml"), "permissions:\n  id-token: write\nsteps:\n  - run: npm publish\n");
    let secretListings = 0;
    const human: HumanStepProbes = {
      slug: () => read("o/n"),
      boardId: () => read(null),
      secret: async () => read(false),
      variable: async () => read(null),
      protection: async () => ({ branch: "main", contexts: [], unreadable: undefined } as never),
    };
    const run: Run = cmd => (cmd === "gh" ? { status: 0, stdout: "  ✓ Logged in to github.com account o-person (x)\n  - Active account: true\n" } : { status: 0, stdout: '{"loggedIn":true}' });
    const lines = setupReport(
      evaluateSteps(await readSetup(root, { human, run, secretNames: async () => (secretListings++, read(["NPM_TOKEN"])), trust: () => unmeasured("no record in this test") })),
    );
    expect(lines.length).toBe(SETUP_STEPS.length + 2); // a line per step, the fleet boundary line, the closing line
    expect(secretListings).toBe(1);
    expect(lines.join("\n")).toContain("unused publish secret NPM_TOKEN: delete it");
    expect(lines.at(-1)).not.toContain(NOTHING_OWED);
  });
});

// SC-2858: setup lists RUNGATE_UPGRADE_TOKEN as a person step, read by name from the secret list (ADR-050, #4077).
describe("SC-2858: the upgrade token row — OWED while rungate-upgrade.yml would push nothing", () => {
  const withUpgradeWorkflow = (present: boolean): string => {
    const root = tmp();
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    if (present) writeFileSync(join(root, ".github", "workflows", "rungate-upgrade.yml"), "name: rungate-upgrade\n");
    return root;
  };
  const upgradeCtx = (workflow: boolean, secrets: ReturnType<typeof read<string[]>> | ReturnType<typeof unmeasured>): SetupContext =>
    ctx({ upgrade: { workflow: read(workflow), secrets, slug: "o/n" } });
  const probes = (secretNames: () => Promise<ReturnType<typeof read<string[]>>>) => {
    const human: HumanStepProbes = {
      slug: () => read("o/n"),
      boardId: () => read(null),
      secret: async () => read(false),
      variable: async () => read(null),
      protection: async () => ({ branch: "main", contexts: [], unreadable: undefined } as never),
    };
    const run: Run = cmd => (cmd === "gh" ? { status: 0, stdout: "  ✓ Logged in to github.com account o-person (x)\n  - Active account: true\n" } : { status: 0, stdout: '{"loggedIn":true}' });
    return { human, run, secretNames, trust: () => unmeasured("no record in this test") };
  };

  test("the step is a person's, in the table, and named for the token", () => {
    expect(step("upgrade-token").who).toBe("person");
    expect(step("upgrade-token").title).toContain("RUNGATE_UPGRADE_TOKEN");
  });

  test("workflow present and the secret not on the list: OWED with the command, and the closing line is never 'nothing owed'", () => {
    const rows = evaluateSteps(upgradeCtx(true, read(["NPM_TOKEN"])));
    const s = rows.find(r => r.step.key === "upgrade-token")!.state;
    expect(s.kind).toBe("OWED");
    expect((s as { command: string }).command).toContain("gh secret set RUNGATE_UPGRADE_TOKEN -R o/n");
    expect((s as { command: string }).command).toContain("Contents and Workflows write");
    expect(setupReport(rows).at(-1)).toContain("SETUP: not done");
    expect(setupReport(rows).at(-1)).not.toContain(NOTHING_OWED);
  });

  test("the secret is read by name, without regard to case; it is MET and says its scope stays unread", () => {
    const s = stateOf("upgrade-token", upgradeCtx(true, read(["rungate_upgrade_token"])));
    expect(s).toMatchObject({ kind: "MET", unread: expect.stringContaining("Workflows write") });
  });

  test("no rungate-upgrade.yml: nothing would push, so MET and nothing owed", () => {
    expect(stateOf("upgrade-token", upgradeCtx(false, read([]))).kind).toBe("MET");
  });

  test("an unreadable secret list is UNMEASURED, never OWED and never MET", () => {
    expect(stateOf("upgrade-token", upgradeCtx(true, unmeasured("HTTP 403"))).kind).toBe("UNMEASURED");
  });

  test("an unreadable workflow tree is UNMEASURED; no reading at all is UNMEASURED too", () => {
    expect(stateOf("upgrade-token", ctx({ upgrade: { workflow: unmeasured("EACCES"), secrets: read([]), slug: "o/n" } })).kind).toBe("UNMEASURED");
    expect(stateOf("upgrade-token", ctx({ upgrade: undefined })).kind).toBe("UNMEASURED");
  });

  test("readSetup: a tree with rungate-upgrade.yml and no stored token reads OWED end to end; the list is asked once", async () => {
    let listings = 0;
    const root = withUpgradeWorkflow(true);
    const c = await readSetup(root, probes(async () => (listings++, read(["NPM_TOKEN"]))));
    expect(listings).toBe(1);
    expect(stateOf("upgrade-token", c).kind).toBe("OWED");
    expect(setupReport(evaluateSteps(c)).join("\n")).toContain("gh secret set RUNGATE_UPGRADE_TOKEN -R o/n");
  });

  test("readSetup: the token stored, MET; no rungate-upgrade.yml, MET and the list is not asked for it", async () => {
    const stored = await readSetup(withUpgradeWorkflow(true), probes(async () => read(["RUNGATE_UPGRADE_TOKEN"])));
    expect(stateOf("upgrade-token", stored).kind).toBe("MET");
    let listings = 0;
    const absent = await readSetup(withUpgradeWorkflow(false), probes(async () => (listings++, read([]))));
    expect(stateOf("upgrade-token", absent).kind).toBe("MET");
    // The AI-review reading lists secrets for its own row; the upgrade row adds no second listing.
    expect(listings).toBe(1);
  });

  test("readSetup: an unreadable list reads UNMEASURED for the row", async () => {
    const c = await readSetup(withUpgradeWorkflow(true), probes(async () => unmeasured("HTTP 403") as never));
    expect(stateOf("upgrade-token", c).kind).toBe("UNMEASURED");
  });
});

// SC-2842 (#4443): the waiver-actors row — RUNGATE_AI_REVIEW_WAIVER_ACTORS is read, and never OWED.
describe("SC-2842: the waiver-actors row reads RUNGATE_AI_REVIEW_WAIVER_ACTORS and is never OWED", () => {
  const WIDEN = "gh variable set RUNGATE_AI_REVIEW_WAIVER_ACTORS -R o/n --body '<login,login>'";

  test("unset: MET, says only the owner can apply ai-review-override, and prints the exact widening command", () => {
    const s = stateOf("waiver-actors", ctx({ waiverActors: read(null) }));
    expect(s.kind).toBe("MET");
    const detail = (s as { detail: string }).detail;
    expect(detail).toContain("only the repository owner can apply ai-review-override");
    expect(detail).toContain(WIDEN);
  });

  test("set: MET, with the value", () => {
    const s = stateOf("waiver-actors", ctx({ waiverActors: read("alice,bob") }));
    expect(s.kind).toBe("MET");
    expect((s as { detail: string }).detail).toContain("alice,bob");
  });

  test("an empty value is the same as unset", () => {
    expect(stateOf("waiver-actors", ctx({ waiverActors: read("  ") })).kind).toBe("MET");
    expect((stateOf("waiver-actors", ctx({ waiverActors: read("") })) as { detail: string }).detail).toContain(WIDEN);
  });

  test("unreadable, or never read: UNMEASURED, so the closing line is not 'nothing owed'", () => {
    expect(stateOf("waiver-actors", ctx({ waiverActors: unmeasured("HTTP 403") })).kind).toBe("UNMEASURED");
    expect(stateOf("waiver-actors", ctx({ waiverActors: undefined })).kind).toBe("UNMEASURED");
    expect(setupReport(evaluateSteps(ctx({ waiverActors: unmeasured("HTTP 403") }))).at(-1)).not.toContain(NOTHING_OWED);
  });

  test("with the variable unset the row prints MET with the command and the closing line is unchanged", () => {
    const lines = setupReport(evaluateSteps(ctx({ waiverActors: read(null) })));
    expect(lines.join("\n")).toContain(WIDEN);
    expect(lines.at(-1)).toBe(setupReport(evaluateSteps(ctx({ waiverActors: read("alice") }))).at(-1));
  });

  test("the row names the variable the generated ai-review workflow reads", async () => {
    const { AI_REVIEW_WAIVER_ACTORS_VARIABLE } = await import("../lib/scaffold/human-steps");
    const step = SETUP_STEPS.find(s => s.key === "waiver-actors")!;
    expect(step.who).toBe("person");
    expect(step.title).toContain(AI_REVIEW_WAIVER_ACTORS_VARIABLE);
    const src = closureText();
    expect(src).toContain(`vars.${AI_REVIEW_WAIVER_ACTORS_VARIABLE}`);
  });

  test("readSetup asks for the variable by name once, for the origin's repository", async () => {
    const root = mkdtempSync(join(tmpdir(), "rg-waiver-"));
    const asked: string[] = [];
    const human: HumanStepProbes = {
      slug: () => read("o/n"),
      boardId: () => read(null),
      secret: async () => read(false),
      variable: async () => read(null),
      protection: async () => ({ branch: "main", contexts: [], unreadable: undefined } as never),
    };
    const run: Run = cmd => (cmd === "gh" ? { status: 0, stdout: "" } : { status: 0, stdout: '{"loggedIn":true}' });
    const variable = async (slug: string, name: string) => (asked.push(`${slug}#${name}`), read("carol"));
    const c = await readSetup(root, { human, run, secretNames: async () => read([]), trust: () => unmeasured("none"), variable });
    rmSync(root, { recursive: true, force: true });
    expect(asked).toEqual(["o/n#RUNGATE_AI_REVIEW_WAIVER_ACTORS"]);
    expect(stateOf("waiver-actors", c)).toEqual({ kind: "MET", detail: "RUNGATE_AI_REVIEW_WAIVER_ACTORS is carol" });
    // no probe for it: the row is UNMEASURED, not silently MET
    const root2 = mkdtempSync(join(tmpdir(), "rg-waiver-"));
    const none = await readSetup(root2, { human, run, secretNames: async () => read([]), trust: () => unmeasured("none") });
    rmSync(root2, { recursive: true, force: true });
    expect(stateOf("waiver-actors", none).kind).toBe("UNMEASURED");
  });
});

describe("SC-2845: the labels row on a repository holding more labels than one page", () => {
  const EXPECTED = ["work-this-next", "helm-hold", "needs-criterion", "engine"];
  const BOARD_BASE = { engineSpec: "specs/P.md", milestonePrefix: "Engine", expediteLabel: "work-this-next", queueLabel: "engine" };
  // 778 labels, as hornjason/rungate held on 2026-12-14: `gh label list` fills its 200-name page and stops.
  const REPO_LABELS = [...EXPECTED, "on hold", ...Array.from({ length: 773 }, (_, i) => `worker:lane-${i}`)];
  const BOARD = { ...BOARD_BASE, holdLabels: ["on hold"] };

  const labelsRow = async (repoLabels: string[], over: { lookup?: (name: string) => { status: number; stderr: string } | null } = {}) => {
    const root = mkdtempSync(join(tmpdir(), "setup-board-flags-"));
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate.json"), JSON.stringify({ board: BOARD }));
    const asked: string[] = [];
    const run: Run = (cmd, args) => {
      if (cmd !== "gh") return { status: 0, stdout: "" };
      if (args[0] === "label") return { status: 0, stdout: JSON.stringify(repoLabels.slice(0, 200).map(name => ({ name }))) };
      const path = args[1] ?? "";
      if (args[0] === "api" && path.startsWith("repos/o/n/labels/")) {
        asked.push(path);
        const name = decodeURIComponent(path.slice("repos/o/n/labels/".length));
        const refused = over.lookup?.(name);
        if (refused) return { status: 1, stdout: "", stderr: refused.stderr };
        return repoLabels.some(l => l.toLowerCase() === name.toLowerCase())
          ? { status: 0, stdout: `${name}\n` }
          : { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      }
      return { status: 0, stdout: "" };
    };
    const human: HumanStepProbes = {
      slug: () => read("o/n"),
      boardId: () => read("PVT_1"),
      secret: async () => read(false),
      variable: async () => read(null),
      protection: async () => ({ branch: "main", contexts: [], unreadable: undefined } as never),
    };
    try {
      const c = await readSetup(root, { human, run, secretNames: async () => read(["X"]), trust: () => unmeasured("no record in this test") }, { tryToken: false });
      return { state: evaluateSteps(c).find(s => s.step.key === "labels")!.state, asked };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("SC-2845: every expected label present is MET, however many other labels the repository holds", async () => {
    const { state } = await labelsRow(REPO_LABELS);
    expect(state.kind).toBe("MET");
  });

  test("SC-2845: a label answered 404 is OWED and named", async () => {
    const { state } = await labelsRow(REPO_LABELS.filter(n => n !== "engine"));
    expect(state.kind).toBe("OWED");
    expect((state as { command: string }).command).toContain("# engine not on the repository");
  });

  test("SC-2845: a 401 on the lookup is UNMEASURED and names the status", async () => {
    const { state } = await labelsRow(REPO_LABELS, { lookup: () => ({ status: 1, stderr: "gh: Bad credentials (HTTP 401)" }) });
    expect(state.kind).toBe("UNMEASURED");
    expect((state as { why: string }).why).toContain("HTTP 401");
  });

  test("SC-2845: each expected label is asked for once, by its encoded name", async () => {
    const { asked } = await labelsRow(REPO_LABELS);
    expect([...asked].sort()).toEqual(
      ["repos/o/n/labels/engine", "repos/o/n/labels/helm-hold", "repos/o/n/labels/needs-criterion", "repos/o/n/labels/on%20hold", "repos/o/n/labels/work-this-next"].sort(),
    );
  });
});
