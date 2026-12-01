/**
 * #2806: nothing under `test/` reads a home settings file except through
 * `test/helpers/user-settings.ts`.
 *
 * `~/.claude/settings.json` holds the machine's tokens, and a test that reads
 * it and fails can print them (#2786). #2792 moved every read behind the
 * helper; this is the scan that stops the next test reading the file itself.
 *
 * The scan is the basic one, by Jason's narrowing of this issue: a path built
 * from home (`homedir()`, `process.env.HOME`, `Bun.env.HOME`) that names
 * `settings.json` or `settings.local.json` in the same expression, or the
 * literal path `~/.claude/settings.json`. Aliased imports, destructured HOME
 * and symlink chains are not scanned: nothing in the repo writes them.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import ts from "typescript";

const TEST_DIR = import.meta.dir;
const HELPER = "helpers/user-settings.ts";
const HOME_EXPR = /^(?:(?:\w+\.)?homedir\(\)|(?:process|Bun)\.env(?:\.HOME|\["HOME"\]))$/;
const SETTINGS = /settings(?:\.local)?\.json/;
const HOME_SETTINGS_LITERAL = /^~\/\.claude\/settings(?:\.local)?\.json$/;

/** The lines of `src` where a home settings path is built or named. */
export function homeSettingsReads(file: string, src: string): number[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const lines = new Set<number>();
  const hasFunction = (n: ts.Node): boolean => ts.isFunctionLike(n) || ts.forEachChild(n, hasFunction) === true;
  /** Whether any node under `n`, itself included, passes `pred`: code and literal text are told apart this way. */
  const some = (n: ts.Node, pred: (x: ts.Node) => boolean): boolean => pred(n) || ts.forEachChild(n, c => some(c, pred) || undefined) === true;
  const isHome = (x: ts.Node) =>
    (ts.isCallExpression(x) && x.arguments.length === 0) || ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) ? HOME_EXPR.test(x.getText(sf)) : false;
  const isSettingsText = (x: ts.Node) =>
    (ts.isStringLiteralLike(x) && SETTINGS.test(x.text)) || ((ts.isTemplateHead(x) || ts.isTemplateMiddle(x) || ts.isTemplateTail(x)) && SETTINGS.test(x.text));
  const visit = (n: ts.Node): void => {
    const pathExpr = ts.isCallExpression(n) || ts.isTemplateExpression(n) || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken);
    const hit =
      (pathExpr && !hasFunction(n) && some(n, isHome) && some(n, isSettingsText)) ||
      (ts.isStringLiteralLike(n) && HOME_SETTINGS_LITERAL.test(n.text));
    if (hit) lines.add(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...lines].sort((a, b) => a - b);
}

function* testFiles(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* testFiles(p);
    else if (e.name.endsWith(".ts")) yield p;
  }
}

/** Every home settings read under `dir`, fixtures included, as `<file>:<line>`, outside `helper`. */
function readsUnder(dir: string, helper: string): { reads: string[]; scanned: number } {
  const reads: string[] = [];
  let scanned = 0;
  for (const p of testFiles(dir)) {
    const rel = relative(dir, p);
    if (rel === helper) continue;
    scanned++;
    for (const line of homeSettingsReads(p, readFileSync(p, "utf-8"))) reads.push(`${rel}:${line}`);
  }
  return { reads: reads.sort(), scanned };
}

describe("#2806 no test reads a home settings file except through the helper", () => {
  test("every .ts file under test/, fixtures included, reads none", () => {
    const { reads, scanned } = readsUnder(TEST_DIR, HELPER);
    expect(scanned, "the scan found no test files to read").toBeGreaterThan(100);
    expect(reads, "a test reads a home settings file; go through test/helpers/user-settings.ts").toEqual([]);
  });

  test("the walk reaches a nested fixture and spares only the helper", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-2806-walk-"));
    try {
      mkdirSync(join(dir, "fixtures", "deep"), { recursive: true });
      mkdirSync(join(dir, "helpers"));
      const read = `readFileSync(join(homedir(), ".claude", "settings.json"));\n`;
      writeFileSync(join(dir, "fixtures", "deep", "a.ts"), read);
      writeFileSync(join(dir, "b.test.ts"), read);
      writeFileSync(join(dir, HELPER), read);
      expect(readsUnder(dir, HELPER)).toEqual({ reads: ["b.test.ts:1", "fixtures/deep/a.ts:1"].sort(), scanned: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["join from homedir", `const p = join(homedir(), ".claude", "settings.json");`],
    ["os.homedir member call", `const p = os.homedir() + "/.claude/settings.local.json";`],
    ["template from HOME", "const p = `${process.env.HOME}/.claude/settings.json`;"],
    ["bracket HOME", `readFileSync(join(process.env["HOME"]!, ".claude", "settings.json"));`],
    ["Bun.env.HOME", `readFileSync(resolve(Bun.env.HOME!, ".claude", "settings.json"));`],
    ["tilde literal", `const p = "~/.claude/settings.json";`],
  ])("a planted read is refused by line: %s", (_name, body) => {
    expect(homeSettingsReads("planted.ts", `// line 1\n${body}\n`)).toEqual([2]);
  });

  test.each([
    ["a temp home", `const p = join(home, ".claude", "settings.json");`],
    ["the repo's own settings", `const p = join(ROOT, ".claude", "settings.json");`],
    ["home, not a settings file", `const p = join(homedir(), ".pai", "hooks");`],
    ["a message that names the path", `expect(x, "reads ~/.claude/settings.json through the helper").toBe(1);`],
    ["a comment", `// join(homedir(), ".claude", "settings.json")\nconst x = 1;`],
    ["a test body that mentions both far apart", `test("t", () => {\n  const h = homedir();\n  const s = "settings.json";\n});`],
  ])("left alone: %s", (_name, body) => {
    expect(homeSettingsReads("clean.ts", body)).toEqual([]);
  });
});
