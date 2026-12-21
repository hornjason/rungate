/**
 * Who is writing which files right now, DECLARED rather than detected (#1413).
 *
 * `.github/workflows/ai-review.yml` is generated from
 * `lib/scaffold/ai-review-step.ts`, so every pull request that changes review
 * behaviour touches both, and therefore conflicts with every other such pull
 * request by construction. On 2026-10-23 #1370 went DIRTY five times in three
 * hours, #1387 rebased four times, and a fourth agent declined to open a pull
 * request at all. Every one of those conflicts had the same three-step
 * resolution: take `origin/main`'s copy, re-run the generator, confirm the
 * second `--fix` pass reports unchanged. A conflict whose resolution is always
 * identical is not a conflict. It is a missing lock.
 *
 * ## Why this is a declaration and not a detector
 *
 * Measured on this machine before any of it was written, and both results
 * killed the obvious implementation:
 *
 *  - `find -newermt '-6 hours'` silently matches nothing here. It returned
 *    empty against a file modified four seconds earlier. `-newer <ref>` works.
 *  - Even working, mtime cannot separate an edit from a checkout. `git
 *    worktree add` bumps every mtime, so a sweep returned 36,939 "recently
 *    edited" files and roughly 30 worktrees "touching" one script. Across 233
 *    worktrees there is no reading that answers who is editing a file now.
 *
 * And the instruments that *are* accurate — `gh pr list`,
 * `closingIssuesReferences`, the tracker — all describe PUSHED state, while
 * the dangerous window is the one before a push. So the signal has to be
 * something a writer WRITES. The gap this closes is that declaring was
 * voluntary and unrecorded, not that it was impossible.
 *
 * ## What this does not cover, stated rather than implied
 *
 * A path with no claim reads as free, and that is a true statement about the
 * registry, not about the disk. This refuses to guess: an undeclared writer is
 * invisible here exactly as it is invisible to `gh pr list`. What it buys is
 * that a writer who declares can be seen by everyone before they branch, with
 * one command, and that the registry is a serialisation point — two agents
 * claiming at once conflict on a JSON array, which is a conflict a person may
 * resolve, unlike the generated YAML this exists to protect.
 *
 * (#3654 later removed even that conflict: a claim is its own file under
 * {@link FILE_CLAIMS_DIR}, so two agents claiming at once touch different paths.)
 *
 * ## Liveness is resolved, never trusted
 *
 * `specs/sc-reservations.json` asks owners to delete their entry when the
 * branch merges, and `.claude/rules/parallel-sessions.md` records that a block
 * nobody prunes is headroom nobody can use. A stale claim is worse than that
 * here: it reports a live writer forever and the next agent routes around a
 * file nobody holds. So {@link liveClaims} takes the set of branches that
 * still exist and are not merged, and a claim whose owner is not among them is
 * DEAD regardless of what the file says.
 */

import { existsSync, readdirSync } from "fs";
import { join } from "path";

import { underPrefix, normaliseRepoPath } from "./repo-path.ts";

/** The key that tells a store apart from an empty object. See {@link readFileClaims}. */
export const FILE_CLAIMS_CONTROL_KEY = "claims";

/**
 * Repository-relative directory of the registry: ONE FILE PER CLAIM (#3654).
 *
 * The registry used to be one JSON file every claim commit edited at the same
 * lines, so whenever main moved every open lane branch conflicted on it —
 * five merges, five conflicts on one branch. A claim now lives in
 * `.claude/file-claims/<owner>.json`, a path only its own branch ever writes, so
 * two branches that each add a claim never touch the same file and git has
 * nothing to conflict on.
 */
export const FILE_CLAIMS_DIR = ".claude/file-claims";

/**
 * Where an owner's claim lives. `/` becomes `~`, which git forbids in a ref
 * name, so two owners can never share a file; any other character outside
 * `[A-Za-z0-9._~-]` is refused rather than escaped, because a filename this
 * function cannot reproduce from the owner is a claim the reader would refuse.
 * An owner holding `~` itself is refused for the same reason, so the mapping is one-to-one.
 */
