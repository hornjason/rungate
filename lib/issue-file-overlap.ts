/**
 * #1743 — two issues editing the same file both sit in the pickable set with
 * nothing saying so.
 *
 * ## The measurement
 *
 * Over the 20 open issues carrying no milestone on 2026-11-03: 16 declare at
 * least one file, and there are 10 overlapping pairs — among them a cluster of
 * four, #1407, #1425, #1585 and #1355, all rewriting one file. Hand four
 * agents the unblocked, unassigned set and four of them collide. Rule 2 in
 * `AGENTS.md` already makes every issue name its files; nothing reads them.
 *
 * ## A conflict is not a dependency, and the edge is a borrowed primitive
 *
 * 20 of the 23 milestone-less issues are genuinely unblocked, and inventing an
 * ordering for them would make the board lie about what is pickable — which is
 * exactly why `lib/issue-shape.ts` leaves the *Blocked by* field optional. What
 * these issues have is a file conflict. `blocked by` is the output only because
 * it is the one primitive GitHub gives us for *not these two at once*, and the
 * note this file composes says so in words rather than filing the edge itself.
 *
 * **Nothing here blocks a filing.** The gate appends a note; a human or an
 * agent decides. A warning that refused would turn every second issue about a
 * busy file into an argument with a tool.
 *
 * ## Where the heading comes from
 *
 * `lib/issue-shape.ts`, and nowhere else. Spelling the file-list heading here
 * as well would be *two deciders that agree* from
 * `.claude/rules/checks-must-be-able-to-fail.md`: a mutation of either would
 * leave the other holding every case up, and both would read as covered.
 * `FO-10` in `test/issue-file-overlap.test.ts` asserts the string is absent
 * from this source.
 */

import { ISSUE_SECTIONS, headingFor, headingOccurrencesOf } from "./issue-shape";
import { readFences } from "./markdown-fence";
import { DA_OWNED_STATE } from "./project-state-derivation";
import { TRUSTED_ASSOCIATIONS, WORKFLOW_BOT_LOGIN, workflowBotAuthored } from "./github";

/** An issue reduced to the thing this file reasons about. */
export interface IssueFiles {
  readonly id: number;
  readonly files: readonly string[];
}

/** One file, and the open issues contending for it. */
export interface FileContention {
  /** The path they all declare. */
  readonly file: string;
  /** The issue to do FIRST. Lowest number, so a re-run names the same one. */
  readonly lead: number;
  /** The rest, ascending — the ones a `blocked by` edge would point at. */
  readonly blocked: readonly number[];
}

const FILES_SECTION = ISSUE_SECTIONS.find(s => s.id === "files");

if (FILES_SECTION === undefined) {
  // Loud at import rather than an empty reading at call time. A section id the
  // decider no longer knows is a decision somebody made; it must not surface
  // as "no issue declares any file", which is indistinguishable from a quiet
  // board.
  throw new Error("lib/issue-file-overlap.ts: lib/issue-shape.ts declares no `files` section");
}

const FILES_HEADING = headingFor(FILES_SECTION);

/**
 * The paths an issue body declares, in the order it declares them.
 *
 * Reads ONLY the section the decider names, and stops at the next heading: the
 * sections either side are prose about the change, and a census that runs past
 * its own boundary grows a population nobody declared.
 *
 * **The direction this is allowed to be wrong in is toward reading FEWER
 * files.** A path it misses costs a warning nobody gets. A path it invents —
 * a word out of a sentence — costs a collision report against a file that does
 * not exist, which is how a warning channel becomes noise people skip. So a
 * candidate must be a single word that looks like a path.
 */
export function declaredFiles(body: string): string[] {
  const out: string[] = [];
  for (const line of filesSectionLines(body)) {
    for (const path of pathsOnLine(line)) if (!out.includes(path)) out.push(path);
  }
  return out;
}

/**
 * The DA-owned root files (`DA_OWNED_STATE`, #296) a line under the files
 * heading names — #4165. `declaredFiles` cannot see them: it keeps only a word
 * with a `/`, and all three sit at the root.
 *
 * A name counts as a whole word: not after a path character (so
 * `test/fixtures/project-state.json` and `docs/SUCCESS.md` are other files) and
 * not before a word character (`SUCCESS.mdx`), with or without a `:<line>` or
 * `:<from>-<to>` suffix, inside or outside backticks. Exact and case-sensitive.
 * Reads only the files section, so a name in prose elsewhere does not count.
 * Answers in `DA_OWNED_STATE` order, once each.
 */
