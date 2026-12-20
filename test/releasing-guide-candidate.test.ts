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
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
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
    expect(s).toContain('git worktree add -b "$BRANCH" "$WT" vX.Y.Z-rc.N');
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
    expect(section(TWO_CUTS)).toMatch(/\| Worktree branches off \| `origin\/main` \| [^|]*`vX\.Y\.Z-rc\.N`[^|]*\|/);
  });

  test("step 2 is where the cuts part: a candidate's CUT_BASE is main, a final's is the candidate's tag", () => {
    const step2 = GUIDE.slice(GUIDE.indexOf("# 2. Branch off main"), GUIDE.indexOf("# 2b."));
    expect(step2).toContain("CUT_BASE=vX.Y.Z-rc.N");
    expect(step2).toContain('worktree add -b "$BRANCH" "$WT" "$BASE"');
  });

  // #4999: a candidate whose currency read SHORT resumes from the DA entry's merge commit,
  // so a merge that races the entry cannot turn the rehearsal red again.
  const flat = (s: string) => s.replace(/^#\s?/gm, "").replace(/\s+/g, " ");

  test("step 4's currency paragraph names the DA entry's merge commit as the resumed cut's BASE (#4999)", () => {
    const step4 = flat(GUIDE.slice(GUIDE.indexOf("# 4. Census"), GUIDE.indexOf("# 4b.")));
    expect(step4).toContain("If currency reads SHORT, ask the helm for the DA session entry.");
    expect(step4).toContain(
      "Once it merges, the cut's base is that entry's merge commit, not main's tip, so a later merge can't turn the rehearsal red: " +
        "set `CUT_BASE=<the entry's merge commit>` and restart at step 2.",
    );
    expect(step4.indexOf("stops before 4b")).toBeLessThan(step4.indexOf("If currency reads SHORT"));
  });

  test("step 2 branches a candidate off origin/main unless step 4 named a DA entry's merge commit as CUT_BASE (#4999)", () => {
    const step2 = flat(GUIDE.slice(GUIDE.indexOf("# 2. Branch off main"), GUIDE.indexOf("# 2b.")));
    expect(step2).toMatch(/branches off origin\/main, unless step 4 named a DA entry's merge commit as `CUT_BASE`, and then it branches off that commit/);
    // A lane worker's w/ branch fails the candidate block's merge-base check once main has moved, so it takes the final's block.
    expect(step2).toMatch(/A lane worker then sets BRANCH as a final does \(step 1b\), and runs the final's lane-worker block below with CUT_BASE set to that commit/);
  });

  // The real step 2 block, run with git and bun stubbed to record their arguments.
  function runStep2(env: Record<string, string>) {
    const step2 = GUIDE.slice(GUIDE.indexOf("# 2. Branch off main"), GUIDE.indexOf("# 2b."));
    const start = step2.indexOf("( set -euo pipefail");
    const end = step2.indexOf("bun install --frozen-lockfile )", start) + "bun install --frozen-lockfile )".length;
    const block = step2.slice(start, end);
    expect(block).toContain("worktree add");
    const dir = mkdtempSync(join(tmpdir(), "rg-step2-"));
    try {
      const log = join(dir, "git.log");
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "bin/git"), `#!/bin/sh\necho "$@" >> "${log}"\necho abc1234\n`, { mode: 0o755 });
      writeFileSync(join(dir, "bin/bun"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      mkdirSync(join(dir, "wt"));
      const r = spawnSync("bash", ["-c", block], {
        encoding: "utf-8",
        env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, BRANCH: "rg/release-X", WT: join(dir, "wt"), ...env },
      });
      const calls = existsSync(log) ? readFileSync(log, "utf-8") : "";
      return { status: r.status, stderr: r.stderr, calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("step 2's block refuses to run without CUT_BASE, and a stale BASE in the shell is ignored (#4999)", () => {
    const unset = runStep2({});
    expect(unset.status).not.toBe(0);
    expect(unset.stderr).toContain("step 2 needs CUT_BASE");
    expect(unset.calls).not.toContain("worktree add");
    const stale = runStep2({ BASE: "stale-commit" });
    expect(stale.status).not.toBe(0);
    expect(stale.calls).not.toContain("stale-commit");
    const ignored = runStep2({ BASE: "stale-commit", CUT_BASE: "origin/main" });
    expect(ignored.status).toBe(0);
    expect(ignored.calls).toContain('-b rg/release-X');
    expect(ignored.calls).toMatch(/worktree add -b rg\/release-X \S+ origin\/main\n/);
    expect(ignored.calls).not.toContain("stale-commit");
  });

  test("step 2's block cuts at the CUT_BASE each path names: main, a DA entry's commit, a candidate's tag (#4999)", () => {
    for (const base of ["origin/main", "deadbeefcafe", "v1.2.3-rc.0"]) {
      const r = runStep2({ CUT_BASE: base });
      expect(r.status).toBe(0);
      expect(r.calls).toMatch(new RegExp(`worktree add -b rg/release-X \\S+ ${base}\\n`));
    }
  });

  test("step 1b's cutting-alone line sets CUT_BASE on purpose, and the lane worker's line names it (#4999)", () => {
    expect(GUIDE).toMatch(/^BRANCH=rg\/release-XYZ; WT=\S+; CUT_BASE=origin\/main; export BRANCH WT CUT_BASE$/m);
    expect(GUIDE).toMatch(/^#\s+BRANCH=w\/<N>-<worker>; WT=\S+; CUT_BASE=<[^>]+>; export BRANCH WT CUT_BASE$/m);
  });

  test("a lane worker restarting a stopped candidate cut names a new BRANCH, the old one exists (#4999)", () => {
    const step4 = flat(GUIDE.slice(GUIDE.indexOf("# 4. Census"), GUIDE.indexOf("# 4b.")));
    expect(step4).toContain("a lane worker sets a new BRANCH name");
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

  test("step 5 runs the release-guard preflight on the accepted SHA after a fetch and before the tag, so a stale base spends no version", () => {
    const step5Full = GUIDE.slice(GUIDE.indexOf("# 5. Tag the SHA"), GUIDE.indexOf("# 6. Wait for the run"));
    // the block's own lines: comment-only lines are dropped so a commented-out call cannot hold a position
    const block = step5Full.slice(step5Full.indexOf("( set -euo pipefail"));
    // each code line, its trailing `# comment` cut off; a line walk, not a pattern
    const code = block
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("#"))
      .map((l) => (l.includes(" #") ? l.slice(0, l.indexOf(" #")) : l).trim());
    const at = (line: string) => code.indexOf(line);
    const open = at("( set -euo pipefail");
    const head = at('[ "$(git rev-parse HEAD)" = "$SHA" ] || { echo "UNMEASURED: HEAD is not the SHA step 4b accepted: run 4b again, no tag"; exit 1; }');
    const fetch = at("git fetch -q origin main --tags");
    // the guard line must be exactly the bare command: no `||`, `&&` or `if` can ride on it, errexit decides
    const guard = at("bun scripts/release-guard.ts --phase preflight --tag vX.Y.Z");
    const tag = at('git tag -a vX.Y.Z -m "rungate X.Y.Z" "$SHA"');
    // errexit opens the block, then HEAD is the accepted SHA (the guard reads HEAD), then fetch, guard, tag
    expect(open).toBe(0);
    expect(head).toBeGreaterThan(open);
    expect(fetch).toBeGreaterThan(head);
    expect(guard).toBeGreaterThan(fetch);
    expect(tag).toBeGreaterThan(guard);
    // the explanation paragraph says which refusal a merge cures, and that a final never merges main
    expect(step5Full).toMatch(/behind origin\/main's workflows" means[\s\S]*step\s+#\s+4b again/);
    expect(step5Full).toContain("a final must never merge main");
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
    expect(step4b).toContain('bun scripts/release-wait.ts --run "$RUN" --wait-only');
    expect(GUIDE).not.toMatch(/gh run watch "\$RUN"/);
  });
});
