/**
 * #2973: a feature's files, read from the import graph of the entry files its
 * manifest names (ADR-028, decision 2).
 *
 * Each row plants a tree and asserts the files a feature reaches, the import
 * that reached each one, and what could not be followed. A reading that
 * dropped an import it could not follow would list fewer files and look
 * complete, so every UNMEASURED case asserts the line naming it, not only the
 * absence of a file.
 *
 * #2981: a bare specifier is outside the tree only when it is positively a
 * builtin or an installed package; a link, a tsconfig.json or a package.json
 * that is there and cannot be followed is named with its error, never read as
 * absent.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { featureFiles, type FeatureFiles } from "../lib/feature-files";

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

/** A tree of `files` (path → text) under a fresh scratch root. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "feature-files-"));
  scratch.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

function one(root: string, entryFiles: string[]): FeatureFiles {
  const [reading] = featureFiles(root, [{ name: "cases", entryFiles }]);
  return reading;
}

const paths = (r: FeatureFiles) => r.files.map(f => f.path);
const why = (r: FeatureFiles) => r.unmeasured.map(u => `${u.from} ${u.specifier ?? "-"}: ${u.why}`);

describe("#2973: a feature's files from the import graph of its entry files", () => {
  test("relative imports, `.js` written for a `.ts` file, and a directory's index", () => {
    const root = tree({
      "src/cases.ts": `import { a } from "./a.js";\nimport b from "./b";\nimport { c } from "./c";\nexport const x = a + b + c;\n`,
      "src/a.ts": `export const a = 1;\n`,
      "src/b.tsx": `export default 2;\n`,
      "src/c/index.ts": `export const c = 3;\n`,
      "src/unrelated.ts": `export const u = 0;\n`,
    });
    const r = one(root, ["src/cases.ts"]);
    expect(paths(r)).toEqual(["src/a.ts", "src/b.tsx", "src/c/index.ts", "src/cases.ts"]);
    expect(r.files.find(f => f.path === "src/cases.ts")!.reachedBy).toBe("entry");
    expect(r.files.find(f => f.path === "src/a.ts")!.reachedBy).toEqual({ from: "src/cases.ts", specifier: "./a.js" });
    expect(r.unmeasured).toEqual([]);
  });

  test("tsconfig `paths` and `baseUrl` resolve an alias, read through comments and trailing commas", () => {
    const root = tree({
      "tsconfig.json": `{\n  // the app's aliases\n  "compilerOptions": {\n    "baseUrl": "src",\n    "paths": { "@/*": ["./*"], "@/lib/*": ["../shared/*", "./vendor-lib/*"], },\n  },\n}\n`,
      "src/cases.ts": `import { a } from "@/a";\nimport { l } from "@/lib/l";\nimport { u } from "util/u";\nimport React from "react";\n`,
      "src/a.ts": `export const a = 1;\n`,
      "src/vendor-lib/l.ts": `export const l = 1;\n`,
      "src/util/u.ts": `export const u = 1;\n`,
      "node_modules/react/index.js": `module.exports = {};\n`,
    });
    const r = one(root, ["src/cases.ts"]);
    // `@/lib/l` matches both keys; the longer prefix wins, and its first target is not there.
    expect(paths(r)).toEqual(["src/a.ts", "src/cases.ts", "src/util/u.ts", "src/vendor-lib/l.ts"]);
    expect(r.files.find(f => f.path === "src/vendor-lib/l.ts")!.reachedBy).toEqual({ from: "src/cases.ts", specifier: "@/lib/l" });
    expect(r.unmeasured).toEqual([]);
  });

  test("`paths` without `baseUrl` resolve from the tsconfig's own directory, and `extends` is followed", () => {
    const root = tree({
      "tsconfig.base.json": `{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }\n`,
      "tsconfig.json": `{ "extends": "./tsconfig.base.json", "compilerOptions": { "strict": true } }\n`,
      "src/cases.ts": `import { a } from "~/a";\n`,
      "src/a.ts": `export const a = 1;\n`,
    });
    const r = one(root, ["src/cases.ts"]);
    expect(paths(r)).toEqual(["src/a.ts", "src/cases.ts"]);
    expect(r.unmeasured).toEqual([]);
  });

  // Review of #2975: a package parent named without `.json` is the package's own tsconfig.json.
  test("an `extends` naming a package resolves to its tsconfig.json", () => {
    const root = tree({
      "node_modules/@tsconfig/node20/tsconfig.json": `{ "compilerOptions": { "strict": true } }\n`,
      "tsconfig.json": `{ "extends": "@tsconfig/node20", "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }\n`,
      "src/cases.ts": `import { a } from "@/a";\nimport React from "react";\n`,
      "src/a.ts": `export const a = 1;\n`,
      "node_modules/react/index.js": `module.exports = {};\n`,
    });
    const r = one(root, ["src/cases.ts"]);
    expect(paths(r)).toEqual(["src/a.ts", "src/cases.ts"]);
    expect(r.unmeasured).toEqual([]);
  });

  test("re-exports, a literal dynamic import, a literal template, and `require`", () => {
    const root = tree({
      "src/cases.ts": [
        `export * from "./star";`,
        `export { n } from "./named";`,
        `const d = await import("./dyn");`,
        "const t = await import(`./tpl`);",
        `const r = require("./req");`,
        `import "./side";`,
      ].join("\n"),
      "src/star.ts": `export const s = 1;\n`,
      "src/named.ts": `export const n = 1;\n`,
      "src/dyn.ts": `export const d = 1;\n`,
      "src/tpl.ts": `export const t = 1;\n`,
      "src/req.js": `module.exports = 1;\n`,
      "src/side.ts": `console.log("side");\n`,
    });
    const r = one(root, ["src/cases.ts"]);
    expect(paths(r)).toEqual(["src/cases.ts", "src/dyn.ts", "src/named.ts", "src/req.js", "src/side.ts", "src/star.ts", "src/tpl.ts"]);
    expect(r.unmeasured).toEqual([]);
  });

  test("an installed package, a builtin and a `node:` specifier are outside the tree and are not followed", () => {
    const root = tree({
      "src/cases.ts": `import React from "react";\nimport { readFileSync } from "fs";\nimport { join } from "node:path";\nimport { z } from "zod/v4";\nimport { test } from "bun:test";\nimport { $ } from "bun";\n`,
      "node_modules/react/index.js": `module.exports = {};\n`,
      "node_modules/zod/v4/index.js": `module.exports = {};\n`,
    });
    const r = one(root, ["src/cases.ts"]);
    expect(paths(r)).toEqual(["src/cases.ts"]);
    expect(r.unmeasured).toEqual([]);
  });

  test("a `.js` file holding JSX is read through the JSX loader", () => {
    const root = tree({
      "src/cases.js": `import { Row } from "./row";\nexport const Cases = () => <Row />;\n`,
      "src/row.jsx": `export const Row = () => <div />;\n`,
    });
    const r = one(root, ["src/cases.js"]);
    expect(paths(r)).toEqual(["src/cases.js", "src/row.jsx"]);
    expect(r.unmeasured).toEqual([]);
  });

  test("an import cycle is walked once", () => {
    const root = tree({
      "src/cases.ts": `import { b } from "./b";\nexport const a = 1;\n`,
      "src/b.ts": `import { a } from "./cases";\nexport const b = a;\n`,
    });
    const r = one(root, ["src/cases.ts"]);
    expect(paths(r)).toEqual(["src/b.ts", "src/cases.ts"]);
  });

  test("a file that is not source is listed; data is a leaf, and a file that can import says its imports were not read", () => {
    const root = tree({
      "src/cases.ts": `import data from "./data.json";\nimport "./styles.css";\nimport Card from "./Card.svelte";\n`,
      "src/data.json": `{ "import": "./nothing" }\n`,
      "src/styles.css": `@import "./nothing.css";\n`,
      "src/Card.svelte": `<script>import { store } from "./store";</script>\n`,
    });
    const r = one(root, ["src/cases.ts"]);
    expect(paths(r)).toEqual(["src/Card.svelte", "src/cases.ts", "src/data.json", "src/styles.css"]);
    // Review of #2975: a .svelte or .css file can import, so that its imports were not read is said.
    expect(why(r)).toEqual([
      "src/styles.css -: is not JavaScript or TypeScript, so its imports were not read",
      "src/Card.svelte -: is not JavaScript or TypeScript, so its imports were not read",
    ]);
  });

  // Review of #2975: Bun keeps a value import nothing references, as a
  // side-effect import loads at run time; this row goes red if that stops.
  test("a value import nothing references is still followed", () => {
    const root = tree({ "src/cases.ts": `import { register } from "./register";\nexport const x = 1;\n`, "src/register.ts": `export const register = 1;\n` });
    expect(paths(one(root, ["src/cases.ts"]))).toEqual(["src/cases.ts", "src/register.ts"]);
  });

  test("a `#` subpath import resolves through package.json's imports, or says why it does not", () => {
    const root = tree({
      "package.json": JSON.stringify({ imports: { "#lib/*": "./src/lib/*.ts", "#cfg": "./src/config.ts", "#cond": { node: "./src/x.js" }, "#pkg": "lodash" } }),
      "src/cases.ts": `import { fmt } from "#lib/fmt";\nimport cfg from "#cfg";\nimport c from "#cond";\nimport m from "#missing";\nimport p from "#pkg";\n`,
      "src/lib/fmt.ts": `export const fmt = 1;\n`,
      "src/config.ts": `export default 1;\n`,
      "node_modules/lodash/index.js": `module.exports = {};\n`,
    });
    const r = one(root, ["src/cases.ts"]);
    expect(paths(r)).toEqual(["src/cases.ts", "src/config.ts", "src/lib/fmt.ts"]);
    expect(why(r)).toEqual([
      "src/cases.ts #cond: matches package.json's imports '#cond', whose conditions this reader does not resolve",
      "src/cases.ts #missing: matches no entry in package.json's imports",
    ]);
  });

  test("a workspace package linked into node_modules from inside the repository is named, and an installed one is not", () => {
    const root = tree({
      "src/cases.ts": `import { s } from "@acme/shared";\nimport React from "react";\n`,
      "packages/shared/index.ts": `export const s = 1;\n`,
      "node_modules/react/index.js": `module.exports = {};\n`,
    });
    mkdirSync(join(root, "node_modules", "@acme"), { recursive: true });
    symlinkSync(join(root, "packages", "shared"), join(root, "node_modules", "@acme", "shared"));
    // Review of #2975: pnpm links an installed package into its own store
    // inside the repository; a link into node_modules is still a package.
    mkdirSync(join(root, "node_modules", ".pnpm", "lodash@4.17.21", "node_modules", "lodash"), { recursive: true });
    writeFileSync(join(root, "node_modules", ".pnpm", "lodash@4.17.21", "node_modules", "lodash", "index.js"), "module.exports = {};\n");
    symlinkSync(join(root, "node_modules", ".pnpm", "lodash@4.17.21", "node_modules", "lodash"), join(root, "node_modules", "lodash"));
    writeFileSync(join(root, "src", "cases.ts"), `import { s } from "@acme/shared";\nimport React from "react";\nimport _ from "lodash";\n`);
    const r = one(root, ["src/cases.ts"]);
    expect(paths(r)).toEqual(["src/cases.ts"]);
    expect(why(r)).toEqual([
      "src/cases.ts @acme/shared: names a package linked into node_modules from 'packages/shared' inside the repository, which this reader does not follow",
    ]);
  });

  test("a file reached only through `import type` is not a run-time import and is not followed", () => {
    const root = tree({
      "src/cases.ts": `import type { T } from "./types";\nexport type { U } from "./more-types";\nexport const x: T | null = null;\n`,
      "src/types.ts": `export type T = number;\n`,
      "src/more-types.ts": `export type U = string;\n`,
    });
    const r = one(root, ["src/cases.ts"]);
    expect(paths(r)).toEqual(["src/cases.ts"]);
    expect(r.unmeasured).toEqual([]);
  });

  // #2981, from the review of #2975: Bun keeps a plain import of a name that
  // is only a type, so the file is loaded at run time; this row goes red if
  // the reader starts trimming it.
  test("a plain import of a name that is only a type is still followed", () => {
    const root = tree({
      "src/cases.ts": `import { Shape } from "./shape";\nexport const s: Shape | null = null;\n`,
      "src/shape.ts": `export interface Shape {\n  side: number;\n}\n`,
    });
    const r = one(root, ["src/cases.ts"]);
    expect(paths(r)).toEqual(["src/cases.ts", "src/shape.ts"]);
    expect(r.unmeasured).toEqual([]);
  });

  test("each feature lists its own files, and a file two features reach is listed under both", () => {
    const root = tree({
      "src/cases.ts": `import { s } from "./shared";\nimport { c } from "./case-only";\n`,
      "src/campaigns.ts": `import { s } from "./shared";\n`,
      "src/shared.ts": `export const s = 1;\n`,
      "src/case-only.ts": `export const c = 1;\n`,
    });
    const r = featureFiles(root, [
      { name: "cases", entryFiles: ["src/cases.ts"] },
      { name: "campaigns", entryFiles: ["src/campaigns.ts"] },
    ]);
    expect(r.map(f => f.feature)).toEqual(["cases", "campaigns"]);
    expect(paths(r[0])).toEqual(["src/case-only.ts", "src/cases.ts", "src/shared.ts"]);
    expect(paths(r[1])).toEqual(["src/campaigns.ts", "src/shared.ts"]);
  });

  describe("what cannot be followed is UNMEASURED, named with the file that imports it", () => {
    test("a relative specifier that resolves to no file", () => {
      const root = tree({ "src/cases.ts": `import { m } from "./missing";\n` });
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts"]);
      expect(why(r)).toEqual(["src/cases.ts ./missing: resolves to no file in the tree"]);
    });

    test("a computed `import()` and a computed `require()`", () => {
      const root = tree({ "src/cases.ts": `const name = "./a";\nconst m = await import(name);\nconst r = require("./" + name);\nconst t = import(\`./\${name}\`);\n` });
      const r = one(root, ["src/cases.ts"]);
      expect(why(r)).toEqual([
        "src/cases.ts -: an import() whose specifier is computed",
        "src/cases.ts -: a require() whose specifier is computed",
        "src/cases.ts -: an import() whose specifier is computed",
      ]);
    });

    test("a file that does not parse", () => {
      const root = tree({ "src/cases.ts": `import { b } from "./b";\n`, "src/b.ts": `export const = ;\n` });
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/b.ts", "src/cases.ts"]);
      expect(r.unmeasured).toHaveLength(1);
      expect(r.unmeasured[0].from).toBe("src/b.ts");
      expect(r.unmeasured[0].specifier).toBeNull();
      expect(r.unmeasured[0].why).toStartWith("could not be parsed, so its imports were not read");
    });

    test("an entry file that cannot be read", () => {
      const root = tree({ "src/other.ts": "" });
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual([]);
      expect(r.unmeasured).toHaveLength(1);
      expect(r.unmeasured[0]).toMatchObject({ from: "src/cases.ts", specifier: null });
      expect(r.unmeasured[0].why).toStartWith("the entry file could not be read");
    });

    test("an alias that matches a `paths` pattern and resolves nowhere", () => {
      const root = tree({
        "tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }\n`,
        "src/cases.ts": `import { g } from "@/gone";\n`,
      });
      const r = one(root, ["src/cases.ts"]);
      expect(why(r)).toEqual(["src/cases.ts @/gone: matches the tsconfig path '@/*' and resolves to no file in the tree"]);
    });

    // Review of #2975: TypeScript uses the first `paths` target that exists, so
    // one outside the repository that exists is named, and a later one is not followed.
    test("a tsconfig path whose first target exists outside the repository is named, and one that does not is passed over", () => {
      const parent = mkdtempSync(join(tmpdir(), "feature-files-outside-"));
      scratch.push(parent);
      const root = join(parent, "repo");
      const plant = (rel: string, text: string) => {
        mkdirSync(dirname(join(parent, rel)), { recursive: true });
        writeFileSync(join(parent, rel), text);
      };
      plant("repo/tsconfig.json", `{ "compilerOptions": { "paths": { "@lib/*": ["../shared/*", "./src/lib/*"] } } }\n`);
      plant("repo/src/cases.ts", `import { x } from "@lib/x";\nimport { y } from "@lib/y";\n`);
      plant("repo/src/lib/x.ts", `export const x = 1;\n`);
      plant("repo/src/lib/y.ts", `export const y = 1;\n`);
      plant("shared/x.ts", `export const x = 2;\n`);
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts", "src/lib/y.ts"]);
      expect(why(r)).toEqual(["src/cases.ts @lib/x: resolves to '../shared/x.ts', outside the repository"]);
    });

    test("a relative specifier that leaves the repository", () => {
      const root = tree({ "src/cases.ts": `import { o } from "../../outside";\n` });
      const r = one(root, ["src/cases.ts"]);
      expect(why(r)).toEqual(["src/cases.ts ../../outside: leaves the repository"]);
    });

    test("a file reached through a link that leaves the repository", () => {
      const outside = tree({ "o.ts": `export const o = 1;\n` });
      const root = tree({ "src/cases.ts": `import { o } from "./o";\n` });
      symlinkSync(join(outside, "o.ts"), join(root, "src/o.ts"));
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts"]);
      expect(why(r)).toEqual(["src/cases.ts ./o: resolves to 'src/o.ts', which leads outside the repository through a link"]);
    });

    // Review of #2975: an alias spelled differently is named too, never taken for a package.
    test("a specifier spelled differently under baseUrl or a tsconfig path names the spelling", () => {
      const root = tree({
        "tsconfig.json": `{ "compilerOptions": { "baseUrl": "src", "paths": { "@/*": ["./*"] } } }\n`,
        "src/cases.ts": `import { u } from "Utils/a";\nimport { g } from "@/Gone";\n`,
        "src/utils/a.ts": `export const u = 1;\n`,
        "src/gone.ts": `export const g = 1;\n`,
      });
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts"]);
      expect(why(r)).toEqual([
        "src/cases.ts Utils/a: resolves from baseUrl to no file in the tree (the tree spells it 'src/utils/a.ts')",
        "src/cases.ts @/Gone: matches the tsconfig path '@/*' and resolves to no file in the tree (the tree spells it 'src/gone.ts')",
      ]);
    });

    test("a specifier the tree spells differently gives the same answer on every file system", () => {
      const root = tree({ "src/cases.ts": `import { f } from "./Foo";\n`, "src/foo.ts": `export const f = 1;\n` });
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts"]);
      expect(why(r)).toEqual(["src/cases.ts ./Foo: resolves to no file in the tree (the tree spells it 'src/foo.ts')"]);
    });

    test("a tsconfig that cannot be read leaves every bare specifier unmeasured, since any could be an alias", () => {
      const root = tree({
        "tsconfig.json": `{ "compilerOptions": { "paths": `,
        "src/cases.ts": `import React from "react";\nimport { a } from "./a";\nimport { join } from "node:path";\nimport { readFileSync } from "fs";\n`,
        "src/a.ts": `export const a = 1;\n`,
      });
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/a.ts", "src/cases.ts"]);
      expect(r.unmeasured).toHaveLength(1);
      expect(r.unmeasured[0]).toMatchObject({ from: "src/cases.ts", specifier: "react" });
      expect(r.unmeasured[0].why).toStartWith("tsconfig.json could not be read, so whether this is a path alias is unknown");
    });

    // #2981: a link the reader could not follow has not been shown to be an
    // installed package. One that leads out of the repository has.
    test("a node_modules link that cannot be followed is named with its error, and one out of the repository is an installed package", () => {
      const outside = tree({ "ext/index.js": `module.exports = {};\n` });
      const root = tree({ "src/cases.ts": `import React from "react";\nimport { s } from "@acme/gone";\nimport ext from "ext";\n` });
      mkdirSync(join(root, "node_modules", "@acme"), { recursive: true });
      symlinkSync(join(root, "nowhere"), join(root, "node_modules", "react"));
      symlinkSync(join(root, "packages", "gone"), join(root, "node_modules", "@acme", "gone"));
      symlinkSync(join(outside, "ext"), join(root, "node_modules", "ext"));
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts"]);
      expect(why(r)).toEqual([
        "src/cases.ts react: names 'node_modules/react', which could not be followed, so whether it is an installed package is unknown (ENOENT)",
        "src/cases.ts @acme/gone: names 'node_modules/@acme/gone', which could not be followed, so whether it is an installed package is unknown (ENOENT)",
      ]);
    });

    // #2981, the issue's own example: EACCES on a link into a directory the
    // reader may not enter. Root enters it anyway.
    test.skipIf(process.getuid?.() === 0)("a node_modules link through a directory nobody may search is named with EACCES", () => {
      const root = tree({ "src/cases.ts": `import dep from "dep";\n`, "vendor/locked/dep/index.js": `module.exports = {};\n` });
      mkdirSync(join(root, "node_modules"));
      symlinkSync(join(root, "vendor", "locked", "dep"), join(root, "node_modules", "dep"));
      chmodSync(join(root, "vendor", "locked"), 0o000);
      try {
        expect(why(one(root, ["src/cases.ts"]))).toEqual([
          "src/cases.ts dep: names 'node_modules/dep', which could not be followed, so whether it is an installed package is unknown (EACCES)",
        ]);
      } finally {
        chmodSync(join(root, "vendor", "locked"), 0o755);
      }
    });

    // #2981: macOS's realpath opens the directory, so a link to one nobody may
    // read is found by stat and still cannot be followed (measured on Bun
    // 1.3.14). This row runs where that was measured.
    test.skipIf(process.platform !== "darwin" || process.getuid?.() === 0)("a node_modules link that stat finds and realpath cannot follow is named with its error", () => {
      const root = tree({ "src/cases.ts": `import dep from "dep";\n`, "vendor/dep/index.js": `module.exports = {};\n` });
      mkdirSync(join(root, "node_modules"));
      symlinkSync(join(root, "vendor", "dep"), join(root, "node_modules", "dep"));
      chmodSync(join(root, "vendor", "dep"), 0o000);
      try {
        expect(why(one(root, ["src/cases.ts"]))).toEqual([
          "src/cases.ts dep: names 'node_modules/dep', which could not be followed, so whether it is an installed package is unknown (EACCES)",
        ]);
      } finally {
        chmodSync(join(root, "vendor", "dep"), 0o755);
      }
    });

    // #2981: outside the tree only when positively a builtin or an installed
    // package; every other bare specifier is named, never dropped.
    test("a bare specifier that names no builtin and no installed package", () => {
      const root = tree({
        "src/cases.ts": `import pad from "left-pad";\nimport routes from "virtual:routes";\nimport s from "@acme";\nimport flat from "flat";\n`,
        "node_modules/flat": `not a package\n`,
      });
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts"]);
      expect(why(r)).toEqual([
        "src/cases.ts left-pad: names no builtin, and 'node_modules/left-pad' is not there",
        "src/cases.ts virtual:routes: names no builtin, and 'node_modules/virtual:routes' is not there",
        "src/cases.ts @acme: is neither a path in the tree nor a package name",
        "src/cases.ts flat: names 'node_modules/flat', which is not a package directory (not a directory)",
      ]);
    });

    test("a `#` import whose target is not a path is held to the builtins and node_modules like any bare specifier", () => {
      const root = tree({
        "package.json": JSON.stringify({ imports: { "#fs": "node:fs", "#pkg": "lodash", "#gone": "left-pad", "#up": "../outside.ts" } }),
        "src/cases.ts": `import fs from "#fs";\nimport p from "#pkg";\nimport g from "#gone";\nimport u from "#up";\n`,
        "node_modules/lodash/index.js": `module.exports = {};\n`,
      });
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts"]);
      expect(why(r)).toEqual([
        "src/cases.ts #gone: matches package.json's imports '#gone', whose target 'left-pad' names no builtin, and 'node_modules/left-pad' is not there",
        "src/cases.ts #up: matches package.json's imports '#up', whose target '../outside.ts' is neither a path in the tree nor a package name",
      ]);
    });

    // #2981, from the review of #2975: a tsconfig.json that is there and cannot
    // be followed is not "no tsconfig", so its aliases are not dropped.
    test("a tsconfig.json that cannot be followed leaves every bare specifier unmeasured", () => {
      const root = tree({ "src/cases.ts": `import React from "react";\n`, "node_modules/react/index.js": `module.exports = {};\n` });
      symlinkSync(join(root, "nowhere.json"), join(root, "tsconfig.json"));
      const r = one(root, ["src/cases.ts"]);
      expect(why(r)).toEqual(["src/cases.ts react: tsconfig.json could not be read, so whether this is a path alias is unknown (ENOENT)"]);
      // A directory where the file is named is there and is not the file.
      const dir = tree({ "src/cases.ts": `import React from "react";\n`, "node_modules/react/index.js": `module.exports = {};\n`, "tsconfig.json/x": "" });
      expect(why(one(dir, ["src/cases.ts"]))).toEqual(["src/cases.ts react: tsconfig.json could not be read, so whether this is a path alias is unknown (EISDIR)"]);
    });

    // Review round 1 of #3011: an `extends` parent that is there and cannot be
    // read stops the search, so a later candidate's aliases are never taken
    // for the parent's.
    test("an extends parent that is there and cannot be followed leaves every bare specifier unmeasured", () => {
      const root = tree({
        "tsconfig.json": `{ "extends": "./base" }\n`,
        "base/tsconfig.json": `{ "compilerOptions": { "paths": { "~/*": ["../src/*"] } } }\n`,
        "src/cases.ts": `import React from "react";\n`,
        "node_modules/react/index.js": `module.exports = {};\n`,
      });
      symlinkSync(join(root, "nowhere.json"), join(root, "base.json"));
      expect(why(one(root, ["src/cases.ts"]))).toEqual([
        "src/cases.ts react: tsconfig.json could not be read, so whether this is a path alias is unknown (tsconfig.json extends './base', which could not be read at base.json (ENOENT))",
      ]);
      // A parent at none of its candidates is named with every place looked.
      const gone = tree({ "tsconfig.json": `{ "extends": "./gone" }\n`, "src/cases.ts": `import React from "react";\n`, "node_modules/react/index.js": `module.exports = {};\n` });
      expect(why(one(gone, ["src/cases.ts"]))).toEqual([
        "src/cases.ts react: tsconfig.json could not be read, so whether this is a path alias is unknown (tsconfig.json extends './gone', which is not at gone.json or gone/tsconfig.json)",
      ]);
    });

    test("a package.json that cannot be followed leaves a `#` specifier unmeasured, naming why", () => {
      const root = tree({ "src/cases.ts": `import { fmt } from "#lib/fmt";\n` });
      symlinkSync(join(root, "nowhere.json"), join(root, "package.json"));
      const r = one(root, ["src/cases.ts"]);
      expect(why(r)).toEqual(["src/cases.ts #lib/fmt: package.json could not be read, so this subpath import is unresolved (ENOENT)"]);
    });

    // #2981: a tsconfig path target outside the repository that is there and
    // cannot be followed is named, never passed over for a later target.
    // Review round 2 of #3011: the in-tree lookup decides presence from the
    // tree's own listing, and a name the listing holds that cannot be followed
    // is named with its error, never read as no file.
    test("a relative import of a link in the tree that cannot be followed is named with its error", () => {
      const root = tree({ "src/cases.ts": `import { g } from "./gone";\n` });
      symlinkSync(join(root, "src", "nowhere.ts"), join(root, "src", "gone.ts"));
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts"]);
      expect(why(r)).toEqual(["src/cases.ts ./gone: resolves to 'src/gone.ts', which could not be read (ENOENT)"]);
    });

    // Review round 2 of #3011: TypeScript and Bun fall back to node_modules
    // when no `paths` target exists, so an installed package a catch-all
    // pattern matches is outside the tree. A target the tree spells
    // differently still decides nothing, and an uninstalled name is named.
    test("a bare specifier a catch-all `paths` pattern matches falls back to node_modules when no target exists", () => {
      const root = tree({
        "tsconfig.json": `{ "compilerOptions": { "paths": { "*": ["types/*"] } } }\n`,
        "src/cases.ts": `import React from "react";\nimport { z } from "zod";\nimport pad from "left-pad";\nimport { t } from "local";\n`,
        "types/Zod.ts": `export const z = 1;\n`,
        "types/local.ts": `export const t = 1;\n`,
        "node_modules/react/index.js": `module.exports = {};\n`,
        "node_modules/zod/index.js": `module.exports = {};\n`,
      });
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts", "types/local.ts"]);
      expect(why(r)).toEqual([
        "src/cases.ts zod: matches the tsconfig path '*' and resolves to no file in the tree (the tree spells it 'types/Zod.ts')",
        "src/cases.ts left-pad: matches the tsconfig path '*' and resolves to no file in the tree",
      ]);
    });

    // #3023: when something is at node_modules/<name>, the catch-all fallback
    // gives the reading the non-alias path gives, so a link that cannot be
    // followed keeps its error instead of reading as an alias miss. Only a name
    // nothing installs keeps the alias line.
    test("a catch-all `paths` miss keeps the reason node_modules gives when something is there", () => {
      const root = tree({
        "tsconfig.json": `{ "compilerOptions": { "paths": { "*": ["types/*"] } } }\n`,
        "src/cases.ts": `import pad from "left-pad";\nimport { s } from "@acme/shared";\nimport flat from "flat";\nimport gone from "gone";\n`,
        "packages/shared/index.ts": `export const s = 1;\n`,
        "node_modules/flat": `not a package\n`,
      });
      mkdirSync(join(root, "node_modules", "@acme"), { recursive: true });
      symlinkSync(join(root, "nowhere"), join(root, "node_modules", "left-pad"));
      symlinkSync(join(root, "packages", "shared"), join(root, "node_modules", "@acme", "shared"));
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts"]);
      expect(why(r)).toEqual([
        "src/cases.ts left-pad: names 'node_modules/left-pad', which could not be followed, so whether it is an installed package is unknown (ENOENT)",
        "src/cases.ts @acme/shared: names a package linked into node_modules from 'packages/shared' inside the repository, which this reader does not follow",
        "src/cases.ts flat: names 'node_modules/flat', which is not a package directory (not a directory)",
        "src/cases.ts gone: matches the tsconfig path '*' and resolves to no file in the tree",
      ]);
    });

    // Review round 1 of #3024: the fallback follows any `paths` pattern that
    // matched with no target, an exact key as much as a catch-all, as
    // TypeScript and Bun fall back to node_modules for either.
    test("an exact `paths` key with no target falls back to node_modules the same way", () => {
      const root = tree({
        "tsconfig.json": `{ "compilerOptions": { "paths": { "react": ["./shim.ts"], "lodash": ["./vendor/lodash.ts"], "left-pad": ["./pad.ts"] } } }\n`,
        "src/cases.ts": `import React from "react";\nimport _ from "lodash";\nimport pad from "left-pad";\n`,
        "node_modules/lodash/index.js": `module.exports = {};\n`,
      });
      symlinkSync(join(root, "nowhere"), join(root, "node_modules", "react"));
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts"]);
      expect(why(r)).toEqual([
        "src/cases.ts react: names 'node_modules/react', which could not be followed, so whether it is an installed package is unknown (ENOENT)",
        "src/cases.ts left-pad: matches the tsconfig path 'left-pad' and resolves to no file in the tree",
      ]);
    });

    // Review round 2 of #3024: TypeScript tries `paths`, then `baseUrl`, then
    // node_modules, so a file baseUrl resolves is never shadowed by an
    // installed package of the same name, which would drop it with nothing
    // listed.
    test("a `paths` miss tries baseUrl before node_modules, so an installed package never hides a file in the tree", () => {
      const root = tree({
        "tsconfig.json": `{ "compilerOptions": { "baseUrl": "src", "paths": { "*": ["types/*"], "lib": ["./shim/lib.ts"] } } }\n`,
        "src/cases.ts": `import "utils";\nimport { l } from "lib";\nimport React from "react";\nimport pad from "left-pad";\n`,
        "src/utils.ts": `export const u = 1;\n`,
        "src/lib.ts": `export const l = 1;\n`,
        "node_modules/utils/index.js": `module.exports = {};\n`,
        "node_modules/lib/index.js": `module.exports = {};\n`,
        "node_modules/react/index.js": `module.exports = {};\n`,
      });
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts", "src/lib.ts", "src/utils.ts"]);
      expect(r.files.find(f => f.path === "src/utils.ts")!.reachedBy).toEqual({ from: "src/cases.ts", specifier: "utils" });
      expect(why(r)).toEqual(["src/cases.ts left-pad: matches the tsconfig path '*' and resolves to no file in the tree"]);
    });

    test("a tsconfig path whose first target outside the repository cannot be followed is named", () => {
      const parent = mkdtempSync(join(tmpdir(), "feature-files-outside-"));
      scratch.push(parent);
      const root = join(parent, "repo");
      mkdirSync(join(parent, "shared"), { recursive: true });
      mkdirSync(join(root, "src", "lib"), { recursive: true });
      writeFileSync(join(root, "tsconfig.json"), `{ "compilerOptions": { "paths": { "@lib/*": ["../shared/*", "./src/lib/*"] } } }\n`);
      writeFileSync(join(root, "src", "cases.ts"), `import { z } from "@lib/z";\n`);
      writeFileSync(join(root, "src", "lib", "z.ts"), `export const z = 1;\n`);
      symlinkSync(join(parent, "nowhere.ts"), join(parent, "shared", "z.ts"));
      const r = one(root, ["src/cases.ts"]);
      expect(paths(r)).toEqual(["src/cases.ts"]);
      expect(why(r)).toEqual(["src/cases.ts @lib/z: resolves to '../shared/z.ts', outside the repository, which could not be read (ENOENT)"]);
    });
  });
});
