#!/usr/bin/env bun
/**
 * Set the `ai-review-answered` commit status on a pull request's head
 * (ADR-045 row 1, #3574).
 *
 * Usage:
 *   bunx rungate ai-review-answered --repo owner/name --pr <n> --sha <head> --trigger reply|review
 *
 * Reads three things through `gh`: the pull request's review threads, the
 * head's `AI Review` runs, and the AI-review ledger comment. The decision is
 * `answeredStatus` in `lib/scaffold/ai-review-findings.ts`, which calls the
 * readers the next review round calls (`findingsUnanswered`, `populationOwed`);
 * none of it is restated here. This file only gathers the facts and writes the
 * one status.
 *
 * Exit 0 whenever the status was written or nothing was owed: an `error` or a
 * `failure` is a reading carried BY the status, and a red job here would say
 * nothing the status does not. Exit 1 only when a status was due and could not
 * be written, since then nothing at all would tell the pull request.
 *
 * An event with no pull request (a fork's `workflow_run`) sets nothing and
 * says so: the context never reports, and the merge is refused (ADR-045
 * decision 6).
 */

import { spawnSync } from "node:child_process";
import { nextCursor } from "../lib/graphql-cursor";

import {
  AI_REVIEW_LEDGER_ABSENT,
  AI_REVIEW_LEDGER_READ,
  anchorOnlyKey,
  anchorTextOf,
  normaliseLineText,
  readLedger,
  selectLedgerComment,
} from "../lib/ai-review-rounds";
import {
  AI_REVIEW_ANSWERED_CONTEXT,
  answeredStatus,
  type AnsweredHeadFacts,
  type AnsweredThread,
  type CitedTextReader,
  openFindingLines,
} from "../lib/scaffold/ai-review-findings";
import { AI_REVIEW_OVERRIDE_LABEL, AI_REVIEW_THREAD_KEY_MARKER } from "../lib/scaffold/ai-review-step";
import { AI_REVIEW_WORKFLOW_NAME } from "../lib/scaffold/ai-review-unmeasured-workflow";

/** The one exit code for "a status was due and was not written". */
export const ANSWERED_NOT_WRITTEN = 1;

const MAX_THREAD_PAGES = 30;

/**
 * The producing workflow's file. Listing ITS runs, and not every run on the
 * head, keeps this workflow's own run per reply from crowding the review's out
 * of the page.
 */
const AI_REVIEW_WORKFLOW_FILE = "ai-review.yml";

interface Args {
  repo: string;
  pr: number | null;
  sha: string;
  trigger: "reply" | "review";
}

function parseArgs(argv: string[]): Args | { error: string } {
  let repo = "";
  let pr: number | null = null;
  let sha = "";
  let trigger = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = argv[++i] ?? "";
    if (a === "--repo") repo = v;
    else if (a === "--pr") {
      // The generated workflow always passes the flag; a fork's `workflow_run`
      // carries no pull request and the value is empty.
      if (v !== "") {
        const n = Number.parseInt(v, 10);
        if (!Number.isSafeInteger(n) || n < 1 || String(n) !== v) return { error: `--pr needs a number, got ${JSON.stringify(v)}` };
        pr = n;
      }
    } else if (a === "--sha") sha = v;
    else if (a === "--trigger") trigger = v;
    else return { error: `unknown argument ${a}` };
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "--repo owner/name is required" };
  if (!/^[0-9a-f]{40}$/.test(sha)) return { error: `--sha needs a 40-character commit sha, got ${JSON.stringify(sha)}` };
  if (trigger !== "reply" && trigger !== "review") return { error: "--trigger is reply or review" };
  return { repo, pr, sha, trigger };
}

function gh(args: string[]) {
  // #4792: gh 2.106 prints a `hint:` block on stderr unless this is set; an explicit env, since Bun does not hand a late process.env write to a child.
  return spawnSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GH_NO_UPDATE_NOTIFIER: "1" } });
}

