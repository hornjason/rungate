/**
 * #2022: session worktrees are cut as siblings of the main checkout
 * (`~/Projects/rg-wt-*`), and `cleanupWorktrees` only ever read
 * `<repo>/.claude/worktrees/`, so none of them was examined. 36 accumulated
 * before they were removed by hand on 2026-11-12 (dated: the day of the count).
 *
 * Covers `scripts/worktree-sweep.ts`.
 *
 * What is proved here, each with a fixture that is executed rather than
 * described:
 *
 *   - Only the census's ABANDONED verdict is ever acted on. The sweep decides
 *     nothing of its own — `verdictFor` in `scripts/worktree-census.ts` stays
 *     the one decider — and a sweep that acted on every row would remove the
 *     worktree with an open pull request in the end-to-end case below.
 *   - Removal is `git worktree remove` with no `--force`, so git itself
 *     refuses a tree that turned dirty after the census read it. The dirty
 *     case is planted for real and the directory must survive.
 *   - Repositories are found from the launch directory whether or not it is
 *     inside one, because sessions here usually start in `~/Projects`, which
 *     is not, and the hook used to skip everything in that case.
 */

import { describe, test, expect, afterAll, setDefaultTimeout } from "bun:test";
import { execFileSync, spawn, spawnSync } from "child_process";
import {
  appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { couldNotRead, liveIn, took, type CensusResult, type PullRequest } from "../scripts/worktree-census";
import {
  MERGED_GRACE,
  heldNow,
  originSlug,
  removeWorktrees,
  reposToSweep,
  sweepRepo,
  sweepTargets,
} from "../scripts/worktree-sweep";

setDefaultTimeout(60_000);
const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "worktree-sweep.ts");
const HOOK = join(ROOT, "hooks", "StaleTTLCleanup.hook.ts");
const scratch: string[] = [];

afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-C", cwd, ...args], { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();

const commit = (cwd: string, msg: string) =>
  git(cwd, "commit", "-q", "-m", msg);

