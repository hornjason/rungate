/**
 * #3498 (Claim 5 of SUCCESS.md): step 8 of the work loop is one command that
 * waits over REST and prints exactly one named terminal state. Each state is
 * run against a fixture `gh`, and the one line it prints is asserted.
 *
 * Four review rounds on #3470 each named a state the prose wait
 * (`gh pr checks --watch --fail-fast`) lacked: closed unmerged, green but held
 * by a thread or a review, and 100+ check runs (one page read).
 */
import { describe, expect, test } from "bun:test";

import { ghRunner, reduceChecks, reduceReplies, reduceRequired, reduceReviews, reduceStatusInfo, classify, EXIT_BLOCKED, EXIT_CLOSED, EXIT_HELD, EXIT_MERGED, EXIT_RED, parseArgs, type Gh, wait } from "../scripts/pr-wait";

interface Fixture {
  state?: string;
  merged?: boolean;
  mergeable_state?: string;
  runs?: [string, string, string][]; // name, status, conclusion
  statuses?: [string, string, string?, string?][]; // context, state, description, updated_at
  required?: string[];
  reviews?: [string, string][];
  comments?: { at: string; reply?: boolean; type?: string }[]; // review comments: a reply has in_reply_to_id; type is the author's `user.type`
  fail?: string; // a path fragment whose read fails
}

/** A `gh` answering from a fixture; `calls` records every argument list. */
function fakeGh(f: Fixture, calls: string[][] = []): Gh {
  return args => {
    calls.push(args);
    const path = args.find(a => a.startsWith("repos/")) ?? "";
    if (f.fail && path.includes(f.fail)) return { status: 1, out: "", err: "HTTP 500" };
    const ok = (out: string) => ({ status: 0, out, err: "" });
    if (/\/pulls\/\d+\/reviews/.test(path)) return ok(JSON.stringify([(f.reviews ?? []).map(([login, state]) => ({ user: { login }, state }))]));
    if (/\/pulls\/\d+$/.test(path)) {
      return ok(JSON.stringify({ state: f.state ?? "open", merged: f.merged ?? false, mergeable_state: f.mergeable_state ?? "unstable", head: { sha: "abcdef1234567" }, base: { ref: "main" } }));
    }
    if (path.includes("/check-runs")) return ok(JSON.stringify([{ check_runs: (f.runs ?? []).map(([name, status, conclusion]) => ({ name, status, conclusion: conclusion || null })) }]));
    if (/\/pulls\/\d+\/comments/.test(path)) return ok(JSON.stringify([(f.comments ?? []).map(c => ({ in_reply_to_id: c.reply ? 1 : null, user: { type: c.type ?? "User" }, created_at: c.at }))]));
    if (path.includes("/status")) return ok(JSON.stringify([{ statuses: (f.statuses ?? []).map(([context, state, description, updated_at]) => ({ context, state, description, updated_at })) }]));
    if (path.includes("/rules/branches/")) return ok("[]");
    if (path.includes("/branches/")) return ok(JSON.stringify({ protection: { required_status_checks: { contexts: f.required ?? [] } } }));
    return { status: 1, out: "", err: `unexpected ${path}` };
  };
}

function run(f: Fixture, opts: { maxMin?: number; gh?: Gh } = {}) {
  const printed: string[] = [];
  let t = 0;
  const code = wait({ repo: "o/r", pr: 7, maxMin: opts.maxMin ?? 60 }, {
    gh: opts.gh ?? fakeGh(f),
    now: () => T0 + t,
    sleep: ms => { t += ms; },
    print: l => printed.push(l),
  });
  return { code, printed, waitedMs: t };
}

/** The wall clock the fixtures' timestamps are read against: the first read happens at T0. */
const T0 = Date.parse("2026-12-09T12:00:00Z");
const ago = (s: number) => new Date(T0 - s * 1000).toISOString();

