/**
 * PROTECT-1 (#909) — the gate that refuses `strict: true` where no merge
 * queue is possible.
 *
 * ## Proof it can fail
 *
 * Every case below runs the REAL `runBranchProtectionValidation` in a spawned
 * bun suite and reads the findings it recorded. The composition is not
 * reimplemented here, for the reason `test/config-access-conformity.test.ts`
 * records in its own helper: a test that rebuilds the check's logic passes
 * with the check deleted.
 *
 * Measured by flipping ONE field in the probe's facts and nothing else:
 *
 * | Fixture | `strict` | Spawned suite |
 * |---|---|---|
 * | user-owned, push-CI present | `true`  | **1 red** — `PROTECT-1` FAIL, remedy `strict: false` |
 * | user-owned, push-CI present | `false` | **0 red**, 0 findings |
 * | org-owned, push-CI present  | `true`  | **1 red** — remedy `merge queue`, and NOT `strict: false` |
 * | user-owned, NO push-CI      | `true`  | **1 red** — remedy REFUSES `strict: false` |
 * | admin-less token (403)      | unread  | **0 red**, 1 WARN beginning `UNMEASURED:` |
 * | admin-less token (404)      | unread  | **0 red**, 1 WARN beginning `UNMEASURED:` |
 *
 * Four mutations of the production code, each reverted after measuring:
 *
 * | Mutation | Red |
 * |---|---|
 * | `strict === true` returns PASS unconditionally | **13 of 36** |
 * | the UNMEASURED `addFinding` deleted from `runBranchProtectionValidation` | **2 of 36** |
 * | the organization branch made unreachable, so one remedy serves both | **1 of 36** |
 * | the push-CI precondition made unreachable | **1 of 36** |
 *
 * The 403 row is the one worth stating twice. It is NOT a pass: the suite is
 * green because an unreadable repo is not evidence of a defect, and the
 * finding it records says `UNMEASURED` in the first word so the report cannot
 * be read as clean. `strictFalse` and `forbidden` differ in exactly that —
 * zero findings versus one UNMEASURED finding — which is the distinction
 * `.claude/rules/checks-must-be-able-to-fail.md` says `0`, `{}`, `null` and
 * SKIP destroy.
 *
 * ## Nothing here touches the network
 *
 * The `probe` parameter is the seam production goes through:
 * `runBranchProtectionValidation` defaults it to `githubProtectionProbe` and
 * calls it by that one binding. Substituting it exercises the real check
 * against planted facts rather than a parallel code path — and a test that
 * hit the live API would measure GitHub's current configuration, which is the
 * thing the gate is supposed to be able to find wrong.
 */
import { describe, test, expect, afterAll } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";

import { buildSecurityReviewWorkflow } from "../lib/scaffold/security-review-workflow";
import {
  branchPatternMatches,
  jobContextNames,
  protectionFactsFromPayload,
  EVENT_RESTRICTED_ACTIONS,
  readAnsweredGate,
  readAnsweredWorkflow,
  readFindingDisposition,
  readMergeSerialisation,
  readSecurityGate,
  readSecurityPass,
  unrecognisedSecurityWorkflow,
  readPushCi,
  readThreadProducer,
  runsOnPushTo,
  unreadableFacts,
  PROTECT_COMMAND,
  PROTECT_WRITE_NOTE,
  THREAD_PRODUCER_STEP_ID,
  type ProtectionFacts,
  type PushCiReading,
  type ThreadProducerReading,
} from "../lib/branch-protection";
import { AI_REVIEW_THREADS_STEP_ID } from "../lib/scaffold/ai-review-step";

const REPO = resolve(import.meta.dir, "..");
const CONFORMITY = join(REPO, "lib", "conformity.ts");

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rungate-909-"));
  scratch.push(root);
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  return root;
}

// ── Fixtures ────────────────────────────────────────────

/** A ci.yml whose `test` and `gates` jobs run on push to main. */
const PUSH_CI = `name: CI

on:
  merge_group:
  push:
    branches:
      - main
  pull_request:
    branches:
      - main

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: bun test
  gates:
    runs-on: ubuntu-latest
    steps:
      - run: bun run gates
`;

/** The same jobs, but only on pull_request — the unsafe-to-relax shape. */
const PR_ONLY_CI = `name: CI

on:
  pull_request:
    branches:
      - main

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: bun test
  gates:
    runs-on: ubuntu-latest
    steps:
      - run: bun run gates
`;

function facts(over: Partial<ProtectionFacts> = {}): ProtectionFacts {
  return {
    slug: "someone/consumer",
    branch: "main",
    strict: true,
    ownerType: "User",
    contexts: ["test", "gates"],
    mergeQueueEnabled: null,
    conversationResolution: null,
    unreadable: null,
    ...over,
  };
}

// ── Running the real check ──────────────────────────────

interface Protect1Run {
  /** Did the spawned suite go red? This is the mutation signal. */
  red: boolean;
  /** How many tests the spawned suite reported as failing. */
  failCount: number;
  fails: string[];
  warns: string[];
}

/**
 * Run `runBranchProtectionValidation` for real, with `probe` returning
 * `given` and nothing else changed.
 *
 * The facts are serialised into the generated suite rather than passed
 * through a module-level mutable, so each case is a fresh process and no case
 * can see another's findings.
 */
function protect1(root: string, given: ProtectionFacts, ruleId = "PROTECT-1"): Protect1Run {
  const file = join(mkdtempSync(join(tmpdir(), "rungate-909-run-")), "probe.test.ts");
  scratch.push(dirname(file));
  writeFileSync(
    file,
    `import { test } from "bun:test";\n` +
      `import { runBranchProtectionValidation, getFindings, clearFindings } from ${JSON.stringify(CONFORMITY)};\n` +
      `clearFindings();\n` +
      `runBranchProtectionValidation(${JSON.stringify(root)}, {\n` +
      `  probe: async () => (${JSON.stringify(given)}),\n` +
      `  subject: () => ${JSON.stringify(given.slug)},\n` +
      `});\n` +
      `test("zz-report", () => {\n` +
      `  console.log("F:" + JSON.stringify(getFindings().filter(f => f.ruleId === ${JSON.stringify(ruleId)})));\n` +
      `});\n`,
  );
  const r = spawnSync("bun", ["test", file], { cwd: REPO, encoding: "utf-8" });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const found = JSON.parse(out.match(/F:(\[.*\])/)?.[1] ?? "null") as
    | Array<{ severity: string; message: string }>
    | null;
  if (found === null) throw new Error(`the probe suite never reported findings:\n${out}`);
  const failMatch = out.match(/\b(\d+) fail/);
  return {
    red: /\b[1-9]\d* fail/.test(out),
    failCount: failMatch ? Number(failMatch[1]) : 0,
    fails: found.filter(f => f.severity === "FAIL").map(f => f.message),
    warns: found.filter(f => f.severity === "WARN").map(f => f.message),
  };
}

// ── The mutation ────────────────────────────────────────

describe("#909: PROTECT-1 goes red on strict:true and clears on strict:false", () => {
  test("strict:true on a user-owned repo is 1 red; the ONLY change that clears it is strict:false", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });

    const strictTrue = protect1(root, facts({ strict: true }));
    const strictFalse = protect1(root, facts({ strict: false }));

    // The red direction. One failing test, one FAIL finding.
    expect(strictTrue.failCount).toBe(1);
    expect(strictTrue.fails).toHaveLength(1);

    // The green direction, from the same fixture with one boolean flipped.
    expect(strictFalse.failCount).toBe(0);
    expect(strictFalse.red).toBe(false);
    expect(strictFalse.fails).toEqual([]);
    // And green here means NOTHING recorded — not an UNMEASURED dressed as a
    // pass. The 403 case below is the one that records a WARN, and these two
    // outcomes have to be distinguishable from the report alone.
    expect(strictFalse.warns).toEqual([]);
  });

  test("the refusal names the setting, the serialisation, the measured cost and the remedy", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const [msg] = protect1(root, facts({ strict: true })).fails;

    expect(msg).toContain("required_status_checks.strict = true");
    expect(msg).toContain("merging one PR invalidates every other open PR");
    expect(msg).toContain("2.5 min per PR");
    expect(msg).toContain("18 open PRs");
    expect(msg).toContain("REMEDY:");
  });

  /**
   * SC-A1 in `test/anti.test.ts` refuses the harness naming a consumer
   * anywhere under `lib/`, and this check is the one place that rule has
   * teeth beyond tidiness: `MEASURED_COST` is not a comment, it ships into
   * the findings report of whichever consumer runs PROTECT-1. Naming the repo
   * it was measured on would print one consumer's name to every other one.
   *
   * Asserted on the EMITTED MESSAGE and not on the source, because the source
   * is already covered by SC-A1 and the thing with the privacy consequence is
   * the output. Caught on this branch by that sibling test; it is a recurring
   * trap, so it gets a check pointed at the artefact that leaks.
   */
  test("the refusal names no consumer repo — it is printed to other consumers", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const [msg] = protect1(root, facts({ strict: true })).fails;

    expect(msg).toContain("on a real consumer");
    expect(msg).not.toContain("asaCommandCenter");
    // The citation that replaces the name has to actually be there, or the
    // detail is simply lost rather than relocated.
    expect(msg).toContain("rungate#909");
  });
});

