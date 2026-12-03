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

  // #3029: forms the hand-written resolver had no reading for. The checker
  // resolves each, so each routes the suite that calls only it.
  test("#3029: a namespace, an `import x =` alias, an `export import`, a dynamic import and a shorthand property each lead to their emitter", () => {
    const body = `export function laneBody(): string {\n  return "${LANE_YAML}";\n}\nexport const laneTitle = (): string => "a title";\n`;
    const routed = routedIn({
      "lib/scaffold/lane-body.ts": body,
      "lib/scaffold/space.ts": `export namespace Lane {\n  export const job = (): string => "${LANE_YAML}";\n}\n`,
      "lib/scaffold/alias.ts": `import * as lane from "./lane-body";\nimport body = lane.laneBody;\nexport const viaAlias = (): string => body();\n`,
      "lib/scaffold/member.ts": `import { Lane } from "./space";\nexport import laneJob = Lane.job;\n`,
      "lib/scaffold/dynamic.ts": `export const viaDynamic = async (): Promise<string> => (await import("./lane-body")).laneBody();\n`,
      "lib/scaffold/parts.ts": `import { laneBody } from "./lane-body";\nexport const laneParts = () => ({ laneBody });\n`,
      // Review round 2 of PR #3052: a literal relative require() reaches its module, as import() does.
      "lib/scaffold/required.ts": `export const viaRequire = (): string => require("./lane-body").laneBody();\n`,
      // The controls: an alias to a member that writes no workflow text, and a
      // dynamic import of a module none of whose exports writes any.
      "lib/scaffold/quiet.ts": `export const note = (): string => "a note";\n`,
      "lib/scaffold/alias-title.ts": `import * as lane from "./lane-body";\nimport title = lane.laneTitle;\nexport const viaTitleAlias = (): string => title();\n`,
      "lib/scaffold/dynamic-quiet.ts": `export const viaQuiet = async (): Promise<string> => (await import("./quiet")).note();\n`,
      "test/space.test.ts": `import { Lane } from "../lib/scaffold/space";\nexpect(Lane.job()).toContain("runs-on");\n`,
      "test/alias.test.ts": caller("viaAlias", "alias"),
      "test/member.test.ts": caller("laneJob", "member"),
      "test/dynamic.test.ts": caller("viaDynamic", "dynamic"),
      // Names only `laneParts`: `laneBody` is an emitter's name too, and would route it by its text.
      "test/parts.test.ts": caller("laneParts", "parts", "Object.keys(laneParts())"),
      "test/required.test.ts": caller("viaRequire", "required"),
      "test/alias-title.test.ts": caller("viaTitleAlias", "alias-title"),
      "test/dynamic-quiet.test.ts": caller("viaQuiet", "dynamic-quiet"),
    });
    expect(routed).toEqual(["test/alias.test.ts", "test/dynamic.test.ts", "test/member.test.ts", "test/parts.test.ts", "test/required.test.ts", "test/space.test.ts"]);
  });

  test("#3029: a suite that takes the default through a namespace it destructures or rebinds is routed", () => {
    const lane = `export default (): string => "${LANE_YAML}";\nexport const laneTitle = (): string => "a title";\n`;
    const suites: Record<string, string> = {
      destructured: `import * as lane from "../lib/scaffold/lane";\nconst { default: body } = lane;\nexpect(body()).toContain("runs-on");\n`,
      rebound: `import * as lane from "../lib/scaffold/lane";\nconst mod = lane;\nexpect(mod.default()).toContain("runs-on");\n`,
    };
    for (const [form, suite] of Object.entries(suites)) {
      expect(routedIn({ "lib/scaffold/lane.ts": lane, "test/lane.test.ts": suite }), form).toEqual(["test/lane.test.ts"]);
    }
  });

  // Review round 1 of PR #3052: a namespace's member named in a type or by
  // index was read as the whole namespace, and a top-level statement other
  // than a declaration was not read at all.
  test("#3029: a namespace member in a type or read by index is that member, not the namespace", () => {
    const routed = routedIn({
      "lib/scaffold/lane-body.ts": `export function laneBody(): string {\n  return "${LANE_YAML}";\n}\nexport const laneTitle = (): string => "a title";\nexport interface Opts {\n  name: string;\n}\n`,
      "lib/scaffold/typed.ts": `import * as lane from "./lane-body";\nexport function describeLane(o: lane.Opts): string {\n  return "x" + o.name;\n}\n`,
      "lib/scaffold/indexed.ts": `import * as lane from "./lane-body";\nexport const viaIndex = (): string => lane["laneBody"]();\nexport const viaIndexTitle = (): string => lane["laneTitle"]();\n`,
      "test/typed.test.ts": caller("describeLane", "typed"),
      "test/indexed.test.ts": caller("viaIndex", "indexed"),
      "test/indexed-title.test.ts": caller("viaIndexTitle", "indexed"),
    });
    expect(routed).toEqual(["test/indexed.test.ts"]);
  });

  test("#3029: a top-level statement that stores an emitter in a declaration makes that declaration one", () => {
    const routed = routedIn({
      "lib/scaffold/lane-body.ts": `export function laneBody(): string {\n  return "${LANE_YAML}";\n}\n`,
      "lib/scaffold/registry.ts":
        `import { laneBody } from "./lane-body";\n` +
        `export const registry: Record<string, () => string> = {};\n` +
        `registry.lane = laneBody;\n`,
      // The control, in a file of its own so its import path names no emitter:
      // a statement that stores no workflow text.
      "lib/scaffold/notes.ts":
        `import { laneBody } from "./lane-body";\n` +
        `export const notes: Record<string, () => string> = {};\n` +
        `notes.first = (): string => "a note";\n` +
        `if (laneBody.length > 99) console.log("long");\n`,
      "test/registry.test.ts": `import { registry } from "../lib/scaffold/registry";\nexpect(registry.lane()).toContain("runs-on");\n`,
      "test/notes.test.ts": `import { notes } from "../lib/scaffold/notes";\nexpect(notes.first()).toBe("a note");\n`,
    });
    expect(routed).toEqual(["test/registry.test.ts"]);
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

  // #3029: what the checker still cannot resolve is said by file and line.
  // Each planted line below is one such node; a type, a plain export and a
  // package import that no export passes on are not.
  test("a node the decision cannot read is named as UNMEASURED by file and line, never dropped; this tree has none", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-emitter-2995-unread-"));
    try {
      mkdirSync(join(dir, "lib", "scaffold"), { recursive: true });
      mkdirSync(join(dir, "test"));
      writeFileSync(join(dir, "lib", "scaffold", "lane.ts"), `export const laneBody = (): string => "${LANE_YAML}";\n`);
      writeFileSync(
        join(dir, "lib", "scaffold", "odd.ts"),
        [
          `import { join } from "path";`,
          `export { renderLane } from "lane-package";`,
          `export * from "lane-package";`,
          `import { renderMissing } from "./missing";`,
          `import { nothing } from "./lane";`,
          `import * as lane from "./lane";`,
          `export const viaMissing = (): string => renderMissing() + join("a", "b");`,
          `export const viaNothing = (): string => nothing();`,
          `export const viaNoMember = (): string => lane.noMember();`,
          `export const viaGone = async (): Promise<string> => (await import("./gone")).x();`,
          `export type LaneName = string;`,
          `export const plain = (): string => "a note";`,
        ].join("\n"),
      );
      writeFileSync(join(dir, "lib", "scaffold", "broken.ts"), `export const fine = 1;\nexport const broken = (: string => "x";\n`);
      // Review round 1 of PR #3052: an import is checked whether or not a
      // declaration uses it, and a bare path that is no package is not one.
      writeFileSync(
        join(dir, "lib", "scaffold", "imports.ts"),
        [
          `import "./gone";`,
          `import { unused } from "./gone-too";`,
          `import { laneBody } from "lib/scaffold/lane";`,
          `import { quiet } from "./lane";`,
          `import type { Shape } from "./gone-types";`,
          `export const viaBare = (): string => laneBody();`,
        ].join("\n"),
      );
      // Review round 2 of PR #3052: a module named at run time, and a
      // require() of a file the program does not hold, cannot be followed.
      writeFileSync(
        join(dir, "lib", "scaffold", "runtime.ts"),
        [
          `const LANE = "./lane";`,
          `export const viaLane = async (): Promise<string> => (await import(LANE)).laneBody();`,
          `export const load = (p: string) => import(p);`,
          `export const viaRequire = (): string => require("../lane-yaml").renderLane();`,
          `export const viaFs = (): string => require("fs").readFileSync("x", "utf-8");`,
          `export const viaNamed = (p: string): string => require(p).render();`,
        ].join("\n"),
      );
      const unread = scaffoldEmitters(dir).unread;
      const at = (line: string) => unread.find(u => u.startsWith(`${line} `)) ?? "";
      expect(at("lib/scaffold/odd.ts:2"), unread.join("\n")).toContain('"lane-package"');
      expect(at("lib/scaffold/odd.ts:3"), unread.join("\n")).toContain('"lane-package"');
      expect(at("lib/scaffold/odd.ts:4"), unread.join("\n")).toContain('"./missing"');
      expect(at("lib/scaffold/odd.ts:5"), unread.join("\n")).toContain("`nothing`");
      expect(at("lib/scaffold/odd.ts:9"), unread.join("\n")).toContain("`noMember`");
      expect(at("lib/scaffold/odd.ts:10"), unread.join("\n")).toContain('"./gone"');
      expect(at("lib/scaffold/broken.ts:2"), unread.join("\n")).toContain("does not parse");
      expect(at("lib/scaffold/imports.ts:1"), unread.join("\n")).toContain('"./gone"');
      expect(at("lib/scaffold/imports.ts:2"), unread.join("\n")).toContain('"./gone-too"');
      expect(at("lib/scaffold/imports.ts:3"), unread.join("\n")).toContain('"lib/scaffold/lane"');
      expect(at("lib/scaffold/imports.ts:4"), unread.join("\n")).toContain("`quiet`");
      expect(at("lib/scaffold/runtime.ts:2"), unread.join("\n")).toContain("`LANE`");
      expect(at("lib/scaffold/runtime.ts:3"), unread.join("\n")).toContain("`p`");
      expect(at("lib/scaffold/runtime.ts:4"), unread.join("\n")).toContain('"../lane-yaml"');
      expect(at("lib/scaffold/runtime.ts:6"), unread.join("\n")).toContain("`p`");
      expect(unread.length, unread.join("\n")).toBe(15);
      // The command says so, beside the command it prints, for a change under lib/scaffold.
      const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-C", dir, ...args], { encoding: "utf-8" });
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "base");
      const r = spawnSync("bun", [join(REPO, "scripts", "census-routing.ts"), "--root", dir, "--base", "HEAD"], { encoding: "utf-8" });
      for (const line of ["odd.ts:2", "odd.ts:3", "odd.ts:4", "odd.ts:5", "odd.ts:9", "odd.ts:10", "broken.ts:2", "runtime.ts:2", "runtime.ts:4"]) {
        expect(r.stderr, line).toContain(`census-routing: UNMEASURED — lib/scaffold/${line} `);
      }
      // A file outside lib/scaffold that the decision reaches is read too, so
      // a change confined to it says what it left unread.
      writeFileSync(join(dir, "lib", "lane-yaml.ts"), `export const renderLane = (): string => "${LANE_YAML}";\n`);
      writeFileSync(join(dir, "lib", "scaffold", "build.ts"), `import { renderLane } from "../lane-yaml";\nexport const buildLane = (): string => renderLane();\n`);
      git("add", "-A");
      git("commit", "-q", "-m", "tree");
      writeFileSync(join(dir, "lib", "lane-yaml.ts"), `import { gone } from "./gone";\nexport const renderLane = (): string => gone();\n`);
      const reached = spawnSync("bun", [join(REPO, "scripts", "census-routing.ts"), "--root", dir, "--base", "HEAD"], { encoding: "utf-8" });
      expect(reached.stderr).toContain("census-routing: UNMEASURED — lib/lane-yaml.ts:1 ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(scaffoldEmitters(REPO).unread, "a node in lib/scaffold, or a file it reaches, the decision does not read").toEqual([]);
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
      // lib/scaffold/human-steps.ts reaches the security-review generator through lib/branch-protection.ts, so that file must be readable too.
      for (const f of ["branch-protection.ts", "github.ts", "config-loader.ts", "verified-push.ts"]) cpSync(join(REPO, "lib", f), join(dir, "lib", f));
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
