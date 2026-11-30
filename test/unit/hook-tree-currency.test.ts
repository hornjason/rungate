import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  type GitResult,
  type GitRunner,
  type SpawnGit,
  currencyReportLines,
  directoryCurrency,
  folderSyncEnabled,
  registrationCurrency,
  spawnGitRunner,
  type FileFlags,
  FOLDER_SYNC_ENV,
  GIT_TIMEOUT_MS,
  SYNC_WRITE_CONFIG,
  WRITE_TIMEOUT_MS,
  statFlagsReader,
  syncFolderToOriginMain,
  syncReportLines,
  syncRoots,
} from "../../lib/hook-tree-currency";
import { GIT_ISOLATION_CONFIG, GIT_ISOLATION_ENV } from "../../lib/git-isolation";
import { structuralCut } from "../../lib/source-slice";
import { SYNC_LOCK_STALE_MS, acquireSyncLock } from "../../lib/folder-sync-lock";
import type { TargetTreeCensus, TargetReading } from "../../lib/hook-target-tree";
import { liveRegistrationCurrency } from "../helpers/user-settings";

/**
 * #1216 — a hook registration resolves to a working tree N commits behind
 * main, and nothing on disk says which main.
 *
 * `lib/hook-target-tree.ts` answers which DIRECTORY a registration names.
 * Until this file there was nothing that answered which COMMIT that
 * directory is on, and the two failures are indistinguishable from outside:
 * a hook that is absent and a hook that is fourteen commits old both look
 * like the code running and finding nothing.
 *
 * Measured 2026-10-23, the live instance this was written against: the
 * finding arbiter merged as #1282 and adjudicated nothing for hours because
 * `RUNGATE_HOOKS_DIR`'s tree was 14 commits behind and did not contain it.
 *
 * ## What separates pass from fail here
 *
 * The counting case is the one that can go green for the wrong reason, so it
 * is built as a fixture that is **behind by 3 and ahead by 1**. The cheapest
 * wrong spelling of the measurement — `base..HEAD` instead of `HEAD..base` —
 * returns 1 on that fixture, not 0, so the case separates by MEMBERSHIP and
 * not merely by non-zero. A fixture only behind would pass under the
 * transposition reading 0 vs 3 only because one of them is falsy, and a
 * later refactor that lost the direction would still have to be caught by
 * the number.
 *
 * Both halves are driven: a fake `GitRunner` for the branchy refusals, where
 * planting a real repository that cannot resolve its own base is more
 * machinery than the case is worth — and REAL git for everything the fake
 * could agree with me about. A fake keyed on argument arrays answers
 * whatever this file says it answers, so every argument spelling, every
 * `rev-parse` form and the `--porcelain` pathspec are pinned by the real-git
 * cases only.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");
const BASE = "origin/main";

let FIX = "";
beforeAll(() => {
  FIX = mkdtempSync(join(tmpdir(), "hook-tree-currency-"));
});
afterAll(() => {
  if (FIX) rmSync(FIX, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8" }).trim();
}

/**
 * The runner the production hook supplies, byte for byte — so every case
 * below runs the isolated argv and env the hook runs, and an isolation flag
 * that broke an ordinary reading would redden the whole file rather than
 * only HC-19.
 */
const realGit: GitRunner = spawnGitRunner(spawnSync);

function commit(dir: string, name: string): void {
  writeFileSync(join(dir, name), name);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", name]);
}

/**
 * An upstream with `main`, and a clone that has fetched it.
 *
 * `behind` commits are added upstream after the clone; `ahead` are added
 * locally. The clone fetches once at the end so its `origin/main` is real
 * rather than configured — the module reads the TARGET tree's own
 * remote-tracking ref and never fetches, and a fixture that faked the ref
 * would not be exercising that.
 */
function pair(name: string, behind: number, ahead: number): string {
  const up = join(FIX, `${name}-upstream`);
  const clone = join(FIX, name);
  mkdirSync(up, { recursive: true });
  git(up, ["init", "-q", "-b", "main"]);
  commit(up, "base.txt");
  execFileSync("git", ["clone", "-q", up, clone], { encoding: "utf-8" });
  for (let i = 0; i < ahead; i++) commit(clone, `local-${i}.txt`);
  for (let i = 0; i < behind; i++) commit(up, `upstream-${i}.txt`);
  git(clone, ["fetch", "-q", "origin", "main"]);
  git(clone, ["update-ref", "refs/remotes/origin/main", git(clone, ["rev-parse", "FETCH_HEAD"])]);
  mkdirSync(join(clone, "hooks"), { recursive: true });
  return clone;
}

/** A census carrying exactly these resolved paths, with nothing else to say. */
function census(resolved: string[], extra: Partial<TargetTreeCensus> = {}): TargetTreeCensus {
  const reading = (path: string): TargetReading => ({
    hook: "X",
    scope: "user-settings",
    command: `bun ${path}`,
    spelling: "RUNGATE_HOOKS_DIR",
    target: "foreign",
    resolved: path,
    detail: "",
  });
  return {
    reading: "MEASURED",
    unmeasuredReasons: [],
    examined: resolved.length,
    inRepo: [],
    foreign: resolved.map(reading),
    unresolved: [],
    ...extra,
  };
}

/** A runner that answers from a table, for the refusals real git cannot cheaply stage. */
function fakeGit(table: Record<string, GitResult>): GitRunner {
  return (dir, args) => table[`${dir} ${args.join(" ")}`] ?? { status: 128, stdout: "" };
}

// ── The reading itself ───────────────────────────────────────────────────

