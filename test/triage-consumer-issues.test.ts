/**
 * #2340: a consumer's issue gets a triage verdict from one decider, ADR-020
 * Decision 1.
 *
 * Covers SC-2782 (SPEC-TO-BOARD-PIPELINE-SPEC.md).
 *
 * The decider is `triageVerdict`; the CLI only reads the tracker, asks it,
 * and writes what it answered. Every fixture criterion id is in the 9000+
 * fixture range (`test/sc-fixture-namespace.test.ts`).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  CONSUMER_LABEL,
  triageVerdict,
  verdictComment,
  verdictIn,
  verdictMarker,
  trustedBodies,
  WORKFLOW_BOT,
  type IssueComment,
  type OpenPull,
  type TriageIssue,
} from "../lib/consumer-triage";
import type { PlacingFamily } from "../lib/issue-repair";
import { decomposedBody, PLANNED_ISSUE_FOOTER } from "../lib/issue-decomposition";
import { completePullFiles, main, REFUSAL_EXIT, type TriageGitHub } from "../scripts/consumer-triage";

const P9 = "Zq Phase 9 — the active one";
const P10 = "Zq Phase 10 — later";

const FAMILY: PlacingFamily = {
  prefix: "Zq",
  stated: ["SC-9811", "SC-9812", "SC-9813"],
  placements: new Map([
    ["SC-9811", "Phase 9"],
    ["SC-9812", "Phase 10"],
    ["SC-9813", "Phase 10"],
  ]),
  milestones: new Map([
    [9, P9],
    [10, P10],
  ]),
};

const files = (...paths: string[]) => `## Files this will change\n\n${paths.map(p => `- \`${p}\``).join("\n")}\n`;

/** Open work already on the tracker. */
const ACTIVE_WORK: TriageIssue = { number: 100, title: "Engine work in phase 9", body: files("lib/engine-a.ts"), milestone: P9 };
const LATER_WORK: TriageIssue = {
  number: 101,
  title: "Later engine work",
  body: `Serves SC-9812.\n\n${files("lib/engine-b.ts")}`,
  milestone: P10,
};
const UNPLACED_WORK: TriageIssue = { number: 102, title: "Unplaced chore", body: files("lib/engine-c.ts"), milestone: null };

const DUP_BODY =
  "The `alphaReader` drops the `betaWriter` row when `gammaCount` is zero, in `lib/dup-one.ts` and `lib/dup-two.ts`.";
const ORIGINAL: TriageIssue = { number: 103, title: "alphaReader drops a row", body: DUP_BODY, milestone: P10 };

const PULL: OpenPull = { number: 150, title: "A change in flight", body: "", milestone: P10, files: ["lib/in-flight.ts"] };

const consumer = (number: number, body: string, milestone: string | null = null): TriageIssue => ({
  number,
  title: `A consumer report ${number}`,
  body,
  milestone,
});

const ctx = (over: Partial<Parameters<typeof triageVerdict>[1]> = {}) => ({
  openIssues: [ACTIVE_WORK, LATER_WORK, UNPLACED_WORK, ORIGINAL],
  openPulls: [PULL],
  families: [FAMILY],
  enginePrefix: "Zq",
  ...over,
});