export function claimFilePath(owner: string): string {
  const name = owner.replaceAll("/", "~");
  // The owner itself may not hold `~`: that is what keeps `/` -> `~` one-to-one.
  if (!/^[A-Za-z0-9._/-]+$/.test(owner) || /^\.+$/.test(name)) {
    throw new Error(`the owner ${JSON.stringify(owner)} cannot name a claim file: use a branch name ([A-Za-z0-9._/-])`);
  }
  return `${FILE_CLAIMS_DIR}/${name}.json`;
}

/** One declared writer. */
export interface FileClaim {
  /** The branch doing the writing. The thing another session looks you up by. */
  owner: string;
  /**
   * Repository-relative paths this branch is writing. A directory claims
   * everything beneath it; a file claims only itself.
   */
  paths: string[];
  /** The issue the work is for, so a reader can go and read why. */
  issue?: number;
  /** Anything the next agent needs that the issue does not say. */
  note?: string;
  /**
   * Historical (#4493): one line per merged owner's claim file an earlier `--claim` deleted. `--claim`
   * deletes none now (#4649) and writes none; old files keep it. No reader acts on it.
   */
  pruned?: string[];
}

export type FileClaimStatus = "read" | "absent" | "unreadable";

export interface FileClaimReading {
  status: FileClaimStatus;
  /** Where the reading was taken from, whether or not anything was there. */
  path: string;
  /** Empty under every status except a `read` of a store that declares claims. */
  claims: FileClaim[];
  /** Why it is absent or unreadable. Absent on a clean read. */
  reason?: string;
}

/**
 * Validate one entry, returning why it is unusable or `null`.
 *
 * Every fault refuses the WHOLE store rather than dropping the entry. A
 * registry the reader only partly understands is unreadable, not partly read
 * — the same rule `lib/sc-reservations.ts` applies to an unknown namespace,
 * and for the same reason: a claim silently dropped is a lock silently
 * released, which is the one failure this file must not have.
 */
function claimFault(raw: unknown, index: number): string | null {
  const at = `${FILE_CLAIMS_CONTROL_KEY}[${index}]`;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return `${at} is not an object`;
  const c = raw as Record<string, unknown>;
  if (typeof c.owner !== "string" || c.owner.trim() === "") return `${at} has no owner`;
  const who = c.owner as string;
  if (!Array.isArray(c.paths) || c.paths.length === 0) {
    return `${at} (${who}) claims no paths`;
  }
  for (const [i, p] of (c.paths as unknown[]).entries()) {
    if (typeof p !== "string" || p.trim() === "") return `${at} (${who}) paths[${i}] is not a path`;
    // Repository-relative and nothing else. An absolute path is a claim about
    // one machine, and `..` is a claim about a tree this registry does not
    // describe — both read as a path that no caller's `git diff --name-only`
    // will ever produce, so they would silently never match.
    if (p.startsWith("/")) return `${at} (${who}) paths[${i}] is absolute: ${p}`;
    if (p.split("/").includes("..")) return `${at} (${who}) paths[${i}] escapes the repository: ${p}`;
    // The reader matches through normaliseRepoPath; a claim it cannot read
    // (`.`, `./`, a quoted string) would be written and then cover nothing.
    if (normaliseRepoPath(p.replace(/\/+$/, "")) === null) {
      return `${at} (${who}) paths[${i}] cannot be matched (not a plain repo-relative path): ${p}`;
    }
  }
  if (c.issue !== undefined && (typeof c.issue !== "number" || !Number.isSafeInteger(c.issue))) {
    return `${at} (${who}) has a non-integer issue`;
  }
  if (c.note !== undefined && typeof c.note !== "string") return `${at} (${who}) has a non-string note`;
  if (c.pruned !== undefined) {
    if (!Array.isArray(c.pruned)) return `${at} (${who}) has a pruned that is not a list`;
    for (const [i, line] of (c.pruned as unknown[]).entries()) {
      if (typeof line !== "string" || line.trim() === "") return `${at} (${who}) pruned[${i}] is not a non-empty string`;
    }
  }
  return null;
}

