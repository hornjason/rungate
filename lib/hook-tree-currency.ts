/**
 * How OLD are the bytes a hook registration resolves to (#1216).
 *
 * `lib/hook-target-tree.ts` answers *which directory* a registration names.
 * This answers *which commit that directory is on*, and it exists because the
 * first question has been standing in for the second — its own header says so
 * at the end: `hook-target-tree` "answers which directory, never which
 * commit", and `specs/HOOK-ARCHITECTURE-SPEC.md` repeats the caution under
 * *Which tree the table was measured against*.
 *
 * ## The cost, measured twice in one day
 *
 * On 2026-10-23 the finding arbiter merged as #1282 and then adjudicated
 * nothing for several hours. `RUNGATE_HOOKS_DIR` resolves to
 * a hand-maintained working tree, and that tree was **14 commits behind
 * `origin/main`** — it did not contain the arbiter that had just merged. A
 * hand `fetch` + `merge --ff-only` turned it on, and it went stale again
 * within hours, twice the same day (`62536bd3` → `9f2080d6` → `7817f1df`).
 *
 * Nothing on disk said which `main` those hooks were. **A hook that is absent
 * and a hook that is fourteen commits old produce the same observation** —
 * the code runs and finds nothing — and only one of them is a bug in the
 * code.
 *
 * Same class as *An Unreleased Fix Looks Like a Fixed Bug*: a `lib/` fix is
 * dormant until the next publish. Worse here, because a published package
 * carries a version number and a working tree carries nothing at all.
 *
 * ## The READING does not move anything — and #3067's one exception
 *
 * `directoryCurrency` and everything it calls make no `fetch`, no `merge`, no
 * write of any kind: every git invocation in the reading is a query. That was
 * #1216's argument — silently updating a directory somebody executes from
 * costs the operator the moment they could have noticed.
 *
 * #3067 (Jason, 2026-11-29) answers that argument instead of overriding it:
 * `syncFolderToOriginMain` fast-forwards ONE shape — HEAD on `main` or parked
 * on a snapshot of `origin/main`, no git operation in progress, no tracked
 * edits, no locked file and no filtered file in the update's path — and it is
 * NOT silent. It reports
 * `updated <old>..<new> (N commits)` and every merged commit that touched
 * `hooks/`, so the moment of noticing moves to the line that says what
 * changed. Every other shape is reported and left exactly as it was. The
 * measured cost of the old rule was rungate's main folder 61 commits behind
 * and back to 5 behind within an hour of a hand update.
 *
 * The sync is OPT-IN: it runs only when `RUNGATE_FOLDER_SYNC` is exactly
 * `true` (`folderSyncEnabled`). Review round 4 of #3079 found another hold
 * the list lacked, and the pre-committed answer was to stop repairing a list
 * of probes and ship it off by default. Off, #1216's rule holds unchanged.
 *
 * The reading itself does not fetch, and that has a consequence it must own:
 * the base is the TARGET directory's own `origin/main`, whose freshness
 * depends on when that tree last fetched. At SessionStart the sync has just
 * fetched every repository it was handed, so those rows read a fresh base; a
 * tree it was not handed — not a git repository, or registered by the update
 * itself (see `censusOf`) — reads whatever its last fetch left. A tree that has never fetched can read `current` against
 * a remote-tracking ref that is itself months old. That is why every line
 * names the base SHA — two directories reporting different `origin/main`
 * SHAs is visible at a glance, and a reader who wants certainty can fetch by
 * hand. Reporting a number without the ref it was taken against would be the
 * same defect one level up.
 *
 * ## Three states, and the third is not a rounding of the first
 *
 * | state | means |
 * |---|---|
 * | `current` | the directory's HEAD contains every commit on the base |
 * | `behind` | N commits on the base are not in that HEAD, N and both SHAs named |
 * | `unmeasured` | not a working tree, absent, base unresolvable, or dirty |
 *
 * `unmeasured` never degrades to `current`. The whole defect is that a
 * reading nobody could take looks exactly like a clean one — the three
 * fail-open shapes in `lib/hook-target-tree.ts`'s header are the same list,
 * one question earlier.
 *
 * **Uncommitted changes read as `unmeasured`, not `current`.** Bytes that
 * correspond to no commit cannot be certified against one, and a hand-edited
 * live hook is precisely how a tree gets code nothing merged. But dirtiness
 * can only ever prevent a `current` reading — it never masks a `behind` one,
 * because "14 behind, and also edited" is strictly more useful than
 * "unmeasured".
 *
 * ## Where the reading has to appear
 *
 * Three surfaces were weighed; two are rejected here rather than in a PR
 * comment, because the rejections are the argument for the one that was
 * taken.
 *
 * - **A case in an existing suite.** CI has no `~/.claude/settings.json`, so
 *   on a runner the reading is UNMEASURED by construction — a permanent
 *   refusal, or a permanent skip. And it reaches whoever runs the suite,
 *   never the session whose hooks are the stale ones. Those are different
 *   people on different machines, and only the second can act.
 * - **A line in each hook's own output.** Fourteen registrations firing on
 *   every tool call is a message an operator stops reading, which is the
 *   failure `hooks/HookCurrency.hook.ts`'s CADENCE note already argues
 *   against. It also inverts: the copy that is fourteen commits old is
 *   exactly the one that does not contain the reporting code, so the stale
 *   hooks would be the silent ones and the current hooks would do all the
 *   reporting.
 * - **A startup report — taken.** Once per session, in the session whose
 *   hooks those are, printed beside `#879`'s reading, which is this one
 *   asked of `.git/hooks` instead.
 *
 * That third bullet's objection applies to the reporter too, and the answer
 * is structural: `HookCurrency` is registered twice — through
 * `${RUNGATE_HOOKS_DIR}` in `.claude/rungate/hooks.json`, which is subject to
 * the staleness it reports, and through `${CLAUDE_PROJECT_DIR}` in the repo's
 * `.claude/settings.json`, which resolves to the session's own checkout and
 * is not. **A reporter must be reachable by a path that cannot be stale for
 * the reason it reports**, and the second registration is what makes that
 * true here.
 *
 * ## Why `ahead` is not a fourth state
 *
 * A directory carrying local commits on top of the base still contains every
 * merged commit, so every merged fix reaches it. That is the question this
 * module asks. Whether the extra commits should exist is a different one and
 * `lib/hook-target-tree.ts` already refuses to answer two questions at once.
 */

