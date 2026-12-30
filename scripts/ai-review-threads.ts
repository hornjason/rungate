#!/usr/bin/env bun
/**
 * Post an AI review's findings onto the pull request's diff (#1612).
 *
 * Usage:
 *   bunx rungate ai-review-threads <findings.json> --repo owner/name --pr 12 --commit <sha>
 *   bun bin/rungate.ts ai-review-threads <path> --repo owner/name --pr 12 --commit <sha>
 *
 * Optional: `--changed-files <path>` — the pull request's changed-path list,
 * one per line. Supplying it is what lets a finding naming a file this pull
 * request does not touch be placed on the first changed file rather than
 * sent to its own path and refused (#2855).
 *
 * ## Why this is a separate command from `ai-review-findings`
 *
 * The adjudicator EXITS NON-ZERO on a blocking finding. That is its whole
 * contract. A poster sharing that entry point would inherit the refusal and
 * could never run on the review it most needs to run on — the one that found
 * something. So the reading is taken twice, by the same reader, in two
 * processes with two different jobs.
 *
 * The exit code is `lib/ai-review-threads.ts`'s, routed through
 * `AI_REVIEW_THREADS_REFUSAL`, for the reason `scripts/ai-review-findings.ts`
 * gives at length: a `process.exit(1)` written here would be a second
 * non-zero exit that a mutation of the constant cannot reach.
 *
 * ## It does not adjudicate, and must not
 *
 * A blocking finding is the adjudicator's to refuse. If this file also
 * refused, the two would be a pair of deciders that always agree — the
 * fourth shape in `.claude/rules/checks-must-be-able-to-fail.md` — and no
 * behavioural test could tell which of them was holding the gate up.
 */
import { createGitHubClient } from "../lib/github";
import { nextCursor } from "../lib/graphql-cursor";
import {
  AI_REVIEW_PR_IS_FORK_VAR,
  aiReviewThreadsExitCode,
  postReviewThreads,
  clearPendingReviews,
  heldThreadsFromJson,
  prIsForkReading,
  refusalFrom,
  threadsDetailLines,
  threadsLandedPhrase,
  unreasonedReport,
  unreasonedResolutions,
  type AiReviewRepeatReplies,
  type AiReviewThreadPoster,
  type AiReviewPendingClearer,
  type AiReviewPullCommenter,
  type AiReviewThreadResponse,
} from "../lib/ai-review-threads";
import {
  escapeAnnotation,
  readAiReviewChangedFiles,
  readAiReviewFindingsFile,
} from "../lib/scaffold/ai-review-findings";
import { carryKey } from "../lib/ai-review-rounds";
import { citedTextReader } from "./ai-review-answered";
import { AI_REVIEW_CHECKOUT_ROOT_UNMEASURED, productionSuppression, readOrNull, suppressionCheckoutRoot } from "../lib/ai-review-suppression";
import { verifierDemotionGate } from "../lib/ai-review-jury";
import { AI_REVIEW_BALLOT_DIR_ENV, AI_REVIEW_THREADS_PATH_VAR } from "../lib/scaffold/ai-review-step";
import { threadsSummaryLine } from "../lib/ai-review-unmeasured";

const COMMAND = "ai-review-threads";

/** Every `--name value` pair this command takes. Anything else is positional. */
const FLAGS = ["repo", "pr", "commit", "changed-files"] as const;

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? undefined : argv[at + 1];
}

/**
 * The positionals, walked rather than filtered.
 *
 * A `argv.filter(a => !a.startsWith("--"))` reads a flag's VALUE as a
 * positional — `--repo owner/name` would hand back `owner/name` as the
 * findings path, and the run would go looking for a payload at a repository
 * slug. Pairs are consumed explicitly instead.
 */
function positionals(argv: string[]): string[] {
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      if (FLAGS.includes(a.slice(2) as (typeof FLAGS)[number])) i += 1;
      continue;
    }
    rest.push(a);
  }
  return rest;
}

