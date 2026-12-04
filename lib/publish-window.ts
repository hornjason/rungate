/**
 * Where a tree is, relative to the registry, while a release is happening
 * (#1237, #1226).
 *
 * ## One reading, two checks, two tolerances
 *
 * Two checks in this repository ask the same question — *does the registry
 * serve the version this tree declares?* — and answered it with different
 * tolerances, so a single release produced two opposite failures:
 *
 * - `distributionViolations` compares `SUCCESS.md`'s standing line to
 *   `package.json` and to the registry independently, which tolerates the
 *   pre-publish window (#1049) and reddens `main` for the post-publish one.
 *   Until this module, clearing that red meant a human editing a markdown
 *   file — and `SUCCESS.md` is DA-owned (#296), so the only agents who hit
 *   the failure were the only ones forbidden to fix it. Twice on 2026-10-22:
 *   `b7281397` and `803e1e66`, each a one-line hand edit over a red `main`.
 * - the adjudicator pin in `.github/workflows/ai-review.yml` has no tolerance
 *   at all. When #1221 merged a version bump before its publish, that window
 *   turned a required check into a repo-wide merge block (#1226).
 *
 * This module classifies the reading, and only under `bun test`:
 * `test/distribution-standing.test.ts` calls `publishState` and hands the
 * state to `distributionViolations`. No production code calls it. The pin
 * does not read it and still has no tolerance: `test/publish-window.test.ts`
 * asserts that no workflow names this module, no command a workflow pins
 * imports it, and nothing outside `test/` calls `publishState`. What keeps
 * the merge block from recurring is the release order in
 * `docs/guides/RELEASING.md`: tag a
 * release-branch commit, publish, and only then merge, so `main` never
 * carries a pin to a version npm does not serve. Measured for #1226 on
 * 2026-11-30: all 36 versions from 0.8.8 to 0.8.49 were on npm before they
 * reached `main`, the closest by 30 seconds (0.8.14). That order is
 * procedure; no code enforces it.
 *
 * ## A tolerance is not an off switch
 *
 * The state that must stay red is **bumped and never published**: `main`
 * declaring a version no consumer can obtain, with nothing in flight that
 * will change that. It is observationally identical, at the instant you look,
 * to a release that is publishing right now, so the separator has to be an
 * event with a time on it — and one produced by somebody other than the
 * party being gated (#1266).
 *
 * The release RUN is that event, as GitHub's Actions API records it.
 * `release.yml` triggers on `push: tags: v*`, so a tree carrying a version
 * with no release run was never released; a run that finished without
 * succeeding is a release that did not land, the moment it ends; and a run
 * older than the window is a release that was triggered and did not land.
 * All three are NEVER_PUBLISHED. Only "a run that is going, or succeeded, and
 * started recently" is tolerated.
 *
 * ## The CDN edge is a third state, and it is decided without a clock
 *
 * `dist-tags.latest` is a pointer that propagates on its own schedule, and
 * reading it to answer *did the publish take effect* reported three
 * consecutive successful releases as failures (#445, #472) — 0.4.1 missed a
 * 120-second budget by 48 seconds. So a version's EXISTENCE is read from the
 * versions list, which is the same reading `release.yml`'s postflight trusts,
 * and `latest` is consulted only to tell PUBLISHED from TAG_LAG. A
 * propagation delay therefore cannot age into NEVER_PUBLISHED however long it
 * lasts: no clock is involved in that branch.
 */

/**
 * The registry's account of a package, as the two readings that answer
 * different questions.
 *
 * `versions` answers *does this exist*. `latest` answers *is it what a
 * consumer gets*. Keeping them apart is the whole of #445; collapsing them
 * would make PUBLISHED and TAG_LAG the same row, which is the fourth shape in
 * `.claude/rules/checks-must-be-able-to-fail.md` — two deciders that agree.
 */
