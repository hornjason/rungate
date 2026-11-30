/**
 * #3055: the fleet view joins live sessions, their helpers, and each one's
 * issue, board lane, PR and CI, read-only, in at most FLEET_MAX_LINES lines.
 *
 * The fixtures are the shapes the sources print: `claude agents --json` (an
 * interactive session carries `status`, a background one `state`), a team
 * config whose helpers all carry the LEAD's working directory (as every
 * in-process helper does), a coordinator transcript with teammate messages,
 * and REST payloads for issues, pull requests and board items.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { CLI_COMMANDS } from "../lib/cli-commands";
import {
  FLAG_LINES,
  FLEET_MAX_LINES,
  FLEET_UNMEASURED_EXIT,
  LIVE_MS,
  closesIn,
  fleetView,
  helpersIn,
  heardIn,
  parseAgents,
  renderFleet,
  ciFrom,
  rollupOf,
  trackerFrom,
  type FleetReaders,
  type RepoTracker,
  type RestPayloads,
} from "../lib/fleet-view";

const ROOT = join(import.meta.dir, "..");
const NOW = Date.parse("2026-11-30T22:00:00Z");
const MIN = 60_000;
const REPO = "acme/widgets";

const AGENTS_JSON = JSON.stringify([
  { pid: 101, cwd: "/work", kind: "interactive", startedAt: NOW - 600 * MIN, sessionId: "aaaaaaaa-0000-4000-8000-000000000001", name: "coord-1", status: "busy" },
  { pid: 102, cwd: "/work/widgets", kind: "interactive", startedAt: NOW - 60 * MIN, sessionId: "bbbbbbbb-0000-4000-8000-000000000002", name: "coord-2", status: "idle" },
  { id: "cccccccc", cwd: "/work/wt-4400", kind: "background", startedAt: NOW - 30 * MIN, sessionId: "cccccccc-0000-4000-8000-000000000003", name: "bg-9999", state: "blocked" },
  { pid: 104, cwd: "/work", kind: "interactive", startedAt: NOW - 5 * MIN, sessionId: "dddddddd-0000-4000-8000-000000000004", name: "asker", status: "waiting", waitingFor: "permission: Bash" },
]);

/** Every helper carries the lead's directory at spawn, `/work/wt-2802`, whose branch names #2802. */
const TEAM_COORD_1 = JSON.stringify({
  name: "session-aaaaaaaa",
  members: [
    { agentId: "team-lead@session-aaaaaaaa", name: "team-lead", agentType: "team-lead", cwd: "/work" },
    { agentId: "w1-4101@session-aaaaaaaa", name: "w1-4101", agentType: "general-purpose", cwd: "/work/wt-2802" },
    { agentId: "w1-4102@session-aaaaaaaa", name: "w1-4102", agentType: "general-purpose", cwd: "/work/wt-2802" },
    { agentId: "w1-4103@session-aaaaaaaa", name: "w1-4103", agentType: "general-purpose", cwd: "/work/wt-2802" },
    { agentId: "w1-4104@session-aaaaaaaa", name: "w1-4104", agentType: "general-purpose", cwd: "/work/wt-2802" },
    { agentId: "w1-notes@session-aaaaaaaa", name: "w1-notes", agentType: "general-purpose", cwd: "/work/wt-2802" },
  ],
});

/** The coordinator's transcript: its working directory moved into the stale worktree, and three helpers wrote to it. */
const COORD_1_TRANSCRIPT = [
  '{"type":"user","cwd":"/work","timestamp":"2026-11-30T12:00:00Z","message":{"content":"start"}}',
  '{"type":"user","cwd":"/work/wt-2802","timestamp":"2026-11-30T21:50:00Z","message":{"content":"<teammate-message teammate_id=\\"w1-4101\\" summary=\\"PR open, armed\\">done</teammate-message>"}}',
  '{"type":"user","cwd":"/work/wt-2802","timestamp":"2026-11-30T21:40:00Z","message":{"content":[{"type":"text","text":"<teammate-message teammate_id=\\"w1-4102\\" summary=\\"red CI\\">x</teammate-message>"}]}}',
  '{"type":"user","cwd":"/work/wt-2802","timestamp":"2026-11-30T18:00:00Z","message":{"content":"<teammate-message teammate_id=\\"w1-4104\\" summary=\\"blocked\\">y</teammate-message>"}}',
  "not json at all",
];

const BRANCHES: Record<string, string> = {
  "/work/wt-2802": "rg/2802-stale",
  "/work/widgets": "main",
  "/work/wt-4400": "rg/4400-from-branch",
};

