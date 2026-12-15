/**
 * #4699 — the AC-4 case of test/verify-title-check.test.ts picks a victim whose
 * file the check can read in full.
 *
 * That case mutates one live-plan verify command's `-t` pattern to a title
 * nothing declares and expects exactly one refusal. A victim whose file builds
 * a test title by interpolation (or `.each`, or a variable) reads UNMEASURED
 * for the fabricated title, and UNMEASURED refuses nothing by design
 * (lib/stage-ladder.ts, `verifyTitleFragments`). The case then reported "this
 * check cannot fail" while the check was fine, and on 2026-12-14 that turned
 * `test` red on a pull request that never touched the check (#4632).
 *
 * These cases run on a planted copy of what that case reads, so the real
 * tree is never edited. Case 3 is the regression: the real AC-4 case, run
 * in a child `bun test`, on a copy where the old first victim's file gained an
 * interpolated title.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { spawnSync } from "child_process";
import {
  namesAreComplete,
  verifyTitleFragments,
  verifyTitleViolations,
  type Stage,
} from "../lib/stage-ladder.ts";

const ROOT = join(import.meta.dir, "..");
const CASE = "a fabricated title reddens exactly its own item";
const CHILD_MS = 60_000;
const CASE_MS = 70_000;

type Cmd = { where: string; verify: string | null };

const readIn = (dir: string) => (f: string) => {
  try {
    return readFileSync(join(dir, f), "utf-8");
  } catch {
    return null;
  }
};

/** The live plan's commands, each with a unique `where`, as the AC-4 case lists them. */
function commandsOf(dir: string): Cmd[] {
  const doc = JSON.parse(readFileSync(join(dir, "project-state.json"), "utf-8")) as {
    goal: { verify: string };
    stages: Stage[];
  };
  const out: Cmd[] = [];
  for (const s of doc.stages) {
    for (const i of s.items) out.push({ where: `${s.id}.${i.id}`, verify: i.verify });
    (s.retro?.improvements ?? []).forEach((im, n) => out.push({ where: `${s.id}.retro[${n}]`, verify: im.verify }));
  }
  out.push({ where: "goal", verify: doc.goal.verify });
  return out;
}

/** The victim the AC-4 case chose before #4699: first single-fragment match, no `&&`. */
function firstMatchedCommand(cmds: Cmd[], read: (f: string) => string | null): number {
  return cmds.findIndex(
    c => c.verify !== null && verifyTitleViolations([c], read).matched === 1 && !/&&/.test(c.verify),
  );
}

/** Copy what the AC-4 case reads into a fresh directory; returns it. */
function plant(): string {
  const dir = mkdtempSync(join(tmpdir(), "verify-title-victim-"));
  const files = new Set<string>(["project-state.json", "lib/stage-ladder.ts", "test/verify-title-check.test.ts"]);
  const read = readIn(ROOT);
  for (const c of commandsOf(ROOT)) {
    if (c.verify === null) continue;
    for (const f of verifyTitleFragments(c.where, c.verify, read)) files.add(f.file);
  }
  for (const f of files) {
    if (!existsSync(join(ROOT, f))) continue;
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(ROOT, f), join(dir, f));
  }
  return dir;
}

function childRun(dir: string) {
  const r = spawnSync("bun", ["test", "test/verify-title-check.test.ts", "-t", CASE, "--timeout", "30000"], {
    cwd: dir,
    encoding: "utf-8",
    timeout: CHILD_MS,
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe("#4699: the verify-title control picks a victim whose file reads in full", () => {
  const dirs: string[] = [];
  const planted = (): string => {
    const d = plant();
    dirs.push(d);
    return d;
  };
  const withInterpolatedTitle = (dir: string): { file: string; where: string } => {
    const read = readIn(dir);
    const cmds = commandsOf(dir);
    const at = firstMatchedCommand(cmds, read);
    expect(at, "the planted copy has no single-fragment matching command").toBeGreaterThanOrEqual(0);
    const first = cmds[at]!;
    const file = verifyTitleFragments(first.where, first.verify!, read)[0]!.file;
    const src = read(file)!;
    writeFileSync(
      join(dir, file),
      `${src}\ntest(\`planted \${"interpolated"} title\`, () => {});\n`,
    );
    return { file, where: first.where };
  };

  test("premise: an interpolated title makes the old first victim's file unreadable in full, and its mutation unmeasured", () => {
    const dir = planted();
    const { file, where } = withInterpolatedTitle(dir);
    const read = readIn(dir);
    expect(namesAreComplete(read(file)!).complete, `${file} still reads in full after the planted title`).toBe(false);

    const cmds = commandsOf(dir);
    const at = firstMatchedCommand(cmds, read);
    expect(cmds[at]!.where, "the old predicate's first victim moved").toBe(where);
    const victim = cmds[at]!;
    expect(verifyTitleViolations([victim], read).matched).toBe(1);
    const mutated = {
      ...victim,
      verify: victim.verify!.replace(/-t\s+(["']).*?\1/, '-t "a title nothing in this repository declares"'),
    };
    const after = verifyTitleViolations([mutated], read);
    expect(after.violations.length, "the mutation was refused, so this victim is not the unreadable shape").toBe(0);
    expect(after.unmeasured.length).toBe(1);
  }, CASE_MS);

  test("control: the real AC-4 case passes on an unplanted copy", () => {
    const r = childRun(planted());
    expect(r.out).toContain("1 pass");
    expect(r.out).toContain("0 fail");
    expect(r.status).toBe(0);
  }, CASE_MS);

  test("regression: the real AC-4 case still passes when the old first victim's file gains an interpolated title", () => {
    const dir = planted();
    withInterpolatedTitle(dir);
    const r = childRun(dir);
    expect(r.out).not.toContain("this check cannot fail");
    expect(r.out).toContain("1 pass");
    expect(r.out).toContain("0 fail");
    expect(r.status).toBe(0);
  }, CASE_MS);

  test("cleanup", () => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    expect(dirs.length).toBeGreaterThan(0);
  });
});