/** Everything the run needs, or the sentence saying what was missing. */
function parse(argv: string[]):
  | { ok: true; findings: string; owner: string; repo: string; pr: number; commit: string; changed: string | undefined }
  | { ok: false; error: string } {
  const rest = positionals(argv);
  if (rest.length === 0) return { ok: false, error: "no findings payload given" };
  if (rest.length > 1) {
    return { ok: false, error: `expected one findings payload, got ${rest.length}: ${rest.join(" ")}` };
  }
  const findings = rest[0]!;

  const slug = flag(argv, "repo");
  if (slug === undefined || !slug.includes("/")) {
    return { ok: false, error: "--repo <owner/name> is required" };
  }
  const [owner, repo] = slug.split("/", 2) as [string, string];

  const prRaw = flag(argv, "pr");
  const pr = Number(prRaw);
  if (prRaw === undefined || !Number.isInteger(pr) || pr <= 0) {
    return { ok: false, error: "--pr <number> is required" };
  }

  const commit = flag(argv, "commit");
  if (commit === undefined || commit === "") {
    return { ok: false, error: "--commit <sha> is required — a review comment is anchored to one" };
  }

  return { ok: true, findings, owner, repo, pr, commit, changed: flag(argv, "changed-files") };
}

const parsed = parse(process.argv.slice(2));
if (!parsed.ok) {
  // UNMEASURED, not a refusal. A step invoked wrongly has not discovered that
  // a review produced no threads; it has not looked. Exiting non-zero here
  // would red the job for a reason that says nothing about the review.
  // Escaped: the error quotes the positionals, which are this process's argv
  // (#1992).
  console.log(
    `::warning title=AI review threads::${COMMAND}: ${escapeAnnotation(parsed.error)} — UNMEASURED, nothing was posted`,
  );
  process.exit(0);
}

// AC-3, and it is the half AC-1 alone does not reach. `reviewThreadRequests`
// posts `reading.reported`, and until now this reader was handed NO
// suppression gate — so the adjudicator could drop a repeat from its
// annotation while this step posted a thread for it anyway. Measured on
// #1616: 11 threads for 3 distinct findings, one new copy per push.
//
// The gate is the same function the adjudicator builds, over the same file,
// which is what makes "already raised" one decision rather than two that
// agree until they do not. This step runs BEFORE the adjudicator in the
// emitted job, so it cannot be handed the adjudicator's answer — it has to
// form its own from the same input.
//
// That sentence was true of the FUNCTION and false of its INPUTS while each
// command wrote its own object literal: #1861 added `anchorOccurrences` to
// the adjudicator alone, and the whole anchor rule was dead here — in the
// command that posts the threads, which is the half #1616's 11-threads-for-3
// measurement is about. `productionSuppression` is now the only assembly
// site, and AS-15 holds it that way.
//
// #2669: the checkout by name, through the adjudicator's own function. The
// generated step is moving out of the checkout (#2664), and from any other
// directory the working directory holds no cited line, so a restated finding
// would be posted again.
const REPLY_MUTATION =
  "mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}";

// #4368: no variable is no checkout (null), never the working directory: every
// reader behind `productionSuppression` is blind then, and this says so.
const checkoutRoot = suppressionCheckoutRoot();
if (checkoutRoot === null) console.log(`::warning title=AI review checkout::${COMMAND}: ${AI_REVIEW_CHECKOUT_ROOT_UNMEASURED}`);
const { gate: suppress, lineTextFor, linesOf, anchorUnique, managedDemotion } = productionSuppression(
  process.env[AI_REVIEW_THREADS_PATH_VAR],
  checkoutRoot,
);

const ballotDirectory = process.env[AI_REVIEW_BALLOT_DIR_ENV];

const reading = readAiReviewFindingsFile(
  parsed.findings,
  readAiReviewChangedFiles(parsed.changed),
  suppress,
  // CRC-B4 (#3546): the same cited lines the adjudicator reads, so a finding it
  // demotes opens no thread here. This step runs first, so it forms the decision
  // itself from the same inputs.
  linesOf,
  undefined,
  // CRC-B4 (#3717): the same verifier decision the adjudicator reads, over the
  // same ballot directory, so a finding the group voted down opens no thread.
  // Unset, nothing is demoted and every finding keeps its thread.
  ballotDirectory === undefined || ballotDirectory === "" ? null : verifierDemotionGate(ballotDirectory),
  // CRC-N11: the same managed-file gate the adjudicator reads, so a finding it demotes opens no thread here.
  undefined,
  managedDemotion,
);

const client = createGitHubClient();
const post: AiReviewThreadPoster = async request => {
  try {
    await client.rest.pulls.createReviewComment({
      owner: parsed.owner,
      repo: parsed.repo,
      pull_number: parsed.pr,
      commit_id: parsed.commit,
      path: request.path,
      body: request.body,
      // `line` is omitted entirely rather than sent as null — the API
      // documents it as "Required unless using subject_type:file", and the
      // two spellings are not interchangeable.
      ...(request.line === null ? { subject_type: "file" as const } : { line: request.line }),
    });
    return { ok: true };
  } catch (e) {
    // #2363: keeps GitHub's structured errors[], which the classifiers read first.
    return refusalFrom(e) satisfies AiReviewThreadResponse;
  }
};