/** Comments stripped, so the bans below read what the code does, not what it explains. */
const codeOnly = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** A primary checkout with two sibling worktrees, all inside one scratch dir. */
function repoWithSiblings(tag: string) {
  const box = realpathSync(mkdtempSync(join(tmpdir(), `rg-2022-${tag}-`)));
  scratch.push(box);
  const repo = join(box, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  git(repo, "add", "-A");
  commit(repo, "base");
  const done = join(box, "wt-done");
  const live = join(box, "wt-live");
  git(repo, "worktree", "add", "-q", "-b", "feature/done", done);
  git(repo, "worktree", "add", "-q", "-b", "feature/live", live);
  return { box, repo, done, live, head: git(done, "rev-parse", "HEAD") };
}

const listed = (repo: string) =>
  git(repo, "worktree", "list", "--porcelain")
    .split("\n")
    .filter(l => l.startsWith("worktree "))
    .map(l => l.slice("worktree ".length));

function resultWith(rows: Array<{ path: string; verdict: "ABANDONED" | "IN_USE" | "UNMEASURED" }>): CensusResult {
  return {
    repo: "/r",
    takenAt: "t",
    olderThanMs: 0,
    warnings: [],
    counts: { total: rows.length, abandoned: 0, inUse: 0, unmeasured: 0, unmeasuredButSettled: 0 },
    unmeasuredByReading: {},
    rows: rows.map(r => ({
      path: r.path,
      branch: null,
      head: null,
      verdict: r.verdict,
      readings: {
        merge: couldNotRead("n/a"),
        clean: couldNotRead("n/a"),
        holders: couldNotRead("n/a"),
        age: couldNotRead("n/a"),
      },
      unmeasured: [],
      evidence: [],
    })),
  };
}

describe("#2022: the sweep acts on the census's ABANDONED verdict and nothing else", () => {
  test("#2022: only ABANDONED rows are targets", () => {
    const targets = sweepTargets(resultWith([
      { path: "/w/a", verdict: "ABANDONED" },
      { path: "/w/b", verdict: "IN_USE" },
      { path: "/w/c", verdict: "UNMEASURED" },
      { path: "/w/d", verdict: "ABANDONED" },
    ]));
    expect(targets.map(t => t.path)).toEqual(["/w/a", "/w/d"]);
  });

  test("#2022: negative control — a census of all ABANDONED rows targets all of them", () => {
    // Without this, a sweepTargets that returned [] would pass every case
    // above and remove nothing for its whole life, the way #68 did.
    expect(sweepTargets(resultWith([
      { path: "/w/a", verdict: "ABANDONED" },
      { path: "/w/b", verdict: "ABANDONED" },
    ])).map(t => t.path)).toEqual(["/w/a", "/w/b"]);
  });

  test("#2022: the verdict is read in one place, so the sweep cannot become a second decider", () => {
    const code = codeOnly(readFileSync(SCRIPT, "utf-8"));
    expect(code.match(/"ABANDONED"/g) ?? []).toHaveLength(1);
    expect(code).not.toContain("verdictFor(");
  });
});

describe("#4462: a worktree is held only by a process that has it open by its own path", () => {
  const WT = "/home/agent/Projects/rungate/.claude/worktrees/nuc-w999";
  const OTHER = "/home/agent/Projects/rungate/.claude/worktrees/nuc-w231";
  // The Bridge's listing, verbatim: +D walked to names under WT, but the file
  // is a hard link another worktree's process opened.
  const LISTING = [
    "p3399070", "cbun",
    `n${WT}/node_modules/@octokit/rest/dist-src/index.js`,
    `n${WT}/node_modules/acorn/dist/acorn.mjs`,
    `n${WT}/node_modules/unbash/dist/parser.js`,
    `n${WT}/node_modules/zod/index.js`,
  ].join("\n") + "\n";
  const stub = (own: string | Error, listing: string | Error = LISTING) => (args: string[]): string => {
    const r = args.includes("+D") ? listing : own;
    if (r instanceof Error) throw r;
    return r;
  };
  const names = (...n: string[]) => n.map(x => `n${x}`).join("\n") + "\n";
  const lsofExit = (status: number, stdout = "") => Object.assign(new Error("lsof"), { status, stdout });

  test("the Bridge's listing, whose pid's own names all sit under another worktree, reads not held", () => {
    const out = heldNow(WT, stub(names(OTHER, `${OTHER}/node_modules/zod/index.js`, "/dev/null")));
    expect(out.held).toBe(false);
  });

  test("a pid with a file open under this worktree reads held, and names itself", () => {
    const out = heldNow(WT, stub(names(OTHER, `${WT}/src/a.ts`)));
    expect(out.held).toBe(true);
    expect(out.why).toBe("held by bun[3399070]");
  });

  test("a pid whose cwd is the worktree reads held", () => {
    expect(heldNow(WT, stub(names(WT))).held).toBe(true);
  });

  test("a sibling path that only shares the prefix does not hold it", () => {
    expect(heldNow(WT, stub(names(`${WT}-2/x.ts`))).held).toBe(false);
  });

  test("a confirmation read that fails reads held, naming the pid", () => {
    const out = heldNow(WT, stub(lsofExit(1)));
    expect(out.held).toBe(true);
    expect(out.why).toBe("held by bun[3399070]");
    expect(heldNow(WT, stub(new Error("spawn failed"))).held).toBe(true);
  });

  test("a confirmation killed, timed out or truncated mid-listing reads held, whatever it printed", () => {
    const partial = names(OTHER, "/dev/null");
    for (const extra of [{ signal: "SIGTERM" }, { code: "ENOBUFS" }, { code: "ETIMEDOUT" }]) {
      const out = heldNow(WT, stub(Object.assign(new Error("x"), extra, { stdout: partial })));
      expect(out.held).toBe(true);
      expect(out.why).toBe("held by bun[3399070]");
    }
  });

  test("a name lsof printed as unreadable is not a name, so the pid stays held", () => {
    const out = heldNow(WT, stub(names(OTHER, "/proc/3399070/cwd (readlink: Permission denied)")));
    expect(out.held).toBe(true);
  });

  test("a listing that names no pid still reads held", () => {
    const out = heldNow(WT, stub(names(OTHER), `n${WT}/x\n`));
    expect(out).toEqual({ held: true, why: "a process holds a file under it" });
  });

  test("empty stdout with exit 1 reads not held, and a killed lsof reads held", () => {
    expect(heldNow(WT, stub("", lsofExit(1))).held).toBe(false);
    expect(heldNow(WT, stub("", "")).held).toBe(false);
    const killed = heldNow(WT, stub("", Object.assign(new Error("x"), { signal: "SIGTERM" })));
    expect(killed.held).toBe(true);
    expect(killed.why).toContain("SIGTERM");
    expect(heldNow(WT, stub("", lsofExit(2))).why).toContain("could not be run");
  });

  test("a listing carried on a non-zero exit is still confirmed pid by pid", () => {
    expect(heldNow(WT, stub(names(OTHER), lsofExit(1, LISTING))).held).toBe(false);
    expect(heldNow(WT, stub(names(WT), lsofExit(1, LISTING))).held).toBe(true);
  });

  test("the refusal at removal names the real holder, and the tree survives", () => {
    const { repo, done, head } = repoWithSiblings("held-by");
    const child = spawn("sleep", ["30"], { cwd: done, stdio: "ignore" });
    try {
      const out = removeWorktrees(repo, [{ path: done, head }]);
      expect(out.removed).toEqual([]);
      expect(out.refused[0].why).toBe(`held at removal: held by sleep[${child.pid}]`);
      expect(existsSync(done)).toBe(true);
    } finally {
      child.kill();
    }
  });
});

describe("#2022: removal leaves git's own refusal in place", () => {
  test("#2022: a clean worktree is removed from disk and from the registration", () => {
    const { repo, done, head } = repoWithSiblings("clean");
    const out = removeWorktrees(repo, [{ path: done, head }]);
    expect(out.removed).toEqual([done]);
    expect(out.refused).toEqual([]);
    expect(existsSync(done)).toBe(false);
    expect(listed(repo)).not.toContain(done);
  });

  test("#2022: a worktree that turned dirty after the reading is refused and survives", () => {
    const { repo, done, head } = repoWithSiblings("dirty");
    writeFileSync(join(done, "new-work.ts"), "export const unsaved = true;\n");
    const out = removeWorktrees(repo, [{ path: done, head }]);
    expect(out.removed).toEqual([]);
    expect(out.refused.map(r => r.path)).toEqual([done]);
    expect(existsSync(join(done, "new-work.ts"))).toBe(true);
    expect(listed(repo)).toContain(done);
  });

  test("#2022: a worktree that gained a COMMIT after the reading is refused and survives", () => {
    // Review round 1 on #2023: a clean commit leaves nothing for git to
    // refuse, so the head the census read is checked again before removal.
    const { repo, done, head } = repoWithSiblings("moved");
    writeFileSync(join(done, "later.ts"), "export const later = 1;\n");
    git(done, "add", "-A");
    commit(done, "work after the census");
    const out = removeWorktrees(repo, [{ path: done, head }]);
    expect(out.removed).toEqual([]);
    expect(out.refused.map(r => r.path)).toEqual([done]);
    expect(out.refused[0].why).toContain("HEAD moved");
    expect(existsSync(join(done, "later.ts"))).toBe(true);
  });

  test("#3420: an ignored file that appeared after the census is refused at removal, and survives", () => {
    const { repo, done, head } = repoWithSiblings("ignoredlate");
    appendFileSync(join(repo, ".git", "info", "exclude"), ".env.local\n");
    writeFileSync(join(done, ".env.local"), "SECRET=1\n");
    const out = removeWorktrees(repo, [{ path: done, head }]);
    expect(out.removed).toEqual([]);
    expect(out.refused[0].why).toContain("no longer clean");
    expect(existsSync(join(done, ".env.local"))).toBe(true);
  });

  test("#3420: status.showUntrackedFiles=no in the repo config does not hide untracked work", () => {
    const w = repoWithLandedWorktrees("showuntracked");
    git(w.repo, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(w.done, "notes.md"), "unsaved\n");
    age(w.done, 3 * HOUR);
    const { census: c, outcome } = sweepRepo(w.repo, {
      ...SWEEP_OPTS, nowMs: Date.now(), pulls: NO_PRS, grace: { ms: 2 * HOUR, liveDirs: [w.live] },
    });
    expect(c.rows.find(r => r.path === w.done)?.verdict).toBe("IN_USE");
    expect(outcome.removed).not.toContain(w.done);
    expect(existsSync(join(w.done, "notes.md"))).toBe(true);
  });

  test("#3420: a process holding a file under the worktree at removal time refuses it, and it survives", async () => {
    const { repo, done, head } = repoWithSiblings("heldnow");
    const file = join(done, "held.txt");
    writeFileSync(file, "x\n");
    git(done, "add", "-A");
    commit(done, "tracked file held open");
    const held = git(done, "rev-parse", "HEAD");
    const child = Bun.spawn(["/bin/sh", "-c", `exec 9<"${file}"; sleep 30`], { stdout: "ignore", stderr: "ignore" });
    try {
      execFileSync("/bin/sleep", ["1"]);
      const out = removeWorktrees(repo, [{ path: done, head: held }]);
      expect(out.removed).toEqual([]);
      expect(out.refused[0].why).toContain("held at removal");
      expect(existsSync(file)).toBe(true);
    } finally {
      child.kill();
    }
    void head;
  });

  test("#2022: a target with no recorded head is refused, never removed", () => {
    const { repo, done } = repoWithSiblings("nohead");
    const out = removeWorktrees(repo, [{ path: done, head: null }]);
    expect(out.removed).toEqual([]);
    expect(existsSync(done)).toBe(true);
  });

  test("#2022: every git call goes through the isolated seam", () => {
    // The census measured what an unisolated `git status` does in a repo whose
    // own config is poisoned; this file runs the one destructive call, so it
    // must not be the place isolation is quietly dropped.
    const code = codeOnly(readFileSync(SCRIPT, "utf-8"));
    expect(code.match(/execFileSync\(\s*"git"/g) ?? []).toHaveLength(1);
    expect(code).toContain("gitIsolatedArgs(args)");
    expect(code).toContain("env: gitIsolatedEnv()");
  });

  test("#2022: no --force, no prune, no recursive delete anywhere in the sweep", () => {
    const code = codeOnly(readFileSync(SCRIPT, "utf-8"));
    for (const banned of ['"--force"', '"-f"', '"prune"', "rmSync", "rmdirSync", "unlinkSync"]) {
      expect(code, `the sweep must not contain ${banned}`).not.toContain(banned);
    }
  });
});

describe("#2022: end to end — census, then removal, on a real repository", () => {
  test("#2022: the merged, clean, stale worktree goes; the one with an open PR stays", () => {
    const { repo, done, live, head } = repoWithSiblings("e2e");
    const pulls: PullRequest[] = [
      { number: 1, headRefName: "feature/done", headRefOid: head, state: "MERGED" },
      { number: 2, headRefName: "feature/live", headRefOid: head, state: "OPEN" },
    ];
    const r = sweepRepo(repo, {
      olderThanMs: 24 * 3600_000,
      nowMs: Date.now() + 48 * 3600_000,
      maxEntries: 20000,
      pulls: took(pulls),
      lsof: took(""),
    });
    expect(r.outcome.removed).toEqual([done]);
    expect(existsSync(done)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(repo)).toBe(true);
  });

  test("#2022: with the pull requests unread, every row is UNMEASURED and nothing is removed", () => {
    const { repo, done, live } = repoWithSiblings("nogh");
    const r = sweepRepo(repo, {
      olderThanMs: 24 * 3600_000,
      nowMs: Date.now() + 48 * 3600_000,
      maxEntries: 20000,
      pulls: couldNotRead<PullRequest[]>("gh unavailable"),
      lsof: took(""),
    });
    expect(r.outcome.removed).toEqual([]);
    expect(existsSync(done)).toBe(true);
    expect(existsSync(live)).toBe(true);
  });
});

describe("#2022: which repositories a launch directory sweeps", () => {
  test("#2022: inside a repository, it is that repository's main checkout", () => {
    const { repo, done } = repoWithSiblings("inside");
    expect(reposToSweep(done)).toEqual([repo]);
    expect(reposToSweep(repo)).toEqual([repo]);
  });

  test("#2022: inside a repository with no linked worktree, nothing is swept and no gh call is spent", () => {
    const box = realpathSync(mkdtempSync(join(tmpdir(), "rg-2022-single-")));
    scratch.push(box);
    git(box, "init", "-q", "-b", "main");
    writeFileSync(join(box, "c.ts"), "export const c = 1;\n");
    git(box, "add", "-A");
    commit(box, "base");
    expect(reposToSweep(box)).toEqual([]);
  });

  test("#2022: outside any repository, it is each primary checkout under it that has a linked worktree", () => {
    const { box, repo } = repoWithSiblings("outside");
    const lone = join(box, "lone");
    mkdirSync(lone);
    git(lone, "init", "-q", "-b", "main");
    writeFileSync(join(lone, "b.ts"), "export const b = 1;\n");
    git(lone, "add", "-A");
    commit(lone, "base");
    // `lone` has no linked worktree, so there is nothing to sweep and no
    // reason to spend a `gh` call on it; the sibling worktrees are not
    // primary checkouts and are reached through `repo`.
    expect(reposToSweep(box)).toEqual([repo]);
  });
});

describe("#2022: the pull requests are read for the repository being swept", () => {
  test("#2022: owner/name comes from either GitHub remote form", () => {
    expect(originSlug("git@github.com:hornjason/rungate.git")).toBe("hornjason/rungate");
    expect(originSlug("https://github.com/hornjason/rungate.git")).toBe("hornjason/rungate");
    expect(originSlug("https://github.com/hornjason/rungate")).toBe("hornjason/rungate");
  });

  test("#2022: a remote that is not GitHub gives no slug, so the merge reading is UNMEASURED", () => {
    expect(originSlug("https://gitlab.com/a/b.git")).toBeNull();
    expect(originSlug("")).toBeNull();
  });

  test("#3990: trailing slash, .git and odd shapes keep their old readings", () => {
    expect(originSlug("https://github.com/a/b.git/")).toBe("a/b");
    expect(originSlug("https://github.com/a/b/")).toBe("a/b");
    expect(originSlug("  git@github.com:a/b.git  ")).toBe("a/b");
    expect(originSlug("https://github.com/a/b/c")).toBeNull();
    expect(originSlug("https://github.com/a/")).toBeNull();
    expect(originSlug("https://github.com//b")).toBeNull();
    expect(originSlug("https://github.com/a b/c")).toBeNull();
    // a later `github.com` still gets its turn, as it did under the unanchored regex
    expect(originSlug("https://github.com/github.com/a/b")).toBe("a/b");
    expect(originSlug("github.com:github.com/a/b")).toBe("a/b");
  });

  test("#3990: a long adversarial URL returns in under 100 ms", () => {
    // The first shape took the old regex ~225 ms at 5000 repeats and grew with the square (3.9 s at 20000).
    const hostile = [
      "github.com:".repeat(20000) + " x",
      "github.com: ".repeat(20000) + "/b",
      "github.com:a ".repeat(20000) + "/b c",
    ];
    for (const url of hostile) {
      const t0 = performance.now();
      expect(originSlug(url)).toBeNull();
      expect(performance.now() - t0).toBeLessThan(100);
    }
  });
});

describe("#2022, amended by #3407: the unattended default is the census's own, and one short grace sits beside it", () => {
  test("#2022: the sweep's default age is 7d, the census's default, not something tighter", () => {
    const code = codeOnly(readFileSync(SCRIPT, "utf-8"));
    expect(code).toContain('parseDuration("7d")');
    // The only other literal duration is the grace, declared once as a constant.
    expect(code).not.toMatch(/parseDuration\("(?!7d)[0-9]+[mhd]"\)/);
  });

  test("#3407: the grace for merged work is 2h, Jason's 'yes' of 2026-12-02", () => {
    expect(MERGED_GRACE).toBe("2h");
  });
});

/* ------------------------------------------------------------------ *
 * #3407: finished work leaves after the grace, and only finished work
 * ------------------------------------------------------------------ */

const HOUR = 3600_000;

/** Set every mtime under `dir` (not .git) to `agoMs` ago, so the age reading sees an old tree. */
function age(dir: string, agoMs: number) {
  const t = new Date(Date.now() - agoMs);
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name === ".git") continue;
      const p = join(d, name);
      if (lstatSync(p).isDirectory()) walk(p);
      utimesSync(p, t, t);
    }
    utimesSync(d, t, t);
  };
  walk(dir);
}

