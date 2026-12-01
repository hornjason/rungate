#!/usr/bin/env bun
/**
 * Which eval cases a pull request owes, from the briefs it removed a line from (#2605).
 *
 * ```
 * bun scripts/brief-eval-cases.ts --base origin/main [--head HEAD] [--project .]
 * ```
 *
 * Prints one `claude plugin eval --case` glob per brief that lost a line, one
 * per line (`aditi-*`), and nothing when no brief did. A brief that lost a
 * line and has no case under `evals/<brief>-*` is refused by name on stderr,
 * exit 1: a line removed with nothing to run is the thing the check exists to
 * stop. A diff that could not be read is refused too, never printed as "no
 * brief changed", since an empty answer is also the answer for a clean pull
 * request.
 *
 * `.github/workflows/brief-evals.yml` runs what this prints. The decision lives
 * here, in plain code, so `test/brief-eval-cases.test.ts` can run it; the live
 * model run cannot be run there.
 *
 * - A removed line is a deleted line or a modified one (`git diff --numstat`
 *   counts both as deleted): the old wording is gone either way.
 * - `templates/agent-briefs/_shared.md` is not a brief and is never injected
 *   into one, so it owes no cases.
 * - The script has no relative imports, so the test's mutant copy of it loads.
 */
import { spawnSync } from "child_process";
import { existsSync, readdirSync } from "fs";
import { join } from "path";

/** The one place a refusal's exit code is written. */
export const REFUSE_EXIT = 1;

const BRIEFS_DIR = "templates/agent-briefs";

export interface Run {
  brief: string;
  glob: string;
  cases: string[];
}

/**
 * The briefs that lost at least one line, from `git diff --numstat -z` text
 * (NUL-terminated entries: without -z git quotes a path with a space or a
 * non-ASCII letter, and a quoted path would be read as "not a brief"). Sorted,
 * once each.
 */
export function briefsThatLostALine(numstat: string): string[] {
  const briefs = new Set<string>();
  for (const line of numstat.split("\0")) {
    if (line === "") continue;
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) throw new Error(`not a numstat line: ${JSON.stringify(line)}`);
    const [, , deleted, path] = m;
    const inBriefs = path.startsWith(`${BRIEFS_DIR}/`) && !path.slice(BRIEFS_DIR.length + 1).includes("/") && path.endsWith(".md");
    if (!inBriefs) continue;
    if (deleted === "-") throw new Error(`binary numstat entry for ${path}: cannot count its removed lines`);
    const name = path.slice(BRIEFS_DIR.length + 1, -".md".length);
    if (name.startsWith("_")) continue;
    if (Number(deleted) > 0) briefs.add(name);
  }
  return [...briefs].sort();
}

/** A case is a directory `<evalsDir>/<brief>-*` holding a case.yaml. */
export function casesFor(brief: string, evalsDir: string): string[] {
  if (!existsSync(evalsDir)) return [];
  return readdirSync(evalsDir, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name.startsWith(`${brief}-`) && existsSync(join(evalsDir, e.name, "case.yaml")))
    .map(e => e.name)
    .sort();
}

export function resolveRuns(briefs: string[], evalsDir: string): { runs: Run[]; uncovered: string[] } {
  const runs: Run[] = [];
  const uncovered: string[] = [];
  for (const brief of briefs) {
    const cases = casesFor(brief, evalsDir);
    if (cases.length === 0) uncovered.push(brief);
    else runs.push({ brief, glob: `${brief}-*`, cases });
  }
  return { runs, uncovered };
}

function arg(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
}

function main(argv: string[]): number {
  const base = arg(argv, "--base");
  if (!base) {
    console.error("brief-eval-cases: --base <ref> is required: the diff is read from it, and none is guessed");
    return REFUSE_EXIT;
  }
  const head = arg(argv, "--head") ?? "HEAD";
  const project = arg(argv, "--project") ?? process.cwd();

  const diff = spawnSync("git", ["diff", "--numstat", "-z", "--no-renames", `${base}...${head}`, "--", BRIEFS_DIR], { cwd: project, encoding: "utf-8" });
  if (diff.status !== 0) {
    console.error(`brief-eval-cases: git diff ${base}...${head} failed, so no brief was read: ${(diff.stderr || String(diff.error)).trim()}`);
    return REFUSE_EXIT;
  }

  let briefs: string[];
  try {
    briefs = briefsThatLostALine(diff.stdout);
  } catch (e) {
    console.error(`brief-eval-cases: ${(e as Error).message}`);
    return REFUSE_EXIT;
  }

  const { runs, uncovered } = resolveRuns(briefs, join(project, "evals"));
  for (const brief of uncovered) {
    console.error(`brief-eval-cases: ${BRIEFS_DIR}/${brief}.md lost a line and has no eval case: add evals/${brief}-<name>/case.yaml first`);
  }
  if (uncovered.length > 0) return REFUSE_EXIT;
  for (const r of runs) console.log(r.glob);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
