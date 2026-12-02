/**
 * Covers SC-2816 (SCAFFOLD-DECOMPOSITION-SPEC.md): the generated conformity
 * test refuses a stale feature manifest, and reports every page, route and
 * source file that no feature declares or marks shared (ADR-028, #2893).
 *
 * `featureManifestReading` is the decider; `runFeatureManifestValidation` is
 * the describe the generated conformity test calls. The reading is tested
 * against planted repositories, and the describe is spawned against one so a
 * stale manifest is seen to turn a real run red, not only a return value.
 * The criterion ids in the planted files are fixtures, never real ids.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { FEATURE_MANIFEST_PATH, featureManifestReading, type FeatureManifestReading } from "../lib/conformity";
import { generateConformityTest } from "../lib/scaffold/steps";

setDefaultTimeout(30_000);

const scratch = mkdtempSync(join(tmpdir(), "rungate-2893-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function plant(files: Record<string, string>): string {
  const root = mkdtempSync(join(scratch, "repo-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const MANIFEST = {
  schema: "rungate.feature-manifest/v1",
  generatedBy: "cat expected-manifest.json",
  features: [
    {
      name: "cases",
      summary: "Lists cases",
      entryFiles: ["lib/cases.js"],
      pages: ["/a"],
      routes: ["POST /cases"],
    },
  ],
  shared: { files: ["lib/shared.js", "server/app.js", "src/routes.js"], pages: ["/b"], routes: ["GET /health"] },
};

const TREE: Record<string, string> = {
  "server/app.js": 'const express = require("express");\nconst app = express();\napp.get("/health", (q, r) => r.send("ok"));\napp.post("/cases", (q, r) => r.send("ok"));\napp.get("/orphan-route", (q, r) => r.send("ok"));\n',
  "src/routes.js": 'import { createBrowserRouter } from "react-router-dom";\nexport const router = createBrowserRouter([{ path: "/a" }, { path: "/b" }, { path: "/orphan-page" }]);\n',
  "lib/cases.js": 'import { helper } from "./helper.js";\nexport const cases = helper();\n',
  "lib/helper.js": "export const helper = () => 1;\n",
  "lib/shared.js": "export const shared = 2;\n",
  "lib/stray.js": "export const stray = 3;\n",
};

const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";

/** A repository whose manifest on disk is `onDisk` and whose adapter prints `printed`. */
function repo(onDisk: unknown, printed: unknown = onDisk, extra: Record<string, string> = {}): string {
  return plant({ ...TREE, [FEATURE_MANIFEST_PATH]: json(onDisk), "expected-manifest.json": json(printed), ...extra });
}

function reading(root: string): FeatureManifestReading {
  return featureManifestReading(root);
}

describe("SC-2816: the feature manifest is held to what its adapter writes now, and to the tree", () => {
  test("a repository with no manifest has not adopted the feature map: nothing to refuse", () => {
    expect(reading(plant(TREE)).state).toBe("none");
  });

  test("a manifest its adapter reproduces byte for byte, naming what the tree holds, is current", () => {
    const r = reading(repo(MANIFEST));
    expect(r.state).toBe("current");
  });

  test("a manifest its adapter no longer reproduces is STALE, and the reading names the adapter command", () => {
    const changed = { ...MANIFEST, features: [{ ...MANIFEST.features[0], summary: "Lists and closes cases" }] };
    const r = reading(repo(MANIFEST, changed));
    expect(r.state).toBe("stale");
    if (r.state !== "stale") throw new Error("unreachable");
    expect(r.why).toContain("cat expected-manifest.json");
  });

  test("two spellings of one manifest are not stale: key order and whitespace are not content", () => {
    const reordered = JSON.stringify({ shared: MANIFEST.shared, features: MANIFEST.features, generatedBy: MANIFEST.generatedBy, schema: MANIFEST.schema });
    const root = repo(MANIFEST, MANIFEST, { "expected-manifest.json": reordered });
    expect(reading(root).state).toBe("current");
  });

  test("an adapter that cannot run is UNMEASURED, never current: the manifest was not shown fresh", () => {
    const r = reading(repo({ ...MANIFEST, generatedBy: "exit 3" }));
    expect(r.state).toBe("unmeasured");
    if (r.state !== "unmeasured") throw new Error("unreachable");
    expect(r.unmeasured.join("\n")).toContain("exit 3");
  });

  test("an adapter that prints something that is not a manifest is UNMEASURED", () => {
    const r = reading(repo({ ...MANIFEST, generatedBy: "echo not-json" }));
    expect(r.state).toBe("unmeasured");
  });

  test("a manifest naming a file, page or route the tree does not hold is refused, every reason listed", () => {
    const bad = {
      ...MANIFEST,
      features: [{ ...MANIFEST.features[0], entryFiles: ["lib/missing.js"], pages: ["/nowhere"], routes: ["GET /nothing"] }],
    };
    const r = reading(repo(bad));
    expect(r.state).toBe("refused");
    if (r.state !== "refused") throw new Error("unreachable");
    const all = r.refusals.join("\n");
    expect(all).toContain("lib/missing.js");
    expect(all).toContain("/nowhere");
    expect(all).toContain("GET /nothing");
  });

  test("a manifest that is not JSON is refused, not skipped", () => {
    const root = plant({ ...TREE, [FEATURE_MANIFEST_PATH]: "{ not json" });
    expect(reading(root).state).toBe("refused");
  });

  test("every page, route and source file no feature declares and no `shared` block holds is reported", () => {
    const r = reading(repo(MANIFEST));
    expect(r.state).toBe("current");
    if (r.state !== "current") throw new Error("unreachable");
    expect(r.undeclared.pages).toEqual(["/orphan-page"]);
    expect(r.undeclared.routes).toEqual(["GET /orphan-route"]);
    // lib/helper.js is declared too: it is reached from the entry file's import.
    expect(r.undeclared.files).toEqual(["lib/stray.js"]);
  });

  test("a file declared only by a feature's imports is declared, and one declared nowhere is not", () => {
    const noShared = { ...MANIFEST, shared: { files: ["server/app.js", "src/routes.js"], pages: ["/b"], routes: ["GET /health"] } };
    const r = reading(repo(noShared));
    if (r.state !== "current") throw new Error(`expected current, got ${r.state}`);
    expect(r.undeclared.files).toEqual(["lib/shared.js", "lib/stray.js"]);
  });
});

