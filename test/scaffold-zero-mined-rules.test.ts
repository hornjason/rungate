/**
 * #5306 / SC-1945: a consumer scaffolded with zero mined rules is reported as
 * such, not as a complete rule set.
 *
 * Covers SC-1945 (specs/RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md).
 *
 * `reportDocRules` printed `0 candidate rules ... 0 more already in ## Hard
 * Constraints` for such a tree: accurate, and easy to read as "nothing to add".
 * It now also says, in its own line, that the rule set is the baseline only.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

import { reportDocRules, ZERO_MINED_RULES_LINE } from "../lib/scaffold/steps";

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
  test("SC-1945: a tree whose docs state no rule says ZERO MINED RULES and that the set is baseline only", async () => {
    const actions = await report({ "docs/guide.md": "# Guide\n\nSome prose, no rules at all.\n" });
    const line = actions.find(a => a.startsWith("RULE-SET:"));
    expect(line).toBeDefined();
    expect(line).toContain("ZERO MINED RULES");
    expect(line).toContain("baseline only");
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
