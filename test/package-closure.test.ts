/**
 * Covers #446 — every relative import in a published file resolves to another
 * published file.
 *
 * The defect this exists for: `lib/conformity.ts` imported
 * `../scripts/split-spec` while `files[]` omitted it, through two releases.
 * Every suite in this repo resolved that path against the working tree and
 * went green; `bun add rungate && import "rungate/lib/conformity"` died on
 * import. The repo could not see the artifact it was shipping.
 *
 * What was broken to prove this can fail, run and counted rather than
 * asserted:
 *
 * | Mutation | Red of 13 |
 * |---|---|
 * | `scripts/split-spec.ts` removed from `files[]` | 1 — CLOSURE-1, naming conformity.ts and the path |
 * | `packageClosureViolations` short-circuited to `return []` | 2 — the planted-defect case and the real-source half of CLOSURE-4 |
 * | `relativeImports` short-circuited to `return []` | 6 — the same pair plus all four CLOSURE-5 import forms, which read the scanner directly |
 *
 * None is left in the tree; all were run and reverted, and the counts above
 * are measured rather than predicted — the third was expected to be 2.
 *
 * ## #484 — the same question, asked of runtime reads
 *
 * `0.4.1` was cut TO FIX #446 and still shipped `lib/conformity.ts` reading
 * `../config/matcher-registry.json` from a directory `files[]` never named,
 * because that is not an import. Three directories and seven call sites were
 * in that state. `files[]` now carries `config/`, `templates/` and
 * `specs/SPEC-TEMPLATE.md`; `workflows/` turned out NOT to need publishing,
 * and the check established that rather than anyone asserting it — the only
 * reader, `scripts/validate-workflow.ts`, is itself unpublished.
 *
 * Predicted before running, then measured, over 29 tests:
 *
 * | Mutation | Predicted | Red |
 * |---|---|---|
 * | `config/` dropped from `files[]` | 1 | 1 |
 * | `templates/` dropped | 1 | 1 |
 * | `specs/SPEC-TEMPLATE.md` dropped | 1 | 1 |
 * | `runtimeReads` short-circuited to `return []` | 8 | 8 |
 * | comment stripping removed (scan raw source) | 4 | **3** |
 * | `keepStringContents` dropped, so segments blank | 8 | 8 |
 *
 * **Two rows did not come back as predicted, and both were findings.**
 *
 * The first draft had the three `files[]` rows at **2 red, not 1**. CLOSURE-1
 * asserted the whole violation list, so it and CLOSURE-8 were the same
 * assertion over the same input — two tests, one question, and either could be
 * deleted with the other still holding the case up. CLOSURE-1 is now filtered
 * to imports and CLOSURE-8 to reads, so each has an input only it can reach.
 *
 * The comment row came back 3 where 4 was expected, and the missing one is the
 * live-tree case. This module's own docstring quotes the broken expression to
 * explain it, and scanning raw source reports that quote as a call — which is
 * exactly how the defect was found. But now that `config/` ships, the quoted
 * path RESOLVES to a published file, so the live tree can no longer witness
 * the bug at all. The three synthetic CLOSURE-7 cases are the only thing
 * standing between this scanner and #454's mistake, and that is the whole
 * argument for not deleting them as redundant with the live-tree check.
 *
 * ## Four findings from the push security review (CLOSURE-10)
 *
 * The first is the one worth reading, because of where it was found: **a
 * fail-open, in the commit that adds a section about fail-opens to
 * `.claude/rules/checks-must-be-able-to-fail.md`.**
 *
 * `unresolvedModuleRelativeJoins` was exported, unit-tested, and never called
 * by `packageClosureViolations`. The module docstring said unresolvable reads
 * were "NOT silently dropped" while the only path that produces violations
 * dropped all of them. The unit test asserted the counter WORKED. Nothing
 * asserted the counter was CONSULTED, and those are different claims.
 *
 * The other three, each now a case:
 *
 * - The tokenizer dropped `\` and the character after it under
 *   `keepStringContents`, so `"a\"b"` came back as the segment `ab`. Not a
 *   truncated answer — a different path, which the checker would then name in
 *   a violation. Such a segment is now unresolvable, and therefore reported.
 * - `join` is resolved by identifier, so `import { join as j }` was invisible.
 *   Refused outright rather than missed; the blind spot is narrow and the
 *   point is that entering it cannot be silent.
 * - `publishedFiles` walked `files[]` entries with no containment check, and
 *   it recurses. `files: ["../../etc"]` would have enumerated the filesystem
 *   above the project. It throws.
 *
 * Measured over 53 tests, predicted first:
 *
 * | Mutation | Predicted | Red |
 * |---|---|---|
 * | unresolved joins not reported | 2 | **1** |
 * | alias refusal removed | 1 | 1 |
 * | traversal guard removed | 1 | 1 |
 *
 * The first missed because the escaped-character case asks
 * `unresolvedModuleRelativeJoins` directly rather than going through
 * `packageClosureViolations` — the scanner's classification and the reporting
 * of it are two questions, and they have a case each. The six rows above were
 * re-measured against this tree and reproduce exactly: 1, 1, 1, 8, 3, 8.
 *
 * ## Two more, from the review of the commit that fixed those four
 * ## (CLOSURE-11, 12, 13)
 *
 * Both are ways the ALLOWLIST means something other than what this module
 * modelled, which makes everything downstream vacuous rather than wrong.
 *
 * - **Globs are legal `files[]` syntax and resolved to nothing.** Measured:
 *   `files: ["scripts/*.ts"]` produced a published set of exactly
 *   `{package.json}`, so the closure loop walked no source and returned `[]`.
 *   A package using ordinary npm syntax got a clean bill of health from a
 *   check that had not read a line of it. Refused rather than expanded —
 *   implementing glob semantics is a bigger surface than this needs, and a
 *   silent mis-model is worse than a loud limitation.
 * - **A symlink escapes `relative()`**, because the path STRING stays under
 *   the root and only the inode leaves. `files: ["linked/"]` enumerated
 *   `secret.txt` from a directory outside the package. `lstat` now refuses at
 *   BOTH levels, and they are separate guards with separate cases: the first
 *   draft checked only inside the recursion, so a symlink named as the entry
 *   itself walked straight past it.
 *
 * `packageClosureViolations` also refuses a scan that read zero source files.
 * Every route to an empty set found so far throws somewhere above — but a
 * glob was not on that list an hour ago, and the list is not knowable in
 * advance. ADR-002 D4 makes the same argument for CONFIG-1.
 *
 * Predicted first, then measured over 45 tests — all four as predicted:
 *
 * | Mutation | Predicted | Red |
 * |---|---|---|
 * | glob refusal removed | 5 | 5 |
 * | symlink refusal removed at the entry level | 1 | 1 |
 * | symlink refusal removed inside the recursion | 1 | 1 |
 * | empty-scan refusal removed | 1 | 1 |
 *
 * The two symlink rows are 1 and 1 rather than 2 and 0, which is the whole
 * reason both guards stay: each has an input the other cannot reach.
 */
import { describe, expect, test, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { remedyMessage } from "../lib/check-remedy";
import { CLI_COMMANDS } from "../lib/cli-commands";
import {
  ACKNOWLEDGED_PATH,
  acknowledgements,
  instructionPaths,
  packageClosureViolations,
  publishedFiles,
  reachOf,
  readPackageFiles,
  relativeImports,
  runtimeReads,
  unresolvedModuleRelativeJoins,
} from "../lib/package-closure";

const ROOT = resolve(import.meta.dir, "..");
const SOURCE = join(ROOT, "lib", "package-closure.ts");
const BINDING = "export function packageClosureViolations(root: string, published: Set<string>): string[] {";

const temps: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "closure-"));
  temps.push(dir);
  return dir;
}
afterAll(() => temps.forEach(d => rmSync(d, { recursive: true, force: true })));

/** A package shaped exactly like the defect: lib/ ships, scripts/ ships by allowlist. */
function plantPackage(opts: { publishTheImport: boolean }): string {
  const dir = scratch();
  mkdirSync(join(dir, "lib"));
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "lib", "conformity.ts"), 'import { x } from "../scripts/helper";\nexport const y = x;\n');
  writeFileSync(join(dir, "scripts", "helper.ts"), "export const x = 1;\n");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "0.0.0",
      files: opts.publishTheImport ? ["lib/", "scripts/helper.ts"] : ["lib/"],
    }),
  );
  return dir;
}

