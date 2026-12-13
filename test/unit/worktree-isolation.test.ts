/**
 * Tests for #560: a workflow's briefedAgent must respect an explicit isolation
 * option rather than forcing a fresh worktree.
 *
 * The ship.js cases (Marcus and Quinn sharing one worktree) went with the ship
 * pipeline readers (ADR-051, #4209); the prove.js one reads a workflow that
 * stays.
 */

import { test, expect, describe } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const PROVE_PATH = join(__dirname, "..", "..", "workflows", "prove.js");
const proveSource = readFileSync(PROVE_PATH, "utf-8");

describe("worktree isolation (#560)", () => {
  describe("briefedAgent respects explicit isolation", () => {
    test("prove.js briefedAgent checks for caller-provided isolation before defaulting", () => {
      expect(proveSource).toMatch(/'isolation' in opts|hasOwnProperty.*isolation/);
    });
  });
});
