#!/usr/bin/env bun
/**
 * List the finding threads that owe a reply, and post one reply to one of them
 * (#3848, CRC-B8).
 *
 * Usage (`--thread <id>` takes a thread node id, `PRRT_…`, or the id of any one comment on the thread
 * in any of three spellings: `4909420439`, `r4909420439`, or `#discussion_r4909420439` alone or ending a
 * PR URL for this repo and PR, as a PR page link shows it: #4449, #4607):
 *   rungate ai-review-reply --repo owner/name --pr <n> --list [--all]
 *   rungate ai-review-reply --repo owner/name (--pr <n> | --since <YYYY-MM-DD>) --sync-notes
 *   rungate ai-review-reply --repo owner/name --pr <n> --resolve <id>   (#5007: an answered thread still open)
 * (#5007) A reply that clears its thread then resolves it, unless it is `--again` or a keyed reply that leaves
 * findings of the thread unnamed; a failed resolve prints `RESOLVE-FAILED <id>: <reason>` and exits REPLY_REFUSED.
 *   rungate ai-review-reply --repo owner/name --pr <n> --thread <id> \
 *     --word Fixed|Wrong|Intentional|Unimportant|Noted --reason "<text>" \
 *     [--population <N>,<M> --search "<text>"]    (#4792: when the finding names a defect at M of N sites;
 *                                                  --search is how the next reader counts them again)
 *   rungate ai-review-reply --repo owner/name --pr <n> --thread <id> \
 *     --word Intentional --split <N> [--key <position|digest>] --reason "<text>"
 *   rungate ai-review-reply --repo owner/name --pr <n> --thread <id> --again \
 *     --word Fixed|Wrong|Intentional|Unimportant|Noted --reason "<text>"
 *
 * `--sync-notes` (#4832) rebuilds the notes list from the merged pull requests' `Noted` replies, which are the
 * record: a Noted reply posted after a PR's last push never rides a push, so a line the reply tool wrote
 * into the working tree would be lost when the PR merges, and one it wrote before a push dirtied the worktree and failed
 * the line-citation ratchet; the reply tool therefore writes no line (#4922). It reads the replies (of one PR, or of every PR whose
 * review comments changed since a date), keeps those on a merged PR, and appends each one the list lacks to
 * docs/review-notes.md in the checkout. A line it adds reaches main only in a commit: it says so.
 *
 * `--again` (#4455) posts one more reply, `<Word>: <reason>`, on an open finding thread that owes
 * none, answered or not (a finding whose cited line a commit removed owes none, so its first reply takes
 * `--again` too): the pointer a ruling asks for. The word check is the
 * plain call's. It refuses, posting nothing, when the thread still owes (drop `--again`),
 * is resolved, is not a finding thread or is unknown, or when it comes with `--split` or
 * `--list`; after the post it reads the threads again and exits non-zero unless the thread
 * holds one more person's reply with exactly that body and owes none. It never resolves (#5137): when the
 * re-read still shows the thread open, it prints the `--resolve <id>` command that closes it; the exit code is the same.
 *
 * (#4857) `--key` goes with any word. Without `--split` it answers the one finding it names: the reply is
 * `<Word> (finding <digest>): <reason>`, the key is checked as a split's key is (one that matches nothing posts
 * nothing), the split gate demotes nothing for it, and `ai-review-answered` counts the thread answered as for a plain reply.
 * `--key` (#4521) is for a thread that holds several distinct findings at one
 * line: it is the finding's 1-based position in the comment or the 12 hex digits
 * of its key (`findingId`), and the reply writes `split to #N (finding <digest>)`.
 * The ai-review gate's `finding N (digest <hex>)` (#4689): N is the gate's own 0-based
 * count and is NOT a `--key` position; copy the `<hex>` into `--key`.
 * The gate then demotes that key alone, with no verifier, and the thread's other
 * keys keep blocking. A key that matches nothing on the thread posts nothing.
 * Without `--key` (#4656), a thread holding one key is refused, posting nothing, when the
 * latest round's repeat-finding reply recorded another key at that key's place: the replay
 * judges that key, which a plain reply holds only through the verifier group the replay does
 * not run. The refusal names the round and each key it recorded there.
 *
 * `--split <N>` (#4305, CRC-N4) is for a finding a Decisions ruling split into
 * its own open issue #N. It posts the reply the split gate reads
 * (`lib/ai-review-split.ts`): `split to #N` and the thread's `file:line`, as the
 * board's pipeline account, on a thread that may already hold an answer. It
 * refuses, posting nothing, when #N is closed, is a pull request, was not opened
 * by that account, or when the gate would not demote on the reply; after the
 * post it reads the threads again and exits non-zero unless the gate does.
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
 * arguments, a thread that owes nothing (without `--again`), a reply that would not clear its
 * thread, a post that failed, or a thread that still owes after the post. One exception (#4866): a keyed reply
 * (`--key`) that names one finding of a thread holding several exits 0 and prints the findings still unnamed,
 * because it is progress the caller continues with; a reply that reads back as not counting (a bot's) is still refused.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { notedRows, notesLinesRecoverable, remoteRepoOf, reviewNoteLine, type NoteReaders, type ReviewCommentRow } from "../lib/review-notes-recovery";

export { notedRows, notesLinesRecoverable, reviewNoteLine, type NoteReaders, type ReviewCommentRow };

import {
  SAME_FINDING_BALLOT_DIR_VAR,
  type SameFindingVerifier,
  findingFromThreadKey,
  findingId,
  sameFindingVerifierFromBallots,
  splitDemotionFromThreads,
} from "../lib/ai-review-split";
import {
  AI_REVIEW_LEDGER_ABSENT,
  AI_REVIEW_LEDGER_READ,
  type LedgerRound,
  anchorOnlyKey,
  carryKey,
  isRepeatMarkerAuthor,
  readLedger,
  repeatKeysFromReplies,
  selectLedgerComment,
} from "../lib/ai-review-rounds";
import { threadKeysFrom } from "../lib/ai-review-threads";
import { configLocation, RUNGATE_CONFIG_RELATIVE_PATH } from "../lib/config-loader";
import { readPipelineAccount } from "../lib/config-readers";
import { nextCursor } from "../lib/graphql-cursor";
import { replyDisposition } from "../lib/finding-reply-disposition";
import type { AnsweredThread, CitedTextReader } from "../lib/scaffold/ai-review-findings";
import {
  answeredStatus,
  findingThreadStates,
  owedReplies,
  populationDeclared,
} from "../lib/scaffold/ai-review-findings";
import { citedTextReader, jsonValues, readHead, readHeadReviewState, readThreads } from "./ai-review-answered";

/** What `--list` ends with after the threads, and what a refusal points at (#4305). */
export const SPLIT_HINT =
  'a finding a Decisions ruling split into its own open issue: ai-review-reply --thread <id> --word Intentional --split <N> [--key <position|digest> on a thread that lists choices; the ai-review gate\x27s `finding N` number is not a position, copy its `(digest <hex>)`] --reason "<why>" (<id> is a thread node id PRRT_… or the numeric id of any comment on the thread)';

/** #5488: the line `--list` prints under a thread that lists choice lines. */
export const PLAIN_WORD_HINT =
  "  a plain --word Fixed|Wrong|Unimportant|Noted answers the findings listed above; --key is for --split, a finding re-raised under another key, or a per-finding answer";

/** The one exit code for every refusal. */
export const REPLY_REFUSED = 1;

const WORDS = ["Fixed", "Wrong", "Intentional", "Unimportant", "Noted"] as const;

/** #4815: the notes list `--sync-notes` appends a merged PR's `Noted` replies to (a Noted reply itself writes nothing, #4922). */
export const REVIEW_NOTES_PATH = "docs/review-notes.md";

/** Appends `line` to the notes list under `root`, creating it; false when that exact line is already there. */
export function appendReviewNote(root: string, line: string): boolean {
  const file = join(root, REVIEW_NOTES_PATH);
  const had = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (had.split("\n").includes(line)) return false;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${had === "" || had.endsWith("\n") ? "" : "\n"}${line}\n`);
  return true;
}

/**
 * How many lines of `text` note PR `pr` with this reason, whatever place they name. The reply tool writes the place
 * it saw on the thread and the REST API may give another (a push moved the line), so a line already there for the
 * same reason counts as the note even at a different place; two replies with one reason need two lines.
 */
function listedCount(text: string, pr: number, sentence: string): number {
  const head = `- PR #${pr} `;
  // The place never holds " — ", so the reason is what follows the first one: a reason that itself holds one is not a match for its tail.
  return text.split("\n").filter(l => l.startsWith(head) && l.indexOf(" — ") >= 0 && l.slice(l.indexOf(" — ") + 3) === sentence).length;
}