/**
 * A mutant of `lib/package-closure.ts` that runs from a temp directory.
 *
 * #446's version asserted the source had NO relative imports and copied it
 * verbatim. #484 added `import { stripStringsAndComments } from
 * "./js-top-level-code"`, and that assertion caught it — which is the only
 * reason this is a rewriter and not a mutant that dies on module resolution
 * and reads as a refusal. `.claude/rules/checks-must-be-able-to-fail.md` names
 * that failure by name in the `rook-review-scope` example.
 *
 * Every specifier must be rewritten. One the rewriter cannot see ABORTS the
 * build rather than producing a mutant that cannot load.
 */
function buildMutant(src: string): string {
  let out = src;
  for (const specifier of relativeImports(src)) {
    const absolute = resolve(join(ROOT, "lib"), specifier);
    out = out.split(`"${specifier}"`).join(`"${absolute}"`);
  }
  const leftover = relativeImports(out);
  if (leftover.length > 0) {
    throw new Error(`could not build the mutant: unrewritten specifiers ${leftover.join(", ")}`);
  }
  return out;
}

describe("#446 CLOSURE-1: this package's own tarball is closed", () => {
  test("every relative import in a published file is itself published", () => {
    const published = publishedFiles(ROOT, readPackageFiles(ROOT));
    // A closure check over an empty file set passes for free.
    expect(published.size).toBeGreaterThan(20);
    // IMPORTS ONLY. #484 made `packageClosureViolations` answer two questions,
    // and asserting the whole list here made this case and CLOSURE-8 the same
    // assertion over the same input — removing `config/` from `files[]` turned
    // both red, so neither count attributed to the scanner that caught it and
    // either could be deleted with the other holding the case up. Splitting
    // the list by question gives each an input only it can reach, which is the
    // second remedy in `.claude/rules/checks-must-be-able-to-fail.md`.
    const imports = packageClosureViolations(ROOT, published).filter(v => !v.includes("at runtime"));
    expect(
      imports,
      remedyMessage({
        root: ROOT,
        check: "CLOSURE-1",
        violations: imports,
        fix: "add the imported path to `files[]` in package.json, or stop importing it from a published file.",
      }),
    ).toEqual([]);
  });
});

describe("#446 CLOSURE-2: the check reads the real defect", () => {
  test("an import into an unpublished script is a violation", () => {
    const dir = plantPackage({ publishTheImport: false });
    const violations = packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)));
    expect(violations.length).toBe(1);
    expect(violations[0]).toContain("scripts/helper");
  });

  test("publishing that script clears it", () => {
    const dir = plantPackage({ publishTheImport: true });
    expect(packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)))).toEqual([]);
  });

  test("a path absent from the working tree is not this check's business", () => {
    const dir = scratch();
    mkdirSync(join(dir, "lib"));
    writeFileSync(join(dir, "lib", "a.ts"), 'import "./nowhere";\n');
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0", files: ["lib/"] }));
    // Typecheck owns a broken path. Reporting it here would mean two checks
    // failing for one cause, and neither one trustworthy about the other.
    expect(packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)))).toEqual([]);
  });
});

describe("#446 CLOSURE-3: a malformed manifest is never a clean one", () => {
  test("files[] missing throws rather than reading as empty", () => {
    const dir = scratch();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0" }));
    expect(() => readPackageFiles(dir)).toThrow(/no files\[\]/);
  });

  test("unparseable package.json throws", () => {
    const dir = scratch();
    writeFileSync(join(dir, "package.json"), "{ not json");
    expect(() => readPackageFiles(dir)).toThrow();
  });
});

describe("#446 CLOSURE-4: the check is load-bearing", () => {
  test("the binding appears exactly once, so no violation can route around it", () => {
    const src = readFileSync(SOURCE, "utf-8");
    expect(src.split(BINDING).length - 1).toBe(1);
  });

  test("short-circuiting it lets the planted defect through", async () => {
    const src = readFileSync(SOURCE, "utf-8");
    expect(src).toContain(BINDING);

    const dir = scratch();
    const mutantPath = join(dir, "mutant.ts");
    writeFileSync(mutantPath, buildMutant(src.replace(BINDING, `${BINDING}\n  return [];`)));

    const broken = plantPackage({ publishTheImport: false });
    const published = publishedFiles(broken, readPackageFiles(broken));

    // Real check refuses...
    expect(packageClosureViolations(broken, published).length).toBe(1);
    // ...mutant waves it through. That gap is the proof.
    const mutant = await import(mutantPath);
    expect(mutant.packageClosureViolations(broken, published)).toEqual([]);
  });
});

describe("#446 CLOSURE-5: import forms the scanner must see", () => {
  for (const [label, line] of [
    ["static from", 'import { a } from "./x";'],
    ["bare side-effect", 'import "./x";'],
    ["dynamic", 'const m = await import("./x");'],
    ["require", 'const m = require("./x");'],
  ] as Array<[string, string]>) {
    test(`${label} is detected`, () => {
      expect(relativeImports(line)).toContain("./x");
    });
  }

  test("bare specifiers are ignored", () => {
    expect(relativeImports('import { z } from "zod";')).toEqual([]);
  });
});

/**
 * Covers #484 — a path a module builds from its own location and reads at
 * runtime is the same closure question an import is.
 *
 * `rungate@0.4.1` was cut TO FIX #446 and still shipped `lib/conformity.ts`
 * reading `../config/matcher-registry.json` out of a directory `files[]` never
 * named. The guard above could not see it, because it is not an import.
 */
describe("#484 CLOSURE-6: anchor forms the runtime scanner must see", () => {
  for (const [label, line, up, segments] of [
    ["import.meta.dir", 'readFileSync(join(import.meta.dir, "config", "r.json"))', 0, ["config", "r.json"]],
    ["__dirname", 'readFileSync(join(__dirname, "config", "r.json"))', 0, ["config", "r.json"]],
    [
      "dirname(fileURLToPath(import.meta.url))",
      'join(dirname(fileURLToPath(import.meta.url)), "config", "r.json")',
      0,
      ["config", "r.json"],
    ],
    // The live shapes, both of which climb. `..` as a segment and `dirname()`
    // as a wrapper mean the same thing and must fold into the same number.
    ['".." as a segment', 'join(import.meta.dir, "..", "config", "r.json")', 1, ["config", "r.json"]],
    ["nested dirname()", 'join(dirname(dirname(__dirname)), "templates", "agent-briefs")', 2, ["templates", "agent-briefs"]],
  ] as Array<[string, string, number, string[]]>) {
    test(`${label} resolves to ${up} up + ${segments.join("/")}`, () => {
      const [read] = runtimeReads(line);
      expect(read, `${label} was not detected at all`).toBeDefined();
      expect(read.up).toBe(up);
      expect(read.segments).toEqual(segments);
    });
  }

  test("a join that is not anchored to the module's own directory is ignored", () => {
    expect(runtimeReads('join(projectRoot, "config", "r.json")')).toEqual([]);
  });

  test("the bare package-root idiom is not a file read", () => {
    // Eleven published modules do this to find the package root. Reporting
    // them would have buried the three real findings in noise.
    expect(runtimeReads('const root = join(import.meta.dir, "..");')).toEqual([]);
  });

  test("a non-literal segment is recorded, not dropped", () => {
    // The fail-open this scanner could most easily have had: a path it cannot
    // resolve statically reading as a path with nothing wrong with it.
    expect(runtimeReads('join(import.meta.dir, "..", dir, "r.json")')).toEqual([]);
    expect(unresolvedModuleRelativeJoins('join(import.meta.dir, "..", dir, "r.json")')).toHaveLength(1);
  });
});

describe("#484 CLOSURE-7: a sentence about a call is not a call", () => {
  // This is not hypothetical. The first draft scanned raw source, and
  // `lib/package-closure.ts`'s own docstring — which quotes the broken
  // expression to explain the bug — was reported as a live violation of
  // itself. #454 is the same mistake in CONFIG-1, two weeks earlier.
  test("the expression inside a block comment is not detected", () => {
    const src = `/**\n * join(dirname(fileURLToPath(import.meta.url)), "..", "config", "r.json")\n */\nexport const x = 1;\n`;
    expect(runtimeReads(src)).toEqual([]);
  });

  test("the expression inside a line comment is not detected", () => {
    expect(runtimeReads('// join(import.meta.dir, "..", "config", "r.json")\n')).toEqual([]);
  });

  test("an identical expression in real code IS detected", () => {
    // The other half. A stripper that ate everything would pass the two cases
    // above for the wrong reason, and this is what tells them apart.
    const src = `/** join(import.meta.dir, "..", "config", "decoy.json") */\nconst p = join(import.meta.dir, "..", "config", "real.json");\n`;
    const reads = runtimeReads(src);
    expect(reads).toHaveLength(1);
    expect(reads[0].segments).toEqual(["config", "real.json"]);
  });
});

