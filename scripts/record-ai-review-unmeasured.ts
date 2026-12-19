#!/usr/bin/env bun
/**
 * Record WHICH kind of unmeasured each UNMEASURED review round was (#1486).
 *
 * ```
 * bun scripts/record-ai-review-unmeasured.ts --repo owner/name --limit 45
 * bun scripts/record-ai-review-unmeasured.ts --repo owner/name --pr 1486 --write
 * bun scripts/record-ai-review-unmeasured.ts --repo owner/name --head-sha <sha> --write
 * ```
 *
 * Reads each pull request's AI-review ledger comment, and for every round it
 * holds that recorded `findings: null`, fetches that round's FULL job log and
 * asks `classifyUnmeasuredRound` which state it was in. For every round that
 * recorded findings, it reads the same log for whether any reached the pull
 * request (`classifyPostedRound`, #3131). Prints the split.
 * With `--write`, splices the readings back into the ledger comment.
 *
 * ## Why this is a script and not a step in the ai-review job
 *
 * The obvious place is the persist step, which writes the round. It cannot
 * reach the evidence: a later step cannot read an earlier step's stdout
 * (`AI_REVIEW_APP_INSTALL_CAUSE`, #803), the Actions log endpoint does not
 * serve a job that is still running, and `test/ai-review-payload-reading.test.ts`
 * AC-6 forbids the action's skip prose anywhere in the generated script. So
 * the reading is only available from outside the run, after it ends.
 *
 * **And the logs expire.** That was the whole urgency of #1486: each day a
 * round goes unclassified, another population becomes permanently
 * unmeasurable.
 *
 * ## What runs it now, and what `--head-sha` is for
 *
 * #1488. `lib/scaffold/ai-review-unmeasured-workflow.ts` generates a second
 * workflow, triggered on `workflow_run: completed` for the AI review
 * workflow. That event fires after the job ends, which is the first moment
 * the log is served, and it hands this script the finished run's head sha.
 *
 * Running it by hand over a window still works and is still worth doing for
 * rounds written before the workflow existed — their logs are the ones with
 * a deadline.
 *
 * ## It is a recorder, and it refuses rather than guesses
 *
 *  - the FULL log, never `--log-failed`. The skip line is emitted by a step
 *    that SUCCEEDS, so `--log-failed` returns 0 bytes on a declined run —
 *    measured on run 40047304108. Never the clock either: #1485 has
 *    no-payload runs at 4m11s–5m35s and a real review at 2m16s.
 *  - a log it could not fetch is recorded as `log_unreadable` by name. It is
 *    not "no skip line found", which is the conflation the issue exists to
 *    fix, one level down.
 *  - a ledger `readLedger` refuses is SKIPPED, never rewritten. Replacing a
 *    ledger holding seven rounds with one holding this pass is the worst
 *    thing this can do and is invisible afterwards.
 *  - the spliced body is read back through the real `readLedger` and the
 *    rounds compared before anything is sent. `replaceLedgerJsonBlock` finds
 *    the fence itself and is therefore a second reader of those bytes; this
 *    read-back is what closes it.
 *  - a round that already carries a reading is left alone and costs no
 *    fetch, so a later expiry can never overwrite a reading taken while the
 *    log still existed.
 */

import { spawnSync } from "node:child_process";

import {
  AI_REVIEW_JOB_LOG_READ,
  AI_REVIEW_JOB_LOG_UNREADABLE,
  AI_REVIEW_LEDGER_POSTED_KEY,
  AI_REVIEW_UNMEASURED_NOT_RECORDED,
  annotatePostedRounds,
  annotateUnmeasuredRounds,
  readRecordedUnmeasuredState,
  replaceLedgerJsonBlock,
  type JobLogReading,
} from "../lib/ai-review-unmeasured.ts";
import {
  AI_REVIEW_LEDGER_ABSENT,
  AI_REVIEW_LEDGER_BOT_LOGIN_NAME,
  AI_REVIEW_LEDGER_READ,
  AI_REVIEW_LEDGER_ROUNDS_KEY,
  ledgerPartBodies,
  ledgerPartOf,
  ledgerPartsDeclared,
  ledgerUnreadable,
  readLedger,
  selectLedgerComment,
  splitLedgerBodies,
  type LedgerCandidate,
  type LedgerSelection,
} from "../lib/ai-review-rounds.ts";
import {
  AI_REVIEW_LEDGER_MAX_BODY,
  AI_REVIEW_LEDGER_PART_CHUNK_BYTES,
} from "../lib/scaffold/ai-review-step.ts";

