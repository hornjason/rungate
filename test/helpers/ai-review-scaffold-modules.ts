/**
 * The copier for suites that build a mutant of `lib/scaffold/ai-review-step.ts`
 * (#3191).
 *
 * Those suites copy the module into a scratch directory, change one line and
 * import the copy. That works only while the module imports nothing: once
 * `ai-review-step.ts` imports a sibling, the copy's `./ai-review-<concern>`
 * resolves to nothing and the mutant dies on module resolution, which reads as
 * a mutation rejected on the merits. `.claude/rules/self-referential-tests.md`
 * names the remedy: teach the copier to carry the dependency.
 *
 * So this copies the module's SIBLING-IMPORT CLOSURE (every file under
 * `lib/scaffold/` it reaches through `./name` imports and re-exports), applies
 * the mutation to the one file whose text it changes, and refuses when it
 * changes none or more than one. Scanners read `closureText`, so a check over
 * the module's text keeps seeing code that moved into a sibling.
 *
 * Imports are read with the parser in `./import-specifiers`, not a regular
 * expression, so an import named in a comment or a string is not followed.
 *
 * A helper rather than an export from a test file: importing a test file
 * registers its cases into the importer.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { builtinModules } from "module";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { parseImports } from "./import-specifiers";

/** `lib/scaffold`, where the module and its future siblings live. */
export const SCAFFOLD_DIR = resolve(import.meta.dir, "..", "..", "lib", "scaffold");

/** The module the closure is taken from unless a suite names another entry. */
export const AI_REVIEW_STEP = "ai-review-step.ts";

/**
 * The file names, relative to `from`, of `entry` and every module it reaches
 * through sibling imports (`./name`), entry first, then in discovery order.
 *
 * Node builtins (`fs`, `node:path`) are skipped: they resolve from anywhere.
 * Any other package specifier throws, because a scratch copy in a temp
 * directory has no node_modules to resolve it from. Any other path specifier (`../x`, `./sub/x`, an absolute path) throws,
 * because a flat scratch copy cannot carry it.
 */
export function siblingClosure(entry: string = AI_REVIEW_STEP, from: string = SCAFFOLD_DIR): string[] {
  const seen: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (seen.includes(name)) continue;
    seen.push(name);
    const path = join(from, name);
    for (const imp of parseImports(readFileSync(path, "utf-8"), path)) {
      const spec = imp.specifier;
      if (spec.startsWith("rungate/")) {
        throw new Error(
          `${name} imports "${spec}", which names this package: a scratch copy of the closure cannot carry it`,
        );
      }
      if (!spec.startsWith(".") && !spec.startsWith("/")) {
        if (spec.startsWith("node:") || builtinModules.includes(spec)) continue;
        throw new Error(
          `${name} imports "${spec}", a package a scratch copy in a temp directory cannot resolve`,
        );
      }
      const m = /^\.\/([^/]+)$/.exec(spec);
      if (m === null) {
        throw new Error(
          `${name} imports "${spec}", which is not a sibling in ${from}: a scratch copy of the ` +
            `closure cannot carry it, so the mutant would die on module resolution`,
        );
      }
      const file = existsSync(join(from, m[1])) ? m[1] : `${m[1]}.ts`;
      if (!existsSync(join(from, file))) {
        throw new Error(`${name} imports "${spec}", and neither ${m[1]} nor ${file} exists in ${from}`);
      }
      queue.push(file);
    }
  }
  return seen;
}

/** Every member of the closure's text, entry first, joined by a newline. */
export function closureText(entry: string = AI_REVIEW_STEP, from: string = SCAFFOLD_DIR): string {
  return siblingClosure(entry, from)
    .map((name) => readFileSync(join(from, name), "utf-8"))
    .join("\n");
}

export interface MutantClosure {
  /** The directory the closure was written into. */
  dir: string;
  /** Absolute path of the entry inside `dir`: what the suite imports or runs. */
  entry: string;
  /** The closure member the mutation landed in. */
  mutated: string;
}

/**
 * Write the closure of `entry` into a fresh directory with `mutate` applied.
 *
 * `mutate` runs over every member; the one whose text it changes is written
 * mutated and the rest are copied as they are. A mutation that changes no
 * member, or more than one, throws: the first is a row that cannot come back
 * red, the second a mutant nobody chose.
 *
 * `dir` defaults to a new `mkdtemp` under the system temp directory (`prefix`
 * names it). Pass a directory per mutant: bun caches a directory's listing on
 * the first import from it, so a second file written there later is
 * `Cannot find module`. The caller removes the directory.
 */
export function writeMutantClosure(opts: {
  mutate: (source: string) => string;
  entry?: string;
  from?: string;
  dir?: string;
  prefix?: string;
}): MutantClosure {
  const entry = opts.entry ?? AI_REVIEW_STEP;
  const from = opts.from ?? SCAFFOLD_DIR;
  const closure = siblingClosure(entry, from);
  const texts = closure.map((name) => {
    const source = readFileSync(join(from, name), "utf-8");
    return { name, source, mutated: opts.mutate(source) };
  });
  const hits = texts.filter((t) => t.mutated !== t.source).map((t) => t.name);
  if (hits.length === 0) {
    throw new Error(
      `could not build the mutant: the mutation matched no file in the closure of ${entry} ` +
        `(${closure.join(", ")})`,
    );
  }
  if (hits.length > 1) {
    throw new Error(
      `could not build the mutant: the mutation matched ${hits.length} files: ${hits.join(", ")}. ` +
        `It must land in exactly one`,
    );
  }
  let dir: string;
  if (opts.dir !== undefined) {
    mkdirSync(opts.dir, { recursive: true });
    dir = opts.dir;
  } else {
    dir = mkdtempSync(join(tmpdir(), opts.prefix ?? "ai-review-mutant-"));
  }
  for (const t of texts) writeFileSync(join(dir, t.name), t.mutated);
  return { dir, entry: join(dir, entry), mutated: hits[0] };
}