describe("SC-2782: one decider gives a consumer's issue exactly one verdict, the first that fits", () => {
  test("DUPLICATE: the arbiter's duplicate test matches an older open issue", () => {
    const issue = consumer(200, DUP_BODY);
    const t = triageVerdict(issue, ctx({ openIssues: [...ctx().openIssues, issue] }));
    expect(t.kind).toBe("DUPLICATE");
    if (t.kind === "DUPLICATE") expect(t.of).toBe(103);
  });

  test("DUPLICATE is only ever of an OLDER issue, so two consumer reports cannot each be the other's duplicate", () => {
    const older = consumer(200, DUP_BODY);
    const newer = consumer(201, DUP_BODY);
    const open = [ACTIVE_WORK, older, newer];
    const first = triageVerdict(older, ctx({ openIssues: open }));
    const second = triageVerdict(newer, ctx({ openIssues: open }));
    expect(first.kind).not.toBe("DUPLICATE");
    expect(second.kind).toBe("DUPLICATE");
    if (second.kind === "DUPLICATE") expect(second.of).toBe(200);
  });

  test("PLACED: it names a placed criterion, and SC-2779's decider names the phase", () => {
    const t = triageVerdict(consumer(202, "This needs SC-9811 to hold."), ctx());
    expect(t).toMatchObject({ kind: "PLACED", milestone: P9 });
  });

  test("OVERLAPS: its declared files meet an open issue's, and it joins that issue's milestone", () => {
    const t = triageVerdict(consumer(203, files("lib/engine-b.ts", "lib/other.ts")), ctx());
    expect(t).toMatchObject({ kind: "OVERLAPS", of: 101, milestone: P10, shared: ["lib/engine-b.ts"] });
  });

  test("OVERLAPS: a file an open pull request changes counts, and it joins the pull request's milestone", () => {
    const t = triageVerdict(consumer(204, files("lib/in-flight.ts")), ctx());
    expect(t).toMatchObject({ kind: "OVERLAPS", of: 150, milestone: P10, shared: ["lib/in-flight.ts"] });
  });

  test("OVERLAPS: a criterion an open issue names counts, when the criterion is placed nowhere that would PLACE it", () => {
    // SC-9813 is placed in Phase 10, so on its own it PLACES. Read with a family
    // that does not place it, the shared criterion is what joins the two.
    const unplacing: PlacingFamily = { ...FAMILY, placements: new Map([["SC-9811", "Phase 9"], ["SC-9812", "Phase 10"]]) };
    const named: TriageIssue = { number: 104, title: "Names a criterion", body: "Serves SC-9813.", milestone: P10 };
    const t = triageVerdict(consumer(205, "Touches SC-9813 too."), ctx({ families: [unplacing], openIssues: [ACTIVE_WORK, named] }));
    expect(t).toMatchObject({ kind: "OVERLAPS", of: 104, milestone: P10, shared: ["SC-9813"] });
  });

  test("OVERLAPS skips open work with no milestone, because there is nothing to join", () => {
    const t = triageVerdict(consumer(206, files("lib/engine-c.ts")), ctx());
    expect(t).toMatchObject({ kind: "ACTIVE", milestone: P9 });
  });

  test("ACTIVE: none of the above, so it joins the lowest engine phase with an open issue", () => {
    const t = triageVerdict(consumer(207, "Something is off and I cannot say where."), ctx());
    expect(t).toMatchObject({ kind: "ACTIVE", milestone: P9 });
  });

  test("the order is the ADR's: a duplicate that also names a placed criterion is a DUPLICATE", () => {
    const issue = consumer(208, `${DUP_BODY} It needs SC-9811.`);
    expect(triageVerdict(issue, ctx()).kind).toBe("DUPLICATE");
  });

  test("the order is the ADR's: a placed criterion beats a shared file", () => {
    const t = triageVerdict(consumer(209, `Needs SC-9811.\n\n${files("lib/engine-b.ts")}`), ctx());
    expect(t).toMatchObject({ kind: "PLACED", milestone: P9 });
  });

  test("a milestone a person already set is never moved: LEFT, with no verdict", () => {
    const t = triageVerdict(consumer(210, files("lib/engine-b.ts"), "Somewhere Else"), ctx());
    expect(t.kind).toBe("LEFT");
  });

  test("an unmarked issue already in the milestone triage would pick, carrying the queue label, is finished (review of #2356)", () => {
    // A previous --write set the milestone and the label, then the comment failed.
    const labelled = (i: TriageIssue) => ({ ...i, labels: ["zq-queue"] });
    const t = triageVerdict(labelled(consumer(213, "Something is off and I cannot say where.", P9)), ctx({ queueLabel: "zq-queue" }));
    expect(t).toMatchObject({ kind: "ACTIVE", milestone: P9 });
    const o = triageVerdict(labelled(consumer(214, files("lib/engine-b.ts"), P10)), ctx({ queueLabel: "zq-queue" }));
    expect(o).toMatchObject({ kind: "OVERLAPS", of: 101, milestone: P10 });
  });

  // #2364: the recommendation matching a milestone is not evidence a run set
  // it. Only the queue label, written after the milestone, is.
  test("#2364: a person's milestone that happens to match, with no queue label, is LEFT and gets no verdict", () => {
    const vague = "Something is off and I cannot say where.";
    expect(triageVerdict(consumer(215, vague, P9), ctx({ queueLabel: "zq-queue" })).kind).toBe("LEFT");
    expect(triageVerdict({ ...consumer(216, vague, P9), labels: ["other"] }, ctx({ queueLabel: "zq-queue" })).kind).toBe("LEFT");
  });

  test("#2367 review: a cut label list that lacks the queue label is REFUSED, never read as a person's milestone", () => {
    const cut = { ...consumer(218, "Something is off and I cannot say where.", P9), labels: ["from-consumer"], labelsTruncated: true };
    expect(triageVerdict(cut, ctx({ queueLabel: "zq-queue" })).kind).toBe("REFUSED");
    // The label inside the page that was read is still evidence.
    const inPage = { ...cut, labels: ["from-consumer", "zq-queue"] };
    expect(triageVerdict(inPage, ctx({ queueLabel: "zq-queue" })).kind).toBe("ACTIVE");
  });

  test("#2364: with no queue label configured there is no evidence of a stopped run, so a matching milestone is LEFT", () => {
    const t = triageVerdict({ ...consumer(217, "Something is off and I cannot say where.", P9), labels: ["zq-queue"] }, ctx({ queueLabel: null }));
    expect(t.kind).toBe("LEFT");
  });

  test("a phase with no milestone is REFUSED, never guessed", () => {
    const noP9: PlacingFamily = { ...FAMILY, milestones: new Map([[10, P10]]) };
    const t = triageVerdict(consumer(211, "Needs SC-9811."), ctx({ families: [noP9] }));
    expect(t.kind).toBe("REFUSED");
  });

  test("SC-2832: a criterion whose phase milestone is closed is not PLACED into it, and the verdict falls through", () => {
    const closed: PlacingFamily = { ...FAMILY, closedPhases: new Set([9]) };
    // A closed milestone holds no open work, so the fixture has none in P9.
    const t = triageVerdict(consumer(218, "Needs SC-9811."), ctx({ families: [closed], openIssues: [LATER_WORK, UNPLACED_WORK, ORIGINAL] }));
    expect(t.kind).not.toBe("PLACED");
    expect(t.kind).not.toBe("REFUSED");
    expect(t).toMatchObject({ kind: "ACTIVE", milestone: P10 });
  });

  test("no open issue in any phase milestone: ACTIVE has nowhere to go, so it is REFUSED", () => {
    const t = triageVerdict(consumer(212, "Vague report."), ctx({ openIssues: [UNPLACED_WORK], openPulls: [] }));
    expect(t.kind).toBe("REFUSED");
  });
});