const THREADS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor}nodes{id path line originalLine isResolved comments(first:50){nodes{databaseId body author{__typename login} originalCommit{oid}}}}}}}}";

/** A thread as `readThreads` reads it: the status's shape plus the numeric ids of its comments (#4449). */
export interface ReadThread extends AnsweredThread {
  /** `databaseId` of every comment on the thread (the opener and each reply): the id a PR page link shows. */
  commentIds: number[];
}

/** Every thread on the pull request, or why they could not be read. */
export function readThreads(repo: string, pr: number): { threads: ReadThread[] } | { reason: string } {
  const [owner, name] = repo.split("/") as [string, string];
  const threads: ReadThread[] = [];
  let cursor = "";
  for (let page = 1; page <= MAX_THREAD_PAGES; page++) {
    const args = ["api", "graphql", "-f", `query=${THREADS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`];
    if (cursor !== "") args.push("-f", `cursor=${cursor}`);
    const r = gh(args);
    if (r.status !== 0) return { reason: `the GraphQL query failed on page ${page}` };
    let res: any;
    try {
      res = JSON.parse(r.stdout);
    } catch {
      return { reason: `the GraphQL response on page ${page} was not JSON` };
    }
    if (res?.errors) return { reason: `GraphQL returned errors on page ${page}` };
    const conn = res?.data?.repository?.pullRequest?.reviewThreads;
    if (!Array.isArray(conn?.nodes)) {
      return { reason: `the response held no thread list on page ${page}` };
    }
    for (const node of conn.nodes) {
      const comments: any[] = Array.isArray(node?.comments?.nodes) ? node.comments.nodes : [];
      // A null reply is a reply that was not read: it must not count as a person's answer.
      if (comments.slice(1).some(c => typeof c !== "object" || c === null)) {
        return { reason: `a reply on page ${page} was null, so it was not read` };
      }
      const first = comments[0];
      threads.push({
        // #3848: the id a reply is posted against, and where the thread sits.
        id: typeof node?.id === "string" ? node.id : null,
        path: typeof node?.path === "string" ? node.path : null,
        // #4289: an open thread blocks the merge whether or not it owes a reply.
        isResolved: typeof node?.isResolved === "boolean" ? node.isResolved : null,
        line: typeof node?.line === "number" ? node.line : typeof node?.originalLine === "number" ? node.originalLine : null,
        // A null thread keeps its slot with a null body, so the readers count
        // it as unread rather than skipping it.
        body: first?.body ?? null,
        commitOid: first?.originalCommit?.oid ?? null,
        replies: comments.slice(1).map(c => ({ body: c?.body, bot: c?.author?.__typename === "Bot" })),
        commentIds: comments.map(c => c?.databaseId).filter((n): n is number => typeof n === "number"),
      });
    }
    const next = nextCursor(conn.pageInfo);
    if (next.kind === "done") return { threads };
    if (next.kind === "unreadable") return { reason: `page ${page}: ${next.why}` };
    cursor = next.cursor;
  }
  return { reason: `more than ${MAX_THREAD_PAGES} pages of review threads` };
}

/** The most commits one thread's removal search will open, so a long branch cannot spend the API budget. */
const MAX_REMOVAL_COMMITS = 40;

/** The lines a patch removes, normalised the way a cited line is. */
function removedLines(patch: unknown): string[] {
  if (typeof patch !== "string") return [];
  return patch
    .split("\n")
    .filter(l => l.startsWith("-"))
    .map(l => normaliseLineText(l.slice(1)));
}

/**
 * CRC-B18 (ADR-048): the reader `findingsUnanswered` is given, so a finding
 * thread whose cited line text is gone from its file at the head is answered by
 * the commit that removed it.
 *
 * The anchor is read from the thread's own key by `anchorOnlyKey`, and the file
 * at the head by the contents API, so no checkout is needed. Every way of not
 * knowing is `unreadable` or `null`, and both leave the thread owing its reply:
 * the file could not be read (a deleted file reads the same as a failed call),
 * the key has no text anchor, or the text is gone but no commit on the pull
 * request can be shown to remove it (a truncated patch, a rewritten history, a
 * search past `MAX_REMOVAL_COMMITS`). `gone` is only ever returned with a commit.
 */
