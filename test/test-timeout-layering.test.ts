/**
 * #4901 — a test's budget must strictly outlive every inner bound it reaches.
 *
 * Rungate's issue-550 rule, "each layer must strictly outlive the one inside it"
 * (`lib/gate-timeouts.ts`), was checked only for the gate run's three budgets and,
 * by hand, once per suite. Twice in a week a test's budget sat below an inner
 * bound the test reached: #4668 (the BS-28 case spawns two `gh` calls bounded at
 * 15,000 ms inside bun's 5,000 ms default, fixed by PR #4675) and #4701 (the
 * board-snapshot cases reach git's `GIT_TIMEOUT_MS` inside the same default,
 * fixed by PR #4705). A test whose budget is shorter than the work inside it
 * passes on an idle machine and is killed on a loaded one, so it reports on the
 * host rather than on the committed tree (SUCCESS.md claim 2).
 *
 * ## What is read
 *
 * For every `test/**\/*.test.ts` file:
 *
 *  - the BUDGET of each test: its own trailing timeout argument (`}, 60_000)` or
 *    `{ timeout: 60_000 }`), else the file's `setDefaultTimeout(...)`, else
 *    `bunfig.toml`'s `[test] timeout`, read with the same `bunfigTestTimeoutMs`
 *    `test-timeout-population.test.ts` reads it with, never a literal here;
 *  - the INNER BOUNDS the file reaches, statically: a `timeout: <n>` on a call
 *    (a literal, or a constant the file defines or imports that evaluates to a
 *    number), and any `*_TIMEOUT_MS` the file imports by name from a relative
 *    module, valued at that module's `export const`.
 *
 * Each bound is compared with the budget of the test it sits inside, or the
 * budget of the tests that reach it when it sits in a helper, or the file's default
 * anywhere else outside every test. The budget must be
 * strictly greater. A file that is not names itself, its budget, and the bound
 * with its source line.
 *
 * ## The known gap
 *
 * A bound behind a module the test does not import directly is not read: a test
 * that calls `lib/a.ts`, which spawns git with `lib/b.ts`'s `GIT_TIMEOUT_MS`,
 * reaches that bound and this check never sees it. Nor is a bound passed as a
 * variable (`timeout: opts.timeout`), a re-exported constant, or a bound set in
 * a child process the test spawns. Those stay a hand check, as they were.
 * A budget or constant the reader cannot evaluate is skipped, never guessed, so the file
 * goes unchecked: `setDefaultTimeout(2 * (A + B))` (the argument is cut at the first
 * `)`), an indented `const` inside a `describe`, `import X, { Y_TIMEOUT_MS }`, a `.js`
 * specifier. An options object is read for its `timeout` key wherever it sits
 * (`{ retry: 2, timeout: n }`); one carrying a spread is unknown.
 *
 * Limits of the design, stated here rather than hidden (#4911 closed two earlier ones):
 *
 *  - A bound in a named top-level helper is judged against the tightest budget among the tests
 *    that name it (a bare reference, `test("x", runCase)`, included) and the helpers that call it,
 *    transitively (#4920). A use in a hook, a `describe` body or a load-time constant runs under the
 *    file default. A caller whose budget cannot be read makes the bound unknown (skipped) unless a readable caller already fails it, never judged
 *    by the callers whose budget reads. Names are matched as words in masked source, not resolved: a
 *    property or local that shares a helper's name adds a caller, which can only tighten the budget.
 *    A helper nothing names reads the file default. A helper exported to other test files is judged
 *    only by this file's callers.
 *  - The baseline key is `file|scope|bound text`, the scope being the enclosing test's title or
 *    the helper's name, never a line number. Fixing one baselined bound and adding another with
 *    the same text in a DIFFERENT test or helper reads as a new violation; adding it in the SAME
 *    test or helper still reads as no change, and renaming a test that holds a baselined bound
 *    reads as a new violation until the bound is fixed.
 *  - Regex literals are blanked by where a `/` can start one (after an operator, a comma, an
 *    opening bracket, `return`...). A `/` after `)`, `]`, `}`, a name or a number is a division,
 *    so a regex that follows `)` (`if (x) /a/.test(y)`) is read as code.
 *  - A test whose own trailing timeout argument is there but unreadable has an unknown budget, and
 *    its bounds are skipped.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "fs";
import { dirname, join, relative } from "path";

import { bunfigTestTimeoutMs } from "../lib/junit-checks";

const TEST_DIR = import.meta.dir;
const REPO_ROOT = join(TEST_DIR, "..");

// ── reading source ────────────────────────────────────────────────────────

const KEYWORDS_BEFORE_EXPRESSION = new Set([
  "return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "yield", "await",
]);

/**
 * Whether a `/` at `i` opens a regex literal and not a division: it does after
 * an operator, a bracket that opens, a comma, a colon, a semicolon, a brace, the
 * start of the file, or a keyword that takes an expression; it does not after
 * an identifier, a number, a closing `)` `]` `}` or a string.
 */
function regexMayStartAt(src: string, i: number): boolean {
  let k = i - 1;
  while (k >= 0 && /\s/.test(src[k])) k--;
  if (k < 0) return true;
  if (/[\w$]/.test(src[k])) {
    let s = k;
    while (s > 0 && /[\w$]/.test(src[s - 1])) s--;
    return KEYWORDS_BEFORE_EXPRESSION.has(src.slice(s, k + 1));
  }
  if ((src[k] === "+" || src[k] === "-") && src[k - 1] === src[k]) return false;
  return !")]}\"'`".includes(src[k]);
}

