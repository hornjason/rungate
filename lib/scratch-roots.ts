/**
 * The single owner of "what does a scratch root in this repo look like" (#437).
 *
 * Two questions are asked about the same source text, and they are asked from
 * two different places:
 *
 *   - `test/scratch-paths-unique.test.ts` asks which scratch roots are FIXED,
 *     because a fixed path under the shared checkout is a shared mutable
 *     resource (#323 SC-6).
 *   - `lib/scratch-cleanup.ts` asks which PREFIXES the unique ones use,
 *     because a sweeper needs to know what it is allowed to delete.
 *
 * They are the same parse. Two copies of it would be two deciders that agree —
 * the fourth shape in `.claude/rules/checks-must-be-able-to-fail.md` — and
 * worse than usual here, because the second decider's output is a deletion
 * allowlist. A parser that quietly stopped seeing a prefix would not go red;
 * it would stop sweeping, which is indistinguishable from nothing having
 * leaked.
 */

import { stripJsComments } from "./strip-js-comments";

/**
 * The call that makes a directory unique by construction.
 *
 * ONE spelling, consulted by both questions the module asks: `DECL` builds
 * its wrapped-form group from it, and `boundToMkdtemp` decides from it that
 * an identifier names a unique directory rather than the checkout. A second
 * spelling would be a second decider for one question, and the two would
 * disagree the first time either moved —
 * `.claude/rules/checks-must-be-able-to-fail.md`, fourth shape.
 */
const MKDTEMP_CALL = String.raw`mkdtempSync\s*\(\s*`;

/**
 * Is this right-hand side ITSELF an `mkdtempSync(...)` call?
 *
 * Anchored at the start of the RHS, not a substring test, because the whole
 * defect being fixed here is a substring test standing in for a structural
 * question (#1482).
 */
function boundToMkdtemp(rhs: string): boolean {
  return new RegExp(`^\\s*${MKDTEMP_CALL}`).test(rhs);
}

/**
 * Identifiers bound to the repository root, per file.
 *
 * `join(tmpDir, ".claude")` is a fixed name under an ALREADY-UNIQUE root —
 * the suffix is on the parent, which is just as good. Only a path rooted at
 * the shared checkout can collide, so the root is the thing to look at.
 *
 * An `mkdtempSync(...)` is excluded whatever its argument contains (#1482).
 * The test below is whether the RHS MENTIONS a root spelling, and
 * `mkdtempSync(join(import.meta.dir, ".x-"))` mentions one — so the
 * identifier naming a directory that is unique by construction was being
 * added to the set of identifiers bound to the shared checkout, which
 * inverts the paragraph above. `fixedScratchRoots` then flagged a fixed name
 * under it as shared, and `uniqueScratchPrefixes` put a prefix planted
 * INSIDE it into a deletion allowlist that only ever reads the repo root.
 *
 * The exclusion is the safe direction. A root this misses costs a prefix
 * nobody swept; a root it invents feeds a name into a recursive delete.
 */
export function repoRootIdents(src: string): Set<string> {
  const idents = new Set<string>();
  for (const m of src.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;\n]+)/g)) {
    if (boundToMkdtemp(m[2]!)) continue;
    if (/import\.meta\.dir|process\.cwd\(\)/.test(m[2]!)) idents.add(m[1]!);
  }
  return idents;
}

/**
 * The declaration forms a scratch root can arrive in.
 *
 * The keyword is not matched AT ALL, and that is #437's requirement rather
 * than tidiness. Moving creation out of module scope means writing
 * `let SCRATCH = ""` at the top and `SCRATCH = mkdtempSync(...)` inside
 * `beforeAll`, and a `const`-only pattern stops seeing both forms at once —
 * so the fix for the leak would have opened a hole in the guard against
 * fixed paths. Measured: it is 3 red if the keyword is required.
 *
 * It used to be matched OPTIONALLY — `(?:const|let|var\s+)?\s*` in front of
 * the identifier — which satisfies #437 and is what #793 is about. An
 * optional group with nothing required before it starts a backtracking
 * attempt at essentially every offset: 1716ms over this repository's `test/`,
 * and still 1712ms with the whole `join(...)` tail deleted, so the cost was
 * never in the tail. The group was optional AND non-capturing, so it fed no
 * capture and deleting it changes no output that is not a misparse: 32ms,
 * with a byte-identical 400-element ident list over the real tree.
 *
 * The one input on which the two readings differ is an identifier literally
 * beginning with a keyword — `letROOT = join(import.meta.dir, "..")`. The old
 * pattern consumed `let` and captured `ROOT`, a variable nothing declared,
 * and a root identifier nothing declared puts an unrelated `join(ROOT, ...)`
 * prefix into a recursive-delete allowlist. Reading the identifier whole
 * narrows that allowlist. See the #793 cases in `test/scratch-cleanup.test.ts`,
 * which hold the equivalence element by element against a frozen copy of the
 * old parse.
 */
