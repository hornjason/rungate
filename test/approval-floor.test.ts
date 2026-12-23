/**
 * ADR-049 (serves the circuit-breaker criterion): what the breaker asks of a merge. The decision itself,
 * `readBreaker`, is proved in `test/review-circuit-breaker.test.ts`; this file
 * proves the caller's half — who counts as the person, which head they must
 * have approved, and the cap at one. CRC-F5 itself stays unticked until a live
 * reading measures it (`needs: measurement`, ADR-034).
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  APPROVAL_FLOOR_CAP,
  approvalFloorReading,
  humanApprovers,
  isHuman,
  main,
  type PrReview,
} from "../lib/approval-floor";
import { readBreaker, type BreakerReading } from "../lib/review-circuit-breaker";
import type { GuardrailReading } from "../lib/guardrail-rates";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
// Not the fleet's login: no account is built in, the floor takes it from board.pipelineAccount (#5150).
const ACCOUNT = "lane-pipeline-bot";
const WINDOW = { since: "2026-11-01T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z" };

function breakerOf(revert: string, incident: string): BreakerReading {
  const verdict = revert === "ROSE" || incident === "ROSE" ? "TRIPPED" : revert === "HELD" && incident === "HELD" ? "HELD" : "UNMEASURED";
  return readBreaker({
    verdict, unmeasuredReasons: [], commands: [], ref: "main", sha: HEAD, previous: WINDOW, current: WINDOW,
    revert: { trend: revert }, incident: { trend: incident },
  } as unknown as GuardrailReading);
}

/** A project root whose rungate config names (or, with null, leaves unset) board.pipelineAccount. */
function withAccount(root: string, account: string | null): string {
  mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
  writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ project: "w", board: account === null ? {} : { pipelineAccount: account } }));
  return root;
}

const review = (login: string, state: string, oid = HEAD, authorAssociation = "OWNER"): PrReview => ({
  author: { login }, authorAssociation, state, commit: { oid },
});

describe("ADR-049: who is the person the floor asks for", () => {
  test("a human who is not the author", () => {
    expect(isHuman("jason", ACCOUNT, "OWNER", ACCOUNT)).toBe(true);
    expect(isHuman("reviewer", ACCOUNT, "COLLABORATOR", ACCOUNT)).toBe(true);
  });
  test("#5150: no login is built in: the fleet's own bot reads as a person unless board.pipelineAccount names it", () => {
    expect(isHuman("rungate-bot", "jason", "COLLABORATOR", ACCOUNT)).toBe(true);
    expect(isHuman("rungate-bot", "jason", "COLLABORATOR", "rungate-bot")).toBe(false);
    expect(humanApprovers([review("rungate-bot", "APPROVED")], "jason", HEAD, ACCOUNT)).toEqual(["rungate-bot"]);
  });
  test("not the author, not the pipeline account, not a [bot] login, not nobody", () => {
    expect(isHuman("jason", "jason", "OWNER", ACCOUNT)).toBe(false);
    expect(isHuman(ACCOUNT, "jason", "COLLABORATOR", ACCOUNT)).toBe(false);
    expect(isHuman(ACCOUNT.toUpperCase(), "jason", "COLLABORATOR", ACCOUNT), "logins compare case-insensitively").toBe(false);
    expect(isHuman("github-actions[bot]", "jason", "OWNER", ACCOUNT)).toBe(false);
    expect(isHuman("", "jason", "OWNER", ACCOUNT)).toBe(false);
  });
  test("a bot as gh writes it — no [bot] suffix — is not a person: its association is NONE, or it is app/<name>", () => {
    expect(isHuman("github-actions", ACCOUNT, "NONE", ACCOUNT)).toBe(false);
    expect(isHuman("some-review-app", ACCOUNT, "NONE", ACCOUNT)).toBe(false);
    expect(isHuman("app/some-review-app", ACCOUNT, "OWNER", ACCOUNT)).toBe(false);
    expect(isHuman("jason", ACCOUNT, undefined, ACCOUNT)).toBe(false); // no association read: not counted
    expect(humanApprovers([review("github-actions", "APPROVED", HEAD, "NONE")], ACCOUNT, HEAD, ACCOUNT)).toEqual([]);
  });
});