/** The offset of the `/` that closes the regex literal opened at `i` (a `/` inside `[...]` does not), or -1 when the line ends first: then it was a division. */
function regexEnd(src: string, i: number): number {
  let inClass = false;
  for (let j = i + 1; j < src.length; j++) {
    const ch = src[j];
    if (ch === "\n") return -1;
    if (ch === "\\") { j++; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return j;
  }
  return -1;
}

/**
 * The source with comments, the text of string and template literals, and the
 * body of regex literals blanked to spaces, newlines and every offset kept. Code
 * inside a template's `${...}` stays. What is left is code only, so `timeout:`
 * in a fixture string, a comment or a regex is never read as a bound.
 */
export function maskSource(src: string): string {
  const out = src.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  // Each frame is "code" (top level or inside ${ }) or "template".
  const stack: Array<"code" | "template"> = ["code"];
  let braceDepth: number[] = [0];
  let i = 0;
  while (i < src.length) {
    const top = stack[stack.length - 1];
    const c = src[i];
    if (top === "template") {
      if (c === "\\") { blank(i, i + 2); i += 2; continue; }
      if (c === "`") { stack.pop(); braceDepth.pop(); i++; continue; }
      if (c === "$" && src[i + 1] === "{") { stack.push("code"); braceDepth.push(0); i += 2; continue; }
      blank(i, i + 1); i++; continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      const to = end === -1 ? src.length : end;
      blank(i, to); i = to; continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const to = end === -1 ? src.length : end + 2;
      blank(i, to); i = to; continue;
    }
    if (c === "/" && regexMayStartAt(src, i)) {
      const end = regexEnd(src, i);
      if (end !== -1) { blank(i + 1, end); i = end + 1; continue; }
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      blank(i + 1, j); i = j + 1; continue;
    }
    if (c === "`") { stack.push("template"); braceDepth.push(0); i++; continue; }
    if (stack.length > 1) {
      if (c === "{") braceDepth[braceDepth.length - 1]++;
      if (c === "}") {
        if (braceDepth[braceDepth.length - 1] === 0) { stack.pop(); braceDepth.pop(); i++; continue; }
        braceDepth[braceDepth.length - 1]--;
      }
    }
    i++;
  }
  return out.join("");
}

function lineOf(src: string, offset: number): number {
  let n = 1;
  for (let k = 0; k < offset; k++) if (src.charCodeAt(k) === 10) n++;
  return n;
}

// ── evaluating a number expression ────────────────────────────────────────

/**
 * `15_000`, `2 * GH_PROBE_TIMEOUT_MS + 5_000`, `(A + B) * 2`: numbers, names the
 * resolver knows, + - * / and parentheses. Anything else is null, never a guess.
 */
export function evalNumberExpr(expr: string, resolveName: (name: string) => number | null): number | null {
  const tokens = expr.match(/\d[\d_]*(?:\.\d+)?|[A-Za-z_$][\w$]*|[-+*/()]|\S/g);
  if (!tokens) return null;
  let p = 0;
  let ok = true;
  const peek = () => tokens[p];
  const primary = (): number => {
    const t = tokens[p++];
    if (t === undefined) { ok = false; return 0; }
    if (t === "(") {
      const v = sum();
      if (tokens[p++] !== ")") ok = false;
      return v;
    }
    if (t === "-") return -primary();
    if (/^\d/.test(t)) return Number(t.replace(/_/g, ""));
    if (/^[A-Za-z_$]/.test(t)) {
      const v = resolveName(t);
      if (v === null) ok = false;
      return v ?? 0;
    }
    ok = false;
    return 0;
  };
  const product = (): number => {
    let v = primary();
    while (peek() === "*" || peek() === "/") v = tokens[p++] === "*" ? v * primary() : v / primary();
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (peek() === "+" || peek() === "-") v = tokens[p++] === "+" ? v + product() : v - product();
    return v;
  };
  const v = sum();
  return ok && p === tokens.length && Number.isFinite(v) ? v : null;
}

/** The top-level comma-separated parts of `s` (commas inside (), [] and {} do not split). A character walk. */
function topLevelParts(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let k = 0; k < s.length; k++) {
    const ch = s[k];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) { parts.push(s.slice(from, k)); from = k + 1; }
  }
  parts.push(s.slice(from));
  return parts.map((p) => p.trim()).filter((p) => p !== "");
}

/**
 * An options object (`{ retry: 2, timeout: n }`) read for its `timeout` key, wherever it sits in it:
 * `expr` its text; `none` when the object has no such key (the test then runs under the default);
 * `unreadable` when a spread could carry one. Null when the text is no options object. A character walk.
 */
function optionsBudget(tail: string): { kind: "expr"; expr: string } | { kind: "none" } | { kind: "unreadable" } | null {
  const t = tail.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return null;
  let expr: string | null = null;
  let spread = false;
  for (const part of topLevelParts(t.slice(1, -1))) {
    if (part.startsWith("...")) { spread = true; continue; }
    if (!part.startsWith("timeout")) continue;
    const rest = part.slice("timeout".length).trim();
    if (rest === "") expr = "timeout"; // shorthand: `{ timeout }`
    else if (rest.startsWith(":")) expr = rest.slice(1).trim();
  }
  if (expr !== null) return { kind: "expr", expr };
  return spread ? { kind: "unreadable" } : { kind: "none" };
}

/** Top-level `const NAME = <expr>;` lines (exported or not), name to expression text. */
function constantsOf(masked: string): Map<string, { expr: string; offset: number }> {
  const found = new Map<string, { expr: string; offset: number }>();
  const re = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::\s*number\s*)?=\s*([^;\n]+);?\s*$/gm;
  for (let m = re.exec(masked); m; m = re.exec(masked)) found.set(m[1], { expr: m[2], offset: m.index });
  return found;
}

// ── the tests in a file and their budgets ─────────────────────────────────

interface TestCall {
  start: number;
  end: number;
  /** The first argument as written, whitespace collapsed: what names the test in a baseline key. */
  title: string;
  /** The test's own budget in ms, or null when it declares none. */
  budget: number | null;
  /** The span of the trailing timeout argument, which is a budget and not an inner bound. */
  budgetSpan: [number, number] | null;
  /** A trailing non-callback argument is there but the reader cannot evaluate it: the budget is unknown, not the default. */
  unreadable: boolean;
}

/** Modifiers that take an argument (`test.each(table)(...)`, `test.skipIf(cond)(...)`) and those that take none. */
const MODIFIERS_WITH_ARGUMENT = new Set(["each", "if", "skipIf", "runIf"]);
const MODIFIERS = new Set(["only", "serial", "concurrent", "failing", ...MODIFIERS_WITH_ARGUMENT]);

/** The offset of the `)` closing the group opened at `open`, with the depth-1 commas on the way, or null. */
function scanGroup(masked: string, open: number): { close: number; commas: number[] } | null {
  let depth = 0;
  const commas: number[] = [];
  for (let k = open; k < masked.length; k++) {
    const ch = masked[k];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return { close: k, commas };
    } else if (ch === "," && depth === 1) commas.push(k);
  }
  return null;
}

/**
 * The `(` that opens each `test(...)` / `it(...)` call, with any modifier chain read by a walk, so a
 * modifier whose argument holds a call (`test.each([[f(1)]])(...)`, `test.skipIf(f())(...)`) is
 * read, and a `.test(` (a regex's or a method's) is not a test.
 */
function testOpensOf(masked: string): number[] {
  const opens: number[] = [];
  const name = /(?<![.\w$])(?:test|it)(?![\w$])/g;
  for (let m = name.exec(masked); m; m = name.exec(masked)) {
    let k = m.index + m[0].length;
    const skipSpace = () => { while (k < masked.length && /\s/.test(masked[k])) k++; };
    for (;;) {
      skipSpace();
      if (masked[k] !== ".") break;
      k++;
      skipSpace();
      const wordRe = /[A-Za-z_$][\w$]*/y;
      wordRe.lastIndex = k;
      const word = wordRe.exec(masked)?.[0] ?? "";
      if (!MODIFIERS.has(word)) { k = -1; break; }
      k += word.length;
      skipSpace();
      if (MODIFIERS_WITH_ARGUMENT.has(word)) {
        if (masked[k] !== "(") { k = -1; break; }
        const group = scanGroup(masked, k);
        if (!group) { k = -1; break; }
        k = group.close + 1;
      }
    }
    if (k === -1) continue;
    skipSpace();
    if (masked[k] === "(") opens.push(k);
  }
  return opens;
}

