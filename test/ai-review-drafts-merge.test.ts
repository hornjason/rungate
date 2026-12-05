/**
 * The union of an AI review round's drafts (#2648, ADR-025 decision 2).
 *
 * Serves CRC-B11 without completing it: the merge ships here as a command so
 * a release carries it, and the workflow that runs three reviewers and calls
 * it is a separate change. These cases hold the merge's own promises — every
 * finding any draft raised survives, only an exact duplicate is dropped, and
 * a draft that did not parse is named rather than skipped.
 *
 * What was broken to prove it: keying on the file alone collapses two
 * different findings in one file, which the second case catches; dropping
 * the `seen` check keeps duplicates, which the first catches; treating an
 * unreadable draft as empty hides it, which the third catches; keeping the
 * first of two duplicates whatever its severity drops a blocking finding
 * behind an advisory one, which the severity cases catch.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findingIdentity,
  mergeDrafts,
  mergeReport,
  nearDuplicate,
  roundRepresentative,
  RUNS_RAISED_KEY,
  RUNS_TOTAL_KEY,
  severityStrictness,
} from "../lib/ai-review-drafts";
import { aiReviewSuppressionGate, priorHoldsFile } from "../lib/ai-review-suppression";
import { carryKey } from "../lib/ai-review-rounds";
import {
  advisoryKey,
  AI_REVIEW_BLOCK_VERDICT,
  readAiReviewFindings,
  readReviewRound,
  severityBlocks,
  summaryReading,
  threadBody,
} from "../lib/scaffold/ai-review-findings";
import {
  blocksAfterDemotion,
  readAiReviewFindingsFile,
  reviewThreadRequests,
  scopeMeasured,
  type AiReviewLineCountReading,
} from "../lib/scaffold/ai-review-findings";
import { main, MERGE_DRAFTS_REFUSED_EXIT } from "../scripts/ai-review-merge-drafts";

const finding = (file: string, summary: string, severity = "high", line = 1) => ({
  severity,
  file,
  line,
  summary,
  failure_scenario: "given x, y happens",
});
const draft = (findings: unknown[], verdict = "BLOCK") => JSON.stringify({ verdict, findings, review_summary: `${findings.length} finding(s)` });

describe("#2648: the drafts merge into their union", () => {
  test("a finding two runs raised identically is kept once; one only a single run raised is kept", () => {
    const a = finding("lib/a.ts", "Null check is missing");
    const m = mergeDrafts([
      { path: "d1", text: draft([a]) },
      { path: "d2", text: draft([{ ...a, summary: "  null CHECK is   missing " }]) },
      { path: "d3", text: draft([finding("lib/b.ts", "Off by one")]) },
    ]);
    const kept = (m.payload!.findings as { file: string }[]).map(f => f.file);
    expect(kept).toEqual(["lib/a.ts", "lib/b.ts"]);
    expect(m.duplicates).toBe(1);
  });

  test("a duplicate one run called advisory and another blocking is kept at the blocking severity", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/a.ts", "Null check is missing", "low")]) },
      { path: "d2", text: draft([finding("lib/a.ts", "Null check is missing", "high")]) },
      { path: "d3", text: draft([finding("lib/a.ts", "Null check is missing", "medium")]) },
    ]);
    expect((m.payload!.findings as { severity: string }[]).map(f => f.severity)).toEqual(["high"]);
    expect(m.duplicates).toBe(2);
  });

  // PR #2656 round 1: an undeclared severity reads the round UNMEASURED,
  // which is weaker than a block and stronger than a pass. So it ranks below
  // every blocking severity and above every advisory one.
  test("a blocking severity outranks one the table does not declare, so the round still blocks", () => {
    for (const order of [["critical", "Critical"], ["Critical", "critical"]]) {
      const m = mergeDrafts(order.map((sev, i) => ({ path: `d${i}`, text: draft([finding("lib/a.ts", "One", sev)]) })));
      expect((m.payload!.findings as { severity: string }[]).map(f => f.severity)).toEqual(["critical"]);
    }
  });

  test("a severity the table does not declare outranks an advisory one, so the adjudicator refuses it by name", () => {
    for (const order of [["low", "urgent"], ["urgent", "low"]]) {
      const m = mergeDrafts(order.map((sev, i) => ({ path: `d${i}`, text: draft([finding("lib/a.ts", "One", sev)]) })));
      expect((m.payload!.findings as { severity: string }[]).map(f => f.severity)).toEqual(["urgent"]);
    }
  });

  test("the stricter duplicate takes the first one's place, so the order is unchanged", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/a.ts", "One", "low"), finding("lib/b.ts", "Two")]) },
      { path: "d2", text: draft([finding("lib/a.ts", "One", "critical")]) },
    ]);
    expect((m.payload!.findings as { file: string; severity: string }[]).map(f => `${f.file}:${f.severity}`)).toEqual([
      "lib/a.ts:critical",
      "lib/b.ts:high",
    ]);
  });

  test("two different findings in one file both survive — a file is not an identity", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/a.ts", "Null check is missing")]) },
      { path: "d2", text: draft([finding("lib/a.ts", "Error is swallowed")]) },
    ]);
    expect((m.payload!.findings as unknown[]).length).toBe(2);
    expect(m.duplicates).toBe(0);
  });

  test("an absent and an unreadable draft are named, and the union is taken over the rest", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/a.ts", "Null check is missing")]) },
      { path: "d2", text: null },
      { path: "d3", text: "{not json" },
    ]);
    expect(m.drafts.map(d => d.status)).toEqual(["parsed", "absent", "unreadable"]);
    const report = mergeReport(m);
    expect(report[0]).toStartWith("drafts: 1 of 3 parsed");
    expect(report.join("\n")).toContain("draft d2: ABSENT");
    expect(report.join("\n")).toContain("draft d3: UNREADABLE");
  });

  // PR #2656 round 7: a round that planned three runs and heard from fewer
  // may establish a block, never a pass. One silent run already reads
  // UNMEASURED today; three runs must not turn two silent ones into a pass.
  test("a partial round with nothing that blocks writes no payload, and says why", () => {
    for (const listed of [[], [finding("lib/a.ts", "One", "low")]]) {
      const m = mergeDrafts([
        { path: "d1", text: draft(listed, "PASS") },
        { path: "d2", text: null },
        { path: "d3", text: "{not json" },
      ]);
      expect(m.payload).toBeNull();
      expect(mergeReport(m)[0]).toContain("no payload written");
      expect(mergeReport(m)[0]).toContain("1 of 3 drafts parsed and none of them blocks");
    }
  });

  test("a partial round with a blocking finding still writes the union, so the block stands", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/a.ts", "One", "low")], "PASS") },
      { path: "d2", text: draft([finding("lib/b.ts", "Two", "critical")]) },
      { path: "d3", text: null },
    ]);
    expect((m.payload!.findings as { file: string }[]).map(x => x.file)).toEqual(["lib/a.ts", "lib/b.ts"]);
  });

  test("a full round that blocks nothing writes its payload — every planned run was heard", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([], "PASS") },
      { path: "d2", text: draft([finding("lib/a.ts", "One", "low")], "PASS") },
    ]);
    expect(m.payload).not.toBeNull();
    expect(m.payload!.verdict).toBe("PASS");
  });

  test("no draft parsed: no payload, so the job's no-payload routes decide the round", () => {
    const m = mergeDrafts([{ path: "d1", text: null }, { path: "d2", text: "[]" }]);
    expect(m.payload).toBeNull();
    expect(mergeReport(m)[0]).toContain("no payload written");
  });

  test("the union's summary opens with its own count, so the summary reading stays clean", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/a.ts", "One")]) },
      { path: "d2", text: draft([finding("lib/b.ts", "Two")]) },
    ]);
    const text = m.payload!.review_summary as string;
    expect(summaryReading({ text, listed: (m.payload!.findings as unknown[]).length }).kind).toBe("OPENS_WITH_COUNT");
  });

  test("the strictest verdict word any draft carried is kept", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([], "PASS") },
      { path: "d2", text: draft([finding("lib/a.ts", "One")], "BLOCK") },
    ]);
    expect(m.payload!.verdict).toBe("BLOCK");
  });

  test("one draft merges to that draft's findings unchanged and in order", () => {
    const list = [finding("lib/a.ts", "One"), finding("lib/b.ts", "Two"), finding("lib/c.ts", "Three")];
    const m = mergeDrafts([{ path: "d1", text: draft(list) }]);
    expect(m.payload!.findings).toEqual(list);
  });
});

// PR #2656 round 3, re-scoped under rule 5: rounds 1 to 3 each found a
// defect in a rule that lived in a different line, so "same finding" and
// "stricter" are now one function each, and these cases read them as tables.
describe("#2648: one identity, one ranking", () => {
  const f = (file: string, line: unknown, summary: string) => ({ file, line, summary, severity: "high" });

  test("the identity is file, line and normalised summary — each row says whether two findings are one", () => {
    const rows: [string, Record<string, unknown>, Record<string, unknown>, boolean][] = [
      ["same everything", f("lib/a.ts", 10, "Token logged"), f("lib/a.ts", 10, "Token logged"), true],
      ["summary differs only in case and spacing", f("lib/a.ts", 10, "Token logged"), f("lib/a.ts", 10, "  token   LOGGED "), true],
      ["severity differs", f("lib/a.ts", 10, "Token logged"), { ...f("lib/a.ts", 10, "Token logged"), severity: "low" }, true],
      ["line differs", f("lib/a.ts", 10, "Token logged"), f("lib/a.ts", 200, "Token logged"), false],
      ["file differs", f("lib/a.ts", 10, "Token logged"), f("lib/b.ts", 10, "Token logged"), false],
      // PR #2662: a path is compared as written; two files differing only by
      // case are two files on a case-sensitive checkout.
      ["file differs only by case", f("lib/Parser.ts", 10, "Token logged"), f("lib/parser.ts", 10, "Token logged"), false],
      ["file differs only by surrounding space", f("lib/a.ts", 10, "Token logged"), f(" lib/a.ts ", 10, "Token logged"), true],
      ["summary differs", f("lib/a.ts", 10, "Token logged"), f("lib/a.ts", 10, "Error swallowed"), false],
      ["line absent on one", f("lib/a.ts", 10, "Token logged"), f("lib/a.ts", undefined, "Token logged"), false],
      ["line as a string and a number", f("lib/a.ts", 10, "Token logged"), f("lib/a.ts", "10", "Token logged"), false],
    ];
    for (const [name, a, b, same] of rows) {
      expect(findingIdentity(a) === findingIdentity(b), name).toBe(same);
    }
  });

  // PR #2656 round 5: the identity compares the normalised TEXT. Keyed on
  // advisoryKey, a 32-bit hash, two different findings that collide were one,
  // and the second was dropped with no line naming it. This pair was found by
  // brute force and collides today; the first assertion proves it still does.
  test("two summaries whose 32-bit advisoryKey collides are two identities, and they are not merged: only identical wording is", () => {
    const a = f("lib/a.ts", 10, "token logged 4978");
    const b = f("lib/a.ts", 10, "token logged 374420");
    expect(advisoryKey(a), "the fixture no longer collides, so this case witnesses nothing").toBe(advisoryKey(b));
    expect(findingIdentity(a)).not.toBe(findingIdentity(b));
    const m = mergeDrafts([
      { path: "d1", text: draft([{ ...a, failure_scenario: "x" }]) },
      { path: "d2", text: draft([{ ...b, failure_scenario: "x" }]) },
    ]);
    // #3586: the near-duplicate rule merges identical wording one line apart and nothing else.
    expect((m.payload!.findings as unknown[]).length).toBe(2);
    expect(m.near).toBe(0);
  });

  test("the ranking is one order, strictest first: blocking, then undeclared, then advisory", () => {
    const strictestFirst: unknown[] = ["critical", "high", "Critical", "medium", "low", "info"];
    const ranks = strictestFirst.map(sev => severityStrictness({ severity: sev }));
    for (let i = 1; i < ranks.length; i++) {
      expect(ranks[i - 1], `${String(strictestFirst[i - 1])} before ${String(strictestFirst[i])}`).toBeLessThan(ranks[i]);
    }
    // Every undeclared spelling, and no severity at all, is one rank — the
    // names every object inherits too, which a plain property read of the
    // severity table returns as functions rather than undefined (round 4).
    for (const sev of ["urgent", "", 3, null, undefined, "constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      expect(severityStrictness({ severity: sev }), String(sev)).toBe(severityStrictness({ severity: "Critical" }));
    }
  });
});

describe("#2648: the union keeps every occurrence any one run reported", () => {
  test("two defects one run raised with the same words on different lines are both kept", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/a.ts", "Token logged", "critical", 10), finding("lib/a.ts", "Token logged", "critical", 200)]) },
    ]);
    expect((m.payload!.findings as { line: number }[]).map(x => x.line)).toEqual([10, 200]);
    expect(m.duplicates).toBe(0);
  });

  test("the same words on different lines from different runs are both kept", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/a.ts", "Token logged", "critical", 10)]) },
      { path: "d2", text: draft([finding("lib/a.ts", "Token logged", "critical", 200)]) },
    ]);
    expect((m.payload!.findings as { line: number }[]).map(x => x.line)).toEqual([10, 200]);
    expect(m.duplicates).toBe(0);
  });

  test("a finding one run listed twice and another once is kept twice — the most any one run reported", () => {
    const x = finding("lib/a.ts", "Token logged", "critical", 10);
    const m = mergeDrafts([
      { path: "d1", text: draft([x, x]) },
      { path: "d2", text: draft([x]) },
      { path: "d3", text: draft([x, x]) },
    ]);
    expect((m.payload!.findings as unknown[]).length).toBe(2);
    expect(m.duplicates).toBe(3);
  });
});

// PR #2656 round 6: every defect rounds 1 to 5 found was one rule of the
// merge answered wrongly for an input no row had written. So the merge's
// whole contract is asserted here over generated drafts, not row by row:
// the union holds each identity as many times as the most any one draft
// listed it, its n-th copy is the strictest n-th copy any draft gave, it
// holds nothing no draft listed, and one draft merges to itself.
describe("#2648: the merge's contract, over generated drafts", () => {
  // A seeded generator, so a failure names a draft that reproduces.
  const prng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  // Small pools, so collisions — the cases the rules are about — are common.
  const FILES = ["lib/a.ts", "lib/b.ts"];
  const LINES = [1, 2];
  const SUMMARIES = ["Token logged", "  token LOGGED ", "Error swallowed"];
  const SEVERITIES = ["critical", "high", "medium", "low", "info", "urgent", "constructor"];
  const genDraft = (r: () => number) =>
    Array.from({ length: Math.floor(r() * 6) }, () => ({
      severity: pick(r, SEVERITIES),
      file: pick(r, FILES),
      line: pick(r, LINES),
      summary: pick(r, SUMMARIES),
      failure_scenario: `scenario ${Math.floor(r() * 1000)}`,
    }));
  const occurrences = (list: Record<string, unknown>[]) => {
    const by = new Map<string, Record<string, unknown>[]>();
    for (const x of list) by.set(findingIdentity(x), [...(by.get(findingIdentity(x)) ?? []), x]);
    return by;
  };

  test("400 generated rounds keep every rule of the union", () => {
    let collisions = 0;
    let withheld = 0;
    let failedClean = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const r = prng(seed);
      const planned = 1 + Math.floor(r() * 3);
      const all = Array.from({ length: planned }, () => (r() < 0.2 ? null : genDraft(r)));
      const drafts = all.filter((d): d is ReturnType<typeof genDraft> => d !== null);
      const m = mergeDrafts(all.map((d, i) => ({ path: `d${i}`, text: d === null ? null : draft(d) })));
      const at = `seed ${seed}`;
      const blocksSomewhere = drafts.flat().some(x => severityBlocks(x.severity) === true);
      const outcomes = ["success", "failure", "cancelled", "skipped"];
      const runs = all.map((_, i) => ({ outcome: pick(r, outcomes), execution: `/x/e${i}.json` }));
      const rep = roundRepresentative(m, runs);
      const firstHeard = all.findIndex(d => d !== null);
      const firstSilent = all.findIndex(d => d === null);
      const firstFailed = runs.findIndex(x => x.outcome !== "success");
      if (m.payload !== null && !blocksSomewhere && firstFailed !== -1) {
        // #2678: a pass is never measured from a run whose step failed.
        failedClean++;
        expect(rep, `${at}: a written payload that blocks nothing is reported by the first run whose step did not succeed`).toEqual({ run: firstFailed, ...runs[firstFailed] });
      } else if (m.payload !== null) {
        expect(rep, `${at}: a written payload is reported by the first run heard, as a success`).toEqual({ run: firstHeard, outcome: "success", execution: runs[firstHeard].execution });
      } else {
        const gap = firstSilent === -1 ? 0 : firstSilent;
        expect(rep, `${at}: a withheld payload is reported by the first run not heard`).toEqual({ run: gap, ...runs[gap] });
      }
      if (drafts.length === 0 || (drafts.length < planned && !blocksSomewhere)) {
        expect(m.payload, `${at}: ${drafts.length} of ${planned} heard and nothing blocks — no payload`).toBeNull();
        withheld += drafts.length > 0 ? 1 : 0;
        continue;
      }
      // #3586: the merge stamps how many runs raised each finding; the union rules below read the findings without it.
      const merged = (m.payload!.findings as Record<string, unknown>[]).map(x => {
        const { [RUNS_RAISED_KEY]: _r, [RUNS_TOTAL_KEY]: _t, ...rest } = x;
        return rest;
      });

      if (drafts.length === 1 && planned === 1) expect(merged, `${at}: one draft merges to itself`).toEqual(drafts[0]);

      const inputs = new Set(drafts.flat().map(x => JSON.stringify(x)));
      for (const x of merged) expect(inputs.has(JSON.stringify(x)), `${at}: a merged finding no draft listed`).toBe(true);

      const mergedBy = occurrences(merged);
      const perDraft = drafts.map(occurrences);
      const keys = new Set(perDraft.flatMap(d => [...d.keys()]));
      expect(new Set(mergedBy.keys()), `${at}: the identities kept are the identities listed`).toEqual(keys);
      for (const k of keys) {
        const most = Math.max(...perDraft.map(d => d.get(k)?.length ?? 0));
        const kept = mergedBy.get(k) ?? [];
        expect(kept.length, `${at}: ${k} kept as often as the most any draft listed it`).toBe(most);
        if (perDraft.filter(d => d.has(k)).length > 1) collisions++;
        for (let n = 0; n < most; n++) {
          const strictest = Math.min(
            ...perDraft.filter(d => (d.get(k)?.length ?? 0) > n).map(d => severityStrictness(d.get(k)![n])),
          );
          expect(severityStrictness(kept[n]), `${at}: copy ${n} of ${k} is the strictest any draft gave`).toBe(strictest);
        }
      }
      // The blocking findings are what decide a round, so say it directly too.
      const blockingIn = new Set(drafts.flat().filter(x => severityBlocks(x.severity) === true).map(findingIdentity));
      const blockingOut = new Set(merged.filter(x => severityBlocks(x.severity) === true).map(findingIdentity));
      expect(blockingOut, `${at}: every identity some run blocked on still blocks`).toEqual(blockingIn);
    }
    expect(collisions, "the generator produced no cross-draft duplicates, so the strictness rule was never exercised").toBeGreaterThan(100);
    expect(withheld, "no generated round was partial and blocked nothing, so the partial rule was never exercised").toBeGreaterThan(5);
    expect(failedClean, "no generated round wrote a payload that blocks nothing beside a failed step, so #2678's rule was never exercised").toBeGreaterThan(5);
  });
});

// #2661: the steps after the review read ONE action outcome and ONE
// execution file. Which run supplies them is decided here, once: a written
// payload is reported by the first run whose draft parsed, as a success; a
// withheld one by the first run whose draft did not, with its own outcome —
// so a partial round is reported by the run that made it partial.
describe("#2661: the run a round reports", () => {
  const runs = [
    { outcome: "success", execution: "/x/execution-1.json" },
    { outcome: "failure", execution: "" },
    { outcome: "success", execution: "/x/execution-3.json" },
  ];
  const pass = draft([], "PASS");
  const block = draft([finding("lib/a.ts", "One", "critical")]);

  test("each row names the run and the outcome the round reports", () => {
    const rows: [string, (string | null)[], { run: number; outcome: string; execution: string }][] = [
      ["every draft parsed, nothing blocks, run 2's step failed: run 2, as its failure (#2678)", [pass, pass, pass], { run: 1, outcome: "failure", execution: "" }],
      ["every draft parsed and one blocks, run 2's step failed: the first, as a success", [block, pass, pass], { run: 0, outcome: "success", execution: "/x/execution-1.json" }],
      ["run 1 silent, the rest block: the first parsed run, run 2's slot", [null, block, pass], { run: 1, outcome: "success", execution: "" }],
      ["partial and nothing blocks: the first run that did not parse", [pass, null, pass], { run: 1, outcome: "failure", execution: "" }],
      ["partial and nothing blocks, run 1 the gap", [null, pass, pass], { run: 0, outcome: "success", execution: "/x/execution-1.json" }],
      ["no draft parsed: run 1, as today", [null, null, null], { run: 0, outcome: "success", execution: "/x/execution-1.json" }],
      ["unreadable counts as not parsed", [pass, pass, "{nope"], { run: 2, outcome: "success", execution: "/x/execution-3.json" }],
    ];
    for (const [name, texts, want] of rows) {
      const m = mergeDrafts(texts.map((text, i) => ({ path: `d${i}`, text })));
      expect(roundRepresentative(m, runs), name).toEqual(want);
    }
  });

  // #2678. With one run, a failed action step is UNMEASURED even when a
  // findings file exists; the merge must not loosen that. A payload that
  // blocks nothing is a pass only when every run's step succeeded. A block
  // stands as it would alone, whatever another run's step said.
  test("#2678: a written payload that blocks nothing is a success only when every run's step succeeded", () => {
    const merged = (texts: (string | null)[]) => mergeDrafts(texts.map((text, i) => ({ path: `d${i}`, text })));
    const succeeded = runs.map(r => ({ ...r, outcome: "success" }));
    const failing = runs.map(r => ({ ...r, outcome: "failure" }));
    const clean = merged([pass, pass, pass]);
    expect(roundRepresentative(clean, succeeded)).toEqual({ run: 0, outcome: "success", execution: "/x/execution-1.json" });
    expect(roundRepresentative(clean, failing)).toEqual({ run: 0, outcome: "failure", execution: "/x/execution-1.json" });
    for (const outcome of ["failure", "cancelled", "skipped"]) {
      const third = succeeded.map((r, i) => (i === 2 ? { ...r, outcome } : r));
      expect(roundRepresentative(clean, third), `run 3 ${outcome}`).toEqual({ run: 2, outcome, execution: "/x/execution-3.json" });
    }
    expect(roundRepresentative(merged([pass, block, pass]), failing).outcome, "a block was withheld because another run failed").toBe("success");
  });

  test("a withheld payload is never reported as a success it did not earn", () => {
    const failing = runs.map(r => ({ ...r, outcome: "failure" }));
    const withheld = mergeDrafts([pass, null, pass].map((text, i) => ({ path: `d${i}`, text })));
    expect(roundRepresentative(withheld, failing).outcome).toBe("failure");
  });

  test("a run list that does not match the drafts is refused, not guessed", () => {
    const m = mergeDrafts([pass, pass].map((text, i) => ({ path: `d${i}`, text })));
    expect(() => roundRepresentative(m, runs)).toThrow(/2 drafts and 3 runs/);
  });
});

describe("#2648: rungate ai-review-merge-drafts", () => {
  const SCRIPT = join(import.meta.dir, "..", "scripts", "ai-review-merge-drafts.ts");
  const run = (args: string[]) => spawnSync("bun", [SCRIPT, ...args], { encoding: "utf-8" });

  test("writes the union to --out and prints the counts", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-merge-drafts-"));
    try {
      writeFileSync(join(dir, "d1.json"), draft([finding("lib/a.ts", "One")]));
      writeFileSync(join(dir, "d2.json"), draft([finding("lib/a.ts", "One"), finding("lib/b.ts", "Two")]));
      const out = join(dir, "payload.json");
      const r = run(["--out", out, join(dir, "d1.json"), join(dir, "d2.json"), join(dir, "d3.json")]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("drafts: 2 of 3 parsed; 2 finding(s) kept, 1 duplicate(s) removed");
      expect(r.stdout).toContain("ABSENT");
      expect((JSON.parse(readFileSync(out, "utf-8")).findings as unknown[]).length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a draft path that exists but cannot be read is named UNREADABLE, and the union is taken over the rest", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-merge-drafts-"));
    try {
      writeFileSync(join(dir, "d1.json"), draft([finding("lib/a.ts", "One")]));
      mkdirSync(join(dir, "d2.json"));
      const out = join(dir, "payload.json");
      const r = run(["--out", out, join(dir, "d1.json"), join(dir, "d2.json")]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("drafts: 1 of 2 parsed");
      expect(r.stdout).toMatch(/d2\.json: UNREADABLE — could not be read/);
      expect((JSON.parse(readFileSync(out, "utf-8")).findings as unknown[]).length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // PR #2656 round 2: existsSync answers false when stat fails, so a draft in
  // a directory nobody can search read as ABSENT — "that run wrote no
  // payload" about a file that run did write. Only ENOENT is absent.
  test("a draft in a directory that cannot be searched is UNREADABLE, not ABSENT", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-merge-drafts-"));
    const locked = join(dir, "locked");
    try {
      writeFileSync(join(dir, "d1.json"), draft([finding("lib/a.ts", "One")]));
      mkdirSync(locked);
      writeFileSync(join(locked, "d2.json"), draft([finding("lib/b.ts", "Two")]));
      chmodSync(locked, 0o000);
      const r = run(["--out", join(dir, "payload.json"), join(dir, "d1.json"), join(locked, "d2.json")]);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/d2\.json: UNREADABLE — could not be read/);
      expect(r.stdout).not.toContain("ABSENT");
    } finally {
      chmodSync(locked, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a partial round that blocks nothing: exits 0 and writes no payload", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-merge-drafts-"));
    try {
      writeFileSync(join(dir, "d1.json"), draft([], "PASS"));
      const out = join(dir, "payload.json");
      const r = run(["--out", out, join(dir, "d1.json"), join(dir, "d2.json"), join(dir, "d3.json")]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("1 of 3 drafts parsed and none of them blocks");
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no draft parsed: exits 0 and writes no payload", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-merge-drafts-"));
    try {
      const out = join(dir, "payload.json");
      const r = run(["--out", out, join(dir, "missing.json")]);
      expect(r.status).toBe(0);
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // PR #2656 round 8: a payload that should have been written and was not
  // would read as no payload, and a block that stands would read UNMEASURED.
  // So an unwritable --out refuses, by name, through the one constant.
  test("a payload it cannot write refuses through the same constant, naming the path", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-merge-drafts-"));
    try {
      writeFileSync(join(dir, "d1.json"), draft([finding("lib/a.ts", "One", "critical")]));
      const out = join(dir, "missing-dir", "payload.json");
      const r = run(["--out", out, join(dir, "d1.json")]);
      expect(r.status).toBe(MERGE_DRAFTS_REFUSED_EXIT);
      expect(r.stderr).toContain(`could not write the payload to ${out}`);
      expect(r.stderr, "an uncaught throw, not a refusal").not.toMatch(/^\s+at /m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the usage names every planned path, written or not, as the plan", () => {
    expect(run([]).stderr).toContain("every planned draft path, written or not");
  });

  test("#2661: --outcome, --execution and --github-output append the run the round reports", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-merge-drafts-"));
    try {
      writeFileSync(join(dir, "d1.json"), draft([], "PASS"));
      const gh = join(dir, "github-output");
      writeFileSync(gh, "earlier=kept\n");
      const r = run([
        "--out", join(dir, "payload.json"),
        "--outcome", "success", "--outcome", "failure", "--outcome", "success",
        "--execution", join(dir, "e1.json"), "--execution", "", "--execution", join(dir, "e3.json"),
        "--github-output", gh,
        join(dir, "d1.json"), join(dir, "d2.json"), join(dir, "d3.json"),
      ]);
      expect(r.status).toBe(0);
      expect(readFileSync(gh, "utf-8")).toBe("earlier=kept\noutcome=failure\nexecution_file=\n");
      expect(r.stdout).toContain("reports run 2: outcome failure");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2661: each malformed run list refuses through the one constant, and writes no output", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-merge-drafts-"));
    try {
      writeFileSync(join(dir, "d1.json"), draft([], "PASS"));
      const gh = join(dir, "github-output");
      const base = ["--out", join(dir, "payload.json")];
      const d = [join(dir, "d1.json"), join(dir, "d2.json")];
      const cases: [string, string[]][] = [
        ["fewer outcomes than drafts", [...base, "--outcome", "success", "--execution", "a", "--execution", "b", "--github-output", gh, ...d]],
        ["an outcome GitHub does not report", [...base, "--outcome", "success", "--outcome", "maybe", "--execution", "a", "--execution", "b", "--github-output", gh, ...d]],
        ["a newline in an execution path", [...base, "--outcome", "success", "--outcome", "success", "--execution", "a\nexecution_file=evil", "--execution", "b", "--github-output", gh, ...d]],
        ["outcomes with no output file", [...base, "--outcome", "success", "--outcome", "success", "--execution", "a", "--execution", "b", ...d]],
        ["an output file with no outcomes", [...base, "--github-output", gh, ...d]],
      ];
      for (const [name, args] of cases) {
        const r = run(args);
        expect(r.status, name).toBe(MERGE_DRAFTS_REFUSED_EXIT);
        expect(existsSync(gh), `${name}: wrote the output anyway`).toBe(false);
      }
      const unwritable = run([...base, "--outcome", "success", "--outcome", "success", "--execution", "a", "--execution", "b",
        "--github-output", join(dir, "missing-dir", "out"), ...d]);
      expect(unwritable.status, "an output file it cannot append to").toBe(MERGE_DRAFTS_REFUSED_EXIT);
      expect(unwritable.stderr).toContain("could not append the round's run to");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a call it cannot read refuses through its one exit constant", () => {
    expect(run([]).status).toBe(MERGE_DRAFTS_REFUSED_EXIT);
    expect(run(["--out", "x.json"]).status).toBe(MERGE_DRAFTS_REFUSED_EXIT);
    const source = readFileSync(SCRIPT, "utf-8");
    expect(source.split("MERGE_DRAFTS_REFUSED_EXIT = ").length - 1, "the constant is declared more than once").toBe(1);
    expect(source, "a write that can throw out of main").not.toMatch(/^\s*if \(merged\.payload !== null\) writeFileSync/m);
    expect(source, "a refusal inlines its own literal").not.toMatch(/return [1-9];|process\.exit\([1-9]\)/);
  });
});

// covers CRC-B11 (CODE-REVIEW-CONVERGENCE-SPEC.md): near-duplicates merge; the single-run demotion is a successor (#3586 split).
// #3586 (CRC-B11, CRC-N4). The summaries below are the real ones: PR3466's round 2
// (the review comments of 2026-12-03 00:52Z, lines as posted) and PR3501's
// readsLiveBoard threads. The first sentence of each, nothing else changed.
const R2 = [
  { line: 553, severity: "high", summary: "A pull request whose file list is cut at 100 is recorded as a stderr note, so its files past the hundredth are never held and a candidate can be seated on one of them." },
  { line: 606, severity: "medium", summary: "Board items from every repository on the project are looked up by issue number in the `--repo` repository alone, so a candidate or incumbent from another repository takes the files of an unrelated same-numbered issue and its real holders are never read." },
  { line: 1, severity: "low", summary: "selectReady keeps `claims = null` as a default, so any future caller that omits the argument fills the lane without the file check, which is the defect #3283 fixes." },
  { line: 1, severity: "low", summary: "The --json output omits a candidate passed over for a file collision, so it appears in none of readyWritable, readyHeldByCap or readySkipped, while the text output prints it." },
  { line: 977, severity: "low", summary: "readReadyFileClaims is described as the claims scripts/board-ready.ts builds, but board-mirror drops demoted Ready incumbents from the held files and board-ready keeps them, so the two Ready writers can answer the same board differently." },
  { line: 611, severity: "medium", summary: "The file claims are read only from the --repo repository, so on a board that spans repositories an in-progress or Ready card from another repository never holds its files, and a candidate is matched to a same-numbered issue of the wrong repository." },
  { line: 552, severity: "low", summary: "A pull request changing more than 100 files is held only by its first 100 files, and the run still writes, with the truncation reported only as a note." },
].map(x => ({ ...finding("scripts/board-mirror.ts", x.summary, x.severity, x.line) }));
// The two defects PR3466's round 2 posted twice each: the 100-file cut (553, 552) and the --repo-only read (606, 611).
const R2_PAIRS = new Set(["0,6", "1,5"]);

const PR3501 = [
  { line: 1, severity: "medium", summary: "readsLiveBoard matches any mention of the board script's path, so a tree-only done item that merely greps or reads scripts/board-conformance.ts is classed as a live reading and leaves every gate ADR-042 Decision 1 would remove it from." },
  { line: 1, severity: "high", summary: "readsLiveBoard matches any mention of scripts/board-conformance.ts in a verify command, and its (?!.*--list-readings) lookahead classes a whole chained verify as not live whenever --list-readings appears after the match; ADR-042 Decision 1 uses this function to decide which items leave the PR test gate." },
  { line: 40, severity: "low", summary: "Approach: the branch is an ADR whose Decision 1 names readsLiveBoard as the defective classifier, while the code that defect lives in is left untouched and deferred to Decomposition row 1, so the same regex line has drawn a finding in rounds 12 through 14." },
  { line: 40, severity: "info", summary: "Approach, not a defect at this line: the readsLiveBoard substring match has been raised in four rounds on the same unchanged line, and this ADR accepts that classifier as the membership test while deferring the narrowing to Decomposition row 1." },
].map(x => ({ ...finding("docs/adr/ADR-042-live-board-readings-off-the-pr-gate.md", x.summary, x.severity, x.line) }));

describe("#3586: identical wording one line apart merges across runs; nothing reworded does", () => {
  test("PR3466 round 2: its seven reworded findings are no near-duplicates (the Decisions ruling dropped the word-overlap rule)", () => {
    const pairs: string[] = [];
    R2.forEach((a, i) => R2.forEach((b, k) => k > i && nearDuplicate(a, b) && pairs.push(`${i},${k}`)));
    expect(pairs).toEqual([]);
    const m = mergeDrafts([
      { path: "d1", text: draft([R2[0], R2[1], R2[2]]) },
      { path: "d2", text: draft([R2[6], R2[5], R2[3]]) },
      { path: "d3", text: draft([R2[4]]) },
    ]);
    expect((m.payload!.findings as unknown[]).length).toBe(7);
    expect(m.near).toBe(0);
  });

  test("PR3466 round 2's 552/553 anchoring, worded alike, merges at its strictest severity and shows both lines", () => {
    const x = { ...R2[6], line: 553, severity: "high" };
    const y = { ...R2[6], line: 552, severity: "medium" };
    expect(nearDuplicate(x, y)).toBe(true);
    const m = mergeDrafts([{ path: "d1", text: draft([x]) }, { path: "d2", text: draft([y]) }, { path: "d3", text: draft([]) }]);
    const kept = m.payload!.findings as Record<string, unknown>[];
    expect(kept.length).toBe(1);
    expect(m.near).toBe(1);
    expect(kept[0].severity).toBe("high");
    expect(kept[0][RUNS_RAISED_KEY]).toBe(2);
    expect(kept[0][RUNS_TOTAL_KEY]).toBe(3);
    expect(mergeReport(m)[0]).toContain("1 near-duplicate");
  });

  test("PR3501: the readsLiveBoard restatements are worded differently, so they stay four findings", () => {
    expect(nearDuplicate(PR3501[0], PR3501[1])).toBe(false);
    expect(nearDuplicate(PR3501[2], PR3501[3])).toBe(false);
    const m = mergeDrafts([
      { path: "d1", text: draft([PR3501[0], PR3501[3]]) },
      { path: "d2", text: draft([PR3501[1], PR3501[2]]) },
    ]);
    expect((m.payload!.findings as unknown[]).length).toBe(4);
  });

  test("each row says why two findings are or are not near-duplicates", () => {
    const a = finding("lib/a.ts", "Token is logged in the error path", "high", 100);
    const worded = (summary: string, extra: Record<string, unknown> = {}) => ({ ...a, summary, ...extra });
    const rows: [string, Record<string, unknown>, boolean][] = [
      ["reworded, same file, same line", worded("The error path logs the token"), false],
      ["reworded, one line off", worded("The error path logs the token", { line: 101 }), false],
      ["identical wording on another line is two instances, as findingIdentity says", worded(a.summary, { line: 105 }), false],
      ["identical wording two lines off is two instances", worded(a.summary, { line: 102 }), false],
      ["identical wording one line off is one defect anchored twice (PR3466 552/553)", worded(a.summary, { line: 101 }), true],
      ["identical wording one line off the other way", worded(a.summary, { line: 99 }), true],
      ["identical wording one line off in a different file", worded(a.summary, { line: 101, file: "lib/b.ts" }), false],
      ["identical wording where one copy has no located line stays as findingIdentity reads it", worded(a.summary, { line: null }), false],
    ];
    for (const [why, b, expected] of rows) expect(nearDuplicate(a, b), why).toBe(expected);
    expect(nearDuplicate({ ...a, line: 1 }, worded(a.summary, { line: 2 })), "line 1 is unlocated").toBe(false);
  });

  test("a merge is one finding on one thread, with no sub-thread for the copy it absorbed", () => {
    const x = finding("lib/a.ts", "Token is logged in the error path", "high", 100);
    const y = { ...x, line: 101, severity: "medium" };
    const m = mergeDrafts([{ path: "d1", text: draft([x]) }, { path: "d2", text: draft([y]) }, { path: "d3", text: draft([]) }]);
    const merged = m.payload!.findings as Record<string, unknown>[];
    expect(merged.length).toBe(1);
    expect(Object.keys(merged[0]).sort()).toEqual([...Object.keys(x), RUNS_RAISED_KEY, RUNS_TOTAL_KEY].sort());
    expect(threadBody(merged[0])).not.toContain("review runs raised this"); // the count is written for a finding one run raised
    const planned = reviewThreadRequests(readAiReviewFindings(JSON.stringify(m.payload), scopeMeasured(["lib/a.ts"])));
    expect(planned.map(r => r.line)).toEqual([100]);
  });

  test("three runs anchoring one wording on lines 10, 11 and 12 are one finding raised by 3, whichever run comes first", () => {
    const at = (line: number) => finding("lib/a.ts", "Token is logged in the error path", "high", line);
    for (const order of [[10, 11, 12], [12, 11, 10], [11, 10, 12], [11, 12, 10]]) {
      const m = mergeDrafts(order.map((line, i) => ({ path: `d${i}`, text: draft([at(line)]) })));
      const kept = m.payload!.findings as Record<string, unknown>[];
      expect(kept.length, order.join()).toBe(1);
      expect(kept[0][RUNS_RAISED_KEY], order.join()).toBe(3);
    }
  });

  test("a run's own list is never collapsed, and one finding in each of two runs is one", () => {
    const x = finding("lib/a.ts", "Token is logged in the error path", "high", 100);
    const y = { ...x, line: 101 };
    const alone = mergeDrafts([{ path: "d1", text: draft([x, y]) }, { path: "d2", text: draft([]) }]);
    expect((alone.payload!.findings as unknown[]).length).toBe(2);
    const both = mergeDrafts([{ path: "d1", text: draft([x]) }, { path: "d2", text: draft([y]) }]);
    expect((both.payload!.findings as unknown[]).length).toBe(1);
  });

  test("a finding absorbs at most one finding per run: two reworded findings in one run stay two", () => {
    const x = finding("lib/a.ts", "Token is logged in the error path", "high", 100);
    const y = { ...x, line: 101 };
    const z = { ...x, line: 100 + 2 };
    const m = mergeDrafts([{ path: "d1", text: draft([x]) }, { path: "d2", text: draft([y, z]) }]);
    expect((m.payload!.findings as unknown[]).length).toBe(2);
  });

  test("the counts are the merge's: stamped on a multi-run round, absent from a single draft, never taken from a draft", () => {
    const own = { ...finding("lib/a.ts", "One"), [RUNS_RAISED_KEY]: 1, [RUNS_TOTAL_KEY]: 3 };
    const single = mergeDrafts([{ path: "d1", text: draft([own]) }]);
    expect(single.payload!.findings).toEqual([finding("lib/a.ts", "One")]);
    const two = mergeDrafts([{ path: "d1", text: draft([own]) }, { path: "d2", text: draft([own]) }]);
    expect(two.payload!.findings).toEqual([{ ...finding("lib/a.ts", "One"), [RUNS_RAISED_KEY]: 2, [RUNS_TOTAL_KEY]: 2 }]);
  });

  test("a partial round stamps the runs that raised a finding and no total", () => {
    const m = mergeDrafts([
      { path: "d1", text: draft([finding("lib/a.ts", "One")]) },
      { path: "d2", text: null },
      { path: "d3", text: draft([]) },
    ]);
    const [only] = m.payload!.findings as Record<string, unknown>[];
    expect(only[RUNS_RAISED_KEY]).toBe(1);
    expect(RUNS_TOTAL_KEY in only).toBe(false);
  });
});

// #3586 (CRC-B11, CRC-N4): with no round (or round 1) a blocker one of three runs
// raised blocks, with its count on the thread; from round 2 see #3707 below.
describe("#3586: a blocker one run raised still blocks in round 1, with its count on its thread", () => {
  const blocker = finding("lib/a.ts", "Token is logged in the error path", "high", 100);
  test("one of three runs raising a blocker blocks, with the count on its thread", () => {
    const merged = mergeDrafts([
      { path: "d1", text: draft([blocker], "BLOCK") },
      { path: "d2", text: draft([]) },
      { path: "d3", text: draft([]) },
    ]);
    const gate = aiReviewSuppressionGate({ threads: JSON.stringify([{ isResolved: false, body: threadBody(finding("lib/z.ts", "Other", "high", 3), carryKey(finding("lib/z.ts", "Other", "high", 3), undefined)) }]), lineTextFor: () => undefined });
    const r = readAiReviewFindings(JSON.stringify(merged.payload), undefined, gate);
    expect(r.outcome).toBe("BLOCKED");
    expect(threadBody(r.reported![0] as Record<string, unknown>)).toContain("1 of 3 review runs raised this.");
  });
});

// ── #3707 (CRC-B11): one decider for a round's verdict, exact-identity merge, round 2 ──
const measuredCounts = (rows: Record<string, number>): AiReviewLineCountReading => ({
  status: "MEASURED",
  counts: new Map(Object.entries(rows)),
  detail: "test",
  reason: null,
});

describe("#3707: the blocking verdict is read once, after the Pre-existing and past-end demotions", () => {
  const scope = scopeMeasured(["lib/a.ts"]);
  const counts = measuredCounts({ "lib/a.ts": 100, "lib/b.ts": 100 });
  const SUMMARY = "Token is logged in the error path";
  const valid = finding("lib/a.ts", SUMMARY, "high", 100);
  const pastEnd = finding("lib/a.ts", SUMMARY, "high", 101);

  test("a past-end copy and a valid copy of one blocker, one line apart: the merged finding cites the valid line and blocks", () => {
    for (const order of [
      [pastEnd, valid],
      [valid, pastEnd],
    ]) {
      const m = mergeDrafts(
        [
          { path: "d1", text: draft([order[0]]) },
          { path: "d2", text: draft([order[1]]) },
          { path: "d3", text: draft([]) },
        ],
        { scope, lineCounts: counts },
      );
      const kept = m.payload!.findings as Record<string, unknown>[];
      expect(kept.length).toBe(1);
      expect(kept[0].line).toBe(100);
      expect(m.blocks).toBe(true);
      expect(kept[0][RUNS_RAISED_KEY]).toBe(2);
    }
  });

  test("two advisory copies on equal severity, one past the end: the citable line is kept whatever the order", () => {
    const lowValid = finding("lib/a.ts", SUMMARY, "medium", 100);
    const lowPast = finding("lib/a.ts", SUMMARY, "medium", 101);
    for (const order of [[lowPast, lowValid], [lowValid, lowPast]]) {
      const m = mergeDrafts([{ path: "d1", text: draft([order[0]]) }, { path: "d2", text: draft([order[1]]) }, { path: "d3", text: draft([]) }], { scope, lineCounts: counts });
      expect((m.payload!.findings as { line: number }[]).map(f => f.line)).toEqual([100]);
    }
  });

  test("a past-end blocker and an off-diff blocker read the same in the partial rule, roundRepresentative and the keep choice", () => {
    const runs = [
      { outcome: "success", execution: "/x/e1.json" },
      { outcome: "failure", execution: "" },
      { outcome: "success", execution: "/x/e3.json" },
    ];
    for (const demoted of [pastEnd, finding("lib/b.ts", SUMMARY, "high", 5)]) {
      const ctx = { scope, lineCounts: counts };
      // (1) the partial rule: two of three parsed, the only blocker is demoted, so no payload stands.
      const partial = mergeDrafts([{ path: "d1", text: draft([demoted]) }, { path: "d2", text: draft([]) }, { path: "d3", text: null }], ctx);
      expect(partial.payload).toBeNull();
      expect(partial.blocks).toBe(false);
      // CONTROL: the same round read before the demotion is a payload that blocks.
      expect(mergeDrafts([{ path: "d1", text: draft([demoted]) }, { path: "d2", text: draft([]) }, { path: "d3", text: null }]).payload).not.toBeNull();
      // (2) roundRepresentative: a written payload that blocks nothing is reported by the run whose step failed.
      const full = mergeDrafts([{ path: "d1", text: draft([demoted]) }, { path: "d2", text: draft([]) }, { path: "d3", text: draft([]) }], ctx);
      expect(roundRepresentative(full, runs).run).toBe(1);
      expect(roundRepresentative(mergeDrafts([{ path: "d1", text: draft([demoted]) }, { path: "d2", text: draft([]) }, { path: "d3", text: draft([]) }]), runs).run).toBe(0);
    }
    // (3) the keep choice, in the same call shape: the valid copy outlives the past-end one at equal severity.
    const keep = mergeDrafts([{ path: "d1", text: draft([pastEnd]) }, { path: "d2", text: draft([valid]) }, { path: "d3", text: draft([]) }], { scope, lineCounts: counts });
    expect((keep.payload!.findings as { line: number }[])[0].line).toBe(100);
    // CONTROL: with no counts the first copy stands, as before.
    const first = mergeDrafts([{ path: "d1", text: draft([pastEnd]) }, { path: "d2", text: draft([valid]) }, { path: "d3", text: draft([]) }]);
    expect((first.payload!.findings as { line: number }[])[0].line).toBe(101);
  });

  test("a blocker that claims a test fails, with no test run, is demoted by the decider as readPayload demotes it", () => {
    const claim = { ...finding("lib/a.ts", "x", "critical", 5), summary: "The test parses_input fails on empty input." };
    expect(blocksAfterDemotion(claim, scope, counts)).toBe(false);
    expect(readAiReviewFindings(draft([claim]), scope, null, null, counts).outcome).not.toBe("BLOCKED");
  });

  test("the merge's decider and readPayload agree on every combination of file, line and severity", () => {
    const grid: Record<string, unknown>[] = [];
    for (const file of ["lib/a.ts", "lib/b.ts"])
      for (const line of [1, 100, 101])
        for (const severity of ["critical", "high", "medium", "low"]) grid.push(finding(file, `${file} ${line} ${severity}`, severity, line));
    for (const f of grid) {
      const r = readAiReviewFindings(JSON.stringify({ verdict: f.severity === "critical" || f.severity === "high" ? "BLOCK" : "PASS", findings: [f], review_summary: "1 finding" }), scope, null, null, counts);
      expect(blocksAfterDemotion(f, scope, counts)).toBe(r.blocked ?? false);
    }
  });
});

describe("#3707: copies of one finding anchored one line apart merge into one, counting the runs", () => {
  test("PR3466 round 2: three runs, three anchorings of one wording, one finding raised by 3 of 3", () => {
    const base = finding("lib/ai-review-step.ts", "The merge reads the verdict before the demotion", "high", 552);
    const m = mergeDrafts([
      { path: "d1", text: draft([base]) },
      { path: "d2", text: draft([{ ...base, line: 553 }]) },
      { path: "d3", text: draft([base]) },
    ]);
    const kept = m.payload!.findings as Record<string, unknown>[];
    expect(kept.length).toBe(1);
    expect(kept[0][RUNS_RAISED_KEY]).toBe(3);
    expect(kept[0][RUNS_TOTAL_KEY]).toBe(3);
  });

  test("the same wording two lines apart is two findings", () => {
    const base = finding("lib/a.ts", "Same words", "high", 10);
    const m = mergeDrafts([{ path: "d1", text: draft([base]) }, { path: "d2", text: draft([{ ...base, line: 12 }]) }, { path: "d3", text: draft([]) }]);
    expect((m.payload!.findings as unknown[]).length).toBe(2);
  });
});

describe("#3707: rungate ai-review-merge-drafts reads the demotion inputs beside --out", () => {
  const SCRIPT = join(import.meta.dir, "..", "scripts", "ai-review-merge-drafts.ts");
  const run = (args: string[]) => spawnSync("bun", [SCRIPT, ...args], { encoding: "utf-8" });
  test("a partial round whose only blocker is past the end of its file writes no payload; without the counts file it does", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-merge-demote-"));
    try {
      writeFileSync(join(dir, "d1.json"), draft([finding("lib/a.ts", "Past the end", "high", 500)]));
      const args = (out: string) => ["--out", out, join(dir, "d1.json"), join(dir, "d2.json"), join(dir, "d3.json")];
      const before = join(dir, "before.json");
      expect(run(args(before)).status).toBe(0);
      expect(existsSync(before)).toBe(true);
      writeFileSync(join(dir, "ai-review-line-counts.tsv"), "10\tlib/a.ts\n");
      writeFileSync(join(dir, "ai-review-changed-files.txt"), "lib/a.ts\n");
      const out = join(dir, "payload.json");
      const r = run(args(out));
      expect(r.status).toBe(0);
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── #3727 (CRC-B11, CRC-N4, toward CRC-B4): from round 2 a NEW blocker one run raised is advisory ──
describe("#3727: from round 2 a new blocking finding only one of the round's runs raised is posted as advisory", () => {
  const SUMMARY = "Token is logged in the error path";
  const blocker = finding("lib/a.ts", SUMMARY, "high", 50);
  const threeRuns = (a: unknown[], b: unknown[] = [], c: unknown[] = []) => [
    { path: "d1", text: draft(a) },
    { path: "d2", text: draft(b, "PASS") },
    { path: "d3", text: draft(c, "PASS") },
  ];
  const sevOf = (m: ReturnType<typeof mergeDrafts>) => (m.payload!.findings as Record<string, unknown>[]).map(f => f.severity);
  const never = () => false;
  const LINE = "  logger.error(token);";
  const threadsHolding = (f: Record<string, unknown>, lineText = LINE) =>
    JSON.stringify([{ isResolved: false, body: threadBody(f, carryKey(f, lineText)) }]);
  const inputs = (threads: string | null, occurrences?: number) => ({
    threads,
    lineTextFor: () => LINE as string | undefined,
    ...(occurrences === undefined ? {} : { anchorOccurrences: () => occurrences }),
  });

  test("round 2, one of three runs, matching no earlier thread: advisory, with its count, and the merge's verdict agrees", () => {
    const m = mergeDrafts(threeRuns([blocker]), { round: 2, priorMatched: never });
    expect(sevOf(m)).toEqual(["medium"]);
    expect(m.blocks).toBe(false);
    const r = readAiReviewFindings(JSON.stringify(m.payload));
    expect(r.outcome).toBe("CLEAN");
    expect(threadBody((m.payload!.findings as Record<string, unknown>[])[0])).toContain("1 of 3 review runs raised this.");
  });

  test("round 1, an unread round and a missing prior reader demote nothing", () => {
    for (const ctx of [{ round: 1, priorMatched: never }, { round: null, priorMatched: never }, {}, { round: 3 }]) {
      const m = mergeDrafts(threeRuns([blocker]), ctx);
      expect(sevOf(m)).toEqual(["high"]);
      expect(m.blocks).toBe(true);
    }
  });

  test("two runs raising it blocks in round 2; so does a finding an earlier thread holds", () => {
    const two = mergeDrafts(threeRuns([blocker], [blocker]), { round: 2, priorMatched: never });
    expect(sevOf(two)).toEqual(["high"]);
    const held = mergeDrafts(threeRuns([blocker]), { round: 2, priorMatched: () => true });
    expect(sevOf(held)).toEqual(["high"]);
    expect(held.blocks).toBe(true);
  });

  test("a partial round demotes nothing: with a run unheard, one run raising it is not known", () => {
    const m = mergeDrafts([{ path: "d1", text: draft([blocker]) }, { path: "d2", text: draft([], "PASS") }, { path: "d3", text: "not json" }], {
      round: 2,
      priorMatched: never,
    });
    expect(sevOf(m)).toEqual(["high"]);
  });

  test("one defect worded three ways by three runs counts 3 runs on each copy and is not demoted", () => {
    const m = mergeDrafts(
      threeRuns([finding("lib/a.ts", "Token is logged", "high", 50)], [finding("lib/a.ts", "Secret reaches the log", "high", 50)], [finding("lib/a.ts", "Credential written to stderr", "high", 51)]),
      { round: 2, priorMatched: never },
    );
    const kept = m.payload!.findings as Record<string, unknown>[];
    expect(kept.map(f => f[RUNS_RAISED_KEY])).toEqual([3, 3, 3]);
    expect(sevOf(m)).toEqual(["high", "high", "high"]);
  });

  test("the bridging case (lines 10, 12, then 11 across three runs) counts 3 runs in every order", () => {
    const at = (line: number, words: string) => finding("lib/a.ts", words, "high", line);
    const orders = [
      [at(10, "one"), at(12, "two"), at(11, "three")],
      [at(11, "three"), at(10, "one"), at(12, "two")],
      [at(12, "two"), at(11, "three"), at(10, "one")],
    ];
    for (const order of orders) {
      const m = mergeDrafts(threeRuns([order[0]], [order[1]], [order[2]]), { round: 2, priorMatched: never });
      expect((m.payload!.findings as Record<string, unknown>[]).map(f => f[RUNS_RAISED_KEY])).toEqual([3, 3, 3]);
    }
  });

  test("one defect cited two lines apart by two runs counts 2 runs, so it is not demoted (round-1 finding on #3731)", () => {
    const m = mergeDrafts(threeRuns([finding("lib/x.ts", "Same defect", "high", 552)], [finding("lib/x.ts", "Same defect", "high", 554)]), {
      round: 2,
      priorMatched: never,
    });
    expect((m.payload!.findings as Record<string, unknown>[]).map(f => f[RUNS_RAISED_KEY])).toEqual([2, 2]);
  });

  test("two findings on distant lines of one file stay two clusters of one run", () => {
    const m = mergeDrafts(threeRuns([finding("lib/a.ts", "one", "high", 10)], [finding("lib/a.ts", "two", "high", 40)]), {
      round: 2,
      priorMatched: never,
    });
    expect((m.payload!.findings as Record<string, unknown>[]).map(f => f[RUNS_RAISED_KEY])).toEqual([1, 1]);
  });

  test("identical wording in one file counts as one defect however far apart the lines are (round-2 finding on #3731)", () => {
    const m = mergeDrafts(threeRuns([finding("lib/x.ts", "Same defect", "high", 100)], [finding("lib/x.ts", "Same defect", "high", 160)]), {
      round: 2,
      priorMatched: never,
    });
    expect((m.payload!.findings as Record<string, unknown>[]).map(f => f[RUNS_RAISED_KEY])).toEqual([2, 2]);
  });

  // Option 2 (Jason, 2026-12-05): the earlier-thread reading is the FILE, at any line, in any wording.
  describe("priorHoldsFile: any earlier thread naming the file holds it, at any line, in any wording or spelling", () => {
    const at = (file: string, line: number, summary: string) => threadsHolding(finding(file, summary, "high", line), "  some other text;");
    test("a thread at a far line, in other words, with other line text, holds the file", () => {
      expect(priorHoldsFile({ threads: at("lib/a.ts", 400, "Entirely different defect") }, blocker)).toBe(true);
    });
    test("an earlier thread spelled ./lib/a.ts holds lib/a.ts", () => {
      expect(priorHoldsFile({ threads: at("./lib/a.ts", 7, "Other") }, blocker)).toBe(true);
    });
    test("a thread in another file does not hold it, and an empty list holds nothing", () => {
      expect(priorHoldsFile({ threads: at("lib/other.ts", 50, SUMMARY) }, blocker)).toBe(false);
      expect(priorHoldsFile({ threads: "[]" }, blocker)).toBe(false);
    });
    test("an unmeasured prior, a finding with no readable file and a thread key of unreadable shape all answer held", () => {
      expect(priorHoldsFile({ threads: null }, blocker)).toBe(true);
      expect(priorHoldsFile({ threads: "not json" }, blocker)).toBe(true);
      expect(priorHoldsFile({ threads: "[]" }, { severity: "high", summary: "no file" })).toBe(true);
      expect(priorHoldsFile({ threads: JSON.stringify([{ isResolved: false, body: threadBody(blocker, "not-a-three-part-key") }]) }, blocker)).toBe(true);
    });
  });

  describe("no other run raised any finding in the file, at any distance", () => {
    const demote = (a: unknown[], b: unknown[] = [], c: unknown[] = []) => mergeDrafts(threeRuns(a, b, c), { round: 2, priorMatched: never });
    test("another run's finding 500 lines away, in other words, keeps the one-run blocker blocking", () => {
      const m = demote([blocker], [finding("lib/a.ts", "Unrelated naming nit", "low", 550)]);
      expect(sevOf(m)).toEqual(["high", "low"]);
      expect(m.blocks).toBe(true);
    });
    test("another run's finding in a file spelled ./lib/a.ts counts too", () => {
      expect(sevOf(demote([blocker], [finding("./lib/a.ts", "Different", "low", 300)]))).toEqual(["high", "low"]);
    });
    test("another run's finding in a different file does not hold it, so it is still demoted", () => {
      expect(sevOf(demote([blocker], [finding("lib/b.ts", "Elsewhere", "low", 50)]))).toEqual(["medium", "low"]);
    });
    test("anything unreadable beside it holds it: another run's unreadable path, another run's non-object finding, a thread key's unreadable file", () => {
      for (const bad of ["../x.ts", "", "\"lib/\\303\\251.ts\""]) {
        expect(sevOf(demote([blocker], [finding(bad, "Other", "low", 9)]))[0]).toBe("high");
      }
      expect(sevOf(demote([blocker], ["not an object"]))[0]).toBe("high");
      expect(priorHoldsFile({ threads: JSON.stringify([{ isResolved: false, body: threadBody(blocker, "../x.ts\u0000t:a\u0000s") }]) }, blocker)).toBe(true);
    });
    test("the blocker's own unreadable file is not demoted", () => {
      expect(sevOf(demote([finding("../x.ts", SUMMARY, "high", 50)]))).toEqual(["high"]);
    });
    test("the same run's own second finding in the file does not hold it", () => {
      const m = demote([blocker, finding("lib/a.ts", "Second one, far away", "high", 300)]);
      expect(sevOf(m)).toEqual(["medium", "medium"]);
      expect(m.blocks).toBe(false);
    });
  });

  describe("the command reads the round and the earlier threads from beside the payload", () => {
    const run = (round: string | null, threads: string | null, drafts: unknown[][]) => {
      const dir = mkdtempSync(join(tmpdir(), "merge3727-"));
      try {
        if (round !== null) writeFileSync(join(dir, "ai-review-round.txt"), `review_round=${round}\nround_budget=3\n`);
        if (threads !== null) writeFileSync(join(dir, "ai-review-threads.json"), threads);
        const paths = drafts.map((d, i) => {
          const p = join(dir, `d${i + 1}.json`);
          writeFileSync(p, draft(d, d.length === 0 ? "PASS" : "BLOCK"));
          return p;
        });
        const out = join(dir, "findings.json");
        const code = main(["--out", out, ...paths], { GITHUB_WORKSPACE: dir });
        return { code, payload: JSON.parse(readFileSync(out, "utf-8")) as { findings: Record<string, unknown>[] } };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    test("round 1, no round file, no thread file and an unparseable thread file demote nothing", () => {
      for (const [round, threads] of [["1", "[]"], [null, "[]"], ["2", null], ["2", "not json"]] as const) {
        expect(run(round, threads, [[blocker], [], []]).payload.findings[0].severity).toBe("high");
      }
    });
    test("with the cited line readable and no earlier thread holding it, round 2 posts the one-run blocker as advisory", () => {
      const dir = mkdtempSync(join(tmpdir(), "merge3727-"));
      try {
        mkdirSync(join(dir, "lib"));
        writeFileSync(join(dir, "lib", "a.ts"), `${Array.from({ length: 60 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n")}\n`);
        writeFileSync(join(dir, "ai-review-round.txt"), "review_round=2\n");
        writeFileSync(join(dir, "ai-review-threads.json"), "[]");
        const paths = [[blocker], [], []].map((d, i) => {
          const p = join(dir, `d${i + 1}.json`);
          writeFileSync(p, draft(d, d.length === 0 ? "PASS" : "BLOCK"));
          return p;
        });
        const out = join(dir, "findings.json");
        expect(main(["--out", out, ...paths], { GITHUB_WORKSPACE: dir })).toBe(0);
        const findings = (JSON.parse(readFileSync(out, "utf-8")) as { findings: Record<string, unknown>[] }).findings;
        expect(findings.map(f => f.severity)).toEqual(["medium"]);
        expect(readFileSync(out, "utf-8")).toContain('"runs_raised": 1');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  test("three runs raising a line-1 finding in three wordings are one cluster and block", () => {
    const m = mergeDrafts(threeRuns([finding("lib/a.ts", "No strict header", "high", 1)], [finding("lib/a.ts", "Missing use strict", "high", 1)], [finding("lib/a.ts", "Header lacks directive", "high", 1)]), {
      round: 2,
      priorMatched: never,
    });
    expect((m.payload!.findings as Record<string, unknown>[]).map(f => f[RUNS_RAISED_KEY])).toEqual([3, 3, 3]);
    expect(sevOf(m)).toEqual(["high", "high", "high"]);
  });

  test("one defect cited as lib/a.ts and ./lib/a.ts by two runs is one cluster of two runs", () => {
    const m = mergeDrafts(threeRuns([finding("lib/a.ts", "Token is logged", "high", 50)], [finding("./lib/a.ts", "Secret reaches the log", "high", 50)]), {
      round: 2,
      priorMatched: never,
    });
    expect((m.payload!.findings as Record<string, unknown>[]).map(f => f[RUNS_RAISED_KEY])).toEqual([2, 2]);
    expect(sevOf(m)).toEqual(["high", "high"]);
  });

  test("end to end: an earlier thread in the same file at a far line, in other words, over other text: the one-run blocker keeps blocking", () => {
    const dir = mkdtempSync(join(tmpdir(), "merge3727-"));
    try {
      mkdirSync(join(dir, "lib"));
      const lines = Array.from({ length: 60 }, (_, i) => `const line${i + 1} = ${i + 1};`);
      writeFileSync(join(dir, "lib", "a.ts"), `${lines.join("\n")}\n`);
      const earlier = finding("lib/a.ts", "Some other defect entirely", "high", 5);
      writeFileSync(join(dir, "ai-review-round.txt"), "review_round=2\n");
      writeFileSync(join(dir, "ai-review-threads.json"), threadsHolding(earlier, lines[4]));
      const paths = [[blocker], [], []].map((d, i) => {
        const p = join(dir, `d${i + 1}.json`);
        writeFileSync(p, draft(d, d.length === 0 ? "PASS" : "BLOCK"));
        return p;
      });
      const out = join(dir, "findings.json");
      expect(main(["--out", out, ...paths], { GITHUB_WORKSPACE: dir })).toBe(0);
      expect((JSON.parse(readFileSync(out, "utf-8")) as { findings: Record<string, unknown>[] }).findings.map(f => f.severity)).toEqual(["high"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readReviewRound reads review_round and nothing it cannot trust", () => {
    const dir = mkdtempSync(join(tmpdir(), "round3727-"));
    try {
      const at = (text: string) => {
        const p = join(dir, "r.txt");
        writeFileSync(p, text);
        return readReviewRound(p);
      };
      expect(at("review_round=2\nround_budget=3\n")).toBe(2);
      expect(at("review_round=0\n")).toBeNull();
      expect(at("review_round=two\n")).toBeNull();
      expect(at("round_budget=3\n")).toBeNull();
      expect(readReviewRound(join(dir, "absent.txt"))).toBeNull();
      expect(readReviewRound(undefined)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
