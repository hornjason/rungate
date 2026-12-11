/**
 * #1743 — two issues editing the same file cannot both sit in the pickable
 * set with nothing saying so.
 *
 * ## The measurement this exists for
 *
 * Taken 2026-11-03 over the 20 open issues with no milestone: 16 declare at
 * least one file in the body, and there are 10 overlapping pairs including a
 * cluster of FOUR — #1407, #1425, #1585 and #1355 — all rewriting
 * `lib/bash-write-guard.ts`. Hand four agents
 * `gh issue list --search "is:open -is:blocked no:assignee"` and four of them
 * collide on one file.
 *
 * That cluster is the fixture below, by name, because the issue asks for it
 * by name: four must resolve to one lead and three edges.
 *
 * ## A conflict, not a dependency
 *
 * 20 of the 23 milestone-less issues are genuinely unblocked, and inventing
 * dependencies for them would make the board lie. What they have is file
 * conflicts. The `blocked by` edge is the output only because it is the
 * primitive GitHub gives us for *not these two at once*.
 *
 * ## It reads the files section through `lib/issue-shape.ts`
 *
 * Not its own heading. #1741 put one decider behind what a valid issue looks
 * like, and a second opinion about which heading holds the file list is the
 * *two deciders that agree* shape — `FO-10` is the binding.
 */

import { describe, expect, test } from "bun:test";

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  asIssueFiles,
  collisionsWith,
  contestedFiles,
  daOwnedAmong,
  daOwnedFilesNamed,
  declaredFiles,
  fileOverlapGroups,
  issueFilesReading,
  overlapLines,
  overlapNote,
  sharedFiles,
} from "../lib/issue-file-overlap";
import { ISSUE_SECTIONS, headingFor } from "../lib/issue-shape";

const FILES = headingFor(ISSUE_SECTIONS.find(s => s.id === "files")!);

/** A body declaring these paths under the files heading. */
const bodyWith = (paths: readonly string[], intro = "Something is wrong.") =>
  `${intro}\n\n${FILES}\n\n${paths.map(p => `- \`${p}\``).join("\n")}\n`;

describe("FO-1: reading the files an issue declares", () => {
  test("FO-1: a bulleted, backticked list is read", () => {
    expect(declaredFiles(bodyWith(["lib/a.ts", "test/a.test.ts"]))).toEqual([
      "lib/a.ts",
      "test/a.test.ts",
    ]);
  });

  test("FO-2: bare lines with no bullet and no backticks are read", () => {
    expect(declaredFiles(`x\n\n${FILES}\n\nlib/a.ts\nlib/b.ts\n`)).toEqual([
      "lib/a.ts",
      "lib/b.ts",
    ]);
  });

  test("FO-3: the section ENDS at the next heading", () => {
    const body = `${FILES}\n\n- \`lib/a.ts\`\n\n## How we will know\n\n- \`lib/not-a-file.ts\`\n`;

    // The next section's prose is not a file list. Reading past the boundary
    // is how a census grows a population nobody declared.
    expect(declaredFiles(body)).toEqual(["lib/a.ts"]);
  });

  test("FO-4: a body with no files section declares nothing", () => {
    expect(declaredFiles("Just prose, no headings at all.")).toEqual([]);
  });

  test("FO-5: prose inside the section is not a path", () => {
    const body = `${FILES}\n\nProbably these, but I am not sure yet.\n\n- \`lib/a.ts\`\n`;

    // A line with no `/` and no `.` is a sentence. The direction this is
    // allowed to be wrong in is toward reading FEWER files: a missed path
    // costs a warning nobody gets, and an invented one — `sure` — costs a
    // collision report against a file that does not exist, which is how a
    // warning channel becomes noise people learn to skip.
    expect(declaredFiles(body)).toEqual(["lib/a.ts"]);
  });

  test("FO-6: a fenced block inside the section is not a file list", () => {
    const body = `${FILES}\n\n- \`lib/a.ts\`\n\n\`\`\`\nlib/example.ts\n\`\`\`\n`;

    expect(declaredFiles(body)).toEqual(["lib/a.ts"]);
  });

  test("FO-7: the same path twice is one path", () => {
    expect(declaredFiles(bodyWith(["lib/a.ts", "lib/a.ts"]))).toEqual(["lib/a.ts"]);
  });

  test("FO-8: a leading ./ is the same file", () => {
    expect(declaredFiles(bodyWith(["./lib/a.ts"]))).toEqual(["lib/a.ts"]);
  });

  test("FO-10: the files heading comes from the ONE decider, not from here", () => {
    const src = readSource();

    // A heading spelled here as well as in lib/issue-shape.ts is a second
    // opinion about what the file list is: a mutation of either would leave
    // the other holding every case up, and both would read as covered.
    expect(src).not.toContain("Files this will change");
  });
});