/** One exported exit code, so there is a single refusal path to mutate. */
export const RECORD_UNMEASURED_FAILED = 1;

interface Args {
  repo: string;
  prs: number[];
  limit: number;
  write: boolean;
  /**
   * Resolve the pull requests from a COMMIT rather than naming them (#1488).
   *
   * What the `workflow_run: completed` job knows about the run that just
   * finished is its head sha. It also has `workflow_run.pull_requests`, and
   * that field is the wrong reading: GitHub leaves it EMPTY for a pull
   * request opened from a fork, so a workflow built on it would classify the
   * rounds it could see and skip the ones it could not, silently — the same
   * shape as the conflation this whole feature exists to undo.
   */
  headSha: string;
}

function parseArgs(argv: readonly string[]): Args | { error: string } {
  const out: Args = { repo: "", prs: [], limit: 45, write: false, headSha: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--write") out.write = true;
    else if (a === "--repo") out.repo = argv[++i] ?? "";
    else if (a === "--head-sha") {
      const sha = argv[++i] ?? "";
      // Validated, because it reaches an API path. A sha that is not one is
      // refused by name rather than sent and allowed to 404 — a 404 and an
      // empty pull-request list are the two readings this must keep apart.
      if (!/^[0-9a-f]{7,40}$/.test(sha)) {
        return { error: `--head-sha needs a commit sha, got ${JSON.stringify(sha)}` };
      }
      out.headSha = sha;
    } else if (a === "--pr") {
      const n = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isSafeInteger(n) || n < 1) return { error: `--pr needs a number, got ${argv[i]}` };
      out.prs.push(n);
    } else if (a === "--limit") {
      const n = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isSafeInteger(n) || n < 1) return { error: `--limit needs a number` };
      out.limit = n;
    } else return { error: `unknown argument ${a}` };
  }
  if (!out.repo) return { error: "--repo owner/name is required" };
  return out;
}

function gh(args: string[], maxBuffer = 256 * 1024 * 1024) {
  return spawnSync("gh", args, { encoding: "utf8", maxBuffer });
}

/**
 * The pull requests to walk: the ones named, the ones carrying a commit, else
 * the most recent `limit`.
 *
 * The `--head-sha` branch is what the `workflow_run: completed` workflow uses
 * (#1488), and its two zero-length answers are different facts kept apart:
 *
 *  - `gh` exited non-zero — the reading could not be taken. An ERROR, so the
 *    job goes red rather than reporting a clean pass over nothing.
 *  - `gh` exited zero and listed nothing — the commit is on no pull request,
 *    which is a `merge_group` run's commit. A push to the default branch is
 *    NOT such a case: the endpoint lists the merged pull request, so a squash
 *    sha resolves to it (run 50466831532, 2026-12-19; #4897). An empty list, and the caller's `TOTAL` says so.
 */
function resolvePullRequests(args: Args): number[] | { error: string } {
  if (args.prs.length > 0) return args.prs;
  if (args.headSha) {
    const r = gh([
      "api", `repos/${args.repo}/commits/${args.headSha}/pulls`, "-q", ".[].number",
    ]);
    if (r.status !== 0) {
      return {
        error:
          `gh api repos/${args.repo}/commits/${args.headSha}/pulls exited ${r.status}: ` +
          `${(r.stderr ?? "").trim().slice(0, 300)} — UNMEASURED, not "no pull request"`,
      };
    }
    return (r.stdout ?? "").split("\n").map(s => s.trim()).filter(Boolean).map(Number);
  }
  const r = gh([
    "pr", "list", "--repo", args.repo, "--state", "all",
    "--limit", String(args.limit), "--json", "number", "-q", ".[].number",
  ]);
  if (r.status !== 0) return { error: `gh pr list failed: ${(r.stderr ?? "").trim()}` };
  return (r.stdout ?? "").split("\n").map(s => s.trim()).filter(Boolean).map(Number);
}

