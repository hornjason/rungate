/**
 * Thin typed accessors over the resolved config (#214, ADR-001 D1).
 *
 * ADR-001 decided on 2026-10-05 that `lib/config-loader.ts` is the sole config
 * access point and named the enforcement: a conformity check that FAILS the
 * suite. The check shipped under #309 as CONFIG-1/CONFIG-2 with a
 * known-violations ratchet. This module is the other half — the migration the
 * ratchet exists to let happen one commit at a time.
 *
 * ## Why accessors and not "just call the loader at each site"
 *
 * Six call sites wanted the same three values and each hand-rolled the whole
 * read: `existsSync`, `JSON.parse`, pick a key, and — at four of them — a bare
 * `catch` returning a default. Pointing six copies of that at the loader would
 * remove the path construction and keep the six private answers to "what does
 * unresolvable mean", which ADR-002 names as the defect under the defect:
 *
 *   > Drift was not the failure. Defaulting was.
 *
 * Each function here answers that question once, in the open:
 *
 *  - **absent config** — a legitimate state for every one of these callers
 *    (an unscaffolded directory, a consumer repo that has never run rungate),
 *    so the empty value is returned and that is the whole of the contract.
 *  - **malformed config** — THROWS, inherited from `tryLoadRungateConfig` and
 *    deliberately not caught here. ADR-001 D2's corollary: a malformed config
 *    is never a missing config. The bare `catch` at `scripts/fresh-eyes-test`
 *    and `scripts/grade-deterministic` converted a corrupt config into an
 *    unconfigured project, which is exactly how #70 stayed silent.
 *
 * ## What the migration actually fixes, beyond the policy
 *
 * Every site these replace read `.claude/rungate.json` and nothing else. A
 * consumer on the directory layout — the layout
 * `specs/CONFIG-DIRECTORY-STRUCTURE-SPEC.md` D-1 asks every consumer to
 * migrate to — got `{}` from all of them, silently: no roles, no slug, no
 * pre-flight hosts. The documented migration switched the features off.
 */

import { resolveConfig, tryLoadRungateConfig } from "./config-loader";
import type { RoleConfig } from "./rungate-schema";

/**
 * Every configured role, keyed by name. `{}` when the project has no config.
 *
 * `roles` is `z.record(z.string(), z.unknown()).default({})` in the resolved shape — the
 * loader merges `roles.json` in but does not validate each entry against
 * `RoleSchema`, so consumers carrying a role with a missing `brief` reach
 * here. Narrowing is therefore an assertion about shape, not a guarantee of
 * it; callers that index `brief` already handle it being absent.
 */
export function loadRoleConfig(projectRoot: string): Record<string, RoleConfig> {
  const config = tryLoadRungateConfig(projectRoot);
  if (!config) return {};
  return (config.roles ?? {}) as Record<string, RoleConfig>;
}

/**
 * The project slug, or null when the config does not name one.
 *
 * Null rather than a `"project"` default: the caller that wanted that default
 * uses it to name a worktree directory, and a second project falling back to
 * the same literal would collide with the first. The default belongs at the
 * site that can see the collision, not here.
 */
export function readProjectSlug(projectRoot: string): string | null {
  const config = tryLoadRungateConfig(projectRoot);
  const slug = config?.project;
  return typeof slug === "string" && slug.trim() ? slug : null;
}

/**
 * The project board this repository's readings are taken against — item **B4**.
 *
 * `null` when no `board` block is configured, or when it does not carry both
 * identifiers a field read needs. Null rather than a partial object: a caller
 * holding a project id with no field id cannot read a column, and handing it
 * half the block makes it decide for itself what to do about the other half —
 * which is a second decider in every caller.
 *
 * `board` is not in `ProjectHarnessSchema`; it reaches the resolved config
 * through `.passthrough()`, same as `remoteHosts`, which is why every field
 * access below is guarded rather than typed.
 *
 * **The field is named by ID, and only by id.** `lib/live-issues.ts` resolves
 * it to a name against the API. A name configured beside the id would be two
 * identifiers for one field, and a rename on the board would read every value
 * as blank with nothing saying so.
 */
