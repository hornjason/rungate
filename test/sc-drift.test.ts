import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  containsClauses,
  containsSubject,
  absentPaths,
  detectDrift,
  driftLine,
  extractFilePaths,
  extractGlobs,
  extractKeywords,
  globClauses,
  keywordsFor,
  staleLine,
  unmeasuredLine,
  unreadClauses,
} from "../scripts/detect-sc-drift";

const ROOT = join(import.meta.dir, "..");
/** Created in `beforeAll`, not at module scope — see #437. */
let TEMP_DIR = "";
let TEMP_SPECS = "";

beforeAll(() => {
  TEMP_DIR = mkdtempSync(join(ROOT, ".tmp-sc-drift-test-"));
  TEMP_SPECS = join(TEMP_DIR, "specs");
  mkdirSync(TEMP_SPECS, { recursive: true });
});

afterAll(() => {
  if (TEMP_DIR && existsSync(TEMP_DIR)) {
    rmSync(TEMP_DIR, { recursive: true });
  }
});

describe("SC drift detection", () => {
  test("detects drift when SC references nonexistent file", () => {
    // Create a spec with SC referencing a fake file
    const specContent = `---
doc-type: spec
---

# Test Spec

## Success Criteria

- [ ] SC-9410: lib/nonexistent-file.ts exists
- [ ] SC-9411: scripts/also-fake.ts contains [someKeyword]
`;
    writeFileSync(join(TEMP_SPECS, "test-drift.md"), specContent);

    const result = detectDrift(TEMP_SPECS, TEMP_DIR);

    // Should find 2 drifted SCs (both reference nonexistent files)
    expect(result.checked).toBe(2);
    expect(result.drifted.size).toBe(1);
    expect(result.drifted.has("test-drift.md")).toBe(true);

    const driftedSCs = result.drifted.get("test-drift.md")!;
    expect(driftedSCs.length).toBeGreaterThanOrEqual(2);
    expect(driftedSCs.some(d => d.scId === "SC-9410")).toBe(true);
    expect(driftedSCs.some(d => d.scId === "SC-9411")).toBe(true);
  });

  test("passes when SC references existing file", () => {
    // Create actual files
    mkdirSync(join(TEMP_DIR, "lib"), { recursive: true });
    writeFileSync(join(TEMP_DIR, "lib", "real-file.ts"), "export const foo = 42;");

    // Create spec referencing real file
    const specContent = `---
doc-type: spec
---

# Test Spec

## Success Criteria

- [ ] SC-100: lib/real-file.ts exists
`;
    writeFileSync(join(TEMP_SPECS, "test-valid.md"), specContent);

    const result = detectDrift(TEMP_SPECS, TEMP_DIR);

    // Should not find any drift for this SC
    expect(result.checked).toBeGreaterThanOrEqual(1);
    const validDrifted = result.drifted.get("test-valid.md");
    expect(validDrifted).toBeUndefined();
  });

  test("detects stale keyword when file exists but keyword missing", () => {
    // Create file without the expected keyword
    mkdirSync(join(TEMP_DIR, "scripts"), { recursive: true });
    writeFileSync(join(TEMP_DIR, "scripts", "test-script.ts"), "// No special keyword here\nconst x = 1;");

    // Create spec expecting keyword
    const specContent = `---
doc-type: spec
---

# Test Spec

## Success Criteria

- [ ] SC-200: scripts/test-script.ts contains [specialKeyword]
`;
    writeFileSync(join(TEMP_SPECS, "test-stale.md"), specContent);

    const result = detectDrift(TEMP_SPECS, TEMP_DIR);

    // Should find stale SC
    expect(result.stale.size).toBe(1);
    expect(result.stale.has("test-stale.md")).toBe(true);

    const staleSCs = result.stale.get("test-stale.md")!;
    expect(staleSCs.length).toBe(1);
    expect(staleSCs[0].scId).toBe("SC-200");
    expect(staleSCs[0].keyword).toBe("specialKeyword");
  });

  test("passes when file contains expected keyword", () => {
    // Create file with keyword
    mkdirSync(join(TEMP_DIR, "gates"), { recursive: true });
    writeFileSync(join(TEMP_DIR, "gates", "test-gate.ts"), "// Contains expectedKeyword\nconst y = 2;");

    // Create spec expecting keyword
    const specContent = `---
doc-type: spec
---

# Test Spec

## Success Criteria

- [ ] SC-300: gates/test-gate.ts contains [expectedKeyword]
`;
    writeFileSync(join(TEMP_SPECS, "test-keyword-present.md"), specContent);

    const result = detectDrift(TEMP_SPECS, TEMP_DIR);

    // Should not find stale for this SC
    const stale = result.stale.get("test-keyword-present.md");
    expect(stale).toBeUndefined();
  });

  test("handles specs with no file references", () => {
    const specContent = `---
doc-type: spec
---

# Test Spec

## Success Criteria

- [ ] SC-400: Something without file paths
- [ ] SC-401: Another behavioral criterion
`;
    writeFileSync(join(TEMP_SPECS, "test-no-refs.md"), specContent);

    const result = detectDrift(TEMP_SPECS, TEMP_DIR);

    // Should check these SCs but find no drift/stale
    expect(result.checked).toBeGreaterThanOrEqual(2);
    const drift = result.drifted.get("test-no-refs.md");
    const stale = result.stale.get("test-no-refs.md");
    expect(drift).toBeUndefined();
    expect(stale).toBeUndefined();
  });
});

/**
 * `contains [a, b]` is two requirements (#141)
 *
 * `extractKeywords` returned the bracket contents as one string, so a
 * multi-keyword SC was searched for the literal text `"resolveSyncPaths,
 * harnessRoot"` — comma and space included — which no source file contains.
 * Every multi-keyword SC was therefore reported stale regardless of the file,
 * and `sync-sc-status.ts` refuses to flip a stale SC. A criterion the
 * conformity engine had just PASSED could not be marked done, and the printed
 * reason was "keyword missing from file", which is not what was wrong.
 */
describe("#141: keyword extraction", () => {
  test("a comma-separated list is separate keywords, not one literal", () => {
    expect(extractKeywords("x.ts contains [resolveSyncPaths, harnessRoot]")).toEqual([
      "resolveSyncPaths",
      "harnessRoot",
    ]);
  });

  test("a single keyword is unchanged", () => {
    expect(extractKeywords("x.ts contains [onlyOne]")).toEqual(["onlyOne"]);
  });

  test("`not contains` is an absence clause and yields nothing", () => {
    // This detector only answers "a file exists but lacks a term it should
    // have". Read as a positive requirement it inverts the SC: SC-539 says
    // ship.js must NOT contain `git merge ${worktreeBranch}`, and the
    // detector reported it stale for being correct.
    expect(extractKeywords("workflows/ship.js not contains [git merge]")).toEqual([]);
  });

  test("a positive clause alongside a negative one still extracts", () => {
    expect(
      extractKeywords("hooks/x.ts contains [redactSecrets] and not contains [} catch {}]"),
    ).toEqual(["redactSecrets"]);
  });

  test("a statement with no contains clause yields nothing", () => {
    expect(extractKeywords("lib/real-file.ts exists")).toEqual([]);
  });
});