describe("ADR-049: which approvals stand", () => {
  test("an approval of the pinned head stands", () => {
    expect(humanApprovers([review("jason", "APPROVED")], ACCOUNT, HEAD, ACCOUNT)).toEqual(["jason"]);
  });
  test("an approval of another head does not", () => {
    expect(humanApprovers([review("jason", "APPROVED", OLD)], ACCOUNT, HEAD, ACCOUNT)).toEqual([]);
  });
  test("a later request for changes or a dismissal replaces it; a comment does not", () => {
    expect(humanApprovers([review("jason", "APPROVED"), review("jason", "CHANGES_REQUESTED")], ACCOUNT, HEAD, ACCOUNT)).toEqual([]);
    expect(humanApprovers([review("jason", "APPROVED"), review("jason", "DISMISSED")], ACCOUNT, HEAD, ACCOUNT)).toEqual([]);
    expect(humanApprovers([review("jason", "APPROVED"), review("jason", "COMMENTED")], ACCOUNT, HEAD, ACCOUNT)).toEqual(["jason"]);
  });
  test("a review with no commit or no author never counts", () => {
    expect(humanApprovers([{ author: { login: "jason" }, state: "APPROVED" }, { state: "APPROVED", commit: { oid: HEAD } }], "x", HEAD)).toEqual([]);
  });
});

describe("ADR-049: the floor the pin asks across the whole breaker reading", () => {
  const ask = (breaker: BreakerReading, reviews: PrReview[]) =>
    approvalFloorReading({ breaker, reviews, prAuthor: ACCOUNT, head: HEAD, pipelineAccount: ACCOUNT });

  test("OPEN with no approval refuses, and names the rate and the way out", () => {
    const r = ask(breakerOf("ROSE", "HELD"), []);
    expect(r.refuse).toBe(true);
    expect(r.detail).toContain("revert rate rose");
    expect(r.detail).toContain("--accept-unreviewed");
  });
  test("OPEN with a standing approval does not refuse", () => {
    const r = ask(breakerOf("HELD", "ROSE"), [review("jason", "APPROVED")]);
    expect(r.refuse).toBe(false);
    expect(r.approvers).toEqual(["jason"]);
  });
  test("both rates rose: the breaker's floor is two, the ask is capped at one, and says so", () => {
    const b = breakerOf("ROSE", "ROSE");
    expect(b.humansFloor).toBe(2);
    const r = ask(b, [review("jason", "APPROVED")]);
    expect(r.required).toBe(APPROVAL_FLOOR_CAP);
    expect(r.capped).toBe(true);
    expect(r.refuse, "a floor of two was enforced with one human approver").toBe(false);
  });
  test("#5150: OPEN with board.pipelineAccount unset is UNMEASURED naming the key, and shut: no login is guessed", () => {
    for (const unset of [undefined, null, "", "  "]) {
      const r = approvalFloorReading({ breaker: breakerOf("ROSE", "HELD"), reviews: [review("jason", "APPROVED")], prAuthor: "x", head: HEAD, pipelineAccount: unset });
      expect(r.refuse, JSON.stringify(unset)).toBe(true);
      expect(r.detail).toContain("UNMEASURED");
      expect(r.detail).toContain("board.pipelineAccount");
    }
  });
  test("#5150: the pipeline account's own approval never satisfies the floor", () => {
    const r = ask(breakerOf("ROSE", "HELD"), [review(ACCOUNT, "APPROVED")]);
    expect(r.refuse).toBe(true);
    expect(r.approvers).toEqual([]);
  });
  test("CLOSED and UNMEASURED ask nothing", () => {
    for (const b of [breakerOf("HELD", "HELD"), breakerOf("HELD", "UNMEASURED"), breakerOf("UNMEASURED", "UNMEASURED")]) {
      const r = ask(b, []);
      expect(r.refuse, b.state).toBe(false);
      expect(r.required).toBe(0);
    }
  });
});