function testCallsOf(src: string, masked: string, resolveName: (name: string) => number | null): TestCall[] {
  const calls: TestCall[] = [];
  for (const open of testOpensOf(masked)) {
    const group = scanGroup(masked, open);
    if (!group) continue;
    const { close } = group;
    const commas = [...group.commas];
    // A trailing comma (`}, 70_000,\n  );`) leaves nothing after the last one: the argument is before it.
    if (commas.length > 0 && masked.slice(commas[commas.length - 1] + 1, close).trim() === "") commas.pop();
    const argCount = commas.length + 1;
    const lastComma = commas.length > 0 ? commas[commas.length - 1] : -1;
    const firstComma = commas.length > 0 ? commas[0] : -1;
    let budget: number | null = null;
    let unreadable = false;
    let budgetSpan: [number, number] | null = null;
    // The second argument of a two-argument call is the callback, never a budget: `test("x", runCase)`.
    if (argCount >= 3) {
      const tail = masked.slice(lastComma + 1, close).replace(/,\s*$/, "");
      if (!/=>|\bfunction\b/.test(tail)) {
        const opts = optionsBudget(tail);
        if (opts?.kind === "none") {
          // An options object with no `timeout` key (`{ retry: 2 }`): the test runs under the default.
        } else if (opts?.kind === "unreadable") {
          unreadable = true;
        } else {
          const value = evalNumberExpr(opts?.expr ?? tail, resolveName);
          if (value !== null) { budget = value; budgetSpan = [lastComma + 1, close]; }
          else if (tail.trim() !== "") unreadable = true;
        }
      }
    }
    const title = src.slice(open + 1, firstComma === -1 ? close : firstComma).trim().replace(/\s+/g, " ");
    calls.push({ start: open, end: close, title, budget, budgetSpan, unreadable });
  }
  return calls;
}

// ── the check ─────────────────────────────────────────────────────────────

export interface Violation {
  file: string;
  budgetMs: number;
  budgetFrom: string;
  boundMs: number;
  bound: string;
  /** What the baseline records: the file, the scope (the test's title or the helper's name) and the bound's own text, never a line number. */
  key: string;
  /** Where the bound is: the use in the test file, or the export's own line. */
  at: string;
}

export interface Tree {
  /** The source of a repo-relative path, or null when it is not there. */
  read(path: string): string | null;
  /**
   * Values read by importing a module, for an export whose initializer the reader cannot
   * evaluate (`GIT_TIMEOUT_MS = gitTimeoutFor(process.env)`), keyed `module|NAME`.
   */
  live?: Map<string, number>;
  /** Where the reader records the exports it could only read live. */
  misses?: Set<string>;
}

function resolveModule(tree: Tree, fromFile: string, spec: string): string | null {
  const base = join(dirname(fromFile), spec).split("\\").join("/");
  for (const candidate of [`${base}.ts`, base, `${base}/index.ts`]) {
    if (tree.read(candidate) !== null) return candidate;
  }
  return null;
}

function importedTimeoutNames(tree: Tree, file: string, src: string) {
  const names: Array<{ local: string; module: string; exported: string; importStart: number; importEnd: number }> = [];
  const re = /import\s+(?!type\b)\{([^}]*)\}\s*from\s*["'](\.[^"']+)["']/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const module = resolveModule(tree, file, m[2]);
    if (!module) continue;
    for (const part of m[1].split(",")) {
      const spec = part.trim();
      if (!spec || spec.startsWith("type ")) continue;
      const [exported, local = exported] = spec.replace(/\s/g, " ").split(" as ").map((s) => s.trim());
      if (/_TIMEOUT_MS$/.test(exported)) {
        names.push({ local, module, exported, importStart: m.index, importEnd: m.index + m[0].length });
      }
    }
  }
  return names;
}

/** `export const NAME = <number expression>` in a module, with its own constants resolved. */
function exportedTimeout(tree: Tree, module: string, name: string): { ms: number; line: number } | null {
  const src = tree.read(module);
  if (src === null) return null;
  const masked = maskSource(src);
  const consts = constantsOf(masked);
  const seen = new Set<string>();
  const resolve = (n: string): number | null => {
    const def = consts.get(n);
    if (!def || seen.has(n)) return null;
    seen.add(n);
    const v = evalNumberExpr(def.expr, resolve);
    seen.delete(n);
    return v;
  };
  const def = consts.get(name);
  if (!def || !/^export\s/.test(masked.slice(def.offset).trimStart())) return null;
  const line = lineOf(masked, def.offset) + (masked[def.offset] === "\n" ? 1 : 0);
  const ms = evalNumberExpr(def.expr, resolve);
  if (ms !== null) return { ms, line };
  tree.misses?.add(`${module}|${name}`);
  const live = tree.live?.get(`${module}|${name}`);
  return live === undefined ? null : { ms: live, line };
}

interface TopStatement {
  start: number;
  end: number;
  /** The function or constant a statement declares, else null (a `describe(...)`, a bare call). */
  name: string | null;
  /** A function declaration, or a constant holding a function: calling it is not running its body at load. */
  isFunction: boolean;
}

/**
 * Whether the text after a constant's `=` is a function: `function`, `async function`, `x =>`, or a
 * parenthesised parameter list (destructuring, defaults and type annotations included, read by a
 * balanced walk) followed, past an optional return type, by `=>`. A character walk, no regex over the body.
 */
