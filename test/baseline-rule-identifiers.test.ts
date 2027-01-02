/**
 * Covers SC-1931 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md, #5300, #5346): baseline rule
 * bodies contain no repo-specific identifier.
 *
 * The baseline is what `scaffold` writes into every consumer, before any
 * mining. A rule that says "on 2026-10-06 one session described #70 as
 * unclaimed" tells DailyBriefDashboard about an afternoon in a repository it
 * has never seen — the defect the spec's "The baseline template carries another
 * repository's data" section names. This test renders the whole baseline for a
 * bare project and refuses, in any rule body (frontmatter is read too, for the
 * identifier forms only; see below):
 *
 *   - an issue number (`#208`)
 *   - an ADR number (`ADR-031`)
 *   - a calendar date (`2026-10-06`)
 *   - a success-criterion id (`SC-640`) — a spec id names one project's spec
 *   - a path into one project's own spec folder (`specs/bootstrap-data-flow/`)
 *   - a file path that exists only in one project: a `scripts/…`, `lib/…`, `bin/…`
 *     path, a `test/<file>.<ext>` path (a consumer's `src/test/x.ts` is its own),
 *     or a workflow file the scaffold does not write into a consumer
 *     (`scripts/agent-test.ts`, `issue-audit.yml`). A path the scaffold owns
 *     (OWNED_FILES) is a consumer's file too, so it is allowed.
 *
 * The scan also reads the frontmatter for the identifier forms (a date in a
 * `description:` is as foreign as one in the body), and reads the spelled-out
 * forms: `issue 208`, `owner/repo#5300`, `ADR 051`, `adr-051`, `SC 1931`,
 * `2026/12/08`, `Dec 8, 2026`. The "incident" clause is not a pattern: a
 * sentence about one afternoon carries a date or a number, which these catch;
 * a prose-only incident is a reading a person makes, and no machine check
 * claims it.
 *
 * The only ids allowed are the invented ones a worked example needs, listed in
 * EXAMPLE_IDS per rule file: each is a placeholder no repository owns, and it
 * is allowed in that one file only, so a real number cannot hide behind it
 * elsewhere.
 *
 * A bare consumer's first `scaffold --fix` also writes files it copies rather than renders (the spec template,
 * the conformity suite, the agent briefs). The last describe scaffolds one and scans every file `git status`
 * lists outside `.github/workflows/` with this same scan, so a file the scaffold starts writing is read with
 * no edit here; it also refuses a `bun <file>.ts` command the consumer's tree lacks, and holds the
 * template's example criteria to the registry's and to the consumer they were copied into. The two lines the
 * conformity suite's generator still renders (`OWED`) are left to the change that next edits it.
 *
 * To see this fail: write `(#208)` or `2026-10-06` into any generated rule
 * body, or restore one of the removed incident sentences.
 */
