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
    // the base rule is written once, in step 2's note, and run in test/release-step.test.ts (#5076)
    expect(s).toMatch(/Cut from the last candidate's commit, not from `main`: step 2\s+reads that tag/);
    expect(s).toMatch(/a final tagged from `main`\s+differs by whatever merged since the candidate/);
  });

  test("a final reads its steps from origin/main's guide, not the worktree's candidate copy (#4570)", () => {
    const s = section("The sequence");
    expect(s).toContain("git show origin/main:docs/guides/RELEASING.md");
    expect(s).toMatch(/never\s+from\s+the\s+copy\s+in\s+a\s+worktree\s+cut\s+at\s+the\s+candidate's\s+tag/);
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
    expect(section(TWO_CUTS)).toMatch(/\| Worktree branches off \| `origin\/main` \| the last candidate's tag \(step 2 picks it\) \|/);
  });

  test("step 2 is where the cuts part: it is one command, and its note says a candidate's base is main, a final's the candidate's tag", () => {
    const step2 = flat(GUIDE.slice(GUIDE.indexOf("# 2. Cut the branch"), GUIDE.indexOf("# 2b.")));
    expect(step2).toContain("a candidate branches off origin/main");
    expect(step2).toContain("a final branches off the newest `vX.Y.Z-rc.N` tag on origin");
    expect(step2).toContain("bun scripts/release-step.ts 2 --version X.Y.Z");
  });

  // #4999: a candidate whose currency read SHORT resumes from the DA entry's merge commit,
  // so a merge that races the entry cannot turn the rehearsal red again.
  const flat = (s: string) => s.replace(/^#\s?/gm, "").replace(/\s+/g, " ");

  test("step 4's currency paragraph and its refusal text send a candidate to step 2 with --resume, never a hand-set CUT_BASE (#4999, #5076)", () => {
    // #5045: the instruction moved into the command's refusal text (scripts/release-step.ts SHORT_TEXT); the guide points at it.
    const step4 = flat(GUIDE.slice(GUIDE.indexOf("# 4. Census"), GUIDE.indexOf("# 4b.")));
    expect(step4).toContain("post `Blocked:` on the release issue naming the DA session entry, stop before 4b, and (a candidate only) restart at step 2 with `--resume` set to that entry's merge commit; a final restarts nowhere and asks the helm");
    const src = flat(readFileSync(join(ROOT, "scripts/release-step.ts"), "utf-8"));
    expect(src).toContain("Post `Blocked:` on the release issue naming the DA session entry it needs, and stop before 4b.");
    expect(src).toContain("the cut's base is the entry's merge commit, not main's tip");
    expect(src).toContain("restart at step 2 with `release-step.ts 2 --version X.Y.Z-rc.N --resume <the entry's merge commit>`");
    expect(src).toContain("`--resume` refuses a final");
    expect(src).not.toContain("CUT_BASE");
  });

  test("step 2 says a candidate resumes from step 4's DA entry with --resume, and a lane worker's own branch stays level with main (#4999, #5076)", () => {
    const step2 = flat(GUIDE.slice(GUIDE.indexOf("# 2. Cut the branch"), GUIDE.indexOf("# 2b.")));
    expect(step2).toContain("resumed from step 4's DA entry, off that entry's merge commit (add `--resume <the entry's merge commit>`; it must be on main)");
    expect(step2).toContain("A lane worker's candidate with no `--resume` cuts no second branch");
    expect(step2).toContain("a branch behind main: `git merge origin/main`, then run step 2 again");
  });

  test("step 1b sets only BRANCH and WT, in the cutting-alone line and the lane worker's (#5076)", () => {
    expect(GUIDE).toMatch(/^BRANCH=rg\/release-XYZ; WT=\S+; export BRANCH WT$/m);
    expect(GUIDE).toMatch(/^#\s+BRANCH=w\/<N>-<worker>; WT=\/absolute\/path\/of\/your\/worktree; export BRANCH WT$/m);
  });

  test("a lane worker restarting a stopped candidate cut names a new BRANCH, the old one exists (#4999)", () => {
    const src = flat(readFileSync(join(ROOT, "scripts/release-step.ts"), "utf-8"));
    expect(src).toContain("a lane worker reads `git diff`, runs `git restore .` to drop step 3's uncommitted edits, and sets a new BRANCH name");
  });

  test("step 3 tells a final to leave no occurrence of the candidate's version", () => {
    const step3 = GUIDE.slice(GUIDE.indexOf("# 3. In the worktree"), GUIDE.indexOf("# 4. Census"));
    expect(step3).toContain("git grep -l 'X.Y.Z-rc.N'");
  });

  // The step blocks moved into scripts/release-step.ts (#5012); what each one posts, and the
  // order fetch -> guard -> tag (so a stale base spends no version), is run in test/release-step.test.ts.
  test("steps 5 and 6 name the command with the step-0 issue, and post under the lane's own login (#3894, #3883)", () => {
    const step5 = GUIDE.slice(GUIDE.indexOf("# 5. Tag the SHA"), GUIDE.indexOf("# 6. Wait for the run"));
    const step6 = GUIDE.slice(GUIDE.indexOf("# 6. Wait for the run"), GUIDE.indexOf("# 7. Published half"));
    expect(step5).toContain("bun scripts/release-step.ts 5 --version X.Y.Z --issue <step-0 issue>");
    expect(step6).toContain("bun scripts/release-step.ts 6 --version X.Y.Z --issue <step-0 issue>");
    const src = readFileSync(join(ROOT, "scripts/release-step.ts"), "utf-8");
    expect(src).toContain('"issue", "comment", issue, "-R", REPO');
    // never a token prefix on a comment (#3883)
    expect(src).not.toMatch(/GH_TOKEN|GITHUB_TOKEN/);
    for (const step of [step5, step6]) expect(step).not.toMatch(/(GH_TOKEN|GITHUB_TOKEN)=\S*\s+gh issue comment/);
  });

  test("step 5 says which refusal a merge cures, and that a final never merges main", () => {
    const step5Full = GUIDE.slice(GUIDE.indexOf("# 5. Tag the SHA"), GUIDE.indexOf("# 6. Wait for the run"));
    expect(step5Full).toMatch(/behind origin\/main's workflows" means[\s\S]*step\s+#\s+4b again/);
    expect(step5Full).toContain("a final must never merge main");
  });

  test("the candidate's PR merges with a merge commit, because the guard needs its tag on main", () => {
    const s = section(TWO_CUTS);
    expect(s).toContain(" --merge --match-head-commit");
    expect(s).toContain("is not on origin/main");
    // step 9 is one command (#5065): the mode is read from --version inside it, never typed
    const step9 = GUIDE.slice(GUIDE.indexOf("# 9. Merge BY HAND"), GUIDE.indexOf("# 10."));
    expect(step9).toContain("bun scripts/release-step.ts 9 --version X.Y.Z --pr <release PR>");
    expect(step9).not.toContain("MODE=");
    expect(step9.split("\n").some((l) => l.trimStart().startsWith("gh pr merge "))).toBe(false);
    const src = readFileSync(join(ROOT, "scripts/release-step.ts"), "utf-8");
    expect(src).toContain('isFinal ? "--squash" : "--merge", "--match-head-commit"');
    expect(src).toContain('const isFinal = !version.includes("-rc.")');
  });

  test("a workflow change on main during the soak ends it, and step 4b would refuse the final", () => {
    expect(section(TWO_CUTS)).toContain("release-rehearsal.yml");
    expect(section(TWO_CUTS)).toMatch(/Cut a new candidate/);
    expect(section(TWO_CUTS)).toContain("merge that makes the change still");
    // the refusal itself is run in test/release-step.test.ts ("a branch whose release-rehearsal.yml differs")
    expect(readFileSync(join(ROOT, "scripts/release-step.ts"), "utf-8")).toContain(".github/workflows/release-rehearsal.yml");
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
 * #4144: the pin `scaffold . --fix` moves in closing-references.yml is read from git by the run-proof recorder,
 * so a release edits no list and no constant for it. The guide must not send the operator to edit one that is
 * gone (step 3), nor to a step 11 that no longer exists. The name it cites is read from the file that owns it.
 */
describe("RELEASING.md: the window start is read from git, so a release edits nothing for it (#4144)", () => {
  const step3 = GUIDE.slice(GUIDE.indexOf("# 3. In the worktree"), GUIDE.indexOf("# 4. Census"));

  test("the name the guide cites exists where it says it does", () => {
    expect(readFileSync(join(ROOT, "lib/pre-pr-evidence-reading.ts"), "utf-8")).toContain("export function readRunProofWindowStart");
    expect(step3).toContain("readRunProofWindowStart");
  });

  test("step 3 names no list or constant to edit, and the expected git status lists no test file", () => {
    for (const gone of ["AWAITING_START", "RELEASE_REACHED_CI", "RUN_PROOF_WINDOW_START"]) {
      expect(GUIDE).not.toContain(gone);
    }
    expect(step3).toContain("closing-references.yml");
    expect(step3).not.toContain("test/pre-pr-evidence-reading.test.ts");
    expect(step3).toMatch(/only package\.json, SUCCESS\.md and \.github\/workflows\/\*/);
  });

  test("step 3 says a final of the same X.Y.Z does not move the start, because the reading takes the version before the suffix", () => {
    const flat = step3.replace(/\s*\n#\s*/g, " "); // the guide wraps its comment lines
    expect(flat).toContain("A final of the same `X.Y.Z` as its candidate");
    expect(flat).toContain("does not move the start");
    expect(flat).toContain("before the suffix");
  });

  test("the guide has no step 11: the first pull request after a release sets nothing by hand", () => {
    expect(GUIDE).not.toContain("# 11.");
  });

  test("step 8 says a release PR names its own closing keyword, because closing-references exempts only two kinds", () => {
    const step8 = GUIDE.slice(GUIDE.indexOf("# 8. Open the PR"), GUIDE.indexOf("# 9. Merge BY HAND")).replace(/\s*\n#\s*/g, " ");
    expect(step8).toContain("must name the closing keyword itself");
    expect(step8).toContain("owesNoClosingReference");
    expect(readFileSync(join(ROOT, "lib/closing-reference-audit.ts"), "utf-8")).toContain("export function owesNoClosingReference");
  });

  // #4428: the guide holds no polling shell. Step 4b waits through release-wait's
  // `--wait-only`, which reads `gh run view` once a minute and waits past a 403
  // (a `gh run watch` died on one with the run still going, and the reader that
  // followed read a run in progress as no outcome).
  test("step 4b waits through release-wait.ts --wait-only, and the guide never calls gh run watch", () => {
    const step4b = GUIDE.slice(GUIDE.indexOf("# 4b"), GUIDE.indexOf("# 5."));
    expect(step4b).toContain("bun scripts/release-step.ts 4b --version X.Y.Z");
    expect(readFileSync(join(ROOT, "scripts/release-step.ts"), "utf-8")).toContain('"scripts/release-wait.ts", "--run", run, "--wait-only"');
    expect(GUIDE).not.toMatch(/gh run watch "\$RUN"/);
  });
});
