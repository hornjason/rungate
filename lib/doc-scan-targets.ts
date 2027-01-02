/**
 * Where a project's documentation actually lives (#440).
 *
 * `collectScanTargets` was four flat `readdirSync` loops — `*.md`, `docs/*.md`
 * (skipping `archive`), `docs/adr/*.md`, `specs/*.md` — with no recursion.
 * Measured on a consumer project: 84 files scanned, **28 missed**, and every
 * one of the 28 sat in a directory that project's own
 * `.claude/rules/docs-routing.md` names as a documentation location.
 *
 * | Missed | files |
 * |---|---|
 * | `docs/specs/` | 17 |
 * | `reference/` | 5 |
 * | `docs/designs/` | 3 |
 * | `docs/agents/` | 3 |
 *
 * `docs/specs/` is the headline: specs are the densest source of hard
 * constraints in a repo, and the extractor scanned `specs/` (2 files) while
 * skipping `docs/specs/` (17). Same word, different directory, silently
 * dropped.
 *
 * The fix that makes it self-correcting is to stop hardcoding. Every
 * scaffolded project already has a routing table enumerating where its
 * documentation lives — scaffold WRITES that file — so deriving the scan from
 * it makes the extractor track each project's actual layout instead of a list
 * someone has to remember to update.
 */

import { existsSync, readdirSync, readFileSync, lstatSync, realpathSync, statSync } from "fs";
import { basename, isAbsolute, join, relative, resolve } from "path";

/**
 * Directory names never descended into, wherever they appear.
 *
 * ONE exported list, so there is one thing to mutate and one place to add to.
 * `worktrees` covers `.claude/worktrees`, which is the case the issue names:
 * a worktree is a second copy of the whole repo, so descending into one
 * doubles every constraint and attributes half of them to a path that will
 * not exist tomorrow.
 */
export const SCAN_EXCLUDE_DIRS: readonly string[] = [
  "archive", "node_modules", ".git", "worktrees", "dist", "build", "coverage",
];

/**
 * File names the scan never plans, at the root or in a walked folder.
 *
 * `CODE-MAP.md` is generated: a sentence in it describes the tree at one sha,
 * so a rule mined from it would cite a generated line as the repository's own
 * constraint (SC-1944). Matched on the name, without regard to case, as
 * `SCAN_EXCLUDE_DIRS` is; the generator's frontmatter is not read.
 */
export const SCAN_EXCLUDE_FILES: readonly string[] = ["CODE-MAP.md"];

/** True when `name` (a bare file name) is one the scan leaves out. */
export function isExcludedScanFile(name: string): boolean {
  const lowered = name.toLowerCase();
  return SCAN_EXCLUDE_FILES.some(f => f.toLowerCase() === lowered);
}

/**
 * How deep recursion goes beneath a named root.
 *
 * Bounded because the roots come from a file in the repo, and an unbounded
 * walk driven by repo content is a denial of service with extra steps. Six is
 * well past anything observed: the deepest documentation path measured was
 * `specs/bootstrap-data-flow/<file>.md`, at two.
 */
export const MAX_SCAN_DEPTH = 6;

/**
 * Scanned when a project has no routing table.
 *
 * Exactly the four the hardcoded version used, so a project without a routing
 * table sees no change in behaviour — the fallback is the old code, named and
 * reported rather than assumed.
 */
/**
 * How many directories may be walked.
 *
 * Depth was bounded from the start; breadth was not, and the roots come from
 * a file in the repo — so a table naming thousands of directories is still a
 * walk driven by repo content with no ceiling. Twenty is well past anything
 * observed: this repo declares six.
 */
export const MAX_SCAN_ROOTS = 20;

/**
 * How many files the scan may collect.
 *
 * A cap on roots is not a cap on work — twenty roots times six levels of
 * unbounded fanout is still unbounded — so the bound belongs on the thing
 * that actually grows. This repo's own scan collects 92.
 */
export const MAX_SCAN_FILES = 2000;

export const DEFAULT_SCAN_DIRS: readonly string[] = ["docs", "docs/adr", "specs"];

export const ROUTING_RELATIVE_PATH = join(".claude", "rules", "docs-routing.md");

