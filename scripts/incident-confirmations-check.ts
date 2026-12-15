#!/usr/bin/env bun
/**
 * #4558, CRC-M1 ("Incidents are an eval"): re-read each confirmation commit
 * live from GitHub and compare it with `evals/incident-cases/confirmations.json`.
 *
 * `confirmationProblems` (lib/incident-cases.ts) proves a person wrote a row's
 * `confirmedBy` from `authorLogin` and `verified`, and both come from that
 * file, which an agent can write. This step asks GitHub again, at CI time,
 * with the same `gh api repos/<repo>/commits/<sha>` reading the record's
 * `readWith` names, and fails when `authorLogin`, `committerLogin`, `verified`
 * or `reason` differ, or when the commit sha does.
 *
 * A read that fails, comes back empty or cannot be parsed is UNMEASURED and
 * exits non-zero: a failed read is a refusal, never a pass. So is a file with
 * no records, because nothing was compared. GitHub is read with `gh`; nothing
 * is written.
 *
 * Exit: 0 every record matches; {@link DRIFT_EXIT} a field differs;
 * {@link UNMEASURED_EXIT} something could not be read.
 *
 * This file imports nothing relative, so a mutant copy of it loads anywhere.
 */
import { readFileSync } from "fs";
import { join } from "path";

export const DRIFT_EXIT = 1;
export const UNMEASURED_EXIT = 2;

const CONFIRMATIONS_PATH = "evals/incident-cases/confirmations.json";
const CASES_PATH = "evals/incident-cases/cases.json";
const REPO = "hornjason/rungate";
/** The same reading `readWith` in confirmations.json names, kept here so an edited file cannot change the question. */
const COMMIT_JQ = "{commit: .sha, authorLogin: .author.login, committerLogin: .committer.login, verified: .commit.verification.verified, reason: .commit.verification.reason}";

export const FIELDS = ["commit", "authorLogin", "committerLogin", "verified", "reason"] as const;

export interface Reading {
  commit: string;
  authorLogin: string | null;
  committerLogin: string | null;
  verified: boolean;
  reason: string;
  causedBy?: number;
  fixedBy?: number;
  confirmedBy?: string;
}

/** Runs `gh <args>` and returns stdout, or throws. */
export type Run = (args: string[]) => string;

export function liveRun(args: string[]): string {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  delete env.GH_TOKEN; // gh falls back to GITHUB_TOKEN, the job's own read-only token
  const p = Bun.spawnSync(["gh", ...args], { env });
  if (p.exitCode !== 0) throw new Error(new TextDecoder().decode(p.stderr).trim().slice(0, 300) || `gh exited ${p.exitCode}`);
  return new TextDecoder().decode(p.stdout);
}

/** GitHub's reading of one commit, or null when it could not be read as a record. */
export function readLive(sha: string, run: Run): Reading | null {
  let o: unknown;
  try {
    o = JSON.parse(run(["api", `repos/${REPO}/commits/${sha}`, "--jq", COMMIT_JQ]));
  } catch {
    return null;
  }
  if (typeof o !== "object" || o === null) return null;
  const r = o as Record<string, unknown>;
  if (typeof r.commit !== "string") return null;
  const login = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return { commit: r.commit, authorLogin: login(r.authorLogin), committerLogin: login(r.committerLogin), verified: r.verified === true, reason: typeof r.reason === "string" ? r.reason : "" };
}

/**
 * One line per field of each record that differs from GitHub's reading of its
 * commit. A record `live` returns null for gets one `UNMEASURED` line.
 */
export function confirmationDrift(recorded: readonly Reading[], live: (sha: string) => Reading | null): string[] {
  const out: string[] = [];
  for (const rec of recorded) {
    const now = live(rec.commit);
    if (now === null) {
      out.push(`UNMEASURED: commit ${rec.commit} could not be read from GitHub`);
      continue;
    }
    for (const f of FIELDS) {
      if (rec[f] !== now[f]) out.push(`commit ${rec.commit.slice(0, 8)}: ${f} is ${JSON.stringify(rec[f])} in ${CONFIRMATIONS_PATH} but GitHub says ${JSON.stringify(now[f])}`);
    }
  }
  return out;
}

/**
 * What `confirmedBy` said for the row `causedBy`/`fixedBy` in `cases.json` at
 * `ref`: a string, null, or `undefined` when the row is absent. Throws when
 * GitHub's reply cannot be read as the set.
 */
