/**
 * ADR-048 row 2 (#4050, SC-2851): PROTECT-1 is a declared `merge-base` case. It
 * reads the repository's branch protection from the GitHub API, and the GitHub
 * API is outside the tree, so on a pull request the case runs only under
 * SC-2850's rule: a FAIL read at this head is read again against the merge
 * base's tree in the same job, with the SAME protection facts, and the pull
 * request fails only when the merge base reads PASS (this diff changed the
 * push-CI side of the verdict). A FAIL at both is the repository's setting and
 * not this diff's: it is printed `INHERITED: short on main too` and does not
 * fail the case. A merge-base reading that cannot be taken fails the case as
 * before.
 *
 * Only a pull_request run has a merge base (`mergeBaseReadApplies`); a push, a
 * release run or a local run keeps the first verdict. A push to main IS the
 * reading on main that SC-2851 names: it runs the case unchanged and fails on
 * FAIL, so a refusal the pull request inherited is still red where main is read.
 *
 * Accepted resolution, the same as SC-2850's "short at both": the two readings
 * are compared on the verdict, not on which branch of the classification made
 * it. A diff that adds a second reason to a FAIL main already has is inherited;
 * the merge-base reason is printed in the INHERITED line so it stays visible.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readMergeSerialisation,
  readPushCi,
  unmeasuredPushCi,
  type ProtectionFacts,
  type ProtectionReading,
} from "./branch-protection";
import { mergeBaseReadApplies } from "./live-board-items";
import { checkoutMergeBase, removeMergeBase, type GitRun } from "./stage-ladder";

/** What the merge base read: `unread` learned nothing about main. */
export type ProtectBaseReading = { read: "PASS" | "FAIL"; reason: string } | { read: "unread"; why: string };

export type ProtectOneDecision =
  | { kind: "inherited"; line: string }
  | { kind: "own"; note: string };

/**
 * Pure: given that this head reads FAIL, whose is the refusal? Inherited only
 * when the merge base was measured and reads FAIL as well.
 */
export function decideProtectOne(base: string, atBase: ProtectBaseReading): ProtectOneDecision {
  if (atBase.read === "FAIL") {
    return {
      kind: "inherited",
      line:
        `INHERITED: short on main too — PROTECT-1 reads FAIL at this head and at the merge base ${base.slice(0, 8)}; ` +
        `the repository's protection and main's own push-CI make it, not this diff (ADR-048, SC-2851). ` +
        `Merge-base reading: ${atBase.reason}`,
    };
  }
  if (atBase.read === "PASS") {
    return { kind: "own", note: `(the merge base ${base.slice(0, 8)} reads PROTECT-1 PASS, so this diff made it FAIL)` };
  }
  return { kind: "own", note: `(the merge base could not be read, so the refusal stands: ${atBase.why})` };
}

const realGit =
  (cwd: string): GitRun =>
  (args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    return { status: r.status, stdout: r.stdout ?? "" };
  };

/** Read PROTECT-1 again against the merge base's workflows, with this head's protection facts. */
export function readProtectOneAtMergeBase(root: string, facts: ProtectionFacts, git: GitRun = realGit(root)): { base: string; atBase: ProtectBaseReading } {
  const mb = git(["merge-base", "origin/main", "HEAD"]);
  const base = mb.stdout.trim();
  if (mb.status !== 0 || base === "") return { base: "(none)", atBase: { read: "unread", why: "no merge base with origin/main" } };
  const dir = join(mkdtempSync(join(tmpdir(), "protect1-base-")), "tree");
  try {
    const co = checkoutMergeBase(git, base, dir);
    if (!co.ok) return { base, atBase: { read: "unread", why: co.why } };
    const pushCi = facts.branch
      ? readPushCi(dir, facts.contexts, facts.branch)
      : unmeasuredPushCi("the default branch is unknown, so no trigger could be matched against it");
    const reading: ProtectionReading = readMergeSerialisation(facts, pushCi);
    if (reading.verdict === "UNMEASURED") return { base, atBase: { read: "unread", why: reading.reason } };
    return { base, atBase: { read: reading.verdict, reason: reading.reason } };
  } finally {
    removeMergeBase(git, dir);
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}

/**
 * Whether PROTECT-1's refusal at this head is the diff's. `null` when the rule
 * does not apply (not a pull_request run), so the caller keeps the first verdict.
 */
export function protectOneMergeBaseDecision(
  root: string,
  facts: ProtectionFacts,
  env: Record<string, string | undefined> = process.env,
  git?: GitRun,
): ProtectOneDecision | null {
  if (!mergeBaseReadApplies(env)) return null;
  const { base, atBase } = readProtectOneAtMergeBase(root, facts, git);
  return decideProtectOne(base, atBase);
}