export function daOwnedFilesNamed(body: string): string[] {
  const lines = filesSectionLines(body);
  return DA_OWNED_STATE.filter(name => {
    // `./SUCCESS.md` is the root file too; `docs/SUCCESS.md` and `../SUCCESS.md` are not.
    const re = new RegExp(`(?:(?<![\\w./-])|(?<=(?<![\\w./-])\\./))${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-]|\\.\\w)`);
    return lines.some(line => re.test(line));
  });
}

/**
 * The DA-owned root files (#296) among an already-read file list — #4165. The
 * list may come from a trusted marked comment (`./SUCCESS.md` reads as
 * `SUCCESS.md`), which `daOwnedFilesNamed` cannot see because it reads the body.
 */
export function daOwnedAmong(files: readonly string[]): string[] {
  return DA_OWNED_STATE.filter(name => files.includes(name));
}

/** The lines under the file-list heading, outside any fenced block. */
function filesSectionLines(body: string): string[] {
  const at = headingOccurrencesOf(body, FILES_HEADING)[0];
  if (at === undefined) return [];

  // Read over the whole body, so the heading line's own index is where the
  // section starts; `~~~` fences too (#2130).
  const lines = body.split("\n");
  const { roles } = readFences(lines);
  const headingLine = body.slice(0, at).split("\n").length - 1;
  const out: string[] = [];
  for (let i = headingLine + 1; i < lines.length; i++) {
    if (roles[i] !== "prose") continue;
    if (/^#{1,6}\s+\S/.test(lines[i]!)) break; // the next section
    out.push(lines[i]!);
  }
  return out;
}

/**
 * The path a list line names, or null when the line is prose.
 *
 * A path is **a single word containing a `/` and ending in an alphabetic
 * extension of two to five characters**, and every backticked span on the line
 * is offered to that rule rather than only the first.
 *
 * ## The separator is there because four rounds of review said so
 *
 * Three of this PR's five review rounds asked one question — *which token is a
 * path* — and each found a token the then-current rule let through:
 *
 * | round | token | what was admitting it |
 * |---|---|---|
 * | 1 | `2.0`, `v2.1`, `i.e` | any dotted word counted |
 * | 2 | `N/A` | a `/` alone counted, with nothing else checked |
 * | 4 | `Node.js`, `GitHub.com` | an extension alone counted |
 *
 * Round 2's `N/A` was the costly one: the files section is REQUIRED and
 * `missingSections` demands content under the heading, so *N/A* is exactly
 * what somebody writes when they have nothing to put there, and every issue
 * that wrote it collided with every other one.
 *
 * Rounds 1 and 2 were repaired by widening and narrowing one predicate, and
 * round 4 arrived on the half the last repair had loosened. `AGENTS.md` rule 5
 * says stop repairing at the third round and re-scope, so: **a path needs both
 * halves — a separator AND an extension — and the class is closed.** There is
 * no third shape left for a fifth token to arrive through. The alternative was
 * a fourth special case, and a predicate accumulating special cases is the
 * `stripHeredocs` shape from #1808, which cost four rounds before it was
 * deleted.
 *
 * ## What this MISSES, said out loud
 *
 * - **Every root file, outside a marked comment** (#4193: a marked comment's
 *   list lines read a root name with an extension, `README.md`; prose and a
 *   body's Files section do not) — `package.json`, `AGENTS.md`, `CLAUDE.md`. The
 *   deliberate cost of the separator, and the one real loss: those files are
 *   contested often. Buying them back needs a mechanism rather than a
 *   heuristic — the repository's own tracked-file list, which this module
 *   cannot see and should not grow a repo handle for at round five. That is a
 *   second issue, not a fourth branch.
 * - An extension-less file — `Makefile`, `lib/issue-shape` — and a dotfile
 *   like `.gitignore`.
 * - A URL is rejected outright on `://`, so a link to a file in another
 *   repository is not read as a file in this one.
 *
 * `FO-52` and `FO-57` assert the misses rather than leaving them in prose,
 * because an earlier version of this comment claimed `Makefile` was read while
 * the code rejected it.
 *
 * Every one of those is the direction `declaredFiles` declares two paragraphs
 * up: this reader may read too few files, never a file that does not exist. A
 * missed path costs a warning nobody gets; an invented one costs a collision
 * report against a file that is not there, which is how the channel becomes
 * noise people skip.
 */
function pathsOnLine(line: string, bareRootNames = false): string[] {
  const bare = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim();
  const quoted = [...bare.matchAll(/`([^`]+)`/g)].map(m => m[1].trim());
  const candidates = quoted.length > 0 ? quoted : [bare];

  // A DA-owned root name with a `:<line>` or `:<from>-<to>` suffix reads as the
  // bare name, as `daOwnedFilesNamed` reads the same line in a body (#4165).
  const unsuffixed = (c: string): string => {
    const bareName = c.replace(/^\.\//, "").replace(/:\d+(?:-\d+)?$/, "");
    return DA_OWNED_STATE.includes(bareName) ? bareName : c;
  };

  return candidates
    .map(unsuffixed)
    .filter(c => isPath(c, bareRootNames))
    .map(c => c.replace(/^\.\//, ""));
}

/**
 * One word, containing a `/`, ending in an alphabetic extension.
 *
 * **A repo-relative path, and nothing else.** The separator is the whole of
 * the rule that was missing. See `pathsOnLine` for why it is here rather than
 * a fourth special case.
 */
function isPath(candidate: string, bareRootNames = false): boolean {
  if (candidate === "" || /\s/.test(candidate)) return false;
  if (candidate.includes("://")) return false; // a URL, not a file
  // The three DA-owned root files (#296) sit at the root, so they have no `/`;
  // every other bare name stays unread in prose, so no other collision reading
  // changes (#4165). A marked comment's list lines are meant to be paths, so
  // `markedFiles` alone passes `bareRootNames` and reads a root name with an
  // extension (`README.md`) too (#4193).
  if (!candidate.includes("/") && !bareRootNames) return DA_OWNED_STATE.includes(candidate);
  // A letter, then anything but `/`, then a dot and two to five letters at the
  // end: all of it lies in the last segment, and the extension is the only dot
  // with nothing but letters after it. Read in two steps because the single
  // pattern rescans the segment from every letter (js/polynomial-redos, #3643).
  const segment = candidate.slice(candidate.lastIndexOf("/") + 1);
  const ext = /\.[A-Za-z]{2,5}$/.exec(segment);
  return ext !== null && /[A-Za-z]/.test(segment.slice(0, ext.index));
}

/**
 * The paths both issues declare, in the first one's order.
 *
 * Exact paths. Deliberately no stem matching between a source file and its
 * test: they are edited together constantly and by the SAME issue, so treating
 * them as one file would make nearly every pair collide and the warning would
 * be worth nothing.
 */
export function sharedFiles(a: readonly string[], b: readonly string[]): string[] {
  return a.filter(p => b.includes(p));
}

/**
 * Every file more than one of these issues declares, lowest lead first.
 *
 * **The unit is a FILE, and that is the correction this went through.** The
 * first version clustered ISSUES by transitive union: two issues sharing
 * nothing directly landed in one group when both collided with a third, and
 * the group then carried the union of everyone's contested paths. Reported to
 * a reader it over-claimed — #100 on `lib/a.ts` and a filing on `lib/b.ts`
 * were told they shared work, on the strength of a #200 that declares both.
 *
 * A file is the thing two issues actually contend for, so it is the thing this
 * reading is keyed on. Every id in a row declares that row's path. There is
 * nothing left to over-claim with, and the union-find went with it.
 *
 * `lead` is the LOWEST number, which is the oldest issue and the one the rest
 * queue behind. Stable by construction: a reading whose lead moved between
 * runs would hand out a different set of edges each time and the board would
 * churn.
 */
export function contestedFiles(issues: readonly IssueFiles[]): FileContention[] {
  const by = new Map<string, number[]>();
  for (const issue of issues) {
    for (const path of new Set(issue.files)) {
      by.set(path, [...(by.get(path) ?? []), issue.id]);
    }
  }

  return [...by.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([file, ids]) => {
      const sorted = [...ids].sort((a, b) => a - b);
      return { file, lead: sorted[0], blocked: sorted.slice(1) };
    })
    .sort((a, b) => a.lead - b.lead || a.file.localeCompare(b.file));
}

/**
 * #3192 — the marker a comment carries when it names an issue's files.
 *
 * `criterion-successor` files issues whose files section reads "Not named
 * yet", and naming them in the body afterwards is a hand edit the engine's
 * done-condition forbids. A comment is allowed; this is how one is read. The
 * marker sits on a line of its own, outside any fence, and the bullet list
 * under it is the list.
 */
export const FILES_MARKER = "<!-- rungate:files -->";

/** A REST issue comment, reduced to what the file reading needs. */
export interface IssueComment {
  readonly body?: string | null;
  readonly author_association?: string | null;
  readonly user?: { readonly login?: string | null; readonly type?: string | null } | null;
  readonly created_at?: string | null;
}

/** A marked comment that was NOT read, and whose it was. */
export interface IgnoredMarker {
  readonly login: string;
  readonly association: string;
}

/** An issue's file list, and where it came from. */
export interface IssueFilesReading {
  readonly files: string[];
  /** `body` wins when it names any file; `none` when neither names one. */
  readonly from: "body" | "comment" | "none";
  /** Marked comments by untrusted authors — said, never silently dropped. */
  readonly ignored: readonly IgnoredMarker[];
}

/** An issue as the collision readings take it: a body, and maybe its comments. */
export interface IssueWithFiles {
  readonly number: number;
  readonly body?: string | null;
  /** Comments read for the file marker. Absent means none were read. */
  readonly fileComments?: readonly IssueComment[];
}

/**
 * Whose marked comment is read: `TRUSTED_ASSOCIATIONS` and the workflow bot,
 * both from `lib/github.ts` rather than a fifth copy. Everybody else's is
 * ignored and reported — a file list decides which work may start beside
 * which, so a drive-by commenter must not be able to steer it. The bot's
 * association reads `NONE` (27 of the latest 100 comments on this repository,
 * read 2026-12-01), so it is trusted by login AND account type, never by
 * either alone, and no other `[bot]` is.
 */
function isTrustedAuthor(c: IssueComment): boolean {
  if (TRUSTED_ASSOCIATIONS.has(c.author_association ?? "")) return true;
  return workflowBotAuthored({ authorLogin: c.user?.login ?? "", authorType: c.user?.type ?? "" });
}

/**
 * The paths a comment's marked list names, or null when it carries no marker.
 *
 * The list is the run of list lines straight under the marker — blank lines
 * before it are skipped, and the first line that is not a list item ends it,
 * so a second list further down ("out of scope: …") is not read. The same
 * direction `declaredFiles` is allowed to be wrong in: toward fewer files. A
 * marker quoted inside a fence is documentation, not a marker.
 */
function markedFiles(body: string): string[] | null {
  const lines = body.split("\n");
  const { roles } = readFences(lines);
  const at = lines.findIndex((l, i) => roles[i] === "prose" && l.trim() === FILES_MARKER);
  if (at === -1) return null;
  const out: string[] = [];
  let i = at + 1;
  while (i < lines.length && roles[i] === "prose" && lines[i]!.trim() === "") i++;
  for (; i < lines.length; i++) {
    if (roles[i] !== "prose" || !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i]!)) break;
    for (const path of pathsOnLine(lines[i]!, true)) if (!out.includes(path)) out.push(path);
  }
  return out;
}

/**
 * The newest trusted marked comment's paths, and every untrusted marker seen.
 *
 * Newest by `created_at`, not by array position: the REST list is oldest
 * first today, and a reading that leaned on that would flip silently if a
 * caller ever sorted. A trusted marker naming nothing is still the newest
 * word — it clears the list rather than falling back to an older one.
 */
function filesFromComments(comments: readonly IssueComment[]): {
  files: string[] | null;
  ignored: IgnoredMarker[];
} {
  const ignored: IgnoredMarker[] = [];
  let newest: { files: string[]; at: string } | null = null;
  for (const c of comments) {
    const files = markedFiles(c.body ?? "");
    if (files === null) continue;
    if (!isTrustedAuthor(c)) {
      ignored.push({ login: c.user?.login ?? "(unknown)", association: c.author_association ?? "(none)" });
      continue;
    }
    // `>=`, so of two stamped alike the later in the list wins.
    const at = c.created_at ?? "";
    if (newest === null || at >= newest.at) newest = { files, at };
  }
  return { files: newest?.files ?? null, ignored };
}

/**
 * An issue's file list: the body's, or else the newest trusted marked comment's.
 *
 * **The body wins** whenever it names a file, so every existing issue reads
 * exactly as it did before #3192, and its comments are not consulted at all.
 */
export function issueFilesReading(
  body: string | null | undefined,
  comments: readonly IssueComment[] | undefined,
): IssueFilesReading {
  const fromBody = declaredFiles(body ?? "");
  if (fromBody.length > 0) return { files: fromBody, from: "body", ignored: [] };
  const marked = filesFromComments(comments ?? []);
  if (marked.files === null || marked.files.length === 0) {
    return { files: [], from: "none", ignored: marked.ignored };
  }
  return { files: marked.files, from: "comment", ignored: marked.ignored };
}

/**
 * Whether an issue's comments are worth a request. Not when the body names a
 * file — the body wins — and not when GitHub counts zero comments. A MISSING
 * count reads as "maybe", so a field nobody sent is never taken for zero.
 */
export function needsCommentRead(issue: { readonly body?: string | null; readonly comments?: number | null }): boolean {
  if (declaredFiles(issue.body ?? "").length > 0) return false;
  return issue.comments == null || issue.comments > 0;
}

/**
 * Read the comments of every issue in these lists that `needsCommentRead`
 * picks, once per issue, and attach them as `fileComments`.
 *
 * Takes the LISTS, not one list: work-status prints collision rows for the
 * Ready lane and for the pickable set, and an assigned Ready issue is in the
 * first and not the second — feeding only one would read the other from
 * bodies alone while looking wired. Writes onto the issue objects, and onto every
 * object carrying the same number, so every list holding an issue sees the
 * same comments; the caller's objects must be its own copies.
 */
export async function attachFileComments(
  lists: readonly (readonly { number: number; body?: string | null; comments?: number | null; fileComments?: readonly IssueComment[] }[])[],
  read: (issue: number) => Promise<readonly IssueComment[]>,
): Promise<void> {
  // One request per issue number, but every copy of that number gets the
  // comments: a caller holding the same issue as two objects (a spread copy)
  // must not have one list read from its body alone.
  const reads = new Map<number, readonly IssueComment[]>();
  for (const list of lists) {
    for (const issue of list) {
      if (!needsCommentRead(issue)) continue;
      let comments = reads.get(issue.number);
      if (comments === undefined) {
        comments = await read(issue.number);
        reads.set(issue.number, comments);
      }
      issue.fileComments = comments;
    }
  }
}

/**
 * The lines that say a marked comment was ignored, one per comment, so an
 * issue missing from the rows because its list came from the wrong author
 * reads as that and not as an issue that names nothing.
 */
export function markerLines(issues: readonly IssueWithFiles[]): string[] {
  const out: string[] = [];
  for (const i of issues) {
    for (const m of issueFilesReading(i.body, i.fileComments).ignored) {
      out.push(
        `  #${i.number}: ignored a ${FILES_MARKER} comment by ${m.login} (${m.association}) — ` +
          `only ${[...TRUSTED_ASSOCIATIONS].join(", ")} or ${WORKFLOW_BOT_LOGIN} may name an issue's files`,
      );
    }
  }
  return out;
}

