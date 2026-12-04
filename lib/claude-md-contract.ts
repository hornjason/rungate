/**
 * What `CLAUDE.md` must state, read the way Claude Code loads it (#1657, CRC-A3).
 *
 * CRC-A3 asks that `CLAUDE.md` state four things: the stack, the
 * conventions, the goals and the non-goals. `scripts/check-instruction-surface.ts`
 * already holds the file under a byte budget. Before this module nothing
 * asked whether the four were there.
 *
 * ## The file is CLAUDE.md plus everything it imports
 *
 * A consumer's `CLAUDE.md` is the bridge `createClaudeMdBridge` writes
 * (`lib/scaffold/steps.ts`): a heading and `@AGENTS.md`, nothing else. Read
 * alone it states none of the four, and every consumer would read as empty.
 * So the contract reads what Claude Code loads: `CLAUDE.md`, then each file
 * it imports, recursively. The import rules followed here are the ones the
 * Claude Code memory documentation states (code.claude.com/docs/en/memory,
 * "Import additional files", read 2026-11-30):
 *
 *   - `@path` imports a file. A relative path resolves against the file that
 *     holds the import, not the working directory.
 *   - Imports nest to a maximum depth of four hops.
 *   - Markdown code spans and fenced code blocks are skipped.
 *   - A backslash before a space keeps the space in the path. A quoted path
 *     is not imported at all.
 *
 * The same page says block-level HTML comments are stripped before the file
 * enters context, so a section whose only content is a comment states nothing
 * and is read as absent here.
 *
 * A part counts when one file states it. Each file is judged on its own, and
 * an import line is not text under the heading it sits beneath, so neither an
 * import nor the next file's opening lines can fill a heading that has nothing
 * under it. That errs toward reporting a part missing.
 *
 * ## What this does not follow
 *
 * An import that resolves outside the repository (a home-directory file, or a
 * `../` path above the root) is not read. Claude Code loads one only after the
 * user approves external imports, and its content is not the repository's.
 * An import naming a file that does not exist loads nothing and is skipped.
 *
 * ## The vocabulary is the generator's headings
 *
 * Each part is a heading with something under it, or for the stack the
 * `**Tech:**` label line `lib/generators/agents-md.ts` writes. The headings
 * are the ones that generator already writes (`## Project Identity`,
 * `## Rules`, `## Hard Constraints`, `## Non-goals`) plus the criterion's own
 * word for each part, so a hand-written `CLAUDE.md` passes by saying it plainly.
 * Non-goals count only as `## Non-goals`, the one level the generator carries.
 */
import { existsSync, readFileSync, realpathSync } from "fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";
import type { SectionSpec } from "./agents-md-sections";
import { readFences } from "./markdown-fence";

export type ContractPart = "stack" | "conventions" | "goals" | "non-goals";

/** The four parts, in the order the criterion names them. */
export const CONTRACT_PARTS: readonly ContractPart[] = ["stack", "conventions", "goals", "non-goals"];

/** Claude Code's documented import depth: CLAUDE.md -> one hop -> ... -> four hops. */
export const MAX_IMPORT_HOPS = 4;

/** The heading text that names non-goals, shared by the contract and the generator. */
const NON_GOALS_NAME = "Non[- ]?goals";

/**
 * AGENTS.md's `## Non-goals` section, which the generator carries forward
 * on a re-scaffold the way `## Hard Constraints` is carried (#1657). The
 * anchors are unused there: the generator places the section itself.
 */
export const NON_GOALS_SECTION: SectionSpec = {
  label: "## Non-goals",
  heading: new RegExp(`^##[ \\t]+${NON_GOALS_NAME}\\b[^\\n]*$`, "im"),
  anchors: [],
};

/** A heading line naming one of `names`, at any level, case-insensitive. */
const anyLevel = (names: readonly string[]) => new RegExp(`^#{1,6}[ \\t]+(?:${names.join("|")})\\b`, "i");

/**
 * Which heading lines open each part. A heading counts only with at least one
 * line of text under it before the next heading of the same or a higher level.
 *
 * Non-goals count at level 2 only, through `NON_GOALS_SECTION.heading` itself:
 * that is the one level the generator carries forward, so a Non-goals section
 * the contract passes is one a re-scaffold keeps (#3141 review, round 4). The
 * other three parts are read at any level.
 */
export const PART_HEADING: Readonly<Record<ContractPart, RegExp>> = {
  stack: anyLevel(["Stack", "Tech stack", "Tech"]),
  conventions: anyLevel(["Conventions", "Rules", "Hard Constraints"]),
  goals: anyLevel(["Goals", "Project Identity"]),
  "non-goals": NON_GOALS_SECTION.heading,
};

/** The stack as the generator states it: `**Tech:** Bun, TypeScript`. */
const STACK_LABEL = /^[ \t]*(?:[-*+][ \t]+)?\*\*(?:tech(?:[ \t]+stack)?|stack)[ \t]*:?\*\*[ \t]*:?[ \t]*\S/im;

export type ContractReading =
  | {
      status: "measured";
      /** Every file read, relative to the root, CLAUDE.md first. */
      read: string[];
      /** The parts nothing read states, in `CONTRACT_PARTS` order. */
      missing: ContractPart[];
    }
  | { status: "unmeasured"; reason: string };

