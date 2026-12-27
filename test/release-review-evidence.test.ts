/**
 * The review-tooling fast path's evidence reader (ADR-036 amendment, #5256).
 *
 * Nothing here reaches the network: `githubEvidence` takes the fetch it uses, and
 * every case hands it a stub. Each refusal differs from the positive control by one
 * thing, and each means the same to the caller: the reader threw, so the release is a
 * normal one. This PR does not complete CRC-F2.
 */

import { describe, expect, test } from "bun:test";
import { fastPathEvidence, githubEvidence, type MergeEvidence, type ProofContext, type ReviewEvidence } from "../lib/release-review-evidence";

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
const CAND = "d".repeat(40);
const run = (name: string, conclusion: string | null, extra: object = {}) => ({
  name, id: 11, head_sha: HEAD, app: { slug: "github-actions" }, status: conclusion === null ? "in_progress" : "completed", conclusion, started_at: "2026-12-26T10:00:00Z", ...extra,
});

function good(over: Partial<{ pulls: Route; runs: Route; annotations: Route; compare: Route }> = {}): Route {
  return (url) => {
    if (url.includes("/annotations")) return over.annotations?.(url) ?? { body: [{ title: "note", message: "fine", annotation_level: "notice" }] };
    if (url.includes("/compare/")) {
      return over.compare?.(url) ?? { body: { merge_base_commit: { sha: CAND }, files: [{ filename: "lib/ai-review-x.ts" }] } };
    }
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
    expect(await ev.merge(SHA, CAND)).toEqual({
      review: "success", labels: ["engine"], unmeasured: false, reviewHead: HEAD, base: CAND, headPaths: ["lib/ai-review-x.ts"],
    });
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
    await githubEvidence("owner/repo", "sekret", fetchImpl).merge(SHA, CAND).catch(() => undefined);
    expect(seen[0]).toContain("Bearer sekret");
    expect(seen[0].split(" ")[0]).not.toContain("sekret");
  });

  test("an override label on the merge's pull request is reported, for the caller to refuse", async () => {
    const ev = reader(good({ pulls: () => ({ body: [{ number: 9, merge_commit_sha: SHA, head: { sha: HEAD }, labels: [{ name: "ai-review-override" }] }] }) }));
    expect((await ev.merge(SHA, CAND)).labels).toEqual(["ai-review-override"]);
  });

  test("a pull request that only contains the commit does not stand in for its merge: the read throws", async () => {
    const other = "c".repeat(40);
    const ev = reader(good({ pulls: () => ({ body: [{ number: 7, merge_commit_sha: other, head: { sha: HEAD }, labels: [] }] }) }));
    await expect(ev.merge(SHA, CAND)).rejects.toThrow(/no pull request merged as/);
  });

  test("a skipped job and an unknown conclusion are passed through as read, never turned into success", async () => {
    for (const c of ["skipped", "cancelled", "neutral", "startup_failure", "something-new"]) {
      const ev = reader(good({ runs: () => ({ body: { total_count: 1, check_runs: [run("ai-review", c)] } }) }));
      expect((await ev.merge(SHA, CAND)).review).toBe(c);
    }
  });

  test("a run still in progress has no conclusion", async () => {
    const ev = reader(good({ runs: () => ({ body: { total_count: 1, check_runs: [run("ai-review", null)] } }) }));
    expect((await ev.merge(SHA, CAND)).review).toBeNull();
  });

  test("with a rerun, the latest run of the name is the one read", async () => {
    const runs = [
      run("ai-review", "failure", { started_at: "2026-12-26T09:00:00Z" }),
      run("ai-review", "success", { started_at: "2026-12-26T10:00:00Z" }),
      run("ai-review", "cancelled", { started_at: "2026-12-26T08:00:00Z" }),
    ];
    const ev = reader(good({ runs: () => ({ body: { total_count: 3, check_runs: runs } }) }));
    expect((await ev.merge(SHA, CAND)).review).toBe("success");
  });

  test("no run of the name reads as null", async () => {
    const ev = reader(good({ runs: () => ({ body: { total_count: 0, check_runs: [] } }) }));
    expect((await ev.merge(SHA, CAND)).review).toBeNull();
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
    await expect(which === "merge" ? ev.merge(SHA, CAND) : ev.control(SHA)).rejects.toThrow();
  });

  test("a fetch that throws propagates", async () => {
    const ev = githubEvidence("owner/repo", "tok", (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch);
    await expect(ev.merge(SHA, CAND)).rejects.toThrow("ECONNRESET");
  });
});