/**
 * Which comment on a pull request is the ledger, or why that is not knowable.
 *
 * **The AUTHOR is read, and the whole list is walked before anything is
 * chosen.** This used to select on the marker alone and return the first hit
 * — and the marker is a quotable string, so on #1319 and #1386 TWO comments
 * carry it: the ledger, and a `type: "User"` comment that quotes it while
 * discussing it (measured against the live API, #1412). It took the right
 * one on both, by the API's oldest-first ordering and not by any clause,
 * and then PATCHed it. `selectLedgerComment` holds the decision now: this
 * function's job is to produce candidates and to keep a failed read from
 * reading as an absent ledger.
 */
function ledgerComment(
  repo: string,
  pr: number,
): { selection: LedgerSelection; comments: LedgerCandidate[] } {
  const none: LedgerCandidate[] = [];
  const selection = ledgerSelection(repo, pr, none);
  return { selection, comments: none };
}

function ledgerSelection(repo: string, pr: number, listOut: LedgerCandidate[]): LedgerSelection {
  const r = gh([
    "api", "--paginate", `repos/${repo}/issues/${pr}/comments`,
    // `?  // null` on both author fields, not a bare `.user.login`. A
    // comment whose author block is absent would make jq error and take the
    // WHOLE pull request to UNREADABLE; it is simply not a candidate, and
    // over-refusing on one unrelated comment is its own silent cost.
    "-q",
    ".[] | select(.body != null) | {id, body, login: (.user.login? // null), type: (.user.type? // null)} | @json",
  ]);
  if (r.status !== 0) {
    // NOT absent. A list this script could not read is not a pull request
    // with no ledger on it, and the destructive branch downstream is the one
    // that writes when it believes there is nothing there.
    return ledgerUnreadable(
      `gh api repos/${repo}/issues/${pr}/comments exited ${r.status}: ` +
        `${(r.stderr ?? "").trim().slice(0, 300)}`,
    );
  }
  // `@json` through `gh -q` prints the object's JSON text RAW, one per line,
  // so ONE parse. The first draft parsed twice, every line threw, the throw
  // was swallowed, and six pull requests that all have a ledger reported
  // "no ledger comment" — the fail-open shape this repository's own rules
  // open with. A line that will not parse is now counted and named.
  let unparseable = 0;
  const candidates: LedgerCandidate[] = [];
  for (const line of (r.stdout ?? "").split("\n")) {
    if (!line.trim()) continue;
    try {
      candidates.push(JSON.parse(line) as LedgerCandidate);
    } catch {
      unparseable++;
    }
  }
  listOut.push(...candidates);
  const selection = selectLedgerComment(candidates);
  if (unparseable > 0 && selection.status === AI_REVIEW_LEDGER_ABSENT) {
    // A partial list that held no ledger is not a list that held no ledger.
    return ledgerUnreadable(
      `${unparseable} comment line(s) could not be parsed and no ledger was found in ` +
        "the ones that could, so this pull request's reading is incomplete",
    );
  }
  return selection;
}

/**
 * The FULL log for the run a round recorded.
 *
 * `--log`, with the attempt the round recorded. Every failure is an
 * UNREADABLE reading carrying its reason, never an empty string: an empty log
 * is a perfectly good log of a run that was declined.
 */
function fetchJobLog(repo: string, run: unknown, attempt: unknown): JobLogReading {
  if (typeof run !== "string" || !/^[0-9]+$/.test(run)) {
    return {
      status: AI_REVIEW_JOB_LOG_UNREADABLE,
      reason: `the round recorded ${JSON.stringify(run)} as its run id, which is not one`,
    };
  }
  const args = ["run", "view", run, "--repo", repo, "--log"];
  if (typeof attempt === "string" && /^[0-9]+$/.test(attempt)) args.push("--attempt", attempt);
  const r = gh(args);
  if (r.status !== 0) {
    return {
      status: AI_REVIEW_JOB_LOG_UNREADABLE,
      reason: `gh run view ${run} --log exited ${r.status}: ${(r.stderr ?? "").trim().slice(0, 300)}`,
    };
  }
  if (typeof r.stdout !== "string") {
    return { status: AI_REVIEW_JOB_LOG_UNREADABLE, reason: `gh run view ${run} wrote nothing` };
  }
  return { status: AI_REVIEW_JOB_LOG_READ, text: r.stdout };
}