const issue = (number: number, state = "open", extra: object = {}) => ({ number, title: `issue ${number}`, state, ...extra });
const card = (number: number, lane: string | null, repo = REPO) => ({
  content_type: "Issue",
  content: { number, repository_url: `https://api.github.com/repos/${repo}` },
  fields: lane === null ? [] : [{ id: 1, name: "Status", data_type: "single_select", value: { name: { raw: lane, html: lane } } }],
});

/** The tracker as `trackerFrom` joins it from REST payloads; the live reader does the same with `gh api`. */
function payloads(over: Partial<RestPayloads> = {}): RestPayloads {
  return {
    openIssues: [issue(4101), issue(4102), issue(4103), issue(4400), issue(4500), issue(4600), { number: 4700, state: "open", title: "a PR", pull_request: {} }],
    pulls: [
      { number: 4700, draft: false, body: "Fixes #4101\n\nwhat changed", head: { ref: "rg/other", sha: "s1" } },
      { number: 4701, draft: true, body: "no closing words", head: { ref: "rg/4102-x", sha: "s2" } },
    ],
    board: [card(4101, "In review"), card(4102, "Ready"), card(4103, "In progress"), card(4500, "In progress"), card(4600, "In progress"), card(4400, "Backlog"), card(4500, "Ready", "acme/other")],
    fetched: [issue(4104, "closed")],
    ci: new Map([[4700, "success"], [4701, "failure"]]),
    ...over,
  };
}

function readers(over: Partial<FleetReaders> = {}, trackerOver: Partial<RestPayloads> = {}): FleetReaders {
  return {
    agents: () => AGENTS_JSON,
    teamConfig: id => (id.startsWith("aaaaaaaa") ? TEAM_COORD_1 : null),
    transcript: async id => (id.startsWith("aaaaaaaa") ? heardIn(COORD_1_TRANSCRIPT) : { heard: new Map() }),
    // w1-4103 sent nothing, but its own transcript moved two minutes ago: it is working.
    helperActivity: id => (id.startsWith("aaaaaaaa") ? new Map([["w1-4103", NOW - 2 * MIN]]) : new Map()),
    repoOf: dir => (dir.startsWith("/work/") ? REPO : undefined),
    branchOf: dir => BRANCHES[dir],
    tracker: async (repo, _dirs, wanted) => trackerFrom(repo, payloads(trackerOver), wanted),
    ...over,
  };
}

describe("#3055: every session and every helper gets a row", () => {
  test("each session claude agents --json lists, and each helper its team config names", async () => {
    const view = await fleetView(readers(), NOW);
    expect(view.sessions.map(s => s.name)).toEqual(["coord-1", "coord-2", "bg-9999", "asker"]);
    const coord = view.sessions[0]!;
    expect(coord.helpers.map(h => h.name)).toEqual(["w1-4101", "w1-4102", "w1-4103", "w1-4104", "w1-notes"]);
    // The lead is not its own helper.
    expect(coord.helpers.some(h => h.name === "team-lead")).toBe(false);
    // Status for an interactive session, state for a background one.
    expect(view.sessions.map(s => s.status)).toEqual(["busy", "idle", "blocked", "waiting"]);
  });

  test("a session waiting on a person, or blocked, is listed under NEEDS YOU", async () => {
    const view = await fleetView(readers(), NOW);
    expect(view.needsYou).toEqual(["bg-9999: blocked", "asker: permission: Bash"]);
  });
});

