/**
 * #3815: scaffold fills `board.engineSpec` and `board.milestonePrefix` from the
 * one active spec, or names them OWED. #3842: the conformity suite refuses a
 * generated `adr-accepted.yml` whose `SPEC:` or `PREFIX:` differs from what the
 * scaffold would embed, read through the one decider in board-keys.ts.
 *
 * No criterion id is claimed here: #3842 serves none.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { spawnSync } from "child_process";

import { readBoardInputs } from "../lib/config-readers";
import { boardKeyDrift } from "../lib/conformity";
import { buildAdrAcceptedWorkflow } from "../lib/scaffold/adr-accepted-workflow";
import { activeSpecReading, boardKeyRepairs, expectedBoardKeys } from "../lib/scaffold/board-keys";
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
    }),
  );

const WORKFLOW_PATH = ".github/workflows/adr-accepted.yml";
const same = { engineSpec: SPEC_PATH, milestonePrefix: "Fleetglass" };

/** A consumer whose adr-accepted.yml embeds `embedded` while its config holds `config`. */
function consumer(config: unknown, embedded: { engineSpec: string | null; milestonePrefix: string | null }, extra: Record<string, string> = {}) {
  return tree({ [WORKFLOW_PATH]: workflowFor(embedded.engineSpec, embedded.milestonePrefix), ...extra }, config);
}

/** The same tree on the monolith layout: `.claude/rungate.json`, no `.claude/rungate/`. */
function monolithTree(files: Record<string, string>, config: unknown) {
  const t = tree(files, config);
  rmSync(join(t.root, ".claude", "rungate"), { recursive: true, force: true });
  writeFileSync(join(t.root, ".claude", "rungate.json"), JSON.stringify(config, null, 2));
  return t;
}

function violations(t: { root: string; cleanup: () => void }): string[] {
  try {
    return boardKeyDrift(t.root);
  } finally {
    t.cleanup();
  }
}

