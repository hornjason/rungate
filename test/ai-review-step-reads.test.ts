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
 * `Bun.file`, `copyFileSync`, `cpSync`, `createReadStream`) whose argument text
 * names `ai-review-step`, or names a constant or variable whose initialiser
 * does. Comments are blanked first, so a comment saying what the module holds
 * is not a read. What it does not catch: a path assembled from pieces that
 * never spell `ai-review-step` in one literal. `GOOD` and `BAD` below are the
 * spellings it was built against, so a narrowing of the detector turns them red.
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
const ROOTS = ["test", "scripts", "lib", "gates"];

const READERS = ["readFileSync", "readFile", "Bun.file", "copyFileSync", "cpSync", "createReadStream"];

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

/** The reads of `ai-review-step` in a source, each as the call's argument text. */
export function directReads(source: string): string[] {
  const src = stripComments(source);
  const holders = [...src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=([^;]*)/g)]
    .filter((m) => m[2]!.includes("ai-review-step"))
    .map((m) => m[1]!);
  const found: string[] = [];
  for (const reader of READERS) {
    const call = new RegExp(`(?<![\\w$.])${reader.replace(".", "\\.")}\\s*\\(`, "g");
    for (const m of src.matchAll(call)) {
      const arg = balanced(src, m.index! + m[0].length - 1);
      const named = holders.some((h) => new RegExp(`(?<![\\w$.])${h.replace("$", "\\$")}(?![\\w$])`).test(arg));
      if (arg.includes("ai-review-step") || named) found.push(`${reader}(${arg.trim().replace(/\s+/g, " ")})`);
    }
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
  "a copy": `copyFileSync(join(LIB, "scaffold/ai-review-step.ts"), dest)`,
};

const GOOD: Record<string, string> = {
  "the closure helper": `const src = closureText();`,
  "a comment naming the module": `// readFileSync(join("lib", "scaffold", "ai-review-step.ts"))\n/* readFileSync("ai-review-step.ts") */`,
  "another file": `readFileSync(join(LIB, "scaffold", "ai-review-findings.ts"), "utf-8")`,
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
