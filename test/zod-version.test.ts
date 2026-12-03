/**
 * #3057 — rungate depends on a zod with no open advisory.
 * GHSA-mrhx-c7xc-m3w5 affects zod < 4.6.6 and no 3.x release fixes it, so a
 * consumer that installs rungate inherits a high advisory unless the declared
 * range itself floors at the fixed release.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ResolvedConfigSchema } from "../lib/config-loader";

const ROOT = join(import.meta.dir, "..");
const FIXED = [4, 6, 6];

function parse(v: string): number[] {
  const m = v.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) throw new Error(`no version in ${JSON.stringify(v)}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}
function atLeast(a: number[], b: number[]): boolean {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}

describe("zod has no open advisory (#3057)", () => {
  test("package.json declares a zod range that floors at the fixed release", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const range: string = pkg.dependencies.zod;
    // Every alternative of a `||` range must floor at the fixed release.
    for (const alt of range.split("||")) expect(atLeast(parse(alt), FIXED)).toBe(true);
  });

  test("a range with a lower alternative fails the floor", () => {
    const alts = "^4.6.6 || ^3.25.76".split("||");
    expect(alts.every(a => atLeast(parse(a), FIXED))).toBe(false);
  });

  test("the installed zod is at or above the fixed release", () => {
    const installed = JSON.parse(readFileSync(join(ROOT, "node_modules/zod/package.json"), "utf8"));
    expect(atLeast(parse(installed.version), FIXED)).toBe(true);
  });

  test("the comparison can fail: 3.25.76 is below the fixed release", () => {
    expect(atLeast(parse("^3.25.76"), FIXED)).toBe(false);
    expect(atLeast(parse("4.6.5"), FIXED)).toBe(false);
  });

  // zod 4 runs a default inside `.partial()`; zod 3 did not. An absent
  // schemaVersion must stay absent in the resolved shape, or a config that
  // never declared one reads as declaring 1.
  test("a partial resolved config does not invent schemaVersion", () => {
    const parsed = ResolvedConfigSchema.safeParse({});
    expect(parsed.success).toBe(true);
    if (parsed.success) expect("schemaVersion" in parsed.data).toBe(false);
  });
});