/**
 * The root spellings that ARE the shared checkout, with no name in between
 * (#1473).
 *
 * `repoRootIdents` finds names BOUND to one of these. It cannot find a use
 * that never bound a name:
 *
 *     const tmpDir = join(import.meta.dir, ".tmp-scan-test");   // invisible
 *     const ROOT = join(import.meta.dir, "..");                 // seen
 *     const tmpDir = join(ROOT, ".tmp-scan-test");              // via ROOT
 *
 * The two are the same directory and the same collision. The first escaped
 * for as long as the parse required `join`'s first argument to be an
 * identifier — `test/scan-stale-issues.test.ts` sat in the tree writing a
 * fixed `.tmp-scan-test` under `test/`, and `fixedScratchRoots` returned
 * `[]` for it. Measured over 531 files, the inline form appears three times
 * and that was the only mutating one.
 *
 * Kept as a named constant rather than inlined into `DECL` because
 * `isInlineRoot` has to recognise exactly the same set: an alternation that
 * matched a spelling the predicate then failed to classify would drop the
 * declaration on the floor, which is the quiet direction.
 */
const INLINE_ROOTS = ["import\\.meta\\.dir", "process\\.cwd\\(\\)"] as const;

/**
 * Is this capture an inline root spelling rather than an identifier?
 *
 * A root spelled inline needs no `repoRootIdents` lookup — it does not name
 * the checkout, it IS the checkout. Deriving the test from `INLINE_ROOTS`
 * means the matcher and the classifier cannot disagree about the set.
 */
function isInlineRoot(captured: string): boolean {
  return INLINE_ROOTS.some(r => new RegExp(`^${r}$`).test(captured));
}

const DECL = new RegExp(
  String.raw`([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(` + MKDTEMP_CALL + String.raw`)?join\(\s*` +
    // The inline spellings first. `import` would otherwise be consumed by the
    // identifier branch, which then fails on the `.` and backtracks — correct
    // but only by accident, and it costs an attempt at every `import` in the
    // file.
    `(${INLINE_ROOTS.join("|")}|[A-Za-z_][A-Za-z0-9_]*)` +
    String.raw`\s*,\s*"(\.[^"]*)"`,
  "g",
);

/**
 * The same pattern, un-anchored and non-global, used only to decide whether
 * the expensive path is worth entering.
 *
 * DERIVED FROM `DECL`, never written out a second time. A hand-copied probe
 * that drifts from the real pattern is how a guard goes quiet: it would skip
 * the file the real regex was about to match on, report `[]`, and read as a
 * clean scan. Building it from `DECL.source` means the two cannot disagree.
 *
 * Non-global on purpose — `.test()` on a `/g` regex advances `lastIndex` and
 * returns a different answer on the next call with the same input.
 *
 * Sound because `stripJsComments` only ever REMOVES text: if the raw source
 * cannot match, the stripped source cannot match either. The converse is not
 * true — a match inside a comment enters the slow path and is then discarded
 * there, which costs time and never costs correctness.
 */
const DECL_PROBE = new RegExp(DECL.source);

/** Navigation, not a scratch name. */
function isNavigation(literal: string): boolean {
  return literal === "." || literal === ".." || literal.startsWith("../");
}

/** Scratch roots declared at a fixed path under the shared checkout. */
export function fixedScratchRoots(source: string): string[] {
  // 379 test files, 5.8MB, and 75 of them can possibly match. Stripping
  // comments from the other 304 cost 3.5s of the 5s budget and found nothing
  // — enough that this test timed out on a Mini running five CI jobs while
  // passing in milliseconds on an idle laptop. Skipping them is 906ms.
  //
  // A timeout bump was the other option and is the wrong one: it makes the
  // red slower to arrive without making the scan any more able to finish.
  if (!DECL_PROBE.test(source)) return [];
  const src = stripJsComments(source);
  const roots = repoRootIdents(src);
  const out: string[] = [];
  for (const m of src.matchAll(new RegExp(DECL.source, "g"))) {
    const [, name, wrapped, rootIdent, literal] = m;
    if (wrapped) continue; // mkdtempSync — unique per run, which is the fix
    // An inline root IS the checkout and binds no name, so there is nothing
    // for `repoRootIdents` to have found (#1473).
    if (!isInlineRoot(rootIdent!) && !roots.has(rootIdent!)) continue; // already under a unique root
    if (isNavigation(literal!)) continue;
    // Only a directory this suite CREATES or DELETES is scratch. One it merely
    // reads is configuration, and renaming it per run would break the read.
    const mutates = new RegExp(`(?:mkdirSync|rmSync)\\(\\s*(?:join\\(\\s*)?${name}\\b`);
    if (mutates.test(src)) out.push(`${name} = ${literal}`);
  }
  return out;
}

/**
 * The `mkdtempSync` prefixes a file plants under the repo root.
 *
 * This is the other half of the same parse, and it is what the sweeper's
 * allowlist is built from. It deliberately returns the prefix EXACTLY as
 * written — including the trailing `-` that `mkdtempSync` appends its random
 * suffix to — because a prefix widened by even one character is a wider
 * deletion allowlist.
 */