export interface Packument {
  /** The `latest` dist-tag. `null` when the registry did not report one. */
  latest: string | null;
  /**
   * The `next` dist-tag, where a release candidate sits during its soak
   * (ADR-036). `null` or absent when the registry reports none.
   */
  next?: string | null;
  /** Every version the registry serves. */
  versions: string[];
  /** Publish time per version, plus `created` and `modified`, which are not versions. */
  time: Record<string, string>;
}

/**
 * How long after its release tag a version may be absent from the registry
 * before that stops being a release and starts being a defect.
 *
 * Derived, not chosen: the 0.8.1 release pushed `v0.8.1` at 18:48:45Z and the
 * registry served it at 19:04:37Z — **sixteen minutes**, nearly all of it the
 * full suite `release.yml` runs against the tag before publishing. Ninety
 * minutes is five times that, which leaves room for a slow runner and a
 * queued job without leaving room for a release that failed in the morning to
 * still read as "publishing now" in the afternoon.
 *
 * Raising it trades detection latency for tolerance of a slower pipeline.
 * Lowering it below the longest real release makes every release red again,
 * which is the defect this module exists to remove.
 */
export const PUBLISH_WINDOW_MS = 90 * 60 * 1000;

/**
 * `PUBLISHED` — the registry serves this version and points `latest` at it.
 * `TAG_LAG` — the registry HAS it; `latest` has not caught up. Not a defect.
 * `CANDIDATE` — the registry serves this release candidate (`X-rc.N`) and `latest` is
 *   a different version. A prerelease never reaches `latest` (ADR-036), so this is
 *   its steady state during a soak, and not a propagation delay.
 * `PUBLISH_PENDING` — absent, and its release run is going or succeeded, inside the window.
 * `NEVER_PUBLISHED` — absent, with no release in flight. A defect.
 * `UNMEASURED` — the registry was not read. Never a pass.
 */
export type PublishState =
  | "PUBLISHED"
  | "TAG_LAG"
  | "CANDIDATE"
  | "PUBLISH_PENDING"
  | "NEVER_PUBLISHED"
  | "UNMEASURED";

/**
 * The `release.yml` run GitHub recorded for a release tag (#1266).
 *
 * Every field is GitHub's, not the tree's: the tree can push a tag, but it
 * cannot set when the run started or how it ended.
 */
export interface ReleaseRun {
  /** `run_started_at` — when the latest attempt started, so a re-run reopens the window. */
  startedAt: string;
  /** `queued`, `in_progress`, `completed`, … Anything but `completed` is in flight. */
  status: string;
  /** `success`, `failure`, `cancelled`, …; `null` until the run completes. */
  conclusion: string | null;
}

export interface PublishWindowReading {
  /** `package.json` `version`. */
  treeVersion: string;
  /** `null` when the registry could not be read. */
  packument: Packument | null;
  /** The release run for `v<treeVersion>`; `null` when GitHub recorded none. */
  releaseRun: ReleaseRun | null;
  now: Date;
}

/**
 * The single classifier. One exported binding, so there is one thing to
 * mutate and no second predicate over the same fields to hold a case up.
 */
export function publishState(r: PublishWindowReading): PublishState {
  const p = r.packument;
  if (p === null || p.latest === null) return "UNMEASURED";
  if (p.versions.includes(r.treeVersion)) {
    if (p.latest === r.treeVersion) return "PUBLISHED";
    return isPrerelease(r.treeVersion) ? "CANDIDATE" : "TAG_LAG";
  }
  const run = r.releaseRun;
  if (run === null) return "NEVER_PUBLISHED";
  // A run that ended any way but `success` is a release that did not land,
  // and it says so the moment it ends — the one thing the pushed tag could
  // not say (#1266). Open on purpose: a conclusion GitHub adds later lands
  // here, not in the tolerance.
  if (run.status === "completed" && run.conclusion !== "success") return "NEVER_PUBLISHED";
  const started = Date.parse(run.startedAt);
  if (Number.isNaN(started)) return "NEVER_PUBLISHED";
  const elapsed = r.now.getTime() - started;
  // A negative elapsed time is clock skew, not a window that has not opened
  // yet. Treating it as pending would hand an unbounded tolerance to any
  // runner whose clock is behind GitHub's.
  if (elapsed < 0 || elapsed > PUBLISH_WINDOW_MS) return "NEVER_PUBLISHED";
  return "PUBLISH_PENDING";
}

