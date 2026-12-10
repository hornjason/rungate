#!/usr/bin/env bun
/**
 * List the finding threads that owe a reply, and post one reply to one of them
 * (#3848, CRC-B8).
 *
 * Usage:
 *   rungate ai-review-reply --repo owner/name --pr <n> --list
 *   rungate ai-review-reply --repo owner/name --pr <n> --thread <id> \
 *     --word Fixed|Wrong|Intentional|Unimportant --reason "<text>" \
 *     [--population <N>,<M> --search "<text>"]
 *
 * Which threads owe, and in which form, is `owedReplies` in
 * `lib/scaffold/ai-review-findings.ts`: the decision the `ai-review-answered`
 * status is written from. Nothing here decides it again. `--list` prints the
 * same lines the status job's log prints, from the same `openFindingLines`:
 * threads that owe a reply, and open ones that owe none but still need
 * resolving (#4289). While the head's AI Review has not finished, `--list`
 * says so and exits non-zero rather than print the all-clear.
 *
 * One call is one reply on one thread, with its own reason. There is no bulk
 * answer: this removes the guessing about which reply a thread wants, and the
 * answer stays the caller's. After posting, the thread list is read again and
 * the call exits non-zero unless the thread no longer owes.
 *
 * Exit 0: listed, or posted and the thread cleared. Exit REPLY_REFUSED: bad
 * arguments, a thread that owes nothing, a reply that would not clear its
 * thread, a post that failed, or a thread that still owes after the post.
 */

import { spawnSync } from "node:child_process";

import { replyDisposition } from "../lib/finding-reply-disposition";
import {
  answeredStatus,
  openFindingLines,
  owedReplies,
  populationDeclared,
} from "../lib/scaffold/ai-review-findings";
import { citedTextReader, readHead, readHeadReviewState, readThreads } from "./ai-review-answered";

/** The one exit code for every refusal. */
export const REPLY_REFUSED = 1;

const WORDS = ["Fixed", "Wrong", "Intentional", "Unimportant"] as const;

const POST_REPLY_MUTATION =
  "mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}";

type Args =
  | { mode: "list"; repo: string; pr: number }
  | {
      mode: "reply";
      repo: string;
      pr: number;
      thread: string;
      word: (typeof WORDS)[number];
      reason: string;
      population: { sites: number; defective: number; search: string } | null;
    }
  | { error: string };

export function parseArgs(argv: string[]): Args {
  let repo = "";
  let pr = "";
  let list = false;
  let thread = "";
  let word: string | null = null;
  let reason: string | null = null;
  let population: string | null = null;
  let search: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") {
      list = true;
      continue;
    }
    const v = argv[++i];
    if (v === undefined) return { error: `${a} needs a value` };
    if (a === "--repo") repo = v;
    else if (a === "--pr") pr = v;
    else if (a === "--thread") thread = v;
    else if (a === "--word") word = v;
    else if (a === "--reason") reason = v;
    else if (a === "--population") population = v;
    else if (a === "--search") search = v;
    else return { error: `unknown argument ${a}` };
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "--repo owner/name is required" };
  const n = Number.parseInt(pr, 10);
  if (!Number.isSafeInteger(n) || n < 1 || String(n) !== pr) return { error: `--pr needs a number, got ${JSON.stringify(pr)}` };

  if (list) {
    if (thread !== "" || word !== null || reason !== null || population !== null || search !== null) {
      return { error: "--list takes no other argument: one thing per call" };
    }
    return { mode: "list", repo, pr: n };
  }
  if (thread === "") return { error: "--list, or --thread <id> with --word and --reason, is required" };
  const canonical = WORDS.find(w => w.toLowerCase() === (word ?? "").toLowerCase());
  if (canonical === undefined) return { error: `--word is one of ${WORDS.join(", ")}, got ${JSON.stringify(word ?? "")}` };
  if ((reason ?? "").trim() === "") return { error: "--reason is required: every thread gets its own reason" };

  if ((population === null) !== (search === null)) return { error: "--population and --search go together" };
  let parsed: { sites: number; defective: number; search: string } | null = null;
  if (population !== null && search !== null) {
    const m = /^(\d+),(\d+)$/.exec(population);
    if (m === null) return { error: `--population is <N>,<M>, got ${JSON.stringify(population)}` };
    const sites = Number(m[1]);
    const defective = Number(m[2]);
    if (sites < 1 || defective > sites) return { error: `--population needs N at least 1 and M at most N, got ${population}` };
    if (search.trim() === "") return { error: "--search is required with --population: it is what lets the next reader re-run it" };
    parsed = { sites, defective, search: search.trim() };
  }
  return { mode: "reply", repo, pr: n, thread, word: canonical, reason: (reason as string).trim(), population: parsed };
}

/** The reply's body: `<Word>: <reason>`, then the population line when given. */
export function replyBody(a: Extract<Args, { mode: "reply" }>): string {
  const head = `${a.word}: ${a.reason}`;
  return a.population === null
    ? head
    : `${head}\n\npopulation: ${a.population.sites} sites, ${a.population.defective} defective — search: ${a.population.search}`;
}

