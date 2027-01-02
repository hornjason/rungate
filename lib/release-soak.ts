/**
 * A final release refuses unless it is a soaked candidate's tree (ADR-036 row 4, #3593).
 *
 * ADR-036 decisions 3 and 4: the final is the last release candidate's commit
 * with the version rewritten and nothing else, and a candidate has soaked when
 * three pull requests merged into `main` while `main`'s workflows were the
 * candidate's own. This file decides both from git. It holds no process
 * spawn of its own: every read goes through the `Git` function the caller
 * passes, so `scripts/release-guard.ts` is the only trigger and a test can
 * hand it a scratch repository.
 *
 * What the count cannot see (ADR-036 decision 4): it counts first-parent
 * commits on main, not pull requests, so a direct push would count (main
 * accepts none today); a merge labelled
 * `ai-review-override` counts though no review ran, and no run is judged green
 * or red beyond the required checks every merge already passed.
 */

import { distTagFor } from "./release-preflight";
import { fastPathEvidence, type ReviewEvidence } from "./release-review-evidence";
import { lineCommentProvenance } from "./scaffold/owned-files";

/** The one stamp writer the scaffold uses for `.github/workflows/*.yml` (#722): reused, so the guard and the generator cannot disagree. */
const WORKFLOW_STAMP = lineCommentProvenance("#");

/**
 * Runs `git <args>` in the repository under test and returns stdout. Throws on
 * an exit code not in `okCodes` (default `[0]`): `git grep` exits 1 for "no
 * match", which is an answer, and every other failure is not.
 */
export type Git = (args: string[], okCodes?: number[]) => Buffer;

/** ADR-036 decision 4: "the smallest count that is more than one sampled draw". */
export const SOAK_MERGES_REQUIRED = 3;

/**
 * ADR-036 amendment 2027-01-02 (#5468): a normal-kind final also passes when this many hours
 * have passed since the candidate's own merge into `main` (the tag-to-merge gap is not counted) with
 * `main`'s `.github/workflows/` untouched since.
 * Twelve: a busy soak finishes in 3-17 h. A daily cron on main lands inside a 12 h window about half the time; the rest rests on step 4b's required rehearsal run.
 */
export const SOAK_WINDOW_HOURS = 12;

/**
 * ADR-036 amendment (#5256): the count a release needs when every path it changed is review
 * tooling and the evidence proves that merge ran the candidate's reviewer. One merge that
 * exercised the new reviewer, proven, is read as stronger than three that merely landed.
 */
export const SOAK_MERGES_FAST = 1;

/**
 * The closed list of review tooling: the AI Review sources and their tests. Every other
 * path, `package.json`'s dependencies, `lib/scaffold/steps.ts` and any non-review workflow
 * included, makes a release a normal one. Anchored, so `lib/not-ai-review-x.ts` is not in it.
 */
const REVIEW_TOOLING_PATHS: RegExp[] = [
  /^lib\/ai-review-[^/]*\.ts$/,
  /^lib\/scaffold\/ai-review-[^/]*\.ts$/,
  /^scripts\/ai-review-[^/]*\.ts$/,
  /^\.github\/workflows\/ai-review[^/]*\.yml$/,
  /^\.claude\/ai-review-surface-ratchet\.json$/,
  /^evals\/ai-review-control\/.+$/,
  /^test\/ai-review-[^/]*\.test\.ts$/,
  /^test\/fixtures\/ai-review-[^/]*\/.+$/,
];

/** What the reviewer loads from the base branch: a change after the candidate moves the conventions its merges were judged under. */
const REVIEW_CONVENTION_FILES = /^((REVIEW|CLAUDE|AGENTS)\.md|\.claude\/rules\/.+\.md)$/;

export function isReviewToolingPath(path: string): boolean {
  return REVIEW_TOOLING_PATHS.some((re) => re.test(path));
}

