#!/usr/bin/env bun
/**
 * Detect SC drift: SCs referencing nonexistent files or missing keywords.
 *
 * Reports three categories:
 * - DRIFT: SC references a file that doesn't exist
 * - STALE: SC expects a keyword in an existing file, but keyword is missing
 * - UNMEASURED: a `contains [...]` clause is bound to a file this reader does
 *   not read, so its keywords were checked nowhere (#2969)
 *
 * A glob is matched against the tree (#3032): no match is DRIFT naming the
 * glob, each match this reader reads is checked for the clause's keywords, and
 * the matches it does not read are reported UNMEASURED, named.
 *
 * Usage:
 *   bun scripts/detect-sc-drift.ts           # Run against project root
 *   import { detectDrift } from "./detect-sc-drift"  # Programmatic use
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "fs";
import { collectSpecFiles } from "../lib/spec-files";
import { SC_ID_SOURCE } from "../lib/sc-ids";
import { join } from "path";

export interface DriftResult {
  drifted: Map<string, DriftDetail[]>;  // SCs referencing nonexistent files
  stale: Map<string, StaleDetail[]>;    // SCs with missing keywords
  unmeasured: Map<string, UnmeasuredDetail[]>;
  retired: Map<string, RetiredDetail[]>; // Unticked SCs naming a path a ticked SC retired (#4306); not drift
  checked: number;                       // Total SCs checked
}

/** An unticked criterion that names a file a ticked criterion says is gone (#4306). */
export interface RetiredDetail {
  scId: string;
  statement: string;
  path: string;  // The absent file
  by: string;    // The ticked criterion that says the file does not exist
}

/** One RETIRED line of the report, the form the CLI prints. */
export function retiredLine(specFile: string, d: RetiredDetail): string {
  return `  ${d.scId} in ${specFile}: names ${d.path}, which ${d.by} says does not exist and is gone`;
}

/** A clause whose keywords were checked nowhere, because its file is not one this reader reads (#2969). */
export interface UnmeasuredDetail {
  scId: string;
  statement: string;
  path: string;        // The file the clause is bound to, as written; for a glob, the glob (#3032)
  matched?: string[];  // For a glob: every file it matches that this reader does not read (#3032)
  keywords: string[];  // What it should contain, checked nowhere
  why: string;         // Why this reader does not read it
}

/** How many unread matches an UNMEASURED line names before it counts the rest; the detail keeps all (#3032). */
const NAMED_MATCHES = 5;

/** One UNMEASURED line of the report, the form the CLI prints (#2969, #3032). */
export function unmeasuredLine(specFile: string, d: UnmeasuredDetail): string {
  const head = `  ${d.scId} in ${specFile}: contains [${d.keywords.join(", ")}]`;
  if (!d.matched) return `${head} was checked nowhere — ${d.path} is not read: ${d.why}`;
  const named = d.matched.slice(0, NAMED_MATCHES).join(", ");
  const rest = d.matched.length > NAMED_MATCHES ? ` and ${d.matched.length - NAMED_MATCHES} more` : "";
  return `${head} was not checked in ${named}${rest}, matched by ${d.path}: ${d.why}`;
}

export interface DriftDetail {
  scId: string;
  statement: string;
  path: string;   // The file path that doesn't exist; for a glob, the glob no file matches (#3032)
  glob?: true;    // The path is a glob that matched nothing (#3032)
  present?: true; // The criterion says the path does not exist, and it does (CRC-M20)
}

export interface StaleDetail {
  scId: string;
  statement: string;
  path: string;     // The file that exists
  keyword: string;  // The keyword that's missing
  glob?: string;    // The glob that matched this file, when a glob named it (#3032)
}

/** One DRIFTED line of the report, the form the CLI prints. */
export function driftLine(specFile: string, d: DriftDetail): string {
  if (d.present) return `  ${d.scId} in ${specFile}: says ${d.path} does not exist but the file is there`;
  return `  ${d.scId} in ${specFile}: references ${d.path} but ${d.glob ? "no file matches it" : "file does not exist"}`;
}

/**
 * The paths a criterion says do not exist (CRC-M20): a run of backticked paths
 * joined by commas or `and`, then `do not exist` / `does not exist`. Such a
 * path is the opposite check: absent is the pass, present is the drift. The
 * detector read every listed path as one the criterion needs, so a criterion
 * that retires files could never be ticked while they were gone.
 */