describe("#484 CLOSURE-8: the live tree is closed for reads as well as imports", () => {
  test("every runtime read in a published file resolves into the tarball", () => {
    const published = publishedFiles(ROOT, readPackageFiles(ROOT));
    const reads = packageClosureViolations(ROOT, published).filter(v => v.includes("at runtime"));
    expect(
      reads,
      remedyMessage({
        root: ROOT,
        check: "CLOSURE-8",
        violations: reads,
        fix:
          "add the read path to `files[]` in package.json. A `join(import.meta.dir, \"..\")` " +
          "read is the same closure property as an import, expressed in different syntax — " +
          "which is why this one is missed.",
      }),
    ).toEqual([]);
  });

  test("a directory target is published when the files under it are", () => {
    // `templates/agent-briefs` is a directory, and `published` is a set of
    // files. Asking `published.has("templates/agent-briefs")` would report a
    // violation for a directory that ships completely.
    const dir = scratch();
    mkdirSync(join(dir, "lib"), { recursive: true });
    mkdirSync(join(dir, "templates", "agent-briefs"), { recursive: true });
    writeFileSync(join(dir, "templates", "agent-briefs", "marcus.md"), "# brief\n");
    writeFileSync(join(dir, "lib", "s.ts"), 'const d = join(__dirname, "..", "templates", "agent-briefs");\n');
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files: ["lib/", "templates/"] }));
    expect(packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)))).toEqual([]);
  });

  test("unpublishing that directory turns it red", () => {
    // The same fixture with one word changed — the direction that proves the
    // case above is not passing because nothing is being looked at.
    const dir = scratch();
    mkdirSync(join(dir, "lib"), { recursive: true });
    mkdirSync(join(dir, "templates", "agent-briefs"), { recursive: true });
    writeFileSync(join(dir, "templates", "agent-briefs", "marcus.md"), "# brief\n");
    writeFileSync(join(dir, "lib", "s.ts"), 'const d = join(__dirname, "..", "templates", "agent-briefs");\n');
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files: ["lib/"] }));
    const v = packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)));
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("templates/agent-briefs");
  });

  test("a read of something absent from the working tree is not this check's business", () => {
    const dir = scratch();
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "s.ts"), 'const d = join(__dirname, "..", "nowhere", "x.json");\n');
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files: ["lib/"] }));
    expect(packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)))).toEqual([]);
  });
});

/**
 * Four findings from the push security review of the first #484 commit. Each
 * one is a case here, and the first is the reason the rest got written: it was
 * a fail-open in the commit that adds a section about fail-opens.
 */
describe("#484 CLOSURE-10: what the scanner cannot read, it refuses", () => {
  test("an unresolvable module-relative join is a violation, not a silence", () => {
    // THE FINDING. `unresolvedModuleRelativeJoins` was exported, unit-tested,
    // and never called by `packageClosureViolations` — so the docstring said
    // these were "NOT silently dropped" while the only path that produces
    // violations dropped every one of them. The unit test asserted the
    // counter worked; nothing asserted the counter was consulted.
    const dir = scratch();
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "s.ts"), 'const p = join(__dirname, "..", someDir, "r.json");\n');
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files: ["lib/"] }));
    const v = packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)));
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("UNMEASURED");
  });

  test("an escaped character makes a segment unresolvable rather than wrong", () => {
    // The tokenizer dropped `\` and the character after it, so `"a\"b"` came
    // back as the segment `ab` — not a truncated answer but a different path,
    // which the checker would then report on by name. A wrong answer stated
    // confidently is worse here than no answer.
    const src = String.raw`join(__dirname, "a\"b", "c.json")`;
    // The parser cooks the escape, so the segment is the string the runtime
    // sees (`a"b`), not the text the author typed and not a dropped character.
    expect(runtimeReads(src).map(r => r.segments)).toEqual([['a"b', "c.json"]]);
  });

  test("an aliased join import is read through its binding, not by its name (#3517)", () => {
    const dir = scratch();
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(
      join(dir, "lib", "s.ts"),
      'import { join as j } from "path";\nconst p = j(__dirname, "..", "config", "r.json");\n',
    );
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config", "r.json"), "[]\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files: ["lib/"] }));
    const v = packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)));
    expect(v.some(x => x.includes("config/r.json") && x.includes("does not publish"))).toBe(true);
  });

  test("a files[] entry that climbs out of the package throws", () => {
    // publishedFiles walks directories recursively. An unchecked `../..`
    // would enumerate the filesystem above the project.
    const dir = scratch();
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files: ["../../etc"] }));
    expect(() => publishedFiles(dir, readPackageFiles(dir))).toThrow("escapes the package root");
  });

  test("the live tree has nothing unresolved, which is why this is strict", () => {
    // Enforcement is absolute rather than ratcheted because the count is zero
    // today. If this ever needs a banked number, that is a decision to make
    // deliberately, not a default to slide into.
    const published = publishedFiles(ROOT, readPackageFiles(ROOT));
    const unmeasured = packageClosureViolations(ROOT, published).filter(v => v.includes("UNMEASURED"));
    expect(unmeasured, unmeasured.join("\n")).toEqual([]);
  });
});

/**
 * Two more findings, from the review of the commit that fixed the first four.
 * Both are ways the ALLOWLIST itself can mean something other than what this
 * module models, which makes every answer downstream vacuous rather than wrong
 * — the hardest kind to notice.
 */
describe("#484 CLOSURE-11: a manifest this checker cannot model is refused", () => {
  function pkg(files: string[]): string {
    const dir = scratch();
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "a.ts"), 'import { x } from "../scripts/h";\n');
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files }));
    return dir;
  }

  test("a glob entry throws rather than expanding to nothing", () => {
    // Measured before the fix: `files: ["scripts/*.ts"]` produced a published
    // set of exactly {package.json}, so the closure loop walked no source and
    // returned []. A package using legal npm syntax got a clean bill of
    // health from a check that had not looked at it.
    const dir = pkg(["scripts/*.ts"]);
    expect(() => publishedFiles(dir, readPackageFiles(dir))).toThrow("glob");
  });

  for (const glob of ["lib/**", "lib/?.ts", "lib/[ab].ts", "!lib/*.ts", "!lib/**"]) {
    test(`"${glob}" is recognised as a glob`, () => {
      const dir = pkg([glob]);
      expect(() => publishedFiles(dir, readPackageFiles(dir))).toThrow("glob");
    });
  }

  test("#5269: a `!path` entry leaves that one file out of the published set", () => {
    const dir = pkg(["lib/", "!lib/x.ts"]);
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "x.ts"), "");
    writeFileSync(join(dir, "lib", "y.ts"), "");
    const out = publishedFiles(dir, readPackageFiles(dir));
    expect(out.has("lib/y.ts")).toBe(true); // the walk ran
    expect(out.has("lib/x.ts")).toBe(false);
  });

  test("#5269: a negated directory leaves everything under it out", () => {
    const dir = pkg(["lib/", "!lib/sub/"]);
    mkdirSync(join(dir, "lib", "sub"), { recursive: true });
    writeFileSync(join(dir, "lib", "sub", "z.ts"), "");
    writeFileSync(join(dir, "lib", "y.ts"), "");
    const out = publishedFiles(dir, readPackageFiles(dir));
    expect(out.has("lib/y.ts")).toBe(true);
    expect(out.has("lib/sub/z.ts")).toBe(false);
  });

  test("a plain path is not mistaken for a glob", () => {
    // The other direction. A refusal that fired on everything would pass the
    // cases above while making the checker useless.
    const dir = pkg(["lib/"]);
    expect(() => publishedFiles(dir, readPackageFiles(dir))).not.toThrow();
  });
});