describe("SC-2782: each verdict is recorded as a marker comment the reading can find", () => {
  test("verdictIn reads the marker back, and reads nothing from a comment without one", () => {
    const comment = verdictComment({ kind: "ACTIVE", milestone: P9, why: "x" });
    expect(comment.startsWith(verdictMarker("ACTIVE"))).toBe(true);
    expect(verdictIn(["a plain comment", comment])).toBe("ACTIVE");
    expect(verdictIn(["a plain comment", "mentions rungate:consumer-triage in prose"])).toBeNull();
  });

  test("only a marker from someone with push access, or from the workflow, counts", () => {
    const marker = verdictMarker("PLACED");
    const by = (author: string, association: string): IssueComment => ({ body: marker, author, association });
    for (const a of ["OWNER", "MEMBER", "COLLABORATOR"]) expect(verdictIn(trustedBodies([by("someone", a)]))).toBe("PLACED");
    expect(verdictIn(trustedBodies([by(WORKFLOW_BOT, "NONE")]))).toBe("PLACED");
    for (const a of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE"]) expect(verdictIn(trustedBodies([by("reporter", a)]))).toBeNull();
  });

  test("every verdict kind round-trips through its marker", () => {
    for (const kind of ["DUPLICATE", "PLACED", "OVERLAPS", "ACTIVE"] as const) {
      expect(verdictIn([verdictMarker(kind)])).toBe(kind);
    }
  });
});

// ── The CLI: reads, asks the decider, writes what it said ────────────────

interface Wrote {
  op: "comment" | "milestone" | "label";
  number: number;
  value: string;
}

const MARKED: Record<number, IssueComment[]> = {
  302: [{ body: verdictMarker("ACTIVE"), author: WORKFLOW_BOT, association: "NONE" }],
  // The reporter marking their own issue: it must not count.
  300: [{ body: verdictMarker("ACTIVE"), author: "outsider", association: "NONE" }],
};

function fakeGitHub(over: Partial<TriageGitHub> = {}): { gh: TriageGitHub; wrote: Wrote[] } {
  const wrote: Wrote[] = [];
  const issues = [
    { ...ACTIVE_WORK, labels: ["engine"] },
    { ...LATER_WORK, labels: ["engine"] },
    { ...consumer(300, "Needs SC-9811."), labels: [CONSUMER_LABEL] },
    { ...consumer(301, DUP_BODY), labels: [CONSUMER_LABEL] },
    { ...consumer(302, "Already triaged."), labels: [CONSUMER_LABEL] },
    { ...ORIGINAL, labels: [] },
  ];
  const gh: TriageGitHub = {
    milestones: async () => [],
    openIssues: async () => issues,
    openPulls: async () => [PULL],
    comments: async (_repo, n) => MARKED[n] ?? [],
    comment: async (_repo, number, value) => void wrote.push({ op: "comment", number, value }),
    setMilestone: async (_repo, number, value) => void wrote.push({ op: "milestone", number, value }),
    addLabel: async (_repo, number, value) => void wrote.push({ op: "label", number, value }),
    families: () => ({ families: [FAMILY], refusals: [] }),
    fileComments: async () => [],
    ...over,
  };
  return { gh, wrote };
}

function scratchRoot(queueLabel: string | null): string {
  const root = mkdtempSync(join(tmpdir(), "consumer-triage-"));
  mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
  const board: Record<string, string> = { milestonePrefix: "Zq" };
  if (queueLabel !== null) board.queueLabel = queueLabel;
  writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ board }));
  return root;
}

