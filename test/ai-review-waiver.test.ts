/**
 * ai-review-waiver.test.ts — `ai-review-override` waives a BLOCKED read only
 * on a 3-round shifting-finding loop on one function, decided on parsed facts
 * (#4187, #4316).
 *
 * Each refusal case is the waive case with ONE condition broken, so a case
 * that goes red under the wrong fix has nothing else to hide behind. The
 * mutants at the bottom each remove one guard and must turn that guard's case
 * from a refusal into a waiver.
 */

import { describe, expect, test } from "bun:test";
import { closureText } from "./helpers/ai-review-scaffold-modules";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AI_REVIEW_WAIVABLE_KINDS,
  AI_REVIEW_WAIVER_MARKER,
  citedRuling,
  citedSuccessors,
  rulingCall,
  closingIssues,
  decideWaiver,
  quotesExactLine,
  functionAt,
  functionSpans,
  type WaiverInput,
  type WaiverRound,
} from "../lib/ai-review-waiver";
import { useNoGhLogin } from "./helpers/no-gh-login";

useNoGhLogin();

const ROOT = join(import.meta.dir, "..");

const SOURCE = [
  "export function other() {",
  "  return 1;",
  "}",
  "",
  "export function buildReviewRunScript(version: string): string {",
  "  const a = 1;",
  "  const b = 2;",
  "  return `${a}${b}`;",
  "}",
].join("\n");

const NOW = new Date("2026-12-09T12:00:00Z");

function finding(line: number, summary: string, extra: Record<string, unknown> = {}) {
  return { severity: "high", file: "lib/x.ts", line, summary, failure_scenario: "a case", defectClass: "doc-contradicts-code", ...extra };
}

const round = (sha: string, line: number, summary: string, extra: Record<string, unknown> = {}): WaiverRound => ({
  sha,
  readSha: `m-${sha}`,
  findings: [finding(line, summary, extra)],
});

const comment = (body: string) => ({ body: `${AI_REVIEW_WAIVER_MARKER}\n${body}`, createdAt: "2026-12-09T11:00:00Z", issueNumber: 9 });

/** An open issue that quotes each place it carries. */
const quoting = (...places: string[]) => ({ state: "open" as const, body: `carries ${places.join(" and ")}` });

function base(overrides: Partial<WaiverInput> = {}): WaiverInput {
  return {
    rounds: [round("a1", 6, "first wording"), round("b2", 7, "second wording"), round("c3", 8, "third wording")],
    readBlob: () => SOURCE,
    prComments: [comment("successor #501: lib/x.ts:8")],
    repoMarkerComments: [],
    labelEvents: [{ event: "labeled", label: "ai-review-override", actor: "hornjason", createdAt: "2026-12-09T11:30:00Z" }],
    allowList: ["hornjason"],
    issue: n => (n === 501 ? quoting("lib/x.ts:8") : "missing"),
    closing: [4316],
    pr: 9,
    now: NOW,
    ...overrides,
  };
}

const reason = (d: unknown): string => (d as { reason: string }).reason;

