/**
 * A fresh scaffold must pass its own PKG-2 check (#3816, SC-73). This file covers
 * the `scripts.test` field only: PKG-2 also needs `"type": "module"`, which the scaffold
 * does not write yet (a follow-up on SC-73), so a package.json without it still fails there.
 *
 * hornjason/fleetglass had `devDependencies.rungate` already, so
 * `addPaiHarnessDevDep` took its SKIP path and returned before it reached the
 * line that writes `scripts.test`. The scaffold then reported "0 refused" and
 * the suite it generated failed `PKG-2: required fields present` on
 * `pkg.scripts?.test`. The scaffold now writes `scripts.test` itself, on every
 * path, when it is missing — and never overwrites one that is there.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { addPaiHarnessDevDep, ensurePackageTestScript } from "../lib/scaffold/steps";

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function repoWith(pkg: string): string {
  const root = mkdtempSync(join(tmpdir(), "scaffold-fresh-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), pkg);
  return root;
}
const read = (root: string) => JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));

describe("ensurePackageTestScript (SC-73)", () => {
  test("adds scripts.test to a package.json with no scripts, rungate already pinned", () => {
    const root = repoWith(JSON.stringify({ name: "fg", type: "module", devDependencies: { rungate: "^0.8.55" } }));
    const actions: string[] = [];
    ensurePackageTestScript(root, actions);
    expect(read(root).scripts.test).toBe("bun test");
    expect(read(root).devDependencies.rungate).toBe("^0.8.55");
    expect(actions.some(a => a.includes("scripts.test"))).toBe(true);
  });

  test("adds test beside other scripts without touching them", () => {
    const root = repoWith(JSON.stringify({ name: "fg", scripts: { build: "tsc" } }));
    ensurePackageTestScript(root, []);
    expect(read(root).scripts).toEqual({ build: "tsc", test: "bun test" });
  });

  test("keeps the file's tab indent and CRLF line endings", () => {
    const root = repoWith('{\r\n\t"name": "fg"\r\n}\r\n');
    ensurePackageTestScript(root, []);
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe('{\r\n\t"name": "fg",\r\n\t"scripts": {\r\n\t\t"test": "bun test"\r\n\t}\r\n}\r\n');
  });

  test("a one-line package.json stays compact", () => {
    const root = repoWith('{"name":"fg"}');
    ensurePackageTestScript(root, []);
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe('{"name":"fg","scripts":{"test":"bun test"}}\n');
  });

  test("a symlinked package.json is refused and its target is not written", () => {
    const outside = repoWith('{"name":"outside"}');
    const root = mkdtempSync(join(tmpdir(), "scaffold-fresh-"));
    roots.push(root);
    symlinkSync(join(outside, "package.json"), join(root, "package.json"));
    const actions: string[] = [];
    ensurePackageTestScript(root, actions);
    expect(readFileSync(join(outside, "package.json"), "utf-8")).toBe('{"name":"outside"}');
    expect(actions.join("\n")).toContain("REFUSED: package.json scripts.test");
  });

  test("addPaiHarnessDevDep itself adds it on the skip path, for any caller", () => {
    const root = repoWith(JSON.stringify({ name: "fg", devDependencies: { rungate: "^0.8.55" } }));
    const actions: string[] = [];
    addPaiHarnessDevDep(root, actions, "0.8.55");
    expect(actions.join("\n")).toContain("SKIP: rungate devDep");
    expect(read(root).scripts.test).toBe("bun test");
  });

  test("the add path follows the same rule: an empty scripts.test is kept, a non-object scripts does not throw", () => {
    const empty = repoWith('{"name":"fg","scripts":{"test":""}}');
    addPaiHarnessDevDep(empty, [], "0.8.55");
    expect(read(empty).scripts.test).toBe("");
    expect(read(empty).devDependencies.rungate).toBeDefined();
    const odd = repoWith('{"name":"fg","scripts":"x"}');
    const actions: string[] = [];
    addPaiHarnessDevDep(odd, actions, "0.8.55");
    expect(read(odd).scripts).toBe("x");
    expect(actions.join("\n")).toContain("UNMEASURED: package.json scripts.test");
  });

  test("an empty existing scripts.test is left alone", () => {
    const text = '{"name":"fg","scripts":{"test":""}}';
    const root = repoWith(text);
    ensurePackageTestScript(root, []);
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe(text);
  });

  test("never overwrites an existing scripts.test, and writes nothing", () => {
    const text = '{"name":"fg","scripts":{"test":"vitest"}}';
    const root = repoWith(text);
    const actions: string[] = [];
    ensurePackageTestScript(root, actions);
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe(text);
    expect(actions).toEqual([]);
  });

  test("an unreadable package.json is left alone and reported, not thrown", () => {
    const text = "{ not json";
    const root = repoWith(text);
    const actions: string[] = [];
    expect(() => ensurePackageTestScript(root, actions)).not.toThrow();
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe(text);
    expect(actions.join("\n")).toMatch(/OWED|UNMEASURED/);
  });

  test("the scaffold command itself writes scripts.test where rungate is already pinned (the fleetglass case)", () => {
    const root = repoWith(JSON.stringify({ name: "fg", type: "module", devDependencies: { rungate: "^0.8.55" } }));
    Bun.spawnSync(["git", "init", "-q"], { cwd: root });
    const run = Bun.spawnSync(["bun", join(import.meta.dir, "..", "bin", "rungate.ts"), "scaffold", ".", "--type", "code", "--fix"], { cwd: root });
    const out = run.stdout.toString() + run.stderr.toString();
    expect(out).toContain("SKIP: rungate devDep"); // the early-return path that never reached the writer
    expect(read(root).scripts.test).toBe("bun test");
  }, 120_000);

  test("no package.json: nothing is created", () => {
    const root = repoWith("{}");
    rmSync(join(root, "package.json"));
    const actions: string[] = [];
    ensurePackageTestScript(root, actions);
    expect(actions).toEqual([]);
  });
});
