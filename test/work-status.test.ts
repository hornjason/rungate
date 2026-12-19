/**
 * The status reader's two deciders, and a mutation battery over each.
 *
 * Both guard the same class of defect — a reading that is WRONG while looking
 * HEALTHY — so a case that cannot fail here is worse than no case at all
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import ts from "typescript";
import { boardStatusReading, laneHealth, type LaneHealth, type LaneReading } from "../lib/board-lane-health";
import { repoFilingsCap } from "../lib/issue-filing-gate";
import { structuralCut } from "../lib/source-slice";
import {
  NO_MILESTONE,
  mergedCriterionLines,
  mergedCriterionReadings,
  isPickable,
  milestoneOf,
  goalLines,
  goalReading,
  ladderLines,
  ladderReport,
  milestoneRollup,
  netGrowthLine,
  placementCell,
  readyRefusal,
  readyScopeLines,
  resolveFocus,
  scopeNamingLines,
  workStatusCandidates,
} from "../lib/work-status";
import {
  NO_WORK_NEXT,
  STATUS_VIEW_LABEL,
  activeMilestone,
  readyOccupancy,
  rankableFromRestIssue,
  readyOrderFor,
  scopedCandidates,
  selectReady,
  type Rankable,
} from "../lib/board-ready-rule";
import { UNREADABLE, successThing } from "../lib/success-doc";
import { useNoGhLogin } from "./helpers/no-gh-login";

useNoGhLogin();

const ROOT = join(import.meta.dir, "..");

/**
 * The environment of a child that holds no GitHub login, on any machine (#4026).
 * Deleting GITHUB_TOKEN and GH_TOKEN is not enough: `gh auth token` still finds
 * the stored login through HOME's gh config. Only an empty HOME and an empty
 * GH_CONFIG_DIR leave gh nothing to read (measured in #3972; the same two
 * lines as `credentiallessEnv` in test/board-status-sweep.test.ts, which this
 * file cannot import without running that suite).
 */
const EMPTY_HOME = mkdtempSync(join(tmpdir(), "work-status-empty-gh-"));
afterAll(() => rmSync(EMPTY_HOME, { recursive: true, force: true }));
function credentiallessEnv(base: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  env.HOME = EMPTY_HOME;
  env.GH_CONFIG_DIR = join(EMPTY_HOME, "gh-config");
  return env;
}
const open = (blockers: { state: string }[] = [], assignees: unknown[] = []) =>
  ({ state: "open", assignees, blockers }) as const;

