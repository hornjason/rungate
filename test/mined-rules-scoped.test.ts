/**
 * Covers SC-1932 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md, #5301): every mined rule
 * carries a `paths:` list scoped to the code it governs.
 *
 * A mined rule is any `.claude/rules/*.md` the baseline render does not write
 * (the spec's "There is no human-authored tier": what is not baseline template is
 * mined content). The baseline names come from the real render, so a template added
 * later is baseline automatically and a hand-added rule is mined automatically.
 * A mined rule with no `paths:` loads at launch like the baseline (a "mined" rule
 * that costs launch context); an empty list or a glob matching every file scopes
 * nothing. Both are refused here, and the check runs over this repository's own rules.
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { generateScopedRules } from "../lib/generators/agents-md";
import { scanProject } from "../lib/scanner";

const ROOT = join(import.meta.dir, "..");

/** A glob that excludes nothing: it is the baseline's launch load under a `paths:` costume. */
const MATCH_ALL = new Set(["*", "**", "**/*", "./**", "./**/*", "*/**", "**/**"]);

/** The `paths:` entries of a rule's frontmatter; `null` when the key is absent. */
function pathsOf(content: string): string[] | null {
  const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1];
  if (fm === undefined) return null;
  const lines = fm.split(/\r?\n/);
  const at = lines.findIndex(l => /^paths:/.test(l));
  if (at < 0) return null;
  const inline = lines[at].replace(/^paths:\s*/, "").trim();
  if (inline.startsWith("[")) {
    return inline.slice(1, inline.lastIndexOf("]")).split(",").map(s => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  }
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    const m = l.match(/^\s+-\s*(.*)$/);
    if (!m) break;
    out.push(m[1].trim().replace(/^["']|["']$/g, ""));
  }
  return out;
}

/** Every mined rule in `rulesDir` that is not scoped, one line each. THE decider for SC-1932. */
function unscopedMinedRules(rulesDir: string, baseline: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const file of readdirSync(rulesDir, { recursive: true }) as string[]) {
    if (!file.endsWith(".md") || baseline.has(file)) continue;
    const paths = pathsOf(readFileSync(join(rulesDir, file), "utf-8"));
    if (paths === null) found.push(`${file}: no \`paths:\` key, so it loads at launch like the baseline`);
    else if (paths.length === 0) found.push(`${file}: \`paths:\` is empty, so it scopes nothing`);
    else if (paths.some(p => MATCH_ALL.has(p))) found.push(`${file}: \`paths:\` holds ${paths.filter(p => MATCH_ALL.has(p)).join(" ")}, which matches every file`);
  }
  return found;
}

let bare = "";
let baseline = new Set<string>();
beforeAll(() => {
  bare = mkdtempSync(join(tmpdir(), "mined-rules-scoped-"));
  writeFileSync(join(bare, "package.json"), JSON.stringify({ name: "bare-project" }));
  baseline = new Set(generateScopedRules(scanProject(bare)).map(r => r.filename));
});
afterAll(() => rmSync(bare, { recursive: true, force: true }));

describe("SC-1932: every mined rule carries a paths list scoped to the code it governs", () => {
  test("SC-1932: no rule in this repository's .claude/rules outside the baseline lacks a scoped paths list", () => {
    expect(baseline.size, "the baseline render was empty, so every rule would read as mined").toBeGreaterThan(5);
    const found = unscopedMinedRules(join(ROOT, ".claude", "rules"), baseline);
    expect(found, `unscoped mined rules:\n${found.join("\n")}`).toEqual([]);
  });

  test("SC-1932: the check can fail: a mined rule with no, empty or match-all paths is found, a scoped one and a baseline one are not", () => {
    const dir = join(bare, "rules");
    mkdirSync(dir, { recursive: true });
    const [a] = [...baseline];
    const put = (name: string, fm: string) => writeFileSync(join(dir, name), `---\ndescription: x\n${fm}---\n\nbody\n`);
    put("mined-none.md", "");
    put("mined-empty.md", "paths: []\n");
    put("mined-all.md", 'paths:\n  - "lib/**"\n  - "**/*"\n');
    put("mined-scoped.md", 'paths:\n  - "lib/**"\n');
    put("mined-inline.md", 'paths: ["gates/**"]\n');
    put(a, ""); // a baseline rule is exempt: it is meant to load at launch
    const found = unscopedMinedRules(dir, baseline);
    expect(found.map(f => f.split(":")[0]).sort()).toEqual(["mined-all.md", "mined-empty.md", "mined-none.md"]);
    expect(found.find(f => f.startsWith("mined-all.md"))).toContain("**/*");
  });
});