/**
 * Read the registry from the bytes of the file.
 *
 * Three outcomes, and the caller must not collapse them:
 *
 *  - `absent` — `raw` is `null`, nobody has declared anything. A real reading.
 *  - `unreadable` — present and not understood. NOT an empty reading: a
 *    registry that fails to parse would otherwise report every file free,
 *    which is the fail-open this whole mechanism exists to prevent.
 *  - `read` — understood, `claims` is what it declares.
 *
 * `{}` and `{"claims": []}` are different facts and the control key is what
 * separates them. The first is a file that has lost its contents; the second
 * is a registry saying, deliberately, that nobody holds anything.
 */
export function readFileClaims(raw: string | null, path = FILE_CLAIMS_DIR): FileClaimReading {
  if (raw === null) {
    return { status: "absent", path, claims: [], reason: "no registry at this path" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).split("\n")[0];
    return { status: "unreadable", path, claims: [], reason: `not JSON (${why})` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "unreadable", path, claims: [], reason: "the store is not an object" };
  }
  const store = parsed as Record<string, unknown>;
  if (!(FILE_CLAIMS_CONTROL_KEY in store)) {
    return {
      status: "unreadable",
      path,
      claims: [],
      reason: `the store declares no \`${FILE_CLAIMS_CONTROL_KEY}\` key, so it cannot be told from a file that lost its contents`,
    };
  }
  const list = store[FILE_CLAIMS_CONTROL_KEY];
  if (!Array.isArray(list)) {
    return { status: "unreadable", path, claims: [], reason: `\`${FILE_CLAIMS_CONTROL_KEY}\` is not an array` };
  }
  for (const [i, entry] of list.entries()) {
    const fault = claimFault(entry, i);
    if (fault !== null) return { status: "unreadable", path, claims: [], reason: fault };
  }
  return { status: "read", path, claims: list as FileClaim[] };
}

/**
 * Read the registry from the claim files in {@link FILE_CLAIMS_DIR}.
 *
 * `files` is every entry of the directory, or `null` when the directory is not
 * there: no directory is ABSENT, a directory of claims is READ. Each file is
 * one store holding exactly one claim, at the path {@link claimFilePath}
 * derives from its owner. Anything else — a second claim in one file, a file
 * named for a different owner, an entry that is not a `.json` claim — makes
 * the whole registry UNREADABLE, never partly read: a claim dropped is a lock
 * released, and a file whose name and owner disagree is one a branch could
 * overwrite by claiming under that name.
 */
export function readClaimFiles(files: ReadonlyArray<{ path: string; raw: string }> | null): FileClaimReading {
  if (files === null || files.length === 0) {
    return { status: "absent", path: FILE_CLAIMS_DIR, claims: [], reason: "no claim files at this path" };
  }
  const claims: FileClaim[] = [];
  for (const f of files) {
    const refuse = (reason: string): FileClaimReading => ({ status: "unreadable", path: f.path, claims: [], reason });
    if (!f.path.startsWith(`${FILE_CLAIMS_DIR}/`) || !f.path.endsWith(".json")) {
      return refuse(`${f.path} is not a claim file (${FILE_CLAIMS_DIR}/<owner>.json)`);
    }
    const one = readFileClaims(f.raw, f.path);
    if (one.status !== "read") return refuse(one.reason ?? one.status);
    if (one.claims.length !== 1) return refuse(`${f.path} holds ${one.claims.length} claims; a claim file holds exactly one`);
    let expected: string;
    try {
      expected = claimFilePath(one.claims[0].owner);
    } catch (e) {
      return refuse(e instanceof Error ? e.message : String(e));
    }
    if (expected !== f.path) return refuse(`${f.path} holds the claim of ${one.claims[0].owner}, whose file is ${expected}`);
    claims.push(one.claims[0]);
  }
  return { status: "read", path: FILE_CLAIMS_DIR, claims };
}

