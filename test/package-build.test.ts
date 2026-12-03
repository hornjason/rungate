/**
 * The build step of #3477 (ADR-039 decisions 1 and 2): what it copies, what
 * it writes, and what it refuses. The end-to-end run of a built package is
 * `test/package-worktrees.test.ts`; this file holds the unit cases, run on a
 * miniature repository so each refusal can be provoked on its own.
 *
 * What was broken to make each case fail: the dependency check removed makes
 * "an import no root dependency covers" build; the core guard removed builds
 * `rungate` out of its own table; `private` always written makes the named
 * package private.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join, relative } from "path";
import {
  bareSpecifiers,
  buildPackage,
  refuseUnsafeOutDir,
  dispatcherSource,
  manifestFor,
} from "../lib/package-build";

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** A repository holding one published script `x` that imports `../lib/y.ts`. */
function miniRepo(opts: { yBody?: string; deps?: Record<string, string> } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "pkg-build-root-"));
  made.push(root);
  const put = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  put("scripts/x.ts", 'import { y } from "../lib/y.ts";\nconsole.log(y);\n');
  put("lib/y.ts", opts.yBody ?? 'export const y = "y";\n');
  put(
    "package.json",
    JSON.stringify({
      name: "rungate",
      version: "9.9.9",
      files: ["scripts/x.ts", "lib/"],
      dependencies: opts.deps ?? {},
      repository: { type: "git", url: "x" },
    }),
  );
  return root;
}

const out = (): string => {
  const d = mkdtempSync(join(tmpdir(), "pkg-build-out-"));
  made.push(d);
  return d;
};

const TABLE = { packages: { rungate: [], p: ["x"] } };

describe("bareSpecifiers", () => {
  test("reads imports, not prose in a comment", () => {
    const src = [
      '// import "nothing there at all"',
      "/* from 'a comment' */",
      'import { z } from "zod";',
      'import fs from "fs";',
      'import "node:path";',
      'import { a } from "@octokit/rest/dist";',
      'import { r } from "./rel.ts";',
      'const m = await import("acorn");',
    ].join("\n");
    expect(bareSpecifiers(src)).toEqual(["@octokit/rest", "acorn", "zod"]);
  });

  test("reads a dynamic import written with a template literal", () => {
    expect(bareSpecifiers("const { z } = await import(`zod`);")).toEqual(["zod"]);
  });

  test("reads a side-effect import that follows other code on its line, and skips a type-only one", () => {
    expect(bareSpecifiers('foo();import"side";import type { T } from "tyonly";')).toEqual(["side"]);
  });

  test("reads an import written without whitespace", () => {
    expect(bareSpecifiers('import{parse}from"yaml";')).toEqual(["yaml"]);
  });
});