async function run(argv: string[], gh: TriageGitHub, queueLabel: string | null = "engine") {
  const root = scratchRoot(queueLabel);
  const out: string[] = [];
  const log = console.log;
  const err = console.error;
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  console.error = (...a: unknown[]) => void out.push(a.join(" "));
  try {
    const code = await main(["--repo", "o/r", "--project-root", root, ...argv], gh);
    return { code, out: out.join("\n") };
  } finally {
    console.log = log;
    console.error = err;
    rmSync(root, { recursive: true, force: true });
  }
}

describe("SC-2782: rungate consumer-triage --write gives the verdict with no hand edit", () => {
  test("without --write nothing is written, and each verdict is printed", async () => {
    const { gh, wrote } = fakeGitHub();
    const r = await run([], gh);
    expect(r.code).toBe(0);
    expect(wrote).toEqual([]);
    expect(r.out).toContain("#300");
    expect(r.out).toContain("PLACED");
    expect(r.out).toContain("DUPLICATE");
  });

  test("--write: queue label, then milestone, the marker comment last; DUPLICATE gets only the comment", async () => {
    const { gh, wrote } = fakeGitHub();
    const r = await run(["--write"], gh);
    expect(r.code).toBe(0);
    expect(wrote.filter(w => w.number === 300).map(w => w.op)).toEqual(["label", "milestone", "comment"]);
    expect(wrote.find(w => w.number === 300 && w.op === "milestone")?.value).toBe(P9);
    expect(wrote.find(w => w.number === 300 && w.op === "label")?.value).toBe("engine");
    expect(verdictIn([wrote.find(w => w.number === 300 && w.op === "comment")!.value])).toBe("PLACED");
    expect(wrote.filter(w => w.number === 301).map(w => w.op)).toEqual(["comment"]);
    expect(wrote.find(w => w.number === 301)!.value).toContain("#103");
  });

  // Review of #2367: the label goes first so that a milestone a run set always
  // has the label beside it. A run that dies after the label leaves no
  // milestone, and the next run places it as new.
  test("#2364 review: a run that set the label and failed on the milestone is placed by the next run, not LEFT", async () => {
    const first = fakeGitHub({ setMilestone: async () => { throw new Error("milestone write refused"); } });
    const r1 = await run(["--write"], first.gh);
    expect(r1.code).not.toBe(0);
    expect(first.wrote.filter(w => w.number === 300).map(w => w.op)).toEqual(["label"]);
    const again = fakeGitHub({
      openIssues: async () => [
        { ...ACTIVE_WORK, labels: ["engine"] },
        { ...consumer(300, "Needs SC-9811."), labels: [CONSUMER_LABEL, "engine"] },
      ],
    });
    const r2 = await run(["--write"], again.gh);
    expect(r2.code).toBe(0);
    expect(again.wrote.filter(w => w.number === 300).map(w => w.op)).toEqual(["milestone", "comment"]);
  });

  // Review of #2367, round 3: the stopped-run branch end to end through the
  // CLI. A vague report places nowhere, so only the milestone-plus-label
  // evidence decides it: with the label the run is finished with the marker
  // alone; without it a person set the milestone and nothing is written.
  test("#2364 review: through the CLI, milestone plus queue label finishes the run with the marker only; milestone alone is left", async () => {
    const vague = "Something is off and I cannot say where.";
    const finished = fakeGitHub({
      openIssues: async () => [
        { ...ACTIVE_WORK, labels: ["engine"] },
        { ...consumer(304, vague, P9), labels: [CONSUMER_LABEL, "engine"] },
      ],
    });
    expect((await run(["--write"], finished.gh)).code).toBe(0);
    const ops = finished.wrote.filter(w => w.number === 304);
    expect(ops.map(w => w.op)).toEqual(["comment"]);
    expect(verdictIn([ops[0]!.value])).toBe("ACTIVE");

    const left = fakeGitHub({
      openIssues: async () => [
        { ...ACTIVE_WORK, labels: ["engine"] },
        { ...consumer(305, vague, P9), labels: [CONSUMER_LABEL] },
      ],
    });
    await run(["--write"], left.gh);
    expect(left.wrote.filter(w => w.number === 305)).toEqual([]);
  });

  test("an issue that already carries a verdict marker is never triaged again", async () => {
    const { gh, wrote } = fakeGitHub();
    await run(["--write"], gh);
    expect(wrote.filter(w => w.number === 302)).toEqual([]);
  });

  test("a marker the reporter wrote themselves does not count: the issue is still triaged", async () => {
    const { gh, wrote } = fakeGitHub();
    await run(["--write"], gh);
    expect(wrote.filter(w => w.number === 300).map(w => w.op)).toEqual(["label", "milestone", "comment"]);
  });

  test("only issues labelled from-consumer are triaged", async () => {
    const { gh, wrote } = fakeGitHub();
    await run(["--write"], gh);
    expect(wrote.some(w => [100, 101, 103].includes(w.number))).toBe(false);
  });

  test("a move that fails writes no marker, so the next run tries again, and the run refuses", async () => {
    const { gh, wrote } = fakeGitHub({
      setMilestone: async () => {
        throw new Error("boom");
      },
    });
    const r = await run(["--write"], gh);
    expect(r.code).toBe(REFUSAL_EXIT);
    // The label goes first (review of #2367); what must not land is the marker.
    expect(wrote.filter(w => w.number === 300 && w.op === "comment")).toEqual([]);
    expect(r.out).toContain("FAILED");
  });

  test("a tracker it cannot read is UNMEASURED, and nothing is written", async () => {
    const { gh, wrote } = fakeGitHub({
      openPulls: async () => {
        throw new Error("rate limited");
      },
    });
    const r = await run(["--write"], gh);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.out).toContain("UNMEASURED");
    expect(wrote).toEqual([]);
  });

  test("families that cannot be read are UNMEASURED, and nothing is written", async () => {
    const { gh, wrote } = fakeGitHub({ families: () => ({ families: [], refusals: ["specs/X.md: unsound"] }) });
    const r = await run(["--write"], gh);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.out).toContain("specs/X.md: unsound");
    expect(wrote).toEqual([]);
  });

  test("no board.queueLabel: the verdicts are written, no label is, and the run says so", async () => {
    const { gh, wrote } = fakeGitHub();
    const r = await run(["--write"], gh, null);
    expect(r.code).toBe(0);
    expect(wrote.some(w => w.op === "label")).toBe(false);
    expect(wrote.filter(w => w.number === 300).map(w => w.op)).toEqual(["milestone", "comment"]);
    expect(r.out).toContain("board.queueLabel");
  });

  test("a pull request whose file list was cut is read in full, page by page (review of #2356)", () => {
    const paged: number[] = [];
    const rows = completePullFiles(
      [
        { number: 1, title: "small", body: "", milestone: null, files: ["a.ts"], changedFiles: 1 },
        { number: 2, title: "big", body: "", milestone: null, files: ["b1.ts"], changedFiles: 3 },
      ],
      n => {
        paged.push(n);
        return ["b1.ts", "b2.ts", "b3.ts"];
      },
    );
    expect(paged).toEqual([2]);
    expect(rows.find(r => r.number === 2)!.files).toEqual(["b1.ts", "b2.ts", "b3.ts"]);
    expect(rows.find(r => r.number === 1)!.files).toEqual(["a.ts"]);
  });

  test("a pull request still short after paging is UNMEASURED, never a short list", () => {
    expect(() =>
      completePullFiles([{ number: 2, title: "big", body: "", milestone: null, files: ["b1.ts"], changedFiles: 3 }], () => ["b1.ts"]),
    ).toThrow(/#2.*3.*1/);
  });

  test("an issue already carrying the queue label is not labelled twice, and one already in its milestone is not moved", async () => {
    const { gh, wrote } = fakeGitHub({
      openIssues: async () => [
        { ...ACTIVE_WORK, labels: ["engine"] },
        { ...consumer(303, "Needs SC-9811.", P9), labels: [CONSUMER_LABEL, "engine"] },
      ],
    });
    const r = await run(["--write"], gh);
    expect(r.code).toBe(0);
    expect(wrote.filter(w => w.number === 303).map(w => w.op)).toEqual(["comment"]);
  });
});

