/**
 * `.github/renovate.json`, generated — #3115, SC-2823, ADR-031 decision 2.
 *
 * One config for every consumer, so a re-scaffold restates the policy instead
 * of reverting it. What it sets, and the ADR line each key answers:
 *
 * - the Dependency Dashboard on, so every pending update is listed, majors
 *   waiting for approval included. Its footer spells NAMES_NONE (the
 *   declaration `criterion-label` reads, written once in lib/board-mirror.ts);
 * - patch and minor updates of every kind but the rungate pin on a weekly
 *   schedule, and all non-major npm updates in one group that merges itself
 *   (decision 5);
 * - the rungate pin outside that group, in a pull request of its own labelled
 *   `rungate-upgrade` and never auto-merged by Renovate, so `rungate-upgrade.yml`
 *   (SC-2824) completes it before anyone can merge it. It has no weekly
 *   schedule and no `minimumReleaseAge`: a candidate's soak is its age gate,
 *   and `followTag: "next"` makes it follow the consumer's `upgrade.channel`
 *   (SC-2857, ADR-050 Decision 4, amending ADR-031 Decision 2);
 * - one `bun` group: `.bun-version` (the `bun-version` manager's `bun`),
 *   `engines.bun`, the `oven/bun` image in both its spellings, and Bun's type
 *   packages, so they move in one pull request. Its patch and minor updates
 *   merge themselves; a major waits like any other;
 * - every major waits for approval on the Dashboard and carries `major-update`;
 * - `minimumReleaseAge` for npm but the rungate pin, so a release withdrawn within days of
 *   publishing never reaches a branch;
 * - `osvVulnerabilityAlerts: true` and NO `vulnerabilityAlerts` key, on purpose
 *   (ADR-031 decision 2, as amended by #3521): Renovate copies
 *   `vulnerabilityAlerts` into the OSV rules, so `{ enabled: false }` beside
 *   OSV opens no security PR at all (a dry run on 45.12.1 returned 0 branches).
 *   Security updates for direct dependencies therefore come from OSV (it
 *   covers no transitive package; `bun audit` and the weekly lockfile refresh
 *   do, ADR-031 decision 8). GitHub's alerts feed Renovate
 *   until Dependabot alerts are turned off per repository (ADR-031 step 7,
 *   Jason's to take): a setting this file cannot carry and no test reads;
 * - `rebaseWhen: "conflicted"` and `updateNotScheduled: false` (#5205): an open
 *   pull request is rebased for a conflict, or, for an automerging rule, which
 *   restates `behind-base-branch`, only inside its schedule (DEFAULT_REBASE_WHEN);
 * - `lockFileMaintenance` weekly, within the declared ranges, self-merging;
 * - every action `lib/workflow-actions.ts` declares disabled for the
 *   `github-actions` manager, rendered from that declaration, so a consumer's
 *   pins move with the rungate pin and an action it adds itself is tracked.
 *
 * `packageRules` apply in order and a later rule wins, so the order is part of
 * the policy: grouping first, then the self-merge rules, then the rules that
 * take a merge away (the rungate pin, every major).
 */
import { NAMES_NONE } from "../board-mirror";
import type { UpgradeChannel } from "../config-readers";
import { PINNING, actionRepo } from "../workflow-actions";
import { RUNGATE_UPGRADE_AUTHOR_EMAIL } from "./rungate-upgrade-workflow";

/** The file this module generates, from the repository root. */
export const RENOVATE_CONFIG_PATH = ".github/renovate.json";

/** Renovate's own wording: Monday, before 06:00 UTC. */
export const RENOVATE_WEEKLY_SCHEDULE = ["before 6am on monday"];

/** The label on the rungate pin's pull request; `rungate-upgrade.yml` and a reader both look for it. */
export const RUNGATE_UPGRADE_LABEL = "rungate-upgrade";

/** The label every major update carries. */
export const MAJOR_UPDATE_LABEL = "major-update";

/** The package whose pin a rungate bump changes. */
export const RUNGATE_PACKAGE = "rungate";

/** Every name Bun's pins go by, across the managers that read them. `oven/bun` is spelled with and without its registry. */
export const BUN_GROUP_PACKAGES: readonly string[] = ["bun", "oven/bun", "docker.io/oven/bun", "bun-types", "@types/bun"];

