/**
 * Covers #676 — a run tests only what its changed files can reach.
 *
 * The direction this is allowed to be wrong in is TOWARD running too much.
 * A selection that is too large costs minutes; a selection that is too small
 * reports a green suite over a regression, wearing the most convincing
 * disguise available — a passing test run.
 *
 * So most of this file is about the refusal rather than the selection. An
 * empty `tests` list is never an instruction to run nothing: `0`, `{}`,
 * `null` and `SKIP` are indistinguishable from success
 * (`.claude/rules/config-access.md`), and the caller has to be able to tell
 * "nothing is affected" from "I could not work out what is affected".
 *
 * THE CASE THAT CARRIES THIS FILE is `transitive`. The cheapest wrong fix
 * for #676 is the method already in use by hand — `grep -rl "<basename>"
 * test/` — and the only input on which it and a real import graph differ is
 * a test that reaches a changed file THROUGH AN INTERMEDIATE MODULE without
 * ever naming it. Every fixture here that is meant to witness the graph
 * asserts the test file does not contain the changed file's name, so the
 * grep method cannot reach the assertion.
 */
import { describe, expect, test, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";

import { affectedTests, sweepTests, SWEEP_PATTERNS, treeListingTests, listsCheckoutRoot, TREE_LISTING_PATTERNS } from "../lib/affected-tests";

const made: string[] = [];
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "affected-"));
  made.push(d);
  return d;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** Write a file and every directory above it. */
function put(root: string, rel: string, body: string): void {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
}

/**
 * A project with one test, one helper the test imports, and one module the
 * helper imports. The test never names `lib/deep.ts`.
 */
function chainProject(): string {
  const root = dir();
  put(root, "lib/deep.ts", "export const deep = 1;\n");
  put(root, "lib/middle.ts", 'import { deep } from "./deep";\nexport const middle = deep + 1;\n');
  // Present in the tree, imported by nothing. The genuinely-empty selection
  // has to come from a file the walk SAW, because a file it never saw is
  // now UNMEASURED — those are different answers and conflating them is
  // the defect this module exists to prevent.
  put(root, "lib/isolated.ts", "export const isolated = 1;\n");
  put(
    root,
    "test/chain.test.ts",
    'import { middle } from "../lib/middle";\nimport { test, expect } from "bun:test";\n' +
      'test("middle", () => { expect(middle).toBe(2); });\n',
  );
  put(root, "test/unrelated.test.ts", 'import { test } from "bun:test";\ntest("nothing", () => {});\n');
  return root;
}

