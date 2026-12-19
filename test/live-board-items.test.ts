/**
 * ADR-042 Decision 1, row 1 (#3666): which done items read the live board is
 * ONE decision, held here as data, and the run's event decides whether the
 * suite executes them.
 *
 * `readsLiveBoard` (a reading of the command text) is the cross-check, not the
 * decider: it over-matched a tree-only item that greps `scripts/board-conformance.ts`
 * and under-matched a chained verify that names `--list-readings` beside a live
 * reading. The set below is pinned to the 11 IDs the ADR names, so a change to
 * it needs a reviewed diff.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { AGENT_TEST_RUN_ENV, LIVE_BOARD_ITEM_IDS, currencyCaseRuns, RELEASE_REHEARSAL_WORKFLOW, decideLiveBoard, isLiveBoardItem, liveBoardRunMode, mergeBaseReadApplies } from "../lib/live-board-items";
import { readsLiveBoard } from "../lib/stage-ladder";

interface PlanItem {
  id: string;
  done: boolean;
  verify: string | null;
  scope?: string;
}
const plan = JSON.parse(readFileSync("project-state.json", "utf-8")) as { stages: { items: PlanItem[] }[] };
const items = plan.stages.flatMap(s => s.items);

describe("SC-2841: the classification is data, pinned to the IDs the ADR names", () => {
  test("the set equals B1, B2, B3, B4, B6, E1, E2, E3, E4, F1, F2 — adding or dropping one is a reviewed diff", () => {
    expect([...LIVE_BOARD_ITEM_IDS].sort()).toEqual(
      ["B1", "B2", "B3", "B4", "B6", "E1", "E2", "E3", "E4", "F1", "F2"].sort(),
    );
    expect(new Set(LIVE_BOARD_ITEM_IDS).size, "an id listed twice hides a dropped one").toBe(LIVE_BOARD_ITEM_IDS.length);
  });

  test("isLiveBoardItem reads the set: an id it names is live, any other is not", () => {
    expect(isLiveBoardItem("B1")).toBe(true);
    expect(isLiveBoardItem("F2")).toBe(true);
    expect(isLiveBoardItem("B5")).toBe(false);
    expect(isLiveBoardItem("X1")).toBe(false);
  });

  test("cross-check, both ways, on the live plan: every item readsLiveBoard matches is in the set, and every item in the set is matched", () => {
    const matched = items.filter(i => i.done && i.scope !== "machine" && i.verify && readsLiveBoard(i.verify)).map(i => i.id);
    expect(matched.length, "the plan holds no live-board item, so this case witnessed nothing").toBeGreaterThan(0);
    for (const id of matched) expect(isLiveBoardItem(id), `${id} reads the board by its command and is not in LIVE_BOARD_ITEM_IDS`).toBe(true);
    for (const id of LIVE_BOARD_ITEM_IDS) {
      const item = items.find(i => i.id === id);
      expect(item, `${id} is in LIVE_BOARD_ITEM_IDS and is not in the plan`).toBeDefined();
      expect(item!.verify && readsLiveBoard(item!.verify), `${id} is in LIVE_BOARD_ITEM_IDS and its command does not read the board`).toBe(true);
    }
  });
});

describe("SC-2841: readsLiveBoard reads the command position, not the text", () => {
  test("a tree-only item that greps scripts/board-conformance.ts is not live", () => {
    expect(readsLiveBoard("grep -q 'board-conformance' scripts/board-conformance.ts")).toBe(false);
    expect(readsLiveBoard("grep -q 'x' scripts/board-conformance.ts && test -f lib/board-conformance.ts")).toBe(false);
  });

  test("a chained verify that runs a live reading AND names --list-readings is live, whichever comes first", () => {
    const live = "bun bin/rungate.ts board-conformance --produce --reading milestones";
    const list = "bun bin/rungate.ts board-conformance --list-readings";
    expect(readsLiveBoard(`${live} && ${list} | grep -q milestones`)).toBe(true);
    expect(readsLiveBoard(`${list} | grep -q milestones && ${live}`)).toBe(true);
    expect(readsLiveBoard(`out=$(${list}) && for r in a b; do ${live} --reading "$r" || exit 1; done`)).toBe(true);
  });

  test("the commands that do not open a board connection are not live", () => {
    expect(readsLiveBoard("bun bin/rungate.ts board-conformance --list-readings")).toBe(false);
    expect(readsLiveBoard('bun test test/board-conformance.test.ts -t "x" 2>&1 | grep -q pass')).toBe(false);
    expect(readsLiveBoard("grep -q 'rungate board-conformance' SUCCESS.md")).toBe(false);
    expect(readsLiveBoard("out=$(bun bin/rungate.ts board-conformance --list-readings) && echo ok")).toBe(false);
    expect(readsLiveBoard("true")).toBe(false);
  });

  test("the spellings a verify may use at command position are live too", () => {
    const live = "bin/rungate.ts board-conformance --produce";
    expect(readsLiveBoard(`bun run ${live}`)).toBe(true);
    expect(readsLiveBoard(`bun ./${live}`)).toBe(true);
    expect(readsLiveBoard(`timeout 60 bun ${live}`)).toBe(true);
    expect(readsLiveBoard(`FOO=bar bun ${live}`)).toBe(true);
    expect(readsLiveBoard(`if true; then bun ${live}; else bun ${live}; fi`)).toBe(true);
    expect(readsLiveBoard("rungate board-conformance --produce")).toBe(true);
    expect(readsLiveBoard("bunx rungate board-conformance --produce")).toBe(true);
    expect(readsLiveBoard("rungate board-conformance --list-readings")).toBe(false);
  });

  test("the live forms are live", () => {
    expect(readsLiveBoard("bun bin/rungate.ts board-conformance --repo hornjason/rungate")).toBe(true);
    expect(readsLiveBoard("bun scripts/board-conformance.ts --produce")).toBe(true);
  });
});

describe("SC-2841: release.yml's suite is not handed the board token, and ci.yml's still is", () => {
  const stepEnv = (yml: string): string => {
    const at = yml.indexOf("- run: bun test\n");
    expect(at, "release.yml has no `- run: bun test` step, so this case witnessed nothing").toBeGreaterThan(-1);
    const rest = yml.slice(at);
    const next = rest.indexOf("\n      - ", 10);
    return next === -1 ? rest : rest.slice(0, next);
  };

  test("the release `bun test` step sets no RUNGATE_BOARD_TOKEN", () => {
    const step = stepEnv(readFileSync(".github/workflows/release.yml", "utf-8"));
    expect(step).toContain("GITHUB_TOKEN: ${{ github.token }}");
    expect(step, "release.yml hands the suite the board PAT again").not.toMatch(/^\s*RUNGATE_BOARD_TOKEN:/m);
  });

  test("the extraction reads a step that can fail: a workflow that does hand the token is seen", () => {
    const planted = "      - run: bun test\n        env:\n          RUNGATE_BOARD_TOKEN: x\n      - run: other\n";
    expect(stepEnv(planted)).toMatch(/^\s*RUNGATE_BOARD_TOKEN:/m);
  });

  test("ci.yml still hands it: a pull request that changes the board pipeline keeps the live readings (ADR-042 Decision 4)", () => {
    expect(readFileSync(".github/workflows/ci.yml", "utf-8")).toContain("RUNGATE_BOARD_TOKEN: ${{ secrets.RUNGATE_PROJECT_TOKEN }}");
  });
});

describe("SC-2841: the run's event decides whether the suite executes the live items", () => {
  test("a push (to main, or a tag push — release.yml) skips them", () => {
    expect(liveBoardRunMode({ GITHUB_EVENT_NAME: "push" }).mode).toBe("skip");
  });

  test("a merge_group run skips them: the pull request was measured against its own diff when it was queued", () => {
    expect(liveBoardRunMode({ GITHUB_EVENT_NAME: "merge_group" }).mode).toBe("skip");
  });

  test("the release rehearsal skips them, and a dispatched ci.yml run does not", () => {
    const rehearsal = { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_WORKFLOW: RELEASE_REHEARSAL_WORKFLOW };
    expect(liveBoardRunMode(rehearsal).mode).toBe("skip");
    // ci.yml's workflow_dispatch trigger (#940) re-runs a pull request's own `test`: not skipped.
    expect(liveBoardRunMode({ GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_WORKFLOW: "CI" }).mode).toBe("run");
  });

  test("RELEASE_REHEARSAL_WORKFLOW is the `name:` of release-rehearsal.yml, and that workflow hands the suite no board PAT", () => {
    const yml = readFileSync(".github/workflows/release-rehearsal.yml", "utf-8");
    expect(yml).toMatch(new RegExp(`^name: ${RELEASE_REHEARSAL_WORKFLOW}$`, "m"));
    expect(yml, "the rehearsal hands the suite the board PAT again").not.toMatch(/^\s*RUNGATE_BOARD_TOKEN:/m);
  });

  test("a pull_request run leaves the decision to the diff, which is ADR-042 Decision 4 (#3664)", () => {
    expect(liveBoardRunMode({ GITHUB_EVENT_NAME: "pull_request" }).mode).toBe("diff");
  });

  test("a run on an Actions event this does not name executes them as today: a gate that cannot tell does not skip", () => {
    expect(liveBoardRunMode({ GITHUB_EVENT_NAME: "workflow_dispatch" }).mode).toBe("run");
    expect(liveBoardRunMode({ GITHUB_EVENT_NAME: "schedule" }).mode).toBe("run");
  });

  test("#4919: a run with no event and no opt-in skips them, and says which variable and command lift it", () => {
    for (const env of [{}, { GITHUB_EVENT_NAME: "" }]) {
      const r = liveBoardRunMode(env);
      expect(r.mode, JSON.stringify(env)).toBe("skip");
      expect(r.run).toBe(false);
      expect(r.why).toContain("RUNGATE_LIVE_LOGIN");
      expect(r.why).toContain("bun run test:live");
    }
  });

  test("#4919: RUNGATE_LIVE_LOGIN=1 with no event runs them, and the opt-in is \"1\" and nothing else", () => {
    const r = liveBoardRunMode({ RUNGATE_LIVE_LOGIN: "1" });
    expect(r.mode).toBe("run");
    expect(r.run).toBe(true);
    expect(liveBoardRunMode({ RUNGATE_LIVE_LOGIN: "1", GITHUB_EVENT_NAME: "" }).mode).toBe("run");
    for (const v of ["", "0", "true", "yes", "11"]) expect(liveBoardRunMode({ RUNGATE_LIVE_LOGIN: v }).mode, `value ${JSON.stringify(v)}`).toBe("skip");
  });

  test("#4919: the agent-test marker no longer moves the decision (it was the diff, #4497); only the opt-in does", () => {
    const m = { [AGENT_TEST_RUN_ENV]: "1" };
    expect(liveBoardRunMode(m).mode).toBe("skip");
    expect(liveBoardRunMode({ ...m, RUNGATE_LIVE_LOGIN: "1" }).mode).toBe("run");
  });

  test("#4919: a CI event decides before the opt-in and the marker, and neither turns on the merge-base read", () => {
    const m = { [AGENT_TEST_RUN_ENV]: "1", RUNGATE_LIVE_LOGIN: "1" };
    expect(liveBoardRunMode({ ...m, GITHUB_EVENT_NAME: "push" }).mode).toBe("skip");
    expect(liveBoardRunMode({ ...m, GITHUB_EVENT_NAME: "merge_group" }).mode).toBe("skip");
    expect(liveBoardRunMode({ ...m, GITHUB_EVENT_NAME: "workflow_dispatch" }).mode).toBe("run");
    expect(liveBoardRunMode({ ...m, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_WORKFLOW: RELEASE_REHEARSAL_WORKFLOW }).mode).toBe("skip");
    expect(liveBoardRunMode({ ...m, GITHUB_EVENT_NAME: "pull_request" }).mode).toBe("diff");
    expect(liveBoardRunMode({ [AGENT_TEST_RUN_ENV]: "1", GITHUB_EVENT_NAME: "pull_request" }).mode).toBe("diff");
    expect(mergeBaseReadApplies({ RUNGATE_LIVE_LOGIN: "1" }), "an opted-in local run read a merge base").toBe(false);
    // The local skip moves the live items only: a local run keeps the project-state currency comparison.
    expect(currencyCaseRuns({}).run, "the local skip switched the currency comparison off").toBe(true);
    expect(currencyCaseRuns({ ...m }).run).toBe(true);
    expect(currencyCaseRuns({ ...m, GITHUB_EVENT_NAME: "pull_request" }).run).toBe(false);
    expect(mergeBaseReadApplies({ ...m, GITHUB_EVENT_NAME: "pull_request" })).toBe(true);
  });

  test("decideLiveBoard: the event skips without reading a diff, a pull_request takes the diff's decision, anything else runs", () => {
    let reads = 0;
    const diff = () => {
      reads++;
      return { run: false, why: "the diff said skip" };
    };
    for (const env of [{ GITHUB_EVENT_NAME: "push" }, { GITHUB_EVENT_NAME: "merge_group" }, { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_WORKFLOW: RELEASE_REHEARSAL_WORKFLOW }]) {
      expect(decideLiveBoard(env, diff).run, JSON.stringify(env)).toBe(false);
    }
    expect(reads, "a skipped event read the diff anyway").toBe(0);
    expect(decideLiveBoard({ GITHUB_EVENT_NAME: "pull_request" }, diff)).toEqual({ run: false, why: "the diff said skip" });
    expect(reads).toBe(1);
    expect(decideLiveBoard({ GITHUB_EVENT_NAME: "pull_request" }, () => ({ run: true, why: "diff touches board" })).run).toBe(true);
    for (const env of [{ GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_WORKFLOW: "CI" }, { GITHUB_EVENT_NAME: "schedule" }]) {
      expect(decideLiveBoard(env, diff).run, JSON.stringify(env)).toBe(true);
    }
    expect(reads, "an event that does not leave it to the diff read the diff").toBe(1);
    expect(decideLiveBoard({}, diff).run, "a local run with no opt-in ran them").toBe(false);
    expect(decideLiveBoard({ RUNGATE_LIVE_LOGIN: "1" }, diff).run).toBe(true);
    expect(reads, "a local run read the diff").toBe(1);
  });

  test("`run` is false for a skip and for nothing else — it is the field verifyDoneItems reads", () => {
    for (const [event, run] of [["push", false], ["merge_group", false], ["workflow_dispatch", true], ["pull_request", true], ["schedule", true], ["", false]] as const) {
      expect(liveBoardRunMode({ GITHUB_EVENT_NAME: event }).run, event || "no event").toBe(run);
    }
  });

  test("every mode says why, so a skip is printed and never silent", () => {
    for (const e of ["push", "merge_group", "pull_request", "workflow_dispatch", ""]) {
      expect(liveBoardRunMode({ GITHUB_EVENT_NAME: e }).why.length).toBeGreaterThan(10);
    }
  });
});