/**
 * How many pull requests an automerging group may have open at once (#5093).
 * Renovate's default `rebaseWhen: "auto"` rebases every open branch each time
 * the base moves while automerge is on, and only one of them can merge per
 * move, so on a repo that requires up-to-date branches the weekly batch reran
 * its whole CI once per merge. With one open, one is rebased and the next
 * opens when it merges. Set per rule (Renovate's `packageRules` and
 * `lockFileMaintenance` both take `prConcurrentLimit`), not at the top level,
 * so the rungate pin, majors and non-merging updates are not themselves held
 * back from opening. The limit gates opening a branch, never updating one
 * already open. (#5093 left `rebaseWhen` unset because a top-level `never` or
 * `conflicted` strands an automerge branch behind a strict base forever;
 * #5205 sets it per rule, below.)
 *
 * Two costs, read from Renovate's source (lib/workers/global/limits.ts,
 * lib/workers/repository/process/limits.ts) on 2026-12-21: the count a
 * limit is compared with is every open Renovate pull request in the
 * repository, not only the rule's own, so an open rungate pin or an open
 * non-merging update holds the automerging groups back until it merges; and
 * a group held back opens only inside its schedule, so one that waits past
 * the Monday window opens the following Monday.
 */
export const AUTOMERGE_PR_CONCURRENT_LIMIT = 1;

/**
 * When Renovate rebases an open branch (#5205). `auto` read as
 * `behind-base-branch` here (automerge on, strict branch protection), so every
 * open pull request took a fresh CI run on every base move, schedule or not:
 * 23 test jobs and 733 runner-minutes in 24 h on one consumer, for 8
 * merges. The default is now `conflicted`: the rungate pin (completed by
 * `rungate-upgrade.yml`, merged by a person), every major and every
 * non-merging update are rebased only when they conflict.
 *
 * An automerging rule must NOT inherit it: a non-conflicted branch behind a
 * strict base could never merge (#5093). Each keeps `behind-base-branch`, and
 * the top-level `updateNotScheduled: false` confines that rebase to the rule's
 * schedule (Monday, before 06:00 UTC). Path to merged: opened in the window,
 * CI passes and the platform merges it; if the base moved first it is rebased
 * in the same window; if the window closes first it waits, behind, and is
 * rebased in the next one, so a week at most, and one rebase per base move
 * only inside the window.
 *
 * Not covered, accepted: a vulnerability-alert pull request ignores the
 * schedule (Renovate's `vulnerabilityAlerts` sets `schedule: []`, and the OSV
 * rules copy it), and an npm patch or minor fix matches the automerging rules
 * above, so it keeps `behind-base-branch` and is rebased on every base move.
 * Leaving it to `conflicted` would strand a security fix behind a strict base;
 * no `packageRules` matcher selects an alert, and a `vulnerabilityAlerts` key
 * would disable OSV (#3521). A major fix takes the default.
 */
export const DEFAULT_REBASE_WHEN = "conflicted";
export const AUTOMERGE_REBASE_WHEN = "behind-base-branch";

export const BUN_GROUP_NAME = "bun";
export const WEEKLY_GROUP_NAME = "weekly patch and minor updates";

/** The Dashboard footer. It carries the declaration `criterion-label` reads, spelled once as NAMES_NONE. */
export const DASHBOARD_FOOTER = `This issue ${NAMES_NONE}: it is Renovate's view of its own work (ADR-031). Update pull requests come from \`renovate[bot]\`.`;

/** The distinct repositories of the actions `lib/workflow-actions.ts` declares, in declaration order. */
export function declaredActionRepos(): string[] {
  return [...new Set(PINNING.map(p => actionRepo(p.action)))];
}

export type RenovateRule = Record<string, unknown>;
export type RenovateConfig = Record<string, unknown>;

/**
 * The config as an object, so a test reads the policy rather than a rendering of it.
 * `channel` is the consumer's `upgrade.channel` (ADR-050 Decision 2, read by
 * `readUpgradeChannel`): `next` makes the rungate pin follow that dist-tag.
 */
