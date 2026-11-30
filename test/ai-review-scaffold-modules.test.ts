import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  SCAFFOLD_DIR,
  closureText,
  siblingClosure,
  writeMutantClosure,
} from "./helpers/ai-review-scaffold-modules";

/**
 * The copier the mutant-building suites share (#3191, PR 0a).
 *
 * `lib/scaffold/ai-review-step.ts` is about to be split into sibling modules,
 * and every suite that copies it into a scratch directory to build a mutant
 * would then load a copy whose `./ai-review-<concern>` import resolves to
 * nothing. `.claude/rules/self-referential-tests.md` names the remedy: teach
 * the copier to carry the dependency. These cases pin what the copier does on
 * a fixture directory that already has the shape the split will produce —
 * an import, an `export *` re-export, a module nothing imports — because the
 * real module has no siblings yet and cannot show any of it.
 */

let FIXTURE = "";

beforeAll(() => {
  FIXTURE = mkdtempSync(join(tmpdir(), "scaffold-modules-fixture-"));
  writeFileSync(
    join(FIXTURE, "entry.ts"),
    [
      'import { B } from "./leaf-b";',
      'export * from "./leaf-c";',
      "export const A = B + 1;",
      "",
    ].join("\n"),
  );
  // The import in a comment must not pull `unrelated.ts` in: the parser reads
  // imports, not text.
  writeFileSync(
    join(FIXTURE, "leaf-b.ts"),
    ['// see import { D } from "./unrelated"', "export const B = 1;", ""].join("\n"),
  );
  writeFileSync(
    join(FIXTURE, "leaf-c.ts"),
    ['import { sep } from "path";', "export const C = sep.length + 1;", "export const SHARED = 1;", ""].join("\n"),
  );
  writeFileSync(join(FIXTURE, "unrelated.ts"), "export const D = 4;\nexport const SHARED_TOO = 1;\n");
  writeFileSync(join(FIXTURE, "escapes.ts"), 'import { X } from "../outside";\nexport const E = X;\n');
});

afterAll(() => {
  if (FIXTURE) rmSync(FIXTURE, { recursive: true, force: true });
});

describe("the sibling-import closure", () => {
  test("follows imports and export-star re-exports, entry first, and skips packages and comments", () => {
    expect(siblingClosure("entry.ts", FIXTURE)).toEqual(["entry.ts", "leaf-b.ts", "leaf-c.ts"]);
  });

  test("refuses an import that leaves the directory, because a scratch copy cannot carry it", () => {
    expect(() => siblingClosure("escapes.ts", FIXTURE)).toThrow(/\.\.\/outside/);
  });

  test("the closure text holds every member's text, so a scanner still sees code that moved", () => {
    const text = closureText("entry.ts", FIXTURE);
    for (const name of ["entry.ts", "leaf-b.ts", "leaf-c.ts"]) {
      expect(text).toContain(readFileSync(join(FIXTURE, name), "utf-8"));
    }
    expect(text).not.toContain("export const D = 4;");
  });

  test("the real module: ai-review-findings.ts carries ai-review-step.ts, and both exist in lib/scaffold", () => {
    const closure = siblingClosure("ai-review-findings.ts");
    expect(closure[0]).toBe("ai-review-findings.ts");
    expect(closure).toContain("ai-review-step.ts");
    expect(siblingClosure("ai-review-step.ts")[0]).toBe("ai-review-step.ts");
    expect(closureText("ai-review-step.ts")).toContain(
      readFileSync(join(SCAFFOLD_DIR, "ai-review-step.ts"), "utf-8"),
    );
  });
});

describe("the mutant copy", () => {
  test("lands the mutation in the one file it matches, and the copy loads with the siblings it needs", async () => {
    const copy = writeMutantClosure({
      entry: "entry.ts",
      from: FIXTURE,
      mutate: (s) => s.replace("export const B = 1;", "export const B = 5;"),
    });
    try {
      expect(copy.mutated).toBe("leaf-b.ts");
      expect(copy.entry).toBe(join(copy.dir, "entry.ts"));
      const mod = (await import(copy.entry)) as { A: number; C: number };
      expect(mod.A, "the mutation in leaf-b.ts did not reach the entry").toBe(6);
      expect(mod.C).toBe(2);
    } finally {
      rmSync(copy.dir, { recursive: true, force: true });
    }
  });

  test("refuses a mutation that matches no file in the closure", () => {
    expect(() =>
      writeMutantClosure({ entry: "entry.ts", from: FIXTURE, mutate: (s) => s.replace("no such text", "x") }),
    ).toThrow(/matched no file/);
  });

  test("refuses a mutation that matches more than one file, naming them", () => {
    expect(() =>
      writeMutantClosure({ entry: "entry.ts", from: FIXTURE, mutate: (s) => s.replace("export const", "const") }),
    ).toThrow(/matched 3 files: entry\.ts, leaf-b\.ts, leaf-c\.ts/);
  });

  test("a match outside the closure does not count, because it is never copied", () => {
    // `SHARED_TOO` lives only in unrelated.ts; `SHARED` lives in leaf-c.ts.
    const copy = writeMutantClosure({
      entry: "entry.ts",
      from: FIXTURE,
      mutate: (s) => s.replace(/\bSHARED(_TOO)? = 1/, "SHARED$1 = 2"),
    });
    rmSync(copy.dir, { recursive: true, force: true });
    expect(copy.mutated).toBe("leaf-c.ts");
  });

  test("writes into a named directory when one is given", () => {
    const into = join(FIXTURE, "..", `scaffold-modules-into-${process.pid}`);
    const copy = writeMutantClosure({
      entry: "entry.ts",
      from: FIXTURE,
      dir: into,
      mutate: (s) => s.replace("export const B = 1;", "export const B = 2;"),
    });
    try {
      expect(copy.dir).toBe(into);
      expect(readFileSync(join(into, "leaf-b.ts"), "utf-8")).toContain("export const B = 2;");
      expect(readFileSync(join(into, "entry.ts"), "utf-8")).toBe(readFileSync(join(FIXTURE, "entry.ts"), "utf-8"));
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });
});
