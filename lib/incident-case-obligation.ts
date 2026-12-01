/**
 * Every new incident adds a case — the revert half, read off a branch (#3127).
 *
 * `.claude/rules/incident-cases.md` says the pull request that reverts or
 * fixes forward an incident adds its row to `evals/incident-cases/cases.json`.
 * This reads the half git can see. The test that runs it over the branch
 * under review is `test/incident-case-obligation.test.ts`, so a pull request
 * whose commits revert a merged pull request is red until its row is there.
 *
 * ## The population
 *
 * The branch's own commits: `git log --no-merges <base>..HEAD`. On a pull
 * request in CI, HEAD is GitHub's merge of the branch into `main` and the
 * base is `origin/main`, so this is the branch's commits and nothing else. On
 * `main` itself the range is empty, so this can never turn `main` red after
 * the fact. The obligation lands on the pull request that does the revert.
 *
 * ## The detector — `classifyRevert`, not a second one
 *
 * Whether a commit reverts something that LANDED is `classifyRevert` in
 * `lib/revert-rate.ts`, the same binding the revert rate counts with: git's
 * `This reverts commit <sha>.` lines, kept only when the sha is an ancestor
 * of the base. A branch reverting its own work names a sha that never landed,
 * and owes nothing. Which pull request landed a sha is that commit's squash
 * suffix, and which reverts owe a row is `unrecordedReverts`; both live in
 * `lib/incident-cases.ts`.
 *
 * ## What this does NOT read
 *
 * - **A fix-forward.** It leaves no mark in git. A person decides that a pull
 *   request fixed a defect another one introduced, and the rule asks them to
 *   add the row.
 * - **A `Revert "…"` subject with git's line removed.** No sha means no landed
 *   commit to name. This undercounts, and `test/incident-case-obligation.test.ts`
 *   asserts it as a case rather than leaving it described here.
 *
 * ## UNMEASURED, by name
 *
 * Not a repository; a shallow clone, where a landed commit past the cut reads
 * as unlanded and its revert would owe nothing; a base git cannot resolve; a
 * log or an ancestry git could not answer. A case set that does not read is
 * REFUSED, never treated as holding no rows.
 */
import { readIncidentCases, unrecordedReverts, type LandedRevert } from "./incident-cases";
import { BRANCH_FORMAT, classifyRevert, runGit, type GitRunner } from "./revert-rate";

/** What the branch is compared against, unless the caller names another ref. */
export const DEFAULT_BASE = "origin/main";

export type IncidentCaseObligation =
  | { reading: "UNMEASURED"; why: string }
  | { reading: "REFUSED"; problems: string[] }
  | {
      reading: "READ";
      base: string;
      /** How many of the branch's own commits were read, merges excluded. */
      commits: number;
      /** The commits among them that revert something on the base. */
      reverts: LandedRevert[];
      /** One line per reverted pull request with no revert row; empty when every one has its row. */
      missing: string[];
    };

const unmeasured = (why: string): IncidentCaseObligation => ({ reading: "UNMEASURED", why });

/** Read whether every merged pull request this branch reverts has its row. Never throws on a git failure. */
export function readIncidentCaseObligation(
  root: string,
  base: string = DEFAULT_BASE,
  git: GitRunner = runGit,
): IncidentCaseObligation {
  const shallow = git(root, ["rev-parse", "--is-shallow-repository"]);
  if (shallow.status !== 0) return unmeasured(`${root} is not a git repository git could read (${shallow.err})`);
  if (shallow.out.trim() === "true") {
    return unmeasured(
      "the clone is shallow: a commit on the base past the cut reads as never landed, so a revert of it would owe nothing",
    );
  }
  const resolved = git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (resolved.status !== 0) {
    return unmeasured(`the base ${base} could not be resolved (${resolved.err || "no such ref"}), so no commit was compared against it`);
  }

  const set = readIncidentCases(root);
  if (set.reading === "REFUSED") return { reading: "REFUSED", problems: set.problems };

  const log = git(root, ["log", "--no-merges", `--format=${BRANCH_FORMAT}`, `${base}..HEAD`, "--"]);
  if (log.status !== 0) return unmeasured(`git log ${base}..HEAD failed (${log.err})`);
  const records = log.out
    .split("\x1e")
    .map(r => r.replace(/^\n/, ""))
    .filter(r => r.trim() !== "");

  // classifyRevert asks one sha at a time and takes a boolean, so a git
  // failure is held here and turns the whole reading UNMEASURED afterwards.
  // Answering "not landed" instead would excuse the revert.
  let failure: string | null = null;
  const known = new Map<string, boolean>();
  const landed = (sha: string): boolean => {
    const seen = known.get(sha);
    if (seen !== undefined) return seen;
    let answer = false;
    // A sha this full clone does not hold is not on the base.
    if (git(root, ["cat-file", "-e", `${sha}^{commit}`]).status === 0) {
      const a = git(root, ["merge-base", "--is-ancestor", sha, base]);
      if (a.status === 0) answer = true;
      else if (a.status !== 1) failure ??= `git merge-base --is-ancestor ${sha} ${base} exited ${a.status} (${a.err})`;
    }
    known.set(sha, answer);
    return answer;
  };

  const reverts: LandedRevert[] = [];
  for (const record of records) {
    const [sha = "", message = ""] = record.split("\x1f");
    const [subject = "", ...rest] = message.split("\n");
    const verdict = classifyRevert(subject, rest.join("\n"), landed);
    if (failure !== null) return unmeasured(failure);
    if (verdict.kind !== "revert" || verdict.reverts.length === 0) continue;
    const targets: LandedRevert["reverts"] = [];
    for (const t of verdict.reverts) {
      const s = git(root, ["log", "-1", "--format=%s", t, "--"]);
      if (s.status !== 0) return unmeasured(`the subject of ${t} could not be read (${s.err})`);
      targets.push({ sha: t, subject: s.out.trim() });
    }
    reverts.push({ sha, subject, reverts: targets });
  }

  return { reading: "READ", base, commits: records.length, reverts, missing: unrecordedReverts(reverts, set.rows) };
}