import {
  type TargetTreeCensus,
  readEnvScopes,
  registeredTreeCensus,
} from "./hook-target-tree";
import { lstatSync } from "fs";
import { resolve } from "path";
import { readRegistrationScopes } from "./hook-scopes";
import { gitIsolatedArgs, gitIsolatedEnv } from "./git-isolation";

/** One git query's result. `status` is the exit code; a non-zero one is a reading. */
export interface GitResult {
  status: number;
  stdout: string;
}

/**
 * Run git in a directory.
 *
 * Injected rather than imported, for the reason `readFile` is injected into
 * `readRegistrationScopes`: a function that reaches for `child_process`
 * itself can only be tested against whatever repositories happen to be on the
 * machine running the suite.
 *
 * It must NOT throw for a non-zero exit — a directory that is not a
 * repository is the single most important case here, and an exception would
 * have to be caught somewhere that could turn it into silence.
 */
export type GitRunner = (dir: string, args: string[]) => GitResult;

/**
 * `spawnSync`, narrowed to what the runner below needs.
 *
 * Injected so this module keeps no `child_process` import, for the same
 * reason `readFile` is injected: a function that reaches for the machine can
 * only be tested against the machine.
 */
export type SpawnGit = (
  command: string,
  args: string[],
  options: { encoding: "utf-8"; env: NodeJS.ProcessEnv; timeout: number },
) => { status: number | null; stdout: string | null };

/** Per-invocation budget. A wedged directory must become a reading, not a hang. */
export const GIT_TIMEOUT_MS = 5_000;

/**
 * The ONE isolated runner, and the only one anything in production may use.
 *
 * ## Why this is not an optional hardening
 *
 * `git -C <dir>` reads that directory's `.git/config`, and several of its
 * keys are EXECUTABLE: `core.fsmonitor` is a command git runs, `core.hooksPath`
 * points at hooks git fires, `core.excludesFile` decides what git can see.
 * `lib/git-isolation.ts` holds the measured table.
 *
 * The exposure is sharper here than at any other call site in this tree,
 * and it comes from the feature's own premise. The directories this module
 * reads are the ones `RUNGATE_HOOKS_DIR` and friends resolve to — a
 * hand-maintained worktree that **this module exists because nobody is
 * watching**. And it runs at SessionStart, in every session on the machine.
 * An unisolated reader would be a hook written to report that an unsupervised
 * directory is stale, which executes whatever that unsupervised directory
 * tells it to.
 *
 * Measured 2026-10-23 on a planted repository with the key in its own
 * `.git/config` (not `~/.gitconfig`), git 2.x:
 *
 * | poisoned key | unisolated | isolated |
 * |---|---|---|
 * | `core.fsmonitor` → a script writing a marker | **marker written twice — git ran it** | not run |
 * | `core.excludesFile` → a list naming the edited hook | **`current`** | `unmeasured` |
 *
 * The second row is the one specific to this module: poisoning
 * `core.excludesFile` in the unwatched tree blinds the uncommitted-bytes
 * check, so a hand-edited hook certifies as matching a merged commit. The
 * directory gets to lie about its own cleanliness to the reading whose job
 * is to catch exactly that.
 *
 * `safe.directory` comes along from `GIT_ISOLATION_CONFIG` and is
 * load-bearing rather than a loosening — neutralising the global file
 * removes the ownership exception with it, and reading a worktree we
 * deliberately do not own is this module's whole job.
 *
 * Both halves or neither: the `-c` flags are the only thing covering the
 * checkout's own `.git/config`, and the env vars are the only thing covering
 * files nobody enumerated. That is why one binding builds both, instead of a
 * convention each caller follows.
 */
