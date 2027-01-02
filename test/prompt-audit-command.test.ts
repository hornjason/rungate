/**
 * Covers SC-2805 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md).
 *
 * #2606: `rungate prompt-audit` runs every rendered-surface lint plus
 * pressure-density and dangling-path on a consumer, labels each finding
 * consumer-owned or harness-owned, and writes rungate's findings as upstream
 * drafts without filing them (ADR-024 decision 7).
 *
 * Every case runs against the golden fixture rendered by the consumer's own
 * command, `rungate scaffold <dir> --fix`, then planted. Ownership is asserted
 * on both sides of each boundary the scaffold preserves, because a reader
 * that called everything one owner would pass any one-sided case.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  PRESSURE_FLOOR,
  PROMPT_AUDIT_LINTS,
  USER_AUDIT_LINTS,
  USER_PREFIX,
  USER_SURFACE_UNREAD,
  formatAudit,
  lineOwners,
  orphanNote,
  preStampNote,
  projectGeneratedSet,
  recordedProfile,
  undecidedLine,
  undecidedNote,
  type GeneratedSet,
  looksLikeRepoPath,
  promptAudit,
  upstreamBodies,
  writeUpstreamBodies,
  type PromptAudit,
} from "../lib/prompt-audit";
import { symptomKeys } from "../lib/finding-arbiter";
import { NAMES_NONE } from "../lib/board-mirror";
import { generateScopedRules } from "../lib/generators/agents-md";
import { mockProjectScan } from "../lib/generators/types";
import { SURFACE_LINTS, USER_SURFACE, UnreadSurface, WALK_ENTRY_CAP, lintRenderedTree, presenceRecorder, readRenderedSurface } from "../lib/surface-lint";
import { ACCEPT_GENERATED_RULE, acceptGeneratedAdvice, generatedVersionSteps, stampProvenance } from "../lib/rule-provenance";
import { PROFILE_RECORD_PATH, RULES_NOT_MINIMAL, profileRecord } from "../lib/scaffold/profiles";
import { commitFixture, initFixtureRepo } from "./helpers/git-fixture";

const ROOT = join(import.meta.dir, "..");
const FIXTURE = join(import.meta.dir, "fixtures", "golden-project");
const scratch = mkdtempSync(join(tmpdir(), "rg-2606-prompt-audit-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** `rungate scaffold <root> --fix`, the consumer's own command, asserted to exit 0; its stdout. */
function scaffoldFix(root: string, ...args: string[]): string {
  const r = spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "scaffold", root, "--fix", ...args], {
    cwd: root,
    encoding: "utf-8",
    timeout: 120_000,
    env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "", GITHUB_API_URL: "http://127.0.0.1:1" },
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

let rendered = "";
beforeAll(() => {
  rendered = join(scratch, "rendered");
  cpSync(FIXTURE, rendered, { recursive: true });
  initFixtureRepo(rendered);
  commitFixture(rendered, "init fixture consumer");
  scaffoldFix(rendered);
}, 180_000);

/**
 * Restamp each rule or command file in `root` the way the generator would
 * after writing it (#2835). Ownership is the scaffold's own reading: text a
 * stamp covers is rungate's, so a test planting rungate-written text into a
 * generated rule has to stamp it, exactly as a render would.
 */
function restamped(root: string, ...files: string[]): string {
  for (const f of files) writeFileSync(join(root, f), stampProvenance(readFileSync(join(root, f), "utf-8")));
  return root;
}

/** A copy of the render with each `[path, text]` appended to (or creating) that file. */
function planted(...edits: [string, string][]): string {
  const root = join(scratch, `planted-${Math.random().toString(36).slice(2)}`);
  cpSync(rendered, root, { recursive: true });
  for (const [rel, text] of edits) {
    const at = join(root, rel);
    mkdirSync(join(at, ".."), { recursive: true });
    writeFileSync(at, (existsSync(at) ? readFileSync(at, "utf-8") : "") + "\n" + text + "\n");
  }
  return root;
}

const of = (audit: PromptAudit, lint: string) => audit.findings.filter(f => f.lint === lint).map(f => `${f.owner} ${f.file}`);

/** Six markers in about sixty words: over both the floor and the rate. */
const PRESSURE = "You MUST read this. You MUST NOT skip it. NEVER edit it. This is CRITICAL and IMPORTANT, and it is MANDATORY for every agent working in this project today.";