function startsFunction(head: string): boolean {
  let s = head.startsWith("async") && /^async[\s(<]/.test(head) ? head.slice(5).trimStart() : head;
  if (/^function[\s*(]/.test(s)) return true;
  if (/^[A-Za-z_$][\w$]*\s*=>/.test(s)) return true;
  if (s.startsWith("<")) { const gt = s.indexOf(">("); if (gt === -1) return false; s = s.slice(gt + 1); }
  if (s[0] !== "(") return false;
  let depth = 0;
  for (let k = 0; k < s.length; k++) {
    if (s[k] === "(" || s[k] === "[" || s[k] === "{") depth++;
    else if (s[k] === ")" || s[k] === "]" || s[k] === "}") {
      depth--;
      if (depth === 0) {
        const after = s.slice(k + 1).trimStart();
        if (after.startsWith("=>")) return true;
        // a return type: `(a): Promise<void> => ...`, with no `;` before the arrow
        const arrow = after.startsWith(":") ? after.indexOf("=>") : -1;
        return arrow !== -1 && !after.slice(0, arrow).includes(";");
      }
    }
  }
  return false;
}

/**
 * The file's top-level statements, cut at each line that opens in column 0 with
 * something other than a closer or a continuation. A helper's body, closing brace
 * included, is one statement. Read on masked source, so a template's text never opens one.
 */
function topLevelStatements(masked: string): TopStatement[] {
  const starts: number[] = [];
  const line = /^[^\s}\])\.,;?:&|+\-*\/`]/gm;
  for (let m = line.exec(masked); m; m = line.exec(masked)) starts.push(m.index);
  return starts.map((start, n) => {
    const end = n + 1 < starts.length ? starts[n + 1] : masked.length;
    const at = (re: RegExp): RegExpExecArray | null => {
      re.lastIndex = start;
      return re.exec(masked);
    };
    const fn = at(/(?:export\s+(?:default\s+)?)?(?:async\s+)?function[\s*]*([A-Za-z_$][\w$]*)/y);
    const decl = at(/(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/y);
    let isFunction = fn !== null;
    if (!isFunction && decl) {
      // `const run = async (a, b) => ...`, `const run = x => ...`, `const run = function ...`.
      const declared = masked.slice(start + decl[0].length, end);
      // The first `=` that is no `=>` (a typed `const run: (a: string) => void = ...` has one before it).
      let eq = -1;
      for (let k = 0; k < declared.length; k++) if (declared[k] === "=" && declared[k + 1] !== ">" && declared[k - 1] !== "=") { eq = k; break; }
      isFunction = eq !== -1 && startsFunction(declared.slice(eq + 1, eq + 1 + 600).trimStart());
    }
    return { start, end, name: fn?.[1] ?? decl?.[1] ?? null, isFunction };
  });
}

/** Every test file's violations, for one test file's source. */
export function layeringViolations(tree: Tree, file: string, bunfigMs: number): Violation[] {
  const src = tree.read(file);
  if (src === null) return [];
  const masked = maskSource(src);
  const consts = constantsOf(masked);
  const imports = importedTimeoutNames(tree, file, src);

  const importedValue = new Map<string, number>();
  for (const imp of imports) {
    const v = exportedTimeout(tree, imp.module, imp.exported);
    if (v) importedValue.set(imp.local, v.ms);
  }
  const seen = new Set<string>();
  const resolveName = (n: string): number | null => {
    if (importedValue.has(n)) return importedValue.get(n)!;
    const def = consts.get(n);
    if (!def || seen.has(n)) return null;
    seen.add(n);
    const v = evalNumberExpr(def.expr, resolveName);
    seen.delete(n);
    return v;
  };

  // The file's default budget.
  let defaultMs: number | null = bunfigMs;
  let defaultFrom = "bunfig.toml's [test] timeout";
  const sdt = /\bsetDefaultTimeout\s*\(([^)]*)\)/g;
  for (let m = sdt.exec(masked); m; m = sdt.exec(masked)) {
    const v = evalNumberExpr(m[1], resolveName);
    // A call the reader cannot evaluate (`setDefaultTimeout(scScanTestTimeout())`) leaves the
    // file's default unread: its tests are skipped for that default, never read as bunfig's.
    defaultMs = v;
    defaultFrom = `setDefaultTimeout at line ${lineOf(masked, m.index)}`;
  }
  // The text of a setDefaultTimeout call is a budget, not a bound.
  const budgetSpans: Array<[number, number]> = [];
  const sdtAll = /\bsetDefaultTimeout\s*\(([^)]*)\)/g;
  for (let m = sdtAll.exec(masked); m; m = sdtAll.exec(masked)) budgetSpans.push([m.index, m.index + m[0].length]);

  const calls = testCallsOf(src, masked, resolveName);
  for (const c of calls) if (c.budgetSpan) budgetSpans.push(c.budgetSpan);
  const inBudgetSpan = (o: number) => budgetSpans.some(([a, b]) => o >= a && o < b);
  const importSpans = imports.map((i) => [i.importStart, i.importEnd] as const);
  const inImport = (o: number) => importSpans.some(([a, b]) => o >= a && o < b);

  const statements = topLevelStatements(masked);
  const fileDefault = { ms: defaultMs, from: defaultFrom };
  const ownBudget = (c: TestCall): { ms: number | null; from: string } => {
    if (c.budget !== null) return { ms: c.budget, from: `the test at line ${lineOf(masked, c.start)}'s own timeout argument` };
    // A test whose own trailing argument is there and unreadable has an unknown budget: skipped, never read as the file default.
    if (c.unreadable) return { ms: null, from: "an unreadable per-test timeout argument" };
    return fileDefault;
  };

  const innermostTest = (o: number): TestCall | null => {
    let inner: TestCall | null = null;
    for (const c of calls) if (o >= c.start && o <= c.end && (!inner || c.start >= inner.start)) inner = c;
    return inner;
  };

  /**
   * The budgets of everything that reaches the top-level name `name`: each test whose text
   * names it (a bare reference, `test("x", runCase)`, included), and, through a function
   * that names it, whatever reaches that function. A reference anywhere else (a hook, a
   * `describe` body, a constant evaluated at load) runs under the file default. A name nothing
   * references has no callers, and the caller then reads the file default. Cycles end at the
   * name already visited.
   */
  const reachCache = new Map<string, Array<{ ms: number | null; from: string }>>();
  const reaching = (name: string): Array<{ ms: number | null; from: string }> => {
    const cached = reachCache.get(name);
    if (cached) return cached;
    const found: Array<{ ms: number | null; from: string }> = [];
    const visited = new Set<string>();
    const walk = (target: string) => {
      if (visited.has(target)) return;
      visited.add(target);
      const own = statements.find((s) => s.name === target);
      const use = new RegExp(`(?<![.\\w$])${target.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w$])`, "g");
      for (let m = use.exec(masked); m; m = use.exec(masked)) {
        if (own && m.index >= own.start && m.index < own.end) continue; // its own declaration and recursion
        if (inImport(m.index)) continue;
        const test = innermostTest(m.index);
        if (test) {
          const b = ownBudget(test);
          found.push({ ms: b.ms, from: b.ms === null ? b.from : `the test at line ${lineOf(masked, test.start)} (${b.from})` });
          continue;
        }
        const stmt = statements.find((s) => m!.index >= s.start && m!.index < s.end);
        if (stmt && stmt.name !== null && stmt.isFunction) walk(stmt.name);
        else found.push({ ms: fileDefault.ms, from: `a hook or load-time use at line ${lineOf(masked, m.index)}, under ${fileDefault.from}` });
      }
    };
    walk(name);
    reachCache.set(name, found);
    return found;
  };

  /**
   * The budget a bound at `o` is judged against, and the scope that keys it in the baseline.
   * Inside a test: that test's. In a named top-level helper: the tightest budget among the tests
   * and hooks that reach it, and a violation when any readable one is at or below the bound, else unknown when one has a budget the
   * reader cannot read (a bound is never passed on the readable callers alone); a helper nothing reaches reads the file default.
   * Anywhere else (a hook, file level): the file default.
   */
  const budgetAt = (o: number, boundMs: number): { ms: number | null; from: string; scope: string } => {
    const inner = innermostTest(o);
    if (inner) return { ...ownBudget(inner), scope: `test ${inner.title}` };
    const stmt = statements.find((s) => o >= s.start && o < s.end);
    if (!stmt || stmt.name === null) return { ...fileDefault, scope: "file level" };
    const scope = `helper ${stmt.name}`;
    const callers = reaching(stmt.name);
    if (callers.length === 0) return { ...fileDefault, scope };
    const readable = callers.filter((c) => c.ms !== null);
    const tightest = readable.length ? readable.reduce((a, b) => (b.ms! < a.ms! ? b : a)) : null;
    // A readable caller already at or below the bound is a definite violation, whatever the unreadable ones hold (#4920 ruling).
    if (tightest && tightest.ms! <= boundMs) return { ms: tightest.ms, from: `the tightest caller of ${stmt.name}: ${tightest.from}`, scope };
    const unknown = callers.find((c) => c.ms === null);
    if (unknown) return { ms: null, from: `a caller with no readable budget: ${unknown.from}`, scope };
    return { ms: tightest!.ms, from: `the tightest caller of ${stmt.name}: ${tightest!.from}`, scope };
  };

  const out: Violation[] = [];
  const flag = (offset: number, boundMs: number, bound: string, at: string, key: string) => {
    const b = budgetAt(offset, boundMs);
    if (b.ms === null || b.ms > boundMs) return;
    const seenKey = `${bound}|${b.ms}|${at}`;
    if (out.some((v) => `${v.bound}|${v.budgetMs}|${v.at}` === seenKey)) return;
    out.push({ file, budgetMs: b.ms, budgetFrom: b.from, boundMs, bound, at, key: `${file}|${b.scope}|${key}` });
  };

  // A `timeout: <n>` on a call.
  const lit = /\btimeout\s*:\s*([^,}\n;]+)/g;
  for (let m = lit.exec(masked); m; m = lit.exec(masked)) {
    if (inBudgetSpan(m.index)) continue;
    const value = evalNumberExpr(m[1], resolveName);
    if (value === null || value <= 0) continue;
    const line = lineOf(masked, m.index);
    flag(m.index, value, `\`timeout: ${m[1].trim()}\` (${value} ms)`, `${file}:${line}`, `timeout: ${m[1].trim()}`);
  }
  // A `*_TIMEOUT_MS` imported by name, at each place the file uses it.
  for (const imp of imports) {
    const value = importedValue.get(imp.local);
    if (value === undefined) continue;
    const def = exportedTimeout(tree, imp.module, imp.exported)!;
    const use = new RegExp(`\\b${imp.local.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}\\b`, "g");
    for (let m = use.exec(masked); m; m = use.exec(masked)) {
      if (inImport(m.index) || inBudgetSpan(m.index)) continue;
      // A constant defined from it in this file is read through that constant's own use.
      const defLine = [...consts.values()].some((c) => m!.index >= c.offset && m!.index < c.offset + c.expr.length + 40 && c.expr.includes(imp.local));
      if (defLine) continue;
      flag(m.index, value, `${imp.exported} (${value} ms, ${imp.module}:${def.line})`, `${file}:${lineOf(masked, m.index)}`, imp.exported);
    }
  }
  return out;
}

