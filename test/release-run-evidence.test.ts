/**
 * Covers SC-823, SC-824 (HARNESS-STANDARD.md) — what the publish-window
 * tolerance is allowed to accept as evidence that a release was triggered.
 *
 * The tolerance separates *the registry does not have it YET* from *somebody
 * bumped the version and never published*. Those states are observationally
 * identical at the instant you look, so the whole tolerance rests on one
 * reading, and its history is a sequence of moving that reading further from
 * the party being measured:
 *
 *   1. #1237 — `git log -1 --format=%cI v<version>` in the measured checkout.
 *      An unpushed local tag, or a local BRANCH of that name, bought ninety
 *      minutes of tolerance.
 *   2. #1252 — `ls-remote` against origin, dated off the ref. Produced outside
 *      the checkout, but a pushed tag is not proof a release ran, and it
 *      cannot tell a running release from one that failed in its first
 *      minute.
 *   3. #1266 — the `release.yml` run GitHub recorded for the tag: when it
 *      started, whether it is still going, and how it ended. This file.
 *
 * ## Every case here is offline, deliberately
 *
 * `readReleaseRun` takes its `fetch` as an argument, the way `readPackument`
 * does, and every case hands it a fake that serves a canned Actions API body.
 * The issue that asked for this reading set the condition that it not put a
 * rate-limited network call on a unit test's path (#1223's shard carries a
 * `gh: HTTP 503` of exactly that shape). The one live call is in
 * `test/distribution-standing.test.ts`, and it is made only when the registry
 * lacks the tree's version.
 *
 * What a fake cannot prove is that GitHub honours the query. Measured on
 * 2026-12-01 against hornjason/rungate: `branch=v0.8.50&event=push` returned
 * one run, 0.8.50's, while `head_branch=v0.8.49` was ignored and returned all
 * 64. So the URL is asserted here, and the reader re-checks `head_branch` and
 * `event` on every run it is handed: a server that ignores the filter yields
 * other tags' runs, which must read as absent, not as this release.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import {
  PUBLISH_WINDOW_MS,
  RELEASE_WORKFLOW,
  publishState,
  readReleaseRun,
  type Packument,
} from "../lib/publish-window";

const ROOT = join(import.meta.dir, "..");
const REPO = "hornjason/rungate";

/** One `workflow_runs` entry, shaped like the API's, trimmed to what is read. */
const apiRun = (over: Record<string, unknown> = {}) => ({
  event: "push",
  head_branch: "v1.2.3",
  status: "in_progress",
  conclusion: null,
  run_started_at: "2026-11-29T23:18:11Z",
  ...over,
});

/** A fake `fetch` that serves `body` with `status`, and records what it was asked. */
function serve(body: unknown, status = 200) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const impl = (async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url: String(url), headers: { ...(init?.headers ?? {}) } });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("#1266 the request names the release workflow, the tag, and a push", () => {
  test("it asks the Actions API for release.yml's push runs on the tag", async () => {
    const { impl, calls } = serve({ workflow_runs: [] });
    await readReleaseRun(REPO, "1.2.3", { fetchImpl: impl });
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.origin).toBe("https://api.github.com");
    expect(url.pathname).toBe(`/repos/${REPO}/actions/workflows/${RELEASE_WORKFLOW}/runs`);
    // `branch`, not `head_branch`: the API ignores the second (measured above).
    expect(url.searchParams.get("branch")).toBe("v1.2.3");
    expect(url.searchParams.get("event")).toBe("push");
  });

  test("a token is sent when there is one, and nothing is sent when it is empty", async () => {
    // Unauthenticated, a runner shares sixty requests an hour with every other
    // job on its address. The token is what keeps the in-window read honest.
    const withToken = serve({ workflow_runs: [] });
    await readReleaseRun(REPO, "1.2.3", { fetchImpl: withToken.impl, token: "t0k" });
    expect(withToken.calls[0]!.headers.authorization).toBe("Bearer t0k");

    const empty = serve({ workflow_runs: [] });
    await readReleaseRun(REPO, "1.2.3", { fetchImpl: empty.impl, token: "" });
    expect(empty.calls[0]!.headers.authorization).toBeUndefined();
  });

  test("RELEASE_WORKFLOW is the file this repository releases from", () => {
    expect(existsSync(join(ROOT, ".github", "workflows", RELEASE_WORKFLOW))).toBe(true);
  });

  test("release.yml runs on a push only for tags, so a push run on v<version> IS the tag push", () => {
    // The reading takes "a push run whose head_branch is v1.2.3" as "the tag
    // v1.2.3 was pushed". That holds only while release.yml has no
    // `push: branches:` trigger — a branch named v1.2.3 would otherwise mint
    // the same evidence, the defect #1252 removed from the git reading.
    const yaml = Bun.YAML.parse(
      readFileSync(join(ROOT, ".github", "workflows", RELEASE_WORKFLOW), "utf-8"),
    ) as { on?: { push?: Record<string, unknown> } };
    const push = yaml.on?.push;
    expect(push, "release.yml no longer triggers on push at all").toBeDefined();
    expect(Object.keys(push!).sort()).toEqual(["tags"]);
  });

  test("the release job reads its own run with its own token, granted actions: read", () => {
    // Every release makes the live read, in release.yml's `bun test`, before
    // `npm publish`. That step's GITHUB_TOKEN is RUNGATE_PROJECT_TOKEN, for the
    // board, and nothing records that secret carrying Actions read. A refused
    // read there stops the release after the tag is pushed and costs a version
    // number. The job's own token can read its own repository's runs once the
    // job grants `actions: read`, so the read does not depend on the secret's
    // scopes (PR #3239 review).
    type Step = { run?: string; env?: Record<string, string> };
    const yaml = Bun.YAML.parse(
      readFileSync(join(ROOT, ".github", "workflows", RELEASE_WORKFLOW), "utf-8"),
    ) as { jobs?: { release?: { permissions?: Record<string, string>; steps?: Step[] } } };
    const job = yaml.jobs?.release;
    expect(job?.permissions?.actions, "the release job does not grant actions: read").toBe("read");
    const suite = (job?.steps ?? []).filter(s => s.run?.trim() === "bun test");
    expect(suite, "release.yml has no single plain `bun test` step").toHaveLength(1);
    expect(suite[0]!.env?.RELEASE_RUN_TOKEN).toBe("${{ github.token }}");

    // The reader has to prefer that variable, or the grant is decoration.
    const standing = readFileSync(join(ROOT, "test", "distribution-standing.test.ts"), "utf-8");
    expect(standing).toContain(
      "token: process.env.RELEASE_RUN_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN,",
    );
  });
});