export function confirmedByAt(ref: string, causedBy: number, fixedBy: number, run: Run): string | null | undefined {
  const text = run(["api", `repos/${REPO}/contents/${CASES_PATH}?ref=${ref}`, "-H", "Accept: application/vnd.github.raw"]);
  const cases = (JSON.parse(text) as { cases?: unknown }).cases;
  if (!Array.isArray(cases)) throw new Error("no `cases` array");
  const hit = cases.find((c): c is Record<string, unknown> => typeof c === "object" && c !== null && (c as Record<string, unknown>).causedBy === causedBy && (c as Record<string, unknown>).fixedBy === fixedBy);
  if (hit === undefined) return undefined;
  return typeof hit.confirmedBy === "string" ? hit.confirmedBy : null;
}

/**
 * One line per record whose commit did not write the `confirmedBy` it names
 * (#4669): the row must read that value at the commit and something else at
 * its first parent. A verified commit by the same person that touched other
 * lines proves nothing about this row. A read that fails is an `UNMEASURED` line.
 */
export function confirmationWriteProblems(recorded: readonly Reading[], run: Run): string[] {
  const out: string[] = [];
  for (const rec of recorded) {
    const at = rec.commit.slice(0, 8);
    if (typeof rec.confirmedBy !== "string" || typeof rec.causedBy !== "number" || typeof rec.fixedBy !== "number") {
      out.push(`commit ${at}: the record names no causedBy, fixedBy and confirmedBy, so what the commit wrote cannot be compared`);
      continue;
    }
    let after: string | null | undefined;
    let before: string | null | undefined;
    try {
      const parent = run(["api", `repos/${REPO}/commits/${rec.commit}`, "--jq", "if (.parents | length) == 1 then .parents[0].sha else \"not one parent\" end"]).trim();
      if (!/^[0-9a-f]{40}$/.test(parent)) throw new Error("not exactly one parent");
      after = confirmedByAt(rec.commit, rec.causedBy, rec.fixedBy, run);
      before = confirmedByAt(parent, rec.causedBy, rec.fixedBy, run);
    } catch {
      out.push(`UNMEASURED: ${CASES_PATH} could not be read at commit ${at} and its parent`);
      continue;
    }
    if (after !== rec.confirmedBy) out.push(`commit ${at}: row ${rec.causedBy}/${rec.fixedBy} reads confirmedBy ${JSON.stringify(after ?? null)} at that commit, not ${JSON.stringify(rec.confirmedBy)}`);
    else if (before === after) out.push(`commit ${at}: row ${rec.causedBy}/${rec.fixedBy} already read confirmedBy ${JSON.stringify(after)} at its parent, so this commit did not write it`);
  }
  return out;
}

export function main(argv: string[] = [], root: string = process.cwd(), run: Run = liveRun): number {
  const i = argv.indexOf("--project-root");
  const base = i === -1 ? root : (argv[i + 1] ?? "");
  let recorded: Reading[];
  try {
    const parsed = JSON.parse(readFileSync(join(base, CONFIRMATIONS_PATH), "utf-8")) as { confirmations?: unknown };
    if (!Array.isArray(parsed.confirmations)) throw new Error("no `confirmations` array");
    recorded = parsed.confirmations as Reading[];
    if (recorded.some(r => typeof r !== "object" || r === null || typeof r.commit !== "string" || !/^[0-9a-f]{40}$/.test(r.commit))) throw new Error("a record has no full 40-character commit sha");
  } catch (e) {
    console.error(`incident-confirmations-check: UNMEASURED — ${CONFIRMATIONS_PATH} could not be read (${(e as Error).message}). Nothing was compared.`);
    return UNMEASURED_EXIT;
  }
  if (recorded.length === 0) {
    console.error(`incident-confirmations-check: UNMEASURED — ${CONFIRMATIONS_PATH} holds no records. Nothing was compared.`);
    return UNMEASURED_EXIT;
  }
  const problems = [...confirmationDrift(recorded, sha => readLive(sha, run)), ...confirmationWriteProblems(recorded, run)];
  if (problems.length === 0) {
    console.log(`incident-confirmations-check: ${recorded.length} record(s) match GitHub's live reading.`);
    return 0;
  }
  for (const p of problems) console.error(`incident-confirmations-check: ${p}`);
  return problems.some(p => p.startsWith("UNMEASURED")) ? UNMEASURED_EXIT : DRIFT_EXIT;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
