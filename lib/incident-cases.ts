/**
 * The incident case set (#1658): what it may be scored as, and which past
 * incidents could become rows.
 *
 * `evals/incident-cases/cases.json` holds one row per incident: the pull
 * request that caused it, what broke, where the bug lived, the pull request
 * that fixed it forward or reverted it, and who confirmed it. Its README
 * says what counts as an incident here and how a row gets confirmed.
 *
 * ## An empty set is UNMEASURED, never a pass
 *
 * Only a row a person confirmed may be scored. A set with none is
 * `UNMEASURED` whether it holds zero rows or fifty, because scoring a
 * reviewer against cases nobody has checked measures the agent that wrote
 * them. A row with a missing or malformed field refuses the WHOLE set: a
 * reading that silently drops a row is a smaller set that looks complete.
 * So does one incident entered twice, which would be a larger set that
 * looks complete: the scorer would count the repeated case twice.
 *
 * ## The candidates are a population, not a list
 *
 * `incidentCandidates` turns what the candidate script read into rows a
 * person could confirm, and says what was searched and how many of each
 * kind were found. When nothing is found it answers `EMPTY` with the same
 * counts, so an empty search can be told from one that never looked.
 *
 * Node built-ins only, and no relative imports: `lib/` is published, and the
 * reader takes the root from its caller rather than finding one from this
 * file's location.
 */
import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";
import { resolveRepoSlug } from "./branch-cleanup.ts";

/** Where the set lives, relative to a project root. */
export const INCIDENT_CASES_PATH = "evals/incident-cases/cases.json";

/** How an incident was undone. */
export const FIX_KINDS = ["fix-forward", "revert"] as const;
export type FixKind = (typeof FIX_KINDS)[number];

export interface IncidentCase {
  /** The pull request that introduced the defect. */
  causedBy: number;
  /** What broke, in a sentence. */
  incident: string;
  /** The files the bug lived in. */
  where: string[];
  /** The pull request that fixed it forward or reverted the cause. */
  fixedBy: number;
  fixKind: FixKind;
  /**
   * The issue this row records (#3237). Optional: a row without one keeps
   * its meaning, which is "the incident whose fix is {@link fixedBy}".
   * A fix-forward candidate is an issue, and one pull request may close
   * several, so a row naming the issue holds that issue alone; a row naming
   * none still holds by its fixing pull request, as before.
   */
  issue?: number;
  /** The person who confirmed the case. `null` until one has. */
  confirmedBy: string | null;
}

export type IncidentCaseReading =
  | { reading: "REFUSED"; problems: string[] }
  /** Readable, and nothing may be scored yet: no row is confirmed, or (with `why`) the records that prove them were not read. */
  | {
      reading: "UNMEASURED";
      rows: IncidentCase[];
      confirmed: IncidentCase[];
      /** Why, when it is not "no row is confirmed": the confirmations could not be read at all (#4559). */
      why?: string;
    }
  | { reading: "MEASURED"; rows: IncidentCase[]; confirmed: IncidentCase[] };

const isPrNumber = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Every problem with one row, by field. An empty list is a valid row. */
function rowProblems(raw: unknown, at: number): string[] {
  const name = `row ${at}`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [`${name} is not an object`];
  const r = raw as Record<string, unknown>;
  const out: string[] = [];
  if (!isPrNumber(r.causedBy)) out.push(`${name}: causedBy must be the number of the pull request that caused it`);
  if (!isText(r.incident)) out.push(`${name}: incident must say what broke`);
  if (!Array.isArray(r.where) || r.where.length === 0 || !r.where.every(isText)) {
    out.push(`${name}: where must list the files the bug lived in`);
  }
  if (!isPrNumber(r.fixedBy)) out.push(`${name}: fixedBy must be the number of the fixing or reverting pull request`);
  if (!FIX_KINDS.includes(r.fixKind as FixKind)) out.push(`${name}: fixKind must be one of ${FIX_KINDS.join(", ")}`);
  // Optional, but a present one must name an issue: `issue: null` or `0` is
  // a row claiming to record an issue and naming none (#3237).
  if ("issue" in r && !isPrNumber(r.issue)) {
    out.push(`${name}: issue must be the number of the issue it records, or absent`);
  }
  // Present and null is a statement: nobody has confirmed it yet. Absent
  // (undefined) is not, and neither is a blank, which names no person.
  if (r.confirmedBy !== null && !isText(r.confirmedBy)) {
    out.push(`${name}: confirmedBy must be the confirming person, or null until one has`);
  }
  return out;
}

/**
 * One problem per incident entered more than once, naming every row that
 * holds it. An incident is one causing pull request undone by one fixing
 * one, so `causedBy` and `fixedBy` together identify it whatever the other
 * fields say. One cause fixed by two pull requests, or one fix for two
 * causes, is two incidents. The scorer counts every confirmed row and
 * compares case lists with their multiplicity, so a repeated row would
 * weight its case double (#3230). It runs only on a set whose rows all
 * passed `rowProblems`: a malformed row has no pair to compare, so a set
 * holding both names the malformed row first and the repeat once it is
 * fixed.
 */