export function describeViolation(v: Violation): string {
  return (
    `${v.file}: budget ${v.budgetMs} ms (${v.budgetFrom}) does not exceed the inner bound ` +
    `${v.bound} at ${v.at}`
  );
}

function diskTree(root: string): Tree {
  return {
    read(path) {
      const abs = join(root, path);
      return existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, "utf-8") : null;
    },
  };
}

function testFilesUnder(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const abs = join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (name.endsWith(".test.ts")) found.push(relative(root, abs).split("\\").join("/"));
    }
  };
  walk(join(root, "test"));
  return found.sort();
}

/** Every violation in a tree, read the way the gate reads it. */
export async function treeViolations(root: string): Promise<Violation[]> {
  const bunfigMs = bunfigTestTimeoutMs(readFileSync(join(root, "bunfig.toml"), "utf-8"));
  if (bunfigMs === null) throw new Error("bunfig.toml declares no [test] timeout");
  const tree = diskTree(root);
  tree.misses = new Set();
  tree.live = new Map();
  const files = testFilesUnder(root);
  const readAll = () => files.flatMap((f) => layeringViolations(tree, f, bunfigMs));
  readAll();
  // An export the text cannot value is imported and read. Only modules a test file imports
  // directly reach here, and that test imports them anyway.
  for (const miss of [...tree.misses]) {
    const [module, name] = miss.split("|");
    try {
      const value = ((await import(join(root, module))) as Record<string, unknown>)[name];
      if (typeof value === "number" && Number.isFinite(value)) tree.live.set(miss, value);
    } catch {
      // Left unread: the known gap, never a guess.
    }
  }
  tree.misses = undefined;
  return readAll();
}

// ── the baseline: the bounds the tree held when this check landed ─────────

/**
 * More than a hundred files already declare a bound above their budget (most are safety
 * bounds a healthy run never reaches). They are recorded, by file, scope and bound text, once per
 * occurrence (a second spawn with the same bound in one test is a new violation), so
 * the check goes red on the NEXT one without a hundred-file rewrite. The list
 * only shrinks: a bound that is fixed leaves it, and `TEST_TIMEOUT_LAYERING_WRITE=1`
 * writes only that removal (the first write, with no file yet, records the lot).
 */
const BASELINE_FILE = ".claude/test-timeout-layering-baseline.json";

function countKeys(keys: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
  return counts;
}

/** The baseline is a multiset: a key held twice permits two violations of that text, never a third. */
export function unbaselined(violations: Violation[], baseline: string[]): Violation[] {
  const room = countKeys(baseline);
  return violations.filter((v) => {
    const left = room.get(v.key) ?? 0;
    if (left === 0) return true;
    room.set(v.key, left - 1);
    return false;
  });
}

export function staleKeys(violations: Violation[], baseline: string[]): string[] {
  const live = countKeys(violations.map((v) => v.key));
  return baseline.filter((k) => {
    const left = live.get(k) ?? 0;
    if (left === 0) return true;
    live.set(k, left - 1);
    return false;
  });
}

function removeOnce(keys: string[], drop: string[]): string[] {
  const gone = countKeys(drop);
  return keys.filter((k) => {
    const n = gone.get(k) ?? 0;
    if (n === 0) return true;
    gone.set(k, n - 1);
    return false;
  });
}

function readBaseline(root: string): string[] | null {
  const path = join(root, BASELINE_FILE);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as { keys: string[] }).keys : null;
}

function writeBaseline(root: string, violations: Violation[], existing: string[] | null): void {
  const liveKeys = violations.map((v) => v.key);
  const stale = existing === null ? [] : staleKeys(violations, existing);
  const keys = (existing === null ? liveKeys : removeOnce(existing, stale)).sort();
  writeFileSync(
    join(root, BASELINE_FILE),
    JSON.stringify({ comment: "Bounds above a test's budget when #4901 landed. Only ever shrinks.", keys }, null, 2) + "\n",
  );
}

