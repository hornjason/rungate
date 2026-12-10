import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { detectDrift, retiredPaths } from "../scripts/detect-sc-drift";

setDefaultTimeout(30_000);

// #4306: a criterion that retires a file names it, and the deletion that
// satisfies it is what the existence check read as drift.

const ROOT = join(import.meta.dir, "..");
const SPEC = join(ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md");

/** One criterion line of the real spec, so the cases read the text the tick reads. */
function criterionLine(id: string): string {
  const text = require("fs").readFileSync(SPEC, "utf-8") as string;
  const line = text.split("\n").find(l => new RegExp(`^- \\[[ x]\\] ${id}:`).test(l));
  if (!line) throw new Error(`${id} not in the spec`);
  return line.replace(/^- \[[ x]\] [A-Z0-9-]+:\s*/, "");
}

let TEMP_DIR = "";
let TEMP_SPECS = "";

beforeAll(() => {
  TEMP_DIR = mkdtempSync(join(ROOT, ".tmp-sc-drift-retired-"));
  TEMP_SPECS = join(TEMP_DIR, "specs");
  mkdirSync(TEMP_SPECS, { recursive: true });
});

afterAll(() => {
  if (TEMP_DIR && existsSync(TEMP_DIR)) rmSync(TEMP_DIR, { recursive: true });
});

/** Run `detectDrift` over a one-criterion spec in an empty project root. */
function readCriterion(statement: string) {
  writeFileSync(join(TEMP_SPECS, "S.md"), `- [ ] SC-1: ${statement}\n`);
  return detectDrift(TEMP_SPECS, TEMP_DIR);
}

describe("a path a criterion says is gone reads retired, not drifted (#4306)", () => {
  test("the retirement criterion naming five pipeline files: the files it says do not exist are retired", () => {
    const r = readCriterion(criterionLine("CRC-M20"));
    expect(r.drifted.get("S.md")?.map(d => d.path)).toEqual(["lib/ship-mode.ts"]);
    expect(r.retired.get("S.md")?.map(d => d.path)).toEqual([
      "workflows/ship.js",
      "workflows/ship.run.js",
      "workflows/ship-and-heal.js",
      "workflows/batch-ship.js",
      "scripts/build-workflow-launch.ts",
    ]);
  });

  test("the retirement criterion quoting a contains form: the quoted `path contains [...]` form is retired", () => {
    const r = readCriterion(criterionLine("CRC-M21"));
    expect(r.drifted.size).toBe(0);
    expect(r.retired.get("S.md")?.map(d => d.path)).toEqual(["workflows/ship.js"]);
  });

  test("a missing file named any other way still reads DRIFT", () => {
    const r = readCriterion("`lib/gone.ts` exports `thing`");
    expect(r.drifted.get("S.md")?.map(d => d.path)).toEqual(["lib/gone.ts"]);
    expect(r.retired.size).toBe(0);
  });

  test("a path named once as gone and once as required is still drift", () => {
    const r = readCriterion("`lib/gone.ts` does not exist, yet `lib/gone.ts` exports `thing`");
    expect([...new Set(r.drifted.get("S.md")?.map(d => d.path))]).toEqual(["lib/gone.ts"]);
    expect(r.retired.size).toBe(0);
  });

  test("a does-not-exist clause further on does not retire a path in an earlier clause", () => {
    expect(retiredPaths("`lib/a.ts` exports `x` and `lib/b.ts` does not exist")).toEqual(["lib/b.ts"]);
  });

  test("a condition with words between its keyword and the path, and a live quoted form, are no retirement (review round 2)", () => {
    expect(retiredPaths("the check fails if the file `lib/x.ts` does not exist")).toEqual([]);
    expect(retiredPaths("it fails when the sweep finds `lib/x.ts` does not exist")).toEqual([]);
    expect(retiredPaths("the gate must hold `lib/new-gate.ts contains [...]` always")).toEqual([]);
    expect(retiredPaths("CRC-M1 is retired: `lib/new-gate.ts contains [...]`")).toEqual(["lib/new-gate.ts"]);
  });

  test("a path written with a leading ./ is found, so its retirement reads (review round 2)", () => {
    expect(retiredPaths("`./lib/a.ts` does not exist")).toEqual(["lib/a.ts"]);
  });

  test("a condition on the path's absence is no retirement", () => {
    expect(retiredPaths("the check fails if `lib/x.ts` does not exist")).toEqual([]);
    expect(retiredPaths("the check passes when `lib/x.ts` does not exist")).toEqual([]);
  });

  test("a path that exists is no more retired for the criterion saying it does not", () => {
    mkdirSync(join(TEMP_DIR, "lib"), { recursive: true });
    writeFileSync(join(TEMP_DIR, "lib", "here.ts"), "x");
    const r = readCriterion("`lib/here.ts` does not exist");
    expect(r.drifted.size).toBe(0);
    expect(r.retired.size).toBe(0);
  });
});