describe("#676: a test is selected when it can reach a changed file", () => {
  test("a direct import selects the test", () => {
    const root = chainProject();
    const r = affectedTests(root, ["lib/middle.ts"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toContain("test/chain.test.ts");
  });

  test("transitive: the test reaches the change through an intermediate module it never names", () => {
    // The witness for this whole issue. `test/chain.test.ts` imports
    // `lib/middle.ts`, which imports `lib/deep.ts`. A filename grep over
    // test/ for "deep" finds nothing, so the incumbent method drops this
    // test and reports green over a change it never exercised.
    const root = chainProject();
    const source = readFileSync(join(root, "test/chain.test.ts"), "utf-8");
    expect(source, "the fixture must not name the changed file, or grep would also find it")
      .not.toContain("deep");

    const r = affectedTests(root, ["lib/deep.ts"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toContain("test/chain.test.ts");
  });

  test("a test that cannot reach the change is not selected", () => {
    const root = chainProject();
    const r = affectedTests(root, ["lib/deep.ts"]);
    expect(r.tests).not.toContain("test/unrelated.test.ts");
  });

  test("a changed test file selects itself", () => {
    const root = chainProject();
    const r = affectedTests(root, ["test/unrelated.test.ts"]);
    expect(r.tests).toContain("test/unrelated.test.ts");
  });

  test("a runtime read of the changed file selects the test", () => {
    // #484: an import and a `readFileSync(join(import.meta.dir, ...))` are
    // one question in two syntaxes. A graph that knows only imports reads
    // exactly like a graph that is satisfied.
    const root = dir();
    put(root, "gates/subject.ts", "export const subject = 1;\n");
    put(
      root,
      "test/reads.test.ts",
      'import { readFileSync } from "fs";\nimport { join } from "path";\n' +
        'const src = readFileSync(join(import.meta.dir, "..", "gates", "subject.ts"), "utf-8");\n' +
        'export const n = src.length;\n',
    );
    const r = affectedTests(root, ["gates/subject.ts"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toContain("test/reads.test.ts");
  });

  test("a module-relative read behind ONE const of indirection is still an edge", () => {
    // #484's shape, found by dogfooding this branch against itself. The
    // graph saw `join(import.meta.dir, ...)` and nothing else, so a single
    // const hid the read:
    //
    //   const REPO_ROOT = join(import.meta.dir, "..");
    //   readFileSync(join(REPO_ROOT, "workflows", "ship.js"), "utf-8")
    //
    // Two real harnesses in this repository reach ship.js exactly that way
    // and both were silently unselected by a change to it. Resolving the
    // const means evaluating the module, so the quoted basename in code is
    // the edge instead — broader than the read, which is the safe side.
    const root = chainProject();
    put(root, "workflows/subject.js", "// not importable\n");
    put(
      root,
      "test/indirect-read.test.ts",
      'import { readFileSync } from "fs";\nimport { join } from "path";\n' +
        'const REPO_ROOT = join(import.meta.dir, "..");\n' +
        'export const n = readFileSync(join(REPO_ROOT, "workflows", "subject.js"), "utf-8").length;\n',
    );

    const r = affectedTests(root, ["workflows/subject.js"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toContain("test/indirect-read.test.ts");
  });

  test("a resolvable read keeps its precision: a same-named file elsewhere is not an edge", () => {
    // The input only `runtimeReads` can reach, and the reason this module
    // has two deciders rather than one. Measured before this case existed:
    // deleting the `runtimeReads` call was 0 red and moved the real
    // selection by 0 files, because a resolvable read always quotes its own
    // basename — so the broad rule was silently answering for both. Every
    // fixture here had a unique basename, which is the one precondition
    // that makes the difference invisible (#492).
    const root = chainProject();
    put(root, "gates/a/config.ts", "export const a = 1;\n");
    put(root, "gates/b/config.ts", "export const b = 1;\n");
    put(
      root,
      "test/precise.test.ts",
      'import { readFileSync } from "fs";\nimport { join } from "path";\n' +
        'export const n = readFileSync(join(import.meta.dir, "..", "gates", "a", "config.ts"), "utf-8").length;\n',
    );

    const toA = affectedTests(root, ["gates/a/config.ts"]);
    expect(toA.tests, "the file it actually reads").toContain("test/precise.test.ts");

    const toB = affectedTests(root, ["gates/b/config.ts"]);
    expect(
      toB.tests,
      "a file that has shown it can name this basename precisely is not selected by a namesake",
    ).not.toContain("test/precise.test.ts");
  });

  test("a basename named only in a COMMENT is not an edge", () => {
    // The over-selection this buys has to stop somewhere, and the comment
    // strip is where. Without this the rule would select every file that
    // merely discusses the changed one, which on this repository is most
    // of them.
    const root = chainProject();
    put(root, "lib/subject.ts", "export const subject = 1;\n");
    put(
      root,
      "test/mentions.test.ts",
      '// This one is about "subject.ts" but never reads it.\n' +
        'import { test } from "bun:test";\ntest("unrelated", () => {});\n',
    );

    const r = affectedTests(root, ["lib/subject.ts"]);
    expect(r.tests).not.toContain("test/mentions.test.ts");
  });

  test("a sweep over a directory is always selected, and says so", () => {
    // A test that walks a tree is affected by any change under it, and the
    // graph cannot express that. Excluding it would be the silent half of
    // this feature, so it is included unconditionally AND named.
    const root = chainProject();
    put(
      root,
      "test/sweep.test.ts",
      'import { readdirSync } from "fs";\nexport const all = readdirSync("test");\n',
    );
    const r = affectedTests(root, ["lib/deep.ts"]);
    expect(r.tests).toContain("test/sweep.test.ts");
    expect(r.sweeps, "a sweep included silently is indistinguishable from one the graph selected")
      .toContain("test/sweep.test.ts");
  });
});

describe("#676: what the graph cannot see is UNMEASURED, and the caller runs everything", () => {
  test("a non-module change nothing in the tree names refuses, and names the file", () => {
    // Nothing imports a template, a rule file or a YAML, so the only thing
    // that can reach one is a file that writes its path down. When none
    // does, the reader — if there is one — is building the path at runtime
    // and the graph cannot see it, which is a refusal and not a clean zero.
    const root = chainProject();
    const r = affectedTests(root, ["lib/deep.ts", "templates/brief.md"]);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join("\n")).toContain("templates/brief.md");
  });

  test("a non-module change IS measured when a test names its path", () => {
    // The measurement that forced this: across eight real commits of this
    // repository, seven carried at least one non-module file, and the
    // blanket refusal above made the whole feature inert on them. A rule
    // file a test reads by name is reachable — and the test that reads it
    // is what has to run.
    const root = chainProject();
    put(root, ".claude/rules/some-rule.md", "# a rule\n");
    put(
      root,
      "test/rule.test.ts",
      'import { readFileSync } from "fs";\n' +
        'export const n = readFileSync(".claude/rules/some-rule.md", "utf-8").length;\n',
    );

    const r = affectedTests(root, [".claude/rules/some-rule.md"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toEqual(["test/rule.test.ts"]);
  });

  test("a test that only CITES a rule file in a comment is not selected by it", () => {
    // The measurement that forced the comment strip, and the case without
    // which nothing witnesses it: matching raw source,
    // `.claude/rules/checks-must-be-able-to-fail.md` selected 322 of 388
    // files here, because this repository cites that file in docstrings
    // everywhere. A citation is not a read — the same distinction
    // `.claude/rules/claiming-sc-coverage.md` draws for SC ids, in the
    // position where getting it wrong costs the whole saving.
    const root = chainProject();
    put(root, ".claude/rules/cited.md", "# a much-cited rule\n");
    put(
      root,
      "test/reader.test.ts",
      'import { readFileSync } from "fs";\n' +
        'export const n = readFileSync(".claude/rules/cited.md", "utf-8").length;\n',
    );
    put(
      root,
      "test/citer.test.ts",
      "// The direction of error here is argued in .claude/rules/cited.md,\n" +
        "/* and again in .claude/rules/cited.md for good measure. */\n" +
        'import { test } from "bun:test";\ntest("unrelated", () => {});\n',
    );

    const r = affectedTests(root, [".claude/rules/cited.md"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toContain("test/reader.test.ts");
    expect(r.tests, "a citation in a comment is not a read, and selecting on it costs the saving")
      .not.toContain("test/citer.test.ts");
  });

  test("a non-module change reaches a test THROUGH the helper that names it", () => {
    // The textual edge is an edge like any other, so it composes with the
    // import graph rather than sitting beside it. The test never names the
    // rule file, which is what the filename-grep method cannot do.
    const root = chainProject();
    put(root, ".claude/rules/other.md", "# another rule\n");
    put(
      root,
      "lib/rule-reader.ts",
      'import { readFileSync } from "fs";\n' +
        'export const read = () => readFileSync(".claude/rules/other.md", "utf-8");\n',
    );
    put(
      root,
      "test/indirect.test.ts",
      'import { read } from "../lib/rule-reader";\nimport { test, expect } from "bun:test";\n' +
        'test("reads", () => { expect(read()).toBeDefined(); });\n',
    );
    const source = readFileSync(join(root, "test/indirect.test.ts"), "utf-8");
    expect(source, "the fixture must not name the rule file, or grep would also find it")
      .not.toContain("other.md");

    const r = affectedTests(root, [".claude/rules/other.md"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toContain("test/indirect.test.ts");
  });

  test("an empty changed set is UNMEASURED, not an empty selection", () => {
    const root = chainProject();
    const r = affectedTests(root, []);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.length).toBeGreaterThan(0);
  });

  test("a changed file outside the walked tree is UNMEASURED, not unaffected", () => {
    // The finding that nearly shipped. `workflows/ship.js` passes the
    // extension check, so it was never refused — and `workflows` was not
    // walked, so nothing could have an edge to it, so every test came back
    // unaffected and the reading said MEASURED. Silent under-selection on
    // the most-changed file in the repository.
    //
    // `workflows` is in SCAN_DIRS now, so this case uses a directory that
    // is deliberately not walked, which is what keeps it witnessing after
    // the list changes.
    const root = chainProject();
    put(root, "vendor/thing.ts", "export const thing = 1;\n");

    const r = affectedTests(root, ["vendor/thing.ts"]);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join("\n")).toContain("vendor/thing.ts");
  });

  test("a change to workflows/ is now in the graph rather than silently empty", () => {
    const root = chainProject();
    put(root, "workflows/ship.js", "// a workflow script, which cannot be imported (#69)\n");
    put(
      root,
      "test/reads-workflow.test.ts",
      'import { readFileSync } from "fs";\nimport { join } from "path";\n' +
        'export const n = readFileSync(join(import.meta.dir, "..", "workflows", "ship.js"), "utf-8").length;\n',
    );
    const r = affectedTests(root, ["workflows/ship.js"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toContain("test/reads-workflow.test.ts");
  });

  test("a tree with no test files is UNMEASURED, not a clean zero", () => {
    // #492's one-byte lesson: a walk that reached nothing reports the same
    // result as a walk that found nothing wrong.
    const root = dir();
    put(root, "lib/only.ts", "export const only = 1;\n");
    const r = affectedTests(root, ["lib/only.ts"]);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join("\n")).toMatch(/no test files/i);
  });

  test("an UNMEASURED reading carries no selection a caller could mistake for one", () => {
    // The conflation this issue exists to prevent: "nothing is affected" and
    // "I could not work out what is affected" must not render the same.
    //
    // The fixture carries a SWEEP deliberately. Without one, a mutant that
    // computed the selection and returned it under UNMEASURED anyway would
    // still produce `[]` here — nothing reaches an empty target set — and
    // this case would go green over the exact conflation it exists to
    // catch. The sweep is the one thing selected unconditionally, so it is
    // the only input on which "refused" and "computed, then refused" differ.
    const root = chainProject();
    put(root, "test/sweep.test.ts", 'import { readdirSync } from "fs";\nexport const all = readdirSync("test");\n');

    const unmeasured = affectedTests(root, []);
    const measuredButEmpty = affectedTests(root, ["lib/isolated.ts"]);

    expect(unmeasured.reading).toBe("UNMEASURED");
    expect(unmeasured.tests, "an UNMEASURED reading must not carry the sweep it would have selected")
      .toEqual([]);
    expect(unmeasured.sweeps).toEqual([]);

    expect(measuredButEmpty.reading).toBe("MEASURED");
    expect(measuredButEmpty.tests, "the sweep is still selected when the reading is real")
      .toEqual(["test/sweep.test.ts"]);

    expect(
      unmeasured.reading === measuredButEmpty.reading,
      "an unmeasured reading and a genuinely empty one are the same object",
    ).toBe(false);
  });
});

describe("#676: the walk terminates on shapes a real repository has", () => {
  test("an import cycle does not hide a test that reaches the change through it", () => {
    // The first draft walked FORWARD from each test with a memo, which is
    // unsound here in a way that is hard to see: a `false` computed while a
    // cycle edge was cut gets cached and a later query reads it. Walking
    // dependents outward removes the interaction rather than guarding it,
    // so the thing to assert is that a cycle neither hangs nor drops a test.
    const root = dir();
    put(root, "lib/a.ts", 'import { b } from "./b";\nexport const a = () => b;\n');
    put(root, "lib/b.ts", 'import { a } from "./a";\nexport const b = 1;\nexport const useA = a;\n');
    put(
      root,
      "test/cycle.test.ts",
      'import { a } from "../lib/a";\nimport { test, expect } from "bun:test";\n' +
        'test("a", () => { expect(a).toBeDefined(); });\n',
    );

    const viaA = affectedTests(root, ["lib/a.ts"]);
    expect(viaA.reading).toBe("MEASURED");
    expect(viaA.tests).toContain("test/cycle.test.ts");

    // The far side of the cycle — the test never names `b`, and reaching it
    // means traversing the edge that closes the loop.
    const source = readFileSync(join(root, "test/cycle.test.ts"), "utf-8");
    expect(source, "the fixture must not name the far side, or grep would also find it")
      .not.toContain('"../lib/b"');
    const viaB = affectedTests(root, ["lib/b.ts"]);
    expect(viaB.tests).toContain("test/cycle.test.ts");
  });

  test("a symlink loop terminates, and a link out of the tree is declined", () => {
    // `readdirSync(withFileTypes)` reports a symlink as not-a-directory, so
    // a monorepo whose packages are linked into place is invisible without
    // a statSync (#500) — and following them is what makes a loop possible.
    const root = dir();
    put(root, "lib/real.ts", "export const real = 1;\n");
    put(
      root,
      "test/link.test.ts",
      'import { real } from "../lib/real";\nimport { test, expect } from "bun:test";\n' +
        'test("real", () => { expect(real).toBe(1); });\n',
    );
    symlinkSync(join(root, "lib"), join(root, "lib/loop"));

    const outside = dir();
    put(outside, "secret.ts", "export const secret = 1;\n");
    symlinkSync(outside, join(root, "lib/escape"));

    const r = affectedTests(root, ["lib/real.ts"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toEqual(["test/link.test.ts"]);
    // Nothing from outside the root is in the graph, so nothing outside it
    // can be selected or reported as seen.
    expect(r.testFilesSeen).toBe(1);
  });
});

describe("#676: the reading reports its own coverage", () => {
  test("selected of seen is stated, so 1 of 3 and 3 of 3 are distinguishable", () => {
    // A scan that reports a verdict should report its own coverage —
    // `.claude/rules/checks-must-be-able-to-fail.md`. Without this, a
    // selection of one test and a selection of every test print the same.
    const root = chainProject();
    const r = affectedTests(root, ["lib/deep.ts"]);
    expect(r.testFilesSeen).toBe(2);
    expect(r.selected).toBe(r.tests.length);
    expect(r.selected).toBeLessThan(r.testFilesSeen);
  });
});

describe("#2576: a reader that builds the path from a directory literal and a template basename", () => {
  // On #2575 a change to .claude/agents/discovery.md left test/test-brief-roles.test.ts
  // out of the selection, and CI went red on exactly that suite. It reads
  // join(ROOT, ".claude/agents", `${role}.md`): the directory is a literal and
  // the basename a template. Neither the full-path rule nor the basename rule
  // sees that, and the UNMEASURED refusal stays quiet because another test
  // names the file outright, so the reading was MEASURED and incomplete.
  const TEMPLATE_BASENAME = "`" + "$" + "{name}.md" + "`";

  function briefProject(): string {
    const root = chainProject();
    put(root, "templates/briefs/alpha.md", "# alpha\n");
    put(root, "other/briefs/alpha.md", "# a same-named file in another directory\n");
    // Names the file outright, so the change is MEASURED before any fix.
    put(
      root,
      "test/named.test.ts",
      'import { readFileSync } from "fs";\nexport const n = readFileSync("templates/briefs/alpha.md", "utf-8").length;\n',
    );
    put(
      root,
      "test/computed.test.ts",
      'import { readFileSync } from "fs";\nimport { join } from "path";\n' +
        'const ROOT = join(import.meta.dir, "..");\n' +
        `export const read = (name: string) => readFileSync(join(ROOT, "templates/briefs", ${TEMPLATE_BASENAME}), "utf-8");\n`,
    );
    put(
      root,
      "test/segments.test.ts",
      'import { readFileSync } from "fs";\nimport { join } from "path";\n' +
        'const ROOT = join(import.meta.dir, "..");\n' +
        `export const read = (name: string) => readFileSync(join(ROOT, "templates", "briefs", ${TEMPLATE_BASENAME}), "utf-8");\n`,
    );
    return root;
  }

  test("DT-1: the directory-plus-template reader is selected, written as one literal or as segments", () => {
    const r = affectedTests(briefProject(), ["templates/briefs/alpha.md"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toContain("test/named.test.ts");
    expect(r.tests, "the reader that builds the basename from a template was left out (#2576)").toContain("test/computed.test.ts");
    expect(r.tests, "the same read with the directory split into segments was left out").toContain("test/segments.test.ts");
  });

  test("DT-2: a same-named file in another directory does not select it", () => {
    // MEASURED first (review of #2578): with nothing naming other/briefs/alpha.md
    // the reading is UNMEASURED, tests is [] whatever the rule does, and the
    // case could not fail. A file that names it outright makes the reading
    // measured, so the template readers' absence is the rule's decision.
    const root = briefProject();
    put(
      root,
      "test/named-other.test.ts",
      'import { readFileSync } from "fs";\nexport const n = readFileSync("other/briefs/alpha.md", "utf-8").length;\n',
    );
    const r = affectedTests(root, ["other/briefs/alpha.md"]);
    expect(r.reading, "the case is not measuring the rule unless the reading is measured").toBe("MEASURED");
    expect(r.tests).toContain("test/named-other.test.ts");
    expect(r.tests, "a reader of templates/briefs was selected by a change under other/briefs").not.toContain("test/computed.test.ts");
    expect(r.tests).not.toContain("test/segments.test.ts");
  });

  test("DT-3: on this tree, a change to the discovery brief selects the suite that scores it", () => {
    const r = affectedTests(join(import.meta.dir, ".."), [".claude/agents/discovery.md"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toContain("test/test-brief-roles.test.ts");
  });
});

describe("#2576: the directory-template rule only widens a measured selection", () => {
  const TEMPLATE_BASENAME = "`" + "$" + "{name}.md" + "`";

  test("DT-4: a file nothing names outright stays UNMEASURED, even with a directory-template reader", () => {
    // A first draft added these edges inline, so they counted as "something
    // names this file" and switched the refusal off: a research doc went from
    // UNMEASURED to a MEASURED selection built on the heuristic.
    const root = chainProject();
    put(root, "templates/briefs/alpha.md", "# alpha\n");
    put(
      root,
      "test/computed.test.ts",
      'import { readFileSync } from "fs";\nimport { join } from "path";\n' +
        'const ROOT = join(import.meta.dir, "..");\n' +
        `export const read = (name: string) => readFileSync(join(ROOT, "templates/briefs", ${TEMPLATE_BASENAME}), "utf-8");\n`,
    );
    const r = affectedTests(root, ["templates/briefs/alpha.md"]);
    expect(r.reading, "the heuristic edge made an unnamed file read as measured").toBe("UNMEASURED");
  });

  test("DT-5: the directory literal and an unrelated template in different expressions are not an edge", () => {
    const root = chainProject();
    put(root, "templates/briefs/alpha.md", "# alpha\n");
    put(root, "test/named.test.ts", 'import { readFileSync } from "fs";\nexport const n = readFileSync("templates/briefs/alpha.md", "utf-8").length;\n');
    put(
      root,
      "test/apart.test.ts",
      'export const where = "templates/briefs";\n' +
        `export const label = (name: string) => ${TEMPLATE_BASENAME};\n`,
    );
    const r = affectedTests(root, ["templates/briefs/alpha.md"]);
    expect(r.reading).toBe("MEASURED");
    expect(r.tests).toContain("test/named.test.ts");
    expect(r.tests, "a file that mentions the directory and builds some other .md name is not a reader").not.toContain("test/apart.test.ts");
  });
});

describe("#2576: the template form matches the directory whole (review of #2578)", () => {
  const TB = (prefix: string) => "`" + prefix + "$" + "{name}.md" + "`";
  function project(readerTemplate: string): string {
    const root = chainProject();
    put(root, "templates/briefs/alpha.md", "# alpha\n");
    put(root, "test/named.test.ts", 'import { readFileSync } from "fs";\nexport const n = readFileSync("templates/briefs/alpha.md", "utf-8").length;\n');
    put(root, "test/reader.test.ts", `import { readFileSync } from "fs";\nexport const read = (name: string, ROOT: string) => readFileSync(${readerTemplate}, "utf-8");\n`);
    return root;
  }

  test("DT-6: a longer path ending in the directory, or a subdirectory of it, is not a reader", () => {
    for (const t of [TB("vendor/templates/briefs/"), TB("templates/briefs/sub/")]) {
      const r = affectedTests(project(t), ["templates/briefs/alpha.md"]);
      expect(r.reading).toBe("MEASURED");
      expect(r.tests).toContain("test/named.test.ts");
      expect(r.tests, `${t} is not a read of templates/briefs/*`).not.toContain("test/reader.test.ts");
    }
  });

  test("DT-7: the root interpolated in front of the directory is still a reader", () => {
    const r = affectedTests(project("`" + "$" + "{ROOT}/templates/briefs/" + "$" + "{name}.md`"), ["templates/briefs/alpha.md"]);
    expect(r.tests).toContain("test/reader.test.ts");
  });
});

// #4453 (Claim 6): every test in this tree that lists the tracked files spawns with an argument array, a spelling
// the command-string pattern never matched, so none was a sweep and agent-test could not route one.
describe("#4453: a spawn whose argument array enumerates the tree is a sweep", () => {
  const SPAWNS: Array<[string, string]> = [
    ["test/ship-pipeline-retired.test.ts", 'const r = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT });\n'],
    ["test/prose-self-distance.test.ts", 'const r = spawnSync(["git", "ls-files", "-z", "*.md"], { cwd: ROOT });\n'],
    ["test/probe-forge-behaviour.test.ts", 'const r = spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT });\n'],
    ["test/review-negative-control.test.ts", 'const r = spawnSync(["git", "ls-files"], { cwd: ROOT });\n'],
    ["test/by-grep.test.ts", 'const r = Bun.spawnSync(["git", "-C", ROOT, "grep", "-l", "x"]);\n'],
    ["test/by-find.test.ts", 'const r = Bun.spawnSync(["find", ".", "-name", "*.md"]);\n'],
    ["test/by-ls.test.ts", 'const r = Bun.spawnSync(["ls", "lib"]);\n'],
    // the node form: `git` is its own argument. The command-string pattern has no `git grep` to find in it.
    ["test/by-node-grep.test.ts", 'const r = spawnSync("git", ["grep", "-nF", "--", "v"], { cwd: ROOT });\n'],
    ["test/by-node-ls-files.test.ts", 'const r = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT });\n'],
    // a local helper that spawns git: the verb is the helper's argument, not a spawn's array
    ["test/by-helper-root.test.ts", 'const listed = git(root, ["ls-files", "-z"]);\n'],
    ["test/by-helper-array.test.ts", 'const listed = gitOut(["grep", "-l", "x"], top);\n'],
  ];

  function project(): string {
    const root = chainProject();
    for (const [rel, body] of SPAWNS) put(root, rel, `import { spawnSync } from "bun";\n${body}`);
    put(root, "test/rev-parse.test.ts", 'const r = Bun.spawnSync(["git", "rev-parse", "HEAD"]);\n');
    return root;
  }

  test("each array-form enumeration is a sweep, and a spawn that enumerates nothing is not", () => {
    const r = affectedTests(project(), ["lib/deep.ts"]);
    for (const [rel] of SPAWNS) expect(r.sweeps, rel).toContain(rel);
    expect(r.sweeps, "git rev-parse lists no files").not.toContain("test/rev-parse.test.ts");
  });

  test("the forms the command-string pattern cannot read are what the array entry adds (reverting it turns this red)", () => {
    // `git -C <dir> grep` and the node `spawnSync("git", ["grep"])` hold no `git grep` or `grep -r` text and no `ls`/`find` word.
    const root = project();
    for (const rel of ["test/by-grep.test.ts", "test/by-node-grep.test.ts"]) {
      expect(affectedTests(root, ["lib/deep.ts"]).sweeps, rel).toContain(rel);
      expect(SWEEP_PATTERNS.filter(([name]) => name !== "shell-enumeration-array").some(([, re]) => re.test(readFileSync(join(root, rel), "utf-8"))), `${rel} is invisible to every earlier pattern`).toBe(false);
    }
  });

  test("an unclosed array of twenty thousand `git` openers is read in bounded time", () => {
    const code = 'spawnSync(["git",'.repeat(20_000);
    const t0 = performance.now();
    const mine = SWEEP_PATTERNS.find(([name]) => name === "shell-enumeration-array")![1]; // the older `[^)]*?` entry is quadratic here and is not this change's
    expect(mine.test(code)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  test("sweepTests reads the same set with no change list at all", () => {
    const root = project();
    expect(sweepTests(root)).toEqual(SPAWNS.map(([rel]) => rel).sort());
    expect(sweepTests(root)).toEqual(affectedTests(root, ["lib/deep.ts"]).sweeps);
  });

  test("the four tests the issue names are sweeps in this repository", () => {
    const real = sweepTests(join(import.meta.dir, ".."));
    for (const f of ["ship-pipeline-retired", "prose-self-distance", "probe-forge-behaviour", "review-negative-control"]) {
      expect(real, f).toContain(`test/${f}.test.ts`);
    }
  });
});

// #4468: a census that lists its files through the shared lister, `sourceFiles`, has no readdir in its own
// text, so none of the older entries read it and agent-test never routed it. This describe spells neither the
// lister's module path nor a re-prefixed test path: the SC-2733 census in source-census.test.ts reads a file that
// names the module as a caller of it, and would then scan this file's other describes.
describe("#4468: a test that lists its files through sourceFiles is a sweep", () => {
  function project(): string {
    const root = chainProject();
    put(root, "test/lists.test.ts", 'import { sourceFiles } from "./lister";\nconst files = sourceFiles(ROOT, ["lib"]);\n');
    put(root, "test/import-only.test.ts", 'import { sourceFiles } from "./lister";\nexport const lister = sourceFiles;\n');
    put(root, "test/path-only.test.ts", 'import { join } from "path";\nconst p = join(ROOT, "lib", "a.ts");\n');
    return root;
  }

  test("a fixture that calls sourceFiles is a sweep; one that only builds a path, or names it without calling it, is not", () => {
    const root = project();
    expect(sweepTests(root)).toContain("test/lists.test.ts");
    for (const rel of ["test/path-only.test.ts", "test/import-only.test.ts"]) expect(sweepTests(root), rel).not.toContain(rel);
    const r = affectedTests(root, ["lib/deep.ts"]);
    expect(r.sweeps).toContain("test/lists.test.ts");
    for (const rel of ["test/path-only.test.ts", "test/import-only.test.ts"]) expect(r.sweeps, rel).not.toContain(rel);
  });

  test("the six censuses that call sourceFiles are sweeps in this repository", () => {
    const real = sweepTests(join(import.meta.dir, ".."));
    for (const f of ["markdown-fence", "graphql-cursor", "milestone-title", "selection-path-safety", "code-map-scan-reading", "source-census"]) {
      expect(real, f).toContain(["test", `${f}.test.ts`].join("/"));
    }
  });
});

// #4537: a local run routes only the sweeps that list the tracked tree or the checkout root; one that lists a
// temp folder, a fixture or one sub-folder is left to CI. The two lists split `sweepTests` exactly.
describe("#4537: treeListingTests splits the sweeps into routed and left to CI", () => {
  function project(): string {
    const root = chainProject();
    put(root, "test/git-array.test.ts", 'const r = Bun.spawnSync(["git", "ls-files", "-z"]);\n');
    put(root, "test/census.test.ts", 'import { sourceFiles } from "./lister";\nconst files = sourceFiles(ROOT, ["lib"]);\n');
    put(root, "test/root-dir.test.ts", 'import { readdirSync } from "fs";\nconst ROOT = join(import.meta.dir, "..");\nconst top = readdirSync(ROOT);\n');
    put(root, "test/cwd-dir.test.ts", 'const here = process.cwd();\nconst top = await readdir(here, { recursive: true });\n');
    put(root, "test/temp-dir.test.ts", 'const d = mkdtempSync(join(tmpdir(), "x-"));\nconst names = readdirSync(d);\n');
    put(root, "test/sub-dir.test.ts", 'const ROOT = join(import.meta.dir, "..");\nconst names = readdirSync(join(ROOT, "specs"));\n');
    put(root, "test/glob.test.ts", 'const g = new Bun.Glob("**/*.ts");\n');
    put(root, "test/module-join.test.ts", 'const p = join(import.meta.dir, "..", name);\n');
    return root;
  }

  test("a git array spawn, a sourceFiles call and a readdir of a root-bound name are routed; the rest are left to CI", () => {
    const { routed, leftToCi } = treeListingTests(project());
    for (const f of ["git-array", "census", "root-dir", "cwd-dir"]) expect(routed, f).toContain(`test/${f}.test.ts`);
    for (const f of ["temp-dir", "sub-dir", "glob", "module-join"]) {
      expect(leftToCi, f).toContain(`test/${f}.test.ts`);
      expect(routed, f).not.toContain(`test/${f}.test.ts`);
    }
  });

  test("routed plus leftToCi equals sweepTests exactly, with no file in both", () => {
    const root = project();
    const { routed, leftToCi } = treeListingTests(root);
    expect([...routed, ...leftToCi].sort()).toEqual(sweepTests(root));
    expect(routed.filter(f => leftToCi.includes(f))).toEqual([]);
    expect(routed.length).toBeGreaterThan(0);
    expect(leftToCi.length).toBeGreaterThan(0);
  });

  test("a readdir of a name this file does not bind to a root (a parameter) reads as not the root", () => {
    expect(listsCheckoutRoot("function lst(dir) { return readdirSync(dir); }")).toBe(false);
    expect(listsCheckoutRoot('const top = process.cwd();\nreaddirSync(top);')).toBe(true);
    expect(listsCheckoutRoot('const top = dirname(import.meta.dir);\nopendirSync(top);')).toBe(true);
    expect(listsCheckoutRoot('const top = resolve(import.meta.dir, "..");\nreaddir(top, cb);')).toBe(true);
    expect(listsCheckoutRoot('const top = spawnSync(["git", "rev-parse", "--show-toplevel"]).stdout.toString().trim();\nreaddirSync(top);')).toBe(true);
  });

  test("a root written in place is the root; a sub-folder of it, or a name bound on another line, is not", () => {
    for (const call of ["readdirSync(process.cwd())", "readdirSync(dirname(import.meta.dir), { recursive: true })", 'readdirSync(join(import.meta.dir, ".."))', "await readdir( process.cwd() )"]) {
      expect(listsCheckoutRoot(call), call).toBe(true);
    }
    expect(listsCheckoutRoot('const s = join(process.cwd(), "specs");\nreaddirSync(s);')).toBe(false);
    expect(listsCheckoutRoot('readdirSync(join(process.cwd(), "specs"))')).toBe(false);
    expect(listsCheckoutRoot("const s = mkdtempSync(x)\nconst c = process.cwd()\nreaddirSync(s)")).toBe(false);
  });

  test("in this repository the #4453 and #4468 tests are routed, and more are left to CI than are routed", () => {
    const { routed, leftToCi } = treeListingTests(join(import.meta.dir, ".."));
    for (const f of ["ship-pipeline-retired", "prose-self-distance", "probe-forge-behaviour", "review-negative-control", "source-census"]) {
      expect(routed, f).toContain(`test/${f}.test.ts`);
    }
    expect(leftToCi.length).toBeGreaterThan(routed.length);
  });
});

describe("#4585: a git listing that names its folders, or lists a remote, is not a whole-tree listing", () => {
  const GREP = 'const r = Bun.spawnSync(["git", "grep", "-l", "-F", "--", marker, "--", ".github/workflows"]);\n';
  const LSFILES = 'const r = Bun.spawnSync(["git", "ls-files", "-z", "--", "lib", "gates/", "./scripts"]);\n';
  const REMOTE = 'const r = Bun.spawnSync(["git", "ls-remote", "--", bare, "refs/heads/main"]);\n';

  function project(): string {
    const root = chainProject();
    put(root, "test/scoped-grep.test.ts", GREP);
    put(root, "test/scoped-ls.test.ts", LSFILES);
    put(root, "test/remote.test.ts", REMOTE);
    put(root, "test/dot.test.ts", 'Bun.spawnSync(["git", "grep", "-l", "x", "--", "."]);\n');
    put(root, "test/glob-path.test.ts", 'Bun.spawnSync(["git", "ls-files", "--", "*.ts"]);\n');
    put(root, "test/spread.test.ts", 'Bun.spawnSync(["git", "ls-files", "--", ...paths]);\n');
    put(root, "test/no-dashes.test.ts", 'Bun.spawnSync(["git", "ls-files", "-z"]);\n');
    put(root, "test/ls-tree.test.ts", 'Bun.spawnSync(["git", "ls-tree", "-r", "HEAD"]);\n');
    put(root, "test/string-form.test.ts", 'execSync("git grep -l x -- lib");\n');
    put(root, "test/parent.test.ts", 'Bun.spawnSync(["git", "ls-files", "--", "../x"]);\n');
    put(root, "test/mixed.test.ts", `${GREP}Bun.spawnSync(["git", "ls-files", "-z"]);\n`);
    // review of #4585: a grep's lone `--` shields its pattern, so the pattern is not a path; `-C` moves the root
    put(root, "test/lone-dashes.test.ts", 'Bun.spawnSync(["git", "grep", "-n", "--", "readFileSync"]);\n');
    put(root, "test/other-root.test.ts", 'Bun.spawnSync(["git", "-C", sub, "ls-files", "--", "lib"]);\n');
    put(root, "test/pattern-then-path.test.ts", 'Bun.spawnSync(["git", "grep", "-n", "needle", "--", "lib"]);\n');
    return root;
  }

  const WHOLE = ["dot", "glob-path", "spread", "no-dashes", "ls-tree", "string-form", "parent", "mixed", "lone-dashes", "other-root"];

  test("with a state-only diff the folder-naming and ls-remote listers are left to CI; every other lister stays routed", () => {
    const { routed, leftToCi } = treeListingTests(project(), ["project-state.json"]);
    for (const f of ["scoped-grep", "scoped-ls", "remote", "pattern-then-path"]) expect(leftToCi, f).toContain(`test/${f}.test.ts`);
    for (const f of WHOLE) expect(routed, f).toContain(`test/${f}.test.ts`);
  });

  test("a changed path in a named folder routes that lister; `libx/a.ts` is not a path in `lib`", () => {
    const root = project();
    const ci = (changed: string[]) => treeListingTests(root, changed).leftToCi;
    expect(ci([".github/workflows/ci.yml"])).not.toContain("test/scoped-grep.test.ts");
    expect(ci([".github/workflows/ci.yml"])).toContain("test/scoped-ls.test.ts");
    expect(ci(["gates/a.ts"])).not.toContain("test/scoped-ls.test.ts");
    expect(ci(["scripts"])).not.toContain("test/scoped-ls.test.ts");
    expect(ci(["lib/a.ts"])).not.toContain("test/scoped-ls.test.ts");
    expect(ci(["libx/a.ts"])).toContain("test/scoped-ls.test.ts");
    expect(ci(["lib/a.ts", ".github/workflows/ci.yml"])).toContain("test/remote.test.ts");
  });

  test("with no diff given the folder-naming listers are routed, and ls-remote is left to CI", () => {
    const { routed, leftToCi } = treeListingTests(project());
    expect(routed).toContain("test/scoped-grep.test.ts");
    expect(routed).toContain("test/scoped-ls.test.ts");
    expect(leftToCi).toContain("test/remote.test.ts");
  });

  test("routed plus leftToCi equals sweepTests exactly for four different diffs", () => {
    const root = project();
    for (const changed of [undefined, [], ["project-state.json"], ["lib/a.ts", ".github/workflows/x.yml"]]) {
      const { routed, leftToCi } = treeListingTests(root, changed);
      expect([...routed, ...leftToCi].sort(), JSON.stringify(changed)).toEqual(sweepTests(root));
      expect(routed.filter(f => leftToCi.includes(f))).toEqual([]);
    }
  });

  test("in this repository a state-only diff leaves the six to CI and keeps the #4453 and #4468 tests routed", () => {
    const root = join(import.meta.dir, "..");
    const { routed, leftToCi } = treeListingTests(root, ["project-state.json"]);
    for (const f of ["ai-review-ledger-step", "verify-merge-ref", "gate-push-repo-mismatch", "verified-push-ref-mismatch", "ai-review-wif", "ship-skill-folder"]) {
      expect(leftToCi, f).toContain(`test/${f}.test.ts`);
    }
    for (const f of ["ship-pipeline-retired", "prose-self-distance", "probe-forge-behaviour", "review-negative-control", "source-census"]) {
      expect(routed, f).toContain(`test/${f}.test.ts`);
    }
    expect(treeListingTests(root, [".github/workflows/ai-review.yml"]).routed).toContain("test/ai-review-ledger-step.test.ts");
    expect(treeListingTests(root, ["lib/a.ts"]).routed).toContain("test/ai-review-wif.test.ts");
  }, 60_000);
});

describe("#4591: a listing written inside a string, template or regex literal is text, not a call", () => {
  // Each fixture below is TEXT a real test writes into a scratch repository; none of them lists the tree itself.
  const LITERAL_ONLY: Record<string, string> = {
    "lit-array": `const SCAN = 'import { test } from "bun:test"; Bun.spawnSync(["git", "ls-files", "-z"]);';\n`,
    "lit-helper": 'const T = `const out = git(["ls-files", "-z"], top);`;\n',
    "lit-census": 'const S = "export function sourceFiles() { return []; }";\n',
    "lit-readdir": "const R = 'const names = readdirSync(process.cwd());';\n",
    "lit-binding": `write('const root = process.cwd();');\nconst names = readdirSync(root);\n`,
    "lit-regex": "const RE = /sourceFiles(\\w*)|readdirSync(process.cwd())/;\n",
  };
  const CALLS: Record<string, string> = {
    "call-interp": 'const c = `run ${Bun.spawnSync(["git", "ls-files", "-z"])}`;\n',
    "call-beside-text": `const SCAN = 'Bun.spawnSync(["git", "ls-files"]);';\nBun.spawnSync(["git", "ls-files", "-z"]);\n`,
    "call-template-cmd": "execSync(`git ls-files ${dir}`);\n",
    "call-root-readdir": "const names = readdirSync(process.cwd());\n",
  };

  function project(): string {
    const root = chainProject();
    for (const [name, body] of Object.entries({ ...LITERAL_ONLY, ...CALLS })) put(root, `test/${name}.test.ts`, body);
    return root;
  }

  test("six tests whose only listing is a fixture's text are left to CI for no diff, a state-only diff and a lib/ diff", () => {
    const root = project();
    for (const changed of [undefined, [], ["project-state.json"], ["lib/a.ts"]]) {
      const { routed, leftToCi } = treeListingTests(root, changed);
      for (const name of Object.keys(LITERAL_ONLY)) {
        expect(leftToCi, `${name} ${JSON.stringify(changed)}`).toContain(`test/${name}.test.ts`);
        expect(routed, `${name} ${JSON.stringify(changed)}`).not.toContain(`test/${name}.test.ts`);
      }
    }
  });

  test("a call inside a ${…} interpolation, beside fixture text, as a template command, or a real root readdir stays routed", () => {
    const root = project();
    for (const changed of [undefined, ["project-state.json"]]) {
      const { routed } = treeListingTests(root, changed);
      for (const name of Object.keys(CALLS)) expect(routed, `${name} ${JSON.stringify(changed)}`).toContain(`test/${name}.test.ts`);
    }
  });

  test("the six are still sweeps, and routed plus leftToCi equals sweepTests exactly for three diffs", () => {
    const root = project();
    for (const name of Object.keys(LITERAL_ONLY)) expect(sweepTests(root), name).toContain(`test/${name}.test.ts`);
    for (const changed of [undefined, ["project-state.json"], ["lib/a.ts"]]) {
      const { routed, leftToCi } = treeListingTests(root, changed);
      expect([...routed, ...leftToCi].sort(), JSON.stringify(changed)).toEqual(sweepTests(root));
      expect(routed.filter(f => leftToCi.includes(f))).toEqual([]);
    }
  });

  test("a real call whose text a skipped literal match spans is still read (review of #4591)", () => {
    const root = chainProject();
    put(root, "test/span-shell.test.ts", `const usage = "spawnSync(";\nexecSync("git ls-files");\n`);
    put(root, "test/span-array.test.ts", `const T = 'spawnSync(["git", ';\nconst r = spawnSync(["git", "ls-files"]);\n`);
    for (const changed of [undefined, ["project-state.json"]]) {
      const { routed } = treeListingTests(root, changed);
      expect(routed, JSON.stringify(changed)).toContain("test/span-shell.test.ts");
      expect(routed, JSON.stringify(changed)).toContain("test/span-array.test.ts");
    }
  });

  test("listsCheckoutRoot reads false for a readdir and a root binding inside a literal, and true for the same calls as code", () => {
    expect(listsCheckoutRoot("const s = 'readdirSync(process.cwd())';")).toBe(false);
    expect(listsCheckoutRoot("const s = `readdir(process.cwd())`;")).toBe(false);
    expect(listsCheckoutRoot("write('const root = process.cwd();');\nreaddirSync(root);")).toBe(false);
    expect(listsCheckoutRoot("const re = /readdirSync(process.cwd())/;")).toBe(false);
    expect(listsCheckoutRoot("readdirSync(process.cwd());")).toBe(true);
    expect(listsCheckoutRoot("const root = process.cwd();\nreaddirSync(root);")).toBe(true);
    expect(listsCheckoutRoot("const s = `${readdirSync(process.cwd())}`;")).toBe(true);
  });

  test("every tree-listing pattern starts on a word character, which insideLiteral relies on", () => {
    for (const [name, re] of TREE_LISTING_PATTERNS) expect(re.source, name).toMatch(/^\\b/);
  });

  test("in this repository a state-only diff leaves the three fixture-text tests to CI and keeps the #4453 and #4468 tests routed", () => {
    const root = join(import.meta.dir, "..");
    const { routed, leftToCi } = treeListingTests(root, ["project-state.json"]);
    for (const f of ["agent-test", "route-scan", "affected-tests"]) {
      expect(leftToCi, f).toContain(`test/${f}.test.ts`);
      expect(routed, f).not.toContain(`test/${f}.test.ts`);
    }
    for (const f of ["ship-pipeline-retired", "prose-self-distance", "probe-forge-behaviour", "review-negative-control", "source-census"]) {
      expect(routed, f).toContain(`test/${f}.test.ts`);
    }
  }, 60_000);
});
