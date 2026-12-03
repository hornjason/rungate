import { describe, expect, test } from "bun:test";

import {
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_OPTIONAL_FINDING_FIELDS,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_VERDICT_KEY,
  buildReviewPrompt,
} from "../lib/scaffold/ai-review-step";
import {
  absentCitedIdentifiers,
  readAiReviewFindings,
  type CitedLines,
} from "../lib/scaffold/ai-review-findings";

/**
 * Covers CRC-B4 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md): the mechanical
 * pre-check, the half of the deciding side that needs no vote. It reads each
 * identifier a finding cites in the cited file at the reviewed head, and
 * records the finding when none of them occurs there and does not demote it:
 * the head alone cannot tell removed code from invented (#3446, rounds 1-2).
 *
 * The fixture is #1614's final round, the case N6 is about: a blocking finding naming
 * `TRIGGER_NAME`, which has 0 occurrences at the head.
 */
const f = AI_REVIEW_FINDING_FIELDS;
const BLOCKING = Object.keys(AI_REVIEW_SEVERITIES).filter(s => AI_REVIEW_SEVERITIES[s])[0];
const FILE = "lib/trigger.ts";

const head: CitedLines = file =>
  file === FILE ? ["export const WORKFLOW_NAME = \"ai-review\";", "export function run() { return WORKFLOW_NAME; }"] : null;

function finding(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    [f.severity]: BLOCKING,
    [f.file]: FILE,
    [f.line]: 1,
    [f.summary]: "the trigger name is compared with a regex",
    [f.failureScenario]: "a name containing a dot matches another workflow",
    ...over,
  };
}
const payload = (fs: Record<string, unknown>[]) =>
  JSON.stringify({ [AI_REVIEW_VERDICT_KEY]: "BLOCK", [AI_REVIEW_FINDINGS_KEY]: fs });

describe("CRC-B4 pre-check: a finding whose cited identifier is absent at the head is recorded, not demoted", () => {
  test("witness: TRIGGER_NAME has 0 occurrences, so the finding is recorded with its evidence, and still blocks (review rounds 1-2)", () => {
    const r = readAiReviewFindings(payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]), undefined as never, null, head);
    expect(r.outcome).toBe("BLOCKED");
    expect(r.blockingReported).toHaveLength(1);
    expect(r.reported).toHaveLength(1);
    expect(r.identifierAbsentReported).toHaveLength(1);
    const said = r.detail.join("\n");
    expect(said).toContain("TRIGGER_NAME");
    expect(said).toContain(FILE);
    expect(said).toContain("0 occurrence");
  });

  test("control: an identifier that is present still blocks", () => {
    const r = readAiReviewFindings(payload([finding({ [f.citedIdentifiers]: ["WORKFLOW_NAME"] })]), undefined as never, null, head);
    expect(r.outcome).toBe("BLOCKED");
    expect(r.blockingReported).toHaveLength(1);
    expect(r.identifierAbsentReported).toEqual([]);
  });

  test("removed, renamed or omitted code cites its absent name by design: it blocks whatever the wording", () => {
    for (const summary of [
      "the export route no longer enforces the admin role check",
      "verifyToken compares nothing against the clock, so expired tokens authenticate",
      "the new route is not wrapped by requireAuth",
      "the diff removes the call to validateToken",
    ]) {
      const r = readAiReviewFindings(
        payload([finding({ [f.summary]: summary, [f.citedIdentifiers]: ["requireRole", "validateToken"] })]),
        undefined as never, null, head,
      );
      expect(r.outcome, summary).toBe("BLOCKED");
      expect(r.blockingReported, summary).toHaveLength(1);
    }
  });

  test("control: a finding that cites no identifier is untouched", () => {
    const r = readAiReviewFindings(payload([finding()]), undefined as never, null, head);
    expect(r.outcome).toBe("BLOCKED");
    expect(r.identifierAbsentReported).toEqual([]);
  });

  test("one present identifier among absent ones keeps the finding blocking: the stage errs toward blocking", () => {
    const r = readAiReviewFindings(
      payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME", "WORKFLOW_NAME"] })]),
      undefined as never,
      null,
      head,
    );
    expect(r.outcome).toBe("BLOCKED");
    expect(r.identifierAbsentReported, "a present name means the finding is not recorded as absent").toEqual([]);
  });

  test("a head the pre-check cannot read leaves the finding blocking and says UNMEASURED", () => {
    for (const unreadable of [null, (_: string) => null] as (CitedLines | null)[]) {
      const r = readAiReviewFindings(
        payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]),
        undefined as never,
        null,
        unreadable,
      );
      expect(r.outcome).toBe("BLOCKED");
      expect(r.identifierAbsentReported).toEqual([]);
      expect(r.detail.join("\n")).toContain("UNMEASURED");
    }
  });

  test("a non-blocking finding is not subject", () => {
    const advisory = Object.keys(AI_REVIEW_SEVERITIES).find(s => !AI_REVIEW_SEVERITIES[s])!;
    const r = readAiReviewFindings(payload([finding({ [f.severity]: advisory, [f.citedIdentifiers]: ["TRIGGER_NAME"] })]), undefined as never, null, head);
    expect(r.identifierAbsentReported).toEqual([]);
  });
});

