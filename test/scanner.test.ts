/**
 * Scanner unit tests — lib/scanner.ts extraction.
 *
 * Covers SC-358, SC-359 (SCAFFOLD-DECOMPOSITION-SPEC.md).
 *
 * Restated from "verifies … per SCAFFOLD-DECOMPOSITION-SPEC SC-358/359" when
 * #360 stopped crediting a bare id inside a running sentence. The claim was
 * real; the sentence it was buried in could not be told from a citation.
 * `SC-358/359` also hid the second id entirely — only `SC-358` carries the
 * prefix, so nothing had ever credited SC-359 from this line.
 *
 * AC-1: lib/scanner.ts exports scanProject returning ProjectScan
 * AC-2: Scanner detects tech stack, specs, consumers, source directories
 * AC-3: Scanner imports no generation logic (only fs, path, types)
 */
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync, mkdtempSync, lstatSync, symlinkSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";

// AC-1: scanner exports scanProject
import { scanProject, detectProjectType, manifestWillBeWritten } from "../lib/scanner";
import type { ProjectScan } from "../lib/generators/types";
import { generationImports, parseImports } from "./helpers/import-specifiers";

const ROOT = join(import.meta.dir, "..");

describe("lib/scanner.ts — scanProject", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = join(tmpdir(), `scanner-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
  });

  // --- AC-1: exports scanProject returning ProjectScan ---

  test("AC-1: scanProject is a function", () => {
    expect(typeof scanProject).toBe("function");
  });

  test("AC-1: scanProject returns a ProjectScan with required fields", () => {
    // Minimal code project: just package.json + src/
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({
      name: "test-proj",
      description: "A test project",
      type: "module",
      scripts: { test: "bun test" },
    }));
    mkdirSync(join(tmpDir, "src"));

    const scan = scanProject(tmpDir);
    expect(scan.name).toBe("test-proj");
    expect(scan.type).toBe("code");
    expect(scan.root).toBe(tmpDir);
    expect(scan.identity).toBeTruthy();
    expect(Array.isArray(scan.techStack)).toBe(true);
    expect(Array.isArray(scan.keyFiles)).toBe(true);
    expect(Array.isArray(scan.specs)).toBe(true);
    expect(Array.isArray(scan.consumers)).toBe(true);
    expect(Array.isArray(scan.sourceDirs)).toBe(true);
  });

  // --- AC-2: detects tech stack ---

  test("AC-2: detects Bun runtime from package.json scripts", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({
      name: "bun-proj",
      scripts: { test: "bun test", dev: "bun run dev" },
    }));
    mkdirSync(join(tmpDir, "src"));

    const scan = scanProject(tmpDir);
    expect(scan.techStack).toContain("Bun");
  });

  test("AC-2: detects TypeScript from tsconfig.json", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({
      name: "ts-proj",
      scripts: { test: "bun test" },
    }));
    writeFileSync(join(tmpDir, "tsconfig.json"), JSON.stringify({ compilerOptions: {} }));
    mkdirSync(join(tmpDir, "src"));

    const scan = scanProject(tmpDir);
    expect(scan.techStack).toContain("TypeScript");
  });

  test("AC-2: detects ESM from package.json type field", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({
      name: "esm-proj",
      type: "module",
      scripts: { test: "bun test" },
    }));
    mkdirSync(join(tmpDir, "src"));

    const scan = scanProject(tmpDir);
    expect(scan.techStack).toContain("ESM");
  });

  // --- AC-2: detects specs ---

  test("AC-2: scans spec files with frontmatter", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "spec-proj" }));
    mkdirSync(join(tmpDir, "src"));
    mkdirSync(join(tmpDir, "specs"));
    writeFileSync(join(tmpDir, "specs", "MY-SPEC.md"), `---
doc-type: spec
governs: Something important
testable: true
---
# My Spec
`);

    const scan = scanProject(tmpDir);
    expect(scan.specs.length).toBeGreaterThanOrEqual(1);
    const spec = scan.specs.find(s => s.file === "MY-SPEC.md");
    expect(spec).toBeDefined();
    expect(spec!.governs).toBe("Something important");
    expect(spec!.testable).toBe("true");
  });

  // --- AC-2: detects consumers ---

  test("AC-2: reads consumers from harness config", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "consumer-proj" }));
    mkdirSync(join(tmpDir, "src"));
    mkdirSync(join(tmpDir, ".claude"), { recursive: true });
    writeFileSync(join(tmpDir, ".claude", "rungate.json"), JSON.stringify({
      consumers: ["project-a", "project-b"],
    }));

    const scan = scanProject(tmpDir);
    expect(scan.consumers).toContain("project-a");
    expect(scan.consumers).toContain("project-b");
  });

  // --- AC-2: detects source directories ---

  test("AC-2: detects source directories", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "dirs-proj" }));
    mkdirSync(join(tmpDir, "src"));
    mkdirSync(join(tmpDir, "lib"));

    const scan = scanProject(tmpDir);
    expect(scan.sourceDirs).toContain("src");
    expect(scan.sourceDirs).toContain("lib");
  });

  // --- AC-2: detects project type ---

  test("AC-2: detects code project type", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "code-proj" }));
    mkdirSync(join(tmpDir, "src"));

    const scan = scanProject(tmpDir);
    expect(scan.type).toBe("code");
  });

  // #5414: scanProject (so prompt-audit) reads a manifest-less tree as the scaffold does, which writes the manifest: a docs tree is code, a Dockerfile tree stays infra.
  test("AC-2: a manifest-less docs tree reads code, as the scaffold reads it (#5414)", () => {
    mkdirSync(join(tmpDir, "docs"));
    writeFileSync(join(tmpDir, "docs", "README.md"), "# Content");

    const scan = scanProject(tmpDir);
    expect(scan.type).toBe("code");
    expect(scan.type).toBe(detectProjectType(tmpDir, { willWriteManifest: manifestWillBeWritten(tmpDir) }));
  });

  test("AC-2: a manifest-less Dockerfile tree reads infra (#5414)", () => {
    writeFileSync(join(tmpDir, "Dockerfile"), "FROM scratch\n");
    expect(scanProject(tmpDir).type).toBe("infra");
  });

  test("AC-2: a dangling package.json link is a manifest, so nothing will be written (#5414)", () => {
    symlinkSync(join(tmpDir, "nowhere.json"), join(tmpDir, "package.json"));
    expect(manifestWillBeWritten(tmpDir)).toBe(false);
  });

  // --- AC-2: more scan fields ---

  test("AC-2: detects test command from package.json", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({
      name: "test-cmd-proj",
      scripts: { test: "jest --coverage" },
    }));
    mkdirSync(join(tmpDir, "src"));

    const scan = scanProject(tmpDir);
    expect(scan.testCmd).toBe("jest --coverage");
  });

  test("AC-2: scans key files including package.json", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "keys-proj" }));
    mkdirSync(join(tmpDir, "src"));

    const scan = scanProject(tmpDir);
    const files = scan.keyFiles.map(kf => kf.file);
    expect(files).toContain("package.json");
  });

  test("AC-2: scans test files", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "tests-proj" }));
    mkdirSync(join(tmpDir, "src"));
    mkdirSync(join(tmpDir, "test"));
    writeFileSync(join(tmpDir, "test", "example.test.ts"), "test('x', () => {});");

    const scan = scanProject(tmpDir);
    expect(scan.testFiles.length).toBeGreaterThanOrEqual(1);
    expect(scan.testFiles[0].file).toBe("example.test.ts");
  });
});

describe("README identity extraction edge cases", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = join(tmpdir(), `scanner-identity-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
  });

  test("identity strips YAML frontmatter with LF line endings", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "fm-proj" }));
    mkdirSync(join(tmpDir, "src"));
    writeFileSync(join(tmpDir, "README.md"),
      "---\ndoc-type: readme\nstatus: active\n---\n\n# My Project\n\nThis is a real content paragraph describing the project in detail.\n"
    );

    const scan = scanProject(tmpDir);
    expect(scan.identity).toBe("This is a real content paragraph describing the project in detail.");
  });

  test("identity strips YAML frontmatter with CRLF line endings", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "crlf-proj" }));
    mkdirSync(join(tmpDir, "src"));
    writeFileSync(join(tmpDir, "README.md"),
      "---\r\ndoc-type: readme\r\nstatus: active\r\n---\r\n\r\n# My Project\r\n\r\nThis is a CRLF content paragraph describing the project.\r\n"
    );

    const scan = scanProject(tmpDir);
    expect(scan.identity).toBe("This is a CRLF content paragraph describing the project.");
  });

  test("identity skips badge lines and shield images", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "badge-proj" }));
    mkdirSync(join(tmpDir, "src"));
    writeFileSync(join(tmpDir, "README.md"),
      "# Badge Project\n\n[![Build Status](https://img.shields.io/badge/build-passing-green)](https://example.com)\n[![Coverage](https://shields.io/badge/coverage-90-blue)](https://example.com)\n\n![Logo](./assets/logo.png)\n\nThe actual project description starts here with enough words to pass the filter.\n"
    );

    const scan = scanProject(tmpDir);
    expect(scan.identity).toBe("The actual project description starts here with enough words to pass the filter.");
  });

  test("identity handles mixed frontmatter plus template markers", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "mixed-proj" }));
    mkdirSync(join(tmpDir, "src"));
    writeFileSync(join(tmpDir, "README.md"),
      "---\ndoc-type: readme\nstatus: draft\n---\n\n<!-- TODO: Add badges here -->\n\n# Mixed Template Project\n\n[![Build](https://img.shields.io/badge/build-ok-green)](https://example.com)\n\n![hero](./hero.png)\n\nThis is the real identity paragraph for a template-style README file.\n"
    );

    const scan = scanProject(tmpDir);
    expect(scan.identity).toBe("This is the real identity paragraph for a template-style README file.");
  });

  test("identity skips image-only paragraphs", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "img-proj" }));
    mkdirSync(join(tmpDir, "src"));
    writeFileSync(join(tmpDir, "README.md"),
      "# Image Project\n\n![Screenshot](./screenshot.png)\n\n![Another](https://example.com/img.jpg)\n\nA substantial description of the image project with enough detail.\n"
    );

    const scan = scanProject(tmpDir);
    expect(scan.identity).toBe("A substantial description of the image project with enough detail.");
  });
});