/** `true` for the two states in which a consumer can obtain the tree's version. */
export function registryHasTreeVersion(s: PublishState): boolean {
  return s === "PUBLISHED" || s === "TAG_LAG" || s === "CANDIDATE";
}

/** `X-rc.N` and every other prerelease: the one place that says what is not a final. */
function isPrerelease(version: string): boolean {
  return version.split("+")[0]!.includes("-");
}

/**
 * The release candidate `next` names, while it is a candidate for a release
 * `latest` has not reached (ADR-036).
 *
 * `null` unless `next` is a prerelease the registry serves and sorts above
 * `latest`. After the final ships, `next` still names the old candidate
 * (decision 2), which sorts below it, and a line naming it would be two
 * releases stale by any other reading; the comparison keeps the bound one
 * cycle deep.
 */
export function candidateOnNext(p: Packument): string | null {
  const n = p.next;
  if (typeof n !== "string" || !isPrerelease(n) || !p.versions.includes(n)) return null;
  if (p.latest === null) return null;
  // By semver, not publish time: a hotfix final cut mid-soak is newer in time
  // and older in version, and must not hide the candidate it did not replace.
  return Bun.semver.order(n, p.latest) === 1 ? n : null;
}

/**
 * The release a consumer had immediately before the current `latest`.
 *
 * Ordered by PUBLISH TIME and not by version string, because the question is
 * "what did a consumer get before now" and those genuinely disagree: a patch
 * cut from a maintenance branch after a later minor shipped is newer in time
 * and older in semver.
 *
 * `created` and `modified` sit in the same map and sort alongside real
 * entries, so the keys are filtered against `versions` rather than taken from
 * `time` directly. A reader that skipped that returns `created` on a
 * single-release package and every comparison downstream holds vacuously.
 *
 * The count starts at `latest`, not at the newest entry. A version published
 * after `latest` under another dist-tag is not one a consumer had before it,
 * and taking the second-newest by time returned `latest` itself in that case
 * (#3108 review). When `latest` has no usable publish time, nothing says what
 * came before it, so the answer is `null`, not a guess: anchoring at the
 * newest entry instead could name a release published after `latest`, and
 * the standing line would then be allowed to name it.
 */
export function previousPublished(p: Packument): string | null {
  const dated = p.versions
    .filter(v => typeof p.time[v] === "string")
    .map(v => ({ v, t: Date.parse(p.time[v]!) }))
    .filter(x => !Number.isNaN(x.t))
    .sort((a, b) => b.t - a.t);
  const at = dated.findIndex(x => x.v === p.latest);
  if (at === -1) return null;
  return dated[at + 1]?.v ?? null;
}

/**
 * `previousPublished`, skipping prereleases: the final a consumer had before
 * `latest`. Once a final ships, the release before it by publish time is its
 * own candidate, and the final the standing line named a cycle ago is the one
 * behind that. The line may still name it until the final's pull request
 * merges (ADR-036).
 */
export function previousFinalPublished(p: Packument): string | null {
  const dated = p.versions
    .filter(v => typeof p.time[v] === "string" && !isPrerelease(v))
    .map(v => ({ v, t: Date.parse(p.time[v]!) }))
    .filter(x => !Number.isNaN(x.t))
    .sort((a, b) => b.t - a.t);
  const at = dated.findIndex(x => x.v === p.latest);
  if (at === -1) return null;
  return dated[at + 1]?.v ?? null;
}

