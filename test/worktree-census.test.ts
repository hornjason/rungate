/**
 * #1021: `git worktree list` cannot tell an abandoned worktree from one a
 * session is typing into, and the last time somebody tidied that list by hand
 * two sessions lost uncommitted work — about 500 lines, and PR #452's branch.
 *
 * Covers `scripts/worktree-census.ts`.
 *
 * ## What is being proved
 *
 * One property above all the others: **a reading that could not be taken is
 * never reported as a reading that came back negative.** Everything else in
 * the script is a convenience; that is the defect. So the safety property is
 * asserted over the whole 16-way space of measured/unmeasured combinations
 * rather than on a hand-picked example, and it is paired with its own
 * negative control — the all-measured case MUST reach ABANDONED, because
 * `verdictFor` returning UNMEASURED unconditionally would pass a safety test
 * that only ever checks one direction.
 *
 * The two traps specific to this issue each get a fixture that REPRODUCES
 * them rather than describing them:
 *
 *   - **A deleted directory's `git status` is empty.** The fixture deletes a
 *     real worktree directory out from under a real repository and asserts
 *     the raw command prints nothing while the reading refuses. A test that
 *     stubbed the failure would be asserting that an if-statement works.
 *   - **A squash merge destroys ancestry.** The fixture makes a real squash
 *     merge and asserts `git merge-base --is-ancestor` says NOT an ancestor
 *     for a branch whose content is fully on main — the control that records
 *     why the merge reading asks GitHub for an identity instead.
 *
 * ## The mutant
 *
 * Every negative case runs twice: against the real script, and against a copy
 * whose `REFUSE_EXIT` is 0. Real must refuse, mutant must not. The second
 * assertion is the point — it is the removal of the non-zero exit, performed
 * and observed, so a case that later starts passing for an unrelated reason
 * stops being indistinguishable from one genuinely caught
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { execFileSync } from "child_process";
import {
  chmodSync, existsSync, lstatSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";

import { configuredRebuiltIgnored } from "../lib/config-loader";
import { OWNED_FILES, regeneratedLiteralPaths } from "../lib/scaffold/owned-files";
import {
  REFUSE_EXIT,
  ageReading,
  census,
  cleanReading,
  holdsIgnoredWork,
  couldNotRead,
  decidedWithoutReadings,
  evidenceFor,
  holdersByRoot,
  humanAge,
  indexPullRequests,
  mergeReading,
  oldestWorktreeMs,
  parseArgs,
  parseDuration,
  readPullRequests,
  parseWorktreeList,
  pruneWarnings,
  readLsof,
  readWorktreeList,
  renderTable,
  took,
  unmeasuredReadings,
  verdictFor,
  type Holder,
  type Measured,
  type PullRequest,
  type Readings,
  type WorktreeRecord,
} from "../scripts/worktree-census";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "worktree-census.ts");
const scratch: string[] = [];

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();

/**
 * The script with its prose removed.
 *
 * The bans below are about what the code DOES. Run over the raw file they
 * also fire on the header comment explaining why ancestry is the wrong
 * question and why `pkill` must never appear — which would make the only
 * way to pass deleting the explanation.
 */
const codeOnly = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");

const scratchDir = (tag: string) => {
  const d = mkdtempSync(join(tmpdir(), `rg-1021-${tag}-`));
  scratch.push(d);
  return d;
};

/* ------------------------------------------------------------------ *
 * The mutant
 * ------------------------------------------------------------------ */

