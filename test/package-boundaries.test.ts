/**
 * The boundary table of #3474 gives every published command to exactly one
 * package, and a package ships what its scripts reach. This is the first half
 * of SC-2833 (SCAFFOLD-DECOMPOSITION-SPEC.md); #3517 completes its closure
 * clause by reading imports and runtime reads with a parser, and claims it
 * in the last describe below.
 *
 * What was broken to make each case fail: delete a row (no package), repeat a
 * row (two packages), remove a reached file from the shipped set (an import
 * for `worktrees`, a runtime read for `rungate`). The same four are asserted
 * below as cases, so they are re-run, not described.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  assembledFiles,
  boundaryViolations,
  bunImportClosure,
  closureOf,
  packageShipViolations,
  secondWalkViolations,
  publishedCommandScripts,
  readBoundaryTable,
  shippedSet,
  tableViolations,
  type BoundaryTable,
} from "../lib/package-boundaries";
import { packageClosureViolations, resolveRelative } from "../lib/package-closure";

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
   }, 60_000);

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

  test("a `.js` specifier also names its `.ts` source, as Bun resolves it", () => {
    withTree({ "scripts/a.ts": "export {};\n", "lib/x.ts": "export {};\n" }, dir => {
      expect(resolveRelative(dir, "scripts/a.ts", "../lib/x.js")).toBe("lib/x.ts");
      expect(resolveRelative(dir, "scripts/a.ts", "../lib/missing")).toBeNull();
    });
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
    withTree({ "package.json": JSON.stringify({ files: ["scripts/fleet-view.ts"] }), "scripts/fleet-view.ts": "export {};\n" }, dir => {
      expect(() => publishedCommandScripts(dir)).toThrow("share \"fleet-view\"");
    });
  });
});

/**
 * #3517. Covers SC-2833 (SCAFFOLD-DECOMPOSITION-SPEC.md): the table check, the
 * ship check, and the reader the ship check walks with are all asserted here
 * on trees built to be wrong.
 *
 * What was broken to make each fail: a `scripts/` entry in files[] (no
 * command registered before), a symlink pointing back up the tree (stack
 * overflow before), a published script that joins on a constant (read as
 * nothing before), and a package set that lacks a file only the join reaches.
 */