/** A repo with a bare origin, `main` pushed, and a squash-merged feature branch checked out in a worktree. */
function repoWithLandedWorktrees(tag: string) {
  const box = realpathSync(mkdtempSync(join(tmpdir(), `rg-3407-${tag}-`)));
  scratch.push(box);
  const origin = join(box, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const repo = join(box, "repo");
  execFileSync("git", ["clone", "-q", origin, repo], { stdio: "pipe" });
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  git(repo, "add", "-A");
  commit(repo, "base");
  git(repo, "push", "-q", "-u", "origin", "main");
  const landed = (name: string) => {
    const dir = join(box, `wt-${name}`);
    git(repo, "worktree", "add", "-q", "-b", `feature/${name}`, dir, "main");
    writeFileSync(join(dir, `${name}.ts`), `export const ${name} = 1;\n`);
    git(dir, "add", "-A");
    commit(dir, name);
    return dir;
  };
  const dirs = { done: landed("done"), fresh: landed("fresh"), dirty: landed("dirty"), live: landed("live") };
  for (const n of ["done", "fresh", "dirty", "live"]) {
    git(repo, "merge", "-q", "--squash", `feature/${n}`);
    commit(repo, `squash ${n}`);
  }
  git(repo, "push", "-q", "origin", "main");
  writeFileSync(join(dirs.dirty, "scratch.ts"), "// uncommitted\n");
  age(dirs.done, 3 * HOUR);
  age(dirs.dirty, 3 * HOUR);
  age(dirs.live, 3 * HOUR);
  age(dirs.fresh, 1 * HOUR);
  return { box, repo, ...dirs };
}

const SWEEP_OPTS = { olderThanMs: 7 * 24 * HOUR, maxEntries: 20000, lsof: took("p1\ncbun\nn/nowhere\n") };
// The PR read succeeded and found nothing: every branch reads NO_PR, which only the content reading can finish.
const NO_PRS = took<PullRequest[]>([]);

describe("#3407: a merged or on-main worktree that is clean, unheld and 2h old is swept; nothing else is", () => {
  test("a branch with no PR whose content is on main, clean, 3h old: ABANDONED, then removed", () => {
    const w = repoWithLandedWorktrees("grace");
    const { census: c, outcome } = sweepRepo(w.repo, {
      ...SWEEP_OPTS, nowMs: Date.now(), pulls: NO_PRS, grace: { ms: 2 * HOUR, liveDirs: [w.live] },
    });
    const row = (p: string) => c.rows.find(r => r.path === p) as CensusResult["rows"][number];
    expect(row(w.done).verdict).toBe("ABANDONED");
    expect((row(w.done).readings.merge as { value: { state: string } }).value.state).toBe("ON_MAIN");
    expect(outcome.removed).toEqual([w.done]);
    expect(existsSync(w.done)).toBe(false);
  });

  test("a dirty one, a one inside the grace, and one a live agent is in are all kept", () => {
    const w = repoWithLandedWorktrees("kept");
    const { census: c } = sweepRepo(w.repo, {
      ...SWEEP_OPTS, nowMs: Date.now(), pulls: NO_PRS, grace: { ms: 2 * HOUR, liveDirs: [w.live] },
    });
    const verdict = (p: string) => c.rows.find(r => r.path === p)?.verdict;
    expect(verdict(w.dirty)).toBe("IN_USE");
    expect(verdict(w.fresh)).toBe("IN_USE");
    expect(verdict(w.live)).toBe("IN_USE");
    for (const d of [w.dirty, w.fresh, w.live]) expect(existsSync(d)).toBe(true);
  });

  test("a branch worktree that changed nothing is a fresh plan, not finished work: kept at 3h", () => {
    const w = repoWithLandedWorktrees("empty");
    const idle = join(w.box, "wt-idle");
    git(w.repo, "worktree", "add", "-q", "-b", "feature/idle", idle, "main");
    age(idle, 3 * HOUR);
    const { census: c } = sweepRepo(w.repo, {
      ...SWEEP_OPTS, nowMs: Date.now(), pulls: NO_PRS, grace: { ms: 2 * HOUR, liveDirs: [] },
    });
    expect(c.rows.find(r => r.path === idle)?.verdict).toBe("IN_USE");
    // ...while the same head with no branch has nothing to lose.
    const bare = join(w.box, "wt-bare");
    git(w.repo, "worktree", "add", "-q", "--detach", bare, "main");
    age(bare, 3 * HOUR);
    const again = sweepRepo(w.repo, {
      ...SWEEP_OPTS, nowMs: Date.now(), pulls: NO_PRS, grace: { ms: 2 * HOUR, liveDirs: [] },
    });
    expect(again.census.rows.find(r => r.path === bare)?.verdict).toBe("ABANDONED");
  });

  test("a worktree holding an ignored file (a .env.local) keeps the 7d age: git worktree remove would delete it", () => {
    const w = repoWithLandedWorktrees("ignored");
    appendFileSync(join(w.repo, ".git", "info", "exclude"), ".env.local\n");
    writeFileSync(join(w.done, ".env.local"), "SECRET=1\n");
    age(w.done, 3 * HOUR);
    const { census: c, outcome } = sweepRepo(w.repo, {
      ...SWEEP_OPTS, nowMs: Date.now(), pulls: NO_PRS, grace: { ms: 2 * HOUR, liveDirs: [w.live] },
    });
    expect(c.rows.find(r => r.path === w.done)?.verdict).toBe("IN_USE");
    expect(outcome.removed).not.toContain(w.done);
    expect(existsSync(join(w.done, ".env.local"))).toBe(true);
  });

  test("the 7d path refuses an ignored file too: no grace, 8 days on, still kept", () => {
    const w = repoWithLandedWorktrees("ignored7d");
    appendFileSync(join(w.repo, ".git", "info", "exclude"), ".env.local\n");
    writeFileSync(join(w.done, ".env.local"), "SECRET=1\n");
    const { census: c, outcome } = sweepRepo(w.repo, {
      ...SWEEP_OPTS, nowMs: Date.now() + 8 * 24 * HOUR, pulls: NO_PRS,
    });
    expect(c.rows.find(r => r.path === w.done)?.verdict).toBe("IN_USE");
    expect(outcome.removed).not.toContain(w.done);
    expect(existsSync(join(w.done, ".env.local"))).toBe(true);
    // ...and the sibling with nothing ignored goes at the same age.
    expect(c.rows.find(r => r.path === w.fresh)?.verdict).toBe("ABANDONED");
  });

  test("a node_modules symlink is regenerable, so it does not hold the grace", () => {
    const w = repoWithLandedWorktrees("nmlink");
    appendFileSync(join(w.repo, ".git", "info", "exclude"), "node_modules\n");
    symlinkSync(w.repo, join(w.done, "node_modules"));
    age(w.done, 3 * HOUR);
    const { census: c } = sweepRepo(w.repo, {
      ...SWEEP_OPTS, nowMs: Date.now(), pulls: NO_PRS, grace: { ms: 2 * HOUR, liveDirs: [w.live] },
    });
    expect(c.rows.find(r => r.path === w.done)?.verdict).toBe("ABANDONED");
  });

  test("a live session is found by its working directory, or by a name matching the worktree", () => {
    expect(liveIn("/w/rg-w103", ["/w/rg-w103/sub"])).toBe(true);
    expect(liveIn("/w/rg-w103", ["/w"])).toBe(false);
    expect(liveIn("/w/rg-w103", ["/w"], ["rg-w103"])).toBe(true);
    expect(liveIn("/w/rg-w103", ["/w"], ["rg-w104"])).toBe(false);
  });

  test("with no grace (claude agents unreadable) the 3h-old row keeps the 7d age and stays", () => {
    const w = repoWithLandedWorktrees("nograce");
    const { census: c, outcome } = sweepRepo(w.repo, { ...SWEEP_OPTS, nowMs: Date.now(), pulls: NO_PRS });
    expect(c.rows.find(r => r.path === w.done)?.verdict).toBe("IN_USE");
    expect(outcome.removed).toEqual([]);
    expect(existsSync(w.done)).toBe(true);
  });

  test("a merged PR merged 30 minutes ago is inside the grace, however old its files are", () => {
    const w = repoWithLandedWorktrees("mergedat");
    const head = git(w.done, "rev-parse", "HEAD");
    const pr = (mergedAt: string): Parameters<typeof took<PullRequest[]>>[0] => [
      { number: 9, headRefName: "feature/done", headRefOid: head, state: "MERGED", mergedAt },
    ];
    const now = Date.now();
    const soon = sweepRepo(w.repo, {
      ...SWEEP_OPTS, nowMs: now, pulls: took(pr(new Date(now - 0.5 * HOUR).toISOString())),
      grace: { ms: 2 * HOUR, liveDirs: [] },
    });
    expect(soon.census.rows.find(r => r.path === w.done)?.verdict).toBe("IN_USE");
    const later = sweepRepo(w.repo, {
      ...SWEEP_OPTS, nowMs: now, pulls: took(pr(new Date(now - 3 * HOUR).toISOString())),
      grace: { ms: 2 * HOUR, liveDirs: [] },
    });
    expect(later.census.rows.find(r => r.path === w.done)?.verdict).toBe("ABANDONED");
  });
});

describe("#3407: --path scopes the sweep to exactly one worktree, for any repository", () => {
  /** A PATH whose `claude agents --json` prints no live sessions, so the grace is on and nothing is slow. */
  function stubbedEnv() {
    const bin = mkdtempSync(join(tmpdir(), "rg-3407-bin-"));
    scratch.push(bin);
    writeFileSync(join(bin, "claude"), "#!/bin/sh\necho '[]'\n");
    chmodSync(join(bin, "claude"), 0o755);
    return { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  }
  const detached = (repo: string, box: string, name: string) => {
    const dir = join(box, `wt-${name}`);
    git(repo, "worktree", "add", "-q", "--detach", dir, "main");
    return dir;
  };
  const sweepPath = (cwd: string, path: string) =>
    spawnSync("bun", [SCRIPT, "--path", path, "--older-than", "0m"], { cwd, encoding: "utf-8", env: stubbedEnv() });

  test("a clean landed worktree is removed and a sibling one is left alone", () => {
    const w = repoWithLandedWorktrees("path-rm");
    const mine = detached(w.repo, w.box, "mine");
    const other = detached(w.repo, w.box, "other");
    const r = sweepPath(w.repo, mine);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("removed");
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(other), "the census was not scoped to --path").toBe(true);
  });

  test("a dirty worktree is kept, and the FIRST stderr line is 'kept: <reason>'", () => {
    const w = repoWithLandedWorktrees("path-keep");
    const mine = detached(w.repo, w.box, "mine");
    writeFileSync(join(mine, "uncommitted.ts"), "x\n");
    const r = sweepPath(w.repo, mine);
    expect(existsSync(mine)).toBe(true);
    expect(r.stderr.split("\n")[0]).toMatch(/^kept: .*uncommitted/);
  });

  test("a path that is not a registered worktree is kept with a reason", () => {
    const w = repoWithLandedWorktrees("path-unreg");
    const r = sweepPath(w.repo, w.box);
    expect(r.stderr.split("\n")[0]).toMatch(/^kept: /);
    expect(existsSync(w.box)).toBe(true);
  });

  test("a repository the sweep cannot read still prints 'kept:' first", () => {
    const w = repoWithLandedWorktrees("path-broken");
    const mine = detached(w.repo, w.box, "mine");
    writeFileSync(join(w.repo, ".git", "worktrees", "wt-mine", "gitdir"), "/nonexistent\n");
    const r = sweepPath(w.repo, mine);
    expect(existsSync(mine)).toBe(true);
    expect(r.stderr.split("\n")[0]).toMatch(/^kept: /);
  });

  test("a relative path is refused", () => {
    const r = spawnSync("bun", [SCRIPT, "--path", "rel/dir"], { encoding: "utf-8", env: stubbedEnv() });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("absolute");
  });
});

describe("#3407: a symlinked checkout is censused once", () => {
  test("reposToSweep lists one entry when two names reach the same repository", () => {
    const { box, repo } = repoWithSiblings("dedupe");
    symlinkSync(repo, join(box, "alias"));
    const found = reposToSweep(box);
    expect(found.filter(r => realpathSync(r) === realpathSync(repo))).toHaveLength(1);
  });
});

describe("#2022: the session-start hook starts the sweep", () => {
  test("#2022: StaleTTLCleanup spawns the sweep detached, outside the in-repo gate", () => {
    const hook = codeOnly(readFileSync(HOOK, "utf-8"));
    expect(hook).toContain("../scripts/worktree-sweep.ts");
    expect(hook).toContain("spawnSweep(");
    // Not behind `if (PROJECT_ROOT)`: a session launched in ~/Projects has no
    // project root, and that was the second reason nothing was ever swept.
    const at = hook.indexOf("spawnSweep(");
    const gate = hook.lastIndexOf("if (PROJECT_ROOT)", at);
    const gateEnd = gate === -1 ? -1 : hook.indexOf("} catch", gate);
    expect(gate === -1 || gateEnd < at, "spawnSweep must not sit inside the PROJECT_ROOT gate").toBe(true);
  });
});

describe("#3588: the sweep reads open plus recently closed pull requests, once per N minutes", () => {
  /** A repo with one linked worktree and a GitHub origin URL (nothing is ever fetched), and a `gh` that logs and answers empty pages. */
  function fixture(tag: string, ghBody = `case "$2" in *state=open*) echo '[0,null]';; *state=closed*) echo '[0,null]';; *) exit 1;; esac`) {
    const box = realpathSync(mkdtempSync(join(tmpdir(), `rg-3588-${tag}-`)));
    scratch.push(box);
    const repo = join(box, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    git(repo, "add", "-A");
    commit(repo, "base");
    git(repo, "remote", "add", "origin", "https://github.com/o/r.git");
    git(repo, "worktree", "add", "-q", "-b", "feature/x", join(box, "wt-x"));
    const bin = join(box, "bin");
    mkdirSync(bin);
    const calls = join(box, "gh-calls.txt");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${calls}"\n${ghBody}\n`);
    writeFileSync(join(bin, "claude"), "#!/bin/sh\necho '[]'\n");
    chmodSync(join(bin, "gh"), 0o755);
    chmodSync(join(bin, "claude"), 0o755);
    const cache = join(box, "cache");
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNGATE_SWEEP_CACHE_DIR: cache };
    const sweep = () => spawnSync("bun", [SCRIPT, "--under", repo, "--older-than", "7d"], { cwd: box, encoding: "utf-8", env });
    const asked = () => (existsSync(calls) ? readFileSync(calls, "utf-8").split("\n").filter(Boolean) : []);
    return { box, repo, cache, sweep, asked };
  }

  test("no request is state=all: the open list, then the closed list newest-updated first", () => {
    const f = fixture("shape");
    const r = f.sweep();
    expect(r.status).toBe(0);
    const urls = f.asked().map(l => l.split(" ")[1]);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.some(u => u.includes("state=all"))).toBe(false);
    expect(urls[0]).toContain("state=open");
    expect(urls.slice(1).every(u => u.includes("state=closed&sort=updated&direction=desc"))).toBe(true);
  });

  test("the log line says how many calls the read spent", () => {
    const f = fixture("log");
    const out = f.sweep().stdout;
    expect(out).toContain(`WORKTREE sweep [${f.repo}]`);
    expect(out).toMatch(/read 2 call\(s\)/);
  });

  test("the closed read reaches back to the oldest worktree's creation: that time is what is kept with the read", () => {
    const f = fixture("since");
    f.sweep();
    const body = JSON.parse(readFileSync(join(f.cache, readdirSync(f.cache)[0]), "utf-8"));
    expect(body.sinceMs).toBe(lstatSync(join(f.box, "wt-x", ".git")).birthtimeMs);
  });

  test("a second sweep inside N minutes asks for nothing", () => {
    const f = fixture("again");
    f.sweep();
    const first = f.asked().length;
    expect(first).toBe(2);
    f.sweep();
    expect(f.asked().length, "the second sweep called gh again").toBe(first);
  });

  test("a read older than N minutes is taken again", () => {
    const f = fixture("expired");
    f.sweep();
    const file = join(f.cache, readdirSync(f.cache)[0]);
    const body = JSON.parse(readFileSync(file, "utf-8"));
    body.readAtMs -= 11 * 60_000;
    writeFileSync(file, JSON.stringify(body));
    const before = f.asked().length;
    f.sweep();
    expect(f.asked().length).toBeGreaterThan(before);
  });

  test("a cached read that stops short of the oldest worktree is not reused", () => {
    const f = fixture("short");
    f.sweep();
    const file = join(f.cache, readdirSync(f.cache)[0]);
    const body = JSON.parse(readFileSync(file, "utf-8"));
    body.sinceMs = Date.now() + 60_000; // it only reached back to the future
    writeFileSync(file, JSON.stringify(body));
    const before = f.asked().length;
    f.sweep();
    expect(f.asked().length).toBeGreaterThan(before);
  });

  test("a read that failed is never cached: UNMEASURED today must not stay UNMEASURED for N minutes", () => {
    const f = fixture("failed", "echo 'HTTP 403: rate limit' >&2; exit 1");
    const first = f.sweep();
    expect(first.stdout).toContain("HTTP 403: rate limit");
    expect(existsSync(f.cache) ? readdirSync(f.cache) : []).toEqual([]);
    const before = f.asked().length;
    f.sweep();
    expect(f.asked().length).toBeGreaterThan(before);
  });
});