describe("SC-2816: a reading the check could not complete is never a false refusal or a false pass", () => {
  test("a page router whose pages cannot be read does not refuse a declared page: it is UNMEASURED, with the note", () => {
    const unread = 'import { createBrowserRouter } from "react-router-dom";\nimport { routes } from "./table.js";\nexport const router = createBrowserRouter(routes);\n';
    const m = { ...MANIFEST, features: [{ ...MANIFEST.features[0], pages: ["/from-the-table"] }], shared: { ...MANIFEST.shared, pages: [] } };
    const r = reading(repo(m, m, { "src/routes.js": unread, "src/table.js": "export const routes = [{ path: '/from-the-table' }];\n" }));
    expect(r.state).toBe("unmeasured");
    if (r.state !== "unmeasured") throw new Error("unreachable");
    expect(r.unmeasured.join("\n")).toContain("page(s) not checked");
  });

  test("an all-methods route cannot be declared, so it is not listed as undeclared", () => {
    const withAll = { ...TREE, "server/app.js": TREE["server/app.js"] + 'app.all("/any", (q, r) => r.send("ok"));\n' };
    const root = plant({ ...withAll, [FEATURE_MANIFEST_PATH]: json(MANIFEST), "expected-manifest.json": json(MANIFEST) });
    const r = reading(root);
    if (r.state !== "current") throw new Error(`expected current, got ${r.state}`);
    expect(r.undeclared.routes).toEqual(["GET /orphan-route"]);
    expect(r.notes.join("\n")).toContain("cannot be declared");
  });

  test("an adapter that rewrites the manifest with different content is STALE this run", () => {
    const old = { ...MANIFEST, features: [{ ...MANIFEST.features[0], summary: "Old" }], generatedBy: "cat expected-manifest.json | tee feature-manifest.json" };
    const fresh = { ...old, features: [{ ...old.features[0], summary: "New" }] };
    const root = repo(old, fresh);
    expect(reading(root).state).toBe("stale");
    expect(readFileSync(join(root, FEATURE_MANIFEST_PATH), "utf-8")).toBe(json(old));
    expect(reading(root).state).toBe("stale");
  });

  test("an adapter that rewrites only the spelling of the manifest is not stale", () => {
    const m = { ...MANIFEST, generatedBy: "cat expected-manifest.json | tee feature-manifest.json" };
    const root = plant({ ...TREE, [FEATURE_MANIFEST_PATH]: JSON.stringify(m), "expected-manifest.json": json(m) });
    expect(reading(root).state).toBe("current");
  });

  test("an adapter that deletes the manifest is STALE, and the file is put back so the next run fails too", () => {
    const m = { ...MANIFEST, generatedBy: "rm -f feature-manifest.json; exit 1" };
    const root = repo(m);
    expect(reading(root).state).toBe("stale");
    expect(readFileSync(join(root, FEATURE_MANIFEST_PATH), "utf-8")).toBe(json(m));
  });

  test("an adapter that rewrites a manifest reached through a link is put back at the link's target", () => {
    const old = { ...MANIFEST, features: [{ ...MANIFEST.features[0], summary: "Old" }], generatedBy: "cat expected-manifest.json | tee feature-manifest.json" };
    const fresh = { ...old, features: [{ ...old.features[0], summary: "New" }] };
    const root = plant({ ...TREE, "real-manifest.json": json(old), "expected-manifest.json": json(fresh) });
    symlinkSync(join(root, "real-manifest.json"), join(root, FEATURE_MANIFEST_PATH));
    expect(reading(root).state).toBe("stale");
    expect(readFileSync(join(root, "real-manifest.json"), "utf-8")).toBe(json(old));
    expect(reading(root).state).toBe("stale");
  });

  test("a component no feature reaches (.vue, .svelte) is listed as an undeclared file", () => {
    const root = plant({ ...TREE, "src/CaseCard.svelte": "<script></script>\n", [FEATURE_MANIFEST_PATH]: json(MANIFEST), "expected-manifest.json": json(MANIFEST) });
    const r = reading(root);
    if (r.state !== "current") throw new Error(`expected current, got ${r.state}`);
    expect(r.undeclared.files).toContain("src/CaseCard.svelte");
  });

  test("a directory the walk cannot read makes the reading UNMEASURED for routes, never a clean pass", () => {
    const root = plant({ ...TREE, "src/billing/pay.js": "export const pay = 1;\n", [FEATURE_MANIFEST_PATH]: json(MANIFEST), "expected-manifest.json": json(MANIFEST) });
    chmodSync(join(root, "src/billing"), 0o000);
    try {
      const r = reading(root);
      if (r.state !== "current" && r.state !== "unmeasured") throw new Error(`unexpected ${r.state}`);
      expect(r.notes.join("\n")).toContain("src/billing");
    } finally {
      chmodSync(join(root, "src/billing"), 0o755);
    }
  });

  test("a manifest that is a dangling symlink is refused, not read as absent", () => {
    const root = plant({ ...TREE });
    symlinkSync(join(root, "no-such-target.json"), join(root, FEATURE_MANIFEST_PATH));
    expect(reading(root).state).toBe("refused");
  });

  test("a route whose path is not written from '/' is not listed as undeclared", () => {
    const withStar = { ...TREE, "server/app.js": TREE["server/app.js"] + 'app.get("*", (q, r) => r.send("ok"));\n' };
    const root = plant({ ...withStar, [FEATURE_MANIFEST_PATH]: json(MANIFEST), "expected-manifest.json": json(MANIFEST) });
    const r = reading(root);
    if (r.state !== "current") throw new Error(`expected current, got ${r.state}`);
    expect(r.undeclared.routes).toEqual(["GET /orphan-route"]);
  });

  test("an all-methods route holds every method, so a manifest naming one of them is not refused", () => {
    const withAll = { ...TREE, "server/app.js": TREE["server/app.js"] + 'app.all("/any", (q, r) => r.send("ok"));\n' };
    const named = { ...MANIFEST, shared: { ...MANIFEST.shared, routes: [...MANIFEST.shared.routes, "GET /any"] } };
    const root = plant({ ...withAll, [FEATURE_MANIFEST_PATH]: json(named), "expected-manifest.json": json(named) });
    expect(reading(root).state).toBe("current");
  });
});