// ── the cases ─────────────────────────────────────────────────────────────

function fixtureTree(files: Record<string, string>): Tree {
  return { read: (p) => (p in files ? files[p] : null) };
}
const BUNFIG_MS = 5_000;

describe("#4901: the reader", () => {
  test("a literal spawn bound above bun's default budget is named, with its line", () => {
    // The shape of test/board-status-sweep.test.ts before PR #4675.
    const src = [
      `import { test } from "bun:test";`,
      `import { spawnSync } from "child_process";`,
      `test("the credentialless child holds no gh login", () => {`,
      `  const token = spawnSync("gh", ["auth", "token"], { encoding: "utf-8", timeout: 15_000 });`,
      `});`,
    ].join("\n");
    const v = layeringViolations(fixtureTree({ "test/a.test.ts": src }), "test/a.test.ts", BUNFIG_MS);
    expect(v).toHaveLength(1);
    expect(v[0].budgetMs).toBe(5_000);
    expect(v[0].boundMs).toBe(15_000);
    expect(describeViolation(v[0])).toContain("test/a.test.ts:4");
    expect(describeViolation(v[0])).toContain("15000 ms");
  });

  test("an imported *_TIMEOUT_MS above the budget is named with its export line", () => {
    // The shape of test/board-snapshot.test.ts before PR #4705.
    const files = {
      "lib/git.ts": `// x\nexport const GIT_TIMEOUT_MS = 30_000;\n`,
      "test/b.test.ts": [
        `import { test } from "bun:test";`,
        `import { GIT_TIMEOUT_MS } from "../lib/git";`,
        `test("every invocation carries a timeout", () => {`,
        `  expect(opts.timeout).toBe(GIT_TIMEOUT_MS);`,
        `});`,
      ].join("\n"),
    };
    const v = layeringViolations(fixtureTree(files), "test/b.test.ts", BUNFIG_MS);
    expect(v).toHaveLength(1);
    expect(v[0].boundMs).toBe(30_000);
    expect(describeViolation(v[0])).toContain("GIT_TIMEOUT_MS");
    expect(describeViolation(v[0])).toContain("lib/git.ts:2");
    expect(describeViolation(v[0])).toContain("test/b.test.ts:4");
  });

  test("a file budget that exceeds the bound passes, however it is written", () => {
    const files = {
      "lib/git.ts": `export const GIT_TIMEOUT_MS = 60_000;\n`,
      "test/c.test.ts": [
        `import { setDefaultTimeout, test } from "bun:test";`,
        `import { GIT_TIMEOUT_MS } from "../lib/git";`,
        `setDefaultTimeout(GIT_TIMEOUT_MS + 30_000);`,
        `test("x", () => { spawnSync("git", [], { timeout: GIT_TIMEOUT_MS }); });`,
      ].join("\n"),
    };
    expect(layeringViolations(fixtureTree(files), "test/c.test.ts", BUNFIG_MS)).toEqual([]);
  });

  test("equal is a violation: a spawn killed at its test's instant is a race", () => {
    const src = `setDefaultTimeout(15_000);\ntest("x", () => { spawnSync("gh", [], { timeout: 15_000 }); });\n`;
    const v = layeringViolations(fixtureTree({ "test/d.test.ts": src }), "test/d.test.ts", BUNFIG_MS);
    expect(v).toHaveLength(1);
  });

  test("a per-test trailing timeout is that test's budget, and an options object is not a bound", () => {
    const src = [
      `const PROBE_MS = 15_000;`,
      `test("slow", () => {`,
      `  spawnSync("gh", [], { timeout: PROBE_MS });`,
      `}, 2 * PROBE_MS + 5_000);`,
      `test("also slow", () => {`,
      `  spawnSync("gh", [], { timeout: PROBE_MS });`,
      `}, { timeout: 40_000 });`,
      `test("fast one declares a bound it cannot hold", () => {`,
      `  spawnSync("gh", [], { timeout: PROBE_MS });`,
      `});`,
    ].join("\n");
    const v = layeringViolations(fixtureTree({ "test/e.test.ts": src }), "test/e.test.ts", BUNFIG_MS);
    expect(v).toHaveLength(1);
    expect(v[0].at).toBe("test/e.test.ts:9");
    expect(v[0].budgetMs).toBe(5_000);
  });

  test("a test whose own timeout argument is unreadable is skipped, not read as the file default", () => {
    const src = ["const T = compute();", "test(\"x\", () => {", "  spawnSync(y, { timeout: 15_000 });", "}, T);"].join("\n");
    expect(layeringViolations(fixtureTree({ "test/k.test.ts": src }), "test/k.test.ts", BUNFIG_MS)).toEqual([]);
    expect(layeringViolations(fixtureTree({ "test/k.test.ts": src.replace(", T);", ");") }), "test/k.test.ts", BUNFIG_MS)).toHaveLength(1);
  });

  test("a trailing comma after the timeout argument does not hide it", () => {
    // The shape of test/board-status-sweep-gh-probe-budget.test.ts.
    const src = `test("x", () => {\n  spawnSync("bun", [], { timeout: 60_000 });\n},\n  70_000,\n);\n`;
    expect(layeringViolations(fixtureTree({ "test/j.test.ts": src }), "test/j.test.ts", BUNFIG_MS)).toEqual([]);
  });

  test("comments, test titles and fixture strings are not code", () => {
    const src = [
      "// spawnSync(x, { timeout: 99_000 })",
      "test(\"a title naming timeout: 99_000\", () => {",
      "  const fixture = `spawnSync(y, { timeout: 99_000 }) ${1 + 1} timeout: 88_000`;",
      "  expect(fixture).toBeTruthy();",
      "});",
    ].join("\n");
    expect(layeringViolations(fixtureTree({ "test/f.test.ts": src }), "test/f.test.ts", BUNFIG_MS)).toEqual([]);
  });

  test("a bound the reader cannot evaluate is skipped, never guessed", () => {
    const src = `test("x", () => { spawnSync("a", [], { timeout: opts.timeout }); spawnSync("b", [], { timeout: SOMEWHERE }); });\n`;
    expect(layeringViolations(fixtureTree({ "test/g.test.ts": src }), "test/g.test.ts", BUNFIG_MS)).toEqual([]);
  });

  test("the known gap: a bound behind a module the test does not import is not read", () => {
    const files = {
      "lib/inner.ts": `export const GIT_TIMEOUT_MS = 60_000;\n`,
      "lib/outer.ts": `import { GIT_TIMEOUT_MS } from "./inner";\nexport function run() { return GIT_TIMEOUT_MS; }\n`,
      "test/h.test.ts": `import { run } from "../lib/outer";\ntest("x", () => { run(); });\n`,
    };
    expect(layeringViolations(fixtureTree(files), "test/h.test.ts", BUNFIG_MS)).toEqual([]);
  });
});

