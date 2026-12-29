/**
 * #5306 / SC-1945: a consumer scaffolded with zero mined rules is reported as
 * such, not as a complete rule set.
 *
 * Covers SC-1945 (specs/RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md).
 *
 * `reportDocRules` printed `0 candidate rules ... 0 more already in ## Hard
 * Constraints` for such a tree: accurate, and easy to read as "nothing to add".
 * It now also says, in its own line, that no rule was mined from what was read.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

import { reportDocRules, ZERO_MINED_RULES_LINE } from "../lib/scaffold/steps";
import { MAX_SCAN_FILES } from "../lib/doc-scan-targets";

function fixture(docs: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "rungate-5306-"));
  writeFileSync(join(dir, "README.md"), "# Probe\n\nA project.\n");
  for (const [rel, text] of Object.entries(docs)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  return dir;
}

async function report(docs: Record<string, string>): Promise<string[]> {
  const dir = fixture(docs);
  try {
    const actions: string[] = [];
    await reportDocRules(dir, actions);
    return actions;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("SC-1945: zero mined rules is reported as such", () => {
  test("SC-1945: a tree whose docs state no rule says ZERO MINED RULES and that no rule was mined from what was read", async () => {
    const actions = await report({ "docs/guide.md": "# Guide\n\nSome prose, no rules at all.\n" });
    const line = actions.find(a => a.startsWith("RULE-SET:"));
    expect(line).toBeDefined();
    expect(line).toContain("ZERO MINED RULES");
    expect(line).toContain("no rule was mined from the scanned docs or from AGENTS.md ## Hard Constraints");
    expect(line).toContain("not a complete rule set");
    expect(line).toBe(ZERO_MINED_RULES_LINE);
  });

  test("SC-1945: a tree with a candidate rule is not reported as zero", async () => {
    const actions = await report({ "docs/guide.md": "# Guide\n\n- Never commit secrets to the repository.\n" });
    expect(actions.some(a => a.startsWith("RULE-SET:"))).toBe(false);
  });

  test("SC-1945: rules already in ## Hard Constraints are mined rules, so no zero report", async () => {
    const actions = await report({
      "docs/guide.md": "# Guide\n\nNo new rule here.\n",
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n- Keep the build green at all times.\n",
    });
    expect(actions.some(a => a.startsWith("RULE-SET:"))).toBe(false);
  });

  test("SC-1945: a scan that could not read the constraints is not reported as zero", async () => {
    const dir = fixture({ "docs/guide.md": "# Guide\n\nprose\n" });
    try {
      const actions: string[] = [];
      await reportDocRules(dir, actions, {
        extract: async (root, o) => {
          const real = await (await import("../scripts/extract-constraints")).extractConstraints(root, o);
          return { ...real, unreadConstraints: "EACCES" };
        },
      });
      expect(actions.some(a => a.startsWith("RULE-SET:"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SC-1945: no docs to scan is also zero mined rules", () => {
  test("SC-1945: a tree with nothing to scan still says ZERO MINED RULES", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rungate-5306-empty-"));
    try {
      const actions: string[] = [];
      await reportDocRules(dir, actions, {
        extract: async (root, o) => {
          const real = await (await import("../scripts/extract-constraints")).extractConstraints(root, o);
          return { ...real, coverage: { ...real.coverage, planned: 0 } };
        },
      });
      expect(actions.some(a => a.startsWith("DOC-RULES: no docs to scan"))).toBe(true);
      expect(actions).toContain(ZERO_MINED_RULES_LINE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SC-1945: the zero reading counts the rules in force, and is never made over an unread doc", () => {
  test("SC-1945: a Hard Constraints rule no scanned doc echoes still means not zero", async () => {
    const actions = await report({
      "docs/guide.md": "# Guide\n\nNo rules here.\n",
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n- Use tabs.\n- Prefer small modules.\n",
    });
    expect(actions.join("\n")).toContain("DOC-RULES: 0 candidate rules");
    expect(actions.some(a => a.startsWith("RULE-SET:"))).toBe(false);
  });

  test("SC-1945: a Hard Constraints heading the section reader cannot locate is unread, never zero", async () => {
    const actions = await report({
      "docs/guide.md": "# Guide\n\nNo rules here.\n",
      "AGENTS.md": "# P\n\n## Hard Constraints\n- Use tabs.\n",
    });
    expect(actions.some(a => a.startsWith("RULE-SET:"))).toBe(false);
  });

  test("SC-1945: a heading variant the section reader matches but a line-anchored guard misses is unread, never zero", async () => {
    const actions = await report({
      "docs/guide.md": "# Guide\n\nNo rules here.\n",
      "AGENTS.md": "# P\n\n### Hard Constraints\n- Use tabs.\n",
    });
    expect(actions.some(a => a.startsWith("RULE-SET:"))).toBe(false);
  });

  const PARTIAL_SCANS: Record<string, (real: import("../scripts/extract-constraints").ExtractResult) => import("../scripts/extract-constraints").ExtractResult> = {
    "dedup dropped a rejected or retired candidate": r => ({ ...r, deduped: { ...r.deduped, rejectedPrior: 1, candidatesRemoved: 1 } }),
    "the walk refused a path": r => ({ ...r, scan: { ...r.scan, complete: false, refused: ["/x/docs/link"] } }),
    "the walk could not list a directory": r => ({ ...r, scan: { ...r.scan, complete: false, unreadDirs: ["/x/docs/locked"] } }),
    "a routed directory is not on disk": r => ({ ...r, scan: { ...r.scan, complete: false, unmeasured: ["docs/gone"] } }),
    "the file cap stopped the walk": r => ({ ...r, scan: { ...r.scan, complete: false, reason: `${r.scan.reason} — bounded at ${MAX_SCAN_FILES} files, 3 not read` } }),
  };
  for (const [why, mutate] of Object.entries(PARTIAL_SCANS)) {
    test(`SC-1945: a scan where ${why} is never reported as zero`, async () => {
      const dir = fixture({ "docs/guide.md": "# Guide\n\nprose\n" });
      try {
        const actions: string[] = [];
        await reportDocRules(dir, actions, {
          extract: async (root, o) => mutate(await (await import("../scripts/extract-constraints")).extractConstraints(root, o)),
        });
        expect(actions.some(a => a.startsWith("DOC-RULES:"))).toBe(true);
        expect(actions.some(a => a.startsWith("RULE-SET:"))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("SC-1945: a doc below MAX_SCAN_DEPTH is never read as an absence of rules", async () => {
    const { MAX_SCAN_DEPTH, planDocScan } = await import("../lib/doc-scan-targets");
    const deep = `docs/${Array.from({ length: MAX_SCAN_DEPTH }, (_, i) => `d${i}`).join("/")}/deep.md`;
    const docs = { "docs/guide.md": "# Guide\n\nNo rules here.\n", [deep]: "# Deep\n\n- Never commit secrets.\n" };
    const dir = fixture(docs);
    try {
      const plan = planDocScan(dir);
      expect(plan.files.some(f => f.endsWith("deep.md"))).toBe(false);
      expect(plan.complete).toBe(false);
      expect(plan.reason).toContain("deeper than");
      const actions: string[] = [];
      await reportDocRules(dir, actions);
      expect(actions.some(a => a.startsWith("RULE-SET:"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-1945: a routed directory not on disk and a path outside the project each mark the plan incomplete", async () => {
    const { planDocScan, ROUTING_RELATIVE_PATH } = await import("../lib/doc-scan-targets");
    const { symlinkSync } = await import("fs");
    const dir = fixture({ "docs/guide.md": "# Guide\n\nNo rules here.\n" });
    const outside = mkdtempSync(join(tmpdir(), "rungate-5357-out-"));
    try {
      writeFileSync(join(outside, "elsewhere.md"), "# Elsewhere\n");
      symlinkSync(join(outside, "elsewhere.md"), join(dir, "docs", "link.md"));
      const refusedPlan = planDocScan(dir);
      expect(refusedPlan.refused.length).toBeGreaterThan(0);
      expect(refusedPlan.complete).toBe(false);

      rmSync(join(dir, "docs", "link.md"));
      const routing = join(dir, ROUTING_RELATIVE_PATH);
      mkdirSync(join(routing, ".."), { recursive: true });
      writeFileSync(routing, "## Documentation Routing\n\n| I need... | Read |\n|---|---|\n| gone — things | `gone/` |\n");
      const missingPlan = planDocScan(dir);
      expect(missingPlan.unmeasured).toEqual(["gone"]);
      expect(missingPlan.complete).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("SC-1945: a real walk cut by the root cap, the file cap or an unlistable directory marks the plan incomplete", async () => {
    const { planDocScan, ROUTING_RELATIVE_PATH, MAX_SCAN_ROOTS, MAX_SCAN_FILES } = await import("../lib/doc-scan-targets");
    const { chmodSync } = await import("fs");

    // More routed directories than MAX_SCAN_ROOTS: the extras are never walked.
    const rootsDir = fixture({ "docs/guide.md": "# Guide\n\nNo rules here.\n" });
    try {
      const names = Array.from({ length: MAX_SCAN_ROOTS + 1 }, (_, i) => `area${i}`);
      for (const n of names) mkdirSync(join(rootsDir, n), { recursive: true });
      const routing = join(rootsDir, ROUTING_RELATIVE_PATH);
      mkdirSync(join(routing, ".."), { recursive: true });
      writeFileSync(
        routing,
        `## Documentation Routing\n\n| I need... | Read |\n|---|---|\n${names.map(n => `| ${n} — things | \`${n}/\` |`).join("\n")}\n`,
      );
      const plan = planDocScan(rootsDir);
      expect(plan.reason).toContain("bounded at");
      expect(plan.complete).toBe(false);
      const actions: string[] = [];
      await reportDocRules(rootsDir, actions);
      expect(actions.some(a => a.startsWith("RULE-SET:"))).toBe(false);
    } finally {
      rmSync(rootsDir, { recursive: true, force: true });
    }

    // More markdown files than MAX_SCAN_FILES: the surplus is never read.
    const filesDir = mkdtempSync(join(tmpdir(), "rungate-5357-files-"));
    try {
      mkdirSync(join(filesDir, "docs"), { recursive: true });
      for (let i = 0; i < MAX_SCAN_FILES + 1; i++) writeFileSync(join(filesDir, "docs", `f${i}.md`), "# f\n");
      const plan = planDocScan(filesDir);
      expect(plan.reason).toContain(`bounded at ${MAX_SCAN_FILES} files`);
      expect(plan.complete).toBe(false);
    } finally {
      rmSync(filesDir, { recursive: true, force: true });
    }

    // A directory the walk cannot list (a root user lists anything: skip there).
    if (process.getuid?.() !== 0) {
      const lockedDir = fixture({ "docs/guide.md": "# Guide\n\nNo rules here.\n", "docs/locked/x.md": "# x\n" });
      const locked = join(lockedDir, "docs", "locked");
      try {
        chmodSync(locked, 0o000);
        const plan = planDocScan(lockedDir);
        expect(plan.unreadDirs).toContain(locked);
        expect(plan.complete).toBe(false);
      } finally {
        chmodSync(locked, 0o755);
        rmSync(lockedDir, { recursive: true, force: true });
      }
    }
  });

  test("SC-1945: a dangling .md symlink under a docs directory marks the plan incomplete", async () => {
    const dir = fixture({ "docs/guide.md": "# Guide\n\nNo rules here.\n" });
    try {
      symlinkSync(join(dir, "docs", "nowhere.md"), join(dir, "docs", "dangling.md"));
      const { planDocScan } = await import("../lib/doc-scan-targets");
      const plan = planDocScan(dir);
      expect(plan.complete).toBe(false);
      const actions: string[] = [];
      await reportDocRules(dir, actions, { plan });
      expect(actions.some(a => a.startsWith("RULE-SET:"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-1945: a directory SCAN_EXCLUDE_DIRS names on purpose does not make the plan incomplete", async () => {
    const dir = fixture({ "docs/guide.md": "# Guide\n\nNo rules here.\n", "docs/archive/old.md": "# Old\n" });
    try {
      const { planDocScan } = await import("../lib/doc-scan-targets");
      const plan = planDocScan(dir);
      expect(plan.refused.length).toBeGreaterThan(0);
      expect(plan.complete).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-1945: a scan that read everything it was pointed at reports complete", async () => {
    const dir = fixture({ "docs/guide.md": "# Guide\n\nNo rules here.\n" });
    try {
      const { planDocScan } = await import("../lib/doc-scan-targets");
      expect(planDocScan(dir).complete).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-1945: every way a scan falls short marks the plan incomplete, and the ZERO line follows that one flag", async () => {
    const dir = fixture({ "docs/guide.md": "# Guide\n\nNo rules here.\n" });
    try {
      const { planDocScan } = await import("../lib/doc-scan-targets");
      const base = planDocScan(dir);
      expect(base.complete).toBe(true);
      const shortfalls: Array<[string, Partial<typeof base>]> = [
        ["unreadDirs", { unreadDirs: [join(dir, "docs")] }],
        ["refused", { refused: [join(dir, "docs", "link")] }],
        ["unmeasured", { unmeasured: ["gone/"] }],
      ];
      for (const [name, patch] of shortfalls) {
        // `complete` is the one thing the report reads: the other fields stay
        // as the clean walk left them, so only the flag can decide.
        const plan = { ...base, ...patch, complete: false };
        const actions: string[] = [];
        await reportDocRules(dir, actions, { plan });
        expect({ name, zero: actions.some(a => a.startsWith("RULE-SET:")) }).toEqual({ name, zero: false });
      }
      const flagOnly: string[] = [];
      await reportDocRules(dir, flagOnly, { plan: { ...base, complete: false } });
      expect(flagOnly.some(a => a.startsWith("RULE-SET:"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-1945: a planned doc that could not be read is UNMEASURED and never also ZERO", async () => {
    const dir = fixture({ "docs/guide.md": "# Guide\n\nNo rules here.\n" });
    try {
      const { planDocScan } = await import("../lib/doc-scan-targets");
      const plan = planDocScan(dir);
      plan.files.push(join(dir, "docs", "vanished.md"));
      const actions: string[] = [];
      await reportDocRules(dir, actions, { plan });
      expect(actions.join("\n")).toContain("DOC-RULES: UNMEASURED");
      expect(actions.some(a => a.startsWith("RULE-SET:"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
