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
 * budget of the tightest test that reaches it when it sits in a named helper outside
 * every test, else the file's default. The budget must be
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
 * specifier, and a `{ retry: 2, timeout: n }` options object (its `timeout:` then reads
 * as a bound, a false positive, so rewrite the call).
 *
 * Limits of the design, stated here rather than hidden (#4911 closed three earlier ones):
 *
 *  - A bound in a named top-level helper (`function run()`, `const run = () =>`) is judged
 *    against the tightest budget among the tests that reach it, by name, through other helpers
 *    to any depth. A helper no test names keeps the file default, and so does a bound inside a
 *    `describe` callback, a bare top-level call, or any helper the reader cannot name.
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

/** `{ timeout: <expr> }` (a trailing comma allowed) to its expression text, else null. A character walk, no regex. */
function optionsTimeout(tail: string): string | null {
  const t = tail.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return null;
  let inner = t.slice(1, -1).trim();
  if (!inner.startsWith("timeout")) return null;
  inner = inner.slice("timeout".length).trim();
  if (!inner.startsWith(":")) return null;
  inner = inner.slice(1).trim();
  if (inner.endsWith(",")) inner = inner.slice(0, -1).trim();
  return inner === "" || inner.includes(",") || inner.includes("}") ? null : inner;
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

const TEST_OPEN = /\b(?:test|it|beforeAll|beforeEach|afterAll|afterEach)(?:\.(?:only|serial|concurrent|failing|each|if|skipIf|runIf)(?:\([^()]*\))?)*\s*\(/g;

function testCallsOf(src: string, masked: string, resolveName: (name: string) => number | null): TestCall[] {
  const calls: TestCall[] = [];
  TEST_OPEN.lastIndex = 0;
  for (let m = TEST_OPEN.exec(masked); m; m = TEST_OPEN.exec(masked)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let lastComma = -1;
    let prevComma = -1;
    let firstComma = -1;
    let close = -1;
    for (let k = open; k < masked.length; k++) {
      const ch = masked[k];
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        depth--;
        if (depth === 0) { close = k; break; }
      } else if (ch === "," && depth === 1) { prevComma = lastComma; lastComma = k; if (firstComma === -1) firstComma = k; }
    }
    if (close === -1) continue;
    let budget: number | null = null;
    let unreadable = false;
    let budgetSpan: [number, number] | null = null;
    // A trailing comma (`}, 70_000,\n  );`) leaves nothing after the last one: the argument is before it.
    if (lastComma !== -1 && masked.slice(lastComma + 1, close).trim() === "") lastComma = prevComma;
    if (lastComma !== -1) {
      const tail = masked.slice(lastComma + 1, close).replace(/,\s*$/, "");
      if (!/=>|\bfunction\b/.test(tail)) {
        const opts = optionsTimeout(tail);
        const value = evalNumberExpr(opts ?? tail, resolveName);
        if (value !== null) { budget = value; budgetSpan = [lastComma + 1, close]; }
        else if (tail.trim() !== "") unreadable = true;
      }
    }
    const hook = /^(?:before|after)(?:All|Each)$/.exec(m[0].replace(/\s*\($/, ""));
    const title = hook ? hook[0] : src.slice(open + 1, firstComma === -1 ? close : firstComma).trim().replace(/\s+/g, " ");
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
    return { start, end, name: fn?.[1] ?? decl?.[1] ?? null };
  });
}

/** Whether `name` appears as a whole word in `text`. */
function namedIn(text: string, name: string): boolean {
  return new RegExp(`(?<![.\\w$])${name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w$])`).test(text);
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

  /** The tests that reach a top-level helper: those naming it, or a helper that names it, to any depth. */
  const reaching = (helper: string): { tests: TestCall[]; hooks: boolean } => {
    const names = new Set([helper]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const s of statements) {
        if (s.name === null || names.has(s.name)) continue;
        const text = masked.slice(s.start, s.end);
        if ([...names].some((n) => namedIn(text, n)) && calls.every((c) => c.start < s.start || c.end > s.end)) {
          names.add(s.name);
          grew = true;
        }
      }
    }
    const tests = calls.filter((c) => [...names].some((n) => namedIn(masked.slice(c.start, c.end), n)));
    // A hook or file-level statement that names it runs under the file default, whatever the tests' budgets are.
    const helperSpans = statements.filter((s) => s.name !== null && names.has(s.name));
    const hooks = [...names].some((n) => {
      const use = new RegExp(`(?<![.\\w$])${n.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w$])`, "g");
      for (let m = use.exec(masked); m; m = use.exec(masked)) {
        const o = m.index;
        if (calls.some((c) => o >= c.start && o < c.end) || helperSpans.some((s) => o >= s.start && o < s.end)) continue;
        return true;
      }
      return false;
    });
    return { tests, hooks };
  };

  /**
   * The budget a bound at `o` is judged against, and the scope that keys it in the baseline.
   * Inside a test: that test's. In a named top-level helper: the tightest budget among the tests
   * that reach it, else the file default. Anywhere else: the file default.
   */
  const budgetAt = (o: number): { ms: number | null; from: string; scope: string } => {
    let inner: TestCall | null = null;
    for (const c of calls) if (o >= c.start && o <= c.end && (!inner || c.start >= inner.start)) inner = c;
    if (inner) return { ...ownBudget(inner), scope: `test ${inner.title}` };
    const stmt = statements.find((s) => o >= s.start && o < s.end);
    if (!stmt || stmt.name === null) return { ...fileDefault, scope: "file level" };
    const scope = `helper ${stmt.name}`;
    const { tests, hooks } = reaching(stmt.name);
    const readable = tests.map((c) => ({ c, b: ownBudget(c) }));
    if (hooks) readable.push({ c: null as unknown as TestCall, b: fileDefault });
    if (readable.length === 0) return { ...fileDefault, scope };
    const known = readable.filter((r) => r.b.ms !== null);
    // One reaching test with an unreadable budget makes the whole bound unknown, never a bound judged by the others.
    if (known.length < readable.length) return { ms: null, from: "an unreadable per-test timeout argument", scope };
    const tight = known.reduce((a, b) => (b.b.ms! < a.b.ms! ? b : a));
    return { ms: tight.b.ms, from: `${tight.b.from}, which reaches ${stmt.name}`, scope };
  };

  const out: Violation[] = [];
  const flag = (offset: number, boundMs: number, bound: string, at: string, key: string) => {
    const b = budgetAt(offset);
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

describe("#4911: the three precision refinements", () => {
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

  test("(b) a helper's bound is judged against the test that calls it: larger than the file default passes, smaller is named", () => {
    const helper = [`function probe() {`, `  return spawnSync("gh", [], { timeout: 15_000 });`, `}`].join("\n");
    // the file default is bunfig's 5_000, below the bound, but the only caller holds 60_000
    expect(read([helper, `test("big", () => { probe(); }, 60_000);`].join("\n"))).toEqual([]);
    // the file default is 60_000, above the bound, but the caller holds 10_000
    const v = read([`setDefaultTimeout(60_000);`, helper, `test("small", () => { probe(); }, 10_000);`].join("\n"));
    expect(v).toHaveLength(1);
    expect(v[0].budgetMs).toBe(10_000);
    expect(v[0].budgetFrom).toContain("line 5");
    expect(v[0].key).toContain("probe");
  });

  test("(b) a helper one caller reaches with an unreadable budget is unknown, never judged by the callers whose budget reads", () => {
    const helper = [`function probe() {`, `  return spawnSync("gh", [], { timeout: 15_000 });`, `}`].join("\n");
    const readable = `test("small", () => { probe(); }, 10_000);`;
    expect(read([helper, readable].join("\n"))).toHaveLength(1);
    expect(read([helper, readable, `test("odd", () => { probe(); }, budgetFor());`].join("\n"))).toEqual([]);
  });

  test("(b) a hook is a call with its own budget: a helper it reaches is judged by that budget, a bound inside it too", () => {
    const helper = [`function probe() {`, `  return spawnSync("gh", [], { timeout: 15_000 });`, `}`].join("\n");
    expect(read([helper, `beforeAll(() => { probe(); }, 60_000);`].join("\n"))).toEqual([]);
    expect(read([helper, `beforeAll(() => { probe(); });`].join("\n"))).toHaveLength(1);
    expect(read([`setDefaultTimeout(60_000);`, helper, `test("big", () => { probe(); }, 60_000);`, `beforeAll(() => { probe(); }, 10_000);`].join("\n"))).toHaveLength(1);
  });

  test("(b) a helper reached through another helper is judged against the test at the end of the chain; one no test calls keeps the file default", () => {
    const helper = [`function inner() {`, `  return spawnSync("gh", [], { timeout: 15_000 });`, `}`, `const outer = () => inner();`].join("\n");
    expect(read([helper, `test("big", () => { outer(); }, 60_000);`].join("\n"))).toEqual([]);
    expect(read([helper, `test("small", () => { outer(); }, 10_000);`].join("\n"))).toHaveLength(1);
    expect(read([helper, `test("unrelated", () => {}, 60_000);`].join("\n"))).toHaveLength(1);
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

  test("(b) a property named like a helper is not a call of it, and a template closing in column 0 does not cut the helper in two", () => {
    const helper = [`function run() {`, "  const s = `", "x", "`;", `  return spawnSync("a", [], { timeout: 15_000 });`, `}`].join("\n");
    // `obj.run()` is not `run()`: no test reaches the helper, so it is judged by the 5_000 default and named once
    const v = read([helper, `test("a", () => { obj.run(); }, 10_000);`].join("\n"));
    expect(v).toHaveLength(1);
    expect(v[0].budgetMs).toBe(5_000);
    // the helper is whole: its caller's 10_000 is the budget, and its key names the helper
    const w = read([helper, `test("b", () => { run(); }, 10_000);`].join("\n"));
    expect(w).toHaveLength(1);
    expect(w[0].budgetMs).toBe(10_000);
    expect(w[0].key).toContain("helper run");
  });
});