export function absentPaths(statement: string): Set<string> {
  const out = new Set<string>();
  // One left-to-right character walk, no repeated-whitespace patterns
  // (CodeQL: polynomial regular expression).
  const s = statement;
  const ws = (p: number): number => {
    while (p < s.length && /\s/.test(s[p]!)) p++;
    return p;
  };
  const word = (p: number, w: string): boolean =>
    s.startsWith(w, p) && (p + w.length >= s.length || !/\w/.test(s[p + w.length]!));
  /** The end of a `, ` / `, and ` / ` and ` separator at p, or -1. */
  const separator = (p: number): number => {
    const q = ws(p);
    if (s[q] === ",") {
      const r = ws(q + 1);
      if (word(r, "and") && ws(r + 3) > r + 3) return ws(r + 3);
      return r;
    }
    if (q > p && word(q, "and") && ws(q + 3) > q + 3) return ws(q + 3);
    return -1;
  };
  let i = s.indexOf("`");
  while (i >= 0 && i < s.length) {
    const run: string[] = [];
    let at = i;
    let end = i;
    for (;;) {
      if (s[at] !== "`") break;
      const close = s.indexOf("`", at + 1);
      if (close < at + 2) break;
      run.push(s.slice(at + 1, close));
      end = close + 1;
      const next = separator(end);
      if (next < 0) break;
      at = next;
    }
    const v = ws(end);
    if (run.length > 0 && v > end && (word(v, "do") || word(v, "does"))) {
      const after = ws(v + (word(v, "do") ? 2 : 4));
      if (after > v + (word(v, "do") ? 2 : 4) && word(after, "not")) {
        const e2 = ws(after + 3);
        if (e2 > after + 3 && word(e2, "exist")) for (const p of run) out.add(p);
      }
    }
    i = s.indexOf("`", Math.max(end, i + 1));
  }
  return out;
}

/**
 * The paths the TICKED criteria in one spec's text say do not exist, each
 * mapped to the criterion that says so (#4306). A tick means that
 * criterion's proving test passed, so the file is held absent; no sentence of
 * any other criterion is read to decide anything, which is the whole design:
 * three review rounds on a reading of `[...]` spans and condition words each
 * found the next gap. First criterion to retire a path wins.
 */
export function retiredPathsOf(content: string): Map<string, string> {
  const out = new Map<string, string>();
  const pattern = new RegExp(`^- \\[x\\] (${SC_ID_SOURCE}):\\s*(.+)$`, "gm");
  let m;
  while ((m = pattern.exec(content)) !== null) {
    const statement = m[2]!.trim();
    const absent = absentPaths(statement);
    for (const p of extractFilePaths(statement)) if (absent.has(p) && !out.has(p)) out.set(p, m[1]!);
  }
  return out;
}

/** One STALE line of the report, the form the CLI prints. */
export function staleLine(specFile: string, d: StaleDetail): string {
  const path = d.glob ? `${d.path} (matched by ${d.glob})` : d.path;
  return `  ${d.scId} in ${specFile}: expects ${path} to contain [${d.keyword}] but it doesn't`;
}

/** The directories a criterion's file path must pass through to be read: the one list (#2897). */
const LISTED_DIRS: ReadonlySet<string> = new Set(["lib", "scripts", "test", "gates", "workflows", "hooks"]);

/** The extensions a path is read with: the one list (#2897). */
const READ_EXTENSION_NAMES = ["ts", "js", "md", "json"] as const;
const READ_EXTENSION_SOURCE = `\\.(?:${READ_EXTENSION_NAMES.join("|")})`;

/** The extensions a read path ends in, with nothing after them: `lib/parser.tsx` is not `lib/parser.ts` (#2897). */
const READ_EXTENSIONS = new RegExp(`${READ_EXTENSION_SOURCE}$`);

/**
 * Emphasis around a path that ends in a read extension: `**lib/a.ts**`,
 * `*lib/a.ts*`, `__lib/a.md__`, `_lib/a.ts_` (review round 2 of #2968). Its
 * markers are not a wildcard and not part of the file name. A glob has no
 * matching marker after a whole file name, so `src/` + `**` + `/x.ts` is not
 * emphasis. A glob inside emphasis (`_lib/` + `*.ts_`) is unwrapped the same way, so
 * its markers never reach the pattern (review round 1 of #3037). The marked
 * text never starts with a wildcard, so a star of `**` or `***` is a marker,
 * never the first character of a pattern (review round 2 of #3037).
 */
