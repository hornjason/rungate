#!/usr/bin/env bun
/**
 * Decide whether `ai-review-override` may waive a BLOCKED review (#4187, #4316).
 *
 * Usage:
 *   bunx rungate ai-review-waiver --repo owner/name --pr <n> --head-sha <sha> \
 *     --merge-sha <sha> [--payload <findings.json>] [--actors a,b]
 *
 * `--merge-sha` is the commit the reviewer read: every cited line is read there.
 * A `ruling: <comment url>` line in the newest waiver comment names the Decisions
 * ruling a repeated finding needs (CRC-N9, ADR-052): the comment is fetched, and the
 * issue it sits on is read from the comment itself, not from the link.
 * The successors are the issues the newest waiver comment cites, one
 * `successor #N: file:line` line each; their bodies are fetched so the decision
 * can check each quotes its finding's place.
 *
 * Gathers the facts over REST and hands them to `decideWaiver`
 * (`lib/ai-review-waiver.ts`), which holds every condition. Nothing is decided
 * here. A fact the API could not return is passed on as `null`, which the
 * decision refuses as UNMEASURED: a failed read is never a waiver.
 *
 * `--payload` is the round being decided, not yet in the ledger on the route
 * that adjudicated it. Without it (the unchanged-diff route, where no review
 * ran) the ledger's own last round is the one decided.
 *
 * `--actors` is the allow-list, comma separated; empty or absent means the
 * repository owner alone.
 *
 * Exit 0 prints one `ai-review-waiver: WAIVE` line. Exit WAIVER_REFUSED prints
 * one `ai-review-waiver: REFUSE <condition>` line naming the first condition
 * that failed. Every refusal routes through the one constant.
 */

import { readFileSync } from "node:fs";
import {
  AI_REVIEW_LEDGER_READ,
  readLedger,
  selectLedgerComment,
  type ReviewFinding,
} from "../lib/ai-review-rounds";
import {
  AI_REVIEW_WAIVER_MARKER,
  AI_REVIEW_WAIVER_WINDOW_MS,
  citedRuling,
  citedSuccessors,
  closingIssues,
  decideWaiver,
  type WaiverComment,
  type WaiverIssue,
  type WaiverLabelEvent,
  type WaiverRound,
  type WaiverRuling,
} from "../lib/ai-review-waiver";
import { resolveGitHubToken } from "../lib/github";

/** The one exit code for "the waiver is refused". */
export const WAIVER_REFUSED = 1;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const API = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
const TOKEN = resolveGitHubToken() ?? "";

/**
 * One REST call. REST through `fetch` and not `gh`: this runs in the job's
 * last step, after the reviewer, and a `gh` resolved from a PATH the reviewer
 * may have written is a reader of the facts the waiver is decided on.
 */
async function api(path: string, accept = "application/vnd.github+json"): Promise<{ status: number; body: string; link: string }> {
  try {
    const r = await fetch(`${API}/${path}`, {
      headers: { Accept: accept, ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}), "X-GitHub-Api-Version": "2022-11-28" },
    });
    return { status: r.status, body: await r.text(), link: r.headers.get("link") ?? "" };
  } catch {
    return { status: 0, body: "", link: "" };
  }
}

/** A paginated REST list, flattened; `null` when any page failed. */
async function list(path: string): Promise<any[] | null> {
  const out: any[] = [];
  for (let page = 1; page <= 30; page++) {
    const r = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (r.status !== 200) return null;
    try {
      const rows = JSON.parse(r.body);
      if (!Array.isArray(rows)) return null;
      out.push(...rows);
      if (rows.length < 100 || !/rel="next"/.test(r.link)) return out;
    } catch {
      return null;
    }
  }
  return null;
}

function refuse(failed: string, reason: string): never {
  console.log(`ai-review-waiver: REFUSE ${failed}: ${reason}`);
  process.exit(WAIVER_REFUSED);
}

const repo = arg("repo");
const pr = Number(arg("pr"));
const headSha = arg("head-sha") ?? "";
const mergeSha = arg("merge-sha") ?? "";
if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isInteger(pr) || pr < 1 || !headSha) {
  refuse("unmeasured", "usage: ai-review-waiver --repo <owner/name> --pr <n> --head-sha <sha> --merge-sha <sha> [--payload <path>] [--actors a,b]");
}
const owner = repo.split("/")[0];
const actorsArg = (arg("actors") ?? "").split(",").map(s => s.trim()).filter(Boolean);
const allowList = actorsArg.length > 0 ? actorsArg : [owner];

const prComments = await list(`repos/${repo}/issues/${pr}/comments`);
if (prComments === null) refuse("unmeasured", "the pull request's comments could not be listed");

// The ledger's rounds, then the round being decided when it is not in it yet.
const selection = selectLedgerComment(
  prComments.map((x: any) => ({ id: x?.id, body: x?.body, login: x?.user?.login, type: x?.user?.type })),
);
if (selection.status !== AI_REVIEW_LEDGER_READ) refuse("a", "no readable ledger comment, so the earlier rounds are not known");
const ledger = readLedger(selection.comment.body);
if (ledger.status !== AI_REVIEW_LEDGER_READ) refuse("a", "the ledger comment is unreadable, so the earlier rounds are not known");
const rounds: WaiverRound[] = ledger.rounds.map(r => ({ sha: r.sha, readSha: r.mergeSha, findings: r.findings }));