const green: [string, string, string][] = [["test", "completed", "success"], ["closing-references", "completed", "success"]];

describe("#3498: pr-wait prints one named terminal state", () => {
  test("merged: exit 0 and one STATE merged line", () => {
    const { code, printed } = run({ state: "closed", merged: true, runs: green });
    expect(printed).toHaveLength(1);
    expect(printed[0]).toMatch(/^STATE merged: /);
    expect(code).toBe(EXIT_MERGED);
  });

  test("red: names the failed required check, and a non-required failure does not count", () => {
    const failing: [string, string, string][] = [["test", "completed", "failure"], ["lint", "completed", "success"]];
    const a = run({ runs: failing, required: ["test", "lint"] });
    expect(a.printed).toEqual(["STATE red: test (failure)"]);
    expect(a.code).toBe(EXIT_RED);
    // lint is the only required check and it passed: the red check is not the merge's business
    const b = run({ runs: failing, required: ["lint"], mergeable_state: "clean" });
    expect(b.printed[0]).not.toMatch(/^STATE red/);
    const c = classify({ pr: { state: "open", merged: false, mergeable_state: "clean", head_sha: "abcdef1", base_ref: "main" }, checks: { test: "failure", lint: "success" }, required: ["lint"], changesRequested: [] }, false);
    expect(c.state, "a failing check that is not required is not red").toBeNull();
  });

  test("closed: closed unmerged is its own state, not a timeout", () => {
    const { code, printed } = run({ state: "closed", merged: false, runs: green });
    expect(printed).toEqual(["STATE closed: closed without merging"]);
    expect(code).toBe(EXIT_CLOSED);
  });

  test("blocked: a merge conflict says rebase", () => {
    const { code, printed } = run({ mergeable_state: "dirty", runs: [["test", "in_progress", ""]] });
    expect(printed).toEqual(["STATE blocked: merge conflict with main: rebase"]);
    expect(code).toBe(EXIT_BLOCKED);
  });

  test("blocked: a timeout with checks pending says so, and a failing read says UNMEASURED", () => {
    const pending = run({ runs: [["test", "in_progress", ""]] }, { maxMin: 5 });
    expect(pending.printed).toEqual(["STATE blocked: timeout after 5 min: mergeable_state unstable, test pending"]);
    expect(pending.code).toBe(EXIT_BLOCKED);
    const unread = run({ fail: "/check-runs" }, { maxMin: 5 });
    expect(unread.printed).toHaveLength(1);
    expect(unread.printed[0]).toMatch(/^STATE blocked: UNMEASURED at the 5 min deadline, last read failed: check runs: HTTP 500/);
    expect(unread.code).toBe(EXIT_BLOCKED);
  });

  test("held-by-review: green and mergeable_state blocked on two reads in a row, never on one", () => {
    const held = run({ runs: green, mergeable_state: "blocked" });
    expect(held.printed).toHaveLength(1);
    expect(held.printed[0]).toMatch(/^STATE held-by-review: every check passed and mergeable_state is blocked on two reads/);
    expect(held.code).toBe(EXIT_HELD);
    // one blocked read is the moment auto-merge is about to fire: not yet held
    const r = { pr: { state: "open", merged: false, mergeable_state: "blocked", head_sha: "abcdef1", base_ref: "main" }, checks: { test: "success" }, required: ["test"], changesRequested: [] };
    expect(classify(r, false).state).toBeNull();
    expect(classify(r, true).state).toBe("held-by-review");
  });

  test("held-by-review: a requested change holds it at once and names the reviewer", () => {
    const { code, printed } = run({ runs: green, mergeable_state: "blocked", reviews: [["alice", "CHANGES_REQUESTED"]] });
    expect(printed).toEqual(["STATE held-by-review: changes requested by alice"]);
    expect(code).toBe(EXIT_HELD);
  });

  test("reviews reduce oldest-first per reviewer: an approval after a request clears it, a request after an approval holds, a dismissal clears", () => {
    const hold = (reviews: [string, string][], mergeable_state: string) => run({ runs: green, mergeable_state, reviews }, { maxMin: 1 }).printed[0];
    // a cleared request on a clean merge waits out the clock; a standing one holds only while GitHub says blocked
    expect(hold([["alice", "CHANGES_REQUESTED"], ["alice", "APPROVED"]], "clean")).toMatch(/^STATE blocked: timeout/);
    expect(hold([["alice", "CHANGES_REQUESTED"], ["alice", "DISMISSED"]], "clean")).toMatch(/^STATE blocked: timeout/);
    expect(hold([["alice", "APPROVED"], ["alice", "CHANGES_REQUESTED"]], "blocked")).toBe("STATE held-by-review: changes requested by alice");
    expect(hold([["alice", "CHANGES_REQUESTED"], ["bob", "APPROVED"]], "blocked")).toBe("STATE held-by-review: changes requested by alice");
    expect(hold([["alice", "APPROVED"], ["alice", "CHANGES_REQUESTED"]], "clean")).toMatch(/^STATE blocked: timeout/);
  });

  test("a draft, or a branch behind its base, is blocked at once and says what to do", () => {
    expect(run({ runs: green, mergeable_state: "draft" }).printed).toEqual(["STATE blocked: the pull request is a draft: mark it ready"]);
    expect(run({ runs: green, mergeable_state: "behind" }).printed[0]).toMatch(/^STATE blocked: behind main/);
  });

  test("when the required checks cannot be read, a blocked mergeable_state is not read as a hold", () => {
    const base = fakeGh({ runs: green, mergeable_state: "blocked" });
    const gh: Gh = args => (/\/(rules\/)?branches\//.test(args.find(a => a.startsWith("repos/")) ?? "") ? { status: 1, out: "", err: "403" } : base(args));
    const { printed } = run({}, { gh, maxMin: 1 });
    expect(printed[0]).toContain("required checks unreadable so a hold could not be read");
    expect(printed[0]).toMatch(/^STATE blocked: timeout/);
  });

  test("100+ check runs are read through every page, not the first", () => {
    const calls: string[][] = [];
    run({ runs: green, mergeable_state: "blocked" }, { gh: fakeGh({ runs: green, mergeable_state: "blocked" }, calls) });
    const checkRuns = calls.find(a => a.some(x => x.includes("/check-runs")));
    expect(checkRuns, "the check-runs read").toBeDefined();
    expect(checkRuns).toContain("--paginate");
    expect(checkRuns).toContain("--slurp");
    expect(checkRuns!.some(x => x.includes("per_page=100"))).toBe(true);
  });

  test("the required-rules read is paginated and slurped, so a rule past page 1 counts", () => {
    const calls: string[][] = [];
    run({ runs: green, mergeable_state: "blocked" }, { gh: fakeGh({ runs: green, mergeable_state: "blocked" }, calls) });
    const rules = calls.find(a => a.some(x => x.includes("/rules/branches/")));
    expect(rules, "the rules read").toBeDefined();
    expect(rules).toContain("--paginate");
    expect(rules).toContain("--slurp");
  });

  test("a pending check keeps the wait going until it passes", () => {
    let polls = 0;
    const base = fakeGh({ runs: green, mergeable_state: "clean" });
    const gh: Gh = args => {
      const path = args.find(a => a.startsWith("repos/")) ?? "";
      if (path.includes("/check-runs")) { polls++; return { status: 0, out: JSON.stringify([{ check_runs: [polls < 3 ? { name: "test", status: "in_progress", conclusion: null } : { name: "test", status: "completed", conclusion: "failure" }] }]), err: "" }; }
      return base(args);
    };
    const { code, printed } = run({}, { gh });
    expect(polls).toBe(3);
    expect(printed).toEqual(["STATE red: test (failure)"]);
    expect(code).toBe(EXIT_RED);
  });

  test("the five exit codes are distinct, and parseArgs refuses a missing PR", () => {
    expect(new Set([EXIT_MERGED, EXIT_RED, EXIT_CLOSED, EXIT_BLOCKED, EXIT_HELD]).size).toBe(5);
    expect(() => parseArgs([], () => "o/r")).toThrow("--pr");
    expect(parseArgs(["--pr", "9", "--repo", "a/b"], () => null)).toEqual({ repo: "a/b", pr: 9, maxMin: 60 });
  });
});

describe("a partial read of the required set is not a hold, and a malformed read is UNMEASURED", () => {
  const blockedGreen = { runs: green, mergeable_state: "blocked", required: ["test"] };
  test("one failed required source (classic or rules) leaves requiredUnreadable true", () => {
    for (const fail of ["/rules/branches/", "/branches/main"]) {
      const base = fakeGh(blockedGreen);
      const gh: Gh = args => ((args.find(a => a.startsWith("repos/")) ?? "").includes(fail) && !(fail === "/branches/main" && (args.find(a => a.startsWith("repos/")) ?? "").includes("/rules/")) ? { status: 1, out: "", err: "HTTP 500" } : base(args));
      const { printed } = run({}, { gh, maxMin: 1 });
      expect(printed[0]).toContain("required checks unreadable so a hold could not be read");
      expect(printed[0]).toMatch(/^STATE blocked: timeout/);
    }
  });
  test("a non-JSON pull request body reads UNMEASURED, never red", () => {
    const base = fakeGh(blockedGreen);
    const bad: Gh = args => (/\/pulls\/\d+$/.test(args.find(a => a.startsWith("repos/")) ?? "") ? { status: 0, out: "<html>", err: "" } : base(args));
    const a = run({}, { gh: bad, maxMin: 1 });
    expect(a.printed[0]).toMatch(/^STATE blocked: UNMEASURED.*malformed response/);
    expect(a.code).not.toBe(1);
  });
});

describe("the reductions are TypeScript over raw JSON, so these run them (#3498, review round 4)", () => {
  const ok = (v: unknown) => ({ status: 0, out: JSON.stringify(v) });
  test("reduceChecks: worst conclusion wins per name, across pages and across runs and statuses", () => {
    const runs = [{ check_runs: [{ name: "a", status: "completed", conclusion: "success" }] }, { check_runs: [{ name: "a", status: "completed", conclusion: "failure" }, { name: "b", status: "in_progress", conclusion: null }] }];
    expect(reduceChecks(runs, [{ statuses: [{ context: "c", state: "success" }, { context: "b", state: "success" }] }])).toEqual({ a: "failure", b: "pending", c: "success" });
  });
  test("reduceRequired: reads classic contexts and ruleset contexts, de-duplicated; a failed or malformed source makes it unreadable", () => {
    const classic = ok({ protection: { required_status_checks: { contexts: ["test", "gates"] } } });
    const rules = ok([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }, { context: "ai-review" }] } }, { type: "deletion" }]);
    expect(reduceRequired(classic, rules)).toEqual({ required: ["test", "gates", "ai-review"], unreadable: false });
    // --paginate --slurp: a required check on page 2 of the rules is still required.
    const pages = ok([[{ type: "deletion" }], [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "gates" }] } }]]);
    expect(reduceRequired(classic, pages)).toEqual({ required: ["test", "gates"], unreadable: false });
    expect(reduceRequired(classic, { status: 1, out: "" }).unreadable).toBe(true);
    expect(reduceRequired({ status: 1, out: "" }, rules).unreadable).toBe(true);
    expect(reduceRequired(classic, { status: 0, out: "<html>" }).unreadable).toBe(true);
  });
  test("reduceReviews: latest verdict per reviewer, oldest first; COMMENTED and PENDING change nothing", () => {
    const rv = (login: string, state: string) => ({ user: { login }, state });
    expect(reduceReviews([[rv("a", "CHANGES_REQUESTED"), rv("a", "COMMENTED")], [rv("b", "CHANGES_REQUESTED"), rv("b", "APPROVED")]])).toEqual(["a"]);
  });
  test("a requested change is not named a hold while the required checks are unreadable", () => {
    const r = { pr: { state: "open", merged: false, mergeable_state: "blocked", head_sha: "abcdef1", base_ref: "main" }, checks: { test: "success" }, required: [], requiredUnreadable: true, changesRequested: ["alice"] };
    expect(classify(r, false).state).toBeNull();
    expect(classify({ ...r, requiredUnreadable: false }, false).state).toBe("held-by-review");
  });
});