const EMPHASIS = new RegExp(String.raw`(\*\*|\*|__|_)([\p{L}\p{M}\p{N}_.@~/+-][\p{L}\p{M}\p{N}_.@~/+*-]*?${READ_EXTENSION_SOURCE})\1`, "gu");

/**
 * A star after a read extension, with any sentence end between: it closes
 * emphasis opened in an earlier word (`*see lib/a.ts*`), so it is never part
 * of a path or a pattern; `lib/` + `*.ts*` is the glob `lib/` + `*.ts` (review
 * round 2 of #3037).
 */
const CLOSING_STAR = new RegExp(`(?<=${READ_EXTENSION_SOURCE})\\.*\\*+$`);

/** What one token of criterion prose is, read as a path (#2897). */
export type PathToken =
  | { kind: "listed"; path: string }
  | { kind: "glob"; text: string; pattern: string }
  | { kind: "unread-file" | "alias" | "absolute"; text: string; why: string }
  | { kind: "none" };

const LISTED_DIR_NAMES = [...LISTED_DIRS].map(d => `${d}/`).join(", ");

/** Why a file is not read, one reason per rule, as the UNMEASURED report prints it (#2969). */
const WHY_UNREAD = {
  globMatches: `files this reader does not read (it reads ${READ_EXTENSION_NAMES.map(e => `.${e}`).join(", ")} under ${LISTED_DIR_NAMES})`,
  alias: "an alias this reader cannot resolve",
  outside: "a path through .. leaves the project",
  absolute: "an absolute path outside the project",
  root: `a root file, in no listed directory (${LISTED_DIR_NAMES})`,
  unlisted: `in no listed directory (${LISTED_DIR_NAMES})`,
  extension: `an extension drift detection does not read (${READ_EXTENSION_NAMES.map(e => `.${e}`).join(", ")})`,
} as const;

/** A run of path characters: letters and digits in any script, since a file name is not only ASCII. */
const PATH_RUN = /[\p{L}\p{M}\p{N}_.@~/+-]+/gu;

/** A span of path characters and wildcards: one path, or one glob (review of #2968). */
const PATH_OR_GLOB_SPAN = /[\p{L}\p{M}\p{N}_.@~/+*-]+/gu;

/**
 * A span that is a glob, a pattern rather than a file, in one of three shapes:
 * - a wildcard with a path character on both sides (`lib/*.ts`, `src/` + `*` + `/x.ts`);
 * - a leading wildcard before a path with a directory and no other wildcard
 *   (`**` + `/lib/x.ts`, `*` + `/lib/x.ts`, `*lib/gone.ts`), so `**Fix/Bar**`, a
 *   marker at each end, is emphasis and not a glob;
 * - a trailing wildcard directory (`lib/*`, `lib/**`), never a closing marker
 *   after a word (`reader**`);
 * - one trailing wildcard ending a file name in a path (`lib/x.` + `*`,
 *   `lib/sc-` + `*`) (review round 1 of #3037). A star after a read extension
 *   never gets here: it closes emphasis, and `CLOSING_STAR` removes it first.
 * A glob is matched against the tree (#3032), so reading the leading shape as
 * one no longer drops the existence check review round 1 of #3021 found.
 */
const GLOB = /[\p{L}\p{M}\p{N}_.@~/+-]\*+[\p{L}\p{M}\p{N}_.@~/+-]|^\*+[^*]*\/[^*]*$|\/\*+$/u;
const GLOB_NAME_END = /^[^*][^*]*\/[^*]*[^*/]\*$/u;

function isGlob(span: string): boolean {
  return GLOB.test(span) || GLOB_NAME_END.test(span);
}