/** #4862: a read-only `gh` call with a timeout, so a stalled read cannot hang a sweep. Never used for a post. */
function ghRead(args: string[]) {
  return spawnSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000, env: { ...process.env, GH_NO_UPDATE_NOTIFIER: "1" } });
}

const ghNoteReaders: NoteReaders = {
  rows(repo, pr) {
    const read = ghRead(["api", "--paginate", "--slurp", `repos/${repo}/pulls/${pr}/comments?per_page=100`]);
    if (read.status !== 0) return null;
    try {
      const pages: unknown = JSON.parse(read.stdout);
      return Array.isArray(pages) ? ((pages as unknown[]).flat() as ReviewCommentRow[]) : null;
    } catch {
      return null;
    }
  },
  merged(repo, pr) {
    const r = ghRead(["api", `repos/${repo}/pulls/${pr}`, "--jq", ".merged_at"]);
    return r.status !== 0 ? null : /^\d{4}-\d{2}-\d{2}T/.test(r.stdout.trim());
  },
};

/**
 * #4862: `notesLinesRecoverable` for the checkout at `root`, read from GitHub: its repository from its `origin` URL
 * (the caller reads it through its own isolated git call), whose Noted replies to trust from its owner and its
 * configured pipeline account. `committed` is the notes list at the worktree's HEAD. Anything unreadable is `false`.
 * A caller that removes worktrees passes this as `cleanupWorktrees`' `noteRecovery`; lib/ never reaches GitHub (SC-893).
 */
export function notesRecoverableAt(root: string, originUrl: string, lines: readonly string[], committed: string = ""): boolean {
  const repo = remoteRepoOf(originUrl);
  const pipeline = readPipelineAccount(root);
  if (repo === null || pipeline === null) return false;
  return notesLinesRecoverable(repo, [repo.split("/")[0]!, pipeline], lines, ghNoteReaders, committed);
}

/** The numbers of the PRs among `prs` that GitHub says are merged, or why one could not be read. */
function mergedAmong(repo: string, prs: number[]): { merged: Set<number> } | { reason: string } {
  const merged = new Set<number>();
  for (const pr of prs) {
    const r = gh(["api", `repos/${repo}/pulls/${pr}`, "--jq", ".merged_at"]);
    if (r.status !== 0) return { reason: `could not read whether #${pr} is merged: ${(r.stderr ?? "").trim()}` };
    if (/^\d{4}-\d{2}-\d{2}T/.test(r.stdout.trim())) merged.add(pr);
  }
  return { merged };
}

/** #4832: `--sync-notes`, see the header. Exits non-zero when a reading failed: a list not rebuilt is UNMEASURED, not complete. */
function syncNotesMode(args: Extract<Args, { mode: "sync" }>): number {
  const at = checkoutOf(args.repo);
  if ("refusal" in at) return refuse(`${at.refusal}. --sync-notes writes ${REVIEW_NOTES_PATH} there.`);
  const path =
    args.pr !== null
      ? `repos/${args.repo}/pulls/${args.pr}/comments?per_page=100`
      : `repos/${args.repo}/pulls/comments?since=${args.since}T00:00:00Z&per_page=100`;
  const read = gh(["api", "--paginate", "--slurp", path]);
  if (read.status !== 0) return refuse(`review comments not read, so the notes list is UNMEASURED: ${(read.stderr ?? "").trim()}`);
  let pages: unknown;
  try {
    pages = JSON.parse(read.stdout);
  } catch {
    return refuse("review comments not read, so the notes list is UNMEASURED: GitHub's answer is not JSON");
  }
  if (!Array.isArray(pages)) return refuse("review comments not read, so the notes list is UNMEASURED: GitHub's answer is not a list");
  const rows = (pages as unknown[]).flat() as ReviewCommentRow[];
  // GitHub logins are case-insensitive. An unreadable or absent pipeline account is not "no pipeline replies": say so.
  const pipeline = readPipelineAccount(at.root);
  if (pipeline === null) return refuse(`board.pipelineAccount is not readable from this checkout's config, so whose Noted replies to trust is UNMEASURED and the notes list is not rebuilt`);
  const noted = notedRows(rows, [args.repo.split("/")[0]!, pipeline]);
  const m = mergedAmong(args.repo, [...new Set(noted.map(n => n.pr))]);
  if (!("merged" in m)) return refuse(`${m.reason}, so the notes list is UNMEASURED`);
  const file = join(at.root, REVIEW_NOTES_PATH);
  const had = existsSync(file) ? readFileSync(file, "utf8") : "";
  const hadLines = new Set(had.split("\n"));
  // Per PR and reason: the lines the list holds that no reply here matches exactly are the ones a reply may stand on.
  const spare = new Map<string, number>();
  for (const n of noted) {
    const key = `${n.pr}\0${n.sentence}`;
    if (!spare.has(key)) spare.set(key, listedCount(had, n.pr, n.sentence));
    if (hadLines.has(n.line)) spare.set(key, spare.get(key)! - 1);
  }
  let added = 0;
  let kept = 0;
  for (const n of noted) {
    if (!m.merged.has(n.pr)) continue;
    const key = `${n.pr}\0${n.sentence}`;
    if (hadLines.has(n.line)) {
      kept++;
    } else if (spare.get(key)! > 0) {
      spare.set(key, spare.get(key)! - 1);
      kept++;
    } else if (appendReviewNote(at.root, n.line)) {
      added++;
    } else {
      kept++; // a second reply for the same place and reason: the first one just wrote the line
    }
  }
  console.log(
    `ai-review-reply: ${added} line(s) added to ${REVIEW_NOTES_PATH}, ${kept} already there, from ${noted.length} Noted repl${noted.length === 1 ? "y" : "ies"} ` +
      `(${m.merged.size} merged PR(s)).` +
      (added > 0 ? ` They are in this checkout only: they reach main in a commit, so put ${REVIEW_NOTES_PATH} in the next pull request you open.` : ""),
  );
  return 0;
}

const POST_REPLY_MUTATION =
  "mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}";

const RESOLVE_THREAD_MUTATION = "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}";

type Args =
  | { mode: "list"; repo: string; pr: number; all: boolean }
  /** #5007: resolve one finding thread that is answered and still open. */
  | { mode: "resolve"; repo: string; pr: number; thread: string }
  /** #4832: rebuild the notes list from merged PRs' Noted replies: one PR, or every PR with comments since a date. */
  | { mode: "sync"; repo: string; pr: number | null; since: string | null }
  | {
      mode: "reply";
      repo: string;
      pr: number;
      thread: string;
      word: (typeof WORDS)[number];
      reason: string;
      population: { sites: number; defective: number; search: string } | null;
      /** #4305: the open successor issue the finding was split into. */
      split: number | null;
      /** #4455: one more reply on a thread that is answered and still open. */
      again: boolean;
      /** #4521: the finding a split on a shared thread names: its 1-based position, or the 12-hex digest of its key. */
      key: string | null;
    }
  | { error: string };

