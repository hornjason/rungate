/**
 * The criteria a prove run owes a PASS row, read by code (#4352).
 *
 * `workflows/prove.js` cannot import (#69) and has no way to run a command
 * without an agent, so every list it holds passed through a model: the
 * read-issue agent writes `successCriteria`, and `computeVerdict` owes a PASS
 * row only to what that agent listed. Four review rounds on PR #4349 each found
 * another path where a copied list was the whole owed set.
 *
 * The boundary this repo does have is `scripts/record-prove-evidence.ts`, which
 * writes the artifact the verdict is read back from and may only make it
 * stricter (`settleVerdict` in prove.js). It calls this module, so the owed set
 * comes from the issue body (or, in chain mode, goal-record.json) with no model
 * between that source and the set. Nothing here runs SSH, a preflight command or
 * anything but the reading: `scripts/precompute-goal.ts` does, and is not used.
 *
 * A set that cannot be read is a shortfall, never an empty list: "could not
 * measure" must not read as "nothing owed".
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { execFileSync } from "child_process";

import { GoalRecordSchema } from "../gates/schema";
import { extractSuccessCriteria } from "./issue-extraction";

export interface OwedReading {
  /** Where the set was read from, for the reason a verdict is downgraded. */
  source: string;
  /** Ids each owed a PASS row, whole and as the source states them. */
  ids: string[];
  /** Criteria that state no single id: owed, and cannot be matched to a row. */
  unreadable: string[];
}

export type OwedResult = { ok: true; owed: OwedReading } | { ok: false; reason: string };

/** `gh issue view` for the body. Throws when gh cannot be run or answers non-zero. */
export function readIssueBodyWithGh(issue: string, repo: string): string {
  const out = execFileSync("gh", ["issue", "view", issue, "--repo", repo, "--json", "body"], {
    encoding: "utf-8",
    timeout: 20_000,
  });
  const parsed = JSON.parse(out) as { body?: unknown };
  return typeof parsed.body === "string" ? parsed.body : "";
}

/**
 * The owed set: goal-record.json's criteria when the run is in chain mode (the
 * file exists in the work directory), else the issue body's Success Criteria
 * section through `extractSuccessCriteria`.
 */
export function readOwedCriteria(opts: {
  workDir: string;
  issue: string;
  repo: string | undefined;
  readIssueBody?: (issue: string, repo: string) => string;
}): OwedResult {
  const goalPath = join(opts.workDir, "goal-record.json");
  if (existsSync(goalPath)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(goalPath, "utf-8"));
    } catch (e) {
      return { ok: false, reason: `goal-record.json at ${goalPath} is unreadable: ${(e as Error).message}` };
    }
    const parsed = GoalRecordSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, reason: `goal-record.json at ${goalPath} does not meet GoalRecordSchema, so its criteria were not read` };
    }
    const ids: string[] = [];
    const unreadable: string[] = [];
    for (const sc of parsed.data.successCriteria) {
      if (sc.id.trim()) ids.push(sc.id.trim());
      else unreadable.push(sc.assertion);
    }
    return { ok: true, owed: { source: "goal-record.json", ids, unreadable } };
  }

  if (!opts.repo) return { ok: false, reason: "no --repo was given, so the issue's criteria were not read" };
  let body: string;
  try {
    body = (opts.readIssueBody ?? readIssueBodyWithGh)(opts.issue, opts.repo);
  } catch (e) {
    return { ok: false, reason: `could not read issue #${opts.issue} in ${opts.repo}: ${String((e as Error).message ?? e).slice(0, 160)}` };
  }
  const reading = extractSuccessCriteria(body);
  if (reading.refusal) return { ok: false, reason: `the issue's criteria were refused: ${reading.refusal.slice(0, 160)}` };
  const ids: string[] = [];
  const unreadable: string[] = [];
  for (const e of reading.entries) {
    if (e.id) ids.push(e.id);
    else unreadable.push(e.text);
  }
  return { ok: true, owed: { source: `issue #${opts.issue} body`, ids, unreadable } };
}

/**
 * Why a PROVEN cannot stand against this owed set, or null when it can.
 *
 * Matches `computeVerdict` in prove.js: ids compared whole, a criterion with no
 * single id unmeasured, and an issue that names nothing has nothing proven.
 */
export function owedShortfall(result: OwedResult, criteriaResults: unknown): string | null {
  if (!result.ok) return `the criteria owed a PASS row were not read: ${result.reason}`;
  const { owed } = result;
  if (owed.ids.length === 0 && owed.unreadable.length === 0) {
    return `${owed.source} states no success criterion, so nothing was proven`;
  }
  const rows = Array.isArray(criteriaResults) ? criteriaResults : [];
  const missing = [...new Set(owed.ids)].filter(
    (id) => !rows.some((r) => r && (r as any).scId === id && (r as any).verdict === "PASS"),
  );
  const parts: string[] = [];
  if (missing.length) parts.push(`no PASS row for ${missing.join(", ")}`);
  if (owed.unreadable.length) parts.push(`${owed.unreadable.length} criterion line(s) state no single id`);
  return parts.length ? `${owed.source}: ${parts.join("; ")}` : null;
}
