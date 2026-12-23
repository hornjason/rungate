/**
 * The upgrade-reach reading (#4157, ADR-050 Decision 5), on planted registry
 * and pull-request pages. Nothing here reads the network.
 *
 * The criterion this reading is the run proof for is deliberately not named in
 * a title or a comment: a test naming it would be credited as covering it, and
 * it is `needs: run`, whose proof is the command's own output. The record
 * cases use a fixture id in the 9000 range, in a temp spec.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import {
  channelReleases,
  compareVersions,
  namedIssues,
  pinMoveInPatch,
  reachProofText,
  readUpgradeReach,
  recordReachProof,
  type ConsumerInput,
  type PinMove,
  type ReachInput,
  type Release,
} from "../lib/upgrade-reach-reading.ts";
import { flipCheckboxes, withProofLine } from "../scripts/sync-sc-status.ts";

const FG = "hornjason/fleetglass";
const ASA = "hornjason/asaCommandCenter";
const SINCE = "2026-12-03T00:00:00Z";
const UNTIL = "2026-12-20T00:00:00Z";

const REL: Release[] = [
  { version: "0.8.60", publishedAt: "2026-12-05T10:00:00Z" },
  { version: "0.8.61-rc.0", publishedAt: "2026-12-07T10:00:00Z" },
  { version: "0.8.61", publishedAt: "2026-12-08T10:00:00Z" },
];

function mv(number: number, to: string, author: string, labels: string[] = [], issues: number[] = []): PinMove {
  return { number, mergedAt: "2026-12-08T12:00:00Z", author, labels, from: null, to, issues };
}

function consumer(name: string, moves: readonly PinMove[] | null, over: Partial<ConsumerInput> = {}): ConsumerInput {
  return { name, channel: "latest", moves, pageFilled: false, limit: 200, ...over };
}

function input(over: Partial<ReachInput> = {}): ReachInput {
  // The lane's login is a fixture here: the library has none built in (#5151).
  return { since: SINCE, until: UNTIL, releases: REL, consumers: [], laneLogin: "lane-bot", ...over };
}

/** Today's shape, from #4157's measurement: every pin move a lane pull request with no label. */
const TODAY: ReachInput = input({
  consumers: [
    consumer(FG, [mv(232, "0.8.61-rc.0", "lane-bot", [], [204]), mv(267, "0.8.61", "lane-bot")]),
    consumer(ASA, [
      mv(2788, "0.8.57", "lane-bot", [], [2787]),
      mv(2801, "0.8.58", "lane-bot"),
      mv(2807, "0.8.59", "lane-bot"),
      mv(2844, "0.8.61", "lane-bot"),
    ]),
  ],
});

const UPGRADED: ReachInput = input({
  consumers: [
    consumer(FG, [mv(300, "0.8.60", "lane-bot", ["rungate-upgrade"]), mv(301, "0.8.61", "lane-bot", ["rungate-upgrade"])]),
    consumer(ASA, [mv(900, "0.8.60", "lane-bot", ["rungate-upgrade"]), mv(901, "0.8.61", "lane-bot", ["rungate-upgrade"])]),
  ],
});

