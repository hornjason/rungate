/**
 * #4360: a static check for a regular expression that can backtrack super-linearly,
 * the class CodeQL's `js/polynomial-redos` (security-review.yml, ADR-032) reports only
 * after the push. No dependency: a small parser of the JavaScript regex grammar and
 * four rules over the tree.
 *
 *   R1 nested   an unbounded repeat of a body that can be split two ways: an inner
 *               unbounded repeat at one end of the body whose class overlaps the other
 *               end (`(a+)+`, `(\s*,\s*)*`), a nullable body with one (`(a*)*`), or two
 *               alternatives that can match the same text (`(a|a)*`).
 *   R2 adjacent two unbounded repeats with only nullable items between and overlapping
 *               classes (`\s*\s*`, `\w+\d*`, `\s*,?\s*`), when something required follows.
 *   R3 leading  an unbounded repeat at the very start of an unanchored pattern, with
 *               something required after it: the engine retries it from every start
 *               position, so a long input that fails at the end costs n² (`\s+$`,
 *               `\s*,\s*x`, `(?:…)*` before a literal). `^`, `\b` and a lookbehind
 *               at the start count as anchored.
 *
 * A class the check cannot compare (`\p{…}`, a backreference, a flag it does not model) is
 * never passed silently: a finding only an unknown overlap supports comes back as
 * `unchecked`, a pattern that does not parse is `unchecked`, and neither is a failure.
 * Both are printed. A line may carry `regex-backtracking-ok: <reason>` to waive its findings.
 *
 * This file has no relative imports, so a mutant copy of it loads from a temp directory.
 */

export type Verdict = "vulnerable" | "ok" | "unchecked";
export interface Reading {
  verdict: Verdict;
  /** Why: the rule that fired, or why it could not be read. */
  reason: string;
}

// ---- character sets -------------------------------------------------------

type Range = [number, number];
interface CharSet {
  ranges: Range[]; // positive, sorted, merged, over [0, MAX]
  opaque: boolean; // contains something not modelled (\p{..}): overlap is unknown
}
const MAX = 0x10ffff;

