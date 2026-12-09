/**
 * #3192 — an issue's file list, read from a marked comment, so the collision
 * rows see it without a hand edit to the body.
 *
 * `criterion-successor` files Convergence issues whose files section reads
 * "Not named yet". work-status's "Collide on a file" rows read issue BODIES
 * only, so a lane that names its files in a comment — which is allowed — was
 * invisible to the collision check, and naming them in the body is the hand
 * edit the engine's done-condition forbids. Two "new command" slices collided
 * on `lib/cli-commands.ts` that way (#3121, #3123).
 *
 * What must hold, each as a case below:
 *
 * - a TRUSTED author's marked comment puts an issue with no body files into
 *   the rows;
 * - the same comment from an UNTRUSTED author does not, and the reading says
 *   it was ignored rather than going quiet;
 * - a body that names files wins, so every existing issue reads as before;
 * - dropping the comment read — the mutant, built from the real source —
 *   takes the fixture issue back out of the rows.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { ISSUE_SECTIONS, headingFor } from "../lib/issue-shape";
import {
  FILES_MARKER,
  type IssueComment,
  attachFileComments,
  fileOverlapGroups,
  issueFilesReading,
  markerLines,
  needsCommentRead,
  overlapLines,
} from "../lib/issue-file-overlap";

const ROOT = join(import.meta.dir, "..");
const LIB_SRC = join(ROOT, "lib", "issue-file-overlap.ts");
const FILES = headingFor(ISSUE_SECTIONS.find(s => s.id === "files")!);

/** A body with a files section that names these paths. */
const bodyWith = (paths: readonly string[]) =>
  `Something is wrong.\n\n${FILES}\n\n${paths.map(p => `- \`${p}\``).join("\n")}\n`;

/** The body `criterion-successor` files: the section is there, and names nothing. */
const UNNAMED = `Something is wrong.\n\n${FILES}\n\nNot named yet — name the files before starting.\n`;

const marked = (paths: readonly string[]) =>
  `Named by the lane.\n\n${FILES_MARKER}\n${paths.map(p => `- \`${p}\``).join("\n")}\n`;

const comment = (
  body: string,
  association: string,
  login = "someone",
  createdAt = "2026-01-01T00:00:00Z",
  type = "User",
): IssueComment => ({ body, author_association: association, user: { login, type }, created_at: createdAt });

/** #10 names the file in its body; #20 names it only in a comment. */
const pair = (comments: readonly IssueComment[]) => [
  { number: 10, body: bodyWith(["lib/cli-commands.ts"]) },
  { number: 20, body: UNNAMED, fileComments: comments },
];

describe("#3192: a trusted marked comment names an issue's files", () => {
  for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
    test(`an issue with no body files and a ${association}'s marked comment lands in the collision rows`, () => {
      const groups = fileOverlapGroups(pair([comment(marked(["lib/cli-commands.ts"]), association)]));
      expect(groups).toEqual([{ file: "lib/cli-commands.ts", lead: 10, blocked: [20] }]);
      expect(overlapLines(groups, 2).join("\n")).toContain("lib/cli-commands.ts: #10, #20");
    });
  }

  test("the repository's workflow bot is trusted, though GitHub reports its association as NONE", () => {
    // Measured on this repository: 27 of the latest 100 comments are
    // `github-actions[bot]`, type `Bot`, association `NONE`. Trusting by
    // association alone would ignore every comment a workflow writes.
    const bot = comment(marked(["lib/cli-commands.ts"]), "NONE", "github-actions[bot]", undefined, "Bot");
    expect(fileOverlapGroups(pair([bot]))).toEqual([{ file: "lib/cli-commands.ts", lead: 10, blocked: [20] }]);
  });

  test("the reading says where the files came from", () => {
    const r = issueFilesReading(UNNAMED, [comment(marked(["lib/a.ts", "test/a.test.ts"]), "OWNER")]);
    expect(r).toEqual({ files: ["lib/a.ts", "test/a.test.ts"], from: "comment", ignored: [] });
  });
});