describe("#4100: --path reads only its own branch's pull requests", () => {
  /**
   * One repo, three linked worktrees: `feature/merged` (a merged PR), `feature/open`
   * (an open PR) and `feature/none` (no PR), and a `gh` that logs every call and answers
   * from one fixed pull request set whichever way it is asked: the open list, the closed
   * list, or one head branch with `state=all`.
   */
  function fixture(tag: string) {
    const box = realpathSync(mkdtempSync(join(tmpdir(), `rg-4100-${tag}-`)));
    scratch.push(box);
    const repo = join(box, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    git(repo, "add", "-A");
    commit(repo, "base");
    git(repo, "remote", "add", "origin", "https://github.com/o/r.git");
    const trees: Record<string, { dir: string; head: string }> = {};
    for (const name of ["merged", "open", "none"]) {
      const dir = join(box, `wt-${name}`);
      git(repo, "worktree", "add", "-q", "-b", `feature/${name}`, dir);
      trees[name] = { dir, head: git(dir, "rev-parse", "HEAD") };
    }
    const merged = `[1,"2026-01-01T00:00:00Z"]\n[7,"feature/merged","${trees.merged.head}","closed","2026-01-01T00:00:00Z"]`;
    const open = `[1,"2026-01-01T00:00:00Z"]\n[8,"feature/open","${trees.open.head}","open",null]`;
    const empty = `[0,null]`;
    const bin = join(box, "bin");
    mkdirSync(bin);
    const calls = join(box, "gh-calls.txt");
    for (const [name, body] of Object.entries({ merged, open, empty })) writeFileSync(join(box, `${name}.out`), `${body}\n`);
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
echo "$@" >> "${calls}"
case "$2" in
  *state=all*head=o%3Afeature%2Fmerged*) cat "${box}/merged.out";;
  *state=all*head=o%3Afeature%2Fopen*) cat "${box}/open.out";;
  *state=all*head=o%3Afeature%2Fnone*) cat "${box}/empty.out";;
  *state=all*) echo "an unscoped state=all read" >&2; exit 1;;
  *state=open*) cat "${box}/open.out";;
  *state=closed*) cat "${box}/merged.out";;
  *) exit 1;;