/**
 * Which of these issues contend for a file — #1976, SC-2761.
 *
 * What `scripts/work-status.ts` prints under START HERE and PROMOTION
 * CANDIDATES, so the page says which of the startable issues can run at once.
 * `contestedFiles` over `issueFilesReading`: the body's list, or a trusted
 * marked comment's when the body names none (#3192), and one decider of
 * contention, keyed by FILE for the reason that function records. An issue
 * naming no files is in no row, so two silent issues are never grouped on a
 * shared empty set.
 */
export function fileOverlapGroups(issues: readonly IssueWithFiles[]): FileContention[] {
  return contestedFiles(issues.map(i => ({ id: i.number, files: issueFilesReading(i.body, i.fileComments).files })));
}

/**
 * The lines the report prints for one list of `listed` issues. Nothing for a
 * list of one, which cannot collide with itself; a clean line when nothing is
 * contested, so "no collisions" is said rather than left as silence.
 */
export function overlapLines(groups: readonly FileContention[], listed: number): string[] {
  if (listed < 2) return [];
  if (groups.length === 0) {
    return ["  No two of these name the same file, so any of them can run at once."];
  }
  return [
    "  Collide on a file (start one per row, not two):",
    ...groups.map(g => `    ${g.file}: #${[g.lead, ...g.blocked].join(", #")}`),
  ];
}