export function citedTextReader(repo: string, pr: number, sha: string): CitedTextReader {
  const files = new Map<string, string[] | null>();
  let prCommits: string[] | null | undefined;
  const details = new Map<string, any[] | null>();

  const fileAtHead = (path: string): string[] | null => {
    if (!files.has(path)) {
      const r = gh([
        "api", "-H", "Accept: application/vnd.github.raw",
        `repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`,
      ]);
      files.set(path, r.status === 0 ? r.stdout.split("\n").map(normaliseLineText) : null);
    }
    return files.get(path)!;
  };

  const commitList = (): string[] | null => {
    if (prCommits === undefined) {
      const r = gh(["api", "--paginate", `repos/${repo}/pulls/${pr}/commits?per_page=100`]);
      try {
        prCommits = r.status === 0 ? jsonValues(r.stdout).flat(2).map(c => String(c?.sha)) : null;
      } catch {
        prCommits = null;
      }
    }
    return prCommits;
  };

  const commitFiles = (commit: string): any[] | null => {
    if (!details.has(commit)) {
      const r = gh(["api", `repos/${repo}/commits/${commit}`]);
      let list: any[] | null = null;
      try {
        const parsed = r.status === 0 ? JSON.parse(r.stdout)?.files : null;
        list = Array.isArray(parsed) ? parsed : null;
      } catch {
        list = null;
      }
      details.set(commit, list);
    }
    return details.get(commit)!;
  };

  return (key, thread) => {
    const text = anchorTextOf(anchorOnlyKey(key));
    // The key's file part is lowercased by carryKey; the contents API is case-sensitive, so prefer the thread's own path.
    const keyFile = key.split("\u0000")[0] ?? "";
    const path = thread.path || keyFile;
    // A finding off the diff is placed on another changed file, so the thread's path is not the file the text was cited in: read nothing.
    if (text === null || path === "" || normaliseLineText(path).toLowerCase() !== normaliseLineText(keyFile).toLowerCase()) return null;
    const lines = fileAtHead(path);
    if (lines === null) return { kind: "unreadable", why: `${path} could not be read at the head` };
    if (lines.includes(text)) return { kind: "stands" };

    const all = commitList();
    if (all === null) return { kind: "unreadable", why: "the pull request's commits could not be listed" };
    const from = thread.commitOid ? all.indexOf(thread.commitOid) : -1;
    if (from === -1) return { kind: "unreadable", why: "the thread's commit is not among the pull request's commits" };
    const candidates = all.slice(from + 1, from + 1 + MAX_REMOVAL_COMMITS);
    for (const commit of candidates) {
      const changed = commitFiles(commit);
      if (changed === null) return { kind: "unreadable", why: `commit ${commit.slice(0, 7)} could not be read` };
      if (changed.some(f => (f?.filename === path || f?.previous_filename === path) && removedLines(f?.patch).includes(text))) {
        return { kind: "gone", commit };
      }
    }
    return { kind: "unreadable", why: `no commit on the pull request is shown to remove the text from ${path}` };
  };
}

/**
 * Whether a measured round covers this head (#3796): the round was made on it,
 * or a successful `AI Review` run on it is one the #3585 skip step recorded on
 * that round, because the head's diff equals the one the round reviewed. A
 * merge of main that leaves the diff unchanged moves the head and writes no
 * round for it, by design; the recorded run id is how the ledger says which
 * round the new head repeats. The skip step records the id BEFORE it decides
 * to skip, so a run it did not skip is on no round and reads as uncovered.
 */
