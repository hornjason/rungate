/**
 * The repository settings `rungate scaffold` sets for an agent with no
 * person — ADR-047, #3900, #3933:
 *
 * - `--protect`: the default branch requires the process checks and conversation
 *   resolution;
 * - `--merge-settings`: auto-merge, delete-branch-on-merge and update-branch
 *   are on;
 * - `--require-closing-ref`: `RUNGATE_REQUIRE_CLOSING_REF` is `true`.
 *
 * All three are on under `--setup`. Nothing here writes unless its flag is set, so
 * a plain scaffold changes no repository setting. Each setting is decided from
 * a reading already taken (`readSetup`), so a second run reads the first run's
 * result and writes nothing. A setting that cannot be read, or whose write
 * GitHub refuses, is UNMEASURED with its reason — never "changed" and never
 * "unchanged".
 *
 * `--protect` is decided by ONE plan (`planProtection`): the setup table's OWED
 * line and the writer both read it, so the text a person sees and the write an
 * agent makes cannot describe two different things (#3926 drifted three times).
 */
import {
  addRequiredStatusChecks,
  createGitHubClient,
  getBranchProtection,
  putBranchProtection,
  setRepoVariable,
  updateRepoSettings,
  type GitHubClient,
} from "../github";
import {
  REQUIRE_CLOSING_REF_VARIABLE,
  type HumanStepReadings,
  type Reading,
  type Run,
} from "./human-steps";

export interface RepoSettingFlags {
  protect: boolean;
  mergeSettings: boolean;
  requireClosingRef: boolean;
}

/** `--protect`, `--merge-settings` and `--require-closing-ref` out of argv; `--setup` turns all three on. */
export function parseRepoSettingFlags(args: string[]): RepoSettingFlags {
  const setup = args.includes("--setup");
  return {
    protect: setup || args.includes("--protect"),
    mergeSettings: setup || args.includes("--merge-settings"),
    requireClosingRef: setup || args.includes("--require-closing-ref"),
  };
}

export const anyRepoSetting = (f: RepoSettingFlags): boolean => f.protect || f.mergeSettings || f.requireClosingRef;

// ── Reading the merge settings ─────────────────────────────────

export interface RepoSettings {
  autoMerge: boolean;
  deleteBranchOnMerge: boolean;
  updateBranch: boolean;
}

/** `gh api repos/<slug>`'s three merge settings. A payload missing one is not a reading. */
export function readRepoSettings(slug: string, run: Run): Reading<RepoSettings> {
  const r = run("gh", ["api", `repos/${slug}`]);
  if (r.error) return { kind: "UNMEASURED", why: `gh could not run (${r.error.message})` };
  if (r.status !== 0) {
    const said = (r.stderr ?? "").trim().split("\n")[0] ?? "";
    return { kind: "UNMEASURED", why: `gh api repos/${slug} ${r.status === null ? "was stopped" : `exited ${r.status}`}${said ? ` — ${said}` : ""}` };
  }
  try {
    const d = JSON.parse(r.stdout) as Record<string, unknown>;
    const a = d.allow_auto_merge, b = d.delete_branch_on_merge, c = d.allow_update_branch;
    if (typeof a !== "boolean" || typeof b !== "boolean" || typeof c !== "boolean") {
      return { kind: "UNMEASURED", why: `gh api repos/${slug} did not say allow_auto_merge, delete_branch_on_merge and allow_update_branch (a token without admin access omits them)` };
    }
    return { kind: "READ", value: { autoMerge: a, deleteBranchOnMerge: b, updateBranch: c } };
  } catch {
    return { kind: "UNMEASURED", why: `gh api repos/${slug} printed no JSON` };
  }
}

/** The merge-settings payload fields that are off, as the PATCH body that turns them on. */
function mergeSettingsBody(s: RepoSettings): Record<string, true> {
  return {
    ...(s.autoMerge ? {} : { allow_auto_merge: true as const }),
    ...(s.deleteBranchOnMerge ? {} : { delete_branch_on_merge: true as const }),
    ...(s.updateBranch ? {} : { allow_update_branch: true as const }),
  };
}

