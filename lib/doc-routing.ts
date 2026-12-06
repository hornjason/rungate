/**
 * #617 / #619 — the one place that decides what a top-level `docs/*.md`
 * contributes to the Documentation Routing table.
 *
 * ## What was wrong
 *
 * Both doc-routing sites ended with a "filter to non-obvious mappings":
 *
 *     return docRouting.filter(d => {
 *       const slug = d.file.replace(/\.md$/, "").replace(/.*\//, "")
 *                          .toLowerCase().replace(/-/g, " ");
 *       return !d.need.toLowerCase().startsWith(slug)
 *           || d.need.includes("—") || d.need.includes("(");
 *     });
 *
 * `need` falls back to the filename with dashes turned into spaces when a
 * document carries no `governs:`, so `need === slug` and the row was dropped.
 * Measured on one consumer: **0 of 38 top-level `docs/*.md`
 * carried the field, so all 38 were dropped** — `ENVIRONMENTS.md` among them,
 * which cost a DA a false P1 on 2026-10-17 after it inferred the production
 * host rather than reading the document that names it in three places.
 *
 * The filter's instinct is right — `| environments | docs/ENVIRONMENTS.md |`
 * teaches nothing about *when* to read the file. Its action is wrong: dropping
 * the row does not produce a better row, it produces no evidence the document
 * exists. That is `.claude/rules/config-access.md`'s *Silent Default
 * Substitution* — **a document with no `governs:` is UNMEASURED, not
 * "governs nothing"**, and a dropped row is indistinguishable from a document
 * that was never written.
 *
 * ## What it does instead
 *
 * - Never drops a document for being quiet. The row is emitted with
 *   `NO_GOVERNS_MARKER` in front of the filename-derived description, so the
 *   gap reads as a to-do rather than as an answer — the same treatment
 *   `specs-routing.md` already gives a spec with no criteria.
 * - Exclusion is something a document declares **about itself**
 *   (`status: archived`, `routing: exclude`), not a string-similarity accident.
 *   Without a deliberate way out, every consumer gets rows it does not want
 *   and the next person widens the filter again.
 *
 * ## Why this is a module and not two edits
 *
 * `lib/scanner.ts` and `lib/scaffold/steps.ts` each held a complete copy of
 * this scan, each with its own inline `governs:` regex. #91 is what that costs:
 * the scaffold calls the steps.ts copy, so a fix to scanner.ts alone changed
 * no generated output at all while the scanner tests went green over the copy
 * nobody calls. Two deciders answering one question are behaviourally one —
 * a mutation of either leaves the other holding every case up, and both read
 * as covered (`.claude/rules/checks-must-be-able-to-fail.md`, fourth shape).
 *
 * So there is exactly ONE decider here, `topLevelDocRoute`, and exactly one
 * frontmatter parser underneath it, `lib/frontmatter.ts` `parseFrontmatter`.
 * The obvious-mapping filter is deleted rather than kept-but-defeated: the
 * marker already contains an em dash, so leaving the filter in place would
 * make it dead code that no mutation could distinguish from live code.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { parseFrontmatter } from "./frontmatter";
import type { Category } from "./generators/types";

/**
 * The document categories the routing rule and "Where to Create Things" are
 * built from. One list for the scaffold (`lib/scaffold/steps.ts`) and the
 * scanner (`lib/scanner.ts`), which were two copies (#3151).
 */
export const DOC_CATEGORIES: readonly Category[] = [
  { dir: "specs", label: "Specs — success criteria, constraints, requirements", frontmatter: "`doc-type: spec`, `testable`, `governs`", notes: "SCs auto-generate tests" },
  { dir: "docs/adr", label: "ADRs — architecture decisions", frontmatter: "`doc-type: adr`, `status`, `created`", notes: "Architecture decisions" },
  { dir: "docs/research", label: "Research — findings, evaluations, competitive analysis", frontmatter: "`doc-type: research`, `governs`", notes: "Tool evaluations, competitive analysis, findings" },
  { dir: "docs/council", label: "Council — synthesis, design debates", frontmatter: "`doc-type: council`", notes: "Council synthesis, design debates" },
  { dir: "docs/guides", label: "Guides — setup, onboarding, reference", frontmatter: "`doc-type: guide`", notes: "Setup, onboarding, reference" },
  { dir: "reference", label: "Reference — standing reference material (a file's `status:`, where it has one, says if it is current)", frontmatter: "—", notes: "Reference material" },
];

