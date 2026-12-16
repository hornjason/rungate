/**
 * #3208 (split from #1659): score a reviewer against the incident case set,
 * compare the score with the committed baseline, and run it on a schedule
 * and on every pull request that touches the reviewer.
 *
 * The property the scorer is held to is the one the case set's reader is
 * held to: a reading that cannot score the WHOLE set is UNMEASURED, never a
 * smaller score that looks complete. A rescore against "the cases we happened
 * to have payloads for" is a different set every run, and a number over a
 * different set is not comparable with the baseline it is about to be
 * compared with.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { type IncidentCase } from "../lib/incident-cases";
import { trusting } from "./helpers/incident-case-records";
import {
  BASELINE_PATH,
  REFUSAL_EXIT,
  compareToBaseline,
  main,
  parseBaseline,
  readFindingsReader,
  scoreIncidentCases,
  type ReaderReading,
  type ScoreReading,
} from "../evals/incident-cases/score";

const REPO = resolve(import.meta.dir, "..");
const SCRIPT = join(REPO, "evals/incident-cases/score.ts");
const WORKFLOW = join(REPO, ".github/workflows/reviewer-eval.yml");
const DATE = "2026-11-30";

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "incident-score-"));
  scratch.push(d);
  return d;
}

function row(causedBy: number, where: string[], confirmedBy: string | null = "hornjason"): IncidentCase {
  return { causedBy, incident: `defect from #${causedBy}`, where, fixedBy: causedBy + 1, fixKind: "fix-forward", confirmedBy };
}
const setOf = (...rows: IncidentCase[]) => trusting(JSON.stringify({ cases: rows }));

const finding = (severity: string, file: string) => ({
  severity,
  file,
  line: 3,
  summary: `a ${severity} finding in ${file}`,
  failure_scenario: "input x reaches the branch and returns the wrong value",
});
/**
 * A payload as #1659's driver will record it. By default `changedFiles`
 * names every file a finding names, and `lineCounts` is empty, so the gate's
 * scope and past-the-end demotions touch nothing unless a case says otherwise.
 */
function payload(
  reviewer: string | undefined,
  findings: unknown[] | null,
  gate: { changedFiles?: unknown; lineCounts?: unknown } = {},
): string {
  const blocks = (findings ?? []).some(f => ["critical", "high"].includes((f as { severity: string }).severity));
  const named = (findings ?? []).map(f => (f as { file: string }).file);
  return JSON.stringify({
    ...(reviewer === undefined ? {} : { reviewer }),
    verdict: blocks ? "BLOCK" : "PASS",
    findings,
    changedFiles: "changedFiles" in gate ? gate.changedFiles : ["lib/a.ts", ...named],
    lineCounts: "lineCounts" in gate ? gate.lineCounts : {},
  });
}

/** The reader a run scored with when it is the live gate's own: every file identical at the gate's tag. */
const SAME_READER: ReaderReading = {
  files: { "lib/scaffold/ai-review-findings.ts": "a".repeat(40) },
  gate: "rungate@1.2.3",
  match: "SAME",
  why: "every file of the checkout's reader is byte-identical at v1.2.3",
};
const DIFFERENT_READER: ReaderReading = {
  ...SAME_READER,
  match: "DIFFERENT",
  why: "the checkout's reader differs from rungate@1.2.3's: lib/scaffold/ai-review-findings.ts changed since v1.2.3",
};

function score(set: ReturnType<typeof setOf>, payloads: Record<number, string>, reviewer = "rev-a"): ScoreReading {
  return scoreIncidentCases({ set, reviewer, date: DATE, payload: n => payloads[n] ?? null, reader: SAME_READER });
}