/** The one path whose tree differs by design: RELEASING.md step 3 rewrites its standing line. */
const STANDING_FILE = "SUCCESS.md";
const STANDING_LINE = /^- \*\*Distribution standing \(/;
const WORKFLOWS_DIR = ".github/workflows";

interface Parsed {
  major: number;
  minor: number;
  patch: number;
  rc: number | null;
}

/** `1.2.3` → rc null; `1.2.3-rc.4` → rc 4; any other prerelease → null (not a candidate). */
function parse(version: string): Parsed | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(version);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], rc: m[4] === undefined ? null : +m[4] };
}

/**
 * The last candidate a final may be promoted from: the highest `vX.Y.P-rc.N`
 * among `tags` with the final's MAJOR.MINOR and `P` no greater than the
 * final's patch (decision 5 allows a re-cut under a later patch of the same
 * MAJOR.MINOR). Null when there is none.
 */
export function lastCandidate(finalVersion: string, tags: string[]): string | null {
  const fin = parse(finalVersion);
  if (!fin || fin.rc !== null) return null;
  let best: { tag: string; p: Parsed } | null = null;
  for (const tag of tags) {
    if (!tag.startsWith("v")) continue;
    const p = parse(tag.slice(1));
    if (!p || p.rc === null) continue;
    if (p.major !== fin.major || p.minor !== fin.minor || p.patch > fin.patch) continue;
    if (best === null || p.patch > best.p.patch || (p.patch === best.p.patch && p.rc > best.p.rc!)) {
      best = { tag, p };
    }
  }
  return best ? best.tag : null;
}

/** The candidate's contents with its version replaced by the final's: what the final's file must equal. */
function rewritten(candidate: Buffer, from: string, to: string): string {
  // latin1 is byte-transparent, so a binary file that happens to hold the
  // version string is rewritten and compared exactly like text.
  return candidate.toString("latin1").split(from).join(to);
}

/** The text with its standing lines removed, and how many there were: exactly one line may change, never be added or dropped. */
function withoutStandingLine(text: string): { rest: string; removed: number } {
  const lines = text.split("\n");
  const kept = lines.filter((l) => !STANDING_LINE.test(l));
  return { rest: kept.join("\n"), removed: lines.length - kept.length };
}

function sameModuloStandingLine(want: string, have: string): boolean {
  const w = withoutStandingLine(want);
  const h = withoutStandingLine(have);
  return w.rest === h.rest && w.removed === h.removed;
}

/**
 * `text` (latin1-decoded bytes) re-stamped as the scaffold stamps it: the digest is
 * over the UTF-8 text (lib/scaffold/workflow-census.ts reads workflows as utf-8), and
 * every real workflow holds a non-ASCII character, so hashing the latin1 string
 * would give a different stamp for all of them. Bytes that are not valid UTF-8
 * decode lossily and re-encode to different bytes, so such a file never matches.
 */
function restamped(text: string): string {
  const utf8 = Buffer.from(text, "latin1").toString("utf-8");
  return Buffer.from(WORKFLOW_STAMP.stamp(utf8), "utf-8").toString("latin1");
}

/**
 * `have` is `want`, or, for a managed workflow, `want` re-stamped: `scaffold . --fix`
 * (RELEASING.md step 3) recomputes line 1's `# generated-sha:` from the rewritten
 * text, so the final differs from the candidate by that line too (#3768). Only the
 * exact stamp the generator gives `want`'s body is accepted; a body change, a
 * dropped stamp or any other value on that line is still a difference.
 */
function sameFile(path: string, want: string, have: string): boolean {
  if (want === have) return true;
  // The candidate must have carried a stamp: `stamp` adds one to a bare text, and a
  // final that gained a line the candidate lacked is not the candidate's tree.
  return (
    path.startsWith(`${WORKFLOWS_DIR}/`) &&
    WORKFLOW_STAMP.declared(want) !== null &&
    restamped(want) === have
  );
}

interface Entry {
  mode: string;
  id: string;
}

/** `path → mode and blob id` for every file in `ref`'s tree. */
function blobs(git: Git, ref: string): Map<string, Entry> {
  const out = new Map<string, Entry>();
  const raw = git(["ls-tree", "-r", "-z", ref]).toString("latin1");
  for (const rec of raw.split("\0")) {
    if (rec === "") continue;
    // "<mode> <type> <id>\t<path>"
    const tab = rec.indexOf("\t");
    const [mode, , id] = rec.slice(0, tab).split(" ");
    out.set(rec.slice(tab + 1), { mode, id });
  }
  return out;
}

