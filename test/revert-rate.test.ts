/**
 * #1660, slice 2: the revert rate — reverts per merge over a window, with the
 * command that produced it printed beside it.
 *
 * Every case runs `lib/revert-rate.ts` against a real git repository built
 * under `mkdtemp`, never against hand-written commit lists: the detector's
 * subtle half is an ancestry question (did the reverted commit ever land?),
 * and only git can answer it.
 *
 * ## The shape this suite exists for
 *
 * `main` holds two squash merges whose bodies carry `This reverts commit
 * <sha>.` — f2c362f75 (#2253) and 0b028f1bc (#2142). Neither is a revert of
 * anything that landed: each PR branch reverted one of its OWN commits, and
 * the squash pasted the branch's commit messages into the body. The reverted
 * shas are not ancestors of `main`. A detector that counts the line reads two
 * reverts on a branch that has none; RR-4 builds that shape.
 *
 * And `main` has no subject starting with `Revert`, so the first real
 * reading is 0 of N. RR-1 is the case that a zero over N merges is a
 * MEASURED reading that prints N, and RR-5 that a window with no merges is
 * UNMEASURED rather than a rate of zero.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { CLI_COMMANDS } from "../lib/cli-commands";
import {
  ANCESTRY_UNREAD,
  BRANCH_FORMAT,
  GIT_LOG_FAILED,
  LOG_FORMAT,
  NOT_A_GIT_REPOSITORY,
  NO_MERGES_IN_WINDOW,
  SHALLOW_HISTORY,
  classifyRevert,
  readRevertRate,
  runGit,
  windowStart,
  READS_DISAGREE,
  NUMSTAT_FORMAT,
  REF_UNREAD,
  readOutcomeRecord,
  type GitRunner,
} from "../lib/revert-rate";
import { CLEAN_OUTCOMES_PER_STEP, SETTLE_DAYS, ceilingsFromEvidence, classifyChange } from "../lib/risk-tier";
import { EXIT_REFUSED } from "../scripts/revert-rate";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "revert-rate.ts");
const CASE_TIMEOUT = 60_000;

// ── Fixture repositories ─────────────────────────────────────────

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `rungate-revert-rate-${label}-`));
  scratch.push(dir);
  return dir;
}

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

/** Throws on failure: a half-built fixture makes every assertion measure the fixture. */
function git(cwd: string, args: string[], date?: string): string {
  const r = spawnSync(
    "git",
    ["-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", "-C", cwd, ...args],
    {
      encoding: "utf-8",
      env: date ? { ...GIT_ENV, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : GIT_ENV,
    },
  );
  if (r.status !== 0) {
    throw new Error(`fixture git ${args.join(" ")} exited ${r.status}: ${(r.stderr ?? "").trim() || "(no stderr)"}`);
  }
  return (r.stdout ?? "").trim();
}

let fileSeq = 0;
/** One commit that changes a file, at a fixed instant. Returns its sha. */
function commit(dir: string, message: string, date: string): string {
  writeFileSync(join(dir, `f${fileSeq++}.txt`), `${fileSeq}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message], date);
  return git(dir, ["rev-parse", "HEAD"]);
}

function repo(label: string): string {
  const dir = scratchDir(label);
  git(dir, ["init", "-q", "-b", "main"]);
  return dir;
}

/** Day N of January 2026, noon UTC — fixed instants, so the window cases have edges to be right about. */
const jan = (day: number): string => `2026-01-${String(day).padStart(2, "0")}T12:00:00Z`;
const WHOLE = { ref: "main", since: "2025-12-01T00:00:00Z" };

// ── The reading ─────────────────────────────────────────────────

describe("#1660 revert rate: the population is printed with the rate", () => {
  test("RR-1: zero reverts over N merges is a MEASURED reading that says N", () => {
    const dir = repo("zero");
    commit(dir, "The first change (#1)", jan(2));
    commit(dir, "The second change (#2)", jan(3));
    commit(dir, "fix(#3): the third change (#4)", jan(4));

    const r = readRevertRate(dir, WHOLE);
    expect(r.unmeasuredReasons).toEqual([]);
    expect(r.reading).toBe("MEASURED");
    expect(r.merges).toBe(3);
    expect(r.reverts).toEqual([]);
    expect(r.rate).toBe(0);
    // The command beside the rate is the one that ran — re-running it by hand
    // reproduces the population.
    expect(r.commands[0]).toBe(
      `git -C ${dir} log --first-parent --since=${WHOLE.since} --format=${LOG_FORMAT} main --`,
    );
  }, CASE_TIMEOUT);

  test("RR-2: a merged PR titled Revert \"…\" is a revert", () => {
    const dir = repo("subject");
    commit(dir, "The change (#1)", jan(2));
    // The subject GitHub's Revert button produces, after a squash merge.
    const rev = commit(dir, 'Revert "The change (#1)" (#2)', jan(3));
    commit(dir, "Another change (#3)", jan(4));

    const r = readRevertRate(dir, WHOLE);
    expect(r.reading).toBe("MEASURED");
    expect(r.merges).toBe(3);
    expect(r.reverts.map(x => [x.sha, x.via])).toEqual([[rev, "subject"]]);
    expect(r.rate).toBeCloseTo(1 / 3, 10);
  }, CASE_TIMEOUT);

  test("RR-3: a commit made by `git revert` is a revert, and so is one whose subject was rewritten", () => {
    const dir = repo("git-revert");
    const landed = commit(dir, "The change (#1)", jan(2));
    git(dir, ["revert", "--no-edit", landed], jan(3));
    const byGit = git(dir, ["rev-parse", "HEAD"]);
    const other = commit(dir, "Second change (#2)", jan(4));
    // A person kept git's line and wrote their own subject.
    const rewritten = commit(dir, `Back out the second change\n\nThis reverts commit ${other}.`, jan(5));

    const r = readRevertRate(dir, WHOLE);
    expect(r.reading).toBe("MEASURED");
    expect(r.merges).toBe(4);
    expect(r.reverts.map(x => [x.sha, x.via, x.reverts])).toEqual([
      [rewritten, "trailer", [other]],
      [byGit, "subject", [landed]],
    ]);
  }, CASE_TIMEOUT);

  test("RR-4: a squash body naming a commit that never landed is not a revert, and is listed apart", () => {
    const dir = repo("not-landed");
    commit(dir, "Base (#1)", jan(2));
    // The PR branch reverts its own WIP commit, then squash-merges.
    git(dir, ["checkout", "-q", "-b", "pr-branch"]);
    const wip = commit(dir, "wip: a tick that was premature", jan(3));
    git(dir, ["checkout", "-q", "main"]);
    const squash = commit(
      dir,
      "B3 writes the evidence file against its one contract (#2)\n\n" +
        "* B3 writes the evidence file\n\n" +
        '* Revert "wip: a tick that was premature"\n\n' +
        `This reverts commit ${wip}.\n`,
      jan(4),
    );

    const r = readRevertRate(dir, WHOLE);
    expect(r.reading).toBe("MEASURED");
    expect(r.merges).toBe(2);
    expect(r.reverts).toEqual([]);
    expect(r.notCounted.map(x => [x.sha, x.names])).toEqual([[squash, [wip]]]);
    // Ancestry was read, and the command that read it is printed too.
    expect(r.commands[1]).toBe(`git -C ${dir} rev-list main --`);
  }, CASE_TIMEOUT);

  test("RR-5: a window with no merges is UNMEASURED, not a rate of zero", () => {
    const dir = repo("empty-window");
    commit(dir, "Old change (#1)", jan(2));

    const r = readRevertRate(dir, { ref: "main", since: "2026-03-01T00:00:00Z" });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain(NO_MERGES_IN_WINDOW);
    expect(r.merges).toBe(0);
    expect(r.rate).toBeNull();
  }, CASE_TIMEOUT);

  test("RR-6: a shallow clone is UNMEASURED, and no log is read", () => {
    const src = repo("shallow-src");
    commit(src, "One (#1)", jan(2));
    commit(src, "Two (#2)", jan(3));
    const dir = scratchDir("shallow");
    git(dir, ["clone", "-q", "--depth", "1", "--branch", "main", `file://${src}`, "."]);

    const r = readRevertRate(dir, WHOLE);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain(SHALLOW_HISTORY);
    expect(r.merges).toBeNull();
    expect(r.rate).toBeNull();
  }, CASE_TIMEOUT);

  test("RR-7: a directory that is not a repository is UNMEASURED", () => {
    const r = readRevertRate(scratchDir("no-repo"), WHOLE);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain(NOT_A_GIT_REPOSITORY);
    expect(r.merges).toBeNull();
    expect(r.rate).toBeNull();
  }, CASE_TIMEOUT);

  test("RR-8: a ref git cannot read is UNMEASURED, naming git's own reason", () => {
    const dir = repo("bad-ref");
    commit(dir, "One (#1)", jan(2));

    const r = readRevertRate(dir, { ref: "no-such-branch", since: WHOLE.since });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain(GIT_LOG_FAILED);
    expect(r.unmeasuredReasons.join(" ")).toContain("no-such-branch");
    expect(r.merges).toBeNull();
  }, CASE_TIMEOUT);

  test("RR-9: only merges inside the window are counted, at both edges", () => {
    const dir = repo("window");
    commit(dir, 'Revert "before the window" (#1)', jan(10));
    const inside = commit(dir, 'Revert "inside the window" (#2)', jan(20));
    commit(dir, "Also inside (#3)", jan(21));
    commit(dir, 'Revert "after the window" (#4)', jan(30));

    const r = readRevertRate(dir, { ref: "main", since: "2026-01-15T00:00:00Z", until: "2026-01-25T00:00:00Z" });
    expect(r.reading).toBe("MEASURED");
    expect(r.merges).toBe(2);
    expect(r.reverts.map(x => x.sha)).toEqual([inside]);
    expect(r.commands[0]).toContain("--since=2026-01-15T00:00:00Z --until=2026-01-25T00:00:00Z");
  }, CASE_TIMEOUT);

  test("RR-20: a log that read but an ancestry that did not is UNMEASURED; merges with a line are listed as undecided", () => {
    const dir = repo("ancestry-unread");
    commit(dir, 'Revert "x" (#1)', jan(2));
    const trailerOnly = commit(dir, `Back out y\n\nThis reverts commit ${"b".repeat(40)}.`, jan(3));
    // Review round 2 on #3123: a Revert title WITH a line used to vanish from
    // both lists when the ancestry that decides the line could not be read.
    const titled = commit(dir, `Revert "z" (#3)\n\nThis reverts commit ${"d".repeat(40)}.`, jan(4));

    // The real runner for every call but the one that decides "landed".
    const r = readRevertRate(dir, WHOLE, {
      git: (root, args) => (args[0] === "rev-list" ? { status: 128, out: "", err: "fatal: simulated" } : runGit(root, args)),
    });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain(ANCESTRY_UNREAD);
    expect(r.unmeasuredReasons.join(" ")).toContain("simulated");
    expect(r.merges).toBe(3);
    expect(r.reverts.map(x => x.via)).toEqual(["subject"]);
    expect(r.undecided.map(x => x.sha)).toEqual([titled, trailerOnly]);
    expect(r.notCounted).toEqual([]);
    expect(r.rate).toBeNull();
  }, CASE_TIMEOUT);

  test("RR-24: a revert PR merged with a merge commit is read by its title, the body's first line", () => {
    // Review round 1 on #3123: GitHub's merge commit subject is
    // "Merge pull request #N from owner/branch" and the PR title is the body's
    // first line, so the title rule never saw a merge-commit revert.
    const dir = repo("merge-commit-revert");
    const landed = commit(dir, "Add cache (#6)", jan(2));
    git(dir, ["checkout", "-q", "-b", "revert-cache"]);
    git(dir, ["revert", "--no-edit", landed], jan(3));
    git(dir, ["checkout", "-q", "main"]);
    git(dir, ["merge", "-q", "--no-ff", "-m", "Merge pull request #7 from org/revert-cache", "-m", 'Revert "Add cache (#6)"', "revert-cache"], jan(4));
    const merge = git(dir, ["rev-parse", "HEAD"]);

    const r = readRevertRate(dir, WHOLE);
    expect(r.reading).toBe("MEASURED");
    expect(r.merges).toBe(2);
    expect(r.reverts.map(x => [x.sha, x.via])).toEqual([[merge, "subject"]]);
  }, CASE_TIMEOUT);

  test("RR-25: a revert landed by a plain `git merge` is read from the branch the merge brought in", () => {
    // Review round 2 on #3123: "Merge branch 'revert-foo'" with an empty body
    // read as not a revert, silently, because the branch was never read.
    const dir = repo("local-merge-revert");
    const foo = commit(dir, "Foo (#3)", jan(2));
    git(dir, ["checkout", "-q", "-b", "revert-foo"]);
    git(dir, ["revert", "--no-edit", foo], jan(3));
    const reverting = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["checkout", "-q", "main"]);
    git(dir, ["merge", "-q", "--no-ff", "-m", "Merge branch 'revert-foo'", "revert-foo"], jan(4));
    const merge = git(dir, ["rev-parse", "HEAD"]);

    const r = readRevertRate(dir, WHOLE);
    expect(r.reading).toBe("MEASURED");
    expect(r.merges).toBe(2);
    expect(r.reverts.map(x => [x.sha, x.via, x.reverts])).toEqual([[merge, "trailer", [foo]]]);
    // `^` is quoted: zsh's extended glob reads a bare one as negation.
    expect(r.commands[1]).toBe(`git -C ${dir} log --format=${BRANCH_FORMAT} '^${foo}' ${reverting} --`);
  }, CASE_TIMEOUT);

  test("RR-10: a merge commit is one merge, and its branch reverting its own commit is not a revert", () => {
    const dir = repo("first-parent");
    commit(dir, "Base (#1)", jan(2));
    git(dir, ["checkout", "-q", "-b", "feature"]);
    const wip = commit(dir, "wip", jan(3));
    git(dir, ["revert", "--no-edit", wip], jan(4));
    commit(dir, "the real change", jan(5));
    git(dir, ["checkout", "-q", "main"]);
    git(dir, ["merge", "-q", "--no-ff", "-m", "Merge pull request #2 from fixture/feature", "feature"], jan(6));
    const merge = git(dir, ["rev-parse", "HEAD"]);

    const r = readRevertRate(dir, WHOLE);
    expect(r.reading).toBe("MEASURED");
    expect(r.merges).toBe(2);
    expect(r.reverts).toEqual([]);
    // The branch IS read (round 2), and its revert names a commit this merge
    // itself brought in — it never landed before the merge, so it is listed.
    expect(r.notCounted.map(x => [x.sha, x.names])).toEqual([[merge, [wip]]]);
  }, CASE_TIMEOUT);
});

