/**
 * #2995: what counts as a workflow emitter is decided once, in
 * `scripts/census-routing.ts`'s `workflowEmitters`, from what each
 * `lib/scaffold/` declaration writes: workflow text in its literals, or a call
 * to a declaration that writes it. Not from its name. The walk and this suite
 * read that one decision.
 *
 * It replaced a regex over names (#2966) and this file's second regex over the
 * export universe, plus an excuse table, which re-checked the same vocabulary:
 * an emitter spelled outside it (`boardProjectRun`), or exported as
 * `export let`, `export class` or `export { x }`, routed no suite and left both
 * green.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { censusTestsFor, generatedWorkflowCensusSuites, workflowEmitters } from "../scripts/census-routing";

const REPO = join(import.meta.dir, "..");
const SELF = "test/census-emitter-shapes.test.ts";

/** A workflow job, as an emitter writes it. */
const LANE_YAML = "jobs:\\n  lane:\\n    runs-on: ubuntu-latest\\n    steps:\\n      - run: echo lane\\n";

/** A scratch tree holding `files`, and what the walk routes in it. */
function routedIn(files: Record<string, string>): string[] {
  const dir = mkdtempSync(join(tmpdir(), "rg-emitter-2995-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return generatedWorkflowCensusSuites(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A suite that imports `name` from `lib/scaffold/<file>` and calls only it. */
const caller = (name: string, file = "lane", call = `${name}()`) =>
  `import { ${name} } from "../lib/scaffold/${file}";\nexpect(${call}).toContain("runs-on");\n`;

describe("#2995: a workflow emitter is read by what it writes, in every export form", () => {
  test("a planted `export function emitBoardLane` returning a job, and a suite calling only it, is routed", () => {
    expect(
      routedIn({
        "lib/scaffold/lane.ts": `export function emitBoardLane(): string {\n  return "${LANE_YAML}";\n}\n`,
        "test/lane.test.ts": caller("emitBoardLane"),
      }),
    ).toEqual(["test/lane.test.ts"]);
  });

  test("the same emitter as `export let`, an export list, a class, a default export, and under another name by an alias or a re-export, is routed", () => {
    const impl = `const emitBoardLane = (): string => "${LANE_YAML}";\n`;
    const forms: Record<string, [Record<string, string>, string]> = {
      let: [{ "lib/scaffold/lane.ts": `export let emitBoardLane = (): string => "${LANE_YAML}";\n` }, "emitBoardLane"],
      list: [{ "lib/scaffold/lane.ts": `${impl}export { emitBoardLane };\n` }, "emitBoardLane"],
      class: [{ "lib/scaffold/lane.ts": `export class emitBoardLane {\n  render(): string {\n    return \`${LANE_YAML}\`;\n  }\n}\n` }, "emitBoardLane"],
      default: [{ "lib/scaffold/lane.ts": `${impl}export default emitBoardLane;\n` }, "emitBoardLane"],
      // Under a name only the export gives it, so only the export can be read.
      alias: [{ "lib/scaffold/lane.ts": `${impl}export { emitBoardLane as laneJob };\n` }, "laneJob"],
      reexport: [
        { "lib/scaffold/lane-impl.ts": `export ${impl}`, "lib/scaffold/lane.ts": `export { emitBoardLane as laneJob } from "./lane-impl";\n` },
        "laneJob",
      ],
    };
    for (const [form, [files, name]] of Object.entries(forms)) {
      expect(routedIn({ ...files, "test/lane.test.ts": caller(name) }), form).toEqual(["test/lane.test.ts"]);
    }
  });

  test("an export that only calls an emitter is one too, through a local helper, an import, a namespace, `export *` or a default import; one writing no workflow text is not", () => {
    const routed = routedIn({
      "lib/scaffold/lane.ts": `export function laneBody(): string {\n  return "${LANE_YAML}";\n}\n`,
      "lib/scaffold/wrap.ts":
        `import { laneBody } from "./lane";\n` +
        `function local(): string {\n  return laneBody();\n}\n` +
        `export function wrapLocal(): string {\n  return local();\n}\n` +
        `export const wrapImported = (): string => laneBody();\n` +
        // Workflow words in a comment and an object key, and a string that is not workflow text.
        `export function laneTitle(): string {\n  // runs-on: is how a job names its runner\n  const meta = { uses: "x" };\n  return "lane: runs on Mondays" + meta.uses;\n}\n`,
      // Each reaches `laneBody` one way only.
      "lib/scaffold/ns.ts": `import * as lane from "./lane.ts";\nexport const wrapNamespace = (): string => lane.laneBody();\n`,
      "lib/scaffold/star.ts": `export * from "./lane";\n`,
      "lib/scaffold/via.ts": `import { laneBody } from "./star";\nexport const viaStar = (): string => laneBody();\n`,
      "lib/scaffold/lane-default.ts": `export default function laneDefault(): string {\n  return "${LANE_YAML}";\n}\n`,
      "lib/scaffold/dflt.ts": `import body from "./lane-default";\nexport const viaDefault = (): string => body();\n`,
      "test/local.test.ts": caller("wrapLocal", "wrap"),
      "test/imported.test.ts": caller("wrapImported", "wrap"),
      "test/namespace.test.ts": caller("wrapNamespace", "ns"),
      "test/star.test.ts": caller("viaStar", "via"),
      "test/default.test.ts": caller("viaDefault", "dflt"),
      "test/title.test.ts": caller("laneTitle", "wrap"),
    });
    expect(routed).toEqual(["test/default.test.ts", "test/imported.test.ts", "test/local.test.ts", "test/namespace.test.ts", "test/star.test.ts"]);
  });

  test("a step's shell is workflow text too: `boardProjectRun` is read as an emitter on this tree", () => {
    const emitters = workflowEmitters(REPO);
    expect(emitters.length, "the decision read no emitter on this tree").toBeGreaterThan(15);
    for (const name of ["boardProjectRun", "buildReviewRunStep", "buildShardMarkerSteps", "createCiWorkflows", "globalToolInstallStep"]) {
      expect(emitters, name).toContain(name);
    }
  });

  test("every emitter the decision reads on this tree routes a suite that calls it", () => {
    const emitters = workflowEmitters(REPO);
    expect(emitters.length, "the decision read no emitter on this tree, so this asserted nothing").toBeGreaterThan(15);
    const dir = mkdtempSync(join(tmpdir(), "rg-emitter-2995-all-"));
    try {
      cpSync(join(REPO, "lib", "scaffold"), join(dir, "lib", "scaffold"), { recursive: true });
      mkdirSync(join(dir, "test"));
      for (const n of emitters) writeFileSync(join(dir, `test/${n}.test.ts`), `const out = ${n}(x);\n`);
      const routed = generatedWorkflowCensusSuites(dir);
      expect(emitters.filter(n => !routed.includes(`test/${n}.test.ts`)), "these emitters are not read by the walk").toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("this suite is routed for a change under lib/scaffold, the only change that can turn it red", () => {
    for (const path of ["lib/scaffold/steps.ts", "lib/scaffold/a-new-emitter.ts"]) {
      expect(censusTestsFor([{ path, status: "M", added: [], removed: [] } as never]).tests, path).toContain(SELF);
    }
  });
});