describe("#1266 the reply is read, and only this tag's push runs count", () => {
  test("no run for the tag is null — the red state", async () => {
    const { impl } = serve({ total_count: 0, workflow_runs: [] });
    expect(await readReleaseRun(REPO, "1.2.3", { fetchImpl: impl })).toBeNull();
  });

  test("a run for the tag is read: start, status and conclusion", async () => {
    // The row people forget: a reader returning `null` for everything passes
    // every refusal in this file.
    const { impl } = serve({
      workflow_runs: [apiRun({ status: "completed", conclusion: "failure" })],
    });
    expect(await readReleaseRun(REPO, "1.2.3", { fetchImpl: impl })).toEqual({
      startedAt: "2026-11-29T23:18:11Z",
      status: "completed",
      conclusion: "failure",
    });
  });

  test("another tag's run is not this release's, even when the server sent it", async () => {
    // A server that ignored the `branch` filter returns the newest runs of
    // every tag. Taking the first would hand 1.2.4 the evidence of 1.2.3's
    // release — or of a release that already succeeded.
    const { impl } = serve({
      workflow_runs: [apiRun({ head_branch: "v1.2.4" }), apiRun({ head_branch: "1.2.3" })],
    });
    expect(await readReleaseRun(REPO, "1.2.3", { fetchImpl: impl })).toBeNull();
  });

  test("a run started some other way is not a release triggered by the tag", async () => {
    const { impl } = serve({ workflow_runs: [apiRun({ event: "workflow_dispatch" })] });
    expect(await readReleaseRun(REPO, "1.2.3", { fetchImpl: impl })).toBeNull();
  });

  test("of several runs for the tag, the one that started last is the release", async () => {
    // A tag deleted and pushed again starts a second run. The order the API
    // returns is not relied on.
    const { impl } = serve({
      workflow_runs: [
        apiRun({ run_started_at: "2026-11-29T22:00:00Z", status: "completed", conclusion: "failure" }),
        apiRun({ run_started_at: "2026-11-29T23:00:00Z", status: "in_progress" }),
        apiRun({ run_started_at: "2026-11-29T21:00:00Z", status: "completed", conclusion: "success" }),
      ],
    });
    const r = await readReleaseRun(REPO, "1.2.3", { fetchImpl: impl });
    expect(r?.startedAt).toBe("2026-11-29T23:00:00Z");
    expect(r?.status).toBe("in_progress");
  });

  test("a run with no usable start time is not evidence", async () => {
    const { impl } = serve({
      workflow_runs: [apiRun({ run_started_at: null }), apiRun({ run_started_at: "yesterday" })],
    });
    expect(await readReleaseRun(REPO, "1.2.3", { fetchImpl: impl })).toBeNull();
  });
});

