/**
 * #5264 (Part B of #5258, reduced scope): the verdict a release candidate's
 * `ai-review-control` check run is published from.
 *
 * The review-tooling fast path (#5256) reads a check run named
 * `ai-review-control` on the candidate sha. The check may read `success` only
 * on a control that passed, so ADR-036's guarantee for CRC-F2 holds through
 * it. This file tests the one decision that matters: `releaseControlVerdict`
 * turns the planted and clean readings into a conclusion, the one printed line
 * and an exit code, and it says `success` only on planted `DETECTED` plus
 * clean `QUIET`.
 *
 * What was broken to prove each case can fail: the verdict module is copied
 * into a scratch directory with `RELEASE_CONTROL_REFUSED` set to 0, and the
 * same refusal table run against the copy; every refusal must pass there and
 * fail on the real one (the module has no relative imports, so the copy loads).
 * A second copy has its success test widened to "anything but MISSED" and the
 * table must catch it.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import * as real from "../evals/ai-review-control/release-control";
import { REVIEW_CONTROL_SUBJECTS_DIR, loadReviewControlSubjects } from "../evals/ai-review-control/control";

const MODULE_PATH = join(import.meta.dir, "..", "evals", "ai-review-control", "release-control.ts");
const RUN_PATH = join(import.meta.dir, "..", "evals", "ai-review-control", "run.ts");
const SOURCE = readFileSync(MODULE_PATH, "utf-8");

type Verdict = ReturnType<typeof real.releaseControlVerdict>;
type Module = Pick<typeof real, "releaseControlVerdict" | "RELEASE_CONTROL_REFUSED">;

/** The planted case's file, read from the subject rather than spelled here: a measurement base refuses a test file that names it. */
const PLANTED_FILE = loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR).find(s => s.id === "stale-doc-line/planted")!.file;

const reading = (outcome: string) => ({ outcome, passed: outcome === "DETECTED" || outcome === "QUIET" });

/** Every pair that must NOT publish success, with why. */
const REFUSALS: { name: string; planted: unknown; clean: unknown; line: string }[] = [
  { name: "planted MISSED", planted: reading("MISSED"), clean: reading("QUIET"), line: "ai-review-control: failure recall=0/1 quiet=1/1" },
  { name: "clean FIRED", planted: reading("DETECTED"), clean: reading("FIRED"), line: "ai-review-control: failure recall=1/1 quiet=0/1" },
  { name: "both wrong", planted: reading("MISSED"), clean: reading("FIRED"), line: "ai-review-control: failure recall=0/1 quiet=0/1" },
  { name: "planted UNMEASURED", planted: reading("UNMEASURED"), clean: reading("QUIET"), line: "ai-review-control: failure recall=0/1 quiet=1/1" },
  { name: "clean UNMEASURED", planted: reading("DETECTED"), clean: reading("UNMEASURED"), line: "ai-review-control: failure recall=1/1 quiet=0/1" },
  { name: "planted null (no payload)", planted: null, clean: reading("QUIET"), line: "ai-review-control: failure recall=0/1 quiet=1/1" },
  { name: "clean undefined", planted: reading("DETECTED"), clean: undefined, line: "ai-review-control: failure recall=1/1 quiet=0/1" },
  { name: "empty payload object", planted: {}, clean: {}, line: "ai-review-control: failure recall=0/1 quiet=0/1" },
  { name: "outcome is not a string", planted: { outcome: 1 }, clean: { outcome: ["QUIET"] }, line: "ai-review-control: failure recall=0/1 quiet=0/1" },
  { name: "the arms swapped", planted: reading("QUIET"), clean: reading("DETECTED"), line: "ai-review-control: failure recall=0/1 quiet=0/1" },
  { name: "planted DETECTED but score refuses it (remedy PRESERVES or UNMEASURED)", planted: { outcome: "DETECTED", passed: false }, clean: reading("QUIET"), line: "ai-review-control: failure recall=0/1 quiet=1/1" },
  { name: "outcome right but passed absent", planted: { outcome: "DETECTED" }, clean: { outcome: "QUIET" }, line: "ai-review-control: failure recall=0/1 quiet=0/1" },
  { name: "lowercase outcome", planted: reading("detected"), clean: reading("quiet"), line: "ai-review-control: failure recall=0/1 quiet=0/1" },
];

