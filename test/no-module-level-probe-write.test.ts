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
const WRITE_CALL =
  /^(?:const \w+ = |let \w+ = |await |void )?(?:Bun\.write|(?:fs\.|fsp\.)?(?:writeFileSync|writeFile|appendFileSync|appendFile|copyFileSync|copyFile|cpSync|renameSync|mkdirSync|symlinkSync))\(/;
/** A path name or identifier that marks the write as a mutant or probe. */
const PROBE_NAME = /mutant|stale-probe|STALE_PROBE|probe\.ts/i;
/** A call this long is no call: stop reading it, so an unclosed one cannot swallow the file. */
const MAX_STATEMENT_LINES = 12;

/** A line that ends the statement: it ends in `;`, ignoring trailing space. */
function endsStatement(line: string): boolean {
  return line.trimEnd().endsWith(";");
}

/**
 * Statements written at column 0 (module scope, outside any describe, test or
 * hook) that write a path named like a mutant or probe. Returns "line N: text".
 * A call can span lines: its statement runs to the first line ending in `;`,
 * so a path on a continuation line is still read. Only column 0 is read:
 * a write indented inside a `describe` body also runs at collection time, but
 * so does any indented code in a test file's helpers, and a line-based scan
 * cannot tell those apart, so `describe` bodies are out of this guard's reach.
 */
export function moduleLevelProbeWrites(source: string): string[] {
  const lines = source.split("\n");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!WRITE_CALL.test(lines[i])) continue;
    let end = i;
    while (end < lines.length - 1 && end - i < MAX_STATEMENT_LINES && !endsStatement(lines[end])) end++;
    const statement = lines.slice(i, end + 1).join("\n");
    if (PROBE_NAME.test(statement)) found.push(`line ${i + 1}: ${lines[i].trim()}`);
  }
  return found;
}

/** Every `*.test.ts` under `dir`, recursively. */
function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...testFiles(p));
    else if (e.name.endsWith(".test.ts")) out.push(p);
  }
  return out;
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

    // The spellings a bare `writeFileSync(` match would miss.
    for (const call of [
      'fs.writeFileSync("lib/zz-mutant-1.ts", "x");',
      'const r = writeFileSync("lib/zz-mutant-1.ts", "x");',
      'await Bun.write("lib/zz-mutant-1.ts", "x");',
      'await writeFile("lib/zz-mutant-1.ts", "x");',
      'cpSync("a.ts", "lib/zz-mutant-1.ts");',
    ]) {
      expect(moduleLevelProbeWrites(call), call).toHaveLength(1);
    }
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

  test("no test file under test/ or gates/ holds one", () => {
    const files = testFiles(TEST_DIR).concat(testFiles(join(TEST_DIR, "..", "gates")));
    // A scan that read nothing would pass vacuously; test/unit/ is one subfolder it must reach.
    expect(files.length, "the scan found no test files").toBeGreaterThan(50);
    expect(files.some(f => f.includes("/unit/")), "the scan did not reach test/unit/").toBe(true);
    const offenders: string[] = [];
    for (const f of files) {
      for (const hit of moduleLevelProbeWrites(readFileSync(f, "utf8"))) {
        offenders.push(`${f.slice(join(TEST_DIR, "..").length + 1)} ${hit}`);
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
