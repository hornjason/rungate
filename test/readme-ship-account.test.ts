// #4378: README.md's "What it does" section must describe how work ships after
// ADR-051 (an issue becomes a pull request whose required checks gate the
// merge), not the retired SCOPE -> CLOSE pipeline.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");

function section(from: string, to: string): string {
  const start = readme.indexOf(from);
  const end = readme.indexOf(to, start + from.length);
  if (start === -1 || end === -1) throw new Error(`README has no ${from} .. ${to} span`);
  return readme.slice(start, end);
}

describe("README's account of how a change ships (#4378)", () => {
  const whatItDoes = section("## What it does", "## From spec");

  test("names none of the retired pipeline's phases, verdicts or gates", () => {
    for (const retired of ["SCOPE → BUILD", "SHIP_PASSED", "SHIP_FAILED", "test-first sequencing", "compliance grade"]) {
      expect(whatItDoes).not.toContain(retired);
    }
  });

  test("lists the gates ADR-051 keeps, by the name a pull request shows", () => {
    for (const check of ["`test`", "`ai-review`", "`ai-review-answered`", "`closing-references`"]) {
      expect(whatItDoes).toContain(check);
    }
    expect(whatItDoes).toContain(".claude/rules/ship-workflow.md");
  });

  test("leaves the quoted Claim 3 under 'What \"done\" means' alone", () => {
    const done = section("## What \"done\" means", "5. **It works on a repo");
    expect(done).toContain("Every verdict the harness computes can return `SHIP_FAILED`.");
  });
});