test("a gh binary that cannot be started reads UNMEASURED through wait(), never exit 1 (red)", () => {
  const printed: string[] = [];
  let t = 0;
  const code = wait({ repo: "o/r", pr: 7, maxMin: 1 }, { gh: ghRunner("/nonexistent/gh-for-test"), now: () => t, sleep: ms => { t += ms; }, print: l => printed.push(l) });
  expect(printed[0]).toMatch(/^STATE blocked: UNMEASURED.*could not be run/);
  expect(code).toBe(EXIT_BLOCKED);
});

describe("round 5: a partial required set still reports a red check; a clean merge is not held by a request", () => {
  const base = { pr: { state: "open", merged: false, mergeable_state: "blocked", head_sha: "abcdef1", base_ref: "main" }, checks: { test: "success", lint: "failure" }, changesRequested: [] as string[] };
  test("required ['test'] but unreadable: a failing lint is red, not a timeout", () => {
    expect(classify({ ...base, required: ["test"], requiredUnreadable: true }, false)).toMatchObject({ state: "red", reason: "lint (failure)" });
    expect(classify({ ...base, required: ["test"], requiredUnreadable: false }, false).state).toBeNull();
  });
  test("a requested change on a clean mergeable_state is not held-by-review", () => {
    const r = { ...base, checks: { test: "success" }, required: ["test"], requiredUnreadable: false, changesRequested: ["bot"] };
    expect(classify({ ...r, pr: { ...r.pr, mergeable_state: "clean" } }, false).state).toBeNull();
    expect(classify(r, false).state).toBe("held-by-review");
  });
});

