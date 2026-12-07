/**
 * Covers SC-823, SC-824 (HARNESS-STANDARD.md) — the publish window, and the
 * three states a naive check collapses into one.
 *
 * #1237 — every publish reddened `main` until a human edited `SUCCESS.md`.
 * #1226 — the same release, the other side of the publish, reported as a
 * repo-wide merge block.
 *
 * Both are the same reading taken by two checks with two tolerances, and
 * neither check could tell these apart:
 *
 *   1. the tree declares a version the registry does not have YET — a release
 *      is in flight, and the only honest answer is to wait;
 *   2. somebody bumped the version and never published — a real defect that
 *      must stay red, because `main` is claiming a version no consumer can
 *      obtain and nothing is going to fix that on its own;
 *   3. the registry HAS the version and its `latest` dist-tag has not caught
 *      up — a propagation artefact of the read, not a fact about the tree.
 *
 * State 3 is decided WITHOUT a clock, from the versions list — the same
 * reading `release.yml`'s postflight trusts and for the same reason (#445): a
 * dist-tag is a pointer that moves on its own schedule, and three consecutive
 * successful releases were reported as failures by reading it.
 *
 * States 1 and 2 are the same instant observed through different futures.
 * The separator is the release RUN, as GitHub recorded it (#1266): a tree
 * carrying a version with no `release.yml` run was never released at all, a
 * run that finished without succeeding is a release that did not land the
 * moment it ends, and a run older than the window is a release that was
 * triggered and did not land. Until #1266 it was the pushed tag, which cannot
 * tell a running release from one that failed in its first minute — 0.8.50's
 * run failed at 23:35:16Z and the tag kept it "pending" until 00:48.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, relative, resolve } from "path";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { relativeImports } from "../lib/text-path-scan";
import { registryCasesRun } from "../lib/live-sources";
import {
  PUBLISH_WINDOW_MS,
  candidateOnNext,
  previousFinalPublished,
  previousPublished,
  publishState,
  readPackument,
  readReleaseRun,
  type Packument,
  type ReleaseRun,
} from "../lib/publish-window";

/**
 * The real shape, trimmed. `time` carries one entry per version plus
 * `created`/`modified`, which are NOT versions and must not be read as any.
 */
const REGISTRY: Packument = {
  latest: "0.8.1",
  versions: ["0.7.0", "0.8.0", "0.8.1"],
  time: {
    created: "2026-09-19T18:59:54.974Z",
    modified: "2026-10-22T19:04:38.113Z",
    "0.7.0": "2026-10-22T01:30:57.128Z",
    "0.8.0": "2026-10-22T15:15:23.092Z",
    "0.8.1": "2026-10-22T19:04:37.788Z",
  },
};

/** `v0.8.1` was pushed, and its release run started, at this time; the registry served it at 19:04:37Z. */
const RUN_STARTED = "2026-10-22T18:48:45Z";
const at = (iso: string) => new Date(iso);

/** A release run as GitHub records it. In flight unless told otherwise. */
const run = (startedAt: string, status = "in_progress", conclusion: string | null = null): ReleaseRun => ({
  startedAt,
  status,
  conclusion,
});
const RUNNING = run(RUN_STARTED);

