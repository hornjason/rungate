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
 * literal path `~/.claude/settings.json`. The name may be split across `+` or
 * held in a `const` of the same file. Aliased imports and destructured HOME
 * are not scanned, nor is a home path held in a variable and joined with the
 * name in a later call (`const d = join(homedir(), ".claude"); join(d, "settings.json")`):
 * nothing in the repo writes them.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import ts from "typescript";

const TEST_DIR = import.meta.dir;
const HELPER = "helpers/user-settings.ts";
/** Home spellings, tested on the node's text with spaces removed: `homedir()`, `os.homedir()`, `os?.homedir()`, `os.userInfo().homedir`, `process.env.HOME`, `process.env?.HOME`, `Bun.env["HOME"]`, a backtick key, `globalThis.` in front. */
const HOME_EXPR = /^(?:(?:\w+\??\.)?homedir\(\)|(?:\w+\??\.)?userInfo\(\)\??\.homedir|(?:globalThis\??\.)?(?:process|Bun)\.env(?:\??\.HOME|\??\.?\[["'`]HOME["'`]\]))$/;
/** A file NAMED settings.json or settings.local.json, whole path segment: `app-settings.json` is another file. */
const SETTINGS = /(?:^|[\/\\])settings(?:\.local)?\.json$/;
const HOME_SETTINGS_LITERAL = /^~\/\.claude\/settings(?:\.local)?\.json$/;

/** The lines of `src` where a home settings path is built or named. */
export function homeSettingsReads(file: string, src: string): number[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const lines = new Set<number>();
  /** Whether any node under `n`, itself included, passes `pred`. A block-bodied function is a separate scope, scanned on its own; an expression-bodied one is part of the call. */
  const some = (n: ts.Node, pred: (x: ts.Node) => boolean): boolean =>
    pred(n) || (!(ts.isFunctionLike(n) && "body" in n && n.body && ts.isBlock(n.body)) && ts.forEachChild(n, c => some(c, pred) || undefined) === true);
  const consts = new Map<string, string>();
  /** The text of a string literal, a same-file const holding one, or a `+` chain of them; an operand it cannot read is `\0`. */
  const fold = (x: ts.Node): string | undefined => {
    if (ts.isStringLiteralLike(x)) return x.text;
    if (ts.isIdentifier(x)) return consts.get(x.text);
    if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken) return (fold(x.left) ?? "\0") + (fold(x.right) ?? "\0");
    return undefined;
  };
  const collect = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const t = fold(n.initializer);
      if (t !== undefined && !t.includes("\0")) consts.set(n.name.text, t);
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const isHome = (x: ts.Node) =>
    (ts.isCallExpression(x) && x.arguments.length === 0) || ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)
      ? HOME_EXPR.test(x.getText(sf).replace(/\s+/g, ""))
      : false;
  const isSettingsText = (x: ts.Node) =>
    ((ts.isStringLiteralLike(x) || ts.isIdentifier(x) || ts.isBinaryExpression(x)) && SETTINGS.test(fold(x) ?? "")) ||
    ((ts.isTemplateHead(x) || ts.isTemplateMiddle(x) || ts.isTemplateTail(x)) && SETTINGS.test(x.text));
  const visit = (n: ts.Node): void => {
    const pathExpr = ts.isCallExpression(n) || ts.isTemplateExpression(n) || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken);
    const hit =
      (pathExpr && some(n, isHome) && some(n, isSettingsText)) ||
      (ts.isStringLiteralLike(n) && HOME_SETTINGS_LITERAL.test(n.text));
    if (hit) lines.add(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...lines].sort((a, b) => a - b);
}

/** Every script bun test can run: `.ts .tsx .js .jsx .mts .cts .mjs .cjs`, through symlinks, each real directory once. */
function* testFiles(dir: string, seen = new Set<string>()): Generator<string> {
  const real = realpathSync(dir);
  if (seen.has(real)) return;
  seen.add(real);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const st = e.isSymbolicLink() ? statSync(p, { throwIfNoEntry: false }) : e;
    if (!st) continue;
    if (st.isDirectory()) yield* testFiles(p, seen);
    else if (/\.[cm]?[jt]sx?$/.test(e.name)) yield p;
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
  test("every script under test/, fixtures included, reads none", () => {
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
      writeFileSync(join(dir, "legacy.test.js"), read);
      const outside = mkdtempSync(join(tmpdir(), "rg-2806-linked-"));
      try {
        writeFileSync(join(outside, "c.ts"), read);
        symlinkSync(outside, join(dir, "linked"));
        expect(readsUnder(dir, HELPER)).toEqual({ reads: ["b.test.ts:1", "fixtures/deep/a.ts:1", "legacy.test.js:1", "linked/c.ts:1"].sort(), scanned: 4 });
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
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
    ["single-quoted bracket HOME", `readFileSync(join(process.env['HOME']!, ".claude", "settings.json"));`],
    ["optional-chained HOME", `readFileSync(join(process.env?.HOME ?? "", ".claude", "settings.json"));`],
    ["a function elsewhere in the same call", `const p = join(homedir(), ".claude", ["settings.json"].find(f => exists(f)));`],
    ["a name split across +", `const p = join(homedir(), ".claude", "settings" + ".json");`],
    ["a name held in a constant", `const NAME = "settings.json"; const p = join(homedir(), ".claude", NAME);`],
    ["template key HOME", "readFileSync(join(process.env[`HOME`]!, \".claude\", \"settings.json\"));"],
    ["userInfo homedir", `readFileSync(join(os.userInfo().homedir, ".claude", "settings.json"));`],
    ["padded bracket HOME", `readFileSync(join(process.env[ "HOME" ], ".claude", "settings.json"));`],
    ["globalThis HOME", `readFileSync(join(globalThis.process.env.HOME!, ".claude", "settings.json"));`],
    ["home + a split name in one chain", `const p = homedir() + "/.claude/settings" + ".json";`],
    ["a split name through a const stem", `const STEM = "settings"; const p = join(homedir(), ".claude", STEM + ".json");`],
    ["a name in an expression-bodied callback", `readFileSync(join(homedir(), ".claude", pick(() => "settings.json")));`],
    ["tilde literal", `const p = "~/.claude/settings.json";`],
  ])("a planted read is refused by line: %s", (_name, body) => {
    expect(homeSettingsReads("planted.ts", `// line 1\n${body}\n`)).toEqual([2]);
  });

  test.each([
    ["a temp home", `const p = join(home, ".claude", "settings.json");`],
    ["the repo's own settings", `const p = join(ROOT, ".claude", "settings.json");`],
    ["home, not a settings file", `const p = join(homedir(), ".pai", "hooks");`],
    ["a message that names the path", `expect(x, "reads ~/.claude/settings.json through the helper").toBe(1);`],
    ["another file with settings.json in its name", `const p = join(homedir(), ".config", "app-settings.json");`],
    ["a comment", `// join(homedir(), ".claude", "settings.json")\nconst x = 1;`],
    ["a test body that mentions both far apart", `test("t", () => {\n  const h = homedir();\n  const s = "settings.json";\n});`],
  ])("left alone: %s", (_name, body) => {
    expect(homeSettingsReads("clean.ts", body)).toEqual([]);
  });
});