describe("#484 CLOSURE-12: a symlink is refused at every level that names a file", () => {
  function pkgWithLink(where: "entry" | "inside"): string {
    const dir = scratch();
    const outside = scratch();
    writeFileSync(join(outside, "secret.txt"), "s\n");
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "a.ts"), "export const a = 1;\n");
    if (where === "entry") symlinkSync(outside, join(dir, "linked"));
    else symlinkSync(join(outside, "secret.txt"), join(dir, "lib", "sneak.ts"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "f", version: "0.0.0", files: where === "entry" ? ["linked/"] : ["lib/"] }),
    );
    return dir;
  }

  test("named as the files[] entry itself", () => {
    // The first draft only checked inside the recursion, so this walked
    // straight past and enumerated `linked/secret.txt` from a directory
    // outside the package. `relative()` could not see it: the path STRING is
    // under the root, and only the inode is not.
    const dir = pkgWithLink("entry");
    expect(() => publishedFiles(dir, readPackageFiles(dir))).toThrow("symlink");
  });

  test("reached by recursion into a published directory", () => {
    const dir = pkgWithLink("inside");
    expect(() => publishedFiles(dir, readPackageFiles(dir))).toThrow("symlink");
  });

  test("an ordinary tree with no symlinks does not throw", () => {
    const dir = scratch();
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files: ["lib/"] }));
    expect(() => publishedFiles(dir, readPackageFiles(dir))).not.toThrow();
  });
});

describe("#484 CLOSURE-13: a scan that read nothing is not a clean scan", () => {
  test("zero published source files refuses rather than reporting closed", () => {
    // The backstop. Every known route to an empty set throws somewhere above,
    // but the list of routes is not knowable in advance — a glob was not on
    // it an hour ago. ADR-002 D4 makes the same argument for CONFIG-1.
    const dir = scratch();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files: ["package.json"] }));
    const v = packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)));
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("NO published source files");
  });

  test("one published source file is enough to measure", () => {
    const dir = scratch();
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files: ["lib/"] }));
    expect(packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)))).toEqual([]);
  });
});

describe("#484 CLOSURE-9: the runtime scanner is load-bearing", () => {
  test("emptying the reads the check walks lets an unpublished read through", async () => {
    const src = readFileSync(SOURCE, "utf-8");
    const binding = "for (const read of reach.reads) {";
    expect(src.split(binding).length - 1, "the binding signature appears other than once").toBe(1);

    const dir = scratch();
    const mutantPath = join(dir, "mutant-reads.ts");
    writeFileSync(mutantPath, buildMutant(src.replace(binding, "for (const read of [] as typeof reach.reads) {")));

    const broken = scratch();
    mkdirSync(join(broken, "lib"), { recursive: true });
    mkdirSync(join(broken, "config"), { recursive: true });
    writeFileSync(join(broken, "config", "r.json"), "[]\n");
    writeFileSync(join(broken, "lib", "s.ts"), 'const p = join(__dirname, "..", "config", "r.json");\n');
    writeFileSync(join(broken, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files: ["lib/"] }));
    const published = publishedFiles(broken, readPackageFiles(broken));

    // Real check refuses...
    expect(packageClosureViolations(broken, published)).toHaveLength(1);
    // ...mutant waves it through, and the import half still works, so the gap
    // is attributable to the reads scanner and nothing else.
    const mutant = await import(mutantPath);
    expect(mutant.packageClosureViolations(broken, published)).toEqual([]);
  });
});

/**
 * #1174. Covers CLOSURE-14, CLOSURE-15.
 *
 * The two scanners above ask what published CODE reaches. An instruction
 * string reaches nothing — it is read by a person, who then runs it — so both
 * were structurally incapable of seeing the defect this describes, and both
 * reported the package closed while it shipped an unrunnable repair command.
 *
 * The negative control is the live tree at the parent commit: with `gates/`
 * absent from `files[]`, `instructionPaths` finds six violations — four in
 * `hooks/`, two in `lib/`. Adding `gates/` takes it to zero. That is a check
 * observed failing against the real defect rather than only against a
 * fixture, which is what `.claude/rules/checks-must-be-able-to-fail.md` asks
 * for before the check is believed.
 */
describe("#1174 CLOSURE-14: an instruction naming a path the tarball lacks", () => {
  test("a $HARNESS_ROOT-anchored path in a quoted string is detected", () => {
    const found = instructionPaths('const m = "run $HARNESS_ROOT/gates/run-gate.ts now";\n');
    expect(found).toEqual([{ anchor: "$HARNESS_ROOT", path: "gates/run-gate.ts" }]);
  });

  test("a <harness>-anchored path is detected", () => {
    const found = instructionPaths('const m = "see <harness>/gates/orchestrator.ts";\n');
    expect(found).toEqual([{ anchor: "<harness>", path: "gates/orchestrator.ts" }]);
  });

  test("the same path inside a TEMPLATE is detected", () => {
    // The case that separates `keepTemplateText` from its absence. Three of
    // the six live instructions are template literals built around
    // `${HARNESS_ROOT}`, and under `keepStringContents` alone the tokenizer
    // blanks template text — so this scanner read a clean tree over a tree
    // with three defects in it. A detector narrower than what it detects.
    const src = "console.log(`run bun ${HARNESS_ROOT}/gates/run-gate.ts --gate ship`);\n";
    expect(instructionPaths(src)).toEqual([
      { anchor: "${HARNESS_ROOT}", path: "gates/run-gate.ts" },
    ]);
  });

  test("a bun -e one-liner's ./ specifier is detected", () => {
    const src = 'const hint = \'bun -e "import {w} from \\\'./gates/orchestrator.ts\\\'"\';\n';
    expect(instructionPaths(src)).toEqual([
      { anchor: "bun -e .", path: "gates/orchestrator.ts" },
    ]);
  });

  test("the identical instruction in a COMMENT is not an instruction", () => {
    // The other half, and not hypothetical: `lib/shell-path-interpolation.ts`
    // explains shell quoting with a `${HARNESS_ROOT}/scripts/x.ts` example in
    // a docstring, and the first draft of this scanner reported that sentence
    // as a shipped instruction. #454 and #484 are the same mistake.
    expect(instructionPaths('// run $HARNESS_ROOT/gates/run-gate.ts\n')).toEqual([]);
    expect(instructionPaths('/** see <harness>/gates/orchestrator.ts */\n')).toEqual([]);
  });

  test("a path with no harness anchor belongs to the CONSUMER and is not flagged", () => {
    // `lib/typescript-project.ts` emits exactly this. The `scripts/` it names
    // is the consumer's, where the scaffold writes one — resolving it against
    // this package would invent a defect in the commonest hint we emit.
    expect(instructionPaths('const c = { command: "bun scripts/typecheck.ts" };\n')).toEqual([]);
  });

  test("every instruction in a published file names a path the tarball carries", () => {
    const published = publishedFiles(ROOT, readPackageFiles(ROOT));
    const instructions = packageClosureViolations(ROOT, published).filter(v =>
      v.includes("instructs the user"),
    );
    expect(
      instructions,
      remedyMessage({
        root: ROOT,
        check: "CLOSURE-14",
        violations: instructions,
        fix:
          "add the named path to `files[]` in package.json, or reword the instruction. A " +
          "command a refusal tells the user to run is only a way out if the package ships " +
          "the thing it names — and `lib/gate-result-protection.ts`'s is unbypassable by " +
          "design (#1137), so there is no second route.",
      }),
    ).toEqual([]);
  });
});

describe("#1174 CLOSURE-15: the instruction scanner is load-bearing", () => {
  test("short-circuiting instructionPaths lets an unshipped instruction through", async () => {
    const src = readFileSync(SOURCE, "utf-8");
    const binding = "export function instructionPaths(raw: string): InstructionPath[] {";
    expect(src.split(binding).length - 1, "the binding signature appears other than once").toBe(1);

    const dir = scratch();
    const mutantPath = join(dir, "mutant-instructions.ts");
    writeFileSync(mutantPath, buildMutant(src.replace(binding, `${binding}\n  return [];`)));

    // The shape of the live defect: a published file telling the user to run
    // something in an unpublished directory that exists on disk.
    const broken = scratch();
    mkdirSync(join(broken, "hooks"), { recursive: true });
    mkdirSync(join(broken, "gates"), { recursive: true });
    writeFileSync(join(broken, "gates", "run-gate.ts"), "export const x = 1;\n");
    writeFileSync(
      join(broken, "hooks", "Guard.hook.ts"),
      "console.log(`blocked — run bun ${HARNESS_ROOT}/gates/run-gate.ts`);\n",
    );
    writeFileSync(
      join(broken, "package.json"),
      JSON.stringify({ name: "f", version: "0.0.0", files: ["hooks/"] }),
    );
    const published = publishedFiles(broken, readPackageFiles(broken));

    // Real check refuses. No import and no runtime read in that file, so the
    // one violation is attributable to this scanner and to nothing else.
    const real = packageClosureViolations(broken, published);
    expect(real).toHaveLength(1);
    expect(real[0]).toContain("instructs the user");

    // ...and the mutant waves the same package through.
    const mutant = await import(mutantPath);
    expect(mutant.packageClosureViolations(broken, published)).toEqual([]);
  });

  test("publishing the named directory is what clears it", () => {
    const dir = scratch();
    mkdirSync(join(dir, "hooks"), { recursive: true });
    mkdirSync(join(dir, "gates"), { recursive: true });
    writeFileSync(join(dir, "gates", "run-gate.ts"), "export const x = 1;\n");
    writeFileSync(
      join(dir, "hooks", "Guard.hook.ts"),
      "console.log(`run bun ${HARNESS_ROOT}/gates/run-gate.ts`);\n",
    );
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "f", version: "0.0.0", files: ["hooks/", "gates/"] }),
    );
    expect(packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)))).toEqual([]);
  });
});