export function parseArgs(argv: string[]): Args {
  let repo = "";
  let pr = "";
  let list = false;
  let all = false;
  let thread = "";
  let word: string | null = null;
  let reason: string | null = null;
  let population: string | null = null;
  let search: string | null = null;
  let split: string | null = null;
  let again = false;
  let key: string | null = null;
  let syncNotes = false;
  let since: string | null = null;
  let resolve: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") {
      list = true;
      continue;
    }
    if (a === "--sync-notes") {
      syncNotes = true;
      continue;
    }
    if (a === "--again") {
      again = true;
      continue;
    }
    if (a === "--all") {
      all = true;
      continue;
    }
    const v = argv[++i];
    if (v === undefined) return { error: `${a} needs a value` };
    if (a === "--resolve") resolve = v;
    else if (a === "--repo") repo = v;
    else if (a === "--pr") pr = v;
    else if (a === "--thread") thread = v;
    else if (a === "--word") word = v;
    else if (a === "--reason") reason = v;
    else if (a === "--population") population = v;
    else if (a === "--search") search = v;
    else if (a === "--split") split = v;
    else if (a === "--key") key = v;
    else if (a === "--since") since = v;
    else return { error: `unknown argument ${a}` };
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "--repo owner/name is required" };
  if (since !== null && !syncNotes) return { error: "--since goes with --sync-notes" };
  if (syncNotes) {
    if (list || all || again || resolve !== null || thread !== "" || word !== null || reason !== null || population !== null || search !== null || split !== null || key !== null) {
      return { error: "--sync-notes takes only --repo and one of --pr or --since: one thing per call" };
    }
    if ((pr === "") === (since === null)) return { error: "--sync-notes needs exactly one of --pr <n> or --since <YYYY-MM-DD>" };
    if (since !== null) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) return { error: `--since is a date, YYYY-MM-DD, got ${JSON.stringify(since)}` };
      return { mode: "sync", repo, pr: null, since };
    }
    const p = Number.parseInt(pr, 10);
    if (!Number.isSafeInteger(p) || p < 1 || String(p) !== pr) return { error: `--pr needs a number, got ${JSON.stringify(pr)}` };
    return { mode: "sync", repo, pr: p, since: null };
  }
  const n = Number.parseInt(pr, 10);
  if (!Number.isSafeInteger(n) || n < 1 || String(n) !== pr) return { error: `--pr needs a number, got ${JSON.stringify(pr)}` };

  if (resolve !== null) {
    if (list || all || again || thread !== "" || word !== null || reason !== null || population !== null || search !== null || split !== null || key !== null) {
      return { error: "--resolve takes only --repo, --pr and the thread: one thing per call" };
    }
    return { mode: "resolve", repo, pr: n, thread: resolve };
  }
  if (all && !list) return { error: "--all goes with --list: it lists every finding thread, resolved ones too" };
  if (list) {
    if (again) return { error: "--again goes with --thread, not --list: one thing per call" };
    if (thread !== "" || word !== null || reason !== null || population !== null || search !== null || split !== null || key !== null) {
      return { error: "--list takes no other argument: one thing per call" };
    }
    return { mode: "list", repo, pr: n, all };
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
  let splitIssue: number | null = null;
  if (split !== null) {
    splitIssue = Number.parseInt(split, 10);
    if (!Number.isSafeInteger(splitIssue) || splitIssue < 1 || String(splitIssue) !== split) {
      return { error: `--split needs an issue number, got ${JSON.stringify(split)}` };
    }
    if (canonical !== "Intentional") return { error: `--split goes with --word Intentional: a split leaves the finding for now, and that is what Intentional says. ${PLAIN_FORM}` };
    if (parsed !== null) return { error: "--split and --population do not go together" };
    if (again) return { error: "--again does not go with --split: --split already takes an answered thread" };
  }
  if (key !== null) {
    // A 12-hex digest, or a 1-based position. A twelve-digit position cannot be one: no thread holds that many findings.
    if (!FINDING_DIGEST_ARG.test(key) && !/^[1-9]\d{0,5}$/.test(key)) {
      return {
        error:
          `--key is a finding's 1-based position or the 12 hex digits of its digest, got ${JSON.stringify(key)}. ` +
          `The ai-review gate's \`finding N\` is its own 0-based count, not a position: copy the digest from its \`finding N (digest <hex>)\` line`,
      };
    }
  }
  return { mode: "reply", repo, pr: n, thread, word: canonical, reason: (reason as string).trim(), population: parsed, split: splitIssue, key, again };
}

const FINDING_DIGEST_ARG = /^[0-9a-f]{12}$/i;

/**
 * #4792, #4857: what a shepherd who wants one finding of a shared thread answered needs to be told. `--key` goes with
 * any word: without `--split` it writes `<Word> (finding <digest>): <reason>`, which the review's count reads for that
 * finding alone and the split gate does not read as a demotion (only a `split to #N` reply demotes a finding).
 */
const PLAIN_FORM =
  "To answer one finding of a shared thread, add --key <position|digest> to any word: `--thread <id> --word Fixed --key <position|digest> --reason <text>` " +
  "posts `Fixed (finding <digest>): <text>`; without --key a plain reply answers every finding on the thread. " +
  "A finding split into its own issue is `--split <N> --word Intentional --key <position|digest>`, the only form the split gate demotes. " +
  "Post one finding per reply, each naming its own file:line: a split segment that names a digest and no file:line of its own demotes nothing (#4903).";

/** The reply's body: `<Word>: <reason>` (`<Word> (finding <digest>): <reason>` for a keyed one, #4857), then the population line when given. */
export function replyBody(a: Extract<Args, { mode: "reply" }>, quoted?: string, digest?: string): string {
  // The gate reads `split to #N` and, from the reply or the issue, the thread's `file:line` (#4226): write both.
  // #4521: on a shared thread the digest of the one finding split comes straight after the number.
  if (a.split !== null && quoted !== undefined) {
    const named = digest === undefined ? "" : ` (finding ${digest})`;
    return `${a.word}: split to #${a.split}${named} (${quoted}): ${a.reason}`;
  }
  const head = a.split === null && digest !== undefined ? `${a.word} (finding ${digest}): ${a.reason}` : `${a.word}: ${a.reason}`;
  return a.population === null
    ? head
    : `${head}\n\npopulation: ${a.population.sites} sites, ${a.population.defective} defective — search: ${a.population.search}`;
}

function gh(args: string[]) {
  // #4792: no update notice on stderr; every parse below reads stdout only, so a hint block never enters one.
  return spawnSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GH_NO_UPDATE_NOTIFIER: "1" } });
}

function refuse(message: string): number {
  console.error(`ai-review-reply: ${message}`);
  return REPLY_REFUSED;
}

/**
 * #5007: main requires conversation resolution, so a finding thread that stays open after its answer holds an armed
 * green PR until a hand click. The reply is already posted when this runs: a failed resolve leaves it posted, prints
 * `RESOLVE-FAILED <thread id>: <reason>` and refuses, so the caller sees the block instead of an all-clear.
 */
function resolveThread(thread: string): number {
  const res = gh(["api", "graphql", "-f", `query=${RESOLVE_THREAD_MUTATION}`, "-f", `id=${thread}`]);
  if (res.status !== 0) {
    console.error(`RESOLVE-FAILED ${thread}: ${(res.stderr ?? "").trim() || `gh exited ${res.status}`}`);
    return REPLY_REFUSED;
  }
  console.log(`ai-review-reply: resolved ${thread}.`);
  return 0;
}

/** #5007: the command `--list` prints for a thread that is answered and still open. */
function resolveCommand(args: { repo: string; pr: number }, thread: string): string {
  return `  rungate ai-review-reply --repo ${args.repo} --pr ${args.pr} --resolve ${thread}`;
}

/** #5007: `--resolve <thread>`: resolve a finding thread that owes no reply and is still open. */
function resolveMode(args: Extract<Args, { mode: "resolve" }>): number {
  const read = readThreads(args.repo, args.pr);
  if (!("threads" in read)) return refuse(`review threads not read: ${read.reason}`);
  const id = resolveThreadId(args.thread, read.threads);
  // The reader `--list` uses, so a thread the commit that removed its cited line answered reads as it does there.
  const headSha = gh(["api", `repos/${args.repo}/pulls/${args.pr}`, "--jq", ".head.sha"]);
  const sha = headSha.stdout.trim();
  const citedText = headSha.status === 0 && /^[0-9a-f]{40}$/.test(sha) ? citedTextReader(args.repo, args.pr, sha) : undefined;
  const reading = findingThreadStates(read.threads, citedText);
  if (reading.status === "UNMEASURED") return refuse(`thread states not read: ${reading.reason}`);
  const entry = reading.entries.find(e => e.thread.id === id);
  if (entry === undefined) {
    return refuse(
      read.threads.some(t => t.id === id)
        ? `thread ${id} is not a finding thread, so nothing is resolved`
        : `no thread ${id} on ${args.repo}#${args.pr}. List the threads: rungate ai-review-reply --list`,
    );
  }
  if (entry.state === "owes") return refuse(`thread ${id} still owes a reply, so it is not resolved: answer it first (rungate ai-review-reply --thread ${id} --word <Word> --reason "<why>")`);
  if (entry.state === "resolved") return refuse(`thread ${id} is already resolved`);
  return resolveThread(id);
}