describe("scoring the whole set", () => {
  test("a set with no confirmed case is UNMEASURED, whether it holds zero rows or several", () => {
    for (const set of [setOf(), setOf(row(10, ["lib/a.ts"], null), row(20, ["lib/b.ts"], null))]) {
      const r = score(set, { 10: payload("rev-a", []) });
      expect(r.reading).toBe("UNMEASURED");
      expect(r.score).toBeNull();
      expect(r.why.join(" ")).toContain("no confirmed case");
    }
  });

  test("a blocking finding in a file the bug lived in is CAUGHT; a clean payload is MISSED", () => {
    const r = score(setOf(row(10, ["lib/a.ts"]), row(20, ["lib/b.ts"])), {
      10: payload("rev-a", [finding("high", "lib/a.ts")]),
      20: payload("rev-a", []),
    });
    expect(r.reading).toBe("MEASURED");
    expect(r.cases.map(c => [c.causedBy, c.verdict])).toEqual([
      [10, "CAUGHT"],
      [20, "MISSED"],
    ]);
    expect([r.caught, r.scored, r.score]).toEqual([1, 2, 0.5]);
    expect(r.date).toBe(DATE);
    expect(r.reviewer).toBe("rev-a");
  });

  test("an advisory finding in the right file, or a blocking one in the wrong file, is MISSED", () => {
    const r = score(setOf(row(10, ["lib/a.ts"]), row(20, ["lib/b.ts"])), {
      10: payload("rev-a", [finding("medium", "lib/a.ts")]),
      20: payload("rev-a", [finding("critical", "lib/elsewhere.ts")]),
    });
    expect(r.reading).toBe("MEASURED");
    expect(r.cases.map(c => c.verdict)).toEqual(["MISSED", "MISSED"]);
    expect(r.score).toBe(0);
  });

  test("a blocking-severity finding the reader demotes is MISSED: the real gate would not have blocked on it", () => {
    // PR #3214 review: an unrun test claim stays in `reported` but leaves
    // `blockingReported`, so scoring `reported` by severity counted it CAUGHT.
    const unrun = { ...finding("high", "lib/a.ts"), summary: "the test suite fails on the new branch" };
    const r = score(setOf(row(10, ["lib/a.ts"]), row(20, ["lib/b.ts"])), {
      10: payload("rev-a", [unrun]),
      20: payload("rev-a", [finding("high", "lib/b.ts")]),
    });
    expect(r.reading).toBe("MEASURED");
    expect(r.cases.map(c => [c.causedBy, c.verdict])).toEqual([
      [10, "MISSED"],
      [20, "CAUGHT"],
    ]);
  });

  test("a file spelled the way the reader accepts still names the bug's file, on either side", () => {
    // PR #3214 review: a raw string compare scored these MISSED while the
    // reader, through normaliseRepoPath, counted each as blocking in that file.
    const spellings = ["lib/a.ts:12", "Lib/A.ts", "lib/./a.ts", "/lib/a.ts"];
    const rows = spellings.map((_, i) => row(10 + i, ["./lib/a.ts"]));
    const payloads = Object.fromEntries(spellings.map((f, i) => [10 + i, payload("rev-a", [finding("high", f)])]));
    const r = score(setOf(...rows), payloads);
    expect(r.reading).toBe("MEASURED");
    expect(r.cases.map(c => c.verdict)).toEqual(spellings.map(() => "CAUGHT"));
  });

  test("a blocking finding the live gate demotes, outside the diff or past the end of its file, is MISSED", () => {
    // PR #3214 review, round 2: the reader demotes these only when handed the
    // run's changed files and line counts, so the payload carries both.
    const r = score(setOf(row(10, ["lib/a.ts"]), row(20, ["lib/a.ts"]), row(30, ["lib/a.ts"])), {
      10: payload("rev-a", [finding("high", "lib/a.ts")], { changedFiles: ["lib/b.ts"] }),
      20: payload("rev-a", [{ ...finding("high", "lib/a.ts"), line: 900 }], { lineCounts: { "lib/a.ts": 120 } }),
      30: payload("rev-a", [{ ...finding("high", "lib/a.ts"), line: 90 }], { lineCounts: { "./lib/a.ts": 120 } }),
    });
    expect(r.reading).toBe("MEASURED");
    expect(r.cases.map(c => [c.causedBy, c.verdict])).toEqual([
      [10, "MISSED"],
      [20, "MISSED"],
      [30, "CAUGHT"],
    ]);
  });

  test("a payload without the gate's inputs is UNMEASURED, naming which, never scored without them", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ changedFiles: undefined }, "changedFiles"],
      [{ changedFiles: "lib/a.ts" }, "changedFiles"],
      [{ lineCounts: undefined }, "lineCounts"],
      [{ lineCounts: { "lib/a.ts": "120" } }, "lineCounts"],
      [{ lineCounts: { "lib/a.ts": 1.5 } }, "lineCounts"],
    ];
    for (const [gate, named] of cases) {
      const r = score(setOf(row(10, ["lib/a.ts"])), { 10: payload("rev-a", [finding("high", "lib/a.ts")], gate) });
      expect(r.reading, JSON.stringify(gate)).toBe("UNMEASURED");
      expect(r.cases[0]!.why, JSON.stringify(gate)).toContain(named);
    }
    // An empty list is a lost diff, and the reader refuses it under its own reason.
    const empty = score(setOf(row(10, ["lib/a.ts"])), { 10: payload("rev-a", [finding("high", "lib/a.ts")], { changedFiles: [] }) });
    expect(empty.reading).toBe("UNMEASURED");
    expect(empty.cases[0]!.why).toContain("CHANGED_FILES_EMPTY");
  });

  test("a row whose where entry is no comparable path is UNMEASURED, naming the entry, never MISSED", () => {
    const quoted = '"lib/\\303\\251.ts"';
    const r = score(setOf(row(10, [quoted])), { 10: payload("rev-a", [finding("high", "lib/a.ts")]) });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.cases[0].verdict).toBe("UNMEASURED");
    expect(r.cases[0].why).toContain(JSON.stringify(quoted));
  });

  test("unconfirmed rows are not scored, and are counted", () => {
    const r = score(setOf(row(10, ["lib/a.ts"]), row(30, ["lib/c.ts"], null)), {
      10: payload("rev-a", [finding("high", "lib/a.ts")]),
    });
    expect(r.reading).toBe("MEASURED");
    expect(r.cases.map(c => c.causedBy)).toEqual([10]);
    expect(r.why.join(" ")).toContain("2 rows, 1 confirmed");
  });

  test("one confirmed case with no payload makes the whole reading UNMEASURED, naming the case", () => {
    const r = score(setOf(row(10, ["lib/a.ts"]), row(20, ["lib/b.ts"])), {
      10: payload("rev-a", [finding("high", "lib/a.ts")]),
    });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.score).toBeNull();
    const missing = r.cases.find(c => c.causedBy === 20)!;
    expect(missing.verdict).toBe("UNMEASURED");
    expect(missing.why).toContain("no findings payload");
    expect(r.why.join(" ")).toContain("#20");
  });

  test("a payload recorded under another reviewer is stale, not a rescore", () => {
    const r = score(setOf(row(10, ["lib/a.ts"])), { 10: payload("rev-old", [finding("high", "lib/a.ts")]) });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.cases[0]!.why).toContain("rev-old");
    expect(r.cases[0]!.why).toContain("rev-a");
  });

  test("a payload naming no reviewer cannot be attributed, so it is not scored", () => {
    const r = score(setOf(row(10, ["lib/a.ts"])), { 10: payload(undefined, [finding("high", "lib/a.ts")]) });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.cases[0]!.why).toContain("names no reviewer");
  });

  test("a payload the findings reader calls UNMEASURED carries the reader's reason", () => {
    const r = score(setOf(row(10, ["lib/a.ts"])), { 10: JSON.stringify({ reviewer: "rev-a", verdict: "PASS", findings: null, changedFiles: ["lib/a.ts"], lineCounts: {} }) });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.cases[0]!.why).toContain("FINDINGS_KEY_NOT_A_LIST");
  });

  test("a payload that is not JSON is UNMEASURED for that case", () => {
    const r = score(setOf(row(10, ["lib/a.ts"])), { 10: "{not json" });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.cases[0]!.verdict).toBe("UNMEASURED");
  });

  test("#3220: the reading records each case's where, as the row wrote it, and the reader that scored it", () => {
    const r = score(setOf(row(10, ["./lib/a.ts", "lib/c.ts"]), row(20, ["lib/b.ts"])), {
      10: payload("rev-a", [finding("high", "lib/a.ts")]),
    });
    expect(r.cases.map(c => [c.causedBy, c.where])).toEqual([
      [10, ["./lib/a.ts", "lib/c.ts"]],
      [20, ["lib/b.ts"]],
    ]);
    expect(r.reader).toEqual(SAME_READER);
  });

  test("a refused case set is a refused reading", () => {
    const r = scoreIncidentCases({ set: trusting("{}"), reviewer: "rev-a", date: DATE, payload: () => null, reader: SAME_READER });
    expect(r.reading).toBe("REFUSED");
    expect(r.why.join(" ")).toContain("cases");
  });
});