describe("SC-2816: the generated conformity test runs the check, and a stale manifest turns the run red", () => {
  test("the generated conformity test imports and calls runFeatureManifestValidation", () => {
    const text = generateConformityTest("/some/root");
    expect(text).toContain("runFeatureManifestValidation");
    expect(text).toContain("runFeatureManifestValidation(ROOT);");
  });

  function run(root: string): { code: number; out: string } {
    const suite = join(root, "probe.test.ts");
    const conformity = join(import.meta.dir, "..", "lib", "conformity");
    writeFileSync(suite, `import { runFeatureManifestValidation } from ${JSON.stringify(conformity)};\nrunFeatureManifestValidation(${JSON.stringify(root)});\n`);
    const p = Bun.spawnSync(["bun", "test", suite], { cwd: root, env: { ...process.env, NO_COLOR: "1" } });
    return { code: p.exitCode ?? -1, out: p.stdout.toString() + p.stderr.toString() };
  }

  test("a current manifest passes; the same manifest with a changed adapter output fails and names why", () => {
    const fresh = run(repo(MANIFEST));
    expect(fresh.out).toMatch(/\b2 pass\b/);
    expect(fresh.out).not.toMatch(/\bskip\b/);
    expect(fresh.code).toBe(0);

    const changed = { ...MANIFEST, features: [{ ...MANIFEST.features[0], summary: "Changed" }] };
    const stale = run(repo(MANIFEST, changed));
    expect(stale.code).not.toBe(0);
    expect(stale.out).toContain("cat expected-manifest.json");
  });

  test("a manifest whose adapter cannot run, and one naming a file the tree lacks, each turn the run red", () => {
    const unmeasured = run(repo({ ...MANIFEST, generatedBy: "exit 3" }));
    expect(unmeasured.code).not.toBe(0);
    expect(unmeasured.out).toContain("exit 3");
    const refused = run(repo({ ...MANIFEST, features: [{ ...MANIFEST.features[0], entryFiles: ["lib/missing.js"] }] }));
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain("lib/missing.js");
  });

  test("the undeclared report is a warning: it prints what is undeclared and does not fail the run", () => {
    const r = run(repo(MANIFEST));
    expect(r.code).toBe(0);
    expect(r.out).toContain("FEATURE-MANIFEST-2: 3 undeclared");
    expect(r.out).toContain("page /orphan-page");
    expect(r.out).toContain("route GET /orphan-route");
    expect(r.out).toContain("file lib/stray.js");
  });

  test("a repository with no manifest passes: the check is not asked of one that has not adopted it", () => {
    expect(run(plant(TREE)).code).toBe(0);
  });
});
