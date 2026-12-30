/**
 * Whose text is a line of a scaffold-owned file: rungate's or the project's (#2274, #2285).
 * Its own module so a reader of the verdict (HYGIENE-6, #5378) does not import
 * the whole scaffold, whose generators read package.json at runtime and so
 * pull it into the `board` package's reach.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { readPreservedSection } from "../agents-md-sections";
import { stampCovers } from "../rule-provenance";
import { NON_SPEC_FILES } from "../spec-listing";
import { ownedFileFor } from "./owned-files";

/**
 * Is 1-based `line` inside a section that starts at `section.start`? The
 * offset comes from where the reader matched the heading, never from
 * searching for the section's text, which may recur earlier (review, #2285).
 */
function inSection(text: string, section: { start: number; text: string }, line: number): boolean {
  const first = text.slice(0, section.start).split("\n").length;
  const last = first + section.text.split("\n").length - 1;
  return line >= first && line <= last;
}

/**
 * Whose text is the line a doc-rule candidate came from — rungate's (the
 * scaffold wrote it) or the project's? `source` is `path:line`, as
 * `extractConstraints` reports it (#2274).
 *
 * ONE decision over the whole ownership model, re-derived in review round 5
 * of PR #2278 after rounds 3 and 4 each patched one more file shape onto a
 * boolean. It switches over every `WriteStrategy`, and the `never` default
 * makes a strategy added later a type error rather than a silent fall-through.
 *
 * When it cannot tell, the line is the PROJECT'S. A rungate line wrongly
 * reported is visible noise; a project's rule wrongly hidden is silent loss,
 * which is the direction this repository refuses to be wrong in.
 */
export function textOwner(
  projectPath: string,
  source: string,
  opts: { generatedLines?: ReadonlyMap<string, ReadonlySet<string>> } = {},
): "rungate" | "project" {
  const m = /^(.*):(\d+)$/.exec(source);
  // `relative()` uses the OS separator; the table and NON_SPEC_FILES use `/`.
  const file = (m ? m[1] : source).split("\\").join("/");
  const line = m ? Number(m[2]) : NaN;
  if (NON_SPEC_FILES.some(n => file === `specs/${n}`)) return "rungate"; // the starter spec template
  const owned = ownedFileFor(file);
  if (owned === null) return "project";
  const read = (): string | null => {
    try {
      return readFileSync(join(projectPath, file), "utf-8");
    } catch {
      return null; // unreadable — the caller below treats that as the project's
    }
  };
  switch (owned.strategy) {
    case "regenerate":
      return "rungate";
    case "create-only":
      return "project";
    case "job-preserving":
      // A workflow's named jobs are rungate's and the rest is the project's,
      // and nothing here maps a line to a job. Not knowing is the project's.
      return "project";
    case "provenance": {
      // Rewritten only while untouched (#370): a stamp that no longer covers
      // its text means somebody edited it, and it is theirs now. A
      // `## Project-owned` section is theirs either way (#1553). The same
      // reading `decideRuleWrite` writes from, so the two cannot disagree.
      const text = read();
      if (text === null) return "project";
      const covered = stampCovers(text);
      if (covered === null) return "project";
      if (covered.section === null) return "rungate";
      if (Number.isNaN(line)) return "project";
      return inSection(text, covered.section, line) ? "project" : "rungate";
    }
    case "section-preserving": {
      // Rungate's except the section that carries forward (#568), found by the
      // one reader that decides what that section is.
      const text = read();
      if (text === null || !owned.sections || Number.isNaN(line)) return "project";
      const section = readPreservedSection(text, owned.sections);
      if (section === null) {
        // #5378: a reader that holds the lines rungate generates for this file (HYGIENE-6) asks for
        // more than "no carried section": only a line the generator writes is rungate's, any other
        // is a project line under a heading the scaffold never wrote. The default reading is unchanged.
        const generated = opts.generatedLines?.get(file);
        if (generated === undefined) return "rungate";
        const own = text.split("\n")[line - 1];
        return own !== undefined && generated.has(own.trim()) ? "rungate" : "project";
      }
      return inSection(text, section, line) ? "project" : "rungate";
    }
    default: {
      const unhandled: never = owned.strategy;
      return unhandled;
    }
  }
}