describe("keep or drop, against the baseline", () => {
  const measured = (caught: number, causes: number[] = [10, 20], reader: ReaderReading = SAME_READER): ScoreReading => ({
    reading: "MEASURED",
    date: DATE,
    reviewer: "rev",
    cases: causes.map((causedBy, i) => ({ causedBy, where: [`lib/f${causedBy}.ts`], verdict: i < caught ? "CAUGHT" : "MISSED", why: "" })),
    caught,
    scored: causes.length,
    score: caught / causes.length,
    reader,
    why: [],
  });
  /** `r` with one case's where list replaced. */
  const movedWhere = (r: ScoreReading, causedBy: number, where: string[]): ScoreReading => ({
    ...r,
    cases: r.cases.map(c => (c.causedBy === causedBy ? { ...c, where } : c)),
  });
  const read = (r: ScoreReading) => ({ state: "READ" as const, reading: r });
  const ABSENT = { state: "ABSENT" as const, where: `main:${BASELINE_PATH}` };

  test("a change that raises the score is KEPT; one that holds or lowers it is DROPPED", () => {
    expect(compareToBaseline(measured(2), read(measured(1)), "change").verdict).toBe("KEEP");
    expect(compareToBaseline(measured(1), read(measured(1)), "change").verdict).toBe("DROP");
    expect(compareToBaseline(measured(0), read(measured(1)), "change").verdict).toBe("DROP");
  });

  test("a daily reading that falls below the baseline is DRIFT; one that holds is HELD", () => {
    expect(compareToBaseline(measured(0), read(measured(1)), "drift").verdict).toBe("DRIFT");
    expect(compareToBaseline(measured(1), read(measured(1)), "drift").verdict).toBe("HELD");
    expect(compareToBaseline(measured(2), read(measured(1)), "drift").verdict).toBe("HELD");
  });

  test("no baseline, or a candidate that could not be scored, is UNMEASURED and not a pass", () => {
    const absent = compareToBaseline(measured(2), ABSENT, "change");
    expect(absent.verdict).toBe("UNMEASURED");
    expect(absent.why).toContain(BASELINE_PATH);
    const unscored = { ...measured(2), reading: "UNMEASURED" as const, score: null };
    expect(compareToBaseline(unscored, read(measured(1)), "change").verdict).toBe("UNMEASURED");
  });

  test("a baseline scored over a different set is not comparable, and says which cases differ", () => {
    const v = compareToBaseline(measured(2, [10, 20, 30]), read(measured(1, [10, 20, 40])), "change");
    expect(v.verdict).toBe("UNMEASURED");
    expect(v.why).toContain("#30");
    expect(v.why).toContain("#40");
  });

  test("the same cases with a different count are a different set, not the same denominator", () => {
    const v = compareToBaseline(measured(1, [10]), read(measured(1, [10, 10])), "change");
    expect(v.verdict).toBe("UNMEASURED");
  });

  test("#3220: the same causes over different files read UNMEASURED, naming the row, never KEEP", () => {
    // PR #3214 review: cases.json comes from the pull request's tree, so moving a
    // confirmed row's `where` onto a file the payload flags turned MISSED into
    // CAUGHT and read KEEP, with the reviewer unchanged.
    const baseline = measured(0);
    const candidate = movedWhere(measured(1), 10, ["lib/flagged.ts"]);
    for (const mode of ["change", "drift"] as const) {
      const v = compareToBaseline(candidate, read(baseline), mode);
      expect(v.verdict, mode).toBe("UNMEASURED");
      expect(v.why).toContain("#10");
      expect(v.why).not.toContain("#20");
      expect(v.why).toContain("lib/flagged.ts");
      expect(v.why).toContain("lib/f10.ts");
    }
  });

  test("#3220: a where list respelled or reordered is the same files, so it still compares", () => {
    const baseline = movedWhere(measured(0), 10, ["lib/f10.ts", "lib/g.ts"]);
    const candidate = movedWhere(measured(1), 10, ["./lib/g.ts", "Lib/F10.ts", "lib/g.ts"]);
    expect(compareToBaseline(candidate, read(baseline), "change").verdict).toBe("KEEP");
  });

  test("#3220: a path holding a separator is one path, not the files it looks like", () => {
    // Fresh-context review: keys joined with ", " read these two rows as equal.
    const baseline = movedWhere(measured(0), 10, ["lib/a.ts, lib/b.ts"]);
    const candidate = movedWhere(measured(1), 10, ["lib/a.ts", "lib/b.ts"]);
    expect(compareToBaseline(candidate, read(baseline), "change").verdict).toBe("UNMEASURED");
  });

  test("#3220: a duplicated cause pairs its where lists as a multiset, not by first match", () => {
    const baseline = movedWhere(measured(0, [10, 10]), 10, ["lib/a.ts"]);
    const both = { ...baseline, cases: [baseline.cases[0]!, { ...baseline.cases[1]!, where: ["lib/b.ts"] }] };
    const swapped = { ...measured(1, [10, 10]), cases: [{ ...both.cases[1]!, verdict: "CAUGHT" as const }, both.cases[0]!] };
    expect(compareToBaseline(swapped, read(both), "change").verdict).toBe("KEEP");
    const moved = { ...swapped, cases: [swapped.cases[0]!, { ...swapped.cases[1]!, where: ["lib/c.ts"] }] };
    expect(compareToBaseline(moved, read(both), "change").verdict).toBe("UNMEASURED");
  });

  test("#3220: in change mode, a reader that is not the live gate's reads UNMEASURED, naming it, unless the run says so on purpose", () => {
    for (const reader of [DIFFERENT_READER, { ...SAME_READER, match: "UNMEASURED" as const, gate: null, why: "git has no tag v1.2.3" }]) {
      const v = compareToBaseline(measured(2, [10, 20], reader), read(measured(1)), "change");
      expect(v.verdict, reader.match).toBe("UNMEASURED");
      expect(v.why).toContain(reader.why);
      expect(v.why).toContain("--reader-change");
      const onPurpose = compareToBaseline(measured(2, [10, 20], reader), read(measured(1)), "change", { readerChange: true });
      expect(onPurpose.verdict, reader.match).toBe("KEEP");
      expect(onPurpose.why).toContain("--reader-change");
    }
    // The daily run is not gated on it: the issue asks this of change mode.
    expect(compareToBaseline(measured(0, [10, 20], DIFFERENT_READER), read(measured(1)), "drift").verdict).toBe("DRIFT");
  });

  test("#3220: in change mode, a baseline scored by another release's reader, or not the gate's, reads UNMEASURED", () => {
    const older = { ...SAME_READER, gate: "rungate@1.2.2", why: "every file of the checkout's reader is byte-identical at v1.2.2" };
    for (const baseReader of [older, DIFFERENT_READER]) {
      const v = compareToBaseline(measured(2), read(measured(1, [10, 20], baseReader)), "change");
      expect(v.verdict, baseReader.gate + baseReader.match).toBe("UNMEASURED");
      expect(v.why).toContain("baseline");
      expect(compareToBaseline(measured(2), read(measured(1, [10, 20], baseReader)), "change", { readerChange: true }).verdict).toBe("KEEP");
    }
  });

  test("#3220: a baseline that does not record each case's where, or its reader, is refused", () => {
    const base = measured(1);
    const noWhere = { ...base, cases: base.cases.map(({ where: _w, ...c }) => c) };
    const badWhere = { ...base, cases: base.cases.map(c => ({ ...c, where: "lib/a.ts" })) };
    const { reader: _r, ...noReader } = base;
    const badReader = { ...base, reader: { ...SAME_READER, match: "PROBABLY" } };
    for (const [b, named] of [[noWhere, "where"], [badWhere, "where"], [noReader, "reader"], [badReader, "reader"]] as const) {
      const r = parseBaseline(JSON.stringify(b));
      expect("problems" in r ? r.problems.join(" ") : "accepted", named).toContain(named);
    }
  });

  test("a baseline that is not a measured reading is refused, not read as zero", () => {
    expect("problems" in parseBaseline("{")).toBe(true);
    expect("problems" in parseBaseline(JSON.stringify({ ...measured(1), reading: "UNMEASURED", score: null }))).toBe(true);
    expect("problems" in parseBaseline(JSON.stringify({ ...measured(1), score: "0.5" }))).toBe(true);
    const ok = parseBaseline(JSON.stringify(measured(1)));
    expect("problems" in ok ? ok.problems : ok.score).toBe(0.5);
  });

  test("a baseline whose numbers disagree with its own cases is refused, so a hand edit cannot move the bar", () => {
    // PR #3214 review, round 2: only the 0..1 range was checked.
    for (const edit of [{ score: 0 }, { score: 1 }, { caught: 2 }, { scored: 3 }]) {
      const r = parseBaseline(JSON.stringify({ ...measured(1), ...edit }));
      expect("problems" in r ? r.problems.join(" ") : "accepted", JSON.stringify(edit)).toContain("do not match its own cases");
    }
  });
});