describe("decideWaiver (#4187, #4316)", () => {
  test("waives: 3 rounds on one function, 3 different findings, a successor for the last, the owner's label, 0 waivers today", () => {
    const d = decideWaiver(base());
    expect(d.waive).toBe(true);
    expect((d as { summary: string }).summary).toContain("lib/x.ts::buildReviewRunScript");
  });

  describe("a. one named function, every round", () => {
    test("fewer than 3 rounds refuse", () => {
      expect(decideWaiver(base({ rounds: base().rounds.slice(1) }))).toMatchObject({ waive: false, failed: "a" });
    });

    test("rounds on two functions refuse", () => {
      const d = decideWaiver(base({ rounds: [round("a1", 6, "one"), round("b2", 2, "two"), round("c3", 8, "three")] }));
      expect(d).toMatchObject({ waive: false, failed: "a" });
      expect(reason(d)).toContain("2 functions");
    });

    test("an unreadable blob is UNMEASURED, and a round with no recorded read commit is too", () => {
      const d = decideWaiver(base({ readBlob: () => null }));
      expect(d).toMatchObject({ waive: false, failed: "a" });
      expect(reason(d)).toContain("UNMEASURED");
      const rounds = [round("a1", 6, "one"), round("b2", 7, "two"), { ...round("c3", 8, "three"), readSha: "" }];
      expect(reason(decideWaiver(base({ rounds })))).toContain("UNMEASURED");
    });

    test("reads every blob at the commit the reviewer read, never at the head", () => {
      const asked: string[] = [];
      decideWaiver(base({ readBlob: (sha: string) => (asked.push(sha), SOURCE) }));
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.every(s => s.startsWith("m-"))).toBe(true);
    });

    test("a line in no function refuses: three top-level lines after an expression arrow", () => {
      const top = "const g = (x: number) => x + 1;\nconst TABLE = [\n  1,\n  2,\n  3,\n];";
      const rounds = [round("a1", 3, "one"), round("b2", 4, "two"), round("c3", 5, "three")];
      const d = decideWaiver(base({ rounds, readBlob: () => top }));
      expect(d).toMatchObject({ waive: false, failed: "a" });
      expect(reason(d)).toContain("no named function");
    });

    test("a source that does not balance is UNMEASURED, not a guess", () => {
      const d = decideWaiver(base({ readBlob: () => "function buildReviewRunScript() {\n  const a = 1;\n  const b = 2;\n  return a;\n" }));
      expect(d).toMatchObject({ waive: false, failed: "a" });
      expect(reason(d)).toContain("UNMEASURED");
    });

    describe("a finding on a data file is outside the one-function question (#4574)", () => {
      const DATA = "evals/incident-cases/cases.json";
      const JSON_SRC = ["[", '  { "id": 1 },', '  { "id": 2 },', '  { "id": 3 }', "]"].join("\n");
      const blobs = (sha: string, file: string): string | null => (file === DATA ? JSON_SRC : file === "lib/x.ts" ? SOURCE : null);
      const onData = (sha: string, line: number, summary: string, extra: Record<string, unknown> = {}): WaiverRound => ({
        sha,
        readSha: `m-${sha}`,
        findings: [finding(line, summary, { file: DATA, ...extra })],
      });
      const both = (sha: string, dataLine: number, tsLine: number, summary: string): WaiverRound => ({
        sha,
        readSha: `m-${sha}`,
        findings: [finding(dataLine, summary, { file: DATA }), finding(tsLine, summary)],
      });
      const waivable = (o: Partial<WaiverInput> = {}) =>
        base({ readBlob: blobs, prComments: [comment(`successor #501: ${DATA}:4`)], issue: n => (n === 501 ? quoting(`${DATA}:4`) : "missing"), ...o });

      test("3 rounds on the same data file reach condition b, and waive", () => {
        const d = decideWaiver(waivable({ rounds: [onData("a1", 2, "one"), onData("b2", 3, "two"), onData("c3", 4, "three")] }));
        expect(d.waive).toBe(true);
        expect((d as { summary: string }).summary).toContain(`the data file ${DATA}`);
      });

      test("the same 3 rounds with a repeat on the data file refuse in b, not in a", () => {
        const d = decideWaiver(waivable({ rounds: [onData("a1", 2, "one"), onData("b2", 2, "two"), onData("c3", 4, "three")] }));
        expect(d).toMatchObject({ waive: false, failed: "b" });
      });

      test("PR #4124's shape: a data-file finding plus script findings in three functions refuses a naming the functions, not the data file", () => {
        const src = SOURCE + "\n\nexport function third() {\n  return 3;\n}\n";
        const rounds = [both("a1", 2, 2, "one"), both("b2", 2, 6, "two"), both("c3", 2, 11, "three")];
        const d = decideWaiver(waivable({ rounds, readBlob: (s, f) => (f === DATA ? JSON_SRC : src) }));
        expect(d).toMatchObject({ waive: false, failed: "a" });
        expect(reason(d)).toContain("3 functions");
        expect(reason(d)).toContain("lib/x.ts::");
        expect(reason(d)).not.toContain("cases.json");
      });

      test("a data-file finding beside one function's findings adds nothing to the function set", () => {
        const rounds = [both("a1", 2, 6, "one"), both("b2", 3, 7, "two"), both("c3", 4, 8, "three")];
        const d = decideWaiver(waivable({ rounds, readBlob: (s, f) => (f === DATA ? JSON_SRC : SOURCE), prComments: [comment(`successor #501: lib/x.ts:8\nsuccessor #502: ${DATA}:4`)], issue: n => (n === 501 ? quoting("lib/x.ts:8") : n === 502 ? quoting(`${DATA}:4`) : "missing") }));
        expect(d.waive).toBe(true);
        expect((d as { summary: string }).summary).toContain("lib/x.ts::buildReviewRunScript");
      });

      test("a round on a data file only, among rounds on a function, refuses: every round must block on the same such file", () => {
        const rounds = [round("a1", 6, "one"), onData("b2", 2, "two"), round("c3", 8, "three")];
        const d = decideWaiver(waivable({ rounds }));
        expect(d).toMatchObject({ waive: false, failed: "a" });
        expect(reason(d)).toContain("every round of the last 3 blocks on the same such file");
      });

      test("3 rounds on two different data files refuse in those words", () => {
        const other = (sha: string, line: number, summary: string): WaiverRound => ({ sha, readSha: `m-${sha}`, findings: [finding(line, summary, { file: "evals/other.yaml" })] });
        const d = decideWaiver(waivable({ rounds: [onData("a1", 2, "one"), other("b2", 2, "two"), onData("c3", 3, "three")], readBlob: (s, f) => (f === DATA ? JSON_SRC : JSON_SRC) }));
        expect(d).toMatchObject({ waive: false, failed: "a" });
        expect(reason(d)).toContain("every round of the last 3 blocks on the same such file");
      });

      test("an unreadable data-file blob and a line outside the data file still refuse as UNMEASURED", () => {
        const rounds = [onData("a1", 2, "one"), onData("b2", 3, "two"), onData("c3", 2, "three")];
        expect(reason(decideWaiver(waivable({ rounds, readBlob: () => null })))).toContain("UNMEASURED");
        const far = [onData("a1", 2, "one"), onData("b2", 3, "two"), onData("c3", 99, "three")];
        const d = decideWaiver(waivable({ rounds: far }));
        expect(d).toMatchObject({ waive: false, failed: "a" });
        expect(reason(d)).toContain("UNMEASURED");
      });

      test("a finding with no file still refuses as UNMEASURED", () => {
        const noFile = (sha: string): WaiverRound => ({ sha, readSha: `m-${sha}`, findings: [finding(2, "one", { file: "" })] });
        const d = decideWaiver(waivable({ rounds: [noFile("a1"), noFile("b2"), noFile("c3")] }));
        expect(d).toMatchObject({ waive: false, failed: "a" });
        expect(reason(d)).toContain("UNMEASURED");
      });

      test("a shell, Python or TSX file is not a data file: it refuses as UNMEASURED", () => {
        for (const file of ["scripts/run.sh", "tools/x.py", "ui/App.tsx"]) {
          const on = (sha: string, line: number): WaiverRound => ({ sha, readSha: `m-${sha}`, findings: [finding(line, "one", { file })] });
          const d = decideWaiver(waivable({ rounds: [on("a1", 2), on("b2", 3), on("c3", 4)], readBlob: () => JSON_SRC }));
          expect(d).toMatchObject({ waive: false, failed: "a" });
          expect(reason(d)).toContain("UNMEASURED");
          expect(reason(d)).toContain("is not a script the span scanner reads");
        }
      });

      test("a script the scanner cannot balance still refuses as UNMEASURED", () => {
        const d = decideWaiver(base({ readBlob: () => "function f() {\n  const a = 1;\n  const b = 2;\n  return a;\n" }));
        expect(d).toMatchObject({ waive: false, failed: "a" });
        expect(reason(d)).toContain("UNMEASURED");
      });
    });
  });

  describe("b. a waivable kind, and no repeat", () => {
    test("a security wording with an unlisted defectClass refuses", () => {
      const d = decideWaiver(base({ rounds: [round("a1", 6, "one"), round("b2", 7, "two"), round("c3", 8, "a token is written to the log", { defectClass: "secret-exposure" })] }));
      expect(d).toMatchObject({ waive: false, failed: "b" });
      expect(reason(d)).toContain("secret-exposure");
    });

    test("a finding that names no class refuses, whatever its wording", () => {
      const d = decideWaiver(base({ rounds: [round("a1", 6, "one"), round("b2", 7, "two"), round("c3", 8, "a stale comment", { defectClass: null })] }));
      expect(d).toMatchObject({ waive: false, failed: "b" });
      expect(reason(d)).toContain("none named");
    });

    test("every listed kind waives", () => {
      for (const kind of AI_REVIEW_WAIVABLE_KINDS) {
        const rounds = [round("a1", 6, "one", { defectClass: kind }), round("b2", 7, "two", { defectClass: kind }), round("c3", 8, "three", { defectClass: kind })];
        expect(decideWaiver(base({ rounds })).waive, kind).toBe(true);
      }
    });

    test("a reworded summary on the same line text is a repeat", () => {
      const rounds = [round("a1", 6, "first wording"), round("b2", 7, "second wording"), round("c3", 6, "an entirely different sentence")];
      const d = decideWaiver(base({ rounds }));
      expect(d).toMatchObject({ waive: false, failed: "b" });
      expect(reason(d)).toContain("same line text");
    });

    test("a moved line (same text, new line number) is a repeat", () => {
      const moved = SOURCE.replace("  const a = 1;", "  const z = 0;\n  const a = 1;");
      const rounds = [round("a1", 6, "one"), round("b2", 7, "two"), round("c3", 7, "three")];
      const readBlob = (sha: string) => (sha === "m-c3" ? moved : SOURCE);
      // c3 line 7 is `const a = 1;` in the moved source: the text round 1 cited at line 6.
      expect(decideWaiver(base({ rounds, readBlob }))).toMatchObject({ waive: false, failed: "b" });
    });

    test("a cited line that is blank refuses UNMEASURED", () => {
      const rounds = [round("a1", 6, "one"), round("b2", 7, "two"), round("c3", 4, "three")];
      const readBlob = () => "export function buildReviewRunScript() {\n  const a = 1;\n  const b = 2;\n\n  return a;\n}";
      const d = decideWaiver(base({ rounds: [round("a1", 2, "one"), round("b2", 3, "two"), round("c3", 4, "three")], readBlob }));
      expect(rounds.length).toBe(3);
      expect(d).toMatchObject({ waive: false, failed: "b" });
      expect(reason(d)).toContain("UNMEASURED");
    });
  });

  describe("c. a successor of its own per finding, keyed to its file:line", () => {
    test("no marker comment, or an unreadable comment list, refuses", () => {
      expect(decideWaiver(base({ prComments: [] }))).toMatchObject({ waive: false, failed: "c" });
      expect(decideWaiver(base({ prComments: null }))).toMatchObject({ waive: false, failed: "c" });
    });

    test("a successor line with no file:line refuses", () => {
      const d = decideWaiver(base({ prComments: [comment("successor #501")] }));
      expect(d).toMatchObject({ waive: false, failed: "c" });
      expect(reason(d)).toContain("lib/x.ts:8");
    });

    test("a successor cited for another place refuses", () => {
      expect(decideWaiver(base({ prComments: [comment("successor #501: lib/x.ts:7")] }))).toMatchObject({ waive: false, failed: "c" });
    });

    test("an issue body that does not quote the line refuses", () => {
      const d = decideWaiver(base({ issue: () => ({ state: "open", body: "a successor with no place in it" }) }));
      expect(d).toMatchObject({ waive: false, failed: "c" });
      expect(reason(d)).toContain("does not quote");
    });

    test("a missing, a closed and an unreadable successor refuse", () => {
      expect(decideWaiver(base({ issue: () => "missing" }))).toMatchObject({ waive: false, failed: "c" });
      const closed = decideWaiver(base({ issue: () => ({ state: "closed", body: "lib/x.ts:8" }) }));
      expect(closed).toMatchObject({ waive: false, failed: "c" });
      expect(reason(closed)).toContain("closed");
      expect(reason(decideWaiver(base({ issue: () => null })))).toContain("UNMEASURED");
    });

    const two: WaiverRound = { sha: "c3", readSha: "m-c3", findings: [finding(7, "third wording"), finding(8, "fourth wording")] };
    const twoRounds = [round("a1", 6, "first wording"), round("b2", 5, "second wording"), two];

    test("a successor is owed per finding still blocking in the last round", () => {
      const d = decideWaiver(base({ rounds: twoRounds, prComments: [comment("successor #501: lib/x.ts:8")], issue: () => quoting("lib/x.ts:7", "lib/x.ts:8") }));
      expect(d).toMatchObject({ waive: false, failed: "c" });
      const ok = decideWaiver(base({ rounds: twoRounds, prComments: [comment("successor #501: lib/x.ts:7\nsuccessor #502: lib/x.ts:8")], issue: n => quoting(`lib/x.ts:${n === 501 ? 7 : 8}`) }));
      expect(ok.waive).toBe(true);
    });

    test("a range that merely contains the line is no quote", () => {
      for (const spelling of ["lib/x.ts:8-400", "lib/x.ts:8–400", "lib/x.ts:8..400", "lib/x.ts:1-400"]) {
        const d = decideWaiver(base({ issue: () => quoting(spelling) }));
        expect(d, spelling).toMatchObject({ waive: false, failed: "c" });
      }
      expect(decideWaiver(base({ issue: () => quoting("lib/x.ts:80") })).waive).toBe(false);
    });

    test("the issue this pull request closes is not a successor to it", () => {
      const d = decideWaiver(base({ closing: [501] }));
      expect(d).toMatchObject({ waive: false, failed: "c" });
      expect(reason(d)).toContain("closes");
    });

    test("an unreadable pull request is UNMEASURED, not an empty closing list", () => {
      const d = decideWaiver(base({ closing: null }));
      expect(d).toMatchObject({ waive: false, failed: "c" });
      expect(reason(d)).toContain("UNMEASURED");
    });

    test("one issue cited for two findings refuses", () => {
      const d = decideWaiver(base({ rounds: twoRounds, prComments: [comment("successor #501: lib/x.ts:7\nsuccessor #501: lib/x.ts:8")], issue: () => quoting("lib/x.ts:7", "lib/x.ts:8") }));
      expect(d).toMatchObject({ waive: false, failed: "c" });
      expect(reason(d)).toContain("lib/x.ts:8");
    });
  });

  describe("d. the label's actor, e. the daily cap", () => {
    test("a label applied by the bot, or by nobody the log shows, refuses", () => {
      expect(decideWaiver(base({ labelEvents: [{ event: "labeled", label: "ai-review-override", actor: "rungate-bot", createdAt: "2026-12-09T11:30:00Z" }] }))).toMatchObject({ waive: false, failed: "d" });
      expect(decideWaiver(base({ labelEvents: [] }))).toMatchObject({ waive: false, failed: "d" });
      expect(decideWaiver(base({ labelEvents: null }))).toMatchObject({ waive: false, failed: "d" });
    });

    test("the LAST labeled event decides", () => {
      const events = [
        { event: "labeled", label: "ai-review-override", actor: "hornjason", createdAt: "2026-12-09T10:00:00Z" },
        { event: "unlabeled", label: "ai-review-override", actor: "hornjason", createdAt: "2026-12-09T10:30:00Z" },
        { event: "labeled", label: "ai-review-override", actor: "rungate-bot", createdAt: "2026-12-09T11:00:00Z" },
      ];
      expect(decideWaiver(base({ labelEvents: events }))).toMatchObject({ waive: false, failed: "d" });
    });

    test("a third waiver in 24 hours refuses, counting only the window", () => {
      const m = (issueNumber: number, createdAt: string) => ({ body: AI_REVIEW_WAIVER_MARKER, createdAt, issueNumber });
      expect(decideWaiver(base({ repoMarkerComments: [m(1, "2026-12-09T01:00:00Z"), m(2, "2026-12-09T02:00:00Z")] }))).toMatchObject({ waive: false, failed: "e" });
      expect(decideWaiver(base({ repoMarkerComments: [m(1, "2026-12-09T01:00:00Z"), m(2, "2026-12-07T02:00:00Z")] })).waive).toBe(true);
      expect(decideWaiver(base({ repoMarkerComments: null }))).toMatchObject({ waive: false, failed: "e" });
    });
  });

  test("the first failed condition is the one named", () => {
    const d = decideWaiver(base({ rounds: [round("a1", 6, "x"), round("b2", 6, "y"), round("c3", 6, "z")], prComments: [], labelEvents: [] }));
    expect(d).toMatchObject({ failed: "b" });
  });
});

