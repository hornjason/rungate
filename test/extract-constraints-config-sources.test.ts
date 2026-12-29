/**
 * SC-1943: Makefile targets, `package.json` scripts and CI workflow files are scanned for constraints alongside markdown
 *
 * (#5305, RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md `### Sources`.)
 *
 * Reading of "Makefile targets": the COMMENT lines of a Makefile (and of a
 * workflow), recipes excluded. A recipe is a command, not a stated
 * constraint, and scanning it would flood the backlog HYGIENE-6 counts. For
 * `package.json` it is the string values under `scripts` plus `"//"` comment
 * keys. Each fixture below plants one phrase on each side of that line.
 */
import { describe, expect, test } from "bun:test";
import {
  linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { planConfigSources, planDocScan } from "../lib/doc-scan-targets";
import { extractConstraints } from "../scripts/extract-constraints";

const REPO_ROOT = join(import.meta.dir, "..");

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "rg-5305-"));
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(dir, "Makefile"),
    [
      "# Build targets.",
      "# - Release must run make check first, or the tag is unsafe.",
      "release:",
      "\t@echo you must never tag from a dirty tree, ever",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "fixture",
      description: "Never read this description as a constraint, ever.",
      scripts: {
        lint: "echo always run lint only on staged files",
        build: "tsc",
      },
      "//": "Do not remove the prepack hook; it builds dist.",
    }, null, 2),
  );
  writeFileSync(
    join(dir, ".github", "workflows", "deploy.yml"),
    [
      "name: ci",
      "# Do not remove this job; it gates the merge.",
      "jobs:",
      "  test:",
      "    steps:",
      "      - run: echo you must never skip the unit suite, ever",
      "",
    ].join("\n"),
  );
  return dir;
}

async function sources(dir: string): Promise<string[]> {
  const result = await extractConstraints(dir, { apply: false });
  return result.candidates.map(c => c.source).sort();
}

