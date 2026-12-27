/**
 * The review-tooling fast path's evidence reader (ADR-036 amendment, #5256).
 *
 * Nothing here reaches the network: `githubEvidence` takes the fetch it uses, and
 * every case hands it a stub. Each refusal differs from the positive control by one
 * thing, and each means the same to the caller: the reader threw, so the release is a
 * normal one. This PR does not complete CRC-F2.
 */

import { describe, expect, test } from "bun:test";
import { fastPathEvidence, githubEvidence, type ReviewEvidence } from "../lib/release-review-evidence";

type Route = (url: string) => { status?: number; body: unknown };

/** A fetch that answers from `route` and records each URL it was asked. */
function stub(route: Route): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    const { status = 200, body } = route(url);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, urls };
}

const SHA = "a".repeat(40);
const HEAD = "b".repeat(40);
const run = (name: string, conclusion: string | null, extra: object = {}) => ({
  name, status: conclusion === null ? "in_progress" : "completed", conclusion, started_at: "2026-12-26T10:00:00Z", ...extra,
});

function good(over: Partial<{ pulls: Route; runs: Route }> = {}): Route {
  return (url) => {
    if (url.includes("/pulls")) {
      return over.pulls?.(url) ?? { body: [{ number: 9, merge_commit_sha: SHA, head: { sha: HEAD }, labels: [{ name: "engine" }] }] };
    }
    return over.runs?.(url) ?? { body: { total_count: 1, check_runs: [run(url.includes("ai-review-control") ? "ai-review-control" : "ai-review", "success")] } };
  };
}

const reader = (route: Route) => githubEvidence("owner/repo", "tok", stub(route).fetchImpl);

