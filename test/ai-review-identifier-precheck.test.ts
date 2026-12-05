import { afterAll, describe, expect, test } from "bun:test";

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

  test("without a base reader, removed, renamed or omitted code cites its absent name by design: it blocks whatever the wording", () => {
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

  test("#3567: existenceClaim is optional, the prompt asks for it, and says never to set it for missing code", () => {
    expect(AI_REVIEW_OPTIONAL_FINDING_FIELDS).toContain(f.existenceClaim);
    const prompt = buildReviewPrompt();
    expect(prompt).toContain(f.existenceClaim);
    expect(prompt).toContain("does not exist");
    expect(prompt).toContain("should have been added");
  });
});

describe("CRC-B4 pre-check: the scope line counts the reading", () => {
  test("the line names how many findings the pre-check recorded", async () => {
    const { aiReviewScopeLine } = await import("../lib/scaffold/ai-review-findings");
    const r = readAiReviewFindings(payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]), undefined as never, null, head);
    expect(aiReviewScopeLine(r)).toContain("cited identifiers absent at the head: 1, of which marked an existence claim, absent at the base too and demoted: 0");
  });
});

/**
 * CRC-B4's deciding half (#3546): a finding whose cited identifiers are absent
 * at the reviewed head AND at the base ref is recorded, and still blocks (#3567: nothing
 * is demoted until a verifier ballot decides). Two mechanical readings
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
  test("witness: TRIGGER_NAME is in neither tree, so the finding is ledgered as a would-be demotion and STILL blocks", () => {
    const r = readAiReviewFindings(
      payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]),
      undefined as never,
      null,
      baseWith(["export const WORKFLOW_NAME = \"ai-review\";"]),
    );
    expect(r.blockingReported).toHaveLength(1);
    expect(r.outcome).toBe("BLOCKED");
    expect(r.reported).toHaveLength(1);
    expect(r.identifierDemotedReported).toEqual([]);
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

describe("CRC-B4 deciding half: a would-be demotion still gets its thread", () => {
  test("reviewThreadPlan posts a thread whether or not the name is at base", async () => {
    const { reviewThreadPlan } = await import("../lib/scaffold/ai-review-findings");
    const demoted = readAiReviewFindings(
      payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] })]),
      undefined as never,
      null,
      baseWith(["x"]),
    );
    expect(reviewThreadPlan(demoted).requests).toHaveLength(1);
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
        // late-env-ok: git reads no CLAUDE_CODE_SESSION_ID, and its config comes entirely from the -c flags below.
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
    const prior = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = "crc-b4-test-session";
    let row: ReturnType<typeof identifierDemotionLedgerRow>;
    try {
      row = identifierDemotionLedgerRow(r.identifierDemotions![0], "2026-12-03T14:00:00.000Z", 0);
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = prior;
    }
    expect(row.identifierDemotion).toEqual({
      file: FILE,
      head: "aaaa111",
      base: "bbbb222",
      headCounts: { TRIGGER_NAME: 0 },
      baseCounts: { TRIGGER_NAME: 0 },
      existenceClaim: false,
      demoted: false,
      verifier: null, // no verifier group was asked: the finding is not marked
    });
    expect(row.withheldBy).toBeNull(); // it reached a reader
    expect(row.key).toContain("/d0");
    expect(row.emitted).toBe(true);
    expect(row.disposition).toBe("COMMENT"); // the finding still blocks, so no DROP
    expect(row.jury!.ballot.map(v => v.real)).toEqual([false, false]);
    expect(demotionReading(row.jury!.ballot, { groupSize: 2 }).demote).toBe(true);
  });

  test("main hands each would-be demotion to the recorder before it returns, and the finding still blocks", async () => {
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
      expect(code).not.toBe(0); // the finding still blocks
      expect(seen).toEqual([FILE]);
    } finally {
      console.log = log;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("CRC-B4 deciding half: what the base and head readers refuse", () => {
  const mk = async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawnSync } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "crc-b4-refs-"));
    const git = (...a: string[]) => {
      // late-env-ok: git reads no CLAUDE_CODE_SESSION_ID, and its config comes entirely from the -c flags below.
      const r = spawnSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...a], { encoding: "utf-8" });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    return { dir, git, mkdirSync, writeFileSync, symlinkSync, join };
  };

  test("a symlink at the base is not a file: its target's name is not the file's text", async () => {
    const { baseRefLineReader } = await import("../lib/ai-review-suppression");
    const { rmSync } = await import("node:fs");
    const { dir, git, mkdirSync, writeFileSync, symlinkSync, join } = await mk();
    try {
      git("init", "-q", "-b", "main");
      mkdirSync(join(dir, "lib"));
      writeFileSync(join(dir, "lib/b.ts"), "export const legacyFoo = 1;\n");
      symlinkSync("b.ts", join(dir, "lib/a.ts"));
      git("add", "-A");
      git("commit", "-qm", "base");
      git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
      const reader = baseRefLineReader(dir, "main");
      expect(reader.linesOf("lib/b.ts")!.join("\n")).toContain("legacyFoo");
      expect(reader.linesOf("lib/a.ts")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("the head is read from the commit, so a rewrite of the working tree changes nothing; the base is the merge's first parent", async () => {
    const { baseRefLineReader } = await import("../lib/ai-review-suppression");
    const { rmSync } = await import("node:fs");
    const { dir, git, mkdirSync, writeFileSync, join } = await mk();
    try {
      git("init", "-q", "-b", "main");
      mkdirSync(join(dir, "lib"));
      writeFileSync(join(dir, FILE), "export const TRIGGER_NAME = 1;\n");
      git("add", "-A");
      git("commit", "-qm", "base");
      const built = git("rev-parse", "HEAD");
      git("checkout", "-qb", "feature");
      writeFileSync(join(dir, FILE), "export const OTHER = 1;\n");
      git("commit", "-qam", "feature");
      // the merge ref GitHub builds: first parent the base, second the pull request
      git("checkout", "-q", "main");
      git("merge", "-q", "--no-ff", "-m", "merge ref", "feature");
      // the base branch moves on AFTER the merge was built, and also drops the name
      git("checkout", "-qb", "moved", built);
      writeFileSync(join(dir, FILE), "export const MOVED = 1;\n");
      git("commit", "-qam", "moved");
      git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
      git("checkout", "-q", "main");
      const reader = baseRefLineReader(dir, "main");
      writeFileSync(join(dir, FILE), "export const TRIGGER_NAME = 'written after the commit';\n");
      expect(reader.revisions.base).toBe(built);
      expect(reader.linesOf(FILE)!.join("\n")).toContain("TRIGGER_NAME");
      expect(reader.headLinesOf(FILE)!.join("\n")).not.toContain("TRIGGER_NAME");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("productionSuppression binds the base reader from GITHUB_BASE_REF and from nothing else", async () => {
    const { productionSuppression } = await import("../lib/ai-review-suppression");
    const { rmSync } = await import("node:fs");
    const { dir, git, mkdirSync, writeFileSync, join } = await mk();
    try {
      git("init", "-q", "-b", "main");
      mkdirSync(join(dir, "lib"));
      writeFileSync(join(dir, FILE), "export const TRIGGER_NAME = 1;\n");
      git("add", "-A");
      git("commit", "-qm", "base");
      git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
      const named = productionSuppression(undefined, dir, { GITHUB_BASE_REF: "main" }).linesOf;
      expect(named.atBase!(FILE)!.join("\n")).toContain("TRIGGER_NAME");
      expect(named.revisions!.base).toBe(git("rev-parse", "HEAD"));
      const none = productionSuppression(undefined, dir, {}).linesOf;
      expect(none.atBase!(FILE)).toBeNull();
      expect(none.revisions!.base).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("CRC-B4 deciding half: an UNMEASURED round records no demotion", () => {
  test("a demotable finding beside an unreadable one reaches no ledger row", () => {
    const r = readAiReviewFindings(
      payload([finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"] }), "not a finding object" as never]),
      undefined as never,
      null,
      baseWith(["x"]),
    );
    expect(r.outcome).toBe("UNMEASURED");
    expect(r.identifierDemotions).toEqual([]);
    expect(r.identifierDemotedReported).toEqual([]);
  });
});

/**
 * CRC-B4 (#3567), CRC-N6 route B: demotion needs BOTH the reviewer's mark and
 * the two mechanical readings. Head and base text alone cannot tell an invented
 * name from a missing check (`requireAdmin` that should have been added), so the
 * mark is the only thing that separates them, and a finding without it keeps
 * blocking whatever it cites.
 */
