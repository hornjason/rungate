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
 * It also reads the row itself (#4688): the commit must have written the row's
 * `confirmedBy`; the record's incident, where and fixKind must be what the row
 * read at that commit; and the row's last writer on main (or this tree, when
 * it changes the value) must be that commit, or a later one that restores the
 * recorded value and touches nothing but that row's `confirmedBy`. "This tree"
 * is judged against the PR's merge base with main, not main's tip, and "touches
 * nothing but" compares the whole parsed file, top-level keys included (#4779).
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
  incident?: string;
  where?: string[];
  fixKind?: string;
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

type Row = Record<string, unknown>;

/** Sorted-key JSON, so two readings of the same value compare equal whatever their key order. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    const o = v as Row;
    return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canon(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** The whole parsed `cases.json`: its `cases` list and every other top-level key (#4779). */
export type CasesDoc = Row & { cases: unknown[] };

/** Reads `text` as a `cases.json` document. Throws when it is not an object with a `cases` array. */
function parseDoc(text: string): CasesDoc {
  const doc: unknown = JSON.parse(text);
  if (typeof doc !== "object" || doc === null || Array.isArray(doc) || !Array.isArray((doc as Row).cases)) throw new Error("no `cases` array");
  return doc as CasesDoc;
}

/** `cases.json` at `ref` as GitHub holds it, whole. Throws when the reply cannot be read as the set. */
function casesAtRef(ref: string, run: Run): CasesDoc {
  return parseDoc(run(["api", `repos/${REPO}/contents/${CASES_PATH}?ref=${ref}`, "-H", "Accept: application/vnd.github.raw"]));
}

const rowsOf = (doc: CasesDoc): Row[] => doc.cases.filter((c): c is Row => typeof c === "object" && c !== null);
const rowOf = (doc: CasesDoc, causedBy: number, fixedBy: number): Row | undefined => rowsOf(doc).find(c => c.causedBy === causedBy && c.fixedBy === fixedBy);

/** The commit `head` and main last shared, as GitHub's compare reads it: the PR's merge base (#4779). Throws unless it is a full sha. */
function mergeBaseOf(head: string, run: Run): string {
  const sha = run(["api", `repos/${REPO}/compare/main...${head}`, "--jq", ".merge_base_commit.sha"]).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`no merge base for ${head.slice(0, 8)}`);
  return sha;
}
/** A row's `confirmedBy`: a string, null, or `undefined` when the row is absent. */
const confirmedOf = (row: Row | undefined): string | null | undefined => (row === undefined ? undefined : typeof row.confirmedBy === "string" ? row.confirmedBy : null);

/**
 * True when `before` and `after` are the same whole document, every top-level
 * key and every entry of `cases` included, once this row's `confirmedBy` is set
 * aside (#4779).
 */
function onlyConfirmedByChanged(before: CasesDoc, after: CasesDoc, causedBy: number, fixedBy: number): boolean {
  const strip = (doc: CasesDoc): string => canon({ ...doc, cases: doc.cases.map(c => (typeof c === "object" && c !== null && (c as Row).causedBy === causedBy && (c as Row).fixedBy === fixedBy ? { ...(c as Row), confirmedBy: null } : c)) });
  return strip(before) === strip(after);
}

interface Writer { label: string; sha: string | null; before: CasesDoc; after: CasesDoc }

/**
 * Who wrote the row's `confirmedBy` as it stands (#4688): this tree when its
 * value differs from the PR's merge base with main (#4779: not main's tip, which
 * an unrelated later change moves), else the newest commit on main, from that
 * merge base back, whose reading of the row's `confirmedBy` differs from its
 * parent's. Throws when the merge base or the history cannot be read, a commit
 * in it has no single parent, or no commit in the newest 100 wrote the row.
 */