function norm(rs: Range[]): Range[] {
  const s = rs.filter(r => r[0] <= r[1]).sort((a, b) => a[0] - b[0]);
  const out: Range[] = [];
  for (const r of s) {
    const l = out[out.length - 1];
    if (l && r[0] <= l[1] + 1) l[1] = Math.max(l[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}
function complement(rs: Range[]): Range[] {
  const out: Range[] = [];
  let at = 0;
  for (const [lo, hi] of norm(rs)) {
    if (lo > at) out.push([at, lo - 1]);
    at = hi + 1;
  }
  if (at <= MAX) out.push([at, MAX]);
  return out;
}
const one = (c: number): Range[] => [[c, c]];
const SPACE: Range[] = norm([[9, 13], [32, 32], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]]);
const DIGIT: Range[] = [[48, 57]];
const WORD: Range[] = [[48, 57], [65, 90], [95, 95], [97, 122]];
const LINE: Range[] = [[10, 10], [13, 13], [0x2028, 0x2029]];

function overlap(a: CharSet, b: CharSet): "yes" | "no" | "unknown" {
  let i = 0;
  let j = 0;
  while (i < a.ranges.length && j < b.ranges.length) {
    const [alo, ahi] = a.ranges[i]!;
    const [blo, bhi] = b.ranges[j]!;
    if (Math.max(alo, blo) <= Math.min(ahi, bhi)) return "yes";
    if (ahi < bhi) i++;
    else j++;
  }
  return a.opaque || b.opaque ? "unknown" : "no";
}
const union = (sets: CharSet[]): CharSet => ({ ranges: norm(sets.flatMap(s => s.ranges)), opaque: sets.some(s => s.opaque) });

// ---- syntax tree ----------------------------------------------------------

type Node =
  | { t: "set"; set: CharSet }
  | { t: "seq"; items: Node[] }
  | { t: "alt"; alts: Node[] }
  | { t: "group"; body: Node } // capturing or not
  | { t: "look"; behind: boolean; negative: boolean; body: Node }
  | { t: "assert"; kind: "^" | "$" | "b" }
  | { t: "quant"; item: Node; min: number; max: number }
  | { t: "backref" };

class Unparsed extends Error {}

function parse(src: string, flags: string): Node {
  const unicode = flags.includes("u") || flags.includes("v");
  const icase = flags.includes("i");
  let p = 0;
  const peek = () => src[p];
  const eat = (c: string) => (src[p] === c ? (p++, true) : false);

  function setOf(rs: Range[], opaque = false): Node {
    let r = rs;
    if (icase) {
      // Cover the other case of every ASCII letter in the set, enough for these overlap tests.
      const extra: Range[] = [];
      for (const [lo, hi] of rs) {
        for (let c = Math.max(lo, 65); c <= Math.min(hi, 122); c++) {
          if (c >= 65 && c <= 90) extra.push([c + 32, c + 32]);
          else if (c >= 97) extra.push([c - 32, c - 32]);
        }
      }
      r = [...rs, ...extra];
    }
    return { t: "set", set: { ranges: norm(r), opaque } };
  }

  function escapeClass(c: string): { rs: Range[]; opaque?: boolean } | undefined {
    if (c === "d") return { rs: DIGIT };
    if (c === "D") return { rs: complement(DIGIT) };
    if (c === "s") return { rs: SPACE };
    if (c === "S") return { rs: complement(SPACE) };
    if (c === "w") return { rs: WORD };
    if (c === "W") return { rs: complement(WORD) };
    return undefined;
  }

  /** The code point an escape (after the backslash) stands for, inside or outside a class. */
  function escapeChar(inClass: boolean): number {
    const c = src[p++];
    if (c === undefined) throw new Unparsed("a trailing backslash");
    switch (c) {
      case "n": return 10;
      case "r": return 13;
      case "t": return 9;
      case "v": return 11;
      case "f": return 12;
      case "0": return 0;
      case "b": if (inClass) return 8; break;
      case "x": {
        const h = src.slice(p, p + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(h)) throw new Unparsed("a malformed \\x escape");
        p += 2;
        return parseInt(h, 16);
      }
      case "u": {
        if (src[p] === "{" && unicode) {
          const end = src.indexOf("}", p);
          const h = end < 0 ? "" : src.slice(p + 1, end);
          if (!/^[0-9a-fA-F]{1,6}$/.test(h)) throw new Unparsed("a malformed \\u{} escape");
          p = end + 1;
          return parseInt(h, 16);
        }
        const h = src.slice(p, p + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(h)) throw new Unparsed("a malformed \\u escape");
        p += 4;
        return parseInt(h, 16);
      }
      case "c": {
        const l = src[p++];
        if (!l || !/[A-Za-z]/.test(l)) throw new Unparsed("a malformed \\c escape");
        return l.charCodeAt(0) % 32;
      }
      default:
    }
    return c.codePointAt(0)!;
  }

  function parseClass(): Node {
    // after "["
    const negate = eat("^");
    const rs: Range[] = [];
    let opaque = false;
    for (;;) {
      const c = src[p];
      if (c === undefined) throw new Unparsed("an unterminated character class");
      if (c === "]") {
        p++;
        break;
      }
      let lo: number | undefined;
      if (c === "\\") {
        p++;
        const e = src[p];
        const cls = e === undefined ? undefined : escapeClass(e);
        if (cls) {
          p++;
          rs.push(...cls.rs);
          continue;
        }
        if ((e === "p" || e === "P") && unicode) {
          const end = src.indexOf("}", p);
          if (src[p + 1] !== "{" || end < 0) throw new Unparsed("a malformed \\p escape");
          p = end + 1;
          opaque = true;
          continue;
        }
        lo = escapeChar(true);
      } else {
        lo = src.codePointAt(p)!;
        p += lo > 0xffff ? 2 : 1;
      }
      // a range?
      if (src[p] === "-" && src[p + 1] !== "]" && src[p + 1] !== undefined) {
        const save = p;
        p++;
        let hi: number;
        if (src[p] === "\\") {
          p++;
          if (src[p] !== undefined && escapeClass(src[p]!)) {
            // `a-\d`: the dash is literal
            p = save;
            rs.push([lo, lo]);
            continue;
          }
          hi = escapeChar(true);
        } else {
          hi = src.codePointAt(p)!;
          p += hi > 0xffff ? 2 : 1;
        }
        if (hi < lo) throw new Unparsed("a class range out of order");
        rs.push([lo, hi]);
      } else rs.push([lo, lo]);
    }
    const positive = norm(rs);
    if (opaque) return { t: "set", set: { ranges: negate ? [] : positive, opaque: true } };
    const n = setOf(positive);
    if (n.t === "set" && negate) n.set.ranges = complement(n.set.ranges);
    return n;
  }

  function parseAtom(): Node | undefined {
    const c = peek();
    if (c === undefined || c === "|" || c === ")") return undefined;
    p++;
    if (c === "(") {
      let kind: "group" | "ahead" | "nahead" | "behind" | "nbehind" = "group";
      if (src[p] === "?") {
        const n = src[p + 1];
        if (n === ":") {
          p += 2;
        } else if (n === "=") {
          kind = "ahead";
          p += 2;
        } else if (n === "!") {
          kind = "nahead";
          p += 2;
        } else if (n === "<" && src[p + 2] === "=") {
          kind = "behind";
          p += 3;
        } else if (n === "<" && src[p + 2] === "!") {
          kind = "nbehind";
          p += 3;
        } else if (n === "<") {
          const end = src.indexOf(">", p);
          if (end < 0) throw new Unparsed("a malformed group name");
          p = end + 1;
        } else throw new Unparsed("a group modifier it does not read");
      }
      const body = parseAlt();
      if (!eat(")")) throw new Unparsed("an unterminated group");
      if (kind === "group") return { t: "group", body };
      return { t: "look", behind: kind === "behind" || kind === "nbehind", negative: kind === "nahead" || kind === "nbehind", body };
    }
    if (c === "[") return parseClass();
    if (c === ".") return setOf(flags.includes("s") ? [[0, MAX]] : complement(LINE));
    if (c === "^") return { t: "assert", kind: "^" };
    if (c === "$") return { t: "assert", kind: "$" };
    if (c === "\\") {
      const e = src[p];
      if (e === undefined) throw new Unparsed("a trailing backslash");
      if (e === "b" || e === "B") {
        p++;
        return { t: "assert", kind: "b" };
      }
      const cls = escapeClass(e);
      if (cls) {
        p++;
        return setOf(cls.rs);
      }
      if ((e === "p" || e === "P") && unicode) {
        const end = src.indexOf("}", p);
        if (src[p + 1] !== "{" || end < 0) throw new Unparsed("a malformed \\p escape");
        p = end + 1;
        return { t: "set", set: { ranges: [], opaque: true } };
      }
      if (/[1-9]/.test(e) || (e === "k" && src[p + 1] === "<")) {
        if (e === "k") p = src.indexOf(">", p) + 1 || src.length;
        else while (/\d/.test(src[p] ?? "")) p++;
        return { t: "backref" };
      }
      return setOf(one(escapeChar(false)));
    }
    if (c === "*" || c === "+" || c === "?") throw new Unparsed("a quantifier with nothing to repeat");
    const cp = c.codePointAt(0)!;
    if (cp > 0xffff && unicode) p++;
    return setOf(one(cp));
  }

  function parseQuant(atom: Node): Node {
    const c = peek();
    let min: number;
    let max: number;
    if (c === "*") (min = 0), (max = Infinity), p++;
    else if (c === "+") (min = 1), (max = Infinity), p++;
    else if (c === "?") (min = 0), (max = 1), p++;
    else if (c === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(p));
      if (!m) return atom; // a literal brace
      min = Number(m[1]);
      max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]);
      p += m[0].length;
    } else return atom;
    if (atom.t === "assert" || (atom.t === "look" && atom.behind)) throw new Unparsed("a quantified assertion");
    eat("?"); // lazy: the same language
    return { t: "quant", item: atom, min, max };
  }

  function parseSeq(): Node {
    const items: Node[] = [];
    for (;;) {
      const a = parseAtom();
      if (!a) break;
      items.push(parseQuant(a));
    }
    return { t: "seq", items };
  }
  function parseAlt(): Node {
    const alts = [parseSeq()];
    while (eat("|")) alts.push(parseSeq());
    return alts.length === 1 ? alts[0]! : { t: "alt", alts };
  }

  const tree = parseAlt();
  if (p < src.length) throw new Unparsed(`an unmatched "${src[p]}"`);
  return tree;
}

