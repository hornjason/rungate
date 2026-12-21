#!/usr/bin/env bun
/**
 * Ask whether a file has a live writer, and declare that you are one (#1413).
 *
 * ```
 * bun scripts/claim-files.ts --check lib/scaffold/ai-review-step.ts
 * bun scripts/claim-files.ts --claim lib/scaffold/ai-review-step.ts --owner rg/my-branch --issue 1405
 * bun scripts/claim-files.ts --release --owner rg/my-branch
 * bun scripts/claim-files.ts --sync --owner rg/my-branch    # drop every claimed path the tree lacks, deleted or never written (#4309, #5063)
 * bun scripts/claim-files.ts --list
 * bun scripts/claim-files.ts --prune     # delete the claim files of branches that merged
 * ```
 *
 * ## One file per claim (#3654)
 *
 * A claim is `.claude/file-claims/<owner>.json` (`/` in the owner written as `~`),
 * a path only its own branch writes, so two branches that each add a claim never
 * conflict when one of them merges. `--claim` and `--release` write and delete
 * that one file; `--claim` names the landed claims it saw and deletes none of them
 * (#4649), so a worker's diff holds only its own change. `--prune` is the one route
 * that removes landed claim files, so a landed claim is removed by the tool and never by hand. A branch
 * still holding an edit to the retired `specs/file-claims.json` conflicts once
 * (modify/delete): `git rm` it and run `--claim` again.
 *
 * **Exit 0 from `--check` means nobody live holds those paths.** Any other
 * exit means do not branch yet, and the reason is on stdout. A refusal is
 * never a silence: an unreadable registry exits non-zero saying so, because a
 * registry that fails to parse reporting "free" is the one fail-open this
 * mechanism must not have.
 *
 * `--check` reads `origin/<default>`'s claim files plus each remote branch's own
 * (`readRegistry`), not the working tree's, because a claim only exists for
 * other sessions once it is pushed, and it is pushed on its owner's branch. It fetches first
 * unless `--no-fetch` is passed, so the answer is about now rather than about
 * whenever this worktree last synced. `lib/file-claims.ts` holds the whole
 * decision; this file holds none of it, and is the part a library cannot be —
 * a place to ask the question from a shell, before any code exists to import
 * anything from.
 *
 * Liveness is resolved rather than trusted from the registry: an owner is
 * live while its branch has an open pull request, or while the branch is on
 * the remote with no pull request yet (unless the issue its claim names is
 * closed: #4504), or while its tip is a commit no merged
 * or closed pull request carries (pushed again). A claim whose pull requests all
 * merged or closed, with the branch at the last of their heads, or whose branch
 * never opened one and whose issue is closed, is reported DEAD
 * and holds nothing, so an entry nobody pruned costs
 * a line of output rather than a file nobody may ever work on again.
 *
 * ## Every lookup in this file, and what it does when it cannot resolve
 *
 * The AI review on PR #1436 said this three times before I listened: five
 * separate instances of ONE class were found across seven rounds — a git or
 * `gh` lookup that could not be resolved defaulting to the safe-looking
 * answer — and each was fixed as a patch to the site that was caught, rather
 * than by auditing the file for the shape. The audit, done once:
 *
 * | lookup                        | cannot resolve      | round found |
 * |-------------------------------|---------------------|-------------|
 * | `defaultBranch` origin/HEAD   | REFUSE, names the fix | 7 (low)   |
 * | `repoSlug` from origin        | null -> UNMEASURED  | push review |
 * | `refreshRefs` fetch           | `fetched: false`, an input | 2 (critical) |
 * | `rev-parse origin/<owner>`    | UNMEASURED unless fetched | 2 (critical) |
 * | `pullsForBranch` via gh       | null -> UNMEASURED  | —           |
 * | `issueState` via gh           | null -> stays LIVE  | #4504       |
 * | `headsIn` open/merged listing | null -> nothing dropped | #3596   |
 * | `readFromRemote` ref resolve  | UNMEASURED          | 5 (high)    |
 * | `readFromRemote` dir listing  | absent only on a resolved ref | 5 (high) |
 * | `readRegistry` branch listing | unreadable, names it | ai-review 3 |
 * | `readRegistry` batch read     | unreadable, names the branch | ai-review 3 |
 * | `readLocal`                   | ENOENT absent, else throws | —    |
 * | `writeStore` round trip       | refuses to write    | 1 (medium)  |
 *
 * Nothing in this file may answer "free" from a reading it did not take.
 * `test/file-claims.test.ts` holds that list as an executed census, so a
 * tenth lookup added later has to join it or redden the suite — which is the
 * difference between closing a class and patching its instances.
 *
 * That answer comes from the tracker and not from the commit graph, which
 * squash-merging has already destroyed the evidence in. Two git-only rules
 * were tried and both reported merged branches live forever; the second was
 * measured wrong on 11 of 12 recently merged branches. `lib/file-claims.ts`
 * carries the measurement. The practical consequence here is that `--check`
 * and `--list` need `gh` to be working: if it is not, the owners it covers
 * are UNMEASURED and the tool refuses rather than reporting free.
 */

import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

import {
  FILE_CLAIMS_CONTROL_KEY,
  FILE_CLAIMS_DIR,
  allClaims,
  claimFilePath,
  contention,
  missingPaths,
  ownerState,
  readClaimFiles,
  syncRemedy,
  type FileClaim,
  type PullState,
} from "../lib/file-claims.ts";
import { normaliseRepoPath } from "../lib/repo-path.ts";

/** The one exit code every refusal travels through. */
export const REFUSE_EXIT = 1;

const FLAGS = new Set([
  "check",
  "claim",
  "release",
  "sync",
  "list",
  "prune",
  "owner",
  "issue",
  "note",
  "project",
  "no-fetch",
  // The ref the registry is read from. Defaults to the remote's default
  // branch, which is the only answer that is true for every other session.
  // Overridable because a registry on a branch that has not merged yet
  // cannot otherwise be exercised at all — including by this repository's
  // own tests, which is how the HELD path gets a witness before it ships.
  "ref",
]);