function duplicateProblems(rows: IncidentCase[]): string[] {
  const at = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const key = `${r.causedBy}:${r.fixedBy}`;
    at.set(key, [...(at.get(key) ?? []), i + 1]);
  });
  const out: string[] = [];
  for (const [key, where] of at) {
    if (where.length < 2) continue;
    const [causedBy, fixedBy] = key.split(":");
    const named = `${where.slice(0, -1).join(", ")} and ${where[where.length - 1]}`;
    out.push(`rows ${named} are one incident, #${causedBy} fixed by #${fixedBy}: a case entered more than once is scored more than once`);
  }
  return out;
}

// ── Who confirmed (#4087) ─────────────────────────────────────────────────
//
// `confirmedBy` is a string, and a string is whatever its writer typed: the
// tree cannot show who wrote it, and a squash merge replaces the commit's
// author with the pull request's opener. So the proof is GitHub's reading of
// the commit that wrote the line, recorded in `confirmations.json` with the
// command that re-reads it. GitHub reports `verified: true` only for a commit
// it signed or whose signature it checked, so an agent running
// `git -c user.name=... commit` cannot produce one authored by a person.

/** The people allowed to confirm a case, by GitHub login. */
export const CONFIRMERS: readonly string[] = ["hornjason"];

export const CONFIRMATIONS_PATH = "evals/incident-cases/confirmations.json";

/** What GitHub said about the commit that wrote one row's `confirmedBy`. */
export interface ConfirmationRecord {
  causedBy: number;
  /** With `causedBy`, the incident the record proves: one cause fixed twice is two incidents. */
  fixedBy: number;
  /** What the commit wrote into this row's `confirmedBy`. A record proves a row only when this is the row's own value, so an unrelated verified commit by the same person proves nothing (#4669). */
  confirmedBy: string;
  /** The row's incident, where and fixKind as the person confirmed them (#4688). A record proves a row only while the row still reads these, so a row reworded after confirmation proves nothing. */
  incident: string;
  where: string[];
  fixKind: string;
  commit: string;
  authorLogin: string | null;
  committerLogin: string | null;
  verified: boolean;
  reason: string;
}

/** The fields of a row, besides who confirmed it, that a record binds (#4688). */
export const CONFIRMED_CONTENT = ["incident", "where", "fixKind"] as const;

/** An account an agent runs as: a GitHub App (`x[bot]`) or a `-bot` user. */
export const isAgentLogin = (login: string): boolean => /\[bot\]$|-bot$/i.test(login);

/** `gh api` for one commit, as the fields the record keeps. */
export const COMMIT_JQ = "{commit: .sha, authorLogin: .author.login, committerLogin: .committer.login, verified: .commit.verification.verified, reason: .commit.verification.reason}";

/**
 * The `owner/name` the confirmation records are read from: the project's own `origin`
 * remote, never a literal (#5151). `null` when it cannot be read, and a caller treats that
 * as no record.
 */
export function confirmationRepo(root: string): string | null {
  return resolveRepoSlug({ projectRoot: root }).slug;
}

/**
 * Read one commit's record through `run`, which returns `gh api`'s stdout or throws.
 * `repo` is `owner/name`; a blank one reads nothing and returns `null`, since a guessed
 * repository would confirm a case against another project's commit.
 */
export function readConfirmationRecord(
  causedBy: number,
  fixedBy: number,
  confirmedBy: string,
  sha: string,
  run: (args: string[]) => string,
  repo: string | null,
): Omit<ConfirmationRecord, (typeof CONFIRMED_CONTENT)[number]> | null {
  if (repo === null || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(run(["api", `repos/${repo}/commits/${sha}`, "--jq", COMMIT_JQ]));
  } catch {
    return null;
  }
  const o = raw as Record<string, unknown> | null;
  if (typeof o !== "object" || o === null || typeof o.commit !== "string") return null;
  const login = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return {
    causedBy,
    fixedBy,
    confirmedBy,
    commit: o.commit,
    authorLogin: login(o.authorLogin),
    committerLogin: login(o.committerLogin),
    verified: o.verified === true,
    reason: typeof o.reason === "string" ? o.reason : "",
  };
}


// ── Who last wrote the row (#4776) ────────────────────────────────────────
//
// A record proves that SOME commit wrote this value. It does not prove the
// commit that wrote the row as it stands now is that one: a later commit can
// rewrite the row, and the record still names the value. So the scorer reads
// the row's last writer too and binds the two. Jason's rule (2026-12-15,
// the project's issue 4688, comment 7742418938):
// the record's own commit, or a later writer of the same value whose diff
// touches only that row. No author is read here: the record carries it.

/** The commit that last changed one row's `confirmedBy`, and what it wrote. */
export interface RowWriter {
  causedBy: number;
  fixedBy: number;
  /** The commit, or `null` for an edit not yet committed. */
  commit: string | null;
  /** The value that commit left in the row. */
  confirmedBy: string | null;
  /** Its diff of the case file changed nothing but this row's `confirmedBy`. */
  onlyThisRow: boolean;
}

/** The last writers, or why they cannot be had. `unmeasured` marks history that is not there to read (no repository, a shallow cut). */
export type RowWriters = RowWriter[] | { problem: string; unmeasured?: boolean };

