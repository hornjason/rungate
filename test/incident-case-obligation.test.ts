/**
 * Covers CRC-M3 (CODE-REVIEW-CONVERGENCE-SPEC.md), #3354.
 *
 * #3127: a branch that reverts a merged pull request adds that incident's row
 * to `evals/incident-cases/cases.json`.
 *
 * `.claude/rules/incident-cases.md` has said so since #3120, in prose. This
 * file executes the revert half of it. A revert is the half git can see: git
 * writes `This reverts commit <sha>.` into every revert it makes, and a sha
 * that is on `origin/main` was put there by a pull request whose number ends
 * its squash subject. A fix-forward leaves no such mark, so it stays a
 * person's call and is not read here.
 *
 * Every case runs against a real repository under `mkdtemp`, built with real
 * `git revert`, never against a hand-written commit list: what is under test
 * is which commits git's own output makes owe a row.
 *
 * The last block runs the same reader over THIS branch. That is the check: a
 * pull request whose commits revert a merged pull request goes red here until
 * its row is in the set.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { INCIDENT_CASES_PATH, landedBy, squashSuffix, unrecordedReverts, type IncidentCase } from "../lib/incident-cases";
import { readIncidentCaseObligation } from "../lib/incident-case-obligation";
import { runGit, type GitRunner } from "../lib/revert-rate";

const ROOT = join(import.meta.dir, "..");
const CASE_TIMEOUT = 60_000;

// ── Fixture repositories ─────────────────────────────────────────

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `rungate-incident-obligation-${label}-`));
  scratch.push(dir);
  return dir;
}

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

/** Throws on failure: a half-built fixture makes every assertion measure the fixture. */
function git(cwd: string, args: string[]): string {
  const r = spawnSync(
    "git",
    ["-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", "-C", cwd, ...args],
    { encoding: "utf-8", env: GIT_ENV },
  );
  if (r.status !== 0) {
    throw new Error(`fixture git ${args.join(" ")} exited ${r.status}: ${(r.stderr ?? "").trim() || "(no stderr)"}`);
  }
  return (r.stdout ?? "").trim();
}

let fileSeq = 0;
/** One commit that adds a file. Returns its sha. */
function commit(dir: string, message: string): string {
  writeFileSync(join(dir, `f${fileSeq++}.txt`), `${fileSeq}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

/** `git revert` of one commit, with git's own message. Returns the revert's sha. */
function revert(dir: string, sha: string): string {
  git(dir, ["revert", "--no-edit", sha]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function writeSet(dir: string, cases: Partial<IncidentCase>[]): void {
  mkdirSync(join(dir, "evals", "incident-cases"), { recursive: true });
  writeFileSync(join(dir, INCIDENT_CASES_PATH), JSON.stringify({ cases }, null, 2));
}

const revertRow = (causedBy: number, over: Partial<IncidentCase> = {}): IncidentCase => ({
  causedBy,
  incident: "the sweep read an empty list as a clean tree",
  where: ["lib/sweep.ts"],
  fixedBy: 40,
  fixKind: "revert",
  confirmedBy: null,
  ...over,
});

/**
 * A repository whose `main` holds one squash-merged pull request, #12, with
 * `origin/main` pointing at it, and a branch `work` cut from there. The case
 * set is committed on `main` empty, so every fixture starts with no row.
 */
function repoWithMergedPr(label: string): { dir: string; merged: string } {
  const dir = scratchDir(label);
  git(dir, ["init", "-q", "-b", "main"]);
  writeSet(dir, []);
  commit(dir, "Seed the case set (#1)");
  const merged = commit(dir, "The sweep reads the list it was given (#12)");
  git(dir, ["update-ref", "refs/remotes/origin/main", "main"]);
  git(dir, ["checkout", "-q", "-b", "work"]);
  return { dir, merged };
}

function read(dir: string, runner?: GitRunner) {
  return readIncidentCaseObligation(dir, "origin/main", runner);
}

// ── The decider ──────────────────────────────────────────────────

describe("#3127 the squash suffix names the pull request that landed a commit", () => {
  test("IO-1: the last ` (#N)` ending a subject is the pull request, and nothing else is", () => {
    expect(squashSuffix("The sweep reads the list (#12)")).toBe(12);
    // A branch commit's issue number, then GitHub's suffix: the suffix is last.
    expect(squashSuffix("revertOf reads only the suffix (#3222) (#3223)")).toBe(3223);
    expect(squashSuffix("fix(#1103): a scope names an issue")).toBeNull();
    expect(squashSuffix("A mid-title (#12) is part of the title")).toBeNull();
    expect(squashSuffix("Initial commit")).toBeNull();
  });

  test("IO-1b: a GitHub merge commit names its pull request in its subject, and a squash commit in its suffix", () => {
    expect(landedBy("Merge pull request #20 from owner/feature")).toBe(20);
    expect(landedBy("The sweep reads the list (#12)")).toBe(12);
    expect(landedBy("Merge branch 'main' into feature")).toBeNull();
  });
});

