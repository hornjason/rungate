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

  test("steps 5 and 6 each post one line on the step-0 release issue, under the lane's own login (#3894)", () => {
    const step5 = GUIDE.slice(GUIDE.indexOf("# 5. Tag the SHA"), GUIDE.indexOf("# 6. Wait for the run"));
    const step6 = GUIDE.slice(GUIDE.indexOf("# 6. Wait for the run"), GUIDE.indexOf("# 7. Published half"));
    // step 5: after the tag is pushed, one line naming the tag, the sha and the run
    expect(step5.indexOf("git push origin vX.Y.Z")).toBeGreaterThan(-1);
    const afterPush = step5.slice(step5.indexOf("git push origin vX.Y.Z"));
    expect(afterPush).toContain("gh issue comment <step-0 issue> -R hornjason/rungate");
    expect(afterPush).toContain("Tagged vX.Y.Z at $SHA; release run");
    expect(afterPush).toContain("gh run list --workflow release.yml --branch vX.Y.Z");
    // step 6: release-wait's reading is posted whatever it reads, not only on PUBLISHED
    expect(step6).toContain("gh issue comment <step-0 issue> -R hornjason/rungate");
    expect(step6).toContain("scripts/release-wait.ts --version X.Y.Z");
    // only PUBLISHED prints on stdout; the four refusals print on stderr, so both are captured
    expect(step6).toMatch(/release-wait\.ts --version X\.Y\.Z 2>&1\) \|\| RC=\$\?/);
    expect(step6.indexOf("gh issue comment")).toBeGreaterThan(step6.indexOf("release-wait.ts --version X.Y.Z 2>&1"));
    // a comment that fails must not decide the step's exit code: the reading does
    expect(step6).toContain('exit "$RC"');
    expect(step6.indexOf('exit "$RC"')).toBeGreaterThan(step6.indexOf("gh issue comment"));
    // a comment that fails after the tag is pushed must not read as a failed tag
    expect(afterPush).toMatch(/gh issue comment[\s\S]*\|\| echo "WARN/);
    // never a token prefix on a comment (#3883)
    for (const step of [step5, step6]) {
      expect(step).not.toMatch(/(GH_TOKEN|GITHUB_TOKEN)=\S*\s+gh issue comment/);
    }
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

/**
 * #3810: the pin `scaffold . --fix` moves in closing-references.yml is read by a census case that wants the
 * version in `AWAITING_START` (or `RELEASE_REACHED_CI`). A guide that does not say so sends the operator into a
 * red at step 4 the guide does not expect (0.8.57-rc.1 hit it). The names are read from the files that own them,
 * so a rename there turns the guide's cited name stale here.
 */
describe("RELEASING.md: a release moving the closing-references pin edits the window-start lists (#3810)", () => {
  const READING_TEST = "test/pre-pr-evidence-reading.test.ts";
  const step3 = GUIDE.slice(GUIDE.indexOf("# 3. In the worktree"), GUIDE.indexOf("# 4. Census"));
  const step11 = GUIDE.slice(GUIDE.indexOf("# 11. First PR"), GUIDE.indexOf("\n```", GUIDE.indexOf("# 11. First PR")));

  test("the names the guide cites exist where it says they do", () => {
    const owner = readFileSync(join(ROOT, READING_TEST), "utf-8");
    expect(owner).toContain("AWAITING_START");
    expect(owner).toContain("RELEASE_REACHED_CI");
    expect(readFileSync(join(ROOT, "lib/pre-pr-evidence-reading.ts"), "utf-8")).toContain("RUN_PROOF_WINDOW_START");
  });

  test("step 3 adds the moved pin to AWAITING_START and lists the test file in the expected git status", () => {
    expect(step3).toContain("AWAITING_START");
    expect(step3).toContain(READING_TEST);
    expect(step3).toContain("closing-references.yml");
    // The expected-status line must name the file, not only the prose above it.
    expect(step3).toMatch(/only package\.json, SUCCESS\.md, \.github\/workflows\/\*,[\s#]*and test\/pre-pr-evidence-reading\.test\.ts/);
  });

  test("step 3 says a final of the same X.Y.Z needs no edit, because the test reads the version before the suffix", () => {
    const flat = step3.replace(/\s*\n#\s*/g, " "); // the guide wraps its comment lines
    expect(flat).toContain("A final of the same `X.Y.Z` needs neither edit");
    expect(flat).toContain("before the suffix");
  });

  test("a step after the release merges sets RUN_PROOF_WINDOW_START and moves the version to RELEASE_REACHED_CI, in one edit", () => {
    expect(GUIDE).toContain("# 11. First PR");
    const flat = step11.replace(/\s*\n#\s*/g, " ");
    expect(flat).toContain("RUN_PROOF_WINDOW_START");
    expect(flat).toContain("lib/pre-pr-evidence-reading.ts");
    expect(flat).toContain("gh pr view <N> --json mergedAt");
    expect(flat).toContain("RELEASE_REACHED_CI");
    expect(flat).toContain("AWAITING_START");
    expect(flat).toContain("in one edit");
    expect(flat).toContain("not again after the final's");
  });

  test("step 8 says a release PR names its own closing keyword, because closing-references exempts only two kinds", () => {
    const step8 = GUIDE.slice(GUIDE.indexOf("# 8. Open the PR"), GUIDE.indexOf("# 9. Merge BY HAND")).replace(/\s*\n#\s*/g, " ");
    expect(step8).toContain("A release PR must name the closing keyword itself");
    expect(step8).toContain("owesNoClosingReference");
    expect(readFileSync(join(ROOT, "lib/closing-reference-audit.ts"), "utf-8")).toContain("export function owesNoClosingReference");
  });

  test("the comment above RUN_PROOF_WINDOW_START names no release version, so a release edits nothing there (#3896)", () => {
    const src = readFileSync(join(ROOT, "lib/pre-pr-evidence-reading.ts"), "utf-8");
    const decl = src.indexOf("export const RUN_PROOF_WINDOW_START");
    expect(decl).toBeGreaterThan(-1);
    const open = src.lastIndexOf("/**", decl);
    const comment = src.slice(open, decl);
    expect(comment).toContain("RELEASE_REACHED_CI");
    expect(comment).not.toMatch(/\d+\.\d+\.\d+/);
  });

  test("step 4b's watch polls at 60 s, not gh's 3 s default (13,935 REST requests in one day, 2026-12-05)", () => {
    const step4b = GUIDE.slice(GUIDE.indexOf("# 4b"), GUIDE.indexOf("# 5."));
    expect(step4b).toContain('gh run watch "$RUN" --exit-status --interval 60');
    expect(GUIDE).not.toMatch(/gh run watch "\$RUN" --exit-status(?! --interval 60)/);
  });
});