describe("the reading over planted pages", () => {
  test("today's shape is SHORT and names each failing row and each hand-filed issue", () => {
    const r = readUpgradeReach(TODAY);
    expect(r.reading).toBe("SHORT");
    expect(r.failing).toContain("hornjason/fleetglass 0.8.61: HAND (#267)");
    expect(r.failing).toContain("hornjason/asaCommandCenter 0.8.61: HAND (#2844)");
    expect(r.failing.some((f) => f.startsWith("hornjason/fleetglass 0.8.60: SKIPPED"))).toBe(true);
    expect(r.failing.some((f) => f.startsWith("hornjason/asaCommandCenter 0.8.60: SKIPPED"))).toBe(true);
    expect(r.issues.get(FG)).toEqual([204]);
    expect(r.issues.get(ASA)).toEqual([2787]);
    // The row count is the release count x the consumer count: nothing was dropped.
    expect(r.rows).toHaveLength(4);
  });

  test("two UPGRADE releases on both consumers and no issue is MET", () => {
    const r = readUpgradeReach(UPGRADED);
    expect(r.reading).toBe("MET");
    expect(r.rows.map((x) => x.value)).toEqual(["UPGRADE", "UPGRADE", "UPGRADE", "UPGRADE"]);
    expect(r.failing).toEqual([]);
  });

  test("an issue named by a HAND pin-moving pull request is SHORT even when every owed row is UPGRADE", () => {
    const withIssue = input({
      consumers: [
        consumer(FG, [mv(299, "0.8.59", "someone", [], [555]), mv(300, "0.8.60", "lane-bot", ["rungate-upgrade"]), mv(301, "0.8.61", "lane-bot", ["rungate-upgrade"])]),
        UPGRADED.consumers[1]!,
      ],
    });
    const r = readUpgradeReach(withIssue);
    expect(r.reading).toBe("SHORT");
    expect(r.failing.join("\n")).toContain("#555");
  });

  test("an issue quoted by an UPGRADE or RENOVATE pull request is not a bump filed by hand", () => {
    const quoted = input({
      consumers: [
        consumer(FG, [mv(300, "0.8.60", "renovate[bot]", [], [3791]), mv(301, "0.8.61", "lane-bot", ["rungate-upgrade"], [4001])]),
      ],
    });
    const r = readUpgradeReach(quoted);
    expect(r.issues.get(FG)).toEqual([]);
    expect(r.failing.join("\n")).not.toContain("#3791");
    expect(r.failing.join("\n")).not.toContain("#4001");
  });

  test("the verdict reads the FIRST two releases in the window, so a HAND release among three is not skipped", () => {
    const rel: Release[] = [
      { version: "0.8.59", publishedAt: "2026-12-04T10:00:00Z" },
      { version: "0.8.60", publishedAt: "2026-12-05T10:00:00Z" },
      { version: "0.8.61", publishedAt: "2026-12-08T10:00:00Z" },
    ];
    const moves = [mv(300, "0.8.59", "someone"), mv(301, "0.8.60", "lane-bot", ["rungate-upgrade"]), mv(302, "0.8.61", "lane-bot", ["rungate-upgrade"])];
    const r = readUpgradeReach(input({ releases: rel, consumers: [consumer(FG, moves)] }));
    expect(r.rows.map((x) => [x.version, x.owed])).toEqual([["0.8.59", true], ["0.8.60", true], ["0.8.61", false]]);
    expect(r.reading).toBe("SHORT");
    expect(r.failing).toContain("hornjason/fleetglass 0.8.59: HAND (#300)");
  });

  test("the label alone is not enough: a labelled pull request from another login is HAND", () => {
    const r = readUpgradeReach(input({ consumers: [consumer(FG, [mv(1, "0.8.60", "someone", ["rungate-upgrade"]), mv(2, "0.8.61", "someone", ["rungate-upgrade"])])] }));
    expect(r.rows.map((x) => x.value)).toEqual(["HAND", "HAND"]);
  });

  test("RENOVATE is reported apart and does not count as through the upgrade command", () => {
    const r = readUpgradeReach(
      input({ consumers: [consumer(FG, [mv(1, "0.8.60", "renovate[bot]"), mv(2, "0.8.61", "lane-bot", ["rungate-upgrade"])])] }),
    );
    expect(r.rows.map((x) => x.value)).toEqual(["RENOVATE", "UPGRADE"]);
    expect(r.reading).toBe("SHORT");
  });

  test("two pull requests to one version read the earliest, whatever order they arrive in", () => {
    const early = { ...mv(10, "0.8.61", "lane-bot", ["rungate-upgrade"]), mergedAt: "2026-12-08T10:00:00Z" };
    const late = { ...mv(11, "0.8.61", "someone"), mergedAt: "2026-12-09T10:00:00Z" };
    const prior = mv(9, "0.8.60", "lane-bot", ["rungate-upgrade"]);
    for (const moves of [[prior, early, late], [late, early, prior]]) {
      const r = readUpgradeReach(input({ consumers: [consumer(FG, moves)] }));
      expect(r.rows.find((x) => x.version === "0.8.61")).toMatchObject({ value: "UPGRADE", pr: 10 });
    }
  });

  test("a pin still below a release reads NOT_REACHED, never UPGRADE", () => {
    const r = readUpgradeReach(input({ consumers: [consumer(FG, [mv(1, "0.8.60", "lane-bot", ["rungate-upgrade"])])] }));
    expect(r.rows.map((x) => x.value)).toEqual(["UPGRADE", "NOT_REACHED"]);
    expect(r.reading).toBe("SHORT");
  });

  test("a consumer on next reads the candidate too, and the verdict reads its first two", () => {
    const moves = [mv(1, "0.8.60", "lane-bot", ["rungate-upgrade"]), mv(2, "0.8.61-rc.0", "lane-bot", ["rungate-upgrade"])];
    const r = readUpgradeReach(input({ consumers: [consumer(FG, moves, { channel: "next" })] }));
    expect(r.rows.map((x) => [x.version, x.owed])).toEqual([["0.8.60", true], ["0.8.61-rc.0", true], ["0.8.61", false]]);
    expect(r.reading).toBe("MET");
  });
});