export function headCovered(
  rounds: readonly { sha: string; measured: boolean; unchangedRuns?: readonly string[] }[],
  sha: string,
  successRunIds: readonly string[],
): boolean {
  return rounds.some(
    r => r.measured && (r.sha === sha || (r.unchangedRuns ?? []).some(id => successRunIds.includes(id))),
  );
}

/**
 * #4969: whether the head's `AI Review` passed BY WAIVER. A waived run
 * (`AI_REVIEW_OVERRIDE_LABEL` on the pull request) passes having measured
 * nothing, so the ledger holds the head's round with no findings list, or no
 * round of its own when the unchanged-diff route repeated an earlier one.
 * Three facts must hold together: the label is on the pull request, a run on
 * the head ended `success`, and the ledger puts the head on a round (its sha,
 * or a successful run id on that round's `unchangedRuns`). A head with no round
 * at all (a later push whose diff changed and was reviewed by no one) is not
 * waived: the label alone is standing and would cover it.
 *
 * The label is read as it stands now, not as it stood when the run passed. That
 * is the standing waiver's design (#1207), and adding the label starts a fresh
 * `AI Review` run (`labeled` is one of its triggers), so a head's passing run
 * is never older than the label it is read against.
 */
export function headWaived(
  rounds: readonly { sha: string; unchangedRuns?: readonly string[] }[],
  sha: string,
  successRunIds: readonly string[],
  labels: readonly string[],
): boolean {
  if (!labels.includes(AI_REVIEW_OVERRIDE_LABEL)) return false;
  if (successRunIds.length === 0) return false;
  return rounds.some(r => r.sha === sha || (r.unchangedRuns ?? []).some(id => successRunIds.includes(id)));
}

/**
 * #4289: whether the head's `AI Review` has finished, from the run list the
 * status reads. `unfinished` names why: a run still queued or running, or no
 * run at all (not started, or the list holds none for this sha). A completed run
 * beside an unfinished one (a re-run) is unfinished: its threads may still come.
 */
export function headReviewState(listJson: string): { state: "finished" | "unfinished"; why: string } | { reason: string } {
  let list: any[];
  try {
    list = JSON.parse(listJson).workflow_runs;
  } catch {
    return { reason: "run list not readable" };
  }
  if (!Array.isArray(list)) return { reason: "run list not readable" };
  const runs = list.filter(r => r?.name === AI_REVIEW_WORKFLOW_NAME);
  if (runs.length === 0) return { state: "unfinished", why: "no AI Review run exists for it yet" };
  const open = runs.filter(r => r?.status !== "completed");
  if (open.length > 0) return { state: "unfinished", why: `an AI Review run is ${String(open[0]?.status ?? "unknown")}` };
  return { state: "finished", why: "" };
}

/** What to do about an unread head: this run re-reads, AI Review needs nothing (#4490). */
const UNREAD_REMEDY = "Re-run this ai-review-answered run to clear (it re-reads; AI Review itself needs no re-run).";

/** Seconds-scale wait before the one second try of a failed run listing (#4490). */
const LISTING_RETRY_WAIT_MS = 2000;

/** What a failed gh call says: the first line of its stderr (120 characters), else `gh exited <code>`. */
export function ghFailureCause(r: { status: number | null; stderr?: string | null }): string {
  const first = (r.stderr ?? "").split("\n").map(l => l.trim()).find(l => l !== "") ?? "";
  if (first !== "") return first.length > 120 ? first.slice(0, 120) : first;
  return `gh exited ${r.status ?? "without a code"}`;
}

/**
 * The head's AI Review run listing. One failure is tried once more after a
 * short wait; a second one is unread, and names gh's cause (#4490). A listing
 * that succeeds the first time makes exactly one call.
 */
