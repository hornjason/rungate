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
    const steps = unguardedSteps(GUIDE);
    expect(steps.guarded.length).toBeGreaterThanOrEqual(7);
    expect(steps.unguarded).toEqual([]);
  });

  test("the guard can fail: a step that reads the pair with no `:?` is caught", () => {
    const bad = GUIDE.replace(/\n {2}: "\$\{BRANCH:\?\}" "\$\{WT:\?\}"\n {2}cd "\$WT"\n(?: {2}rm -f [^\n]*\n)? {2}git diff/, '\n  cd "$WT"\n  git diff');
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

/**
 * #4313: step 4b reads the run it dispatched, never an older run on the same head.
 *
 * A re-run of 4b on a clean tree makes no commit, so an earlier rehearsal run on
 * the same head sha already matches "the run on this head sha". The poll took it
 * before the fresh run existed (v0.8.62, #4191). So 4b records the newest run id
 * before it dispatches, and the poll takes only a run on the head newer than that.
 * Serves no criterion: it makes step 4b read the run it dispatched.
 */
export function rehearsalPollBounded(step: string): { ok: boolean; why: string } {
  const lines = step.split("\n");
  const dispatch = lines.findIndex((l) => /gh workflow run release-rehearsal\.yml/.test(l));
  if (dispatch === -1) return { ok: false, why: "no dispatch line" };
  const record = lines.findIndex(
    (l) => /^\s*BEFORE=\$\(gh run list --workflow release-rehearsal\.yml/.test(l),
  );
  const recordBlock = record === -1 ? "" : lines.filter((_, i) => i >= record && i < record + 3).join("\n");
  if (record === -1 || record > dispatch) return { ok: false, why: "BEFORE is not recorded before the dispatch" };
  if (!/--json databaseId/.test(recordBlock) || !/\.databaseId \/\/ 0/.test(recordBlock)) {
    return { ok: false, why: "BEFORE does not read the highest databaseId, defaulting to 0" };
  }
  const poll = lines.slice(dispatch).join("\n");
  const jq = poll.match(/--jq "([^\n]*)"\)/)?.[1] ?? "";
  if (!/\.headSha == \\"\$HEAD_SHA\\"/.test(jq)) return { ok: false, why: "poll does not select on HEAD_SHA" };
  if (!/ and \.databaseId > \$BEFORE\)/.test(jq)) return { ok: false, why: "poll jq has no `.databaseId > $BEFORE` bound" };
  if (!/UNMEASURED: no rehearsal run/.test(poll)) return { ok: false, why: "no UNMEASURED when no newer run appears" };
  return { ok: true, why: "" };
}

describe("RELEASING.md step 4b: the poll is bounded by a run id recorded before the dispatch (#4313)", () => {
  const step4b = stepText("4b");

  test("step 4b records the newest run id before it dispatches, and the poll takes only a newer one", () => {
    expect(rehearsalPollBounded(step4b)).toEqual({ ok: true, why: "" });
  });

  test("step 4b clears an earlier accepted-SHA marker before any exit that precedes the reader", () => {
    const lines = step4b.split("\n");
    const clear = lines.findIndex((l) => /^\s*rm -f "\$\(git rev-parse --git-path release-rehearsal-accepted\)"/.test(l));
    expect(clear).toBeGreaterThan(-1);
    for (const re of [/git commit -am/, /git push -u/, /UNMEASURED: the branch.s rehearsal differs/, /gh workflow run release-rehearsal\.yml/]) {
      const at = lines.findIndex((l) => re.test(l));
      expect(at).toBeGreaterThan(-1);
      expect(clear).toBeLessThan(at);
    }
  });

  test("the no-run UNMEASURED exit (no tag) is kept", () => {
    expect(step4b).toContain('echo "UNMEASURED: no rehearsal run for $HEAD_SHA');
  });

  test("the guard can fail: dropping the before-dispatch bound from the poll's jq is caught", () => {
    const mutant = step4b.replace(/ and \.databaseId > \$BEFORE/, "");
    expect(mutant).not.toBe(step4b);
    expect(rehearsalPollBounded(mutant).why).toBe("poll jq has no `.databaseId > $BEFORE` bound");
  });

  test("the guard can fail: an `or` in place of the `and` bound is caught", () => {
    const mutant = step4b.replace(/ and \.databaseId > \$BEFORE/, " or .databaseId > $BEFORE");
    expect(mutant).not.toBe(step4b);
    expect(rehearsalPollBounded(mutant).ok).toBe(false);
  });

  test("the guard can fail: a BEFORE with no `// 0` default is caught", () => {
    const mutant = step4b.replace("// 0'", "// empty'");
    expect(mutant).not.toBe(step4b);
    expect(rehearsalPollBounded(mutant).why).toContain("BEFORE does not read the highest databaseId");
  });

  test("the guard can fail: recording BEFORE after the dispatch is caught", () => {
    const lines = step4b.split("\n");
    const rec = lines.findIndex((l) => /^\s*BEFORE=/.test(l));
    expect(rec).toBeGreaterThan(-1);
    const moved = lines.splice(rec, 2); // the assignment and its continuation line
    const dis = lines.findIndex((l) => /gh workflow run release-rehearsal\.yml/.test(l));
    lines.splice(dis + 1, 0, ...moved);
    expect(rehearsalPollBounded(lines.join("\n")).why).toBe("BEFORE is not recorded before the dispatch");
  });
});

/**
 * #4319: step 9 resolves the review threads the worker has answered and stops on
 * one it has not, before `gh pr merge`. Returns the first reason it is not so,
 * or "" when the step holds.
 */
export function threadsBeforeMerge(step: string): string {
  const lines = step.split("\n");
  const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
  const merge = at(/^\s*gh pr merge /);
  const resolve = at(/resolveReviewThread/);
  const stop = at(/UNANSWERED thread/);
  if (merge === -1) return "no `gh pr merge`";
  if (resolve === -1) return "no resolveReviewThread mutation";
  if (stop === -1) return "no stop on an unanswered thread";
  if (resolve > merge) return "threads are resolved after the merge";
  if (stop > merge) return "the unanswered-thread stop comes after the merge";
  if (!/exit 1/.test(lines[stop])) return "the unanswered-thread line does not exit";
  // The resolve loop selects only threads the worker replied on (a comment after the first).
  const loop = lines.slice(at(/^\s*for ID in/), resolve).join("\n");
  if (!/comments\.nodes\[1:\]/.test(loop) || !/index\(\$me\)/.test(loop)) {
    return "the resolve loop is not limited to threads the worker replied on";
  }
  if (/index\(\$me\)\)?\s*\|\s*not/.test(loop)) return "the resolve loop selects unanswered threads";
  // The stop reads the complement: open threads with NO reply from the worker.
  const left = lines.slice(at(/^\s*LEFT=/), stop).join("\n");
  if (!/index\(\$me\)\) \| not/.test(left)) return "the stop does not read the threads the worker has not replied on";
  return "";
}