/** The setup table's reading of the merge settings: MET, or OWED with the one command that sets them. */
export function mergeSettingsState(
  slug: string,
  s: RepoSettings,
): { kind: "MET"; detail: string } | { kind: "OWED"; command: string } {
  const off = Object.keys(mergeSettingsBody(s));
  if (off.length === 0) return { kind: "MET", detail: "auto-merge, delete branch on merge and update branch are on" };
  return { kind: "OWED", command: `gh api -X PATCH repos/${slug} ${off.map(k => `-F ${k}=true`).join(" ")}` };
}

// ── The protection plan ────────────────────────────────────────

export type ProtectionPlan =
  | { kind: "MET"; detail: string }
  | { kind: "UNMEASURED"; why: string }
  | {
      kind: "WRITE";
      branch: string;
      /** `create`: no rule yet; `rewrite`: GET the rule and PUT it back with the additions; `add-checks`: POST the missing contexts. */
      shape: "create" | "rewrite" | "add-checks";
      toAdd: string[];
      /** What the write does, in the words the OWED line and the report both print. */
      summary: string;
      /** Set when part of the ask could not be decided: the write still happens, and the outcome is UNMEASURED with this. */
      unknown?: string;
    };

/**
 * What `--protect` must do, from readings already taken. GitHub has no endpoint
 * for conversation resolution alone, nor one that adds a check to a rule with
 * none, so those are a whole-rule PUT; a rule that already requires checks takes
 * the missing ones by POST.
 */
export function planProtection(h: HumanStepReadings): ProtectionPlan {
  if (h.protection.kind === "UNMEASURED") return { kind: "UNMEASURED", why: h.protection.why };
  const { branch, contexts, statusChecks, conversationResolution } = h.protection.value;
  let toAdd = h.processChecks.filter(c => !contexts.includes(c));
  let unknown: string | undefined;
  if (h.unreadableWorkflows.length > 0) {
    unknown = `process workflows could not be read (${h.unreadableWorkflows.join(", ")}), so the checks to require are unknown`;
    toAdd = [];
  }
  const resolutionUnread = conversationResolution === null || conversationResolution === undefined;
  if (resolutionUnread && statusChecks !== "unprotected") {
    unknown = [unknown, `whether ${branch} requires conversation resolution could not be read`].filter(Boolean).join("; ");
  }
  const needsResolution = statusChecks === "unprotected" || conversationResolution === false;
  const list = toAdd.length > 0 ? ` and requires ${toAdd.join(", ")}` : "";
  const nothing = (): ProtectionPlan =>
    unknown !== undefined
      ? { kind: "UNMEASURED", why: unknown }
      : { kind: "MET", detail: `${branch} requires ${h.processChecks.join(", ") || "no process check"} and conversation resolution` };

  if (statusChecks === "unprotected") {
    if (unknown !== undefined) return { kind: "UNMEASURED", why: unknown }; // no guessed check list for a new rule
    return { kind: "WRITE", branch, shape: "create", toAdd, summary: `protect ${branch}: require conversation resolution${list}` };
  }
  if (statusChecks === "no-required-checks" ? needsResolution || toAdd.length > 0 : needsResolution) {
    return { kind: "WRITE", branch, shape: "rewrite", toAdd, unknown, summary: `rewrite the rule on ${branch}: require conversation resolution${list}` };
  }
  if (toAdd.length > 0) {
    return { kind: "WRITE", branch, shape: "add-checks", toAdd, unknown, summary: `require ${toAdd.join(", ")} on ${branch}` };
  }
  return nothing();
}

/** `{ enabled: bool }` objects GET returns, as the plain booleans PUT takes. */
const TOGGLES = ["required_linear_history", "allow_force_pushes", "allow_deletions", "block_creations", "lock_branch", "allow_fork_syncing"] as const;

interface RuleGet {
  required_status_checks?: { strict?: boolean; contexts?: string[]; checks?: { context: string; app_id?: number | null }[] } | null;
  enforce_admins?: { enabled?: boolean } | null;
  required_pull_request_reviews?: unknown;
  restrictions?: unknown;
  [toggle: string]: unknown;
}

/**
 * The PUT body that keeps `rule` and adds `toAdd` and conversation resolution.
 * A rule with required reviews or push restrictions is not rewritten: their GET
 * and PUT shapes differ, and a lossy copy would loosen a rule instead of tightening it.
 */
