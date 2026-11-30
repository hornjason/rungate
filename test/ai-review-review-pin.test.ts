/**
 * ai-review-review-pin.test.ts — `ci.reviewPin` chooses the rungate version
 * the review job runs (#1665, slice 1).
 *
 * Every `bunx rungate@<version>` in the generated `ai-review.yml` used to be the
 * version doing the generating, so a consumer moved to a new reviewer the
 * moment it re-scaffolded, and moving back meant a revert plus a release. The
 * key separates the two: a consumer can stay on a reviewer it trusts, and
 * rolling back is one edit and a re-scaffold (`docs/guides/AI-REVIEW-ROLLBACK.md`).
 *
 * Three readings, each a case below:
 *
 * - **present**: an exact version, and every `bunx rungate@` in the review
 *   job names it and none names the generating version;
 * - **absent**: the generating version, and the workflow says it substituted
 *   it (`.claude/rules/config-access.md`, *Silent Default Substitution*);
 * - **malformed**: refused. A range, a tag or a typo is never read as absent,
 *   because the scaffold falling back to the generating version is exactly the
 *   move the consumer set the key to prevent.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createCiWorkflows, readHarnessVersion } from "../lib/scaffold/steps";
import { AI_REVIEW_WORKFLOW_FILE, reviewPinConfig } from "../lib/scaffold/ai-review-step";

/** A version no release carries, so it can only come from the key. */
const PIN = "0.0.0-review-pin-fixture";
/** A generating version for the reader's own cases, never the real one. */
const GENERATING = "9.9.9-generating-fixture";

const scratch: string[] = [];
afterAll(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

/** A fixture project whose config carries `ci`. */
function project(ci: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-pin-"));
  scratch.push(dir);
  mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
  writeFileSync(
    join(dir, ".claude", "rungate", "config.json"),
    JSON.stringify({ project: "ai-review-pin-fixture", ci }, null, 2) + "\n",
  );
  return dir;
}

/** Scaffold a fixture project's workflows and return its ai-review.yml. */
function generate(ci: Record<string, unknown>): string {
  const dir = project(ci);
  createCiWorkflows(dir, []);
  return readFileSync(join(dir, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "utf-8");
}

/** Every version a `bunx rungate@<v>` in the text names, one per occurrence. */
const pinsIn = (text: string): string[] => [...text.matchAll(/bunx rungate@([^\s'"`]+)/g)].map(m => m[1]);

const generating = readHarnessVersion(join(import.meta.dir, ".."));

describe("#1665: the reader of ci.reviewPin", () => {
  test("a declared exact version is the version, and says it was declared", () => {
    const pin = reviewPinConfig({ reviewPin: "0.8.48" }, GENERATING);
    expect(pin).toMatchObject({ version: "0.8.48", declared: true });
    expect(pin.reason).toContain("ci.reviewPin is 0.8.48");
    expect(pin.reason).toContain(GENERATING);
    expect(reviewPinConfig({ reviewPin: PIN }, GENERATING).version).toBe(PIN);
  });

  test("an absent key is the generating version, and the reason names the key and that version", () => {
    for (const ci of [undefined, { runner: "ubuntu-latest" }]) {
      const pin = reviewPinConfig(ci, GENERATING);
      expect(pin).toMatchObject({ version: GENERATING, declared: false });
      expect(pin.reason).toContain("declares no ci.reviewPin");
      expect(pin.reason).toContain(`rungate@${GENERATING}`);
    }
  });

  test.each([
    ["^0.8.48"], ["~0.8.48"], [">=0.8.48"], ["0.8"], ["0.8.x"], ["latest"], ["v0.8.48"],
    [" 0.8.48"], ["0.8.48 "], ["0.8.48\n"], ["0.8.48 || 0.8.49"], ["08.8.48"], [""],
    [0.8], [48], [true], [null], [["0.8.48"]], [{ version: "0.8.48" }],
  ])("a ci.reviewPin of %p is refused, not read as the generating version", value => {
    expect(() => reviewPinConfig({ reviewPin: value }, GENERATING)).toThrow(/ci\.reviewPin/);
  });

  test.each([["0.8.48"], [["0.8.48"]], [5], [null]])("a ci section of %p is refused, not read as declaring nothing", ci => {
    expect(() => reviewPinConfig(ci, GENERATING)).toThrow(/\bci\b.*object/);
  });
});

describe("#1665: the scaffolded review job runs the version the key names", () => {
  test("present: every bunx rungate@ in ai-review.yml is the pin, and none is the generating version", () => {
    const text = generate({ reviewPin: PIN });
    const pins = pinsIn(text);
    // The four commands the job runs from the package: plan-issues,
    // ai-review-merge-drafts, ai-review-threads and ai-review-findings. A
    // count of zero would make the next line hold for a workflow that runs
    // nothing from the package at all.
    expect(pins.length).toBeGreaterThanOrEqual(4);
    expect(new Set(pins)).toEqual(new Set([PIN]));
    expect(text).not.toContain(`rungate@${generating}`);
  });

  test("absent: every bunx rungate@ is the generating version, and the workflow says it substituted it", () => {
    const text = generate({});
    expect(new Set(pinsIn(text))).toEqual(new Set([generating]));
    expect(text).toContain(reviewPinConfig({}, generating).reason);
  });

  test("a declared pin equal to the generating version runs the same commands as an absent key, without the substitution note", () => {
    const absent = generate({});
    const declared = generate({ reviewPin: generating });
    expect(pinsIn(declared)).toEqual(pinsIn(absent));
    expect(declared).not.toContain(reviewPinConfig({}, generating).reason);
    expect(declared).toContain(reviewPinConfig({ reviewPin: generating }, generating).reason);
  });

  test("malformed: the scaffold refuses, and writes no ai-review.yml at the generating version", () => {
    const dir = project({ reviewPin: "^0.8.48" });
    expect(() => createCiWorkflows(dir, [])).toThrow(/ci\.reviewPin/);
    expect(existsSync(join(dir, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE))).toBe(false);
  });
});
