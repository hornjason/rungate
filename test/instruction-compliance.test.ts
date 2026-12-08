import { describe, test, expect, beforeAll } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  runTemplateCompliance,
  collectComplianceSurface,
  COMPLIANCE_TOOLS,
  repoRailsReading,
  agnixReading,
  complianceSummaryLines,
  complianceReading,
  layer2Verdict,
  overallQualityOf,
  type ComplianceReport,
  type FileScore,
  type RepoRailsOutput,
} from "../lib/compliance";
import { toolProbe, type ToolProbe } from "../lib/tool-probe";
import { registryCasesRun } from "../lib/live-sources";

// SC-2851 (#3977): these three read the beforeAll's report, whose reporails tool npx fetches
// from the registry; a pull request's, a push's and a merge group's run skips them.
const registryCase = test.skipIf(!registryCasesRun(process.env).run);
import { reporailsCacheKey, saveReporailsCache } from "../lib/reporails-cache";

const ROOT = join(import.meta.dir, "..");

describe("Instruction Compliance — Layer 1 (Template Quality)", () => {
  let report: ComplianceReport;

  beforeAll(async () => {
    report = await runTemplateCompliance(ROOT, { writeReport: false });
  }, 240_000);

  test("compliance surface covers all 4 file types", () => {
    const files = collectComplianceSurface(ROOT);
    const hasPrompts = files.some(f => f.includes("/prompts/"));
    const hasAgentsMd = files.some(f => f.endsWith("AGENTS.md"));
    const hasAgentBriefs = files.some(f => f.includes(".claude/agents/"));
    const hasClaudeMd = files.some(f => f.endsWith("CLAUDE.md"));
    expect(hasPrompts).toBe(true);
    expect(hasAgentsMd).toBe(true);
    expect(hasAgentBriefs).toBe(true);
    expect(hasClaudeMd).toBe(true);
  });

  registryCase("at least one external tool is available", () => {
    const { agnix, reporails } = report.toolsAvailable;
    expect(agnix || reporails).toBe(true);
  });

  test("findings have required fields", () => {
    for (const fileScore of report.files) {
      for (const finding of fileScore.findings) {
        expect(finding.file).toBeDefined();
        expect(finding.line).toBeGreaterThanOrEqual(0);
        expect(finding.rule).toMatch(/^(AGNIX|REPORAILS)-/);
        expect(finding.source).toMatch(/^(agnix|reporails)$/);
        expect(finding.severity).toMatch(/^(HIGH|MEDIUM|LOW)$/);
        expect(finding.message).toBeDefined();
      }
    }
  });

  test("report structure matches ComplianceReport schema", () => {
    expect(report.layer).toBe("template");
    expect(report.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(Array.isArray(report.surface)).toBe(true);
    expect(Array.isArray(report.files)).toBe(true);
    expect(typeof report.totalFindings).toBe("number");
    expect(typeof report.highCount).toBe("number");
    expect(report.toolsAvailable).toBeDefined();
  });

  // #755: these two asked for FINDINGS, so they were green only while the
  // files were bad — they turn red the day an agent brief improves, and they
  // cannot tell three states apart: the tool ran and found nothing, the tool
  // ran and returned nothing because it broke, and the file genuinely got
  // better. All three are `findings.length === 0`. What the name claims —
  // "scored by at least one tool" — is `scoredBy`, which is a reading of
  // which tools READ the file and is unaffected by how good it is.
  /**
   * A refusal that only says "no coverage" is a refusal nobody can act on:
   * installing something fixes `absent` and does nothing for `errored`. So
   * the message names the file and every tool's own outcome and reason, which
   * is the reading #597 put on the report for exactly this.
   */
  const unread = (file: string) =>
    `${file} is on the surface and no tool read it. ` +
    COMPLIANCE_TOOLS.map(
      t => `${t}: ${report.toolProbes[t].outcome} (${report.toolProbes[t].reason})`,
    ).join("; ") +
    ` — ${report.reading.reason ?? "both tools answered, so this is not a missing tool"}`;

  registryCase("#755: agent briefs are read by at least one tool", () => {
    const agentFiles = report.files.filter(f => f.file.includes(".claude/agents/"));
    expect(agentFiles.length).toBeGreaterThan(0);
    for (const f of agentFiles) {
      expect(f.scoredBy, unread(f.file)).not.toEqual([]);
    }
  });

  registryCase("#755: AGENTS.md is read by at least one tool", () => {
    const agentsMd = report.files.find(f => f.file === "AGENTS.md");
    expect(agentsMd).toBeDefined();
    expect(agentsMd!.scoredBy, unread("AGENTS.md")).not.toEqual([]);
  });

  // The other direction, and the reason the two cases above are not vacuous:
  // a file nobody read still gets a `FileScore`, with an empty findings list.
  // Both probes are injected absent, so nothing spawns and the case is the
  // same on any machine.
  test("#755: a file no tool read reports an empty coverage, not a clean one", async () => {
    const root = mkdtempSync(join(tmpdir(), "compliance-scoredby-"));
    writeFileSync(join(root, "AGENTS.md"), "# agents\n\nDo the thing.\n");

    const absent = (tool: string): ToolProbe =>
      toolProbe({ outcome: "absent", tool, exitCode: null, reason: `PLANTED-${tool}-absent` });

    const unread = await runTemplateCompliance(root, {
      // A surface entry is a path RELATIVE to the root, not an absolute one —
      // `collectComplianceSurface` joins it and skips what does not exist, so
      // an absolute path here would silently scan nothing and the case would
      // be asserting over an empty report.
      surface: ["AGENTS.md"],
      writeReport: false,
      probes: { agnix: absent("agnix"), reporails: absent("reporails") },
    });

    const score = unread.files.find(f => f.file === "AGENTS.md");
    expect(score, "the file must still be reported, or there is nothing to read").toBeDefined();
    // This is the pair the old assertion could not see: zero findings on both
    // sides, opposite coverage.
    expect(score!.findings).toEqual([]);
    expect(score!.scoredBy).toEqual([]);
    expect(unread.reading.reading).toBe("UNMEASURED");
  });

  // The half of that pair that the live surface cannot supply: every file in
  // this repository currently carries findings, so nothing in the tree can
  // witness a file that was READ and came back CLEAN. That is the state the
  // old assertion called unscored, and it is the state this repo is trying to
  // reach — so the fix has to be measured against it before it arrives.
  //
  // Named, because it is the cheapest wrong fix available here: deriving
  // `scoredBy` from `findings.length > 0` passes every other case in this
  // file and is the original defect under a new name. This case is the only
  // thing that refuses it.
  test("#755: a file that was read and is clean reports coverage, not silence", async () => {
    const root = mkdtempSync(join(tmpdir(), "compliance-clean-"));
    writeFileSync(join(root, "AGENTS.md"), "# Project\n\nRun `bun test` before every commit.\n");

    // Only RepoRails is injected — agnix is probed for real, so the case is a
    // measurement of a tool that genuinely read the file rather than of an
    // injected reading.
    const clean = await runTemplateCompliance(root, {
      surface: ["AGENTS.md"],
      writeReport: false,
      probes: {
        reporails: toolProbe({
          outcome: "absent",
          tool: "reporails",
          exitCode: null,
          reason: "PLANTED-reporails-absent",
        }),
      },
    });

    const score = clean.files.find(f => f.file === "AGENTS.md");
    expect(score).toBeDefined();
    expect(score!.findings, "the fixture must be clean, or it witnesses nothing").toEqual([]);

    if (clean.toolProbes.agnix.available) {
      expect(score!.scoredBy).toEqual(["agnix"]);
    } else {
      // agnix is not installed on this machine. That is not a pass: there is
      // nothing here that read the file, so the only honest reading is the
      // one the report already gives, asserted rather than skipped.
      expect(clean.reading.reading).toBe("UNMEASURED");
      expect(score!.scoredBy).toEqual([]);
    }
  }, 60_000);

  test("SC-183: tools not installed produce WARN, not silence", () => {
    // If both tools available, this test just verifies the field exists
    // If a tool is missing, the report still has findings from the other tool
    expect(report.toolsAvailable.agnix !== undefined).toBe(true);
    expect(report.toolsAvailable.reporails !== undefined).toBe(true);
  });

  test("SC-184: findings include suggestion from tool fixHint/suggestion/fix", () => {
    const withSuggestion = report.files.flatMap(f => f.findings).filter(f => f.suggestion.length > 0);
    // At least some findings should have suggestions
    if (report.totalFindings > 0) {
      expect(withSuggestion.length).toBeGreaterThan(0);
    }
  });

  test("summary: print compliance scores per file", () => {
    const lines = complianceSummaryLines(report);
    if (lines.length > 0) console.log(`\n${lines.join("\n")}`);
  });
});

// #2983: the summary listed only files with findings and counted only those.
// A file RepoRails gave no reading has no RepoRails findings, so it vanished
// from the list and the count with nothing said. On PR #2982 that hid 24 of
// 33 files: the reporails release PR #2982 installs runs `prompts/*.md` offline
// with no quality. (The version is not written here: test/ci-global-tools.test.ts
// counts every mention of it outside the session records.)
describe("#2983: the summary names the files RepoRails did not read", () => {
  /** `read` gets a reading, with one finding unless it is in `clean`; the rest get none. */
  const project = (
    read: string[],
    clean: string[] = [],
    opts: { reporails?: "absent" | "errored"; surface?: string[]; cachePath?: string; asked?: string[] } = {},
  ) => {
    const root = mkdtempSync(join(tmpdir(), "compliance-unread-"));
    mkdirSync(join(root, "prompts"), { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "# Agents\n\nDo the thing.\n");
    writeFileSync(join(root, "CLAUDE.md"), "# Claude\n\nRead AGENTS.md.\n");
    writeFileSync(join(root, "prompts", "marcus.md"), "# Marcus\n\nBuild it.\n");
    // A reading for the files in `read`, and none for the rest: the shape a
    // refused or offline reply takes once `repoRailsReading` has judged it.
    const runner = async (path: string): Promise<RepoRailsOutput | null> =>
      (opts.asked?.push(path), read.some(r => path.endsWith(r)))
        ? ({
            quality: 7,
            files: { [path]: { findings: clean.some(c => path.endsWith(c)) ? [] : [{ line: 1, severity: "warning", rule: "R", message: "m" }] } },
          } as unknown as RepoRailsOutput)
        : null;
    return runTemplateCompliance(root, {
      surface: opts.surface ?? ["AGENTS.md", "CLAUDE.md", "prompts/marcus.md"],
      writeReport: false,
      reporailsCachePath: opts.cachePath ?? null,
      reporailsRunner: runner,
      reporailsVersion: "9.9.1",
      probes: {
        agnix: toolProbe({ outcome: "absent", tool: "agnix", exitCode: null, reason: "PLANTED-agnix-absent" }),
        reporails:
          opts.reporails === "absent"
            ? toolProbe({ outcome: "absent", tool: "reporails", exitCode: null, reason: "PLANTED-reporails-absent" })
            : opts.reporails === "errored"
              ? toolProbe({ outcome: "errored", tool: "reporails", exitCode: 1, reason: "PLANTED-reporails-errored" })
              : toolProbe({ outcome: "available", tool: "reporails", exitCode: 0, reason: "PLANTED-reporails-present" }),
      },
    });
  };

  test("each file with no RepoRails reading is named, and the read count says how many of all", async () => {
    const lines = complianceSummaryLines(await project(["AGENTS.md"]));
    const readLine = lines.find(l => l.includes("RepoRails read"));
    expect(readLine, lines.join("\n")).toBeDefined();
    expect(readLine).toContain("RepoRails read 1 of 3 files");
    expect(readLine).toContain("CLAUDE.md");
    expect(readLine).toContain("prompts/marcus.md");
    expect(readLine, "a file that was read is not named as unread").not.toContain("AGENTS.md");
    // The header says how many of ALL the files had findings, so an unread
    // file is not silently subtracted from the population.
    expect(lines[0]).toContain("1 of 3 files with findings");
  });

  // CLAUDE.md is read and CLEAN: zero findings, and a reading. Deciding
  // "unread" from `findings.length === 0` is the cheapest wrong fix (#755
  // names it), and only a read-and-clean file can refuse it.
  test("when every file was read, the line says so and names nothing, even a file read clean", async () => {
    const lines = complianceSummaryLines(await project(["AGENTS.md", "CLAUDE.md", "prompts/marcus.md"], ["CLAUDE.md"]));
    const readLine = lines.find(l => l.includes("RepoRails read"));
    expect(readLine).toBe("   RepoRails read 3 of 3 files");
  });

  test("a run where no file has findings still prints the unread files, not nothing", async () => {
    const lines = complianceSummaryLines(await project([]));
    expect(lines.length, "the old summary returned early here and printed nothing").toBeGreaterThan(0);
    expect(lines.find(l => l.includes("RepoRails read"))).toContain("RepoRails read 0 of 3 files");
  });

  // Review of #2986: the two remaining ways the summary could say nothing.
  test("with RepoRails not run, the summary says why and that no file has a RepoRails score", async () => {
    const lines = complianceSummaryLines(await project([], [], { reporails: "absent" }));
    expect(lines).toContain("   RepoRails did not run (absent: PLANTED-reporails-absent), so none of the 3 files has a RepoRails score");
    expect(lines.some(l => l.includes("RepoRails read")), "an unavailable tool read nothing, so it gets no read count").toBe(false);
  });

  // Review round 2 of #2986: an errored probe is installed-and-failing, not
  // missing, and SC-183 keeps the two apart. The line names the outcome.
  test("an errored RepoRails probe is named as errored, not as missing", async () => {
    const lines = complianceSummaryLines(await project([], [], { reporails: "errored" }));
    expect(lines).toContain("   RepoRails did not run (errored: PLANTED-reporails-errored), so none of the 3 files has a RepoRails score");
  });

  // Review round 2 of #2986 made a null-quality cache entry a miss, because a
  // fresh check could not produce one. #2990: under the pinned reporails a fresh
  // check does (a prompts file is read with its findings and no score), so
  // the entry is a reading and a hit: the file is not asked again.
  test("#2990: a cached entry with no quality is a reading without a score, so the file is not asked again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "compliance-nullq-"));
    const cachePath = join(dir, "c.json");
    const key = reporailsCacheKey("# Agents\n\nDo the thing.\n", "9.9.1");
    saveReporailsCache(cachePath, { [key]: { quality: null, findings: [], at: new Date().toISOString() } }, Date.now());
    const asked: string[] = [];
    const lines = complianceSummaryLines(await project([], [], { cachePath, asked }));
    expect(asked.some(p => p.endsWith("AGENTS.md")), "a reading with no score was asked for again").toBe(false);
    const readLine = lines.find(l => l.includes("RepoRails read"))!;
    expect(readLine).toContain("RepoRails read 1 of 3 files");
    expect(readLine).toContain("not in the overall quality): AGENTS.md;");
    expect(readLine).toContain("no reading, so no score and not clean: CLAUDE.md, prompts/marcus.md");
  });

  test("a surface that resolves to no files says so, rather than printing nothing", async () => {
    const lines = complianceSummaryLines(await project([], [], { surface: ["no-such-file.md"] }));
    expect(lines).toEqual(["📋 Template Compliance: the surface resolved to no files, so nothing was checked"]);
  });
});

// #2401: on 2026-11-18 RepoRails' server refused every anonymous check during
// the CLI release it shipped that day, and each `check --format json` printed
// the refusal below. (The version is not written here: ci-global-tools.test.ts
// counts every tracked mention of the pinned version as a declaring position.)
// It parses, so it was returned as a reading and the run crashed on its
// missing `files`, failing CI on every pull request. A reply that is not a
// reading is no reading for that file: never a crash, never a clean score.
describe("#2401: a RepoRails reply is a reading only when it has the reading's shape", () => {
  const refused = '{"error":"server_refused","message":"Try again in ~60 min."}';
  const wellFormed = JSON.stringify({
    quality: 0.8,
    level: "L1",
    files: { "AGENTS.md": { findings: [{ line: 1, severity: "warning", rule: "CORE:C:0035", category: "coherence", message: "m" }] } },
  });

  test("the server's refusal is no reading", () => {
    expect(repoRailsReading(refused)).toBeNull();
  });

  test("a file entry with no findings array is no reading", () => {
    expect(repoRailsReading(JSON.stringify({ quality: 1, level: "L1", files: { "AGENTS.md": {} } }))).toBeNull();
  });

  test("review of #2402: a findings array holding something that is not a finding is no reading", () => {
    expect(repoRailsReading(JSON.stringify({ quality: 1, level: "L1", files: { "a.md": { findings: [null] } } }))).toBeNull();
    expect(repoRailsReading(JSON.stringify({ quality: 1, level: "L1", files: { "a.md": { findings: ["x"] } } }))).toBeNull();
  });

  test("review of #2402: a quality that is not a finite number is no reading; level, read nowhere, decides nothing", () => {
    const files = { "a.md": { findings: [] } };
    expect(repoRailsReading(JSON.stringify({ quality: "n/a", level: "L1", files }))).toBeNull();
    expect(repoRailsReading(JSON.stringify({ level: "L1", files }))).toBeNull();
    expect(repoRailsReading(JSON.stringify({ quality: 1, files }))).toEqual({ quality: 1, files });
  });

  test("#2990: only an explicit null quality is a reading without a score; a missing, string or NaN-like one is none", () => {
    const files = { "a.md": { findings: [] } };
    expect(repoRailsReading(JSON.stringify({ quality: null, files }))).toEqual({ quality: null, files });
    expect(repoRailsReading(JSON.stringify({ files }))).toBeNull();
    expect(repoRailsReading(JSON.stringify({ quality: "null", files }))).toBeNull();
    expect(repoRailsReading(JSON.stringify({ quality: null, files: {}, error: "server_refused" })), "an error reply with a null quality").toBeNull();
  });

  test("empty or unparseable output is no reading", () => {
    expect(repoRailsReading("")).toBeNull();
    expect(repoRailsReading("not json")).toBeNull();
    expect(repoRailsReading("null")).toBeNull();
  });

  test("review of #2402: a finding whose fields do not have their declared types is no reading", () => {
    const reply = (finding: Record<string, unknown>) =>
      JSON.stringify({ quality: 1, files: { "a.md": { findings: [finding] } } });
    const good = { line: 1, severity: "warning", rule: "R", message: "m" };
    expect(repoRailsReading(reply(good))).not.toBeNull();
    expect(repoRailsReading(reply({ ...good, line: "n/a" }))).toBeNull();
    expect(repoRailsReading(reply({ ...good, severity: 7 }))).toBeNull();
    expect(repoRailsReading(reply({ ...good, rule: null }))).toBeNull();
    expect(repoRailsReading(reply({ ...good, message: {} }))).toBeNull();
    expect(repoRailsReading(reply({ ...good, category: 3 }))).toBeNull();
    expect(repoRailsReading(reply({ foo: "bar" }))).toBeNull();
  });

  test("a well-formed reply is returned as it was read", () => {
    expect(repoRailsReading(wellFormed)).toEqual(JSON.parse(wellFormed));
  });
});

// #2987: the agnix twin of #2401. `runAgnixBatch` returned
// `parsed.diagnostics || []`, so a reply that parsed with no diagnostics,
// `{}` or `{"error":"x"}` at exit 0, became an empty list: a full read with
// nothing found. Every file in the batch was then `scoredBy: ["agnix"]` and
// clean, though agnix had looked at none of them.
describe("#2987: an agnix reply is a reading only when it has the reading's shape", () => {
  const diagnostic = { level: "warning", rule: "PLANTED-001", file: "/x/AGENTS.md", line: 1, message: "m" };
  const reply = (diagnostics: unknown) => JSON.stringify({ diagnostics });

  test("a parsed reply with no diagnostics is no reading", () => {
    expect(agnixReading("{}")).toBeNull();
    expect(agnixReading('{"error":"x"}')).toBeNull();
  });

  test("diagnostics that are not an array are no reading", () => {
    expect(agnixReading(reply(null))).toBeNull();
    expect(agnixReading(reply({}))).toBeNull();
    expect(agnixReading(reply("none"))).toBeNull();
  });

  test("empty, unparseable or non-object output is no reading", () => {
    expect(agnixReading("")).toBeNull();
    expect(agnixReading("not json")).toBeNull();
    expect(agnixReading("null")).toBeNull();
    expect(agnixReading("[]")).toBeNull();
  });

  test("a diagnostic whose fields do not have their declared types is no reading", () => {
    expect(agnixReading(reply([diagnostic]))).not.toBeNull();
    expect(agnixReading(reply([null]))).toBeNull();
    expect(agnixReading(reply(["x"]))).toBeNull();
    expect(agnixReading(reply([{ ...diagnostic, level: 7 }]))).toBeNull();
    expect(agnixReading(reply([{ ...diagnostic, rule: null }]))).toBeNull();
    expect(agnixReading(reply([{ ...diagnostic, file: 3 }]))).toBeNull();
    expect(agnixReading(reply([{ ...diagnostic, line: "n/a" }]))).toBeNull();
    expect(agnixReading(reply([{ ...diagnostic, message: {} }]))).toBeNull();
    expect(agnixReading(reply([{ ...diagnostic, suggestion: 3 }]))).toBeNull();
    expect(agnixReading(reply([{ ...diagnostic, rule_severity: 3 }]))).toBeNull();
    expect(agnixReading(reply([{ ...diagnostic, category: 3 }]))).toBeNull();
    // One malformed entry spoils the reply, as one bad finding does for RepoRails.
    expect(agnixReading(reply([diagnostic, { foo: "bar" }]))).toBeNull();
  });

  test("a well-formed reply is returned as read, fields nothing reads deciding nothing", () => {
    // The shape agnix prints: `version`, `files_checked`, `summary` and each
    // diagnostic's `column` are read nowhere, so they decide nothing.
    const full = { ...diagnostic, column: 1, suggestion: "s", category: "agents-md", rule_severity: "MEDIUM" };
    const wellFormed = JSON.stringify({ version: "x", files_checked: 1, diagnostics: [full], summary: {} });
    expect(agnixReading(wellFormed)).toEqual([full]);
  });

  test("an empty diagnostics array is a reading: read, and clean", () => {
    // Without this, "no reading" is satisfied by returning null always, which
    // would report every agnix run as unread.
    expect(agnixReading(reply([]))).toEqual([]);
  });

  // The cases above are about `agnixReading`; this one is about the batch.
  // A fake `agnix` goes on a SUBPROCESS's PATH, never this process's, and
  // prints whatever reply the run names, so the case observes `scoredBy`, the
  // thing the defect corrupted, and a `runAgnixBatch` that bypassed the
  // reading would be caught here even with every case above still green.
  test("a batch whose reply is no reading leaves agnix out of every file's scoredBy", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-2987-agnix-reply-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "agnix"), `#!/bin/sh\ncat "$PLANTED_AGNIX_REPLY"\n`);
      chmodSync(join(bin, "agnix"), 0o755);
      const root = join(dir, "project");
      mkdirSync(root);
      writeFileSync(join(root, "AGENTS.md"), "# Agents\n");
      writeFileSync(join(root, "CLAUDE.md"), "# Claude\n");
      const replies: Record<string, string> = {
        empty: "{}",
        error: '{"error":"x"}',
        clean: '{"diagnostics":[]}',
        found: reply([{ ...diagnostic, file: join(root, "AGENTS.md") }]),
      };
      for (const [name, body] of Object.entries(replies)) writeFileSync(join(dir, `${name}.json`), body);
      const lib = (m: string) => JSON.stringify(join(import.meta.dir, "..", "lib", m));
      const script = join(dir, "run.ts");
      writeFileSync(
        script,
        `import { runTemplateCompliance } from ${lib("compliance.ts")};\n` +
          `import { toolProbe } from ${lib("tool-probe.ts")};\n` +
          `const out: Record<string, unknown> = {};\n` +
          `for (const name of ${JSON.stringify(Object.keys(replies))}) {\n` +
          `  process.env.PLANTED_AGNIX_REPLY = ${JSON.stringify(dir)} + "/" + name + ".json";\n` +
          `  const r = await runTemplateCompliance(${JSON.stringify(root)}, {\n` +
          `    surface: ["AGENTS.md", "CLAUDE.md"], writeReport: false,\n` +
          `    probes: {\n` +
          `      agnix: toolProbe({ outcome: "available", tool: "agnix", exitCode: 0, reason: "PLANTED-agnix-present" }),\n` +
          `      reporails: toolProbe({ outcome: "absent", tool: "reporails", exitCode: null, reason: "PLANTED-reporails-absent" }),\n` +
          `    },\n` +
          `  });\n` +
          `  out[name] = r.files.map(f => ({ file: f.file, scoredBy: f.scoredBy, rules: f.findings.map(x => x.rule) }));\n` +
          `}\n` +
          `console.log(JSON.stringify(out));\n`,
      );
      const run = Bun.spawnSync([process.execPath, script], {
        env: { ...process.env, PATH: `${bin}:/bin:/usr/bin` },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      const out = JSON.parse(run.stdout.toString().trim().split("\n").pop() ?? "null");
      const unread = [
        { file: "AGENTS.md", scoredBy: [], rules: [] },
        { file: "CLAUDE.md", scoredBy: [], rules: [] },
      ];
      expect(out.empty, "a reply with no diagnostics was counted as an agnix read").toEqual(unread);
      expect(out.error, "an error reply was counted as an agnix read").toEqual(unread);
      expect(out.clean, "a well-formed empty reply read every file, clean").toEqual([
        { file: "AGENTS.md", scoredBy: ["agnix"], rules: [] },
        { file: "CLAUDE.md", scoredBy: ["agnix"], rules: [] },
      ]);
      // The planted rule only the fake prints, so a real agnix on this
      // machine cannot pass the case.
      expect(out.found).toEqual([
        { file: "AGENTS.md", scoredBy: ["agnix"], rules: ["AGNIX-PLANTED-001"] },
        { file: "CLAUDE.md", scoredBy: ["agnix"], rules: [] },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
// The third argument here used to be `{ timeout: 300_000 }`. `describe` takes
// no options in bun:test — it was silently discarded, so the suite never had
// the 300s it looked like it had. The slow work is the agnix/reporails run in
// `beforeAll`, which carries its own 240s timeout (above) and is the only
// place a timeout applies. Removed rather than "fixed" because there is
// nothing left for it to cover. (TS2554, surfaced by #65.)

/**
 * #2996: the overall RepoRails score is the mean over the files RepoRails
 * scored. Under the reporails release PR #2982 installs, that is 24 of this
 * surface's 33, so a bare "Overall RepoRails quality" line read as the
 * surface's score while the line under it said most files were not read. The
 * score now says how many of how many it covers. And the Layer 2 check, which
 * compared two such means, now takes both over the files both runs scored:
 * a drop there fails, a partial comparison says what it left out, and no file
 * in common is UNMEASURED (review of #3001, round 1).
 */
describe("#2996: the overall score says what it covers, and Layer 2 compares like with like", () => {
  const MEASURED = complianceReading({
    agnix: toolProbe({ outcome: "available", tool: "agnix", exitCode: 0, reason: "PLANTED" }),
    reporails: toolProbe({ outcome: "available", tool: "reporails", exitCode: 0, reason: "PLANTED" }),
  });
  const score = (file: string, q: number | null): FileScore => ({
    file,
    agnixFindings: 0,
    reporailsFindings: 0,
    reporailsQuality: q,
    findings: [],
    scoredBy: q === null ? ["agnix"] : ["agnix", "reporails"],
  });
  /** A report built the way runTemplateCompliance builds one, from file scores. */
  const reportOf = (files: FileScore[]): ComplianceReport => ({
    timestamp: "2026-11-29T00:00:00.000Z",
    layer: "template",
    surface: files.map(f => f.file),
    files,
    overallQuality: overallQualityOf(files, MEASURED),
    totalFindings: 0,
    highCount: 0,
    toolsAvailable: { agnix: true, reporails: true },
    toolProbes: { agnix: MEASURED as never, reporails: MEASURED as never } as ComplianceReport["toolProbes"],
    reading: MEASURED,
  });

  test("a score over part of the surface names its coverage, not a bare surface score", () => {
    const lines = complianceSummaryLines(reportOf([score("a.md", 8), score("b.md", 6), score("c.md", null), score("d.md", null), score("e.md", null)]));
    const line = lines.find(l => l.includes("Overall RepoRails quality"));
    expect(line, lines.join("\n")).toBe("   Overall RepoRails quality: 7.0/10 over the 2 of 5 files RepoRails scored, not the surface's score");
  });

  test("a score over every file is the surface's, and says nothing more", () => {
    const lines = complianceSummaryLines(reportOf([score("a.md", 8), score("b.md", 6)]));
    expect(lines.find(l => l.includes("Overall RepoRails quality"))).toBe("   Overall RepoRails quality: 7.0/10");
  });

  // Review of #3001, round 1: refusing whenever the sets differed let one file
  // RepoRails failed to read hide a real drop on all the others. Layer 2 now
  // compares the files both runs scored, never two different populations.
  test("Layer 2 compares only the files both runs scored: an unchanged shared file is no degradation", () => {
    const baseline = reportOf([score("a.md", 7), score("b.md", 7), score("c.md", 7)]);
    const v = layer2Verdict(baseline, reportOf([score("a.md", 7), score("b.md", null), score("c.md", null)]));
    expect(v?.level).toBe("warn");
    expect(v?.line).toContain("only the 1 file(s) both runs scored");
    expect(v?.line).toContain("2 scored only by the baseline");
    expect(v?.line).not.toContain("FAIL");
  });

  test("one file the generated run could not score does not hide a real drop on the rest", () => {
    const baseline = reportOf([score("a.md", 7), score("b.md", 7), score("c.md", 7)]);
    expect(layer2Verdict(baseline, reportOf([score("a.md", 4), score("b.md", 4), score("c.md", null)]))).toEqual({
      level: "error",
      line: "FAIL: Scaffold degraded instruction quality from 7.0 to 4.0 over the 2 file(s) both runs scored",
    });
  });

  test("sets of the same size with different files compare only the file they share", () => {
    const baseline = reportOf([score("a.md", 7), score("b.md", 7)]);
    const v = layer2Verdict(baseline, reportOf([score("a.md", 7), score("c.md", 4)]));
    expect(v?.level, "c.md scored 4 and b.md was never scored here, so 7.0 to 5.5 is two populations").toBe("warn");
    expect(v?.line).toContain("only the 1 file(s) both runs scored");
  });

  test("no file scored by both runs is UNMEASURED", () => {
    const v = layer2Verdict(reportOf([score("a.md", 7)]), reportOf([score("b.md", 3)]));
    expect(v?.level).toBe("warn");
    expect(v?.line).toContain("COMPLIANCE-UNMEASURED");
    expect(v?.line).toContain("no file was scored by both runs");
  });

  test("Layer 2 over the same scored files still fails a real drop, and passes a small one", () => {
    const baseline = reportOf([score("a.md", 7), score("b.md", 7)]);
    expect(layer2Verdict(baseline, reportOf([score("a.md", 5), score("b.md", 5)]))).toEqual({
      level: "error",
      line: "FAIL: Scaffold degraded instruction quality from 7.0 to 5.0",
    });
    expect(layer2Verdict(baseline, reportOf([score("a.md", 6.8), score("b.md", 6.8)]))).toBeNull();
  });

  // #3002: the score is stored with the files it covers, and every reader
  // reads that one value. A reader that re-derived coverage from `files`
  // agreed with the stored value only while the two travelled together.
  const UNMEASURED = complianceReading({
    agnix: toolProbe({ outcome: "absent", tool: "agnix", exitCode: null, reason: "PLANTED-agnix-absent" }),
    reporails: toolProbe({ outcome: "available", tool: "reporails", exitCode: 0, reason: "PLANTED" }),
  });
  const withheld = (files: FileScore[]): ComplianceReport => ({ ...reportOf(files), reading: UNMEASURED, overallQuality: null });

  test("#3002: the summary label reads the coverage stored with the score, not a recount of files", () => {
    const report = { ...reportOf([score("a.md", 8), score("b.md", 6)]), overallQuality: { mean: 7, read: 24, of: 33 } };
    expect(complianceSummaryLines(report).find(l => l.includes("Overall RepoRails quality"))).toBe(
      "   Overall RepoRails quality: 7.0/10 over the 24 of 33 files RepoRails scored, not the surface's score",
    );
  });

  test("#3002: Layer 2's UNMEASURED line names both runs' coverage, never a bare mean", () => {
    const files = [score("a.md", 8), score("b.md", 6), score("c.md", null)];
    const partial = reportOf(files);
    expect(layer2Verdict(partial, withheld(files))?.line).toStartWith(
      "WARN COMPLIANCE-UNMEASURED: the Layer 2 degradation check did not run — " +
        "baseline MEASURED/7.0 over 2 of 3 files, generated UNMEASURED/no score — UNMEASURED:",
    );
    expect(layer2Verdict(withheld(files), partial)?.line).toBe(
      "WARN COMPLIANCE-UNMEASURED: the Layer 2 degradation check did not run — " +
        "baseline UNMEASURED/no score, generated MEASURED/7.0 over 2 of 3 files",
    );
  });

  test("#3002: with no file in common, the UNMEASURED line names each run's coverage", () => {
    // The baseline's stored coverage is one a recount of its files cannot
    // produce, so a line that recounts reads 1 of 2 here and is caught.
    const baseline = { ...reportOf([score("a.md", 7), score("b.md", null)]), overallQuality: { mean: 7, read: 24, of: 33 } };
    const v = layer2Verdict(baseline, reportOf([score("a.md", null), score("b.md", 3)]));
    expect(v?.line).toBe(
      "WARN COMPLIANCE-UNMEASURED: the Layer 2 degradation check did not run — no file was scored by both runs " +
        "(the baseline scored 24 of 33 files, the generated run 1 of 2), so there is nothing to compare",
    );
  });

  test("#3002: the persisted report carries the score with its coverage", async () => {
    const root = mkdtempSync(join(tmpdir(), "compliance-persisted-"));
    writeFileSync(join(root, "AGENTS.md"), "# Agents\n\nDo the thing.\n");
    writeFileSync(join(root, "CLAUDE.md"), "# Claude\n\nRead AGENTS.md.\n");
    writeFileSync(join(root, "README.md"), "# Readme\n");
    const report = await runTemplateCompliance(root, {
      surface: ["AGENTS.md", "CLAUDE.md", "README.md"],
      reporailsCachePath: null,
      reporailsVersion: "9.9.1",
      reporailsRunner: async path =>
        path.endsWith("AGENTS.md") ? ({ quality: 7, files: { [path]: { findings: [] } } } as unknown as RepoRailsOutput) : null,
      probes: {
        agnix: toolProbe({ outcome: "available", tool: "agnix", exitCode: 0, reason: "PLANTED-agnix-present" }),
        reporails: toolProbe({ outcome: "available", tool: "reporails", exitCode: 0, reason: "PLANTED-reporails-present" }),
      },
    });
    expect(report.reading.reading).toBe("MEASURED");
    const persisted = JSON.parse(readFileSync(join(root, ".rungate", "compliance-report.json"), "utf-8"));
    expect(persisted.overallQuality, "a bare number reads as the surface's score").toEqual({ mean: 7, read: 1, of: 3 });
    rmSync(root, { recursive: true, force: true });
  }, 30_000);
});

/**
 * #2990: under the pinned reporails a markdown file no agent loads is checked "as a
 * referenced file ... with the same findings, the Referenced panel and no
 * score", so the reply carries `"quality": null` and may carry findings.
 * rungate's `prompts/*.md` are such files. The reading needed a finite
 * quality, so it threw the reply away: the findings were lost and the file
 * read as not read. A null quality is a reading with findings and no score;
 * a reply that is no reading at all is still none (#2401).
 */
describe("#2990: a reply with quality null is a reading of findings with no score", () => {
  const finding = { line: 22, severity: "warning", rule: "CORE:C:0030", message: "m" };
  // Both tools answer, so the overall score is MEASURED and its coverage is the thing under test.
  const probes = {
    agnix: toolProbe({ outcome: "available", tool: "agnix", exitCode: 0, reason: "PLANTED-agnix-present" }),
    reporails: toolProbe({ outcome: "available", tool: "reporails", exitCode: 0, reason: "PLANTED-reporails-present" }),
  };
  /** AGENTS.md is scored 7; prompts/a.md has no score and one finding; prompts/b.md has none and is clean; CLAUDE.md is refused. */
  const run = async () => {
    const root = mkdtempSync(join(tmpdir(), "compliance-noscore-"));
    mkdirSync(join(root, "prompts"), { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "# Agents\n\nDo the thing.\n");
    writeFileSync(join(root, "CLAUDE.md"), "# Claude\n\nRead AGENTS.md.\n");
    writeFileSync(join(root, "prompts", "a.md"), "# A\n");
    writeFileSync(join(root, "prompts", "b.md"), "# B\n");
    const reply = (path: string): string | null =>
      path.endsWith("AGENTS.md")
        ? JSON.stringify({ quality: 7, files: { [path]: { findings: [] } } })
        : path.endsWith("a.md")
          ? JSON.stringify({ quality: null, files: { [path]: { findings: [finding] } } })
          : path.endsWith("b.md")
            ? JSON.stringify({ quality: null, files: {} })
            : null;
    const report = await runTemplateCompliance(root, {
      surface: ["AGENTS.md", "CLAUDE.md", "prompts/a.md", "prompts/b.md"],
      writeReport: false,
      reporailsCachePath: null,
      reporailsVersion: "9.9.1",
      // Through the real parser, as `runRepoRailsOne` does.
      reporailsRunner: async path => {
        const r = reply(path);
        return r === null ? null : repoRailsReading(r);
      },
      probes,
    });
    rmSync(root, { recursive: true, force: true });
    return report;
  };

  test("the finding enters the report, the file has no quality, and it counts as read", async () => {
    const report = await run();
    const a = report.files.find(f => f.file === "prompts/a.md")!;
    expect(a.reporailsFindings).toBe(1);
    expect(a.findings[0]!.rule).toBe("REPORAILS-CORE:C:0030");
    expect(a.reporailsQuality).toBeNull();
    expect(a.scoredBy).toContain("reporails");
    const b = report.files.find(f => f.file === "prompts/b.md")!;
    expect({ q: b.reporailsQuality, rr: b.scoredBy.includes("reporails"), n: b.findings.length }).toEqual({ q: null, rr: true, n: 0 });
  });

  // Review of #2990: the write path. A fresh null-quality reading goes into the
  // cache, and the next run takes it as a hit without asking again.
  test("a fresh reading with no score is cached, and the next run does not ask again", async () => {
    const root = mkdtempSync(join(tmpdir(), "compliance-noscore-cache-"));
    writeFileSync(join(root, "AGENTS.md"), "# Agents\n\nDo the thing.\n");
    const asked: string[] = [];
    const go = () =>
      runTemplateCompliance(root, {
        surface: ["AGENTS.md"],
        writeReport: false,
        reporailsVersion: "9.9.1",
        reporailsRunner: async path => (asked.push(path), repoRailsReading(JSON.stringify({ quality: null, files: { [path]: { findings: [finding] } } }))),
        probes,
      });
    const first = await go();
    const second = await go();
    expect(asked.length, "the second run asked again").toBe(1);
    for (const r of [first, second]) {
      expect(r.files[0]!.reporailsFindings).toBe(1);
      expect(r.files[0]!.reporailsQuality).toBeNull();
    }
    rmSync(root, { recursive: true, force: true });
  });

  test("a refusal is still no reading, and the overall quality averages only scored files", async () => {
    const report = await run();
    const claude = report.files.find(f => f.file === "CLAUDE.md")!;
    expect(claude.scoredBy).not.toContain("reporails");
    expect(report.overallQuality).toEqual({ mean: 7, read: 1, of: 4 });
  });

  test("the summary names files read without a score apart from files not read", async () => {
    const lines = complianceSummaryLines(await run());
    const readLine = lines.find(l => l.includes("RepoRails read"))!;
    expect(readLine).toBe(
      "   RepoRails read 3 of 4 files; read without a score (findings kept, not in the overall quality): prompts/a.md, prompts/b.md" +
        "; no reading, so no score and not clean: CLAUDE.md",
    );
  });

  test("when every file is scored, the read line names nothing", async () => {
    const report = await run();
    const scored = { ...report, files: report.files.filter(f => f.file === "AGENTS.md") };
    expect(complianceSummaryLines(scored).find(l => l.includes("RepoRails read"))).toBe("   RepoRails read 1 of 1 files");
  });
});
