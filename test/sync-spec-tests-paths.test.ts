/**
 * The spec-to-test generator reads this repo's specs (#141)
 *
 * SC-544..SC-547 (CONFIG-DRIVEN-TESTING-SPEC.md)
 *
 * `scripts/sync-spec-tests.ts` computed its own harness root:
 *
 *     const HARNESS_ROOT = process.env.HARNESS_ROOT || join(HOME, ".claude");
 *     const SPECS_DIR    = resolve(HARNESS_ROOT, "PAI/Specs");
 *     const OUTPUT_PATH  = resolve(HARNESS_ROOT, "test/spec-compliance-auto.test.ts");
 *
 * Nothing exports `HARNESS_ROOT` — not a profile, not CI, not a hook, not a
 * skill; it is only ever a workflow argument. So the default applied, and the
 * generator read `~/.claude/PAI/Specs` and wrote `~/.claude/test/`, while
 * `lib/paths.ts` `harnessRoot()` resolved to this checkout. Both directories
 * exist, so it read a real spec tree and wrote a real test file — just not
 * this repo's, on every gate, reporting success each time.
 *
 * `specs/` holds 30 spec files and not one had ever been read. The project's
 * own rule is "SCs without tests are wishes"; the mechanism meant to enforce
 * it was pointed somewhere else.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { resolveSyncPaths, syncRoot } from "../scripts/sync-spec-tests";

const REPO_ROOT = join(import.meta.dir, "..");

describe("#141: the generator resolves to the repo it lives in", () => {
  test("the spec directory is specs/, not PAI/Specs", () => {
    // The second half of the bug, and independent of the root: even pointed
    // at the right root it would have looked in a directory this repo does
    // not have.
    const { specsDir } = resolveSyncPaths("/some/root");
    expect(specsDir).toBe("/some/root/specs");
  });

  test("the output is the file the suite actually runs", () => {
    const { outputPath } = resolveSyncPaths("/some/root");
    expect(outputPath).toBe("/some/root/test/spec-compliance-auto.test.ts");
  });

  test("the spec the generator extracts claims from is in the specs directory it reads", () => {
    // HARNESS-SKILL-CHAIN.md was named only by test/spec-compliance.test.ts,
    // retired with the ship pipeline (#4219); the generator still reads it, so
    // this is the test that names it.
    const { specsDir } = resolveSyncPaths(join(import.meta.dir, ".."));
    const spec = join(specsDir, "HARNESS-SKILL-CHAIN.md");
    expect(existsSync(spec), `${spec} is not there for the generator to read`).toBe(true);
    expect(readFileSync(join(import.meta.dir, "..", "scripts/sync-spec-tests.ts"), "utf-8")).toContain("HARNESS-SKILL-CHAIN.md");
  });

  test("prove resolves under the same root", () => {
    const p = resolveSyncPaths("/some/root");
    expect(p.provePath).toBe("/some/root/workflows/prove.js");
  });

  test("with HARNESS_ROOT unset the root is this checkout, not ~/.claude", () => {
    const saved = process.env.HARNESS_ROOT;
    delete process.env.HARNESS_ROOT;
    try {
      // This is the assertion the old default failed. It passed `~/.claude`
      // every time, and `~/.claude/PAI/Specs` exists, so nothing complained.
      expect(syncRoot([])).toBe(REPO_ROOT);
      expect(resolveSyncPaths(syncRoot([])).specsDir).toBe(join(REPO_ROOT, "specs"));
    } finally {
      if (saved === undefined) delete process.env.HARNESS_ROOT;
      else process.env.HARNESS_ROOT = saved;
    }
  });

  test("argv[2] is the root, so a caller can state the tree it means", () => {
    expect(syncRoot(["bun", "sync-spec-tests.ts", "/some/other/tree"])).toBe("/some/other/tree");
  });

  test("#5496: --project-root <dir> and --project-root=<dir> are the root, in either spelling", () => {
    expect(syncRoot(["bun", "sync-spec-tests.ts", "--project-root", "/some/tree"])).toBe("/some/tree");
    expect(syncRoot(["bun", "sync-spec-tests.ts", "--project-root=/some/tree"])).toBe("/some/tree");
  });

  test("#5496: a positional root the caller typed beats the cwd the dispatcher appended", () => {
    expect(syncRoot(["bun", "sync-spec-tests.ts", "/typed/tree", "--project-root", "/cwd"])).toBe("/typed/tree");
    expect(syncRoot(["bun", "sync-spec-tests.ts", "--project-root", "/cwd", "/typed/tree"])).toBe("/typed/tree");
  });

  test("#5496: a --project-root with no value is refused, not read as absent", () => {
    expect(() => syncRoot(["bun", "sync-spec-tests.ts", "--project-root"])).toThrow(/needs a directory/);
    expect(() => syncRoot(["bun", "sync-spec-tests.ts", "--project-root="])).toThrow(/needs a directory/);
  });

  test("HARNESS_ROOT does NOT redirect the write", () => {
    // The whole of AC-3. `gates/gate-executor.ts` runs this script on every
    // scope gate, and the ship workflow sets HARNESS_ROOT for reasons that
    // have nothing to do with where generated tests belong. A writer aimed by
    // an env var regenerates one checkout's test file and leaves another's
    // stale, silently, because both are real files.
    const saved = process.env.HARNESS_ROOT;
    process.env.HARNESS_ROOT = "/nonexistent/env/override";
    try {
      expect(syncRoot([])).toBe(REPO_ROOT);
    } finally {
      if (saved === undefined) delete process.env.HARNESS_ROOT;
      else process.env.HARNESS_ROOT = saved;
    }
  });

  test("the positive control: an empty root is refused, not resolved", () => {
    // `harnessRootFor` is what makes the two cases above answers rather than
    // guesses. Hand it nothing and it throws; a plain `resolve()` in its place
    // would hand back the cwd and the write would land somewhere nobody named.
    expect(() => syncRoot(["bun", "sync-spec-tests.ts", "   "])).toThrow(/empty root/);
    // An empty positional is a typed root too: refused, never the checkout, and
    // it beats the dispatcher's appended cwd flag.
    expect(() => syncRoot(["bun", "sync-spec-tests.ts", ""])).toThrow(/empty root/);
    expect(() => syncRoot(["bun", "sync-spec-tests.ts", "", "--project-root", "/cwd"])).toThrow(/empty root/);
  });

  test("the directories it resolves to are real", () => {
    // Guards against the whole suite above agreeing on a path that does not
    // exist — the failure the old code could not see was precisely that both
    // candidates existed.
    const p = resolveSyncPaths(REPO_ROOT);
    expect(existsSync(p.specsDir)).toBe(true);
    expect(existsSync(p.provePath)).toBe(true);
  });
});

/**
 * Every assertion in a generated file is one a human never read before it
 * joined the suite total, so the generator's output shape is the only place
 * the quality bar can live.
 *
 * `wholeFileContainsIn` is that bar, and it is why the twelve cases this file
 * used to demand are gone (#343). They were all
 * `expect(SHIP_JS.toLowerCase()).toContain("gate")` against a file containing
 * "gate" 196 times — assertions that were true before the spec sentence
 * existed and would stay true if the behaviour were deleted.
 */
