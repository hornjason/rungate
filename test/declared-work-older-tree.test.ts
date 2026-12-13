/**
 * #4167: `declared-work` read against a tree OLDER than origin/main.
 *
 * A release final's worktree is the last candidate's tag, so a criterion main
 * ticked during the soak is still `- [ ]` in the tree while its carrier issue
 * is already closed. The unticked half comes from the tree and the open issues
 * from the live tracker, so the reading said "names no open issue" for work
 * main shows as done (the 0.8.60 final, #3976).
 *
 * Each case runs a planted tree and a stubbed git runner standing in for
 * origin/main, and asserts on the criterion lists, not on a count alone.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { criteriaTickedOnMain, readDeclaredWork } from "../scripts/board-snapshot";
import {
  READINGS,
  declaredWorkUnaccounted,
  formatReading,
  readSnapshotText,
  takeReading,
  type BoardSnapshot,
} from "../scripts/board-conformance";
import type { GitRun, GitRunner } from "../lib/spec-source";

const ROWS = [
  { path: "specs/A.md", state: "UNPLANNED" as const, board: { scope: "active", settings: { prefix: "A" }, problems: [] } },
];
const TREE = "- [ ] SC-9101: ticked on main since\n- [ ] SC-9102: unticked everywhere\n- [x] SC-9103: done\n";
const MAIN_TICKED = "- [x] SC-9101: ticked on main since\n- [ ] SC-9102: unticked everywhere\n- [x] SC-9103: done\n";

const run = (ok: boolean, stdout = ""): GitRun => ({ ok, stdout, stderr: ok ? "" : "fatal: invalid object name 'origin/main'", code: ok ? 0 : 128 });
const mainShows = (text: string, base: string = TREE): GitRunner => args =>
  args[0] === "merge-base" ? run(true, "basesha\n")
  : args[0] === "show" && args[1] === "origin/main:specs/A.md" ? run(true, text)
  : args[0] === "show" && args[1] === "basesha:specs/A.md" ? run(true, base)
  : run(false);
const mainUnreadable: GitRunner = () => run(false);

const withTree = <T>(fn: (dir: string) => T): T => {
  const dir = mkdtempSync(join(tmpdir(), "declared-work-older-"));
  try {
    mkdirSync(join(dir, "specs"), { recursive: true });
    writeFileSync(join(dir, "specs/A.md"), TREE);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const board = (dir: string, git: GitRunner): BoardSnapshot =>
  ({
    ...readDeclaredWork(dir, ROWS, new Map(), criteriaTickedOnMain(ROWS, git)),
    repoIssues: [],
    specPlacements: [],
  }) as unknown as BoardSnapshot;
const declaredWork = READINGS.find(r => r.name === "declared-work")!;

describe("#4167: declared-work on a tree older than origin/main", () => {
  test("the 0.8.60 shape: unticked in the tree, ticked on main, no open issue names it — not owed, and named", () => {
    withTree(dir => {
      const b = board(dir, mainShows(MAIN_TICKED));
      expect(declaredWorkUnaccounted(b).map(w => w.id)).toEqual(["SC-9102"]);
      const reading = takeReading(declaredWork, b);
      expect(reading.later).toEqual(["SC-9101 (specs/A.md) — ticked on main after this tree"]);
      expect(reading.offenders).toEqual(["SC-9102 (specs/A.md) names no open issue"]);
      expect(reading.target).toBe(1);
      expect(formatReading(reading)).toContain("ticked on main after this tree (1): SC-9101");
    });
  });

  test("unticked on both the tree and origin/main, with no open issue: still names no open issue", () => {
    withTree(dir => {
      const b = board(dir, mainShows(TREE));
      expect(declaredWorkUnaccounted(b).map(w => w.id)).toEqual(["SC-9101", "SC-9102"]);
      expect(takeReading(declaredWork, b).later).toEqual([]);
    });
  });

  test("origin/main unreadable: nothing is excused and every unticked criterion is owed", () => {
    withTree(dir => {
      expect(criteriaTickedOnMain(ROWS, mainUnreadable).size).toBe(0);
      const b = board(dir, mainUnreadable);
      expect(declaredWorkUnaccounted(b).map(w => w.id)).toEqual(["SC-9101", "SC-9102"]);
    });
  });

  test("a spec main ticked is read per path: another spec's copy excuses nothing here", () => {
    withTree(dir => {
      const b = board(dir, args => (args[0] === "merge-base" ? run(true, "basesha") : args[1] === "origin/main:specs/B.md" || args[1] === "basesha:specs/B.md" || args[1] === "basesha:specs/A.md" ? run(true, args[1] === "basesha:specs/A.md" ? TREE : MAIN_TICKED) : run(false)));
      expect(declaredWorkUnaccounted(b).map(w => w.id)).toEqual(["SC-9101", "SC-9102"]);
    });
  });
});

describe("#4167: a branch that REOPENS a criterion main ticked is newer than main, not older", () => {
  test("ticked at the merge-base and on main, unticked in the tree, no open issue: still owed", () => {
    withTree(dir => {
      const b = board(dir, mainShows(MAIN_TICKED, MAIN_TICKED));
      expect(criteriaTickedOnMain(ROWS, mainShows(MAIN_TICKED, MAIN_TICKED)).size).toBe(0);
      expect(declaredWorkUnaccounted(b).map(w => w.id)).toEqual(["SC-9101", "SC-9102"]);
      expect(takeReading(declaredWork, b).later).toEqual([]);
    });
  });

  test("no merge-base: nothing is excused", () => {
    withTree(() => {
      const g: GitRunner = args => (args[0] === "merge-base" ? run(false) : mainShows(MAIN_TICKED)(args));
      expect(criteriaTickedOnMain(ROWS, g).size).toBe(0);
    });
  });
});

describe("#4167: the mark survives the snapshot file", () => {
  test("a snapshot saved and read back still excuses the criterion main ticked", () => {
    withTree(dir => {
      const saved = JSON.stringify({ ...board(dir, mainShows(MAIN_TICKED)), issues: [], criteria: [], phases: [] });
      const read = readSnapshotText(saved);
      expect(read.why).toBeNull();
      expect(declaredWorkUnaccounted(read.board!).map(w => w.id)).toEqual(["SC-9102"]);
    });
  });
});