describe("#1216: a resolved hook directory reports its currency", () => {
  test("HC-1: a tree behind the base reads BEHIND N, naming N and the base it measured", () => {
    // Behind 3 AND ahead 1. `origin/main..HEAD` returns 1 here, so neither
    // the count nor the pass/fail can survive a transposed range.
    const dir = join(pair("behind-and-ahead", 3, 1), "hooks");
    const r = directoryCurrency(dir, BASE, realGit, 7);

    expect(r.state).toBe("behind");
    expect(r.behind, "the count is not the number of commits the base holds and HEAD does not").toBe(
      3,
    );
    expect(r.base).toBe(BASE);
    expect(r.baseSha, "the reading does not name the main it was taken against").not.toBeNull();
    expect(r.headSha).not.toBe(r.baseSha);
    expect(r.registrations).toBe(7);
    expect(r.detail).toContain("3 commit(s) behind origin/main");
    expect(r.detail, "the base SHA is absent, so two rows cannot be compared").toContain(
      r.baseSha!.slice(0, 8),
    );
  });

  test("HC-2: a tree holding every commit on the base reads current", () => {
    const dir = join(pair("current", 0, 0), "hooks");
    const r = directoryCurrency(dir, BASE, realGit);
    expect(r.state).toBe("current");
    expect(r.behind).toBe(0);
    expect(r.headSha).toBe(r.baseSha);
  });

  test("HC-3: local commits on top of the base are still current, not a fourth state", () => {
    // Every merged commit reaches it, which is the question this asks.
    const dir = join(pair("ahead-only", 0, 2), "hooks");
    const r = directoryCurrency(dir, BASE, realGit);
    expect(r.state).toBe("current");
    expect(r.headSha).not.toBe(r.baseSha);
  });

  test("HC-4: a directory that is not a working tree is UNMEASURED, never current", () => {
    const loose = join(FIX, "not-a-repo", "hooks");
    mkdirSync(loose, { recursive: true });
    const r = directoryCurrency(loose, BASE, realGit);
    expect(r.state).toBe("unmeasured");
    expect(r.behind, "an unmeasured row carried a count somebody could read").toBeNull();
    expect(r.baseSha).toBeNull();
    expect(r.detail).toContain("not inside a git working tree");
  });

  test("HC-5: an absent directory is UNMEASURED, and says so rather than throwing", () => {
    const r = directoryCurrency(join(FIX, "nothing-here", "hooks"), BASE, realGit);
    expect(r.state).toBe("unmeasured");
    expect(r.detail).toContain("not inside a git working tree");
  });

  test("HC-6: a tree with no such base ref is UNMEASURED — this reading never fetches", () => {
    const dir = join(FIX, "no-remote");
    mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-q", "-b", "main"]);
    commit(dir, "only.txt");

    const r = directoryCurrency(dir, BASE, realGit);
    expect(r.state).toBe("unmeasured");
    expect(r.detail).toContain("is not a ref in that tree");

    // And the refusal is distinct from HC-4's: two causes, two repairs.
    expect(r.detail).not.toContain("not inside a git working tree");
  });

  test("HC-7: uncommitted bytes under the directory are UNMEASURED, not current", () => {
    const repo = pair("dirty-current", 0, 0);
    const dir = join(repo, "hooks");
    const clean = directoryCurrency(dir, BASE, realGit);
    expect(clean.state, "the control is not current, so the next row proves nothing").toBe(
      "current",
    );

    writeFileSync(join(dir, "Edited.hook.ts"), "hand-edited\n");
    const r = directoryCurrency(dir, BASE, realGit);
    expect(r.state).toBe("unmeasured");
    expect(r.detail).toContain("uncommitted");
  });

  test("HC-8: dirty never MASKS a behind reading — it only blocks a current one", () => {
    const repo = pair("dirty-behind", 4, 0);
    const dir = join(repo, "hooks");
    writeFileSync(join(dir, "Edited.hook.ts"), "hand-edited\n");
    const r = directoryCurrency(dir, BASE, realGit);
    expect(r.state).toBe("behind");
    expect(r.behind).toBe(4);
  });
});

// ── Rolling the rows up ──────────────────────────────────────────────────

describe("#1216: the census becomes a currency reading", () => {
  test("HC-9: one row per distinct directory, counting the registrations in it", () => {
    const a = join(pair("rollup-a", 2, 0), "hooks");
    const b = join(pair("rollup-b", 0, 0), "hooks");
    const r = registrationCurrency(
      census([`${a}/One.hook.ts`, `${a}/Two.hook.ts`, `${b}/Three.hook.ts`]),
      BASE,
      realGit,
    );

    expect(r.directories.map(d => d.dir).sort()).toEqual([a, b].sort());
    expect(r.directories.find(d => d.dir === a)!.registrations).toBe(2);
    expect(r.directories.find(d => d.dir === b)!.registrations).toBe(1);
    expect(r.directories[0]!.state, "a behind row did not sort above a current one").toBe("behind");
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain("2 commit(s) behind");
  });

  test("HC-10: zero directories is UNMEASURED — it is not every directory being current", () => {
    const r = registrationCurrency(census([]), BASE, fakeGit({}));
    expect(r.reading).toBe("UNMEASURED");
    expect(r.directories).toEqual([]);
    expect(r.unmeasuredReasons.join(" ")).toContain("Zero directories compared is not agreement");
    expect(currencyReportLines(r)[0]).toStartWith("Hook tree currency UNMEASURED:");
  });

  test("HC-11: a census that was itself UNMEASURED cannot be laundered into a clean reading", () => {
    const dir = join(pair("laundering", 0, 0), "hooks");
    const r = registrationCurrency(
      census([`${dir}/One.hook.ts`], {
        reading: "UNMEASURED",
        unmeasuredReasons: ["user-settings env: not on this machine"],
      }),
      BASE,
      realGit,
    );
    expect(r.directories[0]!.state).toBe("current");
    expect(r.reading, "every directory was current, so the census's own refusal was dropped").toBe(
      "UNMEASURED",
    );
    expect(r.unmeasuredReasons.join(" ")).toContain("not on this machine");
  });

  test("HC-12: registrations that resolved to nothing are carried, not dropped", () => {
    const dir = join(pair("unresolved-carried", 0, 0), "hooks");
    const r = registrationCurrency(
      census([`${dir}/One.hook.ts`], {
        unresolved: [
          {
            hook: "Y",
            scope: "user-settings",
            command: "bun ${NOPE}/Y.hook.ts",
            spelling: "NOPE",
            target: "unresolved",
            resolved: null,
            detail: "NOPE is not defined by any scope this run could read",
          },
        ],
      }),
      BASE,
      realGit,
    );
    expect(r.unresolved).toBe(1);
    expect(currencyReportLines(r).join("\n")).toContain("resolves to no directory");
  });
});