type JsonRow = Record<string, unknown>;

/** Sorted-key JSON, so two readings of one value compare equal whatever their key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    const o = v as JsonRow;
    return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

function parseSet(text: string): JsonRow[] {
  const cases = (JSON.parse(text) as { cases?: unknown } | null)?.cases;
  if (!Array.isArray(cases)) throw new Error("no `cases` array");
  return cases.filter((c): c is JsonRow => typeof c === "object" && c !== null);
}

const findRow = (set: readonly JsonRow[], causedBy: number, fixedBy: number): JsonRow | undefined => set.find(c => c.causedBy === causedBy && c.fixedBy === fixedBy);
const valueOf = (r: JsonRow | undefined): string | null => (r !== undefined && typeof r.confirmedBy === "string" ? r.confirmedBy : null);

/** The same set once this row's `confirmedBy` is set aside: equal, and the write touched nothing else (a dropped row or a top-level key counts). */
function otherwiseSame(before: string, after: string, causedBy: number, fixedBy: number): boolean {
  const strip = (text: string): string => {
    const o = JSON.parse(text) as JsonRow;
    const cases = Array.isArray(o.cases) ? o.cases.map(c => (typeof c === "object" && c !== null && (c as JsonRow).causedBy === causedBy && (c as JsonRow).fixedBy === fixedBy ? { ...(c as JsonRow), confirmedBy: null } : c)) : o.cases;
    return canonical({ ...o, cases });
  };
  return strip(before) === strip(after);
}

/** How many commits of the case file's history are read for one row before it is called unfound. */
const WRITER_HISTORY = 100;

/**
 * The last writer of each row's `confirmedBy`, from the local git history of
 * the case file: the working tree when its value differs from HEAD's, else the
 * newest commit that changed it. Never an empty list for a row it could not
 * read: a missing repository, a shallow cut, a merge commit in the way or a row
 * older than the newest {@link WRITER_HISTORY} commits is a `problem`.
 */
export function gitRowWriters(root: string, rows: readonly IncidentCase[], ref?: string, onGit?: (args: string[]) => void): RowWriters {
  if (rows.length === 0) return [];
  // At a pinned `ref` (#4796) there is no working tree to compare: the set is the commit's, and history is read from it.
  const tip = ref ?? "HEAD";
  const git = (args: string[]): string => {
    onGit?.(args); // a caller that prints the commands behind a reading (the guardrail) names these too
    const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf-8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed (${(r.stderr || `exit ${r.status}`).trim().slice(0, 200)})`);
    return r.stdout;
  };
  try {
    const shallow = git(["rev-parse", "--is-shallow-repository"]).trim();
    if (shallow === "true") throw new Error("the clone is shallow, so the commit that last wrote a row may lie past the cut");
    const head = git(["show", `${tip}:${INCIDENT_CASES_PATH}`]);
    const tree = ref === undefined ? readFileSync(join(root, INCIDENT_CASES_PATH), "utf-8") : head;
    const log = git(["log", "--format=%H%x09%P", `-n${WRITER_HISTORY}`, tip, "--", INCIDENT_CASES_PATH]).split("\n").filter(l => l !== "");
    const memo = new Map<string, string>();
    const at = (sha: string): string => {
      let t = memo.get(sha);
      if (t === undefined) {
        // Only a path the commit lacks reads as no rows (the commit that added the file has nothing before it); any other git failure throws.
        const present = git(["ls-tree", "--name-only", sha, "--", INCIDENT_CASES_PATH]).trim() !== "";
        t = present ? git(["show", `${sha}:${INCIDENT_CASES_PATH}`]) : `{"cases": []}`;
        memo.set(sha, t);
      }
      return t;
    };
    const out: RowWriter[] = [];
    for (const row of rows) {
      const { causedBy, fixedBy } = row;
      const read = (text: string): string | null => valueOf(findRow(parseSet(text), causedBy, fixedBy));
      if (read(tree) !== read(head)) {
        out.push({ causedBy, fixedBy, commit: null, confirmedBy: read(tree), onlyThisRow: otherwiseSame(head, tree, causedBy, fixedBy) });
        continue;
      }
      let found = false;
      for (const line of log) {
        const [sha = "", parents = ""] = line.split("\t");
        const parent = parents.split(" ").filter(p => p !== "");
        if (parent.length > 1) throw new Error(`commit ${sha.slice(0, 8)} has ${parent.length} parents, so what it changed in the row cannot be read`);
        const after = at(sha);
        const before = parent.length === 0 ? `{"cases": []}` : at(parent[0]!); // a root commit has nothing before it
        if (read(after) === read(before)) continue;
        out.push({ causedBy, fixedBy, commit: sha, confirmedBy: read(after), onlyThisRow: otherwiseSame(before, after, causedBy, fixedBy) });
        found = true;
        break;
      }
      if (!found) throw new Error(`no commit among the newest ${WRITER_HISTORY} that touched the case file wrote case ${causedBy}'s confirmedBy`);
    }
    return out;
  } catch (e) {
    return { problem: `who last wrote a confirmed row could not be read (${(e as Error).message})`, unmeasured: true };
  }
}