export function buildRenovateConfig(channel: UpgradeChannel = "latest"): RenovateConfig {
  // Negations alone: Renovate refuses "*" beside other patterns (#4646), and a negation-only list reads as "everything but these".
  const everythingButBunAndRungate = [`!${RUNGATE_PACKAGE}`, ...BUN_GROUP_PACKAGES.map(n => `!${n}`)];
  const everythingButRungate = [`!${RUNGATE_PACKAGE}`];
  const packageRules: RenovateRule[] = [
    {
      description: "Patch and minor updates of every kind but the rungate pin open once a week",
      matchPackageNames: everythingButRungate,
      matchUpdateTypes: ["minor", "patch"],
      schedule: RENOVATE_WEEKLY_SCHEDULE,
    },
    {
      description: "Every non-major npm update, in one pull request a week",
      matchDatasources: ["npm"],
      matchPackageNames: everythingButBunAndRungate,
      matchUpdateTypes: ["minor", "patch"],
      groupName: WEEKLY_GROUP_NAME,
      automerge: true,
      prConcurrentLimit: AUTOMERGE_PR_CONCURRENT_LIMIT,
      rebaseWhen: AUTOMERGE_REBASE_WHEN,
    },
    {
      description: "Bun, in one pull request: .bun-version, engines.bun, the oven/bun image and Bun's type packages",
      matchPackageNames: [...BUN_GROUP_PACKAGES],
      groupName: BUN_GROUP_NAME,
    },
    {
      description: "The Bun group's patch and minor updates merge themselves, weekly",
      matchPackageNames: [...BUN_GROUP_PACKAGES],
      matchUpdateTypes: ["minor", "patch"],
      automerge: true,
      prConcurrentLimit: AUTOMERGE_PR_CONCURRENT_LIMIT,
      rebaseWhen: AUTOMERGE_REBASE_WHEN,
    },
    {
      description: "A release is not taken until it has stood for three days (the rungate pin's soak is its channel's age gate, ADR-050)",
      matchDatasources: ["npm"],
      matchPackageNames: everythingButRungate,
      minimumReleaseAge: "3 days",
    },
    {
      description: `The rungate pin follows the ${channel} channel at any time, in a pull request of its own, completed by rungate-upgrade.yml and never auto-merged by Renovate`,
      matchPackageNames: [RUNGATE_PACKAGE],
      groupName: RUNGATE_PACKAGE,
      addLabels: [RUNGATE_UPGRADE_LABEL],
      automerge: false,
      ...(channel === "next" ? { followTag: "next" } : {}),
    },
    {
      description: "A major update waits for approval on the Dependency Dashboard, and never merges itself",
      matchUpdateTypes: ["major"],
      dependencyDashboardApproval: true,
      addLabels: [MAJOR_UPDATE_LABEL],
      automerge: false,
    },
    {
      description: "The actions rungate declares move with the rungate pin (lib/workflow-actions.ts), not on their own",
      matchManagers: ["github-actions"],
      matchPackageNames: declaredActionRepos(),
      enabled: false,
    },
  ];
  return {
    $schema: "https://docs.renovatebot.com/renovate-schema.json",
    description: "Generated by `rungate scaffold` (ADR-031). Do not edit: a re-scaffold rewrites it.",
    dependencyDashboard: true,
    dependencyDashboardFooter: DASHBOARD_FOOTER,
    osvVulnerabilityAlerts: true,
    rebaseWhen: DEFAULT_REBASE_WHEN,
    updateNotScheduled: false,
    platformAutomerge: true,
    automergeType: "pr",
    major: { dependencyDashboardApproval: true },
    lockFileMaintenance: {
      enabled: true,
      schedule: RENOVATE_WEEKLY_SCHEDULE,
      automerge: true,
      prConcurrentLimit: AUTOMERGE_PR_CONCURRENT_LIMIT,
      rebaseWhen: AUTOMERGE_REBASE_WHEN,
    },
    gitIgnoredAuthors: [RUNGATE_UPGRADE_AUTHOR_EMAIL],
    packageRules,
  };
}

/** The file's text: two-space JSON and a final newline. */
export function renovateConfigJson(channel: UpgradeChannel = "latest"): string {
  return `${JSON.stringify(buildRenovateConfig(channel), null, 2)}\n`;
}