describe("CRC-B4 pre-check: the decider reads only what it can use", () => {
  test("malformed identifier lists are UNMEASURED, never absent", () => {
    for (const bad of [[], "TRIGGER_NAME", [1], ["ab"], ["a\nb"], ["x1x", "x2x", "x3x", "x4x", "x5x", "x6x"]]) {
      const v = absentCitedIdentifiers(finding({ [f.citedIdentifiers]: bad }), head);
      expect(v.kind, JSON.stringify(bad)).toBe("unmeasured");
    }
  });
});

describe("CRC-B4 pre-check: the contract carries the field", () => {
  test("it is optional and the prompt asks for it", () => {
    expect(AI_REVIEW_OPTIONAL_FINDING_FIELDS).toContain(f.citedIdentifiers);
    expect(buildReviewPrompt()).toContain(f.citedIdentifiers);
  });
});

describe("CRC-B4 pre-check: the scope line counts the reading", () => {
  test("the line names how many findings the pre-check recorded", async () => {
    const { aiReviewScopeLine } = await import("../lib/scaffold/ai-review-findings");
    const r = readAiReviewFindings(payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]), undefined as never, null, head);
    expect(aiReviewScopeLine(r)).toContain("cited identifiers absent at the head: 1, of which absent at the base too and demoted: 0");
  });
});

/**
 * CRC-B4's deciding half (#3546): a finding whose cited identifiers are absent
 * at the reviewed head AND at the base ref is demoted. Two mechanical readings
 * that agree, which is the `VERIFIER_DEMOTE_QUORUM` floor met by readings and
 * not by model votes. The base is read from a ref the branch cannot write, so
 * "this pull request removed it" stays blocking.
 */
const BASE_TEXT = ["export const TRIGGER_NAME = \"ai-review\";", "export const WORKFLOW_NAME = \"ai-review\";"];
const baseWith = (lines: readonly string[] | null): CitedLines => {
  const reader = ((file: string) => head(file)) as CitedLines;
  reader.atBase = file => (file === FILE ? lines : null);
  reader.revisions = { head: "aaaa111", base: "bbbb222" };
  return reader;
};

describe("CRC-B4 deciding half: absent at head and at base demotes", () => {
  test("witness: TRIGGER_NAME is in neither tree, so the finding stops blocking and is named", () => {
    const r = readAiReviewFindings(
      payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]),
      undefined as never,
      null,
      baseWith(["export const WORKFLOW_NAME = \"ai-review\";"]),
    );
    expect(r.blockingReported).toHaveLength(0);
    expect(r.outcome).toBe("CLEAN");
    expect(r.reported).toHaveLength(1);
    expect(r.identifierDemotedReported).toHaveLength(1);
    expect(r.identifierDemotions).toHaveLength(1);
    const d = r.identifierDemotions![0];
    expect(d.file).toBe(FILE);
    expect(d.head).toBe("aaaa111");
    expect(d.base).toBe("bbbb222");
    expect(d.headCounts).toEqual({ TRIGGER_NAME: 0 });
    expect(d.baseCounts).toEqual({ TRIGGER_NAME: 0 });
  });

  test("the name was in the base: this pull request removed it, so the finding still blocks", () => {
    const r = readAiReviewFindings(
      payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]),
      undefined as never,
      null,
      baseWith(BASE_TEXT),
    );
    expect(r.outcome).toBe("BLOCKED");
    expect(r.blockingReported).toHaveLength(1);
    expect(r.identifierDemotedReported).toEqual([]);
  });

  test("a base that could not be read keeps the finding blocking and says UNMEASURED", () => {
    for (const unreadable of [null, undefined]) {
      const reader = ((file: string) => head(file)) as CitedLines;
      if (unreadable === null) reader.atBase = () => null;
      const r = readAiReviewFindings(
        payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]),
        undefined as never,
        null,
        reader,
      );
      expect(r.outcome).toBe("BLOCKED");
      expect(r.identifierDemotedReported).toEqual([]);
      expect(r.detail.join("\n")).toContain("base");
    }
  });

  test("one name present at the base is enough to keep it blocking", () => {
    const r = readAiReviewFindings(
      payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME", "NEVER_EXISTED"] })]),
      undefined as never,
      null,
      baseWith(BASE_TEXT),
    );
    expect(r.outcome).toBe("BLOCKED");
    expect(r.identifierDemotedReported).toEqual([]);
  });

  test("the floor is the jury's demotion floor: two readings, both unanimous", async () => {
    const { IDENTIFIER_DEMOTE_READINGS } = await import("../lib/scaffold/ai-review-findings");
    const { VERIFIER_DEMOTE_QUORUM } = await import("../lib/finding-jury");
    expect(IDENTIFIER_DEMOTE_READINGS).toBe(VERIFIER_DEMOTE_QUORUM);
  });
});