describe("#1226 the three states a version question actually has", () => {
  test("the registry serves the tree's version and says so — PUBLISHED", () => {
    expect(
      publishState({
        treeVersion: "0.8.1",
        packument: REGISTRY,
        releaseRun: RUNNING,
        now: at("2026-10-22T20:00:00Z"),
      }),
    ).toBe("PUBLISHED");
  });

  test("the registry HAS the version and latest lags — TAG_LAG, not a defect", () => {
    // The CDN edge the brief names. `dist-tags.latest` can report the old
    // version for a while after a successful publish from another vantage
    // point. The versions list cannot: a version is in it or it is not.
    // Decided with no clock at all, so a long propagation delay cannot age
    // into NEVER_PUBLISHED.
    expect(
      publishState({
        treeVersion: "0.8.1",
        packument: { ...REGISTRY, latest: "0.8.0" },
        releaseRun: RUNNING,
        now: at("2027-06-01T00:00:00Z"),
      }),
    ).toBe("TAG_LAG");
  });

  test("absent from the registry, release run in flight inside the window — PUBLISH_PENDING", () => {
    // 0.8.2 is not on the registry and its release run started eleven minutes
    // ago. Measured on the 0.8.1 release: tag at 18:48:45Z, registry served
    // it at 19:04:37Z — sixteen minutes, almost all of it the full suite the
    // release runs against the tag before publishing.
    expect(
      publishState({
        treeVersion: "0.8.2",
        packument: REGISTRY,
        releaseRun: run("2026-10-23T10:00:00Z"),
        now: at("2026-10-23T10:11:00Z"),
      }),
    ).toBe("PUBLISH_PENDING");
  });

  test("a queued run is in flight too — PUBLISH_PENDING", () => {
    // A slow runner queue is the reason the window is five times the
    // measured release, so a run nobody has picked up yet must be tolerated.
    expect(
      publishState({
        treeVersion: "0.8.2",
        packument: REGISTRY,
        releaseRun: run("2026-10-23T10:00:00Z", "queued"),
        now: at("2026-10-23T10:11:00Z"),
      }),
    ).toBe("PUBLISH_PENDING");
  });

  test("absent from the registry and NO release run — NEVER_PUBLISHED", () => {
    // This is the negative control the whole tolerance stands on. It is the
    // state that MUST stay red, and it differs from the row above in exactly
    // one input: whether a release was ever triggered for this version.
    expect(
      publishState({
        treeVersion: "0.8.2",
        packument: REGISTRY,
        releaseRun: null,
        now: at("2026-10-23T10:11:00Z"),
      }),
    ).toBe("NEVER_PUBLISHED");
  });

  test("#1266: a run that FAILED inside the window — NEVER_PUBLISHED at once", () => {
    // What the tag could not say. 0.8.50: its release run started at
    // 23:18:11Z and concluded `failure` at 23:35:16Z, and 0.8.50 is not on
    // npm. Read from the tag, a tree declaring it was "publishing" until
    // 00:48. Read from the run, it is red one second after the run ended.
    const failed = run("2026-11-29T23:18:11Z", "completed", "failure");
    expect(
      publishState({
        treeVersion: "0.8.50",
        packument: REGISTRY,
        releaseRun: failed,
        now: at("2026-11-29T23:35:17Z"),
      }),
    ).toBe("NEVER_PUBLISHED");
  });

  test("#1266: a run that FAILED after npm published — PUBLISHED once the versions list shows it", () => {
    // A run can fail AFTER `npm publish` succeeds: postflight runs out of its
    // budget with the versions list still lagging and npm printed no lag
    // warning (#472 passes the case where it did). The run's failure then
    // reads NEVER_PUBLISHED, but only until the list catches up, because
    // existence is read from the versions list BEFORE the run is consulted.
    // Asking the run first makes this row read NEVER_PUBLISHED for a version
    // a consumer can install (PR #3239 review).
    const failed = run("2026-11-29T23:18:11Z", "completed", "failure");
    expect(
      publishState({
        treeVersion: "0.8.2",
        packument: { ...REGISTRY, latest: "0.8.2", versions: [...REGISTRY.versions, "0.8.2"] },
        releaseRun: failed,
        now: at("2026-11-29T23:40:00Z"),
      }),
    ).toBe("PUBLISHED");
  });

  test("#1266: the same run, still in progress at 23:30 — PUBLISH_PENDING", () => {
    // The row above differs from this one in the run's status only, at an
    // earlier instant inside the same window. Without it, a classifier that
    // refused every run would satisfy the row above.
    expect(
      publishState({
        treeVersion: "0.8.50",
        packument: REGISTRY,
        releaseRun: run("2026-11-29T23:18:11Z"),
        now: at("2026-11-29T23:30:00Z"),
      }),
    ).toBe("PUBLISH_PENDING");
  });

  test("#1266: every completed conclusion but success is a release that did not land", () => {
    // The set is open on purpose: GitHub adds conclusions, and one this code
    // has never heard of must not buy the window. Only `success` may.
    for (const conclusion of ["cancelled", "timed_out", "startup_failure", "skipped", "action_required", "neutral", "stale", null]) {
      expect(
        publishState({
          treeVersion: "0.8.2",
          packument: REGISTRY,
          releaseRun: run("2026-10-23T10:00:00Z", "completed", conclusion),
          now: at("2026-10-23T10:01:00Z"),
        }),
        `a run that completed as ${conclusion} still read as a release in flight`,
      ).toBe("NEVER_PUBLISHED");
    }
  });

  test("#1266: a run that SUCCEEDED while the registry read lacks it — PUBLISH_PENDING, bounded", () => {
    // `release.yml`'s postflight confirmed the version on the versions list,
    // so a read that cannot see it yet is a stale edge, not a defect. The
    // window still bounds it: a success nobody can see after ninety minutes
    // is not a propagation delay.
    const succeeded = run("2026-10-23T10:00:00Z", "completed", "success");
    const base = { treeVersion: "0.8.2", packument: REGISTRY, releaseRun: succeeded } as const;
    expect(publishState({ ...base, now: at("2026-10-23T10:20:00Z") })).toBe("PUBLISH_PENDING");
    const past = Date.parse("2026-10-23T10:00:00Z") + PUBLISH_WINDOW_MS + 1;
    expect(publishState({ ...base, now: new Date(past) })).toBe("NEVER_PUBLISHED");
  });

  test("a run older than the window — NEVER_PUBLISHED, not pending forever", () => {
    // A triggered release that never finished. Without this the tolerance is
    // an off switch: a run stuck in a queue claims a version nobody can
    // install for the rest of the repository's life while every check
    // reports it as "publishing now".
    expect(
      publishState({
        treeVersion: "0.8.2",
        packument: REGISTRY,
        releaseRun: run("2026-10-23T10:00:00Z", "queued"),
        now: at(new Date(Date.parse("2026-10-23T10:00:00Z") + PUBLISH_WINDOW_MS + 1000).toISOString()),
      }),
    ).toBe("NEVER_PUBLISHED");
  });

  test("the window boundary is inclusive, and it is the only thing separating the two", () => {
    const base = {
      treeVersion: "0.8.2",
      packument: REGISTRY,
      releaseRun: run("2026-10-23T10:00:00Z"),
    } as const;
    const edge = Date.parse("2026-10-23T10:00:00Z") + PUBLISH_WINDOW_MS;
    expect(publishState({ ...base, now: new Date(edge) })).toBe("PUBLISH_PENDING");
    expect(publishState({ ...base, now: new Date(edge + 1) })).toBe("NEVER_PUBLISHED");
  });

  test("a run that starts in the future is not a window that has not opened — NEVER_PUBLISHED", () => {
    // Clock skew between this runner and GitHub must not buy an unbounded
    // tolerance. A negative elapsed time is a reading nobody can act on.
    expect(
      publishState({
        treeVersion: "0.8.2",
        packument: REGISTRY,
        releaseRun: run("2026-10-23T12:00:00Z"),
        now: at("2026-10-23T10:00:00Z"),
      }),
    ).toBe("NEVER_PUBLISHED");
  });

  test("a run start time that does not parse — NEVER_PUBLISHED", () => {
    expect(
      publishState({
        treeVersion: "0.8.2",
        packument: REGISTRY,
        releaseRun: run("not a time"),
        now: at("2026-10-23T10:00:00Z"),
      }),
    ).toBe("NEVER_PUBLISHED");
  });

  test("an unreadable registry is UNMEASURED, never a pass", () => {
    expect(
      publishState({
        treeVersion: "0.8.1",
        packument: null,
        releaseRun: RUNNING,
        now: at("2026-10-22T20:00:00Z"),
      }),
    ).toBe("UNMEASURED");
  });

  test("a packument with no latest is UNMEASURED even when the version is listed", () => {
    // `versions` answers "does it exist"; `latest` answers "is it what a
    // consumer gets". A missing second reading is not a third state, and
    // defaulting it to the first would make PUBLISHED and TAG_LAG the same
    // row — two deciders that agree.
    expect(
      publishState({
        treeVersion: "0.8.1",
        packument: { ...REGISTRY, latest: null },
        releaseRun: RUNNING,
        now: at("2026-10-22T20:00:00Z"),
      }),
    ).toBe("UNMEASURED");
  });
});