// ---- analysis -------------------------------------------------------------

const EMPTY: CharSet = { ranges: [], opaque: false };
const unbounded = (n: Node): n is Extract<Node, { t: "quant" }> => n.t === "quant" && n.max === Infinity;

/** Can the node match the empty string? */
function nullable(n: Node): boolean {
  switch (n.t) {
    case "set": return false;
    case "seq": return n.items.every(nullable);
    case "alt": return n.alts.some(nullable);
    case "group": return nullable(n.body);
    case "look": case "assert": return true;
    case "quant": return n.min === 0 || nullable(n.item);
    case "backref": return true;
  }
}
/** Does the node consume or assert something, so a match can fail after it? (A `$` can fail.) */
function required(n: Node): boolean {
  if (n.t === "assert") return n.kind === "$";
  if (n.t === "look") return false;
  return !nullable(n);
}

/** The characters the node's matches can begin / end with (nullable parts are looked through). */
function edgeSets(n: Node, end: boolean): CharSet[] {
  switch (n.t) {
    case "set": return [n.set];
    case "seq": {
      const out: CharSet[] = [];
      const items = end ? [...n.items].reverse() : n.items;
      for (const it of items) {
        out.push(...edgeSets(it, end));
        if (!nullable(it)) break;
      }
      return out;
    }
    case "alt": return n.alts.flatMap(a => edgeSets(a, end));
    case "group": return edgeSets(n.body, end);
    case "quant": return edgeSets(n.item, end);
    default: return [];
  }
}
/** The unbounded repeats that can sit at the start / end of the node's matches. */
function edgeQuants(n: Node, end: boolean): Extract<Node, { t: "quant" }>[] {
  switch (n.t) {
    case "seq": {
      const out: Extract<Node, { t: "quant" }>[] = [];
      const items = end ? [...n.items].reverse() : n.items;
      for (const it of items) {
        out.push(...edgeQuants(it, end));
        if (!nullable(it)) break;
      }
      return out;
    }
    case "alt": return n.alts.flatMap(a => edgeQuants(a, end));
    case "group": return edgeQuants(n.body, end);
    case "quant": return [...(unbounded(n) ? [n] : []), ...edgeQuants(n.item, end)];
    default: return [];
  }
}
function hasUnbounded(n: Node): boolean {
  switch (n.t) {
    case "seq": return n.items.some(hasUnbounded);
    case "alt": return n.alts.some(hasUnbounded);
    case "group": return hasUnbounded(n.body);
    case "quant": return hasUnbounded(n.item) || n.max === Infinity;
    default: return false;
  }
}
/** The set a node repeats, when it is a single class (through groups); otherwise its edge union. */
const quantSet = (q: Extract<Node, { t: "quant" }>): CharSet => union([...edgeSets(q.item, false), ...edgeSets(q.item, true)]);