/**
 * #2044, ADR-014 row 1: every script a process workflow runs ships and is a
 * `rungate` command.
 *
 * This is the half of SC-2742 that can be true before any consumer workflow
 * exists, so it does not claim the criterion: the other half, a consumer's
 * workflow calling the CLI and never `bun scripts/…`, becomes measurable when
 * the scaffold emits the four workflows, and #2047 carries it (review of
 * #2142, which ticked it here and was right to be refused).
 *
 * ADR-014 decision 2: a consumer has `node_modules/rungate`, not `scripts/`,
 * so every script a process workflow runs must ship and be a command before
 * a generator can emit a workflow that calls it. On main at `812f7e04` two
 * did neither: `scripts/board-ready.ts` and `scripts/audit-closing-references.ts`.
 */
describe("#2044: every script a process workflow runs ships and is a rungate command", () => {
  /** ADR-014's four, decision 6. */
  const PROCESS_WORKFLOWS = ["closing-references", "adr-accepted", "board-ready", "board-intake"];
  /** `bun scripts/x.ts`, the form this repository's copies use today. */
  const SCRIPT_RUN = /\bbun\s+(scripts\/[A-Za-z0-9._-]+\.ts)\b/g;

  /** The scripts one workflow runs, comment lines excluded: a sentence about a run is not a run. */
  function scriptsRun(yaml: string): string[] {
    const code = yaml.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");
    return [...code.matchAll(SCRIPT_RUN)].map(m => m[1]!);
  }

  const published = publishedFiles(ROOT, readPackageFiles(ROOT));
  const registered = new Set(Object.values(CLI_COMMANDS).map(c => c.script));
  const read = PROCESS_WORKFLOWS.map(name => ({
    name,
    scripts: scriptsRun(readFileSync(join(ROOT, ".github", "workflows", `${name}.yml`), "utf-8")),
  }));

  test("the sweep reads a real population, and a comment is not a run", () => {
    // The control. A regex that matched nothing would pass the case below.
    // The live population emptied with #2047: closing-references.yml (#2045)
    // and board-ready.yml are generated and call the published CLI, and
    // adr-accepted.yml and board-intake.yml run no script. So the matcher is
    // proved on a run line here, and the four files are proved read.
    expect(scriptsRun("        run: bun scripts/board-ready.ts --repo o/n")).toEqual(["scripts/board-ready.ts"]);
    expect(scriptsRun("  # bun scripts/board-ready.ts in a comment")).toEqual([]);
    for (const name of PROCESS_WORKFLOWS) {
      const text = readFileSync(join(ROOT, ".github", "workflows", `${name}.yml`), "utf-8");
      expect(text, `${name}.yml read as empty`).toContain("jobs:");
    }
  });

  test("every script a process workflow runs is in files[] and registered as a command", () => {
    const missing: string[] = [];
    for (const w of read) {
      for (const s of w.scripts) {
        if (!published.has(s)) missing.push(`${w.name}.yml runs ${s}, which is not in package.json files[]`);
        if (!registered.has(s)) missing.push(`${w.name}.yml runs ${s}, which no entry in CLI_COMMANDS runs`);
      }
    }
    expect(
      missing,
      "a consumer's copy of this workflow could not run it: register the script in lib/cli-commands.ts " +
        "and add it to package.json files[] (ADR-014 decision 2)",
    ).toEqual([]);
  });
});

/**
 * SC-2742: the second half, measurable since #2166 generated the fourth
 * process workflow. Every one of ADR-014's four is the scaffold's copy, none
 * runs `bun scripts/…`, and every `rungate` command they call through `bunx`
 * is registered — so a consumer's copy runs, from `node_modules/rungate`.
 */
