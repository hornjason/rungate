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
import { keptGroupCollisions, mergeManagedWorkflow } from "../lib/scaffold/managed-workflow";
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

// ---------------------------------------------------------------------------
// #5038: a declined top-level key the consumer does not have.
//
// The notice that stands in for it is written at the end of the file, after
// whatever top-level section the consumer keeps last. Its own previous copy is
// stripped before parsing and the blank line above it stays with that section,
// so a blank line pushed again beside the notice made every run add one. A
// consumer's pin-bump pull request (asaCommandCenter, 0.8.71) re-scaffolded on
// every push and grew 37 of them.
//
// Break-it evidence: with the `while (…pop())` line of the declined-key branch
// in `mergeManagedWorkflowRecording` deleted, both cases below fail (one more
// blank line per run; 37 blank lines stay 37).
// ---------------------------------------------------------------------------

const DECLINED = ["concurrency"];
const NOTICE_PREFIX = "# rungate: ci.workflowOverrides in .claude/rungate/config.json declares this key";

const declinedGenerated = [
  "name: Gates",
  "",
  "on:",
  "  pull_request:",
  "",
  "concurrency:",
  "  group: gates-${{ github.ref }}",
  "  cancel-in-progress: true",
  "",
  "jobs:",
  "  gates:",
  '    runs-on: "ubuntu-24.04"',
  "    steps:",
  "      - run: echo ok",
  "",
  "permissions:",
  "  contents: read",
  "",
].join("\n");

/** What a consumer who declined `concurrency` and keeps `permissions:` last has: no block of its own. */
const declinedConsumer = declinedGenerated.replace(/^concurrency:\n {2}group:.*\n {2}cancel-in-progress:.*\n\n/m, "");

function blankRunAboveNotice(text: string): number {
  const lines = text.split("\n");
  const at = lines.findIndex(l => l.startsWith(NOTICE_PREFIX));
  let n = 0;
  while (at - 1 - n >= 0 && lines[at - 1 - n] === "") n++;
  return n;
}

describe("a declined top-level key the consumer does not have writes one notice and no more blank lines (#5038)", () => {
  test("the premise: the consumer's file has no concurrency block and the notice goes after permissions", () => {
    expect(declinedConsumer).not.toMatch(/^concurrency:/m);
    const once = mergeManagedWorkflow(declinedConsumer, declinedGenerated, DECLINED);
    expect(once).toContain(NOTICE_PREFIX);
    expect(once.indexOf(NOTICE_PREFIX)).toBeGreaterThan(once.indexOf("permissions:"));
    expect(blankRunAboveNotice(once)).toBe(1);
  });

  test("a second and a third run over a run's own output change no byte", () => {
    const once = mergeManagedWorkflow(declinedConsumer, declinedGenerated, DECLINED);
    const twice = mergeManagedWorkflow(once, declinedGenerated, DECLINED);
    const thrice = mergeManagedWorkflow(twice, declinedGenerated, DECLINED);
    expect(twice).toBe(once);
    expect(thrice).toBe(once);
  });

  test("37 blank lines above the notice come back to the layout a fresh run writes", () => {
    const once = mergeManagedWorkflow(declinedConsumer, declinedGenerated, DECLINED);
    const grown = once.replace(`\n\n${NOTICE_PREFIX}`, `\n${"\n".repeat(37)}${NOTICE_PREFIX}`);
    expect(blankRunAboveNotice(grown)).toBe(37);
    expect(mergeManagedWorkflow(grown, declinedGenerated, DECLINED)).toBe(once);
  });

  test("a run that does not decline the key writes the block and no notice, and its blank lines are unchanged", () => {
    const merged = mergeManagedWorkflow(declinedConsumer, declinedGenerated, []);
    expect(merged).not.toContain(NOTICE_PREFIX);
    expect(merged).toMatch(/^concurrency:/m);
    expect(mergeManagedWorkflow(merged, declinedGenerated, [])).toBe(merged);
  });
});

describe("a declined key next to a key the consumer is missing too (#5038)", () => {
  // `permissions:` is in the generator and not yet in the consumer's file, so this run
  // appends it, and the notice must already stand where the next run will put it.
  const consumerWithoutBoth = declinedConsumer.replace(/\npermissions:\n {2}contents: read\n/, "");

  test("the premise: the consumer has neither key", () => {
    expect(consumerWithoutBoth).not.toMatch(/^permissions:/m);
    expect(consumerWithoutBoth).not.toMatch(/^concurrency:/m);
  });

  test("the notice is written after the appended key, and a second run changes no byte", () => {
    const once = mergeManagedWorkflow(consumerWithoutBoth, declinedGenerated, DECLINED);
    expect(once.indexOf(NOTICE_PREFIX)).toBeGreaterThan(once.indexOf("permissions:"));
    expect(mergeManagedWorkflow(once, declinedGenerated, DECLINED)).toBe(once);
  });
});