/** #4542: a thread read that failed on an uncovered head names why the threads were not read, then the uncovered line. */
function refuseThreads(uncovered: string | null, threadReason: string): number {
  if (uncovered === null) return refuse(threadReason);
  console.error(`ai-review-reply: ${threadReason.startsWith("UNMEASURED: ") ? threadReason : `UNMEASURED: ${threadReason}`}`);
  return refuse(uncovered);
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
  // #4347: an unfinished review cannot change the threads already on the PR, so they are listed before the
  // refusal, as on #4305's uncovered path. The all-clear is never printed on this path.
  let uncovered: string | null = null;
  if (state.state === "unfinished") {
    uncovered = `the head's review has not finished on ${sha}: ${state.why}. Threads may still be posted; list again when it has.`;
  } else {
    // What the status reads: a review that ended failure, or success with no measured round, covers nothing.
    const facts = readHead(args.repo, args.pr, sha);
    if ("reason" in facts) return refuse(`UNMEASURED: AI Review not read: ${facts.reason}`);
    const covered = answeredStatus({ trigger: "review", threads: [], head: facts, headSha: sha });
    // #4305: a head no review covered is where a finding gets split, and the split needs the thread ids, so
    // the open threads are listed before the refusal. The all-clear is never printed on this path.
    uncovered =
      covered.write && covered.state !== "success"
        ? covered.description.startsWith("AI Review ledger not read")
          ? `UNMEASURED: ${covered.description}`
          : `NOT COVERED: ${covered.description}`
        : null;
  }
  const read = readThreads(args.repo, args.pr);
  if (!("threads" in read)) return refuseThreads(uncovered, `review threads not read: ${read.reason}`);
  // #4411: --all names every finding thread by index and id, so a brief's "finding N" maps to a thread.
  if (args.all) {
    const every = findingThreadStates(read.threads, citedTextReader(args.repo, args.pr, sha));
    if (every.status === "UNMEASURED") return refuseThreads(uncovered, `UNMEASURED: threads not read: ${every.reason}`);
    if (every.entries.length === 0 && uncovered === null) console.log("ai-review-reply: no finding thread on this PR.");
    const choices = choicesReader(args);
    for (const e of every.entries) {
      const t = e.thread;
      const where = t.path ? `${t.path}${t.line ? `:${t.line}` : ""}` : "(no path)";
      console.log(`${e.index} ${t.id ?? "(no id)"} ${where} ${e.state}`);
      for (const line of choices(t.id ?? null, e.state === "owes")) console.log(line);
    }
    return uncovered === null ? 0 : refuse(uncovered);
  }
  // `openFindingLines` is this reading with the resolved threads dropped, so the lines are the same ones.
  const reading = findingThreadStates(read.threads, citedTextReader(args.repo, args.pr, sha));
  if (reading.status === "UNMEASURED") return refuseThreads(uncovered, `UNMEASURED: threads not read: ${reading.reason}`);
  const open = reading.entries.filter(e => e.state !== "resolved");
  if (open.length === 0 && uncovered === null) console.log("ai-review-reply: no thread owes a reply.");
  const choices = choicesReader(args);
  for (const e of open) {
    console.log(e.line);
    // #5007: an answered thread that is still open blocks the merge until resolved: print the command that does it.
    if (e.state === "resolve" && e.thread.id) console.log(resolveCommand(args, e.thread.id));
    for (const line of choices(e.thread.id ?? null, e.state === "owes")) console.log(line);
  }
  // #4792: the count says how many threads owe a reply, the number `ai-review-answered` gives, and how many
  // findings the listed threads' bodies hold (a repeat-finding key recorded in a reply is a choice row, not
  // counted here). Only when a thread holds more than one: a list of one-finding threads is its own count.
  const keyCounts = open.map(e => Math.max(1, threadKeysFrom(e.thread.body).length));
  if (keyCounts.some(n => n > 1)) {
    const owes = open.filter(e => e.state === "owes").length;
    console.log(
      `ai-review-reply: ${owes} thread(s) owe a reply, ${open.length - owes} more open to resolve; ` +
        `${keyCounts.reduce((a, b) => a + b, 0)} finding(s) across the listed threads.`,
    );
  }
  if (open.length > 0) console.log(SPLIT_HINT);
  return uncovered === null ? 0 : refuse(uncovered);
}

/**
 * #4768: the checkout `--repo` names, or why the current directory is not one. The pipeline account is read
 * from that checkout's config and from no other directory's: a run from another repository's checkout read
 * that repository's account (or none). A mismatch is refused rather than searched for on disk: the refusal
 * tells the caller where to run, and a search could pick a stale clone.
 */
export function checkoutOf(repo: string, cwd: string = process.cwd()): { root: string } | { refusal: string } {
  const top = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  const root = top.status === 0 ? top.stdout.trim() : "";
  const url = root === "" ? null : spawnSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" });
  const found = url !== null && url.status === 0 ? remoteRepoOf(url.stdout) : null;
  if (root !== "" && found !== null && found.toLowerCase() === repo.toLowerCase()) return { root };
  const what = root === "" ? "no checkout" : found === null ? `a checkout with no GitHub origin (${root})` : `a checkout of ${found}`;
  return { refusal: `the directory ${cwd} holds ${what}, but --repo is ${repo}: run from a checkout of ${repo}, so its board.pipelineAccount is the one read` };
}

/** The pipeline account of the checkout `--repo` names, with the config file the reading was made from. */
function pipelineAccountOf(repo: string): { account: string | null; config: string } | { refusal: string } {
  const at = checkoutOf(repo);
  if ("refusal" in at) return at;
  const where = configLocation(at.root);
  // The directory layout is located by its folder; the account sits in the folder's config.json.
  const config = where === null ? join(at.root, RUNGATE_CONFIG_RELATIVE_PATH) : where.endsWith(".json") ? where : join(where, "config.json");
  return { account: readPipelineAccount(at.root), config };
}

/** #4625: the `--key` choice lines for a thread id; the replies are read on the first call and only then. */
function choicesReader(args: { repo: string; pr: number }): (threadId: string | null, owes: boolean) => string[] {
  let split: { threads: SplitReadThread[] } | { reason: string } | undefined;
  const read = pipelineAccountOf(args.repo);
  return (threadId, owes) => {
    split ??= readSplitThreads(args.repo, args.pr);
    return "refusal" in read ? choiceLines(threadId, split, null, owes, read.refusal) : choiceLines(threadId, split, read.account, owes);
  };
}

/** One review thread with what the split gate reads and `readThreads` drops: reply logins and the line first cited. */
interface SplitReadThread {
  id: string;
  path: string | null;
  line: number | null;
  /** The line the finding was posted on, when a later push has moved `line`. */
  originalLine: number | null;
  body: string;
  replies: { body: string; login: string }[];
  /** `databaseId` of every comment on the thread, so a numeric `--thread` finds it (#4449). */
  commentIds: number[];
}

/**
 * #4607: the three spellings of one review comment id: bare digits, `r<digits>`, and a `#discussion_r<digits>`
 * fragment, alone or ending a full PR URL (`repo` and `pr` are set only for the URL form). Anything else,
 * a `PRRT_…` node id included, is not a comment id and comes back null.
 */
export function threadCommentSpelling(thread: string): { id: string; repo: string | null; pr: number | null } | null {
  const plain = /^r?(\d+)$/.exec(thread) ?? /^#discussion_r(\d+)$/.exec(thread);
  if (plain !== null) return { id: plain[1] as string, repo: null, pr: null };
  const url = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)#discussion_r(\d+)$/.exec(thread);
  if (url !== null) return { id: url[3] as string, repo: url[1] as string, pr: Number(url[2]) };
  return null;
}

/** #4607: a refusal when `--thread` is a PR link for another repo or PR than `--repo` and `--pr`; null when it is not, or is this one's. */
export function foreignThreadUrl(thread: string, repo: string, pr: number): string | null {
  const spelling = threadCommentSpelling(thread);
  if (spelling === null || spelling.repo === null || spelling.pr === null) return null;
  if (spelling.repo.toLowerCase() === repo.toLowerCase() && spelling.pr === pr) return null;
  return `--thread names a comment on ${spelling.repo}#${spelling.pr}, but this call is for ${repo}#${pr}, so nothing is posted`;
}

/**
 * #4449: `--thread` takes a thread's node id (`PRRT_…`) or the numeric id of any one comment on it (the
 * `#discussion_r<id>` a PR page link and a ruling show), in any spelling `threadCommentSpelling` reads (#4607).
 * A comment id becomes the node id of the thread holding that comment; one no comment matches, and any other
 * value, comes back as typed, so the caller's existing
 * `no thread <id>` refusal names what the person typed.
 */
export function resolveThreadId(thread: string, threads: readonly { id?: string | null; commentIds: readonly number[] }[]): string {
  const spelling = threadCommentSpelling(thread);
  if (spelling === null) return thread;
  const wanted = Number(spelling.id);
  const hit = threads.find(t => typeof t.id === "string" && t.id !== "" && t.commentIds.includes(wanted));
  return hit?.id ?? thread;
}