interface Found {
  yes: string[];
  unknown: string[];
}

/** The strongest overlap in a list: yes beats unknown beats no. Empty is no. */
function worst(os: ("yes" | "no" | "unknown")[]): "yes" | "no" | "unknown" {
  return os.includes("yes") ? "yes" : os.includes("unknown") ? "unknown" : "no";
}

function ambiguousBranches(alts: Node[]): "yes" | "unknown" | "no" {
  // Two alternatives that begin with overlapping classes and are each a plain run of single
  // classes of the same length, pairwise overlapping: they can match the same text.
  let unknown = false;
  const plain = (n: Node): CharSet[] | undefined => {
    if (n.t === "set") return [n.set];
    if (n.t === "group") return plain(n.body);
    if (n.t === "seq") {
      const out: CharSet[] = [];
      for (const it of n.items) {
        const s = plain(it);
        if (!s) return undefined;
        out.push(...s);
      }
      return out;
    }
    return undefined;
  };
  for (let i = 0; i < alts.length; i++) {
    for (let j = i + 1; j < alts.length; j++) {
      const a = plain(alts[i]!);
      const b = plain(alts[j]!);
      if (a && b && a.length === b.length && a.length > 0) {
        const ov = a.map((s, k) => overlap(s, b[k]!));
        if (ov.every(o => o === "yes")) return "yes";
        if (ov.every(o => o !== "no")) unknown = true;
        continue;
      }
      // One side unbounded over a class that the other side can begin with.
      for (const [x, y] of [[alts[i]!, alts[j]!], [alts[j]!, alts[i]!]] as const) {
        for (const q of edgeQuants(x, false)) {
          for (const f of edgeSets(y, false)) {
            const o = overlap(quantSet(q), f);
            if (o === "yes" && edgeSets(x, false).some(s => overlap(s, f) === "yes")) return "yes";
            if (o === "unknown") unknown = true;
          }
        }
      }
    }
  }
  return unknown ? "unknown" : "no";
}