export function readBoardConfig(projectRoot: string): { projectId: string; criteriaFieldId: string } | null {
  const row = boardBlock(projectRoot);
  if (row === null) return null;
  const fields = row.fields;
  const criteria =
    fields && typeof fields === "object" && !Array.isArray(fields)
      ? (fields as Record<string, unknown>).Criteria
      : undefined;
  const projectId = projectIdIn(row);
  const criteriaFieldId = typeof criteria === "string" ? criteria.trim() : "";
  if (projectId === null || criteriaFieldId === "") return null;
  return { projectId, criteriaFieldId };
}

/**
 * The project board's node id, `board.id`, and nothing else — #1719, SC-2621.
 *
 * For a reader that addresses the board and reads no custom field
 * (`scripts/work-status.ts`, `scripts/board-status-sweep.ts`): requiring the
 * Criteria field id too, as {@link readBoardConfig} does, would refuse a board
 * those readers can read perfectly well. Both readers decide the id here, in
 * `projectIdIn`, so they cannot disagree about what counts as one.
 *
 * `null` for no config, no `board` block, or a blank id. Never a literal: until
 * #1719 both scripts spelled this repository's node id, so a consumer, or a
 * session told nothing, read OUR board under its own name.
 */
export function readBoardProjectId(projectRoot: string): string | null {
  const row = boardBlock(projectRoot);
  return row === null ? null : projectIdIn(row);
}

/**
 * What the board id read found — three things, not `string | null` (#3515).
 *
 * `readBoardProjectId` folds "no board configured" and "a config that cannot
 * be read as one" into the same `null`, so a producer that tests for `null`
 * exits 0 with its issues off the board. A corrupt config is never a missing
 * one (`.claude/rules/config-access.md`), so this says which it was:
 *
 *  - `present`: `board.id` is a non-blank string, returned trimmed.
 *  - `absent`: no config, no `board` key, or a `board` block with no `id` key.
 *  - `unreadable`: the config is corrupt JSON, or `board` is not an object, or
 *    `board.id` is not a string or is blank. `why` names which.
 *
 * `readBoardProjectId` is unchanged: it stays the reader for callers that
 * have not moved to this one.
 */
export type BoardIdReading =
  | { status: "present"; id: string }
  | { status: "absent" }
  | { status: "unreadable"; why: string };

export function readBoardIdReading(projectRoot: string): BoardIdReading {
  let config: unknown;
  try {
    config = tryLoadRungateConfig(projectRoot);
  } catch (e) {
    return { status: "unreadable", why: `the rungate config could not be read (${(e as Error).message})` };
  }
  if (config === null || typeof config !== "object") return { status: "absent" };
  const board = (config as Record<string, unknown>).board;
  if (board === undefined) return { status: "absent" };
  if (board === null || typeof board !== "object" || Array.isArray(board)) {
    return { status: "unreadable", why: "board is not an object" };
  }
  const id = (board as Record<string, unknown>).id;
  if (id === undefined) return { status: "absent" };
  if (typeof id !== "string") return { status: "unreadable", why: `board.id is ${id === null ? "null" : typeof id}, not a string` };
  const decided = projectIdIn({ id });
  if (decided === null) return { status: "unreadable", why: "board.id is blank" };
  return { status: "present", id: decided };
}

/** The resolved config's `board` block, or `null` when there is none to read. */
function boardBlock(projectRoot: string): Record<string, unknown> | null {
  const config = tryLoadRungateConfig(projectRoot);
  const board = (config as Record<string, unknown> | null)?.board;
  if (!board || typeof board !== "object" || Array.isArray(board)) return null;
  return board as Record<string, unknown>;
}

/** `board.id`, trimmed; blank and non-string are `null`. The one decider for both readers. */
function projectIdIn(row: Record<string, unknown>): string | null {
  const id = typeof row.id === "string" ? row.id.trim() : "";
  return id === "" ? null : id;
}