/**
 * What the registry says, from its own JSON endpoint.
 *
 * Deliberately not `npm view`: no npm CLI on the path and no lockfile, so the
 * reading is the same on a laptop and on CI. A failure THROWS rather than
 * returning a fallback — an unreachable registry is an unmeasured check, and
 * a check reporting "no problems found" when it could not look is the
 * fail-open shape `.claude/rules/checks-must-be-able-to-fail.md` opens with.
 */
export async function readPackument(
  pkg: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Packument> {
  const res = await fetchImpl(`https://registry.npmjs.org/${pkg}`);
  if (!res.ok) throw new Error(`registry returned ${res.status} for ${pkg}`);
  const body = (await res.json()) as {
    "dist-tags"?: { latest?: unknown; next?: unknown };
    versions?: unknown;
    time?: unknown;
  };
  const versions = body.versions;
  if (typeof versions !== "object" || versions === null) {
    throw new Error(`registry returned no versions for ${pkg}`);
  }
  const latest = body["dist-tags"]?.latest;
  const next = body["dist-tags"]?.next;
  const time = (typeof body.time === "object" && body.time !== null ? body.time : {}) as Record<
    string,
    string
  >;
  return {
    latest: typeof latest === "string" ? latest : null,
    next: typeof next === "string" ? next : null,
    versions: Object.keys(versions),
    time,
  };
}

/**
 * A version, and nothing that is also an option, a ref name or a query.
 *
 * Checked before the Actions API is asked, and `null` on a miss. A string
 * that is not a version can never be a release tag, so refusing it costs
 * nothing and keeps `--all`, `HEAD`, `""` and anything else that is not a
 * name out of the request. (Written for the git reading #1266 replaced; the
 * property it guards carried over.)
 *
 * Written so that no input can be split more than one way. The earlier form,
 * `(?:[-+][0-9A-Za-z.-]+)*`, put `-` in both the delimiter and the class, so
 * a run of hyphens followed by a non-version character backtracked through
 * every grouping before refusing: about 480 ms per call on bun 1.3.14 at 60
 * hyphens (#3108 review). This form accepts exactly the same strings. A group
 * opened by `-` always merged into the one before it, so only `+` can open a
 * second group. The two forms agreed on 200,000 random tails.
 */
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+(?:\+[0-9A-Za-z.-]+)*)?$/;

/**
 * The workflow file whose push runs are a release. `release.yml` triggers on
 * `push: tags: v*` and nothing else on push, which is what lets a push run on
 * `v<version>` stand for "that tag was pushed"; `test/release-run-evidence.test.ts`
 * asserts both that the file exists and that it has no `push: branches:`.
 */
export const RELEASE_WORKFLOW = "release.yml";

/**
 * `owner/name`, and nothing that is also a path segment, a query or a host.
 * GitHub owners are letters, digits and hyphens; a repository name may also
 * carry `_` and `.` (`.github` is one), but never be `.` or `..`.
 */
const REPO = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;

