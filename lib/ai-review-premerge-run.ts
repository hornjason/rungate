/**
 * ai-review-premerge-run.ts — read Ops's pre-merge comment as data (CRC-N9,
 * ADR-052 Amendment A3, #4787).
 *
 * A pull request labelled `ai-review-override` may land over a red AI review
 * only when every blocking finding is main's code AND the latest Ops comment on
 * it records a pass of the repository's full test command on the head merged
 * into main's current tip. The comment is one a script reads:
 *
 *   ops pre-merge: PASS
 *   head: <40-hex sha of the pull request head>
 *   main: <40-hex sha of main's tip the head was merged into>
 *   command: bun test
 *   pass: <N> fail: 0
 *
 * This module is the DECISION and nothing else: no I/O, no relative imports
 * (so a mutant copy of it loads on its own, and a generated workflow can
 * carry it). The caller (`verify-merge-ref`, and the generated review job's
 * last step, so the two cannot disagree) lists the pull request's comments and
 * reads the head and main's tip, and hands them in. Its callers, to follow in
 * the next rows of ADR-052 Amendment A, are `verify-merge-ref` and the
 * generated review job's last step, so the two cannot disagree. A tip the caller could not
 * read is passed as `null` and the reading refuses as unmeasured, never as a
 * guess.
 *
 * Which comment is read: the latest one whose first line starts
 * `ops pre-merge:`, whoever wrote it; if any such comment's `createdAt` cannot
 * be parsed, none is read (`comment`, `unmeasured`). A newer FAIL overrides an older PASS, a
 * run re-taken over a moved main is a newer comment, and a newer comment from
 * another account shadows an older PASS, which fails closed (an outsider can
 * withhold a pass, never forge one). "Latest" is by `createdAt`, then comment
 * id, then position in the list.
 *
 * Refusals, in the order they are checked; the first one that fails is named
 * and nothing after it is read: no comment, author, edited, opener (a `FAIL`
 * opener is refused here as `fail`), head, main, command, fail, pass. A refusal carries the `field`, and a `kind` of
 * `missing`, `malformed`, `stale`, `unmeasured` or `refused`.
 */

/** What the first line of the comment starts with. */
export const OPS_PREMERGE_OPENER = "ops pre-merge:";

/** The repository's full test command (AGENTS.md, Commands). */
export const OPS_PREMERGE_COMMAND = "bun test";

const PASS_OPENER = `${OPS_PREMERGE_OPENER} PASS`;