function readSource(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require("fs")
    .readFileSync(new URL("../lib/issue-file-overlap.ts", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
}

describe("FO-20: what two issues share", () => {
  test("FO-20: the shared paths are named, not counted", () => {
    expect(sharedFiles(["lib/a.ts", "lib/b.ts"], ["lib/b.ts", "lib/c.ts"])).toEqual(["lib/b.ts"]);
  });

  test("FO-21: no shared path is an empty list, which is a reading", () => {
    expect(sharedFiles(["lib/a.ts"], ["lib/c.ts"])).toEqual([]);
  });

  test("FO-22: a test file and its source are DIFFERENT files", () => {
    // Deliberately no stem matching. `lib/a.ts` and `test/a.test.ts` are
    // edited together constantly and by the same issue; treating them as one
    // file would make almost every pair collide and the warning worthless.
    expect(sharedFiles(["lib/a.ts"], ["test/a.test.ts"])).toEqual([]);
  });
});

describe("FO-30: the #1407/#1425/#1585/#1355 cluster is the fixture", () => {
  const GUARD = "lib/bash-write-guard.ts";

  // The four real issues from the 2026-11-03 measurement, by number, each
  // declaring the file they were measured to share.
  const CLUSTER = [
    { id: 1355, files: [GUARD, "test/bash-write-guard.test.ts"] },
    { id: 1407, files: [GUARD] },
    { id: 1425, files: [GUARD, "lib/issue-create-override.ts"] },
    { id: 1585, files: [GUARD] },
  ];

  test("FO-30: four issues on one file resolve to ONE lead and THREE edges", () => {
    const out = contestedFiles(CLUSTER);

    expect(out).toHaveLength(1);
    expect(out[0].file).toBe(GUARD);
    expect(out[0].lead).toBe(1355);
    expect(out[0].blocked).toEqual([1407, 1425, 1585]);
  });

  test("FO-31: the LOWEST number leads, so a re-run names the same lead", () => {
    // Any stable rule would do; this one is the only one that does not
    // depend on the order the tracker happened to return. A reading whose
    // lead moves between runs hands out a different set of edges each time
    // and the board churns.
    const shuffled = [...CLUSTER].reverse();

    expect(contestedFiles(shuffled)).toEqual(contestedFiles(CLUSTER));
  });

  test("FO-32: issues sharing nothing contend for nothing", () => {
    expect(contestedFiles([
      { id: 1, files: ["lib/a.ts"] },
      { id: 2, files: ["lib/b.ts"] },
    ])).toEqual([]);
  });

  test("FO-33: an issue declaring no files joins nothing", () => {
    // Not a contention with everyone. An empty declaration is an absent
    // reading, and a reading nobody took must not become an edge somebody
    // has to clear.
    expect(contestedFiles([
      { id: 1, files: [] },
      { id: 2, files: [] },
    ])).toEqual([]);
  });

  test("FO-34: two contested files stay two rows", () => {
    const out = contestedFiles([
      { id: 1, files: ["lib/a.ts"] },
      { id: 2, files: ["lib/a.ts"] },
      { id: 3, files: ["lib/z.ts"] },
      { id: 4, files: ["lib/z.ts"] },
    ]);

    expect(out.map(c => [c.file, c.lead])).toEqual([
      ["lib/a.ts", 1],
      ["lib/z.ts", 3],
    ]);
  });

  test("FO-35: one issue in two contentions is in BOTH rows, not merged", () => {
    // The row this correction turns on. Issue 2 contends with 1 over a.ts
    // and with 3 over z.ts; 1 and 3 contend over nothing. The first version
    // unioned all three and reported one group carrying both paths, which
    // told 1 it shared z.ts — a file it never declared.
    const out = contestedFiles([
      { id: 1, files: ["lib/a.ts"] },
      { id: 2, files: ["lib/a.ts", "lib/z.ts"] },
      { id: 3, files: ["lib/z.ts"] },
    ]);

    expect(out).toEqual([
      { file: "lib/a.ts", lead: 1, blocked: [2] },
      { file: "lib/z.ts", lead: 2, blocked: [3] },
    ]);
  });
});

describe("FO-40: the sentence an agent reads", () => {
  const GUARD = "lib/bash-write-guard.ts";
  const CORPUS = [
    { id: 1407, files: [GUARD] },
    { id: 1425, files: [GUARD, "lib/issue-create-override.ts"] },
    { id: 1600, files: ["lib/somewhere-else.ts"] },
  ];

  test("FO-40: it names the issue, the file, and the command that fixes it", () => {
    const note = overlapNote(bodyWith([GUARD]), CORPUS);

    expect(note).toContain("#1407");
    expect(note).toContain(GUARD);
    // A warning that does not name the remedy is a warning nobody can act
    // on — .claude/rules/config-access.md says this about UNMEASURED and it
    // is true of every channel this gate writes to.
    expect(note).toContain("--add-blocked-by 1407");
  });

  test("FO-41: a body colliding with nothing produces NO note", () => {
    const clear = bodyWith(["lib/nobody-else-touches-this.ts"]);

    expect(collisionsWith(clear, CORPUS)).toEqual([]);
    expect(overlapNote(clear, CORPUS)).toBeNull();
  });

  test("FO-42: a body declaring no files at all collides with nothing", () => {
    // Not "collides with everyone". The gate refuses a body with no file
    // section as MALFORMED long before this runs, so the only way here is a
    // section with prose in it — and prose is not a claim on a file.
    expect(overlapNote("no headings, just prose", CORPUS)).toBeNull();
  });

  test("FO-43: every colliding issue is named, not just the first", () => {
    const note = overlapNote(bodyWith([GUARD]), CORPUS);

    expect(note).toContain("#1407");
    expect(note).toContain("#1425");
    // And not the one that shares nothing with anybody.
    expect(note).not.toContain("#1600");
  });

  test("FO-45: a file reached only THROUGH another issue is not reported", () => {
    // The review finding this PR went a round on, as a case rather than a
    // sentence. #100 and the filing share nothing. They are joined only by
    // #200, which declares both — and the first version unioned all three
    // and told the filer they shared `lib/a.ts` with #100, offering
    // `--add-blocked-by 100` on the strength of it. A warning naming a file
    // the reader never wrote is how the channel stops being read.
    const indirect = [
      { id: 100, files: ["lib/a.ts"] },
      { id: 200, files: ["lib/a.ts", "lib/b.ts"] },
    ];
    const note = overlapNote(bodyWith(["lib/b.ts"]), indirect);

    expect(collisionsWith(bodyWith(["lib/b.ts"]), indirect)).toEqual([
      { id: 200, files: ["lib/b.ts"] },
    ]);
    expect(note).toContain("#200");
    expect(note, "#100 declares no file this filing declares").not.toContain("#100");
    expect(note, "and lib/a.ts is nobody's shared work here").not.toContain("lib/a.ts");
  });

  test("FO-46: the closing line counts the OPEN queue, with this body out of it", () => {
    const busy = [
      { id: 1355, files: [GUARD] },
      { id: 1407, files: [GUARD] },
      { id: 1425, files: [GUARD] },
    ];
    const note = overlapNote(bodyWith([GUARD]), busy)!;

    // Three, not four. The filing is not on the tracker yet, and a count
    // that included it would be reporting the reader back to themselves.
    expect(note).toContain("3 open issues on it");
    expect(note).toContain("#1355 is the oldest");
  });

  test("FO-47: a file only THIS filing and one other share gets no queue line", () => {
    const note = overlapNote(bodyWith([GUARD]), [{ id: 1407, files: [GUARD] }])!;

    // One open issue is not a queue. Saying "1 open issues on it" beside a
    // bullet that already named #1407 is the same fact twice, and a channel
    // that repeats itself is one people stop reading.
    expect(note).not.toContain("open issues on it");
    expect(note).toContain("#1407");
  });
});

describe("FO-50: what is NOT a path", () => {
  const paths = (...lines: string[]) => declaredFiles(`${FILES}\n\n${lines.join("\n")}\n`);

  test("FO-50: a version number is not a file", () => {
    // `/\.[A-Za-z0-9]+$/` accepted `2.0`, `v2.1` and `i.e`, which cut
    // against the bias declaredFiles declares: too few files is a warning
    // nobody gets, an invented one is a collision report against a file
    // that does not exist.
    expect(paths("- `2.0`", "- `v2.1`", "- `i.e`")).toEqual([]);
  });

  test("FO-51: a ROOT file is MISSED, and it is the deliberate cost", () => {
    // This row asserted the opposite until round four. `package.json` and
    // `AGENTS.md` are contested more often than most files under `lib/`, so
    // this is a real loss — taken because the alternative was a fourth
    // special case in a predicate that had already produced three rounds of
    // findings, and a predicate accumulating special cases is the
    // `stripHeredocs` shape from #1808.
    //
    // Buying them back needs the repository's own tracked-file list, which
    // this module cannot see. A second issue, not a fourth branch.
    expect(paths("- `package.json`", "- `AGENTS.md`")).toEqual([]);
  });

  test("FO-57: a dotted PRODUCT NAME is not a file", () => {
    // Round four's finding. Taking every backticked span on a line (round
    // three) widened the surface this arrived through: a sentence in the
    // files section mentioning `Node.js` yielded a file nobody declared.
    expect(paths("- `lib/a.ts` — needs `Node.js` 22, see `GitHub.com`")).toEqual(["lib/a.ts"]);
  });

  test("FO-58: a URL is not a file, even pointing at one", () => {
    // It has a separator and an extension, and it names a file in somebody
    // else's repository. Reporting it as contested here is a collision
    // against a path this tree does not have.
    expect(paths("- `https://github.com/o/r/blob/main/lib/a.ts`")).toEqual([]);
  });

  test("FO-55: a bullet naming two paths declares BOTH", () => {
    // Round three's finding. The reader took the first backticked span and
    // dropped the rest, silently, on a line that was perfectly clear —
    // within the under-read bias, but a different failure from the two
    // misses below and not one that bias was meant to excuse.
    expect(paths("- `lib/a.ts` and `test/a.test.ts`")).toEqual([
      "lib/a.ts",
      "test/a.test.ts",
    ]);
  });

  test("FO-56: a backticked span that is not a path drops, the one beside it stays", () => {
    // Taking every span cannot become taking every span UNCHECKED: the
    // per-candidate rule still runs on each.
    expect(paths("- `lib/a.ts`, roughly `2.0` worth of work")).toEqual(["lib/a.ts"]);
  });

  test("FO-53: `N/A` is not a file, and it is the likeliest wrong input there is", () => {
    // The files section is REQUIRED and `missingSections` demands content
    // under the heading, so `N/A` is exactly what somebody writes when they
    // have nothing to put there. Under the old "contains a slash" branch
    // every issue that wrote it collided with every other one — a warning
    // channel firing on its own placeholder.
    expect(paths("- `N/A`", "- `n/a`", "- `TBD/unknown`")).toEqual([]);
  });

  test("FO-54 CONTROL: a slashed path with an extension still reads", () => {
    // One axis against FO-53. Without it, a reader that rejects every
    // slashed token satisfies that row and the whole feature stops working.
    expect(paths("- `lib/a.ts`", "- `.github/workflows/ci.yml`")).toEqual([
      "lib/a.ts",
      ".github/workflows/ci.yml",
    ]);
  });

  test("FO-52: a root file with NO extension is MISSED, and that is declared", () => {
    // `Makefile` and `i.e` are the same shape to any rule this file could
    // hold. Asserted rather than left in a comment: an earlier version of
    // the docblock claimed `Makefile` was read while the code rejected it,
    // and a sentence a test cannot contradict is not a property.
    expect(paths("- `Makefile`")).toEqual([]);
  });
});

/**
 * #1976 / SC-2761: the what's-next report says which Ready issues and
 * promotion candidates collide on a file.
 *
 * Keyed by FILE, like `contestedFiles` — the correction this module already
 * went through, when a transitive grouping told two issues sharing nothing
 * that they shared work. Every issue in a row declares that row's path.
 */
describe("#1976 / SC-2761: fileOverlapGroups", () => {
  const issue = (number: number, paths: readonly string[] | null) => ({
    number,
    body: paths === null ? "No files section at all." : bodyWith(paths),
  });

  test("SC-2761: two issues naming the same file land in one row; disjoint ones in none", () => {
    const groups = fileOverlapGroups([issue(12, ["lib/a.ts"]), issue(34, ["lib/a.ts"]), issue(56, ["lib/b.ts"])]);
    expect(groups).toEqual([{ file: "lib/a.ts", lead: 12, blocked: [34] }]);
  });

  test("SC-2761: issues naming no files are never grouped, on an empty set or a missing section", () => {
    // The negative control the issue asks for: grouping on a shared EMPTY set
    // would tell two silent issues they collide.
    expect(fileOverlapGroups([issue(1, []), issue(2, []), issue(3, null), issue(4, null)])).toEqual([]);
  });

  test("the unit is a file: A and C sharing nothing are never put in one row through B", () => {
    const groups = fileOverlapGroups([issue(1, ["lib/a.ts"]), issue(2, ["lib/a.ts", "lib/b.ts"]), issue(3, ["lib/b.ts"])]);
    expect(groups).toEqual([
      { file: "lib/a.ts", lead: 1, blocked: [2] },
      { file: "lib/b.ts", lead: 2, blocked: [3] },
    ]);
  });

  test("overlapLines: one line per contested file, a clean line when none, nothing for a list of one", () => {
    const groups = fileOverlapGroups([issue(12, ["lib/a.ts"]), issue(34, ["lib/a.ts"])]);
    const lines = overlapLines(groups, 2);
    expect(lines.join("\n")).toContain("lib/a.ts: #12, #34");
    expect(overlapLines([], 3).join("\n")).toContain("No two of these name the same file");
    expect(overlapLines([], 1)).toEqual([]);
  });

  test("work-status prints the groups under START HERE and under PROMOTION CANDIDATES", () => {
    // Structural, because the report reads the live board. Both lists must
    // be fed through the one reading, or one heading silently goes without.
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "work-status.ts"), "utf-8");
    expect(src).toContain("fileOverlapGroups(readyNow)");
    expect(src).toContain("fileOverlapGroups(pickable)");
  });
});