describe("#3517: the walks fail closed", () => {
  const withTree = (files: Record<string, string>, run: (dir: string) => void, links: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "pkg-3517-"));
    try {
      for (const [rel, body] of Object.entries(files)) {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        writeFileSync(join(dir, rel), body);
      }
      for (const [rel, target] of Object.entries(links)) symlinkSync(target, join(dir, rel));
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("a `scripts/` directory entry in files[] registers every script as a command", () => {
    withTree(
      { "package.json": JSON.stringify({ files: ["scripts/"] }), "scripts/a.ts": "export {};\n", "scripts/b.ts": "export {};\n" },
      dir => {
        expect([...publishedCommandScripts(dir).keys()].filter(k => k === "a" || k === "b").sort()).toEqual(["a", "b"]);
      },
    );
  });

  test("a symlink under a directory a script reads is refused, not followed", () => {
    withTree(
      {
        "scripts/a.ts": 'import { join } from "path";\nexport const d = join(import.meta.dir, "..", "data");\nvoid d;\nexport const p = join(import.meta.dir, "..", "data", "x");\n',
        "data/x": "1\n",
      },
      dir => {
        expect(() => closureOf(dir, ["scripts/a.ts"])).toThrow("symlink");
      },
      { "data/loop": ".." },
    );
  });

  test("a join anchored on a named constant is followed into the closure", () => {
    withTree(
      {
        "scripts/a.ts": 'import { join } from "path";\nconst ROOT = join(import.meta.dir, "..");\nexport const p = join(ROOT, "config", "r.json");\n',
        "config/r.json": "[]\n",
      },
      dir => {
        expect([...closureOf(dir, ["scripts/a.ts"])]).toContain("config/r.json");
      },
    );
  });

  test("a script whose path is not a proven literal is UNMEASURED in the package, not clean", () => {
    withTree(
      {
        "package.json": JSON.stringify({ files: ["scripts/a.ts"] }),
        "scripts/a.ts": 'import { join } from "path";\nexport const f = (n: string) => join(import.meta.dir, "..", "config", n);\n',
        "config/r.json": "[]\n",
      },
      dir => {
        const t: BoundaryTable = { packages: { p: ["a"] } };
        const v = packageShipViolations(dir, t, "p", new Set(["scripts/a.ts", "package.json"]));
        expect(v.filter(x => x.includes("UNMEASURED")).length).toBeGreaterThan(0);
      },
    );
  });

  test("a package missing a file only a constant-anchored join reaches is refused", () => {
    withTree(
      {
        "package.json": JSON.stringify({ files: ["scripts/a.ts"] }),
        "scripts/a.ts": 'import { join } from "path";\nconst ROOT = join(import.meta.dir, "..");\nexport const p = join(ROOT, "config", "r.json");\n',
        "config/r.json": "[]\n",
      },
      dir => {
        const t: BoundaryTable = { packages: { p: ["a"] } };
        const v = packageShipViolations(dir, t, "p", new Set(["scripts/a.ts", "package.json"]));
        expect(v.some(x => x.includes("reaches config/r.json"))).toBe(true);
      },
    );
  });

  test("the second walk is a different reader and agrees with the first on every live command", () => {
    const scripts = [...publishedCommandScripts(ROOT).values()];
    const imports = bunImportClosure(ROOT, scripts);
    const first = closureOf(ROOT, scripts);
    expect([...imports].filter(f => !first.has(f))).toEqual([]);
    expect(imports.size).toBeGreaterThan(scripts.length);
  });

  test("an imported file the package lacks is named, and Bun's scanner finds it too", () => {
    withTree(
      { "package.json": JSON.stringify({ files: ["scripts/a.ts"] }), "scripts/a.ts": 'import { u } from "../lib/u";\nexport const x = u;\n', "lib/u.ts": "export const u = 1;\n" },
      dir => {
        expect([...bunImportClosure(dir, ["scripts/a.ts"])].sort()).toEqual(["lib/u.ts", "scripts/a.ts"]);
        const t: BoundaryTable = { packages: { p: ["a"] } };
        const v = packageShipViolations(dir, t, "p", new Set(["scripts/a.ts"]));
        expect(v.filter(x => x.includes("lib/u.ts") && x.includes("does not ship")).length).toBeGreaterThan(0);
      },
    );
  });
});

describe("#3517: the second walk is load-bearing", () => {
  test("a first reader that misses an import is caught by the second, as UNMEASURED", () => {
    const dir = mkdtempSync(join(tmpdir(), "pkg-3517-walk-"));
    try {
      mkdirSync(join(dir, "scripts"), { recursive: true });
      mkdirSync(join(dir, "lib"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ files: ["scripts/a.ts", "lib/u.ts"] }));
      writeFileSync(join(dir, "scripts/a.ts"), 'import { u } from "../lib/u";\nexport const x = u;\n');
      writeFileSync(join(dir, "lib/u.ts"), "export const u = 1;\n");
      const t: BoundaryTable = { packages: { p: ["a"] } };
      const shipped = new Set(["scripts/a.ts", "lib/u.ts", "package.json"]);
      expect(packageShipViolations(dir, t, "p", shipped)).toEqual([]);
      // A reader that sees nothing: the first walk reaches only the script.
      const blind = () => ({ imports: [], reads: [], unproven: [] });
      const v = packageShipViolations(dir, t, "p", shipped, undefined, blind);
      expect(v.some(x => x.includes("lib/u.ts") && x.includes("did not see") && x.includes("UNMEASURED"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#3541: the import graph is read twice, by readers that share no parser", () => {
  const withTree = (files: Record<string, string>, run: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "pkg-3541-walk-"));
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
});