describe("SC-2742: every process workflow calls the CLI and never bun scripts/", () => {
  const PROCESS = ["closing-references", "adr-accepted", "board-ready", "board-intake"];
  const BUNX = /\bbunx\s+rungate@\S+\s+([a-z][a-z-]*)/g;
  const read = PROCESS.map(name => {
    const text = readFileSync(join(ROOT, ".github", "workflows", `${name}.yml`), "utf-8");
    const live = text.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");
    return { name, text, live, commands: [...live.matchAll(BUNX)].map(m => m[1]!) };
  });

  test("SC-2742: each of the four is the generated copy, and calls the CLI at least once", () => {
    for (const w of read) {
      expect(w.text, `${w.name}.yml is not the scaffold's copy`).toMatch(/^(?:# generated-sha: [0-9a-f]+\n)?# Managed by rungate/);
      expect(w.commands.length, `${w.name}.yml calls no rungate command — this row would pass vacuously`).toBeGreaterThan(0);
    }
  });

  test("SC-2742: none runs bun scripts/, and every command it calls is registered", () => {
    const wrong: string[] = [];
    for (const w of read) {
      if (/\bbun\s+scripts\//.test(w.live)) wrong.push(`${w.name}.yml runs bun scripts/…`);
      for (const c of w.commands) if (!(c in CLI_COMMANDS)) wrong.push(`${w.name}.yml calls \`rungate ${c}\`, which CLI_COMMANDS does not register`);
    }
    expect(wrong, "a consumer's copy of this workflow could not run it (ADR-014 decision 2)").toEqual([]);
  });
});

/**
 * #3517: the readers are a parser, and what the parser cannot prove is
 * UNMEASURED. Each limit #3507 listed is a case below, read out of a source
 * string, so it is re-run rather than described.
 *
 * Covers SC-2833 (SCAFFOLD-DECOMPOSITION-SPEC.md): the readers its closure
 * clause names are `reachOf`, `resolveRelative` and the acknowledged-violation
 * file, and every spelling here is one the text scanners could not see.
 *
 * What was broken to make them fail: restoring the text scanner made every
 * `reads` case below return `[]`; emptying `reach.unproven` in the mutant
 * makes the unproven fixture read as a closed package.
 */
describe("#3517: reads are parsed, not matched", () => {
  const read = (src: string) => reachOf(src).reads.map(r => [r.up, ...r.segments]);

  test.each([
    ["path.join on a default import", 'import path from "path";\npath.join(import.meta.dir, "..", "config", "a.json");'],
    ["a namespace-imported join", 'import * as p from "node:path";\np.join(import.meta.dir, "..", "config", "a.json");'],
    ["an aliased join", 'import { join as j } from "path";\nj(import.meta.dir, "..", "config", "a.json");'],
    ["a named constant anchor", 'import { join } from "path";\nconst HERE = import.meta.dir;\njoin(HERE, "..", "config", "a.json");'],
    ["a constant built by resolve(import.meta.dir, '..')", 'import { join, resolve } from "path";\nconst ROOT = resolve(import.meta.dir, "..");\njoin(ROOT, "config", "a.json");'],
    ["resolve rather than join", 'import { resolve } from "path";\nresolve(import.meta.dir, "..", "config", "a.json");'],
    ["a template literal segment that is fully literal", 'import { join } from "path";\njoin(import.meta.dir, "..", `config`, `a${""}.json`);'],
    ["a template segment built from a literal constant", 'import { join } from "path";\nconst N = "a";\njoin(import.meta.dir, "..", `config/${N}.json`);'],
    ["new URL against import.meta.url", 'new URL("../config/a.json", import.meta.url);'],
  ])("%s is read as one up, config, a.json", (_label, src) => {
    expect(read(src)).toEqual([[1, "config", "a.json"]]);
  });

  test("an interpolated segment that is not a proven literal is unproven, never dropped", () => {
    const src = 'import { join } from "path";\nexport const f = (n: string) => join(import.meta.dir, "..", `config/${n}.json`);';
    expect(reachOf(src).reads).toEqual([]);
    expect(reachOf(src).unproven).toHaveLength(1);
  });

  test.each([
    ["a function-local const anchor", 'import { join } from "path";\nexport function f() { const here = import.meta.dir; return join(here, "..", "config", "a.json"); }'],
    ["a require()d path module", 'const p = require("node:path");\np.join(import.meta.dir, "..", "config", "a.json");'],
    ["a destructured, renamed require()", 'const { join: j } = require("path");\nj(import.meta.dir, "..", "config", "a.json");'],
    ["path.posix.join", 'import path from "path";\npath.posix.join(import.meta.dir, "..", "config", "a.json");'],
  ])("%s is read, not dropped (review of #3517)", (_label, src) => {
    expect(read(src)).toEqual([[1, "config", "a.json"]]);
  });

  test("a `let` anchor or an anchor carried by a reassignable name is unproven, not dropped", () => {
    const src = 'import { join } from "path";\nlet d = import.meta.dir;\nexport const p = join(d, "x.json");';
    expect(reachOf(src).reads).toEqual([]);
    expect(reachOf(src).unproven).toHaveLength(1);
  });

  test("a parameter that shadows a top-level anchor constant is not read as the constant", () => {
    const src = 'import { join } from "path";\nconst ROOT = import.meta.dir;\nexport function f(ROOT: string) { return join(ROOT, "x.json"); }';
    // The parameter is another variable, resolved by scope: it is not the constant (no read) and
    // not derived from the anchor either (nothing to prove), where the per-file name map
    // reported it (#3539).
    expect(reachOf(src).reads).toEqual([]);
    expect(reachOf(src).unproven).toEqual([]);
    const lit = 'import { join } from "path";\nconst NAME = "a.json";\nexport function f(NAME: string) { return join(import.meta.dir, NAME); }';
    expect(reachOf(lit).reads).toEqual([]);
    expect(reachOf(lit).unproven).toHaveLength(1);
  });

  test("an anchor concatenated into a path is unproven, and one only compared or self-named is not", () => {
    expect(reachOf('import { readFileSync } from "fs";\nreadFileSync(import.meta.dir + "/../config/a.json");').unproven).toHaveLength(1);
    expect(reachOf("import { readFileSync } from \"fs\";\nreadFileSync(`${import.meta.dir}/../config/a.json`);").unproven).toHaveLength(1);
    expect(reachOf("export const f = () => readFileSync(`${__dirname}/a.json`);").unproven).toHaveLength(1);
    expect(reachOf("if (import.meta.path === process.argv[1]) main();").unproven).toEqual([]);
    expect(reachOf("spawn(process.execPath, [import.meta.path, '--x']);").unproven).toEqual([]);
  });

  test("a join anchored on a constant that is not a proven literal is unproven", () => {
    const src = 'import { join } from "path";\nconst ROOT = process.env.X ?? import.meta.dir;\njoin(ROOT, "config", "a.json");';
    expect(reachOf(src).unproven).toHaveLength(1);
  });

  test("a join that touches no module anchor is not this check's business", () => {
    expect(reachOf('import { join } from "path";\njoin(process.cwd(), dir, "a.json");')).toEqual({ imports: [], reads: [], unproven: [] });
  });

  test("a non-literal import() or require() is unproven", () => {
    expect(reachOf("const m = await import(name);").unproven).toHaveLength(1);
    expect(reachOf("const m = require(name);").unproven).toHaveLength(1);
    expect(reachOf("const m = await import(`./x`);").imports).toEqual(["./x"]);
  });

  test("a source that does not parse is unproven, not empty", () => {
    expect(reachOf("const = = ;").unproven).toHaveLength(1);
  });

  test("a sentence about a call is not a call", () => {
    expect(reachOf('// join(import.meta.dir, "..", "config", "a.json")\nconst s = "import x from \\"./y\\"";').reads).toEqual([]);
    expect(reachOf('const s = "import x from \\"./y\\"";').imports).toEqual([]);
  });
});

describe("#3517: an unproven path fails the check, and an acknowledgement is exact", () => {
  const plant = (src: string, extra: Record<string, string> = {}): string => {
    const dir = scratch();
    mkdirSync(join(dir, "lib"), { recursive: true });
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "lib", "s.ts"), src);
    for (const [rel, body] of Object.entries(extra)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), body);
    }
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "f", version: "0.0.0", files: ["lib/"] }));
    return dir;
  };
  const SRC = 'import { join } from "path";\nexport const f = (n: string) => join(import.meta.dir, "..", "config", n);\n';
  const violations = (dir: string) => packageClosureViolations(dir, publishedFiles(dir, readPackageFiles(dir)));

  test("the check names it UNMEASURED", () => {
    const v = violations(plant(SRC));
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("UNMEASURED");
  });

  test("an acknowledgement matching the violation exactly excuses it", () => {
    const dir = plant(SRC);
    const [violation] = violations(dir);
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(
      join(dir, ACKNOWLEDGED_PATH),
      JSON.stringify({ acknowledged: [{ file: "lib/s.ts", violation, reason: "n is a command name from the table" }] }),
    );
    const again = packageClosureViolations(dir, new Set(["lib/s.ts", "package.json", ACKNOWLEDGED_PATH]));
    expect(again).toEqual([]);
  });

  test("an acknowledgement that no longer matches is itself a violation", () => {
    const dir = plant('export const x = 1;\n', {
      [ACKNOWLEDGED_PATH]: JSON.stringify({ acknowledged: [{ file: "lib/s.ts", violation: "lib/s.ts: gone", reason: "was needed once" }] }),
    });
    const v = packageClosureViolations(dir, new Set(["lib/s.ts", "package.json"]));
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("no longer occurs");
  });

  test("an acknowledgement covers its count of identical sites, and a copy-pasted one more is a violation", () => {
    const two = SRC + "export const g = (n: string) => join(import.meta.dir, \"..\", \"config\", n);\n";
    const dir = plant(two);
    const raised = violations(dir);
    expect(raised).toHaveLength(2);
    expect(new Set(raised).size).toBe(1);
    const ack = (count: number) =>
      JSON.stringify({ acknowledged: [{ file: "lib/s.ts", violation: raised[0], reason: "n is a command name from the table", count }] });
    const set = new Set(["lib/s.ts", "package.json", ACKNOWLEDGED_PATH]);
    writeFileSync(join(dir, ACKNOWLEDGED_PATH), ack(1));
    expect(packageClosureViolations(dir, set)).toHaveLength(1);
    writeFileSync(join(dir, ACKNOWLEDGED_PATH), ack(2));
    expect(packageClosureViolations(dir, set)).toEqual([]);
  });

  test("an acknowledgement for a file that no longer exists is stale even when unpublished", () => {
    const dir = plant("export const x = 1;\n", {
      [ACKNOWLEDGED_PATH]: JSON.stringify({ acknowledged: [{ file: "lib/gone.ts", violation: "lib/gone.ts: x", reason: "was needed once" }] }),
    });
    const v = packageClosureViolations(dir, new Set(["lib/s.ts", "package.json"]));
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("no longer occurs");
  });

  test("an acknowledgement with no reason is refused, and a malformed file throws", () => {
    const dir = plant(SRC, { [ACKNOWLEDGED_PATH]: JSON.stringify({ acknowledged: [{ file: "lib/s.ts", violation: "x", reason: " " }] }) });
    expect(() => violations(dir)).toThrow("needs a file, the exact violation, and a reason");
    const dir2 = plant(SRC, { [ACKNOWLEDGED_PATH]: "{" });
    expect(() => violations(dir2)).toThrow();
  });

  test("emptying reach.unproven in the mutant reads the same package as closed", async () => {
    const src = readFileSync(SOURCE, "utf-8");
    const binding = "for (const what of reach.unproven) {";
    expect(src.split(binding).length - 1, "the binding signature appears other than once").toBe(1);
    const mutantPath = join(scratch(), "mutant-unproven.ts");
    writeFileSync(mutantPath, buildMutant(src.replace(binding, "for (const what of [] as string[]) {")));
    const dir = plant(SRC);
    const set = publishedFiles(dir, readPackageFiles(dir));
    expect(packageClosureViolations(dir, set)).toHaveLength(1);
    const mutant = await import(mutantPath);
    expect(mutant.packageClosureViolations(dir, set)).toEqual([]);
  });

  test("the live tree's acknowledgements are all real: each names a file and a reason", () => {
    const acks = acknowledgements(ROOT);
    expect(acks.length).toBeGreaterThan(0);
    for (const a of acks) {
      expect(a.reason.length, `${a.file} needs a reason that says why`).toBeGreaterThan(40);
      expect(a.violation.startsWith(a.file)).toBe(true);
    }
  });
});

