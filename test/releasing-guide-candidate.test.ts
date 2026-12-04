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
    expect(s).toMatch(/a final tagged from `main`\s+differs by whatever merged since the candidate/);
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

  test("the table publishes the candidate to next and the final to latest, not the reverse", () => {
    expect(section(TWO_CUTS)).toMatch(/\| Published to \| `next`[^|]*\| `latest` \|/);
    expect(section(TWO_CUTS)).toMatch(/\| Worktree branches off \| `origin\/main` \| [^|]*`vX\.Y\.Z-rc\.N`[^|]*\|/);
  });

  test("step 2 is where the cuts part: a candidate's BASE is main, a final's is the candidate's tag", () => {
    const step2 = GUIDE.slice(GUIDE.indexOf("# 2. Branch off main"), GUIDE.indexOf("# 2b."));
    expect(step2).toContain("BASE=origin/main");
    expect(step2).toContain("BASE=vX.Y.Z-rc.N");
    expect(step2).toContain('worktree add -b rg/release-XYZ ~/Projects/rg-wt-rel-XYZ "$BASE"');
  });

  test("step 3 tells a final to leave no occurrence of the candidate's version", () => {
    const step3 = GUIDE.slice(GUIDE.indexOf("# 3. In the worktree"), GUIDE.indexOf("# 4. Census"));
    expect(step3).toContain("git grep -l 'X.Y.Z-rc.N'");
  });

  test("the candidate's PR merges with a merge commit, because the guard needs its tag on main", () => {
    const s = section(TWO_CUTS);
    expect(s).toContain(" --merge --match-head-commit");
    expect(s).toContain("is not on origin/main");
    const step9 = GUIDE.slice(GUIDE.indexOf("# 9. Merge BY HAND"), GUIDE.indexOf("# 10."));
    expect(step9).toContain("MODE=--merge");
    expect(step9).toContain('gh pr merge <N> -R hornjason/rungate "$MODE" --match-head-commit');
    expect(step9).not.toMatch(/^\s*gh pr merge .*--squash/m);
  });

  test("a workflow change on main during the soak ends it, and step 4b would refuse the final", () => {
    expect(section(TWO_CUTS)).toContain("release-rehearsal.yml");
    expect(section(TWO_CUTS)).toMatch(/Cut a new candidate/);
    expect(section(TWO_CUTS)).toContain("merge that makes the change still");
    const step4b = GUIDE.slice(GUIDE.indexOf("# 4b"), GUIDE.indexOf("# 5."));
    expect(step4b).toContain("git diff --quiet origin/main -- .github/workflows/release-rehearsal.yml");
  });

  test("every file the guide cites for the two cuts exists", () => {
    const cited = ["lib/release-soak.ts", "scripts/release-guard.ts", "scripts/release-wait.ts"];
    for (const file of cited) {
      expect(GUIDE).toContain(file);
      expect(existsSync(join(ROOT, file))).toBe(true);
    }
  });
});