// ── The remedy differs by owner type ────────────────────

describe("#909: the remedy differs by owner.type, because the available fix does", () => {
  test("user-owned is told strict:false and is NOT told to enable a merge queue", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const [msg] = protect1(root, facts({ ownerType: "User" })).fails;

    expect(msg).toContain("GitHub restricts merge queues to ORGANIZATION-owned repositories");
    expect(msg).toContain("Set required_status_checks.strict = false");
    // The whole defect this criterion exists to prevent: advice that cannot
    // be followed on this repo at any price.
    expect(msg).not.toContain("Enable a merge queue");
  });

  test("organization-owned is told to enable a merge queue, and is not told to relax strict", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const [msg] = protect1(root, facts({ ownerType: "Organization" })).fails;

    expect(msg).toContain("Enable a merge queue");
    expect(msg).toContain("merge_group:");
    expect(msg).not.toContain("Set required_status_checks.strict = false");
  });

  test("the two remedies are not the same string — one message for both is the bug", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const user = protect1(root, facts({ ownerType: "User" })).fails[0];
    const org = protect1(root, facts({ ownerType: "Organization" })).fails[0];
    expect(user).not.toBe(org);
  });
});

// ── push-CI gates the strict:false advice ───────────────

describe("#909: strict:false is not advised without CI on push to the default branch", () => {
  test("required contexts that run only on pull_request produce a REFUSAL, not the advice", () => {
    const root = project({ ".github/workflows/ci.yml": PR_ONLY_CI });
    const run = protect1(root, facts({ ownerType: "User", strict: true }));

    expect(run.failCount).toBe(1);
    const [msg] = run.fails;
    expect(msg).toContain("REFUSING to recommend strict: false");
    expect(msg).toContain("test, gates");
    expect(msg).toContain("semantic conflict");
    expect(msg).not.toContain("Set required_status_checks.strict = false");
  });

  test("a project with no .github/workflows at all refuses rather than advising", () => {
    const root = project({ "README.md": "# no ci here\n" });
    const [msg] = protect1(root, facts({ ownerType: "User", strict: true })).fails;

    expect(msg).toContain("UNMEASURED push-CI");
    expect(msg).toContain("REFUSING to recommend strict: false");
  });

  test("with push-CI present the same repo DOES get the advice — the refusal is not unconditional", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const [msg] = protect1(root, facts({ ownerType: "User", strict: true })).fails;
    expect(msg).toContain("Set required_status_checks.strict = false");
    expect(msg).not.toContain("REFUSING to recommend strict: false");
  });
});

// ── UNMEASURED is never a pass ──────────────────────────

describe("#909: an unreadable repo reports UNMEASURED and does not look like a clean one", () => {
  /**
   * The 403 the default Actions token gets. `githubProtectionProbe` turns it
   * into exactly this facts object — see its `partial(...)` path — so the
   * string planted here is the string production produces.
   */
  const FORBIDDEN = {
    ...unreadableFacts(
      "someone/consumer",
      "GET /repos/someone/consumer/branches/main/protection failed — HTTP 403: Resource not accessible " +
        "by integration — this endpoint requires ADMIN on the repository, and the default GitHub " +
        "Actions token does not have it, so this is the ordinary outcome in CI rather than an error",
    ),
    branch: "main",
    ownerType: "User",
  } as ProtectionFacts;

  test("a 403 records one UNMEASURED finding and fails nothing", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const run = protect1(root, FORBIDDEN);

    expect(run.failCount).toBe(0);
    expect(run.fails).toEqual([]);
    expect(run.warns).toHaveLength(1);
    expect(run.warns[0].startsWith("UNMEASURED:")).toBe(true);
    expect(run.warns[0]).toContain("HTTP 403");
    expect(run.warns[0]).toContain("requires ADMIN");
    expect(run.warns[0]).toContain("NOT the same as nothing being wrong");
  });

  test("a 403 and a correctly-configured repo are distinguishable from the findings alone", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const forbidden = protect1(root, FORBIDDEN);
    const clean = protect1(root, facts({ strict: false }));

    // Both suites are green. That is not the distinction, and a report keyed
    // on red/green alone would call these the same repo.
    expect(forbidden.red).toBe(false);
    expect(clean.red).toBe(false);
    // The distinction is the recorded finding, and it exists.
    expect(forbidden.warns.length).toBeGreaterThan(0);
    expect(clean.warns).toEqual([]);
  });

  /**
   * The measured non-admin response, which is a 404 and not a 403.
   *
   * Probed against `oven-sh/bun` on 2026-10-21 with a token holding no admin
   * there: `GET /branches/main` said `protected: true`, and
   * `GET /branches/main/protection` said 404 — the same status an unprotected
   * branch returns. It is UNMEASURED for the same reason the 403 is, and the
   * `getBranch` pre-call in `githubProtectionProbe` is what keeps it from
   * being mistaken for "no protection configured".
   */
  const NOT_FOUND = {
    ...unreadableFacts(
      "someone/consumer",
      "GET /repos/someone/consumer/branches/main/protection failed — HTTP 404: Not Found — this " +
        "endpoint requires ADMIN on the repository, and the default GitHub Actions token does not " +
        "have it, so this is the ordinary outcome in CI rather than an error",
    ),
    branch: "main",
    ownerType: "Organization",
  } as ProtectionFacts;

  test("a 404 from the admin-only endpoint is UNMEASURED, not 'no protection configured'", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const run = protect1(root, NOT_FOUND);

    expect(run.failCount).toBe(0);
    expect(run.warns).toHaveLength(1);
    expect(run.warns[0].startsWith("UNMEASURED:")).toBe(true);
    expect(run.warns[0]).toContain("HTTP 404");
  });

  test("no origin remote is UNMEASURED too, not a silent skip", () => {
    const root = project({ "README.md": "# detached\n" });
    const file = join(mkdtempSync(join(tmpdir(), "rungate-909-nosub-")), "probe.test.ts");
    scratch.push(dirname(file));
    writeFileSync(
      file,
      `import { test } from "bun:test";\n` +
        `import { runBranchProtectionValidation, getFindings, clearFindings } from ${JSON.stringify(CONFORMITY)};\n` +
        `clearFindings();\n` +
        `let probed = false;\n` +
        `runBranchProtectionValidation(${JSON.stringify(root)}, {\n` +
        `  probe: async () => { probed = true; throw new Error("the probe must not run without a subject"); },\n` +
        `  subject: () => null,\n` +
        `});\n` +
        `test("zz-report", () => {\n` +
        `  console.log("P:" + probed);\n` +
        `  console.log("F:" + JSON.stringify(getFindings().filter(f => f.ruleId === "PROTECT-1")));\n` +
        `});\n`,
    );
    const r = spawnSync("bun", ["test", file], { cwd: REPO, encoding: "utf-8" });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const found = JSON.parse(out.match(/F:(\[.*\])/)?.[1] ?? "null") as
      | Array<{ severity: string; message: string }>
      | null;
    if (found === null) throw new Error(`the probe suite never reported findings:\n${out}`);

    expect(out).toContain("P:false");
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe("WARN");
    expect(found[0].message.startsWith("UNMEASURED:")).toBe(true);
  });
});

// ── The classification, unit by unit ────────────────────

const PUSH_OK: PushCiReading = {
  onPush: ["test", "gates"],
  missing: [],
  cannotRunOnPush: [],
  unmeasured: null,
};

describe("#909: readMergeSerialisation reaches PASS only on positive evidence", () => {
  test("strict:false passes and says what it kept", () => {
    const r = readMergeSerialisation(facts({ strict: false }), PUSH_OK);
    expect(r.verdict).toBe("PASS");
    expect(r.reason).toContain("test, gates");
    expect(r.remedy).toBe("");
  });

  test("an unread strict is UNMEASURED, not a pass", () => {
    const r = readMergeSerialisation(facts({ strict: null }), PUSH_OK);
    expect(r.verdict).toBe("UNMEASURED");
  });

  test("strict:true with an unknown owner type is UNMEASURED, because the remedy is unknown", () => {
    const r = readMergeSerialisation(facts({ strict: true, ownerType: null }), PUSH_OK);
    expect(r.verdict).toBe("UNMEASURED");
    expect(r.reason).toContain("the remedy differs by it");
    expect(r.remedy).toBe("");
  });

  test("strict:true behind an enabled merge queue passes — that is what strict is for", () => {
    const r = readMergeSerialisation(
      facts({ strict: true, ownerType: "Organization", mergeQueueEnabled: true }),
      PUSH_OK,
    );
    expect(r.verdict).toBe("PASS");
    expect(r.mergeQueuePossible).toBe(true);
  });

  test("a merge queue reported as absent does not excuse strict:true — only an explicit true does", () => {
    for (const mergeQueueEnabled of [null, false] as const) {
      const r = readMergeSerialisation(
        facts({ strict: true, ownerType: "Organization", mergeQueueEnabled }),
        PUSH_OK,
      );
      expect(r.verdict).toBe("FAIL");
    }
  });

  test("a user-owned repo is told a merge queue is impossible, not merely unconfigured", () => {
    const r = readMergeSerialisation(facts({ strict: true, ownerType: "User" }), PUSH_OK);
    expect(r.mergeQueuePossible).toBe(false);
    expect(r.reason).toContain("422");
  });
});

