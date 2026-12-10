/**
 * ai-review-waiver.test.ts — `ai-review-override` waives a BLOCKED read only
 * on a 3-round shifting-finding loop on one function (#4187).
 *
 * Each refusal case is the waive case with ONE condition broken, so a case
 * that goes red under the wrong fix has nothing else to hide behind. The
 * mutant at the bottom drops the verbatim-repeat check and must turn its
 * case green-where-it-should-be-red.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AI_REVIEW_WAIVER_MARKER,
  citedSuccessors,
  decideWaiver,
  enclosingFunction,
  type WaiverInput,
  type WaiverRound,
} from "../lib/ai-review-waiver";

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

function finding(summary: string, extra: Record<string, unknown> = {}) {
  return { severity: "high", file: "lib/x.ts", line: 7, summary, failure_scenario: "a case", text: "  const b = 2;", ...extra };
}

const round = (sha: string, summary: string, extra: Record<string, unknown> = {}): WaiverRound => ({
  sha,
  readSha: sha,
  findings: [finding(summary, extra)],
});

function base(overrides: Partial<WaiverInput> = {}): WaiverInput {
  return {
    rounds: [round("a1", "first wording"), round("b2", "second wording"), round("c3", "third wording")],
    readBlob: () => SOURCE,
    prComments: [{ body: `${AI_REVIEW_WAIVER_MARKER}\nsuccessor #501`, createdAt: "2026-12-09T11:00:00Z", issueNumber: 9 }],
    repoMarkerComments: [],
    labelEvents: [{ event: "labeled", label: "ai-review-override", actor: "hornjason", createdAt: "2026-12-09T11:30:00Z" }],
    allowList: ["hornjason"],
    issueState: () => "open",
    pr: 9,
    now: NOW,
    ...overrides,
  };
}

describe("decideWaiver (#4187)", () => {
  test("waives: 3 rounds on one function, 3 different findings, an open successor, the owner's label, 0 waivers today", () => {
    const d = decideWaiver(base());
    expect(d.waive).toBe(true);
  });

  test("refuses a verbatim repeat and names condition b", () => {
    const d = decideWaiver(base({ rounds: [round("a1", "same words"), round("b2", "other words"), round("c3", "same words")] }));
    expect(d).toMatchObject({ waive: false, failed: "b" });
    expect((d as { reason: string }).reason).toContain("word for word");
  });

  test("refuses a security finding and names condition b", () => {
    const d = decideWaiver(base({ rounds: [round("a1", "one"), round("b2", "two"), round("c3", "a token is written to the log")] }));
    expect(d).toMatchObject({ waive: false, failed: "b" });
  });

  test("refuses the key-shaped, leak and exposure wordings a security finding also takes (pre-PR review)", () => {
    for (const text of ["a deploy key is logged", "the ssh key is exposed to the job", "the signing key can leak"]) {
      const d = decideWaiver(base({ rounds: [round("a1", "one"), round("b2", "two"), round("c3", text)] }));
      expect(d, text).toMatchObject({ waive: false, failed: "b" });
    }
  });

  test("refuses a code-execution or spoofing wording a security finding also takes (round 2)", () => {
    for (const text of ["Branch name is interpolated into a run: step, giving remote code execution on the runner", "the actor can be spoofed", "an RCE on the runner"]) {
      const d = decideWaiver(base({ rounds: [round("a1", "one"), round("b2", "two"), round("c3", text)] }));
      expect(d, text).toMatchObject({ waive: false, failed: "b" });
    }
  });

  test("refuses a redirect, symlink or outside-the-checkout security wording (round 5)", () => {
    for (const text of ["Open redirect: the next parameter is written to Location unchecked", "a symlink in the checkout is followed", "writes outside the checkout"]) {
      const d = decideWaiver(base({ rounds: [round("a1", "one"), round("b2", "two"), round("c3", text)] }));
      expect(d, text).toMatchObject({ waive: false, failed: "b" });
    }
  });

  test("reads every blob at the commit the reviewer read, never at the head (round 5)", () => {
    const asked: string[] = [];
    const rounds = ["a1", "b2", "c3"].map(sha => ({ ...round(sha, `wording ${sha}`), readSha: `merge-${sha}` }));
    decideWaiver(base({ rounds, readBlob: (sha: string) => (asked.push(sha), SOURCE) }));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every(s => s.startsWith("merge-"))).toBe(true);
  });

  test("a round with no recorded read commit is UNMEASURED, not read at the head", () => {
    const rounds = [round("a1", "one"), round("b2", "two"), { ...round("c3", "three"), readSha: "" }];
    const d = decideWaiver(base({ rounds, readBlob: (sha: string) => (sha === "" ? null : SOURCE) }));
    expect(d).toMatchObject({ waive: false, failed: "a" });
    expect((d as { reason: string }).reason).toContain("UNMEASURED");
  });

  test("refuses rounds on two functions and names condition a", () => {
    const readBlob = (sha: string) => (sha === "b2" ? "function elsewhere() {\n  a;\n  b;\n  c;\n  d;\n  e;\n  f;\n  g;\n}" : SOURCE);
    const d = decideWaiver(base({ readBlob }));
    expect(d).toMatchObject({ waive: false, failed: "a" });
  });

  test("refuses fewer than 3 rounds, and a blob it cannot read, as condition a", () => {
    expect(decideWaiver(base({ rounds: base().rounds.slice(1) }))).toMatchObject({ waive: false, failed: "a" });
    const d = decideWaiver(base({ readBlob: () => null }));
    expect(d).toMatchObject({ waive: false, failed: "a" });
    expect((d as { reason: string }).reason).toContain("UNMEASURED");
  });

  test("refuses no marker comment, too few cited successors, a missing and a closed successor as condition c", () => {
    expect(decideWaiver(base({ prComments: [] }))).toMatchObject({ waive: false, failed: "c" });
    expect(decideWaiver(base({ prComments: [{ body: `${AI_REVIEW_WAIVER_MARKER}\nnothing cited`, createdAt: "2026-12-09T11:00:00Z", issueNumber: 9 }] }))).toMatchObject({ waive: false, failed: "c" });
    expect(decideWaiver(base({ issueState: () => "missing" }))).toMatchObject({ waive: false, failed: "c" });
    const closed = decideWaiver(base({ issueState: () => "closed" }));
    expect(closed).toMatchObject({ waive: false, failed: "c" });
    expect((closed as { reason: string }).reason).toContain("closed");
    expect(decideWaiver(base({ prComments: null }))).toMatchObject({ waive: false, failed: "c" });
  });

  test("a successor is owed per finding still blocking in the last round", () => {
    const two: WaiverRound = { sha: "c3", readSha: "c3", findings: [finding("third wording"), finding("fourth wording", { text: "  const a = 1;", line: 6 })] };
    const d = decideWaiver(base({ rounds: [round("a1", "first wording"), round("b2", "second wording"), two] }));
    expect(d).toMatchObject({ waive: false, failed: "c" });
    const cited = base({
      rounds: [round("a1", "first wording"), round("b2", "second wording"), two],
      prComments: [{ body: `${AI_REVIEW_WAIVER_MARKER}\nsuccessor #501\nsuccessor #502`, createdAt: "2026-12-09T11:00:00Z", issueNumber: 9 }],
    });
    expect(decideWaiver(cited).waive).toBe(true);
  });

  test("refuses a label applied by the bot account, or by nobody the log shows, as condition d", () => {
    const bot = decideWaiver(base({ labelEvents: [{ event: "labeled", label: "ai-review-override", actor: "rungate-bot", createdAt: "2026-12-09T11:30:00Z" }] }));
    expect(bot).toMatchObject({ waive: false, failed: "d" });
    expect(decideWaiver(base({ labelEvents: [] }))).toMatchObject({ waive: false, failed: "d" });
    expect(decideWaiver(base({ labelEvents: null }))).toMatchObject({ waive: false, failed: "d" });
  });

  test("the LAST labeled event decides: an owner label re-applied by the bot is the bot's", () => {
    const events = [
      { event: "labeled", label: "ai-review-override", actor: "hornjason", createdAt: "2026-12-09T10:00:00Z" },
      { event: "unlabeled", label: "ai-review-override", actor: "hornjason", createdAt: "2026-12-09T10:30:00Z" },
      { event: "labeled", label: "ai-review-override", actor: "rungate-bot", createdAt: "2026-12-09T11:00:00Z" },
    ];
    expect(decideWaiver(base({ labelEvents: events }))).toMatchObject({ waive: false, failed: "d" });
  });

  test("refuses a third waiver in 24 hours as condition e, and counts only the window", () => {
    const m = (issueNumber: number, createdAt: string) => ({ body: AI_REVIEW_WAIVER_MARKER, createdAt, issueNumber });
    const third = decideWaiver(base({ repoMarkerComments: [m(1, "2026-12-09T01:00:00Z"), m(2, "2026-12-09T02:00:00Z")] }));
    expect(third).toMatchObject({ waive: false, failed: "e" });
    const second = decideWaiver(base({ repoMarkerComments: [m(1, "2026-12-09T01:00:00Z"), m(2, "2026-12-07T02:00:00Z")] }));
    expect(second.waive).toBe(true);
    expect(decideWaiver(base({ repoMarkerComments: null }))).toMatchObject({ waive: false, failed: "e" });
  });

  test("the first failed condition is the one named", () => {
    const d = decideWaiver(base({ rounds: [round("a1", "same"), round("b2", "same"), round("c3", "same")], prComments: [], labelEvents: [] }));
    expect(d).toMatchObject({ failed: "b" });
  });
});

describe("helpers", () => {
  test("enclosingFunction finds the function a line sits in, and null outside any", () => {
    expect(enclosingFunction(SOURCE, 7)).toBe("buildReviewRunScript");
    expect(enclosingFunction(SOURCE, 2)).toBe("other");
    expect(enclosingFunction("const x = 1;\nconst y = 2;", 2)).toBeNull();
    expect(enclosingFunction(SOURCE, 99)).toBeNull();
    // top-level code after a closed function belongs to no function (round 2)
    expect(enclosingFunction("function alpha() {\n  a;\n}\nconst T = [\n  1,\n];", 5)).toBeNull();
    expect(enclosingFunction("function alpha() {\n  a;\n}\nconst T = [\n  1,\n];", 2)).toBe("alpha");
    expect(enclosingFunction("const f = async (a: number) => {\n  return a;\n}", 2)).toBe("f");
  });

  test("citedSuccessors reads `successor #N` once per issue", () => {
    expect(citedSuccessors("successor #12\nSuccessor: #13\nsuccessor #12")).toEqual([12, 13]);
    expect(citedSuccessors("see #12")).toEqual([]);
  });
});

describe("a mutant that drops the verbatim-repeat check", () => {
  const src = readFileSync(join(import.meta.dir, "..", "lib", "ai-review-waiver.ts"), "utf8");

  test("the check appears once, and without it the repeat case waives", async () => {
    const anchor = "if (earlier !== undefined && earlier !== i) {";
    expect(src.split(anchor).length - 1).toBe(1);
    const mutant = src.replace(anchor, "if (false) {");
    const dir = join(import.meta.dir, "..", "lib");
    const file = join(dir, `.ai-review-waiver-mutant-${process.pid}.ts`);
    const { writeFileSync, rmSync } = await import("node:fs");
    writeFileSync(file, mutant);
    try {
      const m = await import(file);
      const input = base({ rounds: [round("a1", "same words"), round("b2", "other words"), round("c3", "same words")] });
      expect(decideWaiver(input)).toMatchObject({ waive: false, failed: "b" });
      expect(m.decideWaiver(input).waive).toBe(true);
    } finally {
      rmSync(file, { force: true });
    }
  });
});
