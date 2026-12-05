/**
 * #3815: scaffold fills `board.engineSpec` and `board.milestonePrefix` from the
 * one active spec, or names them OWED. The conformity-suite check that refuses a
 * stale `adr-accepted.yml` is split out to a successor issue (Decisions, #3815).
 *
 * No criterion id is claimed here: the one the issue names is not defined on
 * main, so there is nothing for a tick to attach to.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { activeSpecReading, boardKeyRepairs } from "../lib/scaffold/board-keys";
import { generateOrAuditProjectHarness } from "../lib/scaffold/steps";

const SPEC_PATH = "specs/FLEET-SPEC.md";

const spec = (board: string) => `---\ndoc-type: spec\ntestable: false\ngoverns: fleet\n${board}---\n\n# Fleet\n`;
const ACTIVE = (prefix: string) => spec(`board:\n  scope: active\n  prefix: ${prefix}\n`);

function tree(files: Record<string, string>, config: unknown): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "rg-board-keys-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
  writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify(config, null, 2));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function scaffold(files: Record<string, string>, config: unknown) {
  const t = tree(files, config);
  try {
    const actions: string[] = [];
    generateOrAuditProjectHarness(t.root, actions);
    const written = JSON.parse(readFileSync(join(t.root, ".claude", "rungate", "config.json"), "utf-8"));
    return { board: written.board ?? {}, said: actions.join("\n") };
  } finally {
    t.cleanup();
  }
}

describe("#3815: scaffold writes the board keys from the one active spec", () => {
  test("one active spec, keys unset: both are written from its path and prefix", () => {
    const { board, said } = scaffold({ [SPEC_PATH]: ACTIVE("Fleetglass") }, { project: "x" });
    expect(board.engineSpec).toBe(SPEC_PATH);
    expect(board.milestonePrefix).toBe("Fleetglass");
    expect(said).toMatch(/SET: board\.engineSpec and board\.milestonePrefix/);
  });

  test("a key somebody set is never replaced; only the unset one is filled", () => {
    const { board } = scaffold({ [SPEC_PATH]: ACTIVE("Fleetglass") }, { project: "x", board: { engineSpec: SPEC_PATH, milestonePrefix: "Mine" } });
    expect(board.milestonePrefix).toBe("Mine");
    const half = scaffold({ [SPEC_PATH]: ACTIVE("Fleetglass") }, { project: "x", board: { milestonePrefix: "Mine" } });
    expect(half.board.milestonePrefix).toBe("Mine");
    // a prefix that is not the active spec's own is not paired with its path
    expect(half.board.engineSpec).toBeUndefined();
    expect(half.said).toMatch(/OWED: board\.engineSpec .*milestonePrefix is Mine/);
    const same = scaffold({ [SPEC_PATH]: ACTIVE("Fleetglass") }, { project: "x", board: { milestonePrefix: "Fleetglass" } });
    expect(same.board.engineSpec).toBe(SPEC_PATH);
  });

  test("a board that is not an object is named OWED, never read as missing", () => {
    for (const bad of ["fleetglass", null, ["x"]]) {
      const r = boardKeyRepairs({ project: "x", board: bad }, { kind: "one", path: SPEC_PATH, prefix: "F" }, { file: "c" });
      expect(r.changed).toBe(false);
      expect(r.lines.join("\n")).toMatch(/OWED: "board" in c is .*not an object/);
    }
  });

  test("a key that is present but not a string is named, never replaced", () => {
    const r = boardKeyRepairs({ project: "x", board: { engineSpec: 42 } }, { kind: "one", path: SPEC_PATH, prefix: "F" }, { file: "c" });
    expect(r.changed).toBe(false);
    expect(r.lines.join("\n")).toMatch(/OWED: board\.engineSpec .*not a string \(42\)/);
    const arr = boardKeyRepairs({ project: "x", board: { milestonePrefix: 7 } }, { kind: "one", path: SPEC_PATH, prefix: "F" }, { file: "c" });
    expect(arr.changed).toBe(false);
    expect(arr.config.board.milestonePrefix).toBe(7);
  });

  test("two active specs: nothing is written, and both keys are named OWED", () => {
    const { board, said } = scaffold(
      { [SPEC_PATH]: ACTIVE("A"), "specs/OTHER-SPEC.md": ACTIVE("B") },
      { project: "x" },
    );
    expect(board.engineSpec).toBeUndefined();
    expect(board.milestonePrefix).toBeUndefined();
    expect(said).toMatch(/OWED: board\.engineSpec and board\.milestonePrefix .*specs\/FLEET-SPEC\.md, specs\/OTHER-SPEC\.md/);
  });

  test("no active spec: nothing is written and nothing is claimed owed", () => {
    const { board, said } = scaffold({ [SPEC_PATH]: spec("") }, { project: "x" });
    expect(board.engineSpec).toBeUndefined();
    expect(said).not.toMatch(/board\.engineSpec/);
  });

  test("a configured spec that is not the active one is not paired with the active one's prefix", () => {
    const { board, said } = scaffold({ [SPEC_PATH]: ACTIVE("Fleetglass") }, { project: "x", board: { engineSpec: "specs/ELSE.md" } });
    expect(board.milestonePrefix).toBeUndefined();
    expect(said).toMatch(/OWED: board\.milestonePrefix .*specs\/ELSE\.md/);
  });

  test("a monolith is not rewritten, and the keys are named with the values to add", () => {
    const reading = { kind: "one", path: SPEC_PATH, prefix: "Fleetglass" } as const;
    const r = boardKeyRepairs({ project: "x" }, reading, { file: ".claude/rungate.json", rewrites: false });
    expect(r.changed).toBe(false);
    expect(r.lines.join("\n")).toContain(`"engineSpec": "${SPEC_PATH}"`);
    expect(r.lines.join("\n")).toContain(`"milestonePrefix": "Fleetglass"`);
  });

  test("a spec listing that cannot be read is UNMEASURED, never 'none'", () => {
    const r = boardKeyRepairs({ project: "x" }, { kind: "UNMEASURED", why: "boom" }, { file: "c" });
    expect(r.lines.join("\n")).toMatch(/^UNMEASURED: .*boom/);
    expect(r.changed).toBe(false);
  });

  test("activeSpecReading reads the fixture's frontmatter", () => {
    const t = tree({ [SPEC_PATH]: ACTIVE("Fleetglass") }, { project: "x" });
    try {
      expect(activeSpecReading(t.root)).toEqual({ kind: "one", path: SPEC_PATH, prefix: "Fleetglass" });
    } finally {
      t.cleanup();
    }
  });
});