describe("SC-2805: `rungate prompt-audit` runs the rendered-surface lints plus pressure-density and dangling-path lints on a consumer, labels each finding consumer-owned or harness-owned, and writes harness-owned findings as reporting-upstream.md bodies without filing them", () => {
  test("every lint runs, the clean render has no finding, and the reader saw real files", () => {
    const audit = promptAudit(rendered);
    expect(audit.lints).toEqual([...SURFACE_LINTS.map(l => l.name), "pressure-density", "dangling-path"]);
    expect(PROMPT_AUDIT_LINTS).toEqual(audit.lints);
    expect(audit.findings).toEqual([]);
    // Not vacuous: the render has generated rules and briefs for the owners below.
    expect(readdirSync(join(rendered, ".claude", "rules")).length).toBeGreaterThan(3);
    expect(existsSync(join(rendered, ".claude", "agents", "marcus.md"))).toBe(true);
  });

  // #5477: a consumer with no spec yet has no specs rule, and the discovery brief
  // says what that means on the line that names it. The audit must not draft an
  // upstream report against rungate for a sentence rungate wrote on purpose.
  test("a tree with no spec and no specs rule has no harness-owned dangling-read-target finding and writes no upstream body", () => {
    const root = planted();
    rmSync(join(root, "specs"), { recursive: true, force: true });
    rmSync(join(root, ".claude", "rules", "specs-routing.md"), { force: true });
    expect(readFileSync(join(root, ".claude", "agents", "discovery.md"), "utf-8")).toContain(".claude/rules/specs-routing.md");
    const audit = promptAudit(root);
    expect(audit.findings.filter(f => /specs-routing/.test(f.message)).map(f => `${f.owner} ${f.file}: ${f.message}`)).toEqual([]);
    expect([...upstreamBodies(audit).keys()]).toEqual([]);
  });

  test("pressure-density: enough markers at a high enough rate is a finding; fewer, or the same spread thin, is not", () => {
    expect(of(promptAudit(planted(["CLAUDE.md", PRESSURE])), "pressure-density")).toEqual(["consumer CLAUDE.md"]);
    // One under the floor.
    const four = "You MUST read this. NEVER edit it. This is CRITICAL and IMPORTANT for every agent.";
    expect((four.match(/\b(?:MANDATORY|NEVER|CRITICAL|MUST|IMPORTANT|ZERO EXCEPTIONS)\b/g) ?? []).length).toBe(PRESSURE_FLOOR - 1);
    expect(of(promptAudit(planted(["CLAUDE.md", four])), "pressure-density")).toEqual([]);
    // Six markers in about 3,000 words is under the rate.
    const thin = `${PRESSURE}\n\n${"This line is ordinary guidance for the project. ".repeat(400)}`;
    expect(of(promptAudit(planted(["CLAUDE.md", thin])), "pressure-density")).toEqual([]);
    // Lower-case words are not pressure, and a fenced example is not read.
    expect(of(promptAudit(planted(["CLAUDE.md", PRESSURE.toLowerCase()])), "pressure-density")).toEqual([]);
    expect(of(promptAudit(planted(["CLAUDE.md", "```\n" + PRESSURE + "\n```"])), "pressure-density")).toEqual([]);
  });

  test("dangling-path: a path whose directory exists and file does not is a finding; anything else is not", () => {
    const audit = promptAudit(planted(["CLAUDE.md", "The rules live in `specs/RETIRED-SPEC.md`."]));
    expect(audit.findings.filter(f => f.lint === "dangling-path").map(f => f.message)).toEqual([
      expect.stringContaining("names `specs/RETIRED-SPEC.md`; its directory exists and the file does not"),
    ]);
    for (const quiet of [
      "See `specs/api-spec.md`.", // exists
      "See `nowhere/at-all.md`.", // no such directory: an example, not a reference
      "See `specs/*.md`.", // a pattern
      "```\nsee `specs/RETIRED-SPEC.md`\n```", // fenced
      "See `node_modules/rungate/AGENTS.md`.", // the package, not the project
      "See `specs/RETIRED-SPEC.md` (absent: the project has none).", // the line says it may be missing (#5477)
    ]) {
      expect(of(promptAudit(planted(["CLAUDE.md", quiet])), "dangling-path"), quiet).toEqual([]);
    }
  });

  // #2779: an example path in a rendered rule names no directory any tree has,
  // so rungate's own audit reports no harness-owned dangling-path finding on
  // rungate, where `lib/scaffold/` exists. A real file would dangle in every
  // consumer with that directory. This pins that one lint, not the whole audit.
  test("rungate's own tree has no harness-owned dangling-path finding", () => {
    expect(promptAudit(ROOT).findings.filter(f => f.lint === "dangling-path" && f.owner === "harness").map(f => `${f.file}: ${f.message}`)).toEqual([]);
  });

  // #2781: a rendered harness line that names one of rungate's own files
  // dangles in any consumer that has the same directory, and lib/ is common.
  // The fixture has none of them, so they are planted here: one file in each
  // directory rungate tracks, nested ones included, which makes each directory
  // exist without supplying any file a rendered line names. Read from git, so
  // a directory rungate adds is planted too (#2808 review: a hand list of nine
  // top-level directories missed `templates/agent-briefs/`). Dot-directories
  // and the fixtures are left out: they are the rendered surface itself, and
  // test data.
  test("a consumer laid out like rungate gets no harness-owned dangling-path finding", () => {
    const tracked = spawnSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf-8" }).stdout.split("\n").filter(Boolean);
    const dirs = [...new Set(tracked.map(f => f.slice(0, Math.max(0, f.lastIndexOf("/")))))]
      .filter(d => d !== "" && !d.startsWith(".") && !d.startsWith("test/fixtures") && !d.includes("node_modules"))
      .sort();
    expect(dirs.length, "git listed no directories, so nothing was planted").toBeGreaterThan(40);
    expect(dirs).toContain("templates/agent-briefs");
    const root = planted(...dirs.map((d): [string, string] => [`${d}/consumer-own-2781.ts`, "export {};"]));
    const dangling = promptAudit(root).findings
      .filter(f => f.lint === "dangling-path" && f.owner === "harness")
      .map(f => `${f.file}: ${f.message}`);
    expect(dangling).toEqual([]);
  });

  // #2784: every lint, not one. The same reading runs on rungate's own tree and
  // on a render planted with one harness-owned trigger per lint, so the empty
  // reading on rungate is only believed for lints the planted case shows it
  // can see.
  const harnessFindings = (root: string): string[] =>
    promptAudit(root).findings.filter(f => f.owner === "harness").map(f => `${f.lint} ${f.file}: ${f.message}`);

  test("rungate's own tree has no harness-owned finding of any lint", () => {
    expect(harnessFindings(ROOT)).toEqual([]);
  });

  // #2799 review: `lints` is a constant, so its length proved nothing ran, and
  // one planted lint left the other four unwitnessed. Each lint the audit
  // registers gets its own trigger here, in a file rungate owns, so a lint
  // dropped from the run or a lint's findings filtered out turns this red.
  test("the same reading names a harness-owned finding of every lint, on a render planted for each", () => {
    const triggers: Record<string, [string, string]> = {
      "dangling-read-target": [".claude/agents/discovery.md", "Look up the governing spec in the AGENTS.md Specs table."],
      "template-artifact": [".claude/agents/marcus.md", "Read ${SOURCE_DIRS} first."],
      "stale-count": [".claude/rules/docs-routing.md", "| Decisions | `docs/adr/` (3 files) |"],
      "pressure-density": [".claude/rules/key-files.md", PRESSURE],
      "dangling-path": ["AGENTS.md", "The rules live in `specs/RETIRED-SPEC.md`."],
    };
    // Every lint the registry runs, plus the audit's own two, has a trigger:
    // a lint added without one fails here rather than going unwitnessed.
    const registered = [...SURFACE_LINTS.map(l => l.name), "pressure-density", "dangling-path"];
    expect(registered.length).toBeGreaterThanOrEqual(5);
    expect(Object.keys(triggers).sort()).toEqual([...registered].sort());
    const root = restamped(planted(...Object.values(triggers)), ".claude/rules/docs-routing.md", ".claude/rules/key-files.md");
    expect([...promptAudit(root).lints].sort()).toEqual([...registered].sort());
    const found = new Set(harnessFindings(root).map(h => h.split(" ")[0]));
    expect(registered.filter(l => !found.has(l)), "these lints found nothing in a render planted for them").toEqual([]);
  });

  // #2780 review: the filing rule's example is a placeholder, not a path, so an
  // agent that copies it names no path, and two reports that both copied it
  // share no duplicate key.
  test("the reporting-upstream example is read as a placeholder by both the lint and the filing gate's keys", () => {
    const rule = readFileSync(join(ROOT, ".claude", "rules", "reporting-upstream.md"), "utf-8");
    const line = rule.split("\n").find(l => l.includes("path with its directory"));
    expect(line, "the rule's example line").toBeDefined();
    const tokens = [...line!.matchAll(/`([^`]+)`/g)].map(m => m[1]!);
    expect(tokens.length).toBeGreaterThan(0);
    for (const t of tokens) expect(looksLikeRepoPath(t), t).toBe(false);
    expect(symptomKeys({ title: "t", body: line! } as Parameters<typeof symptomKeys>[0]).filter(k => k.startsWith("file:"))).toEqual([]);
  });

  test("a finding belongs to whoever wrote the line: each preserved section on both sides of its boundary", () => {
    const artifact = "Read the files in ${SOURCE_DIRS} first.";
    const owners = (root: string) => of(promptAudit(root), "template-artifact");
    // AGENTS.md: rungate's, except under ## Hard Constraints.
    expect(owners(planted(["AGENTS.md", artifact]))).toEqual(["harness AGENTS.md"]);
    const agents = readFileSync(join(rendered, "AGENTS.md"), "utf-8");
    expect(agents).toMatch(/^## Hard Constraints/m);
    const underHard = planted();
    writeFileSync(join(underHard, "AGENTS.md"), agents.replace(/^(## Hard Constraints[^\n]*\n)/m, `$1\n${artifact}\n`));
    expect(owners(underHard)).toEqual(["consumer AGENTS.md"]);
    // A generated rule: rungate's while its stamp covers the text, except under ## Project-owned (#2835).
    expect(owners(restamped(planted([".claude/rules/key-files.md", artifact]), ".claude/rules/key-files.md"))).toEqual(["harness .claude/rules/key-files.md"]);
    expect(owners(planted([".claude/rules/key-files.md", `## Project-owned\n\n${artifact}`]))).toEqual(["consumer .claude/rules/key-files.md"]);
    // Edited outside the section since rungate stamped it: the scaffold keeps it as the project's, and so does this.
    expect(owners(planted([".claude/rules/key-files.md", artifact]))).toEqual(["consumer .claude/rules/key-files.md"]);
    // A generated rule from a scaffold that did not stamp yet: the scaffold preserves it, so it is the project's (#2835).
    const unstamped = planted();
    const keyFiles = join(unstamped, ".claude", "rules", "key-files.md");
    writeFileSync(keyFiles, readFileSync(keyFiles, "utf-8").replace(/^generated-sha:.*\n/m, "") + `\n${artifact}\n`);
    expect(readFileSync(keyFiles, "utf-8")).not.toContain("generated-sha:");
    expect(owners(unstamped)).toEqual(["consumer .claude/rules/key-files.md"]);
    // A rule the project wrote is the project's.
    expect(owners(planted([".claude/rules/our-own.md", `---\ndescription: our own rule, written by hand\n---\n\n${artifact}`]))).toEqual(["consumer .claude/rules/our-own.md"]);
    // A brief: rungate's, except under ## Project Constraints; a brief with no template is the project's.
    expect(owners(planted([".claude/agents/marcus.md", artifact]))).toEqual(["harness .claude/agents/marcus.md"]);
    expect(owners(planted([".claude/agents/marcus.md", `## Project Constraints\n\n${artifact}`]))).toEqual(["consumer .claude/agents/marcus.md"]);
    expect(owners(planted([".claude/agents/our-agent.md", artifact]))).toEqual(["consumer .claude/agents/our-agent.md"]);
    // CLAUDE.md is the project's.
    expect(owners(planted(["CLAUDE.md", artifact]))).toEqual(["consumer CLAUDE.md"]);
  });

  test("the generator decides which rule names are rungate's, so a new generated rule needs no second list", () => {
    const set = fullSet();
    for (const r of readdirSync(join(rendered, ".claude", "rules"))) {
      const text = readFileSync(join(rendered, ".claude", "rules", r), "utf-8");
      if (/^generated-sha:/m.test(text)) expect(set.files.has(`.claude/rules/${r}`), `${r} is stamped by the scaffold but not in the generated set`).toBe(true);
    }
    expect([...set.files.keys()].filter(p => p.startsWith(".claude/commands/")).sort()).toEqual([".claude/commands/board.md", ".claude/commands/dry-run.md", ".claude/commands/work-loop.md"]);
    // #2835: a generated name decides no owner; it only earns the note.
    expect(lineOwners(".claude/rules/docs-routing.md", "no stamp at all\n", presenceRecorder().presence, undefined, set).every(o => o === "consumer")).toBe(true);
    expect(preStampNote(".claude/rules/docs-routing.md", "no stamp at all\n", set)).toContain(ACCEPT_GENERATED_RULE);
    expect(preStampNote(".claude/rules/our-own.md", "no stamp at all\n", set), "a name the generator never writes").toBeNull();
    const stampedEdited = readFileSync(join(rendered, ".claude", "rules", "docs-routing.md"), "utf-8") + "\nan edit\n";
    expect(preStampNote(".claude/rules/docs-routing.md", stampedEdited, set), "an edited stamped file would lose the edit").toBeNull();
    // Review of #2852, round 5: the note says what the audit read and gives the
    // one command; it makes no promise about what the scaffold does on its own,
    // because each promise it made was wrong for some file (a `## Project-owned`
    // section is always kept, never adopted).
    const note = preStampNote(".claude/rules/docs-routing.md", "no stamp at all\n", set) ?? "";
    expect(note).toContain("this audit reads it as yours");
    for (const promise of ["decides", "adopt", "keeps it", "will "]) expect(note, promise).not.toContain(promise);
    expect(note.endsWith(generatedVersionSteps("no stamp at all\n")), "the note's steps are the shared ones, not a copy").toBe(true);
    // Review of #2852: the scaffold's PRESERVED advice never tells a consumer to delete an edit without saying so.
    expect(acceptGeneratedAdvice("no stamp at all\n")).toContain(`re-run \`${ACCEPT_GENERATED_RULE}\``);
    // Round 3 of #2852: a delete discards a `## Project-owned` section too, and
    // both surfaces that advise one say so.
    for (const advice of [acceptGeneratedAdvice("no stamp at all\n"), acceptGeneratedAdvice(null), preStampNote(".claude/rules/docs-routing.md", "no stamp at all\n", set) ?? ""]) {
      expect(advice, advice).toContain("discards everything in it, a `## Project-owned` section included");
    }
    expect(acceptGeneratedAdvice(null)).toContain("to accept it, delete the file");
    expect(acceptGeneratedAdvice(stampedEdited)).toContain("discards the edit");
    expect(acceptGeneratedAdvice(stampedEdited)).toContain("## Project-owned");
    // Every PRESERVED line asks the helper: no scaffold file spells the advice itself.
    for (const f of ["lib/scaffold/steps.ts", "lib/scaffold/write-steps.ts"]) {
      const src = readFileSync(join(ROOT, f), "utf-8");
      expect(src.includes("to accept it, delete the file"), `${f} spells the advice instead of calling acceptGeneratedAdvice`).toBe(false);
      expect(src.includes("acceptGeneratedAdvice("), `${f} does not ask acceptGeneratedAdvice`).toBe(true);
    }
  });

  // Review of #2852: a stamped rule the generator no longer writes is rewritten
  // by no scaffold, so calling it rungate's drafted an upstream fix that could
  // never land. It is the project's to delete, and the finding says so.
  test("#2835: a stamped rule the generator no longer writes is the project's, and its findings say to delete it", () => {
    const stamped = readFileSync(join(rendered, ".claude", "rules", "docs-routing.md"), "utf-8");
    const set = fullSet();
    expect(lineOwners(".claude/rules/docs-routing.md", stamped, presenceRecorder().presence, undefined, set).some(o => o === "harness")).toBe(true);
    expect(lineOwners(".claude/rules/old-rule.md", stamped, presenceRecorder().presence, undefined, set).every(o => o === "consumer")).toBe(true);
    expect(orphanNote(".claude/rules/old-rule.md", stamped, set)).toContain("no longer generates");
    expect(orphanNote(".claude/rules/docs-routing.md", stamped, set)).toBeNull();
    expect(orphanNote(".claude/rules/our-own.md", "no stamp at all\n", set)).toBeNull();

    const artifact = "Read the files in ${SOURCE_DIRS} first.";
    const root = restamped(planted([".claude/rules/old-rule.md", `---\ndescription: a rule an older rungate generated\n---\n\n${artifact}\n`]), ".claude/rules/old-rule.md");
    expect(readFileSync(join(root, ".claude", "rules", "old-rule.md"), "utf-8")).toContain("generated-sha:");
    const audit = promptAudit(root);
    const found = audit.findings.filter(f => f.file === ".claude/rules/old-rule.md" && f.lint === "template-artifact");
    expect(found.map(f => f.owner)).toEqual(["consumer"]);
    expect(found[0]!.message).toContain("no longer generates");
    expect([...upstreamBodies(audit).values()].join("\n")).not.toContain("old-rule.md");
  });

  // #2835: prompt-audit called a pre-stamp docs-routing.md rungate's and
  // drafted an upstream report about its counts, while scaffold --fix kept the
  // same file as hand-authored, so nothing ever fixed it. Both tools are asked
  // about one file here, together.
  test("#2835: an unstamped generated rule is the project's to both tools, and the one command they name takes the generator's version", () => {
    const root = planted();
    const rule = join(root, ".claude", "rules", "docs-routing.md");
    writeFileSync(rule, readFileSync(rule, "utf-8").replace(/^generated-sha:.*\n/m, "") + "\n| Decisions | `docs/adr/` (3 files) |\n");
    const before = readFileSync(rule, "utf-8");
    const stale = promptAudit(root).findings.filter(f => f.lint === "stale-count" && f.file === ".claude/rules/docs-routing.md");
    expect(stale.map(f => f.owner)).toEqual(["consumer"]);
    expect(stale[0]!.message).toContain(ACCEPT_GENERATED_RULE);
    expect(upstreamBodies(promptAudit(root)).has("stale-count"), "drafted upstream for a file the scaffold keeps").toBe(false);

    const scaffold = () =>
      spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "scaffold", root, "--fix"], {
        cwd: root,
        encoding: "utf-8",
        timeout: 120_000,
        env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "", GITHUB_API_URL: "http://127.0.0.1:1" },
      });
    // Review of #2852: a stamped rule edited by hand is preserved too, and its
    // advice says the delete discards the edit rather than offering it plainly.
    const edited = join(root, ".claude", "rules", "key-files.md");
    writeFileSync(edited, readFileSync(edited, "utf-8") + "\nAn edit the project made.\n");
    const first = scaffold();
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("PRESERVED: .claude/rules/docs-routing.md (hand-authored — no harness provenance marker)");
    expect(first.stdout).toContain(`re-run \`${ACCEPT_GENERATED_RULE}\``);
    const editedLine = first.stdout.split("\n").find(l => l.trimStart().startsWith("PRESERVED: .claude/rules/key-files.md"));
    expect(editedLine, first.stdout).toBeDefined();
    expect(editedLine).toContain("discards the edit");
    expect(editedLine).not.toContain("to accept it, delete the file");
    expect(readFileSync(rule, "utf-8"), "the scaffold rewrote a file it reported keeping").toBe(before);

    rmSync(rule);
    const second = scaffold();
    expect(second.status, second.stderr).toBe(0);
    const after = readFileSync(rule, "utf-8");
    expect(after).toMatch(/^generated-sha:/m);
    expect(after).not.toContain("(3 files)");
    expect(promptAudit(root).findings.filter(f => f.file === ".claude/rules/docs-routing.md")).toEqual([]);
    expect(lineOwners(".claude/rules/docs-routing.md", after, presenceRecorder().presence, undefined, projectGeneratedSet(root, { status: "recorded", profile: "full" })).includes("harness")).toBe(true);
  }, 300_000);

  test("rungate's findings become upstream drafts, the project's do not, and nothing is filed", () => {
    const root = planted([".claude/agents/marcus.md", "Read ${SOURCE_DIRS}."], ["CLAUDE.md", PRESSURE]);
    const audit = promptAudit(root);
    expect(audit.findings.map(f => `${f.owner} ${f.lint}`).sort()).toEqual(["consumer pressure-density", "harness template-artifact"]);
    const bodies = upstreamBodies(audit, "rungate 9.9.9, read for this test");
    expect([...bodies.keys()]).toEqual(["template-artifact"]);
    const body = bodies.get("template-artifact")!;
    for (const part of [
      /^Claim <N>: /m,
      /^Cannot be a comment: out-of-pr-diff$/m,
      /^## What must become true$/m,
      /^## Files this will change$/m,
      /^## How we will know$/m,
      /`\.claude\/agents\/marcus\.md`/, // a path with its directory, which the filing gate dedupes on
      /rungate 9\.9\.9/,
    ]) expect(body).toMatch(part);
    const out = join(scratch, `drafts-${Math.random().toString(36).slice(2)}`);
    expect(writeUpstreamBodies(bodies, out)).toEqual([join(out, "upstream-template-artifact.md")]);
    expect(readFileSync(join(out, "upstream-template-artifact.md"), "utf-8")).toBe(body);
    // Nothing that could file: no gh, no GitHub API, no network call, in the module or its script.
    for (const src of ["lib/prompt-audit.ts", "scripts/prompt-audit.ts"]) {
      const code = readFileSync(join(ROOT, src), "utf-8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
      expect(code, src).not.toMatch(/spawn|exec|fetch\(|Octokit|api\.github|["'`]gh["'`\s]/);
    }
  });

  /**
   * #3062: a draft is filed with the template's own command, so it carries
   * `from-consumer`. That label is what holds a report as awaiting rungate's
   * triage on the board (SC-2795). The literal is pinned here, as it is in
   * test/gen-agents-md.test.ts and test/board-snapshot.test.ts, so a mutant of
   * `CONSUMER_LABEL` reddens this case only while the draft reads the constant.
   */
  test("#3062: each draft opens with the template's filing command, so a filed draft carries `from-consumer`", () => {
    const root = planted([".claude/agents/marcus.md", "Read ${SOURCE_DIRS}."]);
    const body = upstreamBodies(promptAudit(root), "rungate 9.9.9, read for this test").get("template-artifact")!;
    const rule = generateScopedRules(mockProjectScan({ name: "consumer" })).find(r => r.filename === "reporting-upstream.md")!.content;
    const command = [...rule.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(m => m[1])[0]!.trimEnd();
    expect(body.startsWith("<!--"), "the draft does not open with how to file it").toBe(true);
    const opening = body.slice(0, body.indexOf("-->") + 3);
    expect(opening, "the draft's opening is not the template's filing command").toContain(command);
    expect(opening, "the draft is filed without the label the board's grace reads").toContain("--label from-consumer \\\n");
    expect(body.includes(NAMES_NONE), "the draft declines a criterion for the consumer (#1940)").toBe(false);
    // The opening is in every draft, so a key in it would make two drafts read as duplicates.
    expect(symptomKeys({ title: "t", body: opening } as Parameters<typeof symptomKeys>[0])).toEqual([]);
  });

  test("the command prints both owners, writes the drafts, and refuses a tree rungate did not render", () => {
    const root = planted([".claude/agents/marcus.md", "Read ${SOURCE_DIRS}."], ["CLAUDE.md", PRESSURE]);
    const out = join(scratch, `cli-${Math.random().toString(36).slice(2)}`);
    const run = (args: string[]) => spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "prompt-audit", ...args], { cwd: root, encoding: "utf-8" });
    const r = run(["--out", out]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("harness-owned (1)");
    expect(r.stdout).toContain("consumer-owned (1)");
    expect(r.stdout).toContain("NOT filed");
    expect(readdirSync(out)).toEqual(["upstream-template-artifact.md"]);
    const empty = mkdtempSync(join(scratch, "unrendered-"));
    const refused = run(["--project-root", empty]);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("UNMEASURED");
    expect(refused.stdout).not.toContain("finding(s)");
  });
});

/**
 * #2860: the audit's owner for a rule or command file is `decideRuleWrite`'s
 * decision over the project's own generated set. The scaffold records the profile it
 * ran with in `.claude/scaffold-profile.json`, the audit builds the project's
 * generated set from `scanProject` and that profile, and it asks
 * `decideRuleWrite` of each file. With no profile recorded, the files the
 * profile decides are UNMEASURED rather than guessed.
 */
describe("#2860: the audit reads a rule's owner from the project's own generated set and recorded profile", () => {
  const ARTIFACT = "Read the files in ${SOURCE_DIRS} first.";
  /** A copy of `from` holding `rel` from the full render with the artifact appended, restamped as a render would. */
  const withStampedRule = (from: string, rel: string): string => {
    const root = join(scratch, `stamped-${Math.random().toString(36).slice(2)}`);
    cpSync(from, root, { recursive: true });
    writeFileSync(join(root, rel), stampProvenance(readFileSync(join(rendered, rel), "utf-8") + `\n${ARTIFACT}\n`));
    return root;
  };
  const artifactIn = (root: string, rel: string) => promptAudit(root).findings.filter(f => f.file === rel && f.lint === "template-artifact");

  // A full render re-scaffolded with --profile minimal: the stamped rules
  // minimal drops stay in the tree untouched, which is the issue's case. A
  // tree minimal scaffolded from nothing has no config and no briefs, so the
  // audit refuses it as not rendered before any owner is read.
  let minimal = "";
  beforeAll(() => {
    minimal = join(scratch, "minimal");
    cpSync(rendered, minimal, { recursive: true });
    scaffoldFix(minimal, "--profile=minimal");
  }, 180_000);

  test("under --profile minimal, a stamped ship-workflow.md is the project's, with the delete note; under full it is rungate's", () => {
    const rel = ".claude/rules/ship-workflow.md";
    expect(readFileSync(join(minimal, PROFILE_RECORD_PATH), "utf-8")).toBe(profileRecord("minimal"));
    expect(readFileSync(join(minimal, rel), "utf-8"), "minimal rewrote or removed ship-workflow.md").toBe(readFileSync(join(rendered, rel), "utf-8"));
    expect(readFileSync(join(minimal, rel), "utf-8")).toMatch(/^generated-sha:/m);
    const inMinimal = withStampedRule(minimal, rel);
    const found = artifactIn(inMinimal, rel);
    expect(found.map(f => f.owner)).toEqual(["consumer"]);
    expect(found[0]!.message).toContain("no longer generates");
    expect([...upstreamBodies(promptAudit(inMinimal)).values()].join("\n")).not.toContain("ship-workflow.md");
    // The same bytes in the full render are rungate's: the profile, not the file, moved the owner.
    expect(artifactIn(withStampedRule(rendered, rel), rel).map(f => f.owner)).toEqual(["harness"]);
  });

  test("with no specs/, a stamped specs-routing.md is the project's, with the delete note; with specs/ it is rungate's", () => {
    const rel = ".claude/rules/specs-routing.md";
    const noSpecs = withStampedRule(rendered, rel);
    rmSync(join(noSpecs, "specs"), { recursive: true, force: true });
    const found = artifactIn(noSpecs, rel);
    expect(found.map(f => f.owner)).toEqual(["consumer"]);
    expect(found[0]!.message).toContain("no longer generates");
    expect(artifactIn(withStampedRule(rendered, rel), rel).map(f => f.owner)).toEqual(["harness"]);
  });

  test("every file the profile decides is one RULES_NOT_MINIMAL names, and each is in the full render", () => {
    expect([...RULES_NOT_MINIMAL.keys()].sort()).toEqual(["harness-managed.md", "ship-workflow.md"]);
    for (const r of RULES_NOT_MINIMAL.keys()) expect(existsSync(join(rendered, ".claude", "rules", r)), r).toBe(true);
  });

  test("with no recorded profile, the files the profile decides are UNMEASURED and drafted nowhere; the rest still read as before", () => {
    const root = withStampedRule(rendered, ".claude/rules/ship-workflow.md");
    writeFileSync(join(root, ".claude/rules/key-files.md"), stampProvenance(readFileSync(join(rendered, ".claude/rules/key-files.md"), "utf-8") + `\n${ARTIFACT}\n`));
    rmSync(join(root, ".claude", "scaffold-profile.json"), { force: true });
    const audit = promptAudit(root);
    const line = audit.unmeasured.find(u => u.includes("scaffold-profile.json"));
    expect(line, audit.unmeasured.join("\n")).toBeDefined();
    expect(line).toStartWith("UNMEASURED:");
    expect(line).toContain(".claude/rules/ship-workflow.md");
    expect(line).toContain(".claude/rules/harness-managed.md");
    const found = audit.findings.filter(f => f.file === ".claude/rules/ship-workflow.md" && f.lint === "template-artifact");
    expect(found.map(f => f.owner)).toEqual(["consumer"]);
    expect(found[0]!.message).toContain("UNMEASURED");
    expect([...upstreamBodies(audit).values()].join("\n")).not.toContain("ship-workflow.md");
    // A file both profiles write is decided without the record.
    expect(audit.findings.filter(f => f.file === ".claude/rules/key-files.md" && f.lint === "template-artifact").map(f => f.owner)).toEqual(["harness"]);
  });

  test("on the default profile with a directory config, the owner the audit gives every rule and command file is the action scaffold --fix prints for it", () => {
    const root = planted();
    const at = (rel: string) => join(root, rel);
    const read = (rel: string) => readFileSync(at(rel), "utf-8");
    const unstamp = (rel: string) => writeFileSync(at(rel), read(rel).replace(/^generated-sha:.*\n/m, ""));
    const append = (rel: string, text: string) => writeFileSync(at(rel), `${read(rel)}\n${text}\n`);
    // Unstamped and identical to the generator's output: the scaffold adopts it.
    unstamp(".claude/rules/docs-routing.md");
    unstamp(".claude/commands/dry-run.md");
    // Stamped, edited, restamped: rungate's.
    append(".claude/rules/agent-principles.md", "A line rungate wrote.");
    restamped(root, ".claude/rules/agent-principles.md");
    // Stamped and edited since: preserved.
    append(".claude/rules/commands-routing.md", "An edit the project made.");
    append(".claude/commands/board.md", "An edit the project made.");
    // Unstamped and edited: preserved.
    unstamp(".claude/rules/key-files.md");
    append(".claude/rules/key-files.md", "An edit the project made.");
    // A `## Project-owned` section: rewritten outside it.
    append(".claude/rules/ship-workflow.md", "## Project-owned\n\nOur own line.");
    // Stamped under a name no scaffold writes, and hand-written: untouched.
    writeFileSync(at(".claude/rules/old-rule.md"), stampProvenance("---\ndescription: a rule an older rungate generated\n---\n\nOld.\n"));
    writeFileSync(at(".claude/rules/our-own.md"), "---\ndescription: our own rule\n---\n\nOurs.\n");

    const files = [".claude/rules", ".claude/commands"].flatMap(d => readdirSync(at(d)).map(f => `${d}/${f}`)).sort();
    const audited = Object.fromEntries(files.map(rel => [rel, auditOwner(root, rel, read(rel))]));

    const stdout = scaffoldFix(root);
    const printed: Record<string, "harness" | "consumer"> = Object.fromEntries(files.map(rel => [rel, "consumer" as const]));
    for (const m of stdout.matchAll(/^\s*(GENERATED|UPDATED|PRESERVED): (\.claude\/(?:rules|commands)\/\S+)/gm)) {
      printed[m[2]!] = m[1] === "PRESERVED" ? "consumer" : "harness";
    }
    expect(audited).toEqual(printed);
    // Not vacuous: each planted state reads the way the scaffold decides it.
    expect(audited[".claude/rules/docs-routing.md"]).toBe("harness");
    expect(audited[".claude/commands/dry-run.md"]).toBe("harness");
    expect(audited[".claude/rules/agent-principles.md"]).toBe("harness");
    expect(audited[".claude/rules/ship-workflow.md"]).toBe("harness");
    expect(audited[".claude/rules/commands-routing.md"]).toBe("consumer");
    expect(audited[".claude/commands/board.md"]).toBe("consumer");
    expect(audited[".claude/rules/key-files.md"]).toBe("consumer");
    expect(audited[".claude/rules/old-rule.md"]).toBe("consumer");
    expect(audited[".claude/rules/our-own.md"]).toBe("consumer");
  }, 300_000);

  test("a record that is there and cannot be read, or names no profile, is UNMEASURED with its reason, never read as absent or as full", () => {
    const cases: Array<[string, (root: string) => void, RegExp]> = [
      ["a directory", root => mkdirSync(join(root, PROFILE_RECORD_PATH)), /could not be read \(\.claude\/scaffold-profile\.json \(/],
      ["a dangling link", root => symlinkSync("nowhere.json", join(root, PROFILE_RECORD_PATH)), /could not be read \(\.claude\/scaffold-profile\.json \(ENOENT\)\)/],
      ["not JSON", root => writeFileSync(join(root, PROFILE_RECORD_PATH), "{ not json"), /could not be read \(not JSON/],
      ["a profile this scaffold has not got", root => writeFileSync(join(root, PROFILE_RECORD_PATH), '{"profile": "minimial"}'), /names no profile among full, minimal/],
    ];
    for (const [what, plant, reason] of cases) {
      const root = withStampedRule(rendered, ".claude/rules/ship-workflow.md");
      rmSync(join(root, PROFILE_RECORD_PATH), { force: true });
      plant(root);
      const audit = promptAudit(root);
      const line = audit.unmeasured.find(u => u.includes("whether a scaffold rewrites"));
      expect(line, `${what}: ${audit.unmeasured.join("\n")}`).toMatch(reason);
      expect(audit.findings.filter(f => f.file === ".claude/rules/ship-workflow.md" && f.lint === "template-artifact").map(f => f.owner), what).toEqual(["consumer"]);
    }
  });

  test("a rungate config that cannot be read leaves every rule and command owner UNMEASURED, and the audit still runs", () => {
    const root = withStampedRule(rendered, ".claude/rules/key-files.md");
    const config = join(root, ".claude", "rungate", "config.json");
    rmSync(config);
    symlinkSync("nowhere.json", config);
    const audit = promptAudit(root);
    const line = audit.unmeasured.find(u => u.includes("whether a scaffold rewrites"));
    expect(line, audit.unmeasured.join("\n")).toContain("the rungate config cannot be read (ENOENT)");
    expect(line).toContain(".claude/commands/board.md");
    const found = audit.findings.filter(f => f.file === ".claude/rules/key-files.md" && f.lint === "template-artifact");
    expect(found.map(f => f.owner)).toEqual(["consumer"]);
    expect(found[0]!.message).toContain("UNMEASURED");
    // A malformed config is not an unreadable one: it still throws, from here as from every reader.
    rmSync(config);
    writeFileSync(config, "{ not json");
    expect(() => projectGeneratedSet(root, { status: "recorded", profile: "full" })).toThrow(SyntaxError);
  });

  // #5461: the work loop's red-test clause renders only where the profile writes CI,
  // so the loop is no longer the same text under both profiles.
  test("#5461: no recorded profile and two different renders of the work loop read undecided, never guessed", () => {
    const loop = ".claude/commands/work-loop.md";
    const set = projectGeneratedSet(FIXTURE, { status: "absent" });
    expect(set.undecided(loop)).toBe(true);
    expect(set.files.has(loop), "an undecided file is in no reading").toBe(false);
    expect(set.why).toContain(PROFILE_RECORD_PATH);
    // A file both profiles render alike stays decided.
    expect(set.undecided(".claude/commands/board.md")).toBe(false);
    expect(set.files.has(".claude/commands/board.md")).toBe(true);
  });

  test("#5461: a recorded profile is passed through to the work loop it decides against", () => {
    const loop = ".claude/commands/work-loop.md";
    const full = projectGeneratedSet(FIXTURE, { status: "recorded", profile: "full" });
    const minimal = projectGeneratedSet(FIXTURE, { status: "recorded", profile: "minimal" });
    expect(full.undecided(loop)).toBe(false);
    expect(minimal.undecided(loop)).toBe(false);
    expect(full.files.get(loop)).toContain("junit-failures");
    expect(minimal.files.get(loop)).not.toContain("junit-failures");
  });

  test("the line and the note name the files, and say none is drafted upstream", () => {
    const set: GeneratedSet = { files: new Map(), undecided: f => f.endsWith("x.md"), why: "a reason" };
    expect(undecidedLine(set, ["b/x.md", "a/x.md", "a/y.md"])).toBe("UNMEASURED: whether a scaffold rewrites a/x.md, b/x.md is not known (a reason). Their findings are listed as this project's, and none is drafted upstream.");
    expect(undecidedLine(set, ["a/y.md"])).toBeNull();
    expect(undecidedNote("a/x.md", set)).toContain("drafted nowhere");
    expect(undecidedNote("a/y.md", set)).toBeNull();
  });
});

/** Whose a rule or command file is to the audit: rungate's when any of its lines is. */
function auditOwner(root: string, rel: string, text: string): "harness" | "consumer" {
  const set = projectGeneratedSet(root, recordedProfile(readRenderedSurface(root)));
  return lineOwners(rel, text, presenceRecorder().presence, undefined, set).includes("harness") ? "harness" : "consumer";
}

/** The full render's generated set, read as the audit reads it. */
function fullSet(): GeneratedSet {
  return projectGeneratedSet(rendered, recordedProfile(readRenderedSurface(rendered)));
}

/**
 * #2778: Claude Code loads the user-level `~/.claude` CLAUDE.md, agents,
 * skills and commands into every session, and the project audit never read
 * them. A default run now says so; `--user` lints them, read-only, as the
 * user's own findings, and none of them is ever drafted upstream.
 */
describe("#2778: the user-level surface is reported unread by default and linted read-only with --user", () => {
  /** A fake home whose `.claude` holds each `[path, text]`. */
  function fakeHome(...files: [string, string][]): string {
    const home = mkdtempSync(join(scratch, "home-"));
    for (const [rel, text] of files) {
      const at = join(home, ".claude", rel);
      mkdirSync(join(at, ".."), { recursive: true });
      writeFileSync(at, text + "\n");
    }
    return home;
  }

  /** Every file under `dir` with its bytes, so a run that wrote anything shows up as a difference. */
  function snapshot(dir: string): string[] {
    return (readdirSync(dir, { recursive: true }) as string[]).sort().map(f => {
      const at = join(dir, f);
      return statSync(at).isFile() ? `${f}\n${readFileSync(at, "utf-8")}` : f;
    });
  }

  test("a default run reads none of it and says the user-level surface was not read", () => {
    const audit = promptAudit(rendered);
    expect(audit.user).toBeNull();
    expect(audit.unmeasured).toHaveLength(1);
    expect(audit.unmeasured[0]).toMatch(/^UNMEASURED: the user-level surface .* was not read/);
    expect(formatAudit(audit)).toContain(audit.unmeasured[0]);
    expect(formatAudit(audit)).not.toContain("user-owned");
  });

  test("--user finds a skill naming a missing file, by either spelling, as the user's own, and drafts nothing upstream", () => {
    const home = fakeHome(
      ["skills/x/SKILL.md", "Read `references/gone.md` first.\nThen `~/.claude/skills/x/also-gone.md`.\nAnd `references/here.md`, which is there.\nAnd `nowhere/example.md`, a directory nobody has."],
      ["skills/x/references/here.md", "present"],
    );
    const before = snapshot(home);
    const audit = promptAudit(rendered, undefined, { home });
    expect(audit.user).toEqual({ root: join(home, ".claude"), files: 2, lints: [...USER_AUDIT_LINTS] });
    expect(audit.unmeasured).toEqual([]);
    expect(audit.findings.map(f => `${f.owner} ${f.lint} ${f.file}:${f.line}`)).toEqual([
      "user dangling-path ~/.claude/skills/x/SKILL.md:1",
      "user dangling-path ~/.claude/skills/x/SKILL.md:2",
    ]);
    expect(upstreamBodies(audit).size).toBe(0);
    expect(snapshot(home)).toEqual(before);
  });

  test("--user runs pressure-density, stale-count and template-artifact over the user's files too, and keeps the project's owners", () => {
    const home = fakeHome(
      ["CLAUDE.md", `${PRESSURE}\n\nThere are 12 agents here.`],
      ["agents/helper.md", "1. First.\n3. Third, straight after the first."],
      ["commands/go.md", "Go."],
    );
    const root = planted([".claude/agents/marcus.md", "Read ${SOURCE_DIRS}."]);
    const audit = promptAudit(root, undefined, { home });
    expect(audit.findings.map(f => `${f.owner} ${f.lint} ${f.file}`).sort()).toEqual([
      "harness template-artifact .claude/agents/marcus.md",
      "user pressure-density ~/.claude/CLAUDE.md",
      "user stale-count ~/.claude/CLAUDE.md",
      "user template-artifact ~/.claude/agents/helper.md",
    ]);
    expect([...upstreamBodies(audit, "rungate 9.9.9, read for this test").keys()]).toEqual(["template-artifact"]);
    expect(upstreamBodies(audit, "rungate 9.9.9, read for this test").get("template-artifact")).not.toContain("helper.md");
  });

  // Review round 3 of #2844: a user file is no render, and Claude Code expands
  // its own variables there, so only the list and marker checks run on it.
  test("an unexpanded variable in a user file is not a finding; a skipped list number still is", () => {
    const home = fakeHome(["skills/deploy/SKILL.md", "Run `${CLAUDE_SKILL_DIR}/scripts/deploy.sh` from ${CLAUDE_PROJECT_DIR}.\n\n1. One.\n3. Three."]);
    const root = planted([".claude/agents/marcus.md", "Read ${SOURCE_DIRS}."]);
    const audit = promptAudit(root, undefined, { home });
    expect(audit.findings.map(f => `${f.owner} ${f.lint} ${f.file}: ${f.message}`).sort()).toEqual([
      "harness template-artifact .claude/agents/marcus.md: " + audit.findings.find(f => f.owner === "harness")!.message,
      "user template-artifact ~/.claude/skills/deploy/SKILL.md: line 4 numbers a list item 3 straight after 1",
    ]);
    expect(audit.findings.find(f => f.owner === "harness")!.message).toContain("${SOURCE_DIRS}");
  });

  test("two links to one checkout are two skills, each read under its own name; a link back up is named and not followed", () => {
    const linked = mkdtempSync(join(scratch, "shared-checkout-"));
    mkdirSync(join(linked, "references"));
    writeFileSync(join(linked, "SKILL.md"), "Read `references/gone.md` first.\n");
    symlinkSync(".", join(linked, "loop"));
    const home = fakeHome(["CLAUDE.md", "Hello."]);
    mkdirSync(join(home, ".claude", "skills"));
    symlinkSync(linked, join(home, ".claude", "skills", "a"));
    symlinkSync(linked, join(home, ".claude", "skills", "b"));
    const audit = promptAudit(rendered, undefined, { home });
    expect(audit.user?.files).toBe(3);
    expect(audit.findings.map(f => f.file)).toEqual(["~/.claude/skills/a/SKILL.md", "~/.claude/skills/b/SKILL.md"]);
    const unread = audit.unmeasured.join("\n");
    for (const name of ["skills/a/loop", "skills/b/loop"]) expect(unread, name).toContain(`${USER_PREFIX}${name} (links back to a directory it is inside)`);
  });

  test("a skills directory reached through a symlink is read like any other", () => {
    const home = fakeHome(["CLAUDE.md", "Hello."]);
    const elsewhere = mkdtempSync(join(scratch, "linked-skill-"));
    mkdirSync(join(elsewhere, "references"));
    writeFileSync(join(elsewhere, "SKILL.md"), "Read `references/gone.md` first.\n");
    mkdirSync(join(home, ".claude", "skills"));
    symlinkSync(elsewhere, join(home, ".claude", "skills", "linked"));
    const audit = promptAudit(rendered, undefined, { home });
    expect(audit.user?.files).toBe(2);
    expect(audit.findings.map(f => `${f.owner} ${f.lint} ${f.file}`)).toEqual(["user dangling-path ~/.claude/skills/linked/SKILL.md"]);
  });

  // Review round 1 of #2844: `throwIfNoEntry` covers ENOENT only, so a link
  // loop, a path through a file or an unreadable directory threw and the run
  // printed no report. Each is now named as unread, and the rest is linted.
  test("a link loop, a path through a file and an unreadable directory are named as unread, and the rest is still linted", () => {
    const home = fakeHome(["skills/ok/SKILL.md", "Read `references/gone.md` first."], ["skills/ok/references/here.md", "present"], ["skills/file", "a plain file"]);
    const skills = join(home, ".claude", "skills");
    symlinkSync("self", join(skills, "self"));
    symlinkSync("b", join(skills, "a"));
    symlinkSync("a", join(skills, "b"));
    symlinkSync(join(skills, "file", "inside"), join(skills, "through-a-file"));
    mkdirSync(join(skills, "locked"));
    writeFileSync(join(skills, "locked", "SKILL.md"), "hidden\n");
    chmodSync(join(skills, "locked"), 0o000);
    try {
      const audit = promptAudit(rendered, undefined, { home });
      expect(audit.findings.map(f => `${f.owner} ${f.lint} ${f.file}`)).toEqual(["user dangling-path ~/.claude/skills/ok/SKILL.md"]);
      const unread = audit.unmeasured.join("\n");
      expect(unread).toMatch(/^UNMEASURED: \d+ user-level path\(s\) could not be read/);
      for (const name of ["skills/self", "skills/a", "skills/b", "skills/through-a-file"]) expect(unread, name).toContain(`${USER_PREFIX}${name}`);
      // Root reads a mode-000 directory anyway, so the refusal is asserted only where it can happen.
      if (process.getuid?.() !== 0) expect(unread).toContain(`${USER_PREFIX}skills/locked`);
      expect(formatAudit(audit)).toContain(audit.unmeasured[0]);
    } finally {
      chmodSync(join(skills, "locked"), 0o755);
    }
  });

  // Review round 2 of #2844: `existsSync` follows a link, so a dangling or
  // looping CLAUDE.md read as absent and was never named.
  test("a user CLAUDE.md that is a dangling link or a link to itself is named as unread, and a missing one is not", () => {
    for (const target of ["nowhere.md", "CLAUDE.md"]) {
      const home = fakeHome(["agents/a.md", "An agent."]);
      symlinkSync(target, join(home, ".claude", "CLAUDE.md"));
      const audit = promptAudit(rendered, undefined, { home });
      expect(audit.unmeasured.join("\n"), target).toContain(`${USER_PREFIX}CLAUDE.md`);
    }
    expect(promptAudit(rendered, undefined, { home: fakeHome(["agents/a.md", "An agent."]) }).unmeasured).toEqual([]);
  });

  test("node_modules and dot-directories under a skill are not read: no session loads them", () => {
    const linked = mkdtempSync(join(scratch, "linked-checkout-"));
    writeFileSync(join(linked, "SKILL.md"), "A skill.\n");
    for (const dir of ["node_modules/pkg", ".git/notes"]) {
      mkdirSync(join(linked, dir), { recursive: true });
      writeFileSync(join(linked, dir, "README.md"), PRESSURE + "\n");
    }
    const home = fakeHome(["CLAUDE.md", "Hello."]);
    mkdirSync(join(home, ".claude", "skills"));
    symlinkSync(linked, join(home, ".claude", "skills", "tool"));
    const audit = promptAudit(rendered, undefined, { home });
    expect(audit.user?.files).toBe(2);
    expect(audit.findings).toEqual([]);
    expect(audit.unmeasured).toEqual([]);
  });

  // Review round 4 of #2844: one table of what Claude Code loads drives the
  // reader and the disclosure, and one probe reads every user-side path.
  test("the default run's disclosure names every entry of the one table the reader reads", () => {
    for (const e of USER_SURFACE) expect(USER_SURFACE_UNREAD, e.path).toContain(`${USER_PREFIX}${e.path}${e.kind === "dir" ? "/" : ""}`);
    expect(USER_SURFACE.map(e => e.path)).toContain("rules");
  });

  test("user rules are read, and one with a count is a stale-count finding unless it is path-scoped", () => {
    const home = fakeHome(
      ["rules/mine.md", "There are 12 agents here."],
      ["rules/scoped.md", "---\npaths:\n  - \"src/**\"\n---\n\nThere are 12 agents here."],
    );
    const audit = promptAudit(rendered, undefined, { home });
    expect(audit.findings.map(f => `${f.owner} ${f.lint} ${f.file}`)).toEqual(["user stale-count ~/.claude/rules/mine.md"]);
    expect(audit.user?.files).toBe(2);
  });

  test("a file dangling-path cannot stat is named as unread, never reported as missing", () => {
    if (process.getuid?.() === 0) return; // root searches a mode-600 directory anyway
    const home = fakeHome(["skills/x/SKILL.md", "Read `references/here.md` first."], ["skills/x/references/here.md", "present"]);
    const refs = join(home, ".claude", "skills", "x", "references");
    chmodSync(refs, 0o600);
    try {
      const audit = promptAudit(rendered, undefined, { home });
      expect(audit.findings.filter(f => f.lint === "dangling-path"), "an unreadable file was reported as missing").toEqual([]);
      expect(audit.unmeasured.join("\n")).toContain(`${USER_PREFIX}skills/x/references/here.md (EACCES)`);
    } finally {
      chmodSync(refs, 0o755);
    }
  });

  // Review round 5 of #2844: the project side reads paths with the same probe.
  test("a project file dangling-path cannot stat is named as unread, never reported as missing", () => {
    if (process.getuid?.() === 0) return; // root searches a mode-600 directory anyway
    const root = planted(["CLAUDE.md", "Read `notes/guide.md` first."], ["notes/guide.md", "present"]);
    chmodSync(join(root, "notes"), 0o600);
    try {
      const audit = promptAudit(root);
      expect(audit.findings.filter(f => f.lint === "dangling-path"), "an unreadable file was reported as missing").toEqual([]);
      expect(audit.unmeasured.join("\n")).toMatch(/UNMEASURED: 1 project path\(s\) could not be read[^\n]*notes\/guide\.md \(EACCES\)/);
    } finally {
      chmodSync(join(root, "notes"), 0o755);
    }
  });

  // Review round 6 of #2844: a path under a dangling link is unreadable, not missing.
  test("a path under a dangling link is named as unread, and no dangling-path finding says it is missing", () => {
    const home = fakeHome(["skills/x/SKILL.md", "Read `refs/gone.md` first."], ["refs/other.md", "present"]);
    symlinkSync(join(home, "nowhere"), join(home, ".claude", "skills", "x", "refs"));
    const audit = promptAudit(rendered, undefined, { home });
    expect(audit.findings.filter(f => f.lint === "dangling-path"), "a path under a dangling link was reported missing").toEqual([]);
    expect(audit.unmeasured.join("\n")).toContain(`${USER_PREFIX}skills/x/refs/gone.md (ENOENT)`);
  });

  // Review round 7 of #2844: a home-rooted name keeps its own root.
  test("an unreadable path under ~/ outside .claude is named from ~/, not from ~/.claude/", () => {
    if (process.getuid?.() === 0) return; // root reads a mode-000 directory anyway
    const home = fakeHome(["skills/x/SKILL.md", "Read `~/notes/guide.md` first."]);
    mkdirSync(join(home, "notes"));
    writeFileSync(join(home, "notes", "guide.md"), "present\n");
    chmodSync(join(home, "notes"), 0o000);
    try {
      const unread = promptAudit(rendered, undefined, { home }).unmeasured.join("\n");
      expect(unread).toContain("~/notes/guide.md (EACCES)");
      expect(unread).not.toContain("~/.claude/~/");
    } finally {
      chmodSync(join(home, "notes"), 0o755);
    }
  });

  test("the disclosure says which user files load every session and which load when used", () => {
    expect(USER_SURFACE_UNREAD).toContain(`Claude Code loads ${USER_PREFIX}CLAUDE.md and ${USER_PREFIX}rules/ into every session here, and the rest when they are used.`);
  });

  test("the command says the surface was unread without --user, and lints it with --user, under the HOME it is given", () => {
    const home = fakeHome(["skills/x/SKILL.md", "Read `references/gone.md` first."], ["skills/x/references/here.md", "present"]);
    const run = (args: string[]) =>
      spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "prompt-audit", ...args], { cwd: rendered, encoding: "utf-8", env: { ...process.env, HOME: home } });
    const plain = run([]);
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toContain("UNMEASURED: the user-level surface");
    expect(plain.stdout).not.toContain("user-owned");
    const user = run(["--user"]);
    expect(user.status, user.stderr).toBe(0);
    expect(user.stdout).not.toContain("UNMEASURED: the user-level surface");
    expect(user.stdout).toContain("user-owned (1)");
    expect(user.stdout).toContain("[dangling-path] ~/.claude/skills/x/SKILL.md: line 1 names `references/gone.md`");
    expect(user.stdout).toContain("No harness-owned finding");
  });
});

/**
 * #2849: the project side reads every path through `probePath`, as the user
 * side has since #2844. A link is followed; a path that is there and cannot be
 * read is named on the project UNMEASURED line, never reported as missing and
 * never fatal; a read is attempted only on a file. Rounds 4 to 10 of #2844
 * found these one site per round, so the matrix below was written first, one
 * row per site.
 */
describe("#2849: the project-side reader tells a missing file from one it cannot read", () => {
  const unread = (audit: PromptAudit) => audit.unmeasured.filter(l => l.startsWith("UNMEASURED: ") && l.includes("project path(s)")).join("\n");
  /** Run `fn` with `path` at `mode`, restoring it after, so the scratch cleanup can remove it. */
  const withMode = <T>(path: string, mode: number, fn: () => T): T => {
    chmodSync(path, mode);
    try {
      return fn();
    } finally {
      chmodSync(path, 0o755);
    }
  };
  const asRoot = process.getuid?.() === 0; // root reads and searches mode-000 paths anyway

  test("mdIn: a project rule that is a symbolic link is linted under its own name", () => {
    const root = planted(["shared/linked.md", PRESSURE]);
    symlinkSync(join("..", "..", "shared", "linked.md"), join(root, ".claude", "rules", "linked.md"));
    const audit = promptAudit(root);
    expect(of(audit, "pressure-density")).toContain("consumer .claude/rules/linked.md");
    expect(unread(audit)).toBe("");
  });

  test("readRenderedSurface: a dangling CLAUDE.md is named as unread, and a missing one is not", () => {
    const root = planted();
    rmSync(join(root, "CLAUDE.md"), { force: true });
    expect(unread(promptAudit(root)), "a missing CLAUDE.md is absent, not unread").toBe("");
    symlinkSync("nowhere.md", join(root, "CLAUDE.md"));
    expect(unread(promptAudit(root))).toContain("CLAUDE.md (ENOENT)");
  });

  test.skipIf(asRoot)("readRenderedSurface: a CLAUDE.md that cannot be read is named as unread, and the run still reports", () => {
    const root = planted(["CLAUDE.md", PRESSURE]);
    const audit = withMode(join(root, "CLAUDE.md"), 0o000, () => promptAudit(root));
    expect(unread(audit)).toContain("CLAUDE.md (EACCES)");
    expect(of(audit, "pressure-density")).not.toContain("consumer CLAUDE.md");
  });

  test.skipIf(asRoot)("readRenderedSurface: an unsearchable .claude/rules is named as unread, never as a missing marker", () => {
    const root = planted(["CLAUDE.md", PRESSURE]);
    const audit = withMode(join(root, ".claude", "rules"), 0o000, () => promptAudit(root));
    expect(unread(audit)).toContain(".claude/rules (EACCES)");
    // the rest is still linted
    expect(of(audit, "pressure-density")).toContain("consumer CLAUDE.md");
  });

  test("readRenderedSurface: a .claude/rules that is a dangling link is named as unread, never as a missing marker", () => {
    const root = planted(["CLAUDE.md", PRESSURE]);
    rmSync(join(root, ".claude", "rules"), { recursive: true, force: true });
    symlinkSync("nowhere", join(root, ".claude", "rules"));
    const audit = promptAudit(root);
    expect(unread(audit)).toContain(".claude/rules (ENOENT)");
    expect(of(audit, "pressure-density")).toContain("consumer CLAUDE.md");
  });

  test("CONTROL: a tree with no .claude/rules at all is still not a rendered consumer", () => {
    const root = planted();
    rmSync(join(root, ".claude", "rules"), { recursive: true, force: true });
    expect(() => promptAudit(root)).toThrow(/not a rendered consumer[^\n]*\.claude\/rules\/\*\.md/);
  });

  test("CONTROL: a regular file at .claude/agents, or rules holding only a non-.md file, is still not rendered", () => {
    const file = planted();
    rmSync(join(file, ".claude", "agents"), { recursive: true, force: true });
    writeFileSync(join(file, ".claude", "agents"), "not a directory\n");
    expect(() => promptAudit(file)).toThrow(/not a rendered consumer[^\n]*\.claude\/agents\/\*\.md/);
    const readme = planted();
    rmSync(join(readme, ".claude", "rules"), { recursive: true, force: true });
    mkdirSync(join(readme, ".claude", "rules"));
    writeFileSync(join(readme, ".claude", "rules", "README"), "not a rule\n");
    expect(() => promptAudit(readme)).toThrow(/not a rendered consumer[^\n]*\.claude\/rules\/\*\.md/);
  });

  test("#2876 review: rules whose only entry is a link that cannot be followed are unread, never a missing marker", () => {
    const root = planted(["CLAUDE.md", PRESSURE]);
    rmSync(join(root, ".claude", "rules"), { recursive: true, force: true });
    mkdirSync(join(root, ".claude", "rules"));
    symlinkSync("nowhere", join(root, ".claude", "rules", "shared"));
    const audit = promptAudit(root);
    expect(unread(audit)).toContain(".claude/rules/shared (ENOENT)");
    expect(of(audit, "pressure-density")).toContain("consumer CLAUDE.md");
  });

  test("#2876 review: once the cap stops a walk, a later surface directory is named as not walked, not read as missing", () => {
    // the fan-out from the cap row, under .claude/rules, which is walked first
    const root = planted();
    for (let i = 0; i <= 10; i++) mkdirSync(join(root, "vendor", `l${i}`), { recursive: true });
    for (let i = 0; i < 10; i++) for (const n of ["a", "b", "c"]) symlinkSync(join("..", `l${i + 1}`), join(root, "vendor", `l${i}`, n));
    writeFileSync(join(root, "vendor", "l10", "x.md"), "leaf\n");
    symlinkSync(join("..", "..", "vendor", "l0"), join(root, ".claude", "rules", "fan"));
    const audit = promptAudit(root);
    expect(unread(audit)).toContain(`the walk stopped after ${WALK_ENTRY_CAP} entries`);
    expect(unread(audit)).toContain(".claude/agents (not walked: the entry cap was reached)");
  }, 30_000);

  test.skipIf(asRoot)("#2876 review: an agent-brief template the owner reading cannot open is named, not taken for absent", () => {
    const pkg = mkdtempSync(join(scratch, "pkg-2876-"));
    mkdirSync(join(pkg, "templates", "agent-briefs"), { recursive: true });
    writeFileSync(join(pkg, "templates", "agent-briefs", "marcus.md"), "brief\n");
    const audit = withMode(join(pkg, "templates", "agent-briefs"), 0o000, () => promptAudit(rendered, pkg));
    expect(unread(audit)).toMatch(/templates\/agent-briefs\/marcus\.md \(EACCES\)/);
  });

  test("#2876 review: a directory named AGENTS.md is not the AGENTS.md marker", () => {
    const root = planted();
    rmSync(join(root, "AGENTS.md"), { force: true });
    mkdirSync(join(root, "AGENTS.md"));
    expect(() => promptAudit(root)).toThrow(/not a rendered consumer[^\n]*AGENTS\.md/);
  });

  test("#2876 review: when the cap trips inside a linked directory, the rest of its parent is named, not dropped", () => {
    const root = planted(["CLAUDE.md", PRESSURE]);
    for (let i = 0; i <= 10; i++) mkdirSync(join(root, "vendor", `l${i}`), { recursive: true });
    for (let i = 0; i < 10; i++) for (const n of ["a", "b", "c"]) symlinkSync(join("..", `l${i + 1}`), join(root, "vendor", `l${i}`, n));
    writeFileSync(join(root, "vendor", "l10", "x.md"), "leaf\n");
    // "a-fan" sorts before every generated rule, so the cap trips with rules left to read
    symlinkSync(join("..", "..", "vendor", "l0"), join(root, ".claude", "rules", "a-fan"));
    expect(unread(promptAudit(root))).toContain(".claude/rules (the rest was not walked: the entry cap was reached)");
  }, 30_000);

  test("#2876 review: a project surface directory that is a regular file is named", () => {
    const root = planted();
    rmSync(join(root, ".claude", "commands"), { recursive: true, force: true });
    writeFileSync(join(root, ".claude", "commands"), "not a directory\n");
    expect(unread(promptAudit(root))).toContain(".claude/commands (not a directory)");
    // round 3: a FIFO there is named with the same plain reason, not an errno
    const fifo = planted();
    rmSync(join(fifo, ".claude", "commands"), { recursive: true, force: true });
    expect(spawnSync("mkfifo", [join(fifo, ".claude", "commands")]).status).toBe(0);
    const line = unread(promptAudit(fifo));
    expect(line).toContain(".claude/commands (not a directory)");
    expect(line).not.toContain("ENOTDIR");
  });

  test("#2876 review: a user CLAUDE.md that is a FIFO or a directory, and a user rules that is a file, are named on the user line", () => {
    const userLine = (audit: PromptAudit) => audit.unmeasured.filter(l => l.includes("user-level path(s)")).join("\n");
    const fifoHome = mkdtempSync(join(scratch, "home-2876-"));
    mkdirSync(join(fifoHome, ".claude"));
    expect(spawnSync("mkfifo", [join(fifoHome, ".claude", "CLAUDE.md")]).status).toBe(0);
    writeFileSync(join(fifoHome, ".claude", "rules"), "not a directory\n");
    const fifo = userLine(promptAudit(rendered, undefined, { home: fifoHome }));
    expect(fifo).toContain(`${USER_PREFIX}CLAUDE.md (not a regular file)`);
    expect(fifo).toContain(`${USER_PREFIX}rules (not a directory)`);
    const dirHome = mkdtempSync(join(scratch, "home-2876-"));
    mkdirSync(join(dirHome, ".claude", "CLAUDE.md"), { recursive: true });
    expect(userLine(promptAudit(rendered, undefined, { home: dirHome }))).toContain(`${USER_PREFIX}CLAUDE.md (EISDIR)`);
    // CONTROL: a home with none of them names nothing
    const empty = mkdtempSync(join(scratch, "home-2876-"));
    mkdirSync(join(empty, ".claude"));
    expect(userLine(promptAudit(rendered, undefined, { home: empty }))).toBe("");
  });

  test("walk: a linked commands directory is read without its node_modules or dot-directories", () => {
    const root = planted(["vendor/cmds/x.md", PRESSURE], ["vendor/cmds/node_modules/pkg/README.md", PRESSURE], ["vendor/cmds/.hidden/y.md", PRESSURE]);
    symlinkSync(join("..", "..", "vendor", "cmds"), join(root, ".claude", "commands", "shared"));
    const pressure = of(promptAudit(root), "pressure-density");
    expect(pressure).toContain("consumer .claude/commands/shared/x.md");
    expect(pressure.filter(f => f.includes("node_modules") || f.includes(".hidden"))).toEqual([]);
  });

  test("walk: links that fan out stop at the entry cap, and the stop is named, so the audit cannot be made to run forever", () => {
    // ten levels, each holding three links to the next: 3^10 paths, and no cycle
    const root = planted();
    for (let i = 0; i <= 10; i++) mkdirSync(join(root, "vendor", `l${i}`), { recursive: true });
    for (let i = 0; i < 10; i++) for (const n of ["a", "b", "c"]) symlinkSync(join("..", `l${i + 1}`), join(root, "vendor", `l${i}`, n));
    writeFileSync(join(root, "vendor", "l10", "x.md"), "leaf\n");
    symlinkSync(join("..", "..", "vendor", "l0"), join(root, ".claude", "commands", "fan"));
    const started = Date.now();
    const audit = promptAudit(root);
    expect(unread(audit)).toContain(`the walk stopped after ${WALK_ENTRY_CAP} entries`);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 30_000);

  test("resolveTarget: a node_modules/rungate target the installed package answers is checked there, even when the local copy is a dangling link", () => {
    const root = planted(["CLAUDE.md", "Find it in the Zebra table in node_modules/rungate/README.md."]);
    rmSync(join(root, "node_modules"), { recursive: true, force: true });
    symlinkSync("nowhere", join(root, "node_modules"));
    const audit = promptAudit(root);
    // answered by the package copy, which has no Zebra table: a finding; and the
    // local copy an agent here would open is named as unread (#2876 review)
    expect(of(audit, "dangling-read-target")).toEqual(["consumer CLAUDE.md"]);
    expect(unread(audit)).toContain("node_modules/rungate/README.md (ENOENT)");
  });

  test("lintRenderedTree, given only a path, refuses a tree with an unread path rather than calling it clean", () => {
    const root = planted(["CLAUDE.md", "Check gone/guide.md first."]);
    symlinkSync("nowhere", join(root, "gone"));
    expect(() => lintRenderedTree(root, SURFACE_LINTS)).toThrow(UnreadSurface);
    expect(() => lintRenderedTree(root, SURFACE_LINTS)).toThrow(/gone\/guide\.md \(ENOENT\)/);
    // CONTROL: the same tree with the target present lints clean
    const fine = planted(["CLAUDE.md", "Check here/guide.md first."], ["here/guide.md", "present"]);
    expect(lintRenderedTree(fine, SURFACE_LINTS)).toEqual([]);
  });

  test.skipIf(asRoot)("resolveTarget: a brief naming a file under an unsearchable directory is named as unread, not as missing", () => {
    // bare, so only dangling-read-target reads it: dangling-path reads backticked paths
    const root = planted(["CLAUDE.md", "Check locked/guide.md first."], ["locked/guide.md", "present"]);
    const audit = withMode(join(root, "locked"), 0o000, () => promptAudit(root));
    expect(of(audit, "dangling-read-target"), "an unreadable target was reported as missing").toEqual([]);
    expect(unread(audit)).toContain("locked/guide.md (EACCES)");
  });

  test("hasTableNamed: a table named in a directory called x.md is named as unread, and the audit does not abort", () => {
    const root = planted(["CLAUDE.md", "Find the spec in the Specs table in docs/x.md."]);
    mkdirSync(join(root, "docs", "x.md"), { recursive: true });
    const audit = promptAudit(root);
    expect(of(audit, "dangling-read-target")).toEqual([]);
    expect(unread(audit)).toContain("docs/x.md (EISDIR)");
  });

  test("CONTROL: a table named in a real file that lacks it is still a finding", () => {
    const root = planted(["CLAUDE.md", "Find the spec in the Specs table in docs/x.md."], ["docs/x.md", "# Notes\n\nno table here"]);
    expect(of(promptAudit(root), "dangling-read-target")).toEqual(["consumer CLAUDE.md"]);
  });

  test.skipIf(asRoot)("#2875: a rungate config.json at mode 000 is named as unread, never a missing marker, and the run reports", () => {
    const root = planted(["CLAUDE.md", PRESSURE]);
    const config = join(root, ".claude", "rungate", "config.json");
    const audit = withMode(config, 0o000, () => promptAudit(root));
    expect(unread(audit)).toContain(".claude/rungate/config.json (EACCES)");
    // The rendered-surface reader names it itself, not some later probe of a path a rule mentions.
    expect(withMode(config, 0o000, () => readRenderedSurface(root).unreadable)).toContain(".claude/rungate/config.json (EACCES)");
    expect(of(audit, "pressure-density")).toContain("consumer CLAUDE.md");
  });

  test("#2875: a rungate config.json that is a dangling link is named as unread, never a missing marker", () => {
    const root = planted(["CLAUDE.md", PRESSURE]);
    const config = join(root, ".claude", "rungate", "config.json");
    rmSync(config);
    symlinkSync("nowhere.json", config);
    const audit = promptAudit(root);
    expect(unread(audit)).toContain(".claude/rungate/config.json (ENOENT)");
    // The rendered-surface reader names it itself: a rule mentioning the path is probed too, and names it the same way.
    expect(readRenderedSurface(root).unreadable).toContain(".claude/rungate/config.json (ENOENT)");
    expect(of(audit, "pressure-density")).toContain("consumer CLAUDE.md");
  });

  test("#2875 CONTROL: a tree with no rungate config is still not a rendered consumer, and a malformed one still throws", () => {
    const root = planted();
    rmSync(join(root, ".claude", "rungate"), { recursive: true, force: true });
    expect(() => promptAudit(root)).toThrow(/not a rendered consumer/);
    const bad = planted(["CLAUDE.md", PRESSURE]);
    writeFileSync(join(bad, ".claude", "rungate", "config.json"), "{ not json");
    expect(() => promptAudit(bad)).toThrow(SyntaxError);
  });

  test("readRenderedSurface: a CLAUDE.md that is a FIFO is named and never opened, so the run cannot hang on it", () => {
    const root = planted();
    rmSync(join(root, "CLAUDE.md"), { force: true });
    const made = spawnSync("mkfifo", [join(root, "CLAUDE.md")]);
    expect(made.status, String(made.stderr)).toBe(0);
    expect(unread(promptAudit(root))).toContain("CLAUDE.md (not a regular file)");
  });

  test("lib/surface-lint.ts decides presence through Presence.decide alone: no existsSync is left in it", () => {
    expect(readFileSync(join(ROOT, "lib", "surface-lint.ts"), "utf-8")).not.toMatch(/\bexistsSync\b/);
  });
});