/**
 * Does `claimed` cover `path`? A directory covers everything beneath it.
 *
 * This is `underPrefix` and nothing else. It used to be four lines of
 * `startsWith` here, which was a SECOND DECIDER for a question
 * `lib/repo-path.ts` already answers —
 * `.claude/rules/checks-must-be-able-to-fail.md`, *two deciders* — and the
 * two disagreed on exactly the inputs a caller produces by accident. The
 * registry side was never the gap: `claimFault` already rejects absolute and
 * `..` paths. It was the CALLER-supplied path, which nothing normalised, and
 * `./lib/x.ts` is what tab-completion hands you.
 *
 * Measured against the local copy before the swap, for the claim `lib`:
 *
 * | path | the old local rule | `underPrefix` |
 * |---|---|---|
 * | `./lib/x.ts` | false | **true** |
 * | `Lib/x.ts` | false | **true** |
 * | `lib\x.ts` | false | **true** |
 * | `library/x.ts` | false | false |
 * | `../lib/x.ts` | false | false |
 *
 * Three contended paths reading FREE, and the last two rows are why the fix
 * is a swap rather than a patch: the centralised rule is segment-aware and
 * refuses a `..` escape, so it is stricter where it matters and looser only
 * where the old rule was wrong. Every fixture anyone would naturally write
 * passes under both, which is why the suite was green (#1436 review).
 */
export function claimCovers(claimed: string, path: string): boolean {
  // Both directions: a checked DIRECTORY that holds a claimed file is contended too (ai-review round 4).
  return underPrefix(path, claimed) || underPrefix(claimed, path);
}

/** The command that drops from `owner`'s own claim every path this tree no longer has (#4309). */
export function syncRemedy(owner: string): string {
  return `bun scripts/claim-files.ts --sync --owner ${owner}`;
}

/** Whether `root` holds `rel` when each segment is matched without regard to letter case, as the reader matches a claim (#5063). */
function existsAnyCase(root: string, rel: string): boolean {
  let dir = root;
  for (const seg of rel.split("/").filter(s => s !== "" && s !== ".")) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return false;
    }
    const hit = names.find(n => n.toLowerCase() === seg.toLowerCase());
    if (hit === undefined) return false;
    dir = join(dir, hit);
  }
  return true;
}

/**
 * The paths of `claim` that `root` does not have. `existsSync`, so a zero-byte file and a directory both count as there.
 * A path counts as there when the tree has it as written OR as the reader matches it (`normaliseRepoPath`: a `:12` suffix,
 * backslashes, `./`, case), because a claim the reader treats as covering a file must not be dropped for its spelling.
 */
export function missingPaths(claim: FileClaim, root: string): string[] {
  return claim.paths.filter(p => {
    if (existsSync(join(root, p))) return false;
    // `normaliseRepoPath` lowercases, which would miss a mixed-case file: try the case-preserving spelling first.
    const kept = p.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/:\d+(?::\d+)?$/, "").split("/").filter(s => s !== "" && s !== ".").join("/");
    if (kept !== "" && existsSync(join(root, kept))) return false;
    const n = normaliseRepoPath(p);
    if (n !== null && existsSync(join(root, n))) return false;
    // The reader matches case-insensitively, so a tree file that differs from the claim only in case is still there (#5063).
    return !(kept !== "" && existsAnyCase(root, kept));
  });
}