/**
 * The ruling route of ADR-052 (criterion CRC-N9, mid-sentence on purpose): the decision half, covered in depth. The CRC-N9-named describe near the end of this file runs the same decision end to end and carries the tick. The
 * script that fetches the ruling and the workflow that passes its link are the
 * other two rows. These tests carry no id themselves.
 */
describe("the ruling route lets a finding repeated on unchanged code through", () => {
  const URL = "https://github.com/hornjason/rungate/issues/4316#issuecomment-77";
  const ruled = (extra = "") => comment(`successor #501: lib/x.ts:6\nruling: ${URL}${extra}`);
  const RULING = { issueNumber: 4316, body: "ruling: out of scope\nthe finding at lib/x.ts:6 goes to successor #501" };
  const same = () => [round("a1", 6, "first wording"), round("b2", 6, "second wording"), round("c3", 6, "third wording")];
  const routed = (o: Partial<WaiverInput> = {}) =>
    base({
      rounds: same(),
      prComments: [ruled()],
      issue: n => (n === 501 ? quoting("lib/x.ts:6") : "missing"),
      ruling: () => RULING,
      ...o,
    });

  test("waives: raised on all 3 rounds, function unchanged, ruling out of scope on the PR's issue naming the successor", () => {
    const d = decideWaiver(routed());
    expect(d.waive).toBe(true);
    expect((d as { summary: string }).summary).toContain(URL);
  });

  test("without the route supplied the same loop refuses as a repeat", () => {
    expect(decideWaiver(routed({ ruling: undefined }))).toMatchObject({ waive: false, failed: "b" });
  });

  test("a repeat on only 2 of the 3 rounds is not 3 running", () => {
    const rounds = [round("a1", 6, "one"), round("b2", 6, "two"), round("c3", 7, "three")];
    const d = decideWaiver(routed({ rounds }));
    expect(d).toMatchObject({ waive: false, failed: "b" });
    expect(reason(d)).toContain("all 3 rounds");
  });

  test("a function the diff touches refuses, and so does an unreadable commit", () => {
    const edited = SOURCE.replace("const b = 2;", "const b = 3;");
    const d = decideWaiver(routed({ readBlob: (sha: string) => (sha === "m-c3" ? edited : SOURCE) }));
    expect(d).toMatchObject({ waive: false, failed: "b" });
    expect(reason(d)).toContain("changed between");
    expect(decideWaiver(routed({ readBlob: () => null }))).toMatchObject({ waive: false, failed: "a" });
  });

  test("a function that moved but reads the same is unchanged", () => {
    const moved = `const top = 0;\n${SOURCE}`;
    const rounds = [round("a1", 6, "one"), round("b2", 6, "two"), round("c3", 7, "three")];
    const d = decideWaiver(routed({ rounds, readBlob: (sha: string) => (sha === "m-c3" ? moved : SOURCE), prComments: [comment(`successor #501: lib/x.ts:7\nruling: ${URL}`)], issue: () => quoting("lib/x.ts:7") }));
    expect(d.waive).toBe(true);
  });

  test("a kind off the list, a critical finding and a third waiver in 24 hours each refuse", () => {
    const off = same().map(r => ({ ...r, findings: [finding(6, "x", { defectClass: "secret-exposure" })] }));
    expect(decideWaiver(routed({ rounds: off }))).toMatchObject({ waive: false, failed: "b" });
    const crit = same().map(r => ({ ...r, findings: [finding(6, "x", { severity: "critical" })] }));
    const d = decideWaiver(routed({ rounds: crit }));
    expect(d).toMatchObject({ waive: false, failed: "b" });
    expect(reason(d)).toContain("critical");
    const m = (issueNumber: number) => ({ body: AI_REVIEW_WAIVER_MARKER, createdAt: "2026-12-09T01:00:00Z", issueNumber });
    expect(decideWaiver(routed({ repoMarkerComments: [m(1), m(2)] }))).toMatchObject({ waive: false, failed: "e" });
  });

  test("the waiver comment must link a ruling", () => {
    const d = decideWaiver(routed({ prComments: [comment("successor #501: lib/x.ts:6")] }));
    expect(d).toMatchObject({ waive: false, failed: "c" });
    expect(reason(d)).toContain("links no ruling");
    expect(decideWaiver(routed({ prComments: [comment("successor #501: lib/x.ts:6\nruling: https://github.com/hornjason/rungate/issues/4316")] }))).toMatchObject({ waive: false, failed: "c" });
  });

  test("an unreadable or foreign ruling refuses", () => {
    expect(reason(decideWaiver(routed({ ruling: () => null })))).toContain("UNMEASURED");
    expect(reason(decideWaiver(routed({ ruling: () => "missing" })))).toContain("not a comment on an issue of this repository");
  });

  test("a ruling on an issue the PR does not close refuses", () => {
    const d = decideWaiver(routed({ ruling: () => ({ ...RULING, issueNumber: 9999 }) }));
    expect(d).toMatchObject({ waive: false, failed: "c" });
    expect(reason(d)).toContain("does not close");
  });

  test("a ruling that is in scope, silent or both-ways refuses", () => {
    for (const body of ["ruling: in scope\nsuccessor #501", "no call here, successor #501", "ruling: out of scope\nruling: in scope\n#501"]) {
      const d = decideWaiver(routed({ ruling: () => ({ ...RULING, body }) }));
      expect(d, body).toMatchObject({ waive: false, failed: "c" });
      expect(reason(d)).toContain("out of scope");
    }
  });

  test("a ruling that does not name the successor refuses, and #5011 is not #501", () => {
    for (const body of ["ruling: out of scope", "ruling: out of scope\nsuccessor #5011"]) {
      const d = decideWaiver(routed({ ruling: () => ({ ...RULING, body }) }));
      expect(d, body).toMatchObject({ waive: false, failed: "c" });
      expect(reason(d)).toContain("successor #501");
    }
  });

  test("the successor still has to quote the finding's file:line", () => {
    expect(decideWaiver(routed({ issue: () => quoting("lib/x.ts:60") }))).toMatchObject({ waive: false, failed: "c" });
  });

  test("a successor in another repository (other/repo#501) is not #501 here", () => {
    const d = decideWaiver(routed({ ruling: () => ({ ...RULING, body: "ruling: out of scope\nsee other/repo#501" }) }));
    expect(d).toMatchObject({ waive: false, failed: "c" });
    expect(reason(d)).toContain("successor #501");
    expect(decideWaiver(routed({ ruling: () => ({ ...RULING, body: "ruling: out of scope\n(#501)" }) })).waive).toBe(true);
  });

  describe("the raising commit is the earliest round of the unbroken run, even before the last 3", () => {
    const older = () => [round("o0", 6, "raised first"), ...same()];
    const edited = SOURCE.replace("const b = 2;", "const b = 3;");

    test("an edit to the function before the last-3 window refuses", () => {
      const d = decideWaiver(routed({ rounds: older(), readBlob: (sha: string) => (sha === "m-o0" ? edited : SOURCE) }));
      expect(d).toMatchObject({ waive: false, failed: "b" });
      expect(reason(d)).toContain("changed between");
    });

    test("the same 4 rounds with the function untouched waive", () => {
      expect(decideWaiver(routed({ rounds: older() })).waive).toBe(true);
    });

    test("an earlier round that does not carry the key ends the run, so its edit does not count", () => {
      const rounds = [round("o0", 7, "a different line"), ...same()];
      expect(decideWaiver(routed({ rounds, readBlob: (sha: string) => (sha === "m-o0" ? edited : SOURCE) })).waive).toBe(true);
    });

    test("a critical finding in an earlier round of the run refuses, though the last 3 are high", () => {
      const rounds = [round("o0", 6, "raised first", { severity: "critical" }), ...same()];
      const d = decideWaiver(routed({ rounds }));
      expect(d).toMatchObject({ waive: false, failed: "b" });
      expect(reason(d)).toContain("critical");
    });

    test("an earlier round whose carried finding is of a non-waivable kind refuses", () => {
      const rounds = [round("o0", 6, "raised first", { defectClass: "security" }), ...same()];
      const d = decideWaiver(routed({ rounds }));
      expect(d).toMatchObject({ waive: false, failed: "b" });
      expect(reason(d)).toContain("not one of the waivable kinds");
    });

    test("an earlier round whose blob cannot be read is UNMEASURED, not waived", () => {
      const d = decideWaiver(routed({ rounds: older(), readBlob: (sha: string) => (sha === "m-o0" ? null : SOURCE) }));
      expect(d).toMatchObject({ waive: false, failed: "b" });
      expect(reason(d)).toContain("UNMEASURED");
    });
  });

  test("citedRuling and rulingCall read only the written forms", () => {
    expect(citedRuling(`- ruling: \`${URL}\``)).toEqual({ repo: "hornjason/rungate", issue: 4316, commentId: 77, url: URL });
    expect(citedRuling("ruling: https://github.com/hornjason/rungate/issues/4316")).toBeNull();
    expect(citedRuling("see the ruling: " + URL)).toBeNull();
    expect(rulingCall("Ruling: Out of scope.")).toBe("out-of-scope");
    expect(rulingCall("this is out of scope")).toBeNull();
  });
});

