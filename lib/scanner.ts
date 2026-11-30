/**
 * scanner.ts — Project scanner extracted from scaffold-project.ts (SC-358, SC-359)
 *
 * Scans a project root and returns a typed ProjectScan object containing
 * tech stack, specs, consumers, source directories, and other project metadata.
 *
 * This module imports ONLY from fs, path, generators/types, and config-loader —
 * no generation logic (agents-md, agent-briefs, code-map) is imported here
 * (SC-365, AC-3).
 */
import { existsSync, readFileSync, statSync } from "fs";
import { readdirSorted } from "./readdir-sorted";
import { fileExtensions } from "./file-extensions";
import { join, basename } from "path";
import { resolveConfig } from "./config-loader";
// A leaf, not a generator. SC-365 / AC-3 keeps generation logic out of the
// scanner; `lib/harness-identity.ts` imports nothing but fs and path, and
// exists precisely so this module and the generators can share one answer
// instead of drifting apart (#380).
import { isHarnessItself } from "./harness-identity";
import { isSpecFile } from "./spec-listing";
import { hasEntry, regularOrSkipped, scanDocsDirectory } from "./doc-routing";
import { agentTestCommand, testCommandDecision } from "./test-command";
import { projectStateDerivation, projectStateKeyFileRows } from "./project-state-derivation";
import type {
  ProjectScan,
  ProjectType,
  KeyFile,
  SpecEntry,
  TestFile,
  RefFile,
  DocRoute,
  Category,
  DirEntry,
  ModuleEntry,
  RouteEntry,
} from "./generators/types";

// Re-export ProjectType for callers that need it
export type { ProjectType } from "./generators/types";

/**
 * What `scanProject` returns: the scan, plus each path a GUARDED reader found
 * and did not read because it is not a regular file (a FIFO, a socket, a
 * directory named `*.md`, a dangling or looping link), project-relative. A
 * FIFO hung the scan forever before this. `regularOrSkipped` in
 * `lib/doc-routing.ts` decides and records.
 *
 * The guarded readers are `docs/*.md`, `specs/*.md`, `specs/<sub>/*.md`,
 * `specs/<sub>/INDEX.md`, `prompts/*.md`, `README.md` and `Makefile`. NOT
 * guarded: the three `src/` readers and every `package.json` read, here and in
 * the modules this scan calls. `lib/project-state-derivation.ts` opens every
 * text-like file under `src/`, `lib/` and the rest of its search directories,
 * so a FIFO in any of those still hangs the scan.
 *
 * This field is where a skipped path is named, and the only place: no
 * generator reads it yet, so nothing in AGENTS.md or a rule file shows it. A
 * routing row is deliberately not the channel, because a row tells an agent to
 * open the path, and opening a FIFO is the hang. Reporting it from the
 * scaffold belongs to `lib/scaffold/steps.ts`, which this change does not touch.
 */
export type ScannedProject = ProjectScan & { skippedNonRegular: string[] };

// ── Project type detection ─────────────────────────────────────

export function detectProjectType(root: string): ProjectType {
  const hasPackageJson = existsSync(join(root, "package.json"));
  const hasSrc = existsSync(join(root, "src"));
  const hasLib = existsSync(join(root, "lib"));
  const hasMakefile = existsSync(join(root, "Makefile"));
  const hasTsConfig = existsSync(join(root, "tsconfig.json"));
  const hasDockerCompose = existsSync(join(root, "docker-compose.yml")) || existsSync(join(root, "docker-compose.yaml"));
  const hasDockerfile = existsSync(join(root, "Dockerfile"));
  const hasScriptsDir = existsSync(join(root, "scripts"));
  const hasManifests = hasDockerCompose || hasDockerfile ||
    existsSync(join(root, "k8s")) || existsSync(join(root, "terraform"));

  if (hasSrc || hasLib || hasTsConfig || (hasPackageJson && (hasSrc || hasLib))) {
    return "code";
  }

  if (hasManifests || (hasScriptsDir && !hasPackageJson)) {
    return "infra";
  }

  if (hasPackageJson && hasMakefile) {
    return "code";
  }

  if (hasPackageJson) {
    return "code";
  }

  if (hasScriptsDir) {
    return "infra";
  }

  return "content";
}