/**
 * The two inputs `board-snapshot` cannot take a reading without: which spec
 * the board is supposed to mirror, and the milestone-name prefix that defines
 * the population it is scored over.
 *
 * **Why this exists at all (#1718, SC-2619).** Both arrived only as command
 * line arguments, so `rungate board-conformance` with no flags produced five
 * UNMEASURED readings whose stated reason was `B1 has not wired this
 * reading's source yet` — a sentence about the tool being unfinished, for a
 * tool that was finished. The real cause was that nobody had passed a spec.
 * A status command that misattributes its own silence is worse than one that
 * refuses, and that is the whole of what this project is trying to stop.
 *
 * **Absent is `null`, per key, and never a literal.** `"Pipeline"` and this
 * repository's own engine spec are the obvious defaults and both are wrong to
 * bake in: a consumer that scaffolded rungate and never configured a board has
 * no engine spec, and handing it ours would score its board against a
 * document it does not have. Absent must stay nameable by the caller —
 * *Silent Default Substitution*, `.claude/rules/config-access.md`.
 *
 * Blank and whitespace are `null` too, for the reason `readMilestonePrefix`
 * already encodes: a prefix of `"   "` matches no milestone on any board and
 * reports every phase as missing.
 */
export function readBoardInputs(projectRoot: string): {
  engineSpec: string | null;
  milestonePrefix: string | null;
  /**
   * The consumer's merge workflow, by its `name:` (ADR-022, SC-2787). A merge
   * it makes with GITHUB_TOKEN starts no push run, so adr-accepted.yml and
   * specs-placed.yml (#2862) also run when it completes. Absent means no such
   * workflow, and nothing changes.
   */
  mergeWorkflow: string | null;
  /**
   * `board.mergeWorkflow` as written, when it is present and reads as unset:
   * not a string, or blank (#2872 review). The generated files are then
   * push-only, and only the scaffold can say why; otherwise `null`.
   */
  mergeWorkflowIgnored: string | null;
} {
  const config = tryLoadRungateConfig(projectRoot);
  const board = (config as Record<string, unknown> | null)?.board;
  if (!board || typeof board !== "object" || Array.isArray(board)) {
    return { engineSpec: null, milestonePrefix: null, mergeWorkflow: null, mergeWorkflowIgnored: null };
  }
  const row = board as Record<string, unknown>;
  const read = (key: string): string | null => {
    const raw = row[key];
    if (typeof raw !== "string") return null;
    const value = raw.trim();
    return value === "" ? null : value;
  };
  const merge = row.mergeWorkflow;
  const mergeWorkflow = read("mergeWorkflow");
  return {
    engineSpec: read("engineSpec"),
    milestonePrefix: read("milestonePrefix"),
    mergeWorkflow,
    // One decider (#2872 round 4): ignored is "present, and `read` made it
    // null", so an edit to `read` moves both answers together.
    mergeWorkflowIgnored: merge === undefined || merge === null || mergeWorkflow !== null ? null : JSON.stringify(merge),
  };
}

/**
 * The engine milestone family, AND whether the absence of one was measured.
 *
 * **Round 2 of #1965's review, and the finding was right.** The two scripts
 * that order Ready read `readBoardInputs(process.cwd()).milestonePrefix`, and
 * `readBoardInputs` returns `{milestonePrefix: null}` for a config it could
 * not find at all — the same value a tree that genuinely declares no engine
 * family gets. A `null` prefix means *order by phase alone*, which is exactly
 * the pre-#1943 behaviour this work exists to remove. So a run from the wrong
 * working directory — a wrapper, a cron job, a CI `working-directory` — turns
 * the fix off and reports the payload above the engine again, with nothing
 * saying it did. `.claude/rules/config-access.md` names that: *Silent Default
 * Substitution*, reached through `process.cwd()` rather than a missing key.
 *
 * Two `null`s with different meanings is the whole defect, so this returns
 * both the value and the reading. `resolveConfig` is what separates them —
 * the documented reporter for *which case did I hit* — rather than a second
 * existence check compiled here.
 *
 * `unmeasured` is a MESSAGE and not a boolean, because a warning that does
 * not name the directory it read is a warning nobody can act on: the whole
 * failure is that the directory was not the one the caller assumed.
 */
export function enginePrefixReading(projectRoot: string): {
  prefix: string | null;
  unmeasured: string | null;
} {
  const prefix = readBoardInputs(projectRoot).milestonePrefix;
  if (prefix !== null) return { prefix, unmeasured: null };
  if (resolveConfig(projectRoot).status !== "absent") return { prefix: null, unmeasured: null };
  return {
    prefix: null,
    unmeasured:
      `UNMEASURED: no rungate config under ${projectRoot}, so the engine milestone ` +
      `family could not be read. Ready is ordered by phase number alone, which ranks ` +
      `another family's lower phase above the engine's higher one (#1943). Run this from ` +
      `the project root.`,
  };
}