const payloadPath = arg("payload");
if (payloadPath) {
  let findings: ReviewFinding[];
  try {
    const raw = JSON.parse(readFileSync(payloadPath, "utf8"));
    findings = Array.isArray(raw) ? raw : raw?.findings;
    if (!Array.isArray(findings)) throw new Error("no findings array");
  } catch (e) {
    refuse("unmeasured", `the findings payload could not be read: ${(e as Error).message}`);
  }
  const lastLedger = rounds[rounds.length - 1];
  if (lastLedger?.sha === headSha) rounds.pop();
  rounds.push({ sha: headSha, readSha: mergeSha, findings });
}

// The blobs are read up front: `decideWaiver` asks for them synchronously, and which
// ones it asks for is known — each blocking finding's file at its round's sha.
const blobs = new Map<string, string | null>();
for (const round of rounds) {
  for (const file of new Set(round.findings.map(f => (typeof f.file === "string" ? f.file : "")).filter(Boolean))) {
    const encoded = file.split("/").map(encodeURIComponent).join("/");
    if (round.readSha === "") { blobs.set(`\0${file}`, null); continue; }
    const r = await api(`repos/${repo}/contents/${encoded}?ref=${round.readSha}`, "application/vnd.github.raw");
    blobs.set(`${round.readSha}\0${file}`, r.status === 200 && round.readSha !== "" ? r.body : null);
  }
}
const readBlob = (sha: string, file: string): string | null => blobs.get(`${sha}\0${file}`) ?? null;

const events = await list(`repos/${repo}/issues/${pr}/events`);
const labelEvents: WaiverLabelEvent[] | null =
  events === null
    ? null
    : events.map((e: any) => ({
        event: String(e?.event ?? ""),
        label: String(e?.label?.name ?? ""),
        actor: String(e?.actor?.login ?? ""),
        createdAt: String(e?.created_at ?? ""),
      }));

const now = new Date();
const since = new Date(now.getTime() - AI_REVIEW_WAIVER_WINDOW_MS).toISOString();
const repoComments = await list(`repos/${repo}/issues/comments?since=${since}`);
const toComment = (x: any): WaiverComment => ({
  body: String(x?.body ?? ""),
  createdAt: String(x?.created_at ?? ""),
  issueNumber: Number(String(x?.issue_url ?? "").split("/").pop()),
});

// Every issue the newest marker comment cites, with its body: `decideWaiver` reads the
// body for the finding's `file:line`. A pull request is "missing" (not an issue).
const successors = new Map<number, WaiverIssue | "missing" | null>();
const markerComments = prComments.map(toComment).filter(c => c.body.trimStart().startsWith(AI_REVIEW_WAIVER_MARKER));
for (const c of markerComments.slice(-1)) {
  for (const { issue: n } of citedSuccessors(c.body)) {
    if (successors.has(n)) continue;
    const r = await api(`repos/${repo}/issues/${n}`);
    if (r.status === 404) successors.set(n, "missing");
    else if (r.status !== 200) successors.set(n, null);
    else {
      try {
        const j = JSON.parse(r.body);
        successors.set(n, j.pull_request ? "missing" : { state: j.state === "open" ? "open" : "closed", body: String(j.body ?? "") });
      } catch {
        successors.set(n, null);
      }
    }
  }
}

// The ruling the newest marker comment links (CRC-N9, ADR-052), fetched up front for the same
// reason as the successors. The comment's own `issue_url` says which issue it sits on, never
// the link's claim of it: a link can name the PR's issue while pointing at another comment.
// A link into another repository is "missing" without a read; any other failed read is null.
const linked = markerComments.length > 0 ? citedRuling(markerComments[markerComments.length - 1].body) : null;
let linkedRuling: WaiverRuling | "missing" | null = null;
if (linked !== null) {
  if (linked.repo.toLowerCase() !== repo.toLowerCase()) linkedRuling = "missing";
  else {
    const r = await api(`repos/${repo}/issues/comments/${linked.commentId}`);
    if (r.status === 404) linkedRuling = "missing";
    else if (r.status === 200) {
      try {
        const j = JSON.parse(r.body);
        const issueNumber = Number(String(j?.issue_url ?? "").split("/").pop());
        linkedRuling = Number.isInteger(issueNumber) && issueNumber > 0 ? { issueNumber, body: String(j?.body ?? "") } : null;
      } catch {
        linkedRuling = null;
      }
    }
  }
}

// The issues this pull request closes: a successor is never one of them.
let closing: number[] | null = null;
const prRead = await api(`repos/${repo}/pulls/${pr}`);
if (prRead.status === 200) {
  try {
    const j = JSON.parse(prRead.body);
    closing = closingIssues(repo, String(j?.title ?? ""), String(j?.body ?? ""));
  } catch {
    closing = null;
  }
}

const decision = decideWaiver({
  rounds,
  readBlob,
  prComments: prComments.map(toComment),
  repoMarkerComments: repoComments === null ? null : repoComments.map(toComment).filter(c => c.body.trimStart().startsWith(AI_REVIEW_WAIVER_MARKER)),
  labelEvents,
  allowList,
  issue: n => successors.get(n) ?? null,
  ruling: link => (linked !== null && link.commentId === linked.commentId ? linkedRuling : null),
  closing,
  pr,
  now,
});

if (!decision.waive) refuse(decision.failed, decision.reason);
console.log(`ai-review-waiver: WAIVE ${decision.summary}`);