// ── Tech stack detection ───────────────────────────────────────

function detectTechStack(root: string): string[] {
  const pkgPath = join(root, "package.json");
  const techStack: string[] = [];

  if (!existsSync(pkgPath)) return techStack;

  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));

    // Detect runtime
    if (pkg.scripts?.test?.includes("bun") || pkg.scripts?.dev?.includes("bun") || pkg.scripts?.start?.includes("bun")) {
      techStack.push("Bun");
    } else if (pkg.scripts?.test?.includes("node") || pkg.scripts?.dev?.includes("node") || pkg.scripts?.start?.includes("node")) {
      techStack.push("Node.js");
    }

    // Detect TypeScript
    if (existsSync(join(root, "tsconfig.json")) || pkg.devDependencies?.typescript || pkg.dependencies?.typescript) {
      techStack.push("TypeScript");
    }

    // Detect module system
    if (pkg.type === "module") {
      techStack.push("ESM");
    }
  } catch {}

  return techStack;
}

// ── Spec scanning ──────────────────────────────────────────────

/**
 * Exported for `lib/scaffold/steps.ts`, which used to answer this question
 * with its own copy. The copy drifted three times — #382's `SPEC-TEMPLATE.md`
 * filter and #579's `criteriaNone` and `testable` derivation — each time
 * because a fix landed here and nobody knew a second implementation existed.
 * One derivation, so the next fix cannot land in only half of them (#827).
 *
 * A spec path that is not a regular file is never read; it goes into
 * `skipped`. A caller that passes no `skipped` (the scaffold's copy in
 * `lib/scaffold/steps.ts`) is still spared the hang, but is told nothing.
 */
export function scanSpecs(root: string, skipped: string[] = []): SpecEntry[] {
  const specsDir = join(root, "specs");
  if (!existsSync(specsDir)) return [];

  const specs: SpecEntry[] = [];
  // `isSpecFile`, not an inline name comparison. The audit in
  // `lib/scaffold/steps.ts` answered the same question with its own filter
  // and reached the opposite verdict for `SPEC-TEMPLATE.md`, so the one file
  // this table deliberately omits was reported as missing from it (#382).
  const specFiles = readdirSorted(specsDir).filter(isSpecFile);

  for (const f of specFiles) {
    if (!regularOrSkipped(join(specsDir, f), `specs/${f}`, skipped)) continue;
    const content = readFileSync(join(specsDir, f), "utf-8");
    const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
    let governs = "";
    let testable = "TODO";

    if (fmMatch) {
      const gMatch = fmMatch[1].match(/governs:\s*(.+)/);
      if (gMatch && gMatch[1].trim() !== "TODO" && gMatch[1].trim().length > 5) {
        governs = gMatch[1].trim().replace(/\|/g, "—").slice(0, 120);
      }
      const tMatch = fmMatch[1].match(/testable:\s*(.+)/);
      if (tMatch) testable = tMatch[1].trim();
    }

    // #579. A row in this table promises a reader that the document on the
    // other end governs something. When the document says it states no
    // criteria, the row says so too — see `lib/spec-requirements.ts` for why
    // the declaration lives in frontmatter rather than in an allowlist.
    const criteriaNone = /^criteria:\s*none\s*$/m.test(fmMatch?.[1] ?? "");

    specs.push({ file: f, governs, testable, criteriaNone });
  }

  // Also scan specs subdirectories
  try {
    const specSubDirs = readdirSorted(specsDir)
      .filter(n => { try { return statSync(join(specsDir, n)).isDirectory(); } catch { return false; } });

    for (const sub of specSubDirs) {
      const subPath = join(specsDir, sub);
      // A member that is not a regular file is named in `skipped`, and is not
      // counted as a spec: the testable derivation below would read it.
      const subFiles = readdirSorted(subPath)
        .filter(f => f.endsWith(".md") && f !== "INDEX.md")
        .filter(f => regularOrSkipped(join(subPath, f), `specs/${sub}/${f}`, skipped));
      if (subFiles.length > 0) {
        const indexPath = join(subPath, "INDEX.md");
        let groupGoverns = `${sub} (${subFiles.length} specs)`;
        if (hasEntry(indexPath) && regularOrSkipped(indexPath, `specs/${sub}/INDEX.md`, skipped)) {
          const indexContent = readFileSync(indexPath, "utf-8");
          const fmMatch = indexContent.match(/^---\n([\s\S]*?)\n---/);
          if (fmMatch) {
            const gMatch = fmMatch[1].match(/governs:\s*(.+)/);
            if (gMatch && gMatch[1].trim().length > 5) {
              groupGoverns = gMatch[1].trim().replace(/\|/g, "—").slice(0, 120);
            }
          }
        }
        // `"yes"` was a literal here, and every reader of this field compares
        // against the string `"true"` — so the group row has always rendered
        // a word that means false to the code and true to a reader (#579).
        // Derived from the members instead: testable if any of them is.
        const anyTestable = subFiles.some(sf => {
          try {
            return /^testable:\s*true\s*$/m.test(
              readFileSync(join(subPath, sf), "utf-8").match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "",
            );
          } catch {
            return false;
          }
        });
        specs.push({
          file: `${sub}/ (${subFiles.length} specs)`,
          governs: groupGoverns,
          testable: String(anyTestable),
        });
      }
    }
  } catch {}

  return specs;
}