export function spawnGitRunner(spawn: SpawnGit, timeoutMs = GIT_TIMEOUT_MS): GitRunner {
  const env = gitIsolatedEnv();
  return (dir, args) => {
    const r = spawn("git", gitIsolatedArgs(["-C", dir, ...args]), {
      encoding: "utf-8",
      env,
      timeout: timeoutMs,
    });
    // A timed-out or killed child reports `status: null`. Mapping that to a
    // non-zero code makes it UNMEASURED, which is the honest reading — the
    // alternative is a SessionStart that hangs on a poisoned fsmonitor.
    return { status: r.status ?? 1, stdout: r.stdout ?? "" };
  };
}

export type CurrencyState = "current" | "behind" | "unmeasured";

export interface DirectoryCurrency {
  dir: string;
  state: CurrencyState;
  /** Commits on the base that this HEAD does not contain. `null` unless `behind`. */
  behind: number | null;
  /** The ref the comparison was taken against, as written. */
  base: string;
  /** What the base resolved to IN THIS DIRECTORY, so a reader can compare two rows. */
  baseSha: string | null;
  headSha: string | null;
  /** How many hook registrations execute out of this directory. */
  registrations: number;
  detail: string;
}

export interface RegistrationCurrency {
  reading: "MEASURED" | "UNMEASURED";
  unmeasuredReasons: string[];
  /** One row per distinct directory, sorted, worst state first. */
  directories: DirectoryCurrency[];
  /** Registrations whose path never resolved to a directory at all. */
  unresolved: number;
  /** Registrations this run looked at. Zero is UNMEASURED, not agreement. */
  examined: number;
}

const SHORT = 8;

function short(sha: string): string {
  return sha.slice(0, SHORT);
}

function unmeasured(
  dir: string,
  base: string,
  registrations: number,
  reason: string,
): DirectoryCurrency {
  return {
    dir,
    state: "unmeasured",
    behind: null,
    base,
    baseSha: null,
    headSha: null,
    registrations,
    detail: `${dir} could not be compared with ${base}: ${reason}`,
  };
}

/**
 * The currency of ONE directory.
 *
 * Ordered so each refusal names the cheapest distinct cause. A single
 * "could not read it" would be a refusal nobody can act on — "not a working
 * tree" and "the tree has no `origin/main`" need different repairs, and the
 * second one is a tree someone cloned without a remote, not a stale one.
 */
export function directoryCurrency(
  dir: string,
  base: string,
  git: GitRunner,
  registrations = 0,
): DirectoryCurrency {
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) {
    return unmeasured(
      dir,
      base,
      registrations,
      "it is not inside a git working tree — it is absent, or it is a hand-copied directory, and " +
        "either way nothing there relates those bytes to any merged commit",
    );
  }

  const head = git(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.status !== 0 || head.stdout.trim() === "") {
    return unmeasured(dir, base, registrations, "it has no HEAD commit");
  }

  const tip = git(dir, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (tip.status !== 0 || tip.stdout.trim() === "") {
    return unmeasured(
      dir,
      base,
      registrations,
      `${base} is not a ref in that tree, so nothing there says which ${base} those bytes came ` +
        `from. This reading never fetches, so an unfetched remote is a refusal and not a pass`,
    );
  }

  const headSha = head.stdout.trim();
  const baseSha = tip.stdout.trim();

  // `HEAD..base` — commits reachable from the base that this HEAD does not
  // contain. The direction is the whole measurement: transposed, the live
  // tree measured on 2026-10-23 reads 1 rather than 14, and 14 is the number
  // that matters. `test/unit/hook-tree-currency.test.ts` pins it with a
  // fixture that is behind by 3 AND ahead by 1, so no transposition can
  // produce the expected count.
  const count = git(dir, ["rev-list", "--count", `${headSha}..${baseSha}`]);
  const raw = count.stdout.trim();
  if (count.status !== 0 || !/^\d+$/.test(raw)) {
    return unmeasured(
      dir,
      base,
      registrations,
      `the commit count between HEAD and ${base} could not be read`,
    );
  }
  const behind = Number(raw);

  if (behind > 0) {
    return {
      dir,
      state: "behind",
      behind,
      base,
      baseSha,
      headSha,
      registrations,
      detail:
        `${dir} is at ${short(headSha)}, ${behind} commit(s) behind ${base} ` +
        `(${short(baseSha)}) in that tree. Anything merged in those ${behind} commit(s) is on ` +
        `main and is not running`,
    };
  }

  // Only reached when the directory is otherwise current, by design: see the
  // header. A dirty tree that is also behind keeps its `behind` reading.
  const dirty = git(dir, ["status", "--porcelain", "--", dir]);
  if (dirty.status !== 0) {
    return unmeasured(dir, base, registrations, "its working-tree status could not be read");
  }
  const modified = dirty.stdout.split("\n").filter(l => l.trim() !== "").length;
  if (modified > 0) {
    return unmeasured(
      dir,
      base,
      registrations,
      `its HEAD is ${base} (${short(baseSha)}) but ${modified} path(s) under it are uncommitted, ` +
        `so the bytes that execute correspond to no commit`,
    );
  }

  return {
    dir,
    state: "current",
    behind: 0,
    base,
    baseSha,
    headSha,
    registrations,
    detail: `${dir} is at ${short(headSha)}, which contains every commit on ${base}`,
  };
}

