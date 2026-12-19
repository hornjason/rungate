/**
 * #4862: whether the lines a worktree added to `docs/review-notes.md` are ones `ai-review-reply --sync-notes` writes
 * back from a merged PR's Noted reply. It lives in lib/ so the SessionStart cleanup hook reaches this file and not
 * scripts/ai-review-reply.ts, which the package boundary table gives to `review` (SC-2837). The script re-exports
 * what it used to define, so its callers and tests read the same names.
 */
import { spawnSync } from "node:child_process";
import { readPipelineAccount } from "./config-readers";

/** One notes-list line: `- PR #N path:line — one sentence`, the reason folded to one line. */
export function reviewNoteLine(pr: number, path: string | null, line: number | null, reason: string): string {
  const place = path === null || path === "" ? "(no file)" : line === null ? path : `${path}:${line}`;
  const sentence = reason.replace(/\s+/g, " ").trim();
  return `- PR #${pr} ${place} — ${sentence}`;
}

/** One review comment as the REST API serves it: only what a note needs. */
export interface ReviewCommentRow {
  user?: { login?: string; type?: string } | null;
  pull_request_url?: string;
  in_reply_to_id?: number | null;
  body?: string;
  path?: string | null;
  line?: number | null;
  original_line?: number | null;
}

/**
 * #4832: the notes-list lines the `Noted` replies in `rows` call for, in reading order, as `{ pr, line, sentence }`.
 * A row counts only when it is a reply (an opening comment starting `Noted` is a finding, not an answer) whose
 * body starts with the word, as `replyBody` writes it: `Noted: <reason>`, and whose author is in `trusted` and not a bot.
 */
export function notedRows(rows: ReviewCommentRow[], trusted: readonly string[]): { pr: number; line: string; sentence: string }[] {
  const out: { pr: number; line: string; sentence: string }[] = [];
  for (const r of rows) {
    if (r.in_reply_to_id === null || r.in_reply_to_id === undefined) continue;
    // The repository is public: only the pipeline account or the owner, never a bot, writes into the list.
    const login = r.user?.login ?? "";
    if (!trusted.some(t => t.toLowerCase() === login.toLowerCase()) || r.user?.type === "Bot" || login.endsWith("[bot]")) continue;
    // `replyBody` may add `\n\npopulation: …` after the reason; the reply tool's note holds the reason alone.
    const m = /^Noted:([\s\S]*)/.exec(r.body ?? "");
    const pr = /\/pulls\/(\d+)$/.exec(r.pull_request_url ?? "")?.[1];
    if (m === null || pr === undefined) continue;
    const reason = m[1]!.split("\n\npopulation:")[0]!;
    if (reason.trim() === "") continue;
    const line = reviewNoteLine(Number(pr), r.path ?? null, r.line ?? r.original_line ?? null, reason);
    out.push({ pr: Number(pr), line, sentence: reason.replace(/\s+/g, " ").trim() });
  }
  return out;
}

/** `owner/name` from a GitHub remote URL, or null. */
export function remoteRepoOf(url: string): string | null {
  return /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1] ?? null;
}

/** What `notesLinesRecoverable` reads from GitHub; a test passes its own. `null` is "could not read", never "none". */
export interface NoteReaders {
  rows(repo: string, pr: number): ReviewCommentRow[] | null;
  merged(repo: string, pr: number): boolean | null;
}

/** A read-only `gh` call with a timeout, so a stalled call cannot hang a cleanup sweep. Reads only: never a post. */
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
    if (r.status !== 0) return null;
    return /^\d{4}-\d{2}-\d{2}T/.test(r.stdout.trim());
  },
};

/** How many lines of `text` note PR `pr` with this reason, whatever place they name. */
function listedCount(text: string, pr: number, sentence: string): number {
  const head = `- PR #${pr} `;
  return text.split("\n").filter(l => l.startsWith(head) && l.indexOf(" — ") >= 0 && l.slice(l.indexOf(" — ") + 3) === sentence).length;
}

/**
 * #4862: whether every line in `lines` is one `--sync-notes --pr <n>` writes back from a merged PR's Noted reply, so a
 * worktree holding only those lines loses no record when it is removed. Lines are matched as `--sync-notes` matches
 * them: by PR and reason, whatever place they name, and two lines of one reason need two replies. `committed` is the
 * notes list already in the worktree's HEAD: its lines of a PR and reason use up replies too, so one reply cannot
 * cover a line already committed and a second one added. A line that is not a notes line, a PR not merged, a reading
 * that failed (UNMEASURED) and an empty list are all `false`: the tree stays.
 */
export function notesLinesRecoverable(
  repo: string,
  trusted: readonly string[],
  lines: readonly string[],
  readers: NoteReaders = ghNoteReaders,
  committed: string = "",
): boolean {
  if (lines.length === 0) return false;
  const wanted = new Map<number, Map<string, number>>();
  for (const l of lines) {
    const m = /^- PR #(\d+) /.exec(l);
    const cut = l.indexOf(" — ");
    if (m === null || cut < 0) return false;
    const bySentence = wanted.get(Number(m[1])) ?? new Map<string, number>();
    const sentence = l.slice(cut + 3);
    bySentence.set(sentence, (bySentence.get(sentence) ?? 0) + 1);
    wanted.set(Number(m[1]), bySentence);
  }
  for (const [pr, bySentence] of wanted) {
    if (readers.merged(repo, pr) !== true) return false;
    const rows = readers.rows(repo, pr);
    if (rows === null) return false;
    const have = new Map<string, number>();
    for (const n of notedRows(rows, trusted)) if (n.pr === pr) have.set(n.sentence, (have.get(n.sentence) ?? 0) + 1);
    for (const [sentence, count] of bySentence) {
      if ((have.get(sentence) ?? 0) < count + listedCount(committed, pr, sentence)) return false;
    }
  }
  return true;
}

/**
 * #4862: `notesLinesRecoverable` for the checkout at `root`, whose `origin` URL the caller read (through its own
 * isolated git call): the repository from it, whose Noted replies to trust from its owner and its configured pipeline
 * account. Anything it cannot read is `false`.
 */
export function notesRecoverableAt(root: string, originUrl: string, lines: readonly string[], committed: string = ""): boolean {
  const repo = remoteRepoOf(originUrl);
  const pipeline = readPipelineAccount(root);
  if (repo === null || pipeline === null) return false;
  return notesLinesRecoverable(repo, [repo.split("/")[0]!, pipeline], lines, ghNoteReaders, committed);
}
