/**
 * Covers SC-2799 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md).
 *
 * #2600, ADR-024 decision 2: four template defects existed only in rendered
 * output, and each template read fine alone, so a lint over `templates/`
 * passes on all of them. CI therefore renders the scaffold into fixture
 * consumers — with the command a consumer runs — and the lints read what was
 * rendered. `lib/surface-lint.ts` is the one way in: it refuses a tree the
 * scaffold has not rendered, and refuses a finding about a file outside it.
 *
 * Two fixture consumers, one fixture directory: `test/fixtures/golden-project`
 * as the scaffold leaves it (directory config), and the same project carrying
 * a legacy monolith `.claude/rungate.json`, which the scaffold keeps and does
 * not rewrite. ADR-024 left the fixture set to this issue; SUCCESS.md's
 * "Done, for a consumer" names the monolith consumer as one a reader must not
 * get wrong.
 *
 * Covers SC-2800 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md) as well.
 *
 * #2601: every file, and every table in a file, that a rendered brief or rule
 * tells its agent to read exists in the rendered tree. #2565 is the case: the
 * discovery brief sent its agent to "the AGENTS.md Specs table", which the
 * rendered AGENTS.md does not have. Building this lint found a second one,
 * #2621 — three briefs sent a monolith consumer's agent to
 * `.claude/rungate/config.json`, a file it does not have.
 *
 * Covers SC-2801 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md) as well.
 *
 * #2602: no rendered file carries an unexpanded `${…}`, the brief templates'
 * test-only marker, or a numbered list that skips — the three #2567 shipped —
 * and the SC-354 case edits a copy of the templates, never the shipped ones.
 *
 * Covers SC-2802 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md) as well.
 *
 * #2603: no always-loaded rendered rule states a count of files that adding
 * one file would change. #2566 is the case: docs-routing loads in every
 * session and baked `(N files)` in at scaffold time, so one consumer's table
 * read `specs/ (1 files)` over a directory that had grown.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { resolveConfig } from "../lib/config-loader";
import { DEFAULT_AGENT_META } from "../lib/create-brief";
import { OWNED_FILES } from "../lib/scaffold/owned-files";
import {
  NotRenderedSurface,
  SURFACE_LINTS,
  danglingReadTargets,
  lintRenderedTree,
  readRenderedSurface,
  readTargets,
  staleCounts,
  templateArtifacts,
  type RenderedSurface,
  type SurfaceLint,
} from "../lib/surface-lint";
import { commitFixture, initFixtureRepo } from "./helpers/git-fixture";

const ROOT = join(import.meta.dir, "..");
const FIXTURE = join(ROOT, "test", "fixtures", "golden-project");
const TEMPLATES = join(ROOT, "templates");

interface Consumer {
  name: string;
  /** Written into the copy before it is scaffolded. */
  seed?: (dest: string) => void;
  /** The config layout the rendered tree must resolve to. */
  layout: "directory" | "monolith";
}

const CONSUMERS: Consumer[] = [
  { name: "golden-project", layout: "directory" },
  {
    name: "golden-project, legacy monolith config",
    layout: "monolith",
    seed: dest => {
      mkdirSync(join(dest, ".claude"), { recursive: true });
      writeFileSync(join(dest, ".claude", "rungate.json"), JSON.stringify({ project: "golden-project" }, null, 2) + "\n");
    },
  },
];

interface Rendered {
  consumer: Consumer;
  root: string;
  exit: number | null;
  stdout: string;
  stderr: string;
}