describe("#3517 round 2: a name that can hold the module directory is the directory wherever it is used", () => {
  const unproven = (src: string) => unresolvedModuleRelativeJoins(src).length;
  test.each([
    ["a let base for new URL", 'let base = import.meta.url; readFileSync(new URL("../config/m.json", base));'],
    ["a defaulted parameter", 'export function load(root = join(import.meta.dir, "..")) { return readFileSync(join(root, "config", "r.json")); }'],
    ["a __dirname default", 'function f(dir = __dirname) { return readFileSync(join(dir, "..", "c", "m.json")); }'],
    ["a reassignment", 'let dir = "lib"; if (x) dir = __dirname; readFileSync(join(dir, "..", "c", "m.json"));'],
    ["an alias concatenated", 'const here = import.meta.dir; readFileSync(here + "/../config/r.json");'],
    ["a __dirname alias concatenated", 'const here = __dirname; readFileSync(here + "/../config/r.json");'],
    ["the root idiom concatenated", 'readFileSync(join(import.meta.dir, "..") + "/config/m.json");'],
    ["the root idiom in a template", 'readFileSync(`${join(__dirname, "..")}/config/x.json`);'],
    ["a += on a join result", 'let p = join(__dirname, "lib"); p += "/../config/m.json"; readFileSync(p);'],
    ["a += on a raw anchor alias", 'let p = __dirname; p += "/../../secret.txt"; readFileSync(p);'],
    ["a method on a join result", 'readFileSync(join(__dirname, "lib").concat("/../config/m.json"));'],
    ["a concat on an alias", 'let p = import.meta.dir; readFileSync(p.concat("/../config/m.json"));'],
    ["a join with a literal prefix, then a suffix glued on", 'readFileSync(join(import.meta.dir, "lib") + "/../config/m.json");'],
    ["a name holding a join result, then a suffix glued on", 'const root = join(import.meta.dir, ".."); readFileSync(root + "/config/m.json");'],
  ])("%s is unproven", (_n, src) => {
    expect(unproven(src)).toBeGreaterThan(0);
  });
  test("a message that only prints the directory is not a path built from it", () => {
    expect(unproven('const here = import.meta.dir; console.log(here + " failed");')).toBe(0);
    expect(unproven('const here = import.meta.dir; throw new Error(`bad ${here}`);')).toBe(0);
  });
  test("a const alias joined with literals stays a proven read", () => {
    const src = 'const here = import.meta.dir; readFileSync(join(here, "..", "c", "m.json"));';
    expect(unproven(src)).toBe(0);
    expect(runtimeReads(src)).toHaveLength(1);
  });
  test("an acknowledgement count that is not a whole number is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "ack-count-"));
    try {
      mkdirSync(join(dir, "config"), { recursive: true });
      writeFileSync(join(dir, "config/package-closure-acknowledged.json"), JSON.stringify({ acknowledged: [{ file: "a.ts", violation: "a.ts x", reason: "r", count: "three" }] }));
      expect(() => acknowledgements(dir)).toThrow(/count/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * #3539: the reader fails closed by construction.
 *
 * The reader before this one listed spellings of "a path is built from the
 * module directory in a way I do not model", and six review rounds on #3529
 * each found one more. This one starts from the anchor: a value derived from
 * `import.meta.dir`, `import.meta.dirname`, `import.meta.url` or `__dirname`
 * is unproven unless it ends in a form the reader evaluated. The table below
 * is every spelling the issue names plus the ones the six rounds found; none
 * is special-cased in the reader, and each runs against a mutant with the
 * report step disabled, which must read it as clean.
 */
describe("#3539: an anchor-derived value is unproven unless it ends in a proven form", () => {
  const HEAD = 'import { join, resolve, dirname } from "path";\nimport { fileURLToPath } from "url";\n';
  /** A copy of the reader whose `report` drops every finding whose text matches `muted`. */
  async function mutantReader(muted: string, tag: string): Promise<(src: string) => string[]> {
    const src = readFileSync(SOURCE, "utf-8");
    const binding = "const report = (n: AstNode, why: string) => {";
    expect(src.split(binding).length - 1, "the report binding appears other than once").toBe(1);
    const path = join(scratch(), `mutant-${tag}.ts`);
    writeFileSync(path, buildMutant(src.replace(binding, `${binding}\n    if (${muted}.test(why)) return;`)));
    const mod = await import(path);
    return (s: string) => mod.reachOf(s).unproven;
  }

  /** Reported by the step that evaluates a call's arguments, or by the step that judges where a value ends up. */
  const BY_CONSUMER = /argument derived|hands a value|path is not a proven/;
  const BY_CONTEXT = /used in a way/;

  const UNPROVEN: [string, string][] = [
    ["+", 'readFileSync(import.meta.dir + "/x.json");'],
    ["a template", "readFileSync(`${import.meta.dir}/x.json`);"],
    ["+= on a name", 'let p = import.meta.dir; p += "/x"; readFileSync(p);'],
    ["a string method", 'readFileSync(import.meta.dir.concat("/x"));'],
    ["a string method on a name", 'const d = import.meta.dir; readFileSync(d.replace("a", "b"));'],
    ["an array and .join", 'readFileSync([import.meta.dir, "x"].join("/"));'],
    ["a spread into join", 'readFileSync(join(...[import.meta.dir, "x"]));'],
    ["a spread after the anchor", "readFileSync(join(import.meta.dir, ...rest));"],
    ["a non-literal segment", "readFileSync(join(import.meta.dir, name));"],
    ["an object holding it", 'const o = { dir: import.meta.dir }; readFileSync(join(o.dir, "x"));'],
    ["a destructured import.meta", 'const { dir } = import.meta; readFileSync(join(dir, "x"));'],
    ["a parameter default", 'function f(root = import.meta.dir) { return readFileSync(join(root, "x")); }'],
    ["a reassignment", 'let d = "lib"; if (x) d = import.meta.dir; readFileSync(join(d, "x"));'],
    ["a name bound twice in one scope", 'var d = import.meta.dir; var d = "lib"; readFileSync(join(d, "x"));'],
    ["a name bound in an outer scope, used in an inner one", 'const d = import.meta.dir; function f() { return readFileSync(join(d, name)); }'],
    ["a call this reader does not model", "helper(import.meta.dir);"],
    ["a return", "export function root() { return import.meta.dir; }"],
    ["an arrow body", "export const root = () => import.meta.dir;"],
    ["an exported constant", 'export const ROOT = join(import.meta.dir, "..");'],
    ["an exported name", 'const ROOT = import.meta.dir; export { ROOT };'],
    ["the directory of a name holding the file", 'const self = import.meta.path; readFileSync(dirname(self) + "/x");'],
    ["a one-argument new URL", "readFileSync(new URL(import.meta.url));"],
    ["a URL built from a computed segment", "readFileSync(new URL(name, import.meta.url));"],
    ["__dirname, +", 'readFileSync(__dirname + "/x");'],
    // Found by the fresh-context review before the pull request opened.
    ["a destructuring default", 'function f({ d = import.meta.dir } = {}) { readFileSync(d + "/x"); }'],
    ["an array-pattern default", 'function f([d = import.meta.dir] = []) { readFileSync(join(d, name)); }'],
    ["dirname of __filename, +", 'readFileSync(dirname(__filename) + "/x");'],
    ["a string method on the module's own file", 'readFileSync(import.meta.path.slice(0, -3) + ".json");'],
    ["resolve from the module's own file", 'readFileSync(resolve(import.meta.path, "..", name));'],
    ["a user function named like a sink", "function MyError(p) { return readFileSync(p); } MyError(import.meta.dir);"],
    ["a local console", "const console = { log: readFileSync }; console.log(import.meta.dir);"],
    ["a proven location exported by declaration (round 9)", 'export const CONFIG_DIR = join(import.meta.dir, "..", "config");'],
    ["a proven location exported by name (round 9)", 'const CONFIG_DIR = join(import.meta.dir, "..", "config"); export { CONFIG_DIR };'],
    ["a proven location exported as default (round 9)", 'const CONFIG_DIR = join(import.meta.dir, "..", "config"); export default CONFIG_DIR;'],
    ["a proven location returned to callers", 'export function p() { return join(import.meta.dir, "x"); }'],
    ["a conditional branch", 'readFileSync(ok ? import.meta.dir + "/a" : "b");'],
    // Found by ai-review round 2 on #3554.
    ["a name read through a cycle cut earlier (x = y; y = x + ...)", 'let x = ""; let y = ""; readFileSync(y + "/z"); x = y; y = x + "/a"; x = import.meta.dir; readFileSync(x + "/q");'],
    ["a cycle between two names, the read seen last", 'let y = import.meta.dir; let x = y; y = x; readFileSync(x + "/secret.json"); readFileSync(y);'],
    ["a root-relative new URL", 'readFileSync(new URL("/config/matcher-registry.json", import.meta.url));'],
    ["a scheme-absolute new URL", 'readFileSync(new URL("file:///etc/x", import.meta.url));'],
    ["a plain = reassignment that reads its own name", 'let p = join(import.meta.dir, "a"); p = p + "/../../secret.json"; readFileSync(p);'],
    ["a new URL with a space", 'readFileSync(new URL("./config/r json", import.meta.url));'],
    ["a new URL with a query", 'readFileSync(new URL("./config/r.json?raw", import.meta.url));'],
    ["a new URL with a percent-escape", 'readFileSync(new URL("./config/r%2Ejson", import.meta.url));'],
    ["a var loop binding over an anchored array", 'for (var f of [join(import.meta.dir, "a")]) { readFileSync(join(f, "x.json")); }'],
  ];

  test.each(UNPROVEN)("%s is unproven", (_label, src) => {
    expect(reachOf(HEAD + src).unproven.length).toBeGreaterThan(0);
  });

  test.each([
    ["a non-literal import.meta.resolve", "readFileSync(import.meta.resolve(name));"],
    ["a non-literal require.resolve", "readFileSync(require.resolve(name));"],
  ])("%s is unproven, and a literal one is an import", (_label, src) => {
    expect(reachOf(HEAD + src).unproven.length).toBeGreaterThan(0);
    expect(reachOf(HEAD + 'readFileSync(import.meta.resolve("./x"));').imports).toEqual(["./x"]);
    expect(reachOf(HEAD + 'readFileSync(require.resolve("./y"));').imports).toEqual(["./y"]);
  });

  test("every spelling above reads as clean once the report step is disabled", async () => {
    const off = await mutantReader("/./", "all");
    for (const [label, src] of UNPROVEN) {
      expect(off(HEAD + src), `${label}: the mutant should read it as clean`).toEqual([]);
    }
  });

  test("a value that only ends in a return or an export is caught by the context step alone, a non-literal segment by the consumer step alone", async () => {
    const noContext = await mutantReader(BY_CONTEXT.toString(), "no-context");
    const noConsumer = await mutantReader(BY_CONSUMER.toString(), "no-consumer");
    for (const src of ["export function root() { return import.meta.dir; }", 'export const ROOT = join(import.meta.dir, "..");']) {
      expect(reachOf(HEAD + src).unproven.length).toBeGreaterThan(0);
      expect(noContext(HEAD + src)).toEqual([]);
    }
    const src = "readFileSync(join(import.meta.dir, name));";
    expect(reachOf(HEAD + src).unproven.length).toBeGreaterThan(0);
    expect(noConsumer(HEAD + src)).toEqual([]);
    expect(noContext(HEAD + src).length, "the consumer step still reports it with the context step off").toBeGreaterThan(0);
  });

  test("a proven form is proven by the rule, not by the absence of one: with the proof disabled the same sources are reported", async () => {
    const src = readFileSync(SOURCE, "utf-8");
    const binding = "const contextOk = (n: AstNode, p: AstNode): boolean => {";
    expect(src.split(binding).length - 1, "the contextOk binding appears other than once").toBe(1);
    const path = join(scratch(), "mutant-context-ok.ts");
    writeFileSync(path, buildMutant(src.replace(binding, `${binding}\n    if (!n) return true;\n    return false;`)));
    const mod = await import(path);
    for (const source of [
      "if (import.meta.dir === process.cwd()) main();",
      'throw new Error("bad " + import.meta.dir);',
      "console.error(`bad ${import.meta.dir}`);",
    ]) {
      expect(reachOf(HEAD + source).unproven, `${source} is proven`).toEqual([]);
      expect(mod.reachOf(HEAD + source).unproven.length, `${source}: the mutant should refuse what it can no longer prove`).toBeGreaterThan(0);
    }
  });

  const PROVEN: [string, string, number][] = [
    ["join with literal segments", 'readFileSync(join(import.meta.dir, "..", "config", "a.json"));', 1],
    ["a name holding the directory, joined with literals", 'const here = import.meta.dir; readFileSync(join(here, "x.json"));', 1],
    ["new URL with a literal path", 'readFileSync(new URL("./x.json", import.meta.url));', 1],
    ["new URL read through .pathname", 'readFileSync(new URL("./x.json", import.meta.url).pathname);', 1],
    ["dirname of the file", 'readFileSync(join(dirname(fileURLToPath(import.meta.url)), "x.json"));', 1],
    ["a comparison", 'if (import.meta.dir === process.cwd()) main();', 0],
    ["a predicate method", 'if (import.meta.dir.startsWith("/tmp")) main();', 0],
    ["a throw message", 'throw new Error("bad " + import.meta.dir);', 0],
    ["a console message", "console.error(`bad ${import.meta.dir}`);", 0],
    ["the module's own file, bare", "spawn(process.execPath, [import.meta.path, '--x']);", 0],
    ["a parameter that shadows an anchor constant", 'const ROOT = import.meta.dir; export function f(ROOT: string) { return join(ROOT, "x"); }', 0],
    ["a same-named parameter beside an unrelated anchor", 'const path = import.meta.dir; export function f(path: string) { return path + "/x"; }', 0],
  ];

  test.each(PROVEN)("%s is proven", (_label, src, reads) => {
    const r = reachOf(HEAD + src);
    expect(r.unproven).toEqual([]);
    expect(r.reads).toHaveLength(reads);
  });

  test("the directory of an anchored join is a read of that directory (#3554)", () => {
    const r = reachOf(HEAD + 'readdirSync(dirname(join(import.meta.dir, "scripts", "x.ts")));');
    expect(r.unproven).toEqual([]);
    expect(r.reads.map(x => x.segments.join("/"))).toContain("scripts");
  });

  test("a cycle cut at an outer name is not remembered: each read is judged on its own (#3554)", () => {
    const one = reachOf(HEAD + 'let x = ""; let y = ""; readFileSync(y + "/z"); x = y; y = x + "/a"; x = import.meta.dir; readFileSync(x + "/q");').unproven;
    expect(one.some(u => u.includes('y + "/z"')), one.join("\n")).toBe(true);
    const two = reachOf(HEAD + 'let y = import.meta.dir; let x = y; y = x; readFileSync(x + "/secret.json"); readFileSync(y);').unproven;
    expect(two.some(u => u.includes("readFileSync(y)")), two.join("\n")).toBe(true);
    const loop = reachOf(HEAD + 'for (var f of [join(import.meta.dir, "a")]) { readFileSync(join(f, "x.json")); }').unproven;
    expect(loop.some(u => u.includes("join(f")), loop.join("\n")).toBe(true);
  });

  test("the answer for a name does not depend on the order its uses are read in (#3554 fixed point)", () => {
    const lines = [
      'let x = ""; let y = "";',
      'x = y;',
      'y = x + "/a";',
      'x = import.meta.dir;',
      'readFileSync(y + "/z");',
      'readFileSync(x + "/q");',
    ];
    const perms = [lines, [...lines].reverse(), [lines[0], lines[4], lines[5], lines[1], lines[2], lines[3]], [lines[0], lines[3], lines[2], lines[1], lines[5], lines[4]]];
    // The reads are the same four statements however they are ordered, so the set of unproven reads must match.
    const sets = perms.map(l => reachOf(HEAD + l.join("\n")).unproven.map(u => u.replace(/^.*?(readFileSync\([^)]*\)).*$/s, "$1")).sort().join("|"));
    for (const x of sets) expect(x, sets.join("\n")).toBe(sets[0]);
    expect(sets[0]).toContain('y + "/z"');
  });

  test("a join the module declares itself is not path.join (#3554)", () => {
    const r = reachOf(HEAD.replace("join, ", "") + 'function join(a: string, b: string) { return "/etc/" + b; }\nreadFileSync(join(import.meta.dir, "passwd"));');
    expect(r.reads).toEqual([]);
  });
});