function wholeFileContainsIn(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(
    /expect\(\s*([A-Z_][A-Z0-9_]*)(?:\.toLowerCase\(\))?\s*\)\s*\.toContain\(\s*(["'`])(.*?)\2/g,
  )) {
    // Only the whole-file bindings. A `toContain` against a value the test
    // computed is an ordinary assertion.
    if (!/_JS$/.test(m[1])) continue;
    out.push(`${m[1]} contains ${JSON.stringify(m[3])}`);
  }
  return out;
}

describe("#141/#343: the generated file is runnable where it lands", () => {
  const generated = readFileSync(join(REPO_ROOT, "test", "spec-compliance-auto.test.ts"), "utf-8");
  const cases = generated.match(/^\s*test\(/gm)?.length ?? 0;

  test("it says where it came from", () => {
    expect(generated).toContain("AUTO-GENERATED by scripts/sync-spec-tests.ts");
  });

  test("no case is a bare substring search of a whole workflow file", () => {
    // SC-753. The defect class this repo keeps finding: an assertion that
    // passes because of what it never looked at. Searching a 4,000-line file
    // for "ship" is not a measurement of anything a spec sentence said.
    //
    // Structural, not a threshold — rebuilding claim extraction means
    // answering "what IS the checkable content of this sentence?", and
    // whole-file presence is the answer that dodges the question.
    expect(
      wholeFileContainsIn(generated),
      `scripts/sync-spec-tests.ts emitted whole-file substring checks again. ` +
        `Assert something the spec sentence actually constrains — a call site, ` +
        `an ordering, a value — not that a long file mentions a common word.`,
    ).toEqual([]);
  });

  test("the whole-file detector fires on the output it was written against", () => {
    // Without this the case above is green on an empty file for the same
    // reason the deleted cases were green on a full one.
    expect(
      wholeFileContainsIn(
        `test("AUTO-GATE-1: x", () => { expect(SHIP_JS.toLowerCase()).toContain("gate"); });\n` +
          `test("AUTO-QUINN-7: y", () => { expect(PROVE_JS.toLowerCase()).toContain("quinn"); });`,
      ),
    ).toEqual([`SHIP_JS contains "gate"`, `PROVE_JS contains "quinn"`]);
    // ...and does not fire on an assertion against a computed value.
    expect(wholeFileContainsIn(`expect(names.toLowerCase()).toContain("gate")`)).toEqual([]);
  });

  test("a file with no cases explains why, and one with cases reads its own tree", () => {
    if (cases === 0) {
      // Emptiness is the current, deliberate state. It has to be legible as
      // that rather than as a generator that silently stopped working, which
      // is the same observable.
      expect(generated).toContain("No generated claims");
      expect(generated).toContain("extractClaims returns nothing on purpose");
      return;
    }
    // The generator used to interpolate absolute paths from whoever last ran
    // it, which makes the committed file unrunnable anywhere else, CI
    // included. It then used `harnessRoot()`, which honours HARNESS_ROOT — so
    // a run with that set graded a different checkout's ship.js than the one
    // the file was generated from (#190).
    expect(generated).toContain('import { harnessRootFor } from "../lib/paths"');
    expect(generated).toContain('harnessRootFor(join(import.meta.dir, ".."))');
    expect(generated).not.toMatch(/\bharnessRoot\(\)/);
    expect(generated).not.toMatch(/readFileSync\("\/Users\//);
    expect(generated).not.toMatch(/readFileSync\("\/home\//);
  });
});

describe("#141: importing the generator does not run it", () => {
  test("a module import leaves the generated file untouched", () => {
    // SC-545. Grepping for `import.meta.main` cannot tell whether the guard
    // is wired to anything — `if (true) main()` keeps the string and still
    // rewrites a tracked file on every import, including this test's own.
    // So: plant a sentinel, import in a subprocess, and check it survived.
    const target = join(REPO_ROOT, "test", "spec-compliance-auto.test.ts");
    const original = readFileSync(target, "utf-8");
    const sentinel = `${original}// sentinel: removed if the generator ran on import\n`;

    writeFileSync(target, sentinel);
    try {
      // late-env-ok: this child only observes whether importing the module
      // WRITES, and the sentinel survives or does not whatever HARNESS_ROOT
      // says; the root only selects where a write would land, and the claim
      // is that no write happens at all. The sibling case below, which does
      // depend on the root, passes env explicitly.
      const proc = Bun.spawnSync(
        ["bun", "-e", 'await import("./scripts/sync-spec-tests.ts")'],
        { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(proc.exitCode).toBe(0);
      expect(readFileSync(target, "utf-8")).toBe(sentinel);
    } finally {
      writeFileSync(target, original);
    }
  });

  test("running it as a script writes THIS repo's test file", () => {
    // The assertions above all call `resolveSyncPaths(root)` with a root
    // handed to them, so they say nothing about the root the script picks for
    // itself — which is the whole of #141. Replacing `harnessRoot()` with
    // `~/.claude` leaves every one of them green.
    //
    // So run it the way a gate runs it, with HARNESS_ROOT unset, and check
    // that the file it rewrote is this one. Under the old default it wrote
    // `~/.claude/test/` and the sentinel here survived untouched.
    const target = join(REPO_ROOT, "test", "spec-compliance-auto.test.ts");
    const original = readFileSync(target, "utf-8");
    const sentinel = `${original}// sentinel: survives only if the generator wrote somewhere else\n`;

    writeFileSync(target, sentinel);
    try {
      const env = { ...process.env };
      delete env.HARNESS_ROOT;
      const proc = Bun.spawnSync(["bun", "scripts/sync-spec-tests.ts"], {
        cwd: REPO_ROOT,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      const after = readFileSync(target, "utf-8");
      expect(after).not.toContain("// sentinel:");
      expect(after).toContain("AUTO-GENERATED by scripts/sync-spec-tests.ts");
    } finally {
      writeFileSync(target, original);
    }
  });
});

describe("#5496: `rungate sync-spec-tests` run from a consumer works on the consumer", () => {
  const target = join(REPO_ROOT, "test", "spec-compliance-auto.test.ts");

  /** A consumer folder holding one testable spec. */
  function consumer(): string {
    const dir = mkdtempSync(join(tmpdir(), "rungate-sync-consumer-"));
    mkdirSync(join(dir, "specs"));
    writeFileSync(
      join(dir, "specs", "A-SPEC.md"),
      "---\ntestable: true\n---\n\n# A spec\n\nNo claims here.\n",
    );
    return dir;
  }

  /** The dispatcher, as a consumer types it, from `cwd`. */
  function dispatch(cwd: string) {
    const env = { ...process.env };
    delete env.HARNESS_ROOT;
    return Bun.spawnSync(["bun", join(REPO_ROOT, "bin", "rungate.ts"), "sync-spec-tests"], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  test("reads the consumer's specs, writes no file where there is no case, leaves this checkout alone", () => {
    const dir = consumer();
    // Compare the tracked file before and after; plant nothing in it (a
    // sentinel would leave it wrong for any suite reading it meanwhile, or
    // after a killed run). The mtime catches a rewrite to identical bytes,
    // which is what the run does when it is rooted in this checkout.
    const before = readFileSync(target, "utf-8");
    const mtimeBefore = statSync(target).mtimeMs;
    try {
      const proc = dispatch(dir);
      const out = proc.stdout.toString();
      expect(proc.exitCode).toBe(0);
      expect(out).toContain("A-SPEC.md");
      expect(out).toContain("Nothing written");
      expect(existsSync(join(dir, "test", "spec-compliance-auto.test.ts"))).toBe(false);
      expect(readFileSync(target, "utf-8")).toBe(before);
      expect(statSync(target).mtimeMs).toBe(mtimeBefore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a consumer that already holds the file gets it rewritten", () => {
    const dir = consumer();
    mkdirSync(join(dir, "test"));
    const file = join(dir, "test", "spec-compliance-auto.test.ts");
    writeFileSync(file, "// stale\n");
    const original = readFileSync(target, "utf-8");
    try {
      const proc = dispatch(dir);
      expect(proc.exitCode).toBe(0);
      expect(readFileSync(file, "utf-8")).toContain("AUTO-GENERATED by scripts/sync-spec-tests.ts");
      expect(readFileSync(target, "utf-8")).toBe(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
