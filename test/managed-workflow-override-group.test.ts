/**
 * Covers SC-2716 (BOARD-FLOW-SPEC.md), #5013.
 *
 * A consumer that keeps its own workflow-level `concurrency:` through
 * `ci.workflowOverrides` and is re-scaffolded onto a generator that puts a
 * group of the same name on a JOB gets a workflow GitHub fails in 0 s with no
 * runner (deadlock check: the same group name at workflow and job level).
 * The scaffold wrote that file with no warning; it must refuse instead, and
 * name the file and the group.
 *
 * Break-it evidence: with `keptGroupCollisions` short-circuited to `return []`
 * the refusal case, the writeManagedFile case and the reading case fail (no
 * refusal, file written); the premise and the two no-refusal cases stay green.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildBoardReadyWorkflow } from "../lib/scaffold/board-ready-workflow";
import { keptGroupCollisions } from "../lib/scaffold/managed-workflow";
import { resolveManagedWrite, writeManagedFile } from "../lib/scaffold/steps";

const generated = buildBoardReadyWorkflow({
  runsOn: '"ubuntu-24.04"',
  checkout: "actions/checkout@v4",
  setupBun: "oven-sh/setup-bun@v2",
  setupBunWith: "          bun-version: latest",
  setupBunEnv: "",
  version: "0.8.70",
});

/** The generated file with a consumer's workflow-level block put before `jobs:`. */
function consumerFile(group: string, cancel = "false"): string {
  return generated.replace(
    /^jobs:$/m,
    `concurrency:\n  group: ${group}\n  cancel-in-progress: ${cancel}\n\njobs:`,
  );
}

const scratch = mkdtempSync(join(tmpdir(), "rungate-override-group-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("a kept workflow-level concurrency group that a generated job group reuses (#5013)", () => {
  test("the generated board-ready job group is the fixture's premise", () => {
    expect(generated).toMatch(/^ {4}concurrency:\n {6}group: .*'board-ready'/m);
    expect(generated).not.toMatch(/^concurrency:/m);
  });

  test("resolveManagedWrite refuses, naming the group and what to do", () => {
    const w = resolveManagedWrite(consumerFile("board-ready"), generated, ["concurrency"]);
    expect(w.refusal).not.toBeNull();
    expect(w.refusal).toContain("board-ready");
    expect(w.refusal).toContain("concurrency");
    expect(w.refusal).toContain("ci.workflowOverrides");
  });

  test("writeManagedFile throws with the file's label and writes nothing", () => {
    const dir = join(scratch, "wf");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "board-ready.yml");
    const before = consumerFile("board-ready");
    writeFileSync(path, before);
    expect(() =>
      writeManagedFile(path, generated, ".github/workflows/board-ready.yml", [], {
        workflowOverrides: ["concurrency"],
      }),
    ).toThrow(/\.github\/workflows\/board-ready\.yml:.*board-ready/s);
    expect(readFileSync(path, "utf-8")).toBe(before);
  });

  test("a kept group with a different name is the consumer's and is not refused", () => {
    const w = resolveManagedWrite(consumerFile("my-own-group"), generated, ["concurrency"]);
    expect(w.refusal).toBeNull();
  });

  test("a kept block that is not the harness's exact one is refused though no override names it", () => {
    const w = resolveManagedWrite(consumerFile("board-ready", "true"), generated, []);
    expect(w.refusal).not.toBeNull();
    expect(w.refusal).toContain("board-ready");
    expect(w.refusal).not.toContain("take \`concurrency\` out");
  });

  test("a consumer that did not keep the key is not refused: the block is withdrawn (#4883)", () => {
    const w = resolveManagedWrite(consumerFile("board-ready"), generated, []);
    expect(w.refusal).toBeNull();
  });

  test("keptGroupCollisions reads the merged text, whatever the config says", () => {
    expect(keptGroupCollisions(consumerFile("board-ready"))).toEqual(["board-ready"]);
    expect(keptGroupCollisions(consumerFile('"board-ready"'))).toEqual(["board-ready"]);
    expect(keptGroupCollisions(generated)).toEqual([]);
  });
});