describe("UNMEASURED is never MET", () => {
  test("one release in the window", () => {
    const r = readUpgradeReach({ ...UPGRADED, releases: [REL[2]!] });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.reason).toContain("owes 2");
  });

  test("no release in the window", () => {
    expect(readUpgradeReach({ ...UPGRADED, releases: [] }).reading).toBe("UNMEASURED");
  });

  test("an unreadable registry", () => {
    const r = readUpgradeReach({ ...UPGRADED, releases: null });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.reason).toContain("registry");
  });

  test("a consumer whose pull requests could not be read", () => {
    const r = readUpgradeReach(input({ consumers: [UPGRADED.consumers[0]!, consumer(ASA, null)] }));
    expect(r.reading).toBe("UNMEASURED");
    expect(r.reason).toContain(ASA);
  });

  test("a page that filled its limit is refused, not read as the whole window", () => {
    const r = readUpgradeReach(input({ consumers: [consumer(FG, UPGRADED.consumers[0]!.moves, { pageFilled: true, limit: 2 })] }));
    expect(r.reading).toBe("UNMEASURED");
    expect(r.reason).toContain("limit of 2");
  });

  test("a release that is not a version, or has no publish time, is UNMEASURED and does not throw", () => {
    const r = readUpgradeReach({ ...UPGRADED, releases: [...REL, { version: "banana", publishedAt: "2026-12-08T10:00:00Z" }] });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.reason).toContain("banana");
    expect(readUpgradeReach({ ...UPGRADED, releases: [...REL, { version: "0.8.62", publishedAt: "soon" }] }).reading).toBe("UNMEASURED");
  });

  test("no consumer named", () => {
    expect(readUpgradeReach(input()).reading).toBe("UNMEASURED");
  });

  test("#5151: no lane login is UNMEASURED naming board.pipelineAccount, never a built-in account", () => {
    // The same pull requests read MET with the lane set, so only the missing login moves the reading.
    expect(readUpgradeReach(UPGRADED).reading).toBe("MET");
    for (const laneLogin of [undefined, "", "   "]) {
      const r = readUpgradeReach({ ...UPGRADED, laneLogin });
      expect(r.reading).toBe("UNMEASURED");
      expect(r.reason).toContain("board.pipelineAccount");
    }
  });

  test("#5151: a lane login that is not the one that opened the pull requests reads none of them as the lane's", () => {
    expect(readUpgradeReach({ ...UPGRADED, laneLogin: "someone-else" }).reading).not.toBe("MET");
  });
});