/**
 * Every path where `finalRef`'s tree is not `candidateRef`'s with
 * `candidateVersion` replaced by `finalVersion`. Empty means the final is the
 * soaked tree. A path in one tree and not the other is a difference.
 */
export function treeDifferences(
  git: Git,
  candidateRef: string,
  finalRef: string,
  candidateVersion: string,
  finalVersion: string,
  // soakKind compares two releases, not a candidate with its own final: a file both
  // trees hold as the same blob is unchanged, whatever version it names.
  opts: { sameBlobIsSame?: boolean } = {},
): string[] {
  const cand = blobs(git, candidateRef);
  const fin = blobs(git, finalRef);
  // A file holding the candidate's version must be read even when both trees
  // carry the same blob: the final should have had it rewritten. One grep names
  // them all, so the common case (same blob, no version in it) costs no read.
  const holdsVersion = new Set(
    git(["grep", "-l", "-z", "-a", "-F", "-e", candidateVersion, candidateRef], [0, 1])
      .toString("latin1")
      .split("\0")
      .filter(Boolean)
      .map((l) => l.slice(candidateRef.length + 1)),
  );
  const bad: string[] = [];
  for (const path of new Set([...cand.keys(), ...fin.keys()])) {
    const c = cand.get(path);
    const f = fin.get(path);
    if (c === undefined || f === undefined) {
      bad.push(path);
      continue;
    }
    // A mode is part of the tree: a chmod keeps the blob and changes what runs.
    if (c.mode !== f.mode) {
      bad.push(path);
      continue;
    }
    if (c.id === f.id && (opts.sameBlobIsSame === true || !holdsVersion.has(path))) continue;
    const want = rewritten(git(["cat-file", "blob", c.id]), candidateVersion, finalVersion);
    const have = git(["cat-file", "blob", f.id]).toString("latin1");
    if (path === STANDING_FILE ? !sameModuloStandingLine(want, have) : !sameFile(path, want, have)) {
      bad.push(path);
    }
  }
  return bad.sort();
}

/**
 * Commits on `mainRef`'s first-parent line after the candidate tag whose parent's
 * `.github/workflows/` is byte-identical to the tag's: the merges that ran on
 * the candidate's own workflows (decision 4). A merge after a generator change
 * has regenerated the workflows does not count, whatever its pins say.
 */
export function soakMergeShas(git: Git, candidateTag: string, mainRef: string): string[] {
  const wf = (ref: string) => git(["rev-parse", `${ref}:${WORKFLOWS_DIR}`]).toString("utf-8").trim();
  const want = wf(candidateTag);
  const commits = git(["rev-list", "--first-parent", "--parents", `${candidateTag}..${mainRef}`])
    .toString("utf-8")
    .split("\n")
    .filter(Boolean);
  const shas: string[] = [];
  for (const line of commits) {
    const [sha, parent] = line.split(" ");
    if (parent === undefined) continue; // a root commit has nothing it merged onto
    if (wf(parent) === want) shas.push(sha);
  }
  return shas;
}

export function soakMerges(git: Git, candidateTag: string, mainRef: string): number {
  return soakMergeShas(git, candidateTag, mainRef).length;
}

/** What the clock window reads for a candidate: hours since it reached main, and the first commit that changed the workflows. */
export interface SoakWindow {
  passed: boolean;
  elapsedHours: number;
  /** The first first-parent commit of `mainRef`, from the candidate's arrival, whose `.github/workflows/` tree differs from the tag's; null when none does. */
  workflowChange: string | null;
  /** Why the clock reads nothing (a tag dated in the future or before its own commit); null when it reads. */
  clockFault: string | null;
}