function lastWriter(causedBy: number, fixedBy: number, run: Run, tree: CasesDoc, head: string): Writer {
  const mergeBase = mergeBaseOf(head, run);
  const atBase = casesAtRef(mergeBase, run);
  if (confirmedOf(rowOf(tree, causedBy, fixedBy)) !== confirmedOf(rowOf(atBase, causedBy, fixedBy))) return { label: "this tree", sha: null, before: atBase, after: tree };
  const jq = "[.[] | {sha: .sha, parent: (if (.[\"parents\"] | length) == 1 then .[\"parents\"][0].sha else null end)}]";
  const list = JSON.parse(run(["api", `repos/${REPO}/commits?sha=${mergeBase}&path=${CASES_PATH}&per_page=100`, "--jq", jq])) as { sha: string; parent: string | null }[];
  if (!Array.isArray(list)) throw new Error("the history is not a list");
  for (const c of list) {
    if (typeof c.sha !== "string" || typeof c.parent !== "string") throw new Error(`commit ${String(c.sha).slice(0, 8)} has no single parent`);
    const after = casesAtRef(c.sha, run);
    const before = casesAtRef(c.parent, run);
    if (confirmedOf(rowOf(after, causedBy, fixedBy)) !== confirmedOf(rowOf(before, causedBy, fixedBy))) return { label: `commit ${c.sha.slice(0, 8)}`, sha: c.sha, before, after };
  }
  throw new Error("no commit among the newest 100 that touched the file wrote the row");
}

/**
 * One line per record the live row does not stand on (#4669, #4688). Each
 * record's commit must have written the row's `confirmedBy` (it reads the value
 * there and something else at its first parent); the record's incident, where
 * and fixKind must be the row's at that commit; and the row's `confirmedBy` now
 * must have been last written by that commit, or by a later one that restores
 * the recorded value and changes nothing else (Jason, 2026-12-15, #4688). A
 * read that fails is an `UNMEASURED` line.
 */
export function confirmationWriteProblems(recorded: readonly Reading[], run: Run, tree: CasesDoc, head: string): string[] {
  const out: string[] = [];
  for (const rec of recorded) {
    const at = rec.commit.slice(0, 8);
    if (typeof rec.confirmedBy !== "string" || typeof rec.causedBy !== "number" || typeof rec.fixedBy !== "number") {
      out.push(`commit ${at}: the record names no causedBy, fixedBy and confirmedBy, so what the commit wrote cannot be compared`);
      continue;
    }
    if (rec.incident === undefined || rec.where === undefined || rec.fixKind === undefined) {
      out.push(`commit ${at}: the record names no incident, where and fixKind, so what the person confirmed cannot be compared`);
      continue;
    }
    const id = `${rec.causedBy}/${rec.fixedBy}`;
    let row: Row | undefined;
    let before: string | null | undefined;
    try {
      const parent = run(["api", `repos/${REPO}/commits/${rec.commit}`, "--jq", "if (.parents | length) == 1 then .parents[0].sha else \"not one parent\" end"]).trim();
      if (!/^[0-9a-f]{40}$/.test(parent)) throw new Error("not exactly one parent");
      row = rowOf(casesAtRef(rec.commit, run), rec.causedBy, rec.fixedBy);
      before = confirmedOf(rowOf(casesAtRef(parent, run), rec.causedBy, rec.fixedBy));
    } catch {
      out.push(`UNMEASURED: ${CASES_PATH} could not be read at commit ${at} and its parent`);
      continue;
    }
    const after = confirmedOf(row);
    if (after !== rec.confirmedBy) {
      out.push(`commit ${at}: row ${id} reads confirmedBy ${JSON.stringify(after ?? null)} at that commit, not ${JSON.stringify(rec.confirmedBy)}`);
      continue;
    }
    if (before === after) {
      out.push(`commit ${at}: row ${id} already read confirmedBy ${JSON.stringify(after)} at its parent, so this commit did not write it`);
      continue;
    }
    let contentBad = false;
    for (const f of ["incident", "where", "fixKind"] as const) {
      if (canon(rec[f]) !== canon(row?.[f])) {
        out.push(`commit ${at}: the record says the person confirmed ${f} ${canon(rec[f])}, but the row read ${canon(row?.[f])} at that commit`);
        contentBad = true;
      }
    }
    if (contentBad) continue;
    let writer: Writer;
    try {
      writer = lastWriter(rec.causedBy, rec.fixedBy, run, tree, head);
    } catch (e) {
      out.push(`UNMEASURED: the last writer of row ${id}'s confirmedBy on main could not be found (${(e as Error).message.slice(0, 200)})`);
      continue;
    }
    if (writer.sha === rec.commit) {
      // The recorded commit is still the last writer of confirmedBy, but a later
      // edit may have changed what the person confirmed: compare the tree's row.
      const now = rowOf(tree, rec.causedBy, rec.fixedBy);
      for (const f of ["incident", "where", "fixKind"] as const) {
        if (canon(rec[f]) !== canon(now?.[f])) out.push(`row ${id}: the record says the person confirmed ${f} ${canon(rec[f])}, but this tree's row reads ${canon(now?.[f])}`);
      }
      continue;
    }
    const value = confirmedOf(rowOf(writer.after, rec.causedBy, rec.fixedBy));
    const prefix = `row ${id}'s confirmedBy was last written by ${writer.label}, not by the confirmation commit ${at}`;
    if (value !== rec.confirmedBy) out.push(`${prefix}, and it sets ${JSON.stringify(value ?? null)}, not the recorded ${JSON.stringify(rec.confirmedBy)}`);
    else if (!onlyConfirmedByChanged(writer.before, writer.after, rec.causedBy, rec.fixedBy)) out.push(`${prefix}, and it changes more than that row's confirmedBy, so it is not a re-application of the confirmation`);
  }
  return out;
}

