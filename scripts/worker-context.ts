#!/usr/bin/env bun
/**
 * What fills a rungate worker's context before its first tool call (#4266).
 *
 * A worker stops at 120k and hands off. It starts near 50k, so the share of
 * that rungate owns (`CLAUDE.md`, `AGENTS.md`, the `.claude/rules/*.md` files)
 * is the one part this repository can cut. This prints two readings and
 * never any content:
 *
 *   1. For a worktree: every rule file with its size, and either `always`
 *      (no `paths:` scope, so it loads at launch) or the `paths:` that load
 *      it. `CLAUDE.md` and `AGENTS.md` are always loaded.
 *   2. For a transcript (`--transcript <file.jsonl>`): the context size at
 *      its 1st, 10th and 30th turn, and its peak, read from each assistant
 *      message's token usage.
 *
 *   bun scripts/worker-context.ts [--root <dir>] [--transcript <file>]
 *
 * The token figure for a file is an ESTIMATE (bytes / BYTES_PER_TOKEN), taken
 * from the issue's own pairing of ~27 KB of always-loaded text with an 8k
 * gap between a rungate and a fleetglass worker. The transcript figures are
 * measured.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export const BYTES_PER_TOKEN = 3.4;
export const TURNS_REPORTED = [1, 10, 30] as const;

export interface RuleReading {
  /** Repo-relative path. */
  file: string;
  bytes: number;
  /** Empty means no `paths:` scope: the file loads at launch. */
  paths: string[];
  always: boolean;
}

export interface TurnReading {
  turn: number;
  /** null when the transcript has fewer turns than this. */
  context: number | null;
}

export interface UsageReading {
  turns: number;
  at: TurnReading[];
  peak: number | null;
}

/** The `paths:` list in a file's frontmatter; empty when it has none. */
export function pathsOf(text: string): string[] {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") return [];
  const out: string[] = [];
  let inPaths = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.trim() === "---") break;
    if (/^paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (inPaths) {
      const m = /^\s+-\s+["']?(.*?)["']?\s*$/.exec(line);
      if (m) {
        out.push(m[1] as string);
        continue;
      }
      inPaths = false;
    }
  }
  return out;
}

export function readRules(root: string): RuleReading[] {
  const out: RuleReading[] = [];
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const p = join(root, f);
    if (existsSync(p)) out.push({ file: f, bytes: statSync(p).size, paths: [], always: true });
  }
  const dir = join(root, ".claude", "rules");
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).filter(n => n.endsWith(".md")).sort()) {
      const p = join(dir, name);
      const paths = pathsOf(readFileSync(p, "utf8"));
      out.push({
        file: `.claude/rules/${name}`,
        bytes: statSync(p).size,
        paths,
        always: paths.length === 0,
      });
    }
  }
  return out;
}

export function alwaysBytes(rules: RuleReading[]): number {
  return rules.filter(r => r.always).reduce((n, r) => n + r.bytes, 0);
}

export function estimateTokens(bytes: number): number {
  return Math.round(bytes / BYTES_PER_TOKEN);
}

/**
 * Context per turn from a transcript's token usage. A turn is one assistant
 * message (a message split across several lines counts once, by id); a
 * sidechain (subagent) line is not the worker's own context. Only numbers are
 * read: no message content leaves this function.
 */
export function readUsage(jsonl: string): UsageReading {
  const seen = new Map<string, number>();
  const order: string[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let rec: any;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec?.type !== "assistant" || rec.isSidechain) continue;
    const u = rec.message?.usage;
    if (!u) continue;
    const ctx =
      (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    const id: string = rec.message?.id ?? rec.uuid ?? String(order.length);
    if (!seen.has(id)) order.push(id);
    seen.set(id, ctx);
  }
  const ctxs = order.map(id => seen.get(id) as number);
  return {
    turns: ctxs.length,
    at: TURNS_REPORTED.map(turn => ({ turn, context: ctxs[turn - 1] ?? null })),
    peak: ctxs.length ? Math.max(...ctxs) : null,
  };
}

export function formatRules(rules: RuleReading[]): string {
  const lines = ["file                                              bytes  est.tokens  loads"];
  for (const r of rules) {
    const loads = r.always ? "always" : `paths: ${r.paths.join(", ")}`;
    lines.push(
      `${r.file.padEnd(48)} ${String(r.bytes).padStart(6)}  ${String(estimateTokens(r.bytes)).padStart(10)}  ${loads}`,
    );
  }
  const a = alwaysBytes(rules);
  const s = rules.filter(r => !r.always).reduce((n, r) => n + r.bytes, 0);
  lines.push(`always-loaded: ${a} bytes, ~${estimateTokens(a)} tokens (estimate)`);
  lines.push(`path-scoped:   ${s} bytes, ~${estimateTokens(s)} tokens (estimate), loaded as paths are touched`);
  return lines.join("\n");
}

export function formatUsage(u: UsageReading): string {
  const cells = u.at.map(t => `turn ${t.turn}: ${t.context ?? "n/a"}`);
  return `${cells.join("  ")}  peak: ${u.peak ?? "n/a"}  (${u.turns} turns, tokens, measured)`;
}

function arg(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const root = resolve(arg(argv, "--root") ?? ".");
  const transcript = arg(argv, "--transcript");
  console.log(formatRules(readRules(root)));
  if (transcript) {
    if (!existsSync(transcript)) {
      console.error(`transcript not found: ${transcript}`);
      process.exit(2);
    }
    console.log(formatUsage(readUsage(readFileSync(transcript, "utf8"))));
  }
}