describe("#3055: how a row names its issue", () => {
  test("a session names the issue its launch checkout's branch names, before its name", async () => {
    const bg = (await fleetView(readers(), NOW)).sessions[2]!;
    expect(bg.issue).toBe(4400);
    expect(bg.issueVia).toBe("branch");
    expect(bg.work).toMatchObject({ number: 4400, lane: "Backlog" });
  });

  test("a session's branch-named issue is read in its launch checkout's repository, not the one its transcript moved into", async () => {
    // #3190 review: bg-9999 launched in /work/wt-4400 (acme/widgets, rg/4400-...) and its transcript ends in an acme/other checkout.
    const moved = readers({
      transcript: async id => (id.startsWith("cccccccc") ? { cwd: "/elsewhere/other", heard: new Map() } : id.startsWith("aaaaaaaa") ? heardIn(COORD_1_TRANSCRIPT) : { heard: new Map() }),
      repoOf: dir => (dir.startsWith("/work/") ? REPO : dir.startsWith("/elsewhere/") ? "acme/other" : undefined),
    });
    const view = await fleetView(moved, NOW);
    const bg = view.sessions[2]!;
    expect(bg).toMatchObject({ repo: REPO, issue: 4400, issueVia: "branch", work: { number: 4400, lane: "Backlog" } });
    expect(view.flags).toContain("widgets#4400 bg-9999 (session), board says Backlog");
    expect(view.flags.some(f => f.startsWith("other#4400"))).toBe(false);
  });

  test("a session is not credited with the branch of the worktree its transcript moved into", async () => {
    // coord-1 launched in /work (no branch) and its transcript ends in /work/wt-2802 (rg/2802-stale).
    const coord = (await fleetView(readers(), NOW)).sessions[0]!;
    expect(coord.repo).toBe(REPO);
    expect(coord.issue).toBeUndefined();
  });

  test("a helper names the issue its name carries, never the lead's branch", async () => {
    const coord = (await fleetView(readers(), NOW)).sessions[0]!;
    expect(coord.helpers.map(h => h.issue)).toEqual([4101, 4102, 4103, 4104, undefined]);
  });
});

describe("#3055: liveness reads the helper's own transcript, not only its messages", () => {
  test("a helper that sent nothing but whose transcript moved is live", async () => {
    const h = (await fleetView(readers(), NOW)).sessions[0]!.helpers.find(x => x.name === "w1-4103")!;
    expect(h.heardAt).toBeUndefined();
    expect(h.activeAt).toBe(NOW - 2 * MIN);
    expect(h.live).toBe(true);
  });

  test("a helper last heard four hours ago with no transcript movement is not live", async () => {
    const h = (await fleetView(readers(), NOW)).sessions[0]!.helpers.find(x => x.name === "w1-4104")!;
    expect(h.live).toBe(false);
    expect(NOW - h.activeAt!).toBeGreaterThan(LIVE_MS);
  });
});

describe("#3055: the two flagged rows", () => {
  test("a live helper on an issue the board does not show at work is flagged", async () => {
    const view = await fleetView(readers(), NOW);
    expect(view.flags).toContain("widgets#4102 w1-4102 active 20m ago, board says Ready");
    // In review and In progress are both at work.
    expect(view.flags.some(f => f.includes("#4101 w1-4101"))).toBe(false);
    expect(view.flags.some(f => f.includes("#4103 w1-4103"))).toBe(false);
  });

  test("a session on an issue the board shows in Backlog is flagged too", async () => {
    const view = await fleetView(readers(), NOW);
    expect(view.flags).toContain("widgets#4400 bg-9999 (session), board says Backlog");
  });

  test("an In progress card with no live helper or session is flagged, and only that card", async () => {
    const view = await fleetView(readers(), NOW);
    const idle = view.flags.filter(f => f.includes("In progress on the board"));
    // 4103 has a live helper; 4500 and 4600 have none. acme/other's 4500 card is another repository's.
    expect(idle).toEqual([
      "widgets#4500 In progress on the board, no live helper or session",
      "widgets#4600 In progress on the board, no live helper or session",
    ]);
  });

  test("a quiet helper does not keep its In progress card from being flagged", async () => {
    const quiet = readers({ helperActivity: () => new Map([["w1-4103", NOW - 3 * LIVE_MS]]) });
    const view = await fleetView(quiet, NOW);
    expect(view.flags).toContain("widgets#4103 In progress on the board, no live helper or session");
  });

  test("an open issue with no card reads not on the board", async () => {
    const view = await fleetView(readers({}, { board: [card(4101, "In review"), card(4103, "In progress")] }), NOW);
    expect(view.flags).toContain("widgets#4102 w1-4102 active 20m ago, board says not on the board");
  });

  test("when the board could not be read, no lane is guessed: the view says UNMEASURED", async () => {
    const view = await fleetView(readers({}, { board: { unmeasured: "no board.id in the harness config at /work/widgets" } }), NOW);
    expect(view.flags).toEqual([]);
    expect(view.unmeasured).toEqual([`${REPO} lanes: no board.id in the harness config at /work/widgets`]);
    expect(view.sessions[0]!.helpers[1]!.work).toMatchObject({ number: 4102, state: "open" });
    expect(view.sessions[0]!.helpers[1]!.work!.lane).toBeUndefined();
  });

  test("when the board could not be read, every row says the lane is unmeasured, never no card", async () => {
    // #3190 review, round 2: an unread board printed "no card" on every row.
    const view = await fleetView(readers({}, { board: { unmeasured: "gh api users/acme/projectsV2 failed: HTTP 403" } }), NOW);
    expect(view.sessions[0]!.helpers[1]!.work!.unmeasured).toEqual(["lane"]);
    const lines = renderFleet(view, NOW);
    expect(lines.find(l => l.includes("w1-4102"))).toContain("unmeasured  PR#4701 draft CI failure");
    expect(lines.some(l => l.includes("no card"))).toBe(false);
  });
});

