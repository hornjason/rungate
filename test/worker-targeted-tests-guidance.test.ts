/**
 * #3587 — a worker session runs only the tests its change touches; CI's `test`
 * job runs the full suite. The gate in CLAUDE.md and the harness-mode briefs
 * must not ask for a bare `bun test`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

describe("worker test guidance (#3587)", () => {
  test("CLAUDE.md gate step 1 asks for the targeted tests, not the full suite", () => {
    const md = read("CLAUDE.md");
    const start = md.search(/^1\.\s/m);
    const end = md.search(/^2\.\s/m);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const step1 = md.slice(start, end);
    expect(step1).toContain("scripts/agent-test.ts");
    expect(step1).toContain("scripts/census-routing.ts");
    expect(step1).not.toContain("Run `bun test`");
    // DA-02 (lib/transcript-checker.ts) matches /\bbun test\b/ in a Bash command: the
    // step must route the worker to a targeted `bun test <files>` line.
    expect(step1).toContain("`bun test <files>`");
  });

  for (const brief of ["marcus", "quinn"]) {
    test(`templates/agent-briefs/${brief}.md does not ask for the full suite`, () => {
      const md = read(`templates/agent-briefs/${brief}.md`);
      expect(md).not.toContain("Run `bun test` —");
      expect(md).not.toContain("Run the full suite");
      // consumer-safe: the template names a variable, not rungate-only scripts
      expect(md).toContain("${TARGETED_TEST_CMD}");
      expect(md).not.toContain("scripts/agent-test.ts");
      expect(md).not.toMatch(/`bun test`/);
      // rungate's own generated brief resolves it to dev.agentTestCmd
      const gen = read(`.claude/agents/${brief}.md`);
      expect(gen).toContain("`bun scripts/agent-test.ts`");
      expect(gen).not.toMatch(/`bun test`/);
    });
  }
});