describe("ADR-049: the command a pin spawns", () => {
  const dir = mkdtempSync(join(tmpdir(), "rg-approval-floor-"));
  withAccount(dir, ACCOUNT);
  const quiet = (fn: () => number) => {
    const log = console.log, err = console.error;
    const out: string[] = [];
    console.log = (s: string) => void out.push(String(s));
    console.error = () => {};
    try { return { code: fn(), out: out.join("\n") }; } finally { console.log = log; console.error = err; }
  };

  test("it prints one reading as JSON for a guardrail file, and exits 1 for one it cannot read", () => {
    const file = join(dir, "open.json");
    writeFileSync(file, JSON.stringify({
      verdict: "TRIPPED", unmeasuredReasons: [], commands: [], ref: "main", sha: HEAD, previous: WINDOW, current: WINDOW,
      revert: { trend: "ROSE" }, incident: { trend: "HELD" },
    }));
    const ok = quiet(() => main(["--root", dir, "--author", ACCOUNT, "--head", HEAD, "--reviews-json", "[]", "--guardrail-file", file]));
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out).refuse).toBe(true);
    // #5150: the same OPEN reading with the key unset is refused as UNMEASURED naming it, never read against a built-in login.
    const bare = withAccount(mkdtempSync(join(tmpdir(), "rg-approval-floor-bare-")), null);
    const unset = quiet(() => main(["--root", bare, "--author", "x", "--head", HEAD, "--reviews-json", JSON.stringify([review("jason", "APPROVED")]), "--guardrail-file", file]));
    rmSync(bare, { recursive: true, force: true });
    expect(unset.code).toBe(0);
    expect(JSON.parse(unset.out)).toMatchObject({ refuse: true, detail: expect.stringContaining("board.pipelineAccount") });
    // A corrupt key is not an unset one: it exits 1 with no reading, where the unset case above exits 0 with a refusal.
    const corrupt = mkdtempSync(join(tmpdir(), "rg-approval-floor-corrupt-"));
    mkdirSync(join(corrupt, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(corrupt, ".claude", "rungate", "config.json"), JSON.stringify({ project: "w", board: { pipelineAccount: 42 } }));
    const bent = quiet(() => main(["--root", corrupt, "--author", "x", "--head", HEAD, "--reviews-json", "[]", "--guardrail-file", file]));
    rmSync(corrupt, { recursive: true, force: true });
    expect(bent.code, "a corrupt board.pipelineAccount was read as unset").toBe(1);
    expect(bent.out).toBe("");
    // A board that is not an object is corrupt too, never an unset account (#5150 review).
    const bentBoard = mkdtempSync(join(tmpdir(), "rg-approval-floor-corrupt-board-"));
    mkdirSync(join(bentBoard, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(bentBoard, ".claude", "rungate", "config.json"), JSON.stringify({ project: "w", board: "nope" }));
    const bentB = quiet(() => main(["--root", bentBoard, "--author", "x", "--head", HEAD, "--reviews-json", "[]", "--guardrail-file", file]));
    rmSync(bentBoard, { recursive: true, force: true });
    expect(bentB.code, "a non-object board was read as an unset account").toBe(1);
    const bad =quiet(() => main(["--author", "x", "--head", HEAD, "--reviews-json", "[]", "--guardrail-file", join(dir, "nope.json")]));
    expect(bad.code, "a guardrail nobody could read exited zero").toBe(1);
    expect(quiet(() => main(["--author", "x", "--head", HEAD, "--reviews-json", "{}", "--guardrail-file", file])).code).toBe(1);
    const onHead = join(dir, "on-head.json");
    writeFileSync(onHead, readFileSync(file, "utf-8").replace('"ref":"main"', '"ref":"HEAD"'));
    expect(quiet(() => main(["--author", "x", "--head", HEAD, "--reviews-json", "[]", "--guardrail-file", onHead])).code, "a reading taken on HEAD was accepted").toBe(1);
    rmSync(dir, { recursive: true, force: true });
  });

});