/**
 * The commit the tree is at: `--head <sha>`, else the job's GITHUB_SHA, else
 * `git rev-parse HEAD` in `base`; null when none is a full sha, or git cannot
 * run. On a pull_request job GITHUB_SHA is the merge commit, whose merge base
 * with main is main's tip when it was made, so the merge-base read matters most
 * for a head-only checkout; either way the tree is judged against the sha GitHub
 * names, never a later tip.
 */
function headSha(argv: readonly string[], base: string): string | null {
  const i = argv.indexOf("--head");
  let sha = i === -1 ? process.env.GITHUB_SHA : argv[i + 1];
  if (i !== -1 && sha === undefined) return null; // `--head` with no value is a refusal, not a fall-through
  if (sha === undefined) {
    try {
      sha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: base }).stdout.toString();
    } catch {
      return null;
    }
  }
  sha = sha.trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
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
  let tree: CasesDoc;
  try {
    tree = parseDoc(readFileSync(join(base, CASES_PATH), "utf-8"));
  } catch (e) {
    console.error(`incident-confirmations-check: UNMEASURED — ${CASES_PATH} could not be read (${(e as Error).message}). The row's last writer cannot be judged.`);
    return UNMEASURED_EXIT;
  }
  const head = headSha(argv, base);
  if (head === null) {
    console.error("incident-confirmations-check: UNMEASURED — no commit to judge the tree at (--head, GITHUB_SHA, or a git checkout). The PR's merge base cannot be found.");
    return UNMEASURED_EXIT;
  }
  const problems = [...confirmationDrift(recorded, sha => readLive(sha, run)), ...confirmationWriteProblems(recorded, run, tree, head)];
  if (problems.length === 0) {
    console.log(`incident-confirmations-check: ${recorded.length} record(s) match GitHub's live reading.`);
    return 0;
  }
  for (const p of problems) console.error(`incident-confirmations-check: ${p}`);
  return problems.some(p => p.startsWith("UNMEASURED")) ? UNMEASURED_EXIT : DRIFT_EXIT;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
