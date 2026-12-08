/**
 * #728, CI suite sharding.
 *
 * The suite is the wall every branch pays. pai-harness CI averaged 376s of
 * which 313s was one `bun test` on one runner, and `strict` branch protection
 * makes every merge re-run it, so the wall is multiplied by every open PR.
 *
 * Two things this file is really guarding, neither of them the speed:
 *
 * 1. **The required status check is a JOB NAME.** A matrix renames `test` to
 *    `test (1)`, `test (2)`. A repo whose protection requires `test` then
 *    requires a context nothing ever reports, and GitHub holds every PR
 *    pending forever with no error saying why. That is a worse outcome than a
 *    slow suite, and it is invisible until somebody tries to merge.
 *
 * 2. **An unsharded consumer must get byte-identical output.** This change
 *    ships to every downstream project through the scaffold, and most of them
 *    have no shard config at all.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DEFAULT_TRACKER_SECRET, createCiWorkflows, persistPaths, shardCount, suiteReadsTracker, testSecrets, trackerTokenSecret } from "../lib/scaffold/steps";
import { mergeManagedWorkflow } from "../lib/scaffold/managed-workflow";

describe("#728: shardCount reads one declaration", () => {
  test("absent config is one shard, not zero", () => {
    // The direction this is allowed to be wrong in. A matrix over an empty
    // list runs no tests and reports success, so 0 must be unreachable.
    expect(shardCount(undefined)).toBe(1);
    expect(shardCount(null)).toBe(1);
    expect(shardCount({})).toBe(1);
  });

  test("a declared count is honoured", () => {
    expect(shardCount({ shards: 4 })).toBe(4);
    expect(shardCount({ shards: 2 })).toBe(2);
  });

  test("malformed values fall back to 1 and never to 0", () => {
    for (const bad of [0, -3, 1.5, "4", true, [], {}, NaN, Infinity]) {
      expect(shardCount({ shards: bad })).toBe(1);
    }
  });

  test("the count is capped, so a typo cannot bill 10000 runners", () => {
    expect(shardCount({ shards: 10000 })).toBe(32);
    expect(shardCount({ shards: 32 })).toBe(32);
    expect(shardCount({ shards: 33 })).toBe(32);
  });
});

/**
 * The emitted workflow, read off disk.
 *
 * These drive the real `createCiWorkflows` against a planted project and
 * read the file it writes, because the property at stake is a string GitHub
 * matches literally against a branch-protection context. Asserting a
 * template literal in this file would be asserting my own copy of the
 * answer — `.claude/rules/checks-must-be-able-to-fail.md`, the artifact that
 * always agrees.
 */
