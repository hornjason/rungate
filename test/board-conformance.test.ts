/**
 * `rungate board-conformance` — the plan's terminal condition, and the
 * proof that it can refuse.
 *
 * Item B5 of the ladder in `project-state.json`. Five of Stage B's six
 * items and the overall goal all run this one command, so a skeleton that
 * exits 0 turns the whole plan green in a single commit. That is the
 * "green on the exit code, witnessing the wrong mechanism" shape in
 * `.claude/rules/checks-must-be-able-to-fail.md`, aimed at the instrument
 * that measures everything else.
 *
 * ## What was broken to prove these can fail
 *
 * Every refusal below runs TWICE on the same planted input: against the
 * real script, and against a mutant copy whose single `REFUSE_EXIT = 1` is
 * rewritten to `0`. Real must refuse, mutant must not. A case that later
 * passes for some unrelated reason is then distinguishable from one that
 * is genuinely catching something — which a one-sided assertion is not.
 *
 * Two properties the mutant depends on are asserted rather than assumed:
 * `REFUSE_EXIT` is assigned exactly once (an inlined `process.exit(1)`
 * elsewhere would survive the mutation and hold a case up), and the script
 * has no relative imports (the mutant runs from a temp directory, and a
 * module-resolution failure exits non-zero and reads as a refusal).
 *
 * And every reading is planted in both directions — a short board AND a
 * complete one — so "it refuses" is never satisfied by a reading that
 * refuses unconditionally.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { spawnSync } from "child_process";
import {
  BOARD_SNAPSHOT_DIR_ENV,
  DEFAULT_PRODUCER,
  keptBoardPath,
  OFFENDERS_SHOWN,
  READINGS,
  READING_NAMES,
  REFUSE_EXIT,
  MEASURED_SHORT_MARKER,
  PRODUCE_TIMEOUT_MS,
  conformant,
  declaredWorkUnaccounted,
  engineFinished,
  formatReading,
  produceBoard,
  readSnapshotText,
  takeReading,
  takeReadings,
  type BoardSnapshot,
  type Flags,
} from "../scripts/board-conformance.ts";
import { refusalExcerpt } from "../lib/stage-ladder";
import { CLI_COMMANDS } from "../lib/cli-commands";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts/board-conformance.ts");
const source = readFileSync(SCRIPT, "utf-8");

let SCRATCH: string;
let MUTANT: string;
/** The mutant's TEXT, so a staged copy can be built from it too. */
let MUTATED: string;

beforeAll(() => {
  SCRATCH = mkdtempSync(join(tmpdir(), "board-conformance-"));
  MUTANT = join(SCRATCH, "mutant-board-conformance.ts");
  MUTATED = source.replace(/REFUSE_EXIT\s*=\s*1\b/, "REFUSE_EXIT = 0");
  if (MUTATED === source) throw new Error("could not build the mutant: no `REFUSE_EXIT = 1` in scripts/board-conformance.ts");
  writeFileSync(MUTANT, MUTATED);
});

/**
 * A copy of the command beside a stand-in producer, in a directory of its
 * own.
 *
 * The producer is reached through `import.meta.dir`, so this is the only
 * way to run the real `--produce` path against a source the case can
 * predict — and, since #1718 made a bare run produce, the only way to run
 * a bare one without reaching the live API from inside the suite.
 *
 * It takes the command's TEXT rather than assuming the real one, so the
 * mutant can be staged against the identical producer. A mutation contrast
 * whose two sides have different producers is not a contrast about the
 * mutation.
 */
const stageAs = (text: string, producer: string): string => {
  const dir = mkdtempSync(join(SCRATCH, "staged-"));
  writeFileSync(join(dir, "board-conformance.ts"), text);
  writeFileSync(join(dir, "board-snapshot.ts"), producer);
  return join(dir, "board-conformance.ts");
};

afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

const run = (script: string, args: string[], env: Record<string, string> = {}) => {
  // A bound of its own, so a command that WEDGES fails this suite rather
  // than hanging it. A hung run reports no failures at all, which reads
  // like a clean one to anything watching the count.
  const r = spawnSync("bun", [script, ...args], {
    cwd: ROOT,
    encoding: "utf-8",
    env: { ...process.env, ...env },
    timeout: 45_000,
  });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
};

/**
 * Run one input against the real script and the mutant, and assert that
 * the refusal is what the real one is doing.
 *
 * The mutant assertion is the half that matters: without it, a case passes
 * whenever the command exits non-zero for ANY reason — a crash, a bad
 * argument, a module that failed to load — and reads exactly like a
 * refusal on the merits.
 */
const refuses = (args: string[], why: string) => {
  const real = run(SCRIPT, args);
  expect(real.code, `${why}\nexpected a refusal for [${args.join(" ")}], got ${real.code}\n${real.out}${real.err}`).toBe(REFUSE_EXIT);
  const mutant = run(MUTANT, args);
  expect(
    mutant.code,
    `the mutant (REFUSE_EXIT = 0) still exited ${mutant.code} for [${args.join(" ")}] — this case is not ` +
      `witnessing the refusal under test, it is witnessing something else that also exits non-zero.\n${mutant.err}`,
  ).toBe(0);
};

/** SC-2776: a spec's `board:` declaration opting it in, as the producer carries it. */
const activeBoard = (prefix: string) => ({ scope: "active", settings: { scope: "active", prefix }, problems: [] as string[] });

/** A board where every reading is met, which each case then breaks one of. */
const completeBoard = (): BoardSnapshot => ({
  issues: [
    { number: 1, blockedBy: [], criteriaField: "SC-2618", labels: ["engine"] },
    { number: 2, blockedBy: [1], criteriaField: "SC-2619", labels: ["engine", "bug"] },
  ],
  criteria: [
    { id: "SC-2618", satisfiedByIssue: 1 },
    { id: "SC-2619", satisfiedByIssue: 2 },
    { id: "SC-2620", satisfiedByIssue: null, recordedTrue: true },
  ],
  // Two phases of unequal size, because `milestones` counts CRITERIA and
  // not phases: a fixture with one criterion per phase cannot tell the two
  // denominators apart, and the real board's largest phase holds fourteen.
  phases: [
    { phase: 0, criteria: ["SC-2618", "SC-2619"], milestoneState: "unchanged" },
    { phase: 1, criteria: ["SC-2620"], milestoneState: "unchanged" },
  ],
  // PRESENT and empty — the producer read closed issues and none is named
  // as a blocker. Absent would mean it never looked, which `#1704` makes
  // UNMEASURED; a fixture that omitted it would turn every case in this
  // file into a refusal about the fixture rather than about its subject.
  closedBlockers: [],
  // PRESENT and empty for the same reason — #3415 added the open off-board
  // list, and an absent one is UNMEASURED, so a fixture omitting it would
  // refuse in every case here about the fixture, not its subject.
  openBlockers: [],
  // PRESENT for the same reason as `closedBlockers` above — #1727 moved the
  // queue label out of this file and onto the snapshot, so a fixture that
  // omitted it would make `queue-label` UNMEASURED in every case here and
  // the refusals would be about the fixture rather than their subjects.
  queueLabel: "engine",
  // The three REPOSITORY-WIDE populations — SC-2615, SC-2616, SC-2617.
  // PRESENT for the same reason as the two above.
  // SC-2776: only a spec that opts itself in is measured, so the two
  // planned specs say so; an undeclared one would be out of both sides.
  specPlacements: [
    { path: "specs/A.md", state: "PLANNED", criteria: 2, placed: 2, board: activeBoard("Fix") },
    { path: "specs/B.md", state: "PLANNED", criteria: 1, placed: 1, board: activeBoard("Other") },
    // A NO_CRITERIA spec belongs in the COMPLETE board on purpose. It
    // contributes to neither side of `spec-placement`, and a fixture
    // without one could not tell that from a reading that counts it in the
    // denominator — which would make this control short and every case
    // below it a complaint about the fixture.
    { path: "specs/EMPTY.md", state: "NO_CRITERIA", criteria: 0, placed: 0 },
  ],
  // SC-2734: no spec here is deferred, so the bank is present and empty.
  specDeferrals: [],
  // SC-2776: the config was read, and its engine spec opts itself in with
  // the prefix the config names. Absent would be UNMEASURED.
  engineConfig: { spec: "specs/A.md", prefix: "Fix" },
  // One issue that NAMES, one that DECLARES it serves none. Both are
  // conformant and they are conformant for different reasons, so a reading
  // that credited only one of the two spellings would show up here rather
  // than in whichever case happened to use the other.
  repoIssues: [
    { number: 1, names: ["SC-2618"], servesNone: false },
    { number: 2, names: [], servesNone: true },
    // SC-2783: the three consumer issues below are open issues too.
    { number: 30, names: [], servesNone: true },
    { number: 31, names: [], servesNone: true },
    { number: 32, names: [], servesNone: true },
  ],
  plannedEdges: [{ blocked: 2, blocker: 1, present: true }],
  // #2951: one placed issue whose Files section is its ADR row's Files cell.
  // PRESENT for the same reason as the populations above: absent is
  // UNMEASURED, and the whole-board cases would then report a fixture.
  placedFiles: [
    { issue: 2, outcome: "A placed row", adr: "docs/adr/ADR-9.md", rowFiles: ["lib/a.ts", "test/a.test.ts"], issueFiles: ["test/a.test.ts", "lib/a.ts"] },
  ],
  // SC-2752: one unticked criterion an open issue names, and one open stage
  // item whose `issue` is an open issue — accounted for by the two different
  // routes, so a reading that honoured only one route shows up here.
  declaredWork: [
    { kind: "criterion", id: "SC-2618", source: "specs/A.md" },
    { kind: "stage-item", id: "E2", source: "project-state.json", issue: 2 },
  ],
  // #2223 / E4: every open issue in ANY phase-milestone family. One is the
  // engine's own and one is another family's, so a reading that only looked
  // at `issues` (B4's population) cannot be told apart from this one by the
  // complete board, and has to be by the break below.
  familyIssues: [
    { number: 1, family: "Pipeline", criteriaField: "SC-2618" },
    { number: 7, family: "Convergence", criteriaField: "CRC-B7" },
  ],
  // SC-2783: three consumer issues, each conformant for a different reason —
  // an old one with a verdict marker, an old one with a milestone, and one
  // too young to owe either — so a reading that honoured only one route
  // shows up in the break below rather than here.
  consumerIntake: {
    takenAt: "2026-11-20T00:00:00.000Z",
    issues: [
      { number: 30, createdAt: "2026-11-10T00:00:00.000Z", milestone: null, verdict: "PLACED" },
      { number: 31, createdAt: "2026-11-10T00:00:00.000Z", milestone: "Fix Phase 0", verdict: null },
      { number: 32, createdAt: "2026-11-19T12:00:00.000Z", milestone: null, verdict: null },
    ],
  },
});

/**
 * SC-2783: `consumer-intake` — an issue a consumer filed must not sit
 * unanswered. Older than two days with neither a verdict marker nor a
 * milestone is SHORT, named; a tracker that could not be read is UNMEASURED.
 */
describe("SC-2783: consumer-intake reads an unanswered consumer issue as short", () => {
  const reading = (b: BoardSnapshot) => takeReading(READINGS.find(r => r.name === "consumer-intake")!, b);

  test("the complete board is met: a marker, a milestone, or youth each answers", () => {
    expect(reading(completeBoard()).status).toBe("met");
  });

  test("an old consumer issue with neither a marker nor a milestone is short, and named", () => {
    const b = completeBoard();
    b.consumerIntake!.issues[1]!.milestone = null;
    const r = reading(b);
    expect(r.status).toBe("short");
    expect(r.offenders.join("\n")).toContain("#31");
    expect(r.offenders.join("\n")).not.toContain("#30");
  });

  test("the boundary is two days: exactly two is not overdue, a millisecond past is", () => {
    const b = completeBoard();
    b.consumerIntake!.issues[2]!.createdAt = "2026-11-18T00:00:00.000Z";
    expect(reading(b).status).toBe("met");
    b.consumerIntake!.issues[2]!.createdAt = "2026-11-17T23:59:59.999Z";
    expect(reading(b).status).toBe("short");
  });

  test("a repository with no consumer issues is met over its open issues, not 0 of 0", () => {
    const b = completeBoard();
    b.consumerIntake!.issues = [];
    const r = reading(b);
    expect(r.status).toBe("met");
    expect(r.target).toBe(b.repoIssues!.length);
  });

  test("consumer issues never read is UNMEASURED, not an empty intake", () => {
    const b = completeBoard();
    delete b.consumerIntake;
    expect(reading(b).status).toBe("unmeasured");
  });

  test("a consumer row that is not among the open issues is UNMEASURED, never silently dropped", () => {
    const b = completeBoard();
    b.consumerIntake!.issues.push({ number: 99, createdAt: "2026-11-01T00:00:00.000Z", milestone: null, verdict: null });
    expect(reading(b).status).toBe("unmeasured");
  });

  test("one malformed row unreads the whole intake through the snapshot parser", () => {
    const b = completeBoard() as unknown as Record<string, unknown>;
    (b.consumerIntake as { issues: Record<string, unknown>[] }).issues[0]!.createdAt = "not a date";
    const parsed = readSnapshotText(JSON.stringify(b));
    expect(parsed.board).not.toBeNull();
    expect(reading(parsed.board!).status).toBe("unmeasured");
  });
});

/**
 * SC-2795: `criteria-named` gives a consumer-filed issue the same two days
 * `consumer-intake` gives it (#2589). Inside the window an issue that names
 * nothing is not counted short and is named apart, over a denominator that
 * stays every open issue; past it, it is counted exactly as before. An intake
 * that could not be read graces nobody.
 */
describe("SC-2795: criteria-named does not count a consumer issue short for its first two days", () => {
  const named = (b: BoardSnapshot) => takeReading(READINGS.find(r => r.name === "criteria-named")!, b);
  const intake = (b: BoardSnapshot) => takeReading(READINGS.find(r => r.name === "consumer-intake")!, b);
  /** The complete board plus #40: a consumer issue naming nothing, filed at `createdAt`. */
  const withConsumerIssue = (createdAt: string): BoardSnapshot => {
    const b = completeBoard();
    b.repoIssues!.push({ number: 40, names: [], servesNone: false });
    b.consumerIntake!.issues.push({ number: 40, createdAt, milestone: null, verdict: null });
    return b;
  };

  test("a consumer issue filed a day ago is not counted short, is named apart, and the reading is met", () => {
    const b = withConsumerIssue("2026-11-19T00:00:00.000Z");
    const r = named(b);
    expect(r.status).toBe("met");
    // The denominator stays every open issue (#2592 round 1): the young
    // issue is not a refusal, and it does not shrink the population either.
    expect(r.target).toBe(b.repoIssues!.length);
    expect(r.measured).toBe(b.repoIssues!.length);
    expect(r.graced).toEqual(["#40"]);
    expect(formatReading(r)).toContain("in their first two days, not yet counted (1): #40");
  });

  test("the same issue at three days is counted, short, and named as an offender", () => {
    const b = withConsumerIssue("2026-11-17T00:00:00.000Z");
    const r = named(b);
    expect(r.status).toBe("short");
    expect(r.target).toBe(b.repoIssues!.length);
    expect(r.offenders.join("\n")).toContain("#40");
    expect(r.graced).toEqual([]);
  });

  test("the window is CONSUMER_INTAKE_GRACE_MS: both readings start counting at the same millisecond", () => {
    const edge = withConsumerIssue("2026-11-18T00:00:00.000Z");
    expect(named(edge).status).toBe("met");
    expect(intake(edge).status).toBe("met");
    const past = withConsumerIssue("2026-11-17T23:59:59.999Z");
    expect(named(past).status).toBe("short");
    expect(intake(past).status).toBe("short");
  });

  test("an issue no consumer filed is short at any age — the grace is not an amnesty", () => {
    const b = completeBoard();
    b.repoIssues!.push({ number: 41, names: [], servesNone: false });
    const r = named(b);
    expect(r.status).toBe("short");
    expect(r.offenders.join("\n")).toContain("#41");
    expect(r.graced).toEqual([]);
  });

  test("a young consumer issue that names a criterion or declares none is counted as covered, not graced", () => {
    // #32 on the complete board is young and declares it serves none.
    const b = completeBoard();
    const r = named(b);
    expect(r.status).toBe("met");
    expect(r.target).toBe(b.repoIssues!.length);
    expect(r.graced).toEqual([]);
  });

  test("an intake never read, or read at no time, graces nobody", () => {
    const unread = withConsumerIssue("2026-11-19T00:00:00.000Z");
    delete unread.consumerIntake;
    expect(named(unread).status).toBe("short");
    expect(named(unread).offenders.join("\n")).toContain("#40");

    const noTime = withConsumerIssue("2026-11-19T00:00:00.000Z");
    noTime.consumerIntake!.takenAt = "not a time";
    expect(named(noTime).status).toBe("short");

    const noAge = withConsumerIssue("not a date");
    expect(named(noAge).status).toBe("short");
  });

  test("a board whose only open issue is inside the window is met 1 of 1, never 0 of 0", () => {
    // #2592 round 1: denominating over the ungraced issues alone made this
    // board 0 of 0, which this frame reads as UNMEASURED — a failing gate.
    const b = completeBoard();
    b.repoIssues = [{ number: 40, names: [], servesNone: false }];
    b.consumerIntake!.issues = [{ number: 40, createdAt: "2026-11-19T00:00:00.000Z", milestone: null, verdict: null }];
    const r = named(b);
    expect(r.status).toBe("met");
    expect([r.measured, r.target]).toEqual([1, 1]);
    expect(r.graced).toEqual(["#40"]);
  });

  test("a met reading with nobody in the window prints no grace line", () => {
    expect(formatReading(named(completeBoard()))).not.toContain("not yet counted");
  });
});

/**
 * #4233: a release final's worktree is the last candidate's tag, older than
 * main. An issue placed during the soak cites a criterion only origin/main's
 * specs carry, so the tree's own sweep reads it as naming nothing. The producer
 * records those ids as `namesOnMain`; `criteria-named` counts them named and
 * says which it took from main. A criterion in neither spec still reads short.
 */
describe("#4233: criteria-named counts a criterion added on main after this tree as named", () => {
  const named = (b: BoardSnapshot) => takeReading(READINGS.find(r => r.name === "criteria-named")!, b);

  test("an issue naming only a criterion origin/main added reads met, and the line names it", () => {
    const b = completeBoard();
    b.repoIssues!.push({ number: 50, names: [], servesNone: false, namesOnMain: ["CRC-X1"] });
    const r = named(b);
    expect(r.status).toBe("met");
    expect(r.measured).toBe(b.repoIssues!.length);
    expect(r.offenders).toEqual([]);
    expect(r.later).toEqual(["CRC-X1 (#50) — added on main after this tree"]);
    expect(formatReading(r)).toContain("added on main after this tree (1): CRC-X1");
  });

  test("the same issue without the origin/main read (as on main itself) reads short", () => {
    const b = completeBoard();
    b.repoIssues!.push({ number: 50, names: [], servesNone: false });
    const r = named(b);
    expect(r.status).toBe("short");
    expect(r.offenders.join("\n")).toContain("#50");
    expect(r.later).toEqual([]);
  });

  test("an issue naming a criterion neither spec has still reads short", () => {
    const b = completeBoard();
    // CRC-X9 is in neither spec, so the producer recorded nothing for #51.
    b.repoIssues!.push({ number: 51, names: [], servesNone: false, namesOnMain: [] });
    const r = named(b);
    expect(r.status).toBe("short");
    expect(r.offenders.join("\n")).toContain("#51");
  });

  test("a young consumer issue counted named from main is not also named as graced", () => {
    const b = completeBoard();
    b.repoIssues!.push({ number: 40, names: [], servesNone: false, namesOnMain: ["CRC-X1"] });
    b.consumerIntake!.issues.push({ number: 40, createdAt: "2026-11-19T00:00:00.000Z", milestone: null, verdict: null });
    const r = named(b);
    expect(r.status).toBe("met");
    expect(r.graced).toEqual([]);
    expect(r.later).toEqual(["CRC-X1 (#40) — added on main after this tree"]);
  });

  test("the normaliser keeps namesOnMain and drops junk entries", () => {
    const b = completeBoard();
    b.repoIssues!.push({ number: 50, names: [], servesNone: false, namesOnMain: ["CRC-X1"] });
    const parsed = readSnapshotText(JSON.stringify(b));
    expect(parsed.board!.repoIssues!.find(i => i.number === 50)!.namesOnMain).toEqual(["CRC-X1"]);
    const raw = JSON.parse(JSON.stringify(b));
    raw.repoIssues.find((i: { number: number }) => i.number === 50).namesOnMain = ["", 7, "CRC-X2"];
    expect(readSnapshotText(JSON.stringify(raw)).board!.repoIssues!.find(i => i.number === 50)!.namesOnMain).toEqual(["CRC-X2"]);
  });
});

