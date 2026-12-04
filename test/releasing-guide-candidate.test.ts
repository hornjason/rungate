/**
 * ADR-036 row 5 (#3594): RELEASING.md cuts a release candidate first and
 * promotes its tree after the soak.
 *
 * The guide is the one document an operator follows to cut a release, and the
 * guards behind it (rows 2 to 4) refuse what it does not say: a final cut from
 * `main`, a final before three merges, a tree that differs from the candidate's.
 * A guide that still described one cut per release would send the operator into
 * every one of those refusals, so each case below asserts one sentence of the
 * two-cut sequence is written down, and the numbers it quotes come from the
 * code that enforces them rather than from a second copy.
 *
 * This PR does not complete CRC-F2: #3139 ticks it, once one release has gone
 * candidate, soak, final through the guard (ADR-036 decision 7).
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { SOAK_MERGES_REQUIRED } from "../lib/release-soak";

const ROOT = join(import.meta.dir, "..");
const GUIDE = readFileSync(join(ROOT, "docs/guides/RELEASING.md"), "utf-8");

/** The text under one `##` heading, up to the next `##`; fails loudly when the heading is missing. */
function section(heading: string): string {
  const start = GUIDE.indexOf(`\n## ${heading}\n`);
  if (start === -1) throw new Error(`RELEASING.md has no "## ${heading}" section`);
  const body = GUIDE.slice(start + 1);
  const next = body.indexOf("\n## ", 4);
  return next === -1 ? body : body.slice(0, next);
}

const TWO_CUTS = "Every release is cut twice from one tree";

describe("RELEASING.md: candidate first, final after the soak (ADR-036)", () => {
  test("a section says a release is cut twice, from one tree", () => {
    expect(section(TWO_CUTS)).toContain("`vX.Y.Z-rc.N`");
    expect(section(TWO_CUTS)).toContain("`vX.Y.Z`");
  });

  test("the candidate publishes to next and reports next, never latest", () => {
    const s = section(TWO_CUTS);
    expect(s).toContain("`next`");
    expect(s).toMatch(/never\s+moves\s+`latest`|`latest` (does not move|stays)/);
    expect(s).toContain("release-wait.ts --version X.Y.Z-rc.N");
  });

  test("the soak is the guard's own count, written as the guard's own number", () => {
    const words = ["zero", "one", "two", "three", "four", "five"];
    expect(section(TWO_CUTS)).toContain(`${words[SOAK_MERGES_REQUIRED]} pull requests`);
    expect(section(TWO_CUTS)).toContain("while `main`'s workflows were the candidate's own");
  });

  test("the final is cut from the candidate's commit, not from main", () => {
    const s = section(TWO_CUTS);
    expect(s).toContain("git worktree add -b rg/release-XYZ ~/Projects/rg-wt-rel-XYZ vX.Y.Z-rc.N");
    expect(s).toMatch(/a final (tagged|cut) from `main` is refused/);
  });

  test("the final differs from the candidate only where the version is written", () => {
    const s = section(TWO_CUTS);
    expect(s).toContain("SUCCESS.md");
    expect(s).toMatch(/every occurrence of the candidate's version/);
    expect(s).toContain("lib/release-soak.ts");
  });

  test("a failed soak cuts a new candidate, never a patched final", () => {
    expect(section(TWO_CUTS)).toMatch(/vX\.Y\.Z-rc\.N\+1/);
    expect(section(TWO_CUTS)).toMatch(/never a patched final/);
  });

  test("the flag is the dist-tag: a consumer joins the soak with rungate@next", () => {
    expect(section(TWO_CUTS)).toContain("bunx rungate@next scaffold . --fix");
  });

  test("the sequence's steps say which cut each one is for", () => {
    const sequence = section("The sequence");
    expect(sequence).toContain("X.Y.Z-rc.N");
    // Step 2 is where the two cuts part: the candidate branches off main, the final off the candidate.
    expect(sequence).toMatch(/# 2\. .*\n(#.*\n)*.*candidate/);
  });

  test("every file the guide cites for the two cuts exists", () => {
    const cited = ["lib/release-soak.ts", "scripts/release-guard.ts", "scripts/release-wait.ts"];
    for (const file of cited) {
      expect(GUIDE).toContain(file);
      expect(existsSync(join(ROOT, file))).toBe(true);
    }
  });
});