// #2566 removed the count these cases used to assert: a count taken at
// scaffold time is stale after the next commit. What #91 protected — a nested-
// only category must not read as empty — now holds because no row states a
// size at all, so these assert the row is there and carries no number.
describe("#91 / #2566: docs-routing routes nested documents, and states no count", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = join(tmpdir(), `scanner-nested-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "nested-proj" }));
  });

  afterEach(() => {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
  });

  function routeFor(dir: string): string | undefined {
    return scanProject(tmpDir).docRouting.find(d => d.file === `${dir}/`)?.need;
  }

  test("a category whose documents all live in subdirectories is not reported as empty", () => {
    // The real case: reference/ held 19 .md files, every one of them nested, and
    // the routing table told readers it had 0. A row claiming a directory is
    // empty is worse than no row — it reads as an instruction not to look.
    mkdirSync(join(tmpDir, "reference", "specs"), { recursive: true });
    writeFileSync(join(tmpDir, "reference", "specs", "a.md"), "# A");
    writeFileSync(join(tmpDir, "reference", "specs", "b.md"), "# B");

    expect(routeFor("reference")).toBeDefined();
    expect(routeFor("reference")).not.toMatch(/\(\d+ files?\)/);
  });

  test("a category with nested and top-level documents is routed once, with no count", () => {
    mkdirSync(join(tmpDir, "docs", "research", "hill-climb"), { recursive: true });
    writeFileSync(join(tmpDir, "docs", "research", "top.md"), "# Top");
    writeFileSync(join(tmpDir, "docs", "research", "hill-climb", "v1.md"), "# V1");

    expect(routeFor("docs/research")).toBeDefined();
    expect(routeFor("docs/research")).not.toMatch(/\(\d+ files?\)/);
  });

  // The three tests above exercise lib/scanner.ts. The scaffold does not use
  // it for this: lib/scaffold/steps.ts:334-378 holds a second, complete copy of
  // scanDocRouting, and steps.ts:422 is what feeds generateScopedRules and
  // writes the rule file. Fixing scanner.ts alone changed no generated output
  // at all, and these tests went green anyway — they were covering the copy
  // nobody calls. This one asserts the artifact a reader actually opens.
  test("the generated rule file states no count for any directory it routes", () => {
    const rulePath = join(ROOT, ".claude", "rules", "docs-routing.md");
    expect(existsSync(rulePath), "this repository has no docs-routing rule to read").toBe(true);
    const rows = readFileSync(rulePath, "utf-8").split("\n").filter(l => l.startsWith("| ") && l.includes("/`"));
    expect(rows.length, "no directory rows were read, so the case would hold over nothing").toBeGreaterThan(0);
    expect(rows.filter(r => /\(\d+ files?\)/.test(r))).toEqual([]);
  });

  test("a category that exists is routed whatever it holds", () => {
    mkdirSync(join(tmpDir, "reference", "scripts"), { recursive: true });
    writeFileSync(join(tmpDir, "reference", "keep.md"), "# Keep");
    writeFileSync(join(tmpDir, "reference", "scripts", "run.sh"), "echo hi");
    writeFileSync(join(tmpDir, "reference", "manifest.json"), "{}");

    expect(routeFor("reference")).toBeDefined();
    expect(routeFor("reference")).not.toMatch(/\(\d+ files?\)/);
  });
});