export interface DocScanPlan {
  /** Which list the roots came from. Never inferred by the caller. */
  source: "routing" | "default";
  /** Why, in a sentence — so a report can say it rather than imply it. */
  reason: string;
  /** Directories, relative to the project, that exist and were walked. */
  roots: string[];
  /**
   * Directories the routing table names that are NOT on disk.
   *
   * UNMEASURED, not skipped. A routing table that has drifted from the tree
   * is a finding about the project, and `0`, `[]` and "fine" are
   * indistinguishable if it is dropped — which is the whole subject of
   * `.claude/rules/config-access.md`'s *Silent Default Substitution*.
   */
  unmeasured: string[];
  /** Absolute paths, root-level flat plus each root walked. */
  files: string[];
  /**
   * Build and CI files read for constraints beside the markdown (SC-1943):
   * the root Makefile, `package.json` and `.github/workflows/*.{yml,yaml}`.
   *
   * A field of its own, not more `files`: `files` feeds `computeStaleness`,
   * which asks git how old a *guide* is, and a workflow is not one.
   */
  configSources: string[];
  /** Each `configSources` entry (resolved) -> the path the project spells it with. */
  configLabels: Record<string, string>;
  /**
   * Paths refused because they resolve outside the project (BUG-440-A).
   *
   * Reported rather than dropped, for the same reason `unmeasured` is: a
   * symlinked documentation root that silently contributes nothing is
   * indistinguishable from one that was read and happened to be empty.
   */
  refused: string[];
  /**
   * Directories the walk entered but could not list (EACCES and the like). A
   * directory that contributed no file because it was unreadable is not one
   * that held no doc, so a count over this plan is partial.
   */
  unreadDirs?: string[];
  /**
   * True only when the scan read everything it was pointed at: no directory
   * below `MAX_SCAN_DEPTH` was cut, none could not be listed, no path was
   * refused or capped, and no routed directory was missing from disk.
   *
   * The one flag a report reads before it says "no rule" (SC-1945). A count
   * over an incomplete plan is partial, and zero is indistinguishable from
   * "did not look".
   */
  complete: boolean;
  /**
   * True when nothing that could hold a doc was left unread: `complete` without the
   * `unmeasured` condition, since a routed directory missing from disk holds no doc
   * (#5483). A writer that would remove a rule it cannot re-find gates on this.
   */
  readsAll?: boolean;
  /**
   * How many directories the walk entered.
   *
   * On the plan so that the file cap stopping the WALK is checkable rather
   * than asserted in prose — a cap that only stops pushing bounds the output
   * while the traversal keeps costing.
   */
  walked: number;
}

/**
 * The resolved path, if it is really inside the project. Otherwise null.
 *
 * Lexical checks — `startsWith("/")`, `includes("..")` — cannot see a
 * symlink, and recursion is what made that matter: the flat scan this
 * replaces could not descend into `docs/elsewhere -> /somewhere`, so the
 * exposure arrived with the walk. `extract-constraints` turns every `.md`
 * sentence it reaches into a candidate constraint written to AGENTS.md, so
 * one symlink in a cloned repo would copy markdown from anywhere the process
 * can read into this project's rules.
 *
 * Containment, not a symlink ban: a link within the repo is ordinary, and
 * refusing it would be a narrower detector than the thing being detected.
 */
/**
 * Whether a resolved path lies in or under an excluded directory.
 *
 * Keyed on the RESOLVED path, not the entry name. Measured before this was
 * fixed: `docs/vendor -> node_modules` produced
 * `node_modules/pkg/README.md`, because the exclusion saw the label
 * `vendor`. ONE decider for "is this excluded", so there is one binding to
 * mutate and no second copy that could hold a case up after the first is
 * broken.
 */
function excludedByPath(rootReal: string, real: string): boolean {
  const rel = relative(rootReal, real);
  if (rel === "") return false;
  // Case-insensitive, always — not "when the filesystem is". On macOS and
  // Windows `NODE_MODULES` and `node_modules` are one directory, and keying
  // on the exact bytes let the whole list be bypassed by changing a letter.
  // Measured before this: `docs/vendor -> NODE_MODULES` was scanned.
  const lowered = SCAN_EXCLUDE_DIRS.map(d => d.toLowerCase());
  return rel.split("/").some(seg => lowered.includes(seg.toLowerCase()));
}