const scratch = mkdtempSync(join(tmpdir(), "rg-2600-rendered-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * Copy the fixture, commit it, and run the consumer's command on it:
 * `rungate scaffold <dir> --fix`. No GitHub credential and an API that
 * refuses, so the render reads nothing remote.
 */
function render(consumer: Consumer, i: number): Rendered {
  const root = join(scratch, `consumer-${i}`);
  cpSync(FIXTURE, root, { recursive: true });
  consumer.seed?.(root);
  initFixtureRepo(root);
  commitFixture(root, "init fixture consumer");
  const r = spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "scaffold", root, "--fix"], {
    cwd: root,
    encoding: "utf-8",
    timeout: 120_000,
    env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "", GITHUB_API_URL: "http://127.0.0.1:1" },
  });
  return { consumer, root, exit: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

let rendered: Rendered[] = [];
beforeAll(() => {
  rendered = CONSUMERS.map(render);
}, 300_000);

/**
 * The markdown the scaffold run reported writing that is not a document: specs,
 * ADRs, the code map and the state files are read on demand as records; every
 * other `.md` it renders is text an agent is told to load. Decided here, NOT
 * from `SURFACE_DIRS` — a classifier built from the reader's own list would
 * agree with the reader however narrow it became.
 */
const NOT_INSTRUCTIONS = [
  /^specs\//,
  /^docs\//,
  /^(CODE-MAP|PROJECT-STATE|SUCCESS)\.md$/,
  // A card template is a form a person or `gh issue create --template` fills, not text an agent is told to load (#5132).
  /^\.github\/ISSUE_TEMPLATE\//,
];

function reportedInstructionWrites(stdout: string): string[] {
  const out = new Set<string>();
  for (const m of stdout.matchAll(/^\s*(?:CREATED|UPDATED|REPLACED|REGENERATED|REFRESHED|GENERATED):\s+(\S+\.md)\b/gm)) {
    if (!NOT_INSTRUCTIONS.some(re => re.test(m[1]))) out.add(m[1]);
  }
  return [...out].sort();
}

const probe = (seen: RenderedSurface[]): SurfaceLint => ({
  name: "probe",
  check(surface) {
    seen.push(surface);
    return [{ file: ".claude/agents/marcus.md", message: "probe finding" }];
  },
});

describe("SC-2799: CI renders the full scaffold into fixture consumers, and lints read that rendered tree", () => {
  test("each fixture consumer renders through the consumer's own scaffold command, with every brief and command", () => {
    expect(rendered).toHaveLength(CONSUMERS.length);
    for (const r of rendered) {
      expect(r.exit, `${r.consumer.name}: scaffold exited ${r.exit}\n${r.stderr.slice(-2000)}`).toBe(0);
      expect(r.stdout, r.consumer.name).toContain("Profile: full");
      const config = resolveConfig(r.root);
      expect(config.status === "resolved" ? config.source : "absent", r.consumer.name).toBe(r.consumer.layout);

      const surface = readRenderedSurface(r.root);
      const want = [
        "CLAUDE.md",
        "AGENTS.md",
        ...Object.keys(DEFAULT_AGENT_META).map(role => `.claude/agents/${role}.md`),
        ...OWNED_FILES.map(f => f.path).filter(p => p.startsWith(".claude/commands/") && !p.includes("*")),
      ];
      const missing = want.filter(f => !surface.files.has(f));
      expect(missing, `${r.consumer.name}: the rendered surface lacks these`).toEqual([]);
      expect([...surface.files.keys()].filter(f => f.startsWith(".claude/rules/")).length, r.consumer.name).toBeGreaterThan(0);
    }
  });

  test("the surface a lint gets holds every instruction file the scaffold run reported writing", () => {
    for (const r of rendered) {
      const wrote = reportedInstructionWrites(r.stdout);
      // The two briefs, rules and commands at least — a report the regex
      // stopped matching would make the next assertion vacuous.
      expect(wrote.length, `${r.consumer.name}: ${wrote.join(", ")}`).toBeGreaterThanOrEqual(10);
      const surface = readRenderedSurface(r.root);
      expect(wrote.filter(f => !surface.files.has(f)), `${r.consumer.name}: written but not handed to the lints`).toEqual([]);
    }
  });

  test("a tree the scaffold has not rendered is refused, and no lint runs on it", () => {
    for (const unrendered of [TEMPLATES, FIXTURE]) {
      expect(() => readRenderedSurface(unrendered)).toThrow(NotRenderedSurface);
      const seen: RenderedSurface[] = [];
      expect(() => lintRenderedTree(unrendered, [probe(seen)])).toThrow(/is not a rendered consumer/);
      expect(seen, unrendered).toHaveLength(0);
    }
    expect(() => readRenderedSurface(TEMPLATES)).toThrow(/a rungate config, AGENTS\.md, \.claude\/agents\/\*\.md, \.claude\/rules\/\*\.md/);
  });

  test("every lint is handed the rendered text, never the template's", () => {
    for (const r of rendered) {
      const seen: RenderedSurface[] = [];
      const findings = lintRenderedTree(r.root, [probe(seen)]);
      expect(seen, r.consumer.name).toHaveLength(1);
      const brief = seen[0].files.get(".claude/agents/marcus.md");
      expect(brief, r.consumer.name).toBe(readFileSync(join(r.root, ".claude", "agents", "marcus.md"), "utf-8"));
      expect(brief, `${r.consumer.name}: the lint was handed the template`).not.toBe(
        readFileSync(join(TEMPLATES, "agent-briefs", "marcus.md"), "utf-8"),
      );
      expect(findings).toEqual([{ lint: "probe", file: ".claude/agents/marcus.md", message: "probe finding" }]);
    }
  });

  test("a finding about a file outside the rendered tree is refused, naming the lint", () => {
    const r = rendered[0];
    expect(existsSync(join(r.root, "templates"))).toBe(false);
    for (const file of ["templates/agent-briefs/marcus.md", "../outside.md", join(TEMPLATES, "agent-briefs", "marcus.md")]) {
      const reader: SurfaceLint = { name: "reads-the-template", check: () => [{ file, message: "x" }] };
      expect(() => lintRenderedTree(r.root, [reader]), file).toThrow(/lint reads-the-template reported on .* not in the rendered tree/);
    }
  });
});

/** A copy of a rendered consumer with `text` appended to one of its surface files. */
function plantedCopy(from: string, rel: string, text: string): string {
  const root = join(scratch, `planted-${Math.random().toString(36).slice(2)}`);
  cpSync(from, root, { recursive: true });
  writeFileSync(join(root, rel), readFileSync(join(root, rel), "utf-8") + "\n" + text + "\n");
  return root;
}

describe("SC-2800: every file, heading or table a rendered brief or rule tells its agent to read exists in the rendered tree", () => {
  test("both fixture consumers render clean, and the lint read real instructions to say so", () => {
    for (const r of rendered) {
      const targets = readTargets(readRenderedSurface(r.root));
      // The config read, the specs-routing table and the two shipped prompts at
      // least: a detector that stopped matching would make the next line vacuous.
      expect(targets.length, `${r.consumer.name}: ${targets.map(t => t.target).join(", ")}`).toBeGreaterThanOrEqual(5);
      expect(targets.some(t => t.table !== null), r.consumer.name).toBe(true);
      expect(lintRenderedTree(r.root, SURFACE_LINTS), r.consumer.name).toEqual([]);
    }
    expect(SURFACE_LINTS.map(l => l.name)).toContain("dangling-read-target");
  });

  test("#2565 again: a brief sending its agent to a table AGENTS.md does not have is a finding", () => {
    const root = plantedCopy(rendered[0].root, ".claude/agents/discovery.md", "Look up the governing spec in the AGENTS.md Specs table.");
    const findings = lintRenderedTree(root, [danglingReadTargets()]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ lint: "dangling-read-target", file: ".claude/agents/discovery.md" });
    expect(findings[0].message).toContain("Specs table in AGENTS.md");
  });

  test("a file it is told to read that is not there is a finding, backticked or bare, here or in the shipped package", () => {
    for (const line of ["Read `docs/missing-guide.md` first.", "Check docs/missing-guide.md before sizing.", "Read `node_modules/rungate/prompts/no-such-prompt.md`."]) {
      const root = plantedCopy(rendered[0].root, ".claude/agents/aditi.md", line);
      const findings = lintRenderedTree(root, [danglingReadTargets()]);
      expect(findings.map(f => f.message), line).toHaveLength(1);
      expect(findings[0].message, line).toContain("not in the rendered tree");
    }
  });

  // #5477: a consumer with no spec has no specs-routing.md until `create-spec`
  // writes it, and the discovery brief says so on the line that names it. That
  // is a sentence about the file's absence, not a broken read.
  test("a fresh consumer with no spec renders clean: the brief's qualified read of the absent specs rule is not a finding", () => {
    const noSpecs = render({ name: "golden-project, no specs", layout: "directory", seed: dest => rmSync(join(dest, "specs"), { recursive: true, force: true }) }, 2);
    expect(noSpecs.exit, noSpecs.stderr).toBe(0);
    expect(existsSync(join(noSpecs.root, ".claude", "rules", "specs-routing.md"))).toBe(false);
    const brief = readFileSync(join(noSpecs.root, ".claude", "agents", "discovery.md"), "utf-8");
    expect(brief, "the render under test must still name the absent rule").toContain(".claude/rules/specs-routing.md");
    expect(lintRenderedTree(noSpecs.root, [danglingReadTargets()])).toEqual([]);
    expect(lintRenderedTree(noSpecs.root, SURFACE_LINTS)).toEqual([]);
  }, 180_000);

  // #5477 (ruling coord-decisions-141): no English is read; only `(absent: <reason>)` straight after the path excuses.
  test("#5477: the marker straight after the path excuses a missing target; a plain line is a finding", () => {
    const missing = "Read `docs/missing-guide.md`";
    const plain = lintRenderedTree(plantedCopy(rendered[0].root, ".claude/agents/aditi.md", `${missing} first.`), [danglingReadTargets()]);
    expect(plain.map(f => f.message)).toEqual([expect.stringContaining("not in the rendered tree")]);
    const marked = plantedCopy(rendered[0].root, ".claude/agents/aditi.md", `${missing} (absent: the project has none) first.`);
    expect(lintRenderedTree(marked, [danglingReadTargets()])).toEqual([]);
  });

  test("#5477: wording is not a marker: 'if it exists', 'when present', 'absent' elsewhere, a marker after other text, an empty reason", () => {
    for (const tail of ["if it exists.", "when present.", "first; the file may be absent.", "first, then (absent: none).", "(absent:)", "(absent: )"]) {
      const root = plantedCopy(rendered[0].root, ".claude/agents/aditi.md", `Read \`docs/missing-guide.md\` ${tail}`);
      expect(lintRenderedTree(root, [danglingReadTargets()]).map(f => f.message), tail).toEqual([expect.stringContaining("docs/missing-guide.md")]);
    }
  });

  test("#5477: with two paths and one marker, only the marked path is excused", () => {
    const line = "Read `docs/missing-one.md` and `docs/missing-two.md` (absent: the project has none).";
    const findings = lintRenderedTree(plantedCopy(rendered[0].root, ".claude/agents/aditi.md", line), [danglingReadTargets()]);
    expect(findings.map(f => f.message)).toEqual([expect.stringContaining("docs/missing-one.md")]);
  });

  test("#5477 review: a path named twice is read each time, so an unmarked second read of a marked path is a finding", () => {
    const line = "Read `docs/missing-one.md` (absent: none), then read `docs/missing-one.md`.";
    const findings = lintRenderedTree(plantedCopy(rendered[0].root, ".claude/agents/aditi.md", line), [danglingReadTargets()]);
    expect(findings.map(f => f.message)).toEqual([expect.stringContaining("docs/missing-one.md")]);
  });

  test("#5477 review: the `f.md Specs table` form has its words after the path, so a marker after them excuses nothing", () => {
    const line = "Look in `docs/missing-one.md` Specs table (absent: none).";
    const findings = lintRenderedTree(plantedCopy(rendered[0].root, ".claude/agents/aditi.md", line), [danglingReadTargets()]);
    expect(findings.map(f => f.message)).toEqual([expect.stringContaining("docs/missing-one.md")]);
  });

  test("#5477: the marker covers a file that is not there, never a table a present file lacks", () => {
    const table = plantedCopy(rendered[0].root, ".claude/agents/discovery.md", "Look up the governing spec in the Specs table in `AGENTS.md` (absent: no specs).");
    const findings = lintRenderedTree(table, [danglingReadTargets()]);
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("Specs table in AGENTS.md");
  });

  test("#5479 review: a dangling specs/ link is not shown absent, so the missing specs rule is still a finding", () => {
    const root = plantedCopy(rendered[0].root, ".claude/agents/aditi.md", "");
    rmSync(join(root, "specs"), { recursive: true, force: true });
    symlinkSync(join(root, "no-such-dir"), join(root, "specs"));
    rmSync(join(root, ".claude", "rules", "specs-routing.md"), { force: true });
    // Named as unread, so the run is refused (UNMEASURED) instead of passing clean.
    expect(() => lintRenderedTree(root, [danglingReadTargets()])).toThrow(/specs \(ENOENT\)/);
  });

  // Root reads a mode-000 path anyway, so there is nothing to name (as in prompt-audit-command.test.ts).
  test.skipIf(process.getuid?.() === 0)("#5479 review: an unreadable spec or specs/ is named, not thrown, and does not excuse the absent specs rule", () => {
    for (const target of ["specs", "specs/*"]) {
      const root = plantedCopy(rendered[0].root, ".claude/agents/aditi.md", "");
      rmSync(join(root, ".claude", "rules", "specs-routing.md"), { force: true });
      const victim = target === "specs" ? join(root, "specs") : join(root, "specs", readdirSync(join(root, "specs")).find(f => f.endsWith(".md") && f !== "SPEC-TEMPLATE.md")!);
      chmodSync(victim, 0o000);
      try {
        const findings = lintRenderedTree(root, [danglingReadTargets()]);
        expect(findings.map(f => f.message).join("\n"), target).toContain("could not be read");
      } finally {
        chmodSync(victim, target === "specs" ? 0o755 : 0o644);
      }
    }
  });

  test("#5477 review: where the project has specs, a missing specs rule is a finding even on a qualified line", () => {
    const root = plantedCopy(rendered[0].root, ".claude/agents/aditi.md", "");
    expect(existsSync(join(root, "specs"))).toBe(true);
    rmSync(join(root, ".claude", "rules", "specs-routing.md"), { force: true });
    const findings = lintRenderedTree(root, [danglingReadTargets()]);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every(f => f.message.includes("specs-routing.md"))).toBe(true);
  });

  test("a mention that is not an instruction to read, or sits in a fenced example, is not a finding", () => {
    const text = "Name a path with its directory (`lib/scaffold/emit.ts`), not its bare name.\n\n```\nRead `docs/example-only.md`\n```";
    const root = plantedCopy(rendered[0].root, ".claude/rules/agent-principles.md", text);
    expect(lintRenderedTree(root, [danglingReadTargets()])).toEqual([]);
  });
});