/** Does the node contain a start anchor on every path (so what follows it is not at an unanchored start)? */
function anchors(n: Node): boolean {
  switch (n.t) {
    case "assert": return n.kind === "^" || n.kind === "b";
    case "look": return n.behind;
    case "group": return anchors(n.body);
    case "seq": return n.items.some(anchors);
    case "alt": return n.alts.every(anchors);
    default: return false;
  }
}

/** `atStart`: the node begins where an unanchored match begins (nothing before it consumes or anchors). */
function walk(n: Node, tailRequired: boolean, f: Found, atStart = false): void {
  switch (n.t) {
    case "group": return walk(n.body, tailRequired, f, atStart);
    case "look": return walk(n.body, false, f, false);
    case "alt":
      n.alts.forEach(a => walk(a, tailRequired, f, atStart));
      return;
    case "seq": {
      const items = n.items;
      let start = atStart;
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        const after = tailRequired || items.slice(i + 1).some(required);
        walk(it, after, f, start);
        if (start && ((it.t === "assert" && (it.kind === "^" || it.kind === "b")) || (it.t === "look" && it.behind) || !nullable(it))) start = false;
        else if (start && anchors(it)) start = false;
      }
      // R2: two unbounded repeats with only nullable items between.
      for (let i = 0; i < items.length; i++) {
        const a = items[i]!;
        if (!unbounded(a)) continue;
        for (let j = i + 1; j < items.length; j++) {
          const b = items[j]!;
          if (unbounded(b) && (tailRequired || items.slice(j + 1).some(required))) {
            // what the first can end on against what the second can begin with
            const o = worst(edgeSets(a.item, true).map(x => worst(edgeSets(b.item, false).map(y => overlap(x, y)))));
            const at = `adjacent unbounded repeats (${describe(a)} then ${describe(b)}) over overlapping characters`;
            if (o === "yes") f.yes.push(at);
            else if (o === "unknown") f.unknown.push(at);
          }
          if (!nullable(b)) break;
        }
      }
      return;
    }
    case "quant": {
      // R3 is narrowed to what free text pumps: a class that holds whitespace (`\s`, `.`, a negated class),
      // or a repeated group. A run of digits or dots is not read as one (the issue's three alerts were all `\s`).
      if (unbounded(n) && atStart && tailRequired && (n.item.t === "group" || overlap(quantSet(n), { ranges: SPACE, opaque: false }) !== "no")) {
        f.yes.push(`an unbounded repeat at the start of an unanchored pattern (${describe(n)}) is retried from every start position, so a long input that fails after it costs n²`);
      }
      if (unbounded(n)) {
        const body = n.item;
        // R1a: a body that can be split two ways across iterations.
        const tailQs = edgeQuants(body, true);
        const heads = edgeSets(body, false);
        const tails = edgeSets(body, true);
        if (hasUnbounded(body) && nullable(body)) f.yes.push(`a nullable body with an unbounded repeat inside an unbounded repeat (${describe(n)})`);
        else
          for (const q of tailQs) {
            const qs = quantSet(q);
            for (const h of heads) {
              const o = overlap(qs, h);
              if (o === "yes") {
                f.yes.push(`nested unbounded repeats (${describe(n)}): an iteration can end and the next begin inside the same run`);
                break;
              }
              if (o === "unknown") f.unknown.push(`nested unbounded repeats (${describe(n)}) over a class the check cannot compare`);
            }
          }
        void tails;
        // R1b: alternatives that match the same text, repeated.
        const alts = body.t === "group" && body.body.t === "alt" ? body.body.alts : body.t === "alt" ? body.alts : undefined;
        if (alts) {
          const a = ambiguousBranches(alts);
          if (a === "yes") f.yes.push(`alternatives that can match the same text, repeated without bound (${describe(n)})`);
          else if (a === "unknown") f.unknown.push(`alternatives over a class the check cannot compare, repeated (${describe(n)})`);
        }
      }
      walk(n.item, tailRequired || n.max > 1, f, atStart);
      return;
    }
    default:
  }
}