/**
 * One token of criterion prose, read as paths, by the rules tabled in
 * `test/sc-drift.test.ts` (#2897). Both readers below call it, so they cannot
 * disagree about what a path is.
 *
 * - Each run of path characters that reads as a path is one, in order (#2908:
 *   `` `lib/a.ts`/`lib/b.ts` `` names both files, and `SUCCESS.md—lib/x.ts`
 *   names `lib/x.ts`). Quotes, backticks, emphasis, brackets and punctuation
 *   are not path characters, so they are never part of one; nor is a prefix
 *   (`key:lib/x.ts`). What follows a run (`lib/x.ts:10-20`, `lib/x.ts#L42`,
 *   `lib/x.ts's`) does not stop it naming the file. The extension ends where
 *   the run ends, so `lib/parser.tsx` is not `lib/parser.ts`.
 * - A glob is no file: its span, the path characters and wildcards around a
 *   wildcard in one of `GLOB`'s shapes (`lib/*.ts`, a wildcard between two
 *   directories, a leading wildcard directory, `lib/*`), is one pattern,
 *   which `detectDrift` matches against the tree (#3032). Only that span: a
 *   listed path glued to it in the same token, as in
 *   `lib/a.ts—src/` + `*` + `/x.ts`, is still read (review of #2968).
 *   Emphasis around a path is removed first, so `**lib/a.ts**` glued to
 *   `/lib/b.ts` names both files, and `_lib/a.ts_` names one (round 2).
 */
export function classifyPathRuns(raw: string): PathToken[] {
  const out: PathToken[] = [];
  for (const match of raw.replace(EMPHASIS, " $2 ").matchAll(PATH_OR_GLOB_SPAN)) {
    const span = match[0].replace(CLOSING_STAR, "");
    if (isGlob(span)) {
      out.push(globToken(span.replace(/\.+$/, "")));  // a sentence end is not part of the pattern
      continue;
    }
    for (const run of span.matchAll(PATH_RUN)) {
      const token = pathRun(run[0].replace(/\.+$/, ""));
      if (token.kind !== "none") out.push(token);
    }
  }
  return out;
}

/**
 * One run of path characters, read as a path.
 *
 * - An alias (`@/`, `~/`), a path through `..`, and an absolute path
 *   outside the project are not paths in this tree. A root-relative
 *   `/lib/x.ts` is `lib/x.ts`, because its first segment is a listed
 *   directory; a URL reads as an absolute path from its `//`.
 * - A path with a directory is read whole, from its start, when a directory
 *   before its file is on the list and it ends in a read extension. A scoped
 *   segment inside it (`node_modules/@scope/…`) is part of it. Any other path
 *   with a directory, extension or not, is a file this reader does not read.
 * - A bare name with a read extension (`SUCCESS.md`) is a file at the root
 *   this reader does not read, as #2884 read it. Any other bare word is not a
 *   path.
 *
 * A path that is not read carries its text as written and why it is not read
 * (#2969), so a clause bound to it can be reported rather than dropped.
 */
function pathRun(text: string): PathToken {
  const unread = (kind: "unread-file" | "alias" | "absolute", why: string): PathToken => ({ kind, text, why });
  const path = underRoot(text);
  if (typeof path !== "string") return unread(path.kind, path.why);
  if (!path.includes("/")) return READ_EXTENSIONS.test(path) ? unread("unread-file", WHY_UNREAD.root) : { kind: "none" };
  const listedDir = path.split("/").slice(0, -1).some(d => LISTED_DIRS.has(d));
  if (READ_EXTENSIONS.test(path) && listedDir) return { kind: "listed", path };
  return unread("unread-file", listedDir ? WHY_UNREAD.extension : WHY_UNREAD.unlisted);
}

/**
 * A path or glob as written, read under the project root, or why it is not in
 * this tree: an alias (`@/`, `~/`), a path through `..`, or an absolute path
 * outside the project. A root-relative `/lib/x.ts` is `lib/x.ts`, because its
 * first segment is a listed directory, and `/package.json` is the root file
 * `package.json` (review round 1 of #3021); a URL reads as an absolute path
 * from its `//`.
 */