describe("#1719 / SC-2621: the report reads the board's id from project config", () => {
  test("run where no board is configured, it refuses UNMEASURED and names board.id, before any read", () => {
    // A credential IS present, so the only refusal that can name `board.id`
    // is the board's. Before #1719 the script read the hardcoded board.
    const empty = mkdtempSync(join(tmpdir(), "work-status-unconfigured-"));
    try {
      const env: Record<string, string | undefined> = { ...process.env, GITHUB_TOKEN: "not-a-real-token" };
      delete env.GH_TOKEN;
      const run = () => {
        const r = spawnSync("bun", [join(ROOT, "scripts", "work-status.ts")], {
          encoding: "utf-8",
          env,
          cwd: empty,
          timeout: 30_000,
        });
        return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
      };
      const { status, out } = run();
      expect(out, `the refusal did not name the missing key:\n${out}`).toContain("board.id");
      expect(out).toContain("UNMEASURED");
      expect(status, out).toBe(2);
      // Decided BEFORE the credential: with neither, the refusal names the
      // board. Checked the other way round, this names the token.
      delete env.GITHUB_TOKEN;
      const neither = run();
      expect(neither.out, `with no board and no credential the refusal was not the board's:\n${neither.out}`)
        .toContain("board.id");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("#1968: --project-root names the tree the report measures", () => {
  // Claim 2. A wrapper, a cron job or a CI step with a working-directory runs
  // the report from somewhere else, and before this the tree it read was
  // whichever one it happened to start in.
  const run = (cwd: string, args: string[], base?: Record<string, string | undefined>) => {
    // No credential, so a run that gets PAST the board read stops at the
    // credential refusal — which names the token, never board.id.
    const env = credentiallessEnv(base);
    // A repository to read (#2482): the fixture tree has no origin remote.
    env.GITHUB_REPOSITORY = "fixture-owner/fixture-repo";
    const r = spawnSync("bun", [join(ROOT, "scripts", "work-status.ts"), ...args], {
      encoding: "utf-8",
      env,
      cwd,
      timeout: 30_000,
    });
    return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  };

  test("from a directory with no config, the flag reads the named tree; the same run without it refuses on board.id", () => {
    const empty = mkdtempSync(join(tmpdir(), "work-status-elsewhere-"));
    const tree = mkdtempSync(join(tmpdir(), "work-status-tree-"));
    try {
      mkdirSync(join(tree, ".claude", "rungate"), { recursive: true });
      writeFileSync(
        join(tree, ".claude", "rungate", "config.json"),
        JSON.stringify({ project: "fixture", board: { id: "PVT_fixture" } }),
      );
      const without = run(empty, []);
      expect(without.out, `the control did not refuse on the board:\n${without.out}`).toContain("board.id");
      const flagged = run(empty, ["--project-root", tree]);
      expect(flagged.out, `the flag was parsed and ignored:\n${flagged.out}`).not.toContain("board.id");
      expect(flagged.out, "the flagged run did not reach the credential read").toContain("no GitHub credential");
    } finally {
      rmSync(empty, { recursive: true, force: true });
      rmSync(tree, { recursive: true, force: true });
    }
  });

  test("#4026: a gh login under the parent's HOME and GH_CONFIG_DIR does not reach the child", () => {
    const parentHome = mkdtempSync(join(tmpdir(), "work-status-parent-home-"));
    const tree = mkdtempSync(join(tmpdir(), "work-status-tree-"));
    try {
      mkdirSync(join(tree, ".claude", "rungate"), { recursive: true });
      writeFileSync(
        join(tree, ".claude", "rungate", "config.json"),
        JSON.stringify({ project: "fixture", board: { id: "PVT_fixture" } }),
      );
      // A stored login, the way `gh auth login` leaves one: this is what the
      // child finds through gh when only GITHUB_TOKEN and GH_TOKEN are removed.
      const ghDir = join(parentHome, ".config", "gh");
      mkdirSync(ghDir, { recursive: true });
      writeFileSync(
        join(ghDir, "hosts.yml"),
        `github.com:\n    user: planted\n    oauth_token: ${["ghp", "x".repeat(36)].join("_")}\n    git_protocol: https\n`,
      );
      // The parent's environment, as a logged-in machine has it; passed as the
      // helper's base so this test writes no process.env of its own.
      const parent = { ...process.env, HOME: parentHome, GH_CONFIG_DIR: ghDir };
      const r = run(tree, ["--project-root", tree], parent);
      expect(r.out, `the child found the parent's stored gh login:\n${r.out}`).toContain("no GitHub credential");
    } finally {
      rmSync(parentHome, { recursive: true, force: true });
      rmSync(tree, { recursive: true, force: true });
    }
  });

  test("the flag with no directory after it is refused, not read as the current one", () => {
    const empty = mkdtempSync(join(tmpdir(), "work-status-bare-flag-"));
    try {
      for (const args of [["--project-root"], ["--project-root", "--milestone"], ["--project-root", "  "]]) {
        const r = run(empty, args);
        expect(r.status, `${args.join(" ")}:\n${r.out}`).toBe(2);
        expect(r.out).toContain("UNMEASURED: --project-root");
      }
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("#2482: the repository is read from --repo, then GITHUB_REPOSITORY, then the origin remote", () => {
  // ADR-023. The script spelled its repository as a constant, so run in a
  // consumer it reported rungate's own issues under the consumer's board.
  const made: string[] = [];
  const tree = (origin: string | null): string => {
    const d = mkdtempSync(join(tmpdir(), "work-status-repo-"));
    made.push(d);
    mkdirSync(join(d, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(d, ".claude", "rungate", "config.json"), JSON.stringify({ project: "fixture", board: { id: "PVT_fixture" } }));
    if (origin !== null) {
      spawnSync("git", ["init", "-q", d]);
      spawnSync("git", ["-C", d, "remote", "add", "origin", origin]);
    }
    return d;
  };
  const run = (cwd: string, args: string[], repoEnv?: string, entry = [join(ROOT, "scripts", "work-status.ts")]) => {
    // No credential, so every run that resolves a repository stops at the
    // credential refusal, after printing which repository it would read.
    const env = credentiallessEnv();
    delete env.GITHUB_REPOSITORY;
    if (repoEnv !== undefined) env.GITHUB_REPOSITORY = repoEnv;
    const r = spawnSync("bun", [...entry, ...args], { encoding: "utf-8", env, cwd, timeout: 30_000 });
    return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  };
  const ORIGIN = "https://github.com/origin-owner/origin-repo.git";

  test("each source wins over the ones after it, and the run says which repository it read", () => {
    try {
      const d = tree(ORIGIN);
      const cases: Array<[string[], string | undefined, string]> = [
        [["--repo", "flag-owner/flag-repo"], "env-owner/env-repo", "flag-owner/flag-repo"],
        [[], "env-owner/env-repo", "env-owner/env-repo"],
        // An empty GITHUB_REPOSITORY names nothing and falls through.
        [[], "", "origin-owner/origin-repo"],
        [[], undefined, "origin-owner/origin-repo"],
      ];
      for (const [args, repoEnv, expected] of cases) {
        const r = run(d, args, repoEnv);
        const label = `${args.join(" ")} GITHUB_REPOSITORY=${repoEnv}`;
        expect(r.out, label).toContain(`Repository: ${expected}`);
        expect(r.out.match(/^Repository: /gm)?.length, label).toBe(1);
        expect(r.out, label).toContain("no GitHub credential");
      }
      // The ssh spelling of a remote is a repository too.
      const ssh = run(tree("git@github.com:ssh-owner/ssh-repo.git"), []);
      expect(ssh.out).toContain("Repository: ssh-owner/ssh-repo");
    } finally {
      for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
    }
  });

  test("no repository from any source, or a malformed one, is refused before the credential is read", () => {
    try {
      const bare = tree(null);
      for (const [args, label] of [[[], "none"], [["--repo", "not a repo"], "malformed"], [["--repo"], "bare flag"]] as Array<[string[], string]>) {
        const r = run(bare, args);
        expect(r.status, `${label}:\n${r.out}`).toBe(2);
        expect(r.out, label).toContain("UNMEASURED: no repository to read");
        expect(r.out, label).not.toContain("Repository: ");
        expect(r.out, label).not.toContain("no GitHub credential");
      }
    } finally {
      for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
    }
  });

  test("the script names no repository and reads nothing beside itself", () => {
    const script = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");
    expect(script).not.toMatch(/["'`]hornjason\//);
    expect(script).not.toMatch(/owner:\s*"[^"$]/);
    // The plan is the project's, so it is read under the project root. A read
    // beside the script reads the installed package's copy, in a consumer.
    expect(script).not.toMatch(/import\.meta\.dir/);
    expect(script).toMatch(/STATE_FILE = join\(ROOT, "project-state\.json"\)/);
  });

  test("rungate work-status runs the script against the directory it was started in", () => {
    try {
      const d = tree(ORIGIN);
      const cli = [join(ROOT, "bin", "rungate.ts"), "work-status"];
      const here = run(d, [], undefined, cli);
      expect(here.out).toContain("Repository: origin-owner/origin-repo");
      expect(here.out).toContain("no GitHub credential");
      // This package's own tree HAS a board configured, so a run that read the
      // package instead of the directory would not refuse on board.id here.
      const empty = mkdtempSync(join(tmpdir(), "work-status-cli-empty-"));
      made.push(empty);
      const none = run(empty, ["--repo", "a/b"], undefined, cli);
      expect(none.status, none.out).toBe(2);
      expect(none.out).toContain("board.id");
    } finally {
      for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("isPickable: the 44-issue error, as cases", () => {
  test("an issue with no blockers and no assignee is pickable", () => {
    expect(isPickable(open())).toBe(true);
  });

  // The regression that produced 77. `-is:blocked` was dropped by two of three
  // transports and every blocked issue came back pickable.
  test("an OPEN blocker makes it unpickable", () => {
    expect(isPickable(open([{ state: "open" }]))).toBe(false);
  });

  // The opposite error, and the one a naive `blockers.length > 0` makes: a
  // chain whose dependency has landed is pickable, and parking it forever is
  // how a finished chain stops being worked.
  test("a CLOSED blocker does not block — this is not blockers.length", () => {
    expect(isPickable(open([{ state: "closed" }]))).toBe(true);
    expect(isPickable(open([{ state: "closed" }, { state: "open" }]))).toBe(false);
  });

  test("an assignee makes it unpickable — somebody has claimed it", () => {
    expect(isPickable(open([], ["someone"]))).toBe(false);
  });

  test("a closed issue is never pickable however clear its blockers", () => {
    expect(isPickable({ state: "closed", assignees: [], blockers: [] })).toBe(false);
  });
});

describe("#1984: the report reads the plan from project-state.json", () => {
  // A plan whose one finished stage owes a retro and whose next stage holds
  // one item a command can tick, one with no command, and one already done.
  // Membership, not a count: the two open items must print differently.
  const plan = (stages: unknown = [
    {
      id: "A", name: "Write it down", goal: "the documents exist", serves: 1, agreed: "2026-10-30 Jason",
      items: [{ id: "A1", what: "a thing", done: true, verify: "true" }],
      retro: null,
    },
    {
      id: "B", name: "Measure it", goal: "the board is a reading", serves: 1, agreed: "2026-10-30 Jason",
      items: [
        { id: "B1", what: "a reading with a command", done: false, verify: "bun test test/x.test.ts" },
        { id: "B2", what: "a reading nobody can run", done: false, verify: null },
        // Its own command, not A1's: the ladder refuses two items proved by
        // one command (#2236), and that refusal would replace this report.
        { id: "B3", what: "a reading already true", done: true, verify: "test -n B3" },
      ],
      retro: null,
    },
  ]) =>
    JSON.stringify({
      goal: { statement: "x", verify: "true" },
      goals: [{ id: 1, goal: "g", doneWhen: "d" }],
      stages,
    });

  test("an item with a command is OPEN and one with verify: null is UNVERIFIABLE", () => {
    const r = ladderReport(plan(), "project-state.json");
    expect(r.kind).toBe("READ");
    if (r.kind !== "READ") return;
    expect(r.open.map(o => [o.id, o.reading])).toEqual([["B1", "OPEN"], ["B2", "UNVERIFIABLE"]]);
    const lines = ladderLines(r);
    const b1 = lines.find(l => l.includes("B1"));
    const b2 = lines.find(l => l.includes("B2"));
    expect(b1).toContain("OPEN");
    expect(b1).not.toContain("UNVERIFIABLE");
    expect(b2).toContain("UNVERIFIABLE");
    expect(lines.some(l => l.includes("B3"))).toBe(false);
  });

  test("the next stage and every retro owed are printed", () => {
    const r = ladderReport(plan(), "project-state.json");
    const text = ladderLines(r).join("\n");
    expect(text).toContain("Next stage: B");
    expect(text).toContain("Retros owed: A");
    // nextStage's own blocker, verbatim: the retro debt on A gates B.
    expect(text).toContain("stage A is complete and has no retro");
  });

  test("a stages key that is not a ladder is UNMEASURED, by name, and prints no open-item list", () => {
    // An ABSENT stages key reads "no stages written" since #2925, in the
    // describe below; a present one that is not an array is still malformed.
    const r = ladderReport(plan("not a ladder"), "project-state.json");
    expect(r.kind).toBe("UNMEASURED");
    const text = ladderLines(r).join("\n");
    expect(text).toContain("UNMEASURED");
    expect(text).toContain("stages");
    expect(text).not.toContain("Open items");
  });

  test("an absent file and an unparseable file are UNMEASURED for different reasons", () => {
    const absent = ladderReport(null, "project-state.json");
    const broken = ladderReport("{ not json", "project-state.json");
    expect(absent.kind).toBe("UNMEASURED");
    expect(broken.kind).toBe("UNMEASURED");
    if (absent.kind !== "UNMEASURED" || broken.kind !== "UNMEASURED") return;
    expect(absent.why).toContain("could not be read");
    expect(broken.why).toContain("not valid JSON");
    expect(ladderLines(absent).join("\n")).not.toContain("Open items");
  });

  test("item text reaches the terminal with control characters removed", () => {
    const stages = [{
      id: "A", name: "Measure it", goal: "g", serves: 1, agreed: "2026-10-30 Jason",
      items: [{ id: "A1", what: "real\u001b[2K\u001b[1AOPEN fake row", done: false, verify: null }],
      retro: null,
    }];
    const lines = ladderLines(ladderReport(plan(stages), "project-state.json"));
    for (const l of lines) expect(l).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(lines.find(l => l.includes("A1"))).toContain("UNVERIFIABLE");
  });

  test("the script reads the plan through these two functions, and the hand-typed list is gone", () => {
    const script = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");
    expect(script).toMatch(/\bladderReport\(/);
    expect(script).toMatch(/\bladderLines\(/);
    expect(script).toMatch(/project-state\.json/);
    expect(script, "the hand-typed ORDER array must be deleted, not kept beside the reading").not.toMatch(
      /\bconst ORDER\b/,
    );
    expect(script).not.toMatch(/\borderReading\b/);
    // An unreadable plan must print UNMEASURED, not throw past the report: the
    // read sits in a try, and no existence pre-check races it.
    expect(script).toMatch(/try \{\n\s*planSource = readFileSync\(STATE_FILE/);
    expect(script).not.toMatch(/existsSync\(STATE_FILE\)/);
  });

  test("the live plan reads, so the report is not UNMEASURED on this tree", () => {
    const r = ladderReport(readFileSync(join(ROOT, "project-state.json"), "utf-8"), "project-state.json");
    expect(r.kind, r.kind === "UNMEASURED" ? r.why : "").toBe("READ");
  });
});

/**
 * SC-2822 (#2925, ADR-030 decision 6). The scaffold writes a consumer's
 * project-state.json with updated, priorities, notes, phases and sessions, and
 * no goal, goals or stages, so every plan view read UNMEASURED for the whole
 * plan. The consumer had already written its goal in SUCCESS.md's
 * `## The thing`, which `create-success` creates.
 */
describe("SC-2822: with no plan written, the goal comes from SUCCESS.md and the ladder reads no stages written", () => {
  const SCAFFOLDED = JSON.stringify({ updated: "2026-11-27", priorities: [], notes: [], phases: [], sessions: [] });
  const THING = "Every account brief is built from live data, and a stale one says so.";
  const success = (thing: string) =>
    `# What success looks like\n\n## The thing\n\n${thing}\nThe same paragraph, second line.\n\n` +
    `A second paragraph that elaborates.\n\n## The claims\n`;
  const TEMPLATE = readFileSync(join(ROOT, "templates", "SUCCESS-TEMPLATE.md"), "utf-8");
  const STAGE = {
    id: "A", name: "Measure it", goal: "g", serves: 1, agreed: "2026-10-30 Jason",
    items: [{ id: "A1", what: "a thing", done: false, verify: null }],
    retro: null,
  };
  const PLAN = JSON.stringify({
    goal: { statement: "the plan's own goal", verify: "true" },
    goals: [{ id: 1, goal: "g", doneWhen: "d" }],
    stages: [STAGE],
  });

  test("successThing reads the first paragraph of ## The thing, and nothing from the template or a missing section", () => {
    expect(successThing(success(THING))).toBe(`${THING} The same paragraph, second line.`);
    expect(successThing(TEMPLATE)).toBeNull();
    expect(successThing("# x\n\n## Something else\n\nA paragraph long enough to be a goal.\n")).toBeNull();
    expect(successThing("# x\n\n## The thing\n\n## The claims\n\nA paragraph long enough to be a goal.\n")).toBeNull();
    // Review of #2948: a heading inside a code fence is an example, not the section.
    const example = "```markdown\n## The thing\n\nAn example goal sentence that is long enough.\n```\n";
    expect(successThing(`# x\n\n${example}\n## The thing\n\n${THING}\n`)).toBe(THING);
    expect(successThing(`# x\n\n${example}`)).toBeNull();
    const live = successThing(readFileSync(join(ROOT, "SUCCESS.md"), "utf-8"));
    expect(live ?? "").toStartWith("A ship harness someone else can point at their own repository");
  });

  test("a scaffolded project-state.json: the goal is SUCCESS.md's, and the report says where it came from", () => {
    const r = goalReading(SCAFFOLDED, "project-state.json", success(THING));
    expect(r.kind === "READ" && r.from).toBe("SUCCESS.md");
    const text = goalLines(r).join("\n");
    expect(text).toContain(THING);
    expect(text).toContain(`SUCCESS.md's "## The thing"`);
    expect(text).toContain("project-state.json has no goal");
    expect(text).not.toContain("UNMEASURED");
  });

  test("a scaffolded project-state.json: the ladder reads no stages written, not UNMEASURED for the whole plan", () => {
    // The scaffold's shape, and a goal with no stages: neither holds a ladder.
    const goalOnly = JSON.stringify({ goal: { statement: "x", verify: "true" }, goals: [{ id: 1, goal: "g", doneWhen: "d" }] });
    for (const source of [SCAFFOLDED, goalOnly]) {
      const r = ladderReport(source, "project-state.json");
      expect(r.kind).toBe("UNWRITTEN");
      const text = ladderLines(r).join("\n");
      expect(text).toContain("no stages written");
      expect(text).not.toContain("UNMEASURED");
      expect(text).not.toContain("Open items");
    }
  });

  test("when SUCCESS.md cannot supply the goal, the goal is UNMEASURED and says which reading failed", () => {
    const cases: Array<[string | null, string]> = [
      [null, "there is no SUCCESS.md"],
      [UNREADABLE, "SUCCESS.md could not be read"],
      [TEMPLATE, "absent or still the template's placeholder"],
      ["# x\n\n## The claims\n", "absent or still the template's placeholder"],
    ];
    for (const [text, why] of cases) {
      const r = goalReading(SCAFFOLDED, "project-state.json", text);
      expect(r.kind === "UNMEASURED" && r.why, String(text).slice(0, 40)).toContain(why);
      expect(goalLines(r).join("\n")).toContain("UNMEASURED");
    }
  });

  test("a goal written in project-state.json wins over SUCCESS.md, and a malformed plan's goal is UNMEASURED as before", () => {
    const fromPlan = goalReading(PLAN, "project-state.json", success(THING));
    expect(fromPlan).toEqual({ kind: "READ", statement: "the plan's own goal", from: "project-state.json" });
    expect(goalLines(fromPlan).join("\n")).not.toContain("SUCCESS.md");
    // A goal with no stages: the goal is the plan's, the ladder is unwritten.
    const goalOnly = JSON.stringify({ goal: { statement: "a written goal", verify: "true" } });
    expect(goalReading(goalOnly, "project-state.json", success(THING))).toEqual({
      kind: "READ", statement: "a written goal", from: "project-state.json",
    });
    // A goal key with no statement is not a goal, and SUCCESS.md does not stand in for it.
    const empty = goalReading(JSON.stringify({ goal: { statement: " " } }), "project-state.json", success(THING));
    expect(empty.kind === "UNMEASURED" && empty.why).toContain("goal has no statement");
    // Malformed, unreadable and unparseable plans: the goal is UNMEASURED with the ladder's reason.
    const malformed = JSON.stringify({ goal: { statement: "x", verify: "true" }, goals: [], stages: "not a ladder" });
    for (const source of [malformed, null, "{ not json"]) {
      const g = goalReading(source, "project-state.json", success(THING));
      const l = ladderReport(source, "project-state.json");
      expect(g.kind).toBe("UNMEASURED");
      expect(l.kind).toBe("UNMEASURED");
      expect(g.kind === "UNMEASURED" && l.kind === "UNMEASURED" && g.why).toBe(l.kind === "UNMEASURED" ? l.why : "");
    }
  });

  test("#2957: a key outside the known set is UNMEASURED and names the key, never no stages written or SUCCESS.md's goal", () => {
    // Review of #2948 found one more misspelling each round. A closed set of
    // keys ends the search: two edits away (`stgs`, `goa1`) is refused as
    // surely as one, and so is a key that is no spelling of anything.
    for (const key of ["stgs", "Stages", "stage", "goa1", "Goal", "gaol", "status"]) {
      const source = JSON.stringify({ updated: "2026-11-27", [key]: [STAGE] });
      const r = ladderReport(source, "project-state.json");
      expect(r.kind === "UNMEASURED" && r.why, key).toContain(`"${key}"`);
      expect(ladderLines(r).join("\n")).not.toContain("no stages written");
      const g = goalReading(source, "project-state.json", success(THING));
      expect(g.kind === "UNMEASURED" && g.why, key).toContain(`"${key}"`);
    }
    // A written ladder beside an unknown key is refused too, not read past it.
    const beside = { ...JSON.parse(PLAN), stgs: [] };
    const r = ladderReport(JSON.stringify(beside), "project-state.json");
    expect(r.kind === "UNMEASURED" && r.why).toContain(`"stgs"`);
    // Control: every known key but the plan's own reads as before, with no
    // ladder written and the goal from SUCCESS.md.
    const known = JSON.stringify({
      updated: "2026-11-27", priorities: [], notes: "n", phases: [], sessions: [], session: {}, antipatterns: [],
      goals: [{ id: 1, goal: "g", doneWhen: "d" }],
    });
    expect(ladderReport(known, "project-state.json").kind).toBe("UNWRITTEN");
    const g = goalReading(known, "project-state.json", success(THING));
    expect(g.kind === "READ" && g.from).toBe("SUCCESS.md");
  });

  test("a well-formed plan with an empty stages list has no ladder written, never \"every stage is complete\"", () => {
    // Review of #2948, round 2: the two views agree, and neither reads a vacuous completion.
    const empty = JSON.stringify({ goal: { statement: "the goal", verify: "true" }, goals: [{ id: 1, goal: "g", doneWhen: "d" }], stages: [] });
    const r = ladderReport(empty, "project-state.json");
    expect(r.kind).toBe("UNWRITTEN");
    const text = ladderLines(r).join("\n");
    expect(text).toContain("no stages written — project-state.json lists no stages");
    expect(text).not.toContain("every stage is complete");
    expect(goalReading(empty, "project-state.json", success(THING))).toEqual({ kind: "READ", statement: "the goal", from: "project-state.json" });
  });

  test("a refused plan with no goal key gives the ladder's reason for the goal, not SUCCESS.md's goal", () => {
    // Review of #2948: SUCCESS.md stands in only where no ladder is written.
    const source = JSON.stringify({ updated: "2026-11-27", stages: "not a ladder" });
    const l = ladderReport(source, "project-state.json");
    expect(l.kind).toBe("UNMEASURED");
    expect(goalReading(source, "project-state.json", success(THING))).toEqual({
      kind: "UNMEASURED", why: l.kind === "UNMEASURED" ? l.why : "",
    });
  });

  test("rungate's own plan reads as before: its goal from project-state.json, its ladder READ", () => {
    const text = readFileSync(join(ROOT, "project-state.json"), "utf-8");
    const r = goalReading(text, "project-state.json", readFileSync(join(ROOT, "SUCCESS.md"), "utf-8"));
    expect(r).toEqual({ kind: "READ", statement: JSON.parse(text).goal.statement.trim(), from: "project-state.json" });
    expect(ladderReport(text, "project-state.json").kind).toBe("READ");
  });

  test("the report prints the goal through goalReading, with SUCCESS.md read from the project root", () => {
    const script = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");
    // #3188: read once into `goalRead`, which both the text and `--json` render from.
    expect(script).toMatch(/goalRead = goalReading\(planSource, "project-state\.json", readSuccessDoc\(ROOT\)\)/);
    expect(script).toMatch(/goalLines\(goalRead\)/);
  });
});

describe("the report covers every lane, and can be pointed at one", () => {
  // THE DEFECT THESE EXIST FOR WAS A CONSTANT. `scripts/work-status.ts` read
  // `const MILESTONE = "Issue intake"`, and on 2026-11-06 that milestone held
  // 1 open issue of the repository's 82. Eight Convergence lanes, nine
  // Pipeline lanes and 26 issues with NO milestone were absent from the
  // report the status was read from. Nothing was forgotten; the instrument
  // was narrower than the work.
  const iss = (
    n: number,
    state: string,
    milestone: string | null,
    assignees: unknown[] = [],
    blockers: { state: string }[] = [],
    // **Defaulted to null, never to "completed".** A default of completed
    // would let every closed fixture count as done without saying so, which
    // is the fixture choosing the answer to the question under test.
    state_reason: string | null = null,
  ) => ({
    number: n,
    state,
    milestone: milestone === null ? null : { title: milestone },
    assignees,
    blockers,
    state_reason,
  });

  test("an issue with no milestone lands in a named lane, not in nothing", () => {
    // 26 of 82 on the day this was written. A rollup that drops them loses
    // the largest group it has, and loses it SILENTLY — the table still adds
    // up, against a smaller population.
    expect(milestoneOf(iss(1, "open", null))).toBe(NO_MILESTONE);
    expect(milestoneOf(iss(1, "open", ""))).toBe(NO_MILESTONE);
    expect(milestoneOf(iss(1, "open", "   "))).toBe(NO_MILESTONE);
    expect(milestoneOf(iss(1, "open", "Phase 2"))).toBe("Phase 2");
  });

  test("the rollup counts open, claimed, blocked, pickable, done and dropped apart", () => {
    const rows = milestoneRollup([
      iss(1, "open", "A"), //                                      pickable
      iss(2, "open", "A", ["me"]), //                               claimed
      iss(3, "open", "A", [], [{ state: "open" }]), //              blocked
      iss(4, "open", "A", [], [{ state: "closed" }]), //            pickable: a closed blocker does not block
      iss(5, "closed", "A", [], [], "completed"), //                done
      iss(6, "open", null), //                                      the unmilestoned lane
    ]);
    const a = rows.find(r => r.milestone === "A")!;
    expect(a).toEqual({
      milestone: "A",
      open: 4,
      done: 1,
      dropped: 0,
      claimed: 1,
      blocked: 1,
      pickable: 2,
    });
    expect(rows.find(r => r.milestone === NO_MILESTONE)!.open).toBe(1);
  });

  test("CLOSED IS NOT DONE — only `completed` counts as done", () => {
    // `orderReading` three functions up exists entirely to stop this
    // conflation, and the first version of the rollup reintroduced it one
    // table later: it printed `closed` under a header reading `done`, so a
    // lane that abandoned four of ten closures reported ten completed.
    // Caught by the AI review of #1825.
    //
    // CLOSED FAILS CLOSED, the same direction orderReading takes it: `null`
    // is the absence of a reason, not a completion, and a reason added to
    // GitHub after this was written must not arrive pre-counted as done.
    const rows = milestoneRollup([
      iss(1, "closed", "A", [], [], "completed"),
      iss(2, "closed", "A", [], [], "not_planned"),
      iss(3, "closed", "A", [], [], "duplicate"),
      iss(4, "closed", "A", [], [], null),
      iss(5, "closed", "A", [], [], "a_reason_invented_in_2027"),
    ]);
    const a = rows.find(r => r.milestone === "A")!;
    expect(a.done, "only the `completed` closure is done").toBe(1);
    expect(a.dropped, "the other four are closed and were not completed").toBe(4);
  });

  test("a pull request is not an issue — /issues returns both", () => {
    // A PR counted as an issue inflates every lane it lands in, and the
    // endpoint hands them over in the same array with no flag the caller is
    // forced to read.
    const rows = milestoneRollup([
      iss(1, "open", "A"),
      { ...iss(2, "open", "A"), pull_request: { url: "…" } },
    ]);
    expect(rows.find(r => r.milestone === "A")!.open).toBe(1);
  });

  test("lanes sort by open work, so the biggest pile is read first", () => {
    const rows = milestoneRollup([
      iss(1, "open", "small"),
      iss(2, "open", "big"),
      iss(3, "open", "big"),
      iss(4, "open", null),
    ]);
    expect(rows.map(r => r.milestone)).toEqual(["big", NO_MILESTONE, "small"]);
  });

  test("absent focus is EVERY lane — the hardcoded default is gone", () => {
    expect(resolveFocus(undefined, ["A", "B"])).toEqual({ kind: "all" });
    expect(resolveFocus("all", ["A", "B"])).toEqual({ kind: "all" });
  });

  test("`--milestone` with no value is a MISTAKE, not a default", () => {
    // Absent and present-and-empty were one branch, so `--milestone` typed
    // as the last argument printed the unpinned report and read as if the
    // pin had been honoured — the same Silent Default Substitution the
    // unknown-name refusal exists to stop, reached by a shorter route.
    // Caught by the AI review of #1825.
    for (const empty of ["", "   "]) {
      const r = resolveFocus(empty, ["A", "B"]);
      expect(r.kind, `--milestone ${JSON.stringify(empty)} must refuse`).toBe("unknown");
      expect(r.kind === "unknown" && r.known).toEqual(["A", "B"]);
    }
  });

  test("the unmilestoned lane is reachable by both of its names", () => {
    // `none` to type, and the rendered label so a reader can copy it out of
    // the table and pass it straight back.
    expect(resolveFocus("none", ["A"])).toEqual({ kind: "one", title: NO_MILESTONE });
    expect(resolveFocus(NO_MILESTONE, ["A"])).toEqual({ kind: "one", title: NO_MILESTONE });
  });

  test("a REAL milestone named `all` or `none` beats the keyword", () => {
    // GitHub milestone titles are free text, so both names are legal. The
    // keywords were checked first, so a milestone actually titled `none`
    // could never be selected: the keyword answered, the real lane was never
    // consulted, and the unmilestoned issues were shown in its place with no
    // error. Caught by the AI review of #1825.
    expect(resolveFocus("none", ["none", "A"])).toEqual({ kind: "one", title: "none" });
    expect(resolveFocus("all", ["all", "A"])).toEqual({ kind: "one", title: "all" });

    // And the keywords still work wherever no such milestone exists, which
    // is every repository but the unlucky one.
    expect(resolveFocus("none", ["A"])).toEqual({ kind: "one", title: NO_MILESTONE });
    expect(resolveFocus("all", ["A"])).toEqual({ kind: "all" });
  });

  test("a milestone that does not exist is REFUSED, and says what does", () => {
    // THE WHOLE REASON THIS IS A FUNCTION. A focus that selects zero issues
    // prints a correct-looking report with an empty body, and then a typo is
    // indistinguishable from a milestone whose work is finished — Silent
    // Default Substitution, in the tool whose entire purpose is that the
    // status is not hallucinated.
    const r = resolveFocus("Issue Intake", ["Issue intake", "Convergence Phase 2"]);
    expect(r.kind).toBe("unknown");
    expect(r.kind === "unknown" && r.asked).toBe("Issue Intake");
    // Sorted, and complete — a refusal that does not say what WAS available
    // is a refusal nobody can act on.
    expect(r.kind === "unknown" && r.known).toEqual(["Convergence Phase 2", "Issue intake"]);
  });

  test("the script no longer carries a milestone constant", () => {
    const src = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
    expect(
      code,
      "a hardcoded milestone is what made 81 of 82 issues invisible — the " +
        "focus comes from --milestone and defaults to every lane",
    ).not.toMatch(/const MILESTONE\s*=/);
    expect(code, "the flag must actually be read").toContain('"--milestone"');
  });
});

describe("the script asks the dependencies endpoint, not a search qualifier", () => {
  const src = readFileSync(join(ROOT, "scripts/work-status.ts"), "utf-8");

  // Asserted rather than left as a comment. `-is:blocked` is honoured by
  // `gh issue list --search` and silently dropped by GraphQL `search` and
  // REST `/search/issues` — 33 against 77 on this repository, with no error
  // on either wrong path. The qualifier reaching this file again is that
  // 44-issue reading coming back.
  test("the blocked qualifier appears nowhere outside a comment", () => {
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^[ \t]*\/\/.*$/gm, "");
    expect(code).not.toContain("is:blocked");
  });

  test("it reads blocked_by per issue", () => {
    expect(src).toContain("dependencies/blocked_by");
  });

  // An absent credential is UNMEASURED, not an empty reading
  // (`.claude/rules/config-access.md`).
  test("a missing token refuses rather than reporting an empty tracker", () => {
    // The message used to be asserted as the literal "no GITHUB_TOKEN", which
    // pinned the WRONG half: it bound the one variable name whose exclusivity
    // was the defect. The script read that name directly and refused on a
    // machine authenticated through `GH_TOKEN` — #139/#140 — so the case
    // guarding the refusal was also guarding the bug.
    //
    // What matters is that an absent credential is UNMEASURED and non-zero,
    // never an empty tracker reported as a reading.
    expect(src).toContain("UNMEASURED: no GitHub credential");
    expect(src).toContain("process.exit(2)");
    // And that it resolves through the one resolver, which accepts both names.
    expect(src).toContain("resolveGitHubToken()");
  });

  // Caught in review of #1740. Three list reads took one page each while
  // `boardStatus()` beside them paginated correctly, so at 84 open issues the
  // tail would have vanished with no truncation notice — a short list reads
  // as a smaller answer and is a wrong one. The population is asserted, not
  // the three sites, so a FOURTH list read added later is caught too
  // (`.claude/rules/checks-must-be-able-to-fail.md`, two deciders that agree).
  test("every list endpoint is read through the paginating helper", () => {
    // DERIVED FROM THE SOURCE, NOT A LIST OF THREE. This named the three
    // paths as literals, which made it a thing to edit whenever a query
    // changed rather than a thing that could be wrong: widening the
    // milestone read from `issues?state=all&milestone=*` to `issues?state=all`
    // turned it red for a reason that had nothing to do with pagination.
    //
    // A query string is what makes a path a LIST. Every one of them must go
    // through the paginating helper, and the population is whatever the file
    // contains today — so a fourth list read added later is caught without
    // anybody remembering to add a row.
    const listCalls = [...src.matchAll(/(\w+)\(`repos\/\$\{REPO\}\/([^`]*\?[^`]*)`/g)];
    expect(
      listCalls.length,
      "no paginated list read was found at all — either the file stopped " +
        "reading lists, or the spelling changed and this assertion is now " +
        "vacuous, and those are not the same thing",
    ).toBeGreaterThan(0);
    expect(
      listCalls.filter(m => m[1] !== "restAll").map(m => `${m[1]}(… ${m[2]})`),
      "a query string makes a path a list, and a single-page read of a list " +
        "silently returns a smaller answer that looks like a correct one",
    ).toEqual([]);
    // the per-issue dependency read, interpolated number and all
    expect(src).toMatch(/conditionalList\(\s*`https:\/\/api\.github\.com\/repos\/\$\{REPO\}\/issues\/\$\{[^}]+\}\/dependencies\/blocked_by/);
    // and nothing is left taking a single page. The two single-object reads
    // that used to sit here served the hand-typed agreed order, deleted by
    // #1984; `rest()` stays as the guarded single-object reader.
    expect(src.match(/await rest\(`[^`]+`\)/g) ?? []).toEqual([]);
  });

  test("the helper follows Link rel=next rather than stopping at one page", () => {
    expect(src).toContain('rel="next"');
  });

  // The REST half was fixed in round 2 and the GraphQL half was not, because
  // `timelineItems(first:20)` and `fieldValues(first:20)` were exempted by
  // reasoning — "sub-selections with hard upper bounds". Review found the
  // first at round 7 and the second at round 9, and the same exemption had
  // by then been written into #1747's BR-19 as well. That is four instances
  // of one shape in a day, every repair correct and every sweep prose.
  //
  // So the sweep is a census now: every `first:` in the file asks for a full
  // page AND declares a `pageInfo`, with no exemption for nesting. Comment
  // lines are stripped — this file's own prose names the numbers it rejects.
  test("every GraphQL list in the script declares its own truncation", () => {
    const code = src.split("\n").filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    const firsts = [...code.matchAll(/\bfirst:\s*(\d+)/g)].map(m => Number(m[1]));
    expect(firsts.length).toBeGreaterThanOrEqual(3);
    for (const n of firsts) expect(n, `a first:${n} asks for less than a page`).toBe(100);
    expect([...code.matchAll(/pageInfo\s*\{\s*hasNextPage/g)].length).toBe(firsts.length);
  });

  // And a truncated reading is reported as one, rather than becoming the
  // same `(no status)` an item with no Status field gets. Telling a reading
  // from an absence is this script's entire subject.
  test("a truncated field page is UNMEASURED, not the same as no status", () => {
    // #2965: decided in `boardStatusReading`, which the script hands every card.
    expect(src).toContain("boardStatusReading(cards)");
    const board = boardStatusReading([
      { number: 1, fieldValues: { pageInfo: { hasNextPage: true }, nodes: [] } },
      { number: 2, fieldValues: { pageInfo: { hasNextPage: false }, nodes: [] } },
    ]);
    expect(board.statuses.get(1)).toBe("(UNMEASURED — fields truncated)");
    expect(board.statuses.get(2)).toBe("(no status)");
  });
});

/**
 * Moved here from `test/token-host-allowlist.test.ts` when #1740 was split.
 * All four read `scripts/work-status.ts`, so they are tests of the status
 * reader that happen to concern its token handling — not tests of the
 * allowlist library. Keeping them in the library suite is a large part of
 * what made the library and the tool inseparable in review.
 */
describe("SC-2731: a reading is UNMEASURED only when its OWN source failed", () => {
  const code = readFileSync(join(ROOT, "scripts/work-status.ts"), "utf-8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  // The Cancelled denominator moved from the repo-wide closed-issue pass
  // to the board traversal, and its null-guard was left pointing at the
  // old source. A throttled throughput pass would have blanked a count
  // boardStatus() had already read, reporting the lane UNMEASURED when it
  // was measured. ai-review round 1 of #1802.
  test("the board-scoped cancelled count is not gated on the throughput pass", () => {
    const line = code.split("\n").find(l => l.includes("const cancelledClosed"))!;
    expect(line, "the assignment moved out of the script").toBeDefined();
    expect(
      line,
      "cancelledClosed comes from boardStatus(), so gating it on the closed-issue pass makes " +
        "an unrelated failure blank a reading that succeeded",
    ).not.toContain("closedReadings");
    expect(line).toContain("abandonedOnBoard");
  });

  // The message named two readings and now feeds one. A refusal naming
  // the wrong reading sends whoever reads the log to the wrong pass.
  test("the closed-issue failure message claims only what that pass feeds", () => {
    const msg = code.split("\n").find(l => l.includes("the closed-issue pass failed"))!;
    expect(msg).toBeDefined();
    expect(msg, "this pass no longer feeds the cancelled count").not.toContain("cancelled count");
    expect(msg).toContain("depth");
  });
});

describe("the status reader does not leak the token on any hop", () => {
  const src = readFileSync(join(ROOT, "scripts/work-status.ts"), "utf-8");

  test("the paginating reader checks every hop before sending the token", () => {
    // #3547: the list reader is conditionalList, and the hop check is the
    // `checkNext` it is handed — asserted on the reader that carries it.
    const restAll = /async function restAll[\s\S]*?\n\}\n/.exec(src)?.[0] ?? "";
    expect(restAll, "restAll must hand conditionalList the hop check").toMatch(
      /conditionalList\([\s\S]*assertTokenMayReach\(next, 'Link rel="next"', from\)/,
    );
    expect(src).toContain("assertTokenMayReach(next, 'Link rel=\"next\"', from)");
  });
  // The TOCTOU finding, as a case. Checking `r.url` after the fetch returns
  // is a log line, not a control: the request has been made and the token has
  // gone. The redirect must not be followed automatically at all.
  test("redirects are refused rather than followed, and the Location is checked", () => {
    expect(src).toContain('redirect: "manual"');
    expect(src).toContain('assertTokenMayReach(location, "Location header", target)');
    // **Exactly one `fetch(` in the file, and it is inside `send()`.**
    //
    // The first spelling of this allowed a carve-out: the GraphQL POST was
    // exempted on the reasoning that its URL is a literal we wrote and GitHub
    // does not redirect it. Review round 7 rejected that and was right twice
    // — the exemption was a sentence rather than a mechanism, and a literal
    // REQUEST url says nothing about where a 30x would send the token next.
    // An allowlist naming the exempt member proves only that somebody named
    // it. So the population is now asserted with no exemption at all.
    // **Comments stripped first.** The `{0,400}` below is a proxy for "inside
    // `send()`", and measured against raw source it counts COMMENT
    // characters — so adding a docblock to the function moves it past the
    // window and the row goes red against code that did not change. That is
    // exactly what happened: an eight-line comment naming `hop === 0` pushed
    // the distance from 203 characters of code to 739 of source, and this row
    // was the only red in CI on a commit whose behaviour was identical.
    // `.claude/rules/self-referential-tests.md` — a detector that reads a
    // whole file reads its comments. Counting `fetch(` on the stripped text
    // is the same correction: one written inside a comment is not a call.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
    const fetches = [...code.matchAll(/\bfetch\(/g)];
    expect(fetches.length).toBe(1);
    expect(code).toMatch(/async function send\([\s\S]{0,400}?\bfetch\(/);
  });
  // Same population, second property. `rest()` and `restAll()` both refuse a
  // non-2xx before parsing; `gql()` did not, and a 401 or a 502 returns a
  // body with neither `data` nor `errors`, so it handed back `undefined`.
  // Asserted as "every reader of a Response checks ok" rather than against
  // the three that exist today.
  test("every response reader refuses a non-2xx before parsing it", () => {
    // #3547: restAll became a conditionalList call, whose own non-2xx branch
    // (lib/work-status.ts) cancels the body and throws; the two readers that
    // parse a Response themselves still check r.ok here.
    const readers = [...src.matchAll(/async function (rest|restAll|gql)\b[\s\S]*?\n\}/g)].map(m => [m[1], m[0]] as const);
    expect(readers.map(([n]) => n).sort()).toEqual(["gql", "rest", "restAll"]);
    for (const [name, body] of readers) {
      if (name === "restAll") expect(body).toMatch(/conditionalList\(/);
      else expect(body, `${name} parses a response without checking r.ok`).toMatch(/if \(!r\.ok\)/);
    }
  });
  test("the hop count is bounded", () => {
    expect(src).toMatch(/MAX_REDIRECTS\s*=\s*\d+/);
  });

  // Caught in review of #1740. A 3xx whose body is never read holds its
  // socket out of the connection pool, and this script is nothing but
  // sequential requests — one dependency call and one timeline page per open
  // issue, ~80 of each.
  //
  // The first version of this row said the redirect branch was "the only place
  // a response is discarded without being parsed, so it is the only place that
  // needs this". **That sentence was false, and review of #1740 said so:** the
  // four `throw` paths — the missing `Location`, and the `!r.ok` in `rest()`,
  // `restAll()` and `gql()` — each abandon a Response with its body untouched,
  // which is the identical defect. Fixing the one site that was reported and
  // writing a row shaped around it is how a population becomes four rounds.
  test("a redirect's body is released before the next hop", () => {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
    // Anti-vacuity: the hop loop must still be here for the row to mean
    // anything. Zero matches is a renamed helper, not a satisfied property.
    expect(
      (code.match(/redirect:\s*"manual"/g) ?? []).length,
      "expected the one manual-redirect fetch in send(); see the comment above",
    ).toBe(1);
    expect(
      code,
      "the redirect branch must release the response before re-fetching — " +
        "an unconsumed body keeps its socket out of the pool",
    ).toMatch(/r\.body\?\.cancel\(\)/);
  });

  // Caught in review of #1740. Two GraphQL queries spelled the owner and the
  // repository as string literals while every REST path in the file was built
  // from `REPO`. That is two deciders over one fact: after a rename — this
  // repository was `hornjason/pai-harness` until 2026-10-28 — the REST reads
  // follow the constant and these two keep pointing at the old name, and
  // GitHub's redirect means they keep WORKING, against the wrong repository.
  // A status tool reading two repositories and printing one table is the
  // failure this file exists to stop.
  test("the repository is named once — no query spells the owner itself", () => {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

    // Anti-vacuity: REPO must exist, once, and come from the one reading
    // (#2482). Without this the assertions below pass on a file that renamed
    // REPO away entirely.
    expect(code, "scripts/work-status.ts must declare REPO from the resolved reading").toMatch(
      /const REPO = repoReading\.repo;/,
    );
    expect((code.match(/\bconst REPO\b/g) ?? []).length).toBe(1);

    // #2482 removed the one literal the file held, so none may come back. A
    // query that spells a repository is a second decider over which one this
    // tool reports on, and a rename or a consumer moves only one of them.
    expect(code, "a repository is spelled as a literal").not.toMatch(/hornjason/);
    expect(code, "a query spells its owner").not.toMatch(/owner:\s*"[^"$]/);
  });

  // The population the row above was too narrow to cover. Every abandonment of
  // a Response goes through `releaseAndThrow`, so there is one binding to
  // mutate rather than five sites to remember.
  test("every path that abandons a response releases it — the whole population", () => {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

    // Anti-vacuity. Four throw sites abandon a Response in this file: the
    // absent `Location`, and `!r.ok` in rest(), restAll() and gql(). A fifth
    // arriving must come through the helper too; zero means it was renamed and
    // the assertion below is ranging over nothing.
    expect(
      (code.match(/releaseAndThrow\(/g) ?? []).length,
      "expected one definition plus three call sites of `releaseAndThrow` in " +
        "scripts/work-status.ts — the places it throws a Response away itself " +
        "(restAll's non-2xx went to conditionalList, #3547).",
    ).toBe(4);

    // The defect, as source: a bare throw that still holds the response.
    const bare = [...code.matchAll(/^\s*(?:if \([^)]*\) )?throw new Error\(`\$\{r\.status\}/gm)];
    expect(
      bare.map(m => m[0].trim()),
      "a `throw` that names `r.status` is abandoning a Response — route it " +
        "through `releaseAndThrow(r, ...)` so the socket returns to the pool. " +
        "An unconsumed body leaks a connection on every error response, which " +
        "is the same defect the redirect hop above was fixed for.",
    ).toEqual([]);
  });
});

// ── #1842: one startable list, and a lane that refuses when it runs dry ──

describe("#1842: the report offers one startable list and it is Ready", () => {
  const src = readFileSync(join(ROOT, "scripts/work-status.ts"), "utf-8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

  test("the startable heading names Ready, and the candidate heading disowns itself", () => {
    expect(code).toContain("START HERE — the Ready lane");
    expect(code).toContain("PROMOTION CANDIDATES");
    expect(code).toContain("NOT work to start");
  });

  test("no heading still presents the repo-wide set as pickable work", () => {
    // The old heading was `PICKABLE — computed per issue …`, printed above a
    // list of 36 while Ready held one. A reader could not tell which to
    // start from, and chose the longer list.
    expect(
      code,
      "a heading that reads as an instruction to pick is what this change removed",
    ).not.toMatch(/bar\(\s*"PICKABLE/);
  });

  test("the Ready list is read from the board, not re-derived from the candidates", () => {
    // Two deciders otherwise: a board whose Ready column disagreed with the
    // rule would print as agreeing, which is the defect being fixed.
    expect(code).toContain('status.get(i.number) === "Ready"');
  });

  test("an empty Ready lane says so instead of printing nothing", () => {
    // #3188: the line moved with the Ready renderer into the shared view module.
    expect(readFileSync(join(ROOT, "lib/work-status.ts"), "utf-8")).toContain("NOTHING IS READY");
    expect(code).toContain("readyViewLines(view)");
  });
});

describe("#1842: a short Ready lane refuses", () => {
  const src = readFileSync(join(ROOT, "scripts/work-status.ts"), "utf-8");

  const lane = (health: LaneHealth, count = 1, against: number | null = 3): LaneReading[] => [
    { lane: "Backlog", count: 76, against: null, health: "NO_TARGET", why: "no second source" },
    { lane: "Ready", count, against, health, why: `${against} allowed in the queue` },
    { lane: "In progress", count: 1, against: 1, health: "OK", why: "one open and assigned" },
  ];

  test("SHORT refuses and carries the numbers a reader needs", () => {
    const r = readyRefusal(lane("SHORT", 1, 3), 1, 0);
    expect(r?.verdict).toBe("REFUSE");
    expect(r!.count).toBe(1);
    expect(r!.against).toBe(3);
    expect(r!.why).toContain("allowed in the queue");
  });

  // THE BOUNDARY THIS GATE EXISTS FOR, and the first version of it passed.
  //
  // `laneHealth` returns UNWRITTEN, not SHORT, when `count === 0` and the
  // denominator is positive — so the SHORT branch is UNREACHABLE at zero and
  // a gate keyed on SHORT alone exits 0 on a completely empty Ready lane.
  // The control first written here asserted that pass as correct, which
  // would have certified the bypass at the moment it arrived.
  //
  // Found by the automated security review of the pushed commit, not by the
  // mutation battery: the battery varied the health VALUE and never asked
  // which value the producer emits at the boundary.
  test("an EMPTY Ready lane refuses — it is UNWRITTEN, not SHORT", () => {
    expect(readyRefusal(lane("UNWRITTEN", 0, 3), 0, 0)?.verdict).toBe("REFUSE");
  });

  test("the producer really does emit UNWRITTEN at zero, so the case above is not hypothetical", () => {
    // Asserted against `laneHealth` itself rather than described, or this
    // whole section rests on a reading of the source that nothing re-takes.
    const readings = laneHealth({
      counts: new Map([["Ready", 0]]),
      pickable: 9,
      openAssigned: 0,
      cancelledClosed: 0,
      throughput: { delivered: 84, days: 14 },
      complete: true,
      offBoard: 0,
    });
    const ready = readings.find(r => r.lane === "Ready");
    expect(ready?.count).toBe(0);
    expect(ready?.against ?? 0).toBeGreaterThan(0);
    expect(ready?.health, "if this is ever SHORT, the case above stops testing the boundary")
      .toBe("UNWRITTEN");
    expect(readyRefusal(readings, 0, 0)?.verdict).toBe("REFUSE");
  });

  // THE SECOND BYPASS, found by the security review of the pushed commit.
  //
  // The lane's own count is every board item in the column, closed ones
  // included. A Ready holding three CLOSED cards read `3 of 3 OK` while the
  // startable list printed nothing — the gate passed with no work to start,
  // which is the state it exists to catch. Two numbers for one question, on
  // one page, disagreeing.
  test("a Ready lane full of CLOSED cards refuses, however healthy the lane count looks", () => {
    const r = readyRefusal(lane("OK", 3, 3), 0, 0);
    expect(r?.verdict).toBe("REFUSE");
    expect(r!.count, "the refusal reports what can be STARTED, not what is parked").toBe(0);
    expect(r!.why).toContain("not an open issue");
  });

  test("and it names how many are stale rather than silently subtracting them", () => {
    // A gate that quietly corrects for closed cards hides the board defect
    // somebody has to clear.
    expect(readyRefusal(lane("OK", 3, 3), 1, 0)!.why).toContain("2 of the 3 card(s)");
  });

  test("THE CONTROL: a lane at depth does not refuse", () => {
    // Without this the refusal fires on everyone, which reviews nothing and
    // teaches people to ignore the exit code.
    expect(readyRefusal(lane("OK", 3, 3), 3, 0)).toBeNull();
  });

  test("NO_TARGET is not a refusal — there is nothing it could be short OF", () => {
    expect(readyRefusal(lane("NO_TARGET", 1, null), 1, 0)).toBeNull();
  });

  test("UNMEASURED is its own verdict, never silence", () => {
    // Returning null here would make "the census failed" and "the lane is
    // fine" the same bytes, which is the confusion this report exists to end.
    expect(readyRefusal(lane("UNMEASURED", 0, null), 0, 0)?.verdict).toBe("UNMEASURED");
  });

  test("a board with no Ready row is UNMEASURED, not fine", () => {
    const r = readyRefusal(lane("SHORT").filter(x => x.lane !== "Ready"), 1, 0);
    expect(r?.verdict).toBe("UNMEASURED");
    expect(r!.why).toContain("no Ready lane");
  });

  test("every LaneHealth is classified, and the three outcomes are disjoint", () => {
    const expected: Record<LaneHealth, "REFUSE" | "UNMEASURED" | "fine"> = {
      SHORT: "REFUSE",
      UNWRITTEN: "REFUSE",
      UNMEASURED: "UNMEASURED",
      OK: "fine",
      OVER: "fine",
      NO_TARGET: "fine",
    };
    // Each row carries the shape the PRODUCER emits for that health, not a
    // uniform fixture: NO_TARGET and UNMEASURED always have a null
    // denominator, and a row claiming otherwise would test an input
    // `laneHealth` cannot return.
    const shape: Record<LaneHealth, [count: number, against: number | null, open: number]> = {
      SHORT: [1, 3, 1],
      UNWRITTEN: [0, 3, 0],
      UNMEASURED: [0, null, 0],
      NO_TARGET: [1, null, 1],
      OK: [3, 3, 3],
      OVER: [5, 3, 5],
    };
    for (const [health, want] of Object.entries(expected) as [LaneHealth, string][]) {
      const [count, against, open] = shape[health];
      const got = readyRefusal(lane(health, count, against), open, 0)?.verdict ?? "fine";
      expect(got, `${health} must be ${want}`).toBe(want);
    }
    // The population is the producer's own, so a seventh member cannot be
    // added without this going red — a default-to-fine arm is how UNWRITTEN
    // bypassed the gate the first time.
    const src = readFileSync(join(ROOT, "lib/board-lane-health.ts"), "utf-8");
    const declared = src
      .slice(src.indexOf("export type LaneHealth ="))
      .slice(0, src.slice(src.indexOf("export type LaneHealth =")).indexOf(";"))
      .match(/"([A-Z_]+)"/g)!
      .map(s => s.replaceAll('"', ""));
    expect([...declared].sort()).toEqual(Object.keys(expected).sort());
  });

  test("the exit code is routed through ONE constant, so a mutation has one site", () => {
    // A later branch inlining `process.exit(3)` would bypass the mutation
    // and its case would go green having witnessed nothing —
    // `.claude/rules/checks-must-be-able-to-fail.md`.
    for (const name of ["EXIT_READY_SHORT", "EXIT_READY_UNMEASURED"]) {
      const uses = src.match(new RegExp(name, "g")) ?? [];
      expect(uses.length, `${name}: declaration plus exactly one use`).toBe(2);
    }
    // All four outcomes this script can reach are distinguishable: 0, the
    // argument refusals' 2, a drained lane, and a reading that failed.
    const codes = [...src.matchAll(/export const EXIT_READY_\w+ = (\d+);/g)].map(m => Number(m[1]));
    expect(codes).toHaveLength(2);
    expect(new Set([0, 2, ...codes]).size, "a shared code makes two mechanisms one signal").toBe(4);
    // Read from source, not imported: the script runs on import and would
    // start reaching for a token and the network.
    const declared = src.match(/export const EXIT_READY_SHORT = (\d+);/);
    expect(declared, "the constant must be declared on one line").not.toBeNull();
    const value = Number(declared![1]);
    expect(value, "a zero here is the mutation, not the shipped value").toBeGreaterThan(0);
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
    expect(code, "a literal would bypass the mutation").not.toMatch(
      new RegExp(`process\\.exit\\(\\s*${value}\\s*\\)`),
    );
    // And the code is SPECIFIC to this mechanism. The script already exits 2
    // when its arguments refuse; sharing that code would make a drained lane
    // and a typo'd flag the same observable, so no assertion on either could
    // say which one it witnessed.
    expect(code, "the argument refusals must keep their own code").toContain("process.exit(2)");
    expect(value, "sharing exit 2 would make two mechanisms one signal").not.toBe(2);
  });

  test("the script restates the decider's answer and spells no condition of its own", () => {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
    expect(code).toContain("readyRefusal(laneReadings, readyNow.length, readyUnseen)");
    // The gate judges the same number the page printed as startable. Any
    // other count here lets the report disagree with itself in one page.
    expect(code, "the gate must not re-derive its own Ready count").toMatch(
      /readyRefusal\(laneReadings, readyNow\.length, readyUnseen\)/,
    );
    // **And the third argument has to be the lane's unseen cards, read from
    // the same board pass.** Every case below hands `readyRefusal` its
    // populations by hand, so none of them can say what the PRODUCER passes —
    // which is how the gate came to judge an issues-only count against a
    // contract that says "every card in the lane" (ai-review round 1 of
    // #1857). This is the only instrument in the file that looks at the
    // wiring, so it names the binding rather than a shape.
    expect(
      code,
      "`readyUnseen` must come from the board reading's own unseen-by-lane map; a literal " +
        "or a re-count would be a second population one edit from drifting",
    ).toContain('const readyUnseen = unseenByLane.get("Ready") ?? 0;');
    expect(
      code.match(/const readyUnseen\s*=/g) ?? [],
      "exactly one binding, so there is one site to mutate",
    ).toHaveLength(1);
    expect(code, "a second condition here would be a second decider").not.toMatch(
      /health\s*===\s*"SHORT"/,
    );
  });
});

describe("#1842 G5: the report says what its reading could not see", () => {
  const src = readFileSync(join(ROOT, "scripts/work-status.ts"), "utf-8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

  test("a non-Issue card is counted against its lane BEFORE the skip", () => {
    // Every reading below keys on an issue number, so a draft is invisible
    // to all of them. The `continue` that drops it is the only point in the
    // whole report where its existence is observable at all — counting
    // after it would count nothing.
    const skip = code.indexOf('n.content?.__typename !== "Issue"');
    const count = code.indexOf("unseenByLane.set");
    const bail = code.indexOf("continue;", skip);
    expect(skip, "the non-Issue branch must still exist").toBeGreaterThan(-1);
    expect(count, "the count must be inside that branch").toBeGreaterThan(skip);
    expect(count, "and before the continue, or it never runs").toBeLessThan(bail);
  });

  test("the count reaches the Ready section and names the consequence", () => {
    expect(code).toContain('unseenByLane.get("Ready")');
    expect(code).toContain("NOT SHOWN");
    // A number with no consequence attached is a number nobody acts on.
    expect(code).toContain("holding a");
  });

  test("a lane with nothing hidden prints nothing — silence is the common case", () => {
    expect(code, "an unconditional line would appear on every clean board").toMatch(
      /readyUnseen > 0/,
    );
  });

  test("boardStatus returns the per-lane count, so it is not re-derived downstream", () => {
    expect(code).toContain("unseenByLane: Map<string, number>");
    expect(code).toContain("return { board: boardStatusReading(cards), abandonedOnBoard, unseenByLane };");
  });
});

/**
 * #1853 H4: the report names how many candidates nothing can rank.
 *
 * Measured 2026-11-06: 38 promotion candidates, 28 of them printed under one
 * `(no milestone)` heading. All 28 ranked `POSITIVE_INFINITY` in `readyOrder`
 * and fell through to the issue-number tiebreak, so **the lane was ordered by
 * age** and this report said nothing about it. Nine of the 28 carried no
 * rankable label either — UNPLACED — and read exactly like an issue ranked
 * last, which is the distinction every row in BOARD LANE HEALTH exists to
 * keep.
 *
 * Asserted on the source, like the G5 block above: the printing happens after
 * three network reads, and the shape of the report is the thing that
 * regresses. The RULE these lines call is covered behaviourally in
 * `test/board-ready-rule.test.ts`.
 */
describe("#1853 H4: the candidate list says how many are UNPLACED", () => {
  const src = readFileSync(join(ROOT, "scripts/work-status.ts"), "utf-8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

  test("the census comes from the shared rule, not from a count written here", () => {
    // Two deciders that agree are behaviourally one. If this file counted
    // tiers itself, a mutation of `placementOf` would leave the report
    // agreeing with a writer that had changed underneath it.
    expect(code, "placementCensus is the one reading").toContain("placementCensus(");
    expect(
      code.match(/tier\s*===\s*"(PHASE|LABEL)"/g),
      "the report must not re-derive the placed tiers — that is a second decider",
    ).toBeNull();
  });

  test("UNPLACED is printed as its own number, beside the placed tiers", () => {
    expect(code).toContain("UNPLACED ${census.unplaced}");
    expect(code, "a bare count is a number nobody can act on — readyScopeLines names the issues").toContain(
      "readyScopeLines(",
    );
  });

  test("SC-2741: the report lists only what Ready would pull, from the one scope", () => {
    // The label rank this row used to assert is deleted. The report now takes
    // the writers' scope, so its "next" list is what the writer would pull.
    expect(code, "the report must not cite a label rank that no longer exists").not.toContain("LABEL_RANK");
    expect(code).toContain("activeMilestone(");
    expect(code).toContain("readyScopeLines(candidateRankables, active, enginePrefix, workNext.honoured");
    expect(code, "the next list must come from the in-scope set, in the writer's order").toContain("scope.drawn.slice(");
  });

  // Review of #2453: the first spelling matched source text, which cannot
  // show the field is ever populated. These rows run the mapping on an issue
  // as the REST list returns it, recorded 2026-11-19 from
  // `gh api 'repos/hornjason/rungate/issues?state=open&per_page=100'` (#2434's
  // entry, trimmed to the keys the mapping reads).
  const REST_2434 = {
    number: 2434,
    milestone: { title: "Engine Phase 6 — the board's state is a reading", due_on: null },
    labels: [{ name: "engine" }],
    issue_dependencies_summary: { blocked_by: 0, blocking: 3, total_blocked_by: 3, total_blocking: 4 },
  };

  test("SC-2741: the report reads the due date and the OPEN unblock count off a REST issue", () => {
    const r = rankableFromRestIssue(REST_2434);
    // 3 open, not the lifetime 4: a mapping reading `total_blocking` is red here.
    expect(r.unblocks).toBe(3);
    expect(r.dueOn).toBeNull();
    expect(r.milestone).toBe("Engine Phase 6 — the board's state is a reading");
    expect(r.labels).toEqual(["engine"]);
    const dated = { ...REST_2434, milestone: { ...REST_2434.milestone, due_on: "2026-12-01T08:00:00Z" } };
    expect(rankableFromRestIssue(dated).dueOn).toBe("2026-12-01T08:00:00Z");
    // A pull request in the same list has `issue_dependencies_summary: null`:
    // unread, never zero.
    expect(rankableFromRestIssue({ ...REST_2434, issue_dependencies_summary: null }).unblocks).toBeNull();
  });

  test("SC-2741: two REST issues in one milestone rank by what each unblocks, as the writer ranks them", () => {
    const none = { ...REST_2434, number: 2000, issue_dependencies_summary: { ...REST_2434.issue_dependencies_summary, blocking: 0 } };
    const order = [none, REST_2434].map(rankableFromRestIssue).sort(readyOrderFor("Engine", new Set())).map(r => r.number);
    expect(order, "the lower number won, so the unblock count was not read").toEqual([2434, 2000]);
    // And the report sorts THIS mapping's output, not a second copy of it.
    expect(code).toContain("workStatusCandidates(");
    expect(readFileSync(join(ROOT, "lib", "work-status.ts"), "utf-8")).toContain("pickable.map(i => rankableReading(i, unticked))");
  });

  test("the candidates are sorted with readyOrder, so the report shows plan order", () => {
    // The sort moved into `readyScopeLines` (ADR-035 row 1b), so the report and
    // board-mirror's wording share one ordering; assert it there, once.
    const lib = readFileSync(join(ROOT, "lib", "work-status.ts"), "utf-8");
    expect(lib, "sorting by anything else makes this list disagree with the writer").toContain(
      ".sort(readyOrderFor(enginePrefix, honoured))",
    );
    // **And with the CONFIGURED prefix, not a literal** (#1943). The
    // comparator takes the engine milestone family, and a report that
    // handed it `null` would order `Convergence Phase 3` above `Pipeline
    // Phase 6` again while this row stayed green on the call shape alone.
    expect(
      code,
      "the report resolves the engine family from config — a literal here is the second " +
        "spelling lib/config-readers.ts exists to prevent",
    ).toContain("enginePrefixReading(ROOT)");
    // **And with the promotion set, not `NO_WORK_NEXT`** (#1962). Passing
    // the empty set compiles, orders correctly, and silently turns the
    // `work-this-next` lever off in this report alone — so the shape of the
    // call is asserted, not just its name.
    expect(
      code,
      "the report must sort with the promotion reading it just took, or the lever is on " +
        "for the writer and off for the report that is supposed to explain it",
    ).toContain("readyScopeLines(candidateRankables, active, enginePrefix, workNext.honoured");

    // #1965 round 2: and it must SURFACE the reading, not just take it. A
    // `null` prefix is the pre-#1943 ordering, so a config the script could
    // not find has to reach the operator rather than quietly reverting the
    // fix. Reading the value and dropping the warning is exactly the state
    // the review found.
    expect(
      code,
      "the script takes the reading and never prints it — an unfindable config reverts " +
        "the ordering in silence",
    ).toContain("engine.unmeasured");
  });
});

/**
 * #1852: the gate refuses a WEDGED lane, and does not do its own subtraction.
 *
 * `readyRefusal` spelled `ready.count - openInReady` itself, which made it
 * the second place deciding how full Ready is. On 2026-11-07 the two
 * disagreed in production — the writer said `2 of 2, full` over every card
 * while this said `1 of 2, SHORT` over open issues — and no single site a
 * mutation could move said which was right.
 */
describe("#1852: the Ready gate reads one occupancy", () => {
  const laneAt = (health: string, count: number, against: number | null) =>
    [
      {
        lane: "Ready",
        count,
        against,
        health: health as never,
        why: `${against} allowed in the queue`,
      },
    ] as const;

  // **A wedged lane was already refused, for the wrong reason.** The first
  // draft of this added `if (occ.verdict === "WEDGED") return REFUSE` and a
  // mutation of that line reddened NOTHING: for any `against > 0`,
  // `openInReady < against` is already true whenever nothing is startable,
  // and for `against === 0` nothing is eligible and refusing would be wrong.
  // The branch was dead the day it was written —
  // `.claude/rules/checks-must-be-able-to-fail.md`, sixth shape: green on
  // the verdict, witnessing a mechanism that never ran. So what WEDGED adds
  // is the REMEDY in the sentence, and that is what these assert.
  test("a wedged lane is refused, and told to clear itself rather than grow", () => {
    const r = readyRefusal(laneAt("OK", 2, 2), 0, 0);
    expect(r!.verdict).toBe("REFUSE");
    expect(r!.why).toContain("not an open issue");
    expect(
      r!.why,
      "SHORT sends the reader to promotion, and no promotion can reach a lane that is " +
        "already at its depth — the remedy is the half the count cannot carry",
    ).toContain("clearing the lane is the fix");
  });

  test("CONTROL: a lane with SOME startable work is not told to clear itself", () => {
    // **This control had to be rewritten twice.** Its first form passed a
    // lane with nothing undispatchable, which never reaches the remedy at
    // all — so a mutant that printed it on EVERY refusal stayed green and the
    // case witnessed nothing. Its second form fixed that and introduced a
    // worse fault: it spelled the live 2026-11-07 lane as `count: 2`, a
    // number `scripts/work-status.ts` CANNOT produce for a lane holding one
    // issue and one draft, because `laneCounts` is built from issues only.
    // The fixture described a board state and then asserted against a
    // reading of a different one (ai-review round 1 of #1857).
    //
    // The producible spelling of that lane: one issue card, one draft, depth
    // 2, one startable.
    const live = readyRefusal(laneAt("SHORT", 1, 2), 1, 1);
    expect(live!.verdict).toBe("REFUSE");
    expect(live!.why, "the card count still has to be named").toContain("not an open issue");
    expect(
      live!.why,
      "the draft has to be COUNTED, or the lane reads as holding one card of a depth of two " +
        "and the gate is back to disagreeing with the writer about the same column",
    ).toContain("1 of the 2 card(s)");
    expect(
      live!.why,
      "one startable issue is not a wedge, so it must NOT be told to clear the lane",
    ).not.toContain("clearing the lane is the fix");
    expect(
      live!.why,
      "and it still gets a remedy — promotion cannot help a lane already at its depth",
    ).toContain("Ready is at its depth");
  });

  // The ROOM half of the same question, which the first version of #1857 got
  // wrong: `heldReason`'s ROOM arm says "Ready is at its depth", true of an
  // item a promoter held back and false of a lane this gate is refusing for
  // being SHORT. Two cards of a depth of five is not at its depth.
  test("a SHORT lane holding a stale card is sent to promote, NOT to clear", () => {
    const short = readyRefusal(laneAt("SHORT", 2, 5), 1, 0);
    expect(short!.verdict).toBe("REFUSE");
    expect(short!.why).toContain("not an open issue");
    expect(
      short!.why,
      "the lane holds 2 of a depth of 5. Telling its reader the lane is at its depth is " +
        "false, and it sends them to the one fix that cannot work",
    ).not.toContain("Ready is at its depth");
    expect(short!.why, "the true remedy for a short lane is promotion").toContain("PROMOTING");
  });

  test("CONTROL: a genuinely full lane of startable work still passes", () => {
    expect(readyRefusal(laneAt("OK", 2, 2), 2, 0)).toBeNull();
  });

  // A lane whose cards are all startable AND whose depth is not reached has
  // nothing undispatchable, so it must get no remedy clause at all — the
  // control that proves the clause above is conditional on the thing it
  // describes, rather than appended to every refusal.
  test("CONTROL: a short lane with nothing stale gets no remedy clause", () => {
    const clean = readyRefusal(laneAt("SHORT", 1, 5), 1, 0);
    expect(clean!.verdict).toBe("REFUSE");
    expect(clean!.why).not.toContain("not an open issue");
    expect(clean!.why).not.toContain("PROMOTING");
    expect(clean!.why).not.toContain("Ready is at its depth");
  });

  test("the stale count comes from the occupancy, not from a subtraction here", () => {
    const src = readFileSync(join(ROOT, "lib/work-status.ts"), "utf-8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^[ \t]*\/\/.*$/gm, "");
    expect(src, "the one decider must be called").toContain("readyOccupancy(");
    expect(
      src.match(/ready\.count\s*-\s*openInReady/),
      "this file must not re-derive how many cards are undispatchable — that is the " +
        "second decider #1852 removed, and a mutation of readyOccupancy would not move it",
    ).toBeNull();
  });
});

/**
 * #1944. D4 in `project-state.json`: *it names unmerged and uncommitted
 * work in EVERY run, not when an agent remembers to check*. "Every run" is
 * the operative half, so these are source-position assertions — a section
 * behind a flag, or one an agent has to ask for, is the thing the stage
 * item says is broken.
 */
describe("#1944: the report names local work every run, from the one decider", () => {
  const src = readFileSync(join(ROOT, "scripts/work-status.ts"), "utf-8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

  test("all three local readings are taken, and the verdict is not re-derived here", () => {
    for (const reader of ["readLocalWork(", "readPushedBranches(", "readWorktreeStates("]) {
      expect(code, `${reader} is never called, so that half of the evidence is never read`).toContain(reader);
    }
    expect(
      code,
      "the verdict must come from workVerdict in lib/board-lane-health.ts — a second decider " +
        "here would survive any mutation of that one and nothing could tell which was live",
    ).toContain("workVerdict({");
    // The literal strings the decider owns must NOT appear in this script.
    for (const owned of ["INVISIBLE —", "an assignee and nothing else"]) {
      expect(
        code.includes(owned),
        `scripts/work-status.ts spells out "${owned}" itself instead of printing the ` +
          `decider's sentence`,
      ).toBe(false);
    }
  });

  /**
   * Cut to the construct, never to a character count (#664). The section
   * runs from its own `bar(...)` heading to the next one, and both are
   * code rather than comments, so the comment strip above cannot eat
   * either boundary. A 2,600-character window was the first cut and CI
   * refused it — correctly: the window is a guess about how long the
   * section will stay that size, and the day it is wrong it accuses the
   * wrong code.
   */
  const SECTION_START = 'bar("WHAT IS ACTUALLY BEING WORKED';
  const SECTION_END = 'bar("START HERE';
  const section = structuralCut(code, SECTION_START, { endAnchor: SECTION_END });

  test("the cut found a real section, so nothing below holds vacuously", () => {
    expect(section.length).toBeGreaterThan(800);
    expect(section).toContain("workVerdict({");
  });

  /**
   * #1983: D4's binding. The first version matched three spellings of a flag
   * (`values.x`, `args.x`, `flags.x`) inside the cut section, so a flag read
   * any other way walked past, and a guard wrapping the section's own heading
   * sat outside the cut entirely. Measured: `if (process.argv.includes(...))`
   * in front of the heading left it green.
   *
   * So this asks a structural question instead of naming spellings: the
   * heading and the local reading are TOP-LEVEL statements, at brace depth 0,
   * with nothing conditional in front of them in the same statement. Any
   * `if`, `&&` or `?:`, however the flag is read, fails it.
   */
  /**
   * The early exits that may run before the section, by the condition that
   * guards each. Both end the WHOLE report rather than skipping this
   * section: no GitHub credential (UNMEASURED), and an unknown `--milestone`
   * value. Review of #2031, round 1: a separate guard line,
   * `if (!flag) process.exit(0);`, gates the section with no brace and an
   * empty statement prefix. Round 2: a count cannot tell the two known exits
   * from one of them deleted and a new one added. So every `process.exit(`
   * before the heading is identified by its guard and the list must match
   * exactly; a new legitimate one is named here, which a reviewer sees.
   * Not covered: a top-level `throw` used as a guard — the script has none,
   * and nothing here can tell one from the throws inside the functions above.
   */
  // `PROJECT === null` is #1719's: no board is configured, so there are no
  // lanes to read and the whole report ends, as it does with no credential.
  // #1968 added the `--project-root` guard: a flag with no directory ends the
  // whole report, the same as an absent board or credential.
  const KNOWN_EXITS_BEFORE_SECTION = [
    "if (PROJECT === null)",
    'if ("why" in repoReading)',
    "if (!token)",
    // #3464: the uncaught-error handler's reentrancy guard; it ends the whole report with exit 1.
    "if (!exiting)",
    'if (focus.kind === "unknown")',
    'if (dir === undefined || dir.trim() === "" || dir.startsWith("--"))',
  ];

  /**
   * #2041: read through the TypeScript parser, never a hand-written scanner.
   * Each review round of #2031 found one more literal shape the scanner got
   * wrong — a GraphQL query in a template, a regex holding `rel="next"`, a
   * `process.exit(` inside a template's `${}`. The parser has no such shapes:
   * a call is a call wherever it sits, and text inside a literal is text.
   *
   * A path from the anchor up to the file may pass only through these
   * kinds. Anything else — an `if`, a `&&`, a `?:`, a block, a function
   * that might never be called — is a condition, however the flag is read.
   */
  const UNCONDITIONAL_PATH = new Set([
    ts.SyntaxKind.ExpressionStatement,
    ts.SyntaxKind.VariableStatement,
    ts.SyntaxKind.VariableDeclarationList,
    ts.SyntaxKind.VariableDeclaration,
    ts.SyntaxKind.CallExpression,
    ts.SyntaxKind.AwaitExpression,
    ts.SyntaxKind.ParenthesizedExpression,
  ]);

  const unconditionalFailures = (source: string): string[] => {
    const failures: string[] = [];
    const sf = ts.createSourceFile("work-status.ts", source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const calls: ts.CallExpression[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) calls.push(n);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    const callee = (c: ts.CallExpression) => c.expression.getText(sf);
    const conditionOn = (n: ts.Node): string | null => {
      for (let p = n.parent; p && p !== sf; p = p.parent) {
        if (!UNCONDITIONAL_PATH.has(p.kind)) return ts.SyntaxKind[p.kind];
      }
      return null;
    };
    const topLevel = (n: ts.Node): ts.Node => {
      let t = n;
      while (t.parent && t.parent !== sf) t = t.parent;
      return t;
    };

    const headings = calls.filter(
      c => callee(c) === "bar" && c.arguments.length > 0 && ts.isStringLiteral(c.arguments[0]) &&
        `bar("${c.arguments[0].text}`.startsWith(SECTION_START),
    );
    const readings = calls.filter(c => callee(c) === "readLocalWork");
    for (const [name, found] of [[SECTION_START, headings], ["readLocalWork(", readings]] as const) {
      if (found.length === 0) failures.push(`${name} is missing, so there is nothing to hold unconditional`);
      for (const c of found) {
        const cond = conditionOn(c);
        if (cond !== null) failures.push(`${name} is reached through a ${cond}, so some run skips it`);
      }
    }

    if (headings.length > 0) {
      const before = topLevel(headings[0]).getStart(sf);
      const guards = calls
        .filter(c => callee(c) === "process.exit" && c.getStart(sf) < before)
        .map(c => {
          for (let p: ts.Node | undefined = c.parent; p && p !== sf; p = p.parent) {
            if (ts.isFunctionLike(p)) return `(inside a function, line ${sf.getLineAndCharacterOfPosition(p.getStart(sf)).line + 1})`;
            if (ts.isIfStatement(p)) return `if (${p.expression.getText(sf)})`;
            if (!UNCONDITIONAL_PATH.has(p.kind) && p.kind !== ts.SyntaxKind.Block) {
              return `(guarded by a ${ts.SyntaxKind[p.kind]})`;
            }
          }
          return "(unguarded, top level)";
        });
      const got = [...guards].sort();
      const want = [...KNOWN_EXITS_BEFORE_SECTION].sort();
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        failures.push(
          `the exits before the section are guarded by [${got.join(" | ")}], and the known ones are ` +
            `[${want.join(" | ")}]. A new exit can gate the section; name its guard in ` +
            `KNOWN_EXITS_BEFORE_SECTION only if it ends the whole report`,
        );
      }
    }
    return failures;
  };

  test("the section is unconditional — no flag, no opt-in", () => {
    // D4's whole complaint is "when an agent remembers to check". A flag is
    // exactly that, moved into the tool.
    expect(unconditionalFailures(src), "D4 says the local-work section must run in EVERY run").toEqual([]);
  });

  test("#1983: every way of putting the section behind a flag reddens it", () => {
    const heading = SECTION_START;
    const mutants: [string, string][] = [
      ["values.local in front of the heading", src.replace(heading, `if (values.local) ${heading}`)],
      ["process.argv in front of the heading", src.replace(heading, `if (process.argv.includes("--local")) ${heading}`)],
      ["a block around the whole section", src.replace(heading, `if (process.argv.includes("--local")) {\n${heading}`).replace(SECTION_END, `}\n${SECTION_END}`)],
      ["&& in front of the reading", src.replace("const localWork = readLocalWork(", "const localWork = process.argv.includes(\"--local\") && readLocalWork(")],
      // Review of #2031: a separate guard line, no brace, empty prefix.
      ["a guard clause on its own line", src.replace(heading, `if (!process.argv.includes("--local")) process.exit(0);\n${heading}`)],
      // Round 2: one known exit removed and a new one added — the count is
      // unchanged, the guards are not.
      [
        "a known exit swapped for a new one",
        src
          .replace(/(if \(focus\.kind === "unknown"\) \{[\s\S]*?)process\.exit\(2\);/, "$1")
          .replace(heading, `if (!process.argv.includes("--local")) process.exit(0);\n${heading}`),
      ],
      // Review round 3 of #2031, #2041: an exit inside a template's `${}`
      // runs, and a text scanner that blanks literal interiors never sees it.
      ["an exit inside a template substitution", src.replace(heading, "console.log(`${process.argv.includes(\"--local\") ? \"\" : process.exit(0)}`);\n" + heading)],
    ];
    for (const [name, mutant] of mutants) {
      expect(mutant, `the ${name} mutant changed nothing, so it proves nothing`).not.toBe(src);
      expect(unconditionalFailures(mutant).length, `${name}: not caught`).toBeGreaterThan(0);
    }
  });

  test("#1983: braces, semicolons and exits inside literals and comments before the section change nothing", () => {
    // Negative controls for the masking: none of this is structure.
    const noise: [string, string][] = [
      ["a string", `console.log("{ ; process.exit( ");\n`],
      ["a template", "console.log(`{ ; process.exit( ${1} }`);\n"],
      ["a regex", "const re = /[;{}]|(process.exit())/;\n"],
      ["a trailing comment", "const x = 1; // { ; process.exit(\n"],
    ];
    for (const [name, line] of noise) {
      const noisy = src.replace(SECTION_START, `${line}${SECTION_START}`);
      expect(noisy).not.toBe(src);
      expect(unconditionalFailures(noisy), `${name} was read as structure`).toEqual([]);
    }
  });

  /**
   * ai-review round 1 of #1974. The skip for healthy rows came BEFORE the
   * line that reports uncommitted changes, so an issue with an open pull
   * request and uncommitted edits in its worktree printed nothing at all —
   * the "and uncommitted" half of this issue's own title, dropped for the
   * subset most likely to have it. Uncommitted work is in no ref, so
   * deleting the directory ends it.
   *
   * **This is a source-position assertion and that is a real weakness.**
   * `scripts/work-status.ts` performs network calls at module scope, so it
   * cannot be imported and the loop cannot be driven. The decision this
   * case guards is a `continue`, not a value, so there was nothing to lift
   * into `lib/` the way `openPullRequestReading` was. Stated rather than
   * left for a reader to discover.
   */
  test("a healthy row is still printed when it holds uncommitted work", () => {
    const skip = section.match(/if \(r\.verdict === "WORKING"[^)]*\) continue;/);
    expect(skip, "the healthy-row skip was not found, so this holds vacuously").not.toBeNull();
    expect(
      skip![0],
      "the skip drops every WORKING row before the uncommitted-work line can run. An issue " +
        "with an open pull request AND uncommitted edits in its worktree then prints nothing",
    ).toContain("!r.alsoDirty");
    // And the count must span every verdict, not only the printed ones.
    expect(section, "the summary must count dirty worktrees across all verdicts").toContain(
      "workRows.filter(r => r.alsoDirty)",
    );
  });

  /**
   * ai-review round 2 of #1974. `issueFromBranch` reads a name, and a name
   * is not a fact about the tracker — `rg/2620-tick` is live here against
   * a highest issue of #1973. This script is the only caller that holds
   * the issue list, so it is the only one that can close the gap.
   */
  test("the real issue list is handed to the walk, and strays are named", () => {
    /**
     * All three readers, not just the one a reviewer named. Round 2 wired
     * the list into `readLocalWork` and round 3 found the other two still
     * crediting a number read from a name — `origin/2-factor-auth` making
     * issue #2 read WORKING. Asserting the call sites as a set is what
     * stops the next one being found the same way.
     */
    const wired = [
      "readLocalWork(ROOT, knownIssueNumbers)",
      "readPushedBranches(ROOT, knownIssueNumbers)",
      "issuesWithUncommittedWork(wtStates, knownIssueNumbers)",
    ];
    const missing = wired.filter(call => !section.includes(call));
    expect(
      missing,
      "a local reading is taken without the tracker's issue list, so any branch opening " +
        "with digits — a date stamp, a version, 2-factor-auth — is credited to whatever " +
        "issue that number happens to be, and reports it as being worked",
    ).toEqual([]);
    expect(
      section,
      "a branch with unpushed commits and no matching issue must be printed. Dropping it " +
        "silently is the empty-result-that-looks-clean this whole section exists to refuse",
    ).toContain("localWork.unattributed");
  });

  /**
   * ai-review round 4 of #1974 reported the `closingIssuesReferences`
   * query as having one brace too many. It does not — 10 opens, 10
   * closes, and running it against the API returns
   * `closes: [1944]`. The finding was refused.
   *
   * But the reason it took executing the query to settle is that
   * **nothing here could have caught it if it had been true.** An
   * unbalanced query string is a runtime throw in a script no test can
   * import, so it fails in the operator's terminal and never in CI.
   *
   * So the refusal comes with the guard the argument needed. Every
   * GraphQL template in the script is balanced, counted — a cheap check
   * for a defect class whose only other detector was somebody reading
   * carefully.
   */
  /**
   * ai-review round 5. Closing keywords resolve across repositories, so
   * the closing list is filtered by repository — and that filter needs a
   * field the QUERY has to ask for.
   *
   * The pairing is the point, and the battery showed why: dropping
   * `repository{nameWithOwner}` from the query reddened nothing, because
   * `declaredClosingIn` then matches no node at all and every issue reads
   * `openPullRequest: false`. A filter silently discarding its whole
   * input looks exactly like a repository with no closing references —
   * the worst direction, since it sends live claims toward PARKED.
   */
  test("the closing query asks which repository, and the filter uses it", () => {
    const closingQuery = [...src.matchAll(/`(query\([\s\S]*?)`/g)]
      .map(m => m[1]!)
      .find(t => t.includes("closingIssuesReferences"));
    expect(closingQuery, "the closing-references query was not found").toBeDefined();
    expect(
      closingQuery!,
      "the query does not request repository{nameWithOwner}, so declaredClosingIn matches " +
        "nothing and every issue reads as having no open pull request",
    ).toContain("repository{nameWithOwner}");
    expect(
      section.includes("declaredClosingIn(") || code.includes("declaredClosingIn("),
      "the closing nodes are read without the cross-repo filter",
    ).toBe(true);
  });

  test("every GraphQL template in the script is brace-balanced", () => {
    const templates = [...src.matchAll(/`(query\([\s\S]*?)`/g)].map(m => m[1]!);
    expect(
      templates.length,
      "no GraphQL templates were found, so this holds vacuously",
    ).toBeGreaterThanOrEqual(2);
    const unbalanced = templates
      .map(t => ({
        opens: (t.match(/\{/g) ?? []).length,
        closes: (t.match(/\}/g) ?? []).length,
        head: t.slice(0, 60),
      }))
      .filter(t => t.opens !== t.closes);
    expect(
      unbalanced,
      "a GraphQL query in this script does not balance its braces. That is a runtime throw " +
        "in a module no test can import, so it surfaces in an operator's terminal and never " +
        "in CI",
    ).toEqual([]);
  });

  test("#4372: a gone worktree is printed with its remove command, and the script never runs it", () => {
    expect(section, "the gone registrations must be printed through goneWorktreeLines").toContain(
      "goneWorktreeLines(ROOT, uncommitted.gone)",
    );
    expect(
      section.match(/execFileSync|execSync|spawnSync|Bun\.spawn|\$`/),
      "work-status reports the remove command; a lane or Ops runs it under the census rule",
    ).toBeNull();
    expect(section).not.toMatch(/worktree["',\s]+(remove|prune)/);
  });

  test("an unreadable reading is announced, never dropped", () => {
    const announcements = section.match(/UNMEASURED —/g) ?? [];
    expect(
      announcements.length,
      "each of the three local readings can fail independently and each must say so. A " +
        "section that prints nothing when it could not look reads exactly like a clean board",
    ).toBeGreaterThanOrEqual(2);
    expect(section, "localCommitsFor carries the null; the script must not coerce it").toContain(
      "localCommitsFor(localWork",
    );
    expect(
      section.match(/localCommitsFor\([^)]*\)\s*(?:\?\?|\|\|)/),
      "the script defaults the local reading when it is null, which turns 'nobody looked' " +
        "into 'nothing found' — the one thing lib/local-work.ts exists to prevent",
    ).toBeNull();
  });
});

/**
 * #2087 / SC-2764: work-status prints the trailing day's opened and closed
 * issue counts and the filing cap they set (ADR-016). The cap itself is
 * decided by `netGrowthCeiling` in lib/issue-filing-gate.ts; this only says
 * what that decision was, so the board and the gate cannot disagree.
 */
describe("SC-2764: the filing cap line names the counts and the cap they set", () => {
  const caps = { shipCap: 12, ceiling: 36, queueCap: 24, unreadable: null };

  test("closing keeps pace: the ceiling applies, and the line says so with both counts", () => {
    const line = netGrowthLine({ cap: 36, basis: { reading: "MEASURED", opened: 20, closed: 25, ceiling: true } }, caps);
    expect(line).toContain("36");
    expect(line).toContain("opened 20");
    expect(line).toContain("closed 25");
    expect(line).toContain("ceiling applies");
  });

  test("opening outruns closing: the ship-mode cap, the net growth, and what lifts it", () => {
    const line = netGrowthLine({ cap: 12, basis: { reading: "MEASURED", opened: 34, closed: 27, ceiling: false } }, caps);
    expect(line).toMatch(/^Filing cap: 12\b/);
    expect(line).toContain("opened 34");
    expect(line).toContain("closed 27");
    expect(line).toContain("+7");
    expect(line).toContain("24 for an engine-labelled filing");
    expect(line).not.toContain("ceiling applies");
  });

  test("an unread count says UNMEASURED and why, and never claims the ceiling", () => {
    const line = netGrowthLine({ cap: 12, basis: { reading: "UNMEASURED", why: "no token" } }, caps);
    expect(line).toContain("UNMEASURED");
    expect(line).toContain("no token");
    expect(line).not.toContain("ceiling applies");
    expect(line).toMatch(/^Filing cap: 12\b/);
  });

  test("the engine-queue note survives the ceiling branch if the ceiling ever sits below it", () => {
    // Review of #2089 round 2: unobservable while 36 > 24, but nothing pins
    // that, so the branch is held to the same shape as the others.
    const line = netGrowthLine(
      { cap: 20, basis: { reading: "MEASURED", opened: 1, closed: 2, ceiling: true } },
      { ...caps, ceiling: 20 },
    );
    expect(line).toContain("24 for an engine-labelled filing");
    expect(line).toContain("ceiling applies");
  });

  // #4091: a committed override reads the day for the repository budget; the
  // line prints the counts and that budget, not a ceiling or ship-mode cap.
  test("FG-4091: an override's line prints the counts and the repository budget, not the ceiling", () => {
    const measured = { reading: "MEASURED", opened: 40, closed: 31, ceiling: false, forBudget: true } as const;
    const line = netGrowthLine(
      { cap: 36, basis: measured },
      { ...caps, shipCap: 36, repository: repoFilingsCap(measured, 36) },
    );
    expect(line).toContain("opened 40 and closed 31");
    expect(line).toContain("repository budget is 36");
    expect(line).toContain("board.filingsPerRun");
    expect(line).not.toContain("ship-mode");
    expect(line).not.toContain("ADR-016");
    const unmeasured = { reading: "UNMEASURED", why: "no token", forBudget: true } as const;
    const u = netGrowthLine({ cap: 36, basis: unmeasured }, { ...caps, shipCap: 36, repository: repoFilingsCap(unmeasured, 36) });
    expect(u).toContain("UNMEASURED (no token)");
    expect(u).toContain("repository budget is 36");
    expect(u).not.toContain("does not apply");
  });

  test("a cap the ceiling cannot reach says the ceiling does not apply", () => {
    const line = netGrowthLine({ cap: 1, basis: null }, caps);
    expect(line).toMatch(/^Filing cap: 1\b/);
    expect(line).toContain("does not apply");
  });

  test("a cap config that could not be read says so, never 'set by' a setting nobody made", () => {
    // Review of #2089: a malformed `board.filingsPerRun` falls back to the
    // strict cap with `unreadable: true`, and the line credited it to config.
    const line = netGrowthLine({ cap: 1, basis: null }, { ...caps, unreadable: "`board.filingsPerRun`" });
    expect(line).toMatch(/^Filing cap: 1\b/);
    expect(line).toContain("UNMEASURED");
    expect(line).toContain("`board.filingsPerRun`");
    expect(line).not.toContain("set by ship mode");
  });

  test("#1964: no committed config to read names origin/main and a fetch, never the ship block", () => {
    // AI review round 2 of #2094: the script passed `unreadableSource ?? "the
    // \`ship\` block"`, and `unreadableSource` is unset when the revision did
    // not resolve, so a checkout that never fetched was told to repair its
    // ship block. `unreadable` below is exactly what the script computed.
    const line = netGrowthLine(
      { cap: 1, basis: null },
      {
        ...caps,
        unreadable: "the `ship` block",
        committedUnmeasured: "the committed config at origin/main could not be read: origin/main does not resolve here",
      },
    );
    expect(line).toMatch(/^Filing cap: 1\b/);
    expect(line).toContain("UNMEASURED");
    expect(line).toContain("origin/main does not resolve here");
    expect(line).toContain("git fetch");
    expect(line).not.toContain("`ship` block");
  });

  test("the script prints the gate's own decision, through these two functions", () => {
    const src = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf8");
    expect(src).toContain("netGrowthCeiling(");
    expect(src).toContain("readNetGrowth(");
    expect(src).toContain("netGrowthLine(");
    expect(src).toContain("filingAllowance.unreadable");
    expect(src).toContain("committedUnmeasured: filingAllowance.committedUnmeasured");
  });
});


// #2940: both lane readings take completeness from the one function, so an
// empty board cannot read as unpaged in one place and paged in the other.
describe("#2940: the report decides whether the board was read in full in one place", () => {
  test("both lane readings call boardReadInFull, and no read is judged by its size", () => {
    const script = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");
    // #2965: handed the board reading, which carries its truncated cards, never the statuses.
    expect(script.split("complete: boardReadInFull(board)").length - 1).toBe(2);
    expect(script).not.toContain("status.size > 0");
    expect(script).toContain("emptyBoardLine(status)");
  });
});

/**
 * #2940, review of #2961, and #2965: Ready's denominator is the board's own
 * pickable work, so a board offering none reads "0 of 0 OK" while open issues
 * sit off it. #2940 refused that only for a board holding no cards; a board
 * whose every card is assigned or blocked is the same dry lane. Review round 1
 * of #3013: the refusal sat beside the gate while the lane table still printed
 * "0 of 0 OK", so the Ready row decides it and `readyRefusal` reads the row.
 */
describe("#2965: a board offering no pickable work while open issues are off it does not pass the Ready gate", () => {
  const board = (pickable: number, offBoard: number | null, counts = new Map([["In progress", 3]])) =>
    laneHealth({ counts, pickable, openAssigned: 3, cancelledClosed: 0, throughput: { delivered: 84, days: 14 }, complete: true, offBoard });

  test("#2965: 3 In progress cards, Ready empty, 248 open issues off it: the gate refuses UNMEASURED, naming the count", () => {
    const r = readyRefusal(board(0, 248), 0, 0);
    expect(r?.verdict).toBe("UNMEASURED");
    expect(r?.why).toContain("248 open issue(s) are off it");
    expect(r?.why).toContain("board-init --write");
  });

  test("#2965: an empty board with open issues off it still refuses, as #2940 made it", () => {
    expect(readyRefusal(board(0, 248, new Map()), 0, 0)?.verdict).toBe("UNMEASURED");
  });

  test("#2965: controls: the same board with nothing off it passes 0 of 0, and a board offering pickable work is judged on its lane", () => {
    expect(readyRefusal(board(0, 0), 0, 0)).toBeNull();
    expect(readyRefusal(board(2, 248), 0, 0)?.verdict).toBe("REFUSE");
  });

  test("#2965: the report gates on readyRefusal alone, and the census and the membership line read one off-board count", () => {
    const script = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");
    expect(script).toContain("const refusal = readyRefusal(laneReadings, readyNow.length, readyUnseen);");
    expect(script, "the census's off-board count").toMatch(/^\s*offBoard: offBoardCount,\s*$/m);
    expect(script, "the membership line's").toContain("laneHealthLines(laneReadings, offBoardCount)");
    expect(script).not.toMatch(/emptyBoardReadyRefusal|offBoardReadyRefusal/);
  });

  // Review round 1 of #3013: the UNMEASURED message said the board read is
  // what to fix, which is false when the reason is the board's membership.
  test("#2965: the UNMEASURED message sends the reader to the reason it printed, not always to the board read", () => {
    const script = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");
    const block = structuralCut(script, 'if (refusal?.verdict === "UNMEASURED") {', { balanced: "{" });
    expect(block).toContain("${refusal.why}");
    expect(block).not.toContain("the board read");
    expect(block).toContain("reason above names");
  });
});

/**
 * ADR-035 row 1b: the two readers say what the writer does.
 *
 * Row 1a made Ready draw an unplaced issue. Until these readers follow, the
 * report tells a session that Ready "never draws" them, while the writer is
 * drawing them — the instrument blaming the board in the other direction.
 *
 * The fixture is row 1a's: every eligible shape of unplaced issue, two held
 * out, one expedited, one placed.
 */
// Not a claim on the criterion on its own: board-ready's naming is pinned by
// the row 1c describe below and the row-1a case in board-ready-fanout, so
// ticking from here would overstate it.
describe("ADR-035 row 1b: work-status and board-mirror name the unplaced cards Ready holds", () => {
  const PREFIX = "Pipeline";
  const card = (
    number: number,
    milestone: string | null,
    labels: string[] = [],
    dueOn: string | null = null,
  ): Rankable => ({ number, milestone, labels, dueOn, unblocks: null });
  const FIXTURE: Rankable[] = [
    card(10, "Pipeline Phase 7 — nothing is hand-run"),
    card(11, null),
    card(12, null, ["needs-criterion"]),
    card(13, null, [STATUS_VIEW_LABEL]),
    card(14, "Focus: hooks", [], "2026-12-10T08:00:00Z"),
    card(15, "Backlog tidy"),
    card(16, null, ["p1-ship-next"]),
    card(17, null, ["work-this-next"]),
  ];
  const HONOURED = new Set([17]);
  const active = activeMilestone(FIXTURE, PREFIX);
  const reading = readyScopeLines(FIXTURE, active, PREFIX, HONOURED, FIXTURE.length);

  test("what the report lists as drawn is what the writer would pick, in the writer's order", () => {
    const scoped = scopedCandidates(FIXTURE, active, HONOURED);
    const writer = selectReady(scoped.inScope, readyOccupancy(0, 0, 20), PREFIX, HONOURED).promote.map(r => r.number);
    // 17 expedited, 10 placed, then the unplaced: 14 first (dated milestone), the rest by number.
    expect(writer).toEqual([17, 10, 14, 11, 15, 16]);
    expect(reading.drawn.map(r => r.number)).toEqual(writer);
  });

  test("the unplaced issues eligible for Ready are named, as unplaced, in that order", () => {
    const text = reading.lines.join("\n");
    expect(text).toMatch(/#14 #11 #15 #16/);
    expect(text).toContain("unplaced");
    expect(text, "the first reading counts placed and unplaced apart").toMatch(/1 placed/);
    expect(text, "an expedited card with no milestone is counted as expedited, not as placed or unplaced").toMatch(/1 work-this-next/);
    expect(text).toMatch(/4 unplaced/);
  });

  test("the two held out are named with their label, and only they are", () => {
    const text = reading.lines.join("\n");
    expect(text).toContain("#12 (needs-criterion)");
    expect(text).toContain(`#13 (${STATUS_VIEW_LABEL})`);
    expect(reading.heldOut.map(h => h.number)).toEqual([12, 13]);
  });

  test("neither reader tells a session that Ready never draws an unplaced issue", () => {
    const text = reading.lines.join("\n");
    expect(text).not.toMatch(/never draws/i);
    expect(text).not.toMatch(/waiting unplaced/);
  });

  test("a fully placed board names no unplaced card and no held-out one", () => {
    const placed = [card(1, "Pipeline Phase 7 — x"), card(2, "Pipeline Phase 8 — y")];
    const r = readyScopeLines(placed, activeMilestone(placed, PREFIX), PREFIX, NO_WORK_NEXT, 2);
    expect(r.lines.join("\n")).not.toMatch(/unplaced cards|held out/i);
    expect(r.drawn.map(x => x.number)).toEqual([1, 2]);
  });

  test("placementCell says why a Ready card is unplaced", () => {
    expect(placementCell("Pipeline Phase 7 — x")).toBe("Pipeline Phase 7 — x");
    expect(placementCell(null)).toBe("unplaced, no milestone");
    expect(placementCell("Focus: hooks")).toBe('unplaced, milestone "Focus: hooks" has no phase');
  });

  test("the scripts print through these builders and no longer carry the old wording", () => {
    const status = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");
    const mirror = readFileSync(join(ROOT, "scripts", "board-mirror.ts"), "utf-8");
    expect(status).toContain("readyScopeLines(");
    expect(mirror).toContain("scopeNamingLines(");
    expect(mirror, "main prints the naming, not only the helper that builds it (#3409)").toContain(
      "of mirrorNamingLines(namable, active, enginePrefix, workNext.honoured, expediteLabel)) console.log(",
    );
    // Both print sites, each by its full template: a mutant that prints the raw
    // milestone at either site no longer contains its own placementCell call.
    expect(mirror).toContain("(${placementCell(c.item.milestone)}) eligible but held:");
    expect(mirror).toContain("(${placementCell(c.item.milestone)}; ${c.item.blockedByOpen} open of");
    expect(status).not.toContain("Ready never draws them");
    expect(mirror).not.toContain("wait because no phase milestone places them");
    expect(mirror).not.toContain("and in a placed phase (SC-2741)");
    const guide = readFileSync(join(ROOT, "docs", "guides", "HOW-WORK-FLOWS.md"), "utf-8");
    expect(guide).not.toContain("An issue with no phase milestone is never Ready");
    expect(guide).toContain("ADR-035");
  });
});

describe("ADR-035 row 1c: board-ready names each unplaced card Ready would pull, through the one builder", () => {
  const PREFIX = "Pipeline";
  const card = (number: number, milestone: string | null, labels: string[] = [], dueOn: string | null = null): Rankable => ({
    number,
    milestone,
    labels,
    dueOn,
    unblocks: null,
  });
  const FIXTURE: Rankable[] = [
    card(10, "Pipeline Phase 7 — nothing is hand-run"),
    card(11, null),
    card(12, null, ["needs-criterion"]),
    card(13, null, [STATUS_VIEW_LABEL]),
    card(14, "Focus: hooks", [], "2026-12-10T08:00:00Z"),
    card(15, "Backlog tidy"),
  ];
  const NONE = new Set<number>();
  const scoped = scopedCandidates(FIXTURE, activeMilestone(FIXTURE, PREFIX), NONE);
  const text = scopeNamingLines(scoped, PREFIX, NONE).join("\n");

  test("each unplaced card is named, dated milestone first, and the placed card is not", () => {
    expect(text).toMatch(/#14 #11 #15\b/);
    expect(text).not.toMatch(/#10\b/);
  });

  test("each held-out card is named with its label, not counted", () => {
    expect(text).toContain("#12 (needs-criterion)");
    expect(text).toContain(`#13 (${STATUS_VIEW_LABEL})`);
  });

  test("a board with nothing unplaced and nothing held out prints nothing", () => {
    const placed = [card(1, "Pipeline Phase 7 — x")];
    expect(scopeNamingLines(scopedCandidates(placed, activeMilestone(placed, PREFIX), NONE), PREFIX, NONE)).toEqual([]);
  });

  test("work-status prints the two naming lines in the shared format (one builder, one population)", () => {
    const viaStatus = readyScopeLines(FIXTURE, activeMilestone(FIXTURE, PREFIX), PREFIX, NONE, FIXTURE.length).lines;
    expect(viaStatus.join("\n")).toContain(text);
  });

  test("scripts/board-ready.ts prints through scopeNamingLines, and no longer only a count", () => {
    const code = readFileSync(join(ROOT, "scripts", "board-ready.ts"), "utf-8");
    expect(code).toContain("scopeNamingLines(scopedCandidates(namedPool,");
    expect(code, "the movers AND the unplaced cards already in Ready are what it names (#3409)").toContain("...readyIncumbents");
    expect(code).not.toMatch(/eligible issue\(s\) are held out of Ready/);
  });
});

describe("#4165: work-status leaves a held issue out of Ready's eligible count and says why", () => {
  const FILES_H = "## Files this will change";
  const rest = (number: number, body: string, labels: string[] = []) => ({
    number,
    title: `t${number}`,
    body,
    labels: labels.map(name => ({ name })),
    milestone: { title: "Pipeline Phase 7 — x" },
  });
  const clean = `x\n\n${FILES_H}\n\n- \`lib/a.ts\`\n`;
  const da = `x\n\n${FILES_H}\n\n- \`SUCCESS.md:61-62\`\n`;
  const pickable = [rest(1, clean), rest(2, da), rest(3, clean, ["helm-hold"])];
  const active = (cs: Rankable[]) => activeMilestone(cs, "Pipeline");

  test("a DA-owned file and a hold label each take an issue out of the eligible count", () => {
    const r = workStatusCandidates(pickable, ["helm-hold"]);
    expect(r.candidates.map(c => c.number)).toEqual([1]);
    const lines = readyScopeLines(r.candidates, active(r.candidates), "Pipeline", new Set(), pickable.length).lines;
    expect(lines[0]).toContain("Eligible for Ready: 1 of 3");
    expect(r.daOwnedLines).toEqual([
      "#2 held out of Ready: its Files this will change names SUCCESS.md, which is DA-owned (#296); the DA writes it, not a lane worker",
    ]);
  });

  test("with the DA-owned filter removed the eligible count is one higher (the case can fail)", () => {
    const withoutFilter = workStatusCandidates(
      pickable.map(i => (i.number === 2 ? rest(2, clean) : i)),
      ["helm-hold"],
    );
    expect(withoutFilter.candidates.map(c => c.number)).toEqual([1, 2]);
    expect(withoutFilter.daOwnedLines).toEqual([]);
  });

  test("the script prints those lines and takes its candidates from workStatusCandidates", () => {
    const code = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");
    expect(code).toContain("workStatusCandidates(\n  pickable,\n  readHoldLabels(ROOT),");
    expect(code).toContain("issueFilesReading(i.body ?? \"\", i.fileComments).files");
    expect(code).toContain("for (const line of heldCandidates.daOwnedLines) console.log(line);");
  });
});

describe("mergedCriterionLines — a merge whose box is unticked reads as work to finish (#4426)", () => {
  const criteria = { ids: ["SC-1", "SC-2"], unticked: ["SC-2"] };
  const pr = (number: number, closes: { number: number; title: string; body: string }[], closesTruncated = false) => ({
    number,
    title: `pr ${number}`,
    closes,
    closesTruncated,
  });
  const served = pr(10, [{ number: 100, title: "serve SC-2", body: "Serves SC-2" }]);

  test("a merge serving an unticked criterion is named, with the command that ticks it", () => {
    const lines = mergedCriterionLines([served], criteria, 24);
    expect(lines[0]).toContain("1 reading(s) name a criterion whose box is still UNTICKED");
    expect(lines.join("\n")).toContain("PR #10 -> #100 serves SC-2, UNTICKED");
    expect(lines.join("\n")).toContain("sync-sc-status --only SC-2");
  });

  test("a ticked criterion is counted, not listed as owed", () => {
    const lines = mergedCriterionLines([pr(11, [{ number: 101, title: "serve SC-1", body: "Serves SC-1" }])], criteria, 24);
    expect(lines[0]).toContain("0 reading(s) name a criterion whose box is still UNTICKED");
    expect(lines[0]).toContain("1 not owed a tick");
    expect(lines).toHaveLength(1);
  });

  test("serves-none, names-none and closes-no-issue are each counted apart", () => {
    const rows = mergedCriterionReadings(
      [
        pr(12, [{ number: 102, title: "x", body: "Criterion: serves no criterion" }]),
        pr(13, [{ number: 103, title: "x", body: "nothing here" }]),
        pr(14, []),
      ],
      criteria,
    );
    expect(rows.map(r => r.kind)).toEqual(["SERVES NONE", "NAMES NONE", "CLOSES NO ISSUE"]);
  });

  test("criteria that could not be read are UNMEASURED, never 'nothing unticked'", () => {
    const lines = mergedCriterionLines([served], null, 24);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("  UNMEASURED:");
    expect(lines[0]).not.toContain("reading(s) name a criterion");
  });

  test("a truncated closing list is said, since the reading is short", () => {
    const lines = mergedCriterionLines([pr(15, [], true)], criteria, 24);
    expect(lines.join("\n")).toContain("PR #15: its closing list did not fit one page");
  });

  test("the script prints the section from the lib's lines", () => {
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "work-status.ts"), "utf-8");
    expect(src).toContain("mergedCriterionLines(merged, closingCriteria(ROOT), MERGED_WINDOW_HOURS)");
  });
});

describe("mergedCriterionReadings — an id outside the owed list is 'not owed', never 'ticked' (#4426)", () => {
  test("a collided or retired id the sweep answers to but does not owe reads NOT OWED", () => {
    const rows = mergedCriterionReadings(
      [{ number: 20, title: "p", closesTruncated: false, closes: [{ number: 200, title: "t", body: "Serves SC-9" }] }],
      { ids: ["SC-9"], unticked: [] },
    );
    expect(rows.map(r => [r.kind, r.criterion])).toEqual([["NOT OWED", "SC-9"]]);
  });
});