/**
 * ADR-036 row 1 (#3590): a release candidate `X-rc.N` sits on npm's `next`
 * tag while `latest` stays a final. The classifier must not call it a
 * propagation delay, and the bound on the standing line must not read it as a
 * stranger. This repository's own criterion for the whole plan is not
 * completed by this file; the other four rows are still to land.
 */
describe("#3590 a release candidate on next", () => {
  const SOAK: Packument = {
    latest: "0.8.1",
    next: "0.9.0-rc.1",
    versions: ["0.8.0", "0.8.1", "0.9.0-rc.1"],
    time: {
      created: "2026-09-19T18:59:54.974Z",
      modified: "2026-10-23T00:00:00.000Z",
      "0.8.0": "2026-10-22T15:15:23.092Z",
      "0.8.1": "2026-10-22T19:04:37.788Z",
      "0.9.0-rc.1": "2026-10-23T00:00:00.000Z",
    },
  };
  const reading = (treeVersion: string, packument: Packument) =>
    publishState({ treeVersion, packument, releaseRun: null, now: at("2026-10-23T01:00:00Z") });

  test("a candidate the registry serves, with latest on a final, is CANDIDATE and not TAG_LAG", () => {
    expect(reading("0.9.0-rc.1", SOAK)).toBe("CANDIDATE");
  });

  test("a candidate the registry does not serve is still NEVER_PUBLISHED", () => {
    expect(reading("0.9.0-rc.2", SOAK)).toBe("NEVER_PUBLISHED");
  });

  test("a final the registry serves behind latest is still TAG_LAG", () => {
    expect(reading("0.8.0", SOAK)).toBe("TAG_LAG");
  });

  test("candidateOnNext names the tag only while it sorts above latest", () => {
    expect(candidateOnNext(SOAK)).toBe("0.9.0-rc.1");
  });

  test("a next left behind by a later final is not a candidate", () => {
    const after: Packument = {
      ...SOAK,
      latest: "0.9.0",
      versions: [...SOAK.versions, "0.9.0"],
      time: { ...SOAK.time, "0.9.0": "2026-10-24T00:00:00.000Z" },
    };
    expect(candidateOnNext(after)).toBeNull();
  });

  test("a hotfix final published after the candidate leaves it a candidate", () => {
    const hot: Packument = {
      ...SOAK,
      latest: "0.8.2",
      versions: [...SOAK.versions, "0.8.2"],
      time: { ...SOAK.time, "0.8.2": "2026-10-24T00:00:00.000Z" },
    };
    expect(candidateOnNext(hot)).toBe("0.9.0-rc.1");
  });

  test("a final whose build metadata holds a hyphen is not a prerelease", () => {
    expect(reading("1.0.0+build-5", { ...SOAK, versions: [...SOAK.versions, "1.0.0+build-5"] })).toBe("TAG_LAG");
    expect(candidateOnNext({ ...SOAK, next: "1.0.0+build-5", versions: [...SOAK.versions, "1.0.0+build-5"] })).toBeNull();
  });

  test("a next that names a final, or a version the registry never served, is not a candidate", () => {
    expect(candidateOnNext({ ...SOAK, next: "0.8.1" })).toBeNull();
    expect(candidateOnNext({ ...SOAK, next: "0.9.0-rc.7" })).toBeNull();
    expect(candidateOnNext({ ...SOAK, next: null })).toBeNull();
    expect(candidateOnNext({ ...SOAK, next: undefined })).toBeNull();
  });

  test("previousFinalPublished skips the candidates that sit between two finals", () => {
    const after: Packument = {
      ...SOAK,
      latest: "0.9.0",
      versions: [...SOAK.versions, "0.9.0"],
      time: { ...SOAK.time, "0.9.0": "2026-10-24T00:00:00.000Z" },
    };
    expect(previousPublished(after)).toBe("0.9.0-rc.1");
    expect(previousFinalPublished(after)).toBe("0.8.1");
  });

  test("readPackument reads the next dist-tag", async () => {
    const body = { "dist-tags": { latest: "0.8.1", next: "0.9.0-rc.1" }, versions: { "0.8.1": {}, "0.9.0-rc.1": {} }, time: {} };
    const f = (async () => ({ ok: true, status: 200, json: async () => body })) as unknown as typeof fetch;
    expect((await readPackument("rungate", f)).next).toBe("0.9.0-rc.1");
    const none = { ...body, "dist-tags": { latest: "0.8.1" } };
    const g = (async () => ({ ok: true, status: 200, json: async () => none })) as unknown as typeof fetch;
    expect((await readPackument("rungate", g)).next).toBeNull();
  });
});

