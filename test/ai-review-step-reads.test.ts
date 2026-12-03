import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { stripComments } from "./helpers/strip-comments";

/**
 * Nothing reads `lib/scaffold/ai-review-step.ts` as a file except the closure
 * helper (#3494, continuing #3191).
 *
 * That module is about to be split into sibling modules. A suite that reads
 * `ai-review-step.ts` alone and scans the text keeps passing after code moves
 * into a sibling, because the scanner no longer sees the code it was written
 * to see: a check narrower than what it checks. `closureText()` in
 * `test/helpers/ai-review-scaffold-modules.ts` reads the whole sibling closure,
 * so a scanner that goes through it follows the code.
 *
 * What counts as a read: a call to a file reader (`readFileSync`, `readFile`,
 * `Bun.file`, `copyFileSync`, `cpSync`, `createReadStream`, or a subprocess
 * such as `cat` handed the path), bare or through a namespace (`fs.`, `fsp.`)
 * or an `as` alias, whose argument text names `ai-review-step` or names a
 * variable bound to it (through `const`, a `for ... of` loop, or another such
 * variable), plus a `with { type: "text" }` import of it. Comments are blanked
 * first, so a comment saying what the module holds is not a read.
 *
 * What it does not catch, so nobody reads a green run as more than this: a
 * path assembled from pieces that never spell `ai-review-step` in one literal;
 * an object property or a function parameter carrying the path (`o.path`, a
 * local `read(name)` wrapper); a file in a directory outside `ROOTS`, and any
 * file that is not `.ts`. Holders are matched per file, not per block, so an
 * unrelated variable of the same name can raise a false positive. `GOOD` and
 * `BAD` below are the spellings it was built against, so a narrowing of the
 * detector turns them red.
 */

const ROOT = resolve(import.meta.dir, "..");

/**
 * The helper that owns the read, the suite that pins the helper to the file,
 * and this file, whose `BAD` table spells the reads it must find.
 */
const EXEMPT = new Set([
  "test/helpers/ai-review-scaffold-modules.ts",
  "test/ai-review-scaffold-modules.test.ts",
  "test/ai-review-step-reads.test.ts",
]);

/** The code roots a read can live in. */
const ROOTS = ["test", "scripts", "lib", "gates", "hooks", "bin", "workflows", "evals"];

// Escapes every regex metacharacter, backslash included.
const escapeRegExp = (t: string) => t.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

const READERS = [
  "readFileSync",
  "readFile",
  "Bun.file",
  "copyFileSync",
  "cpSync",
  "createReadStream",
  // A subprocess handed the path, e.g. `cat` or `grep` over it.
  "spawnSync",
  "spawn",
  "execFileSync",
  "execSync",
];