/**
 * #3251 — the filing gate's overlap note reads an issue's files the way
 * work-status does: the body's, or else a trusted marked comment's.
 *
 * `asIssueFiles` is the corpus-to-files step both the gate and these cases
 * go through, so it is where "the body alone" used to be decided.
 */
describe("FO-80: asIssueFiles takes an issue's files through issueFilesReading", () => {
  const UNNAMED_BODY = `Something is wrong.\n\n${FILES}\n\nNot named yet — name the files before starting.\n`;
  const MARKED = ["<!-- rungate:files -->", "- `lib/cli-commands.ts`"].join("\n");
  const fromComment = (association: string, login = "someone", type = "User") => ({
    body: MARKED,
    author_association: association,
    user: { login, type },
    created_at: "2026-01-01T00:00:00Z",
  });

  test("FO-80: an issue naming no file in its body is read from a trusted marked comment", () => {
    const rows = [{ id: "20", body: UNNAMED_BODY, fileComments: [fromComment("OWNER")] }];
    expect(asIssueFiles(rows)).toEqual([{ id: 20, files: ["lib/cli-commands.ts"] }]);
    // and the note the gate prints follows from it
    expect(overlapNote(bodyWith(["lib/cli-commands.ts"]), asIssueFiles(rows))).toContain("#20");
  });

  test("FO-81 CONTROL: the same marker from an untrusted author is not read", () => {
    const rows = [{ id: "20", body: UNNAMED_BODY, fileComments: [fromComment("NONE", "drive-by")] }];
    expect(asIssueFiles(rows)).toEqual([]);
  });

  test("FO-82: a body that names files wins over a comment", () => {
    const rows = [{ id: "20", body: bodyWith(["lib/a.ts"]), fileComments: [fromComment("OWNER")] }];
    expect(asIssueFiles(rows)).toEqual([{ id: 20, files: ["lib/a.ts"] }]);
  });

  test("FO-83: rows with no comments read exactly as before", () => {
    expect(asIssueFiles([{ id: "7", body: bodyWith(["lib/a.ts"]) }, { id: "new", body: bodyWith(["lib/b.ts"]) }])).toEqual([
      { id: 7, files: ["lib/a.ts"] },
    ]);
  });
});

