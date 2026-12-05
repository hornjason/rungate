/**
 * #2974: the code map's reading of routes and pages is callable from lib/.
 *
 * It lived in `scripts/generate-code-map.ts`, which exports nothing and
 * writes CODE-MAP.md at module level, so nothing else could read a tree's
 * routes and pages without writing that file or parsing it back. A feature
 * manifest check (#2893) needs the reading itself.
 *
 * The scan is called directly over planted trees: an Express router, a data
 * router and a JSX `<Route>` tree. The values it returns are the ones
 * CODE-MAP.md prints; `test/gen-code-map.test.ts` holds the rendering.
 *
 * #3047: a `<Route>` whose props variable holds a `<Route>` built from that
 * same variable overflowed the stack, and no CODE-MAP.md was written. The
 * scan is called in this process, so an overflow is a thrown RangeError that
 * fails its case; the generator is spawned, so its exit code is read.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { COMPUTED, COMPUTED_SEGMENT, scanRoutesAndPages } from "../lib/route-scan";

const REPO_ROOT = join(import.meta.dir, "..");
const LIB = join(REPO_ROOT, "lib", "route-scan.ts");
const GENERATOR = join(REPO_ROOT, "scripts", "generate-code-map.ts");

const scratch = mkdtempSync(join(tmpdir(), "rungate-2974-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const plant = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(scratch, "proj-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
};

/** Every entry under `root` with its kind, size and modification time: a write anywhere changes it. */
function listing(root: string, dir = root, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = lstatSync(full);
    out.push(`${full.slice(root.length)} ${st.isDirectory() ? "d" : "f"} ${st.size} ${st.mtimeMs}`);
    if (st.isDirectory()) listing(root, full, out);
  }
  return out;
}

const TREE = {
  "server/app.js": [
    'const express = require("express");',
    "const app = express();",
    "const admin = express.Router();",
    'app.get("/health", (_q, r) => r.send("ok"));',
    'admin.patch("/admin/users", (_q, r) => r.send("ok"));',
    "admin.get(PART, (_q, r) => r.send(\"ok\"));",
    'app.use("/api", admin);',
    'registry.post("/loose", () => {});',
  ].join("\n"),
  "dashboard/src/router.tsx": [
    'import { createBrowserRouter } from "react-router-dom";',
    'import { imported } from "./elsewhere";',
    "export const router = createBrowserRouter([",
    '  { path: "/admin", element: <Admin />, children: [{ path: "users", element: <Users /> }] },',
    "]);",
    "export const other = createBrowserRouter(imported);",
    'const loop = [{ path: "/loop", children: loop }];',
    "export const looped = createBrowserRouter(loop);",
  ].join("\n"),
  "dashboard/src/App.tsx": [
    'import { Routes, Route } from "react-router-dom";',
    "export const App = () => (",
    "  <Routes>",
    '    <Route path="/" element={<Home />}>',
    '      <Route path="cases" element={<Cases />} />',
    "    </Route>",
    '    <Route path="/settings" element={<Settings />} />',
    "  </Routes>",
    ");",
  ].join("\n"),
  "src/broken.ts": "export const x = ;\n",
  "test/helpers/fake.ts": 'import { Hono } from "hono";\nconst fake = new Hono();\nfake.get("/only-in-a-test-folder", c => c.text(""));\n',
};