/**
 * #2415 — triage never judges an issue the planner filed.
 *
 * #2289 and #2290, two rows of ADR-017's Decomposition, were labelled as
 * consumer reports, and triage marked one a DUPLICATE of its sibling. #2390
 * closed that entry point; this closes the judgement, whatever route a
 * planned issue takes to reach triage.
 */
describe("#2415: an issue plan-issues filed reads LEFT, never a verdict", () => {
  const ROW = (outcome: string) => ({
    criterion: "SC-9811",
    outcome,
    files: ["lib/dup-one.ts", "lib/dup-two.ts"],
    milestone: null,
    blockedBy: [],
  });
  const planned = (number: number, outcome: string): TriageIssue => ({
    number,
    title: outcome,
    body: `${DUP_BODY}\n\n${decomposedBody(ROW(outcome) as never, "Criteria this serves", "docs/adr/ADR-9999-x.md")}`,
    milestone: null,
  });

  test("two sibling rows sharing every key: neither is a DUPLICATE, both are LEFT naming the plan", () => {
    const older = planned(300, "The alphaReader keeps the betaWriter row");
    const newer = planned(301, "The alphaReader keeps the betaWriter row too");
    const open = [...ctx().openIssues, older, newer];
    for (const issue of [older, newer]) {
      const t = triageVerdict(issue, ctx({ openIssues: open }));
      expect(t.kind, `#${issue.number} was judged as a consumer report`).toBe("LEFT");
      if (t.kind === "LEFT") expect(t.why).toContain("docs/adr/ADR-9999-x.md");
    }
  });

  test("the same pair without the planner's footer is still a DUPLICATE: the guard does not switch duplicates off", () => {
    const older = consumer(302, DUP_BODY);
    const newer = consumer(303, DUP_BODY);
    const t = triageVerdict(newer, ctx({ openIssues: [...ctx().openIssues, older, newer] }));
    expect(t.kind).toBe("DUPLICATE");
  });

  test("a consumer report QUOTING the footer is still judged: only the issue's own trailing footer counts", () => {
    const quoted = consumer(
      304,
      `${DUP_BODY}\n\nSee #2289, which says: \`${PLANNED_ISSUE_FOOTER}docs/adr/ADR-9999-x.md\` from a reviewed plan.\n\nMore detail follows.`,
    );
    const t = triageVerdict(quoted, ctx({ openIssues: [...ctx().openIssues, quoted] }));
    expect(t.kind, "a quoted footer suppressed a real report").toBe("DUPLICATE");
  });

  test("a section appended after the footer does not unmake a planned issue (review of #2416)", () => {
    const issue = planned(305, "The alphaReader keeps the betaWriter row again");
    const edited = { ...issue, body: `${issue.body}\n\n---\n\nA note someone appended later.` };
    const t = triageVerdict(edited, ctx({ openIssues: [...ctx().openIssues, edited] }));
    expect(t.kind).toBe("LEFT");
    if (t.kind === "LEFT") expect(t.why).toContain("docs/adr/ADR-9999-x.md");
  });

  test("a planner footer whose path is cut off still marks the issue planned, naming the path unread", () => {
    const cut = consumer(306, `${DUP_BODY}\n\n---\n\n${PLANNED_ISSUE_FOOTER}docs/adr/ADR-9999`);
    const t = triageVerdict(cut, ctx({ openIssues: [...ctx().openIssues, cut] }));
    expect(t.kind).toBe("LEFT");
    if (t.kind === "LEFT") expect(t.why).toContain("unreadable");
  });

  test("the footer plan-issues writes starts with the one exported prefix triage reads", () => {
    const body = decomposedBody(ROW("Anything at all here") as never, "Criteria this serves", "docs/adr/ADR-9999-x.md");
    expect(body).toContain(`${PLANNED_ISSUE_FOOTER}docs/adr/ADR-9999-x.md\``);
  });
});

