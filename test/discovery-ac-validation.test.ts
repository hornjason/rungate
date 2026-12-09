/**
 * One AC-evidence validator, defined once (#669)
 *
 * This file used to drive `workflows/ship.js`'s inlined copy of the AC rules
 * over a parity matrix against `ACSchema` (#269), and to read the Discovery
 * prompt out of the workflow. Those tests read the ship pipeline, which
 * ADR-051 retires (CRC-M21), and went with it. What stays reads no workflow:
 * no source file outside `lib/evidence-satisfiability.ts` may define a second
 * clause of the evidence decider.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const REPO_ROOT = join(import.meta.dir, "..");

describe("#669: one AC-evidence validator, and it is not duplicated", () => {
  const SOURCE_DIRS = ["lib", "gates", "workflows", "scripts", "hooks"];

  /** Every source file a second copy could hide in. */
  const sources = (): string[] => {
    const out: string[] = [];
    for (const dir of SOURCE_DIRS) {
      for (const f of new Bun.Glob(`${dir}/**/*.{ts,js}`).scanSync(REPO_ROOT)) {
        if (f.endsWith(".test.ts")) continue;
        out.push(f);
      }
    }
    return out;
  };

  test("each clause of the decider is defined exactly once, in one module", () => {
    const files = sources();
    // Vacuity: a scan that read nothing agrees with every claim about what it
    // did not find.
    expect(files.length, "the source scan read nothing").toBeGreaterThan(50);

    const bindings = [
      "satisfiabilityRefusal",
      "unitDisagreementRefusal",
      "absentLiteralRefusal",
      "unknownFlagRefusal",
      "countedQuantity",
    ];
    const definitions: Record<string, string[]> = {};
    for (const f of files) {
      const src = readFileSync(join(REPO_ROOT, f), "utf-8");
      for (const b of bindings) {
        if (new RegExp(`function ${b}\\b`).test(src)) (definitions[b] ??= []).push(f);
      }
    }
    for (const b of bindings) {
      expect(definitions[b] ?? [], `${b} is not defined exactly once`).toEqual([
        "lib/evidence-satisfiability.ts",
      ]);
    }
  });
});