export interface Args {
  check: string[];
  claim: string[];
  release: boolean;
  sync: boolean;
  list: boolean;
  prune: boolean;
  owner?: string;
  issue?: number;
  note?: string;
  project: string;
  fetch: boolean;
  /** Ref the registry is read from; empty means the remote default branch. */
  ref?: string;
}

export function parseArgs(argv: string[]): Args {
  const out: Args = { check: [], claim: [], release: false, sync: false, list: false, prune: false, project: ".", fetch: true };
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z][a-z-]*)$/.exec(argv[i]);
    if (!m || !FLAGS.has(m[1])) throw new Error(`unexpected argument "${String(argv[i]).slice(0, 80)}"`);
    const flag = m[1];
    if (flag === "release") { out.release = true; continue; }
    if (flag === "sync") { out.sync = true; continue; }
    if (flag === "list") { out.list = true; continue; }
    if (flag === "prune") { out.prune = true; continue; }
    if (flag === "no-fetch") { out.fetch = false; continue; }
    // A repeated `--check a --check b` and a run of values after one flag are
    // the same claim; both are accepted because a caller assembling paths in
    // a shell loop naturally produces the first and a person types the second.
    const values: string[] = [];
    while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) values.push(argv[++i]);
    if (values.length === 0) throw new Error(`--${flag} needs a value`);
    if (flag === "check" || flag === "claim") out[flag].push(...values);
    else if (flag === "issue") {
      const n = Number(values[0]);
      if (!Number.isSafeInteger(n)) throw new Error(`--issue must be an integer, got "${values[0]}"`);
      out.issue = n;
    } else if (flag === "owner") out.owner = values[0];
    else if (flag === "note") out.note = values.join(" ");
    else if (flag === "project") out.project = values[0];
    else if (flag === "ref") out.ref = values[0];
  }
  return out;
}

function git(project: string, ...args: string[]): { ok: boolean; out: string; code: number | null } {
  const r = spawnSync("git", ["-C", project, ...args], { encoding: "utf-8" });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), code: r.status };
}

/**
 * `origin/<owner>`'s tip: `absent` only on `rev-parse --verify --quiet`'s own exit 1. Any other
 * failure (exit 128, a signal) is a reading nobody took, and must not feed "no such branch".
 */
function branchTip(project: string, owner: string): { tip: string | null; failed: boolean } {
  const r = git(project, "rev-parse", "--verify", "--quiet", `origin/${owner}`);
  if (r.ok) return { tip: r.out, failed: false };
  return { tip: null, failed: r.code !== 1 };
}

/**
 * The remote's default branch, or `null` when it is not recorded here.
 *
 * It used to claim to be "read rather than assumed to be `main`" and then
 * return `"main"` whenever `origin/HEAD` was not set — the fifth instance in
 * this file of one unresolvable lookup defaulting to the safe-looking
 * answer, and the AI review was right to keep saying so. `origin/HEAD` is
 * not set by a plain `git clone --mirror`, nor in many CI checkouts, so this
 * is not a rare path; on a project whose default branch is not `main` it
 * reads the registry from a branch that may not exist, or worse, one that
 * does and is stale.
 *
 * `null` here, and the caller refuses and says which command fixes it.
 */
