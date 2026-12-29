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
import { expandBraces, isPathScoped, rulePaths } from "../scripts/check-instruction-surface";

const ROOT = join(import.meta.dir, "..");

/**
 * A glob that excludes nothing: it is the baseline's launch load under a `paths:` costume.
 * Read after a trailing YAML comment is dropped, brace groups are expanded and a leading
 * `./` or `/` is removed, so `**`, `/**`, `./**\/*`, `{**,*}` and `"**"  # all` all read alike:
 * every segment is only stars.
 */
function matchesEverything(glob: string): boolean {
  const hash = glob.search(/[ \t]#/);
  const bare = (hash < 0 ? glob : glob.slice(0, hash)).trim().replace(/^["']|["']$/g, "");
  return expandBraces(bare).some(g => {
    const segs = g.replace(/^\.?\//, "").split("/").filter(Boolean);
    return segs.length > 0 && segs.every(s => /^\*+$/.test(s));
  });
}

/**
 * The `paths:` entries of a rule's frontmatter; `null` when the key is absent.
 * The list itself is read by `rulePaths`, the reader the launch-surface gate uses
 * (it skips blank and comment lines inside a block list), so the two cannot disagree
 * on what a rule's list holds. A scalar `paths: "lib/**"` is one entry.
 */
function pathsOf(content: string): string[] | null {
  if (!isPathScoped(content)) return null;
  const listed = rulePaths(content);
  if (listed.length > 0) return listed;
  const scalar = content.match(/^paths:[ \t]*([^\s\[#].*)$/m)?.[1];
  return scalar === undefined ? [] : [scalar.trim().replace(/^["']|["']$/g, "")];
}

/** Every mined rule in `rulesDir` that is not scoped, one line each. THE decider for SC-1932. */
function unscopedMinedRules(rulesDir: string, baseline: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const file of readdirSync(rulesDir, { recursive: true }) as string[]) {
    if (!file.endsWith(".md") || baseline.has(file)) continue;
    const paths = pathsOf(readFileSync(join(rulesDir, file), "utf-8"));
    if (paths === null) found.push(`${file}: no \`paths:\` key, so it loads at launch like the baseline`);
    else if (paths.length === 0) found.push(`${file}: \`paths:\` is empty, so it scopes nothing`);
    else if (paths.some(matchesEverything)) found.push(`${file}: \`paths:\` holds ${paths.filter(matchesEverything).join(" ")}, which matches every file`);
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
    put("mined-after-comment.md", 'paths:\n  - "lib/**"\n  # tests too\n  - "**"\n');
    put("mined-after-blank.md", 'paths:\n  - "lib/**"\n\n  - "**"\n');
    put("mined-rooted.md", 'paths:\n  - "/**"\n');
    put("mined-trailing-comment.md", 'paths:\n  - "**"  # every file\n');
    put("mined-braces.md", 'paths:\n  - "{**,*}"\n');
    put("mined-scalar-scoped.md", 'paths: "lib/**"\n');
    put(a, ""); // a baseline rule is exempt: it is meant to load at launch
    const found = unscopedMinedRules(dir, baseline);
    expect(found.map(f => f.split(":")[0]).sort()).toEqual([
      "mined-after-blank.md", "mined-after-comment.md", "mined-all.md", "mined-braces.md",
      "mined-empty.md", "mined-none.md", "mined-rooted.md", "mined-trailing-comment.md",
    ]);
    expect(found.find(f => f.startsWith("mined-all.md"))).toContain("**/*");
  });
});