describe("CRC-B4 deciding half: no thread is posted for a demoted finding", () => {
  test("reviewThreadPlan skips it; the same finding with the name at base gets a thread", async () => {
    const { reviewThreadPlan } = await import("../lib/scaffold/ai-review-findings");
    const demoted = readAiReviewFindings(
      payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]),
      undefined as never,
      null,
      baseWith(["x"]),
    );
    expect(reviewThreadPlan(demoted).requests).toHaveLength(0);
    expect(reviewThreadPlan(demoted).unplaced).toHaveLength(0);
    const kept = readAiReviewFindings(
      payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]),
      undefined as never,
      null,
      baseWith(BASE_TEXT),
    );
    expect(reviewThreadPlan(kept).requests).toHaveLength(1);
  });

  test("the poster command hands the reader the same cited lines the adjudicator gets", async () => {
    const src = await Bun.file(new URL("../scripts/ai-review-threads.ts", import.meta.url)).text();
    expect(/readAiReviewFindingsFile\([\s\S]{0,700}?linesOf/.test(src)).toBe(true);
  });
});

describe("CRC-B4 deciding half: the base is read from a ref, not from the checkout", () => {
  test("a name the branch deleted is found at the base ref; a file the branch added has no base", async () => {
    const { baseRefLineReader } = await import("../lib/ai-review-suppression");
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawnSync } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "crc-b4-base-"));
    try {
      const git = (...a: string[]) => {
        const r = spawnSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...a], { encoding: "utf-8" });
        if (r.status !== 0) throw new Error(r.stderr);
        return r.stdout.trim();
      };
      git("init", "-q", "-b", "main");
      mkdirSync(join(dir, "lib"));
      writeFileSync(join(dir, FILE), BASE_TEXT.join("\n"));
      git("add", "-A");
      git("commit", "-qm", "base");
      const baseSha = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/origin/main", baseSha);
      git("checkout", "-qb", "branch");
      writeFileSync(join(dir, FILE), "export const WORKFLOW_NAME = 1;\n");
      writeFileSync(join(dir, "lib/added.ts"), "export const ADDED = 1;\n");
      git("add", "-A");
      git("commit", "-qm", "branch");
      const reader = baseRefLineReader(dir, "main");
      expect(reader.revisions.base).toBe(baseSha);
      expect(reader.revisions.head).toBe(git("rev-parse", "HEAD"));
      expect(reader.linesOf(FILE)!.join("\n")).toContain("TRIGGER_NAME");
      expect(reader.linesOf("lib/added.ts")).toBeNull();
      expect(reader.linesOf("../etc/passwd")).toBeNull();
      expect(baseRefLineReader(dir, "no-such-branch").linesOf(FILE)).toBeNull();
      expect(baseRefLineReader(dir, "").linesOf(FILE)).toBeNull();
      expect(baseRefLineReader(dir, "--upload-pack=x").linesOf(FILE)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("CRC-B4 deciding half: the demotion reaches the ledger at decision time", () => {
  test("the row names the identifier, head, base and counts, and carries two votes at the floor", async () => {
    const { identifierDemotionLedgerRow } = await import("../lib/ai-review-jury");
    const { demotionReading } = await import("../lib/finding-jury");
    const r = readAiReviewFindings(
      payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]),
      undefined as never,
      null,
      baseWith(["x"]),
    );
    const row = identifierDemotionLedgerRow(r.identifierDemotions![0], "2026-12-03T14:00:00.000Z", 0);
    expect(row.identifierDemotion).toEqual({
      file: FILE,
      head: "aaaa111",
      base: "bbbb222",
      headCounts: { TRIGGER_NAME: 0 },
      baseCounts: { TRIGGER_NAME: 0 },
    });
    expect(row.emitted).toBe(false);
    expect(row.disposition).toBe("DROP");
    expect(row.jury!.ballot.map(v => v.real)).toEqual([false, false]);
    expect(demotionReading(row.jury!.ballot, { groupSize: 2 }).demote).toBe(true);
  });

  test("main hands each demotion to the recorder before it returns, and the exit code is clean", async () => {
    const { main } = await import("../lib/scaffold/ai-review-findings");
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "crc-b4-main-"));
    const seen: string[] = [];
    const log = console.log;
    console.log = () => {};
    try {
      const path = join(dir, "findings.json");
      writeFileSync(path, payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]));
      const code = main([path], null, null, baseWith(["x"]), undefined, null, null, null, ds => {
        seen.push(...ds.map(d => d.file));
        return [];
      });
      expect(code).toBe(0);
      expect(seen).toEqual([FILE]);
    } finally {
      console.log = log;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
