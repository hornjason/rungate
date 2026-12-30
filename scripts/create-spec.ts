#!/usr/bin/env bun
/**
 * Create a new spec file with required frontmatter including governs.
 *
 * Usage:
 *   bun scripts/create-spec.ts "Title of the spec" "What this spec governs"
 *   bun scripts/create-spec.ts "Title of the spec"  # governs defaults to TODO
 *   bun scripts/create-spec.ts "Title" "governs" --sc "AGENTS.md exists" --sc "specs/ directory exists"
 *
 * SC validation:
 *   --sc flags provide SC statements that are validated against matchPattern()
 *   before the spec is saved. Unmatched SCs block save with pattern suggestions.
 *   SCs tagged with (behavioral) bypass matchPattern validation.
 */

import { existsSync, mkdirSync } from "fs";
import { writeSpec } from "../lib/write-spec";
import { join } from "path";
import { isMatchablePattern, isBehavioralSC, type ParsedSC } from "../lib/conformity";
import { loadRegistry, type RegistryEntry } from "../lib/create-sc";
import { renderSpecTemplate } from "../lib/spec-template";
import { deferUndeclaredSpecs } from "../lib/scaffold/spec-scope";
import { writeSpecsRoutingRule } from "../lib/scaffold/steps";

// ── Argument parsing ──────────────────────────────────────────

const rawArgs = process.argv.slice(2);

// Extract --sc and --project-root flags before positional args
const scStatements: string[] = [];
const positionalArgs: string[] = [];
let projectRoot: string | undefined;

for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === "--sc" && i + 1 < rawArgs.length) {
    scStatements.push(rawArgs[i + 1]);
    i++; // skip the value
  } else if (rawArgs[i] === "--project-root" && i + 1 < rawArgs.length) {
    projectRoot = rawArgs[i + 1];
    i++; // skip the value
  } else {
    positionalArgs.push(rawArgs[i]);
  }
}

if (positionalArgs.length === 0) {
  console.error('Usage: bun scripts/create-spec.ts "Title" ["governs description"] [--sc "SC statement"]...');
  process.exit(1);
}

const title = positionalArgs[0];
const governs = positionalArgs[1] || "TODO — describe what this spec governs";
const slug = title.toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/(^-|-$)/g, "");
const filename = `${slug}-SPEC.md`;
const root = projectRoot ?? join(import.meta.dir, "..");
const specsDir = join(root, "specs");
const filePath = join(specsDir, filename);

if (!existsSync(specsDir)) mkdirSync(specsDir, { recursive: true });

if (existsSync(filePath)) {
  console.error(`ERROR: ${filename} already exists`);
  process.exit(1);
}

// ── SC validation ─────────────────────────────────────────────

/**
 * Find the closest matching patterns for an unmatched SC statement.
 * Returns up to 3 pattern suggestions based on keyword overlap.
 */
function suggestClosestPatterns(statement: string): RegistryEntry[] {
  const registry = loadRegistry(projectRoot);
  const words = statement.toLowerCase().split(/\s+/);

  const scored = registry.map((entry) => {
    const syntaxWords = entry.syntax.toLowerCase().split(/\s+/);
    const exampleWords = entry.example.toLowerCase().split(/\s+/);
    const allWords = [...syntaxWords, ...exampleWords, ...entry.name.split("-")];
    const overlap = words.filter((w) => allWords.some((aw) => aw.includes(w) || w.includes(aw))).length;
    return { entry, score: overlap };
  });

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .filter((s) => s.score > 0)
    .map((s) => s.entry);
}

if (scStatements.length > 0) {
  const failures: Array<{ statement: string; suggestions: RegistryEntry[] }> = [];

  for (const statement of scStatements) {
    const sc: ParsedSC = { id: "SC-DRAFT", statement, specFile: filename };

    // Behavioral SCs bypass matchPattern validation
    if (isBehavioralSC(sc)) {
      continue;
    }

    // Validate against registry patterns (regex match only, no handler required)
    if (!isMatchablePattern(sc, projectRoot)) {
      const suggestions = suggestClosestPatterns(statement);
      failures.push({ statement, suggestions });
    }
  }

  if (failures.length > 0) {
    console.error(`ERROR: ${failures.length} SC(s) do not match any pattern in matcher-registry.json:\n`);
    for (const { statement, suggestions } of failures) {
      console.error(`  Unmatched: "${statement}"`);
      if (suggestions.length > 0) {
        console.error(`  Closest matching patterns:`);
        for (const s of suggestions) {
          console.error(`    - ${s.name}: ${s.syntax}`);
          console.error(`      Example: ${s.example}`);
        }
      }
      console.error("");
    }
    console.error("Tip: Use `bun scripts/create-sc.ts --list` to see all available patterns.");
    console.error("     Tag behavioral SCs with (behavioral) suffix to bypass validation.");
    process.exit(1);
  }
}

// ── Generate spec content ─────────────────────────────────────

// The template lives in `lib/spec-template.ts`, not here. One site, because a
// second emitter would drift from this one and no test that calls only one of
// them could tell. It emits the increment/outcome/decision-criteria frame and
// the `evidence: required` key that binds `lib/spec-evidence.ts` — a spec
// created through this path is checked from its first commit, and every spec
// that predates the key is untouched.
const content = renderSpecTemplate({ title, governs, criteria: scStatements });

// #1552: create-only, like `convert-spec.ts` — it refuses by name above when
// the file exists. Routed through the chokepoint regardless; see there.
writeSpec(filePath, content, { label: `specs/${filename}` });
console.log(`Created specs/${filename}`);

// #5368: born the way the next scaffold would leave it. The scaffold's own
// spec-scope step declares `board: { scope: deferred }` and banks the spec, all
// or nothing; calling it whole (not a second writer of the line or the bank)
// means the first re-scaffold writes no file the consumer owns.
const scopeActions: string[] = [];
deferUndeclaredSpecs(root, scopeActions);
for (const a of scopeActions) console.log(`  ${a}`);
const scopeRefused = scopeActions.some(a => a.startsWith("REFUSED"));
if (scopeRefused) console.error(`ERROR: specs/${filename} was written, but its board scope was not declared (see REFUSED above)`);

// #5377: and listed the way the next scaffold would list it. HYGIENE-4 refuses a
// spec the routing rule does not name, and the first push would skip the check
// while later ones refuse. Writes `specs-routing.md` alone, never the rules directory.
const ruleActions: string[] = [];
let ruleRefused = false;
try {
  writeSpecsRoutingRule(root, ruleActions);
} catch (e) {
  ruleRefused = true;
  ruleActions.push(`REFUSED: .claude/rules/specs-routing.md was not written — ${e instanceof Error ? e.message : String(e)}`);
}
for (const a of ruleActions) console.log(`  ${a}`);
if (ruleRefused) console.error(`ERROR: specs/${filename} was written, but .claude/rules/specs-routing.md was not (see REFUSED above); HYGIENE-4 will refuse it`);
if (governs.startsWith("TODO")) {
  console.log(`  governs: is TODO — the conformity suite's HYGIENE-1 refuses this spec, and the pre-push hook runs that suite`);
  console.log(`   Pass what it governs as the second argument: rungate create-spec "Title" "what it governs"`);
  console.log(`   or edit governs: in the spec's frontmatter, e.g.:`);
  console.log(`   governs: API authentication flow — token issuance, refresh, and revocation`);
}
if (scopeRefused || ruleRefused) process.exit(1);
