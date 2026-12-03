/**
 * The boundary table of #3474 gives every published command to exactly one
 * package, and a package ships what its scripts reach. This is the first half
 * of SC-2833 (SCAFFOLD-DECOMPOSITION-SPEC.md); its closure clause stays open
 * until #3539 reads runtime paths with a parser that fails closed, so this file cites the criterion
 * and does not claim it.
 *
 * What was broken to make each case fail: delete a row (no package), repeat a
 * row (two packages), remove a reached file from the shipped set (an import
 * for `worktrees`, a runtime read for `rungate`). The same four are asserted
 * below as cases, so they are re-run, not described.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  assembledFiles,
  bunImportClosure,
  boundaryViolations,
  closureOf,
  packageShipViolations,
  secondWalkViolations,
  publishedCommandScripts,
  readBoundaryTable,
  shippedSet,
  tableViolations,
  type BoundaryTable,
} from "../lib/package-boundaries";
import { candidatePaths, packageClosureViolations } from "../lib/package-closure";

const ROOT = join(import.meta.dir, "..");
const table = readBoundaryTable(ROOT);
const published = [...publishedCommandScripts(ROOT).keys()];

const without = (t: BoundaryTable, command: string): BoundaryTable => ({
  packages: Object.fromEntries(
    Object.entries(t.packages).map(([p, cs]) => [p, cs.filter(c => c !== command)]),
  ),
});

describe("#3474: the boundary table", () => {
  test("the table as committed has no violation", () => {
    expect(tableViolations(ROOT)).toEqual([]);
  }, 60_000); // walks every package's closure; 7s measured with other suites running

  test("the published commands were read (not an empty set)", () => {
    expect(published.length).toBeGreaterThan(40);
    expect(published).toContain("claim-files");
    expect(published).toContain("status-view"); // `rungate board` dispatches here
    expect(published).toContain("fleet-view"); // a command whose script is in lib/
  });

  test("a command in no package is refused, by name", () => {
    const v = boundaryViolations(published, without(table, "claim-files"));
    expect(v).toEqual(["claim-files is published and in no package"]);
  });

  test("a command in two packages is refused, naming both", () => {
    const two: BoundaryTable = {
      packages: { ...table.packages, review: [...table.packages.review, "claim-files"] },
    };
    expect(boundaryViolations(published, two)).toEqual([
      "claim-files is in 2 packages: worktrees, review",
    ]);
  });

  test("a command repeated inside one package is refused", () => {
    const dup: BoundaryTable = {
      packages: { ...table.packages, worktrees: [...table.packages.worktrees, "claim-files"] },
    };
    expect(boundaryViolations(published, dup)[0]).toContain("claim-files is in 2 packages");
  });

  test("a row naming a command nobody publishes is refused", () => {
    const ghost: BoundaryTable = { packages: { ...table.packages, board: [...table.packages.board, "no-such"] } };
    expect(boundaryViolations(published, ghost)).toEqual([
      "no-such is in the table (board) but is not a published command",
    ]);
  });

  test("an unreadable or misshapen table throws instead of reading as empty", () => {
    expect(() => readBoundaryTable(join(ROOT, "test"))).toThrow(); // no such file
    const dir = mkdtempSync(join(tmpdir(), "pkg-boundaries-"));
    try {
      mkdirSync(join(dir, "config"));
      const write = (v: unknown) => writeFileSync(join(dir, "config/package-boundaries.json"), JSON.stringify(v));
      write({});
      expect(() => readBoundaryTable(dir)).toThrow('no "packages" object');
      write({ packages: [] });
      expect(() => readBoundaryTable(dir)).toThrow('no "packages" object');
      write({ packages: { board: "plan-spec" } });
      expect(() => readBoundaryTable(dir)).toThrow("must be an array");
      write({ packages: { board: [1] } });
      expect(() => readBoundaryTable(dir)).toThrow("must be an array");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#3474: a package ships what its scripts reach", () => {
  test("the walk is not vacuous: worktrees reaches its two scripts plus lib files", () => {
    const files = assembledFiles(ROOT, table, "worktrees");
    expect(files.has("scripts/claim-files.ts")).toBe(true);
    expect(files.has("scripts/verify-merge-ref.ts")).toBe(true);
    expect(files.size).toBeGreaterThan(2);
  });

  test("a file an import reaches, missing from the shipped set, is refused", () => {
    const shipped = new Set(assembledFiles(ROOT, table, "worktrees"));
    const imported = [...shipped].find(f => f.startsWith("lib/")) as string;
    shipped.delete(imported);
    const v = packageShipViolations(ROOT, table, "worktrees", shipped);
    expect(v.some(x => x.includes(`reaches ${imported}, which the package does not ship`))).toBe(true);
  });

  test("a file a runtime read reaches, missing from the shipped set, is refused", () => {
    // `create-sc` reads config/matcher-registry.json from its own location.
    const reached = closureOf(ROOT, ["scripts/create-sc.ts"]);
    expect(reached.has("config/matcher-registry.json")).toBe(true);
    const shipped = new Set(shippedSet(ROOT, table, "rungate"));
    shipped.delete("config/matcher-registry.json");
    const v = packageShipViolations(ROOT, table, "rungate", shipped);
    expect(v.some(x => x.includes("config/matcher-registry.json"))).toBe(true);
  });

  test("every split-out package ships its own closure with no sibling's file missing", () => {
    for (const pkg of ["worktrees", "review", "board"]) {
      expect(packageShipViolations(ROOT, table, pkg, assembledFiles(ROOT, table, pkg))).toEqual([]);
    }
  }, 60_000);
});

describe("#3474: the readers follow what Bun follows", () => {
  const withTree = (files: Record<string, string>, run: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "pkg-js-spec-"));
    try {
      for (const [rel, body] of Object.entries(files)) {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        writeFileSync(join(dir, rel), body);
      }
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("a `.js` specifier also names its `.ts` source", () => {
    expect(candidatePaths("/r/lib/x.js")).toContain("/r/lib/x.ts");
    expect(candidatePaths("/r/lib/x")).not.toContain("/r/lib/x.ts.ts");
  });

  test("closureOf reaches lib/util.ts through `../lib/util.js`", () => {
    withTree({ "scripts/a.ts": 'import { u } from "../lib/util.js";\nu();\n', "lib/util.ts": "export const u = 1;\n" }, dir => {
      expect([...closureOf(dir, ["scripts/a.ts"])]).toContain("lib/util.ts");
    });
  });

  test("the second walk refuses a `.js`-spelled import of a `.ts` file files[] omits", () => {
    withTree({ "scripts/a.ts": 'import { u } from "../lib/util.js";\nu();\n', "lib/util.ts": "export const u = 1;\n" }, dir => {
      const v = packageClosureViolations(dir, new Set(["scripts/a.ts"]));
      expect(v.some(x => x.includes("lib/util.js") && x.includes("does not publish"))).toBe(true);
      expect(packageClosureViolations(dir, new Set(["scripts/a.ts", "lib/util.ts"]))).toEqual([]);
    });
  });

  test("two scripts sharing a basename are refused, not overwritten", () => {
    withTree({ "package.json": JSON.stringify({ files: ["scripts/fleet-view.ts"] }) }, dir => {
      expect(() => publishedCommandScripts(dir)).toThrow("share \"fleet-view\"");
    });
  });
});

describe("#3517: the import graph is read twice, by readers that share no parser", () => {
  const withTree = (files: Record<string, string>, run: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "pkg-bun-walk-"));
    try {
      for (const [rel, body] of Object.entries(files)) {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        writeFileSync(join(dir, rel), body);
      }
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("`import\"../lib/util\";` (no space) is read by both walks", () => {
    withTree({ "scripts/a.ts": 'import"../lib/util";\n', "lib/util.ts": "export const u = 1;\n" }, dir => {
      expect(closureOf(dir, ["scripts/a.ts"]).has("lib/util.ts")).toBe(true);
      expect(bunImportClosure(dir, ["scripts/a.ts"]).has("lib/util.ts")).toBe(true);
    });
  });

  test("a file only Bun reaches is UNMEASURED, and missing from a package that does not ship it", () => {
    withTree({ "scripts/a.ts": 'import"../lib/util";\n', "lib/util.ts": "export const u = 1;\n" }, dir => {
      // The first reader is handed an empty reading, as a spelling it misses would leave it.
      const v = secondWalkViolations(dir, "worktrees", "a", "scripts/a.ts", new Set(), new Set(["scripts/a.ts"]));
      expect(v).toContain("worktrees: a reaches lib/util.ts by an import the first reader did not see — UNMEASURED");
      expect(v).toContain("worktrees: a reaches lib/util.ts, which the package does not ship");
      // Agreeing readers and a shipped file: nothing to say.
      const both = new Set(["scripts/a.ts", "lib/util.ts"]);
      expect(secondWalkViolations(dir, "worktrees", "a", "scripts/a.ts", both, both)).toEqual([]);
    });
  });

  test("a script that is not on disk is not read, rather than throwing", () => {
    withTree({ "package.json": "{}" }, dir => {
      expect([...bunImportClosure(dir, ["scripts/gone.ts"])]).toEqual([]);
      expect(secondWalkViolations(dir, "worktrees", "gone", "scripts/gone.ts", new Set(), new Set())).toEqual([]);
    });
  });

  test("`import{u}from\"x\"` (no space after from) is read by the first reader", () => {
    withTree({ "scripts/a.ts": 'import{u}from"../lib/util";\n', "lib/util.ts": "export const u = 1;\n" }, dir => {
      expect(closureOf(dir, ["scripts/a.ts"]).has("lib/util.ts")).toBe(true);
    });
  });

  test("packageShipViolations reports an import only Bun reaches, from a planted package", () => {
    // A template-literal import(): Bun's scanner resolves it, closureOf does not read it.
    withTree({ "scripts/a.ts": "import(`../lib/util`);\n", "lib/util.ts": "export const u = 1;\n" }, dir => {
      const t: BoundaryTable = { packages: { worktrees: ["a"] } };
      const scripts = new Map([["a", "scripts/a.ts"]]);
      expect(closureOf(dir, ["scripts/a.ts"]).has("lib/util.ts")).toBe(false);
      const v = packageShipViolations(dir, t, "worktrees", new Set(["scripts/a.ts", "lib/util.ts"]), scripts);
      expect(v).toContain("worktrees: a reaches lib/util.ts by an import the first reader did not see — UNMEASURED");
    });
  });

  test("on the live tree every published script's second walk adds nothing the first lacks", () => {
    const scripts = [...publishedCommandScripts(ROOT).values()];
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      const first = closureOf(ROOT, [script]);
      const extra = [...bunImportClosure(ROOT, [script])].filter(f => !first.has(f));
      expect(extra, `${script}: reached by Bun, missed by the first reader`).toEqual([]);
    }
  });
});
