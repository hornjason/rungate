/**
 * lib/ai-review-threads.ts — posting a review's findings onto the diff.
 *
 * #1612. Measured 2026-10-25 across every merged pull request on the
 * consumer that runs the generated `ai-review` job: zero review threads,
 * ever. The job's only output has been a GitHub Actions annotation, which
 * lives as long as the run log. A repository that switches
 * `required_conversation_resolution` on against that gets a gate whose
 * population is always empty — satisfied by construction.
 *
 * This module owns the half `reviewThreadRequests` does not: what happened
 * when the comments were sent. That matters because **zero comments posted
 * is the same observation in four different situations** — the review found
 * nothing, the review could not run, the token could not write, or this code
 * is broken. One channel, four mechanisms, which is the sixth shape in
 * `.claude/rules/checks-must-be-able-to-fail.md`. Collapsing them into a
 * boolean is how a producer stays dead without anybody noticing, which is
 * precisely the history being fixed here.
 *
 * So the outcome is NAMED, and exactly one of the names is a refusal.
 *
 * The HTTP call is injected rather than performed. Every decision below is
 * therefore reachable from a test over a recorded response, including the
 * two that only a live fork or a line outside a hunk would otherwise produce.
 */
import { anchorOnlyKey, heldThreadFor, repeatReply } from "./ai-review-rounds";
import type { HeldThread, ThreadReading } from "./ai-review-rounds";
import { REPLY_CONVENTION } from "./finding-reply-disposition";
import { nextCursor } from "./graphql-cursor";
import {
  escapeAnnotation,
  findingsUnanswered,
  repoPathSpelling,
  reviewThreadPlan,
  threadKeyFrom,
} from "./scaffold/ai-review-findings";
import type {
  AiReviewFindingsReading,
  AiReviewThreadRequest,
  CitedTextReader,
  PopulationThread,
} from "./scaffold/ai-review-findings";
import { AI_REVIEW_THREAD_KEY_MARKER } from "./scaffold/ai-review-step";

/**
 * One review thread as the GraphQL query returns it, before anything is
 * trusted about it. Both fields are `unknown`: a partial response drops
 * fields rather than failing, so the shape is asserted here and nowhere else.
 */
export interface RawReviewThread {
  isResolved: unknown;
  /** The body of the thread's FIRST comment — the one the poster wrote. */
  body: unknown;
}

/**
 * Turn what GitHub returned into the reading `carryForwardFromThreads` takes.
 *
 * @param raw the threads, or `null`/`undefined` when the list could not be
 * read at all — a network failure, a missing token, a GraphQL error.
 * @param reason what to call the unreadable case. Only used when `raw` is
 * absent, and it is a parameter because the caller is the only thing that
 * knows which way the fetch failed.
 *
 * ## An unmarked thread is DROPPED, not keyed to the empty string
 *
 * Only a thread carrying the #1618 marker names a finding. Every thread
 * posted before #1618 and every thread a person opened carries none, and
 * they are real threads that are not evidence about any finding. Collapsing
 * them to `""` would make one resolved human comment answer every unkeyable
 * finding on the pull request at once.
 *
 * ## Only the literal `true` is resolution
 *
 * A partial response drops fields rather than failing, and a finding answered
 * by an omission is the silent direction of error. Anything that is not
 * exactly `true` reads as open.
 *
 * ## A thread holding several findings answers each of them (#2838)
 *
 * Findings that share a file and line are posted as one thread, so its body
 * carries one key marker per finding, and each key is read here with the
 * thread's own resolution.
 */
export function threadReading(
  raw: readonly RawReviewThread[] | null | undefined,
  reason: string,
): ThreadReading {
  if (raw === null || raw === undefined) return { status: "UNMEASURED", reason };
  const threads: { key: string; isResolved: boolean }[] = [];
  for (const t of raw) {
    // A NULL NODE IS A THREAD, NOT A CRASH. A GraphQL connection returns a
    // null node for an entry the token cannot see — a thread on a deleted
    // file, or one hidden by a permission — and `t.body` on it throws a
    // TypeError straight past this function's callers. That is the one
    // failure mode this module is built to not have: an undecidable thread
    // is dropped, which carries its finding, and the whole point is that the
    // reading degrades rather than exploding. Dropping is also right on the
    // merits — a node nobody can read names no finding and answers none.
    if (t === null || typeof t !== "object") continue;
    for (const key of threadKeysFrom(t.body)) threads.push({ key, isResolved: t.isResolved === true });
  }
  return { status: "MEASURED", threads };
}

/**
 * Every finding key a thread carries, in order and without repeats (#2838).
 * `threadKeyFrom` reads only the last marker, which was the only one until
 * findings that share a file and line went up as one thread. Each marker is
 * still decoded by `threadKeyFrom`, over the body cut just past it, so the
 * format keeps one reader. Model text cannot spell a marker: `threadBody`
 * shows its `<!--` as `&lt;!--`.
 */
