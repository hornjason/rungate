/**
 * #218 — an isolated agent resolves its repo from ambient cwd.
 *
 * Covers SC-1441, SC-1442, SC-1443, SC-1444
 * (HARNESS-STANDARD.md).
 *
 * On run `wf_5e3ed885-98c` (`projectRoot: …/rungate`, `repo:
 * hornjason/pai-harness`) the first Marcus got a worktree under
 * `…/rungate/.claude/worktrees/` and the remediation Marcus got one under
 * `…/DailyBriefDashboard/.claude/worktrees/` — a checkout of
 * `hornjason/asaCommandCenter`. The operator had changed directory mid-run,
 * and `isolation: "worktree"` is resolved by the agent runtime against the
 * session's cwd rather than the workflow's `projectRoot`.
 *
 * The agent refused and named the reason, which is the only thing that made
 * this a near miss rather than rungate's changes being committed into a
 * consumer repository. **The harness did nothing with that refusal**: the
 * Verify BUILD-regression branch read `if (reimpl.success)` with no `else`,
 * so a remediation that performed no work was indistinguishable from one that
 * was never attempted, and the run advanced to rook-scope and rook.
 *
 * ## Why the fix is a reading and not a better derivation
 *
 * `workflows/ship.js` has pinned `opts.cwd = PROJECT_ROOT` for every isolated
 * spawn since 2026-09-23 — three weeks BEFORE this incident. The pin did not
 * hold. A path-prefix check would answer "is this under the directory I
 * expected", which is the question whose answer already drifted. The remote
 * slug is a fact about the checkout, read from the checkout, compared against
 * the identity the run was handed.
 *
 * ## What is executed here, and what is not
 *
 * `readWorktreeRemote` runs against real `git init` fixtures in a temp
 * directory, because a reader asserted only against stubs is a reader nobody
 * has watched read anything. The pure decision runs over a shared matrix over
 * the library. It ran over ship.js's inlined copy too until #4210 deleted the
 * cases that read `workflows/ship.js` (SC-1445, SC-1446 and the collection
 * boundary, SC-1448) with the ship pipeline (ADR-051).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { loadRungateConfig } from "../lib/config-loader";
import {
  readWorktreeRemote,
  redactRemote,
  repoSlug,
  worktreeIdentity,
  worktreeIdentityViolations,
} from "../lib/worktree-repo";

const REPO_ROOT = join(import.meta.dir, "..");
const COPIES: Array<[string, { repoSlug: typeof repoSlug; redactRemote: typeof redactRemote; worktreeIdentity: typeof worktreeIdentity; worktreeIdentityViolations: typeof worktreeIdentityViolations }]> = [
  ["lib/worktree-repo.ts", { repoSlug, redactRemote, worktreeIdentity, worktreeIdentityViolations }],
];

// ── SC-1441: the slug ────────────────────────────────────────

const SLUGS: Array<[string, string | null]> = [
  ["git@github.com:hornjason/pai-harness.git", "hornjason/pai-harness"],
  ["git@github.com:hornjason/pai-harness", "hornjason/pai-harness"],
  ["https://github.com/hornjason/pai-harness.git", "hornjason/pai-harness"],
  ["https://github.com/hornjason/pai-harness", "hornjason/pai-harness"],
  ["https://github.com/hornjason/pai-harness/", "hornjason/pai-harness"],
  ["https://github.com/hornjason/pai-harness.git/", "hornjason/pai-harness"],
  // The form a CI checkout leaves behind. The credential is in the authority,
  // and a parser that took the first two path segments would read it as the
  // owner.
  ["https://x-access-token:SECRET@github.com/hornjason/pai-harness.git", "hornjason/pai-harness"],
  // The spoofing path, and the reason this is EXACTLY two segments rather
  // than the last two. git reads this path as the repository
  // `evil/repo/hornjason/pai-harness`; a tail-taking parser reads it as
  // `hornjason/pai-harness` and reports a MATCH. The string comes from an
  // agent reply, so a parser that can be talked into agreeing IS the guard.
  ["https://github.com/evil/repo/hornjason/pai-harness.git", null],
  // The cost of that choice, stated: a self-hosted layout with a group
  // prefix is unreadable rather than wrong. It lands in the `unreadable`
  // refusal, which names the string — loud, which is the direction a check
  // should be wrong in.
  ["https://git.example.com/eng/tools/hornjason/pai-harness.git", null],
  ["git@git.example.com:eng/tools/hornjason/pai-harness.git", null],
  // GitHub slugs are case-insensitive; a clone URL need not match the
  // canonical casing, and a case-sensitive compare would refuse a correct
  // worktree. That refusal is worse than it sounds: it fires on the run that
  // is doing the right thing.
  ["git@github.com:HornJason/PAI-Harness.git", "hornjason/pai-harness"],
  // The run's own `repo` argument arrives as a bare slug.
  ["hornjason/pai-harness", "hornjason/pai-harness"],
  ["asaCommandCenter", null],
  ["", null],
  ["   ", null],
  ["https://github.com/", null],
  ["not a url at all", null],
];

describe("SC-1441: a remote URL becomes owner/name or nothing", () => {
  for (const [copy, api] of COPIES) {
    for (const [input, want] of SLUGS) {
      test(`${copy}: ${JSON.stringify(input)} -> ${JSON.stringify(want)}`, () => {
        expect(api.repoSlug(input)).toBe(want);
      });
    }
  }

  test("a non-string is null rather than a throw", () => {
    // This runs on a value an agent reported, so the inputs include whatever
    // a model decided to put in the field. A throw here would be a refusal
    // the caller's error handling turns back into a pass.
    for (const [, api] of COPIES) {
      for (const bad of [null, undefined, 42, {}, []] as unknown[]) {
        expect(api.repoSlug(bad as string)).toBeNull();
      }
    }
  });
});

// ── SC-1447: a refusal does not log a credential ─────────────

const WT = "/Users/jhorn/Projects/DailyBriefDashboard/.claude/worktrees/wf_5e3ed885-98c-12";
const RIGHT = "/Users/jhorn/Projects/rungate/.claude/worktrees/wf_5e3ed885-98c-9";
/**
 * A FIXTURE, not a reading, and it deliberately still spells the repository's
 * FORMER name. Every case below pairs it with a URL written beside it, so what
 * it spells decides nothing: the pair is self-consistent whatever the string
 * is, and a sweep that "modernises" it has to move nine other sites in step or
 * redden seven cases. The live control at `the real rungate checkout reads as
 * the repo this run targets` is the only case a rename can falsify, and it
 * reads the declared repo rather than this constant.
 *
 * The repository was renamed `hornjason/pai-harness` → `hornjason/rungate` on
 * 2026-10-28. This line was left alone on purpose.
 */
