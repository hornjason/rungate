/**
 * #4360: the regular expressions on a diff's added lines that can backtrack super-linearly,
 * read before the push instead of from a CodeQL `js/polynomial-redos` alert after it.
 * `scripts/agent-test.ts` runs it beside the test routers; it can be run alone:
 *
 *   bun scripts/regex-backtracking.ts [--root <dir>] [--base <ref>]
 *
 * Reads only added lines against the merge base with origin/main (`--base` names another
 * ref): the branch's commits, the working tree and untracked files together, so a pattern
 * already on main never blocks a diff that does not touch its line. Prints one
 * `BACKTRACKS file:line: /pattern/ — why` per finding, and one `unchecked …` per pattern the
 * check could not read (built from an expression, does not parse, a class it cannot compare).
 * Unchecked is printed, never passed silently, and does not fail the run. A line carrying
 * `regex-backtracking-ok: <reason>` is waived. The rules are in `lib/regex-backtracking.ts`.
 *
 * Exits FOUND (1) on any finding and REFUSED (2) when the diff cannot be read, so a quiet
 * exit never means "nothing was looked at".
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";

import { checkFile, reportLine } from "../lib/regex-backtracking";

/** The exit code of a finding: one site, so a mutant of it is one edit. */
export const FOUND = 1;
/** The exit code of a diff that could not be read. */
export const REFUSED = 2;

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};

function git(args: string[], cwd: string): string {
  const r = Bun.spawnSync(["git", "-c", "core.quotepath=off", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr.toString().trim().split("\n")[0]}`);
  return r.stdout.toString();
}

/** The path in a `+++ ` header: git appends a tab to a name holding a space and quotes one holding a quote or control character. A header it cannot read throws, so the script exits 2 rather than skipping the file. */
export function headerPath(h: string): string | undefined {
  const raw = h.replace(/\t$/, "");
  if (raw === "/dev/null") return undefined;
  let p = raw;
  if (raw.startsWith('"')) {
    try {
      p = JSON.parse(raw) as string;
    } catch {
      throw new Error(`cannot read the diff header path ${raw}`);
    }
  }
  if (!p.startsWith("b/")) throw new Error(`cannot read the diff header path ${raw}`);
  return p.slice(2);
}

/** The added line numbers per file in a `git diff -U0` text. */
export function addedLines(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let file: string | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = headerPath(line.slice(4));
      if (file && !out.has(file)) out.set(file, new Set());
      continue;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h && file) {
      const start = Number(h[1]);
      const count = h[2] === undefined ? 1 : Number(h[2]);
      for (let k = 0; k < count; k++) out.get(file)!.add(start + k);
    }
  }
  return out;
}

if (import.meta.main) {
  const root = flag("root") ?? process.cwd();
  try {
    const top = git(["rev-parse", "--show-toplevel"], root).trim();
    const ref = flag("base") ?? git(["merge-base", "HEAD", "origin/main"], top).trim();
    const added = addedLines(git(["diff", "-U0", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--no-ext-diff", "--no-renames", "--diff-filter=AM", ref], top));
    for (const p of git(["ls-files", "-z", "--others", "--exclude-standard"], top).split("\0").filter(Boolean)) {
      if (!SOURCE.test(p) || !existsSync(join(top, p))) continue;
      const lines = readFileSync(join(top, p), "utf8").split("\n").length;
      added.set(p, new Set(Array.from({ length: lines }, (_, i) => i + 1)));
    }
    let found = 0;
    let unchecked = 0;
    for (const [file, lines] of added) {
      if (!SOURCE.test(file) || file.startsWith("node_modules/") || !existsSync(join(top, file))) continue;
      for (const r of checkFile(file, readFileSync(join(top, file), "utf8"), lines)) {
        console.log(reportLine(r));
        if (r.verdict === "vulnerable") found++;
        else unchecked++;
      }
    }
    console.error(`regex-backtracking: ${found} pattern(s) on added lines can backtrack super-linearly, ${unchecked} unchecked`);
    process.exit(found > 0 ? FOUND : 0);
  } catch (e) {
    console.error(`regex-backtracking: could not read the diff — ${(e as Error).message.split("\n")[0]}`);
    process.exit(REFUSED);
  }
}