describe("#70: scanner resolves harnessConfig from the .claude/rungate directory", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = join(tmpdir(), `scanner-dirconfig-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Project whose ONLY harness config is the .claude/rungate/ directory form. */
  function writeDirectoryConfig(consumers: string[]) {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "dir-config-proj" }));
    mkdirSync(join(tmpDir, "src"), { recursive: true });
    // A file the src/ consumer heuristic WOULD pick up if the config were ignored
    writeFileSync(join(tmpDir, "src", "api-routes.ts"), "app.get('/x', () => {});\n");
    const dir = join(tmpDir, ".claude", "rungate");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      project: "dir-config-proj",
      repo: "owner/dir-config-proj",
      consumers,
    }));
    writeFileSync(join(dir, "roles.json"), JSON.stringify({
      marcus: { description: "Engineer", tools: "[Bash, Read]", model: "opus" },
    }));
  }

  // --- AC-1 ---

  test("AC-1: scanProject returns non-null harnessConfig for directory-only config", () => {
    writeDirectoryConfig(["alpha"]);
    expect(existsSync(join(tmpDir, ".claude", "rungate.json"))).toBe(false);

    const scan = scanProject(tmpDir);
    expect(scan.harnessConfig).not.toBeNull();
    expect(scan.harnessConfig!.project).toBe("dir-config-proj");
    expect(scan.harnessConfig!.repo).toBe("owner/dir-config-proj");
    // roles.json merges into the same shape as the monolith
    expect(scan.agentMeta.marcus).toBeDefined();
    expect(scan.agentMeta.marcus.model).toBe("opus");
  });

  // --- AC-2 ---

  test("AC-2: detectConsumers reads directory-form consumers, not the src/ heuristic", () => {
    writeDirectoryConfig(["project-a", "project-b"]);

    const scan = scanProject(tmpDir);
    expect(scan.consumers).toEqual(["project-a", "project-b"]);
    expect(scan.consumers).not.toContain("api");
  });

  // --- AC-3 ---

  test("AC-3: key-files entry names the rungate directory, not .claude/rungate.json", () => {
    writeDirectoryConfig(["alpha"]);

    const scan = scanProject(tmpDir);
    const files = scan.keyFiles.map(kf => kf.file);
    expect(files).toContain(".claude/rungate/");
    expect(files).not.toContain(".claude/rungate.json");

    const entry = scan.keyFiles.find(kf => kf.file === ".claude/rungate/")!;
    expect(entry.what).toContain("Harness project config");
  });

  test("AC-3: key-files entry names the directory for monolith projects too", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "mono-keys-proj" }));
    mkdirSync(join(tmpDir, "src"), { recursive: true });
    mkdirSync(join(tmpDir, ".claude"), { recursive: true });
    writeFileSync(join(tmpDir, ".claude", "rungate.json"), JSON.stringify({ project: "mono-keys-proj" }));

    const files = scanProject(tmpDir).keyFiles.map(kf => kf.file);
    expect(files).toContain(".claude/rungate/");
    expect(files).not.toContain(".claude/rungate.json");
  });

  // --- AC-4: no regression for monolith-only projects ---

  test("AC-4: scanProject still resolves harnessConfig for a monolith-only project", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "mono-proj" }));
    mkdirSync(join(tmpDir, "src"), { recursive: true });
    writeFileSync(join(tmpDir, "src", "api-routes.ts"), "app.get('/x', () => {});\n");
    mkdirSync(join(tmpDir, ".claude"), { recursive: true });
    writeFileSync(join(tmpDir, ".claude", "rungate.json"), JSON.stringify({
      project: "mono-proj",
      repo: "owner/mono-proj",
      consumers: ["legacy-a"],
      roles: { quinn: { description: "QA", tools: "[Bash]", model: "sonnet" } },
    }));
    expect(existsSync(join(tmpDir, ".claude", "rungate"))).toBe(false);

    const scan = scanProject(tmpDir);
    expect(scan.harnessConfig).not.toBeNull();
    expect(scan.harnessConfig!.project).toBe("mono-proj");
    expect(scan.consumers).toEqual(["legacy-a"]);
    expect(scan.agentMeta.quinn).toBeDefined();
  });

  test("AC-4: scanProject returns null harnessConfig when no config exists at all", () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "no-config-proj" }));
    mkdirSync(join(tmpDir, "src"), { recursive: true });

    const scan = scanProject(tmpDir);
    expect(scan.harnessConfig).toBeNull();
  });
});

describe("AC-3: Scanner import isolation", () => {
  /**
   * The only decider of this property, as of #1219.
   *
   * It used to be two: this path grep, and a four-function-name grep over the
   * whole file in `test/unit/scanner.test.ts`. Both read raw source, so a
   * COMMENT naming a generator counted as an import (it reddened CI shard 4
   * on #1200, and the repair was to reword the comment) while a dynamic
   * `import("./generators/code-map")` did not count at all. Two guards
   * answering one question are behaviourally one guard —
   * `.claude/rules/checks-must-be-able-to-fail.md`, fourth shape — so the
   * other one is gone rather than also rewritten.
   *
   * `generationImports` parses. The disagreement between it and the two text
   * readings is executed row by row in `test/import-specifiers.test.ts`.
   */
  test("scanner.ts imports no generation modules", () => {
    const file = "lib/scanner.ts";
    const content = readFileSync(join(ROOT, file), "utf-8");
    const imports = parseImports(content, file);

    // An empty reading is UNMEASURED, not a pass: a parser that returned
    // nothing and a module with no imports look identical downstream.
    expect(imports.length).toBeGreaterThan(5);

    expect(generationImports(content, file).map((i) => `${i.kind} ${i.specifier}`)).toEqual([]);

    // May import from generators/types — that is the typed interface, not
    // generation logic. Asserted on the parsed reading so it cannot be
    // satisfied by the words appearing in a comment.
    expect(imports.some((i) => i.resolved === "lib/generators/types")).toBe(true);
  });
});

describe("scanProject reads only regular files: a FIFO is skipped and named, never read", () => {
  /**
   * `scanProject` read every `docs/*.md` and `specs/*.md` with `readFileSync`
   * and never asked whether the path was a regular file. Opening a FIFO for
   * reading blocks until a writer appears, so one FIFO hung the scan forever
   * (#2860's prompt-audit, which calls `scanProject`, hung for over 300 s on
   * `test/surface-presence-table.test.ts`'s FIFO case).
   *
   * Each scan runs in a CHILD with a budget, because the defect is a hang: an
   * in-process call would hang this suite, not fail it. A child killed at the
   * budget printed nothing, so every case asserts on what only a returned scan
   * can emit — the paths it names as skipped — never on the exit code alone.
   */
  const BUDGET_MS = 10_000;
  const CHILD = `
    const { scanProject } = await import(process.env.RG_SCANNER);
    const scan = scanProject(process.env.RG_ROOT);
    console.log(JSON.stringify({
      skipped: scan.skippedNonRegular ?? null,
      docRouting: scan.docRouting,
      specs: scan.specs,
      identity: scan.identity,
      marcusPrompts: scan.promptRouting.marcus,
    }));
  `;

  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "scanner-fifo-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  function put(rel: string, content: string): void {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }

  /** Plants a FIFO, and proves it is one: a fixture described is not a fixture executed. */
  function fifo(rel: string): void {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    expect(Bun.spawnSync(["mkfifo", join(root, rel)]).exitCode).toBe(0);
    expect(lstatSync(join(root, rel)).isFIFO()).toBe(true);
  }

  function scanInChild(): any {
    const run = Bun.spawnSync([process.execPath, "-e", CHILD], {
      env: { ...process.env, RG_SCANNER: join(ROOT, "lib/scanner.ts"), RG_ROOT: root },
      timeout: BUDGET_MS,
      killSignal: "SIGKILL",
    });
    // The defect's own signature: killed at the budget, nothing printed.
    expect({ killedAtBudget: run.exitedDueToTimeout === true, exitCode: run.exitCode, stderr: run.stderr.toString().slice(-400) })
      .toEqual({ killedAtBudget: false, exitCode: 0, stderr: "" });
    return JSON.parse(run.stdout.toString().trim().split("\n").pop()!);
  }

  test("a FIFO under docs/ and another under specs/ are skipped and named; regular files beside them are still read", () => {
    put("package.json", JSON.stringify({ name: "fifo-proj" }));
    put("docs/ok.md", "---\ngoverns: when the ok doc applies\n---\n# ok\n");
    fifo("docs/s.md");
    put("specs/OK-SPEC.md", "---\ngoverns: what the ok spec governs\ntestable: true\n---\n# ok\n");
    fifo("specs/s.md");
    // Symlinks are followed: a link to a regular document is a document, and a
    // link to a FIFO is a FIFO. An lstat-only guard would skip the first.
    put("elsewhere/real.md", "---\ngoverns: when the linked doc applies\n---\n");
    symlinkSync(join(root, "elsewhere/real.md"), join(root, "docs/linked.md"));
    fifo("elsewhere/pipe");
    symlinkSync(join(root, "elsewhere/pipe"), join(root, "docs/via-link.md"));

    const out = scanInChild();

    expect([...out.skipped].sort()).toEqual(["docs/s.md", "docs/via-link.md", "specs/s.md"]);
    const docFiles = out.docRouting.map((r: { file: string }) => r.file);
    expect(docFiles).not.toContain("docs/s.md");
    expect(docFiles).not.toContain("docs/via-link.md");
    expect(out.docRouting).toContainEqual({ need: "when the ok doc applies", file: "docs/ok.md" });
    expect(out.docRouting).toContainEqual({ need: "when the linked doc applies", file: "docs/linked.md" });
    expect(out.specs.map((s: { file: string }) => s.file)).toEqual(["OK-SPEC.md"]);
    expect(out.specs[0].governs).toBe("what the ok spec governs");
  }, BUDGET_MS * 3);

  test("a specs/ subdirectory's INDEX.md and member specs are guarded too, and a skipped member is not counted as a spec", () => {
    put("package.json", JSON.stringify({ name: "fifo-proj" }));
    fifo("specs/sub/INDEX.md");
    // Sorts before b.md, so the testable derivation reaches it first.
    fifo("specs/sub/a-pipe.md");
    put("specs/sub/b.md", "---\ntestable: true\n---\n# b\n");

    const out = scanInChild();

    expect([...out.skipped].sort()).toEqual(["specs/sub/INDEX.md", "specs/sub/a-pipe.md"]);
    expect(out.specs).toEqual([{ file: "sub/ (1 specs)", governs: "sub (1 specs)", testable: "true" }]);
  }, BUDGET_MS * 3);

  // Nothing here blocks, so this runs in-process. On main a directory named
  // `*.md` or a dangling link under docs/ threw inside `scanDocsDirectory`, and
  // `scanDocRouting`'s catch dropped EVERY docs/ row with it; the same
  // directory under specs/ threw EISDIR out of `scanProject` itself.
  test("a directory named *.md and a dangling link are skipped and named, and the regular documents beside them survive", () => {
    put("package.json", JSON.stringify({ name: "fifo-proj" }));
    put("docs/ok.md", "---\ngoverns: when the ok doc applies\n---\n");
    mkdirSync(join(root, "docs/dir.md"));
    symlinkSync(join(root, "nowhere.md"), join(root, "docs/dangling.md"));
    put("specs/OK-SPEC.md", "---\ngoverns: what the ok spec governs\ntestable: true\n---\n");
    mkdirSync(join(root, "specs/dir.md"));

    const scan = scanProject(root);

    expect([...scan.skippedNonRegular].sort()).toEqual(["docs/dangling.md", "docs/dir.md", "specs/dir.md"]);
    expect(scan.docRouting).toContainEqual({ need: "when the ok doc applies", file: "docs/ok.md" });
    expect(scan.specs.map(s => s.file)).toEqual(["OK-SPEC.md"]);
  });

  // `statSync` throws ELOOP on a link to itself instead of returning nothing.
  // Unless the guard catches it, the throw escapes the guard: out of
  // `scanProject` for specs/*.md, and into the catches that drop every docs/
  // row and every spec group after the one that threw. On main, `ccc/` kept its
  // row here, because the member read sat inside a try (review of #3104).
  test("a symlink loop is skipped and named, and the documents and spec groups beside it survive", () => {
    put("package.json", JSON.stringify({ name: "fifo-proj" }));
    put("docs/ok.md", "---\ngoverns: when the ok doc applies\n---\n");
    symlinkSync(join(root, "docs/loop.md"), join(root, "docs/loop.md"));
    put("specs/OK-SPEC.md", "---\ngoverns: what the ok spec governs\ntestable: true\n---\n");
    symlinkSync(join(root, "specs/loop.md"), join(root, "specs/loop.md"));
    mkdirSync(join(root, "specs/bbb"));
    symlinkSync(join(root, "specs/bbb/loop.md"), join(root, "specs/bbb/loop.md"));
    put("specs/ccc/c.md", "---\ntestable: true\n---\n");

    const scan = scanProject(root);

    expect([...scan.skippedNonRegular].sort()).toEqual(["docs/loop.md", "specs/bbb/loop.md", "specs/loop.md"]);
    expect(scan.docRouting).toContainEqual({ need: "when the ok doc applies", file: "docs/ok.md" });
    expect(scan.specs.map(s => s.file)).toEqual(["OK-SPEC.md", "ccc/ (1 specs)"]);
  });

  // `existsSync` follows links, so it calls a dangling one absent, and a reader
  // gated on it passed over that path without naming it. An ABSENT name is
  // still not named: every other case's exact skipped list holds that.
  test("a dangling link at README.md, Makefile or specs/<sub>/INDEX.md is named, not passed over as absent", () => {
    put("package.json", JSON.stringify({ name: "fifo-proj", description: "the package description" }));
    symlinkSync(join(root, "nowhere-readme"), join(root, "README.md"));
    symlinkSync(join(root, "nowhere-makefile"), join(root, "Makefile"));
    put("specs/sub/a.md", "---\ntestable: true\n---\n");
    symlinkSync(join(root, "nowhere-index"), join(root, "specs/sub/INDEX.md"));

    const scan = scanProject(root);

    expect([...scan.skippedNonRegular].sort()).toEqual(["Makefile", "README.md", "specs/sub/INDEX.md"]);
    expect(scan.identity).toBe("the package description");
    expect(scan.specs).toEqual([{ file: "sub/ (1 specs)", governs: "sub (1 specs)", testable: "true" }]);
  });

  // Not `src/`: `lib/project-state-derivation.ts` opens every text-like file
  // under it (and under lib/, scripts/, bin/ and the rest of its SEARCH_DIRS),
  // so a FIFO there still hangs the scan in that module, before the scanner's
  // own three `src/` readers are reached. Guards there could not be observed.
  test("the scanner's other readers — prompts/, README.md, Makefile — skip a FIFO and name it", () => {
    put("package.json", JSON.stringify({ name: "fifo-proj", description: "the package description" }));
    fifo("README.md");
    fifo("Makefile");
    put("prompts/coding.md", "# Coding standards\n");
    fifo("prompts/x.md");

    const out = scanInChild();

    expect([...out.skipped].sort()).toEqual(["Makefile", "README.md", "prompts/x.md"]);
    expect(out.identity).toBe("the package description");
    expect(out.marcusPrompts).toEqual([{ file: "prompts/coding.md", when: "Coding standards" }]);
  }, BUDGET_MS * 3);
});