/** One line per claimed path `root` does not have, each naming the command that drops it. */
export function missingClaimLines(claims: readonly FileClaim[], root: string): string[] {
  return claims.flatMap(c => missingPaths(c, root).map(p => `${c.owner}: ${p} — run \`${syncRemedy(c.owner)}\``));
}

/** What a declared owner's branch is doing. Three states, never two. */
export type OwnerState = "live" | "landed" | "unmeasured";

/** The one field of a pull request this decision reads. `gh`'s spelling. */
export interface PullState {
  number: number;
  /** `OPEN`, `CLOSED` or `MERGED`. A draft pull request is `OPEN`. */
  state: string;
  /** The branch tip when the pull request left open; compared with the ref's tip. */
  headRefOid?: string;
}

/**
 * Is this owner still working, judged by its pull requests?
 *
 * ## Two git-only rules were tried first, and both were wrong
 *
 * **Ancestry.** `git merge-base --is-ancestor` and `git branch -r
 * --no-merged` compare commits, and this repository squash-merges: the squash
 * commit is a new object, so a merged branch's tip is never an ancestor of
 * the base and both report it UNMERGED forever. Measured —
 * `rg/1168-eviction-note` merged at 17:43 on 2026-10-23 and `--no-merged`
 * still listed it afterwards.
 *
 * **Subjects.** The replacement asked whether every subject the branch
 * carries ahead of the base also appears among the base's subjects. That is
 * true for a SINGLE-commit pull request, whose squash subject is the commit
 * subject with ` (#N)` appended — and false for every other one. GitHub's
 * squash subject for a multi-commit branch is the PULL REQUEST TITLE; the
 * individual commit subjects go into the squash BODY as `* ` bullets, where
 * `git log --format=%s` cannot see them. Measured against the 15 most
 * recently merged pull requests with surviving refs: **11 of 12 answered
 * `landed=false`**, every one of them merged. Only the one single-commit row
 * was right, and the battery that passed this rule in review had sampled
 * nothing but single-commit branches — it could not have discriminated.
 *
 * Both failures point the same way, and it is the fail-open direction for a
 * lock: a merged branch that reads LIVE holds its files forever.
 * `RUNGATE_BRANCH_CLEANUP` is deliberately unset here, so merged refs are
 * never deleted and nothing else would ever clear the entry. A lock nobody
 * can acquire is worse than no lock, because people route around it.
 *
 * ## So ask the tracker, which is told rather than inferred
 *
 * A pull request's state is a fact somebody recorded, not a shape guessed out
 * of a commit graph that squashing has already destroyed. It is also the same
 * place this project keeps every other claim about who is doing what.
 *
 * The cases, each reachable and each separately witnessed:
 *
 * - `pulls === null` — the tracker could not be read. UNMEASURED. This does
 *   not fall through to landed; an unread tracker is not an empty one.
 * - any pull is `OPEN` — LIVE. Draft counts: a draft is someone working.
 * - pulls exist and none is open — LANDED, merged or abandoned alike, when the
 *   branch ref is gone or its tip is a head one of those pulls carried: nobody
 *   is writing under this name any more. A tip no pull carries is LIVE (pushed
 *   again), and a ref nobody refreshed is UNMEASURED, never landed.
 * - no pull at all, but the ref is on the remote — LIVE. A pushed branch with
 *   no pull request yet is the EARLIEST moment a claim matters, and it is
 *   exactly when a second agent is deciding whether to start. One exception:
 *   when the caller read the claim's issue(s) and every one is closed
 *   (`issueClosed === true`), the branch never opened a pull request and its
 *   work is over — LANDED. `w/3574-rg-w283` held two files for eight days after
 *   #3574 closed through another branch's pull request (#3612), and was freed
 *   only by deleting the branch by hand (#4499). `false` (open) and `null`
 *   (not read, or a claim with no issue) keep LIVE.
 * - no pull and no ref, refs refreshed — LANDED. There is nothing there.
 * - no pull and no ref, refs NOT refreshed — UNMEASURED. A branch nobody
 *   fetched and a branch somebody deleted look identical, and only one of
 *   them is safe to call free.
 */