import { describe, test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";

// The one beforeAll runs a real scaffold (90 s inner bound); the file budget must exceed it (#4901).
setDefaultTimeout(120_000);
import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";

import { OWNED_FILES, ownedFilesTable } from "../lib/scaffold/owned-files";
import { generateScopedRules } from "../lib/generators/agents-md";
import { FRESHNESS_NOTICE, generateCodeMap } from "../lib/generators/code-map";
import { buildDefaultHooks } from "../lib/scaffold/defaults";
import { renovateConfigJson } from "../lib/scaffold/renovate-config";
import { matchPattern } from "../lib/conformity";
import { scanProject } from "../lib/scanner";
import {
  ADR_TEMPLATE_PATH, BOARD_COMMAND_PATH, CARD_TEMPLATE_PATH, DRY_RUN_COMMAND_PATH, WORK_LOOP_COMMAND_PATH, processFiles,
} from "../lib/scaffold/process-files";

/** Invented ids used only to show a form; none belongs to a real project. */
const EXAMPLE_IDS: Record<string, ReadonlySet<string>> = {
  "claiming-sc-coverage.md": new Set(["#81", "SC-9012", "SC-9013"]),
  "reporting-upstream.md": new Set(["#81"]),
  "work-loop.md": new Set(["SC-9012", "SC-9013"]),
  // The spec template's placeholder criteria, and an agent brief's "your #1 rule": a rank, not a reference.
  "SPEC-TEMPLATE.md": new Set(["SC-1", "SC-2"]),
  "marcus.md": new Set(["#1"]),
};

/** Rules the bare-project baseline must contain, so an empty or shrunken render cannot pass. */
const EXPECTED_RULES = [
  "ship-workflow.md",
  "alignment-process.md",
  "feature-map.md",
  "harness-managed.md",
  "checks-must-be-able-to-fail.md",
  "parallel-sessions.md",
  "claiming-sc-coverage.md",
  "reporting-upstream.md",
];

const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\\.?";
const FORBIDDEN: { name: string; re: RegExp }[] = [
  { name: "an issue number", re: /(?<![\w&])#\d+\b/g },
  { name: "an issue number", re: /\b(?:issue|pull request|PR)s? #?\d+\b/gi },
  { name: "an issue number", re: /[\w.-]+\/[\w.-]+#\d+\b/g },
  { name: "an ADR number", re: /\bADR[- ]\d+\b/gi },
  { name: "a calendar date", re: /\b\d{4}[-/]\d{2}[-/]\d{2}\b/g },
  { name: "a calendar date", re: new RegExp(`\\b${MONTH} \\d{1,2},? \\d{4}\\b`, "g") },
  { name: "a success-criterion id", re: /\bSC[- ]\d+\b/g },
  { name: "a rungate criterion id", re: /\bCRC-[A-Z]\d+\b/g },
  { name: "a path into one project's spec folder", re: /specs\/bootstrap-data-flow\b/g },
];

/** Identifier forms read in the frontmatter too; a `paths:` glob there is a consumer's own. */
const FRONTMATTER_OK = new Set(["a calendar date", "an issue number", "an ADR number", "a success-criterion id"]);

/** A file path that exists only in one project: `scripts/…`, `lib/…`, `bin/…`, a `test/<file>.<ext>` (not under another folder, so `src/test/x.ts` passes), or a workflow the scaffold does not write. */
const PROJECT_PATH = /(?<![\w-])(?:(?:scripts|lib|bin)\/[\w.*{}-]+(?:\/[\w.*{}-]+)*|(?<!\/)test\/[\w*{}-]+\.[\w.*{}-]*[\w*}]|(?:\.github\/workflows\/)?[\w*-]+\.ya?ml)(?![\w-])/g;
const OWNED_PATHS = new Set(OWNED_FILES.map(o => o.path));
function isConsumerPath(p: string): boolean {
  if (/^(?:scripts|lib|bin)\//.test(p)) return false;
  return OWNED_PATHS.has(p.includes("/") ? p : `.github/workflows/${p}`);
}

function frontmatter(content: string): string {
  return content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1] ?? "";
}

function body(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
}

/** Every repo-specific identifier in the rule bodies given, as one line each. */
function scanRules(rules: { filename: string; content: string }[]): string[] {
  const found: string[] = [];
  for (const rule of rules) {
    const lines: { text: string; at: string; fm: boolean }[] = [];
    frontmatter(rule.content).split("\n").forEach((text, i) => lines.push({ text, at: `frontmatter:${i + 1}`, fm: true }));
    body(rule.content).split("\n").forEach((text, i) => lines.push({ text, at: String(i + 1), fm: false }));
    for (const { text, at, fm } of lines) {
      for (const { name, re } of FORBIDDEN) {
        if (fm && !FRONTMATTER_OK.has(name)) continue;
        for (const m of text.matchAll(re)) {
          if (EXAMPLE_IDS[basename(rule.filename)]?.has(m[0])) continue;
          found.push(`${rule.filename}:${at} ${name} ${m[0]}: ${text.trim().slice(0, 90)}`);
        }
      }
      if (fm) continue;
      for (const m of text.matchAll(PROJECT_PATH)) {
        if (isConsumerPath(m[0])) continue;
        found.push(`${rule.filename}:${at} a path only one project has ${m[0]}: ${text.trim().slice(0, 90)}`);
      }
    }
  }
  return found;
}

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "baseline-rule-identifiers-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "bare-project" }));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("baseline rule bodies carry no repo-specific identifier", () => {
  test("no baseline rule body names an issue, ADR, date, criterion or one project's spec path", () => {
    const rules = generateScopedRules(scanProject(root));
    const names = rules.map(r => r.filename);
    for (const expected of EXPECTED_RULES) {
      expect(names, `the baseline render lost ${expected}, so it was not read`).toContain(expected);
    }
    const found = scanRules(rules);
    expect(found, `repo-specific identifiers in baseline rule bodies:\n${found.join("\n")}`).toEqual([]);
  });

  test("no consumer process file body names an issue, pull request, ADR, date or criterion (#5466)", () => {
    // The process files `scaffold` writes beside the rules: the work loop, the
    // dry run and the ADR template are followed by every consumer's agents.
    const files = processFiles(false, undefined, "bun test");
    const paths = files.map(f => f.path);
    for (const expected of [WORK_LOOP_COMMAND_PATH, DRY_RUN_COMMAND_PATH, ADR_TEMPLATE_PATH, BOARD_COMMAND_PATH, CARD_TEMPLATE_PATH]) {
      expect(paths, `the process render lost ${expected}, so it was not read`).toContain(expected);
      const file = files.find(f => f.path === expected);
      expect(file?.content, `${expected} rendered no content, so it was not read`).toBeTruthy();
    }
    // Bodies only: a command's frontmatter `updated:` is the doc date every generated doc carries.
    const bodies = files.map(f => ({ filename: basename(f.path), content: body(f.content ?? "") }));
    const found = scanRules(bodies);
    expect(found, `repo-specific identifiers in consumer process file bodies:\n${found.join("\n")}`).toEqual([]);
    // Control: a planted body with no identifier reads clean through the same scan.
    expect(scanRules([{ filename: "planted.md", content: "run the suite\n" }])).toEqual([]);
  });

  test("the renovate config, hooks registry and code map the scaffold writes name no rungate issue, ADR or path (#5491)", () => {
    // Rendered from the generators the scaffold writes them with, as the writer serializes them.
    const renders = [
      { filename: "renovate.json", content: renovateConfigJson() },
      { filename: "hooks.json", content: JSON.stringify(buildDefaultHooks(), null, 2) + "\n" },
      // Body only: the code map's frontmatter `updated:` is the doc date every generated file carries.
      { filename: "CODE-MAP.md", content: body(generateCodeMap(scanProject(root))) },
    ];
    for (const r of renders) {
      expect(r.content.trim().length, `${r.filename} rendered no content, so it was not read`).toBeGreaterThan(0);
    }
    const found = scanRules(renders);
    expect(found, `rungate references in the generated consumer files:\n${found.join("\n")}`).toEqual([]);
    expect(FRESHNESS_NOTICE).not.toContain("22 of 50");
    // Control: the same scan over the hooks render with `(#67)` planted back finds exactly one line.
    const hooks = renders.find(r => r.filename === "hooks.json")?.content ?? "";
    expect(hooks, "the hooks render is in the case's list").not.toBe("");
    const planted = hooks.replace("Hands a full suite its concurrency slot back when it finishes", "Hands a full suite its concurrency slot back when it finishes (#67)");
    expect(planted).not.toBe(hooks);
    expect(scanRules([{ filename: "hooks.json", content: planted }])).toHaveLength(1);
  });

  test("the scan can fail: a planted incident is found in every form, and a clean rule is not", () => {
    // Runs the real scan over planted rules, so a change to the loop, the
    // frontmatter read or the allowlist turns it red, not only a pattern edit.
    const planted = [
      "---\ndescription: x\n---\n",
      "On 2026-10-06 one session described #70 as unclaimed (ADR-031, SC-640),",
      "see specs/bootstrap-data-flow/ for the promise.\n",
    ].join("\n");
    const found = scanRules([{ filename: "planted.md", content: planted }]);
    for (const hit of ["an issue number #70", "an ADR number ADR-031", "a calendar date 2026-10-06", "a success-criterion id SC-640", "a path into one project's spec folder specs/bootstrap-data-flow"]) {
      expect(found.some(f => f.includes(hit)), `the scan missed: ${hit}`).toBe(true);
    }
    expect(found.length).toBe(5);
    // The example allowlist is per file.
    expect(scanRules([{ filename: "claiming-sc-coverage.md", content: "an example #81 / SC-9012\n" }])).toEqual([]);
    expect(scanRules([{ filename: "planted.md", content: "an example #81\n" }]).length).toBe(1);
  });

  test("SC-1931: the scan finds a path only one project has, and lets a consumer's own path through", () => {
    // The path half: rungate's own script and workflow are not a consumer's.
    for (const path of ["scripts/agent-test.ts", "lib/cli-commands.ts", "bin/rungate.ts", "issue-audit.yml", ".github/workflows/issue-audit.yml", "scripts/*.ts", ".github/workflows/*.yml", "./scripts/a.ts", "$ROOT/scripts/a.ts"]) {
      const found = scanRules([{ filename: "planted.md", content: `run \`bun ${path}\` now\n` }]);
      expect(found.length, `the scan missed the path ${path}`).toBe(1);
      expect(found[0]).toContain("a path only one project has");
    }
    // A file the scaffold writes into every consumer is the consumer's own.
    for (const path of [".github/workflows/ci.yml", ".github/workflows/adr-accepted.yml", "adr-accepted.yml", "docs/adr/TEMPLATE.md", ".claude/rungate/config.json", "test/scaffold-conformity.test.ts", "src/test/x.ts"]) {
      expect(scanRules([{ filename: "planted.md", content: `see \`${path}\`\n` }]), `${path} is a consumer's file`).toEqual([]);
    }
  });

  test("the harness-managed body is the preamble line and the owned-files table, and nothing else", () => {
    const rules = generateScopedRules(scanProject(root));
    const rule = rules.find(r => r.filename === "harness-managed.md");
    expect(rule, "the baseline render lost harness-managed.md").toBeDefined();
    const preamble = 'Managed by rungate: **do not edit directly.** The Strategy column says what "managed" means per file.';
    // The equality is the guard: a legend, a section or an incident added back changes it.
    expect(body(rule!.content).replace(/^\n/, "")).toBe(`${preamble}\n\n${ownedFilesTable()}\n`);
    // Every owned row is in the body, so a dropped row cannot hide behind the equality's own table call.
    for (const o of OWNED_FILES) {
      expect(body(rule!.content), `the table lost the row for ${o.path}`).toContain(`\`${o.path}\``);
    }
    // No generated rule carries the cut prose.
    for (const r of rules) {
      const text = body(r.content);
      for (const phrase of [
        "skipped forever", "once removed a consumer", "engine: copilot", "| Strategy | What re-scaffold does |",
        "### AGENTS.md is section-owned", "### An agent brief is section-owned too",
        "### The workflow files are job-owned, not file-owned", "### Every workflow file is reported, owned or not",
        // #5409: incidents from one project's sandbox that the prose scan cannot read.
        "ls -lO", "parseInt(raw)", "delete most of the file", "generator determinism",
        "all taken from the list above", "not a nicety", "unclaimed, small, self-contained",
      ]) {
        expect(text, `${r.filename} carries "${phrase}"`).not.toContain(phrase);
      }
    }
    // The frontmatter globs are every owned file that is not create-only, as today.
    const globs = frontmatter(rule!.content).split("\n").filter(l => l.startsWith("  - ")).map(l => JSON.parse(l.slice(4)));
    expect(globs).toEqual(OWNED_FILES.filter(f => f.strategy !== "create-only").map(f => f.path.replace("/*.md", "/**")));
    expect(globs.length).toBe(29);
  });

  test("the scan reads the spelled-out forms and the frontmatter", () => {
    const spelled = [
      "issue 208", "hornjason/rungate#5300", "ADR 051", "adr-051", "SC 1931", "2026/12/08", "Dec 8, 2026", "December 8 2026",
    ];
    for (const form of spelled) {
      expect(scanRules([{ filename: "planted.md", content: `as in ${form} once\n` }]).length, `the scan missed: ${form}`).toBeGreaterThan(0);
    }
    // A date in a `description:` is as foreign as one in the body; a `paths:` glob is not an identifier.
    const dated = scanRules([{ filename: "planted.md", content: "---\ndescription: set on 2026-10-06 (#70)\n---\nclean\n" }]);
    expect(dated.some(f => f.includes("a calendar date 2026-10-06"))).toBe(true);
    expect(dated.some(f => f.includes("an issue number #70"))).toBe(true);
    expect(scanRules([{ filename: "planted.md", content: "---\npaths:\n  - \"lib/cli-commands.ts\"\n---\nclean\n" }])).toEqual([]);
  });
});

// #5500: the files the scaffold copies rather than renders are read from the tree the run wrote.
describe("every file a bare consumer's first scaffold writes names no rungate issue, ADR, path or command (#5500)", () => {
  const REPO = join(import.meta.dir, "..");
  // Under a git hook GIT_DIR and friends are set; without this the temp repo's git would act on the real one.
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  const git = (cwd: string, ...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t.t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env, encoding: "utf-8" });

  /** The conformity suite's two lines the generator at `lib/scaffold/steps.ts` still renders; the change that drops them empties this list. */
  const OWED = [
    "test/scaffold-conformity.test.ts an issue number #3977",
    "test/scaffold-conformity.test.ts an issue number #4032",
  ];

  let consumer = "";
  let written: string[] = [];
  const view = () => git(consumer, "status", "--porcelain", "-uall", "--ignored").stdout.split("\n").filter(Boolean).map(l => l.slice(3));
  beforeAll(() => {
    consumer = mkdtempSync(join(tmpdir(), "baseline-consumer-"));
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "bare-project" }));
    git(consumer, "init", "-q");
    git(consumer, "add", "-A");
    git(consumer, "commit", "-q", "-m", "init");
    const run = spawnSync("bun", [join(REPO, "scripts/scaffold-project.ts"), consumer, "--fix"], { cwd: REPO, encoding: "utf-8", timeout: 90_000, env });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    // The tree decides what the run wrote, ignored files included (the scaffold's own .gitignore may hide one): a file the scaffold starts writing is read with no edit here.
    written = view();
  }, 120_000);
  afterAll(() => rmSync(consumer, { recursive: true, force: true }));

  test("the scan reads the tree, finds only the owed pair, and no command runs a `bun <file>.ts` the tree lacks", () => {
    // The view itself: a scan that read a shrunken list would pass with nothing to say.
    expect(written.length, "the scaffold wrote fewer files than the view expects, so it was not read").toBeGreaterThan(40);
    for (const expected of ["specs/SPEC-TEMPLATE.md", "CODE-MAP.md", "test/scaffold-conformity.test.ts", "AGENTS.md"]) {
      expect(written, `the written tree lost ${expected}, so it was not read`).toContain(expected);
    }
    // `.github/workflows/` is a separate card. The doc date every generated doc carries is not an identifier,
    // and a `"rungate/…"` import is how a consumer reaches the package, so it reads as the package name.
    const files = written.filter(p => !p.startsWith(".github/workflows/")).map(p => ({
      filename: p,
      content: readFileSync(join(consumer, p), "utf-8").replace(/^updated: .*$/m, "updated:").replace(/(["'])rungate\/[\w./-]+/g, "$1rungate"),
    }));
    const found = scanRules(files);
    const key = (f: string) => f.replace(/^(\S+?):\S+ /, "$1 ").replace(/: .*$/, "");
    expect(found.map(key).sort(), `rungate references in the files the scaffold wrote:\n${found.join("\n")}`).toEqual(OWED);
    // A command the consumer cannot run: `bun <file>.ts` where the tree lacks the file.
    const missingScripts = (fs: { filename: string; content: string }[]): string[] => {
      const missing: string[] = [];
      for (const f of fs) {
        f.content.split("\n").forEach((line, i) => {
          for (const m of line.matchAll(/\bbun (?:run )?(\.?\/?[\w./-]+\.ts)\b/g)) {
            if (!existsSync(join(consumer, m[1]))) missing.push(`${f.filename}:${i + 1} bun ${m[1]}`);
          }
        });
      }
      return missing;
    };
    const missing = missingScripts(files);
    expect(missing, `commands naming a file the consumer lacks:\n${missing.join("\n")}`).toEqual([]);
    // Control: the detector reads the spelling the code map used to carry, and lets a file the tree has through.
    expect(missingScripts([{ filename: "planted.md", content: "Re-run `bun generate-code-map.ts .` to refresh.\n" }])).toEqual(["planted.md:1 bun generate-code-map.ts"]);
    expect(missingScripts([{ filename: "planted.md", content: "run `bun test/scaffold-conformity.test.ts`\n" }])).toEqual([]);
    // Control: the view lists a file the consumer's git ignores, so a hidden file is read too.
    writeFileSync(join(consumer, "planted-ignored.txt"), "x\n");
    writeFileSync(join(consumer, ".git", "info", "exclude"), "planted-ignored.txt\n", { flag: "a" });
    expect(view(), "the view lost an ignored file").toContain("planted-ignored.txt");
    rmSync(join(consumer, "planted-ignored.txt"));
    // Control: a `test/` path the consumer lacks is found (the old template line 193 named `test/phase-*.test.ts`), and one it has is not.
    expect(scanRules([{ filename: "planted.md", content: "(see `test/phase-*.test.ts`).\n" }]).length, "a test path the consumer lacks went unread").toBe(1);
    expect(scanRules([{ filename: "planted.md", content: "see `test/scaffold-conformity.test.ts`.\n" }])).toEqual([]);
    // Control: the same scan reads a planted rungate path in the written template.
    const template = files.find(f => f.filename === "specs/SPEC-TEMPLATE.md")!;
    expect(scanRules([{ filename: template.filename, content: template.content + "\nsee lib/conformity.ts\n" }]).length).toBe(found.filter(f => f.startsWith("specs/SPEC-TEMPLATE.md")).length + 1);
  });

  test("the template's examples are the registry's, in order, and each holds on the consumer (#5500)", () => {
    const registry = JSON.parse(readFileSync(join(REPO, "config/matcher-registry.json"), "utf-8")) as { name: string; example: string }[];
    const template = readFileSync(join(consumer, "specs/SPEC-TEMPLATE.md"), "utf-8");
    const examples = [...template.matchAll(/^\*\*Example:\*\* `- \[ \] SC-N: (.*)`$/gm)].map(m => m[1]);
    expect(registry.length, "the registry was not read").toBeGreaterThan(19);
    expect(examples).toEqual(registry.map(r => r.example));
    const failing: string[] = [];
    for (const statement of examples) {
      const assertion = matchPattern({ id: "SC-9500", statement, checked: true, specFile: "FIXTURE-SPEC.md" }, consumer);
      if (!assertion) { failing.push(`${statement}: matches no handler`); continue; }
      try { assertion(consumer); } catch (e) { failing.push(`${statement}: ${(e as Error).message.split("\n")[0]}`); }
    }
    expect(failing, `template examples that do not hold on a bare consumer:\n${failing.join("\n")}`).toEqual([]);
    // Control: an example about rungate's own package fails on the consumer.
    const control = matchPattern({ id: "SC-9500", statement: "package.json name field equals [rungate]", checked: true, specFile: "FIXTURE-SPEC.md" }, consumer);
    expect(control, "the control statement matched no handler").not.toBeNull();
    expect(() => control!(consumer)).toThrow();
    // The pointer example is credited by the file-exists handler (it matches first) on existence alone, so the pointer itself is read here:
    // the consumer's CLAUDE.md names AGENTS.md, and the same check goes red on a CLAUDE.md with the pointer line removed.
    const pointerExample = registry.find(r => r.example.startsWith("CLAUDE.md exists with pointer to"))!;
    expect(pointerExample, "the registry lost the pointer example").toBeDefined();
    const pointerTarget = pointerExample.example.replace(/^.*pointer to /, "");
    const pointerHolds = (root: string): boolean => existsSync(join(root, "CLAUDE.md")) && readFileSync(join(root, "CLAUDE.md"), "utf-8").includes(pointerTarget);
    expect(pointerHolds(consumer), `the consumer's CLAUDE.md does not point to ${pointerTarget}`).toBe(true);
    const noPointer = mkdtempSync(join(tmpdir(), "baseline-nopointer-"));
    try {
      writeFileSync(join(noPointer, "CLAUDE.md"), readFileSync(join(consumer, "CLAUDE.md"), "utf-8").split("\n").filter(l => !l.includes(pointerTarget)).join("\n"));
      expect(pointerHolds(noPointer), "a CLAUDE.md with the pointer line removed still held").toBe(false);
    } finally { rmSync(noPointer, { recursive: true, force: true }); }
    // Controls: the handlers behind the other examples throw on a false statement too, so "does not throw" is a real reading of "holds".
    for (const statement of ["AGENTS.md contains [no-such-heading-anywhere]", "AGENTS.md frontmatter has status = archived"]) {
      const failing = matchPattern({ id: "SC-9500", statement, checked: true, specFile: "FIXTURE-SPEC.md" }, consumer);
      expect(failing, `the control statement matched no handler: ${statement}`).not.toBeNull();
      expect(() => failing!(consumer), statement).toThrow();
    }
  });
});
