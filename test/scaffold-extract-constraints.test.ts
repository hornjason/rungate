/**
 * #2274 / SC-1947: scaffold runs the doc-rule scan in report mode.
 *
 * Jason decided on #1126 (2026-11-16) that setup runs the doc-rule scan, and
 * on #2240 that nothing is consumed blindly. So scaffold REPORTS each rule a
 * project's docs state ("never X", "always Y") and writes none of them:
 * `extract-constraints --apply` stays the one, deliberate, write. A scan that
 * could not read its docs is UNMEASURED with the reason, never "no rules",
 * and the scan's own result never fails scaffold.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { spawnSync } from "child_process";

import { reportDocRules, DOC_RULES_SHOWN } from "../lib/scaffold/steps";
import { planDocScan } from "../lib/doc-scan-targets";

const ROOT = resolve(import.meta.dir, "..");
const RULE = "Never commit secrets to the repository";

function fixture(docs: Record<string, string> = { "docs/guide.md": `# Guide\n\n- ${RULE}.\n\nSome prose.\n` }): string {
  const dir = mkdtempSync(join(tmpdir(), "rungate-2274-"));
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

function withFixture<T>(fn: (dir: string) => Promise<T> | T, docs?: Record<string, string>): Promise<T> {
  const dir = fixture(docs);
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("#2274: the report", () => {
  test("names each candidate rule and the doc line it came from, and writes nothing", () =>
    withFixture(async dir => {
      const actions: string[] = [];
      await reportDocRules(dir, actions);
      const text = actions.join("\n");
      expect(text).toContain("DOC-RULES: 1 candidate rule");
      expect(actions.some(a => a.startsWith("DOC-RULE:") && a.includes(RULE) && a.includes("docs/guide.md:3"))).toBe(true);
      expect(text).toContain("extract-constraints");
      // No action line may read as a write, or `postScaffoldCommit` would stage it.
      expect(actions.some(a => /^(CREATED|REPLACED|UPDATED|AUTO-FIXED|REFUSED)/.test(a))).toBe(false);
    }));

  test("a long list shows the first few and says how many more, rather than flooding the report", () =>
    withFixture(async dir => {
      const actions: string[] = [];
      await reportDocRules(dir, actions);
      const shown = actions.filter(a => a.startsWith("DOC-RULE:"));
      expect(shown.length).toBe(DOC_RULES_SHOWN);
      expect(actions.join("\n")).toContain(`and ${DOC_RULES_SHOWN + 5 - DOC_RULES_SHOWN} more`);
    }, { "docs/many.md": Array.from({ length: DOC_RULES_SHOWN + 5 }, (_, i) => `- Never do thing number ${i} here.`).join("\n") + "\n" }));
});

describe("#2274: report mode writes nothing", () => {
  test("an AGENTS.md the --apply path WOULD write into is byte-identical after the report", () =>
    withFixture(async dir => {
      // `applyToAgentsMd` inserts after a `## Hard Constraints` heading and a
      // blank line, and does nothing without one — so only an AGENTS.md shaped
      // like this can witness that the scan ran with apply off.
      const path = join(dir, "AGENTS.md");
      const before = readFileSync(path);
      const actions: string[] = [];
      await reportDocRules(dir, actions);
      expect(actions.join("\n")).toContain(RULE);
      expect(readFileSync(path).equals(before)).toBe(true);
    }, {
      "docs/guide.md": `# Guide\n\n- ${RULE}.\n`,
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n- Keep the build green at all times.\n",
    }));
});

describe("#2274: text rungate wrote is not reported as the project's rules", () => {
  test("a generated file's rule is left out and counted; a seeded-once file's rule is the project's", () =>
    withFixture(async dir => {
      const actions: string[] = [];
      await reportDocRules(dir, actions);
      const shown = actions.filter(a => a.startsWith("DOC-RULE:")).join("\n");
      // AGENTS.md is section-preserving: outside Hard Constraints, a line the generator writes is rungate's
      // and any other is the project's (#5378, #5382: the line below is one of the baseline rules).
      expect(shown).not.toContain("Never fake results or hide failures");
      expect(shown).toContain("Always run the linter first");
      // specs/SPEC-TEMPLATE.md is the scaffold's starter template.
      expect(shown).not.toContain("Never ship the template");
      // PROJECT-STATE.md is create-only: seeded once, then the project's.
      expect(shown).toContain("Never deploy on a Friday");
      expect(actions.join("\n")).toContain("2 from files rungate generates left out");
    }, {
      "AGENTS.md": "# P\n\n## Rules\n\n- Never fake results or hide failures — if it fails, report it honestly\n- Always run the linter first.\n",
      "specs/SPEC-TEMPLATE.md": "# T\n\n- Never ship the template as a spec.\n",
      "PROJECT-STATE.md": "# State\n\n- Never deploy on a Friday afternoon.\n",
    }));
});

describe("#2274: whose text a line is, decided once over every write strategy (review round 5, #2278)", () => {
  // One row per WriteStrategy in lib/scaffold/owned-files.ts, plus the two
  // non-owned cases. `textOwner` switches exhaustively over the strategy, so a
  // strategy added later fails typecheck before it can fall into a default.
  test("each strategy's lines land where the ownership table says", async () => {
    const { textOwner } = await import("../lib/scaffold/steps");
    const { stampProvenance } = await import("../lib/rule-provenance");
    await withFixture(dir => {
      const agents = "# P\n\n## Hard Constraints\n\n- Never push to main directly.\n\n## Rules\n\n- Always run the generated linter first.\n";
      writeFileSync(join(dir, "AGENTS.md"), agents);
      mkdirSync(join(dir, ".claude", "agents"), { recursive: true });
      writeFileSync(join(dir, ".claude", "agents", "marcus.md"), "# Marcus\n\n## Generated\n\n- Never skip the generated step.\n\n## Project Constraints\n\n- Never touch the billing tables.\n");
      mkdirSync(join(dir, ".claude", "rules"), { recursive: true });
      writeFileSync(join(dir, ".claude", "rules", "untouched.md"), stampProvenance("# R\n\n- Never edit this.\n"));
      writeFileSync(join(dir, ".claude", "rules", "edited.md"), stampProvenance("# R\n\n- Keep it.\n").replace("- Keep it.", "- Never deploy on Friday."));
      const rows: Array<[string, "rungate" | "project"]> = [
        ["docs/guide.md:3", "project"], //                      not owned
        ["specs/SPEC-TEMPLATE.md:3", "rungate"], //             the starter spec template
        ["docs/adr/TEMPLATE.md:3", "rungate"], //               regenerate
        [".claude/rules/untouched.md:3", "rungate"], //         provenance, stamp matches
        [".claude/rules/edited.md:3", "project"], //            provenance, hand-edited
        ["AGENTS.md:5", "project"], //                          section-preserving, inside Hard Constraints
        ["AGENTS.md:9", "rungate"], //                          section-preserving, a generated section
        [".claude/agents/marcus.md:9", "project"], //           section-preserving, inside Project Constraints
        [".claude/agents/marcus.md:5", "rungate"], //           section-preserving, a generated section
        [".github/workflows/ci.yml:3", "project"], //           job-preserving: cannot tell, so reported
        ["PROJECT-STATE.md:3", "project"], //                   create-only
        ["specs\\SPEC-TEMPLATE.md:3", "rungate"], //            a Windows separator
        [".claude/rules/missing.md:3", "project"], //           unreadable: reported, never hidden
      ];
      for (const [source, want] of rows) expect([source, textOwner(dir, source)]).toEqual([source, want]);
    });
  });
});

describe("#2274: a hand-edited provenance file is the project's (review round 4, #2278)", () => {
  test("an edited .claude/rules file's rule is reported; an untouched stamped one's is left out", () =>
    withFixture(async dir => {
      const { stampProvenance } = await import("../lib/rule-provenance");
      const untouched = stampProvenance("# Generated\n\n- Never edit the generated rule here.\n");
      const edited = stampProvenance("# Team\n\n- Keep it short.\n").replace("- Keep it short.", "- Never deploy without a security review.");
      writeFileSync(join(dir, ".claude", "rules", "generated.md"), untouched);
      writeFileSync(join(dir, ".claude", "rules", "team.md"), edited);
      const real = (await import("../scripts/extract-constraints")).extractConstraints;
      const actions: string[] = [];
      await reportDocRules(dir, actions, {
        extract: async (root, o) => {
          const r = await real(root, o);
          return {
            ...r,
            candidates: [
              ...r.candidates,
              { rule: "Never edit the generated rule here", source: ".claude/rules/generated.md:3", context: "", hash: "a" },
              { rule: "Never deploy without a security review", source: ".claude/rules/team.md:3", context: "", hash: "b" },
            ],
          };
        },
      });
      const shown = actions.filter(a => a.startsWith("DOC-RULE:")).join("\n");
      expect(shown).toContain("Never deploy without a security review");
      expect(shown).not.toContain("Never edit the generated rule here");
      expect(actions.join("\n")).toContain("1 from files rungate generates left out");
    }, {
      "docs/guide.md": `# Guide\n\n- ${RULE}.\n`,
      ".claude/rules/generated.md": "",
      ".claude/rules/team.md": "",
    }).then(() => undefined));
});

describe("#2274: a Windows-separated source is matched the same way (review round 3, #2278)", () => {
  test("a backslash path to a generated file is still left out", () =>
    withFixture(async dir => {
      const real = (await import("../scripts/extract-constraints")).extractConstraints;
      const actions: string[] = [];
      await reportDocRules(dir, actions, {
        extract: async (root, o) => {
          const r = await real(root, o);
          return { ...r, candidates: [...r.candidates, { rule: "Never ship the template as a spec", source: "specs\\SPEC-TEMPLATE.md:3", context: "", hash: "x" }] };
        },
      });
      expect(actions.filter(a => a.startsWith("DOC-RULE:")).join("\n")).not.toContain("Never ship the template");
      expect(actions.join("\n")).toContain("1 from files rungate generates left out");
    }));
});

describe("#2274: what could not be read is UNMEASURED, never 'no rules'", () => {
  test("a planned doc that cannot be read names the file and why", () =>
    withFixture(async dir => {
      const plan = planDocScan(dir);
      plan.files.push(join(dir, "docs", "vanished.md"));
      const actions: string[] = [];
      await reportDocRules(dir, actions, { plan });
      const text = actions.join("\n");
      expect(text).toContain("DOC-RULES: UNMEASURED");
      expect(text).toContain("docs/vanished.md");
      expect(text).toContain("ENOENT");
    }));

  test("a scan that throws is UNMEASURED with its message, and does not throw out of scaffold", () =>
    withFixture(async dir => {
      const actions: string[] = [];
      await reportDocRules(dir, actions, { extract: async () => { throw new Error("disk on fire"); } });
      expect(actions.join("\n")).toContain("DOC-RULES: UNMEASURED");
      expect(actions.join("\n")).toContain("disk on fire");
    }));
});

describe("#2274: scaffold and re-scaffold run it, and AGENTS.md is untouched by it", () => {
  test("re-scaffold prints the candidate, and AGENTS.md is byte-identical afterwards", () =>
    withFixture(dir => {
      const scaffold = (...extra: string[]) =>
        spawnSync("bun", [join(ROOT, "scripts", "scaffold-project.ts"), dir, ...extra], { cwd: ROOT, encoding: "utf-8" });
      const first = scaffold("--fix");
      expect(first.stdout).toContain(RULE);
      // A fresh tree's second scaffold re-detects the project type (code on both
      // runs: run 1 writes the manifest, #5414) and rewrites
      // AGENTS.md's identity line — unrelated to the scan. Settle it first.
      scaffold("--fix");
      const before = readFileSync(join(dir, "AGENTS.md"));
      const again = scaffold("--fix");
      expect(again.status).toBe(0);
      expect(again.stdout).toContain("DOC-RULES: 1 candidate rule");
      expect(again.stdout).toContain(RULE);
      expect(readFileSync(join(dir, "AGENTS.md")).equals(before)).toBe(true);
      expect(before.toString()).not.toContain(RULE);
      // The audit (no --fix) reports it too — and NOT as a rehearsal line: the
      // scan read the real tree, and --fix would apply nothing (review, #2278).
      const audit = scaffold().stdout;
      const line = audit.split("\n").find(l => l.includes(RULE)) ?? "";
      expect(line).toContain("DOC-RULE:");
      expect(line).not.toContain("REHEARSAL");
    }), 120_000);
});

describe("#5476: --apply and the printout read ownership as the scaffold does", () => {
  const GENERATED = "Never fake results or hide failures";
  const LINTER = "Always run the linter first";
  const TEMPLATE = "Never ship the template";
  const mixed = {
    "AGENTS.md":
      "# P\n\n## Hard Constraints\n\n- Keep main.go free of network calls.\n\n## Rules\n\n" +
      `- ${GENERATED} — if it fails, report it honestly\n- ${LINTER}.\n`,
    "specs/SPEC-TEMPLATE.md": `# T\n\n- ${TEMPLATE} as a spec.\n`,
    "docs/guide.md": `# Guide\n\n- ${RULE}.\n`,
  };
  const block = (agents: string): string => agents.split("<!-- BEGIN AUTO-EXTRACTED -->")[1]?.split("<!-- END AUTO-EXTRACTED -->")[0] ?? "";

  test("the written block holds the project's rules and none of rungate's", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      const written = block(readFileSync(join(dir, "AGENTS.md"), "utf-8"));
      expect(written).toContain(RULE);
      expect(written).toContain(LINTER);
      expect(written).not.toContain(GENERATED);
      expect(written).not.toContain(TEMPLATE);
    }, mixed));

  test("a tree whose only candidates are rungate's leaves AGENTS.md byte-identical", () =>
    withFixture(async dir => {
      const before = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      const { extractConstraints } = await import("../scripts/extract-constraints");
      const result = await extractConstraints(dir, { apply: true });
      expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toBe(before);
      // The returned population is whole: the scaffold's left-out count derives from it.
      expect(result.candidates.length).toBeGreaterThan(0);
    }, {
      "AGENTS.md": `# P\n\n## Hard Constraints\n\n## Rules\n\n- ${GENERATED} — if it fails, report it honestly\n`,
      "specs/SPEC-TEMPLATE.md": `# T\n\n- ${TEMPLATE} as a spec.\n`,
    }));

  test("the command prints the project's lines as candidates and rungate's as generated", () =>
    withFixture(async dir => {
      const run = spawnSync("bun", [join(ROOT, "scripts/extract-constraints.ts"), dir], { encoding: "utf-8" });
      expect(run.status).toBe(0);
      const out = JSON.parse(run.stdout) as { candidates: { rule: string }[]; generated: { rule: string }[] };
      const mine = out.candidates.map(c => c.rule).join("\n");
      const theirs = out.generated.map(c => c.rule).join("\n");
      expect(out.candidates.length).toBe(2);
      expect(mine).toContain(RULE);
      expect(mine).toContain(LINTER);
      expect(out.generated.length).toBe(2);
      expect(theirs).toContain(GENERATED);
      expect(theirs).toContain(TEMPLATE);
    }, mixed));

  test("the printout after --apply splits by the file as it was before the write moved its lines", () =>
    withFixture(async dir => {
      const run = spawnSync("bun", [join(ROOT, "scripts/extract-constraints.ts"), dir, "--apply"], { encoding: "utf-8" });
      expect(run.status).toBe(0);
      const out = JSON.parse(run.stdout) as { candidates: { rule: string }[]; generated: { rule: string }[] };
      expect(out.candidates.map(c => c.rule).join("\n")).not.toContain(GENERATED);
      expect(out.generated.map(c => c.rule).join("\n")).toContain(GENERATED);
      expect(out.generated.length).toBe(2);
      expect(out.candidates.length).toBe(2);
    }, mixed));
});

describe("#5483: a second --apply does not read the block an earlier one wrote as the project's", () => {
  const GENERATED = "Never fake results or hide failures";
  const BEGIN = "<!-- BEGIN AUTO-EXTRACTED -->";
  const END = "<!-- END AUTO-EXTRACTED -->";
  const rules = `## Rules\n\n- ${GENERATED} — if it fails, report it honestly\n`;

  test("a block holding only a generated line leaves, and the heading stays", () => {
    // Mutants that turn this red: extractSignalPhrases reads the block's lines again; the
    // empty-project branch skips the write again.
    const agents =
      `# P\n\n## Hard Constraints\n\n${BEGIN}\n- **${GENERATED}** (AGENTS.md:9)\n${END}\n\n${rules}`;
    return withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toBe(`# P\n\n## Hard Constraints\n\n${rules}`);
    }, { "AGENTS.md": agents });
  });

  test("a project rule mined from a doc is written once on a second --apply, with its doc citation", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      const first = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      expect(first).toContain(`- **${RULE}** (docs/guide.md:3)`);
      await extractConstraints(dir, { apply: true });
      const second = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      expect(second.split(RULE).length - 1).toBe(1);
      expect(second).toContain("(docs/guide.md:3)");
      expect(second).not.toContain("(AGENTS.md:");
      expect(second).toBe(first);
    }, {
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n## Other\n\nText.\n",
      "docs/guide.md": `# Guide\n\n- ${RULE}.\n`,
    }));

  test("a doc rule containing an asterisk, written into the block, is not deduped against the block on the next run", () =>
    withFixture(async dir => {
      // The bold-prefix strip in loadExistingConstraints stops at a `*`, so this line stays whole
      // in the parsed section: the mutant that reads the block as "already written down" drops it.
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      await extractConstraints(dir, { apply: true });
      const second = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      expect(second).toContain(BEGIN);
      expect(second.split("a * glob").length - 1).toBe(1);
      expect(second).toContain("(docs/guide.md:3)");
    }, {
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n## Other\n\nText.\n",
      "docs/guide.md": "# Guide\n\n- Never run rm with a * glob in scripts.\n",
    }));

  test("a project rule written in Hard Constraints outside the block stays where it is", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      const after = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      expect(after).toContain("- Keep main.go free of network calls.\n");
      expect(after.split("Keep main.go free").length - 1).toBe(1);
      expect(after).not.toContain(BEGIN);
    }, {
      "AGENTS.md":
        `# P\n\n## Hard Constraints\n\n${BEGIN}\n- **${GENERATED}** (AGENTS.md:9)\n${END}\n\n` +
        `- Keep main.go free of network calls.\n\n${rules}`,
    }));

  test("a second --apply writes a rule holding $$ as written", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      await extractConstraints(dir, { apply: true });
      expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toContain("Never print $$ values in logs");
    }, {
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n## Other\n\nText.\n",
      "docs/guide.md": "# Guide\n\n- Never print $$ values in logs.\n",
    }));

  test("a routed directory missing from disk does not stop the write: the block is inserted, and removed", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      mkdirSync(join(dir, ".claude/rules"), { recursive: true });
      writeFileSync(join(dir, ".claude/rules/docs-routing.md"), "## Documentation Routing\n\n| I need... | Read |\n|---|---|\n| Council | `docs/council/` |\n");
      expect(planDocScan(dir).complete).toBe(false);
      expect(planDocScan(dir).readsAll).toBe(true);
      await extractConstraints(dir, { apply: true });
      expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toContain(BEGIN);
      rmSync(join(dir, "docs/guide.md"));
      await extractConstraints(dir, { apply: true });
      expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).not.toContain(BEGIN);
    }, {
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n## Other\n\nText.\n",
      "docs/guide.md": "# Guide\n\n- Never commit secrets to the repository.\n",
    }));

  test("a doc the plan names but the run cannot read leaves the block where it is (unread branch, any platform)", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      const first = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      const plan = planDocScan(dir);
      rmSync(join(dir, "docs/guide.md"));
      const r = await extractConstraints(dir, { apply: true, plan });
      expect(r.coverage.unread.length).toBeGreaterThan(0);
      expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toBe(first);
    }, {
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n## Other\n\nText.\n",
      "docs/guide.md": "# Guide\n\n- Never commit secrets to the repository.\n",
    }));

  test("a routed directory that cannot be stat'd is unread, not missing: readsAll is false and the block stays", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      const first = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      mkdirSync(join(dir, "locked/inner"), { recursive: true });
      mkdirSync(join(dir, ".claude/rules"), { recursive: true });
      writeFileSync(join(dir, ".claude/rules/docs-routing.md"), "## Documentation Routing\n\n| I need... | Read |\n|---|---|\n| Inner | `locked/inner/` |\n");
      chmodSync(join(dir, "locked"), 0o000);
      try {
        const plan = planDocScan(dir);
        if (plan.roots.includes("locked/inner")) return; // running as root: the stat succeeded, nothing to prove
        expect(plan.readsAll).toBe(false);
        rmSync(join(dir, "docs/guide.md"));
        await extractConstraints(dir, { apply: true });
        expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toBe(first);
      } finally {
        chmodSync(join(dir, "locked"), 0o755);
      }
    }, {
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n## Other\n\nText.\n",
      "docs/guide.md": "# Guide\n\n- Never commit secrets to the repository.\n",
    }));

  test("a stray BEGIN marker with no END of its own does not pull a later block's span or the text between", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      const after = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      expect(after).toContain("- Keep main.go free of network calls.");
      expect(after).not.toContain("(AGENTS.md:9)");
    }, {
      "AGENTS.md":
        `# P\n\n## Hard Constraints\n\n${BEGIN}\n\n- Keep main.go free of network calls.\n\n${BEGIN}\n- **${GENERATED}** (AGENTS.md:9)\n${END}\n\n${rules}`,
    }));

  test("a .github/workflows directory that cannot be listed is unread: readsAll is false and the block stays", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      const first = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      mkdirSync(join(dir, ".github/workflows"), { recursive: true });
      chmodSync(join(dir, ".github/workflows"), 0o000);
      try {
        const plan = planDocScan(dir);
        if (process.getuid?.() === 0) return; // root lists it anyway: nothing to prove
        expect(plan.readsAll).toBe(false);
        rmSync(join(dir, "docs/guide.md"));
        await extractConstraints(dir, { apply: true });
        expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toBe(first);
      } finally {
        chmodSync(join(dir, ".github/workflows"), 0o755);
      }
    }, {
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n## Other\n\nText.\n",
      "docs/guide.md": "# Guide\n\n- Never commit secrets to the repository.\n",
    }));

  test("a run that could not read a doc leaves the block where it is", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      const first = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      expect(first).toContain(BEGIN);
      chmodSync(join(dir, "docs/guide.md"), 0o000);
      try {
        const r = await extractConstraints(dir, { apply: true });
        expect(r.coverage.unread.length).toBeGreaterThan(0);
        expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toBe(first);
      } finally {
        chmodSync(join(dir, "docs/guide.md"), 0o644);
      }
    }, {
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n## Other\n\nText.\n",
      "docs/guide.md": "# Guide\n\n- Never commit secrets to the repository.\n",
    }));

  test("a run whose planner could not list a directory leaves the block where it is", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      const first = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      expect(first).toContain(BEGIN);
      rmSync(join(dir, "docs/guide.md"));
      mkdirSync(join(dir, "docs/archive2"));
      chmodSync(join(dir, "docs/archive2"), 0o000);
      try {
        const r = await extractConstraints(dir, { apply: true });
        expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toBe(first);
        expect(r.coverage.planned).toBeGreaterThanOrEqual(0);
      } finally {
        chmodSync(join(dir, "docs/archive2"), 0o755);
      }
    }, {
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n## Other\n\nText.\n",
      "docs/guide.md": "# Guide\n\n- Never commit secrets to the repository.\n",
    }));

  test("marker text quoted in prose is not a block: a hand-written rule between it and the real block stays", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      const after = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      expect(after).toContain("- Keep main.go free of network calls.");
      expect(after).toContain("quotes `" + BEGIN + "` in prose");
      expect(after).not.toContain("(AGENTS.md:");
    }, {
      "AGENTS.md":
        `# P\n\n## Hard Constraints\n\nThe extractor quotes \`${BEGIN}\` in prose.\n\n- Keep main.go free of network calls.\n\n${BEGIN}\n- **${GENERATED}** (AGENTS.md:9)\n${END}\n\n${rules}`,
    }));

  test("a run that could not read a doc does not rewrite the block from the docs it could read", () =>
    withFixture(async dir => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      await extractConstraints(dir, { apply: true });
      const first = readFileSync(join(dir, "AGENTS.md"), "utf-8");
      writeFileSync(join(dir, "docs/other.md"), "# Other\n\n- Always pin the toolchain version in CI.\n");
      chmodSync(join(dir, "docs/guide.md"), 0o000);
      try {
        await extractConstraints(dir, { apply: true });
        expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).toBe(first);
      } finally {
        chmodSync(join(dir, "docs/guide.md"), 0o644);
      }
    }, {
      "AGENTS.md": "# P\n\n## Hard Constraints\n\n## Other\n\nText.\n",
      "docs/guide.md": "# Guide\n\n- Never commit secrets to the repository.\n",
    }));
});