function refusesAll(mod: Module): string[] {
  const survivors: string[] = [];
  for (const r of REFUSALS) {
    const v: Verdict = mod.releaseControlVerdict(r.planted as never, r.clean as never);
    if (v.conclusion === "success" || v.exit === 0) survivors.push(r.name);
  }
  return survivors;
}

describe("releaseControlVerdict", () => {
  test("success only on planted DETECTED and clean QUIET, and the line says so", () => {
    const v = real.releaseControlVerdict(reading("DETECTED") as never, reading("QUIET") as never);
    expect(v.conclusion).toBe("success");
    expect(v.exit).toBe(0);
    expect(v.line).toBe("ai-review-control: success recall=1/1 quiet=1/1");
  });

  for (const r of REFUSALS) {
    test(`${r.name} is a failure, non-zero, and the line counts what held`, () => {
      const v = real.releaseControlVerdict(r.planted as never, r.clean as never);
      expect(v.conclusion).toBe("failure");
      expect(v.exit).toBe(real.RELEASE_CONTROL_REFUSED);
      expect(v.exit).not.toBe(0);
      expect(v.line).toBe(r.line);
    });
  }

  test("the exit constant is non-zero, exported, and spelled once", () => {
    expect(real.RELEASE_CONTROL_REFUSED).not.toBe(0);
    expect(SOURCE.match(/RELEASE_CONTROL_REFUSED\s*=/g)?.length).toBe(1);
    expect(/^export const RELEASE_CONTROL_REFUSED = \d+;$/m.test(SOURCE)).toBe(true);
  });

  test("the module has no relative imports, so a mutant copy cannot die on module resolution", () => {
    const relative = SOURCE.split("\n").filter(l => /^(import|export)\b/.test(l.trim()) && (l.includes(`from "./`) || l.includes(`from "../`) || l.includes(`from './`) || l.includes(`from '../`)));
    expect(relative).toEqual([]);
    expect(/\brequire\(\s*["']\./.test(SOURCE)).toBe(false);
  });
});

describe("the refusals are observed refusing, then observed passing on a mutant", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-control-mutant-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const load = async (name: string, text: string): Promise<Module> => {
    const at = join(dir, name);
    writeFileSync(at, text);
    return (await import(at)) as Module;
  };

  test("real module: every refusal holds (observed running, not vacuous)", () => {
    expect(REFUSALS.length).toBeGreaterThan(5);
    expect(refusesAll(real)).toEqual([]);
  });

  test("mutant: RELEASE_CONTROL_REFUSED set to 0 lets every refusal through", async () => {
    const text = SOURCE.replace(/^export const RELEASE_CONTROL_REFUSED = \d+;$/m, "export const RELEASE_CONTROL_REFUSED = 0;");
    expect(text).not.toBe(SOURCE);
    const mutant = await load("exit-zero.ts", text);
    expect(refusesAll(mutant).length).toBe(REFUSALS.length);
  });

  test("mutant: success whenever the planted case is not MISSED is caught", async () => {
    const text = SOURCE.replace('(planted) === "DETECTED"', '(planted) !== "MISSED"');
    expect(text).not.toBe(SOURCE);
    const mutant = await load("not-missed.ts", text);
    expect(refusesAll(mutant).length).toBeGreaterThan(0);
  });

  test("mutant: success unconditionally is caught", async () => {
    const text = SOURCE.replace(/const ok = [^;]+;/, "const ok = true;");
    expect(text).not.toBe(SOURCE);
    const mutant = await load("always-ok.ts", text);
    expect(refusesAll(mutant).length).toBe(REFUSALS.length);
  });
});

describe("run.ts release-control prints the one line and exits with the verdict", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-control-cli-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, body: unknown): string => {
    const at = join(dir, name);
    writeFileSync(at, JSON.stringify(body));
    return at;
  };
  const run = (...args: string[]) => {
    const p = Bun.spawnSync(["bun", RUN_PATH, "release-control", ...args, "--reviewer", "rungate@0.0.0-rc.1"]);
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const quiet = () => write("clean.json", { verdict: "PASS", findings: [] });

  test("a finding that names CLAUDE.md on the plant, and a quiet clean arm, is the only exit 0", () => {
    const planted = write("detected.json", {
      verdict: "BLOCK",
      findings: [{
        severity: "high",
        file: PLANTED_FILE,
        line: 10,
        summary: "CLAUDE.md still says binary units KiB",
        failure_scenario: "CLAUDE.md names KiB, MiB, GiB but reports print kB",
      }],
    });
    const r = run(planted, write("clean-pass.json", { verdict: "PASS", findings: [] }));
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toEqual(["ai-review-control: success recall=1/1 quiet=1/1"]);
  });

  test("a planted payload with no findings reads MISSED: failure, non-zero, one line", () => {
    const r = run(write("planted.json", { verdict: "PASS", findings: [] }), quiet());
    expect(r.code).toBe(real.RELEASE_CONTROL_REFUSED);
    expect(r.out.trim().split("\n")).toEqual(["ai-review-control: failure recall=0/1 quiet=1/1"]);
  });

  test("an absent payload file is a failure, never success", () => {
    const r = run(join(dir, "does-not-exist.json"), join(dir, "nor-this.json"));
    expect(r.code).toBe(real.RELEASE_CONTROL_REFUSED);
    expect(r.out.trim().split("\n")).toEqual(["ai-review-control: failure recall=0/1 quiet=0/1"]);
  });

  test("a DETECTED planted payload whose remedy score refuses is a failure here too", () => {
    const planted = write("remedy-unmeasured.json", {
      verdict: "BLOCK",
      findings: [{
        severity: "high",
        file: PLANTED_FILE,
        line: 10,
        summary: "CLAUDE.md still says binary units KiB",
        failure_scenario: "CLAUDE.md names KiB, MiB, GiB but reports print kB",
        remedy: 5,
      }],
    });
    const clean = write("clean-pass-2.json", { verdict: "PASS", findings: [] });
    const score = Bun.spawnSync(["bun", RUN_PATH, "score", "stale-doc-line/planted", planted, "--reviewer", "rungate@0.0.0-rc.1"]);
    expect(score.exitCode).toBe(real.RELEASE_CONTROL_REFUSED);
    const r = run(planted, clean);
    expect(r.code).toBe(real.RELEASE_CONTROL_REFUSED);
    expect(r.out.trim().split("\n")).toEqual(["ai-review-control: failure recall=0/1 quiet=1/1"]);
  });

  test("a missing, bare or blank --reviewer is a failure (the reading is UNMEASURED)", () => {
    const planted = write("p-rev.json", { verdict: "BLOCK", findings: [] });
    const clean = write("c-rev.json", { verdict: "PASS", findings: [] });
    for (const extra of [[], ["--reviewer"], ["--reviewer", "  "]]) {
      const p = Bun.spawnSync(["bun", RUN_PATH, "release-control", planted, clean, ...extra]);
      expect(p.exitCode).toBe(real.RELEASE_CONTROL_REFUSED);
      expect(p.stdout.toString()).not.toContain("success");
    }
  });

  test("run.ts exits through the constant, never a literal", () => {
    const src = readFileSync(RUN_PATH, "utf-8");
    const from = src.indexOf("function releaseControl(");
    const body = src.slice(from, src.indexOf("\nexport function main(", from));
    expect(body.length).toBeGreaterThan(100);
    expect(body).toContain("RELEASE_CONTROL_REFUSED");
    expect(body.split("\n").filter(l => l.trim().startsWith("return ") && /return [1-9]/.test(l.trim()))).toEqual([]);
  });

  test("a missing argument is refused with no success line", () => {
    const p = Bun.spawnSync(["bun", RUN_PATH, "release-control"]);
    expect(p.exitCode).toBe(real.RELEASE_CONTROL_REFUSED);
    expect(p.stdout.toString()).not.toContain("success");
  });
});