/** The text between the parenthesis at `open` and its match, or the rest of the source. */
function balanced(src: string, open: number): string {
  let depth = 0;
  let quote = "";
  for (let i = open; i < src.length; i++) {
    const c = src[i]!;
    if (quote !== "") {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return src.slice(open + 1, i);
  }
  return src.slice(open + 1);
}

/**
 * The initialiser at `at`, when it is a path expression: a `join(`/`resolve(`
 * call (as `path.join(` too) or one quoted string, and nothing else.
 */
function pathExpression(src: string, at: number): string {
  const callAt = /(?:[\w$]+\.)?(?:join|resolve)\s*\(/y; // sticky: matches at `at` only, no fixed window
  callAt.lastIndex = at;
  const call = callAt.exec(src);
  if (call !== null) return balanced(src, at + call[0].length - 1);
  const q = src[at];
  if (q === '"' || q === "'" || q === "`") {
    const end = src.indexOf(q, at + 1);
    return end < 0 ? "" : src.slice(at, end + 1);
  }
  return "";
}

/** The reads of `ai-review-step` in a source, each as the call's argument text. */
function directReads(source: string): string[] {
  const src = stripComments(source);
  // A name the module's path is bound to: `const P = join(.., "ai-review-step.ts")`, a
  // quoted path, a `for (const P of [..])` loop over a list holding one, or a path built
  // from another holder. Taken to a fixed point. Only an initialiser that IS a path
  // expression counts (`join(`/`resolve(` or one string literal): a table of file names
  // that mentions the module among others is data, and treating it as a path made every
  // later `readFileSync(table)` look like a read. Scoped to the file, not the block.
  const NAMES_MODULE = /["'`][^"'`]*ai-review-step(?:\.ts)?["'`]/;
  const bindings = [
    ...[...src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*/g)].map(
      (m) => [m[1]!, pathExpression(src, m.index! + m[0].length)] as const,
    ),
    ...[...src.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s*\[([^\]]*)\]/g)].map(
      (m) => [m[1]!, m[2]!] as const,
    ),
  ];
  const wordIn = (name: string, text: string) =>
    new RegExp(`(?<![\\w$.])${escapeRegExp(name)}(?![\\w$])`).test(text);
  const holders = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, init] of bindings) {
      if (holders.has(name)) continue;
      if (NAMES_MODULE.test(init) || [...holders].some((h) => wordIn(h, init))) {
        holders.add(name);
        grew = true;
      }
    }
  }
  // `import { readFileSync as rf }` makes `rf` a reader.
  const readers = [...READERS];
  for (const m of src.matchAll(/\b([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)/g)) {
    if (READERS.includes(m[1]!)) readers.push(m[2]!);
  }
  const found: string[] = [];
  for (const reader of readers) {
    // `fs.readFileSync(` and `fsp.readFile(` count: only a word character before the name excludes it.
    const call = new RegExp(`(?<![\\w$])${escapeRegExp(reader)}\\s*\\(`, "g");
    for (const m of src.matchAll(call)) {
      const arg = balanced(src, m.index! + m[0].length - 1);
      const named = [...holders].some((h) => wordIn(h, arg));
      if (arg.includes("ai-review-step") || named) found.push(`${reader}(${arg.trim().replace(/\s+/g, " ")})`);
    }
  }
  // `import text from "./ai-review-step.ts" with { type: "text" }` reads it as a file.
  for (const m of src.matchAll(/\bfrom\s*["'][^"']*ai-review-step[^"']*["']\s*(?:with|assert)\s*\{[^}]*type\s*:\s*["']text["']/g)) {
    found.push(m[0].replace(/\s+/g, " "));
  }
  return found;
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === "node_modules" || e.name === "fixtures" ? [] : walk(join(dir, e.name));
    return e.name.endsWith(".ts") ? [join(dir, e.name)] : [];
  });
}

const BAD: Record<string, string> = {
  "a literal in the call": `readFileSync(join(REPO, "lib/scaffold/ai-review-step.ts"), "utf-8")`,
  "join segments": `readFileSync(join("lib", "scaffold", "ai-review-step.ts"), "utf8")`,
  "a constant holding the path": `const SOURCE_PATH = join(ROOT, "lib", "scaffold", "ai-review-step.ts");\nconst s = readFileSync(SOURCE_PATH, "utf-8");`,
  "a constant, the path over several lines": `const P = join(\n  ROOT,\n  "ai-review-step.ts",\n);\nreadFileSync(\n  P,\n  "utf-8",\n)`,
  "Bun.file": `await Bun.file(join(LIB, "scaffold", "ai-review-step.ts")).text()`,
  "a namespace import": `import * as fs from "node:fs";\nfs.readFileSync(join(R, "lib/scaffold/ai-review-step.ts"))`,
  "a promises namespace": `await fsp.readFile(join(R, "lib/scaffold/ai-review-step.ts"), "utf8")`,
  "an aliased import": `import { readFileSync as rf } from "fs";\nrf(join(R, "ai-review-step.ts"))`,
  "a holder built from a holder": `const A = join(R, "ai-review-step.ts");\nconst C = join(A);\nreadFileSync(C)`,
  "a loop over the path": `for (const p of ["lib/scaffold/ai-review-step.ts"]) {\n  readFileSync(join(R, p));\n}`,
  "a subprocess over the path": `Bun.spawnSync(["grep", "-c", "x", join(R, "lib/scaffold/ai-review-step.ts")])`,
  "a text import": `import src from "../lib/scaffold/ai-review-step.ts" with { type: "text" };`,
  "a copy": `copyFileSync(join(LIB, "scaffold/ai-review-step.ts"), dest)`,
};

const GOOD: Record<string, string> = {
  "the closure helper": `const src = closureText();`,
  "a comment naming the module": `// readFileSync(join("lib", "scaffold", "ai-review-step.ts"))\n/* readFileSync("ai-review-step.ts") */`,
  "another file": `readFileSync(join(LIB, "scaffold", "ai-review-findings.ts"), "utf-8")`,
  "a namespace read of another file": `fs.readFileSync(join(R, "lib/scaffold/ai-review-findings.ts"))`,
  "an aliased reader of another file": `import { readFileSync as rf } from "fs";\nrf(join(R, "ai-review-findings.ts"))`,
  "a table naming the module among others, then a read of the table": `const OPEN = [\n  pr(1, "lib/scaffold/ai-review-step.ts", "x.ts"),\n];\nreadFileSync(OPEN, "utf-8")`,
  "a writer of the path": `writeFileSync(join(root, "lib/scaffold/ai-review-step.ts"), text)`,
  "a holder never read": `const P = "ai-review-step.ts";\nreadFileSync(OTHER, "utf-8")`,
  "a holder whose name is a prefix of another": `const P = "ai-review-step.ts";\nreadFileSync(PATHS, "utf-8")`,
};

describe("#3494: the detector reads what it was built against", () => {
  for (const [name, text] of Object.entries(BAD)) {
    test(`a read through ${name} is found`, () => {
      expect(directReads(text), name).not.toEqual([]);
    });
  }
  for (const [name, text] of Object.entries(GOOD)) {
    test(`${name} is not a read`, () => {
      expect(directReads(text), name).toEqual([]);
    });
  }
});

describe("#3494: no read of ai-review-step.ts outside the closure helper", () => {
  test("every file under test, scripts, lib and gates goes through closureText or writeMutantClosure", () => {
    const files = ROOTS.flatMap((r) => walk(join(ROOT, r)));
    expect(files.length, "the walk found no files, so it would pass on nothing").toBeGreaterThan(500);
    const offenders = files
      .map((f) => relative(ROOT, f))
      .filter((f) => !EXEMPT.has(f))
      .flatMap((f) => {
        const text = readFileSync(join(ROOT, f), "utf-8");
        // A file that never spells the name cannot read it by name or by a holder of it.
        return text.includes("ai-review-step") ? directReads(text).map((r) => `${f}: ${r}`) : [];
      });
    expect(
      offenders,
      "These read ai-review-step.ts alone, so they stop seeing code once it moves into a sibling module. " +
        'Use closureText() from test/helpers/ai-review-scaffold-modules.ts (for a mutant, writeMutantClosure).',
    ).toEqual([]);
  }, 60_000);
});