describe("#3055: a source that could not be read is UNMEASURED, never empty", () => {
  test("claude agents --json failing is a refusal, not a fleet of zero", async () => {
    const broken = readers({
      agents: () => {
        throw new Error("command not found: claude");
      },
    });
    await expect(fleetView(broken, NOW)).rejects.toThrow(/^UNMEASURED: claude agents --json could not be read \(command not found: claude\)/);
    await expect(fleetView(readers({ agents: () => '{"not":"a list"}' }), NOW)).rejects.toThrow(/^UNMEASURED/);
  });

  test("a team config that does not parse keeps the session and names the failure", async () => {
    const view = await fleetView(readers({ teamConfig: id => (id.startsWith("aaaaaaaa") ? "{truncated" : null) }), NOW);
    expect(view.sessions[0]!.name).toBe("coord-1");
    expect(view.sessions[0]!.helpers).toEqual([]);
    expect(view.unmeasured).toHaveLength(1);
    expect(view.unmeasured[0]).toStartWith("coord-1: team config unreadable (");
  });

  test("helpersIn refuses a members key that is not an array", () => {
    expect(() => helpersIn('{"name":"x","members":{"w1":{}}}')).toThrow("members is not an array");
    expect(() => parseAgents("{}")).toThrow("other than an array");
  });

  test("a team created at session start, before any helper joined, has no helpers and is not UNMEASURED", async () => {
    // The shape a session writes when its team is created: no members key yet.
    const fresh = JSON.stringify({ session_id: "session-aaaaaaaa", created: "2026-11-30T22:16:36.608Z" });
    expect(helpersIn(fresh)).toEqual([]);
    const view = await fleetView(readers({ teamConfig: id => (id.startsWith("aaaaaaaa") ? fresh : null) }), NOW);
    expect(view.sessions[0]!.helpers).toEqual([]);
    expect(view.unmeasured).toEqual([]);
  });
});