// ── Consumer detection ─────────────────────────────────────────

function detectConsumers(root: string): string[] {
  // First check the harness config (.claude/rungate/ directory, or the
  // .claude/rungate.json monolith as fallback) — #70
  const harness = loadHarnessConfig(root);
  if (harness?.consumers && Array.isArray(harness.consumers) && harness.consumers.length > 0) {
    return harness.consumers;
  }

  // Scan src/ for consumer modules
  const srcDir = join(root, "src");
  if (!existsSync(srcDir)) return [];

  const consumers: string[] = [];
  const consumerPatterns = ["-routes.ts", "-generator.ts", "-plan.ts", "-intel.ts"];

  for (const f of readdirSorted(srcDir).filter(f => f.endsWith(".ts"))) {
    try {
      const content = readFileSync(join(srcDir, f), "utf-8");
      const isConsumer = consumerPatterns.some(p => f.includes(p)) ||
        content.includes("app.get(") || content.includes("app.post(") ||
        content.includes("router.") || content.includes("export default");
      if (isConsumer) {
        consumers.push(f.replace(/\.ts$/, "").replace(/-routes|-generator/, ""));
      }
    } catch {}
  }

  return [...new Set(consumers)].sort();
}

// ── Source directory detection ──────────────────────────────────

function detectSourceDirectories(root: string): string[] {
  const candidates = ["src", "lib", "gates", "workflows", "hooks", "dashboard/src"];
  return candidates.filter(dir => existsSync(join(root, dir)));
}

// ── Key file scanning ──────────────────────────────────────────