/**
 * Covers CRC-N9 (CODE-REVIEW-CONVERGENCE-SPEC.md), the merge-base reading of
 * ADR-052 Amendment A1 (#4786): a repeated finding whose enclosing function the
 * diff edits is still main's code when its cited line lies outside every hunk of
 * the merge-base..head diff and reads the same at both. Every blocking finding on
 * the head must meet that reading, or the pull request keeps Decision 1's.
 */
describe("CRC-N9: the waiver reads a finding as main's code when the cited line is the same at the merge base and at the head", () => {
  const URL = "https://github.com/hornjason/rungate/issues/4316#issuecomment-77";
  const RULING = { issueNumber: 4316, body: "ruling: out of scope\nthe finding at lib/x.ts:6 goes to successor #501" };
  const EDITED = SOURCE.replace("const b = 2;", "const b = 3;");
  const HUNK_B = "diff --git a/lib/x.ts b/lib/x.ts\nindex 1..2 100644\n--- a/lib/x.ts\n+++ b/lib/x.ts\n@@ -7 +7 @@ export function buildReviewRunScript\n-  const b = 2;\n+  const b = 3;\n";
  const same = () => [round("a1", 6, "first wording"), round("b2", 6, "second wording"), round("c3", 6, "third wording")];
  /** The reviewer read the head's tree (m-*), the merge base is `mb`, the head is `hd`. */
  const blobs = (head: string, mb: string) => (sha: string): string | null => (sha === "mb" ? mb : sha === "hd" || sha === "m-c3" ? head : SOURCE);
  const widened = (o: Partial<WaiverInput> = {}, diffText: string | null = HUNK_B): WaiverInput =>
    base({
      rounds: same(),
      prComments: [comment(`successor #501: lib/x.ts:6\nruling: ${URL}`)],
      issue: n => (n === 501 ? quoting("lib/x.ts:6") : "missing"),
      ruling: () => RULING,
      readBlob: blobs(EDITED, SOURCE),
      mergeBase: { base: "mb", head: "hd", diff: () => diffText },
      ...o,
    });

  test("waives: the diff edits the function elsewhere, the cited line is outside every hunk and reads the same at both", () => {
    const d = decideWaiver(widened());
    expect(d.waive).toBe(true);
  });

  test("the same pull request without the merge-base reading refuses on the function it changed", () => {
    const d = decideWaiver(widened({ mergeBase: undefined }));
    expect(d).toMatchObject({ waive: false, failed: "b" });
    expect(reason(d)).toContain("changed between");
  });

  test("a cited line a hunk changes refuses, even when its new text equals the base's", () => {
    // The hunk rewrites line 6 to the same words after a whitespace edit: position decides, not text.
    const spaced = SOURCE.replace("  const a = 1;", "  const a =  1;");
    const diff = "@@ -6 +6 @@\n-  const a = 1;\n+  const a =  1;\n";
    const d = decideWaiver(widened({ readBlob: blobs(spaced, SOURCE) }, diff));
    expect(d).toMatchObject({ waive: false, failed: "b" });
    expect(reason(d)).toContain("main's code");
  });

  test("hunks above the cited line shift it: the base line is the head line less their net length", () => {
    const head = `// a\n// b\n${EDITED}`;
    // two lines added at the top of the file; the finding cites line 8 of the head, which is line 6 at the base
    const rounds = same().map(r => ({ ...r, findings: [finding(8, "x")] }));
    const top = "@@ -0,0 +1,2 @@\n+// a\n+// b\n";
    const edit = "@@ -7 +9 @@ export function buildReviewRunScript\n-  const b = 2;\n+  const b = 3;\n";
    const readBlob = (sha: string): string | null => (sha === "mb" ? SOURCE : sha === "hd" || sha === "m-c3" ? head : `// a\n// b\n${SOURCE}`);
    const input = widened({ rounds, readBlob, prComments: [comment(`successor #501: lib/x.ts:8\nruling: ${URL}`)], issue: () => quoting("lib/x.ts:8"), ruling: () => ({ ...RULING, body: "ruling: out of scope\n#501" }) }, `${top}${edit}`);
    expect(decideWaiver(input).waive).toBe(true);
    // the same diff with the shift read wrong (no hunk above) maps line 8 to a base line holding other text
    const noTop = widened({ rounds, readBlob, prComments: input.prComments, issue: input.issue, ruling: input.ruling }, edit);
    expect(decideWaiver(noTop)).toMatchObject({ waive: false, failed: "b" });
  });

  test("a line the diff maps to different text refuses: the mapping is checked, not trusted", () => {
    const lying = widened({ readBlob: blobs(EDITED, SOURCE.replace("const a = 1;", "const a = 9;")) });
    const d = decideWaiver(lying);
    expect(d).toMatchObject({ waive: false, failed: "b" });
    expect(reason(d)).toContain("main's code");
  });

  test("one finding in changed code keeps the whole pull request blocked", () => {
    // the last round also blocks at line 7, which the hunk rewrites: not main's code
    const rounds = same();
    rounds[2] = { ...rounds[2], findings: [finding(6, "third wording"), finding(7, "a new one")] };
    const d = decideWaiver(
      widened({ rounds, prComments: [comment(`successor #501: lib/x.ts:6\nsuccessor #502: lib/x.ts:7\nruling: ${URL}`)], issue: n => (n === 501 ? quoting("lib/x.ts:6") : n === 502 ? quoting("lib/x.ts:7") : "missing") }),
    );
    expect(d).toMatchObject({ waive: false, failed: "b" });
    expect(reason(d)).toContain("lib/x.ts:7");
  });

  test("refuses when the diff, a blob or the head cannot be read", () => {
    for (const [what, o] of [
      ["the diff", widened({}, null)],
      ["the merge-base blob", widened({ readBlob: (sha: string) => (sha === "mb" ? null : sha === "hd" || sha === "m-c3" ? EDITED : SOURCE) })],
      ["the head blob", widened({ readBlob: (sha: string) => (sha === "hd" ? null : sha === "m-c3" ? EDITED : sha === "mb" ? SOURCE : SOURCE) })],
    ] as const) {
      const d = decideWaiver(o);
      expect(d, what).toMatchObject({ waive: false, failed: "b" });
      expect(reason(d), what).toContain("UNMEASURED");
    }
  });

  test("refuses a diff it cannot map: binary, mode-only, an added or deleted file, a rename, an unparseable hunk header", () => {
    const shapes: Record<string, string> = {
      binary: "Binary files a/lib/x.ts and b/lib/x.ts differ\n",
      mode: "old mode 100644\nnew mode 100755\n",
      added: "new file mode 100644\n--- /dev/null\n+++ b/lib/x.ts\n@@ -0,0 +1,9 @@\n+x\n",
      deleted: "deleted file mode 100644\n--- a/lib/x.ts\n+++ /dev/null\n@@ -1,9 +0,0 @@\n-x\n",
      renamed: "rename from lib/y.ts\nrename to lib/x.ts\n",
      garbled: "@@ nonsense @@\n",
    };
    for (const [name, diff] of Object.entries(shapes)) {
      const d = decideWaiver(widened({}, diff));
      expect(d, name).toMatchObject({ waive: false, failed: "b" });
      expect(reason(d), name).toContain("main's code");
    }
  });

  test("a file whose lines end in CRLF at either commit refuses", () => {
    const crlf = (s: string) => s.replace(/\n/g, "\r\n");
    expect(decideWaiver(widened({ readBlob: blobs(crlf(EDITED), SOURCE) })).waive).toBe(false);
    expect(decideWaiver(widened({ readBlob: blobs(EDITED, crlf(SOURCE)) })).waive).toBe(false);
  });

  test("a critical finding, a kind off the list and a third waiver in 24 hours still refuse on this reading", () => {
    const crit = same().map(r => ({ ...r, findings: [finding(6, "x", { severity: "critical" })] }));
    expect(decideWaiver(widened({ rounds: crit }))).toMatchObject({ waive: false, failed: "b" });
    const off = same().map(r => ({ ...r, findings: [finding(6, "x", { defectClass: "secret-exposure" })] }));
    expect(decideWaiver(widened({ rounds: off }))).toMatchObject({ waive: false, failed: "b" });
    const m = (issueNumber: number) => ({ body: AI_REVIEW_WAIVER_MARKER, createdAt: "2026-12-09T01:00:00Z", issueNumber });
    expect(decideWaiver(widened({ repoMarkerComments: [m(1), m(2)] }))).toMatchObject({ waive: false, failed: "e" });
  });

  test("the ruling is still needed: no ruling link refuses on this reading too", () => {
    const d = decideWaiver(widened({ prComments: [comment("successor #501: lib/x.ts:6")] }));
    expect(d).toMatchObject({ waive: false, failed: "c" });
    expect(reason(d)).toContain("links no ruling");
  });

  test("the reading only rescues a repeat: a plain loop on a function the diff edits is unaffected", () => {
    // 3 different findings (no repeat), no ruling route: condition a/b behave as before with mergeBase supplied
    const d = decideWaiver(base({ readBlob: blobs(EDITED, SOURCE), mergeBase: { base: "mb", head: "hd", diff: () => HUNK_B } }));
    expect(d.waive).toBe(true);
  });
});