// ── The push-CI reading ─────────────────────────────────

describe("#909: readPushCi distinguishes 'no push trigger' from 'did not look'", () => {
  test("push to the default branch covers the jobs that workflow declares", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const r = readPushCi(root, ["test", "gates"], "main");
    expect(r.unmeasured).toBeNull();
    expect(r.onPush).toEqual(["test", "gates"]);
    expect(r.missing).toEqual([]);
  });

  test("a pull_request-only workflow leaves every required context missing", () => {
    const root = project({ ".github/workflows/ci.yml": PR_ONLY_CI });
    const r = readPushCi(root, ["test", "gates"], "main");
    expect(r.unmeasured).toBeNull();
    expect(r.missing).toEqual(["test", "gates"]);
  });

  test("a push filter naming another branch does not count for this one", () => {
    const root = project({
      ".github/workflows/ci.yml": PUSH_CI.replace("      - main", "      - release"),
    });
    expect(readPushCi(root, ["test"], "main").missing).toEqual(["test"]);
    expect(readPushCi(root, ["test"], "release").missing).toEqual([]);
  });

  test("an absent workflows directory is UNMEASURED and not an empty 'nothing missing'", () => {
    const root = project({ "README.md": "# none\n" });
    const r = readPushCi(root, ["test"], "main");
    expect(r.unmeasured).toContain("UNMEASURED push-CI");
    // The field that would otherwise be read as "all clear".
    expect(r.missing).toEqual([]);
  });

  test("a context required by protection but declared in no workflow is missing", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    expect(readPushCi(root, ["test", "ai-review"], "main").missing).toEqual(["ai-review"]);
  });
});

// ── #1503: a push trigger it can SEE is not a review it can GET ─────────

/**
 * A push-triggered `ai-review` job that runs the event-restricted action.
 *
 * This is the shape PR #1502 produces, and it is the defect: the trigger is
 * real, PROTECT-1's parser reads it correctly, and the action throws
 * `Unsupported event type: push` the moment it starts. The generated job
 * wraps it in `continue-on-error: true`, so the JOB reports success — which
 * is why nothing downstream ever noticed.
 */
const RESTRICTED_CI = `name: AI Review

on:
  push:
    branches:
      - main
  pull_request:
    branches:
      - main

jobs:
  ai-review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Run the AI review
        continue-on-error: true
        uses: anthropics/claude-code-action@5eb090f3c3afd701a0672cd32981197ca27688f6 # v1
`;

/**
 * Byte-identical to {@link RESTRICTED_CI} except for the action it runs.
 *
 * The control for every case below: ONE variable differs, so a reading that
 * classified on anything else — the job name, the `continue-on-error`, the
 * presence of a `uses:` at all — would answer the same for both and the
 * contrast would measure nothing
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
const UNRESTRICTED_CI = RESTRICTED_CI.replace(
  "anthropics/claude-code-action@5eb090f3c3afd701a0672cd32981197ca27688f6",
  "some-org/an-ordinary-action@5eb090f3c3afd701a0672cd32981197ca27688f6",
);

describe("#1503: readPushCi counts a context that cannot run on push apart", () => {
  test("a restricted context is in cannotRunOnPush and in NEITHER other list", () => {
    const root = project({ ".github/workflows/ai-review.yml": RESTRICTED_CI });
    const r = readPushCi(root, ["ai-review"], "main");
    expect(r.unmeasured).toBeNull();
    expect(r.cannotRunOnPush).toEqual(["ai-review"]);
    // Both of these would hide the defect, in opposite directions: `onPush`
    // clears strict:false vacuously, `missing` prints "add a push trigger".
    expect(r.onPush).toEqual([]);
    expect(r.missing).toEqual([]);
  });

  test("THE CONTROL: the same file running an ordinary action is plain onPush", () => {
    expect(UNRESTRICTED_CI, "the action swap changed nothing — the control is vacuous")
      .not.toEqual(RESTRICTED_CI);
    const root = project({ ".github/workflows/ai-review.yml": UNRESTRICTED_CI });
    const r = readPushCi(root, ["ai-review"], "main");
    expect(r.onPush).toEqual(["ai-review"]);
    expect(r.cannotRunOnPush).toEqual([]);
  });

  test("a job that runs the claude CLI directly (AI_REVIEW_CLAUDE_EXECUTABLE, no action) is restricted too", () => {
    const direct = UNRESTRICTED_CI.replace(
      "      - uses: actions/checkout@v4\n",
      "      - uses: actions/checkout@v4\n      - name: Fan out\n        env:\n          AI_REVIEW_CLAUDE_EXECUTABLE: /usr/bin/claude\n        run: echo review\n",
    );
    expect(direct, "the marker was not planted — the case is vacuous").toContain("AI_REVIEW_CLAUDE_EXECUTABLE");
    const withMarker = readPushCi(project({ ".github/workflows/ai-review.yml": direct }), ["ai-review"], "main");
    expect(withMarker.cannotRunOnPush).toEqual(["ai-review"]);
    expect(withMarker.onPush).toEqual([]);
    // THE CONTROL: the same file without the marker is plain onPush.
    const without = readPushCi(project({ ".github/workflows/ai-review.yml": UNRESTRICTED_CI }), ["ai-review"], "main");
    expect(without.onPush).toEqual(["ai-review"]);
    expect(without.cannotRunOnPush).toEqual([]);
  });

  test("a genuine context beside a restricted one keeps its credit", () => {
    const root = project({
      ".github/workflows/ci.yml": PUSH_CI,
      ".github/workflows/ai-review.yml": RESTRICTED_CI,
    });
    const r = readPushCi(root, ["test", "gates", "ai-review"], "main");
    expect(r.onPush).toEqual(["test", "gates"]);
    expect(r.cannotRunOnPush).toEqual(["ai-review"]);
    expect(r.missing).toEqual([]);
  });

  test("a restricted action in a workflow with NO push trigger stays missing", () => {
    // The restriction is only reachable through the push scan, so the two
    // states cannot collapse into each other.
    const root = project({
      ".github/workflows/ai-review.yml": RESTRICTED_CI.replace(/\n  push:\n    branches:\n      - main\n/, "\n"),
    });
    const r = readPushCi(root, ["ai-review"], "main");
    expect(r.missing).toEqual(["ai-review"]);
    expect(r.cannotRunOnPush).toEqual([]);
  });

  test("the action match is not a prefix match", () => {
    const root = project({
      ".github/workflows/ai-review.yml": RESTRICTED_CI.replace(
        "anthropics/claude-code-action@",
        "anthropics/claude-code-action-nightly@",
      ),
    });
    expect(readPushCi(root, ["ai-review"], "main").cannotRunOnPush).toEqual([]);
  });

  test("the restricted set is closed in source and names the measured action", () => {
    expect(EVENT_RESTRICTED_ACTIONS).toContain("anthropics/claude-code-action");
    expect(EVENT_RESTRICTED_ACTIONS.length).toBeGreaterThan(0);
  });
});

describe("#1503: the verdict refuses on a context that cannot run on push", () => {
  const RESTRICTED_ONLY: PushCiReading = {
    onPush: [],
    missing: [],
    cannotRunOnPush: ["ai-review"],
    unmeasured: null,
  };

  test("a repo whose only push context throws is NOT told strict:false is safe", () => {
    const r = readMergeSerialisation(
      facts({ strict: true, ownerType: "User", contexts: ["ai-review"] }),
      RESTRICTED_ONLY,
    );
    expect(r.verdict).toBe("FAIL");
    expect(r.reason).toContain("UNMEASURED");
    expect(r.reason).toContain("ai-review");
    // It must not reach the clear, whose sentence is the one that was wrong.
    expect(r.reason).not.toContain("so the safe remedy is available");
    // And it must not print the remedy that produced this state.
    expect(r.remedy).not.toContain("on: push: branches:");
    expect(r.remedy).toContain("Adding more push triggers will not fix it");
  });

  test("a repo where the suite GENUINELY runs on push is still cleared", () => {
    // Or the fix is a refusal that fires on everyone, which reviews nothing
    // and teaches people to click past it.
    const r = readMergeSerialisation(
      facts({ strict: true, ownerType: "User", contexts: ["test", "gates"] }),
      PUSH_OK,
    );
    expect(r.reason).toContain("so the safe remedy is available");
    expect(r.remedy).toContain("Set required_status_checks.strict = false");
  });

  test("THE MUTATION the issue names: restore the trigger-presence proxy", () => {
    // The old reading credited any context whose workflow declared a push
    // trigger, which for the input above means `onPush: ["ai-review"]` and
    // an empty `cannotRunOnPush`. Fed that, the verdict clears — so the
    // refusal above is carried by the split and by nothing else.
    const proxy: PushCiReading = { ...RESTRICTED_ONLY, onPush: ["ai-review"], cannotRunOnPush: [] };
    const r = readMergeSerialisation(
      facts({ strict: true, ownerType: "User", contexts: ["ai-review"] }),
      proxy,
    );
    expect(r.reason).toContain("so the safe remedy is available");
  });

  test("no contexts at all still reads as nothing lost, not as a restriction", () => {
    const r = readMergeSerialisation(
      facts({ strict: true, ownerType: "User", contexts: [] }),
      { onPush: [], missing: [], cannotRunOnPush: [], unmeasured: null },
    );
    expect(r.reason).toContain("No contexts are required");
  });
});

describe("#909: the YAML this reads", () => {
  test("push: with no branches filter fires on every branch", () => {
    expect(runsOnPushTo("on:\n  push:\njobs:\n  test:\n    runs-on: x\n", "anything")).toBe(true);
  });

  test("the quoted 'on' key is read — unquoted on is a YAML 1.1 boolean and files quote it", () => {
    const quoted = PUSH_CI.replace(/^on:/m, `"on":`);
    expect(runsOnPushTo(quoted, "main")).toBe(true);
    expect(runsOnPushTo(PUSH_CI.replace(/^on:/m, `'on':`), "main")).toBe(true);
  });

  test("the flow sequence form of branches is read", () => {
    const flow = "on:\n  push:\n    branches: [main, release]\njobs:\n  test:\n    runs-on: x\n";
    expect(runsOnPushTo(flow, "main")).toBe(true);
    expect(runsOnPushTo(flow, "topic")).toBe(false);
  });

  test("branches-ignore inverts the question", () => {
    const y = "on:\n  push:\n    branches-ignore:\n      - gh-pages\njobs:\n  test:\n    runs-on: x\n";
    expect(runsOnPushTo(y, "main")).toBe(true);
    expect(runsOnPushTo(y, "gh-pages")).toBe(false);
  });

  test("a workflow with no push trigger at all is not a push workflow", () => {
    expect(runsOnPushTo(PR_ONLY_CI, "main")).toBe(false);
    expect(runsOnPushTo("jobs:\n  test:\n    runs-on: x\n", "main")).toBe(false);
  });

  test("a job's name: is its context, because that is what protection records", () => {
    const y = "on:\n  push:\njobs:\n  test:\n    name: Suite\n    runs-on: x\n  gates:\n    runs-on: x\n";
    expect(jobContextNames(y)).toEqual(["Suite", "gates"]);
  });

  test("glob branch patterns match the way GitHub's filters do", () => {
    expect(branchPatternMatches("main", "main")).toBe(true);
    expect(branchPatternMatches("main", "mainline")).toBe(false);
    expect(branchPatternMatches("releases/*", "releases/v1")).toBe(true);
    expect(branchPatternMatches("releases/*", "releases/v1/hotfix")).toBe(false);
    expect(branchPatternMatches("releases/**", "releases/v1/hotfix")).toBe(true);
  });
});

// ── The payload reading ─────────────────────────────────

describe("#909: protectionFactsFromPayload", () => {
  test("protection with no required_status_checks is measured not-strict, not unread", () => {
    const f = protectionFactsFromPayload("o/r", "main", "User", { required_pull_request_reviews: {} });
    expect(f.strict).toBe(false);
    expect(f.unreadable).toBeNull();
    expect(f.contexts).toEqual([]);
  });

  test("both the legacy contexts list and the current checks list are read", () => {
    const f = protectionFactsFromPayload("o/r", "main", "User", {
      required_status_checks: { strict: true, contexts: ["test"], checks: [{ context: "test" }, { context: "gates" }] },
    });
    expect(f.strict).toBe(true);
    expect(f.contexts).toEqual(["test", "gates"]);
  });

  test("a strict field of the wrong type is null, not coerced to a pass", () => {
    const f = protectionFactsFromPayload("o/r", "main", "User", { required_status_checks: { contexts: [] } });
    expect(f.strict).toBeNull();
  });
});

// ── It reads. It never writes. ──────────────────────────

describe("#909: the gate never mutates branch protection", () => {
  /**
   * Structural, because the behavioural version of this assertion cannot be
   * written: proving a module does not make a request requires knowing every
   * request it could make. What CAN be proved is that the source contains no
   * mutating call at all, and #909 puts the write out of scope precisely
   * because a tool that silently rewrites a repo's security settings is a
   * worse problem than the one it fixes.
   */
  test("lib/branch-protection.ts contains no mutating HTTP verb or Octokit write", () => {
    const src = readFileSync(join(REPO, "lib", "branch-protection.ts"), "utf-8");
    const code = src
      .split("\n")
      .filter(l => !/^\s*(\*|\/\*|\/\/)/.test(l))
      .join("\n");
    for (const forbidden of [
      "updateBranchProtection",
      "deleteBranchProtection",
      "createOrUpdate",
      '"PUT',
      '"POST',
      '"PATCH',
      '"DELETE',
      ".put(",
      ".post(",
      ".patch(",
      ".delete(",
    ]) {
      expect(code).not.toContain(forbidden);
    }
  });

  test("the refusal hands over a READ-ONLY command and not a fix-it-for-me one", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const [msg] = protect1(root, facts({ ownerType: "User", strict: true })).fails;
    expect(msg).toContain("this check reads and refuses and never writes protection");
    expect(msg).toContain("gh api repos/someone/consumer/branches/main/protection -q .required_status_checks");
  });
});