function scanKeyFiles(root: string): KeyFile[] {
  // Always include scaffold-generated files for idempotency (SC-364)
  const keyFiles: KeyFile[] = [
    { file: "AGENTS.md", what: "Project entry point", when: "Always first" },
    // Both project-state rows come from one reading (#2564).
    ...projectStateKeyFileRows(projectStateDerivation(root)),
  ];

  // Conditionally included files (only if they exist)
  const conditionalPatterns: Array<{ pattern: string; what: string; when: string }> = [
    { pattern: "package.json", what: "Dependencies and scripts", when: "Adding deps or scripts" },
    { pattern: "Makefile", what: "Build/deploy commands", when: "Building or deploying" },
    { pattern: "tsconfig.json", what: "TypeScript configuration", when: "Changing TS settings" },
    { pattern: "Containerfile", what: "Container build definition", when: "Modifying container" },
    { pattern: "Dockerfile", what: "Container build definition", when: "Modifying container" },
  ];

  // Always include the .claude/rungate/ directory for idempotency — scaffold
  // generates the directory form, not the legacy monolith (#70)
  keyFiles.push({ file: ".claude/rungate/", what: "Harness project config (directory)", when: "Shipping through harness" });

  for (const kf of conditionalPatterns) {
    if (existsSync(join(root, kf.pattern))) {
      keyFiles.push({ file: kf.pattern, what: kf.what, when: kf.when });
    }
  }

  // Scan for main source directories
  for (const srcDir of ["src", "lib", "gates", "workflows", "hooks"]) {
    if (existsSync(join(root, srcDir))) {
      keyFiles.push({
        file: `${srcDir}/`,
        what: `${srcDir.charAt(0).toUpperCase() + srcDir.slice(1)} directory`,
        when: `Working on ${srcDir}`,
      });
    }
  }

  return keyFiles;
}

// ── Test file scanning ─────────────────────────────────────────

function scanTestFiles(root: string): TestFile[] {
  const testDir = existsSync(join(root, "test")) ? "test"
    : existsSync(join(root, "tests")) ? "tests"
    : null;

  if (!testDir) return [];

  try {
    return readdirSorted(join(root, testDir))
      .filter(f => f.endsWith(".test.ts"))
      .map(f => ({
        label: f.replace(".test.ts", "").replace(/-/g, " "),
        file: f,
      }));
  } catch {
    return [];
  }
}

// ── Reference file scanning ───────────────────────────────────

function scanRefFiles(root: string): RefFile[] {
  const refDir = join(root, "reference");
  if (!existsSync(refDir)) return [];

  try {
    return readdirSorted(refDir).map(f => ({
      file: f,
      what: "Historical reference",
    }));
  } catch {
    return [];
  }
}

// ── Doc routing scanning ───────────────────────────────────────

function scanDocRouting(root: string, categories: Category[], skipped: string[]): DocRoute[] {
  const docRouting: DocRoute[] = [];

  // Always include scaffold-generated files for idempotency (SC-364)
  docRouting.push({ need: "Codebase structure (routes, components, modules, health)", file: "CODE-MAP.md" });
  docRouting.push({ need: "Current project state, priorities, and session history", file: "PROJECT-STATE.md" });

  // Root-level docs with intent descriptions (conditionally included)
  const rootDocIntents: Record<string, string> = {
    "ARCHITECTURE.md": "System architecture and design principles",
    "PRINCIPLES.md": "Core engineering principles and standards",
    "CONTRIBUTING.md": "How to contribute — workflow, conventions, review process",
    "MODEL.md": "Domain model and data relationships",
  };

  for (const [f, intent] of Object.entries(rootDocIntents)) {
    if (existsSync(join(root, f))) {
      docRouting.push({ need: intent, file: f });
    }
  }

  // Categories
  // #2566: a row per category that EXISTS, and no file count — a count goes
  // stale on the next commit, and a row "(0 files)" read as an instruction not
  // to look (#91). Same decision as the scaffold's copy in lib/scaffold/steps.ts.
  for (const cat of categories) {
    if (existsSync(join(root, cat.dir))) docRouting.push({ need: cat.label, file: `${cat.dir}/` });
  }

  // Docs top-level files and subdirectories, through the one binding (#617,
  // #619). This was a complete second copy of `lib/scaffold/steps.ts`'s scan,
  // with its own inline `governs:` regex — which is how one site could learn
  // about a new frontmatter field and the other not.
  try {
    docRouting.push(...scanDocsDirectory(join(root, "docs"), categories.map(c => c.dir), skipped));
  } catch {}

  // The "filter to non-obvious mappings" that used to end this function is
  // deleted (#617). It could only ever drop a top-level `docs/*.md`: every
  // other row's description contains an em dash or a parenthesis, or does not
  // begin with its own filename. Dropping those IS the defect — 38 of 38 on
  // one consumer — and a document with no `governs:` is UNMEASURED, not
  // "governs nothing". Exclusion is the document's own declaration now, read
  // once in `topLevelDocRoute`. Keeping the filter as well would leave a
  // second decider that no mutation could distinguish from live code, since
  // the marker it emits already defeats it.
  return docRouting;
}

