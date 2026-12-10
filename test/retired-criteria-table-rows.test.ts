/**
 * #4271: a criterion a spec retires is unticked AND listed as a table row under
 * that spec's "Deliberately not adopted" heading. The daily readout's
 * `criteria-progress` row excuses an unticked criterion only when its id is the
 * first cell of such a row (`retiredIds` in hornjason/agent-workbench
 * `scripts/health/readout.ts`); a retirement told in prose alone reads as a
 * fall in ticked criteria, and the row goes BROKEN.
 *
 * The matchers are `tabledIds` in lib/closing-reference-audit.ts (copied from the
 * readout's NOT_ADOPTED, TABLE_ID), so a spec that passes here is read as retired
 * there, and `closing-references` reads it the same way (#4296).
 */
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tabledIds } from "../lib/closing-reference-audit";
import { parseCriteria } from "../lib/spec-evidence";

/** Specs whose retirements were told in prose only, and the criteria each retired. */
const RETIRED: Record<string, string[]> = {
  "specs/GATE-CONTRACTS-SPEC.md": ["SC-1545", "SC-1719"],
  "specs/PARALLEL-AGENT-COORDINATION-SPEC.md": ["SC-1535"],
};

const read = (p: string) => readFileSync(join(import.meta.dir, "..", p), "utf-8");

describe("#4271: each retired criterion is a table row the readout reads as retired", () => {
  test("the reader sees a row under the heading and not one outside it", () => {
    const text = ["## Deliberately not adopted", "", "| X-1 — a |", "", "## Other", "| X-2 — b |"].join("\n");
    expect([...tabledIds(text)]).toEqual(["X-1"]);
  });

  for (const [path, ids] of Object.entries(RETIRED)) {
    describe(path, () => {
      const content = read(path);
      const criteria = parseCriteria(content);
      const tabled = tabledIds(content);

      for (const id of ids) {
        test(`${id} is unticked and is the first cell of a Deliberately-not-adopted row`, () => {
          const c = criteria.find(x => x.id === id);
          expect(c, `${id} was deleted rather than retired`).toBeDefined();
          expect(c!.ticked, `${id} is still ticked`).toBe(false);
          expect(tabled.has(id), `${id} is retired in prose only: add a table row under "Deliberately not adopted"`).toBe(true);
        });
      }
    });
  }
});