function describe(n: Node): string {
  if (n.t === "quant") return `${n.max === Infinity ? (n.min === 0 ? "*" : n.min === 1 ? "+" : `{${n.min},}`) : `{${n.min},${n.max}}`} repeat`;
  return n.t;
}

/** Read one pattern. `flags` is the literal's flag string (or "" for `new RegExp(src)`). */
export function readRegex(source: string, flags = ""): Reading {
  let tree: Node;
  try {
    tree = parse(source, flags);
  } catch (e) {
    if (e instanceof Unparsed) return { verdict: "unchecked", reason: `does not parse: ${e.message}` };
    throw e;
  }
  if (flags.includes("m") && hasCaret(tree) && crossesLines(tree)) {
    const g: Found = { yes: [], unknown: [] };
    walk(dropCaret(tree), false, g, true);
    if (g.yes.length) return { verdict: "vulnerable", reason: [...new Set(g.yes)].join("; ") };
    return { verdict: "unchecked", reason: "uses ^ under the m flag, where it matches after every newline and is not a start anchor" };
  }
  const f: Found = { yes: [], unknown: [] };
  walk(tree, false, f, true);
  if (f.yes.length) return { verdict: "vulnerable", reason: [...new Set(f.yes)].join("; ") };
  if (f.unknown.length) return { verdict: "unchecked", reason: f.unknown[0]! };
  if (hasBackref(tree)) return { verdict: "unchecked", reason: "has a backreference, which the check does not model" };
  return { verdict: "ok", reason: "" };
}
/**
 * Can any unbounded repeat in the node (lookarounds included) match a line terminator? Under the `m`
 * flag a `^` matches after one, so a retry can start on a later line only if a repeat can reach it.
 * When none can, every attempt ends inside the line it began on and `^` costs the input once, not n².
 * An opaque set (not modelled) counts as crossing: the answer errs toward today's reading.
 */
function crossesLines(n: Node): boolean {
  const line: CharSet = { ranges: LINE, opaque: false };
  const holdsLine = (m: Node): boolean => {
    switch (m.t) {
      case "set": return overlap(m.set, line) !== "no";
      case "seq": return m.items.some(holdsLine);
      case "alt": return m.alts.some(holdsLine);
      case "group": case "look": return holdsLine(m.body);
      case "quant": return holdsLine(m.item);
      case "backref": return true; // it can repeat whatever a group matched
      default: return false;
    }
  };
  switch (n.t) {
    case "seq": return n.items.some(crossesLines);
    case "alt": return n.alts.some(crossesLines);
    case "group": case "look": return crossesLines(n.body);
    case "quant": return (n.max === Infinity && holdsLine(n.item)) || crossesLines(n.item);
    default: return false;
  }
}
function dropCaret(n: Node): Node {
  switch (n.t) {
    case "assert": return n.kind === "^" ? { t: "seq", items: [] } : n;
    case "seq": return { t: "seq", items: n.items.map(dropCaret) };
    case "alt": return { t: "alt", alts: n.alts.map(dropCaret) };
    case "group": return { t: "group", body: dropCaret(n.body) };
    case "look": return { ...n, body: dropCaret(n.body) };
    case "quant": return { ...n, item: dropCaret(n.item) };
    default: return n;
  }
}
function hasCaret(n: Node): boolean {
  switch (n.t) {
    case "assert": return n.kind === "^";
    case "seq": return n.items.some(hasCaret);
    case "alt": return n.alts.some(hasCaret);
    case "group": case "look": return hasCaret(n.body);
    case "quant": return hasCaret(n.item);
    default: return false;
  }
}
function hasBackref(n: Node): boolean {
  switch (n.t) {
    case "backref": return true;
    case "seq": return n.items.some(hasBackref);
    case "alt": return n.alts.some(hasBackref);
    case "group": case "look": return hasBackref(n.body);
    case "quant": return hasBackref(n.item);
    default: return false;
  }
}