/** One API write the recorder makes to a pull request's ledger comments. */
export type LedgerWrite =
  | { method: "PATCH"; id: number; body: string }
  | { method: "POST"; body: string }
  | { method: "DELETE"; id: number };

function isContinuation(c: LedgerCandidate): boolean {
  return (
    c.type === "Bot" && c.login === AI_REVIEW_LEDGER_BOT_LOGIN_NAME && ledgerPartOf(c.body) !== null
  );
}

/**
 * The writes that put `nextBody` (the whole ledger, one-comment shape, rounds
 * annotated) on the pull request, in the persist step's order, or why not.
 *
 * A one-comment ledger whose body fits is ONE PATCH. A ledger that was split,
 * or whose body is over `AI_REVIEW_LEDGER_MAX_BODY`, is written across parts:
 *  1. continuations of a total that is not the ledger's (orphans of an earlier
 *     failed write) are deleted;
 *  2. the new continuations are POSTed, under a total the old ledger does not
 *     declare, so no reader finds a part of the new beside the old;
 *  3. the ledger comment is PATCHed last, which flips the reader to the new;
 *  4. the old continuations are deleted.
 * Before anything is sent, the comment list as it would stand after EACH write
 * is read back through `selectLedgerComment` and `readLedger`, and must hold
 * the rounds `nextBody` holds: a plan no reader can read whole is not sent.
 */
export function ledgerWrites(
  comments: readonly LedgerCandidate[],
  selected: { id: number; body: string },
  nextBody: string,
): { writes: LedgerWrite[] } | { error: string } {
  const raw = comments.find(c => c.id === selected.id);
  const oldTotal = (raw === undefined ? null : ledgerPartsDeclared(raw.body)) ?? 0;
  const fits = Buffer.byteLength(nextBody, "utf8") <= AI_REVIEW_LEDGER_MAX_BODY;
  if (readLedger(nextBody).status !== AI_REVIEW_LEDGER_READ) return { error: "the rewritten ledger does not read" };
  if (oldTotal === 0 && fits) {
    return { writes: [{ method: "PATCH", id: selected.id, body: nextBody }] };
  }

  const open = nextBody.indexOf("\n```json\n");
  const close = open === -1 ? -1 : nextBody.indexOf("\n```", open + "\n```json\n".length);
  if (open === -1 || close === -1) return { error: "the rewritten ledger's json block could not be located" };
  const chunks = splitLedgerBodies(
    nextBody.slice(open + "\n```json\n".length, close),
    AI_REVIEW_LEDGER_PART_CHUNK_BYTES,
    oldTotal === 0 ? null : oldTotal,
  );
  if (chunks === null) return { error: "the ledger could not be cut into parts" };
  const bodies = ledgerPartBodies(nextBody, chunks);
  if (bodies === null) return { error: "the ledger's parts could not be built" };
  const tooBig = bodies.findIndex(b => Buffer.byteLength(b, "utf8") > AI_REVIEW_LEDGER_MAX_BODY);
  if (tooBig !== -1) return { error: `part ${tooBig + 1} of ${bodies.length} is over ${AI_REVIEW_LEDGER_MAX_BODY} bytes` };

  const continuations = comments.filter(isContinuation);
  const writes: LedgerWrite[] = [];
  for (const c of continuations) {
    if (ledgerPartOf(c.body)?.total !== oldTotal) writes.push({ method: "DELETE", id: c.id as number });
  }
  for (let k = 2; k <= bodies.length; k++) writes.push({ method: "POST", body: bodies[k - 1] });
  writes.push({ method: "PATCH", id: selected.id, body: bodies[0] });
  for (const c of continuations) {
    if (ledgerPartOf(c.body)?.total === oldTotal) writes.push({ method: "DELETE", id: c.id as number });
  }

  // Replay, one write at a time: the ledger reads whole after each.
  const want = readLedger(nextBody);
  if (want.status !== AI_REVIEW_LEDGER_READ) return { error: "the rewritten ledger does not read" };
  const wantRounds = JSON.stringify(want.rounds);
  let list: LedgerCandidate[] = comments.map(c => ({ ...c }));
  let nextId = Math.max(0, ...comments.map(c => (typeof c.id === "number" ? c.id : 0))) + 1;
  // Before the PATCH the reader must still find the old ledger whole; from it on, the new.
  const was = readLedger(selected.body);
  if (was.status !== AI_REVIEW_LEDGER_READ) return { error: "the ledger being replaced does not read" };
  const wasRounds = JSON.stringify(was.rounds);
  let flipped = false;
  for (const [i, w] of writes.entries()) {
    if (w.method === "DELETE") list = list.filter(c => c.id !== w.id);
    else if (w.method === "POST") {
      list.push({ id: nextId++, body: w.body, login: AI_REVIEW_LEDGER_BOT_LOGIN_NAME, type: "Bot" });
    } else {
      list = list.map(c => (c.id === w.id ? { ...c, body: w.body } : c));
      flipped = true;
    }
    const where = `write ${i + 1} of ${writes.length} (${w.method})`;
    const sel = selectLedgerComment(list);
    if (sel.status !== AI_REVIEW_LEDGER_READ) {
      return { error: `after ${where} the ledger would not read whole (${sel.status})` };
    }
    const got = readLedger(sel.comment.body);
    if (got.status !== AI_REVIEW_LEDGER_READ || JSON.stringify(got.rounds) !== (flipped ? wantRounds : wasRounds)) {
      return { error: `after ${where} the ledger would not read as the rounds it holds` };
    }
  }
  return { writes };
}

