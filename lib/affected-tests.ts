/**
 * Which test files can reach a given set of changed files (#676).
 *
 * A ship run pays for the whole suite to learn about the handful of files it
 * changed: 374 files, 13,915 tests, ~8.9 minutes and 5,360 MB. That last
 * number is why `lib/test-suite-lock.ts` sets `DEFAULT_CAPACITY = 2` — the
 * suite, not the checkout, is what holds concurrent runs at two.
 *
 * **The direction this is allowed to be wrong in is TOWARD running too much.**
 * A selection that is too large costs minutes. A selection that is too small
 * reports a green suite over a regression, wearing the most convincing
 * disguise available. So every question this module cannot answer resolves to
 * "run everything", and it says which question it was.
 *
 * In particular an empty `tests` list is NEVER an instruction to run nothing.
 * `0`, `{}`, `null` and `SKIP` are indistinguishable from success
 * (`.claude/rules/config-access.md`); `UNMEASURED` is not. A caller must be
 * able to tell "nothing is affected" from "I could not work out what is
 * affected", and those are `reading`, not `tests.length`.
 *
 * Three ways a test reaches a file, because a graph that knows only the first
 * reads exactly like a graph that is satisfied (#484 — an import and a
 * `readFileSync(join(...))` are one question in two syntaxes):
 *
 *   1. a chain of relative imports, followed transitively
 *   2. a module-relative `readFileSync(join(import.meta.dir, ...))`
 *   3. a sweep — `readdirSync` or a glob — which is affected by anything
 *      under the tree it walks and cannot be expressed as an edge at all
 *
 * Sweeps are included unconditionally AND listed in `sweeps`. Including one
 * silently would make "the graph selected this" and "I could not reason about
 * this so I kept it" the same output, which is the reporting-position defect
 * this repo keeps finding.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "fs";
import { join, dirname } from "path";

import { relativeImports, runtimeReads, unresolvedModuleRelativeJoins } from "./text-path-scan";
import { stripJsComments } from "./strip-js-comments";

/** Extensions whose dependencies this module can actually resolve. */
export const SELECTABLE_SOURCE = /\.(ts|tsx|js|jsx|mts|cts)$/;

/** A test file, by the convention this repo uses everywhere. */
export const TEST_FILE = /\.test\.(ts|tsx)$/;

/**
 * The shape a path is allowed to have before it may be PRINTED as part of a
 * `bun test …` selection.
 *
 * Every selector here writes its answer to stdout and a caller interpolates
 * it into a shell command unquoted, because word-splitting is how a list
 * becomes arguments. Rather than trust that a tree walk produced inert
 * paths, anything outside this alphabet refuses the whole selection. The
 * injection surface is removed by construction rather than by assuming the
 * walk is well-behaved.
 *
 * **It lives here, next to `TEST_FILE`, because there is now more than one
 * producer.** It was a `const` inside `scripts/select-affected-tests.ts`
 * until `scripts/text-dependents.ts` (#1054) began emitting into the same
 * composition without it — a guard that one of two producers applies is a
 * guard with a hole, and the hole is invisible from either file. Copying
 * the pattern into the second producer would have made it two deciders that
 * agree, which `.claude/rules/checks-must-be-able-to-fail.md` names as a
 * shape where mutating either leaves the other holding the case up. One
 * binding, both importers, and `test/selection-path-safety.test.ts` fails
 * if a third producer declares its own.
 *
 * The shape of the defect is worth naming, because it is the shape of the
 * issue that introduced it: #1054 is about a dependency expressed in a
 * syntax the checker did not know, and this was the same thing one level
 * up — a validation expressed in one of two producers.
 */
export const SAFE_TEST_PATH = /^[A-Za-z0-9._/-]+\.test\.tsx?$/;

