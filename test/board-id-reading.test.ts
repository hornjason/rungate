/**
 * #3515 (successor to #3485): the board id read says which of three things it
 * found — present, absent or unreadable — so a corrupt config is never read as
 * "no board.id" (.claude/rules/config-access.md). Serves no criterion.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBoardIdReading } from "../lib/config-readers";

function withConfig(raw: string | null, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "board-id-reading-"));
  try {
    if (raw !== null) {
      mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(dir, ".claude", "rungate", "config.json"), raw);
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const status = (raw: string | null) => {
  let s = "";
  withConfig(raw, dir => { s = readBoardIdReading(dir).status; });
  return s;
};

describe("#3515: readBoardIdReading", () => {
  test("a valid id is present, trimmed", () => {
    withConfig(JSON.stringify({ board: { id: "  PVT_abc " } }), dir => {
      expect(readBoardIdReading(dir)).toEqual({ status: "present", id: "PVT_abc" });
    });
  });

  test("no config, no board block, and a board block with no id are absent", () => {
    expect(status(null)).toBe("absent");
    expect(status(JSON.stringify({ project: "x" }))).toBe("absent");
    expect(status(JSON.stringify({ board: {} }))).toBe("absent");
  });

  test("a corrupt config is unreadable, not absent", () => {
    expect(status("{ not json")).toBe("unreadable");
  });

  test("a wrong-typed board block or board.id, and a blank id, are unreadable and say why", () => {
    for (const config of [{ board: { id: 42 } }, { board: { id: "   " } }, { board: "PVT_x" }, { board: [] }, { board: null }, { board: { id: null } }]) {
      withConfig(JSON.stringify(config), dir => {
        const r = readBoardIdReading(dir);
        expect(r.status, JSON.stringify(config)).toBe("unreadable");
        if (r.status === "unreadable") expect(r.why.length).toBeGreaterThan(0);
      });
    }
  });
});