const RUN_REPO = "hornjason/pai-harness";

/**
 * Deliberately NOT shaped like a real key.
 *
 * The pre-commit scan matches `ghp_[A-Za-z0-9]{36}` on added lines and
 * refused this file when the fixture looked the part — correctly, and the
 * right way round: a hook that waved through "it's only a test" would be the
 * exemption that eventually waves through a real one.
 */
const SECRET = "NOT-A-REAL-TOKEN-0123456789";

describe("SC-1447: a quoted remote has its credential blanked", () => {
  for (const [copy, api] of COPIES) {
    test(`${copy}: the authority's credential never survives into the text`, () => {
      const forms = [
        `https://x-access-token:${SECRET}@github.com/owner/name/extra`,
        `https://user:${SECRET}@git.example.com/a/b/c`,
        `git@github.com:${SECRET}@owner/name/extra`,
      ];
      for (const url of forms) {
        expect(api.redactRemote(url), url).not.toContain(SECRET);
        expect(api.redactRemote(url)).toContain("<redacted>");
      }
    });

    test(`${copy}: a refusal that quotes an unreadable remote is redacted`, () => {
      // The reachable path, not just the helper. A refusal is LOGGED, and a
      // live token in a run log gets read, pasted into an issue, and kept.
      const got = api.worktreeIdentity(
        RIGHT,
        RUN_REPO,
        `https://x-access-token:${SECRET}@github.com/evil/repo/owner/name`,
      );
      expect(got.verdict).toBe("unreadable");
      expect(got.refusal, "the refusal logged the token verbatim").not.toContain(SECRET);
      expect(got.refusal).toContain("<redacted>");
    });

    test(`${copy}: a credential outside the authority is blanked too`, () => {
      // The push security review called the authority-only version
      // incomplete sanitisation, and it was right: these strings reach the
      // redactor BECAUSE they could not be parsed, so they are exactly the
      // ones not in the well-formed shape the first rule assumes.
      const forms = [
        `https://github.com/owner/name?access_token=${SECRET}`,
        `https://github.com/owner/name?a=1&private_token=${SECRET}&b=2`,
        `https://github.com/owner/name?AUTH_KEY=${SECRET}`,
        `ghp_${"a".repeat(36)}`,
        `https://github.com/owner/ghp_${"b".repeat(36)}`,
      ];
      for (const url of forms) {
        const out = api.redactRemote(url);
        expect(out, url).toContain("<redacted>");
        expect(out, url).not.toContain(SECRET);
        expect(out, url).not.toMatch(/ghp_[A-Za-z0-9]{16,}/);
      }
    });

    test(`${copy}: a remote with no credential is left exactly as it was`, () => {
      // The control. A redactor that mangled every URL would satisfy both
      // cases above and make every refusal unreadable.
      for (const url of [
        "git@github.com:owner/name.git",
        "https://github.com/owner/name",
        "/a/local/path",
        "",
      ]) {
        expect(api.redactRemote(url)).toBe(url);
      }
    });
  }
});