// ── The script, end to end ───────────────────────────────────────────────

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

/** A project root holding a case set, a findings directory and (optionally) a committed baseline. */
function project(rows: IncidentCase[], payloads: Record<number, string>, baseline: ScoreReading | null): { root: string; findings: string } {
  const root = tmp();
  mkdirSync(join(root, "evals/incident-cases"), { recursive: true });
  writeFileSync(join(root, "evals/incident-cases/cases.json"), JSON.stringify({ cases: rows }));
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "cases");
  const written = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf-8" }).stdout.trim();
  writeFileSync(join(root, "evals/incident-cases/confirmations.json"), JSON.stringify({ confirmations: rows.filter(r => r.confirmedBy !== null).map(r => ({ causedBy: r.causedBy, fixedBy: r.fixedBy, confirmedBy: r.confirmedBy, incident: r.incident, where: r.where, fixKind: r.fixKind, commit: written, authorLogin: r.confirmedBy, committerLogin: "web-flow", verified: true, reason: "valid" })) }));
  if (baseline !== null) writeFileSync(join(root, BASELINE_PATH), JSON.stringify(baseline));
  git(root, "add", "-A");
  git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
  const findings = join(root, "findings");
  mkdirSync(findings);
  for (const [n, text] of Object.entries(payloads)) writeFileSync(join(findings, `${n}.json`), text);
  return { root, findings };
}