// ---- finding the patterns in a source file --------------------------------

export interface Pattern {
  line: number; // 1-based, where the literal starts
  source: string | undefined; // undefined: built from an expression, so unreadable
  flags: string;
  text: string; // the pattern as written, for the report
}

const REGEX_PRECEDERS = new Set(["return", "typeof", "case", "do", "else", "in", "of", "instanceof", "new", "delete", "void", "throw", "yield", "await"]);

/** Every regex literal and `new RegExp(<literal>)` in a TypeScript / JavaScript text. */
export function findPatterns(text: string): Pattern[] {
  const out: Pattern[] = [];
  let i = 0;
  let line = 1;
  let prev: { kind: "word" | "punct" | "none"; value: string } = { kind: "none", value: "" };
  const templateStack: number[] = []; // brace depth at each open `${`
  let depth = 0;
  const n = text.length;

  const skipString = (q: string): string => {
    const start = i;
    i++;
    while (i < n && text[i] !== q) {
      if (text[i] === "\n") break; // a quoted string never spans a line; an apostrophe in JSX text must not hide the lines after it
      if (text[i] === "\\") i++;
      if (text[i] === "\n") line++;
      i++;
    }
    if (text[i] === q) i++;
    return text.slice(start, i);
  };
  const template = (): void => {
    // at the character after a backtick or after the `}` that closes a `${`
    while (i < n) {
      const c = text[i]!;
      if (c === "\\") {
        if (text[i + 1] === "\n") line++;
        i += 2;
        continue;
      }
      if (c === "\n") line++;
      if (c === "`") {
        i++;
        return;
      }
      if (c === "$" && text[i + 1] === "{") {
        i += 2;
        templateStack.push(depth);
        depth++;
        return;
      }
      i++;
    }
  };

  while (i < n) {
    const c = text[i]!;
    if (c === "\n") {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      for (; i < stop; i++) if (text[i] === "\n") line++;
      continue;
    }
    if (c === '"' || c === "'") {
      skipString(c);
      prev = { kind: "word", value: "str" };
      continue;
    }
    if (c === "`") {
      i++;
      template();
      prev = { kind: "word", value: "tpl" };
      continue;
    }
    if (c === "{") {
      depth++;
      i++;
      prev = { kind: "punct", value: "{" };
      continue;
    }
    if (c === "}") {
      i++;
      if (templateStack.length && templateStack[templateStack.length - 1] === depth - 1) {
        templateStack.pop();
        depth--;
        template();
        prev = { kind: "word", value: "tpl" };
      } else {
        depth--;
        prev = { kind: "punct", value: "}" };
      }
      continue;
    }
    if (/[A-Za-z_$0-9]/.test(c)) {
      const start = i;
      while (i < n && /[\w$]/.test(text[i]!)) i++;
      const word = text.slice(start, i);
      if (word === "RegExp" && /new\s+$/.test(text.slice(Math.max(0, start - 8), start))) {
        const m = /^\s*\(\s*/.exec(text.slice(i));
        if (m) {
          const at = i + m[0].length;
          const startLine = line + (text.slice(i, at).match(/\n/g)?.length ?? 0);
          let arg = readStringArg(text, at);
          // `new RegExp("^x" + "(a+)+$")`: only the first literal was read, so the rest of the pattern is
          // unknown. Anything but `,` or `)` after the argument makes the whole call unreadable.
          if (arg && !/^\s*[,)]/.test(text.slice(arg.end))) arg = { value: undefined, raw: text.slice(at, arg.end) + " + …", end: arg.end };
          const flags = arg ? /^\s*,\s*(["'`])([a-z]*)\1/.exec(text.slice(arg.end))?.[2] ?? "" : "";
          out.push({ line: startLine, source: arg?.value, flags, text: arg?.raw ?? text.slice(at, at + 40).split("\n")[0]! });
        }
      }
      prev = { kind: "word", value: word };
      continue;
    }
    if (c === "/") {
      const regexOk =
        prev.kind === "none" ||
        (prev.kind === "punct" && ![")", "]", "}"].includes(prev.value)) ||
        (prev.kind === "punct" && prev.value === "}") ||
        (prev.kind === "word" && REGEX_PRECEDERS.has(prev.value));
      if (regexOk) {
        let j = i + 1;
        let inClass = false;
        let ok = false;
        while (j < n && text[j] !== "\n") {
          const d = text[j]!;
          if (d === "\\") j++;
          else if (d === "[") inClass = true;
          else if (d === "]") inClass = false;
          else if (d === "/" && !inClass) {
            ok = true;
            break;
          }
          j++;
        }
        if (ok) {
          const body = text.slice(i + 1, j);
          let k = j + 1;
          while (k < n && /[a-z]/.test(text[k]!)) k++;
          out.push({ line, source: body, flags: text.slice(j + 1, k), text: `/${body}/${text.slice(j + 1, k)}` });
          i = k;
          prev = { kind: "word", value: "re" };
          continue;
        }
      }
    }
    i++;
    prev = { kind: "punct", value: c };
  }
  return out;
}

/** A string or template literal at `at`, unescaped; `value` is undefined when it holds `${…}`. */
function readStringArg(text: string, at: number): { value: string | undefined; raw: string; end: number } | undefined {
  const q = text[at];
  if (q !== '"' && q !== "'" && q !== "`") {
    // String.raw`...`
    const m = /^String\.raw`/.exec(text.slice(at));
    if (!m) return undefined;
    const end = text.indexOf("`", at + m[0].length);
    if (end < 0) return undefined;
    const body = text.slice(at + m[0].length, end);
    return { value: body.includes("${") ? undefined : body, raw: text.slice(at, end + 1), end: end + 1 };
  }
  let j = at + 1;
  while (j < text.length && text[j] !== q) {
    if (text[j] === "\\") j++;
    j++;
  }
  if (j >= text.length) return undefined;
  const body = text.slice(at + 1, j);
  const raw = text.slice(at, j + 1);
  if (q === "`" && body.includes("${")) return { value: undefined, raw, end: j + 1 };
  return { value: unescape(body), raw, end: j + 1 };
}
function unescape(s: string): string {
  return s.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|u\{[0-9a-fA-F]+\}|[\s\S])/g, (_m, e: string) => {
    if (e[0] === "x" && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e[0] === "u" && e.length === 5) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e[0] === "u" && e[1] === "{") return String.fromCodePoint(parseInt(e.slice(2, -1), 16));
    const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", v: "\v", f: "\f", b: "\b" };
    return map[e] ?? e;
  });
}