describe("#141: a multi-keyword SC is only stale for the terms it is missing", () => {
  test("every missing term is named, and a present one is not", () => {
    mkdirSync(join(TEMP_DIR, "workflows"), { recursive: true });
    writeFileSync(join(TEMP_DIR, "workflows", "multi.ts"), "export const present = 1;\n");
    writeFileSync(
      join(TEMP_SPECS, "test-multi.md"),
      `# Multi\n\n- [ ] SC-500: workflows/multi.ts contains [present, absentOne, absentTwo]\n`,
    );

    const result = detectDrift(TEMP_SPECS, TEMP_DIR);
    const stale = result.stale.get("test-multi.md")!;

    expect(stale).toBeDefined();
    // Before the fix this read the whole bracket string back; a reader who
    // fixed one term and re-ran would discover the next one by iteration.
    expect(stale[0].keyword).toBe("absentOne, absentTwo");
  });

  test("an SC whose terms are all present is not stale at all", () => {
    writeFileSync(join(TEMP_DIR, "workflows", "allthere.ts"), "alpha beta gamma\n");
    writeFileSync(
      join(TEMP_SPECS, "test-allthere.md"),
      `# All\n\n- [ ] SC-501: workflows/allthere.ts contains [alpha, beta, gamma]\n`,
    );

    const result = detectDrift(TEMP_SPECS, TEMP_DIR);
    // The failure that blocked #141: this was stale because it searched for
    // "alpha, beta, gamma" as one string.
    expect(result.stale.get("test-allthere.md")).toBeUndefined();
  });
});

describe("#2287: the keywords are looked for in the file the contains clause names, and no other", () => {
  // The criterion SC-2772 reads "the launch-builder script contains [buildWorkflowLaunch]
  // — … generated from `workflows/ship.js` …". The detector checked the keyword
  // in EVERY path the sentence mentions, found it missing from ship.js, and
  // refused the tick as stale while the conformity matcher had passed it.
  test("a second path mentioned in the prose does not make the criterion stale", () => {
    mkdirSync(join(TEMP_DIR, "scripts"), { recursive: true });
    mkdirSync(join(TEMP_DIR, "workflows"), { recursive: true });
    writeFileSync(join(TEMP_DIR, "scripts", "subject.ts"), "export function theKeyword() {}\n");
    writeFileSync(join(TEMP_DIR, "workflows", "other.js"), "nothing relevant\n");
    writeFileSync(
      join(TEMP_SPECS, "test-subject.md"),
      "# Subject\n\n- [ ] SC-502: scripts/subject.ts contains [theKeyword] — built from `workflows/other.js`, which must exist\n",
    );
    const result = detectDrift(TEMP_SPECS, TEMP_DIR);
    expect(result.stale.get("test-subject.md")).toBeUndefined();
    expect(result.drifted.get("test-subject.md")).toBeUndefined(); // other.js exists, so no drift either
  });

  test("each of several contains clauses is checked against its own file (review, #2291)", () => {
    // The shape of the retired ship criterion: `lib/a.ts contains [x] and workflows/b.js contains [y(z)]`.
    // Binding only the FIRST clause left the second file checked for nothing.
    writeFileSync(join(TEMP_DIR, "scripts", "first.ts"), "export const alpha = 1;\n");
    writeFileSync(join(TEMP_DIR, "workflows", "second.js"), "nothing here\n");
    writeFileSync(
      join(TEMP_SPECS, "test-two-clauses.md"),
      "# Two\n\n- [ ] SC-504: scripts/first.ts contains [alpha] and workflows/second.js contains [beta(gamma)]\n",
    );
    const stale = detectDrift(TEMP_SPECS, TEMP_DIR).stale.get("test-two-clauses.md")!;
    expect(stale.map(s => [s.path, s.keyword])).toEqual([["workflows/second.js", "beta(gamma)"]]);
  });

  test("CONTROL: the named file lacking the keyword is still stale, and only it is reported", () => {
    writeFileSync(join(TEMP_DIR, "scripts", "subject-empty.ts"), "export const nothing = 0;\n");
    writeFileSync(
      join(TEMP_SPECS, "test-subject-empty.md"),
      "# Subject\n\n- [ ] SC-503: scripts/subject-empty.ts contains [theKeyword] — built from `workflows/other.js`\n",
    );
    const stale = detectDrift(TEMP_SPECS, TEMP_DIR).stale.get("test-subject-empty.md")!;
    expect(stale.map(s => s.path)).toEqual(["scripts/subject-empty.ts"]);
  });
});