describe("#3055: the REST join", () => {
  test("a pull request links to an issue by its closing words first, then by its branch", () => {
    const t = trackerFrom(REPO, payloads(), new Set([4101, 4102, 4103]));
    expect(t.issues.get(4101)!.pr).toEqual({ number: 4700, draft: false, ci: "success" });
    expect(t.issues.get(4102)!.pr).toEqual({ number: 4701, draft: true, ci: "failure" });
    expect(t.issues.get(4103)!.pr).toBeUndefined();
    // Both kinds name 4101: the body's closing words win over another pull request's branch.
    const both = payloads({ pulls: [...payloads().pulls!, { number: 4702, draft: false, body: "", head: { ref: "rg/4101-y", sha: "s3" } }] });
    expect(trackerFrom(REPO, both, new Set([4101])).issues.get(4101)!.pr!.number).toBe(4700);
    // Only the numbers in play are joined: open PR #4700 is in the payloads and not wanted.
    expect([...t.issues.keys()].sort()).toEqual([4101, 4102, 4103]);
  });

  test("a number in play that is an open pull request reads as that pull request, with no lane", () => {
    const t = trackerFrom(REPO, payloads(), new Set([4700]));
    expect(t.issues.get(4700)).toEqual({ number: 4700, title: "", state: "open", kind: "pr", closes: [4101], pr: { number: 4700, draft: false, ci: "success" } });
  });

  test("when the open pull requests could not be read, an issue's PR is unmeasured, never no PR", () => {
    // #3190 review, round 2: a failed pulls read was joined as an empty list and printed "no PR".
    const t = trackerFrom(REPO, payloads({ pulls: null }), new Set([4101, 4104]));
    expect(t.issues.get(4101)).toMatchObject({ number: 4101, state: "open", unmeasured: ["pr"] });
    expect(t.issues.get(4101)!.pr).toBeUndefined();
    // A closed issue has no open pull request to miss.
    expect(t.issues.get(4104)!.unmeasured).toBeUndefined();
    const view = { sessions: [{ name: "s", status: "busy", repo: REPO, issue: 4101, work: t.issues.get(4101), helpers: [] }], flags: [], needsYou: [], unmeasured: [] };
    const line = renderFleet(view, NOW).find(l => l.startsWith("s "))!;
    expect(line).toContain("PR unmeasured");
    expect(line).not.toContain("no PR");
  });

  test("a live helper on a pull request covers the issues that pull request closes", async () => {
    // #3190 review, round 2: w1-4700fix works PR #4700, whose body says "Fixes #4101", and #4101 sits In progress.
    const team = JSON.stringify({ members: [{ name: "w1-4700fix", agentType: "general-purpose", cwd: "/work/wt-2802" }] });
    const view = await fleetView(
      readers(
        { teamConfig: id => (id.startsWith("aaaaaaaa") ? team : null), helperActivity: () => new Map([["w1-4700fix", NOW - MIN]]) },
        { board: [card(4101, "In progress"), card(4500, "In progress")] },
      ),
      NOW,
    );
    expect(view.flags.some(f => f.startsWith("widgets#4101 "))).toBe(false);
    // The control: a card no pull request in play closes is still flagged.
    expect(view.flags).toContain("widgets#4500 In progress on the board, no live helper or session");
  });

  test("a live helper named after an open pull request is not flagged as off the board", async () => {
    const team = JSON.stringify({ members: [{ name: "w1-4700fix", agentType: "general-purpose", cwd: "/work/wt-2802" }] });
    const view = await fleetView(
      readers({ teamConfig: id => (id.startsWith("aaaaaaaa") ? team : null), helperActivity: () => new Map([["w1-4700fix", NOW - MIN]]) }),
      NOW,
    );
    const h = view.sessions[0]!.helpers[0]!;
    expect(h).toMatchObject({ issue: 4700, live: true, work: { kind: "pr" } });
    expect(view.flags.some(f => f.includes("#4700"))).toBe(false);
    expect(renderFleet(view, NOW).find(l => l.includes("w1-4700fix"))).toContain("PR          PR#4700 open CI success");
  });

  test("the tracker is handed every checkout of the repository seen, so one with a board can be found", async () => {
    const seen: string[][] = [];
    await fleetView(
      readers({
        tracker: async (repo, dirs, wanted) => {
          seen.push(dirs);
          return trackerFrom(repo, payloads(), wanted);
        },
      }),
      NOW,
    );
    // coord-1's transcript directory, then coord-2's launch directory, then the background session's.
    expect(seen).toEqual([["/work/wt-2802", "/work/widgets", "/work/wt-4400"]]);
  });

  test("a closed issue carries no lane and no pull request; a card with no Status reads as empty", () => {
    const t = trackerFrom(REPO, payloads({ board: [card(4101, null)] }), new Set([4101, 4104]));
    expect(t.issues.get(4104)).toEqual({ number: 4104, title: "issue 4104", state: "closed" });
    expect(t.issues.get(4101)!.lane).toBe("");
  });

  test("closing words are GitHub's keywords before a bare #N", () => {
    expect(closesIn("Fixes #12, closes #13 and resolved: #14")).toEqual([12, 13, 14]);
    expect(closesIn("see #15; fixes acme/other#16; prefix #17")).toEqual([]);
  });

  test("CI whose check runs or statuses could not be read is unmeasured, never the other read's verdict", () => {
    // #3190 review: a failed check-runs read beside a green combined status read as CI success.
    const green = { state: "success", total_count: 1 };
    const runs = { total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] };
    expect(ciFrom(null, green)).toBe("unmeasured");
    expect(ciFrom(runs, null)).toBe("unmeasured");
    expect(ciFrom(runs, green)).toBe("success");
    expect(ciFrom({ total_count: 1, check_runs: [{ status: "completed", conclusion: "failure" }] }, green)).toBe("failure");
  });

  test("the CI rollup: any failure fails, then anything unfinished is pending", () => {
    expect(rollupOf([{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "skipped" }])).toBe("success");
    expect(rollupOf([{ status: "completed", conclusion: "success" }, { status: "in_progress", conclusion: null }])).toBe("pending");
    expect(rollupOf([{ status: "in_progress", conclusion: null }, { status: "completed", conclusion: "cancelled" }])).toBe("failure");
    expect(rollupOf([], { state: "pending", total_count: 0 })).toBeUndefined();
    expect(rollupOf([{ status: "completed", conclusion: "success" }], { state: "failure", total_count: 1 })).toBe("failure");
  });
});