const SPLIT_THREADS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor}nodes{id path line originalLine comments(first:50){pageInfo{hasNextPage}nodes{databaseId body author{login}}}}}}}}";

/** The same threads `readThreads` reads (same query shape), with the fields the split gate needs. */
function readSplitThreads(repo: string, pr: number): { threads: SplitReadThread[] } | { reason: string } {
  const [owner, name] = repo.split("/") as [string, string];
  const threads: SplitReadThread[] = [];
  let cursor = "";
  for (let page = 1; page <= 20; page++) {
    const call = ["api", "graphql", "-f", `query=${SPLIT_THREADS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`];
    if (cursor !== "") call.push("-f", `cursor=${cursor}`);
    const r = gh(call);
    if (r.status !== 0) return { reason: `the GraphQL query failed on page ${page}` };
    let res: any;
    try {
      res = JSON.parse(r.stdout);
    } catch {
      return { reason: `the GraphQL response on page ${page} was not JSON` };
    }
    const conn = res?.data?.repository?.pullRequest?.reviewThreads;
    if (res?.errors || !Array.isArray(conn?.nodes)) return { reason: `no thread list on page ${page}` };
    for (const node of conn.nodes) {
      const comments: any[] = Array.isArray(node?.comments?.nodes) ? node.comments.nodes : [];
      if (node?.comments?.pageInfo?.hasNextPage !== false) return { reason: `a thread on page ${page} has more than 50 comments, or its comment count was not read, so its later replies were not read` };
      if (comments.some(c => typeof c !== "object" || c === null)) return { reason: `a comment on page ${page} was null, so it was not read` };
      threads.push({
        id: typeof node?.id === "string" ? node.id : "",
        path: typeof node?.path === "string" ? node.path : null,
        // `line` first, as `--list` prints it; `originalLine` is where the finding was posted.
        line: typeof node?.line === "number" ? node.line : typeof node?.originalLine === "number" ? node.originalLine : null,
        originalLine: typeof node?.originalLine === "number" ? node.originalLine : null,
        body: typeof comments[0]?.body === "string" ? comments[0].body : "",
        replies: comments.slice(1).map(c => ({ body: typeof c.body === "string" ? c.body : "", login: String(c.author?.login ?? "") })),
        commentIds: comments.map(c => c.databaseId).filter((n): n is number => typeof n === "number"),
      });
    }
    const next = nextCursor(conn.pageInfo);
    if (next.kind === "done") return { threads };
    if (next.kind === "unreadable") return { reason: `page ${page}: ${next.why}` };
    cursor = next.cursor;
  }
  return { reason: "more than 20 pages of review threads" };
}

type SplitTarget = { finding: { file: string; line: number; summary: string }; lineText: string | undefined };

/**
 * #4739: the ledger's rounds, read whole the way the carry step reads them (`selectLedgerComment` joins a ledger split
 * across comments, #4568; `readLedger` reads the joined body), never from one comment. A ledger that is absent, ambiguous
 * or unreadable is a `reason`, never an empty list.
 */
function readLedgerRounds(repo: string, pr: number): { rounds: LedgerRound[] } | { reason: string } {
  const c = gh(["api", "--paginate", `repos/${repo}/issues/${pr}/comments`]);
  if (c.status !== 0) return { reason: `the PR's comments could not be listed (exit ${c.status})` };
  try {
    const sel = selectLedgerComment(
      jsonValues(c.stdout)
        .flat(2)
        .map((x: any) => ({ id: x?.id, body: x?.body, login: x?.user?.login, type: x?.user?.type })),
    );
    if (sel.status === AI_REVIEW_LEDGER_ABSENT) return { reason: "the PR has no ledger comment" };
    if (sel.status !== AI_REVIEW_LEDGER_READ) return { reason: "which comment is the ledger could not be established" };
    const ledger = readLedger(sel.comment.body);
    if (ledger.status !== AI_REVIEW_LEDGER_READ) return { reason: "the ledger comment is unreadable" };
    return { rounds: ledger.rounds };
  } catch {
    return { reason: "the comments were not readable JSON" };
  }
}

/**
 * #4739: the text at a ledger finding's own line, at the PR's head, by the contents API (no checkout is needed). Every way of
 * not knowing, a head not read included, is `undefined`, which keys the finding by line number.
 */