/**
 * #2223 / E4: the Criteria column across every phase-milestone family.
 *
 * B4's `criteria-field` reads `issues`, the engine family. E4 asks the same
 * question of every family, so the two must DISAGREE on a board where only
 * another family's issue is blank. That disagreement is what makes E4 a
 * second reading rather than B4 restated (AGENTS.md rule 10). A mutant that
 * measured `issues` instead of `familyIssues` reads `met` in the first case.
 */
/**
 * #2432, ADR-021 decision 4: `dependency-edges` is MET when `plan-deps` would
 * add nothing. Since the plan became what accepted ADRs declare, a tracker
 * where no declared link sits between two open issues is the ordinary case,
 * and it read 0 of 0. The frame calls that UNMEASURED, so stage items E3 and
 * F2 failed on main the moment #2432's own issue closed. The denominator is
 * the open issues, as `consumer-intake`'s is: "no open issue is missing a
 * link planning declared for it", asked of a population that was read.
 */
/**
 * #2433, ADR-021 decision 4: `blocked-by-edges` is "every link on an engine
 * issue resolves". It also required every issue outside the lowest phase to
 * carry an edge: phase order written as links. Once #2433 took those links
 * off, two Convergence issues with nothing blocking them read short, and stage
 * item F1 failed on main.
 */
describe("#2433: blocked-by-edges asks only that every link resolves", () => {
  const reading = (b: BoardSnapshot) => takeReading(READINGS.find(r => r.name === "blocked-by-edges")!, b);

  test("an engine issue with no links at all is met: nothing blocks it, so it can start", () => {
    const b = completeBoard();
    for (const i of b.issues) i.blockedBy = [];
    expect(reading(b).status).toBe("met");
  });

  test("a blockedBy that is present but not a list of numbers is UNMEASURED, never read as no links", async () => {
    for (const bad of [null, "12", { n: 1 }, [1, "2"]]) {
      const board = completeBoard() as unknown as Record<string, Record<string, unknown>[]>;
      board.issues![1]!.blockedBy = bad;
      const at = plant(`malformed-blockedby-${JSON.stringify(bad).length}`, board as unknown as BoardSnapshot);
      const r = run(SCRIPT, ["--snapshot", at, "--reading", "blocked-by-edges"]);
      expect(r.out, JSON.stringify(bad)).toContain("UNMEASURED  blocked-by-edges");
    }
  });

  test("a link naming nothing is still short", () => {
    const b = completeBoard();
    b.issues[0]!.blockedBy = [9999];
    expect(reading(b).status).toBe("short");
  });
});

describe("#2432: dependency-edges counts open issues, so nothing declared is met", () => {
  const reading = (b: BoardSnapshot) => takeReading(READINGS.find(r => r.name === "dependency-edges")!, b);

  test("nothing declared between open issues is MET, over every open issue", () => {
    const b = completeBoard();
    b.plannedEdges = [];
    const r = reading(b);
    expect(r.status).toBe("met");
    expect(r.target).toBe(b.repoIssues!.length);
  });

  test("a declared link the tracker lacks is short, and names the issue that waits", () => {
    const b = completeBoard();
    b.plannedEdges = [{ blocked: 2, blocker: 1, present: false }];
    const r = reading(b);
    expect(r.status).toBe("short");
    expect(r.measured).toBe(b.repoIssues!.length - 1);
    expect(r.offenders.join("\n")).toContain("#2 blocked by #1");
  });

  test("two missing links on one issue count that issue once", () => {
    const b = completeBoard();
    b.plannedEdges = [
      { blocked: 2, blocker: 1, present: false },
      { blocked: 2, blocker: 30, present: false },
    ];
    expect(reading(b).measured).toBe(b.repoIssues!.length - 1);
    expect(reading(b).offenders).toHaveLength(2);
  });

  test("a declared link whose waiting issue is not among the open issues read is UNMEASURED, never dropped", () => {
    const b = completeBoard();
    b.plannedEdges = [{ blocked: 9999, blocker: 1, present: true }];
    const r = reading(b);
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("#9999");
  });

  test("no open issues read at all is still UNMEASURED: 0 of 0 is not a pass", () => {
    const b = completeBoard();
    b.plannedEdges = [];
    b.repoIssues = [];
    expect(reading(b).status).toBe("unmeasured");
  });
});

describe("#2223 / E4: criteria-field-all reads every family, not only the engine's", () => {
  const reading = (name: string, b: BoardSnapshot) => takeReading(READINGS.find(r => r.name === name)!, b);

  test("another family's blank Criteria cell: B4 stays met, E4 is short and names it", () => {
    const b = completeBoard();
    b.familyIssues![1]!.criteriaField = null;
    expect(reading("criteria-field", b).status, "B4 moved on a population it does not read").toBe("met");
    const e4 = reading("criteria-field-all", b);
    expect(e4.status).toBe("short");
    expect(e4.item).toBe("E4");
    expect(e4.offenders).toEqual(["#7 (Convergence) — the Criteria column is empty"]);
  });

  test("an absent population is UNMEASURED, not 0 of 0 and not met", () => {
    const b = completeBoard();
    delete b.familyIssues;
    expect(reading("criteria-field-all", b).status).toBe("unmeasured");
  });

  test("one family issue whose column was never read makes the reading UNMEASURED", () => {
    const b = completeBoard();
    delete b.familyIssues![1]!.criteriaField;
    expect(reading("criteria-field-all", b).status).toBe("unmeasured");
  });

  test("a snapshot carries the population through, and one malformed row unreads all of it", () => {
    const ok = readSnapshotText(JSON.stringify(completeBoard()));
    expect(ok.board?.familyIssues).toEqual(completeBoard().familyIssues);
    // A dropped row shortens the denominator, so the reading would get
    // EASIER: the declared-work rule, not the drop rule.
    const bad = completeBoard() as unknown as { familyIssues: unknown[] };
    bad.familyIssues[1] = { family: "Convergence", criteriaField: "CRC-B7" };
    const read = readSnapshotText(JSON.stringify(bad));
    expect(read.board !== null && "familyIssues" in read.board, "a row with no number was dropped silently").toBe(false);
  });
});

/**
 * A CLOSED blocker and a NONEXISTENT one — #1704.
 *
 * `board-snapshot` read open issues only, so `blocked-by-edges` resolved
 * every `blockedBy` number against the open population. A blocker that had
 * been FINISHED was then indistinguishable from a typo: both absent, both
 * counted short. The reading would have flipped MET -> SHORT the first time
 * an engine issue closed — on the event the whole order exists to make
 * happen, and with no change to the board that caused it.
 *
 * The denominator stays open-only: a closed issue is not work. What widens
 * is what an edge may RESOLVE to.
 */
describe("a finished blocker is not a missing one", () => {
  /** Issue 2 blocked by 9, which is closed and off the open population. */
  const withClosedBlocker = (): BoardSnapshot => ({
    ...completeBoard(),
    issues: [
      { number: 1, blockedBy: [], criteriaField: "SC-2618", labels: ["engine"] },
      { number: 2, blockedBy: [9], criteriaField: "SC-2619", labels: ["engine"] },
    ],
    closedBlockers: [9],
  });

  test("an edge to a CLOSED issue resolves — the reading stays met", () => {
    const at = plant("closed-blocker-met", withClosedBlocker());
    const r = run(SCRIPT, ["--snapshot", at, "--reading", "blocked-by-edges"]);
    expect(r.out, `${r.out}${r.err}`).toContain("MET");
    expect(r.code).toBe(0);
  });

  test("an edge to a number NOBODY has is still short — the two are told apart", () => {
    // The control, and the whole point. Widening by simply trusting every
    // `blockedBy` number would pass the case above and lose the reading.
    const board = withClosedBlocker();
    board.issues[1]!.blockedBy = [404];
    const at = plant("closed-blocker-typo", board);
    const r = run(SCRIPT, ["--snapshot", at, "--reading", "blocked-by-edges"]);
    expect(r.out, "an edge to a number on no list resolved").toContain("SHORT");
    refuses(["--snapshot", at, "--reading", "blocked-by-edges"], "an edge naming nothing at all");
  });

  test("a closed blocker does NOT enter the denominator — it is not work", () => {
    const at = plant("closed-blocker-denominator", withClosedBlocker());
    const r = run(SCRIPT, ["--snapshot", at, "--reading", "blocked-by-edges"]);
    expect(r.out, "the closed issue was counted as an engine issue").toContain("2 of 2");
  });

  test("`closedBlockers` ABSENT on a non-empty board is UNMEASURED, not an empty list", () => {
    // Opposite convention from `satisfiedByIssue`, deliberately, and both
    // resolve toward refusing to claim. An older snapshot that never read
    // closed issues cannot tell a finished blocker from a typo, and
    // treating its silence as "there are none" reproduces #1704 against
    // every file written before this change.
    const board = withClosedBlocker() as unknown as Record<string, unknown>;
    delete board.closedBlockers;
    const at = plant("closed-blockers-unread", board as unknown as BoardSnapshot);
    const r = run(SCRIPT, ["--snapshot", at, "--reading", "blocked-by-edges"]);
    expect(r.out, `${r.out}${r.err}`).toContain("UNMEASURED");
    refuses(["--snapshot", at, "--reading", "blocked-by-edges"], "a board that never read closed issues");
  });

  test("an EMPTY `closedBlockers` is read-and-none, and measures normally", () => {
    // The control for the case above: present-and-empty must not refuse, or
    // the refusal is just "this reading always refuses" and says nothing
    // about whether anybody looked.
    const at = plant("closed-blockers-empty", { ...completeBoard(), closedBlockers: [] });
    const r = run(SCRIPT, ["--snapshot", at, "--reading", "blocked-by-edges"]);
    expect(r.out, `${r.out}${r.err}`).toContain("MET");
    expect(r.code).toBe(0);
  });

  test("the widening touches blocked-by-edges ONLY — criterion-coverage is unmoved", () => {
    // `onBoard` is shared. A criterion pointing at a CLOSED issue is a
    // different claim from an edge pointing at one: "this criterion is
    // covered by open work" is false if the work is finished and the
    // criterion still is not true. Asserting it here stops the cheap fix —
    // widening `onBoard` itself — from passing every case above.
    const board = completeBoard();
    board.closedBlockers = [9];
    board.criteria = [{ id: "SC-2618", satisfiedByIssue: 9 }];
    const at = plant("closed-not-coverage", board);
    const r = run(SCRIPT, ["--snapshot", at, "--reading", "criterion-coverage"]);
    expect(r.out, "a criterion was counted as covered by a CLOSED issue").toContain("SHORT");
  });
});

/**
 * #3415 — a blocked-by edge to a real, OPEN issue that is not on the board.
 *
 * #3311 <- #3368 (a release: no milestone, no `engine` label, off the board)
 * read 25 of 26 and reddened `main`. An open off-board issue EXISTS, so the
 * edge is true; the producer names those in `openBlockers`, beside
 * `closedBlockers`, and an edge to one resolves. A number that is no issue at
 * all is on neither list and still reads SHORT.
 */
describe("an open blocker off the board is not a missing one", () => {
  /** Issue 2 blocked by 7, open, unplaced, and not an engine issue. */
  const withOpenBlocker = (): BoardSnapshot => ({
    ...completeBoard(),
    issues: [
      { number: 1, blockedBy: [], criteriaField: "SC-2618", labels: ["engine"] },
      { number: 2, blockedBy: [7], criteriaField: "SC-2619", labels: ["engine"] },
    ],
    openBlockers: [7],
  });

  test("an edge to an OPEN off-board issue resolves — MET, and it is not in the denominator", () => {
    const at = plant("open-blocker-met", withOpenBlocker());
    const r = run(SCRIPT, ["--snapshot", at, "--reading", "blocked-by-edges"]);
    expect(r.out, `${r.out}${r.err}`).toContain("MET");
    expect(r.out, "the off-board issue was counted as an engine issue").toContain("2 of 2");
    expect(r.code).toBe(0);
  });

  test("an edge to a number that is no issue at all is still SHORT", () => {
    const board = withOpenBlocker();
    board.issues[1]!.blockedBy = [404];
    const at = plant("open-blocker-typo", board);
    const r = run(SCRIPT, ["--snapshot", at, "--reading", "blocked-by-edges"]);
    expect(r.out, "an edge to a number on no list resolved").toContain("SHORT");
    refuses(["--snapshot", at, "--reading", "blocked-by-edges"], "an edge naming nothing at all");
  });

  test("`openBlockers` ABSENT is UNMEASURED, never an empty list", () => {
    const board = withOpenBlocker() as unknown as Record<string, unknown>;
    delete board.openBlockers;
    const at = plant("open-blockers-unread", board as unknown as BoardSnapshot);
    const r = run(SCRIPT, ["--snapshot", at, "--reading", "blocked-by-edges"]);
    expect(r.out, `${r.out}${r.err}`).toContain("UNMEASURED");
    refuses(["--snapshot", at, "--reading", "blocked-by-edges"], "a board that never read open blockers");
  });

  test("the widening touches blocked-by-edges ONLY — criterion-coverage is unmoved", () => {
    const board = completeBoard();
    board.openBlockers = [9];
    board.criteria = [{ id: "SC-2618", satisfiedByIssue: 9 }];
    const at = plant("open-not-coverage", board);
    const r = run(SCRIPT, ["--snapshot", at, "--reading", "criterion-coverage"]);
    expect(r.out, "a criterion was counted as covered by an off-board issue").toContain("SHORT");
  });
});

const plant = (name: string, board: BoardSnapshot): string => {
  const at = join(SCRATCH, `${name}.json`);
  writeFileSync(at, JSON.stringify(board));
  return at;
};

describe("the command's shape", () => {
  test("--list-readings names every reading, and the list is the assertion", () => {
    const r = run(SCRIPT, ["--list-readings"]);
    expect(r.code, `--list-readings refused: ${r.err}`).toBe(0);
    // Asserting the names rather than the exit code: a command that
    // printed nothing and exited 0 would satisfy the exit code alone, and
    // B5's own verify command reads this output.
    for (const name of READING_NAMES) expect(r.out, `--list-readings did not name "${name}"`).toContain(name);
    // Five engine-scoped readings (B1..B4, B6), three repository-wide ones
    // (E1..E3, added by #1717) and declared work (SC-2752, #1953). The number
    // is asserted as well as the names because `--list-readings` printing a
    // SUBSET would satisfy every `toContain` above — a list can only be
    // checked by its length and its membership together.
    expect(READING_NAMES.length, "five engine, four repository-wide, declared work, consumer intake and the report-only files-drift").toBe(12);
  });

  test("every reading names the ladder item that owns wiring its source", () => {
    // Without this, a reading can exist with nobody on the hook for making
    // it real, which is the "declared and nothing reads it" shape this
    // whole stage exists to close.
    // `declared-work` came from a criterion, not a ladder item, so the
    // criterion is what is on the hook: SC-2752 is ticked only by a test that
    // exercises it (rule 6), which is the same obligation a ladder item's
    // verify command carries.
    // `consumer-intake` likewise: SC-2783 (ADR-020).
    expect(READINGS.map(r => r.item).sort()).toEqual(["B1", "B2", "B3", "B4", "B6", "E1", "E2", "E3", "E4", "SC-2752", "SC-2783", "#2951"].sort());
  });
});

