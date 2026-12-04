/**
 * ADR-042 Decision 4 (#3664): the diff decides whether a pull request's `test`
 * runs the live-board done items. Its own file, so the criterion it proves is
 * ticked from a run of seconds: `test/stage-ladder.test.ts` runs the live plan
 * and takes longer than `sync-sc-status` allows a file.
 *
 * Covers SC-2839 (SPEC-TO-BOARD-PIPELINE-SPEC.md).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, relative } from "path";
import { spawnSync } from "child_process";
import {
  BOARD_PIPELINE_FILES,
  BOARD_PIPELINE_PREFIXES,
  liveBoardDecision,
  liveVerifyChanged,
  readLiveBoardDiff,
  touchesBoardPipeline,
  type DiffReading,
  type GitRun,
} from "../lib/stage-ladder.ts";

const ROOT = join(import.meta.dir, "..");

describe("SPEC-TO-BOARD-PIPELINE-SPEC.md: the diff decides whether the live-board done items run", () => {

  /**
   * Covers SC-2839 (SPEC-TO-BOARD-PIPELINE-SPEC.md), ADR-042 Decision 4, #3664.
   *
   * A pull request whose diff touches none of the board-pipeline paths runs
   * none of the live-board done items, and prints which diff it read; one whose
   * diff cannot be read runs them. Each side is driven through the real
   * decider, `readLiveBoardDiff`, over a real git repository for the diff,
   * so each side can be seen to fail. The execution hook is in stage-ladder.test.ts.
   */
  const reading = (files: string[], planVerifyChanged = false): DiffReading => ({
    read: true,
    range: "origin/main...HEAD",
    base: "0123456789abcdef",
    files,
    planVerifyChanged,
  });

  test("SC-2839: a diff touching no board-pipeline path skips the live items, and the output names the diff it read", () => {
    const d = liveBoardDecision(reading(["docs/guides/X.md", "lib/other.ts", "test/other.test.ts", "project-state.json"]));
    expect(d.run, "a pull request that touches no board path still ran the live-board items").toBe(false);
    expect(d.why).toContain("SKIPPED");
    expect(d.why, "the line must name the range, the base and how many files").toContain("origin/main...HEAD at 01234567, 4 file(s)");
  });

  test("SC-2839: a diff touching any board-pipeline path runs the live items, and says which path", () => {
    const paths = [
      "lib/board-live-readings.ts",
      "scripts/board-live-readings.ts",
      ".github/workflows/board-live-readings.yml",
      "lib/stage-ladder.ts",
      "scripts/board-conformance.ts",
    ];
    for (const p of paths) {
      const d = liveBoardDecision(reading(["docs/a.md", p]));
      expect(d.run, `${p} is a board-pipeline path and did not keep the live items`).toBe(true);
      expect(d.why).toContain(p);
      expect(d.why).toContain("RUN");
    }
    expect(touchesBoardPipeline("docs/a.md")).toBe(false);
    // `project-state.json` keeps them only when a live verify changed.
    expect(liveBoardDecision(reading(["project-state.json"], true)).run).toBe(true);
    expect(liveBoardDecision(reading(["project-state.json"], false)).run).toBe(false);
  });

  test("SC-2839: a diff that cannot be read runs the live items, however it fails", () => {
    const planFine = () => "{}";
    const ok0 = { status: 0, stdout: "" };
    // git diff fails (a shallow clone, no origin/main).
    const noDiff: GitRun = () => ({ status: 128, stdout: "" });
    // the diff reads but there is no merge base.
    const noBase: GitRun = (a) => (a[0] === "merge-base" ? { status: 1, stdout: "" } : { status: 0, stdout: "docs/a.md\n" });
    // the plan is in the diff and will not parse.
    const badPlan: GitRun = (a) => (a[0] === "diff" ? { status: 0, stdout: "project-state.json\n" } : a[0] === "merge-base" ? { status: 0, stdout: "abc\n" } : { status: 0, stdout: "{}" });
    for (const [name, git, plan] of [
      ["git diff failing", noDiff, planFine],
      ["no merge base", noBase, planFine],
      ["a plan that will not parse", badPlan, () => "not json"],
    ] as const) {
      const r = readLiveBoardDiff(git, plan);
      const d = liveBoardDecision(r);
      expect(d.run, `${name} skipped the live items: a gate that cannot tell must not skip`).toBe(true);
      // A diff that did not read says so; a plan that will not parse is a change, which names the plan.
      expect(d.why).toMatch(/could not be read|project-state\.json/);
    }
    // The control: a readable diff of the same shape skips, so the three above are not run for an unrelated reason.
    const fine: GitRun = (a) => (a[0] === "merge-base" ? { status: 0, stdout: "abc\n" } : { ...ok0, stdout: "docs/a.md\n" });
    expect(liveBoardDecision(readLiveBoardDiff(fine, planFine)).run).toBe(false);
  });

  test("SC-2839: the plan keeps the live items only when the diff changes a live item's command", () => {
    const planOf = (verify: string, session = "s1") =>
      JSON.stringify({ sessions: [session], stages: [{ items: [{ id: "B1", verify }, { id: "Z1", verify: "true" }] }] });
    const live = "bun bin/rungate.ts board-conformance --produce --reading milestones";
    expect(liveVerifyChanged(planOf(live), planOf(live, "s2")), "a session entry kept the live items").toBe(false);
    expect(liveVerifyChanged(planOf(live), planOf(live + "x")), "a mistyped live command did not keep them").toBe(true);
    expect(liveVerifyChanged(planOf(live), planOf("true")), "a live item made non-live did not keep them").toBe(true);
    expect(liveVerifyChanged(planOf("true"), planOf(live)), "an item made live did not keep them").toBe(true);
    expect(liveVerifyChanged(null, planOf(live)), "an unreadable base skipped").toBe(true);
    expect(liveVerifyChanged(planOf(live), "{"), "an unparsable plan skipped").toBe(true);
  });

  test("SC-2839: read from a real repository, the diff decides, through the same reader the live case uses", () => {
    const repo = mkdtempSync(join(tmpdir(), "rg-3664-repo-"));
    try {
      const git = (...a: string[]) => {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, encoding: "utf-8" });
        expect(r.status, `git ${a.join(" ")}: ${r.stderr}`).toBe(0);
        return r.stdout;
      };
      const g: GitRun = (a) => {
        const r = spawnSync("git", a, { cwd: repo, encoding: "utf-8" });
        return { status: r.status, stdout: r.stdout ?? "" };
      };
      git("init", "-q", "-b", "main");
      mkdirSync(join(repo, "lib"), { recursive: true });
      writeFileSync(join(repo, "README.md"), "a\n");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("checkout", "-q", "-b", "pr");
      writeFileSync(join(repo, "README.md"), "b\n");
      git("commit", "-qam", "docs only");
      const docs = readLiveBoardDiff(g, () => "{}");
      expect(docs.read && docs.files).toEqual(["README.md"]);
      expect(liveBoardDecision(docs).run, "a docs-only diff ran the live items").toBe(false);
      writeFileSync(join(repo, "lib/board-x.ts"), "export {};\n");
      git("add", "-A");
      git("commit", "-q", "-m", "board file");
      const board = readLiveBoardDiff(g, () => "{}");
      expect(liveBoardDecision(board).run, "a diff adding lib/board-x.ts skipped the live items").toBe(true);
      // No origin/main at all: unreadable, so run.
      git("update-ref", "-d", "refs/remotes/origin/main");
      expect(liveBoardDecision(readLiveBoardDiff(g, () => "{}")).run, "no origin/main skipped").toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });


  test("SC-2839: every file the live reading imports is on the board-pipeline list, so a new board file cannot fall off it", () => {
    // The closure of `bin/rungate.ts board-conformance`: the CLI entry and the script it runs.
    const IMPORT = /(?:^|\n)\s*(?:import|export)\b[^;'"]*?from\s*["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']/g;
    const seen = new Set<string>();
    const walk = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const m of readFileSync(join(ROOT, file), "utf-8").matchAll(IMPORT)) {
        const spec = m[1] ?? m[2]!;
        const target = relative(ROOT, join(ROOT, dirname(file), spec));
        const found = [target, `${target}.ts`, `${target}/index.ts`].find(c => c.endsWith(".ts") && existsSync(join(ROOT, c)));
        if (found) walk(found);
      }
    };
    walk("bin/rungate.ts");
    walk("scripts/board-conformance.ts");
    expect(seen.size, "the walk found nothing, so this case witnessed nothing").toBeGreaterThan(5);
    const off = [...seen].filter(f => !touchesBoardPipeline(f));
    expect(off, `${off.join(", ")}: a live reading imports it and a diff touching it would skip the live items. Add it to BOARD_PIPELINE_FILES in lib/stage-ladder.ts.`).toEqual([]);
    // And the list names nothing that is gone.
    for (const f of BOARD_PIPELINE_FILES) expect(existsSync(join(ROOT, f)), `${f} is on the list and not on disk`).toBe(true);
    expect(BOARD_PIPELINE_PREFIXES.length).toBeGreaterThan(0);
  });

});