describe("functionAt (the span scanner)", () => {
  const at = (src: string, line: number, file = "lib/x.ts") => functionAt(file, src, line);

  test("finds the named function a line sits in, and says outside for top-level code", () => {
    expect(at(SOURCE, 7)).toMatchObject({ status: "in", name: "buildReviewRunScript" });
    expect(at(SOURCE, 2)).toMatchObject({ status: "in", name: "other" });
    expect(at(SOURCE, 4)).toMatchObject({ status: "outside" });
  });

  test("a line after an expression arrow, at top level, is in no function", () => {
    const src = "const g = (x: number) => x + 1;\nconst TABLE = [\n  1,\n];";
    expect(at(src, 1)).toMatchObject({ status: "in", name: "g" });
    expect(at(src, 3)).toMatchObject({ status: "outside" });
  });

  test("a semicolon-free expression arrow ends at its line break, so the next lines are outside", () => {
    const src = "const f = (x) => x + 1\nfoo()\nbar()\nbaz()";
    expect(at(src, 1)).toMatchObject({ status: "in", name: "f" });
    for (const line of [2, 3, 4]) expect(at(src, line), `line ${line}`).toMatchObject({ status: "outside" });
  });

  test("an arrow body that continues on the next line stays in the span", () => {
    const chain = "const f = (xs) => xs\n  .map(x => x + 1)\n  .filter(Boolean)\nfoo()";
    expect(at(chain, 2)).toMatchObject({ status: "in", name: "f" });
    expect(at(chain, 3)).toMatchObject({ status: "in", name: "f" });
    expect(at(chain, 4)).toMatchObject({ status: "outside" });
    const ternary = "const f = (x) => x\n  ? 1\n  : 2\nfoo()";
    expect(at(ternary, 3)).toMatchObject({ status: "in", name: "f" });
    expect(at(ternary, 4)).toMatchObject({ status: "outside" });
  });

  test("a line opening with ( after a semicolon-free arrow is UNMEASURED: it may continue the body", () => {
    const src = "const f = (x) => x\n(y)\nfoo()";
    expect(at(src, 2)).toMatchObject({ status: "unmeasured" });
  });

  test("a prefix word opening the next line ends a semicolon-free arrow (round 2)", () => {
    for (const next of ["await g()", "new Foo()", "void g()", "delete o.a", "typeof x"]) {
      expect(at(`const f = (x) => x\n${next}\nbar()`, 2), next).toMatchObject({ status: "outside" });
    }
    expect(at("const f = (x) => x\n  as Foo\nbar()", 2)).toMatchObject({ status: "in", name: "f" });
  });

  test("a line opening with ++ or -- after an arrow is UNMEASURED; a single + continues it", () => {
    expect(at("const f = (x) => x\n++y\nbar()", 2)).toMatchObject({ status: "unmeasured" });
    expect(at("const f = (x) => x\n  + 1\nbar()", 2)).toMatchObject({ status: "in", name: "f" });
  });

  test("a function type ending in void or > does not run on into the next line (round 2)", () => {
    expect(at("type H = (e: E) => void\nbar()\nbaz()", 2)).toMatchObject({ status: "outside" });
    expect(at("type H = () => Promise<void>\nbar()\nbaz()", 2)).toMatchObject({ status: "outside" });
  });

  test("a conditional type's extends on an earlier semicolon-free line does not hide the next function (round 2)", () => {
    const a = "export type X<T> = T extends string ? 1 : 2\nexport function foo() {\n  return 1\n}";
    expect(at(a, 3)).toMatchObject({ status: "in", name: "foo" });
    const b = "function outer() {\n  type X<T> = T extends string ? 1 : 2\n  function inner() {\n    return 1\n  }\n  return inner\n}";
    expect(at(b, 4)).toMatchObject({ status: "in", name: "inner" });
  });

  test("a call in a class heritage clause is not a function", () => {
    const src = "class A extends mixin(B) {\n  field = 1;\n}\nconst after = 1;";
    expect(at(src, 2)).toMatchObject({ status: "outside" });
    expect(at(src, 4)).toMatchObject({ status: "outside" });
  });

  test("an arrow in a ternary branch is anonymous: it takes no name from the condition", () => {
    const src = "function host(flag) {\n  const h = flag ? noop : (e) => {\n    return e;\n  };\n  return h;\n}";
    expect(at(src, 3)).toMatchObject({ status: "in", name: "host" });
  });

  test("a nested callback is attributed to its named parent", () => {
    const src = "export function outer(items: number[]) {\n  return items.map(x => {\n    return x + 1;\n  });\n}";
    expect(at(src, 3)).toMatchObject({ status: "in", name: "outer" });
  });

  test("a brace inside a string, a template or a comment does not count", () => {
    const src = "function f() {\n  const s = '}';\n  const t = `${'}'}`;\n  // }\n  return 1;\n}\nconst after = 1;";
    expect(at(src, 5)).toMatchObject({ status: "in", name: "f" });
    expect(at(src, 7)).toMatchObject({ status: "outside" });
  });

  test("a file holding two functions of one name is UNMEASURED, since an ordinal would move across commits", () => {
    const src = "class A {\n  run() {\n    return 1;\n  }\n}\nclass B {\n  run() {\n    return 2;\n  }\n}";
    expect(at(src, 3)).toMatchObject({ status: "unmeasured" });
    expect(at(src, 8)).toMatchObject({ status: "unmeasured" });
  });

  test("a return type holding an object type literal still gives the function its span (#4436)", () => {
    const body = " {\n  return null;\n}\n";
    const spans = [{ name: "f", start: 1, end: 3 }];
    expect(functionSpans("function f(a: string): { x: number }" + body)).toEqual(spans);
    expect(functionSpans("function f(a: string): X[] | { problem: string }" + body)).toEqual(spans);
    expect(functionSpans("function f(a: string): { x: number }[]" + body)).toEqual(spans);
    expect(functionSpans("function f(a: string): Promise<{ x: number }>" + body)).toEqual(spans);
    expect(functionSpans("const f = (a: string): { x: number } =>" + body)).toEqual(spans);
    expect(functionSpans("const f = (a: string): { x: number; y: { z: string } } | null =>" + body)).toEqual(spans);
  });

  test("a block's closing brace before a brace is not taken for a return type", () => {
    const src = "if (x) {\n  y();\n}\n{\n  z();\n}\nfunction g() {\n  return 1;\n}\n";
    expect(functionSpans(src)).toEqual([{ name: "g", start: 7, end: 9 }]);
  });

  test("a typed function followed by a body-shaped block gains no second span (#4436)", () => {
    const f = "function f(): number {\n  return 1;\n}\n";
    for (const next of ["interface I {\n  x: number;\n}\n", "class C {\n  y = 1;\n}\n", "enum E {\n  A,\n}\n"]) {
      expect(functionSpans(f + next), next).toEqual([{ name: "f", start: 1, end: 3 }]);
    }
    const inner = "function f(): void {\n  g();\n  try {\n    h();\n  } catch (e) {}\n  do {\n    i();\n  } while (y);\n}\n";
    expect(functionSpans(inner).filter((s) => s.name === "f")).toEqual([{ name: "f", start: 1, end: 9 }]);
    expect(functionAt("lib/x.ts", f + "class C {\n  y = 1;\n}\n", 2)).toMatchObject({ status: "in", name: "f" });
  });

  test("a postfix ++ before a divide in a template substitution is a divide (#4436)", () => {
    expect(functionSpans("function d(a) {\n  return `${a++ / 2}/${a}`;\n}\n")).toEqual([{ name: "d", start: 1, end: 3 }]);
  });

  test("a regex literal inside a template substitution is skipped whole, not read as a string (#4436)", () => {
    const src = "function q(word) {\n  return `'${String(word).replace(/'/g, \"x\")}'`;\n}\nconst after = 1;";
    expect(functionSpans(src)).toEqual([{ name: "q", start: 1, end: 3 }]);
    expect(at(src, 4)).toMatchObject({ status: "outside" });
    // a divide in a substitution is still a divide: the `'` after it opens a string, which closes
    const divide = "function d(a, b) {\n  return `${a / b}${'/'}`;\n}\n";
    expect(functionSpans(divide)).toEqual([{ name: "d", start: 1, end: 3 }]);
  });

  test("functionAt reads a line of such a function as in it (#4436)", () => {
    const src = "export function collect(): { closes: string[]; problem?: string } {\n  const a = 1;\n  return { closes: [] };\n}\nconst top = /x/;";
    expect(at(src, 1)).toMatchObject({ status: "in", name: "collect" });
    expect(at(src, 2)).toMatchObject({ status: "in", name: "collect" });
    expect(at(src, 5)).toMatchObject({ status: "outside" });
  });

  test("a source the scanner still cannot balance stays UNMEASURED (#4436)", () => {
    expect(at("function f(): { x: number } {\n  const s = `${/'/g.test(a)`;\n  return 1;\n}\n", 3)).toMatchObject({ status: "unmeasured" });
  });

  test("an unbalanced source, a non-script file and a line past the end are UNMEASURED", () => {
    expect(at("function a() {\n  x;\n", 2)).toMatchObject({ status: "unmeasured" });
    expect(at(SOURCE, 2, "docs/x.md")).toMatchObject({ status: "unmeasured" });
    expect(at(SOURCE, 99)).toMatchObject({ status: "unmeasured" });
  });
});

describe("citedSuccessors", () => {
  test("reads `successor #N: file:line`, with a bullet or backticks, and nothing looser", () => {
    expect(citedSuccessors("successor #12: lib/a.ts:5\n- Successor #13: `lib/b.ts:9`")).toEqual([
      { issue: 12, file: "lib/a.ts", line: 5 },
      { issue: 13, file: "lib/b.ts", line: 9 },
    ]);
    expect(citedSuccessors("successor #12\nsee #12\nsuccessor #12 lib/a.ts:5")).toEqual([]);
  });
});

describe("quotesExactLine", () => {
  test("a single line number counts; a range, a longer number and a longer path do not", () => {
    expect(quotesExactLine("see lib/x.ts:8 here", "lib/x.ts", 8)).toBe(true);
    expect(quotesExactLine("lib/x.ts:8", "lib/x.ts", 8)).toBe(true);
    expect(quotesExactLine("lib/x.ts:1-400", "lib/x.ts", 8)).toBe(false);
    expect(quotesExactLine("lib/x.ts:80", "lib/x.ts", 8)).toBe(false);
    expect(quotesExactLine("xlib/x.ts:8", "lib/x.ts", 8)).toBe(false);
    expect(quotesExactLine("lib/x.ts:7 and lib/x.ts:8", "lib/x.ts", 8)).toBe(true);
  });
});