function listHeadRuns(repo: string, sha: string): { stdout: string } | { reason: string } {
  const args = ["api", `repos/${repo}/actions/workflows/${AI_REVIEW_WORKFLOW_FILE}/runs?head_sha=${sha}&per_page=100`];
  let runs = gh(args);
  if (runs.status !== 0) {
    Bun.sleepSync(LISTING_RETRY_WAIT_MS);
    runs = gh(args);
  }
  if (runs.status !== 0) return { reason: ghFailureCause(runs) };
  return { stdout: runs.stdout };
}

/** Read the head's run list and classify it, or say why it could not be read. */
export function readHeadReviewState(repo: string, sha: string): ReturnType<typeof headReviewState> {
  const runs = listHeadRuns(repo, sha);
  if ("reason" in runs) return runs;
  return headReviewState(runs.stdout);
}

/** What the head's `AI Review` runs and the ledger say about whether it was reviewed. */
export function readHead(repo: string, pr: number, sha: string): AnsweredHeadFacts | { reason: string } {
  const runs = listHeadRuns(repo, sha);
  if ("reason" in runs) return runs;
  let completedConclusions: string[];
  let successRunIds: string[];
  try {
    const list: any[] = JSON.parse(runs.stdout).workflow_runs;
    const finished = list.filter(r => r?.name === AI_REVIEW_WORKFLOW_NAME && r?.status === "completed");
    completedConclusions = finished.map(r => String(r.conclusion ?? "unknown"));
    successRunIds = finished.filter(r => r.conclusion === "success" && r.id != null).map(r => String(r.id));
  } catch {
    return { reason: "run list not readable" };
  }

  // The ledger is read only when a run could have written a round; the
  // coverage rule never needs it otherwise. A ledger that could not be read
  // is still the uncovered, error-side reading, but it says WHY (#4022): it
  // is not "no measured round", which means the ledger was read and holds none.
  let roundMeasured = false;
  let waived = false;
  let ledgerUnread: string | undefined;
  if (completedConclusions.includes("success")) {
    // No `--slurp`: it needs gh 2.48, and a gh older than that (Ubuntu 24.04
    // packages 2.45) refuses it. `--paginate` alone is on every gh.
    const c = gh(["api", "--paginate", `repos/${repo}/issues/${pr}/comments`]);
    if (c.status !== 0) {
      const why = ((c.stderr ?? "").trim().split("\n")[0] ?? "").slice(0, 50) || `exit ${c.status}`;
      ledgerUnread = `the comments could not be listed (${why})`;
    } else {
      try {
        const sel = selectLedgerComment(
          jsonValues(c.stdout)
            .flat(2)
            .map((x: any) => ({ id: x?.id, body: x?.body, login: x?.user?.login, type: x?.user?.type })),
        );
        if (sel.status === AI_REVIEW_LEDGER_READ) {
          const ledger = readLedger(sel.comment.body);
          if (ledger.status === AI_REVIEW_LEDGER_READ) {
            roundMeasured = headCovered(ledger.rounds, sha, successRunIds);
            // #4969: no measured round, but the label may have waived the run.
            // The labels are read only for a head a round already holds (the
            // label is the one fact left to ask). A list that cannot be read is
            // unread, like an unreadable ledger (#4022): never a waiver, never
            // "no round".
            if (!roundMeasured && headWaived(ledger.rounds, sha, successRunIds, [AI_REVIEW_OVERRIDE_LABEL])) {
              const l = gh(["api", "--paginate", `repos/${repo}/issues/${pr}/labels`, "--jq", ".[].name"]);
              if (l.status === 0) {
                const labels = (l.stdout ?? "").split("\n").map(s => s.trim()).filter(s => s !== "");
                waived = headWaived(ledger.rounds, sha, successRunIds, labels);
              } else {
                const why = ((l.stderr ?? "").trim().split("\n")[0] ?? "").slice(0, 50) || `exit ${l.status}`;
                ledgerUnread = `the pull request's labels could not be listed (${why})`;
              }
            }
          } else ledgerUnread = "the ledger comment is unreadable";
        } else if (sel.status !== AI_REVIEW_LEDGER_ABSENT) {
          ledgerUnread = "which comment is the ledger could not be established";
        }
      } catch {
        ledgerUnread = "the comments were not readable JSON";
      }
    }
  }
  return { completedConclusions, roundMeasured, ...(waived ? { waived } : {}), ...(ledgerUnread ? { ledgerUnread } : {}) };
}