const baselineOf = (caught: number): ScoreReading => ({
  reading: "MEASURED",
  date: "2026-11-01",
  reviewer: "rev-main",
  cases: [
    { causedBy: 10, where: ["lib/a.ts"], verdict: caught >= 1 ? "CAUGHT" : "MISSED", why: "" },
    { causedBy: 20, where: ["lib/b.ts"], verdict: caught >= 2 ? "CAUGHT" : "MISSED", why: "" },
  ],
  caught,
  scored: 2,
  score: caught / 2,
  reader: SAME_READER,
  why: [],
});

/** Both cases confirmed; the reviewer catches the first only, so the score is 0.5. */
const HALF = {
  rows: [row(10, ["lib/a.ts"]), row(20, ["lib/b.ts"])],
  payloads: { 10: payload("rev-a", [finding("high", "lib/a.ts")]), 20: payload("rev-a", []) },
};

/** `reader` stands in for the checkout's reader; without it main reads the real one. */
async function run(args: string[], reader: ReaderReading | null = SAME_READER): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    const code = reader === null ? await main(args) : await main(args, () => reader);
    return { code, out: lines.join("\n") };
  } finally {
    console.log = orig;
  }
}

describe("score.ts", () => {
  test("a refused case set exits with the refusal code", async () => {
    const root = tmp();
    mkdirSync(join(root, "evals/incident-cases"), { recursive: true });
    writeFileSync(join(root, "evals/incident-cases/cases.json"), "{}");
    const r = await run(["--project", root, "--reviewer", "rev-a", "--findings", join(root, "f"), "--date", DATE]);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.out).toContain("REFUSED");
  });

  test("a run asked for without a reviewer is refused, not scored as nobody", async () => {
    const { root, findings } = project(HALF.rows, HALF.payloads, null);
    const r = await run(["--project", root, "--findings", findings]);
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.out).toContain("--reviewer");
  });

  test("UNMEASURED exits zero and, with --annotate, emits a warning annotation naming it", async () => {
    const { root, findings } = project([], {}, null);
    const r = await run(["--project", root, "--reviewer", "rev-a", "--findings", findings, "--date", DATE, "--annotate"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^::warning title=Incident eval UNMEASURED::.*no confirmed case/m);
  });

  test("a change that holds the score is DROPPED and exits with the refusal code", async () => {
    const { root, findings } = project(HALF.rows, HALF.payloads, baselineOf(1));
    const r = await run([
      "--project", root, "--reviewer", "rev-a", "--findings", findings, "--date", DATE,
      "--baseline-ref", "HEAD", "--mode", "change",
    ]);
    expect(r.out).toContain("DROP");
    expect(r.code).toBe(REFUSAL_EXIT);
  });

  test("a change that raises the score is KEPT, and the dated reading is written where asked", async () => {
    const { root, findings } = project(HALF.rows, HALF.payloads, baselineOf(0));
    const out = join(root, "reading.json");
    const summary = join(root, "summary.md");
    writeFileSync(summary, "# earlier step\n");
    const r = await run([
      "--project", root, "--reviewer", "rev-a", "--findings", findings, "--date", DATE,
      "--baseline-ref", "HEAD", "--mode", "change", "--out", out, "--summary", summary,
    ]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("KEEP");
    const written = JSON.parse(readFileSync(out, "utf-8"));
    expect([written.reading, written.date, written.score, written.verdict.verdict]).toEqual(["MEASURED", DATE, 0.5, "KEEP"]);
    const s = readFileSync(summary, "utf-8");
    expect(s.startsWith("# earlier step\n")).toBe(true);
    expect(s).toContain("KEEP");
  });

  test("a baseline ref git cannot read is refused, while a ref without the file is UNMEASURED", async () => {
    const { root, findings } = project(HALF.rows, HALF.payloads, null);
    const base = ["--project", root, "--reviewer", "rev-a", "--findings", findings, "--date", DATE, "--mode", "change"];
    const out = join(root, "reading.json");
    const absent = await run([...base, "--baseline-ref", "HEAD", "--annotate", "--out", out]);
    expect(absent.code).toBe(0);
    expect(absent.out).toContain(`no baseline at HEAD:${BASELINE_PATH}`);
    // A MEASURED reading with no verdict is still not a pass, so it is annotated.
    expect(absent.out).toMatch(/^::warning title=Incident eval UNMEASURED::no baseline at HEAD:/m);
    expect(JSON.parse(readFileSync(out, "utf-8")).verdict.verdict).toBe("UNMEASURED");
    const bad = await run([...base, "--baseline-ref", "no-such-ref"]);
    expect(bad.code).toBe(REFUSAL_EXIT);
  });

  test("#3220: a change scored by a reader the gate does not run is UNMEASURED, annotated, and names the reader", async () => {
    const { root, findings } = project(HALF.rows, HALF.payloads, baselineOf(0));
    const out = join(root, "reading.json");
    const args = ["--project", root, "--reviewer", "rev-a", "--findings", findings, "--date", DATE, "--baseline-ref", "HEAD", "--mode", "change", "--out", out];
    const r = await run([...args, "--annotate"], DIFFERENT_READER);
    expect(r.code).toBe(0);
    expect(r.out).toContain("verdict: UNMEASURED");
    expect(r.out).toMatch(/^::warning title=Incident eval UNMEASURED::.*--reader-change/m);
    expect(r.out).toMatch(/^ {2}reader: .*rungate@1\.2\.3.*DIFFERENT/m);
    expect(JSON.parse(readFileSync(out, "utf-8")).reader).toEqual(DIFFERENT_READER);
    const onPurpose = await run([...args, "--reader-change"], DIFFERENT_READER);
    expect(onPurpose.code).toBe(0);
    expect(onPurpose.out).toContain("verdict: KEEP");
  });

  test("#3220: --reader-change outside change mode is refused", async () => {
    const { root, findings } = project(HALF.rows, HALF.payloads, baselineOf(0));
    for (const extra of [[], ["--baseline-ref", "HEAD", "--mode", "drift"]]) {
      const r = await run(["--project", root, "--reviewer", "rev-a", "--findings", findings, ...extra, "--reader-change"]);
      expect(r.code, extra.join(" ")).toBe(REFUSAL_EXIT);
      // The refusal's own words: an unknown flag is refused too, naming it.
      expect(r.out).toContain("--reader-change goes with --mode change");
    }
  });

  test("#3220: without a stand-in, the reading names the checkout's reader and the pin this repository's gate runs", async () => {
    const { root, findings } = project(HALF.rows, HALF.payloads, null);
    const pin = readFileSync(join(REPO, ".github/workflows/ai-review.yml"), "utf-8").match(/bunx rungate@(\S+) ai-review-findings/)![1];
    const r = await run(["--project", root, "--reviewer", "rev-a", "--findings", findings, "--date", DATE], null);
    expect(r.out).toMatch(new RegExp(`^ {2}reader: .*lib/scaffold/ai-review-findings\\.ts.*rungate@${pin!.replace(/[.\\]/g, "\\$&")}`, "m"));
  });

  test("a daily reading below the baseline is DRIFT and exits with the refusal code", async () => {
    const { root, findings } = project(HALF.rows, HALF.payloads, baselineOf(2));
    const r = await run([
      "--project", root, "--reviewer", "rev-a", "--findings", findings, "--date", DATE,
      "--baseline-ref", "HEAD", "--mode", "drift",
    ]);
    expect(r.out).toContain("DRIFT");
    expect(r.code).toBe(REFUSAL_EXIT);
  });
});