describe("#3842: the conformity suite refuses an adr-accepted.yml whose SPEC: or PREFIX: differs from what scaffold would embed", () => {
  test("agreeing workflow and config: no violation", () => {
    expect(violations(consumer({ project: "x", board: same }, same))).toEqual([]);
  });

  test("a key changed in the config without a re-scaffold is named, per key", () => {
    const prefix = violations(consumer({ project: "x", board: { ...same, milestonePrefix: "Renamed" } }, same));
    expect(prefix).toHaveLength(1);
    expect(prefix[0]).toMatch(/PREFIX: "Fleetglass".*"Renamed"/);
    const spec = violations(consumer({ project: "x", board: { ...same, engineSpec: "specs/ELSE.md" } }, same));
    expect(spec).toHaveLength(1);
    expect(spec[0]).toMatch(/SPEC: "specs\/FLEET-SPEC\.md".*specs\/ELSE\.md/);
  });

  test("a hand-written adr-accepted.yml rungate did not stamp is the consumer's, while a stamped one disagreeing with the same config is named", () => {
    const config = { project: "x", board: same };
    const handWritten = "name: ADR accepted\non: push\njobs:\n  place:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";
    expect(violations(tree({ [WORKFLOW_PATH]: handWritten }, config))).toEqual([]);
    expect(violations(consumer(config, { engineSpec: "specs/ELSE.md", milestonePrefix: "Other" }))).toHaveLength(2);
  });

  test("a project with no adr-accepted.yml is not this check's business", () => {
    expect(violations(tree({}, { project: "x" }))).toEqual([]);
  });

  test("keys unset, one spec active, empty embed: scaffold would fill both, so the stale workflow is named and the fix it promises holds", () => {
    const v = violations(consumer({ project: "x" }, { engineSpec: null, milestonePrefix: null }, { [SPEC_PATH]: ACTIVE("Fleetglass") }));
    expect(v).toHaveLength(2);
    expect(v[0]).toMatch(/SPEC: ""/);
    expect(v[0]).toContain(SPEC_PATH);
    expect(v[1]).toContain("Fleetglass");
  });

  test("keys unset and scaffold cannot choose (several active specs, none, or a spec that will not read): nothing to refuse, scaffold names the keys OWED itself", () => {
    const empty = { engineSpec: null, milestonePrefix: null };
    const many = { [SPEC_PATH]: ACTIVE("Fleetglass"), "specs/OTHER-SPEC.md": ACTIVE("Other") };
    expect(violations(consumer({ project: "x" }, empty, many))).toEqual([]);
    expect(violations(consumer({ project: "x" }, empty))).toEqual([]);
    // an active spec with no prefix reads UNMEASURED: scaffold writes neither key
    expect(violations(consumer({ project: "x" }, empty, { [SPEC_PATH]: spec("board:\n  scope: active\n") }))).toEqual([]);
  });

  test("board.engineSpec names a spec that is not the active one: scaffold embeds the configured path and an empty prefix, so that embed agrees and a stale one does not", () => {
    const config = { project: "x", board: { engineSpec: "specs/ELSE.md" } };
    const active = { [SPEC_PATH]: ACTIVE("Fleetglass") };
    expect(violations(consumer(config, { engineSpec: "specs/ELSE.md", milestonePrefix: null }, active))).toEqual([]);
    const stale = violations(consumer(config, { engineSpec: "specs/OLD.md", milestonePrefix: null }, active));
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatch(/SPEC: "specs\/OLD\.md".*specs\/ELSE\.md/);
  });

  test("a simple monolith is never rewritten, so its unset keys embed empty and an empty embed agrees", () => {
    const t = monolithTree({ [WORKFLOW_PATH]: workflowFor(null, null), [SPEC_PATH]: ACTIVE("Fleetglass") }, { project: "x" });
    expect(violations(t)).toEqual([]);
  });

  test("a monolith that scaffold splits (it holds roles, hooks or compliance) is rewritten, so an empty embed is stale", () => {
    const t = monolithTree({ [WORKFLOW_PATH]: workflowFor(null, null), [SPEC_PATH]: ACTIVE("Fleetglass") }, { project: "x", roles: {} });
    const v = violations(t);
    expect(v).toHaveLength(2);
    expect(v[0]).toContain(SPEC_PATH);
  });

  test("a config that will not parse is UNMEASURED and named, never an agreement", () => {
    const t = tree({ [WORKFLOW_PATH]: workflowFor(null, null) }, { project: "x" });
    writeFileSync(join(t.root, ".claude", "rungate", "config.json"), "{ not json");
    const v = violations(t);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/^UNMEASURED: .*could not be read/);
  });

  test("one decider: expectedBoardKeys equals what readBoardInputs reads after a real scaffold, over every reading and config shape", () => {
    const fixtures: { files: Record<string, string>; config: Record<string, unknown>; monolith?: boolean }[] = [
      { files: { [SPEC_PATH]: ACTIVE("Fleetglass") }, config: { project: "x", roles: {} }, monolith: true },
      { files: { [SPEC_PATH]: ACTIVE("Fleetglass") }, config: { project: "x" }, monolith: true },
      { files: {}, config: { project: "x" } },
      { files: { [SPEC_PATH]: ACTIVE("Fleetglass") }, config: { project: "x" } },
      { files: { [SPEC_PATH]: ACTIVE("Fleetglass") }, config: { project: "x", board: { milestonePrefix: "Mine" } } },
      { files: { [SPEC_PATH]: ACTIVE("Fleetglass") }, config: { project: "x", board: { engineSpec: "specs/ELSE.md" } } },
      { files: { [SPEC_PATH]: ACTIVE("Fleetglass") }, config: { project: "x", board: { engineSpec: `./${SPEC_PATH}`, milestonePrefix: " Fleetglass " } } },
      { files: { [SPEC_PATH]: ACTIVE("Fleetglass"), "specs/OTHER-SPEC.md": ACTIVE("Other") }, config: { project: "x" } },
      { files: { [SPEC_PATH]: spec("board:\n  scope: active\n") }, config: { project: "x" } },
      { files: { [SPEC_PATH]: ACTIVE("Fleetglass") }, config: { project: "x", board: { engineSpec: 7 } } },
      { files: { [SPEC_PATH]: ACTIVE("Fleetglass") }, config: { project: "x", board: "nope" } },
    ];
    for (const { files, config, monolith } of fixtures) {
      const t = monolith ? monolithTree(files, config) : tree(files, config);
      try {
        const predicted = expectedBoardKeys(t.root);
        generateOrAuditProjectHarness(t.root, []);
        const after = readBoardInputs(t.root);
        expect({ engineSpec: predicted.engineSpec, milestonePrefix: predicted.milestonePrefix }).toEqual({
          engineSpec: after.engineSpec,
          milestonePrefix: after.milestonePrefix,
        });
      } finally {
        t.cleanup();
      }
    }
  });

  test("the check, run as a test the way the generated suite runs it, goes red on drift and green without it", () => {
    const run = (config: typeof same) => {
      const t = consumer({ project: "x", board: config }, same);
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
    expect(ok.out).toMatch(/\b1 pass\b/); // the check ran: a green on a test that never loaded proves nothing
    expect(ok.code).toBe(0);
    const red = run({ ...same, milestonePrefix: "Renamed" });
    expect(red.out).toMatch(/BOARD-KEYS-1/);
    expect(red.code).not.toBe(0);
  });
});
