/**
 * Generator unit test: code-map
 * AC-4: Tests generators with mock ProjectScan data
 */
import { test, expect, describe, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { FRESHNESS_NOTICE, generateCodeMap } from "../lib/generators/code-map";
import { mockProjectScan, type ProjectScan } from "../lib/generators/types";

describe("generateCodeMap with mock ProjectScan", () => {
  test("returns string with code-map frontmatter", () => {
    const scan = mockProjectScan({
      name: "map-project",
      dirs: [{ name: "src", types: ["ts"] }],
      deps: 5,
      devDeps: 3,
    });
    const result = generateCodeMap(scan);
    expect(typeof result).toBe("string");
    expect(result).toContain("doc-type: code-map");
    expect(result).toContain("status: generated");
  });

  test("includes project name in title", () => {
    const scan = mockProjectScan({ name: "named-project" });
    const result = generateCodeMap(scan);
    expect(result).toContain("# Code Map — named-project");
  });

  test("includes directory structure table", () => {
    const scan = mockProjectScan({
      name: "dir-test",
      dirs: [
        { name: "src", types: ["ts", "tsx"] },
        { name: "lib", types: ["ts"] },
      ],
    });
    const result = generateCodeMap(scan);
    expect(result).toContain("## Directory Structure");
    expect(result).toContain("| lib/ | ts |");
    expect(result).toContain("| src/ | ts, tsx |");
  });

  test("includes dependency counts", () => {
    const scan = mockProjectScan({
      name: "deps-test",
      deps: 15,
      devDeps: 9,
    });
    const result = generateCodeMap(scan);
    expect(result).toContain("| Dependencies | 15 |");
    expect(result).toContain("| Dev dependencies | 9 |");
  });

  test("includes API routes when present", () => {
    const scan = mockProjectScan({
      name: "api-test",
      routes: [
        { method: "POST", path: "/api/users", file: "src/routes.ts" },
      ],
    });
    const result = generateCodeMap(scan);
    expect(result).toContain("## API Routes");
    expect(result).toContain("| POST | /api/users | src/routes.ts |");
  });

  test("omits API routes section when empty", () => {
    const scan = mockProjectScan({
      name: "no-routes",
      routes: [],
    });
    const result = generateCodeMap(scan);
    expect(result).not.toContain("## API Routes");
  });

  test("includes source modules when present", () => {
    const scan = mockProjectScan({
      name: "modules-test",
      modules: [
        { file: "src/helpers.ts", exports: ["parseDate", "formatCurrency"] },
      ],
    });
    const result = generateCodeMap(scan);
    expect(result).toContain("## Source Modules");
    expect(result).toContain("| src/helpers.ts | parseDate, formatCurrency |");
  });

  test("omits modules section when empty", () => {
    const scan = mockProjectScan({
      name: "no-modules",
      modules: [],
    });
    const result = generateCodeMap(scan);
    expect(result).not.toContain("## Source Modules");
  });

  test("includes summary table with counts", () => {
    const scan = mockProjectScan({
      name: "summary-test",
      dirs: [
        { name: "a", types: ["ts"] },
        { name: "b", types: ["js"] },
        { name: "c", types: ["md"] },
      ],
      deps: 10,
      devDeps: 5,
    });
    const result = generateCodeMap(scan);
    expect(result).toContain("| Source directories | 3 |");
    expect(result).toContain("| Dependencies | 10 |");
  });
});

// ── #1163: the census is gone, and cannot come back quietly ──────────────

/**
 * The per-directory file census, removed — and held removed.
 *
 * The question these cases ask is not "does the string `fileCount` appear".
 * It is whether the RENDERED table can carry a per-directory number again,
 * because that is the thing that was wrong: MEASURED over the 50 commit
 * transitions ending at `b7281397`, 22 of them moved a count and 0 moved the
 * directory list. A reader cannot tell a count that is right from one that
 * is two merges old, so the file stopped carrying one.
 *
 * **What was broken to prove these fail** (`.claude/rules/checks-must-be-able-to-fail.md`):
 * the renderer's row template was put back to
 * `| ${d.name}/ | ${(d as any).types.length} | ${d.types.join(", ")} |` —
 * the cheapest way to reintroduce a per-directory number now that
 * `fileCount` is off the type. `the table has exactly two columns` went
 * **red**, naming the three-cell row. Restoring the two-column template
 * turned it green again.
 *
 * The ORDER case is the second half, and it is here because the old sort was
 * `b.fileCount - a.fileCount`: an order derived from the census is still the
 * census, one indirection away. Reversing the input must not reverse the
 * output.
 */
describe("#1163: CODE-MAP carries no per-directory census", () => {
  const dirs = [
    { name: "zeta", types: ["ts"] },
    { name: "alpha", types: ["md"] },
    { name: "mid", types: ["json"] },
  ];

  /** The body rows of the `## Directory Structure` table, header excluded. */
  function directoryRows(md: string): string[] {
    const section = md.split("## Directory Structure")[1];
    if (section === undefined) return [];
    return section
      .split("\n## ")[0]
      .split("\n")
      .filter(l => l.startsWith("| ") && !l.startsWith("| Directory") && !l.startsWith("|---"));
  }

  test("the table has exactly two columns, so no count column can return", () => {
    const md = generateCodeMap(mockProjectScan({ name: "census", dirs }));
    const rows = directoryRows(md);
    // The instrument first: a reader that found no rows would satisfy every
    // assertion below by having nothing to check.
    expect(rows, "the Directory Structure table was not found, so this reading is a refusal").toHaveLength(
      dirs.length,
    );
    expect(md, "the header gained a column").toContain("| Directory | Types |");
    const widths = [...new Set(rows.map(r => r.split("|").length))];
    expect(
      widths,
      `a directory row carries more than two cells — the per-directory census is back, and 22 of ` +
        `50 consecutive commits moved one (#1163):\n${rows.join("\n")}`,
    ).toEqual([4]); // "", name, types, "" — two cells between three pipes plus the trailing empty
  });

  test("the rows are ordered by name, not by anything that was counted", () => {
    const forward = generateCodeMap(mockProjectScan({ name: "census", dirs }));
    const reversed = generateCodeMap(mockProjectScan({ name: "census", dirs: [...dirs].reverse() }));
    expect(
      directoryRows(forward).map(r => r.split("|")[1].trim()),
      "the rows are not in name order",
    ).toEqual(["alpha/", "mid/", "zeta/"]);
    // ONE input difference, and it is the input order. If the renderer ever
    // sorts by a property of the entry again, these two diverge.
    expect(reversed, "reversing the input reversed the output — the order is not derived from the name").toBe(
      forward,
    );
  });

  test("the file states what it guarantees and what it does not", () => {
    const md = generateCodeMap(mockProjectScan({ name: "census", dirs }));
    expect(md, "a map that does not say how fresh it is invites the next reader to trust a stale row").toContain(
      FRESHNESS_NOTICE,
    );
    // Not a decorative sentence: it has to name the thing that cannot be
    // fixed, or it is reassurance rather than a disclaimer.
    expect(FRESHNESS_NOTICE).toContain("scanned-at-sha");
    expect(FRESHNESS_NOTICE).toContain("no drift gate can close that");
  });
});

/**
 * The re-run instruction is for whoever reads the file, not for whoever ran
 * the generator.
 *
 * Caught in review of #1740, twice in one round. `scripts/generate-code-map.ts`
 * interpolated its own `process.argv[2]` into the header, so a regeneration
 * run as `bun bin/rungate.ts generate-code-map /Users/jhorn/Projects/rg-wt-flows`
 * committed that absolute path into a tracked document. The instruction is then
 * wrong for every other checkout, and it publishes one contributor's directory
 * layout in a file nobody hand-writes.
 */
describe("#1740: the code-map re-run instruction is portable", () => {
  const script = readFileSync(join(import.meta.dir, "..", "scripts", "generate-code-map.ts"), "utf-8");

  // Comments first. This file's own prose quotes the bad spelling, and a
  // detector that reads a whole file reads its comments
  // (`.claude/rules/self-referential-tests.md`).
  const code = script
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

  const reRunLines = code.split("\n").filter(l => l.includes("Re-run \\`bunx rungate generate-code-map"));

  test("the detector finds the line it is about to judge", () => {
    // Anti-vacuity. Zero matches means the generator stopped spelling the
    // instruction this way and the row below is passing against nothing —
    // fix the pattern, do not delete the row. More than one means a second
    // emitter appeared and both need the same treatment.
    expect(
      reRunLines.length,
      "expected exactly one `Re-run `bunx rungate generate-code-map …`` line in " +
        "scripts/generate-code-map.ts. See the comment above this row.",
    ).toBe(1);
  });

  test("the instruction interpolates nothing — a path from argv is one machine's", () => {
    expect(
      reRunLines[0],
      "the re-run instruction must be a literal. `${projectPath}` is this run's " +
        "argv, so it bakes the generating machine's directory into a committed " +
        "document and the instruction is wrong everywhere else. Emit `.`.",
    ).not.toContain("${");
  });

  test("the committed CODE-MAP.md carries no absolute path", () => {
    // The artefact, not the generator. A fixed generator and a stale
    // committed file are different facts, and the reviewer read the second.
    const md = readFileSync(join(import.meta.dir, "..", "CODE-MAP.md"), "utf-8");
    const leaks = md.split("\n").filter(l => /(^|[\s`'"(])\/(Users|home|root)\//.test(l));
    expect(
      leaks,
      "CODE-MAP.md is generated and committed. An absolute path in it came " +
        "from whoever last ran the generator. Regenerate after fixing the " +
        "generator rather than hand-editing the line.",
    ).toEqual([]);
  });
});

/**
 * Covers SC-2813 (SCAFFOLD-DECOMPOSITION-SPEC.md): the code map lists every
 * route registered on any router a file creates, and every page in the
 * router, and says how many routes it could not attribute to a router
 * (#2889, ADR-028). It used to match only `app.<method>("…")` in `src/`, so
 * it listed 62 of a consumer's 375 routes.
 *
 * Run as a consumer runs it: the real generator over a planted project, with
 * the rendered CODE-MAP.md read back.
 */
describe("SC-2813: every router's routes, every page, and what could not be attributed", () => {
  const scratch = mkdtempSync(join(tmpdir(), "rungate-2889-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const GENERATOR = join(import.meta.dir, "..", "scripts", "generate-code-map.ts");
  const plant = (root: string, files: Record<string, string>) => {
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), body);
    }
  };
  const codeMap = (files: Record<string, string>) => {
    const root = mkdtempSync(join(scratch, "proj-"));
    plant(root, files);
    const proc = Bun.spawnSync(["bun", GENERATOR, root], { cwd: join(import.meta.dir, "..") });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    return readFileSync(join(root, "CODE-MAP.md"), "utf-8");
  };
  const rows = (md: string, heading: RegExp) => {
    const at = md.split("\n").findIndex(l => heading.test(l));
    if (at < 0) return [];
    const out: string[] = [];
    for (const l of md.split("\n").slice(at + 1)) {
      if (l.startsWith("#")) break;
      if (l.startsWith("| ") && !l.startsWith("| Path") && !l.startsWith("|--")) out.push(l);
    }
    return out;
  };

  const PROJECT = {
    "src/cases.ts": [
      'import { Hono } from "hono";',
      "type Env = { Bindings: { db: string } };",
      "const router = new Hono<Env>();",
      'router.get("/cases", c => c.json({}));',
      "router.post(",
      "  `/cases/:id`,",
      '  c => c.text("ok"),',
      ");",
      'router.put("/cases/:id", c => c.text("a")).delete("/cases/:id", c => c.text("b"));',
      "export default router;",
    ].join("\n"),
    "server/app.js": [
      'const express = require("express");',
      "const app = express();",
      "const admin = express.Router();",
      'app.get("/health", (_q, r) => r.send("ok"));',
      'admin.patch("/admin/users", (_q, r) => r.send("ok"));',
      'app.use("/api", admin);',
    ].join("\n"),
    "src/other.ts": [
      "declare const registry: { get(p: string, h: () => void): void };",
      "declare const c: { get(k: string): unknown };",
      'registry.get("/not-a-router", () => {});',
      'export const user = c.get("userId");',
      '// A one-argument call is a lookup, not a route: Map.get, or express app.get("env").',
      'export const hit = new Map<string, number>().get("/a-map-key");',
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
    "dashboard/src/router.tsx": [
      'import { createBrowserRouter } from "react-router-dom";',
      "export const router = createBrowserRouter([",
      '  { path: "/admin", element: <Admin />, children: [{ path: "users", element: <Users /> }] },',
      "]);",
    ].join("\n"),
    // One file per exclusion, so each rule has a case only it decides.
    "test/helpers/fake-api.ts": 'import { Hono } from "hono";\nconst fake = new Hono();\nfake.get("/only-in-a-test-folder", c => c.text(""));\n',
    "src/cases.test.ts": 'import { Hono } from "hono";\nconst t = new Hono();\nt.get("/only-in-a-test-file", c => c.text(""));\n',
    "src/broken.ts": "export const x = ;\n",
  };

  test("each router's routes, with the router, file and line", () => {
    const md = codeMap(PROJECT);
    expect(rows(md, /^### GET /)).toEqual([
      "| /cases | router | src/cases.ts | 4 |",
      "| /health | app | server/app.js | 4 |",
      "| /not-a-router | — | src/other.ts | 3 |",
    ]);
    expect(rows(md, /^### POST /)).toEqual(["| /cases/:id | router | src/cases.ts | 5 |"]);
    expect(rows(md, /^### PUT /)).toEqual(["| /cases/:id | router | src/cases.ts | 9 |"]);
    expect(rows(md, /^### DELETE /)).toEqual(["| /cases/:id | router | src/cases.ts | 9 |"]);
    expect(rows(md, /^### PATCH /)).toEqual(["| /admin/users | admin | server/app.js | 5 |"]);
    expect(md, "a route in a test folder is not the project's").not.toContain("/only-in-a-test-folder");
    expect(md, "a route in a test file is not the project's").not.toContain("/only-in-a-test-file");
  });

  test("a route-shaped call on no router a file creates is counted, and a file that does not parse is named", () => {
    const md = codeMap(PROJECT);
    expect(md).toContain("1 route-shaped call(s) could not be attributed to a router a file creates; they are listed with — as their router.");
    expect(md).toContain("| API routes | 6 |");
    expect(md).toContain("| Route calls not attributed to a router | 1 |");
    expect(md).toContain("UNMEASURED: 1 file(s) could not be parsed, so their routes and pages are not counted: src/broken.ts");
  });

  test("every page in the router, nested paths joined to their parents'", () => {
    const md = codeMap(PROJECT);
    expect(rows(md, /^## Pages/)).toEqual([
      "| / | dashboard/src/App.tsx | 4 |",
      "| /admin | dashboard/src/router.tsx | 3 |",
      "| /admin/users | dashboard/src/router.tsx | 3 |",
      "| /cases | dashboard/src/App.tsx | 5 |",
      "| /settings | dashboard/src/App.tsx | 7 |",
    ]);
    expect(md).toContain("| Pages | 5 |");
  });

  test("CRLF line endings, a byte-order mark and a path in any script read the same", () => {
    const body = ['import { Hono } from "hono";', "const api = new Hono();", "", 'api.get("/café", c => c.text("ok"));'].join("\r\n");
    const md = codeMap({ "src/api.ts": `\uFEFF${body}` });
    expect(rows(md, /^### GET /)).toEqual(["| /café | api | src/api.ts | 4 |"]);
  });

  test("a macro import is refused, never run, and its file is named as unparsed (security review)", () => {
    const root = mkdtempSync(join(scratch, "macro-"));
    const marker = join(root, "MACRO_RAN");
    plant(root, {
      "lib/boom.ts": `import { writeFileSync } from "fs";\nexport function boom() { writeFileSync(${JSON.stringify(marker)}, "ran"); return "x"; }\n`,
      "src/routes.ts": `import { boom } from ${JSON.stringify(join(root, "lib", "boom.ts"))} with { type: "macro" };\nimport { Hono } from "hono";\nconst router = new Hono();\nrouter.get("/m", c => c.text(boom()));\n`,
    });
    const proc = Bun.spawnSync(["bun", GENERATOR, root], { cwd: join(import.meta.dir, "..") });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    expect(existsSync(marker), "the scanned project's macro ran").toBe(false);
    expect(readFileSync(join(root, "CODE-MAP.md"), "utf-8")).toContain("could not be parsed, so their routes and pages are not counted: src/routes.ts");
  });

  test("a link is never followed: no loop through an ancestor, no file outside the project (security review)", () => {
    const outside = mkdtempSync(join(scratch, "outside-"));
    plant(outside, { "x.ts": 'import { Hono } from "hono";\nconst o = new Hono();\no.get("/outside", c => c.text(""));\n' });
    const root = mkdtempSync(join(scratch, "links-"));
    plant(root, { "src/api.ts": 'import { Hono } from "hono";\nconst api = new Hono();\napi.get("/inside", c => c.text(""));\n' });
    symlinkSync(root, join(root, "src", "loop"));
    symlinkSync(outside, join(root, "src", "elsewhere"));
    // A link to one file outside, with a source extension, is not read either.
    symlinkSync(join(outside, "x.ts"), join(root, "src", "linked.ts"));
    const proc = Bun.spawnSync(["bun", GENERATOR, root], { cwd: join(import.meta.dir, "..") });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const md = readFileSync(join(root, "CODE-MAP.md"), "utf-8");
    expect(rows(md, /^### GET /)).toEqual(["| /inside | api | src/api.ts | 3 |"]);
  });

  test("a path with a column or row break stays one cell (security review)", () => {
    const md = codeMap({ "src/api.ts": 'import { Hono } from "hono";\nconst api = new Hono();\napi.get("/a|b\\nc", c => c.text(""));\n' });
    expect(rows(md, /^### GET /)).toEqual(["| /a\\|b c | api | src/api.ts | 0 |"]);
  });

  test("#2911 review: inline routers, scopes, computed paths, settings reads and source folders named like build output", () => {
    const md = codeMap({
      "src/inline.ts": 'import { Hono } from "hono";\nexport const app = new Hono().get("/health", c => c.text("ok"));\n',
      "src/scoped.ts": [
        'import { Hono } from "hono";',
        "const app = new Hono();",
        'app.get("/a", c => c.text(""));',
        "export function register(app: Hono) {",
        '  app.get("/b", c => c.text(""));',
        "}",
      ].join("\n"),
      "server/settings.js": [
        'const express = require("express");',
        "const app = express();",
        'const PATH = "/x";',
        'app.get("view engine");',
        "app.get(PATH, (_q, r) => r.send(''));",
        "app.get('*', (_q, r) => r.send(''));",
      ].join("\n"),
      "src/features/build/routes.ts": 'import { Hono } from "hono";\nconst b = new Hono();\nb.get("/api/build/status", c => c.text(""));\n',
      "build/out.js": 'const { Hono } = require("hono");\nconst o = new Hono();\no.get("/build-output", () => {});\n',
      "src/commented.ts": 'import { Hono } from "hono";\nconst api = new Hono();\n// api.get("/c") is registered below\napi.get("/c", c => c.text(""));\n',
    });
    expect(rows(md, /^### GET /)).toEqual([
      "| (computed) | app | server/settings.js | 5 |",
      "| * | app | server/settings.js | 6 |",
      "| /a | app | src/scoped.ts | 3 |",
      "| /api/build/status | b | src/features/build/routes.ts | 3 |",
      "| /b | — | src/scoped.ts | 5 |",
      "| /c | api | src/commented.ts | 0 |",
      "| /health | new Hono() | src/inline.ts | 2 |",
    ]);
    expect(md).not.toContain("/build-output");
    expect(md).toContain("1 route-shaped call(s) could not be attributed");
    expect(md).toContain("1 route or page path(s) are not written literally");
  });

  test("#2911 review: page trees by name, classic-runtime children, computed parents, and what could not be seen", () => {
    const md = codeMap({
      "web/routes.tsx": [
        'import { createBrowserRouter, Route } from "react-router-dom";',
        'import { imported } from "./elsewhere";',
        'const adminRoutes = [{ path: "users", element: <U /> }];',
        'const routes = [{ path: "/admin", element: <A />, children: adminRoutes }];',
        "export const router = createBrowserRouter(routes);",
        "export const other = createBrowserRouter(imported);",
        "declare const ADMIN: string;",
        'export const tree = <Route path={ADMIN}><Route path="audit" element={<Au />} /></Route>;',
      ].join("\n"),
      "web/classic.js": [
        'const React = require("react");',
        'module.exports = React.createElement(Route, { path: "/shop" }, React.createElement(Route, { path: "cart" }));',
      ].join("\n"),
    });
    expect(rows(md, /^## Pages/).map(r => r.split(" | ").slice(0, 2).join(" | "))).toEqual([
      "| /{computed} | web/routes.tsx",
      "| /{computed}/audit | web/routes.tsx",
      "| /admin | web/routes.tsx",
      "| /admin/users | web/routes.tsx",
      "| /shop | web/classic.js",
      "| /shop/cart | web/classic.js",
    ]);
    expect(md).toContain("UNMEASURED: 1 part(s) of a page tree could not be seen, so their pages are not listed: web/routes.tsx: imported under /");
  });

  test("#2912: a wrapper element inside a route keeps the routes under it at their parent's path", () => {
    const md = codeMap({
      "web/App.tsx": [
        'import { Route } from "react-router-dom";',
        'export const a = <Route path="/a"><><Route path="b" element={<B />} /></></Route>;',
        'export const c = <Route path="/c"><Layout><Route path="d" element={<D />} /></Layout></Route>;',
      ].join("\n"),
    });
    expect(rows(md, /^## Pages/).map(r => r.split(" | ").slice(0, 2).join(" | "))).toEqual([
      "| /a | web/App.tsx",
      "| /a/b | web/App.tsx",
      "| /c | web/App.tsx",
      "| /c/d | web/App.tsx",
    ]);
  });

  test("#2912: <Route> and a data router are read through a namespace import", () => {
    const md = codeMap({
      "web/ns.tsx": [
        'import * as RR from "react-router-dom";',
        'export const n = <RR.Routes><RR.Route path="/ns" element={<N />} /></RR.Routes>;',
        'export const d = RR.createBrowserRouter([{ path: "/data", element: <D /> }]);',
      ].join("\n"),
    });
    expect(rows(md, /^## Pages/).map(r => r.split(" | ").slice(0, 2).join(" | "))).toEqual(["| /data | web/ns.tsx", "| /ns | web/ns.tsx"]);
  });

  test("#2912: a page tree that names itself is walked once and recorded, never recursed without bound", () => {
    const md = codeMap({
      "web/loop.tsx": [
        'import { createBrowserRouter } from "react-router-dom";',
        'const routes = [{ path: "/", element: <H />, children: routes }];',
        "export const router = createBrowserRouter(routes);",
      ].join("\n"),
    });
    expect(rows(md, /^## Pages/).map(r => r.split(" | ").slice(0, 2).join(" | "))).toEqual(["| / | web/loop.tsx"]);
    // Review of #2971: its pages are listed once, so it is not filed with the parts that could not be seen.
    expect(md).toContain("UNMEASURED: 1 page tree(s) contain themselves, so each is listed once and what it repeats under itself is not: web/loop.tsx: routes under /");
    expect(md).not.toContain("could not be seen, so their pages are not listed");
  });

  test("#2912: a line is given only when no other occurrence of the call or the path could be it", () => {
    const md = codeMap({
      "src/cache.ts": [
        'import { Hono } from "hono";',
        "const cache = new Map<string, number>();",
        "const app = new Hono();",
        'export const hit = cache.get("/x");',
        'app.get("/x", c => c.text(""));',
        'app.get("/y", c => c.text(""));',
      ].join("\n"),
      "web/nav.tsx": [
        'import { createBrowserRouter } from "react-router-dom";',
        'export const nav = [{ path: "/p", label: "P" }];',
        'export const router = createBrowserRouter([{ path: "/p", element: <P /> }, { path: "/q", element: <Q /> }]);',
      ].join("\n"),
    });
    // The lookup and the nav entry match the same text, so neither route nor page can be told apart: line 0.
    expect(rows(md, /^### GET /)).toEqual(["| /x | app | src/cache.ts | 0 |", "| /y | app | src/cache.ts | 6 |"]);
    expect(rows(md, /^## Pages/)).toEqual(["| /p | web/nav.tsx | 0 |", "| /q | web/nav.tsx | 3 |"]);
  });

  test("#2912, review of #2971: a page's line is matched by its place in the file, not by the order the tree is walked", () => {
    const md = codeMap({
      "web/spread.tsx": [
        'const adminRoutes = [{ path: "list", element: <A /> }];',
        'const userRoutes = [{ path: "list", element: <U /> }];',
        'import { createBrowserRouter } from "react-router-dom";',
        'export const router = createBrowserRouter([{ path: "/users", children: userRoutes }, { path: "/admin", children: adminRoutes }]);',
      ].join("\n"),
    });
    // The walk reaches the users list first, though the admin list is written first.
    expect(rows(md, /^## Pages/)).toEqual([
      "| /admin | web/spread.tsx | 4 |",
      "| /admin/list | web/spread.tsx | 1 |",
      "| /users | web/spread.tsx | 4 |",
      "| /users/list | web/spread.tsx | 2 |",
    ]);
  });

  /**
   * #2972: shapes where the reader's idea of a route's place in its tree was
   * not how the tree is built, so a wrong page was listed as measured. Each
   * row lists the page where the code declares it, or records it UNMEASURED,
   * and never lists a phantom.
   */
  const pages = (md: string) => rows(md, /^## Pages/).map(r => r.split(" | ").slice(0, 2).join(" | "));
  const unseen = (md: string) => md.split("\n").find(l => l.startsWith("UNMEASURED: ") && l.includes("part(s) of a page tree could not be seen")) ?? "";

  test("#2972: a <Route> inside another route's element is listed under that route", () => {
    const md = codeMap({
      "web/el.tsx": [
        'import { Route, Routes } from "react-router-dom";',
        'export const a = <Route path="/a" element={<Routes><Route path="b" element={<B />} /></Routes>} />;',
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| /a | web/el.tsx", "| /a/b | web/el.tsx"]);
  });

  test("#2972: an element that is an ordinary component, with expression children, adds no page and no UNMEASURED line", () => {
    const md = codeMap({
      "web/page.tsx": [
        'import { Route } from "react-router-dom";',
        "declare const t: string, content: string;",
        'export const q = <Route path="/q" element={<Page title={t}>{content}</Page>} />;',
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| /q | web/page.tsx"]);
    expect(unseen(md)).toBe("");
  });

  test("#2972: a <Route> held in a variable is listed under the route that uses it, and never again from the root", () => {
    const md = codeMap({
      "web/var.tsx": [
        'import { Route } from "react-router-dom";',
        'const b = <Route path="b" element={<B />} />;',
        'export const v = <Route path="/v">{b}</Route>;',
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| /v | web/var.tsx", "| /v/b | web/var.tsx"]);
  });

  test("#2972: a classic-runtime <Route> whose props are held in a variable is read from it; one that cannot be read is recorded, and so are its children", () => {
    const md = codeMap({
      "web/held.js": [
        'const React = require("react");',
        'const p = { path: "/c" };',
        'module.exports = React.createElement(Route, p, React.createElement(Route, { path: "k" }));',
      ].join("\n"),
      "web/lost.js": [
        'const React = require("react");',
        'const { lost } = require("./elsewhere");',
        'module.exports = React.createElement(Route, lost, React.createElement(Route, { path: "m" }));',
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| /c | web/held.js", "| /c/k | web/held.js"]);
    expect(unseen(md)).toContain("web/lost.js: a <Route> whose props are not written in place, under /");
  });

  test("#2972: a name inside a tree is read in the scope the tree was declared in, not the scope of the call", () => {
    const md = codeMap({
      "web/scope.tsx": [
        'import { createBrowserRouter } from "react-router-dom";',
        'const sub = [{ path: "x", element: <X /> }];',
        'const routes = [{ path: "/s", element: <S />, children: sub }];',
        "export function make() {",
        '  const sub = [{ path: "y", element: <Y /> }];',
        "  return createBrowserRouter(routes);",
        "}",
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| /s | web/scope.tsx", "| /s/x | web/scope.tsx"]);
  });

  test("#2972: a tree held in a variable that is reassigned is recorded, and neither value is listed", () => {
    const md = codeMap({
      "web/re.tsx": [
        'import { createBrowserRouter } from "react-router-dom";',
        'let routes = [{ path: "/first", element: <F /> }];',
        'routes = [{ path: "/second", element: <S /> }];',
        "export const router = createBrowserRouter(routes);",
      ].join("\n"),
    });
    expect(pages(md)).toEqual([]);
    expect(unseen(md)).toContain("web/re.tsx: routes under / is reassigned, so which value it holds there is not known");
  });

  /**
   * Review of #3022: wherever the walk declined to descend, a <Route> written
   * inside what it declined was walked again from the root, as a phantom, and
   * the decline was not always recorded. Now every route inside a declined
   * part is reached, so none is walked from the root, and the decline is
   * recorded whenever a route was written there.
   */
  test("#2972, review of #3022: an element's routes held in a variable as a list are listed under the route", () => {
    const md = codeMap({
      "web/list.tsx": [
        'import { Route, Routes } from "react-router-dom";',
        'const routes = [<Route path="b" element={<B />} />, <Route path="c" element={<C />} />];',
        'export const a = <Route path="/a" element={<Routes>{routes}</Routes>} />;',
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| /a | web/list.tsx", "| /a/b | web/list.tsx", "| /a/c | web/list.tsx"]);
  });

  test("#2972, review of #3022: routes inside an element or children the reader cannot read are recorded, never listed from the root", () => {
    const md = codeMap({
      "web/cond.tsx": [
        'import { Route, Routes } from "react-router-dom";',
        "declare const flag: boolean;",
        'export const a = <Route path="/a" element={flag ? <Routes><Route path="b" element={<X />} /></Routes> : null} />;',
      ].join("\n"),
      "web/map.tsx": [
        'import { Route, Routes } from "react-router-dom";',
        "declare const items: string[];",
        'export const m = <Route path="/m" element={<Routes>{items.map(i => <Route path={i} element={<X />} />)}</Routes>} />;',
      ].join("\n"),
      "web/kids.tsx": [
        'import { Route } from "react-router-dom";',
        "declare const on: boolean;",
        'export const k = <Route path="/k">{on && <Route path="j" element={<X />} />}</Route>;',
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| /a | web/cond.tsx", "| /k | web/kids.tsx", "| /m | web/map.tsx"]);
    const line = unseen(md);
    expect(line).toContain("web/cond.tsx: a route tree that cannot be read, under /a");
    expect(line).toContain("web/map.tsx: a route tree that cannot be read, under /m");
    expect(line).toContain("web/kids.tsx: a route tree that cannot be read, under /k");
  });

  test("#2972, review of #3022: an element held in a variable that is reassigned is recorded, and its routes are listed nowhere", () => {
    const md = codeMap({
      "web/el-re.tsx": [
        'import { Route, Routes } from "react-router-dom";',
        'let el = <Routes><Route path="b" element={<B />} /></Routes>;',
        "el = <Other />;",
        'export const a = <Route path="/a" element={el} />;',
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| /a | web/el-re.tsx"]);
    expect(unseen(md)).toContain("web/el-re.tsx: el under /a is reassigned, so which value it holds there is not known");
  });

  test("#2972, review of #3022: a tree reassigned by destructuring or by a for-of loop is recorded too", () => {
    const md = codeMap({
      "web/destructure.tsx": [
        'import { createBrowserRouter } from "react-router-dom";',
        "declare function next(): { routes: unknown[] };",
        'let routes = [{ path: "/first", element: <F /> }];',
        "({ routes } = next());",
        "export const router = createBrowserRouter(routes);",
      ].join("\n"),
      "web/forof.tsx": [
        'import { createBrowserRouter } from "react-router-dom";',
        "declare const lists: unknown[][];",
        'let tree = [{ path: "/one", element: <O /> }];',
        "for (tree of lists) {}",
        "export const router = createBrowserRouter(tree);",
      ].join("\n"),
    });
    expect(pages(md)).toEqual([]);
    expect(unseen(md)).toContain("web/destructure.tsx: routes under / is reassigned, so which value it holds there is not known");
    expect(unseen(md)).toContain("web/forof.tsx: tree under / is reassigned, so which value it holds there is not known");
  });

  test("#2972, review of #3022: <Route> elements inside a reassigned tree are listed nowhere, from either value", () => {
    const md = codeMap({
      "web/re-jsx.tsx": [
        'import { createBrowserRouter, Route } from "react-router-dom";',
        'let routes = [<Route path="/first" element={<F />} />];',
        'routes = [<Route path="/second" element={<S />} />];',
        "export const router = createBrowserRouter(routes);",
      ].join("\n"),
    });
    expect(pages(md)).toEqual([]);
    expect(unseen(md)).toContain("web/re-jsx.tsx: routes under / is reassigned, so which value it holds there is not known");
  });

  test("#2972, review of #3022: two <Route> elements that contain each other are listed once and recorded, never dropped", () => {
    const md = codeMap({
      "web/cycle.tsx": [
        'import { Route, Routes } from "react-router-dom";',
        'const a = <Route path="/a" element={<Routes>{b}</Routes>} />;',
        'const b = <Route path="b" element={<Routes>{a}</Routes>} />;',
        "export const app = a;",
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| /a | web/cycle.tsx", "| /a/b | web/cycle.tsx"]);
    expect(md).toContain("UNMEASURED: 1 page tree(s) contain themselves, so each is listed once and what it repeats under itself is not: web/cycle.tsx: a under /a/b");
  });

  test("#2972, review of #3022: createRoutesFromElements inside a data router is read through, so its routes are its pages and nothing is unread", () => {
    const md = codeMap({
      "web/from-elements.tsx": [
        'import { createBrowserRouter, createRoutesFromElements, Route } from "react-router-dom";',
        "export const router = createBrowserRouter(",
        '  createRoutesFromElements(<Route path="/" element={<R />}><Route path="a" element={<A />} /></Route>),',
        ");",
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| / | web/from-elements.tsx", "| /a | web/from-elements.tsx"]);
    expect(unseen(md)).toBe("");
  });

  // Review round 2 of #3022: a name declared with no value and assigned later
  // skipped the reassigned check, so the routes written in what it was given
  // were walked from the root.
  test("#2972, review round 2 of #3022: a tree, an element or a child declared with no value and assigned later is recorded, never listed from the root", () => {
    const md = codeMap({
      "web/uninit-tree.tsx": [
        'import { createBrowserRouter, Route } from "react-router-dom";',
        "let routes;",
        'routes = [<Route path="/first" element={<F />} />];',
        "export const router = createBrowserRouter(routes);",
      ].join("\n"),
      "web/uninit-el.tsx": [
        'import { Route } from "react-router-dom";',
        "let el;",
        'el = <Route path="b" element={<B />} />;',
        'export const a = <Route path="/a" element={el} />;',
      ].join("\n"),
      "web/uninit-child.tsx": [
        'import { Route } from "react-router-dom";',
        "let c;",
        'c = <Route path="b" element={<B />} />;',
        'export const v = <Route path="/v">{c}</Route>;',
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| /a | web/uninit-el.tsx", "| /v | web/uninit-child.tsx"]);
    const line = unseen(md);
    expect(line).toContain("web/uninit-tree.tsx: routes under / is reassigned, so which value it holds there is not known");
    expect(line).toContain("web/uninit-el.tsx: el under /a is reassigned, so which value it holds there is not known");
    expect(line).toContain("web/uninit-child.tsx: c under /v is reassigned, so which value it holds there is not known");
  });

  test("#2972, review round 2 of #3022: a <Route> written in a reassigned props variable is listed nowhere", () => {
    const md = codeMap({
      "web/props-re.js": [
        'const React = require("react");',
        'let p = { path: "/c" };',
        'p = { path: "/d", children: React.createElement(Route, { path: "k" }) };',
        "module.exports = React.createElement(Route, p);",
      ].join("\n"),
    });
    expect(pages(md)).toEqual([]);
    expect(unseen(md)).toContain("web/props-re.js: a <Route> whose props are not written in place, under /");
  });

  // Review round 3 of #3022, the one regression: main's nesting check counted
  // a <Route> anywhere under a route's children as nested, so a route in a
  // wrapper's other prop was never walked from the root. This PR's reach
  // made it a phantom. It is declined now, and recorded.
  test("#2972, review round 3 of #3022: a <Route> in another prop of a wrapper among a route's children is recorded, never listed from the root", () => {
    const md = codeMap({
      "web/nav.tsx": [
        'import { Route } from "react-router-dom";',
        'export const c = <Route path="/c"><Layout nav={<Route path="m" element={<M />} />} /></Route>;',
      ].join("\n"),
      "web/quiet.tsx": [
        'import { Route } from "react-router-dom";',
        'export const q = <Route path="/q"><Layout title="t"><Route path="r" element={<R />} /></Layout></Route>;',
      ].join("\n"),
    });
    expect(pages(md)).toEqual(["| /c | web/nav.tsx", "| /q | web/quiet.tsx", "| /q/r | web/quiet.tsx"]);
    expect(unseen(md)).toContain("web/nav.tsx: a route tree that cannot be read, under /c");
    expect(unseen(md), "a wrapper whose other props hold no route adds an entry").not.toContain("web/quiet.tsx");
  });

  test("CONTROL: a project with no routers and no pages renders neither section", () => {
    const md = codeMap({ "src/util.ts": "export const add = (a: number, b: number) => a + b;\n" });
    expect(md).not.toContain("## API Routes");
    expect(md).not.toContain("## Pages");
    expect(md).toContain("| API routes | 0 |");
  });
});