describe("SC-1943: build and CI files are read for constraints", () => {
  test("SC-1943: a Makefile comment, a package script, a // key and a workflow comment each reach the backlog", async () => {
    const dir = project();
    try {
      const result = await extractConstraints(dir, { apply: false });
      const bySource = new Map(result.candidates.map(c => [c.source, c.rule]));

      expect(bySource.get("Makefile:2"), "Makefile comment line 2").toContain("must run make check first");
      expect(bySource.get("package.json:5"), "the scripts.lint value, at its own line").toContain("only on staged files");
      expect(bySource.get("package.json:8"), "the // comment key, at its own line").toContain("Do not remove the prepack hook");
      expect(bySource.get(".github/workflows/deploy.yml:2"), "workflow comment").toContain("Do not remove this job");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: a recipe line, a run step and a package description are not read", async () => {
    const dir = project();
    try {
      const rules = (await extractConstraints(dir, { apply: false })).candidates.map(c => c.rule.toLowerCase());
      expect(rules.some(r => r.includes("dirty tree")), "a Makefile recipe was read").toBe(false);
      expect(rules.some(r => r.includes("unit suite")), "a workflow run step was read").toBe(false);
      expect(rules.some(r => r.includes("this description")), "package.json description was read").toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: the plan lists the sources apart from the markdown, and coverage counts them", async () => {
    const dir = project();
    try {
      const plan = planDocScan(dir);
      expect(plan.files, "config files leaked into the markdown list that feeds staleness").toEqual([]);
      expect(plan.configSources.map(f => f.slice(dir.length + 1)).sort())
        .toEqual([".github/workflows/deploy.yml", "Makefile", "package.json"]);
      const { coverage } = await extractConstraints(dir, { apply: false });
      expect(coverage.planned).toBe(3);
      expect(coverage.read).toBe(3);
      expect(coverage.unread).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: a project with no Makefile and no workflows plans none, and is not unmeasured", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-5305-"));
    try {
      writeFileSync(join(dir, "package.json"), "{}");
      const plan = planDocScan(dir);
      expect(plan.configSources.map(f => f.slice(dir.length + 1))).toEqual(["package.json"]);
      expect(plan.unmeasured).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: a malformed package.json is named in coverage.unread, not read as empty", async () => {
    const dir = project();
    try {
      writeFileSync(join(dir, "package.json"), "{ not json");
      const { coverage } = await extractConstraints(dir, { apply: false });
      expect(coverage.planned).toBe(3);
      expect(coverage.read, "a file that failed to parse was counted as read").toBe(2);
      expect(coverage.unread.map(u => u.file)).toEqual(["package.json"]);
      expect(coverage.unread[0]!.reason).toBe("SyntaxError");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: CRLF line endings and a BOM do not hide a file that is counted as read", async () => {
    const dir = project();
    try {
      writeFileSync(join(dir, "Makefile"), "# Build.\r\n# - Release must run make check first.\r\n");
      writeFileSync(join(dir, "package.json"), "﻿" + readFileSync(join(dir, "package.json"), "utf-8"));
      const result = await extractConstraints(dir, { apply: false });
      const bySource = new Map(result.candidates.map(c => [c.source, c.rule]));
      expect(bySource.get("Makefile:2"), "a CRLF comment line matched nothing").toContain("must run make check first");
      expect(bySource.get("package.json:5"), "a BOM made the file unreadable").toContain("only on staged files");
      expect(result.coverage.unread).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: a minified package.json is named unread, not read as empty", async () => {
    const dir = project();
    try {
      writeFileSync(join(dir, "package.json"), '{"scripts":{"lint":"echo you must never skip lint, ever"}}');
      const { coverage } = await extractConstraints(dir, { apply: false });
      expect(coverage.read).toBe(2);
      expect(coverage.unread.map(u => `${u.file} ${u.reason}`)).toEqual(["package.json UnlocatableLines"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: a package.json that is a symlink inside the project is still read as JSON", async () => {
    const dir = project();
    try {
      mkdirSync(join(dir, "pkg"));
      writeFileSync(join(dir, "pkg", "pkg.json"), readFileSync(join(dir, "package.json")));
      rmSync(join(dir, "package.json"));
      symlinkSync(join(dir, "pkg", "pkg.json"), join(dir, "package.json"));
      const result = await extractConstraints(dir, { apply: false });
      expect(result.candidates.map(c => c.source)).toContain("package.json:5");
      expect(result.coverage.unread).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: one Makefile under two spellings is listed once (same inode), and a dangling symlink is reported", () => {
    const dir = project();
    try {
      linkSync(join(dir, "Makefile"), join(dir, "GNUmakefile"));
      // A dangling symlink under a name no other fixture file shares, so the
      // fixture is valid on a case-insensitive disk too.
      symlinkSync(join(dir, "nowhere"), join(dir, ".github", "workflows", "dangling.yml"));
      const plan = planConfigSources(dir);
      expect(plan.files.filter(f => /makefile$/i.test(f))).toHaveLength(1);
      expect(plan.refused.map(f => f.slice(dir.length + 1))).toEqual([".github/workflows/dangling.yml"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: an out-of-root Makefile symlink under two spellings (one link, same inode) is refused once", () => {
    const dir = project();
    const outside = mkdtempSync(join(tmpdir(), "rg-5305-outside-"));
    try {
      writeFileSync(join(outside, "elsewhere"), "# Never read this file from another tree, ever.\n");
      rmSync(join(dir, "Makefile"));
      symlinkSync(join(outside, "elsewhere"), join(dir, "Makefile"));
      // A hard link to the symlink itself: two names, one inode, on either kind
      // of disk (on a case-insensitive one the second name already exists).
      try { linkSync(join(dir, "Makefile"), join(dir, "makefile")); } catch { /* same name on this disk */ }
      const plan = planConfigSources(dir);
      expect(plan.refused.map(f => f.slice(dir.length + 1).toLowerCase())).toEqual(["makefile"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("SC-1943: the plan stores resolved paths, so a link retargeted after planning is not followed", async () => {
    const dir = project();
    try {
      mkdirSync(join(dir, "mk"));
      writeFileSync(join(dir, "mk", "real.mk"), readFileSync(join(dir, "Makefile")));
      rmSync(join(dir, "Makefile"));
      symlinkSync(join(dir, "mk", "real.mk"), join(dir, "Makefile"));
      const plan = planDocScan(dir);
      const mk = plan.configSources.find(f => f.endsWith("real.mk"));
      expect(mk, "stored path is the resolved one, not the link").toBe(join(dir, "mk", "real.mk"));
      // The project's own spelling is kept as the label (kind, ownership, citation).
      expect(plan.configLabels[mk!]).toBe(join(dir, "Makefile"));
      const { candidates } = await extractConstraints(dir, { apply: false, plan });
      expect(candidates.map(c => c.source)).toContain("Makefile:2");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: a project root reached through a symlink keeps its own spelling in sources, refused and labels", async () => {
    const dir = project();
    const link = join(mkdtempSync(join(tmpdir(), "rg-5305-ln-")), "proj");
    try {
      symlinkSync(dir, link);
      const plan = planDocScan(link);
      expect(plan.configSources.length).toBeGreaterThan(0);
      for (const f of plan.configSources) {
        expect(f.startsWith(link + "/"), f).toBe(true);
        expect(plan.configLabels[f], f).toBeDefined();
      }
      const { candidates } = await extractConstraints(link, { apply: false, plan });
      expect(candidates.map(c => c.source)).toContain("Makefile:2");
    } finally { rmSync(link, { force: true }); rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: a package.json whose root or scripts is not an object is named unread", async () => {
    for (const body of ["[]", '{"scripts":"echo hi"}', '{"scripts":null}']) {
      const dir = project();
      try {
        writeFileSync(join(dir, "package.json"), body);
        const { coverage } = await extractConstraints(dir, { apply: false });
        expect(coverage.unread.map(u => `${u.file} ${u.reason}`), body).toEqual(["package.json UnlocatableLines"]);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });

  test("SC-1943: a workflow rungate generates is left out of the scan, one the project wrote is read", async () => {
    const dir = project();
    try {
      writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "# Never edit the test job, ever.\njobs: {}\n");
      const { candidates, coverage } = await extractConstraints(dir, { apply: false });
      const files = candidates.map(c => c.source.split(":")[0]);
      expect(files).toContain(".github/workflows/deploy.yml");
      expect(files).not.toContain(".github/workflows/ci.yml");
      expect(coverage.planned, "the generated workflow is not counted as planned").toBe(3);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("SC-1943: a minified package.json with only // keys, or a repeated line hiding an unread script, is named unread", async () => {
    const bodies = [
      '{"//":"you must never skip the lint step, ever"}',
      ['{', '  "scripts":{"a":"echo x","b":"echo y"},', '  "x": {', '  "a":"echo x"', '  }', '}'].join("\n"),
    ];
    for (const body of bodies) {
      const dir = project();
      try {
        writeFileSync(join(dir, "package.json"), body);
        const { coverage } = await extractConstraints(dir, { apply: false });
        expect(coverage.unread.map(u => `${u.file} ${u.reason}`), body).toEqual(["package.json UnlocatableLines"]);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });

  test("SC-1943: a Makefile or workflow that resolves outside the project is refused, not read", async () => {
    const dir = project();
    const outside = mkdtempSync(join(tmpdir(), "rg-5305-outside-"));
    try {
      writeFileSync(join(outside, "elsewhere"), "# Never read this file from another tree, ever.\n");
      rmSync(join(dir, "Makefile"));
      symlinkSync(join(outside, "elsewhere"), join(dir, "Makefile"));
      writeFileSync(join(outside, "w.yml"), "# Never read this workflow from another tree, ever.\n");
      symlinkSync(join(outside, "w.yml"), join(dir, ".github", "workflows", "evil.yml"));

      const plan = planConfigSources(dir);
      expect(plan.refused.map(f => f.slice(dir.length + 1)).sort())
        .toEqual([".github/workflows/evil.yml", "Makefile"]);
      expect(plan.files.some(f => f.endsWith("Makefile") || f.endsWith("evil.yml"))).toBe(false);

      const rules = (await extractConstraints(dir, { apply: false })).candidates.map(c => c.rule);
      expect(rules.some(r => r.includes("another tree")), "a file outside the project was read").toBe(false);
      expect(planDocScan(dir).refused.length, "refusal is reported on the plan").toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("SC-1943: with the config-source listing disabled the same fixture yields none of these candidates", async () => {
    // The mutant is a copy of lib/doc-scan-targets.ts whose planConfigSources
    // lists nothing, handed in through extractConstraints's `plan` seam. The
    // real module reaches the candidates above; this one must not, or the
    // assertions there certify something other than the listing.
    const src = readFileSync(join(REPO_ROOT, "lib", "doc-scan-targets.ts"), "utf-8");
    const marker = "export function planConfigSources(\n  projectPath: string,\n): { files: string[]; refused: string[]; labels: Record<string, string> } {";
    expect(src.split(marker).length - 1, "the binding must appear exactly once").toBe(1);
    expect(src, "the module must stay import-free of the repo for the copy to load").not.toMatch(/from "\.\.?\//);
    const mutantDir = mkdtempSync(join(tmpdir(), "rg-5305-mutant-"));
    const dir = project();
    try {
      writeFileSync(join(mutantDir, "mutant.ts"), src.replace(marker, `${marker}\n  return { files: [], refused: [], labels: {} };`));
      const mutant = await import(join(mutantDir, "mutant.ts"));
      const plan = mutant.planDocScan(dir);
      expect(plan.configSources).toEqual([]);

      const real = await sources(dir);
      const mutated = (await extractConstraints(dir, { apply: false, plan })).candidates.map(c => c.source).sort();
      expect(real.length, "the real run found nothing, so the comparison proves nothing").toBeGreaterThanOrEqual(4);
      expect(mutated).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(mutantDir, { recursive: true, force: true });
    }
  });
});