describe("#4901: the tree", () => {
  test("every test file's budget strictly exceeds the inner bounds it reaches, but the bounds already known", async () => {
    const all = await treeViolations(REPO_ROOT);
    const baseline = readBaseline(REPO_ROOT);
    if (process.env.TEST_TIMEOUT_LAYERING_WRITE === "1") writeBaseline(REPO_ROOT, all, baseline);
    const known = readBaseline(REPO_ROOT) ?? [];
    const fresh = unbaselined(all, known);
    expect(
      fresh.map(describeViolation),
      `${fresh.length} bound(s) at or above a test budget, none of them in ${BASELINE_FILE}. Each layer must strictly outlive the one inside it (#550, lib/gate-timeouts.ts): raise the test's budget (setDefaultTimeout, or a trailing timeout argument on the test) above the bound, plus room for the rest of the run. The baseline only shrinks: never add to it`,
    ).toEqual([]);
    const stale = staleKeys(all, known);
    expect(
      stale,
      `${stale.length} entr(ies) of ${BASELINE_FILE} no longer read as a violation: remove them with TEST_TIMEOUT_LAYERING_WRITE=1 bun test test/test-timeout-layering.test.ts`,
    ).toEqual([]);
  }, 60_000);

  test("the baseline is sorted, so a diff of it is a diff of the debt", () => {
    const known = readBaseline(REPO_ROOT);
    expect(known, `${BASELINE_FILE} is missing: TEST_TIMEOUT_LAYERING_WRITE=1 writes it once`).not.toBeNull();
    expect(known).toEqual([...known!].sort());
  });

  test("a second violation with a baselined key is fresh, and fixing one of two leaves one stale", () => {
    const v = (key: string): Violation => ({ file: "test/a.test.ts", budgetMs: 1, budgetFrom: "x", boundMs: 2, bound: "b", at: "a", key });
    const two = [v("test/a.test.ts|timeout: 9"), v("test/a.test.ts|timeout: 9")];
    expect(unbaselined(two, ["test/a.test.ts|timeout: 9"])).toHaveLength(1);
    expect(staleKeys(two.slice(0, 1), two.map((x) => x.key))).toEqual(["test/a.test.ts|timeout: 9"]);
  });

  test("a violation in no baseline is fresh, and a baseline key that no longer violates is stale", () => {
    const v = (key: string): Violation => ({ file: key.split("|")[0], budgetMs: 1, budgetFrom: "x", boundMs: 2, bound: "b", at: "a", key });
    const all = [v("test/a.test.ts|timeout: 9"), v("test/b.test.ts|X_TIMEOUT_MS")];
    expect(unbaselined(all, ["test/a.test.ts|timeout: 9"]).map((x) => x.key)).toEqual(["test/b.test.ts|X_TIMEOUT_MS"]);
    expect(unbaselined(all, [])).toHaveLength(2);
    expect(staleKeys(all, ["test/a.test.ts|timeout: 9", "test/gone.test.ts|timeout: 1"])).toEqual(["test/gone.test.ts|timeout: 1"]);
  });

  test("the file default comes from bunfig.toml, passed in; an unreadable setDefaultTimeout is skipped, not read as bunfig's", () => {
    // `treeViolations` passes bunfigTestTimeoutMs(bunfig.toml) to the reader; the fixture
    // BUNFIG_MS is only the stand-in value the cases above hand it.
    expect(bunfigTestTimeoutMs(readFileSync(join(REPO_ROOT, "bunfig.toml"), "utf-8"))).not.toBeNull();
    const src = `setDefaultTimeout(scanBudget());\ntest("x", () => { spawnSync("a", [], { timeout: 120_000 }); });\n`;
    expect(layeringViolations(fixtureTree({ "test/i.test.ts": src }), "test/i.test.ts", BUNFIG_MS)).toEqual([]);
    expect(layeringViolations(fixtureTree({ "test/i.test.ts": src.replace(/^.*\n/, "") }), "test/i.test.ts", BUNFIG_MS)).toHaveLength(1);
  });
});

describe("#4911: two precision refinements", () => {
  const read = (src: string) => layeringViolations(fixtureTree({ "test/m.test.ts": src }), "test/m.test.ts", BUNFIG_MS);
  const probe = (timeout: string) => `  spawnSync("a", [], { timeout: ${timeout} });`;

  test("(a) fixing one baselined bound and adding a same-text one in another test is fresh, whatever the line churn", () => {
    const before = [`test("one", () => {`, probe("9_000"), `});`].join("\n");
    const after = [
      `test("one", () => {`, probe("9_000"), `}, 20_000);`,
      `test("two", () => {`, probe("9_000"), `});`,
    ].join("\n");
    const baseline = read(before).map((v) => v.key);
    expect(baseline).toHaveLength(1);
    const now = read(after);
    expect(unbaselined(now, baseline).map((v) => v.at)).toEqual(["test/m.test.ts:5"]);
    expect(staleKeys(now, baseline)).toEqual(baseline);
    // the same debt after an edit above it reads as the same debt
    expect(read(`// a\n// b\n// c\n${before}`).map((v) => v.key)).toEqual(baseline);
    expect(baseline[0]).not.toMatch(/:\d+/);
  });

  test("(c) a timeout inside a regex literal is not a bound, and a division or a real bound next to one still is read", () => {
    const src = [
      `const RE = /a, timeout: 9999, b/;`,
      `test("x", () => {`,
      `  expect(/x, timeout: 9999, y|"|'/.test(src)).toBe(true);`,
      `  const half = 1000 / 2; const third = half / 3;`,
      probe("15_000"),
      `});`,
    ].join("\n");
    const v = read(src);
    expect(v).toHaveLength(1);
    expect(v[0].boundMs).toBe(15_000);
    expect(maskSource("const r = /a timeout: 1 [/] b/g;").includes("timeout")).toBe(false);
    expect(maskSource("const n = a / b; // timeout: 1 /").includes("timeout")).toBe(false);
    expect(maskSource("return /x/.test(y)").includes("x")).toBe(false);
    expect(maskSource("const n = (a) / b / c;")).toBe("const n = (a) / b / c;");
    expect(maskSource("i++ / 2; y = a / b;")).toBe("i++ / 2; y = a / b;");
  });

  test("a template closing in column 0 does not cut a helper in two: the bound after it is keyed to the helper, judged by the budget of the test that reaches it", () => {
    const helper = [`function run() {`, "  const s = `", "x", "`;", `  return spawnSync("a", [], { timeout: 15_000 });`, `}`].join("\n");
    const v = read([helper, `test("b", () => { run(); }, 10_000);`].join("\n"));
    expect(v).toHaveLength(1);
    expect(v[0].budgetMs).toBe(10_000);
    expect(v[0].key).toContain("helper run");
  });
});