describe("#2974: scanRoutesAndPages, called from lib", () => {
  test("an Express router: each route with its method, path, router, file and line", () => {
    const scan = scanRoutesAndPages(plant(TREE));
    expect(scan.routes).toEqual([
      { method: "GET", path: "/health", file: "server/app.js", line: 4, router: "app" },
      { method: "PATCH", path: "/admin/users", file: "server/app.js", line: 5, router: "admin" },
      { method: "GET", path: COMPUTED, file: "server/app.js", line: 6, router: "admin" },
      { method: "POST", path: "/loose", file: "server/app.js", line: 8, router: null },
    ]);
    expect(scan.unattributed, "the route on no router the file creates").toBe(1);
  });

  test("a data router and a JSX <Route> tree: each page, nested paths joined to their parents'", () => {
    const scan = scanRoutesAndPages(plant(TREE));
    expect(scan.pages).toEqual([
      { path: "/", file: "dashboard/src/App.tsx", line: 4 },
      { path: "/cases", file: "dashboard/src/App.tsx", line: 5 },
      { path: "/settings", file: "dashboard/src/App.tsx", line: 7 },
      { path: "/admin", file: "dashboard/src/router.tsx", line: 4 },
      { path: "/admin/users", file: "dashboard/src/router.tsx", line: 4 },
      { path: "/loop", file: "dashboard/src/router.tsx", line: 7 },
    ]);
  });

  test("what it could not attribute, parse or see is counted and named, never dropped", () => {
    const scan = scanRoutesAndPages(plant(TREE));
    expect(scan.files, "three files parsed; the test folder is not read").toBe(3);
    expect(scan.computed, "the route whose path is a variable").toBe(1);
    expect(scan.unparsed).toEqual(["src/broken.ts"]);
    expect(scan.pageRoutersUnread).toEqual(["dashboard/src/router.tsx: imported under /"]);
    expect(scan.pageTreesSelfContaining).toEqual(["dashboard/src/router.tsx: loop under /loop"]);
  });

  test("the scan writes nothing", () => {
    const root = plant(TREE);
    const before = listing(root);
    scanRoutesAndPages(root);
    expect(listing(root)).toEqual(before);
    expect(existsSync(join(root, "CODE-MAP.md"))).toBe(false);
  });

  test("loading lib/route-scan.ts writes nothing, where loading the generator writes CODE-MAP.md", () => {
    // Loaded as the generator is run: a project path in argv[2], from inside
    // the project. The module must do nothing until it is called.
    const loader = join(mkdtempSync(join(scratch, "loader-")), "load.ts");
    writeFileSync(loader, `await import(${JSON.stringify(LIB)});\n`);
    const root = plant(TREE);
    const before = listing(root);
    const proc = Bun.spawnSync(["bun", loader, root], { cwd: root });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    expect(listing(root)).toEqual(before);

    // The positive control: the same reading sees the generator's write, so
    // an unchanged listing above is a module that wrote nothing, not a
    // listing that cannot see a write.
    const control = plant(TREE);
    const unwritten = listing(control);
    const gen = Bun.spawnSync(["bun", GENERATOR, control], { cwd: REPO_ROOT });
    expect(gen.exitCode, gen.stderr.toString()).toBe(0);
    expect(listing(control)).not.toEqual(unwritten);
    expect(existsSync(join(control, "CODE-MAP.md"))).toBe(true);
  });

  test("the generator prints this reading", () => {
    const root = plant(TREE);
    const scan = scanRoutesAndPages(root);
    const gen = Bun.spawnSync(["bun", GENERATOR, root], { cwd: REPO_ROOT });
    expect(gen.exitCode, gen.stderr.toString()).toBe(0);
    const md = readFileSync(join(root, "CODE-MAP.md"), "utf-8");
    expect(md).toContain(`| API routes | ${scan.routes.filter(r => r.router !== null).length} |`);
    expect(md).toContain(`| Route calls not attributed to a router | ${scan.unattributed} |`);
    expect(md).toContain(`| Pages | ${scan.pages.length} |`);
  });

  test("every route, page and note the generator prints comes from scanRoutesAndPages, and from no other reader", () => {
    // Two readers answering one question agree on every tree until one is
    // fixed, so the agreement above cannot see a second one, and a check on
    // the generator's function names misses one under any other name (review
    // of #3038). So the lib module is replaced, at load, by a stub returning
    // one route and one page the tree does not hold. Anything else printed
    // was read from the tree some other way.
    const stub = {
      routes: [{ method: "GET", path: "/from-the-stub", file: "stub.ts", line: 1, router: "stubRouter" }],
      pages: [{ path: "/stub-page", file: "stub.ts", line: 2 }],
      unattributed: 0,
      computed: 0,
      files: 1,
      unparsed: [],
      pageRoutersUnread: [],
      pageTreesSelfContaining: [],
    };
    const contents = [
      `export const COMPUTED = ${JSON.stringify(COMPUTED)};`,
      `export const COMPUTED_SEGMENT = ${JSON.stringify(COMPUTED_SEGMENT)};`,
      // The stub travels in the environment, so no data is spliced into code.
      `export function scanRoutesAndPages() { return JSON.parse(process.env.ROUTE_SCAN_STUB!); }`,
      // #3769: the generator also reads the scanned file set (sourceFiles) for CODE-MAP's scanned-files line.
      `export function sourceFiles() { return []; }`,
    ].join("\n");
    const preload = join(mkdtempSync(join(scratch, "stub-")), "stub.ts");
    const filter = `^${LIB.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`;
    writeFileSync(
      preload,
      `import { plugin } from "bun";\n` +
        `plugin({ name: "route-scan-stub", setup(build) { build.onLoad({ filter: new RegExp(${JSON.stringify(filter)}) }, () => ({ contents: ${JSON.stringify(contents)}, loader: "ts" })); } });\n`,
    );
    const root = plant(TREE);
    const gen = Bun.spawnSync(["bun", "--preload", preload, GENERATOR, root], {
      cwd: REPO_ROOT,
      env: { ...process.env, ROUTE_SCAN_STUB: JSON.stringify(stub) },
    });
    expect(gen.exitCode, gen.stderr.toString()).toBe(0);
    const md = readFileSync(join(root, "CODE-MAP.md"), "utf-8");

    // The stub was loaded: without it, neither row exists.
    expect(md).toContain("| /from-the-stub | stubRouter | stub.ts | 1 |");
    expect(md).toContain("| /stub-page | stub.ts | 2 |");
    expect(md).toContain("| API routes | 1 |");
    expect(md).toContain("| Route calls not attributed to a router | 0 |");
    expect(md).toContain("| Pages | 1 |");
    // And nothing the tree holds, from any field of the reading.
    for (const fromTree of ["/health", "/admin/users", "/loose", "/settings", "/cases", "/loop", "src/broken.ts", "imported under", "server/app.js", "dashboard/src/"]) {
      expect(md, `the generator printed ${fromTree} from the tree, not from scanRoutesAndPages`).not.toContain(fromTree);
    }
  });
});