/**
 * Corpus rows as the thing this file reasons about.
 *
 * Takes the structural shape rather than importing `Finding`, so the direction
 * of the dependency stays one way: `lib/issue-filing-gate.ts` reads this file,
 * and this file knows nothing about the gate.
 *
 * **A row whose id is not a number is dropped, not coerced.** The corpus also
 * carries in-command siblings keyed by position and the `new` marker for an
 * unfiled finding, and `Number("new")` is `NaN` — an id that would print as
 * `#NaN` in a warning and point at nothing.
 */
export function asIssueFiles(
  rows: readonly { id: string; body: string; fileComments?: readonly IssueComment[] }[],
): IssueFiles[] {
  const out: IssueFiles[] = [];
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    // `issueFilesReading`, never the body-only reader: the body's list,
    // or else a trusted marked comment's (#3251), the reading work-status
    // and board-ready take, so the three agree about one tracker.
    const { files } = issueFilesReading(row.body, row.fileComments);
    if (files.length > 0) out.push({ id, files });
  }
  return out;
}

/**
 * The open issues this body shares a file with, and WHICH files, ascending.
 *
 * **DIRECT overlap, and the word is load-bearing.** The first version ran the
 * body through a transitive clustering with the rest and reported the group it
 * landed in, on the argument that everything in a contested set costs the same
 * to pick up. The review of this PR showed that argument is false, with a case
 * I had written no test for:
 *
 *     #100 declares lib/a.ts
 *     #200 declares lib/a.ts AND lib/b.ts
 *     the filing declares lib/b.ts
 *
 * One group, transitively — and the note then told the filer they shared
 * `lib/a.ts` with #100, which neither of them is true of, and offered
 * `--add-blocked-by 100` on that basis. A warning that names a file the reader
 * never wrote is the fastest way to teach them to skip the channel. `FO-45`
 * and `FG-229` are that case.
 *
 * Transitivity is still right for the question `contestedFiles` answers —
 * *what does the pickable set look like* — because there every id in a row
 * declares that row's path. It is wrong for *what does THIS body collide
 * with*, and those are two questions.
 */