/** One problem for each confirmed row whose last writer is neither the record's commit nor a value-identical write of only that row. */
function writerProblems(row: IncidentCase, rec: ConfirmationRecord, writers: readonly RowWriter[]): string[] {
  const name = `case ${row.causedBy}`;
  const w = writers.find(x => x.causedBy === row.causedBy && x.fixedBy === row.fixedBy);
  if (w === undefined) return [`${name}: there is no reading of the commit that last wrote confirmedBy, so the record's commit ${rec.commit.slice(0, 8)} is not shown to be it`];
  if (w.commit !== null && w.commit === rec.commit) return [];
  const label = w.commit === null ? "an uncommitted edit" : `commit ${w.commit.slice(0, 8)}`;
  const prefix = `${name}: confirmedBy was last written by ${label}, not by the confirmation commit ${rec.commit.slice(0, 8)}`;
  if (w.confirmedBy !== rec.confirmedBy) return [`${prefix}, and it sets ${JSON.stringify(w.confirmedBy)}, not the recorded ${JSON.stringify(rec.confirmedBy)}`];
  if (!w.onlyThisRow) return [`${prefix}, and it changes more than that row's confirmedBy, so it is not a re-application of the confirmation`];
  return [];
}

/**
 * One problem per confirmed row whose confirmation a person did not
 * demonstrably write. A row with no `confirmedBy` has nothing to prove.
 * Every test below can fail: an agent-authored commit, an unsigned one, a
 * name off the list, and a record for another row each name themselves.
 *
 * `writers` is required (#4776, #4796): each confirmed row is also bound to the
 * commit that last wrote its `confirmedBy`: the record's own, or a later write
 * of the same value that changed only that row. A caller that cannot read the
 * history reads UNMEASURED through `parseIncidentCases`; none skips the binding.
 */
export function confirmationProblems(
  rows: readonly IncidentCase[],
  records: readonly ConfirmationRecord[],
  writers: readonly RowWriter[],
  confirmers: readonly string[] = CONFIRMERS,
): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (row.confirmedBy === null) continue;
    const name = `case ${row.causedBy}`;
    const who = row.confirmedBy;
    if (!confirmers.includes(who)) {
      out.push(`${name}: confirmedBy "${who}" is not one of the named confirmers (${confirmers.join(", ")})`);
      continue;
    }
    const ofRow = records.filter(r => r.causedBy === row.causedBy && r.fixedBy === row.fixedBy);
    const ofValue = ofRow.filter(r => r.confirmedBy === who);
    const lastWriter = writers.find(x => x.causedBy === row.causedBy && x.fixedBy === row.fixedBy);
    const rec = ofValue.find(r => lastWriter?.commit != null && r.commit === lastWriter.commit) ?? ofValue[0];
    if (!rec) {
      out.push(ofRow.length === 0
        ? `${name}: confirmedBy "${who}" has no record in ${CONFIRMATIONS_PATH} of the commit that wrote it`
        : `${name}: confirmedBy "${who}" has no record of the commit that wrote it: the record for this incident names commit ${ofRow[0]!.commit.slice(0, 8)}, which wrote "${String(ofRow[0]!.confirmedBy)}"`);
      continue;
    }
    for (const field of CONFIRMED_CONTENT) {
      if (rec[field] === undefined) out.push(`${name}: the record names no ${field}, so what the person confirmed of this row cannot be compared`);
      else if (JSON.stringify(rec[field]) !== JSON.stringify(row[field])) out.push(`${name}: ${field} changed after confirmation: the record confirmed ${JSON.stringify(rec[field])}, the row now reads ${JSON.stringify(row[field])}`);
    }
    if (rec.authorLogin !== who) {
      out.push(`${name}: commit ${rec.commit.slice(0, 8)} was authored by ${rec.authorLogin ?? "no GitHub account"}, not by ${who}`);
    } else if (isAgentLogin(rec.authorLogin)) {
      out.push(`${name}: commit ${rec.commit.slice(0, 8)} was authored by ${rec.authorLogin}, an agent account`);
    }
    if (typeof rec.committerLogin !== "string") {
      out.push(`${name}: commit ${rec.commit.slice(0, 8)} was committed by no GitHub account, so who committed it is not shown`);
    } else if (isAgentLogin(rec.committerLogin)) {
      out.push(`${name}: commit ${rec.commit.slice(0, 8)} was committed by ${rec.committerLogin}, an agent account`);
    }
    if (rec.verified !== true || rec.reason !== "valid") {
      out.push(`${name}: commit ${rec.commit.slice(0, 8)} is not GitHub-verified (${rec.reason || "no reason given"}), so its author field proves nothing`);
    }
    out.push(...writerProblems(row, rec, writers));
  }
  return out;
}

/**
 * The confirmation records, or why they cannot be had. `unmeasured` marks a
 * records file that is not there at a pinned commit older than it (`casesAt`
 * sets it), which reads UNMEASURED. Every other failure reads REFUSED, a file
 * that is there and wrong, and an absent file in the working tree
 * (`readConfirmationRecords` never sets `unmeasured`) included.
 */
export type ConfirmationRecords = ConfirmationRecord[] | { problem: string; unmeasured?: boolean };

