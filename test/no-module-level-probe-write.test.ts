import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";

/**
 * No test file writes a mutant or probe into the tree at module load (#4827).
 *
 * bun runs a module's top level while it collects every file, before any file's
 * hooks run. A write there puts one more file in the repository tree for every
 * test file that runs earlier in an unsharded `bun test`, so a test that counts
 * the tree (code-map-scan-reading read 621 against 622) fails for a reason that
 * sits in another file. #4808 added four such writes; each moved into a
 * `beforeAll`. This guard refuses the next one.
 *
 * `moduleLevelProbeWrites` is the single deciding function: the scan below and
 * the planted-source cases both call it, so a mutation of it fails both.
 */

const TEST_DIR = import.meta.dir;

/** Calls that put a file or directory into the tree. */
const WRITE_CALL = /^(?:writeFileSync|appendFileSync|copyFileSync|renameSync|mkdirSync|symlinkSync)\(/;
/** A path name or identifier that marks the write as a mutant or probe. */
const PROBE_NAME = /mutant|probe/i;

/**
 * Statements written at column 0 (module scope, outside any describe, test or
 * hook) that write a path named like a mutant or probe. Returns "line N: text".
 * A call can span lines: its statement runs to the first column-0 line that
 * closes it, so a path on a continuation line is still read.
 */
export function moduleLevelProbeWrites(source: string): string[] {
  const lines = source.split("\n");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!WRITE_CALL.test(lines[i])) continue;
    let end = i;
    while (end < lines.length - 1 && !/\)\s*;?\s*(\/\/.*)?$/.test(lines[end]) ) end++;
    const statement = lines.slice(i, end + 1).join("\n");
    if (PROBE_NAME.test(statement)) found.push(`line ${i + 1}: ${lines[i].trim()}`);
  }
  return found;
}

describe("#4827: no test file plants a mutant or probe at module load", () => {
  test("the decider sees a module-level write of a mutant or probe path", () => {
    const planted = [
      'import { writeFileSync } from "fs";',
      'const STALE_PROBE = "scripts/.x.stale-probe.mutant.ts";',
      'writeFileSync(STALE_PROBE, "// left by a killed run\\n");',
    ].join("\n");
    expect(moduleLevelProbeWrites(planted)).toEqual(['line 3: writeFileSync(STALE_PROBE, "// left by a killed run\\n");']);

    const literal = ['writeFileSync("lib/zz-mutant-1.ts", "x");'].join("\n");
    expect(moduleLevelProbeWrites(literal)).toHaveLength(1);

    const spanning = ["writeFileSync(", '  join(ROOT, "a.stale-probe.ts"),', '  "x",', ");"].join("\n");
    expect(moduleLevelProbeWrites(spanning)).toHaveLength(1);
  });

  test("the decider passes a write inside a hook, and a module-level write of an ordinary path", () => {
    const inHook = [
      "beforeAll(() => {",
      '  writeFileSync(STALE_PROBE, "// left by a killed run\\n");',
      "});",
    ].join("\n");
    expect(moduleLevelProbeWrites(inHook)).toEqual([]);

    const ordinary = ['writeFileSync(join(tmpdir(), "fixture.json"), "{}");'].join("\n");
    expect(moduleLevelProbeWrites(ordinary)).toEqual([]);
  });

  test("no test file in test/ holds one", () => {
    const files = readdirSync(TEST_DIR).filter(f => f.endsWith(".test.ts"));
    // A scan that read nothing would pass vacuously.
    expect(files.length, "the scan found no test files").toBeGreaterThan(50);
    const offenders: string[] = [];
    for (const f of files) {
      for (const hit of moduleLevelProbeWrites(readFileSync(join(TEST_DIR, f), "utf8"))) {
        offenders.push(`test/${f} ${hit}`);
      }
    }
    expect(
      offenders,
      "a module-level write of a mutant or probe shows in the tree of every test file that runs earlier; " +
        "move it into a beforeAll registered before the file's sweep (#4827)",
    ).toEqual([]);
  });

  test("the four files #4808 changed are scanned and clean", () => {
    for (const f of [
      "tree-under-test.test.ts",
      "record-build-commit.test.ts",
      "suite-verdict-binding.test.ts",
      "bun-test-path-guard.test.ts",
    ]) {
      const src = readFileSync(join(TEST_DIR, f), "utf8");
      expect(src, `${f} no longer writes a stale probe, so its #4802 case is vacuous`).toMatch(/left by a killed run/);
      expect(moduleLevelProbeWrites(src), f).toEqual([]);
    }
  });
});