describe("githubEvidence: the reviewer's identity and verdict, not just its name (#5258 part A)", () => {
  test("a run of the right name from another app is ignored: the reading is none, for the review and the control", async () => {
    const foreign = (name: string) => ({ body: { total_count: 1, check_runs: [run(name, "success", { app: { slug: "some-other-app" } })] } });
    const ev = reader(good({ runs: (u) => foreign(u.includes("ai-review-control") ? "ai-review-control" : "ai-review") }));
    expect((await ev.merge(SHA, CAND)).review).toBeNull();
    expect(await ev.control(SHA)).toBeNull();
  });

  test("a run that names no app is ignored too: an unreadable author is not github-actions", async () => {
    const noApp = { ...run("ai-review", "success"), app: null };
    const ev = reader(good({ runs: () => ({ body: { total_count: 1, check_runs: [noApp] } }) }));
    expect((await ev.merge(SHA, CAND)).review).toBeNull();
  });

  test("a foreign app's later success does not overwrite the workflow's own earlier failure", async () => {
    const runs = [
      run("ai-review", "failure", { started_at: "2026-12-26T09:00:00Z" }),
      run("ai-review", "success", { started_at: "2026-12-26T11:00:00Z", app: { slug: "impostor" } }),
    ];
    const ev = reader(good({ runs: () => ({ body: { total_count: 2, check_runs: runs } }) }));
    expect((await ev.merge(SHA, CAND)).review).toBe("failure");
  });

  test("a success whose annotations name UNMEASURED is reported unmeasured (no credential, no review)", async () => {
    const ev = reader(good({ annotations: () => ({ body: [{ title: "AI review UNMEASURED", message: "No Claude credential is configured", annotation_level: "warning" }] }) }));
    const m = await ev.merge(SHA, CAND);
    expect(m.review).toBe("success");
    expect(m.unmeasured).toBe(true);
  });

  test("UNMEASURED in an annotation's message alone counts, whatever its title", async () => {
    const ev = reader(good({ annotations: () => ({ body: [{ title: "x", message: "this check is UNMEASURED", annotation_level: "warning" }] }) }));
    expect((await ev.merge(SHA, CAND)).unmeasured).toBe(true);
  });

  test("the annotations are read for the run that was picked, by its id", async () => {
    const { fetchImpl, urls } = stub(good({ runs: () => ({ body: { total_count: 1, check_runs: [run("ai-review", "success", { id: 4242 })] } }) }));
    await githubEvidence("owner/repo", "tok", fetchImpl).merge(SHA, CAND);
    expect(urls.some((u) => u.includes("/check-runs/4242/annotations"))).toBe(true);
  });

  test.each([
    ["annotations that cannot be read", { annotations: () => ({ status: 502, body: {} }) }],
    ["annotations of the wrong shape", { annotations: () => ({ body: { message: "x" } }) }],
    ["annotations that fill the 100-item page", { annotations: () => ({ body: Array.from({ length: 100 }, () => ({ title: "note", message: "m" })) }) }],
    ["a compare that cannot be read", { compare: () => ({ status: 404, body: {} }) }],
    ["a compare with no merge base", { compare: () => ({ body: { files: [] } }) }],
    ["a compare whose file list fills GitHub's 100-file page and may be cut short", { compare: () => ({ body: { merge_base_commit: { sha: CAND }, files: Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.ts` })) } }) }],
    ["a run whose head_sha is not the pull request's head", { runs: () => ({ body: { total_count: 1, check_runs: [run("ai-review", "success", { head_sha: "e".repeat(40) })] } }) }],
    ["a run with no head_sha", { runs: () => ({ body: { total_count: 1, check_runs: [run("ai-review", "success", { head_sha: undefined })] } }) }],
  ])("%s throws, so the caller cannot read it as proof", async (_n, over) => {
    await expect(reader(good(over)).merge(SHA, CAND)).rejects.toThrow();
  });

  test("a review run on a head that does not descend from the candidate reports the other merge base", async () => {
    const other = "e".repeat(40);
    const ev = reader(good({ compare: () => ({ body: { merge_base_commit: { sha: other }, files: [] } }) }));
    expect((await ev.merge(SHA, CAND)).base).toBe(other);
  });

  test("the head is compared against the candidate commit, three dots, so the files are the head's own difference", async () => {
    const { fetchImpl, urls } = stub(good());
    await githubEvidence("owner/repo", "tok", fetchImpl).merge(SHA, CAND);
    expect(urls.some((u) => u.includes(`/compare/${CAND}...${HEAD}`))).toBe(true);
  });
});

describe("fastPathEvidence: positive evidence or nothing", () => {
  const CANDIDATE = "c1";
  const proven: MergeEvidence = { review: "success", labels: [], unmeasured: false, reviewHead: "h1", base: CANDIDATE, headPaths: ["lib/other.ts"] };
  const ok: ReviewEvidence = { merge: async () => proven, control: async () => "success" };
  const withMerge = (m: Partial<MergeEvidence>): ReviewEvidence => ({ ...ok, merge: async () => ({ ...proven, ...m }) });
  const tooling = (p: string) => p.startsWith("lib/ai-review-");
  const ctx = (over: Partial<ProofContext> = {}): ProofContext => ({ isTooling: tooling, mergePaths: () => [], ...over });

  test("positive control", async () => {
    expect(await fastPathEvidence(ok, ["m1"], CANDIDATE, 1, ctx())).toBeNull();
  });

  test("the merge is read against the candidate's commit", async () => {
    const seen: string[] = [];
    const ev: ReviewEvidence = { ...ok, merge: async (m, c) => { seen.push(`${m} ${c}`); return proven; } };
    await fastPathEvidence(ev, ["m1"], CANDIDATE, 1, ctx());
    expect(seen).toEqual(["m1 c1"]);
  });

  test.each([
    ["no merges at all", ok, [] as string[], ctx(), "no soaking merge"],
    ["a skipped review", withMerge({ review: "skipped" }), ["m1"], ctx(), "skipped"],
    ["an override label", withMerge({ labels: ["ai-review-override"] }), ["m1"], ctx(), "override"],
    ["a red control run", { ...ok, control: async () => "failure" }, ["m1"], ctx(), "failure"],
    ["a reader that throws", { ...ok, merge: async () => { throw new Error("boom"); } }, ["m1"], ctx(), "boom"],
    ["a success that was UNMEASURED for want of a credential", withMerge({ unmeasured: true }), ["m1"], ctx(), "UNMEASURED"],
    ["a review head that does not descend from the candidate", withMerge({ base: "older" }), ["m1"], ctx(), "descend"],
    ["no review head or merge base read", withMerge({ base: null, reviewHead: null }), ["m1"], ctx(), "descend"],
    ["a review head carrying review tooling the candidate lacks", withMerge({ headPaths: ["lib/ai-review-rounds.ts"] }), ["m1"], ctx(), "lib/ai-review-rounds.ts"],
    ["a merge commit that carries review tooling", ok, ["m1"], ctx({ mergePaths: () => ["lib/ai-review-rounds.ts"] }), "lib/ai-review-rounds.ts"],
    ["a merge whose paths cannot be read", ok, ["m1"], ctx({ mergePaths: () => { throw new Error("bad object"); } }), "bad object"],
  ])("%s gives a reason", async (_n, ev, merges, c, text) => {
    const why = await fastPathEvidence(ev, merges, CANDIDATE, 1, c);
    expect(why).not.toBeNull();
    expect(why).toContain(text);
  });

  test("a counted merge needs all of it: an unproven merge is skipped and a later proven one counts", async () => {
    const ev: ReviewEvidence = { ...ok, merge: async (m) => (m === "m1" ? { ...proven, base: "older" } : proven) };
    expect(await fastPathEvidence(ev, ["m1", "m2"], CANDIDATE, 1, ctx())).toBeNull();
    expect(await fastPathEvidence(ev, ["m1"], CANDIDATE, 1, ctx())).not.toBeNull();
  });

  test("a required count above what the merges can supply is refused", async () => {
    expect(await fastPathEvidence(ok, ["m1"], CANDIDATE, 2, ctx())).not.toBeNull();
  });
});
