/**
 * The `rungate` package is held to the closure rule the split-out packages
 * are held to (#3475). A command or hook that stays in it must not reach a
 * file the boundary table gives to another package, or it breaks the day
 * `rungate` stops shipping that file.
 *
 * What was broken to make each case fail: a hook importing a script the
 * `worktrees` package owns, a core command importing a board-only script,
 * and a hook reaching a board-only script through a lib file.
 *
 * SC-2837: the rule, run over the real tree and over fixtures that break it.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  closureOf,
  coreClosureViolations,
  coreHooks,
  givenAwayFiles,
  publishedCommandScripts,
  readBoundaryTable,
  type BoundaryTable,
} from "../lib/package-boundaries";

const ROOT = join(import.meta.dir, "..");

function withFixture(files: Record<string, string>, run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "core-closure-"));
  try {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body);
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const table: BoundaryTable = { packages: { rungate: ["keep"], worktrees: ["claim"], board: ["mirror"] } };
const scripts = new Map([
  ["keep", "scripts/keep.ts"],
  ["claim", "scripts/claim.ts"],
  ["mirror", "scripts/mirror.ts"],
]);
const base = {
  "scripts/keep.ts": "export const k = 1;\n",
  "scripts/claim.ts": "import { w } from '../lib/worktree-only';\nexport const c = w;\n",
  "lib/worktree-only.ts": "export const w = 1;\n",
  "scripts/mirror.ts": "export const m = 1;\n",
};

describe("SC-2837: the rungate package reaches nothing the table gave away", () => {
  test("SC-2837: the real tree is clean, and the real sweep hook is one of the entries read", () => {
    expect(coreHooks(ROOT)).toContain("hooks/StaleTTLCleanup.hook.ts");
    expect(closureOf(ROOT, ["hooks/StaleTTLCleanup.hook.ts"]).has("scripts/worktree-sweep.ts")).toBe(true);
    expect(coreClosureViolations(ROOT, readBoundaryTable(ROOT))).toEqual([]);
    // Parses every file the hooks reach with acorn: 3.7s on a laptop, over the 5s default on a CI shard (shard 4, run 47129204396).
  }, 60_000);

  test("SC-2837: core ships lib/ and hooks/ whole, which is why a lib file is vendored and not given away", () => {
    const files: string[] = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")).files;
    expect(files).toContain("lib/");
    expect(files).toContain("hooks/");
  });

  test("SC-2837: a command core keeps and a clean hook pass", () => {
    withFixture({ ...base, "hooks/A.hook.ts": "import '../scripts/keep';\n" }, root => {
      expect(coreClosureViolations(root, table, scripts, ["hooks/A.hook.ts"])).toEqual([]);
    });
  });

  test("SC-2837: a hook that imports a script another package owns is refused, naming both", () => {
    withFixture({ ...base, "hooks/A.hook.ts": "await import('../scripts/claim.ts');\n" }, root => {
      expect(coreClosureViolations(root, table, scripts, ["hooks/A.hook.ts"])).toContain(
        "rungate: hook hooks/A.hook.ts reaches scripts/claim.ts, which the table gives to worktrees",
      );
    });
  });

  test("SC-2837: a command core keeps that imports a given-away script is refused", () => {
    withFixture({ ...base, "scripts/keep.ts": "import { m } from './mirror';\nexport const k = m;\n" }, root => {
      expect(coreClosureViolations(root, table, scripts, [])).toEqual([
        "rungate: command keep reaches scripts/mirror.ts, which the table gives to board",
      ]);
    });
  });

  test("SC-2837: a library file only a split-out package's script reaches is vendored, not given away", () => {
    withFixture(
      { ...base, "hooks/A.hook.ts": "import { w } from '../lib/worktree-only';\nexport const x = w;\n" },
      root => {
        expect(givenAwayFiles(root, table, scripts).has("lib/worktree-only.ts")).toBe(false);
        expect(coreClosureViolations(root, table, scripts, ["hooks/A.hook.ts"])).toEqual([]);
      },
    );
  });

  test("SC-2837: a script that reaches a given-away script through a library file is refused", () => {
    withFixture(
      {
        ...base,
        "lib/relay.ts": "import { m } from '../scripts/mirror';\nexport const r = m;\n",
        "hooks/A.hook.ts": "import { r } from '../lib/relay';\nexport const x = r;\n",
      },
      root => {
        expect(coreClosureViolations(root, table, scripts, ["hooks/A.hook.ts"])).toEqual([
          "rungate: hook hooks/A.hook.ts reaches scripts/mirror.ts, which the table gives to board",
        ]);
      },
    );
  });

  test("SC-2837: the real table gives claim-files away and keeps the sweep", () => {
    const given = givenAwayFiles(ROOT, readBoundaryTable(ROOT), publishedCommandScripts(ROOT));
    expect(given.get("scripts/claim-files.ts")).toBe("worktrees");
    expect(given.has("scripts/worktree-sweep.ts")).toBe(false);
  });

  test("SC-2837: a missing core row is refused, not read as empty", () => {
    withFixture(base, root => {
      const noCore: BoundaryTable = { packages: { worktrees: ["claim"], board: ["mirror"] } };
      expect(coreClosureViolations(root, noCore, scripts, [])[0]).toContain("no row for the core package");
    });
  });

  test("SC-2837: a core command whose script is not on disk is named, not thrown on", () => {
    withFixture(base, root => {
      const gone = new Map(scripts).set("keep", "scripts/gone.ts");
      expect(coreClosureViolations(root, table, gone, [])).toEqual([
        "rungate: command keep names scripts/gone.ts, which is not on disk, so its closure was not walked",
      ]);
    });
  });

  test("SC-2837: coreHooks reads every top-level .ts in hooks/, not only *.hook.ts", () => {
    withFixture({ ...base, "hooks/Sweep.ts": "export {};\n", "hooks/B.hook.ts": "export {};\n" }, root => {
      expect(coreHooks(root)).toEqual(["hooks/B.hook.ts", "hooks/Sweep.ts"]);
    });
  });

  test("SC-2837: a core script with a non-literal module-relative join is UNMEASURED, as in the other packages", () => {
    const src = "import { join } from 'node:path';\nexport const p = (n: string) => join(import.meta.dir, '..', n);\n";
    withFixture({ ...base, "scripts/keep.ts": src }, root => {
      const out = coreClosureViolations(root, table, scripts, []);
      expect(out.length).toBe(1);
      expect(out[0]).toContain("scripts/keep.ts: join(import.meta.dir");
      expect(out[0]).toContain("UNMEASURED");
    });
  });

  test("SC-2837: closureOf on a script that is not on disk returns nothing for it, and does not throw", () => {
    withFixture(base, root => {
      expect([...closureOf(root, ["scripts/gone.ts"])]).toEqual([]);
    });
  });

  test("SC-2837: coreHooks reaches into hooks/lib/, which core ships whole", () => {
    withFixture({ ...base, "hooks/A.ts": "export {};\n", "hooks/lib/x.ts": "import '../../scripts/claim.ts';\n" }, root => {
      expect(coreHooks(root)).toEqual(["hooks/A.ts", "hooks/lib/x.ts"]);
      expect(coreClosureViolations(root, table, scripts, coreHooks(root))).toContain(
        "rungate: hook hooks/lib/x.ts reaches scripts/claim.ts, which the table gives to worktrees",
      );
    });
  });
});