describe("#3055: the text view fits in FLEET_MAX_LINES", () => {
  test("the fixture fleet renders every session, its live helpers and its flags", async () => {
    const lines = renderFleet(await fleetView(readers(), NOW), NOW, "4.0/10");
    expect(lines.length).toBeLessThanOrEqual(FLEET_MAX_LINES);
    expect(lines[0]).toMatch(/^FLEET \d\d:\d\d {2}4 sessions: 1 busy, 1 idle, 1 blocked, 1 waiting {2}load 4\.0\/10$/);
    expect(lines[1]).toBe("NEEDS YOU  bg-9999: blocked; asker: permission: Bash");
    for (const name of ["coord-1", "coord-2", "bg-9999", "asker"]) expect(lines.some(l => l.startsWith(name))).toBe(true);
    expect(lines.find(l => l.startsWith("coord-1"))).toContain("5 helpers, 3 live");
    expect(lines.some(l => l.includes("w1-4102") && l.includes("Ready") && l.includes("PR#4701 draft CI failure"))).toBe(true);
    expect(lines).toContain("FLAGS (4)");
  });

  test("a fleet far larger than the budget still prints at most FLEET_MAX_LINES lines", async () => {
    const big = Array.from({ length: 12 }, (_, i) => ({ kind: "interactive", sessionId: `${String(i).padStart(8, "0")}-x`, name: `s-${i}`, status: "busy", cwd: "/work" }));
    const team = JSON.stringify({ members: Array.from({ length: 30 }, (_, i) => ({ name: `h-${5000 + i}`, agentType: "general-purpose", cwd: "/work/wt-2802" })) });
    const activity = new Map(Array.from({ length: 30 }, (_, i) => [`h-${5000 + i}`, NOW - i * 1000]));
    const r = readers({
      agents: () => JSON.stringify(big),
      teamConfig: () => team,
      transcript: async () => ({ cwd: "/work/wt-2802", heard: new Map() }),
      helperActivity: () => activity,
      // Every helper's issue is open and in Ready, so every live helper is also a flag.
      tracker: async (repo, _dirs, wanted) => trackerFrom(repo, { openIssues: [...wanted].map(n => issue(n)), pulls: [], board: [...wanted].map(n => card(n, "Ready")), fetched: [], ci: new Map() }, wanted),
    });
    const view = await fleetView(r, NOW);
    expect(view.sessions).toHaveLength(12);
    expect(view.flags.length).toBeGreaterThan(FLAG_LINES);
    const lines = renderFleet(view, NOW);
    expect(lines.length).toBe(FLEET_MAX_LINES);
    // Every session still has its line, and the overflow is named, not dropped.
    for (const s of big) expect(lines.some(l => l.startsWith(s.name + " "))).toBe(true);
    expect(lines).toContain(`  +${view.flags.length - FLAG_LINES} more (--json)`);
  });

  test("more sessions than lines: the rest are counted, never silently cut", () => {
    const sessions = Array.from({ length: 50 }, (_, i) => ({ name: `s-${i}`, status: "idle", helpers: [] }));
    const lines = renderFleet({ sessions, flags: [], needsYou: [], unmeasured: [] }, NOW);
    expect(lines.length).toBeLessThanOrEqual(FLEET_MAX_LINES);
    const more = lines.find(l => /^\+\d+ more sessions/.test(l))!;
    const shown = lines.filter(l => l.startsWith("s-")).length;
    expect(Number(more.match(/^\+(\d+)/)![1]) + shown).toBe(50);
  });
});

describe("#3055: rungate fleet-view is a registered command that runs its script", () => {
  test("the registry names lib/fleet-view.ts", () => {
    expect(CLI_COMMANDS["fleet-view"]!.script).toBe("lib/fleet-view.ts");
  });

  test("dispatched with no claude on PATH, it runs and refuses UNMEASURED", () => {
    // An empty PATH reaches main(), the one place the exit status is chosen, without reading this machine's sessions.
    const empty = mkdtempSync(join(tmpdir(), "rungate-fleet-path-"));
    try {
      const r = spawnSync(process.execPath, [join(ROOT, "bin", "rungate.ts"), "fleet-view"], {
        encoding: "utf-8",
        env: { ...process.env, PATH: empty },
        timeout: 60_000,
      });
      expect(FLEET_UNMEASURED_EXIT).not.toBe(0);
      expect(r.status, r.stderr).toBe(FLEET_UNMEASURED_EXIT);
      expect(r.stderr).toContain("UNMEASURED: claude agents --json could not be read");
      expect(r.stdout).toBe("");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