// ── What a reader actually sees ──────────────────────────────────────────

describe("#1216: the reading reaches a reader", () => {
  test("HC-13: the headline carries all three counts, so neither state hides the other", () => {
    const behind = join(pair("report-behind", 5, 0), "hooks");
    const current = join(pair("report-current", 0, 0), "hooks");
    const loose = join(FIX, "report-loose", "hooks");
    mkdirSync(loose, { recursive: true });

    const lines = currencyReportLines(
      registrationCurrency(
        census([`${behind}/A.hook.ts`, `${current}/B.hook.ts`, `${loose}/C.hook.ts`]),
        BASE,
        realGit,
      ),
    );

    expect(lines[0]).toBe(
      "Hook tree currency: 1 current, 1 BEHIND, 1 UNMEASURED — of 3 director(ies) hook " +
        "registrations execute from",
    );
    const body = lines.slice(1).join("\n");
    expect(body).toContain("BEHIND 5");
    expect(body).toContain(behind);
    expect(body).toContain(loose);
    expect(body, "a current directory got a row, which is the noise that stops it being read").not.toContain(
      current,
    );
  });

  test("HC-14: an all-current reading says so in one line and names the base", () => {
    const dir = join(pair("report-all-current", 0, 0), "hooks");
    const lines = currencyReportLines(
      registrationCurrency(census([`${dir}/A.hook.ts`]), BASE, realGit),
    );
    expect(lines).toEqual(["Hook tree currency: 1 director(ies) current with origin/main"]);
  });
});

// ── It is wired, and it is wired to real git ─────────────────────────────

