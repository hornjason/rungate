/**
 * The permanent veto table, `reference/rejected-constraints.md` (SC-1940).
 *
 * Reading it was already built: `scripts/extract-constraints.ts` and
 * `scripts/promote-review-repeats.ts` withhold a candidate whose hash is a row
 * of it. Nothing wrote it, so rejecting a promoted rule recorded nothing and
 * the rule came back on the next scan. `rejectConstraint` is the writer, and
 * `parseRejectedHashes` is the reader's grammar. `promote-review-repeats` uses
 * it; `extract-constraints` still keeps its own identical copy of that regex,
 * and `test/rejected-constraints.test.ts` runs the real extractor over a table
 * this module wrote, so the two cannot drift apart unseen.
 *
 * The hash is `contentHash` of the rule as `extractSignalPhrases` normalises
 * it — bullet stripped, trimmed, trailing `.` or `;` dropped — so a rule
 * rejected here is the same string the extractor later mines.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { contentHash } from "./content-hash";
import { localCalendarDay } from "./local-calendar-day";

export const REJECTED_CONSTRAINTS_PATH = join("reference", "rejected-constraints.md");

const HEADER =
  "# Rejected Constraints\n\n" +
  "A rule whose hash is a row here is never promoted again. Written by `bun scripts/reject-constraint.ts`.\n\n" +
  "| Hash | Rule | Source | Rejected |\n" +
  "|------|------|--------|----------|\n";

/** The rule as `extractSignalPhrases` normalises it: bullet off, trailing `.` or `;` off. */
function normaliseRule(rule: string): string {
  return rule.trim().replace(/^[-*] /, "").trim().replace(/[.;]$/, "");
}

/** The hash a mined candidate for `rule` carries. */
export function ruleHash(rule: string): string {
  return contentHash(normaliseRule(rule));
}

/** Every hash in the first cell of a table row. The header and rule rows are not hex. */
export function parseRejectedHashes(content: string): Set<string> {
  const hashes = new Set<string>();
  for (const line of content.split("\n")) {
    const m = line.match(/^\|\s*([a-f0-9]+)\s*\|/);
    if (m) hashes.add(m[1]!);
  }
  return hashes;
}

const cell = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

export interface RejectResult {
  hash: string;
  /** False when the hash was already a row: nothing was appended. */
  written: boolean;
  path: string;
}

export function rejectConstraint(
  projectPath: string,
  input: { rule: string; source: string; date?: string; hash?: string },
): RejectResult {
  const normalised = normaliseRule(input.rule);
  if (normalised === "") throw new Error("rejectConstraint: refusing to reject an empty rule");
  if (input.hash !== undefined && !/^[a-f0-9]{12}$/.test(input.hash)) {
    throw new Error(`rejectConstraint: "${input.hash}" is not a 12-character content hash`);
  }
  // A candidate that is not mined by `extract-constraints` carries its own key (a review-repeat class
  // is keyed by `classHash`, not by its rule text), so the caller may name the hash directly.
  const hash = input.hash ?? contentHash(normalised);
  const path = join(projectPath, REJECTED_CONSTRAINTS_PATH);
  const existing = existsSync(path) ? readFileSync(path, "utf-8") : null;
  if (existing !== null && parseRejectedHashes(existing).has(hash)) return { hash, written: false, path };

  const date = input.date ?? localCalendarDay();
  const shown = normalised.length > 80 ? `${normalised.slice(0, 77)}...` : normalised;
  const row = `| ${hash} | ${cell(shown)} | ${cell(input.source)} | ${date} |\n`;
  const base = existing === null ? HEADER : existing.endsWith("\n") ? existing : `${existing}\n`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, base + row);
  return { hash, written: true, path };
}