// ── Identity detection ─────────────────────────────────────────

function detectIdentity(root: string, pkgDesc: string, type: ProjectType, skipped: string[]): string {
  // Read README.md first paragraph
  const readmePath = join(root, "README.md");
  if (hasEntry(readmePath) && regularOrSkipped(readmePath, "README.md", skipped)) {
    try {
      let readme = readFileSync(readmePath, "utf-8");
      // Normalize CRLF to LF for consistent parsing
      readme = readme.replace(/\r\n/g, "\n");
      // Strip YAML frontmatter
      while (readme.startsWith("---\n")) {
        const endFm = readme.indexOf("\n---\n", 4);
        if (endFm > 0) { readme = readme.slice(endFm + 5); } else { break; }
      }
      readme = readme.replace(/<!--[\s\S]*?-->/g, "");
      const paragraphs = readme.split(/\n\n+/).filter(p => {
        const trimmed = p.trim();
        if (!trimmed || trimmed.length <= 20) return false;
        if (trimmed.startsWith("#") || trimmed.startsWith("---") || trimmed.startsWith("<")) return false;
        // Skip badge lines (shield.io badges, linked images)
        if (/^\[!\[.*\]\(.*\)\]\(.*\)/.test(trimmed)) return false;
        // Skip image-only paragraphs (![alt](url) lines with nothing else)
        const lines = trimmed.split("\n");
        if (lines.every(l => /^\s*!\[.*\]\(.*\)\s*$/.test(l) || /^\s*$/.test(l))) return false;
        return true;
      });
      if (paragraphs.length > 0) return paragraphs[0].replace(/\n/g, " ").trim();
    } catch {}
  }

  if (pkgDesc) return pkgDesc;

  const typeLabel = type === "code" ? "Code" : type === "content" ? "Content" : "Infrastructure";
  return `${typeLabel} project. <!-- TODO: Describe what this project is -->`;
}

// ── Repo URL detection ─────────────────────────────────────────

function detectRepoUrl(root: string): string {
  try {
    const result = Bun.spawnSync(["git", "-C", root, "remote", "get-url", "origin"], { timeout: 5_000 });
    return result.stdout.toString().trim()
      .replace(/\.git$/, "")
      .replace("git@github.com:", "https://github.com/");
  } catch {
    return "";
  }
}

// ── Makefile targets ───────────────────────────────────────────

function scanMakeTargets(root: string, skipped: string[]): string {
  const makefile = join(root, "Makefile");
  if (!hasEntry(makefile)) return "";
  if (!regularOrSkipped(makefile, "Makefile", skipped)) return "";

  try {
    const content = readFileSync(makefile, "utf-8");
    const targets = content.match(/^[\w-]+(?=:)/gm)?.filter(t => !t.startsWith(".") && !t.startsWith("_")).slice(0, 8);
    if (targets?.length) return `\n- **Key commands:** \`make ${targets.join("`, `make ")}\``;
  } catch {}

  return "";
}

// ── Harness config loading ─────────────────────────────────────