function rewriteBody(rule: RuleGet, branch: string, toAdd: string[]): { body: Record<string, unknown> } | { problem: string } {
  if (rule.required_pull_request_reviews || rule.restrictions) {
    return { problem: `${branch} has required reviews or push restrictions: a rewrite would have to copy them, so it was not written` };
  }
  const had = rule.required_status_checks;
  // GET can answer `checks: []` beside non-empty legacy `contexts`: keep the union, so no required check is dropped.
  const kept = had ? [...(had.checks ?? [])] : [];
  for (const context of had?.contexts ?? []) if (!kept.some(c => c.context === context)) kept.push({ context, app_id: null });
  const checks = [...kept.map(c => ({ context: c.context, app_id: c.app_id ?? -1 })), ...toAdd.map(context => ({ context }))];
  const body: Record<string, unknown> = {
    // `contexts` rides beside `checks`: the PUT schema still lists it as the field a body carries.
    required_status_checks: checks.length > 0 || had ? { strict: had?.strict ?? false, contexts: checks.map(c => c.context), checks } : null,
    enforce_admins: rule.enforce_admins?.enabled === true,
    required_pull_request_reviews: null,
    restrictions: null,
    required_conversation_resolution: true,
  };
  for (const t of TOGGLES) {
    const v = rule[t] as { enabled?: boolean } | undefined;
    if (v && typeof v.enabled === "boolean") body[t] = v.enabled;
  }
  return { body };
}

// ── Writing ────────────────────────────────────────────────────

/**
 * The two writes, through the repository's GitHub client (`lib/github.ts`,
 * Octokit — SC-893: no `gh` subprocess in lib/). Each rejects when GitHub
 * refuses or no credential exists; `perform` turns that into UNMEASURED.
 */
export interface RepoWriter {
  patchRepo(slug: string, settings: Record<string, boolean>): Promise<void>;
  setVariable(slug: string, name: string, value: string): Promise<void>;
  getProtection(slug: string, branch: string): Promise<unknown>;
  putProtection(slug: string, branch: string, body: Record<string, unknown>): Promise<void>;
  addRequiredChecks(slug: string, branch: string, contexts: string[]): Promise<void>;
}

/** The live writer. The client is built on first write, so a run that writes nothing needs no credential. */
export function liveRepoWriter(): RepoWriter {
  let client: GitHubClient | undefined;
  const get = () => (client ??= createGitHubClient());
  return {
    patchRepo: (slug, settings) => updateRepoSettings(get(), slug, settings),
    setVariable: (slug, name, value) => setRepoVariable(get(), slug, name, value),
    getProtection: (slug, branch) => getBranchProtection(get(), slug, branch),
    putProtection: (slug, branch, body) => putBranchProtection(get(), slug, branch, body),
    addRequiredChecks: (slug, branch, contexts) => addRequiredStatusChecks(get(), slug, branch, contexts),
  };
}

export type SettingKey = "protect" | "merge-settings" | "require-closing-ref";
export interface SettingOutcome {
  key: SettingKey;
  status: "changed" | "unchanged" | "UNMEASURED";
  detail: string;
}

interface Action {
  what: string;
  run: () => Promise<void>;
}

/** Why a GitHub call failed. Only an HTTP status means GitHub answered; none is a missing credential or a network failure. */
function failure(what: string, verb: string, err: unknown): string {
  const status = (err as { status?: number }).status;
  const said = String((err as Error)?.message ?? err).trim().split("\n")[0] ?? "";
  return `${what}: ${status ? `GitHub refused (HTTP ${status})` : `could not ${verb}`}${said ? ` — ${said}` : ""}`;
}

/** Run `actions` in order, stopping at the first refusal. */
async function perform(actions: Action[]): Promise<{ done: string[]; refused: string | null }> {
  const done: string[] = [];
  for (const a of actions) {
    try {
      await a.run();
    } catch (err) {
      return { done, refused: failure(a.what, "write", err) };
    }
    done.push(a.what);
  }
  return { done, refused: null };
}

/** Turn what was done and what was not into one outcome. Anything not done is UNMEASURED, with the reasons. */
function outcome(key: SettingKey, done: string[], problems: string[], alreadyMet: string): SettingOutcome {
  const did = done.length > 0 ? `${done.join("; ")}` : "";
  if (problems.length > 0) {
    return { key, status: "UNMEASURED", detail: `${problems.join("; ")}${did ? ` (done before that: ${did})` : ""}` };
  }
  return done.length > 0 ? { key, status: "changed", detail: did } : { key, status: "unchanged", detail: alreadyMet };
}