/**
 * #3251 — the mutant: dropping the shared comment read takes the issue back
 * out of `asIssueFiles`, and so out of the gate's overlap note. It is the one
 * site `issueFilesReading` reads comments through, so it removes work-status,
 * the gate and consumer-triage together.
 */
describe("FO-84: dropping the comment read removes the overlap note's comment source", () => {
  const ROOT = join(import.meta.dir, "..");
  const SRC = join(ROOT, "lib", "issue-file-overlap.ts");
  const ANCHOR = "const marked = filesFromComments(comments ?? []);";
  const DROPPED = "const marked = { files: null, ignored: [] as IgnoredMarker[] };";

  test("real: read. mutant: not read", async () => {
    const src = readFileSync(SRC, "utf-8");
    expect(src.split(ANCHOR).length - 1).toBe(1);
    const mutantSrc = src
      .replace(/from "\.\/([^"]+)"/g, (_m, name) => `from "${join(ROOT, "lib", `${name}.ts`)}"`)
      .replace(ANCHOR, DROPPED);
    const dir = mkdtempSync(join(tmpdir(), "issue-file-overlap-mutant-"));
    try {
      const path = join(dir, "issue-file-overlap.mutant.ts");
      writeFileSync(path, mutantSrc);
      const mutant = (await import(path)) as typeof import("../lib/issue-file-overlap");
      const rows = [
        {
          id: "20",
          body: `x\n\n${FILES}\n\nNot named yet.\n`,
          fileComments: [
            { body: "<!-- rungate:files -->\n- `lib/a.ts`\n", author_association: "OWNER", user: { login: "o", type: "User" }, created_at: "2026-01-01T00:00:00Z" },
          ],
        },
      ];
      expect(asIssueFiles(rows)).toEqual([{ id: 20, files: ["lib/a.ts"] }]);
      expect(mutant.asIssueFiles(rows)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * #3251 — the sites that read ANOTHER issue's files all go through
 * `issueFilesReading`. A new caller reading `declaredFiles(otherBody)` would
 * disagree with work-status about the same tracker and no behavioural case
 * would go red, so this asserts the property across the sites.
 */
describe("FO-85: no reader of another issue's files takes the body alone", () => {
  const ROOT = join(import.meta.dir, "..");
  test("lib/consumer-triage.ts does not name declaredFiles, under any alias", () => {
    expect(readFileSync(join(ROOT, "lib", "consumer-triage.ts"), "utf-8")).not.toContain("declaredFiles");
  });
  test("lib/issue-filing-gate.ts calls declaredFiles only on the filing's own body", () => {
    const calls = readFileSync(join(ROOT, "lib", "issue-filing-gate.ts"), "utf-8").match(/declaredFiles\([^)]*\)/g) ?? [];
    expect(calls).toEqual(["declaredFiles(finding.body)", "declaredFiles(finding.body)"]);
  });
  test("asIssueFiles does not call declaredFiles", () => {
    const src = readFileSync(join(ROOT, "lib", "issue-file-overlap.ts"), "utf-8");
    const body = src.slice(src.indexOf("export function asIssueFiles("), src.indexOf("export function collisionsWith("));
    expect(body).not.toContain("declaredFiles(");
  });
});

describe("#4165: daOwnedFilesNamed reads the DA-owned root files a Files section names", () => {
  const under = (...lines: string[]) => `Prose.\n\n${FILES}\n\n${lines.join("\n")}\n`;

  test("a name with a :line, a :from-to or no suffix is read, inside or outside backticks", () => {
    expect(
      daOwnedFilesNamed(
        under("- `SUCCESS.md:5` (the table)", "- PROJECT-STATE.md", "- `project-state.json:12-14`", "- lib/a.ts"),
      ),
    ).toEqual(["project-state.json", "PROJECT-STATE.md", "SUCCESS.md"]);
  });

  test("a name in prose outside the section does not count", () => {
    const body = `SUCCESS.md is DA-owned.\n\n${FILES}\n\n- \`lib/a.ts\`\n\n## How we will know\n\n- SUCCESS.md moves\n`;
    expect(daOwnedFilesNamed(body)).toEqual([]);
  });

  test("a path that merely ends in the name is not the root file, and case matters", () => {
    expect(daOwnedFilesNamed(under("- `test/fixtures/project-state.json`", "- `success.md`", "- `docs/SUCCESS.md`"))).toEqual([]);
  });

  test("a ./ prefix is still the root file; ../ and a deeper path are not", () => {
    expect(daOwnedFilesNamed(under("- `./SUCCESS.md:5`"))).toEqual(["SUCCESS.md"]);
    expect(daOwnedFilesNamed(under("- `../SUCCESS.md`", "- `docs/./SUCCESS.md`"))).toEqual([]);
  });

  test("a name inside a longer word is not read", () => {
    expect(daOwnedFilesNamed(under("- `MY-SUCCESS.md`", "- `SUCCESS.mdx`"))).toEqual([]);
  });

  test("#4143's Files section as filed (recorded 2026-12-09) answers [\"SUCCESS.md\"]", () => {
    const body = [
      "Claim 5: SUCCESS.md still checks Claim 5 with a run direct ship mode cannot produce.",
      "",
      FILES,
      "",
      "- `docs/adr/ADR-050-engine-phase-12-a-consumer-runs-the-current-rungate.md:5` (`updated:`), `:33-40` (Decisions 7-9) and `:42-50`.",
      "- `SUCCESS.md:5` (`updated:`) and `:61-62` (Claim 5's `Check:` sentence).",
      "",
      "## How we will know",
      "",
      "- `git grep -n projectRoot -- SUCCESS.md` prints nothing.",
    ].join("\n");
    expect(daOwnedFilesNamed(body)).toEqual(["SUCCESS.md"]);
  });
});

describe("#4165: a DA-owned file named only in a trusted marked comment is still seen", () => {
  const marked = (body: string) =>
    [{ body, user: { login: "rungate-bot" }, author_association: "OWNER", created_at: "2026-12-09T00:00:00Z" }] as any;
  const none = "## Files this will change\n\nNot named yet\n";

  test("./SUCCESS.md in a marked comment reads as SUCCESS.md and daOwnedAmong names it", () => {
    const r = issueFilesReading(none, marked("<!-- rungate:files -->\n- `./SUCCESS.md`\n- `lib/a.ts`"));
    expect(r.from).toBe("comment");
    expect(daOwnedAmong(r.files)).toEqual(["SUCCESS.md"]);
  });

  test("a bare root DA-owned name reads in a marked comment, next to another bare root name (#4193)", () => {
    for (const name of ["SUCCESS.md", "PROJECT-STATE.md", "project-state.json"]) {
      const r = issueFilesReading(none, marked(`<!-- rungate:files -->\n- ${name}\n- README.md`));
      expect(r.files).toEqual([name, "README.md"]);
      expect(daOwnedAmong(r.files)).toEqual([name]);
    }
  });

  test("a line suffix on a DA-owned name in a marked comment reads as the bare name, as in a body", () => {
    const r = issueFilesReading(
      none,
      marked("<!-- rungate:files -->\n- SUCCESS.md:5\n- `./project-state.json:12-14`\n- `docs/SUCCESS.md:5`\n- README.md:5"),
    );
    expect(r.files).toEqual(["SUCCESS.md", "project-state.json"]);
    expect(daOwnedAmong(r.files)).toEqual(["project-state.json", "SUCCESS.md"]);
  });

  test("an ordinary comment list names no DA-owned file (the case can fail)", () => {
    const r = issueFilesReading(none, marked("<!-- rungate:files -->\n- `lib/a.ts`"));
    expect(daOwnedAmong(r.files)).toEqual([]);
  });
});

describe("#4193: a marked comment's lines read a bare root name with an extension; prose keeps the slash rule", () => {
  const marked = (body: string) =>
    [{ body, user: { login: "rungate-bot" }, author_association: "OWNER", created_at: "2026-12-09T00:00:00Z" }] as any;
  const none = "## Files this will change\n\nNot named yet\n";

  test("a trusted marked comment listing SUCCESS.md yields SUCCESS.md, and README.md too", () => {
    const r = issueFilesReading(none, marked("<!-- rungate:files -->\n- SUCCESS.md\n- README.md\n- `lib/a.ts`"));
    expect(r.files).toEqual(["SUCCESS.md", "README.md", "lib/a.ts"]);
    expect(daOwnedAmong(r.files)).toEqual(["SUCCESS.md"]);
  });

  test("a prose line naming SUCCESS.md in a body's Files section is still not a path for declaredFiles", () => {
    expect(declaredFiles("## Files this will change\n\nSee SUCCESS.md for the rule.\n- README.md\n")).toEqual([]);
  });

  test("a prose line in a marked comment (more than one word, no list item) is not read", () => {
    const r = issueFilesReading(none, marked("<!-- rungate:files -->\n- see SUCCESS.md for why\n- lib/a.ts"));
    expect(r.files).toEqual(["lib/a.ts"]);
  });

  test("an extension-less or URL bare word in a marked line still reads nothing", () => {
    const r = issueFilesReading(none, marked("<!-- rungate:files -->\n- Makefile\n- https://x.io/a.md\n- e.g."));
    expect(r.files).toEqual([]);
  });

  test("two cards whose marked comments both name README.md collide on it", () => {
    const issue = (number: number): any => ({
      number,
      body: none,
      fileComments: marked("<!-- rungate:files -->\n- README.md"),
    });
    expect(fileOverlapGroups([issue(1), issue(2)]).map(c => c.file)).toEqual(["README.md"]);
  });
});