describe("SC-2801: no rendered file carries an unexpanded template variable, the test-only marker, or a numbered list that skips", () => {
  const lint = templateArtifacts();
  const findingsFor = (rel: string, text: string) => lintRenderedTree(plantedCopy(rendered[0].root, rel, text), [lint]);

  test("both fixture consumers render clean, and the registry runs the lint", () => {
    for (const r of rendered) expect(lintRenderedTree(r.root, [lint]), r.consumer.name).toEqual([]);
    expect(SURFACE_LINTS.map(l => l.name)).toContain("template-artifact");
  });

  test("an unexpanded variable is a finding, bare or in inline code; one in a fenced example is not", () => {
    for (const line of ["The source lives in ${SOURCE_DIRS}.", "Read `${CONFIG_FILE}` and check the pages field."]) {
      const f = findingsFor(".claude/agents/marcus.md", line);
      expect(f.map(x => x.message), line).toHaveLength(1);
      expect(f[0].message, line).toContain("a template variable the render never filled");
    }
    expect(findingsFor(".claude/agents/marcus.md", "```bash\necho \"${HOME}\"\n```")).toEqual([]);
  });

  test("the test-only marker is a finding wherever it lands", () => {
    const f = findingsFor(".claude/agents/marcus.md", "## CANARY_MARKER_FOR_SC354\n\nThis line verifies template updates propagate.");
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ lint: "template-artifact", file: ".claude/agents/marcus.md" });
    expect(f[0].message).toContain("CANARY_MARKER_FOR_SC354");
    // Two markers on one line are two findings (review, PR #2629).
    const two = findingsFor(".claude/agents/marcus.md", "## CANARY_MARKER_FOR_SC354 CANARY_MARKER_FOR_SC999");
    expect(two.map(x => x.message.match(/CANARY_MARKER_FOR_\w+/)![0])).toEqual(["CANARY_MARKER_FOR_SC354", "CANARY_MARKER_FOR_SC999"]);
  });

  test("a list numbered 1, 3 is a finding; restarts, all-1 lists and continuation lines are not", () => {
    const skip = findingsFor(".claude/agents/rook.md", "## Steps\n\n1. Read the diff.\n3. Report.");
    expect(skip.map(f => f.message)).toEqual(["line " + (readFileSync(join(rendered[0].root, ".claude/agents/rook.md"), "utf-8").split("\n").length + 4) + " numbers a list item 3 straight after 1"]);
    // A skip inside a nested list is a skip (review, PR #2629).
    const nested = findingsFor(".claude/agents/rook.md", "## Nested\n\n1. one\n   1. Alpha\n   3. Bravo\n2. two");
    expect(nested.map(f => f.message)).toHaveLength(1);
    expect(nested[0].message).toContain("numbers a list item 3 straight after 1");
    // A fenced example inside a step does not end the list, indented or not (review, PR #2629).
    for (const fenced of [
      "## F\n\n1. Run this:\n\n   ```\n   some command\n   ```\n\n3. Done.",
      "## G\n\n1. Run this:\n\n```\nsome command\n```\n\n3. Done.",
    ]) {
      const f = findingsFor(".claude/agents/rook.md", fenced);
      expect(f.map(x => x.message), fenced).toHaveLength(1);
      expect(f[0].message, fenced).toContain("numbers a list item 3 straight after 1");
    }
    for (const ok of [
      "## A\n\n1. one\n1. two\n1. three",
      "## N\n\n1. one\n   1. a\n   2. b\n2. two\n   1. c\n3. three",
      "## B\n\n1. one\n   continued here\n\n2. two\n   - a sub point\n3. three",
      "## C\n\n1. one\n2. two\n\nA paragraph between lists.\n\n1. again\n2. and again",
      // A paragraph ends a list, so the next one is new, whatever it starts at.
      "## D\n\n1. one\n2. two\n\nSteps four to six run after review:\n\n4. four\n5. five",
      "## H\n\n1. Run this:\n\n   ```\n   some command\n   ```\n\n2. Done.",
    ]) {
      expect(findingsFor(".claude/agents/rook.md", ok), ok).toEqual([]);
    }
  });

  test("the SC-354 case edits a copy of the templates, never the shipped ones", () => {
    const source = readFileSync(join(ROOT, "test", "agent-brief-template.test.ts"), "utf-8");
    expect(source).toContain("generateAgentBriefsStep(OUTPUT, [], { templatesDir: copy })");
    expect(source).toMatch(/const copy = mkdtempSync\(/);
    // Nothing in that file writes into the shipped template directory.
    expect(source).not.toMatch(/writeFileSync\(\s*(?:shipped|join\(\s*TEMPLATES_DIR)/);
  });
});

describe("SC-2802: no always-loaded rendered rule states a count of files that adding one file would change", () => {
  const lint = staleCounts();
  const findingsFor = (rel: string, text: string) => lintRenderedTree(plantedCopy(rendered[0].root, rel, text), [lint]);

  test("both fixture consumers render clean, and the registry runs the lint", () => {
    for (const r of rendered) expect(lintRenderedTree(r.root, [lint]), r.consumer.name).toEqual([]);
    expect(SURFACE_LINTS.map(l => l.name)).toContain("stale-count");
  });

  test("#2566 again: a count of files baked into an always-loaded rule is a finding", () => {
    const f = findingsFor(".claude/rules/docs-routing.md", "| Decisions | `docs/adr/` (3 files) |");
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ lint: "stale-count", file: ".claude/rules/docs-routing.md" });
    expect(f[0].message).toContain("3 files");
    expect(findingsFor("CLAUDE.md", "This project keeps 12 specs and 4 ADRs.").map(x => x.message)).toHaveLength(2);
    // Every noun in both numbers, "directory" included (review, PR #2632).
    expect(findingsFor("CLAUDE.md", "Decisions live in docs/adr/ (1 directory), routing in 2 directories.").map(x => x.message.match(/"([^"]+)"/)![1])).toEqual(["1 directory", "2 directories"]);
  });

  test("a rule in a subdirectory of .claude/rules is read, as Claude Code loads it (review, PR #2632)", () => {
    // Claude Code discovers rules recursively, and so does the surface
    // measurement (`scripts/check-instruction-surface.ts`). A reader that
    // listed only the top level skipped a nested rule for every lint.
    const root = join(scratch, `nested-${Math.random().toString(36).slice(2)}`);
    cpSync(rendered[0].root, root, { recursive: true });
    mkdirSync(join(root, ".claude", "rules", "project", "deeper"), { recursive: true });
    writeFileSync(join(root, ".claude", "rules", "project", "structure.md"), "# Structure\n\nDecisions live in docs/adr/ (3 files).\n");
    writeFileSync(join(root, ".claude", "rules", "project", "deeper", "scoped.md"), "---\npaths:\n  - \"src/**\"\n---\n\nThis project keeps 12 specs.\n");
    // The view first: both nested files are on the surface the lints read.
    expect([...readRenderedSurface(root).files.keys()]).toEqual(expect.arrayContaining([
      ".claude/rules/project/structure.md",
      ".claude/rules/project/deeper/scoped.md",
    ]));
    // The always-loaded one is a finding; the path-scoped one is not.
    expect(lintRenderedTree(root, [lint]).map(f => f.file)).toEqual([".claude/rules/project/structure.md"]);
  });

  test("a count where nothing loads it always, in a fenced example, or of something that is not files, is not a finding", () => {
    // harness-managed.md declares `paths:`, so it loads only beside a matching file.
    expect(findingsFor(".claude/rules/harness-managed.md", "This project keeps 12 specs.")).toEqual([]);
    // A brief loads when its agent runs, not in every session.
    expect(findingsFor(".claude/agents/marcus.md", "This project keeps 12 specs.")).toEqual([]);
    expect(findingsFor("CLAUDE.md", "```\nls specs | wc -l   # 12 specs\n```")).toEqual([]);
    expect(findingsFor("CLAUDE.md", "Retry 3 times, and keep each rule under 200 words.")).toEqual([]);
    // An id followed by a comma is not a count (#2635): both shapes are in this
    // repository's own always-loaded rules.
    for (const id of [
      "`runPromptConfigAccessValidation` (CONFIG-2, workflow prompt text) fails the suite.",
      "Not on main first: `enforce_admins` makes that unfollowable (#1506, ADR-015).",
      // No comma to stop it: only "not after a hyphen" keeps this an id.
      "The Tier-2 rules apply to every pull request.",
    ]) {
      expect(findingsFor("CLAUDE.md", id), id).toEqual([]);
    }
    // A count written with thousands commas still is one.
    expect(findingsFor("CLAUDE.md", "The scan read 1,218 files.").map(f => f.message)).toEqual([expect.stringContaining('"1,218 files"')]);
  });
});