/**
 * Directories walked when building the graph.
 *
 * `workflows` is in this list for a reason worth stating: `ship.js` is the
 * most-changed file in this repository and it cannot be imported (#69), so
 * it is reached only by the tests that read it as text. Leaving the
 * directory out did not make a change to it UNMEASURED — it made the change
 * resolve to nothing and report MEASURED, which is silent under-selection
 * and the exact failure this module exists to prevent. Found in review
 * before it shipped; every fixture in the battery put its changed files
 * inside the walked tree, so the branch where that is false was outside the
 * battery's reach entirely (#492).
 */
export const SCAN_DIRS = ["test", "lib", "scripts", "gates", "bin", "hooks", "workflows"];

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage"]);

/**
 * A test that discovers its subjects at runtime rather than importing them.
 *
 * Deliberately a family rather than one spelling: a detector that knows only
 * `readdirSync` is the narrow-detector shape in
 * `.claude/rules/checks-must-be-able-to-fail.md`, and the cost of missing a
 * sweep is a green run over a tree it never walked.
 *
 * `execSync`/`spawnSync` are included ONLY when the command text contains an
 * enumeration verb. Marking every shell-out a sweep would catch the tests
 * that `git grep` the tree — which are genuine sweeps — and also every test
 * that runs `git rev-parse`, which is most of them, and the selection would
 * collapse to the whole suite. The matched spelling is reported so the
 * over-inclusion stays visible rather than becoming a number nobody can
 * explain.
 */