describe("#1237 the release immediately before the current one", () => {
  test("ordered by publish TIME, not by version string", () => {
    expect(previousPublished(REGISTRY)).toBe("0.8.0");
  });

  test("a patch released after a later minor is still the previous one", () => {
    // Version order and publish order genuinely disagree: 0.7.1 can be cut
    // from a maintenance branch after 0.8.0 ships. The question this answers
    // is "what did a consumer get before now", which is a time question.
    const p: Packument = {
      latest: "0.7.1",
      versions: ["0.7.0", "0.8.0", "0.7.1"],
      time: {
        created: "2026-09-19T18:59:54.974Z",
        modified: "2026-10-23T00:00:00.000Z",
        "0.7.0": "2026-10-22T01:30:57.128Z",
        "0.8.0": "2026-10-22T15:15:23.092Z",
        "0.7.1": "2026-10-23T00:00:00.000Z",
      },
    };
    expect(previousPublished(p)).toBe("0.8.0");
  });

  test("`created` and `modified` are not versions", () => {
    // They sit in the same map and sort alongside real entries. A reader that
    // takes the second-newest key returns `created` on a single-release
    // package, and every downstream comparison then holds vacuously.
    const only: Packument = {
      latest: "0.2.0",
      versions: ["0.2.0"],
      time: {
        created: "2026-09-19T18:59:54.974Z",
        modified: "2026-09-19T18:59:55.200Z",
        "0.2.0": "2026-09-19T18:59:55.156Z",
      },
    };
    expect(previousPublished(only)).toBeNull();
  });

  test("a version published after `latest` under another dist-tag is not the previous one", () => {
    // #3108 review: 0.8.2 lands later under a non-latest tag, so `latest`
    // stays 0.8.1. The release a consumer had before 0.8.1 is 0.8.0; the
    // second-newest by time is 0.8.1 itself, which would leave the standing
    // line only one version to name and redden a correct 0.8.0.
    const p: Packument = {
      latest: "0.8.1",
      versions: ["0.8.0", "0.8.1", "0.8.2"],
      time: {
        created: "2026-09-19T18:59:54.974Z",
        modified: "2026-10-24T00:00:00.000Z",
        "0.8.0": "2026-10-22T15:15:23.092Z",
        "0.8.1": "2026-10-22T19:04:37.788Z",
        "0.8.2": "2026-10-24T00:00:00.000Z",
      },
    };
    expect(previousPublished(p)).toBe("0.8.0");
  });

  test("when `latest` has no publish time, the previous release is unknown, not guessed", () => {
    // #3108 review, round 2. 0.8.1 has no time, so it is not in the dated
    // list at all; anchoring at the newest entry instead returned 0.8.2, a
    // release published AFTER `latest` under another dist-tag, which would
    // let the standing line name a version no default install gets.
    const p: Packument = {
      latest: "0.8.1",
      versions: ["0.8.0", "0.8.1", "0.8.2", "0.8.3"],
      time: {
        created: "2026-09-19T18:59:54.974Z",
        modified: "2026-10-25T00:00:00.000Z",
        "0.8.0": "2026-10-22T15:15:23.092Z",
        "0.8.2": "2026-10-24T00:00:00.000Z",
        "0.8.3": "2026-10-25T00:00:00.000Z",
      },
    };
    expect(previousPublished(p)).toBeNull();
  });

  test("a version with no time entry is not ordered ahead of one that has", () => {
    const p: Packument = {
      latest: "0.8.1",
      versions: ["0.7.0", "0.9.9", "0.8.0", "0.8.1"],
      time: { ...REGISTRY.time },
    };
    expect(previousPublished(p)).toBe("0.8.0");
  });
});