/** `current` last, so the rows that need acting on are the ones at the top. */
const ORDER: Record<CurrencyState, number> = { behind: 0, unmeasured: 1, current: 2 };

/**
 * The currency of every directory a resolved registration lands in.
 *
 * Takes the census rather than re-resolving anything: `registeredTreeCensus`
 * is the one binding that decides which directory a registration names, and a
 * second resolver here would be two deciders for one question
 * (`.claude/rules/checks-must-be-able-to-fail.md`, the fourth shape).
 *
 * This is also `registeredTreeCensus`'s first caller outside `test/`. It was
 * shipped by #1006 and nothing in production has ever called it — a library
 * function with no production caller is not shipped, however well tested.
 */
export function registrationCurrency(
  census: TargetTreeCensus,
  base: string,
  git: GitRunner,
): RegistrationCurrency {
  const reasons = [...census.unmeasuredReasons];

  const perDir = new Map<string, number>();
  for (const r of [...census.inRepo, ...census.foreign]) {
    if (r.resolved === null) continue;
    const dir = r.resolved.slice(0, r.resolved.lastIndexOf("/"));
    perDir.set(dir, (perDir.get(dir) ?? 0) + 1);
  }

  const directories = [...perDir.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([dir, n]) => directoryCurrency(dir, base, git, n));

  for (const d of directories) {
    if (d.state !== "current") reasons.push(d.detail);
  }

  if (directories.length === 0) {
    reasons.push(
      `no registration resolved to a directory, so no tree's age was read. Zero directories ` +
        `compared is not agreement — an empty row list here means the run found nothing to ` +
        `look at`,
    );
  }

  return {
    reading: reasons.length === 0 ? "MEASURED" : "UNMEASURED",
    unmeasuredReasons: reasons,
    directories: directories.sort((a, b) => ORDER[a.state] - ORDER[b.state]),
    unresolved: census.unresolved.length,
    examined: census.examined,
  };
}

/**
 * Assemble the whole reading from a machine.
 *
 * Every input is injected — `readFile`, the owned-hook list, the registry
 * commands and `git` — so this module keeps no `fs` and no `child_process`
 * import and a case can drive an absent scope, an empty tree or a directory
 * that is not a repository without touching the machine running the suite.
 * `lib/hook-scopes.ts` and `lib/hook-target-tree.ts` are both built this way
 * and the reason is the same one.
 *
 * `base` has no default. A default here would be a second place deciding
 * which branch a tree is measured against, and the caller already has to
 * know (`.claude/rules/config-access.md`: a built-in substituted silently is
 * the anti-pattern).
 */
export interface RegistrationInput {
  repoRoot: string;
  home: string;
  base: string;
  readFile: (path: string) => string | null;
  ownedHooks: string[];
  registryCommands: string[];
  git: GitRunner;
}

/**
 * The census function both the sync and the readings call — at different
 * moments. The hook calls it for the sync's roots BEFORE the update and for
 * the readings AFTER it, so a hook tree the update itself registers is not
 * synced this session: the reading compares it with its own unfetched
 * `origin/main`, which, if stale enough, reads `current`; the next session's
 * sync takes it. A disclosed limit (#3079 review), not the same census twice.
 */
function censusOf(input: RegistrationInput): TargetTreeCensus {
  return registeredTreeCensus(
    input.ownedHooks,
    readRegistrationScopes(input.repoRoot, input.home, input.readFile, input.registryCommands),
    readEnvScopes(input.repoRoot, input.home, input.readFile),
    input.repoRoot,
  );
}

export function readRegistrationCurrency(input: RegistrationInput): RegistrationCurrency {
  return registrationCurrency(censusOf(input), input.base, input.git);
}

/** Every directory a resolved registration executes from (#3067's hook trees). */
export function registeredHookDirs(input: RegistrationInput): string[] {
  const c = censusOf(input);
  return [...c.inRepo, ...c.foreign]
    .filter(r => r.resolved !== null)
    .map(r => r.resolved!.slice(0, r.resolved!.lastIndexOf("/")));
}

/**
 * The reading, as lines a human reads at session start.
 *
 * The headline carries all three counts rather than picking a class, so a
 * `behind` row and an `unmeasured` row can never hide behind each other —
 * which is the shape of the defect, not a formatting preference. Directories
 * that are `current` get no row: they are the ones nobody has to do anything
 * about, and a report whose every line is routine is a report nobody reads.
 */
