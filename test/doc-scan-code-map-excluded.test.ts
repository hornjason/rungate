/**
 * Covers SC-1944 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md), #4748:
 * `CODE-MAP.md` is excluded from constraint sources.
 *
 * The map is generated: a sentence in it describes the tree at one sha, so a
 * rule mined from it cites a generated line as the repository's own
 * constraint. The root scan planned every `*.md`, the map included, and the
 * folder walk planned one found in a walked folder.
 */

import { describe, test, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, existsSync, mkdtempSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, relative } from "path";
import { planDocScan } from "../lib/doc-scan-targets";
import * as targets from "../lib/doc-scan-targets";
import { extractConstraints } from "../scripts/extract-constraints";

setDefaultTimeout(30_000);

const RULE = "# map\n\n- The runner MUST refuse an unsigned payload.\n";

let root: string;

function doc(rel: string, body = RULE): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function scanned(): string[] {
  return planDocScan(root).files.map(f => relative(root, f)).sort();
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "rg-4748-")); });
afterEach(() => { if (existsSync(root)) rmSync(root, { recursive: true, force: true }); });

describe("SC-1944: CODE-MAP.md is excluded from constraint sources", () => {
  test("a root CODE-MAP.md is left out while the same text under another name is planned", () => {
    doc("CODE-MAP.md");
    doc("CONTROL-MAP.md");
    const files = scanned();
    expect(files).toContain("CONTROL-MAP.md");
    expect(files).not.toContain("CODE-MAP.md");
  });

  test("a CODE-MAP.md inside a walked folder is left out too", () => {
    doc("docs/CODE-MAP.md");
    doc("docs/CONTROL-MAP.md");
    const files = scanned();
    expect(files).toContain(join("docs", "CONTROL-MAP.md"));
    expect(files).not.toContain(join("docs", "CODE-MAP.md"));
  });

  test("the name matches without regard to case", () => {
    doc("Code-Map.md");
    doc("docs/code-map.md");
    doc("CONTROL-MAP.md");
    const files = scanned();
    expect(files).toContain("CONTROL-MAP.md");
    expect(files.filter(f => f.toLowerCase().endsWith("code-map.md"))).toEqual([]);
  });

  test("a symlink to the map, under another name, is left out; a folder named like it is still walked", () => {
    doc("CODE-MAP.md");
    mkdirSync(join(root, "docs"), { recursive: true });
    symlinkSync(join(root, "CODE-MAP.md"), join(root, "docs", "map.md"));
    symlinkSync(join(root, "CODE-MAP.md"), join(root, "alias.md"));
    doc("docs/CODE-MAP.md/inner.md");
    const files = scanned();
    expect(files).not.toContain("alias.md");
    expect(files).not.toContain(join("docs", "map.md"));
    expect(files).not.toContain("CODE-MAP.md");
    expect(files).toContain(join("docs", "CODE-MAP.md", "inner.md"));
  });

  test("extractConstraints mines nothing from the map and still mines the control", async () => {
    doc("CODE-MAP.md");
    doc("CONTROL-MAP.md");
    const result = await extractConstraints(root);
    const sources = result.candidates.map(c => c.source);
    expect(sources.some(s => s.includes("CONTROL-MAP.md")), "the control produced no candidate").toBe(true);
    expect(sources.filter(s => s.includes("CODE-MAP.md"))).toEqual([]);
  });

  test("on this repository the map is on disk and absent from the plan", () => {
    const repo = join(import.meta.dir, "..");
    expect(existsSync(join(repo, "CODE-MAP.md"))).toBe(true);
    const plan = planDocScan(repo);
    expect(plan.files.length).toBeGreaterThan(0);
    expect(plan.files.filter(f => f.toLowerCase().endsWith("code-map.md"))).toEqual([]);
  });

  test("the exclusion list holds CODE-MAP.md", () => {
    expect(targets.SCAN_EXCLUDE_FILES).toContain("CODE-MAP.md");
  });
});