/**
 * The label that marks an issue as being in the work queue, or `null`.
 *
 * **One binding, because the writer and the reading must not disagree.**
 * `scripts/plan-issues.ts` applies it when it creates an issue and
 * `scripts/board-conformance.ts`'s `queue-label` reading scores it, and
 * before #1727 only the second knew the name. `--decompose --write` created
 * seven issues on 2026-11-02 and the reading fell MET 12 of 12 → 5 of 12 on
 * a command that never consulted it; the repair was seven `gh issue edit`
 * calls by hand, which is what SC-2625 forbids.
 *
 * Spelling `"engine"` in the writer as well would have fixed that day and
 * built the *two deciders that agree* shape — no behavioural case can tell
 * them apart, and a mutation of either leaves the other holding every case
 * up (`.claude/rules/checks-must-be-able-to-fail.md`).
 *
 * `null` for absent, blank or non-string, and callers must say UNMEASURED
 * rather than substitute one: a tree that never configured a queue has not
 * got an empty queue, it has no queue.
 */
export function readQueueLabel(projectRoot: string): string | null {
  return queueLabelIn(tryLoadRungateConfig(projectRoot));
}

/**
 * The same queue label, read out of a config already loaded — #1964.
 *
 * The filing gate must take the label from COMMITTED config (SC-2753), so it
 * loads that itself and asks here. The extraction stays one function, so the
 * gate and every working-tree reader above agree on what the label is called
 * and differ only in which copy of the config they were handed.
 */
export function queueLabelIn(config: unknown): string | null {
  return boardLabelIn(config, "queueLabel");
}

/**
 * The label that promotes an issue to the top of Ready, or `null` (SC-2735).
 *
 * It was the constant `WORK_NEXT_LABEL` in `lib/board-ready-rule.ts`, so a
 * consumer repository could not rename it and the library decided a
 * project's vocabulary. `null` is the honest reading for a tree that never
 * configured one: nothing can be promoted, and `workNextReading` says so as
 * `UNCONFIGURED` rather than honouring a name the project never chose.
 */
export function readExpediteLabel(projectRoot: string): string | null {
  return readBoardLabel(projectRoot, "expediteLabel");
}

/**
 * The label that waives a FindingArbiter refusal on a filing, or `null`
 * (SC-2735).
 *
 * It was the constant `FILING_OVERRIDE_LABEL` in `lib/issue-filing-gate.ts`.
 * `null` means **no waiver exists**, and that is the direction that matters:
 * a built-in name substituted for absent config would hand every
 * unscaffolded repository a way past the gate that its own config never
 * declared — *Silent Default Substitution*, `.claude/rules/config-access.md`.
 */
export function readFilingOverrideLabel(projectRoot: string): string | null {
  return readBoardLabel(projectRoot, "filingOverrideLabel");
}

/**
 * The account the pipeline signs its board writes with, or `null` (#1722).
 *
 * `scripts/hand-edits.ts` counts a write by any other person as a hand edit
 * (SC-2625). `null` is the honest reading for a tree that never named one:
 * the reading is UNMEASURED, because without it a person's write and the
 * pipeline's cannot be told apart.
 */
export function readPipelineAccount(projectRoot: string): string | null {
  return readBoardLabel(projectRoot, "pipelineAccount");
}

/**
 * When the current run started, as an ISO time, or `null` (#1722). The
 * hand-edit window opens here. The first run opened when the pipeline began
 * signing as `board.pipelineAccount`; it failed on one forced edit, and the
 * second opened when that edit's cause was fixed (#2639). The reader refuses
 * a value that is not a time, so this returns the string as written.
 */
export function readPipelineSince(projectRoot: string): string | null {
  return readBoardLabel(projectRoot, "pipelineSince");
}

/**
 * The logins agents post review-thread replies as, or `null` (#3146).
 *
 * `evals/ai-review-control/outcomes-run.ts --threads` credits a reply to a
 * person only when its author is a User whose login is not listed here. A
 * lane that replies with its operator's token has the operator's login, so
 * that login belongs on the list too. `[]` declares that no agent posts as a
 * user. `null` is a tree that never said, and the reading then credits no
 * reply to a person: substituting `[]` would make every agent a person.
 *
 * Strict where the board labels are lenient, because this list decides
 * whether a noise rate is printed as a human reading: a value that is not a
 * list of non-blank logins throws, naming the key. A corrupt declaration is
 * not an absent one.
 */