/**
 * The `release.yml` run GitHub recorded for `v<version>`, or `null` when it
 * recorded none (#1266).
 *
 * ## Why the run, and not the tag
 *
 * This reading is the entire separator between *the registry does not have it
 * YET* and *somebody bumped the version and never published*. Those states are
 * observationally identical at the instant you look, so whatever tells them
 * apart decides whether the tolerance is honest, and **the separator should
 * be produced by someone other than the thing being gated.**
 *
 * As first shipped (#1237) it was `git log` against the local checkout, which
 * an unpushed tag or a branch of the same name satisfied. #1252 moved it to
 * `ls-remote` against origin, which is outside the checkout but is still a
 * thing the measured party can do, and which cannot tell *a release that is
 * running* from *a release that was triggered and failed in thirty seconds*.
 * The run can: its start time, status and conclusion are GitHub's. 0.8.50 is
 * the instance — its run failed at 23:35:16Z, seventeen minutes in, and the
 * tag kept it inside the tolerance until 00:48.
 *
 * ## The network, and how the unit cases stay offline
 *
 * This is a call to a rate-limited API, which is the cost #1266 asked to have
 * weighed. Three things bound it:
 *
 * - `fetch` is injected, as in `readPackument`, so every case in
 *   `test/release-run-evidence.test.ts` serves a canned body and none
 *   touches the network. `publishState` stays pure.
 * - the one live caller, `test/distribution-standing.test.ts`, asks only when
 *   the registry LACKS the tree's version. `ci.yml` runs on pull requests
 *   and `main` make no call; `release.yml`'s own suite makes one per
 *   release, before it publishes (that test file's comment says what it costs).
 * - `token`, when given, is sent; unauthenticated, a runner shares sixty
 *   requests an hour with every other job on its address.
 *
 * ## A failed read THROWS; `null` means there is no run to find
 *
 * The git reading fell closed to `null`, which made an unreachable remote read
 * as NEVER_PUBLISHED. That direction was safe, but it named the wrong culprit.
 * Here a non-2xx reply or a body with no `workflow_runs` throws, naming the
 * status — the same contract `readPackument` keeps — and `null` is reserved
 * for the API answering that no release ran — or for a version string no tag
 * could carry, which is refused without asking. Every route ends red; only
 * the throw says the instrument failed rather than the tree.
 *
 * ## The filter is checked on our side too
 *
 * The request filters by `branch=v<version>` and `event=push`. Measured on
 * 2026-12-01: `branch` is honoured and `head_branch` is silently ignored,
 * returning every run. A filter the server ignores hands this function the
 * newest runs of other tags, so each run's `head_branch` and `event` are
 * re-checked here, and another tag's run reads as absent rather than as this
 * release. Of the runs that match, the one that started last wins.
 */
export async function readReleaseRun(
  repo: string,
  version: string,
  opts: { fetchImpl?: typeof fetch; token?: string } = {},
): Promise<ReleaseRun | null> {
  if (!REPO.test(repo)) throw new Error(`not an owner/name repository: ${JSON.stringify(repo)}`);
  // A string that is not a version can never be a release tag, so refusing it
  // costs nothing and keeps it out of the request.
  if (!SEMVER.test(version)) return null;
  const tag = `v${version}`;
  const url = new URL(`https://api.github.com/repos/${repo}/actions/workflows/${RELEASE_WORKFLOW}/runs`);
  url.searchParams.set("branch", tag);
  url.searchParams.set("event", "push");
  url.searchParams.set("per_page", "20");
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;

  const res = await (opts.fetchImpl ?? fetch)(url.toString(), { headers });
  if (!res.ok) throw new Error(`Actions API returned ${res.status} for ${repo} ${RELEASE_WORKFLOW} runs on ${tag}`);
  const body = (await res.json()) as { workflow_runs?: unknown };
  if (!Array.isArray(body.workflow_runs)) {
    throw new Error(`Actions API returned no workflow_runs list for ${repo} ${RELEASE_WORKFLOW} runs on ${tag}`);
  }

  let newest: { at: number; run: ReleaseRun } | null = null;
  for (const raw of body.workflow_runs as Record<string, unknown>[]) {
    if (raw?.head_branch !== tag || raw.event !== "push") continue;
    if (typeof raw.run_started_at !== "string" || typeof raw.status !== "string") continue;
    const at = Date.parse(raw.run_started_at);
    if (Number.isNaN(at)) continue;
    if (newest !== null && newest.at >= at) continue;
    newest = {
      at,
      run: {
        startedAt: raw.run_started_at,
        status: raw.status,
        conclusion: typeof raw.conclusion === "string" ? raw.conclusion : null,
      },
    };
  }
  return newest?.run ?? null;
}