describe("#4920: a helper's bound is judged by the budget of the tests that reach it", () => {
  const read = (src: string) => layeringViolations(fixtureTree({ "test/n.test.ts": src }), "test/n.test.ts", BUNFIG_MS);
  const helper = (name = "run", bound = "15_000") => `function ${name}() {\n  return spawnSync("a", [], { timeout: ${bound} });\n}`;
  const budgets = (src: string) => read(src).map((v) => v.budgetMs);

  test("a test with a larger budget than the file default clears the helper it reaches, and one with a smaller budget does not", () => {
    expect(read([helper(), `test("x", () => { run(); }, 60_000);`].join("\n"))).toEqual([]);
    const v = read([`setDefaultTimeout(60_000);`, helper(), `test("x", () => { run(); }, 10_000);`].join("\n"));
    expect(v.map((x) => x.budgetMs)).toEqual([10_000]);
    expect(v[0].key).toContain("helper run");
    expect(v[0].budgetFrom).toContain("the test at line 5");
  });

  test("a bare function reference is a callback, not an unreadable budget: the helper is judged by the test that names it", () => {
    const base = [`setDefaultTimeout(30_000);`, helper("runCase", "20_000")];
    expect(read([...base, `test("x", runCase);`].join("\n"))).toEqual([]);
    expect(budgets([...base, `test("x", runCase, 10_000);`].join("\n"))).toEqual([10_000]);
    // under bun's own default a bare reference runs under that default
    expect(budgets([helper("runCase"), `test("x", runCase);`].join("\n"))).toEqual([5_000]);
  });

  test("an options object is read for `timeout` wherever it sits, and one with no `timeout` runs under the default", () => {
    const body = (opts: string) => `test("x", () => { spawnSync("a", [], { timeout: 15_000 }); }, ${opts});`;
    expect(budgets(body("{ retry: 2, timeout: 10_000 }"))).toEqual([10_000]);
    expect(read(body("{ retry: 2, timeout: 60_000 }"))).toEqual([]);
    expect(read(body("{ timeout: 60_000, retry: 2 }"))).toEqual([]);
    expect(budgets(body("{ retry: 2 }"))).toEqual([5_000]);
    // a spread may carry the timeout: unknown, never the default
    expect(read(body("{ ...shared }"))).toEqual([]);
    // a helper under such a caller is judged by its `timeout`
    expect(budgets([`setDefaultTimeout(30_000);`, helper(), `test("x", () => { run(); }, { retry: 2, timeout: 10_000 });`].join("\n"))).toEqual([10_000]);
  });

  test("a modifier whose argument holds a call still opens a test, and a `.test(` that is no test does not", () => {
    const each = `test.each([[f(1)]])("t %s", (n) => { spawnSync("a", [], { timeout: 15_000 }); });`;
    const skipIf = `test.skipIf(f())("s", () => { spawnSync("a", [], { timeout: 15_000 }); });`;
    expect(read(each).map((v) => v.key)).toEqual([`test/n.test.ts|test "t %s"|timeout: 15_000`]);
    expect(read(skipIf).map((v) => v.key)).toEqual([`test/n.test.ts|test "s"|timeout: 15_000`]);
    // `re.test("a", cb, 90_000)` is a method call, not a test with a 90 s budget
    const notATest = `re.test("a", () => { spawnSync("a", [], { timeout: 15_000 }); }, 90_000);`;
    expect(read(notATest).map((v) => v.key)).toEqual([`test/n.test.ts|file level|timeout: 15_000`]);
  });

  test("a hook runs under the file default: a helper it calls is judged by that, whatever the test that also calls it has", () => {
    const src = [`setDefaultTimeout(10_000);`, helper(), `beforeAll(() => { run(); });`, `test("x", () => { run(); }, 60_000);`].join("\n");
    const v = read(src);
    expect(v.map((x) => x.budgetMs)).toEqual([10_000]);
    expect(v[0].budgetFrom).toContain("a hook or load-time use at line 5");
  });

  test("a caller whose budget cannot be read makes the bound unknown, unless a readable caller already fails it (#4920 ruling: never passed on the readable callers alone)", () => {
    const tight = `test("a", () => { run(); }, 10_000);`;
    const loose = `test("a", () => { run(); }, 60_000);`;
    const unreadable = `test("b", () => { run(); }, computed());`;
    // a readable caller at or below the bound is a definite violation, whatever the unreadable one holds, in either order
    expect(budgets([helper(), tight, unreadable].join("\n"))).toEqual([10_000]);
    expect(budgets([helper(), unreadable, tight].join("\n"))).toEqual([10_000]);
    // readable callers that pass do not clear an unreadable one
    expect(read([helper(), loose, unreadable].join("\n"))).toEqual([]);
    expect(read([helper(), unreadable, loose].join("\n"))).toEqual([]);
    // a caller at exactly the bound fails
    expect(budgets([helper(), `test("a", () => { run(); }, 15_000);`, unreadable].join("\n"))).toEqual([15_000]);
  });

  test("the tightest known caller is the budget, through a helper that calls a helper and through a function constant", () => {
    const callers = `test("loose", () => { outer(); }, 60_000);\ntest("tight", () => { outer(); }, 10_000);`;
    expect(budgets([helper("inner"), `function outer() { inner(); }`, callers].join("\n"))).toEqual([10_000]);
    const arrow = [`const inner = async (n: number) => {`, `  return spawnSync("a", [], { timeout: 15_000 });`, `};`, `const outer = () => inner(1);`, callers].join("\n");
    expect(budgets(arrow)).toEqual([10_000]);
    // a wrapper whose parameters hold a brace or a type is still a function, not a load-time use
    for (const wrapper of [
      `const outer = async ({ cwd }) => { inner(cwd); };`,
      `const outer = (opts: { a: number } = {}) => { inner(opts); };`,
      `const outer: (a: string) => void = (a) => { inner(a); };`,
      `const outer = (a: string): Promise<void> => { inner(a); };`,
    ]) {
      expect(budgets([`setDefaultTimeout(30_000);`, helper("inner"), wrapper, callers].join("\n")), wrapper).toEqual([10_000]);
    }
    // a constant built at load time from a call is not
    const load = [`setDefaultTimeout(10_000);`, helper("inner"), `const cases = (list).map((n) => inner(n));`, `test("t", () => { cases; }, 10_000);`].join("\n");
    expect(read(load).map((v) => v.budgetFrom)).toEqual([expect.stringContaining("a hook or load-time use")]);
  });

  test("beforeEach is a hook like beforeAll: a helper it calls is judged by the file default", () => {
    const src = [`setDefaultTimeout(10_000);`, helper(), `beforeEach(() => { run(); }, 60_000);`].join("\n");
    expect(budgets(src)).toEqual([10_000]);
  });

  test("a helper no test names is judged by the file default, as before", () => {
    expect(budgets(helper())).toEqual([5_000]);
    expect(budgets(`setDefaultTimeout(60_000);\n${helper()}\nfunction other() { run(); }`)).toEqual([]);
  });
});
