/**
 * ai-review-waiver.test.ts — the waiver route lands FAIL-CLOSED (#4187).
 *
 * The matching logic was split out of this change on the Decisions ruling of
 * 2026-12-10; what ships is the CLI and the wiring, and a decision that
 * refuses every read. The mutant at the bottom turns the refusal into a
 * waiver and must be seen to change the CLI's exit.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AI_REVIEW_WAIVER_NOT_SHIPPED, decideWaiver } from "../lib/ai-review-waiver";

const ROOT = join(import.meta.dir, "..");
const ARGS = ["--repo", "o/r", "--pr", "9", "--head-sha", "abc", "--merge-sha", "def"];

function run(script: string) {
  const r = Bun.spawnSync(["bun", script, ...ARGS], { stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString() };
}

describe("decideWaiver is fail-closed (#4187)", () => {
  test("refuses and says the logic is not shipped", () => {
    expect(decideWaiver()).toEqual({ waive: false, failed: "a", reason: AI_REVIEW_WAIVER_NOT_SHIPPED });
    expect(AI_REVIEW_WAIVER_NOT_SHIPPED).toContain("#4190");
  });

  test("the CLI exits non-zero with one REFUSE line and makes no network call", () => {
    const r = run(join(ROOT, "scripts", "ai-review-waiver.ts"));
    expect(r.code).toBe(1);
    expect(r.out.trim().split("\n")).toHaveLength(1);
    expect(r.out).toContain("ai-review-waiver: REFUSE a:");
    expect(readFileSync(join(ROOT, "scripts", "ai-review-waiver.ts"), "utf8")).not.toContain("fetch(");
  });
});

describe("a mutant that lets the decision waive", () => {
  test("the refusal appears once, and the mutant CLI exits 0 where the real one exits 1", () => {
    const lib = readFileSync(join(ROOT, "lib", "ai-review-waiver.ts"), "utf8");
    const anchor = "return { waive: false, failed: \"a\", reason: AI_REVIEW_WAIVER_NOT_SHIPPED };";
    expect(lib.split(anchor).length - 1).toBe(1);
    const cli = readFileSync(join(ROOT, "scripts", "ai-review-waiver.ts"), "utf8");
    const dir = mkdtempSync(join(tmpdir(), "ai-review-waiver-mutant-"));
    try {
      writeFileSync(join(dir, "lib.ts"), lib.replace(anchor, 'return { waive: true, summary: "mutant" };'));
      writeFileSync(join(dir, "cli.ts"), cli.replace("../lib/ai-review-waiver", "./lib"));
      const m = run(join(dir, "cli.ts"));
      expect(m.code).toBe(0);
      expect(m.out).toContain("ai-review-waiver: WAIVE mutant");
      expect(run(join(ROOT, "scripts", "ai-review-waiver.ts")).code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
