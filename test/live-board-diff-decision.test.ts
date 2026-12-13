/**
 * ADR-042 Decision 4 (#3664): the diff decides whether a pull request's `test`
 * runs the live-board done items. Its own file, so the criterion it proves is
 * ticked from a run of seconds: `test/stage-ladder.test.ts` runs the live plan
 * and takes longer than `sync-sc-status` allows a file.
 *
 * Covers SC-2839, SC-2850 (SPEC-TO-BOARD-PIPELINE-SPEC.md).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, relative } from "path";
import { spawnSync } from "child_process";
import { mergeBaseReadApplies } from "../lib/live-board-items.ts";
import {
  BOARD_LIVE_READINGS_ISSUE,
  BOARD_PIPELINE_FILES,
  mergeBaseItemReader,
  measuredOf,
  refusalExcerpt,
  mergeBaseReadingOf,
  MEASURED_SHORT_MARKER,
  splitInherited,
  BOARD_PIPELINE_PREFIXES,
  liveBoardDecision,
  liveVerifyChanged,
  readLiveBoardDiff,
  touchesBoardPipeline,
  type DiffReading,
  type GitRun,
} from "../lib/stage-ladder.ts";

const ROOT = join(import.meta.dir, "..");
/** Pinned to a pull_request event, so a push or release run of this suite reads the same diff the cases plant. */
const readPr = (g: GitRun): DiffReading => readLiveBoardDiff(g, "origin/main...HEAD", "pull_request");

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
    const diffOnly = (names: string): GitRun => (a) =>
      a[0] === "merge-base" ? { status: 0, stdout: "abc\n" } : a[0] === "diff" ? { status: 0, stdout: names } : { status: 128, stdout: "" };
    const planAt = (head: { status: number; stdout: string }, base: { status: number; stdout: string }): GitRun => (a) =>
      a[0] === "merge-base" ? { status: 0, stdout: "abc\n" } : a[0] === "diff" ? { status: 0, stdout: "project-state.json\0" } : a[1] === "HEAD:project-state.json" ? head : base;
    const goodPlan = JSON.stringify({ stages: [{ items: [{ id: "B1", verify: "bun bin/rungate.ts board-conformance --produce" }] }] });
    const cases: [string, GitRun, RegExp][] = [
      ["git diff failing (no origin/main)", () => ({ status: 128, stdout: "" }), /exited 128/],
      ["no merge base", (a) => (a[0] === "merge-base" ? { status: 1, stdout: "" } : { status: 0, stdout: "docs/a.md\0" }), /no merge base/],
      ["an empty diff (a push, a release run)", diffOnly(""), /empty/],
      ["a plan that cannot be read at HEAD", planAt({ status: 128, stdout: "" }, { status: 0, stdout: goodPlan }), /could not be read at HEAD/],
      ["a plan that will not parse", planAt({ status: 0, stdout: "not json" }, { status: 0, stdout: goodPlan }), /project-state\.json/],
      ["a plan with no base", planAt({ status: 0, stdout: goodPlan }, { status: 128, stdout: "" }), /project-state\.json/],
    ];
    for (const [name, git, why] of cases) {
      const d = liveBoardDecision(readPr(git));
      expect(d.run, `${name} skipped the live items: a gate that cannot tell must not skip`).toBe(true);
      expect(d.why, `${name} ran them for another reason`).toMatch(why);
    }
    // The control: a readable diff of the same shape skips, so the rows above are not run for an unrelated reason.
    expect(liveBoardDecision(readPr(diffOnly("docs/a.md\0"))).run).toBe(false);
    // And the plan in the diff with a live command unchanged skips, so a plan that reads is not what runs them.
    expect(liveBoardDecision(readPr(planAt({ status: 0, stdout: goodPlan }, { status: 0, stdout: goodPlan }))).run).toBe(false);
  });

  test("SC-2839: a run that is not a pull request runs the live items, even on a non-empty diff with no board path", () => {
    const git: GitRun = (a) => (a[0] === "merge-base" ? { status: 0, stdout: "abc\n" } : { status: 0, stdout: "package.json\0SUCCESS.md\0" });
    for (const event of ["push", "release", "merge_group", "workflow_dispatch"]) {
      const d = liveBoardDecision(readLiveBoardDiff(git, "origin/main...HEAD", event));
      expect(d.run, `a ${event} run skipped the live items on a release-shaped diff`).toBe(true);
      expect(d.why).toMatch(new RegExp(`${event} event`));
    }
    // The controls: a pull_request event, and a local run (no event), read the diff and skip.
    expect(liveBoardDecision(readLiveBoardDiff(git, "origin/main...HEAD", "pull_request")).run).toBe(false);
    expect(liveBoardDecision(readLiveBoardDiff(git, "origin/main...HEAD", "")).run).toBe(false);
  });

  test("#4497: with no event and a reader of the checkout, the diff is the merge base against the working tree, untracked files included", () => {
    const goodPlan = JSON.stringify({ stages: [{ items: [{ id: "B1", verify: "bun bin/rungate.ts board-conformance --produce" }] }] });
    const editedPlan = JSON.stringify({ stages: [{ items: [{ id: "B1", verify: "bun bin/rungate.ts board-conformance --produce --x" }] }] });
    /** `changed` is what `git diff <base>` lists, `untracked` what `git ls-files --others` lists, `basePlan` the plan at the base. */
    const stub = (changed: string, untracked: string, basePlan = goodPlan): GitRun => (a) => {
      if (a[0] === "merge-base") return { status: 0, stdout: "b089c963ffff\n" };
      if (a[0] === "diff") return a.includes("b089c963ffff") ? { status: 0, stdout: changed } : { status: 128, stdout: "" };
      if (a[0] === "ls-files") return { status: 0, stdout: untracked };
      if (a[0] === "show") return { status: 0, stdout: basePlan };
      return { status: 128, stdout: "" };
    };
    const disk = (plan: string | null) => (p: string) => (p === "project-state.json" ? plan : null);
    const read = (g: GitRun, plan: string | null = goodPlan) => liveBoardDecision(readLiveBoardDiff(g, "origin/main...HEAD", "", disk(plan)));

    const edited = read(stub("lib/board-mirror.ts\0", ""));
    expect(edited.run, "an uncommitted board file did not run the items").toBe(true);
    expect(edited.why).toContain("lib/board-mirror.ts");
    const untracked = read(stub("", ".github/workflows/board-live-readings.yml\0"));
    expect(untracked.run, "an untracked board workflow did not run the items").toBe(true);
    const clean = read(stub("lib/local-test-budget.ts\0", "scratch.txt\0"));
    expect(clean.run).toBe(false);
    expect(clean.why).toContain("SKIPPED");
    expect(clean.why).toContain("the merge base to the working tree, untracked files included at b089c963, 2 file(s)");
    expect(read(stub("", "")).why, "an empty change set").toContain("is empty");
    // The plan is read from disk: a live verify edited only there runs the items; an untouched one does not.
    expect(read(stub("project-state.json\0", ""), editedPlan).run, "a live verify edited on disk was skipped").toBe(true);
    expect(read(stub("project-state.json\0", ""), goodPlan).run).toBe(false);
    expect(read(stub("project-state.json\0", ""), null).why, "an unreadable plan").toContain("could not be read from the working tree");
    // A failed git call or a missing merge base also runs them.
    expect(read(() => ({ status: 128, stdout: "" })).why).toContain("no merge base");
    expect(read((a) => (a[0] === "merge-base" ? { status: 1, stdout: "" } : { status: 0, stdout: "x\0" })).why).toContain("no merge base");
    expect(read((a) => (a[0] === "diff" ? { status: 128, stdout: "" } : stub("docs/a.md\0", "")(a))).why, "a failed git diff").toContain("exited 128");
    expect(read((a) => (a[0] === "ls-files" ? { status: 128, stdout: "" } : stub("docs/a.md\0", "")(a))).why, "a failed ls-files").toContain("git ls-files exited 128");
    // A deleted plan file is listed by git diff but cannot be read from disk.
    expect(read(stub("project-state.json\0", ""), null).run, "a deleted plan skipped").toBe(true);
    // With a pull_request event the reader is ignored: the committed range is read, and `diff <base>` is never asked for.
    const calls: string[][] = [];
    const prGit: GitRun = (a) => {
      calls.push(a);
      return a[0] === "merge-base" ? { status: 0, stdout: "abc\n" } : { status: 0, stdout: "docs/a.md\0" };
    };
    const pr = liveBoardDecision(readLiveBoardDiff(prGit, "origin/main...HEAD", "pull_request", disk(editedPlan)));
    expect(pr.why).toContain("origin/main...HEAD at abc, 1 file(s)");
    expect(calls.some((a) => a[0] === "ls-files")).toBe(false);
    // With no reader the committed range is read as before.
    expect(liveBoardDecision(readLiveBoardDiff(prGit, "origin/main...HEAD", "")).why).toContain("origin/main...HEAD at abc");
  });

  test("SC-2839: the plan keeps the live items only when the diff changes a live item's command", () => {
    const planOf = (verify: string, session = "s1") =>
      JSON.stringify({ sessions: [session], stages: [{ items: [{ id: "B1", verify }, { id: "Z1", verify: "true" }] }] });
    const live = "bun bin/rungate.ts board-conformance --produce --reading milestones";
    expect(liveVerifyChanged(planOf(live), planOf(live, "s2")), "a session entry kept the live items").toBe(false);
    expect(liveVerifyChanged(planOf(live), planOf(live + "x")), "a mistyped live command did not keep them").toBe(true);
    expect(liveVerifyChanged(planOf(live), planOf("true")), "a live item made non-live did not keep them").toBe(true);
    expect(liveVerifyChanged(planOf("true"), planOf(live)), "an item made live did not keep them").toBe(true);
    const doneOf = (done: boolean) => JSON.stringify({ stages: [{ items: [{ id: "B1", done, verify: live }] }] });
    expect(liveVerifyChanged(doneOf(false), doneOf(true)), "ticking a live item done, command unchanged, skipped").toBe(true);
    expect(liveVerifyChanged(doneOf(true), doneOf(false)), "untick of a live item skipped").toBe(true);
    expect(liveVerifyChanged(doneOf(true), doneOf(true)), "an unchanged done live item kept them").toBe(false);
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
      writeFileSync(join(repo, "lib/board-y.ts"), "export const y = 1;\n");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("checkout", "-q", "-b", "pr");
      expect(liveBoardDecision(readPr(g)).run, "no diff at all ran as if it were a pull request's").toBe(true);
      writeFileSync(join(repo, "README.md"), "b\n");
      git("commit", "-qam", "docs only");
      const docs = readPr(g);
      expect(docs.read && docs.files).toEqual(["README.md"]);
      expect(liveBoardDecision(docs).run, "a docs-only diff ran the live items").toBe(false);
      // Data the readings take as input counts: a spec or an ADR changed alone is not a docs-only diff.
      mkdirSync(join(repo, "specs"), { recursive: true });
      writeFileSync(join(repo, "specs/X-SPEC.md"), "- [ ] SC-1: x\n");
      git("add", "-A");
      git("commit", "-q", "-m", "spec only");
      expect(liveBoardDecision(readPr(g)).run, "a diff touching only specs/ skipped the live items").toBe(true);
      git("reset", "-q", "--hard", "HEAD~1");
      // A board file whose name git would quote (non-ASCII) still matches the prefix: -z leaves names raw.
      writeFileSync(join(repo, "lib/board-é.ts"), "export {};\n");
      git("add", "-A");
      git("commit", "-q", "-m", "non-ascii board file");
      const quoted = readPr(g);
      expect(quoted.read && quoted.files).toContain("lib/board-é.ts");
      expect(liveBoardDecision(quoted).run, "a quoted non-ASCII board path skipped the live items").toBe(true);
      git("reset", "-q", "--hard", "HEAD~1");
      writeFileSync(join(repo, "lib/board-x.ts"), "export {};\n");
      git("add", "-A");
      git("commit", "-q", "-m", "board file");
      expect(liveBoardDecision(readPr(g)).run, "a diff adding lib/board-x.ts skipped the live items").toBe(true);
      // A board file moved away: rename detection would list only the new path.
      git("checkout", "-q", "-B", "mv", "main");
      git("mv", "lib/board-y.ts", "lib/y.ts");
      git("commit", "-q", "-m", "move a board file out");
      expect(liveBoardDecision(readPr(g)).run, "moving lib/board-y.ts away skipped the live items").toBe(true);
      // No origin/main at all: unreadable, so run.
      git("update-ref", "-d", "refs/remotes/origin/main");
      expect(liveBoardDecision(readPr(g)).run, "no origin/main skipped").toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  test("SC-2839: a shallow clone, where the diff has no merge base, runs the live items", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-3664-shallow-"));
    try {
      const sh = (cwd: string, ...a: string[]) => {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf-8" });
        expect(r.status, `git ${a.join(" ")}: ${r.stderr}`).toBe(0);
      };
      const src = join(dir, "src");
      mkdirSync(src);
      sh(src, "init", "-q", "-b", "main");
      writeFileSync(join(src, "a.md"), "1\n");
      sh(src, "add", "-A");
      sh(src, "commit", "-q", "-m", "c1");
      sh(src, "checkout", "-q", "-b", "pr");
      writeFileSync(join(src, "a.md"), "2\n");
      sh(src, "commit", "-qam", "c2");
      const clone = join(dir, "clone");
      sh(dir, "clone", "-q", "--depth", "1", "--branch", "pr", `file://${src}`, clone);
      sh(clone, "fetch", "-q", "--depth", "1", "origin", "main:refs/remotes/origin/main");
      const g: GitRun = (a) => {
        const r = spawnSync("git", a, { cwd: clone, encoding: "utf-8" });
        return { status: r.status, stdout: r.stdout ?? "" };
      };
      const d = liveBoardDecision(readPr(g));
      expect(d.run, "a shallow clone that could not read the diff skipped the live items").toBe(true);
      expect(d.why).toMatch(/exited|merge base/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);


  test("SC-2839: every file the live reading imports is on the board-pipeline list, so a new board file cannot fall off it", () => {
    // The closure of `bin/rungate.ts board-conformance`: the CLI entry, the script it runs and the producer it spawns.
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
    // The producer is SPAWNED by board-conformance (DEFAULT_PRODUCER), not imported, so it is a root of its own.
    walk("scripts/board-snapshot.ts");
    expect(seen.size, "the walk found nothing, so this case witnessed nothing").toBeGreaterThan(5);
    const off = [...seen].filter(f => !touchesBoardPipeline(f));
    expect(off, `${off.join(", ")}: a live reading imports it and a diff touching it would skip the live items. Add it to BOARD_PIPELINE_FILES in lib/stage-ladder.ts.`).toEqual([]);
    // And the list names nothing that is gone.
    for (const f of BOARD_PIPELINE_FILES) expect(existsSync(join(ROOT, f)), `${f} is on the list and not on disk`).toBe(true);
    expect(BOARD_PIPELINE_PREFIXES.length).toBeGreaterThan(0);
  }, 60_000);


  // ADR-048: a short live item is read again at the merge base; main short too is not the pull request's.
  // `measured` is the command's whole stdout: the thing two takes are compared on.
  const boardReading = "SHORT       criterion-coverage   93 of 94\n             [B2]\n               SC-100 names no issue";
  const items = [{ id: "B1", report: "B1 exited 1: cmd\n     what\n     criterion-coverage 93 of 94", measured: boardReading }, { id: "E2", report: "head: short too", measured: "x" }];

  test("SC-2850: an item short at the merge base too is inherited, and one the merge base reads met stays the pull request's", () => {
    const { own, inherited } = splitInherited(items, (i) => (i.id === "B1" ? { read: "short", report: "B1 exited 1: cmd\n     what\n     criterion-coverage 93 of 94", measured: boardReading } : { read: "met", report: "" }), "deadbeefcafe");
    expect(inherited.map((i) => i.item.id)).toEqual(["B1"]);
    expect(own.map((o) => o.item.id)).toEqual(["E2"]);
    expect(inherited[0].line).toContain("INHERITED: short on main too");
    expect(inherited[0].line, "both readings are printed").toContain("criterion-coverage 93 of 94");
    expect(inherited[0].line, "the board-live-readings issue is named").toContain(`#${BOARD_LIVE_READINGS_ISSUE}`);
    expect(BOARD_LIVE_READINGS_ISSUE).toBe(3668);
  });

  test("SC-2850: a merge-base short that is not the head's own short, or is UNMEASURED, is not inherited", () => {
    // The same count with a different criterion named is a swap, not an inherited shortfall (the count alone cannot tell them apart).
    const swapped = boardReading.replace("SC-100", "SC-200");
    const cases: [string, string | undefined, string | undefined][] = [
      ["a different criterion at the same count", boardReading, swapped],
      ["a different count", "SHORT criterion-coverage 92 of 93", boardReading],
      ["a silent stdout at both ends", "", ""],
      ["no stdout recorded at both ends", undefined, undefined],
      ["an unmeasured board at both ends", "UNMEASURED  criterion-coverage", "UNMEASURED  criterion-coverage"],
    ];
    for (const [why, head, base] of cases) {
      const { own, inherited } = splitInherited([{ id: "B2", report: "B2 exited 1: cmd\n     what\n     x", measured: head }], () => ({ read: "short", report: "r", measured: base }), "deadbeefcafe");
      expect(inherited, `${why} was excused as INHERITED`).toEqual([]);
      expect(own.length).toBe(1);
    }
  });

  // #4339: shortDifference is reached from the required `test` job: the live-plan case in
  // test/stage-ladder.test.ts hands verifyDoneItems the merge-base reader, and verifyDoneItems
  // splits the still-short items through splitInherited, which calls shortDifference.
  test("SC-2850: the live-plan gate reaches shortDifference through splitInherited and the merge-base reader (#4339)", () => {
    const gate = readFileSync(join(ROOT, "test/stage-ladder.test.ts"), "utf-8");
    const lib = readFileSync(join(ROOT, "lib/stage-ladder.ts"), "utf-8");
    expect(gate, "the live-plan case no longer passes the merge base to verifyDoneItems").toContain("verifyDoneItems(stages, run, ms => Bun.sleepSync(ms), liveBoard, mergeBase)");
    expect(gate, "verifyDoneItems no longer splits the short items through splitInherited").toContain("splitInherited(measuredShort, mergeBase.read, mergeBase.base)");
    expect(gate, "the merge-base reader is not built from mergeBaseItemReader").toContain("mergeBaseItemReader({");
    expect(lib, "splitInherited no longer decides with shortDifference").toContain("shortDifference(item.measured, m.measured)");
  });

  // #4339: the compare is the SHORT reading's name and offenders, not the whole output.
  const fieldShort = (count: string, offenders: string[]) =>
    `SHORT       criteria-field-all   ${count}\n             every done issue carries a Criteria field  [F2]\n${offenders.map((o) => `               ${o}`).join("\n")}`;
  const mets = "MET         criterion-coverage   94 of 94\n             every criterion is placed  [B1]";
  const inheritedBy = (head: string, base: string) =>
    splitInherited([{ id: "F2", report: "F2 exited 1", measured: head }], () => ({ read: "short", report: "r", measured: base }), "deadbeefcafe");

  test("SC-2850: an UNMEASURED row in another reading, or a count that moved, does not void the same short (#4339)", () => {
    const drift = 'UNMEASURED  files-drift          #3525, #3525 carry no readable "Files this will change"\n             files  [F9]';
    const base = `${mets}\n${drift}\n${fieldShort("26 of 27 — 1 short", ["#4314 has no Criteria field"])}`;
    const unrelated = `${mets}\n${drift}\n${fieldShort("26 of 27 — 1 short", ["#4314 has no Criteria field"])}`;
    const moved = `${mets.replace("94 of 94", "95 of 95")}\n${fieldShort("27 of 28 — 1 short", ["#4314 has no Criteria field"])}`;
    for (const [why, head] of [["an unrelated UNMEASURED row", unrelated], ["a moved count", moved]] as const) {
      const { own, inherited } = inheritedBy(head, base);
      expect(own, `${why} failed the pull request`).toEqual([]);
      expect(inherited.length, why).toBe(1);
    }
    // The same UNMEASURED row at the head only: main does not name it, so this diff added a reading it cannot measure.
    const headOnly = inheritedBy(unrelated, `${mets}\n${fieldShort("26 of 27 — 1 short", ["#4314 has no Criteria field"])}`);
    expect(headOnly.inherited, "a reading only the head could not measure was excused").toEqual([]);
    expect(headOnly.own[0]?.note).toMatch(/files-drift is UNMEASURED at the head and the merge base does not read it/);
  });

  test("SC-2850: a different offender set, an UNMEASURED short reading, or a count with no issue is not the same short (#4339)", () => {
    const base = fieldShort("26 of 27 — 1 short", ["#4314 has no Criteria field"]);
    const cases: [string, string, RegExp][] = [
      ["another issue is short", fieldShort("26 of 27 — 1 short", ["#4400 has no Criteria field"]), /different issues/],
      ["an extra issue is short", fieldShort("25 of 27 — 2 short", ["#4314 has no Criteria field", "#4400 has no Criteria field"]), /different issues|shortfall moved/],
      ["the same reading is UNMEASURED at the head", "UNMEASURED  criteria-field-all   board unread\n             x  [F2]", /no SHORT reading|UNMEASURED at the head/],
      ["the head is short in another reading only", `SHORT       criterion-coverage   1 of 2\n             c  [B1]\n               SC-1 names no issue`, /not SHORT at the merge base|does not name it/],
      ["a count with no issue named", "SHORT       criteria-field-all   26 of 27 — 1 short\n             x  [F2]", /names no issue/],
    ];
    for (const [why, head, note] of cases) {
      const { own, inherited } = inheritedBy(head, base);
      expect(inherited, `${why} was excused`).toEqual([]);
      expect(own[0]?.note, why).toMatch(note);
      expect(own[0]?.note, "the note names what differed, not 'a different reason'").not.toContain("a different reason");
    }
    // Base short in two readings, head short in one of them with the other UNMEASURED: a subset check would excuse it.
    const two = `${fieldShort("26 of 27 — 1 short", ["#4314 has no Criteria field"])}\nSHORT       criterion-coverage   1 of 2\n             c  [B1]\n               SC-1 names no issue`;
    const oneOfTwo = `UNMEASURED  criteria-field-all   board unread\n             x  [F2]\nSHORT       criterion-coverage   1 of 2\n             c  [B1]\n               SC-1 names no issue`;
    expect(inheritedBy(oneOfTwo, two).inherited, "a short the head reads UNMEASURED was excused").toEqual([]);
    expect(inheritedBy(oneOfTwo, two).own[0]?.note).toMatch(/UNMEASURED at the head|SHORT at the merge base and not SHORT at the head/);
    // A cut offender list ("… and N more") with the same shown ten and the same N can hide a different tail.
    const ten = Array.from({ length: 10 }, (_, i) => `#${4000 + i} has no Criteria field`);
    expect(inheritedBy(fieldShort("x", [...ten, "… and 2 more"]), fieldShort("x", [...ten, "… and 2 more"])).inherited, "a truncated list was excused").toEqual([]);
    expect(inheritedBy(fieldShort("x", [...ten, "… and 2 more"]), fieldShort("x", [...ten, "… and 2 more"])).own[0]?.note).toMatch(/and N more/);
    // A reading main measured that the head cannot read, beside the same short: this diff broke it.
    const brokenRead = inheritedBy(`UNMEASURED  criterion-coverage   board unread\n             c  [B1]\n${base}`, `${mets}\n${base}`);
    expect(brokenRead.inherited, "a reading broken by the diff was excused").toEqual([]);
    expect(brokenRead.own[0]?.note).toMatch(/criterion-coverage is UNMEASURED at the head/);
    // A reading main measured that the head's output no longer names at all: this diff dropped it.
    const dropped = inheritedBy(base, `${mets}\n${base}`);
    expect(dropped.inherited, "a reading dropped by the diff was excused").toEqual([]);
    expect(dropped.own[0]?.note).toMatch(/criterion-coverage was measured at the merge base and the head's output does not name it/);
    // The shortfall moved with the same issues named: more is owed at the head than at main.
    const moreOwed = inheritedBy(fieldShort("24 of 27 — 3 short", ["#4314 has no Criteria field"]), base);
    expect(moreOwed.inherited, "a moved shortfall was excused").toEqual([]);
    expect(moreOwed.own[0]?.note).toMatch(/shortfall moved/);
    // Counted at the head, report-only at main: the same text, a different reading.
    const reportOnly = base.replace("[F2]", "[F2] — report only, not counted in the exit");
    const counted = inheritedBy(base, reportOnly);
    expect(counted.inherited, "a report-only short at main excused a counted one").toEqual([]);
    expect(counted.own[0]?.note).toMatch(/report-only/);
    expect(inheritedBy(reportOnly, reportOnly).inherited.length, "report-only at both ends is the same short").toBe(1);
    // The same short at both ends, nothing else changed: the control the cases above vary from.
    expect(inheritedBy(base, base).inherited.length).toBe(1);
  });

  test("SC-2850: what two takes are compared on is the whole stdout, not stderr and not the report's last ten lines", () => {
    // Twelve reading lines: the criterion-coverage block is cut from a ten-line excerpt, and stderr's provenance line differs.
    const lines = Array.from({ length: 12 }, (_, i) => `boardReading ${i}\n  detail ${i}`).join("\n");
    const head = measuredOf(`${lines}\nSC-9999 names no issue\n`);
    const base = measuredOf(`${lines}\n`);
    expect(head).not.toBe(base);
    expect(refusalExcerpt(`${lines}\nSC-9999 names no issue`, "").includes("boardReading 0"), "the premise: the excerpt cuts the early lines").toBe(false);
    expect(measuredOf("a [12.5ms]\n\nb\n"), "durations and blank lines are not part of the reading").toBe(measuredOf("a [3ms]\nb"));
    expect(mergeBaseReadingOf({ status: 1, stdout: "out", stderr: `provenance DIFFERS\n${MEASURED_SHORT_MARKER}` }, 127, "r")).toEqual({ read: "short", report: "r", measured: "out" });
  });

  test("SC-2850: a merge-base reading that cannot be taken fails the item, as before", () => {
    const { own, inherited } = splitInherited(items, () => ({ read: "unread", why: "no tree" }), "deadbeefcafe");
    expect(inherited).toEqual([]);
    expect(own.length).toBe(2);
    expect(own[0].note).toContain("no tree");
    // A kill and a missing tool are not a short main either.
    expect(mergeBaseReadingOf({ status: null }, 127, "r").read).toBe("unread");
    expect(mergeBaseReadingOf({ status: 127 }, 127, "r").read).toBe("unread");
    expect(mergeBaseReadingOf({ status: 2, stderr: MEASURED_SHORT_MARKER }, 127, "r").read).toBe("short");
    // A crash or rate limit exits non-zero with no marker: nothing was learned about main.
    expect(mergeBaseReadingOf({ status: 1, stderr: "GraphQL: API rate limit exceeded" }, 127, "r").read).toBe("unread");
    expect(mergeBaseReadingOf({ status: 0 }, 127, "r").read).toBe("met");
  });

  test("SC-2850: only a pull_request run reads the merge base", () => {
    expect(mergeBaseReadApplies({ GITHUB_EVENT_NAME: "pull_request" })).toBe(true);
    for (const e of ["push", "merge_group", "workflow_dispatch", "schedule", ""]) {
      expect(mergeBaseReadApplies({ GITHUB_EVENT_NAME: e }), `${e || "no event"} read a merge base`).toBe(false);
    }
    expect(mergeBaseReadApplies({ GITHUB_EVENT_NAME: "pull_request", GITHUB_WORKFLOW: "Release rehearsal" })).toBe(false);
  });

  test("SC-2850: the reader runs the command in the merge base's tree, takes a short twice, and reads nothing for an item main does not hold", () => {
    const repo = mkdtempSync(join(tmpdir(), "rg-2850-reader-"));
    const holder = mkdtempSync(join(tmpdir(), "rg-2850-reader-tree-"));
    try {
      const git = (...a: string[]) => {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, encoding: "utf-8" });
        expect(r.status, `git ${a.join(" ")}: ${r.stderr}`).toBe(0);
        return r.stdout.trim();
      };
      const g: GitRun = (a) => {
        const r = spawnSync("git", a, { cwd: repo, encoding: "utf-8" });
        return { status: r.status, stdout: r.stdout ?? "" };
      };
      const plan = (extra: object[]) =>
        JSON.stringify({ stages: [{ items: [{ id: "B1", done: true, verify: "grep -qx met v.txt" }, ...extra] }] });
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, "v.txt"), "short\n");
      writeFileSync(join(repo, "project-state.json"), plan([]));
      git("add", "-A");
      git("commit", "-q", "-m", "base: v.txt says short");
      const base = git("rev-parse", "HEAD");
      git("checkout", "-q", "-b", "pr");
      // The head's tree says met. A reader that ran here, and not in the merge base's tree, would read met.
      writeFileSync(join(repo, "v.txt"), "met\n");
      git("commit", "-qam", "head: v.txt says met");
      const counter = join(holder, "takes");
      const dir = join(holder, "tree");
      const exec = (cmd: string, cwd: string) => {
        writeFileSync(counter, (existsSync(counter) ? readFileSync(counter, "utf-8") : "") + "x");
        // The item's own command is a bare grep; board-conformance is what prints the marker on a measured short, so the stand-in prints it for exit 1.
        const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf-8" });
        return r.status === 1 ? { ...r, stderr: `${r.stderr ?? ""}${MEASURED_SHORT_MARKER}\n` } : r;
      };
      const reader = mergeBaseItemReader({ git: g, base, dir, exec, describe: (i, r) => `${i.id} exited ${r.status} ${(i as { what?: string }).what ?? "NO-WHAT"}` });
      const short = reader.read({ id: "B1", verify: "grep -qx met v.txt", what: "the item's words" } as { id: string; verify: string });
      expect(short.read, "the head's tree was read as the merge base's").toBe("short");
      expect(short.read === "short" ? short.report : "", "the item's own text never reached the describer, so no real report can equal the head's").toContain("the item's words");
      expect(readFileSync(counter, "utf-8").length, "a short was taken once").toBe(2);
      // An item, or a command, that main's plan does not hold is not a reading of main.
      const added = reader.read({ id: "E9", verify: "grep -qx met v.txt" });
      expect(added.read, "an item only the head has was read at the merge base").toBe("unread");
      const changed = reader.read({ id: "B1", verify: "grep -qx met v.txt || true" });
      expect(changed.read, "a command only the head has was read at the merge base").toBe("unread");
      reader.cleanup();
      expect(existsSync(dir), "the checkout was left behind").toBe(false);

      // A blip on the first take does not read as a short main: the second take decides.
      const flaky = join(holder, "flaky");
      const blip = mergeBaseItemReader({
        git: g,
        base,
        dir: join(holder, "tree2"),
        exec: (_cmd, cwd) => (existsSync(flaky) ? { status: 0 } : (writeFileSync(flaky, "1"), { status: 1, stderr: MEASURED_SHORT_MARKER })),
        describe: () => "",
      });
      expect(blip.read({ id: "B1", verify: "grep -qx met v.txt" }).read, "one blip excused the pull request").toBe("met");
      blip.cleanup();

      const none = mergeBaseItemReader({ git: g, base: "0".repeat(40), dir: join(holder, "never"), exec, describe: () => "" });
      expect(none.read({ id: "B1", verify: "x" }).read, "a commit that is not there was read").toBe("unread");
      none.cleanup();
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(holder, { recursive: true, force: true });
    }
  }, 60_000);
});
