/**
 * #5176 (M2 step 2 of #5133): three gates/*.test.ts files ship in the tarball
 * (the gates run `bun test gates/` at runtime, so they cannot be left out), and
 * they name no fleet string: no person's name or account, no home path.
 *
 * Mutant: put an owner-qualified repo or a `/Users/<name>/` path back into any
 * of the three files and its case below goes red.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const FILES = ["orchestrator.test.ts", "rook-state.test.ts", "schema-parity.test.ts"];

// An owner login, a person's handle, or a home path.
const FLEET_STRING = /hornjason|jhorn|\/(Users|home)\/[A-Za-z0-9._-]+\//;

describe("#5176: shipped gates/*.test.ts files name no fleet string", () => {
  for (const file of FILES) {
    test(`gates/${file}`, () => {
      const lines = readFileSync(join(import.meta.dir, "..", "gates", file), "utf-8").split("\n");
      expect(lines.length).toBeGreaterThan(10);
      const hits = lines
        .map((text, i) => ({ line: i + 1, text: text.trim() }))
        .filter(l => FLEET_STRING.test(l.text));
      expect(hits).toEqual([]);
    });
  }
});