describe("CRC-B4 (#3567, re-scoped): the existenceClaim mark is recorded and demotes nothing", () => {
  const claim = (over: Record<string, unknown> = {}) =>
    finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"], [f.existenceClaim]: true, [f.summary]: "TRIGGER_NAME does not exist in this file", ...over });
  const read = (fs: Record<string, unknown>[], reader: CitedLines = baseWith(["x"])) =>
    readAiReviewFindings(payload(fs), undefined as never, null, reader);

  test("witness: marked true, absent at head and base, summary says it does not exist: still BLOCKS, mark ledgered", () => {
    const r = read([claim()]);
    expect(r.outcome).toBe("BLOCKED");
    expect(r.blockingReported).toHaveLength(1);
    expect(r.identifierDemotedReported).toEqual([]);
    expect(r.identifierDemotions).toHaveLength(1);
    expect(r.identifierDemotions![0].existenceClaim).toBe(true);
  });

  test("a marked missing-check finding, in any wording, blocks", () => {
    for (const summary of [
      "the handler never calls requireAdmin",
      "There is no such guard in the workflow",
      "No retry: the withRetry wrapper does not exist, so uploads are never retried",
    ]) {
      const r = read([claim({ [f.summary]: summary })]);
      expect(r.outcome).toBe("BLOCKED");
      expect(r.identifierDemotedReported).toEqual([]);
    }
  });

  test("only the literal true is recorded as the mark", () => {
    for (const mark of ["true", 1, false, null, "yes"]) {
      const r = read([claim({ [f.existenceClaim]: mark })]);
      expect(r.outcome).toBe("BLOCKED");
      expect(r.identifierDemotions![0].existenceClaim).toBe(false);
    }
  });

  test("an UNMEASURED round hands the ledger nothing, even a reading taken on the way", () => {
    const noVerdict = JSON.stringify({ [AI_REVIEW_FINDINGS_KEY]: [claim()] });
    const r = readAiReviewFindings(noVerdict, undefined as never, null, baseWith(["x"]));
    expect(r.outcome).toBe("UNMEASURED");
    expect(r.identifierDemotions).toEqual([]);
  });

  test("a marked finding opens a thread", async () => {
    const { reviewThreadPlan } = await import("../lib/scaffold/ai-review-findings");
    expect(reviewThreadPlan(read([claim()])).requests).toHaveLength(1);
  });

  test("the scope line counts zero demoted", async () => {
    const { aiReviewScopeLine } = await import("../lib/scaffold/ai-review-findings");
    expect(aiReviewScopeLine(read([claim()]))).toContain("absent at the base too and demoted: 0");
  });

  test("the ledger row records the mark and demoted: false", async () => {
    const { identifierDemotionLedgerRow } = await import("../lib/ai-review-jury");
    const row = identifierDemotionLedgerRow(read([claim()]).identifierDemotions![0], "2026-12-03T14:00:00.000Z", 0);
    expect(row.identifierDemotion).toMatchObject({ existenceClaim: true, demoted: false, headCounts: { TRIGGER_NAME: 0 }, baseCounts: { TRIGGER_NAME: 0 } });
  });
});