/**
 * The window rule (ADR-036 amendment 2027-01-02, #5468): `SOAK_WINDOW_HOURS` have passed since the
 * candidate reached `mainRef` (its own merge into it, or the tag commit when the tag is on `mainRef`'s first-parent line) AND, from that arrival, no first-parent commit changed
 * `.github/workflows/` from the tag's tree. A tree compare on the line `soakMergeShas` counts, so a change put
 * back inside the window still ends it, a merge cannot hide one, and the candidate's own merge does not end its
 * own window. The start is a committer time (`%ct`), never the tag's `creatordate`, which is read only to refuse a
 * tag dated in the future or before its own commit; `nowSeconds` is the
 * caller's clock, never a value a worker types. A time git cannot give throws: the caller refuses.
 */
export function soakWindow(git: Git, candidateTag: string, mainRef: string, nowSeconds: number): SoakWindow {
  const tagSeconds = Number(git(["for-each-ref", "--format=%(creatordate:unix)", `refs/tags/${candidateTag}`]).toString("utf-8").trim());
  const commitSeconds = Number(git(["log", "-1", "--format=%ct", `${candidateTag}^{commit}`]).toString("utf-8").trim());
  if (!Number.isFinite(tagSeconds) || tagSeconds <= 0 || !Number.isFinite(commitSeconds) || commitSeconds <= 0) {
    throw new Error(`could not read the time of ${candidateTag}`);
  }
  // A tree compare, the way the merge count reads: the window starts at the oldest first-parent commit of
  // `mainRef` that has the tag in its ancestry (the candidate's own merge into main, or the first commit after a
  // tag on main's line), and every commit from there on must keep the tag's `.github/workflows/` tree. A path
  // log would list the candidate's own merge, which changes the pins against its first parent, and git's
  // pathspec simplification would hide or show it by accident.
  const wfTree = (ref: string) => git(["rev-parse", `${ref}:${WORKFLOWS_DIR}`]).toString("utf-8").trim();
  const want = wfTree(candidateTag);
  const descended = new Set(git(["rev-list", "--ancestry-path", `${candidateTag}..${mainRef}`]).toString("utf-8").split("\n").filter(Boolean));
  const line = git(["rev-list", "--first-parent", `${candidateTag}..${mainRef}`]).toString("utf-8").split("\n").filter(Boolean).reverse();
  const arrived = line.filter((s) => descended.has(s));
  // The clock starts when the candidate arrives on main: its own merge's committer time (GitHub's clock), or the
  // tag's commit when the tag is on main's line, however much follows it. Never the tag's creatordate, which the
  // tagging machine sets and which leaves the tag-to-merge gap uncounted.
  // A tag on main's own line starts at the tag commit: the first commit after it is later work, not the arrival.
  const onMainsLine = arrived.length > 0 && git(["rev-parse", `${arrived[0]}^`]).toString("utf-8").trim() === git(["rev-parse", `${candidateTag}^{commit}`]).toString("utf-8").trim();
  const startSeconds = arrived.length > 0 && !onMainsLine ? Number(git(["log", "-1", "--format=%ct", arrived[0]]).toString("utf-8").trim()) : commitSeconds;
  if (!Number.isFinite(startSeconds) || startSeconds <= 0) throw new Error(`could not read the time ${candidateTag} reached ${mainRef}`);
  const elapsedHours = (nowSeconds - startSeconds) / 3600;
  let workflowChange: string | null = null;
  for (const sha of arrived) {
    if (wfTree(sha) !== want) {
      workflowChange = git(["log", "-1", "--format=%h %s", sha]).toString("utf-8").trim();
      break;
    }
  }
  const clockFault =
    elapsedHours < 0 || nowSeconds < tagSeconds ? `${candidateTag} is dated in the future of this clock` :
    tagSeconds < commitSeconds ? `${candidateTag} is dated before its own commit` :
    null;
  return {
    passed: clockFault === null && workflowChange === null && elapsedHours >= SOAK_WINDOW_HOURS,
    elapsedHours,
    workflowChange,
    clockFault,
  };
}

/**
 * The refusal for a final release, or null. A prerelease is never refused here:
 * it is the candidate. Anything git cannot answer throws, and the caller turns
 * the throw into a refusal, because a gate that could not read the history has
 * not found the tree sound.
 */