describe("the refusals, each proved against the mutant", () => {
  test("an unknown reading refuses — a typo must never read as a pass", () => {
    refuses(["--reading", "criterion-covrage"], "a misspelt reading");
    expect(run(SCRIPT, ["--reading", "criterion-covrage"]).err).toContain("unknown reading");
  });

  test("--reading with no name refuses", () => {
    refuses(["--reading"], "a reading flag with nothing after it");
  });

  /**
   * #1718 moved this case, and the move is the point.
   *
   * "No snapshot" used to mean "no board", and the command printed five
   * UNMEASURED rows about readings nobody had asked it to take. It now
   * means "produce one", so the input that cannot be measured is a project
   * whose producer refuses — no `board.engineSpec`, no reachable API — and
   * that is what has to stay UNMEASURED rather than becoming a pass.
   *
   * Both sides are staged copies sharing ONE refusing producer, so the
   * mutation contrast is about the exit constant and not about which of
   * the two found a different way to fail. A bare `run(SCRIPT, [])` would
   * reach the live API from inside the suite, which is a different test
   * and a worse one.
   */
  test("a producer that cannot resolve its inputs is UNMEASURED, not a pass", () => {
    const REFUSING = `process.stderr.write("board-snapshot: --prefix is required, and no \\\`board.milestonePrefix\\\` is set\\n"); process.exit(1);`;
    const real = stageAs(source, REFUSING);
    const mutant = stageAs(MUTATED, REFUSING);
    for (const args of [[], ["--reading", "milestones"]]) {
      const r = run(real, args);
      expect(r.code, `[${args.join(" ")}] did not refuse an unresolvable producer:\n${r.out}${r.err}`).toBe(
        REFUSE_EXIT,
      );
      expect(r.err, "the producer's own reason was dropped").toContain("board.milestonePrefix");
      expect(r.err).toContain("UNMEASURED");
      // The mutation, observed: the SAME input against a copy whose only
      // difference is `REFUSE_EXIT = 0`.
      expect(
        run(mutant, args).code,
        `[${args.join(" ")}] the real script stopped refusing through REFUSE_EXIT`,
      ).not.toBe(REFUSE_EXIT);
    }
  });

  test("a producer's refusal naming --spec is relayed to the reader as it was written (#5389)", () => {
    const REFUSING = `process.stderr.write("board-snapshot: no spec given. board-conformance --spec <spec.md> --prefix <name>\\n"); process.exit(1);`;
    const r = run(stageAs(source, REFUSING), []);
    expect(r.code).toBe(REFUSE_EXIT);
    expect(r.err, "the producer's remedy was not relayed").toContain("board-conformance --spec <spec.md> --prefix <name>");
  });

  test("a snapshot that is present and unreadable refuses, and says so", () => {
    const broken = join(SCRATCH, "broken.json");
    writeFileSync(broken, "{ not json");
    refuses(["--snapshot", broken], "a corrupt snapshot");
    // A corrupt board is never an empty board —
    // `.claude/rules/config-access.md`. Both refuse; only one says why.
    //
    // And the WHY is asserted, not just the refusal. Four different things
    // make a snapshot unreadable and they used to print one sentence, so a
    // case watching that sentence was watching a signal four mechanisms
    // share. The battery found it: dropping the required-population check
    // left this suite entirely green.
    expect(run(SCRIPT, ["--snapshot", broken]).err).toContain("it is not JSON");
  });

  test("an EMPTY board refuses — 0 of 0 is not a pass", () => {
    // The vacuous-assertion shape, and the one a skeleton falls into
    // first: with no issues and no criteria every ratio is satisfied by
    // counting nothing, and the command would certify the plan complete
    // against a board that does not exist.
    const empty = plant("empty", { issues: [], criteria: [], phases: [] });
    refuses(["--snapshot", empty], "a board with nothing on it");
    expect(run(SCRIPT, ["--snapshot", empty]).out).toContain("UNMEASURED");
  });

  test("a POPULATION the snapshot never mentions refuses the board, by name", () => {
    // An absent array and an empty one are indistinguishable once parsed,
    // and this command calls an empty population UNMEASURED on purpose. A
    // producer that dropped a population would therefore look exactly like
    // one reporting honestly that it has nothing — so the arrays are
    // required, and a snapshot written before a population existed is
    // refused rather than silently read with one reading missing.
    //
    // Field-level absence inside a row is the opposite call, and round 6 is
    // why: see the omitted-satisfiedByIssue case above.
    for (const population of ["issues", "criteria", "phases"]) {
      const board = completeBoard() as unknown as Record<string, unknown>;
      delete board[population];
      const at = plant(`no-${population}`, board as unknown as BoardSnapshot);
      refuses(["--snapshot", at], `a snapshot with no ${population} array`);
      // Named, because the refusal alone is satisfied by the UNMEASURED
      // one an empty population produces — which is what made the first
      // version of this case green with the check removed.
      expect(
        run(SCRIPT, ["--snapshot", at]).err,
        `an absent \`${population}\` array was read as an empty population rather than an unread one`,
      ).toContain(`carries no \`${population}\` array`);
    }
  });

  test("a repeated identity refuses — two rows of one row inflate a denominator nothing can reach", () => {
    // Every reading is a ratio over a population. `onBoard` dedupes issue
    // numbers into a Set, so a duplicated row raises the target without
    // ever raising what can be counted, and the board reports short
    // forever against a number that is wrong rather than unmet.
    const dupes: { population: string; field: string; apply: (b: BoardSnapshot) => void }[] = [
      { population: "issues", field: "number", apply: b => void (b.issues[1]!.number = b.issues[0]!.number) },
      { population: "criteria", field: "id", apply: b => void (b.criteria[1]!.id = b.criteria[0]!.id) },
      { population: "phases", field: "phase", apply: b => void (b.phases[1]!.phase = b.phases[0]!.phase) },
    ];
    for (const d of dupes) {
      const board = completeBoard();
      d.apply(board);
      const at = plant(`dupe-${d.population}-${d.field}`, board);
      refuses(["--snapshot", at], `a board with a repeated ${d.population}.${d.field}`);
      expect(
        run(SCRIPT, ["--snapshot", at]).err,
        `a repeated ${d.population}.${d.field} was read as a longer board`,
      ).toContain(`\`${d.population}\` repeats an identity`);
    }
  });

  test("a milestoneState the producer does not emit refuses, rather than counting as not-unchanged", () => {
    // `unchanged` is the only conformant value, so a fifth verdict — a
    // typo, a producer inventing one — lands in the `!== "unchanged"`
    // bucket and reads as an honest SHORT. That is a board nobody read
    // reported as a board that is behind, which are different facts.
    const board = completeBoard() as unknown as { phases: Record<string, unknown>[] };
    board.phases[1]!.milestoneState = "unchangd";
    const at = plant("bad-milestone-state", board as unknown as BoardSnapshot);
    refuses(["--snapshot", at], "a phase carrying an unknown milestoneState");
    expect(run(SCRIPT, ["--snapshot", at]).err).toContain("`phases`[1] has no usable identity");
  });

  test("a criterion that OMITS satisfiedByIssue refuses — undefined is not a covered criterion", () => {
    // Review of #1697. `undefined !== null` is true, so a generator relying
    // on ordinary object omission rather than an explicit null would have
    // had every uncovered criterion counted as covered — this command's own
    // failure mode inverted, a reading reporting met on data it never saw.
    const board = completeBoard() as unknown as { criteria: Record<string, unknown>[] };
    delete board.criteria[0]!.satisfiedByIssue;
    const at = plant("omitted-field", board as unknown as BoardSnapshot);
    refuses(["--snapshot", at, "--reading", "criterion-coverage"], "a criterion with no satisfiedByIssue key");

    // And it refuses through THIS reading, not through the parser.
    //
    // Round 6 caught the first version of this: the boundary rejected the
    // whole snapshot over the absent key, so the refusal above was the
    // shape check and every other reading went UNMEASURED too — two
    // mechanisms behind one exit code, and the wrong one winning. The
    // boundary now normalises an absent optional field, so the output has
    // to show criterion-coverage SHORT with the rest untouched.
    const whole = run(SCRIPT, ["--snapshot", at]);
    expect(whole.out, "the absent key made the whole board unreadable rather than one reading short").not.toContain(
      "UNMEASURED",
    );
    expect(whole.out).toContain("SHORT       criterion-coverage");
    expect(whole.out.match(/^MET /gm)?.length, "an absent satisfiedByIssue moved a reading it has nothing to do with").toBe(READING_NAMES.length - 1);

    const spec = READINGS.find(r => r.name === "criterion-coverage")!;
    const reading = takeReading(spec, board as unknown as BoardSnapshot);
    expect(reading.status, "an omitted satisfiedByIssue counted as a covered criterion").toBe("short");
    expect(reading.measured).toBe(2);
  });

  test("a criterion pointing at an issue that is not on the board refuses — a pointer to nothing is not coverage", () => {
    // Review of #1697, round 2. `typeof === "number"` distinguishes null
    // from omitted and still says nothing about whether the issue exists:
    // a stale reference, a typo or a renumbered issue counted as covered.
    // The same defect one level deeper than round 1's.
    const board = completeBoard();
    board.criteria[1]!.satisfiedByIssue = 9999;
    const at = plant("dangling-ref", board);
    refuses(["--snapshot", at, "--reading", "criterion-coverage"], "a criterion naming an absent issue");

    const spec = READINGS.find(r => r.name === "criterion-coverage")!;
    const reading = takeReading(spec, board);
    expect(reading.status, "a criterion naming issue 9999 counted as covered").toBe("short");
    expect(reading.measured).toBe(2);
    // SC-2850 compares this reading between a head and a merge base: a count alone cannot tell one uncovered criterion from another.
    expect(reading.offenders, "the uncovered criterion is not named, so a swap reads like the same shortfall").toEqual([
      `${board.criteria[1]!.id} names no open issue on the board`,
    ]);
    board.criteria[0]!.satisfiedByIssue = 9999;
    board.criteria[1]!.satisfiedByIssue = completeBoard().criteria[1]!.satisfiedByIssue;
    const swapped = takeReading(spec, board);
    expect(swapped.measured, "the swap keeps the count").toBe(2);
    expect(swapped.offenders, "the swap names a different criterion").not.toEqual(reading.offenders);
  });

  // #4182: an ADR PR's new criteria have no issue until it merges. declared-work
  // already reads that as planned; criterion-coverage reads the same rows.
  describe("#4182: criterion-coverage lists a criterion an accepted ADR in the same change plans", () => {
    const ADR = "docs/adr/ADR-099-a-plan.md";
    const coverage = READINGS.find(r => r.name === "criterion-coverage")!;
    const withUncovered = (planned: boolean) => {
      const b = completeBoard();
      b.criteria.push({ id: "CRC-M20", satisfiedByIssue: null });
      b.declaredWork!.push({ kind: "criterion", id: "CRC-M20", source: "specs/E.md", ...(planned ? { planned: ADR } : {}) });
      return b;
    };

    test("a criterion an accepted ADR's Decomposition row names is listed under planned and not counted short", () => {
      const r = takeReading(coverage, withUncovered(true));
      expect(r.status, "a planned criterion read short").toBe("met");
      expect(r.offenders).toEqual([]);
      expect(r.planned).toEqual([`CRC-M20 (specs/E.md) — ${ADR}`]);
      expect(formatReading(r)).toContain(`planned by an ADR this change accepts (1): CRC-M20 (specs/E.md) — ${ADR}`);
    });

    test("the same criterion with no ADR row reads short, by name, with today's exact offender text", () => {
      const r = takeReading(coverage, withUncovered(false));
      expect(r.status).toBe("short");
      expect(r.offenders).toEqual(["CRC-M20 names no open issue on the board"]);
      expect(r.planned).toEqual([]);
    });

    test("a planned criterion does not hide an unplanned one beside it", () => {
      const b = withUncovered(true);
      b.criteria.push({ id: "CRC-M21", satisfiedByIssue: null });
      b.declaredWork!.push({ kind: "criterion", id: "CRC-M21", source: "specs/E.md" });
      const r = takeReading(coverage, b);
      expect(r.status).toBe("short");
      expect(r.offenders).toEqual(["CRC-M21 names no open issue on the board"]);
      expect(r.planned).toEqual([`CRC-M20 (specs/E.md) — ${ADR}`]);
    });

    test("a snapshot with no declared-work population plans nothing", () => {
      const b = withUncovered(true);
      delete b.declaredWork;
      expect(takeReading(coverage, b).status).toBe("short");
    });

    test("a short print names the Criteria field and the command that writes it; a met print does not", () => {
      const short = formatReading(takeReading(coverage, withUncovered(false)));
      expect(short).toContain("board Criteria field");
      expect(short).toContain("issue body is not read");
      expect(short).toContain("rungate board-mirror --field Criteria --write");
      const met = formatReading(takeReading(coverage, completeBoard()));
      expect(met).not.toContain("Criteria field");
      // declared-work names its offenders, so the early return on an empty list does not hide a leak.
      const unplanned = completeBoard();
      unplanned.declaredWork!.push({ kind: "criterion", id: "SC-9601", source: "specs/E.md" });
      const other = takeReading(READINGS.find(r => r.name === "declared-work")!, unplanned);
      // Without this the not-contain below holds vacuously on a MET or UNMEASURED reading.
      expect(other.status).toBe("short");
      expect(other.offenders.length).toBeGreaterThan(0);
      expect(formatReading(other), "another reading's SHORT print carries the Criteria line").not.toContain("Criteria field");
    });

    test("a planned criterion that is also outside every phase is declared, not planned", () => {
      const b = withUncovered(true);
      b.criteria.find(c => c.id === "CRC-M20")!.outside = "Not observable here";
      const r = takeReading(coverage, b);
      expect(r.planned).toEqual([]);
      expect(r.declared).toEqual(["CRC-M20 — Not observable here"]);
    });
  });

  test("an absent field never throws, and only an absent IDENTITY field refuses the whole board", () => {
    // Rounds 1 and 6. `i.blockedBy.length` and `i.labels.includes(...)`
    // assume a present array, so a hand-written fixture or a half-wired
    // source omitting one used to die on a TypeError — a stack trace where
    // the contract says UNMEASURED. Then the first repair went too far the
    // other way and rejected the whole snapshot over any absent key, which
    // turned four unrelated readings UNMEASURED and hid which field was
    // missing.
    //
    // The line now: an optional field degrades ITS OWN reading, and only
    // `number` — what a blocked-by edge resolves against — makes the board
    // unread. Both directions are asserted, so neither repair can come
    // back.
    //
    // `to` differs by field, and that is the point rather than an
    // inconsistency. Omitting `blockedBy` or `labels` is a row the producer
    // read and found empty, which is a measurement — SHORT. Omitting
    // `criteriaField` is a column nothing queried, which is not — see the
    // B4 describe below. What every row shares is the property this case is
    // really about: EXACTLY ONE reading moves, and the other four stay met.
    const degrades: {
      row: "issues" | "phases";
      at: number;
      field: string;
      reading: string;
      to: "SHORT      " | "UNMEASURED ";
    }[] = [
      { row: "issues", at: 1, field: "blockedBy", reading: "blocked-by-edges", to: "UNMEASURED " },
      { row: "issues", at: 1, field: "labels", reading: "queue-label", to: "SHORT      " },
      { row: "issues", at: 1, field: "criteriaField", reading: "criteria-field", to: "UNMEASURED " },
      { row: "phases", at: 1, field: "milestoneState", reading: "milestones", to: "SHORT      " },
    ];
    for (const { row, at: index, field, reading, to } of degrades) {
      const board = completeBoard() as unknown as Record<string, Record<string, unknown>[]>;
      delete board[row]![index]![field];
      const at = plant(`missing-${field}`, board as unknown as BoardSnapshot);
      const r = run(SCRIPT, ["--snapshot", at]);
      expect(r.err, `omitting ${field} threw`).not.toContain("TypeError");
      expect(r.out, `omitting ${field} did not move ${reading}`).toContain(`${to} ${reading}`);
      expect(
        (r.out.match(/^(SHORT|UNMEASURED) /gm) ?? []).length,
        `omitting ${field} moved a reading other than ${reading}`,
      ).toBe(1);
      refuses(["--snapshot", at], `a board short on ${reading}`);
    }

    // And every identity field, not just the issue's. All three rows carry
    // one, all three are what a ratio's denominator is counted over, and
    // repairing them one at a time is what rounds 1, 2 and 5 of #1697 were.
    const identities: { row: "issues" | "criteria" | "phases"; field: string }[] = [
      { row: "issues", field: "number" },
      { row: "criteria", field: "id" },
      { row: "phases", field: "phase" },
    ];
    for (const { row, field } of identities) {
      const board = completeBoard() as unknown as Record<string, Record<string, unknown>[]>;
      delete board[row]![0]![field];
      const at = plant(`missing-${row}-${field}`, board as unknown as BoardSnapshot);
      refuses(["--snapshot", at], `a ${row} row with no ${field}`);
      expect(
        run(SCRIPT, ["--snapshot", at]).err,
        `an unidentifiable ${row} row did not refuse the board`,
      ).toContain(`\`${row}\`[0] has no usable identity`);
    }
  });

  test("a complete board passes — the control, without which every case above is vacuous", () => {
    const at = plant("complete", completeBoard());
    const r = run(SCRIPT, ["--snapshot", at]);
    expect(r.code, `a board meeting every reading was refused:\n${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain("every reading is met");
    expect(r.out).not.toContain("UNMEASURED");
  });
});

describe("each reading, planted short and planted complete", () => {
  /**
   * One case per reading, breaking exactly that reading in a board that is
   * otherwise complete. The control above is what makes these mean
   * something: the same board, one field different.
   */
  const breaks: { reading: string; what: string; break: (b: BoardSnapshot) => void; reportOnly?: boolean }[] = [
    { reading: "milestones", what: "a phase whose milestone the board does not carry", break: b => void (b.phases[1]!.milestoneState = "create") },
    { reading: "criterion-coverage", what: "a criterion naming no issue and not recorded true", break: b => void (b.criteria[2]!.recordedTrue = false) },
    { reading: "blocked-by-edges", what: "a link on an engine issue that resolves to nothing", break: b => void (b.issues[1]!.blockedBy = [9999]) },
    { reading: "criteria-field", what: "an issue whose Criteria column is blank", break: b => void (b.issues[0]!.criteriaField = "  ") },
    { reading: "queue-label", what: "an issue missing the engine label", break: b => void (b.issues[1]!.labels = ["bug"]) },
    // The three repository-wide readings, broken in their own populations —
    // never in `issues`, `criteria` or `phases`. A break that reached into
    // the engine populations would redden an engine reading too, and the
    // whole-board assertion below cannot tell which reading refused.
    {
      reading: "spec-placement",
      what: "a spec whose criteria sit in no phase",
      break: b => {
        b.specPlacements![0]!.state = "UNPLANNED";
        b.specPlacements![0]!.placed = 0;
      },
    },
    {
      reading: "criteria-named",
      what: "an issue that names no criterion and does not declare that it serves none",
      break: b => void (b.repoIssues![1]!.servesNone = false),
    },
    {
      reading: "dependency-edges",
      what: "an ordering the plan derives that the tracker does not carry",
      break: b => void (b.plannedEdges![0]!.present = false),
    },
    {
      reading: "declared-work",
      what: "an open stage item that names no open issue",
      break: b => void (b.declaredWork![1]!.issue = null),
    },
    {
      reading: "criteria-field-all",
      what: "another family's issue whose Criteria column is empty",
      break: b => void (b.familyIssues![1]!.criteriaField = null),
    },
    {
      reading: "consumer-intake",
      what: "an old consumer issue with neither a verdict marker nor a milestone",
      break: b => void (b.consumerIntake!.issues[1]!.milestone = null),
    },
    {
      reading: "files-drift",
      what: "a placed issue whose Files section differs from its ADR row's Files cell",
      break: b => void (b.placedFiles![0]!.issueFiles = ["lib/a.ts"]),
      reportOnly: true,
    },
  ];

  test("the break list covers every reading, so none is silently untested", () => {
    expect(breaks.map(b => b.reading).sort()).toEqual([...READING_NAMES].sort());
  });

  for (const b of breaks.filter(x => x.reportOnly !== true)) {
    test(`${b.reading}: refuses on ${b.what}, and is met without it`, () => {
      const broken = completeBoard();
      b.break(broken);
      const shortAt = plant(`short-${b.reading}`, broken);

      refuses(["--snapshot", shortAt, "--reading", b.reading], `${b.reading} with ${b.what}`);
      expect(run(SCRIPT, ["--snapshot", shortAt, "--reading", b.reading]).out).toContain("SHORT");

      // The whole-board run must refuse too: one short reading is enough.
      refuses(["--snapshot", shortAt], `the whole board with ${b.what}`);

      // And the same reading on the unbroken board must pass, or the case
      // above is satisfied by a reading that refuses no matter what.
      const okAt = plant(`ok-${b.reading}`, completeBoard());
      const ok = run(SCRIPT, ["--snapshot", okAt, "--reading", b.reading]);
      expect(ok.code, `${b.reading} refused a board it should accept:\n${ok.out}${ok.err}`).toBe(0);
      expect(ok.out).toContain("MET");
    });
  }

  test("EVERY reading that resolves an issue number refuses a dangling one — the sweep, not one more case", () => {
    // Rounds 1, 2 and 5 of #1697 found the same hole three times, one
    // reading at a time: a pointer counted without being resolved. The
    // reviewer's point was that a per-reading repair guarantees a sixth
    // round, and that is right. So this is a battery over all five.
    //
    // It predicts MEMBERSHIP rather than a total, because "it did not
    // move" is ambiguous: a reading that reads a reference and fails to
    // validate it stays `met` under this board, exactly like a reading
    // that holds no references at all. `readsIssueRefs` is the
    // declaration that tells those two apart, and the first assertion
    // pins it so a new reading cannot quietly join the wrong group.
    expect(
      READINGS.filter(r => r.readsIssueRefs).map(r => r.name).sort(),
      "a reading's readsIssueRefs declaration moved. If a new reading resolves an issue number it must set " +
        "the flag AND validate the reference against the board — see the rounds this battery replaced.",
    ).toEqual(["blocked-by-edges", "criterion-coverage", "declared-work", "dependency-edges"]);

    // Every row carries a reference, and every reference names nothing.
    //
    // Written this way after the first version went green WITHOUT the fix.
    // It had mapped over the existing edges, so the one issue whose
    // `blockedBy` was already empty went short on the empty array rather
    // than on the dangling pointer — the reading moved, for a reason that
    // had nothing to do with what the case is about. Every row now holds a
    // reference, so the OLD predicates (`length > 0`, `typeof number`)
    // count all of them and report `met`, and only resolving the pointer
    // makes this go short.
    const dangling = completeBoard();
    for (const c of dangling.criteria) {
      c.satisfiedByIssue = 9999;
      delete c.recordedTrue; // or "already true" satisfies it without the pointer
    }
    for (const i of dangling.issues) {
      i.blockedBy = [9999];
    }
    // `dependency-edges` resolves against `repoIssues`, not against the
    // engine population, so its references have to be made stale in their
    // own list or the sweep below asserts on a reading that was never
    // handed a dangling pointer — green while witnessing nothing.
    for (const e of dangling.plannedEdges!) e.blocker = 9999;
    // SC-2752: a stage item naming an issue that is not open names nothing.
    for (const w of dangling.declaredWork!) if (w.kind === "stage-item") w.issue = 9999;

    // A row whose references are PARTLY stale, which the all-9999 board
    // above cannot produce. Round 7 found the gap it left: the battery
    // varied which reading it looked at and held the input shape fixed at
    // "every reference dangling", so a measure satisfied by one surviving
    // edge passed all of it. Named as the thing every other row holds
    // constant, which is the only way that shape gets found.
    const mixed = completeBoard();
    for (const i of mixed.issues) {
      i.blockedBy = [...i.blockedBy!, 9999];
    }
    mixed.issues[0]!.blockedBy = [mixed.issues[1]!.number, 9999];
    const mixedEdges = takeReading(READINGS.find(r => r.name === "blocked-by-edges")!, mixed);
    expect(
      mixedEdges.status,
      "an issue blocked by one real edge and one stale one reported met. A graph with an edge naming " +
        "nothing never surfaces that issue as next, so one surviving edge is not a computed graph.",
    ).toBe("short");

    const complete = completeBoard();
    for (const spec of READINGS) {
      const under = takeReading(spec, dangling);
      const control = takeReading(spec, complete);
      if (spec.readsIssueRefs) {
        expect(
          under.status,
          `${spec.name} declares it resolves issue numbers and still reports ${under.status} when every ` +
            `reference on the board names nothing. A pointer to nothing is not coverage.`,
        ).toBe("short");
      }
      // The control is what stops the loop above being satisfied by a
      // reading that refuses whatever it is handed.
      if (!spec.readsIssueRefs) {
        expect(control.status, `${spec.name} refused a complete board`).toBe("met");
      }
    }
  });

  test("ONE short reading refuses the whole board even while every other one is met", () => {
    const broken = completeBoard();
    broken.issues[1]!.labels = ["bug"];
    const readings = takeReadings(broken);
    // Membership, not a count: the point is that exactly ONE reading moved
    // and it is `queue-label`. A count would stay right if a second
    // reading went short for an unrelated reason in the same board.
    expect(readings.filter(r => r.status === "met").map(r => r.name).sort()).toEqual(
      [
        "blocked-by-edges",
        "consumer-intake",
        "criteria-field",
        "criteria-field-all",
        "criteria-named",
        "criterion-coverage",
        "declared-work",
        "dependency-edges",
        "files-drift",
        "milestones",
        "spec-placement",
      ],
    );
    expect(conformant(readings), "eleven of twelve met read as conformant").toBe(false);
  });
});

/**
 * SC-2752 / #1953: declared work that no open issue accounts for is reported
 * by name.
 *
 * Two routes to "accounted for", one per kind: an unticked criterion is named
 * by some open issue (the `repoIssues` population, read through the one
 * decider `criterionAnswer`), and an open stage item carries an `issue` that
 * is an open issue. Broken to prove it: crediting a stage item whose `issue`
 * is merely a number (not checked against the open set) turns the dangling
 * case green; crediting every criterion turns the unnamed-criterion case
 * green; dropping either UNMEASURED gate turns its case into a count.
 */
describe("SC-2752: declared-work — every unticked criterion and open stage item names an open issue", () => {
  const declared = () => READINGS.find(r => r.name === "declared-work")!;

  test("SC-2752: an unticked criterion no open issue names is unaccounted, by name and source", () => {
    const board = completeBoard();
    board.declaredWork!.push({ kind: "criterion", id: "SC-2620", source: "specs/B.md" });
    const r = takeReading(declared(), board);
    expect(r.status).toBe("short");
    expect(r.measured).toBe(2);
    expect(r.target).toBe(3);
    expect(r.offenders).toEqual(["SC-2620 (specs/B.md) names no open issue"]);
    expect(declaredWorkUnaccounted(board).map(w => w.id)).toEqual(["SC-2620"]);
  });

  test("SC-2752: a stage item with no issue, or one naming a closed or missing issue, is unaccounted", () => {
    const board = completeBoard();
    board.declaredWork!.push(
      { kind: "stage-item", id: "E4", source: "project-state.json", issue: null },
      { kind: "stage-item", id: "E5", source: "project-state.json", issue: 777 },
    );
    const r = takeReading(declared(), board);
    expect(r.status).toBe("short");
    expect(r.offenders).toEqual([
      "E4 (project-state.json) names no open issue",
      "E5 (project-state.json) names no open issue",
    ]);
  });

  test("SC-2752: no declared work at all is the framework's 0 of 0 — UNMEASURED, never a pass", () => {
    const board = completeBoard();
    board.declaredWork = [];
    const r = takeReading(declared(), board);
    expect(r.status).toBe("unmeasured");
    expect(r.target).toBe(0);
  });

  test("SC-2752: declared work never read is UNMEASURED, and so are open issues never read", () => {
    const noWork = completeBoard();
    delete noWork.declaredWork;
    expect(takeReading(declared(), noWork).status).toBe("unmeasured");

    const noIssues = completeBoard();
    delete noIssues.repoIssues;
    const r = takeReading(declared(), noIssues);
    expect(r.status, "an unread issue set credited or blamed declared work it never looked at").toBe("unmeasured");
  });

  test("SC-2752: one malformed declared-work row makes the whole population unread, never a smaller one", () => {
    // Dropping the row would shrink the denominator by exactly the work the
    // reader could not identify, and the shrunk population can then read MET.
    const board = completeBoard();
    const text = JSON.stringify({
      ...board,
      declaredWork: [...board.declaredWork!, { kind: "stage-item", id: "E9", source: "project-state.json", issue: "2" }],
    });
    const read = readSnapshotText(text);
    expect(read.board, read.why ?? undefined).not.toBeNull();
    expect(read.board!.declaredWork, "a malformed row was dropped and the rest read as the whole population").toBeUndefined();
    expect(takeReading(declared(), read.board!).status).toBe("unmeasured");
    // CONTROL: the same board with the row well-formed is read in full.
    const good = readSnapshotText(JSON.stringify(board)).board!;
    expect(good.declaredWork).toHaveLength(board.declaredWork!.length);
  });
});

describe("the milestones reading (B1)", () => {
  /**
   * The reading B1 replaced was *every engine issue sits in a milestone*,
   * and it could not fail. "Engine issue" is not written down anywhere —
   * zero issues carried the `engine` label on 2026-11-01 — so the only way
   * to enumerate the population is to ask which issues sit in a Pipeline
   * Phase milestone, and that population is 100% in a milestone by
   * construction. The cases below are about the population that can fail.
   */
  const milestones = () => READINGS.find(r => r.name === "milestones")!;

  test("it counts CRITERIA, not phases — a big phase with no milestone is not one phase short", () => {
    const board = completeBoard();
    board.phases[0]!.milestoneState = "create"; // the two-criterion phase
    const r = takeReading(milestones(), board);
    expect(r.target, "the denominator is phases, so a phase holding fourteen criteria counts as one").toBe(3);
    expect(r.measured, "the numerator is phases too — the two criteria with no home were not counted").toBe(1);
  });

  test("DRIFT is short, not met — rename and update are a board saying what the spec does not", () => {
    // `create` is the obvious one and the cheapest fix would have tested
    // only that. `rename` is a milestone whose title no longer matches the
    // spec's phase heading and `update` is one whose criteria list has
    // drifted; both are a live milestone that exists, which is exactly the
    // shape a `!== "create"` predicate would wave through.
    for (const state of ["create", "rename", "update"] as const) {
      const board = completeBoard();
      board.phases[1]!.milestoneState = state;
      expect(takeReading(milestones(), board).status, `milestoneState "${state}" was counted as conformant`).toBe(
        "short",
      );
    }
    const ok = completeBoard();
    expect(takeReading(milestones(), ok).status, "`unchanged` everywhere was not met — the control").toBe("met");
  });

  // #4159: pending-placement. The producer marks an `update` phase whose board description is what main's
  // spec derives; the reading counts it met, names it, and nothing else changes.
  test("pending-placement: an update phase the producer marked is met and named; unmarked, create, or off a PR it stays short", () => {
    const pending = completeBoard();
    pending.phases[1]!.milestoneState = "update";
    pending.phases[1]!.pendingPlacement = { from: 1, to: 2 };
    const r = takeReading(milestones(), pending);
    expect(r.status, "a marked update was not counted").toBe("met");
    expect(r.pending, "the phase was not named").toEqual([expect.stringContaining("PENDING-PLACEMENT phase 1: milestone description 1 to 2 criteria")]);
    expect(formatReading(r)).toContain("pending-placement (1)");

    const unmarked = completeBoard();
    unmarked.phases[1]!.milestoneState = "update";
    expect(takeReading(milestones(), unmarked).status, "an update with no marker was excused").toBe("short");

    const created = completeBoard();
    created.phases[1]!.milestoneState = "create";
    created.phases[1]!.pendingPlacement = { from: 1, to: 2 };
    expect(takeReading(milestones(), created).status, "a marker on a create was honoured").toBe("short");

    expect(takeReading(milestones(), completeBoard()).pending, "a clean board names nothing pending").toEqual([]);
  });

  test("pending-placement: the marker survives readSnapshotText on an update phase and is dropped on any other, or malformed", () => {
    const board = completeBoard();
    board.phases[1]!.milestoneState = "update";
    board.phases[1]!.pendingPlacement = { from: 1, to: 2 };
    expect(readSnapshotText(JSON.stringify(board)).board!.phases[1]!.pendingPlacement).toEqual({ from: 1, to: 2 });
    (board.phases[1]!.pendingPlacement as unknown) = { from: "one", to: 2 };
    expect(readSnapshotText(JSON.stringify(board)).board!.phases[1]!.pendingPlacement, "a malformed marker was trusted").toBeUndefined();
    board.phases[1]!.milestoneState = "rename";
    board.phases[1]!.pendingPlacement = { from: 1, to: 2 };
    expect(readSnapshotText(JSON.stringify(board)).board!.phases[1]!.pendingPlacement, "a marker on a rename was kept").toBeUndefined();
  });

  test("a board with no phases is unmeasured, not met", () => {
    const board = completeBoard();
    board.phases = [];
    expect(takeReading(milestones(), board).status).toBe("unmeasured");
  });
});

describe("every field the snapshot declares is read by something", () => {
  /**
   * The defect this whole stage exists to close is *declared and nothing
   * reads it* — a field, a column or a document that looks like state and
   * is inert. B1 found one here: `BoardIssue.milestone` existed only to
   * feed the circular reading above, and after that reading moved to the
   * phase population nothing would have read it.
   *
   * So rather than deleting that one field, the property is asserted for
   * the whole population: every field of every snapshot row has to change
   * what this command reports. The field list is scanned out of the
   * interfaces, so adding a field to one and not perturbing it here fails
   * the first case rather than going unnoticed.
   */
  const fieldsOf = (iface: string): string[] => {
    const block = source.match(new RegExp(String.raw`export interface ${iface} \{([\s\S]*?)\n\}`));
    if (!block) throw new Error(`no interface ${iface} in scripts/board-conformance.ts`);
    return [...block[1]!.matchAll(/^ {2}(\w+)\??:/gm)].map(m => m[1]!);
  };

  type Perturbation = { field: string; effect: "reading" | "unreadable"; apply: (b: BoardSnapshot) => void };
  const perturbations: Perturbation[] = [
    // Identity fields: repeated, not removed. A repeat is the case a
    // removal cannot make — the row still parses and the denominator is
    // the thing that moves.
    { field: "BoardIssue.number", effect: "unreadable", apply: b => void (b.issues[1]!.number = b.issues[0]!.number) },
    { field: "BoardCriterion.id", effect: "unreadable", apply: b => void (b.criteria[1]!.id = b.criteria[0]!.id) },
    { field: "BoardPhase.phase", effect: "unreadable", apply: b => void (b.phases[1]!.phase = b.phases[0]!.phase) },

    { field: "BoardIssue.blockedBy", effect: "reading", apply: b => void (b.issues[1]!.blockedBy = [9999]) },
    { field: "BoardIssue.criteriaField", effect: "reading", apply: b => void (b.issues[0]!.criteriaField = "  ") },
    { field: "BoardIssue.labels", effect: "reading", apply: b => void (b.issues[1]!.labels = ["bug"]) },
    { field: "BoardCriterion.satisfiedByIssue", effect: "reading", apply: b => void (b.criteria[0]!.satisfiedByIssue = null) },
    { field: "BoardCriterion.recordedTrue", effect: "reading", apply: b => void (b.criteria[2]!.recordedTrue = false) },
    // SC-2778: a parked criterion leaves the denominator; an unknown placement unmeasures the reading.
    { field: "BoardCriterion.outside", effect: "reading", apply: b => void (b.criteria[0]!.outside = "Blocked — needs a second person") },
    { field: "BoardCriterion.unknownPlacement", effect: "reading", apply: b => void (b.criteria[0]!.unknownPlacement = "Parked") },
    { field: "BoardPhase.criteria", effect: "reading", apply: b => void (b.phases[1]!.criteria = [...b.phases[1]!.criteria, "SC-9999"]) },
    { field: "BoardPhase.milestoneState", effect: "reading", apply: b => void (b.phases[1]!.milestoneState = "create") },
    // #4159: the marker keeps an `update` met, so the status does not move; the reading's named pending list does.
    { field: "BoardPhase.pendingPlacement", effect: "reading", apply: b => void ((b.phases[1]!.milestoneState = "update"), (b.phases[1]!.pendingPlacement = { from: 1, to: 2 })) },
  ];

  test("the perturbation list is exactly the declared fields — a new field cannot slip in inert", () => {
    const declared = ["BoardIssue", "BoardCriterion", "BoardPhase"].flatMap(i =>
      fieldsOf(i).map(f => `${i}.${f}`),
    );
    expect(
      perturbations.map(p => p.field).sort(),
      "a snapshot field has no perturbation below, so nothing here proves any reading looks at it. Add a row " +
        "that moves a reading — or delete the field, which is what B1 did to BoardIssue.milestone.",
    ).toEqual(declared.sort());
  });

  /**
   * The census above enumerates the ROW interfaces and stops there, and
   * that is the gap #1727 shipped through: `queueLabel` was declared on
   * `BoardSnapshot`, written by the producer, and silently dropped.
   *
   * `readSnapshotText` rebuilds the board from a NAMED list of fields
   * rather than spreading `raw`, so a field nobody adds to that list does
   * not survive the parse — on `--snapshot` and `--produce` alike. The
   * reading then reports UNMEASURED against a snapshot carrying exactly
   * what it asked for, which reads as the producer's fault.
   *
   * Stated over the whole population rather than repaired one field at a
   * time: a top-level field that cannot survive a round trip is inert, and
   * the next one added will be inert in the same way.
   */
  test("a padded queueLabel is normalised at the parse, not trusted into the measure", () => {
    // Review of #1727. `unreadable` tested `trim() !== ""` and `measure`
    // then filtered on the RAW value, so `" engine "` cleared the gate and
    // searched issue labels for a string no GitHub label can equal: the
    // reading said 0 of N, a confident wrong number, where the right count
    // belonged. Two guards over one value that disagreed about its shape.
    const padded = { ...completeBoard(), queueLabel: "  engine  " } as unknown as BoardSnapshot;
    const read = readSnapshotText(JSON.stringify(padded));
    expect(read.board?.queueLabel, "the padding reached the snapshot").toBe("engine");

    // The reading itself, because the field being trimmed is not the claim
    // — the claim is that the COUNT is right.
    //
    // Both assertions below are needed and the SECOND is the stronger one,
    // measured rather than assumed: mutating `measure` to re-pad the label
    // leaves the comparison GREEN, because it breaks the padded board and
    // the clean one identically. Only the control sees it, by insisting the
    // clean board counts something. A comparison between two boards cannot
    // catch a defect that moves both.
    const q = takeReadings(read.board!).find(r => r.name === "queue-label")!;
    const clean = takeReadings(completeBoard()).find(r => r.name === "queue-label")!;
    expect(
      `${q.status}:${q.measured}/${q.target}`,
      "a padded label measured differently from an unpadded one",
    ).toBe(`${clean.status}:${clean.measured}/${clean.target}`);
    expect(clean.measured, "the clean board matched NO label, so the comparison above is vacuous")
      .toBeGreaterThan(0);
  });

  test("every top-level snapshot field SURVIVES the parse — a named rebuild drops what nobody lists", () => {
    const complete = completeBoard() as unknown as Record<string, unknown>;
    const declared = fieldsOf("BoardSnapshot");

    // The fixture is the premise. A field the complete board omits cannot
    // be observed surviving or being dropped, so an incomplete fixture
    // would make this case vacuous about exactly the field it is for.
    expect(
      declared.filter(f => !(f in complete)),
      "completeBoard() omits a declared snapshot field, so this case cannot observe whether the parse keeps it",
    ).toEqual([]);

    const read = readSnapshotText(JSON.stringify(complete));
    expect(read.board, `a complete board did not parse: ${read.why}`).not.toBeNull();
    expect(
      declared.filter(f => !(f in (read.board as unknown as Record<string, unknown>))),
      "a field the snapshot declares did not survive readSnapshotText. It rebuilds from a named list — add the " +
        "field there, present-only if its ABSENCE is a signal the way closedBlockers and queueLabel are.",
    ).toEqual([]);
  });

  for (const p of perturbations) {
    test(`${p.field} changes what the command reports`, () => {
      const board = completeBoard();
      p.apply(board);
      if (p.effect === "unreadable") {
        expect(
          readSnapshotText(JSON.stringify(board)).board,
          `a repeated ${p.field} parsed as a valid board, so the identity it carries decides nothing`,
        ).toBeNull();
        return;
      }
      const before = takeReadings(completeBoard()).map(r => `${r.name}:${r.status}:${r.measured}/${r.target}:${(r.pending ?? []).length}`);
      const after = takeReadings(board).map(r => `${r.name}:${r.status}:${r.measured}/${r.target}:${(r.pending ?? []).length}`);
      expect(
        after,
        `perturbing ${p.field} changed no reading's status, numerator or denominator. The field is declared ` +
          `and nothing reads it — the exact shape Stage B exists to close.`,
      ).not.toEqual(before);
    });
  }
});

