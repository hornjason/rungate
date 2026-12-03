/**
 * Text readers for the SELECTION callers — which test a changed file affects.
 *
 * `lib/package-closure.ts` stopped reading imports and paths with these in
 * #3517: a package's closure is decided by a syntax tree, and what the tree
 * cannot prove is UNMEASURED. Selection asks a different question, and the
 * two disagree on inputs both are right about, so they are two readers on
 * purpose rather than one parser with a flag (the "two deciders" test in
 * `.claude/rules/checks-must-be-able-to-fail.md`: name an input on which they
 * must disagree):
 *
 * a type-only import of a sibling module. The compiler erases that line, so it is not in a tarball's closure and the
 * parser-based reader does not return it. It IS a dependency when deciding
 * which suites to run after `types.ts` changes, and a selection that dropped
 * it would skip the suite the change can break. A path joined from a named
 * constant is the other case: closure must follow it, selection resolves
 * those through its own template-basename rules (#2576) and would sweep the
 * whole suite if handed it as unresolved.
 *
 * Moved here verbatim from `lib/package-closure.ts`; the callers are
 * `lib/affected-tests.ts`, `lib/text-dependents.ts` and the import-chain
 * reader in `test/publish-window.test.ts`.
 */
import { stripStringsAndComments } from "./js-top-level-code";

/** Relative specifiers only — bare ones are the dependency resolver's problem. */
export function relativeImports(source: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\bfrom\s+["'](\.[^"']+)["']/g,
    /\bimport\s+["'](\.[^"']+)["']/g,
    /\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["'](\.[^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(source)) !== null) found.push(m[1]);
  }
  return found;
}

/**
 * A path a module builds from its OWN location and then reads at runtime.
 *
 * `up` is how many directories above the source file the path starts, and
 * `segments` is what is appended. The two anchors below both mean "the
 * directory this module is in", so they are 0; every `dirname()` wrapped
 * around one, and every `".."` among the segments, adds a level.
 */
export interface RuntimeRead {
  /** The expression as written, for the violation message. */
  expression: string;
  /** Directories above the source file's own directory. */
  up: number;
  /** Literal path segments below that, `..` already folded into `up`. */
  segments: string[];
}

/** Spellings of "the directory this module lives in". */
const MODULE_DIR_ANCHORS = [
  /\bdirname\s*\(\s*fileURLToPath\s*\(\s*import\.meta\.url\s*\)\s*\)/,
  /\bimport\.meta\.dir\b/,
  /\b__dirname\b/,
];

/** Split a `join(...)` argument list on top-level commas. */
function splitArgs(argText: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < argText.length; i++) {
    const c = argText[i];
    if (quote) {
      if (c === quote && argText[i - 1] !== "\\") quote = null;
      current += c;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; current += c; continue; }
    if (c === "(" || c === "[" || c === "{") depth++;
    if (c === ")" || c === "]" || c === "}") depth--;
    if (c === "," && depth === 0) { args.push(current.trim()); current = ""; continue; }
    current += c;
  }
  if (current.trim()) args.push(current.trim());
  return args;
}

/**
 * A segment the scanner is willing to resolve.
 *
 * No backslash: an escaped character means the written text and the runtime
 * string differ, and resolving the text would name a path the code does not
 * read. Such a segment falls through to `unresolved`, where it is reported,
 * rather than being turned into a plausible wrong answer.
 */
const STRING_LITERAL = /^["'`]([^"'`\\]*)["'`]$/;

/**
 * Every `join(<this module's directory>, ...literals)` in a source file.
 *
 * Only fully-literal segment lists are returned. A `join` whose segments come
 * from a variable cannot be resolved statically and is NOT silently dropped —
 * `unresolvedModuleRelativeJoins` counts those separately so a new one is
 * visible rather than absorbed, which is the fail-open this whole module
 * exists to avoid.
 */
export function runtimeReads(source: string): RuntimeRead[] {
  return scanModuleRelativeJoins(source).resolved;
}

/** Module-relative `join(...)` calls whose segments are not all literals. */
export function unresolvedModuleRelativeJoins(source: string): string[] {
  return scanModuleRelativeJoins(source).unresolved;
}

function scanModuleRelativeJoins(raw: string): { resolved: RuntimeRead[]; unresolved: string[] } {
  const resolved: RuntimeRead[] = [];
  const unresolved: string[] = [];

  // Comments out, string contents kept. The first draft of this scanner read
  // raw source and reported THIS MODULE's own docstring — which quotes the
  // `join(dirname(fileURLToPath(...)), "..", "config", ...)` expression to
  // explain the bug — as a live violation. A detector that cannot tell a call
  // from a sentence about a call is #454 again.
  const source = stripStringsAndComments(raw, { keepStringContents: true });

  for (let i = source.indexOf("join"); i !== -1; i = source.indexOf("join", i + 1)) {
    // `join` must be the whole identifier, and an open paren must follow.
    if (i > 0 && /[A-Za-z0-9_$.]/.test(source[i - 1])) continue;
    let j = i + 4;
    while (j < source.length && /\s/.test(source[j])) j++;
    if (source[j] !== "(") continue;

    // Walk to the matching close paren.
    let depth = 0;
    let k = j;
    for (; k < source.length; k++) {
      if (source[k] === "(") depth++;
      else if (source[k] === ")") { depth--; if (depth === 0) break; }
    }
    if (depth !== 0) continue;

    const argText = source.slice(j + 1, k);
    const args = splitArgs(argText);
    if (args.length < 2) continue;

    const anchor = args[0];
    if (!MODULE_DIR_ANCHORS.some(a => a.test(anchor))) continue;

    // `dirname(fileURLToPath(import.meta.url))` IS the anchor, so remove it
    // before counting the dirname() calls that genuinely climb.
    const climbing = anchor.replace(MODULE_DIR_ANCHORS[0], "");
    let up = (climbing.match(/\bdirname\s*\(/g) || []).length;

    const expression = `join(${args.join(", ")})`;
    const segments: string[] = [];
    let literal = true;
    for (const arg of args.slice(1)) {
      const m = STRING_LITERAL.exec(arg);
      if (!m) { literal = false; break; }
      for (const part of m[1].split("/").filter(Boolean)) {
        if (part === "..") { if (segments.length) segments.pop(); else up++; }
        else if (part !== ".") segments.push(part);
      }
    }

    // `join(import.meta.dir, "..")` with nothing below it is the "find the
    // package root" idiom, not a read of a particular file. Eleven published
    // modules use it and none of them is a closure question.
    if (literal && segments.length > 0) resolved.push({ expression, up, segments });
    else if (!literal) unresolved.push(expression);
  }

  return { resolved, unresolved };
}