// ── The detector, and the escape it leaves ──────────────────────

describe("#1660 revert rate: the one detector", () => {
  const LANDED = "a".repeat(40);
  const landed = (sha: string) => sha === LANDED;

  test("RR-11: a conventional `revert:` subject with no trailer is NOT counted — the escape is named", () => {
    // The research comment on #1660 scopes the detector to a `Revert "…"`
    // title and git's own line. A hand-titled `revert:` PR that drops git's
    // line undercounts, which is the dangerous direction for a guardrail —
    // so it is asserted, not described.
    expect(classifyRevert("revert: back out the board change (#7)", "", landed)).toEqual({ kind: "not-a-revert" });
  });

  test("RR-12: `Reapply \"…\"` (git's revert of a revert) is counted by its line, not its subject", () => {
    expect(classifyRevert('Reapply "the change"', `This reverts commit ${LANDED}.`, landed)).toEqual({
      kind: "revert",
      via: "trailer",
      reverts: [LANDED],
    });
  });

  test("RR-23: a Revert-titled merge whose every revert line names a commit that never landed is listed, not counted", () => {
    // Review round 1 on #3123: the title rule used to win over the lines, so a
    // squashed branch that reverted its own WIP under a `Revert "…"` title
    // counted as a revert of nothing.
    const NEVER = "c".repeat(40);
    expect(classifyRevert('Revert "wip: tick" (#3)', `* Revert "wip: tick"\n\nThis reverts commit ${NEVER}.`, landed)).toEqual({
      kind: "trailer-not-landed",
      names: [NEVER],
    });
    // The control: the same title with a line that DID land is still a revert by its title.
    expect(classifyRevert('Revert "the change" (#3)', `This reverts commit ${LANDED}.`, landed)).toEqual({
      kind: "revert",
      via: "subject",
      reverts: [LANDED],
    });
  });

  test("RR-13: a subject that mentions a revert mid-sentence is not one", () => {
    // The phrase is there, mid-subject; only a subject that OPENS with it is one.
    expect(classifyRevert('Explain when to Revert "risky" changes (#9)', "", landed)).toEqual({ kind: "not-a-revert" });
  });
});

