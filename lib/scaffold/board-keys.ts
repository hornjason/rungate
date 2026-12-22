/**
 * `board.engineSpec` and `board.milestonePrefix` from the one spec that opted
 * in — #3815.
 *
 * `adr-accepted.yml` embeds both at scaffold time (`SPEC:` and `PREFIX:`), and
 * with either unset it places no milestones when an ADR is accepted. A
 * consumer that opted a spec in with `board: { scope: active, prefix: X }`
 * still had both keys unset after `scaffold --fix` and `board-init --write`,
 * and nothing said they were owed (a consumer repository, 2026-12-05).
 *
 * The spec's own frontmatter already says both answers when exactly one spec is
 * `scope: active`: its path, and its `prefix`. So scaffold writes them, into a
 * key that is UNSET only — a value somebody set is never replaced, because
 * what they set is a decision (`.claude/rules/config-access.md`, *Silent
 * Default Substitution*). When it cannot choose (several active specs, or a
 * configured spec that is not the active one) it names both keys OWED with what
 * that switches off, and the line that sets them.
 */
import { readFileSync } from "fs";
import { join } from "path";

import { specFilesIn } from "../board-mirror";
import { readBoardInputs } from "../config-readers";
import { RUNGATE_CONFIG_RELATIVE_PATH, resolveConfig } from "../config-loader";
import { isTemplateSpec } from "../sc-ids";
import { boardDeclaration } from "../spec-placement";

export type ActiveSpecReading =
  | { kind: "one"; path: string; prefix: string }
  | { kind: "none" }
  | { kind: "many"; paths: string[] }
  | { kind: "UNMEASURED"; why: string };

/** The specs under `root/specs` declaring `board: { scope: active }`, read from their frontmatter. */
export function activeSpecReading(root: string): ActiveSpecReading {
  const sweep = specFilesIn(root);
  if (sweep.reading === "UNMEASURED") return { kind: "UNMEASURED", why: `the specs/ listing failed: ${sweep.reasons.join("; ")}` };
  const active: { path: string; prefix: string | null }[] = [];
  for (const path of sweep.paths) {
    if (isTemplateSpec(path)) continue;
    let text: string;
    try {
      text = readFileSync(join(root, path), "utf-8");
    } catch (err) {
      return { kind: "UNMEASURED", why: `${path} could not be read: ${(err as Error).message}` };
    }
    const declared = boardDeclaration(text);
    if (declared.scope === "active") active.push({ path, prefix: declared.settings.prefix?.trim() || null });
  }
  if (active.length === 0) return { kind: "none" };
  if (active.length > 1) return { kind: "many", paths: active.map(a => a.path) };
  const only = active[0];
  if (only.prefix === null) return { kind: "UNMEASURED", why: `${only.path} is active but declares no prefix` };
  return { kind: "one", path: only.path, prefix: only.prefix };
}

/**
 * Whether scaffold moves a monolith's config into `.claude/rungate/config.json`
 * (where the board keys are filled) rather than auditing it in place (where they
 * are only named). The one reading, shared by scaffold and {@link expectedBoardKeys}.
 */
export function monolithSplits(raw: Record<string, any>): boolean {
  return Boolean(raw.roles || raw.hooks || raw.compliance);
}

/**
 * What `scaffold .` would embed in `adr-accepted.yml` as `SPEC:` and `PREFIX:`
 * for this tree: the config's keys as {@link readBoardInputs} reads them, with
 * an UNSET key replaced by what {@link boardKeyRepairs} would write into it.
 *
 * The one decider for the conformity suite's BOARD-KEYS-1 (#3842). It runs the
 * repair rather than re-deriving it, so a state the repair treats one way
 * (several active specs, an unreadable spec, a configured spec that is not the
 * active one, a monolith scaffold never rewrites) cannot be treated another way
 * by the gate: every refusal built on this names a difference a re-scaffold
 * removes.
 */
export function expectedBoardKeys(root: string): { engineSpec: string | null; milestonePrefix: string | null } {
  const current = readBoardInputs(root);
  const resolved = resolveConfig(root);
  let config: Record<string, any> = {};
  let rewrites = true;
  if (resolved.status === "resolved") {
    config = { ...(resolved.config as Record<string, any>) };
    if (resolved.source === "monolith") {
      // The raw file decides, as it does in scaffold: the resolved copy is
      // normalised and may hold sections the file never had.
      rewrites = monolithSplits(JSON.parse(readFileSync(resolved.path, "utf-8")));
    }
  }
  const repaired = boardKeyRepairs(config, activeSpecReading(root), { file: RUNGATE_CONFIG_RELATIVE_PATH, rewrites });
  const filled: Record<string, unknown> = repaired.changed ? repaired.config.board : {};
  const pick = (key: "engineSpec" | "milestonePrefix"): string | null =>
    current[key] ?? (typeof filled[key] === "string" && filled[key].trim() !== "" ? filled[key].trim() : null);
  return { engineSpec: pick("engineSpec"), milestonePrefix: pick("milestonePrefix") };
}