export function readReviewAgentLogins(projectRoot: string): string[] | null {
  const review = (tryLoadRungateConfig(projectRoot) as Record<string, unknown> | null)?.review;
  if (review === undefined) return null;
  // `"review": null` is a key that is present and malformed (review of #3209).
  if (review === null || typeof review !== "object" || Array.isArray(review)) {
    throw new Error(`the rungate config's \`review\` is ${JSON.stringify(review)}, not an object`);
  }
  const logins = (review as Record<string, unknown>).agentLogins;
  if (logins === undefined) return null;
  if (!Array.isArray(logins) || !logins.every(l => typeof l === "string" && l.trim() !== "")) {
    throw new Error(
      `the rungate config's \`review.agentLogins\` is ${JSON.stringify(logins)}: it must be a list of ` +
        "GitHub logins, each a non-blank string",
    );
  }
  return logins.map(l => (l as string).trim());
}

/**
 * The labels a consumer says mark an issue no worker may take
 * (`board.holdLabels`, #3759), or `[]`. The Ready filler never promotes an
 * issue carrying one. `[]` is the honest reading of an unconfigured tree: no
 * label is held, which is the behaviour before the key existed. A value that
 * is not a list of non-blank strings throws, naming the key.
 */
export function readHoldLabels(projectRoot: string): string[] {
  return holdLabelsIn(tryLoadRungateConfig(projectRoot));
}

export function holdLabelsIn(config: unknown): string[] {
  const board = (config as Record<string, unknown> | null | undefined)?.board;
  if (board === undefined) return [];
  if (typeof board !== "object" || Array.isArray(board)) {
    throw new Error(`the rungate config's \`board\` is ${JSON.stringify(board)}, not an object, so \`board.holdLabels\` cannot be read`);
  }
  const raw = (board as Record<string, unknown>).holdLabels;
  if (raw === undefined) return [];
  // A corrupt declaration is not an absent one: reading `"ready-for-human"` or
  // `[3]` as "no hold" would promote the very cards the consumer meant to hold.
  if (!Array.isArray(raw) || !raw.every(l => typeof l === "string" && l.trim() !== "")) {
    throw new Error(
      `the rungate config's \`board.holdLabels\` is ${JSON.stringify(raw)}: it must be a list of labels, each a non-blank string`,
    );
  }
  return raw.map(l => (l as string).trim());
}

/**
 * `board.readyFloor` (#3912): the lanes' total workers, the least depth
 * Ready may have. `null` when unset. A value that is not a positive integer
 * throws, naming the key: reading `"4"` as unset would starve the lane in
 * silence.
 */
export function readReadyFloor(projectRoot: string): number | null {
  return readyFloorIn(tryLoadRungateConfig(projectRoot));
}

export function readyFloorIn(config: unknown): number | null {
  const board = (config as Record<string, unknown> | null | undefined)?.board;
  if (board === undefined) return null;
  if (board === null || typeof board !== "object" || Array.isArray(board)) {
    throw new Error(`the rungate config's \`board\` is ${JSON.stringify(board)}, not an object, so \`board.readyFloor\` cannot be read`);
  }
  const raw = (board as Record<string, unknown>).readyFloor;
  if (raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new Error(`the rungate config's \`board.readyFloor\` is ${JSON.stringify(raw)}: it must be a positive integer`);
  }
  return raw;
}

/** The release channels a consumer may follow (ADR-050 Decision 2). */
export type UpgradeChannel = "latest" | "next";

/** What `upgrade.channel` reads as, and whether the consumer chose it. */
export interface UpgradeChannelReading {
  channel: UpgradeChannel;
  /** The UNSET line when the key is absent (the channel is then the default `latest`); `null` when set. */
  unsetLine: string | null;
}