export function ownerState(
  pulls: readonly PullState[] | null,
  refExists: boolean,
  refsRefreshed: boolean,
  refTip: string | null = null,
  issueClosed: boolean | null = null,
): { state: OwnerState; why: string } {
  if (pulls === null) {
    return { state: "unmeasured", why: "the tracker could not be read for this branch" };
  }
  const open = pulls.filter(p => p.state.toUpperCase() === "OPEN");
  if (open.length > 0) {
    return { state: "live", why: `open pull request ${open.map(p => `#${p.number}`).join(", ")}` };
  }
  if (pulls.length > 0) {
    // A branch pushed again after its last pull request closed is somebody writing. A merged
    // branch's ref is never deleted here, so the ref's existence cannot tell the two apart; its
    // tip can: the closed or merged head is the tip the branch had when that pull request left,
    // and any other tip is a commit no pull request carries. Unknown (`null`) keeps the
    // pull-request-only reading, since a tip nobody read is not a branch that moved.
    if (refExists && refTip !== null && !pulls.some(p => p.headRefOid === refTip)) {
      return { state: "live", why: "branch was pushed after its last pull request closed, and no pull request carries that commit" };
    }
    // A tip that matches proves "landed" only if the ref is current: a stale local ref can hold
    // the merged tip while the remote has moved on (ai-review round 4).
    if (!refsRefreshed && (refExists ? refTip !== null : true)) {
      return {
        state: "unmeasured",
        why: "the remote refs were not refreshed, so the branch tip may be older than the remote's",
      };
    }
    return {
      state: "landed",
      why: `no open pull request (${pulls.map(p => `#${p.number} ${p.state.toLowerCase()}`).join(", ")})`,
    };
  }
  if (refExists) {
    if (issueClosed === true) {
      return { state: "landed", why: "branch never opened a pull request and its issue is closed" };
    }
    return { state: "live", why: "branch is on the remote with no pull request yet" };
  }
  if (refsRefreshed) {
    return { state: "landed", why: "no pull request and no branch on the remote" };
  }
  return {
    state: "unmeasured",
    why: "no pull request, and the refs were not refreshed, so \"deleted\" and \"never fetched\" cannot be told apart",
  };
}

/**
 * The claims that cover `path`, among those whose owner is still live.
 *
 * `liveOwners` is the set of branches that exist and are unmerged, supplied by
 * the caller because resolving it is a git operation and this module decides
 * nothing from the filesystem. A claim whose owner is absent from that set is
 * DEAD — the branch merged or went away and nobody pruned the entry — and a
 * dead claim must not hold a file, or the registry becomes a list of places
 * nobody may ever work again.
 */
export function liveClaims(
  claims: readonly FileClaim[],
  path: string,
  liveOwners: ReadonlySet<string>,
): FileClaim[] {
  return claims.filter(c => liveOwners.has(c.owner) && c.paths.some(p => claimCovers(p, path)));
}

/** Every claim on `path`, live or not, so a report can say which is which. */
export function allClaims(claims: readonly FileClaim[], path: string): FileClaim[] {
  return claims.filter(c => c.paths.some(p => claimCovers(p, path)));
}

/**
 * The claims a set of paths runs into, keyed by path.
 *
 * Entries with no live claim are omitted rather than mapped to `[]`: the
 * caller's question is "what is contended", and an empty map is the answer
 * "nothing", which is different from "I checked nothing".
 */
export function contention(
  claims: readonly FileClaim[],
  paths: readonly string[],
  liveOwners: ReadonlySet<string>,
): Map<string, FileClaim[]> {
  const out = new Map<string, FileClaim[]>();
  for (const p of paths) {
    const hits = liveClaims(claims, p, liveOwners);
    if (hits.length > 0) out.set(p, hits);
  }
  return out;
}