// ── SC-1442: the four verdicts ───────────────────────────────

describe("SC-1442: the identity verdict, and every refusal names both sides", () => {
  for (const [copy, api] of COPIES) {
    test(`${copy}: the matching worktree is accepted`, () => {
      const got = api.worktreeIdentity(RIGHT, RUN_REPO, "git@github.com:hornjason/pai-harness.git");
      expect(got.verdict).toBe("match");
      expect(got.refusal).toBeNull();
    });

    test(`${copy}: wf_5e3ed885-98c replayed - the other project's worktree is refused`, () => {
      const got = api.worktreeIdentity(WT, RUN_REPO, "git@github.com:hornjason/asaCommandCenter.git");
      expect(got.verdict).toBe("mismatch");
      expect(got.actual).toBe("hornjason/asacommandcenter");
      expect(got.expected).toBe(RUN_REPO);
      // Both sides, or an operator has to go to the transcript — which is
      // exactly what made this incident expensive to understand.
      expect(got.refusal).toContain("hornjason/asacommandcenter");
      expect(got.refusal).toContain(RUN_REPO);
      expect(got.refusal).toContain(WT);
      expect(got.refusal).toContain("#218");
    });

    test(`${copy}: a worktree that reported no remote is refused`, () => {
      const got = api.worktreeIdentity(RIGHT, RUN_REPO, undefined);
      expect(got.verdict).toBe("unreported");
      expect(got.refusal).toContain("no origin remote");
    });

    test(`${copy}: an unparseable remote is refused and quotes what it got`, () => {
      const got = api.worktreeIdentity(RIGHT, RUN_REPO, "asaCommandCenter");
      expect(got.verdict).toBe("unreadable");
      expect(got.refusal).toContain("asaCommandCenter");
    });

    test(`${copy}: the no-repo refusal redacts whatever was passed instead`, () => {
      // This branch fires precisely when `repo` was NOT a bare slug, so
      // "whatever was passed instead" is exactly the value most likely to
      // be a URL with a credential in it.
      const got = api.worktreeIdentity(RIGHT, `https://user:${SECRET}@host/a/b/c`, "git@github.com:a/b.git");
      expect(got.verdict).toBe("unreported");
      expect(got.refusal, "the run's own repo argument was logged verbatim").not.toContain(SECRET);
    });

    test(`${copy}: a run with no repo of its own refuses rather than passing`, () => {
      // The fail-open that would matter most. With no expected slug there is
      // nothing to compare, and returning "match" would make the guard
      // silently inert for exactly the misconfigured run most likely to need
      // it — shape 1 of .claude/rules/checks-must-be-able-to-fail.md.
      for (const missing of [undefined, null, "", "   ", "garbage"]) {
        const got = api.worktreeIdentity(RIGHT, missing as string, "git@github.com:hornjason/pai-harness.git");
        expect(got.verdict, JSON.stringify(missing)).toBe("unreported");
        expect(got.refusal).toContain("did not state a repository");
      }
    });

    test(`${copy}: the four refusals are distinguishable from one another`, () => {
      // Three checks that each pass against one generic string is the vacuous
      // assertion .claude/rules/checks-must-be-able-to-fail.md names (#300).
      const refusals = [
        api.worktreeIdentity(WT, RUN_REPO, "git@github.com:a/b.git").refusal,
        api.worktreeIdentity(WT, RUN_REPO, undefined).refusal,
        api.worktreeIdentity(WT, RUN_REPO, "nonsense").refusal,
        api.worktreeIdentity(WT, "", "git@github.com:a/b.git").refusal,
      ];
      expect(refusals.every(r => typeof r === "string" && r.length > 0)).toBe(true);
      expect(new Set(refusals).size, "two refusal kinds read identically").toBe(4);
    });
  }
});