function gh(args: string[]) {
  return spawnSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function refuse(message: string): number {
  console.error(`ai-review-reply: ${message}`);
  return REPLY_REFUSED;
}

/**
 * `--list` (#4289, CRC-B8). The all-clear prints only for a head whose review
 * finished AND covered it, and whose finding threads are all answered and
 * resolved. Every read that fails refuses with its reason; none falls through.
 *
 * Order matters: the head's run state is read BEFORE the threads, so a thread
 * the finished review posted is in the list read after it.
 */
function listMode(args: Extract<Args, { mode: "list" }>): number {
  const headSha = gh(["api", `repos/${args.repo}/pulls/${args.pr}`, "--jq", ".head.sha"]);
  const sha = headSha.stdout.trim();
  if (headSha.status !== 0 || !/^[0-9a-f]{40}$/.test(sha)) {
    return refuse("the head sha was not read, so whether its review finished is UNMEASURED");
  }
  const state = readHeadReviewState(args.repo, sha);
  if ("reason" in state) return refuse(`UNMEASURED: ${state.reason}`);
  if (state.state === "unfinished") {
    return refuse(`the head's review has not finished on ${sha}: ${state.why}. Threads may still be posted; list again when it has.`);
  }
  // What the status reads: a review that ended failure, or success with no measured round, covers nothing.
  const facts = readHead(args.repo, args.pr, sha);
  if ("reason" in facts) return refuse(`UNMEASURED: AI Review not read: ${facts.reason}`);
  const covered = answeredStatus({ trigger: "review", threads: [], head: facts, headSha: sha });
  if (covered.write && covered.state !== "success") return refuse(`UNMEASURED: ${covered.description}`);
  const read = readThreads(args.repo, args.pr);
  if (!("threads" in read)) return refuse(`review threads not read: ${read.reason}`);
  const open = openFindingLines(read.threads, citedTextReader(args.repo, args.pr, sha));
  if (open.status === "UNMEASURED") return refuse(`UNMEASURED: threads not read: ${open.reason}`);
  if (open.lines.length === 0) console.log("ai-review-reply: no thread owes a reply.");
  for (const line of open.lines) console.log(line);
  return 0;
}

export function main(argv: string[]): number {
  const args = parseArgs(argv);
  if ("error" in args) return refuse(args.error);

  if (args.mode === "list") return listMode(args);

  const read = readThreads(args.repo, args.pr);
  if (!("threads" in read)) return refuse(`review threads not read: ${read.reason}`);
  // CRC-B18: the same reader the status uses, so a reply and the status read one decision.
  const headSha = gh(["api", `repos/${args.repo}/pulls/${args.pr}`, "--jq", ".head.sha"]);
  const citedText =
    headSha.status === 0 && /^[0-9a-f]{40}$/.test(headSha.stdout.trim())
      ? citedTextReader(args.repo, args.pr, headSha.stdout.trim())
      : undefined;

  const before = owedReplies(read.threads, citedText);
  if (before.status === "UNMEASURED") return refuse(`replies not read: ${before.reason}`);

  const target = before.owing.find(o => read.threads[o.index]!.id === args.thread);
  if (target === undefined) {
    const known = read.threads.some(t => t.id === args.thread);
    return refuse(
      known
        ? `thread ${args.thread} owes no reply, so nothing is posted. List the threads that do: rungate ai-review-reply --list`
        : `no thread ${args.thread} on ${args.repo}#${args.pr}. List the threads that owe: rungate ai-review-reply --list`,
    );
  }
  if (target.form === "population" && args.population === null) {
    return refuse(
      `thread ${args.thread} needs a population reply: add --population <N>,<M> --search "<what you searched>" ` +
        "(population: N sites, M defective — search: <what>)",
    );
  }
  const body = replyBody(args);
  // The two readers the status uses must accept what is about to be posted, or
  // the post would leave the thread owing and add a reply nobody can use.
  if (replyDisposition(body) === "UNDECLARED") return refuse("the reply's first word is not one the convention counts");
  if (target.form === "population" && !populationDeclared(body)) {
    return refuse("the reply does not state a population the status accepts");
  }

  const post = gh(["api", "graphql", "-f", `query=${POST_REPLY_MUTATION}`, "-f", `id=${args.thread}`, "-f", `body=${body}`]);
  if (post.status !== 0) return refuse(`could not post the reply, nothing was posted: ${(post.stderr ?? "").trim()}`);

  const reread = readThreads(args.repo, args.pr);
  if (!("threads" in reread)) return refuse(`reply posted, but the threads could not be read again: ${reread.reason}`);
  const after = owedReplies(reread.threads, citedText);
  if (after.status === "UNMEASURED") return refuse(`reply posted, but replies were not read: ${after.reason}`);
  const still = after.owing.find(o => reread.threads[o.index]!.id === args.thread);
  if (still !== undefined) {
    return refuse(
      `reply posted, but thread ${args.thread} still owes a ${still.form} reply. ` +
        "A reply from a bot account does not count: reply as a person.",
    );
  }
  console.log(`ai-review-reply: replied on ${args.thread}; ${after.owing.length} thread(s) still owe a reply.`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