describe("#1266 a failed read throws and names its cause; it is never 'no run'", () => {
  test("a non-2xx reply throws with the status", async () => {
    // Not null. Null means "GitHub says no release ran", and a 503 says no
    // such thing — reporting it as NEVER_PUBLISHED would accuse the tree of
    // the defect when the instrument is what failed.
    const { impl } = serve({ message: "unavailable" }, 503);
    await expect(readReleaseRun(REPO, "1.2.3", { fetchImpl: impl })).rejects.toThrow("503");
  });

  test("a reply with no workflow_runs list throws", async () => {
    const { impl } = serve({ message: "Not Found" });
    await expect(readReleaseRun(REPO, "1.2.3", { fetchImpl: impl })).rejects.toThrow("workflow_runs");
  });

  test("a repository that is not owner/name throws, and makes no request", async () => {
    const { impl, calls } = serve({ workflow_runs: [] });
    await expect(readReleaseRun("../../users", "1.2.3", { fetchImpl: impl })).rejects.toThrow();
    await expect(readReleaseRun("hornjason/rungate?x=1", "1.2.3", { fetchImpl: impl })).rejects.toThrow();
    await expect(readReleaseRun("hornjason/..", "1.2.3", { fetchImpl: impl })).rejects.toThrow();
    await expect(readReleaseRun("api.github.com@evil/x", "1.2.3", { fetchImpl: impl })).rejects.toThrow();
    // ...and a real name with a dot in it is not refused.
    await readReleaseRun("hornjason/.github", "1.2.3", { fetchImpl: impl });
    expect(calls).toHaveLength(1);
  });

  test("a string that is not a version is null before any request — no tag can carry it", async () => {
    const { impl, calls } = serve({ workflow_runs: [apiRun({ head_branch: "v--all" })] });
    expect(await readReleaseRun(REPO, "--all", { fetchImpl: impl })).toBeNull();
    expect(await readReleaseRun(REPO, "HEAD", { fetchImpl: impl })).toBeNull();
    expect(await readReleaseRun(REPO, "", { fetchImpl: impl })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  test("a prerelease and a build-metadata version are still versions", async () => {
    const { impl, calls } = serve({ workflow_runs: [] });
    await readReleaseRun(REPO, "1.2.3-rc.1", { fetchImpl: impl });
    await readReleaseRun(REPO, "1.2.3+build.5", { fetchImpl: impl });
    expect(calls.map(c => new URL(c.url).searchParams.get("branch"))).toEqual([
      "v1.2.3-rc.1",
      "v1.2.3+build.5",
    ]);
  });
});

describe("#1266 the reading feeds the classifier: 0.8.50, replayed", () => {
  // 0.8.50's release run, as the API reported it on 2026-12-01. 0.8.50 is not
  // on npm: the registry went from 0.8.49 to 0.8.51.
  const REGISTRY: Packument = {
    latest: "0.8.49",
    versions: ["0.8.48", "0.8.49"],
    time: { "0.8.48": "2026-11-24T10:00:00.000Z", "0.8.49": "2026-11-25T21:55:00.000Z" },
  };
  const at = async (status: string, conclusion: string | null) => {
    const { impl } = serve({
      workflow_runs: [
        apiRun({ head_branch: "v0.8.50", run_started_at: "2026-11-29T23:18:11Z", status, conclusion }),
      ],
    });
    return readReleaseRun(REPO, "0.8.50", { fetchImpl: impl });
  };

  test("while the run was going — PUBLISH_PENDING", async () => {
    const reading = await at("in_progress", null);
    expect(reading, "the reading this case classifies was never taken").not.toBeNull();
    expect(
      publishState({
        treeVersion: "0.8.50",
        packument: REGISTRY,
        releaseRun: reading,
        now: new Date("2026-11-29T23:30:00Z"),
      }),
    ).toBe("PUBLISH_PENDING");
  });

  test("the second it failed — NEVER_PUBLISHED, 73 minutes before the window would have closed", async () => {
    const reading = await at("completed", "failure");
    // Without this a reader returning null reaches NEVER_PUBLISHED by the
    // no-run branch, and the case cannot tell the two routes apart.
    expect(reading, "the reading this case classifies was never taken").not.toBeNull();
    const now = new Date("2026-11-29T23:35:17Z");
    expect(now.getTime() - Date.parse(reading!.startedAt)).toBeLessThan(PUBLISH_WINDOW_MS);
    expect(
      publishState({ treeVersion: "0.8.50", packument: REGISTRY, releaseRun: reading, now }),
    ).toBe("NEVER_PUBLISHED");
  });
});