describe("githubEvidence: the real reader, against a stubbed fetch", () => {
  test("positive control: a merge's concluded review and a green control run read as success", async () => {
    const { fetchImpl, urls } = stub(good());
    const ev = githubEvidence("owner/repo", "tok", fetchImpl);
    expect(await ev.merge(SHA)).toEqual({ review: "success", labels: ["engine"] });
    expect(await ev.control(SHA)).toBe("success");
    // the merge's pull request head is what the review ran on, not the merge commit
    expect(urls.some((u) => u.includes(`/commits/${HEAD}/check-runs`) && u.includes("check_name=ai-review"))).toBe(true);
    expect(urls.some((u) => u.includes(`/commits/${SHA}/check-runs`) && u.includes("check_name=ai-review-control"))).toBe(true);
  });

  test("sends the token as a bearer header and never the URL", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(`${String(input)} ${JSON.stringify(init?.headers)}`);
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;
    await githubEvidence("owner/repo", "sekret", fetchImpl).merge(SHA).catch(() => undefined);
    expect(seen[0]).toContain("Bearer sekret");
    expect(seen[0].split(" ")[0]).not.toContain("sekret");
  });

  test("an override label on the merge's pull request is reported, for the caller to refuse", async () => {
    const ev = reader(good({ pulls: () => ({ body: [{ number: 9, merge_commit_sha: SHA, head: { sha: HEAD }, labels: [{ name: "ai-review-override" }] }] }) }));
    expect((await ev.merge(SHA)).labels).toEqual(["ai-review-override"]);
  });

  test("a pull request that only contains the commit does not stand in for its merge: the read throws", async () => {
    const other = "c".repeat(40);
    const ev = reader(good({ pulls: () => ({ body: [{ number: 7, merge_commit_sha: other, head: { sha: HEAD }, labels: [] }] }) }));
    await expect(ev.merge(SHA)).rejects.toThrow(/no pull request merged as/);
  });

  test("a skipped job and an unknown conclusion are passed through as read, never turned into success", async () => {
    for (const c of ["skipped", "cancelled", "neutral", "startup_failure", "something-new"]) {
      const ev = reader(good({ runs: () => ({ body: { total_count: 1, check_runs: [run("ai-review", c)] } }) }));
      expect((await ev.merge(SHA)).review).toBe(c);
    }
  });

  test("a run still in progress has no conclusion", async () => {
    const ev = reader(good({ runs: () => ({ body: { total_count: 1, check_runs: [run("ai-review", null)] } }) }));
    expect((await ev.merge(SHA)).review).toBeNull();
  });

  test("with a rerun, the latest run of the name is the one read", async () => {
    const runs = [
      run("ai-review", "failure", { started_at: "2026-12-26T09:00:00Z" }),
      run("ai-review", "success", { started_at: "2026-12-26T10:00:00Z" }),
      run("ai-review", "cancelled", { started_at: "2026-12-26T08:00:00Z" }),
    ];
    const ev = reader(good({ runs: () => ({ body: { total_count: 3, check_runs: runs } }) }));
    expect((await ev.merge(SHA)).review).toBe("success");
  });

  test("no run of the name reads as null", async () => {
    const ev = reader(good({ runs: () => ({ body: { total_count: 0, check_runs: [] } }) }));
    expect((await ev.merge(SHA)).review).toBeNull();
    expect(await ev.control(SHA)).toBeNull();
  });

  test.each([
    ["a non-200 on the pulls read", good({ pulls: () => ({ status: 403, body: { message: "forbidden" } }) }), "merge"],
    ["a non-200 on the check-runs read", good({ runs: () => ({ status: 502, body: {} }) }), "merge"],
    ["a non-200 on the control read", good({ runs: () => ({ status: 500, body: {} }) }), "control"],
    ["a merge with no pull request", good({ pulls: () => ({ body: [] }) }), "merge"],
    ["a pulls body that is not a list", good({ pulls: () => ({ body: { message: "x" } }) }), "merge"],
    ["a check-runs page cut short", good({ runs: () => ({ body: { total_count: 31, check_runs: [run("ai-review", "success")] } }) }), "merge"],
    ["a control page cut short", good({ runs: () => ({ body: { total_count: 101, check_runs: [run("ai-review-control", "success")] } }) }), "control"],
    ["a check-runs body of the wrong shape", good({ runs: () => ({ body: { check_runs: "no" } }) }), "merge"],
    ["a run with a conclusion that is not text", good({ runs: () => ({ body: { total_count: 1, check_runs: [run("ai-review", 7 as unknown as string)] } }) }), "merge"],
  ])("%s throws, so the caller cannot read it as a pass", async (_n, route, which) => {
    const ev = reader(route);
    await expect(which === "merge" ? ev.merge(SHA) : ev.control(SHA)).rejects.toThrow();
  });

  test("a fetch that throws propagates", async () => {
    const ev = githubEvidence("owner/repo", "tok", (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch);
    await expect(ev.merge(SHA)).rejects.toThrow("ECONNRESET");
  });
});

describe("fastPathEvidence: positive evidence or nothing", () => {
  const ok: ReviewEvidence = { merge: async () => ({ review: "success", labels: [] }), control: async () => "success" };
  const withMerge = (m: Awaited<ReturnType<ReviewEvidence["merge"]>>): ReviewEvidence => ({ ...ok, merge: async () => m });

  test("positive control", async () => {
    expect(await fastPathEvidence(ok, ["m1"], "c1", 1)).toBeNull();
  });

  test.each([
    ["no merges at all", ok, [] as string[], "no soaking merge"],
    ["a skipped review", withMerge({ review: "skipped", labels: [] }), ["m1"], "skipped"],
    ["an override label", withMerge({ review: "success", labels: ["ai-review-override"] }), ["m1"], "override"],
    ["a red control run", { ...ok, control: async () => "failure" }, ["m1"], "failure"],
    ["a reader that throws", { ...ok, merge: async () => { throw new Error("boom"); } }, ["m1"], "boom"],
  ])("%s gives a reason", async (_n, ev, merges, text) => {
    const why = await fastPathEvidence(ev, merges, "c1", 1);
    expect(why).not.toBeNull();
    expect(why).toContain(text);
  });

  test("a required count above what the merges can supply is refused", async () => {
    expect(await fastPathEvidence(ok, ["m1"], "c1", 2)).not.toBeNull();
  });
});