export function currencyReportLines(r: RegistrationCurrency): string[] {
  const n = (s: CurrencyState) => r.directories.filter(d => d.state === s).length;
  const behind = n("behind");
  const unread = n("unmeasured");
  const current = n("current");
  const total = r.directories.length;

  if (total === 0) {
    return [`Hook tree currency UNMEASURED: ${r.unmeasuredReasons.join("; ")}`];
  }

  const lines: string[] = [
    behind === 0 && unread === 0
      ? `Hook tree currency: ${current} director(ies) current with ${r.directories[0]!.base}`
      : `Hook tree currency: ${current} current, ${behind} BEHIND, ${unread} UNMEASURED — ` +
        `of ${total} director(ies) hook registrations execute from`,
  ];

  for (const d of r.directories) {
    if (d.state === "current") continue;
    const tag = d.state === "behind" ? `BEHIND ${d.behind}` : "UNMEASURED";
    lines.push(`  ${tag}: ${d.detail} [${d.registrations} registration(s)]`);
  }

  if (r.unresolved > 0) {
    lines.push(
      `  UNMEASURED: ${r.unresolved} registration(s) name a path that resolves to no directory ` +
        `at all, so their age was not read either`,
    );
  }

  return lines;
}

// ── #3067: fast-forward a clean main folder to origin/main ───────────────

/**
 * The budget for the two WRITE calls, fetch and merge — never the 5 s read
 * budget. A merge killed mid-checkout leaves a partly written tree; the
 * reading after it says FAILED, but the cheaper fix is not to kill it. A
 * SessionStart command hook gets 600 s by default, so 60 s each fits.
 */
export const WRITE_TIMEOUT_MS = 60_000;

/**
 * Keys pinned at command scope on the two WRITE calls, `fetch` and `merge`,
 * on top of the isolation every call carries (`gitIsolatedArgs`).
 *
 * The isolation was written for queries. A fetch and a checkout reach config a
 * query never does, and several of those keys execute: a credential helper,
 * `core.sshCommand`, a remote's `uploadpack`, and an `ext::` transport behind
 * an `insteadOf`. Each is pinned to a value this module chose, so a folder's
 * own `.git/config` cannot run anything through the update.
 *
 * - `credential.helper` is reset (an empty value clears the list) and then
 *   set to `gh auth git-credential`. The isolation drops `~/.gitconfig` and
 *   with it the user's helper: measured on 2026-11-29, an isolated fetch of a
 *   private HTTPS consumer fails with "could not read Username", and succeeds
 *   with this helper. Without `gh`, a private remote reports UNMEASURED.
 * - `core.fileMode=false`: an executable-bit change is not an edit (#3067),
 *   neither for the status check nor for the merge that follows it.
 */
export const SYNC_WRITE_CONFIG: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ["credential.helper", ""],
  ["credential.helper", "!gh auth git-credential"],
  ["core.sshCommand", "ssh"],
  ["protocol.ext.allow", "never"],
  ["remote.origin.uploadpack", "git-upload-pack"],
  ["core.fileMode", "false"],
] as const);

/** BSD file flags that make a path unwritable: user- and system-immutable. */
const LOCK_FLAGS = new Set(["uchg", "schg"]);

/**
 * Read BSD file flags for absolute paths: path → flags (empty = none).
 * `null` means the reading could not be taken, and the caller holds.
 */
export type FileFlags = (paths: string[]) => Map<string, string[]> | null;

/**
 * The production flag reader. macOS only: `uchg` is a BSD flag, and on Linux
 * there is no such flag to find, so the reader returns an empty map — git's
 * own refusal is what a Linux immutable file would produce, and that is
 * reported as a refused fast-forward. Only reads: `chflags` appears nowhere in
 * this module, because changing a lock is Jason's call.
 */
export function statFlagsReader(spawn: SpawnGit, platform: string = process.platform): FileFlags {
  return paths => {
    if (platform !== "darwin" || paths.length === 0) return new Map();
    const r = spawn("stat", ["-f", "%Sf\t%N", ...paths], {
      encoding: "utf-8",
      env: process.env,
      timeout: GIT_TIMEOUT_MS,
    });
    // A path that does not exist yet is an error line and a non-zero exit;
    // the paths that do exist are still printed. No output at all is a
    // reading that was not taken.
    if (r.status === null || (r.stdout ?? "") === "") return r.status === 0 ? new Map() : null;
    const out = new Map<string, string[]>();
    for (const line of (r.stdout ?? "").split("\n")) {
      const tab = line.indexOf("\t");
      if (tab === -1) continue;
      const flags = line.slice(0, tab);
      out.set(line.slice(tab + 1), flags === "-" ? [] : flags.split(","));
    }
    return out;
  };
}

/**
 * `held` means nothing was written. `failed` means the merge started and the
 * tree is not where it was, nor at origin/main — a state a person must look
 * at, and never reported as a clean hold.
 */