// THE KEY-SYMMETRY HALF, on the producing side. The thread carries the key
// a later round's suppression gate will form for the same finding, so the
// text anchor must be read the same way both sides read it. A caller that
// supplied no text would key `n:<line>` while the gate keys `t:<text>`, and
// the two namespaces never collide: the gate would suppress nothing and
// every round would re-post every thread. `lineTextFor` comes off the SAME
// reader the gate above was built from, so it is the same cache and the same
// normalisation rather than a second one that happens to agree.
// #1992: whether this run is a fork, read exactly from the variable the
// workflow sets (#2203). Unset reads null, which keeps the fork degrade — so
// this CLI under a workflow that does not yet set it behaves as before.
const fork = prIsForkReading(process.env[AI_REVIEW_PR_IS_FORK_VAR]);

// #2338: the conversation fallback for a finding GitHub refuses at the file.
// Offered only when the conversation could be read, so an earlier round's
// comment is found and not posted twice; unread, the old refusal stands.
let comment: AiReviewPullCommenter | undefined;
try {
  // Paged by hand to the end: a short page is the last one.
  const existing: string[] = [];
  for (let page = 1; ; page++) {
    const { data } = await client.rest.issues.listComments({
      owner: parsed.owner,
      repo: parsed.repo,
      issue_number: parsed.pr,
      per_page: 100,
      page,
    });
    for (const c of data as { body?: string | null }[]) existing.push(c.body ?? "");
    if (data.length < 100) break;
  }
  comment = {
    existing,
    post: async body => {
      try {
        await client.rest.issues.createComment({ owner: parsed.owner, repo: parsed.repo, issue_number: parsed.pr, body });
        return { ok: true };
      } catch (e) {
        return refusalFrom(e);
      }
    },
  };
} catch (e) {
  console.log(
    `${COMMAND}: the pull request's conversation could not be read (${escapeAnnotation((e as Error).message)}), so a finding ` +
      `GitHub refuses at the file has no fallback this round`,
  );
}
// #3534: a pending review this identity holds blocks every post. Listed to its
// author only, so what comes back is this job's own; `pendingReviewIds` keeps
// the PENDING ones and nothing else, so this round's COMMENTED posts are safe.
const clearPending: AiReviewPendingClearer = async () => {
  const r = await clearPendingReviews(client.rest.pulls, { owner: parsed.owner, repo: parsed.repo, pr: parsed.pr });
  return r.message === undefined ? r : { ...r, message: escapeAnnotation(r.message) };
};
// CRC-N8: the threads an earlier round opened, from the list the carry step
// wrote. No list (`null`) means no repeat is answered as a reply and every
// finding opens a thread as before; it never means "nothing is held".
const held = heldThreadsFromJson(readOrNull(process.env[AI_REVIEW_THREADS_PATH_VAR]));
const repeats: AiReviewRepeatReplies | undefined =
  held === null
    ? undefined
    : {
        held,
        head: parsed.commit,
        unique: (finding, anchorKey) => anchorUnique(finding, anchorKey),
        reply: async (threadId, body): Promise<AiReviewThreadResponse> => {
          try {
            await client.graphql(REPLY_MUTATION, { id: threadId, body });
            return { ok: true };
          } catch (e) {
            return refusalFrom(e);
          }
        },
      };
const result = await postReviewThreads(reading, post, f => carryKey(f, lineTextFor(f)), fork, comment, clearPending, repeats);
for (const line of threadsDetailLines(result, COMMAND)) console.log(line);
// One format, shared with the recorder that reads it back out of the job log
// (#3131, CRC-M12), so the two cannot drift apart.
console.log(threadsSummaryLine(result));

