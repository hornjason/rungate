/**
 * #5149 (M2 step 3 of #5133): gates/SCHEMA-GUIDE.md ships in the tarball, so
 * its example paths name no one's home directory. A consumer reading the guide
 * should see a placeholder, not a stranger's machine.
 *
 * Mutant: put `/Users/<name>/...` back in the guide's governingSpec example
 * and the case below goes red.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const GUIDE = join(import.meta.dir, "..", "gates", "SCHEMA-GUIDE.md");

describe("#5149: SCHEMA-GUIDE.md names no home path", () => {
  const lines = readFileSync(GUIDE, "utf-8").split("\n");

  test("no line holds a /Users/<name> or /home/<name> path", () => {
    const hits = lines
      .map((text, i) => ({ line: i + 1, text }))
      .filter(l => /\/(Users|home)\/[A-Za-z0-9._-]+\//.test(l.text));
    expect(hits).toEqual([]);
  });

  test("the governingSpec example keeps its placeholder path", () => {
    expect(lines.some(l => l.includes("<home>/.claude/PAI/specs/CI-ENFORCEMENT-SPEC.md"))).toBe(true);
  });
});