function runWrite(repo: string, pr: number, w: LedgerWrite) {
  if (w.method === "POST") {
    return gh(["api", "--method", "POST", `repos/${repo}/issues/${pr}/comments`, "-f", `body=${w.body}`]);
  }
  const url = `repos/${repo}/issues/comments/${w.id}`;
  return w.method === "PATCH"
    ? gh(["api", "--method", "PATCH", url, "-f", `body=${w.body}`])
    : gh(["api", "--method", "DELETE", url]);
}

export function main(argv: readonly string[]): number {
  const parsed = parseArgs(argv);
  if ("error" in parsed) {
    console.error(`record-ai-review-unmeasured: ${parsed.error}`);
    return RECORD_UNMEASURED_FAILED;
  }
  const prs = resolvePullRequests(parsed);
  if ("error" in prs) {
    console.error(`record-ai-review-unmeasured: ${prs.error}`);
    return RECORD_UNMEASURED_FAILED;
  }

  const totals: Record<string, number> = {};
  let skipped = 0;

  // Named, because `TOTAL: nothing unmeasured` over zero pull requests and
  // the same line over forty is the one sentence this script must never let
  // a reader confuse. A `--head-sha` on no pull request is the ordinary
  // merge-group and push case, not a fault.
  if (parsed.headSha && prs.length === 0) {
    console.log(`${parsed.headSha}: on no pull request — nothing to classify`);
  }

  for (const pr of prs) {
    const { selection: selected } = ledgerComment(parsed.repo, pr);
    if (selected.status === AI_REVIEW_LEDGER_ABSENT) {
      console.log(`#${pr}: no ledger comment`);
      continue;
    }
    if (selected.status !== AI_REVIEW_LEDGER_READ) {
      // AMBIGUOUS or UNFETCHED. Counted as refused rather than skipped
      // silently: this is the branch where a wrong comment would have been
      // read, annotated and PATCHed, and nothing afterwards could say so.
      console.log(`#${pr}: ledger SKIPPED (${selected.status}) — ${selected.reason}`);
      skipped++;
      continue;
    }
    const comment = selected.comment;
    const reading = readLedger(comment.body);
    if (reading.status !== AI_REVIEW_LEDGER_READ) {
      // REFUSED, and named. Writing here is the destructive case.
      console.log(`#${pr}: ledger SKIPPED (${reading.status})`);
      skipped++;
      continue;
    }

    const doc = JSON.parse(
      comment.body.slice(
        comment.body.indexOf("\n", comment.body.indexOf("```json")) + 1,
        comment.body.indexOf("\n```", comment.body.indexOf("```json")),
      ),
    ) as unknown;
    const rawRounds = Array.isArray(doc)
      ? doc
      : ((doc as Record<string, unknown>)[AI_REVIEW_LEDGER_ROUNDS_KEY] as unknown[]);

    const fetchLog = (round: Record<string, unknown>) =>
      fetchJobLog(parsed.repo, round.run, round.attempt);
    const unmeasured = annotateUnmeasuredRounds(rawRounds, fetchLog);
    // #3131 (CRC-M12): the rounds WITH findings, under their own key — whether
    // any reached the pull request. The two passes read disjoint rounds, so a
    // round costs at most one log fetch.
    const out = annotatePostedRounds(unmeasured.rounds, fetchLog);
    for (const [state, n] of Object.entries(unmeasured.counts)) totals[state] = (totals[state] ?? 0) + n;
    for (const [state, n] of Object.entries(out.counts)) {
      const k = `${AI_REVIEW_LEDGER_POSTED_KEY}: ${state}`;
      totals[k] = (totals[k] ?? 0) + n;
    }
    const recorded = unmeasured.recorded + out.recorded;

    const already = rawRounds.filter(
      r =>
        readRecordedUnmeasuredState(r) !== AI_REVIEW_UNMEASURED_NOT_RECORDED ||
        (typeof r === "object" && r !== null && Object.hasOwn(r, AI_REVIEW_LEDGER_POSTED_KEY)),
    ).length;
    const split =
      [
        ...Object.entries(unmeasured.counts).map(([k, v]) => `${k} ${v}`),
        ...Object.entries(out.counts).map(([k, v]) => `${AI_REVIEW_LEDGER_POSTED_KEY}: ${k} ${v}`),
      ].join(", ") || "none";
    console.log(
      `#${pr}: ${rawRounds.length} round(s), ${recorded} newly classified, ` +
        `${already} already recorded — ${split}`,
    );

    if (!parsed.write || recorded === 0) continue;

    const nextDoc = Array.isArray(doc) ? out.rounds : { ...(doc as object), rounds: out.rounds };
    const nextBody = replaceLedgerJsonBlock(comment.body, nextDoc);
    if (nextBody === null) {
      console.error(`#${pr}: REFUSED to write — the fenced block could not be located`);
      skipped++;
      continue;
    }
    // READ BACK BEFORE SENDING. `replaceLedgerJsonBlock` locates the fence
    // itself; this is the real reader agreeing that what it produced is a
    // ledger with the same rounds in it.
    const verify = readLedger(nextBody);
    if (
      verify.status !== AI_REVIEW_LEDGER_READ ||
      verify.rounds.length !== reading.rounds.length ||
      verify.rounds.some((r, i) => r.measured !== reading.rounds[i].measured)
    ) {
      console.error(`#${pr}: REFUSED to write — the rewritten body does not read back`);
      skipped++;
      continue;
    }

    // READ AGAIN JUST BEFORE WRITING (PR #3164 round 2). The log fetches above
    // take seconds, and a persist step that wrote a round meanwhile would be
    // overwritten by this body, built from the earlier read. A ledger that
    // moved is left alone: the run its persist step belongs to starts this
    // recorder again when it finishes, and that run reads every round.
    // An unreadable re-read is a refusal, as at the first read.
    const { selection: again, comments: againComments } = ledgerComment(parsed.repo, pr);
    if (again.status !== AI_REVIEW_LEDGER_READ) {
      const why = "reason" in again ? ` — ${again.reason}` : "";
      console.log(`#${pr}: ledger SKIPPED on the re-read before writing (${again.status})${why}`);
      skipped++;
      continue;
    }
    if (again.comment.id !== comment.id || again.comment.body !== comment.body) {
      console.log(
        `#${pr}: NOT written — the ledger changed while its logs were read, so this body is stale; ` +
          "the next run reads it again",
      );
      continue;
    }

    const plan = ledgerWrites(againComments, again.comment, nextBody);
    if ("error" in plan) {
      console.error(`#${pr}: REFUSED to write — ${plan.error}`);
      skipped++;
      continue;
    }
    for (const w of plan.writes) {
      const r = runWrite(parsed.repo, pr, w);
      if (r.status !== 0) {
        console.error(`#${pr}: ${w.method} failed: ${(r.stderr ?? "").trim()}`);
        skipped++;
        break;
      }
    }
  }

  const summary = Object.entries(totals).sort().map(([k, v]) => `${k} ${v}`).join(", ");
  console.log(`\nTOTAL: ${summary || "nothing unmeasured"}${skipped ? ` (${skipped} refused)` : ""}`);
  return skipped > 0 ? RECORD_UNMEASURED_FAILED : 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