export function uniqueScratchPrefixes(source: string): string[] {
  const src = stripJsComments(source);
  const roots = repoRootIdents(src);
  const out: string[] = [];
  for (const m of src.matchAll(new RegExp(DECL.source, "g"))) {
    const [, , wrapped, rootIdent, literal] = m;
    if (!wrapped) continue; // a fixed path is the other function's subject
    // #1473, and this is the direction that needs justifying: widening a
    // parse that feeds a DELETION allowlist. It adds a prefix only for a
    // genuine `mkdtempSync(join(import.meta.dir, "<prefix>"))`, which is a
    // directory this tree really does plant and really should sweep. Measured
    // over test/ at the time of the change: zero such declarations, so the
    // allowlist is byte-identical. `test/scratch-cleanup.test.ts` holds that
    // against the frozen pre-#793 reference, element by element.
    if (!isInlineRoot(rootIdent!) && !roots.has(rootIdent!)) continue;
    if (isNavigation(literal!)) continue;
    if (!out.includes(literal!)) out.push(literal!);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Writes a test makes inside the checkout (#4918).
//
// A third question about the same source text: not which scratch roots are
// fixed or unique, but WHERE a test's write lands, and whether that place is
// somewhere a killed run could leave a file `git add -A` commits. The two
// readers above are unchanged: `lib/scratch-cleanup.ts` builds a deletion
// allowlist from them, and widening what they see would widen what is deleted.
// ---------------------------------------------------------------------------

/** One write a test makes at a path built from the checkout. */
export interface CheckoutWrite {
  /** 1-indexed line of the write call. */
  line: number;
  /** The write call: `writeFileSync`, `Bun.write`, `cpSync` and the rest. */
  call: string;
  /** The destination argument as written, whitespace collapsed. */
  expr: string;
  /**
   * The destination as a checkout-relative path, `/`-separated, with `*` for a
   * part that varies per run (a template `${}` or an `mkdtempSync` suffix).
   * `null` when the destination cannot be resolved (a helper's parameter, a
   * call this reader does not follow): the caller must say so, not pass it.
   */
  stem: string | null;
}

// The destination is the first argument, except for the four calls that take a
// source first.
const WRITE_CALLS: Record<string, number> = {
  writeFileSync: 0,
  appendFileSync: 0,
  mkdirSync: 0,
  mkdtempSync: 0,
  "Bun.write": 0,
  cpSync: 1,
  copyFileSync: 1,
  renameSync: 1,
  symlinkSync: 1,
};

/**
 * 1 for every offset that is CODE, 0 inside a string, template text or regex
 * literal. A write call whose offset is 0 is a fixture source the test plants,
 * not a write the file makes. Comments must already be blanked.
 */
function codeMask(src: string): Uint8Array {
  const n = src.length;
  const mask = new Uint8Array(n).fill(1);
  let prev = ""; // last significant code character
  const quote = (i: number, q: string): number => {
    let j = i + 1;
    while (j < n && src[j] !== q && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
    mask.fill(0, i, Math.min(j + 1, n));
    return j + 1;
  };
  const code = (start: number, untilBrace: boolean): number => {
    let i = start;
    let depth = 0;
    while (i < n) {
      const c = src[i]!;
      if (c === '"' || c === "'") {
        i = quote(i, c);
        prev = '"';
      } else if (c === "`") {
        i = template(i);
        prev = '"';
      } else if (c === "/" && /^[(,=:[!&|?{};]?$/.test(prev)) {
        let j = i + 1;
        let inClass = false;
        while (j < n && src[j] !== "\n" && (inClass || src[j] !== "/")) {
          if (src[j] === "\\") j++;
          else if (src[j] === "[") inClass = true;
          else if (src[j] === "]") inClass = false;
          j++;
        }
        mask.fill(0, i, Math.min(j + 1, n));
        i = j + 1;
        prev = '"';
      } else {
        if (c === "{") depth++;
        if (c === "}") {
          if (untilBrace && depth === 0) return i;
          depth--;
        }
        if (!/\s/.test(c)) prev = c;
        i++;
      }
    }
    return i;
  };
  const template = (i: number): number => {
    let j = i + 1;
    mask[i] = 0;
    while (j < n && src[j] !== "`") {
      if (src[j] === "\\") {
        mask.fill(0, j, j + 2);
        j += 2;
      } else if (src[j] === "$" && src[j + 1] === "{") {
        mask.fill(0, j, j + 2);
        j = code(j + 2, true);
        mask[j] = 0; // the closing brace
        j++;
      } else {
        mask[j] = 0;
        j++;
      }
    }
    if (j < n) mask[j] = 0;
    return j + 1;
  };
  code(0, false);
  return mask;
}

/** Index of the bracket closing the one at `open`, counting code characters only. */
function closing(src: string, mask: Uint8Array, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (!mask[i]) continue;
    const c = src[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split `src[from, to)` at depth-0 commas that are code. */
function splitArgs(src: string, mask: Uint8Array, from: number, to: number): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = from;
  for (let i = from; i < to; i++) {
    if (!mask[i]) continue;
    const c = src[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      out.push(src.slice(start, i));
      start = i + 1;
    }
  }
  const last = src.slice(start, to);
  if (last.trim()) out.push(last);
  return out;
}

/** A resolved path value: inside the checkout, outside it, or unknown. */
type PathVal = { k: "in"; segs: string[] } | { k: "out" } | { k: "unk" } | { k: "str"; s: string };

const UNK: PathVal = { k: "unk" };
const OUT: PathVal = { k: "out" };

function dropDots(segs: string[]): string[] | null {
  const out: string[] = [];
  for (const s of segs) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (out.length === 0) return null; // above the checkout
      out.pop();
    } else out.push(s);
  }
  return out;
}

/** `base` with text concatenated onto its last segment (a template's tail). */
function appendText(base: PathVal, text: string): PathVal {
  if (base.k !== "in") return base;
  const segs = dropDots([...base.segs.slice(0, -1), ...`${base.segs.at(-1) ?? ""}${text}`.split("/")]);
  return segs ? { k: "in", segs } : OUT;
}

/** `base` extended by a relative string, which may hold `/` and `..`. */
function extend(base: PathVal, rel: string): PathVal {
  if (base.k !== "in") return base;
  const segs = dropDots([...base.segs, ...rel.split("/")]);
  return segs ? { k: "in", segs } : OUT;
}

/** Heads of statements this reader treats as ending a right-hand side. */
function rhsEnd(src: string, mask: Uint8Array, from: number): number {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    if (!mask[i]) continue;
    const c = src[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && (c === ";" || c === ",")) return i;
    else if (depth === 0 && c === "\n" && !/^\s*[.?:+|&]/.test(src.slice(i + 1, i + 40))) return i;
  }
  return src.length;
}

/**
 * Every write a test source makes whose destination is built from the
 * checkout (`import.meta.dir`, `__dirname`, `process.cwd()` or a name bound to
 * one, followed through assignments). A destination under `tmpdir()` is
 * outside the checkout and not returned.
 *
 * `fileDir` is the directory of the file being read, checkout-relative
 * (`test`, `test/unit`), which is what `import.meta.dir` is.
 */
export function checkoutWrites(source: string, fileDir: string): CheckoutWrite[] {
  const src = stripJsComments(source);
  const mask = codeMask(src);
  const dirSegs = fileDir.split("/").filter(Boolean);

  // Block scoping: every code offset knows its innermost `{}` block, and a
  // binding is in scope at a use when its block holds the use.
  const blockAt = new Int32Array(src.length).fill(0);
  const blockParent: number[] = [-1];
  {
    const stack: number[] = [0];
    for (let i = 0; i < src.length; i++) {
      blockAt[i] = stack[stack.length - 1]!;
      if (!mask[i]) continue;
      if (src[i] === "{") {
        blockParent.push(stack[stack.length - 1]!);
        stack.push(blockParent.length - 1);
      } else if (src[i] === "}" && stack.length > 1) {
        stack.pop();
        blockAt[i] = stack[stack.length - 1]!;
      }
    }
  }
  const blockHolds = (outer: number, inner: number): boolean => {
    for (let b = inner; b >= 0; b = blockParent[b]!) if (b === outer) return true;
    return false;
  };

  interface Binding {
    /** False for a bare assignment `x = …`, true for a declaration. */
    decl: boolean;
    pos: number;
    rhs: string;
    block: number;
  }
  const bindings = new Map<string, Binding[]>();
  const addBinding = (name: string, pos: number, rhs: string, decl = true): void => {
    const list = bindings.get(name) ?? [];
    list.push({ decl, pos, rhs, block: blockAt[pos]! });
    bindings.set(name, list);
  };
  const bindRe = /(?<![\w$.])(?:(const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::\s*[\w$.<>[\]| ]+?)?\s*=(?![=>])/g; // regex-backtracking-ok: input is this repository's own test source (a source line, one expression or a 20-char slice), never external input
  for (const m of src.matchAll(bindRe)) {
    if (!mask[m.index!]) continue;
    const from = m.index! + m[0].length;
    const rhs = src.slice(from, rhsEnd(src, mask, from)).trim();
    if (rhs) addBinding(m[2]!, m.index!, rhs, !!m[1]);
  }

  // `const { root, live: l } = helper()`: each name is a property of what the
  // helper returns, spelled `PROP<<key>>(rhs)` for `ev` to follow.
  for (const m of src.matchAll(/(?<![\w$.])(?:const|let|var)\s*\{([^}]*)\}\s*(?::[^=\n]+)?=(?![=>])/g)) {
    if (!mask[m.index!]) continue;
    const from = m.index! + m[0].length;
    const rhs = src.slice(from, rhsEnd(src, mask, from)).trim();
    if (!rhs) continue;
    for (const item of m[1]!.split(",")) {
      const [key, local] = item.replace(/=.*$/s, "").split(":").map(s => s.trim());
      if (!key || !/^[A-Za-z_$][\w$]*$/.test(local ?? key)) continue;
      addBinding(local ?? key, m.index!, `PROP<<${key}>>(${rhs})`);
    }
  }

  // Functions declared in this file: parameter names, return expressions, and
  // call sites, so a path that arrives as a parameter or comes back from a
  // helper resolves through its callers instead of reading as unknown.
  interface Fn {
    name: string;
    params: string[];
    returns: Array<{ text: string; pos: number }>;
    /** Source range in which the parameters are in scope. */
    from: number;
    to: number;
    /** For an anonymous callback: the function it is passed to, and as which argument. */
    host?: { name: string; argIdx: number };
    /** Where it is declared: its offset and innermost block. */
    declPos: number;
    declBlock: number;
    /** For a callback: the declarations it may be passed to. */
    hostFns?: Fn[];
  }
  const funcs = new Map<string, Fn[]>();
  const callbacks: Fn[] = [];
  const addFn = (name: string, paramText: string, bodyFrom: number, declPos: number): void => {
    const params = paramText
      .split(",")
      .map(p => p.replace(/=.*$/s, "").replace(/:.*$/s, "").replace(/[?.\s]/g, ""))
      .filter(Boolean);
    const returns: Fn["returns"] = [];
    let i = bodyFrom;
    while (/\s/.test(src[i] ?? "")) i++;
    let to: number;
    if (src[i] === "{") {
      const end = closing(src, mask, i);
      to = end < 0 ? src.length : end;
      let depth = 0;
      for (let j = i; j < to; j++) {
        if (!mask[j]) continue;
        if (src[j] === "{") depth++;
        else if (src[j] === "}") depth--;
        else if (depth === 1 && /^return\s/.test(src.slice(j, j + 7)) && !/[\w$]/.test(src[j - 1] ?? " "))
          returns.push({ text: src.slice(j + 7, rhsEnd(src, mask, j + 7)).trim(), pos: j });
      }
    } else {
      to = rhsEnd(src, mask, i);
      returns.push({ text: src.slice(i, to).trim(), pos: i });
    }
    const list = funcs.get(name) ?? [];
    list.push({ name, params, returns, from: i, to, declPos, declBlock: blockAt[declPos]! });
    funcs.set(name, list);
  };
  for (const m of src.matchAll(/(?<![\w$.])function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>(]*>)?\(/g)) { // regex-backtracking-ok: input is this repository's own test source (a source line, one expression or a 20-char slice), never external input
    if (!mask[m.index!]) continue;
    const open = m.index! + m[0].length - 1;
    const end = closing(src, mask, open);
    if (end < 0) continue;
    // The body's brace: not one that opens a return type (`): { a: string } {`).
    let b = end + 1;
    for (; b < src.length; b++) {
      if (!mask[b] || src[b] !== "{") continue;
      const before = src.slice(0, b).trimEnd();
      if (!/[:|&]$/.test(before) && !before.endsWith("=>")) break;
      const close = closing(src, mask, b);
      if (close < 0) break;
      b = close;
    }
    if (b < src.length) addFn(m[1]!, src.slice(open + 1, end), b, m.index!);
  }
  for (const m of src.matchAll(/(?<![\w$.])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s*)?(\()?/g)) {
    if (!mask[m.index!]) continue;
    let params = "";
    let after = m.index! + m[0].length;
    if (m[2]) {
      const open = after - 1;
      const end = closing(src, mask, open);
      if (end < 0) continue;
      params = src.slice(open + 1, end);
      after = end + 1;
    } else {
      const one = src.slice(after).match(/^([A-Za-z_$][\w$]*)\s*(?==>)/);
      if (!one) continue;
      params = one[1]!;
      after += one[0].length;
    }
    const arrow = src.slice(after).match(/^\s*(?::[^=\n]+?)?\s*=>/); // regex-backtracking-ok: input is this repository's own test source (a source line, one expression or a 20-char slice), never external input
    if (arrow) addFn(m[1]!, params, after + arrow[0].length, m.index!);
  }

  /**
   * The declaration(s) of `name` a use at `pos` means: of those whose block holds
   * the use, the nearest one before it; a file may declare `fixture` in each of
   * its describe blocks.
   */
  const fnsAt = (name: string, pos: number): Fn[] => {
    const all = funcs.get(name) ?? [];
    const inScope = all.filter(fn => blockHolds(fn.declBlock, blockAt[pos]!));
    const before = inScope.filter(fn => fn.declPos <= pos);
    if (before.length) {
      const nearest = Math.max(...before.map(fn => fn.declPos));
      // Hoisted overloads at the same place stay together.
      return before.filter(fn => fn.declPos === nearest);
    }
    return inScope.length ? inScope : all;
  };

  // `inScratch(base => { … })`: a callback passed straight to a function of this
  // file. Its parameter is what that function passes when it calls it.
  for (const m of src.matchAll(/(?:\(([^()]*)\)|(?<![\w$.])([A-Za-z_$][\w$]*))\s*=>/g)) {
    if (!mask[m.index!]) continue;
    const paramText = m[1] ?? m[2] ?? "";
    if (!paramText.trim() || /[{[]/.test(paramText)) continue;
    // Walk back to the call whose argument this is.
    let k = m.index! - 1;
    while (k >= 0 && /\s/.test(src[k]!)) k--;
    if (src[k] !== "(" && src[k] !== ",") continue;
    let depth = 0;
    let argIdx = 0;
    let open = -1;
    for (let i = m.index! - 1; i >= 0; i--) {
      if (!mask[i]) continue;
      const c = src[i]!;
      if (c === ")" || c === "]" || c === "}") depth++;
      else if (c === "(" || c === "[" || c === "{") {
        if (depth === 0) {
          if (c === "(") open = i;
          break;
        }
        depth--;
      } else if (c === "," && depth === 0) argIdx++;
    }
    if (open < 0) continue;
    const host = src.slice(Math.max(0, open - 60), open).match(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*$/);
    const hostFns = host ? fnsAt(host[1]!, m.index!) : [];
    if (!host || hostFns.length === 0) continue;
    let from = m.index! + m[0].length;
    while (/\s/.test(src[from] ?? "")) from++;
    const to = src[from] === "{" ? closing(src, mask, from) : rhsEnd(src, mask, from);
    callbacks.push({
      name: "",
      params: paramText.split(",").map(p => p.replace(/=.*$/s, "").replace(/:.*$/s, "").replace(/[?.\s]/g, "")),
      returns: [],
      from,
      to: to < 0 ? src.length : to,
      host: { name: host[1]!, argIdx },
      hostFns,
      declPos: m.index!,
      declBlock: blockAt[m.index!]!,
    });
  }

  /** Values of `fn`'s parameter `name`, read from the arguments `fn` is called with. */
  const paramVals = (name: string, fn: Fn, seen: Set<string>): PathVal[] => {
    const key = `param:${fn.name}:${fn.from}:${name}`;
    if (seen.has(key)) return cut();
    const idx = fn.params.indexOf(name);
    const out: PathVal[] = [];
    const next = new Set(seen).add(key);
    let sites = 0;
    if (fn.host) {
      // The host's own calls of the parameter it received the callback as.
      for (const h of fn.hostFns ?? []) {
        const cb = h.params[fn.host.argIdx];
        if (!cb) continue;
        for (const c of src.matchAll(new RegExp(`(?<![\\w$.])${cb.replace(/[\\$]/g, "\\$&")}\\s*(?:\\?\\.)?\\s*\\(`, "g"))) { // regex-backtracking-ok: input is this repository's own test source (a source line, one expression or a 20-char slice), never external input
          if (!mask[c.index!] || c.index! < h.from || c.index! >= h.to) continue;
          const open = c[0].length + c.index! - 1;
          const end = closing(src, mask, open);
          const arg = end < 0 ? undefined : splitArgs(src, mask, open + 1, end)[idx];
          if (arg === undefined) continue;
          sites++;
          out.push(...ev(arg, next, c.index!));
        }
      }
      if (sites === 0) out.push(UNK);
      return out;
    }
    for (const c of src.matchAll(new RegExp(`(?<![\\w$.])${fn.name.replace(/[\\$]/g, "\\$&")}\\s*\\(`, "g"))) { // regex-backtracking-ok: input is this repository's own test source (a source line, one expression or a 20-char slice), never external input
      if (!mask[c.index!] || /function\s*\*?\s*$/.test(src.slice(Math.max(0, c.index! - 20), c.index!))) continue; // regex-backtracking-ok: input is this repository's own test source (a source line, one expression or a 20-char slice), never external input
      if (!fnsAt(fn.name, c.index!).includes(fn)) continue;
      const open = c.index! + c[0].length - 1;
      const end = closing(src, mask, open);
      if (end < 0) continue;
      const arg = splitArgs(src, mask, open + 1, end)[idx];
      if (arg === undefined) continue;
      sites++;
      out.push(...ev(arg, next, c.index!));
    }
    if (sites === 0) out.push(UNK);
    return out;
  };

  // Alternatives are deduplicated and capped, and a name is resolved once: a
  // helper called from forty places would otherwise multiply out.
  const identCache = new Map<string, PathVal[]>();
  // A name that reaches itself (`dir` returned by a helper that `dir` calls) adds
  // nothing the first visit did not; it is dropped, and a result computed past
  // one is not cached.
  let cuts = 0;
  const cut = (): PathVal[] => {
    cuts++;
    return [];
  };
  const ev = (text: string, seen: Set<string>, pos: number): PathVal[] => {
    const uniq = new Map<string, PathVal>();
    for (const v of evRaw(text, seen, pos)) uniq.set(JSON.stringify(v), v);
    return [...uniq.values()].slice(0, 12);
  };
  /** What `name` means at `pos`: the nearest preceding binding in scope, or a parameter. */
  const lookup = (name: string, pos: number, seen: Set<string>): PathVal[] => {
    const all = bindings.get(name) ?? [];
    // A bare assignment in a nested block (`beforeAll(() => { TMP = mkdtempSync(…) })`)
    // is a value the declaration's scope sees, wherever it was written.
    const decls = all.filter(b => b.decl && blockHolds(b.block, blockAt[pos]!));
    const lastDecl = decls.length ? decls.reduce((a, b) => (b.pos > a.pos ? b : a)) : undefined;
    const assigns = all.filter(
      b => !b.decl && (lastDecl ? b.pos > lastDecl.pos && blockHolds(lastDecl.block, b.block) : decls.length === 0),
    );
    const inScope = [...decls, ...assigns];
    const before = decls.filter(b => b.pos <= pos);
    const best = before.length ? before.reduce((a, b) => (b.pos > a.pos ? b : a)) : undefined;
    const fnParam = [...[...funcs.values()].flat(), ...callbacks]
      .filter(fn => fn.params.includes(name) && fn.from <= pos && pos < fn.to)
      .reduce<Fn | undefined>((a, b) => (a && a.from > b.from ? a : b), undefined);
    if (fnParam && (!best || best.pos < fnParam.from)) return paramVals(name, fnParam, seen);
    // The nearest declaration, plus every assignment its scope sees; with no
    // declaration before the use, whatever is in scope; else every binding.
    const chosen = best ? [best, ...assigns] : inScope.length ? inScope : all;
    if (chosen.length === 0) {
      // No binding at all, and not a parameter of the function around the use.
      const any = [...funcs.values()].flat().filter(fn => fn.params.includes(name));
      return any.length === 1 ? paramVals(name, any[0]!, seen) : [UNK];
    }
    const results: PathVal[] = [];
    for (const b of chosen) {
      const key = `${name}@${b.pos}`;
      if (seen.has(key)) {
        results.push(...cut());
        continue;
      }
      const cached = identCache.get(key);
      if (cached) {
        results.push(...cached);
        continue;
      }
      const cutsBefore = cuts;
      const raw = ev(b.rhs, new Set(seen).add(key), b.pos);
      // `let TMP = ""` before `TMP = mkdtempSync(…)`: an empty initialiser says nothing.
      const got = raw.filter(v => !(v.k === "str" && v.s === ""));
      if (got.length === 0 && (cuts !== cutsBefore || chosen.length > 1)) continue;
      const res = got.length ? got : [UNK];
      if (cuts === cutsBefore) identCache.set(key, res);
      results.push(...res);
    }
    return results.length ? results : [UNK];
  };
  const evRaw = (text: string, seen: Set<string>, pos: number): PathVal[] => {
    let t = text.trim();
    t = t.replace(/^await\s+/, "").replace(/\s+as\s+[\w$.<>[\]| ]+$/, "").replace(/!$/, "").trim(); // regex-backtracking-ok: input is this repository's own test source (a source line, one expression or a 20-char slice), never external input
    const m0 = codeMask(t);
    if (t.startsWith("(") && closing(t, m0, 0) === t.length - 1) return ev(t.slice(1, -1), seen, pos);
    // `cond ? a : b`, `a ?? b`, `a || b`: either side may be the value.
    {
      let depth = 0;
      let q = -1;
      let colon = -1;
      for (let i = 0; i < t.length; i++) {
        if (!m0[i]) continue;
        const c = t[i]!;
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") depth--;
        else if (depth === 0 && c === "?" && t[i + 1] !== "?" && t[i - 1] !== "?" && t[i + 1] !== ".") {
          if (q < 0) q = i;
        } else if (depth === 0 && c === ":" && q >= 0 && colon < 0) colon = i;
        else if (depth === 0 && ((c === "?" && t[i + 1] === "?") || (c === "|" && t[i + 1] === "|")) && q < 0) {
          return [...ev(t.slice(0, i), seen, pos), ...ev(t.slice(i + 2), seen, pos)];
        }
      }
      if (q >= 0 && colon > q) return [...ev(t.slice(q + 1, colon), seen, pos), ...ev(t.slice(colon + 1), seen, pos)];
    }
    let m: RegExpMatchArray | null;
    if ((m = t.match(/^(["'])((?:\\.|(?!\1).)*)\1$/))) return [{ k: "str", s: m[2]! }]; // regex-backtracking-ok: input is this repository's own test source (a source line, one expression or a 20-char slice), never external input
    if (t.startsWith("`") && t.endsWith("`") && t.length >= 2) return template(t.slice(1, -1), seen, pos);
    if (/^(?:import\.meta\.dir(?:name)?|__dirname)$/.test(t)) return [{ k: "in", segs: dirSegs }];
    if (/^process\.cwd\(\)$/.test(t)) return [{ k: "in", segs: [] }];
    if (/^(?:(?:os|node:os)\.)?tmpdir\(\)$/.test(t)) return [OUT];
    if ((m = t.match(/^PROP<<([\w$]+)>>\(/)) && t.endsWith(")")) {
      const key = m[1]!;
      const inner = t.slice(m[0].length, -1).replace(/^\s*await\s+/, "").trim();
      const call = inner.match(/^([\w$]+)\s*\(/);
      const fns = call ? fnsAt(call[1]!, pos) : undefined;
      if (fns && fns.length === 0) return [UNK];
      if (!fns) return [UNK];
      if (seen.has(`fn:${call![1]}`)) return cut();
      const next = new Set(seen).add(`fn:${call![1]}`);
      const out: PathVal[] = [];
      for (const r of fns.flatMap(fn => fn.returns)) {
        if (!r.text.startsWith("{")) {
          out.push(UNK);
          continue;
        }
        const rm = codeMask(r.text);
        const items = splitArgs(r.text, rm, 1, closing(r.text, rm, 0));
        const item = items.map(s => s.trim()).find(s => s === key || s.startsWith(`${key}:`));
        if (item === undefined) out.push(UNK);
        else out.push(...ev(item === key ? key : item.slice(key.length + 1), next, r.pos));
      }
      return out.length ? out : [UNK];
    }
    if (/^[A-Za-z_$][\w$]*$/.test(t)) return lookup(t, pos, seen);
    // `f.home`: the object is not followed. Read the key off every object literal
    // a function of this file returns; with none, it is unread.
    if ((m = t.match(/^[A-Za-z_$][\w$]*\.([A-Za-z_$][\w$]*)$/)) && m[1] !== "env") {
      const key = m[1]!;
      const out: PathVal[] = [];
      for (const r of [...funcs.values()].flat().flatMap(fn => fn.returns)) {
        if (!r.text.startsWith("{")) continue;
        const rm = codeMask(r.text);
        const items = splitArgs(r.text, rm, 1, closing(r.text, rm, 0)).map(s => s.trim());
        const item = items.find(s => s === key || s.startsWith(`${key}:`));
        if (item === undefined) continue;
        const k = `prop:${key}@${r.pos}`;
        if (seen.has(k)) {
          out.push(...cut());
          continue;
        }
        out.push(...ev(item === key ? key : item.slice(key.length + 1), new Set(seen).add(k), r.pos));
      }
      return out.length ? out : [UNK];
    }
    if ((m = t.match(/^([\w$.]+)\s*\(/))) {
      const open = m[0].length - 1;
      if (closing(t, m0, open) !== t.length - 1) return [UNK];
      const name = m[1]!.replace(/^(?:fs|path|node:path|nodePath)\./, "");
      const args = splitArgs(t, m0, open + 1, t.length - 1);
      if (/^(?:join|resolve|pjoin|presolve)$/.test(name)) return joinArgs(args, seen, pos);
      if (name === "dirname" && args.length === 1)
        return ev(args[0]!, seen, pos).map(v => (v.k === "in" ? extend(v, "..") : v));
      if ((name === "realpathSync" || name === "normalize") && args.length >= 1) return ev(args[0]!, seen, pos);
      const helper = fnsAt(name, pos);
      if (helper.length && seen.has(`fn:${name}`)) return cut();
      if (helper.length && !seen.has(`fn:${name}`)) {
        const next = new Set(seen).add(`fn:${name}`);
        const rets = helper.flatMap(fn => fn.returns.flatMap(r => ev(r.text, next, r.pos)));
        return rets.length ? rets : [UNK];
      }
      if (name === "mkdtempSync" && args.length >= 1)
        return ev(args[0]!, seen, pos).map(v => {
          if (v.k === "in") {
            const segs = [...v.segs];
            segs[segs.length - 1] = `${segs[segs.length - 1] ?? ""}*`;
            return { k: "in", segs };
          }
          if (v.k === "str") return { k: "str", s: `${v.s}*` };
          return v;
        });
    }
    return [UNK];
  };

  const template = (body: string, seen: Set<string>, pos: number): PathVal[] => {
    const parts: Array<{ lit: string } | { expr: string }> = [];
    let lit = "";
    for (let i = 0; i < body.length; i++) {
      if (body[i] === "$" && body[i + 1] === "{") {
        let depth = 0;
        let j = i + 1;
        for (; j < body.length; j++) {
          if (body[j] === "{") depth++;
          else if (body[j] === "}" && --depth === 0) break;
        }
        parts.push({ lit }, { expr: body.slice(i + 2, j) });
        lit = "";
        i = j;
      } else lit += body[i];
    }
    parts.push({ lit });
    let results: PathVal[] = [{ k: "str", s: "" }];
    parts.forEach((p, idx) => {
      const alts: PathVal[] = "lit" in p ? [{ k: "str", s: p.lit }] : ev(p.expr, seen, pos);
      results = results.flatMap(acc =>
        alts.map((a): PathVal => {
          if (acc.k !== "str") return acc.k === "in" ? appendText(acc, a.k === "str" ? a.s : "*") : acc;
          if (a.k === "str") return { k: "str", s: acc.s + a.s };
          // A path as the first part of the template is the base.
          if (idx > 0 && acc.s === "" && "expr" in p && (a.k === "in" || a.k === "out")) return a;
          return { k: "str", s: `${acc.s}*` };
        }),
      );
    });
    return results.slice(0, 16);
  };

  const joinArgs = (args: string[], seen: Set<string>, pos: number): PathVal[] => {
    let acc: PathVal[] = [{ k: "str", s: "" }];
    let first = true;
    for (const a of args) {
      const alts = ev(a, seen, pos);
      acc = acc
        .flatMap(base =>
          alts.map((v): PathVal => {
            if (base.k === "out") return OUT;
            if (base.k === "unk") return UNK;
            if (first) {
              if (v.k === "unk") return UNK;
              if (v.k === "str") return v.s.startsWith("/") ? OUT : extend({ k: "in", segs: [] }, v.s);
              return v;
            }
            if (v.k === "str") return extend(base, v.s);
            // A part this reader cannot read, joined under a base inside the
            // checkout: the stem is the base and a wildcard.
            return extend(base, "*");
          }),
        )
        .slice(0, 16);
      first = false;
    }
    return acc;
  };

  const out: CheckoutWrite[] = [];
  const callRe = /(?<![\w$])(?:(?:fs|fsp)\.)?(writeFileSync|appendFileSync|mkdirSync|mkdtempSync|cpSync|copyFileSync|renameSync|symlinkSync|Bun\.write)\s*\(/g;
  for (const m of src.matchAll(callRe)) {
    if (!mask[m.index!]) continue;
    const open = m.index! + m[0].length - 1;
    const end = closing(src, mask, open);
    if (end < 0) continue;
    const args = splitArgs(src, mask, open + 1, end);
    const target = args[WRITE_CALLS[m[1]!]!];
    if (target === undefined) continue;
    const line = src.slice(0, m.index).split("\n").length;
    const expr = target.replace(/\s+/g, " ").trim();
    const seenStems = new Set<string>();
    const vals = ev(target, new Set(), m.index!);
    for (const v of vals.length ? vals : [UNK]) {
      let stem: string | null;
      if (v.k === "out") continue;
      if (v.k === "in") stem = v.segs.join("/");
      else if (v.k === "str") {
        const p = v.s.startsWith("/") ? OUT : extend({ k: "in", segs: [] }, v.s);
        if (p.k !== "in") continue;
        stem = p.segs.join("/");
      } else stem = null;
      const key = String(stem);
      if (seenStems.has(key)) continue;
      seenStems.add(key);
      if (stem !== null && m[1] === "mkdtempSync") stem += "*"; // the suffix it adds
      out.push({ line, call: m[1]!, expr, stem });
    }
  }
  return out;
}
