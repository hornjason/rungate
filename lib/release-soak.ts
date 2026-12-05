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
    if (c.id === f.id && !holdsVersion.has(path)) continue;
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
export function soakMerges(git: Git, candidateTag: string, mainRef: string): number {
  const wf = (ref: string) => git(["rev-parse", `${ref}:${WORKFLOWS_DIR}`]).toString("utf-8").trim();
  const want = wf(candidateTag);
  const commits = git(["rev-list", "--first-parent", "--parents", `${candidateTag}..${mainRef}`])
    .toString("utf-8")
    .split("\n")
    .filter(Boolean);
  let n = 0;
  for (const line of commits) {
    const parent = line.split(" ")[1];
    if (parent === undefined) continue; // a root commit has nothing it merged onto
    if (wf(parent) === want) n++;
  }
  return n;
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
): string | null {
  if (distTagFor(finalVersion) === "next") return null;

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
  if (merges < SOAK_MERGES_REQUIRED) {
    return (
      `${candidateTag} has soaked ${merges} of ${SOAK_MERGES_REQUIRED} pull requests merged into ${mainRef} ` +
      `while ${mainRef}'s workflows were its own (ADR-036 decision 4). Merge more, then promote.`
    );
  }
  return null;
}