// ── The window ──────────────────────────────────────────────────

describe("#1660 revert rate: the window start", () => {
  // Review round 1 on #3123: both shapes used to pass the shape check and
  // reach Date, which reads a zoneless time in the process zone and rolls an
  // impossible day into the next month.
  test("RR-21: a date-time with no zone is refused; one with a zone or offset is kept", () => {
    expect(windowStart("2026-10-31T00:00:00")).toBeNull();
    expect(windowStart("2026-10-31T00:00")).toBeNull();
    expect(windowStart("2026-10-31T00:00:00+02:00")).toBe("2026-10-30T22:00:00Z");
    expect(windowStart("2026-10-31T09:30Z")).toBe("2026-10-31T09:30:00Z");
  });

  test("RR-22: a day or hour the calendar does not have is refused, not rolled over", () => {
    expect(windowStart("2026-02-30")).toBeNull();
    expect(windowStart("2026-04-31T00:00:00Z")).toBeNull();
    expect(windowStart("2026-10-31T24:00Z")).toBeNull();
    expect(windowStart("2028-02-29")).toBe("2028-02-29T00:00:00Z");
  });

  test("RR-14: a date is midnight UTC, an instant is kept, and anything else is refused", () => {
    expect(windowStart("2026-10-31")).toBe("2026-10-31T00:00:00Z");
    expect(windowStart("2026-10-31T14:03:12.345Z")).toBe("2026-10-31T14:03:12Z");
    expect(windowStart("30 days ago")).toBeNull();
    expect(windowStart("2026-13-45")).toBeNull();
    expect(windowStart("yesterday")).toBeNull();
    // A spelling Date can parse in the local zone is refused too: the instant
    // it names would depend on the zone it was typed in.
    expect(windowStart("Oct 31 2026")).toBeNull();
  });
});

