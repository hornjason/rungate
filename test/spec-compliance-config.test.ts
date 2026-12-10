/**
 * Config-driven behaviour in the workflows — hand-written, not generated.
 *
 * This assertion lived in `test/spec-compliance-auto.test.ts` under an
 * `AUTO-CONFIG-*` id, in a file whose first line says "AUTO-GENERATED ... do
 * not edit manually". It was never generated: `scripts/sync-spec-tests.ts`
 * only emits AUTO-MAKE, AUTO-GATE, AUTO-PORT and AUTO-QUINN claims, and it has
 * no notion of a CONFIG one. Someone hand-edited the output, and the edit
 * survived because the generator was writing to `~/.claude/test/` the whole
 * time (#141) and never came back to overwrite it.
 *
 * It is a real check — "no hardcoding" is a standing rule and this is what
 * enforces it for prove.js — so it lives here, where nothing regenerates
 * over it and its provenance is honest. Its three siblings read
 * `workflows/ship.js` and went with the ship pipeline (ADR-051, #4207).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { harnessRoot } from "../lib/paths";

const HR = harnessRoot();
const PROVE_JS = readFileSync(join(HR, "workflows/prove.js"), "utf-8");

describe("workflow URLs and commands come from project config, not literals", () => {
  test("prove.js reads its container startup command from config", () => {
    // Was a hardcoded `make prove-up`.
    expect(PROVE_JS).toContain("containerConfig");
    expect(PROVE_JS).toContain("proveUpCommand");
  });
});
