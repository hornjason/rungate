/**
 * ADR-047, SC-2845 (SPEC-TO-BOARD-PIPELINE-SPEC.md): the setup table's board and
 * label rows read what `rungate scaffold --board` writes, and scaffold-project
 * hands the flags to board-init. The board and label writes themselves are
 * proved in test/board-init.test.ts, against an in-memory board.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";

import { evaluateSteps, missingBoardKeys, readBoardBlock, readLabelNames, readSetup, SETUP_STEPS, type SetupContext } from "../lib/scaffold/setup-steps";
import { boardKeyProblem, boardSetupKeys, holdLabelsProblem, DEFAULT_HOLD_LABELS } from "../lib/board-init";
import { boardInitArgs } from "../lib/scaffold/board-step";
import type { HumanStepProbes, Reading, Run } from "../lib/scaffold/human-steps";

const read = <T>(value: T): Reading<T> => ({ kind: "READ", value });
const unmeasured = (why: string): Reading<never> => ({ kind: "UNMEASURED", why });
const FULL = { holdLabels: ["helm-hold"], engineSpec: "specs/P.md", milestonePrefix: "Engine", expediteLabel: "work-this-next", queueLabel: "engine" };
const ALL_LABELS = ["work-this-next", "helm-hold", "needs-criterion", "engine"];

const row = (key: string) => SETUP_STEPS.find(s => s.key === key)!;
const ctx = (over: Partial<SetupContext>): SetupContext =>
  ({ root: "/nowhere", human: { boardId: read("PVT_1") }, boardBlock: read(FULL), labels: read(ALL_LABELS), ...over }) as unknown as SetupContext;

describe("SC-2845: the board row reads the keys --board writes", () => {
  test("SC-2845: a board with every key set is MET", () => {
    expect(row("board").read(ctx({})).kind).toBe("MET");
  });

  test("SC-2845: each missing key is named, with the command that sets them", () => {
    const { queueLabel: _q, ...without } = FULL;
    const s = row("board").read(ctx({ boardBlock: read(without) }));
    expect(s).toMatchObject({ kind: "OWED" });
    expect((s as { command: string }).command).toContain("bunx rungate scaffold . --board new");
    expect((s as { command: string }).command).toContain("board.queueLabel");
    expect(missingBoardKeys(undefined)).toEqual(["holdLabels", "engineSpec", "milestonePrefix", "expediteLabel", "queueLabel"]);
    // An empty list is a decision (it holds nothing), so it is set.
    expect(missingBoardKeys({ ...FULL, holdLabels: [] })).toEqual([]);
    expect(boardSetupKeys({ ...FULL, holdLabels: [] }, { holdLabels: null, engineSpec: null, milestonePrefix: null })).toEqual({});
  });

  test("SC-2845: what the row calls missing, the writer fills (a blank key, a holdLabels that is no list of names)", () => {
    const ask = { holdLabels: null, engineSpec: "specs/P.md", milestonePrefix: "Engine" };
    const stuck = { ...FULL, engineSpec: "  " };
    expect(missingBoardKeys(stuck)).toEqual(["engineSpec"]);
    expect(boardSetupKeys(stuck, ask)).toEqual({ engineSpec: "specs/P.md" });
    expect(boardSetupKeys(FULL, ask)).toEqual({});
    // A non-string key (a number) is corrupt: step 5 reads it missing, the writer never overwrites it, and board-init refuses it (round 8).
    expect(missingBoardKeys({ ...FULL, queueLabel: 3 })).toEqual(["queueLabel"]);
    expect(boardSetupKeys({ ...FULL, queueLabel: 3 }, ask)).toEqual({});
    for (const k of ["expediteLabel", "queueLabel", "engineSpec", "milestonePrefix"]) {
      expect(boardKeyProblem({ ...FULL, [k]: 42 })).toContain(`board.${k}`);
      expect(boardSetupKeys({ ...FULL, [k]: 42 }, ask)[k]).toBeUndefined();
    }
    expect(boardKeyProblem(FULL)).toBeNull();
    expect(boardKeyProblem({ ...FULL, queueLabel: "  " })).toBeNull();
    // A holdLabels that is no list of names (a string, a blank entry) reads missing and is replaced, so step 5 cannot stay OWED under a writer that writes nothing.
    // A set holdLabels that is no list of names is refused before the writer runs, never rewritten.
    for (const bad of ["helm-hold", ["  "], ["mine", ""], [3]]) {
      const b = { ...FULL, holdLabels: bad };
      expect(missingBoardKeys(b)).toEqual(["holdLabels"]);
      expect(holdLabelsProblem(b)).not.toBeNull();
      expect(boardSetupKeys(b, ask)).toEqual({});
    }
  });

  test("SC-2845: a board block that could not be read is UNMEASURED, never MET", () => {
    expect(row("board").read(ctx({ boardBlock: unmeasured("corrupt") })).kind).toBe("UNMEASURED");
  });
});

describe("SC-2845: the labels row reads the repository's labels", () => {
  test("SC-2845: every label the board names being present is MET, compared case-insensitively", () => {
    expect(row("labels").read(ctx({ labels: read(ALL_LABELS.map(n => n.toUpperCase())) })).kind).toBe("MET");
  });

  test("SC-2845: a missing label is OWED and named", () => {
    const s = row("labels").read(ctx({ labels: read(ALL_LABELS.filter(n => n !== "engine")) }));
    expect(s.kind).toBe("OWED");
    expect((s as { command: string }).command).toContain("engine");
  });

  test("SC-2845: a hold label the config names is expected too", () => {
    const s = row("labels").read(ctx({ boardBlock: read({ ...FULL, holdLabels: ["stop"] }) }));
    expect((s as { command: string }).command).toContain("stop");
  });

  test("SC-2845: an unread label lookup is UNMEASURED; each label is asked for by name", () => {
    expect(row("labels").read(ctx({ labels: unmeasured("offline") })).kind).toBe("UNMEASURED");
    const answer = (labels: Record<string, string>, repoStatus = 0): Run => (_cmd, args) => {
      const path = args[1] ?? "";
      if (path === "repos/o/n") return { status: repoStatus, stdout: "o/n\n", stderr: repoStatus ? "gh: Not Found (HTTP 404)" : "" };
      const asked = decodeURIComponent(path.replace("repos/o/n/labels/", ""));
      const code = labels[asked];
      if (code === undefined) return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)\nsecond line" };
      return /^\d+$/.test(code) ? { status: 1, stdout: "", stderr: `gh: refused (HTTP ${code})` } : { status: 0, stdout: `${code}\n` };
    };
    // Present, even when GitHub answers in another case.
    expect(readLabelNames("o/n", ["a", "B"], answer({ a: "a", B: "b" }))).toEqual({ kind: "READ", value: ["a", "b"] });
    // A 404 is absent, once the repository itself answers.
    expect(readLabelNames("o/n", ["a", "b"], answer({ a: "a" }))).toEqual({ kind: "READ", value: ["a"] });
    // A 404 from a repository that does not answer is not an absent label.
    const unseen = readLabelNames("o/n", ["a"], answer({}, 1));
    expect(unseen.kind).toBe("UNMEASURED");
    expect((unseen as { why: string }).why).toContain("could not be read");
    // Any other refusal is UNMEASURED, naming the path and gh's first stderr line.
    const refused = readLabelNames("o/n", ["a"], answer({ a: "502" }));
    expect(refused.kind).toBe("UNMEASURED");
    expect((refused as { why: string }).why).toContain("repos/o/n/labels/a");
    expect((refused as { why: string }).why).toContain("HTTP 502");
    // An answer naming another label is not this label's presence.
    expect(readLabelNames("o/n", ["a"], answer({ a: "other" })).kind).toBe("UNMEASURED");
    // A stopped call and a gh that will not run.
    expect(readLabelNames("o/n", ["a"], () => ({ status: null, stdout: "" })).kind).toBe("UNMEASURED");
    expect(readLabelNames("o/n", ["a"], () => ({ status: 0, stdout: "", error: new Error("ENOENT") })).kind).toBe("UNMEASURED");
    // Nothing asked, nothing read.
    expect(readLabelNames("o/n", [], answer({}))).toEqual({ kind: "READ", value: [] });
  });

  test("SC-2845: readBoardBlock says absent, present, and unreadable apart", () => {
    const d = mkdtempSync(join(tmpdir(), "setup-board-flags-"));
    try {
      expect(readBoardBlock(d)).toEqual({ kind: "READ", value: undefined });
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("SC-2845: the labels row on a repository holding more labels than one page", () => {
  // 778 labels, as hornjason/rungate held on 2026-12-14: `gh label list` fills its 200-name page and stops.
  const REPO_LABELS = [...ALL_LABELS, "on hold", ...Array.from({ length: 773 }, (_, i) => `worker:lane-${i}`)];
  const BOARD = { ...FULL, holdLabels: ["on hold"] };

  const labelsRow = async (repoLabels: string[], over: { lookup?: (name: string) => { status: number; stderr: string } | null } = {}) => {
    const root = mkdtempSync(join(tmpdir(), "setup-board-flags-"));
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate.json"), JSON.stringify({ board: BOARD }));
    const asked: string[] = [];
    const run: Run = (cmd, args) => {
      if (cmd !== "gh") return { status: 0, stdout: "" };
      if (args[0] === "label") return { status: 0, stdout: JSON.stringify(repoLabels.slice(0, 200).map(name => ({ name }))) };
      const path = args[1] ?? "";
      if (args[0] === "api" && path.startsWith("repos/o/n/labels/")) {
        asked.push(path);
        const name = decodeURIComponent(path.slice("repos/o/n/labels/".length));
        const refused = over.lookup?.(name);
        if (refused) return { status: 1, stdout: "", stderr: refused.stderr };
        return repoLabels.some(l => l.toLowerCase() === name.toLowerCase())
          ? { status: 0, stdout: `${name}\n` }
          : { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      }
      return { status: 0, stdout: "" };
    };
    const human: HumanStepProbes = {
      slug: () => read("o/n"),
      boardId: () => read("PVT_1"),
      secret: async () => read(false),
      variable: async () => read(null),
      protection: async () => ({ branch: "main", contexts: [], unreadable: undefined } as never),
    };
    try {
      const c = await readSetup(root, { human, run, secretNames: async () => read(["X"]), trust: () => unmeasured("no record in this test") }, { tryToken: false });
      return { state: evaluateSteps(c).find(s => s.step.key === "labels")!.state, asked };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("SC-2845: every expected label present is MET, however many other labels the repository holds", async () => {
    const { state } = await labelsRow(REPO_LABELS);
    expect(state.kind).toBe("MET");
  });

  test("SC-2845: a label answered 404 is OWED and named", async () => {
    const { state } = await labelsRow(REPO_LABELS.filter(n => n !== "engine"));
    expect(state.kind).toBe("OWED");
    expect((state as { command: string }).command).toContain("# engine not on the repository");
  });

  test("SC-2845: a 401 on the lookup is UNMEASURED and names the status", async () => {
    const { state } = await labelsRow(REPO_LABELS, { lookup: () => ({ status: 1, stderr: "gh: Bad credentials (HTTP 401)" }) });
    expect(state.kind).toBe("UNMEASURED");
    expect((state as { why: string }).why).toContain("HTTP 401");
  });

  test("SC-2845: each expected label is asked for once, by its encoded name", async () => {
    const { asked } = await labelsRow(REPO_LABELS);
    expect([...asked].sort()).toEqual(
      ["repos/o/n/labels/engine", "repos/o/n/labels/helm-hold", "repos/o/n/labels/needs-criterion", "repos/o/n/labels/on%20hold", "repos/o/n/labels/work-this-next"].sort(),
    );
  });
});

describe("SC-2845: scaffold-project hands --board and --hold-labels to board-init", () => {
  const source = readFileSync(join(import.meta.dir, "..", "scripts", "scaffold-project.ts"), "utf8");
  const boardStepSource = readFileSync(join(import.meta.dir, "..", "lib", "scaffold", "board-step.ts"), "utf8");

  test("SC-2845: --board with no value is refused before anything is written", () => {
    const d = mkdtempSync(join(tmpdir(), "setup-board-flags-"));
    try {
      const r = spawnSync("bun", [join(import.meta.dir, "..", "scripts", "scaffold-project.ts"), d, "--board", "--fix"], { encoding: "utf8" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("--board needs `new` or a project id");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("SC-2845: the script runs board-init with --write and --keys-and-labels, and its exit code fails the run", () => {
    expect(source).toContain("await scaffoldBoardStep(projectPath, boardFlags, !fix)");
    expect(source).not.toContain('from "./board-init"'); // SC-2837: core runs it in its own process
    expect(boardStepSource).toContain('"--project-root", projectPath, "--write", "--keys-and-labels"');
    expect(boardInitArgs("/p", { kind: "on", board: "new", holdLabels: null } as never)).toEqual(["--project-root", "/p", "--write", "--keys-and-labels"]);
    expect(boardInitArgs("/p", { kind: "on", board: "PVT_1", holdLabels: ["a", "b"] } as never)).toEqual(["--project-root", "/p", "--write", "--keys-and-labels", "--board", "PVT_1", "--hold-labels=a,b"]);
    expect(source).toContain("boardExit !== 0");
    expect(source).toContain("[--board new|<project-id>] [--hold-labels[=a,b]]");
    // The flags' values are not the project path.
    expect(source).toContain("!boardValueAts.includes(i)");
  });
});