// ── The command ─────────────────────────────────────────────────

describe("#1660 revert rate: the command", () => {
  function run(args: string[], cwd: string) {
    return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf-8", cwd, env: GIT_ENV, timeout: CASE_TIMEOUT });
  }

  test("RR-15: it is registered, and its script ships", () => {
    expect(CLI_COMMANDS["revert-rate"]?.script).toBe("scripts/revert-rate.ts");
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
    expect(pkg.files).toContain("scripts/revert-rate.ts");
  });

  test("RR-16: the text reading prints the count, the population and the command on adjacent lines", () => {
    const dir = repo("cli-text");
    commit(dir, "One (#1)", jan(2));
    commit(dir, "Two (#2)", jan(3));

    const r = run(["--since", "2025-12-01", "--ref", "main"], dir);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split("\n");
    expect(lines[0]).toBe("revert-rate: MEASURED — 0 revert(s) over 2 merge(s) on main since 2025-12-01T00:00:00Z: rate 0/2 = 0");
    // The child's cwd is the resolved path (macOS tmpdir is a symlink into /private).
    expect(lines[1]).toBe(`command: git -C ${realpathSync(dir)} log --first-parent --since=2025-12-01T00:00:00Z --format=${LOG_FORMAT} main --`);
  }, CASE_TIMEOUT);

  test("RR-17: an UNMEASURED reading exits 0 and prints no rate", () => {
    const dir = scratchDir("cli-unmeasured");
    const r = run(["--since", "2025-12-01"], dir);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("revert-rate: UNMEASURED");
    expect(r.stdout).toContain(NOT_A_GIT_REPOSITORY);
    expect(r.stdout).not.toContain("rate ");
  }, CASE_TIMEOUT);

  test("RR-18: --json prints the reading itself", () => {
    const dir = repo("cli-json");
    commit(dir, 'Revert "x" (#1)', jan(2));
    const r = run(["--since", "2025-12-01", "--json"], dir);
    expect(r.status, r.stderr).toBe(0);
    const reading = JSON.parse(r.stdout);
    expect(reading.reading).toBe("MEASURED");
    expect(reading.merges).toBe(1);
    expect(reading.reverts).toHaveLength(1);
    expect(reading.rate).toBe(1);
  }, CASE_TIMEOUT);

  test.each([
    [["--since", "last week"], "--since"],
    [["--until", "2026-99-01"], "--until"],
    [["--ref"], "--ref"],
    [["--ref", "--json"], "--ref"],
    [["--ref", "-x"], "--ref"],
    [["--bogus"], "--bogus"],
  ])("RR-19: %j is refused with exit EXIT_REFUSED, naming %s, and reads nothing", (args, named) => {
    const dir = scratchDir("cli-refused");
    const r = run(args as string[], dir);
    expect(EXIT_REFUSED).not.toBe(0);
    expect(r.status).toBe(EXIT_REFUSED);
    expect(r.stderr).toContain(named as string);
    expect(r.stdout).toBe("");
  }, CASE_TIMEOUT);
});


