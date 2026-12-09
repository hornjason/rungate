/**
 * #4198 (ADR-051): the criteria that name the ship pipeline's workflow files in
 * five specs are retired the way CRC-M19 retired CRC-M18: unticked, and the
 * reason kept under "Deliberately not adopted" in the spec that held them.
 *
 * Why a test and not a hand check: each of these criteria is ticked today from
 * a reading of `workflows/ship.js` or `workflows/ship-and-heal.js`, the files
 * ADR-051's pipeline-deletion row removes. Delete the file first and each is
 * ticked over nothing. This reads the five specs, so a re-tick, or a retirement
 * that drops the reason, turns it red.
 *
 * This file does not close the retirement of the harness standard's own 67
 * criteria, nor the deletion of the tests that read the pipeline; those are
 * their own rows in ADR-051's Decomposition table.
 */
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCriteria } from "../lib/spec-evidence";
import { isSuperseded } from "../lib/sc-cover";

const RETIRED: Record<string, string[]> = {
  "specs/DA-COMPLIANCE-SPEC.md": ["SC-440", "SC-441", "SC-442", "SC-450"],
  "specs/INSTRUCTION-COMPLIANCE-SPEC.md": ["SC-764", "SC-765", "SC-766", "SC-767"],
  "specs/GITHUB-API-MIGRATION-SPEC.md": ["SC-531", "SC-535"],
  "specs/AGENT-BRIEF-TEMPLATE-SPEC.md": ["SC-425"],
  "specs/HARNESS-GATES.md": ["SC-1469"],
};

const read = (p: string) => readFileSync(join(import.meta.dir, "..", p), "utf-8");

/** The text from the "Deliberately not adopted" heading to the next `## ` heading. */
function notAdoptedSection(content: string): string {
  const m = /^#{2,3} Deliberately not adopted\b[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(content);
  return m ? m[1]! : "";
}

describe("#4198: the other five specs retire every criterion that reads a ship workflow file", () => {
  for (const [path, ids] of Object.entries(RETIRED)) {
    describe(path, () => {
      const content = read(path);
      const criteria = parseCriteria(content);

      test("no ticked criterion reads workflows/ship.js, ship.run.js or ship-and-heal.js", () => {
        // A SUPERSEDED tick is a pointer that reads nothing (SC-501 names the
        // file in prose, as what it once said), so it is not a reading.
        const stillTicked = criteria.filter(
          c => c.ticked && !isSuperseded(c.text) && /workflows\/ship(\.run|-and-heal)?\.js/.test(c.text),
        );
        expect(stillTicked.map(c => c.id)).toEqual([]);
      });

      test("each retired id is present and unticked", () => {
        for (const id of ids) {
          const c = criteria.find(x => x.id === id);
          expect(c, `${id} was deleted rather than retired`).toBeDefined();
          expect(c!.ticked, `${id} is still ticked`).toBe(false);
        }
      });

      test("each retired id has its reason under Deliberately not adopted", () => {
        const section = notAdoptedSection(content);
        expect(section, "no Deliberately not adopted section").not.toBe("");
        for (const id of ids) expect(section, `${id} has no reason`).toContain(id);
        expect(section).toContain("ADR-051");
      });
    });
  }
});
