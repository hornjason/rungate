/**
 * #4752, SC-2767 — a merged pull request's CI reading leaves out the runs the
 * merge itself started.
 *
 * The CI reading workflow runs on `pull_request_target: closed`, and that run
 * carries the pull request's head sha: the command listed its own run, in
 * progress, among the runs for the head and refused the whole reading, so every
 * live reading was UNMEASURED. Read later, the runs the close started made the
 * last check end after the merge. The fixture below has the shape the REST API
 * listed for PR #4746: its checks, then the CI reading run and a Board decider
 * run, both created after the merge.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join, resolve } from "path";

import { ciReadingFor, createdBeforeMerge, type JobShape, type WorkflowRunShape } from "../lib/ci-reading";

const ROOT = resolve(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "ci-reading.ts");
const SHA = "b".repeat(40);
const at = (hms: string) => `2026-12-15T${hms}.000Z`;

const PR = { number: 4746, created_at: at("11:40:00"), merged_at: at("12:00:00") };

const run = (id: number, name: string, created: string, status = "completed"): WorkflowRunShape =>
  ({ id, name, run_attempt: 1, status, created_at: at(created), run_started_at: at(created) });
const job = (name: string, run_id: number, from: string | null, to: string | null, conclusion: string | null = "success"): JobShape =>
  ({ name, run_id, run_attempt: 1, status: to ? "completed" : "in_progress", conclusion, started_at: from ? at(from) : null, completed_at: to ? at(to) : null });

const BEFORE: WorkflowRunShape[] = [run(1, "CI", "11:41:00"), run(2, "closing-references", "11:41:00"), run(3, "ai-review", "11:41:00")];
const AFTER: WorkflowRunShape[] = [run(4, "CI reading", "12:00:01", "in_progress"), run(5, "Board decider", "12:00:02")];
const JOBS_BEFORE: JobShape[] = [
  job("test-shard (3)", 1, "11:42:00", "11:52:00"),
  job("test", 1, "11:52:57", "11:59:57"),
  job("e2e", 1, null, null, "skipped"),
  job("closing-references", 2, "11:41:20", "11:42:30"),
  job("ai-review", 3, "11:41:10", "11:46:10"),
];
const JOBS_AFTER: JobShape[] = [job("write-the-reading", 4, "12:00:03", null, null), job("decide", 5, "12:00:05", "12:09:00")];

const reading = () => ciReadingFor({ pr: PR, runs: [...BEFORE, ...AFTER], jobs: [...JOBS_BEFORE, ...JOBS_AFTER] });

describe("SC-2767: every merged pull request carries a CI reading, read from the runs it waited on", () => {
  test("SC-2767: the reading is MEASURED while its own run is still in progress", () => {
    expect(reading().status).toBe("MEASURED");
  });

  test("last check to merge is a measured 3 s, not a negative span", () => {
    const r = reading();
    if (r.status !== "MEASURED") throw new Error(r.reason);
    expect(r.spans.lastCheckToMerge).toEqual({ status: "MEASURED", ms: 3000 });
    expect(r.spans.openToFirstCheck).toEqual({ status: "MEASURED", ms: 70_000 });
  });

  test("the critical path runs through the pull request's checks only", () => {
    const r = reading();
    if (r.status !== "MEASURED") throw new Error(r.reason);
    expect(r.criticalPath.checks).toEqual(["CI / test-shard (3)", "CI / test"]);
    expect(r.criticalPath.duration).toEqual({ status: "MEASURED", ms: 17 * 60_000 });
  });

  test("the left-out runs and their jobs are in no part of the reading", () => {
    const r = reading();
    if (r.status !== "MEASURED") throw new Error(r.reason);
    expect(r.checks.map(c => c.name).sort()).toEqual(["ai-review", "closing-references", "e2e", "test", "test-shard (3)"]);
    expect(r.queue.map(q => q.runId).sort()).toEqual([1, 2, 3]);
  });

  test("a skipped check reads UNMEASURED, never 0", () => {
    const r = reading();
    if (r.status !== "MEASURED") throw new Error(r.reason);
    const e2e = r.checks.find(c => c.name === "e2e")!;
    expect(e2e.duration.status).toBe("UNMEASURED");
    expect(e2e.duration).not.toEqual({ status: "MEASURED", ms: 0 });
  });

  test("a run in progress that was created before the merge still refuses the reading", () => {
    const r = ciReadingFor({ pr: PR, runs: [run(1, "CI", "11:41:00", "in_progress")], jobs: [] });
    expect(r.status).toBe("UNMEASURED");
    if (r.status === "UNMEASURED") expect(r.reason).toContain("run 1 attempt 1 is in_progress");
  });

  test("a merged pull request whose every run was created after the merge reads UNMEASURED and says so", () => {
    const r = ciReadingFor({ pr: PR, runs: AFTER, jobs: JOBS_AFTER });
    expect(r.status).toBe("UNMEASURED");
    if (r.status === "UNMEASURED") expect(r.reason).toContain("created at or after the merge");
  });

  test("the predicate: a run created in the merge second is left out; one that does not parse is kept", () => {
    expect(createdBeforeMerge({ created_at: at("11:59:59") }, PR.merged_at)).toBe(true);
    expect(createdBeforeMerge({ created_at: at("12:00:00") }, PR.merged_at)).toBe(false);
    expect(createdBeforeMerge({ created_at: at("12:00:01") }, PR.merged_at)).toBe(false);
    expect(createdBeforeMerge({ created_at: "not a time" }, PR.merged_at)).toBe(true);
  });

  test("a run whose creation time does not parse is read, and its queue time reads UNMEASURED", () => {
    const odd: WorkflowRunShape = { ...run(6, "odd", "11:41:00"), created_at: "not a time" };
    const r = ciReadingFor({ pr: PR, runs: [...BEFORE, odd], jobs: [...JOBS_BEFORE, job("odd-job", 6, "11:42:00", "11:43:00")] });
    if (r.status !== "MEASURED") throw new Error(r.reason);
    expect(r.checks.map(c => c.name)).toContain("odd-job");
    expect(r.queue.find(q => q.runId === 6)!.wait.status).toBe("UNMEASURED");
  });

  test("a job whose run is not in the input is still read, under its run id", () => {
    const r = ciReadingFor({ pr: PR, runs: [...BEFORE, ...AFTER], jobs: [...JOBS_BEFORE, ...JOBS_AFTER, job("orphan", 999, "11:42:00", "11:43:00")] });
    if (r.status !== "MEASURED") throw new Error(r.reason);
    expect(r.checks.find(c => c.name === "orphan")?.workflow).toBe("run 999");
  });

  test("the generated workflow runs on close and guards on merged", () => {
    const yml = readFileSync(join(ROOT, ".github", "workflows", "ci-reading.yml"), "utf8");
    expect(yml).toContain("pull_request_target:");
    expect(yml).toMatch(/types:\s*\[closed\]/);
    expect(yml).toContain("github.event.pull_request.merged == true");
  });
});

// ---- the command, through a stub API ----------------------------------------

const seen: string[] = [];
let listed: unknown[] = [...BEFORE, ...AFTER];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    seen.push(p);
    const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });
    if (p === "/repos/o/r/pulls/4746") return json({ ...PR, head: { sha: SHA } });
    if (p === "/repos/o/r/actions/runs") return json({ total_count: listed.length, workflow_runs: listed });
    const m = p.match(/^\/repos\/o\/r\/actions\/runs\/(\d+)\/attempts\/1\/jobs$/);
    if (m) {
      const jobs = [...JOBS_BEFORE, ...JOBS_AFTER].filter(j => j.run_id === Number(m[1]));
      return json({ total_count: jobs.length, jobs });
    }
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  },
});
afterAll(() => server.stop(true));

async function command() {
  seen.length = 0;
  const p = Bun.spawn(["bun", SCRIPT, "--pr", "4746", "--repo", "o/r"], {
    cwd: ROOT,
    env: { ...process.env, GITHUB_TOKEN: "stub-token", GH_TOKEN: "stub-token", GITHUB_API_URL: `http://127.0.0.1:${server.port}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const killer = setTimeout(() => p.kill(), 15_000);
  const [stdout, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  clearTimeout(killer);
  return { stdout, code };
}

describe("SC-2767: the command reads the same through a stub API", () => {
  test("it prints a MEASURED reading and never asks for a run the merge started", async () => {
    listed = [...BEFORE, ...AFTER];
    const r = await command();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("ci-reading #4746: MEASURED");
    expect(r.stdout).toContain("last check → merge: 0m 3s");
    expect(r.stdout).toContain("critical path: 17m 0s (CI / test-shard (3) → CI / test)");
    expect(seen.filter(p => /\/runs\/[45]\//.test(p))).toEqual([]);
  });

  test("every run created after the merge prints UNMEASURED with the reason and exits 0", async () => {
    listed = [...AFTER];
    const r = await command();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("UNMEASURED");
    expect(r.stdout).toContain("created at or after the merge");
    expect(seen.filter(p => /\/runs\/\d+\//.test(p))).toEqual([]);
  });
});