describe("#1216: the mechanism has a production caller", () => {
  test("HC-15: the SessionStart hook imports it, so this is not a library nobody calls", () => {
    // `registeredTreeCensus` shipped under #1006 and `git grep` outside its
    // own test file returned nothing for a month. A library function with no
    // production caller is not shipped, however well tested.
    const hook = readFileSync(join(REPO_ROOT, "hooks", "HookCurrency.hook.ts"), "utf-8");
    expect(hook).toContain("hook-tree-currency");
    expect(hook).toContain("currencyReportLines");
    expect(hook).toContain("readRegistrationCurrency");

    // And it builds its runner through the one isolated binding. An inline
    // `spawnSync('git', …)` here is how the unisolated version shipped in
    // the first place, and HC-18 cannot see it: HC-18 drives the runner it
    // is handed, so a second runner built beside it is invisible to the
    // population it measures.
    expect(hook).toContain("spawnGitRunner(spawnSync)");
    expect(
      [...hook.matchAll(/spawnSync\(\s*['"]git['"]/g)].length,
      "the hook spawns git directly instead of going through spawnGitRunner, so a directory " +
        "nobody supervises gets to run its own .git/config at SessionStart",
    ).toBe(0);
  });

  test("HC-16: the READING never fetches, merges or writes — every git call in it is a query", () => {
    // Scoped to `directoryCurrency` since #3067: the module now also holds
    // `syncFolderToOriginMain`, whose two writes are pinned by SY-10. The
    // reading itself stays query-only, and this cut is where that is asserted.
    const src = structuralCut(
      readFileSync(join(REPO_ROOT, "lib", "hook-tree-currency.ts"), "utf-8"),
      "export function directoryCurrency(",
      { endAnchor: "\n}" },
    );
    const calls = [...src.matchAll(/git\(\s*dir\s*,\s*\[([^\]]*)\]/g)].map(m =>
      m[1]!.split(",")[0]!.trim().replace(/['"]/g, ""),
    );
    expect(calls.length, "no git invocation was found, so this asserts nothing").toBeGreaterThan(3);
    expect(
      calls.filter(c => !["rev-parse", "rev-list", "status"].includes(c)),
      "a git subcommand that is not a query reached a directory somebody is executing from. " +
        "#1216 is explicit that this must REPORT staleness, never repair it",
    ).toEqual([]);
  });

  test("HC-18: EVERY invocation carries both halves of the isolation, and a timeout", () => {
    // A subcommand allowlist alone is a detector narrower than what it
    // detects (`.claude/rules/checks-must-be-able-to-fail.md`, shape two):
    // "we only ran rev-list" stays green against an unisolated call for
    // ever. This asserts the POPULATION of invocations, not a string in the
    // source — the recorder runs a whole multi-directory reading and every
    // call it saw has to carry the flags.
    const seen: { args: string[]; env: NodeJS.ProcessEnv; timeout: number }[] = [];
    const recorder: SpawnGit = (_cmd, args, opts) => {
      seen.push({ args, env: opts.env, timeout: opts.timeout });
      // Drive the reading down the longest path: a resolvable base, a HEAD,
      // a count of zero, and therefore a `status` call too.
      const last = args[args.length - 1] ?? "";
      if (args.includes("rev-list")) return { status: 0, stdout: "0\n" };
      if (args.includes("status")) return { status: 0, stdout: "" };
      if (last.startsWith("--show-toplevel")) return { status: 0, stdout: "/x\n" };
      return { status: 0, stdout: `${"a".repeat(40)}\n` };
    };

    registrationCurrency(census(["/x/hooks/A.hook.ts", "/y/hooks/B.hook.ts"]), BASE, spawnGitRunner(recorder));

    expect(seen.length, "no invocation was recorded, so this asserts nothing").toBeGreaterThan(6);

    for (const [k, v] of GIT_ISOLATION_CONFIG) {
      const missing = seen.filter(c => {
        const at = c.args.indexOf("-c");
        return !c.args.some((a, i) => a === "-c" && c.args[i + 1] === `${k}=${v}` && at >= 0);
      });
      expect(
        missing.length,
        `${missing.length} of ${seen.length} invocations reached a directory we do not own ` +
          `without -c ${k}=${v}. git executes its own config; the checkout's .git/config is ` +
          `reachable only by command scope`,
      ).toBe(0);
    }

    for (const [k, v] of Object.entries(GIT_ISOLATION_ENV)) {
      const missing = seen.filter(c => c.env[k] !== v);
      expect(
        missing.length,
        `${missing.length} of ${seen.length} invocations ran without ${k}=${v}, so ~/.gitconfig ` +
          `was live. The -c flags do not cover whole config FILES`,
      ).toBe(0);
    }

    expect(
      seen.filter(c => !(c.timeout > 0)).length,
      "an invocation had no timeout, so a poisoned fsmonitor on a wedged directory hangs " +
        "SessionStart instead of reading UNMEASURED",
    ).toBe(0);
  });

  test("HC-19: a poisoned .git/config cannot make a hand-edited tree read `current`", () => {
    // The negative control, with real git. Not "the flags are in the argv" —
    // the exploit, performed, through this module's own decision.
    //
    // Measured 2026-10-23 before the fix: `core.excludesFile` set in the
    // TARGET's own `.git/config` hides the uncommitted hook from
    // `git status`, so the reading that exists to catch bytes matching no
    // commit certifies them as current. The same planting also runs
    // `core.fsmonitor` as a program — arbitrary execution at SessionStart,
    // out of the unsupervised directory this whole feature is about.
    const repo = pair("poisoned-config", 0, 0);
    const dir = join(repo, "hooks");
    writeFileSync(join(dir, "Edited.hook.ts"), "hand-edited\n");

    const unisolated: GitRunner = (d, args) => {
      const r = spawnSync("git", ["-C", d, ...args], { encoding: "utf-8" });
      return { status: r.status ?? 1, stdout: r.stdout ?? "" };
    };
    const isolated = spawnGitRunner(spawnSync);

    // Control first: with nothing planted, BOTH runners see the edit. So the
    // rows below separate on the poisoning and on nothing else.
    expect(directoryCurrency(dir, BASE, unisolated).state).toBe("unmeasured");
    expect(directoryCurrency(dir, BASE, isolated).state).toBe("unmeasured");

    const ignore = join(repo, "ignore-list");
    writeFileSync(ignore, "Edited.hook.ts\n");
    git(repo, ["config", "core.excludesFile", ignore]);

    expect(
      directoryCurrency(dir, BASE, unisolated).state,
      "the unisolated runner no longer reproduces the defect, so the row below proves nothing " +
        "about isolation — re-derive what git honours before trusting it",
    ).toBe("current");

    expect(
      directoryCurrency(dir, BASE, isolated).state,
      "a directory poisoned its own reading: the hand-edited hook was certified as matching a " +
        "merged commit, which is the exact failure #1216 exists to catch",
    ).toBe("unmeasured");
  });

  test("HC-17: the live reading on this machine, through the assembled entry point", () => {
    // Machine state, and the case that makes CI witness the subject rather
    // than skip it. On a runner `~/.claude/settings.json` does not exist and
    // the reading is UNMEASURED; the refusal is what is asserted there.
    const registry = JSON.parse(
      readFileSync(join(REPO_ROOT, ".claude", "rungate", "hooks.json"), "utf-8"),
    ) as { command?: string }[];
    // Read off the tree, the way the hook reads it. A hand-written short
    // list was MEASURED WRONG here: with two names it reached only the
    // directory `RUNGATE_HOOKS_DIR` resolves to, so the `unmeasured` branch
    // below was never taken and the case stayed green under a mutant that
    // reported every refusal as `current`.
    const owned = readdirSync(join(REPO_ROOT, "hooks"))
      .filter(n => n.endsWith(".hook.ts"))
      .map(n => n.replace(/\.hook\.ts$/, ""));

    // Through the settings helper (#2792): it runs the census and the currency
    // reading on the raw settings documents, inside the helper, and returns
    // the verdict with every command and detail withheld.
    const r = liveRegistrationCurrency({
      repoRoot: REPO_ROOT,
      base: BASE,
      ownedHooks: owned,
      registryCommands: registry.map(h => String(h?.command ?? h)),
      git: realGit,
    });

    expect(r.examined, "no registration of an owned hook was examined").toBeGreaterThan(0);

    if (r.reading === "UNMEASURED") {
      expect(
        r.unmeasuredReasons.length,
        "the reading is UNMEASURED and says nothing about why, which nobody can act on",
      ).toBeGreaterThan(0);
    }

    // Whatever the verdict, no row may claim currency without the evidence
    // for it. This is the property the whole issue is about.
    for (const d of r.directories) {
      if (d.state === "current") {
        expect(d.baseSha, `${d.dir} reads current with no base SHA behind it`).not.toBeNull();
        expect(d.headSha).not.toBeNull();
        expect(d.behind).toBe(0);
      } else {
        expect(d.detail.length, `${d.dir} is ${d.state} with no reason given`).toBeGreaterThan(20);
      }
    }
  });
});

/**
 * #3067 — SessionStart brings a clean main folder, and each hook tree, to
 * origin/main, and says what changed.
 *
 * Reverses #1216's "report, never repair" for exactly one shape, Jason's call
 * of 2026-11-29: HEAD on `main`, or parked on a snapshot of `origin/main`, with
 * no tracked edits and no locked file in the update's path. Everything else is
 * a report that touches nothing. Real git throughout: the fixture is an origin
 * that moved two commits — one touching `hooks/` — past a clone.
 */
describe("#3067: SessionStart fast-forwards a clean main folder", () => {
  // Each case builds an origin and two clones with real git — ~15 processes —
  // and measured past bun's 5 s default on a loaded machine (SY-7, 6.0 s).
  setDefaultTimeout(30_000);
  const noFlags: FileFlags = () => new Map();
  const deps = (flags: FileFlags = noFlags) => ({ git: realGit, write: realGit, flags });
  const HOOK_FILE = join("hooks", "X.hook.ts");

  /** origin moves 2 commits past `work`; the first touches hooks/. */
  function moved(name: string): { work: string; origin: string; oldHead: string } {
    const root = join(FIX, `sync-${name}`);
    const origin = join(root, "origin.git");
    const seed = join(root, "seed");
    const work = join(root, "work");
    mkdirSync(root, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, seed], { stdio: "ignore" });
    mkdirSync(join(seed, "hooks"), { recursive: true });
    writeFileSync(join(seed, HOOK_FILE), "v1\n");
    commit(seed, "a.txt");
    git(seed, ["push", "-q", "origin", "HEAD:main"]);
    execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" });
    writeFileSync(join(seed, HOOK_FILE), "v2\n");
    git(seed, ["add", "-A"]);
    git(seed, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "fix the X hook"]);
    commit(seed, "b.txt");
    git(seed, ["push", "-q", "origin", "HEAD:main"]);
    return { work, origin, oldHead: git(work, ["rev-parse", "HEAD"]) };
  }
  const head = (dir: string) => git(dir, ["rev-parse", "HEAD"]);
  const tip = (origin: string) => git(origin, ["rev-parse", "main"]);

  test("SY-1: a clean parked snapshot is fast-forwarded, and the hooks/ commit is named", () => {
    const { work, origin, oldHead } = moved("parked");
    git(work, ["checkout", "-q", "--detach", "HEAD"]);
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state, r.reason).toBe("updated");
    expect(head(work)).toBe(tip(origin));
    expect(r.from).toBe(oldHead);
    expect(r.commits).toBe(2);
    expect(r.hookCommits.map(c => c.replace(/^\S+ /, ""))).toEqual(["fix the X hook"]);
    const lines = syncReportLines([r]);
    expect(lines[0]).toContain(`updated ${oldHead.slice(0, 8)}..${tip(origin).slice(0, 8)} (2 commits)`);
    expect(lines.join("\n")).toContain("fix the X hook");
  });

  test("SY-2: HEAD on main, clean and behind, is fast-forwarded and stays on main", () => {
    const { work, origin } = moved("onmain");
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state, r.reason).toBe("updated");
    expect(head(work)).toBe(tip(origin));
    expect(git(work, ["symbolic-ref", "--short", "HEAD"])).toBe("main");
  });

  test("SY-3: a tracked edit is reported, named, and HEAD does not move", () => {
    const { work, oldHead } = moved("edited");
    writeFileSync(join(work, "a.txt"), "hand edit\n");
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state).toBe("held");
    expect(r.paths).toContain("a.txt");
    expect(head(work)).toBe(oldHead);
    expect(readFileSync(join(work, "a.txt"), "utf-8")).toBe("hand edit\n");
  });

  test("SY-4: a locked file in the update's path is reported, and nothing moves", () => {
    const { work, oldHead } = moved("locked");
    const asked: string[] = [];
    const flags: FileFlags = paths => {
      asked.push(...paths);
      return new Map(paths.filter(p => p.endsWith(HOOK_FILE)).map(p => [p, ["uchg"]]));
    };
    const r = syncFolderToOriginMain(work, deps(flags));
    expect(asked.some(p => p.endsWith(HOOK_FILE)), "the lock reader was never asked").toBe(true);
    expect(r.state).toBe("held");
    expect(r.paths.some(p => p.endsWith(HOOK_FILE))).toBe(true);
    expect(r.reason).toContain("uchg");
    expect(head(work)).toBe(oldHead);
  });

  test.skipIf(process.platform !== "darwin")("SY-4b: a REAL uchg lock is read, reported, and left locked", () => {
    const { work, oldHead } = moved("realock");
    const locked = join(work, HOOK_FILE);
    execFileSync("chflags", ["uchg", locked]);
    try {
      const r = syncFolderToOriginMain(work, deps(statFlagsReader(spawnSync)));
      expect(r.state).toBe("held");
      expect(r.reason, "held by git's refusal, not by the lock check").toContain("locked");
      expect(head(work)).toBe(oldHead);
      expect(execFileSync("stat", ["-f", "%Sf", locked], { encoding: "utf-8" }).trim()).toContain("uchg");
      // Nothing was attempted. Without the lock check git's own merge also
      // refuses the locked file, HEAD stays, and the files written before it
      // stay written: a half-updated tree that the assertions above miss.
      expect(git(work, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
    } finally {
      execFileSync("chflags", ["nouchg", locked]); // the test's own fixture, so the temp dir can be removed
    }
  });

  test("SY-5: a feature branch is left alone", () => {
    const { work, oldHead } = moved("branch");
    git(work, ["checkout", "-q", "-b", "rg/1-feature"]);
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state).toBe("skipped");
    expect(r.reason).toContain("rg/1-feature");
    expect(head(work)).toBe(oldHead);
  });

  test("SY-6: a mode-only change is not an edit — the folder is still fast-forwarded", () => {
    const { work, origin } = moved("modeonly");
    git(work, ["checkout", "-q", "--detach", "HEAD"]);
    chmodSync(join(work, "a.txt"), 0o755);
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state, r.reason).toBe("updated");
    expect(head(work)).toBe(tip(origin));
  });

  test("SY-7: main with local commits is reported, not merged", () => {
    const { work, oldHead } = moved("diverged");
    commit(work, "local.txt");
    const local = head(work);
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state).toBe("held");
    expect(head(work)).toBe(local);
    expect(local).not.toBe(oldHead);
  });

  test("SY-8: an already-current folder says so in one line", () => {
    const { work } = moved("current");
    git(work, ["pull", "-q", "--ff-only", "origin", "main"]);
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state).toBe("current");
    expect(syncReportLines([r])).toHaveLength(1);
  });

  test("SY-9: one sync per repository, however many registrations point into it", () => {
    const { work } = moved("roots");
    expect(syncRoots(work, [join(work, "hooks"), join(work, "hooks"), "/nonexistent/hooks"], realGit)).toEqual([
      realpathSync(work),
    ]);
  });

  /** An executable that writes `marker` when git runs it. */
  function markerScript(dir: string, name: string, marker: string): string {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    return path;
  }

  test("SY-11: a repo's own post-merge hook does not run — not even via its own core.hooksPath", () => {
    const { work, oldHead } = moved("posthook");
    git(work, ["checkout", "-q", "--detach", "HEAD"]);
    const marker = join(FIX, "sync-posthook-ran");
    const hooks = join(FIX, "sync-posthook-dir");
    markerScript(hooks, "post-merge", marker);
    markerScript(join(work, ".git", "hooks"), "post-merge", marker);
    git(work, ["config", "core.hooksPath", hooks]);
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state, r.reason).toBe("updated");
    expect(existsSync(marker), "the repo's post-merge hook ran during the sync").toBe(false);
    expect(syncReportLines([r])[0]).toContain("hooks not run");
    // The control: the same merge, unisolated, DOES run it — so the fixture is live.
    git(work, ["checkout", "-q", "--detach", oldHead]);
    git(work, ["merge", "--ff-only", "-q", "origin/main"]);
    expect(existsSync(marker), "the fixture's hook never fires, so the case above proves nothing").toBe(true);
  });

  test("SY-12: a repo-configured core.fsmonitor command does not run during the status read", () => {
    const { work } = moved("fsmonitor");
    git(work, ["checkout", "-q", "--detach", "HEAD"]);
    const marker = join(FIX, "sync-fsmonitor-ran");
    git(work, ["config", "core.fsmonitor", markerScript(join(FIX, "sync-fsmonitor-dir"), "monitor", marker)]);
    writeFileSync(join(work, "a.txt"), "hand edit\n"); // held at the status read, after it has run
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state).toBe("held");
    expect(existsSync(marker), "the repo's fsmonitor command ran during the sync").toBe(false);
    // The control: an unisolated status runs it.
    execFileSync("git", ["-C", work, "status", "--porcelain"], { encoding: "utf-8" });
    expect(existsSync(marker), "the fixture's fsmonitor never fires, so the case above proves nothing").toBe(true);
  });

  /** Like `moved`, with the seed's first commit and the update supplied. */
  function movedWith(name: string, initial: (seed: string) => void, update: (seed: string) => void) {
    const root = join(FIX, `syncw-${name}`);
    const origin = join(root, "origin.git");
    const seed = join(root, "seed");
    const work = join(root, "work");
    mkdirSync(root, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, seed], { stdio: "ignore" });
    const ci = (msg: string) => {
      git(seed, ["add", "-A"]);
      git(seed, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", msg]);
      git(seed, ["push", "-q", "origin", "HEAD:main"]);
    };
    initial(seed);
    ci("initial");
    execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" });
    update(seed);
    ci("update");
    return { work, origin, oldHead: git(work, ["rev-parse", "HEAD"]) };
  }
  const lockedBy = (suffix: string): FileFlags => paths =>
    new Map(paths.filter(p => p.endsWith(suffix)).map(p => [p, ["uchg"]]));

  test("SY-13: an ignored file at a path the update adds holds the sync, and the file survives", () => {
    const { work, oldHead } = moved("ignored");
    git(work, ["checkout", "-q", "--detach", "HEAD"]);
    writeFileSync(join(work, ".git", "info", "exclude"), "b.txt\n");
    writeFileSync(join(work, "b.txt"), "precious, and ignored\n");
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state, r.reason).toBe("held");
    expect(r.reason).toContain("untracked");
    expect(r.paths).toContain("b.txt");
    expect(head(work)).toBe(oldHead);
    expect(readFileSync(join(work, "b.txt"), "utf-8")).toBe("precious, and ignored\n");
  });

  test("SY-14: a locked file with a non-ASCII name is still seen (paths are read with -z)", () => {
    const { work, oldHead } = movedWith(
      "nonascii",
      seed => { mkdirSync(join(seed, "notes"), { recursive: true }); writeFileSync(join(seed, "notes", "é.txt"), "v1\n"); },
      seed => writeFileSync(join(seed, "notes", "é.txt"), "v2\n"),
    );
    const r = syncFolderToOriginMain(work, deps(lockedBy("notes/é.txt")));
    expect(r.state, r.reason).toBe("held");
    expect(head(work)).toBe(oldHead);
  });

  test("SY-15: renaming a locked file is seen — the source is listed too (--no-renames)", () => {
    const { work, oldHead } = movedWith(
      "rename",
      seed => writeFileSync(join(seed, "locked.txt"), "a body long enough to be detected as the same file\n"),
      seed => git(seed, ["mv", "locked.txt", "moved.txt"]),
    );
    const r = syncFolderToOriginMain(work, deps(lockedBy("/locked.txt")));
    expect(r.state, r.reason).toBe("held");
    expect(head(work)).toBe(oldHead);
  });

  test("SY-16: a merge cut off mid-checkout is FAILED, never a clean hold", () => {
    const { work } = moved("interrupted");
    git(work, ["checkout", "-q", "--detach", "HEAD"]);
    // The merge "dies" after writing one of the files the update adds.
    const dying: GitRunner = (dir, args) => {
      if (args.includes("merge")) {
        writeFileSync(join(dir, "b.txt"), "half written");
        return { status: 1, stdout: "" };
      }
      return realGit(dir, args);
    };
    const r = syncFolderToOriginMain(work, { git: realGit, write: dying, flags: noFlags });
    expect(r.state, r.reason).toBe("failed");
    expect(syncReportLines([r])[0]).toContain("FAILED");
    // The control: a merge that refuses and writes nothing is a hold.
    const { work: work2 } = moved("refused");
    git(work2, ["checkout", "-q", "--detach", "HEAD"]);
    const refusing: GitRunner = (dir, args) => (args.includes("merge") ? { status: 1, stdout: "" } : realGit(dir, args));
    expect(syncFolderToOriginMain(work2, { git: realGit, write: refusing, flags: noFlags }).state).toBe("held");
  });

  test("SY-17: main with local commits, and nothing new upstream, is NOT updated — not current", () => {
    const { work } = moved("ahead");
    git(work, ["pull", "-q", "--ff-only", "origin", "main"]);
    commit(work, "local-only.txt");
    const local = head(work);
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state, r.reason).toBe("held");
    expect(r.reason).toContain("local commits");
    expect(head(work)).toBe(local);
  });

  test("SY-18: the fetch names its refspec, so a remote whose configured refspec skips main still updates", () => {
    const { work, origin } = moved("refspec");
    git(work, ["config", "remote.origin.fetch", "+refs/heads/nothing:refs/remotes/origin/nothing"]);
    git(work, ["checkout", "-q", "--detach", "HEAD"]);
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state, r.reason).toBe("updated");
    expect(head(work)).toBe(tip(origin));
  });

  test("SY-19: a folder another session is syncing is skipped, and the lock is per repository", () => {
    const { work, oldHead } = moved("locked-run");
    git(work, ["checkout", "-q", "--detach", "HEAD"]);
    const r = syncFolderToOriginMain(work, { ...deps(), lock: () => null });
    expect(r.state).toBe("skipped");
    expect(r.reason).toContain("another session");
    expect(head(work)).toBe(oldHead);
    // The real lock: one holder at a time, released after use, a stale one taken over.
    const dir = mkdtempSync(join(tmpdir(), "sync-lock-"));
    const release = acquireSyncLock(work, dir);
    expect(release).not.toBeNull();
    expect(acquireSyncLock(work, dir)).toBeNull();
    expect(acquireSyncLock(`${work}-other`, dir)).not.toBeNull();
    release!();
    const again = acquireSyncLock(work, dir);
    expect(again).not.toBeNull();
    expect(acquireSyncLock(work, dir, Date.now() + SYNC_LOCK_STALE_MS + 1_000)).not.toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  test("SY-20: reads keep the 5 s budget; fetch and merge get the write budget", () => {
    const { work } = moved("budget");
    git(work, ["checkout", "-q", "--detach", "HEAD"]);
    const seen: { args: string[]; timeout: number }[] = [];
    const recorder: SpawnGit = (cmd, args, opts) => {
      seen.push({ args, timeout: opts.timeout });
      return spawnSync(cmd, args, opts) as ReturnType<SpawnGit>;
    };
    const r = syncFolderToOriginMain(work, {
      git: spawnGitRunner(recorder),
      write: spawnGitRunner(recorder, WRITE_TIMEOUT_MS),
      flags: noFlags,
    });
    expect(r.state, r.reason).toBe("updated");
    for (const s of seen) {
      const isWrite = s.args.includes("fetch") || s.args.includes("merge");
      expect(s.timeout, s.args.join(" ")).toBe(isWrite ? WRITE_TIMEOUT_MS : GIT_TIMEOUT_MS);
    }
    expect(seen.filter(s => s.timeout === WRITE_TIMEOUT_MS)).toHaveLength(2);
  });

  test("SY-22: a bisect in progress on a clean tree holds the sync — HEAD is not moved out from under it", () => {
    const { work, oldHead } = moved("bisect");
    git(work, ["checkout", "-q", "--detach", "HEAD"]);
    git(work, ["bisect", "start"]);
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state, r.reason).toBe("held");
    expect(r.reason).toContain("bisect in progress");
    expect(head(work)).toBe(oldHead);
  });

  test("SY-23: a rebase stopped on a clean tree, HEAD on an ancestor of origin/main, holds the sync", () => {
    const { work, oldHead } = moved("rebase");
    // `break` stops the rebase at once: HEAD detached on the old head, the
    // tree clean, `rebase-merge/` present — the shape a fast-forward would wreck.
    execFileSync("git", ["-C", work, "rebase", "-i", "HEAD"], {
      env: { ...process.env, GIT_SEQUENCE_EDITOR: "printf 'break\\n' >" },
      stdio: "ignore",
    });
    expect(git(work, ["status", "--porcelain"])).toBe("");
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state, r.reason).toBe("held");
    expect(r.reason).toContain("rebase in progress");
    expect(head(work)).toBe(oldHead);
  });

  test("SY-24: a filter the update itself introduces is read from the INCOMING tree, and holds", () => {
    const { work, oldHead } = movedWith(
      "newfilter",
      seed => writeFileSync(join(seed, "a.txt"), "a\n"),
      seed => {
        writeFileSync(join(seed, ".gitattributes"), "*.bin filter=x\n");
        writeFileSync(join(seed, "data.bin"), "pointer text\n");
      },
    );
    const r = syncFolderToOriginMain(work, deps());
    expect(r.state, r.reason).toBe("held");
    expect(r.paths).toContain("data.bin");
    expect(head(work)).toBe(oldHead);
  });

  test("SY-24b: on a git with no `check-attr --source`, an update that changes a .gitattributes holds", () => {
    const { work, oldHead } = movedWith(
      "oldgit",
      seed => writeFileSync(join(seed, "a.txt"), "a\n"),
      seed => {
        writeFileSync(join(seed, ".gitattributes"), "*.bin filter=x\n");
        writeFileSync(join(seed, "data.bin"), "pointer text\n");
      },
    );
    // git before 2.40 rejects the option as unknown, exit 129.
    const oldGit: GitRunner = (cwd, args) =>
      args.some(a => a.startsWith("--source")) ? { status: 129, stdout: "" } : realGit(cwd, args);
    const r = syncFolderToOriginMain(work, { git: oldGit, write: realGit, flags: noFlags });
    expect(r.state, r.reason).toBe("held");
    expect(r.paths).toEqual([".gitattributes"]);
    expect(head(work)).toBe(oldHead);
  });

  test("SY-25: an update that only adds a new directory is applied — a missing path is not a lock", () => {
    const { work, origin } = movedWith(
      "newdir",
      seed => writeFileSync(join(seed, "a.txt"), "a\n"),
      seed => { mkdirSync(join(seed, "tools", "new"), { recursive: true }); writeFileSync(join(seed, "tools", "new", "x.ts"), "x\n"); },
    );
    // A reader that, like `stat`, cannot read a path that is not there.
    const strict: FileFlags = paths => (paths.every(p => existsSync(p)) ? new Map(paths.map(p => [p, []])) : null);
    const r = syncFolderToOriginMain(work, deps(strict));
    expect(r.state, r.reason).toBe("updated");
    expect(head(work)).toBe(tip(origin));
  });

  // root reads through a mode-000 directory, so the case cannot be built there.
  test.skipIf(process.getuid?.() === 0)("SY-25c: a path that cannot be examined is asked about, never dropped as missing", () => {
    const { work } = movedWith(
      "eacces",
      seed => { mkdirSync(join(seed, "sub")); writeFileSync(join(seed, "sub", "x.txt"), "1\n"); },
      seed => writeFileSync(join(seed, "sub", "x.txt"), "2\n"),
    );
    const asked: string[] = [];
    chmodSync(join(work, "sub"), 0o000);
    try {
      const r = syncFolderToOriginMain(work, deps(paths => { asked.push(...paths); return null; }));
      expect(r.reason).toContain("file locks could not be read");
    } finally {
      chmodSync(join(work, "sub"), 0o755);
    }
    expect(asked).toContain(join(work, "sub", "x.txt"));
  });

  test.skipIf(process.platform !== "darwin")("SY-25b: the same, through the real macOS stat reader", () => {
    const { work, origin } = movedWith(
      "newdir-real",
      seed => writeFileSync(join(seed, "a.txt"), "a\n"),
      seed => { mkdirSync(join(seed, "brand", "new"), { recursive: true }); writeFileSync(join(seed, "brand", "new", "y.md"), "y\n"); },
    );
    const r = syncFolderToOriginMain(work, deps(statFlagsReader(spawnSync)));
    expect(r.state, r.reason).toBe("updated");
    expect(head(work)).toBe(tip(origin));
  });

  // #3079 round 4 took the pre-committed fallback: the sync is opt-in.
  test('SY-26: the sync is on only when RUNGATE_FOLDER_SYNC is exactly "true"', () => {
    expect(FOLDER_SYNC_ENV).toBe("RUNGATE_FOLDER_SYNC");
    expect(folderSyncEnabled({})).toBe(false);
    for (const v of ["", "TRUE", "True", "1", "yes", "on", "true ", " true", "false"]) {
      expect(folderSyncEnabled({ [FOLDER_SYNC_ENV]: v }), `value ${JSON.stringify(v)}`).toBe(false);
    }
    expect(folderSyncEnabled({ [FOLDER_SYNC_ENV]: "true" })).toBe(true);
  });

  /** The real hook, run as a session runs it, with no folder of this machine's reachable. */
  function runHook(cwd: string, sync: string | undefined): { code: number | null; out: string } {
    const home = mkdtempSync(join(tmpdir(), "hc-sync-home-"));
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR };
    if (sync !== undefined) env[FOLDER_SYNC_ENV] = sync;
    try {
      const r = spawnSync("bun", [join(REPO_ROOT, "hooks", "HookCurrency.hook.ts")], {
        cwd, encoding: "utf-8", env, timeout: 60_000,
      });
      return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  test("SY-27: the real hook fetches and merges nothing unless the switch is on, and syncs when it is", () => {
    for (const value of [undefined, "TRUE", "1"]) {
      const { work, oldHead } = moved(`optin-off-${value ?? "unset"}`);
      const tracking = git(work, ["rev-parse", "refs/remotes/origin/main"]);
      const r = runHook(work, value);
      const label = `RUNGATE_FOLDER_SYNC=${value ?? "(unset)"}`;
      // The hook ran past the sync block to the first reading.
      expect(r.code, label).toBe(0);
      expect(r.out, label).toMatch(/hook currency|installed hook|argument error/i);
      expect(r.out, label).not.toContain("Folder sync");
      expect(head(work), `${label}: merged`).toBe(oldHead);
      expect(git(work, ["rev-parse", "refs/remotes/origin/main"]), `${label}: fetched`).toBe(tracking);
    }
    const { work, origin, oldHead } = moved("optin-on");
    const r = runHook(work, "true");
    expect(r.out).toContain(`updated ${oldHead.slice(0, 8)}..${tip(origin).slice(0, 8)} (2 commits)`);
    expect(head(work)).toBe(tip(origin));
  }, 120_000);

  test("SY-21: the hook rebuilds the census AFTER the sync, so the readings see the updated tree", () => {
    const hook = readFileSync(join(REPO_ROOT, "hooks", "HookCurrency.hook.ts"), "utf-8");
    const sync = hook.indexOf("syncFolderToOriginMain(");
    const rebuilt = hook.indexOf("registrationInput()", sync);
    const reading = hook.indexOf("readRegistrationCurrency(", sync);
    expect(sync, "the hook no longer syncs").toBeGreaterThan(-1);
    expect(rebuilt, "the readings reuse the census taken before the sync").toBeGreaterThan(sync);
    expect(reading).toBeGreaterThan(rebuilt);
  });

  test("SY-10: the only writes are fetch and merge, each isolated and carrying the write overrides", () => {
    const { work } = moved("recorded");
    git(work, ["checkout", "-q", "--detach", "HEAD"]);
    const seen: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const recorder: SpawnGit = (cmd, args, opts) => {
      seen.push({ args, env: opts.env });
      return spawnSync(cmd, args, opts) as ReturnType<SpawnGit>;
    };
    const runner = spawnGitRunner(recorder);
    expect(syncFolderToOriginMain(work, { git: runner, write: runner, flags: noFlags }).state).toBe("updated");
    const QUERIES = ["rev-parse", "rev-list", "status", "symbolic-ref", "merge-base", "diff", "log", "check-attr", "ls-files"];
    const sub = (args: string[]) =>
      args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-c" && args[i - 1] !== "-C")!;
    const writes = seen.filter(s => !QUERIES.includes(sub(s.args)));
    expect(writes.map(s => sub(s.args)).sort()).toEqual(["fetch", "merge"]);
    // EVERY call, queries included, carries the isolation: `status` honours a
    // repo-configured fsmonitor exactly as `merge` honours its hooksPath.
    expect(seen.length).toBeGreaterThan(writes.length);
    for (const s of seen) {
      const argv = s.args.join(" ");
      for (const [k, v] of GIT_ISOLATION_CONFIG) expect(argv, `${sub(s.args)} lacks ${k}`).toContain(`-c ${k}=${v}`);
    }
    for (const w of writes) {
      const argv = w.args.join(" ");
      for (const [k, v] of SYNC_WRITE_CONFIG) expect(argv, `${sub(w.args)} lacks ${k}`).toContain(`-c ${k}=${v}`);
      for (const [k, v] of GIT_ISOLATION_CONFIG) expect(argv).toContain(`-c ${k}=${v}`);
      for (const [k, v] of Object.entries(GIT_ISOLATION_ENV)) expect(w.env[k]).toBe(v);
    }
  });
});