describe("closingIssues", () => {
  const closes = (...t: string[]) => closingIssues("hornjason/rungate", ...t);

  test("reads a keyword, a list after it, and the other spellings", () => {
    expect(closes("Fixes #4316")).toEqual([4316]);
    expect(closes("Fixes #1, #2 and #3")).toEqual([1, 2, 3]);
    expect(closes("closes: hornjason/rungate#7")).toEqual([7]);
    expect(closes("Resolved https://github.com/hornjason/rungate/issues/9")).toEqual([9]);
    expect(closes("a title", "body\n\nfixed #5")).toEqual([5]);
  });

  test("ignores a mention with no keyword, and an issue of another repository", () => {
    expect(closes("see #12 and refs #13")).toEqual([]);
    expect(closes("Fixes other/repo#14")).toEqual([]);
    expect(closes("Fixes #1, other/repo#2, #3")).toEqual([1, 3]);
  });
});

describe("mutants: each guard removed turns its refusal into a waiver", () => {
  const src = readFileSync(join(ROOT, "lib", "ai-review-waiver.ts"), "utf8");

  /**
   * Load a copy of the lib with `anchor` (which must appear once) replaced. The copy
   * lives in its own scratch folder, so its relative imports are rewritten to the real lib.
   */
  async function mutant(anchor: string, replacement: string) {
    expect(src.split(anchor).length - 1, anchor).toBe(1);
    const dir = mkdtempSync(join(tmpdir(), "ai-review-waiver-lib-mutant-"));
    try {
      const file = join(dir, `mutant-${Math.abs(hash(anchor))}.ts`);
      writeFileSync(file, src.replace(anchor, replacement).replaceAll('from "./', `from "${join(ROOT, "lib")}/`));
      return await import(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7);

  test("the repeat check", async () => {
    const m = await mutant("if (earlier !== undefined && earlier !== i && input.ruling === undefined) {", "if (false) {");
    const input = base({ rounds: [round("a1", 6, "first wording"), round("b2", 7, "second wording"), round("c3", 6, "third wording")], prComments: [comment("successor #501: lib/x.ts:6")], issue: () => quoting("lib/x.ts:6") });
    expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "b" });
    expect(m.decideWaiver(input).waive).toBe(true);
  });

  describe("each guard of the ruling route", () => {
    const URL = "https://github.com/hornjason/rungate/issues/4316#issuecomment-77";
    const input = (o: Partial<WaiverInput> = {}) =>
      base({
        rounds: [round("a1", 6, "one"), round("b2", 6, "two"), round("c3", 6, "three")],
        prComments: [comment(`successor #501: lib/x.ts:6\nruling: ${URL}`)],
        issue: () => quoting("lib/x.ts:6"),
        ruling: () => ({ issueNumber: 4316, body: "ruling: out of scope\nsuccessor #501" }),
        ...o,
      });
    const edited = SOURCE.replace("const b = 2;", "const b = 3;");
    const cases: Array<[string, string, string, Partial<WaiverInput>]> = [
      ["the 3-rounds-running requirement", "if (hits.size !== AI_REVIEW_WAIVER_ROUNDS) {", "if (false) {", { rounds: [round("a1", 7, "one"), round("b2", 6, "two"), round("c3", 6, "three")] }],
      ["the unchanged-function comparison", "if (before.id !== after.id || bodyThen !== bodyNow) {", "if (false) {", { readBlob: (sha: string) => (sha === "m-c3" ? edited : SOURCE) }],
      ["the critical refusal", 'BLOCKING(f) && f.severity === "critical"', "false", { rounds: [round("a1", 6, "one", { severity: "critical" }), round("b2", 6, "two", { severity: "critical" }), round("c3", 6, "three", { severity: "critical" })] }],
      ["the ruling-on-the-PR's-issue check", "if (!input.closing.includes(lookup.issueNumber)) {", "if (false) {", { ruling: () => ({ issueNumber: 9999, body: "ruling: out of scope\nsuccessor #501" }) }],
      ["the out-of-scope call", 'if (rulingCall(lookup.body) !== "out-of-scope") {', "if (false) {", { ruling: () => ({ issueNumber: 4316, body: "ruling: in scope\nsuccessor #501" }) }],
      ["the successor named in the ruling", ".test(lookup.body)) {", ".test(lookup.body) && false) {", { ruling: () => ({ issueNumber: 4316, body: "ruling: out of scope" }) }],
      ["the left boundary on the successor number", "(^|[\\\\s(])#${n}", "#${n}", { ruling: () => ({ issueNumber: 4316, body: "ruling: out of scope\nother/repo#501" }) }],
      [
        "the walk back to the earliest round of the run",
        "if (firstAt === 0) {",
        "if (false) {",
        { rounds: [round("o0", 6, "raised first"), round("a1", 6, "one"), round("b2", 6, "two"), round("c3", 6, "three")], readBlob: (sha: string) => (sha === "m-o0" ? edited : SOURCE) },
      ],
    ];
    for (const [name, anchor, replacement, over] of cases) {
      test(name, async () => {
        const m = await mutant(anchor, replacement);
        expect(decideWaiver(input())).toMatchObject({ waive: true });
        expect(decideWaiver(input(over))).toMatchObject({ waive: false });
        expect(m.decideWaiver(input(over)).waive, name).toBe(true);
      });
    }
  });

  test("the repeat key is the line text: keying on the line number lets a moved line through", async () => {
    const m = await mutant("const key = `${file}\\0${cited.text}`;", "const key = `${file}\\0${f.line}`;");
    const moved = SOURCE.replace("  const a = 1;", "  const z = 0;\n  const a = 1;");
    const input = base({
      rounds: [round("a1", 6, "one"), round("b2", 8, "two"), round("c3", 7, "three")],
      readBlob: (sha: string) => (sha === "m-c3" ? moved : SOURCE),
      prComments: [comment("successor #501: lib/x.ts:7")],
      issue: () => quoting("lib/x.ts:7"),
    });
    expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "b" });
    expect(m.decideWaiver(input).waive).toBe(true);
  });

  test("the blank-line refusal", async () => {
    const m = await mutant('return text === "" ?', "return false ?");
    const readBlob = () => "export function buildReviewRunScript() {\n  const a = 1;\n  const b = 2;\n\n  return a;\n}";
    const input = base({ rounds: [round("a1", 2, "one"), round("b2", 3, "two"), round("c3", 4, "three")], readBlob, prComments: [comment("successor #501: lib/x.ts:4")], issue: () => quoting("lib/x.ts:4") });
    expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "b" });
    expect(m.decideWaiver(input).waive).toBe(true);
  });

  test("the kind allow-list", async () => {
    const m = await mutant("if (!AI_REVIEW_WAIVABLE_KINDS.includes(kind)) {", "if (false) {");
    const input = base({ rounds: [round("a1", 6, "one"), round("b2", 7, "two"), round("c3", 8, "three", { defectClass: null })] });
    expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "b" });
    expect(m.decideWaiver(input).waive).toBe(true);
  });

  test("the outside-a-function refusal", async () => {
    const m = await mutant('if (reading.status === "outside") return refuse(', "if (false) return refuse(");
    const top = "const g = (x: number) => x + 1;\nconst TABLE = [\n  1,\n  2,\n  3,\n];";
    const input = base({ rounds: [round("a1", 3, "one"), round("b2", 4, "two"), round("c3", 5, "three")], readBlob: () => top, prComments: [comment("successor #501: lib/x.ts:5")], issue: () => quoting("lib/x.ts:5") });
    expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "a" });
    expect(m.decideWaiver(input).waive).toBe(true);
  });

  test("the unbalanced-source refusal", async () => {
    const m = await mutant('if (reading.status === "unmeasured") return refuse(', "if (false) return refuse(");
    const input = base({ readBlob: () => "function buildReviewRunScript() {\n  const a = 1;\n  const b = 2;\n  const c = 3;\n  const d = 4;\n  const e = 5;\n  const f = 6;\n  return a;\n", prComments: [comment("successor #501: lib/x.ts:8")] });
    expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "a" });
    expect(m.decideWaiver(input).waive).toBe(true);
  });

  test("the semicolon-free arrow ends at the line break", async () => {
    const m = await mutant("if (!midExpression && !continues) {", "if (false) {");
    const src = "const f = (x) => x + 1\nfoo()\nbar()";
    expect(functionAt("lib/x.ts", src, 2)).toMatchObject({ status: "outside" });
    expect(m.functionAt("lib/x.ts", src, 2)).toMatchObject({ status: "in", name: "f" });
  });

  test("an escaped newline inside a template still counts as a line", async () => {
    const m = await mutant('if (c === "\\\\") { if (src[i + 1] === "\\n") line++; i += 2; continue; }', 'if (c === "\\\\") { i += 2; continue; }');
    const src = "const s = `a\\\nb`;\nfunction g() {\n  return 1;\n}\nconst z = 1;";
    // line 3 is `function g() {` .. line 5 is its closing brace; line 6 is outside
    expect(functionAt("lib/x.ts", src, 5)).toMatchObject({ status: "in", name: "g" });
    expect(functionAt("lib/x.ts", src, 6)).toMatchObject({ status: "outside" });
    expect(m.functionAt("lib/x.ts", src, 5)).toMatchObject({ status: "outside" });
  });

  test("a ( line after an arrow is UNMEASURED", async () => {
    const m = await mutant('if (t.t === "(" || t.t === "[" || t.t === "tpl") throw new Unbalanced(', "if (false) throw new Unbalanced(");
    const src = "const f = (x) => x\n(y)\nfoo()";
    expect(functionAt("lib/x.ts", src, 2)).toMatchObject({ status: "unmeasured" });
    expect(m.functionAt("lib/x.ts", src, 2).status).not.toBe("unmeasured");
  });

  test("the object-type walk: a return type holding an object type is skipped whole (#4436)", async () => {
    const m = await mutant("      k = open;\n      continue;", "      return -1;");
    const src = "function f(a: string): { x: number } {\n  return { x: 1 };\n}\n";
    expect(functionSpans(src)).toEqual([{ name: "f", start: 1, end: 3 }]);
    expect(m.functionSpans(src)).toEqual([]);
  });

  test("the object-type walk stops at a body brace: without the preceding-token check a typed function gains a second span (#4436)", async () => {
    const m = await mutant('if (open < 1 || ![":", "|", "&", "<", ","].includes(toks[open - 1].t)) return -1;', "if (open < 1) return -1;");
    const src = "function f(): number {\n  return 1;\n}\ninterface I {\n  x: number;\n}\n";
    expect(functionSpans(src)).toEqual([{ name: "f", start: 1, end: 3 }]);
    expect(m.functionSpans(src).length).toBeGreaterThan(1);
  });

  test("the object-type walk refuses when a ? precedes it in the statement: no ternary shape is guessed (#4436)", async () => {
    const m = await mutant("if (ternaryBefore(toks, open)) return -1;", "");
    const srcs = [
      "const v = c ? g(x) : { a: 1 }\ntry {\n  y();\n} catch {}\n",
      "const v = c ? cfg.load(x) : { a: 1 }\ntry {\n  y();\n} catch {}\n",
      "const u = c ? g<T>(x) : { a: 1 }\ntry {\n}\n",
      "const v = ok ? a + g(x) : { k: 1 }\n{\n  inner()\n}\n",
      "const r = ok ? new F(x) : { k: 1 }\ntry {\n}\n",
      "const v = c ?\n  g(x) : { a: 1 }\ntry {\n}\n",
    ];
    for (const src of srcs) {
      expect(functionSpans(src), src).toEqual([]);
      expect(m.functionSpans(src).length, src).toBeGreaterThan(0);
    }
  });

  test("a function with an object return type in a ternary arm reads as no span: the span given up (#4436)", () => {
    expect(functionSpans("const h = c ? function f(): { x: number } {\n  return { x: 1 };\n} : 0\n")).toEqual([]);
  });

  test("the template regex skip: a regex in a substitution is not a string (#4436)", async () => {
    const m = await mutant("else if (d === \"/\" && regexAllowedAfter(sub)) {", "else if (false) {");
    const src = "function q(word) { return `'${String(word).replace(/'/g, \"x\")}'` }";
    expect(functionSpans(src)).toEqual([{ name: "q", start: 1, end: 1 }]);
    expect(() => m.functionSpans(src)).toThrow();
  });

  test("a class heritage call is not a function", async () => {
    const m = await mutant('if (t.t === "extends") sawExtends = true;', "");
    const src = "class A extends mixin(B) {\n  field = 1;\n}";
    expect(functionAt("lib/x.ts", src, 2)).toMatchObject({ status: "outside" });
    expect(m.functionAt("lib/x.ts", src, 2)).toMatchObject({ status: "in", name: "mixin" });
  });

  test("round 2: a conditional type's extends is not a heritage clause", async () => {
    const m = await mutant('if (t.t === "extends") sawExtends = true;', 'if (t.t === "extends") return null;');
    const src = "class A {\n  x: T extends string ? 1 : 2\n  run() {\n    return 1\n  }\n}";
    expect(functionAt("lib/x.ts", src, 4)).toMatchObject({ status: "in", name: "run" });
    expect(m.functionAt("lib/x.ts", src, 4)).toMatchObject({ status: "outside" });
  });

  test("round 2: prefix words and a trailing > do not continue the line above", async () => {
    const prefix = await mutant('const OPERATOR_WORDS = new Set(["in", "of", "instanceof", "as", "satisfies"]);', 'const OPERATOR_WORDS = new Set(["in", "of", "instanceof", "as", "satisfies", "new", "await", "void", "delete"]);');
    const a = "const f = (x) => x\nawait g()\nnew Foo()";
    expect(functionAt("lib/x.ts", a, 2)).toMatchObject({ status: "outside" });
    expect(prefix.functionAt("lib/x.ts", a, 2)).toMatchObject({ status: "in", name: "f" });
    const gt = await mutant('(prev.t !== ">" || !closesGeneric(toks, idx - 1))', "(prev.t !== \">\" || true)");
    const b = "type H = () => Promise<void>\nbar()\nbaz()";
    expect(functionAt("lib/x.ts", b, 2)).toMatchObject({ status: "outside" });
    expect(gt.functionAt("lib/x.ts", b, 2)).toMatchObject({ status: "in" });
  });

  test("round 3: a line ending in a comparison > or a prefix word runs on into the next line", async () => {
    const cmp = "function host(a, b) {\n  const gt = (x, y) => x >\n    y\n  return gt(a, b)\n}";
    expect(functionAt("lib/x.ts", cmp, 3)).toMatchObject({ status: "in", name: "gt" });
    const noGeneric = await mutant('(prev.t !== ">" || !closesGeneric(toks, idx - 1))', "(prev.t !== \">\")");
    expect(noGeneric.functionAt("lib/x.ts", cmp, 3)).toMatchObject({ status: "in", name: "host" });
    const aw = "function host() {\n  const run = async () => await\n    fetchIt()\n  return run\n}";
    expect(functionAt("lib/x.ts", aw, 3)).toMatchObject({ status: "in", name: "run" });
    const noOperand = await mutant(" || NEEDS_OPERAND.has(prev.t)", "");
    expect(noOperand.functionAt("lib/x.ts", aw, 3)).toMatchObject({ status: "in", name: "host" });
  });

  test("round 3: a heritage callee named like a declaration word is still a heritage call", async () => {
    const m = await mutant('if (t.t === "extends") sawExtends = true;', 'if (t.t === "type") break;\n      if (t.t === "extends") sawExtends = true;');
    for (const src of ["class A extends mixins.type(B) {\n  field = 1;\n}", "class A extends type(B) {\n  field = 1;\n}", "class A extends Model.declare(B) {\n  field = 1;\n}"]) {
      expect(functionAt("lib/x.ts", src, 2), src).toMatchObject({ status: "outside" });
    }
    expect(m.functionAt("lib/x.ts", "class A extends type(B) {\n  field = 1;\n}", 2)).toMatchObject({ status: "in", name: "type" });
  });

  test("a ternary branch arrow is anonymous", async () => {
    const m = await mutant('if (t.t === "?") return null;', "");
    const src = "function host(flag) {\n  const h = flag ? noop : (e) => {\n    return e;\n  };\n  return h;\n}";
    expect(functionAt("lib/x.ts", src, 3)).toMatchObject({ status: "in", name: "host" });
    expect(m.functionAt("lib/x.ts", src, 3)).toMatchObject({ status: "in", name: "noop" });
  });

  test("two functions of one name are UNMEASURED", async () => {
    const m = await mutant("if (named.filter(o => o.name === s.name).length > 1) {", "if (false) {");
    const src = "class A {\n  run() {\n    return 1;\n  }\n}\nclass B {\n  run() {\n    return 2;\n  }\n}";
    expect(functionAt("lib/x.ts", src, 3)).toMatchObject({ status: "unmeasured" });
    expect(m.functionAt("lib/x.ts", src, 3)).toMatchObject({ status: "in", name: "run" });
  });

  test("the successor must quote the finding's file:line", async () => {
    const m = await mutant("if (!quotesExactLine(got.body, file, line)) {", "if (false) {");
    const input = base({ issue: () => ({ state: "open", body: "no place here" }) });
    expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "c" });
    expect(m.decideWaiver(input).waive).toBe(true);
  });

  test("a range is no quote: matching any line in it lets a broad range through", async () => {
    const m = await mutant("const m = /^(\\d+)(?![\\d\\-‐-―−…]|\\.\\.)/.exec(", "const m = /^(\\d+)/.exec(");
    const input = base({ issue: () => quoting("lib/x.ts:8–400") });
    expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "c" });
    expect(m.decideWaiver(input).waive).toBe(true);
  });

  test("the PR's own closing issue is no successor", async () => {
    const m = await mutant("if (closing.includes(c.issue)) {", "if (false) {");
    const input = base({ closing: [501] });
    expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "c" });
    expect(m.decideWaiver(input).waive).toBe(true);
  });

  test("an unread pull request is UNMEASURED", async () => {
    const m = await mutant("if (input.closing === null) {", "if (false) {");
    const input = base({ closing: null });
    expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "c" });
    // Without the guard the null list is read as a list: the decision throws instead of refusing.
    expect(() => m.decideWaiver(input)).toThrow();
  });

  test("one issue may not stand for two findings", async () => {
    const m = await mutant("c.line === line && !used.has(c.issue));", "c.line === line);");
    const two: WaiverRound = { sha: "c3", readSha: "m-c3", findings: [finding(7, "third wording"), finding(8, "fourth wording")] };
    const input = base({
      rounds: [round("a1", 6, "first wording"), round("b2", 5, "second wording"), two],
      prComments: [comment("successor #501: lib/x.ts:7\nsuccessor #501: lib/x.ts:8")],
      issue: () => quoting("lib/x.ts:7", "lib/x.ts:8"),
    });
    expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "c" });
    expect(m.decideWaiver(input).waive).toBe(true);
  });
});