function containedReal(rootReal: string, path: string): string | null {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return null;
  }
  const rel = relative(rootReal, real);
  if (rel !== "" && (rel.startsWith("..") || isAbsolute(rel))) return null;
  return real;
}

/**
 * Everything from the "Where to Create Things" heading onwards.
 *
 * The routing file has TWO tables and they mean different things. The first
 * answers "where do I read about X"; the second answers "where do I put a new
 * X", and it includes `src/` and `test/`. Reading both conflates
 * documentation with source — measured on this repo, it pulled 36 files out
 * of `test/fixtures/`, which is a synthetic project whose "constraints" would
 * then be extracted and attributed to the real one.
 *
 * The cut is by SECTION rather than by column position. A parser tied to a
 * column layout would silently read half when one table changed shape; a
 * heading is what actually separates the two meanings.
 */
const CREATE_SECTION = /^##\s+Where to Create Things\s*$/m;

/**
 * The directories a routing table names as places documentation is READ from.
 *
 * Tokens ending in `/` are directories; single files are caught by the flat
 * root scan, except those in `SCAN_EXCLUDE_FILES` (`CODE-MAP.md`: generated).
 */
export function routedDirectories(routingText: string): string[] {
  const cut = CREATE_SECTION.exec(routingText);
  const readSection = cut ? routingText.slice(0, cut.index) : routingText;
  const out: string[] = [];
  for (const m of readSection.matchAll(/`([^`]+)`/g)) {
    const token = m[1]!.trim();
    if (!token.endsWith("/")) continue;
    const dir = token.replace(/\/+$/, "");
    if (dir === "" || dir.startsWith("/") || dir.includes("..")) continue;
    // "(6 specs)" and similar annotations live outside the backticks, but a
    // token with whitespace in it is prose, not a path.
    if (/\s/.test(dir)) continue;
    if (!out.includes(dir)) out.push(dir);
  }
  return out;
}

interface WalkState {
  projectPath: string;
  rootReal: string;
  /**
   * Resolved paths already handled.
   *
   * Keyed on the RESOLVED path, which is what makes it do two jobs: it stops
   * a symlink loop, and it stops one file reachable under two names from
   * being collected twice. A file counted twice reads as two independent
   * sources agreeing, which is the evidence a reader weighs most heavily.
   */
  seen: Set<string>;
  files: string[];
  refused: string[];
  /** Entries of `refused` that are in `refused` only because SCAN_EXCLUDE_DIRS names them: left unread on purpose, so they do not make the plan incomplete. */
  excludedCount: number;
  unreadDirs: string[];
  truncatedFiles: number;
  /** Directories not entered because they sit below `MAX_SCAN_DEPTH`. */
  depthCut: number;
  walked: number;
}

/**
 * The project-anchored canonical spelling of a contained path.
 *
 * `real` is correct but anchored on the resolved root, and on macOS that is
 * `/private/var/...` where the caller said `/var/...`. Callers do
 * `relative(projectPath, file)`, so the path has to keep the caller's
 * spelling of the root while taking the resolved spelling of everything
 * below it.
 *
 * Reporting the canonical name also makes the list deterministic: a file
 * reachable both directly and through an internal symlink was otherwise
 * recorded under whichever name `readdirSync` happened to return first.
 */
function anchored(projectPath: string, rootReal: string, real: string): string {
  const rel = relative(rootReal, real);
  return rel === "" ? projectPath : join(projectPath, rel);
}

function walkMarkdown(dir: string, depth: number, st: WalkState): void {
  // Not silent: a directory left unentered is a doc that was never read.
  if (depth > MAX_SCAN_DEPTH) { st.depthCut++; return; }
  // The cap stops the WALK. Stopping only the push bounds `files` while the
  // traversal and `st.seen` keep growing, which caps the output and not the
  // work.
  if (st.files.length >= MAX_SCAN_FILES) { st.truncatedFiles++; return; }
  st.walked++;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    st.unreadDirs.push(dir);
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry);
    const isMarkdown = entry.endsWith(".md");
    let isDir: boolean;
    try {
      isDir = statSync(path).isDirectory();
    } catch {
      // A markdown entry that cannot be stat'd (a dangling symlink, a race)
      // is a doc that was never read: refuse it so `complete` goes false.
      if (isMarkdown) st.refused.push(path);
      continue;
    }
    if (!isDir && !isMarkdown) continue;
    if (!isDir && isExcludedScanFile(entry)) continue;

    const real = containedReal(st.rootReal, path);
    if (real === null) {
      st.refused.push(path);
      continue;
    }
    if (excludedByPath(st.rootReal, real)) {
      st.excludedCount++;
      st.refused.push(real);
      continue;
    }
    // The RESOLVED name too: a symlink `docs/map.md -> ../CODE-MAP.md` is
    // the generated file under another name.
    if (!isDir && isExcludedScanFile(basename(real))) continue;
    if (st.seen.has(real)) continue;
    st.seen.add(real);
    if (!isDir && st.files.length >= MAX_SCAN_FILES) { st.truncatedFiles++; continue; }


    // The RESOLVED path is what gets walked and recorded, not the path that
    // was validated a moment ago. Validating one value and using another is
    // a window, however narrow, and using `real` closes it for free.
    if (isDir) walkMarkdown(real, depth + 1, st);
    else st.files.push(anchored(st.projectPath, st.rootReal, real));
  }
}

/**
 * Plan the scan for one project.
 *
 * Root-level `.md` files are read FLAT, exactly as before — recursing from
 * the project root would reach `test/`, `lib/` and every fixture in the tree.
 * Only the named documentation directories are walked.
 */
export function planDocScan(projectPath: string): DocScanPlan {
  const routingPath = join(projectPath, ROUTING_RELATIVE_PATH);
  const hasRouting = existsSync(routingPath);

  let declared: string[];
  let source: DocScanPlan["source"];
  let reason: string;

  if (hasRouting) {
    const routed = routedDirectories(readFileSync(routingPath, "utf-8"));
    // UNION with the defaults, never replacement. This repo's own routing
    // table names `docs/adr/` and `docs/research/` but not `docs/` — so a
    // routing-only scan would have LOST the top-level `docs/*.md` the old
    // code read. A fix for a scan that missed 28 files must not miss
    // different ones.
    declared = [...new Set([...routed, ...DEFAULT_SCAN_DIRS])];
    // `source` answers "did the routing table contribute anything", which is
    // not the same question as "does the file exist". A table naming nothing
    // leaves the defaults doing all the work, and saying "routing" there
    // would report a derivation that did not happen.
    source = routed.length > 0 ? "routing" : "default";
    reason = routed.length > 0
      ? `${routed.length} directories named in ${ROUTING_RELATIVE_PATH}, unioned with the default set`
      : `${ROUTING_RELATIVE_PATH} exists but names no directories — the default set only`;
  } else {
    declared = [...DEFAULT_SCAN_DIRS];
    source = "default";
    reason = `no ${ROUTING_RELATIVE_PATH} — scanning the documented default set`;
  }

  let rootReal: string;
  try {
    rootReal = realpathSync(resolve(projectPath));
  } catch {
    // Loud, not empty. A project root that cannot be resolved has nothing to
    // scan, and returning zero files would be indistinguishable from a
    // project whose documentation is genuinely empty — Silent Default
    // Substitution, in `.claude/rules/config-access.md`'s terms.
    throw new Error(`cannot scan documentation: ${projectPath} does not resolve to a directory`);
  }

  const st: WalkState = {
    projectPath,
    rootReal,
    seen: new Set<string>(),
    files: [],
    refused: [],
    excludedCount: 0,
    unreadDirs: [],
    truncatedFiles: 0,
    depthCut: 0,
    walked: 0,
  };

  const roots: string[] = [];
  const unmeasured: string[] = [];
  let truncated = 0;
  for (const dir of declared) {
    // The exclusion list has to cover the roots as well as the entries.
    // Applying it only inside the walk left a routing table naming
    // `node_modules/` or `worktrees/` walked outright — the exact case the
    // list exists to stop, reached by the one path the list did not cover.
    const abs = join(projectPath, dir);
    const declaredReal = containedReal(st.rootReal, abs);
    if (declaredReal !== null && excludedByPath(st.rootReal, declaredReal)) {
      st.excludedCount++;
      st.refused.push(abs);
      continue;
    }
    if (roots.length >= MAX_SCAN_ROOTS) { truncated++; continue; }
    let present: boolean;
    try {
      present = statSync(abs).isDirectory();
    } catch (e) {
      present = false;
      // Only "not there" is absence: a stat that failed any other way (EACCES on a parent) leaves
      // the directory unread, which `readsAll` must see (#5483).
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") st.unreadDirs.push(abs);
    }
    if (present && declaredReal === null) {
      // A routed root that leaves the project is neither walked nor silently
      // treated as missing — "the project does not have this" and "the
      // project points this somewhere I will not follow" are different facts.
      st.refused.push(abs);
      continue;
    }
    // Only a ROUTING entry can be unmeasured. A default directory a project
    // simply does not have is not drift; the routing table is a claim the
    // project made about itself, and a claim that does not hold is a finding.
    if (present) roots.push(dir);
    else if (source === "routing" && !DEFAULT_SCAN_DIRS.includes(dir)) unmeasured.push(dir);
  }

  if (truncated > 0) {
    // Loud, not silent: a scan that quietly stopped at twenty directories
    // reads as a scan that covered everything.
    reason += ` — bounded at ${MAX_SCAN_ROOTS} roots, ${truncated} not walked`;
  }

  try {
    for (const f of readdirSync(projectPath)) {
      if (!f.endsWith(".md")) continue;
      if (isExcludedScanFile(f)) continue;
      const path = join(projectPath, f);
      const real = containedReal(st.rootReal, path);
      if (real === null) { st.refused.push(path); continue; }
      if (isExcludedScanFile(basename(real))) continue;
      if (st.seen.has(real)) continue;
      st.seen.add(real);
      // A name is not a file type. `walkMarkdown` asks `statSync` before it
      // decides; this loop asked only the suffix, so a DIRECTORY called
      // `NOTES.md` at the project root was planned as a document and handed
      // to `readFileSync`, which throws EISDIR — the plan claimed a file it
      // could never read (#508). Nothing reports it either way: a directory
      // with a markdown name carries no prose.
      let isFile: boolean;
      try { isFile = statSync(real).isFile(); } catch { continue; }
      if (!isFile) continue;
      if (st.files.length >= MAX_SCAN_FILES) { st.truncatedFiles++; continue; }
      st.files.push(anchored(projectPath, st.rootReal, real));
    }
  } catch {
    // A root that cannot be listed leaves its flat documents unread (#5483): `readsAll` sees it.
    st.unreadDirs.push(projectPath);
    // An unreadable project root is the caller's problem, not a silent empty
    // scan — it will show as zero files against a reason that says otherwise.
  }
  for (const dir of roots) walkMarkdown(join(projectPath, dir), 1, st);

  if (st.truncatedFiles > 0) {
    // Loud, not silent: a scan that quietly stopped reading files reads as
    // a scan that covered everything it was pointed at.
    reason += ` — bounded at ${MAX_SCAN_FILES} files, ${st.truncatedFiles} not read`;
  }

  if (st.depthCut > 0) {
    reason += ` — ${st.depthCut} director${st.depthCut === 1 ? "y" : "ies"} deeper than ${MAX_SCAN_DEPTH} levels not read`;
  }

  const config = planConfigSources(projectPath);
  st.refused.push(...config.refused);

  st.files.sort();
  st.refused.sort();
  const readsAll =
    truncated === 0 &&
    st.depthCut === 0 &&
    st.truncatedFiles === 0 &&
    st.unreadDirs.length === 0 &&
    st.refused.length === st.excludedCount;
  const complete = readsAll && unmeasured.length === 0;
  return {
    source, reason, roots, unmeasured,
    files: st.files, configSources: config.files, configLabels: config.labels,
    refused: st.refused, walked: st.walked,
    unreadDirs: st.unreadDirs.sort(),
    complete, readsAll,
  };
}

/** Root build-file names, in the spellings `make` itself looks for. */
const MAKEFILE_NAMES: readonly string[] = ["Makefile", "makefile", "GNUmakefile"];

/**
 * The build and CI files that state constraints outside markdown (SC-1943).
 *
 * Read-only: it lists a root Makefile, the root `package.json` and
 * `.github/workflows/*.yml|yaml`, and never changes one. Same containment as
 * the markdown walk — a symlink that resolves outside the project is
 * `refused`, reported and not followed, because `extract-constraints` turns
 * what it reads into candidate rules written to AGENTS.md. A project with no
 * Makefile is ordinary and reports nothing: absence is not UNMEASURED here,
 * since no routing table promised one.
 *
 * Keyed on the file's identity (device and inode), so `Makefile` and `makefile`
 * on a case-insensitive filesystem are one file read once, not two sources
 * agreeing with each other.
 */
export function planConfigSources(
  projectPath: string,
): { files: string[]; refused: string[]; labels: Record<string, string> } {
  let rootReal: string;
  try {
    rootReal = realpathSync(resolve(projectPath));
  } catch {
    throw new Error(`cannot scan build files: ${projectPath} does not resolve to a directory`);
  }
  const files: string[] = [];
  const refused: string[] = [];
  // resolved path -> the lexical path the project spells it with.
  const labels: Record<string, string> = {};
  const seen = new Set<string>();
  const seenRefused = new Set<string>();

  // Refused and dangling entries are deduped on the link's own identity, so on
  // a case-insensitive disk one `Makefile` symlink is not refused once per
  // spelling the planner tries.
  const refuse = (path: string): void => {
    let id = path;
    try { const l = lstatSync(path); id = `L${l.dev}:${l.ino}`; } catch { /* keep the path */ }
    if (seenRefused.has(id)) return;
    seenRefused.add(id);
    refused.push(path);
  };

  const consider = (path: string): void => {
    let st: ReturnType<typeof statSync>;
    try { st = statSync(path); } catch (statErr) {
      // A dangling symlink is present but unreadable: report it, never read it as absent.
      try { if (lstatSync(path).isSymbolicLink()) refuse(path); } catch { /* absent: ordinary */ }
      // A stat that failed for any reason but absence leaves the file unread (#5483).
      const code = (statErr as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") refuse(path);
      return;
    }
    if (!st.isFile()) return;
    const real = containedReal(rootReal, path);
    if (real === null) { refuse(path); return; }
    // dev:ino, not the path: on a case-insensitive filesystem `Makefile` and
    // `makefile` are one file under two spellings.
    const id = `${st.dev}:${st.ino}`;
    if (seen.has(id)) return;
    seen.add(id);
    if (files.length >= MAX_SCAN_FILES) return;
    // The RESOLVED path, anchored on the caller's spelling of the root as the
    // markdown walk does (`/tmp` stays `/tmp` where it resolves to
    // `/private/tmp`): a symlink retargeted after planning cannot redirect the read. The lexical path is kept in
    // `labels`, because the file's name decides how it is read (`package.json`
    // is JSON; a symlink's resolved `pkg.json` would not be) and what a
    // candidate cites.
    const stored = anchored(projectPath, rootReal, real);
    files.push(stored);
    labels[stored] = path;
  };

  for (const name of MAKEFILE_NAMES) consider(join(projectPath, name));
  consider(join(projectPath, "package.json"));

  const workflows = join(projectPath, ".github", "workflows");
  let entries: string[] = [];
  try { entries = readdirSync(workflows); } catch (e) {
    // Absent is ordinary; a directory that exists and cannot be listed holds workflows never read (#5483).
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") refuse(workflows);
  }
  for (const entry of entries.sort()) {
    if (!/\.ya?ml$/i.test(entry)) continue;
    consider(join(workflows, entry));
  }
  files.sort();
  refused.sort();
  return { files, refused, labels };
}

/** Relative paths, for a report that a human reads. */
export function planSummary(projectPath: string, plan: DocScanPlan): string {
  const parts = [
    `scan: ${plan.files.length} files from ${plan.roots.length} directories (${plan.source} — ${plan.reason})`,
  ];
  if (plan.refused.length > 0) {
    parts.push(
      `REFUSED: ${plan.refused.map(r => relative(projectPath, r) || r).join(", ")} — resolves outside the project`,
    );
  }
  if (plan.unmeasured.length > 0) {
    parts.push(
      `UNMEASURED: ${plan.unmeasured.join(", ")} — named in ${ROUTING_RELATIVE_PATH} but not present in ${relative(projectPath, projectPath) || "the project"}`,
    );
  }
  return parts.join("\n");
}
