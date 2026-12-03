/**
 * #3318, toward CRC-A8 (CODE-REVIEW-CONVERGENCE-SPEC.md): the sink #3276 left
 * open. #3276 made a class that recurs inside one pull request come back as a
 * request. This is the cross-PR half its docblock named as an offline reading
 * over a window of ledgers: a class that appears in three DIFFERENT pull
 * requests' ledgers is promoted by `lib/rule-promotion.ts` and written into an
 * instruction file, in a block the writer owns.
 *
 * What it does NOT do, and the tests below say so: it collects no ledgers (the
 * caller hands them in) and nothing runs it on a schedule; CRC-A8 is ticked
 * from one by-hand run's block (test/review-repeats-landed.test.ts, #3400).
 *
 * What separates pass from fail: the same findings promote or do not depending
 * only on how many DISTINCT pull requests carry the class (RS-1, RS-2). A mutant
 * counting findings instead of pull requests reds RS-2; a threshold of 1 reds
 * RS-2 and RS-3; pooling classes reds RS-3; an unreadable ledger read as empty
 * reds RS-6 and RS-8.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { AI_REVIEW_LEDGER_COMMENT_MARKER } from "../lib/ai-review-rounds";
import { findingRecurrence } from "../lib/finding-recurrence";
import {
  CROSS_PR_THRESHOLD,
  REVIEW_REPEAT_BEGIN,
  REVIEW_REPEAT_END,
  applyReviewRepeatBlock,
  crossPrRepeats,
  readLedgerComment,
  renderReviewRepeatBlock,
  type LedgerReading,
} from "../lib/review-repeat-sink";
import { promoteCandidates } from "../lib/rule-promotion";

const CLASS = "fail-open-catch";
const DATE = "2026-12-01T12:00:00Z";

const comment = (json: string) => `${AI_REVIEW_LEDGER_COMMENT_MARKER}\n## findings\n\n\`\`\`json\n${json}\n\`\`\`\n`;

function ledgerText(rounds: Array<Array<{ defectClass: string | null; summary: string }> | null>): string {
  return comment(JSON.stringify({ rounds: rounds.map((findings, i) => ({ round: i + 1, findings })) }));
}

function reading(pr: string, rounds: Array<Array<{ defectClass: string | null; summary: string }> | null>): LedgerReading {
  const r = readLedgerComment(pr, ledgerText(rounds));
  if (r.status === "UNMEASURED") throw new Error(`fixture unreadable: ${r.reason}`);
  return r;
}

const one = (defectClass: string | null, summary = "s") => [{ defectClass, summary }];

describe("#3318: a class that recurs across pull requests is written into an instruction file", () => {
  test("RS-1: the same class in three distinct pull requests is one promoted candidate naming each", () => {
    expect(CROSS_PR_THRESHOLD).toBe(3);
    const r = crossPrRepeats([reading("101", [one(CLASS, "a")]), reading("102", [one(CLASS, "b")]), reading("103", [one(CLASS, "c")])], { date: DATE });
    expect(r).toHaveLength(1);
    expect(r[0]!.defectClass).toBe(CLASS);
    expect(r[0]!.prs).toEqual(["101", "102", "103"]);
    expect(r[0]!.rule).toContain(CLASS);
    expect(r[0]!.rule).toContain("#101");
    expect(r[0]!.rule).toContain("#103");
    expect(promoteCandidates([r[0]!.candidate], { budget: 16 }).promoted).toHaveLength(1);
  });

  test("RS-2: many findings in one pull request, plus one other, is two pull requests, not a recurrence", () => {
    const many = reading("101", [one(CLASS), one(CLASS), one(CLASS), one(CLASS)]);
    expect(crossPrRepeats([many, reading("102", [one(CLASS)])], { date: DATE })).toEqual([]);
  });

  test("RS-3: classes are counted apart, and a finding with no class is counted nowhere", () => {
    const a = [reading("1", [one("a-class")]), reading("2", [one("a-class")]), reading("3", [one("b-class")])];
    expect(crossPrRepeats(a, { date: DATE })).toEqual([]);
    const none = [reading("1", [one(null)]), reading("2", [one(null)]), reading("3", [one(null)])];
    expect(crossPrRepeats(none, { date: DATE })).toEqual([]);
  });

  test("RS-4: a class's cross-PR candidate and its within-PR candidate share one hash, so they never stack", () => {
    const [cross] = crossPrRepeats([reading("1", [one(CLASS)]), reading("2", [one(CLASS)]), reading("3", [one(CLASS)])], { date: DATE });
    const [within] = findingRecurrence(
      [1, 2, 3].map(i => ({ defectClass: CLASS, summary: `i${i}` })),
      [{ defectClass: CLASS, summary: "x" }],
      { date: DATE },
    );
    expect(cross!.candidate.hash).toBe(within!.candidate.hash);
    expect(cross!.candidate.evidence?.kind).toBe("review-repeat");
  });

  test("RS-5: the block is written once, replaced rather than stacked, and the rest of the file is kept", () => {
    const rs = crossPrRepeats([reading("1", [one(CLASS, "x")]), reading("2", [one(CLASS, "y")]), reading("3", [one(CLASS, "z")])], { date: DATE });
    const block = renderReviewRepeatBlock(rs.map(r => r.candidate));
    expect(block.startsWith(REVIEW_REPEAT_BEGIN)).toBe(true);
    expect(block.trimEnd().endsWith(REVIEW_REPEAT_END)).toBe(true);
    expect(block).toContain(CLASS);

    const original = "# Rules\n\n- keep me\n";
    const once = applyReviewRepeatBlock(original, block);
    expect(once).toContain("- keep me");
    expect(once.split(REVIEW_REPEAT_BEGIN)).toHaveLength(2);
    expect(applyReviewRepeatBlock(once, block)).toBe(once);

    const second = renderReviewRepeatBlock([...rs.map(r => r.candidate), { ...rs[0]!.candidate, rule: "Fix at the source: other.", hash: "deadbeef" }]);
    const twice = applyReviewRepeatBlock(once, second);
    expect(twice.split(REVIEW_REPEAT_BEGIN)).toHaveLength(2);
    expect(twice).toContain("other.");
    expect(twice).toContain("- keep me");
  });

  test("RS-6: an unreadable ledger is UNMEASURED and named; a readable one with no findings is MEASURED and empty", () => {
    const bad = ["not json", "", comment("not json"), comment("{}"), comment('{"rounds": 7}'), comment("null"), comment('{"rounds":[{"findings":"x"}]}'), comment('{"rounds":[7]}'), `${AI_REVIEW_LEDGER_COMMENT_MARKER}\nno fence`];
    for (const text of bad) {
      const r = readLedgerComment("9", text);
      expect(r.status, text).toBe("UNMEASURED");
      expect(r.status === "UNMEASURED" ? r.reason : "", text).toMatch(/\S/);
    }
    expect(readLedgerComment("9", ledgerText([])).status).toBe("MEASURED");
  });

  test("RS-6b: the shapes real ledgers have are read — a round nobody read (findings null) is skipped, and the pre-#1405 bare array is read", () => {
    const withUnread = readLedgerComment("9", ledgerText([null, one(CLASS, "kept")]));
    expect(withUnread.status).toBe("MEASURED");
    expect(withUnread.status === "MEASURED" ? withUnread.findings.map(f => f.summary) : []).toEqual(["kept"]);
    const bare = readLedgerComment("9", comment(JSON.stringify([{ round: 1, findings: one(CLASS, "old") }])));
    expect(bare.status).toBe("MEASURED");
    expect(bare.status === "MEASURED" ? bare.findings.map(f => f.defectClass) : []).toEqual([CLASS]);
  });

  test("RS-11: a non-object finding is UNMEASURED; skipped unread rounds are named in notes", () => {
    const bad = readLedgerComment("9", comment(JSON.stringify({ rounds: [{ round: 1, findings: [null] }] })));
    expect(bad.status).toBe("UNMEASURED");
    const r = readLedgerComment("9", ledgerText([null, one(CLASS)]));
    expect(r.status === "MEASURED" ? r.notes.join(" ") : "").toContain("1 round(s)");
  });

  test("RS-7: a block with no end marker is refused, not extended", () => {
    const broken = `# Rules\n${REVIEW_REPEAT_BEGIN}\n- half\n`;
    expect(() => applyReviewRepeatBlock(broken, renderReviewRepeatBlock([]))).toThrow(/end marker|END/i);
  });
});

describe("#3318: the command", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "review-repeat-sink-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function run(args: string[]): { code: number; out: string } {
    const p = Bun.spawnSync(["bun", join(import.meta.dir, "..", "scripts", "promote-review-repeats.ts"), ...args], {
      env: { ...process.env, NO_COLOR: "1" },
    });
    return { code: p.exitCode ?? -1, out: new TextDecoder().decode(p.stdout) + new TextDecoder().decode(p.stderr) };
  }

  function ledgerFile(name: string, text: string): string {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  }

  test("RS-8: three ledgers carrying a class are written into the target only with --write; an unreadable one refuses and writes nothing", () => {
    const target = join(dir, "AGENTS.md");
    writeFileSync(target, "# Rules\n\n- keep me\n");
    const good = ["pr-1.md", "pr-2.md", "pr-3.md"].map((n, i) => ledgerFile(n, ledgerText([one(CLASS, `s${i}`)])));

    const dry = run(["--into", target, "--date", DATE, ...good]);
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).toContain(CLASS);
    expect(readFileSync(target, "utf-8")).toBe("# Rules\n\n- keep me\n");

    const bad = ledgerFile("pr-4.md", "not json");
    const refused = run(["--into", target, "--date", DATE, "--write", ...good, bad]);
    expect(refused.code, refused.out).not.toBe(0);
    expect(refused.out).toContain("UNMEASURED");
    expect(readFileSync(target, "utf-8")).toBe("# Rules\n\n- keep me\n");

    const wrote = run(["--into", target, "--date", DATE, "--write", ...good]);
    expect(wrote.code, wrote.out).toBe(0);
    const after = readFileSync(target, "utf-8");
    expect(after).toContain("- keep me");
    expect(after).toContain(CLASS);
    expect(after).toContain(REVIEW_REPEAT_BEGIN);

    // Running again changes nothing: one class is one entry.
    expect(run(["--into", target, "--date", DATE, "--write", ...good]).code).toBe(0);
    expect(readFileSync(target, "utf-8")).toBe(after);
  });

  test("RS-12: a --write that would erase an earlier window's rule is refused unless --replace; the block never exceeds what one window promotes", () => {
    const target = join(dir, "AGENTS-merge.md");
    writeFileSync(target, "# Rules\n");
    const mk = (cls: string, tag: string, unread = false) => ["1", "2", "3"].map((n, i) => ledgerFile(`pr-${tag}${n}.md`, ledgerText(unread && i === 0 ? [null, one(cls, "s")] : [one(cls, "s")])));
    expect(run(["--into", target, "--date", DATE, "--write", ...mk("old-class", "a")]).code).toBe(0);
    const first = readFileSync(target, "utf-8");
    const refused = run(["--into", target, "--date", DATE, "--write", ...mk("new-class", "b")]);
    expect(refused.code, refused.out).toBe(2);
    expect(refused.out).toContain("old-class");
    expect(readFileSync(target, "utf-8")).toBe(first);
    expect(run(["--into", target, "--date", DATE, "--write", "--replace", ...mk("new-class", "c", true)]).code).toBe(0);
    const after = readFileSync(target, "utf-8");
    expect(after).toContain("new-class");
    expect(after).not.toContain("old-class");
    expect(after).toContain("not counted: pull request c1");
    expect(after.split(REVIEW_REPEAT_BEGIN)).toHaveLength(2);
  });

  test("RS-14: a class vetoed in reference/rejected-constraints.md beside --into is not promoted", () => {
    const proj = join(dir, "vetoproj");
    mkdirSync(join(proj, "reference"), { recursive: true });
    const target = join(proj, "AGENTS.md");
    writeFileSync(target, "# R\n");
    const files = ["1", "2", "3"].map(n => ledgerFile(`pr-v${n}.md`, ledgerText([one("vetoed-class", "s")])));
    const cand = crossPrRepeats(files.map((f, i) => reading(`v${i}`, [one("vetoed-class", "s")])), { date: DATE })[0]!.candidate;
    writeFileSync(join(proj, "reference", "rejected-constraints.md"), `| ${cand.hash} | vetoed |\n`);
    expect(run(["--into", target, "--date", DATE, "--write", ...files]).code).toBe(2);
    expect(readFileSync(target, "utf-8")).toBe("# R\n");
  });

  test("RS-9: --write with no ledger, or with no --into, is refused rather than writing an empty block", () => {
    const target = join(dir, "other.md");
    writeFileSync(target, "x\n");
    expect(run(["--into", target, "--write"]).code).not.toBe(0);
    expect(run(["--write", ledgerFile("pr-x.md", ledgerText([]))]).code).not.toBe(0);
    expect(readFileSync(target, "utf-8")).toBe("x\n");
  });

  test("RS-10: a window where nothing qualifies, a file named twice, a flag with no value and a missing target are each refused, and the target is untouched", () => {
    const target = join(dir, "kept.md");
    writeFileSync(target, `# R\n${REVIEW_REPEAT_BEGIN}\n- earlier\n${REVIEW_REPEAT_END}\n`);
    const before = readFileSync(target, "utf-8");
    const lone = ledgerFile("pr-20.md", ledgerText([one(CLASS)]));
    const nothing = run(["--into", target, "--date", DATE, "--write", lone]);
    expect(nothing.code, nothing.out).not.toBe(0);
    expect(nothing.out).toMatch(/threshold/);

    const a = ledgerFile("pr-30.md", ledgerText([one(CLASS)]));
    const twin = ledgerFile("ledger-30.txt", ledgerText([one(CLASS)]));
    const dup = run(["--into", target, "--date", DATE, "--write", a, twin]);
    expect(dup.code, dup.out).not.toBe(0);
    expect(dup.out).toMatch(/two ledger files name pull request 30/);

    expect(run(["--into", "--write", a]).code).not.toBe(0);
    const missing = run(["--into", join(dir, "absent.md"), "--date", DATE, "--write", ...["41", "42", "43"].map(n => ledgerFile(`pr-${n}.md`, ledgerText([one(CLASS)])))]);
    expect(missing.code, missing.out).toBe(2);
    expect(missing.out).toMatch(/cannot read --into/);
    expect(readFileSync(target, "utf-8")).toBe(before);
  });
});