describe("buildPackage", () => {
  test("copies the closure, writes a bin and a manifest at the root's version", () => {
    const root = miniRepo();
    const o = out();
    const built = buildPackage(root, TABLE, "p", o);
    expect(built.files).toEqual(["lib/y.ts", "scripts/x.ts"]);
    expect(existsSync(join(o, "bin/p.ts"))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(o, "package.json"), "utf-8"));
    expect(manifest.version).toBe("9.9.9");
    expect(manifest.bin).toEqual({ "rungate-p": "bin/p.ts" });
    expect(manifest.private).toBe(true);
    expect(manifest.dependencies).toBeUndefined();
  });

  test("naming the package is what makes it publishable", () => {
    const m = manifestFor(miniRepo(), "p", ["scripts/x.ts"], { npmName: "@scope/p" });
    expect(m.name).toBe("@scope/p");
    expect(m.private).toBeUndefined();
    expect(m.bin).toEqual({ p: "bin/p.ts" }); // a scope is not part of a command name
  });

  test("a non-literal dynamic import is a refusal, since its dependency cannot be declared", () => {
    const root = miniRepo({ yBody: 'const m = await import(modulePath);\nexport const y = m;\n' });
    expect(() => buildPackage(root, TABLE, "p", out())).toThrow(/non-literal specifier/);
  });

  test("a specifier built from a literal and a variable is a refusal", () => {
    const root = miniRepo({ yBody: 'const m = await import("zod" + sub);\nexport const y = m;\n' });
    expect(() => buildPackage(root, TABLE, "p", out())).toThrow(/non-literal specifier/);
  });

  test("a type query `typeof import(\"x\")` is not a dynamic import, but a require beside it is still read", () => {
    const ok = miniRepo({ yBody: 'const { join } = require("path") as typeof import("path");\nexport const y = join("a", "b");\n' });
    expect(buildPackage(ok, TABLE, "p", out()).files).toContain("lib/y.ts");
    // The type query is what is excused, not the call: a non-literal require in the same file still refuses.
    const bad = miniRepo({ yBody: 'const m = require(modulePath) as typeof import("path");\nexport const y = m;\n' });
    expect(() => buildPackage(bad, TABLE, "p", out())).toThrow(/non-literal specifier/);
    // Nor is a `typeof import(...)` in value position excused: it loads the module, so a non-literal import beside it still refuses.
    const value = miniRepo({ yBody: 'export const t = typeof import("path");\nconst m = import(modulePath);\nexport const y = m;\n' });
    expect(() => buildPackage(value, TABLE, "p", out())).toThrow(/non-literal specifier/);
  });

  test("a string that spells import( is not a call, and a call the transpiler drops cannot cancel a live one", () => {
    const str = miniRepo({ yBody: 'export const y = "use import(name) to load a plugin";\n' });
    expect(buildPackage(str, TABLE, "p", out()).files).toContain("lib/y.ts");
    const dead = miniRepo({ yBody: 'if (false) { require("fs"); }\nconst m = import(modulePath);\nexport const y = m;\n' });
    expect(() => buildPackage(dead, TABLE, "p", out())).toThrow(/non-literal specifier/);
  });

  test("an optional call and a literal require beside a live non-literal one both refuse", () => {
    const opt = miniRepo({ yBody: 'const m = require?.(modulePath);\nexport const y = m;\n' });
    expect(() => buildPackage(opt, TABLE, "p", out())).toThrow(/non-literal specifier/);
    const beside = miniRepo({ yBody: 'export const z = require("path").sep;\nconst m = require(modulePath);\nexport const y = m;\n' });
    expect(() => buildPackage(beside, TABLE, "p", out())).toThrow(/non-literal specifier/);
  });

  test("a relative output directory builds, as an absolute one does", () => {
    const root = miniRepo();
    const abs = out();
    const rel = relative(process.cwd(), abs);
    expect(buildPackage(root, TABLE, "p", rel).files.length).toBeGreaterThan(0);
  });

  test("a relative import that leaves the checkout is a refusal, and copies nothing outside", () => {
    const root = miniRepo();
    const sib = join(dirname(root), `sib-${Math.random().toString(36).slice(2)}`);
    mkdirSync(sib);
    made.push(sib);
    writeFileSync(join(sib, "z.ts"), "export const z = 1;\n");
    writeFileSync(join(root, "scripts/x.ts"), `import { z } from "../../${sib.split("/").pop()}/z.ts";\nconsole.log(z);\n`);
    const o = out();
    expect(() => buildPackage(root, TABLE, "p", o)).toThrow(/which is outside the checkout/);
  });

  test("an absolute-path import is a refusal, since the published package cannot carry it", () => {
    const root = miniRepo({ yBody: 'import { q } from "/etc/hosts";\nexport const y = q;\n' });
    expect(() => buildPackage(root, TABLE, "p", out())).toThrow(/absolute path "\/etc\/hosts"/);
  });

  test("an interpolated template-literal import is a refusal too", () => {
    const root = miniRepo({ yBody: 'const m = await import(`zod/${sub}`);\nexport const y = m;\n' });
    expect(() => buildPackage(root, TABLE, "p", out())).toThrow(/non-literal specifier/);
  });

  test("an import no root dependency covers is a refusal, not a package that fails at run time", () => {
    const root = miniRepo({ yBody: 'import { z } from "zod";\nexport const y = z;\n' });
    expect(() => buildPackage(root, TABLE, "p", out())).toThrow(/imports "zod", which is not in the root package.json/);
  });

  test("a covered import is carried into dependencies at the root's range", () => {
    const root = miniRepo({ yBody: 'import { z } from "zod";\nexport const y = z;\n', deps: { zod: "^4.6.6", acorn: "^8" } });
    const built = buildPackage(root, TABLE, "p", out());
    const manifest = JSON.parse(readFileSync(join(built.outDir, "package.json"), "utf-8"));
    expect(manifest.dependencies).toEqual({ zod: "^4.6.6" });
  });

  test("refuses core, an unknown package, and a row naming no script", () => {
    const root = miniRepo();
    expect(() => buildPackage(root, TABLE, "rungate", out())).toThrow(/published from package.json/);
    expect(() => buildPackage(root, TABLE, "nope", out())).toThrow(/no package "nope"/);
    expect(() => buildPackage(root, { packages: { rungate: [], p: ["ghost"] } }, "p", out())).toThrow(/ghost/);
  });

  test("empties the output directory first, so a stale file cannot ship", () => {
    const root = miniRepo();
    const o = out();
    buildPackage(root, TABLE, "p", o);
    writeFileSync(join(o, "stale.ts"), "export {};\n");
    buildPackage(root, TABLE, "p", o);
    expect(existsSync(join(o, "stale.ts"))).toBe(false);
  });
});