/**
 * `upgrade.channel` (#4148, SC-2856, ADR-050 Decision 2): `latest` or `next`.
 * Unset reads `latest` and carries an UNSET line, so a default is told from a
 * choice. Any other value throws, naming the key and the value: a typo read as
 * `latest` would hold a consumer off the channel it opted into, in silence.
 * One reader for `rungate upgrade --check` and the Renovate generator.
 */
export function readUpgradeChannel(projectRoot: string): UpgradeChannelReading {
  return upgradeChannelIn(tryLoadRungateConfig(projectRoot));
}

export function upgradeChannelIn(config: unknown): UpgradeChannelReading {
  const upgrade = (config as Record<string, unknown> | null | undefined)?.upgrade;
  if (upgrade !== undefined && (upgrade === null || typeof upgrade !== "object" || Array.isArray(upgrade))) {
    throw new Error(`the rungate config's \`upgrade\` is ${JSON.stringify(upgrade)}, not an object, so \`upgrade.channel\` cannot be read`);
  }
  const raw = upgrade === undefined ? undefined : (upgrade as Record<string, unknown>).channel;
  if (raw === undefined) {
    return {
      channel: "latest",
      unsetLine:
        "UNSET: upgrade.channel — this consumer follows `latest`. To follow release candidates, add \"channel\": \"next\" under \"upgrade\" in .claude/rungate/config.json (or .claude/rungate.json on the monolith layout)",
    };
  }
  if (raw !== "latest" && raw !== "next") {
    throw new Error(`the rungate config's \`upgrade.channel\` is ${JSON.stringify(raw)}: it must be "latest" or "next"`);
  }
  return { channel: raw, unsetLine: null };
}

/** Whether a missing `Pre-PR review` section refuses or only annotates (ADR-053, #4882). */
export type PrePrReviewMode = "refuse" | "annotate";

/**
 * `ci.prePrReview` (#4882): `"refuse"` (the default, ADR-053) or `"annotate"`, for a
 * consumer whose pull requests carry no fresh-context review in the body. Absent
 * reads `refuse`. Any other value throws, naming the key: a typo read as
 * `annotate` would switch a refusal off in silence.
 */
export function readPrePrReview(projectRoot: string): PrePrReviewMode {
  return prePrReviewIn(tryLoadRungateConfig(projectRoot));
}

export function prePrReviewIn(config: unknown): PrePrReviewMode {
  const ci = (config as Record<string, unknown> | null | undefined)?.ci;
  if (ci === undefined) return "refuse";
  if (ci === null || typeof ci !== "object" || Array.isArray(ci)) {
    throw new Error(`the rungate config's \`ci\` is ${JSON.stringify(ci)}, not an object, so \`ci.prePrReview\` cannot be read`);
  }
  const raw = (ci as Record<string, unknown>).prePrReview;
  if (raw === undefined) return "refuse";
  if (raw !== "refuse" && raw !== "annotate") {
    throw new Error(`the rungate config's \`ci.prePrReview\` is ${JSON.stringify(raw)}: it must be "refuse" or "annotate"`);
  }
  return raw;
}

/** One `board.<key>` label: absent, blank and non-string are all `null`. */
function readBoardLabel(projectRoot: string, key: string): string | null {
  return boardLabelIn(tryLoadRungateConfig(projectRoot), key);
}

function boardLabelIn(config: unknown, key: string): string | null {
  const board = (config as Record<string, unknown> | null | undefined)?.board;
  if (!board || typeof board !== "object" || Array.isArray(board)) return null;
  const raw = (board as Record<string, unknown>)[key];
  if (typeof raw !== "string") return null;
  const label = raw.trim();
  return label === "" ? null : label;
}

/**
 * Pre-flight SSH hosts, keyed by name. `{}` when none are configured.
 *
 * `remoteHosts` is not in `ProjectHarnessSchema`; it reaches the resolved
 * config through `.passthrough()`, which is why the value is `unknown` and
 * every field access downstream is guarded. Declaring it would be a schema
 * change affecting every consumer config in the wild — out of scope here, and
 * recorded rather than done.
 */
export function readRemoteHosts(projectRoot: string): Record<string, unknown> {
  const config = tryLoadRungateConfig(projectRoot);
  const hosts = (config as Record<string, unknown> | null)?.remoteHosts;
  if (!hosts || typeof hosts !== "object" || Array.isArray(hosts)) return {};
  return hosts as Record<string, unknown>;
}