export const SWEEP_PATTERNS: Array<[string, RegExp]> = [
  ["readdir", /\b(readdirSync|readdir|opendirSync|opendir)\s*\(/],
  ["glob", /\b(globSync|glob)\s*\(|\bGlob\b|\.scan\s*\(/],
  ["shell-enumeration", /\b(execSync|spawnSync|execFileSync)\s*\([^)]*?(grep\s+-r|git\s+grep|git\s+ls-files|\bfind\b|\bls\b)/],
  // #4453: the same enumeration written as an argument array, which is how this tree lists its files:
  // `spawnSync(["git", "ls-files", "-z"])`, `spawnSync(["git", "-C", dir, "grep", ...])`, the node form
  // `spawnSync("git", ["grep", ...])`, or `["find", ...]` / `["ls", ...]`. The gap between `git` and the verb is
  // bounded so a long unclosed array cannot make the scan quadratic.
  [
    "shell-enumeration-array",
    /\b(?:execSync|spawnSync|execFileSync|execFile|spawn)\s*\(\s*(?:\[\s*["'`]git["'`]\s*,[^\]]{0,200}?["'`](?:ls-files|grep)["'`]|["'`]git["'`]\s*,\s*\[[^\]]{0,200}?["'`](?:ls-files|grep)["'`]|\[?\s*["'`](?:find|ls)["'`]\s*[,\]])/,
  ],
  // #4453: the same enumeration through a local git helper: `git(["ls-files", "-z"], top)`,
  // `git(root, ["ls-files", "-z"])`, `git("grep", ...)`. The helper is named for git, and the verb is its first
  // argument or the first after one leading argument, so the scan stays bounded.
  [
    "shell-enumeration-helper",
    /\b\w{0,30}[gG]it\w{0,30}\s*\(\s*(?:[^()[\],]{1,80},\s*)?(?:\[\s*)?["'`](?:ls-files|grep)["'`]/,
  ],
  // #4468: a census that lists its files through `sourceFiles` from lib/source-census.ts, the one lister a census
  // is asked to use. Its own text holds no readdir, glob or git spawn, so no entry above reads it.
  ["source-census", /\bsourceFiles\s*\(/],
];

/** #4453: does comment-stripped `code` enumerate a directory or the tracked tree, by any spelling in SWEEP_PATTERNS? */
function matchesSweepPattern(code: string): boolean {
  return SWEEP_PATTERNS.some(([, re]) => re.test(code));
}

/**
 * #4453: the test files that walk the tree, read WITHOUT the import graph — so a caller routing for a diff
 * whose changed files no import edge reaches (a state file, a spec) still gets every sweep. `affectedTests`
 * reads this same set but returns nothing under UNMEASURED; this does not depend on the change set at all.
 * Same rule as `affectedTests`: a test is a sweep when it matches a SWEEP_PATTERNS entry or joins a path
 * from `import.meta.dir` whose segments are not all literals.
 */
export function sweepTests(root: string): string[] {
  const out: string[] = [];
  for (const f of sourceFiles(root)) {
    if (!TEST_FILE.test(f)) continue;
    let source: string;
    try {
      source = readFileSync(join(root, f), "utf-8");
    } catch {
      continue;
    }
    if (unresolvedModuleRelativeJoins(source).length > 0 || matchesSweepPattern(stripJsComments(source))) out.push(f);
  }
  return out.sort();
}

/** #4537: the SWEEP_PATTERNS entries that list the TRACKED tree (a git spawn in any spelling, or `sourceFiles`). */
export const TREE_LISTING_PATTERNS: Array<[string, RegExp]> = SWEEP_PATTERNS.filter(([name]) =>
  ["shell-enumeration", "shell-enumeration-array", "shell-enumeration-helper", "source-census"].includes(name),
);

// The whole expression is the root: `join(import.meta.dir, "..")`, `resolve(...)`, `dirname(import.meta.dir)`, `process.cwd()`.
const ROOT_EXPRESSION =
  /(?:(?:join|resolve)\s*\(\s*import\.meta\.dir\s*,\s*["'`]\.\.["'`]\s*\)|dirname\s*\(\s*import\.meta\.dir\s*\)|process\.cwd\s*\(\s*\))/;
const ROOT_EXPRESSION_START = new RegExp(`^${ROOT_EXPRESSION.source}\\s*(?:[,)]|as\\s+string\\b)`);
const ROOT_EXPRESSION_WHOLE = new RegExp(`^${ROOT_EXPRESSION.source}\\s*(?:as\\s+string\\s*)?$`);
const SHOW_TOPLEVEL = /rev-parse[^;]{0,120}--show-toplevel/;

/**
 * #4591: does the comment-stripped text `code` hold, at offset `at`, the first character of something written inside a
 * string, template or regex literal (a fixture's text), not a call? `bare` is `code` read with `blankLiterals`, which
 * blanks every literal's contents and keeps every offset and the code of a `${…}` interpolation, so a character
 * that differs between the two views sits inside a literal. Every pattern read here starts on a word character.
 */
export function insideLiteral(code: string, bare: string, at: number): boolean {
  return code[at] !== bare[at];
}

/**
 * #4537: does comment-stripped `code` list the checkout root itself — a `readdir`/`opendir` whose argument is a
 * root expression written in place (`join(import.meta.dir, "..")`, `resolve(import.meta.dir, "..")`,
 * `dirname(import.meta.dir)`, `process.cwd()`) or a name this same file binds to one on a single line, or to a
 * `rev-parse --show-toplevel` output? A sub-folder of the root (`join(process.cwd(), "specs")`) is not the root,
 * and a root reached through a helper's parameter or an import reads as not the root.
 * #4591: a binding or a call that starts inside a literal is a fixture's text and is skipped.
 */
export function listsCheckoutRoot(code: string): boolean {
  const bare = stripJsComments(code, { blankLiterals: true });
  const roots = new Set<string>();
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=[ \t]*([^;]{0,300})/g)) {
    if (insideLiteral(code, bare, m.index)) continue;
    const firstLine = m[2].split("\n", 1)[0].trim();
    if (ROOT_EXPRESSION_WHOLE.test(firstLine) || SHOW_TOPLEVEL.test(m[2])) roots.add(m[1]);
  }
  // No capture group spans the argument: take the text after the call's `(` and read its start.
  for (const m of code.matchAll(/\b(?:readdirSync|readdir|opendirSync|opendir)\s*\(/g)) {
    if (insideLiteral(code, bare, m.index)) continue;
    const rest = code.slice(m.index + m[0].length, m.index + m[0].length + 250).trimStart();
    const name = /^([A-Za-z_$][\w$]*)\s*[,)]/.exec(rest);
    if ((name && roots.has(name[1])) || ROOT_EXPRESSION_START.test(rest)) return true;
  }
  return false;
}

// #4585: a path a git listing may name and still list only that path: no `.`, glob, pathspec magic (`:(…)`, `!`),
// `..`, variable or absolute root.
const LITERAL_PATH = /^(?!:)(?!\/)[\w@%+=,./-]+$/;
const STRING_LITERAL = /^(["'`])([^"'`\\$]*)\1$/;

/** #4585: the elements of the array literal whose `[` is at `open`, split on top-level commas, or null if unclosed. */
function arrayElements(code: string, open: number): string[] | null {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let start = open + 1;
  for (let i = open; i < Math.min(code.length, open + 2000); i++) {
    const c = code[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "[" || c === "(" || c === "{") depth++;
    else if (c === "]" || c === ")" || c === "}") {
      depth--;
      if (depth === 0) {
        out.push(code.slice(start, i).trim());
        return out.filter(e => e !== "");
      }
    } else if (c === "," && depth === 1) {
      out.push(code.slice(start, i).trim());
      start = i + 1;
    }
  }
  return null;
}

/**
 * #4585: what the tree-listing call that starts at `at` in comment-stripped `code` lists. `"remote"`: an argument
 * array that names `ls-remote` and neither `ls-files` nor `grep`, which lists no tree. A string[]: a git listing whose
 * argument array ends in `"--"` followed only by literal paths (`LITERAL_PATH`), which lists only those folders or
 * files. `null`: anything else (a string-form command, a pathspec in a variable, no `--`, a spread, `git ls-tree`),
 * which lists the tree.
 */
export function listingScope(code: string, at: number): "remote" | string[] | null {
  const paren = code.indexOf("(", at);
  if (paren < 0) return null;
  const rest = code.slice(paren + 1, paren + 400);
  const lead = /^\s*(?:[^()[\],]{1,80},\s*)?\[/.exec(rest);
  if (!lead) return null;
  const elements = arrayElements(code, paren + 1 + lead[0].length - 1);
  if (!elements) return null;
  const words = elements.map(e => STRING_LITERAL.exec(e)?.[2]);
  const lists = words.includes("ls-files") || words.includes("grep");
  if (words.includes("ls-remote") && !lists) return "remote";
  if (!lists) return null;
  if (words.includes("-C")) return null; // `-C <dir>` makes the paths relative to another folder
  const dashes = words.lastIndexOf("--");
  if (dashes < 0 || dashes === words.length - 1) return null;
  // A grep's lone `--` only shields its pattern: it separates paths only when a pattern (a non-flag, or `-e`) precedes it.
  const verb = words.indexOf("grep");
  if (verb >= 0 && !words.slice(verb + 1, dashes).some(w => w === undefined || w === "-e" || !w.startsWith("-"))) return null;
  const paths: string[] = [];
  for (const w of words.slice(dashes + 1)) {
    if (w === undefined) return null;
    const p = w.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    if (p === "" || p === "." || !LITERAL_PATH.test(p) || p.split("/").includes("..")) return null;
    paths.push(p);
  }
  return paths;
}

/**
 * #4537: `sweepTests` split in two, exactly. `routed` lists the tracked tree or the checkout root; `leftToCi` lists
 * only a temp folder, a fixture, one sub-folder, a glob, or joins a module-relative path, which a local run
 * leaves to CI.
 * #4585: each tree-listing call is read on its own (`listingScope`). A test whose every call is `ls-remote` is left to
 * CI. One whose every call names its folders is routed when `changed` is not given, or when a changed path is one
 * of those folders or sits under one, and left to CI otherwise. Any other call lists the tree and routes the test.
 * #4591: a listing written inside a string, template or regex literal is a fixture's text and lists nothing; code inside
 * a `${…}` interpolation is still code.
 */
export function treeListingTests(root: string, changed?: readonly string[]): { routed: string[]; leftToCi: string[] } {
  const routed: string[] = [];
  const leftToCi: string[] = [];
  for (const f of sweepTests(root)) {
    let code = "";
    try {
      code = stripJsComments(readFileSync(join(root, f), "utf-8"));
    } catch {
      // sweepTests read it a moment ago; an unreadable file is left to CI, counted
    }
    const bare = stripJsComments(code, { blankLiterals: true });
    let wholeTree = listsCheckoutRoot(code);
    const folders: string[] = [];
    for (const [, re] of TREE_LISTING_PATTERNS) {
      const scan = new RegExp(re.source, "g");
      for (let m = scan.exec(code); m !== null; m = scan.exec(code)) {
        if (insideLiteral(code, bare, m.index)) {
          // #4591: a fixture's text, not a call; resume one past its start, so a real call inside its span is still found
          scan.lastIndex = m.index + 1;
          continue;
        }
        const scope = listingScope(code, m.index);
        if (scope === "remote") continue;
        if (scope === null) wholeTree = true;
        else folders.push(...scope);
      }
    }
    const touched =
      wholeTree ||
      (folders.length > 0 && (!changed || changed.some(c => folders.some(p => c === p || c.startsWith(`${p}/`)))));
    (touched ? routed : leftToCi).push(f);
  }
  return { routed, leftToCi };
}

export interface AffectedTestsReading {
  /** `UNMEASURED` means run the full suite; `tests` is empty and means nothing. */
  reading: "MEASURED" | "UNMEASURED";
  /** Repo-relative test files to run, sorted. Empty under UNMEASURED. */
  tests: string[];
  /** Why the selection cannot be trusted. Empty when MEASURED. */
  unmeasuredReasons: string[];
  /** Test files the walk found — the denominator for `selected`. */
  testFilesSeen: number;
  /** `tests.length`, stated so a reader does not have to count. */
  selected: number;
  /** Selected because they enumerate a directory, not because of an edge. */
  sweeps: string[];
}

/** Repo-relative, forward slashes, no leading `./`. */
function norm(p: string): string {
  return p.split("\\").join("/").replace(/^\.\//, "");
}

/**
 * Every source file under SCAN_DIRS, repo-relative.
 *
 * Symlinked directories are followed — a monorepo whose packages are linked
 * into place is a real layout, and `readdirSync(withFileTypes)` reports a
 * symlink as not-a-directory, so a `statSync` is the only thing that makes
 * them visible (#500). Following them means a link cycle would recurse
 * forever, so every directory is recorded by its REAL path and visited
 * once, and a link pointing outside the root is declined rather than
 * walked.
 */
function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const seenDirs = new Set<string>();
  const rootReal = (() => {
    try {
      return realpathSync(root);
    } catch {
      return root;
    }
  })();

  const walk = (rel: string): void => {
    const abs = join(root, rel);
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      return;
    }
    if (real !== rootReal && !real.startsWith(rootReal + "/")) return; // escaped the tree
    if (seenDirs.has(real)) return; // a cycle, or two links to one directory
    seenDirs.add(real);

    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return; // a directory this project does not have
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      const child = norm(join(rel, e.name));
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        try {
          isDir = statSync(join(root, child)).isDirectory();
        } catch {
          continue;
        }
      }
      if (isDir) walk(child);
      else if (SELECTABLE_SOURCE.test(e.name)) out.push(child);
    }
  };
  for (const d of SCAN_DIRS) walk(d);
  return out;
}

/**
 * Resolve a relative specifier written in `from` to a file in `known`.
 *
 * The `.js` → `.ts` candidates are not decoration: TypeScript source that
 * targets ESM writes `./x.js` for a file on disk called `x.ts`, and a
 * resolver that does not know that drops the edge silently.
 */
function resolveSpec(from: string, spec: string, known: Set<string>): string | null {
  const base = norm(join(dirname(from), spec));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    norm(join(base, "index.ts")),
    norm(join(base, "index.tsx")),
  ];
  for (const c of candidates) if (known.has(c)) return c;
  return null;
}

/** Where a module-relative `join(import.meta.dir, ...)` points, repo-relative. */
function resolveRuntimeRead(from: string, up: number, segments: string[]): string {
  let base = dirname(from);
  for (let i = 0; i < up; i++) base = dirname(base);
  return norm(join(base, ...segments));
}

/**
 * The test files that can reach any of `changed`.
 *
 * `changed` is repo-relative. The reading is UNMEASURED — meaning "run the
 * full suite" — when the graph provably cannot answer: an empty change set,
 * a changed module the walk never saw, a changed non-module nothing in the
 * tree names, or a walk that found no tests at all. That last one is #492's
 * lesson: a scan that reached nothing reports the same clean result as a
 * scan that found nothing wrong.
 */
export function affectedTests(root: string, changed: string[]): AffectedTestsReading {
  const unmeasuredReasons: string[] = [];
  const wanted = changed.map(norm);

  if (wanted.length === 0) {
    unmeasuredReasons.push(
      "no changed files were supplied, so nothing constrains the selection — " +
        "an unconstrained selection is the whole suite, not an empty one",
    );
  }

  const nonModule = wanted.filter(c => !SELECTABLE_SOURCE.test(c));
  const files = sourceFiles(root);
  const known = new Set(files);
  const testFiles = files.filter(f => TEST_FILE.test(f));

  // A changed file the walk never saw has NO EDGE to it by construction, so
  // every test comes back unaffected and the reading would say MEASURED over
  // a question it never asked. This is the one that nearly shipped: before
  // `workflows` was in SCAN_DIRS, a change to `ship.js` landed here.
  for (const c of wanted) {
    if (SELECTABLE_SOURCE.test(c) && !known.has(c)) {
      unmeasuredReasons.push(
        `${c} is outside the walked tree (${SCAN_DIRS.join(", ")}) or no longer exists, so no ` +
          "edge to it can exist — \"nothing is affected\" would be an artefact of not looking",
      );
    }
  }

  if (testFiles.length === 0) {
    unmeasuredReasons.push(
      `the walk over ${SCAN_DIRS.join(", ")} found no test files, which is not the ` +
        "same as finding no affected ones",
    );
  }

  // REVERSE edges: for each file, who depends on it.
  //
  // Walking dependents outward from the changed set is linear and has no
  // interaction with cycles at all. The first draft walked forward from each
  // test with a memo, which is unsound in exactly one way that is hard to
  // see: a `false` computed while a cycle edge was cut gets cached, and a
  // later query reads the wrong answer. Reversing the question removes the
  // bug rather than guarding it.
  const dependents = new Map<string, Set<string>>();
  const sweeps: string[] = [];
  const opaque: string[] = [];
  const templateEdges: Array<[string, string]> = [];

  const addEdge = (from: string, to: string): void => {
    let s = dependents.get(to);
    if (!s) {
      s = new Set();
      dependents.set(to, s);
    }
    s.add(from);
  };

  for (const f of files) {
    let source: string;
    try {
      source = readFileSync(join(root, f), "utf-8");
    } catch {
      continue;
    }
    for (const spec of relativeImports(source)) {
      const target = resolveSpec(f, spec, known);
      if (target) addEdge(f, target);
    }
    const resolvedBasenames = new Set<string>();
    for (const read of runtimeReads(source)) {
      const target = resolveRuntimeRead(f, read.up, read.segments);
      resolvedBasenames.add(target.split("/").pop() as string);
      addEdge(f, target);
    }

    // A changed file that is not a module is reached by the files that NAME
    // it. Nothing imports a rule file, a spec or a YAML, so the first draft
    // refused the whole selection whenever one appeared in the change set —
    // and measured against eight real commits of this repository, seven
    // carried at least one, so the feature was inert on the input it exists
    // to serve.
    //
    // **Over a COMMENT-STRIPPED view.** A citation and a read are the same
    // bytes, and this repository cites its own rule files constantly:
    // matching raw source, `.claude/rules/checks-must-be-able-to-fail.md`
    // alone selected 322 of 388 files — 83% of the suite — because almost
    // every test mentions it in a docstring. Over code only it is 108, of
    // which 72 are the sweep floor. `blankLiterals` stays OFF: the path
    // lives in a string literal, which is exactly the thing a read is made
    // of.
    //
    // The direction of error is unchanged. A reader that does not write the
    // path down in code is assembling it at runtime, and a file that does
    // that is already a sweep.
    const code = stripJsComments(source);
    for (const c of nonModule) {
      if (code.includes(c)) addEdge(f, c);
    }

    // The same question in a third syntax (#484). `runtimeReads` sees
    // `join(import.meta.dir, "..", "workflows", "ship.js")` and nothing
    // else, so one const of indirection hides the read:
    //
    //   const REPO_ROOT = join(import.meta.dir, "..");
    //   readFileSync(join(REPO_ROOT, "workflows", "ship.js"), "utf-8")
    //
    // Measured on this repository, that is not hypothetical — it is how
    // `test/implement-empty-result.test.ts` and
    // `test/files-changed-path-shape.test.ts` reach `ship.js`, and both
    // were silently unselected by a change to it. Resolving the
    // indirection means evaluating the module, so instead the BASENAME as
    // a quoted literal in code is an edge. It over-selects for a common
    // basename and that is the direction this is allowed to be wrong in;
    // a missed read is the direction that reports green over code it
    // never ran.
    //
    // **Skipped for a basename this file already reads resolvably**, and
    // that clause is what keeps `runtimeReads` load-bearing rather than a
    // second decider agreeing with this one. Measured before it was added:
    // deleting the `runtimeReads` call entirely was 0 red and moved the
    // real selection by 0 files, because a resolvable read always quotes
    // its own basename. With the clause, a file that resolvably reads
    // `lib/a/config.ts` is NOT selected by a change to `lib/b/config.ts`
    // — it has shown it can name that basename precisely — while a file
    // that reaches the same path through a const still is. Two deciders,
    // each with an input only it can reach.
    for (const c of wanted) {
      const b = c.split("/").pop();
      if (!b || resolvedBasenames.has(b)) continue;
      if (new RegExp(`["'\`]${b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'\`]`).test(code)) {
        addEdge(f, c);
      }
    }

    // The same question in a fourth syntax (#2576): the directory written as
    // a literal and the basename built from a template, as
    // `test/test-brief-roles.test.ts` reads every committed brief:
    //
    //   readFileSync(join(ROOT, ".claude/agents", `${role}.md`), "utf-8")
    //
    // Neither the full-path rule nor the basename rule sees it, and the
    // UNMEASURED refusal below stays quiet whenever any other file names the
    // changed path outright, so the reading was MEASURED and missing a
    // reader: on #2575 a change to `.claude/agents/discovery.md` went to CI
    // without the suite that scores it, and CI went red on that suite. The
    // directory is matched whole — one literal, or its segments as
    // consecutive literals — so a same-named file under another directory
    // is not an edge. Like the basename rule this only widens: an extra
    // selection is the direction this is allowed to be wrong in.
    //
    // **Collected here, added after the UNMEASURED check, never before it.**
    // Added inline, these edges counted as "something names this file", and
    // a change to a research doc that nothing names outright went from
    // UNMEASURED — the caller runs everything — to a MEASURED selection of
    // 217 built on a heuristic. This rule may add tests to a measured
    // selection; it must not be what makes a selection measured.
    for (const c of wanted) {
      if (directoryTemplateRead(code, c)) templateEdges.push([f, c]);
    }

    // A module-relative join whose segments are not all literals reads a
    // path nobody can name statically. `runtimeReads` drops those; dropping
    // them here would be the fail-open `lib/package-closure.ts` built
    // `unresolvedModuleRelativeJoins` to prevent. A test that does it is a
    // sweep; anything else becomes a seed, so every test that can reach it
    // runs too.
    const unresolved = unresolvedModuleRelativeJoins(source).length > 0;
    if (TEST_FILE.test(f)) {
      if (unresolved || matchesSweepPattern(code)) sweeps.push(f);
    } else if (unresolved) {
      opaque.push(f);
    }
  }

  // A non-module file nothing in the tree names is not an unaffected file —
  // it is a file whose readers, if it has any, build its path at runtime,
  // and the graph has no way to see them. Refuse by name.
  for (const c of nonModule) {
    if (!dependents.has(c)) {
      unmeasuredReasons.push(
        `${c} is not a module, and no file under ${SCAN_DIRS.join(", ")} names it, so any test ` +
          "that reads it builds the path at runtime where the graph cannot follow",
      );
    }
  }

  if (unmeasuredReasons.length > 0) {
    return {
      reading: "UNMEASURED",
      tests: [],
      unmeasuredReasons,
      testFilesSeen: testFiles.length,
      selected: 0,
      sweeps: [],
    };
  }
  for (const [from, to] of templateEdges) addEdge(from, to);

  // Breadth-first over dependents, seeded with the change set and with every
  // module whose own reads could not be resolved.
  const reached = new Set<string>();
  const queue = [...wanted, ...opaque];
  while (queue.length > 0) {
    const cur = queue.pop() as string;
    if (reached.has(cur)) continue;
    reached.add(cur);
    for (const d of dependents.get(cur) ?? []) if (!reached.has(d)) queue.push(d);
  }

  const sweepSet = new Set(sweeps);
  const tests = testFiles.filter(t => sweepSet.has(t) || reached.has(t)).sort();

  return {
    reading: "MEASURED",
    tests,
    unmeasuredReasons: [],
    testFilesSeen: testFiles.length,
    selected: tests.length,
    sweeps: sweeps.sort(),
  };
}

/**
 * Does `code` read `changed` with its directory written as a literal and its
 * basename built from a template ending in the same extension, both in ONE
 * path expression (#2576)?
 *
 *   join(ROOT, ".claude/agents", `${role}.md`)        // directory literal, then template
 *   join(ROOT, ".claude", "agents", `${role}.md`)     // its segments, then template
 *   `${ROOT}/.claude/agents/${role}.md`               // inside the template itself
 *
 * Adjacency is the point. A first draft accepted the directory literal and
 * any such template ANYWHERE in the file, and a change to `lib/scanner.ts`
 * gained 26 suites that merely mention `"lib"` and build some unrelated
 * `${x}.ts`. The directory also has to match whole, so `other/briefs/a.md`
 * does not select a reader of `templates/briefs`. In the template form the
 * text before the directory may only be an interpolation (`${ROOT}/`), `./`
 * or nothing, so `vendor/lib/${name}.ts` is not a reader of `lib/`; and the
 * basename may hold no `/` in any form, so a subdirectory read is not one
 * either (review of #2578). `code` is expected
 * comment-stripped, as every other text rule in `affectedTests` reads it.
 */
export function directoryTemplateRead(code: string, changed: string): boolean {
  const slash = changed.lastIndexOf("/");
  const dot = changed.lastIndexOf(".");
  if (slash <= 0 || dot <= slash) return false;
  const dir = changed.slice(0, slash);
  const ext = changed.slice(dot);
  const esc = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const quote = "[\"'`]";
  const template = "`[^`/]*\\$\\{[^}`]*\\}[^`/]*" + esc(ext) + "`";
  const asArg = new RegExp(`${quote}(?:\\./)?${esc(dir)}/?${quote}\\s*,\\s*${template}`);
  const asSegments = new RegExp(
    dir.split("/").map(s => `${quote}${esc(s)}${quote}`).join("\\s*,\\s*") + `\\s*,\\s*${template}`,
  );
  const inside = new RegExp(
    "`(?:\\$\\{[^}`]*\\}/)?(?:\\./)?" + esc(dir) + "/[^`/]*\\$\\{[^}`]*\\}[^`/]*" + esc(ext) + "`",
  );
  return asArg.test(code) || asSegments.test(code) || inside.test(code);
}