// ── #3105: the outcome record tier ceilings loosen against ───────

/** One commit writing `files` (each `lines` lines long) at a fixed instant. Returns its sha. */
function commitFiles(dir: string, message: string, date: string, files: readonly string[], lines = 1): string {
  for (const f of files) writeFileSync(join(dir, f), `${"x\n".repeat(lines)}${fileSeq++}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message], date);
  return git(dir, ["rev-parse", "HEAD"]);
}

describe("#3105 outcome record: what each merge changed, and what reverted it", () => {
  test("OR-1: each merge's files, lines and reverts, oldest first, with the commands that read them", () => {
    const dir = repo("outcomes");
    const one = commitFiles(dir, "One file (#1)", jan(2), ["a.txt"], 2);
    const two = commitFiles(dir, "Two files (#2)", jan(3), ["b.txt", "c.txt"], 4);
    git(dir, ["revert", "--no-edit", one], jan(4));
    const rev = git(dir, ["rev-parse", "HEAD"]);
    const tip = rev;

    const r = readOutcomeRecord(dir, WHOLE, { now: () => new Date("2026-02-01T00:00:00Z") });
    expect(r.unmeasuredReasons).toEqual([]);
    expect(r.reading).toBe("MEASURED");
    expect(r.outcomes.map(({ date, ...o }) => ({ ...o, at: Date.parse(date) }))).toEqual([
      { sha: one, changedFiles: ["a.txt"], linesChanged: 3, reverts: null, at: Date.parse(jan(2)) },
      { sha: two, changedFiles: ["b.txt", "c.txt"], linesChanged: 10, reverts: null, at: Date.parse(jan(3)) },
      { sha: rev, changedFiles: ["a.txt"], linesChanged: 3, reverts: [one], at: Date.parse(jan(4)) },
    ]);
    // With no `until`, the record is read as of the moment of reading; with one, as of it.
    expect(r.asOf).toBe("2026-02-01T00:00:00Z");
    expect(readOutcomeRecord(dir, { ...WHOLE, until: jan(3) }).asOf).toBe(jan(3));
    // The ref is pinned first, so both reads see one window of one history.
    expect(r.commands[0]).toBe(`git -C ${dir} rev-parse --verify 'main^{commit}'`);
    expect(r.commands).toContain(
      `git -C ${dir} log --first-parent --since=${WHOLE.since} --format=${LOG_FORMAT} ${tip} --`,
    );
    expect(r.commands.at(-1)).toBe(
      `git -C ${dir} -c core.quotePath=false log --first-parent --diff-merges=first-parent --no-renames ` +
        `--since=${WHOLE.since} --format=${NUMSTAT_FORMAT} --numstat ${tip} --`,
    );
  }, CASE_TIMEOUT);

  test("OR-2: a binary file's lines are unknown, and a rename names both paths", () => {
    const dir = repo("binary-rename");
    commitFiles(dir, "Base (#1)", jan(2), ["old.txt"], 3);
    writeFileSync(join(dir, "blob.bin"), Buffer.from([0, 1, 2, 0, 255]));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "A binary (#2)"], jan(3));
    git(dir, ["mv", "old.txt", "new.txt"]);
    git(dir, ["commit", "-q", "-m", "A rename (#3)"], jan(4));

    const r = readOutcomeRecord(dir, WHOLE);
    expect(r.reading).toBe("MEASURED");
    expect(r.outcomes.map(o => [o.changedFiles, o.linesChanged])).toEqual([
      [["old.txt"], 4],
      [["blob.bin"], null],
      // A move out of a sensitive directory touches it: both sides are changed paths.
      [["new.txt", "old.txt"], 8],
    ]);
  }, CASE_TIMEOUT);

  test("OR-3: a merge commit's change is what it brought in, read against its first parent", () => {
    const dir = repo("merge-commit");
    commitFiles(dir, "Base (#1)", jan(2), ["base.txt"]);
    git(dir, ["checkout", "-q", "-b", "feature"]);
    commitFiles(dir, "part one", jan(3), ["p1.txt"]);
    commitFiles(dir, "part two", jan(4), ["p2.txt"]);
    git(dir, ["checkout", "-q", "main"]);
    git(dir, ["merge", "-q", "--no-ff", "-m", "Merge pull request #2 from fixture/feature", "feature"], jan(5));

    const r = readOutcomeRecord(dir, WHOLE);
    expect(r.reading).toBe("MEASURED");
    expect(r.outcomes.map(o => o.changedFiles)).toEqual([["base.txt"], ["p1.txt", "p2.txt"]]);
  }, CASE_TIMEOUT);

  test("OR-4: a subject-only revert is a revert that names nothing", () => {
    const dir = repo("subject-only");
    commitFiles(dir, "The change (#1)", jan(2), ["a.txt"]);
    commitFiles(dir, 'Revert "The change (#1)" (#2)', jan(3), ["a.txt"]);
    const r = readOutcomeRecord(dir, WHOLE);
    expect(r.outcomes.map(o => o.reverts)).toEqual([null, []]);
  }, CASE_TIMEOUT);

  test("OR-5: a history the revert reading could not read is an UNMEASURED record with no outcomes", () => {
    const notRepo = scratchDir("outcomes-not-a-repo");
    const unknownRef = repo("outcomes-unknown-ref");
    commitFiles(unknownRef, "One (#1)", jan(2), ["a.txt"]);
    const empty = repo("outcomes-no-merges");
    commitFiles(empty, "Before the window (#1)", "2025-06-01T12:00:00Z", ["a.txt"]);
    for (const [dir, ref, reason] of [
      [notRepo, "main", REF_UNREAD],
      [unknownRef, "no-such-branch", REF_UNREAD],
      [empty, "main", NO_MERGES_IN_WINDOW],
    ] as const) {
      const r = readOutcomeRecord(dir, { ...WHOLE, ref });
      expect(r.reading, dir).toBe("UNMEASURED");
      expect(r.outcomes, dir).toEqual([]);
      expect(r.unmeasuredReasons.join("\n"), dir).toContain(reason);
    }
  }, CASE_TIMEOUT);

  test("OR-6: when the two reads of the window disagree on its merges, the record is UNMEASURED", () => {
    const dir = repo("outcomes-disagree");
    const one = commitFiles(dir, "One (#1)", jan(2), ["a.txt"]);
    commitFiles(dir, "Two (#2)", jan(3), ["b.txt"]);
    git(dir, ["revert", "--no-edit", one], jan(4));
    const rev = git(dir, ["rev-parse", "HEAD"]);
    /** The real runner, with the size read's output rewritten. */
    const sizeRead = (rewrite: (records: string[]) => string[]): GitRunner => (root, args) => {
      const r = runGit(root, args);
      if (!args.includes("--numstat")) return r;
      return { ...r, out: rewrite(r.out.split("\x1e").filter(Boolean)).map(x => `\x1e${x}`).join("") };
    };
    // The size read loses its newest merge, as a ref moving between reads would.
    const fewer = readOutcomeRecord(dir, WHOLE, { git: sizeRead(recs => recs.slice(1)) });
    // Same count, but the revert is not among the size read's merges: replayed,
    // it would be a clean merge, and the count alone cannot see it.
    const swapped = readOutcomeRecord(dir, WHOLE, {
      git: sizeRead(recs => [recs[0]!.replace(rev, "f".repeat(40)), ...recs.slice(1)]),
    });
    // A line git printed that is not a --numstat line: the change was read in part.
    const garbled = readOutcomeRecord(dir, WHOLE, {
      git: sizeRead(recs => [`${recs[0]!}not a numstat line\n`, ...recs.slice(1)]),
    });
    for (const [r, reason] of [[fewer, READS_DISAGREE], [swapped, READS_DISAGREE], [garbled, GIT_LOG_FAILED]] as const) {
      expect(r.reading).toBe("UNMEASURED");
      expect(r.outcomes).toEqual([]);
      expect(r.unmeasuredReasons.join("\n")).toContain(reason);
    }
    expect(swapped.unmeasuredReasons.join("\n")).toContain(rev);
    // The control: the same repository, read straight, is MEASURED.
    expect(readOutcomeRecord(dir, WHOLE).outcomes).toHaveLength(3);
  }, CASE_TIMEOUT);

  test("OR-8: an until later than the moment of reading is not believed, so nothing settles early", () => {
    const dir = repo("outcomes-future-until");
    for (let i = 0; i < CLEAN_OUTCOMES_PER_STEP; i++) {
      commitFiles(dir, `Small change (#${i})`, `2026-01-01T12:${String(i).padStart(2, "0")}:00Z`, [`s${i}.txt`]);
    }
    const twoDaysOn = { now: () => new Date("2026-01-03T00:00:00Z") };
    const record = readOutcomeRecord(dir, { ...WHOLE, until: "2027-01-01T00:00:00Z" }, twoDaysOn);
    expect(record.asOf).toBe("2026-01-03T00:00:00Z");
    expect(ceilingsFromEvidence(record).tiers.low).toEqual({ step: 0, clean: 0, outcomes: CLEAN_OUTCOMES_PER_STEP, reverts: 0 });
    // The control: an until before the moment of reading is the record's end, as it always was.
    expect(readOutcomeRecord(dir, { ...WHOLE, until: "2026-01-02T00:00:00Z" }, twoDaysOn).asOf).toBe("2026-01-02T00:00:00Z");
  }, CASE_TIMEOUT);

  test("OR-7: read through this reader, settled clean merges loosen LOW and a git revert snaps it back", () => {
    const dir = repo("outcomes-ceilings");
    for (let i = 0; i < CLEAN_OUTCOMES_PER_STEP; i++) {
      commitFiles(dir, `Small change (#${i})`, `2026-01-01T12:${String(i).padStart(2, "0")}:00Z`, [`s${i}.txt`]);
    }
    // Landed after every small change has stood SETTLE_DAYS, so LOW has
    // loosened by then and six files merge at LOW.
    expect(Date.parse(jan(10)) - Date.parse("2026-01-01T12:19:00Z")).toBeGreaterThan(SETTLE_DAYS * 86_400_000);
    const six = Array.from({ length: 6 }, (_, i) => `wide${i}.txt`);
    const wide = commitFiles(dir, "Six files (#90)", jan(10), six);
    const change = { changedFiles: six, linesChanged: 12 };
    const asOf = { now: () => new Date("2026-03-01T00:00:00Z") };

    const before = ceilingsFromEvidence(readOutcomeRecord(dir, WHOLE, asOf));
    expect([before.evidence, before.tiers.low.step, before.tiers.low.outcomes]).toEqual([
      "MEASURED",
      1,
      CLEAN_OUTCOMES_PER_STEP + 1,
    ]);
    expect(classifyChange(change, readOutcomeRecord(dir, WHOLE, asOf)).tier).toBe("low");

    git(dir, ["revert", "--no-edit", wide], jan(11));
    const after = ceilingsFromEvidence(readOutcomeRecord(dir, WHOLE, asOf));
    expect([after.tiers.low.step, after.tiers.low.reverts, after.unattributedReverts]).toEqual([0, 1, []]);
    expect(classifyChange(change, readOutcomeRecord(dir, WHOLE, asOf)).tier).toBe("medium");
  }, CASE_TIMEOUT);
});

