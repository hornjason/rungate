/**
 * SC-190 — the discrete instructions an agent loads at launch count under 150.
 *
 * A discrete instruction is one list item (bullet or numbered) outside
 * frontmatter and code fences. Prose is not counted: SC-17 measures AGENTS.md
 * lines and SC-139 the Rules words. Always-loaded means `AGENTS.md`,
 * `CLAUDE.md` and every `.claude/rules/*.md` with no `paths:` key, read through
 * `isPathScoped`, the one reader of that key.
 *
 * The consumer half renders the two generators over an empty temp root, so no
 * file or package.json on this machine reaches it.
 *
 * Not counted: agent briefs (they load when their agent is spawned) and a
 * user's own global instructions (outside the repository).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { generateAgentsMd, generateScopedRules } from "../lib/generators/agents-md";
import { mockProjectScan } from "../lib/generators/types";
import { isPathScoped, ruleBody } from "../scripts/check-instruction-surface";

const CAP = 150;
const REPO = join(import.meta.dir, "..");
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "always-loaded-count-"));
  roots.push(dir);
  return dir;
}

/** List items of one file's text, outside frontmatter and code fences. */
function listItems(text: string): number {
  let n = 0;
  let fenced = false;
  for (const line of ruleBody(text).split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced && /^\s*(?:[-*+]|\d+[.)])\s+\S/.test(line)) n++;
  }
  return n;
}

/** The count over the launch files under `root`: AGENTS.md, CLAUDE.md, unscoped rules. */
function launchCount(root: string): number {
  let total = 0;
  for (const f of ["AGENTS.md", "CLAUDE.md"]) {
    const p = join(root, f);
    if (existsSync(p)) total += listItems(readFileSync(p, "utf-8"));
  }
  // Walked recursively, as measureSurface does: Claude Code discovers nested rule files.
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".md")) {
        const text = readFileSync(p, "utf-8");
        if (!isPathScoped(text)) total += listItems(text);
      }
    }
  };
  walk(join(root, ".claude", "rules"));
  return total;
}

function writeRule(root: string, name: string, content: string): void {
  const p = join(root, ".claude", "rules", name);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

const items = (n: number) => Array.from({ length: n }, (_, i) => `- item ${i}\n`).join("");

describe("SC-190: the always-loaded instructions count under 150", () => {
  test("control: the reader counts list items and leaves out frontmatter, code fences and scoped rules", () => {
    const root = tempRoot();
    writeFileSync(join(root, "AGENTS.md"), "# t\n\n- one\n- two\n\nprose\n\n1. three\n");
    writeRule(
      root,
      "loaded.md",
      "---\ndescription: d\ntags:\n  - not-an-instruction\n---\n\n- four\n\n```\n- fenced\n- fenced\n```\n\n- five\n",
    );
    writeRule(root, "scoped.md", `---\ndescription: d\npaths:\n  - "lib/**"\n---\n\n${items(40)}`);
    writeFileSync(join(root, "CLAUDE.md"), "- six\n");
    writeRule(root, "sub/nested.md", "---\ndescription: d\n---\n\n- seven\n");
    expect(launchCount(root)).toBe(7);
  });

  test("SC-190: this repository and a generated consumer each carry at least one and fewer than 150", () => {
    for (const f of ["AGENTS.md", "CLAUDE.md"]) expect(existsSync(join(REPO, f)), `${f} is read`).toBe(true);
    const repo = launchCount(REPO);
    expect(repo).toBeGreaterThanOrEqual(1);
    expect(repo).toBeLessThan(CAP);

    const root = tempRoot();
    const scan = mockProjectScan({ root });
    writeFileSync(join(root, "AGENTS.md"), generateAgentsMd(scan, "2026-01-01"));
    for (const r of generateScopedRules(scan)) writeRule(root, r.filename, r.content);
    const consumer = launchCount(root);
    expect(consumer).toBeGreaterThanOrEqual(1);
    expect(consumer).toBeLessThan(CAP);
  });

  test("the cap can fail: an unscoped rule of 150 items reads at the cap", () => {
    const root = tempRoot();
    writeRule(root, "big.md", `---\ndescription: d\n---\n\n${items(CAP)}`);
    expect(launchCount(root)).toBeGreaterThanOrEqual(CAP);
  });
});