/**
 * #3251 — OVERLAPS reads an open issue's files the way work-status does: the
 * body's, or else the newest trusted marked comment's. An issue
 * `criterion-successor` filed with "Not named yet" names its files only there.
 */
describe("#3251: OVERLAPS reads an open issue's files from a trusted marked comment too", () => {
  const MARKER = "<!-- rungate:files -->";
  const NOT_NAMED = "## Files this will change\n\nNot named yet — name the files before starting.\n";
  const fileComment = (association: string, login = "someone", type = "User") => ({
    body: `Named by the lane.\n\n${MARKER}\n- \`lib/engine-d.ts\`\n`,
    author_association: association,
    user: { login, type },
    created_at: "2026-01-01T00:00:00Z",
  });
  const silent = (comments: readonly ReturnType<typeof fileComment>[]): TriageIssue =>
    ({ number: 105, title: "Names its files in a comment", body: NOT_NAMED, milestone: P10, comments: comments.length, fileComments: comments }) as TriageIssue;

  test("a trusted marked comment's file meets the consumer's, and it joins that issue's milestone", () => {
    const t = triageVerdict(consumer(220, files("lib/engine-d.ts")), ctx({ openIssues: [ACTIVE_WORK, silent([fileComment("OWNER")])] }));
    expect(t).toMatchObject({ kind: "OVERLAPS", of: 105, milestone: P10, shared: ["lib/engine-d.ts"] });
  });

  test("CONTROL: the same marker from an untrusted author overlaps nothing", () => {
    const t = triageVerdict(consumer(221, files("lib/engine-d.ts")), ctx({ openIssues: [ACTIVE_WORK, silent([fileComment("NONE", "drive-by")])] }));
    expect(t.kind).toBe("ACTIVE");
  });

  test("the command reads comments only where the body names no file and the issue may have some", async () => {
    const asked: number[] = [];
    const base = fakeGitHub().gh;
    const open = await base.openIssues("o/r");
    const withSilent = [
      ...open.map(i => ({ ...i, comments: 0 })),
      { number: 105, title: "Names its files in a comment", body: NOT_NAMED, milestone: P10, labels: ["engine"], comments: 2 },
      { number: 106, title: "Silent and uncommented", body: NOT_NAMED, milestone: P10, labels: ["engine"], comments: 0 },
    ];
    const { gh } = fakeGitHub({
      openIssues: async () => withSilent,
      fileComments: async (_repo, n) => {
        asked.push(n);
        return [fileComment("OWNER")];
      },
    });
    const withFile = withSilent.map(i => (i.number === 301 ? { ...i, body: files("lib/engine-d.ts"), comments: 0 } : i));
    const r = await run([], { ...gh, openIssues: async () => withFile });
    expect(asked).toEqual([105]);
    expect(r.out).toMatch(/#301 {2}OVERLAPS #105/);
  });

  test("the command says an untrusted marker was ignored, and does not overlap on it", async () => {
    const open = await fakeGitHub().gh.openIssues("o/r");
    const withSilent = [
      ...open.map(i => (i.number === 301 ? { ...i, body: files("lib/engine-d.ts") } : { ...i, comments: 0 })),
      { number: 105, title: "Names its files in a comment", body: NOT_NAMED, milestone: P10, labels: ["engine"], comments: 1 },
    ];
    const { gh } = fakeGitHub({ openIssues: async () => withSilent, fileComments: async () => [fileComment("NONE", "drive-by")] });
    const r = await run([], gh);
    expect(r.out).not.toMatch(/#301 {2}OVERLAPS/);
    expect(r.out).toContain(`ignored a ${MARKER} comment by drive-by (NONE)`);
  });

  test("--json says an untrusted marker was ignored too", async () => {
    const open = await fakeGitHub().gh.openIssues("o/r");
    const withSilent = [
      ...open.map(i => ({ ...i, comments: 0 })),
      { number: 105, title: "Names its files in a comment", body: NOT_NAMED, milestone: P10, labels: ["engine"], comments: 1 },
    ];
    const { gh } = fakeGitHub({ openIssues: async () => withSilent, fileComments: async () => [fileComment("NONE", "drive-by")] });
    const r = await run(["--json"], gh);
    expect(JSON.parse(r.out).ignoredMarkers.join("\n")).toContain("drive-by (NONE)");
  });
});