describe("#2883: a path is read whole, from its start, never from a segment nested inside it", () => {
  /** A scratch project holding `src/lib/present.ts` and one spec with `criteria`, read by detectDrift. */
  const driftOf = (criteria: string[]) => {
    const root = mkdtempSync(join(tmpdir(), "rungate-2883-"));
    try {
      mkdirSync(join(root, "specs"));
      mkdirSync(join(root, "src", "lib"), { recursive: true });
      writeFileSync(join(root, "src", "lib", "present.ts"), "export const present = 1;\n");
      writeFileSync(join(root, "specs", "nested.md"), ["---", "doc-type: spec", "---", "", "## Success Criteria", "", ...criteria, ""].join("\n"));
      const result = detectDrift(join(root, "specs"), root);
      return {
        drifted: (result.drifted.get("nested.md") ?? []).map(d => `${d.scId} ${d.path}`).sort(),
        stale: (result.stale.get("nested.md") ?? []).map(s => `${s.scId} ${s.path} ${s.keyword}`).sort(),
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("a nested path is checked as written: present passes, missing drifts under its own name, never as lib/missing.ts", () => {
    const { drifted } = driftOf([
      "- [ ] SC-9540: src/lib/present.ts exists",
      "- [ ] SC-9541: src/lib/missing.ts exists",
      "- [ ] SC-9542: lib/missing.ts exists",
      "- [ ] SC-9543: node_modules/pkg/scripts/run.js exists",
      "- [ ] SC-9544: the file `lib/also-missing.ts` exists",
      "- [ ] SC-9545: ./lib/rooted-missing.ts exists",
      "- [ ] SC-9546: /scripts/rooted-gone.ts exists",
      "- [ ] SC-9547: @/lib/aliased.ts exists",
      "- [ ] SC-9548: ~/lib/home.ts exists",
    ]);
    // Root-relative paths read as the same file (round 1). An alias or home
    // prefix cannot be resolved here, so that path is not read (round 2).
    expect(drifted).toEqual([
      "SC-9541 src/lib/missing.ts",
      "SC-9542 lib/missing.ts",
      "SC-9543 node_modules/pkg/scripts/run.js",
      "SC-9544 lib/also-missing.ts",
      "SC-9545 lib/rooted-missing.ts",
      "SC-9546 scripts/rooted-gone.ts",
    ]);
  });

  test("a nested path's contains clause is checked in that file, so a missing keyword is stale there", () => {
    const { drifted, stale } = driftOf([
      "- [ ] SC-9549: src/lib/present.ts contains [present]",
      "- [ ] SC-9550: src/lib/present.ts contains [absentWord]",
    ]);
    expect(drifted).toEqual([]);
    expect(stale).toEqual(["SC-9550 src/lib/present.ts absentWord"]);
  });

  test("containsSubject names the whole path a clause sits on, quoted or not, and no alias path", () => {
    expect(containsSubject("src/lib/x.ts contains [someKeyword]")).toBe("src/lib/x.ts");
    expect(containsSubject("lib/x.ts contains [someKeyword]")).toBe("lib/x.ts");
    expect(containsSubject("`lib/x.ts` contains [someKeyword]")).toBe("lib/x.ts");
    expect(containsSubject("the reader in (lib/x.ts contains [someKeyword]")).toBe("lib/x.ts");
    expect(containsSubject("./lib/x.ts contains [someKeyword]")).toBe("lib/x.ts");
    expect(containsSubject("pkg-lib/x.ts contains [someKeyword]")).toBeNull();
    expect(containsSubject("@/lib/x.ts contains [someKeyword]")).toBeNull();
  });

  test("a clause lends its keywords to no other file: quoted, nested, or on a file this reader does not read", () => {
    // Bound to "no file", a clause's keywords were required of every other
    // path the criterion names: the #2287 class (rounds 1 and 2).
    expect(keywordsFor("`lib/a.ts` contains [foo] and `lib/b.ts` contains [bar]", "lib/a.ts")).toEqual(["foo"]);
    expect(keywordsFor("`src/lib/x.ts` contains [foo] and scripts/bar.ts contains [baz]", "scripts/bar.ts")).toEqual(["baz"]);
    expect(keywordsFor("SUCCESS.md contains [foo] and lib/a.ts exists", "lib/a.ts")).toEqual([]);
    // Punctuated, the unread file still keeps its clause to itself (#2907 review).
    expect(keywordsFor("hooks/pre-commit.sh, contains [set -e] and lib/a.ts contains [foo]", "lib/a.ts")).toEqual(["foo"]);
    // A punctuated listed path keeps its clause too, and so does a path with no read extension (round 2).
    expect(keywordsFor("lib/a.ts, contains [foo] and lib/b.ts exists", "lib/b.ts")).toEqual([]);
    expect(keywordsFor("scripts/build contains [x] and lib/a.ts contains [y]", "lib/a.ts")).toEqual(["y"]);
    // #2908: a separator alone before the clause passes it to the path before, not to every path.
    expect(keywordsFor("lib/a.ts — contains [foo] and lib/b.ts exists", "lib/b.ts")).toEqual([]);
    expect(keywordsFor("lib/a.ts — contains [foo] and lib/b.ts exists", "lib/a.ts")).toEqual(["foo"]);
    // CONTROL: a clause that names no file is still checked in every path, as before.
    expect(keywordsFor("lib/a.ts is wired so that it contains [wired]", "lib/a.ts")).toEqual(["wired"]);
  });

  test("both readers share one token classifier and one directory list, so they cannot disagree about what a path is (#2897)", () => {
    const source = readFileSync(join(ROOT, "scripts", "detect-sc-drift.ts"), "utf-8");
    expect(source.split(`"workflows"`).length - 1).toBe(1);
    // The definition and one call from each reader.
    expect(source.split("classifyPathRuns(").length - 1).toBe(3);
  });
});

/**
 * #2897: the token rules, written once as a table and run through both
 * readers. Each row is a token as it appears in a criterion; `reads` is what
 * existence checking reads from it, and `subject` is what a `contains [...]`
 * clause directly after it binds to: a path, `null` (no file named, so the
 * keywords apply to every path), `"dropped"` (a file this reader does not
 * read, so the clause is checked nowhere), or `{ glob }` (a pattern, matched
 * against the tree: no match drifts, a match is checked, #3032). `globs` is
 * what prose matching reads from the token: a glob that names a listed
 * directory and a read extension, the rule a path is existence-checked by
 * (#3032; absent means none). `main` is what main read for the same token,
 * measured on 2d7ac192f, so a reader can see which rows changed.
 */
type Subject = string | null | "dropped" | { glob: string };
const PATH_TOKEN_RULES: Array<{ token: string; reads: string[]; globs?: string[]; subject: Subject; main: { reads: string[]; subject: Subject }; rule: string }> = [
  { token: "lib/x.ts", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "a path through a listed directory" },
  { token: "src/lib/x.ts", reads: ["src/lib/x.ts"], subject: "src/lib/x.ts", main: { reads: ["src/lib/x.ts"], subject: "src/lib/x.ts" }, rule: "read whole, from the token's start" },
  { token: "a/lib/b/c.md", reads: ["a/lib/b/c.md"], subject: "a/lib/b/c.md", main: { reads: ["a/lib/b/c.md"], subject: "a/lib/b/c.md" }, rule: "a listed directory anywhere before the file" },
  { token: "lib/x.test.ts", reads: ["lib/x.test.ts"], subject: "lib/x.test.ts", main: { reads: ["lib/x.test.ts"], subject: "lib/x.test.ts" }, rule: "dots inside the file name" },
  { token: "./lib/x.ts", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "prefix ./ is the same file" },
  { token: "/lib/x.ts", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "a root-relative path whose first segment is listed" },
  { token: "/scripts/rooted-gone.ts", reads: ["scripts/rooted-gone.ts"], subject: "scripts/rooted-gone.ts", main: { reads: ["scripts/rooted-gone.ts"], subject: "scripts/rooted-gone.ts" }, rule: "root-relative, second listed directory" },
  { token: "/home/u/proj/lib/y.ts", reads: [], subject: "dropped", main: { reads: ["home/u/proj/lib/y.ts"], subject: "home/u/proj/lib/y.ts" }, rule: "an absolute path outside the project is not read under it" },
  { token: "@/lib/x.ts", reads: [], subject: "dropped", main: { reads: [], subject: "dropped" }, rule: "an alias this reader cannot resolve" },
  { token: "~/lib/x.ts", reads: [], subject: "dropped", main: { reads: [], subject: "dropped" }, rule: "a home path this reader cannot resolve" },
  { token: "node_modules/@scope/pkg/scripts/run.js", reads: ["node_modules/@scope/pkg/scripts/run.js"], subject: "node_modules/@scope/pkg/scripts/run.js", main: { reads: [], subject: "dropped" }, rule: "a scoped segment inside a path is part of it" },
  { token: "`lib/a.ts`", reads: ["lib/a.ts"], subject: "lib/a.ts", main: { reads: ["lib/a.ts"], subject: "lib/a.ts" }, rule: "backticks around the path" },
  { token: "\"lib/q.ts\"", reads: ["lib/q.ts"], subject: "lib/q.ts", main: { reads: ["lib/q.ts"], subject: "lib/q.ts" }, rule: "double quotes around the path" },
  { token: "(lib/x.ts", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "an opening parenthesis" },
  { token: "lib/x.ts:42", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "a line reference names the file" },
  { token: "lib/x.ts,", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "a separator after the path still names it, so its clause is lent to no other file (#2907 review)" },
  { token: "lib/x.ts.", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "a sentence end after the path, likewise" },
  { token: "lib/x.ts's", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "a possessive names the file (SC-1487's prose)" },
  { token: ".github/workflows/release.yml", reads: [], subject: "dropped", main: { reads: [], subject: null }, rule: "a workflow file is not read, so its clause is checked nowhere rather than everywhere (SC-831's shape)" },
  { token: "lib/x.ts)", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "a closing parenthesis, likewise" },
  { token: "[lib/x.ts]", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "brackets, likewise" },
  { token: "lib/parser.tsx", reads: [], subject: "dropped", main: { reads: ["lib/parser.ts"], subject: null }, rule: "the extension ends at the token's end" },
  { token: "hooks/pre-commit.sh", reads: [], subject: "dropped", main: { reads: [], subject: null }, rule: "an extension this reader does not read" },
  { token: "SUCCESS.md", reads: [], subject: "dropped", main: { reads: [], subject: "dropped" }, rule: "a file in no listed directory" },
  { token: "config/x.json", reads: [], subject: "dropped", main: { reads: [], subject: "dropped" }, rule: "a directory not on the list" },
  { token: "pkg-lib/x.ts", reads: [], subject: "dropped", main: { reads: [], subject: "dropped" }, rule: "a directory whose name only ends in a listed one" },
  { token: "lib/*.ts", reads: [], globs: ["lib/*.ts"], subject: { glob: "lib/*.ts" }, main: { reads: ["lib/*.ts"], subject: "lib/*.ts" }, rule: "a glob is a pattern, not a file, matched against the tree (#3032)" },
  { token: "https://example.com/lib/x.ts", reads: [], subject: "dropped", main: { reads: [], subject: null }, rule: "a URL is not a path in this tree" },
  { token: "wired", reads: [], subject: null, main: { reads: [], subject: null }, rule: "a plain word names no file" },
  // #2907 review: what may follow or precede a path inside its token.
  { token: "lib/x.ts:10-20", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "a line range names the file" },
  { token: "lib/x.ts:L42", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "an L-prefixed line names the file" },
  { token: "lib/x.ts#L42", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "a line anchor names the file" },
  { token: "lib/a.md#some-heading", reads: ["lib/a.md"], subject: "lib/a.md", main: { reads: ["lib/a.md"], subject: null }, rule: "a heading anchor names the file" },
  { token: "lib/x.ts?", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "a question mark, likewise" },
  { token: "lib/x.ts—the", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "text joined by a dash does not stop the path naming its file" },
  { token: "<lib/x.ts>", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "angle brackets are not part of the path" },
  { token: "**lib/x.ts**", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: null }, rule: "emphasis is not part of the path" },
  { token: "key:lib/x.ts", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "a prefix before the path is not part of it" },
  { token: "hooks/pre-commit.sh,", reads: [], subject: "dropped", main: { reads: [], subject: null }, rule: "an unread file is skipped, punctuated or not" },
  { token: "SUCCESS.md's", reads: [], subject: "dropped", main: { reads: [], subject: null }, rule: "an unread file is skipped, possessive or not" },
  { token: "src/*/lib/x.ts", reads: [], globs: ["src/*/lib/x.ts"], subject: { glob: "src/*/lib/x.ts" }, main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "a glob anywhere in the token is a pattern" },
  // #2907 review round 2.
  { token: "../lib/x.ts", reads: [], subject: "dropped", main: { reads: ["../lib/x.ts"], subject: "../lib/x.ts" }, rule: "a path through .. leaves the tree, so it is not read under it" },
  { token: "scripts/build", reads: [], subject: "dropped", main: { reads: [], subject: null }, rule: "a path with a directory and no read extension is a file this reader does not read" },
  { token: "Node.js", reads: [], subject: "dropped", main: { reads: [], subject: "dropped" }, rule: "a bare name with a read extension is a root file, as #2884 read it: SUCCESS.md and Node.js look alike" },
  { token: "notes.yml", reads: [], subject: null, main: { reads: [], subject: null }, rule: "a bare name with any other extension is a word" },
  { token: "lib/café.ts", reads: ["lib/café.ts"], subject: "lib/café.ts", main: { reads: ["lib/café.ts"], subject: "lib/café.ts" }, rule: "a file name in any script is read whole" },
  // #2908: every run in a token is read, and a clause binds to the one nearest it.
  { token: "`lib/a.ts`/`lib/b.ts`", reads: ["lib/a.ts", "lib/b.ts"], subject: "lib/b.ts", main: { reads: ["lib/a.ts", "lib/b.ts"], subject: "lib/b.ts" }, rule: "two paths glued into one token are both read, and a clause binds to the one nearest it" },
  { token: "`lib/a.ts`—`lib/b.ts`", reads: ["lib/a.ts", "lib/b.ts"], subject: "lib/b.ts", main: { reads: ["lib/a.ts", "lib/b.ts"], subject: "lib/b.ts" }, rule: "likewise when a dash joins them" },
  { token: "SUCCESS.md—lib/x.ts", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "an unread file before a listed path in one token does not hide it" },
  { token: "lib/x.ts—SUCCESS.md", reads: ["lib/x.ts"], subject: "dropped", main: { reads: ["lib/x.ts—SUCCESS.md"], subject: "lib/x.ts—SUCCESS.md" }, rule: "the run nearest a clause is an unread file, so the clause is checked nowhere" },
  { token: "lib/a.ts —", reads: ["lib/a.ts"], subject: "lib/a.ts", main: { reads: ["lib/a.ts"], subject: null }, rule: "a token with no letter or digit passes the clause to the token before it" },
  { token: "lib/a.ts — ,", reads: ["lib/a.ts"], subject: "lib/a.ts", main: { reads: ["lib/a.ts"], subject: null }, rule: "likewise across more than one such token" },
  // Review of #2968: a glob hides only its own span, never a path glued to it.
  { token: "lib/a.ts—src/*/x.ts", reads: ["lib/a.ts"], subject: { glob: "src/*/x.ts" }, main: { reads: ["lib/a.ts—src/*/x.ts"], subject: "lib/a.ts—src/*/x.ts" }, rule: "a listed path glued to a glob is read, and the glob is not" },
  { token: "`lib/gone.ts`/`scripts/*.ts`", reads: ["lib/gone.ts"], globs: ["scripts/*.ts"], subject: { glob: "scripts/*.ts" }, main: { reads: ["lib/gone.ts", "scripts/*.ts"], subject: "scripts/*.ts" }, rule: "likewise when the glob comes after a slash" },
  { token: "src/*/x.ts—lib/a.ts", reads: ["lib/a.ts"], subject: "lib/a.ts", main: { reads: ["lib/a.ts"], subject: "lib/a.ts" }, rule: "a glob before a listed path does not hide it" },
  { token: "hooks/pre-commit.sh —", reads: [], subject: "dropped", main: { reads: [], subject: null }, rule: "a separator passes the clause to an unread file before it, whose clause is checked nowhere (#2897)" },
  // Review round 2 of #2968: emphasis around a path is not a glob and not part of the name.
  { token: "**lib/a.ts**/lib/b.ts", reads: ["lib/a.ts", "lib/b.ts"], subject: "lib/b.ts", main: { reads: ["lib/a.ts**/lib/b.ts"], subject: "lib/a.ts**/lib/b.ts" }, rule: "emphasis flush against a slash is not a wildcard" },
  { token: "**lib/a.ts**/**lib/b.ts**", reads: ["lib/a.ts", "lib/b.ts"], subject: "lib/b.ts", main: { reads: ["lib/a.ts**/**lib/b.ts"], subject: null }, rule: "likewise with both paths emphasised" },
  { token: "_lib/gone.ts_", reads: ["lib/gone.ts"], subject: "lib/gone.ts", main: { reads: [], subject: null }, rule: "underscore emphasis is not part of the file name" },
  { token: "__lib/x.md__", reads: ["lib/x.md"], subject: "lib/x.md", main: { reads: [], subject: null }, rule: "likewise double underscores" },
  { token: "lib/my_file.ts", reads: ["lib/my_file.ts"], subject: "lib/my_file.ts", main: { reads: ["lib/my_file.ts"], subject: "lib/my_file.ts" }, rule: "an underscore inside a name is part of it" },
  { token: "src/**/x.ts", reads: [], subject: { glob: "src/**/x.ts" }, main: { reads: [], subject: "dropped" }, rule: "a double-star glob is still a glob, not emphasis" },
  { token: "src/*a*/lib/x.ts", reads: [], globs: ["src/*a*/lib/x.ts"], subject: { glob: "src/*a*/lib/x.ts" }, main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "stars around a segment that is no file name are a glob, not emphasis" },
  // #2969 (scope from review round 4 of #2968): `main` here is f2c960614.
  // Review round 1 of #3021: a leading-wildcard glob read as unmeasured was never existence-checked,
  // so a missing file stopped gating sync-sc-status, and #3021 read it as main did. #3032 matches a
  // glob against the tree, so it is a glob again: no match drifts, naming the glob.
  { token: "**/lib/x.ts", reads: [], globs: ["**/lib/x.ts"], subject: { glob: "**/lib/x.ts" }, main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "a leading wildcard directory is a glob, not the file after it" },
  { token: "*/lib/x.ts", reads: [], globs: ["*/lib/x.ts"], subject: { glob: "*/lib/x.ts" }, main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "likewise a single-star leading directory" },
  // #3032, from review round 1 of #3021: `main` here is 05bc60cb6.
  { token: "*lib/gone.ts", reads: [], globs: ["*lib/gone.ts"], subject: { glob: "*lib/gone.ts" }, main: { reads: ["lib/gone.ts"], subject: "lib/gone.ts" }, rule: "a leading wildcard with no slash after it is a glob too, not the file after it" },
  { token: "lib/*", reads: [], subject: { glob: "lib/*" }, main: { reads: [], subject: "dropped" }, rule: "a trailing wildcard directory is a glob, not a file with no extension" },
  { token: "lib/**", reads: [], subject: { glob: "lib/**" }, main: { reads: [], subject: "dropped" }, rule: "likewise a trailing double star" },
  { token: "lib/*.ts.", reads: [], globs: ["lib/*.ts"], subject: { glob: "lib/*.ts" }, main: { reads: [], subject: "dropped" }, rule: "a sentence end after a glob is not part of the pattern, as after a path" },
  { token: "/package.json", reads: [], subject: "dropped", main: { reads: [], subject: "dropped" }, rule: "a root-relative root file is a root file, not an absolute path" },
  { token: "**Fix/Bar**", reads: [], subject: "dropped", main: { reads: [], subject: "dropped" }, rule: "emphasis around a path with no read extension is no glob: both ends are markers" },
  { token: "reader**", reads: [], subject: null, main: { reads: [], subject: null }, rule: "a closing emphasis marker after a word is no glob" },
  // Review round 1 of #3037: emphasis around a glob is not part of the pattern. `main` here is 05bc60cb6.
  { token: "_lib/*.ts_", reads: [], globs: ["lib/*.ts"], subject: { glob: "lib/*.ts" }, main: { reads: [], subject: "dropped" }, rule: "underscore emphasis around a glob is not part of the pattern" },
  { token: "__lib/*.md__", reads: [], globs: ["lib/*.md"], subject: { glob: "lib/*.md" }, main: { reads: [], subject: "dropped" }, rule: "likewise double underscores" },
  { token: "*lib/*.ts*", reads: [], globs: ["lib/*.ts"], subject: { glob: "lib/*.ts" }, main: { reads: [], subject: "dropped" }, rule: "likewise single stars, which left in the pattern would widen it to lib/a.tsx" },
  { token: "**lib/*.ts**", reads: [], globs: ["lib/*.ts"], subject: { glob: "lib/*.ts" }, main: { reads: [], subject: "dropped" }, rule: "likewise double stars" },
  // Review round 1 of #3037: a wildcard ending a file name is a glob.
  { token: "lib/x.*", reads: [], subject: { glob: "lib/x.*" }, main: { reads: [], subject: "dropped" }, rule: "a wildcard extension is a glob, not the extension-less file lib/x" },
  { token: "lib/sc-*", reads: [], subject: { glob: "lib/sc-*" }, main: { reads: [], subject: "dropped" }, rule: "likewise a wildcard ending a file name" },
  { token: "lib/a.ts*", reads: ["lib/a.ts"], subject: "lib/a.ts", main: { reads: ["lib/a.ts"], subject: "lib/a.ts" }, rule: "a star after a read extension closes emphasis opened in an earlier word, so the token is the path, as on main" },
  { token: "lib/a.ts.*", reads: ["lib/a.ts"], subject: "lib/a.ts", main: { reads: ["lib/a.ts"], subject: "lib/a.ts" }, rule: "likewise after a sentence end inside the emphasis" },
  { token: "Fix/Bar**", reads: [], subject: "dropped", main: { reads: [], subject: "dropped" }, rule: "a double star after a name closes emphasis: a glob's trailing double star follows a slash" },
  // Review round 2 of #3037: a star after a read extension closes emphasis in a glob too, and
  // emphasis text never starts with a wildcard. `main` here is 05bc60cb6.
  { token: "lib/*.ts*", reads: [], globs: ["lib/*.ts"], subject: { glob: "lib/*.ts" }, main: { reads: [], subject: "dropped" }, rule: "a closing star after a glob's read extension is not part of the pattern, which would widen it to lib/a.tsx" },
  { token: "lib/*.ts**", reads: [], globs: ["lib/*.ts"], subject: { glob: "lib/*.ts" }, main: { reads: [], subject: "dropped" }, rule: "likewise a closing double star" },
  { token: "lib/*.ts.*", reads: [], globs: ["lib/*.ts"], subject: { glob: "lib/*.ts" }, main: { reads: [], subject: "dropped" }, rule: "likewise after a sentence end inside the emphasis" },
  { token: "**/lib/x.ts*", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "emphasis text never starts with a wildcard, so a star of ** is not taken into a pattern */lib/x.ts: emphasis around /lib/x.ts, as on main" },
  { token: "***lib/a.ts***", reads: ["lib/a.ts"], subject: "lib/a.ts", main: { reads: ["lib/a.ts"], subject: "lib/a.ts" }, rule: "bold italic around a path is emphasis, as on main" },
  { token: "*/lib/x.ts*", reads: ["lib/x.ts"], subject: "lib/x.ts", main: { reads: ["lib/x.ts"], subject: "lib/x.ts" }, rule: "a star opening the token and one closing it are emphasis around a root-relative path, as on main" },
];

describe("#2897: one table of token rules, run through both readers", () => {
  for (const row of PATH_TOKEN_RULES) {
    test(`${row.token} — ${row.rule}`, () => {
      expect(extractFilePaths(`see ${row.token} here`), "what existence checking reads").toEqual(row.reads);
      expect(extractGlobs(`see ${row.token} here`), "what prose matching reads against the tree (#3032)").toEqual(row.globs ?? []);
      const clauses = containsClauses(`${row.token} contains [kw]`);
      const globs = globClauses(`${row.token} contains [kw]`);
      const subject: Subject = clauses.length > 0 ? clauses[0].path : globs.length > 0 ? { glob: globs[0].pattern } : "dropped";
      expect(subject, "what a contains clause after it binds to").toEqual(row.subject);
    });
  }

  test("the table names main's reading for every row, and says which rows changed", () => {
    const changed = PATH_TOKEN_RULES.filter(r => JSON.stringify(r.main) !== JSON.stringify({ reads: r.reads, subject: r.subject })).map(r => r.token);
    expect(changed).toEqual(["/home/u/proj/lib/y.ts", "node_modules/@scope/pkg/scripts/run.js", "lib/x.ts:42", "lib/x.ts,", "lib/x.ts.", "lib/x.ts's", ".github/workflows/release.yml", "lib/x.ts)", "[lib/x.ts]", "lib/parser.tsx", "hooks/pre-commit.sh", "lib/*.ts", "https://example.com/lib/x.ts", "lib/x.ts:10-20", "lib/x.ts:L42", "lib/x.ts#L42", "lib/a.md#some-heading", "lib/x.ts?", "lib/x.ts—the", "<lib/x.ts>", "**lib/x.ts**", "hooks/pre-commit.sh,", "SUCCESS.md's", "src/*/lib/x.ts", "../lib/x.ts", "scripts/build", "lib/x.ts—SUCCESS.md", "lib/a.ts —", "lib/a.ts — ,", "lib/a.ts—src/*/x.ts", "`lib/gone.ts`/`scripts/*.ts`", "hooks/pre-commit.sh —", "**lib/a.ts**/lib/b.ts", "**lib/a.ts**/**lib/b.ts**", "_lib/gone.ts_", "__lib/x.md__", "src/**/x.ts", "src/*a*/lib/x.ts", "**/lib/x.ts", "*/lib/x.ts", "*lib/gone.ts", "lib/*", "lib/**", "lib/*.ts.", "_lib/*.ts_", "__lib/*.md__", "*lib/*.ts*", "**lib/*.ts**", "lib/x.*", "lib/sc-*", "lib/*.ts*", "lib/*.ts**", "lib/*.ts.*"]);
  });
});

/**
 * #2969: a `contains [...]` clause bound to a file this reader does not read
 * (a root file, a `.sh`, a workflow, a glob) was dropped. #2897 chose that so
 * its keywords are not lent to other files, and that stays. What changes is
 * that nothing said so: `lib/a.ts and hooks/pre-commit.sh contains [foo]`
 * read clean with `foo` checked nowhere. Such a clause is now reported as
 * UNMEASURED, naming the criterion, the file and why it is not read.
 */
describe("#2969: a contains clause bound to a file drift detection does not read is reported UNMEASURED, never dropped without a word", () => {
  const EXTENSION = "an extension drift detection does not read (.ts, .js, .md, .json)";
  /** A scratch project holding `lib/a.ts` (which lacks `foo`) and one spec with `criteria`. */
  const driftOf = (criteria: string[]) => {
    const root = mkdtempSync(join(tmpdir(), "rungate-2969-"));
    try {
      mkdirSync(join(root, "specs"));
      mkdirSync(join(root, "lib"));
      writeFileSync(join(root, "lib", "a.ts"), "export const a = 1;\n");
      writeFileSync(join(root, "specs", "s.md"), ["---", "doc-type: spec", "---", "", "## Success Criteria", "", ...criteria, ""].join("\n"));
      const result = detectDrift(join(root, "specs"), root);
      return {
        drifted: (result.drifted.get("s.md") ?? []).map(d => `${d.scId} ${d.path}`),
        stale: (result.stale.get("s.md") ?? []).map(d => `${d.scId} ${d.path} ${d.keyword}`),
        unmeasured: result.unmeasured.get("s.md") ?? [],
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("an unread file beside a listed path is reported, naming the criterion, the file and why, and lends nothing", () => {
    const r = driftOf(["- [ ] SC-9560: lib/a.ts and hooks/pre-commit.sh contains [foo]"]);
    expect(r.stale, "the clause is lent to no other file (#2897)").toEqual([]);
    expect(r.unmeasured).toEqual([
      { scId: "SC-9560", statement: "lib/a.ts and hooks/pre-commit.sh contains [foo]", path: "hooks/pre-commit.sh", keywords: ["foo"], why: EXTENSION },
    ]);
  });

  test("the dashed form produces the same line", () => {
    const r = driftOf([
      "- [ ] SC-9560: lib/a.ts and hooks/pre-commit.sh contains [foo]",
      "- [ ] SC-9561: lib/a.ts and hooks/pre-commit.sh — contains [foo]",
    ]);
    const lines = r.unmeasured.map(d => unmeasuredLine("s.md", d));
    expect(lines).toEqual([
      `  SC-9560 in s.md: contains [foo] was checked nowhere — hooks/pre-commit.sh is not read: ${EXTENSION}`,
      `  SC-9561 in s.md: contains [foo] was checked nowhere — hooks/pre-commit.sh is not read: ${EXTENSION}`,
    ]);
    expect(r.stale).toEqual([]);
  });

  test("CONTROL: a clause bound to a listed path is checked as before, and nothing is unmeasured", () => {
    const r = driftOf([
      "- [ ] SC-9562: hooks/pre-commit.sh and lib/a.ts contains [foo]",
      "- [ ] SC-9563: lib/a.ts contains [const a]",
    ]);
    expect(r.stale).toEqual(["SC-9562 lib/a.ts foo"]);
    expect(r.unmeasured).toEqual([]);
  });

  // Review round 1 of #3021 (high): reading a leading-wildcard glob as unmeasured stopped a missing
  // file from gating sync-sc-status: drift exited 0 and the box could be ticked. #3032 matches the
  // glob against the tree, so a missing file drifts under the glob's own name.
  test("a leading-wildcard clause over a missing file still drifts, so sync-sc-status refuses the tick", () => {
    const r = driftOf(["- [ ] SC-9564: **/lib/gone.ts contains [foo]"]);
    expect(r.drifted, "a missing file under a leading wildcard went ungated").toEqual(["SC-9564 **/lib/gone.ts"]);
    expect(r.unmeasured.map(d => d.path)).not.toContain("**/lib/gone.ts");
  });

  test("each kind of file this reader does not read says why", () => {
    const why = (statement: string) => unreadClauses(statement).map(u => [u.file, u.why]);
    expect(why("hooks/pre-commit.sh contains [x]")).toEqual([["hooks/pre-commit.sh", EXTENSION]]);
    expect(why("scripts/build contains [x]")).toEqual([["scripts/build", EXTENSION]]);
    // #3032: a glob is matched against the tree, so it is never a file this reader skips.
    expect(why("lib/*.ts contains [x]")).toEqual([]);
    expect(why("SUCCESS.md contains [x]")).toEqual([["SUCCESS.md", "a root file, in no listed directory (lib/, scripts/, test/, gates/, workflows/, hooks/)"]]);
    // #3032, review round 1 of #3021: a root-relative root file is inside the project.
    expect(why("/package.json contains [x]")).toEqual([["/package.json", "a root file, in no listed directory (lib/, scripts/, test/, gates/, workflows/, hooks/)"]]);
    expect(why("config/x.json contains [x]")).toEqual([["config/x.json", "in no listed directory (lib/, scripts/, test/, gates/, workflows/, hooks/)"]]);
    expect(why("@/lib/x.ts contains [x]")).toEqual([["@/lib/x.ts", "an alias this reader cannot resolve"]]);
    expect(why("../lib/x.ts contains [x]")).toEqual([["../lib/x.ts", "a path through .. leaves the project"]]);
    expect(why("/home/u/lib/x.ts contains [x]")).toEqual([["/home/u/lib/x.ts", "an absolute path outside the project"]]);
  });

  test("every row of the #2897 table whose clause is dropped is reported, naming a file in its token, and no other row is", () => {
    // The property across every site the table names, not one site at a time:
    // a dropped clause that is not reported is the defect this issue closes.
    const dropped = PATH_TOKEN_RULES.filter(r => r.subject === "dropped");
    expect(dropped.length, "the table must hold dropped rows for this to witness anything").toBeGreaterThan(10);
    const wrong = PATH_TOKEN_RULES.flatMap(row => {
      const u = unreadClauses(`${row.token} contains [kw]`);
      const ok =
        row.subject === "dropped"
          ? u.length === 1 && u[0]!.file.length > 0 && row.token.includes(u[0]!.file) && u[0]!.why.length > 0 && u[0]!.keywords.join() === "kw"
          : u.length === 0;
      return ok ? [] : [`${row.token} -> ${JSON.stringify(u)}`];
    });
    expect(wrong).toEqual([]);
  });
});

/**
 * #3032: a glob clause is matched against the tree. #2969 reported a glob
 * clause UNMEASURED, never existence-checked and never keyword-checked, and
 * #3021 read a leading wildcard directory as the file after it so that a
 * missing file still gated sync-sc-status. Now a glob is matched with
 * `Bun.Glob` over the project root: no match is DRIFT naming the glob; each
 * match this reader reads is checked for the clause's keywords; the matches it
 * does not read are reported UNMEASURED, named. A glob never silently passes,
 * and never gates on a file the pattern does not name.
 */
describe("#3032: a glob clause is matched against the tree: no match drifts, a match is checked", () => {
  const UNREAD_MATCHES = "files this reader does not read (it reads .ts, .js, .md, .json under lib/, scripts/, test/, gates/, workflows/, hooks/)";
  /** A scratch project holding `files` and one spec with `criteria`, read by detectDrift. */
  /** `links` maps a path to the target its symlink points at, as written (relative to the link). */
  const driftOf = (files: Record<string, string>, criteria: string[], links: Record<string, string> = {}) => {
    const root = mkdtempSync(join(tmpdir(), "rungate-3032-"));
    try {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), content);
      }
      for (const [path, target] of Object.entries(links)) {
        mkdirSync(join(root, path, ".."), { recursive: true });
        symlinkSync(target, join(root, path));
      }
      mkdirSync(join(root, "specs"), { recursive: true });
      writeFileSync(join(root, "specs", "s.md"), ["---", "doc-type: spec", "---", "", "## Success Criteria", "", ...criteria, ""].join("\n"));
      const result = detectDrift(join(root, "specs"), root);
      const drift = result.drifted.get("s.md") ?? [];
      const stale = result.stale.get("s.md") ?? [];
      return {
        drifted: drift.map(d => `${d.scId} ${d.path}`),
        stale: stale.map(d => `${d.scId} ${d.path} ${d.keyword}`),
        unmeasured: result.unmeasured.get("s.md") ?? [],
        driftLines: drift.map(d => driftLine("s.md", d)),
        staleLines: stale.map(d => staleLine("s.md", d)),
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("**/lib/gone.ts contains [foo] with no match anywhere drifts, naming the glob", () => {
    const r = driftOf({ "lib/a.ts": "export const foo = 1;\n" }, ["- [ ] SC-9570: **/lib/gone.ts contains [foo]"]);
    expect(r.drifted).toEqual(["SC-9570 **/lib/gone.ts"]);
    expect(r.driftLines).toEqual(["  SC-9570 in s.md: references **/lib/gone.ts but no file matches it"]);
    expect(r.stale).toEqual([]);
    expect(r.unmeasured).toEqual([]);
  });

  test("the same clause with src/lib/gone.ts present checks that file: a missing keyword is stale there, a present one passes", () => {
    const r = driftOf({ "src/lib/gone.ts": "export const foo = 1;\n" }, [
      "- [ ] SC-9571: **/lib/gone.ts contains [foo]",
      "- [ ] SC-9572: **/lib/gone.ts contains [bar]",
    ]);
    expect(r.drifted).toEqual([]);
    expect(r.stale).toEqual(["SC-9572 src/lib/gone.ts bar"]);
    expect(r.staleLines).toEqual(["  SC-9572 in s.md: expects src/lib/gone.ts (matched by **/lib/gone.ts) to contain [bar] but it doesn't"]);
    expect(r.unmeasured).toEqual([]);
  });

  test("a glob checks every file it matches that this reader reads, and no file it does not match", () => {
    const r = driftOf(
      { "lib/a.ts": "foo\n", "lib/b.ts": "nothing\n", "lib/sub/c.ts": "nothing\n", "scripts/d.ts": "nothing\n" },
      ["- [ ] SC-9573: lib/*.ts contains [foo]"],
    );
    expect(r.drifted).toEqual([]);
    expect(r.stale, "lib/sub/c.ts and scripts/d.ts are not named by lib/*.ts").toEqual(["SC-9573 lib/b.ts foo"]);
  });

  test("the matches this reader does not read are reported UNMEASURED, naming them; the ones it reads are still checked", () => {
    const r = driftOf(
      { "hooks/b.sh": "set -e\n", "hooks/a.sh": "set -e\n", "lib/a.ts": "foo\n", "lib/run.sh": "x\n" },
      ["- [ ] SC-9574: hooks/*.sh contains [set -e]", "- [ ] SC-9575: lib/** contains [foo]"],
    );
    expect(r.drifted).toEqual([]);
    expect(r.stale).toEqual([]);
    expect(r.unmeasured).toEqual([
      { scId: "SC-9574", statement: "hooks/*.sh contains [set -e]", path: "hooks/*.sh", matched: ["hooks/a.sh", "hooks/b.sh"], keywords: ["set -e"], why: UNREAD_MATCHES },
      { scId: "SC-9575", statement: "lib/** contains [foo]", path: "lib/**", matched: ["lib/run.sh"], keywords: ["foo"], why: UNREAD_MATCHES },
    ]);
    expect(r.unmeasured.map(d => unmeasuredLine("s.md", d))).toEqual([
      `  SC-9574 in s.md: contains [set -e] was not checked in hooks/a.sh, hooks/b.sh, matched by hooks/*.sh: ${UNREAD_MATCHES}`,
      `  SC-9575 in s.md: contains [foo] was not checked in lib/run.sh, matched by lib/**: ${UNREAD_MATCHES}`,
    ]);
  });

  test("an UNMEASURED line over many unread matches names five and counts the rest; the detail keeps every one", () => {
    const files = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`hooks/h${i}.sh`, "x\n"]));
    const r = driftOf(files, ["- [ ] SC-9576: hooks/* contains [x]"]);
    expect(r.unmeasured[0]!.matched).toHaveLength(7);
    expect(unmeasuredLine("s.md", r.unmeasured[0]!)).toBe(
      `  SC-9576 in s.md: contains [x] was not checked in hooks/h0.sh, hooks/h1.sh, hooks/h2.sh, hooks/h3.sh, hooks/h4.sh and 2 more, matched by hooks/*: ${UNREAD_MATCHES}`,
    );
  });

  test("a vendored copy under node_modules never satisfies a glob", () => {
    const r = driftOf({ "node_modules/pkg/lib/gone.ts": "foo\n" }, ["- [ ] SC-9577: **/lib/gone.ts contains [foo]"]);
    expect(r.drifted).toEqual(["SC-9577 **/lib/gone.ts"]);
  });

  test("a nested checkout (a directory holding .git) is another tree, and never satisfies a glob", () => {
    const r = driftOf({ "nested/.git": "gitdir: /elsewhere\n", "nested/lib/gone.ts": "foo\n" }, ["- [ ] SC-9578: **/lib/gone.ts contains [foo]"]);
    expect(r.drifted).toEqual(["SC-9578 **/lib/gone.ts"]);
  });

  test("a glob in prose with no clause is matched when it names a listed directory and a read extension, as a path is existence-checked", () => {
    const r = driftOf({ "src/lib/present.ts": "x\n" }, [
      "- [ ] SC-9579: **/lib/gone.ts exists",
      "- [ ] SC-9580: */lib/present.ts exists",
      // CONTROL: an unlisted glob in prose is not matched, as `prompts/a.md` in prose is not existence-checked.
      "- [ ] SC-9581: briefs come from prompts/*.md and docs/adr/*.md",
    ]);
    expect(r.drifted).toEqual(["SC-9579 **/lib/gone.ts"]);
  });

  test("a glob named twice in one criterion, in prose and before its clause, drifts once", () => {
    const r = driftOf({}, ["- [ ] SC-9582: lib/x/*.ts are wired: lib/x/*.ts contains [foo]"]);
    expect(r.drifted).toEqual(["SC-9582 lib/x/*.ts"]);
  });

  test("the readings review round 1 of #3021 found: *lib/gone.ts drifts as itself, lib/* and lib/** are matched, /package.json is a root file", () => {
    const r = driftOf({ "lib/a.ts": "nothing\n" }, [
      "- [ ] SC-9583: *lib/gone.ts contains [foo]",
      "- [ ] SC-9584: lib/* contains [foo]",
      "- [ ] SC-9585: lib/** contains [foo]",
    ]);
    expect(r.drifted, "*lib/gone.ts is a pattern, never lib/gone.ts").toEqual(["SC-9583 *lib/gone.ts"]);
    expect(r.stale, "lib/* and lib/** check the file they match, not an extension-less lib/").toEqual(["SC-9584 lib/a.ts foo", "SC-9585 lib/a.ts foo"]);
    expect(r.unmeasured).toEqual([]);
  });

  // Review round 1 of #3037 (two medium threads, one class): the walk skipped symlinks, which the
  // plain-path check reads through, so a linked file drifted under a glob, or went unchecked.
  test("a symlinked file is matched and read, as the plain-path check reads it through the link", () => {
    const r = driftOf({ "shared/a.ts": "foo\n" }, ["- [ ] SC-9588: lib/*.ts contains [foo]", "- [ ] SC-9589: lib/a.ts contains [foo]"], { "lib/a.ts": "../shared/a.ts" });
    expect(r.drifted).toEqual([]);
    expect(r.stale).toEqual([]);
  });

  test("a symlinked file a glob matches is checked, so one lacking the keyword is stale, never skipped", () => {
    const r = driftOf({ "lib/a.ts": "foo\n", "shared/b.ts": "nothing\n" }, ["- [ ] SC-9590: lib/*.ts contains [foo]"], { "lib/b.ts": "../shared/b.ts" });
    expect(r.stale).toEqual(["SC-9590 lib/b.ts foo"]);
  });

  test("a symlinked directory is walked, a link back to an ancestor ends the walk, and a broken link is no file", () => {
    const r = driftOf(
      { "shared/sub/x.ts": "nothing\n" },
      ["- [ ] SC-9591: lib/sub/*.ts contains [foo]", "- [ ] SC-9592: lib/dead*.ts contains [foo]", "- [ ] SC-9598: **/sub/x.ts contains [foo]"],
      { "lib/sub": "../shared/sub", "lib/loop": "..", "lib/dead.ts": "../nowhere.ts" },
    );
    // Each file once under each path, and never a copy reached back through lib/loop
    // (lib/loop/lib/sub/x.ts would be checked, and shared/ is no listed directory).
    expect(r.stale).toEqual(["SC-9591 lib/sub/x.ts foo", "SC-9598 lib/sub/x.ts foo"]);
    expect(r.unmeasured.map(d => `${d.scId} ${d.matched?.join(" ")}`)).toEqual(["SC-9598 shared/sub/x.ts"]);
    expect(r.drifted, "a broken link is absent, as existsSync reads it").toEqual(["SC-9592 lib/dead*.ts"]);
  });

  // Review round 1 of #3037 (low): stated, not changed. A glob gates only on the files it names.
  test("*/lib/x.ts names one directory before lib/, so a root lib/x.ts is not it and drifts, while **/lib/x.ts matches the root", () => {
    const r = driftOf({ "lib/x.ts": "foo\n" }, ["- [ ] SC-9593: */lib/x.ts contains [foo]", "- [ ] SC-9594: **/lib/x.ts contains [foo]"]);
    expect(r.drifted).toEqual(["SC-9593 */lib/x.ts"]);
    expect(r.stale).toEqual([]);
  });

  test("a wildcard extension checks each file it names (review round 1 of #3037)", () => {
    const r = driftOf({ "lib/x.ts": "foo\n", "lib/x.md": "nothing\n", "lib/y.ts": "nothing\n" }, ["- [ ] SC-9595: lib/x.* contains [foo]"]);
    expect(r.stale).toEqual(["SC-9595 lib/x.md foo"]);
    expect(r.unmeasured).toEqual([]);
  });

  test("emphasis around a glob is not part of the pattern: _lib/*.ts_ matches lib/a.ts, *lib/*.ts* never names lib/a.tsx (review round 1 of #3037)", () => {
    const r = driftOf({ "lib/a.ts": "foo\n", "lib/a.tsx": "nothing\n" }, ["- [ ] SC-9596: _lib/*.ts_ contains [foo]", "- [ ] SC-9597: *lib/*.ts* contains [foo]"]);
    expect(r.drifted).toEqual([]);
    expect(r.stale).toEqual([]);
  });

  // Review round 2 of #3037: the reviewer's fixture, verbatim in shape.
  test("lib/*.ts* checks lib/a.ts and never names lib/a.tsx: the closing star is emphasis, not pattern", () => {
    const r = driftOf({ "lib/a.ts": "foo\n", "lib/a.tsx": "nothing\n" }, ["- [ ] SC-9599: lib/*.ts* contains [foo]"]);
    expect(r.drifted).toEqual([]);
    expect(r.stale, "lib/a.tsx is not a file lib/*.ts names").toEqual([]);
    // Widened to lib/*.ts*, the pattern matched lib/a.tsx, which this reader does not read, so it
    // surfaced as UNMEASURED naming lib/a.tsx, a file the criterion never names.
    expect(r.unmeasured).toEqual([]);
  });

  test("CONTROL: a plain path beside a glob is existence-checked and keyword-checked as before", () => {
    const r = driftOf({ "lib/a.ts": "foo\n", "lib/b.ts": "foo\n" }, [
      "- [ ] SC-9586: lib/a.ts contains [foo] and lib/*.ts contains [foo]",
      "- [ ] SC-9587: lib/gone.ts contains [foo]",
    ]);
    expect(r.drifted).toEqual(["SC-9587 lib/gone.ts"]);
    expect(r.driftLines).toEqual(["  SC-9587 in s.md: references lib/gone.ts but file does not exist"]);
    expect(r.stale).toEqual([]);
  });
});

describe("#4293: a criterion that says paths do not exist is satisfied by their absence and drifts when one is there", () => {
  const CRITERION =
    "- [ ] SC-9590: `lib/gone.ts`, `lib/also-gone.ts` and `lib/third.ts` do not exist, and `lib/kept.ts` contains [foo].";
  const driftOf = (files: Record<string, string>, criterion = CRITERION) => {
    const root = mkdtempSync(join(tmpdir(), "rungate-crc-m20-"));
    try {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), content);
      }
      mkdirSync(join(root, "specs"), { recursive: true });
      writeFileSync(join(root, "specs", "s.md"), ["---", "doc-type: spec", "---", "", "## Success Criteria", "", criterion, ""].join("\n"));
      const result = detectDrift(join(root, "specs"), root);
      const drift = result.drifted.get("s.md") ?? [];
      return { drifted: drift.map(d => d.path), lines: drift.map(d => driftLine("s.md", d)), stale: result.stale.get("s.md") ?? [] };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("every path in the list, joined by commas and `and`, is read as expected-absent", () => {
    expect([...absentPaths(CRITERION)].sort()).toEqual(["lib/also-gone.ts", "lib/gone.ts", "lib/third.ts"]);
  });

  test("with all three absent and the kept file holding its keyword, nothing drifts", () => {
    const r = driftOf({ "lib/kept.ts": "export const foo = 1;\n" });
    expect(r.drifted).toEqual([]);
    expect(r.stale).toEqual([]);
  });

  test("a listed path that is there drifts, saying so, and only that one", () => {
    const r = driftOf({ "lib/kept.ts": "export const foo = 1;\n", "lib/also-gone.ts": "x\n" });
    expect(r.drifted).toEqual(["lib/also-gone.ts"]);
    expect(r.lines).toEqual(["  SC-9590 in s.md: says lib/also-gone.ts does not exist but the file is there"]);
  });

  test("a path the sentence does not say is absent is still required to exist", () => {
    const r = driftOf({}, "- [ ] SC-9591: `lib/gone.ts` does not exist, and `lib/missing.ts` contains [foo].");
    expect(r.drifted).toEqual(["lib/missing.ts"]);
  });
});