function underRoot(text: string): string | { kind: "alias" | "absolute"; why: string } {
  if (/^[@~]/.test(text)) return { kind: "alias", why: WHY_UNREAD.alias };
  const path = text.replace(/^\.\//, "");
  if (path.split("/").includes("..")) return { kind: "absolute", why: WHY_UNREAD.outside };
  if (!path.startsWith("/")) return path;
  const tail = path.slice(1);
  if (LISTED_DIRS.has(tail.split("/")[0]) || (!tail.includes("/") && READ_EXTENSIONS.test(tail))) return tail;
  return { kind: "absolute", why: WHY_UNREAD.absolute };
}

/** A glob span as a token: the pattern it matches under the project root, or why it is not in this tree (#3032). */
function globToken(text: string): PathToken {
  const pattern = underRoot(text);
  return typeof pattern === "string" ? { kind: "glob", text, pattern } : { kind: pattern.kind, text, why: pattern.why };
}

/** Every token a criterion's prose holds, split on whitespace and on the punctuation that can sit between two paths (#2897). */
function statementTokens(statement: string): PathToken[] {
  return statement.split(/[\s,;()[\]=]+/).flatMap(raw => classifyPathRuns(raw));
}

/** The file paths a criterion names, for existence checking: every token the classifier reads as a listed path. */
export function extractFilePaths(statement: string): string[] {
  return statementTokens(statement).flatMap(t => (t.kind === "listed" ? [t.path] : []));
}

/**
 * The globs a criterion's prose names that are matched against the tree with
 * no clause bound to them (#3032): a glob that, its wildcards removed, reads
 * as a listed path, the rule a path is existence-checked by. So
 * `**` + `/lib/x.ts`, which main read as `lib/x.ts`, still drifts when nothing
 * matches it, and `prompts/` + `*.md`, like `prompts/a.md`, is not read.
 */
export function extractGlobs(statement: string): string[] {
  return statementTokens(statement).flatMap(t =>
    t.kind === "glob" && pathRun(t.pattern.replace(/\*+/g, "")).kind === "listed" ? [t.pattern] : [],
  );
}

/**
 * The keywords a `contains [a, b, c]` clause requires.
 *
 * It used to return the bracket contents as ONE string, so a multi-keyword SC
 * was checked for the literal text `"resolveSyncPaths, harnessRoot"` — comma
 * and space included — which no source file ever contains. Every such SC was
 * therefore reported stale no matter what the file held, and
 * `scripts/sync-sc-status.ts` refuses to flip a stale SC. A criterion the
 * conformity engine had just PASSED could not be marked done, and the reason
 * printed was "keyword missing from file", which is not what was wrong.
 *
 * A comma inside a keyword would split wrongly, so only split where the parts
 * look like separate terms: the registry's own syntax is comma-separated and
 * no matcher keyword in this repo contains one.
 */
export function extractKeywords(statement: string): string[] {
  // `not contains [...]` is an absence clause, and this detector only answers
  // "a file exists but lacks a term it should have". Reading it as a positive
  // requirement inverted the SC: SC-539 says ship.js must NOT contain
  // `git merge ${worktreeBranch}`, and the detector reported it stale FOR
  // being correct.
  const match = statement.match(/(?<!not )contains \[([^\]]+)\]/);
  if (!match) return [];
  return match[1]
    .split(",")
    .map(k => k.trim())
    .filter(Boolean);
}

/**
 * The file a `<path> contains [...]` clause names — the one its keywords must
 * be in (#2287). Null when the clause names no file directly before it.
 *
 * Every path in a statement is checked for EXISTENCE (drift), but only this
 * one carries the keywords. Checking them in every path made a criterion
 * whose prose mentions a second file read stale while the conformity matcher
 * passed it: SC-2772 names `workflows/ship.js` as what its subject is built
 * from, and `buildWorkflowLaunch` is not in ship.js.
 */
export function containsSubject(statement: string): string | null {
  return containsClauses(statement).find(c => c.path !== null)?.path ?? null;
}

/**
 * Every positive `contains [...]` clause in a statement, each with the file
 * named directly before it, or `null` when none is (review, #2291). SC-543
 * reads `lib/workflow-security.ts contains [...] and workflows/ship.js
 * contains [isSafeBranchName(shipBranch)]`: binding only the first clause
 * left ship.js checked for nothing.
 */
export function containsClauses(statement: string): Array<{ path: string | null; keywords: string[] }> {
  return clausesOf(statement).flatMap((c): Array<{ path: string | null; keywords: string[] }> =>
    c.binding.kind === "listed"
      ? [{ path: c.binding.path, keywords: c.keywords }]
      : c.binding.kind === "none"
        ? [{ path: null, keywords: c.keywords }]
        : [],
  );
}

/**
 * Every positive `contains [...]` clause bound to a file this reader does not
 * read, with that file as written and why it is not read (#2969). Its
 * keywords are checked nowhere rather than lent to other files (#2897), and
 * `detectDrift` reports each one UNMEASURED so that is said, not silent.
 */
export function unreadClauses(statement: string): Array<{ file: string; why: string; keywords: string[] }> {
  return clausesOf(statement).flatMap(c =>
    c.binding.kind === "listed" || c.binding.kind === "none" || c.binding.kind === "glob"
      ? []
      : [{ file: c.binding.text, why: c.binding.why, keywords: c.keywords }],
  );
}