// ── CRC-E9: the tier standing, read off a ref (#3105) ────────────

describe("CRC-E9: the tier standing is a reading — the window, N, each tier's standing and the commands", () => {
  const WINDOW = ["--since", "2025-12-01", "--until", "2026-03-01", "--ref", "main"];
  const READ = { ref: "main", since: "2025-12-01T00:00:00Z", until: "2026-03-01T00:00:00Z" };

  function run(args: string[], cwd: string) {
    return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf-8", cwd, env: GIT_ENV, timeout: CASE_TIMEOUT });
  }

  /** N small merges that settle, then a six-file merge that lands at LOW on the loosened rung. */
  function climbed(label: string): { dir: string; wide: string } {
    const dir = repo(label);
    for (let i = 0; i < CLEAN_OUTCOMES_PER_STEP; i++) {
      commitFiles(dir, `Small change (#${i})`, `2026-01-01T12:${String(i).padStart(2, "0")}:00Z`, [`s${i}.txt`]);
    }
    const wide = commitFiles(dir, "Six files (#90)", jan(10), Array.from({ length: 6 }, (_, i) => `wide${i}.txt`));
    return { dir, wide };
  }

  test("TS-1: --tiers prints the window, N, each tier's standing and the commands readOutcomeRecord ran", () => {
    const { dir } = climbed("tiers-text");
    const r = run([...WINDOW, "--tiers"], dir);
    expect(r.status, r.stderr).toBe(0);
    const commands = readOutcomeRecord(realpathSync(dir), READ).commands;
    expect(commands.length).toBeGreaterThan(1);
    expect(r.stdout.trimEnd().split("\n")).toEqual([
      "tier-standing: MEASURED — 21 merge(s), 0 revert(s) on main since 2025-12-01T00:00:00Z until 2026-03-01T00:00:00Z, as of 2026-03-01T00:00:00Z",
      `N: ${CLEAN_OUTCOMES_PER_STEP} clean outcome(s) loosen LOW one rung; a clean outcome is a merge that stood ${SETTLE_DAYS} day(s) without a revert, and any revert snaps every tier to strict`,
      "low: rung 1 of 2, ceiling 8 file(s) and 250 line(s) — 21 merge(s) read, 1 clean since its last move or revert, 0 revert(s) of its changes",
      "medium: strict, its only rung (everything over LOW's ceiling) — 0 merge(s) read, 0 clean since its last move or revert, 0 revert(s) of its changes",
      "high: strict, its only rung (CRC-E4's floor) — 0 merge(s) read, 0 clean since its last move or revert, 0 revert(s) of its changes",
      "owner paths: none given, so each merge is classified by its size and the CI-workflow floor alone",
      ...commands.map(c => `command: ${c}`),
    ]);
  }, CASE_TIMEOUT);

  test("TS-2: a revert in the window snaps every tier to strict, and the reading names it", () => {
    const { dir, wide } = climbed("tiers-revert");
    git(dir, ["revert", "--no-edit", wide], jan(11));
    const revert = git(dir, ["rev-parse", "HEAD"]);
    const r = run([...WINDOW, "--tiers"], dir);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split("\n");
    expect(lines[0]).toStartWith("tier-standing: MEASURED — 22 merge(s), 1 revert(s) on main");
    expect(lines).toContain(
      "low: rung 0 of 2, ceiling 5 file(s) and 150 line(s) — 21 merge(s) read, 0 clean since its last move or revert, 1 revert(s) of its changes",
    );
    expect(lines).toContain(`revert: ${revert.slice(0, 9)} ${jan(11)} reverted ${wide.slice(0, 9)}`);
  }, CASE_TIMEOUT);

  test("TS-3: --tiers --json carries the window, N, the record and ceilingsFromEvidence's standing over it", () => {
    const { dir } = climbed("tiers-json");
    const r = run([...WINDOW, "--tiers", "--json"], dir);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    const record = readOutcomeRecord(realpathSync(dir), READ);
    expect(out.window).toEqual(READ);
    expect([out.cleanOutcomesPerStep, out.settleDays]).toEqual([CLEAN_OUTCOMES_PER_STEP, SETTLE_DAYS]);
    expect(out.record).toEqual(JSON.parse(JSON.stringify(record)));
    expect(out.standing).toEqual(JSON.parse(JSON.stringify(ceilingsFromEvidence(record))));
    expect(out.standing.tiers.low.step).toBe(1);
  }, CASE_TIMEOUT);

  test("TS-4: an unreadable record prints why and that every tier is strict, prints no rung, and exits 0", () => {
    const dir = scratchDir("tiers-unmeasured");
    const r = run([...WINDOW, "--tiers"], dir);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split("\n");
    expect(lines[0]).toStartWith("tier-standing: UNMEASURED on main since 2025-12-01T00:00:00Z");
    expect(lines[0]).toContain(REF_UNREAD);
    expect(lines[0]).toEndWith("every tier is strict");
    expect(r.stdout).not.toContain("rung ");
    expect(lines.filter(l => l.startsWith("command: git "))).toHaveLength(1);
  }, CASE_TIMEOUT);

  // #4254: a host whose /tmp is its own filesystem makes git print two stderr lines, so TS-4 above
  // passed or failed with TMPDIR. These two cases make git print them on every host.
  const TWO_LINE_ERR =
    "fatal: not a git repository (or any of the parent directories): .git\n" +
    "Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).";

  test("TS-4b: a git that writes two stderr lines still gives a one-line UNMEASURED reading, ending 'every tier is strict'", () => {
    const stubDir = scratchDir("tiers-stub-git");
    const stub = join(stubDir, "git");
    writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(TWO_LINE_ERR.split("\n")[0])} >&2\nprintf '%s\\n' ${JSON.stringify(TWO_LINE_ERR.split("\n")[1])} >&2\nexit 128\n`, { mode: 0o755 });
    const dir = scratchDir("tiers-stub-cwd");
    const r = spawnSync(process.execPath, [SCRIPT, ...WINDOW, "--tiers"], {
      encoding: "utf-8",
      cwd: dir,
      env: { ...GIT_ENV, PATH: `${stubDir}:${process.env.PATH}` },
      timeout: CASE_TIMEOUT,
    });
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split("\n");
    expect(lines[0]).toStartWith("tier-standing: UNMEASURED on main since 2025-12-01T00:00:00Z");
    expect(lines[0]).toContain(REF_UNREAD);
    expect(lines[0]).toContain("Stopping at filesystem boundary");
    expect(lines[0]).toEndWith("every tier is strict");
    expect(lines[0]).toContain(".git / Stopping");
  }, CASE_TIMEOUT);

  test("TS-4c: every reason readOutcomeRecord and readRevertRate keep is one line, whatever git's stderr was", () => {
    const stub = (): { status: number; out: string; err: string } => ({ status: 128, out: "", err: TWO_LINE_ERR });
    const tip = readOutcomeRecord("/nowhere", READ, { git: stub });
    const rate = readRevertRate("/nowhere", READ, { git: stub });
    for (const r of [tip, rate]) {
      expect(r.reading).toBe("UNMEASURED");
      expect(r.unmeasuredReasons.length).toBeGreaterThan(0);
      for (const reason of r.unmeasuredReasons) expect(reason).not.toContain("\n");
    }
    for (const r of [tip, rate]) {
      expect(r.unmeasuredReasons.join("; ")).toContain(`${TWO_LINE_ERR.split("\n")[0]} / Stopping at filesystem boundary`);
    }
  });

  test("TS-6: a merge the classifier refuses counts toward no tier, and the reading counts it apart", () => {
    const { dir } = climbed("tiers-unclassified");
    git(dir, ["commit", "-q", "--allow-empty", "-m", "Nothing changed (#91)"], jan(12));
    const r = run([...WINDOW, "--tiers"], dir);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split("\n");
    expect(lines[0]).toStartWith("tier-standing: MEASURED — 22 merge(s), 0 revert(s) on main");
    expect(lines).toContain(
      "low: rung 1 of 2, ceiling 8 file(s) and 250 line(s) — 21 merge(s) read, 1 clean since its last move or revert, 0 revert(s) of its changes",
    );
    expect(lines).toContain(
      "unclassified: 1 merge(s) count toward no tier, because the classifier refused their change",
    );
  }, CASE_TIMEOUT);

  test("TS-7: each tier's tally is its own, and a revert naming nothing is listed and unattributed", () => {
    const dir = repo("tiers-every-tier");
    commitFiles(dir, "Small (#1)", jan(2), ["one.txt"]);
    commitFiles(dir, "Nine files (#2)", jan(3), Array.from({ length: 9 }, (_, i) => `nine${i}.txt`));
    commitFiles(dir, "Nine more (#3)", jan(4), Array.from({ length: 9 }, (_, i) => `more${i}.txt`));
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    commitFiles(dir, "A workflow (#4)", jan(5), [".github/workflows/ci.yml"]);
    const revert = commitFiles(dir, 'Revert "something" (#5)', jan(6), ["undo.txt"]);
    const r = run([...WINDOW, "--tiers"], dir);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split("\n");
    expect(lines[0]).toStartWith("tier-standing: MEASURED — 5 merge(s), 1 revert(s) on main");
    expect(lines.slice(2, 5)).toEqual([
      "low: rung 0 of 2, ceiling 5 file(s) and 150 line(s) — 1 merge(s) read, 0 clean since its last move or revert, 0 revert(s) of its changes",
      "medium: strict, its only rung (everything over LOW's ceiling) — 2 merge(s) read, 0 clean since its last move or revert, 0 revert(s) of its changes",
      "high: strict, its only rung (CRC-E4's floor) — 1 merge(s) read, 0 clean since its last move or revert, 0 revert(s) of its changes",
    ]);
    expect(lines).toContain(`revert: ${revert.slice(0, 9)} ${jan(6)} names no landed commit`);
    expect(lines).toContain(`unattributed: 1 revert(s) name no change the record holds a tier for: ${revert.slice(0, 9)}`);
  }, CASE_TIMEOUT);

  test("TS-5: the registered usage names --tiers", () => {
    expect(CLI_COMMANDS["revert-rate"]?.usage).toContain("[--tiers]");
  });
});