describe("#3127 which reverts owe a row", () => {
  const reverting = (target: string, revert = false) => ({
    sha: "a".repeat(40),
    subject: `Revert "${target}"`,
    reverts: [{ sha: "b".repeat(40), subject: target, revert }],
  });

  test("IO-2: a revert of merged pull request 12 with no revert row for 12 is named, with the row to add", () => {
    const missing = unrecordedReverts([reverting("The sweep reads the list (#12)")], []);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain("#12");
    expect(missing[0]).toContain("aaaaaaa");
    expect(missing[0]).toContain(INCIDENT_CASES_PATH);
    expect(missing[0]).toContain('"causedBy": 12');
    expect(missing[0]).toContain('"fixKind": "revert"');
  });

  test("IO-3: a revert row for 12 settles it, and a row for another cause or another kind does not", () => {
    const r = [reverting("The sweep reads the list (#12)")];
    expect(unrecordedReverts(r, [revertRow(12)])).toEqual([]);
    expect(unrecordedReverts(r, [revertRow(13)])).toHaveLength(1);
    expect(unrecordedReverts(r, [revertRow(12, { fixKind: "fix-forward" })])).toHaveLength(1);
  });

  test("IO-4: a commit no pull request landed is not a case, so reverting it owes nothing", () => {
    expect(unrecordedReverts([reverting("Initial commit")], [])).toEqual([]);
  });

  test("IO-5: reapplying a reverted change undoes a revert, not a defect, so it owes nothing", () => {
    expect(unrecordedReverts([reverting('Revert "The sweep reads the list (#12)" (#15)', true)], [])).toEqual([]);
    // The flag decides here; the reader sets it from the title (IO-17, IO-21).
    expect(unrecordedReverts([reverting("Back out the sweep (#15)", true)], [])).toEqual([]);
    expect(unrecordedReverts([reverting("Back out the sweep (#15)")], [])).toHaveLength(1);
  });

  test("IO-6: one commit reverting two merged pull requests owes a row for each", () => {
    const both = {
      sha: "c".repeat(40),
      subject: "Back out the sweep and the cache",
      reverts: [
        { sha: "d".repeat(40), subject: "The sweep reads the list (#12)", revert: false },
        { sha: "e".repeat(40), subject: "The cache keys on the head (#14)", revert: false },
      ],
    };
    const missing = unrecordedReverts([both], [revertRow(12)]);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain("#14");
  });
});

// ── The reader, over real repositories ───────────────────────────

