/**
 * #3769 — main's CODE-MAP.md described an older tree, so every `scaffold --fix`
 * PR carried (and reverted) a map diff it did not cause.
 *
 * Two halves, one reading. CODE-MAP.md's frontmatter carries
 * `scanned-files: <count> <hash>` for the source files the route scan walks
 * (`sourceFiles`, lib/route-scan.ts):
 *
 *  - the GATE: the committed map's line must equal the line the tree computes,
 *    so a PR that adds, deletes or moves a scanned file regenerates the map;
 *  - the REGENERATION: a map whose line already matches is left byte-for-byte
 *    alone, so a PR that runs `scaffold --fix` for another reason carries no
 *    map diff.
 *
 * What breaks each, so neither is a line in a report:
 *
 * | break | what goes red |
 * |---|---|
 * | the generator writes unconditionally (drop the `Unchanged` branch) | "leaves a map that describes this file set untouched" |
 * | the hash is dropped, count only | "a moved file changes the reading" |
 * | the reading ignores the file set | "adding a scanned file makes the committed map stale" |
 * | the map is stale on the real tree | "the committed CODE-MAP.md describes this tree" |
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { remedyMessage } from "../lib/check-remedy";
import { readScannedFilesLine, scannedFilesLine } from "../lib/generators/code-map";
import { sourceFiles } from "../lib/route-scan";
import { generateCodeMapStep } from "../lib/scaffold/steps";

const REPO = join(import.meta.dir, "..");
const GENERATOR = join(REPO, "scripts", "generate-code-map.ts");

/** The committed map's reading against the tree's; null when they agree. */
function drift(root: string): string | null {
  const committed = readScannedFilesLine(readFileSync(join(root, "CODE-MAP.md"), "utf-8"));
  const scanned = scannedFilesLine(sourceFiles(root));
  return committed === scanned ? null : `CODE-MAP.md says ${committed ?? "no scanned-files line"}, the tree is ${scanned}`;
}

function generate(root: string): void {
  const r = Bun.spawnSync(["bun", GENERATOR, root], { timeout: 60_000 });
  expect(r.exitCode).toBe(0);
}

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "code-map-3769-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "scratch", scripts: { t: "x" } }));
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  return root;
}

describe("#3769 CODE-MAP scanned-files reading", () => {
  test("the committed CODE-MAP.md describes this tree", () => {
    const d = drift(REPO);
    expect(
      d,
      remedyMessage({
        root: REPO,
        check: "CODE-MAP-FILESET",
        violations: d ? [d] : [],
        fix: "run `bun scripts/generate-code-map.ts .` and commit CODE-MAP.md — a scanned file was added, deleted or moved",
      }),
    ).toBeNull();
  });

  test("adding a scanned file makes the committed map stale, and regenerating clears it", () => {
    const root = scratch();
    try {
      generate(root);
      expect(drift(root)).toBeNull();
      writeFileSync(join(root, "src", "b.ts"), "export const b = 2;\n");
      expect(drift(root)).not.toBeNull();
      generate(root);
      expect(drift(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a moved file changes the reading although the count does not", () => {
    const root = scratch();
    try {
      generate(root);
      renameSync(join(root, "src", "a.ts"), join(root, "src", "c.ts"));
      expect(sourceFiles(root).length).toBe(1);
      expect(drift(root)).not.toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a map with no scanned-files line is stale, and regenerating adds it", () => {
    const root = scratch();
    try {
      generate(root);
      const p = join(root, "CODE-MAP.md");
      writeFileSync(p, readFileSync(p, "utf-8").replace(/^scanned-files:.*\n/m, ""));
      expect(drift(root)).toContain("no scanned-files line");
      generate(root);
      expect(drift(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("regeneration leaves a map that describes this file set untouched", () => {
    const root = scratch();
    try {
      generate(root);
      const p = join(root, "CODE-MAP.md");
      // The two lines that change on every run and say nothing about the tree.
      const old = readFileSync(p, "utf-8")
        .replace(/^updated:.*$/m, "updated: 2020-01-01")
        .replace(/^scanned-at-sha:.*$/m, "scanned-at-sha: deadbeef");
      writeFileSync(p, old);
      generate(root);
      expect(readFileSync(p, "utf-8")).toBe(old);
      // `--force` is the way back to a rewrite.
      const forced = Bun.spawnSync(["bun", GENERATOR, root, "--force"], { timeout: 60_000 });
      expect(forced.exitCode).toBe(0);
      expect(readFileSync(p, "utf-8")).not.toBe(old);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the scaffold step reports SKIP, not UPDATED, when the map was left alone", () => {
    const root = scratch();
    try {
      generate(root);
      const p = join(root, "CODE-MAP.md");
      // Old enough that the step's own freshness skip does not fire first.
      writeFileSync(p, readFileSync(p, "utf-8").replace(/^updated:.*$/m, "updated: 2020-01-01"));
      const before = readFileSync(p, "utf-8");
      const actions: string[] = [];
      generateCodeMapStep(root, actions);
      expect(readFileSync(p, "utf-8")).toBe(before);
      expect(actions.join("\n")).toContain("SKIP: CODE-MAP.md (already describes this file set)");
      expect(actions.join("\n")).not.toContain("UPDATED");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a young map that describes another file set is regenerated, not reported fresh", () => {
    const root = scratch();
    try {
      generate(root);
      // The map is young (updated today), then the tree gains a file.
      writeFileSync(join(root, "src", "b.ts"), "export const b = 2;\n");
      expect(drift(root)).not.toBeNull();
      const actions: string[] = [];
      generateCodeMapStep(root, actions);
      expect(actions.join("\n")).not.toContain("still fresh");
      expect(actions.join("\n")).toContain("UPDATED: CODE-MAP.md");
      expect(drift(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