// ── Both wiring sides (#208: the generated suite and the real one) ──────

describe("#909: PROTECT-1 is wired into the suite consumers actually run", () => {
  test("the generated conformity suite calls it", async () => {
    const { generateConformityTest } = await import("../lib/scaffold/steps");
    expect(generateConformityTest(REPO)).toContain("runBranchProtectionValidation(ROOT");
  });

  test("this repo's own conformity suite calls it", () => {
    const suite = readFileSync(join(REPO, "test", "scaffold-conformity.test.ts"), "utf-8");
    expect(suite).toContain("runBranchProtectionValidation(ROOT");
  });
});

/**
 * PROTECT-2 (#1650, CRC-C3) — a finding nobody answered blocks the merge.
 *
 * ## The regression this exists for, measured
 *
 * `required_conversation_resolution` was applied on this repo 2026-10-23,
 * read `true` from the API 2026-10-25, and observably gating through
 * 2026-10-27: three pull requests each sat at `BLOCKED` on ONE unresolved
 * thread with every required check green, and each flipped to `CLEAN` when
 * that thread was resolved — same head, no push, no re-run.
 *
 * On 2026-11-07 the field read `false`, and PR #1857 merged carrying five
 * unresolved threads, two of them not outdated. **Nothing in the tree read
 * the field.** The protection endpoint's `PUT` replaces the whole object, so
 * an update omitting it turns it off and returns 200 — no event, no error,
 * and the spec went on recording it as applied for thirteen days.
 *
 * ## Proof it can fail
 *
 * Every spawned case plants `strict: false` and push-CI, so PROTECT-1 passes
 * and the only thing that can redden the suite is PROTECT-2. One variable
 * differs between the red case and its control.
 *
 * | Fixture | `conversationResolution` | threads step | Spawned suite |
 * |---|---|---|---|
 * | ai-review opens threads | `false` | present | **1 red** — PROTECT-2 FAIL |
 * | ai-review opens threads | `true`  | present | **0 red**, 0 findings |
 * | no thread producer       | `false` | absent  | **0 red**, 0 findings |
 * | unreadable protection    | unread  | present | **0 red**, 1 WARN `UNMEASURED:` |
 */
const THREADS_CI = `${PUSH_CI}
  review:
    runs-on: ubuntu-latest
    steps:
      - name: Post this round's findings onto the diff
        id: ${THREAD_PRODUCER_STEP_ID}
        run: bun bin/rungate.ts ai-review-threads
`;

/** The same tree with the producing STEP removed and the prose left behind. */
const THREADS_PROSE_ONLY = `${PUSH_CI}
  review:
    runs-on: ubuntu-latest
    steps:
      # ${THREAD_PRODUCER_STEP_ID} used to post findings here; it was removed
      - run: echo "AI_REVIEW_THREADS_PATH=${THREAD_PRODUCER_STEP_ID}.json"
`;

const dispositionFacts = (over: Partial<ProtectionFacts> = {}) =>
  facts({ strict: false, ...over });