describe("RELEASING.md step 9: answered threads are resolved and an unanswered one stops the merge (#4319)", () => {
  const step9 = stepText("9");

  test("step 9 resolves answered threads and stops on an unanswered one before gh pr merge", () => {
    expect(threadsBeforeMerge(step9)).toBe("");
  });

  test("the merge, --match-head-commit and --after-merge are unchanged", () => {
    expect(step9).toContain('gh pr merge <N> -R hornjason/rungate "$MODE" --match-head-commit "$SHA"');
    expect(step9).toContain("bun scripts/verify-merge-ref.ts --pr <N> --by-hand");
    expect(step9).toContain("bun scripts/verify-merge-ref.ts --pr <N> --after-merge");
  });

  test("the guard can fail: moving the thread step after gh pr merge is caught", () => {
    const lines = step9.split("\n");
    const first = lines.findIndex((l) => /^\s*ME=\$\(gh api user/.test(l));
    const last = lines.findIndex((l) => /UNANSWERED thread/.test(l));
    const merge = lines.findIndex((l) => /^\s*gh pr merge /.test(l));
    expect(first).toBeGreaterThan(-1);
    expect(merge).toBeGreaterThan(last);
    const block = lines.splice(first, last - first + 1);
    const m2 = lines.findIndex((l) => /^\s*gh pr merge /.test(l));
    lines.splice(m2 + 1, 0, ...block);
    expect(threadsBeforeMerge(lines.join("\n"))).not.toBe("");
  });

  test("the guard can fail: resolving unanswered threads too is caught", () => {
    const mutant = step9.replace(/select\(\[\.comments\.nodes\[1:\]\[\]\.author\.login\] \| index\(\$me\)\) \| /, "");
    expect(mutant).not.toBe(step9);
    expect(threadsBeforeMerge(mutant)).toBe("the resolve loop is not limited to threads the worker replied on");
  });

  test("the guard can fail: flipping the resolve loop to unanswered threads is caught", () => {
    const mutant = step9.replace(/select\(\[\.comments\.nodes\[1:\]\[\]\.author\.login\] \| index\(\$me\)\)/, "select([.comments.nodes[1:][].author.login] | index($me) | not)");
    expect(mutant).not.toBe(step9);
    expect(threadsBeforeMerge(mutant)).toBe("the resolve loop selects unanswered threads");
  });

  test("the guard can fail: a stop that reads the same filter as the loop is caught", () => {
    const mutant = step9.replace(/\| index\(\$me\)\) \| not\) \| \.id' "\$T"\)/, "| index($me)) | .id' \"$T\")");
    expect(mutant).not.toBe(step9);
    expect(threadsBeforeMerge(mutant)).toBe("the stop does not read the threads the worker has not replied on");
  });

  test("the guard can fail: dropping the stop is caught", () => {
    const mutant = step9.replace(/UNANSWERED thread/, "note");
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

describe("step 4 names the third case a final's laptop census can fail: project-state currency", () => {
  const CASE = "no PR has landed since the last recorded session";
  const FILE = "test/project-state-currency.test.ts";

  function step4Text(guide: string): string {
    const lines = sequenceBlock(guide);
    const start = lines.findIndex((l) => l.startsWith("# 4. Census"));
    const end = lines.findIndex((l, i) => i > start && /^# \d+[a-z]?\./.test(l));
    return lines.slice(start, end === -1 ? lines.length : end).join("\n");
  }

  /** What is wrong with step 4's treatment of the currency case, or "" when it is named, explained, re-read and still a stop. */
  function currencyViolation(guide: string): string {
    const raw = step4Text(guide);
    const flat = raw.replace(/#\s+/g, " ").replace(/\s+/g, " ");
    if (!flat.includes(FILE) || !flat.includes(CASE)) return "step 4 does not name the project-state currency case";
    if (!/origin\/main/.test(flat) || !/historyRef/.test(flat)) return "step 4 does not say why: a laptop reads origin/main, a release run reads the tree's own history (historyRef)";
    const read = `GITHUB_WORKFLOW="${RELEASE_REHEARSAL_WORKFLOW}" bun test ${FILE}`;
    if (!raw.includes(read)) return "step 4 does not give the one-file read under the rehearsal's workflow name";
    if (!/4b's reader refuses/.test(flat)) return "step 4 does not say that step 4b's reader refuses the rehearsal if the case fails there";
    if (!/ANY OTHER red: stop and fix it before tagging/.test(flat)) return "step 4 no longer stops on any other red";
    const stale = staleSessionViolation(flat);
    if (stale) return stale;
    return "";
  }

  /** What is missing from step 4's sentence on a stale DA-owned session date (#4702), or "" when it says it reddens the rehearsal's reading, whose file it is, and what the worker posts. */
  function staleSessionViolation(flat: string): string {
    if (!/rehearsal'?s? (own )?reading (also )?fails when project-state\.json's newest session predates PRs merged since/.test(flat)) {
      return "step 4 does not say the rehearsal's reading fails when project-state.json's newest session predates PRs merged since";
    }
    if (!/project-state\.json is DA-owned/.test(flat)) return "step 4 does not say project-state.json is DA-owned, so a release worker cannot clear it";
    if (!/posts `Blocked:` on the release issue, naming the DA session entry it needs, and stops before 4b/.test(flat)) {
      return "step 4 does not tell the release worker to post `Blocked:` on the release issue, naming the DA session entry it needs, and stop before 4b";
    }
    return "";
  }

  test("step 4 names the case, says why, gives the one-file read and keeps the stop", () => {
    expect(currencyViolation(GUIDE)).toBe("");
  });

  test("the guard can fail: a step 4 with no stale-session sentence is caught", () => {
    const mutant = GUIDE.replace(/project-state\.json is DA-owned/, "project-state.json is a file");
    expect(mutant).not.toBe(GUIDE);
    expect(currencyViolation(mutant)).toBe("step 4 does not say project-state.json is DA-owned, so a release worker cannot clear it");
    const gone = GUIDE.replace(/predates PRs merged since/, "is old");
    expect(gone).not.toBe(GUIDE);
    expect(currencyViolation(gone)).toBe("step 4 does not say the rehearsal's reading fails when project-state.json's newest session predates PRs merged since");
    const noBlock = GUIDE.replace("posts `Blocked:`", "posts a note");
    expect(noBlock).not.toBe(GUIDE);
    expect(currencyViolation(noBlock)).toBe("step 4 does not tell the release worker to post `Blocked:` on the release issue, naming the DA session entry it needs, and stop before 4b");
  });

  test("the read's workflow name is the one isReleaseRun reads as the rehearsal", () => {
    expect(isReleaseRun({ GITHUB_WORKFLOW: RELEASE_REHEARSAL_WORKFLOW })).toBe(true);
    expect(isReleaseRun({})).toBe(false);
  });

  test("the guard can fail: dropping the case is caught", () => {
    const mutant = GUIDE.split(CASE).join("a case");
    expect(mutant).not.toBe(GUIDE);
    expect(currencyViolation(mutant)).toBe("step 4 does not name the project-state currency case");
  });

  test("the guard can fail: a changed workflow name in the read is caught", () => {
    const mutant = GUIDE.replace(`GITHUB_WORKFLOW="${RELEASE_REHEARSAL_WORKFLOW}"`, 'GITHUB_WORKFLOW="CI"');
    expect(mutant).not.toBe(GUIDE);
    expect(currencyViolation(mutant)).toBe("step 4 does not give the one-file read under the rehearsal's workflow name");
  });

  test("the guard can fail: a softened stop is caught", () => {
    const mutant = GUIDE.replace(/ANY OTHER red: stop and fix it before tagging/, "ANY OTHER red: note it");
    expect(mutant).not.toBe(GUIDE);
    expect(currencyViolation(mutant)).toBe("step 4 no longer stops on any other red");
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

describe("step 9 says what a final's PR does when it reads DIRTY or BEHIND, and step 5 limits the no-merge rule to before the tag (#4614)", () => {
  const flatten = (s: string) => s.replace(/^#\s?/gm, "").replace(/\s+/g, " ");

  /** What is wrong with the guide's treatment of a final merging main after its publish, or "" when it is stated, read first and bounded. */
  function mergeMainViolation(guide: string): string {
    const step5 = flatten(sequenceBlock(guide).join("\n").split(/^# 6\./m)[0]);
    if (!step5.includes("a final must never merge main before its tag")) return "step 5 does not limit the no-merge rule to before the tag";
    const raw = sequenceBlock(guide).join("\n").split(/^# 9\./m)[1]?.split(/^# 10\./m)[0] ?? "";
    const flat = flatten(raw);
    const merge = raw.indexOf("gh pr merge <N>");
    if (merge === -1 || !flatten(raw.slice(0, merge)).includes("mergeStateStatus")) return "step 9 does not read mergeStateStatus before its gh pr merge line";
    if (!/DIRTY/.test(flat)) return "step 9 does not name DIRTY";
    if (!/BEHIND/.test(flat)) return "step 9 does not name BEHIND";
    if (!raw.includes('git fetch -q origin main; git merge origin/main; git push )')) return "step 9 does not give the one-line merge of main";
    if (/strict: false/.test(guide)) return "the guide asserts strict: false, which no worker login can read";
    if (!/branches\/main\s+--jq \.protection\.required_status_checks\.contexts/.test(guide)) return "the protection paragraph does not name the read of the required contexts";
    return "";
  }

  test("the guide states it", () => {
    expect(mergeMainViolation(GUIDE)).toBe("");
  });

  test("the guard can fail: dropping 'before its tag' is caught", () => {
    const mutant = GUIDE.replace(/a final must never merge main\s+#\s+before its tag/, "a final must never merge main");
    expect(mutant).not.toBe(GUIDE);
    expect(mergeMainViolation(mutant)).toBe("step 5 does not limit the no-merge rule to before the tag");
  });

  test("the guard can fail: dropping BEHIND is caught", () => {
    const mutant = GUIDE.replace(/BEHIND/g, "STALE");
    expect(mutant).not.toBe(GUIDE);
    expect(mergeMainViolation(mutant)).toBe("step 9 does not name BEHIND");
  });

  test("the guard can fail: dropping the mergeStateStatus read is caught", () => {
    const mutant = GUIDE.split("mergeStateStatus").join("mergeable");
    expect(mutant).not.toBe(GUIDE);
    expect(mergeMainViolation(mutant)).toBe("step 9 does not read mergeStateStatus before its gh pr merge line");
  });

  test("the guard can fail: moving the mergeStateStatus read after the merge line is caught", () => {
    const at = GUIDE.search(/^# 9\./m);
    const mutant = GUIDE.slice(0, at) + GUIDE.slice(at).replace(/mergeStateStatus/g, "mergeStatus").replace("gh pr merge <N>", "gh pr merge <N> mergeStateStatus");
    expect(mutant).not.toBe(GUIDE);
    expect(mergeMainViolation(mutant)).toBe("step 9 does not read mergeStateStatus before its gh pr merge line");
  });

  test("the guard can fail: dropping DIRTY, the one-line merge or the contexts read is caught", () => {
    const dirty = GUIDE.replace(/DIRTY/g, "CONFLICTED");
    expect(dirty).not.toBe(GUIDE);
    expect(mergeMainViolation(dirty)).toBe("step 9 does not name DIRTY");
    const line = GUIDE.replace("git merge origin/main; git push )", "git push )");
    expect(line).not.toBe(GUIDE);
    expect(mergeMainViolation(line)).toBe("step 9 does not give the one-line merge of main");
    const ctx = GUIDE.replace(".protection.required_status_checks.contexts", ".protection");
    expect(ctx).not.toBe(GUIDE);
    expect(mergeMainViolation(ctx)).toBe("the protection paragraph does not name the read of the required contexts");
  });

  test("the guard can fail: bringing back strict: false is caught", () => {
    const mutant = GUIDE.replace("Read the required set, never recall it:", "Required on main is `test` and `ai-review`, `strict: false`. Read the required set, never recall it:");
    expect(mutant).not.toBe(GUIDE);
    expect(mergeMainViolation(mutant)).toBe("the guide asserts strict: false, which no worker login can read");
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