/** Read the confirmation records from the text of their file. */
export function parseConfirmationRecords(text: string): ConfirmationRecords {
  try {
    const parsed = JSON.parse(text) as { confirmations?: unknown };
    if (!Array.isArray(parsed.confirmations)) return { problem: `${CONFIRMATIONS_PATH} has no \`confirmations\` array` };
    const bad = parsed.confirmations.findIndex(r => typeof r !== "object" || r === null || typeof (r as { commit?: unknown }).commit !== "string" || typeof (r as { causedBy?: unknown }).causedBy !== "number" || typeof (r as { fixedBy?: unknown }).fixedBy !== "number");
    if (bad >= 0) return { problem: `${CONFIRMATIONS_PATH} record ${bad + 1} is not an object with a numeric causedBy and fixedBy and a string commit` };
    return parsed.confirmations as ConfirmationRecord[];
  } catch (e) {
    return { problem: `${CONFIRMATIONS_PATH} could not be read (${(e as Error).message})` };
  }
}

/** Read the confirmation records under a project root. An absent file is a problem, not no records. */
export function readConfirmationRecords(root: string): ConfirmationRecords {
  try {
    return parseConfirmationRecords(readFileSync(join(root, CONFIRMATIONS_PATH), "utf-8"));
  } catch (e) {
    return { problem: `${CONFIRMATIONS_PATH} could not be read (${(e as Error).message})` };
  }
}

/**
 * Read the set from its text, and prove every confirmed row against
 * `records`. The only reader: a MEASURED reading is never returned for a
 * confirmed row `confirmationProblems` would refuse, or whose records could
 * not be had (#4559). A set with no confirmed row has nothing to prove, so its
 * records are not read.
 */
export function parseIncidentCases(
  text: string,
  records: ConfirmationRecords,
  writers: RowWriters,
  confirmers: readonly string[] = CONFIRMERS,
): IncidentCaseReading {
  const read = parseCaseShape(text);
  if (read.reading !== "MEASURED") return read;
  if (!Array.isArray(records)) {
    return records.unmeasured
      ? { reading: "UNMEASURED", rows: read.rows, confirmed: [], why: records.problem }
      : { reading: "REFUSED", problems: [records.problem] };
  }
  if (!Array.isArray(writers)) {
    return writers.unmeasured
      ? { reading: "UNMEASURED", rows: read.rows, confirmed: [], why: writers.problem }
      : { reading: "REFUSED", problems: [writers.problem] };
  }
  const problems = confirmationProblems(read.confirmed, records, writers, confirmers);
  return problems.length > 0 ? { reading: "REFUSED", problems } : read;
}

/** The shape of the set and nothing more. Not exported: it says MEASURED without the confirmation check. */
function parseCaseShape(text: string): IncidentCaseReading {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { reading: "REFUSED", problems: [`the case set is not JSON (${(e as Error).message})`] };
  }
  const cases = (parsed as { cases?: unknown } | null)?.cases;
  if (!Array.isArray(cases)) {
    return { reading: "REFUSED", problems: ["the case set has no `cases` array; an empty set is `{\"cases\": []}`"] };
  }
  const problems = cases.flatMap((c, i) => rowProblems(c, i + 1));
  if (problems.length > 0) return { reading: "REFUSED", problems };
  const rows = cases as IncidentCase[];
  const repeated = duplicateProblems(rows);
  if (repeated.length > 0) return { reading: "REFUSED", problems: repeated };
  const confirmed = rows.filter(r => r.confirmedBy !== null);
  return { reading: confirmed.length === 0 ? "UNMEASURED" : "MEASURED", rows, confirmed };
}

/**
 * Read a set from its text, with the confirmations and the last writers of
 * its confirmed rows (#4796). The one path both readers take, the live tree's
 * and the guardrail's pinned commit, so they agree on which rows are confirmed.
 * The writers are read only for a set whose shape holds and has a confirmed row.
 */
export function readIncidentCasesFrom(
  text: string,
  records: ConfirmationRecords,
  readWriters: (confirmed: readonly IncidentCase[]) => RowWriters,
): IncidentCaseReading {
  const shape = parseCaseShape(text);
  // Not MEASURED: parseIncidentCases returns the shape's reading before it looks at the writers.
  const writers = shape.reading === "MEASURED" ? readWriters(shape.confirmed) : [];
  return parseIncidentCases(text, records, writers);
}

/** Read the set under a project root. An absent file is refused, not empty, and so is a confirmed row with no passing record (#4087). */
export function readIncidentCases(
  root: string,
  readWriters: (root: string, confirmed: readonly IncidentCase[]) => RowWriters = gitRowWriters,
): IncidentCaseReading {
  let text: string;
  try {
    text = readFileSync(join(root, INCIDENT_CASES_PATH), "utf-8");
  } catch (e) {
    return { reading: "REFUSED", problems: [`${INCIDENT_CASES_PATH} could not be read (${(e as Error).message})`] };
  }
  return readIncidentCasesFrom(text, readConfirmationRecords(root), confirmed => readWriters(root, confirmed));
}

// ── Candidates ────────────────────────────────────────────────────────────