describe("#3192: an untrusted author's marker is ignored, and the reading says so", () => {
  for (const association of ["NONE", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN"]) {
    test(`the same marker from a ${association} does not land in the rows`, () => {
      const groups = fileOverlapGroups(pair([comment(marked(["lib/cli-commands.ts"]), association, "drive-by")]));
      expect(groups).toEqual([]);
    });
  }

  test("another app's bot is not the workflow bot, though it is a Bot with association NONE", () => {
    // Trusting any `Bot` would let every installed app steer the collision rows.
    const renovate = comment(marked(["lib/cli-commands.ts"]), "NONE", "renovate[bot]", undefined, "Bot");
    expect(fileOverlapGroups(pair([renovate]))).toEqual([]);
    expect(issueFilesReading(UNNAMED, [renovate]).ignored).toEqual([{ login: "renovate[bot]", association: "NONE" }]);
  });

  test("a User spelling the bot's login is not the bot", () => {
    // GitHub reserves `[bot]` logins for apps, so this cannot be created —
    // asserted anyway, so the trust rule reads both fields and not one.
    const fake = comment(marked(["lib/cli-commands.ts"]), "NONE", "github-actions[bot]", undefined, "User");
    expect(fileOverlapGroups(pair([fake]))).toEqual([]);
  });

  test("the ignored marker is named, by author and association, and printed", () => {
    const r = issueFilesReading(UNNAMED, [comment(marked(["lib/cli-commands.ts"]), "NONE", "drive-by")]);
    expect(r.files).toEqual([]);
    expect(r.from).toBe("none");
    expect(r.ignored).toEqual([{ login: "drive-by", association: "NONE" }]);

    const lines = markerLines([{ number: 20, body: UNNAMED, fileComments: [
      comment(marked(["lib/cli-commands.ts"]), "NONE", "drive-by"),
    ] }]).join("\n");
    expect(lines).toContain("#20");
    expect(lines).toContain("drive-by (NONE)");
    expect(lines).toContain("ignored");
  });

  test("a trusted list is still read beside an untrusted one, and only the untrusted is reported", () => {
    const r = issueFilesReading(UNNAMED, [
      comment(marked(["lib/a.ts"]), "OWNER", "owner", "2026-01-01T00:00:00Z"),
      comment(marked(["lib/evil.ts"]), "NONE", "drive-by", "2026-01-02T00:00:00Z"),
    ]);
    expect(r.files).toEqual(["lib/a.ts"]);
    expect(r.ignored).toEqual([{ login: "drive-by", association: "NONE" }]);
  });

  test("nothing is printed for an issue with no ignored marker", () => {
    expect(markerLines([{ number: 20, body: UNNAMED, fileComments: [comment(marked(["lib/a.ts"]), "OWNER")] }]))
      .toEqual([]);
  });
});

describe("#3192: which comment, and when the body wins", () => {
  test("a body that names files wins, so existing issues read as they do now", () => {
    const r = issueFilesReading(bodyWith(["lib/a.ts"]), [comment(marked(["lib/b.ts"]), "OWNER")]);
    expect(r).toEqual({ files: ["lib/a.ts"], from: "body", ignored: [] });
  });

  test("the NEWEST trusted marked comment is the reading, whatever order the comments arrive in", () => {
    const older = comment(marked(["lib/old.ts"]), "OWNER", "a", "2026-01-01T00:00:00Z");
    const newer = comment(marked(["lib/new.ts"]), "COLLABORATOR", "b", "2026-01-03T00:00:00Z");
    expect(issueFilesReading(UNNAMED, [older, newer]).files).toEqual(["lib/new.ts"]);
    expect(issueFilesReading(UNNAMED, [newer, older]).files).toEqual(["lib/new.ts"]);
  });

  test("a comment without the marker names nothing, however path-like its words", () => {
    const r = issueFilesReading(UNNAMED, [comment("I think this touches `lib/a.ts`.\n- `lib/b.ts`\n", "OWNER")]);
    expect(r).toEqual({ files: [], from: "none", ignored: [] });
  });

  test("a marker quoted inside a code fence is not a marker", () => {
    // The list sits OUTSIDE the fence, below it: a reader that found the
    // marker without asking whether it was fenced would read that list, so
    // this case fails on that reader and not only on the fence's own lines.
    const quoted = `To name files, write the marker:\n\n\`\`\`\n${FILES_MARKER}\n\`\`\`\n\n- \`lib/a.ts\`\n`;
    expect(issueFilesReading(UNNAMED, [comment(quoted, "OWNER")]).files).toEqual([]);
    // Not a marker at all, so it is not the newest word: a later comment
    // QUOTING the marker does not clear an earlier real list...
    const real = comment(marked(["lib/real.ts"]), "OWNER", "a", "2026-01-01T00:00:00Z");
    const later = comment(quoted, "OWNER", "b", "2026-01-02T00:00:00Z");
    expect(issueFilesReading(UNNAMED, [real, later]).files).toEqual(["lib/real.ts"]);
    // ...and a drive-by quoting it is not reported as an ignored marker.
    expect(issueFilesReading(UNNAMED, [comment(quoted, "NONE", "drive-by")]).ignored).toEqual([]);
  });

  test("only the list under the marker is read, up to the next heading", () => {
    const body = `${FILES_MARKER}\n- \`lib/a.ts\`\n- \`lib/b.ts\`\n\n## Notes\n- \`lib/not-this.ts\`\n`;
    expect(issueFilesReading(UNNAMED, [comment(body, "OWNER")]).files).toEqual(["lib/a.ts", "lib/b.ts"]);
  });

  test("the list ends at its first non-list line, so a second list further down is not read", () => {
    // The review's case: an "out of scope" list below the marked one would
    // otherwise collide on a file the lane said it will NOT change.
    const body = `${FILES_MARKER}\n- \`lib/a.ts\`\n\nOut of scope, left for later:\n- \`lib/b.ts\`\n`;
    expect(issueFilesReading(UNNAMED, [comment(body, "OWNER")]).files).toEqual(["lib/a.ts"]);
    // Blank lines between the marker and the list are skipped, not an end.
    expect(issueFilesReading(UNNAMED, [comment(`${FILES_MARKER}\n\n- \`lib/a.ts\`\n`, "OWNER")]).files)
      .toEqual(["lib/a.ts"]);
  });

  test("comments are read only for an issue whose body names no files and that has comments", () => {
    expect(needsCommentRead({ body: UNNAMED, comments: 2 })).toBe(true);
    expect(needsCommentRead({ body: bodyWith(["lib/a.ts"]), comments: 2 })).toBe(false);
    expect(needsCommentRead({ body: UNNAMED, comments: 0 })).toBe(false);
    // No count is not a zero count: read, rather than skip on a missing field.
    expect(needsCommentRead({ body: UNNAMED })).toBe(true);
  });
});

/**
 * The mutant: the real module with its comment read dropped.
 *
 * Built from the source on every run, so it cannot drift from what ships.
 * The two relative imports are rewritten to absolute paths, so the copy in a
 * scratch directory resolves them — a mutant that died on module resolution
 * would throw rather than return rows, and read as a refusal on the merits.
 */
describe("#3192: dropping the comment read takes the fixture issue out of the rows", () => {
  const ANCHOR = "const marked = filesFromComments(comments ?? []);";
  const DROPPED = "const marked = { files: null, ignored: [] as IgnoredMarker[] };";

  test("the comment read is one site, so one mutation removes all of it", () => {
    const src = readFileSync(LIB_SRC, "utf-8");
    expect(src.split(ANCHOR).length - 1).toBe(1);
    expect(src.split("filesFromComments(").length - 1).toBe(2); // the definition and the one call
  });

  test("real: in the rows. mutant: out of them", async () => {
    const src = readFileSync(LIB_SRC, "utf-8");
    const relative = [...src.matchAll(/from "\.\/([^"]+)"/g)].map(m => m[1]);
    expect(relative.sort()).toEqual(["github", "issue-shape", "markdown-fence", "project-state-derivation"]);

    const mutantSrc = src
      .replace(/from "\.\/([^"]+)"/g, (_m, name) => `from "${join(ROOT, "lib", `${name}.ts`)}"`)
      .replace(ANCHOR, DROPPED);
    expect(mutantSrc).not.toContain(ANCHOR);

    const dir = mkdtempSync(join(tmpdir(), "work-status-marked-files-mutant-"));
    try {
      const path = join(dir, "issue-file-overlap.mutant.ts");
      writeFileSync(path, mutantSrc);
      const mutant = (await import(path)) as typeof import("../lib/issue-file-overlap");
      const fixture = pair([comment(marked(["lib/cli-commands.ts"]), "OWNER")]);

      expect(fileOverlapGroups(fixture)).toEqual([{ file: "lib/cli-commands.ts", lead: 10, blocked: [20] }]);
      expect(mutant.fileOverlapGroups(fixture)).toEqual([]);
      // The mutant still reads bodies: it is the comment read that went, not the module.
      expect(mutant.fileOverlapGroups([fixture[0]!, { number: 30, body: bodyWith(["lib/cli-commands.ts"]) }]))
        .toEqual([{ file: "lib/cli-commands.ts", lead: 10, blocked: [30] }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#3192: attachFileComments reads each list's issues, once, only where it must", () => {
  const issue = (number: number, body: string, comments?: number) =>
    ({ number, body, comments }) as { number: number; body: string; comments?: number; fileComments?: readonly IssueComment[] };

  test("an issue in EITHER list is read; one in both is read once; a body with files or no comments is not", async () => {
    // #1 is Ready but assigned, so it is in the Ready list and NOT the
    // pickable one: feeding only the pickable list would leave START HERE
    // reading it from its body alone.
    const readyOnly = issue(1, UNNAMED, 1);
    const both = issue(2, UNNAMED, 3);
    const pickOnly = issue(3, UNNAMED, 2);
    const named = issue(4, bodyWith(["lib/a.ts"]), 5);
    const silent = issue(5, UNNAMED, 0);
    const readyNow = [readyOnly, both];
    const pickable = [both, pickOnly, named, silent];

    const asked: number[] = [];
    await attachFileComments([readyNow, pickable], async n => {
      asked.push(n);
      return [comment(marked([`lib/f${n}.ts`]), "OWNER")];
    });

    expect(asked).toEqual([1, 2, 3]);
    expect(readyOnly.fileComments).toHaveLength(1);
    expect(named.fileComments).toBeUndefined();
    expect(silent.fileComments).toBeUndefined();
    // Both lists see the comments, because they hold the same objects.
    expect(fileOverlapGroups([readyOnly, { number: 9, body: bodyWith(["lib/f1.ts"]) }]))
      .toEqual([{ file: "lib/f1.ts", lead: 1, blocked: [9] }]);
  });

  test("a second copy of the same number gets the comments too, from one request", async () => {
    const a = issue(7, UNNAMED, 1);
    const copy = { ...a };
    const asked: number[] = [];
    await attachFileComments([[a], [copy]], async n => {
      asked.push(n);
      return [comment(marked(["lib/f7.ts"]), "OWNER")];
    });

    expect(asked).toEqual([7]);
    expect(copy.fileComments).toHaveLength(1);
  });
});

describe("#3192: work-status feeds the comments to both collision readings", () => {
  // The call site is structural, because the report reads the live tracker;
  // what the call does is the behavioural case above.
  const src = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");

  test("both lists go to attachFileComments, through the comments endpoint, before either reading", () => {
    // #4165: pickable is read first, so the DA-owned hold sees a marked comment;
    // the Ready lane follows. Each list once.
    const rest = "n => restAll(`repos/${REPO}/issues/${n}/comments`));";
    for (const list of ["pickable", "readyNow"]) {
      const call = `await attachFileComments([${list}], ${rest}`;
      expect(src.split(call).length - 1).toBe(1);
      expect(src.indexOf(call)).toBeLessThan(src.indexOf(`fileOverlapGroups(${list})`));
    }
    expect(src.indexOf("await attachFileComments([pickable]")).toBeLessThan(src.indexOf("workStatusCandidates("));
  });

  test("both lists are read through the comments, and both print what was ignored", () => {
    expect(src).toContain("fileOverlapGroups(readyNow)");
    expect(src).toContain("fileOverlapGroups(pickable)");
    expect(src).toContain("markerLines(readyNow)");
    expect(src).toContain("markerLines(pickable)");
  });
});