/**
 * #3047: the review of #3038 found it with this fixture, a classic-runtime
 * file whose props variable names itself through `children`. Main threw
 * `RangeError: Maximum call stack size exceeded` and wrote no CODE-MAP.md.
 */
const CYCLE = {
  "src/routes.js": [
    'import React from "react";',
    'import { createBrowserRouter, Route } from "react-router-dom";',
    'const routeProps = { path: "/a", children: React.createElement(Route, routeProps) };',
    "export const router = createBrowserRouter([React.createElement(Route, routeProps)]);",
  ].join("\n"),
};

describe("#3047: a props variable that contains itself is read once, and the walk goes on", () => {
  test("the review's fixture: /a is listed once, and the repeat is named as unread with its variable and line", () => {
    const scan = scanRoutesAndPages(plant(CYCLE));
    expect(scan.pages).toEqual([{ path: "/a", file: "src/routes.js", line: 3 }]);
    expect(scan.pageRoutersUnread).toEqual(["src/routes.js: routeProps on line 3 under /a is a props variable that contains itself, so it is not read again"]);
    expect(scan.pageTreesSelfContaining).toEqual([]);
  });

  test("the walk goes on after the repeat: a sibling under it and a sibling beside it are both listed", () => {
    const scan = scanRoutesAndPages(
      plant({
        "src/routes.js": [
          'import React from "react";',
          'import { createBrowserRouter, Route } from "react-router-dom";',
          "const kids = {",
          '  path: "/k",',
          "  children: [",
          "    React.createElement(Route, kids),",
          '    { path: "after" },',
          "  ],",
          "};",
          'export const router = createBrowserRouter([React.createElement(Route, kids), { path: "/beside" }]);',
        ].join("\n"),
      }),
    );
    expect(scan.pages).toEqual([
      { path: "/k", file: "src/routes.js", line: 4 },
      { path: "/k/after", file: "src/routes.js", line: 7 },
      { path: "/beside", file: "src/routes.js", line: 10 },
    ]);
    // Line 6 is the <Route> that names `kids` again, not line 3, where `kids` is declared.
    expect(scan.pageRoutersUnread).toEqual(["src/routes.js: kids on line 6 under /k is a props variable that contains itself, so it is not read again"]);
  });

  test("the same cycle through `element` is named, not followed", () => {
    const scan = scanRoutesAndPages(
      plant({
        "src/routes.js": [
          'import React from "react";',
          'import { createBrowserRouter, Route } from "react-router-dom";',
          'const viaElement = { path: "/e", element: React.createElement(Route, viaElement) };',
          "export const router = createBrowserRouter([React.createElement(Route, viaElement)]);",
        ].join("\n"),
      }),
    );
    expect(scan.pages).toEqual([{ path: "/e", file: "src/routes.js", line: 3 }]);
    expect(scan.pageRoutersUnread).toEqual(["src/routes.js: viaElement on line 3 under /e is a props variable that contains itself, so it is not read again"]);
  });

  test("two sibling routes sharing one props variable are not a cycle: both are listed and nothing is unread", () => {
    const scan = scanRoutesAndPages(
      plant({
        "src/routes.js": [
          'import React from "react";',
          'import { createBrowserRouter, Route } from "react-router-dom";',
          'const shared = { path: "s" };',
          'export const router = createBrowserRouter([{ path: "/x", children: [React.createElement(Route, shared)] }, { path: "/y", children: [React.createElement(Route, shared)] }]);',
        ].join("\n"),
      }),
    );
    expect(scan.pages.map(p => p.path)).toEqual(["/x", "/x/s", "/y", "/y/s"]);
    expect(scan.pageRoutersUnread).toEqual([]);
    expect(scan.pageTreesSelfContaining).toEqual([]);
  });

  test("a props variable named again as a route object in its own value is listed once, as a tree that contains itself", () => {
    // Main did not overflow here: it walked `p` once more as a route object
    // and listed /pi twice, both at line 0. One set now holds every value
    // being walked, so the name is caught at its first repeat (#2912's rule).
    const scan = scanRoutesAndPages(
      plant({
        "src/routes.js": [
          'import React from "react";',
          'import { createBrowserRouter, Route } from "react-router-dom";',
          'const p = { path: "/pi", children: [p] };',
          "export const router = createBrowserRouter([React.createElement(Route, p)]);",
        ].join("\n"),
      }),
    );
    expect(scan.pages).toEqual([{ path: "/pi", file: "src/routes.js", line: 3 }]);
    expect(scan.pageTreesSelfContaining).toEqual(["src/routes.js: p under /pi"]);
    expect(scan.pageRoutersUnread).toEqual([]);
  });

  test("a name the source also writes in a comment gets line 0, not a guessed line", () => {
    const scan = scanRoutesAndPages(
      plant({
        "src/routes.js": [
          'import React from "react";',
          'import { createBrowserRouter, Route } from "react-router-dom";',
          "// routeProps names itself below",
          'const routeProps = { path: "/a", children: React.createElement(Route, routeProps) };',
          "export const router = createBrowserRouter([React.createElement(Route, routeProps)]);",
        ].join("\n"),
      }),
    );
    expect(scan.pages).toEqual([{ path: "/a", file: "src/routes.js", line: 4 }]);
    expect(scan.pageRoutersUnread).toEqual(["src/routes.js: routeProps on line 0 under /a is a props variable that contains itself, so it is not read again"]);
  });

  test("the generator writes CODE-MAP.md for the review's fixture, listing /a and naming the cycle as UNMEASURED", () => {
    const root = plant(CYCLE);
    const gen = Bun.spawnSync(["bun", GENERATOR, root], { cwd: REPO_ROOT });
    expect(gen.stderr.toString()).not.toContain("Maximum call stack size exceeded");
    expect(gen.exitCode, gen.stderr.toString()).toBe(0);
    const md = readFileSync(join(root, "CODE-MAP.md"), "utf-8");
    expect(md).toContain("| /a | src/routes.js | 3 |");
    expect(md).toContain("UNMEASURED: 1 part(s) of a page tree could not be seen, so their pages are not listed: src/routes.js: routeProps on line 3 under /a is a props variable that contains itself, so it is not read again");
  });
});