/**
 * Every positive `contains [...]` clause bound to a glob, with the pattern
 * (#3032). `detectDrift` matches it against the tree: no match drifts, and
 * each match is checked or reported UNMEASURED. Its keywords are lent to no
 * other file (#2897).
 */
export function globClauses(statement: string): Array<{ pattern: string; keywords: string[] }> {
  return clausesOf(statement).flatMap(c => (c.binding.kind === "glob" ? [{ pattern: c.binding.pattern, keywords: c.keywords }] : []));
}

/** Every positive clause with the token it binds to: the one walker both readers above filter. */
function clausesOf(statement: string): Array<{ binding: PathToken; keywords: string[] }> {
  const out: Array<{ binding: PathToken; keywords: string[] }> = [];
  for (const m of statement.matchAll(/(?<!not )contains \[([^\]]+)\]/g)) {
    const head = statement.slice(0, m.index);
    // The token directly before the clause names its file (#2897's table).
    // A listed path binds it, punctuated or not; a word names no file, so the
    // keywords apply to every path, as before. Any other file is this
    // reader's to skip: its keywords are checked nowhere rather than lent to
    // other files (#2287, #2907 review), and it is reported UNMEASURED (#2969).
    //
    // #2908: a token holding no letter or digit (`—`, `,`) names nothing, so
    // the clause passes to the token before it; and of the runs in the token,
    // the one nearest the clause binds it.
    const tokens = head.trimEnd().split(/\s+/);
    while (tokens.length > 0 && !/[\p{L}\p{N}]/u.test(tokens[tokens.length - 1]!)) tokens.pop();
    const token = classifyPathRuns(tokens[tokens.length - 1] ?? "").at(-1) ?? { kind: "none" as const };
    out.push({ binding: token, keywords: m[1].split(",").map(k => k.trim()).filter(Boolean) });
  }
  return out;
}

/**
 * The keywords `path` must contain: those of every clause that names it, plus
 * those of any clause that names no file (checked everywhere, as before —
 * that only ever refuses more).
 */
export function keywordsFor(statement: string, path: string): string[] {
  const clauses = containsClauses(statement);
  return [...new Set(clauses.filter(c => c.path === path || c.path === null).flatMap(c => c.keywords))];
}

/** Directories a glob never matches into: installed packages and git's own store (#3032). */
const UNWALKED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git"]);

/**
 * Every file under `root`, relative and `/`-separated, that a glob is matched
 * against (#3032). A vendored copy under `node_modules` and a nested checkout
 * (a directory holding `.git`, such as a worktree) are other trees, so a file
 * there never satisfies a criterion about this one. A link is followed, as
 * the plain-path check's `existsSync` follows it, so a linked file is matched
 * and read and a broken one is absent; a link back to a directory on the
 * current walk ends that branch (review round 1 of #3037).
 */
function treeFiles(root: string): string[] {
  const out: string[] = [];
  const onWalk = new Set<string>();  // Real paths of the directories being walked, root first
  const walk = (dir: string, rel: string) => {
    const real = realpathSync(dir);
    if (onWalk.has(real)) return;
    onWalk.add(real);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      const kind = entry.isSymbolicLink() ? (existsSync(abs) ? statSync(abs) : null) : entry;
      if (kind?.isFile()) out.push(path);
      else if (kind?.isDirectory() && !UNWALKED_DIRS.has(entry.name) && !existsSync(join(abs, ".git"))) walk(abs, path);
    }
    onWalk.delete(real);
  };
  walk(root, "");
  return out.sort();
}

/**
 * Detect drift and staleness in SCs across all spec files.
 *
 * @param specsDir - Path to specs directory
 * @param projectRoot - Path to project root for resolving file paths
 * @returns DriftResult with drifted and stale SCs, grouped by spec file
 */
