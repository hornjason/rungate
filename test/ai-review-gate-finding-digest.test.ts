import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { carryKey } from "../lib/ai-review-rounds";
import { productionSuppression } from "../lib/ai-review-suppression";
import { findingId } from "../lib/ai-review-split";
import {
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_SEVERITY_KEY,
  AI_REVIEW_VERDICT_KEY,
  findingLabel,
  readAiReviewFindings,
} from "../lib/scaffold/ai-review-findings";

setDefaultTimeout(30_000);

/**
 * #4689: the ai-review gate's per-finding detail lines name each finding by the `findingId` digest as well as
 * its own number, so a digest copied from the gate into `ai-review-reply --key` selects that finding. The gate's
 * number is 0-based over the findings left after repeat suppression; `--key` takes a 1-based thread position.
 */

const F = AI_REVIEW_FINDING_FIELDS;
const FILE = "lib/touched.ts";
const root = mkdtempSync(join(tmpdir(), "gate-finding-digest-"));
mkdirSync(join(root, "lib"));
writeFileSync(join(root, FILE), ["const a = 1;", "function first() {", "function second() {"].join("\n") + "\n");
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A severity the contract does not declare: the gate writes a labelled `finding N … has severity` line for it. */
const BOGUS = "not-a-severity";
const first = { [AI_REVIEW_SEVERITY_KEY]: BOGUS, [F.file]: FILE, [F.line]: 2, [F.summary]: "first thing is wrong" };
const second = { [AI_REVIEW_SEVERITY_KEY]: BOGUS, [F.file]: FILE, [F.line]: 3, [F.summary]: "second thing is wrong" };
const keyless = { [AI_REVIEW_SEVERITY_KEY]: BOGUS };

const citedLines = productionSuppression(undefined, root).linesOf;
const raw = (...findings: unknown[]) => JSON.stringify({ [AI_REVIEW_VERDICT_KEY]: "BLOCK", [AI_REVIEW_FINDINGS_KEY]: findings });
const lineOf = (detail: string[], n: number) => detail.find(d => d.startsWith(`finding ${n} (digest `)) ?? "";

describe("#4689: the gate's per-finding lines carry the digest --key takes", () => {
  test("each line of a two-finding gate fixture carries the digest findingId gives for that finding's key", () => {
    const r = readAiReviewFindings(raw(first, second), undefined, null, citedLines);
    const digestOf = (f: Record<string, unknown>, text: string) => findingId(carryKey(f, text)!);
    const d0 = digestOf(first, "function first() {");
    const d1 = digestOf(second, "function second() {");
    expect(d0).not.toBe(d1);
    expect(lineOf(r.detail, 0)).toContain(`finding 0 (digest ${d0}) has severity`);
    expect(lineOf(r.detail, 1)).toContain(`finding 1 (digest ${d1}) has severity`);
  });

  test("the number stays the gate's own 0-based count over the findings kept", () => {
    const r = readAiReviewFindings(raw(first, second), undefined, null, citedLines);
    expect(r.detail.filter(d => /^finding \d+ \(digest /.test(d)).map(d => d.slice(0, 10))).toEqual(["finding 0 ", "finding 1 "]);
  });

  test("a finding with no readable key prints digest UNMEASURED, never an empty digest", () => {
    const r = readAiReviewFindings(raw(keyless), undefined, null, citedLines);
    expect(lineOf(r.detail, 0)).toContain("finding 0 (digest UNMEASURED) has severity");
    expect(r.detail.join("\n")).not.toContain("digest )");
  });

  test("no reader supplied (no checkout) is UNMEASURED too, not a digest of nothing", () => {
    const r = readAiReviewFindings(raw(first), undefined, null, null);
    expect(lineOf(r.detail, 0)).toContain("finding 0 (digest UNMEASURED) has severity");
  });

  test("a reader that throws, or answers something that is not 12 hex digits, is UNMEASURED", () => {
    const throwing = Object.assign((_: string) => null, { digestOf: () => { throw new Error("boom"); } });
    const odd = Object.assign((_: string) => null, { digestOf: () => "not-a-digest" });
    expect(findingLabel(4, first, throwing)).toBe("finding 4 (digest UNMEASURED)");
    expect(findingLabel(4, first, odd)).toBe("finding 4 (digest UNMEASURED)");
    expect(findingLabel(4, first, Object.assign((_: string) => null, { digestOf: () => "1a2b3c4d5e6f" }))).toBe("finding 4 (digest 1a2b3c4d5e6f)");
  });
});
