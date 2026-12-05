/**
 * #3815: scaffold fills `board.engineSpec` and `board.milestonePrefix` from the
 * one active spec, or names them OWED; the conformity suite refuses a generated
 * `adr-accepted.yml` whose `SPEC:` or `PREFIX:` differs from the config.
 *
 * No criterion id is claimed here: the one the issue names is not defined on
 * main, so there is nothing for a tick to attach to.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { spawnSync } from "child_process";

import { boardKeyDrift } from "../lib/conformity";
import { buildAdrAcceptedWorkflow } from "../lib/scaffold/adr-accepted-workflow";
import { activeSpecReading, boardKeyRepairs } from "../lib/scaffold/board-keys";
import { generateOrAuditProjectHarness } from "../lib/scaffold/steps";
import { stampWorkflow } from "../lib/scaffold/workflow-census";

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

const workflowFor = (engineSpec: string | null, milestonePrefix: string | null) =>
  stampWorkflow(
  buildAdrAcceptedWorkflow({
    runsOn: '"ubuntu-latest"',
    checkout: "actions/checkout@v4",
    setupBun: "oven-sh/setup-bun@v2",
    setupBunWith: "          bun-version: latest",
    setupBunEnv: "",
    version: "0.0.0",
    engineSpec,
    milestonePrefix,
    mergeWorkflow: null,
  }));

function consumer(config: { engineSpec: string; milestonePrefix: string }, embedded: { engineSpec: string; milestonePrefix: string }) {
  return tree(
    { ".github/workflows/adr-accepted.yml": workflowFor(embedded.engineSpec, embedded.milestonePrefix) },
    { project: "x", board: config },
  );
}

describe("#3815: the conformity suite refuses a workflow that disagrees with the config", () => {
  const same = { engineSpec: SPEC_PATH, milestonePrefix: "Fleetglass" };

  test("agreeing workflow and config: no violation", () => {
    const t = consumer(same, same);
    try {
      expect(boardKeyDrift(t.root)).toEqual([]);
    } finally {
      t.cleanup();
    }
  });

  test("milestonePrefix changed in the config without a re-scaffold: named", () => {
    const t = consumer({ ...same, milestonePrefix: "Renamed" }, same);
    try {
      const v = boardKeyDrift(t.root);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/PREFIX: "Fleetglass".*board\.milestonePrefix.*"Renamed"/);
    } finally {
      t.cleanup();
    }
  });

  test("engineSpec changed, or a workflow generated while the keys were unset: named", () => {
    const t = consumer({ ...same, engineSpec: "specs/ELSE.md" }, same);
    try {
      expect(boardKeyDrift(t.root).join("\n")).toMatch(/SPEC: "specs\/FLEET-SPEC\.md".*specs\/ELSE\.md/);
    } finally {
      t.cleanup();
    }
    const unset = tree({ ".github/workflows/adr-accepted.yml": workflowFor(null, null) }, { project: "x", board: same });
    try {
      expect(boardKeyDrift(unset.root)).toHaveLength(2);
    } finally {
      unset.cleanup();
    }
  });

  test("a hand-written adr-accepted.yml rungate did not stamp is the consumer's: no violation, while the stamped one disagreeing with the same config is named", () => {
    const config = { project: "x", board: { engineSpec: SPEC_PATH, milestonePrefix: "Fleetglass" } };
    const handWritten = "name: ADR accepted\non: push\njobs:\n  place:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
    const own = tree({ ".github/workflows/adr-accepted.yml": handWritten }, config);
    try {
      expect(boardKeyDrift(own.root)).toEqual([]);
    } finally {
      own.cleanup();
    }
    const stamped = tree({ ".github/workflows/adr-accepted.yml": workflowFor("specs/ELSE.md", "Other") }, config);
    try {
      expect(boardKeyDrift(stamped.root)).toHaveLength(2);
    } finally {
      stamped.cleanup();
    }
  });

  test("keys unset and embedded empty is a violation when one spec is active, and agreement when none is", () => {
    const withSpec = tree({ ".github/workflows/adr-accepted.yml": workflowFor(null, null), [SPEC_PATH]: ACTIVE("Fleetglass") }, { project: "x" });
    try {
      const v = boardKeyDrift(withSpec.root);
      expect(v).toHaveLength(2);
      expect(v[0]).toMatch(/SPEC: "" and board\.engineSpec is unset, but specs\/FLEET-SPEC\.md/);
    } finally {
      withSpec.cleanup();
    }
    const none = tree({ ".github/workflows/adr-accepted.yml": workflowFor(null, null) }, { project: "x" });
    try {
      expect(boardKeyDrift(none.root)).toEqual([]);
    } finally {
      none.cleanup();
    }
  });

  test("a project with no adr-accepted.yml is not this check's business", () => {
    const t = tree({}, { project: "x" });
    try {
      expect(boardKeyDrift(t.root)).toEqual([]);
    } finally {
      t.cleanup();
    }
  });

  test("the check, run as a test the way the generated suite runs it, goes red on drift and green without it", () => {
    const run = (config: typeof same) => {
      const t = consumer(config, same);
      try {
        const file = join(t.root, "probe.test.ts");
        writeFileSync(
          file,
          `import { runBoardKeysValidation } from ${JSON.stringify(join(import.meta.dir, "..", "lib", "conformity.ts"))};\nrunBoardKeysValidation(${JSON.stringify(t.root)});\n`,
        );
        const r = spawnSync("bun", ["test", file], { encoding: "utf-8", cwd: t.root });
        return { code: r.status, out: `${r.stdout}${r.stderr}` };
      } finally {
        t.cleanup();
      }
    };
    const ok = run(same);
    expect(ok.out).toMatch(/\b1 pass\b/); // the check ran (a green on a test that never loaded proves nothing)
    expect(ok.code).toBe(0);
    const red = run({ ...same, milestonePrefix: "Renamed" });
    expect(red.out).toMatch(/BOARD-KEYS-1/);
    expect(red.code).not.toBe(0);
  });
});