describe("the CLI", () => {
  const cli = readFileSync(join(ROOT, "scripts", "ai-review-waiver.ts"), "utf8");
  const run = (script: string, args: string[]) => {
    const r = Bun.spawnSync(["bun", script, ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString() };
  };

  test("refuses with one REFUSE line and exit 1 when its arguments are missing", () => {
    const r = run(join(ROOT, "scripts", "ai-review-waiver.ts"), []);
    expect(r.code).toBe(1);
    expect(r.out.trim().split("\n")).toHaveLength(1);
    expect(r.out).toContain("ai-review-waiver: REFUSE unmeasured:");
  });

  test("every refusal routes through the one exit constant, and a mutant with it at 0 exits 0", () => {
    const anchor = "export const WAIVER_REFUSED = 1;";
    expect(cli.split(anchor).length - 1).toBe(1);
    expect(cli.split("process.exit(").length - 1).toBe(1);
    const dir = mkdtempSync(join(tmpdir(), "ai-review-waiver-mutant-"));
    try {
      // The mutant keeps the real lib by absolute path, so its imports resolve from the scratch folder.
      const mutantCli = cli.replace(anchor, "export const WAIVER_REFUSED = 0;").replaceAll('"../lib/', `"${join(ROOT, "lib")}/`);
      writeFileSync(join(dir, "cli.ts"), mutantCli);
      expect(run(join(dir, "cli.ts"), []).code).toBe(0);
      expect(run(join(ROOT, "scripts", "ai-review-waiver.ts"), []).code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * The CLI on the ruling route (ADR-052; the generated workflow that
 * passes the link is claimed below). The script runs
 * for real against a local REST server it reaches through GITHUB_API_URL, so what it
 * fetches, and from where, is observed and not described.
 */
describe("the CLI on the ruling route", () => {
  const REPO = "hornjason/rungate";
  const LINK = `https://github.com/${REPO}/issues/4316#issuecomment-77`;
  const LEDGER = {
    rounds: ["a1", "b2", "c3"].map((sha, i) => ({
      round: i + 1,
      sha,
      merge: `m-${sha}`,
      identity: "file+text+summary@v1",
      findings: [finding(6, `wording ${i}`)],
    })),
  };
  const ledgerBody = ["<!-- rungate:ai-review-ledger:v1 -->", "```json", JSON.stringify(LEDGER), "```"].join("\n");

  interface Scene {
    waiver?: string;
    ruling?: { status: number; issueNumber?: number; body?: string; noIssueUrl?: boolean };
    seen?: string[];
  }

  async function runCli(scene: Scene): Promise<{ code: number; out: string; seen: string[] }> {
    const seen: string[] = [];
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        seen.push(u.pathname);
        const p = u.pathname;
        if (p === `/repos/${REPO}/issues/9/comments`) {
          return json([
            { id: 1, body: ledgerBody, user: { login: "github-actions[bot]", type: "Bot" }, created_at: "2026-12-09T10:00:00Z", issue_url: "x/9" },
            { id: 2, body: `${AI_REVIEW_WAIVER_MARKER}\n${scene.waiver ?? `successor #501: lib/x.ts:6\nruling: ${LINK}`}`, user: { login: "hornjason", type: "User" }, created_at: "2026-12-09T11:00:00Z", issue_url: "x/9" },
          ]);
        }
        if (p.startsWith(`/repos/${REPO}/contents/`)) return new Response(SOURCE);
        if (p === `/repos/${REPO}/issues/9/events`) {
          return json([{ event: "labeled", label: { name: "ai-review-override" }, actor: { login: "hornjason" }, created_at: "2026-12-09T11:30:00Z" }]);
        }
        if (p === `/repos/${REPO}/issues/comments`) return json([]);
        if (p === `/repos/${REPO}/issues/501`) return json({ state: "open", body: "carries lib/x.ts:6" });
        if (p === `/repos/${REPO}/pulls/9`) return json({ title: "t", body: "Fixes #4316" });
        if (p === `/repos/${REPO}/issues/comments/77`) {
          const r = scene.ruling ?? { status: 200, issueNumber: 4316, body: "ruling: out of scope\nthe finding at lib/x.ts:6 goes to successor #501" };
          if (r.status !== 200) return json({}, r.status);
          if (r.noIssueUrl) return json({ id: 77, body: r.body });
          return json({ id: 77, body: r.body, issue_url: `x/issues/${r.issueNumber}` });
        }
        return json({}, 404);
      },
    });
    try {
      const proc = Bun.spawn(
        ["bun", join(ROOT, "scripts", "ai-review-waiver.ts"), "--repo", REPO, "--pr", "9", "--head-sha", "c3", "--merge-sha", "m-c3"],
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, GITHUB_API_URL: `http://localhost:${server.port}`, GITHUB_TOKEN: "t", GH_TOKEN: "t" } },
      );
      const out = await new Response(proc.stdout).text();
      const code = await proc.exited;
      return { code, out, seen };
    } finally {
      server.stop(true);
    }
  }

  test("waives a repeat on unchanged code when the linked ruling is out of scope on the PR's issue and names the successor", async () => {
    const r = await runCli({});
    expect(r.out).toContain("ai-review-waiver: WAIVE");
    expect(r.out).toContain(LINK);
    expect(r.code).toBe(0);
    expect(r.seen).toContain(`/repos/${REPO}/issues/comments/77`);
  });

  test("with no ruling line in the waiver comment the repeat refuses, and nothing is fetched for a ruling", async () => {
    const r = await runCli({ waiver: "successor #501: lib/x.ts:6" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("links no ruling");
    expect(r.seen).not.toContain(`/repos/${REPO}/issues/comments/77`);
  });

  test("the issue a ruling sits on is read from the comment, not from the link", async () => {
    const r = await runCli({ ruling: { status: 200, issueNumber: 9999, body: "ruling: out of scope\n#501" } });
    expect(r.code).toBe(1);
    expect(r.out).toContain("sits on #9999");
  });

  test("a ruling comment that is not there refuses as missing, and an unreadable one as UNMEASURED", async () => {
    const gone = await runCli({ ruling: { status: 404 } });
    expect(gone.code).toBe(1);
    expect(gone.out).toContain("not a comment on an issue of this repository");
    const down = await runCli({ ruling: { status: 500 } });
    expect(down.code).toBe(1);
    expect(down.out).toContain("UNMEASURED");
  });

  test("a ruling comment that does not say which issue it sits on is UNMEASURED, never a guess", async () => {
    const r = await runCli({ ruling: { status: 200, body: "ruling: out of scope\n#501", noIssueUrl: true } });
    expect(r.code).toBe(1);
    expect(r.out).toContain("UNMEASURED");
  });

  test("a link into another repository refuses without a read of this one's comments", async () => {
    const r = await runCli({ waiver: `successor #501: lib/x.ts:6\nruling: https://github.com/other/repo/issues/4316#issuecomment-77` });
    expect(r.code).toBe(1);
    expect(r.out).toContain("not a comment on an issue of this repository");
    expect(r.seen).not.toContain(`/repos/${REPO}/issues/comments/77`);
  });

  test("a ruling that calls it in scope refuses", async () => {
    const r = await runCli({ ruling: { status: 200, issueNumber: 4316, body: "ruling: in scope\n#501" } });
    expect(r.code).toBe(1);
    expect(r.out).toContain("does not call the finding out of scope");
  });
});

/**
 * The generated workflow (ADR-052 row 3, #4528; the criterion is ticked by #4565) passes the ruling link to the waiver script.
 *
 * The link travels in the newest waiver comment (`ruling: <comment url>`) and the
 * script reads it there, so what the workflow owes is the job that can run it: the
 * CLI call on the blocked route, a token that may read an issue comment, and an
 * annotation that names the route. Read from the committed workflow, and from the
 * emitter that writes it, so the two cannot part.
 */
describe("CRC-N9: the generated workflow and the ruling route (ADR-052 row 3, #4528)", () => {
  const committed = readFileSync(join(ROOT, ".github", "workflows", "ai-review.yml"), "utf8");
  const emitter = closureText();

  test("the waived annotation names the ruling route, in the workflow and in its emitter", () => {
    for (const text of [committed, emitter]) {
      expect(text).toContain("waiver comment links a Decisions ruling ('ruling: <comment url>', CRC-N9)");
    }
  });

  test("the waiver CLI is called with the token that reads an issue comment, and no flag carries a second copy of the link", () => {
    const call = committed.split("\n").find(l => l.includes("ai-review-waiver --repo"));
    expect(call).toBeDefined();
    expect(call).toContain('GITHUB_TOKEN="${AI_REVIEW_WAIVER_TOKEN:-}"');
    expect(committed).toContain("AI_REVIEW_WAIVER_TOKEN: ${{ secrets.GITHUB_TOKEN }}");
    expect(call).not.toMatch(/--ruling/);
    expect(committed).toMatch(/^permissions:\n(?: {2}.*\n)*? {2}issues: read\n/m);
  });

  test("the decision the workflow runs: a linked ruling waives a repeat on unchanged code, and each guard still refuses", () => {
    const url = "https://github.com/hornjason/rungate/issues/4316#issuecomment-77";
    const ruling = { issueNumber: 4316, body: "ruling: out of scope\nthe finding at lib/x.ts:6 goes to successor #501" };
    const rounds = (extra: Record<string, unknown> = {}) =>
      ["a1", "b2", "c3"].map((sha, i) => ({ ...round(sha, 6, `wording ${i}`), findings: [finding(6, `wording ${i}`, extra)] }));
    const run = (o: Partial<WaiverInput> = {}) =>
      decideWaiver(base({ rounds: rounds(), prComments: [comment(`successor #501: lib/x.ts:6\nruling: ${url}`)], issue: n => (n === 501 ? quoting("lib/x.ts:6") : "missing"), ruling: () => ruling, ...o }));
    expect(run().waive).toBe(true);
    expect(run({ ruling: undefined })).toMatchObject({ waive: false, failed: "b" });
    expect(run({ prComments: [comment("successor #501: lib/x.ts:6")] })).toMatchObject({ waive: false, failed: "c" });
    expect(run({ readBlob: () => null })).toMatchObject({ waive: false, failed: "a" });
    expect(run({ rounds: rounds({ severity: "critical" }) })).toMatchObject({ waive: false, failed: "b" });
    expect(run({ rounds: rounds({ defectClass: "secret-exposure" }) })).toMatchObject({ waive: false, failed: "b" });
    const m = (issueNumber: number) => ({ body: AI_REVIEW_WAIVER_MARKER, createdAt: "2026-12-09T01:00:00Z", issueNumber });
    expect(run({ repoMarkerComments: [m(1), m(2)] })).toMatchObject({ waive: false, failed: "e" });
  });
});
