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
import { spawnSync } from "child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { censusTestsFor, generatedWorkflowCensusSuites, scaffoldEmitters, workflowEmitters } from "../scripts/census-routing";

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

  // Review round 1 of PR #3017: the export forms and references the first
  // walk let fall through, each the only route to its emitter.
  test("a default export in any form is read, and a suite importing it under any local name is routed", () => {
    const defaultImport = (local: string) => `import ${local} from "../lib/scaffold/lane";\nexpect(${local}()).toContain("runs-on");\n`;
    const forms: Record<string, string> = {
      anonymous: `export default function (): string {\n  return "${LANE_YAML}";\n}\n`,
      arrow: `export default (): string => "${LANE_YAML}";\n`,
      object: `export default { render: (): string => "${LANE_YAML}" };\n`,
      // Named where it is declared, imported as something else, so the name is no route.
      named: `export default function laneDefault(): string {\n  return "${LANE_YAML}";\n}\n`,
    };
    for (const [form, text] of Object.entries(forms)) {
      expect(routedIn({ "lib/scaffold/lane.ts": text, "test/lane.test.ts": defaultImport("body") }), form).toEqual(["test/lane.test.ts"]);
    }
    // The control: a default export that writes no workflow text routes nothing.
    expect(routedIn({ "lib/scaffold/lane.ts": `export default (): string => "a note";\n`, "test/lane.test.ts": defaultImport("body") })).toEqual([]);
    // Review round 2 of PR #3017: the default reached through a named, namespace or dynamic import.
    const suites: Record<string, string> = {
      braced: `import { default as body } from "../lib/scaffold/lane";\nexpect(body()).toContain("runs-on");\n`,
      namespace: `import * as lane from "../lib/scaffold/lane";\nexpect(lane.default()).toContain("runs-on");\n`,
      dynamic: `const lane = await import("../lib/scaffold/lane");\nexpect(lane.default()).toContain("runs-on");\n`,
    };
    for (const [form, suite] of Object.entries(suites)) {
      expect(routedIn({ "lib/scaffold/lane.ts": forms.arrow!, "test/lane.test.ts": suite }), form).toEqual(["test/lane.test.ts"]);
    }
    // The control: a namespace whose suite reads only another export, not the default, is not routed for it.
    expect(
      routedIn({
        "lib/scaffold/lane.ts": `${forms.arrow!}export const laneTitle = (): string => "a title";\n`,
        "test/lane.test.ts": `import * as lane from "../lib/scaffold/lane";\nexpect(lane.laneTitle()).toBe("a title");\n`,
      }),
    ).toEqual([]);
  });

  test("a namespace reached as a whole, re-exported with `export * as`, or destructured, still leads to its emitter", () => {
    const routed = routedIn({
      "lib/scaffold/lane.ts": `export function laneBody(): string {\n  return "${LANE_YAML}";\n}\nexport const laneTitle = (): string => "a title";\n`,
      "lib/scaffold/bag.ts": `import * as lane from "./lane";\nexport const viaBag = (): string => {\n  const bag = lane;\n  return bag.laneBody();\n};\n`,
      "lib/scaffold/destructured.ts": `import * as lane from "./lane";\nexport const viaDestructured = (): string => {\n  const { laneBody } = lane;\n  return laneBody();\n};\n`,
      "lib/scaffold/ns.ts": `export * as laneNs from "./lane";\n`,
      "lib/scaffold/via-ns.ts": `import { laneNs } from "./ns";\nexport const viaReexportedNs = (): string => laneNs.laneBody();\n`,
      // Review round 2 of PR #3017: a namespace import re-exported by an export list.
      "lib/scaffold/bundle.ts": `import * as lane from "./lane";\nexport { lane };\n`,
      "lib/scaffold/via-bundle.ts": `import { lane } from "./bundle";\nexport const viaBundle = (): string => lane.laneBody();\n`,
      // A property of the namespace that writes no workflow text is not an emitter.
      "lib/scaffold/title.ts": `import * as lane from "./lane";\nexport const viaTitle = (): string => lane.laneTitle();\n`,
      "test/bag.test.ts": caller("viaBag", "bag"),
      "test/destructured.test.ts": caller("viaDestructured", "destructured"),
      "test/via-ns.test.ts": caller("viaReexportedNs", "via-ns"),
      "test/via-bundle.test.ts": caller("viaBundle", "via-bundle"),
      "test/title.test.ts": caller("viaTitle", "title"),
    });
    expect(routed).toEqual(["test/bag.test.ts", "test/destructured.test.ts", "test/via-bundle.test.ts", "test/via-ns.test.ts"]);
  });

  test("an import from outside lib/scaffold is followed; an export there is not itself in the decision", () => {
    const routed = routedIn({
      "lib/lane-yaml.ts": `export function renderLane(): string {\n  return "${LANE_YAML}";\n}\n`,
      "lib/scaffold/lane.ts": `import { renderLane } from "../lane-yaml";\nexport function buildLane(): string {\n  return renderLane();\n}\n`,
      "test/build.test.ts": caller("buildLane"),
      // Its own change routes through its own suites; this row is for lib/scaffold.
      "test/render.test.ts": `import { renderLane } from "../lib/lane-yaml";\nexpect(renderLane()).toContain("runs-on");\n`,
    });
    expect(routed).toEqual(["test/build.test.ts"]);
  });

  test("a bare `- run:` step is workflow text, and so is any variable the runner sets for a step's shell", () => {
    expect(
      routedIn({ "lib/scaffold/lane.ts": `export const runStep = (): string => "      - run: bun test";\n`, "test/lane.test.ts": caller("runStep") }),
    ).toEqual(["test/lane.test.ts"]);
    // Review round 2 of PR #3017: `$GITHUB_REPOSITORY`, as lib/scaffold/adr-accepted-workflow.ts uses it.
    for (const v of ["$GITHUB_REPOSITORY", "${GITHUB_SHA}", "$RUNNER_OS"]) {
      expect(
        routedIn({ "lib/scaffold/lane.ts": `export const repoStep = (): string => 'gh issue list -R "${v}"';\n`, "test/lane.test.ts": caller("repoStep") }),
        v,
      ).toEqual(["test/lane.test.ts"]);
    }
    // The control: a name that is not the runner's is not workflow text.
    expect(
      routedIn({ "lib/scaffold/lane.ts": `export const note = (): string => "set $GITHUBX before you run it";\n`, "test/lane.test.ts": caller("note") }),
    ).toEqual([]);
  });

  test("an export form the walk cannot read is named as UNMEASURED, never dropped; this tree has none", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-emitter-2995-unread-"));
    try {
      mkdirSync(join(dir, "lib", "scaffold"), { recursive: true });
      mkdirSync(join(dir, "test"));
      writeFileSync(
        join(dir, "lib", "scaffold", "odd.ts"),
        [
          `export namespace Lane {\n  export const job = "${LANE_YAML}";\n}`,
          `export { renderLane } from "lane-package";`,
          `export type LaneName = string;`,
          `export const plain = (): string => "a note";`,
        ].join("\n"),
      );
      const unread = scaffoldEmitters(dir).unread;
      expect(unread.length, unread.join("\n")).toBe(2);
      expect(unread.find(u => u.startsWith("lib/scaffold/odd.ts:1 ")) ?? "").toContain("ModuleDeclaration");
      expect(unread.find(u => u.startsWith("lib/scaffold/odd.ts:4 ")) ?? "").toContain('"lane-package"');
      // The command says so, beside the command it prints, for a change under lib/scaffold.
      const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-C", dir, ...args], { encoding: "utf-8" });
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "base");
      const r = spawnSync("bun", [join(REPO, "scripts", "census-routing.ts"), "--root", dir, "--base", "HEAD"], { encoding: "utf-8" });
      expect(r.stderr).toContain("census-routing: UNMEASURED — lib/scaffold/odd.ts:1 ");
      expect(r.stderr).toContain("census-routing: UNMEASURED — lib/scaffold/odd.ts:4 ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(scaffoldEmitters(REPO).unread, "an export form in lib/scaffold the emitter walk does not read").toEqual([]);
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