describe("#4172: a failing ai-review-answered is a recount a reply started, or replies owed, never a push", () => {
  const DESC = "2 thread(s) owe a reply. List: rungate ai-review-reply --list";
  const failing = (statusAt: number): [string, string, string, string][] => [[ "ai-review-answered", "failure", DESC, ago(statusAt) ]];
  const base = { runs: green, mergeable_state: "blocked", required: ["test", "closing-references", "ai-review-answered"] };
  const REPLY_LINE = /ai-review-answered \(failure: 2 thread\(s\) owe a reply\. List: rungate ai-review-reply --list\): reply on each thread, do not push$/;

  test("a failure older than a person's reply, read within 5 minutes of it, does not end the wait; the wait goes on once the status passes", () => {
    let statusReads = 0;
    let commentReads = 0;
    const fx = { ...base, statuses: failing(60), comments: [{ at: ago(10), reply: true }] };
    const inner = fakeGh(fx);
    const gh: Gh = args => {
      const path = args.find(a => a.startsWith("repos/")) ?? "";
      if (/\/pulls\/\d+\/comments/.test(path)) commentReads++;
      if (path.includes("/status")) {
        statusReads++;
        if (statusReads >= 2) return { status: 0, out: JSON.stringify([{ statuses: [{ context: "ai-review-answered", state: "success", description: "ok", updated_at: ago(0) }] }]), err: "" };
      }
      if (/\/pulls\/\d+$/.test(path) && statusReads >= 2) return { status: 0, out: JSON.stringify({ state: "closed", merged: true, mergeable_state: "clean", head: { sha: "abcdef1234567" }, base: { ref: "main" } }), err: "" };
      return inner(args);
    };
    const { code, printed } = run({}, { gh });
    expect(statusReads, "the first read went on instead of ending red").toBe(3);
    expect(commentReads, "the replies are read only while the status fails").toBe(1);
    expect(printed).toEqual(["STATE merged: head abcdef1"]);
    expect(code).toBe(EXIT_MERGED);
  });

  test("the same failure with no reply after it is red, and the line carries the description and says reply, not push", () => {
    const { code, printed, waitedMs } = run({ ...base, statuses: failing(60), comments: [] });
    expect(waitedMs, "red on the first read, no recount wait").toBe(0);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toMatch(/^STATE red: /);
    expect(printed[0]).toMatch(REPLY_LINE);
    expect(code).toBe(EXIT_RED);
  });

  test("a reply older than the status (the recount already ran and still fails) is red at once", () => {
    const { printed, waitedMs } = run({ ...base, statuses: failing(5), comments: [{ at: ago(60), reply: true }] });
    expect(waitedMs, "red on the first read, no recount wait").toBe(0);
    expect(printed[0]).toMatch(REPLY_LINE);
  });

  test("a reply older than 5 minutes is red, with the same line", () => {
    const { printed, waitedMs } = run({ ...base, statuses: failing(900), comments: [{ at: ago(301), reply: true }] });
    expect(waitedMs, "red on the first read, no recount wait").toBe(0);
    expect(printed[0]).toMatch(/^STATE red: /);
    expect(printed[0]).toMatch(REPLY_LINE);
  });

  test("a newer reply from a Bot account only starts no window: red", () => {
    const { printed, waitedMs } = run({ ...base, statuses: failing(60), comments: [{ at: ago(10), reply: true, type: "Bot" }] });
    expect(waitedMs, "red on the first read, no recount wait").toBe(0);
    expect(printed[0]).toMatch(/^STATE red: /);
    expect(printed[0]).toMatch(REPLY_LINE);
  });

  test("a top-level comment from a person is not a reply: red", () => {
    const { printed, waitedMs } = run({ ...base, statuses: failing(60), comments: [{ at: ago(10) }] });
    expect(waitedMs, "red on the first read, no recount wait").toBe(0);
    expect(printed[0]).toMatch(REPLY_LINE);
  });

  test("a comments read that fails stays red and says the replies could not be read, never pending or green", () => {
    const { code, printed, waitedMs } = run({ ...base, statuses: failing(60), fail: "/comments" });
    expect(waitedMs, "red on the first read, no recount wait").toBe(0);
    expect(printed).toEqual(["STATE red: ai-review-answered (failure: the replies could not be read: HTTP 500): reply on each thread, do not push"]);
    expect(code).toBe(EXIT_RED);
  });

  test("a failing check other than ai-review-answered reads no comments and keeps its old line", () => {
    const calls: string[][] = [];
    const { printed } = run({ ...base, runs: [["test", "completed", "failure"]], statuses: [] }, { gh: fakeGh({ ...base, runs: [["test", "completed", "failure"]], statuses: [] }, calls) });
    expect(printed).toEqual(["STATE red: test (failure)"]);
    expect(calls.some(a => a.some(x => x.includes("/comments")))).toBe(false);
  });

  test("another failed check beside a recounting ai-review-answered is still red, naming only the other", () => {
    const { printed } = run({ ...base, runs: [["test", "completed", "failure"]], statuses: failing(60), comments: [{ at: ago(10), reply: true }] });
    expect(printed).toEqual(["STATE red: test (failure)"]);
  });

  test("a standing ai-review-answered beside another red check says reply, and never 'do not push': a push may be owed", () => {
    const { printed } = run({ ...base, runs: [["test", "completed", "failure"]], statuses: failing(60), comments: [{ at: ago(90), reply: true }] });
    expect(printed).toHaveLength(1);
    expect(printed[0]).toMatch(/^STATE red: test \(failure\), ai-review-answered \(failure: .*\): reply on each thread$/);
    expect(printed[0]).not.toContain("do not push");
  });

  test("the window's edges: 299 s after the reply is pending, 300 s is red; a status set at the reply's own second is not older than it; an error status keeps its plain line", () => {
    const pr = { state: "open", merged: false, mergeable_state: "blocked", head_sha: "abcdef1", base_ref: "main" };
    const reading = (state: string, statusAt: number, replyAt: number) => ({ pr, checks: { "ai-review-answered": state }, required: ["ai-review-answered"], changesRequested: [] as string[], statusInfo: { "ai-review-answered": { description: DESC, at: statusAt } }, latestReply: replyAt });
    const at = Date.parse("2026-12-09T03:00:00Z");
    expect(classify(reading("failure", at - 60_000, at), false, at + 299_000).state).toBeNull();
    expect(classify(reading("failure", at - 60_000, at), false, at + 300_000).state).toBe("red");
    expect(classify(reading("failure", at, at), false, at + 5_000).state).toBe("red");
    expect(classify(reading("error", at - 60_000, at), false, at + 300_000)).toMatchObject({ reason: "ai-review-answered (error)" });
  });

  test("reduceReplies: newest non-Bot reply, null when none; reduceStatusInfo: description and time per context", () => {
    const c = (at: string, reply: boolean, type: string) => ({ in_reply_to_id: reply ? 1 : null, user: { type }, created_at: at });
    expect(reduceReplies([[c("2026-12-09T01:00:00Z", true, "User")], [c("2026-12-09T02:00:00Z", true, "User"), c("2026-12-09T03:00:00Z", true, "Bot"), c("2026-12-09T04:00:00Z", false, "User")]])).toBe(Date.parse("2026-12-09T02:00:00Z"));
    expect(reduceReplies([[c("2026-12-09T03:00:00Z", true, "Bot")]])).toBeNull();
    expect(reduceStatusInfo([{ statuses: [{ context: "a", state: "failure", description: "d", updated_at: "2026-12-09T01:00:00Z" }] }])).toEqual({ a: { description: "d", at: Date.parse("2026-12-09T01:00:00Z") } });
  });

  // PR #4142's head 388fe2f, read from the API on 2026-12-09: the failure was set at 03:30:13Z, the replies came at 03:31:09Z and 03:31:10Z, the success at 03:31:21Z.
  test("PR #4142 on 388fe2f: pending in the 11 seconds between the last reply and the success, then it goes on", () => {
    const Z = (hms: string) => Date.parse(`2026-12-09T${hms}Z`);
    const reading = (checks: Record<string, string>, statusAt: string) => ({
      pr: { state: "open", merged: false, mergeable_state: "blocked", head_sha: "388fe2f", base_ref: "main" },
      checks,
      required: ["test", "ai-review", "closing-references", "ai-review-answered"],
      changesRequested: [] as string[],
      statusInfo: { "ai-review-answered": { description: DESC, at: Z(statusAt) } },
      latestReply: Z("03:31:10"),
    });
    const all = { test: "success", "ai-review": "success", "closing-references": "success" };
    const failed = reading({ ...all, "ai-review-answered": "failure" }, "03:30:13");
    expect(classify(failed, false, Z("03:31:12")), "2 s after the last reply").toEqual({ state: null, held: false });
    expect(classify(failed, false, Z("03:31:20")), "10 s after it, the success not yet set").toEqual({ state: null, held: false });
    expect(classify(reading({ ...all, "ai-review-answered": "success" }, "03:31:21"), false, Z("03:31:21")).state, "the success is set: the merge is the next read").toBeNull();
    // Without the window, the read at 03:31:12 is the red the workers saw.
    expect(classify({ ...failed, latestReply: null }, false, Z("03:31:12")).state).toBe("red");
  });
});