export function detectDrift(specsDir: string, projectRoot: string): DriftResult {
  const drifted = new Map<string, DriftDetail[]>();
  const stale = new Map<string, StaleDetail[]>();
  const unmeasured = new Map<string, UnmeasuredDetail[]>();
  const retired = new Map<string, RetiredDetail[]>();
  let checked = 0;
  let tree: string[] | null = null;  // Walked once, at the first glob (#3032)

  if (!existsSync(specsDir)) {
    return { drifted, stale, unmeasured, retired, checked };
  }

  // Every spec, including the ones in subdirectories (#158, missed by #225).
  //
  // This was `readdirSync(specsDir).filter(f => f.endsWith(".md"))` — a tenth
  // flat collector that #225's sweep did not reach. The consequence is worse
  // than a missed file, because of what sits on the other side of it:
  // `scripts/sync-sc-status.ts` scans recursively (`new Bun.Glob("**/*.md")`,
  // :54) and then calls `detectDrift` (:366) as its gate. So the flipper could
  // see all 254 SCs under `specs/bootstrap-data-flow/` while the drift
  // detector it trusts could see none of them: a subdirectory SC could never
  // be reported stale, and therefore auto-flipped to [x] with no drift gate at
  // all. The two halves disagreed about what a spec is, and the half with the
  // narrower view was the one holding the brakes.
  const specFiles = collectSpecFiles(specsDir);

  // #4306: every path a ticked criterion, in any spec, says does not exist and
  // that is absent on disk. Present means the retiring criterion's own drift.
  const retirements = new Map<string, string>();
  for (const specFile of specFiles) {
    for (const [p, by] of retiredPathsOf(readFileSync(join(specsDir, specFile), "utf-8"))) {
      if (!retirements.has(p) && !existsSync(join(projectRoot, p))) retirements.set(p, by);
    }
  }

  for (const specFile of specFiles) {
    const specPath = join(specsDir, specFile);
    const content = readFileSync(specPath, "utf-8");

    // Find all SC lines (both checked and unchecked).
    //
    // Built from `SC_ID_SOURCE` (#1298). This is the gate
    // `scripts/sync-sc-status.ts` runs before it flips a box, so a criterion
    // this pattern cannot see is not merely unreported — it is auto-ticked
    // with no drift gate at all. That is the same failure the docblock above
    // records for subdirectory specs, arriving a second time by prefix, and
    // `SC-\d+` could see neither an anti-criterion nor a `CRC-` id.
    const scPattern = new RegExp(`^- \\[([ x])\\] (${SC_ID_SOURCE}):\\s*(.+)$`, "gm");
    let match;

    while ((match = scPattern.exec(content)) !== null) {
      const scId = match[2];
      const statement = match[3].trim();
      checked++;

      // A clause bound to a file this reader does not read is checked
      // nowhere; say so, naming the file and why (#2969).
      for (const u of unreadClauses(statement)) {
        if (!unmeasured.has(specFile)) unmeasured.set(specFile, []);
        unmeasured.get(specFile)!.push({ scId, statement, path: u.file, keywords: u.keywords, why: u.why });
      }

      // Check for file path references. Each path is checked for the keywords
      // of the clauses that name it (`keywordsFor`); a path only mentioned in
      // prose is checked for existence alone.
      const paths = extractFilePaths(statement);
      const absent = absentPaths(statement);
      for (const path of paths) {
        const fullPath = join(projectRoot, path);
        if (absent.has(path)) {
          if (existsSync(fullPath)) {
            if (!drifted.has(specFile)) drifted.set(specFile, []);
            drifted.get(specFile)!.push({ scId, statement, path, present: true });
          }
          continue;
        }
        if (!existsSync(fullPath)) {
          // #4306: a criterion naming a file a ticked one holds absent is
          // retired, not drifted. It is printed on its own line, and
          // sync-sc-status flips it only on a test's claim, never on text.
          const by = retirements.get(path);
          if (by !== undefined) {
            if (!retired.has(specFile)) retired.set(specFile, []);
            retired.get(specFile)!.push({ scId, statement, path, by });
            continue;
          }
          if (!drifted.has(specFile)) {
            drifted.set(specFile, []);
          }
          drifted.get(specFile)!.push({ scId, statement, path });
        } else {
          // File exists — check each required keyword separately.
          const keywords = keywordsFor(statement, path);
          if (keywords.length) {
            const fileContent = readFileSync(fullPath, "utf-8");
            const missing = keywords.filter(k => !fileContent.includes(k));
            if (missing.length) {
              if (!stale.has(specFile)) {
                stale.set(specFile, []);
              }
              // Report every missing term, not just the first: a reader who
              // fixes one and re-runs should not discover the next one by
              // iteration.
              stale.get(specFile)!.push({ scId, statement, path, keyword: missing.join(", ") });
            }
          }
        }
      }

      // #3032: a glob is matched against the tree, once per criterion however
      // often it is named, with the keywords of every clause bound to it. No
      // match drifts, naming the glob. A match this reader reads is checked;
      // one it does not read is reported UNMEASURED, named. A clause that
      // names no file lends a glob nothing, as it lends an unread file nothing.
      const globs = new Map<string, Set<string>>();
      for (const pattern of extractGlobs(statement)) if (!globs.has(pattern)) globs.set(pattern, new Set());
      for (const c of globClauses(statement)) {
        const keywords = globs.get(c.pattern) ?? new Set<string>();
        for (const k of c.keywords) keywords.add(k);
        globs.set(c.pattern, keywords);
      }
      for (const [pattern, keywordSet] of globs) {
        const glob = new Bun.Glob(pattern);
        const matched = (tree ??= treeFiles(projectRoot)).filter(file => glob.match(file));
        if (matched.length === 0) {
          if (!drifted.has(specFile)) drifted.set(specFile, []);
          drifted.get(specFile)!.push({ scId, statement, path: pattern, glob: true });
          continue;
        }
        const keywords = [...keywordSet];
        if (keywords.length === 0) continue;
        const unreadMatches: string[] = [];
        for (const file of matched) {
          if (pathRun(file).kind !== "listed") {
            unreadMatches.push(file);
            continue;
          }
          const content = readFileSync(join(projectRoot, file), "utf-8");
          const missing = keywords.filter(k => !content.includes(k));
          if (missing.length) {
            if (!stale.has(specFile)) stale.set(specFile, []);
            stale.get(specFile)!.push({ scId, statement, path: file, keyword: missing.join(", "), glob: pattern });
          }
        }
        if (unreadMatches.length) {
          if (!unmeasured.has(specFile)) unmeasured.set(specFile, []);
          unmeasured.get(specFile)!.push({ scId, statement, path: pattern, matched: unreadMatches, keywords, why: WHY_UNREAD.globMatches });
        }
      }
    }
  }

  return { drifted, stale, unmeasured, retired, checked };
}