/**
 * Every top-level JSON array or object in `text`, in order. `gh api --paginate`
 * can print each page's array one after another (`[..][..]`), which is not one
 * document; `--slurp` would wrap them but is not on older gh. A single document, or a slurped `[[..],[..]]`, is one
 * value, so both read.
 */
export function jsonValues(text: string): any[] {
  const out: any[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[" || ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) out.push(JSON.parse(text.slice(start, i + 1)));
      if (depth < 0) throw new Error("unbalanced JSON");
    }
  }
  if (depth !== 0 || inString) throw new Error("truncated JSON");
  return out;
}

export function main(argv: string[]): number {
  const args = parseArgs(argv);
  if ("error" in args) {
    console.error(`ai-review-answered: ${args.error}`);
    return ANSWERED_NOT_WRITTEN;
  }
  if (args.pr === null) {
    console.log(
      `ai-review-answered: no pull request on this event, so no status is set on ${args.sha}. ` +
        "The context never reports for it and a required context refuses the merge (ADR-045 decision 6).",
    );
    return 0;
  }

  const read = readThreads(args.repo, args.pr);
  // #3848: the status carries a count and one thread; the log names them all,
  // from the same `owedReplies` reading the status was decided on.
  const citedText = citedTextReader(args.repo, args.pr, args.sha);
  if ("threads" in read) {
    // #4289: every thread that still blocks the merge, `resolve (...)` ones
    // included: the same lines `ai-review-reply --list` prints.
    const reading = openFindingLines(read.threads, citedText);
    if (reading.status === "MEASURED") {
      for (const line of reading.lines) console.log(line);
    } else {
      console.log(`ai-review-answered: open threads not read: ${reading.reason}`);
    }
  }
  const head = readHead(args.repo, args.pr, args.sha);
  let decision = answeredStatus({
    trigger: args.trigger,
    threads: "threads" in read ? read.threads : null,
    threadsReason: "reason" in read ? read.reason : undefined,
    // A review that could not be read covers nothing: the error-side reading.
    head: "reason" in head ? { completedConclusions: [], roundMeasured: false } : head,
    headSha: args.sha,
    citedText,
  });
  // An unreadable run list is not "no review has finished": say so, and never
  // let it read as success or as a head left pending with no reason given.
  if ("reason" in head && (!decision.write || decision.state !== "failure")) {
    // The status description holds 140 characters: shorten the reason, never the remedy.
    const prefix = "AI Review not read: ";
    const room = 140 - prefix.length - UNREAD_REMEDY.length - 2;
    const reason = head.reason.length > room ? `${head.reason.slice(0, Math.max(0, room - 1))}…` : head.reason;
    decision = { write: true, state: "error", description: `${prefix}${reason}. ${UNREAD_REMEDY}` };
  }

  if (!decision.write) {
    console.log(`ai-review-answered: ${decision.reason}; writes nothing on ${args.sha}.`);
    return 0;
  }
  const description =
    decision.description.length > 140 ? `${decision.description.slice(0, 139)}…` : decision.description;
  const set = gh([
    "api", "-X", "POST", `repos/${args.repo}/statuses/${args.sha}`,
    "-f", `state=${decision.state}`,
    "-f", `context=${AI_REVIEW_ANSWERED_CONTEXT}`,
    "-f", `description=${description}`,
  ]);
  if (set.status !== 0) {
    console.error(`ai-review-answered: could not set the status: ${(set.stderr ?? "").trim()}`);
    return ANSWERED_NOT_WRITTEN;
  }
  console.log(`ai-review-answered: ${decision.state} on ${args.sha} — ${description}`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
