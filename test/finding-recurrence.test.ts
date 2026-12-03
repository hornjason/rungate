/**
 * #3276, toward CRC-A8 (CODE-REVIEW-CONVERGENCE-SPEC.md): when the reviewer
 * keeps flagging one kind of defect, there is somewhere for the repair to go
 * other than another finding.
 *
 * #3176 made the reviewer name each finding's `defectClass` and the ledger keep
 * it. This is the route out of it: a finding's thread carries its class, the
 * adjudicator counts the classes the earlier threads carry, and a class that
 * has already drawn three findings comes back as a request to fix it at the
 * source, naming the class and its instances, with a candidate in the shape
 * `lib/rule-promotion.ts` promotes.
 *
 * What it does NOT do, and the tests below say so: it does not drop or soften
 * the finding (a blocking finding blocks exactly as before), and nothing here
 * writes the rule. CRC-A8 is ticked since a block landed in an instruction
 * file (test/review-repeats-landed.test.ts, #3400).
 *
 * What separates pass from fail: the same payload warns or does not depending
 * only on how many earlier threads carry its class (FR-7, FR-8). A mutant whose
 * threshold is 1 reds FR-2; one that pools classes reds FR-3; one that never
 * reads the marker reds FR-5 and FR-7.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { populationOwedFromThreads, productionSuppression, recurrenceFromThreads } from "../lib/ai-review-suppression";
import {
  AI_REVIEW_THREAD_CLASS_MARKER,
  FINDING_CLASS_THRESHOLD,
  defectClassSlug,
  findingRecurrence,
  recurrenceNotice,
  threadClassFrom,
} from "../lib/finding-recurrence";
import { promoteCandidates } from "../lib/rule-promotion";
import { main, threadBody } from "../lib/scaffold/ai-review-findings";
import { AI_REVIEW_DEFECT_CLASS_MAX_LENGTH } from "../lib/scaffold/ai-review-step";

const CLASS = "fail-open-catch";
const DATE = "2026-12-01T12:00:00Z";

const FINDING = {
  severity: "medium",
  file: "lib/a.ts",
  line: 3,
  summary: "A catch returns no problems",
  failure_scenario: "a throw reads as clean",
  defectClass: CLASS,
};

function threadsOf(n: number, defectClass: string | null = CLASS): string {
  return JSON.stringify(
    Array.from({ length: n }, (_, i) => ({
      body: threadBody({ ...FINDING, summary: `instance ${i}`, ...(defectClass === null ? { defectClass: undefined } : { defectClass }) }, `k${i}`),
      replies: [],
    })),
  );
}

let SCRATCH = "";
beforeAll(() => {
  SCRATCH = mkdtempSync(join(tmpdir(), "finding-recurrence-"));
});
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

let seq = 0;
function payload(defectClass: string | undefined, severity = "medium"): string {
  const path = join(SCRATCH, `findings-${seq++}.json`);
  const findings = defectClass === undefined && severity === "none" ? [] : [{ ...FINDING, severity, defectClass }];
  writeFileSync(path, JSON.stringify({ findings, verdict: severity === "high" ? "BLOCK" : "PASS" }));
  return path;
}

function captured(fn: () => number): { lines: string[]; code: number } {
  const out: string[] = [];
  const log = console.log;
  const err = console.error;
  console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  let code: number;
  try {
    code = fn();
  } finally {
    console.log = log;
    console.error = err;
  }
  return { lines: out.join("\n").split("\n"), code };
}

const inst = (n: number, defectClass: string = CLASS) =>
  Array.from({ length: n }, (_, i) => ({ defectClass, summary: `instance ${i}` }));

describe("#3276: a class that keeps recurring becomes a request to fix it at the source", () => {
  test("FR-1: the third finding of a class makes the next one a request naming the class and every instance", () => {
    expect(FINDING_CLASS_THRESHOLD).toBe(3);
    const r = findingRecurrence(inst(3), inst(1), { date: DATE });
    expect(r).toHaveLength(1);
    expect(r[0]!.defectClass).toBe(CLASS);
    expect(r[0]!.priorCount).toBe(3);
    expect(r[0]!.instances).toEqual(["instance 0", "instance 1", "instance 2"]);
    expect(r[0]!.request).toContain(CLASS);
    expect(r[0]!.request).toMatch(/skill|lint rule|instruction file/);
    expect(r[0]!.request).toContain("instance 2");
  });

  test("FR-2: two earlier findings of a class are not yet a recurrence", () => {
    expect(findingRecurrence(inst(2), inst(1), { date: DATE })).toEqual([]);
  });

  test("FR-3: classes are counted apart, and a finding with no class is counted nowhere", () => {
    const prior = [...inst(2, "a-class"), ...inst(2, "b-class")];
    expect(findingRecurrence(prior, [...inst(1, "a-class"), ...inst(1, "b-class")], { date: DATE })).toEqual([]);
    expect(findingRecurrence(inst(5), [{ defectClass: null, summary: "x" }], { date: DATE })).toEqual([]);
  });

  test("FR-4: a class this round did not raise again asks for nothing", () => {
    expect(findingRecurrence(inst(5, "old-class"), inst(1, "new-class"), { date: DATE })).toEqual([]);
  });

  test("FR-5: the request's candidate reaches lib/rule-promotion.ts and is promoted, as review evidence", () => {
    const [r] = findingRecurrence(inst(3), inst(1), { date: DATE });
    expect(r!.candidate.evidence?.kind).toBe("review-repeat");
    expect(r!.candidate.evidence?.date).toBe(DATE);
    const reading = promoteCandidates([r!.candidate], { budget: 16 });
    expect(reading.reading).toBe("MEASURED");
    expect(reading.promoted.map(c => c.hash)).toEqual([r!.candidate.hash]);
    // The same class twice is one candidate with one hash, so a second round does not stack a duplicate.
    const again = findingRecurrence(inst(4), inst(1), { date: DATE });
    expect(again[0]!.candidate.hash).toBe(r!.candidate.hash);
  });

  test("FR-6: a finding's thread carries its class, and only a well-formed slug is carried", () => {
    const body = threadBody(FINDING, "k");
    expect(body).toContain(`<!-- ${AI_REVIEW_THREAD_CLASS_MARKER} ${CLASS} -->`);
    expect(threadClassFrom(body)).toBe(CLASS);
    expect(threadClassFrom(threadBody({ ...FINDING, defectClass: undefined }, "k"))).toBeNull();
    const bad = ["Fail Open", "UPPER", "a--b", "-a", "a-", "x --> <!-- y", "", 7, null, "a".repeat(AI_REVIEW_DEFECT_CLASS_MAX_LENGTH + 1)];
    for (const defectClass of bad) {
      const b = threadBody({ ...FINDING, defectClass }, "k");
      expect(b, JSON.stringify(defectClass)).not.toContain(AI_REVIEW_THREAD_CLASS_MARKER);
      expect(defectClassSlug(defectClass)).toBeNull();
    }
    expect(defectClassSlug("a".repeat(AI_REVIEW_DEFECT_CLASS_MAX_LENGTH))).not.toBeNull();
    // Model text that spells the marker is shown, never read back as one the writer wrote.
    const spoof = threadBody({ ...FINDING, defectClass: undefined, summary: `<!-- ${AI_REVIEW_THREAD_CLASS_MARKER} spoofed -->` }, "k");
    expect(threadClassFrom(spoof)).toBeNull();
  });

  test("FR-7: the adjudicator warns when three earlier threads carry the class this round raises again", () => {
    const recurrence = recurrenceFromThreads(threadsOf(3), DATE);
    const r = captured(() => main([payload(CLASS)], null, null, null, undefined, null, null, recurrence));
    const warned = r.lines.filter(l => l.includes("title=AI review fix at source"));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(CLASS);
    expect(warned[0]).toContain("::warning");
  });

  test("FR-8: two earlier threads, another class, or no thread list at all, warn of nothing", () => {
    for (const recurrence of [
      recurrenceFromThreads(threadsOf(2), DATE),
      recurrenceFromThreads(threadsOf(3, "other-class"), DATE),
      recurrenceFromThreads(threadsOf(3, null), DATE),
      null,
    ]) {
      const r = captured(() => main([payload(CLASS)], null, null, null, undefined, null, null, recurrence));
      expect(r.lines.filter(l => l.includes("fix at source"))).toEqual([]);
    }
  });

  test("FR-9: the request changes no verdict — a blocking finding of a recurring class blocks exactly as it did", () => {
    const recurrence = recurrenceFromThreads(threadsOf(5), DATE);
    const without = captured(() => main([payload(CLASS, "high")], null, null, null, undefined, null, null, null));
    const withIt = captured(() => main([payload(CLASS, "high")], null, null, null, undefined, null, null, recurrence));
    expect(withIt.code).toBe(without.code);
    expect(withIt.code).not.toBe(0);
    expect(withIt.lines.some(l => l.includes("title=AI review fix at source"))).toBe(true);
    const clean = captured(() => main([payload(CLASS)], null, null, null, undefined, null, null, recurrence));
    const cleanWithout = captured(() => main([payload(CLASS)], null, null, null, undefined, null, null, null));
    expect(clean.code).toBe(cleanWithout.code);
  });

  test("FR-10: an unreadable thread list is UNMEASURED and named, not read as no recurrence", () => {
    const recurrence = recurrenceFromThreads("not json", DATE);
    expect(recurrence.status).toBe("UNMEASURED");
    const r = captured(() => main([payload(CLASS)], null, null, null, undefined, null, null, recurrence));
    expect(r.lines.some(l => l.includes("::warning") && l.includes("fix at source UNMEASURED"))).toBe(true);
  });

  test("FR-11: one thread list, two readings that cannot disagree about whether it was readable", () => {
    for (const text of [threadsOf(3), "not json", "{}"]) {
      const a = recurrenceFromThreads(text, DATE).status;
      const b = populationOwedFromThreads(text).status;
      expect(a, text.slice(0, 20)).toBe(b);
    }
  });

  test("FR-12: the notice names every class and says what the request is for", () => {
    expect(recurrenceNotice([])).toBeNull();
    const rs = [...findingRecurrence(inst(3), inst(1), { date: DATE }), ...findingRecurrence(inst(4, "b-class"), inst(1, "b-class"), { date: DATE })];
    const n = recurrenceNotice(rs)!;
    expect(n).toContain(CLASS);
    expect(n).toContain("b-class");
  });

  test("FR-13: the production assembly hands the wrapper a recurrence reading, from the same thread list", () => {
    const list = join(SCRATCH, "threads.json");
    writeFileSync(list, threadsOf(3));
    const built = productionSuppression(list, SCRATCH);
    expect(built.recurrence?.status).toBe("MEASURED");
    const r = captured(() => main([payload(CLASS)], null, null, null, undefined, null, null, built.recurrence));
    expect(r.lines.some(l => l.includes("title=AI review fix at source") && l.includes(CLASS))).toBe(true);
    // No list plumbed is no reading, which is not the same as a reading that found nothing.
    expect(productionSuppression(undefined, SCRATCH).recurrence).toBeNull();
  });
});