describe("the mutant: a reading that treats HAND as UPGRADE", () => {
  const source = readFileSync(resolve(import.meta.dir, "../lib/upgrade-reach-reading.ts"), "utf8");

  test("the classifier ends in exactly one HAND return, so the mutant is one edit", () => {
    expect(source.split('return "HAND";').length - 1).toBe(1);
  });

  test("today's case goes green under the mutant, and red (SHORT) under the real reading", async () => {
    const dir = mkdtempSync(join(tmpdir(), "upgrade-reach-mutant-"));
    const mutantPath = join(dir, "mutant.ts");
    const realImport = resolve(import.meta.dir, "../lib/pre-pr-evidence-reading.ts");
    // The mutant lives outside lib/, so its one relative import is rewritten to an absolute path.
    const mutant = source
      .replace('return "HAND";', 'return "UPGRADE";')
      .replace('"./pre-pr-evidence-reading.ts"', JSON.stringify(realImport));
    expect(mutant).not.toBe(source);
    writeFileSync(mutantPath, mutant);
    const mod = (await import(mutantPath)) as { readUpgradeReach: typeof readUpgradeReach };
    // The mutant read the rows as UPGRADE where the real one reads HAND, so the case can fail.
    const mutated = mod.readUpgradeReach(TODAY);
    expect(mutated.rows.filter((x) => x.value === "UPGRADE").length).toBeGreaterThan(0);
    // And the case's own assertion goes red under it: the two HAND rows no longer fail.
    expect(mutated.failing).not.toContain("hornjason/fleetglass 0.8.61: HAND (#267)");
    expect(mutated.failing).not.toContain("hornjason/asaCommandCenter 0.8.61: HAND (#2844)");
    expect(readUpgradeReach(TODAY).rows.filter((x) => x.value === "UPGRADE")).toHaveLength(0);
    expect(readUpgradeReach(TODAY).reading).toBe("SHORT");
  });
});

describe("the parsers", () => {
  test("semver order puts a candidate below its final", () => {
    expect(compareVersions("0.8.61-rc.0", "0.8.61")).toBe(-1);
    expect(compareVersions("0.8.61-rc.0", "0.8.60")).toBe(1);
    expect(compareVersions("0.8.61", "0.8.61")).toBe(0);
    expect(compareVersions("latest", "0.8.61")).toBeNull();
  });

  test("a packument yields the channel's releases inside the window, oldest first", () => {
    const packument = {
      time: {
        created: "2026-01-01T00:00:00Z",
        modified: "2026-12-09T00:00:00Z",
        "0.8.59": "2026-12-01T00:00:00Z",
        "0.8.61": "2026-12-08T10:00:00Z",
        "0.8.61-rc.0": "2026-12-07T10:00:00Z",
        "0.8.60": "2026-12-05T10:00:00Z",
      },
      versions: { "0.8.59": {}, "0.8.60": {}, "0.8.61-rc.0": {}, "0.8.61": {} },
    };
    const w = { since: SINCE, until: UNTIL };
    expect(channelReleases(packument, "latest", w)!.map((r) => r.version)).toEqual(["0.8.60", "0.8.61"]);
    expect(channelReleases(packument, "next", w)!.map((r) => r.version)).toEqual(["0.8.60", "0.8.61-rc.0", "0.8.61"]);
    expect(channelReleases("nope", "latest", w)).toBeNull();
    expect(channelReleases({ time: {} }, "latest", w)).toBeNull();
  });

  test("a pin move is read from the patch, and a patch that leaves the pin alone reads null", () => {
    const moved = '@@ -3,3 +3,3 @@\n-    "rungate": "^0.8.59",\n+    "rungate": "0.8.61",\n';
    expect(pinMoveInPatch(moved)).toEqual({ from: "0.8.59", to: "0.8.61" });
    expect(pinMoveInPatch('+    "other": "1.0.0",\n')).toBeNull();
    expect(pinMoveInPatch('-    "rungate": "0.8.61",\n+    "rungate": "0.8.61",\n')).toBeNull();
    for (const spec of ["latest", ">=0.8.61", "file:../x", "next"]) {
      expect(pinMoveInPatch(`-    "rungate": "^0.8.60",\n+    "rungate": "${spec}",\n`)).toBe("unreadable");
    }
  });

  test("issues come from the closing references and from #N in the body, not from a repo-qualified reference", () => {
    expect(namedIssues("Bumps for #204 and see owner/repo#99 and #7", [12])).toEqual([7, 12, 204]);
  });
});