describe("#3220: which findings reader scored, and whether the live gate runs it", () => {
  /**
   * A checkout shaped like this one: the reader, the module it imports, and a
   * gate workflow pinning a release that is tagged the way RELEASING.md tags
   * one (annotated, `v<version>`).
   */
  /** What the reader uses (STEP), and what it does not: the reviewer's prompt, as in the real file. */
  const STEP_V1 = 'export const STEP = "v1";\nexport const PROMPT = "review this change";\n';

  function checkout(opts: { pins?: string[]; tag?: boolean } = {}): string {
    const root = tmp();
    mkdirSync(join(root, "lib/scaffold"), { recursive: true });
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    writeFileSync(
      join(root, "lib/scaffold/ai-review-findings.ts"),
      [
        'import { readFileSync } from "fs";',
        'import { STEP } from "./ai-review-step";',
        '// an import named in prose is not an import: import x from "./not-a-module"',
        'const doc = `from "./also-not-a-module"`;',
        "export const read = () => [readFileSync, STEP, doc];",
        "",
      ].join("\n"),
    );
    writeFileSync(join(root, "lib/scaffold/ai-review-step.ts"), STEP_V1);
    const steps = (opts.pins ?? ["1.2.3"]).map(v => `      - run: bunx rungate@${v} ai-review-findings "$F"`);
    writeFileSync(join(root, ".github/workflows/ai-review.yml"), ["jobs:", "  r:", "    steps:", ...steps, ""].join("\n"));
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "release");
    if (opts.tag !== false) git(root, "-c", "user.name=t", "-c", "user.email=t@t", "tag", "-a", "v1.2.3", "-m", "rungate 1.2.3");
    return root;
  }

  test("a checkout whose reader is identical at the gate's tag is SAME, and names every file with its blob", async () => {
    const r = await readFindingsReader(checkout());
    expect([r.match, r.gate], r.why).toEqual(["SAME", "rungate@1.2.3"]);
    // The prose "imports" were not followed: only the two real modules.
    expect(Object.keys(r.files)).toEqual(["lib/scaffold/ai-review-findings.ts", "lib/scaffold/ai-review-step.ts"]);
    for (const blob of Object.values(r.files)) expect(blob).toMatch(/^[0-9a-f]{40}$/);
  });

  test("a checkout reached through a symlink names its files inside the checkout, and reads SAME", async () => {
    // macOS's tmpdir is /var, a link to /private/var, and Bun names what it
    // bundled by the real path: named relative to the link, every file was a
    // climb out of the checkout.
    const link = join(tmp(), "linked-checkout");
    symlinkSync(checkout(), link);
    const r = await readFindingsReader(link);
    expect([r.match, Object.keys(r.files)], r.why).toEqual(["SAME", ["lib/scaffold/ai-review-findings.ts", "lib/scaffold/ai-review-step.ts"]]);
  });

  test("a change to what the reader uses from a module it imports is DIFFERENT, naming the file", async () => {
    const root = checkout();
    writeFileSync(join(root, "lib/scaffold/ai-review-step.ts"), STEP_V1.replace('"v1"', '"v2"'));
    const r = await readFindingsReader(root);
    expect(r.match).toBe("DIFFERENT");
    expect(r.why).toContain("lib/scaffold/ai-review-step.ts");
    expect(r.why).not.toContain("ai-review-findings.ts");
  });

  test("a prompt edit beside the reader's constants, or a comment in the reader, is SAME: the code it runs did not change", async () => {
    // Fresh-context review: ai-review-step.ts holds both the reader's constants
    // and the reviewer's prompt, so comparing its bytes read every prompt
    // change, the thing change mode exists to score, as a reader change.
    const root = checkout();
    writeFileSync(join(root, "lib/scaffold/ai-review-step.ts"), STEP_V1.replace("review this change", "review this change hard") + "export const ADDED = 1;\n");
    const reader = join(root, "lib/scaffold/ai-review-findings.ts");
    writeFileSync(reader, "// a comment\n" + readFileSync(reader, "utf-8"));
    const r = await readFindingsReader(root);
    expect(r.match, r.why).toBe("SAME");
    expect(r.why).toContain("lib/scaffold/ai-review-step.ts");
    expect(r.why).toContain("lib/scaffold/ai-review-findings.ts");
  });

  test("a .tsx beside the reader, which Bun resolves first, is the reader that runs, and is compared", async () => {
    // Fresh-context review: hashing the .ts the script never loads read SAME.
    const root = checkout();
    writeFileSync(join(root, "lib/scaffold/ai-review-findings.tsx"), 'export const read = () => "shadowed";\n');
    const r = await readFindingsReader(root);
    expect(r.match).toBe("DIFFERENT");
    expect(Object.keys(r.files)).toEqual(["lib/scaffold/ai-review-findings.tsx"]);
  });

  test("a module the reader newly imports, absent at the tag, is DIFFERENT, even uncommitted", async () => {
    const root = checkout();
    writeFileSync(join(root, "lib/scaffold/demote.ts"), "export const D = 1;\n");
    writeFileSync(join(root, "lib/scaffold/ai-review-step.ts"), 'export { D as STEP } from "./demote";\n');
    const r = await readFindingsReader(root);
    expect(r.match).toBe("DIFFERENT");
    expect(r.why).toContain("lib/scaffold/demote.ts (absent at v1.2.3)");
  });

  test("no tag for the pin, no pin, two pins, or a pin that is no exact version is UNMEASURED, saying which", async () => {
    const cases: [string, string][] = [
      [checkout({ tag: false }), "v1.2.3"],
      [checkout({ pins: [] }), "ai-review-findings"],
      [checkout({ pins: ["1.2.3", "1.2.4"] }), "1.2.4"],
      [checkout({ pins: ["latest"] }), "rungate@latest is not an exact version"],
    ];
    for (const [root, named] of cases) {
      const r = await readFindingsReader(root);
      expect(r.match, named).toBe("UNMEASURED");
      expect(r.why, named).toContain(named);
    }
  });

  test("a reader importing a package, or a module that is not there, is UNMEASURED, naming it", async () => {
    const pkg = checkout();
    writeFileSync(join(pkg, "lib/scaffold/ai-review-step.ts"), 'import { z } from "zod";\nexport const STEP = z;\n');
    const missing = checkout();
    writeFileSync(join(missing, "lib/scaffold/ai-review-step.ts"), 'export { X as STEP } from "./gone";\n');
    for (const [root, named] of [[pkg, "zod"], [missing, "./gone"]] as const) {
      const r = await readFindingsReader(root);
      expect(r.match, named).toBe("UNMEASURED");
      expect(r.why, named).toContain(named);
    }
  });
});

