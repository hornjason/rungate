/**
 * Setup step 10: Claude Code trust for the repository folder — ADR-047, SC-2848.
 *
 * A lane's session cannot start unattended in a folder Claude Code has not
 * been told to trust: it stops on a prompt no one answers. Trust is kept per
 * machine, in Claude Code's own record of accepted folders (`projects[<path>]
 * .hasTrustDialogAccepted` in `.claude.json`), so setup can read it only for the
 * machine it runs on. Rungate does not know which machines run a lane (that is
 * the fleet manager's, ADR-047 decision 6), so for every other machine the step
 * prints the command and says it was not read: it never reports another
 * machine's trust as done.
 */
import { existsSync, readFileSync, realpathSync } from "fs";
import { dirname, join, resolve } from "path";

import type { Reading } from "./human-steps";

export interface TrustReading {
  /** Claude Code's record of accepted folders that was read. */
  file: string;
  /** The folder whose record says accepted (the repository folder or a parent of it), or null. */
  acceptedAt: string | null;
  /** `CLAUDE_CONFIG_DIR` when it moved the record; the printed command must run under it, or it writes trust to a file setup does not read. */
  configDir: string | null;
}

/** The one command that gives Claude Code trust for `root` on the machine it is run on. */
export function trustCommand(root: string, configDir: string | null = null): string {
  const env = configDir ? `CLAUDE_CONFIG_DIR=${shellQuote(configDir)} ` : "";
  return `cd ${shellQuote(resolve(root))} && ${env}claude   # answer yes to "trust this folder", then exit`;
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Where Claude Code keeps the record: `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`. */
export function claudeRecordPath(home: string, env: Record<string, string | undefined>): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir ? join(dir, ".claude.json") : join(home, ".claude.json");
}

function folderAndParents(root: string): string[] {
  const out: string[] = [];
  const starts = [resolve(root)];
  try {
    const real = realpathSync(root);
    if (!starts.includes(real)) starts.push(real);
  } catch {
    // a folder that cannot be resolved is still looked up by the path it was given
  }
  for (const start of starts) {
    for (let d = start; ; d = dirname(d)) {
      if (!out.includes(d)) out.push(d);
      if (dirname(d) === d) break;
    }
  }
  return out;
}

/**
 * Read this machine's trust of `root` from Claude Code's record. A record that
 * is absent, unreadable or not the shape Claude Code writes is UNMEASURED with
 * the reason, never "not trusted": nothing was read.
 */
export function readTrust(root: string, home: string, env: Record<string, string | undefined>): Reading<TrustReading> {
  const file = claudeRecordPath(home, env);
  const configDir = env.CLAUDE_CONFIG_DIR || null;
  if (!existsSync(file)) {
    return { kind: "UNMEASURED", why: `Claude Code's record of accepted folders, ${file}, does not exist (Claude Code has not run on this machine, or keeps it elsewhere)` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"));
  } catch (e) {
    return { kind: "UNMEASURED", why: `Claude Code's record ${file} could not be read as JSON (${(e as Error).message})` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "UNMEASURED", why: `Claude Code's record ${file} is not a JSON object` };
  }
  const projects = (parsed as { projects?: unknown }).projects;
  if (projects === undefined) return { kind: "READ", value: { file, acceptedAt: null, configDir } };
  if (typeof projects !== "object" || projects === null || Array.isArray(projects)) {
    return { kind: "UNMEASURED", why: `Claude Code's record ${file} has a "projects" that is not an object` };
  }
  for (const folder of folderAndParents(root)) {
    const entry = (projects as Record<string, unknown>)[folder];
    if (typeof entry === "object" && entry !== null && (entry as { hasTrustDialogAccepted?: unknown }).hasTrustDialogAccepted === true) {
      return { kind: "READ", value: { file, acceptedAt: folder, configDir } };
    }
  }
  return { kind: "READ", value: { file, acceptedAt: null, configDir } };
}

/** The step's state: this machine's reading, and the command for every other machine, never read. */
export function trustState(
  trust: Reading<TrustReading>,
  root: string,
  configDir: string | null = null,
): { kind: "MET"; detail: string; unread: string } | { kind: "OWED"; command: string } | { kind: "UNMEASURED"; why: string } {
  if (trust.kind === "UNMEASURED") {
    return { kind: "UNMEASURED", why: `${trust.why}; on each machine that runs a lane run: ${trustCommand(root, configDir)}` };
  }
  const command = trustCommand(root, trust.value.configDir);
  if (trust.value.acceptedAt === null) {
    return { kind: "OWED", command: `${command}   # on this machine, and on each other machine that runs a lane` };
  }
  return {
    kind: "MET",
    detail: `this machine trusts ${trust.value.acceptedAt} (read from ${trust.value.file}); no other machine was read, so on each other machine that runs a lane run: ${command}`,
    unread: "Claude Code trust on every other machine that runs a lane",
  };
}