// ── SC-1443: the list helper ─────────────────────────────────

describe("SC-1443: a run's reports become refusals in order", () => {
  for (const [copy, api] of COPIES) {
    test(`${copy}: a pathless row is skipped - a non-isolated spawn has no worktree`, () => {
      // Refusing these would fire the guard on every non-isolated agent in
      // the run, which is how a correct guard gets reverted.
      expect(api.worktreeIdentityViolations([{ worktreePath: "" }, {}, { worktreePath: "  " }], RUN_REPO))
        .toEqual([]);
    });

    test(`${copy}: requirePath refuses the same rows - the bypass closed`, () => {
      // The default above is a bypass wherever the caller is about to ACT on
      // the rows: omit one field and the guard never runs. Callers at a
      // collection boundary opt in.
      const rows = [{ worktreePath: "" }, {}, { filesChanged: ["lib/a.ts"] }];
      const out = api.worktreeIdentityViolations(rows, RUN_REPO, { requirePath: true });
      expect(out, "a pathless row still skipped the check").toHaveLength(3);
      for (const r of out) expect(r).toContain("(no path reported)");
    });

    test(`${copy}: requirePath does not refuse a row that is fine`, () => {
      // The control. Without it, the case above is satisfied by an option
      // that refuses everything.
      expect(
        api.worktreeIdentityViolations(
          [{ worktreePath: RIGHT, worktreeRepo: "git@github.com:hornjason/pai-harness.git" }],
          RUN_REPO,
          { requirePath: true },
        ),
      ).toEqual([]);
    });

    test(`${copy}: a row with a path and no remote IS refused`, () => {
      // The other half of the rule above, and the distinction that matters:
      // "never asked" and "asked and did not answer" are different states.
      const out = api.worktreeIdentityViolations([{ worktreePath: RIGHT }], RUN_REPO);
      expect(out).toHaveLength(1);
      expect(out[0]).toContain("no origin remote");
    });

    test(`${copy}: the good rows in a mixed run produce nothing`, () => {
      const out = api.worktreeIdentityViolations(
        [
          { worktreePath: RIGHT, worktreeRepo: "git@github.com:hornjason/pai-harness.git" },
          { worktreePath: WT, worktreeRepo: "git@github.com:hornjason/asaCommandCenter.git" },
          { worktreePath: `${RIGHT}-2`, worktreeRepo: "https://github.com/hornjason/pai-harness" },
        ],
        RUN_REPO,
      );
      expect(out, "a correct worktree was refused, or the wrong one was not").toHaveLength(1);
      expect(out[0]).toContain("asacommandcenter");
    });

    test(`${copy}: a non-array is empty rather than a throw`, () => {
      for (const bad of [null, undefined, "x", 7, {}] as unknown[]) {
        expect(api.worktreeIdentityViolations(bad as never, RUN_REPO)).toEqual([]);
      }
    });
  }
});

// ── SC-1444: the reader, executed against real checkouts ─────