/**
 * Resolves the harness config via lib/config-loader — `.claude/rungate/`
 * directory form first, `.claude/rungate.json` monolith as fallback (#70).
 *
 * `null` means ABSENT and nothing else. The `try/catch` this replaces caught
 * two throws, not one — the deliberate malformed/orphan throw ADR-001 D2
 * exists to raise, and the ordinary "no config found" — and answered `null`
 * to both, so a project whose config could not be read scanned identically to
 * a project that had none. That is the fail-open archetype in
 * `.claude/rules/checks-must-be-able-to-fail.md`: a catch that reports
 * "nothing here". A broken config now propagates (ADR-002 Step 3).
 */
function loadHarnessConfig(root: string): Record<string, any> | null {
  const resolution = resolveConfig(root);
  return resolution.status === "resolved"
    ? (resolution.config as unknown as Record<string, any>)
    : null;
}

// ── Code structure scanning (dirs, modules, routes) ────────────

function scanDirs(root: string): DirEntry[] {
  const skip = new Set(["node_modules", ".git", "reference", "dist", "build", ".next", ".fallow"]);
  const dirs: DirEntry[] = [];

  try {
    for (const entry of readdirSorted(root)) {
      if (entry.startsWith(".") && entry !== ".claude") continue;
      if (skip.has(entry)) continue;
      const full = join(root, entry);
      try {
        if (!statSync(full).isDirectory()) continue;
        // One binding for what a "type" is, shared with
        // `scripts/generate-code-map.ts` and the scaffold's inline fallback
        // in `lib/scaffold/steps.ts` (#1200). The copy that used to be here
        // reported directory names.
        //
        // Naming that fallback by its function would red
        // `test/unit/scanner.test.ts`: it greps this file's raw TEXT for
        // generator symbols, so a COMMENT mentioning one reads as an import.
        dirs.push({ name: entry, types: fileExtensions(full) });
      } catch {}
    }
  } catch {}

  // Unsorted. Row order is `directoryTable`'s single decision (#1163) — this
  // used to sort by `fileCount`, which is how the census survived one
  // indirection past being printed. See `DirEntry` for the measurement.
  return dirs;
}

function scanModules(root: string): ModuleEntry[] {
  const srcDir = join(root, "src");
  const modules: ModuleEntry[] = [];

  if (!existsSync(srcDir)) return modules;

  try {
    for (const f of readdirSorted(srcDir).filter(f => f.endsWith(".ts") || f.endsWith(".js"))) {
      const content = readFileSync(join(srcDir, f), "utf-8");
      const exports: string[] = [];
      const exportPattern = /export\s+(?:function|const|class|type|interface)\s+(\w+)/g;
      let m;
      while ((m = exportPattern.exec(content)) !== null) exports.push(m[1]);
      if (exports.length > 0) modules.push({ file: `src/${f}`, exports });
    }
  } catch {}

  return modules;
}