describe("#3127 a branch that reverts a merged pull request adds its row", () => {
  test("IO-7: `git revert` of merged #12 on the branch, set untouched → READ, #12 missing", () => {
    const { dir, merged } = repoWithMergedPr("missing");
    const rev = revert(dir, merged);

    const r = read(dir);
    expect(r.reading).toBe("READ");
    if (r.reading !== "READ") return;
    expect(r.commits).toBe(1);
    expect(r.reverts.map(x => x.sha)).toEqual([rev]);
    expect(r.missing).toHaveLength(1);
    expect(r.missing[0]).toContain("#12");
    expect(r.missing[0]).toContain(rev.slice(0, 7));
  }, CASE_TIMEOUT);

  test("IO-8: the same branch with the revert row for #12 committed → READ, nothing missing", () => {
    const { dir, merged } = repoWithMergedPr("recorded");
    revert(dir, merged);
    writeSet(dir, [revertRow(12)]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "Add the incident row for #12"]);

    const r = read(dir);
    expect(r.reading).toBe("READ");
    if (r.reading !== "READ") return;
    expect(r.reverts).toHaveLength(1);
    expect(r.missing).toEqual([]);
  }, CASE_TIMEOUT);

  test("IO-9: a revert whose subject was rewritten still owes the row — git's line names what it undid", () => {
    const { dir, merged } = repoWithMergedPr("reworded");
    revert(dir, merged);
    git(dir, ["commit", "-q", "--amend", "-m", `Back out the sweep change\n\nThis reverts commit ${merged}.`]);

    const r = read(dir);
    expect(r.reading).toBe("READ");
    if (r.reading !== "READ") return;
    expect(r.missing).toHaveLength(1);
    expect(r.missing[0]).toContain("#12");
  }, CASE_TIMEOUT);

  test("IO-10: a branch reverting its OWN commit owes nothing, even when that commit's subject ends in an issue number", () => {
    const { dir } = repoWithMergedPr("own-wip");
    const wip = commit(dir, "Try the sweep another way (#3127)");
    revert(dir, wip);

    const r = read(dir);
    expect(r.reading).toBe("READ");
    if (r.reading !== "READ") return;
    // Both commits were read, and the revert of the unlanded one owes no row.
    expect(r.commits).toBe(2);
    expect(r.reverts).toEqual([]);
    expect(r.missing).toEqual([]);
  }, CASE_TIMEOUT);

  test("IO-11: a `Revert \"…\"` subject with git's line removed is NOT read — the undercount, asserted rather than described", () => {
    const { dir, merged } = repoWithMergedPr("no-line");
    revert(dir, merged);
    git(dir, ["commit", "-q", "--amend", "-m", 'Revert "The sweep reads the list it was given (#12)"']);

    const r = read(dir);
    expect(r.reading).toBe("READ");
    if (r.reading !== "READ") return;
    // The commit was read and judged, not missed.
    expect(r.commits).toBe(1);
    expect(r.reverts).toEqual([]);
    expect(r.missing).toEqual([]);
  }, CASE_TIMEOUT);

  test("IO-12: no base to compare against is UNMEASURED, naming the base", () => {
    const { dir, merged } = repoWithMergedPr("no-base");
    revert(dir, merged);
    git(dir, ["update-ref", "-d", "refs/remotes/origin/main"]);

    const r = read(dir);
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading !== "UNMEASURED") return;
    expect(r.why).toContain("origin/main");
  }, CASE_TIMEOUT);

  test("IO-13: a shallow clone is UNMEASURED — a landed commit past the cut would read as unlanded", () => {
    const { dir: source } = repoWithMergedPr("shallow-src");
    const dir = scratchDir("shallow");
    git(dir, ["clone", "-q", "--depth", "1", "--branch", "main", `file://${source}`, "."]);

    const r = read(dir);
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading !== "UNMEASURED") return;
    expect(r.why).toContain("shallow");
  }, CASE_TIMEOUT);

  test("IO-14: an ancestry git could not answer is UNMEASURED, never 'not landed'", () => {
    const { dir, merged } = repoWithMergedPr("ancestry");
    revert(dir, merged);
    const failAncestry: GitRunner = (root, args) =>
      args.includes("--is-ancestor") ? { status: 128, out: "", err: "fatal: simulated" } : runGit(root, args);

    const r = read(dir, failAncestry);
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading !== "UNMEASURED") return;
    expect(r.why).toContain("simulated");
  }, CASE_TIMEOUT);

  test("IO-17: reverting a landed revert owes nothing when its title is git's `Revert \"…\"` form", () => {
    const { dir, merged } = repoWithMergedPr("landed-revert");
    git(dir, ["checkout", "-q", "main"]);
    revert(dir, merged);
    git(dir, [
      "commit", "-q", "--amend", "-m",
      `Revert "The sweep reads the list it was given (#12)" (#15)\n\nThis reverts commit ${merged}.`,
    ]);
    const backout = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "main"]);
    git(dir, ["checkout", "-q", "-B", "work"]);
    revert(dir, backout);

    const r = read(dir);
    expect(r.reading).toBe("READ");
    if (r.reading !== "READ") return;
    expect(r.reverts).toHaveLength(1);
    expect(r.reverts[0]!.reverts[0]!.revert).toBe(true);
    expect(r.missing).toEqual([]);
  }, CASE_TIMEOUT);

  test("IO-21: a landed commit titled in prose owes a row when reverted, though its body carries git's line — a squash body pastes every branch commit", () => {
    // This repository squashes with COMMIT_MESSAGES: a pull request whose
    // branch ran `git revert` of an older landed commit, then did its own
    // work, lands with that commit's `This reverts commit` line in its body.
    // Reverting it undoes #30's work, so #30 owes the row (#3238 round 1).
    const { dir, merged } = repoWithMergedPr("pasted-line");
    git(dir, ["checkout", "-q", "main"]);
    const feature = commit(
      dir,
      `Rework the sweep (#30)\n\n* Revert "The sweep reads the list it was given (#12)"\n\nThis reverts commit ${merged}.\n\n* The sweep reads the list twice`,
    );
    git(dir, ["update-ref", "refs/remotes/origin/main", "main"]);
    git(dir, ["checkout", "-q", "-B", "work"]);
    revert(dir, feature);

    const r = read(dir);
    expect(r.reading).toBe("READ");
    if (r.reading !== "READ") return;
    expect(r.reverts).toHaveLength(1);
    expect(r.reverts[0]!.reverts[0]!.revert).toBe(false);
    expect(r.missing).toHaveLength(1);
    expect(r.missing[0]).toContain("#30");
  }, CASE_TIMEOUT);

  test("IO-18: a revert the same branch reverts again owes nothing — the branch undoes nothing", () => {
    const { dir, merged } = repoWithMergedPr("undone");
    const first = revert(dir, merged);
    revert(dir, first);

    const r = read(dir);
    expect(r.reading).toBe("READ");
    if (r.reading !== "READ") return;
    expect(r.commits).toBe(2);
    expect(r.missing).toEqual([]);
  }, CASE_TIMEOUT);

  test("IO-22: a revert chain on the branch owes the row when its length is odd — the branch as a whole undoes #12 — and nothing when it is even", () => {
    // R1 reverts landed #12, R2 reverts R1, R3 reverts R2: #12 is undone
    // again, so R1 is live (#3238 rounds 2 and 3).
    const odd = repoWithMergedPr("chain-odd");
    const r1 = revert(odd.dir, odd.merged);
    revert(odd.dir, revert(odd.dir, r1));
    const three = read(odd.dir);
    expect(three.reading).toBe("READ");
    if (three.reading !== "READ") return;
    expect(three.commits).toBe(3);
    expect(three.reverts.map(r => r.sha)).toEqual([r1]);
    expect(three.missing).toHaveLength(1);
    expect(three.missing[0]).toContain("#12");

    // A fourth reapplies #12, and the branch undoes nothing.
    const even = repoWithMergedPr("chain-even");
    let tip = revert(even.dir, even.merged);
    for (let i = 0; i < 3; i++) tip = revert(even.dir, tip);
    const four = read(even.dir);
    expect(four.reading).toBe("READ");
    if (four.reading !== "READ") return;
    expect(four.commits).toBe(4);
    expect(four.missing).toEqual([]);
  }, CASE_TIMEOUT);

  test("IO-19: `git revert -m 1` of a GitHub merge commit owes the row for the pull request it merged", () => {
    const { dir } = repoWithMergedPr("merge-commit");
    git(dir, ["checkout", "-q", "main"]);
    git(dir, ["checkout", "-q", "-b", "feature"]);
    commit(dir, "The cache keys on the head");
    git(dir, ["checkout", "-q", "main"]);
    git(dir, ["merge", "-q", "--no-ff", "-m", "Merge pull request #20 from owner/feature", "feature"]);
    const merge = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "main"]);
    git(dir, ["checkout", "-q", "-B", "work"]);
    git(dir, ["revert", "--no-edit", "-m", "1", merge]);

    const r = read(dir);
    expect(r.reading).toBe("READ");
    if (r.reading !== "READ") return;
    expect(r.missing).toHaveLength(1);
    expect(r.missing[0]).toContain("#20");
  }, CASE_TIMEOUT);

  test("IO-20: git failing to say whether it holds a sha is UNMEASURED, never 'not landed'", () => {
    const { dir, merged } = repoWithMergedPr("held");
    revert(dir, merged);
    const failHeld: GitRunner = (root, args) =>
      args.includes(`${merged}^{commit}`) ? { status: -1, out: "", err: "spawn timed out (simulated)" } : runGit(root, args);

    const r = read(dir, failHeld);
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading !== "UNMEASURED") return;
    expect(r.why).toContain("simulated");
  }, CASE_TIMEOUT);

  test("IO-15: an unreadable case set is REFUSED, not read as holding no rows", () => {
    const { dir, merged } = repoWithMergedPr("refused");
    revert(dir, merged);
    writeFileSync(join(dir, INCIDENT_CASES_PATH), "{ not json");

    const r = read(dir);
    expect(r.reading).toBe("REFUSED");
  }, CASE_TIMEOUT);
});