/** One closed issue, as the candidate script reads it. */
export interface TrackerIssue {
  number: number;
  title: string;
  /** GitHub's stateReason; null for an issue closed before GitHub recorded one. */
  stateReason: string | null;
  closingPrs: { number: number; mergedAt: string | null }[];
}

/** Every closed issue carrying one label, and the total the tracker reported. */
export interface LabelPopulation {
  label: string;
  totalCount: number;
  issues: TrackerIssue[];
}

/** One commit on the ref, as `git log` printed it. */
export interface Commit {
  sha: string;
  subject: string;
}

export interface CandidateInput {
  /** The ref whose history was read. */
  ref: string;
  /** `owner/name`: the repository a body's `Reverts owner/name#N` must name. */
  repo: string;
  /** Every commit on it. Which are reverts is decided here, by {@link revertOf}. */
  commits: Commit[];
  labels: LabelPopulation[];
  /** The rows already in the set, confirmed or not. */
  set: IncidentCase[];
  /**
   * The body of each revert's own pull request, by its number: text when it
   * was read, null when the number is not a pull request. A number with no
   * entry was not read.
   */
  revertBodies: ReadonlyMap<number, string | null>;
}

/**
 * Where a candidate's cause was read from. A person confirms every one.
 *
 * `subject` beside a body's cause or an unread body is the number the
 * squash suffix ending the quoted title named, so a person can see where the
 * two disagree, or what the subject alone would have said.
 */
export type CauseReading =
  /** The revert's own pull request says `Reverts <repo>#N` in its body. */
  | { from: "body"; cause: number; subject: number | null }
  /** Only the subject names it: a hint, because a squash suffix and a hand-written `(#N)` are the same characters. */
  | { from: "subject"; cause: number }
  /** The revert has a pull request whose body was not read, or did not name one cause: unknown, not absent. */
  | { from: "unmeasured"; why: string; subject: number | null }
  /** Nothing read names one: a person names it. Every fix-forward. */
  | { from: "none" };

export interface IncidentCandidate {
  /** `#<issue>` for a tracker issue, the short sha for a revert commit. */
  source: string;
  title: string;
  fixKind: FixKind;
  fixedBy: number[];
  cause: CauseReading;
  inSet: boolean;
}

export type CandidateReading =
  | { reading: "UNMEASURED"; why: string }
  | { reading: "EMPTY" | "FOUND"; searched: string[]; candidates: IncidentCandidate[] };

/**
 * Whether a subject is a revert, and what it reverted. The one decider: git's
 * own form, `Revert "<title>"`, is a revert, and nothing else is. An
 * imperative subject such as `Revert the timeout to 30s` changes a setting
 * and undoes no commit (round 1 of #3120).
 *
 * `Revert "<subject> (#12)" (#15)` is a `git revert` of squash commit 12,
 * itself squash-merged as 15: 12 was reverted by 15. A local `git revert`
 * not yet merged has no trailing number. Nothing else may follow the closing
 * quote, so `Revert "flag" removal (#30)` is not a revert (round 2 of #3120).
 *
 * The cause is read from the same squash suffix inside the quotes, ` (#12)`
 * ending the title, and from nowhere else in it. `fix(#1103): …` names an
 * issue, and a revert of such a commit with no suffix names no cause (#3125).
 * GitHub's Revert button quotes the pull request's title, which carries no
 * number, and names the cause only in its body (`Reverts owner/repo#12`), so
 * its revert reads no cause here. {@link revertCause} reads the body, and
 * keeps what this returns only as a hint (#3229).
 */