const isSet = (v: unknown): boolean => typeof v === "string" && v.trim() !== "";

/**
 * What the config should hold for the two keys, and what to say. Pure over its
 * inputs: `config` is the parsed config object, `reading` the spec sweep.
 * `rewrites: false` is the monolith, which scaffold never rewrites, so an
 * unset key is named with the value to add and nothing is changed.
 */
export function boardKeyRepairs(
  config: Record<string, any>,
  reading: ActiveSpecReading,
  { file, rewrites = true }: { file: string; rewrites?: boolean },
): { config: Record<string, any>; changed: boolean; lines: string[] } {
  const raw = config.board;
  if (raw !== undefined && (raw === null || typeof raw !== "object" || Array.isArray(raw))) {
    return {
      config,
      changed: false,
      lines: [`OWED: "board" in ${file} is ${JSON.stringify(raw)}, not an object, so scaffold did not touch it and board.engineSpec and board.milestonePrefix are unset; make "board" an object holding both`],
    };
  }
  const board: Record<string, unknown> = raw ?? {};
  // A key that is present but not a string is a value somebody set wrongly,
  // not a missing one: name it, never replace it.
  const mistyped = (["engineSpec", "milestonePrefix"] as const).filter(k => board[k] !== undefined && board[k] !== null && typeof board[k] !== "string");
  if (mistyped.length > 0) {
    return {
      config,
      changed: false,
      lines: [`OWED: ${mistyped.map(k => `board.${k}`).join(" and ")} in ${file} is not a string (${mistyped.map(k => JSON.stringify(board[k])).join(", ")}), so scaffold did not replace it; set a string value`],
    };
  }
  const specSet = isSet(board.engineSpec);
  const prefixSet = isSet(board.milestonePrefix);
  if (specSet && prefixSet) return { config, changed: false, lines: [] };

  const unset = [!specSet ? "board.engineSpec" : null, !prefixSet ? "board.milestonePrefix" : null].filter(Boolean).join(" and ");
  const consequence = "adr-accepted.yml places no milestones when an ADR is accepted until both are set, and the generated file embeds them at scaffold time, so re-scaffold after setting";
  if (reading.kind === "none") return { config, changed: false, lines: [] };
  if (reading.kind === "UNMEASURED") {
    return { config, changed: false, lines: [`UNMEASURED: ${unset} — the active spec could not be read (${reading.why}), so neither was written; ${consequence}`] };
  }
  if (reading.kind === "many") {
    return {
      config,
      changed: false,
      lines: [
        `OWED: ${unset} in ${file} — ${reading.paths.length} specs declare board scope active (${reading.paths.join(", ")}), so scaffold cannot choose; ` +
          `set "engineSpec": "<one of those paths>" and "milestonePrefix": "<its prefix>" under "board" — ${consequence}`,
      ],
    };
  }
  const configured = typeof board.engineSpec === "string" ? board.engineSpec.trim().replace(/^\.\//, "") : null;
  if (specSet && configured !== reading.path) {
    // The configured spec is not the active one: filling the prefix from the
    // other spec would pair a path with a family that is not its own.
    return {
      config,
      changed: false,
      lines: [
        `OWED: ${unset} in ${file} — board.engineSpec is ${configured}, but the one spec declaring board scope active is ${reading.path} (prefix ${reading.prefix}); ` +
          `scaffold will not pair them. Set "milestonePrefix" under "board" to that spec's prefix, or opt ${configured} in — ${consequence}`,
      ],
    };
  }
  if (!specSet && prefixSet && String(board.milestonePrefix).trim() !== reading.prefix) {
    // The mirror case: a configured prefix that is not the active spec's own.
    return {
      config,
      changed: false,
      lines: [
        `OWED: ${unset} in ${file} — board.milestonePrefix is ${String(board.milestonePrefix).trim()}, but the one spec declaring board scope active is ${reading.path} (prefix ${reading.prefix}); ` +
          `scaffold will not pair them. Set "engineSpec" under "board" to the spec whose prefix that is — ${consequence}`,
      ],
    };
  }
  if (!rewrites) {
    return {
      config,
      changed: false,
      lines: [
        `OWED: ${unset} in ${file} — scaffold does not rewrite it; ${reading.path} is the one spec declaring board scope active, so add ` +
          `"engineSpec": "${reading.path}" and "milestonePrefix": "${reading.prefix}" under "board" — ${consequence}`,
      ],
    };
  }
  const added: Record<string, string> = {};
  if (!specSet) added.engineSpec = reading.path;
  if (!prefixSet) added.milestonePrefix = reading.prefix;
  return {
    config: { ...config, board: { ...board, ...added } },
    changed: true,
    lines: [
      `SET: ${unset} in ${file} — from ${reading.path}, the one spec declaring board scope active (${Object.entries(added)
        .map(([k, v]) => `${k} = "${v}"`)
        .join(", ")}); the generated adr-accepted.yml carries them`,
    ],
  };
}