// ---- the report -----------------------------------------------------------

export interface Report {
  file: string;
  line: number;
  pattern: string;
  verdict: "vulnerable" | "unchecked";
  reason: string;
}
export const WAIVER = "regex-backtracking-ok:";

/**
 * The reports for one file's text, limited to the patterns whose first line is in `added`
 * (a set of 1-based line numbers; undefined reads them all). A line carrying the waiver
 * comment is skipped.
 */
export function checkFile(file: string, text: string, added?: ReadonlySet<number>): Report[] {
  const lines = text.split("\n");
  const out: Report[] = [];
  for (const pt of findPatterns(text)) {
    if (added && !added.has(pt.line)) continue;
    if ((lines[pt.line - 1] ?? "").includes(WAIVER)) continue;
    if (pt.source === undefined) {
      out.push({ file, line: pt.line, pattern: pt.text, verdict: "unchecked", reason: "built from an expression, so its text is not known here" });
      continue;
    }
    const r = readRegex(pt.source, pt.flags);
    if (r.verdict !== "ok") out.push({ file, line: pt.line, pattern: pt.text, verdict: r.verdict, reason: r.reason });
  }
  return out;
}

export const reportLine = (r: Report): string =>
  `${r.verdict === "vulnerable" ? "BACKTRACKS" : "unchecked"} ${r.file}:${r.line}: ${r.pattern.length > 100 ? `${r.pattern.slice(0, 97)}...` : r.pattern} — ${r.reason}`;