export type SyncState = "updated" | "current" | "held" | "skipped" | "unmeasured" | "failed";

export interface FolderSync {
  dir: string;
  state: SyncState;
  from: string | null;
  to: string | null;
  /** Commits on origin/main that HEAD lacked — brought in, or that would have been. */
  commits: number | null;
  /** `<sha> <subject>` of each merged commit that touched `hooks/`. */
  hookCommits: string[];
  /** The files that held the update, when files are the reason. */
  paths: string[];
  reason: string;
}

const MAIN = "main";
const ORIGIN_MAIN = "origin/main";

function lines(stdout: string): string[] {
  return stdout.split("\n").filter(l => l.trim() !== "");
}

/** `-z` output: paths exactly as on disk, never C-quoted (non-ASCII, newlines). */
function zPaths(stdout: string): string[] {
  return stdout.split("\0").filter(p => p !== "");
}

/** The switch for the folder sync. Off unless set (#3079 review round 4). */
export const FOLDER_SYNC_ENV = "RUNGATE_FOLDER_SYNC";

/**
 * Whether the SessionStart folder sync runs: only when the variable is exactly
 * the string `true` — not `TRUE`, not `1`, not a prefix. A loose reading of a
 * switch that moves checkouts turns it on by accident; the convention is
 * `RUNGATE_REQUIRE_AI_REVIEW`'s (`.claude/rules/config-access.md`). Off,
 * HookCurrency moves no checkout (it still reinstalls stale git hooks, #3729).
 */
export function folderSyncEnabled(env: NodeJS.ProcessEnv): boolean {
  return env[FOLDER_SYNC_ENV] === "true";
}

/** The refspec the fetch names, so a remote whose configured one skips main still updates origin/main. */
export const MAIN_REFSPEC = "+refs/heads/main:refs/remotes/origin/main";

/** Markers under the git dir meaning an operation owns HEAD, even on a clean tree. */
const IN_PROGRESS: ReadonlyArray<readonly [marker: string, op: string]> = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase or am"],
  ["BISECT_LOG", "bisect"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["sequencer", "cherry-pick or revert sequence"],
];

/**
 * Whether a path is there at all. Absent (ENOENT, ENOTDIR) is `false`; any
 * other error is `true`, so the caller asks about the path and holds when the
 * answer cannot be read — an unreadable path is never treated as missing.
 */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * Bring ONE repository folder to origin/main when it is safe, and say what
 * happened either way. Never throws for a git failure; every exit is a state.
 *
 * Safe means all of: HEAD on `main` or detached on an ancestor of
 * `origin/main`; no rebase, am, bisect, merge, cherry-pick or revert in
 * progress; no tracked edits (mode-only changes excepted); no untracked
 * or ignored file at a path the update adds (a fast-forward overwrites an
 * ignored one); no `uchg` or `schg` file or directory in the update's path,
 * renamed sources included; no path the update touches carrying a `filter`
 * attribute in the INCOMING tree (LFS and friends cannot run in an isolated
 * checkout, and would write pointer files). Anything else holds, naming why.
 * A merge that starts and does not finish is `failed`, never `held`.
 *
 * `lock`, when given, serialises the two SessionStart registrations of
 * HookCurrency on one repository: a folder another sync holds is skipped.
 */
export function syncFolderToOriginMain(
  dir: string,
  deps: { git: GitRunner; write: GitRunner; flags: FileFlags; lock?: (dir: string) => (() => void) | null },
): FolderSync {
  const { git } = deps;
  const at = (state: SyncState, reason: string, extra: Partial<FolderSync> = {}): FolderSync => ({
    dir, state, from: null, to: null, commits: null, hookCommits: [], paths: [], reason, ...extra,
  });
  const write = (args: string[]) => [...SYNC_WRITE_CONFIG.flatMap(([k, v]) => ["-c", `${k}=${v}`]), ...args];

  const head = git(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.status !== 0 || head.stdout.trim() === "") return at("unmeasured", "it has no HEAD commit");
  const from = head.stdout.trim();

  const branch = git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const onBranch = branch.status === 0 ? branch.stdout.trim() : null;
  if (onBranch !== null && onBranch !== MAIN) {
    return at("skipped", `HEAD is on ${onBranch}, not ${MAIN}`, { from });
  }

  const release = deps.lock ? deps.lock(dir) : () => {};
  if (release === null) return at("skipped", "another session is syncing this folder now", { from });
  try {
    return syncLocked(dir, deps, from, onBranch, at, write);
  } finally {
    release();
  }
}