function ledgerLineText(repo: string, pr: number, ledger: { rounds: LedgerRound[] } | { reason: string }): (file: string, line: number) => string | undefined {
  if (!("rounds" in ledger)) return () => undefined;
  const files = new Map<string, string[] | null>();
  let sha: string | null | undefined;
  return (file, line) => {
    if (sha === undefined) {
      const head = gh(["api", `repos/${repo}/pulls/${pr}`, "--jq", ".head.sha"]);
      sha = head.status === 0 && /^[0-9a-f]{40}$/.test(head.stdout.trim()) ? head.stdout.trim() : null;
    }
    if (sha === null) return undefined;
    if (!files.has(file)) {
      const r = gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${file.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`]);
      files.set(file, r.status === 0 ? r.stdout.split("\n") : null);
    }
    return files.get(file)?.[line - 1];
  };
}

/**
 * #4739: where the latest round that recorded this finding put it. The finding is matched by its carry key, the one the
 * thread and the replay share. A finding outside the diff is posted at line 1 (#2855) while the ledger keeps its real
 * line, and the replay quotes-checks the ledger's. `null` when no round holds the key.
 */
function roundPlace(rounds: LedgerRound[], target: SplitTarget, textAt: (file: string, line: number) => string | undefined): { file: string; line: number } | null {
  const key = carryKey(target.finding, target.lineText);
  if (key === null) return null;
  const latestFirst = [...rounds].sort((a, b) => (b.round ?? -1) - (a.round ?? -1));
  for (const round of latestFirst) {
    for (const f of round.findings) {
      // The replay keys a ledger finding by the text at ITS OWN line at the head, never by the thread's text: a line
      // that now reads differently is another finding there. An unreadable line keys by number, which matches only a
      // thread keyed by number.
      if (typeof f.file === "string" && typeof f.line === "number" && Number.isInteger(f.line) && carryKey(f, textAt(f.file, f.line)) === key) {
        return { file: f.file, line: f.line };
      }
    }
  }
  return null;
}

/**
 * #4625: the one place the findings a thread offers to `--key` are decided, so `--list` and the `--key` refusal
 * cannot disagree. `keys` are the thread body's own, `choices` are those plus (#4589) the keys a pipeline-account
 * repeat-finding reply recorded, in that order, and `targets[i]` is the finding `choices[i]` stands for. A body key
 * that does not reproduce is a refusal; a repeat key that does not is skipped.
 */
export function findingChoices(
  thread: SplitReadThread,
  account: string,
): { keys: string[]; choices: string[]; targets: SplitTarget[]; repeat: ReturnType<typeof repeatKeysFromReplies> } | { reason: string } {
  const keys = threadKeysFrom(thread.body);
  if (keys.length === 0) return { reason: `thread ${thread.id} is not a finding thread (no key), so there is no finding to split` };
  const targets: SplitTarget[] = [];
  for (const k of keys) {
    const asKey = findingFromThreadKey(k, thread.path ?? "", thread.line, thread.body);
    if ("reason" in asKey) return { reason: asKey.reason };
    targets.push(asKey);
  }
  // #4589: a round that re-raised a thread's finding in new words has its own key, which only the pipeline account's
  // repeat-finding reply records. The replay judges THAT key, so it is a choice too, listed after the thread's own.
  const repeat = repeatKeysFromReplies(thread.replies.filter(r => isRepeatMarkerAuthor(r.login, account)).map(r => r.body));
  const choices = [...keys];
  for (const k of repeat.all) {
    if (choices.includes(k)) continue;
    const asKey = findingFromThreadKey(k, thread.path ?? "", thread.line, thread.body);
    if ("reason" in asKey) continue;
    choices.push(k);
    targets.push(asKey);
  }
  return { keys, choices, targets, repeat };
}

/**
 * #4625: under a listed thread, one indented line per `--key` choice when it offers more than one: position,
 * digest, the summary's first words. Nothing for a thread with one choice. Where the replies a repeat-finding key
 * needs were not read, one line says the choices are UNMEASURED, never a shorter list.
 */
function choiceLines(
  threadId: string | null,
  split: { threads: SplitReadThread[] } | { reason: string },
  account: string | null,
  /** #5488: the plain-word hint is true only on a thread that owes a reply; elsewhere a plain `--word` is refused. */
  owes: boolean,
  /** Why there is no account, when the directory was not a checkout of the repository (#4768). */
  noAccount = "board.pipelineAccount is not configured, so the repeat-finding replies cannot be told apart",
): string[] {
  if (!("threads" in split)) return [`  choices UNMEASURED: the replies were not read (${split.reason})`];
  const thread = split.threads.find(t => t.id === threadId);
  if (thread === undefined) return [`  choices UNMEASURED: thread ${threadId ?? "(no id)"} was not in the replies read`];
  // Without the pipeline account no reply can be told from a repeat-finding marker, so only a thread with no
  // reply at all has choices that are known: its body's keys.
  // #4792: the body's own keys are known without the account, so they are listed, then the line says the
  // repeat-finding keys are not: a thread's findings are never hidden behind one UNMEASURED line.
  const unknownRepeats = account === null && thread.replies.length > 0;
  const found = findingChoices(unknownRepeats ? { ...thread, replies: [] } : thread, account ?? "");
  // A thread whose own key does not reproduce is refused by `--split` whatever `--key` says: it offers no choice to list.
  if ("reason" in found) return unknownRepeats ? [`  choices UNMEASURED: ${noAccount}`] : [];
  // #5488: workers read this list, not --help, and keyed every finding of a thread one plain word answers.
  const rows =
    found.choices.length < 2
      ? []
      : [
          ...found.choices.map((k, i) => {
            const words = found.targets[i]!.finding.summary.split(/\s+/).filter(Boolean).slice(0, 8).join(" ");
            return `  ${i + 1}: ${findingId(k)}${words === "" ? "" : ` ${words}`}`;
          }),
          ...(owes ? [PLAIN_WORD_HINT] : []),
        ];
  return unknownRepeats ? [...rows, `  choices UNMEASURED: ${noAccount}`] : rows;
}

/**
 * `--split <N>` (#4305). Everything the gate's four rules need is checked here
 * before the post, by the gate itself run over the thread list as it will read
 * once the reply is there, so a reply the gate would not honour is never posted.
 */
function splitMode(given: Extract<Args, { mode: "reply" }> & { split: number }): number {
  let args = given;
  const foreign = foreignThreadUrl(args.thread, args.repo, args.pr);
  if (foreign !== null) return refuse(foreign);
  // #4768: the token is read before the config, so a caller with the wrong token and the wrong directory learns both in one run.
  const who = gh(["api", "user", "--jq", ".login"]);
  const login = who.stdout.trim();
  const tokenUnread = who.status !== 0 || login === "";
  const acct = pipelineAccountOf(args.repo);
  if ("refusal" in acct) {
    return refuse(`${acct.refusal}; ${tokenUnread ? "the account this token posts as was not read" : `this token posts as ${login}`}, and nothing is posted`);
  }
  const account = acct.account;
  if (account === null) {
    return refuse(`board.pipelineAccount is not configured in ${acct.config}, so no reply is trusted as a split and none is posted${tokenUnread ? "; the account this token posts as was not read either" : ""}`);
  }
  if (tokenUnread) return refuse("the account this token posts as was not read, so nothing is posted");
  if (login.toLowerCase() !== account.toLowerCase()) {
    return refuse(`this token posts as ${login}, and the split gate trusts only ${account}'s reply: nothing is posted. Post as ${account}.`);
  }

  const issueRead = gh(["api", `repos/${args.repo}/issues/${args.split}`]);
  let issue: any;
  try {
    if (issueRead.status !== 0) throw new Error("read failed");
    issue = JSON.parse(issueRead.stdout);
  } catch {
    return refuse(`#${args.split} could not be read on ${args.repo}, so nothing is posted`);
  }
  if (issue?.pull_request !== undefined && issue?.pull_request !== null) return refuse(`#${args.split} is a pull request, not an issue: the gate does not count it as a successor`);
  if (issue?.state !== "open") return refuse(`#${args.split} is ${String(issue?.state)}, not open: the gate demotes only while the successor is open`);
  if (String(issue?.user?.login ?? "").toLowerCase() !== account.toLowerCase()) {
    return refuse(`#${args.split} was opened by ${String(issue?.user?.login ?? "(unknown)")}, not ${account}: the gate counts only a successor the pipeline account opened`);
  }

  const read = readSplitThreads(args.repo, args.pr);
  if (!("threads" in read)) return refuse(`review threads not read: ${read.reason}`);
  args = { ...args, thread: resolveThreadId(args.thread, read.threads) };
  const thread = read.threads.find(t => t.id === args.thread);
  if (thread === undefined) return refuse(`no thread ${args.thread} on ${args.repo}#${args.pr}. List the threads: rungate ai-review-reply --list`);
  const found = findingChoices(thread, account);
  if ("reason" in found) return refuse(found.reason);
  const { keys, choices, repeat } = found;
  // #4356: a thread shared by several keys is split as a whole; the gate then demotes each key its verifier confirms.
  // #4521: `--key` names the one finding the reply splits, and the reply writes its digest. The gate then demotes
  // that key alone, with no verifier, so the thread is judged as the one key it names; the others keep blocking.
  // The repeat-finding choices are part of the target list only when `--key` can name one.
  const targets = found.targets.slice(0, args.key !== null ? undefined : keys.length);
  let digest: string | undefined;
  if (args.key !== null) {
    const at = FINDING_DIGEST_ARG.test(args.key)
      ? choices.findIndex(k => findingId(k) === args.key!.toLowerCase())
      : Number(args.key) - 1;
    const chosen = choices[at];
    if (chosen === undefined) {
      return refuse(
        `--key ${args.key} matches no finding on thread ${args.thread}, which holds ${choices.length} (${choices.map((k, i) => `${i + 1}: ${findingId(k)}`).join(", ")}); the ai-review gate's \`finding N\` number is not a position, its digest is: nothing is posted`,
      );
    }
    // The gate judges the round's finding by ITS key, so a reply on the thread's body key demotes the body key alone.
    // Where the latest round recorded a different key at this key's place, say which digest that finding needs.
    const place = anchorOnlyKey(chosen);
    const needed = repeat.latest.filter(k => k !== chosen && place !== null && anchorOnlyKey(k) === place && choices.includes(k));
    if (keys.includes(chosen) && !repeat.latest.includes(chosen) && needed.length > 0) {
      return refuse(
        `--key ${args.key} names a finding the thread's body holds, but round ${repeat.latestRound} re-raised it under ${needed.length === 1 ? "another key" : "other keys"}, and the replay judges that one: ` +
          `a reply with this digest would demote ${findingId(chosen)} and leave the round's finding blocking. Reply with --key ${needed.map(findingId).join(" or --key ")} instead: nothing is posted`,
      );
    }
    digest = findingId(chosen);
    targets.splice(0, targets.length, targets[at]!);
  } else if (keys.length === 1) {
    // #4656: the plain reply's success line speaks for the whole thread, but the replay judges the latest round's finding
    // by that round's key, and a plain reply holds a key the body lacks only through the verifier group, which the replay
    // does not run. Refuse, naming every key the latest round recorded at the body key's place, rather than report a demote
    // the replay never makes.
    const place = anchorOnlyKey(keys[0]!);
    const needed = repeat.latest.filter(k => k !== keys[0] && place !== null && anchorOnlyKey(k) === place && choices.includes(k));
    if (needed.length > 0) {
      const named = [...new Set([...(repeat.latest.includes(keys[0]!) ? [keys[0]!] : []), ...needed])];
      return refuse(
        `round ${repeat.latestRound} re-raised this thread's finding under ${needed.length === 1 ? "another key" : "other keys"}, and the replay judges those, ` +
          `which a plain reply holds only through the review run's verifier group: the replay does not run it, so it would read this finding as blocking. ` +
          `Keys the round recorded here: ${named.map(k => `${choices.indexOf(k) + 1}: ${findingId(k)}`).join(", ")}. ` +
          `Reply once per key with ${named.map(k => `--key ${findingId(k)}`).join(" and ")}: nothing is posted`,
      );
    }
  }
  const shared = targets.length > 1;
  const { finding } = targets[0]!;

  // A push may have moved the line since the thread was posted, and the gate judges the finding at whichever
  // line its round cites: quote the current line and the line it was posted on (`quotesFileLine` reads either).
  // #4739: and the line the latest round recorded it at in the ledger, which the replay judges: a finding outside
  // the diff is posted at line 1 while its round keeps the real line. The ledger is read whole, never from one comment.
  const ledger = readLedgerRounds(args.repo, args.pr);
  const textAt = ledgerLineText(args.repo, args.pr, ledger);
  const placed = targets.map(t => ("rounds" in ledger ? roundPlace(ledger.rounds, t, textAt) : null));
  const quoted = [
    ...[thread.line, thread.originalLine]
      .filter((n): n is number => n !== null)
      .map(n => `${finding.file}:${n}`),
    ...targets.map(t => `${t.finding.file}:${t.finding.line}`),
    ...placed.flatMap(p => (p === null ? [] : [`${p.file}:${p.line}`])),
  ]
    .filter((q, i, all) => all.indexOf(q) === i)
    .join(", ");
  // The gate check judges each finding at the ledger's line, so it reads demoted only where the replay would.
  placed.forEach((p, i) => {
    if (p !== null) targets[i] = { ...targets[i]!, finding: { ...targets[i]!.finding, file: p.file, line: p.line } };
  });
  const body = replyBody(args, quoted === "" ? `${finding.file}:${finding.line}` : quoted, digest);
  if (replyDisposition(body) === "UNDECLARED") return refuse("the reply's first word is not one the convention counts");

  const gateOver = (threads: SplitReadThread[], target = targets[0]!, verifier?: SameFindingVerifier) => {
    const text = JSON.stringify(
      threads
        .filter(t => t.id === args.thread)
        .map(t => ({
          id: t.id,
          body: t.body,
          replies: t.replies,
          issues: { [String(args.split)]: { state: issue.state, body: issue.body ?? "", author: issue.user?.login, pullRequest: false } },
        })),
    );
    return splitDemotionFromThreads(text, account, () => target.lineText, verifier)(target.finding);
  };
  const withReply = read.threads.map(t => (t.id === args.thread ? { ...t, replies: [...t.replies, { body, login }] } : t));
  if (!shared) {
    const planned = gateOver(withReply);
    if (!planned.demote) return refuse(`the split gate would not demote on this reply, so nothing is posted: ${planned.reason}`);
  } else {
    // The ballots that confirm a key come from the review run, so a laptop run usually has none. Ask the gate what it
    // would do if every key were confirmed: if even that demotes nothing (the successor quotes no line, the keys sit at
    // two lines), the reply can never work and is not posted. What it does with the real verifier is printed after.
    const best = targets.map(t => gateOver(withReply, t, () => true));
    const first = best[0]!;
    if (!best.some(d => d.demote)) return refuse(`the split gate would demote no key on this shared thread even if the verifier confirmed all of them, so nothing is posted: ${first.reason}`);
  }

  // CI's carry step reads at most ten distinct `split to #N` issues, sorted as strings (ai-review-step.ts, `unique | .[:10]`):
  // a reply naming an issue outside those ten demotes nothing there, so the tool must not call it done.
  const named = new Set<string>([String(args.split)]);
  for (const t of read.threads) for (const r of t.replies.filter(x => x.login.toLowerCase() === account.toLowerCase())) for (const m of r.body.matchAll(/split to #(\d+)/gi)) named.add(m[1]!);
  // The reply about to be posted counts too: a reason that quotes another `split to #N` is read by CI beside the rest.
  for (const m of body.matchAll(/split to #(\d+)/gi)) named.add(m[1]!);
  const carried = [...named].sort().slice(0, 10);
  if (!carried.includes(String(args.split))) {
    return refuse(`the CI carry step reads only ten distinct split-to issues per PR (` + carried.map(n => `#` + n).join(", ") + `), and #${args.split} is not among them, so the reply would not demote there: nothing is posted`);
  }

  const post = gh(["api", "graphql", "-f", `query=${POST_REPLY_MUTATION}`, "-f", `id=${args.thread}`, "-f", `body=${body}`]);
  if (post.status !== 0) return refuse(`could not post the reply, nothing was posted: ${(post.stderr ?? "").trim()}`);

  const reread = readSplitThreads(args.repo, args.pr);
  if (!("threads" in reread)) return refuse(`reply posted, but the threads could not be read again: ${reread.reason}`);
  // #4739: the replay judges the line the round recorded. Where the ledger could not be read, the check above ran at the
  // thread's line only, so it is not the replay's reading: say so, and never print the finding as demoted.
  if ("reason" in ledger) {
    return refuse(
      `reply posted, but the round's line for this finding could not be checked (UNMEASURED: ${ledger.reason}), so whether the replay demotes it is not known here`,
    );
  }
  if (shared) {
    const verifier = sameFindingVerifierFromBallots(process.env[SAME_FINDING_BALLOT_DIR_VAR]);
    const verdicts = targets.map(t => ({ t, d: gateOver(reread.threads, t, verifier) }));
    const demoted = verdicts.filter(v => v.d.demote);
    console.log(
      `ai-review-reply: split reply posted on shared thread ${args.thread} (${targets.length} findings); ` +
        `split gate demote: ${demoted.length} of ${targets.length} keys with ${verifier === undefined ? "no same-finding verifier here" : "the ballots in " + SAME_FINDING_BALLOT_DIR_VAR}`,
    );
    for (const { t, d } of verdicts) console.log(`  ${d.demote ? "demote" : "blocks"}: ${t.finding.summary}: ${d.reason}`);
    // The header promises a non-zero exit unless the gate demotes: a reply that demotes no key here is posted but not done.
    if (demoted.length === 0) {
      return refuse("reply posted, but the split gate demotes no key on this shared thread here: the review run's verifier group decides in CI, and a key it does not confirm keeps blocking");
    }
    // #5007: resolved only when the one reply split every finding of the thread; a key that still blocks keeps it open.
    // (`--key` narrows `targets` to one finding, so a keyed reply never reaches this branch.)
    return demoted.length === targets.length ? resolveThread(args.thread) : 0;
  }
  const after = gateOver(reread.threads);
  if (!after.demote) return refuse(`reply posted, but the split gate does not demote on the re-read: ${after.reason}`);
  console.log(`ai-review-reply: split reply posted on ${args.thread}; split gate demote: true: ${after.reason}`);
  if (digest !== undefined && keys.length > 1) {
    console.log(`  finding ${digest} is demoted; the thread's other ${keys.length - 1} finding(s) keep blocking until a reply names them too`);
    return 0;
  }
  return resolveThread(args.thread);
}

/**
 * `--again` (#4455): one more reply on an open finding thread that owes none, answered or not. The word check is the
 * plain call's; the thread must be open, must be a finding thread, and must owe nothing (the caller has found it
 * owes none). After the post the threads are read again, and the call fails unless the thread holds one more
 * person's reply with exactly that body.
 */
function againMode(args: Extract<Args, { mode: "reply" }>, threads: AnsweredThread[], citedText: CitedTextReader | undefined, digest?: string): number {
  const reading = findingThreadStates(threads, citedText);
  if (reading.status === "UNMEASURED") return refuse(`thread states not read: ${reading.reason}`);
  const entry = reading.entries.find(e => e.thread.id === args.thread);
  const via = digest === undefined ? "--again" : "a keyed reply on an answered thread";
  if (entry === undefined) {
    return refuse(
      threads.some(t => t.id === args.thread)
        ? `thread ${args.thread} is not a finding thread, so ${via} has nothing to answer and nothing is posted`
        : `no thread ${args.thread} on ${args.repo}#${args.pr}. List the threads: rungate ai-review-reply --list --all`,
    );
  }
  if (entry.state === "owes") return refuse(`thread ${args.thread} still owes a reply, so nothing is posted: drop --again`);
  if (entry.state === "resolved") return refuse(`thread ${args.thread} is resolved, so ${via} posts nothing: a reply on a resolved thread is read by no one`);
  const body = replyBody(args, undefined, digest);
  if (replyDisposition(body) === "UNDECLARED") return refuse("the reply's first word is not one the convention counts");

  const people = (t: AnsweredThread) => (t.replies ?? []).filter(r => !r.bot).map(r => r.body);
  const countBefore = people(entry.thread).length;

  const post = gh(["api", "graphql", "-f", `query=${POST_REPLY_MUTATION}`, "-f", `id=${args.thread}`, "-f", `body=${body}`]);
  if (post.status !== 0) return refuse(`could not post the reply, nothing was posted: ${(post.stderr ?? "").trim()}`);

  const reread = readThreads(args.repo, args.pr);
  if (!("threads" in reread)) return refuse(`reply posted, but the threads could not be read again: ${reread.reason}`);
  const now = reread.threads.find(t => t.id === args.thread);
  const after = now === undefined ? [] : people(now);
  if (after.length !== countBefore + 1 || after[after.length - 1] !== body) {
    return refuse(
      `reply posted, but the re-read of thread ${args.thread} does not show it as one more person's reply with that body. ` +
        "A reply from a bot account does not count: reply as a person.",
    );
  }
  const owed = owedReplies(reread.threads, citedText);
  if (owed.status === "UNMEASURED") return refuse(`reply posted, but replies were not read: ${owed.reason}`);
  if (owed.owing.some(o => reread.threads[o.index]!.id === args.thread)) {
    return refuse(`reply posted, but thread ${args.thread} owes a reply on the re-read`);
  }
  console.log(`ai-review-reply: replied again on ${args.thread}; the re-read shows the reply and the thread owes none.`);
  // #5137: this path never resolves, so say that the thread is still open and what closes it. The states are read from the
  // re-read; a read that fails or a thread already resolved prints nothing more.
  const reopened = findingThreadStates(reread.threads, citedText);
  if (reopened.status !== "UNMEASURED" && reopened.entries.find(e => e.thread.id === args.thread)?.state === "resolve") {
    console.log(`ai-review-reply: thread ${args.thread} is answered and still open; resolve it with:\n${resolveCommand(args, args.thread)}`);
  }
  return 0;
}

/**
 * #4857: the digest a keyed reply without `--split` names, checked as a split's `--key` is: a position or a digest
 * that matches no finding the thread offers is a refusal, posting nothing. No account is needed to read the thread's
 * own keys; the pipeline account only adds the keys its repeat-finding replies recorded (as `--list` offers them).
 */
function keyedDigest(args: Extract<Args, { mode: "reply" }>): { digest: string } | { refusal: string } {
  const read = readSplitThreads(args.repo, args.pr);
  if (!("threads" in read)) return { refusal: `review threads not read: ${read.reason}` };
  const thread = read.threads.find(t => t.id === args.thread);
  if (thread === undefined) return { refusal: `no thread ${args.thread} on ${args.repo}#${args.pr}. List the threads: rungate ai-review-reply --list` };
  const acct = pipelineAccountOf(args.repo);
  const account = "account" in acct && acct.account !== null ? acct.account : "";
  const found = findingChoices(thread, account);
  if ("reason" in found) return { refusal: found.reason.replace(/, so there is no finding to split$/, ", so there is no finding for --key to name") };
  const { choices } = found;
  const at = FINDING_DIGEST_ARG.test(args.key!) ? choices.findIndex(k => findingId(k) === args.key!.toLowerCase()) : Number(args.key) - 1;
  const chosen = choices[at];
  if (chosen === undefined) {
    return {
      refusal:
        `--key ${args.key} matches no finding on thread ${args.thread}, which holds ${choices.length} (${choices.map((k, i) => `${i + 1}: ${findingId(k)}`).join(", ")}); the ai-review gate's \`finding N\` number is not a position, its digest is: nothing is posted`,
    };
  }
  return { digest: findingId(chosen) };
}

export function main(argv: string[]): number {
  const parsed = parseArgs(argv);
  if ("error" in parsed) return refuse(parsed.error);

  if (parsed.mode === "list") return listMode(parsed);
  if (parsed.mode === "sync") return syncNotesMode(parsed);
  if (parsed.mode === "resolve") return resolveMode(parsed);
  if (parsed.split !== null) return splitMode(parsed as Extract<Args, { mode: "reply" }> & { split: number });

  const foreign = foreignThreadUrl(parsed.thread, parsed.repo, parsed.pr);
  if (foreign !== null) return refuse(foreign);
  const read = readThreads(parsed.repo, parsed.pr);
  if (!("threads" in read)) return refuse(`review threads not read: ${read.reason}`);
  // #4449: a numeric comment id names the thread that holds it; every later match is on the node id.
  const args = { ...parsed, thread: resolveThreadId(parsed.thread, read.threads) };
  // #4857: a keyed reply without --split names one finding; the key is checked before anything is posted.
  let digest: string | undefined;
  if (args.key !== null && read.threads.some(t => t.id === args.thread)) {
    const keyed = keyedDigest(args);
    if ("refusal" in keyed) return refuse(keyed.refusal);
    digest = keyed.digest;
  }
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
    if (args.again || digest !== undefined) return againMode(args, read.threads, citedText, digest);
    const known = read.threads.some(t => t.id === args.thread);
    if (!known) return refuse(`no thread ${args.thread} on ${args.repo}#${args.pr}. List the threads that owe: rungate ai-review-reply --list`);
    // #5292: a fixed finding's thread is open and owes nothing; the call that clears it is --resolve, so it comes first.
    // The state is read as --resolve and --again read it; a read that fails says so and still names --resolve.
    const reading = findingThreadStates(read.threads, citedText);
    const state = reading.status === "UNMEASURED" ? undefined : reading.entries.find(e => e.thread.id === args.thread)?.state;
    if (state === "resolved") {
      return refuse(`thread ${args.thread} owes no reply and is already resolved, so nothing is posted and nothing is left to do on it`);
    }
    if (reading.status !== "UNMEASURED" && state === undefined) {
      return refuse(`thread ${args.thread} owes no reply and is not a finding thread, so nothing is posted and there is nothing to resolve`);
    }
    // UNMEASURED reads every thread, so the reason may name another one: say so rather than claim this thread's state.
    const lead =
      reading.status === "UNMEASURED"
        ? `UNMEASURED: thread states not read (${reading.reason}), so whether ${args.thread} is open is not known. If it is open, resolve it with:`
        : "It is open; resolve it with:";
    return refuse(
      `thread ${args.thread} owes no reply, so nothing is posted. ${lead}\n${resolveCommand(args, args.thread)}\n` +
        "List the threads that do owe: rungate ai-review-reply --list. " +
        "--again posts a reply on any open finding thread that owes none, answered or not, such as a finding whose cited line a commit removed; " +
        "a finding split into its own issue takes --split <N>, on a thread that is already answered too.",
    );
  }
  if (args.again) {
    return refuse(
      `thread ${args.thread} still owes a ${target.form} reply, so --again does not apply and nothing is posted: drop --again, ` +
        "and the plain call clears the thread and checks that it did.",
    );
  }
  if (target.form === "population" && args.population === null) {
    return refuse(
      `thread ${args.thread} needs a population reply: add --population <N>,<M> --search "<what you searched>" ` +
        "(population: N sites, M defective — search: <what>)",
    );
  }
  const body = replyBody(args, undefined, digest);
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
  // #4866: a bot-posted keyed reply names nothing, so its digest is still among the unnamed ones: that is the refusal below.
  const partial =
    still !== undefined && still.unnamed !== undefined && still.unnamed.length > 0 && digest !== undefined && !still.unnamed.includes(digest)
      ? still.unnamed
      : null;
  const heldHere = threadKeysFrom(read.threads.find(t => t.id === args.thread)?.body).some(k => findingId(k) === digest);
  if (still !== undefined && partial === null) {
    return refuse(
      `reply posted, but thread ${args.thread} still owes a ${still.form} reply. ` +
        "A reply from a bot account does not count: reply as a person.",
    );
  }
  if (partial !== null) {
    // #4866: the keyed reply is posted and counts for its finding; the thread still owes the findings no reply names.
    console.log(
      `ai-review-reply: replied on ${args.thread} for finding ${digest};${heldHere ? "" : " (a repeat-finding key: it names none of the thread's own findings)"} it still owes a reply for ${partial.length} finding(s): ${partial.join(", ")}. ` +
        `Reply once per finding with --key <digest>, or once without --key to answer the thread. ${after.owing.length} thread(s) still owe a reply.`,
    );
  } else {
    console.log(`ai-review-reply: replied on ${args.thread}; ${after.owing.length} thread(s) still owe a reply.`);
  }
  if (args.word === "Noted") {
    // #4922: the reply on the PR is the record, and `--sync-notes` rebuilds the list from it once the PR has merged.
    // A line written into this worktree dirtied it (a stash of the file is refused) and, committed, failed the line-citation ratchet.
    console.log(
      `ai-review-reply: the Noted reply is the record; it writes nothing into ${REVIEW_NOTES_PATH}. It files no issue and adds no Follow-ups line; ` +
        "`--sync-notes` puts the line on the list from the merged PR's reply.",
    );
  }
  // #5007: the thread no longer owes, and its reply opens with a word that ends it, so resolve it. A keyed reply that left
  // findings of the thread unnamed (#4866) leaves it open: those findings still owe.
  return partial === null ? resolveThread(args.thread) : 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