export function collisionsWith(body: string, corpus: readonly IssueFiles[]): IssueFiles[] {
  const mine = declaredFiles(body);
  if (mine.length === 0) return [];

  return corpus
    .map(issue => ({ id: issue.id, files: sharedFiles(mine, issue.files) }))
    .filter(hit => hit.files.length > 0)
    .sort((a, b) => a.id - b.id);
}

/**
 * The note an agent reads when the body they are filing collides, or null.
 *
 * Null rather than an empty string: `lib/issue-filing-gate.ts` joins its
 * notes, so an empty one is blank space in a refusal nobody can account for,
 * and a channel that always has something in it is a channel people skip.
 *
 * **Every path printed here is one the filing itself declared**, and it is
 * attributed to an issue that declared it too — `collisionsWith` carries the
 * intersection rather than either side's whole list, so there is nothing for
 * this function to over-claim with.
 *
 * It names the remedy. A warning that does not say what to type is a warning
 * nobody can act on — `.claude/rules/config-access.md` makes that point about
 * UNMEASURED and it is true of every channel this gate writes to.
 *
 * The closing line is `contestedFiles` over the OPEN corpus alone, with this
 * body nowhere in it: a file two or more issues already contend for is a queue
 * the filer is joining, not a pair they are forming, and the oldest is the one
 * the rest go behind. `FO-46` pins the count at three where four issues would
 * be the tempting number.
 */