export interface PremergeComment {
  /** The comment's id, a tie-break between equal timestamps. */
  id?: number | null;
  /** The author's login; `null` when the comment's author is unreadable. */
  author: string | null;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface PremergeContext {
  /** The pull request's current head sha; `null` = the caller could not read it. */
  head: string | null;
  /** Main's current tip sha; `null` = the caller could not read it. */
  mainTip: string | null;
  /** `board.pipelineAccount`: the only account whose comment is read, which Ops posts as. `null` or absent = none is configured, so nothing is read (#5150). */
  pipelineAccount?: string | null;
}

export type PremergeField =
  | "comment"
  | "author"
  | "edited"
  | "opener"
  | "head"
  | "main"
  | "command"
  | "fail"
  | "pass";

export type PremergeKind = "missing" | "malformed" | "stale" | "unmeasured" | "refused";

export type PremergeVerdict =
  | { ok: true; head: string; main: string; pass: number; commentId: number | null }
  | { ok: false; field: PremergeField; kind: PremergeKind; reason: string };

function refuse(field: PremergeField, kind: PremergeKind, reason: string): PremergeVerdict {
  return { ok: false, field, kind, reason };
}

/** Lines of a body, with a trailing carriage return dropped from each. */
function linesOf(text: string): string[] {
  return text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

function isSha(s: string): boolean {
  if (s.length !== 40) return false;
  for (let i = 0; i < 40; i++) {
    const c = s.charCodeAt(i);
    const digit = c >= 48 && c <= 57;
    const lower = c >= 97 && c <= 102;
    if (!digit && !lower) return false;
  }
  return true;
}

/** The value after `<name>: ` on the line, or null when the line is not that field. */
function fieldValue(line: string | undefined, name: string): string | null {
  const prefix = `${name}: `;
  if (line === undefined || !line.startsWith(prefix)) return null;
  return line.slice(prefix.length);
}

/** A non-negative integer written in plain digits, or null. */
function plainCount(s: string): number | null {
  if (s.length === 0 || s.length > 9) return null;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return null;
  }
  return Number(s);
}

/** `pass: <N> fail: <M>` read by a character walk. */
function readCounts(line: string | undefined): { pass: number | null; fail: number | null } {
  const none = { pass: null, fail: null };
  if (line === undefined || !line.startsWith("pass: ")) return none;
  const rest = line.slice("pass: ".length);
  const sep = rest.indexOf(" fail: ");
  if (sep < 0) return { pass: plainCount(rest), fail: null };
  return { pass: plainCount(rest.slice(0, sep)), fail: plainCount(rest.slice(sep + " fail: ".length)) };
}

function unedited(c: PremergeComment): boolean {
  // An unreadable timestamp is never an unedited comment.
  if (!c.createdAt || !c.updatedAt) return false;
  return c.createdAt === c.updatedAt;
}

function timeOf(c: PremergeComment): number {
  return Date.parse(c.createdAt);
}

/** The latest comment opening with the marker, null when none does, or "unreadable". */
function latestOps(comments: readonly PremergeComment[]): PremergeComment | null | "unreadable" {
  let best: PremergeComment | null = null;
  let bestIndex = -1;
  for (let i = 0; i < comments.length; i++) {
    const c = comments[i];
    const first = linesOf(c.body)[0] ?? "";
    if (!first.startsWith(OPS_PREMERGE_OPENER)) continue;
    // A marker comment whose time cannot be read cannot be ranked, and ranking
    // it last would let an older PASS hide a newer FAIL: nothing is read.
    if (Number.isNaN(Date.parse(c.createdAt))) return "unreadable";
    if (best === null) {
      best = c;
      bestIndex = i;
      continue;
    }
    const dt = timeOf(c) - timeOf(best);
    const did = (c.id ?? 0) - (best.id ?? 0);
    if (dt > 0 || (dt === 0 && (did > 0 || (did === 0 && i > bestIndex)))) {
      best = c;
      bestIndex = i;
    }
  }
  return best;
}

/**
 * Read the latest Ops pre-merge comment against the pull request's current
 * head and main's current tip: a pass, or the first field that refuses.
 */
export function readPremergeRun(comments: readonly PremergeComment[], ctx: PremergeContext): PremergeVerdict {
  const c = latestOps(comments);
  if (c === "unreadable") return refuse("comment", "unmeasured", "a comment opening with `ops pre-merge:` has a timestamp that cannot be read, so which is latest is unknown");
  if (c === null) return refuse("comment", "missing", "no comment opens with `ops pre-merge:`");

  const account = ctx.pipelineAccount;
  if (account === undefined || account === null || account.trim() === "") // guard: account
    return refuse("author", "unmeasured", "board.pipelineAccount is not set, so no account is known to be the pipeline's and no Ops comment can be trusted");
  if (c.author !== account) // guard: author
    return refuse("author", "refused", `the latest Ops comment was posted by ${c.author ?? "an unreadable account"}, not ${account}`);
  if (!unedited(c)) // guard: edited
    return refuse("edited", "refused", "the latest Ops comment was edited after it was posted, or its timestamps are unreadable");

  const lines = linesOf(c.body);
  const opener = lines[0] ?? "";
  if (opener === `${OPS_PREMERGE_OPENER} FAIL`) return refuse("fail", "refused", "the latest Ops comment records a FAIL");
  if (opener !== PASS_OPENER) return refuse("opener", "malformed", `the first line is not exactly \`${PASS_OPENER}\``);

  const head = fieldValue(lines[1], "head");
  if (head === null || !isSha(head)) return refuse("head", "malformed", "`head:` is not a 40-hex sha on the second line");
  if (ctx.head === null) return refuse("head", "unmeasured", "the pull request's head was not read");
  if (head !== ctx.head) // guard: head-stale
    return refuse("head", "stale", `the run is of ${head}, the head is ${ctx.head}`);

  const main = fieldValue(lines[2], "main");
  if (main === null || !isSha(main)) return refuse("main", "malformed", "`main:` is not a 40-hex sha on the third line");
  if (ctx.mainTip === null) return refuse("main", "unmeasured", "main's tip was not read");
  if (main !== ctx.mainTip) // guard: main-stale
    return refuse("main", "stale", `the run is over main ${main}, main's tip is ${ctx.mainTip}`);

  const command = fieldValue(lines[3], "command");
  if (command !== OPS_PREMERGE_COMMAND)
    return refuse("command", command === null ? "malformed" : "refused", `\`command:\` is not exactly \`${OPS_PREMERGE_COMMAND}\``);

  const counts = readCounts(lines[4]);
  if (counts.fail !== 0) return refuse("fail", counts.fail === null ? "malformed" : "refused", "`fail:` is not 0");
  if (counts.pass === null || counts.pass === 0) return refuse("pass", counts.pass === null ? "malformed" : "refused", "`pass:` is missing or 0");

  return { ok: true, head, main, pass: counts.pass, commentId: c.id ?? null };
}
