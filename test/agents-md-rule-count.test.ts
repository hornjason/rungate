/**
 * SC-262 — the universal rules in a generated AGENTS.md count under 16.
 *
 * Decision D-5 of specs/AGENTS-MD-TEMPLATE-SPEC.md sets the limit: follow
 * rates collapse past it. The rules are the list items of the render's
 * `## Rules` section, because that is what an agent loads. The render runs over
 * an empty temp root, so no AGENTS.md, package.json or script on this machine
 * reaches it.
 *
 * Not run here: the always-loaded rule files under `.claude/rules/`, and
 * `config/universal-rules.yaml`, which no module reads.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { generateAgentsMd } from "../lib/generators/agents-md";
import { mockProjectScan } from "../lib/generators/types";
import { HARNESS_PACKAGE } from "../lib/harness-identity";

const CAP = 16;
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function root(selfHosted: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "agents-md-rule-count-"));
  roots.push(dir);
  if (selfHosted) writeFileSync(join(dir, "package.json"), JSON.stringify({ name: HARNESS_PACKAGE }));
  return dir;
}

/** The list items of the `## Rules` section, up to the next heading. */
function rulesOf(md: string): string[] {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => l === "## Rules");
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,6} /.test(l)) break;
    if (l.startsWith("- ")) out.push(l);
  }
  return out;
}

const TEST_FORMS: Array<[string, string | null]> = [
  ["full suite only", null],
  ["a command", "bun scripts/agent-test.ts"],
  ["prose", "prose: run the tests for the files you touched"],
];

describe("SC-262: the universal rules count under 16", () => {
  test("control: the reader finds the generator's rules and stops before the Commands table", () => {
    const rules = rulesOf(generateAgentsMd(mockProjectScan({ root: root(false) }), "2026-01-01"));
    expect(rules.length).toBeGreaterThan(0);
    expect(rules[0]).toBe("- Verify before asserting — try it first, report what actually happened");
    expect(rules.some((r) => r.includes("|"))).toBe(false);
    expect(rules.some((r) => r.includes("Read PROJECT-STATE.md first"))).toBe(true);
  });

  test("SC-262: a consumer and this repository, under each test-rule form, carry at least one rule and fewer than 16", () => {
    let renders = 0;
    for (const selfHosted of [false, true]) {
      for (const [, agentTestCmd] of TEST_FORMS) {
        const scan = mockProjectScan({ root: root(selfHosted), agentTestCmd });
        const n = rulesOf(generateAgentsMd(scan, "2026-01-01")).length;
        expect(n).toBeGreaterThanOrEqual(1);
        expect(n).toBeLessThan(CAP);
        renders++;
      }
    }
    expect(renders).toBe(6);
  });

  test("the rules are universal: a large project carries exactly the rules an empty one does", () => {
    const empty = rulesOf(generateAgentsMd(mockProjectScan({ root: root(false) }), "2026-01-01"));
    const big = rulesOf(
      generateAgentsMd(
        mockProjectScan({
          root: root(false),
          techStack: ["Bun", "TypeScript", "React"],
          consumers: Array.from({ length: 20 }, (_, i) => `consumer-${i}`),
          keyFiles: Array.from({ length: 20 }, (_, i) => ({ file: `src/f${i}.ts`, what: `file ${i}`, when: "sometimes" })),
          makeTargets: "build\ntest\nlint",
        }),
        "2026-01-01",
      ),
    );
    expect(big).toEqual(empty);
  });
});