export function soakRefusal(
  git: Git,
  finalVersion: string,
  finalRef: string,
  mainRef: string,
  kind: SoakKind = { kind: "normal", why: "" },
  nowSeconds?: number,
  onPass?: (line: string) => void,
): string | null {
  if (distTagFor(finalVersion) === "next") return null;
  const required = kind.kind === "fast" ? SOAK_MERGES_FAST : SOAK_MERGES_REQUIRED;

  const tags = git(["tag", "--list", "v*-rc.*"]).toString("utf-8").split("\n").filter(Boolean);
  const candidateTag = lastCandidate(finalVersion, tags);
  if (candidateTag === null) {
    return (
      `${finalVersion} is a final release and no release candidate v${finalVersion.replace(/\.\d+$/, "")}.*-rc.N ` +
      `exists to promote. Cut a candidate first (ADR-036): a final is a soaked candidate's tree.`
    );
  }
  const candidateVersion = candidateTag.slice(1);

  const different = treeDifferences(git, candidateTag, finalRef, candidateVersion, finalVersion);
  if (different.length > 0) {
    const shown = different.slice(0, 10).join(", ") + (different.length > 10 ? `, and ${different.length - 10} more` : "");
    return (
      `${finalVersion}'s tree is not ${candidateTag}'s with only the version changed: ${shown}. ` +
      `Work merged during a soak goes into the next candidate, not this final (ADR-036 decision 3).`
    );
  }

  // The tag is on main when it is its own merge base with main. Read this way,
  // an unreadable ref THROWS (the guard says it could not read the history)
  // instead of reading as "not on main", which `--is-ancestor` exit codes
  // cannot tell apart through this interface.
  const tagCommit = git(["rev-parse", `${candidateTag}^{commit}`]).toString("utf-8").trim();
  const base = git(["merge-base", candidateTag, mainRef]).toString("utf-8").trim();
  if (base !== tagCommit) {
    return `${candidateTag} is not on ${mainRef}, so no merge can be counted against it as a soak.`;
  }
  const merges = soakMerges(git, candidateTag, mainRef);
  if (merges >= required) return null;
  const short =
    `${candidateTag} has soaked ${merges} of ${required} pull requests merged into ${mainRef} ` +
    `while ${mainRef}'s workflows were its own (ADR-036 decision 4). Merge more, then promote.`;
  // The clock window is the normal kind's second way through (ADR-036 amendment 2027-01-02, #5468).
  // The fast kind keeps its own evidence rule; no clock from the caller is no window.
  if (kind.kind !== "normal" || nowSeconds === undefined) return short;
  const window = soakWindow(git, candidateTag, mainRef, nowSeconds);
  if (window.passed) {
    onPass?.(`soak: passed by the window (${window.elapsedHours.toFixed(1)} h of ${SOAK_WINDOW_HOURS} h since ${candidateTag}, ${mainRef}'s workflows unchanged; ${merges} of ${required} merges)`);
    return null;
  }
  const why =
    window.clockFault !== null ? window.clockFault :
    window.workflowChange !== null ? `${mainRef} changed .github/workflows/ after the tag (${window.workflowChange}), which ends the window` :
    `${window.elapsedHours.toFixed(1)} of ${SOAK_WINDOW_HOURS} h have passed`;
  return `${short} Or wait for the ${SOAK_WINDOW_HOURS} h window: ${why}.`;
}

/** The kind of soak a final is held to (ADR-036 amendment, #5256): `normal` carries why it is not fast. */
export type SoakKind = { kind: "fast" } | { kind: "normal"; why: string };

/** The release a candidate's diff is read against: the highest final tag below the candidate's MAJOR.MINOR.PATCH. */
export function previousFinalTag(candidateVersion: string, tags: string[]): string | null {
  const cand = parse(candidateVersion);
  if (!cand) return null;
  let best: { tag: string; p: Parsed } | null = null;
  for (const tag of tags) {
    if (!tag.startsWith("v")) continue;
    const p = parse(tag.slice(1));
    if (!p || p.rc !== null) continue;
    const below =
      p.major !== cand.major ? p.major < cand.major :
      p.minor !== cand.minor ? p.minor < cand.minor :
      p.patch < cand.patch;
    if (!below) continue;
    if (
      best === null ||
      p.major > best.p.major ||
      (p.major === best.p.major && (p.minor > best.p.minor || (p.minor === best.p.minor && p.patch > best.p.patch)))
    ) {
      best = { tag, p };
    }
  }
  return best ? best.tag : null;
}

