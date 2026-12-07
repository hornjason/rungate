/**
 * ADR-049 (serves the circuit-breaker criterion): what the breaker asks of a merge. The decision itself,
 * `readBreaker`, is proved in `test/review-circuit-breaker.test.ts`; this file
 * proves the caller's half — who counts as the person, which head they must
 * have approved, and the cap at one. CRC-F5 itself stays unticked until a live
 * reading measures it (`needs: measurement`, ADR-034).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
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
const WINDOW = { since: "2026-11-01T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z" };

function breakerOf(revert: string, incident: string): BreakerReading {
  const verdict = revert === "ROSE" || incident === "ROSE" ? "TRIPPED" : revert === "HELD" && incident === "HELD" ? "HELD" : "UNMEASURED";
  return readBreaker({
    verdict, unmeasuredReasons: [], commands: [], ref: "HEAD", sha: HEAD, previous: WINDOW, current: WINDOW,
    revert: { trend: revert }, incident: { trend: incident },
  } as unknown as GuardrailReading);
}

const review = (login: string, state: string, oid = HEAD, authorAssociation = "OWNER"): PrReview => ({
  author: { login }, authorAssociation, state, commit: { oid },
});

describe("ADR-049: who is the person the floor asks for", () => {
  test("a human who is not the author", () => {
    expect(isHuman("jason", "rungate-bot", "OWNER")).toBe(true);
    expect(isHuman("reviewer", "rungate-bot", "COLLABORATOR")).toBe(true);
  });
  test("not the author, not rungate-bot, not a [bot] login, not nobody", () => {
    expect(isHuman("jason", "jason", "OWNER")).toBe(false);
    expect(isHuman("rungate-bot", "jason", "COLLABORATOR")).toBe(false);
    expect(isHuman("github-actions[bot]", "jason", "OWNER")).toBe(false);
    expect(isHuman("", "jason", "OWNER")).toBe(false);
  });
  test("a bot as gh writes it — no [bot] suffix — is not a person: its association is NONE, or it is app/<name>", () => {
    expect(isHuman("github-actions", "rungate-bot", "NONE")).toBe(false);
    expect(isHuman("some-review-app", "rungate-bot", "NONE")).toBe(false);
    expect(isHuman("app/some-review-app", "rungate-bot", "OWNER")).toBe(false);
    expect(isHuman("jason", "rungate-bot")).toBe(false); // no association read: not counted
    expect(humanApprovers([review("github-actions", "APPROVED", HEAD, "NONE")], "rungate-bot", HEAD)).toEqual([]);
  });
});

describe("ADR-049: which approvals stand", () => {
  test("an approval of the pinned head stands", () => {
    expect(humanApprovers([review("jason", "APPROVED")], "rungate-bot", HEAD)).toEqual(["jason"]);
  });
  test("an approval of another head does not", () => {
    expect(humanApprovers([review("jason", "APPROVED", OLD)], "rungate-bot", HEAD)).toEqual([]);
  });
  test("a later request for changes or a dismissal replaces it; a comment does not", () => {
    expect(humanApprovers([review("jason", "APPROVED"), review("jason", "CHANGES_REQUESTED")], "rungate-bot", HEAD)).toEqual([]);
    expect(humanApprovers([review("jason", "APPROVED"), review("jason", "DISMISSED")], "rungate-bot", HEAD)).toEqual([]);
    expect(humanApprovers([review("jason", "APPROVED"), review("jason", "COMMENTED")], "rungate-bot", HEAD)).toEqual(["jason"]);
  });
  test("a review with no commit or no author never counts", () => {
    expect(humanApprovers([{ author: { login: "jason" }, state: "APPROVED" }, { state: "APPROVED", commit: { oid: HEAD } }], "x", HEAD)).toEqual([]);
  });
});

describe("ADR-049: the floor the pin asks across the whole breaker reading", () => {
  const ask = (breaker: BreakerReading, reviews: PrReview[]) =>
    approvalFloorReading({ breaker, reviews, prAuthor: "rungate-bot", head: HEAD });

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
      verdict: "TRIPPED", unmeasuredReasons: [], commands: [], ref: "HEAD", sha: HEAD, previous: WINDOW, current: WINDOW,
      revert: { trend: "ROSE" }, incident: { trend: "HELD" },
    }));
    const ok = quiet(() => main(["--author", "rungate-bot", "--head", HEAD, "--reviews-json", "[]", "--guardrail-file", file]));
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out).refuse).toBe(true);
    const bad = quiet(() => main(["--author", "x", "--head", HEAD, "--reviews-json", "[]", "--guardrail-file", join(dir, "nope.json")]));
    expect(bad.code, "a guardrail nobody could read exited zero").toBe(1);
    expect(quiet(() => main(["--author", "x", "--head", HEAD, "--reviews-json", "{}", "--guardrail-file", file])).code).toBe(1);
    rmSync(dir, { recursive: true, force: true });
  });

});