function scanRoutes(root: string): RouteEntry[] {
  const srcDir = join(root, "src");
  const routes: RouteEntry[] = [];

  if (!existsSync(srcDir)) return routes;

  try {
    for (const f of readdirSorted(srcDir).filter(f => f.endsWith(".ts") || f.endsWith(".js"))) {
      const content = readFileSync(join(srcDir, f), "utf-8");
      const routePatterns = [
        /app\.(get|post|put|delete|patch)\s*\(\s*["'`]([^"'`]+)["'`]/gi,
        /router\.(get|post|put|delete|patch)\s*\(\s*["'`]([^"'`]+)["'`]/gi,
        /["'`]((?:GET|POST|PUT|DELETE|PATCH)\s+\/[^"'`]+)["'`]/g,
      ];
      for (const pattern of routePatterns) {
        let rm;
        while ((rm = pattern.exec(content)) !== null) {
          if (rm[2]) routes.push({ method: rm[1].toUpperCase(), path: rm[2], file: `src/${f}` });
          else if (rm[1]) {
            const parts = rm[1].split(/\s+/);
            if (parts.length === 2) routes.push({ method: parts[0], path: parts[1], file: `src/${f}` });
          }
        }
      }
    }
  } catch {}

  return routes;
}

// ── Dependency counting ────────────────────────────────────────

function countDeps(root: string): { deps: number; devDeps: number } {
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) return { deps: 0, devDeps: 0 };

  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    return {
      deps: Object.keys(pkg.dependencies || {}).length,
      devDeps: Object.keys(pkg.devDependencies || {}).length,
    };
  } catch {
    return { deps: 0, devDeps: 0 };
  }
}

// ── Prompt routing scanning ────────────────────────────────────

function scanPromptRouting(root: string, harness: Record<string, any> | null, skipped: string[]): Record<string, Array<{ file: string; when: string }>> {
  const defaultKeywords: Record<string, string[]> = {
    marcus: ["coding", "code", "standard", "implementation", "engineering", "convention", "principle"],
    quinn: ["testing", "test", "qa", "quality", "coverage"],
    rook: ["security", "auth", "secret", "vulnerability", "access"],
    serena: ["architecture", "design-pattern", "system", "module", "structure"],
    aditi: ["design", "ui", "ux", "component", "visual", "accessibility"],
    discovery: ["discovery", "ac-format", "evidence", "scope", "sizing"],
  };
  const agentKeywords: Record<string, string[]> = { ...defaultKeywords, ...harness?.promptKeywords };
  const promptsByAgent: Record<string, Array<{ file: string; when: string }>> = {
    marcus: [], quinn: [], rook: [], serena: [], aditi: [], discovery: [],
  };

  const promptsDir = join(root, "prompts");
  if (!existsSync(promptsDir)) return promptsByAgent;

  try {
    const promptFiles = readdirSorted(promptsDir).filter(f => f.endsWith(".md"));
    for (const f of promptFiles) {
      if (!regularOrSkipped(join(promptsDir, f), `prompts/${f}`, skipped)) continue;
      const content = readFileSync(join(promptsDir, f), "utf-8");
      const lower = f.toLowerCase();

      let whenToRead = f.replace(/\.md$/, "").replace(/-/g, " ");
      const descMatch = content.match(/^description:\s*(.+)$/m);
      const headingMatch = content.match(/^#\s+(.+)$/m);
      if (descMatch) {
        whenToRead = descMatch[1].trim();
      } else if (headingMatch) {
        whenToRead = headingMatch[1].trim();
      }

      let matched = false;
      for (const [agent, keywords] of Object.entries(agentKeywords)) {
        if (keywords.some(kw => lower.includes(kw))) {
          promptsByAgent[agent].push({ file: `prompts/${f}`, when: whenToRead });
          matched = true;
        }
      }
      if (!matched) {
        for (const agent of Object.keys(promptsByAgent)) {
          promptsByAgent[agent].push({ file: `prompts/${f}`, when: whenToRead });
        }
      }
    }
  } catch {}

  return promptsByAgent;
}

// ── Agent meta scanning ────────────────────────────────────────

function scanAgentMeta(harness: Record<string, any> | null): Record<string, { description: string; tools: string; model: string; tiers?: Record<string, string[]> }> {
  const agentMeta: Record<string, { description: string; tools: string; model: string; tiers?: Record<string, string[]> }> = {};

  if (!harness?.roles) return agentMeta;

  for (const [roleName, roleConfig] of Object.entries(harness.roles as Record<string, any>)) {
    if (roleConfig.description || roleConfig.tools || roleConfig.model) {
      agentMeta[roleName] = {
        description: roleConfig.description || `${roleName} agent`,
        tools: roleConfig.tools || "[Bash, Read]",
        model: roleConfig.model || "sonnet",
        ...(roleConfig.tiers ? { tiers: roleConfig.tiers } : {}),
      };
    }
  }

  return agentMeta;
}

// ── Test command detection ─────────────────────────────────────

/**
 * Through the one binding (#488). This knew only about package.json, so a
 * consumer who set `dev.testCmd` got it honoured by the agent briefs and
 * ignored by every scan-driven surface — and the CI generator read neither.
 */
function detectTestCmd(root: string): string {
  return testCommandDecision(root).command;
}

// ── Categories ─────────────────────────────────────────────────

function buildCategories(): Category[] {
  return [
    { dir: "specs", label: "Specs — success criteria, constraints, requirements", frontmatter: "`doc-type: spec`, `testable`, `governs`", notes: "SCs auto-generate tests" },
    { dir: "docs/adr", label: "ADRs — architecture decisions", frontmatter: "`doc-type: adr`, `status`, `created`", notes: "Architecture decisions" },
    { dir: "docs/research", label: "Research — findings, evaluations, competitive analysis", frontmatter: "`doc-type: research`, `governs`", notes: "Tool evaluations, competitive analysis, findings" },
    { dir: "docs/council", label: "Council — synthesis, design debates", frontmatter: "`doc-type: council`", notes: "Council synthesis, design debates" },
    { dir: "docs/guides", label: "Guides — setup, onboarding, reference", frontmatter: "`doc-type: guide`", notes: "Setup, onboarding, reference" },
    { dir: "reference", label: "Reference — historical and inactive docs", frontmatter: "—", notes: "Historical reference" },
  ];
}

// ── Prompt prefix detection ────────────────────────────────────

function detectPromptPrefix(root: string): string {
  return isHarnessItself(root) ? "prompts" : "node_modules/rungate/prompts";
}

// ── Main scanner ───────────────────────────────────────────────

export function scanProject(root: string): ScannedProject {
  const type = detectProjectType(root);
  const pkgPath = join(root, "package.json");
  let pkgName = basename(root);
  let pkgDesc = "";

  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
      pkgName = pkg.name || pkgName;
      pkgDesc = pkg.description || "";
    } catch {}
  }

  const harness = loadHarnessConfig(root);
  const categories = buildCategories();
  const { deps, devDeps } = countDeps(root);
  // The guarded readers below name a non-regular path here instead of reading
  // it (`regularOrSkipped`). Which readers are guarded, and which are not
  // (`src/`, `package.json`): `ScannedProject`.
  const skipped: string[] = [];

  const harnessTemplatesDir = (() => {
    // Find templates relative to scanner location
    const localTemplates = join(__dirname, "..", "templates", "agent-briefs");
    if (existsSync(localTemplates)) return localTemplates;
    // Fallback: node_modules/rungate/templates/agent-briefs
    const nmTemplates = join(root, "node_modules", "rungate", "templates", "agent-briefs");
    if (existsSync(nmTemplates)) return nmTemplates;
    return "";
  })();

  return {
    name: pkgName,
    type,
    root,
    identity: detectIdentity(root, pkgDesc, type, skipped),
    techStack: detectTechStack(root),
    repoUrl: detectRepoUrl(root),
    testCmd: detectTestCmd(root),
    agentTestCmd: agentTestCommand(root),
    keyFiles: scanKeyFiles(root),
    specs: scanSpecs(root, skipped),
    testFiles: scanTestFiles(root),
    refFiles: scanRefFiles(root),
    docRouting: scanDocRouting(root, categories, skipped),
    categories,
    consumers: detectConsumers(root),
    hasCodeMap: true, // Always true for idempotency — scaffold generates CODE-MAP.md (SC-364)
    makeTargets: scanMakeTargets(root, skipped),
    sourceDirs: detectSourceDirectories(root),
    promptRouting: scanPromptRouting(root, harness, skipped),
    harnessConfig: harness,
    agentMeta: scanAgentMeta(harness),
    dirs: scanDirs(root),
    deps,
    devDeps,
    modules: scanModules(root),
    routes: scanRoutes(root),
    harnessTemplatesDir,
    promptPrefix: detectPromptPrefix(root),
    // Filled by the readers above as this object is built.
    skippedNonRegular: skipped,
  };
}