/**
 * Which kind of soak `finalVersion` is held to. Fast needs, all of: a previous final to read
 * the candidate's diff against; every path that differs, once the version is rewritten (the
 * way `treeDifferences` reads a final), in the review-tooling list; and `evidence` proving
 * the counted merges ran the candidate's reviewer. Anything git or the evidence reader
 * cannot answer is `normal`: this function never throws, and never grants fast on a doubt.
 */
export async function soakKind(
  git: Git,
  finalVersion: string,
  mainRef: string,
  evidence?: ReviewEvidence,
): Promise<SoakKind> {
  const normal = (why: string): SoakKind => ({ kind: "normal", why });
  if (distTagFor(finalVersion) === "next") return normal("a prerelease is the candidate");
  let candidateTag: string | null;
  let previous: string | null;
  try {
    const tags = git(["tag", "--list", "v*"]).toString("utf-8").split("\n").filter(Boolean);
    candidateTag = lastCandidate(finalVersion, tags.filter((t) => t.includes("-rc.")));
    if (candidateTag === null) return normal("no candidate tag");
    previous = previousFinalTag(candidateTag.slice(1).replace(/-rc\.\d+$/, ""), tags);
    if (previous === null) return normal("no previous final tag to read the diff against");
  } catch (e) {
    return normal(`tags unreadable: ${(e as Error).message}`);
  }
  let outOfScope: string[];
  try {
    outOfScope = treeDifferences(git, previous, candidateTag, previous.slice(1), candidateTag.slice(1), { sameBlobIsSame: true })
      .filter((p) => !isReviewToolingPath(p));
  } catch (e) {
    return normal(`diff unreadable: ${(e as Error).message}`);
  }
  if (outOfScope.length > 0) return normal(`out of scope: ${outOfScope[0]}`);

  if (evidence === undefined) return normal("no review evidence: no reader was given");
  let why: string | null;
  try {
    // A counted merge must have run the candidate's reviewer: a review-tooling change
    // landing on main after the candidate means later merges ran a different one.
    const moved = git(["log", "-m", "--no-renames", "--name-only", "--format=", "-z", `${candidateTag}..${mainRef}`])
      .toString("utf-8")
      .split("\0")
      .filter((p) => p !== "" && (isReviewToolingPath(p) || REVIEW_CONVENTION_FILES.test(p)));
    if (moved.length > 0) return normal(`review tooling changed after the candidate: ${moved[0]}`);
    const merges = soakMergeShas(git, candidateTag, mainRef);
    const sha = git(["rev-parse", `${candidateTag}^{commit}`]).toString("utf-8").trim();
    why = await fastPathEvidence(evidence, merges, sha, SOAK_MERGES_FAST, {
      isTooling: (p) => isReviewToolingPath(p) || REVIEW_CONVENTION_FILES.test(p),
      // A merge commit's own diff against its first parent, which the plain log above does not show.
      mergePaths: (mergeSha) =>
        git(["diff", "--no-renames", "--name-only", "-z", `${mergeSha}^1`, mergeSha]).toString("utf-8").split("\0").filter((p) => p !== ""),
    });
  } catch (e) {
    why = `merges unreadable: ${(e as Error).message}`;
  }
  return why === null ? { kind: "fast" } : normal(`no review evidence: ${why}`);
}

/** The line the guard prints for the kind it judged (the amendment's `soak:` line). */
export function soakLine(kind: SoakKind): string {
  return kind.kind === "fast"
    ? `soak: review-tooling fast path (${SOAK_MERGES_FAST} of ${SOAK_MERGES_FAST})`
    : `soak: normal (${SOAK_MERGES_REQUIRED} of ${SOAK_MERGES_REQUIRED}; ${kind.why})`;
}