export interface DocRoutingRow {
  need: string;
  file: string;
}

/**
 * The marker that makes an undiscoverable document visible. It leads the row
 * so a reader scanning the first column sees the gap without reading on.
 *
 * **One row per document, kept on purpose (#2835).** Folding the rows into
 * one line was weighed when a consumer's routing rule carried about forty of
 * them. Each row names the file that needs a `governs:` line, and a folded
 * line would either drop that name or carry a list that is the same rows in
 * one cell. Each row also says the document exists, which is the point of the
 * marker (above). The always-loaded cost is the consumer's to remove, one file
 * at a time: add `governs:` to the document, or `routing: exclude` (or
 * `status: archived`) to take it out of the table.
 */
export const NO_GOVERNS_MARKER = "NO GOVERNS FIELD —";

/**
 * The frontmatter declarations by which a document takes itself out of the
 * routing table. One table, so there is one place to add a spelling and one
 * place to mutate.
 */
export const ROUTING_EXCLUSIONS: ReadonlyArray<{ key: string; value: string }> = [
  { key: "status", value: "archived" },
  { key: "routing", value: "exclude" },
];

/** A `governs:` holding this is a placeholder, not a statement. */
const GOVERNS_PLACEHOLDER = "TODO";

export type DocRoutingReading = "GOVERNS" | "UNMEASURED";

export type TopLevelDocDecision =
  | { routed: true; need: string; reading: DocRoutingReading }
  | { routed: false; excludedBy: string };

/**
 * The one decider of whether a path is a regular file, which decides whether
 * reading it can block. Opening a FIFO for reading blocks until a writer
 * appears, so a `readFileSync` on one hung `scanProject` forever (#2860's
 * prompt-audit hit it). `statSync` never opens the path, so asking cannot
 * block.
 *
 * It judges the TYPE, not permission. A regular file the process may not read
 * (mode 000) passes, and its `readFileSync` throws EACCES exactly as it did
 * before this guard existed. That is a different failure, and this does not
 * claim to cover it.
 *
 * `statSync`, not `lstatSync` or a `Dirent`'s type: both of those call a
 * symlink "not a file", which would skip every symlinked document. Following
 * the link judges what a read would actually open, so a link to a FIFO is
 * skipped and a link to a document is read. A path that does not resolve is
 * not a regular file either: a dangling link (ENOENT), a link to itself
 * (ELOOP), a path the process may not traverse (EACCES). `statSync` returns
 * nothing for the first and THROWS for the others, so the throw is caught here
 * and recorded like any other failure. Left uncaught, it escaped the guard
 * into the catches that drop every docs/ row and every later spec group.
 *
 * A path that fails is recorded in `skipped` by `relPath`, so it is named in
 * the caller's result rather than vanishing: an entry the scan could not read
 * is UNMEASURED, and a missing row would read as a file that was never there.
 * Where that name reaches a reader, and where it does not yet, is in
 * `ScannedProject` (`lib/scanner.ts`). `lib/scanner.ts` uses this for
 * its readers under `docs/`, `specs/` and `prompts/`, and for `README.md` and
 * `Makefile`; it lives here because the scanner already imports this module
 * and this module cannot import the scanner.
 */