/** The part of the sync that runs holding the folder's lock. */
function syncLocked(
  dir: string,
  deps: { git: GitRunner; write: GitRunner; flags: FileFlags },
  from: string,
  onBranch: string | null,
  at: (state: SyncState, reason: string, extra?: Partial<FolderSync>) => FolderSync,
  write: (args: string[]) => string[],
): FolderSync {
  const { git } = deps;
  const fetched = deps.write(dir, write(["fetch", "--quiet", "--no-tags", "origin", MAIN_REFSPEC]));
  if (fetched.status !== 0) {
    return at("unmeasured", `fetching origin ${MAIN} failed (exit ${fetched.status}), so nothing was compared or moved`, { from });
  }
  const tip = git(dir, ["rev-parse", "--verify", "--quiet", `${ORIGIN_MAIN}^{commit}`]);
  if (tip.status !== 0 || tip.stdout.trim() === "") {
    return at("unmeasured", `${ORIGIN_MAIN} does not resolve after the fetch`, { from });
  }
  const to = tip.stdout.trim();
  if (to === from) return at("current", `at ${ORIGIN_MAIN}`, { from, to, commits: 0 });

  const count = git(dir, ["rev-list", "--count", `${from}..${to}`]);
  if (count.status !== 0 || !/^\d+$/.test(count.stdout.trim())) {
    return at("unmeasured", `the commit count between HEAD and ${ORIGIN_MAIN} could not be read`, { from, to });
  }
  const commits = Number(count.stdout.trim());
  const base = { from, to, commits };

  // A rebase stopped on a clean tree is HEAD detached on an ancestor — the
  // shape of a parked snapshot. `--git-path` resolves each marker in this
  // worktree's own git dir.
  const markers = git(dir, ["rev-parse", ...IN_PROGRESS.flatMap(([m]) => ["--git-path", m])]);
  const markerPaths = lines(markers.stdout);
  if (markers.status !== 0 || markerPaths.length !== IN_PROGRESS.length) {
    return at("unmeasured", "whether a git operation is in progress could not be read", base);
  }
  const busy = IN_PROGRESS.find((_, i) => present(resolve(dir, markerPaths[i]!)));
  if (busy) return at("held", `${busy[1]} in progress`, base);

  // HEAD is not origin/main. Contains it (commits === 0): local commits on
  // top. Neither contains the other: diverged. Either way, not a fast-forward.
  if (commits === 0 || git(dir, ["merge-base", "--is-ancestor", from, to]).status !== 0) {
    return at("held", onBranch
      ? `${MAIN} has local commits ${ORIGIN_MAIN} does not, so it cannot be fast-forwarded`
      : `HEAD is detached on a commit that is not on ${ORIGIN_MAIN}, so it is not a parked snapshot`, base);
  }

  const status = git(dir, ["-c", "core.fileMode=false", "status", "--porcelain", "--untracked-files=no"]);
  if (status.status !== 0) return at("unmeasured", "its working-tree status could not be read", base);
  const edited = lines(status.stdout).map(l => l.slice(3));
  if (edited.length > 0) return at("held", `${edited.length} tracked file(s) are edited`, { ...base, paths: edited });

  // -z: exact names, never C-quoted. --no-renames: a rename lists its source
  // too, so a locked file the update moves away is checked.
  const diff = git(dir, ["diff", "-z", "--name-only", "--no-renames", from, to]);
  const addedRead = git(dir, ["diff", "-z", "--name-only", "--no-renames", "--diff-filter=A", from, to]);
  if (diff.status !== 0 || addedRead.status !== 0) return at("unmeasured", "the paths the update would touch could not be listed", base);
  const changed = zPaths(diff.stdout);
  const added = zPaths(addedRead.stdout);

  // `ls-files --others` with no exclude option lists ignored files too.
  if (added.length > 0) {
    const others = git(dir, ["ls-files", "-z", "--others", "--", ...added]);
    if (others.status !== 0) return at("unmeasured", "untracked files at the update's new paths could not be listed", base);
    const inTheWay = zPaths(others.stdout);
    if (inTheWay.length > 0) {
      return at("held", `${inTheWay.length} untracked or ignored file(s) sit at paths the update adds, ` +
        `and a fast-forward would overwrite them`, { ...base, paths: inTheWay });
    }
  }

  const abs = changed.map(p => `${dir}/${p}`);
  // Only what is there can carry a flag. A path the update creates is not
  // locked, and `stat` on it is an error, not a reading that failed.
  const candidates = [...new Set([...abs, ...abs.map(p => p.slice(0, p.lastIndexOf("/")))])].filter(present);
  const flags = deps.flags(candidates);
  if (flags === null) return at("held", "file locks could not be read, so the update's path was not checked", base);
  const locked = [...flags.entries()].filter(([, f]) => f.some(x => LOCK_FLAGS.has(x)));
  if (locked.length > 0) {
    const kinds = [...new Set(locked.flatMap(([, f]) => f.filter(x => LOCK_FLAGS.has(x))))].join(", ");
    return at("held", `${locked.length} path(s) the update would touch are locked (${kinds}). ` +
      `Unlocking is Jason's call; nothing here changes a lock`, { ...base, paths: locked.map(([p]) => p) });
  }

  // Attributes are read from the INCOMING tree, so a filter the update itself
  // brings counts. git before 2.40 has no --source: then the current tree's
  // attributes are read, and an update changing any .gitattributes holds,
  // because its new rules went unread.
  let attrs = git(dir, ["check-attr", "-z", `--source=${to}`, "filter", "--", ...changed]);
  if (attrs.status !== 0) {
    const rules = changed.filter(p => p === ".gitattributes" || p.endsWith("/.gitattributes"));
    if (rules.length > 0) {
      return at("held", `the update changes ${rules.length} .gitattributes file(s) and this git cannot read ` +
        `attributes from the incoming tree`, { ...base, paths: rules });
    }
    attrs = git(dir, ["check-attr", "-z", "filter", "--", ...changed]);
  }
  if (attrs.status !== 0) return at("unmeasured", "the update's paths could not be checked for filters", base);
  // -z output is `path NUL attribute NUL value NUL`, so a value is every third field.
  const fields = attrs.stdout.split("\0");
  const filtered: string[] = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 2] !== "unspecified" && fields[i + 2] !== "unset") filtered.push(fields[i]!);
  }
  if (filtered.length > 0) {
    return at("held", `${filtered.length} path(s) the update touches use a git filter (LFS or similar), ` +
      `which an isolated update cannot run`, { ...base, paths: filtered });
  }

  const merged = deps.write(dir, write(["merge", "--ff-only", "--no-overwrite-ignore", "--quiet", to]));
  const after = git(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).stdout.trim();
  if (merged.status !== 0 || after !== to) {
    // Nothing written is a hold. HEAD elsewhere, a tracked file changed, or a
    // file now at a path the update adds (none was there: checked above) is a
    // checkout that started and did not finish.
    const dirty = git(dir, ["-c", "core.fileMode=false", "status", "--porcelain", "--untracked-files=no"]);
    const leftovers = added.length > 0 ? zPaths(git(dir, ["ls-files", "-z", "--others", "--", ...added]).stdout) : [];
    const untouched = after === from && dirty.status === 0 && lines(dirty.stdout).length === 0 && leftovers.length === 0;
    return at(untouched ? "held" : "failed", untouched
      ? `git merge --ff-only exited ${merged.status} and wrote nothing`
      : `git merge --ff-only exited ${merged.status} part-way: HEAD is ${short(after || "unknown")} and the tree is ` +
        `partly written — look at it by hand`, { ...base, paths: [...lines(dirty.stdout).map(l => l.slice(3)), ...leftovers] });
  }
  const hookLog = git(dir, ["log", "--format=%h %s", `${from}..${to}`, "--", "hooks/"]);
  return at("updated", `fast-forwarded to ${ORIGIN_MAIN}`, { ...base, hookCommits: lines(hookLog.stdout) });
}

