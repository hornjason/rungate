/**
 * A test's scratch file must never become part of the committed tree (#4918,
 * lane goal 4 step 4.3).
 *
 * A test may write inside the checkout (a mutant copy next to the script it
 * mutates, an mkdtemp folder under `test/`), and a run that is killed never
 * reaches its cleanup. `git add -A` then commits the leftover (#4802). Only a
 * hand-kept `.gitignore` list stops that, and nothing compared the list with
 * what the tests write. This does: every write a `test/**` source makes at a
 * path built from the checkout is read by `checkoutWrites` in
 * `lib/scratch-roots.ts`, and `git check-ignore --no-index` must cover its stem.
 *
 * The check runs in a throwaway `git init` repo that holds a copy of the real
 * `.gitignore`, so a local run and CI read the same thing, and the mutant case
 * can delete one line.
 *
 * ## Known limits (read before opening a review round)
 *
 *  - A write onto a TRACKED path creates no file, so it is out of scope (#4509's
 *    shape; `test/fixtures/phase-1-5/test.md`). Tracked stems are skipped.
 *  - A write made inside `lib/` or `scripts/` code that a test calls is out of
 *    scope: this reads test sources only.
 *  - Only the sync write calls, `Bun.write` and the destinations of `cpSync`,
 *    `copyFileSync`, `renameSync` and `symlinkSync` are read. `await writeFile`,
 *    `fsp.*`, `createWriteStream`, `Bun.file().writer()`, `truncateSync`,
 *    `linkSync` and an aliased import (`writeFileSync as wfs`) are not; none is
 *    used against the checkout in test/ today.
 *  - The ratchet counts distinct unresolved `call destination` pairs per file,
 *    so swapping one unresolved write for another in a listed file passes.
 *  - A write call inside a string, template or regex literal is a fixture
 *    source the test plants, not the file's own write, so it is not read.
 *  - A destination that arrives through something the reader does not follow
 *    (a callback or loop variable, a helper in another file) is UNRESOLVED. It
 *    is not passed: `UNRESOLVED_ALLOWED` names each file that has some and how
 *    many, so the blind spot is written down. The count is a ratchet in both
 *    directions: a new unresolved write fails, and so does a count that fell
 *    (lower the number), so the table only shrinks. Most of these are an
 *    mkdtemp folder under `tmpdir()` reached through a helper; none has been
 *    verified one by one.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { checkoutWrites } from "../lib/scratch-roots";

const ROOT = join(import.meta.dir, "..");

// file -> how many distinct unresolved `call destination` pairs it has.
const UNRESOLVED_ALLOWED: Record<string, number> = {
  "test/adr-accepted-workflow.test.ts": 12,
  "test/ai-review-ambient-adc.test.ts": 1,
  "test/ai-review-baseline-seal.test.ts": 1,
  "test/ai-review-claude-install.test.ts": 2,
  "test/ai-review-creds-relocate.test.ts": 2,
  "test/ai-review-ledger-headroom.test.ts": 3,
  "test/ai-review-outcomes-header.test.ts": 3,
  "test/ai-review-unchanged-split-ledger.test.ts": 4,
  "test/ai-review-workflow.test.ts": 6,
  "test/ai-review-write-scope.test.ts": 1,
  "test/bash-write-guard.test.ts": 1,
  "test/behavioral-cache-binds-suite.test.ts": 1,
  "test/brief-policy-pattern.test.ts": 4,
  "test/gate-contracts.test.ts": 2,
  "test/gate-suite-timeouts.test.ts": 2,
  "test/gen-agents-md.test.ts": 1,
  "test/gen-code-map.test.ts": 1,
  "test/github-op.test.ts": 2,
  "test/hand-typed-scan.test.ts": 2,
  "test/helpers/ai-review-scaffold-modules.ts": 1,
  "test/helpers/scaffold-fixture.ts": 6,
  "test/installed-brief.test.ts": 1,
  "test/instruction-surface-budget.test.ts": 2,
  "test/local-review-loop.test.ts": 1,
  "test/orphan-reaper-live.test.ts": 2,
  "test/parallel-ship.test.ts": 2,
  "test/phase-header-flip.test.ts": 4,
  "test/preload-live-login.ts": 8,
  "test/pre-push-hook.test.ts": 1,
  "test/prior-branch-currency.test.ts": 1,
  "test/prior-branch-merged-detection.test.ts": 1,
  "test/prior-branch-remotes.test.ts": 3,
  "test/product-hook-migration.test.ts": 4,
  "test/project-state-suite-isolation.test.ts": 1,
  "test/rendered-surface.test.ts": 2,
  "test/review-execution-reading.test.ts": 2,
  "test/rule-retention-eval-disabled.test.ts": 1,
  "test/rules-frontmatter.test.ts": 3,
  "test/rungate-upgrade-workflow.test.ts": 1,
  "test/scaffold-rehearsal-safety.test.ts": 1,
  "test/scaffold-spec-scope.test.ts": 1,
  "test/sc-guard.test.ts": 3,
  "test/setup-repo-settings.test.ts": 1,
  "test/ship-skill-name.test.ts": 2,
  "test/spec-write-chokepoint.test.ts": 9,
  "test/stage-ladder.test.ts": 1,
  "test/stale-ttl-cleanup-hook.test.ts": 1,
  "test/suite-flake-truncation.test.ts": 1,
  "test/test-suite-budget.test.ts": 3,
  "test/unaccounted-work.test.ts": 2,
  "test/unit/convert-spec.test.ts": 2,
  "test/unit/hook-tree-currency.test.ts": 1,
  "test/unit/installed-hook-currency.test.ts": 4,
  "test/update-project-state.test.ts": 19,
  "test/user-settings-helper.test.ts": 1,
  "test/workflow-security.test.ts": 3,
  "test/workflow-state-write-contract.test.ts": 1,
  "test/work-loop-command.test.ts": 3,
  "test/worktree-census.test.ts": 2,
  "test/worktree-sweep.test.ts": 1,
};

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

function walk(dir: string, out: string[]): void {
  for (const e of readdirSync(dir)) {
    if (e === "fixtures" || e === "node_modules") continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
}

const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 })
  .split("\n")
  .filter(Boolean);

/** A stem names a tracked path: a write there creates no file. */
function isTracked(stem: string): boolean {
  // An all-wildcard leaf (`gates/*`, from a name built by concatenation) names
  // no path, and would match every tracked sibling and hide the write.
  // A stem with any wildcard names a file not yet there, so a tracked sibling
  // that fits the pattern proves nothing about it (review round 2, 'gates/*.ts').
  if (stem.includes("*")) return false;
  const re = new RegExp(
    "^" + stem.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "(/|$)", // regex-backtracking-ok: the pattern is a literal-escaped stem from this repo's own test sources, not external input
  );
  return tracked.some((t) => re.test(t));
}