// ── The check, over this branch ──────────────────────────────────

describe("CRC-M3: every new revert adds a case — this branch: every merged pull request it reverts has its incident row", () => {
  test("IO-16: the commits on this branch that revert a merged pull request each have a revert row in the case set", () => {
    const r = readIncidentCaseObligation(ROOT);
    // In this repository an unreadable base is a fault, not a setup: CI
    // fetches origin/main before the suite runs (.github/workflows/ci.yml).
    // A reading that never compared against it would pass every revert.
    if (r.reading !== "READ") throw new Error(`the obligation was not read: ${JSON.stringify(r)}`);
    expect(r.base).toBe("origin/main");
    expect(r.missing, r.missing.join("\n")).toEqual([]);
  }, CASE_TIMEOUT);

  test("IO-23: the control — the same check goes red on a branch that reverts a merged pull request and adds no row, and green once the row is added", () => {
    const { dir, merged } = repoWithMergedPr("crc-m3-control");
    revert(dir, merged);
    const red = read(dir);
    expect(red.reading).toBe("READ");
    if (red.reading !== "READ") return;
    expect(red.missing).toHaveLength(1);
    expect(red.missing[0]).toContain("#12");

    writeSet(dir, [revertRow(12)]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "Add the incident row for #12"]);
    const green = read(dir);
    expect(green.reading).toBe("READ");
    if (green.reading !== "READ") return;
    expect(green.missing).toEqual([]);
  }, CASE_TIMEOUT);
});
