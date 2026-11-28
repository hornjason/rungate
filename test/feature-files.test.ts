/**
 * #2973: a feature's files, read from the import graph of the entry files its
 * manifest names (ADR-028, decision 2).
 *
 * Each row plants a tree and asserts the files a feature reaches, the import
 * that reached each one, and what could not be followed. A reading that
 * dropped an import it could not follow would list fewer files and look
 * complete, so every UNMEASURED case asserts the line naming it, not only the
 * absence of a file.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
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

  test("a package, a builtin and a `node:` specifier are outside the tree and are not followed", () => {
    const root = tree({
      "src/cases.ts": `import React from "react";\nimport { readFileSync } from "fs";\nimport { join } from "node:path";\nimport { z } from "zod/v4";\nimport { test } from "bun:test";\n`,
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
  });
});