let mutant = "";
beforeAll(() => {
  const src = readFileSync(SCRIPT, "utf-8");
  const decl = "export const REFUSE_EXIT = 1;";
  const hits = src.split(decl).length - 1;
  if (hits !== 1) {
    throw new Error(`could not build the mutant: the exit constant appears ${hits} times, not once`);
  }
  // A literal `process.exit(1)` would bypass the mutation and leave every
  // negative case below passing for a reason unrelated to the guard. The
  // success path is covered too: this script exits by returning.
  const literalExits = src.match(/process\.exit\(\s*[0-9]/g) ?? [];
  if (literalExits.length > 0) {
    throw new Error(`could not build the mutant: ${literalExits.length} refusal(s) exit with a literal code`);
  }
  // The mutant runs from a temp directory, so a relative specifier would die
  // on module resolution — a non-zero exit that reads as the mutation having
  // been rejected on the merits.
  const rewritten = src.replace(
    /(from\s+["'])(\.{1,2}\/[^"']+)(["'])/g,
    (_m, open: string, spec: string, close: string) => `${open}${resolve(dirname(SCRIPT), spec)}${close}`,
  );
  const unresolved = rewritten.match(/from\s+["']\.{1,2}\//g) ?? [];
  if (unresolved.length > 0) {
    throw new Error(
      `could not build the mutant: ${unresolved.length} relative specifier(s) the rewriter could not see`,
    );
  }
  // One decider, asserted rather than left as a convention. Two places that
  // decide "any unmeasured reading means UNMEASURED" are behaviourally one,
  // and a mutation of either leaves the other deciding — a 0-red row that
  // reads as coverage.
  const safetyBinding = src.match(/unmeasuredReadings\(r\)\.length > 0/g) ?? [];
  if (safetyBinding.length !== 1) {
    throw new Error(
      `could not build the mutant: the UNMEASURED-dominates binding appears ` +
        `${safetyBinding.length} times, not once`,
    );
  }
  // Same reason: `isMain || locked` is asked by the verdict and by the
  // evidence column, and a second copy of the predicate would decide for one
  // of them whatever the first did.
  const settled = src.match(/record\.isMain/g) ?? [];
  if (settled.length !== 1) {
    throw new Error(
      `could not build the mutant: the settled-before-readings predicate appears ` +
        `${settled.length} times, not once`,
    );
  }
  const dir = scratchDir("mut");
  mutant = join(dir, "worktree-census.ts");
  writeFileSync(mutant, rewritten.replace(decl, "export const REFUSE_EXIT = 0;"));
});

afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

const run = (script: string, args: string[]) => {
  const r = Bun.spawnSync(["bun", script, ...args], { cwd: ROOT });
  return {
    code: r.exitCode,
    out: new TextDecoder().decode(r.stdout),
    err: new TextDecoder().decode(r.stderr),
  };
};

/** Both halves of a negative case: the real script refuses, the mutant does not. */
function bothRefuse(args: string[], expectText: string) {
  const real = run(SCRIPT, args);
  expect(real.code, `the real script did not refuse:\n${real.err}`).toBe(REFUSE_EXIT);
  expect(real.err).toContain(expectText);
  const mut = run(mutant, args);
  expect(mut.code, `the mutant refused too, so the exit is not routed through REFUSE_EXIT:\n${mut.err}`)
    .toBe(0);
}

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

let fixtureSeq = 0;
function repoWithWorktrees() {
  const root = scratchDir("repo");
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  git(root, "add", "-A");
  git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base");

  const tag = `${Date.now()}-${fixtureSeq++}`;
  const live = join(root, "..", `wt-live-${tag}`);
  const gone = join(root, "..", `wt-gone-${tag}`);
  scratch.push(live, gone);
  git(root, "worktree", "add", "-q", "-b", "feature/live", live);
  git(root, "worktree", "add", "-q", "-b", "feature/gone", gone);
  return { root, live, gone };
}

/**
 * A repo whose `feature` branch was squash-merged into main.
 *
 * The point of building it for real: after a squash the branch head has no
 * descendant on main, so every ancestry question answers "not merged" about
 * a branch whose every byte landed.
 */
function repoWithSquashMerge() {
  const root = scratchDir("squash");
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  git(root, "add", "-A");
  git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base");

  git(root, "checkout", "-q", "-b", "feature");
  writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
  git(root, "add", "-A");
  git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "feature");
  const head = git(root, "rev-parse", "HEAD");

  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--squash", "feature");
  git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "squash of feature");
  return { root, head, main: git(root, "rev-parse", "main") };
}

const RECORD: WorktreeRecord = {
  path: "/w/one",
  head: "a".repeat(40),
  branch: "feature/one",
  detached: false,
  locked: false,
  lockReason: "",
  prunable: false,
  prunableReason: "",
  isMain: false,
};

/** Readings that all point at ABANDONED, so each test can spoil exactly one. */
const allAbandonedWard = (): Readings => ({
  merge: took({ state: "MERGED" as const, pr: 7 }),
  clean: took({ clean: true, entries: 0 }),
  holders: took([] as Holder[]),
  age: took({ newestMtimeMs: 1, scanned: 3, stale: true }),
});

/* ------------------------------------------------------------------ *
 * The property the file exists for
 * ------------------------------------------------------------------ */

describe("UNMEASURED is never ABANDONED", () => {
  const names = ["merge", "clean", "holders", "age"] as const;

  test("the all-measured case reaches ABANDONED — without this the sweep below is vacuous", () => {
    expect(verdictFor(RECORD, allAbandonedWard())).toBe("ABANDONED");
  });

  test("every one of the 15 combinations with an unmeasured reading is UNMEASURED", () => {
    let checked = 0;
    for (let mask = 1; mask < 16; mask++) {
      const r = allAbandonedWard();
      const spoiled: string[] = [];
      for (let bit = 0; bit < 4; bit++) {
        if (mask & (1 << bit)) {
          const name = names[bit];
          // Each reading is replaced by one that could not be taken while
          // every OTHER reading still says abandoned — so the only thing
          // that can keep this out of ABANDONED is the guard under test.
          (r as unknown as Record<string, Measured<unknown>>)[name] =
            couldNotRead(`${name} could not be read`);
          spoiled.push(name);
        }
      }
      expect(unmeasuredReadings(r).sort()).toEqual(spoiled.sort());
      expect(verdictFor(RECORD, r), `mask ${mask} (${spoiled.join(",")}) escaped the guard`)
        .toBe("UNMEASURED");
      checked += 1;
    }
    expect(checked).toBe(15);
  });

  test("an unmeasured row still reports what it DID read, so evidence is not lost", () => {
    const r = allAbandonedWard();
    r.merge = couldNotRead("gh is not installed");
    r.holders = took([{ pid: "900", command: "bun", path: "/w/one/a.ts" }]);
    const why = evidenceFor(RECORD, r);
    expect(why.join(" | ")).toContain("merge UNMEASURED (gh is not installed)");
    expect(why.join(" | ")).toContain("held by bun[900]");
  });

  test.each([
    ["merge", (r: Readings) => (r.merge = took({ state: "OPEN" as const, pr: 1 }))],
    ["clean", (r: Readings) => (r.clean = took({ clean: false, entries: 3 }))],
    ["holders", (r: Readings) => (r.holders = took([{ pid: "1", command: "zsh", path: "/w/one" }]))],
    ["age", (r: Readings) => (r.age = took({ newestMtimeMs: 2, scanned: 1, stale: false }))],
  ])("a measured negative on %s is IN_USE, not ABANDONED and not UNMEASURED", (_name, spoil) => {
    const r = allAbandonedWard();
    spoil(r);
    expect(unmeasuredReadings(r)).toEqual([]);
    expect(verdictFor(RECORD, r)).toBe("IN_USE");
  });

  test("the main checkout and a locked worktree are IN_USE before any reading is consulted", () => {
    const r = allAbandonedWard();
    r.clean = couldNotRead("unreadable");
    expect(verdictFor({ ...RECORD, isMain: true }, r)).toBe("IN_USE");
    expect(verdictFor({ ...RECORD, locked: true, lockReason: "held by sec-900" }, r)).toBe("IN_USE");
    expect(decidedWithoutReadings(RECORD)).toBeNull();
    expect(decidedWithoutReadings({ ...RECORD, isMain: true })).toBe("main checkout");
    expect(decidedWithoutReadings({ ...RECORD, locked: true, lockReason: "sec-900" }))
      .toBe("locked: sec-900");
  });

  test("an unmeasured reading on a settled row is counted and named, not silently dropped", () => {
    const result = census(
      [
        { ...RECORD, path: "/w/main", isMain: true },
        { ...RECORD, path: "/w/locked", locked: true, lockReason: "claude agent pid 5431" },
      ],
      {
        repo: "/w",
        olderThanMs: 86400000,
        maxEntries: 20000,
        nowMs: Date.now(),
        pulls: couldNotRead<PullRequest[]>("not consulted"),
        lsof: took("p1\ncbun\nn/nowhere\n"),
      },
    );
    // Both rows carry unmeasured readings and both are IN_USE, so the two
    // totals disagree on purpose — and the summary says why rather than
    // leaving a reader to reconcile them.
    expect(result.counts.unmeasured).toBe(0);
    expect(result.counts.inUse).toBe(2);
    expect(result.unmeasuredByReading.merge).toBe(2);
    expect(result.counts.unmeasuredButSettled).toBe(2);
    expect(renderTable(result)).toContain("2 of them on rows settled as IN_USE");
  });
});

/* ------------------------------------------------------------------ *
 * Trap one: a deleted directory's `git status` is empty
 * ------------------------------------------------------------------ */

describe("an empty git status in a directory that is gone is not an empty git status", () => {
  test("the raw command prints nothing, and the reading still refuses", () => {
    const { root, live, gone } = repoWithWorktrees();
    expect(cleanReading(live).measured).toBe(true);
    expect((cleanReading(live) as { value: { clean: boolean } }).value.clean).toBe(true);

    rmSync(gone, { recursive: true, force: true });

    // The control: what the bare command actually produces for a vanished
    // worktree. Empty stdout — indistinguishable from a pristine tree by
    // output alone, which is the whole defect.
    let stdout = "sentinel";
    try {
      stdout = execFileSync("git", ["--no-optional-locks", "-C", gone, "status", "--porcelain"], {
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      stdout = String((e as { stdout?: string }).stdout ?? "");
    }
    expect(stdout.trim()).toBe("");

    const reading = cleanReading(gone);
    expect(reading.measured).toBe(false);
    expect((reading as { why: string }).why).toContain("git status failed");

    // And end to end: git now calls it prunable, and the row is UNMEASURED.
    const records = parseWorktreeList(git(root, "worktree", "list", "--porcelain"));
    const row = censusOf(records, root).rows.find(r => r.path.endsWith(gone.split("/").pop() as string));
    expect(row, "the deleted worktree is still registered and must appear").toBeDefined();
    expect((row as { verdict: string }).verdict).toBe("UNMEASURED");
  });

  test("the prune warning names every directory that is gone, not just one", () => {
    const records: WorktreeRecord[] = [
      { ...RECORD, path: "/w/a", isMain: true },
      { ...RECORD, path: "/w/b", prunable: true, prunableReason: "gitdir file points to non-existent location" },
      { ...RECORD, path: "/w/c", prunable: true, prunableReason: "gitdir file points to non-existent location" },
    ];
    const warnings = pruneWarnings(records);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("/w/b");
    expect(warnings[0]).toContain("/w/c");
    expect(warnings[0]).toContain("not just yours");
    expect(pruneWarnings([{ ...RECORD }])).toEqual([]);
  });
});

/** A census over real records with a synthetic lsof and no pull requests. */
function censusOf(records: WorktreeRecord[], repo: string, pulls?: PullRequest[]) {
  return census(records, {
    repo,
    olderThanMs: 86400000,
    maxEntries: 20000,
    nowMs: Date.now(),
    pulls: pulls ? took(pulls) : couldNotRead<PullRequest[]>("not consulted"),
    lsof: took("p1\ncbun\nn/nowhere/at/all\n"),
  });
}

/* ------------------------------------------------------------------ *
 * #3471: rungate's own .rungate/ is scratch state, not a person's work
 * ------------------------------------------------------------------ */

describe("an ignored .rungate/ beside node_modules/ does not hold a finished worktree (#3471)", () => {
  function worktreeIgnoring() {
    const root = scratchDir("ignored-work");
    git(root, "init", "-q", "-b", "main");
    writeFileSync(join(root, ".gitignore"), "node_modules/\n.rungate/\n.env.local\n");
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    git(root, "add", "-A");
    git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base");
    const wt = join(root, "..", `wt-ignored-${Date.now()}-${fixtureSeq++}`);
    scratch.push(wt);
    git(root, "worktree", "add", "-q", "-b", "feature/ignored", wt);
    mkdirSync(join(wt, ".rungate"));
    writeFileSync(join(wt, ".rungate", "conformity-findings.json"), "{}\n");
    mkdirSync(join(wt, "node_modules"));
    writeFileSync(join(wt, "node_modules", "pkg.json"), "x\n");
    return wt;
  }

  test("only .rungate/ and node_modules/ ignored: reads clean, zero entries", () => {
    const wt = worktreeIgnoring();
    const reading = cleanReading(wt);
    expect(reading.measured).toBe(true);
    expect((reading as { value: { clean: boolean; entries: number } }).value).toEqual({ clean: true, entries: 0 });
  });

  test("the same worktree plus an ignored .env.local still holds work", () => {
    const wt = worktreeIgnoring();
    writeFileSync(join(wt, ".env.local"), "SECRET=1\n");
    const reading = cleanReading(wt);
    expect(reading.measured).toBe(true);
    const value = (reading as { value: { clean: boolean; entries: number; ignoredHeld?: string[] } }).value;
    expect(value.clean).toBe(false);
    expect(value.entries).toBe(0);
    expect(value.ignoredHeld).toEqual([".env.local"]);
  });

  for (const rel of [
    "fresh-eyes-transcripts/run-1.json",
    "fresh-eyes-results.json",
    "test-brief-transcripts/t1/a.json",
    "rule-health-history/2026-12-01.json",
    "compliance-iterations.json",
    "audit-compliance.json",
    "some-unlisted-record.json",
  ]) {
    test(`.rungate/${rel} still holds the worktree (#3471 round 3: allowlist)`, () => {
      const wt = worktreeIgnoring();
      mkdirSync(join(wt, ".rungate", ...rel.split("/").slice(0, -1)), { recursive: true });
      writeFileSync(join(wt, ".rungate", rel), "{}\n");
      expect(holdsIgnoredWork(wt).length).toBeGreaterThan(0);
    });
  }

  test("a node_modules SYMLINK beside .rungate/ does not hold the worktree (#3471 round 2)", () => {
    const wt = worktreeIgnoring();
    rmSync(join(wt, "node_modules"), { recursive: true });
    symlinkSync(tmpdir(), join(wt, "node_modules"));
    expect(holdsIgnoredWork(wt)).toEqual([]);
  });

  test("an ignored FILE named .rungate still holds the worktree (#3471 round 1)", () => {
    const wt = worktreeIgnoring();
    rmSync(join(wt, ".rungate"), { recursive: true });
    writeFileSync(join(wt, ".rungate"), "notes\n");
    writeFileSync(join(wt, ".gitignore"), "node_modules/\n.rungate\n");
    expect(holdsIgnoredWork(wt).length).toBeGreaterThan(0);
  });

  test("a failed listing still reads as holding some", () => {
    expect(holdsIgnoredWork(join(tmpdir(), `no-such-dir-${Date.now()}`)).length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ *
 * #3761: nested node_modules, empty ignored directories, and a reason that
 * names the reading that held the tree
 * ------------------------------------------------------------------ */

describe("an ignored-file hold is named, and rebuilt or empty ignored paths do not hold (#3761)", () => {
  function worktreeWith(ignore: string, rebuiltIgnored?: string[], trackedClaude = false) {
    const root = scratchDir("ignored-3761");
    git(root, "init", "-q", "-b", "main");
    writeFileSync(join(root, ".gitignore"), ignore);
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    // As in a consumer: a tracked file in .claude/ keeps git listing the ignored file by name.
    if (trackedClaude) { mkdirSync(join(root, ".claude"), { recursive: true }); writeFileSync(join(root, ".claude", "settings.json"), "{}\n"); }
    // A tracked file in dashboard/ keeps git from collapsing it to one `dashboard/` entry, as in DDB.
    mkdirSync(join(root, "dashboard"), { recursive: true });
    writeFileSync(join(root, "dashboard", "package.json"), "{}\n");
    if (rebuiltIgnored) {
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(
        join(root, ".claude", "rungate", "config.json"),
        JSON.stringify({ worktrees: { rebuiltIgnored } }),
      );
    }
    git(root, "add", "-A");
    git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base");
    const wt = join(root, "..", `wt-3761-${Date.now()}-${fixtureSeq++}`);
    scratch.push(wt);
    git(root, "worktree", "add", "-q", "-b", `feature/3761-${fixtureSeq}`, wt);
    return wt;
  }
  const valueOf = (wt: string) =>
    (cleanReading(wt) as { value: { clean: boolean; entries: number; ignoredHeld?: string[] } }).value;

  test("a tree holding only dashboard/node_modules/ reads clean", () => {
    const wt = worktreeWith("node_modules/\n");
    mkdirSync(join(wt, "dashboard", "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(wt, "dashboard", "node_modules", "pkg", "i.js"), "x\n");
    expect(holdsIgnoredWork(wt)).toEqual([]);
    expect(valueOf(wt)).toEqual({ clean: true, entries: 0 });
  });

  test("a nested node_modules SYMLINK reads clean", () => {
    const wt = worktreeWith("node_modules\n");
    symlinkSync(tmpdir(), join(wt, "dashboard", "node_modules"));
    expect(holdsIgnoredWork(wt)).toEqual([]);
  });

  test("an empty ignored data/cache/ reads clean", () => {
    const wt = worktreeWith("data/\n");
    mkdirSync(join(wt, "data", "cache"), { recursive: true });
    expect(valueOf(wt)).toEqual({ clean: true, entries: 0 });
  });

  test("an ignored directory holding a file is not empty: it holds, by name", () => {
    const wt = worktreeWith("data/\n");
    mkdirSync(join(wt, "data", "cache"), { recursive: true });
    writeFileSync(join(wt, "data", "cache", "keep.json"), "{}\n");
    expect(holdsIgnoredWork(wt)).toEqual(["data/"]);
  });

  test("an ignored .env.local is kept, named as an ignored-file hold and not as a change", () => {
    const wt = worktreeWith("node_modules/\n.env.local\n");
    mkdirSync(join(wt, "dashboard", "node_modules"), { recursive: true });
    writeFileSync(join(wt, ".env.local"), "SECRET=1\n");
    expect(valueOf(wt)).toEqual({ clean: false, entries: 0, ignoredHeld: [".env.local"] });
  });

  test("evidenceFor says `ignored files held: .env.local`, not `1 uncommitted change(s)`", () => {
    const wt = worktreeWith(".env.local\n");
    writeFileSync(join(wt, ".env.local"), "SECRET=1\n");
    const readings = { ...allAbandonedWard(), clean: cleanReading(wt) } as Readings;
    const why = evidenceFor(RECORD, readings).join(" | ");
    expect(why).toContain("ignored files held: .env.local");
    expect(why).not.toContain("uncommitted change");
  });

  test("evidenceFor still says `N uncommitted change(s)` for a git status entry", () => {
    const wt = worktreeWith("node_modules/\n");
    writeFileSync(join(wt, "new.ts"), "x\n");
    const readings = { ...allAbandonedWard(), clean: cleanReading(wt) } as Readings;
    expect(evidenceFor(RECORD, readings).join(" | ")).toContain("1 uncommitted change(s)");
  });

  test("worktrees.rebuiltIgnored lets test-results/x.json pass", () => {
    const wt = worktreeWith("test-results/\n", ["test-results/"]);
    mkdirSync(join(wt, "test-results"));
    writeFileSync(join(wt, "test-results", "x.json"), "{}\n");
    expect(valueOf(wt)).toEqual({ clean: true, entries: 0 });
  });

  // #3989: rungate's own committed config names what a run here rebuilds. The two
  // paths are read from that file (never restated), so dropping an entry from it
  // turns the first case red, and widening it past them turns the second red.
  test("#3989: rungate's committed config passes a tree whose only ignored files are its rebuilt scratch", () => {
    const rebuilt = configuredRebuiltIgnored(ROOT);
    expect(rebuilt).toContain("gates/.gate-salt");
    expect(rebuilt).toContain("test/fixtures/behavioral-test-tmp/");
    const wt = worktreeWith("gates/.gate-salt\ntest/fixtures/behavioral-test-tmp/\nextra.log\n", rebuilt);
    // As in rungate: tracked files beside them keep git from collapsing each to `gates/` or `test/`.
    mkdirSync(join(wt, "gates"), { recursive: true });
    mkdirSync(join(wt, "test", "fixtures"), { recursive: true });
    writeFileSync(join(wt, "gates", "g.ts"), "export {};\n");
    writeFileSync(join(wt, "test", "fixtures", "f.json"), "{}\n");
    git(wt, "add", "-A");
    git(wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "tracked");
    writeFileSync(join(wt, "gates", ".gate-salt"), "salt\n");
    mkdirSync(join(wt, "test", "fixtures", "behavioral-test-tmp"), { recursive: true });
    writeFileSync(join(wt, "test", "fixtures", "behavioral-test-tmp", "t.json"), "{}\n");
    expect(valueOf(wt)).toEqual({ clean: true, entries: 0 });
    // Any other ignored file still holds, named: the config did not widen to everything.
    writeFileSync(join(wt, "extra.log"), "mine\n");
    expect(holdsIgnoredWork(wt)).toEqual(["extra.log"]);
  });

  // #3989 review: the exemptions come from the primary checkout, not the judged tree.
  test("#3989: a config committed on the judged branch cannot exempt its own ignored file", () => {
    const wt = worktreeWith(".env.local\n");
    mkdirSync(join(wt, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(wt, ".claude", "rungate", "config.json"), JSON.stringify({ worktrees: { rebuiltIgnored: [".env.local"] } }));
    writeFileSync(join(wt, ".env.local"), "secret\n");
    git(wt, "add", "-A");
    git(wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "self-exempt");
    expect(holdsIgnoredWork(wt)).toEqual([".env.local"]);
  });

  test("#3989: a worktree whose own config predates the entry still reads the primary checkout's", () => {
    const wt = worktreeWith("scratch.tmp\n", ["scratch.tmp"]);
    writeFileSync(join(wt, "scratch.tmp"), "x\n");
    // The worktree was cut after the entry was committed; delete it there to model an older branch.
    rmSync(join(wt, ".claude", "rungate"), { recursive: true, force: true });
    expect(holdsIgnoredWork(wt)).toEqual([]);
  });

  test("without rebuiltIgnored the same test-results/x.json holds", () => {
    const wt = worktreeWith("test-results/\n");
    mkdirSync(join(wt, "test-results"));
    writeFileSync(join(wt, "test-results", "x.json"), "{}\n");
    expect(holdsIgnoredWork(wt)).toEqual(["test-results/"]);
  });

  test("a configured prefix does not widen to a sibling that merely starts with the same letters", () => {
    const wt = worktreeWith("test-results/\ntest-results-notes/\n", ["test-results/"]);
    mkdirSync(join(wt, "test-results-notes"));
    writeFileSync(join(wt, "test-results-notes", "n.txt"), "mine\n");
    expect(holdsIgnoredWork(wt)).toEqual(["test-results-notes/"]);
  });

  test("a malformed rebuiltIgnored (absolute, `..`, non-string) names nothing", () => {
    const wt = worktreeWith("data/\nother/\n", ["/", "..", "", "../data", 7 as unknown as string, "other"]);
    mkdirSync(join(wt, "data"));
    writeFileSync(join(wt, "data", "x"), "x\n");
    mkdirSync(join(wt, "other"));
    writeFileSync(join(wt, "other", "y"), "y\n");
    // The valid `other` entry is honoured and every malformed one is dropped: the
    // filter ran, and it did not drop everything.
    expect(holdsIgnoredWork(wt)).toEqual(["data/"]);
  });

  test("an ignored regular FILE named node_modules at depth still holds (somebody's notes)", () => {
    const wt = worktreeWith("node_modules\n");
    writeFileSync(join(wt, "dashboard", "node_modules"), "notes\n");
    expect(holdsIgnoredWork(wt)).toEqual(["dashboard/node_modules"]);
  });

  test("an ignored directory holding a symlink or a deep file is not empty", () => {
    const wt = worktreeWith("data/\n");
    mkdirSync(join(wt, "data", "a", "b"), { recursive: true });
    symlinkSync(tmpdir(), join(wt, "data", "a", "b", "link"));
    expect(holdsIgnoredWork(wt)).toEqual(["data/"]);
  });

  test("a config that cannot be read makes the reading UNMEASURED, never clean", () => {
    // `.claude/` is ignored here so the broken config is invisible to `git status`
    // and the ignored-file reading, which is the one that reads it, is reached.
    const wt = worktreeWith("data/\n.claude/\n");
    mkdirSync(join(wt, "data"));
    writeFileSync(join(wt, "data", "x"), "x\n");
    // The exemptions are read from the primary checkout (#3989), so that is where it breaks.
    const primary = dirname(git(wt, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    mkdirSync(join(primary, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(primary, ".claude", "rungate", "config.json"), "{not json");
    const reading = cleanReading(wt);
    expect(reading.measured).toBe(false);
  });

  // #3892: a file `rungate scaffold` regenerates whole holds no worktree.
  test("#3892: an ignored .claude/scaffold-profile.json alone reads clean", () => {
    const wt = worktreeWith(".claude/scaffold-profile.json\n", undefined, true);
    mkdirSync(join(wt, ".claude"), { recursive: true });
    writeFileSync(join(wt, ".claude", "scaffold-profile.json"), "{}\n");
    expect(holdsIgnoredWork(wt)).toEqual([]);
    expect(valueOf(wt)).toEqual({ clean: true, entries: 0 });
  });

  test("#3892: beside a .env.local it still holds, naming .env.local only", () => {
    const wt = worktreeWith(".claude/scaffold-profile.json\n.env.local\n", undefined, true);
    mkdirSync(join(wt, ".claude"), { recursive: true });
    writeFileSync(join(wt, ".claude", "scaffold-profile.json"), "{}\n");
    writeFileSync(join(wt, ".env.local"), "SECRET=1\n");
    expect(holdsIgnoredWork(wt)).toEqual([".env.local"]);
  });

  test("#3892: an ignored file matching a GLOB entry (.claude/rules/*.md) still holds", () => {
    const wt = worktreeWith(".claude/rules/\n");
    mkdirSync(join(wt, ".claude", "rules"), { recursive: true });
    writeFileSync(join(wt, ".claude", "rules", "notes.md"), "mine\n");
    expect(holdsIgnoredWork(wt).length).toBeGreaterThan(0);
  });

  test("#3892: an ignored file under a non-regenerate strategy still holds", () => {
    const wt = worktreeWith("AGENTS.md\n");
    writeFileSync(join(wt, "AGENTS.md"), "mine\n");
    expect(holdsIgnoredWork(wt)).toEqual(["AGENTS.md"]);
  });

  test("#3892: the pass set is read from OWNED_FILES: literal regenerate rows only", () => {
    const passes = regeneratedLiteralPaths();
    expect(passes.has(".claude/scaffold-profile.json")).toBe(true);
    for (const p of passes) {
      expect(p).not.toMatch(/[*?[{]/);
      expect(OWNED_FILES.find(o => o.path === p)?.strategy).toBe("regenerate");
    }
    for (const o of OWNED_FILES) {
      expect(passes.has(o.path)).toBe(o.strategy === "regenerate" && !/[*?[{]/.test(o.path));
    }
  });

  test("#3892: a regenerate entry added to the registry passes with no census edit", () => {
    const wt = worktreeWith("newly-generated.json\n");
    writeFileSync(join(wt, "newly-generated.json"), "{}\n");
    expect(holdsIgnoredWork(wt)).toEqual(["newly-generated.json"]);
    const added = regeneratedLiteralPaths([
      ...OWNED_FILES,
      { path: "newly-generated.json", strategy: "regenerate", customize: "x", avoid: "x" },
    ]);
    expect(holdsIgnoredWork(wt, undefined, added)).toEqual([]);
  });

  test("#3892: a consumer whose config names nothing still gets the pass", () => {
    const wt = worktreeWith(".claude/scaffold-profile.json\n", [], true);
    mkdirSync(join(wt, ".claude"), { recursive: true });
    writeFileSync(join(wt, ".claude", "scaffold-profile.json"), "{}\n");
    expect(holdsIgnoredWork(wt)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ *
 * Trap two: a squash merge destroys ancestry
 * ------------------------------------------------------------------ */

describe("the merge reading asks for an identity, never for ancestry", () => {
  test("the control: after a real squash merge, the branch head is NOT an ancestor of main", () => {
    const { root, head, main } = repoWithSquashMerge();
    let isAncestor = true;
    try {
      execFileSync("git", ["-C", root, "merge-base", "--is-ancestor", head, main], {
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      isAncestor = false;
    }
    // Every byte of `feature` is on main, and ancestry says otherwise. A
    // guard built on this would fire on every squash merge this repo makes.
    expect(isAncestor).toBe(false);
    expect(git(root, "show", "main:a.ts")).toBe("export const a = 2;");
  });

  test("the script contains no ancestry question at all", () => {
    const src = codeOnly(readFileSync(SCRIPT, "utf-8"));
    for (const banned of ["is-ancestor", "merge-base", "rev-list"]) {
      expect(src.includes(banned), `${banned} is an ancestry question and must not be here`).toBe(false);
    }
  });

  test("a merged PR at the commit the worktree holds reads MERGED", () => {
    const index = indexPullRequests([
      { number: 7, headRefName: "feature/one", headRefOid: "a".repeat(40), state: "MERGED" },
    ]);
    const reading = mergeReading(RECORD, index, "");
    expect(reading.measured).toBe(true);
    expect((reading as { value: { state: string } }).value.state).toBe("MERGED");
  });

  test("a branch that moved past its merged PR is MERGED_BUT_MOVED and never abandoned", () => {
    const index = indexPullRequests([
      { number: 7, headRefName: "feature/one", headRefOid: "b".repeat(40), state: "MERGED" },
    ]);
    const reading = mergeReading(RECORD, index, "");
    expect((reading as { value: { state: string } }).value.state).toBe("MERGED_BUT_MOVED");
    const r = allAbandonedWard();
    r.merge = reading;
    expect(verdictFor(RECORD, r)).toBe("IN_USE");
  });

  test("a later OPEN pull request outranks an older merged one on the same branch", () => {
    const index = indexPullRequests([
      { number: 7, headRefName: "feature/one", headRefOid: "a".repeat(40), state: "MERGED" },
      { number: 9, headRefName: "feature/one", headRefOid: "a".repeat(40), state: "OPEN" },
    ]);
    expect((mergeReading(RECORD, index, "") as { value: { state: string } }).value.state).toBe("OPEN");
  });

  test("no pull request list is UNMEASURED, not NO_PR", () => {
    const reading = mergeReading(RECORD, null, "gh exited 4");
    expect(reading.measured).toBe(false);
    expect((reading as { why: string }).why).toContain("gh exited 4");
    const absent = mergeReading(RECORD, indexPullRequests([]), "");
    expect((absent as { value: { state: string } }).value.state).toBe("NO_PR");
  });

  test("a detached worktree has no branch to be merged, and says so", () => {
    const detached = { ...RECORD, branch: null, detached: true };
    const reading = mergeReading(detached, indexPullRequests([]), "");
    expect((reading as { value: { state: string } }).value.state).toBe("DETACHED");
    const r = allAbandonedWard();
    r.merge = reading;
    expect(verdictFor(detached, r)).toBe("IN_USE");
  });
});

/* ------------------------------------------------------------------ *
 * #4120: a head that moved only through clean merges of the base still reads merged
 * ------------------------------------------------------------------ */

describe("#4120: a head that moved past the merged PR head only through clean merges of origin/main reads MERGED", () => {
  const ID = ["-c", "user.email=t@t", "-c", "user.name=t"];
  const commit = (root: string, msg: string) => git(root, ...ID, "commit", "-q", "-am", msg);

  /**
   * `main` and `feature` forked at one commit; `feature` has commit H (the
   * head GitHub merged); main then moves on, in `a.ts` when `conflict` is set
   * (so a merge of it needs a resolution) and in `b.ts` otherwise.
   */
  function fixture(conflict: boolean) {
    const root = scratchDir("clean-merge");
    git(root, "init", "-q", "-b", "main");
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "b.ts"), "export const b = 1;\n");
    git(root, "add", "-A");
    git(root, ...ID, "commit", "-q", "-m", "base");
    git(root, "checkout", "-q", "-b", "feature");
    writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
    commit(root, "feature");
    const merged = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", "main");
    writeFileSync(join(root, conflict ? "a.ts" : "b.ts"), conflict ? "export const a = 3;\n" : "export const b = 2;\n");
    commit(root, "main moves on");
    git(root, "update-ref", "refs/remotes/origin/main", "main");
    git(root, "checkout", "-q", "feature");
    return { root, merged };
  }

  const stateOf = (root: string, merged: string) => {
    const record: WorktreeRecord = { ...RECORD, path: root, head: git(root, "rev-parse", "HEAD") };
    const index = indexPullRequests([{ number: 7, headRefName: "feature/one", headRefOid: merged, state: "MERGED" }]);
    const reading = mergeReading(record, index, "");
    expect(reading.measured).toBe(true);
    return (reading as { value: { state: string } }).value.state;
  };

  test("the control: HEAD at the merged head reads MERGED", () => {
    const { root, merged } = fixture(false);
    expect(stateOf(root, merged)).toBe("MERGED");
  });

  test("a clean merge of origin/main on top of the merged head reads MERGED", () => {
    const { root, merged } = fixture(false);
    git(root, ...ID, "merge", "-q", "--no-edit", "main");
    expect(git(root, "show", "--cc", "--format=", "HEAD")).toBe("");
    expect(stateOf(root, merged)).toBe("MERGED");
  });

  test("two clean merges in a row read MERGED", () => {
    const { root, merged } = fixture(false);
    git(root, ...ID, "merge", "-q", "--no-edit", "main");
    git(root, "checkout", "-q", "main");
    writeFileSync(join(root, "b.ts"), "export const b = 3;\n");
    commit(root, "main moves again");
    git(root, "update-ref", "refs/remotes/origin/main", "main");
    git(root, "checkout", "-q", "feature");
    git(root, ...ID, "merge", "-q", "--no-edit", "main");
    expect(stateOf(root, merged)).toBe("MERGED");
  });

  test("a merge that needed a conflict resolution stays MERGED_BUT_MOVED", () => {
    const { root, merged } = fixture(true);
    try {
      git(root, ...ID, "merge", "-q", "--no-edit", "main");
    } catch {
      /* the conflict is the point */
    }
    writeFileSync(join(root, "a.ts"), "export const a = 99; // neither side\n");
    git(root, "add", "-A");
    git(root, ...ID, "commit", "-q", "--no-edit");
    expect(git(root, "show", "--cc", "--format=", "HEAD")).not.toBe("");
    expect(stateOf(root, merged)).toBe("MERGED_BUT_MOVED");
  });

  test("a conflict resolved by taking one side wholesale stays MERGED_BUT_MOVED", () => {
    const { root, merged } = fixture(true);
    try {
      git(root, ...ID, "merge", "-q", "--no-edit", "main");
    } catch {
      /* the conflict is the point */
    }
    git(root, "checkout", "--ours", "a.ts");
    git(root, "add", "-A");
    git(root, ...ID, "commit", "-q", "--no-edit");
    // --cc omits a result equal to one parent, so it cannot see this resolution.
    expect(git(root, "show", "--cc", "--format=", "HEAD")).toBe("");
    expect(stateOf(root, merged)).toBe("MERGED_BUT_MOVED");
  });

  test("a merge with -s ours, discarding origin/main's change, stays MERGED_BUT_MOVED", () => {
    const { root, merged } = fixture(false);
    git(root, ...ID, "merge", "-q", "--no-edit", "-s", "ours", "main");
    expect(git(root, "show", "--cc", "--format=", "HEAD")).toBe("");
    expect(stateOf(root, merged)).toBe("MERGED_BUT_MOVED");
  });

  test("a clean merge followed by one ordinary commit stays MERGED_BUT_MOVED", () => {
    const { root, merged } = fixture(false);
    git(root, ...ID, "merge", "-q", "--no-edit", "main");
    writeFileSync(join(root, "c.ts"), "export const c = 1;\n");
    git(root, "add", "-A");
    git(root, ...ID, "commit", "-q", "-m", "after the merge");
    expect(stateOf(root, merged)).toBe("MERGED_BUT_MOVED");
  });

  test("an ordinary commit followed by a clean merge stays MERGED_BUT_MOVED", () => {
    const { root, merged } = fixture(false);
    writeFileSync(join(root, "c.ts"), "export const c = 1;\n");
    git(root, "add", "-A");
    git(root, ...ID, "commit", "-q", "-m", "before the merge");
    git(root, ...ID, "merge", "-q", "--no-edit", "main");
    expect(stateOf(root, merged)).toBe("MERGED_BUT_MOVED");
  });

  test("a clean merge whose other parent is not on origin/main stays MERGED_BUT_MOVED", () => {
    const { root, merged } = fixture(false);
    git(root, "checkout", "-q", "-b", "side", "main");
    writeFileSync(join(root, "d.ts"), "export const d = 1;\n");
    git(root, "add", "-A");
    git(root, ...ID, "commit", "-q", "-m", "only on side");
    git(root, "checkout", "-q", "feature");
    git(root, ...ID, "merge", "-q", "--no-edit", "side");
    expect(git(root, "show", "--cc", "--format=", "HEAD")).toBe("");
    expect(stateOf(root, merged)).toBe("MERGED_BUT_MOVED");
  });

  test("with no origin/main to compare against, a merge is not read as clean", () => {
    const { root, merged } = fixture(false);
    git(root, ...ID, "merge", "-q", "--no-edit", "main");
    git(root, "update-ref", "-d", "refs/remotes/origin/main");
    expect(stateOf(root, merged)).toBe("MERGED_BUT_MOVED");
  });
});

/* ------------------------------------------------------------------ *
 * #4236: the merged head moved past HEAD through clean merges on the remote
 * ------------------------------------------------------------------ */

describe("#4236: a head the merged PR head moved past only through clean merges of origin/main reads MERGED", () => {
  const ID = ["-c", "user.email=t@t", "-c", "user.name=t"];
  const commit = (root: string, msg: string) => git(root, ...ID, "commit", "-q", "-am", msg);

  /**
   * `src` plays GitHub: main and `feature` (one commit, H) forked, main moved on
   * (in a.ts when `conflict`, else b.ts). `root` is cloned from it then, so it
   * holds H as origin/feature and the moved main as origin/main, and sits at H.
   * What `src` does to `feature` afterwards, `root` has not fetched.
   */
  function fixture(conflict: boolean) {
    const src = scratchDir("reverse-src");
    git(src, "init", "-q", "-b", "main");
    writeFileSync(join(src, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(src, "b.ts"), "export const b = 1;\n");
    git(src, "add", "-A");
    git(src, ...ID, "commit", "-q", "-m", "base");
    git(src, "checkout", "-q", "-b", "feature");
    writeFileSync(join(src, "a.ts"), "export const a = 2;\n");
    commit(src, "feature");
    git(src, "checkout", "-q", "main");
    writeFileSync(join(src, conflict ? "a.ts" : "b.ts"), conflict ? "export const a = 3;\n" : "export const b = 2;\n");
    commit(src, "main moves on");
    const root = join(scratchDir("reverse-wt"), "clone");
    execFileSync("git", ["clone", "-q", src, root], { stdio: "pipe" });
    git(root, "checkout", "-q", "-B", "feature", "origin/feature");
    git(src, "checkout", "-q", "feature"); // after the clone, so origin/HEAD is main
    return { src, root };
  }

  /** What GitHub's update-branch does on `feature`: merge main in. */
  const updateBranch = (src: string, ...flags: string[]) => {
    try {
      git(src, ...ID, "merge", "-q", "--no-edit", ...flags, "main");
    } catch {
      /* a conflict is the point where a case asks for one */
    }
  };
  const tip = (src: string) => git(src, "rev-parse", "HEAD");

  const stateOf = (root: string, merged: string) => {
    const record: WorktreeRecord = { ...RECORD, path: root, branch: "feature", head: git(root, "rev-parse", "HEAD") };
    const index = indexPullRequests([{ number: 7, headRefName: "feature", headRefOid: merged, state: "MERGED" }]);
    const reading = mergeReading(record, index, "");
    expect(reading.measured).toBe(true);
    return (reading as { value: { state: string } }).value.state;
  };

  test("a clean merge of main added on the remote, not yet fetched, reads MERGED", () => {
    const { src, root } = fixture(false);
    updateBranch(src);
    const merged = tip(src);
    expect(git(src, "show", "--cc", "--format=", merged)).toBe("");
    expect(() => git(root, "cat-file", "-e", `${merged}^{commit}`)).toThrow();
    expect(stateOf(root, merged)).toBe("MERGED");
    // the one commit was fetched to read it
    expect(git(root, "cat-file", "-t", merged)).toBe("commit");
    // ...and the worktree's gitdir gained no FETCH_HEAD: objects only
    expect(existsSync(join(root, ".git", "FETCH_HEAD"))).toBe(false);
  });

  test("a clean merge of a main commit newer than the worktree's last fetch reads MERGED, with no ref or FETCH_HEAD written", () => {
    const { src, root } = fixture(false);
    git(src, "checkout", "-q", "main");
    writeFileSync(join(src, "b.ts"), "export const b = 5;\n");
    commit(src, "main moves after the clone");
    git(src, "checkout", "-q", "feature");
    updateBranch(src);
    const merged = tip(src);
    expect(git(src, "show", "--cc", "--format=", merged)).toBe("");
    const mainBefore = git(root, "rev-parse", "refs/remotes/origin/main");
    const newMain = git(src, "rev-parse", "main");
    expect(() => git(root, "cat-file", "-e", `${newMain}^{commit}`)).toThrow();
    // main moves once more after the merge, so the remote's tip is a commit the clone does not hold either
    git(src, "checkout", "-q", "main");
    writeFileSync(join(src, "c.ts"), "export const c = 1;\n");
    git(src, "add", "-A");
    commit(src, "main moves after the update-branch");
    expect(stateOf(root, merged)).toBe("MERGED");
    expect(git(root, "rev-parse", "refs/remotes/origin/main")).toBe(mainBefore);
    expect(existsSync(join(root, ".git", "FETCH_HEAD"))).toBe(false);
  });

  test("a merged-in side that never reached main stays MERGED_BUT_MOVED", () => {
    const { src, root } = fixture(false);
    git(src, "checkout", "-q", "-b", "side", "main");
    writeFileSync(join(src, "c.ts"), "export const c = 1;\n");
    git(src, "add", "-A");
    commit(src, "a branch that never landed");
    git(src, "checkout", "-q", "feature");
    git(src, ...ID, "merge", "-q", "--no-edit", "side");
    expect(git(src, "show", "--cc", "--format=", tip(src))).toBe("");
    const merged = tip(src);
    git(src, "checkout", "-q", "main"); // the remote's HEAD is main, which never took `side`
    expect(stateOf(root, merged)).toBe("MERGED_BUT_MOVED");
  });

  test("a main newer than the worktree's fetch that cannot be read stays MERGED_BUT_MOVED", () => {
    const { src, root } = fixture(false);
    git(src, "checkout", "-q", "main");
    writeFileSync(join(src, "b.ts"), "export const b = 5;\n");
    commit(src, "main moves after the clone");
    git(src, "checkout", "-q", "feature");
    updateBranch(src);
    const merged = tip(src);
    git(root, "remote", "set-url", "origin", join(src, "no-such-remote"));
    git(root, "fetch", "-q", join(src, ".git"), merged);
    expect(stateOf(root, merged)).toBe("MERGED_BUT_MOVED");
  });

  test("two clean merges on the remote read MERGED", () => {
    const { src, root } = fixture(false);
    updateBranch(src);
    git(src, "checkout", "-q", "main");
    writeFileSync(join(src, "b.ts"), "export const b = 3;\n");
    commit(src, "main moves again");
    git(src, "checkout", "-q", "feature");
    git(root, "fetch", "-q", "origin", "main");
    updateBranch(src);
    expect(stateOf(root, tip(src))).toBe("MERGED");
  });

  test("a merge with a conflict resolution on the remote stays MERGED_BUT_MOVED", () => {
    const { src, root } = fixture(true);
    updateBranch(src);
    writeFileSync(join(src, "a.ts"), "export const a = 99; // neither side\n");
    git(src, "add", "-A");
    git(src, ...ID, "commit", "-q", "--no-edit");
    expect(git(src, "show", "--cc", "--format=", "HEAD")).not.toBe("");
    expect(stateOf(root, tip(src))).toBe("MERGED_BUT_MOVED");
  });

  test("a merge with -s ours on the remote stays MERGED_BUT_MOVED", () => {
    const { src, root } = fixture(false);
    updateBranch(src, "-s", "ours");
    expect(stateOf(root, tip(src))).toBe("MERGED_BUT_MOVED");
  });

  test("one ordinary commit on the remote after the clean merge stays MERGED_BUT_MOVED", () => {
    const { src, root } = fixture(false);
    updateBranch(src);
    writeFileSync(join(src, "c.ts"), "export const c = 1;\n");
    git(src, "add", "-A");
    git(src, ...ID, "commit", "-q", "-m", "after the merge");
    expect(stateOf(root, tip(src))).toBe("MERGED_BUT_MOVED");
  });

  test("one ordinary commit on the remote before the clean merge stays MERGED_BUT_MOVED", () => {
    const { src, root } = fixture(false);
    writeFileSync(join(src, "c.ts"), "export const c = 1;\n");
    git(src, "add", "-A");
    git(src, ...ID, "commit", "-q", "-m", "before the merge");
    updateBranch(src);
    expect(stateOf(root, tip(src))).toBe("MERGED_BUT_MOVED");
  });

  test("a worktree holding a local commit the merged head lacks stays MERGED_BUT_MOVED", () => {
    const { src, root } = fixture(false);
    updateBranch(src);
    writeFileSync(join(root, "local.ts"), "export const local = 1;\n");
    git(root, "add", "-A");
    git(root, ...ID, "commit", "-q", "-m", "local only");
    expect(stateOf(root, tip(src))).toBe("MERGED_BUT_MOVED");
  });

  test("a merged head that cannot be fetched stays MERGED_BUT_MOVED", () => {
    const { root } = fixture(false);
    expect(stateOf(root, "b".repeat(40))).toBe("MERGED_BUT_MOVED");
  });

  test("with no origin/main to compare against, a remote merge is not read as clean", () => {
    const { src, root } = fixture(false);
    updateBranch(src);
    git(root, "update-ref", "-d", "refs/remotes/origin/main");
    git(root, "update-ref", "-d", "refs/remotes/origin/HEAD");
    expect(stateOf(root, tip(src))).toBe("MERGED_BUT_MOVED");
  });
});

/* ------------------------------------------------------------------ *
 * The process reading
 * ------------------------------------------------------------------ */

describe("who holds this directory", () => {
  test("a sibling whose name merely starts the same way is not a match", () => {
    const out = ["p10", "czsh", "n/w/one/src/a.ts", "p11", "cbun", "n/w/onetwo/b.ts"].join("\n");
    const held = holdersByRoot(out, ["/w/one", "/w/onetwo"]);
    expect(held.get("/w/one")?.map(h => h.pid)).toEqual(["10"]);
    expect(held.get("/w/onetwo")?.map(h => h.pid)).toEqual(["11"]);
  });

  test("the deepest containing root wins, so a nested worktree is not credited to its parent", () => {
    const out = ["p10", "czsh", "n/w/one/inner/a.ts"].join("\n");
    const held = holdersByRoot(out, ["/w/one", "/w/one/inner"]);
    expect(held.has("/w/one")).toBe(false);
    expect(held.get("/w/one/inner")?.map(h => h.pid)).toEqual(["10"]);
  });

  test("the root itself counts — a shell whose cwd IS the worktree holds it", () => {
    const held = holdersByRoot(["p10", "czsh", "n/w/one"].join("\n"), ["/w/one"]);
    expect(held.get("/w/one")?.[0].command).toBe("zsh");
  });

  test("a real process holding a real file is found by the real lsof", () => {
    const dir = scratchDir("held");
    const file = join(dir, "holdme.txt");
    writeFileSync(file, "x\n");
    const child = Bun.spawn(["/bin/sh", "-c", `exec 9<"${file}"; sleep 30`], {
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      // Give the child a moment to reach the exec.
      execFileSync("/bin/sleep", ["1"]);
      const out = readLsof();
      expect(out.measured, `lsof could not be read: ${(out as { why?: string }).why}`).toBe(true);
      const roots = [realpathSync(dir)];
      const held = holdersByRoot((out as { value: string }).value, roots);
      expect(held.get(roots[0]) ?? [], "the open descriptor was not seen").not.toHaveLength(0);
    } finally {
      child.kill();
    }
  });

  test("an lsof killed by a signal mid-listing is UNMEASURED, not a shorter listing", () => {
    const bin = scratchDir("lsof");
    writeFileSync(join(bin, "lsof"), "#!/bin/sh\nprintf 'p1\\ncsh\\nn/x\\n'\nkill -9 $$\n");
    chmodSync(join(bin, "lsof"), 0o755);
    const out = JSON.parse(execFileSync(
      "bun",
      ["-e", `import { readLsof } from ${JSON.stringify(SCRIPT)}; console.log(JSON.stringify(readLsof()))`],
      { encoding: "utf-8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
    ));
    expect(out.measured).toBe(false);
    expect(out.why).toContain("killed by SIGKILL");
  });

  test("empty lsof output is UNMEASURED — no running system has no open files", () => {
    const reading = holdersByRoot("", ["/w/one"]);
    expect(reading.size).toBe(0);
    // And the real reader refuses the same emptiness rather than returning it.
    const r = allAbandonedWard();
    r.holders = couldNotRead("lsof produced no output at all, which no running system does");
    expect(verdictFor(RECORD, r)).toBe("UNMEASURED");
  });
});

/* ------------------------------------------------------------------ *
 * The age reading
 * ------------------------------------------------------------------ */

describe("how recently was anything under it modified", () => {
  const now = Date.now();

  test("a recent file makes the worktree not stale, however old the directory is", () => {
    const dir = scratchDir("age");
    mkdirSync(join(dir, "deep", "deeper"), { recursive: true });
    writeFileSync(join(dir, "deep", "deeper", "fresh.ts"), "x\n");
    const old = (now - 30 * 86400000) / 1000;
    utimesSync(dir, old, old);
    utimesSync(join(dir, "deep"), old, old);
    const reading = ageReading(dir, now, 7 * 86400000, 20000);
    expect(reading.measured).toBe(true);
    expect((reading as { value: { stale: boolean } }).value.stale).toBe(false);
  });

  test("an old tree is stale", () => {
    const dir = scratchDir("age-old");
    writeFileSync(join(dir, "a.ts"), "x\n");
    const old = (now - 30 * 86400000) / 1000;
    utimesSync(join(dir, "a.ts"), old, old);
    utimesSync(dir, old, old);
    const reading = ageReading(dir, now, 7 * 86400000, 20000);
    expect((reading as { value: { stale: boolean } }).value.stale).toBe(true);
  });

  test("a truncated walk is UNMEASURED, because a partial walk can only under-report recency", () => {
    const dir = scratchDir("age-big");
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `f${i}.ts`), "x\n");
    const old = (now - 30 * 86400000) / 1000;
    utimesSync(dir, old, old);
    const reading = ageReading(dir, now, 7 * 86400000, 2);
    expect(reading.measured).toBe(false);
    expect((reading as { why: string }).why).toContain("truncated walk");
  });

  test("a directory that is not there is UNMEASURED, not infinitely old", () => {
    const reading = ageReading(join(tmpdir(), `rg-1021-absent-${Date.now()}`), now, 1, 20000);
    expect(reading.measured).toBe(false);
    expect((reading as { why: string }).why).toContain("cannot stat");
  });

  test("node_modules and .git are skipped, so our own git status is not what we measure", () => {
    const dir = scratchDir("age-skip");
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, ".git", "index"), "x\n");
    writeFileSync(join(dir, "node_modules", "pkg.json"), "x\n");
    writeFileSync(join(dir, "a.ts"), "x\n");
    const old = (now - 30 * 86400000) / 1000;
    for (const p of [dir, join(dir, "a.ts")]) utimesSync(p, old, old);
    const reading = ageReading(dir, now, 7 * 86400000, 20000);
    expect((reading as { value: { stale: boolean; scanned: number } }).value.stale).toBe(true);
    expect((reading as { value: { scanned: number } }).value.scanned).toBe(1);
  });
});

/* ------------------------------------------------------------------ *
 * Parsing and rendering
 * ------------------------------------------------------------------ */

describe("the worktree list", () => {
  const PORCELAIN = [
    "worktree /Users/j/Projects/rungate",
    "HEAD " + "1".repeat(40),
    "branch refs/heads/main",
    "",
    "worktree /private/tmp/rg-wt-800",
    "HEAD " + "2".repeat(40),
    "detached",
    "",
    "worktree /private/tmp/rg-wt-812",
    "HEAD " + "3".repeat(40),
    "branch refs/heads/fix/812-ai-review-turn-budget",
    "locked",
    "",
    "worktree /private/tmp/rg-wt-900",
    "HEAD " + "4".repeat(40),
    "branch refs/heads/fix/900",
    "prunable gitdir file points to non-existent location",
    "",
  ].join("\n");

  test("parses every field, and a bare `locked` is still locked", () => {
    const got = parseWorktreeList(PORCELAIN);
    expect(got).toHaveLength(4);
    expect(got[0].isMain).toBe(true);
    expect(got[0].branch).toBe("main");
    expect(got[1].isMain).toBe(false);
    expect(got[1].detached).toBe(true);
    expect(got[1].branch).toBeNull();
    expect(got[2].locked).toBe(true);
    expect(got[2].lockReason).toBe("");
    expect(got[2].branch).toBe("fix/812-ai-review-turn-budget");
    expect(got[3].prunable).toBe(true);
    expect(got[3].prunableReason).toContain("non-existent");
  });

  test("only the first entry is the main checkout", () => {
    expect(parseWorktreeList(PORCELAIN).filter(r => r.isMain)).toHaveLength(1);
  });

  test("the table states the counts and refuses to imply a licence to delete", () => {
    const records = parseWorktreeList(PORCELAIN);
    const out = renderTable(censusOf(records, "/Users/j/Projects/rungate"));
    expect(out).toContain("UNMEASURED");
    expect(out).toContain("removes nothing");
    expect(out).toContain("WARNING:");
    expect(out.split("\n")[0]).toContain("VERDICT");
  });

  test("warnings is always present, so silence and nothing-to-say are different facts", () => {
    const quiet = censusOf([{ ...RECORD, isMain: true }], "/w");
    expect(Array.isArray(quiet.warnings)).toBe(true);
    expect(renderTable(quiet)).toContain("WARNING: none");
  });

  test("humanAge", () => {
    expect(humanAge(5 * 60000)).toBe("5m");
    expect(humanAge(5 * 3600000)).toBe("5h");
    expect(humanAge(5 * 86400000)).toBe("5d");
    expect(humanAge(-1)).toBe("?");
  });
});

/* ------------------------------------------------------------------ *
 * The script never deletes
 * ------------------------------------------------------------------ */

describe("a reading, not a reaper", () => {
  test("no removal, no signal, no filesystem destruction anywhere in the source", () => {
    const src = codeOnly(readFileSync(SCRIPT, "utf-8"));
    for (const banned of [
      "rmSync", "unlinkSync", "rmdirSync", "renameSync", "truncateSync",
      "pkill", "process.kill", "--force", "spawnSync", "execSync(",
    ]) {
      expect(src.includes(banned), `${banned} must not appear in a tool that only reads`).toBe(false);
    }
  });

  /**
   * Every git subcommand this script runs, extracted rather than asserted.
   *
   * A substring ban on `"prune"` would be defeated by `["worktree", verb]`
   * and would also be tripped by the word appearing in a comment. Reading
   * the argument arrays and checking the subcommand against an allowlist is
   * the question that means what it says — and a new call site has to be
   * added here deliberately.
   *
   * The extractor reads `censusGit([...])` rather than `execFileSync("git",
   * [...])` since #1048, because the argument arrays moved to the seam's
   * callers. That is a counting arm updated to match new syntax; it still
   * counts, and the count is still the thing a third call site has to pass.
   */
  test("git is only ever asked read-only questions", () => {
    const src = codeOnly(readFileSync(SCRIPT, "utf-8"));
    const calls = [...src.matchAll(/censusGit\(\s*\[([^\]]*)\]/g)];
    expect(calls.length, "no git call sites were found — the extractor has stopped working").toBe(5);
    const verbs = calls.map(m =>
      [...m[1].matchAll(/"([^"]+)"/g)]
        .map(x => x[1])
        .filter(x => !x.startsWith("-"))[0],
    );
    expect(verbs.sort()).toEqual(["ls-files", "ls-files", "rev-parse", "status", "worktree"]);
    // `worktree` has destructive verbs; this one only ever lists.
    expect(src).toContain('"worktree", "list", "--porcelain"');
  });

  test("status is taken with --no-optional-locks, so reading does not write someone's index", () => {
    expect(readFileSync(SCRIPT, "utf-8")).toContain('"--no-optional-locks"');
  });
});

/* ------------------------------------------------------------------ *
 * #1048 — every git this script runs is isolated, through one seam
 * ------------------------------------------------------------------ */

/**
 * A repository whose OWN `.git/config` carries the poison.
 *
 * Local scope on purpose: it is the one scope `GIT_CONFIG_GLOBAL=/dev/null`
 * cannot reach, so a case planted here is a case about the `-c` flags and
 * not about the env vars. The env half gets its own case below, poisoning
 * the global file instead — dropping either half must be its own red row.
 */
function poisonedRepo(tag: string, key: string, value: string) {
  const dir = scratchDir(tag);
  execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q", dir], { stdio: "ignore" });
  git(dir, "config", "user.email", "t@example.invalid");
  git(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "tracked.txt"), "hi\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  // Untracked, so an excludesFile that names it can make a dirty tree read
  // clean — which is the reading this whole script exists to produce.
  writeFileSync(join(dir, "plant.txt"), "work somebody has not committed\n");
  git(dir, "config", key, value);
  return dir;
}

/** A `core.fsmonitor` that records having been run, then answers like none. */
function fsmonitorRecorder(tag: string) {
  const dir = scratchDir(tag);
  const marker = join(dir, "fired");
  const script = join(dir, "fsmonitor.sh");
  writeFileSync(script, `#!/bin/bash\necho ran >> ${JSON.stringify(marker)}\nprintf '/\\0'\n`, { mode: 0o755 });
  return { script, marker };
}

/** The pre-#1048 spelling, kept here as the control and nowhere else. */
const unisolatedStatus = (dir: string, env?: NodeJS.ProcessEnv) =>
  execFileSync("git", ["--no-optional-locks", "-C", dir, "status", "--porcelain"], {
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
    ...(env ? { env } : {}),
  });

/**
 * `cleanReading` under a poisoned ENVIRONMENT, which has to be a subprocess.
 *
 * Measured, and it is the reason this helper exists rather than a
 * `process.env` assignment in the case: **in Bun, editing `process.env`
 * after startup does not reach an `execFileSync` child that was given no
 * explicit `env`.** A case that poisons `process.env` and calls
 * `cleanReading` in-process is therefore green whether or not the seam
 * applies `gitIsolatedEnv()` — it reaches its assertion by a route that
 * bypasses the feature. That was the first draft of this case, and the
 * battery is what found it: the pre-#1048 row came back 4 where 5 was
 * predicted, and the env row reddened a source assertion instead of this
 * one. The environment has to be poisoned at the child's START.
 *
 * `mode` picks which spelling runs inside that child — `real` goes through
 * the script's own seam, `bare` is the pre-#1048 call, which is the control.
 */
function poisonedCleanReading(dir: string, env: NodeJS.ProcessEnv, mode: "real" | "bare") {
  const probe = join(scratchDir("envprobe"), "probe.ts");
  writeFileSync(probe, `
import { execFileSync } from "child_process";
const { cleanReading } = await import(${JSON.stringify(SCRIPT)});
const dir = process.argv[2];
let r;
if (${JSON.stringify(mode)} === "real") {
  r = cleanReading(dir);
} else {
  const out = execFileSync("git", ["--no-optional-locks", "-C", dir, "status", "--porcelain"],
    { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
  const lines = out.split("\\n").filter((l: string) => l.trim() !== "");
  r = { measured: true, value: { clean: lines.length === 0, entries: lines.length } };
}
console.log(JSON.stringify(r));
`);
  const p = Bun.spawnSync(["bun", probe, dir], { env });
  const out = new TextDecoder().decode(p.stdout).trim();
  const err = new TextDecoder().decode(p.stderr);
  expect(p.exitCode, `the env probe did not run, so this case witnesses nothing:\n${err}`).toBe(0);
  const parsed = JSON.parse(out);
  expect(parsed.measured, `the probe's reading was refused: ${parsed.why}`).toBe(true);
  return parsed.value as { clean: boolean; entries: number };
}

describe("git runs isolated, and the seam is the only door (#1048)", () => {
  /**
   * The `-c` half: a `core.fsmonitor` in the READ repository's own config.
   *
   * The control is not decoration. `--no-optional-locks` keeps the index
   * write out, and the obvious inference — that nothing in the repo gets
   * executed either — is false, which is the whole finding. Without the
   * control this case would also be green on a git that never ran fsmonitor
   * for `status`, and then it would witness nothing.
   */
  test("cleanReading does not execute the read repository's core.fsmonitor", () => {
    const { script, marker } = fsmonitorRecorder("fsmon");
    const dir = poisonedRepo("fsmon-repo", "core.fsmonitor", script);

    unisolatedStatus(dir);
    expect(
      existsSync(marker),
      "the control did not fire, so this git does not run fsmonitor for status and the case below witnesses nothing",
    ).toBe(true);
    rmSync(marker);

    const reading = cleanReading(dir);
    expect(reading.measured, `cleanReading refused: ${reading.measured ? "" : reading.why}`).toBe(true);
    expect(existsSync(marker), "git executed core.fsmonitor out of the directory being read").toBe(false);
  });

  /**
   * The env half, and the key had to be chosen rather than reached for.
   *
   * The obvious case — a `core.fsmonitor` in the GLOBAL file — witnesses
   * nothing, and that is worth stating because it is the case a reader
   * expects to find here. `-c` is COMMAND scope and outranks global, so
   * `-c core.fsmonitor=` already covers the global spelling: drop
   * `gitIsolatedEnv()` and such a case stays green. The env vars earn their
   * place on the keys nobody enumerated.
   *
   * `status.showUntrackedFiles = no` is one of them, and it is the same
   * correctness failure as `core.excludesFile` by another route: the
   * untracked plant disappears and a worktree holding work reports CLEAN.
   * Measured — unisolated: nothing; `-c` flags only, global still live:
   * nothing; env vars: `?? plant.txt`.
   */
  test("a global config cannot hide untracked work from the clean reading", () => {
    const cfgDir = scratchDir("globalcfg");
    const cfg = join(cfgDir, "gitconfig");
    writeFileSync(cfg, "[status]\n\tshowUntrackedFiles = no\n");
    const dir = poisonedRepo("global-repo", "user.name", "t");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: cfg };

    expect(
      poisonedCleanReading(dir, env, "bare").clean,
      "the control saw the plant, so this key is not hiding anything and the case below witnesses nothing",
    ).toBe(true);

    expect(
      poisonedCleanReading(dir, env, "real").clean,
      "a tree holding an uncommitted file was reported clean",
    ).toBe(false);
  });

  /**
   * Isolation is a CORRECTNESS property here, not only a safety one.
   *
   * `core.excludesFile` hides untracked files from `status`. Unisolated, a
   * worktree holding uncommitted work reports CLEAN — in the tool whose
   * output decides what is safe to remove. This is the case that would bite
   * first, and it is why "the subcommand is read-only" was never the
   * question.
   */
  test("a repository cannot hide its own dirt from the clean reading", () => {
    const exDir = scratchDir("excl");
    const excludes = join(exDir, "excludes");
    writeFileSync(excludes, "plant.txt\n");
    const dir = poisonedRepo("excl-repo", "core.excludesFile", excludes);

    expect(
      unisolatedStatus(dir).split("\n").filter(l => l.trim() !== ""),
      "the control saw the plant, so this excludesFile is not hiding anything and the case below witnesses nothing",
    ).toEqual([]);

    const reading = cleanReading(dir);
    expect(reading.measured).toBe(true);
    if (!reading.measured) return;
    expect(reading.value.clean, "a tree holding an uncommitted file was reported clean").toBe(false);
    expect(reading.value.entries).toBeGreaterThan(0);
  });

  /**
   * `readWorktreeList` goes through the seam, and has NO behavioural witness.
   *
   * Measured, git 2.50.1, poison in the read repository's own config:
   * `worktree list --porcelain` ran `core.fsmonitor` NOT at all, fired no
   * `post-index-change` under `core.hooksPath`, and is unaffected by
   * `core.excludesFile`. It never opens the working tree. So a case shaped
   * like the three above would pass identically with the seam deleted —
   * `.claude/rules/checks-must-be-able-to-fail.md`'s "a fixture must not
   * satisfy the assertion by a route that bypasses the feature".
   *
   * What this case can honestly establish is the other direction: isolation
   * does not BREAK the listing. Neutralising the global file also removes
   * `actions/checkout`'s `safe.directory` entries, and `-c safe.directory=*`
   * is what puts that back. The structural guarantee — that this call site
   * cannot drift away from the seam — is the one-decider case below.
   */
  test("readWorktreeList still reads a real listing through the isolated seam", () => {
    const dir = poisonedRepo("wtlist", "core.fsmonitor", "/nonexistent/should-never-run");
    const out = readWorktreeList(dir);
    expect(out).toContain(`worktree ${realpathSync(dir)}`);
    expect(out).toContain("branch refs/heads/main");
  });

  /**
   * One decider, asserted rather than left as a convention.
   *
   * The cheapest wrong fix for #1048 is to paste the `-c` flags inline at
   * the two call sites: isolation works, both sites are covered, and there
   * are two declaring positions that drift — which is the defect
   * `lib/git-isolation.ts` was created to remove. This case is what that
   * repair fails, because it counts DOORS and not flags.
   */
  test("exactly one execFileSync reaches git, and it is the isolated seam", () => {
    const src = codeOnly(readFileSync(SCRIPT, "utf-8"));
    // Every reach for git, not only the ones that look isolated. Counting
    // `execFileSync("git", <identifier>(` alone would let a site passing a
    // bare array through go uncounted — which is exactly the site this case
    // exists to find, so the population has to be the wider one first.
    const reaches = [...src.matchAll(/execFileSync\(\s*"git"\s*,/g)];
    expect(
      reaches.length,
      "every git invocation in this module must go through one seam; a second door is a site that can drift",
    ).toBe(1);
    const doors = [...src.matchAll(/execFileSync\(\s*"git"\s*,\s*([A-Za-z_$][\w$]*)\(/g)];
    expect(doors.length, "the one git invocation does not call anything to build its argv").toBe(1);
    expect(doors[0][1], "the one door does not apply lib/git-isolation.ts").toBe("gitIsolatedArgs");
    expect(src, "the seam must apply the env half too; the flags alone leave ~/.gitconfig live")
      .toContain("env: gitIsolatedEnv()");
    expect(
      src.includes("-c core.fsmonitor") || src.includes('"core.fsmonitor"'),
      "the isolation set must not be re-spelled here — lib/git-isolation.ts is the declaring position",
    ).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * Arguments
 * ------------------------------------------------------------------ */

describe("arguments", () => {
  test("defaults are a declared age, not an implicit one", () => {
    const args = parseArgs([]);
    expect(args.olderThanMs).toBe(7 * 86400000);
    expect(args.gh).toBe(true);
    expect(args.json).toBe(false);
  });

  test.each([["30m", 1800000], ["12h", 43200000], ["7d", 604800000]])(
    "parseDuration(%s)", (text, ms) => expect(parseDuration(text as string)).toBe(ms));

  test.each(["7", "7w", "d", "", "-1d", "7 d"])("parseDuration refuses %p", text => {
    expect(() => parseDuration(text)).toThrow("is not a duration");
  });

  test("--no-gh makes the merge reading unmeasured rather than absent", () => {
    expect(parseArgs(["--no-gh"]).gh).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * Negative cases, each against the real script and the mutant
 * ------------------------------------------------------------------ */

describe("refusals", () => {
  test("an unknown argument", () => {
    bothRefuse(["--delete-them-all"], "unknown argument: --delete-them-all");
  });

  test("a flag with no value", () => {
    bothRefuse(["--older-than"], "--older-than needs a value");
  });

  test("a duration that is not one", () => {
    bothRefuse(["--older-than", "soon"], "is not a duration");
  });

  test("--max-entries that is not a positive integer", () => {
    bothRefuse(["--max-entries", "0"], "--max-entries needs a positive integer");
  });

  test("a path that is not a git repository", () => {
    const dir = scratchDir("notrepo");
    bothRefuse(["--repo", dir, "--no-gh"], "cannot list worktrees");
  });

  test("an --out that cannot be written", () => {
    const { root } = repoWithWorktrees();
    bothRefuse(
      ["--repo", root, "--no-gh", "--out", "/nonexistent-dir-1021/census.json"],
      "cannot write",
    );
  });
});

/* ------------------------------------------------------------------ *
 * End to end, over a real repository with real worktrees
 * ------------------------------------------------------------------ */

describe("end to end", () => {
  test("the census runs, exits 0, and reports every registered worktree", () => {
    const { root, live } = repoWithWorktrees();
    const out = join(scratchDir("out"), "census.json");
    const r = run(SCRIPT, ["--repo", root, "--no-gh", "--out", out, "--json"]);
    expect(r.code, r.err).toBe(0);
    const parsed = JSON.parse(readFileSync(out, "utf-8"));
    expect(parsed.counts.total).toBe(3);
    // Every row is UNMEASURED: --no-gh means no merge reading was taken, and
    // that is the honest answer rather than "no PR, therefore not merged".
    expect(parsed.counts.abandoned).toBe(0);
    expect(parsed.unmeasuredByReading.merge).toBe(3);
    // git reports the resolved path; mkdtemp hands back the /var symlink.
    const liveRow = parsed.rows.find((row: { path: string }) => row.path === realpathSync(live));
    expect(liveRow.readings.clean.value.clean).toBe(true);
    expect(liveRow.verdict).toBe("UNMEASURED");
    expect(JSON.stringify(parsed)).toContain("--no-gh was passed");
  });

  test("a worktree with uncommitted work is IN_USE even when its PR merged", () => {
    const { root, live } = repoWithWorktrees();
    writeFileSync(join(live, "scratch.ts"), "// 500 lines nobody committed\n");
    const records = parseWorktreeList(git(root, "worktree", "list", "--porcelain"));
    const real = realpathSync(live);
    const head = records.find(x => x.path === real)?.head as string;
    expect(head, "the live worktree was not in the list").toBeTruthy();
    const result = censusOf(records, root, [
      { number: 452, headRefName: "feature/live", headRefOid: head, state: "MERGED" },
    ]);
    const row = result.rows.find(x => x.path === real);
    expect((row as { readings: { merge: { value: { state: string } } } }).readings.merge.value.state)
      .toBe("MERGED");
    expect((row as { verdict: string }).verdict).not.toBe("ABANDONED");
    expect((row as { evidence: string[] }).evidence.join(" ")).toContain("uncommitted change");
  });
});

/* ------------------------------------------------------------------ *
 * #3407: the pull requests are read through REST, paginated
 * ------------------------------------------------------------------ */

describe("#3588: readPullRequests reads open plus recently closed pages over REST, never state=all", () => {
  /**
   * A `gh` first on PATH that appends each call's endpoint to a log and
   * answers from `pages`: the first key that the endpoint contains wins, and
   * an endpoint no key matches fails the call (so a request the test did not
   * expect is an UNMEASURED read, never a silent empty one). A page is what
   * `readPullRequests`' jq prints: a header `[rows on the page, last
   * updated_at]`, then one `[number, ref, sha, state, merged_at]` per row.
   */
  function withGh(
    pages: Array<[string, string[]]>,
    run: (log: () => string[], read: (repo: string | null, opts?: Record<string, unknown>, cwd?: string) => any) => void,
  ) {
    const bin = scratchDir("gh");
    const logFile = join(bin, "argv.txt");
    const branches = pages.map(([key, lines], i) => {
      const file = join(bin, `page-${i}.txt`);
      writeFileSync(file, lines.join("\n") + "\n");
      return `  *${key.replace(/\\/g, "\\\\").replace(/&/g, "\\&")}*) cat "${file}";;`;
    });
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\necho "$@" >> "${logFile}"\npwd >> "${logFile}"\ncase "$2" in\n${branches.join("\n")}\n  *) echo "unexpected endpoint $2" >&2; exit 1;;\nesac\n`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    const log = () => (existsSync(logFile) ? readFileSync(logFile, "utf-8").split("\n").filter(Boolean) : []);
    const read = (repo: string | null, opts: Record<string, unknown> = {}, cwd?: string) =>
      JSON.parse(
        execFileSync(
          "bun",
          ["-e", `import { readPullRequests } from ${JSON.stringify(SCRIPT)};` +
            `const tally = { calls: 0 }; const r = readPullRequests(${JSON.stringify(repo)}, ${JSON.stringify(cwd)}, { ...${JSON.stringify(opts)}, tally });` +
            `console.log(JSON.stringify({ r, tally }))`],
          { encoding: "utf-8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
        ),
      );
    run(log, read);
  }
  const endpoints = (log: () => string[]) => log().filter(l => l.startsWith("api ")).map(l => l.split(" ")[1]);
  const SINCE = Date.parse("2026-11-26T00:00:00Z");
  const NEW = "2026-12-02T00:00:00Z";
  const OLD = "2026-11-01T00:00:00Z";

  test("it asks for the open list and the closed list sorted by update, never state=all, never --paginate", () => {
    withGh([["state=open", ["[0,null]"]], ["state=closed", ["[0,null]"]]], (log, read) => {
      read("hornjason/rungate", { sinceMs: SINCE });
      const argv = log().join("\n");
      expect(argv).not.toContain("state=all");
      expect(argv).not.toContain("--paginate");
      expect(argv).not.toContain("pr list");
      expect(endpoints(log)).toEqual([
        "repos/hornjason/rungate/pulls?state=open&per_page=100&page=1",
        "repos/hornjason/rungate/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1",
      ]);
      // Same-repository branches only: a fork's head.ref can collide with ours.
      expect(argv).toContain(".head.repo.full_name == .base.repo.full_name");
    });
  });

  test("the closed read stops at the first page whose last row was updated before `sinceMs`", () => {
    withGh(
      [
        ["state=open", ["[0,null]"]],
        ["state=closed*&page=1", [`[100,"${NEW}"]`]],
        ["state=closed*&page=2", [`[100,"${NEW}"]`]],
        ["state=closed*&page=3", [`[100,"${OLD}"]`]],
        ["state=closed*&page=4", ["[0,null]"]],
      ],
      (log, read) => {
        const { r, tally } = read("o/r", { sinceMs: SINCE });
        expect(r.measured).toBe(true);
        // 1 open page + closed pages 1-3; page 3 reached back past the day, page 4 was never asked.
        expect(endpoints(log).filter(e => e.includes("state=closed")).map(e => e.slice(-6))).toEqual(["page=1", "page=2", "page=3"]);
        expect(tally.calls).toBe(4);
      },
    );
  });

  test("a short page ends the read: it was the last one", () => {
    withGh([["state=open", [`[99,"${NEW}"]`]], ["state=closed", [`[3,"${NEW}"]`]]], (log, read) => {
      const { tally } = read("o/r", { sinceMs: SINCE });
      expect(endpoints(log)).toHaveLength(2);
      expect(tally.calls).toBe(2);
    });
  });

  test("with no `sinceMs` the closed list is read to its end, still never state=all", () => {
    withGh(
      [
        ["state=open", ["[0,null]"]],
        ["state=closed*&page=1", [`[100,"${OLD}"]`]],
        ["state=closed*&page=2", [`[1,"${OLD}"]`]],
      ],
      (log, read) => {
        read("o/r", {});
        expect(endpoints(log).filter(e => e.includes("state=closed"))).toHaveLength(2);
        expect(log().join("\n")).not.toContain("state=all");
      },
    );
  });

  test("with no repo flag it leaves the {owner}/{repo} placeholder, resolved from the census's own checkout", () => {
    withGh([["state=open", ["[0,null]"]], ["state=closed", ["[0,null]"]]], (log, read) => {
      const other = realpathSync(scratchDir("other-checkout"));
      read(null, { sinceMs: SINCE }, other);
      expect(endpoints(log)[0]).toBe("repos/{owner}/{repo}/pulls?state=open&per_page=100&page=1");
      expect(log()[1]).toBe(other);
    });
  });

  test("a merged row is MERGED with its time, an open one OPEN, a closed unmerged one CLOSED", () => {
    withGh(
      [
        ["state=open", [`[1,"${NEW}"]`, '[2,"feature/b","bbb","open",null]']],
        ["state=closed", [`[2,"${NEW}"]`, '[1,"feature/a","aaa","closed","2026-12-01T10:00:00Z"]', '[3,"feature/c","ccc","closed",null]']],
      ],
      (_log, read) => {
        const { r } = read("o/r", { sinceMs: SINCE });
        expect(r.measured).toBe(true);
        // The index keeps the last row per state, so the reader hands them over oldest first.
        expect(r.value).toEqual([
          { number: 3, headRefName: "feature/c", headRefOid: "ccc", state: "CLOSED", mergedAt: null },
          { number: 1, headRefName: "feature/a", headRefOid: "aaa", state: "MERGED", mergedAt: "2026-12-01T10:00:00Z" },
          { number: 2, headRefName: "feature/b", headRefOid: "bbb", state: "OPEN", mergedAt: null },
        ]);
      },
    );
  });

  test("a failing gh is UNMEASURED and the reason is gh's own first stderr line", () => {
    const bin = scratchDir("gh-fail");
    writeFileSync(join(bin, "gh"), "#!/bin/sh\necho 'HTTP 403: API rate limit exceeded' >&2\nexit 1\n");
    chmodSync(join(bin, "gh"), 0o755);
    const out = JSON.parse(
      execFileSync("bun", ["-e", `import { readPullRequests } from ${JSON.stringify(SCRIPT)}; console.log(JSON.stringify(readPullRequests("o/r")))`],
        { encoding: "utf-8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }),
    );
    expect(out.measured).toBe(false);
    expect(out.why).toContain("HTTP 403: API rate limit exceeded");
  });

  test("a page of the wrong shape is UNMEASURED, not skipped", () => {
    // A valid closed page is stubbed in each case, so a read that skipped the
    // check on the open page would go on to be measured, not fail on a missing page.
    const closed: [string, string[]] = ["state=closed", ["[0,null]"]];
    withGh([["state=open", ['{"number":1}']], closed], (_l, read) => {
      expect(read("o/r", { sinceMs: SINCE }).r.measured).toBe(false);
    });
    withGh([["state=open", [`[1,"${NEW}"]`, '{"number":1}']], closed], (_l, read) => {
      expect(read("o/r", { sinceMs: SINCE }).r.measured).toBe(false);
    });
    // gh printing nothing is not an empty list.
    withGh([["state=open", ["[0,null]"]], ["state=closed", [""]]], (_l, read) => {
      expect(read("o/r", { sinceMs: SINCE }).r.measured).toBe(false);
    });
  });

  test("a PR the narrow read misses never removes a worktree through the merge reading: its branch reads NO_PR, never ABANDONED", () => {
    // The merged PR for feature/old was updated before `sinceMs`, so the read
    // above never returned it; only an unrelated open PR came back.
    withGh([["state=open", [`[1,"${NEW}"]`, '[9,"feature/other","ooo","open",null]']], ["state=closed", [`[0,null]`]]], (_l, read) => {
      const { r } = read("o/r", { sinceMs: SINCE });
      const index = indexPullRequests(r.value as PullRequest[]);
      const merge = mergeReading({ ...RECORD, branch: "feature/old" }, index, "");
      expect(merge).toEqual(took({ state: "NO_PR", pr: null }));
      const readings = allAbandonedWard();
      readings.merge = merge;
      expect(verdictFor(RECORD, readings)).toBe("IN_USE");
    });
  });
});

describe("#3588: oldestWorktreeMs says how far back the closed read must reach", () => {
  const rec = (path: string, over: Partial<WorktreeRecord> = {}): WorktreeRecord => ({ ...RECORD, path, isMain: false, branch: "b", ...over });

  test("it is the earliest birth time of a linked worktree, and the main checkout does not count", () => {
    const main = scratchDir("age-main");
    const a = scratchDir("age-a");
    const b = scratchDir("age-b");
    // The main checkout is born first, so it is the oldest: only the isMain skip keeps it out.
    for (const d of [main, a, b]) writeFileSync(join(d, ".git"), "gitdir: x\n");
    const born = (d: string) => lstatSync(join(d, ".git")).birthtimeMs;
    const got = oldestWorktreeMs([rec(a), rec(b), rec(main, { isMain: true })], 9e15);
    expect(got).toBe(Math.min(born(a), born(b)));
  });

  test("a worktree whose directory is gone is skipped, and none left means `now`: open PRs only", () => {
    expect(oldestWorktreeMs([rec(join(scratchDir("gone"), "missing"))], 12345)).toBe(12345);
    expect(oldestWorktreeMs([rec("/x", { isMain: true })], 12345)).toBe(12345);
  });
});

describe("#3407: ON_MAIN finishes a row exactly as MERGED does, and no other state does", () => {
  test("a clean, unheld, stale ON_MAIN row is ABANDONED", () => {
    const r = allAbandonedWard();
    r.merge = took({ state: "ON_MAIN" as const, pr: null });
    expect(verdictFor(RECORD, r)).toBe("ABANDONED");
  });

  test.each(["NO_PR", "DETACHED", "OPEN", "CLOSED", "MERGED_BUT_MOVED"] as const)("%s is never ABANDONED", state => {
    const r = allAbandonedWard();
    r.merge = took({ state, pr: null });
    expect(verdictFor(RECORD, r)).toBe("IN_USE");
  });
});