export function threadKeysFrom(body: unknown): string[] {
  if (typeof body !== "string") return [];
  const opener = `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} `;
  const keys: string[] = [];
  for (let at = body.indexOf(opener); at !== -1; at = body.indexOf(opener, at + opener.length)) {
    const end = body.indexOf("-->", at);
    if (end === -1) break;
    const key = threadKeyFrom(body.slice(0, end + 3));
    if (key !== null && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** What separates the findings in a thread that holds more than one (#2838). */
const THREAD_SECTION_RULE = "\n\n---\n\n";

/**
 * The most a shared thread's body holds (#2838 review). GitHub refuses a
 * comment body over 65,536 characters, and the conversation fallback adds a
 * preface, so a thread that would pass this is split at the same line.
 */
export const THREAD_BODY_BUDGET = 60_000;

/**
 * The note a thread holding several findings carries (#2874 review). One
 * resolution answers every finding in it — that is the point of sharing — so
 * the thread says so where the person resolving it reads. After every key
 * marker, so the first line is still the first finding's summary, and followed
 * only by the reply convention every thread ends with (#3137). It
 * names no count: identical copies are shown once, so a count of findings and
 * a count of what is shown can differ (#2874 review).
 */
const SHARED_THREAD_NOTE =
  "_The findings above share this line. Resolving the thread answers all of them, so reply to each, or leave it open until each is fixed or answered._";

/** One thread to post: the request, how many findings it holds, and each finding's own body. */
interface AnchoredThread {
  request: AiReviewThreadRequest;
  findings: number;
  sections: string[];
}

/**
 * The threads a round's requests become: one per file and line (#2838).
 *
 * Three runs that word one defect three ways at one line are three findings,
 * and must stay three — two real defects can share a line, and a finding one
 * run raised is never voted or merged away (CRC-B11). Posting them as three
 * threads made every reader resolve one defect three times. So the union is
 * left alone and only the posting is shared: each finding's own body, key
 * marker included, goes into the one thread, in the reading's order, and a
 * body identical to one already there is not repeated.
 *
 * Only when the shared body would pass {@link THREAD_BODY_BUDGET} does a line
 * get a second thread. A single finding is never cut, so one that is already
 * over the limit is sent as it always was.
 *
 * A request with no line is never shared. A file-level comment is a finding
 * whose line was not given, not a finding at the same place as another.
 */
function threadsPerAnchor(requests: readonly AiReviewThreadRequest[]): {
  threads: AnchoredThread[];
  /** Each line holding two or more findings: where, how many, and in how many threads. */
  shared: { where: string; findings: number; threads: number }[];
} {
  type Section = { body: string; findings: number };
  const anchors: { request: AiReviewThreadRequest; sections: Section[] }[] = [];
  const byAnchor = new Map<string, (typeof anchors)[number]>();
  for (const request of requests) {
    const anchor = request.line === null ? null : JSON.stringify([request.path, request.line]);
    const entry = anchor === null ? undefined : byAnchor.get(anchor);
    if (entry === undefined) {
      const fresh = { request, sections: [{ body: request.body, findings: 1 }] };
      anchors.push(fresh);
      if (anchor !== null) byAnchor.set(anchor, fresh);
      continue;
    }
    const same = entry.sections.find(s => s.body === request.body);
    if (same !== undefined) same.findings += 1;
    else entry.sections.push({ body: request.body, findings: 1 });
  }

  // #3137: every thread ends with the reply convention, after the shared note
  // when there is one. The budget is measured on the body as posted, trailer
  // included, so the trailer cannot carry a thread past GitHub's limit.
  const render = (chunk: readonly Section[]): string =>
    [...chunk.map(s => s.body), ...(chunk.length < 2 ? [] : [SHARED_THREAD_NOTE])].join(THREAD_SECTION_RULE) +
    `\n\n${REPLY_CONVENTION}`;
  const threadOf = (request: AiReviewThreadRequest, chunk: readonly Section[]): AnchoredThread => ({
    request: { ...request, body: render(chunk) },
    findings: chunk.reduce((n, s) => n + s.findings, 0),
    sections: chunk.map(s => s.body),
  });
  const threads: AnchoredThread[] = [];
  const shared: { where: string; findings: number; threads: number }[] = [];
  for (const { request, sections } of anchors) {
    const before = threads.length;
    let chunk: Section[] = [];
    for (const section of sections) {
      if (chunk.length > 0 && render([...chunk, section]).length > THREAD_BODY_BUDGET) {
        threads.push(threadOf(request, chunk));
        chunk = [];
      }
      chunk.push(section);
    }
    threads.push(threadOf(request, chunk));
    const findings = sections.reduce((n, s) => n + s.findings, 0);
    if (findings > 1) shared.push({ where: `${request.path}:${request.line}`, findings, threads: threads.length - before });
  }
  return { threads, shared };
}

/**
 * The three ways the file on the runner can fail to be a thread list.
 *
 * One sentence per FACT, and no two facts share one. "Nobody fetched it",
 * "the fetch was cut off mid-write" and "the fetch returned an error object
 * instead of threads" are three different things to go and look at, and a
 * reader that prints the same sentence for all three has told the next person
 * only that something went wrong. Exported so a case can assert on the
 * sentence rather than on a substring of it — a `toContain` goes green on a
 * message that was narrowed to say less.
 */
export const THREADS_NOT_READ =
  "the pull request's review threads were not read, so whether a finding was already raised is unknown";
export const THREADS_UNPARSEABLE =
  "the review-thread list was written but does not parse, so it was cut off or is not the list it claims to be";
export const THREADS_NOT_A_LIST =
  "the review-thread list parsed and is not a list, which is the shape a GraphQL error response has";

/**
 * The same reading, taken from the bytes a bash step left on the runner.
 *
 * `threadReading` takes parsed nodes because that is the shape a test can
 * drive; this is the production path, and it exists so that the JSON parse —
 * the one step between GitHub's answer and the decision — is somewhere a
 * negative control can reach. Every failure produces a NAMED sentence and an
 * UNMEASURED reading, never an empty list: an empty list is the assertion
 * "this pull request has no threads", which suppresses nothing while claiming
 * to have looked, and is exactly how a repeat-suppressor goes quietly dead.
 *
 * An empty STRING is absence, not a parse failure. A step that wrote no bytes
 * and a step that wrote nothing are the same event seen twice.
 */
export function threadReadingFromJson(text: string | null | undefined): ThreadReading {
  if (text === null || text === undefined || text === "") {
    return { status: "UNMEASURED", reason: THREADS_NOT_READ };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "UNMEASURED", reason: THREADS_UNPARSEABLE };
  }
  if (!Array.isArray(parsed)) return { status: "UNMEASURED", reason: THREADS_NOT_A_LIST };
  // The per-node decisions stay in ONE place. A second loop here would be a
  // second decider over "is this thread usable", and a mutation of either
  // would leave the other holding every case up.
  return threadReading(parsed as readonly RawReviewThread[], THREADS_NOT_READ);
}

/**
 * The single non-zero exit. Declared once, so a mutant can set it to `0` and
 * a case can observe the refusal disappearing — `.claude/rules/checks-must-be-able-to-fail.md`,
 * *For a script whose job is to exit non-zero*. A `process.exit(1)` or a
 * second literal anywhere in this module would bypass that mutation and the
 * case would go green over a refusal it never witnessed.
 */
export const AI_REVIEW_THREADS_REFUSAL = 1;

/**
 * What a posting round was, in the words that distinguish the four ways it
 * can produce no comments.
 *
 * | Outcome | Comments | Refusal | What it means |
 * |---|---|---|---|
 * | `POSTED` | ≥ 1 | no | the producer works |
 * | `NOTHING_TO_POST` | 0 | no | the review located nothing to anchor |
 * | `REPLIED` | 0 | no | every finding was answered as a reply on a held thread (CRC-N8) |
 * | `UNMEASURED` | 0 | no | there was no reading to post FROM |
 * | `DEGRADED_NO_WRITE` | 0 | no | the token cannot write; see below |
 * | `BLOCKED_BY_PENDING_REVIEW` | 0 | **yes** (#3738) | locked, and the clear found nothing it could delete; see below |
 * | `FAILED` | any | **yes** | the producer is broken, or a finding is on the conversation only |
 *
 * `UNMEASURED` is not a quieter `NOTHING_TO_POST`. A review that did not run
 * has not found zero findings, and a tree that cannot tell those apart is the
 * *Silent Default Substitution* anti-pattern in `.claude/rules/config-access.md`.
 */
export type AiReviewThreadOutcome =
  | "POSTED"
  | "NOTHING_TO_POST"
  | "REPLIED"
  | "UNMEASURED"
  | "DEGRADED_NO_WRITE"
  | "BLOCKED_BY_PENDING_REVIEW"
  | "FAILED";

/**
 * One entry of a refusal's structured `errors[]` (#2363). GitHub sends objects
 * naming a `field` and a `code`, or bare strings, which arrive here as
 * `{ message }`.
 */
export interface AiReviewApiError {
  field?: string;
  code?: string;
  message?: string;
}

/**
 * What the API said. `status` is `null` for a failure that never got one.
 * `errors` is the structured body when the refusal carried one; absent, the
 * classifiers fall back to the message text.
 */
export type AiReviewThreadResponse =
  | { ok: true }
  | { ok: false; status: number | null; message: string; errors?: AiReviewApiError[] };

/**
 * A thrown Octokit error as a refusal, keeping `response.data.errors` (#2363).
 * The status and message alone threw away the one part GitHub states as data,
 * which left every classifier matching serialized text.
 */
export function refusalFrom(e: unknown): Extract<AiReviewThreadResponse, { ok: false }> {
  const err = e as { status?: unknown; message?: unknown; response?: { data?: { errors?: unknown } } };
  const status = typeof err.status === "number" ? err.status : null;
  const message = typeof err.message === "string" ? err.message : String(e);
  const raw = err.response?.data?.errors;
  if (!Array.isArray(raw)) return { ok: false, status, message };
  const errors: AiReviewApiError[] = raw.map(x => {
    if (typeof x === "string") return { message: x };
    const o = (x ?? {}) as Record<string, unknown>;
    return {
      ...(typeof o.field === "string" ? { field: o.field } : {}),
      ...(typeof o.code === "string" ? { code: o.code } : {}),
      ...(typeof o.message === "string" ? { message: o.message } : {}),
    };
  });
  return { ok: false, status, message, errors };
}

/**
 * The pull-request-level fallback (#2338): a finding GitHub refuses at the line
 * AND at the file goes here instead of being lost. `existing` is every body
 * already on the pull request's conversation, so a later round does not post
 * the same finding again.
 */
export interface AiReviewPullCommenter {
  post: (body: string) => Promise<AiReviewThreadResponse>;
  existing: readonly string[];
}

/**
 * The review ids a pending-review clear may delete (#3534, CRC-B8).
 *
 * MEASURED live on 2026-12-03 (comment on #3534, scratch PR #3545): a round's
 * `createReviewComment` posts are each their own review in state `COMMENTED`,
 * never `PENDING`, and `DELETE .../reviews/{id}` on a non-pending review
 * answers 422. The lock is a review something ELSE opened with no `event`.
 * So the one thing a clear may delete is a review whose state is exactly
 * `PENDING`; this is the single place that says so, and anything else —
 * `COMMENTED` (this round's own posts), a missing state, a malformed row —
 * is left alone.
 */
export function pendingReviewIds(reviews: readonly unknown[]): number[] {
  const ids: number[] = [];
  for (const r of reviews) {
    const row = r as { id?: unknown; state?: unknown } | null;
    if (row !== null && typeof row === "object" && row.state === "PENDING" && typeof row.id === "number") {
      ids.push(row.id);
    }
  }
  return ids;
}

/** The two calls a clear needs; the production client satisfies it structurally. */
export interface AiReviewPendingReviewApi {
  listReviews: (p: { owner: string; repo: string; pull_number: number; per_page: number; page: number }) => Promise<{ data: unknown[] }>;
  deletePendingReview: (p: { owner: string; repo: string; pull_number: number; review_id: number }) => Promise<unknown>;
}

/**
 * The clear itself (#3534): lists every page, deletes only what
 * `pendingReviewIds` selects, counts each delete that succeeded. A delete that
 * throws (a review that stopped being pending in a race answers 422) is
 * skipped, not fatal, so `cleared` stays the true count.
 */
export async function clearPendingReviews(
  api: AiReviewPendingReviewApi,
  where: { owner: string; repo: string; pr: number },
): Promise<{ cleared: number; message?: string }> {
  const ids: number[] = [];
  try {
    for (let page = 1; ; page++) {
      const { data } = await api.listReviews({ owner: where.owner, repo: where.repo, pull_number: where.pr, per_page: 100, page });
      ids.push(...pendingReviewIds(data));
      if (data.length < 100) break;
    }
  } catch (e) {
    return { cleared: 0, message: `the reviews could not be listed: ${(e as Error).message}` };
  }
  if (ids.length === 0) {
    return { cleared: 0, message: "no pending review is listed for this identity; if another identity holds the lock it cannot be cleared from here" };
  }
  let cleared = 0;
  const failures: string[] = [];
  for (const id of ids) {
    try {
      await api.deletePendingReview({ owner: where.owner, repo: where.repo, pull_number: where.pr, review_id: id });
      cleared += 1;
    } catch (e) {
      failures.push(`review ${id}: ${(e as Error).message}`);
    }
  }
  return { cleared, ...(failures.length === 0 ? {} : { message: failures.join("; ") }) };
}

/**
 * Deletes this identity's own pending reviews (#3534). `cleared` is how many
 * it deleted; `message` says why a clear that did not finish stopped.
 */
export type AiReviewPendingClearer = () => Promise<{ cleared: number; message?: string }>;

/** How many other changed files a refused finding is tried on before the conversation (#3078). */
const FILE_LEVEL_RETRY_LIMIT = 3;

/** Sends one comment. The only thing in this module that touches a network. */
export type AiReviewThreadPoster = (
  request: AiReviewThreadRequest,
) => Promise<AiReviewThreadResponse>;

/** Sends one reply on an existing review thread (CRC-N8). */
export type AiReviewReplyPoster = (threadId: string, body: string) => Promise<AiReviewThreadResponse>;

/**
 * What a repeat needs to be answered on the thread that holds it (CRC-N8):
 * the threads earlier rounds opened, the head this round ran at, whether a
 * line's text names one line of its file, and how to reply.
 */
export interface AiReviewRepeatReplies {
  held: HeldThread[];
  head: string;
  unique: (finding: Record<string, unknown>, anchorKey: string) => boolean;
  reply: AiReviewReplyPoster;
}

/**
 * The carry step's thread list as `HeldThread`s, or `null` when it is absent,
 * unparseable or not a list: no list is not "no thread holds anything", so the
 * caller opens threads as before and does not guess.
 */
export function heldThreadsFromJson(text: string | null | undefined): HeldThread[] | null {
  if (text === null || text === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const held: HeldThread[] = [];
  for (const node of parsed) {
    if (typeof node !== "object" || node === null) continue;
    const n = node as Record<string, unknown>;
    if (typeof n.id !== "string") continue;
    // A resolved thread holds no place: a reply there reopens nothing, so the
    // finding would leave the plan and no open thread would hold the merge.
    if (n.isResolved === true) continue;
    const replies = Array.isArray(n.replies) ? n.replies : [];
    held.push({
      id: n.id,
      keys: threadKeysFrom(n.body),
      replies: replies.flatMap(r =>
        typeof r === "object" && r !== null && typeof (r as Record<string, unknown>).body === "string"
          ? [(r as Record<string, string>).body]
          : [],
      ),
    });
  }
  return held;
}

export interface AiReviewThreadsResult {
  outcome: AiReviewThreadOutcome;
  /** Repeats answered as a reply on the thread that holds their line (CRC-N8); absent when none were. */
  replied?: number;
  /** Comments this round meant to create. */
  attempted: number;
  /** Comments the API accepted. */
  posted: number;
  /** Of those, how many only succeeded after dropping to file level. */
  demoted: number;
  /** Of those, how many went on the conversation because GitHub refused the file too (#2338). */
  pullComments: number;
  /** Findings that went into a thread shared with another at the same file and line (#2838); 0 when none did. */
  together: number;
  /** One sentence per thing worth reading, in the order it happened. */
  detail: string[];
}

/** HTTP 422 — the documented answer to a `line` outside a diff hunk. */
const UNPROCESSABLE = 422;
/** HTTP 403 — the documented answer to a token without `pull-requests: write`. */
const FORBIDDEN = 403;

/**
 * The OTHER 422, and the reason the status code alone cannot be the branch.
 *
 * GitHub allows one pending review per identity per pull request. When a
 * previous round left one open, every `createReviewComment` on that pull
 * request answers 422 with this condition — and the identity is the job's own
 * `github-actions[bot]`, so there is no UI anybody can clear it from; the job
 * itself deletes it (`clearPendingReviews`, #3534) and retries once.
 *
 * Matched on the condition rather than on the serialised body: the message is
 * a JSON document the API is free to reformat, and a detector that a
 * whitespace change defeats is the second shape in
 * `.claude/rules/checks-must-be-able-to-fail.md`.
 */
const PENDING_REVIEW_CONDITION = /pending review/i;

/**
 * The 422 that means "this path is not in the pull request's diff" — GitHub
 * names the FIELD, either as `pull_request_review_thread.path` (the #1740
 * reading: `… .path "could not be resolved"`) or as `"field":"path"` in its
 * errors array. The bare word "path" anywhere in a message is not that
 * (review of #2358): any other 422, a stale `commit_id` among them, is a
 * request this producer got wrong and stays a failure rather than moving to
 * the conversation.
 */
const OFF_DIFF_CONDITION = /pull_request_review_thread\.path\b|"field"\s*:\s*"path"/;

/** The fields a refusal's structured body names, or `null` when it names none. */
function fieldsNamed(answer: Extract<AiReviewThreadResponse, { ok: false }>): string[] | null {
  const fields = (answer.errors ?? []).flatMap(e => (e.field === undefined ? [] : [e.field]));
  return fields.length === 0 ? null : fields;
}

/** Every piece of text a refusal carries: its message and each error's message. */
function refusalText(answer: Extract<AiReviewThreadResponse, { ok: false }>): string {
  return [answer.message, ...(answer.errors ?? []).flatMap(e => (e.message === undefined ? [] : [e.message]))].join("\n");
}

/**
 * The off-diff 422 (#2338), decided from `errors[].field` when GitHub named
 * one (#2363): `path`, or a dotted name ending in `.path`, is off-diff and
 * any other field is not, whatever the message says. With no field named, the
 * text decides — the message and each error's own message — through {@link OFF_DIFF_CONDITION}.
 */
function isOffDiffRefusal(answer: AiReviewThreadResponse): boolean {
  if (answer.ok || answer.status !== UNPROCESSABLE) return false;
  const fields = fieldsNamed(answer);
  if (fields !== null) return fields.some(f => f === "path" || f.endsWith(".path"));
  return OFF_DIFF_CONDITION.test(refusalText(answer));
}

/**
 * One binding, so a mutation of it is observable. Both halves are required:
 * the status narrows it to a validation refusal, the condition says WHICH —
 * and the wrong direction here is the expensive one, because a false positive
 * turns a genuinely broken producer into a green check.
 */
function isPendingReviewRefusal(answer: AiReviewThreadResponse): boolean {
  return (
    !answer.ok && answer.status === UNPROCESSABLE && PENDING_REVIEW_CONDITION.test(refusalText(answer))
  );
}

/**
 * Post every comment a reading calls for, and say which of the four
 * no-comment states this was if none appeared.
 *
 * Three behaviours are worth stating because each has a cheaper wrong answer:
 *
 * **An UNMEASURED reading posts nothing and attempts nothing.** Not because
 * posting would fail, but because there is no reading to post from, and a
 * round that posted a guess would put the reviewer's absence on the diff as
 * though it were a finding.
 *
 * **A 422 demotes before it fails.** `line` is documented as "Required
 * unless using subject_type:file", and a line outside a hunk is refused with
 * 422. Being in the changed-file set locates a finding to a FILE and never
 * to a hunk, so this response is EXPECTED on a correct request and the
 * retry is part of the contract rather than error recovery. Only a 422 that
 * survives the demotion is a defect.
 *
 * **A 403 degrades and does not refuse — but only when it is the whole
 * story.** For a `pull_request` from a forked repository GitHub downgrades
 * write permissions to read regardless of what the workflow declares, unless
 * an admin enabled *Send write tokens to workflows from pull requests*. So on
 * a fork this producer cannot run, the adjudicator's annotation is still
 * produced, and failing here would red every fork pull request for something
 * the contributor cannot fix. What that must NOT do is become a blanket
 * excuse: a round that saw a 403 AND some other failure is `FAILED`, because
 * a broken producer hiding behind a fork is the fail-open this whole module
 * exists to prevent.
 */
async function postReviewThreadsBody(
  reading: AiReviewFindingsReading,
  post: AiReviewThreadPoster,
  keyFor: ((finding: Record<string, unknown>) => string | null) | undefined,
  fork: boolean | null | undefined,
  comment: AiReviewPullCommenter | undefined,
  clearPending: AiReviewPendingClearer | undefined,
  repeats: AiReviewRepeatReplies | undefined,
  tally: { replied: number; answered: number },
): Promise<AiReviewThreadsResult> {
  const detail: string[] = [];

  if (reading.outcome === "UNMEASURED") {
    detail.push(
      "the review produced no usable reading, so there was nothing to post — this is not a review that found nothing",
    );
    return { outcome: "UNMEASURED", attempted: 0, posted: 0, demoted: 0, pullComments: 0, together: 0, detail };
  }

  // CRC-N8: a blocking finding at a place an earlier round's thread holds is
  // a reply on that thread. Only what was answered leaves the plan below, so a
  // refused reply keeps its finding and it opens a thread as it always did.
  if (repeats !== undefined && keyFor !== undefined && reading.reported !== null) {
    const blocking = new Set<unknown>(reading.blockingReported ?? []);
    const groups = new Map<HeldThread, Record<string, unknown>[]>();
    for (const item of reading.reported) {
      if (typeof item !== "object" || item === null || !blocking.has(item)) continue;
      const finding = item as Record<string, unknown>;
      const key = keyFor(finding);
      const thread = heldThreadFor(key, repeats.held, () => {
        const anchor = anchorOnlyKey(key);
        return anchor !== null && repeats.unique(finding, anchor);
      });
      if (thread === null) continue;
      groups.set(thread, [...(groups.get(thread) ?? []), finding]);
    }
    const answered = new Set<unknown>();
    for (const [thread, findings] of groups) {
      const said = repeatReply(
        thread,
        repeats.head,
        findings.map(f => ({
          key: keyFor(f) as string,
          ...(f.severity === undefined ? {} : { severity: String(f.severity) }),
          summary: f.summary === undefined ? "(no summary recorded)" : String(f.summary),
        })),
      );
      const where = `${String(findings[0]!.file)}:${String(findings[0]!.line)}`;
      // Per finding, against the thread's markers: a finding the thread's
      // replies already name at this head is answered; the rest are owed a reply.
      const owed = new Set(said.pending.map(p => p.key));
      const settled = findings.filter(f => !owed.has(keyFor(f) as string));
      for (const f of settled) answered.add(f);
      if (said.body === null) {
        detail.push(`${where}: every finding here is already named by a reply at head ${repeats.head.slice(0, 7)}, so nothing is posted again`);
        continue;
      }
      const answer = await repeats.reply(thread.id, said.body);
      if (answer.ok) {
        tally.replied += 1;
        for (const f of findings) answered.add(f);
        detail.push(`${where}: raised again, so round ${said.round} is a reply on the thread that holds the line and no thread is opened`);
      } else {
        detail.push(`${where}: the reply on the thread that holds the line was refused (${answer.status ?? "no status"}), so the finding opens a thread`);
      }
    }
    tally.answered = answered.size;
    if (answered.size > 0) reading = { ...reading, reported: reading.reported.filter(i => !answered.has(i)) };
  }

  // #2855: a finding off the diff is placed on the first changed file, so
  // only one no changed file could hold is left out — and it is named here,
  // because a finding that reaches no thread is held to no answer (CRC-B8).
  const { requests, unplaced } = reviewThreadPlan(reading, keyFor);
  for (const line of unplaced) detail.push(`not posted: ${line}`);
  if (requests.length === 0 && unplaced.length > 0) {
    // CRC-B8: every finding is left out, so none is held to an answer; that is a refusal, not a clean round.
    detail.push(`${unplaced.length} ${unplaced.length === 1 ? "finding" : "findings"} could not be placed on any changed file, so no finding is held to an answer — refusing the round (CRC-B8)`);
    return { outcome: "FAILED", attempted: 0, posted: 0, demoted: 0, pullComments: 0, together: 0, detail };
  }
  if (requests.length === 0) {
    if (tally.answered > 0) {
      // The round was answered, which is not the same as having nothing to post.
      detail.push(`${tally.answered} ${tally.answered === 1 ? "finding was" : "findings were"} answered as a reply on the thread that holds the line, and the rest located nothing to anchor in this diff`);
      return { outcome: "REPLIED", attempted: 0, posted: 0, demoted: 0, pullComments: 0, together: 0, detail };
    }
    detail.push("the reading located no finding that could be anchored to a path in this diff");
    return { outcome: "NOTHING_TO_POST", attempted: 0, posted: 0, demoted: 0, pullComments: 0, together: 0, detail };
  }

  // #2838: one thread per file and line, said before anything is sent so
  // every outcome below carries it.
  const { threads, shared: sharedAnchors } = threadsPerAnchor(requests);
  let together = 0;
  let shared = 0;
  for (const anchor of sharedAnchors) {
    together += anchor.findings;
    shared += anchor.threads;
    detail.push(
      `${anchor.where}: ${anchor.findings} findings share this file and line, so they are posted as ` +
        (anchor.threads === 1 ? "one thread" : `${anchor.threads} threads, each under GitHub's comment size limit`),
    );
  }

  let posted = 0;
  let demoted = 0;
  let pullComments = 0;
  const alreadyOnConversation = new Set((comment?.existing ?? []).flatMap(threadKeysFrom));
  // Keys this round put in a review thread on another file (#3078). A key on the
  // conversation and in no thread is held to no answer (CRC-B8, #3738).
  const placedInThread = new Set<string>();
  /** Keys this call put on the conversation, so a repeat can say WHEN (review of #2358). */
  const postedThisRound = new Set<string>();
  let forbidden = 0;
  let pending = 0;
  let clearTried = false;
  // CRC-B8: a finding left out of every thread is held to no answer, alongside any that posted.
  let failed = unplaced.length;

  // #3078: a finding refused at its file is tried on the other changed files.
  const otherFiles = (path: string): string[] => {
    const files = reading.scope?.status === "MEASURED" ? reading.scope.files : [];
    const out: string[] = [];
    for (const entry of files) {
      const spelt = repoPathSpelling(entry);
      if (spelt !== null && spelt !== path && !out.includes(spelt)) out.push(spelt);
    }
    return out.slice(0, FILE_LEVEL_RETRY_LIMIT);
  };

  // #3534: the lock belongs to this job's own identity, so the job deletes
  // its pending review(s) — once per round — and retries this one thread.
  // This round's own posts are COMMENTED, which `pendingReviewIds` never
  // selects and GitHub refuses to delete (measured on #3534). Called after the
  // first post and again after a demotion, because the lock can answer the
  // file-level retry first.
  const clearAndRetry = async (
    answer: AiReviewThreadResponse,
    request: AiReviewThreadRequest,
    where: string,
  ): Promise<AiReviewThreadResponse> => {
    if (!(isPendingReviewRefusal(answer) && clearPending !== undefined && !clearTried)) return answer;
    clearTried = true;
    let cleared: { cleared: number; message?: string };
    try {
      cleared = await clearPending();
    } catch (e) {
      cleared = { cleared: 0, message: (e as Error).message };
    }
    detail.push(
      cleared.cleared > 0
        ? `${where}: cleared ${cleared.cleared} pending ${cleared.cleared === 1 ? "review" : "reviews"} this identity held, and retried`
        : `${where}: no pending review could be cleared${cleared.message === undefined ? "" : ` (${cleared.message})`}`,
    );
    return cleared.cleared > 0 ? await post(request) : answer;
  };

  for (const { request, sections } of threads) {
    const where = request.line === null ? request.path : `${request.path}:${request.line}`;
    let answer = await post(request);

    answer = await clearAndRetry(answer, request, where);

    // Before the demotion, because the demotion cannot clear this one and a
    // second request would buy a second identical 422. The lock is on the
    // review, not on the anchor.
    if (isPendingReviewRefusal(answer)) {
      pending += 1;
      detail.push(
        `${where}: 422 — this pull request already holds a pending review by this identity, so no ` +
          `comment can be added to it${clearTried ? " (a clear was tried this round and did not free it)" : clearPending === undefined ? " (no clear was offered)" : ""}. That is a state of the pull request, not a finding this ` +
          `producer got wrong; dropping to file level answers the same way.`,
      );
      continue;
    }

    // The demotion, and only from a line. A file-level request that is
    // refused has nothing left to drop.
    if (!answer.ok && answer.status === UNPROCESSABLE && request.line !== null) {
      detail.push(`${where}: line refused (422), retrying as a file-level comment`);
      const fileRequest = { ...request, line: null };
      answer = await clearAndRetry(await post(fileRequest), fileRequest, where);
      if (answer.ok) demoted += 1;
      if (isPendingReviewRefusal(answer)) {
        pending += 1;
        detail.push(
          `${where}: 422 — the file-level retry found a pending review by this identity${clearTried ? " (a clear was tried this round and did not free it)" : ""}; a state of the pull request, not a finding this producer got wrong.`,
        );
        continue;
      }
    }

    // #2338: refused at the file too. The path is not in this pull request's
    // diff as GitHub sees it (a branch behind its base is the measured cause),
    // so the finding goes on the conversation rather than nowhere.
    if (
      !answer.ok &&
      answer.status === UNPROCESSABLE &&
      (comment !== undefined || otherFiles(request.path).length > 0) &&
      !isPendingReviewRefusal(answer) &&
      isOffDiffRefusal(answer)
    ) {
      // Finding by finding (#2838): only those not already on the
      // conversation go up, and the thread is a repeat when none is left.
      const onConversation = (section: string): boolean => {
        const keys = threadKeysFrom(section);
        return keys.length > 0 && keys.every(k => alreadyOnConversation.has(k));
      };
      const fresh = sections.filter(s => !onConversation(s));
      // A section already on the conversation and in no thread stays held to no
      // answer whatever its neighbours do, so the check is per section, not only
      // when every section is a repeat (CRC-B8, #3738).
      if (sections.some(s => onConversation(s) && !threadKeysFrom(s).every(k => placedInThread.has(k)))) {
        failed += 1;
        detail.push(`${where}: a finding of this thread is on the conversation and in no review thread, so nothing holds it to an answer — refusing the round (CRC-B8); rebase so the file is in the diff`);
      }
      if (fresh.length === 0) {
        posted += 1;
        pullComments += 1;
        const keys = sections.flatMap(threadKeysFrom);
        const now = keys.filter(k => postedThisRound.has(k)).length;
        const when =
          now === keys.length ? "earlier in this round" : now === 0 ? "from an earlier round" : "partly earlier in this round and partly from an earlier round";
        detail.push(`${where}: not in this pull request's diff, and already on its conversation ${when}, so not posted again`);
        continue;
      }
      // #3078: another changed file takes it at file level first, because a
      // review thread is what the answered reading holds; the conversation is
      // read by nothing. The thread says whose finding it is and why it is here.
      const relocatedBody =
        `**\`${where}\` is not in this pull request's diff, so ${fresh.length === 1 ? "this finding" : `these ${fresh.length} findings`} is placed here instead.**\n\n` +
        fresh.join(THREAD_SECTION_RULE) +
        `\n\n${REPLY_CONVENTION}`;
      let relocatedTo: string | null = null;
      for (const path of otherFiles(request.path)) {
        const tried = await post({ path, line: null, body: relocatedBody });
        if (tried.ok) {
          relocatedTo = path;
          break;
        }
        if (tried.status === FORBIDDEN || isPendingReviewRefusal(tried)) break;
      }
      if (relocatedTo !== null) {
        for (const key of fresh.flatMap(threadKeysFrom)) {
          alreadyOnConversation.add(key);
          postedThisRound.add(key);
          placedInThread.add(key);
        }
        posted += 1;
        detail.push(`${where}: not in this pull request's diff, so it was placed on ${relocatedTo} as a file-level thread`);
        continue;
      }
      if (comment === undefined) {
        // The conversation could not be read, so it is not offered; no other file took it.
        failed += 1;
        detail.push(`${where}: not in this pull request's diff, and no other changed file took it as a file-level thread`);
        continue;
      }
      const viaConversation = await comment.post(
        `**\`${where}\` is not in this pull request's diff, so ${fresh.length === 1 ? "this finding" : `these ${fresh.length} findings`} could not go on it.** ` +
          `GitHub refused it ${request.line === null ? "at the file" : "at the line and at the file"}. ` +
          `The branch may be behind its base; rebasing usually puts the file back in the diff.\n\n` +
          fresh.join(THREAD_SECTION_RULE) +
          `\n\n${REPLY_CONVENTION}`,
      );
      if (viaConversation.ok) {
        // Within the round too: a second finding with this key is the same finding (review of #2358).
        for (const key of fresh.flatMap(threadKeysFrom)) {
          alreadyOnConversation.add(key);
          postedThisRound.add(key);
        }
        posted += 1;
        pullComments += 1;
        // The conversation is read by no answer reading (`ai-review-answered`
        // holds review threads), so a finding only here is held to nothing: the
        // round is refused rather than left to pass (CRC-B8, #3738).
        failed += 1;
        detail.push(
          `${where}: not in this pull request's diff (422 ${request.line === null ? "at the file" : "at the line and at the file"}), so it was posted on the conversation instead, ` +
            `where nothing holds it to an answer — refusing the round (CRC-B8); rebase so the file is in the diff`,
        );
        continue;
      }
      // A 403 here is the token, not the finding: the fork branch below
      // decides it exactly as it decides a refused review comment (review of
      // #2358 — a fork's read-only token must degrade, never fail).
      if (!viaConversation.ok && viaConversation.status === FORBIDDEN) {
        answer = viaConversation;
      } else {
        failed += 1;
        detail.push(
          `${where}: not in this pull request's diff (422 ${request.line === null ? "at the file" : "at the line and at the file"}), and the conversation comment was refused too: ` +
            `${viaConversation.status ?? "no status"} — ${viaConversation.message}`,
        );
        continue;
      }
    }

    if (answer.ok) {
      posted += 1;
      continue;
    }
    if (answer.status === FORBIDDEN) {
      // #1992: the fork excuse holds only for a fork. A same-repository run
      // whose token lost write is a broken producer, and degrading it would
      // hide that behind a reason that does not apply.
      if (fork === false) {
        failed += 1;
        detail.push(
          `${where}: 403 — this token cannot write pull-request comments, and this run is not a fork ` +
            `(${AI_REVIEW_PR_IS_FORK_VAR}=false), so the read-only-token excuse does not apply.`,
        );
        continue;
      }
      forbidden += 1;
      detail.push(
        `${where}: 403 — this token cannot write pull-request comments. A pull_request run from a ` +
          `fork is handed a read-only token whatever the workflow declares.` +
          (fork === true
            ? ""
            : ` Whether this run is a fork was not read (${AI_REVIEW_PR_IS_FORK_VAR} unset), so it is treated as one.`),
      );
      continue;
    }
    failed += 1;
    detail.push(`${where}: ${answer.status ?? "no status"} — ${answer.message}`);
  }

  // Order matters. A real failure outranks the fork excuse and the pending
  // -review lock, and all three outrank a partial success — a round that
  // posted three of four comments has lost a finding and must say so.
  if (failed > 0) {
    if (forbidden > 0) detail.push(`${forbidden} further review ${forbidden === 1 ? "thread" : "threads"} could not be posted by a read-only token, so not held to an answer (CRC-B8 residual: fork)`);
    return { outcome: "FAILED", attempted: threads.length, posted, demoted, pullComments, together, detail };
  }
  // A pending-review lock refuses (#3738), so it outranks the fork excuse: a round
  // with both has a finding in no thread that the fork scope does not cover.
  if (pending > 0) {
    return {
      outcome: "BLOCKED_BY_PENDING_REVIEW",
      attempted: threads.length,
      posted,
      demoted,
      pullComments,
      together,
      detail,
    };
  }
  if (forbidden > 0) {
    // #3078, the declared residual: a fork's read-only token cannot post
    // anywhere, so these findings are held to no answer. Said, not hidden.
    detail.push(
      `${forbidden} review ${forbidden === 1 ? "thread" : "threads"} could not be posted by a read-only token, ` +
        `so ${forbidden === 1 ? "its finding is" : "their findings are"} not held to an answer (CRC-B8 residual: fork). ` +
        `The adjudicator's annotation still carries them.`,
    );
    return { outcome: "DEGRADED_NO_WRITE", attempted: threads.length, posted, demoted, pullComments, together, detail };
  }
  detail.push(
    `posted ${posted} review ${posted === 1 ? "comment" : "comments"}` +
      (demoted === 0 ? "" : `, ${demoted} at file level after a line was refused`) +
      (pullComments === 0 ? "" : `, ${pullComments} on the conversation because the file is not in this pull request's diff`) +
      (together === 0 ? "" : `, ${together} findings posted together as ${shared} ${shared === 1 ? "thread" : "threads"} because they share a file and line`),
  );
  return { outcome: "POSTED", attempted: threads.length, posted, demoted, pullComments, together, detail };
}

/**
 * Posts a round's findings (the contract is the block above). `repeats`, when
 * given, answers a blocking finding at a line an earlier thread holds as a
 * reply on that thread (CRC-N8); `replied` says how many it answered, and is
 * absent when none were, so a result without a repeat is byte-for-byte what it
 * was.
 */
export async function postReviewThreads(
  reading: AiReviewFindingsReading,
  post: AiReviewThreadPoster,
  keyFor?: (finding: Record<string, unknown>) => string | null,
  fork?: boolean | null,
  comment?: AiReviewPullCommenter,
  clearPending?: AiReviewPendingClearer,
  repeats?: AiReviewRepeatReplies,
): Promise<AiReviewThreadsResult> {
  const tally = { replied: 0, answered: 0 };
  const result = await postReviewThreadsBody(reading, post, keyFor, fork, comment, clearPending, repeats, tally);
  return tally.replied === 0 ? result : { ...result, replied: tally.replied };
}

/**
 * How an annotation may open, given what actually reached the diff.
 *
 * Both degradations — the fork token, which exits 0, and the pending-review
 * lock, which refuses since #3738 — are selected on a COUNT of refusals and never on `posted === 0`, so
 * either can be reached with comments already posted. Both used to open by
 * saying none were, one line below an accurate `posted N` summary. The claim
 * is about the round, so it is derived from the round rather than written
 * into each branch.
 */
export function threadsLandedPhrase(result: AiReviewThreadsResult): string {
  return result.posted === 0
    ? "No review threads were created"
    : `Only ${result.posted} of ${result.attempted} review threads were created`;
}

/**
 * The environment variable the workflow sets to say whether this run is a
 * fork (#1992; the generator half is #2203). An environment variable and not
 * a flag on purpose: a published CLI that does not know a flag refuses it,
 * while an unknown variable is ignored, so the workflow can set it before or
 * after this reader ships without reddening anything.
 */
export const AI_REVIEW_PR_IS_FORK_VAR = "RUNGATE_PR_IS_FORK";

/**
 * Read exactly: `"true"` and `"false"` are readings, anything else is unread
 * (`null`). The same rule `.claude/rules/config-access.md` applies to a switch
 * that turns a refusal on — a loose reading turns it on by accident.
 */
export function prIsForkReading(raw: string | undefined): boolean | null {
  return raw === "true" ? true : raw === "false" ? false : null;
}

/**
 * Every line this command prints from a result's detail, escaped (#1992).
 * Detail carries text the producer does not control — an API error message,
 * a path a finding named — and a CR or LF printed raw starts a new line that
 * the Actions runner reads as a workflow command. `escapeAnnotation` is the
 * one escaper, so this does not grow a second.
 */
export function threadsDetailLines(result: AiReviewThreadsResult, command: string): string[] {
  return result.detail.map(line => `${command}: ${escapeAnnotation(line)}`);
}

/**
 * The exit code a round's outcome earns. `FAILED` refuses, and so does
 * `BLOCKED_BY_PENDING_REVIEW` (#3738, CRC-B8): its findings are in no thread, so
 * exiting 0 would let a round pass with findings held to no answer. Only the
 * fork's read-only token degrades quietly, and that is out of scope (Jason, 2026-12-04).
 */
export function aiReviewThreadsExitCode(result: AiReviewThreadsResult): number {
  return result.outcome === "FAILED" || result.outcome === "BLOCKED_BY_PENDING_REVIEW" ? AI_REVIEW_THREADS_REFUSAL : 0;
}

/**
 * #2306 — CRC-C3's clearing half. *A false positive clears by closing the
 * thread with a short reason.* A thread the review opened and somebody
 * resolved with no reply reads exactly like one nobody read: the merge is
 * unblocked and the record says nothing (`reference/clearing-a-false-positive.md`,
 * *What this procedure refuses*). So each review round names those threads on
 * the pull request.
 *
 * It runs on the NEXT round, because GitHub offers no workflow event for a
 * thread being resolved. A thread resolved after the last push is reported
 * only if another push follows — a nudge with a known blind spot, not a gate.
 */
export const UNREASONED_MARKER = "rungate:unreasoned-resolution:v1";

/** One thread resolved with no stated reason. */
export interface UnreasonedResolution {
  id: string;
  path: string | null;
  /** The opening comment's link, when GitHub returned one. */
  url: string | null;
}

export type UnreasonedReading =
  | { status: "MEASURED"; unreasoned: UnreasonedResolution[] }
  | { status: "UNMEASURED"; reason: string };

/** `{ author: { login }, body, url }`, asserted field by field. */
function commentOf(c: unknown): { login: string | null; body: string; url: string | null; bot: boolean } | null {
  if (c === null || typeof c !== "object") return null;
  const o = c as { author?: unknown; body?: unknown; url?: unknown };
  const author = o.author !== null && typeof o.author === "object" ? (o.author as { login?: unknown }).login : null;
  const kind = o.author !== null && typeof o.author === "object" ? (o.author as { __typename?: unknown }).__typename : null;
  return {
    login: typeof author === "string" ? author : null,
    body: typeof o.body === "string" ? o.body : "",
    url: typeof o.url === "string" ? o.url : null,
    bot: kind === "Bot",
  };
}

/** The commit the opening comment was made on, when GitHub returned one. */
function firstCommitOid(c: unknown): string | null {
  if (c === null || typeof c !== "object") return null;
  const oc = (c as { originalCommit?: unknown }).originalCommit;
  const oid = oc !== null && typeof oc === "object" ? (oc as { oid?: unknown }).oid : null;
  return typeof oid === "string" ? oid : null;
}

/**
 * The resolved threads that carry no reason.
 *
 * A thread counts only if it is resolved (the literal `true`, as in
 * `threadReading`), its FIRST comment carries the finding-key marker — so it
 * is the review's thread, not a person's — and no later comment is a reason.
 * A reason is a non-blank reply by anybody other than the thread's opener: the
 * bot answering itself is not somebody stating why the finding was cleared.
 *
 * A node that cannot be read is skipped, as `threadReading` skips it; a list
 * that could not be read at all is UNMEASURED, never "none".
 *
 * CRC-B18 (ADR-048) answers a finding by the commit that removed its cited
 * line, and `ai-review-reply` then refuses to post on it ("owes no reply"), so
 * CRC-C3 must not ask for a reason that tool will not take. Given `citedText`,
 * a thread `findingsUnanswered` puts in `removed` is reasoned: the commit is
 * the reason. It is the same function the status and the reply tool read, over
 * the same reader, so the three agree. Without a reader, or with a head the
 * reader cannot read, the thread stays unreasoned: an unmeasured read never
 * counts as an answer.
 */
export function unreasonedResolutions(
  raw: readonly unknown[] | null | undefined,
  reason: string,
  citedText?: CitedTextReader,
): UnreasonedReading {
  if (raw === null || raw === undefined) return { status: "UNMEASURED", reason };
  const unreasoned: UnreasonedResolution[] = [];
  for (const t of raw) {
    if (t === null || typeof t !== "object") continue;
    const node = t as { id?: unknown; isResolved?: unknown; path?: unknown; comments?: unknown };
    if (node.isResolved !== true || typeof node.id !== "string") continue;
    const nodes =
      node.comments !== null && typeof node.comments === "object"
        ? (node.comments as { nodes?: unknown }).nodes
        : undefined;
    if (!Array.isArray(nodes) || nodes.length === 0) continue;
    // Review of #2378: a thread whose comments were not read to their end —
    // a second page, or a page that cannot say — may hold its reason past
    // what was read. It is not reported: under-reporting is the safe
    // direction for a record. `nextCursor` is the one reader (SC-2721).
    if (nextCursor((node.comments as { pageInfo?: unknown }).pageInfo).kind !== "done") continue;
    const first = commentOf(nodes[0]);
    if (first === null || threadKeyFrom(first.body) === null) continue;
    const replies = nodes.slice(1).map(commentOf);
    const answered = replies.some(c => c !== null && c.login !== first.login && c.body.trim() !== "");
    if (answered) continue;
    if (citedText !== undefined) {
      const reading = findingsUnanswered(
        [
          {
            body: first.body,
            replies: replies.flatMap(c => (c === null ? [] : [{ body: c.body, bot: c.bot }])),
            commitOid: firstCommitOid(nodes[0]),
            path: typeof node.path === "string" ? node.path : null,
          } as PopulationThread,
        ],
        citedText,
      );
      if (reading.status === "MEASURED" && (reading.removed ?? []).length > 0) continue;
    }
    unreasoned.push({ id: node.id, path: typeof node.path === "string" ? node.path : null, url: first.url });
  }
  return { status: "MEASURED", unreasoned };
}

/**
 * The conversation comment naming every unreasoned thread no earlier report
 * named, or `null` when there is nothing new. Each thread carries its own
 * marker, so a later round reports only threads resolved since.
 */
export function unreasonedReport(list: readonly UnreasonedResolution[], existing: readonly string[],
  target: { repo: string; pr: number | string } = { repo: "<owner/name>", pr: "<N>" },
): string | null {
  const reported = (id: string) => existing.some(b => b.includes(`<!-- ${UNREASONED_MARKER} ${id} -->`));
  const fresh = list.filter(u => !reported(u.id));
  if (fresh.length === 0) return null;
  const lines = fresh.map(u => {
    const where = u.path === null ? "a thread on the pull request" : `\`${u.path}\``;
    // The node id is the one `ai-review-reply --list` prints and `--thread` takes.
    const named = `${where} — thread \`${u.id}\``;
    return u.url === null ? `- ${named}` : `- ${named} — ${u.url}`;
  });
  return [
    `**${fresh.length === 1 ? "A review thread was" : `${fresh.length} review threads were`} resolved with no stated reason** (CRC-C3).`,
    "",
    "The AI review opened these and they were resolved with no reply. A resolved thread with no reason reads " +
      "the same as one nobody read. Reply in each thread with the reason, in one or two sentences naming the " +
      `evidence: \`rungate ai-review-reply --repo ${target.repo} --pr ${target.pr} --thread <thread> --word <Word> --reason "<why>"\`, with the thread id ` +
      "listed below (a thread whose finding declared a population also takes `--population <N>,<M> --search \"<text>\"`). The procedure is `reference/clearing-a-false-positive.md`.",
    "",
    ...lines,
    "",
    ...fresh.map(u => `<!-- ${UNREASONED_MARKER} ${u.id} -->`),
  ].join("\n");
}