describe("#1650: PROTECT-2 goes red when a review opens threads nothing has to answer", () => {
  test("threads produced and the setting OFF is 1 red; turning it on is the ONLY change that clears it", () => {
    const root = project({ ".github/workflows/ai-review.yml": THREADS_CI });
    const off = protect1(root, dispositionFacts({ conversationResolution: false }), "PROTECT-2");
    expect(off.red, off.fails.join("\n")).toBe(true);
    expect(off.fails).toHaveLength(1);

    // One variable differs. Same tree, same facts, same probe.
    const on = protect1(root, dispositionFacts({ conversationResolution: true }), "PROTECT-2");
    expect(on.red, on.fails.concat(on.warns).join("\n")).toBe(false);
    expect(on.fails).toHaveLength(0);
    expect(on.warns).toHaveLength(0);
  });

  test("the refusal names what is unguarded and what to do, including the PUT trap", () => {
    const root = project({ ".github/workflows/ai-review.yml": THREADS_CI });
    const r = protect1(root, dispositionFacts({ conversationResolution: false }), "PROTECT-2");
    const m = r.fails[0] ?? "";
    expect(m).toContain("required_conversation_resolution is OFF");
    expect(m, "the reader has to know which file opens them").toContain("ai-review.yml");
    expect(
      m,
      "a remedy that does not warn about the whole-object PUT reproduces the regression",
    ).toContain("omits a field silently");
    expect(m, "and the clearing procedure is where the next question goes").toContain(
      "reference/clearing-a-false-positive.md",
    );
    // #5106: a person with no rule is told the command that writes it, not only Settings.
    expect(m, "the command that writes the rule").toContain(`\`${PROTECT_COMMAND}\``);
    expect(m, "what it sets, what it needs, how to undo it").toContain(PROTECT_WRITE_NOTE);
  });

  // THE PRECONDITION, and the case that stops this gate being advice nobody
  // can act on. A tree that opens no threads has nothing for the setting to
  // gate; refusing there would tell an operator to configure something that
  // changes nothing, which is how a gate gets switched off.
  test("CONTROL: the same OFF setting is NOT a finding when nothing opens a thread", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const r = protect1(root, dispositionFacts({ conversationResolution: false }), "PROTECT-2");
    expect(r.red, r.fails.join("\n")).toBe(false);
    expect(r.fails).toHaveLength(0);
    expect(r.warns).toHaveLength(0);
  });

  test("an unreadable protection reading is UNMEASURED, not a clean one", () => {
    const root = project({ ".github/workflows/ai-review.yml": THREADS_CI });
    const r = protect1(root, unreadableFacts("someone/consumer", "403 from the API"), "PROTECT-2");
    expect(r.red).toBe(false);
    expect(r.fails).toHaveLength(0);
    expect(r.warns).toHaveLength(1);
    expect(r.warns[0]).toStartWith("UNMEASURED:");
  });
});

describe("#1650: readThreadProducer tells a producer from prose about one", () => {
  test("a declaring `id:` line is a producer, and names the file", () => {
    const root = project({ ".github/workflows/ai-review.yml": THREADS_CI });
    const r = readThreadProducer(root);
    expect(r.produces).toBe(true);
    expect(r.where).toBe("ai-review.yml");
    expect(r.unmeasured).toBeNull();
  });

  // The detector has to be narrower than "the string appears". The real
  // workflow mentions `ai-review-threads` in a comment and in three env
  // values; a substring match reports a producer in a tree that deleted the
  // step and left the prose — `.claude/rules/checks-must-be-able-to-fail.md`,
  // second shape.
  test("the same words in a comment and an env value are NOT a producer", () => {
    const root = project({ ".github/workflows/ai-review.yml": THREADS_PROSE_ONLY });
    expect(THREADS_PROSE_ONLY, "the fixture must contain the string, or this proves nothing")
      .toContain(THREAD_PRODUCER_STEP_ID);
    const r = readThreadProducer(root);
    expect(r.produces).toBe(false);
    expect(r.unmeasured).toBeNull();
  });

  test("an absent workflows directory is UNMEASURED, not 'no producer'", () => {
    const r = readThreadProducer(project({ "README.md": "nothing here" }));
    expect(r.produces).toBe(false);
    expect(r.unmeasured, "an unread tree reporting no producer clears the gate vacuously")
      .not.toBeNull();
  });
});

describe("#1650: readFindingDisposition reaches PASS only on positive evidence", () => {
  const produces: ThreadProducerReading = { produces: true, where: "ai-review.yml", unmeasured: null };
  const none: ThreadProducerReading = { produces: false, where: null, unmeasured: null };

  test("threads plus the setting on is the only PASS that is about the setting", () => {
    const r = readFindingDisposition(dispositionFacts({ conversationResolution: true }), produces);
    expect(r.verdict).toBe("PASS");
    expect(r.reason).toContain("blocks the merge");
  });

  test("threads plus the setting off FAILS", () => {
    const r = readFindingDisposition(dispositionFacts({ conversationResolution: false }), produces);
    expect(r.verdict).toBe("FAIL");
    expect(r.remedy).not.toBe("");
  });

  // An absent key and a false one are different facts. Reading the absence as
  // off would FAIL every repo whose payload simply did not mention it.
  test("a payload that said nothing is UNMEASURED, not off", () => {
    const r = readFindingDisposition(dispositionFacts({ conversationResolution: null }), produces);
    expect(r.verdict).toBe("UNMEASURED");
    expect(r.remedy, "nothing was established, so there is nothing to remedy").toBe("");
  });

  test("an unread producer is UNMEASURED even when the setting IS readable", () => {
    const r = readFindingDisposition(dispositionFacts({ conversationResolution: false }), {
      produces: false,
      where: null,
      unmeasured: ".github/workflows is unreadable",
    });
    expect(r.verdict, "the protection reading alone cannot decide the setting's relevance")
      .toBe("UNMEASURED");
  });

  test("no producer passes, and says that is why rather than saying the setting is fine", () => {
    const r = readFindingDisposition(dispositionFacts({ conversationResolution: false }), none);
    expect(r.verdict).toBe("PASS");
    expect(r.reason).toContain("nothing for required_conversation_resolution to gate");
  });
});

describe("#1650: the field is parsed from the shape the endpoint actually answers", () => {
  test("{enabled:false} is false, not truthy", () => {
    const f = protectionFactsFromPayload("o/n", "main", "User", {
      required_conversation_resolution: { enabled: false },
    });
    expect(f.conversationResolution).toBe(false);
  });

  test("{enabled:true} is true", () => {
    const f = protectionFactsFromPayload("o/n", "main", "User", {
      required_conversation_resolution: { enabled: true },
    });
    expect(f.conversationResolution).toBe(true);
  });

  test("an absent key is null — unestablished, not off", () => {
    expect(protectionFactsFromPayload("o/n", "main", "User", {}).conversationResolution).toBeNull();
  });

  test("the live payload shape from 2026-11-07 parses to false", () => {
    // Trimmed from the real response, which is what caught this.
    const f = protectionFactsFromPayload("hornjason/rungate", "main", "User", {
      required_status_checks: { strict: false, contexts: ["test", "ai-review"] },
      enforce_admins: { enabled: true },
      required_conversation_resolution: { enabled: false },
    });
    expect(f.conversationResolution).toBe(false);
    expect(f.strict, "the rest of the payload must still parse").toBe(false);
  });
});

/**
 * #1858 round 1 — the three findings ai-review raised on the PR that added
 * PROTECT-2, each with the case that would have caught it.
 *
 * All three were real and all three were mine. The first two are the ones
 * worth a permanent case: a branch ORDER that only misfires on a combination
 * no case paired, and a constant that agreed with the generator's by
 * coincidence.
 */
describe("#1858: the verdict does not depend on a fact that cannot change it", () => {
  const produces: ThreadProducerReading = { produces: true, where: "ai-review.yml", unmeasured: null };
  const none: ThreadProducerReading = { produces: false, where: null, unmeasured: null };

  // THE COMBINATION NOTHING PAIRED. The unreadable-protection case only ever
  // ran against a tree that DID produce threads, and the no-producer case
  // only ever ran against READABLE facts — so the ordinary state of a
  // consumer (neither adopted nor admin-scoped) was the one square of the
  // grid no case occupied, and it is the square the bug was in.
  test("no producer plus UNREADABLE protection is a clean PASS, not a warning", () => {
    const r = readFindingDisposition(unreadableFacts("someone/consumer", "403 from the API"), none);
    expect(
      r.verdict,
      "nothing here depends on reading protection, so an unreadable reading cannot change " +
        "the answer — warning about it on every run is how a gate gets switched off",
    ).toBe("PASS");
    expect(r.reason).toContain("nothing for required_conversation_resolution to gate");
  });

  test("CONTROL: the SAME unreadable facts ARE unmeasured once something opens threads", () => {
    const r = readFindingDisposition(unreadableFacts("someone/consumer", "403 from the API"), produces);
    expect(r.verdict, "one variable differs from the case above: the producer").toBe("UNMEASURED");
  });

  // The full grid, so the next branch added here cannot reintroduce an
  // ordering that only shows up on a pairing nobody wrote.
  test("every producer/protection pairing has a stated verdict", () => {
    const grid: Array<[ThreadProducerReading, ProtectionFacts, string]> = [
      [none, unreadableFacts("o/n", "403"), "PASS"],
      [none, dispositionFacts({ conversationResolution: false }), "PASS"],
      [none, dispositionFacts({ conversationResolution: true }), "PASS"],
      [none, dispositionFacts({ conversationResolution: null }), "PASS"],
      [produces, unreadableFacts("o/n", "403"), "UNMEASURED"],
      [produces, dispositionFacts({ conversationResolution: null }), "UNMEASURED"],
      [produces, dispositionFacts({ conversationResolution: false }), "FAIL"],
      [produces, dispositionFacts({ conversationResolution: true }), "PASS"],
      [{ produces: false, where: null, unmeasured: "unreadable workflows" },
        dispositionFacts({ conversationResolution: true }), "UNMEASURED"],
    ];
    for (const [p, f, want] of grid) {
      expect(
        readFindingDisposition(f, p).verdict as string,
        `producer=${p.unmeasured ? "unread" : p.produces}, protection=${f.unreadable ? "unread" : f.conversationResolution}`,
      ).toBe(want);
    }
  });
});