function defaultBranch(project: string): string | null {
  const r = git(project, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
  return r.ok && r.out !== "" ? r.out.replace("refs/remotes/origin/", "") : null;
}

/**
 * The `owner/repo` this project pushes to, parsed from `origin`.
 *
 * Read rather than configured, and `null` rather than a guess: every owner
 * is UNMEASURED if this cannot be resolved, because a `gh` call against the
 * wrong repository would answer "no pull request" with total confidence.
 *
 * ## The host is compared, not pattern-matched
 *
 * Raised by a push review on this pull request. The first version was
 * `/github\.com[:/]+([^/]+)\/(.+?)(?:\.git)?\/?$/` — unanchored, so
 * `github.com` ANYWHERE in the URL satisfied it:
 *
 *     https://gitlab.com/github.com/org/repo.git   ->  "org/repo"   WRONG
 *     https://mygithub.com/org/repo.git            ->  "org/repo"   WRONG
 *
 * That matters more here than it would elsewhere. This slug is the key a
 * file claim is recorded and released under, so two different remotes
 * resolving to one slug is two projects sharing one lock namespace — and a
 * lock released on a key its holder never took is the exact fail-open the
 * mechanism exists to prevent.
 *
 * Two arms, one per syntax, because `new URL()` is the right instrument for
 * a URL and does not accept `git@github.com:owner/repo.git` at all. One
 * regex covering both is how the first one ended up unanchored. Parsing the
 * URL form also answers `https://github.com@evil.com/…` and
 * `https://github.com./…` structurally rather than by adding patterns.
 */
export function repoSlug(originUrl: string): string | null {
  const raw = originUrl.trim();
  if (raw === "") return null;

  const onGitHub = (host: string, path: string): string | null => {
    if (host.toLowerCase() !== "github.com") return null;
    const m = /^\/?([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(path);
    return m === null ? null : `${m[1]}/${m[2]}`;
  };

  // scp-like: `git@github.com:owner/repo.git`. The lookahead keeps
  // `https://…` out of this arm — there the colon is followed by a slash.
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(raw);
  if (scp !== null) return onGitHub(scp[1], scp[2]);

  try {
    const url = new URL(raw);
    return onGitHub(url.hostname, url.pathname);
  } catch {
    return null;
  }
}

/**
 * Pull requests whose head is `branch`, or `null` if the tracker was not read.
 *
 * `--state all` because a CLOSED pull request answers the question as well as
 * a merged one: either way nobody is writing under that name. The `null`
 * return is the whole reason this is not typed `PullState[]` — an empty array
 * means "the tracker says there are none", and those must not be one value.
 */
function pullsForBranch(slug: string, branch: string): PullState[] | null {
  const r = spawnSync(
    "gh",
    ["pr", "list", "--repo", slug, "--head", branch, "--state", "all", "--limit", "1000", "--json", "number,state,headRefOid"],
    { encoding: "utf-8" },
  );
  if (r.status !== 0) return null;
  try {
    const parsed = JSON.parse(r.stdout) as unknown;
    // A listing that fills its limit may have more behind it: not a complete reading.
    if (!Array.isArray(parsed) || parsed.length >= 1000) return null;
    return parsed as PullState[];
  } catch {
    return null;
  }
}

/**
 * Whether every issue in `issues` is closed: `true` only then. `false` when one is open, `null` when
 * any could not be read or `issues` is empty. An unread issue is not a closed one, so `null` keeps
 * the owner LIVE, as it was before this lookup existed (#4504). One `gh api` call per issue.
 */
function issueState(slug: string, issues: readonly number[]): boolean | null {
  if (issues.length === 0) return null;
  let anyOpen = false;
  for (const n of issues) {
    const r = spawnSync("gh", ["api", `repos/${slug}/issues/${n}`, "--jq", ".state"], { encoding: "utf-8" });
    if (r.status !== 0) return null;
    const state = r.stdout.trim().toLowerCase();
    if (state === "open") anyOpen = true;
    else if (state !== "closed") return null;
  }
  return !anyOpen;
}

/**
 * Heads of the pull requests in `state`, or `null` when the tracker was not read in full. A listing
 * that fills its `limit` may have more behind it, so it is `null` too: the caller only ever drops on
 * a complete reading.
 */
function headsIn(slug: string, state: "open" | "merged"): Map<string, Set<string>> | null {
  // The tracker passed 2000 merged pull requests on 2026-12-07, and a cap it can reach turns every
  // later pass into "read nothing" (#4392). This one is out of practical reach; a listing that still
  // fills it is unread, as before. `maxBuffer` is sized for the JSON, since the default ~1 MB fails
  // the spawn (ENOBUFS, status null) long before 100,000 rows.
  const limit = 100_000;
  const r = spawnSync(
    "gh",
    ["pr", "list", "--repo", slug, "--state", state, "--limit", String(limit), "--json", "headRefName,headRefOid"],
    { encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 },
  );
  if (r.status !== 0) return null;
  try {
    const parsed = JSON.parse(r.stdout) as unknown;
    if (!Array.isArray(parsed) || parsed.length >= limit) return null;
    // branch -> the tips its pull requests had when they left open
    const out = new Map<string, Set<string>>();
    for (const p of parsed as { headRefName?: string; headRefOid?: string }[]) {
      const name = p.headRefName ?? "";
      if (!out.has(name)) out.set(name, new Set());
      if (p.headRefOid) out.get(name)!.add(p.headRefOid);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Which of `owners` have a MERGED pull request and no open one (#3596): their claim protects
 * nothing, so `--prune` drops it. Two listings, not one `gh` call per owner: the registry holds
 * ~170 owners and a lookup is about a second. Only a complete reading drops anything: no resolvable
 * repository, a failed or truncated listing, leaves every owner in the file. CLOSED-unmerged does
 * not count, because that branch may still be revived.
 */
function mergedOwners(project: string, owners: readonly string[], fetched: boolean): MergedOwners {
  const unread = (why: string): MergedOwners => ({ owners: new Set(), unread: why });
  // Pruning deletes a lock, and a stale or missing local ref cannot tell a merged branch from one
  // pushed again: without a successful fetch nothing is dropped (ai-review round 5).
  if (!fetched) return unread("the remote refs were not fetched");
  const origin = git(project, "remote", "get-url", "origin");
  const slug = origin.ok ? repoSlug(origin.out) : null;
  if (slug === null) return unread("origin does not name a GitHub repository");
  const open = headsIn(slug, "open");
  if (open === null) return unread("the open pull request listing could not be read in full");
  const merged = headsIn(slug, "merged");
  if (merged === null) return unread("the merged pull request listing could not be read in full");
  // A branch whose ref is still here with a tip no merged pull request carries was pushed again
  // after it merged: somebody is writing, so its claim stays. A ref that does not resolve here
  // is a deleted branch and prunes as before.
  const landed = new Set(
    owners.filter(o => {
      const tips = merged.get(o);
      if (tips === undefined) return false;
      // The decision is ownerState's, the same one --check makes, fed from the two listings.
      const pulls: PullState[] = [
        ...(open.has(o) ? [{ number: 0, state: "OPEN" }] : []),
        ...[...tips].map(oid => ({ number: 0, state: "MERGED", headRefOid: oid })),
      ];
      const t = branchTip(project, o);
      if (t.failed) return false;
      return ownerState(pulls, t.tip !== null, true, t.tip).state === "landed";
    }),
  );
  return { owners: landed, unread: null };
}

/** The owners whose claim protects nothing, and, when the tracker or refs were not read, why not. */
type MergedOwners = { owners: Set<string>; unread: string | null };

/**
 * Which of the owners named by `claims` are still being worked on.
 *
 * Asked per declared owner rather than by listing every branch or every open
 * pull request, because the registry has a handful of entries and the remote
 * has hundreds — and because a bounded `--limit` listing would answer "no
 * pull request" for anything older than the page, which is the fail-open
 * direction. A `--head` query is exact and unbounded.
 *
 * {@link ownerState} holds the decision and the evidence for it, including
 * the two git-only rules that were tried first and the measurement that
 * killed the second. Nothing here decides anything; it gathers four inputs
 * per owner and hands them over.
 *
 * ## `fetched` is load-bearing, and the first version of this was a fail-open
 *
 * Raised as CRITICAL by the AI review on this pull request. `origin/<owner>`
 * is a local remote-tracking ref, and the earlier code fetched only the
 * default branch — so a peer's branch this worktree had never fetched failed
 * `rev-parse` and fell through to "ref gone: holds nothing". A fresh worktree
 * has fetched almost nothing, which is exactly the state an agent is in when
 * it asks this question, so the common case silently reported FREE on a file
 * somebody was writing. That is the whole defect this tool exists to prevent,
 * arriving inside the tool.
 *
 * The ref reading still matters even with the tracker in play: it is what
 * separates "pushed, no pull request yet" from "nothing there at all", and
 * those are opposite answers.
 */
function ownerLiveness(
  project: string,
  claims: readonly FileClaim[],
  fetched: boolean,
): { live: Set<string>; unmeasured: Map<string, string> } {
  const live = new Set<string>();
  const unmeasured = new Map<string, string>();
  const owners = [...new Set(claims.map(c => c.owner))];
  if (owners.length === 0) return { live, unmeasured };

  const origin = git(project, "remote", "get-url", "origin");
  const slug = origin.ok ? repoSlug(origin.out) : null;
  if (slug === null) {
    for (const o of owners) {
      unmeasured.set(o, "could not resolve the GitHub repository from origin, so no pull request state was read");
    }
    return { live, unmeasured };
  }

  for (const owner of owners) {
    const t = branchTip(project, owner);
    if (t.failed) {
      unmeasured.set(owner, `git could not read origin/${owner}, so its tip is unknown`);
      continue;
    }
    const pulls = pullsForBranch(slug, owner);
    // Only a branch on the remote that never opened a pull request asks the tracker about its
    // issues (#4504), and only when every claim of the owner names one: a claim with no issue
    // cannot be shown over, so the owner stays LIVE.
    let issueClosed: boolean | null = null;
    if (pulls !== null && pulls.length === 0 && t.tip !== null) {
      const mine = claims.filter(c => c.owner === owner);
      if (mine.every(c => c.issue !== undefined)) {
        issueClosed = issueState(slug, [...new Set(mine.map(c => c.issue as number))]);
      }
    }
    const { state, why } = ownerState(pulls, t.tip !== null, fetched, t.tip, issueClosed);
    if (state === "live") live.add(owner);
    else if (state === "unmeasured") unmeasured.set(owner, why);
  }
  return { live, unmeasured };
}

/** {@link defaultBranch}, or a refusal that names the command which fixes it. */
function requireDefaultBranch(project: string): string {
  const branch = defaultBranch(project);
  if (branch === null) {
    throw new Error(
      "origin/HEAD is not set in this tree, so the remote's default branch is UNMEASURED. " +
        "Not assuming `main`: reading the registry from a branch that is not the default is how " +
        "a claim goes unseen, and this project's default branch is not this script's to guess. " +
        "Run `git remote set-head origin -a`, or pass `--ref <ref>` explicitly.",
    );
  }
  return branch;
}

/**
 * Refresh every remote-tracking ref, and say whether it worked.
 *
 * All branches, not just the base: {@link ownerLiveness} resolves each
 * declared owner through `origin/<owner>`, and a ref this worktree has never
 * seen is indistinguishable from one that was deleted. `--prune` so a branch
 * that really went away stops reading live.
 */
function refreshRefs(project: string): boolean {
  return git(project, "fetch", "--quiet", "--prune", "origin").ok;
}

/**
 * The registry as `ref` carries it. `ref` is a full name, e.g. `origin/main`.
 *
 * Takes no fetch argument: {@link refreshRefs} runs once for the whole
 * invocation, before this, because the liveness answers need every owner's
 * ref and not only the base's. A second fetch here would be a second place
 * that decides how current the reading is.
 */
export function readFromRemote(project: string, ref: string) {
  // ## The ref is resolved on its OWN, before anything is read from it
  //
  // Raised as HIGH by the AI review on this pull request, the fourth finding
  // on it and the fourth in the fail-open direction. The classification below
  // used to treat `unknown revision` and `invalid object name` as "the path
  // is not on that ref" — but those two mean the REF did not resolve, which
  // is a different fact entirely. Measured:
  //
  //     $ claim-files --check lib/file-claims.ts --ref origin/no-such-ref
  //     free: there is no registry at specs/file-claims.json … yet
  //     exit=0
  //
  // (Measured at the revision before #3654, when the registry was one file; the message now
  // names `.claude/file-claims/`.)
  //
  // A typo in `--ref`, or an `origin/main` this worktree has never fetched,
  // reported every path free. "Nobody has declared anything" and "I could
  // not find the place declarations live" are opposite answers and one of
  // them must refuse.
  //
  // Asking `rev-parse` separately also takes the question off git's message
  // wording. What remains to classify is only about the PATH, which is the
  // one thing a successful ref resolution leaves open.
  const resolved = spawnSync(
    "git",
    ["-C", project, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { encoding: "utf-8" },
  );
  if (resolved.status !== 0) {
    return {
      status: "unreadable" as const,
      path: FILE_CLAIMS_DIR,
      claims: [],
      reason:
        `the ref ${ref} does not resolve in this tree, so the registry was never read. ` +
        "This is not an absent registry: a ref nobody fetched and a ref that does not exist " +
        "both land here, and neither one means nobody has declared anything.",
    };
  }

  // The ref resolved, so a failure now is about the directory. `ls-tree` on a
  // resolved commit succeeds with no output for a directory that is not in it,
  // which is the one reading that may say "nobody has declared"; a non-zero
  // exit is a reading nobody took and refuses.
  const listed = spawnSync("git", ["-C", project, "ls-tree", "--full-tree", "-r", "--name-only", "-z", ref, "--", `${FILE_CLAIMS_DIR}/`], {
    encoding: "utf-8",
  });
  if (listed.status !== 0) {
    const why = (listed.stderr ?? "").trim().split("\n")[0];
    return { status: "unreadable" as const, path: FILE_CLAIMS_DIR, claims: [], reason: `git ls-tree failed: ${why}` };
  }
  const paths = (listed.stdout ?? "").split("\0").filter(p => p !== "");
  const files: { path: string; raw: string }[] = [];
  for (const path of paths) {
    // A file the listing just named that cannot be read is not an absent
    // claim: it refuses, naming the file.
    const shown = git(project, "show", `${ref}:${path}`);
    if (!shown.ok) {
      return { status: "unreadable" as const, path, claims: [], reason: `git show ${ref}:${path} failed` };
    }
    files.push({ path, raw: shown.out });
  }
  return readClaimFiles(files);
}

/**
 * The registry as every session must see it: `base`'s claim files, plus each remote branch's OWN
 * claim file (`.claude/file-claims/<branch>.json` on `origin/<branch>`).
 *
 * `--claim` is pushed on the owner's branch, and reaches the default branch only when that branch
 * merges, by which time its owner reads landed. Reading the default branch alone therefore made
 * every claim invisible for exactly the period it mattered (ai-review rounds 1-3). A branch's own
 * copy wins over the default branch's, being the newer. One `git cat-file --batch` reads them all.
 * A branch file that cannot be read refuses the whole reading, as an unreadable file on `base`
 * does: a claim dropped is a lock released.
 */
export function readRegistry(project: string, base: string) {
  const reading = readFromRemote(project, base);
  if (reading.status === "unreadable") return reading;

  const listed = spawnSync(
    "git",
    ["-C", project, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/"],
    { encoding: "utf-8" },
  );
  if (listed.status !== 0) {
    return { status: "unreadable" as const, path: FILE_CLAIMS_DIR, claims: [], reason: "git for-each-ref failed, so owner branches were not read" };
  }
  const branches: { name: string; path: string }[] = [];
  for (const full of (listed.stdout ?? "").split("\n")) {
    const name = full.replace("refs/remotes/origin/", "");
    if (full === "" || name === "HEAD" || `origin/${name}` === base) continue;
    try {
      branches.push({ name, path: claimFilePath(name) });
    } catch {
      continue; // a branch name no claim file can carry holds no claim
    }
  }
  if (branches.length === 0) return reading;

  const batch = spawnSync("git", ["-C", project, "cat-file", "--batch"], {
    input: branches.map(b => `refs/remotes/origin/${b.name}:${b.path}\n`).join(""),
    maxBuffer: 256 * 1024 * 1024,
  });
  if (batch.status !== 0) {
    return { status: "unreadable" as const, path: FILE_CLAIMS_DIR, claims: [], reason: "git cat-file failed, so owner branches were not read" };
  }
  const out = batch.stdout as Buffer;
  const found: { path: string; raw: string; name: string }[] = [];
  let at = 0;
  for (const b of branches) {
    const nl = out.indexOf(0x0a, at);
    if (nl < 0) {
      return { status: "unreadable" as const, path: b.path, claims: [], reason: "git cat-file ended before every owner branch was answered" };
    }
    const header = out.subarray(at, nl).toString("utf-8");
    at = nl + 1;
    // A branch with no file of its own does NOT release the base copy: a branch cut before a
    // claim was committed on the default branch has none either, and a wrong "held" (a release
    // that waits for the merge) is the safe error, a wrong "free" is not.
    if (header.endsWith(" missing")) continue;
    const size = Number(header.split(" ")[2]);
    if (!/ blob \d+$/.test(header) || !Number.isFinite(size)) {
      return { status: "unreadable" as const, path: b.path, claims: [], reason: `origin/${b.name}:${b.path} could not be read (${header})` };
    }
    found.push({ path: b.path, raw: out.subarray(at, at + size).toString("utf-8"), name: b.name });
    at += size + 1;
  }
  if (found.length === 0) return reading;

  const own = readClaimFiles(found.map(f => ({ path: f.path, raw: f.raw })));
  if (own.status === "unreadable") return own;
  const ownOwners = new Set(own.claims.map(c => c.owner));
  return {
    status: "read" as const,
    path: FILE_CLAIMS_DIR,
    claims: [...reading.claims.filter(c => !ownOwners.has(c.owner)), ...own.claims],
  };
}

/**
 * Serialise the store, and refuse to write one the reader would reject.
 *
 * Raised by the AI review on this pull request and it was right. Without
 * this, `--claim /etc/passwd` writes an absolute path that `readFileClaims`
 * refuses — and because one bad entry refuses the WHOLE store, a single
 * careless claim makes every path read UNMEASURED for every other session.
 * The writer could brick the registry for everyone, which is a worse version
 * of exactly the fail-open this file exists to prevent.
 *
 * The check is a ROUND TRIP rather than a second call to the validator: it
 * serialises the bytes that are about to be written and reads them back
 * through the real reader. A re-validation would be a second implementation
 * of the rules and would agree with the first by construction — the fourth
 * shape in `.claude/rules/checks-must-be-able-to-fail.md`. This agrees with
 * nothing; it asks the only question that matters, which is whether the next
 * reader can read the file.
 */
function writeStore(project: string, claim: FileClaim): void {
  const rel = claimFilePath(claim.owner);
  const bytes = `${JSON.stringify({ [FILE_CLAIMS_CONTROL_KEY]: [claim] }, null, 2)}\n`;
  const back = readClaimFiles([{ path: rel, raw: bytes }]);
  if (back.status !== "read") {
    throw new Error(
      `refusing to write a registry the reader cannot read — ${back.reason ?? back.status}. ` +
        "Nothing was written; one bad entry would make every path UNMEASURED for every session.",
    );
  }
  mkdirSync(join(project, FILE_CLAIMS_DIR), { recursive: true });
  writeFileSync(join(project, rel), bytes);
}

/**
 * The claim `--claim` writes for `owner` (#4432): the paths the owner's claim file already holds, then
 * this call's paths not already there. `issue` and `note` take this call's value when given and keep the
 * old one when not. No file is a first claim; a file the reader cannot read throws, and nothing is written.
 * `kept` is the old paths, `added` how many of this call's paths were new.
 */
function mergeClaim(
  project: string,
  owner: string,
  paths: string[],
  issue: number | undefined,
  note: string | undefined,
): { entry: FileClaim; kept: string[]; added: number } {
  const rel = claimFilePath(owner);
  const file = join(project, rel);
  let old: FileClaim | undefined;
  if (existsSync(file)) {
    const back = readClaimFiles([{ path: rel, raw: readFileSync(file, "utf-8") }]);
    if (back.status !== "read") throw new Error(`the claim of ${owner} cannot be read: ${back.reason ?? back.status}. Nothing was written.`);
    old = back.claims.find(c => c.owner === owner);
  }
  const kept = old ? [...old.paths] : [];
  const fresh = paths.filter((p, i) => !kept.includes(p) && paths.indexOf(p) === i);
  const entry: FileClaim = { owner, paths: [...kept, ...fresh] };
  const keepIssue = issue ?? old?.issue;
  const keepNote = note ?? old?.note;
  if (keepIssue !== undefined) entry.issue = keepIssue;
  if (keepNote !== undefined) entry.note = keepNote;
  // The reasons an earlier `--claim` pruned (#4493) stay in the file the same diff adds.
  if (old?.pruned !== undefined && old.pruned.length > 0) entry.pruned = [...old.pruned];
  return { entry, kept, added: fresh.length };
}

/**
 * Drop from `owner`'s own claim every path `project` does not have, deleted or never written (#4309, #5063): a
 * branch that deletes a file it claimed, or claimed a guessed name it never wrote, does not hand-edit its claim file. Only that owner's file is read or written; a
 * claim left with no path is removed, as `--release` removes it. `dropped` is empty when nothing was missing.
 */
export function syncClaim(project: string, owner: string): { dropped: string[]; removed: boolean } {
  const rel = claimFilePath(owner);
  const file = join(project, rel);
  if (!existsSync(file)) return { dropped: [], removed: false };
  const back = readClaimFiles([{ path: rel, raw: readFileSync(file, "utf-8") }]);
  if (back.status !== "read") throw new Error(`the claim of ${owner} cannot be read: ${back.reason ?? back.status}`);
  const mine = back.claims.find(c => c.owner === owner);
  if (!mine) return { dropped: [], removed: false };
  const dropped = missingPaths(mine, project);
  if (dropped.length === 0) return { dropped, removed: false };
  const paths = mine.paths.filter(p => !dropped.includes(p));
  if (paths.length === 0) {
    rmSync(file);
    return { dropped, removed: true };
  }
  writeStore(project, { ...mine, paths });
  return { dropped, removed: false };
}

/** The claim files in this working tree. A missing directory is absent; any other read failure throws. */
function readLocal(project: string) {
  let names: string[];
  try {
    names = readdirSync(join(project, FILE_CLAIMS_DIR)).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return readClaimFiles(null);
    throw e;
  }
  return readClaimFiles(
    names.map(n => ({ path: `${FILE_CLAIMS_DIR}/${n}`, raw: readFileSync(join(project, FILE_CLAIMS_DIR, n), "utf-8") })),
  );
}

/**
 * Delete the claim files of owners in `landed` (their pull request merged), except `keep`'s.
 * Returns the owners removed. The decision, which owners merged, is `mergedOwners`'s and is an
 * input here, so a caller that could not read the tracker passes the empty set and nothing goes.
 */
export function pruneClaims(project: string, landed: ReadonlySet<string>, keep?: string): string[] {
  const reading = readLocal(project);
  if (reading.status === "unreadable") {
    throw new Error(`the claim files cannot be pruned: ${reading.reason ?? reading.path}`);
  }
  if (reading.status !== "read") return [];
  const gone = reading.claims.map(c => c.owner).filter(o => landed.has(o) && o !== keep);
  for (const owner of gone) rmSync(join(project, claimFilePath(owner)));
  return gone;
}

/** The landed owners' claim files in this tree, read and never deleted (#4649): what `--claim` names and `--prune` removes. */
function landedPass(project: string, keep: string, doFetch = true): { landed: string[]; unread: string | null } {
  const reading = readLocal(project);
  if (reading.status === "unreadable") {
    throw new Error(`the claim files cannot be read: ${reading.reason ?? reading.path}. Every reader refuses them too.`);
  }
  if (reading.status !== "read") return { landed: [], unread: null };
  const fetched = doFetch ? refreshRefs(project) : false;
  const { owners, unread } = mergedOwners(project, reading.claims.map(c => c.owner), fetched);
  // Oldest first (#5087): a claim file carries no date, so the issue number orders them (lower is older), a claim
  // with no issue last, and the owner name breaks a tie so the order never depends on the directory listing.
  const landed = reading.claims
    .filter(c => owners.has(c.owner) && c.owner !== keep)
    .sort((a, b) => (a.issue ?? Infinity) - (b.issue ?? Infinity) || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0))
    .map(c => `${claimFilePath(c.owner)}${c.issue !== undefined ? ` (#${c.issue})` : ""}`);
  return { landed, unread };
}

/** How many landed claims `--claim` names one by one (#5087); more than this it prints a count and the oldest few. */
export const LANDED_NAMED_MAX = 5;

/** The `--claim` line for the landed claims: all of them up to `LANDED_NAMED_MAX`, else the count, the oldest, and the command. */
export function landedLine(landed: readonly string[]): string {
  if (landed.length <= LANDED_NAMED_MAX) return `landed claim(s) left for --prune: ${landed.join(", ")}`;
  return `landed claim(s) left for --prune: ${landed.length} (oldest: ${landed.slice(0, LANDED_NAMED_MAX).join(", ")}); run bun scripts/claim-files.ts --prune`;
}

/** Prune the landed owners' claim files from this tree, say which, and return how many and what went unread. */
function prunePass(
  project: string,
  keep?: string,
  doFetch = true,
): { pruned: number; unread: string | null } {
  const reading = readLocal(project);
  if (reading.status === "unreadable") {
    throw new Error(`the claim files cannot be pruned: ${reading.reason ?? reading.path}. Every reader refuses them too.`);
  }
  if (reading.status !== "read") return { pruned: 0, unread: null };
  const fetched = doFetch ? refreshRefs(project) : false;
  const { owners, unread } = mergedOwners(project, reading.claims.map(c => c.owner), fetched);
  const gone = pruneClaims(project, owners, keep);
  for (const o of gone) console.log(`pruned ${claimFilePath(o)}: ${o}'s pull request merged.`);
  // Silence here read as "nothing merged" for 4 days after the cap was reached (#4392).
  if (unread !== null) console.log(`UNMEASURED: no claim file was pruned, because ${unread}.`);
  return { pruned: gone.length, unread };
}

if (import.meta.main) {
  let exit = 0;
  try {
    const args = parseArgs(process.argv.slice(2));
    // Lazy, because `--claim` and `--release` write the LOCAL file and never
    // read a ref. Resolving eagerly made the default-branch refusal fire on
    // the two modes that do not need it — a refusal in the wrong place is
    // still a tool nobody can use.
    const baseRef = () => args.ref ?? `origin/${requireDefaultBranch(args.project)}`;
    // One refresh for the whole run, and whether it worked is an input to
    // every liveness answer below. See `ownerLiveness`.
    // `--prune` reads the local claim files, the tracker and (fetched inside `prunePass`) the refs; it runs alone.
    if (args.prune && (args.check.length > 0 || args.claim.length > 0 || args.release || args.list)) {
      throw new Error("--prune runs alone: it cannot be combined with --check, --claim, --release or --list");
    }
    if (args.sync && (args.check.length > 0 || args.claim.length > 0 || args.release || args.list || args.prune)) {
      throw new Error("--sync runs alone: it cannot be combined with --check, --claim, --release, --list or --prune");
    }
    const fetched = args.fetch && !args.prune && !args.sync ? refreshRefs(args.project) : false;
    // A fetch that was asked for and failed leaves every remote-branch reading stale, and a stale
    // registry reading "free" is the fail-open this tool exists to prevent (ai-review round 4).
    // `--no-fetch` is the caller choosing a stale read, and says so in the output.
    if (args.fetch && !args.prune && !fetched && (args.check.length > 0 || args.list)) {
      console.log("UNMEASURED: git fetch origin failed, so the remote branches (and the claims pushed on them) were not read as of now.");
      console.log("Not reporting free from a stale read. Fix the connection, or pass --no-fetch to read what this tree last saw.");
      process.exit(REFUSE_EXIT);
    }

    if (args.check.length > 0) {
      // THE THIRD AXIS (#1458). Two refusals below guard an unreadable
      // registry and an unresolvable owner; this guards the caller's own
      // path, and without it an unreadable one did not merely fail to match
      // — it went around the owner refusal as well, because `allClaims` is
      // `claimCovers` too. No claims found, empty `blind`, empty
      // `contention`, `free:`, exit 0. A lock that answers "free" because it
      // could not read the question is the one direction this must never be
      // wrong in.
      //
      // Reachable by the intended use rather than by a hostile caller:
      // `core.quotePath` defaults to true, so `git diff --name-only` emits
      // `"lib/\303\251.ts"` for any non-ASCII filename, and piping a
      // changed-file list in here is what `--check` is for. Spaces and globs
      // take the same route, and the bare non-ASCII spelling is unreadable
      // too because `normaliseRepoPath`'s character class is ASCII.
      //
      // Decided HERE and not in `underPrefix`. That function documents
      // itself as never inventing an answer and leaves the meaning of
      // unreadable to its caller; widening its return type would push this
      // decision onto `risk-tier.ts` and `ai-review-findings.ts`, which
      // already resolve it correctly in their own direction.
      const unreadable = args.check.filter(p => normaliseRepoPath(p) === null);
      if (unreadable.length > 0) {
        console.log(
          `UNMEASURED: ${unreadable.length} of ${args.check.length} path(s) could not be read as repository-relative paths.`,
        );
        for (const p of unreadable) console.log(`  ${p}`);
        console.log(
          "Not reporting these free: a path this tool cannot parse is not a path nobody holds.",
        );
        console.log(
          "If these came from `git diff --name-only`, re-run it with `-c core.quotePath=false`.",
        );
        process.exit(REFUSE_EXIT);
      }
      const base = baseRef();
      const reading = readRegistry(args.project, base);
      if (reading.status === "unreadable") {
        console.log(`UNMEASURED: the claim registry on ${base} could not be read — ${reading.reason}`);
        console.log("Not reporting these paths free: an unreadable registry is not an empty one.");
        process.exit(REFUSE_EXIT);
      }
      const { live, unmeasured } = ownerLiveness(args.project, reading.claims, fetched);
      // An owner whose liveness could not be established must not fall through
      // to "dead". Only the claims on the paths being asked about matter — an
      // unreadable branch elsewhere in the registry is not this caller's
      // problem, and refusing on it would make the tool unusable.
      const blind = args.check
        .flatMap(p => allClaims(reading.claims, p))
        .filter(c => unmeasured.has(c.owner));
      if (blind.length > 0) {
        console.log(`UNMEASURED: ${blind.length} claim(s) on these paths have an owner this tree cannot resolve.`);
        for (const c of blind) console.log(`  ${c.owner} — ${unmeasured.get(c.owner)}`);
        console.log("Not reporting free: an owner that could not be read is not an owner that let go.");
        process.exit(REFUSE_EXIT);
      }
      const hits = contention(reading.claims, args.check, live);
      if (hits.size === 0) {
        // Say what was read, so "free" is distinguishable from "read nothing".
        const dead = args.check.flatMap(p => allClaims(reading.claims, p));
        // Say which of the two "free"s this is. A registry that is not there
        // and a registry that says nobody holds these paths are both safe to
        // branch on, and they are not the same reading — the first means the
        // mechanism has not reached this ref yet.
        console.log(
          reading.status === "absent"
            ? `free: there is no registry at ${FILE_CLAIMS_DIR}/ on ${base} yet, so nothing is declared`
            : `free: no live writer among ${reading.claims.length} claim(s) on ${base}` +
                (dead.length > 0 ? ` (${dead.length} DEAD claim(s) here, owner branch merged or gone)` : ""),
        );
        for (const c of dead) console.log(`  DEAD  ${c.owner}${c.issue ? ` (#${c.issue})` : ""}`);
      } else {
        console.log(`HELD: ${hits.size} of ${args.check.length} path(s) have a live writer.`);
        for (const [p, cs] of hits) {
          for (const c of cs) {
            console.log(`  ${p} <- ${c.owner}${c.issue ? ` (#${c.issue})` : ""}${c.note ? ` — ${c.note}` : ""}`);
          }
        }
        console.log("Branch on something else, or message that owner. Do not start here.");
        exit = REFUSE_EXIT;
      }
    } else if (args.claim.length > 0) {
      if (!args.owner) throw new Error("--claim needs --owner <branch>");
      // Other sessions read a claim from the branch it is pushed on, under the file that branch's
      // name gives; a claim whose owner is not that branch is never read (ai-review round 7).
      // A default branch is read as itself, so a claim committed there may name any owner.
      const here = git(args.project, "branch", "--show-current");
      const onDefault = here.out === (defaultBranch(args.project) ?? "") || ["main", "master", "trunk"].includes(here.out);
      if (here.ok && here.out !== "" && here.out !== args.owner && !onDefault) {
        throw new Error(
          `--owner ${args.owner} is not this branch (${here.out}): a claim is read from the branch it is pushed on, ` +
            `under that branch's name, so no other session would see it. Use --owner ${here.out}.`,
        );
      }
      // The owner's own file is the whole write, and it keeps the paths it already holds (#4432): a
      // second claim by the same owner adds to the first, so it never uncovers a file the branch still writes.
      const { entry, kept, added } = mergeClaim(args.project, args.owner, args.claim, args.issue, args.note);
      writeStore(args.project, entry);
      console.log(
        kept.length === 0
          ? `claimed ${args.claim.length} path(s) for ${args.owner}.`
          : `claimed ${added} new path(s) for ${args.owner} (${entry.paths.length} in the claim; kept ${kept.join(", ")}).`,
      );
      // A path the tree lacks may be a file about to be added (fine) or a guess (#5063): say how a guess leaves the claim.
      const seen = new Set<string>();
      for (const p of missingPaths({ owner: args.owner, paths: [...new Set(args.claim)] } as FileClaim, args.project)) {
        const key = p.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/:\d+(?::\d+)?$/, "").split("/").filter(s => s !== "" && s !== ".").join("/") || p; // case kept: two files that differ only in case are two files
        if (seen.has(key)) continue;
        seen.add(key);
        console.log(
          `${p} is not in the tree yet; if you write it under another name, --claim that name and run \`${syncRemedy(args.owner)}\`, ` +
            `which drops every claimed path the tree lacks: this one and any you have yet to write`,
        );
      }
      // `--claim` deletes no other owner's file (#4649): it only names the landed ones, so a worker's diff holds its own change.
      const { landed, unread } = landedPass(args.project, args.owner, args.fetch);
      if (landed.length > 0) console.log(landedLine(landed));
      if (unread !== null) console.log(`UNMEASURED: no landed claim was listed, because ${unread}.`);
      console.log(`Commit and PUSH ${claimFilePath(args.owner)} now — an unpushed claim is invisible, which is the whole defect.`);
    } else if (args.release) {
      if (!args.owner) throw new Error("--release needs --owner <branch>");
      const file = join(args.project, claimFilePath(args.owner));
      const had = existsSync(file);
      if (had) rmSync(file);
      console.log(`released ${had ? 1 : 0} claim(s) for ${args.owner}.`);
    } else if (args.sync) {
      if (!args.owner) throw new Error("--sync needs --owner <branch>");
      if (!existsSync(join(args.project, claimFilePath(args.owner)))) throw new Error(`no claim file for ${args.owner} (${claimFilePath(args.owner)}): nothing to sync`);
      const { dropped, removed } = syncClaim(args.project, args.owner);
      console.log(`dropped ${dropped.length} path(s) from the claim of ${args.owner}${dropped.length > 0 ? `: ${dropped.join(" ")}` : ""}.`);
      if (removed) console.log(`${args.owner} has no path left, so the claim file was removed.`);
      if (dropped.length > 0) console.log(`Commit and PUSH ${claimFilePath(args.owner)} now.`);
    } else if (args.prune) {
      const { pruned, unread } = prunePass(args.project, undefined, args.fetch);
      // A pass that read everything says nothing was due; one that did not has said what it could not read, and claims no more.
      if (pruned === 0) {
        console.log(
          unread === null
            ? "pruned 0 claim file(s): no owner with a claim file has a merged pull request that left its branch deleted or at the merged head"
            : "pruned 0 claim file(s).",
        );
      }
    } else if (args.list) {
      const base = baseRef();
      const reading = readRegistry(args.project, base);
      if (reading.status === "unreadable") {
        console.log(`UNMEASURED: ${reading.reason}`);
        process.exit(REFUSE_EXIT);
      }
      const { live, unmeasured } = ownerLiveness(args.project, reading.claims, fetched);
      // ABSENT and READ-EMPTY print differently on purpose. "Nobody has
      // declared anything" and "there is no registry on this ref yet" lead to
      // different next actions, and one line for both is how a reader stops
      // being able to tell.
      if (reading.status === "absent") {
        console.log(`no registry at ${FILE_CLAIMS_DIR}/ on ${base} — nothing has been declared yet`);
      } else if (reading.claims.length === 0) {
        console.log("the registry is present and declares no claims");
      }
      for (const c of reading.claims) {
        // Three states in the listing too. A `?` is a claim whose owner this
        // tree could not resolve, and printing it as DEAD would invite
        // someone to prune a live lock.
        const state = unmeasured.has(c.owner) ? "?   " : live.has(c.owner) ? "LIVE" : "DEAD";
        console.log(`${state}  ${c.owner}${c.issue ? ` (#${c.issue})` : ""}  ${c.paths.join(" ")}`);
        if (unmeasured.has(c.owner)) console.log(`        ${unmeasured.get(c.owner)}`);
      }
    } else {
      throw new Error("one of --check, --claim, --release, --sync, --list or --prune is required");
    }
  } catch (e) {
    console.log(`claim-files: ${e instanceof Error ? e.message : String(e)}`);
    exit = REFUSE_EXIT;
  }
  process.exit(exit);
}
