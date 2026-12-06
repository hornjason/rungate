/**
 * Two of the repository settings `rungate scaffold` sets for an agent with no
 * person — ADR-047, #3900:
 *
 * - `--merge-settings`: auto-merge, delete-branch-on-merge and update-branch
 *   are on;
 * - `--require-closing-ref`: `RUNGATE_REQUIRE_CLOSING_REF` is `true`.
 *
 * Both are on under `--setup`. Nothing here writes unless its flag is set, so
 * a plain scaffold changes no repository setting. Each setting is decided from
 * a reading already taken (`readSetup`), so a second run reads the first run's
 * result and writes nothing. A setting that cannot be read, or whose write
 * GitHub refuses, is UNMEASURED with its reason — never "changed" and never
 * "unchanged".
 *
 * `--protect` (the whole-rule branch-protection PUT) is not here: it is the
 * successor issue's, split out of this change at its third review round.
 */
import { spawnSync } from "child_process";

import {
  REQUIRE_CLOSING_REF_VARIABLE,
  type HumanStepReadings,
  type Reading,
  type Run,
} from "./human-steps";

export interface RepoSettingFlags {
  mergeSettings: boolean;
  requireClosingRef: boolean;
}

/** `--merge-settings` and `--require-closing-ref` out of argv; `--setup` turns both on. */
export function parseRepoSettingFlags(args: string[]): RepoSettingFlags {
  const setup = args.includes("--setup");
  return {
    mergeSettings: setup || args.includes("--merge-settings"),
    requireClosingRef: setup || args.includes("--require-closing-ref"),
  };
}

export const anyRepoSetting = (f: RepoSettingFlags): boolean => f.mergeSettings || f.requireClosingRef;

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

// ── Writing ────────────────────────────────────────────────────

export type GhWrite = (args: string[], input?: string) => { status: number | null; stdout: string; stderr: string; error?: Error };

const spawnWithInput = (cmd: string, args: string[], input?: string) =>
  spawnSync(cmd, args, { input, encoding: "utf-8", timeout: 15_000 });

export const LIVE_GH_WRITE: GhWrite = (args, input) => spawnWithInput("gh", args, input);

export type SettingKey = "merge-settings" | "require-closing-ref";
export interface SettingOutcome {
  key: SettingKey;
  status: "changed" | "unchanged" | "UNMEASURED";
  detail: string;
}

interface Action {
  what: string;
  args: string[];
  input?: string;
}

/** Run `actions` in order, stopping at the first refusal. */
function perform(actions: Action[], write: GhWrite): { done: string[]; refused: string | null } {
  const done: string[] = [];
  for (const a of actions) {
    const r = write(a.args, a.input);
    if (r.error) return { done, refused: `${a.what}: gh could not run (${r.error.message})` };
    if (r.status !== 0) {
      const said = (r.stderr || r.stdout || "").trim().split("\n")[0] ?? "";
      return { done, refused: `${a.what}: gh exited ${r.status === null ? "without a status" : r.status}${said ? ` — ${said}` : ""}` };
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

/**
 * Apply the settings `flags` ask for, from readings already taken. Returns one
 * outcome per asked setting, in a fixed order, and nothing for a setting not
 * asked: with no flag set it writes nothing at all.
 */
export function applyRepoSettings(
  readings: { human: HumanStepReadings; repoSettings: Reading<RepoSettings> },
  flags: RepoSettingFlags,
  write: GhWrite,
): SettingOutcome[] {
  const out: SettingOutcome[] = [];
  const { human, repoSettings } = readings;
  const slug = human.slug.kind === "READ" ? human.slug.value : null;
  const noRepo =
    human.slug.kind === "UNMEASURED"
      ? `the origin remote could not be read (${human.slug.why})`
      : "the origin remote names no GitHub repository";

  if (flags.mergeSettings) {
    if (slug === null) {
      out.push({ key: "merge-settings", status: "UNMEASURED", detail: noRepo });
    } else if (repoSettings.kind === "UNMEASURED") {
      out.push({ key: "merge-settings", status: "UNMEASURED", detail: repoSettings.why });
    } else {
      const body = mergeSettingsBody(repoSettings.value);
      const off = Object.keys(body);
      const { done, refused } = perform(
        off.length === 0 ? [] : [{ what: `turned on ${off.join(", ")}`, args: ["api", "-X", "PATCH", `repos/${slug}`, "--input", "-"], input: JSON.stringify(body) }],
        write,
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
      const { done, refused } = perform(
        human.requireClosingRef.value === "true"
          ? []
          : [{ what: `set ${REQUIRE_CLOSING_REF_VARIABLE} to true`, args: ["variable", "set", REQUIRE_CLOSING_REF_VARIABLE, "-R", slug, "--body", "true"] }],
        write,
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