describe("a repeat inside a LIST, not just a repeated row", () => {
  /**
   * Round 2 of this PR, and the same defect one level down from the row
   * identities: `milestones` sums `phases[].criteria`, so one criterion
   * listed in two phases raises the target while only one of the two can
   * ever be credited. The row-level sweep did not reach it because it
   * asked which ROWS carry an identity, not which LISTS a measure counts.
   *
   * So the rule is stated over the whole population of list-valued
   * fields, with the membership predicted rather than described: a list
   * whose repeat moves a reading must be refused, and a list whose repeat
   * moves nothing must not be — refusing a board over a duplicate that
   * changes no reading is a refusal nobody can act on.
   */
  const lists: { field: string; apply: (b: BoardSnapshot) => void }[] = [
    { field: "phases[].criteria (within one phase)", apply: b => void (b.phases[0]!.criteria = [...b.phases[0]!.criteria, b.phases[0]!.criteria[0]!]) },
    { field: "phases[].criteria (across two phases)", apply: b => void (b.phases[1]!.criteria = [...b.phases[1]!.criteria, b.phases[0]!.criteria[0]!]) },
    { field: "issues[].blockedBy", apply: b => void (b.issues[1]!.blockedBy = [...b.issues[1]!.blockedBy!, b.issues[1]!.blockedBy![0]!]) },
    { field: "issues[].labels", apply: b => void (b.issues[1]!.labels = [...b.issues[1]!.labels, b.issues[1]!.labels[0]!]) },
  ];

  const triple = (b: BoardSnapshot) => takeReadings(b).map(r => `${r.name}:${r.status}:${r.measured}/${r.target}`);

  for (const l of lists) {
    test(`a repeat in ${l.field} is refused exactly when it moves a reading`, () => {
      const board = completeBoard();
      l.apply(board);
      const moves = JSON.stringify(triple(board)) !== JSON.stringify(triple(completeBoard()));
      const read = readSnapshotText(JSON.stringify(board));
      expect(
        read.board === null,
        moves
          ? `a repeat in ${l.field} changes a reading's numbers and the board was still read — the denominator ` +
            `counts one entry twice and nothing can ever reach it`
          : `a repeat in ${l.field} changes no reading and the board was refused — a refusal nobody can act on`,
      ).toBe(moves);
      if (moves) expect(read.why).toContain("repeats an identity");
    });
  }

  test("at least one list is in each group, so neither arm above is vacuous", () => {
    const moved = lists.filter(l => {
      const b = completeBoard();
      l.apply(b);
      return JSON.stringify(triple(b)) !== JSON.stringify(triple(completeBoard()));
    });
    expect(moved.length, "no list's repeat moves a reading, so the refusing arm witnessed nothing").toBeGreaterThan(0);
    expect(
      moved.length,
      "every list's repeat moves a reading, so the tolerated arm witnessed nothing",
    ).toBeLessThan(lists.length);
  });
});