// --- Main (only runs when executed directly) ---
const isDirectExecution = import.meta.main;

if (isDirectExecution) {
  const ROOT = join(import.meta.dir, "..");
  const SPECS_DIR = join(ROOT, "specs");

  const result = detectDrift(SPECS_DIR, ROOT);

  console.log(`\n=== SC Drift Detection ===`);
  console.log(`Checked ${result.checked} SCs across specs\n`);

  let totalDrifted = 0;
  let totalStale = 0;

  if (result.drifted.size > 0) {
    console.log("DRIFTED (file doesn't exist):");
    for (const [specFile, details] of result.drifted) {
      for (const detail of details) {
        console.log(driftLine(specFile, detail));
        totalDrifted++;
      }
    }
    console.log();
  }

  if (result.stale.size > 0) {
    console.log("STALE (keyword missing):");
    for (const [specFile, details] of result.stale) {
      for (const detail of details) {
        console.log(staleLine(specFile, detail));
        totalStale++;
      }
    }
    console.log();
  }

  // #4306: a path a ticked criterion retired is named on its own line, never
  // folded into the drift count or dropped from the report.
  if (result.retired.size > 0) {
    console.log("RETIRED (names a file a ticked criterion says does not exist; not drift):");
    for (const [specFile, details] of result.retired) {
      for (const detail of details) console.log(retiredLine(specFile, detail));
    }
    console.log();
  }

  // #2969: a clause checked nowhere is reported, and never folded into a
  // clean verdict. It does not change the exit code: that still says drifted
  // or stale, the two things this reader measured.
  let totalUnmeasured = 0;
  if (result.unmeasured.size > 0) {
    console.log("UNMEASURED (a contains clause bound to a file this reader does not read):");
    for (const [specFile, details] of result.unmeasured) {
      for (const detail of details) {
        console.log(unmeasuredLine(specFile, detail));
        totalUnmeasured++;
      }
    }
    console.log();
  }

  if (totalDrifted === 0 && totalStale === 0) {
    console.log(
      totalUnmeasured === 0
        ? "✓ No drift or staleness detected\n"
        : `No drift or staleness detected, but ${totalUnmeasured} contains clause(s) were not measured\n`,
    );
  } else {
    console.log(`Summary: ${totalDrifted} drifted, ${totalStale} stale, ${totalUnmeasured} unmeasured\n`);
    process.exit(1);  // Non-zero exit for CI integration
  }
}
