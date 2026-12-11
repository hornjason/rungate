/**
 * #4360 — `bun scripts/agent-test.ts` reports a regular expression on an added line that can
 * backtrack super-linearly, before the push, instead of from CodeQL's js/polynomial-redos after it.
 *
 * The fixtures are the three heads of PR #4320's `absentPaths` (scripts/detect-sc-drift.ts): the
 * pattern at b2389c89e, the two at 66300f7ed, and main's character walk. They are embedded, not
 * read from git, so a shallow clone runs the same cases.
 *
 *   WITNESS  the b2389c89e and 66300f7ed patterns are reported, with file and line.
 *   CONTROL  main's walk (read from the tree) is not.
 *   WITNESS  an unparseable pattern and a `new RegExp(<expression>)` come back `unchecked`.
 *   WITNESS  the script reads added lines only, and exits non-zero on a finding.
 *   MUTANT   the script with FOUND = 0 and the reader with `readRegex` always "ok" go green on the
 *            same input the real ones fail (the break, performed and observed).
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { checkFile, findPatterns, readRegex, reportLine } from "../lib/regex-backtracking";
import { addedLines, headerPath } from "../scripts/regex-backtracking";

setDefaultTimeout(30_000);

const ROOT = join(import.meta.dir, "..");
const LIB = join(ROOT, "lib", "regex-backtracking.ts");
const SCRIPT = join(ROOT, "scripts", "regex-backtracking.ts");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

// b2389c89e scripts/detect-sc-drift.ts:84-86 — the literal on :85 (the alert came at its use, :86)
const B2389 = [
  "export function absentPaths(statement: string): Set<string> {",
  "  const out = new Set<string>();",
  "  const run = /((?:`[^`]+`(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+))*`[^`]+`)\\s+(?:do|does) not exist\\b/g;",
  "  for (const m of statement.matchAll(run)) out.add(m[1]!);",
  "  return out;",
  "}",
].join("\n");

// 66300f7ed scripts/detect-sc-drift.ts:87-89 — the sticky patterns CodeQL flagged at their uses
const R66300 = [
  "export function absentPaths(statement: string): Set<string> {",
  "  const token = /`([^`]+)`/y;",
  "  const sep = /\\s*,\\s*(?:and\\s+)?|\\s+and\\s+/y;",
  "  const verb = /\\s+(?:do|does) not exist\\b/y;",
  "  return new Set([statement, String(token), String(sep), String(verb)]);",
  "}",
].join("\n");

const reports = (src: string, file = "x.ts") => checkFile(file, src);
const vulnerable = (src: string) => reports(src).filter((r) => r.verdict === "vulnerable");

describe("#4360: the PR #4320 fixtures", () => {
  test("the b2389c89e pattern is reported, with its file and line", () => {
    const v = vulnerable(B2389);
    expect(v.map((r) => [r.file, r.line])).toEqual([["x.ts", 3]]);
    expect(reportLine(v[0]!)).toMatch(/^BACKTRACKS x\.ts:3: \/\(\(\?:`/);
  });

  test("the 66300f7ed patterns are reported on their own lines", () => {
    expect(vulnerable(R66300).map((r) => r.line)).toEqual([3, 4]);
  });

  test("main's character walk is not reported, nor is anything unchecked in it", () => {
    const text = readFileSync(join(ROOT, "scripts", "detect-sc-drift.ts"), "utf8");
    const from = text.split("\n").findIndex((l) => l.startsWith("export function absentPaths")) + 1;
    expect(from, "absentPaths is in scripts/detect-sc-drift.ts").toBeGreaterThan(0);
    const to = from + text.split("\n").slice(from).findIndex((l) => l === "}");
    const inWalk = checkFile("scripts/detect-sc-drift.ts", text).filter((r) => r.line >= from && r.line <= to);
    expect(inWalk).toEqual([]);
    expect(findPatterns(text).filter((p) => p.line >= from && p.line <= to).length, "the walk has patterns to read").toBeGreaterThan(0);
  });
});

describe("#4360: the rules", () => {
  test("an apostrophe in JSX text does not hide a regex on the next line", () => {
    const src = "<p>Don't</p>\nconst r = /(a+)+$/;\nconst s = 'x';\n";
    expect(findPatterns(src).map(p => p.line)).toEqual([2]);
  });
  test("a nested repeat is still reported when ^ appears under the m flag", () => {
    expect(readRegex("^(a+)+\\$", "m").verdict).toBe("vulnerable");
  });
  test("a leading ^ under the m flag is not an anchor", () => {
    expect(readRegex("^[\\s\\S]*x", "m").verdict).toBe("vulnerable");
    expect(readRegex("^[\\s\\S]*x", "").verdict).toBe("ok");
  });
  const bad = ["(a+)+$", "(a|a)*b", "^\\s*,?\\s*x", "(?:\\s*,\\s*)*x"];
  const good = ["^\\s+", "\\w+", "^[a-z]+\\.[a-z]+$", "`([^`]+)`", "^\\d{1,3}$"];
  for (const p of bad) test(`/${p}/ is vulnerable`, () => expect(readRegex(p).verdict).toBe("vulnerable"));
  for (const p of good) test(`/${p}/ is ok`, () => expect(readRegex(p).verdict).toBe("ok"));

  test("an unparseable pattern is unchecked, never ok", () => {
    const r = readRegex("(unclosed");
    expect(r.verdict).toBe("unchecked");
    expect(r.reason.length).toBeGreaterThan(0);
  });

  test("new RegExp built from an expression is unchecked; from a literal it is read", () => {
    const r = reports('const a = new RegExp(prefix + "x");\nconst b = new RegExp("(a+)+$");\n');
    expect(r.map((x) => [x.line, x.verdict])).toEqual([[1, "unchecked"], [2, "vulnerable"]]);
  });

  test("new RegExp with a concatenated argument is unchecked, never read as its first fragment", () => {
    for (const src of [
      'const b = new RegExp("^x" + "(a+)+$");',
      'const a = new RegExp("^" + part + "(\\\\s*,\\\\s*)*x");',
      "const c = new RegExp(String.raw`^x` + String.raw`(a+)+$`);",
    ]) {
      expect(reports(src).map((r) => r.verdict), src).toEqual(["unchecked"]);
    }
    expect(reports('const ok = new RegExp("^a+$", "i");')).toEqual([]);
  });

  test("a regex-backtracking-ok: comment on the line waives it", () => {
    expect(vulnerable("const a = /(a+)+$/; // regex-backtracking-ok: input is a 3-char token\n")).toEqual([]);
    expect(vulnerable("const a = /(a+)+$/;\n").length).toBe(1);
  });

  test("a pattern off the added lines is not read", () => {
    const text = "const old = /(a+)+$/;\nconst fresh = /(b+)+$/;\n";
    expect(checkFile("x.ts", text, new Set([2])).map((r) => r.line)).toEqual([2]);
    expect(checkFile("x.ts", text, new Set())).toEqual([]);
  });
});

describe("#4391: ^ under the m flag is a line anchor when no repeat can cross a line", () => {
  // The line PR #4341's merge commit 857fa0304 added at test/board-status-sweep.test.ts:2424.
  const COMMENT_STRIP = 'const s = source.replace(/\\/\\*[\\s\\S]*?\\*\\//g, "").replace(/^[ \\t]*\\/\\/.*$/gm, "");\n';
  test("857fa0304's comment strip reads no vulnerable report", () => {
    expect(findPatterns(COMMENT_STRIP).map((p) => p.flags)).toContain("gm"); // the pattern was found, not skipped
    expect(checkFile("test/board-status-sweep.test.ts", COMMENT_STRIP).filter((x) => x.verdict === "vulnerable")).toEqual([]);
  });
  const ok = [
    "^[ \\t]*\\/\\/.*$",
    "^[ \\t]+[-*][ \\t]+\\[[ xX]\\][ \\t]+(SC-\\d+):",
    "^[ \\t]*#{1,6}[ \\t]",
    "^[ \\t]*#(?!!)",
    "^.*\\btimeout:",
  ];
  for (const p of ok) test(`/${p}/m is ok: no repeat can cross a line`, () => expect(readRegex(p, "m").verdict).toBe("ok"));
  const vulnerable = [
    "^\\s*\\/\\/.*$", // \s matches \n
    "^[ \\t]*[^x]*x", // a negated class matches \n
    "^[\\s\\S]*x",
    "^\\W*x", // \W matches \n
    "^(?!\\s*#).*bunx", // the \s* sits in a lookahead
    '^ +# UNPINNED:[\\s\\S]*?bun-version: "latest"$', // repeated prefix lines make it quadratic
    "^a|[ \\t]*b", // a branch with no ^ starts unanchored
    "^(a+)+$", // R1 does not depend on the anchor
  ];
  for (const p of vulnerable) test(`/${p}/m stays vulnerable`, () => expect(readRegex(p, "m").verdict).toBe("vulnerable"));
  test("a line-crossing repeat under the s flag makes . cross a line", () => {
    expect(readRegex("^[ \\t]*\\/\\/.*$", "ms").verdict).toBe("vulnerable");
  });
});

describe("#4360: scripts/regex-backtracking.ts", () => {
  const git = (dir: string, ...a: string[]) => {
    const r = Bun.spawnSync(["git", "-C", dir, ...a], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr.toString()}`);
  };
  // A repo whose main already carries a bad pattern (line 1), with origin/main pointing at it.
  function repo(): string {
    const dir = tmp("rg-regex-bt-");
    git(dir, "init", "-q");
    Bun.spawnSync(["git", "-C", dir, "config", "user.email", "t@example.com"]);
    Bun.spawnSync(["git", "-C", dir, "config", "user.name", "t"]);
    writeFileSync(join(dir, "old.ts"), "export const old = /(a+)+$/;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "base");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    return dir;
  }
  const run = (script: string, dir: string) =>
    Bun.spawnSync(["bun", script, "--root", dir], { stdout: "pipe", stderr: "pipe" });

  // The script's one relative import is carried to a mutant as an absolute path.
  const IMPORT = 'from "../lib/regex-backtracking"';
  function mutantScript(edit: (s: string) => string): string {
    const src = readFileSync(SCRIPT, "utf8");
    expect(src.split(IMPORT).length - 1, "the lib import is one site").toBe(1);
    const out = edit(src.replace(IMPORT, `from ${JSON.stringify(LIB)}`));
    expect(out, "a relative import would kill the mutant on resolution").not.toMatch(/from\s+["']\./);
    const f = join(tmp("rg-regex-bt-mutant-"), "regex-backtracking.ts");
    writeFileSync(f, out);
    return f;
  }

  test("addedLines keeps only the lines a -U0 diff adds", () => {
    const diff = "+++ b/a.ts\n@@ -1,2 +1,3 @@\n+x\n+y\n+z\n@@ -9 +11 @@\n+w\n+++ /dev/null\n";
    expect([...addedLines(diff).get("a.ts")!].sort((a, b) => a - b)).toEqual([1, 2, 3, 11]);
  });

  test("a bad pattern already on main does not fail; one added does, naming file and line", () => {
    const dir = repo();
    const clean = run(SCRIPT, dir);
    expect(clean.exitCode, clean.stderr.toString()).toBe(0);
    expect(clean.stdout.toString()).not.toContain("BACKTRACKS");

    writeFileSync(join(dir, "old.ts"), `export const old = /(a+)+$/;\n${B2389}\n`);
    const r = run(SCRIPT, dir);
    expect(r.exitCode, r.stderr.toString()).toBe(1);
    expect(r.stdout.toString()).toContain("BACKTRACKS old.ts:4:"); // :3 of the fixture, after the old line
    expect(r.stdout.toString()).not.toContain("old.ts:1:");
  });

  test("an untracked file is read whole", () => {
    const dir = repo();
    writeFileSync(join(dir, "fresh.ts"), B2389);
    const r = run(SCRIPT, dir);
    expect(r.exitCode, r.stderr.toString()).toBe(1);
    expect(r.stdout.toString()).toContain("BACKTRACKS fresh.ts:3:");
  });

  test("an unchecked pattern is printed and does not fail the run", () => {
    const dir = repo();
    writeFileSync(join(dir, "u.ts"), 'export const r = new RegExp(String(Date.now()));\n');
    const r = run(SCRIPT, dir);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(r.stdout.toString()).toContain("unchecked u.ts:1:");
  });

  test("a diff it cannot read exits 2, not 0", () => {
    const dir = tmp("rg-regex-bt-norepo-");
    const r = run(SCRIPT, dir);
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("could not read the diff");
  });

  test("MUTANT: FOUND = 0 passes the input the real script fails (the break, observed)", () => {
    const src = readFileSync(SCRIPT, "utf8");
    expect(src.match(/export const FOUND = 1;/g)?.length, "FOUND is defined once").toBe(1);
    expect(src.match(/process\.exit\((?!found > 0 \? FOUND|REFUSED)/g), "no exit bypasses the constants").toBeNull();
    const mutant = mutantScript((s) => s.replace("export const FOUND = 1;", "export const FOUND = 0;"));
    const dir = repo();
    writeFileSync(join(dir, "fresh.ts"), B2389);
    expect(run(SCRIPT, dir).exitCode).toBe(1);
    const m = run(mutant, dir);
    expect(m.exitCode, m.stderr.toString()).toBe(0);
    expect(m.stdout.toString(), "the mutant ran and still printed the finding").toContain("BACKTRACKS fresh.ts:3:");
  });

  test("MUTANT: a readRegex that always says ok reports nothing on the fixtures (the break, observed)", async () => {
    const src = readFileSync(LIB, "utf8");
    const sig = 'export function readRegex(source: string, flags = ""): Reading {';
    expect(src.split(sig).length - 1, "readRegex is defined once").toBe(1);
    expect(src, "the lib has no relative import").not.toMatch(/from\s+["']\./);
    const f = join(tmp("rg-regex-bt-mutant-"), "regex-backtracking.ts");
    writeFileSync(f, src.replace(sig, `export function readRegex(source: string, flags = ""): Reading { return { verdict: "ok", reason: "" }; }\nfunction realReadRegex(source: string, flags = ""): Reading {`));
    const mutant = (await import(f)) as typeof import("../lib/regex-backtracking");
    expect(mutant.readRegex("(a+)+$").verdict).toBe("ok");
    expect(vulnerable(B2389).length, "the real reader fails the fixture").toBe(1);
    expect(mutant.checkFile("x.ts", B2389).filter((r) => r.verdict === "vulnerable")).toEqual([]);
    expect(mutant.checkFile("x.ts", R66300).filter((r) => r.verdict === "vulnerable")).toEqual([]);
  });
});

describe("#4360: the +++ header path", () => {
  test("a trailing tab, a quoted name and /dev/null are read; an unreadable header throws", () => {
    expect(headerPath("b/scripts/my tool.ts\t")).toBe("scripts/my tool.ts");
    expect(headerPath('"b/a\\"b.ts"')).toBe('a"b.ts');
    expect(headerPath("/dev/null")).toBeUndefined();
    expect(() => headerPath("w/x.ts")).toThrow();
    expect(addedLines("+++ b/scripts/my tool.ts\t\n@@ -0,0 +1 @@\n+x\n").get("scripts/my tool.ts")?.has(1)).toBe(true);
  });
});