/** The stems of `stems` that a `.gitignore` with this text does not cover. */
function uncovered(gitignore: string, stems: string[]): string[] {
  const repo = mkdtempSync(join(tmpdir(), "checkout-writes-ignored-"));
  scratch.push(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  writeFileSync(join(repo, ".gitignore"), gitignore);
  const missing: string[] = [];
  for (const stem of stems) {
    const probe = stem.replace(/\*/g, "X");
    // Either the stem itself (a file stem) or something under it (a folder).
    const r = spawnSync("git", ["check-ignore", "--no-index", "-q", "--stdin"], {
      cwd: repo,
      input: `${probe}\n`,
    });
    const r2 = spawnSync("git", ["check-ignore", "--no-index", "-q", "--stdin"], {
      cwd: repo,
      input: `${probe}/probe\n`,
    });
    if (r.status !== 0 && r2.status !== 0) missing.push(stem);
  }
  return missing;
}

interface Found {
  file: string;
  line: number;
  call: string;
  stem: string;
  expr: string;
}

function survey(): { found: Found[]; unresolved: Map<string, Set<string>> } {
  const files: string[] = [];
  walk(join(ROOT, "test"), files);
  const found: Found[] = [];
  const unresolved = new Map<string, Set<string>>();
  for (const f of files) {
    const rel = relative(ROOT, f);
    for (const w of checkoutWrites(readFileSync(f, "utf8"), dirname(rel))) {
      if (w.stem === null) {
        if (!unresolved.has(rel)) unresolved.set(rel, new Set());
        unresolved.get(rel)!.add(`${w.call} ${w.expr}`);
      } else if (!isTracked(w.stem)) {
        found.push({ file: rel, line: w.line, call: w.call, stem: w.stem, expr: w.expr });
      }
    }
  }
  return { found, unresolved };
}

const gitignore = readFileSync(join(ROOT, ".gitignore"), "utf8");
const surveyed = survey();

describe("checkout writes are ignored (#4918)", () => {
  test("every checkout-rooted write a test makes is covered by .gitignore", () => {
    const stems = [...new Set(surveyed.found.map((f) => f.stem))];
    const missing = new Set(uncovered(gitignore, stems));
    const lines = surveyed.found
      .filter((f) => missing.has(f.stem))
      .map((f) => `  ${f.file}:${f.line}  ${f.call}  ${f.stem}`);
    expect(
      lines,
      `A test writes inside the checkout at a path .gitignore does not cover; a killed run leaves it for \`git add -A\` to commit (#4802). Add a .gitignore line under a comment naming the writer, or write under tmpdir() instead:\n${lines.join("\n")}`,
    ).toEqual([]);
  });

  test("the stems the issue named are all found", () => {
    const stems = new Set(surveyed.found.map((f) => f.stem));
    const want = [
      "gates/__run-gate-mutant-*.ts",
      "scripts/.board-file-mutant-*.ts",
      "lib/__sc1483-planted.ts",
      "test/.derived-guard-*",
      "test/.derived-mutant-*",
      "test/.spec-template-*",
      ".rungate-test/ceremony-overrides",
      ".gap-scanner-test",
    ];
    const lacking = want.filter((w) => ![...stems].some((s) => s === w || s.startsWith(`${w}/`)));
    expect(lacking, `the reader no longer finds: ${lacking.join(", ")}`).toEqual([]);
  });

  test("an unresolved target is allowed only where the table names its file and count", () => {
    const got: Record<string, number> = {};
    for (const [file, set] of surveyed.unresolved) got[file] = set.size;
    const wrong = [
      ...Object.entries(got)
        .filter(([f, n]) => UNRESOLVED_ALLOWED[f] !== n)
        .map(([f, n]) => `  ${f}: ${n} unresolved, table says ${UNRESOLVED_ALLOWED[f] ?? 0}`),
      ...Object.keys(UNRESOLVED_ALLOWED)
        .filter((f) => !(f in got))
        .map((f) => `  ${f}: table lists it, no unresolved write left (delete the row)`),
    ];
    expect(
      wrong,
      `The reader cannot resolve a write destination the table does not list. Make it resolvable (write under tmpdir() or bind a visible join(import.meta.dir, ...)), or fix the row in UNRESOLVED_ALLOWED:\n${wrong.join("\n")}`,
    ).toEqual([]);
  });
});

describe("the reader and the .gitignore comparison can fail (#4918 mutants)", () => {
  const T = "test";
  const src = (body: string) =>
    `import { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nimport { tmpdir } from "node:os";\n${body}\n`;

  test("a write at a path built from the checkout is a finding", () => {
    const w = checkoutWrites(
      src(`writeFileSync(join(import.meta.dir, "..", "gates", "x-mutant.ts"), "");`),
      T,
    );
    expect(w.map((x) => x.stem)).toEqual(["gates/x-mutant.ts"]);
  });

  test("the same write under tmpdir() reads clean", () => {
    const w = checkoutWrites(src(`writeFileSync(join(tmpdir(), "x-mutant.ts"), "");`), T);
    expect(w).toEqual([]);
  });

  test("a write call inside a template literal is a planted fixture, not a write", () => {
    const w = checkoutWrites(
      src("const planted = `writeFileSync(join(import.meta.dir, \"gates\", \"x.ts\"), \"\")`;"),
      T,
    );
    expect(w).toEqual([]);
  });

  test("an unresolvable destination reads as unresolved, never as clean", () => {
    const w = checkoutWrites(
      src(`export function put(p: string) { writeFileSync(p, ""); }\nfunction other(q: string) { return q; }\nput(other(process.argv[2]));`),
      T,
    );
    expect(w.length).toBe(1);
    expect(w[0].stem).toBeNull();
  });

  test("an all-wildcard stem is not skipped as tracked", () => {
    const w = checkoutWrites(
      src(`writeFileSync(join(import.meta.dir, "..", "gates", "new-" + process.pid + ".ts"), "");`),
      T,
    );
    expect(w.length).toBe(1);
    expect(w[0].stem).not.toBeNull();
    expect(isTracked("gates/*")).toBe(false);
    // Partly wildcarded: a tracked sibling fits `gates/*.ts` and must not hide it.
    expect(tracked.some((t) => /^gates\/[^/]*\.ts$/.test(t))).toBe(true);
    expect(isTracked("gates/*.ts")).toBe(false);
    expect(isTracked("gates/gate-root.ts")).toBe(tracked.includes("gates/gate-root.ts"));
  });

  test("a covered stem passes and an uncovered one is named", () => {
    expect(uncovered("gates/x-*.ts\n", ["gates/x-*.ts"])).toEqual([]);
    expect(uncovered("", ["gates/x-*.ts"])).toEqual(["gates/x-*.ts"]);
  });

  test("deleting the real .gitignore line for a stem turns the comparison red", () => {
    const stem = surveyed.found.map((f) => f.stem).find((s) => s.startsWith("gates/__run-gate-mutant"));
    expect(stem).toBeDefined();
    expect(uncovered(gitignore, [stem!])).toEqual([]);
    const without = gitignore
      .split("\n")
      .filter((l) => !l.includes("__run-gate-mutant"))
      .join("\n");
    expect(uncovered(without, [stem!])).toEqual([stem!]);
  });
});