describe("recording", () => {
  const FIXTURE = "SC-9301";
  const SPEC = `- [ ] ${FIXTURE}: a needs-run fixture criterion (behavioral)\n      needs: run\n`;

  function run(reading: ReturnType<typeof readUpgradeReach>) {
    const dir = mkdtempSync(join(tmpdir(), "upgrade-reach-record-"));
    const specsDir = join(dir, "specs");
    spawnSync("mkdir", ["-p", specsDir]);
    writeFileSync(join(specsDir, "FIXTURE-SPEC.md"), SPEC);
    const done = recordReachProof({
      reading,
      criterion: FIXTURE,
      consumerArgs: [FG, `${ASA}@next`],
      date: "2026-12-21",
      specText: SPEC,
      writer: withProofLine,
      flip: (id, proof) => flipCheckboxes("FIXTURE-SPEC.md", [id], specsDir, false, new Map([[id, proof]])),
    });
    return { done, spec: readFileSync(join(specsDir, "FIXTURE-SPEC.md"), "utf8") };
  }

  test("a MET reading writes the proved-by line naming both ends and every consumer", () => {
    const { done, spec } = run(readUpgradeReach(UPGRADED));
    expect("proof" in done).toBe(true);
    const proof = (done as { proof: string }).proof;
    expect(proof).toBe(
      `run 2026-12-21 bun scripts/upgrade-reach-reading.ts --since ${SINCE} --until ${UNTIL} --consumer ${FG} --consumer ${ASA}@next`,
    );
    expect(spec).toContain(`- [x] ${FIXTURE}:`);
    expect(spec).toContain(`proved-by: ${proof}`);
  });

  test("the recorded command carries the flags a re-run reads differently under", () => {
    const text = reachProofText(readUpgradeReach(UPGRADED), "2026-12-21", [FG], ["--limit 900", "--lane-login lane-bot"]);
    expect(text).toContain(`--consumer ${FG} --limit 900 --lane-login lane-bot`);
  });

  test("a SHORT reading writes nothing", () => {
    const { done, spec } = run(readUpgradeReach(TODAY));
    expect(done).toEqual({ refusal: expect.stringContaining("only MET is recorded") });
    expect(spec).toBe(SPEC);
  });

  test("an UNMEASURED reading writes nothing", () => {
    const { done, spec } = run(readUpgradeReach({ ...UPGRADED, releases: null }));
    expect("refusal" in done).toBe(true);
    expect(spec).toBe(SPEC);
  });
});

describe("the script", () => {
  const script = resolve(import.meta.dir, "../scripts/upgrade-reach-reading.ts");

  test("no --since is a refusal that exits non-zero and names the missing window", () => {
    const r = spawnSync("bun", [script, "--consumer", FG], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("UNMEASURED: --since is required");
  });

  test("no --consumer is a refusal", () => {
    const r = spawnSync("bun", [script, "--since", "2026-12-03"], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--consumer");
  });

  test("a registry nobody answers is UNMEASURED and exits non-zero, never a reading", () => {
    const r = spawnSync("bun", [script, "--since", "2026-12-03", "--consumer", FG, "--registry", "http://127.0.0.1:1"], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("UNMEASURED");
  });
});