// #4278, on the circuit breaker (its criterion stays unticked): the breaker reads the revert window on the PULL REQUEST'S BASE.
// At a pin the checkout's HEAD is the PR's own branch, and a squash merge drops
// an in-branch revert of the PR's own commit, so counting it opened the breaker
// on a revert main never gets. The fixtures are real git repositories; the
// window is the CLI's default (the 30 days to now), so the dates are relative.
describe("#4278: the breaker's revert window is the base, not the branch HEAD", () => {
  const dirs: string[] = [];
  const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (cwd: string, args: string[], daysAgo?: number): void => {
    const date = daysAgo === undefined ? undefined : new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    const r = Bun.spawnSync(
      ["git", "-c", "user.email=f@example.invalid", "-c", "user.name=F", "-c", "commit.gpgsign=false", "-C", cwd, ...args],
      { env: date ? { ...GIT_ENV, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : GIT_ENV, stdout: "pipe", stderr: "pipe" },
    );
    if (r.exitCode !== 0) throw new Error(`fixture git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr)}`);
  };
  let seq = 0;
  const commit = (cwd: string, message: string, daysAgo: number): void => {
    writeFileSync(join(cwd, `f${seq++}.txt`), `${seq}\n`);
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", message], daysAgo);
  };
  /** `main` holds two merges in the previous window and two in the current; the PR branch is checked out. */
  function fixture(onBase?: string): string {
    const dir = mkdtempSync(join(tmpdir(), "rg-approval-floor-base-"));
    dirs.push(dir);
    git(dir, ["init", "-q", "-b", "main"]);
    commit(dir, "The first change (#1)", 45);
    commit(dir, "The second change (#2)", 44);
    commit(dir, "The third change (#3)", 10);
    // Two reverts either way: one event is inside the breaker's margin (ADR-049 decision 6, #5101).
    if (onBase !== undefined) {
      commit(dir, onBase, 9);
      commit(dir, 'Revert "The second change (#2)" (#6)', 9);
    }
    git(dir, ["checkout", "-q", "-b", "pr"]);
    commit(dir, "The pull request's change (#5)", 8);
    commit(dir, 'Revert "The pull request\'s change (#5)"', 7);
    commit(dir, "The pull request's other change (#7)", 6);
    commit(dir, 'Revert "The pull request\'s other change (#7)"', 5);
    withAccount(dir, ACCOUNT);
    return dir;
  }
  const ask = (dir: string, ...more: string[]) => {
    const log = console.log, err = console.error;
    const out: string[] = [];
    console.log = (s: string) => void out.push(String(s));
    console.error = () => {};
    try {
      const code = main(["--root", dir, "--author", ACCOUNT, "--head", HEAD, "--reviews-json", "[]", ...more]);
      return { code, reading: code === 0 ? JSON.parse(out.join("\n")) : null };
    } finally { console.log = log; console.error = err; }
  };

  test("an in-branch revert of the PR's own commit opens the breaker on HEAD, and not on the base", () => {
    const dir = fixture();
    const noRef = ask(dir);
    expect(noRef.code, "no --ref and no --guardrail-file must refuse, not read HEAD").toBe(1);
    const onHead = ask(dir, "--ref", "HEAD");
    expect(onHead.code).toBe(0);
    expect(onHead.reading.refuse, "the control: --ref HEAD reads the branch's revert, as at e6ceba3d6").toBe(true);
    const onBase = ask(dir, "--ref", "main");
    expect(onBase.code).toBe(0);
    expect(onBase.reading.refuse, "--ref main still counted the revert only the PR branch holds").toBe(false);
  }, 60_000);

  test("a revert that IS on the base opens the breaker whichever ref is read", () => {
    const dir = fixture('Revert "The third change (#3)" (#4)');
    const onBase = ask(dir, "--ref", "main");
    expect(onBase.code).toBe(0);
    expect(onBase.reading.refuse).toBe(true);
  }, 60_000);

  test("a base ref that cannot be read is UNMEASURED, not a shut breaker", () => {
    const dir = fixture();
    const r = ask(dir, "--ref", "no-such-ref");
    expect(r.code).toBe(0);
    expect(r.reading.state, "an unreadable base was read as a measured breaker").toBe("UNMEASURED");
  }, 60_000);

  test("cleanup", () => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
});