describe("#1858: the step id is the generator's binding, not a second copy of it", () => {
  // Two constants that agree by coincidence are ONE decider with a spare, and
  // this pair fails in the direction that matters: rename the step in the
  // generator alone and readThreadProducer stops matching, `produces` goes
  // false, and PROTECT-2 silently PASSES on a tree that still opens threads.
  // The gate built to catch a silent regression regresses silently.
  test("THREAD_PRODUCER_STEP_ID is AI_REVIEW_THREADS_STEP_ID, by identity not by value", () => {
    expect(THREAD_PRODUCER_STEP_ID).toBe(AI_REVIEW_THREADS_STEP_ID);
    const src = readFileSync(join(REPO, "lib", "branch-protection.ts"), "utf-8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^[ \t]*\/\/.*$/gm, "");
    expect(
      src.match(/["']ai-review-threads["']/),
      "spelling the id here again restores the second decider — re-export the generator's " +
        "constant instead, so a rename moves both",
    ).toBeNull();
    expect(src, "and the re-export must be the generator's own binding").toContain(
      "AI_REVIEW_THREADS_STEP_ID",
    );
  });

  test("the id the generator WRITES is the id the detector matches", () => {
    // Not two assertions about one constant: this runs the real emitter's
    // spelling of the line through the real detector.
    const root = project({
      ".github/workflows/ai-review.yml": `${PUSH_CI}
  review:
    runs-on: ubuntu-latest
    steps:
      - id: ${AI_REVIEW_THREADS_STEP_ID}
        run: bun bin/rungate.ts ai-review-threads
`,
    });
    expect(readThreadProducer(root).produces).toBe(true);
  });
});

/**
 * #1858 round 2 — the id is not this file's value, so it is not this file's
 * to interpolate raw.
 *
 * `THREAD_PRODUCER_STEP_ID` is the generator's constant, imported. A rename
 * to anything containing a regex metacharacter changes what the pattern MEANS
 * rather than throwing: a `.` matches any character, so the detector would
 * report a producer for a step whose id merely resembles the real one — and
 * `readFindingDisposition` would then fail a tree that opens no threads, or
 * pass one that does, depending on which way the near-match fell.
 *
 * The case runs the detector against an id the GENERATOR could plausibly
 * grow, rather than asserting that `escapeRegex` is called.
 */
describe("#1858: a metacharacter in the step id cannot change what the pattern means", () => {
  const SPECIAL = "ai.review+threads";

  test("a near-miss id does NOT match a dotted producer id", () => {
    // With the id interpolated raw, `.` matches any character and `+` makes
    // the preceding one repeatable, so `ai-reviewXthreads` reads as a match.
    // Escaped, only the literal spelling does.
    const near = `${PUSH_CI}
  review:
    runs-on: ubuntu-latest
    steps:
      - id: ai-reviewXXthreads
        run: echo hi
`;
    const exact = `${PUSH_CI}
  review:
    runs-on: ubuntu-latest
    steps:
      - id: ${SPECIAL}
        run: echo hi
`;
    const match = (text: string, id: string) =>
      new RegExp(`^\\s*(?:-\\s*)?id:\\s*["']?${escapeRegexLocal(id)}["']?\\s*$`, "m").test(text);

    expect(match(exact, SPECIAL), "the real spelling must still match").toBe(true);
    expect(
      match(near, SPECIAL),
      "an id differing from the constant must not match it — raw interpolation makes `.` " +
        "match any character and the detector starts reporting producers that are not one",
    ).toBe(false);

    // And the production call goes through the helper, so the property above
    // is the one shipped rather than one this test re-implemented.
    const src = readFileSync(join(REPO, "lib", "branch-protection.ts"), "utf-8");
    expect(src).toContain("escapeRegex(THREAD_PRODUCER_STEP_ID)");
  });

  /** The same escaping the module uses, spelled here so the case is self-contained. */
  function escapeRegexLocal(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  test("the real id still resolves a real producer end to end", () => {
    const root = project({ ".github/workflows/ai-review.yml": THREADS_CI });
    expect(readThreadProducer(root).produces).toBe(true);
  });
});

/**
 * #1858 round 3 — the remedy has to be true for BOTH populations that reach
 * FAIL, and one of them has no protection to amend.
 *
 * `githubProtectionProbe` sets `conversationResolution: false` for a branch
 * with no protection at all, which is a measured fact rather than an unread
 * one: nothing is requiring anything, so nothing can hold a merge for an
 * unanswered finding. That reaches the same FAIL as a protected branch with
 * the setting off — and the remedy was written only for the second, telling
 * an operator to "restate every other field" of an object that does not
 * exist.
 *
 * See the thread on the PR for what was re-scoped rather than built here: a
 * remedy TAILORED per population needs a `protected` fact on
 * `ProtectionFacts` that nothing carries today, and testing the probe's own
 * `!isProtected` branch needs a client seam `githubProtectionProbe` does not
 * have. Both are a different change. This makes the sentence true for both.
 */
describe("#1858: the FAIL remedy is actionable for an unprotected branch too", () => {
  const produces: ThreadProducerReading = { produces: true, where: "ai-review.yml", unmeasured: null };

  test("it names the no-protection case rather than presupposing a protection object", () => {
    const r = readFindingDisposition(dispositionFacts({ conversationResolution: false }), produces);
    expect(r.verdict).toBe("FAIL");
    expect(
      r.remedy,
      "an operator on an unprotected branch following this literally has nothing to amend",
    ).toContain("NO protection at all");
    expect(r.remedy).toContain("create the protection rather than amend it");
    // The PUT's own requirement, which is why "just toggle the checkbox" is
    // wrong for a first-time enable.
    expect(
      r.remedy,
      "the endpoint rejects a partial payload, so the remedy has to name the required fields",
    ).toContain("required_status_checks");
    expect(r.remedy).toContain("enforce_admins");
  });

  test("the unprotected branch really does reach FAIL — the premise above is not hypothetical", () => {
    // `conversationResolution: false` is what the probe sets for !isProtected,
    // asserted here so this describe block is about a reachable state rather
    // than a shape nothing produces.
    const unprotected = facts({
      strict: false,
      conversationResolution: false,
      unreadable: null,
    });
    expect(readFindingDisposition(unprotected, produces).verdict).toBe("FAIL");
  });
});

/**
 * #1858 round 4 — one protection reading per run, and none at all when the
 * tree already answers the question.
 *
 * PROTECT-2 called `probe` a second time for the same slug. The cost is three
 * more admin-scoped GETs, and the defect underneath it is worse: **two
 * readings of one branch inside one run can disagree.** This endpoint 403s as
 * its ORDINARY outcome on a consumer's default token, and a secondary rate
 * limit trips on the second round-trip rather than the first — so a run could
 * report PROTECT-1 clean and PROTECT-2 UNMEASURED about the identical branch,
 * with nothing saying which to believe. That is the defect #1852 closed one
 * lane over, reintroduced by the check written to catch another instance of
 * it.
 *
 * And a tree that opens no review thread needs the reading not at all: round
 * 1 put the producer check first inside the classifier because the answer
 * cannot depend on a fact that cannot change it, and the same holds one level
 * up, where it saves the request.
 */
function probeCallCount(root: string, given: ProtectionFacts): number {
  const file = join(mkdtempSync(join(tmpdir(), "rungate-1858-calls-")), "calls.test.ts");
  scratch.push(dirname(file));
  writeFileSync(
    file,
    `import { test } from "bun:test";\n` +
      `import { runBranchProtectionValidation, clearFindings } from ${JSON.stringify(CONFORMITY)};\n` +
      `let calls = 0;\n` +
      `clearFindings();\n` +
      `runBranchProtectionValidation(${JSON.stringify(root)}, {\n` +
      `  probe: async () => { calls++; return ${JSON.stringify(given)}; },\n` +
      `  subject: () => ${JSON.stringify(given.slug)},\n` +
      `});\n` +
      `test("zz-calls", () => { console.log("C:" + calls); });\n`,
  );
  const r = spawnSync("bun", ["test", file], { cwd: REPO, encoding: "utf-8" });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const m = out.match(/C:(\d+)/);
  if (!m) throw new Error(`the counting suite never reported:\n${out}`);
  return Number(m[1]);
}

describe("#1858: the protection endpoint is read once per run, or not at all", () => {
  test("a tree that DOES open threads reads protection exactly once, not twice", () => {
    const root = project({ ".github/workflows/ai-review.yml": THREADS_CI });
    expect(
      probeCallCount(root, dispositionFacts({ conversationResolution: true })),
      "two reads of one branch in one run can disagree — PROTECT-1 clean and PROTECT-2 403 " +
        "about the same branch, with nothing saying which to believe",
    ).toBe(1);
  });

  // A tree with no producer reads once too, and that is PROTECT-1's read.
  //
  // **This case cannot tell a short-circuit from the memo, and saying so is
  // the point.** The first draft of the fix added an early return here on
  // "no producer"; mutating it away reddened nothing — predicted 1, observed
  // 0 — because `factsFor` had already made the second call impossible. The
  // branch was removed rather than kept with a case that could not witness
  // it. What this asserts is the only thing it can: the total is 1 either
  // way, so the memo is what holds the number down.
  test("a tree that opens NO threads also reads once — the memo, not a second call", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    expect(probeCallCount(root, dispositionFacts({ conversationResolution: false }))).toBe(1);
  });
});

/**
 * PROTECT-3 (the convergence spec criterion C2, ADR-032 decision 3) — a security finding blocks the merge.
 *
 * The `analyze` job passes whatever CodeQL finds; only the `CodeQL` check that
 * code scanning creates from the results can go red. So a tree that generates
 * `security-review.yml` and does not require `CodeQL` holds no security
 * finding. One variable differs between each red case and its control.
 *
 * | Fixture | contexts | security-review.yml | Spawned suite |
 * |---|---|---|---|
 * | pass present | test, gates | `analyze` job | **1 red** — PROTECT-3 FAIL |
 * | pass present | + CodeQL | `analyze` job | **0 red**, 0 findings |
 * | no pass | test, gates | absent | **0 red**, 1 WARN (the reading does not cover other workflows) |
 * | pass present, unreadable protection | unread | `analyze` job | **0 red**, 1 WARN `UNMEASURED:` |
 */
const GENERATED_SECURITY_REVIEW = buildSecurityReviewWorkflow({
  runsOn: JSON.stringify("ubuntu-latest"),
  branches: ["main"],
  checkout: "actions/checkout@" + "a".repeat(40),
  init: "github/codeql-action/init@" + "b".repeat(40),
  analyze: "github/codeql-action/analyze@" + "c".repeat(40),
});
const CODEQL_ON_CONFIG = JSON.stringify({ ci: { codeql: true } });

describe("ADR-032 security half: PROTECT-3 goes red when CodeQL runs and is not required", () => {
  const withPass = () =>
    project({
      ".github/workflows/ci.yml": PUSH_CI,
      ".claude/rungate/config.json": CODEQL_ON_CONFIG,
    });

  test("the pass present and CodeQL unrequired is 1 red; requiring CodeQL is the ONLY change that clears it", () => {
    const root = withPass();
    const off = protect1(root, dispositionFacts({ contexts: ["test", "gates"] }), "PROTECT-3");
    expect(off.red, off.fails.join("\n")).toBe(true);
    expect(off.fails).toHaveLength(1);

    const on = protect1(root, dispositionFacts({ contexts: ["test", "gates", "CodeQL"] }), "PROTECT-3");
    expect(on.red, on.fails.concat(on.warns).join("\n")).toBe(false);
    expect(on.fails).toHaveLength(0);
    expect(on.warns).toHaveLength(0);
  });

  test("the refusal names the check, why the analyze job does not hold, and how to add one context", () => {
    const m = protect1(withPass(), dispositionFacts({ contexts: ["test"] }), "PROTECT-3").fails[0] ?? "";
    expect(m).toContain("CodeQL is not a required context");
    expect(m).toContain("required: test");
    expect(m, "a whole-object PUT is the trap; the remedy must point at the one-context POST").toContain(
      "protection/required_status_checks/contexts",
    );
    expect(m, "a context that never reports blocks every merge").toContain("Confirm its exact name");
  });

  test("the remedy names the state it works in: the POST only where checks are already required", () => {
    const post = (sc: "unprotected" | "no-required-checks" | "required-checks") =>
      readSecurityGate(dispositionFacts({ contexts: [], statusChecks: sc }), { present: true, unmeasured: null }).remedy;
    expect(post("required-checks")).toContain("-X POST");
    for (const sc of ["unprotected", "no-required-checks"] as const) {
      expect(post(sc), sc).not.toContain("-X POST");
      expect(post(sc), sc).toContain("404");
    }
  });

  test("CONTROL: the same missing context is NOT a failure in a tree with no security pass, and the operator is told the limit", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const r = protect1(root, dispositionFacts({ contexts: ["test", "gates"] }), "PROTECT-3");
    expect(r.red, r.fails.join("\n")).toBe(false);
    expect(r.fails).toHaveLength(0);
    expect(r.warns).toHaveLength(1);
    expect(r.warns[0]).toContain("does not read other workflows");
  });

  test("the no-pass WARN is absent when ci.codeql is set and CodeQL is required", () => {
    const r = protect1(withPass(), dispositionFacts({ contexts: ["test", "gates", "CodeQL"] }), "PROTECT-3");
    expect(r.warns).toHaveLength(0);
  });

  test("an unreadable protection reading is UNMEASURED, not a clean one", () => {
    const r = protect1(withPass(), unreadableFacts("someone/consumer", "403 from the API"), "PROTECT-3");
    expect(r.red).toBe(false);
    expect(r.fails).toHaveLength(0);
    expect(r.warns).toHaveLength(1);
    expect(r.warns[0]).toStartWith("UNMEASURED:");
  });

  test("readSecurityPass: ci.codeql is the pass; no config, ci.codeql off and an unresolvable config are three readings", () => {
    expect(readSecurityPass(withPass())).toEqual({ present: true, unmeasured: null });
    expect(readSecurityPass(project({ ".github/workflows/ci.yml": PUSH_CI }))).toEqual({ present: false, unmeasured: null });
    // Read exactly, as the generator reads it: the string "true" and 1 are not on.
    for (const codeql of [false, "true", 1, null]) {
      const r = project({ ".claude/rungate/config.json": JSON.stringify({ ci: { codeql } }) });
      expect(readSecurityPass(r), String(codeql)).toEqual({ present: false, unmeasured: null });
    }
    // A workflow file in the generated shape IS a pass, with the switch off or absent: a stale file still runs CodeQL.
    const fileOnly = project({ ".github/workflows/security-review.yml": GENERATED_SECURITY_REVIEW });
    expect(readSecurityPass(fileOnly)).toEqual({ present: true, unmeasured: null });
    const staleOff = project({ ".github/workflows/security-review.yml": GENERATED_SECURITY_REVIEW, ".claude/rungate/config.json": JSON.stringify({ ci: { codeql: false } }) });
    expect(readSecurityPass(staleOff)).toEqual({ present: true, unmeasured: null });
    // A file that cannot be read is UNMEASURED, not a pass and not an absent pass.
    const unreadable = project({ ".github/workflows/security-review.yml/keep": "x" });
    expect(readSecurityPass(unreadable).unmeasured).toContain("could not be read");
    // A config that cannot be parsed is UNMEASURED, never an absent pass.
    const broken = project({ ".claude/rungate/config.json": "{ not json" });
    const r = readSecurityPass(broken);
    expect(r.present).toBe(false);
    expect(r.unmeasured).toContain("could not be resolved");
    const gate = readSecurityGate(dispositionFacts({ contexts: [] }), r);
    expect(gate.verdict, "an unresolvable config is never a PASS or a FAIL").toBe("UNMEASURED");
  });

  // #3563: a hand-edited security-review.yml spelling the reader does not know is UNMEASURED, never PASS.
  const HAND_EDITS: Record<string, string> = {
    "a stub with no CodeQL steps": "x: 1\n",
    "the managed header removed": GENERATED_SECURITY_REVIEW.split("\n").slice(1).join("\n"),
    "the analyze step removed": GENERATED_SECURITY_REVIEW.replace(/^\s*- uses: github\/codeql-action\/analyze@.*$/m, ""),
    "the pull_request trigger removed": GENERATED_SECURITY_REVIEW.replace(/^ {2}pull_request:$/m, "  pull_request_target:"),
    "a paths filter added": GENERATED_SECURITY_REVIEW.replace("  pull_request:\n", "  pull_request:\n    paths: [\"src/**\"]\n"),
    "a job condition added": GENERATED_SECURITY_REVIEW.replace("    runs-on:", "    if: github.actor != 'bot'\n    runs-on:"),
    "a pull_request branch filter added": GENERATED_SECURITY_REVIEW.replace("  pull_request:\n", "  pull_request:\n    branches: [main]\n"),
    "the pull_request types narrowed": GENERATED_SECURITY_REVIEW.replace("types: [opened, synchronize, reopened, edited]", "types: [labeled]"),
    "continue-on-error added": GENERATED_SECURITY_REVIEW.replace("    runs-on:", "    continue-on-error: true\n    runs-on:"),
    "a step condition added": GENERATED_SECURITY_REVIEW.replace("      - uses: github/codeql-action/analyze", "      - if: false\n        uses: github/codeql-action/analyze"),
    "the merge_group trigger removed": GENERATED_SECURITY_REVIEW.replace(/^ {2}merge_group:\n/m, ""),
    "a quoted job condition added": GENERATED_SECURITY_REVIEW.replace("    runs-on:", "    'if': false\n    runs-on:"),
    "a multi-space step condition added": GENERATED_SECURITY_REVIEW.replace("      - uses: github/codeql-action/analyze", "      -   if: false\n        uses: github/codeql-action/analyze"),
    "a merge_group branch filter added": GENERATED_SECURITY_REVIEW.replace(/^ {2}merge_group:\n/m, "  merge_group:\n    branches: [main]\n"),
    "the CodeQL language matrix changed": GENERATED_SECURITY_REVIEW.replace("- language: javascript-typescript", "- language: python"),
    "the language matrix row moved out of the strategy block": GENERATED_SECURITY_REVIEW.replace(/^ {10}- language: actions\n {12}build-mode: none\n/m, "").replace("    steps:\n", "    steps:\n      # - language: actions\n").replace(/^permissions:\n/m, "permissions:\n  # - language: actions\n  # - language: actions\n"),
    "the strategy block lost fail-fast": GENERATED_SECURITY_REVIEW.replace("      fail-fast: false\n", ""),
    "an init step with: input hand-edited": GENERATED_SECURITY_REVIEW.replace("languages: ${{ matrix.language }}", "languages: javascript-typescript"),
    "an analyze step with: upload added": GENERATED_SECURITY_REVIEW.replace("          category:", "          upload: never\n          category:"),
    "security-events: write dropped": GENERATED_SECURITY_REVIEW.replace("      security-events: write\n", ""),
    "the job renamed": GENERATED_SECURITY_REVIEW.replace(/^ {2}analyze:$/m, "  scan:"),
  };
  for (const [name, text] of Object.entries(HAND_EDITS)) {
    test(`a hand-edited security-review.yml (${name}) reads UNMEASURED, never PASS, even with CodeQL required`, () => {
      expect(unrecognisedSecurityWorkflow(text), "the edit must actually change the shape").not.toBeNull();
      const root = project({ ".github/workflows/security-review.yml": text, ".claude/rungate/config.json": CODEQL_ON_CONFIG });
      const pass = readSecurityPass(root);
      expect(pass.unmeasured).toContain("not a spelling this reader knows");
      for (const contexts of [["test"], ["test", "CodeQL"]]) {
        const g = readSecurityGate(dispositionFacts({ contexts }), pass);
        expect(g.verdict, contexts.join(",")).toBe("UNMEASURED");
      }
    });
  }

  test("a dangling security-review.yml symlink is UNMEASURED, not an absent pass", () => {
    const root = project({ ".github/workflows/keep": "x" });
    symlinkSync(join(root, "nowhere"), join(root, ".github", "workflows", "security-review.yml"));
    expect(readSecurityPass(root).unmeasured).toContain("could not be read");
  });

  test("CONTROL: the file as the scaffold writes it (stamped, custom runner and branches) is recognised, and so is this repo's own", () => {
    const stamped = "# generated-sha: df8dfeb9ed518ead\n" + buildSecurityReviewWorkflow({
      runsOn: JSON.stringify(["self-hosted", "linux"]),
      branches: ["main", "release/*"],
      checkout: "actions/checkout@" + "a".repeat(40),
      init: "github/codeql-action/init@" + "b".repeat(40),
      analyze: "github/codeql-action/analyze@" + "c".repeat(40),
    });
    expect(unrecognisedSecurityWorkflow(stamped)).toBeNull();
    const own = join(import.meta.dir, "..", ".github", "workflows", "security-review.yml");
    expect(unrecognisedSecurityWorkflow(readFileSync(own, "utf-8"))).toBeNull();
  });

  test("CONTROL: the generated file itself is recognised, so the refusals above are about the edit", () => {
    expect(unrecognisedSecurityWorkflow(GENERATED_SECURITY_REVIEW)).toBeNull();
    const pass = readSecurityPass(project({ ".github/workflows/security-review.yml": GENERATED_SECURITY_REVIEW }));
    expect(readSecurityGate(dispositionFacts({ contexts: ["test", "CodeQL"] }), pass).verdict).toBe("PASS");
    expect(readSecurityGate(dispositionFacts({ contexts: ["test"] }), pass).verdict).toBe("FAIL");
  });
});

/**
 * PROTECT-4 (ADR-045 decision 8; work toward CRC-B8, which this does not tick) — a tree that generates
 * `ai-review-answered.yml` must require the `ai-review-answered` status, or the
 * status goes red and blocks nothing. One variable differs between red and control.
 *
 * | Fixture | contexts | ai-review-answered.yml | Spawned suite |
 * |---|---|---|---|
 * | workflow present | test, gates | present | **1 red** — PROTECT-4 FAIL |
 * | workflow present | + ai-review-answered | present | **0 red**, 0 findings |
 * | no workflow | test, gates | absent | **0 red**, 0 findings |
 * | workflow present, unreadable protection | unread | present | **0 red**, 1 WARN `UNMEASURED:` |
 */
describe("ADR-045: PROTECT-4 goes red when the answered status is generated and not required", () => {
  const answered = () =>
    project({
      ".github/workflows/ci.yml": PUSH_CI,
      ".github/workflows/ai-review.yml": "name: AI Review\n",
      ".github/workflows/ai-review-answered.yml": "name: AI review answered\n",
    });

  test("the workflow present and the status unrequired is 1 red; requiring it is the ONLY change that clears it", () => {
    const root = answered();
    const off = protect1(root, dispositionFacts({ contexts: ["test", "gates"] }), "PROTECT-4");
    expect(off.red, off.fails.join("\n")).toBe(true);
    expect(off.fails).toHaveLength(1);

    const on = protect1(root, dispositionFacts({ contexts: ["test", "gates", "ai-review-answered"] }), "PROTECT-4");
    expect(on.red, on.fails.concat(on.warns).join("\n")).toBe(false);
    expect(on.fails).toHaveLength(0);
    expect(on.warns).toHaveLength(0);
  });

  test("the refusal names the context, what is required, and the one-context POST", () => {
    const m = protect1(answered(), dispositionFacts({ contexts: ["test"] }), "PROTECT-4").fails[0] ?? "";
    expect(m).toContain("ai-review-answered is not a required context");
    expect(m).toContain("required: test");
    expect(m).toContain("protection/required_status_checks/contexts");
    expect(m, "a context that never reports blocks every merge").toContain("Confirm its exact name");
  });

  test("a tree without the workflow is clean: requiring a context nothing sets would block every merge", () => {
    const root = project({ ".github/workflows/ci.yml": PUSH_CI });
    const r = protect1(root, dispositionFacts({ contexts: ["test", "gates"] }), "PROTECT-4");
    expect(r.red).toBe(false);
    expect(r.fails).toHaveLength(0);
    expect(r.warns).toHaveLength(0);
  });

  test("an unreadable protection reading is UNMEASURED, not a clean one", () => {
    const r = protect1(answered(), unreadableFacts("someone/consumer", "403 from the API"), "PROTECT-4");
    expect(r.red).toBe(false);
    expect(r.fails).toHaveLength(0);
    expect(r.warns).toHaveLength(1);
    expect(r.warns[0]).toStartWith("UNMEASURED:");
  });

  test("the remedy names the state it works in: the POST only where checks are already required", () => {
    const remedy = (sc: "unprotected" | "no-required-checks" | "required-checks") =>
      readAnsweredGate(dispositionFacts({ contexts: [], statusChecks: sc }), { present: true, unmeasured: null }).remedy;
    expect(remedy("required-checks")).toContain("-X POST");
    for (const sc of ["unprotected", "no-required-checks"] as const) {
      expect(remedy(sc), sc).toContain("Settings → Branches");
      expect(remedy(sc), sc).not.toContain("-X POST");
    }
  });

  // #5106: the remedy sent a person to Settings and named no command, so a fresh
  // consumer (fleet-sandbox) set the rule by hand though `scaffold --protect` writes it.
  test("#5106: PROTECT-4's remedy names the rungate command in every state, and what it sets and how to undo it", () => {
    for (const sc of ["unprotected", "no-required-checks", "required-checks"] as const) {
      const remedy = readAnsweredGate(dispositionFacts({ contexts: [], statusChecks: sc }), { present: true, unmeasured: null }).remedy;
      expect(remedy, sc).toContain(`\`${PROTECT_COMMAND}\``);
      expect(remedy, sc).toContain(PROTECT_WRITE_NOTE);
    }
    expect(PROTECT_WRITE_NOTE).toContain("GH006");
    expect(PROTECT_WRITE_NOTE).toContain("Actions");
    expect(PROTECT_WRITE_NOTE).toContain("-X DELETE");
    // The undo differs by shape: deleting a rule the person already had drops their other checks.
    expect(PROTECT_WRITE_NOTE).toContain("on a rule you already had, take ai-review-answered out of the required checks, and turn conversation resolution off only if it was off before");
    // A literal, so a flag rename in the CLI cannot leave the constant and its tests agreeing on a dead command.
    expect(PROTECT_COMMAND).toBe("bunx rungate scaffold . --protect --fix");
  });

  test("readAnsweredWorkflow: the file is the reading; an unexaminable path is UNMEASURED, never absent", () => {
    expect(readAnsweredWorkflow(answered())).toEqual({ present: true, unmeasured: null });
    expect(readAnsweredWorkflow(project({ ".github/workflows/ci.yml": PUSH_CI }))).toEqual({ present: false, unmeasured: null });
    // AI Review deleted, answered workflow left behind: nothing fires the status, so the context is not owed.
    expect(
      readAnsweredWorkflow(project({ ".github/workflows/ai-review-answered.yml": "name: x\n" })),
    ).toEqual({ present: false, unmeasured: null });
    // A regular file where the workflows directory should be makes lstat fail with ENOTDIR, not ENOENT.
    const blocked = project({ ".github": "not a directory\n" });
    expect(readAnsweredWorkflow(blocked).unmeasured).toContain("could not be examined");
  });
});