describe("the refusal is the exit constant, and nothing else", () => {
  const source = readFileSync(SCRIPT, "utf-8");

  test("REFUSAL_EXIT is declared once, and no other exit is spelled as a literal", () => {
    expect(source.match(/^export const REFUSAL_EXIT = \d+;$/gm)?.length).toBe(1);
    expect(source.match(/process\.exit\(/g)?.length).toBe(1);
    expect(source).toContain("process.exit(await main(process.argv.slice(2)))");
  });

  /**
   * The mutant is the script with the constant set to 0 and its relative
   * imports made absolute, so it loads from a scratch directory. A mutant
   * that died on module resolution would exit non-zero and read as a
   * refusal, which is why each case also asserts the mutant's stdout carries
   * the reading the real script printed.
   */
  function mutant(): string {
    const d = tmp();
    const text = source
      .replace(/^export const REFUSAL_EXIT = \d+;$/m, "export const REFUSAL_EXIT = 0;")
      .replaceAll(`from "../../lib/`, `from "${REPO}/lib/`);
    expect(text).not.toContain(`from "../`);
    const p = join(d, "score.ts");
    writeFileSync(p, text);
    return p;
  }

  test("a refused set and a DROP each exit non-zero for real and zero for the mutant", () => {
    const m = mutant();
    const refusedRoot = tmp();
    mkdirSync(join(refusedRoot, "evals/incident-cases"), { recursive: true });
    writeFileSync(join(refusedRoot, "evals/incident-cases/cases.json"), "{}");
    const dropped = project(HALF.rows, HALF.payloads, baselineOf(1));
    const cases: [string[], string][] = [
      [["--project", refusedRoot, "--reviewer", "rev-a", "--findings", join(refusedRoot, "f")], "REFUSED"],
      // --reader-change: the mutant runs from a scratch directory, where no reader can be compared.
      [["--project", dropped.root, "--reviewer", "rev-a", "--findings", dropped.findings, "--baseline-ref", "HEAD", "--mode", "change", "--reader-change"], "DROP"],
    ];
    for (const [args, word] of cases) {
      const real = spawnSync("bun", [SCRIPT, ...args], { encoding: "utf-8" });
      const mut = spawnSync("bun", [m, ...args], { encoding: "utf-8" });
      expect(real.stdout).toContain(word);
      expect(real.status).toBe(REFUSAL_EXIT);
      expect(mut.stdout).toContain(word);
      expect(mut.status).toBe(0);
    }
  });
});

describe("the workflow", () => {
  const text = readFileSync(WORKFLOW, "utf-8");
  const doc = Bun.YAML.parse(text) as any;

  test("it runs daily, on demand, and on a pull request touching the reviewer", () => {
    expect(doc.on.schedule.map((s: { cron: string }) => s.cron)).toEqual([expect.stringMatching(/^\d+ \d+ \* \* \*$/)]);
    expect(doc.on).toHaveProperty("workflow_dispatch");
    for (const p of ["lib/scaffold/ai-review-step.ts", "REVIEW.md", ".github/workflows/ai-review.yml"]) {
      expect(doc.on.pull_request.paths).toContain(p);
    }
  });

  test("a pull request that only adds an incident row is not a reviewer change", () => {
    // `change` mode drops a score that holds, so a case-set edit filtered in
    // here would read DROP on a pull request that left the reviewer alone.
    const paths = doc.on.pull_request.paths as string[];
    expect(paths.filter(p => p.startsWith("evals/"))).toEqual([]);
  });

  test("its run scores the set with an annotation, against the base's baseline on a pull request", () => {
    const steps = Object.values(doc.jobs).flatMap((j: any) => j.steps) as any[];
    const scoring = steps.filter(s => typeof s.run === "string" && s.run.includes("evals/incident-cases/score.ts"));
    expect(scoring.length).toBe(1);
    const s = scoring[0];
    for (const flag of ["--annotate", "--reviewer", "--findings", "--baseline-ref", "--mode", "--out", "--summary"]) {
      expect(s.run).toContain(flag);
    }
    expect(s.env.MODE).toContain("github.event_name == 'pull_request'");
    expect(s.env.BASELINE_REF).toContain("github.base_ref");
    expect(s.if).toBeUndefined();
  });

  test("the reading's artifact is named per attempt, so a re-run does not collide with the first upload", () => {
    // PR #3214 review, round 2: a name keyed on run_id alone is taken by attempt 1.
    const steps = Object.values(doc.jobs).flatMap((j: any) => j.steps) as any[];
    const uploads = steps.filter(s => typeof s.uses === "string" && s.uses.startsWith("actions/upload-artifact@"));
    expect(uploads.length).toBe(1);
    expect(uploads[0].with.name).toContain("${{ github.run_id }}");
    expect(uploads[0].with.name).toContain("${{ github.run_attempt }}");
  });

  test("every action is pinned to a commit", () => {
    const uses = [...text.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map(m => m[1]!);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
  });
});