describe("#3108 the version check refuses a crafted string in linear time", () => {
  test("a run of hyphens ending in a non-version character is refused at once", async () => {
    // #3108 review, round 2: `[-+]` and the class both held `-`, so a run of
    // hyphens could be split many ways before the match failed. Measured on
    // bun 1.3.14 with 60 hyphens: about 480 ms per call, then a refusal.
    const crafted = `0.0.0-${"-".repeat(60)}!`;
    let asked = 0;
    const counting = (async () => {
      asked++;
      return { ok: true, status: 200, json: async () => ({ workflow_runs: [] }) };
    }) as unknown as typeof fetch;
    const started = performance.now();
    expect(await readReleaseRun("hornjason/rungate", crafted, { fetchImpl: counting })).toBeNull();
    expect(performance.now() - started).toBeLessThan(100);
    // Refused before the request, so the null above is the guard's and not an
    // empty reply's.
    expect(asked, "a string that is not a version still reached the Actions API").toBe(0);
  });
});

describe("#1237 the registry read is real and refuses rather than falling back", () => {
  test("an unreachable registry throws", async () => {
    const dead = (async () => ({ ok: false, status: 503 })) as unknown as typeof fetch;
    await expect(readPackument("rungate", dead)).rejects.toThrow("503");
  });

  test("a reply with no versions map throws", async () => {
    const empty = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ "dist-tags": { latest: "1.0.0" } }),
    })) as unknown as typeof fetch;
    await expect(readPackument("rungate", empty)).rejects.toThrow("no versions");
  });

  // ADR-048, SC-2851 (#3991): the one case here that reads the registry runs in
  // release.yml, not in a pull request's, a push's or a merge group's `test`.
  test.skipIf(!registryCasesRun(process.env).run)("it resolves the package this repo publishes", async () => {
    // The positive control on the network call. Every case above would pass
    // against a stubbed constant; agreement with what `bun add -d rungate`
    // would fetch is the one thing that cannot be stubbed.
    const p = await readPackument("rungate");
    expect(p.latest, "the registry returned nothing usable for rungate").toMatch(
      /^\d+\.\d+\.\d+$/,
    );
    expect(p.versions).toContain(p.latest!);
    expect(p.time[p.latest!]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

/**
 * #1226: no workflow reads this classification, so the adjudicator pin has
 * no publish-pending tolerance. The release order keeps the window off `main`.
 *
 * `lib/distribution-standing.ts` once said `RegistryReading.state` was "the
 * same classification `.github/workflows/ai-review.yml`'s pin reads". It was
 * not: no workflow names this module, and no command a workflow pins imports
 * it. The comment is corrected, and these cases make the corrected claim an
 * assertion, so wiring the classification into a pinned command turns this
 * red and sends whoever did it to the two comments that describe it.
 *
 * Held fixed: only `bunx rungate@<v> <command>` pins and text that names the
 * module are read. A workflow that runs `bun test`, or a script by path, is
 * not walked; `ci.yml` and `release.yml` run `test/distribution-standing.test.ts`
 * that way, and that is the one reader the comments name.
 */
describe("#1226 the adjudicator pin does not read the publish window", () => {
  const ROOT = join(import.meta.dir, "..");
  const WORKFLOWS = join(ROOT, ".github", "workflows");
  const TARGET = join(ROOT, "lib", "publish-window.ts");

  /** Text a workflow would have to contain to call this module directly. */
  const NAMES_THE_MODULE = /publish-window|publishState|PUBLISH_PENDING|readReleaseRun/;

  /** `bunx rungate@<version> <command>`: the command each pin runs. */
  function pinnedCommands(yaml: string): string[] {
    const out = new Set<string>();
    for (const m of yaml.matchAll(/bunx rungate@\d[^\s'"]*\s+([a-z][a-z0-9-]*)/g)) out.add(m[1]!);
    return [...out].sort();
  }

  function workflowFiles(dir: string): string[] {
    return readdirSync(dir).filter(f => /\.ya?ml$/.test(f)).sort();
  }

  function workflowsNamingTheModule(dir: string): string[] {
    return workflowFiles(dir).filter(f => NAMES_THE_MODULE.test(readFileSync(join(dir, f), "utf-8")));
  }

  /** The relative-import chain from `entry` to `target`, or `null` when there is none. */
  function importChain(entry: string, target: string): string[] | null {
    const resolveSpec = (from: string, spec: string): string | null => {
      const base = resolve(dirname(from), spec);
      // `./x.js` names the `.ts` source under TypeScript's resolution, and lib/ writes it.
      const ts = base.endsWith(".js") ? [`${base.slice(0, -3)}.ts`] : [];
      for (const c of [base, ...ts, `${base}.ts`, join(base, "index.ts")]) {
        if (existsSync(c) && statSync(c).isFile()) return c;
      }
      return null;
    };
    const seen = new Set<string>([entry]);
    const queue: string[][] = [[entry]];
    while (queue.length > 0) {
      const chain = queue.shift()!;
      const at = chain[chain.length - 1]!;
      if (at === target) return chain;
      for (const spec of relativeImports(readFileSync(at, "utf-8"))) {
        const next = resolveSpec(at, spec);
        if (next === null || seen.has(next)) continue;
        seen.add(next);
        queue.push([...chain, next]);
      }
    }
    return null;
  }

  test("no workflow file names the module, and the scan read every workflow", () => {
    const files = workflowFiles(WORKFLOWS);
    expect(files, "the scan found almost no workflows, so it read nothing").toContain("ai-review.yml");
    expect(files.length).toBeGreaterThan(10);
    expect(workflowsNamingTheModule(WORKFLOWS)).toEqual([]);
  });

  test("no command a workflow pins reaches lib/publish-window.ts through its imports", () => {
    const commands = new Set<string>();
    for (const f of workflowFiles(WORKFLOWS)) {
      for (const c of pinnedCommands(readFileSync(join(WORKFLOWS, f), "utf-8"))) commands.add(c);
    }
    // The adjudicator is the pin #1226 is about; it must be in the population.
    expect([...commands]).toContain("ai-review-findings");
    const unregistered = [...commands].filter(c => CLI_COMMANDS[c] === undefined);
    expect(unregistered, "a pinned command the registry does not know cannot be walked").toEqual([]);
    const reached = [...commands]
      .map(c => ({ c, chain: importChain(join(ROOT, CLI_COMMANDS[c]!.script), TARGET) }))
      .filter(r => r.chain !== null)
      .map(r => `${r.c}: ${r.chain!.map(p => relative(ROOT, p)).join(" -> ")}`);
    expect(reached).toEqual([]);
  });

  test("planted control: a `.js` specifier is followed to its `.ts` source", () => {
    // #3108 review: lib/ already writes `./x.js` for a `.ts` file, and a
    // resolver that tried only `x`, `x.ts` and `x/index.ts` dropped the edge.
    const dir = mkdtempSync(join(tmpdir(), "publish-window-jsspec-"));
    try {
      const target = join(dir, "publish-window.ts");
      writeFileSync(join(dir, "entry.ts"), 'import { mid } from "./mid.js";\nexport const e = mid;\n');
      writeFileSync(join(dir, "mid.ts"), 'import type { PublishState } from "./publish-window.js";\nexport const mid = 1;\n');
      writeFileSync(target, "export type PublishState = string;\n");
      expect(importChain(join(dir, "entry.ts"), target)?.map(p => p.slice(dir.length + 1))).toEqual([
        "entry.ts",
        "mid.ts",
        "publish-window.ts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Every file outside `test/` that calls `publishState(`, other than its
   * definition. The whole tree is walked, not a list of directories: round 2
   * of the #3108 review showed a caller under `evals/` or at the root passing
   * a six-directory scan. Markdown is skipped, because prose quoting a call
   * is not a call.
   */
  function publishStateCallers(root: string): string[] {
    const out: string[] = [];
    const walk = (rel: string): void => {
      for (const name of readdirSync(join(root, rel))) {
        const child = rel === "" ? name : join(rel, name);
        if (name === "node_modules" || child === ".git" || child === "test") continue;
        if (statSync(join(root, child)).isDirectory()) walk(child);
        else if (!name.endsWith(".md")) {
          const text = readFileSync(join(root, child), "utf-8").replace(/export function publishState\(/g, "");
          if (/\bpublishState\(/.test(text)) out.push(child);
        }
      }
    };
    walk("");
    return out.sort();
  }

  test("publishState has no caller outside test/, which is what the two comments say", () => {
    // The `RegistryReading` comment and this module's header say the
    // classification is computed only under `bun test`, by
    // test/distribution-standing.test.ts, and handed to distributionViolations.
    expect(publishStateCallers(ROOT)).toEqual([]);
    // Coverage: the scan must have walked the module that defines it.
    expect(existsSync(join(ROOT, "lib", "publish-window.ts"))).toBe(true);
  });

  test("planted control: the caller scan finds a production caller and skips the definition", () => {
    const dir = mkdtempSync(join(tmpdir(), "publish-window-callers-"));
    try {
      mkdirSync(join(dir, "lib"), { recursive: true });
      mkdirSync(join(dir, "test"), { recursive: true });
      writeFileSync(join(dir, "lib", "publish-window.ts"), "export function publishState(r) { return r; }\n");
      writeFileSync(join(dir, "lib", "gate.ts"), "const s = publishState(reading);\n");
      writeFileSync(join(dir, "test", "x.test.ts"), "publishState(reading);\n");
      writeFileSync(join(dir, "test", "helper.ts"), "publishState(reading);\n");
      mkdirSync(join(dir, "evals", "control"), { recursive: true });
      writeFileSync(join(dir, "evals", "control", "run.ts"), "publishState({ treeVersion });\n");
      writeFileSync(join(dir, "tool.ts"), "publishState(r);\n");
      mkdirSync(join(dir, ".claude", "hooks"), { recursive: true });
      writeFileSync(join(dir, ".claude", "hooks", "h.ts"), "publishState(r);\n");
      mkdirSync(join(dir, "docs"), { recursive: true });
      writeFileSync(join(dir, "docs", "note.md"), "Call `publishState(r)` to classify.\n");
      mkdirSync(join(dir, "lib", "node_modules", "dep"), { recursive: true });
      writeFileSync(join(dir, "lib", "node_modules", "dep", "i.js"), "publishState(r);\n");
      expect(publishStateCallers(dir)).toEqual([
        join(".claude", "hooks", "h.ts"),
        join("evals", "control", "run.ts"),
        join("lib", "gate.ts"),
        "tool.ts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("planted control: both scans find a reader when there is one", () => {
    const dir = mkdtempSync(join(tmpdir(), "publish-window-reader-"));
    try {
      writeFileSync(join(dir, "clean.yml"), "run: bunx rungate@1.2.3 board-id\n");
      writeFileSync(join(dir, "reader.yml"), "run: bun -e 'import { publishState } from \"./x\"'\n");
      expect(workflowsNamingTheModule(dir)).toEqual(["reader.yml"]);
      expect(pinnedCommands("a: bunx rungate@1.2.3 board-id\nb: bunx rungate@1.2.3 ai-review-findings \"$P\"\n")).toEqual([
        "ai-review-findings",
        "board-id",
      ]);

      const target = join(dir, "publish-window.ts");
      writeFileSync(join(dir, "entry.ts"), 'import { mid } from "./mid";\nexport const e = mid;\n');
      writeFileSync(join(dir, "mid.ts"), 'import type { PublishState } from "./publish-window";\nexport const mid = 1;\n');
      writeFileSync(target, "export type PublishState = string;\n");
      writeFileSync(join(dir, "alone.ts"), "export const alone = 1;\n");
      expect(importChain(join(dir, "entry.ts"), target)?.map(p => p.slice(dir.length + 1))).toEqual([
        "entry.ts",
        "mid.ts",
        "publish-window.ts",
      ]);
      expect(importChain(join(dir, "alone.ts"), target)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
