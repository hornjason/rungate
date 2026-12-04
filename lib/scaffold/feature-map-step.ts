/**
 * The feature map's adapter contract, as an owned rules file — ADR-028,
 * SC-2817, #2894.
 *
 * `rungate feature-map` (SC-2815) and the conformity check (SC-2816) both read
 * a manifest that only the consumer's own adapter can write: rungate never
 * guesses a feature's files, consumers or sources by name (ADR-028, decision
 * 1). A consumer that was never told what the adapter owes could not write
 * one, so the scaffold writes `.claude/rules/feature-map.md` from the one
 * source below, and a test holds the clauses in {@link FEATURE_MAP_CONTRACT_PHRASES}
 * to the text.
 *
 * Scoped to the manifest on purpose: the rule loads when an agent opens
 * `feature-manifest.json`, not when it edits the adapter script (`paths:` names
 * only the manifest), and a launch-loaded copy would cost
 * every agent bytes the instruction-surface budget does not have. The command
 * itself reaches every agent through AGENTS.md's Commands row, which names every
 * registered command (`commands-routing.md` describes them, and loads on demand).
 *
 * `FEATURE_MAP_MANIFEST_PATH` repeats `FEATURE_MANIFEST_PATH` from
 * `lib/conformity.ts`, which this module cannot import without loading the
 * whole suite; `test/scaffold-feature-map.test.ts` asserts the two agree.
 */

import { FEATURE_MANIFEST_VERSION } from "../feature-manifest";

/** The file this module generates, under `.claude/rules/`. */
export const FEATURE_MAP_RULE_FILE = "feature-map.md";

/** Where a consumer keeps its manifest, from the repository root. */
export const FEATURE_MAP_MANIFEST_PATH = "feature-manifest.json";

/**
 * One phrase per clause of the contract. The test asks that each appears in
 * the rule, so a rewording is free and a clause that is dropped is not.
 */
export const FEATURE_MAP_CONTRACT_PHRASES: readonly string[] = [
  "generatedBy",
  "exits 0 and prints the manifest to standard output",
  "spelling and key order do not matter",
  "within 30 seconds",
  "entryFiles",
  "declared by no feature and not marked shared",
  "never guesses",
  "bunx rungate feature-map",
];

/** The rules file: what a consumer's adapter must do, and what rungate does with the result. */
export function featureMapRule(cliPrefix = "bunx rungate"): string {
  return `---
description: The feature map — what a consumer's adapter writes, and what rungate derives from it
paths:
  - "${FEATURE_MAP_MANIFEST_PATH}"
---

## The adapter writes the manifest; rungate never guesses

\`${FEATURE_MAP_MANIFEST_PATH}\` is in the schema \`${FEATURE_MANIFEST_VERSION}\`. Rungate
never guesses a feature's files, pages, routes, sources or consumers by name
(ADR-028, decision 1): they come from this project's own adapter, which reads
what the code declares.

**The adapter contract**

1. The manifest's \`generatedBy\` field is the shell command that produces it,
   run from the repository root.
2. That command exits 0 and prints the manifest to standard output
   within 30 seconds, and writes nothing: a command that deletes the file or
   changes its content is reported stale; a rewrite that changes only spelling
   is put back and is not.
3. The JSON it prints equals the content of \`${FEATURE_MAP_MANIFEST_PATH}\`;
   spelling and key order do not matter. The conformity suite runs it, so a
   manifest nobody regenerated is refused as stale. An adapter that cannot run,
   exits non-zero, times out or prints something that is not JSON is not shown
   to be current, and fails the suite as well.
4. Each feature names its \`entryFiles\`; its other files are derived from their
   imports. Every file, page and route a feature or the \`shared\` block names
   must exist in the tree.
5. A page, route or source file (code, not a data source) declared by no feature must be listed under
   \`shared\`. The conformity suite reports each one it finds
   declared by no feature and not marked shared. Today that is a report, and it becomes a refusal
   once a project's report is empty (ADR-028, decision 4).

A project with no \`${FEATURE_MAP_MANIFEST_PATH}\` has not adopted the map, and nothing
is asked of it.

## Render it

\`${cliPrefix} feature-map > feature-map.html\` renders one self-contained page,
an overview of sources, features and consumers with a drill-down card each. It
exits 1 and prints no page when the manifest is refused or a card's count
disagrees with the rows it lists. \`--manifest <path>\` and \`--project-root <dir>\`
override the defaults.
`;
}