/** The one write `--protect` makes, from its plan; a rewrite reads the rule first. */
async function applyProtect(h: HumanStepReadings, slug: string, writer: RepoWriter): Promise<SettingOutcome> {
  const plan = planProtection(h);
  if (plan.kind === "UNMEASURED") return { key: "protect", status: "UNMEASURED", detail: plan.why };
  if (plan.kind === "MET") return { key: "protect", status: "unchanged", detail: plan.detail };
  const { branch, toAdd, shape, summary } = plan;
  const problems = plan.unknown === undefined ? [] : [plan.unknown];
  let run: () => Promise<void>;
  if (shape === "create") {
    const body = {
      required_status_checks: { strict: false, contexts: toAdd },
      enforce_admins: null,
      required_pull_request_reviews: null,
      restrictions: null,
      required_conversation_resolution: true,
    };
    run = () => writer.putProtection(slug, branch, body);
  } else if (shape === "add-checks") {
    run = () => writer.addRequiredChecks(slug, branch, toAdd);
  } else {
    let rule: unknown;
    try {
      rule = await writer.getProtection(slug, branch);
    } catch (err) {
      return { key: "protect", status: "UNMEASURED", detail: failure(`the rule on ${branch} could not be read to rewrite it`, "read", err) };
    }
    const built = rewriteBody((rule ?? {}) as RuleGet, branch, toAdd);
    if ("problem" in built) return { key: "protect", status: "UNMEASURED", detail: built.problem };
    run = () => writer.putProtection(slug, branch, built.body);
  }
  const { done, refused } = await perform([{ what: summary, run }]);
  if (refused !== null) problems.push(refused);
  return outcome("protect", done, problems, "");
}

/**
 * Apply the settings `flags` ask for, from readings already taken. Returns one
 * outcome per asked setting, in a fixed order, and nothing for a setting not
 * asked: with no flag set it writes nothing at all.
 */
export async function applyRepoSettings(
  readings: { human: HumanStepReadings; repoSettings: Reading<RepoSettings> },
  flags: RepoSettingFlags,
  writer: RepoWriter,
): Promise<SettingOutcome[]> {
  const out: SettingOutcome[] = [];
  const { human, repoSettings } = readings;
  const slug = human.slug.kind === "READ" ? human.slug.value : null;
  const noRepo =
    human.slug.kind === "UNMEASURED"
      ? `the origin remote could not be read (${human.slug.why})`
      : "the origin remote names no GitHub repository";

  if (flags.protect) {
    out.push(slug === null ? { key: "protect", status: "UNMEASURED", detail: noRepo } : await applyProtect(human, slug, writer));
  }

  if (flags.mergeSettings) {
    if (slug === null) {
      out.push({ key: "merge-settings", status: "UNMEASURED", detail: noRepo });
    } else if (repoSettings.kind === "UNMEASURED") {
      out.push({ key: "merge-settings", status: "UNMEASURED", detail: repoSettings.why });
    } else {
      const body = mergeSettingsBody(repoSettings.value);
      const off = Object.keys(body);
      const { done, refused } = await perform(
        off.length === 0 ? [] : [{ what: `turned on ${off.join(", ")}`, run: () => writer.patchRepo(slug, body) }],
      );
      out.push(outcome("merge-settings", done, refused === null ? [] : [refused], "auto-merge, delete branch on merge and update branch are already on"));
    }
  }

  if (flags.requireClosingRef) {
    if (slug === null) {
      out.push({ key: "require-closing-ref", status: "UNMEASURED", detail: noRepo });
    } else if (human.requireClosingRef.kind === "UNMEASURED") {
      out.push({ key: "require-closing-ref", status: "UNMEASURED", detail: human.requireClosingRef.why });
    } else {
      const { done, refused } = await perform(
        human.requireClosingRef.value === "true"
          ? []
          : [{ what: `set ${REQUIRE_CLOSING_REF_VARIABLE} to true`, run: () => writer.setVariable(slug, REQUIRE_CLOSING_REF_VARIABLE, "true") }],
      );
      out.push(outcome("require-closing-ref", done, refused === null ? [] : [refused], `${REQUIRE_CLOSING_REF_VARIABLE} is already true`));
    }
  }
  return out;
}

/** One line per asked setting. */
export function repoSettingsReport(outcomes: SettingOutcome[]): string[] {
  return outcomes.map(o => `--${o.key}: ${o.status} — ${o.detail}`);
}