/**
 * The repositories to sync: the session's folder first, then each hook
 * tree's, once per repository however many registrations point into it.
 */
export function syncRoots(projectRoot: string, hookDirs: string[], git: GitRunner): string[] {
  const roots: string[] = [];
  for (const d of [projectRoot, ...hookDirs]) {
    const top = git(d, ["rev-parse", "--show-toplevel"]);
    const root = top.stdout.trim();
    if (top.status === 0 && root !== "" && !roots.includes(root)) roots.push(root);
  }
  return roots;
}

/** How many held paths are named before the rest are counted. */
const PATHS_SHOWN = 10;

/** One line per folder, plus the hook commits or the held paths under it. */
export function syncReportLines(results: FolderSync[]): string[] {
  const out: string[] = [];
  for (const r of results) {
    if (r.state === "updated") {
      // "hooks not run": every call carries `core.hooksPath=/dev/null` (the
      // isolation), so a repo's post-merge steps — an install, a build — are
      // deliberately skipped. Said here so nobody assumes they ran.
      out.push(`Folder sync: ${r.dir} updated ${short(r.from!)}..${short(r.to!)} (${r.commits} commits); hooks not run`);
      for (const c of r.hookCommits) out.push(`  hooks/ changed by ${c}`);
    } else if (r.state === "current") {
      out.push(`Folder sync: ${r.dir} current with ${ORIGIN_MAIN} (${short(r.to ?? r.from ?? "")})`);
    } else if (r.state === "skipped") {
      out.push(`Folder sync: ${r.dir} left alone — ${r.reason}`);
    } else if (r.state === "held") {
      out.push(`Folder sync: ${r.dir} NOT updated, ${r.commits} behind ${ORIGIN_MAIN} — ${r.reason}`);
      for (const p of r.paths.slice(0, PATHS_SHOWN)) out.push(`  ${p}`);
      if (r.paths.length > PATHS_SHOWN) out.push(`  … and ${r.paths.length - PATHS_SHOWN} more`);
    } else if (r.state === "failed") {
      out.push(`Folder sync FAILED: ${r.dir} — ${r.reason}`);
      for (const p of r.paths.slice(0, PATHS_SHOWN)) out.push(`  ${p}`);
    } else {
      out.push(`Folder sync UNMEASURED: ${r.dir} — ${r.reason}`);
    }
  }
  return out;
}