describe("--produce: the spawned source", () => {
  /**
   * The producer is reached by PATH, not by import, so a copy of the
   * command in a directory holding a stand-in `board-snapshot.ts` is the
   * real `--produce` path with a source it can predict.
   *
   * Round 1 of this PR: `produceBoard` had no coverage at all, so dropping
   * the `--repo` forward or inverting the exit-code test would have
   * shipped with every case above green. The stand-in exists to make those
   * two mutations visible, which is why it ECHOES its argv rather than
   * just printing a snapshot.
   */
  const stage = (producer: string): { command: string; argvAt: string } => {
    const command = stageAs(source, producer);
    return { command, argvAt: join(dirname(command), "argv.json") };
  };

  /**
   * Records the argv it was handed, then prints a board meeting every
   * reading.
   *
   * It writes argv to a FILE rather than to stderr: `produceBoard`
   * captures the child's stderr and keeps it only on a refusal, so an
   * echo there is invisible on the path this case is about.
   */
  const ECHOING_PRODUCER = `
import { writeFileSync } from "fs";
import { join } from "path";
writeFileSync(join(import.meta.dir, "argv.json"), JSON.stringify(process.argv.slice(2)));
process.stdout.write(${JSON.stringify(JSON.stringify(completeBoard()))});
`;

  test("it forwards --spec, --prefix and --repo to the producer", () => {
    const { command, argvAt } = stage(ECHOING_PRODUCER);
    const r = run(command, ["--produce", "--spec", "specs/X.md", "--prefix", "Pipeline", "--repo", "o/n"]);
    expect(r.code, `--produce refused a board every reading meets:\n${r.out}${r.err}`).toBe(0);
    expect(
      JSON.parse(readFileSync(argvAt, "utf-8")) as string[],
      "an argument the caller gave was not forwarded, so the producer read a different board than it was asked for",
    ).toEqual(["specs/X.md", "--prefix", "Pipeline", "--repo", "o/n"]);
    expect(r.out).toContain("every reading is met");
  });

  /**
   * #5422: the producer is told who is calling through the environment, not
   * through argv, so its argv stays what the cases here pin. The stand-in
   * writes the variable it saw to a file.
   */
  test("it tells the producer it is the caller through the environment, and argv is unchanged", () => {
    const { command, argvAt } = stage(`
import { writeFileSync } from "fs";
import { join } from "path";
writeFileSync(join(import.meta.dir, "argv.json"), JSON.stringify(process.argv.slice(2)));
writeFileSync(join(import.meta.dir, "caller.txt"), String(process.env.RUNGATE_BOARD_SNAPSHOT_CALLER));
process.stdout.write(${JSON.stringify(JSON.stringify(completeBoard()))});
`);
    const r = run(command, ["--produce", "--spec", "specs/X.md", "--prefix", "P"]);
    expect(r.code, `--produce refused a board every reading meets:\n${r.out}${r.err}`).toBe(0);
    expect(readFileSync(join(dirname(argvAt), "caller.txt"), "utf-8")).toBe("board-conformance");
    expect(JSON.parse(readFileSync(argvAt, "utf-8"))).toEqual(["specs/X.md", "--prefix", "P"]);
  });

  /**
   * The two files spell the variable separately (board-conformance imports
   * nothing relative), so this runs the REAL producer through the REAL spawn
   * in a project with no spec configured: a typo on either side reads as the
   * direct-run wording here.
   */
  test("the real producer, spawned by the real command, refuses in board-conformance's words", () => {
    const empty = mkdtempSync(join(SCRATCH, "consumer-"));
    const r = spawnSync("bun", [SCRIPT], {
      cwd: empty,
      encoding: "utf-8",
      env: { ...process.env, GITHUB_REPOSITORY: "", RUNGATE_BOARD_SNAPSHOT_CALLER: "" },
      timeout: 45_000,
    });
    const text = `${r.stdout}${r.stderr}`;
    expect(r.status, text).not.toBe(0);
    expect(text).toContain("Pass `--spec <spec.md>`");
    expect(text).toContain("rungate board-conformance --spec <spec.md> --prefix <name>");
    expect(text).not.toContain("first argument");
    expect(text).not.toContain("scripts/board-snapshot.ts");
    expect(text).not.toContain("rungate board-snapshot");
  }, 60_000);

  test("--repo is optional, and omitting it forwards nothing in its place", () => {
    const { command, argvAt } = stage(ECHOING_PRODUCER);
    const r = run(command, ["--produce", "--spec", "specs/X.md", "--prefix", "Pipeline"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(argvAt, "utf-8"))).toEqual(["specs/X.md", "--prefix", "Pipeline"]);
  });

  test("a producer that refuses makes the command UNMEASURED, and its reason is carried through", () => {
    const { command } = stage(`process.stderr.write("UNMEASURED — the API said 502\\n"); process.exit(3);`);
    const r = run(command, ["--produce", "--spec", "specs/X.md", "--prefix", "Pipeline"]);
    expect(r.code, "a producer that refused was read as a board").not.toBe(0);
    expect(r.err).toContain("board-snapshot refused (exit 3)");
    expect(r.err, "the producer's own reason was dropped, so the refusal says nothing actionable").toContain(
      "the API said 502",
    );
  });

  test("#4069: a producer's UNMEASURED note rides to the end of stderr, where a refusal excerpt looks", () => {
    // The producer says WHY a reading is unmeasured early, on a run that exits 0;
    // the verdict comes much later. A refusal excerpt keeps only the last lines of
    // stderr (`refusalExcerpt`), so the cause never reached the shard log.
    const note = "board-snapshot: UNMEASURED — could not read what #7 closes: HTTP 403 (the #4069 cause)";
    const board = completeBoard() as unknown as Record<string, unknown>;
    delete board.repoIssues;
    const { command } = stage(
      `process.stderr.write(${JSON.stringify(`board-snapshot: resolved ${"x".repeat(30)}\n${note}\n` + "preamble line\n".repeat(30))});\n` +
        `process.stdout.write(${JSON.stringify(JSON.stringify(board))});`,
    );
    const r = run(command, ["--produce", "--spec", "specs/X.md", "--prefix", "Pipeline"]);
    expect(r.code, "the premise: an unmeasured reading refuses").not.toBe(0);
    const excerpt = refusalExcerpt(r.out, r.err);
    expect(excerpt, "the producer's cause did not reach the refusal excerpt").toContain("the #4069 cause");
    expect(excerpt).toContain("reading(s) are not met");
  }, 30_000);

  test("a producer that exits 0 with unreadable output is UNMEASURED, not an empty board", () => {
    const { command } = stage(`process.stdout.write("not a snapshot");`);
    const r = run(command, ["--produce", "--spec", "specs/X.md", "--prefix", "Pipeline"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("exited 0 and what it emitted is unreadable");
    expect(r.err, "the parse failure's own reason was not carried").toContain("it is not JSON");
  });

  test("--produce and --snapshot together refuse — two sources is a question, not a default", () => {
    const { command } = stage(ECHOING_PRODUCER);
    const planted = plant("two-sources", completeBoard());
    const r = run(command, ["--produce", "--spec", "specs/X.md", "--prefix", "Pipeline", "--snapshot", planted]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("two sources");
  });

  test("--produce with an EMPTY value on ANY forwarded flag refuses, and never spawns", () => {
    // The empty rows are round 1 of #1703, swept here because this command
    // is the third member of that population: an empty `--prefix ""` used
    // to reach the producer, which refuses it — so the reader reported the
    // CHILD's refusal for an argument it was handed itself, and the reader
    // of that message goes looking at the spec file.
    //
    // **The two MISSING rows left this list in #1718 and are the test
    // below.** Blank and absent used to be one case; they carry opposite
    // instructions. A typed empty is a mistake to name. An omitted flag
    // says nothing at all, and reaching past it to `board.engineSpec` /
    // `board.milestonePrefix` is how the bare command takes its own
    // reading.
    // **EVERY FORWARDED FLAG, derived from the list rather than written
    // out.** Round 1 of #1890: the first version of this case named
    // `--spec` and `--prefix` and left out `--repo`, which is the third
    // input the same change added — and `--repo ""` fell through to this
    // checkout's own origin, taking a live reading against a repository
    // the caller never named. A list that enumerates the flags is short by
    // one visibly; three hand-written rows are not.
    const FORWARDED = ["--spec", "--prefix", "--repo"] as const;
    const COMPLETE: Record<string, string> = {
      "--spec": "specs/X.md",
      "--prefix": "Pipeline",
      "--repo": "o/n",
    };
    const cases: string[][] = [];
    for (const flag of FORWARDED) {
      for (const empty of ["", "   "]) {
        // Every OTHER flag at a good value, so the refusal can only be
        // about the blank one.
        const argv = ["--produce"];
        for (const f of FORWARDED) argv.push(f, f === flag ? empty : COMPLETE[f]);
        cases.push(argv);
      }
    }
    for (const argv of cases) {
      // A producer that would CRASH if reached, so the refusal is proved
      // to have happened before the spawn rather than after it.
      const { command } = stage(`throw new Error("the producer was spawned without the arguments it needs");`);
      const r = run(command, argv);
      expect(r.code, `[${argv.join(" ")}] did not refuse`).not.toBe(0);
      expect(r.err).toContain("was given with no usable value");
      expect(r.err, `[${argv.join(" ")}] spawned the producer anyway`).not.toContain("the producer was spawned");
    }
  });

  /**
   * Covers SC-2618, SC-2619 (SPEC-TO-BOARD-PIPELINE-SPEC.md) — #1718.
   *
   * `rungate board-conformance` with no source at all used to fall through
   * with a null board and print five UNMEASURED rows saying `B1 has not
   * wired this reading's source yet`. It exited 1, so the terminal
   * condition was right; the DIAGNOSIS was invented, and a reader acts on
   * the reason rather than the exit code.
   */
  test("with NO source flag at all it produces, rather than reporting five readings it never took", () => {
    const { command, argvAt } = stage(ECHOING_PRODUCER);
    const r = run(command, []);
    expect(r.code, `a bare run refused a board every reading meets:\n${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain("every reading is met");
    // The producer was reached with NOTHING forwarded, which is what lets
    // it resolve the spec, the prefix and the repository from the project.
    expect(JSON.parse(readFileSync(argvAt, "utf-8")), "the bare run forwarded arguments nobody gave").toEqual([]);
    // And the sentence that used to be printed instead is gone.
    expect(r.out, "it still claims a reading's source is unwired").not.toContain("has not wired this reading");
  });

  /**
   * #5389: `board-conformance specs/X.md` used to drop the word in silence
   * and spawn the producer with nothing forwarded, so the reader got the
   * same refusal back that told them to pass the spec as the first
   * argument. The one spelling is `--spec`; a positional is refused by name
   * and no producer is spawned.
   */
  test("a positional word is refused, names --spec, and spawns no producer", () => {
    const real = stage(ECHOING_PRODUCER);
    const r = run(real.command, ["specs/X.md"]);
    expect(r.code, `a positional was not refused:\n${r.out}${r.err}`).toBe(REFUSE_EXIT);
    expect(r.err, "the refusal does not name --spec").toContain("--spec");
    expect(r.err, "the refusal does not name the word given").toContain("specs/X.md");
    expect(existsSync(real.argvAt), "the producer was spawned for a positional").toBe(false);
    // The same input against the mutant copy (REFUSE_EXIT = 0) exits 0, so
    // the refusal goes through the constant and not a literal.
    const mutant = stageAs(MUTATED, ECHOING_PRODUCER);
    expect(run(mutant, ["specs/X.md"]).code, "the positional refusal does not route through REFUSE_EXIT").toBe(0);
  });

  test("the usage line and the help listing name --spec, --prefix and --repo", () => {
    const usage = CLI_COMMANDS["board-conformance"]?.usage ?? "";
    for (const flag of ["--spec", "--prefix", "--repo"]) {
      expect(usage, `board-conformance's usage does not list ${flag}`).toContain(flag);
    }
  });

  test("an omitted --spec or --prefix under --produce forwards nothing in its place, and still spawns", () => {
    for (const [argv, forwarded] of [
      [["--produce", "--prefix", "Pipeline"], ["--prefix", "Pipeline"]],
      [["--produce", "--spec", "specs/X.md"], ["specs/X.md"]],
      [["--produce"], []],
    ] as [string[], string[]][]) {
      const { command, argvAt } = stage(ECHOING_PRODUCER);
      const r = run(command, argv);
      expect(r.code, `[${argv.join(" ")}] refused instead of letting the producer resolve the rest`).toBe(0);
      expect(
        JSON.parse(readFileSync(argvAt, "utf-8")),
        `[${argv.join(" ")}] forwarded something the caller never gave`,
      ).toEqual(forwarded);
    }
  });

  test("--snapshot alone is still read as a snapshot, and is not quietly produced over", () => {
    // The guard that makes the bare case produce is `!flags.snapshotGiven`.
    // If it were written as `!flags.produce` the snapshot path would never
    // run again, and every `--snapshot` case in this file would pass
    // anyway — they assert on readings, and the staged producer emits a
    // board meeting all of them. So the discriminator is the producer
    // CRASHING: reached at all, this case is red.
    const { command } = stage(`throw new Error("the producer was spawned over an explicit --snapshot");`);
    const planted = plant("snapshot-wins", completeBoard());
    const r = run(command, ["--snapshot", planted]);
    expect(r.code, `--snapshot alone refused:\n${r.out}${r.err}`).toBe(0);
    expect(r.err, "--snapshot was overridden by an implicit produce").not.toContain("the producer was spawned");
    expect(r.out).toContain("every reading is met");
  });

  test("a producer that hangs is killed and reported, not waited on", () => {
    // Every other failure mode here becomes a crisp refusal; a wedge was
    // the one that did not, and an unattended loop cannot observe a wedge
    // — it just stops. The producer below never exits.
    const { command } = stage(`await new Promise(() => {});`);
    const started = Date.now();
    const r = run(command, ["--produce", "--spec", "specs/X.md", "--prefix", "P"], {
      RUNGATE_PRODUCE_TIMEOUT_MS: "2000",
    });
    const elapsed = Date.now() - started;
    expect(r.code, "a hanging producer was read as a board").not.toBe(0);
    expect(r.err).toContain("was killed by");
    expect(
      elapsed,
      `the run took ${elapsed}ms against a 2000ms bound — the timeout is not what ended it`,
    ).toBeLessThan(30_000);

    // And the default is what ships. An env var set in CI, or a typo
    // falling back to 0, would disable the bound in spawnSync entirely.
    expect(PRODUCE_TIMEOUT_MS, "the default timeout is not a positive number of milliseconds").toBe(60_000);
  });

  // ── Security review of PR #1896, round 12 ────────────────────────────
  const HUNG_MARKER = "board-snapshot: resolved from origin/main at deadbeef";

  test("round 12: a producer that hangs still reports HOW FAR IT GOT", () => {
    // The kill arm was the one path reaching neither `error` nor `notes`,
    // so everything the child had already written was discarded on
    // exactly the failure where WHERE it stuck is the whole question.
    //
    // Driven through a real subprocess, not `produceBoard` in-process:
    // `PRODUCE_TIMEOUT_MS` is read once at module load, so an env edit
    // after import cannot reach it and the case would wait the full
    // default minute while proving nothing.
    const { command } = stage(
      `process.stderr.write(${JSON.stringify(HUNG_MARKER + "\n")});\n` +
        `await new Promise(() => {});`,
    );
    const r = run(command, ["--produce", "--spec", "specs/X.md", "--prefix", "P"], {
      RUNGATE_PRODUCE_TIMEOUT_MS: "2000",
    });

    expect(r.code, "a hanging producer was read as a board").not.toBe(0);
    expect(r.err, "the arm no longer reports a kill").toContain("was killed by");
    expect(
      r.err,
      "the child's provenance is still discarded on a hang — the case this round was about",
    ).toContain(HUNG_MARKER);
  });

  test("round 12: a producer that hangs SILENTLY says so, and invents nothing", () => {
    // The control. Without it the arm could append a constant string and
    // the case above would pass having read nothing the child emitted.
    const { command } = stage(`await new Promise(() => {});`);
    const r = run(command, ["--produce", "--spec", "specs/X.md", "--prefix", "P"], {
      RUNGATE_PRODUCE_TIMEOUT_MS: "2000",
    });

    expect(r.err).toContain("was killed by");
    expect(r.err).toContain("wrote nothing before it was killed");
    expect(r.err, "a line no child ever wrote").not.toContain(HUNG_MARKER);
  });

  test("--name=value and --name value forward identically — one parser, not two", () => {
    // The producer parses its own flags with `parseArgs`, which accepts
    // both spellings; this command used to read its own with
    // `argv.indexOf`, which accepts one. So `--spec=x` worked on the
    // producer and was silently refused on the path that forwards to it.
    // Two deciders for one input, disagreeing about exactly the spelling
    // that matters.
    const spaced = stage(ECHOING_PRODUCER);
    expect(run(spaced.command, ["--produce", "--spec", "specs/X.md", "--prefix", "Pipeline", "--repo", "o/n"]).code).toBe(0);
    const joined = stage(ECHOING_PRODUCER);
    expect(run(joined.command, ["--produce", "--spec=specs/X.md", "--prefix=Pipeline", "--repo=o/n"]).code).toBe(0);
    expect(
      JSON.parse(readFileSync(joined.argvAt, "utf-8")),
      "`--name=value` forwarded something different from `--name value`",
    ).toEqual(JSON.parse(readFileSync(spaced.argvAt, "utf-8")));
  });

  test("a producer that cannot be started says so, rather than reporting no output", () => {
    // `r.error` with a null status, empty stdout and empty stderr — the
    // one failure whose cause is already in hand, and the one a message
    // built from stdout/stderr alone describes as "no output".
    const { command } = stage(ECHOING_PRODUCER);
    // The OUTER spawn goes through this process's own binary, so only the
    // inner `spawnSync("bun", ...)` is the one that cannot resolve. Using
    // the name for both would fail at the outer call and the case would
    // pass having never reached the branch.
    const r = spawnSync(process.execPath, [command, "--produce", "--spec", "specs/X.md", "--prefix", "P"], {
      cwd: ROOT,
      encoding: "utf-8",
      env: { ...process.env, PATH: join(SCRATCH, "nothing-here") },
    });
    expect(r.status, `the outer spawn itself failed: ${r.error?.message ?? "no error"}`).not.toBe(0);
    expect(r.stderr, "a spawn that never started was reported as a producer that ran and said nothing").toContain(
      "could not be started",
    );
  });
});

/**
 * B3 fills `issues`, and the moment it does, every reading that counts over
 * issues starts reporting a number. `criteria-field` is the one whose source
 * B3 does NOT wire: the Criteria column is a Projects v2 custom field and
 * nothing in the snapshot's query can see it.
 *
 * An unread field and an empty field spell the same thing in JSON if the
 * producer writes `null` for both, so `criteria-field` would have read
 * `0 of 5 — 5 short` the day B3 landed: a number nobody measured, which is
 * the Silent Default Substitution shape in `.claude/rules/config-access.md`
 * wearing a denominator.
 *
 * The distinction is positional: **the key absent means not read**, and an
 * explicit `null` means read and empty. Note this is the OPPOSITE reading
 * from `satisfiedByIssue`, where absence must not count as covered — and
 * deliberately so. There, absence that reads as met certifies nothing; here,
 * absence that reads as short invents a measurement. Both resolve toward
 * refusing to claim.
 */
describe("a field the producer did not read is not a field that is empty (B4)", () => {
  const withIssues = (issues: BoardSnapshot["issues"]): BoardSnapshot => ({ ...completeBoard(), issues });

  const criteriaField = (board: BoardSnapshot) =>
    takeReadings(board).find(r => r.name === "criteria-field")!;

  test("every issue omits it: UNMEASURED, not 0 of N", () => {
    const r = criteriaField(
      withIssues([
        { number: 1, blockedBy: [], labels: ["engine"] },
        { number: 2, blockedBy: [1], labels: ["engine"] },
      ]),
    );
    expect(r.status, `an unread column was reported as ${r.why}`).toBe("unmeasured");
    expect(r.why).toContain("2");
  });

  test("SOME issues omit it: still UNMEASURED — a partial read is not a read", () => {
    // The dangerous direction. Shrinking the denominator to the rows that
    // happen to carry the field makes the reading easier to satisfy the
    // less of the population was read, and `1 of 1` is the most flattering
    // thing this command can say.
    const r = criteriaField(
      withIssues([
        { number: 1, blockedBy: [], criteriaField: "SC-2618", labels: ["engine"] },
        { number: 2, blockedBy: [1], labels: ["engine"] },
      ]),
    );
    expect(r.status, `a half-read column was reported as ${r.why}`).toBe("unmeasured");
  });

  test("read and empty is SHORT, because that is a measurement", () => {
    const r = criteriaField(
      withIssues([
        { number: 1, blockedBy: [], criteriaField: "SC-2618", labels: ["engine"] },
        { number: 2, blockedBy: [1], criteriaField: null, labels: ["engine"] },
      ]),
    );
    expect(r.status).toBe("short");
    expect(r.why).toContain("1 of 2");
  });

  test('a read-but-blank string is SHORT too, not met', () => {
    const r = criteriaField(
      withIssues([
        { number: 1, blockedBy: [], criteriaField: "   ", labels: ["engine"] },
        { number: 2, blockedBy: [1], criteriaField: "SC-2619", labels: ["engine"] },
      ]),
    );
    expect(r.status).toBe("short");
  });

  test("the unread guard does not swallow the reading — a complete board is still MET", () => {
    // Without this, returning "unmeasured" unconditionally would pass every
    // case above while making the reading incapable of ever going met.
    expect(criteriaField(completeBoard()).status).toBe("met");
  });

  test("it is scoped to criteria-field — the other issue readings still count every row", () => {
    // An `unreadable` guard that fired for every reading would turn the
    // whole command UNMEASURED the moment one column went unread, which is
    // the same defect pointed the other way.
    const half = withIssues([
      { number: 1, blockedBy: [], criteriaField: "SC-2618", labels: ["engine"] },
      { number: 2, blockedBy: [1], labels: ["engine"] },
    ]);
    const queue = takeReadings(half).find(r => r.name === "queue-label")!;
    expect(queue.status, "queue-label stopped counting because a DIFFERENT column was unread").toBe("met");
    expect(queue.why).toContain("2 of 2");
  });
});

describe("the properties the mutant depends on", () => {
  test("REFUSE_EXIT is assigned exactly once", () => {
    const decls = source.match(/REFUSE_EXIT\s*=/g) || [];
    expect(
      decls.length,
      "more than one assignment to REFUSE_EXIT — the mutant would neutralise only one of them, and the " +
        "refusals routed through the others would go on refusing while the case recorded them as caught",
    ).toBe(1);
  });

  test("no refusal bypasses REFUSE_EXIT with its own numeric literal", () => {
    // `return REFUSE_EXIT` is the only way out of `main`, so the one
    // `process.exit` is the wrapper at the bottom. An exit — or a return
    // out of `main` — carrying a bare number is a refusal the mutation
    // cannot reach, and the case it serves would go green witnessing
    // nothing.
    const inlined = [
      ...(source.match(/process\.exit\(\s*-?\d/g) || []),
      ...(source.match(/return\s+-?[1-9]\d*\s*;/g) || []),
    ];
    expect(
      inlined,
      "a refusal carries its own number instead of routing through REFUSE_EXIT, so the mutant cannot " +
        "neutralise it and every case it serves goes green having witnessed nothing",
    ).toEqual([]);
    // And the one exit that does exist is the wrapper, not a refusal.
    expect((source.match(/process\.exit\(/g) || []).length).toBe(1);
  });

  test("the script has no relative imports, or the mutant dies on module resolution", () => {
    // A mutant that fails to load exits non-zero, which is byte-identical
    // to a refusal on the channel every case above watches.
    const relative = (source.match(/from\s+["']\.[^"']*["']/g) || []);
    expect(relative, "a relative import would break the mutant copy in its temp directory").toEqual([]);
  });

  test("the mutant really does stop refusing — the mutation is observed, not assumed", () => {
    // Guards the mutation itself: if the regex ever stops matching, every
    // `refuses()` call above would compare two identical scripts and the
    // second assertion would fail loudly rather than quietly pass.
    expect(readFileSync(MUTANT, "utf-8")).toContain("REFUSE_EXIT = 0");
    // **A BARE RUN IS NO LONGER A REFUSAL** (#1718) — it produces its own
    // board. So the input that still refuses is one whose producer
    // refuses, staged identically on both sides. `run(SCRIPT, [])` here
    // would reach the live API from inside the suite and report a pass.
    const REFUSING = `process.exit(1);`;
    expect(run(stageAs(MUTATED, REFUSING), []).code, "the mutant still refused an unmeasured board").toBe(0);
    expect(run(stageAs(source, REFUSING), []).code, "the real script stopped refusing an unmeasured board").toBe(
      REFUSE_EXIT,
    );
  });
});

describe("takeReading's three states", () => {
  test("a null board is unmeasured, never met", () => {
    for (const spec of READINGS) expect(takeReading(spec, null).status).toBe("unmeasured");
  });

  test("unmeasured is not conformant", () => {
    expect(conformant(takeReadings(null))).toBe(false);
  });

  test("an empty list of readings is not conformant either", () => {
    // `[].every(...)` is true, which would make a command that took no
    // readings at all report success.
    expect(conformant([])).toBe(false);
  });
});

// ── D3: the producer's provenance reaches the caller ────────────────────
//
// `produceBoard` quoted the child's stderr on every FAILURE arm and dropped
// it on the success arm, so on the one path anybody runs daily the
// producer's provenance — which tree the spec came from, which inputs came
// from config rather than the command line, which readings it could not
// take — was captured and discarded.
//
// These cases drive the success arm through a STUB producer rather than the
// real one. That is the whole reason `producer` is a parameter: while the
// path was a constant, no case could reach the success arm without a
// network and a credential, which is why this went uncovered.
describe("D3: what the producer said on the success path", () => {
  const stub = (body: string): string => {
    const at = join(mkdtempSync(join(SCRATCH, "producer-")), "stub.ts");
    writeFileSync(at, body);
    return at;
  };

  const flags = (): Flags => ({
    listReadings: false,
    produce: true,
    snapshotGiven: false,
    readingGiven: false,
    // #1889. Not given: these cases are about the PRODUCER, and emitting
    // the readings happens after it has already answered.
    emitReadingsGiven: false,
    spec: "specs/X.md",
    specGiven: true,
    prefix: "Pipeline",
    prefixGiven: true,
    repo: "o/n",
    repoGiven: true,
    positionals: [],
  });

  const MARKER = "spec read from origin/main at deadbeef (specs/X.md)";

  test("a producer that exits 0 has its stderr RETURNED, not swallowed", () => {
    const at = stub(
      `console.error(${JSON.stringify(MARKER)});\n` +
        `console.log(${JSON.stringify(JSON.stringify(completeBoard()))});\n`,
    );
    const r = produceBoard(flags(), at);

    expect(r.error, `the stub producer refused: ${r.error}`).toBeNull();
    expect(r.board, "the stub's board did not parse, so this case witnessed nothing").not.toBeNull();
    expect(r.notes, "the producer's provenance was captured and dropped — D3's line never reaches a reader").toContain(
      MARKER,
    );
  });

  test("a producer that says nothing yields EMPTY notes, not a fabricated line", () => {
    // The control. Without it, `notes` could be a constant string and the
    // case above would pass having measured nothing the child emitted.
    const at = stub(`console.log(${JSON.stringify(JSON.stringify(completeBoard()))});\n`);
    const r = produceBoard(flags(), at);

    expect(r.error).toBeNull();
    expect(r.notes).toBe("");
  });

  test("a REFUSING producer leaves notes empty — the reason is in `error`, and once is enough", () => {
    // Not a cosmetic choice. The refusal message already quotes stderr, so
    // carrying it in `notes` as well prints the producer's one reason twice
    // with nothing saying they are the same reading.
    const at = stub(`console.error("it refused, loudly");\nprocess.exit(3);\n`);
    const r = produceBoard(flags(), at);

    expect(r.error, "a non-zero producer produced no error").not.toBeNull();
    expect(r.error).toContain("it refused, loudly");
    expect(r.notes, "the same bytes are now on screen twice").toBe("");
  });

  test("DEFAULT_PRODUCER is the real board-snapshot, so the stub never becomes the shipped default", () => {
    // A parameter with a default is a second place the path can be wrong.
    // This is the only case that names the production value.
    expect(DEFAULT_PRODUCER.endsWith("scripts/board-snapshot.ts"), DEFAULT_PRODUCER).toBe(true);
    expect(readFileSync(DEFAULT_PRODUCER, "utf-8")).toContain("board-snapshot");
  });
});

/**
 * #2612: one stage-ladder run used to produce the same board up to nine
 * times — nine API round-trips, taken at nine moments, inside one verdict.
 * A run that names a directory in `RUNGATE_BOARD_SNAPSHOT_DIR` produces each
 * board once and every later `--produce` for the same inputs reads that
 * file. The directory is the run's own, so nothing is carried between runs.
 */
describe("#2612: a run produces each board once", () => {
  const flags = (over: Partial<Flags> = {}): Flags => ({
    listReadings: false,
    produce: true,
    snapshotGiven: false,
    readingGiven: false,
    emitReadingsGiven: false,
    spec: "specs/X.md",
    specGiven: true,
    prefix: "Pipeline",
    prefixGiven: true,
    repo: "o/n",
    repoGiven: true,
    positionals: [],
    ...over,
  });

  /** A producer that appends a line to `calls` every time it runs, then emits a complete board. */
  function countingProducer(): { at: string; calls: string; runs: () => number } {
    const dir = mkdtempSync(join(SCRATCH, "producer-2612-"));
    const calls = join(dir, "calls.log");
    const at = join(dir, "stub.ts");
    writeFileSync(
      at,
      `import { appendFileSync } from "fs";\n` +
        `appendFileSync(${JSON.stringify(calls)}, "ran\\n");\n` +
        `console.log(${JSON.stringify(JSON.stringify(completeBoard()))});\n`,
    );
    return { at, calls, runs: () => (existsSync(calls) ? readFileSync(calls, "utf-8").split("\n").filter(Boolean).length : 0) };
  }

  test("the env var it reads is the one named here", () => {
    expect(BOARD_SNAPSHOT_DIR_ENV).toBe("RUNGATE_BOARD_SNAPSHOT_DIR");
  });

  test("the first produce asks the producer; the second, for the same inputs, reads what the first kept", () => {
    const p = countingProducer();
    const memo = mkdtempSync(join(SCRATCH, "memo-2612-"));
    const first = produceBoard(flags(), p.at, memo);
    expect(first.error, `the stub producer refused: ${first.error}`).toBeNull();
    expect(p.runs()).toBe(1);
    const second = produceBoard(flags(), p.at, memo);
    expect(second.error).toBeNull();
    expect(p.runs(), "the second produce asked the producer again").toBe(1);
    expect(second.board).toEqual(first.board);
    expect(second.notes, "a board read from the run's own file must say so, not pass as a fresh reading").toContain(
      "already produced",
    );
  });

  test("different inputs are different boards", () => {
    const p = countingProducer();
    const memo = mkdtempSync(join(SCRATCH, "memo-2612-"));
    produceBoard(flags(), p.at, memo);
    produceBoard(flags({ spec: "specs/Y.md" }), p.at, memo);
    produceBoard(flags({ prefix: "Convergence" }), p.at, memo);
    produceBoard(flags({ repo: "o/other" }), p.at, memo);
    expect(p.runs()).toBe(4);
  });

  test("the same flags run from two checkouts are two boards (#2618 review)", () => {
    // With no flags at all the producer resolves the spec, prefix and repo
    // from the config of the directory it runs in, so the directory is part
    // of what was asked.
    const omitted = { spec: undefined, prefix: undefined, repo: undefined };
    expect(keptBoardPath("/memo", omitted, "/work/project-a")).not.toBe(keptBoardPath("/memo", omitted, "/work/project-b"));
    expect(keptBoardPath("/memo", omitted, "/work/project-a")).toBe(keptBoardPath("/memo", omitted, "/work/project-a"));
  });

  test("with no directory named, every produce asks the producer", () => {
    const p = countingProducer();
    produceBoard(flags(), p.at, undefined);
    produceBoard(flags(), p.at, undefined);
    expect(p.runs()).toBe(2);
  });

  test("a kept board that cannot be read is UNMEASURED, never a clean board or a silent re-fetch", () => {
    const p = countingProducer();
    const memo = mkdtempSync(join(SCRATCH, "memo-2612-"));
    produceBoard(flags(), p.at, memo);
    for (const f of readdirSync(memo)) writeFileSync(join(memo, f), "{ not a board");
    const r = produceBoard(flags(), p.at, memo);
    expect(r.board).toBeNull();
    expect(r.error).toContain("already produced");
    expect(p.runs(), "an unreadable kept board was papered over by asking again").toBe(1);
  });

  test("a refusing producer keeps nothing, so the next produce asks again", () => {
    const memo = mkdtempSync(join(SCRATCH, "memo-2612-"));
    const dir = mkdtempSync(join(SCRATCH, "producer-2612-"));
    const at = join(dir, "refuse.ts");
    writeFileSync(at, `console.error("no board today");\nprocess.exit(3);\n`);
    expect(produceBoard(flags(), at, memo).error).toContain("no board today");
    expect(readdirSync(memo)).toEqual([]);
  });
});

/**
 * The offender LINES, which until review round 4 of #1903 nothing read.
 *
 * The battery above asserts a reading's status and its `why`. It never
 * asserted what an offender line SAYS, nor the cap, nor the remainder
 * arithmetic — so `offenders` could have returned `[]` from every reading,
 * or dropped the counts SC-2615 asks for by name, and the suite would have
 * stayed green. That is this repository's own *declared and nothing reads
 * it* shape (`.claude/rules/checks-must-be-able-to-fail.md`) applied to the
 * code that was shipped alongside the rule. Raised by the AI review and it
 * was right.
 *
 * Each case below names a mutation that it catches, because a case whose
 * break nobody wrote down is a case nobody can trust.
 */
describe("the offender lines are read, not just counted", () => {
  const readingNamed = (board: BoardSnapshot, name: string) =>
    takeReadings(board).find(r => r.name === name)!;

  test("spec-placement names the UNPLANNED spec AND its shortfall, not just the path", () => {
    // Catches: swapping the map body for `.map(s => s.path)`. SC-2615 says
    // "reported UNPLANNED **by name**", and the counts are what make the
    // line actionable rather than a second ratio.
    const board = completeBoard();
    board.specPlacements = [
      { path: "specs/A.md", state: "PLANNED", criteria: 4, placed: 4, board: activeBoard("Fix") },
      { path: "specs/B.md", state: "UNPLANNED", criteria: 7, placed: 2, board: activeBoard("Other") },
    ];
    const r = readingNamed(board, "spec-placement");

    expect(r.status).toBe("short");
    expect(r.offenders).toEqual(["specs/B.md — 5 of 7 criteria in no phase"]);
    expect(r.offenders[0], "the PLANNED spec was named as an offender").not.toContain("specs/A.md");
  });

  test("criteria-named names the ISSUE, and a declared `servesNone` is not an offender", () => {
    // Catches: dropping `&& !i.servesNone` from the filter, which is the
    // whole distinction SC-2616 exists for — the issue that decided would
    // be reported beside the issues nobody has answered for.
    const board = completeBoard();
    board.repoIssues = [
      { number: 11, names: ["SC-2618"], servesNone: false },
      { number: 12, names: [], servesNone: true },
      { number: 13, names: [], servesNone: false },
    ];
    const r = readingNamed(board, "criteria-named");

    expect(r.offenders).toEqual([
      "#13 — names no criterion and does not declare that it serves none",
    ]);
  });

  test("a MET reading names nobody, and an UNMEASURED one names nobody either", () => {
    // Catches: computing offenders unconditionally. An UNMEASURED reading
    // naming rows is the worse half — it did not read the population it
    // would be naming them out of, so every name would be invented.
    const met = completeBoard();
    met.repoIssues = [{ number: 11, names: ["SC-2618"], servesNone: false }];
    expect(readingNamed(met, "criteria-named").status).toBe("met");
    expect(readingNamed(met, "criteria-named").offenders).toEqual([]);

    const unread = completeBoard();
    delete unread.repoIssues;
    expect(readingNamed(unread, "criteria-named").status).toBe("unmeasured");
    expect(readingNamed(unread, "criteria-named").offenders).toEqual([]);
  });

  test("formatReading prints every offender when there are exactly OFFENDERS_SHOWN", () => {
    // The boundary on the safe side. Catches an off-by-one that truncates
    // at the cap and appends "… and 0 more".
    const offenders = Array.from({ length: OFFENDERS_SHOWN }, (_, i) => `#${i} — short`);
    const out = formatReading({
      name: "criteria-named", item: "E2", what: "w", status: "short",
      measured: 0, target: OFFENDERS_SHOWN, why: `0 of ${OFFENDERS_SHOWN}`, offenders,
    });

    for (const o of offenders) expect(out).toContain(o);
    expect(out, "a complete list was announced as truncated").not.toContain("more");
  });

  test("one past the cap prints ten and says how many were withheld", () => {
    // Catches: breaking the remainder arithmetic in either direction, and
    // catches a cap that samples silently. The count is asserted as a
    // number in the text, not as "the line exists".
    const offenders = Array.from({ length: OFFENDERS_SHOWN + 7 }, (_, i) => `#${i} — short`);
    const out = formatReading({
      name: "criteria-named", item: "E2", what: "w", status: "short",
      measured: 0, target: offenders.length, why: `0 of ${offenders.length}`, offenders,
    });

    const printed = offenders.filter(o => out.includes(o));
    expect(printed.length, "the cap printed the wrong number of rows").toBe(OFFENDERS_SHOWN);
    expect(out).toContain(`… and 7 more`);
    // Every printed row is from the FRONT of the list, so the cap is a
    // prefix and not an arbitrary sample a reader cannot reproduce.
    expect(printed).toEqual(offenders.slice(0, OFFENDERS_SHOWN));
  });

  test("the withheld count and the list length agree, over the whole boundary", () => {
    // The property, rather than three hand-picked lengths: whatever is
    // printed plus whatever is announced as withheld must equal what the
    // reading actually found. A cap and a counter that disagree is a
    // reader told a truncated list is the whole one.
    for (const n of [0, 1, OFFENDERS_SHOWN - 1, OFFENDERS_SHOWN, OFFENDERS_SHOWN + 1, 97]) {
      const offenders = Array.from({ length: n }, (_, i) => `#${i} — short`);
      const out = formatReading({
        name: "criteria-named", item: "E2", what: "w", status: "short",
        measured: 0, target: n, why: `0 of ${n}`, offenders,
      });
      const printed = offenders.filter(o => out.includes(o)).length;
      const withheld = Number(/… and (\d+) more/.exec(out)?.[1] ?? 0);
      expect(printed + withheld, `n=${n}: ${printed} printed + ${withheld} withheld`).toBe(n);
    }
  });
});

/**
 * `--emit-readings` — #1889, and written because a reviewer measured that
 * it had no coverage at all.
 *
 * Deleting either the flag-combination refusal or the `writeFileSync`
 * block left both suites green. The flag existed so that
 * `scripts/check-state-claims.ts` would never have to parse this command's
 * prose; a seam with no test is a seam that can silently stop producing.
 *
 * **What every case below holds fixed**: the board is a planted snapshot,
 * so none of this touches the network. The axis each one varies is the
 * flag, which is what had never been varied.
 */
describe("#1889: --emit-readings is the machine-readable seam", () => {
  // `out-`, deliberately not sharing a prefix with `plant`'s `emit-*`
  // snapshots. The first version collided, and the target-clearing step
  // promptly deleted the snapshot the case was about to read — which is
  // the mechanism working, found by the only instrument that could.
  const emitTo = (name: string) => join(SCRATCH, `out-${name}.json`);

  test("it writes every reading, with measured and target as NUMBERS", () => {
    // The shape is the assertion, not the exit code. The consumer reads
    // `measured` and `target` arithmetically, so a file of strings would
    // satisfy "a file was written" and break the comparison downstream.
    const out = emitTo("shape");
    const r = run(SCRIPT, [`--snapshot=${plant("emit-complete", completeBoard())}`, `--emit-readings=${out}`]);
    expect(r.code, `a conformant board refused: ${r.err}`).toBe(0);
    const written = JSON.parse(readFileSync(out, "utf8")) as {
      name: string;
      measured: number;
      target: number;
      status: string;
    }[];
    expect(written.map(x => x.name).sort()).toEqual([...READING_NAMES].sort());
    for (const row of written) {
      expect(typeof row.measured, `${row.name}.measured is not a number`).toBe("number");
      expect(typeof row.target, `${row.name}.target is not a number`).toBe("number");
      expect(["met", "short", "unmeasured"], `${row.name}.status is not a declared status`).toContain(
        row.status,
      );
    }
  });

  test("a SHORT board still emits — the file is not a conformance certificate", () => {
    // The case the write's placement exists for. Emitting only when every
    // reading is met would leave the consumer unmeasured for exactly as
    // long as anything is outstanding, which is the normal state of this
    // board. Moving the write below the `outstanding.length > 0` refusal
    // turns this red.
    const short = completeBoard();
    short.issues = [{ number: 1, blockedBy: [], criteriaField: "", labels: ["engine"] }];
    const out = emitTo("short");
    const r = run(SCRIPT, [`--snapshot=${plant("emit-short", short)}`, `--emit-readings=${out}`]);
    expect(r.code, "a short board should still refuse on the verdict").toBe(REFUSE_EXIT);
    const written = JSON.parse(readFileSync(out, "utf8")) as unknown[];
    expect(written.length, "a short board emitted nothing, so the consumer is unmeasured").toBe(
      READING_NAMES.length,
    );
  });

  test("a source that will not read leaves NO file, not a stale one", () => {
    // The hazard this flag must not create. A caller that logs the
    // non-zero exit and feeds the old file onward would be reading an
    // earlier run's board as live — the exact defect check-state-claims
    // exists to catch. The target is cleared before any source is
    // resolved, so absent is the only other state, and absent is loud.
    const out = emitTo("stale");
    const good = run(SCRIPT, [`--snapshot=${plant("emit-first", completeBoard())}`, `--emit-readings=${out}`]);
    expect(good.code).toBe(0);
    expect(readFileSync(out, "utf8").length).toBeGreaterThan(0);

    const unreadable = join(SCRATCH, "not-a-board.json");
    writeFileSync(unreadable, "{not json");
    refuses([`--snapshot=${unreadable}`, `--emit-readings=${out}`], "an unreadable snapshot");
    expect(() => readFileSync(out, "utf8"), "an earlier run's readings survived a refusal").toThrow();
  });

  test("--emit-readings with --reading or --list-readings refuses, and writes nothing", () => {
    // Both answer and return before the readings are taken as a set.
    // `--list-readings` exits ZERO, so the combination used to report
    // success having written no file — indistinguishable, to a caller
    // chaining with `&&`, from a file that was written.
    for (const other of ["--reading=milestones", "--list-readings"]) {
      const out = emitTo(`combo-${other.replace(/[^a-z]/g, "")}`);
      refuses([other, `--emit-readings=${out}`], `--emit-readings with ${other}`);
      expect(() => readFileSync(out, "utf8"), `${other} wrote a file anyway`).toThrow();
    }
  });

  test("a bare --emit-readings refuses BEFORE any board is produced", () => {
    // `parseArgs` swallows the next flag as the value and `str()` discards
    // it, so the flag is given with no path. Checked at the top of `main`,
    // like --snapshot and --reading are, rather than after a live fetch
    // that can take tens of seconds and several API calls.
    const r = run(SCRIPT, ["--emit-readings", "--snapshot", join(SCRATCH, "unused.json")]);
    expect(r.code).toBe(REFUSE_EXIT);
    expect(r.err).toContain("--emit-readings needs a path");
    // It never reached the producer, which is the half a bare exit code
    // cannot show: the producer announces the tree it read on stderr.
    expect(r.err, "the board was produced before the flag was validated").not.toContain("spec read from");
  });

  test("an UNWRITABLE path refuses before any board is produced, not at the last line", () => {
    // #1915 round 2. The clear doubles as the writability probe, because
    // `rmSync(..., { force: true })` on a path whose directory does not
    // exist succeeds silently — ENOENT is what `force` suppresses. So
    // clearing proved nothing about the write at the end of `main`, and a
    // run spent the whole board production to discover a directory that
    // was never there.
    //
    // Two shapes, because an `existsSync(dirname(...))` would pass the
    // first and fail the second — the narrower detector, which is the
    // repair to reach for here.
    const cases: [string, string][] = [
      ["a directory that does not exist", join(SCRATCH, "no-such-dir", "out.json")],
      ["a path that IS a directory", SCRATCH],
    ];
    for (const [what, out] of cases) {
      const r = run(SCRIPT, [`--emit-readings=${out}`, `--snapshot=${plant("emit-probe", completeBoard())}`]);
      expect(r.code, what).toBe(REFUSE_EXIT);
      expect(r.err, what).toContain("cannot write");
      // The half the exit code cannot show. A readable snapshot was given,
      // so without the probe this run reaches the end of `main` and
      // refuses there — same code, same stream, different mechanism.
      expect(r.err, `${what}: the board was read before the path was checked`).not.toContain(
        "spec read from",
      );
    }
  });
});

/**
 * SC-2734: `spec-placement` measures only the specs in scope. A spec held back
 * declares `board-scope: deferred` in its own frontmatter, and the deferred
 * specs are banked by path with their criteria counts in
 * `.claude/spec-deferral-ratchet.json`. The bank is an equality: a spec added
 * to it, dropped from it, swapped for another, or whose count moved makes the
 * reading UNMEASURED, so the meter cannot go green on a population shrunk by
 * swapping members (ADR-013 row 1, #1995).
 */
describe("SC-2734: deferred specs leave the meter only through a ratchet that refuses both ways", () => {
  const reading = (b: BoardSnapshot) => takeReadings(b).find(r => r.name === "spec-placement")!;
  const withDeferral = (
    deferred: { path: string; criteria: number }[],
    bank: { path: string; criteria: number }[] | undefined,
  ): BoardSnapshot => {
    const b = completeBoard();
    b.specPlacements = [
      { path: "specs/IN.md", state: "PLANNED", criteria: 4, placed: 4, board: activeBoard("Fix") },
      ...deferred.map(d => ({ path: d.path, state: "UNPLANNED" as const, criteria: d.criteria, placed: 0, deferred: true })),
    ];
    if (bank !== undefined) b.specDeferrals = bank;
    else delete b.specDeferrals;
    b.engineConfig = { spec: "specs/IN.md", prefix: "Fix" };
    return b;
  };

  test("SC-2734: a banked deferred spec is out of both sides of the ratio and names no offender", () => {
    const r = reading(withDeferral([{ path: "specs/OUT.md", criteria: 7 }], [{ path: "specs/OUT.md", criteria: 7 }]));
    expect(r.status).toBe("met");
    expect(r.target).toBe(4);
    expect(r.offenders).toEqual([]);
  });

  test("SC-2734: the same spec NOT declared deferred, and opted in, is counted and named — the control", () => {
    const b = withDeferral([], []);
    b.specPlacements!.push({ path: "specs/OUT.md", state: "UNPLANNED", criteria: 7, placed: 0, board: activeBoard("Out") });
    const r = reading(b);
    expect(r.status).toBe("short");
    expect(r.target).toBe(11);
  });

  test("SC-2734: a swapped member refuses, naming both paths", () => {
    const r = reading(withDeferral([{ path: "specs/OUT.md", criteria: 7 }], [{ path: "specs/OTHER.md", criteria: 7 }]));
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("specs/OUT.md");
    expect(r.why).toContain("specs/OTHER.md");
  });

  test("SC-2734: a rise refuses — a spec deferred that the bank does not hold", () => {
    const r = reading(withDeferral(
      [{ path: "specs/OUT.md", criteria: 7 }, { path: "specs/NEW.md", criteria: 3 }],
      [{ path: "specs/OUT.md", criteria: 7 }],
    ));
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("specs/NEW.md");
  });

  test("SC-2734: a fall refuses — a banked spec no longer deferred", () => {
    const r = reading(withDeferral(
      [{ path: "specs/OUT.md", criteria: 7 }],
      [{ path: "specs/OUT.md", criteria: 7 }, { path: "specs/GONE.md", criteria: 3 }],
    ));
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("specs/GONE.md");
  });

  test("SC-2734: a path banked twice refuses, whichever count matches", () => {
    const r = reading(withDeferral(
      [{ path: "specs/OUT.md", criteria: 7 }],
      [{ path: "specs/OUT.md", criteria: 99 }, { path: "specs/OUT.md", criteria: 7 }],
    ));
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("specs/OUT.md is in the bank more than once");
  });

  test("SC-2734: the bank is read from disk, and a bank that will not read is omitted, not empty", async () => {
    const { readDeferralBank } = await import("../scripts/board-snapshot.ts");
    const root = mkdtempSync(join(tmpdir(), "sc2734-bank-"));
    try {
      expect(readDeferralBank(root)).toEqual({});
      mkdirSync(join(root, ".claude"));
      const bank = join(root, ".claude", "spec-deferral-ratchet.json");
      writeFileSync(bank, "{ not json");
      expect(readDeferralBank(root)).toEqual({});
      writeFileSync(bank, JSON.stringify({ deferred: [{ path: "specs/X.md" }] }));
      expect(readDeferralBank(root)).toEqual({});
      writeFileSync(bank, JSON.stringify({ deferred: [{ path: "specs/X.md", criteria: 4 }] }));
      expect(readDeferralBank(root)).toEqual({ specDeferrals: [{ path: "specs/X.md", criteria: 4 }] });
      writeFileSync(bank, JSON.stringify({ deferred: [] }));
      expect(readDeferralBank(root)).toEqual({ specDeferrals: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("SC-2734: a deferred spec whose criteria count moved refuses", () => {
    const r = reading(withDeferral([{ path: "specs/OUT.md", criteria: 9 }], [{ path: "specs/OUT.md", criteria: 7 }]));
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("specs/OUT.md");
  });

  test("SC-2734: deferred specs with no bank read are UNMEASURED, not quietly excluded", () => {
    const r = reading(withDeferral([{ path: "specs/OUT.md", criteria: 7 }], undefined));
    expect(r.status).toBe("unmeasured");
    // The bank-difference path also refuses this input, so only the reason
    // says the no-bank branch is the one that ran.
    expect(r.why).toContain("was not read");
  });

  test("SC-2734: the deferral is read from frontmatter only, never from the body", async () => {
    const { declaresDeferred } = await import("../lib/spec-placement.ts");
    expect(declaresDeferred("---\ndoc-type: spec\nboard-scope: deferred\n---\n# X\n")).toBe(true);
    expect(declaresDeferred("---\ndoc-type: spec\n---\n# X\nboard-scope: deferred\n")).toBe(false);
    expect(declaresDeferred("---\ndoc-type: spec\nboard-scope: in\n---\n")).toBe(false);
    // An empty value does not borrow the next line (security review of #2013).
    expect(declaresDeferred("---\nboard-scope:\ndeferred\n---\n")).toBe(false);
    // Quotes must pair: an unterminated or mismatched quote is not a declaration.
    expect(declaresDeferred('---\nboard-scope: "deferred"\n---\n')).toBe(true);
    expect(declaresDeferred('---\nboard-scope: "deferred\n---\n')).toBe(false);
    expect(declaresDeferred(`---\nboard-scope: "deferred'\n---\n`)).toBe(false);
  });

  test("SC-2734: this tree's deferred specs equal its bank exactly, and the engine and payload are in scope", async () => {
    const { placementCoverage } = await import("../lib/spec-placement.ts");
    const { specPathSweep } = await import("../lib/board-mirror.ts");
    const cov = placementCoverage(ROOT, specPathSweep, (b, p) => readFileSync(join(b, p), "utf-8"));
    expect(cov.reading).toBe("MEASURED");
    const live = cov.specs.filter(s => s.deferred).map(s => `${s.path}=${s.criteria}`).sort();
    const bank = (JSON.parse(readFileSync(join(ROOT, ".claude/spec-deferral-ratchet.json"), "utf-8")).deferred as
      { path: string; criteria: number }[]).map(d => `${d.path}=${d.criteria}`).sort();
    expect(live.length, "no spec declares itself deferred, so the comparison measured nothing").toBeGreaterThan(0);
    expect(live).toEqual(bank);
    const inScope = cov.specs.filter(s => s.board.scope === "active" && s.criteria > 0).map(s => s.path).sort();
    expect(inScope).toEqual(["specs/CODE-REVIEW-CONVERGENCE-SPEC.md", "specs/RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md", "specs/SPEC-TO-BOARD-PIPELINE-SPEC.md"]);
  });
});

/**
 * SC-2776: `spec-placement` measures only the specs whose own frontmatter
 * opts them in — a `board:` block with `scope: active` and a prefix. A spec
 * with no block is out of both sides whatever table it carries; a block the
 * engine cannot read is reported by name; and the engine spec's block must
 * agree with `board.engineSpec` and `board.milestonePrefix`, or the
 * disagreement is reported by name (ADR-018 Decisions 1, 8 and 9).
 *
 * The frontmatter reading itself is `test/board-families.test.ts`.
 */
describe("SC-2776: spec-placement measures only opted-in specs and names every declaration it cannot read", () => {
  const reading = (b: BoardSnapshot) => takeReadings(b).find(r => r.name === "spec-placement")!;

  test("SC-2776: a spec with no board: block is out of both sides, even with criteria in no phase", () => {
    const b = completeBoard();
    b.specPlacements!.push({ path: "specs/OLD.md", state: "UNPLANNED", criteria: 9, placed: 0 });
    const r = reading(b);
    expect(r.status).toBe("met");
    expect(r.target).toBe(3);
  });

  test("SC-2776: the same spec opted in is counted and named — the control", () => {
    const b = completeBoard();
    b.specPlacements!.push({ path: "specs/OLD.md", state: "UNPLANNED", criteria: 9, placed: 0, board: activeBoard("Old") });
    // An undeclared UNPLANNED spec beside it: a short reading must not name
    // a spec it does not measure.
    b.specPlacements!.push({ path: "specs/NOT-IN.md", state: "UNPLANNED", criteria: 5, placed: 0 });
    const r = reading(b);
    expect(r.status).toBe("short");
    expect(r.target).toBe(12);
    expect(r.offenders).toEqual(["specs/OLD.md — 9 of 9 criteria in no phase"]);
  });

  test("SC-2776: a declaration the producer could not read refuses, naming the spec and the problem", () => {
    const b = completeBoard();
    b.specPlacements!.push({
      path: "specs/TYPO.md",
      state: "PLANNED",
      criteria: 2,
      placed: 2,
      board: { scope: "invalid", settings: { scope: "activ" }, problems: ["`board.scope: activ` is not a value the engine knows (active or deferred)"] },
    });
    const r = reading(b);
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("specs/TYPO.md: `board.scope: activ` is not a value the engine knows");
  });

  test("SC-2776: a row read as both active and deferred refuses by name", () => {
    const b = completeBoard();
    b.specPlacements!.push({ path: "specs/BOTH.md", state: "PLANNED", criteria: 1, placed: 1, deferred: true, board: activeBoard("B") });
    b.specDeferrals = [{ path: "specs/BOTH.md", criteria: 1 }];
    const r = reading(b);
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("specs/BOTH.md is read as both active and deferred");
  });

  test("SC-2776: an engine config nobody read is UNMEASURED, not agreement", () => {
    const b = completeBoard();
    delete b.engineConfig;
    const r = reading(b);
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("board.engineSpec and board.milestonePrefix were never read");
  });

  test("SC-2776: the engine spec not opted in refuses, naming it", () => {
    const b = completeBoard();
    b.engineConfig = { spec: "specs/EMPTY.md", prefix: "Fix" };
    const r = reading(b);
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("specs/EMPTY.md is board.engineSpec and its frontmatter does not opt it in");
  });

  test("SC-2776: the engine spec's prefix disagreeing with board.milestonePrefix refuses, naming both", () => {
    const b = completeBoard();
    b.engineConfig = { spec: "specs/A.md", prefix: "Engine" };
    const r = reading(b);
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain('specs/A.md declares board.prefix "Fix" and board.milestonePrefix is "Engine"');
  });

  test("SC-2776: board.engineSpec naming a spec the sweep never found refuses", () => {
    const b = completeBoard();
    b.engineConfig = { spec: "specs/GONE.md", prefix: "Fix" };
    expect(reading(b).why).toContain("board.engineSpec names specs/GONE.md, which the specs/ sweep did not find");
  });

  test("SC-2776: a config that names no engine spec has nothing to disagree with", () => {
    const b = completeBoard();
    b.engineConfig = { spec: null, prefix: null };
    expect(reading(b).status).toBe("met");
  });

  test("SC-2776: a board declaration present in the snapshot and malformed refuses, never reads as undeclared", () => {
    // Dropping it would turn an opted-in spec into an undeclared one, which
    // leaves the measure — the reading would get easier, not stricter.
    const dir = mkdtempSync(join(tmpdir(), "sc2776-malformed-"));
    try {
      const b = completeBoard() as unknown as { specPlacements: Record<string, unknown>[] };
      b.specPlacements[0]!.board = "active";
      const at = join(dir, "snap.json");
      writeFileSync(at, JSON.stringify(b));
      const real = run(SCRIPT, ["--snapshot", at, "--reading", "spec-placement"]);
      expect(real.out + real.err).toContain("specs/A.md: the snapshot carries a board declaration this command cannot read");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-2776: the snapshot boundary carries the declaration and the engine config through", async () => {
    const { boardDeclarationProblems } = await import("../scripts/board-conformance.ts");
    // The one function both the reading and this case consult, so a mutation
    // of it is visible here and in every case above.
    expect(boardDeclarationProblems(completeBoard().specPlacements!, completeBoard().engineConfig)).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "sc2776-boundary-"));
    try {
      const b = completeBoard();
      b.engineConfig = { spec: "specs/A.md", prefix: "Engine" };
      const at = join(dir, "snap.json");
      writeFileSync(at, JSON.stringify(b));
      const real = run(SCRIPT, ["--snapshot", at, "--reading", "spec-placement"]);
      expect(real.out + real.err).toContain('declares board.prefix "Fix" and board.milestonePrefix is "Engine"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * SC-2778: a criterion its spec places outside every phase — Blocked, Not
 * adopted — deliberate, or Not observable here — is named by
 * `criterion-coverage` and `declared-work` as declared outside phases and
 * leaves both readings' targets. It is never counted as covered by an issue,
 * and a placement value the engine does not know leaves both readings
 * UNMEASURED (ADR-018 Decision 5). The rows arrive annotated by ONE predicate,
 * `outsidePhases` in lib/spec-placement.ts (test/board-snapshot.test.ts).
 */
describe("SC-2778: a criterion placed outside every phase is declared, not missing", () => {
  const reading = (b: BoardSnapshot, name: string) => takeReadings(b).find(r => r.name === name)!;
  const BLOCKED = "Blocked — needs a second person";

  test("SC-2778: criterion-coverage leaves a declared criterion out of both sides and names it apart", () => {
    const b = completeBoard();
    b.criteria.push({ id: "CRC-E5", satisfiedByIssue: null, outside: BLOCKED });
    const r = reading(b, "criterion-coverage");
    expect(r.status).toBe("met");
    expect(r.target).toBe(3);
    expect(r.declared).toEqual([`CRC-E5 — ${BLOCKED}`]);
  });

  test("SC-2778: the same criterion with no placement is missing — the control", () => {
    const b = completeBoard();
    b.criteria.push({ id: "CRC-E5", satisfiedByIssue: null });
    const r = reading(b, "criterion-coverage");
    expect(r.status).toBe("short");
    expect(r.target).toBe(4);
    expect(r.declared).toEqual([]);
  });

  test("SC-2778: a declared criterion an issue names is never counted as covered", () => {
    const b = completeBoard();
    b.criteria.push({ id: "CRC-F1", satisfiedByIssue: 1, outside: "Not adopted — deliberate" });
    const r = reading(b, "criterion-coverage");
    // Out of both sides: not a fourth covered criterion on the strength of #1.
    expect([r.status, r.measured, r.target]).toEqual(["met", 3, 3]);
  });

  test("SC-2778: a placement value the engine does not know leaves criterion-coverage UNMEASURED, by name", () => {
    const b = completeBoard();
    b.criteria.push({ id: "CRC-X1", satisfiedByIssue: null, unknownPlacement: "Parked" });
    const r = reading(b, "criterion-coverage");
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("CRC-X1 is placed \"Parked\"");
  });

  test("SC-2778: declared-work leaves a declared criterion out, names it apart, and never asks for an issue", () => {
    const b = completeBoard();
    b.declaredWork!.push({ kind: "criterion", id: "CRC-H1", source: "specs/CRC.md", outside: "Not observable here" });
    const r = reading(b, "declared-work");
    expect([r.status, r.target]).toEqual(["met", 2]);
    expect(r.declared).toEqual(["CRC-H1 (specs/CRC.md) — Not observable here"]);
  });

  test("SC-2778: the same declared-work row with no placement is unaccounted — the control", () => {
    const b = completeBoard();
    b.declaredWork!.push({ kind: "criterion", id: "CRC-H1", source: "specs/CRC.md" });
    const r = reading(b, "declared-work");
    expect(r.status).toBe("short");
    expect(r.offenders).toEqual(["CRC-H1 (specs/CRC.md) names no open issue"]);
  });

  test("SC-2778: a placement value the engine does not know leaves declared-work UNMEASURED, by name", () => {
    const b = completeBoard();
    b.declaredWork!.push({ kind: "criterion", id: "CRC-X1", source: "specs/CRC.md", unknownPlacement: "Parked" });
    const r = reading(b, "declared-work");
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("CRC-X1 (specs/CRC.md) is placed \"Parked\"");
  });

  // Carried from PR #2308 round 7: a spec whose declaration the engine cannot
  // read leaves declared-work's population unknown, so it refuses by name
  // instead of measuring a population with that spec silently missing.
  test("SC-2778: a spec whose board: declaration cannot be read leaves declared-work UNMEASURED, by name", () => {
    const b = completeBoard();
    b.specPlacements!.push({
      path: "specs/TYPO.md",
      state: "UNPLANNED",
      criteria: 2,
      placed: 0,
      board: { scope: "invalid", settings: { scope: "activ" }, problems: ["`board.scope: activ` is not a value the engine knows (active or deferred)"] },
    });
    const r = reading(b, "declared-work");
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("specs/TYPO.md: `board.scope: activ`");
  });

  test("SC-2778: the declared line prints on a MET reading — named apart, not only when short", () => {
    const b = completeBoard();
    b.criteria.push({ id: "CRC-E5", satisfiedByIssue: null, outside: BLOCKED });
    const text = formatReading(reading(b, "criterion-coverage"));
    expect(text).toContain("MET");
    expect(text).toContain(`declared outside phases (1): CRC-E5 — ${BLOCKED}`);
  });

  test("SC-2778: the annotations cross the snapshot boundary", () => {
    const b = completeBoard();
    b.criteria.push({ id: "CRC-E5", satisfiedByIssue: null, outside: BLOCKED });
    b.declaredWork!.push({ kind: "criterion", id: "CRC-X1", source: "specs/CRC.md", unknownPlacement: "Parked" });
    const read = readSnapshotText(JSON.stringify(b)).board!;
    expect(read.criteria.find(x => x.id === "CRC-E5")?.outside).toBe(BLOCKED);
    expect(read.declaredWork!.find(w => w.id === "CRC-X1")?.unknownPlacement).toBe("Parked");
  });
});


/**
 * #2323 / SC-2752: a criterion an ADR this change accepts plans is planned,
 * named apart, and never unaccounted. The merge files its issue, so before
 * the merge nobody could have filed it.
 */
describe("#2323 / SC-2752: declared-work reads a criterion an unmerged ADR plans as planned", () => {
  const reading = (b: BoardSnapshot) => takeReadings(b).find(r => r.name === "declared-work")!;
  const ADR = "docs/adr/ADR-099-a-plan.md";

  test("#2323: a planned criterion leaves both sides and is named apart, under its own heading", () => {
    const b = completeBoard();
    b.declaredWork!.push({ kind: "criterion", id: "SC-9601", source: "specs/E.md", planned: ADR });
    const r = reading(b);
    expect([r.status, r.target]).toEqual(["met", 2]);
    expect(r.planned).toEqual([`SC-9601 (specs/E.md) — ${ADR}`]);
    expect(r.declared).toEqual([]);
    const text = formatReading(r);
    expect(text).toContain(`planned by an ADR this change accepts (1): SC-9601 (specs/E.md) — ${ADR}`);
    expect(text).not.toContain("declared outside phases");
  });

  test("#2323: the same criterion with no plan names no open issue — the control", () => {
    const b = completeBoard();
    b.declaredWork!.push({ kind: "criterion", id: "SC-9601", source: "specs/E.md" });
    const r = reading(b);
    expect(r.status).toBe("short");
    expect(r.offenders).toEqual(["SC-9601 (specs/E.md) names no open issue"]);
    expect(r.planned).toEqual([]);
  });

  test("#2323: the snapshot reader carries the mark, and an absent key is not planned", () => {
    const b = completeBoard();
    b.declaredWork!.push({ kind: "criterion", id: "SC-9601", source: "specs/E.md", planned: ADR });
    b.declaredWork!.push({ kind: "criterion", id: "SC-9602", source: "specs/E.md" });
    const read = readSnapshotText(JSON.stringify(b));
    expect("board" in read).toBe(true);
    const rows = (read as { board: BoardSnapshot }).board.declaredWork!.filter(w => w.id.startsWith("SC-96"));
    expect(rows).toStrictEqual([
      { kind: "criterion", id: "SC-9601", source: "specs/E.md", planned: ADR },
      { kind: "criterion", id: "SC-9602", source: "specs/E.md" },
    ]);
  });

  test("#2323: a planned mark that is present and unreadable unreads the population — UNMEASURED, never 'not planned'", () => {
    // Dropping the mark would put the row back among the ones that need an
    // issue: the SC-2752 rule for a row this command cannot identify.
    for (const bad of ["", 7, null, ["x"]]) {
      const b = completeBoard();
      b.declaredWork!.push({ kind: "criterion", id: "SC-9602", source: "specs/E.md", planned: bad } as never);
      const read = readSnapshotText(JSON.stringify(b));
      expect("board" in read, `planned: ${JSON.stringify(bad)}`).toBe(true);
      const board = (read as { board: BoardSnapshot }).board;
      expect(board.declaredWork, `planned: ${JSON.stringify(bad)}`).toBeUndefined();
      expect(reading(board).status, `planned: ${JSON.stringify(bad)}`).toBe("unmeasured");
    }
  });

  test("#2323: a criterion both declared outside phases and planned is named on both lines", () => {
    const b = completeBoard();
    b.declaredWork!.push({ kind: "criterion", id: "SC-9603", source: "specs/E.md", outside: "Blocked", planned: ADR });
    const r = reading(b);
    expect([r.status, r.target]).toEqual(["met", 2]);
    expect(r.declared).toEqual(["SC-9603 (specs/E.md) — Blocked"]);
    expect(r.planned).toEqual([`SC-9603 (specs/E.md) — ${ADR}`]);
    const text = formatReading(r);
    expect(text).toContain("declared outside phases (1): SC-9603");
    expect(text).toContain("planned by an ADR this change accepts (1): SC-9603");
  });
});

/**
 * #2645: a finished engine — every criterion recorded true, no engine issue
 * open — read four readings 0 of 0, UNMEASURED, and `board-conformance`
 * exited 1 on main the moment #1722 closed. The stage ladder runs it inside
 * the required `test` check, so every pull request went red.
 *
 * What was broken to prove it: `engineFinished` answering null puts the
 * three issue-scoped readings back to UNMEASURED, which the first case
 * catches; the unticked case and the empty-board case hold the other side,
 * so a reason handed out unconditionally is caught too.
 */
describe("#2645: a finished engine reads MET, not 0 of 0", () => {
  const finishedBoard = (): BoardSnapshot => ({
    ...completeBoard(),
    issues: [],
    criteria: [
      { id: "SC-2618", satisfiedByIssue: null, recordedTrue: true },
      { id: "SC-2619", satisfiedByIssue: null, recordedTrue: true },
      { id: "SC-2620", satisfiedByIssue: null, recordedTrue: true },
    ],
    plannedEdges: [],
  });
  const engineFour = ["criterion-coverage", "blocked-by-edges", "criteria-field", "queue-label"];
  const read = (b: BoardSnapshot) => new Map(takeReadings(b).map(r => [r.name, r]));

  test("every engine reading is MET, and the issue-scoped three say the engine is finished", () => {
    const readings = read(finishedBoard());
    for (const name of engineFour) {
      expect(readings.get(name)!.status, `${name}: ${readings.get(name)!.why}`).toBe("met");
    }
    expect(readings.get("criterion-coverage")!.why).toBe("3 of 3");
    for (const name of ["blocked-by-edges", "criteria-field", "queue-label"]) {
      expect(readings.get(name)!.why).toContain("the engine is finished");
    }
  });

  test("one criterion still untrue: coverage is SHORT, and 0 of 0 stays UNMEASURED", () => {
    const b = finishedBoard();
    b.criteria[1] = { id: "SC-2619", satisfiedByIssue: null, recordedTrue: false };
    const readings = read(b);
    expect(readings.get("criterion-coverage")!.status).toBe("short");
    for (const name of ["blocked-by-edges", "criteria-field", "queue-label"]) {
      expect(readings.get(name)!.status, `${name} took an unfinished engine as finished`).toBe("unmeasured");
    }
  });

  test("a criterion placed outside every phase does not hold the engine open", () => {
    const b = finishedBoard();
    b.criteria.push({ id: "SC-2621", satisfiedByIssue: null, recordedTrue: false, outside: "Not adopted — deliberate" });
    expect(engineFinished(b)).not.toBeNull();
  });

  test("an empty board is still not a finished one", () => {
    expect(engineFinished({ ...finishedBoard(), criteria: [] })).toBeNull();
    const empty = plant("empty-2645", { issues: [], criteria: [], phases: [] });
    refuses(["--snapshot", empty], "a board with nothing on it");
  });

  test("an open engine issue means the engine is not finished, whatever is ticked", () => {
    expect(engineFinished({ ...finishedBoard(), issues: completeBoard().issues })).toBeNull();
  });
});

/**
 * #2951 (Jason's call, 2026-11-29: report-only, the way ADR-028 decision 4
 * starts its checks): `files-drift` names each placed issue whose "Files this
 * will change" is a different set of paths from its ADR row's Files cell. It
 * is printed and emitted, and it is not counted in any exit.
 *
 * Broken to prove it: deleting the `reportOnly` filter in `conformant` / `main`
 * turns the exit-zero cases red; making `measure` compare lengths only turns
 * the same-size-different-file case green.
 */
describe("#2951: files-drift reads a placed issue's file list against its ADR row, and is report-only", () => {
  const spec = () => READINGS.find(r => r.name === "files-drift")!;
  const reading = (b: BoardSnapshot) => takeReading(spec(), b);
  const row = (issueFiles: string[] | null, rowFiles = ["lib/a.ts", "src/consumer-registry.ts"]) => ({
    issue: 2431,
    outcome: "A placed row",
    adr: "docs/adr/ADR-61.md",
    rowFiles,
    issueFiles,
  });

  test("the case seen on asaCommandCenter: a row with an added file, its issue listing the old set, reads SHORT and names the file", () => {
    const b = completeBoard();
    b.placedFiles = [row(["lib/a.ts"])];
    const r = reading(b);
    expect(r.status).toBe("short");
    expect(r.measured).toBe(0);
    expect(r.target).toBe(1);
    expect(r.offenders.join("\n")).toContain("#2431");
    expect(r.offenders.join("\n")).toContain("src/consumer-registry.ts");
    expect(r.offenders.join("\n")).toContain("docs/adr/ADR-61.md");
  });

  test("a file the issue has and the row dropped is named too", () => {
    const b = completeBoard();
    b.placedFiles = [row(["lib/a.ts", "src/consumer-registry.ts", "lib/old.ts"])];
    expect(reading(b).offenders.join("\n")).toContain("lib/old.ts");
  });

  test("same size, different file is SHORT: a length comparison would call it met", () => {
    const b = completeBoard();
    b.placedFiles = [row(["lib/a.ts", "lib/other.ts"])];
    expect(reading(b).status).toBe("short");
  });

  test("the same set in another order is met", () => {
    const b = completeBoard();
    b.placedFiles = [row(["src/consumer-registry.ts", "lib/a.ts"])];
    expect(reading(b).status).toBe("met");
  });

  test("an issue whose Files section could not be read is UNMEASURED, naming it; so is a producer that never read the placements", () => {
    const b = completeBoard();
    b.placedFiles = [row(null)];
    const r = reading(b);
    expect(r.status).toBe("unmeasured");
    expect(r.why).toContain("#2431");
    delete b.placedFiles;
    expect(reading(b).status).toBe("unmeasured");
  });

  test("nothing placed is met, not UNMEASURED: the placements were read and none is open", () => {
    const b = completeBoard();
    b.placedFiles = [];
    expect(reading(b).status).toBe("met");
  });

  test("it is declared report-only, and every other reading is not", () => {
    expect(READINGS.filter(r => r.reportOnly === true).map(r => r.name)).toEqual(["files-drift"]);
  });

  test("a SHORT files-drift is not counted: conformant() holds, and the whole-board command exits 0 saying so", () => {
    const b = completeBoard();
    b.placedFiles = [row(["lib/a.ts"])];
    const readings = takeReadings(b);
    expect(readings.find(r => r.name === "files-drift")!.status).toBe("short");
    expect(conformant(readings)).toBe(true);
    const r = run(SCRIPT, ["--snapshot", plant("drift-whole", b)]);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain("SHORT       files-drift");
    expect(r.out).toContain("report only");
    // The phrase stays (the goal's verdict reads it) and says what it covers.
    expect(r.out, "a short report-only reading was passed off as every reading met").toContain("every reading is met that the exit counts");
    expect(r.out).toContain("Report-only, not counted: files-drift (short)");
  });

  test("it is still printed by --reading, and that run does not refuse either", () => {
    const b = completeBoard();
    b.placedFiles = [row(["lib/a.ts"])];
    const r = run(SCRIPT, ["--snapshot", plant("drift-named", b), "--reading", "files-drift"]);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain("SHORT");
  });

  test("it is emitted with the others, flagged report-only, even when short", () => {
    const b = completeBoard();
    b.placedFiles = [row(["lib/a.ts"])];
    const out = join(SCRATCH, "drift-emitted.json");
    const r = run(SCRIPT, [`--snapshot=${plant("drift-emit", b)}`, `--emit-readings=${out}`]);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    const written = JSON.parse(readFileSync(out, "utf8")) as { name: string; status: string; reportOnly?: boolean }[];
    const mine = written.find(x => x.name === "files-drift")!;
    expect(mine.status).toBe("short");
    expect(mine.reportOnly).toBe(true);
    expect(written.filter(x => x.reportOnly === true)).toHaveLength(1);
  });

  test("another reading short still refuses beside a short files-drift: report-only excuses only itself", () => {
    const b = completeBoard();
    b.placedFiles = [row(["lib/a.ts"])];
    b.issues[1]!.labels = ["bug"];
    refuses(["--snapshot", plant("drift-and-queue", b)], "queue-label short beside files-drift short");
  });

  test("a snapshot's placedFiles is read in, and a malformed row leaves the population unread", () => {
    const b = completeBoard();
    const ok = readSnapshotText(JSON.stringify(b));
    expect(ok.board?.placedFiles).toEqual(b.placedFiles);
    const bad = JSON.parse(JSON.stringify(b)) as { placedFiles: unknown[] };
    bad.placedFiles = [{ issue: "two", outcome: "x", adr: "a", rowFiles: [], issueFiles: [] }];
    expect(readSnapshotText(JSON.stringify(bad)).board?.placedFiles, "a malformed row shortened the population").toBeUndefined();
  });
});

// #3952 (a prerequisite of the merge-base criterion, not that criterion): a consumer that reads a refusal against the merge base must tell
// "the board is short" from "the tool failed". The exit code is the same for both;
// the marker on stderr is the only thing that differs.
describe("a measured-short refusal prints MEASURED SHORT; a failure to measure does not", () => {
  test("a reading planted short prints the marker, whole board and one reading alike", () => {
    const b = completeBoard();
    b.issues[1]!.labels = ["bug"];
    const at = plant("marker-short", b);
    for (const args of [["--snapshot", at, "--reading", "queue-label"], ["--snapshot", at]]) {
      const r = run(SCRIPT, args);
      expect(r.code).toBe(REFUSE_EXIT);
      expect(r.err, `[${args.join(" ")}] refused short without the marker`).toContain(MEASURED_SHORT_MARKER);
    }
  });

  test("a board that is met prints no marker", () => {
    const r = run(SCRIPT, ["--snapshot", plant("marker-met", completeBoard()), "--reading", "queue-label"]);
    expect(r.code).toBe(0);
    expect(r.err).not.toContain(MEASURED_SHORT_MARKER);
  });

  test("an unreadable snapshot refuses the same code with no marker", () => {
    const junk = join(SCRATCH, "marker-junk.json");
    writeFileSync(junk, "{ not a board");
    for (const args of [["--snapshot", junk], ["--snapshot", join(SCRATCH, "does-not-exist.json")]]) {
      const r = run(SCRIPT, args);
      expect(r.code, `[${args.join(" ")}]`).toBe(REFUSE_EXIT);
      expect(r.err, `[${args.join(" ")}] a failure to measure carried the measured-short marker`).not.toContain(MEASURED_SHORT_MARKER);
    }
  });

  test("the marker is a distinct, stable string", () => {
    expect(MEASURED_SHORT_MARKER).toBe("board-conformance: MEASURED SHORT");
  });
});
