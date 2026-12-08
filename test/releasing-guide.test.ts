/**
 * #3985: RELEASING.md names the release branch and worktree through one pair.
 *
 * A lane worker dispatched on a release issue already has a worktree and a
 * `w/<N>-<worker>` branch. A guide that spells `rg/release-XYZ` and
 * `rg-wt-rel-XYZ` in every command sends that worker to swap the names by hand
 * at each step (rg-w406, 0.8.60-rc.0). So the sequence sets `BRANCH` and `WT`
 * once, in one block, and every other command reads them, each failing loudly
 * when they are unset. This serves no criterion: it keeps the guide followable.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
const GUIDE = readFileSync(join(ROOT, "docs/guides/RELEASING.md"), "utf-8");

const LITERAL = /rg\/release-XYZ|rg-wt-rel-XYZ/;
/** The one block that may spell the operator's names: it assigns them. */
const NAMING_MARKER = "# 1b. Name the branch and the worktree";

/** The fenced bash block that holds the numbered sequence (it opens with step 0). */
export function sequenceBlock(guide: string): string[] {
  const blocks = [...guide.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((m) => m[1]);
  const seq = blocks.find((b) => b.startsWith("# 0. File the release issue"));
  if (!seq) throw new Error("RELEASING.md has no bash block opening with step 0");
  return seq.split("\n");
}

/** Lines of the sequence that name the pair literally, outside the naming block. */
export function literalOutsideNaming(guide: string): string[] {
  const lines = sequenceBlock(guide);
  const start = lines.findIndex((l) => l.startsWith(NAMING_MARKER));
  if (start === -1) throw new Error(`RELEASING.md has no "${NAMING_MARKER}" step`);
  let end = lines.findIndex((l, i) => i > start && /^# \d+[a-z]?\./.test(l));
  if (end === -1) end = lines.length;
  return lines.filter((l, i) => LITERAL.test(l) && (i < start || i >= end));
}

/** The text of one numbered step of the sequence, up to the next numbered step. */
function stepText(id: string): string {
  const lines = sequenceBlock(GUIDE);
  const start = lines.findIndex((l) => l.startsWith(`# ${id}.`));
  if (start === -1) throw new Error(`RELEASING.md has no step ${id}`);
  let end = lines.findIndex((l, i) => i > start && /^# \d+[a-z]?\./.test(l));
  if (end === -1) end = lines.length;
  return lines.slice(start, end).join("\n");
}

/** Steps (by number) that read `$BRANCH`/`$WT`, split by whether they carry a `:?` guard. */
export function unguardedSteps(guide: string): { guarded: string[]; unguarded: string[] } {
  const guarded: string[] = [];
  const unguarded: string[] = [];
  let id = "";
  let reads = false;
  let guard = false;
  const flush = () => {
    if (id && reads) (guard ? guarded : unguarded).push(id);
  };
  for (const l of sequenceBlock(guide)) {
    const m = /^# (\d+[a-z]?)\./.exec(l);
    if (m) {
      flush();
      id = m[1];
      reads = false;
      guard = false;
    }
    if (l.trimStart().startsWith("#")) continue; // prose and the commented worker form do not run
    if (/\$\{(BRANCH|WT):\?/.test(l)) guard = true;
    if (/\$\{?(BRANCH|WT)\b/.test(l)) reads = true;
  }
  flush();
  return { guarded, unguarded };
}

/** The merge-base check a candidate cut on the worker's own `w/` branch runs (#4097). */
const MERGE_BASE_CHECK = '[ "$(git merge-base HEAD origin/main)" = "$(git rev-parse origin/main)" ]';
const CANDIDATE_MARKER = "#    A lane worker cutting a candidate cuts no second branch";
const FINAL_MARKER = "#    A lane worker cutting a final cuts the release branch";

/** Step 2's commented worker form for one cut, from its marker to the next marker or the step's end. */
export function workerForm(guide: string, which: "candidate" | "final"): string {
  const lines = sequenceBlock(guide);
  const start = lines.findIndex((l) => l.startsWith(which === "candidate" ? CANDIDATE_MARKER : FINAL_MARKER));
  if (start === -1) throw new Error(`RELEASING.md step 2 has no lane-worker form for a ${which}`);
  let end = lines.findIndex((l, i) => i > start && (l.startsWith("#    A lane worker cutting") || /^# \d+[a-z]?\./.test(l)));
  if (end === -1) end = lines.length;
  return lines.slice(start, end).join("\n");
}

/** The prose paragraph under `## The sequence`, up to its first fenced block, flattened to one line. */
function openingParagraph(guide: string): string {
  const at = guide.indexOf("\n## The sequence\n");
  if (at === -1) throw new Error('RELEASING.md has no "## The sequence" section');
  const rest = guide.slice(at);
  return rest.slice(0, rest.indexOf("```bash")).replace(/\s+/g, " ");
}

/** The sentence of `text` holding every fragment in `all`, or "" when none does. */
function sentenceWith(text: string, ...all: string[]): string {
  return (
    text
      .split(/(?<=\.)\s+(?=[A-Z])/)
      .find((s) => all.every((f) => s.includes(f))) ?? ""
  );
}

describe("RELEASING.md: a candidate uses the worker's own w/ branch, a final the tag-based one (#4097)", () => {
  test("the opening paragraph says which cut uses which branch, one sentence each", () => {
    const p = openingParagraph(GUIDE);
    expect(sentenceWith(p, "candidate", "`w/<N>-<worker>`", "`BRANCH`")).not.toBe("");
    expect(sentenceWith(p, "final", "tag", "`BRANCH`")).not.toBe("");
  });

  test("step 1b says which cut uses which branch, one sentence each", () => {
    const body = stepText("1b").replace(/^#\s*/gm, "").replace(/\s+/g, " ");
    expect(sentenceWith(body, "candidate", "BRANCH=w/<N>-<worker>")).not.toBe("");
    expect(sentenceWith(body, "final", "BRANCH=rg/release-XYZ", "tag")).not.toBe("");
  });

  test("a candidate's worker form skips the switch and runs the merge-base check after a fetch", () => {
    const form = workerForm(GUIDE, "candidate");
    expect(form).not.toContain("git switch");
    expect(form).toContain(MERGE_BASE_CHECK);
    expect(form.indexOf("git fetch -q origin")).toBeGreaterThan(-1);
    expect(form.indexOf("git fetch -q origin")).toBeLessThan(form.indexOf(MERGE_BASE_CHECK));
    // The worker is on the branch BRANCH names, and the tree installs.
    expect(form).toContain('[ "$(git branch --show-current)" = "$BRANCH" ]');
    expect(form).toContain("bun install --frozen-lockfile");
    // Inside a subshell that stops on the first failure, so the check can refuse; and never the shared checkout.
    expect(form).toContain("( set -euo pipefail");
    expect(form).toContain('[ "$(git branch --show-current)" != main ]');
    expect(form).toContain("--absolute-git-dir");
    expect(form).toContain("--git-common-dir");
  });

  test("a final's worker form still cuts BRANCH at the candidate's tag", () => {
    const form = workerForm(GUIDE, "final");
    expect(form).toContain("BASE=vX.Y.Z-rc.N");
    expect(form).toContain('git switch --no-track -c "$BRANCH" "$BASE"');
    expect(form).not.toContain(MERGE_BASE_CHECK);
  });

  test("the guard can fail: dropping the merge-base check or restoring the switch is caught", () => {
    const noCheck = GUIDE.replace(MERGE_BASE_CHECK, "true");
    expect(noCheck).not.toBe(GUIDE);
    expect(workerForm(noCheck, "candidate")).not.toContain(MERGE_BASE_CHECK);
    const switched = GUIDE.replace(MERGE_BASE_CHECK, 'git switch --no-track -c "$BRANCH" "$BASE"');
    expect(switched).not.toBe(GUIDE);
    expect(workerForm(switched, "candidate")).toContain("git switch");
  });
});

describe("RELEASING.md: BRANCH and WT are set once", () => {
  test("the sequence has a naming step that assigns both", () => {
    const body = stepText("1b");
    expect(body).toMatch(/^BRANCH=/m);
    expect(body).toMatch(/WT=~/);
    // The lane-worker form writes its worktree out; it never reads one from
    // the current directory, which a fresh shell may have reset to the shared checkout.
    expect(body).toContain("WT=/absolute/path/of/your/worktree");
    expect(body).not.toMatch(/(WT|BRANCH)=\$\(git/);
  });

  test("step 2 has a lane-worker form that cuts BRANCH on BASE in the worker's own worktree", () => {
    const body = stepText("2");
    expect(body).toContain('git switch --no-track -c "$BRANCH" "$BASE"');
    // Never the worker's own `w/` branch reset to the tag's tree: a final's squash would revert main.
    expect(body).not.toContain("read-tree");
    expect(body).toContain('[ "$(git branch --show-current)" != main ]');
    // A switch carries uncommitted edits onto the release branch, and a branch test cannot tell the shared checkout.
    expect(body).toContain('[ -z "$(git status --porcelain)" ]');
    expect(body).toContain("--absolute-git-dir");
    expect(body).toContain("--git-common-dir");
  });

  test("no command outside the naming step spells rg/release-XYZ or rg-wt-rel-XYZ", () => {
    expect(literalOutsideNaming(GUIDE)).toEqual([]);
  });

  test("every step that uses the pair refuses to run when it is unset", () => {
    // A step may read the names only when it carries a `${BRANCH:?}` or
    // `${WT:?}`, so an unset pair stops it before it acts.
    const steps = unguardedSteps(GUIDE);
    expect(steps.guarded.length).toBeGreaterThanOrEqual(7);
    expect(steps.unguarded).toEqual([]);
  });

  test("the guard can fail: a step that reads the pair with no `:?` is caught", () => {
    const bad = GUIDE.replace(/\n {2}: "\$\{BRANCH:\?\}" "\$\{WT:\?\}"\n {2}cd "\$WT"\n {2}git diff/, '\n  cd "$WT"\n  git diff');
    expect(bad).not.toBe(GUIDE);
    expect(unguardedSteps(bad).unguarded).toEqual(["4b"]);
  });

  test("the guard can fail: a guide that names the branch literally is caught", () => {
    const bad = GUIDE.replace('git push -u origin "$BRANCH"', "git push -u origin rg/release-XYZ");
    expect(bad).not.toBe(GUIDE);
    expect(literalOutsideNaming(bad)).toHaveLength(1);
    const bad2 = GUIDE.replace('cd "$WT"', "cd ~/Projects/rg-wt-rel-XYZ");
    expect(bad2).not.toBe(GUIDE);
    expect(literalOutsideNaming(bad2).length).toBeGreaterThan(0);
  });

  test("the prose names no literal branch either, apart from the naming step's explanation", () => {
    const prose = GUIDE.split("\n").filter((l) => LITERAL.test(l));
    // The `rg/release-089` line in the history section does not match: it has no XYZ.
    const outsideBlock = prose.filter((l) => !sequenceBlock(GUIDE).includes(l));
    expect(outsideBlock).toEqual([]);
  });
});
