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
import { isReleaseRun, RELEASE_REHEARSAL_WORKFLOW } from "../lib/live-board-items";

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
    expect(form).toContain("BASE=${CUT_BASE:?step 2 needs CUT_BASE: the last candidate tag, vX.Y.Z-rc.N}");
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
    // Steps 4, 4b, 5 and 6 read the pair inside scripts/release-step.ts (#5012), which
    // refuses an unset BRANCH or WT before any git or gh call: test/release-step.test.ts.
    const steps = unguardedSteps(GUIDE);
    expect(steps.guarded).toEqual(["2", "2b", "3"]);
    expect(steps.unguarded).toEqual([]);
  });

  test("the guard can fail: a step that reads the pair with no `:?` is caught", () => {
    const bad = GUIDE.replace('  cd "${WT:?}"', '  cd "$WT"');
    expect(bad).not.toBe(GUIDE);
    expect(unguardedSteps(bad).unguarded).toEqual(["3"]);
  });

  test("the guard can fail: a guide that names the branch literally is caught", () => {
    const bad = GUIDE.replace("bun scripts/release-step.ts 4b --version X.Y.Z", "git push -u origin rg/release-XYZ");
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

/**
 * #4319, #5065: step 9 is `scripts/release-step.ts`'s `step9`. It resolves the review threads the
 * worker has answered and stops on one it has not, before `gh pr merge`. Returns the first reason
 * the source does not do so, or "" when it holds.
 */
export function threadsBeforeMerge(src: string): string {
  const at0 = src.indexOf("export function step9(");
  if (at0 === -1) return "no step9";
  const body = src.slice(at0);
  const merge = body.indexOf('"pr", "merge"');
  const resolve = body.indexOf("resolveReviewThread");
  const stop = body.indexOf("UNANSWERED thread");
  if (merge === -1) return "no `gh pr merge`";
  if (resolve === -1) return "no resolveReviewThread mutation";
  if (stop === -1) return "no stop on an unanswered thread";
  if (resolve > merge) return "threads are resolved after the merge";
  if (stop > merge) return "the unanswered-thread stop comes after the merge";
  const stopLine = body.slice(body.lastIndexOf("\n", stop) + 1, body.indexOf("\n", stop));
  if (!/throw new Refused/.test(stopLine)) return "the unanswered-thread line does not refuse";
  // A thread is answered by a comment after the first that the worker account wrote.
  if (!/slice\(1\)\.some\(\(cm\) => cm\.author\?\.login === me\)/.test(body)) return "a thread counts as answered by something other than the worker's own reply";
  const loop = body.slice(body.indexOf("for (const t of"), resolve);
  if (!/open\.filter\(answered\)/.test(loop)) return "the resolve loop is not limited to threads the worker replied on";
  const left = body.slice(body.indexOf("const left"), stop);
  if (!/open\.filter\(\(t\) => !answered\(t\)\)/.test(left)) return "the stop does not read the threads the worker has not replied on";
  return "";
}

describe("RELEASING.md step 9 runs from release-step.ts: answered threads are resolved and an unanswered one stops the merge (#4319, #5065)", () => {
  const SRC = readFileSync(join(ROOT, "scripts/release-step.ts"), "utf-8");

  test("step9 resolves answered threads and stops on an unanswered one before gh pr merge", () => {
    expect(threadsBeforeMerge(SRC)).toBe("");
  });

  test("the guide's step 9 is the one command, and the source keeps the pin, the mode and --after-merge", () => {
    expect(stepText("9")).toContain("bun scripts/release-step.ts 9 --version X.Y.Z --pr <release PR>");
    expect(SRC).toContain('["scripts/verify-merge-ref.ts", "--pr", pr, "--by-hand"]');
    expect(SRC).toContain('"--match-head-commit", sha');
    expect(SRC).toContain('["scripts/verify-merge-ref.ts", "--pr", pr, "--after-merge"]');
  });

  test("the guard can fail: moving the thread step after gh pr merge is caught", () => {
    const mutant = SRC.replace("  // Threads (#4319)", `  must("gh", ["pr", "merge", pr], wt);\n  // Threads (#4319)`);
    expect(mutant).not.toBe(SRC);
    expect(threadsBeforeMerge(mutant)).toBe("threads are resolved after the merge");
  });

  test("the guard can fail: resolving unanswered threads too is caught", () => {
    const mutant = SRC.replace("for (const t of open.filter(answered))", "for (const t of open)");
    expect(mutant).not.toBe(SRC);
    expect(threadsBeforeMerge(mutant)).toBe("the resolve loop is not limited to threads the worker replied on");
  });

  test("the guard can fail: counting the first comment as an answer is caught", () => {
    const mutant = SRC.replace("t.comments.nodes.slice(1).some(", "t.comments.nodes.some(");
    expect(mutant).not.toBe(SRC);
    expect(threadsBeforeMerge(mutant)).toBe("a thread counts as answered by something other than the worker's own reply");
  });

  test("the guard can fail: a stop that reads the same filter as the loop is caught", () => {
    const mutant = SRC.replace("open.filter((t) => !answered(t))", "open.filter(answered)");
    expect(mutant).not.toBe(SRC);
    expect(threadsBeforeMerge(mutant)).toBe("the stop does not read the threads the worker has not replied on");
  });

  test("the guard can fail: dropping the stop is caught", () => {
    const mutant = SRC.replace("UNANSWERED thread", "note");
    expect(mutant).not.toBe(SRC);
    expect(threadsBeforeMerge(mutant)).toBe("no stop on an unanswered thread");
  });
});

describe("CLAUDE.md's DA-owned rule names the one release exception, and RELEASING.md names it back (#4354)", () => {
  const CLAUDE = readFileSync(join(ROOT, "CLAUDE.md"), "utf-8");

  /** What is wrong with the pair of documents, or "" when both name the exception. */
  function exceptionViolation(claude: string, guide: string): string {
    const para = claude.split(/\n- /).find((p) => /DA-owned/.test(p)) ?? "";
    if (!/Distribution standing/.test(para)) return "CLAUDE.md's DA-owned paragraph does not name the Distribution standing line";
    if (!/RELEASING\.md/.test(para)) return "CLAUDE.md's exception does not name RELEASING.md step 3";
    if (!/nothing else in (that file|`?SUCCESS\.md`?)/.test(para.replace(/\s+/g, " "))) return "CLAUDE.md's exception is not limited to that one line";
    if (!/never write them/.test(para.replace(/\s+/g, " "))) return "CLAUDE.md no longer says the three files are DA-owned";
    if (!/#178, SC-413/.test(para.replace(/\s+/g, " "))) return "CLAUDE.md dropped the collection guard's reason";
    if (!/CLAUDE\.md/.test(stepText3(guide))) return "RELEASING.md step 3 does not say CLAUDE.md allows the line";
    const flat = guide.replace(/\s+/g, " ");
    if (!/waives an UNREAD review/.test(flat)) return "RELEASING.md step 9's note does not say the label waives an unread review";
    if (!/never a read finding on its own/.test(flat)) return "RELEASING.md step 9's note does not say the label never waives a read finding on its own";
    if (!/narrow three-round route/.test(flat)) return "RELEASING.md step 9's note omits the owner's three-round waiver route";
    return "";
  }

  function stepText3(guide: string): string {
    const lines = sequenceBlock(guide);
    const start = lines.findIndex((l) => l.startsWith("# 3."));
    let end = lines.findIndex((l, i) => i > start && /^# \d+[a-z]?\./.test(l));
    if (end === -1) end = lines.length;
    return lines.slice(start, end).join("\n");
  }

  test("both documents name the exception", () => {
    expect(exceptionViolation(CLAUDE, GUIDE)).toBe("");
  });

  test("the guard can fail: a CLAUDE.md with no exception is caught", () => {
    const mutant = CLAUDE.replace(/Distribution standing/g, "standing");
    expect(mutant).not.toBe(CLAUDE);
    expect(exceptionViolation(mutant, GUIDE)).toBe("CLAUDE.md's DA-owned paragraph does not name the Distribution standing line");
  });

  test("the guard can fail: step 3 without the back-reference is caught", () => {
    const guide = GUIDE.replace(/CLAUDE\.md allows/g, "this permits");
    expect(guide).not.toBe(GUIDE);
    expect(exceptionViolation(CLAUDE, guide)).toBe("RELEASING.md step 3 does not say CLAUDE.md allows the line");
  });

  test("the guard can fail: step 9's note that still says the label waives the review is caught", () => {
    const guide = GUIDE.replace(/waives an UNREAD review/g, "waives the review");
    expect(guide).not.toBe(GUIDE);
    expect(exceptionViolation(CLAUDE, guide)).toBe("RELEASING.md step 9's note does not say the label waives an unread review");
  });

  test("the guard can fail: a note that drops the owner's three-round route is caught", () => {
    const guide = GUIDE.replace(/narrow three-round route/g, "route");
    expect(guide).not.toBe(GUIDE);
    expect(exceptionViolation(CLAUDE, guide)).toBe("RELEASING.md step 9's note omits the owner's three-round waiver route");
  });
});

describe("step 4 is one command, and its note names what it accepts and refuses (#5045)", () => {
  const CASE = "no PR has landed since the last recorded session";
  const FILE = "test/project-state-currency.test.ts";
  const STEP_SRC = readFileSync(join(ROOT, "scripts/release-step.ts"), "utf-8");

  function step4Text(guide: string): string {
    const lines = sequenceBlock(guide);
    const start = lines.findIndex((l) => l.startsWith("# 4. Census"));
    const end = lines.findIndex((l, i) => i > start && /^# \d+[a-z]?\./.test(l));
    return lines.slice(start, end === -1 ? lines.length : end).join("\n");
  }

  /** What is wrong with step 4's note, or "" when it names the cases, the rehearsal's read and the refusals. The rules themselves live in `scripts/release-step.ts`, tested in test/release-step.test.ts. */
  function noteViolation(guide: string): string {
    const flat = step4Text(guide).replace(/^#\s?/gm, "").replace(/\s+/g, " ");
    if (!flat.includes("test/distribution-standing.test.ts")) return "step 4 does not name the distribution-standing cases it accepts";
    if (!flat.includes(FILE) || !flat.includes(CASE)) return "step 4 does not name the project-state currency case";
    if (!/origin\/main/.test(flat) || !/historyRef/.test(flat)) return "step 4 does not say why: a laptop reads origin/main, a release run reads the tree's own history (historyRef)";
    if (!flat.includes(`GITHUB_WORKFLOW="${RELEASE_REHEARSAL_WORKFLOW}"`)) return "step 4 does not say it reads the currency file under the rehearsal's workflow name";
    if (!/post `Blocked:` on the release issue naming the DA session entry, stop before 4b/.test(flat)) return "step 4 does not say what a red rehearsal read means: post `Blocked:` naming the DA session entry, stop before 4b";
    if (!/CUT_BASE/.test(flat) || !/UNMEASURED, exit 1, no tag/.test(flat)) return "step 4 does not say it refuses (UNMEASURED, exit 1, no tag) and where the cut restarts (CUT_BASE)";
    return "";
  }

  test("step 4's one command is `bun scripts/release-step.ts 4`, with the version (#5045)", () => {
    const cmds = step4Text(GUIDE).split("\n").filter((l) => l.trim() && !l.startsWith("#"));
    expect(cmds).toEqual(["bun scripts/release-step.ts 4 --version X.Y.Z"]);
    expect(step4Text(GUIDE)).not.toContain("set -euo pipefail");
  });

  test("step 4's note names the cases, says why, gives the rehearsal's workflow name and the refusals", () => {
    expect(noteViolation(GUIDE)).toBe("");
  });

  test("the guard can fail: dropping the case or the workflow name from the note is caught", () => {
    const noCase = GUIDE.replace(/no PR has landed since the last recorded\s+#\s+session/, "a case");
    expect(noCase).not.toBe(GUIDE);
    expect(noteViolation(noCase)).toBe("step 4 does not name the project-state currency case");
    const noName = GUIDE.replace(`GITHUB_WORKFLOW="${RELEASE_REHEARSAL_WORKFLOW}"`, 'GITHUB_WORKFLOW="CI"');
    expect(noName).not.toBe(GUIDE);
    expect(noteViolation(noName)).toBe("step 4 does not say it reads the currency file under the rehearsal's workflow name");
    const noBlock = GUIDE.replace("post `Blocked:` on the release issue", "post a note");
    expect(noBlock).not.toBe(GUIDE);
    expect(noteViolation(noBlock)).toBe("step 4 does not say what a red rehearsal read means: post `Blocked:` naming the DA session entry, stop before 4b");
  });

  test("the read's workflow name, in the command, is the one isReleaseRun reads as the rehearsal", () => {
    expect(isReleaseRun({ GITHUB_WORKFLOW: RELEASE_REHEARSAL_WORKFLOW })).toBe(true);
    expect(isReleaseRun({})).toBe(false);
    expect(STEP_SRC).toContain(`const RELEASE_REHEARSAL_WORKFLOW = ${JSON.stringify(RELEASE_REHEARSAL_WORKFLOW)};`);
  });

  test("the command's expected cases are the guide's: the same file and case names", () => {
    expect(STEP_SRC).toContain(`const CURRENCY_FILE = "${FILE}";`);
    expect(STEP_SRC).toContain(`name: "${CASE}"`);
    expect(STEP_SRC).toContain('file: "test/distribution-standing.test.ts", name: "the live tree has no distribution violations"');
  });
});

describe("step 5 says how a candidate takes main when the merge conflicts in a generated file (#4703)", () => {
  const flatten = (s: string) => s.replace(/^#\s?/gm, "").replace(/\s+/g, " ");

  /** What the step 5 note lacks on a generated-file conflict, or "" when it names main's side, the re-run, the order before 4b and the ban on a hand merge. */
  function generatedConflictViolation(guide: string): string {
    const step5 = flatten(sequenceBlock(guide).join("\n").split(/^# 6\./m)[0]);
    if (!/conflicts in a file `scaffold \. --fix` generates/.test(step5)) return "step 5 does not name a merge conflict in a generated file";
    if (!step5.includes("take main's side of each such file with `git checkout --theirs -- <file>`")) return "step 5 does not say to take main's side with git checkout --theirs";
    if (!/re-run `scaffold \. --fix`, commit, and only then run step 4b again/.test(step5)) return "step 5 does not say to re-run scaffold . --fix and commit before step 4b";
    if (!step5.includes("a hand-resolved generated file is never committed")) return "step 5 does not forbid committing a hand-resolved generated file";
    return "";
  }

  test("the note states it", () => {
    expect(generatedConflictViolation(GUIDE)).toBe("");
  });

  test("the guard can fail: dropping any part of the sentence is caught", () => {
    /** Replace a phrase the guide wraps across `#` comment lines: its words, joined by any run of whitespace and `#`. */
    const swap = (from: string, to: string) =>
      GUIDE.replace(new RegExp(from.split(" ").map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s#]+")), to);
    const named = swap("conflicts in a file", "conflicts in a thing");
    expect(named).not.toBe(GUIDE);
    expect(generatedConflictViolation(named)).toBe("step 5 does not name a merge conflict in a generated file");
    const side = swap("git checkout --theirs -- <file>", "git checkout --ours -- <file>");
    expect(side).not.toBe(GUIDE);
    expect(generatedConflictViolation(side)).toBe("step 5 does not say to take main's side with git checkout --theirs");
    const rerun = swap("and only then run step 4b again", "and run step 4b");
    expect(rerun).not.toBe(GUIDE);
    expect(generatedConflictViolation(rerun)).toBe("step 5 does not say to re-run scaffold . --fix and commit before step 4b");
    const hand = swap("a hand-resolved generated file is never committed", "resolve it as you like");
    expect(hand).not.toBe(GUIDE);
    expect(generatedConflictViolation(hand)).toBe("step 5 does not forbid committing a hand-resolved generated file");
  });
});

describe("step 9 merges main into a final's PR after its tag when it reads DIRTY or BEHIND, and step 5 limits the no-merge rule to before the tag (#4614, #5065)", () => {
  const flatten = (s: string) => s.replace(/^#\s?/gm, "").replace(/\s+/g, " ");
  const SRC = readFileSync(join(ROOT, "scripts/release-step.ts"), "utf-8");

  /** What is wrong with the guide's and the command's treatment of a final merging main after its publish, or "" when it is stated, read first and bounded. */
  function mergeMainViolation(guide: string, src: string): string {
    const step5 = flatten(sequenceBlock(guide).join("\n").split(/^# 6\./m)[0]);
    if (!step5.includes("a final must never merge main before its tag")) return "step 5 does not limit the no-merge rule to before the tag";
    const raw = sequenceBlock(guide).join("\n").split(/^# 9\./m)[1]?.split(/^# 10\./m)[0] ?? "";
    const flat = flatten(raw);
    if (!/DIRTY/.test(flat)) return "step 9 does not name DIRTY";
    if (!/BEHIND/.test(flat)) return "step 9 does not name BEHIND";
    const body = src.slice(src.indexOf("export function step9("));
    const status = body.indexOf("mergeStateStatus");
    const dirty = body.indexOf('"DIRTY"');
    const behind = body.indexOf('"BEHIND"');
    const tag = body.indexOf('"ls-remote"');
    const mergeMain = body.indexOf('"merge", "--no-edit", "origin/main"');
    const prMerge = body.indexOf('"pr", "merge"');
    if (status === -1) return "step9 does not read mergeStateStatus";
    if (dirty === -1) return "step9 does not name DIRTY";
    if (behind === -1) return "step9 does not name BEHIND";
    if (tag === -1) return "step9 does not read the tag on origin";
    if (mergeMain === -1) return "step9 does not merge origin/main";
    if (/"rebase"/.test(body)) return "step9 rebases, which takes the tagged commit off the branch";
    if (!(status < tag && tag < mergeMain)) return "step9 does not read the tag before it merges main";
    if (!(mergeMain < prMerge)) return "step9 merges the pull request before it merges main";
    if (!/Refused\(`origin\/main is merged into/.test(body.slice(mergeMain, prMerge))) return "step9 does not stop after pushing the merge of main";
    if (/strict: false/.test(guide)) return "the guide asserts strict: false, which no worker login can read";
    if (!/branches\/main\s+--jq \.protection\.required_status_checks\.contexts/.test(guide)) return "the protection paragraph does not name the read of the required contexts";
    return "";
  }

  test("the guide and the command state it", () => {
    expect(mergeMainViolation(GUIDE, SRC)).toBe("");
  });

  test("the guard can fail: dropping 'before its tag' is caught", () => {
    const mutant = GUIDE.replace(/a final must never merge main\s+#\s+before its tag/, "a final must never merge main");
    expect(mutant).not.toBe(GUIDE);
    expect(mergeMainViolation(mutant, SRC)).toBe("step 5 does not limit the no-merge rule to before the tag");
  });

  test("the guard can fail: dropping BEHIND from the guide or the command is caught", () => {
    const guide = GUIDE.replace(/BEHIND/g, "STALE");
    expect(guide).not.toBe(GUIDE);
    expect(mergeMainViolation(guide, SRC)).toBe("step 9 does not name BEHIND");
    const src = SRC.replace('"BEHIND"', '"STALE"');
    expect(src).not.toBe(SRC);
    expect(mergeMainViolation(GUIDE, src)).toBe("step9 does not name BEHIND");
  });

  test("the guard can fail: dropping the mergeStateStatus read is caught", () => {
    const mutant = SRC.split("mergeStateStatus").join("mergeable");
    expect(mutant).not.toBe(SRC);
    expect(mergeMainViolation(GUIDE, mutant)).toBe("step9 does not read mergeStateStatus");
  });

  test("the guard can fail: merging main before reading the tag, or after the pull request, is caught", () => {
    const early = SRC.replace(`"ls-remote"`, `"ls-tree"`).replace(`  must("git", ["push", "origin", branch], wt, true);`, `  must("git", ["ls-remote"], wt);\n  must("git", ["push", "origin", branch], wt, true);`);
    expect(early).not.toBe(SRC);
    expect(mergeMainViolation(GUIDE, early)).toBe("step9 does not read the tag before it merges main");
    const late = SRC.replace('"merge", "--no-edit", "origin/main"', '"merge-later"').replace(`  must("bun", ["scripts/verify-merge-ref.ts", "--pr", pr, "--after-merge"]`, `  sh("git", ["merge", "--no-edit", "origin/main"], wt);\n  must("bun", ["scripts/verify-merge-ref.ts", "--pr", pr, "--after-merge"]`);
    expect(late).not.toBe(SRC);
    expect(mergeMainViolation(GUIDE, late)).toBe("step9 merges the pull request before it merges main");
  });

  test("the guard can fail: dropping DIRTY, the tag read or the contexts read is caught", () => {
    const dirty = GUIDE.replace(/DIRTY/g, "CONFLICTED");
    expect(dirty).not.toBe(GUIDE);
    expect(mergeMainViolation(dirty, SRC)).toBe("step 9 does not name DIRTY");
    const tag = SRC.replace('"ls-remote"', '"ls-tree"');
    expect(tag).not.toBe(SRC);
    expect(mergeMainViolation(GUIDE, tag)).toBe("step9 does not read the tag on origin");
    const ctx = GUIDE.replace(".protection.required_status_checks.contexts", ".protection");
    expect(ctx).not.toBe(GUIDE);
    expect(mergeMainViolation(ctx, SRC)).toBe("the protection paragraph does not name the read of the required contexts");
  });

  test("the guard can fail: a rebase is caught", () => {
    const mutant = SRC.replace('"merge", "--no-edit", "origin/main"', '"rebase", "origin/main"');
    expect(mutant).not.toBe(SRC);
    expect(mergeMainViolation(GUIDE, mutant)).toBe("step9 does not merge origin/main");
    const both = SRC.replace("  const sha = must(", '  sh("git", ["rebase", "origin/main"], wt);\n  const sha = must(');
    expect(mergeMainViolation(GUIDE, both)).toBe("step9 rebases, which takes the tagged commit off the branch");
  });

  test("the guard can fail: bringing back strict: false is caught", () => {
    const mutant = GUIDE.replace("Read the required set, never recall it:", "Required on main is `test` and `ai-review`, `strict: false`. Read the required set, never recall it:");
    expect(mutant).not.toBe(GUIDE);
    expect(mergeMainViolation(mutant, SRC)).toBe("the guide asserts strict: false, which no worker login can read");
  });
});

describe("RELEASING.md step 8 names the Pre-PR review section every release PR body needs (#5002, ADR-053)", () => {
  function step8Text(guide: string): string {
    const lines = sequenceBlock(guide);
    const start = lines.findIndex((l) => l.startsWith("# 8. Open the PR"));
    const end = lines.findIndex((l, i) => i > start && /^# \d+[a-z]?\./.test(l));
    return lines.slice(start, end === -1 ? lines.length : end).join("\n");
  }

  /** What step 8 fails to say about the Pre-PR review section, or "" when it names it, cites ADR-053, covers both cuts and says what the section holds. */
  function preprReviewViolation(guide: string): string {
    const flat = step8Text(guide).replace(/^#\s?/gm, "").replace(/\s+/g, " ");
    if (!flat.includes("## Pre-PR review")) return "step 8 does not name the `## Pre-PR review` section";
    if (!/ADR-053/.test(flat)) return "step 8 does not cite ADR-053";
    if (!/every release PR body, a candidate's and a final's/.test(flat)) return "step 8 does not say the section is required in a candidate's body and a final's";
    if (!/release run/.test(flat) || !/pin diff/.test(flat)) return "step 8 does not say what a release's section holds: the release run and the pin diff that were read";
    return "";
  }

  test("step 8's one command is `bun scripts/release-step.ts 8`, with the version, the issue and the review file (#5026)", () => {
    const cmds = step8Text(GUIDE).split("\n").filter((l) => l.trim() && !l.startsWith("#"));
    expect(cmds).toEqual(["bun scripts/release-step.ts 8 --version X.Y.Z --issue <step-0 issue> --review <file>"]);
  });

  test("step 8 names the section, cites ADR-053, covers both cuts and says what it holds", () => {
    expect(preprReviewViolation(GUIDE)).toBe("");
  });

  test("the guard can fail: dropping the section's name is caught", () => {
    const mutant = GUIDE.split("## Pre-PR review").join("## Review");
    expect(mutant).not.toBe(GUIDE);
    expect(preprReviewViolation(mutant)).toBe("step 8 does not name the `## Pre-PR review` section");
  });

  test("the guard can fail: dropping the ADR citation is caught", () => {
    const mutant = GUIDE.replace(/ADR-053/g, "an ADR");
    expect(mutant).not.toBe(GUIDE);
    expect(preprReviewViolation(mutant)).toBe("step 8 does not cite ADR-053");
  });

  test("the guard can fail: limiting it to one cut is caught", () => {
    const mutant = GUIDE.replace("every release PR body, a candidate's and a final's", "a final's body");
    expect(mutant).not.toBe(GUIDE);
    expect(preprReviewViolation(mutant)).toBe("step 8 does not say the section is required in a candidate's body and a final's");
  });

  test("the guard can fail: dropping the release run from what the section holds is caught", () => {
    const mutant = GUIDE.replace("the release run (", "the run (");
    expect(mutant).not.toBe(GUIDE);
    expect(preprReviewViolation(mutant)).toBe("step 8 does not say what a release's section holds: the release run and the pin diff that were read");
  });

  test("the guard can fail: dropping what the section holds is caught", () => {
    const mutant = GUIDE.replace("pin diff", "diff");
    expect(mutant).not.toBe(GUIDE);
    expect(preprReviewViolation(mutant)).toBe("step 8 does not say what a release's section holds: the release run and the pin diff that were read");
  });
});