describe("#728: the emitted CI workflow", () => {
  // The cleanup is in a `finally` because both this helper and `emitWith`
  // below have throwing paths — the UNMEASURED refusal here, and a
  // deliberately malformed config there — and a `rmSync` on the line after
  // the throw never runs. Every such run leaked an `mkdtemp` directory
  // under the OS tmp dir. Found in review of #1712; fixed in both helpers
  // in the same commit, because one of them is not the population.
  const emit = (shards?: number): string => {
    const root = mkdtempSync(join(tmpdir(), "rungate-shard-"));
    try {
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(
        join(root, ".claude", "rungate", "config.json"),
        JSON.stringify({
          slug: "shardfix",
          test: { command: "bun test", timeout: 300000 },
          ci: shards === undefined ? {} : { shards },
        }),
      );
      writeFileSync(join(root, ".bun-version"), "1.4.3\n");
      createCiWorkflows(root, [], { force: true });

      const out = join(root, ".github", "workflows", "ci.yml");
      if (!existsSync(out)) {
        throw new Error(
          `the generator wrote no ci.yml for shards=${shards}. UNMEASURED, not a pass.`,
        );
      }
      return readFileSync(out, "utf8");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("the generator is reachable and writes a workflow", () => {
    // A case that cannot find its subject reports no failures, which is
    // indistinguishable from a clean result. Establish presence first.
    const yml = emit(undefined);
    expect(yml.length).toBeGreaterThan(0);
    expect(yml).toContain("name: CI");
  });

  test("an unsharded consumer gets no matrix at all", () => {
    // Most downstream projects have never heard of this field. They must
    // get what they have today.
    const yml = emit(undefined);
    expect(yml).not.toContain("matrix");
    expect(yml).not.toContain("--shard");
    expect(yml).not.toContain("test-shard");
    expect(yml).toContain("\n  test:");
  });

  test("sharding keeps a job named exactly `test`", () => {
    // THE case. A matrix renames `test` to `test (1)`, and a repo whose
    // protection requires `test` then requires a context nothing reports —
    // every PR pending forever, no error anywhere saying why.
    const yml = emit(4);
    expect(yml).toContain("\n  test-shard:");
    expect(yml).toContain("\n  test:");
    expect(yml).toContain("needs: test-shard");
    expect(yml).toContain("--shard=${{ matrix.shard }}/4");
    expect(yml).toContain("shard: [1, 2, 3, 4]");
  });

  test("the aggregate runs on a failed shard, and does not hide siblings", () => {
    const yml = emit(3);
    // Without always() a failed shard SKIPS the aggregate, and a skipped
    // required check is not a failed one.
    expect(yml).toContain("if: always()");
    // fail-fast would cancel the siblings and force a re-run per failure,
    // which is the opposite of the throughput this buys.
    expect(yml).toContain("fail-fast: false");
    // And the aggregate must actually refuse: a job that needs the shards
    // but never reads their result is green regardless.
    expect(yml).toContain("needs.test-shard.result");
    expect(yml).toContain("exit 1");
  });

  test("a malformed shard count emits the unsharded workflow, never an empty matrix", () => {
    // The direction this is allowed to be wrong in. A matrix over an empty
    // list runs no tests and reports success.
    for (const bad of [0, -1, 1.5] as unknown as number[]) {
      const yml = emit(bad);
      expect(yml).not.toContain("matrix");
      expect(yml).toContain("\n  test:");
    }
  });
});

/**
 * Turning sharding OFF must remove the matrix, not orphan it.
 *
 * `mergeJobsSection` decides ownership by asking whether the generated file
 * contains a job of that name. For a conditionally emitted job that is the
 * wrong question: with sharding disabled, `test-shard` is absent from the
 * generated side and so reads as a consumer job to be preserved. The result
 * is a matrix that runs the full suite once per leg, forever, with nothing
 * in the diff saying where it came from.
 *
 * The cheapest wrong fix, named: delete the carried-forward branch entirely
 * so nothing is ever preserved. That makes this case pass and silently
 * destroys every consumer's own pipeline — which is what #216 exists to
 * prevent. The second case here is the control that survives it.
 */
describe("#728: disabling sharding removes the matrix", () => {
  test("a previously-sharded workflow loses test-shard when shards drop to 1", () => {
    const sharded = `name: CI
jobs:
  test-shard:
    runs-on: "ubuntu-latest"
    strategy:
      matrix:
        shard: [1, 2, 3, 4]
    steps:
      - run: bun test --shard=\${{ matrix.shard }}/4
  test:
    runs-on: "ubuntu-latest"
    needs: test-shard
    steps:
      - run: echo ok
`;
    const unsharded = `name: CI
jobs:
  test:
    runs-on: "ubuntu-latest"
    steps:
      - run: bun test
`;
    const merged = mergeManagedWorkflow(sharded, unsharded);
    expect(merged).not.toContain("test-shard");
    expect(merged).not.toContain("matrix");
    expect(merged).toContain("\n  test:");
  });

  test("a genuine consumer job is still carried forward — the control", () => {
    // Without this, 'delete the preserve branch' passes the case above while
    // destroying every consumer pipeline. This is what refuses that fix.
    const withConsumerJob = `name: CI
jobs:
  test:
    runs-on: "ubuntu-latest"
    steps:
      - run: bun test
  deploy-docs:
    runs-on: "ubuntu-latest"
    steps:
      - run: ./deploy.sh
`;
    const generated = `name: CI
jobs:
  test:
    runs-on: "ubuntu-latest"
    steps:
      - run: bun test
`;
    const merged = mergeManagedWorkflow(withConsumerJob, generated);
    expect(merged).toContain("deploy-docs");
    expect(merged).toContain("./deploy.sh");
  });
});

/**
 * `ci.suiteReadsTracker` — a token for the suite, and the scope it needs.
 *
 * A conformance reading of the BOARD has no offline source. rungate's own
 * ladder (`project-state.json`, Stage B) runs `board-conformance` as a
 * verify command and a step that cannot authenticate reports UNMEASURED
 * and refuses, so without this the ladder is red in CI or it stops
 * checking most of a stage. Jason's call, 2026-11-01.
 *
 * Two things are at stake and both arms are asserted. The env and the
 * permission must arrive TOGETHER — the workflow declares
 * `contents: read` and nothing else, so a token handed over with no
 * `issues: read` is a 403 that looks exactly like a reading that failed.
 * And an unflagged consumer must get byte-identical output, because this
 * ships to every downstream project through the scaffold and almost none
 * of them want their test suite holding a credential.
 */
describe("#1700: ci.suiteReadsTracker", () => {
  test("the flag reads the exact boolean true, and nothing else", () => {
    // A loose read of a variable that hands out a credential is a
    // credential handed out by accident —
    // `.claude/rules/config-access.md` makes the same argument about
    // RUNGATE_REQUIRE_AI_REVIEW with the direction reversed.
    expect(suiteReadsTracker({ suiteReadsTracker: true })).toBe(true);
    for (const loose of ["true", "TRUE", 1, {}, [], "yes"]) {
      expect(suiteReadsTracker({ suiteReadsTracker: loose }), `${JSON.stringify(loose)} turned the token on`).toBe(
        false,
      );
    }
    expect(suiteReadsTracker(undefined)).toBe(false);
    expect(suiteReadsTracker(null)).toBe(false);
    expect(suiteReadsTracker({})).toBe(false);
  });

  // `finally`, for the reason given on `emit` above: the injection case
  // below drives `createCiWorkflows` into a throw, which is the line the
  // cleanup used to sit after.
  const emitWith = (ci: Record<string, unknown>): string => {
    const root = mkdtempSync(join(tmpdir(), "rungate-tracker-"));
    try {
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(
        join(root, ".claude", "rungate", "config.json"),
        JSON.stringify({ slug: "trackerfix", test: { command: "bun test", timeout: 300000 }, ci }),
      );
      writeFileSync(join(root, ".bun-version"), "1.4.3\n");
      createCiWorkflows(root, [], { force: true });
      const out = join(root, ".github", "workflows", "ci.yml");
      if (!existsSync(out)) throw new Error("the generator wrote no ci.yml. UNMEASURED, not a pass.");
      return readFileSync(out, "utf8");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  /**
   * A LINE that grants the scope, not the characters anywhere in the file.
   *
   * The first version of these cases matched the substring `issues: read`,
   * and the generated step's own comment contains that phrase — so
   * deleting the entire permissions block left both cases green. A
   * detector satisfied by its subject's documentation measures nothing;
   * found by the mutation battery, which is the only thing that could
   * have found it.
   */
  const grantsIssuesRead = (yml: string): boolean => /^ {6}issues: read$/m.test(yml);
  const handsOverToken = (yml: string): boolean =>
    /^ {10}GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m.test(yml);

  test("the detectors read a YAML line, not a phrase that also appears in a comment", () => {
    // Asserted directly, because both cases below are vacuous if these
    // are satisfied by prose.
    expect(grantsIssuesRead("# paired with `issues: read` on the job above")).toBe(false);
    expect(grantsIssuesRead("    permissions:\n      issues: read\n")).toBe(true);
    expect(handsOverToken("# the step gets GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}")).toBe(false);
    expect(handsOverToken("        env:\n          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n")).toBe(true);
  });

  /**
   * BOTH workflow bodies, because there are two.
   *
   * `ci.shards` absent or 1 emits a completely separate template a few
   * hundred lines from the sharded one, and the first version of this
   * change reached only the sharded body — so `suiteReadsTracker: true`
   * was a silent no-op for every consumer that had not also configured
   * sharding. Found in review of #1701, and it is the same shape as the
   * token-without-scope case below: nothing ships, under a condition
   * nothing tested for.
   *
   * The job that runs the suite is named differently in the two bodies,
   * so the slice is derived rather than written twice.
   */
  const bodies: { what: string; ci: Record<string, unknown>; job: string }[] = [
    { what: "unsharded", ci: {}, job: "\n  test:" },
    { what: "sharded", ci: { shards: 2 }, job: "\n  test-shard:" },
  ];

  const suiteJob = (yml: string, start: string): string => {
    const from = yml.indexOf(start);
    if (from < 0) return "";
    const next = yml.indexOf("\n  ", from + start.length);
    // To the next job header at the same indent, or the end of the file.
    const end = yml.slice(from + start.length).search(/\n {2}[a-z][\w-]*:\n/);
    return end < 0 ? yml.slice(from) : yml.slice(from, from + start.length + end);
  };

  for (const b of bodies) {
    test(`${b.what}: off, the suite gets no token and the job takes no issues scope`, () => {
      const yml = emitWith(b.ci);
      expect(handsOverToken(yml), "an unflagged consumer's test suite was handed a credential").toBe(false);
      expect(grantsIssuesRead(yml), "an unflagged consumer's test job took a scope it does not need").toBe(false);
    });

    test(`${b.what}: on, the token and the scope arrive together on the job that runs the suite`, () => {
      const yml = emitWith({ ...b.ci, suiteReadsTracker: true });

      // Both, on the SAME job. A token with no scope is a 403 and a scope
      // with no token is nothing; either alone would let a case pass
      // while the reading still failed. Sliced to the job so a grant on a
      // sibling job cannot stand in for one here.
      const job = suiteJob(yml, b.job);
      expect(job.length, `the ${b.what} suite job was not found, so this case read nothing`).toBeGreaterThan(0);
      expect(grantsIssuesRead(job), `the ${b.what} job running the suite does not grant \`issues: read\``).toBe(true);
      expect(handsOverToken(job), `the ${b.what} job running the suite is handed no token`).toBe(true);
    });

    test(`${b.what}: off is byte-identical to a tree that has never heard of the flag`, () => {
      // This ships to every consumer through the scaffold. A diff in the
      // default output is a diff in their pipeline.
      expect(emitWith({ ...b.ci, suiteReadsTracker: false })).toBe(emitWith(b.ci));
    });
  }

  /**
   * `ci.trackerTokenSecret` — WHICH secret, because the built-in one
   * cannot read a board.
   *
   * Measured 2026-11-02 on run `41406458500`: `secrets.GITHUB_TOKEN` read
   * milestones and issues fine and could not see the Criteria column at
   * all, because a ProjectV2 board is not a repository resource. B4 passed
   * locally and failed in CI with every other reading green beside it.
   */
  describe("ci.trackerTokenSecret", () => {
    test("absent, blank and whitespace all mean the built-in token", () => {
      expect(trackerTokenSecret(undefined)).toBe(DEFAULT_TRACKER_SECRET);
      expect(trackerTokenSecret(null)).toBe(DEFAULT_TRACKER_SECRET);
      expect(trackerTokenSecret({})).toBe(DEFAULT_TRACKER_SECRET);
      expect(trackerTokenSecret({ trackerTokenSecret: "" })).toBe(DEFAULT_TRACKER_SECRET);
      expect(trackerTokenSecret({ trackerTokenSecret: "   " })).toBe(DEFAULT_TRACKER_SECRET);
    });

    test("a name is trimmed and returned", () => {
      expect(trackerTokenSecret({ trackerTokenSecret: "RUNGATE_PROJECT_TOKEN" })).toBe("RUNGATE_PROJECT_TOKEN");
      expect(trackerTokenSecret({ trackerTokenSecret: "  BOARD_PAT \n" })).toBe("BOARD_PAT");
    });

    /**
     * THROWS rather than falling back, and the fallback is why.
     *
     * A typo'd name quietly resolved to the built-in token hands the suite
     * a credential that authenticates perfectly and cannot see the board,
     * so the reading comes back UNMEASURED and nothing names config as the
     * cause. The pattern is also the injection guard: this string is
     * interpolated into a `${{ }}` expression, so a value carrying `}}`
     * would close it and write the rest into a consumer's pipeline.
     */
    test("a malformed name is REFUSED, not quietly replaced by the built-in", () => {
      for (const bad of ["A }} B", "has space", "no-dash", "1LEADING", "a\nb", "${{ secrets.X }}", 7, true, []]) {
        expect(
          () => trackerTokenSecret({ trackerTokenSecret: bad }),
          `${JSON.stringify(bad)} was accepted as a secret name`,
        ).toThrow();
      }
    });

    test("an injection-shaped name never reaches the generated YAML", () => {
      // The assertion the one above cannot make: that the refusal is what
      // keeps it out of the file, rather than some later escaping nobody
      // has written.
      expect(() => emitWith({ suiteReadsTracker: true, trackerTokenSecret: "X }} ${{ secrets.NPM_TOKEN" })).toThrow();
    });

    test("the refusing path leaves no temp directory behind", () => {
      // Counted ON DISK, before and after, rather than asserted about the
      // helper's source: what has to run is the `finally`, and a case that
      // reads the file for the word would stay green against a `finally`
      // that throws. Pre-existing leaks cancel in the difference.
      const leaked = (): number => readdirSync(tmpdir()).filter((n) => n.startsWith("rungate-tracker-")).length;
      const before = leaked();
      expect(() => emitWith({ suiteReadsTracker: true, trackerTokenSecret: "X }} ${{ secrets.NPM_TOKEN" })).toThrow();
      expect(leaked() - before, "the refusing emit left an mkdtemp directory under the OS tmp dir").toBe(0);
    });

    for (const b of bodies) {
      test(`${b.what}: the built-in token is the suite's GITHUB_TOKEN and the named secret is the board's, under its own name`, () => {
        // #3595: repository readings spend the job's own token, not the PAT's quota.
        const yml = emitWith({ ...b.ci, suiteReadsTracker: true, trackerTokenSecret: "RUNGATE_PROJECT_TOKEN" });
        const job = suiteJob(yml, b.job);
        expect(job.length, `the ${b.what} suite job was not found, so this case read nothing`).toBeGreaterThan(0);
        expect(
          /^ {10}RUNGATE_BOARD_TOKEN: \$\{\{ secrets\.RUNGATE_PROJECT_TOKEN \}\}$/m.test(job),
          `the ${b.what} job was not handed the NAMED secret as RUNGATE_BOARD_TOKEN`,
        ).toBe(true);
        expect(
          /^ {10}GITHUB_TOKEN: \$\{\{ secrets\.RUNGATE_PROJECT_TOKEN \}\}$/m.test(job),
          `the ${b.what} job still hands the PAT over as GITHUB_TOKEN, so every repository reading spends its quota`,
        ).toBe(false);
        expect(handsOverToken(job), `the ${b.what} job lost the built-in GITHUB_TOKEN`).toBe(true);
      });

      test(`${b.what}: a default-secret consumer's suite step carries RUNGATE_BOARD_TOKEN too (#4085)`, () => {
        // The closing-reference read prefers the board credential and falls
        // back to the job token (#4081); a consumer on the built-in secret
        // got no RUNGATE_BOARD_TOKEN, so the reading went UNMEASURED.
        const job = suiteJob(emitWith({ ...b.ci, suiteReadsTracker: true }), b.job);
        expect(job.length, `the ${b.what} suite job was not found, so this case read nothing`).toBeGreaterThan(0);
        expect(
          /^ {10}RUNGATE_BOARD_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m.test(job),
          `the ${b.what} default-secret job was not handed RUNGATE_BOARD_TOKEN`,
        ).toBe(true);
        expect(handsOverToken(job), `the ${b.what} job lost the built-in GITHUB_TOKEN`).toBe(true);
      });

      test(`${b.what}: naming the built-in explicitly is byte-identical to naming nothing`, () => {
        // Otherwise the default path has two spellings that drift apart,
        // and a consumer who writes the obvious thing gets a diff in their
        // pipeline for no behavioural reason.
        const builtIn = DEFAULT_TRACKER_SECRET;
        expect(emitWith({ ...b.ci, suiteReadsTracker: true, trackerTokenSecret: builtIn })).toBe(
          emitWith({ ...b.ci, suiteReadsTracker: true }),
        );
      });

      test(`${b.what}: a named secret with the FLAG off still hands over nothing`, () => {
        // `trackerTokenSecret` says which, never whether. Without this, a
        // consumer who sets the name and forgets the flag could be handed a
        // credential nothing asked for.
        expect(emitWith({ ...b.ci, trackerTokenSecret: "RUNGATE_PROJECT_TOKEN" })).toBe(emitWith(b.ci));
      });

      test(`${b.what}: a MALFORMED name with the flag off does not refuse the whole scaffold`, () => {
        // The refusal is the injection guard, and the only position the
        // value is injected into is the `${{ }}` the flag already gates.
        // With the flag off nothing interpolates it, so a stale or
        // mid-edit value must not fail CI generation for a consumer who is
        // not using the feature — this ships to every downstream project.
        // Found in review of #1712. The flag-ON half stays a refusal: the
        // injection case above passes `suiteReadsTracker: true`.
        for (const bad of ["X }} ${{ secrets.NPM_TOKEN", "no-dash", "has space", 7]) {
          expect(
            () => emitWith({ ...b.ci, trackerTokenSecret: bad }),
            `${JSON.stringify(bad)} with the flag OFF failed the whole generation`,
          ).not.toThrow();
        }
        expect(emitWith({ ...b.ci, trackerTokenSecret: "no-dash" })).toBe(emitWith(b.ci));
      });
    }
  });

  test("the two bodies really are different workflows, or the loop above is one case twice", () => {
    expect(emitWith({})).not.toBe(emitWith({ shards: 2 }));
    expect(emitWith({})).not.toContain("test-shard");
    expect(emitWith({ shards: 2 })).toContain("test-shard");
  });
});

/**
 * #2594: `ci.testSecrets` hands named secrets to the suite step as
 * environment variables of the same name.
 *
 * Written for RepoRails: anonymous checks are limited to 5 an hour per
 * address, a CI run makes about 33, and a free account's key raises the
 * limit to 100. The names live in config rather than in the generator, so a
 * consumer with its own keyed tool gets the same thing.
 */
describe("#2594: ci.testSecrets", () => {
  const emit = (ci: Record<string, unknown>): string => {
    const root = mkdtempSync(join(tmpdir(), "rungate-testsecrets-"));
    try {
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(
        join(root, ".claude", "rungate", "config.json"),
        JSON.stringify({ slug: "secretsfix", test: { command: "bun test", timeout: 300000 }, ci }),
      );
      writeFileSync(join(root, ".bun-version"), "1.4.3\n");
      createCiWorkflows(root, [], { force: true });
      const out = join(root, ".github", "workflows", "ci.yml");
      if (!existsSync(out)) throw new Error("the generator wrote no ci.yml. UNMEASURED, not a pass.");
      return readFileSync(out, "utf8");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const suiteJob = (yml: string, start: string): string => {
    const from = yml.indexOf(start);
    if (from < 0) return "";
    const end = yml.slice(from + start.length).search(/\n {2}[a-z][\w-]*:\n/);
    return end < 0 ? yml.slice(from) : yml.slice(from, from + start.length + end);
  };
  /** A YAML line handing the secret over, not the phrase in a comment. */
  const handsOver = (job: string, name: string): boolean =>
    new RegExp(`^ {10}${name}: \\$\\{\\{ secrets\\.${name} \\}\\}$`, "m").test(job);
  const bodies = [
    { what: "unsharded", ci: {} as Record<string, unknown>, job: "\n  test:" },
    { what: "sharded", ci: { shards: 2 } as Record<string, unknown>, job: "\n  test-shard:" },
  ];

  test("absent, null and an empty list all mean no secrets", () => {
    expect(testSecrets(undefined)).toEqual([]);
    expect(testSecrets(null)).toEqual([]);
    expect(testSecrets({})).toEqual([]);
    expect(testSecrets({ testSecrets: [] })).toEqual([]);
  });

  test("names are trimmed and returned in order", () => {
    expect(testSecrets({ testSecrets: [" AILS_API_KEY ", "OTHER_KEY"] })).toEqual(["AILS_API_KEY", "OTHER_KEY"]);
  });

  test("a malformed declaration is REFUSED, never dropped or partly applied", () => {
    // The names are interpolated into a ${{ }} expression, so the pattern
    // is the injection guard; GITHUB_TOKEN is the tracker token's slot; a
    // duplicate would write one env key twice.
    for (const bad of [
      "AILS_API_KEY",
      { AILS_API_KEY: "X" },
      [7],
      [""],
      ["has space"],
      ["A }} B"],
      ["${{ secrets.NPM_TOKEN }}"],
      ["1LEADING"],
      ["GITHUB_TOKEN"],
      ["AILS_API_KEY", "AILS_API_KEY"],
    ]) {
      expect(() => testSecrets({ testSecrets: bad }), `${JSON.stringify(bad)} was accepted`).toThrow();
    }
  });

  test("an injection-shaped name never reaches the generated YAML", () => {
    expect(() => emit({ testSecrets: ["X }} ${{ secrets.NPM_TOKEN"] })).toThrow();
  });

  test("the test-no-network job of a default-secret consumer carries RUNGATE_BOARD_TOKEN beside GITHUB_TOKEN (#4085)", () => {
    const yml = emit({ shards: 2, noNetworkJob: true });
    const at = yml.indexOf("\n  test-no-network:");
    expect(at, "no test-no-network job was emitted, so this case read nothing").toBeGreaterThanOrEqual(0);
    const job = yml.slice(at);
    expect(/^ {10}GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m.test(job)).toBe(true);
    expect(/^ {10}RUNGATE_BOARD_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m.test(job)).toBe(true);
  });

  for (const b of bodies) {
    test(`${b.what}: a declared secret is handed to the suite step under its own name`, () => {
      const job = suiteJob(emit({ ...b.ci, testSecrets: ["AILS_API_KEY"] }), b.job);
      expect(job.length, `the ${b.what} suite job was not found`).toBeGreaterThan(0);
      expect(handsOver(job, "AILS_API_KEY"), `the ${b.what} suite step was not handed AILS_API_KEY`).toBe(true);
    });

    test(`${b.what}: beside the tracker token, both land in ONE env block`, () => {
      const job = suiteJob(
        emit({ ...b.ci, suiteReadsTracker: true, trackerTokenSecret: "RUNGATE_PROJECT_TOKEN", testSecrets: ["AILS_API_KEY"] }),
        b.job,
      );
      expect(handsOver(job, "AILS_API_KEY")).toBe(true);
      expect(/^ {10}RUNGATE_BOARD_TOKEN: \$\{\{ secrets\.RUNGATE_PROJECT_TOKEN \}\}$/m.test(job)).toBe(true);
      // Two `env:` keys on one step is invalid YAML, the later one wins,
      // and the tracker token would silently vanish. Counted on the SUITE
      // STEP only: other steps in the job carry env blocks of their own.
      const from = job.indexOf("      - run: bun test");
      expect(from, "the suite step was not found, so this case read nothing").toBeGreaterThanOrEqual(0);
      const next = job.indexOf("\n      - ", from + 1);
      const step = next < 0 ? job.slice(from) : job.slice(from, next);
      expect((step.match(/^ {8}env:$/gm) ?? []).length, "the suite step carries more than one env block").toBe(1);
    });

    test(`${b.what}: nothing declared is byte-identical to today, tracker on or off`, () => {
      expect(emit({ ...b.ci, testSecrets: [] })).toBe(emit(b.ci));
      const tracker = { ...b.ci, suiteReadsTracker: true, trackerTokenSecret: "RUNGATE_PROJECT_TOKEN" };
      expect(emit({ ...tracker, testSecrets: [] })).toBe(emit(tracker));
      expect(handsOver(suiteJob(emit(b.ci), b.job), "AILS_API_KEY")).toBe(false);
    });
  }
});

/**
 * #2595: `ci.persistPaths` carries named files from one CI run to the next,
 * so the RepoRails cache survives and a run that changed no instruction file
 * makes no RepoRails call. Restored before the suite from the most recent
 * entry, saved after it under the files' own hash, so a shard that changed
 * nothing skips the save and the shard that ran the checks writes the newest.
 */
describe("#2595: ci.persistPaths", () => {
  const emit = (ci: Record<string, unknown>): string => {
    const root = mkdtempSync(join(tmpdir(), "rungate-persist-"));
    try {
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(
        join(root, ".claude", "rungate", "config.json"),
        JSON.stringify({ slug: "persistfix", test: { command: "bun test", timeout: 300000 }, ci }),
      );
      writeFileSync(join(root, ".bun-version"), "1.4.3\n");
      createCiWorkflows(root, [], { force: true });
      const out = join(root, ".github", "workflows", "ci.yml");
      if (!existsSync(out)) throw new Error("the generator wrote no ci.yml. UNMEASURED, not a pass.");
      return readFileSync(out, "utf8");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const P = ".rungate/reporails-cache.json";
  const bodies = [
    { what: "unsharded", ci: {} as Record<string, unknown> },
    { what: "sharded", ci: { shards: 2 } as Record<string, unknown> },
  ];

  test("absent and empty mean nothing persisted; paths are trimmed", () => {
    expect(persistPaths(undefined)).toEqual([]);
    expect(persistPaths({})).toEqual([]);
    expect(persistPaths({ persistPaths: [] })).toEqual([]);
    expect(persistPaths({ persistPaths: [` ${P} `] })).toEqual([P]);
  });

  test("a path that could escape the checkout or the YAML is REFUSED", () => {
    // "." and its spellings would restore an old snapshot over the whole
    // checkout before the suite runs (#2608 review); a segment must name something.
    for (const bad of [P, [7], [""], ["/etc/passwd"], ["../outside"], ["a/../../b"], ["it's"], ["a\nb"], ["${{ secrets.X }}"], ["x*"], [P, P], ["."], ["./x"], ["a/./b"], ["a//b"], ["dir/"]]) {
      expect(() => persistPaths({ persistPaths: bad }), `${JSON.stringify(bad)} was accepted`).toThrow();
    }
  });

  for (const b of bodies) {
    test(`${b.what}: restored before the suite, saved after it under the file's own hash`, () => {
      const yml = emit({ ...b.ci, persistPaths: [P] });
      const restore = yml.indexOf("uses: actions/cache/restore@v4");
      const suite = yml.indexOf("      - run: bun test");
      const save = yml.indexOf("uses: actions/cache/save@v4");
      expect(restore, "no restore step").toBeGreaterThan(0);
      expect(save, "no save step").toBeGreaterThan(0);
      expect(restore < suite && suite < save, "restore, suite and save are out of order").toBe(true);
      expect(yml).toContain("restore-keys: |\n            rungate-persist-");
      expect(yml).toContain(`key: rungate-persist-\${{ hashFiles('${P}') }}`);
      // A failed suite still saves what it read.
      expect(/- name: Save persisted paths[^\n]*\n {8}if: \$\{\{ always\(\) /.test(yml), "the save is skipped when the suite fails").toBe(true);
    });

    // #2984: caches are scoped per pull request ref, so on a pull request's
    // first run the restored key is not yet taken there, and a shard that
    // changed nothing saved the restored copy too. Saved after the shard that
    // wrote new readings, the stale copy became the newest, and the next run
    // restored it: PR #2982's second run read "0 from cache, 33 checked".
    test(`${b.what}: a shard saves only when its file differs from the copy it restored (#2984)`, () => {
      const steps = (Bun.YAML.parse(emit({ ...b.ci, persistPaths: [P, "b/c.json"] })) as any).jobs;
      const all: any[] = Object.values(steps).flatMap((j: any) => j.steps ?? []);
      const restore = all.find(s => s.uses === "actions/cache/restore@v4");
      const save = all.find(s => s.uses === "actions/cache/save@v4");
      expect(restore.id, "the save cannot read a restore step with no id").toBe("persist_restore");
      // The condition rebuilds the save key from the same hashFiles call and the
      // same prefix the restore matched on, so the two cannot drift apart.
      const keyExpr = /^rungate-persist-\$\{\{ (hashFiles\([^)]*\)) \}\}$/.exec(save.with.key);
      expect(keyExpr, String(save.with.key)).not.toBeNull();
      expect(restore.with["restore-keys"].trim()).toBe("rungate-persist-");
      expect(save.if).toBe(`\${{ always() && format('rungate-persist-{0}', ${keyExpr![1]}) != steps.persist_restore.outputs.cache-matched-key }}`);
      expect(keyExpr![1]).toBe(`hashFiles('${P}', 'b/c.json')`);
    });

    test(`${b.what}: nothing declared is byte-identical to today`, () => {
      expect(emit({ ...b.ci, persistPaths: [] })).toBe(emit(b.ci));
      expect(emit(b.ci)).not.toContain("actions/cache");
    });
  }
});