describe("SC-1444: readWorktreeRemote reads a real checkout", () => {
  let dir = "";
  let withOrigin = "";
  let noOrigin = "";
  let notARepo = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "rungate-wt-repo-"));
    withOrigin = join(dir, "with-origin");
    noOrigin = join(dir, "no-origin");
    notARepo = join(dir, "not-a-repo");
    for (const d of [withOrigin, noOrigin, notARepo]) {
      execFileSync("mkdir", ["-p", d]);
    }
    writeFileSync(join(notARepo, "file.txt"), "not a checkout\n");
    for (const d of [withOrigin, noOrigin]) {
      execFileSync("git", ["init", "-q", d]);
    }
    execFileSync("git", [
      "-C", withOrigin, "remote", "add", "origin", "git@github.com:hornjason/pai-harness.git",
    ]);
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("a checkout with an origin yields a slug the identity check accepts", () => {
    const reading = readWorktreeRemote(withOrigin);
    expect(reading.error, reading.error || "").toBeNull();
    expect(repoSlug(reading.url)).toBe(RUN_REPO);
    expect(worktreeIdentity(withOrigin, RUN_REPO, reading.url).verdict).toBe("match");
  });

  test("a checkout with no origin is an error, not an empty pass", () => {
    const reading = readWorktreeRemote(noOrigin);
    expect(reading.url).toBeNull();
    expect(reading.error, "a repo with no origin read as a successful empty url").not.toBeNull();
    expect(worktreeIdentity(noOrigin, RUN_REPO, reading.url).refusal).not.toBeNull();
  });

  test("a directory that is not a checkout is an error, not a throw", () => {
    // This runs on a path that is already suspected of being wrong. A throw
    // would become a refusal somebody's catch turns back into a pass.
    const reading = readWorktreeRemote(notARepo);
    expect(reading.url).toBeNull();
    expect(reading.error).not.toBeNull();
  });

  test("`missing` is a reading of THE REPOSITORY, not of the global config", () => {
    // Advisory finding `84aa1ec8` on PR #1603, and it was right.
    // `absentOrigin` answers *"was this read and found originless"*, which
    // is the half `error` cannot express. Unqualified, `git config --get`
    // does not require a repository and falls back to global and system, so
    // it answers a different question with the same exit code.
    //
    // **The premise, measured here rather than assumed**, because the
    // discriminating fact is a property of this machine's git and its
    // ambient config: if the unqualified read did NOT exit 1 in a non-repo
    // directory — a global `remote.origin.url` would make it exit 0 — the
    // case below would pass without witnessing anything.
    // late-env-ok: the child is `git`; every variable it reads is passed.
    const probe = (...args: string[]) =>
      spawnSync("git", ["-C", notARepo, "config", ...args, "remote.origin.url"], {
        encoding: "utf-8",
        env: { ...process.env },
      });
    expect(probe("--get").status, "the unqualified read must look like 'not set' here").toBe(1);
    expect(probe("--local", "--get").status, "and the scoped one must refuse").toBe(128);

    // So: a directory that was never a repository has not been READ and
    // found originless. 128 is not 1, and nothing reports absence.
    const never = readWorktreeRemote(notARepo);
    expect(never.error, "the premise: the read failed").not.toBeNull();
    expect(never.missing, "a non-repository reported as a checkout with no origin").toBe(false);

    // CONTROL, one axis — a real `git init` with no origin. Both arms fail
    // the `get-url`, both carry an `error`, and only this one is an absence.
    // Without it the row above is satisfied by `return false`.
    const read = readWorktreeRemote(noOrigin);
    expect(read.error, "the same premise on the control").not.toBeNull();
    expect(read.missing, "an observed absence stopped being observable").toBe(true);

    // And the field stays false where the question was never asked at all.
    expect(readWorktreeRemote(withOrigin).missing, "a successful read settles nothing").toBe(false);
  });

  test("a missing path and an empty path are errors with no subprocess at all", () => {
    for (const bad of ["", "   ", null, undefined] as unknown[]) {
      const reading = readWorktreeRemote(bad as string);
      expect(reading.url).toBeNull();
      expect(reading.error).not.toBeNull();
    }
  });

  test("git's own stderr is redacted on the way out", () => {
    // The second channel for the same credential: git quotes the path or
    // the remote back at you in its error text, so a caller that redacted
    // only `url` would leak it through `error`. Executed against a real
    // failing `git -C`, not a stubbed string.
    const token = `ghp_${"c".repeat(36)}`;
    const reading = readWorktreeRemote(join(dir, "missing", token));
    expect(reading.url).toBeNull();
    expect(reading.error, "the reader returned git's stderr unredacted").not.toContain(token);
  });

  test("a remote with no credential survives the reader intact", () => {
    // The control for the case above: a redactor applied to every error
    // string must not mangle an ordinary one into uselessness.
    const reading = readWorktreeRemote(join(dir, "definitely-missing"));
    expect(reading.error).not.toContain("<redacted>");
  });

  test("the real rungate checkout reads as the repo this run targets", () => {
    // The positive control over live state: without it every case above is
    // satisfied by a reader that always errors.
    //
    // The expected side is the repo this project DECLARES, read from its own
    // config — not the fixture above, and not a literal. Two independent
    // sources: `git config --get remote.origin.url` and a hand-maintained
    // JSON field. Asserting they agree is the whole value of the case, and
    // it is what a literal cannot do. When the repository was renamed to
    // `hornjason/rungate` on 2026-10-28 the remote moved and the config did
    // not; a hardcoded expectation went red naming only itself, which reads
    // as "the test is stale" rather than "the config is".
    //
    // Proved able to fail: setting `repo` in `.claude/rungate/config.json`
    // to `hornjason/elsewhere` reddens this case and nothing else in the file.
    const declared = loadRungateConfig(REPO_ROOT).repo ?? null;
    expect(declared, "the project declares no `repo` to compare against").toBeTruthy();
    const reading = readWorktreeRemote(REPO_ROOT);
    expect(reading.error, reading.error || "").toBeNull();
    expect(repoSlug(reading.url)).toBe(declared);
  });
});