esac
`,
    );
    writeFileSync(join(bin, "claude"), "#!/bin/sh\necho '[]'\n");
    chmodSync(join(bin, "gh"), 0o755);
    chmodSync(join(bin, "claude"), 0o755);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNGATE_SWEEP_CACHE_DIR: join(box, "cache") };
    const asked = () => (existsSync(calls) ? readFileSync(calls, "utf-8").split("\n").filter(Boolean) : []);
    return { box, repo, trees, env, asked };
  }

  /**
   * The merge reading `pullsFor` gives each tree. A child process, not this one: Bun resolves
   * `gh` from the PATH it started with, so a PATH set here is not the one `gh` is found by.
   */
  function verdicts(f: ReturnType<typeof fixture>, scoped: boolean) {
    const script = join(f.box, `read-${scoped ? "scoped" : "whole"}.ts`);
    writeFileSync(
      script,
      `import { pullsFor, sweepRepo } from ${JSON.stringify(SCRIPT)};
import { took } from ${JSON.stringify(join(ROOT, "scripts", "worktree-census.ts"))};
const [repo, scoped, ...dirs] = process.argv.slice(2);
const out: Record<string, unknown> = {};
for (const dir of dirs) {
  const read = scoped === "1" ? pullsFor(repo, Date.now(), dir) : pullsFor(repo, Date.now() + 1);
  const { census } = sweepRepo(repo, { olderThanMs: 1e12, nowMs: Date.now(), maxEntries: 20000, pulls: read.pulls, lsof: took("") }, dir);
  out[dir] = { merge: census.rows[0].readings.merge, calls: read.calls };
}
console.log(JSON.stringify(out));
`,
    );
    const r = spawnSync(
      "bun",
      [script, f.repo, scoped ? "1" : "0", ...Object.values(f.trees).map(t => t.dir)],
      { cwd: f.box, encoding: "utf-8", env: f.env },
    );
    expect(r.status, r.stderr).toBe(0);
    const raw = JSON.parse(r.stdout.trim().split("\n").pop() as string) as Record<string, { merge: { value?: { state: string } }; calls: number }>;
    const byName: Record<string, { merge: unknown; state: string | undefined; calls: number }> = {};
    for (const [name, t] of Object.entries(f.trees)) {
      byName[name] = { merge: raw[t.dir].merge, state: raw[t.dir].merge.value?.state, calls: raw[t.dir].calls };
    }
    return byName;
  }

  test("a merged, an open and a branch with no PR each cost one pulls call, and read MERGED, OPEN, NO_PR", () => {
    const f = fixture("scoped");
    const v = verdicts(f, true);
    expect([v.merged.state, v.open.state, v.none.state]).toEqual(["MERGED", "OPEN", "NO_PR"]);
    expect(Object.values(v).map(x => x.calls)).toEqual([1, 1, 1]);
    const urls = f.asked().map(l => l.split(" ")[1]);
    expect(urls).toHaveLength(3);
    expect(urls.every(u => u.includes("state=all&head=o%3Afeature%2F"))).toBe(true);
  });

  test("the whole-repository read gives the same three readings", () => {
    const f = fixture("whole");
    const scoped = verdicts(f, true);
    const whole = verdicts(f, false);
    expect(whole.merged.merge).toEqual(scoped.merged.merge);
    expect(whole.open.merge).toEqual(scoped.open.merge);
    expect(whole.none.merge).toEqual(scoped.none.merge);
    expect([whole.merged.state, whole.open.state, whole.none.state]).toEqual(["MERGED", "OPEN", "NO_PR"]);
    const wholeCalls = [whole.merged.calls, whole.open.calls, whole.none.calls];
    expect(Math.max(...wholeCalls), "the whole read must not be the scoped one").toBeGreaterThan(1);
  });

  test("the command: --path on a merged branch spends one call, and without --path nothing changes", () => {
    const f = fixture("cli");
    const first = spawnSync("bun", [SCRIPT, "--path", f.trees.merged.dir, "--older-than", "0m"], { cwd: f.box, encoding: "utf-8", env: f.env });
    expect(first.status, first.stderr).toBe(0);
    const urls = f.asked().map(l => l.split(" ")[1]);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("head=o%3Afeature%2Fmerged");
    const r = spawnSync("bun", [SCRIPT, "--under", f.repo, "--older-than", "7d"], { cwd: f.box, encoding: "utf-8", env: f.env });
    expect(r.status).toBe(0);
    const after = f.asked().map(l => l.split(" ")[1]).slice(1);
    expect(after[0]).toContain("state=open");
    expect(after.some(u => u.includes("head="))).toBe(false);
  });
});
