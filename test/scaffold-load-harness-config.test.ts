import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHarnessConfig } from "../lib/scaffold/steps";

/** #3331: a config that exists and does not parse must refuse, not read as absent. */
function withConfig(text: string | null, run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "load-harness-config-"));
  try {
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    if (text !== null) writeFileSync(join(root, ".claude", "rungate", "config.json"), text);
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("#3331: loadHarnessConfig on a config that does not parse", () => {
  test("a trailing comma beside ci.reviewPin refuses, naming the file", () => {
    withConfig('{"ci": {"reviewPin": "0.8.48"},}', root => {
      expect(() => loadHarnessConfig(root)).toThrow(/config\.json could not be parsed.*reviewPin/s);
    });
  });

  test("the single-file .claude/rungate.json refuses the same way", () => {
    const root = mkdtempSync(join(tmpdir(), "load-harness-config-"));
    try {
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(join(root, ".claude", "rungate.json"), '{"ci": {"reviewPin": "0.8.48"},}');
      expect(() => loadHarnessConfig(root)).toThrow(/rungate\.json could not be parsed.*reviewPin/s);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(["null", "[1]", "7", '"text"'])("a config that parses to %s refuses, naming the file", text => {
    withConfig(text, root => {
      expect(() => loadHarnessConfig(root)).toThrow(/config\.json must hold a JSON object/);
    });
  });

  test("a single-file rungate.json that parses to an array refuses too", () => {
    const root = mkdtempSync(join(tmpdir(), "load-harness-config-"));
    try {
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(join(root, ".claude", "rungate.json"), "[]");
      expect(() => loadHarnessConfig(root)).toThrow(/rungate\.json must hold a JSON object/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a well-formed config still reads, pin included", () => {
    withConfig('{"ci": {"reviewPin": "0.8.48"}}', root => {
      expect(loadHarnessConfig(root).ci.reviewPin).toBe("0.8.48");
    });
  });

  test("no config at all still reads as absent", () => {
    withConfig(null, root => {
      expect(loadHarnessConfig(root)).toBeNull();
    });
  });
});