export function revertOf(subject: string): { reverted: number | null; revertPr: number | null } | null {
  const m = /^Revert "(.*)"(?: \(#(\d+)\))?$/.exec(subject);
  if (m === null) return null;
  return { reverted: squashSuffix(m[1]!), revertPr: m[2] === undefined ? null : Number(m[2]) };
}

/**
 * The pull request a squash commit's subject names: the ` (#N)` GitHub
 * appends, which ends the subject. A branch commit's own issue number may sit
 * before it (`… (#3222) (#3223)`), so only the last one counts, and a number
 * anywhere else, `fix(#1103): …` or a mid-title `(#12)`, is not it (#3125).
 */
export function squashSuffix(subject: string): number | null {
  const m = / \(#(\d+)\)$/.exec(subject);
  return m === null ? null : Number(m[1]);
}

// ── Every new incident adds a case: the revert half (#3127) ───────────────

/** GitHub's merge-commit subject, which names the pull request it merged. */
const GITHUB_MERGE_SUBJECT = /^Merge pull request #(\d+) from \S+$/;

/**
 * The pull request that put a commit on the base, read from its subject: a
 * GitHub merge commit's `Merge pull request #N from …`, or the squash suffix.
 * A rebase-landed commit carries neither GitHub mark, so its own trailing
 * ` (#N)`, often an issue number, reads as the pull request. This repository
 * squash-merges, and the README names that limit.
 */
export function landedBy(subject: string): number | null {
  const merge = GITHUB_MERGE_SUBJECT.exec(subject);
  return merge !== null ? Number(merge[1]) : squashSuffix(subject);
}

/** A commit that reverts commits already on the base, and those commits. */
export interface LandedRevert {
  sha: string;
  subject: string;
  reverts: {
    sha: string;
    subject: string;
    /** Whether this landed commit is itself a revert: its title is git's `Revert "…"` form, as `classifyRevert` reads it. */
    revert: boolean;
  }[];
}

/**
 * The reverts that owe a row and have none, one line each, naming the row to
 * add. An empty list means every one is recorded.
 *
 * A reverted commit owes a row when a pull request put it on the base
 * ({@link landedBy}), and the set holds no `revert` row whose `causedBy` is
 * that pull request. Two kinds owe nothing:
 *
 * - **No pull request.** Nothing names one, so no reviewer read it, and
 *   the README says a defect no pull request introduced is not a case.
 * - **A revert itself**, titled in git's `Revert "…"` form. Reverting a
 *   revert reapplies a change. The incident was the first revert's, and its
 *   row is already owed there.
 *
 * Every other revert owes a row, a deliberate rollback included, and so does
 * reverting a commit titled in prose that carries git's line: a squash body
 * pastes every branch commit's message, so the line may come from one commit
 * among several. Whether it undid a defect is for the person confirming the
 * row, who deletes it if not.
 */
export function unrecordedReverts(reverts: LandedRevert[], set: IncidentCase[]): string[] {
  const recorded = new Set(set.filter(c => c.fixKind === "revert").map(c => c.causedBy));
  const out: string[] = [];
  for (const r of reverts) {
    for (const t of r.reverts) {
      if (t.revert) continue;
      const cause = landedBy(t.subject);
      if (cause === null || recorded.has(cause)) continue;
      out.push(
        `${r.sha.slice(0, 7)} reverts #${cause} (${t.sha.slice(0, 7)} "${t.subject}"), and ` +
          `${INCIDENT_CASES_PATH} holds no revert row whose causedBy is ${cause}. Add one in this pull request: ` +
          `{"causedBy": ${cause}, "incident": "<what broke>", "where": ["<file>"], "fixedBy": <this pull request>, ` +
          `"fixKind": "revert", "confirmedBy": null}. Never fill in confirmedBy yourself ` +
          `(.claude/rules/incident-cases.md).`,
      );
    }
  }
  return out;
}

/**
 * The causes a pull request body names, in GitHub's Revert-button form: a
 * line that is exactly `Reverts <owner/name>#N`, or `Reverts #N` for this
 * repository, the short form a person writes. The repository is matched
 * without regard to case, as GitHub's names are, and a reference to this one
 * comes back with `repo: null` whichever way it was written. The words
 * inside a sentence are not the line. Distinct, in the order written.
 */
export function revertsReferences(body: string, repo: string): { repo: string | null; number: number }[] {
  const out: { repo: string | null; number: number }[] = [];
  for (const line of body.split(/\r?\n/)) {
    const m = /^Reverts (?:([^/\s#]+\/[^#\s]+))?#(\d+)$/.exec(line.trim());
    if (m === null) continue;
    const ref = { repo: m[1] === undefined || m[1].toLowerCase() === repo.toLowerCase() ? null : m[1], number: Number(m[2]) };
    if (!out.some(o => o.repo === ref.repo && o.number === ref.number)) out.push(ref);
  }
  return out;
}

/**
 * A revert's cause: its own pull request's body first, then the subject's
 * squash suffix as a hint. A body that was not read is UNMEASURED, never "no
 * cause". So is one naming more than one cause, because which of them this
 * commit undid is for a person to say, and one naming a pull request in
 * another repository, which no row of this set can hold. A revert with no
 * pull request of its own has no body, so its subject is all there is.
 */
export function revertCause(
  r: { reverted: number | null; revertPr: number | null },
  bodies: ReadonlyMap<number, string | null>,
  repo: string,
): CauseReading {
  const hint: CauseReading = r.reverted === null ? { from: "none" } : { from: "subject", cause: r.reverted };
  if (r.revertPr === null) return hint;
  const body = bodies.get(r.revertPr);
  if (body === undefined) return { from: "unmeasured", why: `the body of #${r.revertPr} was not read`, subject: r.reverted };
  if (body === null) return { from: "unmeasured", why: `#${r.revertPr} is not a pull request, so it has no body to read`, subject: r.reverted };
  const refs = revertsReferences(body, repo);
  if (refs.length === 0) return hint;
  const [only] = refs;
  if (refs.length === 1 && only!.repo === null) return { from: "body", cause: only!.number, subject: r.reverted };
  const named = refs.map(o => `${o.repo ?? ""}#${o.number}`).join(" and ");
  const why = refs.length === 1 ? `the body of #${r.revertPr} names ${named}, in another repository` : `the body of #${r.revertPr} names ${named}`;
  return { from: "unmeasured", why, subject: r.reverted };
}

/** Closed as completed, or before GitHub recorded a reason. */
const completed = (i: TrackerIssue) => i.stateReason === null || i.stateReason === "COMPLETED";

export function incidentCandidates(input: CandidateInput): CandidateReading {
  // A read shorter than the total the tracker reported is a page that was
  // dropped, and a smaller population reads as a smaller answer.
  for (const p of input.labels) {
    if (p.issues.length !== p.totalCount) {
      return {
        reading: "UNMEASURED",
        why: `the tracker reported ${p.totalCount} closed issues labelled ${p.label} and ${p.issues.length} were read`,
      };
    }
  }
  // A fix-forward row that names an issue holds that issue, not every pull
  // request it shares, so it does not hold a revert by fixing number (#3237).
  const fixedInSet = new Set(input.set.filter(c => c.issue === undefined || c.fixKind !== "fix-forward").map(c => c.fixedBy));
  // A revert with no pull request of its own has no fixing number to match,
  // so a revert row whose cause is the commit it undid holds it instead
  // (round 2 of #3120).
  const revertedInSet = new Set(input.set.filter(c => c.fixKind === "revert").map(c => c.causedBy));
  const candidates: IncidentCandidate[] = [];
  const searched: string[] = [];

  const reverts = input.commits.flatMap(c => {
    const r = revertOf(c.subject);
    return r === null ? [] : [{ c, r }];
  });
  let withPr = 0;
  let fromBody = 0;
  let unmeasured = 0;
  for (const { c, r } of reverts) {
    const fixedBy = r.revertPr === null ? [] : [r.revertPr];
    const cause = revertCause(r, input.revertBodies, input.repo);
    if (r.revertPr !== null) withPr++;
    if (cause.from === "body") fromBody++;
    if (cause.from === "unmeasured") unmeasured++;
    candidates.push({
      source: c.sha.slice(0, 7),
      title: c.subject,
      fixKind: "revert",
      fixedBy,
      cause,
      // A cause read from the body is the incident's own, so only a row for
      // that pair holds it: a row for the same fix and another cause is a
      // different incident. A subject's hint does not overrule the cause a
      // person named in a row for the same fix (PR #3233's review). An
      // UNMEASURED cause names no incident, so no row holds it, and it stays
      // listed for a person to settle (PR #3242's review).
      inSet:
        cause.from === "body"
          ? input.set.some(row => row.causedBy === cause.cause && row.fixedBy === r.revertPr)
          : cause.from === "unmeasured"
            ? false
            : fixedBy.some(n => fixedInSet.has(n)) || (r.reverted !== null && revertedInSet.has(r.reverted)),
    });
  }
  searched.push(
    `${input.commits.length} commits on ${input.ref}: ${reverts.length} git revert, subject Revert "<title>", ` +
      `${withPr} with a pull request of their own: ${fromBody} named its cause in the body, ${unmeasured} UNMEASURED`,
  );

  const listed = new Set<number>();
  for (const p of input.labels) {
    let fixed = 0;
    let notDone = 0;
    let noPr = 0;
    for (const i of p.issues) {
      if (!completed(i)) {
        notDone++;
        continue;
      }
      const merged = i.closingPrs.filter(pr => pr.mergedAt !== null).map(pr => pr.number);
      if (merged.length === 0) {
        noPr++;
        continue;
      }
      fixed++;
      if (listed.has(i.number)) continue;
      listed.add(i.number);
      candidates.push({
        source: `#${i.number}`,
        title: i.title,
        fixKind: "fix-forward",
        fixedBy: merged,
        cause: { from: "none" },
        // A row naming an issue holds that issue and no other, even one
        // sharing its fixing pull request. A row naming none holds by the
        // fixing pull request, as it did before the field existed (#3237).
        inSet: input.set.some(row => (row.issue === undefined ? merged.includes(row.fixedBy) : row.issue === i.number)),
      });
    }
    searched.push(
      `${p.totalCount} closed issues labelled ${p.label}: ${fixed} completed by a merged pull request, ` +
        `${notDone} closed as not done, ${noPr} completed with no merged closing pull request`,
    );
  }

  const inSet = candidates.filter(c => c.inSet).length;
  searched.push(`${candidates.length} candidates: ${inSet} already in the case set, ${candidates.length - inSet} not`);
  return { reading: candidates.length === 0 ? "EMPTY" : "FOUND", searched, candidates };
}

/** How many candidates of one kind the case set does not hold. */
export interface GapCount {
  candidates: number;
  missing: number;
}

/**
 * The gap between what happened and what the case set holds (#3127,
 * CRC-M3). A revert is checked by `test/incident-case-obligation.test.ts`;
 * a fix-forward leaves no mark in git, so it is counted here instead, and
 * enforced by nobody (Jason's choice on the issue, 2026-12-01).
 *
 * `0 of 0` is a reading of the populations searched, not a pass, and the
 * caller prints it as that. An UNMEASURED search has no candidates to count
 * and never reaches this function.
 */
export function incidentGap(candidates: readonly IncidentCandidate[]): {
  fixForward: GapCount;
  revert: GapCount;
  line: string;
} {
  const count = (kind: FixKind): GapCount => {
    const of = candidates.filter(c => c.fixKind === kind);
    return { candidates: of.length, missing: of.filter(c => !c.inSet).length };
  };
  const fixForward = count("fix-forward");
  const revert = count("revert");
  return {
    fixForward,
    revert,
    line:
      `incident-gap: fix-forward ${fixForward.missing} of ${fixForward.candidates} candidates are not in the case set; ` +
      `revert ${revert.missing} of ${revert.candidates}.`,
  };
}