/**
 * CRC-B4's deciding half (#3717): a MARKED existence claim whose identifiers are
 * absent at head and base is demoted only when the verifier group, one ballot
 * file per verifier, voted it not real unanimously over a complete group.
 * Covers CRC-B4 (does not complete it: nothing here reads a live ledger row).
 */
describe("CRC-B4 verifier-ballot demotion (#3717)", () => {
  const SUMMARY = "TRIGGER_NAME does not exist in this file";
  const claim = (over: Record<string, unknown> = {}) =>
    finding({ [f.citedIdentifiers]: ["TRIGGER_NAME"], [f.existenceClaim]: true, [f.summary]: SUMMARY, ...over });

  /** One directory per verifier, one file per directory; `reals[i]` is verifier i's vote on the finding. */
  const ballots = async (entries: Array<[Record<string, unknown>, boolean[]]>, size?: number): Promise<string> => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { AI_REVIEW_BALLOT_BASENAME, AI_REVIEW_BALLOT_KEY } = await import("../lib/scaffold/ai-review-step");
    const dir = mkdtempSync(join(tmpdir(), "crc-b4-ballot-"));
    created.push(dir);
    const n = size ?? Math.max(...entries.map(([, reals]) => reals.length));
    for (let i = 0; i < n; i++) {
      const own = join(dir, `verifier-${i}`);
      mkdirSync(own, { recursive: true });
      writeFileSync(
        join(own, AI_REVIEW_BALLOT_BASENAME),
        JSON.stringify({
          [AI_REVIEW_BALLOT_KEY]: entries
            .filter(([, reals]) => i < reals.length)
            .map(([fnd, reals]) => ({
              file: fnd[f.file],
              summary: fnd[f.summary],
              votes: [{ verifier: `verifier-${i}`, real: reals[i], reason: reals[i] ? "reproduced it" : "the symbol was never in this file" }],
            })),
        }),
      );
    }
    return dir;
  };
  const created: string[] = [];
  afterAll(async () => {
    const { rmSync } = await import("node:fs");
    for (const d of created) rmSync(d, { recursive: true, force: true });
  });

  const readWith = async (fs: Record<string, unknown>[], dir: string, reader: CitedLines = baseWith(["x"])) => {
    const { verifierDemotionGate } = await import("../lib/ai-review-jury");
    return readAiReviewFindings(payload(fs), undefined as never, null, reader, undefined, verifierDemotionGate(dir));
  };
  const NOT_REAL = [false, false, false];

  test("witness: all three verifiers vote it not real, so it is demoted: no thread, not blocking, not BLOCKED", async () => {
    const { reviewThreadPlan } = await import("../lib/scaffold/ai-review-findings");
    const c = claim();
    const r = await readWith([c], await ballots([[c, NOT_REAL]]));
    expect(r.identifierDemotedReported).toHaveLength(1);
    expect(r.blockingReported).toEqual([]);
    expect(r.outcome).not.toBe("BLOCKED");
    expect(reviewThreadPlan(r).requests).toEqual([]);
    expect(r.identifierDemotions![0].demoted).toBe(true);
  });

  test("the ledger row carries every verifier's vote and a DROP withheld by NO_QUORUM", async () => {
    const { identifierDemotionLedgerRow } = await import("../lib/ai-review-jury");
    const c = claim();
    const r = await readWith([c], await ballots([[c, NOT_REAL]]));
    const row = identifierDemotionLedgerRow(r.identifierDemotions![0], "2026-12-05T10:00:00.000Z", 0);
    expect(row.identifierDemotion).toMatchObject({ existenceClaim: true, demoted: true, verifier: { demote: true, refusal: null } });
    expect(row.emitted).toBe(false);
    expect(row.disposition).toBe("DROP");
    expect(row.withheldBy).toBe("NO_QUORUM");
    expect(row.jury!.ballot.map(v => v.verifier)).toEqual(["verifier-0", "verifier-1", "verifier-2"]);
    expect(row.jury!.ballot.map(v => v.real)).toEqual([false, false, false]);
    expect(row.jury!.disagreed).toBe(false);
  });

  test("two not real and one real keeps it blocking, and the ledger records that the verifiers disagreed", async () => {
    const { identifierDemotionLedgerRow } = await import("../lib/ai-review-jury");
    const c = claim();
    const r = await readWith([c], await ballots([[c, [false, false, true]]]));
    expect(r.identifierDemotedReported).toEqual([]);
    expect(r.outcome).toBe("BLOCKED");
    expect(r.blockingReported).toHaveLength(1);
    const row = identifierDemotionLedgerRow(r.identifierDemotions![0], "2026-12-05T10:00:00.000Z", 0);
    expect(row.identifierDemotion).toMatchObject({ demoted: false, verifier: { demote: false, refusal: "KEPT" } });
    expect(row.emitted).toBe(true);
  });

  test("a short group (two of three) blocks, naming UNMEASURED", async () => {
    const c = claim();
    const r = await readWith([c], await ballots([[c, [false, false]]], 3));
    expect(r.identifierDemotedReported).toEqual([]);
    expect(r.outcome).toBe("BLOCKED");
    expect(r.identifierDemotions![0].verifier!.refusal).toBe("UNMEASURED");
  });

  test("the same unanimous votes on a finding NOT marked as an existence claim still block", async () => {
    const c = claim({ [f.existenceClaim]: false });
    const r = await readWith([c], await ballots([[c, NOT_REAL]]));
    expect(r.identifierDemotedReported).toEqual([]);
    expect(r.outcome).toBe("BLOCKED");
  });

  test("an empty or missing ballot directory blocks with a named UNMEASURED refusal", async () => {
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const missing = await readWith([claim()], join(tmpdir(), "crc-b4-no-such-ballot-dir"));
    expect(missing.outcome).toBe("BLOCKED");
    expect(missing.identifierDemotions![0].verifier!.refusal).toBe("UNMEASURED");
    const empty = await readWith([claim()], await ballots([], 0));
    expect(empty.outcome).toBe("BLOCKED");
    expect(empty.identifierDemotions![0].verifier!.refusal).toBe("UNMEASURED");
  });

  test("an identifier present at the base blocks whatever the verifiers said", async () => {
    const c = claim();
    const r = await readWith([c], await ballots([[c, NOT_REAL]]), baseWith(["export const TRIGGER_NAME = 1;"]));
    expect(r.identifierDemotedReported).toEqual([]);
    expect(r.outcome).toBe("BLOCKED");
  });

  test("two findings sharing file and summary both block: a ballot under that key names neither", async () => {
    const a = claim();
    const b = claim({ [f.line]: 2 });
    const r = await readWith([a, b], await ballots([[a, NOT_REAL]]));
    expect(r.identifierDemotedReported).toEqual([]);
    expect(r.blockingReported).toHaveLength(2);
  });

  test("a voted-down claim beside an unvoted one demotes only the one the group voted down", async () => {
    const a = claim();
    const b = claim({ [f.summary]: "OTHER_NAME does not exist here", [f.citedIdentifiers]: ["OTHER_NAME"] });
    const r = await readWith([a, b], await ballots([[a, NOT_REAL]]));
    expect(r.identifierDemotedReported).toHaveLength(1);
    expect(r.blockingReported).toHaveLength(1);
    expect(r.outcome).toBe("BLOCKED");
  });

  test("a gate that throws is a refusal: the finding blocks", () => {
    const r = readAiReviewFindings(payload([claim()]), undefined as never, null, baseWith(["x"]), undefined, () => {
      throw new Error("boom");
    });
    expect(r.outcome).toBe("BLOCKED");
    expect(r.identifierDemotedReported).toEqual([]);
  });

  test("an always-demote gate would demote a split group; the real gate holds it", async () => {
    const c = claim();
    const r = readAiReviewFindings(payload([c]), undefined as never, null, baseWith(["x"]), undefined, () => ({
      demote: true,
      reason: "mutant",
      refusal: null,
      reading: null,
    }));
    expect(r.identifierDemotedReported).toHaveLength(1);
    const real = await readWith([c], await ballots([[c, [false, false, true]]]));
    expect(real.identifierDemotedReported).toEqual([]); // the real gate is the one holding the split group
  });

  test("main exits 0 for a demoted finding and non-zero when the group split", async () => {
    const { main } = await import("../lib/scaffold/ai-review-findings");
    const { verifierDemotionGate } = await import("../lib/ai-review-jury");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "crc-b4-main-ballot-"));
    created.push(dir);
    const c = claim();
    const path = join(dir, "findings.json");
    writeFileSync(path, payload([c]));
    const log = console.log;
    const said: string[] = [];
    console.log = (...a: unknown[]) => void said.push(a.join(" "));
    try {
      const run = async (reals: boolean[]) =>
        main([path], null, null, baseWith(["x"]), undefined, null, null, null, null, verifierDemotionGate(await ballots([[c, reals]])));
      expect(await run(NOT_REAL)).toBe(0);
      expect(said.join("\n")).toContain("ai-review findings outcome: CLEAN");
      said.length = 0;
      expect(await run([false, false, true])).not.toBe(0);
      // the exit code is not specific to the mechanism: the blocking finding's own message is
      expect(said.join("\n")).toContain("ai-review findings outcome: BLOCKED");
    } finally {
      console.log = log;
    }
  });
});