export function overlapNote(body: string, corpus: readonly IssueFiles[]): string | null {
  const collisions = collisionsWith(body, corpus);
  if (collisions.length === 0) return null;

  const flags = collisions.map(c => `--add-blocked-by ${c.id}`).join(" ");
  const mine = new Set(collisions.flatMap(c => c.files));
  const queues = contestedFiles(corpus)
    .filter(c => mine.has(c.file))
    .map(
      c =>
        `\`${c.file}\` already has ${c.blocked.length + 1} open issues on it — ` +
        `#${c.lead} is the oldest.`,
    );

  return [
    `**${plural(collisions.length)} already open ${collisions.length === 1 ? "names" : "name"} ` +
      "a file this one names:**",
    "",
    ...collisions.map(c => `- #${c.id} — ${c.files.map(f => `\`${f}\``).join(", ")}`),
    ...(queues.length > 0 ? ["", ...queues] : []),
    "",
    "Two sessions editing one file, with nothing on the tracker saying so, is",
    "the conflict this is warning about — it is NOT a dependency, and the board",
    "should not grow an ordering nobody meant. Order them only if you do:",
    "",
    `    gh issue edit <this issue> ${flags}`,
  ].join("\n");
}

function plural(n: number): string {
  return n === 1 ? "An issue" : `${n} issues`;
}