// The outcome reaches the run summary as an annotation only when it is worth
// a reader's attention. A POSTED round already shows up as comments on the
// diff, which is a louder channel than an annotation and the entire point.
if (result.outcome === "FAILED") {
  console.log(
    `::error title=AI review threads::The review found something and this job could not put it on ` +
      `the diff. ${result.posted} of ${result.attempted} posted.`,
  );
} else if (result.outcome === "DEGRADED_NO_WRITE") {
  console.log(
    `::warning title=AI review threads::${threadsLandedPhrase(result)}: this token cannot write ` +
      `pull-request comments. A pull_request run from a fork is handed a read-only token whatever ` +
      `the workflow declares. These findings are not held to an answer (CRC-B8 residual: fork); ` +
      `they are in this run's annotations.`,
  );
} else if (result.outcome === "BLOCKED_BY_PENDING_REVIEW") {
  console.log(
    `::error title=AI review threads::${threadsLandedPhrase(result)}: this pull request already ` +
      `holds a pending review, and GitHub allows one per identity per pull request, so these findings are in no ` +
      `thread and held to no answer (CRC-B8); the round is refused until the lock is freed. If this ` +
      `job's own identity holds it, the job tried to clear it (see the thread detail above); if a ` +
      `person or another identity holds it, only they can submit or delete it, from their "Finish ` +
      `your review" banner. The findings are in ` +
      `this run's annotations.`,
  );
} else if (result.outcome === "UNMEASURED") {
  console.log(
    `::warning title=AI review threads::UNMEASURED — there was no usable reading to post from. ` +
      `This is not a review that found nothing.`,
  );
}

// #2306 — CRC-C3: a thread this review opened and somebody resolved with no
// reply is named on the conversation, once per thread. It never changes the
// exit code: the report is a record, and the round's outcome is above.
const THREADS_QUERY = `query($owner:String!,$name:String!,$pr:Int!,$after:String){
  repository(owner:$owner,name:$name){ pullRequest(number:$pr){
    reviewThreads(first:100, after:$after){ pageInfo{ hasNextPage endCursor }
      nodes{ id isResolved path comments(first:100){ pageInfo{ hasNextPage } nodes{ author{ __typename login } body url originalCommit{ oid } } } } } } } }`;
let threadNodes: unknown[] | null = null;
let threadsError = "the review threads were not read";
try {
  const nodes: unknown[] = [];
  for (let after: string | null = null; ; ) {
    const page = (await client.graphql(THREADS_QUERY, {
      owner: parsed.owner,
      name: parsed.repo,
      pr: parsed.pr,
      after,
    })) as {
      repository?: { pullRequest?: { reviewThreads?: { nodes?: unknown[]; pageInfo?: unknown } } };
    };
    const conn = page.repository?.pullRequest?.reviewThreads;
    if (!Array.isArray(conn?.nodes)) throw new Error("the response carried no review-thread list");
    nodes.push(...conn.nodes);
    // SC-2721: the one reader of "is there another page".
    const next = nextCursor(conn.pageInfo);
    if (next.kind === "done") break;
    if (next.kind === "unreadable") throw new Error(next.why);
    after = next.cursor;
  }
  threadNodes = nodes;
} catch (e) {
  threadsError = `the review threads could not be read (${escapeAnnotation((e as Error).message)})`;
}
// CRC-B18 (ADR-048): a finding whose cited line is gone at the head is answered by the commit that removed it,
// and `ai-review-reply` will not post on it, so it is not asked for a reason here either. A commit that is
// not a full sha cannot be read at, and leaves such a thread unreasoned.
const unreasoned = unreasonedResolutions(
  threadNodes,
  threadsError,
  /^[0-9a-f]{40}$/.test(parsed.commit) ? citedTextReader(`${parsed.owner}/${parsed.repo}`, parsed.pr, parsed.commit) : undefined,
);
if (unreasoned.status === "UNMEASURED") {
  console.log(`${COMMAND}: UNMEASURED — ${unreasoned.reason}, so a thread resolved with no reason is not reported this round`);
} else if (unreasoned.unreasoned.length === 0) {
  console.log(`${COMMAND}: no review thread is resolved without a stated reason`);
} else if (comment === undefined) {
  console.log(
    `${COMMAND}: ${unreasoned.unreasoned.length} thread(s) resolved with no stated reason, and the conversation ` +
      `could not be read, so they are not reported this round`,
  );
} else {
  const report = unreasonedReport(unreasoned.unreasoned, comment.existing, { repo: `${parsed.owner}/${parsed.repo}`, pr: parsed.pr });
  if (report === null) {
    console.log(`${COMMAND}: ${unreasoned.unreasoned.length} thread(s) resolved with no stated reason, all reported already`);
  } else {
    const sent = await comment.post(report);
    console.log(
      sent.ok
        ? `${COMMAND}: reported thread(s) resolved with no stated reason on the conversation`
        : `${COMMAND}: could not report thread(s) resolved with no stated reason: ${escapeAnnotation(sent.message)}`,
    );
  }
}

process.exit(aiReviewThreadsExitCode(result));