/**
 * The prose of a file: what Claude Code loads, less code and block comments.
 *
 * Claude Code itself drops only block comments; code spans and fenced blocks
 * do load. They are removed here because the contract asks whether the file
 * STATES each part in prose, and because Claude Code skips them when it looks
 * for imports. So a heading whose only content is code reads as missing,
 * which errs the same way as the import rule below (#3141 review, round 2).
 *
 * Fenced blocks go first, through `readFences` (`lib/markdown-fence.ts`, the
 * one fence reader in lib/, #2130), then code spans, then HTML comments, so a
 * comment marker shown inside code is not read as a comment and a backticked
 * `@path` is not read as an import.
 */
export function visibleText(markdown: string): string {
  const lines = markdown.split("\n");
  const { roles } = readFences(lines);
  return stripUntilStable(
    lines.map((line, i) => (roles[i] === "prose" ? line.replace(/(`+)[\s\S]*?\1/g, "") : "")).join("\n"),
    /<!--[\s\S]*?--!?>/g,
  );
}

/**
 * Remove every match of `pattern`, again until none is left: one pass can
 * join the text either side of a removal into a new match (`<!<!-- x -->--
 * y -->`), and a single `replace` would leave that comment standing
 * (CodeQL js/incomplete-multi-character-sanitization).
 */
function stripUntilStable(text: string, pattern: RegExp): string {
  let prev: string;
  let out = text;
  do {
    prev = out;
    out = out.replace(pattern, "");
  } while (out !== prev);
  return out;
}

/**
 * An `@path` token: an `@` at the start of a line or after a space or tab,
 * up to the first unescaped whitespace. One pattern, read by both
 * `importPaths` and `withoutImports`, so what is followed and what is
 * removed from the text cannot drift apart.
 */
const IMPORT_TOKEN = /(^|[ \t])@((?:\\ |[^\s])+)/gm;

/** A quoted path is not imported at all (the documentation, quoted above). */
const isQuoted = (raw: string) => raw.startsWith('"') || raw.startsWith("'");

/** The `@path` imports in a file's visible text, in order, unresolved. */
export function importPaths(visible: string): string[] {
  const paths: string[] = [];
  for (const m of visible.matchAll(IMPORT_TOKEN)) {
    const raw = m[2]!;
    if (isQuoted(raw)) continue;
    paths.push(raw.replace(/\\ /g, " "));
  }
  return paths;
}

/**
 * The visible text with each import removed (#3141 review, round 1). An
 * import is a directive, not text: it cannot fill the heading it sits under,
 * whether it loads a file or nothing. What it loads is read as its own file.
 */
export function withoutImports(visible: string): string {
  return visible.replace(IMPORT_TOKEN, (token, lead: string, raw: string) => (isQuoted(raw) ? token : lead));
}

/** Resolve an import against the file that holds it, or null when it leaves the root or names nothing. */
function resolveImport(root: string, from: string, path: string): string | null {
  if (path.startsWith("~")) return null;
  const target = isAbsolute(path) ? path : resolve(dirname(from), path);
  if (!existsSync(target)) return null;
  let real: string;
  try {
    real = realpathSync(target);
  } catch {
    return null;
  }
  const rel = relative(root, real);
  if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) return null;
  return real;
}

/** True when a heading line `heading` matches has text under it. */
function statesSection(visible: string, heading: RegExp): boolean {
  const lines = visible.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!heading.test(lines[i]!)) continue;
    const level = /^#+/.exec(lines[i]!)![0].length;
    for (let j = i + 1; j < lines.length; j++) {
      const next = /^(#{1,6})[ \t]/.exec(lines[j]!);
      if (next !== null) {
        if (next[1]!.length <= level) break;
        continue;
      }
      if (lines[j]!.trim() !== "") return true;
    }
  }
  return false;
}

/** Which of the four parts a body of visible text states. */
export function statedParts(visible: string): Set<ContractPart> {
  const stated = new Set<ContractPart>();
  for (const part of CONTRACT_PARTS) {
    if (statesSection(visible, PART_HEADING[part])) stated.add(part);
  }
  if (STACK_LABEL.test(visible)) stated.add("stack");
  return stated;
}

/**
 * Read `CLAUDE.md` and every file it imports under `root`, and name the
 * parts none of them states.
 *
 * An absent or unreadable `CLAUDE.md` is UNMEASURED, never "all four
 * missing": a file nobody could read has not been shown to lack anything.
 */
export function readClaudeMdContract(root: string): ContractReading {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch (e) {
    return { status: "unmeasured", reason: `the root ${root} could not be read: ${(e as Error).message}` };
  }
  const entry = join(realRoot, "CLAUDE.md");
  if (!existsSync(entry)) {
    return { status: "unmeasured", reason: `no CLAUDE.md under ${root}` };
  }

  const read: string[] = [];
  const seen = new Set<string>();
  const stated = new Set<ContractPart>();
  const queue: Array<{ file: string; hops: number }> = [{ file: realpathSync(entry), hops: 0 }];
  while (queue.length > 0) {
    const { file, hops } = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch (e) {
      if (hops === 0) return { status: "unmeasured", reason: `CLAUDE.md could not be read: ${(e as Error).message}` };
      continue;
    }
    read.push(relative(realRoot, file));
    const visible = visibleText(text);
    // Each file is read on its own: a heading at the end of one file is not
    // filled by the opening lines of the next (#3141 review, round 1).
    for (const part of statedParts(withoutImports(visible))) stated.add(part);
    if (hops >= MAX_IMPORT_HOPS) continue;
    for (const path of importPaths(visible)) {
      const target = resolveImport(realRoot, file, path);
      if (target !== null && !seen.has(target)) queue.push({ file: target, hops: hops + 1 });
    }
  }

  return { status: "measured", read, missing: CONTRACT_PARTS.filter(p => !stated.has(p)) };
}