describe("the output directory is emptied, so it is checked first", () => {
  test("refuses the checkout, its parent, home and root; allows a sibling", () => {
    const root = miniRepo();
    for (const bad of [root, dirname(root), join(root, "."), "/", homedir()]) {
      expect(() => refuseUnsafeOutDir(root, bad)).toThrow(/refusing to empty/);
    }
    expect(() => refuseUnsafeOutDir(root, join(root, "dist/p"))).not.toThrow();
    expect(() => refuseUnsafeOutDir(root, join(dirname(root), "..sibling"))).not.toThrow();
    expect(() => buildPackage(root, TABLE, "p", root)).toThrow(/refusing to empty/);
    expect(existsSync(join(root, "scripts/x.ts"))).toBe(true);
  });

  test("a non-empty directory inside the checkout that no build made is refused, and survives", () => {
    const root = miniRepo();
    expect(() => buildPackage(root, TABLE, "p", join(root, "scripts"))).toThrow(/no earlier build made it/);
    expect(existsSync(join(root, "scripts/x.ts"))).toBe(true);
  });

  test("the script reads --name=<value> as it reads --name <value>", () => {
    const o = join(mkdtempSync(join(tmpdir(), "bp-name-")), "o");
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/build-packages.ts"), "--package", "worktrees", `--out=${o}`, "--name=@acme/worktrees"], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(o, "package.json"), "utf-8")).name).toBe("@acme/worktrees");
  });

  test("a prototype key is not a package", () => {
    expect(() => buildPackage(miniRepo(), TABLE, "constructor", out())).toThrow(/no package "constructor"/);
  });

  test("a name that is not an npm name is refused", () => {
    for (const bad of ["--out", "Bad Name", "@/x", ""]) {
      expect(() => buildPackage(miniRepo(), TABLE, "p", out(), { npmName: bad })).toThrow(/not an npm package name/);
    }
  });

  test("the script takes no flag as another flag's value", () => {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/build-packages.ts"), "--package", "worktrees", "--out", "--name", "x"], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(2);
  });
});

describe("dispatcherSource", () => {
  test("names the package and lists its commands", () => {
    const text = dispatcherSource("p", ["b", "a"]);
    expect(text).toContain('["a","b"]');
    expect(text).toContain("GENERATED");
  });

  test("runs the script path the table resolved, not scripts/<command>.ts", () => {
    const text = dispatcherSource("p", ["fleet-view"], new Map([["fleet-view", "lib/fleet-view.ts"]]));
    expect(text).toContain('"fleet-view":"lib/fleet-view.ts"');
    expect(text).not.toContain("scripts/fleet-view.ts");
  });
});