export function regularOrSkipped(absPath: string, relPath: string, skipped: string[]): boolean {
  let regular = false;
  try {
    regular = statSync(absPath, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    // ELOOP, EACCES and the like: not readable as a file, so named below.
  }
  if (regular) return true;
  skipped.push(relPath);
  return false;
}

/**
 * Whether anything sits at `absPath`, a dangling link included. A reader of a
 * fixed name (`README.md`, `Makefile`, `specs/<sub>/INDEX.md`) asks this
 * before `regularOrSkipped`. `existsSync` follows links, so it calls a dangling
 * link absent, and a reader gated on it passed over that path without naming
 * it. An absent name is not a skipped file, so it is still not named.
 *
 * `lstatSync` throws only when a parent directory cannot be traversed. The
 * scanner has just listed or opened that parent, so the catch should never
 * run; if it does, it answers "present" and `regularOrSkipped` names the path.
 */
export function hasEntry(absPath: string): boolean {
  try {
    return lstatSync(absPath, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

/** `MAC-MINI-DEMO-SETUP.md` → `mac mini demo setup`. */
export function filenameDescription(filename: string): string {
  return filename.replace(/\.md$/, "").replace(/.*\//, "").replace(/-/g, " ").toLowerCase();
}

/**
 * The single decider: what, if anything, this document contributes.
 *
 * A frontmatter block `parseFrontmatter` refuses is UNMEASURED, never
 * excluded — silence from the parser must not read as a document opting out.
 */
export function topLevelDocRoute(filename: string, content: string): TopLevelDocDecision {
  const parsed = parseFrontmatter(content);
  const entries = parsed?.entries ?? [];
  const valueOf = (key: string): string | null => {
    const e = entries.find(x => x.key === key);
    return e ? e.inline.trim() : null;
  };

  for (const ex of ROUTING_EXCLUSIONS) {
    if (valueOf(ex.key)?.toLowerCase() === ex.value) {
      return { routed: false, excludedBy: `${ex.key}: ${ex.value}` };
    }
  }

  const governs = valueOf("governs");
  if (governs && governs !== GOVERNS_PLACEHOLDER) {
    return { routed: true, need: governs, reading: "GOVERNS" };
  }
  return {
    routed: true,
    need: `${NO_GOVERNS_MARKER} ${filenameDescription(filename)}`,
    reading: "UNMEASURED",
  };
}

/**
 * Every row `docs/` contributes: top-level documents, then subdirectories the
 * caller has not already listed as a category.
 *
 * The caller owns the categories because the two sites build that list from
 * their own configuration; everything else about the scan lives here.
 *
 * A top-level entry that is not a regular file is never read: its path goes
 * into `skipped` instead (`regularOrSkipped`). A caller that passes no
 * `skipped` (`lib/scaffold/steps.ts`) is still spared the hang, but is told
 * nothing.
 */
export function scanDocsDirectory(
  docsDir: string,
  categoryDirs: readonly string[],
  skipped: string[] = [],
): DocRoutingRow[] {
  if (!existsSync(docsDir)) return [];
  const rows: DocRoutingRow[] = [];

  let topFiles: string[];
  let subDirs: string[];
  try {
    topFiles = readdirSync(docsDir).filter(f => f.endsWith(".md"));
    subDirs = readdirSync(docsDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && !categoryDirs.includes(`docs/${d.name}`))
      .map(d => d.name)
      .sort(); // readdir order is filesystem-dependent; rows must not be (#3870)
    topFiles.sort();
  } catch {
    skipped.push("docs/");
    return [];
  }

  for (const f of topFiles) {
    if (!regularOrSkipped(join(docsDir, f), `docs/${f}`, skipped)) continue;
    let text: string;
    try {
      text = readFileSync(join(docsDir, f), "utf-8");
    } catch {
      skipped.push(`docs/${f}`);
      continue;
    }
    const decision = topLevelDocRoute(f, text);
    if (!decision.routed) continue;
    rows.push({ need: decision.need, file: `docs/${f}` });
  }

  for (const sub of subDirs) {
    // Recursive, as the category rows are (#91): a folder whose markdown all
    // sits one level down is still documentation (review of #2573).
    let subFiles: string[];
    try {
      subFiles = readdirSync(join(docsDir, sub), { recursive: true }).map(String).filter(f => f.endsWith(".md"));
    } catch {
      skipped.push(`docs/${sub}/`);
      continue;
    }
    if (subFiles.length > 0) {
      // #2566: no count — it is stale after the next commit that adds a doc.
      rows.push({ need: sub, file: `docs/${sub}/` });
    }
  }

  return rows;
}
