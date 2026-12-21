/**
 * #1413: a lock an agent can take without a coordinator.
 *
 * The issue's acceptance has three parts and this file carries all three:
 * one command answers whether a path has a live writer; a negative control
 * replays the sequence that motivated it and shows the mechanism orders it;
 * and the population the check covers is stated rather than implied.
 *
 * The reading that shaped the design, from the issue's own measurements:
 * detection is non-viable here. `find -newermt` silently matches nothing on
 * this platform, and `git worktree add` bumps every mtime, so a sweep over
 * 233 worktrees reported 36,939 "recently edited" files. Every accurate
 * instrument — `gh pr list`, `closingIssuesReferences`, the tracker —
 * describes PUSHED state, and the dangerous window is before the push. So
 * the signal must be written by the writer, and the cases below are about a
 * declaration rather than about the disk.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join } from "path";

import {
  FILE_CLAIMS_CONTROL_KEY,
  FILE_CLAIMS_DIR,
  allClaims,
  claimCovers,
  claimFilePath,
  missingClaimLines,
  missingPaths,
  syncRemedy,
  contention,
  liveClaims,
  ownerState,
  readClaimFiles,
  readFileClaims,
  type FileClaim,
  type PullState,
} from "../lib/file-claims";
import { underPrefix } from "../lib/repo-path";
import { readHoldLabels } from "../lib/config-readers";
import { withoutHeldLabels } from "../lib/board-ready-rule";
import { pruneClaims, readRegistry, repoSlug } from "../scripts/claim-files";

const REPO = join(import.meta.dir, "..");
const PAIR = ["lib/scaffold/ai-review-step.ts", ".github/workflows/ai-review.yml"];

const store = (claims: unknown[]) => JSON.stringify({ [FILE_CLAIMS_CONTROL_KEY]: claims });
/** The claim files of a working tree, as the reader takes them. */
const readTree = (dir: string) => {
  const d = join(dir, FILE_CLAIMS_DIR);
  if (!existsSync(d)) return readClaimFiles(null);
  return readClaimFiles(
    readdirSync(d)
      .sort()
      .map(n => ({ path: `${FILE_CLAIMS_DIR}/${n}`, raw: readFileSync(join(d, n), "utf-8") })),
  );
};
/** A scratch git repo with an identity, hooks and global config out of the way. */
const gitIn = (dir: string, ...a: string[]) =>
  spawnSync("git", ["-C", dir, ...a], {
    encoding: "utf-8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
const claim = (owner: string, paths: string[], over: Partial<FileClaim> = {}): FileClaim => ({
  owner,
  paths,
  ...over,
});

describe("#1413: three readings, and an unreadable registry is not an empty one", () => {
  test("a registry that declares nothing is READ, not absent", () => {
    // The distinction this mechanism turns on. "Nobody holds anything" is a
    // fact a registry can state; "there is no registry" is a different one,
    // and a caller that collapsed them would report free under both.
    const r = readFileClaims(store([]));
    expect(r.status).toBe("read");
    expect(r.claims).toEqual([]);
  });

  test("no registry at all is ABSENT, and says so", () => {
    const r = readFileClaims(null);
    expect(r.status).toBe("absent");
    expect(r.reason).toBeDefined();
  });

  test("`{}` is UNREADABLE, because it cannot be told from a file that lost its contents", () => {
    const r = readFileClaims("{}");
    expect(r.status).toBe("unreadable");
    expect(r.reason, "the control key is not named in the refusal").toContain(
      FILE_CLAIMS_CONTROL_KEY,
    );
  });

  test.each([
    ["not JSON at all", "{nope", "not JSON"],
    ["an array rather than a store", "[]", "not an object"],
    ["a non-array under the key", `{"${FILE_CLAIMS_CONTROL_KEY}":{}}`, "not an array"],
  ])("UNREADABLE: %s", (_label, raw, fragment) => {
    const r = readFileClaims(raw);
    expect(r.status).toBe("unreadable");
    expect(r.reason).toContain(fragment);
  });

  test.each([
    ["an entry that is not an object", [42], "is not an object"],
    ["no owner", [{ paths: ["a"] }], "has no owner"],
    ["an empty owner", [{ owner: "   ", paths: ["a"] }], "has no owner"],
    ["no paths", [{ owner: "b" }], "claims no paths"],
    ["an empty path list", [{ owner: "b", paths: [] }], "claims no paths"],
    ["a non-string path", [{ owner: "b", paths: [7] }], "is not a path"],
    ["an absolute path", [{ owner: "b", paths: ["/etc/passwd"] }], "is absolute"],
    ["a path escaping the repo", [{ owner: "b", paths: ["../x"] }], "escapes the repository"],
    ["a whole-repo dot path", [{ owner: "b", paths: ["."] }], "cannot be matched"],
    ["a ./ path", [{ owner: "b", paths: ["./"] }], "cannot be matched"],
    ["a quoted path", [{ owner: "b", paths: ['"lib/x.ts"'] }], "cannot be matched"],
    ["a non-integer issue", [{ owner: "b", paths: ["a"], issue: "7" }], "non-integer issue"],
  ])("one bad entry refuses the WHOLE store: %s", (_label, claims, fragment) => {
    // Dropping the entry instead would release a lock silently, which is the
    // one failure this file must not have.
    const r = readFileClaims(store(claims));
    expect(r.status).toBe("unreadable");
    expect(r.reason).toContain(fragment);
    expect(r.claims, "a refused store handed back claims anyway").toEqual([]);
  });

  test("CONTROL: a well-formed store with every optional field reads clean", () => {
    // Without this the nine rows above are satisfied by a reader that refuses
    // everything, which would also report every file held forever.
    const r = readFileClaims(
      store([{ owner: "rg/x", paths: ["lib/a.ts", "test/"], issue: 1413, note: "why" }]),
    );
    expect(r.status).toBe("read");
    expect(r.claims).toHaveLength(1);
    expect(r.claims[0].issue).toBe(1413);
  });
});

describe("#1413: a directory claims what is beneath it, and nothing else", () => {
  test.each([
    ["the file itself", "lib/a.ts", "lib/a.ts", true],
    ["a directory covers a child", "lib", "lib/a.ts", true],
    ["a trailing slash is the same claim", "lib/", "lib/a.ts", true],
    ["a directory covers a grandchild", "lib", "lib/deep/a.ts", true],
    ["a prefix that is not a path boundary does NOT match", "lib", "library/a.ts", false],
    ["a sibling is not covered", "lib/a.ts", "lib/b.ts", false],
    // A checked directory that holds a claimed file is contended (ai-review round 4).
    ["the parent of a claimed file is contended", "lib/a.ts", "lib", true],
    // The rows that were missing, and the reason the suite was green while
    // three contended paths read FREE (#1436 review). Every fixture above is
    // already normalised, because that is how anybody writes a fixture by
    // hand — so none of them can tell a rule that normalises from one that
    // does not. These are what a CALLER produces: `./` is what tab-completion
    // hands you, the case is what a case-insensitive filesystem hands you,
    // and the backslash is what a Windows-shaped tool hands you.
    ["a leading ./ is the same path", "lib", "./lib/a.ts", true],
    ["case does not free a held file", "lib", "Lib/a.ts", true],
    ["a backslash separator is the same path", "lib", "lib\\a.ts", true],
    // These two are DOCUMENTATION, not witnesses, and saying so is the
    // point: `lib/./a.ts` and `lib/sub/../a.ts` both satisfy a bare
    // `startsWith("lib/")`, so they are green under the rule this swap
    // removed as well as under the one it installs. Predicting 7 reds for
    // the mutation below and measuring 5 is how that surfaced. They state
    // intent; the four rows above are what would catch a regression.
    ["a redundant segment is the same path", "lib", "lib/./a.ts", true],
    ["an interior .. resolves before the comparison", "lib", "lib/sub/../a.ts", true],
    // And the direction the swap must NOT have loosened: a `..` that leaves
    // the repository is not a repository-relative path and is refused rather
    // than clamped, so it cannot be spelled into a claim it is not under.
    ["a path escaping the root is not covered", "lib", "../lib/a.ts", false],
    // A leading `/` is STRIPPED, so this reads as covered. That is the safe
    // direction and it is asserted rather than tolerated: for a claim check
    // the costly error is reporting a held file FREE, so a spelling that
    // cannot be resolved should land on "contended". `..` is the opposite
    // case — it names something outside the repository, so there is no file
    // here for a claim to be about, and inventing one would be the error.
    ["a leading slash is stripped, and covered is the safe answer", "lib", "/lib/a.ts", true],
    ["an absolute path elsewhere is still not covered", "lib", "/etc/passwd", false],
  ])("%s", (_label, claimed, path, want) => {
    expect(claimCovers(claimed, path)).toBe(want);
  });

  test("claimCovers IS underPrefix, so there is one decider and not two", () => {
    // The binding, not a restatement. `claimCovers` used to be its own
    // four-line `startsWith` and agreed with `underPrefix` on every fixture
    // above the new rows — two deciders answering one question, which no
    // behavioural test over hand-written paths could separate. Asserting
    // agreement over the ADVERSARIAL set is what makes the delegation
    // checkable: reintroduce a local rule and these disagree.
    //
    // Measured — reinstating the four-line `startsWith` turns 5 red: the
    // `./`, case, backslash and leading-slash rows above, and this one.
    const claimed = "lib";
    for (const path of [
      "lib/a.ts",
      "./lib/a.ts",
      "Lib/a.ts",
      "lib\\a.ts",
      "library/a.ts",
      "../lib/a.ts",
      "/lib/a.ts",
      "lib/sub/../a.ts",
    ]) {
      expect(claimCovers(claimed, path), `disagreed about ${JSON.stringify(path)}`).toBe(
        underPrefix(path, claimed),
      );
    }
  });
});

describe("#1413: liveness is resolved from git, never trusted from the file", () => {
  const claims = [
    claim("rg/merged-and-forgotten", PAIR, { issue: 1 }),
    claim("rg/still-working", PAIR, { issue: 2 }),
  ];

  test("a claim whose owner branch is gone holds nothing", () => {
    // `.claude/rules/parallel-sessions.md`: a block nobody prunes is headroom
    // nobody can use. Here it would be worse — a file nobody may ever work on
    // again, on the say-so of a branch that merged days ago.
    const live = new Set(["rg/still-working"]);
    const held = liveClaims(claims, PAIR[0], live);
    expect(held.map(c => c.owner)).toEqual(["rg/still-working"]);
  });

  test("the dead claim is still READABLE, so a report can say it is dead", () => {
    // Filtering it out of the data as well as out of the decision would make
    // "free, and here is the stale entry you should prune" unsayable.
    expect(allClaims(claims, PAIR[0]).map(c => c.owner)).toEqual([
      "rg/merged-and-forgotten",
      "rg/still-working",
    ]);
  });

  test("CONTROL: with every owner live, both claims hold", () => {
    const live = new Set(["rg/merged-and-forgotten", "rg/still-working"]);
    expect(liveClaims(claims, PAIR[0], live)).toHaveLength(2);
  });

  test("CONTROL: with no owner live, the same paths are free", () => {
    // The discrimination. A `liveClaims` that ignored its third argument
    // passes the first case above and fails here.
    expect(liveClaims(claims, PAIR[0], new Set())).toEqual([]);
  });
});

/**
 * The negative control the issue asks for: replay the sequence that motivated
 * it, and show the mechanism orders it.
 *
 * #1351, #1386, #1379, #1369 and #1370 all edited the generated pair on
 * 2026-10-23. #1370 went DIRTY five times in three hours, #1387 rebased four
 * times, and every conflict was the same file with the same three-step
 * resolution. Replayed here as the five branches arriving one after another.
 */
describe("#1413: the five PRs that motivated this are serialised, not merged together", () => {
  const SEQUENCE: [string, number][] = [
    ["rg/1351-shell-parity", 1351],
    ["rg/1386-bot-login", 1386],
    ["rg/1379-path-resolve", 1379],
    ["rg/1369-pagination", 1369],
    ["rg/1370-ledger-pages", 1370],
  ];

  test("each arrival after the first is told the pair has a live writer", () => {
    const held: FileClaim[] = [];
    const seen: string[] = [];
    for (const [owner, issue] of SEQUENCE) {
      const live = new Set(held.map(c => c.owner));
      const hits = contention(held, PAIR, live);
      seen.push(hits.size === 0 ? `${owner}: free` : `${owner}: HELD by ${[...hits.values()][0][0].owner}`);
      // Only the agent told "free" starts work, so only it declares.
      if (hits.size === 0) held.push(claim(owner, PAIR, { issue }));
    }
    expect(seen).toEqual([
      "rg/1351-shell-parity: free",
      "rg/1386-bot-login: HELD by rg/1351-shell-parity",
      "rg/1379-path-resolve: HELD by rg/1351-shell-parity",
      "rg/1369-pagination: HELD by rg/1351-shell-parity",
      "rg/1370-ledger-pages: HELD by rg/1351-shell-parity",
    ]);
    expect(held, "more than one branch was allowed into the pair").toHaveLength(1);
  });

  test("and the queue drains in order as each one merges", () => {
    // The other half. A mechanism that serialises by never letting anybody in
    // satisfies the case above, and this is what tells them apart.
    let held: FileClaim[] = [];
    const order: string[] = [];
    for (const [owner, issue] of SEQUENCE) {
      const live = new Set(held.map(c => c.owner));
      if (contention(held, PAIR, live).size === 0) {
        held.push(claim(owner, PAIR, { issue }));
        order.push(owner);
        held = []; // merged, branch gone, claim released
      }
    }
    expect(order).toEqual(SEQUENCE.map(([o]) => o));
  });

  test("a branch claiming a DIFFERENT file is not blocked by the pair's writer", () => {
    // The population statement, as a case. This serialises the paths that are
    // declared and nothing else; it is not a global lock on the repository.
    const held = [claim("rg/1351-shell-parity", PAIR, { issue: 1351 })];
    const live = new Set(["rg/1351-shell-parity"]);
    expect(contention(held, ["lib/ai-review-rounds.ts"], live).size).toBe(0);
    expect(contention(held, PAIR, live).size).toBe(2);
  });
});

/**
 * Liveness, and the two git-only rules that were wrong before this one.
 *
 * This repository squash-merges and `RUNGATE_BRANCH_CLEANUP` is deliberately
 * unset, so merged refs are never deleted. Any rule that reads a merged
 * branch as live therefore makes its claim IMMORTAL — the registry holds
 * every interesting file on behalf of branches that landed last week, and a
 * lock nobody can release is one people route around.
 *
 * **Rule 1, ancestry.** `git merge-base --is-ancestor` and `git branch -r
 * --no-merged` compare commits, and a squash commit is a new object. Both
 * report every merged branch unmerged forever. `rg/1168-eviction-note` merged
 * at 17:43 on 2026-10-23 and `--no-merged` still listed it.
 *
 * **Rule 2, subjects.** "Every subject the branch carries ahead of the base
 * also appears among the base's subjects." True for a SINGLE-commit pull
 * request, whose squash subject is the commit subject plus ` (#N)`. False for
 * every other one: GitHub's squash subject for a multi-commit branch is the
 * PULL REQUEST TITLE, and the commit subjects go into the squash BODY as `* `
 * bullets, where `git log --format=%s` cannot see them. Read directly off
 * `72e3012361e5`, the squash of the two-commit #1438 — subject
 * `the scratch exemption … not one (#1438)`, and the second commit's subject
 * `use .match, not .exec: …` present only in the body.
 *
 * That rule passed review on a battery of five branches. Four were
 * single-commit and the fifth was open, so not one row could discriminate —
 * the sample had no case the mutation could move. Re-measured against the 15
 * most recently merged pull requests, all of them merged, so `landed=true` is
 * the right answer for all 15:
 *
 * | population                         | rule 2 says landed |
 * |------------------------------------|--------------------|
 * | 11 multi-commit, refs surviving    | 0 of 11            |
 * | 1 single-commit, ref surviving     | 1 of 1             |
 * | 3 single-commit, refs deleted      | not measurable     |
 *
 * **11 of 12 wrong, every one in the fail-open direction.**
 *
 * So liveness is asked of the tracker, where a pull request's state is a fact
 * somebody recorded rather than a shape inferred from a graph squashing has
 * already flattened. The rows below are the five states of
 * {@link ownerState}; each is reachable, and the two UNMEASURED ones are the
 * reason it does not return a boolean.
 */
describe("#1413: liveness comes from the tracker, not from the commit graph", () => {
  const OPEN: PullState[] = [{ number: 1420, state: "OPEN" }];
  const MERGED: PullState[] = [{ number: 1399, state: "MERGED" }];

  test("an open pull request is LIVE, and says which", () => {
    const r = ownerState(OPEN, true, true);
    expect(r.state).toBe("live");
    expect(r.why).toContain("#1420");
  });

  test("a DRAFT pull request is live — gh reports a draft as OPEN", () => {
    expect(ownerState([{ number: 7, state: "OPEN" }], true, true).state).toBe("live");
  });

  test("merged is LANDED even though the branch ref is still on the remote", () => {
    // The whole defect in one row. Both earlier rules answered "live" here,
    // and `refExists: true` is the normal state because refs are never
    // deleted in this project.
    expect(ownerState(MERGED, true, true).state).toBe("landed");
  });

  test("a multi-commit merge is LANDED — the case rule 2 got wrong 11 times", () => {
    // #1438: two commits, squash subject is the PR title, so neither commit
    // subject appears in `git log --format=%s origin/main`. The tracker does
    // not care how many commits there were.
    expect(ownerState([{ number: 1438, state: "MERGED" }], true, true).state).toBe("landed");
  });

  test("a CLOSED pull request is landed too — nobody is writing either way", () => {
    expect(ownerState([{ number: 9, state: "CLOSED" }], true, true).state).toBe("landed");
  });

  test("a merged branch pushed AGAIN (ref tip is not the merged head) is LIVE", () => {
    // ai-review rounds 1-3: the ref exists for merged branches too, so only the tip tells them apart.
    const merged: PullState[] = [{ number: 5, state: "MERGED", headRefOid: "aaa" }];
    expect(ownerState(merged, true, true, "bbb").state).toBe("live");
    expect(ownerState(merged, true, true, "aaa").state).toBe("landed");
    // a tip nobody read is not a branch that moved
    expect(ownerState(merged, true, true, null).state).toBe("landed");
    // a matching tip from refs nobody refreshed proves nothing: the remote may have moved on
    expect(ownerState(merged, true, false, "aaa").state).toBe("unmeasured");
    // a deleted ref has no tip to compare
    expect(ownerState(merged, false, true, null).state).toBe("landed");
    // a ref this tree never fetched is not a deleted one (--no-fetch, ai-review round 6)
    expect(ownerState(merged, false, false, null).state).toBe("unmeasured");
  });

  test("one open among several closed keeps the owner live", () => {
    const r = ownerState(
      [{ number: 9, state: "CLOSED" }, { number: 10, state: "OPEN" }, { number: 11, state: "MERGED" }],
      true,
      true,
    );
    expect(r.state).toBe("live");
    expect(r.why).toContain("#10");
  });

  test("pushed with no pull request yet is LIVE — the earliest moment a claim matters", () => {
    expect(ownerState([], true, true).state).toBe("live");
  });

  test("#4504: pushed with no pull request and every issue closed is LANDED; open or unread stays LIVE", () => {
    const closed = ownerState([], true, true, "aaa", true);
    expect(closed.state).toBe("landed");
    expect(closed.why).toBe("branch never opened a pull request and its issue is closed");
    expect(ownerState([], true, true, "aaa", false).state).toBe("live"); // open
    expect(ownerState([], true, true, "aaa", null).state).toBe("live"); // not read / no issue
    // A pull request decides first: an open one keeps a closed issue's owner live.
    expect(ownerState([{ number: 5, state: "OPEN" }], true, true, "aaa", true).state).toBe("live");
    // An unread tracker is still UNMEASURED, whatever the issue says.
    expect(ownerState(null, true, true, "aaa", true).state).toBe("unmeasured");
  });

  test("no pull request and no ref, refs refreshed, is LANDED", () => {
    expect(ownerState([], false, true).state).toBe("landed");
  });

  test("no pull request and no ref WITHOUT a refresh is UNMEASURED, never landed", () => {
    // A branch nobody fetched and a branch somebody deleted look identical.
    const r = ownerState([], false, false);
    expect(r.state).toBe("unmeasured");
    expect(r.why).toContain("refreshed");
  });

  test("an unread tracker is UNMEASURED, and is not an empty one", () => {
    // `null` vs `[]`. If these collapsed, a `gh` outage would report every
    // claimed file free — the one fail-open this mechanism must not have.
    expect(ownerState(null, true, true).state).toBe("unmeasured");
    expect(ownerState(null, false, true).state).toBe("unmeasured");
    expect(ownerState([], true, true).state).not.toBe("unmeasured");
  });

  test("CONTROL: refExists only decides when the tracker reports no pull request", () => {
    // If the ref reading leaked into the pull-request cases, the merged row
    // above would answer live again and the fix would be inert.
    for (const refExists of [true, false]) {
      for (const refreshed of [true, false]) {
        expect(ownerState(OPEN, refExists, refreshed).state).toBe("live");
        // an unrefreshed missing ref is not a deleted one (ai-review round 6)
        expect(ownerState(MERGED, refExists, refreshed).state).toBe(!refExists && !refreshed ? "unmeasured" : "landed");
      }
    }
  });
});

describe("#1413: the repository is parsed from origin, never assumed", () => {
  test("both GitHub remote spellings resolve to the same slug", () => {
    expect(repoSlug("git@github.com:hornjason/pai-harness.git")).toBe("hornjason/pai-harness");
    expect(repoSlug("https://github.com/hornjason/pai-harness.git")).toBe("hornjason/pai-harness");
    expect(repoSlug("https://github.com/hornjason/pai-harness")).toBe("hornjason/pai-harness");
    expect(repoSlug("https://github.com/hornjason/pai-harness/\n")).toBe("hornjason/pai-harness");
  });

  test("ssh:// and a bare git@ host both resolve", () => {
    expect(repoSlug("ssh://git@github.com/hornjason/pai-harness.git")).toBe("hornjason/pai-harness");
    expect(repoSlug("github.com:hornjason/pai-harness.git")).toBe("hornjason/pai-harness");
  });

  test("a non-GitHub remote is null, not a guess", () => {
    // A slug guessed off the wrong host would make `gh` answer "no pull
    // request" with total confidence, which reads as landed.
    expect(repoSlug("https://gitlab.com/x/y.git")).toBeNull();
    expect(repoSlug("/Users/jhorn/Projects/some-local-clone")).toBeNull();
    expect(repoSlug("")).toBeNull();
    expect(repoSlug("   ")).toBeNull();
  });

  /**
   * The host is COMPARED, not pattern-matched.
   *
   * Raised by a push review on PR #1436. The first version of `repoSlug`
   * was unanchored, so `github.com` anywhere in the URL satisfied it. The
   * slug is the key a file claim is recorded and released under, so two
   * remotes resolving to one slug is two projects sharing a lock namespace
   * — a lock released on a key its holder never took.
   *
   * The two rows that ALREADY returned null are here on purpose. Without
   * them a later rewrite can lose that behaviour silently, which is the
   * same reason `test/census-routing.test.ts` keeps its non-firing paths.
   */
  test.each([
    ["https://gitlab.com/github.com/org/repo.git", "a github.com PATH SEGMENT on another host"],
    ["https://mygithub.com/org/repo.git", "a host whose name merely ends in github.com"],
    ["https://github.com@evil.com/org/repo.git", "github.com as USERINFO, not the host"],
    ["https://github.com./org/repo.git", "a trailing dot makes it a different host"],
    ["git@gitlab.com:org/repo.git", "the scp-like form on another host"],
    ["https://notgithub.com/org/repo.git", "a host with github.com as a suffix of one label"],
  ])("%s is null — %s", url => {
    expect(repoSlug(url)).toBeNull();
  });
});

/**
 * The writer cannot produce a store the reader refuses.
 *
 * Raised by the AI review on PR #1436. `--claim` built an entry and wrote it
 * with no validation, so `--claim /etc/passwd` would have written an absolute
 * path — and since one bad entry refuses the WHOLE store, that single
 * careless claim makes every path read UNMEASURED for every other session.
 * The writer could brick the lock for everybody.
 *
 * Driven through the real script rather than the helper, because the defect
 * was in the path from argv to disk and a case calling `writeStore` directly
 * would not have covered the thing that was wrong.
 */
describe("#1413: --claim refuses to write a registry the reader cannot read", () => {
  const run = (dir: string, ...args: string[]) =>
    spawnSync("bun", [join(REPO, "scripts", "claim-files.ts"), "--project", dir, ...args], {
      encoding: "utf-8",
    });

  test("an absolute path is refused and NOTHING is written", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg1413-"));
    try {
      const r = run(dir, "--claim", "/etc/passwd", "--owner", "rg/x");
      expect(r.status, r.stdout).not.toBe(0);
      expect(r.stdout).toContain("refusing to write");
      expect(
        existsSync(join(dir, claimFilePath("rg/x"))),
        "a refused claim left a claim file behind anyway",
      ).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a path escaping the repository is refused the same way", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg1413-"));
    try {
      const r = run(dir, "--claim", "../elsewhere/x.ts", "--owner", "rg/x");
      expect(r.status).not.toBe(0);
      expect(existsSync(join(dir, claimFilePath("rg/x")))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CONTROL: an ordinary claim IS written, and reads back", () => {
    // Without this the two rows above are satisfied by a `--claim` that
    // refuses everything, which is a lock nobody can take.
    const dir = mkdtempSync(join(tmpdir(), "rg1413-"));
    try {
      const r = run(dir, "--claim", "lib/a.ts", "--owner", "rg/x", "--issue", "1413");
      expect(r.status, r.stdout).toBe(0);
      const back = readTree(dir);
      expect(back.status).toBe("read");
      expect(back.claims).toEqual([{ owner: "rg/x", paths: ["lib/a.ts"], issue: 1413 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a second claim by the same owner MERGES into the first (#4432)", () => {
    // Still one row per owner (two rows for one branch would both have to be
    // released), but the row keeps the paths the first call claimed: a
    // replace silently uncovered files the branch was still writing.
    const dir = mkdtempSync(join(tmpdir(), "rg1413-"));
    try {
      run(dir, "--claim", "lib/a.ts", "--owner", "rg/x");
      const r = run(dir, "--claim", "lib/b.ts", "--owner", "rg/x");
      expect(r.stdout).toContain("claimed 1 new path(s) for rg/x (2 in the claim; kept lib/a.ts)");
      const back = readTree(dir);
      if (back.status !== "read") throw new Error(back.reason);
      expect(back.claims).toHaveLength(1);
      expect(back.claims[0].paths).toEqual(["lib/a.ts", "lib/b.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("claiming a path twice reads it once and says 0 new (#4432)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg1413-"));
    try {
      run(dir, "--claim", "lib/a.ts", "--owner", "rg/x");
      const r = run(dir, "--claim", "lib/a.ts", "--owner", "rg/x");
      expect(r.stdout).toContain("claimed 0 new path(s) for rg/x (1 in the claim; kept lib/a.ts)");
      const back = readTree(dir);
      if (back.status !== "read") throw new Error(back.reason);
      expect(back.claims[0].paths).toEqual(["lib/a.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a first claim keeps its old output and a later --issue replaces, none keeps (#4432)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg1413-"));
    try {
      const first = run(dir, "--claim", "lib/a.ts", "--owner", "rg/x", "--issue", "1", "--note", "n1");
      expect(first.stdout).toContain("claimed 1 path(s) for rg/x.");
      run(dir, "--claim", "lib/b.ts", "--owner", "rg/x", "--issue", "2");
      let back = readTree(dir);
      if (back.status !== "read") throw new Error(back.reason);
      expect(back.claims[0].issue).toBe(2);
      expect(back.claims[0].note).toBe("n1");
      run(dir, "--claim", "lib/c.ts", "--owner", "rg/x");
      back = readTree(dir);
      if (back.status !== "read") throw new Error(back.reason);
      expect(back.claims[0].issue).toBe(2);
      expect(back.claims[0].paths).toEqual(["lib/a.ts", "lib/b.ts", "lib/c.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unreadable existing claim file refuses and is left byte-for-byte (#4432)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg1413-"));
    try {
      mkdirSync(join(dir, FILE_CLAIMS_DIR), { recursive: true });
      const file = join(dir, claimFilePath("rg/x"));
      const garbage = "{ not json";
      writeFileSync(file, garbage);
      const r = run(dir, "--claim", "lib/b.ts", "--owner", "rg/x");
      expect(r.status).not.toBe(0);
      expect(r.stderr + r.stdout).toContain("cannot be read");
      expect(readFileSync(file, "utf-8")).toBe(garbage);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * An owner whose ref this worktree has never seen must not read as free.
 *
 * Raised as CRITICAL by the AI review on PR #1436, round 2. `origin/<owner>`
 * is a local remote-tracking ref, and the first version fetched only the
 * default branch — so a peer's branch this worktree had never fetched failed
 * `rev-parse` and fell straight through to "ref gone: holds nothing". A
 * fresh worktree has fetched almost nothing, and a fresh worktree is exactly
 * the state an agent is in when it asks the question, so the common case
 * reported FREE on a file somebody was actively writing.
 *
 * A branch nobody fetched and a branch somebody deleted look identical from
 * here. Only one of them is safe to call free, so without a refresh the
 * answer is UNMEASURED and `--check` refuses.
 */
describe("#1413: an owner this worktree cannot resolve is UNMEASURED, never free", () => {
  /** A repo with a registry on a local branch, and no remote at all. */
  function fixture(claims: unknown[]): string {
    const dir = mkdtempSync(join(tmpdir(), "rg1413-live-"));
    const g = (...a: string[]) => gitIn(dir, ...a);
    g("init", "-q", "-b", "trunk", ".");
    g("config", "user.email", "t@t");
    g("config", "user.name", "t");
    // An empty registry is no claim files, which git cannot hold as a directory.
    writeFileSync(join(dir, "README.md"), "a repo\n");
    for (const c of claims as FileClaim[]) {
      mkdirSync(join(dir, FILE_CLAIMS_DIR), { recursive: true });
      writeFileSync(join(dir, claimFilePath(c.owner)), `${JSON.stringify({ [FILE_CLAIMS_CONTROL_KEY]: [c] }, null, 2)}\n`);
    }
    g("add", "-A");
    g("commit", "-q", "-m", "registry");
    return dir;
  }

  const check = (dir: string, ...args: string[]) =>
    spawnSync(
      "bun",
      [join(REPO, "scripts", "claim-files.ts"), "--project", dir, "--ref", "trunk", ...args],
      { encoding: "utf-8" },
    );

  test("#3654: a branch with no file of its own never drops the default branch's claim for that owner", () => {
    const dir = fixture([{ owner: "rg/rel", paths: ["lib/r.ts"] }]);
    try {
      const g = (...a: string[]) => gitIn(dir, ...a);
      expect(readRegistry(dir, "trunk").claims.map(c => c.owner)).toEqual(["rg/rel"]);
      g("checkout", "-q", "-b", "rg/rel");
      g("rm", "-q", claimFilePath("rg/rel"));
      g("commit", "-q", "-m", "release");
      g("update-ref", "refs/remotes/origin/rg/rel", "HEAD");
      g("checkout", "-q", "trunk");
      // A branch cut before the claim was committed on trunk looks the same as one that released
      // it; a wrong "held" is the safe error, a wrong "free" is not.
      expect(readRegistry(dir, "trunk").claims.map(c => c.owner)).toEqual(["rg/rel"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3654: --claim with an owner that is not the current branch is refused (nobody could read it)", () => {
    const dir = fixture([]);
    try {
      gitIn(dir, "checkout", "-q", "-b", "w/bar");
      const r = spawnSync(
        "bun",
        [join(REPO, "scripts", "claim-files.ts"), "--project", dir, "--claim", "lib/x.ts", "--owner", "rg/foo", "--no-fetch"],
        { encoding: "utf-8" },
      );
      expect(r.status).not.toBe(0);
      expect(r.stdout).toContain("is not this branch (w/bar)");
      expect(existsSync(join(dir, claimFilePath("rg/foo")))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3654: a fetch that was asked for and failed refuses, rather than reading stale refs as free", () => {
    const dir = fixture([]);
    try {
      const r = check(dir, "--check", "lib/a.ts"); // no remote, so `git fetch origin` fails
      expect(r.status).not.toBe(0);
      expect(r.stdout).toContain("UNMEASURED: git fetch origin failed");
      // the explicit opt-out still reads
      expect(check(dir, "--check", "lib/a.ts", "--no-fetch").stdout).not.toContain("fetch origin failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3654: a claim pushed on its owner's branch is read before that branch merges", () => {
    // ai-review rounds 1-3: only the default branch was read, so an unmerged claim read free.
    const dir = fixture([]);
    try {
      const g = (...a: string[]) => gitIn(dir, ...a);
      g("checkout", "-q", "-b", "rg/pending");
      mkdirSync(join(dir, FILE_CLAIMS_DIR), { recursive: true });
      writeFileSync(
        join(dir, claimFilePath("rg/pending")),
        JSON.stringify({ [FILE_CLAIMS_CONTROL_KEY]: [{ owner: "rg/pending", paths: ["lib/p.ts"] }] }),
      );
      g("add", "-A");
      g("commit", "-q", "-m", "claim");
      g("update-ref", "refs/remotes/origin/rg/pending", "HEAD");
      g("checkout", "-q", "trunk");
      const reading = readRegistry(dir, "trunk");
      expect(reading.status).toBe("read");
      expect(reading.claims.map(c => c.owner)).toEqual(["rg/pending"]);
      // break it: a branch file naming another owner refuses the whole reading
      g("checkout", "-q", "rg/pending");
      writeFileSync(
        join(dir, claimFilePath("rg/pending")),
        JSON.stringify({ [FILE_CLAIMS_CONTROL_KEY]: [{ owner: "rg/other", paths: ["lib/p.ts"] }] }),
      );
      g("commit", "-q", "-a", "-m", "bad");
      g("update-ref", "refs/remotes/origin/rg/pending", "HEAD");
      expect(readRegistry(dir, "trunk").status).toBe("unreadable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3654: --check run from a subdirectory still reads the registry at the repo root", () => {
    // `ls-tree` without --full-tree lists relative to the cwd, so from lib/ the
    // directory was "absent" and every path read free.
    const dir = fixture([{ owner: "rg/never-fetched", paths: ["lib/a.ts"], issue: 3654 }]);
    try {
      mkdirSync(join(dir, "lib"));
      const r = check(join(dir, "lib"), "--check", "lib/a.ts", "--no-fetch");
      expect(r.stdout, "run from a subdirectory the registry read as absent, which reads free").not.toContain(
        "there is no registry",
      );
      expect(r.stdout).toContain("rg/never-fetched");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--check REFUSES when the claimed owner's ref is not in this worktree", () => {
    const dir = fixture([{ owner: "rg/never-fetched", paths: ["lib/a.ts"], issue: 1413 }]);
    try {
      const r = check(dir, "--check", "lib/a.ts", "--no-fetch");
      expect(r.stdout, "a claim on an unresolvable owner reported free").toContain("UNMEASURED");
      expect(r.stdout).toContain("rg/never-fetched");
      expect(r.status, "an unmeasured owner exited 0, which reads as free").not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--list marks it `?`, not DEAD", () => {
    // DEAD invites the next agent to prune a live lock, and the prune is the
    // irreversible half.
    const dir = fixture([{ owner: "rg/never-fetched", paths: ["lib/a.ts"] }]);
    try {
      const r = check(dir, "--list", "--no-fetch");
      expect(r.stdout).toContain("?");
      expect(r.stdout, "an unresolvable owner was reported DEAD").not.toContain("DEAD");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CONTROL: a path no claim covers is still free in the same repo", () => {
    // The discrimination. A `--check` that refused everything would pass both
    // rows above and be useless, and this is what tells them apart.
    const dir = fixture([{ owner: "rg/never-fetched", paths: ["lib/a.ts"] }]);
    try {
      const r = check(dir, "--check", "lib/elsewhere.ts", "--no-fetch");
      expect(r.status, r.stdout).toBe(0);
      expect(r.stdout).toContain("free");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CONTROL: an empty registry in the same repo reads free, not UNMEASURED", () => {
    const dir = fixture([]);
    try {
      const r = check(dir, "--check", "lib/a.ts", "--no-fetch");
      expect(r.status, r.stdout).toBe(0);
      expect(r.stdout).toContain("free");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * #1458: the THIRD axis. The two rows above guard an unreadable registry
   * and an unresolvable owner. Nothing guarded the caller's own path, and an
   * unreadable one did not merely fail to match — it went around the
   * `blind` refusal as well, because `allClaims` is `claimCovers` too. So a
   * path this tool cannot read produced no claims, an empty `blind` set, an
   * empty `contention` set, and `free:` with exit 0.
   *
   * These rows run against the SAME fixture and the SAME registry as "--check
   * REFUSES when the claimed owner's ref is not in this worktree" above. That
   * row refuses. Only the spelling of the path differs, which is what makes
   * this a bypass rather than a gap: the refusal exists and the input walks
   * past it.
   *
   * It is reachable by the intended use. `core.quotePath` defaults to true,
   * so `git diff --name-only` emits `"lib/\303\251.ts"` for any non-ASCII
   * filename, and piping a changed-file list into `--check` is what this is
   * for. The bare non-ASCII spelling is unreadable too — `normaliseRepoPath`'s
   * character class is ASCII — so the quoting is not even required.
   */
  test.each([
    ["a git C-quoted path", '"lib/\\303\\251.ts"'],
    ["a bare non-ASCII path", "lib/é.ts"],
    ["a path containing a space", "lib/a b.ts"],
    ["a glob rather than a path", "lib/*.ts"],
  ])("#1458: --check REFUSES rather than reporting free for %s", (_label, path) => {
    const dir = fixture([{ owner: "rg/never-fetched", paths: ["lib"], issue: 1458 }]);
    try {
      const r = check(dir, "--check", path, "--no-fetch");
      // The VERDICT line, anchored — not the word. The refusal's own text
      // says "Not reporting these free", so a bare `toContain("free")`
      // matches the fix as well as the defect and can never go green.
      expect(
        r.stdout,
        `an unreadable path reported free against a registry claiming lib/: ${r.stdout}`,
      ).not.toMatch(/^free:/m);
      expect(r.stdout).toContain("UNMEASURED");
      expect(r.status, "an unreadable path exited 0, which the caller reads as free").not.toBe(0);
      // The refusal has to be about the PATH, and this is what separates the
      // fix from the cheapest wrong one (the fifth shape). Making
      // `claimCovers` return true for an unreadable path also turns these
      // rows green — every unreadable path would then match every claim, the
      // OWNER refusal would fire, and the output would say UMEASURED for the
      // wrong reason while attributing `docs/é.md` to a claim on `lib`.
      // Naming the path and naming no owner is the only reading that can
      // only come from the refusal this adds.
      expect(r.stdout, "the refusal did not name the path it could not read").toContain(path);
      expect(
        r.stdout,
        "an unreadable path was attributed to an owner, which no reading can establish",
      ).not.toContain("rg/never-fetched");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#1458 CONTROL: a readable path against the same registry still answers", () => {
    // Without this the four rows above are satisfied by a `--check` that
    // refuses every input, which would be the cheapest wrong fix and would
    // make the tool useless. One readable path, same fixture: it must reach
    // the owner refusal, which is a DIFFERENT refusal from the new one.
    const dir = fixture([{ owner: "rg/never-fetched", paths: ["lib"], issue: 1458 }]);
    try {
      const r = check(dir, "--check", "lib/a.ts", "--no-fetch");
      expect(r.stdout, "a readable path stopped reaching the owner refusal").toContain(
        "rg/never-fetched",
      );
      expect(r.status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#1458 CONTROL: a readable path nobody claims is still free", () => {
    // And the other direction — the new refusal must not swallow the free
    // answer, or `--check` stops being able to say yes.
    const dir = fixture([{ owner: "rg/never-fetched", paths: ["lib"], issue: 1458 }]);
    try {
      const r = check(dir, "--check", "docs/x.md", "--no-fetch");
      expect(r.status, r.stdout).toBe(0);
      expect(r.stdout).toContain("free");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * A ref that does not resolve is not a ref with no registry on it.
   *
   * Raised as HIGH by the AI review on PR #1436 — the fourth finding on that
   * pull request and the fourth in the fail-open direction. `readFromRemote`
   * classified `git show`'s failure by its MESSAGE, and treated `unknown
   * revision` and `invalid object name` as "the path is not on that ref".
   * Those two mean the REF did not resolve. Measured before the fix:
   *
   *     $ claim-files --check lib/file-claims.ts --ref origin/no-such-ref
   *     free: there is no registry at specs/file-claims.json … yet
   *     exit=0
   *
   * So a typo in `--ref`, or an `origin/main` this worktree had never
   * fetched, reported every path free. The ref is now resolved on its own,
   * which also takes the question off git's wording: what remains to
   * classify is only about the path.
   */
  const refCheck = (dir: string, ref: string) =>
    spawnSync(
      "bun",
      [join(REPO, "scripts", "claim-files.ts"), "--project", dir, "--ref", ref, "--check", "lib/a.ts", "--no-fetch"],
      { encoding: "utf-8" },
    );

  test("a ref that does not resolve is UNMEASURED, never an absent registry", () => {
    const dir = fixture([{ owner: "rg/x", paths: ["lib/a.ts"] }]);
    try {
      const r = refCheck(dir, "no-such-ref-at-all");
      expect(r.stdout, "an unresolvable ref reported the registry absent, which reads free").toContain("UNMEASURED");
      expect(r.stdout).toContain("does not resolve");
      expect(r.status, "exited 0 on a ref it could not read").not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CONTROL: a ref that DOES resolve but carries no registry is free", () => {
    // The discrimination, and the row that stops the fix from becoming "every
    // reading refuses". `trunk~` here is the repository's root commit, which
    // predates `specs/file-claims.json` — a resolvable ref with the file
    // genuinely absent, which is the one case that may read free.
    const dir = mkdtempSync(join(tmpdir(), "rg1413-refctl-"));
    try {
      const g = (...a: string[]) =>
        spawnSync("git", ["-C", dir, ...a], {
          encoding: "utf-8",
          env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
        });
      g("init", "-q", "-b", "trunk", ".");
      g("config", "user.email", "t@t");
      g("config", "user.name", "t");
      writeFileSync(join(dir, "README.md"), "before the registry existed\n");
      g("add", "-A");
      g("commit", "-q", "-m", "no registry yet");

      const r = refCheck(dir, "trunk");
      expect(r.status, r.stdout).toBe(0);
      expect(r.stdout).toContain("there is no registry");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * The class, closed once, instead of five patches to five call sites.
 *
 * The AI review on PR #1436 made this point three times — rounds 5, 6 and 7
 * — and it was right: every round found a new instance of ONE shape, a git
 * or `gh` lookup that could not be resolved defaulting to the safe-looking
 * answer, and each was fixed where it was caught. Five instances: the
 * owner-ref fetch scope, the `writeStore` round trip, the base-ref
 * resolution, the `repoSlug` host anchoring, and `defaultBranch` silently
 * returning "main".
 *
 * So the list of lookups is an EXECUTED census rather than a paragraph. A
 * tenth lookup added later has to join it or redden this row, which is the
 * difference between closing a class and patching its instances.
 *
 * It is a census of the SOURCE because the alternative — one behavioural
 * row per lookup — is what the previous seven rounds already were, and they
 * did not stop the eighth being written. This asks the question the author
 * of the eighth will not think to ask.
 */
describe("#1413: no lookup in claim-files.ts may default to the safe-looking answer", () => {
  const SCRIPT = readFileSync(join(REPO, "scripts", "claim-files.ts"), "utf-8");

  /** Every `git(...)`/`spawnSync` lookup in the file, and its refusal. */
  const LOOKUPS = [
    "defaultBranch",
    "repoSlug",
    "refreshRefs",
    "pullsForBranch",
    "issueState",
    "headsIn",
    "readFromRemote",
    "readRegistry",
    "readLocal",
    "writeStore",
  ] as const;

  test("the audit table names every lookup the file performs", () => {
    // The table is in the file header. If a reader cannot find a lookup in
    // it, the table has stopped being the audit it claims to be.
    for (const name of LOOKUPS) {
      expect(SCRIPT, `the header audit table does not mention ${name}`).toContain(name);
    }
  });

  test("the file starts no process this census does not cover", () => {
    // The census's own population check. Counting the call sites rather than
    // trusting the list: a lookup added through a new `spawnSync` is exactly
    // the case the previous seven rounds missed, and a list nobody bounds is
    // a list that silently stops being complete.
    const spawns = [...SCRIPT.matchAll(/\bspawnSync\(/g)].length;
    expect(
      spawns,
      `claim-files.ts now makes ${spawns} spawnSync calls; the audit table in its header covers 8 ` +
        "(git, gh, git show, rev-parse, gh listing, issue read, branch listing, batch read). Add the new one to the table and to LOOKUPS here, " +
        "and say what it does when it cannot resolve.",
    ).toBe(8);
  });

  test("defaultBranch refuses rather than assuming main", () => {
    // The fifth instance, and the one that proves the audit was not
    // retrospective decoration: it was found by the review at round 7 and
    // fixed as part of writing this census.
    expect(SCRIPT).toContain("origin/HEAD is not set in this tree");
    expect(SCRIPT, "defaultBranch still falls back to a literal main").not.toMatch(
      /return\s+["']main["']\s*;/,
    );
  });

  test("CONTROL: the census can fail — a literal main fallback is detectable", () => {
    // Names what the row above can show. Without this, `not.toMatch` on a
    // pattern that never appears in any version of the file would be green
    // by construction — the seventh shape in checks-must-be-able-to-fail.md.
    const mutated = SCRIPT.replace(
      "  return r.ok && r.out !== \"\" ? r.out.replace(\"refs/remotes/origin/\", \"\") : null;",
      "  return 'main';",
    );
    expect(mutated, "the anchor the mutant replaces is no longer in the file").not.toBe(SCRIPT);
    expect(mutated).toMatch(/return\s+["']main["']\s*;/);
  });
});

describe("#1413: the registry committed in this repository is readable", () => {
  test(".claude/file-claims/ parses and every claim file is usable", () => {
    // The instrument, pointed at the real artifact. A registry that ships
    // unreadable reports every path UNMEASURED and gets ignored within a day.
    const r = readTree(REPO);
    expect(r.status, `the committed registry is ${r.status}: ${r.reason ?? ""}`).toBe("read");
  });

  test("every claimed path exists, or is a directory prefix that does", () => {
    // A claim on a path that was renamed away locks nothing and reads as
    // coverage, which is the `every routed test exists on disk` lesson from
    // test/census-routing.test.ts applied to this registry.
    const r = readTree(REPO);
    if (r.status !== "read") throw new Error(`registry unreadable: ${r.reason}`);
    // `existsSync` (inside `missingClaimLines`), not a size check: a zero-byte file is a path this
    // tree has, and reporting it missing would send someone hunting a rename that never happened.
    // Each line names the command that drops it (#4309), so the remedy is read off the red line.
    const missing = missingClaimLines(r.claims, REPO);
    expect(missing, "a claim names a path this tree does not have").toEqual([]);
  });

  test("CONTROL: the case above can see a path that is not there", () => {
    // Otherwise an empty `missing` means "the registry is clean" and "the
    // check looked at nothing" equally well.
    expect(existsSync(join(REPO, "lib/scaffold/ai-review-step.ts"))).toBe(true);
    expect(existsSync(join(REPO, "lib/scaffold/renamed-away.ts"))).toBe(false);
  });
});

/**
 * #3654: two branches that each add a claim never conflict on the registry.
 *
 * Four workers' final reports on 2026-12-03/04 named the same friction: the
 * registry was one JSON file every claim commit edited at the same lines, so
 * each move of main conflicted every open lane branch on it. The case below is
 * the issue's own: two branches off one main, each running the real
 * `--claim`, merged one after the other. Both claims are there afterwards and
 * git reported no conflict.
 *
 * What was broken to make it fail: pointing `claimFilePath` at one shared path
 * puts both claims in one file and the second merge conflicts (the CONTROL
 * below does the same thing with a single-file store, so the case is seen to
 * be able to fail).
 */
describe("#3654: one file per claim, so two claiming branches merge cleanly", () => {
  const claim = (dir: string, owner: string, path: string) =>
    spawnSync(
      "bun",
      [join(REPO, "scripts", "claim-files.ts"), "--project", dir, "--claim", path, "--owner", owner, "--no-fetch"],
      { encoding: "utf-8" },
    );

  /** A repo whose main holds one commit; returns it. */
  function mainRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "rg3654-"));
    gitIn(dir, "init", "-q", "-b", "main", ".");
    gitIn(dir, "config", "user.email", "t@t");
    gitIn(dir, "config", "user.name", "t");
    writeFileSync(join(dir, "README.md"), "r\n");
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-qm", "init");
    return dir;
  }

  test("both claims survive merging two branches that each added one off the same main", () => {
    const dir = mainRepo();
    try {
      for (const [owner, path] of [
        ["w/1-a", "lib/a.ts"],
        ["w/2-b", "lib/b.ts"],
      ]) {
        gitIn(dir, "checkout", "-q", "-b", owner, "main");
        const r = claim(dir, owner, path);
        expect(r.status, r.stdout).toBe(0);
        gitIn(dir, "add", "-A");
        gitIn(dir, "commit", "-qm", `claim ${owner}`);
      }
      gitIn(dir, "checkout", "-q", "main");
      const first = gitIn(dir, "merge", "--no-ff", "-qm", "merge a", "w/1-a");
      const second = gitIn(dir, "merge", "--no-ff", "-qm", "merge b", "w/2-b");
      expect(first.status, first.stdout + first.stderr).toBe(0);
      expect(second.status, `the second merge conflicted: ${second.stdout}${second.stderr}`).toBe(0);
      const back = readTree(dir);
      if (back.status !== "read") throw new Error(back.reason);
      expect(back.claims.map(c => c.owner).sort()).toEqual(["w/1-a", "w/2-b"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CONTROL: the same two branches DO conflict when the claims share one file", () => {
    // The old layout, built by hand. Without this the case above would be
    // satisfied by a merge that could not conflict whatever the claims were.
    const dir = mainRepo();
    try {
      const shared = join(dir, "registry.json");
      writeFileSync(shared, `${JSON.stringify({ claims: [] }, null, 2)}\n`);
      gitIn(dir, "add", "-A");
      gitIn(dir, "commit", "-qm", "registry");
      for (const owner of ["w/1-a", "w/2-b"]) {
        gitIn(dir, "checkout", "-q", "-b", owner, "main");
        writeFileSync(shared, `${JSON.stringify({ claims: [{ owner, paths: ["lib/x.ts"] }] }, null, 2)}\n`);
        gitIn(dir, "commit", "-qam", `claim ${owner}`);
      }
      gitIn(dir, "checkout", "-q", "main");
      expect(gitIn(dir, "merge", "--no-ff", "-qm", "a", "w/1-a").status).toBe(0);
      expect(gitIn(dir, "merge", "--no-ff", "-qm", "b", "w/2-b").status, "the shared-file layout did not conflict").not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("each owner gets its own path, and no two owners can share one", () => {
    expect(claimFilePath("w/3654-rg-w322")).toBe(".claude/file-claims/w~3654-rg-w322.json");
    // `~` cannot be in a git ref name, and an owner holding one is refused, so `/` -> `~` is one-to-one.
    expect(() => claimFilePath("a~b")).toThrow("cannot name a claim file");
    expect(() => claimFilePath("a b")).toThrow("cannot name a claim file");
    expect(() => claimFilePath("..")).toThrow("cannot name a claim file");
  });

  test.each([
    ["a claim file holding two claims", [{ path: ".claude/file-claims/a.json", raw: store([claim0("a"), claim0("b")]) }], "exactly one"],
    ["a claim file named for another owner", [{ path: ".claude/file-claims/b.json", raw: store([claim0("a")]) }], "whose file is"],
    ["a file that is not a claim file", [{ path: ".claude/file-claims/README.md", raw: "x" }], "is not a claim file"],
    ["a claim file that is not JSON", [{ path: ".claude/file-claims/a.json", raw: "{nope" }], "not JSON"],
  ])("UNREADABLE, never partly read: %s", (_label, files, fragment) => {
    const r = readClaimFiles(files);
    expect(r.status).toBe("unreadable");
    expect(r.reason).toContain(fragment);
    expect(r.claims).toEqual([]);
  });

  test("CONTROL: one well-formed claim file per owner reads clean, and none reads absent", () => {
    const ok = readClaimFiles([
      { path: claimFilePath("a"), raw: store([claim0("a")]) },
      { path: claimFilePath("w/b"), raw: store([claim0("w/b")]) },
    ]);
    expect(ok.status).toBe("read");
    expect(ok.claims.map(c => c.owner)).toEqual(["a", "w/b"]);
    expect(readClaimFiles(null).status).toBe("absent");
  });

  test("pruning removes the claim files of owners that merged, and no one else's", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg3654-prune-"));
    try {
      for (const o of ["w/1-a", "w/2-b", "w/3-c"]) claim(dir, o, "lib/a.ts");
      const gone = pruneClaims(dir, new Set(["w/1-a", "w/3-c"]), "w/3-c");
      expect(gone).toEqual(["w/1-a"]);
      const left = readTree(dir);
      if (left.status !== "read") throw new Error(left.reason);
      // w/3-c merged too, but it is the caller's own claim and the caller keeps it.
      expect(left.claims.map(c => c.owner).sort()).toEqual(["w/2-b", "w/3-c"]);
      // Nothing merged (the tracker was not read in full): nothing goes.
      expect(pruneClaims(dir, new Set())).toEqual([]);
      expect(readTree(dir).claims).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--release deletes the owner's file and leaves the others", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg3654-rel-"));
    try {
      claim(dir, "w/1-a", "lib/a.ts");
      claim(dir, "w/2-b", "lib/b.ts");
      const r = spawnSync("bun", [join(REPO, "scripts", "claim-files.ts"), "--project", dir, "--release", "--owner", "w/1-a", "--no-fetch"], {
        encoding: "utf-8",
      });
      expect(r.stdout).toContain("released 1 claim(s) for w/1-a");
      expect(readTree(dir).claims.map(c => c.owner)).toEqual(["w/2-b"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #4309: a branch that deleted a file it claimed drops it with one command, not a hand edit.
  const sync = (dir: string, ...args: string[]) =>
    spawnSync("bun", [join(REPO, "scripts", "claim-files.ts"), "--project", dir, "--sync", "--no-fetch", ...args], {
      encoding: "utf-8",
    });
  const pathsOf = (dir: string, owner: string) => readTree(dir).claims.find(c => c.owner === owner)?.paths;

  test("--sync drops the paths the tree no longer has from the owner's claim only", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg4309-sync-"));
    try {
      mkdirSync(join(dir, "pkg"), { recursive: true });
      writeFileSync(join(dir, "a.ts"), "");
      writeFileSync(join(dir, "pkg", "x.ts"), "");
      const put = (owner: string, paths: string[]) =>
        spawnSync("bun", [join(REPO, "scripts", "claim-files.ts"), "--project", dir, "--claim", ...paths, "--owner", owner, "--no-fetch"], {
          encoding: "utf-8",
        });
      put("w/1-x", ["a.ts", "b.ts", "pkg"]);
      put("w/2-y", ["b.ts"]);
      const other = readFileSync(join(dir, claimFilePath("w/2-y")), "utf-8");
      const r = sync(dir, "--owner", "w/1-x");
      expect(r.stdout).toContain("dropped 1 path(s) from the claim of w/1-x: b.ts");
      // `a.ts` exists and `pkg` is a directory that does: both stay; only `b.ts` goes.
      expect(pathsOf(dir, "w/1-x")).toEqual(["a.ts", "pkg"]);
      // Another owner's claim naming the same missing path is byte-for-byte unchanged.
      expect(readFileSync(join(dir, claimFilePath("w/2-y")), "utf-8")).toBe(other);
      // Nothing left to drop: the claim is not touched and the command says so.
      expect(sync(dir, "--owner", "w/1-x").stdout).toContain("dropped 0 path(s)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("missingPaths keeps a claim the reader matches to a file the tree has, whatever its spelling (ai-review round 1)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg4309-spell-"));
    try {
      mkdirSync(join(dir, "lib"), { recursive: true });
      writeFileSync(join(dir, "lib", "a.ts"), "");
      writeFileSync(join(dir, "lib", "MixedCase.ts"), "");
      const claim: FileClaim = {
        owner: "w/9-x",
        paths: ["lib/a.ts:12", "lib\\a.ts", "./lib/a.ts", "Lib/A.ts", "lib/MixedCase.ts:7", "lib\\MixedCase.ts", "lib/gone.ts:3"],
      } as FileClaim;
      // The tree file differs from the claim only in letter case (#5063).
      expect(missingPaths({ owner: "w/9-x", paths: ["lib/mixedcase.ts", "LIB/MIXEDCASE.TS:4"] } as FileClaim, dir)).toEqual([]);
      expect(missingPaths(claim, dir)).toEqual(["lib/gone.ts:3"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--sync removes a claim left with no paths, as --release does, and needs --owner", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg4309-sync0-"));
    try {
      claim(dir, "w/1-a", "gone.ts");
      claim(dir, "w/2-b", "gone.ts");
      const r = sync(dir, "--owner", "w/1-a");
      expect(r.stdout).toContain("dropped 1 path(s) from the claim of w/1-a: gone.ts");
      expect(r.stdout).toContain("no path left, so the claim file was removed");
      expect(readTree(dir).claims.map(c => c.owner)).toEqual(["w/2-b"]);
      const none = sync(dir);
      expect(none.status).not.toBe(0);
      expect(none.stdout).toContain("--sync needs --owner");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #5063: a guessed path the branch never wrote leaves the claim by --sync, and --claim says so.
  const claimCli = (dir: string, owner: string, ...paths: string[]) =>
    spawnSync("bun", [join(REPO, "scripts", "claim-files.ts"), "--project", dir, "--claim", ...paths, "--owner", owner, "--no-fetch"], {
      encoding: "utf-8",
    });

  test("--claim of a path not in the tree prints one line naming --claim and --sync, and only for that path (#5063)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg5063-claim-"));
    try {
      writeFileSync(join(dir, "real.ts"), "");
      const r = claimCli(dir, "w/5-x", "real.ts", "guess.ts");
      expect(r.status).toBe(0);
      const line =
        "guess.ts is not in the tree yet; if you write it under another name, --claim that name and run `bun scripts/claim-files.ts --sync --owner w/5-x`, " +
        "which drops every claimed path the tree lacks: this one and any you have yet to write";
      const lines = r.stdout.split("\n").filter(l => l.includes("is not in the tree yet"));
      expect(lines).toEqual([line]);
      // A path named twice gets one line, not two.
      const twice = claimCli(dir, "w/7-z", "guess.ts", "guess.ts").stdout.split("\n").filter(l => l.includes("is not in the tree yet"));
      expect(twice).toEqual([line.replace("w/5-x", "w/7-z")]);
      // One file spelled two ways is still one line.
      const spelled = claimCli(dir, "w/8-q", "guess.ts", "./guess.ts").stdout.split("\n").filter(l => l.includes("is not in the tree yet"));
      expect(spelled).toHaveLength(1);
      // Two files that differ only in case are two files: both are named.
      expect(claimCli(dir, "w/9-c", "Guess.ts", "guess.ts").stdout.split("\n").filter(l => l.includes("is not in the tree yet"))).toHaveLength(2);
      // Every claimed path is in the tree: no such line.
      expect(claimCli(dir, "w/6-y", "real.ts").stdout).not.toContain("is not in the tree yet");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--sync after --claim <real> drops the guessed path and keeps the real one (#5063)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg5063-swap-"));
    try {
      claimCli(dir, "w/5-x", "guess.ts");
      writeFileSync(join(dir, "real.ts"), "");
      claimCli(dir, "w/5-x", "real.ts");
      expect(pathsOf(dir, "w/5-x")).toEqual(["guess.ts", "real.ts"]);
      const r = sync(dir, "--owner", "w/5-x");
      expect(r.stdout).toContain("dropped 1 path(s) from the claim of w/5-x: guess.ts");
      expect(pathsOf(dir, "w/5-x")).toEqual(["real.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the usage line and syncClaim's doc say --sync drops a path never written, not only a deleted one (#5063)", () => {
    const src = readFileSync(join(REPO, "scripts", "claim-files.ts"), "utf-8");
    const usage = src.split("\n").find(l => l.startsWith(" * bun scripts/claim-files.ts --sync")) ?? "";
    expect(usage).toContain("deleted or never written");
    const doc = src.slice(src.indexOf("Drop from `owner`'s own claim"), src.indexOf("export function syncClaim"));
    expect(doc).toContain("deleted or never written");
  });

  test("the registry test's failure names the --sync command for each owner it lists", () => {
    expect(syncRemedy("w/1-x")).toBe("bun scripts/claim-files.ts --sync --owner w/1-x");
    const line = missingClaimLines([
      { owner: "w/1-x", paths: ["lib/file-claims.ts", "lib/no-such-file.ts"] },
      { owner: "w/2-y", paths: ["lib/no-such-either.ts"] },
    ], REPO);
    expect(line).toEqual([
      "w/1-x: lib/no-such-file.ts — run `bun scripts/claim-files.ts --sync --owner w/1-x`",
      "w/2-y: lib/no-such-either.ts — run `bun scripts/claim-files.ts --sync --owner w/2-y`",
    ]);
  });
});

function claim0(owner: string): FileClaim {
  return { owner, paths: ["lib/a.ts"] };
}

describe("#3654: --prune runs on its own and refuses to mix with other modes", () => {
  const run = (dir: string, ...args: string[]) =>
    spawnSync("bun", [join(REPO, "scripts", "claim-files.ts"), "--project", dir, ...args], { encoding: "utf-8" });

  test("with no tracker to read it deletes nothing and says why", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg3654-pr-"));
    try {
      run(dir, "--claim", "lib/a.ts", "--owner", "w/1-a", "--no-fetch");
      const r = run(dir, "--prune");
      expect(r.status, r.stdout).toBe(0);
      expect(r.stdout).toContain("pruned 0 claim file(s)");
      expect(existsSync(join(dir, claimFilePath("w/1-a")))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--prune beside --claim is refused", () => {
    const r = run(mkdtempSync(join(tmpdir(), "rg3654-pr2-")), "--prune", "--claim", "lib/a.ts", "--owner", "w/1-a");
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("--prune runs alone");
  });
});

// #4392: the prune pass reads every merged pull request, and says so when it could not.
describe("#4392: pruning survives more than 2000 merged pull requests and names what it could not read", () => {
  const SCRIPT = join(REPO, "scripts", "claim-files.ts");
  const OWNER = "w/7-a";
  const HEAD = "a".repeat(40);

  /** A `gh` that answers `pr list` like GitHub: newest first, at most `--limit` rows. */
  const GH_STUB = `#!/usr/bin/env bun
const a = process.argv.slice(2);
if (process.env.GH_STUB_FAIL === "1") process.exit(1);
const arg = (f) => a[a.indexOf(f) + 1];
const state = arg("--state");
const limit = Number(arg("--limit"));
const total = state === "open" ? 0 : process.env.GH_STUB_MERGED === "fill" ? Infinity : Number(process.env.GH_STUB_MERGED);
const n = Math.min(limit, total);
const rows = [];
for (let i = 0; i < n; i++) {
  rows.push(i === 4 ? { headRefName: "${OWNER}", headRefOid: "${HEAD}" } : { headRefName: "other/" + i, headRefOid: String(i).padStart(40, "0") });
}
process.stdout.write(JSON.stringify(rows));
`;

  /** A project whose origin is github.com/acme/repo, served from a local bare repository, plus its stubs. */
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "rg4392-"));
    const bare = join(root, "bare.git");
    const project = join(root, "project");
    const bin = join(root, "bin");
    mkdirSync(bin);
    spawnSync("git", ["init", "-q", "--bare", bare]);
    mkdirSync(project);
    gitIn(project, "init", "-q");
    gitIn(project, "remote", "add", "origin", "git@github.com:acme/repo.git");
    writeFileSync(join(bin, "gh"), GH_STUB, { mode: 0o755 });
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\nexec git-upload-pack ${JSON.stringify(bare)}\n`, { mode: 0o755 });
    const run = (extra: Record<string, string>, ...args: string[]) =>
      spawnSync("bun", [SCRIPT, "--project", project, ...args], {
        encoding: "utf-8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          GIT_SSH_COMMAND: join(bin, "ssh"),
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          ...extra,
        },
      });
    run({}, "--claim", "lib/a.ts", "--owner", OWNER, "--issue", "7", "--no-fetch");
    const file = join(project, claimFilePath(OWNER));
    expect(existsSync(file)).toBe(true);
    return { root, run, file, project };
  };

  test("(a) 2190 merged pull requests: --prune deletes the merged owner's claim file and names it", () => {
    const { root, run, file } = setup();
    try {
      const r = run({ GH_STUB_MERGED: "2190" }, "--prune");
      expect(r.stdout).toContain(`pruned ${claimFilePath(OWNER)}`);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(b) the 1999 control prunes it too", () => {
    const { root, run, file } = setup();
    try {
      const r = run({ GH_STUB_MERGED: "1999" }, "--prune");
      expect(r.stdout).toContain(`pruned ${claimFilePath(OWNER)}`);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(c) gh failing keeps the file and names the open listing", () => {
    const { root, run, file } = setup();
    try {
      const r = run({ GH_STUB_FAIL: "1" }, "--prune");
      expect(existsSync(file)).toBe(true);
      expect(r.stdout).toContain(
        "UNMEASURED: no claim file was pruned, because the open pull request listing could not be read in full.",
      );
      // A pass that read nothing must not also say nothing was due.
      expect(r.stdout).not.toContain("no owner with a claim file has a merged pull request");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(d) a merged listing that fills any limit keeps the file and names the merged listing", () => {
    const { root, run, file } = setup();
    try {
      const r = run({ GH_STUB_MERGED: "fill" }, "--prune");
      expect(existsSync(file)).toBe(true);
      expect(r.stdout).toContain(
        "UNMEASURED: no claim file was pruned, because the merged pull request listing could not be read in full.",
      );
      expect(r.stdout).not.toContain("no owner with a claim file has a merged pull request");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(g) a merged listing over bun's default 1 MB spawn buffer is still read", () => {
    const { root, run, file } = setup();
    try {
      // ~100 bytes a row: 20,000 rows is ~2 MB, which fails a spawn left at the default maxBuffer (ENOBUFS).
      const r = run({ GH_STUB_MERGED: "20000" }, "--prune");
      expect(r.stdout).toContain(`pruned ${claimFilePath(OWNER)}`);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(e) --claim --no-fetch says the remote refs were not fetched, lists no landed claim, and deletes nothing", () => {
    const { root, run, file } = setup();
    try {
      const r = run({ GH_STUB_MERGED: "5" }, "--claim", "lib/b.ts", "--owner", "w/8-b", "--no-fetch");
      expect(r.stdout).toContain("UNMEASURED: no landed claim was listed, because the remote refs were not fetched.");
      expect(existsSync(file)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #4649: `--claim` writes its owner's file and nothing else; the landed claims it saw are named for `--prune`.
  const readOwn = (project: string, owner: string) =>
    JSON.parse(readFileSync(join(project, claimFilePath(owner)), "utf-8"))[FILE_CLAIMS_CONTROL_KEY][0];

  test("(f) --claim beside another owner's landed claim file changes only its own file, and names the landed one", () => {
    const { root, run, file, project } = setup();
    try {
      const before = readFileSync(file, "utf-8");
      const r = run({ GH_STUB_MERGED: "2190" }, "--claim", "lib/b.ts", "--owner", "w/8-b");
      expect(r.stdout).not.toContain("UNMEASURED");
      expect(r.stdout).toContain(`landed claim(s) left for --prune: ${claimFilePath(OWNER)} (#7)`);
      expect(r.stdout).not.toContain("pruned");
      // The landed file is byte-identical, and the owner's own file is the only new one.
      expect(readFileSync(file, "utf-8")).toBe(before);
      expect(readOwn(project, "w/8-b").paths).toEqual(["lib/b.ts"]);
      expect("pruned" in readOwn(project, "w/8-b")).toBe(false);
      expect(readdirSync(dirname(file)).sort()).toEqual([basename(file), basename(claimFilePath("w/8-b"))].sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(h) --prune after a --claim is the route that deletes the landed file the claim left", () => {
    const { root, run, file } = setup();
    try {
      run({ GH_STUB_MERGED: "2190" }, "--claim", "lib/b.ts", "--owner", "w/8-b");
      expect(existsSync(file)).toBe(true);
      const r = run({ GH_STUB_MERGED: "2190" }, "--prune");
      expect(r.stdout).toContain(`pruned ${claimFilePath(OWNER)}`);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(i) a claim with nothing merged lists no landed claim and carries no `pruned` key", () => {
    const { root, run, file, project } = setup();
    try {
      const r = run({ GH_STUB_MERGED: "0" }, "--claim", "lib/b.ts", "--owner", "w/8-b");
      expect(existsSync(file)).toBe(true);
      expect("pruned" in readOwn(project, "w/8-b")).toBe(false);
      expect(r.stdout).not.toContain("landed claim(s)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(j) --prune on its own writes no claim file", () => {
    const { root, run, project } = setup();
    try {
      const r = run({ GH_STUB_MERGED: "2190" }, "--prune");
      expect(r.stdout).toContain(`pruned ${claimFilePath(OWNER)}`);
      expect(readdirSync(join(project, dirname(claimFilePath(OWNER))))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#4504: a branch that never opened a pull request, whose issue is closed, reads DEAD", () => {
  const SCRIPT = join(REPO, "scripts", "claim-files.ts");
  const OWNER = "w/7-a";

  /** `gh pr list` answers GH_STUB_PRS (default none); `gh api .../issues/N` answers GH_STUB_ISSUE or fails. */
  const GH_STUB = `#!/usr/bin/env bun
const a = process.argv.slice(2);
if (a[0] === "pr") {
  process.stdout.write(process.env.GH_STUB_PRS ?? "[]");
} else if (a[0] === "api" && /^repos\\/acme\\/repo\\/issues\\/\\w+$/.test(a[1])) {
  if (!process.env.GH_STUB_ISSUE) process.exit(1);
  process.stdout.write(process.env.GH_STUB_ISSUE + "\\n");
} else process.exit(1);
`;

  /** A repo whose trunk carries `OWNER`'s claim and whose origin/<OWNER> is on the remote. */
  const setup = (claim: Record<string, unknown>) => {
    const root = mkdtempSync(join(tmpdir(), "rg4504-"));
    const project = join(root, "project");
    const bin = join(root, "bin");
    mkdirSync(bin);
    mkdirSync(project);
    gitIn(project, "init", "-q", "-b", "trunk");
    gitIn(project, "config", "user.email", "t@t");
    gitIn(project, "config", "user.name", "t");
    gitIn(project, "remote", "add", "origin", "git@github.com:acme/repo.git");
    mkdirSync(join(project, FILE_CLAIMS_DIR), { recursive: true });
    writeFileSync(
      join(project, claimFilePath(OWNER)),
      `${JSON.stringify({ [FILE_CLAIMS_CONTROL_KEY]: [{ owner: OWNER, paths: ["lib/a.ts"], ...claim }] })}\n`,
    );
    gitIn(project, "add", "-A");
    gitIn(project, "commit", "-q", "-m", "claim");
    gitIn(project, "update-ref", `refs/remotes/origin/${OWNER}`, "HEAD");
    writeFileSync(join(bin, "gh"), GH_STUB, { mode: 0o755 });
    const run = (extra: Record<string, string>, ...args: string[]) =>
      spawnSync("bun", [SCRIPT, "--project", project, "--ref", "trunk", "--no-fetch", ...args], {
        encoding: "utf-8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...extra },
      });
    return { root, run };
  };

  test("#4504 e2e (a) a closed issue frees the files: --check exits 0 and names the DEAD claim; --list reads DEAD", () => {
    const { root, run } = setup({ issue: 7 });
    try {
      const r = run({ GH_STUB_ISSUE: "closed" }, "--check", "lib/a.ts");
      expect(r.stdout).toContain("free: no live writer");
      expect(r.stdout).toContain("DEAD  w/7-a (#7)");
      expect(r.status).toBe(0);
      expect(run({ GH_STUB_ISSUE: "closed" }, "--list").stdout).toContain("DEAD  w/7-a (#7)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("#4504 e2e (b) an open issue, or an issue read that fails, keeps the owner LIVE", () => {
    const { root, run } = setup({ issue: 7 });
    try {
      for (const env of [{ GH_STUB_ISSUE: "open" }, {}, { GH_STUB_ISSUE: "null" }, { GH_STUB_ISSUE: " " }] as Record<string, string>[]) {
        const r = run(env, "--check", "lib/a.ts");
        expect(r.stdout).toContain("lib/a.ts <- w/7-a (#7)");
        expect(r.status).not.toBe(0);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("#4504 e2e (c) a claim with no issue, or a branch with an open pull request, stays LIVE though an issue reads closed", () => {
    const noIssue = setup({});
    try {
      const r = noIssue.run({ GH_STUB_ISSUE: "closed" }, "--check", "lib/a.ts");
      expect(r.stdout).toContain("lib/a.ts <- w/7-a");
      expect(r.status).not.toBe(0);
    } finally {
      rmSync(noIssue.root, { recursive: true, force: true });
    }
    const withPr = setup({ issue: 7 });
    try {
      const prs = JSON.stringify([{ number: 9, state: "OPEN", headRefOid: "x" }]);
      const r = withPr.run({ GH_STUB_ISSUE: "closed", GH_STUB_PRS: prs }, "--check", "lib/a.ts");
      expect(r.stdout).toContain("lib/a.ts <- w/7-a (#7)");
      expect(r.status).not.toBe(0);
    } finally {
      rmSync(withPr.root, { recursive: true, force: true });
    }
  });
});

describe("#4493: FileClaim.pruned is an optional list of non-empty strings", () => {
  const read = (pruned: unknown) =>
    readClaimFiles([
      {
        path: claimFilePath("w/1-a"),
        raw: JSON.stringify({ [FILE_CLAIMS_CONTROL_KEY]: [{ owner: "w/1-a", paths: ["lib/a.ts"], pruned }] }),
      },
    ]);

  test("a list of non-empty strings reads; an absent key reads", () => {
    expect(read(["x (#1): its pull request merged"]).status).toBe("read");
    expect(read(undefined).status).toBe("read");
  });

  test.each([["a string", "x"], ["a non-string entry", [1]], ["an empty entry", [" "]], ["null", null]])(
    "%s is refused",
    (_name, bad) => {
      const r = read(bad);
      expect(r.status).toBe("unreadable");
      expect(r.reason).toContain("pruned");
    },
  );
});

describe("#5087: --claim names at most 5 landed claims, oldest first, and the command that removes them", () => {
  const SCRIPT = join(REPO, "scripts", "claim-files.ts");
  const HEAD = "a".repeat(40);

  /** A `gh` whose merged pull requests are the branches in GH_STUB_OWNERS, comma-separated. */
  const GH_STUB = `#!/usr/bin/env bun
const a = process.argv.slice(2);
const state = a[a.indexOf("--state") + 1];
const owners = state === "open" ? [] : (process.env.GH_STUB_OWNERS ?? "").split(",").filter(Boolean);
process.stdout.write(JSON.stringify(owners.map(o => ({ headRefName: o, headRefOid: "${HEAD}" }))));
`;

  /** A project with one claim file per issue number in `issues`, plus the stubs; the owner is `w/<n>-x`. */
  const setup = (issues: number[]) => {
    const root = mkdtempSync(join(tmpdir(), "rg5087-"));
    const bare = join(root, "bare.git");
    const project = join(root, "project");
    const bin = join(root, "bin");
    mkdirSync(bin);
    spawnSync("git", ["init", "-q", "--bare", bare]);
    mkdirSync(project);
    gitIn(project, "init", "-q");
    gitIn(project, "remote", "add", "origin", "git@github.com:acme/repo.git");
    writeFileSync(join(bin, "gh"), GH_STUB, { mode: 0o755 });
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\nexec git-upload-pack ${JSON.stringify(bare)}\n`, { mode: 0o755 });
    const run = (extra: Record<string, string>, ...args: string[]) =>
      spawnSync("bun", [SCRIPT, "--project", project, ...args], {
        encoding: "utf-8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          GIT_SSH_COMMAND: join(bin, "ssh"),
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          ...extra,
        },
      });
    for (const n of issues) run({}, "--claim", `lib/f${n}.ts`, "--owner", `w/${n}-x`, "--issue", String(n), "--no-fetch");
    return { root, run, owners: issues.map(n => `w/${n}-x`) };
  };

  test("7 landed owners print the count 7 and exactly 5 names, then the --prune command", () => {
    const { root, run, owners } = setup([11, 12, 13, 14, 15, 16, 17]);
    try {
      const r = run({ GH_STUB_OWNERS: owners.join(",") }, "--claim", "lib/new.ts", "--owner", "w/99-new");
      expect(r.stdout).not.toContain("UNMEASURED");
      const line = r.stdout.split("\n").find(l => l.startsWith("landed claim(s) left for --prune:")) ?? "";
      expect(line).toContain("left for --prune: 7 (oldest: ");
      expect(line.match(/\.claude\/file-claims\//g)?.length).toBe(5);
      expect(line.endsWith("); run bun scripts/claim-files.ts --prune")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the five named are the oldest: the lowest issue numbers, not the first file names", () => {
    const { root, run, owners } = setup([9, 10, 100, 11, 12, 13]);
    try {
      const r = run({ GH_STUB_OWNERS: owners.join(",") }, "--claim", "lib/new.ts", "--owner", "w/99-new");
      for (const n of [9, 10, 11, 12, 13]) expect(r.stdout).toContain(`(#${n})`);
      expect(r.stdout).not.toContain("(#100)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("5 landed owners are all named, with no count and no command (the #4649 line)", () => {
    const { root, run, owners } = setup([31, 32, 33, 34, 35]);
    try {
      const r = run({ GH_STUB_OWNERS: owners.join(",") }, "--claim", "lib/new.ts", "--owner", "w/99-new");
      const line = r.stdout.split("\n").find(l => l.startsWith("landed claim(s) left for --prune:")) ?? "";
      expect(line.match(/\.claude\/file-claims\//g)?.length).toBe(5);
      expect(line).not.toContain("oldest");
      expect(line).not.toContain("run bun");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#5091: a weekly workflow prunes the landed claim files and opens one pull request", () => {
  const WORKFLOW = join(REPO, ".github", "workflows", "claim-prune.yml");
  const text = existsSync(WORKFLOW) ? readFileSync(WORKFLOW, "utf-8") : "";
  const doc = (text === "" ? {} : Bun.YAML.parse(text)) as any;
  const steps: any[] = Object.values(doc.jobs ?? {}).flatMap((j: any) => j.steps ?? []);
  const stepRunning = (needle: string) => steps.find(s => typeof s.run === "string" && s.run.includes(needle));

  test("the workflow exists and its steps were read", () => {
    expect(text, ".github/workflows/claim-prune.yml is absent").not.toBe("");
    expect(steps.length).toBeGreaterThanOrEqual(5);
  });

  test("it runs weekly and on dispatch, and writes no more than it must", () => {
    expect(doc.on.schedule[0].cron).toMatch(/^\d+ \d+ \* \* \d$/);
    expect(doc.on).toHaveProperty("workflow_dispatch");
    expect(doc.permissions.contents).toBe("read");
    expect(doc.permissions.issues).toBe("write");
  });

  test("it starts from the default branch whatever ref was dispatched", () => {
    const checkout = steps.find(s => String(s.uses ?? "").startsWith("actions/checkout@"));
    expect(checkout.with.ref).toBe("${{ github.event.repository.default_branch }}");
    expect(checkout.with["persist-credentials"]).toBe(false);
  });

  test("it runs --prune and is red on UNMEASURED, never a green no-op", () => {
    const prune = stepRunning("scripts/claim-files.ts --prune");
    expect(prune, "no step runs --prune").toBeDefined();
    // The grep for the UNMEASURED line and the `exit 1` sit in one if-block, so an `exit 1` elsewhere cannot satisfy this.
    expect(prune.run).toMatch(/if grep -q '\^UNMEASURED' "\$RUNNER_TEMP\/prune\.txt"; then\n(?:[^\n]*\n)*?\s*exit 1\n\s*fi/);
  });

  test("it is red without RUNGATE_BOT_TOKEN, and opens the pull request with it", () => {
    const guard = steps.find(s => typeof s.run === "string" && /-z "\$RUNGATE_BOT_TOKEN"/.test(s.run));
    expect(guard, "no step refuses a missing token").toBeDefined();
    expect(guard.run).toMatch(/exit 1/);
    expect(guard.env.RUNGATE_BOT_TOKEN).toBe("${{ secrets.RUNGATE_BOT_TOKEN }}");
    const open = stepRunning("gh pr create");
    expect(open.env.GH_TOKEN).toBe("${{ secrets.RUNGATE_BOT_TOKEN }}");
    expect(open.run).toContain("claim-prune/weekly");
    expect(open.run).toMatch(/Fixes #/);
  });

  test("a crash in --prune is red: pipefail, stderr captured, and the guard step has no if:", () => {
    const prune = stepRunning("scripts/claim-files.ts --prune");
    expect(prune.run).toMatch(/set -o pipefail\n[^\n]*(\n[^\n]*)*claim-files\.ts --prune 2>&1 \| tee/);
    const guard = steps.find(s => typeof s.run === "string" && /-z "\$RUNGATE_BOT_TOKEN"/.test(s.run));
    expect(guard.if, "a skipped guard step reads skipped, not red").toBeUndefined();
    expect(doc.permissions["pull-requests"]).toBe("read");
  });

  test("a failed board step does not lose the pull request, and an open issue is reused, not filed twice", () => {
    expect(stepRunning("gh pr create").if).toContain("!cancelled()");
    const file = stepRunning("gh issue create");
    // The lookup is of open held claim-prune issues, its result is tested, and that branch exits before the create.
    expect(file.run).toMatch(/prior="\$\(gh issue list [^\n]*--state open[^\n]*--label helm-hold[^\n]*\)"\n\s*if \[ -n "\$prior" \]; then\n(?:[^\n]*\n)*?\s*echo "ISSUE=\$prior" >> "\$GITHUB_ENV"\n\s*exit 0\n\s*fi\n(?:[^\n]*\n)*?[^\n]*gh issue create/);
  });

  test("the guard comes before anything is written", () => {
    const at = (needle: string) => steps.findIndex(s => typeof s.run === "string" && s.run.includes(needle));
    expect(at('-z "$RUNGATE_BOT_TOKEN"')).toBeLessThan(at("--prune"));
    expect(at("--prune")).toBeLessThan(at("gh issue create"));
    expect(at("gh issue create")).toBeLessThan(at("gh pr create"));
  });

  test("every uses: is pinned to a commit SHA", () => {
    const uses = steps.map(s => s.uses).filter((u): u is string => typeof u === "string");
    expect(uses.length).toBeGreaterThanOrEqual(2);
    for (const u of uses) expect(u, u).toMatch(/@[0-9a-f]{40}(\s|$)/);
  });

  test("the per-run issue names no criterion, and is born held so no worker is dispatched on it", () => {
    const file = stepRunning("gh issue create");
    expect(file.run).toContain("serves no criterion");
    expect(file.run).toContain("--label helm-hold");
    // The label is a hold label of this repository, and the picker drops an issue that carries one.
    expect(readHoldLabels(REPO)).toContain("helm-hold");
    const [one] = [{ number: 1, milestone: null, labels: ["helm-hold"] }];
    expect(withoutHeldLabels([one as any], readHoldLabels(REPO)).kept).toEqual([]);
    expect(withoutHeldLabels([{ ...one, labels: ["engine"] } as any], readHoldLabels(REPO)).kept.length).toBe(1);
  });
});
